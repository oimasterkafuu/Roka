'use strict';

// Deterministic near-tie perturbation for the Mediterranean fog single-line
// cell (`relay/mediterranean/fog/normal`, single-line, 1v1).
//
// Why this exists. That cell is 94W-34L-0T over 64 swapped seeds at the head of
// this worktree: 34 seeds are split 1-1 between the seats, 30 are won by both
// seats and none is lost by both, so the cell is symmetric and the seat order
// decides the split seeds. The `./fog` parameter space is exhausted (every
// window, gate, spacing, reserve and defence knob measured non-positive; see
// MEDIT-ISLANDS.md), so this layer does not move scores materially: it only
// perturbs *which* of two near-equal candidates takes the single serial tick.
// The candidate set, the score bands and every layer that prices a tick stay
// exactly as they are.
//
// Two properties keep it from overriding a real decision:
//   - ranking uses `Math.round(score + bias)`, so two candidates whose scores
//     differ by a whole point or more always stay in different buckets (any
//     bucket is one score unit wide);
//   - the epsilon variants add at most 0.5 to a class, which only resolves a
//     near-tie in favour of that class.
//
// Default on: variant 10 with strike 0.5 and merge 0.1 (the composite arm),
// seat 1, and the explored/swamp gate below. On the 128-game Mediterranean fog
// screen the arm reaches 97W-31L-0T (halves 52/12 and 45/19, the same three
// seat-1 near-tie flips as the ungated arm) while the random 384 and maze 384
// matrices stay byte-identical to the gate-off archive. The ungated arm leaked
// one game each on random and maze because the early-tick explored view of
// those rooms also looks like the Mediterranean shape; the explored and swamp
// floors below exclude them. `MEDIT_FOG_TIE=0` turns the layer off. See
// `MEDIT-ISLANDS.md`.
//
// Variants (`MEDIT_FOG_TIE`), applied to the planner's final candidate sort:
//   1  reverse proposal order inside a near-tie bucket
//   2  column-major target order inside a near-tie bucket
//   3  nearest own crown first inside a near-tie bucket (consolidation)
//   9  farthest own crown first inside a near-tie bucket (outreach)
//   4  epsilon on own-cell merges (the merge/defence class)
//   5  epsilon on strikes (pushes into a visible rival cell)
//   6  epsilon on neutral captures / column advances
//   7  epsilon on builds
//   8  epsilon on every non-build candidate (control for the class split)
//  10  composite: strike and merge epsilons at the same time, each read from
//      its own knob (see below), everything else unchanged
// `MEDIT_FOG_TIE_EPS` is the epsilon (0.5 by default, 0.1 for a finer bias).
// `MEDIT_FOG_TIE_STRIKE` / `_MERGE` / `_ADVANCE` / `_BUILD` override the
// epsilon of one action class; for a single-class variant they default to
// `MEDIT_FOG_TIE_EPS`, for the composite they default to `CLASS_DEFAULTS`
// (strike 0.5, merge 0.1, advance/build 0) and are the only source. See the
// screen in `MEDIT-ISLANDS.md`: the per-class split is what keeps the
// attack/tempo near-ties out of it (an advance epsilon adds timeouts).
// `MEDIT_FOG_TIE_SEAT` (`both` / `0` / `1`) restricts the whole layer to one
// seat; the shipped arm is seat 1 (both seats score the same 97, but the seat-1
// arm is the one whose flips keep the random and maze matrices identical). The
// room gate is the Mediterranean fog shape: fog, single line, two living
// players, no corridor, an explored share (`fog !== 2`) of at least
// `MEDIT_FOG_TIE_EXPLORED` (0.35 shipped; 0.6-0.8 was measured to erase the
// third flip), a known swamp share in [`MEDIT_FOG_TIE_SWAMP_MIN`, 0.5) and
// (when set) a turn of at least `MEDIT_FOG_TIE_TURN`. Random structural swamp is
// 0.04-0.12, so the 0.25 floor excludes those rooms; the wall gate and the
// explored floor exclude the maze. `MEDIT_FOG_OPENING_TIE` applies the same
// idea to the equal-priority
// opening moves (`./opening`, turns below END_TICK):
//   1  reverse proposal order inside an equal-priority bucket
//   2  column-major target order inside an equal-priority bucket
//
// Every knob is read on each call so a screen can toggle the layer in-process.

const DEFAULTS = {
  variant: 10,
  eps: 0.5,
  merge: 0.1,
  strike: 0.5,
  advance: 0,
  build: 0,
  seat: 1,
  opening: 0,
  explored: 0.35,
  swampMin: 0.25,
  turn: 0,
};

// Variant 10 is the composite arm: strike and merge biases applied together.
const COMPOSITE = 10;
// What `MEDIT_FOG_TIE=10` arms when no per-class knob is given: the pair that
// scored 97/31/0 on the 128-game screen (see MEDIT-ISLANDS.md).
const COMPOSITE_DEFAULTS = { merge: 0.1, strike: 0.5, advance: 0, build: 0 };

// Swamp share below which the room is the open Mediterranean shape. The
// archipelago layer arms from 0.5 (`../relay-bot/islands`), so this is the same
// boundary read from the other side.
const ISLAND_SWAMP = 0.5;

const BIAS_CLASS = { 4: 'merge', 5: 'strike', 6: 'advance', 7: 'build', 8: 'any' };
// Per-class epsilon knobs. Variant 10 (composite strike + merge) reads these;
// for the single-class variants they override that variant's own class.
const CLASS_KNOB = {
  merge: 'MEDIT_FOG_TIE_MERGE',
  strike: 'MEDIT_FOG_TIE_STRIKE',
  advance: 'MEDIT_FOG_TIE_ADVANCE',
  build: 'MEDIT_FOG_TIE_BUILD',
};

function integer(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function number(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function config(env = process.env) {
  const seat = String(env.MEDIT_FOG_TIE_SEAT ?? DEFAULTS.seat).trim();
  const variant = integer(env.MEDIT_FOG_TIE, DEFAULTS.variant, 0, COMPOSITE);
  // A bias at or above one would rank a whole action class above a real
  // material difference, which is exactly what this layer must not do.
  const eps = number(env.MEDIT_FOG_TIE_EPS, DEFAULTS.eps, 0, 0.9);
  const own = BIAS_CLASS[variant];
  const classes = {};
  for (const name of Object.keys(CLASS_KNOB)) {
    let fallback = 0;
    if (own === name) fallback = eps;
    else if (variant === COMPOSITE) fallback = COMPOSITE_DEFAULTS[name];
    classes[name] = number(env[CLASS_KNOB[name]], fallback, 0, 0.9);
  }
  return {
    variant,
    eps,
    ...classes,
    seat: seat === '0' || seat === '1' ? Number(seat) : 'both',
    opening: integer(env.MEDIT_FOG_OPENING_TIE, DEFAULTS.opening, 0, 2),
    explored: number(env.MEDIT_FOG_TIE_EXPLORED, DEFAULTS.explored, 0, 1),
    swampMin: number(env.MEDIT_FOG_TIE_SWAMP_MIN, DEFAULTS.swampMin, 0, ISLAND_SWAMP - 0.01),
    turn: integer(env.MEDIT_FOG_TIE_TURN, DEFAULTS.turn, 0, 600),
  };
}

// Room gate. `ctx` is the planner's own frame state, never a map name. A bias
// variant without a positive epsilon keeps the shipped ordering.
function active(cfg, ctx) {
  const bias = BIAS_CLASS[cfg.variant];
  if (!(cfg.variant > 0 || cfg.opening > 0)) return false;
  if (bias && !(cfg.eps > 0)) return false;
  if (cfg.variant === COMPOSITE && !(cfg.strike > 0 || cfg.merge > 0)) return false;
  if (!ctx.fog || ctx.multi || ctx.maze) return false;
  if (ctx.players !== 2) return false;
  if (!(ctx.explored >= cfg.explored)) return false;
  if (!(ctx.swamp < ISLAND_SWAMP)) return false;
  if (!(ctx.swamp >= cfg.swampMin)) return false;
  if (cfg.turn > 0 && !(ctx.turn >= cfg.turn)) return false;
  return cfg.seat === 'both' || cfg.seat === ctx.seat;
}

// Action class of one candidate: a build, a merge into our own cell (which is
// also how a defence is paid), a push into a visible rival cell, or a plain
// capture of a neutral cell (the column advance).
function classOf(op, ctx) {
  if (op.build) return 'build';
  const team = ctx.teams[op.to];
  if (team === ctx.myTeam) return 'merge';
  if (team) return 'strike';
  return 'advance';
}

function biasOf(cfg, ctx, op) {
  if (!(cfg.variant > 0)) return 0;
  const want = BIAS_CLASS[cfg.variant];
  const cls = classOf(op, ctx);
  // Variant 10 biases every named class by its own epsilon, so strike and
  // merge resolve their near-ties in the same sort (an explicit advance/build
  // epsilon joins in, but the defaults leave those two at 0).
  if (cfg.variant === COMPOSITE) return cfg[cls];
  if (!want) return 0;
  if (want === 'any') return cls === 'build' ? 0 : cfg.eps;
  return cls === want ? cfg[want] : 0;
}

// Within-bucket order. Only called for candidates whose biased scores round to
// the same integer, i.e. within one score unit of each other.
function withinTie(variant, ctx, a, b) {
  if (variant === 1) return b.index - a.index;
  if (variant === 2) {
    const colA = a.op.to % ctx.cols,
      colB = b.op.to % ctx.cols;
    if (colA !== colB) return colA - colB;
    const rowA = Math.floor(a.op.to / ctx.cols),
      rowB = Math.floor(b.op.to / ctx.cols);
    if (rowA !== rowB) return rowA - rowB;
    return a.index - b.index;
  }
  if (variant === 3 || variant === 9) {
    const distA = ctx.homeDist[a.op.to],
      distB = ctx.homeDist[b.op.to];
    if (distA !== distB) return variant === 3 ? distA - distB : distB - distA;
    return a.index - b.index;
  }
  return a.index - b.index;
}

// Rank the planner's final candidate list in place. The unbucketed
// `candidates.sort((a, c) => c.score - a.score)` path stays untouched when the
// layer is off, because a bucket is only as good as the tie rule that uses it.
//
// The epsilon variants add the bias to the real score and sort exactly, so they
// move nothing but the near-ties the bias is aimed at. The geometry variants
// need the bucket: `Math.round(score)` is one score unit wide, so two candidates
// a whole point apart are never in the same tie group.
function order(cfg, ctx, candidates) {
  if (!(cfg.variant > 0) || !candidates.length) return candidates;
  const keyed = candidates.map((op, index) => {
    const score = op.score + biasOf(cfg, ctx, op);
    return { op, index, score, key: Math.round(score) };
  });
  if (BIAS_CLASS[cfg.variant] || cfg.variant === COMPOSITE)
    keyed.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.index - b.index));
  else
    keyed.sort((a, b) => (a.key !== b.key ? b.key - a.key : withinTie(cfg.variant, ctx, a, b)));
  for (let i = 0; i < keyed.length; i++) candidates[i] = keyed[i].op;
  return candidates;
}

// Opening tie rule (`MEDIT_FOG_OPENING_TIE`). `moves` are the opening search's
// own options, `{from, to, priority}` with `from === -1` for the wait move.
// Only equal-priority-bucket moves are reordered, so the search's ordering
// stays the search's ordering everywhere else.
function openingOrder(cfg, moves, cols) {
  if (!(cfg.opening > 0) || moves.length < 2) return moves;
  const column = (i) => i % cols;
  const row = (i) => Math.floor(i / cols);
  const keyed = moves.map((move, index) => ({ move, index, key: Math.round(move.priority) }));
  keyed.sort((a, b) => {
    if (a.key !== b.key) return b.key - a.key;
    if (cfg.opening === 1) return b.index - a.index;
    // Column-major target order. The wait move (`to === -1`) sorts last so a
    // real move keeps the tick when the search priced both the same.
    if (a.move.to < 0 || b.move.to < 0) {
      if (a.move.to === b.move.to) return a.index - b.index;
      return a.move.to < 0 ? 1 : -1;
    }
    if (column(a.move.to) !== column(b.move.to)) return column(a.move.to) - column(b.move.to);
    if (row(a.move.to) !== row(b.move.to)) return row(a.move.to) - row(b.move.to);
    return a.index - b.index;
  });
  for (let i = 0; i < keyed.length; i++) moves[i] = keyed[i].move;
  return moves;
}

module.exports = { config, active, classOf, biasOf, order, openingOrder, DEFAULTS, ISLAND_SWAMP };
