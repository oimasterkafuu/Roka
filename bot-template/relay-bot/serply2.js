'use strict';

// Round-21 v2: deeper serial search against the rival's *real* next planner move.
//
// `./serply` (round 21 v1) priced exactly one tick with `./msim` and rolled the
// second tick out with a *symmetric* fixed policy (`./m2ply` `rollout`) for both
// sides. On the full 64-seed relay/clear cell it measured neutral: 61W/61L/6T
// against 59W/59L/10T, i.e. 19 win->loss and 19 loss->win flips, and the only
// net gain was timeout conversion. Its own report named the missing capability:
// simulate the rival's *actual* next planner move on the simulated board, the
// way `./mqueue` `predictAhead` does for multi-line, and search deeper than the
// one exact tick.
//
// This module does that. In a clear 1v1 room `./shadow` replays relay's own
// planner every frame and predicts its next order exactly (`shadow.armed` after
// 28 consecutive exact frames, which anti never reaches). The same replayed
// board carries relay's private bookkeeping (`lastFrom`/`lastMove`/`column`/
// `opening*`), so after simulating a tick with `./msim` the *real* planner can
// be asked again on that hypothetical board: `predictAhead` below clones the
// shadow board, overwrites grid/army/isolation with the simulated state, and
// calls `frozen/planner.chooseOrders` for `turn + k`. Relay emits exactly one
// order per tick in a single-line room, so this is the whole opponent model.
//
// Shape of one candidate's line:
//
//   tick + 1 : our candidate vs relay's predicted order, exact (`./msim`,
//              seat parity, growth, connectivity);
//   tick + 2 : our fixed `./m2ply` rollout vs relay's *real* order predicted on
//              the tick + 1 board;
//   tick + 3 : (plies = 3) the same again on the tick + 2 board;
//   value    : `./m2ply`'s army-unit value (army, land as the remaining income
//              stream, crown count and crown safety, ring width, isolation).
//
// Adoption reorders the candidate list and lets the planner's untouched
// `take()` loop emit the order, so `column` / `lastFrom` / `lastMove` / shadow
// recording and every other side effect stay exactly as they were.
//
// Gate: flag `BOT3_MEDIT_SERPLY2` (default on), clear single-line room,
// `!maze`, `shadow.armed`, `turn >= start`, and a per-tick wall-clock budget
// after which the search falls back to the stock choice.
//
// Round 25 adds the *wide* pool (`BOT3_MEDIT_SERPLY2_ALL`, default on, see
// SERPLY2.md round 25). The band above can only re-rank orders the planner
// already likes; the wide pool prices every legal order of ours on the live
// board with the exact tick + 1 value (`priceOne`, no opponent model at
// tick + 2) and gives the full two-ply line only to the best `wideK` of them.
// The stock choice is always one of those finalists, so the layer only
// deviates when the deeper line beats the planner's own pick by `wideMargin`.
// An order the planner never proposed is appended to its candidate list and
// promoted by index, so `take()` emits it unchanged and every side effect
// (`column`/`lastFrom`/`lastMove`/shadow recording) stays in the planner.
//
// The wide pool is the measured lever (+25 net wins over three seed ranges),
// but it costs ~33 ms per decision instead of ~2 ms, so its wall-clock cap is
// its own (`BOT3_MEDIT_SERPLY2_ALL_BUDGET`, 200 ms) and is kept far above the
// measured cost: the pre-pass is then never truncated and the layer is
// bit-reproducible regardless of the harness `BOT3_SERPLY2_BUDGET`.

const msim = require('./msim');
const m2ply = require('./m2ply');

let relay = null,
  unavailable = null;
try {
  // Predict the frozen control (the `relay` opponent) exactly when it is there;
  // fall back to the historical snapshot otherwise.
  relay = require('./frozen/planner');
} catch (error) {
  try {
    relay = require('./baseline/planner');
  } catch (fallback) {
    unavailable = fallback;
  }
}

function flag(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off';
}

function number(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

// Value weights are `./m2ply`'s measured defaults (army units), kept explicit
// so this layer tunes independently of the multi-line search.
const DEFAULTS = {
  enabled: true,
  // `band` only simulates candidates inside the planner's own near-tie band, so
  // the measured `./serial` ordering still decides everything that is not a
  // near-tie. `all` simulates the top-K regardless of score (diagnostic).
  mode: 'band',
  // Measured on the 64-seed relay/clear cell: 0.05 (the v1 band) was neutral,
  // 0.2 was negative, 0.1 lifted the cell to 55.5% from 46.1%.
  band: 0.1,
  start: 60,
  k: 8,
  margin: 5,
  // Whole horizon in ticks: 2 is the exact tick plus one tick with the rival's
  // real next planner move; 3 adds one more.
  plies: 2,
  // The opponent model at ticks >= 2. `real` replays relay on the simulated
  // board; `rollout` is the symmetric fake v1 used (diagnostic).
  ahead: 'real',
  budget: 28,
  land: 1,
  landCap: 5,
  // Remaining-income horizon for the land term. 250 was the round-21 default;
  // the mirror cell is a long compounding game and 500 measured +5 wins on the
  // 64-seed cell (36/24/4 on seeds 1-32 and 40/19/5 on the 33-64 holdout
  // against 32/30/2 and 39/21/4), so it ships at 500. See CROWNRACE.md.
  horizon: 500,
  crown: 120,
  ring: 1.5,
  mass: 0.5,
  cut: 1.5,
  guard: 0.5,
  stream: true,
  exchange: 1.5,
  decay: 0.95,
  width: 0.3,
  cheap: 0.5,
  reach: 2,
  fan: 0,
  // Round-25 wide pool (`BOT3_MEDIT_SERPLY2_ALL`): instead of the planner's own
  // near-tie band, price *every* legal order with the exact tick + 1 value and
  // give the full two-ply search only to the best `wideK` of them. This is the
  // only way to find an order the planner scores below its band (or drops with
  // a non-positive score). Ships on: measured +25 net wins on three disjoint
  // seed ranges (see SERPLY2.md round 25).
  wide: true,
  wideK: 8,
  // Pool cap for the tick + 1 pre-pass (0 = every legal order).
  wideN: 0,
  // Wall-clock safety valve for the wide search. Kept far above the measured
  // cost (~34 ms/tick for a ~150-order pool) so the pre-pass is never truncated
  // and the layer stays bit-reproducible; this is a cap, not the real cost.
  wideBudget: 200,
  // Adoption threshold in the wide regime. The stock `margin` = 5 is calibrated
  // for the planner's own near-tie band; over the whole legal set almost every
  // tick has an order that beats the stock pick by 5 army units, and adopting
  // that often (88%/tick) destroys the planner's multi-tick plan (3W/16L/13T on
  // seeds 1-16). 200 keeps the adoption rate at the band layer's magnitude.
  wideMargin: 200,
};

function config(overrides = {}, env = process.env) {
  return {
    enabled: overrides.enabled ?? flag(env.BOT3_MEDIT_SERPLY2, DEFAULTS.enabled),
    mode: overrides.mode ?? String(env.BOT3_SERPLY2_MODE ?? DEFAULTS.mode),
    band: overrides.band ?? number(env.BOT3_SERPLY2_BAND, DEFAULTS.band, 0, 1),
    start: overrides.start ?? number(env.BOT3_SERPLY2_START, DEFAULTS.start, 0, 500),
    k: overrides.k ?? number(env.BOT3_SERPLY2_K, DEFAULTS.k, 1, 32),
    margin: overrides.margin ?? number(env.BOT3_SERPLY2_MARGIN, DEFAULTS.margin, 0, 100000),
    plies: overrides.plies ?? number(env.BOT3_SERPLY2_PLIES, DEFAULTS.plies, 2, 3),
    ahead: overrides.ahead ?? String(env.BOT3_SERPLY2_AHEAD ?? (DEFAULTS.ahead === 'real' ? '1' : '0')),
    budget: overrides.budget ?? number(env.BOT3_SERPLY2_BUDGET, DEFAULTS.budget, 1, 200),
    land: overrides.land ?? number(env.BOT3_SERPLY2_LAND, DEFAULTS.land, 0, 1000),
    landCap: overrides.landCap ?? number(env.BOT3_SERPLY2_LAND_CAP, DEFAULTS.landCap, 1, 100),
    horizon: overrides.horizon ?? number(env.BOT3_SERPLY2_HORIZON, DEFAULTS.horizon, 50, 5000),
    crown: overrides.crown ?? number(env.BOT3_SERPLY2_CROWN, DEFAULTS.crown, 0, 100000),
    ring: overrides.ring ?? number(env.BOT3_SERPLY2_RING, DEFAULTS.ring, 0, 1000),
    mass: overrides.mass ?? number(env.BOT3_SERPLY2_MASS, DEFAULTS.mass, 0, 1000),
    cut: overrides.cut ?? number(env.BOT3_SERPLY2_CUT, DEFAULTS.cut, 0, 1000),
    guard: overrides.guard ?? number(env.BOT3_SERPLY2_GUARD, DEFAULTS.guard, 0, 1000),
    stream: overrides.stream ?? flag(env.BOT3_SERPLY2_STREAM, DEFAULTS.stream),
    exchange: overrides.exchange ?? number(env.BOT3_SERPLY2_EXCHANGE, DEFAULTS.exchange, 0, 20),
    decay: overrides.decay ?? number(env.BOT3_SERPLY2_DECAY, DEFAULTS.decay, 0.01, 1),
    width: overrides.width ?? number(env.BOT3_SERPLY2_WIDTH, DEFAULTS.width, 0, 1000),
    cheap: overrides.cheap ?? number(env.BOT3_SERPLY2_CHEAP, DEFAULTS.cheap, 0, 1000),
    reach: overrides.reach ?? number(env.BOT3_SERPLY2_REACH, DEFAULTS.reach, 1, 8),
    fan: overrides.fan ?? number(env.BOT3_SERPLY2_FAN, DEFAULTS.fan, 0, 4),
    wide: overrides.wide ?? flag(env.BOT3_MEDIT_SERPLY2_ALL, DEFAULTS.wide),
    wideK: overrides.wideK ?? number(env.BOT3_MEDIT_SERPLY2_ALL_K, DEFAULTS.wideK, 1, 64),
    wideN: overrides.wideN ?? number(env.BOT3_MEDIT_SERPLY2_ALL_N, DEFAULTS.wideN, 0, 4096),
    wideBudget:
      overrides.wideBudget ?? number(env.BOT3_MEDIT_SERPLY2_ALL_BUDGET, DEFAULTS.wideBudget, 1, 2000),
    wideMargin:
      overrides.wideMargin ?? number(env.BOT3_MEDIT_SERPLY2_ALL_MARGIN, DEFAULTS.wideMargin, 0, 100000),
  };
}

const statsOn = () => flag(process.env.BOT3_SERPLY2_STATS, false);

const totals = {
  ticks: 0,
  sims: 0,
  adopted: 0,
  gain: 0,
  aheadCalls: 0,
  aheadNull: 0,
  budgetHits: 0,
  ambiguous: 0,
  // Wide-pool counters (`BOT3_MEDIT_SERPLY2_ALL`, `BOT3_SERPLY2_STATS=1`).
  wideTicks: 0,
  widePool: 0,
  widePriced: 0,
  // Adoptions that re-rank a planner candidate, and adoptions of an order the
  // planner never proposed at all.
  wideRerank: 0,
  wideNew: 0,
  wideBudgetHits: 0,
  // Forward-accuracy probe (`BOT3_SERPLY2_CHECK=1`): the rival's turn + 2 order
  // predicted from the simulated tick + 1 board, compared against the exact
  // prediction `./shadow` makes from the real frame one planning turn later.
  plumbMatched: 0,
  plumbMissed: 0,
  checkSet: 0,
  checkMatched: 0,
  checkMissed: 0,
  ms: 0,
};

if (statsOn()) {
  process.on('exit', () => {
    if (!totals.ticks) return;
    process.stderr.write(`[serply2] ${JSON.stringify(totals)}\n`);
  });
}

function freshStore(size) {
  return {
    size,
    start: msim.createState(size),
    sim: msim.createState(size),
    // Isolation age carried across frames (the engine's 5% decay after the
    // grace window fires on the real counter, not on the wire's 1/2 flag).
    age: new Uint8Array(size),
    prevIso: new Uint8Array(size),
    // Previous base line's turn + 2 rival prediction, for the accuracy probe.
    expect: null,
    ticks: 0,
    sims: 0,
    adopted: 0,
  };
}

const keyOf = (op) => `${op.from}>${op.to}:${op.mode ?? 0}:${op.build ?? ''}`;

const asOp = (op, me) => ({
  from: op.from,
  to: op.to,
  mode: op.mode ?? 0,
  build: op.build ?? null,
  me,
});

// A board the live relay planner can be asked again on. The planner keeps its
// whole private state *on the board* (`opening`/`openingHome`/`homeApproach`,
// `column`/`columnTurn`, `lastFrom`/`lastMove`/`memory`/`lastSeen`, `lane`,
// `mqueue`, `shadow`, `mshapeLine`, `mhalfLine`, `mtuneLine`, `cut`, `land`, the
// fog bookkeeping and the `msimCtx`/`m2plyState` caches), so a partial copy
// reproduces the live decisions only by accident. Clone every mutable field and
// let the ahead call write to the clone: the frame-by-frame `./shadow` state
// stays untouched, and the prediction sees the same bookkeeping relay has.
function cloneBoard(src) {
  const board = {};
  for (const key of Object.keys(src)) {
    const value = src[key];
    if (ArrayBuffer.isView(value)) board[key] = value.slice();
    else if (Array.isArray(value))
      board[key] = value.map((item) => (Array.isArray(item) ? item.slice() : item));
    else if (value && typeof value === 'object') board[key] = structuredClone(value);
    else board[key] = value;
  }
  return board;
}

// Relay's real order for `turn` on the simulated board `state`: clone the
// shadow board's live bookkeeping, overwrite the three cell fields with the
// simulated state, and ask the planner again.
function predictAhead(pred, store, state, turn, players, teamOf) {
  const sh = pred?.state;
  const src = sh?.board;
  if (unavailable || !relay || !src || !state || src.size !== state.size) return null;
  const scratch = cloneBoard(src);
  scratch.grid_type.set(state.code);
  scratch.army_cnt.set(state.army);
  for (let i = 0; i < state.size; i++) scratch.isolated[i] = state.iso[i];
  scratch.fog.fill(0);
  const leaderboard = players.map((id) => ({
    id,
    team: teamOf(id),
    army: msim.armyTotal(state, id),
    land: msim.landTotal(state, id),
    dead: state.dead[id] ? 1 : 0,
  }));
  totals.aheadCalls += 1;
  let orders = [];
  try {
    orders = relay.chooseOrders(scratch, turn, leaderboard, false) ?? [];
  } catch (error) {
    totals.aheadNull += 1;
    return null;
  }
  return orders.map((op) => asOp(op, sh.relayMe));
}

// Simulate this candidate's line to `cfg.plies` and score the terminal board.
// `null` means the rival's response could not be reproduced (stand down).
function simulate(store, ctx, b, turn, me, foe, players, myOp, pred, cfg, teamOf) {
  msim.copyState(store.sim, store.start);
  const first = new Map([
    [me, [asOp(myOp, me)]],
    [foe, [asOp(pred, foe)]],
  ]);
  msim.step(store.sim, ctx, { turn: turn + 1, multi: false, players, queues: first });
  let last = turn + 1;
  let ahead = null;
  for (let ply = 2; ply <= cfg.plies; ply++) {
    let theirs;
    if (flag(cfg.ahead, false)) {
      theirs = predictAhead(pred, store, store.sim, last, players, teamOf);
      if (!theirs) return null;
      // `msim.step` drains the queues it is given, so keep a copy for the probe.
      ahead = theirs.map((op) => ({ ...op }));
    } else {
      theirs = m2ply.rollout(store.sim, ctx, foe, cfg);
    }
    const queues = new Map([
      [me, m2ply.rollout(store.sim, ctx, me, cfg)],
      [foe, theirs],
    ]);
    msim.step(store.sim, ctx, { turn: last + 1, multi: false, players, queues });
    last += 1;
  }
  store.sims += 1;
  return { value: m2ply.value(store.sim, ctx, me, foe, last, cfg), ahead };
}

function scoreOf(store, ctx, b, turn, pred, myOp, cfg, teamOf) {
  const me = b.me;
  const foe = pred.relayMe;
  const players = [me, foe].sort((a, c) => a - c);
  return simulate(store, ctx, b, turn, me, foe, players, myOp, pred, cfg, teamOf);
}

// The wide pool: every legal order of ours on the live board, not just the ones
// the planner scored into `candidates`. `msim` re-validates each order on the
// simulated board, so the shapes here are the engine's, and the planner's own
// team filter (`teams[j] === myTeam && ownerOf(tile[j]) !== me`) is reproduced
// so a team room never gets an order the planner would refuse.
function legalPool(b, ctx, me, teamOf) {
  const pool = [];
  const code = b.grid_type,
    army = b.army_cnt;
  for (let i = 0; i < b.size; i++) {
    if (msim.ownerOf(code[i]) !== me || b.isolated[i]) continue;
    if (army[i] >= msim.BUILD_COST) {
      if (msim.isCity(code[i])) pool.push({ from: i, to: i, mode: 2, build: 'c', me });
      else if (msim.isPlain(code[i])) pool.push({ from: i, to: i, mode: 2, build: 'b', me });
    }
    if (army[i] < 2) continue;
    for (const j of ctx.neighbors[i]) {
      if (msim.isMountain(code[j])) continue;
      const owner = msim.ownerOf(code[j]);
      if (owner > 0 && owner !== me && teamOf(owner) === teamOf(me)) continue;
      pool.push({ from: i, to: j, mode: 2, build: null, me });
    }
  }
  return pool;
}

// Exact tick + 1 value only (no tick + 2): the cheap pre-pass that ranks the
// whole legal set for the wide pool.
function priceOne(store, ctx, turn, me, foe, players, myOp, pred, cfg) {
  msim.copyState(store.sim, store.start);
  const queues = new Map([
    [me, [asOp(myOp, me)]],
    [foe, [asOp(pred, foe)]],
  ]);
  msim.step(store.sim, ctx, { turn: turn + 1, multi: false, players, queues });
  store.sims += 1;
  return m2ply.value(store.sim, ctx, me, foe, turn + 1, cfg);
}

// Returns the index of the candidate to promote to the planner's front, or -1
// to keep the stock choice.
function choose({ b, turn, candidates, pred, leaderboard, config: cfg = config() }) {
  if (!cfg.enabled || unavailable) return -1;
  if (!pred || !pred.armed || !candidates || !candidates.length) return -1;
  if (turn < cfg.start) return -1;
  const me = b.me;
  const foe = pred.relayMe;
  if (!Number.isInteger(foe) || foe === me) return -1;
  if (!Number.isInteger(pred.from) || pred.from < 0 || pred.from >= b.size) return -1;
  if (!Number.isInteger(pred.to) || pred.to < 0 || pred.to >= b.size) return -1;
  const sh = pred.state;
  if (!sh || !sh.board || sh.board.size !== b.size) return -1;
  // Relay emits exactly one order per tick in a single-line room; a longer
  // replayed queue would make the turn + 2 model ambiguous.
  if ((sh.queue?.length ?? 0) > 1) {
    totals.ambiguous += 1;
    return -1;
  }
  const teamById = new Map((leaderboard ?? []).map((p) => [p.id, p.team]));
  const teamOf = (id) => teamById.get(id) ?? id;
  const check = flag(process.env.BOT3_SERPLY2_CHECK, false);
  const started = performance.now();
  const ctx = b.msimCtx ?? (b.msimCtx = msim.contextOf(b));
  const store =
    b.serply2State && b.serply2State.size === b.size ? b.serply2State : (b.serply2State = freshStore(b.size));
  const players = [me, foe].sort((a, c) => a - c);
  if (check && store.expect && store.expect.turn === turn - 1) {
    const aheadOp = store.expect.op;
    const same =
      aheadOp &&
      aheadOp.from === pred.from &&
      aheadOp.to === pred.to &&
      (aheadOp.mode ?? 0) === (pred.mode ?? 0) &&
      (aheadOp.build ?? null) === (pred.build ?? null);
    if (same) totals.checkMatched += 1;
    else totals.checkMissed += 1;
  }
  store.expect = null;
  // Carry the isolation age: a cell that stays isolated keeps counting (the
  // wire only carries 1/grace or 2/decaying), so the simulated armies decay at
  // the same rate the engine's do.
  for (let i = 0; i < b.size; i++) {
    if (b.isolated[i]) store.age[i] = store.prevIso[i] ? Math.min(255, store.age[i] + 1) : 1;
    else store.age[i] = 0;
    store.prevIso[i] = b.isolated[i] ? 1 : 0;
  }
  msim.loadBoard(store.start, b, store.age);
  // Plumbing probe (`BOT3_SERPLY2_PLUMB=1`): replaying relay on the *real*
  // frame board must reproduce `./shadow`'s exact order. Any miss here is a
  // clone/bookkeeping bug, not a simulation-fidelity difference.
  if (flag(process.env.BOT3_SERPLY2_PLUMB, false)) {
    const p = predictAhead(pred, store, store.start, turn, players, teamOf);
    const same =
      p &&
      p.length === 1 &&
      p[0].from === pred.from &&
      p[0].to === pred.to &&
      (p[0].mode ?? 0) === (pred.mode ?? 0) &&
      (p[0].build ?? null) === (pred.build ?? null);
    if (same) totals.plumbMatched += 1;
    else totals.plumbMissed += 1;
  }
  const seen = new Set();
  const finalists = [];
  if (cfg.wide) {
    // Wide pool: rank every legal order by the exact tick + 1 value, then price
    // only the best `wideK` with the full two-ply line. The planner's own top
    // choice is always a finalist so the stock pick stays the base.
    const pool = legalPool(b, ctx, me, teamOf);
    const priced = [];
    const cap = cfg.wideN > 0 ? Math.min(cfg.wideN, pool.length) : pool.length;
    for (let index = 0; index < cap; index++) {
      priced.push({
        op: pool[index],
        v: priceOne(store, ctx, turn, me, foe, players, pool[index], pred, cfg),
      });
      totals.widePriced += 1;
      if (performance.now() - started > cfg.wideBudget) {
        totals.wideBudgetHits += 1;
        break;
      }
    }
    totals.wideTicks += 1;
    totals.widePool += cap;
    priced.sort((a, c) => c.v - a.v);
    const byKey = new Map();
    for (let index = 0; index < candidates.length; index++) {
      const key = keyOf(candidates[index]);
      if (!byKey.has(key)) byKey.set(key, index);
    }
    const seenFinal = new Set();
    finalists.push({ op: candidates[0], index: 0 });
    seenFinal.add(keyOf(candidates[0]));
    for (const row of priced) {
      if (finalists.length >= cfg.wideK) break;
      const key = keyOf(row.op);
      if (seenFinal.has(key)) continue;
      seenFinal.add(key);
      finalists.push({ op: row.op, index: byKey.get(key) ?? -1 });
    }
  } else {
    const limit = Math.min(cfg.k, candidates.length);
    const top = candidates[0].score;
    const floor = cfg.mode === 'band' ? top * (1 - cfg.band) : -Infinity;
    for (let index = 0; index < limit; index++) {
      const op = candidates[index];
      const key = keyOf(op);
      if (seen.has(key)) continue;
      seen.add(key);
      if (op.score < floor) break;
      finalists.push({ op, index });
    }
  }
  let best = 0,
    bestScore = -Infinity,
    base = null,
    baseScore = -Infinity;
  for (let slot = 0; slot < finalists.length; slot++) {
    const row = finalists[slot];
    const result = simulate(store, ctx, b, turn, me, foe, players, row.op, pred, cfg, teamOf);
    if (result === null) {
      totals.aheadNull += 1;
      return -1;
    }
    const score = result.value;
    if (slot === 0) {
      base = row.op;
      baseScore = score;
      best = 0;
      bestScore = score;
      if (check && result.ahead?.length) {
        store.expect = { turn, op: result.ahead[0] };
        totals.checkSet += 1;
      }
    } else if (score > bestScore) {
      bestScore = score;
      best = slot;
    }
    if (score > 1e6) break; // a simulated kill ends the search
    if (performance.now() - started > (cfg.wide ? cfg.wideBudget : cfg.budget)) {
      totals.budgetHits += 1;
      break;
    }
  }
  store.ticks += 1;
  totals.ticks += 1;
  totals.sims += store.sims;
  store.sims = 0;
  totals.ms += performance.now() - started;
  if (!base || best === 0) return -1;
  if (bestScore - baseScore < (cfg.wide ? cfg.wideMargin : cfg.margin)) return -1;
  store.expect = null;
  store.adopted += 1;
  totals.adopted += 1;
  totals.gain += bestScore - baseScore;
  const winner = finalists[best];
  // An order the planner never proposed is appended so the caller can promote it
  // by index; the planner's `take()` loop then emits it unchanged.
  if (winner.index < 0) {
    totals.wideNew += 1;
    candidates.push(winner.op);
    if (process.env.BOT3_SERPLY2_TRACE === '1')
      process.stderr.write(
        `[serply2] t${turn} wide ${keyOf(candidates[0])} -> ${keyOf(winner.op)} ` +
          `gain=${(bestScore - baseScore).toFixed(2)}\n`,
      );
    return candidates.length - 1;
  }
  if (cfg.wide) totals.wideRerank += 1;
  if (process.env.BOT3_SERPLY2_TRACE === '1')
    process.stderr.write(
      `[serply2] t${turn} adopt ${keyOf(candidates[0])} -> ${keyOf(candidates[winner.index])} ` +
        `gain=${(bestScore - baseScore).toFixed(2)}\n`,
    );
  return winner.index;
}

module.exports = {
  config,
  choose,
  scoreOf,
  freshStore,
  predictAhead,
  legalPool,
  totals,
  DEFAULTS,
  unavailable,
};
