'use strict';

// Two-ply search for clear single-line rooms (mirror cell).
//
// The durable asset against `relay` is `./shadow`: in a clear 1v1 room it
// replays the rival's own planner every frame and predicts its next order
// exactly, and only arms after 28 consecutive exact frames (`shadow.armed`),
// which anti never reaches. The rival stays one-ply greedy. Until now the
// planner spent that prediction only on score nudges (`shadow.js` `adjust`),
// which is why the single-line mirror stayed at ~46%.
//
// This module turns the prediction into a search over the tick that is actually
// about to resolve. In a single-line room the engine runs exactly one order per
// player per tick, so one tick is one decision and the interaction is the whole
// game:
//
//   * the seat that resolves first can take the other's *source* cell, which
//     discards the order it was about to execute (measured in MIRROR.md: 1.27%
//     of our orders are discarded when we resolve second, 0.66% when first);
//   * a capture into a cell the rival is about to take is a 1:1 army swap, not
//     land.
//
// The planner's own scores cannot see any of that: they price the board as if
// our order always executes. So the search simulates the resolved tick exactly
// with `./msim` (turn parity, seat order, growth, connectivity), rolls one more
// tick forward with `./m2ply`'s fixed rollout for both sides, and scores the
// resulting board with `./m2ply`'s value function. The planner's own top
// candidate is the baseline; a candidate replaces it only past `margin`.
//
// Adoption reorders the candidate list (the chosen order becomes candidate 0)
// and lets the planner's untouched `take()` loop emit it. That keeps every side
// effect (`column`, `lastFrom`/`lastMove`, shadow recording) exactly as it was,
// so the layer can never produce an order the planner would not have accepted.
//
// Gate: clear single-line rooms only, `shadow.armed` only, turn >= `start`
// (the opening is `./opening`'s and is left alone), and the flag is OFF by
// default. With the flag off nothing here runs at all: the planner's output is
// byte-identical to the checked-in baseline.

const msim = require('./msim');
const m2ply = require('./m2ply');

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
// so this layer can be tuned without moving the multi-line search.
const DEFAULTS = {
  enabled: false,
  // `crown` is a safety net: it acts only on frames where the exact simulated
  // tick loses our last crown, and then picks the best surviving candidate.
  // `veto` overrides only frames where the rival's exact order provably breaks
  // the planner's own order (source stolen, or the target is taken first, so a
  // capture becomes a 1:1 swap). `value` overrides every frame the simulated
  // value prefers, which measured negative and is kept as a diagnostic.
  mode: 'band',
  // `band` keeps the layer inside the planner's own near-tie band: only
  // candidates within `band` (relative score) of the stock top are simulated,
  // so the measured `./serial` ordering still decides everything that is not a
  // near-tie.
  band: 0.05,
  // The opening branch owns the first ~50 ticks and the shadow gate arms around
  // tick 28, so the search starts after the burst.
  start: 60,
  k: 10,
  margin: 5,
  budget: 24,
  plies: 1,
  land: 1,
  landCap: 5,
  horizon: 250,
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
};

function config(overrides = {}, env = process.env) {
  return {
    enabled: overrides.enabled ?? flag(env.BOT3_MEDIT_SERPLY, DEFAULTS.enabled),
    mode: overrides.mode ?? String(env.BOT3_SERPLY_MODE ?? DEFAULTS.mode),
    band: overrides.band ?? number(env.BOT3_SERPLY_BAND, DEFAULTS.band, 0, 1),
    start: overrides.start ?? number(env.BOT3_SERPLY_START, DEFAULTS.start, 0, 500),
    k: overrides.k ?? number(env.BOT3_SERPLY_K, DEFAULTS.k, 1, 32),
    margin: overrides.margin ?? number(env.BOT3_SERPLY_MARGIN, DEFAULTS.margin, 0, 100000),
    budget: overrides.budget ?? number(env.BOT3_SERPLY_BUDGET, DEFAULTS.budget, 1, 200),
    plies: overrides.plies ?? number(env.BOT3_SERPLY_PLIES, DEFAULTS.plies, 1, 2),
    land: overrides.land ?? number(env.BOT3_SERPLY_LAND, DEFAULTS.land, 0, 1000),
    landCap: overrides.landCap ?? number(env.BOT3_SERPLY_LAND_CAP, DEFAULTS.landCap, 1, 100),
    horizon: overrides.horizon ?? number(env.BOT3_SERPLY_HORIZON, DEFAULTS.horizon, 50, 5000),
    crown: overrides.crown ?? number(env.BOT3_SERPLY_CROWN, DEFAULTS.crown, 0, 100000),
    ring: overrides.ring ?? number(env.BOT3_SERPLY_RING, DEFAULTS.ring, 0, 1000),
    mass: overrides.mass ?? number(env.BOT3_SERPLY_MASS, DEFAULTS.mass, 0, 1000),
    cut: overrides.cut ?? number(env.BOT3_SERPLY_CUT, DEFAULTS.cut, 0, 1000),
    guard: overrides.guard ?? number(env.BOT3_SERPLY_GUARD, DEFAULTS.guard, 0, 1000),
    stream: overrides.stream ?? flag(env.BOT3_SERPLY_STREAM, DEFAULTS.stream),
    exchange: overrides.exchange ?? number(env.BOT3_SERPLY_EXCHANGE, DEFAULTS.exchange, 0, 20),
    decay: overrides.decay ?? number(env.BOT3_SERPLY_DECAY, DEFAULTS.decay, 0.01, 1),
    width: overrides.width ?? number(env.BOT3_SERPLY_WIDTH, DEFAULTS.width, 0, 1000),
    cheap: overrides.cheap ?? number(env.BOT3_SERPLY_CHEAP, DEFAULTS.cheap, 0, 1000),
    reach: overrides.reach ?? number(env.BOT3_SERPLY_REACH, DEFAULTS.reach, 1, 8),
    fan: overrides.fan ?? number(env.BOT3_SERPLY_FAN, DEFAULTS.fan, 0, 4),
  };
}

const statsOn = () => flag(process.env.BOT3_SERPLY_STATS, false);

const totals = { ticks: 0, sims: 0, wasted: 0, adopted: 0, gain: 0, budgetHits: 0, ms: 0 };

if (statsOn()) {
  process.on('exit', () => {
    if (!totals.ticks) return;
    process.stderr.write(`[serply] ${JSON.stringify(totals)}\n`);
  });
}

function freshStore(size) {
  return { size, start: msim.createState(size), sim: msim.createState(size), ticks: 0, sims: 0, adopted: 0 };
}

const keyOf = (op) => `${op.from}>${op.to}:${op.mode ?? 0}:${op.build ?? ''}`;

const asOp = (op, me) => ({
  from: op.from,
  to: op.to,
  mode: op.mode ?? 0,
  build: op.build ?? null,
  me,
});

// Simulate tick `turn + 1` exactly (our order against the predicted rival
// order, in engine seat order), then one rollout tick for both sides, and score
// the resulting board. `executed` is what the engine made of our own order (0
// means the rival took the source or the order was illegal) and `land` is the
// land we gained on tick + 1 only, which is the part the planner believed it was
// buying.
function simulate(store, ctx, b, turn, me, foe, players, myOp, foeOp, cfg) {
  msim.copyState(store.sim, store.start);
  const first = new Map([
    [me, [asOp(myOp, me)]],
    [foe, foeOp ? [asOp(foeOp, foe)] : []],
  ]);
  const executed = msim.step(store.sim, ctx, { turn: turn + 1, multi: false, players, queues: first });
  const mine = executed.get(me) ?? 0;
  let last = turn + 1;
  if (cfg.plies > 1) {
    const second = new Map([
      [me, m2ply.rollout(store.sim, ctx, me, cfg)],
      [foe, m2ply.rollout(store.sim, ctx, foe, cfg)],
    ]);
    msim.step(store.sim, ctx, { turn: turn + 2, multi: false, players, queues: second });
    last = turn + 2;
  }
  const land = msim.landTotal(store.sim, me);
  store.sims += 1;
  return { value: m2ply.value(store.sim, ctx, me, foe, last, cfg), executed: mine, land };
}

function scoreOf(store, ctx, b, turn, me, foe, players, myOp, foeOp, cfg) {
  return simulate(store, ctx, b, turn, me, foe, players, myOp, foeOp, cfg).value;
}

// Returns the index of the candidate to promote to the planner's front, or -1
// to keep the stock choice. The caller only reorders `candidates`, so an
// adopted order still goes through the planner's own `take()` loop.
function choose({ b, turn, candidates, pred, config: cfg = config() }) {
  if (!cfg.enabled || !pred || !pred.armed || !candidates || !candidates.length) return -1;
  if (turn < cfg.start) return -1;
  const me = b.me;
  const foe = pred.relayMe;
  if (!Number.isInteger(foe) || foe === me) return -1;
  if (!Number.isInteger(pred.from) || pred.from < 0 || pred.from >= b.size) return -1;
  const started = performance.now();
  const ctx = b.msimCtx ?? (b.msimCtx = msim.contextOf(b));
  const store =
    b.serplyState && b.serplyState.size === b.size
      ? b.serplyState
      : (b.serplyState = freshStore(b.size));
  const players = [me, foe].sort((a, c) => a - c);
  msim.loadBoard(store.start, b, null);
  let landBefore = 0;
  for (let i = 0; i < b.size; i++) if (msim.ownerOf(b.grid_type[i]) === me) landBefore += 1;
  const limit = Math.min(cfg.k, candidates.length);
  const seen = new Set();
  const results = [];
  const top = candidates[0].score;
  const floor = cfg.mode === 'band' ? top * (1 - cfg.band) : -Infinity;
  let best = -1,
    bestScore = -Infinity,
    base = null;
  for (let index = 0; index < limit; index++) {
    const op = candidates[index];
    const key = keyOf(op);
    if (seen.has(key)) continue;
    seen.add(key);
    if (op.score < floor) break;
    const result = simulate(store, ctx, b, turn, me, foe, players, op, pred, cfg);
    results[index] = result.executed;
    if (index === 0) {
      base = result;
      // The planner priced the order as if it always executes. Two cases are
      // provably wrong once the rival's exact order is known: the order cannot
      // execute at all (the rival takes its source), or its target is the cell
      // the rival takes first, so a capture becomes a 1:1 army swap. Only those
      // frames may be overridden in the `veto` mode; everything else keeps the
      // measured `./serial` ordering.
      const contested = !op.build && (op.to === pred.to || op.from === pred.to);
      const wasted = result.executed === 0 || (contested && !op.build && result.land <= landBefore);
      if (cfg.mode === 'veto' && !wasted) return -1;
      if (cfg.mode === 'veto') totals.wasted += 1;
      // `crown` is the safety-net variant: act only when the exact tick proves
      // the stock order loses our last crown (the value function returns -1e7).
      if (cfg.mode === 'crown' && result.value > -1e6) return -1;
    }
    if (result.value > bestScore) {
      bestScore = result.value;
      best = index;
    }
    if (result.value > 1e6) break; // a simulated kill ends the search
    if (performance.now() - started > cfg.budget) {
      totals.budgetHits += 1;
      break;
    }
  }
  store.ticks += 1;
  totals.ticks += 1;
  totals.sims += store.sims;
  store.sims = 0;
  totals.ms += performance.now() - started;
  if (!base || best <= 0) return -1;
  if (bestScore - base.value < cfg.margin) return -1;
  if (cfg.mode === 'veto' && results[best] === 0) return -1;
  store.adopted += 1;
  totals.adopted += 1;
  totals.gain += bestScore - base.value;
  if (process.env.BOT3_SERPLY_TRACE === '1')
    process.stderr.write(
      `[serply] t${turn} adopt ${keyOf(candidates[0])} -> ${keyOf(candidates[best])} ` +
        `gain=${(bestScore - base.value).toFixed(2)}\n`,
    );
  return best;
}

module.exports = { config, choose, scoreOf, freshStore, totals, DEFAULTS };
