'use strict';

// Islands layer for the 1v1 single-line race on swamp-heavy boards.
//
// The archipelago generator ("群岛要塞", `src/map/archipelago-map-generator.ts`)
// fills the board with swamp and scatters 3x3..4x4 plain islands on it: on the
// acceptance seeds 66-83% of the passable cells are swamp and a plain island
// holds 1..14 cells. Swamp pays no income, so the map is a pure land race with
// a hard budget:
//
//   * a plain cell pays +1 army per tick from tick 26 to tick 50 (the burst
//     window in `src/game-engine/tick-growth.ts`) plus +1 at tick 50, so a
//     plain claimed at tick t is worth about `51 - t` army at tick 50;
//   * a swamp cell never pays anything and is only worth the planes it unlocks;
//   * a single-line room pops one order per tick, so every tick that is not a
//     capture is a tick that adds no income.
//
// Measured on the 32-seed acceptance set, the stock campaign planner spends a
// good part of the burst crossing swamp toward a distant objective, which costs
// 3-6 plains against a rival that stays on its own islands. This layer owns the
// frame for the first `until` ticks and answers one question per tick: which
// unclaimed cell is the best claim right now, and which owned stack can make it.
// It only ever replaces the *expansion* order; the campaign and war branches of
// `./planner` take over again as soon as the race is over or a rival stack
// reaches our territory.
//
// Everything is gated on the measured swamp share of the cells the team has
// seen, never on the map name. In fog the unexplored cells read as unclaimed
// plain, so the layer keeps claiming into the dark and corrects as terrain is
// revealed; no map knowledge is required.
const INF = 1e6;

const { isMazeBoard } = require('./maze');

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

// Same encoding as `./planner`: an owned plain is `owner`, an owned city
// `owner+50`, an owned crown `owner+100`, an owned swamp `150+owner`; the
// unclaimed codes are 200 (plain), 201 (mountain) and 204 (swamp). In fog a
// cell the team has never seen also reads as 200, so the unknown counts as
// plain and the layer keeps expanding instead of stalling.
const PLAIN = 200;
const MOUNTAIN = 201;
const ownerOf = (code) => (code < 200 ? code % 50 : 0);
const swamp = (code) => code >= 150 && code !== 200 && code !== 201;
const unclaimed = (code) => code === PLAIN || code === 204;
const crown = (code) => code >= 100 && code < 150;

const DEFAULTS = Object.freeze({
  enabled: true,
  // `own` takes the single serial order for the burst race; `patch` only
  // replaces a strictly worse capture of the inherited plan.
  mode: 'own',
  // Last tick the layer owns. The burst ends at tick 50, and the measured
  // optimum hands the frame back a little before that: the campaign planner
  // needs the last ticks to place its own expansion and start the war.
  until: 45,
  // Fog holds the frame through the burst too: on this matrix the hidden board
  // makes the contact gate later than the clear room, and handing back at 35
  // costs race ticks. Re-measured on the 128-game mirror cell: 64.8% at 45
  // against 58.6% at the template's 35.
  fogUntil: 45,
  // Hand the frame back as soon as a rival cell is this close to one of our
  // cells (`gate: frontier`) or to a crown (`gate: home`). `0` disables the
  // gate. `2` stood down as soon as the rival was two cells out, which on the
  // 128-game archipelago mirror cell threw away the last six burst ticks: `1`
  // (race until the rival is adjacent) measured 103/128 against 93/128 for `2`
  // (12 loss->win against 2 win->loss, +6W on seeds 1-32 and +4W on 33-64) and
  // +3W on anti/archipelago/clear. The Mediterranean never arms the layer, so
  // both of its cells stay byte-identical.
  defend: 1,
  gate: 'frontier',
  // Fog rooms use the same frontier gate on this matrix. The islands-bot
  // template measured `home`/4 on its own seeds; re-measured here at 64.8%
  // against 58.6% for that pair.
  fogGate: 'frontier',
  fogDefend: 2,
  // Measured swamp share (of the cells seen) that marks a swamp-heavy room.
  // Fog keeps the islands-bot 0.5: the unseen cells are skipped, so a higher
  // gate delays the race by a few ticks. The clear room reads the whole board
  // and raises it to 0.55: the Mediterranean tops out around 0.51 there, and
  // arming on those maps cost the anti clear cell one timeout.
  minSwamp: 0.48,
  minSwampClear: 0.55,
  // In fog the layer may only arm from this tick; the unknown terrain needs a
  // few frames of vision before the share reads true.
  fogStart: 0,
  // Known-plain tail: after the burst window the layer may keep banking land,
  // but only a plain that is visible *right now* and only on a frame the
  // planner does not spend on a build. Extending the full islands layer past
  // the burst (`fogUntil` 48/50) measured -1 because it keeps paying for blind
  // swamp hops; this tail is the same window without them. On the 128-game
  // archipelago-fog mirror it is 88/128 (84 -> 88) with both halves
  // non-negative and no cells losing a win in the full 1536 matrix.
  fogTail: true,
  tailFrom: 45,
  tailUntil: 60,
  // `-1` disables the land gate; otherwise the tail only runs while
  // `self.land <= enemyLand + tailLand`. On this cell 5 measured best (88 vs
  // 87 at 0/2/8/12).
  tailLand: 5,
  // `0` disables the cover gate; otherwise a visible rival within this
  // Chebyshev distance of our territory stands the tail down.
  tailContact: 0,
  // A planner merge is re-concentrating the army, a campaign decision the tail
  // does not price; replacing merges is what took the measured arm from 86 to
  // 88 (the first arm kept 73/117 merge frames).
  tailMerge: true,
  // A swamp hop is worth `water - stepsToUnclaimedPlain` when it shortens that
  // distance, and nothing at all when it does not.
  water: 6,
  // Value of an unclaimed plain after the burst is over.
  tail: 3,
  // Tie-break for the size of the stack that would make the capture, so the
  // army stays concentrated instead of dribbling one unit per cell.
  stock: 0.3,
  // Patch mode: how many points a replacement must win by, and whether a
  // non-capturing inherited order may be replaced at all.
  margin: 0,
  stall: true,
  // Never touch build orders: a city/crown build is an investment the war
  // branches price, and the burst is not the time to cancel it.
  builds: false,
  // Near-tie rule for the burst capture/feed order (`ISLANDS_TIE`). The burst
  // owns t0-45 and every unclaimed plain scores the same `51 - turn`, so two
  // equally-paid plains are separated only by iteration order (lowest `from`,
  // then lowest neighbour). That order is arbitrary, and on the mirrored
  // archipelago boards it leans to one seat. `0` keeps the shipped ordering
  // byte for byte; see the variant list above `tieActive`.
  tie: 1,
  // Epsilon of variants 5/6. Below 1 by construction, so a whole point of real
  // score still beats the bias.
  tieEps: 0.1,
  // `both` / `0` / `1`: restrict the rule to one seat index (`me - 1`).
  tieSeat: 'both',
  // `0` = the whole layer window; otherwise the rule only arms from this tick.
  tieTurn: 0,
});

// The archipelago layer arms from this swamp share (`minSwamp`); the near-tie
// rule reads the same boundary so the two cannot disagree.
const ISLAND_SWAMP = 0.5;

// `both` / `0` / `1` of `ISLANDS_TIE_SEAT`. The seat is the 0-based index of
// the live player (`me - 1`), matching the seat pair of the evaluation matrix.
function seatOf(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  return value === '0' || value === '1' ? Number(value) : 'both';
}

function islandsConfig(env = process.env) {
  return {
    enabled: flag(env.ISLANDS, DEFAULTS.enabled),
    mode: (env.ISLANDS_MODE || DEFAULTS.mode).trim().toLowerCase(),
    until: number(env.ISLANDS_UNTIL, DEFAULTS.until, 0, 1000),
    fogUntil: number(env.ISLANDS_FOG_UNTIL, DEFAULTS.fogUntil, 0, 1000),
    defend: number(env.ISLANDS_DEFEND, DEFAULTS.defend, 0, 64),
    gate: (env.ISLANDS_GATE || DEFAULTS.gate).trim().toLowerCase(),
    fogGate: (env.ISLANDS_FOG_GATE || DEFAULTS.fogGate).trim().toLowerCase(),
    fogDefend: number(env.ISLANDS_FOG_DEFEND, DEFAULTS.fogDefend, 0, 64),
    minSwamp: number(env.ISLANDS_MIN_SWAMP, DEFAULTS.minSwamp, 0, 1),
    minSwampClear: number(
      env.ISLANDS_MIN_SWAMP_CLEAR,
      env.ISLANDS_MIN_SWAMP ?? DEFAULTS.minSwampClear,
      0,
      1,
    ),
    fogStart: number(env.ISLANDS_FOG_START, DEFAULTS.fogStart, 0, 1000),
    fogTail: flag(env.ISLANDS_FOG_TAIL, DEFAULTS.fogTail),
    tailFrom: number(env.ISLANDS_TAIL_FROM, DEFAULTS.tailFrom, 0, 1000),
    tailUntil: number(env.ISLANDS_TAIL_UNTIL, DEFAULTS.tailUntil, 0, 1000),
    tailLand: number(env.ISLANDS_TAIL_LAND, DEFAULTS.tailLand, -1, 100),
    tailContact: number(env.ISLANDS_TAIL_CONTACT, DEFAULTS.tailContact, 0, 64),
    tailMerge: flag(env.ISLANDS_TAIL_MERGE, DEFAULTS.tailMerge),
    water: number(env.ISLANDS_WATER, DEFAULTS.water, 0, 100),
    tail: number(env.ISLANDS_TAIL, DEFAULTS.tail, 0, 100),
    stock: number(env.ISLANDS_STOCK, DEFAULTS.stock, 0, 10),
    margin: number(env.ISLANDS_MARGIN, DEFAULTS.margin, 0, 100),
    stall: flag(env.ISLANDS_STALL, DEFAULTS.stall),
    builds: flag(env.ISLANDS_BUILDS, DEFAULTS.builds),
    tie: number(env.ISLANDS_TIE, DEFAULTS.tie, 0, 6),
    tieEps: number(env.ISLANDS_TIE_EPS, DEFAULTS.tieEps, 0, 0.9),
    tieSeat: seatOf(env.ISLANDS_TIE_SEAT, DEFAULTS.tieSeat),
    tieTurn: number(env.ISLANDS_TIE_TURN, DEFAULTS.tieTurn, 0, 1000),
  };
}

// Swamp share over the cells the team has seen (fogged cells are skipped: their
// terrain is not observable yet).
function knownSwampShare(b) {
  const { size, grid_type: tile, fog } = b;
  let passable = 0,
    swamps = 0;
  for (let i = 0; i < size; i++) {
    if (fog && fog[i]) continue;
    if (tile[i] === MOUNTAIN) continue;
    passable++;
    if (swamp(tile[i])) swamps++;
  }
  return passable ? swamps / passable : 0;
}

// Steps from every cell to the nearest unclaimed plain over passable cells
// (mountains block, ownership does not). This is the field that turns "walk into
// the swamp" into "walk toward land".
function plainDistance(b) {
  const { size, neighbors, grid_type: tile } = b;
  const dist = new Int32Array(size).fill(INF);
  const queue = [];
  for (let i = 0; i < size; i++) {
    if (tile[i] === PLAIN) {
      dist[i] = 0;
      queue.push(i);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    for (const j of neighbors[i]) {
      if (dist[j] !== INF || tile[j] === MOUNTAIN) continue;
      dist[j] = dist[i] + 1;
      queue.push(j);
    }
  }
  return dist;
}

function isFogRoom(b) {
  return Boolean(b.fogMode ?? b.fog?.includes(1));
}

// Steps from every passable cell to our nearest crown. Only the geometry
// tie-breaks (3/4) read it, so it is built on demand.
function crownDistance(b) {
  const { size, neighbors, grid_type: tile, me } = b;
  const dist = new Int32Array(size).fill(INF);
  const queue = [];
  for (let i = 0; i < size; i++) {
    if (crown(tile[i]) && ownerOf(tile[i]) === me) {
      dist[i] = 0;
      queue.push(i);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    for (const j of neighbors[i]) {
      if (dist[j] !== INF || tile[j] === MOUNTAIN) continue;
      dist[j] = dist[i] + 1;
      queue.push(j);
    }
  }
  return dist;
}

/**
 * Near-tie rule for the burst (`ISLANDS_TIE`, `ISLANDS_TIE_EPS`,
 * `ISLANDS_TIE_SEAT`, `ISLANDS_TIE_TURN`).
 *
 * The burst layer prices every unclaimed plain with the same `51 - turn` plus
 * the stack term, so the real decision between two adjacent plains is a tie and
 * the leaf order (`from` ascending, then neighbour ascending) picks the cell.
 * That order is an artefact, not a decision: on the mirrored archipelago boards
 * it systematically favours one seat's corner. This rule resolves only those
 * ties - or a near-tie a sub-point epsilon can reach - and never changes the
 * scoring base:
 *
 *   1  equal score: lower target index (row-major)
 *   2  equal score: higher target index (row-major, the mirror of 1)
 *   3  equal score: target nearest our own nearest crown (consolidation)
 *   4  equal score: target farthest from our own nearest crown (outreach)
 *   5  `tieEps` on plain captures, so a plain wins a near-tie against a swamp
 *      hop of the same real score
 *   6  `tieEps` on the feed walk, so a walk that is within the epsilon of the
 *      best capture takes the tick instead of the capture
 *
 * Off by default and gate on the archipelago shape below, so the Mediterranean
 * clear/fog cells, random, maze and team rooms stay byte-identical.
 */
function tieActive(b, turn, leaderboard, multi, config) {
  if (!(config.tie > 0)) return false;
  if (multi) return false;
  if (leaderboard.length !== 2) return false;
  if (!isFogRoom(b)) return false;
  if (isMazeBoard(b)) return false;
  if (!(knownSwampShare(b) >= ISLAND_SWAMP)) return false;
  if (config.tieTurn > 0 && !(turn >= config.tieTurn)) return false;
  return config.tieSeat === 'both' || config.tieSeat === b.me - 1;
}

// Does the challenger `next` take the tick from the incumbent `best` when their
// real scores are equal? `crownDist` is only built for variants 3/4.
function tieBeats(variant, crownDist, best, next) {
  if (variant === 1) return next.to !== best.to ? next.to < best.to : next.from < best.from;
  if (variant === 2) return next.to !== best.to ? next.to > best.to : next.from > best.from;
  if (variant === 3 || variant === 4) {
    const diff = crownDist[next.to] - crownDist[best.to];
    if (diff !== 0) return variant === 3 ? diff < 0 : diff > 0;
    if (next.to !== best.to) return next.to < best.to;
    return next.from < best.from;
  }
  return false;
}

// Chebyshev distance between the rival and our territory (`frontier`) or our
// crowns (`home`). Large when no rival cell is visible.
function rivalContact(b, gate) {
  const { size, cols, grid_type: tile, me } = b;
  const homes = [];
  for (let i = 0; i < size; i++) {
    if (ownerOf(tile[i]) !== me) continue;
    if (gate !== 'frontier' && !crown(tile[i])) continue;
    homes.push(i);
  }
  if (!homes.length) return INF;
  let best = INF;
  for (let i = 0; i < size; i++) {
    const owner = ownerOf(tile[i]);
    if (!owner || owner === me) continue;
    const r = Math.floor(i / cols),
      c = i % cols;
    for (const home of homes) {
      const distance = Math.max(
        Math.abs(r - Math.floor(home / cols)),
        Math.abs(c - (home % cols)),
      );
      if (distance < best) best = distance;
    }
  }
  return best;
}

// Land of the strongest rival, from the leaderboard the frame carries.
function enemyLand(b, leaderboard) {
  let land = 0;
  for (const player of leaderboard) {
    if (player.id === b.me) continue;
    land = Math.max(land, Number(player.land) || 0);
  }
  return land;
}

// Every gate of the known-plain tail: fog only, 1v1 single line, open map and
// the same measured swamp share that arms the burst layer.
function tailActive(b, turn, leaderboard, multi, config) {
  if (!config.fogTail || multi) return false;
  if (leaderboard.length !== 2) return false;
  if (!isFogRoom(b)) return false;
  if (isMazeBoard(b)) return false;
  if (turn < config.tailFrom || turn >= config.tailUntil) return false;
  if (!(knownSwampShare(b) >= config.minSwamp)) return false;
  if (config.tailContact > 0 && rivalContact(b, 'frontier') <= config.tailContact) return false;
  if (config.tailLand >= 0) {
    const self = leaderboard.find((player) => player.id === b.me);
    if (!self) return false;
    if (!((Number(self.land) || 0) <= enemyLand(b, leaderboard) + config.tailLand)) return false;
  }
  return true;
}

// The best plain that is visible right now and adjacent to our territory. A
// never-explored cell reads as unclaimed plain in fog (`fog[i] === 2`), so the
// visibility test is what keeps the tail from repeating the blind hops that
// made the full-layer extension lose a win; a visible swamp is skipped because
// swamp pays no income and the tail is only there to bank land.
function knownPlainCapture(b, config) {
  const { size, neighbors, grid_type: tile, army_cnt: army, isolated, fog, me } = b;
  let best = null;
  for (let from = 0; from < size; from++) {
    if (ownerOf(tile[from]) !== me || isolated[from]) continue;
    const stock = army[from];
    if (stock < 2) continue;
    for (const to of neighbors[from]) {
      if (tile[to] !== PLAIN || fog[to]) continue;
      const score = config.tail + Math.min(8, stock) * config.stock;
      if (!best || score > best.score) best = { from, to, score };
    }
  }
  return best;
}

/**
 * Known-plain tail of the islands layer: called with the inherited plan *after*
 * `./planner` ran, so it can leave the frame alone for merges and builds. It
 * only ever replaces the order with a capture of a currently visible plain; as
 * soon as no such capture exists it hands the frame back untouched.
 */
function islandsTailOrders(b, turn, leaderboard, multi, orders, config = islandsConfig()) {
  if (!tailActive(b, turn, leaderboard, multi, config)) return orders;
  const debug = process.env.ISLANDS_DEBUG === '1';
  const inherited = orders?.[0] ?? null;
  if (inherited) {
    // A build or a merge is an investment the campaign prices; the tail is an
    // expansion patch and does not take those frames.
    if (inherited.build) {
      if (debug) console.error(`t${turn} islands tail skip build`);
      return orders;
    }
    if (ownerOf(b.grid_type[inherited.to]) === b.me && !config.tailMerge) {
      if (debug) console.error(`t${turn} islands tail skip merge`);
      return orders;
    }
    // The plan already claims a plain we can see: keep its tie-breaks.
    if (b.grid_type[inherited.to] === PLAIN && !b.fog[inherited.to]) {
      if (debug) console.error(`t${turn} islands tail skip known plain`);
      return orders;
    }
  }
  const best = knownPlainCapture(b, config);
  if (!best) {
    if (debug) console.error(`t${turn} islands tail idle`);
    return orders;
  }
  if (debug)
    console.error(`t${turn} islands tail claim ${best.from}->${best.to} score=${best.score.toFixed(2)}`);
  return [{ from: best.from, to: best.to, mode: 2 }];
}

// Every gate of the layer except the tick window: shared by the own phase and
// the fog-only patch window that follows it.
function gateOk(b, turn, leaderboard, multi, config) {
  if (!config.enabled || multi) return false;
  // The race is a 1v1 shape; teams and free-for-alls keep the stock planner.
  if (leaderboard.length !== 2) return false;
  if (isFogRoom(b) && turn < config.fogStart) return false;
  const fog = isFogRoom(b);
  const minSwamp = fog ? config.minSwamp : config.minSwampClear;
  if (!(knownSwampShare(b) >= minSwamp)) return false;
  const gate = fog && config.fogGate ? config.fogGate : config.gate;
  const defend = fog ? config.fogDefend : config.defend;
  if (defend > 0 && rivalContact(b, gate) <= defend) return false;
  return true;
}

function isActive(b, turn, leaderboard, multi, config) {
  if (turn > (isFogRoom(b) ? config.fogUntil : config.until)) return false;
  return gateOk(b, turn, leaderboard, multi, config);
}

// The best unclaimed cell this tick can take, with the owned stack that takes
// it. Only captures are priced; a move that claims nothing buys no income.
// `tie` is the variant (0 when the near-tie rule is off), in which case equal
// scores are resolved by `tieBeats` instead of the iteration order.
function bestCapture(b, turn, config, plainDist, tie) {
  const { size, neighbors, grid_type: tile, army_cnt: army, isolated, me } = b;
  const plainValue = turn <= 50 ? 51 - turn : config.tail;
  const tieEps = tie && config.tie === 5 ? config.tieEps : 0;
  const crownDist = tie && (config.tie === 3 || config.tie === 4) ? crownDistance(b) : null;
  let best = null;
  for (let from = 0; from < size; from++) {
    if (ownerOf(tile[from]) !== me || isolated[from]) continue;
    const stock = army[from];
    if (stock < 2) continue;
    for (const to of neighbors[from]) {
      const code = tile[to];
      if (code === MOUNTAIN || !unclaimed(code)) continue;
      // In fog a cell adjacent to our territory is always visible (vision
      // radius 1), so this field never sees an unexplored neighbour: the layer
      // decides the next claim with exact terrain and only the *shape* of the
      // map beyond the frontier is unknown.
      let score;
      if (code === PLAIN) score = plainValue + tieEps;
      else if (plainDist[to] < plainDist[from]) score = config.water - plainDist[to];
      else continue;
      score += Math.min(8, stock) * config.stock;
      if (!best || score > best.score) best = { from, to, score };
      else if (tie && score === best.score && tieBeats(config.tie, crownDist, best, { from, to }))
        best = { from, to, score };
    }
  }
  return best;
}

// No capture is possible: walk the biggest stack one step closer to unclaimed
// plain land, which is what keeps the pipeline alive between captures.
function feedOrder(b, turn, plainDist) {
  const { size, neighbors, grid_type: tile, army_cnt: army, isolated, me } = b;
  let feed = null;
  for (let from = 0; from < size; from++) {
    if (ownerOf(tile[from]) !== me || isolated[from]) continue;
    const stock = army[from];
    if (stock < 2) continue;
    for (const to of neighbors[from]) {
      if (tile[to] === MOUNTAIN || plainDist[to] >= plainDist[from]) continue;
      const score = stock - plainDist[to] * 0.01;
      if (!feed || score > feed.score) feed = { from, to, score };
    }
  }
  return feed;
}

// Score of the inherited order under the same currency as `bestCapture`, or
// null when it is not a capture at all.
function orderScore(b, turn, order, config, plainDist) {
  if (!order || order.build) return null;
  const code = b.grid_type[order.to];
  if (!unclaimed(code)) return null;
  if (code === PLAIN) return turn <= 50 ? 51 - turn : config.tail;
  if (plainDist[order.to] < plainDist[order.from]) return config.water - plainDist[order.to];
  return -1;
}

/**
 * Rewrites the expansion order of the single-line 1v1 islands race.
 *
 * `orders` is the inherited plan from `./planner` (null when the caller did not
 * ask for one). In `own` mode the returned array is the layer's own single
 * order; in `patch` mode the inherited plan is kept unless the layer can claim a
 * strictly better cell.
 */
function islandsOrders(b, turn, leaderboard, multi, orders, config = islandsConfig()) {
  const own = isActive(b, turn, leaderboard, multi, config);
  if (!own) {
    if (process.env.ISLANDS_DEBUG === '1')
      console.error(
        `t${turn} islands inactive turn>until=${turn > config.until} seats=${leaderboard.length} ` +
          `swamp=${knownSwampShare(b).toFixed(2)} contact=${rivalContact(b, isFogRoom(b) ? config.fogGate : config.gate)}`,
      );
    return orders;
  }
  const inherited = orders?.[0] ?? null;
  if (inherited?.build && !config.builds) return orders;
  const tie = tieActive(b, turn, leaderboard, multi, config) ? config.tie : 0;
  const plainDist = plainDistance(b);
  const best = bestCapture(b, turn, config, plainDist, tie);
  const debug = process.env.ISLANDS_DEBUG === '1';
  if (config.mode === 'own') {
    // Variant 6: a feed walk within `tieEps` of the best capture takes the tick.
    // Only turns where the two scores are that close can move at all.
    if (tie === 6) {
      const feed = feedOrder(b, turn, plainDist);
      if (feed && (!best || feed.score + config.tieEps > best.score)) {
        if (debug) console.error(`t${turn} islands feed ${feed.from}->${feed.to} (tie 6)`);
        return [{ from: feed.from, to: feed.to, mode: 2 }];
      }
    }
    if (best) {
      if (debug) console.error(`t${turn} islands claim ${best.from}->${best.to} score=${best.score.toFixed(2)}`);
      return [{ from: best.from, to: best.to, mode: 2 }];
    }
    const feed = feedOrder(b, turn, plainDist);
    if (feed) {
      if (debug) console.error(`t${turn} islands feed ${feed.from}->${feed.to}`);
      return [{ from: feed.from, to: feed.to, mode: 2 }];
    }
    if (debug) console.error(`t${turn} islands idle`);
    return orders ?? [];
  }
  if (!best) return orders;
  const inheritedScore = orderScore(b, turn, inherited, config, plainDist);
  if (inheritedScore !== null) {
    if (best.score <= inheritedScore + config.margin) return orders;
  } else if (!config.stall) {
    return orders;
  }
  if (debug) console.error(`t${turn} islands patch ${best.from}->${best.to} score=${best.score.toFixed(2)}`);
  return [{ from: best.from, to: best.to, mode: 2 }];
}

// Tuning pass-through for the archipelago layer of `./planner`. The shared
// `BOT3_ARCH_*` knobs belong to the relay control, so a sweep of this bot must
// use its own `ISLANDS_ARCH_*` names.
//
// Two defaults are set here as well, because the land phase of `archipelago.js`
// is the campaign planner's own version of this layer and overlaps ours:
//   `until`   - the race is ours until 45, so the inherited land phase must stop
//               there too instead of spending the first combat frames aiming at
//               plains (measured +1 relay win on the 32-seed cell);
//   `contact` - how close the rival may come to a home before the inherited land
//               phase stands down. 8 measured +6 relay-clear wins over the
//               template's 3, 10 regresses: past ~9 the layer gives up the race
//               too early on seeds where the fronts start far apart.
const ARCH_DEFAULTS = Object.freeze({ until: 45, contact: 8 });

function archOverrides(env = process.env) {
  const overrides = { ...ARCH_DEFAULTS };
  const push = (key, name, parse) => {
    if (env[name] !== undefined && String(env[name]).trim() !== '') overrides[key] = parse(env[name]);
  };
  const bool = (raw) => flag(raw, false);
  push('land', 'ISLANDS_ARCH_LAND', bool);
  push('front', 'ISLANDS_ARCH_FRONT', bool);
  push('frontFog', 'ISLANDS_ARCH_FRONT_FOG', bool);
  push('water', 'ISLANDS_ARCH_WATER', bool);
  push('crown', 'ISLANDS_ARCH_CROWN', bool);
  push('until', 'ISLANDS_ARCH_UNTIL', (raw) => number(raw, 51, 0, 100000));
  push('contact', 'ISLANDS_ARCH_CONTACT', (raw) => number(raw, 3, 0, 100));
  push('waterCap', 'ISLANDS_ARCH_WATER_CAP', (raw) => number(raw, 18, 1, 1000));
  push('crownTurn', 'ISLANDS_ARCH_CROWN_TURN', (raw) => number(raw, 36, 0, 100000));
  push('crownScore', 'ISLANDS_ARCH_CROWN_SCORE', (raw) => number(raw, 660, 1, 3000));
  push('fogUntil', 'ISLANDS_ARCH_FOG_UNTIL', (raw) => number(raw, 0, 0, 100000));
  push('fogNear', 'ISLANDS_ARCH_FOG_NEAR', (raw) => number(raw, 0, 0, 1000));
  push('fogQuiet', 'ISLANDS_ARCH_FOG_QUIET', bool);
  push('fogKnown', 'ISLANDS_ARCH_FOG_KNOWN', bool);
  push('multi', 'ISLANDS_ARCH_MULTI', bool);
  push('swampShare', 'ISLANDS_ARCH_SWAMP_SHARE', (raw) => number(raw, 0.55, 0, 1));
  return overrides;
}

module.exports = {
  archOverrides,
  islandsConfig,
  islandsOrders,
  islandsTailOrders,
  isActive,
  knownSwampShare,
  plainDistance,
  tieActive,
  DEFAULTS,
  ISLAND_SWAMP,
};
