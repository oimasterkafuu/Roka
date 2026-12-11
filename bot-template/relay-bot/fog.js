'use strict';

// Fog single-line layer for the Bot(3.0) 1v1 planner.
//
// Diagnosis. Relay's planner prices a move by what it can *see*; in fog that is
// wrong in three specific ways, and the round-2 replay traces show all three:
//
//   1. No objective. `targets` is built from remembered enemy crowns, and fog
//      vision is Chebyshev radius 1, so a crown is only ever remembered after
//      our land touches its neighbour. A replay of `relay/random/seed 12`
//      never learns a single enemy crown in 1000 ticks, so `goal` stays
//      infinite, every advance rule is dead, and the planner falls back to the
//      scouting field. The fix is to aim at the *visible* enemy front while no
//      crown is known: capturing it is what opens the vision that reveals the
//      crowns.
//   2. The column never converts into an attack. With no objective the march
//      term (`60 + sqrt(mass)` and a pickup bonus of up to 55 for stepping onto
//      an owned cell) outranks every plain capture (`32..65`), so a 1900-unit
//      hoard spends its ticks merging between its own cells. The same replay
//      spends 194 of 255 ticks on own-merge orders, 41 on neutral captures and
//      16 on attacks while the empire's crowns are picked off one by one.
//   3. No staging cost for the unknown. `assaultStrength` prices only visible
//      defenders; a fogged cell reports `grid_type 200` and `army_cnt 0`, so a
//      route into the dark looks free.
//
// Behaviour while the layer is active (fog, single line, small board, from
// `BOT3_FOG_TURN`): the heaviest stack becomes a column that advances down the
// objective field and attacks the frontier. With `BOT3_FOG_AIM` and no
// remembered crown the whole planner aims at the visible enemy front instead of
// an infinite goal. The column only commits when it can pay `required` plus a
// reserve of `guess` units per remaining step, which is the conservative
// stand-in for defenders the fog hides. Everything else - building, defence,
// the pressure model - stays on the existing path, so a threat still takes the
// tick and the layer simply pauses (it is a predicate, not a latch).
//
// Objective prior. Vision comes from owned land, not from armies, so a lone
// scout reveals nothing: exploration *is* capture, one serial order per tick.
// The layer therefore uses two priors for an unseen enemy home, both built from
// information the fog leaves visible:
//
//   * the terrain map - mountains block movement and swamp stays visible, so
//     the passable map is known before it is explored;
//   * the spawn rule in `general-selection.ts` - the generals are chosen to
//     maximise the shortest-path distance between them, so the far region of
//     the passable map is the best place to look first.
//
// `fogBeliefTargets` turns that into a small set of far anchors, `scout` steers
// the column at them, `belief` hands them the whole objective field, and
// `raid` adds a gather-then-raid state machine (assemble the heavy stack, hold
// it while the rear feeds it, then drive it at the anchors). All four are
// opt-in and were measured; the measured verdicts are in BOT3_FOG.md.
//
// Opt-in: `BOT3_FOG=1` turns the layer on. The tuned defaults (aim from tick
// 60, 60% material edge, 80% on swamp-heavy boards, corridor maps excluded)
// reach 71.1% on the fog single-line screen - +51 wins with no cell below its
// paired baseline - and 77.7% on the full 2048-game matrix (+2.5pp, also with
// no regressing cell). They still leave the Relay cells below the 65% target,
// so the layer stays opt-in: `BOT3_FOG=0` restores the previous behaviour byte
// for byte (verified on the full matrix, all flip counts zero).

const DEFAULT_MAX_BOARD = 800;
// Late enough to keep the opening untouched; the early economy is the same on
// both sides of a mirror, and the measured gains come from the attrition that
// follows.
const DEFAULT_START_TURN = 60;
// Crown ceiling in a fog single-line room (ENDGAME.md). See the `homes` knob
// below: the stock ceiling is derived from mobile army and lands on 3-4 crowns
// for a whole game, which loses the crown-income race against a rival that
// sprawls. Eight is the measured value (anti fog 37 -> 57 wins).
const DEFAULT_HOMES = 8;
// Earliest turn for the fog crown economy (ENDGAME.md). 0 is the measured
// default: the crown pays back after 100 ticks, so the mid-game is where the
// rival's sprawl runs away. Delaying to 200 protects the fast relay mirror duel
// (relay fog 37.5% -> 51.6%) at the cost of the anti cell (89.1% -> 57.8%).
const DEFAULT_ECON_TURN = 0;
// Rival crowns we must have seen before the economy opens. The room decides this
// by itself: a bot that sprawls (anti) shows a crown count in the high single
// digits, while a tempo bot (the relay mirror) keeps two or three for the whole
// duel, and buying crowns there spends the burst army on income we never get to
// collect. Measured with the serial layer on the 384-game matrix.
const DEFAULT_ECON_CROWNS = 0;
// Land lead that opens the fog crown economy, as a ratio against the rival.
// ENDGAME.md round 2 measured 1.3 as the only gate that let the sprawler cells
// in without handing the relay mirror to the tempo bot, but that was with the
// 100-army rear crown (`invest`) still on: the gate and the rear crown were
// fighting the same trade. With the rear crown off the gate costs more than it
// saves, because a sprawler's land recovers mid-game exactly when the ceiling
// has to stay raised (see ENDGAME.md round 4). 0 disables the gate, i.e. the
// raised `homes` ceiling always applies in a fog single-line room; the economy
// then only spends army through the normal `develop` path.
const DEFAULT_ECON_LAND = 0;
// The 100-army rear crown inside `fogBuild` (planner.js). ENDGAME.md round 1
// measured +20 wins on `anti/fog` with it on, but that measurement predates the
// raised ceiling being unconditionally available: the crown it buys competes
// with the column for the serial tick and in the relay mirror it spends the
// burst army on income that never pays back. Measured off across the three fog
// cells (relay 81/128, anti 122/128, apex 124/128) with no clear cell moving,
// so the knob stays as a diagnostic switch and the default is off.
const DEFAULT_INVEST = false;
// Latch the land gate on the highest ratio seen so far instead of the current
// one (see `planner.js` `fogEconomy`). Off is the measured default: the latch
// scored 150/192 wins on the fog cells against 156 for the per-tick gate,
// because the opening scramble spikes the ratio as often in a mirror as in a
// sprawler room. Kept as a diagnostic switch.
const DEFAULT_ECON_PEAK = false;
// Reserve per remaining step toward the objective. A fogged cell can hide any
// number of units; eight is the measured compromise between walking into an
// ambush and never moving at all (see BOT3_FOG.md).
const DEFAULT_GUESS = 8;
// Do not commit while behind on material: the reserve above is only a guess,
// the leaderboard army is measured.
const DEFAULT_FLOOR = 0;
// The front aim needs a material edge. On the open maps a loose 60% is the
// measured optimum (the round-2 doc kept 100 to protect anti/archipelago, but
// that cell has its own threshold below). The thresholds are re-measured in
// BOT3_FOG.md; the old 100% default only bought the archipelago cells.
const DEFAULT_AIM_LEAD = 60;
// Archipelago keeps 60-70% of the board as swamp, and swamp stays visible in
// fog. On those rooms a stricter edge is needed before chasing the visible
// front: 80% is the measured point where every archipelago cell stops
// regressing (see BOT3_FOG.md).
const DEFAULT_SWAMP_LEAD = 80;
// Belief field over the unknown. Relay spawns are the two land cells with the
// largest shortest-path distance on the board (`general-selection.ts` picks a
// max-min layout), and mountains stay visible in fog, so the *passable* map is
// known even where the tiles are not. The cells at `scoutRatio` of the largest
// reachable distance are therefore the best prior for an unseen enemy crown.
// Measured over the sixteen seeds: random puts the enemy home in the top three
// distance cells in 14/16 maps, maze in 16/16, mediterranean in 10/16 (top
// ten 15/16), archipelago not at all - it is kept out of that cell.
const DEFAULT_SCOUT_RATIO = 0.7;
// Two spread-out anchors are enough to cover a far region without flattening
// the goal field into "anywhere but here".
const DEFAULT_SCOUT_COUNT = 2;
// Reject a second anchor within three cells of the first: duplicates would
// collapse the belief region onto one corner.
const DEFAULT_SCOUT_SPREAD = 3;
// Raid doctrine. Assembling a lead stack before the march is what separates a
// raid from the blind front push: in the traced losses the heaviest stack is
// 140-150 units and trades evenly, while the recalled crowns sit at 5-30. A
// 250-unit lead therefore takes a crown per step; anything thinner bounces.
const DEFAULT_RAID_MASS = 240;
const DEFAULT_RAID_RATIO = 0.6;
const DEFAULT_RAID_ABORT = 0.35;
// Scores. The raid has to outrank the march/merge terms (< 300) and the economy
// build (675), but stay under the column advance so a remembered crown still
// wins the frame.
const RAID_SCORE = 880;
// Paint before advancing (off by default, `BOT3_FOG_PAINT` / `_PAINT_FROM`).
// The column advance is 1000+, so as soon as the goal field has a step the lead
// stack is allowed to take, it may take it *onto its own cell*: the traced
// `relay/random` screens spend 40-87% of the mid-game ticks merging inside our
// own territory while 16-37 neutral cells sit on our border. The cap only
// applies to a column move that does not take land, and only while the border
// still has `paintFrom` neutral cells, so painting and attacking are untouched.
// It is the same rule that removed the corridor regression under
// `BOT3_MAZEFOG3` (see BOT3_MAZE.md); measured verdicts on the open maps are in
// BOT3_FOG.md.
const DEFAULT_PAINT = 0;
const DEFAULT_PAINT_FROM = 8;
// Stop the paint cap once the land race is won: the cap exists to convert the
// early merge ticks into land, not to keep a winning empire dispersed. Measured
// on the mediterranean cell, where the cap costs long games (see BOT3_FOG.md).
const DEFAULT_PAINT_LEAD = 0;
const DEFAULT_PAINT_UNTIL = 0;
// Swamp gate for the cap (percent of the board, 0 = always arm). A swamp cell
// pays no income, so on a swamp-heavy board the merge the cap blocks is the
// staging move that crosses it, not a wasted tick: the measured mediterranean
// (45.7% swamp) and archipelago (66.7%) cells both lose wins under the cap,
// while the open random map (7.2% swamp) gains five (see BOT3_FOG.md).
const DEFAULT_PAINT_SWAMP = 0;
// Material stop for the cap (percent of the rival army, 0 = never). An empire
// that already dominates on material does not need merge ticks converted into
// land; it needs to finish. Measured on the weak-opponent random cells, where
// the cap without a stop turns wins into 1000-tick timeouts (see BOT3_FOG.md).
const DEFAULT_PAINT_ARMY = 0;
// The measured bundle (`BOT3_FOG_PAINT3`): cap at 120 while the board is not
// swamp-heavy and the game is younger than 200 ticks. It is the only setting in
// this file that reaches the 65% Relay target without a single regressing cell
// on the 2048-game matrix (relay/random fog single 16 -> 21/32, +8 wins overall,
// timeout 60 -> 63; see BOT3_FOG.md).
const DEFAULT_PAINT3 = 120;
const DEFAULT_PAINT3_SWAMP = 25;
const DEFAULT_PAINT3_UNTIL = 200;
// Fog strike (ENDGAME.md round 2). A fogged single-line room has no front
// planner (`single` is clear-serial only), so a visible rival cell is priced by
// the inherited generic rule: ~60-150, while an internal merge is priced at
// 200-250 by the march term. Traced timeouts therefore spend 196 of every 200
// ticks merging into their own territory with our land, our army and the rival's
// crown count all frozen -- the empire never attacks anything again. A rival cell
// the stack provably takes (engine `attack`: the push has to exceed the garrison
// to change ownership) is worth more than any merge, so the layer lifts it above
// the march/merge terms and above the rear crown build, while a crown keeps its
// own (+2000) priority. 0 disables the layer.
const DEFAULT_STRIKE = 1600;
// Late enough that the burst, the opening and the crown economy are untouched.
// ENDGAME.md round 2 measured 200 on the relay-bot fog cells; with the crown
// economy of round 4 in place the mirror prefers 150 (relay fog 81 -> 87 of 128,
// anti fog 122 -> 120, apex fog unchanged) and 100 is already negative (37 of
// 64 on seeds 33-64), so the band is narrow.
const DEFAULT_STRIKE_TURN = 150;
// Margin term: a strike that keeps more units behind is worth slightly more.
const DEFAULT_STRIKE_CAP = 150;
const DEFAULT_STRIKE_GAIN = 2;
// Bonus for the heaviest stack's strike (ENDGAME.md round 3). The strike lifts
// every beatable visible rival cell to the same 1600, so a fogged empire trades
// on its whole border at once: the traced `anti/fog` timeouts capture ~50 rival
// cells per hundred ticks and hold a flat land count, because each captured
// border cell is retaken from the one-unit source the push left behind. The
// rival's anchors are the only cells that end the game (a player is out when its
// last crown or city falls) and they are its two strongest stacks, so the only
// way through is to keep feeding one stack. Pricing the lead's strike above the
// rest converts the same border trade into one axis and measured 48 -> 50 wins
// on `anti/fog` with `relay/fog` unchanged at 48 (the mirror needs the dispersed
// strikes of its first 250 ticks, where both seats race to the same conclusion).
const DEFAULT_STRIKE_LEAD = 250;
// Earliest turn for the lead bonus. The measured cost of starting at 0 is the
// relay mirror (48 -> 47, `relay/random/seed 30` is decided at tick 271); 250 to
// 350 is a flat 50-win band on `anti/fog`, so the gate sits in the middle.
const DEFAULT_STRIKE_LEAD_TURN = 300;
// Fog counter-raid (`BOT3_MEDIT_FOGRAID`). The relay fog losses are crown
// cascades: the probe under `data/scratch/exp-fograid` (six traced losses, 53
// lost crowns) shows the raider is already adjacent to the crown on the tick
// before it falls in 47/53 cases, our garrison is under 60 in 46/53, and our
// only stack both close enough and strong enough to beat that raider exists in
// 7/53. Relief is therefore structurally too late, which is why the two
// measured relief layers (`FOGCOUNTER` 81/128, `FOGTRACK` 88/128) never beat
// 87/128. The same probe shows the resource that is not late: while a rival
// stack of 110-200 is 4-6 steps from our crowns (11-17 steps from its own) our
// heaviest stack is 100-416 units, and the rival's rear crowns are garrisoned
// at 2-80 with their field army away. So this layer trades crowns instead of
// defending them: when a heavy rival stack is visibly committed into our half
// and our lead can afford the march, the lead runs at the raider's own rear
// cell - the neighbour on the far side from our crowns, i.e. the supply line it
// left behind - and the rest of the empire feeds that one stack. The
// threatened crown is deliberately not reinforced: the feed score outranks the
// stock defence merge, and the traced relief attempts lost the crown anyway.
const DEFAULT_COUNTER_TURN = 150;
// Visible rival stack that counts as committed. The traced raiders are 110-200;
// 120 is the measured value (relay fog 87 -> 90 wins of 128 at 150/6/120, while
// 100 gives 87 and 150 stays at 89).
const DEFAULT_COUNTER_HEAVY = 120;
// Distance from our nearest crown (steps) that counts as deep. The traced
// raiders are first seen at 4-6; 6 is the measured value (5 and 8 are both
// worth one win less on the 128-game cell).
const DEFAULT_COUNTER_DEEP = 6;
// Our heaviest stack has to be worth marching. 150 is the measured value: the
// traced lead is 100-416 but a 100-unit column is one lost fight away from
// handing the raider a free crown (MASS=100 scores 88, MASS=200 scores 86).
const DEFAULT_COUNTER_MASS = 150;
// Keep at least this many crowns before trading one for their rear: below this
// the race is already lost and the empire has to defend.
const DEFAULT_COUNTER_HOMES = 3;
// Advance the counter column above the fog strike (1600) and below a crown
// capture (2000); feed it above the defence merge (560-740) so the threatened
// crown is not reinforced instead.
const DEFAULT_COUNTER_SCORE = 1700;
const DEFAULT_COUNTER_FEED = 1450;
// Ahead-defence (`BOT3_MEDIT_FOG_AHEADDEF`). The counter-raid above trades a
// threatened crown for the raider's rear supply cell, which is a fair trade at
// parity and a bad one when we are materially ahead: crowns are the win
// condition and the cascade is what ends these games (round 29: 29 of the 34
// losses are still alive at t300 and average *ahead* on material). While the
// leaderboard army says we are ahead late, the layer refuses the trade and
// hands the tick back to the stock defence path (the defence merge, the
// guard-merge rule and the strike).
// Off by default: measured 49/15 against 50/14 on seeds 1-32 and 43/21 against
// 44/20 on 33-64, i.e. negative on both halves, and every variant only rewrites
// the same one game, which the counter-raid wins. This is the *choice* between
// counter-raid and defence, not a re-run of the failed adjacency relief.
const DEFAULT_AHEADDEF = false;
const DEFAULT_AHEADDEF_TURN = 300;
// Leaderboard-army ratio that counts as ahead. 1.05 is the low end of the traced
// band: the losses alive at t300 are ahead by 1-2% of army on average.
const DEFAULT_AHEADDEF_RATIO = 1.05;
// Hybrid: while ahead, still counter-raid when the rival's rear cell is this
// cheap to take (`units[rear] <= rear`). 0 is the pure "defend instead" form.
const DEFAULT_AHEADDEF_REAR = 0;
// Mobile crown reserve (`BOT3_MEDIT_FOG_CROWNRESERVE`). 0 = off, 1 = hold the
// lead where it is while a visible rival stack sits near a crown, 2 = re-aim
// the counter column at the nearest crown instead of at the raider's rear. Both
// only arm while ahead late and a visible stack is within `NEAR` steps of a
// crown, so nothing here reads through the fog. Measured negative (mode 1:
// 46/17/1 on seeds 1-32 against 50/14/0), so off.
const DEFAULT_CROWNRESERVE = 0;
const DEFAULT_CROWNRESERVE_NEAR = 6;
const DEFAULT_CROWNRESERVE_TURN = 300;
const DEFAULT_CROWNRESERVE_RATIO = 1.05;
// Rival stack mass that counts as a threat to a crown. Below 60 a border
// skirmish is not a crown killer; the traced eaters are 56-92 median.
const DEFAULT_CROWNRESERVE_HEAVY = 60;
// Late crown ceiling (`BOT3_MEDIT_FOG_LATECEIL`). A new crown costs 100 army
// and is one more cascade target. While we are ahead late the layer freezes the
// crown count at what we already hold and lets the army stay on the field.
// This is the dynamic late-game form of the static `homes` sweep. Measured
// inert on seeds 1-16 (zero flips while it blocks two of eleven late builds)
// and negative on 33-64 (41/22/1 against 44/20/0), so off.
const DEFAULT_LATECEIL = false;
const DEFAULT_LATECEIL_TURN = 300;
const DEFAULT_LATECEIL_RATIO = 1.05;
// Exact attack-mode selection (`BOT3_MEDIT_FOG_MODE`). Every hostile order the
// planner emits leaves the source through `computePush` in mode 2
// (`total - 1`), i.e. the source keeps one unit; mode 0 keeps `defense + 1`
// where defense sums `army - 1` over the *other* hostile neighbours, and mode 1
// pushes half of that. The planner only ever selects 0/1 in its `critical`
// threat branch, so in the t100-300 exchange the stock bot always vacates its
// source. The exact one-tick model below replays the engine for all three
// modes and keeps the one that maximises our army + land after the rival's best
// visible reply. Modes: 0 = off (default), 1 = exact sim, 2 = exposure gate
// (`exposure >= push * R`), 3 = pair gate (two or more hostile neighbours).
const DEFAULT_MODE = 0;
// The measured variable is decided in t100-250, so the layer arms after the
// opening/burst and stops before the 1000-tick mop-up.
const DEFAULT_MODE_TURN = 100;
const DEFAULT_MODE_UNTIL = 300;
// Army-equivalent margin a lower mode must gain before it replaces the stock
// mode 2: one unit of land is worth one unit of army in the model, so a margin
// under 2 does not survive a single counter-capture.
const DEFAULT_MODE_MARGIN = 2;
// Weight of one land cell. The metric is `our army + land * weight - loss`.
const DEFAULT_MODE_LAND = 1;
// Model the rival's best visible reply (a single mode-2 attack that captures).
// Off compares only the post-combat army + land of our own attack, which is a
// tie for every mode that captures.
const DEFAULT_MODE_REPLY = true;
// Only consider modes that still take the target cell. Off also lets a mode
// that fails the capture win on army, which drops the order (a fogged
// single-line planner never proposes a trading attack).
const DEFAULT_MODE_KEEP = true;
// Exposure gate ratio (mode 2).
const DEFAULT_MODE_R = 0.5;
// Clear-combat hybrid (`BOT3_MEDIT_FOG_CLEARCOMBAT`). `./advance` is only read by
// the clear front planner, so a fogged single-line room never prices a capture
// at the merge band that rule was measured at. When a visible hostile cell sits
// next to the source the tick is a real contact, and the field-lowering capture
// is priced at `advance.score - goal * slope + delta + progress` (the exact
// clear band) with the fog objective field as its distance. The stretch applied
// to hostile targets is inert because ./fog `strike` (1600) already outranks the
// band, so the flag mainly moves neutral captures in contact with the rival.
// Also used by ./fog as the "visible hostile neighbour" predicate.
const DEFAULT_CLEARCOMBAT = false;
// Defence-preserving merge (`BOT3_MEDIT_FOG_GUARDMERGE`). The planner's own-cell
// merge band (560-740) outranks every frontier capture, and it happily strips a
// border source that a visible rival can take the same tick. A merge whose
// source keeps fewer units than the largest hostile push next to it is demoted
// by `penalty`.
const DEFAULT_GUARDMERGE = true;
const DEFAULT_GUARDMERGE_PENALTY = 300;
// Earliest turn for the merge guard, and an exposure-proportional extra penalty
// (`min(penalty, scale * exposure)`). Both are diagnostics: the measured value
// is the flat penalty from turn 0.
const DEFAULT_GUARDMERGE_TURN = 0;
const DEFAULT_GUARDMERGE_SCALE = 0;
// Guard threshold factor: the merge is demoted when the source keeps less than
// `factor * exposure` (1 is the measured default; 2 is stricter and a huge
// value demotes every merge off a border cell).
const DEFAULT_GUARDMERGE_FACTOR = 1;
// Exempt a merge that moves toward the visible rival: redeploying a border
// garrison into the front is not stripping the guard, it is the guard moving.
// Off is the measured default.
const DEFAULT_GUARDMERGE_FRONT = false;
// Extend the guard to captures: a neutral capture that leaves the source below
// the visible hostile push gifts the same cell. Off is the measured default.
const DEFAULT_GUARDMERGE_CAPTURE = false;
const DEFAULT_GUARDMERGE_CAPTURE_PENALTY = 300;
// Target-side guard (`BOT3_MEDIT_FOG_TARGETGUARD`). The fog strike lifts every
// beatable visible border cell to 1600, so the empire attacks on its whole
// border at once. The push lands in the target cell with `send - defender`
// units, and when a visible rival stack next to that target can push more than
// that, the capture is retaken on the rival's next tick and the whole push
// dies. This is the mirror image of the guard-merge rule, which prices the
// *source* we leave behind; here the price is on the *target* the push would
// move into. Measured clearly negative (21/10/1 against 26/6/0 on seeds 1-16 at
// penalty 300, and worse at 600/900/1200): the wide frontier push is the
// profitable side of this cell, so off.
const DEFAULT_TARGETGUARD = false;
const DEFAULT_TARGETGUARD_PENALTY = 300;
const DEFAULT_TARGETGUARD_FACTOR = 1;
const DEFAULT_TARGETGUARD_TURN = 0;
const DEFAULT_TARGETGUARD_STRIKE = false;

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
function fogConfig(overrides = {}, env = process.env) {
  // `BOT3_FOG_PAINT3` is the measured bundle; every knob can still be set on its
  // own and overrides the bundle. It is on by default because it is the only
  // measured setting that reaches the 65% Relay target with no regressing cell
  // (relay/random fog single 16 -> 21/32, +8 wins on the 2048-game matrix); set
  // `BOT3_FOG_PAINT3=0` to run the pre-round-8 baseline.
  const paint3 = flag(env.BOT3_FOG_PAINT3, true);
  return {
    enabled: overrides.enabled ?? flag(env.BOT3_FOG, true),
    maxBoard: overrides.maxBoard ?? number(env.BOT3_FOG_BOARD, DEFAULT_MAX_BOARD, 1, 100000),
    startTurn: overrides.startTurn ?? number(env.BOT3_FOG_TURN, DEFAULT_START_TURN, 0, 100000),
    guess: overrides.guess ?? number(env.BOT3_FOG_GUESS, DEFAULT_GUESS, 0, 200),
    floor: overrides.floor ?? number(env.BOT3_FOG_FLOOR, DEFAULT_FLOOR, 0, 4),
    column: overrides.column ?? flag(env.BOT3_FOG_COLUMN, true),
    funnel: overrides.funnel ?? flag(env.BOT3_FOG_FUNNEL, false),
    aimFront: overrides.aimFront ?? flag(env.BOT3_FOG_AIM, true),
    aimLead: overrides.aimLead ?? number(env.BOT3_FOG_AIM_LEAD, DEFAULT_AIM_LEAD, 0, 200),
    // Swamp-heavy boards (archipelago keeps 60-70% swamp visible through the
    // fog) reward a different front-aim threshold than the open maps. The
    // separated islands make an unguarded front chase expensive.
    aimLeadSwamp: overrides.aimLeadSwamp ?? number(env.BOT3_FOG_SWAMP_LEAD, DEFAULT_SWAMP_LEAD, 0, 200),
    swampShare: overrides.swampShare ?? number(env.BOT3_FOG_SWAMP_SHARE, 0.55, 0, 1),
    // Corridor rooms. On by default: a fogged maze has no front planner
    // (`single` is clear-serial only), the maze layer stands down once the
    // rival crown is remembered and the fog vision radius is one, so without
    // this layer the stock expansion path runs with an infinite objective
    // field and a corridor tick goes to own-merges. Measured on the relay fog
    // cell together with the corridor reserve and the objective field (see
    // BOT3_MAZE.md); the open fog rooms keep their own path byte for byte.
    maze: overrides.maze ?? flag(env.BOT3_FOG_MAZE, true),
    expand: overrides.expand ?? flag(env.BOT3_FOG_EXPAND, false),
    // Fog crown economy (ENDGAME.md). A fog single-line room has no `single`
    // front planner, so the crown ceiling falls back to one crown per ~185
    // mobile army: three or four crowns for the whole game. A rival that turns
    // its 40 land into twenty crowns then out-earns us by an order of magnitude
    // and the long game is lost even with twice its army and three times its
    // land (traced `anti/baseline-4/seat 1`: 4 crowns / 542 army against 21
    // crowns that end on 5688 army). The raised ceiling is what pays; the extra
    // 100-army rear crown this flag used to allow is measured negative once the
    // ceiling applies on its own (see `DEFAULT_INVEST`).
    invest: overrides.invest ?? flag(env.BOT3_FOG_INVEST, DEFAULT_INVEST),
    guard: overrides.guard ?? flag(env.BOT3_FOG_GUARD, false),
    // Scout: steer the column at the belief region while no crown is known.
    scout: overrides.scout ?? flag(env.BOT3_FOG_SCOUT, false),
    // Raid: assemble the heaviest stack first, then drive it at the belief
    // region (or the remembered crown) instead of feeding the frontier.
    raid: overrides.raid ?? flag(env.BOT3_FOG_RAID, false),
    // Raid until the lead stack carries this many units (or this share of the
    // mobile army), and abort back to the gather phase when it has been spent.
    raidMass: overrides.raidMass ?? number(env.BOT3_FOG_RAID_MASS, DEFAULT_RAID_MASS, 10, 100000),
    raidRatio: overrides.raidRatio ?? number(env.BOT3_FOG_RAID_RATIO, DEFAULT_RAID_RATIO, 0, 1),
    raidAbort: overrides.raidAbort ?? number(env.BOT3_FOG_RAID_ABORT, DEFAULT_RAID_ABORT, 0, 1),
    // Belief: let the belief region own the whole objective field.
    belief: overrides.belief ?? flag(env.BOT3_FOG_BELIEF, false),
    scoutRatio: overrides.scoutRatio ?? number(env.BOT3_FOG_SCOUT_RATIO, DEFAULT_SCOUT_RATIO, 0.1, 1),
    scoutCount: overrides.scoutCount ?? number(env.BOT3_FOG_SCOUT_COUNT, DEFAULT_SCOUT_COUNT, 1, 8),
    scoutSpread: overrides.scoutSpread ?? number(env.BOT3_FOG_SCOUT_SPREAD, DEFAULT_SCOUT_SPREAD, 1, 100),
    // Keep new crowns at least this many steps from every existing crown. A
    // cluster of crowns is one raid away from elimination: the traced losses
    // lose two or three crowns in a row to a single enemy stack.
    spread: overrides.spread ?? number(env.BOT3_FOG_SPREAD, 0, 0, 20),
    // Raise the crown ceiling in fog. A crown is +1 army per tick and one more
    // body between a raider and elimination; the stock planner caps the count
    // by mobile army instead of by what the map can support.
    homes: overrides.homes ?? number(env.BOT3_FOG_HOMES, DEFAULT_HOMES, 0, 32),
    // Only spend the army on crowns once the game is clearly a long grind.
    econTurn: overrides.econTurn ?? number(env.BOT3_FOG_ECON_TURN, DEFAULT_ECON_TURN, 0, 100000),
    econCrowns:
      overrides.econCrowns ?? number(env.BOT3_FOG_ECON_CROWNS, DEFAULT_ECON_CROWNS, 0, 64),
    econLand: overrides.econLand ?? number(env.BOT3_FOG_ECON_LAND, DEFAULT_ECON_LAND, 0, 16),
    econPeak: overrides.econPeak ?? flag(env.BOT3_FOG_ECON_PEAK, DEFAULT_ECON_PEAK),
    // Cap a column advance that does not take land while the border still has
    // neutral cells to paint (see `fogPaintCap`).
    paint: overrides.paint ?? number(env.BOT3_FOG_PAINT, paint3 ? DEFAULT_PAINT3 : DEFAULT_PAINT, 0, 10000),
    paintFrom: overrides.paintFrom ?? number(env.BOT3_FOG_PAINT_FROM, DEFAULT_PAINT_FROM, 1, 1000),
    paintLead: overrides.paintLead ?? number(env.BOT3_FOG_PAINT_LEAD, DEFAULT_PAINT_LEAD, 0, 1000),
    paintUntil:
      overrides.paintUntil ??
      number(env.BOT3_FOG_PAINT_UNTIL, paint3 ? DEFAULT_PAINT3_UNTIL : DEFAULT_PAINT_UNTIL, 0, 100000),
    paintSwamp:
      overrides.paintSwamp ??
      number(env.BOT3_FOG_PAINT_SWAMP, paint3 ? DEFAULT_PAINT3_SWAMP : DEFAULT_PAINT_SWAMP, 0, 100),
    paintArmy: overrides.paintArmy ?? number(env.BOT3_FOG_PAINT_ARMY, DEFAULT_PAINT_ARMY, 0, 1000),
    // Fog strike (see `DEFAULT_STRIKE`). Neither the relay opponent nor the other
    // templates declare `BOT3_FOG_STRIKE*`, so a harness cannot tune both seats
    // by accident.
    strike: overrides.strike ?? number(env.BOT3_FOG_STRIKE, DEFAULT_STRIKE, 0, 1e6),
    strikeTurn:
      overrides.strikeTurn ?? number(env.BOT3_FOG_STRIKE_TURN, DEFAULT_STRIKE_TURN, 0, 100000),
    strikeCap: overrides.strikeCap ?? number(env.BOT3_FOG_STRIKE_CAP, DEFAULT_STRIKE_CAP, 0, 5000),
    strikeGain: overrides.strikeGain ?? number(env.BOT3_FOG_STRIKE_GAIN, DEFAULT_STRIKE_GAIN, 0, 100),
    // Bonus for the heaviest stack's strike and its earliest turn (see
    // `DEFAULT_STRIKE_LEAD`). Ships on: the measured band is 200-400 by 250-350,
    // and the turn gate is what keeps the relay mirror at its 48 wins.
    strikeLead: overrides.strikeLead ?? number(env.BOT3_FOG_STRIKE_LEAD, DEFAULT_STRIKE_LEAD, 0, 2000),
    strikeLeadTurn:
      overrides.strikeLeadTurn ??
      number(env.BOT3_FOG_STRIKE_LEAD_TURN, DEFAULT_STRIKE_LEAD_TURN, 0, 100000),
    // Fog counter-raid (see `DEFAULT_COUNTER_TURN`). `BOT3_MEDIT_` so a harness
    // cannot move the relay seat by accident: relay-bot keeps its own copy of
    // this file. On by default since round 23; `BOT3_MEDIT_FOGRAID=0` restores
    // the round-22 plan byte for byte.
    counter: overrides.counter ?? flag(env.BOT3_MEDIT_FOGRAID, true),
    counterTurn:
      overrides.counterTurn ??
      number(env.BOT3_MEDIT_FOGRAID_TURN, DEFAULT_COUNTER_TURN, 0, 100000),
    counterHeavy:
      overrides.counterHeavy ??
      number(env.BOT3_MEDIT_FOGRAID_HEAVY, DEFAULT_COUNTER_HEAVY, 1, 100000),
    counterDeep:
      overrides.counterDeep ?? number(env.BOT3_MEDIT_FOGRAID_DEEP, DEFAULT_COUNTER_DEEP, 0, 100),
    counterMass:
      overrides.counterMass ??
      number(env.BOT3_MEDIT_FOGRAID_MASS, DEFAULT_COUNTER_MASS, 1, 100000),
    counterHomes:
      overrides.counterHomes ??
      number(env.BOT3_MEDIT_FOGRAID_HOMES, DEFAULT_COUNTER_HOMES, 0, 64),
    counterScore:
      overrides.counterScore ??
      number(env.BOT3_MEDIT_FOGRAID_SCORE, DEFAULT_COUNTER_SCORE, 0, 1e6),
    counterFeed:
      overrides.counterFeed ??
      number(env.BOT3_MEDIT_FOGRAID_FEED, DEFAULT_COUNTER_FEED, 0, 1e6),
    // Ahead-defence, mobile crown reserve and the late crown ceiling (see the
    // defaults above). All default-off; each one only reads the leaderboard
    // army, our own crown count and visible rival cells.
    aheadDef: overrides.aheadDef ?? flag(env.BOT3_MEDIT_FOG_AHEADDEF, DEFAULT_AHEADDEF),
    aheadTurn:
      overrides.aheadTurn ??
      number(env.BOT3_MEDIT_FOG_AHEADDEF_TURN, DEFAULT_AHEADDEF_TURN, 0, 100000),
    aheadRatio:
      overrides.aheadRatio ??
      number(env.BOT3_MEDIT_FOG_AHEADDEF_RATIO, DEFAULT_AHEADDEF_RATIO, 0, 100),
    aheadRear:
      overrides.aheadRear ??
      number(env.BOT3_MEDIT_FOG_AHEADDEF_REAR, DEFAULT_AHEADDEF_REAR, 0, 1e6),
    crownReserve:
      overrides.crownReserve ??
      number(env.BOT3_MEDIT_FOG_CROWNRESERVE, DEFAULT_CROWNRESERVE, 0, 2),
    crownReserveNear:
      overrides.crownReserveNear ??
      number(env.BOT3_MEDIT_FOG_CROWNRESERVE_NEAR, DEFAULT_CROWNRESERVE_NEAR, 0, 100),
    crownReserveTurn:
      overrides.crownReserveTurn ??
      number(env.BOT3_MEDIT_FOG_CROWNRESERVE_TURN, DEFAULT_CROWNRESERVE_TURN, 0, 100000),
    crownReserveRatio:
      overrides.crownReserveRatio ??
      number(env.BOT3_MEDIT_FOG_CROWNRESERVE_RATIO, DEFAULT_CROWNRESERVE_RATIO, 0, 100),
    crownReserveHeavy:
      overrides.crownReserveHeavy ??
      number(env.BOT3_MEDIT_FOG_CROWNRESERVE_HEAVY, DEFAULT_CROWNRESERVE_HEAVY, 1, 100000),
    lateCeil: overrides.lateCeil ?? flag(env.BOT3_MEDIT_FOG_LATECEIL, DEFAULT_LATECEIL),
    lateCeilTurn:
      overrides.lateCeilTurn ??
      number(env.BOT3_MEDIT_FOG_LATECEIL_TURN, DEFAULT_LATECEIL_TURN, 0, 100000),
    lateCeilRatio:
      overrides.lateCeilRatio ??
      number(env.BOT3_MEDIT_FOG_LATECEIL_RATIO, DEFAULT_LATECEIL_RATIO, 0, 100),
    // Exact attack-mode selection (see `DEFAULT_MODE`). Default-off, so the
    // shipped planner path keeps mode 2 byte for byte.
    mode: overrides.mode ?? number(env.BOT3_MEDIT_FOG_MODE, DEFAULT_MODE, 0, 3),
    modeTurn: overrides.modeTurn ?? number(env.BOT3_MEDIT_FOG_MODE_TURN, DEFAULT_MODE_TURN, 0, 100000),
    modeUntil: overrides.modeUntil ?? number(env.BOT3_MEDIT_FOG_MODE_UNTIL, DEFAULT_MODE_UNTIL, 0, 100000),
    modeMargin: overrides.modeMargin ?? number(env.BOT3_MEDIT_FOG_MODE_MARGIN, DEFAULT_MODE_MARGIN, 0, 1000),
    modeLand: overrides.modeLand ?? number(env.BOT3_MEDIT_FOG_MODE_LAND, DEFAULT_MODE_LAND, 0, 20),
    modeReply: overrides.modeReply ?? flag(env.BOT3_MEDIT_FOG_MODE_REPLY, DEFAULT_MODE_REPLY),
    modeKeep: overrides.modeKeep ?? flag(env.BOT3_MEDIT_FOG_MODE_KEEP, DEFAULT_MODE_KEEP),
    modeR: overrides.modeR ?? number(env.BOT3_MEDIT_FOG_MODE_R, DEFAULT_MODE_R, 0, 10),
    clearCombat: overrides.clearCombat ?? flag(env.BOT3_MEDIT_FOG_CLEARCOMBAT, DEFAULT_CLEARCOMBAT),
    guardMerge: overrides.guardMerge ?? flag(env.BOT3_MEDIT_FOG_GUARDMERGE, DEFAULT_GUARDMERGE),
    guardMergePenalty:
      overrides.guardMergePenalty ??
      number(env.BOT3_MEDIT_FOG_GUARDMERGE_PENALTY, DEFAULT_GUARDMERGE_PENALTY, 0, 1e6),
    guardMergeTurn:
      overrides.guardMergeTurn ??
      number(env.BOT3_MEDIT_FOG_GUARDMERGE_TURN, DEFAULT_GUARDMERGE_TURN, 0, 100000),
    guardMergeScale:
      overrides.guardMergeScale ??
      number(env.BOT3_MEDIT_FOG_GUARDMERGE_SCALE, DEFAULT_GUARDMERGE_SCALE, 0, 1000),
    guardMergeFactor:
      overrides.guardMergeFactor ??
      number(env.BOT3_MEDIT_FOG_GUARDMERGE_FACTOR, DEFAULT_GUARDMERGE_FACTOR, 0, 1e6),
    guardMergeFront:
      overrides.guardMergeFront ?? flag(env.BOT3_MEDIT_FOG_GUARDMERGE_FRONT, DEFAULT_GUARDMERGE_FRONT),
    guardMergeCapture:
      overrides.guardMergeCapture ?? flag(env.BOT3_MEDIT_FOG_GUARDMERGE_CAPTURE, DEFAULT_GUARDMERGE_CAPTURE),
    guardMergeCapturePenalty:
      overrides.guardMergeCapturePenalty ??
      number(env.BOT3_MEDIT_FOG_GUARDMERGE_CAPTURE_PENALTY, DEFAULT_GUARDMERGE_CAPTURE_PENALTY, 0, 1e6),
    targetGuard: overrides.targetGuard ?? flag(env.BOT3_MEDIT_FOG_TARGETGUARD, DEFAULT_TARGETGUARD),
    targetGuardPenalty:
      overrides.targetGuardPenalty ??
      number(env.BOT3_MEDIT_FOG_TARGETGUARD_PENALTY, DEFAULT_TARGETGUARD_PENALTY, 0, 1e6),
    targetGuardFactor:
      overrides.targetGuardFactor ??
      number(env.BOT3_MEDIT_FOG_TARGETGUARD_FACTOR, DEFAULT_TARGETGUARD_FACTOR, 0, 100),
    targetGuardTurn:
      overrides.targetGuardTurn ??
      number(env.BOT3_MEDIT_FOG_TARGETGUARD_TURN, DEFAULT_TARGETGUARD_TURN, 0, 100000),
    targetGuardStrike:
      overrides.targetGuardStrike ??
      flag(env.BOT3_MEDIT_FOG_TARGETGUARD_STRIKE, DEFAULT_TARGETGUARD_STRIKE),
    // Priority of the 100-army rear crown (`INVEST_SCORE`). Raising it above the
    // column and the strike makes the economy compete with the front for the
    // serial tick instead of filling its idle ticks; measured negative (see
    // ENDGAME.md), so the constant stays the default.
    investScore: overrides.investScore ?? number(env.BOT3_FOG_INVEST_SCORE, INVEST_SCORE, 0, 1e6),
  };
}

// Paint-before-advance (see `DEFAULT_PAINT`). Returns `Infinity` when the cap is
// off or the frontier has nothing left to paint, so the caller can use it as an
// unconditional `Math.min`.
function fogPaintCap(config, neutral) {
  if (!(Number(config?.paint) > 0)) return Infinity;
  if (!(Number(neutral) >= Number(config.paintFrom ?? 1))) return Infinity;
  return Number(config.paint);
}

const ownerOf = (code) => (code < 200 ? code % 50 : 0);

// Belief field for the hidden enemy home. BFS runs over the terrain the fog
// leaves visible (mountains block, everything else is assumed passable), from
// our own crowns outward. The anchors are the farthest reachable, not-yet-owned
// cells, spread out so the prior covers a region instead of a single guess.
// Returns an empty list when the whole reachable map is already ours, which is
// the only case where the prior has nothing to add.
function fogBeliefTargets(b, homes, config = fogConfig()) {
  const { size, cols, neighbors, grid_type: tile } = b;
  const dist = new Int32Array(size).fill(-1);
  const queue = [];
  for (const home of homes) {
    if (home < 0 || home >= size) continue;
    dist[home] = 0;
    queue.push(home);
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    for (const j of neighbors[i]) {
      if (dist[j] >= 0 || tile[j] === 201) continue;
      dist[j] = dist[i] + 1;
      queue.push(j);
    }
  }
  let far = 0;
  for (let i = 0; i < size; i++) if (dist[i] > far) far = dist[i];
  if (!far) return [];
  const floor = Math.max(1, Math.ceil(far * config.scoutRatio));
  const candidates = [];
  for (let i = 0; i < size; i++) {
    if (dist[i] < floor || ownerOf(tile[i]) === b.me) continue;
    candidates.push(i);
  }
  candidates.sort((x, y) => dist[y] - dist[x] || x - y);
  const picks = [];
  for (const i of candidates) {
    if (picks.length >= config.scoutCount) break;
    const row = Math.floor(i / cols),
      col = i % cols;
    const tooClose = picks.some((p) => {
      const pr = Math.floor(p / cols),
        pc = p % cols;
      return Math.abs(pr - row) + Math.abs(pc - col) < config.scoutSpread;
    });
    if (tooClose) continue;
    picks.push(i);
  }
  return picks;
}

// The planner derives `clearSerial` from the same expression, so a board is in
// fog exactly when `clearSerial` is false on a serial (non-multi) game.
function fogBoard(b) {
  return Boolean(b?.fogMode ?? (b?.fog ? b.fog.includes(1) : false));
}

// Layer state lives under its own key: `board.fog` is the per-cell visibility
// array the diff carries, so it must not be used as scratch space.
function freshFog() {
  return { active: false, entries: 0, entry: null, exit: null };
}

// Gate for the whole layer: fog, serial, small board, late enough. `active`
// additionally needs a measured material edge and no threatened home.
function fogUpdate(board, input, config = fogConfig()) {
  const state = (board.fogLayer ??= freshFog());
  const off = { active: false, state, entries: state.entries, entry: state.entry };
  if (!config.enabled) return off;
  if (input?.multi) return off;
  if (!(Number(input?.size) <= config.maxBoard)) return off;
  const turn = Number(input?.turn) || 0;
  if (turn < config.startTurn) return off;
  const army = Math.max(0, Number(input.army) || 0);
  const enemyArmy = Math.max(0, Number(input.enemyArmy) || 0);
  const threatened = (Number(input.danger) || 0) > 0;
  const active = !threatened && enemyArmy > 0 && army >= enemyArmy * config.floor;
  if (active && !state.active) {
    state.entries += 1;
    state.entry = { turn, army, enemyArmy };
  } else if (!active && state.active) {
    state.exit = threatened ? 'threat' : 'material';
  }
  state.active = active;
  return { active, state, entries: state.entries, entry: state.entry };
}

// `assaultStrength` cannot price a fogged cell, so every remaining step toward
// the objective carries a flat reserve. `goal` is the planner's objective
// distance field, so this is exactly the dark part of the route.
function fogRequired(required, goal, guess, cap = 8) {
  const out = new Float64Array(required.length);
  for (let i = 0; i < required.length; i++) {
    const base = required[i];
    const distance = Number(goal[i]);
    const steps = Number.isFinite(distance) && distance < cap ? Math.max(0, distance) : cap;
    out[i] = Number.isFinite(base) ? base + guess * steps : base;
  }
  return out;
}

// Scores for the fog column, kept next to the closing layer's numbers: the
// column advance has to outrank the march/merge terms (below 300) and the
// economy build (675), and the rear funnel has to outrank a march as well.
const COLUMN_SCORE = 1000;
const FUNNEL_SCORE = 940;
// A forward capture has to beat the march/merge pickup bonus (capped at 55 in
// the planner), otherwise the heaviest stack spends the game shuffling between
// its own cells (194 of 255 ticks in `relay/random/seed 12`).
const EXPAND_BONUS = 70;
// Falling back toward the nearest crown when the front is out of reach.
const GUARD_SCORE = 300;
// A rival cell the stack provably takes (`send > garrison`): the one order in a
// stalled fog endgame that converts army into ground. Priced above the
// march/merge terms and the rear crown build, below the column advance (1000+)
// so the lead stack keeps its objective.
function strikeScore(cfg, send, defender) {
  if (!(Number(cfg?.strike) > 0)) return 0;
  const margin = Math.max(0, send - defender);
  return cfg.strike + Math.min(cfg.strikeCap, margin * cfg.strikeGain);
}
// A crown pays +1 army per tick, so a stack that keeps walking to a preselected
// build site builds nothing: `relay/random/seed 12` finished 1000 ticks with
// 2479 army and two crowns. Building where the stack already stands is worth
// more than the march term but less than a strike.
const INVEST_SCORE = 700;

function columnAdvance(send, remaining) {
  return COLUMN_SCORE + Math.min(620, Math.sqrt(Math.max(send, remaining)) * 14);
}

function funnelScore(mass) {
  return FUNNEL_SCORE + Math.min(500, Math.sqrt(Math.max(0, mass)) * 14);
}

// Holding position is worth more than a march (which caps near 230) when the
// column has nothing adjacent to attack: a hoard that wanders is exactly how a
// fog mirror loses its crowns (`relay/random/seed 11` died at tick 256 while
// the 178-unit lead was two cells from home).
function guardScore(send) {
  return GUARD_SCORE + Math.min(140, Math.sqrt(Math.max(0, send)) * 8);
}

// Cheap forward expansion: capturing an undefended cell adds land (income) and
// opens one more ring of vision, which is how the enemy crowns are found.
function expandScore(send, heading) {
  return 60 + Math.min(140, Math.sqrt(Math.max(0, send)) * 8) + EXPAND_BONUS - Math.min(30, heading);
}

// Gather-then-raid state machine. The planner is stateless per tick, so the
// phase has to persist on the board next to the fog layer's own counters.
// `gather`: the lead stack holds and the other stacks feed it, `raid`: the lead
// drives at the objective, `idle`: the doctrine is off or paused.
function freshRaid() {
  return { phase: 'idle', lead: -1, mass: 0, since: -1, entries: 0 };
}

function fogRaidUpdate(b, input, config = fogConfig()) {
  const state = (b.fogRaid ??= freshRaid());
  const lead = Number(input?.lead) >= 0 ? Number(input.lead) : -1;
  const leadMass = lead >= 0 ? Math.max(0, Number(input.leadMass) || 0) : 0;
  const mobile = Math.max(0, Number(input.mobileArmy) || 0);
  const turn = Number(input?.turn) || 0;
  const off = { phase: 'idle', lead: -1, mass: state.mass, gather: false, resting: false };
  if (!config.raid || lead < 0) {
    state.phase = 'idle';
    return off;
  }
  if ((Number(input.danger) || 0) > 0) {
    state.phase = 'idle';
    return { ...off, resting: true };
  }
  const target = Math.max(config.raidMass, Math.ceil(mobile * config.raidRatio));
  if (state.phase !== 'raid') {
    if (leadMass < target) {
      state.phase = 'gather';
      state.lead = lead;
      return { phase: 'gather', lead, mass: state.mass, gather: true, resting: false };
    }
    state.phase = 'raid';
    state.lead = lead;
    state.mass = leadMass;
    state.since = turn;
    state.entries += 1;
  } else if (leadMass < Math.max(12, Math.ceil(state.mass * config.raidAbort))) {
    state.phase = 'gather';
    state.lead = lead;
    return { phase: 'gather', lead, mass: state.mass, gather: true, resting: false };
  }
  return { phase: 'raid', lead, mass: state.mass, gather: false, resting: false };
}

// Ahead check shared by the counter gate and the crown reserve (see
// `DEFAULT_AHEADDEF`). The leaderboard army of the strongest rival is exact, so
// this reads nothing through the fog. `false` when the rival army is unknown.
function fogAhead(input, ratio) {
  const army = Number(input?.army) || 0;
  const enemy = Number(input?.enemyArmy) || 0;
  if (!(enemy > 0)) return false;
  return army >= enemy * ratio;
}

// Counter-raid gate (see `DEFAULT_COUNTER_TURN`). Returns `null` unless a
// visible rival stack of `counterHeavy` is within `counterDeep` steps of one of
// our crowns, we still hold `counterHomes` crowns and our heaviest stack is
// worth marching. Only visible stacks and exact distances are read, so nothing
// here can see through the fog.
function fogCounterUpdate(b, input, config = fogConfig()) {
  const { turn, enemies, units, teams, myTeam, homes, homeDist, fog } = input;
  if (!config.counter) return null;
  if (turn < config.counterTurn) return null;
  if (homes.length < config.counterHomes) return null;
  let lead = -1,
    mass = 0;
  for (let i = 0; i < units.length; i++) {
    if (teams[i] !== myTeam || b.isolated[i] || units[i] <= mass) continue;
    lead = i;
    mass = units[i];
  }
  if (lead < 0 || mass < config.counterMass) return null;
  let from = -1,
    army = 0;
  for (const i of enemies) {
    if (fog[i] || units[i] < config.counterHeavy) continue;
    const distance = homeDist[i];
    if (!(distance >= 0) || distance > config.counterDeep) continue;
    if (units[i] > army) {
      from = i;
      army = units[i];
    }
  }
  if (from < 0) return null;
  // The raider's own rear: the neighbouring cell on the far side from our
  // crowns. It is one step away from the visible stack, i.e. reachable in the
  // few ticks the traces allow, and it is where the raider's supply line runs.
  let rear = -1,
    rearDepth = homeDist[from];
  for (const j of b.neighbors[from]) {
    if (b.grid_type[j] === 201 || teams[j] === myTeam) continue;
    if (homeDist[j] <= rearDepth) continue;
    rear = j;
    rearDepth = homeDist[j];
  }
  if (process.env.BOT3_MEDIT_FOGRAID_TRACE)
    console.error(
      `[fograid] t${turn} army=${input.army} enemy=${input.enemyArmy} homes=${homes.length} ` +
        `raider=${from}@${homeDist[from]}(${army}) lead=${lead}(${mass}) rear=${rear}`,
    );
  // Ahead-defence (see `DEFAULT_AHEADDEF`): while materially ahead late, a
  // crown for a rear supply cell is a losing trade, so the tick goes back to
  // the stock defence path. The hybrid only keeps the trade when the rival's
  // rear cell is cheap enough to take outright.
  if (
    config.aheadDef &&
    turn >= config.aheadTurn &&
    fogAhead(input, config.aheadRatio) &&
    !(config.aheadRear > 0 && rear >= 0 && units[rear] <= config.aheadRear)
  ) {
    if (process.env.BOT3_MEDIT_FOG_AHEADDEF_TRACE)
      console.error(
        `[aheaddef] t${turn} army=${input.army} enemy=${input.enemyArmy} homes=${homes.length} ` +
          `raider=${from}@${homeDist[from]} rear=${rear}(${rear >= 0 ? units[rear] : -1})`,
      );
    return null;
  }
  return { lead, mass, from, army, rear };
}

// Mobile crown reserve (see `DEFAULT_CROWNRESERVE`). Returns the heaviest
// *visible* rival stack sitting within `crownReserveNear` steps of one of our
// crowns while we are materially ahead late, otherwise `null`. The planner uses
// it to keep the counter column at home (mode 1) or to re-aim it at the nearest
// crown (mode 2) instead of running at the raider's rear.
function fogCrownReserve(input, config = fogConfig()) {
  if (!(config.crownReserve > 0)) return null;
  const { turn, enemies, units, homes, homeDist, fog } = input;
  if (turn < config.crownReserveTurn) return null;
  if (!homes?.length) return null;
  if (!fogAhead(input, config.crownReserveRatio)) return null;
  let from = -1,
    mass = 0;
  for (const i of enemies) {
    if (fog[i] || !(units[i] >= config.crownReserveHeavy)) continue;
    const near = homeDist[i];
    if (!(near >= 0) || near > config.crownReserveNear) continue;
    if (units[i] > mass) {
      from = i;
      mass = units[i];
    }
  }
  if (from < 0) return null;
  return { from, mass, near: homeDist[from], mode: config.crownReserve };
}

// Engine-exact `computePush` for one of our own attacks (src/game-engine.ts,
// `computePush`). `units` is the planner's growth-projected army array, i.e.
// exactly the numbers the engine holds when the order executes, and every
// orthogonal neighbour of an owned, non-isolated cell is visible in fog (an
// owned cell reveals its 3x3, a crown/city 5x5), so this reads no hidden cell.
function fogPushMode(ctx, from, to, mode) {
  const { tile, units, teams, neighbors, myTeam } = ctx;
  const total = units[from];
  const cap = Math.max(0, total - 1);
  if (mode === 2) return cap;
  let defense = 0;
  for (const k of neighbors[from]) {
    if (k === to || tile[k] === 201) continue;
    // The engine skips a *teammate's* cell only (`neighborOwner > 0 && team
    // equal`); a neutral cell still contributes `army - 1 = -1`, which is why
    // the stock push is sometimes larger than `total - 1`.
    if (teams[k] > 0 && teams[k] === myTeam) continue;
    defense += units[k] - 1;
  }
  const theoretical = Math.max(0, total - defense - 1);
  return Math.min(mode === 1 ? Math.floor(theoretical / 2) : theoretical, cap);
}

// Worst single visible reply to our resolved attack. The rival has one order
// per tick, so the reply is one attack: a mode-2 push out of a visible, non
// isolated hostile cell into one of our cells that it out-guns. Losing a cell
// costs us the garrison *and* the land, which is the whole difference between
// the modes when the capture itself succeeds.
function fogModeReply(ctx, from, to, capture, armyFrom, armyTo) {
  const { enemies, neighbors, teams, units, isolated, myTeam, land } = ctx;
  let worst = 0;
  for (const k of enemies) {
    // A taken cell is ours on this tick, so it cannot answer back.
    if (capture && k === to) continue;
    const push = units[k] - 1;
    if (push < 1) continue;
    for (const m of neighbors[k]) {
      if (!teams[m] || teams[m] !== myTeam) continue;
      let garrison;
      if (m === from) garrison = armyFrom;
      else if (m === to) {
        if (!capture) continue;
        garrison = armyTo;
      } else if (isolated[m]) continue;
      else garrison = units[m];
      if (push > garrison && garrison + land > worst) worst = garrison + land;
    }
  }
  return worst;
}

// Exact one-tick value of attacking `to` from `from` in `mode`: our army after
// the engine's attack plus the land taken, minus the rival's best visible
// counter. `null` when the engine discards the order (push <= 0).
function fogModeOutcome(ctx, from, to, mode) {
  const push = fogPushMode(ctx, from, to, mode);
  if (!(push > 0)) return null;
  const capture = push > ctx.units[to];
  const armyFrom = ctx.units[from] - push;
  const armyTo = capture ? push - ctx.units[to] : ctx.units[to] - push;
  const army = ctx.units[from] - (capture ? ctx.units[to] : push);
  const loss = ctx.reply ? fogModeReply(ctx, from, to, capture, armyFrom, armyTo) : 0;
  return {
    mode,
    push,
    capture,
    army,
    loss,
    value: army + (capture ? ctx.land : 0) - loss,
  };
}

// Attack-mode selector (see `DEFAULT_MODE`). Returns `{ mode, push, ... }` when
// a lower mode beats the planner's current push by `modeMargin`, otherwise
// `null` so the caller keeps its stock decision. Pure: reads only visible cells
// and the planner's own army array.
function fogModePick(ctx) {
  const config = ctx.config;
  if (!(config?.mode > 0)) return null;
  const { turn, from, to, current } = ctx;
  if (turn < config.modeTurn || turn > config.modeUntil) return null;
  const outcomes = [2, 1, 0]
    .map((mode) => fogModeOutcome(ctx, from, to, mode))
    .filter((outcome) => outcome && (config.modeKeep ? outcome.capture : outcome.push > 0));
  if (outcomes.length < 2) return null;
  const base =
    outcomes.find((outcome) => outcome.mode === current) ??
    outcomes.reduce((best, outcome) => (outcome.mode > best.mode ? outcome : best), outcomes[0]);
  if (config.mode >= 2) {
    // Simpler gates. Mode 2 arms on the exposure the planner already computes
    // (`exposure >= push * R`, the largest single hostile push next to the
    // source); mode 3 arms on two or more hostile neighbours. Both still need
    // the reduced push to take the target, so they can only preserve army, not
    // give up the cell.
    const zero = outcomes.find((outcome) => outcome.mode === 0);
    if (!zero || zero.push >= base.push) return null;
    if (config.mode === 2 && !(Number(ctx.exposure) >= zero.push * config.modeR)) return null;
    if (config.mode === 3) {
      const external = ctx.neighbors[from].filter(
        (k) => k !== to && ctx.teams[k] && ctx.teams[k] !== ctx.myTeam,
      ).length;
      if (external < 2) return null;
    }
    return zero;
  }
  let best = base;
  for (const outcome of outcomes)
    // Ties keep the higher push: the extra units in the taken cell are what
    // makes the capture stick when the rival does not answer at all.
    if (outcome.value > best.value || (outcome.value === best.value && outcome.mode > best.mode))
      best = outcome;
  if (best.mode === base.mode) return null;
  if (best.value - base.value < config.modeMargin) return null;
  return best;
}

// Defence-preserving merge (see `DEFAULT_GUARDMERGE`). The planner's own-cell
// merge band (560-740) outranks every frontier capture, and a merge out of a
// border cell leaves it with fewer units than the visible rival next door can
// push in one tick, so the merge gifts the cell back in the tick the army walks
// away. Returns the score penalty (0 when the rule does not apply).
function fogGuardMerge(config, ctx) {
  if (!config?.guardMerge) return 0;
  if (ctx.turn < config.guardMergeTurn) return 0;
  if (!ctx.own || ctx.isolated) return 0;
  if (!(Number(ctx.exposure) > 0)) return 0;
  if (!(Number(ctx.keep) < ctx.exposure * config.guardMergeFactor)) return 0;
  // A redeployment into the front is the guard moving, not the guard leaving.
  if (config.guardMergeFront && ctx.enemyTarget <= ctx.enemySource) return 0;
  return config.guardMergePenalty + Math.min(config.guardMergePenalty, ctx.exposure * config.guardMergeScale);
}

// The same gift on a neutral capture, which leaves the source at one unit
// (`BOT3_MEDIT_FOG_GUARDMERGE_CAPTURE`). Off by default.
function fogGuardCapture(config, ctx) {
  if (!config?.guardMergeCapture) return 0;
  if (ctx.turn < config.guardMergeTurn) return 0;
  if (ctx.own || ctx.hostile) return 0;
  if (!(Number(ctx.exposure) > 0)) return 0;
  if (!(Number(ctx.keep) < ctx.exposure)) return 0;
  return config.guardMergeCapturePenalty;
}

// Target-side guard (see `DEFAULT_TARGETGUARD`). `hold` is the army the push
// leaves in the captured cell (`send - defender`) and `exposure` the largest
// visible hostile push next to that cell. When the rival can take the cell back
// on its own next tick, the capture is a push into a meat grinder, so it is
// demoted. Only captures are priced: a merge into our own rear is not exposed
// this way.
function fogTargetGuard(config, ctx) {
  if (!config?.targetGuard) return 0;
  if (ctx.turn < config.targetGuardTurn) return 0;
  if (ctx.own) return 0;
  if (ctx.strike && !config.targetGuardStrike) return 0;
  if (!(Number(ctx.hold) > 0)) return 0;
  if (!(Number(ctx.exposure) > 0)) return 0;
  if (!(Number(ctx.hold) < Number(ctx.exposure) * config.targetGuardFactor)) return 0;
  return config.targetGuardPenalty;
}

module.exports = {
  fogConfig,
  fogBoard,
  fogUpdate,
  fogCounterUpdate,
  fogCrownReserve,
  fogPushMode,
  fogModeOutcome,
  fogModePick,
  fogGuardMerge,
  fogGuardCapture,
  fogTargetGuard,
  fogRequired,
  fogPaintCap,
  fogBeliefTargets,
  fogRaidUpdate,
  freshFog,
  freshRaid,
  columnAdvance,
  funnelScore,
  expandScore,
  guardScore,
  strikeScore,
  INVEST_SCORE,
  DEFAULT_MAX_BOARD,
  DEFAULT_START_TURN,
  DEFAULT_HOMES,
  DEFAULT_ECON_TURN,
  DEFAULT_ECON_CROWNS,
  DEFAULT_ECON_LAND,
  DEFAULT_INVEST,
  DEFAULT_ECON_PEAK,
  DEFAULT_GUESS,
  DEFAULT_FLOOR,
  DEFAULT_AIM_LEAD,
  DEFAULT_SWAMP_LEAD,
  DEFAULT_SCOUT_RATIO,
  DEFAULT_SCOUT_COUNT,
  DEFAULT_SCOUT_SPREAD,
  COLUMN_SCORE,
  FUNNEL_SCORE,
  GUARD_SCORE,
  EXPAND_BONUS,
  RAID_SCORE,
  DEFAULT_PAINT,
  DEFAULT_PAINT_FROM,
  DEFAULT_PAINT_LEAD,
  DEFAULT_PAINT_UNTIL,
  DEFAULT_PAINT_SWAMP,
  DEFAULT_PAINT_ARMY,
  DEFAULT_PAINT3,
  DEFAULT_PAINT3_SWAMP,
  DEFAULT_PAINT3_UNTIL,
  DEFAULT_RAID_MASS,
  DEFAULT_RAID_RATIO,
  DEFAULT_RAID_ABORT,
  DEFAULT_STRIKE,
  DEFAULT_STRIKE_TURN,
  DEFAULT_STRIKE_CAP,
  DEFAULT_STRIKE_GAIN,
  DEFAULT_STRIKE_LEAD,
  DEFAULT_STRIKE_LEAD_TURN,
  DEFAULT_COUNTER_TURN,
  DEFAULT_COUNTER_HEAVY,
  DEFAULT_COUNTER_DEEP,
  DEFAULT_COUNTER_MASS,
  DEFAULT_COUNTER_HOMES,
  DEFAULT_COUNTER_SCORE,
  DEFAULT_COUNTER_FEED,
  DEFAULT_MODE,
  DEFAULT_MODE_TURN,
  DEFAULT_AHEADDEF,
  DEFAULT_AHEADDEF_TURN,
  DEFAULT_AHEADDEF_RATIO,
  DEFAULT_AHEADDEF_REAR,
  DEFAULT_CROWNRESERVE,
  DEFAULT_CROWNRESERVE_NEAR,
  DEFAULT_CROWNRESERVE_TURN,
  DEFAULT_CROWNRESERVE_RATIO,
  DEFAULT_CROWNRESERVE_HEAVY,
  DEFAULT_LATECEIL,
  DEFAULT_LATECEIL_TURN,
  DEFAULT_LATECEIL_RATIO,
  DEFAULT_MODE_UNTIL,
  DEFAULT_MODE_MARGIN,
  DEFAULT_MODE_LAND,
  DEFAULT_MODE_REPLY,
  DEFAULT_MODE_KEEP,
  DEFAULT_MODE_R,
  DEFAULT_CLEARCOMBAT,
  DEFAULT_GUARDMERGE,
  DEFAULT_GUARDMERGE_PENALTY,
  DEFAULT_GUARDMERGE_TURN,
  DEFAULT_GUARDMERGE_SCALE,
  DEFAULT_GUARDMERGE_FACTOR,
  DEFAULT_GUARDMERGE_FRONT,
  DEFAULT_GUARDMERGE_CAPTURE,
  DEFAULT_GUARDMERGE_CAPTURE_PENALTY,
  DEFAULT_TARGETGUARD,
  DEFAULT_TARGETGUARD_PENALTY,
  DEFAULT_TARGETGUARD_FACTOR,
  DEFAULT_TARGETGUARD_TURN,
  DEFAULT_TARGETGUARD_STRIKE,
};
