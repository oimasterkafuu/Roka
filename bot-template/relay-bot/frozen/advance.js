'use strict';

// Clear-room advance layer: keep the column moving at the rival, not inside our
// own empire.
//
// Diagnosis (CLEAR.md). On the acceptance clear single-line room the timeouts
// are not failed endgames: the empire stops advancing. Traced
// `relay/baseline-19/seat 1` (relay opponent): from tick 400 to 1000 the executed
// orders are 196/186/200 own-cell merges per 200 ticks and 0-1 attacks on rival
// cells, and at tick 1000 we hold 37 crowns / 57 land / 15167 army against 22 /
// 31 / 12117 -- total material superiority, zero contact, 1000-tick timeout. Two
// more shapes in CLEAR.md: `anti/26/seat 1` ends with the rival on 2 crowns and
// 38 army while we spend 132 of the last 200 ticks merging and 13 building, and
// `anti/13/seat 0` spends all 200 on own merges.
//
// Why. A `single` room is scored entirely by `./single-front`
// (`planner.js`: `if (front) { propose(evaluateFrontMove(...)); continue; }`, so
// the generic branch with its `285 + ...` advance band is unreachable there).
// Inside that function a capture is priced 63-100 while an own-cell merge that
// walks the same crown-distance field is priced `495 - 7*goal` (`march`,
// `finalApproach`, and the `movingToCrown` band), i.e. five times more. Both
// moves lower the field, so the frontier never takes the cell in front of it:
// the empire feeds itself and the front cells wait. The second lock is
// `required`: `assaultStrength` prices the *whole* remaining route, so a
// 374-army column four cells from a rival crown needs 3921 and never stages.
//
// Behaviour: a capture the engine resolves (`repulse === 0`), that lands next to
// nothing lethal (`immediate[j] < send`), that carries `minSend` army and that
// strictly lowers the crown-distance field is priced at that same own-merge band
// plus `delta` (default 90). It is a tie-break between two ways of walking down
// one field, not a takeover: the site funding (675), the defence, the cut, the
// closing funnel (940+) and a crown strike all stay above it. Only the clear
// serial room reads it; fog rooms keep their own column, `strike` and paint cap.
// `BOT3_ADVANCE=0` restores the inherited behaviour.
//
// The band is the inherited own-merge "advance toward the crown" band
// (`495 - 7 * targetMoves`, see ./single-front) plus `delta`, so the rule is a
// tie-break between two ways of walking down the same field rather than a
// takeover: it keeps the layer under the site funding (675) and the funnel
// (940+) for every distance the planner actually reaches.
const DEFAULT_SCORE = 495;
const DEFAULT_SLOPE = 7;
const DEFAULT_DELTA = 90;
const DEFAULT_MIN_SEND = 16;
const DEFAULT_TURN = 0;

function number(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function flag(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off';
}

// Read on every call so tests and A/B runs can toggle the layer in-process.
function advanceConfig(overrides = {}, env = process.env) {
  return {
    enabled: overrides.enabled ?? flag(env.BOT3_ADVANCE, true),
    score: overrides.score ?? number(env.BOT3_ADVANCE_SCORE, DEFAULT_SCORE, 0, 4000),
    slope: overrides.slope ?? number(env.BOT3_ADVANCE_SLOPE, DEFAULT_SLOPE, 0, 100),
    delta: overrides.delta ?? number(env.BOT3_ADVANCE_DELTA, DEFAULT_DELTA, 0, 4000),
    minSend: overrides.minSend ?? number(env.BOT3_ADVANCE_SEND, DEFAULT_MIN_SEND, 0, 1000),
    turn: overrides.turn ?? number(env.BOT3_ADVANCE_TURN, DEFAULT_TURN, 0, 100000),
  };
}

// Corridor boards: `evaluateFrontMove` only takes over from `SINGLE_FROM` (250)
// there, and the band was measured on open maps, so the rule stays off. The
// regression matrix `training/evaluate-maze.cjs` (relay x maze x clear x single,
// 16 seeds) is the guard: with the rule live it flipped 13 of 32 games for a net
// zero, so the gate buys the inherited behaviour for free. One function decides
// that, so the planner and the tests cannot drift apart (see RISK.md).
function advanceLayer(maze, overrides = {}, env = process.env) {
  const config = advanceConfig(overrides, env);
  // An explicit `enabled` is an A/B run forcing the layer; the room gate only
  // decides the default.
  return maze && overrides.enabled === undefined ? { ...config, enabled: false } : config;
}

module.exports = {
  advanceConfig,
  advanceLayer,
  DEFAULT_SCORE,
  DEFAULT_SLOPE,
  DEFAULT_DELTA,
  DEFAULT_MIN_SEND,
  DEFAULT_TURN,
};
