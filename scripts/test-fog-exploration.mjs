import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { GameEngine } from '../dist/game-engine.js';
import { computeTeamVisibility, FogVision } from '../dist/game-engine/fog-vision.js';
import { buildFullVisionArrays } from '../dist/game-engine/map-encoding.js';
import { decodeRpl } from '../dist/rpl.js';

const grid = (rows, cols, value) => Array.from({ length: rows }, () => Array(cols).fill(value));
const context = vm.createContext({});
vm.runInContext(readFileSync('static/main/replay-binary.js', 'utf8'), context);

for (const mode of ['normal', 'explored']) {
  const territoryBoard = {
    n: 5,
    m: 5,
    gridType: grid(5, 5, 0),
    owner: grid(5, 5, 0),
    armyCnt: grid(5, 5, 0),
    isolated: grid(5, 5, false),
    isolatedAge: grid(5, 5, 0),
  };
  const vision = new FogVision(mode, 25, [1, 2, 3]);
  const history = new Map();
  const getSnapshot = (team = 1) => vision.snapshot(team, buildFullVisionArrays(territoryBoard));
  const target = 13;
  const neverSeen = 24;
  const snapshots = [];
  const check = (turn, fog, color) => {
    vision.advance(territoryBoard);
    vision.recordTimeline(history, turn, () => true);
    const snapshot = getSnapshot();
    snapshots[turn] = snapshot;
    assert.equal(snapshot.fog[target], fog);
    assert.equal(snapshot.fog_color[target], color);
    assert.equal(snapshot.fog[neverSeen], mode === 'normal' ? 2 : 1);
    assert.equal(snapshot.fog_color[neverSeen], 0);
    if (fog) {
      assert.equal(snapshot.grid_type[target], 200);
      assert.equal(snapshot.army_cnt[target], 0);
      assert.equal(snapshot.isolated[target], 0);
    }
  };
  territoryBoard.owner[2][2] = 1;
  territoryBoard.owner[2][3] = 2;
  territoryBoard.owner[4][4] = 3;
  territoryBoard.armyCnt[2][3] = 99;
  territoryBoard.isolated[2][3] = true;
  check(0, 0, 2);
  vision.observeTerritoryLoss(target, 1, 3);
  territoryBoard.isolated[2][2] = true;
  check(1, 1, 2);
  vision.observeTerritoryLoss(target, 1, 3);
  territoryBoard.owner[2][3] = 3;
  territoryBoard.gridType[2][3] = -1;
  territoryBoard.owner[0][0] = 1;
  check(2, 1, 2);
  vision.invalidateSnapshots();
  assert.equal(Object.hasOwn(getSnapshot(0), 'fog_color'), false);
  assert.equal(getSnapshot().fog_color[target], 2);
  territoryBoard.isolated[2][2] = false;
  check(3, 0, 3);
  territoryBoard.owner[2][3] = 0;
  territoryBoard.gridType[2][3] = 0;
  territoryBoard.armyCnt[2][3] = 0;
  check(4, 0, 0);
  territoryBoard.isolated[2][2] = true;
  check(5, 1, 0);
  const recorded = history.get(1);
  assert.deepEqual(recorded.colors.get(target), [0, 2, 3, 3, 4, 0]);
  assert.equal(recorded.colors.has(neverSeen), false);
  for (const turn of [2, 0, 5, 3, 1, 4, 2]) {
    assert.equal(context.replayFogAt(recorded, mode, target, turn), snapshots[turn].fog[target]);
    assert.equal(
      context.replayMemoryAt(recorded.colors.get(target), turn),
      snapshots[turn].fog_color[target],
    );
  }
}

const visibilityBoard = {
  n: 7,
  m: 7,
  owner: grid(7, 7, 0),
  isolated: grid(7, 7, false),
  gridType: grid(7, 7, 0),
};
visibilityBoard.owner[3][3] = 1;
visibilityBoard.gridType[3][3] = -2;
visibilityBoard.owner[1][1] = 2;
visibilityBoard.gridType[1][1] = -1;
visibilityBoard.owner[0][6] = 3;
visibilityBoard.gridType[0][6] = -1;
visibilityBoard.isolated[0][6] = true;
const visibility = new Uint8Array(49);
visibilityBoard.owner[1][1] = 0;
visibilityBoard.gridType[1][1] = 0;
computeTeamVisibility(visibilityBoard, [1, 1, 2], new Map([[1, visibility]]));
for (let row = 1; row <= 5; row += 1) {
  for (let col = 1; col <= 5; col += 1) assert.equal(visibility[row * 7 + col], 1);
}
assert.equal(visibility[0], 0, 'a building view is exactly 5x5');
assert.equal(visibility[6], 0, 'a building view is exactly 5x5');
assert.equal(visibility[0 * 7 + 6], 0, 'an enemy building does not provide this team vision');
visibilityBoard.owner[1][1] = 2;
visibilityBoard.gridType[1][1] = -1;
computeTeamVisibility(visibilityBoard, [1, 1, 2], new Map([[1, visibility]]));
assert.equal(visibility[0], 1, 'teammate buildings contribute to the shared union');
visibilityBoard.owner[3][3] = 0;
visibilityBoard.gridType[3][3] = 0;
visibilityBoard.owner[0][6] = 0;
visibilityBoard.gridType[0][6] = 0;
visibilityBoard.owner[1][1] = 0;
visibilityBoard.gridType[1][1] = 0;
visibilityBoard.owner[3][3] = 1;
computeTeamVisibility(visibilityBoard, [1, 1, 2], new Map([[1, visibility]]));
assert.equal(visibility[2 * 7 + 2], 1, 'an ordinary cell provides a 3x3 view');
assert.equal(visibility[1 * 7 + 1], 0, 'an ordinary cell does not provide a 5x5 view');
visibilityBoard.owner[3][3] = 0;
visibilityBoard.owner[0][0] = 1;
visibilityBoard.gridType[0][0] = -1;
computeTeamVisibility(visibilityBoard, [1, 1, 2], new Map([[1, visibility]]));
assert.equal(visibility[0], 1, 'an edge building view is clipped to the map');
assert.equal(visibility[0 * 7 + 3], 0, 'an edge building view remains 5x5 after clipping');
visibilityBoard.owner[0][0] = 0;
visibilityBoard.gridType[0][0] = 0;
visibilityBoard.owner[3][3] = 1;
visibilityBoard.gridType[3][3] = -2;
visibilityBoard.isolated[3][3] = true;
computeTeamVisibility(visibilityBoard, [1, 1, 2], new Map([[1, visibility]]));
assert.equal(visibility[3 * 7 + 3], 1, 'an isolated building only reveals itself');
assert.equal(visibility[2 * 7 + 2], 0, 'an isolated building does not expand to 5x5');

const memoryBoard = {
  n: 7,
  m: 7,
  owner: grid(7, 7, 0),
  isolated: grid(7, 7, false),
  isolatedAge: grid(7, 7, 0),
  gridType: grid(7, 7, 0),
  armyCnt: grid(7, 7, 0),
};
memoryBoard.owner[3][3] = 1;
memoryBoard.armyCnt[3][3] = 20;
memoryBoard.owner[3][4] = 2;
memoryBoard.gridType[3][4] = -1;
memoryBoard.armyCnt[3][4] = 99;
const memoryVision = new FogVision('normal', 49, [1, 2]);
const memorySnapshot = () => memoryVision.snapshot(1, buildFullVisionArrays(memoryBoard));
memoryVision.advance(memoryBoard, 0);
assert.equal(memorySnapshot().fog[25], 0);
assert.equal(memorySnapshot().grid_type[25], 52);
memoryBoard.isolated[3][3] = true;
memoryVision.advance(memoryBoard, 1);
assert.equal(memorySnapshot().fog[25], 1);
assert.equal(memorySnapshot().grid_type[25], 52, 'last-seen building and color are retained');
memoryBoard.owner[3][3] = 0;
memoryBoard.owner[3][4] = 0;
memoryBoard.gridType[3][4] = 0;
memoryBoard.armyCnt[3][4] = 0;
memoryVision.advance(memoryBoard, 2);
assert.ok(
  memorySnapshot().fog.every((state) => state !== 0),
  'team has no remaining vision source',
);
assert.equal(memorySnapshot().fog[25], 1);
assert.equal(memorySnapshot().grid_type[25], 52, 'losing all vision does not reveal the demolition');
assert.equal(memorySnapshot().army_cnt[25], 0);
memoryBoard.owner[3][3] = 1;
memoryBoard.isolated[3][3] = false;
memoryVision.advance(memoryBoard, 3);
assert.equal(memorySnapshot().fog[25], 0);
assert.equal(memorySnapshot().grid_type[25], 200, 'visible empty ground clears memory');
memoryBoard.isolated[3][3] = true;
memoryVision.advance(memoryBoard, 4);
assert.equal(memorySnapshot().fog[25], 1);
assert.equal(memorySnapshot().grid_type[25], 200, 'cleared building does not return under fog');
memoryBoard.isolated[3][3] = false;
memoryBoard.owner[3][4] = 3;
memoryBoard.gridType[3][4] = -2;
memoryVision.advance(memoryBoard, 5);
assert.equal(memorySnapshot().grid_type[25], 103);
memoryBoard.isolated[3][3] = true;
memoryVision.advance(memoryBoard, 6);
memoryBoard.owner[3][4] = 2;
memoryBoard.gridType[3][4] = -1;
memoryVision.advance(memoryBoard, 7);
assert.equal(memorySnapshot().grid_type[25], 103, 'unseen rebuild and recolor do not change memory');
memoryBoard.isolated[3][3] = false;
memoryVision.advance(memoryBoard, 8);
assert.equal(memorySnapshot().grid_type[25], 52, 'revisible building refreshes type and color');

const board = {
  n: 7,
  m: 7,
  owner: grid(7, 7, 0),
  isolated: grid(7, 7, false),
  isolatedAge: grid(7, 7, 0),
  gridType: grid(7, 7, 0),
  armyCnt: grid(7, 7, 0),
};
board.owner[3][3] = 1;
board.armyCnt[3][3] = 15;
board.isolated[3][3] = true;
board.owner[0][0] = 2;
board.gridType[2][2] = 1;
board.gridType[2][3] = 2;
board.owner[2][3] = 3;
board.armyCnt[2][3] = 70;
board.isolated[2][3] = true;
for (const mode of ['normal', 'explored']) {
  const vision = new FogVision(mode, 49, [1, 1, 2]);
  const snapshot = () => vision.snapshot(1, buildFullVisionArrays(board));
  vision.advance(board, 0);
  const first = snapshot();
  assert.equal(first, snapshot(), 'cache is shared by teammates');
  assert.equal(first.fog[24], 0);
  assert.equal(first.isolated[24], 1);
  assert.equal(first.army_cnt[24], 15);
  assert.equal(first.fog[0], 0, 'teammate shares vision');
  for (const index of [16, 17, 18, 23, 25, 30, 31, 32]) {
    assert.equal(first.fog[index], mode === 'normal' ? 2 : 1);
    assert.equal(first.army_cnt[index], 0);
    assert.equal(first.isolated[index], 0);
    if (mode === 'normal') assert.equal(first.grid_type[index], 200);
  }
  if (mode === 'explored') {
    assert.equal(first.grid_type[16], 201);
    assert.equal(first.grid_type[17], 204);
    assert.ok(!first.fog.includes(2));
  } else {
    const known = () => snapshot().fog.flatMap((fog, cell) => (fog !== 2 ? [cell] : []));
    const initial = known();
    assert.deepEqual(initial, [0, 1, 7, 8, 24]);
    vision.advance(board);
    assert.deepEqual(known(), initial, 'isolated neighbors do not become explored');
    board.isolated[3][3] = false;
    vision.advance(board);
    assert.equal(known().length - initial.length, 8);
    board.isolated[3][3] = true;
    vision.advance(board, 3);
    const last = snapshot();
    assert.equal(last.fog[16], 1);
    assert.equal(last.grid_type[16], 201);
    assert.equal(last.grid_type[17], 204);
  }
}

const ids = ['Alice', 'Bea', 'Carol'];
const config = {
  width_ratio: 0.42,
  height_ratio: 0.42,
  swamp_ratio: 0.15,
  allow_team: true,
  multi_line: false,
  fog_mode: 'normal',
  map_mode: 'random',
  map_region: 'han',
  map_size: 'normal',
  speed: 1,
  player_names: ids,
  player_teams: [1, 1, 2],
  map_token: 'fog-fixture-0',
};
const keys = ['grid_type', 'army_cnt', 'isolated', 'fog'];
const views = new Map(ids.map((id) => [id, []]));
let playerColorDeltas = 0;
let saved;
const callbacks = {
  emitInitMap() {},
  update() {},
  chatMessage() {},
  endGame() {},
  md5: (id) => id,
  replayStore: {
    async saveReplay(raw) {
      saved = raw;
      return 'test';
    },
  },
};

for (const [fog_mode, keepsSight] of [
  ['normal', false],
  ['explored', false],
  ['normal', true],
]) {
  const seats = Array.from({ length: 15 }, (_, seat) => `seat-${seat + 1}`);
  const teams = seats.map((_, seat) => (seat === 0 ? 1 : seat === 14 ? 2 : 0));
  const frames = new Map();
  const engine = await GameEngine.create(
    { ...config, fog_mode, player_names: seats, player_teams: teams },
    seats,
    seats,
    'isolated-building-loss',
    { ...callbacks, update: (sid, frame) => frames.set(sid, frame) },
  );
  const setTile = (row, col, tile, owner, army, isolated = false) => {
    engine.gridType[row][col] = tile;
    engine.owner[row][col] = owner;
    engine.armyCnt[row][col] = army;
    engine.isolated[row][col] = isolated;
  };
  for (let row = 0; row < engine.n; row++) {
    for (let col = 0; col < engine.m; col++) setTile(row, col, 0, 0, 0);
  }
  setTile(0, 0, -1, 1, 17, true);
  setTile(0, 1, -2, 15, 150);
  setTile(1, 1, 0, 1, 7, true);
  setTile(0, 5, 0, 1, 1, true);
  engine.isolatedAge[0][5] = 10;
  setTile(0, 8, 0, 1, 0);
  setTile(engine.n - 1, engine.m - 1, -2, 1, 20);
  if (keepsSight) setTile(2, 2, -1, 1, 20);
  engine.advanceVision();
  const history = new Map();
  const record = () => engine.fogVision.recordTimeline(history, engine.turn, () => true);
  const tileState = (frame, index = 0) =>
    ['fog', 'grid_type', 'fog_color', 'army_cnt', 'isolated'].map((key) => frame[key][index]);
  const patchValue = (patch, index, previous) => {
    for (let offset = 0; offset < patch.length; offset += 2) {
      if (patch[offset] === index) return patch[offset + 1];
    }
    return previous;
  };
  const hidden = [1, 200, 15, 0, 0];
  record();
  engine.addSpectator('observer');
  engine.setSpectatorView('observer', 1);
  const before = frames.get('observer');
  assert.equal(before.is_diff, false);
  assert.deepEqual(tileState(before), [0, 51, 1, 17, 1]);
  assert.deepEqual(tileState(before, 5), [0, 1, 1, 1, 1]);
  assert.deepEqual(tileState(before, 8), [0, 1, 1, 0, 0]);
  engine.addMove(seats[14], 0, 1, 0, 0, 2);
  await engine.gameTick();
  record();
  const delta = frames.get('observer');
  assert.equal(delta.is_diff, true);
  const captured = keepsSight ? [0, 15, 15, engine.armyCnt[0][0], 0] : hidden;
  assert.deepEqual(
    ['fog', 'grid_type', 'fog_color', 'army_cnt', 'isolated'].map((key) =>
      patchValue(delta[key], 0, before[key][0]),
    ),
    captured,
  );
  assert.ok(engine.armyCnt[0][0] > 50);
  assert.deepEqual(tileState(engine.buildSnapshotFor(0)), captured);
  for (const index of [5, 8]) {
    assert.equal(engine.owner[0][index], 0);
    assert.deepEqual(tileState(engine.buildSnapshotFor(0), index), [1, 200, 0, 0, 0]);
  }
  assert.ok(engine.rebindPlayer(seats[0], 'reconnected'));
  const reconnected = frames.get('reconnected');
  assert.equal(reconnected.is_diff, false);
  assert.deepEqual(tileState(reconnected), captured);
  if (keepsSight) setTile(2, 2, 0, 0, 0);
  engine.addBuild(seats[14], 0, 0, 'b');
  await engine.gameTick();
  record();
  assert.equal(engine.gridType[0][0], -1);
  assert.deepEqual(tileState(engine.buildSnapshotFor(0)), hidden);
  engine.addMove(seats[14], 0, 0, 1, 0, 2);
  await engine.gameTick();
  engine.addMove(seats[14], 1, 0, 1, 1, 2);
  await engine.gameTick();
  assert.equal(engine.owner[1][1], 15);
  assert.deepEqual(tileState(engine.buildSnapshotFor(0), engine.m + 1), hidden);
  const recorded = history.get(1);
  for (const turn of [2, 0, 1, 2, 0]) {
    assert.equal(
      context.replayFogAt(recorded, fog_mode, 0, turn),
      turn === 2 || (turn === 1 && !keepsSight) ? 1 : 0,
    );
    assert.equal(context.replayMemoryAt(recorded.buildings.get(0), turn), turn ? 0 : 51);
    assert.equal(context.replayMemoryAt(recorded.colors.get(0), turn), turn ? 15 : 1);
  }

  setTile(0, 8, -1, 1, 0);
  setTile(0, 9, 0, 1, 0);
  engine.advanceVision();
  engine.surrender('reconnected');
  await engine.gameTick();
  const formerDefender = engine.fogVision.snapshot(1, buildFullVisionArrays(engine.boardState()));
  for (const index of [8, 9]) {
    assert.equal(engine.owner[0][index], 0);
    assert.deepEqual(tileState(formerDefender, index), [1, 200, 0, 0, 0]);
  }
}

for (const map_mode of ['random', 'maze', 'archipelago', 'mediterranean', 'huaxia', 'mega_random']) {
  const engine = await GameEngine.create({ ...config, map_mode }, ids, ids, 'maps', callbacks);
  const initial = engine.buildSnapshotFor(0);
  for (const [row, col] of engine.generals.slice(0, 2)) {
    const home = row * engine.m + col;
    assert.equal(initial.fog[home], 0, map_mode);
  }
  assert.ok(initial.fog.includes(2), map_mode);
  assert.equal(initial, engine.buildSnapshotFor(1), map_mode);
  assert.ok(engine.buildSnapshotFor(0).fog.includes(0), map_mode);
}

const engine = await GameEngine.create(config, ids, ids, 'exploration-test', {
  ...callbacks,
  update(id, frame) {
    const history = views.get(id);
    const prior = history.at(-1);
    const current = Object.fromEntries(
      keys.map((key) => [key, frame.is_diff ? prior[key].slice() : frame[key].slice()]),
    );
    if (Object.hasOwn(frame, 'fog_color')) {
      if (frame.is_diff) assert.equal(frame.fog_color.length % 2, 0);
      else assert.equal(frame.fog_color.length, engine.n * engine.m);
      current.fog_color = frame.is_diff ? prior.fog_color.slice() : frame.fog_color.slice();
      if (frame.is_diff && frame.fog_color.length) playerColorDeltas++;
    }
    if (frame.is_diff) {
      for (const key of Object.keys(current)) {
        for (let pair = 0; pair < frame[key].length; pair += 2)
          current[key][frame[key][pair]] = frame[key][pair + 1];
      }
    }
    assert.deepEqual(
      current,
      engine.buildSnapshotFor(ids.indexOf(id)),
      `filtered diff at ${id}/${frame.turn}`,
    );
    history.push(current);
  },
});
assert.deepEqual(engine.generals, [
  [18, 18],
  [7, 0],
  [0, 15],
]);
const pivot = [17, 18];
const march = [
  [0, 14],
  [1, 14],
  [2, 14],
  [2, 15],
  [3, 15],
  [3, 16],
  [4, 16],
  [5, 16],
  [5, 17],
  [6, 17],
  [7, 17],
  [8, 17],
  [9, 17],
  [10, 17],
  [11, 17],
  [12, 17],
  [13, 17],
  [14, 17],
  [15, 17],
  [15, 18],
  [16, 18],
];
const site = 15 * 19 + 18;
const natural = 15 * 19 + 16;
const territory = 15 * 19 + 17;
const ally = views.get('Bea');
await engine.sendMap(false);
assert.equal(ally[0].fog[natural], 2);
assert.equal(ally[0].grid_type[natural], 200);
await engine.gameTick();
engine.addMove('Alice', ...engine.generals[0], ...pivot, 2);
await engine.gameTick();
assert.equal(ally[2].fog[natural], 2);
assert.equal(ally[2].grid_type[natural], 200);
while (engine.turn < 235) await engine.gameTick();
let origin = engine.generals[2];
for (const destination of march) {
  engine.addMove('Carol', ...origin, ...destination, 2);
  await engine.gameTick();
  origin = destination;
}
engine.addMove('Carol', ...origin, 15, 18, 2);
await engine.gameTick();
origin = [15, 18];
engine.addBuild('Carol', ...origin, 'b');
await engine.gameTick();
engine.addMove('Alice', ...pivot, 16, 18, 2);
await engine.gameTick();
const visibleTurn = engine.turn;
assert.equal(ally[visibleTurn].grid_type[site], 53);
assert.equal(ally[visibleTurn].fog[site], 0);
assert.equal(ally[visibleTurn].fog_color[territory], 3);
engine.addMove('Carol', ...origin, 16, 18, 2);
await engine.gameTick();
const shallowTurn = engine.turn;
assert.equal(ally[shallowTurn].fog[site], 1);
assert.equal(ally[shallowTurn].grid_type[site], 53);
assert.equal(ally[shallowTurn].army_cnt[site], 0);
assert.equal(ally[shallowTurn].isolated[site], 0);
assert.equal(ally[shallowTurn].fog[natural], 2);
assert.equal(ally[shallowTurn].grid_type[natural], 200);
assert.equal(ally[shallowTurn].fog[territory], 1);
assert.equal(ally[shallowTurn].grid_type[territory], 200);
assert.equal(ally[shallowTurn].fog_color[territory], 3);
const crown = engine.generals[0][0] * engine.m + engine.generals[0][1];
const capturedLand = 16 * engine.m + 18;
const decayedLand = 18 * engine.m + 17;
const laterCapturedLand = 18 * engine.m + 16;
assert.deepEqual(
  [ally[visibleTurn].fog_color[capturedLand], ally[shallowTurn].fog_color[capturedLand]],
  [1, 3],
);
engine.addMove('Alice', ...engine.generals[0], 18, 17, 2);
engine.addMove('Carol', 16, 18, ...pivot, 2);
await engine.gameTick();
const crownVisibleTurn = engine.turn;
assert.equal(ally[crownVisibleTurn].grid_type[crown], 101);
assert.equal(ally[crownVisibleTurn].fog[crown], 0);
engine.addMove('Alice', 18, 17, 18, 16, 2);
engine.addMove('Carol', ...pivot, ...engine.generals[0], 2);
await engine.gameTick();
const crownLostTurn = engine.turn;
assert.equal(ally[crownLostTurn].fog[capturedLand], 1);
assert.equal(ally[crownLostTurn].fog_color[capturedLand], 3);
assert.equal(ally[crownLostTurn].fog[crown], 1);
assert.equal(ally[crownLostTurn].grid_type[crown], 200);
assert.equal(ally[crownLostTurn].fog_color[crown], 3);
assert.equal(ally[crownLostTurn].army_cnt[crown], 0);
assert.equal(ally[crownLostTurn].isolated[crown], 0);
assert.equal(engine.armyCnt[18][17], 1);
for (let offset = 0; offset < 11 && engine.owner[18][17] === 1; offset++) await engine.gameTick();
const decayTurn = engine.turn;
assert.equal(engine.owner[18][17], 0);
assert.equal(ally[decayTurn - 1].fog_color[decayedLand], 1);
assert.equal(ally[decayTurn].fog[decayedLand], 1);
assert.equal(ally[decayTurn].fog_color[decayedLand], 0);
engine.addMove('Carol', ...engine.generals[0], 18, 17, 2);
await engine.gameTick();
assert.equal(engine.owner[18][17], 3);
assert.equal(ally[engine.turn].fog_color[decayedLand], 0);
engine.addMove('Carol', 18, 17, 18, 16, 2);
await engine.gameTick();
const laterCaptureTurn = engine.turn;
assert.equal(engine.owner[18][16], 3);
assert.equal(ally[laterCaptureTurn - 1].fog_color[laterCapturedLand], 1);
assert.equal(ally[laterCaptureTurn].fog[laterCapturedLand], 1);
assert.equal(ally[laterCaptureTurn].fog_color[laterCapturedLand], 3);
engine.surrender('Carol');
assert.equal(await engine.gameTick(), true);
assert.ok(
  views
    .get('Carol')
    .at(-1)
    .fog.every((state) => state === 0),
);
assert.ok(!Object.hasOwn(saved, 'exploration'));
assert.ok(playerColorDeltas > 0, 'player deltas carry color changes');
const historical = Buffer.from(
  readFileSync(new URL('./fixtures/fog-territory-1f43740.rpl.base64', import.meta.url), 'utf8'),
  'base64',
);
const archive = await decodeRpl(historical);
assert.deepEqual(archive, saved);
const decoded = await GameEngine.buildReplayFromActions(archive);
assert.equal(decoded.meta.fog_mode, 'normal');
for (const [player, team] of config.player_teams.entries()) {
  const live = player === 0 ? ally : views.get(ids[player]);
  const recorded = decoded.vision.get(team);
  const firstSeen = [];
  for (let cell = 0; cell < engine.n * engine.m; cell += 1) {
    for (let turn = live.length - 1; turn >= 0; turn -= 1) {
      assert.equal(
        context.replayFogAt(recorded, 'normal', cell, turn),
        live[turn].fog[cell],
        `${team}/${turn}/${cell}`,
      );
      if (live[turn].fog_color) {
        assert.equal(
          context.replayMemoryAt(recorded.colors.get(cell), turn),
          live[turn].fog_color[cell],
          `color ${team}/${turn}/${cell}`,
        );
      }
    }
    if (recorded.cells.has(cell)) firstSeen.push([cell, recorded.cells.get(cell)[0]]);
  }
  const expected = [];
  for (let cell = 0; cell < engine.n * engine.m; cell++) {
    const first = live.findIndex(
      (frame, tick) =>
        (recorded.omniscientFrom === null || tick < recorded.omniscientFrom) && frame.fog[cell] === 0,
    );
    if (first >= 0) expected.push([cell, first]);
  }
  assert.deepEqual(firstSeen, expected);
}

const { chromium } = createRequire(import.meta.url)(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'],
});
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://roka.test') return route.abort();
      if (url.pathname === '/replays/local') return route.fulfill({ path: 'static/game.html' });
      if (url.pathname === '/api/user-colors') return route.fulfill({ json: {} });
      return route.fulfill({ path: `static${url.pathname}` }).catch(() => route.fulfill({ status: 404 }));
    });
    await page.addInitScript(
      (fixture) => sessionStorage.setItem('roka_local_replay', fixture),
      historical.toString('base64'),
    );
    await page.goto('http://roka.test/replays/local');
    await page.waitForFunction(() => window.in_game && window.replay_data);
    assert.deepEqual(await page.locator('#tabs-replay-view .inline-button').allTextContents(), [
      '全知',
      '队伍 1',
      '队伍 2',
    ]);
    await page.locator('#tabs-replay-view .inline-button').nth(1).click();
    await page.evaluate((cell) => {
      const x = Math.floor(cell / m);
      const y = cell % m;
      route = [
        { x, y, d: 3, seq: 1 },
        { x, y, build: 'b', seq: 2 },
      ];
    }, laterCapturedLand);
    const state = (turn, action = 'jump') =>
      page.evaluate(
        ({ turn, action, cells }) => {
          if (action === 'next') nextTurn();
          else if (action === 'back') backTurn();
          else jumpToFrame(turn);
          if (cur_turn !== turn) throw new Error(`Expected Tick ${turn}, got ${cur_turn}`);
          if (document.querySelector('#game :is(.arrow_u, .arrow_d, .arrow_l, .arrow_r, .build-badge)')) {
            throw new Error('Replay rendered a live route');
          }
          return cells.map((index) => {
            const row = Math.floor(index / m),
              col = index % m,
              cell = cell_elems[row][col];
            const style = getComputedStyle(cell);
            return {
              fog: fog[row][col],
              memoryColor: fog_color[index],
              cls: cell.className,
              text: cell.textContent,
              image: style.backgroundImage,
              color: style.backgroundColor,
              filter: style.filter,
            };
          });
        },
        { turn, action, cells: [site, natural, territory, crown, decayedLand, laterCapturedLand] },
      );
    const [deepSite, deepMountain, deepTerritory] = await state(0);
    assert.equal(deepTerritory.memoryColor, 0);
    assert.doesNotMatch(deepTerritory.cls, /\bc\d+\b|fog-color-memory/);
    assert.equal(deepSite.fog, 2);
    assert.match(deepSite.cls, /fog-unexplored/);
    assert.equal(deepSite.image, 'none');
    assert.equal(deepSite.text, '');
    assert.equal(deepMountain.fog, 2);
    assert.match(deepMountain.cls, /fog-unexplored/);
    assert.equal(deepMountain.image, 'none');
    assert.equal(deepMountain.text, '');
    const [liveSite, , liveTerritory] = await state(visibleTurn);
    assert.match(liveSite.cls, /c3 city/);
    const [oldSite, oldMountain, oldTerritory] = await state(shallowTurn);
    assert.equal(oldTerritory.memoryColor, ally[shallowTurn].fog_color[territory]);
    assert.match(oldTerritory.cls, /\bc3 fog fog-color-memory\b/);
    assert.equal(oldTerritory.text, '');
    assert.equal(oldTerritory.image, 'none');
    assert.equal(oldTerritory.color, liveTerritory.color);
    assert.notEqual(oldTerritory.filter, liveTerritory.filter);
    assert.deepEqual((await state(0))[2], deepTerritory);
    assert.deepEqual((await state(shallowTurn))[2], oldTerritory);
    assert.equal(oldSite.fog, 1);
    assert.match(oldSite.cls, /c3 city fog fog-memory/);
    assert.equal(oldSite.color, liveSite.color);
    assert.notEqual(oldSite.filter, liveSite.filter);
    const grayscale = Number(oldSite.filter.match(/grayscale\(([\d.]+)\)/)?.[1]);
    assert.ok(grayscale > 0 && grayscale < 1, `memory must retain owner hue: ${oldSite.filter}`);
    assert.equal(oldSite.text, '');
    assert.notEqual(oldSite.image, 'none');
    assert.equal(oldMountain.fog, 2);
    assert.equal(oldMountain.image, 'none');
    assert.equal(oldMountain.text, '');
    const fallenCrown = (await state(crownLostTurn))[3];
    assert.equal(fallenCrown.memoryColor, 3);
    assert.match(fallenCrown.cls, /\bempty c3 fog fog-color-memory\b/);
    assert.equal(fallenCrown.text, '');
    assert.equal(fallenCrown.image, 'none');
    assert.equal(fallenCrown.color, liveSite.color);
    assert.match(fallenCrown.filter, /grayscale/);
    assert.match((await state(crownVisibleTurn))[3].cls, /\bc1 general\b/);
    await page.evaluate(() => nextTurn());
    assert.equal(await page.evaluate((cell) => replay_building_memory[cell], crown), 0);
    await page.evaluate(() => backTurn());
    assert.equal(await page.evaluate((cell) => grid_type[Math.floor(cell / m)][cell % m], crown), 101);
    assert.deepEqual((await state(crownLostTurn + 1))[3], fallenCrown);
    assert.deepEqual((await state(crownLostTurn))[3], fallenCrown);
    const beforeDecay = await state(decayTurn - 1);
    assert.equal(beforeDecay[4].memoryColor, 1);
    const afterDecay = await state(decayTurn, 'next');
    assert.equal(afterDecay[4].fog, 1);
    assert.equal(afterDecay[4].memoryColor, 0);
    assert.match(afterDecay[4].cls, /\bempty fog\b/);
    assert.doesNotMatch(afterDecay[4].cls, /\bc\d+\b|fog-color-memory/);
    assert.deepEqual(await state(decayTurn - 1, 'back'), beforeDecay);
    assert.deepEqual(await state(decayTurn), afterDecay);
    const beforeCapture = await state(laterCaptureTurn - 1);
    assert.equal(beforeCapture[5].memoryColor, 1);
    const afterCapture = await state(laterCaptureTurn, 'next');
    assert.deepEqual(afterCapture[4], afterDecay[4]);
    assert.equal(afterCapture[5].memoryColor, 3);
    assert.match(afterCapture[5].cls, /\bempty c3 fog fog-color-memory\b/);
    assert.equal(afterCapture[5].text, '');
    assert.deepEqual(await state(laterCaptureTurn - 1, 'back'), beforeCapture);
    await state(0);
    assert.deepEqual(await state(laterCaptureTurn), afterCapture);
    assert.deepEqual(await state(decayTurn - 1), beforeDecay);
    await state(visibleTurn);
    await page.locator('#replay-autoplay-btn').click();
    await page.waitForFunction(
      ({ shallowTurn, site }) => cur_turn >= shallowTurn && fog[Math.floor(site / m)][site % m] === 1,
      { shallowTurn, site },
    );
    await page.evaluate(() => {
      if (is_autoplaying) switchAutoplay();
    });
    await page.locator('#tabs-replay-view .inline-button').nth(2).click();
    assert.match((await state(shallowTurn))[0].cls, /city/);
    await page.locator('#tabs-replay-view .inline-button').nth(0).click();
    assert.equal((await state(0))[1].fog, 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(
  'PASS: fog territory loss, team snapshots and deltas, historical RKL1, and reversible Chromium playback without live routes at 1440/390',
);
