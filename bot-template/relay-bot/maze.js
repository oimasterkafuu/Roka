'use strict';

// Maze (corridor) layer for the Bot(3.0) 1v1 planner.
//
// On a corridor board a tick is serial: exactly one order leaves the empire,
// so a one-unit transfer that shuffles troops between two garrisons costs the
// whole tick and cannot change any outcome. Relay already routes through walls
// correctly (`campaignRoute` pays for resistance), but it lacks three things a
// corridor needs:
//
//   1. lane bookkeeping - the same edge (or its reversal) must not be selected
//      again and again. `mazeActionGuard` in Bot(2.0) records the recent edge
//      history and forces a different lane unless the move is a real cut,
//      defence or crown capture (kept below as an opt-in layer);
//   2. the open-map front planner is the wrong shape for a corridor: on a maze
//      it stalls the empire on a single rival crown while the opponent paints
//      the tree, and in a mirror it freezes both sides into a trickle. The
//      generic expansion path that the fog and multi-line seats already use
//      wins these boards instead, so a maze board keeps it for much longer.
//
// Everything here is gated by `isMazeBoard`, so open maps (random, archipelago,
// mediterranean) keep the exact previous scoring. The measured effect of each
// switch is recorded in BOT3_MAZE.md.

const WALL = 201;
// Random maps use ~12% mountains (0.24 * 0.5 mountain ratio), a maze is a
// spanning tree and ends up near 50% walls. 30% separates them safely.
const MAZE_WALL_RATIO = 0.3;
// Tick at which the open-map front planner may take over a corridor board.
// 350 is the measured optimum once the corridor raises its own crown ceiling
// (`./maze CROWN`): the paint-and-economy phase is what a maze rewards, and
// handing the frame over at 250 cuts it short. Measured on the 32-seed maze
// clear cells (relay/anti/apex wins out of 64): 150 -> 32/59/46, 250 ->
// 44/64/52, 300 -> 46/62/51, 350 -> 47/62/52, 450 -> 47/61/51, 550 -> 47/-/52.
// Hold-out seeds 33-48 (clear, relay/anti/apex): 77 wins at 350 against 73 at
// 250.
const SINGLE_FROM = Number(process.env.BOT3_MAZE_SINGLE_FROM ?? 350);
// Opt-in lane discipline (port of bot-2.0 `mazeActionGuard`). Off by default:
// blocking a lane costs relay a whole serial tick and measured -11.5pp on the
// maze matrix, so the bookkeeping is kept for a narrower future experiment.
const LANE = process.env.BOT3_MAZE_LANE === '1';
// Crown ceiling on a corridor board (`BOT3_MAZE_CROWN`, 0 = the stock
// mobile-army ceiling; `BOT3_MAZE_CROWN_FOG` overrides the fogged corridor).
// A crown pays +1 army per tick, a plain cell +1 per 50 ticks, so the crown
// count is the only income that compounds on a corridor and the stock ceiling
// (one crown per 185 mobile army) is what loses the economy. Measured on the
// 32-seed maze matrix (relay wins out of 64, clear/fog; see BOT3_MAZE.md):
// 0 -> 31/25, 3 -> 31/25, 4 -> 44/44, 5 -> 37/44, 6 -> 24/44, 8 -> -/39.
// A clear corridor has to pay for the defence of every crown it raises, so 4
// is its ceiling. A fogged corridor used to measure better at 5 in isolation,
// but once the fog layer prices the corridor itself (`./fog-maze` crown
// economy) the merged tree measures 49/64 at 4 against 42 at 5 and 41 at 6 on
// `relay/maze/fog`, and the same ordering holds on the fog cells of `anti` and
// `apex` (see the merged matrix in BOT3_MAZE.md).
const CROWN = 4;
const CROWN_FOG = 4;

// Read per call, like every other layer's config, so the two knobs can be
// exercised without re-requiring the planner.
function mazeCrown(fog) {
  const shared = Number(process.env.BOT3_MAZE_CROWN ?? NaN);
  const own = Number((fog ? process.env.BOT3_MAZE_CROWN_FOG : undefined) ?? NaN);
  if (Number.isFinite(own)) return own;
  if (Number.isFinite(shared)) return shared;
  return fog ? CROWN_FOG : CROWN;
}

// Corridor strike price (`BOT3_MAZE_STRIKE`, 0 = off). A clear corridor has no
// `./serial` (it stands down on a maze) and no front planner before
// `SINGLE_FROM`, so an own merge (60-250 through the march term) outbids a
// rival cell it could actually take (60-150 capture band). The board is fully
// visible on this cell, so `send > units[j]` is an exact "the stack takes this
// cell", and that trade is worth more than any merge: the capture is land, the
// rival's lost garrison, and one fewer cell producing for it. Measured on the
// 32-seed corridor matrix and its hold-out (see BOT3_MAZE.md).
const STRIKE = 250;
// Share of the rival's land above which the strike stands down. A rival cell is
// a two-cell swing (it is land for us and no longer income for them), so it is
// worth the army while the race is close; once the corridor is already painted
// in our favour the same tick is better spent merging the stack that will take
// their crowns.
const STRIKE_LEAD = 1.5;

function mazeStrike(land, enemyLand) {
  const value = Number(process.env.BOT3_MAZE_STRIKE ?? NaN);
  const score = Number.isFinite(value) ? value : STRIKE;
  if (score <= 0) return 0;
  if (enemyLand > 0 && land > enemyLand * STRIKE_LEAD) return 0;
  return score;
}

function isMazeBoard(b) {
  const size = b.size;
  if (!size) return false;
  let walls = 0;
  for (let i = 0; i < size; i++) if (b.grid_type[i] === WALL) walls++;
  return walls > size * MAZE_WALL_RATIO;
}

function laneState(b) {
  return (b.lane ??= {
    from: -1,
    to: -1,
    edge: '',
    streak: 0,
    recent: [],
    blockedUntil: Object.create(null),
    blocked: 0,
    reroutes: 0,
  });
}

function edgeKey(from, to) {
  return from < to ? `${from}:${to}` : `${to}:${from}`;
}

// Record the order that was actually emitted. Builds keep the recent list so a
// funding branch cannot immediately reverse the lane the column just used.
function recordLane(b, from, to) {
  const state = laneState(b);
  if (from === undefined || to === undefined || from === to) return;
  const key = edgeKey(from, to);
  state.streak = state.edge === key ? state.streak + 1 : 1;
  state.edge = key;
  state.from = from;
  state.to = to;
  state.recent = [...state.recent.filter((item) => item !== key), key].slice(-10);
}

// A lane is blocked when it only repeats ground we already covered: the exact
// reverse of the last move, a third consecutive use of the same edge, or an
// edge still cooling down after a block. A move that still makes progress
// toward the objective (a corridor has dead ends, a column must walk back) and
// any real cut/capture/defence is always allowed.
function laneBlocked(b, from, to, turn, forward, emergency) {
  if (emergency || forward) return false;
  const state = laneState(b);
  const key = edgeKey(from, to);
  const reverse = state.from === to && state.to === from;
  const repeated = state.edge === key && state.streak >= 2;
  const cooldown = Number(state.blockedUntil[key] || 0) > turn;
  if (!reverse && !repeated && !cooldown) return false;
  state.blockedUntil[key] = turn + (reverse ? 4 : 3);
  state.blocked += 1;
  state.reroutes += 1;
  return true;
}

module.exports = {
  isMazeBoard,
  laneState,
  laneBlocked,
  recordLane,
  mazeCrown,
  mazeStrike,
  MAZE_WALL_RATIO,
  LANE,
  SINGLE_FROM,
};
