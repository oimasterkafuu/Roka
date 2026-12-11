'use strict';

const {
  rescueValues,
  assessOpponents,
  evaluateFrontMove,
  searchCampaign,
  siegeValue,
} = require('./single-front');
const { openingOrder, END_TICK } = require('./opening');
const {
  isMazeBoard,
  laneBlocked,
  recordLane,
  LANE,
  SINGLE_FROM,
  mazeCrown,
  mazeStrike,
  mazeSever,
  mazeDuel,
} = require('./maze');
const { closingUpdate, closingConfig } = require('./closing');
const { finishConfig: mfinishConfig, finishUpdate: mfinishUpdate } = require('./mfinish');
const { advanceLayer } = require('./advance');
const {
  fogConfig,
  fogUpdate,
  fogRequired,
  fogBeliefTargets,
  fogRaidUpdate,
  fogCounterUpdate,
  fogCrownReserve,
  fogPaintCap,
  RAID_SCORE,
  columnAdvance,
  funnelScore,
  expandScore,
  guardScore,
  strikeScore,
  fogModePick,
  fogGuardMerge,
  fogGuardCapture,
  fogTargetGuard,
} = require('./fog');
const {
  fogMazeConfig,
  fogMazeObjective,
  fogMazeOpen,
  fogMazeProgress,
  fogMazePaintCap,
  fogMazeEconomy,
  fogMazeEconGate,
  fogMazeStrike,
} = require('./fog-maze');
const {
  fogOracleConfig,
  fogOracleUpdate,
  fogOracleReserve,
  fogOracleBlocked,
  fogOraclePush,
  fogOraclePaint,
} = require('./fog-oracle');
const { landConfig, landContext, swampShare } = require('./land');
const { planFinish, finishEnabled, finishOptions } = require('./kill');
const { multiUpdate, applyMulti } = require('./multi');
const { predict: queuePredict, record: queueRecord } = require('./mqueue');
const { configOf: twoPlyConfig, choose: twoPlyChoose } = require('./m2ply');
const { mshapeConfig, mshapeUpdate, applyMshape, applyFan } = require('./mshape');
const { mhalfConfig, mhalfUpdate, applyMhalf, applyMhalfModes } = require('./mhalf');
const { mazerushConfig, mazerushUpdate, applyMazerush, mazerushOrders } = require('./mazerush');
const { mcrown2Config, mcrown2Update, applyMcrown2, mcrown2Orders } = require('./mcrown2');
const { bankgateConfig, bankgateUpdate, applyBankgate, bankgateOrders } = require('./bankgate');
const { mtuneConfig, mtuneUpdate, applyMtune, mshapeOverrides, mhalfOverrides } = require('./mtune');
const { cutConfig, cutUpdate, cutApply } = require('./cut');
const { supplyDefense } = require('./supply-defense');
const { fogMultiConfig, fogMultiUpdate } = require('./fog-multi');
const { foggrassConfig, foggrassUpdate, applyFoggrass, foggrassOrders } = require('./foggrass');
const { crown3Config, siteAllowed, outpostAllowed } = require('./mcrown3');
const {
  config: medfogTieConfig,
  active: medfogTieActive,
  order: medfogTieOrder,
} = require('./medfog-tie');
const { config: serialConfig, applySerial } = require('./serial');
const { config: serplyConfig, choose: serplyChoose } = require('./serply');
const { config: serply2Config, choose: serply2Choose } = require('./serply2');
const {
  predict: shadowPredict,
  contest: shadowContest,
  adjust: shadowAdjust,
  plan: shadowPlan,
  record: shadowRecord,
} = require('./shadow');
const {
  archipelagoConfig,
  archipelagoUpdate,
  archipelagoWaterBlocked,
} = require('./archipelago');
const { archOverrides, knownSwampShare } = require('./islands');

const INF = 1e6;
const ownerOf = (code) => (code < 200 ? code % 50 : 0);
const crown = (code) => code >= 100 && code < 150;
const anchor = (code) => code >= 50 && code < 150;
const swamp = (code) => code >= 150 && code !== 200 && code !== 201;

// Neutral cells on our own border: the frontier one painting tick can actually
// take (see ./fog-maze). Mountains stay visible through the fog and are skipped.
function neutralBorder(b, me) {
  const { size, neighbors, grid_type: tile } = b;
  let open = 0;
  for (let i = 0; i < size; i++) {
    if (tile[i] === 201 || ownerOf(tile[i]) !== 0) continue;
    for (const j of neighbors[i]) {
      if (ownerOf(tile[j]) === me) {
        open++;
        break;
      }
    }
  }
  return open;
}

// Explored share of the board for the Mediterranean fog gate (`./medfog-tie`).
// `fog` code 2 is a cell the team has never seen (see `src/game-engine/fog-vision`);
// 0 and 1 are visible and remembered. Without a fog mask every cell counts.
function exploredShare(b) {
  const { size, fog } = b;
  if (!size || !fog) return 1;
  let seen = 0;
  for (let i = 0; i < size; i++) if (fog[i] !== 2) seen++;
  return seen / size;
}

function createBoard(rows, cols, me) {
  const size = rows * cols;
  const neighbors = Array.from({ length: size }, (_, i) => {
    const cells = [];
    if (i >= cols) cells.push(i - cols);
    if (i % cols > 0) cells.push(i - 1);
    if (i % cols < cols - 1) cells.push(i + 1);
    if (i + cols < size) cells.push(i + cols);
    return cells;
  });
  return {
    size,
    cols,
    me,
    neighbors,
    grid_type: new Uint8Array(size),
    army_cnt: new Float64Array(size),
    fog: new Uint8Array(size),
    isolated: new Uint8Array(size),
    memory: new Uint8Array(size),
    lastSeen: new Int32Array(size).fill(-1),
    lastFrom: new Int32Array(size).fill(-1),
    lastMove: new Int32Array(size).fill(-100),
  };
}

function distances(board, seeds, allowed, limit = INF) {
  const dist = new Int32Array(board.size).fill(INF);
  const queue = [...seeds];
  for (const i of seeds) dist[i] = 0;
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    if (dist[i] >= limit) continue;
    for (const j of board.neighbors[i]) {
      if (dist[j] !== INF || board.grid_type[j] === 201 || (allowed && !allowed(j))) continue;
      dist[j] = dist[i] + 1;
      queue.push(j);
    }
  }
  return { dist, queue };
}

// A virtual root joins every visible anchor. Only a child subtree without
// a back edge to another supply route is lost upon capture of its parent.
function supplyCuts(board, teams, anchors) {
  const lost = new Float64Array(board.size);
  const order = new Int32Array(board.size),
    low = new Int32Array(board.size);
  const parent = new Int32Array(board.size).fill(-1),
    cursor = new Uint8Array(board.size);
  const weight = new Float64Array(board.size);
  let time = 0;
  for (const root of anchors) {
    if (order[root]) continue;
    const stack = [root];
    order[root] = ++time;
    while (stack.length) {
      const i = stack.at(-1);
      const adj = board.neighbors[i];
      if (cursor[i] < adj.length) {
        const j = adj[cursor[i]++];
        if (teams[j] !== teams[i] || board.isolated[j] || j === parent[i]) continue;
        if (order[j]) low[i] = Math.min(low[i], order[j]);
        else {
          parent[j] = i;
          order[j] = ++time;
          low[j] = anchor(board.grid_type[j]) ? 0 : order[j];
          stack.push(j);
        }
      } else {
        stack.pop();
        weight[i] += board.army_cnt[i] + 2;
        const p = parent[i];
        if (p >= 0) {
          if (low[i] >= order[p]) lost[p] += weight[i];
          low[p] = Math.min(low[p], low[i]);
          weight[p] += weight[i];
        }
      }
    }
  }
  return lost;
}

// Reverse Dijkstra with small integer travel costs. A modest detour around
// a large garrison is often faster than waiting for another army to arrive.
function campaignRoute(board, targets, units, teams, myTeam, scale) {
  const distance = new Int32Array(board.size).fill(INF);
  const buckets = [[...targets]];
  for (const i of targets) distance[i] = 0;
  for (let cost = 0; cost < buckets.length; cost++) {
    for (const i of buckets[cost] ?? []) {
      if (distance[i] !== cost) continue;
      const resistance = teams[i] === myTeam ? 0 : Math.min(24, Math.floor(units[i] / scale));
      const next = cost + 2 + resistance;
      for (const j of board.neighbors[i]) {
        if (board.grid_type[j] === 201 || next >= distance[j]) continue;
        distance[j] = next;
        (buckets[next] ??= []).push(j);
      }
    }
  }
  return distance;
}

function assaultStrength(b, queue, goal, units, teams, myTeam) {
  const { size, neighbors } = b;
  const required = new Float64Array(size).fill(Infinity);
  // Minimum starting stack along a shortest route. Pick up friendly garrisons
  // en route, pay each defender and leave one unit behind on every step.
  for (const i of queue) {
    if (goal[i] === 0) {
      const reinforcements = neighbors[i].filter((k) => teams[k] && teams[k] === teams[i] && !b.isolated[k]);
      required[i] = 1 + 0.7 * Math.max(0, ...reinforcements.map((k) => units[k] - 1));
    }
    for (const j of neighbors[i]) {
      if (goal[j] !== goal[i] + 1) continue;
      const cost = teams[i] === myTeam ? 1 - units[i] : 1 + units[i];
      required[j] = Math.min(required[j], Math.max(2, required[i] + cost));
    }
  }
  return required;
}

function incomingStrength(b, enemies, units, teams, myTeam) {
  const { size, neighbors, grid_type: tile } = b;
  // Strongest hostile stack reaching a cell in up to four steps after paying
  // visible defenders. Keep the approach strength before fighting on that cell.
  let wave = new Float64Array(size);
  for (const i of enemies) wave[i] = units[i];
  const threat = new Float64Array(size),
    immediate = new Float64Array(size);
  for (let step = 1; step <= 4 && enemies.length; step++) {
    const later = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      if (wave[i] < 2) continue;
      for (const j of neighbors[i]) {
        if (tile[j] === 201) continue;
        const incoming = wave[i] - 1;
        if (step === 1) immediate[j] = Math.max(immediate[j], incoming);
        threat[j] = Math.max(threat[j], incoming - (step - 1) * 2);
        later[j] = Math.max(later[j], incoming - (teams[j] === myTeam ? units[j] : 0));
      }
    }
    wave = later;
  }
  return { threat, immediate };
}

// Project visible columns along terrain-shortest approaches to a particular
// garrison. Distance decreases on every move, so a column can pick up each
// friendly stack only once. Separate teams cannot pool troops in an FFA.
function constructionPressure(b, units, teams, myTeam, enemyDist) {
  const cache = new Map();
  return function pressure(target) {
    if (enemyDist[target] > 7) return 0;
    if (cache.has(target)) return cache.get(target);
    const cells = [target],
      distance = new Map([[target, 0]]),
      rivals = new Set();
    for (const i of cells) {
      if (teams[i] && teams[i] !== myTeam) rivals.add(teams[i]);
      if (distance.get(i) === 7) continue;
      for (const j of b.neighbors[i]) {
        if (b.grid_type[j] === 201 || distance.has(j)) continue;
        distance.set(j, distance.get(i) + 1);
        cells.push(j);
      }
    }
    let strongest = 0;
    for (const rival of rivals) {
      const arriving = new Map();
      for (let k = cells.length - 1; k > 0; k--) {
        const i = cells[k];
        const incoming = arriving.get(i) ?? 0;
        const mass = teams[i] === rival ? incoming + (b.isolated[i] ? 0 : units[i]) : incoming - units[i];
        if (mass <= 1) continue;
        const send = mass - 1,
          next = distance.get(i) - 1;
        for (const j of b.neighbors[i]) {
          if (distance.get(j) === next && send > (arriving.get(j) ?? 0)) arriving.set(j, send);
        }
      }
      strongest = Math.max(strongest, arriving.get(target) ?? 0);
    }
    cache.set(target, strongest);
    return strongest;
  };
}

function selectBuildSite(
  b,
  units,
  pressure,
  frontDist,
  homeDist,
  supplyDistance,
  minHomeDist = 0,
  minEnemyDist = 0,
  enemyDist = null,
) {
  const { size, me, neighbors, grid_type: tile } = b;
  // In serial play, depositing several garrisons at the same safe site is
  // cheaper than marching each one to the front. Prefer sites we can finish.
  let site = -1,
    siteValue = -Infinity;
  for (let i = 0; i < size; i++) {
    if (ownerOf(tile[i]) !== me || crown(tile[i]) || swamp(tile[i]) || b.isolated[i]) continue;
    if (minHomeDist && homeDist[i] < minHomeDist) continue;
    // A crown the rival's vision has never touched cannot be remembered as a
    // target (see ./fog-multi `DEFAULT_SITE`).
    if (minEnemyDist && enemyDist && enemyDist[i] < minEnemyDist) continue;
    const city = anchor(tile[i]);
    const cost = city ? 50 : 100;
    const donors = neighbors[i].filter((j) => ownerOf(tile[j]) === me && !b.isolated[j] && units[j] > 2);
    const funds = units[i] + donors.reduce((sum, j) => sum + units[j] - 1, 0);
    if (funds < cost) continue;
    const safeFunds = donors.filter((j) => pressure(j) <= 1);
    const available = units[i] + safeFunds.reduce((sum, j) => sum + units[j] - 1, 0);
    if (available < cost || available - 50 < pressure(i)) continue;
    const largest = Math.max(0, ...safeFunds.map((j) => units[j] - 1));
    const value =
      (city ? 75 : 0) +
      Math.min(units[i], cost) +
      Math.min(largest, cost - Math.min(cost, units[i])) * 0.8 +
      Math.min(4, frontDist[i]) +
      Math.min(4, homeDist[i]) +
      (supplyDistance ? 4 * Math.min(8, supplyDistance[i]) : 0);
    if (value > siteValue) {
      siteValue = value;
      site = i;
    }
  }
  return site;
}

function chooseOrders(b, turn, leaderboard, multi) {
  const { size, me, neighbors, grid_type: tile, army_cnt: army } = b;
  const teamByOwner = new Map(leaderboard.filter((p) => !p.dead).map((p) => [p.id, p.team]));
  const myTeam = teamByOwner.get(me);
  if (!myTeam) return [];
  const teams = new Uint8Array(size),
    units = new Float64Array(army);
  const homes = [],
    targets = [],
    enemies = [],
    borders = [],
    anchors = [],
    scouts = [];
  const next = turn + 1,
    beforeBurstEnd = !multi && turn < 50,
    burst = beforeBurstEnd && next >= 26;
  for (let i = 0; i < size; i++) {
    if (!b.fog[i]) {
      b.memory[i] = tile[i];
      b.lastSeen[i] = turn;
    } else if (tile[i] !== 201 && (b.lastSeen[i] === -1 || b.lastSeen[i] < turn - 12)) scouts.push(i);
    const owner = ownerOf(tile[i]);
    teams[i] = teamByOwner.get(owner) ?? 0;
    if (teams[i] && anchor(tile[i])) anchors.push(i);
    if (owner === me && crown(tile[i])) homes.push(i);
    if (teams[i] && teams[i] !== myTeam && !b.isolated[i]) enemies.push(i);
    const remembered = b.fog[i] ? b.memory[i] : tile[i];
    const rememberedTeam = teamByOwner.get(ownerOf(remembered));
    if (crown(remembered) && rememberedTeam && rememberedTeam !== myTeam) targets.push(i);
    if (teams[i] && !b.isolated[i]) {
      if (crown(tile[i])) units[i]++;
      else if (!swamp(tile[i])) {
        if (next % 50 === 0) units[i]++;
        if (burst && !anchor(tile[i])) units[i]++;
      }
    }
  }
  if (!homes.length) return [];
  let cut, enemyDist;
  const clearSerial = !multi && !(b.fogMode ?? b.fog.includes(1));
  // Shadow layer (see ./shadow): relay is deterministic in clear serial rooms,
  // so its next order is known one tick early. The call has to happen on every
  // frame (including the opening branch below, which returns early) because
  // relay's private opening bookkeeping is built up frame by frame. Only scores
  // move here; the candidate set and the untouched planner stay as is.
  const shadow = shadowPredict(b, turn, leaderboard, multi);
  // Multi-line queue predictor (see ./mqueue). Relay is deterministic and a
  // clear room shows the whole grid, so its in-flight batch is known one tick
  // early -- but only once the model has replayed consecutive frames exactly.
  // It feeds ./m2ply; off by default, multi-line clear rooms only.
  const mqPred = queuePredict(b, turn, leaderboard, multi);
  // Fog single-line layer (see ./fog). `fogOpen` is the room gate that also
  // supplies the objective fallback; the column needs a measured material edge
  // on top of it (`fogUpdate`) and pauses whenever a home is threatened.
  const fogCfg = fogConfig();
  const fogMaze = isMazeBoard(b);
  // Structurally swamp-heavy boards are the archipelago rooms (archipelago.js
  // arms at 0.55; Mediterranean sits at 36-47%, random at 7-11%).
  const islandBoard = swampShare(b) >= 0.55;
  // The Mediterranean fog defaults (`econLand` 0, `invest` off, `strikeTurn`
  // 150) and the new counter/guard-merge layers were measured on open maps.
  // Keep the corridor room on the v3.19 gate it was tuned on, so the maze
  // matrices do not move while the island work lands. The guard-merge rule also
  // loses two archipelago-fog games (its 560-740 merge band was priced on open
  // ground), so it stands down on swamp-heavy rooms too.
  if (fogMaze) {
    fogCfg.econLand = 1.3;
    fogCfg.invest = true;
    fogCfg.strikeTurn = 200;
    fogCfg.counter = false;
    fogCfg.guardMerge = false;
  }
  if (islandBoard) fogCfg.guardMerge = false;
  const fogOpen =
    !clearSerial &&
    !multi &&
    fogCfg.enabled &&
    (!fogMaze || fogCfg.maze) &&
    size <= fogCfg.maxBoard &&
    turn >= fogCfg.startTurn;
  // Maze + fog layer (see ./fog-maze). A fogged corridor board is the one room
  // neither `./fog` (corridor maps excluded) nor `./maze` (the front planner is
  // clear-serial only) prices, so it gets its own objective. Off by default.
  //
  // Corridor multi-line layer (see ./mazerush, round 20). Read here so the fog
  // branch objective can be handed the layer's measured branch count: a fogged
  // corridor has no objective field at all without it, so the sixteen orders
  // stack into one lane and stop growing vision. The layer itself is created
  // below, where the leaderboard numbers are available.
  const mazerushCfg = mazerushConfig();
  const mazerushMap = mazerushCfg.enabled && fogMaze && multi === true;
  const fogRoom = Boolean(b.fogMode ?? b.fog?.includes(1));
  const fogMazeCfg = fogMazeConfig(
    mazerushMap && fogRoom && mazerushCfg.branch > 0 ? { branches: mazerushCfg.branch } : undefined,
  );
  const mazeFogRoom = fogMaze && fogMazeCfg.enabled;
  // Deterministic near-tie perturbation for the Mediterranean fog cell (see
  // ./medfog-tie). On by default (variant 10, strike 0.5 + merge 0.1, seat 1);
  // `MEDIT_FOG_TIE=0` turns it off. The gate is the room shape, not the map
  // name: fog, single line, exactly two living players, no corridor, an
  // explored share (`fog !== 2`) above `MEDIT_FOG_TIE_EXPLORED`, a remembered
  // swamp share in [`MEDIT_FOG_TIE_SWAMP_MIN`, 0.5) and an optional minimum
  // turn. The explored floor and the swamp floor are what keep the random and
  // maze fog rooms out (both 384-game matrices stay byte-identical); the
  // archipelago rooms arm at 0.5 in `./islands` and every other matrix cell
  // stays byte-identical. It only re-ranks candidates whose scores are within
  // one point of each other; the scores themselves are untouched.
  const medTieCfg = medfogTieConfig();
  const medTieCtx = medTieCfg.variant > 0 || medTieCfg.opening > 0
    ? {
        fog: fogRoom,
        multi,
        maze: fogMaze,
        swamp: knownSwampShare(b),
        explored: exploredShare(b),
        players: teamByOwner.size,
        seat: b.me - 1,
        turn,
      }
    : null;
  const medTieGate = medTieCtx ? medfogTieActive(medTieCfg, medTieCtx) : false;
  // A zero garrison or a disconnected pocket means fighting has already
  // changed the opening economy. Let the tactical planner handle that frame.
  if (
    turn < END_TICK &&
    homes.length === 1 &&
    !tile.some((t, i) => ownerOf(t) === me && (!army[i] || b.isolated[i]))
  ) {
    const orders = openingOrder(b, teams, homes, turn, () => (enemyDist ??= distances(b, enemies).dist), multi, medTieGate ? medTieCfg : null);
    if (b.openingHome !== homes[0] || !b.homeApproach || turn === 0) {
      b.openingHome = homes[0];
      b.homeApproach = distances(b, homes, undefined, 3).dist;
    }
    const homeDist = b.homeApproach;
    const tacticalCapture = enemies.some(
      (i) =>
        crown(tile[i]) &&
        neighbors[i].some((j) => ownerOf(tile[j]) === me && !b.isolated[j] && units[j] - 1 > units[i]),
    );
    const approach = enemies.some(
      (i) =>
        homeDist[i] <= 3 &&
        units[i] - homeDist[i] > units[homes[0]] - (orders.find((op) => op.from === homes[0])?.send ?? 0),
    );
    const contested = orders.some((move) =>
      neighbors[move.to].some(
        (i) =>
          teams[i] && teams[i] !== myTeam && !b.isolated[i] && units[i] - 1 > move.send + move.destination,
      ),
    );
    const exposedStem = orders.some(
      (move) =>
        neighbors[move.from].some(
          (i) =>
            teams[i] && teams[i] !== myTeam && !b.isolated[i] && units[i] - 1 > units[move.from] - move.send,
        ) && (cut ??= supplyCuts(b, teams, anchors))[move.from] > 0,
    );
    if (!approach && !contested && !exposedStem && !tacticalCapture) {
      if (shadow) shadowRecord(b, turn, orders);
      if (mqPred) queueRecord(b, turn, orders);
      return orders;
    }
    b.opening = null;
  }
  for (let i = 0; i < size; i++) {
    if (teams[i] === myTeam && neighbors[i].some((j) => teams[j] !== myTeam && tile[j] !== 201))
      borders.push(i);
  }
  cut ??= supplyCuts(b, teams, anchors);
  const homeDist = distances(b, homes).dist;
  const frontDist = distances(b, borders, (j) => teams[j] === myTeam).dist;
  enemyDist ??= distances(b, enemies).dist;
  const scouting = distances(b, scouts).dist;
  const maze = isMazeBoard(b) && process.env.BOT3_MAZE !== '0';
  const self = leaderboard.find((p) => p.id === me);
  // The leaderboard scan of the rival is read before the front planner decision
  // below, because the corridor strike prices itself against the land race.
  let enemyArmy = 0,
    enemyLand = 0,
    enemyRow = null;
  for (const p of leaderboard)
    if (!p.dead && p.team !== myTeam) {
      if ((Number(p.army) || 0) >= enemyArmy) enemyRow = p;
      enemyArmy = Math.max(enemyArmy, Number(p.army) || 0);
      enemyLand = Math.max(enemyLand, Number(p.land) || 0);
    }
  // A corridor is won by painting neutral cells and by one concentrated
  // column. The open-map front planner concentrates on a rival crown instead
  // and stops expanding, which is exactly the wrong shape on a maze board, so
  // it only takes the frame late (see maze.js for the measured thresholds).
  const single = clearSerial && turn >= (maze ? SINGLE_FROM : 28);
  const borderDistance = single ? distances(b, borders).dist : null;
  const rival = single
    ? assessOpponents(b, leaderboard, targets, borderDistance, teams, myTeam, units, self)
    : null;
  // Without a remembered enemy crown there is no objective at all: fog vision
  // is radius 1, so the crowns only appear once our land touches their
  // neighbour. Aim at the visible front until then (see ./fog), but only when
  // the leaderboard army says we are close enough to afford the attrition:
  // chasing a front from far behind is what costs the anti/archipelago cell.
  // Expansion-shape layer (see ./mshape). Multi-line rooms have no burst and
  // land is the only recurring income, so the tick after each growth pulse is
  // worth more than any serial objective: the layer prices the frontier (a
  // capture that keeps neutral neighbours open) and lifts the inherited
  // sixteen-order cap. Off by default.
  //
  // Round-17 tuning layer (see ./mtune): one JSON blob owns the score bands of
  // the multi-line evaluation, including five mshape/mhalf knobs, so a search
  // can price them together. With `BOT3_MTUNE` off both overrides are
  // `undefined` and every call below is the inherited one.
  const mtuneCfg = mtuneConfig();
  // Grass-fog multi doctrine (see ./foggrass, round 20). The one relay cell with
  // no purchase for the crown economy runs on the plain reactive policy, so it
  // gets a cheap reaction layer gated by the fog-visible swamp share instead.
  // Off by default; `null` keeps the shipped path byte-identical.
  const foggrassLayer =
    multi && (b.fogMode ?? b.fog.includes(1))
      ? foggrassUpdate(
          b,
          {
            turn,
            multi,
            fog: true,
            size,
            me,
            corridor: isMazeBoard(b),
            tile,
          },
          foggrassConfig(),
        )
      : null;
  const mhalfBaseOverrides = { ...(mhalfOverrides(mtuneCfg) ?? {}) };
  // Grass-fog rooms run the inherited ring refill, but a refill that reaches the
  // reload threshold on the growth tick wins the sort and cancels the capture it
  // was arming (see ./foggrass `reload`). The layer lowers the reload bonus in
  // the room instead of re-scoring the merge afterwards.
  if (
    foggrassLayer &&
    foggrassLayer.config.reload >= 0 &&
    (!foggrassLayer.config.pulseOnly || (turn + 1) % 50 === 0)
  )
    mhalfBaseOverrides.reload = foggrassLayer.config.reload;
  const mshapeLayer = mshapeUpdate(
    b,
    {
      turn,
      multi,
      size,
      me,
      corridor: isMazeBoard(b),
      land: self.land,
      enemyLand,
      army: self.army,
      enemyArmy,
    },
    mshapeConfig(mshapeOverrides(mtuneCfg)),
  );
  // Sustained-pressure layer (see ./mhalf). A multi-line empire spends each
  // growth pulse on rear merges because the army sits two to six hops behind a
  // frontier ring that fired itself down to one army. The layer routes our own
  // merges by a hop field and chooses the move mode per capture, so the ring
  // keeps a rolling garrison instead of being drained all-in every tick. Off by
  // default and inert outside a multi-line room.
  // Corridor multi-line layer (see ./mazerush, round 20). A maze multi room is
  // a single lane: a cell holding one army cannot push, and the matching loop
  // allows one order per target, so a corridor front can only be armed one army
  // per tick. The layer re-ranks the lane merges and appends multi-feed orders
  // into the ring cell. It also turns on the measured `./mhalf` corridor
  // routing, so one switch is the whole corridor stack. Off by default and
  // gated on `isMazeBoard && multi`, so every other cell stays byte-identical.
  const mazerushLayer = mazerushUpdate(
    b,
    { turn, multi, size, me, corridor: isMazeBoard(b), land: self.land, enemyLand, fog: fogRoom },
    mazerushCfg,
  );
  // The grass-fog refill override lands on the same config the corridor layer
  // tunes, so one object feeds both switches.
  const halfOverrides = { ...mhalfBaseOverrides };
  const halfConfig = mazerushLayer?.config.lane
    ? mhalfConfig({
        ...halfOverrides,
        corridor: true,
        sideways: fogRoom ? 0 : mazerushLayer.config.sideways,
      })
    : mhalfConfig(halfOverrides);
  const mhalfLayer = mhalfUpdate(
    b,
    {
      turn,
      multi,
      size,
      me,
      corridor: isMazeBoard(b),
      fog: Boolean(b.fogMode),
      land: self.land,
      enemyLand,
      army: self.army,
      enemyArmy,
    },
    halfConfig,
  );
  // Crown banks. Round 18 measured that the stranded rear army (hop >= 3; 61
  // army at t50-250 versus 21.5 at the ring) can buy a crown that pays +1 army
  // every tick forever, and round 19 found the gate that makes it safe: the
  // bank only runs where the rear basin actually holds a reservoir instead of
  // feeding the frontier (`./bankgate`, measured geometry, ships on) and, in a
  // fog room, where the swamp share proves the same thing while the vault is
  // hidden from the rival (`./mcrown2` via `BOT3_FOGBANK`).
  const bankInput = {
    turn,
    multi,
    size,
    me,
    fog: Boolean(b.fogMode ?? b.fog.includes(1)),
    corridor: isMazeBoard(b),
    tile,
    teams,
    units,
    neighbors,
    myTeam,
    isolated: b.isolated,
    frontDist,
    enemyDist,
    cut,
    fogMask: b.fog,
    army: self.army,
    enemyArmy,
    land: self.land,
    enemyLand,
  };
  const mcrown2Layer = mcrown2Update(b, bankInput);
  const bankgateLayer = bankgateUpdate(b, bankInput);
  // Fog oracle (see ./fog-oracle). The leaderboard is rebuilt from the unfogged
  // grids, so `rival.army` / `rival.land` are exact even where the vision is
  // not: the difference against the visible half is the interior reserve, and
  // the passed ticks give the rival's crown count. Off by default.
  const oracleCfg = fogOracleConfig();
  const oracle =
    fogOpen && !multi && oracleCfg.enabled && size <= oracleCfg.maxBoard
      ? fogOracleUpdate(
          b,
          { turn, multi, rival: enemyRow, mine: self.army },
          oracleCfg,
        )
      : null;
  const oraclePaint = oracle ? fogOraclePaint(oracle, oracleCfg) : Infinity;
  // Swamp is visible through the fog, so the board's terrain mix is known even
  // before it is explored; archipelago-style rooms use their own aim threshold.
  let swampCells = 0;
  if (fogOpen)
    for (let i = 0; i < size; i++) if (swamp(tile[i])) swampCells++;
  const aimLead = swampCells >= size * fogCfg.swampShare ? fogCfg.aimLeadSwamp : fogCfg.aimLead;
  // Archipelago layer (see ./archipelago). Swamp-heavy rooms are a land race, not
  // an open front: the objective becomes the nearest unclaimed island while the
  // burst is live, deep-water swamp captures are capped, and a fully owned
  // island may raise a crown. Gated on the board's swamp share, never on the map
  // name, and off by default.
  const arch = archipelagoUpdate(
    b,
    {
      turn,
      tile,
      teams,
      myTeam,
      homes,
      homeDist,
      enemyDist,
      enemies,
      known: targets.length,
      fog: !clearSerial,
      multi,
    },
    archipelagoConfig(archOverrides()),
  );
  // Maze + fog gate. `leadCap` stands the layer down once the leaderboard says
  // the game is already won: on the weak-opponent corridor cells the layer's
  // expansion converts fast wins into 1000-tick timeouts, and those are not
  // wins. The layer is for the even and losing corridor games.
  // The `known` stand-down is measured information plus material: hand the frame
  // back once a rival crown is remembered *and* we are not behind on the
  // leaderboard army (see ./fog-maze `KNOWN_LEAD`). Stand down unconditionally
  // while `knownLead` is 0, and in a *clear* room, where the front planner and
  // `./serial` own the phase and this layer's corridor pricing is only a
  // residue: the material gate is a fog-room rule and leaving it on in the clear
  // room costs the clear mirror 14 wins.
  const knownMaterial =
    fogMazeCfg.knownLead <= 0 || clearSerial || enemyArmy <= 0
      ? true
      : self.army * 100 >= enemyArmy * fogMazeCfg.knownLead;
  const knownStandDown = fogMazeCfg.known && targets.length > 0 && knownMaterial;
  const mazeFogBase =
    mazeFogRoom &&
    fogMazeOpen(b, { multi, size, turn }, fogMazeCfg) &&
    !(fogMazeCfg.endTurn > 0 && turn >= fogMazeCfg.endTurn) &&
    !knownStandDown &&
    !(fogMazeCfg.landCap > 0 && enemyLand > 0 && self.land * 100 > enemyLand * fogMazeCfg.landCap) &&
    !(
      fogMazeCfg.leadCap > 0 &&
      turn >= fogMazeCfg.leadTurn &&
      enemyArmy > 0 &&
      self.army * 100 > enemyArmy * fogMazeCfg.leadCap
    );
  // Enemy economy gate (see ./fog-maze). The one measured regression of the
  // layer is an economy game: the rival turns its 43-48 corridor land into
  // twenty crowns while we hold two, so the layer hands the frame back as soon
  // as the rival's crown *income* (the leaderboard army delta of a non-growth
  // tick) says it owns `econ` crowns while we still hold at most `econOurs`.
  // Off at 0, and no state is allocated while it is off.
  const mazeFogEcon =
    mazeFogBase && fogMazeCfg.econ > 0
      ? fogMazeEconomy(b, { turn, enemyArmy }, fogMazeCfg)
      : null;
  const mazeFogBaseOpen = mazeFogBase && !fogMazeEconGate(mazeFogEcon, turn, fogMazeCfg);
  // Progress guard (see ./fog-maze). Off by default (`stall`, `landLead` and
  // `drop` are 0), and skipped entirely while they are so the layer's measured
  // path stays byte for byte. When it is on it hands the frame back to the
  // stock planner with a latched verdict: the border has nothing left to paint,
  // the layer has stopped converting ticks into land, or our land is being
  // eaten. Measured verdicts are in BOT3_MAZE.md.
  const mazeFogGuard =
    fogMazeCfg.stall > 0 ||
    fogMazeCfg.landLead > 0 ||
    fogMazeCfg.drop > 0 ||
    fogMazeCfg.behind > 0 ||
    fogMazeCfg.armyBehind > 0;
  const neutralFront = mazeFogBaseOpen && mazeFogGuard ? neutralBorder(b, me) : -1;
  const mazeFogProgress =
    mazeFogBaseOpen && mazeFogGuard
      ? fogMazeProgress(
          b,
          { turn, land: self.land, enemyLand, army: self.army, enemyArmy, neutralFront },
          fogMazeCfg,
        )
      : null;
  const mazeFogOpen = mazeFogBaseOpen && !mazeFogProgress?.stalled;
  // Paint cap (see ./fog-maze): `Infinity` unless the bundle is on, so the
  // shipped layer keeps its measured path byte for byte. The border count is
  // only walked while the cap is live.
  const paintCap =
    mazeFogOpen && fogMazeCfg.paint > 0
      ? fogMazePaintCap(fogMazeCfg, neutralBorder(b, me))
      : Infinity;
  // Hold the contact lane while a rival cell is visible (see ./fog-maze
  // `DEFAULT_AIM`): a corridor tick that paints a dead-end branch is worth less
  // than the lane the rival stack is standing in.
  const mazeFogAim = mazeFogOpen && fogMazeCfg.aim && enemies.length > 0;
  // Land-first layer (see ./land). Structurally swamp-heavy clear serial rooms
  // spend the serial tick on army concentration instead of land, and the exact
  // leaderboard land race says when that is the losing trade. Every field is
  // inert unless a `BOT3_LAND*` flag is set, so the shipped path stays byte for
  // byte.
  const landCfg = landConfig();
  const land = clearSerial
    ? landContext(
        b,
        {
          turn,
          multi,
          clearSerial,
          single,
          size,
          land: self.land,
          enemyLand,
          neutral: landCfg.landfirst ? neutralBorder(b, me) : 0,
        },
        landCfg,
      )
    : null;
  const fogAim =
    fogOpen &&
    fogCfg.aimFront &&
    !maze &&
    !targets.length &&
    self.army * 100 >= enemyArmy * aimLead;
  // Belief region for the hidden enemy home (see ./fog). `belief` also lets it
  // take over the objective field, so every advance rule (not just the column)
  // pushes at the far region. Keeping it off by default means the prior can
  // steer the column without moving every garrison off a crown.
  const beliefTargets =
    fogOpen && fogCfg.belief && !targets.length ? fogBeliefTargets(b, homes, fogCfg) : null;
  // Objective on a fogged corridor board: remembered crowns first (they are the
  // win condition), then the visible rival frontier plus the far anchors of the
  // passable tree (see ./fog-maze). Without it `goal` stays infinite and every
  // advance rule is dead. The layer itself stands down late (`endTurn`) and once
  // a rival crown is remembered, but the field has to stay: on a corridor there
  // is no `single` front planner to take over, so dropping it hands the endgame
  // back to own-merges.
  const mazeFogTargets =
    mazeFogRoom && !clearSerial && !targets.length
      ? fogMazeObjective(b, { homes, enemies }, fogMazeCfg).targets
      : null;
  // Multi-line corridor rooms: the sixteen orders have to walk *different*
  // branches instead of stacking into one corridor (see ./fog-maze).
  const mazeFogMulti =
    mazeFogRoom && multi && size <= fogMazeCfg.maxBoard && turn >= fogMazeCfg.startTurn;
  const mazeBranches =
    mazeFogMulti && fogMazeCfg.branches
      ? fogMazeObjective(b, { homes, enemies }, { ...fogMazeCfg, count: fogMazeCfg.branches })
          .targets
      : null;
  const branchDist =
    mazeBranches?.length && fogMazeCfg.branch ? distances(b, mazeBranches).dist : null;
  const objectives = arch.targets?.length
    ? arch.targets
    : single
      ? (rival?.crowns ?? [])
      : beliefTargets?.length
      ? beliefTargets
      : mazeFogTargets?.length
        ? mazeFogTargets
        : fogAim
          ? enemies
          : targets;
  const { dist: goal, queue } = distances(b, objectives);
  const heading = targets.length ? goal : enemies.length ? enemyDist : scouting;
  const required = assaultStrength(b, queue, goal, units, teams, myTeam);
  // `scout` only steers the fog column. It is the same belief field, priced the
  // same conservative way, so a column that reaches the far region can still
  // stage instead of walking a stack into an unseen garrison.
  const scoutTargets =
    fogOpen && (fogCfg.scout || fogCfg.raid) && !targets.length && !beliefTargets?.length
      ? fogBeliefTargets(b, homes, fogCfg)
      : null;
  const scout = scoutTargets?.length ? distances(b, scoutTargets) : null;
  const scoutRequired = scout ? assaultStrength(b, scout.queue, scout.dist, units, teams, myTeam) : null;
  const scoutReserve =
    scout && fogCfg.guess ? fogRequired(scoutRequired, scout.dist, fogCfg.guess) : scoutRequired;
  const { threat, immediate } = incomingStrength(b, enemies, units, teams, myTeam);
  const pressure = constructionPressure(b, units, teams, myTeam, enemyDist);
  const danger = homes.filter((i) => threat[i] > units[i]);
  const exposedHome =
    turn >= 38 && (homes.length <= 2 || (fogMazeCfg.defend && mazeFogRoom && !clearSerial && !multi))
      ? homes.find((i) => pressure(i) > units[i])
      : undefined;
  const defense = distances(b, danger, (j) => teams[j] === myTeam && !b.isolated[j]).dist;
  const fog =
    fogOpen || mazeFogOpen
      ? fogUpdate(b, { turn, multi, size, army: self.army, enemyArmy, danger: danger.length })
      : { active: false };
  const fogColumn = fog.active === true && (mazeFogOpen ? fogMazeCfg.column : fogCfg.column);
  const fogStrike = fogOpen && fogCfg.strike > 0 && turn >= fogCfg.strikeTurn ? fogCfg : null;
  // One corridor reserve, whichever layer owns the frame: on a maze the
  // reserve is the only thing pricing the steps the fog hides (./fog-maze).
  // Exact attack-mode selection (see ./fog `DEFAULT_MODE`). Off by default, so
  // the stock mode-2 push path is byte for byte; the window is the t100-300
  // exchange the endgame traces identify, not the opening or the mop-up.
  const fogModeOn =
    fogOpen && fogCfg.mode > 0 && turn >= fogCfg.modeTurn && turn <= fogCfg.modeUntil;
  // Clear-combat hybrid (see ./fog `DEFAULT_CLEARCOMBAT`).
  const fogClearCombatOn = fogOpen && fogCfg.clearCombat;
  const fogGuess = fogMaze ? fogMazeCfg.guess : fogCfg.guess;
  const fogReserve =
    fogColumn && (fogGuess || oracle)
      ? fogRequired(required, goal, fogOracleReserve(fogGuess, oracle, oracleCfg))
      : required;
  // Fog counter-raid (see ./fog `DEFAULT_COUNTER_TURN`). A visible heavy rival
  // stack committed into our half makes the crown it is walking at a sunk cost:
  // the relief layers were measured negative twice because the raider is
  // already adjacent on the tick before the crown falls. The same traces show
  // our lead stack is 100-416 while the rival's field army is away, so the
  // serial tick is spent marching the lead at the rear cell the raider left
  // behind (its supply line) and feeding it, instead of reinforcing the crown.
  // `null` keeps the shipped path byte for byte when the flag is off.
  const fogCounter =
    fogOpen && fogCfg.counter
      ? fogCounterUpdate(
          b,
          {
            turn,
            enemies,
            units,
            teams,
            myTeam,
            homes,
            homeDist,
            fog: b.fog,
            army: self.army,
            enemyArmy,
          },
          fogCfg,
        )
      : null;
  // Mobile crown reserve (see ./fog `DEFAULT_CROWNRESERVE`). While materially
  // ahead late and a visible rival stack sits near a crown, the counter column
  // is either held in place (mode 1) or re-aimed at the nearest crown (mode 2)
  // instead of running at the raider's rear. `null` is the shipped path.
  const fogReserveThreat =
    fogOpen && fogCfg.crownReserve > 0
      ? fogCrownReserve(
          { turn, enemies, units, homes, homeDist, fog: b.fog, army: self.army, enemyArmy },
          fogCfg,
        )
      : null;
  const fogCounterAim = fogCounter
    ? distances(
        b,
        fogCounter.rear >= 0 ? [fogCounter.rear] : fogBeliefTargets(b, homes, fogCfg),
      )
    : null;
  const fogCounterReserve =
    fogCounterAim && fogGuess
      ? fogRequired(required, fogCounterAim.dist, fogGuess)
      : required;
  const fogCounterFeed = fogCounter
    ? distances(b, [fogCounter.lead], (j) => !b.isolated[j]).dist
    : null;
  // Paint-before-advance on the open fog room (see ./fog `fogPaintCap`): the
  // column advance may only merge between our own cells while the border has
  // nothing left to paint. `Infinity` unless the knob is on, so the shipped path
  // stays byte for byte. The stops keep the cap off once the land race is won,
  // the board is swamp-heavy (swamp pays no income) or the phase is over: the
  // cap converts early merge ticks into land, and a leading empire needs its
  // concentration back. Land, army and turn are all exact reads.
  const paintWon =
    (fogCfg.paintLead > 0 && enemyLand > 0 && self.land * 100 > enemyLand * fogCfg.paintLead) ||
    (fogCfg.paintUntil > 0 && turn >= fogCfg.paintUntil) ||
    (fogCfg.paintSwamp > 0 && swampCells * 100 >= size * fogCfg.paintSwamp) ||
    (fogCfg.paintArmy > 0 && enemyArmy > 0 && self.army * 100 > enemyArmy * fogCfg.paintArmy);
  const fogPaint =
    fogColumn && fogCfg.paint > 0 && !paintWon
      ? fogPaintCap(fogCfg, neutralBorder(b, me))
      : Infinity;
  // A dead-even attrition on a compact serial room has to be converted by
  // concentration, not by more income; see ./closing for the diagnosis.
  // Land-first rooms hand the frame back to the land race: the funnel crosses
  // swamp instead of converting it, so the layer is asked for its verdict but
  // stays out of the frame (the state stays readable for diagnostics).
  const advance = advanceLayer(maze);
  // Late mop-up gate (see ./mfinish): the mirror's 1000-tick timeouts are a
  // symmetric attrition (army ratio ~1.0, 24-25 crowns each, nearest rival
  // crown 19-22 steps away), so the conversion rule in ./closing is the right
  // shape but its 1.35x army gate never opens there. While this layer is
  // active it hands ./closing a gate that only asks "parity or better", which
  // lets the funnel (single rolling column, no new crowns, feed the lead)
  // price the tick. Runtime state lives on the board for diagnostics.
  const mfinish = single
    ? mfinishUpdate(
        b,
        {
          turn,
          single,
          multi,
          fog: fogOpen,
          maze,
          mirror: b.shadow?.armed === true,
          closeSkip: Boolean(land?.closeSkip),
          army: self.army,
          enemyArmy: rival ? rival.player.army : 0,
          enemyCrowns: rival ? rival.crowns.length : 0,
          danger: danger.length,
        },
        mfinishConfig(),
      )
    : { active: false };
  const mfinishIn = mfinish.active === true;
  const closing = single
    ? closingUpdate(
        b,
        {
          turn,
          multi,
          size,
          army: self.army,
          enemyArmy: rival ? rival.player.army : 0,
          enemyCrowns: rival ? rival.crowns.length : 0,
          ourCrowns: homes.length,
          danger: danger.length,
        },
        mfinishIn
          ? closingConfig({
              enabled: true,
              startTurn: 0,
              minCrowns: 1,
              armyFloor: 0,
              crownLead: 0,
              pushTurn: mfinish.pushTurn,
              pushScale: mfinish.pushScale,
            })
          : land?.closeSkip
            ? closingConfig({ enabled: false })
            : undefined,
      )
    : { active: false };
  const closeIn = closing.active === true;
  // Finish layer: when an owned stack can provably take an enemy crown and
  // keep it, that ends the game and outranks every economy or frontier score.
  // It ships on only against the replayed relay planner: the strict shadow
  // streak (`board.shadow.armed`) is the proof that the opponent is that
  // planner, and the measured conversions are against it. The per-tick
  // prediction is not the gate, because relay's queue can be empty on a tick
  // while the layer stays armed. `BOT3_FINISH=0` disables the layer,
  // `BOT3_FINISH_ARM=0` drops the arm gate (A/B only), `board.finish = true`
  // forces it for one game. Multi-line play is untouched.
  const finishArmed = process.env.BOT3_FINISH_ARM === '0' || b.shadow?.armed === true;
  if (!multi && b.finish !== false && (b.finish === true || (finishEnabled() && finishArmed))) {
    const finish = planFinish(
      b,
      {
        turn,
        teams,
        myTeam,
        homes,
        targets,
        cut,
        threat,
        danger,
        teamByOwner,
        rivalTeam: rival ? (teamByOwner.get(rival.player.id) ?? 0) : 0,
      },
      finishOptions(),
    );
    if (finish.ok) {
      if (process.env.BOT3_FINISH_TRACE === '1')
        console.error(`[finish] t${turn} ${finish.from}->${finish.to} armed ${b.shadow?.armed}`);
      b.column = finish.to;
      b.columnTurn = turn;
      b.lastFrom[finish.to] = finish.from;
      b.lastMove[finish.to] = turn;
      if (shadow) shadowRecord(b, turn, [{ from: finish.from, to: finish.to }]);
      return [{ score: 3000, from: finish.from, to: finish.to, mode: 2 }];
    }
  }
  const mobileArmy = self.army - self.land;
  // Fog multi-line layer (see ./fog-multi): it prices the fog burst by the land
  // race and, when asked, hands the sixteen orders a focus objective while no
  // rival crown is known. Off by default, so nothing here changes the baseline.
  const fogMultiLayer = multi
    ? fogMultiUpdate(
        b,
        {
          turn,
          multi,
          size,
          fog: Boolean(b.fogMode ?? b.fog.includes(1)),
          homes,
          targets,
          enemies,
          army: self.army,
          land: self.land,
          enemyArmy,
          enemyLand,
        },
        fogMultiConfig(),
      )
    : null;
  // Multi-line rooms get their own economy and endgame scoring; see ./multi.
  // Off by default, so `BOT3_MULTI` unset keeps the byte-identical baseline.
  const multiLayer = multiUpdate(b, {
    turn,
    multi,
    size,
    units,
    teams,
    myTeam,
    targets,
    fogTargets:
      mazeFogMulti && fogMazeCfg.route && mazeBranches?.length
        ? mazeBranches
        : fogMultiLayer?.targets,
    fogBurst: fogMultiLayer?.burst,
    mobileArmy,
    army: self.army,
    enemyArmy,
    fog: Boolean(b.fogMode ?? b.fog.includes(1)),
  });
  // While closing, the empire funnels into its heaviest stack and that stack
  // pushes once it can pay for the remaining path (see ./closing). The lead has
  // to be chosen here, where the unit counts live.
  let closingLead = -1,
    closingLeadDist = null;
  const fogRaidRoom = fogOpen && fogCfg.raid && !closeIn;
  if (closeIn || fogColumn || fogRaidRoom) {
    let best = 0;
    for (let i = 0; i < size; i++) {
      if (teams[i] !== myTeam || b.isolated[i] || ownerOf(tile[i]) !== me) continue;
      if (units[i] > best) {
        best = units[i];
        closingLead = i;
      }
    }
    if (closingLead >= 0) closingLeadDist = distances(b, [closingLead], (j) => !b.isolated[j]).dist;
  }
  // Gather-then-raid doctrine (see ./fog). While no enemy crown is remembered,
  // the heaviest stack is held back and fed by the rest of the empire; once it
  // carries enough mass it drives at the belief region / remembered crown.
  const fogRaid = fogRaidRoom
    ? fogRaidUpdate(
        b,
        {
          turn,
          lead: closingLead,
          leadMass: closingLead >= 0 ? units[closingLead] : 0,
          mobileArmy,
          danger: danger.length,
        },
        fogCfg,
      )
    : { phase: 'idle', lead: -1, mass: 0, gather: false, resting: false };
  const raidOn = fogRaid.phase === 'gather' || fogRaid.phase === 'raid';
  const longFront = !multi && size >= 400;
  let route;
  if (longFront && !clearSerial && turn >= 44) {
    const unseen = scouts.filter((i) => b.lastSeen[i] === -1);
    const destinations = targets.length ? targets : unseen.length ? unseen : scouts;
    route = campaignRoute(b, destinations, units, teams, myTeam, Math.max(3, mobileArmy / 70));
  }
  let front;
  const anchorDist = single
    ? distances(
        b,
        anchors.filter((i) => teams[i] === myTeam),
        (j) => teams[j] === myTeam && !b.isolated[j],
      ).dist
    : null;
  if (single) {
    for (const i of borders) {
      for (const j of neighbors[i]) {
        if (tile[j] !== 201 && teams[j] !== myTeam)
          anchorDist[j] = Math.min(anchorDist[j], anchorDist[i] + 1);
      }
    }
  }
  const rivalCrowns = new Map();
  if (single)
    for (const i of targets) {
      const owner = ownerOf(b.memory[i]);
      rivalCrowns.set(owner, (rivalCrowns.get(owner) ?? 0) + 1);
    }
  const ffa = new Set(teamByOwner.values()).size > 2;
  const productiveTarget = ffa
    ? 5 + 2 * Math.max(0, ...rivalCrowns.values())
    : rival
      ? rival.crowns.length + Math.max(3, Math.ceil(rival.crowns.length * 0.35))
      : 5;
  const invest =
    single &&
    !closeIn &&
    (homes.length < productiveTarget || mobileArmy > homes.length * 240) &&
    (!danger.length || homes.length > 2);
  // Crown-founding horizon (see ./mcrown3): a crowned rival that already holds a
  // doom stack is an army race, so the 100 army a new crown costs is army the
  // deciding fight does not have. Clear single-line rooms only; `null` keeps
  // every other room on the inherited planner. The measured horizon opens
  // earlier on the open map families (Mediterranean apex +6 wins at 70 vs
  // 100; random is +2) but the swamp-heavy island rooms keep 100 (-3 at 60).
  const crown3TurnEnv = process.env.BOT3_MEDIT_CROWN3_TURN;
  const crown3 = single && !maze
    ? crown3Config(
        crown3TurnEnv === undefined || crown3TurnEnv === ''
          ? { turn: islandBoard ? 100 : 70 }
          : undefined,
      )
    : null;
  let rivalStack = 0;
  for (let i = 0; i < size; i++)
    if (teams[i] && teams[i] !== myTeam && !b.fog[i]) rivalStack = Math.max(rivalStack, units[i]);
  const crown3Ctx = { turn, rivalStack, mirror: b.shadow?.armed === true };
  let limit = single
    ? invest
      ? Math.max(productiveTarget, homes.length + 1)
      : Math.max(2, 1 + Math.floor(mobileArmy / 140))
    : Math.max(2, Math.min(longFront ? 12 : 32, 1 + Math.floor(mobileArmy / 185)));
  // Corridor crown ceiling (see ./maze `mazeCrown`): a maze has no productive
  // land beyond its corridor, so the mobile-army ceiling starves the only
  // income that compounds. Multi-line corridor rooms keep their own economy
  // (`./multi`, `./mazerush`) and are left untouched.
  if (maze && !multi) limit = Math.max(limit, mazeCrown(!clearSerial));
  // Fog crown economy (see ./fog `homes`/`econLand` and ENDGAME.md). A fogged
  // serial room has no `single` front planner, so the stock ceiling falls back
  // to one crown per ~185 mobile army and the rival's crown sprawl out-earns us
  // by an order of magnitude. A rival that sprawls (anti) shows a crown count in
  // the high single digits, while a tempo bot (the relay mirror) keeps two or
  // three for the whole duel.
  //
  // The measured shape of the gate changed once `fogBuild` (the 100-army rear
  // crown) was turned off: the ceiling itself is the win, and gating it costs
  // more than it protects (ENDGAME.md round 4). So `econLand <= 0` keeps the
  // raised ceiling on for every fog single-line room, while the economy can only
  // spend army through the ordinary `develop` path. `econTurn` and `econCrowns`
  // are still read, and a positive `econLand` restores the round-2 land gate for
  // A/B runs.
  let fogLandLead = 0;
  if (fogOpen && enemyLand > 0) {
    const ratio = self.land / enemyLand;
    if (fogCfg.econPeak) {
      const state = (b.fogLand ??= { peak: 0 });
      if (ratio > state.peak) state.peak = ratio;
      fogLandLead = state.peak;
    } else fogLandLead = ratio;
  }
  const fogEconomy =
    fogOpen &&
    turn >= fogCfg.econTurn &&
    targets.length >= fogCfg.econCrowns &&
    (fogCfg.econLand <= 0 || (enemyLand > 0 && fogLandLead >= fogCfg.econLand));
  // Corridor crown economy (see ./fog-maze). The maze layer stands down at
  // `endTurn` and its objective field is the only thing a fogged corridor keeps
  // after that, so the stock crown ceiling (one per ~185 mobile army, i.e. three
  // or four for a whole game) is what a corridor mirror stalls on: both seats sit
  // on three crowns and spend the tick merging. The open-map economy gate above
  // is priced off the land ratio, which a corridor mirror keeps at 1.0, so it
  // never opens there. This one is a room classification instead: an even land
  // race with no known crown on a corridor board is a duel, and a duel is where
  // income decides.
  const mazeEcon =
    mazeFogRoom &&
    !clearSerial &&
    turn >= fogMazeCfg.crownTurn &&
    !(!fogMazeCfg.crownKnown && targets.length) &&
    enemyLand > 0 &&
    Math.abs(self.land - enemyLand) * 100 <= enemyLand * fogMazeCfg.crownLand;
  // Corridor fog-economy ceiling (see ./fog-maze `DEFAULT_FOG_HOMES`): the open
  // fog economy is the gate a corridor opens while it is winning the land race,
  // and its 8-crown ceiling is what a crown sprawler out-compounds from a
  // smaller base. Multi-line corridors and every open room keep the open-room
  // ceiling, so only the fogged single-line corridor cell moves.
  if (fogEconomy && fogCfg.homes)
    limit = Math.max(
      limit,
      mazeFogRoom && !clearSerial && !multi ? fogMazeCfg.fogHomes || fogCfg.homes : fogCfg.homes,
    );
  if (mazeEcon && fogMazeCfg.crownHomes) limit = Math.max(limit, fogMazeCfg.crownHomes);
  // Late crown ceiling (see ./fog `DEFAULT_LATECEIL`). While we are materially
  // ahead late, a new crown is 100 army the deciding fight does not have and
  // one more cell in the cascade, so the ceiling freezes at what we already
  // hold and the army stays on the field. Exact reads only (leaderboard army
  // and our own crown count).
  if (
    fogOpen &&
    fogCfg.lateCeil &&
    turn >= fogCfg.lateCeilTurn &&
    (enemyArmy <= 0 || self.army >= enemyArmy * fogCfg.lateCeilRatio)
  ) {
    const frozen = Math.max(1, homes.length);
    if (process.env.BOT3_MEDIT_FOG_LATECEIL_TRACE && frozen < limit)
      console.error(
        `[lateceil] t${turn} army=${self.army} enemy=${enemyArmy} homes=${homes.length} limit=${limit}->${frozen}`,
      );
    limit = Math.min(limit, frozen);
  }
  // Island crowns (see ./land): a crown on a rear island is safe income on a
  // swamp-heavy archipelago room, and the stock ceiling is priced by mobile
  // army, not by what the map can support. Inert at 0.
  if (land?.homes) limit = Math.max(limit, land.homes);
  const develop =
    (!single || invest || homes.length <= 2 || turn % 12 < (longFront ? 6 : 5) || land?.develop) &&
    !closeIn;
  const backup = single && !longFront && !ffa && homes.length === 1 && enemyDist[homes[0]] <= 12;
  const buildingStart = clearSerial ? (backup ? 39 : 50) : 38;
  // Crown placement in a fogged multi-line room (see ./fog-multi `site`): a
  // site the rival's vision has never touched cannot be remembered as a target.
  // Off at 0 and only read in a fog multi room, so the shipped path stays byte
  // for byte.
  const fogSite = multi && !clearSerial ? fogMultiConfig().site : 0;
  const siteSpread = fogOpen ? fogCfg.spread : (land?.spread ?? 0);
  const site =
    develop &&
    turn >= buildingStart &&
    homes.length < limit &&
    siteAllowed(crown3, crown3Ctx)
      ? selectBuildSite(
          b,
          units,
          pressure,
          frontDist,
          homeDist,
          anchorDist,
          siteSpread,
          fogSite,
          enemyDist,
        )
      : -1;
  if (single) {
    const route = campaignRoute(b, objectives, units, teams, myTeam, Math.max(3, mobileArmy / 70));
    const rescue = rescueValues(b, teams, myTeam, units);
    front = {
      b,
      beforeBurstEnd,
      units,
      teams,
      myTeam,
      turn,
      goal,
      required,
      homeDist,
      immediate,
      cut,
      rescue,
      frontDist,
      route,
      homes,
      danger,
      site,
      self,
      rival,
      ffa,
      wide: longFront,
      anchorDist,
      defense,
      invest,
      backup,
      closing: closeIn,
      advance,
      push: closing.push ?? 1,
      lead: closingLead,
      leadDist: closingLeadDist,
      enemyDist,
      arch,
      land,
    };
  }
  const candidates = [];
  const propose = (score, from, to, mode = 2, build, send) => {
    if (score > 0) candidates.push({ score, from, to, mode, build, send });
  };
  for (let i = 0; i < size; i++) {
    if (ownerOf(tile[i]) !== me || b.isolated[i]) continue;
    const base = crown(tile[i]),
      critical = base || cut[i] > 20;
    const nearFight = enemyDist[i] < 5;
    // A new crown inside the old cluster is one raid away from a cascade: the
    // traced losses lose two or three crowns to a single stack. When the fog
    // spread rule is on, a site too close to an existing crown is refused.
    const tooClose = siteSpread > 0 && homeDist[i] < siteSpread;
    // Island crown (see ./archipelago): on a swamp-heavy room a crown is the
    // only income that compounds (+1/tick, swamp pays nothing), so a fully
    // owned island the rival cannot reach may raise one without waiting for
    // `develop`/`buildingStart` and without a 100-unit stack.
    const archCrown =
      Boolean(arch.crownIslands) && arch.island[i] >= 0 && arch.crownIslands[arch.island[i]] === 1;
    if (
      !base &&
      !swamp(tile[i]) &&
      !tooClose &&
      units[i] >= 50 &&
      (turn >= buildingStart || (archCrown && turn >= arch.crownTurn))
    ) {
      const city = anchor(tile[i]);
      // A safe upgrade gives a second crown immediately, even if the old
      // crown is under pressure. Otherwise a forced defence takes this tick.
      const safe = (city || !danger.length) && pressure(i) <= units[i] - 50;
      const outpost =
        single &&
        !closeIn &&
        anchorDist[i] >= 5 &&
        (cut[i] > 25 || units[i] >= 85) &&
        outpostAllowed(crown3, { ...crown3Ctx, enemyDist: enemyDist[i] });
      // `pressure` projects a seven-step hostile mass and is far too pessimistic
      // on a fogged small map (it reads 3000+ everywhere), so it would suppress
      // every build and leave the empire on two crowns for 1000 ticks. A fog
      // crown only needs to be out of the current line of contact. Off by
      // default (`DEFAULT_INVEST`): the 100-army rear crown competes with the
      // column for the serial tick and never pays back in the relay mirror.
      const fogBuild =
        (fogEconomy || mazeEcon) &&
        fogCfg.invest &&
        units[i] >= (mazeEcon ? fogMazeCfg.crownMass : 100) &&
        immediate[i] < units[i] &&
        homes.length < limit;
      if (
        (safe || fogBuild || archCrown) &&
        (develop || outpost || fogBuild || archCrown) &&
        (homes.length < limit || outpost || archCrown) &&
        (city || units[i] >= 100 || (cut[i] > 30 && nearFight) || outpost || archCrown)
      ) {
        const buildScore =
          archCrown && i === site
            ? Math.max(arch.crownScore, 675)
            : archCrown
              ? arch.crownScore
              : fogBuild
                ? fogCfg.investScore
                : i === site
                  ? invest
                    ? 675
                    : single
                      ? 403
                      : 360
                  : outpost
                    ? 420
                    : city
                      ? Math.max(195, land?.bank ?? 0)
                      : units[i] >= 100
                        ? Math.max(150, land?.bank ?? 0)
                        : 105;
        propose(
          backup && i === site
            ? 820
            : (land?.site && i === site ? Math.max(buildScore, land.site) : buildScore) -
                (nearFight && homes.length > 1 ? 82 : 0),
          i,
          i,
          2,
          city ? 'c' : 'b',
        );
      }
    }
    if (units[i] < 2) continue;
    for (const j of neighbors[i]) {
      if (tile[j] === 201 || (teams[j] === myTeam && ownerOf(tile[j]) !== me)) continue;
      const own = teams[j] === myTeam,
        hostile = teams[j] && !own;
      const strike = hostile && crown(tile[j]);
      const exposure = Math.max(
        0,
        ...neighbors[i]
          .filter((k) => k !== j && teams[k] && teams[k] !== myTeam && !b.isolated[k])
          .map((k) => units[k] - 1),
      );
      // What the rival can push back into `j` once we take it. Only cells the
      // fog actually shows are read, so this is a lower bound on the real
      // danger (see ./fog `DEFAULT_TARGETGUARD`).
      const targetExposure = Math.max(
        0,
        ...neighbors[j]
          .filter((k) => k !== i && !b.fog[k] && teams[k] && teams[k] !== myTeam && !b.isolated[k])
          .map((k) => units[k] - 1),
      );
      let mode = 2,
        send = units[i] - 1;
      // Capturing the threatening stack itself removes that approach.
      const intercept = hostile && send > units[j] && units[j] - 1 >= threat[i];
      const trade =
        hostile &&
        !base &&
        !strike &&
        exposedHome !== undefined &&
        homeDist[j] <= 4 &&
        units[j] >= Math.max(6, 0.5 * units[exposedHome]) &&
        units[j] - send <= units[exposedHome] + homeDist[j] &&
        exposure <= 1;
      const needed = intercept || trade ? exposure : threat[i];
      if (critical && needed > 1 && !(strike && send > units[j])) {
        const otherDefense = neighbors[i]
          .filter((k) => k !== j && tile[k] !== 201 && teams[k] !== myTeam)
          .reduce((sum, k) => sum + units[k] - 1, 0);
        const smart = Math.max(0, units[i] - 1 - otherDefense);
        if (units[i] - Math.min(send, smart) >= needed) {
          mode = 0;
          send = Math.min(send, smart);
        } else if (units[i] - Math.min(send, Math.floor(smart / 2)) >= needed) {
          mode = 1;
          send = Math.min(send, Math.floor(smart / 2));
        } else continue;
      }
      if (send <= 0) continue;
      // Exact attack-mode selection (see ./fog `DEFAULT_MODE`). The stock push
      // is mode 2 (`units - 1`), so the source keeps one unit while
      // `computePush` mode 0 would keep `defense + 1`. The layer replays the
      // engine for all three modes against the rival's best visible reply and
      // keeps the one that maximises our post-tick army + land; the emitted
      // `send` is the exact push of the chosen mode so every score below
      // (strike margin, march, requirement) stays honest. Every non-own attack
      // is priced: a neutral capture vacates the source exactly the same way.
      let fogModeDown = false;
      if (fogModeOn && !own) {
        const picked = fogModePick({
          config: fogCfg,
          turn,
          from: i,
          to: j,
          current: mode,
          exposure,
          size,
          tile,
          units,
          teams,
          isolated: b.isolated,
          neighbors,
          enemies,
          myTeam,
          land: fogCfg.modeLand,
          reply: fogCfg.modeReply,
        });
        if (picked) {
          mode = picked.mode;
          send = picked.push;
          fogModeDown = true;
          if (process.env.BOT3_MEDIT_FOG_MODE_TRACE)
            console.error(
              `[mode] t${turn} ${i}->${j} push=${picked.push} loss=${picked.loss} ` +
                `v=${picked.value} enemy=${units[j]} army=${units[i]} exposure=${exposure}`,
            );
        }
      }
      // Moving a guard off a choke to fund a rear site opens the same lane
      // as spending the guard on a castle. Moving toward the column can
      // still intercept it, or reinforce a threatened crown behind us.
      if (own && j === site && defense[j] >= defense[i] && pressure(i) > units[i] - send) continue;
      if (trade && send >= 4)
        propose(920 + Math.min(100, Math.min(units[j], send)), i, j, mode, undefined, send);
      if (!own && send <= units[j]) {
        if (front && hostile) propose(siegeValue(front, i, j, send), i, j, mode, undefined, send);
        continue;
      }
      const remaining = own ? send + units[j] : send - units[j];
      const opens = neighbors[j].filter((k) => tile[k] !== 201 && teams[k] !== myTeam).length;
      const support = neighbors[j].filter((k) => teams[k] === myTeam && !b.isolated[k]).length;
      if (front) {
        propose(
          evaluateFrontMove(front, {
            i,
            j,
            own,
            hostile,
            strike,
            send,
            remaining,
            support,
            exposure,
            intercept,
            base,
          }),
          i,
          j,
          mode,
          undefined,
          send,
        );
        continue;
      }
      let score = 0;
      if (!own) {
        score = beforeBurstEnd ? 62 : 32;
        // Land-first burst (see ./land): a neutral capture inside the 26..49
        // window pays one army per tick until turn 50, so on a swamp-heavy
        // board it outranks the own-merge marches that score on this path.
        if (land?.burst) score += land.burst;
        if (land?.capture && !hostile) score += land.capture;
        if (swamp(tile[j])) score -= beforeBurstEnd && turn < 49 ? 29 : 8;
        score += Math.min(3, opens) * 2 + Math.min(4, remaining - 1) * 1.3;
        if (hostile) score += 17 + Math.min(95, Math.sqrt(cut[j]) * 5);
        if (hostile && anchor(tile[j])) score += 80;
        if (strike) score += 2000;
        if (hostile && threat[i] && homeDist[j] <= 3) score += Math.min(130, units[j] * 3);
        if (neighbors[j].some((k) => teams[k] === myTeam && b.isolated[k])) score += 90;
        if (scouting[j] < scouting[i]) score += 6;
        if (enemyDist[j] < enemyDist[i] || goal[j] < goal[i]) score += 5;
        if (support > 1 && nearFight) score += 9;
        if (immediate[j] > remaining && !strike) score -= Math.min(52, remaining * 1.3);
      } else if (!b.isolated[j]) {
        if (frontDist[j] < frontDist[i]) score = 14 + Math.min(45, Math.sqrt(send) * 4);
        if (defense[j] < defense[i] && send >= 2)
          score = Math.max(score, 560 + Math.min(90, send * 2) - 10 * defense[j]);
        if (j === site && units[j] < (anchor(tile[j]) ? 50 : 100) && send >= 2)
          score = Math.max(score, 321 + Math.min(30, send / 3));
      }
      if (goal[j] < goal[i]) {
        const need = required[j] + (b.fog[j] ? 4 : 0) + Math.min(15, goal[j]);
        if (remaining >= need && (remaining >= goal[j] + 1 || goal[j] <= 2)) {
          const closeAttack = goal[j] <= 4 ? 145 : 0;
          score = Math.max(
            score,
            285 + closeAttack - Math.min(110, goal[j] * 5) + Math.min(20, (remaining - need) / 4),
          );
        } else if (turn >= 45 && send >= 4) {
          score = Math.max(
            score,
            48 + Math.min(62, Math.sqrt(send) * 4) - Math.min(18, goal[j]) + (hostile ? 8 : 0),
          );
        }
      }
      if (turn < (clearSerial ? 45 : 35) && goal[j] > 5 && own)
        score = Math.min(score, 44 + Math.min(send, 14));
      if (turn >= 40 && !strike && !b.isolated[j] && heading[j] < heading[i]) {
        // Gather while advancing. A stack that picks up the next garrison
        // can reach the front intact without a separate collection phase.
        const pickup = own ? Math.min(send, units[j] - 1) : 0;
        const mass = Math.max(0, remaining - immediate[j] * 0.75);
        const march =
          60 + Math.min(145, Math.sqrt(mass) * 8) + Math.min(55, pickup) - Math.min(32, heading[j]);
        if (send > 7 && mass > 5) score = Math.max(score, march);
      }
      if (route && route[j] < route[i] && send >= 12 && !b.isolated[j]) {
        const sameColumn = i === b.column && turn - b.columnTurn <= 3;
        const assemble = own ? Math.min(units[j] - 1, send) : 0;
        const safeMass = remaining - immediate[j] * 0.65;
        if (safeMass > 8) {
          const priority =
            150 +
            Math.min(145, Math.sqrt(safeMass) * 8) +
            Math.min(45, assemble) +
            (sameColumn ? 45 : 0) -
            Math.min(80, route[j] * 0.8);
          score = Math.max(score, priority);
        }
      }
      if (route && homes.length > 2 && own && defense[j] < defense[i] && defense[i] > 2)
        score = Math.min(score, 170);
      // Maze fog: on a corridor board a forward neutral capture is both income
      // and the only way to open vision, and the own-merge march term above is
      // otherwise what the tick is spent on (see ./fog-maze).
      if (
        mazeFogOpen &&
        fogMazeCfg.capture &&
        !own &&
        !hostile &&
        !strike &&
        ((fogMazeCfg.deep && !mazeFogAim) || goal[j] < goal[i])
      )
        score = Math.max(
          score,
          fogMazeCfg.capture +
            Math.min(60, Math.sqrt(send) * 6) -
            Math.min(40, (Number.isFinite(goal[j]) ? goal[j] : 40) * 2),
        );
      // Maze fog multi-line: walk the corridor branches instead of stacking all
      // sixteen orders into the same lane (see ./fog-maze).
      if (branchDist && fogMazeCfg.branch && !strike) {
        const closer = branchDist[j] < branchDist[i];
        if (!own && closer)
          score = Math.max(
            score,
            fogMazeCfg.branch +
              Math.min(60, Math.sqrt(send) * 6) -
              Math.min(40, (Number.isFinite(branchDist[j]) ? branchDist[j] : 40) * 2),
          );
        else if (own && closer && send >= 2) score = Math.max(score, fogMazeCfg.branch);
      }
      // Contact with the visible rival frontier: taking it is the only way the
      // fogged map shrinks. Scored as a bonus instead of an objective cell so
      // the column keeps walking the corridor behind it.
      if (mazeFogOpen && fogMazeCfg.harass && hostile && !strike && !base)
        score = Math.max(
          score,
          fogMazeCfg.harass + Math.min(60, Math.sqrt(send) * 6) - Math.min(30, enemyDist[j] * 3),
        );
      if (hostile && danger.length && homeDist[j] <= 4 && units[j] >= 8 && intercept)
        score = Math.max(score, 680 + Math.min(100, units[j]));
      // Clear-combat hybrid (see ./fog `DEFAULT_CLEARCOMBAT`). `./advance` is
      // only read by the clear front planner, so a fogged single-line room never
      // prices a capture at the merge band that rule was measured at. When a
      // visible hostile cell sits next to the source the tick is a real contact,
      // and the capture that walks the objective field down is priced with the
      // exact clear band. Nothing hidden is read: the source and its neighbours
      // are visible, and `goal` is the fog layer's own objective field.
      if (
        fogClearCombatOn &&
        !own &&
        !strike &&
        send > units[j] &&
        send >= advance.minSend &&
        immediate[j] < send &&
        goal[j] < goal[i] &&
        neighbors[i].some((k) => k !== j && teams[k] && teams[k] !== myTeam)
      )
        score = Math.max(
          score,
          advance.score - goal[j] * advance.slope + advance.delta + (goal[i] - goal[j]),
        );
      // Fog strike (see ./fog `DEFAULT_STRIKE`). A fogged serial room has no
      // front planner (`single` is clear-serial only), so a visible rival cell is
      // priced by the inherited generic rule (~60-150) while an internal merge is
      // priced at 200-250 by the march term. A stalled fog endgame therefore
      // spends every tick merging into its own territory (traced
      // `anti/fog/seed 4/seat 1`: 196 of 200 ticks from t200 on) with land, army
      // and the rival's crown count all frozen. A cell the stack provably takes
      // (`send > garrison`; otherwise the engine only trades army) is worth more
      // than any merge. Crowns keep their own +2000 above.
      if (
        fogStrike &&
        hostile &&
        !own &&
        !strike &&
        (mode === 2 || fogModeDown) &&
        !b.isolated[i] &&
        send > units[j]
      ) {
        const take = strikeScore(fogStrike, send, units[j]);
        // Lead bonus (see ./fog `DEFAULT_STRIKE_LEAD`): the strike lifts every
        // beatable rival cell to the same score, so a fogged empire trades on its
        // whole border and the captured cell is retaken from the one-unit source
        // the push left behind. The heaviest stack gets its own price on top so
        // the empire keeps feeding one axis instead of churning every frontier
        // cell; the rival's anchors are the only cells that end the game.
        const lead = i === closingLead && turn >= fogStrike.strikeLeadTurn ? fogStrike.strikeLead : 0;
        if (take > 0 && take + lead > 0)
          score = Math.max(score, take + lead + (anchor(tile[j]) ? 100 : 0));
      }
      // Fog column: the heaviest stack advances and attacks instead of merging
      // between its own cells, and rear garrisons funnel into it. `fogReserve`
      // prices the steps the fog hides, so the column stages instead of walking
      // a big stack into an ambush (see ./fog for the measured traces).
      if (fogColumn) {
        const aim = scout ? scout.dist : goal;
        const reserve = scout ? scoutReserve : fogReserve;
        if (i === closingLead) {
          const forward = aim[j] < aim[i] || (hostile && enemyDist[j] <= enemyDist[i]);
          if (
            fogCfg.expand &&
            !own &&
            !hostile &&
            !strike &&
            !b.isolated[j] &&
            send >= 2 &&
            (forward || heading[j] < heading[i])
          )
            score = Math.max(score, expandScore(send, heading[j]));
          if (forward && send > 1 && remaining >= reserve[i]) {
            // Paint cap: a forward column move onto our own cell is a merge and
            // buys no land. While the corridor frontier still has a neutral
            // cell, cap it under the capture term so the serial tick paints
            // (see ./fog-maze, `BOT3_MAZEFOG3`).
            let advance = own
              ? Math.min(columnAdvance(send, remaining), paintCap, fogPaint)
              : columnAdvance(send, remaining);
            // Fog oracle: refuse a dive the lead cannot pay for (a fogged step
            // may hold `density` units), and add a push when the rival's
            // interior is empty (see ./fog-oracle).
            if (fogOracleBlocked(oracle, b.fog[j] === 1, send, oracleCfg))
              advance = Math.min(advance, oracleCfg.blockScore);
            else if (fogOraclePush(oracle, send, oracleCfg)) advance += oracleCfg.pushScore;
            score = Math.max(score, advance);
          } else if (
            fogCfg.guard &&
            !forward &&
            enemyDist[i] >= 4 &&
            homeDist[i] > 2 &&
            homeDist[j] < homeDist[i] &&
            send >= 8
          )
            score = Math.max(score, guardScore(send));
        } else if (
          fogCfg.funnel &&
          closingLeadDist &&
          closingLeadDist[j] < closingLeadDist[i] &&
          enemyDist[i] >= 3 &&
          send >= 2
        ) {
          score = Math.max(score, funnelScore(own ? send + units[j] : send));
        }
      }
      // Gather-then-raid doctrine. `gather` holds the assembly point and pulls
      // the rest of the empire into it; `raid` drives the assembled stack at
      // the objective field. Both are additive with the fog column above; the
      // lead only keeps a real capture or a defence while it assembles.
      if (raidOn && closingLeadDist) {
        if (i === fogRaid.lead) {
          if (fogRaid.phase === 'raid') {
            const ahead = (scout ? scout.dist[j] < scout.dist[i] : goal[j] < goal[i]) ||
              (hostile && enemyDist[j] <= enemyDist[i]);
            const reserve = scout ? scoutReserve : fogReserve;
            if (ahead && send > 1 && remaining >= reserve[i])
              score = Math.max(score, RAID_SCORE + 100 + Math.min(120, Math.sqrt(remaining) * 6));
          } else if (!strike && !hostile) {
            score = 0;
          }
        } else if (
          own &&
          send >= 2 &&
          !crown(tile[i]) &&
          !danger.length &&
          closingLeadDist[j] < closingLeadDist[i]
        ) {
          score = Math.max(score, RAID_SCORE + Math.min(60, send * 2));
        }
      }
      // Counter-raid (see ./fog `DEFAULT_COUNTER_TURN`). The lead runs at the
      // rear cell while the empire feeds it, and the threatened crown is not
      // reinforced: the feed outranks the stock defence merge (560-740).
      // Mobile crown reserve (see ./fog `DEFAULT_CROWNRESERVE`): mode 1 holds
      // the column where it is while a visible stack sits near a crown (the
      // stock strike and defence rules still price the tick), mode 2 re-aims
      // it at the nearest crown instead of at the raider's rear.
      if (fogCounter) {
        const reserveHold = fogReserveThreat?.mode === 1;
        const counterAim = fogReserveThreat?.mode === 2 ? homeDist : fogCounterAim.dist;
        if (i === fogCounter.lead) {
          if (!reserveHold && counterAim[j] < counterAim[i] && send > 1 && remaining >= fogCounterReserve[i])
            score = Math.max(
              score,
              fogCfg.counterScore + Math.min(200, Math.sqrt(Math.max(0, remaining)) * 8),
            );
        } else if (own && send >= 2 && fogCounterFeed[j] < fogCounterFeed[i]) {
          score = Math.max(score, fogCfg.counterFeed + Math.min(60, send * 2));
        }
      }
      // A narrow advance is fragile when an adjacent enemy can take the
      // vacated connection. Independent routes and anchors avoid that risk.
      if (!own && support === 1 && !anchor(tile[i]) && exposure >= units[i] - send && !strike) score -= 180;
      // Defence-preserving merge (see ./fog `DEFAULT_GUARDMERGE`): the own-cell
      // merge band (560-740) outranks every frontier capture, and a merge out of
      // a border cell leaves it with fewer units than the visible rival next
      // door can push in one tick, i.e. it gifts the cell back in the same tick
      // the army walks away. `exposure` is exactly that rival push.
      const guardCtx = {
        turn,
        own,
        hostile,
        isolated: Boolean(b.isolated[j]),
        exposure,
        keep: units[i] - send,
        enemySource: enemyDist[i],
        enemyTarget: enemyDist[j],
      };
      const guardPenalty = fogGuardMerge(fogCfg, guardCtx) + fogGuardCapture(fogCfg, guardCtx);
      if (guardPenalty > 0) {
        score -= guardPenalty;
        if (process.env.BOT3_MEDIT_FOG_GUARDMERGE_TRACE)
          console.error(
            `[guardmerge] t${turn} ${i}->${j} keep=${guardCtx.keep} exposure=${exposure} ` +
              `push=${send} target=${units[j]} penalty=${guardPenalty}`,
          );
      }
      // Target-side guard (see ./fog `DEFAULT_TARGETGUARD`): the push moves into
      // the captured cell with `remaining` units, and a visible rival stack next
      // to that cell can retake it on its own next tick.
      const targetGuard = fogTargetGuard(fogCfg, {
        turn,
        own,
        strike,
        hold: remaining,
        exposure: targetExposure,
      });
      if (targetGuard > 0) {
        score -= targetGuard;
        if (process.env.BOT3_MEDIT_FOG_TARGETGUARD_TRACE)
          console.error(
            `[targetguard] t${turn} ${i}->${j} hold=${remaining} exposure=${targetExposure} ` +
              `strike=${strike} score=${score}`,
          );
      }
      // Paint before merging (see ./fog-oracle): while the leaderboard says the
      // board still has open neutral land, a plain move onto our own cell buys
      // no land, no income and no vision, so it may not outrank the capture next
      // door. Defence modes (0/1), strikes and the campaign route keep their
      // score: those are what a fogged empire has to keep paying for.
      if (own && mode === 2 && !strike && !(route && route[j] < route[i]))
        score = Math.min(score, oraclePaint);
      // Last crown (see ./fog-oracle): the crown count is read off the rival's
      // army growth, and once it is one, a remembered home is the whole game.
      // Opt-in: the ledger is primed at 1 by the spawn rule, so an unconfirmed
      // read would make this fire from the opening tick.
      if (oracleCfg.allIn && oracle?.lastCrown && targets.length && goal[j] < goal[i] && send >= 4)
        score = Math.max(score, oracleCfg.allInScore);
      if (b.lastFrom[i] === j && turn - b.lastMove[i] <= 4 && defense[j] >= defense[i] && !strike)
        score -= 110;
      // Water discipline (see ./archipelago): on a swamp-heavy board a swamp
      // capture that does not shorten the distance to the nearest unclaimed
      // plain cell pays no income, so it may not outrank the land capture next
      // door. Strikes and hostile captures keep their score.
      if (!own && !hostile && !strike && archipelagoWaterBlocked(arch, tile, i, j))
        score = Math.min(score, arch.waterCap);
      if (score > 0) propose(score, i, j, mode, undefined, send);
    }
  }
  if (front) searchCampaign(front, candidates);
  // Cut economics layer (see ./cut): windfall timing, articulation pricing and
  // fortifying our own chokepoints. Off by default; one hook, no state. The one
  // exception is the clear corridor, where `./mazeSever` turns on the
  // articulation valuation (`cutValue`): the whole board is visible and the
  // empire is a tree, so a takeable rival cell is a subtree that halves and then
  // decays, while `./mazeStrike` lifts every takeable cell to the same price and
  // cannot choose between them.
  const severCfg = maze && !multi && clearSerial ? mazeSever() : null;
  const cutCfg = cutConfig();
  if (severCfg) cutCfg.value = { ...cutCfg.value, ...severCfg };
  cutApply(
    cutUpdate({ b, size, turn, multi, teams, units, cut, myTeam }, cutCfg),
    {
      b,
      size,
      turn,
      multi,
      teams,
      units,
      cut,
      homes,
      myTeam,
      pressure,
      enemyDist,
      fog: !clearSerial,
      closing: closeIn,
      // Exact material reads: the cell sums are only what we can see in a fog
      // room, and the rescue gate is a positional question, so use the
      // leaderboard numbers.
      army: self.army,
      rivalArmy: enemyArmy,
      land: self.land,
      rivalLand: enemyLand,
    },
    candidates,
  );
  // Upstream reinforcement pricing: a small deposit into an own stack is far
  // less valuable than a full-stack move, a recently reversed lane is noise,
  // and reconnecting a large pocket can recover its whole garrison at once.
  if (turn >= 50 && !(clearSerial && longFront)) {
    const forceScale = Math.max(10, Math.sqrt(mobileArmy));
    for (const op of candidates) {
      if (op.build) continue;
      const i = op.from,
        j = op.to;
      if (teams[j] === myTeam && !danger.includes(j)) {
        const send = op.send;
        if (!send) continue;
        const fraction = send / Math.max(1, units[j] + send);
        const cost = anchor(tile[j]) ? 50 : 100;
        if (fraction < 0.2 && !(j === site && units[j] < cost && units[j] + send >= cost))
          op.score *= 0.2 + 3 * fraction;
        if (b.lastFrom[i] === j && turn - b.lastMove[i] <= 8) op.score -= 260;
      } else if (teams[j] !== myTeam && !crown(tile[j])) {
        const rescue = front?.rescue[j] ?? 0;
        if (rescue > forceScale * 2 && op.send > units[j] && (homes.length > 1 || !danger.length))
          op.score = Math.max(op.score, 780 + Math.min(900, (340 * rescue) / forceScale));
      }
    }
  }
  if (multiLayer) applyMulti(multiLayer, { tile, teams, units, neighbors, myTeam, frontDist }, candidates);
  if (mshapeLayer) applyMshape(mshapeLayer, { tile, teams, units, neighbors, myTeam }, candidates);
  if (mhalfLayer) applyMhalf(mhalfLayer, { tile, teams, units, neighbors, myTeam }, candidates);
  // Corridor multi-line layer (see ./mazerush): lane pump / junction hold /
  // branch seal scores. Gated on `isMazeBoard && multi` inside `mazerushUpdate`.
  if (mazerushLayer)
    applyMazerush(mazerushLayer, { b, tile, teams, units, neighbors, myTeam }, candidates);
  // Geometry-gated crown bank (see ./bankgate, round 19) and the fog-only
  // variant (see ./mcrown2 `BOT3_FOGBANK`). Both run last so the redirect of a
  // rear merge survives every other score layer: the army is already moving and
  // the only decision left is whether it walks to the ring or to the bank.
  if (bankgateLayer)
    applyBankgate(bankgateLayer, { tile, teams, units, neighbors, myTeam, frontDist }, candidates);
  if (mcrown2Layer)
    applyMcrown2(mcrown2Layer, { tile, teams, units, neighbors, myTeam, frontDist }, candidates);
  // Grass-fog reaction layer (see ./foggrass): the ring hold and the counter
  // capture are candidate-level, so they run with the other score layers.
  if (foggrassLayer)
    applyFoggrass(foggrassLayer, { tile, teams, units, neighbors, myTeam, me }, candidates);
  // Self-play-tuned multi-line evaluation (see ./mtune). Rounds 15/16 each moved
  // one rule; this layer moves the whole set of score bands from one blob, so a
  // search can tune capture/hostile/merge/defence prices together. Off by
  // default; scores only, no candidate is created or dropped.
  const mtuneLayer = mtuneCfg.enabled
    ? mtuneUpdate(b, { b, turn, multi, size, tile, teams, units, neighbors, myTeam, targets })
    : null;
  if (mtuneLayer)
    applyMtune(mtuneLayer, { tile, teams, units, neighbors, myTeam, hop: mhalfLayer?.hop }, candidates);
  // Shadow pricing: the scores of the existing candidates move, and the
  // prediction also creates the candidates re-ranking cannot produce (see
  // ./shadow: an approach step toward its next objective, the counter-capture
  // of the tile it abandons, a reinforcement it cannot invalidate).
  const shadowCtx = shadow ? shadowContest(shadow, b, turn, b.me - 1) : null;
  if (shadowCtx) {
    for (const op of candidates) op.score += shadowAdjust(shadowCtx, b, op);
    shadowPlan(shadowCtx, b, turn, candidates);
    // A vetoed order is validated after relay's already landed and would be
    // spent for nothing; the single serial slot goes to the next best order.
    // If every candidate is vetoed, keep them: an idle tick is worse.
    const kept = candidates.filter((op) => !op.veto);
    if (kept.length && kept.length !== candidates.length)
      candidates.splice(0, candidates.length, ...kept);
  }
  // Serial arbitration (see ./serial). One order per tick means this sort
  // decides the whole game: the stock scores prefer a marching merge over a
  // paint, which is the wrong trade while the burst turns every plain cell into
  // +1 army per tick, and a one-cell-wide frontier is one capture away from
  // halving half the empire. The layer only re-scores candidates the planner
  // built; it never invents an order the planner would consider illegal.
  const serialCfg = serialConfig();
  const serialOn =
    serialCfg.enabled &&
    !multi &&
    size <= serialCfg.maxBoard &&
    !maze &&
    (fogRoom ? serialCfg.fog : serialCfg.clear);
  if (serialOn)
    applySerial(
      serialCfg,
      {
        b,
        turn,
        tile,
        units,
        mine: me,
        homes,
        fog: fogRoom,
        // Strict-shadow arming is the only proof available to the planner that
        // the rival is *this* planner (see ./shadow): anti shares relay's
        // opening but never reaches the 28-frame streak, so a mirror-only rule
        // stays inert in every non-mirror room. See MIRROR.md.
        mirror: b.shadow?.armed === true,
      },
      candidates,
    );
  // Corridor strike pricing (see ./maze `mazeStrike`). A clear corridor has no
  // `./serial` (it stands down on a maze) and no front planner before
  // `SINGLE_FROM`, so the inherited generic path is the only thing pricing the
  // serial tick, and there an own merge (60-250 through the march term) outbids
  // the ~60-150 capture band: the stack walks past a cell it provably takes and
  // spends the tick merging. The whole board is visible on this cell, so
  // `send > units[j]` is an exact "the stack takes this cell", and that trade
  // is worth more than any merge: it is land for us, the rival's lost garrison
  // and one fewer cell producing for it. Measured in BOT3_MAZE.md; 0 = off.
  const mazeStrikeScore =
    maze && !multi
      ? clearSerial
        ? mazeStrike(self.land, enemyLand)
        : fogMazeOpen && turn >= fogMazeCfg.strikeTurn
          ? fogMazeStrike(self.land, enemyLand, fogMazeCfg)
          : 0
      : 0;
  if (mazeStrikeScore > 0 && !single) {
    for (const op of candidates) {
      if (op.build) continue;
      const j = op.to;
      if (teams[j] === 0 || teams[j] === myTeam) continue;
      const send = op.send ?? units[op.from] - 1;
      if (send <= units[j]) continue;
      const score =
        mazeStrikeScore + Math.min(60, Math.sqrt(send) * 6) + Math.min(40, (send - units[j]) * 2);
      if (op.score < score) op.score = score;
    }
  }
  // Corridor duel (see ./maze `mazeDuel`): with our column provably heavier
  // than the rival's heaviest stack, walk it onto that stack instead of into
  // another empty branch. Every step of the approach is priced, because the
  // exchange only happens once the two columns meet and the engine only awards
  // the cell to a strictly stronger push. The range gate is what keeps it a
  // midgame trade instead of a cross-board chase.
  const duelCfg = maze && !multi && clearSerial && !single ? mazeDuel() : null;
  const duel = duelCfg && !(duelCfg.until > 0 && turn >= duelCfg.until) ? duelCfg : null;
  if (duel) {
    let foe = -1;
    for (const i of enemies) if (foe < 0 || units[i] > units[foe]) foe = i;
    if (foe >= 0) {
      const foeDist = distances(b, [foe]).dist;
      const need = units[foe] * duel.margin;
      for (const op of candidates) {
        if (op.build) continue;
        if (foeDist[op.from] > duel.near) continue;
        const send = op.send ?? units[op.from] - 1;
        if (send < need) continue;
        if (teams[op.to] !== 0 && teams[op.to] !== myTeam && send <= units[op.to]) continue;
        if (!(foeDist[op.to] < foeDist[op.from])) continue;
        const score = duel.score + Math.min(60, Math.sqrt(send) * 6);
        if (op.score < score) op.score = score;
      }
    }
  }
  // Deterministic near-tie perturbation (see ./medfog-tie). The layer is off by
  // default, so outside its gate this branch is the shipped
  // `candidates.sort` with no extra work.
  // `MEDIT_FOG_OPENING_TIE` on its own does not touch this sort.
  if (medTieGate && medTieCfg.variant > 0) {
    const tieCtx = { teams, myTeam, cols: b.cols, homeDist };
    // `MEDIT_FOG_TIE_TRACE=1` prints every frame where the bias changes which
    // candidate takes the serial tick, which is the only thing it can change.
    const trace = process.env.MEDIT_FOG_TIE_TRACE === '1' && candidates.length > 0;
    const plain = trace
      ? candidates.reduce((best, op) => (op.score > best.score ? op : best), candidates[0])
      : null;
    medfogTieOrder(medTieCfg, tieCtx, candidates);
    if (trace && candidates[0] !== plain) {
      const head = candidates[0];
      console.error(
        `[medfog-tie] t${turn} v${medTieCfg.variant} ${plain.from}->${plain.to}` +
          ` (${plain.score.toFixed(1)}) -> ${head.from}->${head.to} (${head.score.toFixed(1)})`,
      );
    }
  } else candidates.sort((a, c) => c.score - a.score);
  // Candidate dump for endgame diagnosis (see CLEAR.md): `BOT3_TRACE_CAND=<tick>`
  // (any non-numeric value = every tick) prints the phase state and the
  // candidate band per category, which is how the "own merges outrank every
  // capture" deadlock was found. Off unless the variable is set.
  if (process.env.BOT3_TRACE_CAND) {
    const at = Number(process.env.BOT3_TRACE_CAND);
    if (!Number.isFinite(at) || turn === at) {
      const label = (op) => {
        if (op.build) return `build:${op.build}`;
        const own = front?.teams[op.to] === front?.myTeam;
        const hostile = front?.teams[op.to] && !own;
        return (
          `${own ? 'own' : hostile ? 'enemy' : 'neutral'}:goal=${goal[op.to]}/${goal[op.from]}` +
          ` send=${op.send} req=${required[op.to]} u=${units[op.to]} imm=${immediate[op.to]}`
        );
      };
      console.error(
        `[cand] t${turn} single=${single} closeIn=${closeIn} invest=${invest} ` +
          `limit=${limit} site=${site} lead=${closingLead} push=${closing.push} ` +
          `crowns=${homes.length}/${rival ? rival.crowns.length : 0} ` +
          `army=${self.army}/${enemyArmy}`,
      );
      for (const op of candidates.slice(0, 8))
        console.error(`[cand]   ${op.score.toFixed(1)} ${op.from}->${op.to} ${label(op)}`);
      for (const kind of ['neutral', 'enemy', 'own', 'build']) {
        const best = candidates.filter((op) => label(op).startsWith(kind)).slice(0, 2);
        for (const op of best)
          console.error(`[best:${kind}] ${op.score.toFixed(1)} ${op.from}->${op.to} ${label(op)}`);
      }
    }
  }
  // Serial two-ply search (see ./serply). A clear single-line room resolves one
  // order per player per tick, so the rival's predicted order (`./shadow`, armed)
  // and ours interact *within* the tick. The layer simulates that tick exactly
  // and promotes a different candidate only past a measured margin; it reorders
  // the list, so the planner's own `take()` loop still emits the order and every
  // side effect stays as it was. Off by default.
  const serplyCfg = serplyConfig();
  if (serplyCfg.enabled && !multi && clearSerial && !maze && shadow?.armed === true) {
    const pick = serplyChoose({ b, turn, candidates, pred: shadow, config: serplyCfg });
    if (pick > 0) candidates.unshift(candidates.splice(pick, 1)[0]);
  }
  // Deep serial search against the rival's *real* next planner move (see
  // ./serply2). Same gate as ./serply, but every tick after the first is priced
  // with a replay of relay's own planner on the simulated board instead of a
  // symmetric rollout. Off by default.
  const serply2Cfg = serply2Config();
  if (serply2Cfg.enabled && !multi && clearSerial && !maze && shadow?.armed === true) {
    const pick = serply2Choose({ b, turn, candidates, pred: shadow, leaderboard, config: serply2Cfg });
    if (pick > 0) candidates.unshift(candidates.splice(pick, 1)[0]);
  }
  // Two-tick exact search (see ./m2ply). `msim` replays tick + 1 for a bounded
  // set of order shapes the planner cannot supply itself (lateral frontier
  // merges, multi-feed into one cell, a halved second front) and tick + 2 for a
  // fixed rollout, against relay's batch predicted by replaying its own planner
  // on the simulated board. The winner replaces the planner's set only by a
  // measured margin, and is emitted verbatim: it is a legal, leftover-free batch
  // that the greedy matching loop below cannot express (a duplicate target). The
  // maze lane guard lives inside that loop, so the search stands down while it
  // is active.
  const twoPly = twoPlyConfig();
  const laneGuard = maze && (LANE || (mazeFogOpen && fogMazeCfg.lane));
  const supplyCtx = multi && !fogRoom && !laneGuard && enemyRow && leaderboard.length === 2 && {
    board: b, homes, enemies, homeDist, enemyDist, frontDist, cut, units, teams, myTeam, rival: enemyRow.id,
    rivalArmy: enemyArmy, army: self.army, land: self.land, rivalLand: enemyLand,
    prediction: mqPred?.armed ? mqPred.ops : null, slots: mshapeLayer?.slots ?? 16, turn,
  };
  function finishBatch(batch) {
    const guarded = supplyCtx && supplyDefense(supplyCtx, batch, candidates);
    const result = guarded || batch;
    for (const op of result) {
      if (op.build) continue;
      b.lastFrom[op.to] = op.from;
      b.lastMove[op.to] = turn;
      if (maze) recordLane(b, op.from, op.to);
    }
    if (mqPred) queueRecord(b, turn, result);
    return result;
  }
  if (
    twoPly.enabled &&
    multi &&
    mqPred?.armed &&
    !laneGuard &&
    !mshapeLayer?.config.fan &&
    !mhalfLayer?.config.retain
  ) {
    const picked = twoPlyChoose({
      b,
      turn,
      candidates,
      pred: mqPred,
      slots: mshapeLayer ? mshapeLayer.slots : 16,
      config: twoPly,
      units,
      teams,
      myTeam,
    });
    if (picked) {
      // The crown bank is additive: the search decides the exchange, the layer
      // still delivers its rear merges and its build on the same tick.
      if (bankgateLayer)
        for (const op of bankgateOrders(
          bankgateLayer,
          { tile, teams, units, neighbors, frontDist, myTeam },
          picked,
        ))
          picked.push(op);
      if (mcrown2Layer)
        for (const op of mcrown2Orders(
          mcrown2Layer,
          { tile, teams, units, neighbors, frontDist, myTeam },
          picked,
        ))
          picked.push(op);
      if (mazerushLayer)
        for (const op of mazerushOrders(
          mazerushLayer,
          { b, tile, teams, units, neighbors, myTeam },
          picked,
        ))
          picked.push(op);
      if (foggrassLayer)
        for (const op of foggrassOrders(
          foggrassLayer,
          { tile, teams, units, neighbors, myTeam, me },
          picked,
        ))
          picked.push(op);
      return finishBatch(picked);
    }
  }
  const used = new Set(),
    orders = [];
  // Maze lane discipline: do not spend consecutive ticks on the same corridor
  // edge (or its reverse) unless the move is a real cut, capture or defence.
  const take = (op) => {
    if (used.has(op.from) || used.has(op.to)) return false;
    if (maze && (LANE || (mazeFogOpen && fogMazeCfg.lane)) && !op.build) {
      const i = op.from,
        j = op.to;
      const hostile = teams[j] && teams[j] !== myTeam;
      const forward = goal[j] < goal[i] || (front ? front.route[j] < front.route[i] : false);
      const emergency =
        (hostile && (crown(tile[j]) || (units[j] >= 16 && units[i] - 1 > units[j]))) ||
        (teams[j] === myTeam && (immediate[j] >= units[j] || (danger.length > 0 && defense[j] <= 1)));
      if (laneBlocked(b, i, j, turn, forward, emergency)) return false;
    }
    used.add(op.from);
    used.add(op.to);
    orders.push(op);
    if (!op.build && !supplyCtx) {
      if (!multi) {
        b.column = op.to;
        b.columnTurn = turn;
      }
      b.lastFrom[op.to] = op.from;
      b.lastMove[op.to] = turn;
      if (maze) recordLane(b, op.from, op.to);
    }
    return true;
  };
  // The rules allow one order per non-empty front per tick and neither the
  // engine nor the server caps the queue, so the cap is `./mshape`'s to lift.
  const multiSlots = mshapeLayer ? mshapeLayer.slots : 16;
  for (const op of candidates) {
    if (take(op) && (!multi || orders.length >= multiSlots)) break;
  }
  // Unlimited fronts (see ./mshape): one cell may take two different neutral
  // neighbours in the same tick when both pushes are halved.
  if (mshapeLayer && multi) {
    for (const op of applyFan(mshapeLayer, { tile, teams, units, neighbors }, orders)) orders.push(op);
  }
  // Crown bank (see ./mcrown2): the gather merges and the city/crown build are
  // appended after the planner's matching loop, because the engine runs several
  // moves into one cell per tick while `take()` allows one order per target.
  if (mcrown2Layer) {
    for (const op of mcrown2Orders(
      mcrown2Layer,
      { tile, teams, units, neighbors, frontDist, myTeam },
      orders,
    ))
      orders.push(op);
  }
  // Rolling garrison (see ./mhalf): a capture keeps half its stack when the
  // halved push still takes the cell and the source keeps enough army to fire
  // again next tick, so a fork stays actable instead of being drained to one.
  if (mhalfLayer && multi) applyMhalfModes(mhalfLayer, { tile, teams, units, neighbors, myTeam }, orders);
  // Corridor multi-feed (see ./mazerush): append the remaining own merges into
  // a ring cell after the matching loop. The engine runs several moves into one
  // cell per tick, so this is the only way a corridor front is armed faster than
  // one army per tick.
  if (mazerushLayer && multi) {
    for (const op of mazerushOrders(
      mazerushLayer,
      { b, tile, teams, units, neighbors, myTeam },
      orders,
    ))
      orders.push(op);
  }
  // Crown bank (see ./bankgate): the gather merges and the city/crown build are
  // appended after the planner's matching loop, because the engine runs several
  // moves into one cell per tick while `take()` allows one order per target.
  if (bankgateLayer) {
    for (const op of bankgateOrders(
      bankgateLayer,
      { tile, teams, units, neighbors, frontDist, myTeam },
      orders,
    ))
      orders.push(op);
  }
  // Grass-fog counter-captures (see ./foggrass): appended after the matching
  // loop so the reaction to a rival all-in push cannot lose the slot.
  if (foggrassLayer) {
    for (const op of foggrassOrders(
      foggrassLayer,
      { tile, teams, units, neighbors, myTeam, me },
      orders,
    ))
      orders.push(op);
  }
  // A fully blocked frame must not idle: keep the previous behaviour when no
  // lane passed the guard (the cooldown expires within four ticks).
  if (maze && !orders.length && candidates.length) take(candidates[0]);
  if (supplyCtx) return finishBatch(orders);
  if (shadow) shadowRecord(b, turn, orders);
  if (mqPred) queueRecord(b, turn, orders);
  return orders;
}

module.exports = { createBoard, chooseOrders };
