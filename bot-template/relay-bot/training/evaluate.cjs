'use strict';

// Run after pnpm run build. Only the public hosted-bot entry points receive
// player events. The engine supplies terrain, visibility, growth and combat.
const { EventEmitter } = require('node:events');
const { mock } = require('node:test');
const path = require('node:path');
const { GameEngine } = require('../../../dist/game-engine');
const { resolveMapSizeRatioByPlayers } = require('../../../dist/map/map-size');
const { FIXED_SWAMP_RATIO } = require('../../../dist/server/lobby-service');
const { loadHistorical } = require('../../apex-bot/training/historical.cjs');
const { attachStrategy } = require(
  process.env.RELAY_ENTRY ? path.resolve(process.env.RELAY_ENTRY) : '../strategy',
);
const SELF = process.env.SELF_ID || 'relay-bot';
// Leaderboard checkpoints the report records. The default list is the frozen
// acceptance format; the round-17 tuning harness adds t150 so it can tie-break
// equal win counts by midgame material (`CHECKPOINTS=100,150,250`).
const CHECKPOINTS = String(process.env.CHECKPOINTS || '24,25,50,100,250')
  .split(',')
  .map((part) => Number(part.trim()))
  .filter((tick) => Number.isInteger(tick) && tick > 0);

// `relay` is this template as it was on `main` when the matrix started, kept
// byte for byte in `../frozen` (see `../frozen/README.md`). The live tree is the
// candidate, so the control has to be frozen: comparing against a moving
// checkout would silently re-baseline every run. `anti` and `apex` are loaded
// from the live tree so they always follow the current `main` release (v3.19.1
// for the Mediterranean/island baseline; only dependency patches over v3.19.0);
// only `v2` stays a historical snapshot.
const entries = {
  simple: () => require('../../simple-strategy-bot/strategy'),
  anti: () => require('../../anti-human-bot/server-bot'),
  apex: () => require('../../apex-bot/strategy'),
  relay: () => require('../frozen/strategy'),
  v2: () => loadHistorical('v2'),
};

async function play({ opponent, map, large, fog, multi, seed, seat, limit }) {
  const lineup = [SELF, ...opponent.split('+')];
  const names = lineup.map((_, i) => lineup[(i - seat + lineup.length) % lineup.length]);
  const ratio = resolveMapSizeRatioByPlayers(names.length) * (large ? 2 : 1);
  const flags = { multi_line: multi, fog_mode: fog ? 'normal' : 'visible' };
  const ids = names.map((_, i) => 'seat' + (i + 1));
  const sockets = ids.map(() => new EventEmitter());
  const handles = [],
    sent = names.map(() => 0),
    executed = names.map(() => 0),
    checkpoints = {};
  let engine, lastFrame;
  const decisionMs = process.env.DECISION_TIMING === '1' ? [] : null;
  const investments = [];
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const simulatedNow = Date.now.bind(Date);
  let tickStart = performance.now();
  // Keep Date.now-based CPU budgets advancing inside a decision as well.
  Date.now = () => simulatedNow() + Math.floor(performance.now() - tickStart);
  try {
    for (const [index, socket] of sockets.entries()) {
      const id = ids[index];
      const template = index === seat ? attachStrategy : entries[names[index]]().attachStrategy;
      socket.id = id;
      socket.connected = true;
      socket.on('attack', ({ x, y, dx, dy, mode }) => {
        sent[index]++;
        engine.addMove(id, x, y, dx, dy, mode);
      });
      socket.on('build', ({ x, y, op }) => {
        sent[index]++;
        engine.addBuild(id, x, y, op);
      });
      socket.on('clear_queue', () => engine.clearQueue(id));
      socket.on('pop_queue', () => engine.popQueue(id));
      socket.on('surrender', () => engine.surrender(id));
      handles.push(
        template(socket, { room: 'arena', team: 1, autoReady: true, actionDelayMs: 0, log: () => {} }),
      );
      socket.emit('connect');
      socket.emit('set_id', id);
      socket.emit('room_update', {
        ...flags,
        in_game: true,
        speed: 1,
        map_mode: map,
        players: ids.map((sid, i) => ({ sid, uid: names[i], team: 1, ready: true })),
      });
    }
    for (const s of sockets) s.emit('starting', {});
    engine = await GameEngine.create(
      {
        ...flags,
        width_ratio: ratio,
        height_ratio: ratio,
        swamp_ratio: FIXED_SWAMP_RATIO,
        map_token: seed,
        map_mode: map,
        map_size: large ? 'large' : 'normal',
        speed: 1,
        allow_team: false,
        player_names: names,
        player_teams: ids.map((_, i) => i + 1),
      },
      ids,
      ids,
      'arena',
      {
        emitInitMap: (id, init) => sockets[ids.indexOf(id)].emit('init_map', init),
        update(id, frame) {
          lastFrame = frame;
          const timed = decisionMs && id === ids[seat] && !frame.game_end;
          const start = timed && performance.now();
          sockets[ids.indexOf(id)].emit('update', frame);
          if (timed) decisionMs[frame.turn] = performance.now() - start;
        },
        md5: (id) => id,
        chatMessage() {},
        endGame() {},
        replayStore: { saveReplay: async () => 'local' },
      },
    );
    await engine.sendMap(false);
    for (let tick = 1; tick <= limit; tick++) {
      tickStart = performance.now();
      mock.timers.tick(500);
      // Flush asynchronous decisions before advancing the next simulated tick.
      await new Promise((resolve) => setImmediate(resolve));
      const ended = await engine.gameTick();
      engine.executedTurnMoves.forEach((ops, i) => {
        executed[i] += ops.length;
        if (i === seat) for (const op of ops) {
          if (op.kind !== 'm') investments.push([tick, op.kind, op.x, op.y]);
        }
      });
      if (CHECKPOINTS.includes(tick)) {
        checkpoints[tick] = names.map((uid) => {
          const p = lastFrame.leaderboard.find((item) => item.uid === uid);
          return [p.land, p.army];
        });
      }
      if (!ended && tick < limit) continue;
      if (executed.includes(0))
        throw new Error('Inactive seat: ' + JSON.stringify({ opponent, seat, sent, executed }));
      const winner = ended ? lastFrame.leaderboard.find((p) => !p.dead)?.uid : undefined;
      const self = lastFrame.leaderboard.find((p) => p.uid === SELF);
      return {
        opponent,
        map,
        large,
        fog,
        multi,
        seed,
        seat,
        tick,
        result: self.dead ? 'loss' : winner === SELF ? 'win' : 'timeout',
        ...(names.length > 2
          ? {
              names,
              alive: lastFrame.leaderboard.filter((p) => !p.dead).length,
              rank: self.dead ? names.length + 1 - self.dead : ended ? 1 : null,
            }
          : {}),
        executed,
        investments,
        checkpoints,
        ...(decisionMs && { decisionMs }),
      };
    }
  } finally {
    handles.forEach((h) => h.stop());
    mock.timers.reset();
  }
}

async function main() {
  const opponents = (process.env.OPPONENTS || 'apex,anti,v2,relay').split(',');
  for (const opponent of opponents) {
    const others = opponent.split('+');
    if (
      new Set(others).size !== others.length ||
      others.some((id) => id === SELF || !Object.hasOwn(entries, id))
    )
      throw new Error('Invalid lineup: ' + opponent);
  }
  const maps = (process.env.MAPS || 'random,maze,archipelago,mediterranean').split(',');
  const seeds = (process.env.SEEDS || 'relay-eval-1').split(',');
  const limit = Number(process.env.TICKS || 1000);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('TICKS must be a positive integer');
  const modes = (process.env.MODES || '000,001,010,011').split(',');
  for (const mode of modes) {
    if (!/^[01]{3}$/.test(mode)) throw new Error('MODES expects three bits for large/fog/multi');
    const [large, fog, multi] = [...mode].map((bit) => bit === '1');
    for (const seed of seeds)
      for (const map of maps)
        for (const opponent of opponents)
          for (let seat = 0; seat <= opponent.split('+').length; seat++) {
            const result = await play({ opponent, map, large, fog, multi, seed, seat, limit });
            console.log(JSON.stringify(result));
          }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
