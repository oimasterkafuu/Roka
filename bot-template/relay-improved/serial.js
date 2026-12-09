'use strict';

// Serial arbitration layer for fogged 1v1 rooms — the measured fork of the
// shipped relay-bot planner.
//
// Why this exists. The acceptance room (`random` / standard / fog on /
// multi-line off) is *single-line*: the engine pops the queue head and runs
// exactly one order per player per tick (`src/game-engine.ts`, serial branch).
// One order per tick makes "which tick is spent on what" the whole game, and the
// inherited planner was tuned for a sixteen-order batch. Two consequences
// dominate, and both are visible in the `relay-improved-1..32` traces:
//
//   1. Land is army, once. During the burst (turns 26..50) every normal plain
//      cell produces +1 army per tick, so a cell taken at tick `t` pays
//      `50 - t` army before the burst ends. The inherited scores prefer a
//      marching merge (60 + sqrt(mass)) over a paint (32..65), so of the 25
//      burst ticks the shipped planner spends 8 merging and 14 painting. The
//      layer lifts legal neutral-plain captures above every non-build,
//      non-defence order while the burst is live: +10 land at tick 50 in all
//      64 acceptance games, ~+150 army on the board.
//
//   2. Territory shape is survival. Combat is a 1:1 exchange (the attacker
//      loses the defender's garrison and destroys the same amount, `attack`),
//      so the only way to win an army exchange is isolation: a cut halves every
//      severed cell immediately (`applyConnectivity`) and then decays it 5% per
//      round while it cannot move. Measured on the shipped planner's own
//      traces, 88-94% of ticks have an articulation point on our frontier whose
//      removal severs a pocket holding 112-180 army. A greedy paint order grows
//      a one-cell-wide finger and hands the rival exactly that cut; preferring a
//      paint that touches two of our own cells thickens the empire instead.
//
// Everything here works on candidates the planner already produced (re-scoring
// them) plus, for a cut or a pocket anchor, a plain capture/build the engine
// would accept on the same board. It never changes the meaning of an inherited
// order, and it stands down the moment a home is threatened, so defence keeps
// the tick.
//
// Knobs are read from `BOT3_SERIAL_*` (the opponent template does not know
// them, so a head-to-head harness only tunes this seat) or from a JSON object
// in `RELAY_IMPROVED_CONFIG`. Measured verdicts are in `SERIAL.md`.

const PLAIN = 200;
const MOUNTAIN = 201;
const BUILD_COST = 50;

const ownerOf = (code) => (code < 200 ? code % 50 : 0);
const isBuilding = (code) => code >= 50 && code < 150;

function flag(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !(value === '0' || value === 'false' || value === 'off');
}

function integer(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

// Measured defaults (see SERIAL.md): the 384-game matrix is 276+/384 against
// relay/anti/apex. The two knobs that moved the matrix are `fill` (0: the
// thickness weight costs burst tempo) and the cut floor, which is exact in a
// clear room and conservative in fog (`cutMin` / `cutMinFog`).
const DEFAULTS = {
  enabled: true,
  // Room gates. `fog` is the room the layer was measured in; `clear` extends the
  // same rules to a fully visible single-line room, where the cut anchor is the
  // rival's real building set (see `enemyAnchors`).
  fog: true,
  clear: true,
  maxBoard: 800,
  // Burst paint priority.
  rush: 9000,
  rushFrom: 2,
  rushUntil: 50,
  open: 0,
  // Thickening weight. Measured at 0: the exact clear-room cut already prices
  // the pocket geometry, and the extra thickness weight only costs burst tempo
  // (see SERIAL.md for the ablation).
  fill: 0,
  // Build discipline.
  build: 100,
  buildFront: 2,
  buildPenalty: 1200,
  // Pocket anchor: a city inside a cuttable chunk is a second connectivity root
  // and keeps the chunk whole when the neck is taken.
  anchor: 0,
  anchorMin: 40,
  // Explicit cut: a capture that severs a rival pocket from its own anchors.
  cut: 2000,
  // Minimum army the capture has to sever. A clear room prices the severance
  // exactly, so any real pocket is worth the tick. In fog the picture can
  // overstate a pocket (an unseen supply route is treated as cut), and the
  // measured traces there spend ~45 ticks per game on 12-35 army pockets that
  // cost more than they deny, so the fogged threshold is the larger one.
  cutMin: 8,
  cutMinFog: 50,
  // Only cut on a tick the planner would otherwise spend merging or painting.
  // An attack already in the batch is a real blow; the cut is a tempo move.
  cutIdle: false,
  trace: false,
};

function config(overrides = {}, env = process.env) {
  const json = env.RELAY_IMPROVED_CONFIG ? JSON.parse(env.RELAY_IMPROVED_CONFIG) : {};
  const pick = (key, fallback, min, max) =>
    overrides[key] ?? json[key] ?? integer(env[`BOT3_SERIAL_${key.toUpperCase()}`], fallback, min, max);
  const pickFlag = (key, fallback) => {
    if (overrides[key] !== undefined) return overrides[key];
    if (json[key] !== undefined) return json[key];
    return flag(env[`BOT3_SERIAL_${key.toUpperCase()}`], fallback);
  };
  return {
    enabled: pickFlag('enabled', DEFAULTS.enabled),
    fog: pickFlag('fog', DEFAULTS.fog),
    clear: pickFlag('clear', DEFAULTS.clear),
    maxBoard: pick('maxBoard', DEFAULTS.maxBoard, 1, 100000),
    rush: pick('rush', DEFAULTS.rush, 0, 1e6),
    rushFrom: pick('rushFrom', DEFAULTS.rushFrom, 0, 1000),
    rushUntil: pick('rushUntil', DEFAULTS.rushUntil, 0, 1000),
    open: pick('open', DEFAULTS.open, 0, 1000),
    fill: pick('fill', DEFAULTS.fill, 0, 1000),
    build: pick('build', DEFAULTS.build, 0, 1000),
    buildFront: pick('buildFront', DEFAULTS.buildFront, 0, 50),
    buildPenalty: pick('buildPenalty', DEFAULTS.buildPenalty, 0, 1e6),
    anchor: pick('anchor', DEFAULTS.anchor, 0, 1e6),
    anchorMin: pick('anchorMin', DEFAULTS.anchorMin, 0, 10000),
    cut: pick('cut', DEFAULTS.cut, 0, 1e6),
    cutMin: pick('cutMin', DEFAULTS.cutMin, 0, 10000),
    cutMinFog: pick('cutMinFog', DEFAULTS.cutMinFog, 0, 10000),
    cutIdle: pickFlag('cutIdle', DEFAULTS.cutIdle),
    trace: pickFlag('trace', DEFAULTS.trace),
  };
}

// Enemy cells still receiving supply from the rival empire. A clear room needs
// no heuristic: every rival building is visible and `applyConnectivity` roots
// only at buildings (`src/game-engine.ts`), so this set is exactly the engine's
// root set and `cutValue` is exact there.
//
// Fog hides the route home, so an enemy cell is anchored when it touches a cell
// that `b.memory` remembers as rival territory: that is the best available
// picture of their interior. A pocket with no such contact is enclosed by us, so
// capturing its last link really does sever it.
function enemyAnchors(b, tile, mine) {
  const anchors = [];
  for (let i = 0; i < b.size; i++) {
    const code = tile[i];
    const owner = ownerOf(code);
    if (owner === 0 || owner === mine) continue;
    if (isBuilding(code)) {
      anchors.push(i);
      continue;
    }
    for (const j of b.neighbors[i]) {
      if (ownerOf(tile[j]) !== 0 || !b.fog[j]) continue;
      if (ownerOf(b.memory[j]) === owner) {
        anchors.push(i);
        break;
      }
    }
  }
  return anchors;
}

// Engine `computePush` with mode 0: the largest push that still keeps
// `defence + 1` behind.
function pushOf(b, units, tile, mine, from, to) {
  const total = units[from];
  let defence = 0;
  for (const j of b.neighbors[from]) {
    if (j === to) continue;
    const code = tile[j];
    if (code === MOUNTAIN) continue;
    const owner = ownerOf(code);
    if (owner > 0 && owner === mine) continue;
    defence += units[j] - 1;
  }
  return Math.max(0, total - defence - 1);
}

// Army the rival loses (immediately halved, then frozen) if `from` captures
// `to`.
function cutValue(b, tile, units, mine, to) {
  const seen = new Uint8Array(b.size);
  const queue = [];
  for (const i of enemyAnchors(b, tile, mine)) {
    if (i === to) continue;
    seen[i] = 1;
    queue.push(i);
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    for (const j of b.neighbors[i]) {
      if (seen[j] || j === to || tile[j] === MOUNTAIN) continue;
      const owner = ownerOf(tile[j]);
      if (owner === 0 || owner === mine || b.fog[j]) continue;
      seen[j] = 1;
      queue.push(j);
    }
  }
  let severedArmy = 0,
    severed = 0;
  for (let i = 0; i < b.size; i++) {
    if (i === to) continue;
    const owner = ownerOf(tile[i]);
    if (owner === 0 || owner === mine || seen[i] || b.fog[i] || b.isolated[i]) continue;
    severedArmy += units[i];
    severed += 1;
  }
  return { severedArmy, severed };
}

// BFS distance to the closest visible rival cell; only used to tell a rear city
// from a front city.
function enemyDistance(b, tile, mine) {
  const dist = new Int32Array(b.size).fill(-1);
  const queue = [];
  for (let i = 0; i < b.size; i++) {
    const owner = ownerOf(tile[i]);
    if (owner === 0 || owner === mine || b.fog[i]) continue;
    dist[i] = 0;
    queue.push(i);
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    if (dist[i] >= 4) continue;
    for (const j of b.neighbors[i]) {
      if (dist[j] !== -1 || tile[j] === MOUNTAIN) continue;
      dist[j] = dist[i] + 1;
      queue.push(j);
    }
  }
  return dist;
}

// Articulation points of our own territory (Tarjan). Our land is almost always a
// tree, so one rival capture at a neck halves everything behind it.
function articulationPoints(b, tile, mine) {
  const disc = new Int32Array(b.size).fill(-1);
  const low = new Int32Array(b.size);
  const parent = new Int32Array(b.size).fill(-1);
  const points = new Set();
  let clock = 0;
  const visit = (u) => {
    disc[u] = low[u] = clock++;
    let children = 0;
    for (const v of b.neighbors[u]) {
      if (ownerOf(tile[v]) !== mine || b.isolated[v]) continue;
      if (disc[v] === -1) {
        parent[v] = u;
        children += 1;
        visit(v);
        low[u] = Math.min(low[u], low[v]);
        if (parent[u] === -1 ? children > 1 : low[v] >= disc[u]) points.add(u);
      } else if (v !== parent[u]) {
        low[u] = Math.min(low[u], disc[v]);
      }
    }
  };
  for (let i = 0; i < b.size; i++)
    if (disc[i] === -1 && ownerOf(tile[i]) === mine && !b.isolated[i]) visit(i);
  return [...points];
}

// The chunk that hangs off `neck`: our cells unreachable from any of our
// buildings once the neck is gone. Returns the chunk's army and whether it holds
// a building of its own (a chunk with an anchor is already safe).
function pocketBehind(b, tile, units, mine, neck, anchors) {
  const seen = new Uint8Array(b.size);
  const queue = [];
  for (const a of anchors) {
    if (a === neck || seen[a]) continue;
    seen[a] = 1;
    queue.push(a);
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    for (const j of b.neighbors[i]) {
      if (seen[j] || j === neck) continue;
      if (ownerOf(tile[j]) !== mine || b.isolated[j]) continue;
      seen[j] = 1;
      queue.push(j);
    }
  }
  let army = 0,
    cells = 0,
    key = -1,
    best = -1,
    anchored = false;
  for (let i = 0; i < b.size; i++) {
    if (i === neck || seen[i]) continue;
    if (ownerOf(tile[i]) !== mine || b.isolated[i]) continue;
    army += units[i];
    cells += 1;
    if (isBuilding(tile[i])) anchored = true;
    if (tile[i] === mine && units[i] > best) {
      best = units[i];
      key = i;
    }
  }
  return { army, cells, key, best, anchored };
}

function homeThreatened(b, tile, units, mine, homes) {
  for (const home of homes) {
    const garrison = units[home];
    for (const j of b.neighbors[home]) {
      const owner = ownerOf(tile[j]);
      if (owner === 0 || owner === mine || b.fog[j]) continue;
      if (units[j] - 1 > garrison) return true;
    }
  }
  return false;
}

// Re-score the planner's own candidate batch. `candidates` entries are
// `{score, from, to, mode, build}`.
function applySerial(cfg, ctx, candidates) {
  if (!cfg.enabled || !candidates.length) return null;
  const { b, turn, tile, units, mine, homes } = ctx;
  const report = { rush: 0, build: 0, cut: 0, cutArmy: 0, anchor: 0, anchorArmy: 0 };
  if (homeThreatened(b, tile, units, mine, homes)) return report;

  // 1. Build discipline runs first: it is the one rule allowed to move a build
  // out of the serial slot, so it has to act even when the build is the current
  // top candidate. A city that cannot pay its upgrade next tick parks 50 army on
  // a cell that produces nothing until the rest arrives. Only pay the first 50
  // once the cell already holds the full 100, unless the city is a cut anchor
  // standing inside the rival's reach.
  if (cfg.build > 0) {
    let enemyDist = null;
    for (const op of candidates) {
      if (op.build !== 'b' || units[op.from] >= cfg.build) continue;
      enemyDist ??= enemyDistance(b, tile, mine);
      if (enemyDist[op.from] !== -1 && enemyDist[op.from] <= cfg.buildFront) continue;
      op.score -= cfg.buildPenalty;
      report.build += 1;
    }
  }

  // 2. Pocket anchor: if one capture would sever a chunk that holds real army
  // and no building of its own, a city in that chunk is a second connectivity
  // root and keeps it whole. Only after the burst: during it every tick belongs
  // to land, and the chunk is still moving.
  if (cfg.anchor > 0 && turn > cfg.rushUntil) {
    const anchors = [];
    for (let i = 0; i < b.size; i++)
      if (ownerOf(tile[i]) === mine && !b.isolated[i] && isBuilding(tile[i])) anchors.push(i);
    if (anchors.length) {
      let pick = null;
      for (const neck of articulationPoints(b, tile, mine)) {
        const pocket = pocketBehind(b, tile, units, mine, neck, anchors);
        if (pocket.anchored || pocket.army < cfg.anchorMin || pocket.best < BUILD_COST) continue;
        if (!pick || pocket.army > pick.army) pick = pocket;
      }
      if (pick) {
        candidates.push({
          score: cfg.anchor + pick.army,
          from: pick.key,
          to: pick.key,
          mode: 2,
          build: 'b',
          send: undefined,
        });
        report.anchor = 1;
        report.anchorArmy = pick.army;
      }
    }
  }

  const top = candidates.reduce((best, op) => (op.score > best.score ? op : best), candidates[0]);

  // A build that survived the discipline keeps the slot: displacing it with a
  // paint or a cut would trade a permanent +1 army per tick for one capture.
  if (top.build) return report;

  // 3. Burst paint priority: land taken now is army before the burst ends.
  const inRush = turn >= cfg.rushFrom && turn <= cfg.rushUntil;
  if (inRush && cfg.rush > 0) {
    for (const op of candidates) {
      if (op.build || tile[op.to] !== PLAIN) continue;
      let open = 0,
        own = 0;
      for (const j of b.neighbors[op.to]) {
        if (tile[j] === PLAIN) open += 1;
        if (ownerOf(tile[j]) === mine) own += 1;
      }
      op.score += cfg.rush + open * cfg.open + own * cfg.fill;
      report.rush += 1;
    }
  }

  // 4. Explicit cut: sever the rival's advanced pocket with the cheapest legal
  // capture (`BOT3_SERIAL_CUT=0` disables it). With `cutIdle` the cut only fills
  // a tick the planner would have spent merging or painting.
  const topAttack = !top.build && ownerOf(tile[top.to]) !== 0 && ownerOf(tile[top.to]) !== mine;
  const cutFloor = ctx.fog ? cfg.cutMinFog : cfg.cutMin;
  if (cfg.cut > 0 && !(cfg.cutIdle && topAttack)) {
    let best = null;
    for (let i = 0; i < b.size; i++) {
      if (ownerOf(tile[i]) !== mine || b.isolated[i] || units[i] < 2) continue;
      for (const to of b.neighbors[i]) {
        const code = tile[to];
        if (code === MOUNTAIN) continue;
        const owner = ownerOf(code);
        if (owner === 0 || owner === mine || b.fog[to] || b.isolated[to]) continue;
        const push = pushOf(b, units, tile, mine, i, to);
        if (push <= units[to]) continue;
        const cut = cutValue(b, tile, units, mine, to);
        if (cut.severedArmy < cutFloor) continue;
        const score = cfg.cut + cut.severedArmy * 4 - units[to];
        if (!best || score > best.score)
          best = { score, from: i, to, mode: 0, build: null, send: push, severed: cut.severedArmy };
      }
    }
    if (best) {
      const existing = candidates.find((op) => !op.build && op.from === best.from && op.to === best.to);
      if (existing) existing.score += best.score;
      else
        candidates.push({
          score: best.score,
          from: best.from,
          to: best.to,
          mode: 0,
          build: null,
          send: best.send,
        });
      report.cut = 1;
      report.cutArmy = best.severed;
    }
  }

  if (cfg.trace)
    console.error(
      `[serial] t${turn} paint=${report.rush} hold=${report.build} cut=${report.cut}` +
        (report.anchor ? ` anchor=${report.anchorArmy}` : '') +
        (report.cut ? ` sever=${report.cutArmy}` : ''),
    );
  return report;
}

module.exports = { config, applySerial, cutValue, DEFAULTS };
