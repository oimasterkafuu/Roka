'use strict';

// Maze + fog layer for the Bot(3.0) 1v1 planner.
//
// Diagnosis. A corridor board that is also fogged is the worst measured cell of
// the matrix (`relay/maze/fog+single` 46.9%, `fog+multi` 56.3% against 71.9% and
// 56.3% clear). The two layers that could price it both step aside:
//
//   * `./fog` closes on corridor maps (`BOT3_FOG_MAZE=0`) because its column is
//     built for open rooms;
//   * `./maze` keeps the open-map front planner late (`SINGLE_FROM`) but the
//     planner only engages it when the board is *clear* (`single` is gated on
//     `clearSerial`), so on a fogged maze the front planner never runs either.
//
// What is left is the plain expansion policy with an empty objective: `targets`
// is built from remembered rival crowns and fog vision is Chebyshev radius 1,
// so no crown is known for most of the game and `goal` stays infinite. The
// diagnostic dump (`data/scratch/diag-mazefog.cjs`, relay/maze/fog+single, seeds
// 1-2) shows the result: 0.01 remembered crowns per frame, 0.56 of the single
// serial order per tick spent merging between our own cells and 0.05 painting a
// neutral cell. Land therefore stops growing, vision (which comes from owned
// land) stops growing with it, and the empire never finds the rival crown.
//
// Behaviour while the layer owns the frame (fog, corridor board, serial room,
// from `BOT3_FOG_MAZE_TURN`):
//
//   1. Objective. With no remembered rival crown the planner aims at the
//      *visible* rival frontier plus the belief anchors of `./fog` (the far end
//      of the passable tree, which on a maze is where `general-selection.ts`
//      puts the enemy home: measured 16/16 on the maze maps). That turns the
//      infinite goal into a real distance field, which is what the fog column
//      and the forward-capture bonus below are priced against.
//   2. Expand. A neutral cell forward along that field is scored above the
//      own-merge march term. On a corridor board every captured cell is one
//      more income cell and one more ring of vision, and a serial tick that
//      merges two garrisons buys nothing at all.
//   3. Column. The fog layer's column (`columnAdvance` + `fogRequired`) is
//      enabled on the corridor board so the heaviest stack advances and attacks
//      instead of wandering; the reserve still prices the steps the fog hides.
//   4. Lane discipline. A corridor is a tree: the same edge (or its reverse) is
//      the whole tick. The layer can enable the existing `mazeActionGuard`
//      bookkeeping (`BOT3_FOG_MAZE_LANE=1`) so a column does not walk back up
//      the corridor it just came down unless the move is a real cut, a capture
//      or a defence. Measured verdicts are in BOT3_MAZE.md.
//
// Multi-line corridor rooms get a second, narrower hook: `fogMazeBranches` picks
// up to `count` frontier cells on *different* corridor branches (the visible
// rival frontier first, the belief region second), and the planner rewards a
// neutral capture / rival attack that walks one of those branches while damping
// own merges that do not advance. Sixteen orders all spent merging into the same
// corridor is exactly the 6.32-own-merge trace of the diagnostic above.
//
// Everything is read on every call and off by default: `BOT3_FOG_MAZE_LAYER=0`
// (or the variable unset) leaves the round-4 path byte for byte.
//
// Progress guard (`BOT3_FOG_MAZE_STALL`, `BOT3_FOG_MAZE_LAND_LEAD`, both off by
// default). The layer's column and its advance score outrank every capture, so
// an empire that already leads on land keeps its mass in one corridor and stops
// painting: the traced `anti/maze/fog+single` loss holds 49 land from turn 100 to
// 580 while 60+ neutral cells stay open, then loses the attrition. The guard
// latches the layer off and hands the frame back to the stock planner, which is
// what the baseline does on that board. It does not ship enabled: on the round-6
// matrix every setting that fixes that game also drops `relay/maze/fog+single`
// below its 65% gate (measured verdicts in BOT3_MAZE.md).
//
// Paint cap (`BOT3_MAZEFOG3`, off by default, `BOT3_FOG_MAZE_PAINT` for the
// score). The layer's column advance outranks every capture, so once the goal
// field has any step the lead stack may take, it stops painting: the traced
// regression holds 49 land from turn 100 to 580 with 60+ neutral cells open.
// The cap is local and predicate-shaped instead of a latched stand-down, so the
// relay corridor gain is untouched: only a column move that does *not* take
// land (a merge) is capped, and only while our border still has a neutral cell.

const { fogBeliefTargets } = require('./fog');

const DEFAULT_MAX_BOARD = 800;
// The capture phase starts where the fuzzed opening ends. Early ticks are the
// land race on both sides of a mirror and the plain opening order already
// handles them.
const DEFAULT_START_TURN = 38;
// The layer's expansion keeps the frame to the end: the round-4 stand-down at
// 450 was measured against a corridor empire that only held 2-3 crowns, and it
// was exactly the ticks after 450 where the objective field went dead and the
// serial tick fell back to own merges (the traced `anti/maze/fog` losses spend
// 540 of their last 750 ticks merging). With the corridor crown ceiling
// (`./maze mazeCrown`, 5 in fog) the layer keeps painting and building instead,
// and removing the stand-down is worth +1 relay, +2 anti and +2 apex wins on
// the 32-seed maze fog cells (45/50/62 against 44/50/60).
const DEFAULT_END_TURN = 0;
// Objective while no rival crown is remembered. The *visible* rival frontier is
// measured information; the belief anchors of `./fog` are a prior over the tree
// ends and measured *worse* here (13-15/32 against 21/32 on the relay corridor
// fog cell): the anchor sits behind the rival, so the column walks past the
// only enemy it could actually fight. Kept as an opt-in for `BOT3_FOG_MAZE_BELIEF=1`.
const DEFAULT_COUNT = 2;
const DEFAULT_RATIO = 0.7;
const DEFAULT_SPREAD = 3;
const DEFAULT_BELIEF = false;
// Generic expansion is the point of the layer on a corridor: the own-merge
// march term is what the traced frames spend the tick on.
const DEFAULT_DEEP = true;
// Hold the contact lane (`BOT3_FOG_MAZE_AIM`). `deep` rewards a neutral capture
// that does not shorten the goal field, so on a corridor a column that has just
// made contact can leave the lane it shares with the rival stack and paint a
// dead-end branch instead -- the traced `relay/maze/fog` seed 6 seat 1 loss
// spends t76-78 capturing two neutral cells on a side branch with a 22-unit
// stack while the rival's 172-unit stack is one cell from our crown. While a
// rival cell is visible the objective field is real information, so this flag
// turns `deep` off for those ticks.
const DEFAULT_AIM = true;
// Provable-take price on a fogged corridor (`BOT3_FOG_MAZE_STRIKE`, 0 = off).
// The clear corridor got exactly this rule in round 24 (`./maze mazeStrike`,
// 47 -> 49) but the fogged one never did: `mazeStrikeScore` is gated on
// `clearSerial`, so on a fogged corridor the only price on a rival cell is the
// flat `harass` bonus (200) while an own merge reaches 340-660 through the
// defense and march terms. The engine (`game-engine.ts` `attack`) only changes
// ownership on a strictly larger push, so a target this stack provably takes is
// a real capture, not a trade. `strikeTurn` keeps the burst and the crown
// economy untouched.
const DEFAULT_STRIKE = 600;
const DEFAULT_STRIKE_TURN = 60;
// Share of the rival's land above which the strike stands down (see ./maze).
const STRIKE_LEAD = 1.5;
// Score of a plain attack on the visible rival frontier. It has to beat the
// goal-advance gather term (~285) or the empire keeps merging in front of the
// rival column instead of taking the cell. On the round-4 relay the optimum was
// 240 (21/32 against 19/32 at 0); the round-5 relay keeps the same 21/32 with
// the bonus off and loses a game with it, so it stayed opt-in while the layer
// was measured alone. With the objective field live (`mazeFogRoom`) the mirror
// duel needs it: the visible rival frontier is the only place a corridor can
// convert land, and a plain attack there otherwise loses the tick to the gather
// term.
const DEFAULT_HARASS = 200;
// Corridor lane discipline (the maze layer's bookkeeping, off by default there).
const DEFAULT_LANE = true;
// Stand-down guards. `known` (no rival crown remembered) is the measured one:
// the layer only owns the pre-contact corridor, and the stock path finishes
// better once a crown is known. `landCap` is a wide safety valve for the
// weak-opponent cell where the layer's expansion costs one game.
//
// `knownLead` makes that stand-down conditional on material (see the round-25
// note in BOT3_MAZE.md). The unconditional gate is measured on seeds 1-32
// (`relay/maze/fog` 49/64) and over-fits them: on seeds 33-64 the same gate
// costs three wins (37 -> 40 with the gate off) because the games that remember
// a crown early there are the games being lost, and the stock planner spends
// those ticks merging between our own cells instead of attacking the crown it
// just found. The trace splits cleanly on the leaderboard army at the first
// remembered crown: 1-32 wins remember it at +334 army, the 33-64 losses at
// -35. So the gate now only hands the frame back while we are *not* behind on
// army; 0 restores the unconditional stand-down byte for byte. A clear room
// keeps the unconditional gate (the material clause is a fog-room rule).
const DEFAULT_KNOWN = true;
const DEFAULT_KNOWN_LEAD = 100;
// Defence of a fogged corridor (`BOT3_FOG_MAZE_DEFEND`). The inherited defence
// trade only arms while we own at most two homes (`homes.length <= 2`), and
// `./maze mazeCrown` forces at least four on a corridor, so on a fogged corridor
// the trade is dead on exactly the board where a single contact edge decides the
// game. Enabling it there is measured flat-to-+1 on both mirror segments
// (seeds 1-32 49 -> 49, 33-64 41 -> 42 next to `KNOWN_LEAD`) and never negative,
// so it ships on; `0` restores the two-home gate.
const DEFAULT_DEFEND = true;
const DEFAULT_LAND_CAP = 300;
// Progress guard (see `fogMazeProgress`). The layer owns the tick while it is
// open and its column / advance scores outrank every capture, so an empire that
// is already ahead on land keeps its mass in one column and stops painting. The
// guard hands the frame back to the stock planner once that happens: `stall`
// turns without a new land record, or a latched land lead over the rival
// (`landLead` percent, 0 = never). Latched, because the round-5 traces show the
// lead re-opens and closes every few ticks and a predicate flaps.
const DEFAULT_STALL = 0;
const DEFAULT_STALL_TURN = 100;
const DEFAULT_LAND_LEAD = 0;
const DEFAULT_LAND_LEAD_TURN = 0;
// Land-behind guard (`BOT3_FOG_MAZE_BEHIND`, percent, off at 0). The layer's
// early expansion is measured to *win* the weak-opponent corridor games that the
// stock path already wins, and its one regression (`anti/maze/fog+single` seed 9
// seat 0, a baseline win turned into a 580-tick loss) is a game the layer starts
// behind on land and never catches up in material. The guard is scoped to the
// start of the phase on purpose: the mid-game land-drop guard (`drop`) is
// measured worse (anti 28/32 against 29/32) because the layer's mid-game
// expansion is what wins the other anti games, while a corridor empire that is
// already behind when the layer takes the frame has nothing to lose by handing
// it back. Measured verdicts are in BOT3_MAZE.md.
const DEFAULT_BEHIND = 0;
const DEFAULT_BEHIND_TURN = 50;
const DEFAULT_BEHIND_UNTIL = 80;
// Material-behind guard (`BOT3_FOG_MAZE_ARMY_BEHIND`, percent of the rival army,
// off at 0, from `BOT3_FOG_MAZE_ARMY_TURN`). The measured `anti` regression is
// not a land-behind game: it holds 50+ land against 43-48 for 300 ticks and
// still loses because the rival converts its 43 cells into twenty crowns
// (leaderboard army 450 -> 968 -> 3775 from tick 100 to 560) while the corridor
// layer keeps two. The leaderboard army is the exact read of that conversion,
// and it is the one signal a fogged board cannot hide.
const DEFAULT_ARMY_BEHIND = 0;
const DEFAULT_ARMY_TURN = 250;
// Land-drop guard (`BOT3_FOG_MAZE_DROP`, off by default). Hand the frame back
// once our land has fallen this far below its own record. The traced
// `anti/maze/fog+single` loss does not stall on a full frontier, it is eaten: 53
// land at tick 400 down to 19 at 580 while the layer keeps the lead stack in the
// corridor. The stock planner is what concentrated and won that board, so a
// collapse hands the frame back - but it is measured *worse* (anti 28/32 against
// 29/32 without it): the layer's early expansion is what wins the other anti
// games, and standing down mid-game loses more than it saves.
const DEFAULT_MAZEFOG3_DROP = 0;
// Paint before advance (`BOT3_MAZEFOG3`, off by default). The layer's column
// advance is 1000+ and every capture is 150+, so as soon as the goal field has
// a step the lead stack is allowed to take, it stops painting: the traced
// `anti/maze/fog+single` loss holds 49 land from turn 100 to 580 while 60+
// neutral cells stay open, and loses the attrition. The cap only applies to a
// column move that does *not* take land (a merge between our own cells) while
// the frontier still has a neutral cell to paint, so a corridor advance into
// neutral land or an attack is untouched.
const DEFAULT_MAZEFOG3_PAINT = 120;
const DEFAULT_PAINT_FROM = 8;
// Enemy economy gate (`BOT3_FOG_MAZE_ECON`, off at 0). The one measured
// regression of the layer is not a land or army game, it is an economy game:
// `anti/maze/fog+single` seed 9 seat 0 swaps its 43-48 land for twenty crowns
// (leaderboard army 450 -> 968 -> 3775 from tick 100 to 560) while the corridor
// layer holds two, so the land lead is irrelevant and every army-ratio guard
// fires after the fact. The crowns themselves are hidden by the fog, but their
// *income* is not: a crown pays +1 army per tick and nothing else pays on a
// non-growth tick, so the leaderboard army delta of a non-growth tick is a
// lower bound on the rival's crown count (`crowns - losses - builds`). That
// bound is exact, cheap, deterministic and needs no vision.
const DEFAULT_ECON = 0;
// The gate's setting inside the `BOT3_MAZEFOG3` bundle. Measured on the 2-cell
// screen (relay+anti maze fog single, 16 seeds each): `4` is the only threshold
// that clears both cells - it is the level no relay corridor game ever reaches
// (32/32 games stay at a trailing median of <= 3) while the anti regression
// crosses it at tick 96. `5` leaves the regression in place (anti 29/32), `6`
// never fires, the entry-window and no-gate variants are in BOT3_MAZE.md.
const DEFAULT_MAZEFOG3_ECON = 4;
// Our own side of the comparison: the gate only stands the layer down while our
// own economy is still small, which is the shape of the regression (2 crowns).
// A corridor empire that has built its own crowns keeps the layer.
const DEFAULT_ECON_OURS = 3;
// First tick the gate may fire (the 26-50 burst window is a growth window).
const DEFAULT_ECON_TURN = 52;
// Last tick the gate may fire (0 = until the end). A start-of-phase reading is
// much cheaper to attribute than a mid-game one: the anti regression has
// already built its crowns before the layer takes the frame.
const DEFAULT_ECON_UNTIL = 0;
// Length of the trailing window the median is taken over (non-growth ticks).
const DEFAULT_ECON_WINDOW = 16;
// Corridor fog-economy ceiling (`BOT3_FOG_MAZE_HOMES`). The open fog economy
// (`./fog` `homes`) is the only income gate that opens on a fogged corridor
// while the land race is being *won*, which is exactly the phase the sprawler
// cells are lost in: the corridor economy below needs a near-even land race and
// a *forgotten* rival crown, so it is dead in those games. Its ceiling is
// therefore what caps the one income that compounds. Measured on
// `anti/maze/fog` (32 seeds, 64 games) the ceiling ladder is 8 -> 42 wins,
// 10 -> 49, 12 -> 48, 14 -> 51, 16 -> 50, 18 -> 50, 20 -> 49, 24 -> 47: a
// plateau at 10-20, and 14 is its middle. Hold-out seeds 33-48 confirm the
// direction (24 -> 28 wins at 16, see BOT3_MAZE.md). `relay/maze/fog` keeps its
// 49 wins at every value in 8..16 (the trajectories differ, the cell does not),
// and `apex/maze/fog` moves 63 -> 64.
//
// Round 25 re-scanned the ceiling on the mirror segments (kills out of 64):
// 6 -> 50/38, 8 -> 49/41, 10 -> 49/41, 14 -> 49/37, 20 -> 49/37 (seeds 1-32 /
// 33-64). The mirror moves by at most two games across the whole ladder and the
// `anti` cell is *not* inert: 8 costs it nine wins (51 -> 42 on seeds 1-32), so
// the ceiling stays where round 23 put it.
const DEFAULT_FOG_HOMES = 14;
// Corridor crown economy (`crownTurn`, `crownLand`). The layer's own objective
// field is the only objective a fogged corridor keeps, so the crown ceiling is
// what a corridor duel stalls on: the stock ceiling is one crown per ~185 mobile
// army, i.e. three or four for a whole game, and both seats of a fog mirror sit
// on three crowns and spend the tick merging into each other. The open-map fog
// economy is gated on a land *lead* (`DEFAULT_ECON_LAND`), which a corridor
// mirror never has (the land race is even), so it never opens there. This gate
// classifies the room instead: no remembered crown, an even land race and a
// corridor board is a duel, and a duel is decided by income. `crownLand` is the
// allowed land imbalance in percent of the rival's land (25 = within a quarter).
const DEFAULT_CROWN_TURN = 250;
const DEFAULT_CROWN_LAND = 25;
// Crown ceiling the corridor economy raises the stock limit to. The fog layer's
// ceiling (`./fog` `homes`) is shared with the open fog rooms; the corridor keeps
// its own so the two can be measured apart.
const DEFAULT_CROWN_HOMES = 8;
// Keep the corridor economy when a rival crown is remembered. Off is the
// measured default: `known` already stands the layer down at that point and the
// economy is a pre-contact classification.
const DEFAULT_CROWN_KNOWN = false;
// Units a rear stack has to hold before the corridor economy spends it on a
// crown. The open fog economy uses 100 (one crown per 100 army); a corridor
// duel runs on a few hundred army in total, so a lower bar is what actually
// converts the lead into income. See BOT3_MAZE.md for the measured ladder.
const DEFAULT_CROWN_MASS = 100;
// Reserve per remaining step toward the objective: a fogged cell can hide any
// number of units and a corridor has no detour. This is the *only* corridor
// reserve in the planner (`fogGuess`), so it prices the column whether this
// layer or `./fog` owns the frame. Re-measured on the relay fog cell with the
// fog layer live: 6 (the pre-fog-layer value) is far too eager and walks the
// lead stack into hidden garrisons, and the plateau is 20-28 (see the ladder in
// BOT3_MAZE.md). 26 is the middle of it.
const DEFAULT_GUESS = 26;
// A forward neutral capture has to beat the own-merge march term (which caps
// near 230), because that term is what the traced frames spend the tick on. A
// corridor mirror is a paint race, so the bonus has to outrank the fog
// column's own merge cap as well. Round 21 measured 300/350/375/400 at
// 44/48/45/42 wins on the tuning segment and shipped 350; re-measured across
// three seed segments with the corridor economy and the material `known` gate
// in place (round 25, 192 games) the ladder moved down: 250 = 50/42/47,
// 275 = 51/41/47, 300 = 49/40/-, 350 (round-21 tree) = 49/37/46. 250 is the
// middle of the flatter part and the only value that is positive on every
// segment, so the paint bonus is priced one step under the merge-term ceiling
// instead of on top of it.
const DEFAULT_CAPTURE = 250;
// Multi-line: how many distinct corridor branches the sixteen orders may spread
// over, and the reward for a move that walks one of them.
const DEFAULT_BRANCHES = 0;
const DEFAULT_BRANCH = 90;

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
function fogMazeConfig(overrides = {}, env = process.env) {
  // `BOT3_MAZEFOG3` is the round-7 bundle: the layer plus the paint cap and the
  // crown-economy gate (`BOT3_FOG_MAZE_ECON`) that removes its one measured
  // regression. On by default from round 11; `BOT3_MAZEFOG3=0` disables the
  // whole bundle and restores the round-4 path byte for byte.
  const bundle = flag(env.BOT3_MAZEFOG3, true);
  return {
    enabled: overrides.enabled ?? (flag(env.BOT3_FOG_MAZE_LAYER, false) || bundle),
    maxBoard: overrides.maxBoard ?? number(env.BOT3_FOG_MAZE_BOARD, DEFAULT_MAX_BOARD, 1, 100000),
    startTurn: overrides.startTurn ?? number(env.BOT3_FOG_MAZE_TURN, DEFAULT_START_TURN, 0, 100000),
    // Objective while no rival crown is remembered.
    front: overrides.front ?? flag(env.BOT3_FOG_MAZE_FRONT, true),
    belief: overrides.belief ?? flag(env.BOT3_FOG_MAZE_BELIEF, DEFAULT_BELIEF),
    count: overrides.count ?? number(env.BOT3_FOG_MAZE_COUNT, DEFAULT_COUNT, 1, 8),
    ratio: overrides.ratio ?? number(env.BOT3_FOG_MAZE_RATIO, DEFAULT_RATIO, 0.1, 1),
    spread: overrides.spread ?? number(env.BOT3_FOG_MAZE_SPREAD, DEFAULT_SPREAD, 1, 100),
    // Column / expand.
    column: overrides.column ?? flag(env.BOT3_FOG_MAZE_COLUMN, true),
    guess: overrides.guess ?? number(env.BOT3_FOG_MAZE_GUESS, DEFAULT_GUESS, 0, 200),
    capture: overrides.capture ?? number(env.BOT3_FOG_MAZE_CAPTURE, DEFAULT_CAPTURE, 0, 10000),
    // Forward-only expansion stalls on a corridor dead end: the belief anchor is
    // reached, the goal field has a local minimum there and the stack merges
    // back and forth (traced in BOT3_MAZE.md). `deep` also rewards a neutral
    // capture that does not reduce the goal distance, so the empire keeps
    // opening vision from whatever branch it stands on.
    deep: overrides.deep ?? flag(env.BOT3_FOG_MAZE_DEEP, DEFAULT_DEEP),
    // Hold the contact lane: while a rival cell is visible, only a neutral
    // capture that shortens the objective field counts as paint (see
    // `DEFAULT_AIM`).
    aim: overrides.aim ?? flag(env.BOT3_FOG_MAZE_AIM, DEFAULT_AIM),
    // Provable-take price on the fogged corridor (see `DEFAULT_STRIKE`).
    strike: overrides.strike ?? number(env.BOT3_FOG_MAZE_STRIKE, DEFAULT_STRIKE, 0, 10000),
    strikeTurn:
      overrides.strikeTurn ?? number(env.BOT3_FOG_MAZE_STRIKE_TURN, DEFAULT_STRIKE_TURN, 0, 100000),
    // Reward a plain attack on the visible rival frontier. On a corridor board
    // the rival column has to be met somewhere, and fog leaves no objective
    // beyond the frontier; a flat bonus converts contact into land without
    // dragging the whole goal field onto the contact point (which deadlocks the
    // endgame, see BOT3_MAZE.md).
    harass: overrides.harass ?? number(env.BOT3_FOG_MAZE_HARASS, DEFAULT_HARASS, 0, 10000),
    // Lane discipline (the maze layer's bookkeeping, which is off by default).
    lane: overrides.lane ?? flag(env.BOT3_FOG_MAZE_LANE, DEFAULT_LANE),
    // Multi-line branch spread.
    branches: overrides.branches ?? number(env.BOT3_FOG_MAZE_BRANCHES, DEFAULT_BRANCHES, 0, 16),
    branch: overrides.branch ?? number(env.BOT3_FOG_MAZE_BRANCH, DEFAULT_BRANCH, 0, 10000),
    // Stand down once the leaderboard army is this many percent of the rival's
    // (0 = never). The layer is for the even and losing corridor games; on the
    // weak-opponent cells it converts fast wins into 1000-tick timeouts.
    leadCap: overrides.leadCap ?? number(env.BOT3_FOG_MAZE_LEAD_CAP, 0, 0, 1000),
    // Only apply `leadCap` from this turn: the early expansion is worth keeping
    // even with a lead, and it is the *endgame* the layer cannot finish.
    leadTurn: overrides.leadTurn ?? number(env.BOT3_FOG_MAZE_LEAD_TURN, 0, 0, 100000),
    // Stand down as soon as a rival crown is remembered: from there the stock
    // path already has the only objective that ends the game and it finishes
    // better than the corridor expansion does (measured: the layer's losses on
    // the weak-opponent cells are all 1000-tick timeouts in games the baseline
    // wins at 295-794 ticks).
    known: overrides.known ?? flag(env.BOT3_FOG_MAZE_KNOWN, DEFAULT_KNOWN),
    // Material condition on the `known` stand-down (percent of the rival's
    // leadership army, 0 = unconditional).
    knownLead:
      overrides.knownLead ?? number(env.BOT3_FOG_MAZE_KNOWN_LEAD, DEFAULT_KNOWN_LEAD, 0, 1000),
    // Extend the two-home defence trade to a fogged corridor (see `DEFAULT_DEFEND`).
    defend: overrides.defend ?? flag(env.BOT3_FOG_MAZE_DEFEND, DEFAULT_DEFEND),
    // Stand down once we own this multiple of the rival's land (percent, 0 =
    // never). Land is the map-control measure in a corridor: holding twice the
    // rival's cells means the corridor race is won and the tick is better spent
    // finishing with the stock path than painting another branch.
    landCap: overrides.landCap ?? number(env.BOT3_FOG_MAZE_LAND_CAP, DEFAULT_LAND_CAP, 0, 1000),
    // Progress guard (see `fogMazeProgress`): ticks without a new land record,
    // and the latched land lead that hands the frame back to the stock planner.
    stall: overrides.stall ?? number(env.BOT3_FOG_MAZE_STALL, DEFAULT_STALL, 0, 100000),
    stallTurn: overrides.stallTurn ?? number(env.BOT3_FOG_MAZE_STALL_TURN, DEFAULT_STALL_TURN, 0, 100000),
    landLead: overrides.landLead ?? number(env.BOT3_FOG_MAZE_LAND_LEAD, DEFAULT_LAND_LEAD, 0, 1000),
    landLeadTurn:
      overrides.landLeadTurn ?? number(env.BOT3_FOG_MAZE_LAND_LEAD_TURN, DEFAULT_LAND_LEAD_TURN, 0, 100000),
    // Land-behind guard (see `DEFAULT_BEHIND`): stand down when the corridor race
    // is already lost on land inside the guard's window.
    behind: overrides.behind ?? number(env.BOT3_FOG_MAZE_BEHIND, DEFAULT_BEHIND, 0, 1000),
    behindTurn: overrides.behindTurn ?? number(env.BOT3_FOG_MAZE_BEHIND_TURN, DEFAULT_BEHIND_TURN, 0, 100000),
    behindUntil:
      overrides.behindUntil ?? number(env.BOT3_FOG_MAZE_BEHIND_UNTIL, DEFAULT_BEHIND_UNTIL, 0, 100000),
    armyBehind: overrides.armyBehind ?? number(env.BOT3_FOG_MAZE_ARMY_BEHIND, DEFAULT_ARMY_BEHIND, 0, 1000),
    armyTurn: overrides.armyTurn ?? number(env.BOT3_FOG_MAZE_ARMY_TURN, DEFAULT_ARMY_TURN, 0, 100000),
    // Arm the paint cap only from this many neutral border cells (see
    // `fogMazePaintCap`).
    paintFrom: overrides.paintFrom ?? number(env.BOT3_FOG_MAZE_PAINT_FROM, DEFAULT_PAINT_FROM, 1, 1000),
    // Enemy economy gate (see `DEFAULT_ECON`): stand the layer down once the
    // rival's crown lower bound reaches `econ` while we still hold at most
    // `econOurs` crowns, inside the `econTurn`..`econUntil` window.
    econ: overrides.econ ?? number(env.BOT3_FOG_MAZE_ECON, bundle ? DEFAULT_MAZEFOG3_ECON : 0, 0, 1000),
    econOurs: overrides.econOurs ?? number(env.BOT3_FOG_MAZE_ECON_OURS, DEFAULT_ECON_OURS, 0, 1000),
    econTurn: overrides.econTurn ?? number(env.BOT3_FOG_MAZE_ECON_TURN, DEFAULT_ECON_TURN, 0, 100000),
    econUntil: overrides.econUntil ?? number(env.BOT3_FOG_MAZE_ECON_UNTIL, DEFAULT_ECON_UNTIL, 0, 100000),
    econWindow: overrides.econWindow ?? number(env.BOT3_FOG_MAZE_ECON_WINDOW, DEFAULT_ECON_WINDOW, 1, 512),
    // Corridor crown economy (see `DEFAULT_CROWN_TURN`).
    crownTurn: overrides.crownTurn ?? number(env.BOT3_FOG_MAZE_CROWN_TURN, DEFAULT_CROWN_TURN, 0, 100000),
    crownLand: overrides.crownLand ?? number(env.BOT3_FOG_MAZE_CROWN_LAND, DEFAULT_CROWN_LAND, 0, 1000),
    crownHomes: overrides.crownHomes ?? number(env.BOT3_FOG_MAZE_CROWN_HOMES, DEFAULT_CROWN_HOMES, 0, 32),
    crownKnown: overrides.crownKnown ?? flag(env.BOT3_FOG_MAZE_CROWN_KNOWN, DEFAULT_CROWN_KNOWN),
    crownMass: overrides.crownMass ?? number(env.BOT3_FOG_MAZE_CROWN_MASS, DEFAULT_CROWN_MASS, 30, 100000),
    // Ceiling the open fog economy is allowed to set on a fogged corridor (see
    // `DEFAULT_FOG_HOMES`). `0` keeps the open-room ceiling.
    fogHomes: overrides.fogHomes ?? number(env.BOT3_FOG_MAZE_HOMES, DEFAULT_FOG_HOMES, 0, 32),
    // Land-drop guard (see `fogMazeProgress`, 0 = off).
    drop: overrides.drop ?? number(env.BOT3_FOG_MAZE_DROP, bundle ? DEFAULT_MAZEFOG3_DROP : 0, 0, 1000),
    // Paint cap (see `fogMazePaintCap`, 0 = off). Score ceiling for a column
    // advance that does not take land while the frontier still has neutral
    // cells; it has to sit under `capture` (150) so painting wins the tick.
    paint: overrides.paint ?? number(env.BOT3_FOG_MAZE_PAINT, bundle ? DEFAULT_MAZEFOG3_PAINT : 0, 0, 10000),
    // Optional end of the layer's window (0 = until the game ends). The stock
    // path owns the very late game on these cells.
    endTurn: overrides.endTurn ?? number(env.BOT3_FOG_MAZE_END_TURN, DEFAULT_END_TURN, 0, 100000),
    // Hand the branch objective to `multi.js` as its focus route.
    route: overrides.route ?? flag(env.BOT3_FOG_MAZE_ROUTE, false),
  };
}

// Pick up to `count` frontier cells on distinct parts of the board: the visible
// rival frontier is measured information, the belief anchors are the prior over
// the unknown (see ./fog). `fogBeliefTargets` already spreads its anchors.
function fogMazeFront(cols, cells, count, spread) {
  const picks = [];
  for (const i of cells) {
    if (picks.length >= count) break;
    const row = Math.floor(i / cols),
      col = i % cols;
    const tooClose = picks.some(
      (p) => Math.abs(Math.floor(p / cols) - row) + Math.abs((p % cols) - col) < spread,
    );
    if (tooClose) continue;
    picks.push(i);
  }
  return picks;
}

// Objective cells for a fogged corridor board without a remembered crown.
function fogMazeObjective(b, input, config = fogMazeConfig()) {
  const enemies = Array.isArray(input?.enemies) ? input.enemies : [];
  const picks = [];
  if (config.front && enemies.length)
    picks.push(...fogMazeFront(b.cols, enemies, config.count, config.spread));
  if (config.belief) {
    const homes = Array.isArray(input?.homes) ? input.homes : [];
    if (homes.length) {
      const anchors = fogBeliefTargets(b, homes, {
        scoutRatio: config.ratio,
        scoutCount: config.count,
        scoutSpread: config.spread,
      });
      for (const i of anchors) {
        if (picks.length >= config.count * 2) break;
        if (!picks.includes(i)) picks.push(i);
      }
    }
  }
  return { targets: picks, source: picks.length ? (enemies.length ? 'front' : 'belief') : null };
}

// Progress guard. A latched, per-game ledger of how the layer is doing: it keeps
// the tick while it is still taking neutral cells and gives the frame back when
// it is not. `neutralFront` is the number of unowned cells on our own border, so
// a frontier with nothing left to paint latches immediately. `landLead` latches
// as soon as we own this multiple of the rival's land: from there the corridor
// race is won on land and the layer's column only converts the lead into an
// attrition it cannot finish. The latch is deliberate: the planner has no way to
// know whether the next tick would have broken the stall, and the stock path is
// what the baseline does on these boards.
function fogMazeProgress(b, input, config) {
  const turn = Number(input?.turn) || 0;
  const land = Number(input?.land) || 0;
  const enemyLand = Number(input?.enemyLand) || 0;
  const army = Number(input?.army) || 0;
  const enemyArmy = Number(input?.enemyArmy) || 0;
  const state = (b.fogMazeProgress ??= { best: -1, since: turn, stalled: false });
  if (state.stalled) return state;
  if (land > state.best) {
    state.best = land;
    state.since = turn;
  }
  if (
    config.landLead > 0 &&
    turn >= config.landLeadTurn &&
    enemyLand > 0 &&
    land * 100 > enemyLand * config.landLead
  )
    state.stalled = true;
  else if (
    config.behind > 0 &&
    turn >= config.behindTurn &&
    turn <= config.behindUntil &&
    enemyLand > 0 &&
    land * 100 < enemyLand * config.behind
  )
    state.stalled = true;
  else if (
    config.armyBehind > 0 &&
    turn >= config.armyTurn &&
    enemyArmy > 0 &&
    army * 100 < enemyArmy * config.armyBehind
  )
    state.stalled = true;
  else if (turn < config.stallTurn) {
    // The opening is not the guard's business.
  } else if (Number(input?.neutralFront) === 0) state.stalled = true;
  else if (config.drop > 0 && state.best - land >= config.drop) state.stalled = true;
  else if (config.stall > 0 && turn - state.since >= config.stall) state.stalled = true;
  return state;
}

// Paint cap (see `DEFAULT_MAZEFOG3_PAINT`). Returns `Infinity` when the cap is
// off or the frontier has nothing left to paint, so the caller can use it as an
// unconditional `Math.min`. `neutral` is the number of neutral cells on our own
// border: the tick a corridor empire spends merging instead of painting those is
// the tick it stops growing vision, income and land. `paintFrom` is the branch
// count the rule is armed for: the traced regression had 60+ neutral cells open,
// so a handful of neutral cells next to a stack (the measured `anti` shape on
// this engine has 3-5) is not the shape the cap is meant to fix.
function fogMazePaintCap(config, neutral) {
  if (!(Number(config?.paint) > 0)) return Infinity;
  if (!(Number(neutral) >= Number(config.paintFrom ?? 1))) return Infinity;
  return Number(config.paint);
}

// A crown pays +1 army on every tick; plains, cities and the 26-50 burst only
// pay on growth ticks (`src/game-engine/tick-growth.ts`). Single-line rooms only
// reach this layer (`fogMazeOpen` refuses `multi`), so the burst window applies.
function econGrowthTick(turn) {
  if (turn % 50 === 0) return true;
  return turn >= 26 && turn <= 50;
}

// Crown-economy ledger (see `DEFAULT_ECON`). The rival's crown count is hidden
// behind the fog, but `enemyArmy` is the unfogged leaderboard total, and on a
// non-growth tick the delta is `crowns - losses - builds`, so the delta is a
// lower bound on the rival's crowns.
//
// The *maximum* of that delta is not usable: an isolated cell that is
// reconnected is doubled by the engine (`game-engine.ts`, "孤军合流"), and one
// such tick reads a delta of 20-80 on a map with three crowns (measured on 12
// of the 64 screen games while tracing this layer). The statistic is therefore
// the median of a short trailing window of non-growth deltas: a single doubling
// or a single big fight cannot move it, while a genuine crown economy lifts it
// immediately (+1 per crown, every window). `ours` is our own crown count, which
// is never fogged (our cells are always visible), so both sides of the
// comparison are exact and no vision is needed on the rival's side at all.
function fogMazeEconomy(b, input, config) {
  const turn = Number(input?.turn) || 0;
  const enemyArmy = Math.max(0, Number(input?.enemyArmy) || 0);
  const state = (b.fogMazeEconomy ??= { turn: -1, prevArmy: -1, window: [], bound: 1, ours: 0 });
  // The delta is only meaningful between two consecutive ticks: the layer can
  // close for a few ticks (`known`, `landCap`) and a gap would read a hundred
  // ticks of income as one crown.
  const consecutive = state.turn >= 0 && turn === state.turn + 1;
  if (consecutive && state.prevArmy >= 0 && !econGrowthTick(turn)) {
    state.window.push(enemyArmy - state.prevArmy);
    while (state.window.length > Number(config?.econWindow || DEFAULT_ECON_WINDOW)) state.window.shift();
  }
  const sorted = state.window.slice().sort((a, c) => a - c);
  state.bound = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 1;
  let ours = 0;
  for (let i = 0; i < b.size; i++) {
    const code = b.grid_type[i];
    if (code >= 100 && code < 150 && code % 50 === b.me) ours++;
  }
  state.turn = turn;
  state.prevArmy = enemyArmy;
  state.ours = ours;
  return state;
}

// The gate itself: the rival is running a crown economy we are not. `ours` is a
// ceiling on purpose - a corridor empire that matches the rival's economy keeps
// the layer, and the predicate can switch back on if we build our own crowns.
function fogMazeEconGate(economy, turnover, config) {
  if (!(Number(config?.econ) > 0) || !economy) return false;
  if (turnover < Number(config.econTurn ?? 0)) return false;
  if (Number(config.econUntil) > 0 && turnover > Number(config.econUntil)) return false;
  return economy.bound >= Number(config.econ) && economy.ours <= Number(config.econOurs);
}

// Provable-take price on a fogged corridor (see `DEFAULT_STRIKE`): `0` while the
// layer is off or the land race is already won, which is the same stand-down the
// clear corridor uses.
function fogMazeStrike(land, enemyLand, config = fogMazeConfig()) {
  const score = Number(config?.strike);
  if (!(score > 0)) return 0;
  if (enemyLand > 0 && land > enemyLand * STRIKE_LEAD) return 0;
  return score;
}

// The layer is a predicate, not a latch: a threat still takes the tick.
function fogMazeOpen(b, input, config = fogMazeConfig()) {
  if (!config.enabled) return false;
  if (input?.multi) return false;
  if (!(Number(input?.size) <= config.maxBoard)) return false;
  if ((Number(input?.turn) || 0) < config.startTurn) return false;
  return true;
}

module.exports = {
  fogMazeConfig,
  fogMazeObjective,
  fogMazeFront,
  fogMazeOpen,
  fogMazeProgress,
  fogMazePaintCap,
  fogMazeEconomy,
  fogMazeEconGate,
  fogMazeStrike,
  DEFAULT_STRIKE,
  DEFAULT_STRIKE_TURN,
  DEFAULT_MAX_BOARD,
  DEFAULT_START_TURN,
  DEFAULT_END_TURN,
  DEFAULT_COUNT,
  DEFAULT_RATIO,
  DEFAULT_SPREAD,
  DEFAULT_GUESS,
  DEFAULT_CAPTURE,
  DEFAULT_DEEP,
  DEFAULT_AIM,
  DEFAULT_HARASS,
  DEFAULT_LANE,
  DEFAULT_BELIEF,
  DEFAULT_KNOWN,
  DEFAULT_KNOWN_LEAD,
  DEFAULT_DEFEND,
  DEFAULT_LAND_CAP,
  DEFAULT_STALL,
  DEFAULT_STALL_TURN,
  DEFAULT_LAND_LEAD,
  DEFAULT_LAND_LEAD_TURN,
  DEFAULT_BEHIND,
  DEFAULT_BEHIND_TURN,
  DEFAULT_BEHIND_UNTIL,
  DEFAULT_ARMY_BEHIND,
  DEFAULT_ARMY_TURN,
  DEFAULT_MAZEFOG3_PAINT,
  DEFAULT_PAINT_FROM,
  DEFAULT_ECON,
  DEFAULT_MAZEFOG3_ECON,
  DEFAULT_ECON_OURS,
  DEFAULT_ECON_TURN,
  DEFAULT_ECON_UNTIL,
  DEFAULT_ECON_WINDOW,
  DEFAULT_CROWN_TURN,
  DEFAULT_CROWN_LAND,
  DEFAULT_CROWN_HOMES,
  DEFAULT_CROWN_KNOWN,
  DEFAULT_CROWN_MASS,
  DEFAULT_FOG_HOMES,
  DEFAULT_MAZEFOG3_DROP,
  DEFAULT_BRANCHES,
  DEFAULT_BRANCH,
};
