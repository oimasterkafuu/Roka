'use strict';

const sim = require('./msim');
const { rescueValues } = require('./single-front');

function hasIncomeLead(ctx) {
  if (ctx.land < 2 * ctx.rivalLand || ctx.homes.length !== 1) return false;
  let ownIncome = 0;
  let rivalIncome = 0;
  for (let cell = 0; cell < ctx.board.size; cell++) {
    const team = ctx.teams[cell];
    const tile = ctx.board.grid_type[cell];
    if (!team || ctx.board.isolated[cell] || sim.isSwamp(tile) || sim.isCrown(tile)) continue;
    if (team === ctx.myTeam) ownIncome++;
    else rivalIncome++;
  }
  return ownIncome > 0 && ownIncome >= 2 * rivalIncome;
}

function routePickup(ctx, cell, cache) {
  if (cache.has(cell)) return cache.get(cell);
  let extra = 0;
  for (const near of ctx.board.neighbors[cell]) {
    if (ctx.teams[near] !== ctx.teams[cell] || ctx.board.isolated[near] || ctx.homeDist[near] >= ctx.homeDist[cell])
      continue;
    extra = Math.max(extra, ctx.units[near] + routePickup(ctx, near, cache));
  }
  cache.set(cell, extra);
  return extra;
}

function crownThreat(ctx, incomeLead, pickup) {
  const { board, homes, enemies, units, homeDist, rivalArmy } = ctx;
  if (homes.length !== 1) return null;
  let best = null;
  for (const source of enemies) {
    const range = homeDist[source];
    if (range > 20 || (range > 1 && sim.isCrown(board.grid_type[source]))) continue;
    if (range > 4 && !incomeLead) continue;
    if (range > 3 && units[source] < Math.max(10, rivalArmy / 3)) continue;
    const arriving = units[source] - range + routePickup(ctx, source, pickup);
    if (range > 4 && arriving <= range) continue;
    if (arriving <= 1 || (range > 1 && arriving <= range / 2)) continue;
    const risk = arriving / Math.max(1, range);
    if (!best || risk > best.risk) best = { source, target: homes[0], range, arriving, risk };
  }
  return best;
}

function supplyThreat(ctx, batch) {
  const { board, cut, units, teams, myTeam, enemies, army } = ctx;
  let best = null;
  for (const source of enemies) {
    if (units[source] <= 1) continue;
    for (const target of board.neighbors[source]) {
      if (teams[target] !== myTeam || board.isolated[target] || sim.isCrown(board.grid_type[target]))
        continue;
      if (cut[target] < Math.max(10, army / 5)) continue;
      if (units[source] - 1 <= units[target] && !batch.some((op) => op.from === target)) continue;
      if (
        best &&
        (cut[target] < best.value || (cut[target] === best.value && units[source] <= units[best.source]))
      )
        continue;
      best = { source, target, value: cut[target] };
    }
  }
  return best;
}

function funds(ctx, target) {
  return ctx.board.neighbors[target]
    .filter(
      (source) => ctx.teams[source] === ctx.myTeam && !ctx.board.isolated[source] && ctx.units[source] > 1,
    )
    .sort((left, right) => ctx.units[right] - ctx.units[left]);
}

const move = (from, to) => ({ from, to, mode: 2 });

function completeBatch(forced, held, base) {
  const sources = new Set(forced.map((op) => op.from));
  const locked = new Set([...held, ...sources, ...forced.map((op) => op.to)]);
  return [...forced, ...base.filter((op) => !locked.has(op.from) && !sources.has(op.to))];
}

function rearOrders(ctx, threat) {
  const { board, units } = ctx;
  const { target, range, arriving } = threat;
  const distance = new Map([[target, 0]]);
  const queue = [target];
  const forced = [];
  const sources = new Set();
  let gap = arriving - units[target] - (range - 1);
  for (const sink of queue) {
    if (gap <= 0 || distance.get(sink) >= range) break;
    const donors = board.neighbors[sink].filter(
      (source) => ctx.teams[source] === ctx.myTeam && !board.isolated[source] && !distance.has(source),
    );
    for (const source of donors) {
      distance.set(source, distance.get(sink) + 1);
      queue.push(source);
      if (sources.has(sink) || units[source] <= 1 || gap <= 0 || forced.length >= ctx.slots) continue;
      forced.push(move(source, sink));
      sources.add(source);
      gap -= units[source] - 1;
    }
  }
  return forced;
}

function boardValue(state, ctx, crown) {
  const { board, rival } = ctx;
  if (state.dead[board.me]) return -1e9;
  if (state.dead[rival]) return 1e9;
  let value = 0;
  for (let cell = 0; cell < board.size; cell++) {
    const owner = sim.ownerOf(state.code[cell]);
    if (!owner || state.iso[cell]) continue;
    const productive = sim.isCrown(state.code[cell]) ? 50 : sim.isSwamp(state.code[cell]) ? 0 : 1;
    value += (owner === board.me ? 1 : -1) * (state.army[cell] + productive);
  }
  if (crown) value += Math.min(crown.arriving, state.army[crown.target]);
  return value;
}

function developmentReserve(ctx, base, pickup) {
  const { board, homes, enemies, units, homeDist, turn, land, army, rivalArmy } = ctx;
  if (turn < 50) return null;
  for (let cell = 0; cell < board.size; cell++) {
    if (
      ctx.teams[cell] !== ctx.myTeam ||
      board.isolated[cell] ||
      ctx.enemyDist[cell] < 6 ||
      ctx.frontDist[cell] < 1
    )
      continue;
    const tile = board.grid_type[cell];
    const cost = sim.isCity(tile) ? sim.BUILD_COST : 2 * sim.BUILD_COST;
    if (
      units[cell] < cost ||
      (!sim.isPlain(tile) && !sim.isCity(tile)) ||
      base.some((op) => op.from === cell && op.build)
    )
      continue;
    const build = { from: cell, to: cell, build: sim.isCity(tile) ? 'c' : 'b' };
    return completeBatch([build], [], base);
  }
  if (army - land >= rivalArmy / 2) return null;
  const untilPulse = 50 - (turn % 50);
  const home = homes[0];
  const outgoing = base.find((op) => op.from === home);
  if (!outgoing || outgoing.build || ctx.teams[outgoing.to] !== ctx.myTeam || ctx.enemyDist[outgoing.to] <= 2)
    return null;
  if (base.some((op) => op.from === outgoing.to && op.build) || outgoing.bankgate) return null;
  const front = ctx.frontDist[outgoing.to];
  const plain = board.neighbors[outgoing.to].some(
    (cell) => !ctx.teams[cell] && sim.isPlain(board.grid_type[cell]),
  );
  const reserve = enemies.reduce((need, cell) => {
    if (!sim.isCrown(board.grid_type[cell])) return need;
    const steps = homeDist[cell];
    const arriving = units[cell] - steps + routePickup(ctx, cell, pickup);
    return Math.max(need, arriving - (steps - 1));
  }, 0);
  if (
    reserve <= 1 ||
    (plain && untilPulse <= front + 3) ||
    units[home] - (outgoing.send ?? units[home] - 1) >= reserve
  )
    return null;
  return base.filter((op) => op.from !== home);
}

function supplyDefense(ctx, base, candidates) {
  const { board, teams, units, myTeam, rival, turn, slots } = ctx;
  const incomeLead = hasIncomeLead(ctx);
  const pickup = new Map();
  const crown = crownThreat(ctx, incomeLead, pickup);
  const cut = supplyThreat(ctx, base);
  const pockets = board.isolated.some((flag, cell) => flag && teams[cell] === myTeam)
    ? rescueValues(board, teams, myTeam, units)
    : null;
  if (!crown && !cut && !pockets) return incomeLead ? developmentReserve(ctx, base, pickup) : null;

  const held = crown ? [crown.target] : [];
  const forced = crown ? rearOrders(ctx, crown) : [];
  const alternatives = [base, completeBatch(forced, held, base)];
  const propose = (orders, locked = []) => {
    const endpoints = new Set(orders.flatMap((op) => [op.from, op.to]).concat(locked));
    const compatible = forced.filter((op) => !endpoints.has(op.from) && !endpoints.has(op.to));
    alternatives.push(completeBatch([...orders, ...compatible].slice(0, slots), [...held, ...locked], base));
  };
  const danger = crown?.range === 1 ? crown : cut;
  if (danger) {
    propose([], [danger.target]);
    for (const target of [danger.target, danger.source]) {
      const donors = funds(ctx, target).filter(
        (source) => !held.includes(source) || target === danger.source,
      );
      if (donors.length)
        propose(
          donors.map((source) => move(source, target)),
          [danger.target],
        );
    }
    if (cut) {
      const bypasses = candidates.filter(
        (op) =>
          !op.build &&
          teams[op.to] !== myTeam &&
          board.neighbors[op.to].filter((cell) => teams[cell] === myTeam && cell !== cut.target).length >= 2,
      );
      for (const op of bypasses.slice(0, 3)) propose([op], [cut.target]);
    }
  }
  if (crown) {
    const routes = enemiesInSupply(ctx, crown);
    for (const target of routes) {
      const donors = funds(ctx, target).filter((source) => source !== crown.target);
      if (donors.reduce((total, source) => total + units[source] - 1, 0) > units[target])
        propose(donors.map((source) => move(source, target)));
    }
  }
  if (pockets) {
    const links = Array.from(pockets.keys())
      .filter((cell) => pockets[cell] > 0 && funds(ctx, cell).length)
      .sort((left, right) => pockets[right] - pockets[left]);
    for (const target of links.slice(0, 3)) {
      const donors = funds(ctx, target).filter((source) => !held.includes(source));
      if (donors.length) propose(donors.map((source) => move(source, target)));
    }
    if (!crown && !danger && alternatives.length === 2) return null;
  }
  const start = sim.loadBoard(sim.createState(board.size), board);
  const state = sim.createState(board.size);
  const context = sim.contextOf(board);
  const players = [board.me, rival].sort((left, right) => left - right);
  const raids = [[]];
  if (danger) raids.push([move(danger.source, danger.target)]);
  else if (crown) {
    const towardHome = board.neighbors[crown.source].filter((cell) => ctx.homeDist[cell] < crown.range);
    towardHome.sort((left, right) => units[left] - units[right]);
    if (towardHome.length) raids.push([move(crown.source, towardHome[0])]);
  }
  const replies = ctx.prediction ? [ctx.prediction] : raids;
  let best = null;
  let bestValue = -Infinity;
  for (const batch of alternatives) {
    let value = Infinity;
    for (const reply of replies) {
      sim.copyState(state, start);
      const queues = new Map([
        [board.me, [...batch]],
        [rival, [...reply]],
      ]);
      sim.step(state, context, { turn: turn + 1, multi: true, players, queues });
      value = Math.min(value, boardValue(state, ctx, crown));
    }
    if (value > bestValue) {
      best = batch;
      bestValue = value;
    }
  }
  return best === base ? null : best;
}

function enemiesInSupply(ctx, crown) {
  return ctx.enemies
    .filter(
      (cell) =>
        cell !== crown.source &&
        ctx.cut[cell] >= crown.arriving &&
        ctx.board.neighbors[cell].some((source) => ctx.teams[source] === ctx.myTeam && ctx.units[source] > 1),
    )
    .sort((left, right) => ctx.cut[right] - ctx.cut[left])
    .slice(0, 3);
}

module.exports = { supplyDefense };
