'use strict';

// Unit tests for the serial arbitration layer (`./serial`).
//
// The layer only re-scores the planner's own candidate batch, so the tests build
// a tiny encoded board, hand it a candidate list and assert the score movement
// that `chooseOrders` would then sort on. The encoding is the engine's
// (`src/game-engine/map-encoding.ts`): owned plain = owner, neutral plain = 200,
// mountain = 201, neutral swamp = 204, city = owner + 50, crown = owner + 100.

const test = require('node:test');
const assert = require('node:assert/strict');

const { config, applySerial, cutValue, DEFAULTS } = require('./serial');
const { createBoard } = require('./planner');

const NEUTRAL = 200;
const MOUNTAIN = 201;
const id = (rows, cols, r, c) => r * cols + c;

// rows x cols board, all neutral plain, owner `me` (1) on the cells listed.
function board(rows, cols, me, cells) {
  const b = createBoard(rows, cols, me);
  b.grid_type.fill(NEUTRAL);
  b.army_cnt.fill(0);
  for (const [i, code, army, fog] of cells) {
    b.grid_type[i] = code;
    if (army !== undefined) b.army_cnt[i] = army;
    b.fog[i] = fog ? 1 : 0;
  }
  return b;
}

function ctxOf(b, me, units, turn = 10) {
  return {
    b,
    turn,
    tile: b.grid_type,
    units,
    mine: me,
    homes: [],
  };
}

test('serial: config keeps the measured defaults and takes overrides', () => {
  const base = config({}, {});
  assert.equal(base.enabled, DEFAULTS.enabled);
  assert.equal(base.fill, DEFAULTS.fill);
  assert.equal(base.cut, DEFAULTS.cut);
  assert.equal(base.anchor, 0, 'the pocket anchor is off: measured 20% in SERIAL.md');
  const over = config({ fill: 0, cut: 0 }, {});
  assert.equal(over.fill, 0);
  assert.equal(over.cut, 0);
  const fromEnv = config({}, { BOT3_SERIAL_FILL: '70' });
  assert.equal(fromEnv.fill, 70);
  // Mirror switches (MIRROR.md): the build floor is relaxed only in a duel that
  // the strict shadow streak proved, and the thickening weight stays off.
  assert.equal(base.mirrorBuild, 50);
  assert.equal(base.mirrorFill, 0);
  assert.equal(base.kill, 0, 'a payable crown strike must not outbid the burst paint');
  assert.equal(base.cutWeight, 4);
});

test('serial: the burst lifts a neutral paint above a marching merge', () => {
  const me = 1;
  const cols = 5;
  const b = board(5, cols, me, [
    [id(5, cols, 0, 0), me, 30],
    [id(5, cols, 1, 0), me, 20],
    [id(5, cols, 0, 1), NEUTRAL],
  ]);
  const units = Float64Array.from(b.army_cnt);
  const merge = { score: 120, from: id(5, cols, 0, 0), to: id(5, cols, 1, 0), mode: 0, build: null };
  const paint = { score: 40, from: id(5, cols, 0, 0), to: id(5, cols, 0, 1), mode: 0, build: null };
  const candidates = [merge, paint];
  applySerial(config({}, {}), ctxOf(b, me, units, 30), candidates);
  assert.ok(paint.score > merge.score, 'paint must win the serial sort during the burst');
});

test('serial: the layer is inert outside the burst window and after the cap', () => {
  const me = 1;
  const cols = 5;
  const b = board(5, cols, me, [
    [id(5, cols, 0, 0), me, 30],
    [id(5, cols, 1, 0), me, 20],
    [id(5, cols, 0, 1), NEUTRAL],
  ]);
  const units = Float64Array.from(b.army_cnt);
  for (const turn of [1, 51, 400]) {
    const merge = { score: 120, from: id(5, cols, 0, 0), to: id(5, cols, 1, 0), mode: 0, build: null };
    const paint = { score: 40, from: id(5, cols, 0, 0), to: id(5, cols, 0, 1), mode: 0, build: null };
    applySerial(config({}, {}), ctxOf(b, me, units, turn), [merge, paint]);
    assert.equal(paint.score, 40, `no paint bonus on turn ${turn}`);
    assert.equal(merge.score, 120);
  }
});

test('serial: build discipline drops a lone rear city and keeps a front anchor', () => {
  const me = 1;
  const cols = 6;
  // Enemy cell far from the rear build (distance > buildFront) and one next to
  // the front build.
  const far = id(6, cols, 5, 5);
  const front = id(6, cols, 2, 4);
  const b = board(6, cols, me, [
    [id(6, cols, 0, 0), me, 60],
    [id(6, cols, 2, 3), me, 60],
    [far, 2, 10],
    [front, 2, 10],
  ]);
  const units = Float64Array.from(b.army_cnt);
  const rear = { score: 700, from: id(6, cols, 0, 0), to: id(6, cols, 0, 0), mode: 0, build: 'b', send: 0 };
  const frontCity = {
    score: 700,
    from: id(6, cols, 2, 3),
    to: id(6, cols, 2, 3),
    mode: 0,
    build: 'b',
    send: 0,
  };
  applySerial(config({}, {}), ctxOf(b, me, units, 10), [rear, frontCity]);
  assert.ok(rear.score < 0, 'rear city under 100 army must be pushed out of the sort');
  assert.equal(frontCity.score, 700, 'a city inside the rival reach stays available');

  // A rear city that already holds the full price is kept.
  const rich = { score: 700, from: id(6, cols, 0, 0), to: id(6, cols, 0, 0), mode: 0, build: 'b', send: 0 };
  units[id(6, cols, 0, 0)] = 100;
  applySerial(config({}, {}), ctxOf(b, me, units, 10), [rich]);
  assert.equal(rich.score, 700);
});

test('serial: the mirror flag relaxes the build floor', () => {
  const me = 1;
  const cols = 6;
  const rear = id(6, cols, 0, 0);
  const b = board(6, cols, me, [
    [rear, me, 60],
    [id(6, cols, 5, 5), 2, 10],
  ]);
  const units = Float64Array.from(b.army_cnt);
  const make = () => ({ score: 700, from: rear, to: rear, mode: 0, build: 'b', send: 0 });
  const ordinary = make();
  applySerial(config({}, {}), ctxOf(b, me, units, 120), [ordinary]);
  assert.ok(ordinary.score < 0, 'a tempo room keeps the 100-army discipline');
  const duel = make();
  const ctx = ctxOf(b, me, units, 120);
  ctx.mirror = true;
  applySerial(config({}, {}), ctx, [duel]);
  assert.equal(duel.score, 700, 'a mirror duel buys the city at the engine price');
});

test('serial: a threatened home hands the tick back untouched', () => {
  const me = 1;
  const cols = 5;
  const home = id(5, cols, 0, 0);
  const b = board(5, cols, me, [
    [home, me + 100, 4],
    [id(5, cols, 0, 1), 2, 40],
    [id(5, cols, 0, 2), NEUTRAL],
  ]);
  const units = Float64Array.from(b.army_cnt);
  const paint = { score: 40, from: home, to: id(5, cols, 0, 2), mode: 0, build: null };
  const ctx = ctxOf(b, me, units, 30);
  ctx.homes = [home];
  applySerial(config({}, {}), ctx, [paint]);
  assert.equal(paint.score, 40, 'defence keeps the frame');
});

test('serial: cutValue counts the army a single capture severs', () => {
  const me = 1;
  const cols = 7;
  const rows = 3;
  // Rival pocket of three cells (army 10, 20, 30) hangs off the right edge; its
  // only link to the remembered interior is the cell at (1, 4).
  const link = id(rows, cols, 1, 4);
  const pocket = [id(rows, cols, 0, 4), id(rows, cols, 0, 5), id(rows, cols, 1, 5)];
  const b = board(rows, cols, me, [
    [link, 2, 1],
    [pocket[0], 2, 10],
    [pocket[1], 2, 20],
    [pocket[2], 2, 30],
    // remembered rival interior behind the link (fogged, memory says rival)
    [id(rows, cols, 1, 3), NEUTRAL, 0, 1],
    [id(rows, cols, 0, 3), NEUTRAL, 0, 1],
  ]);
  b.memory[id(rows, cols, 1, 3)] = 2;
  b.memory[id(rows, cols, 0, 3)] = 2;
  // the pocket is on its own peninsula: everything around it is our territory
  for (const [r, c] of [
    [0, 6],
    [1, 6],
    [2, 4],
    [2, 5],
    [2, 6],
    [0, 3],
    [1, 3],
  ])
    if (b.grid_type[id(rows, cols, r, c)] === NEUTRAL) b.grid_type[id(rows, cols, r, c)] = me;
  const units = Float64Array.from(b.army_cnt);
  const cut = cutValue(b, b.grid_type, units, me, link);
  assert.equal(cut.severed, 3);
  assert.equal(cut.severedArmy, 60);
});

test('serial: a clear board prices the severance exactly, without the fog heuristic', () => {
  const me = 1;
  const cols = 7;
  const rows = 3;
  const rival = 2;
  // A rival corridor hanging off its only building. `applyConnectivity` roots
  // at buildings, so what a capture severs is exactly the part of the corridor
  // that loses every path back to the building.
  const b = board(rows, cols, me, [[id(rows, cols, 1, 0), rival + 50, 5]]);
  for (let c = 1; c < cols; c++) b.grid_type[id(rows, cols, 1, c)] = rival;
  const units = Float64Array.from(b.army_cnt);
  units[id(rows, cols, 1, 1)] = 2;
  units[id(rows, cols, 1, 2)] = 3;
  units[id(rows, cols, 1, 3)] = 4;
  units[id(rows, cols, 1, 4)] = 5;
  units[id(rows, cols, 1, 5)] = 6;
  units[id(rows, cols, 1, 6)] = 7;
  assert.deepEqual(cutValue(b, b.grid_type, units, me, id(rows, cols, 1, 3)), {
    severedArmy: 18,
    severed: 3,
  });
  assert.deepEqual(cutValue(b, b.grid_type, units, me, id(rows, cols, 1, 5)), {
    severedArmy: 7,
    severed: 1,
  });
  // A second rival building at the far end re-roots the corridor: the same
  // capture now severs nothing.
  b.grid_type[id(rows, cols, 1, 6)] = rival + 50;
  assert.deepEqual(cutValue(b, b.grid_type, units, me, id(rows, cols, 1, 3)), {
    severedArmy: 0,
    severed: 0,
  });
});

test('serial: the cut floor is the clear one in a clear room and the larger one in fog', () => {
  const me = 1;
  const cols = 7;
  const rows = 3;
  const rival = 2;
  const b = board(rows, cols, me, [[id(rows, cols, 1, 0), rival + 50, 5]]);
  for (let c = 1; c < cols; c++) b.grid_type[id(rows, cols, 1, c)] = rival;
  b.grid_type[id(rows, cols, 2, 3)] = me;
  const units = Float64Array.from(b.army_cnt);
  units[id(rows, cols, 1, 3)] = 5;
  units[id(rows, cols, 1, 4)] = 6;
  units[id(rows, cols, 1, 5)] = 6;
  units[id(rows, cols, 1, 6)] = 8;
  units[id(rows, cols, 2, 3)] = 30;
  const paint = () => ({
    score: 1,
    from: id(rows, cols, 2, 2),
    to: id(rows, cols, 2, 3),
    mode: 2,
    build: null,
  });
  const cfg = config({}, {});

  // 20 army severed: above the clear floor (8), below the fogged one (50).
  const clear = [paint()];
  const clearReport = applySerial(cfg, { ...ctxOf(b, me, units, 10), fog: false }, clear);
  assert.equal(clearReport.cut, 1);
  assert.equal(clearReport.cutArmy, 20);
  assert.equal(clear.length, 2, 'the clear room bids the cut');

  const fogged = [paint()];
  const fogReport = applySerial(cfg, { ...ctxOf(b, me, units, 10), fog: true }, fogged);
  assert.equal(fogReport.cut, 0);
  assert.equal(fogged.length, 1, 'a 20-army pocket is below the fogged floor');
});

test('serial: the knob defaults match the measured matrix', () => {
  const cfg = config({}, {});
  assert.equal(cfg.fill, 0, 'thickness weight measured negative outside the mirror cell');
  assert.equal(cfg.cutMin, 8, 'clear-room floor is the exact severance');
  assert.equal(cfg.cutMinFog, 50, 'fogged pockets are over-stated by the visible picture');
  assert.equal(cfg.fog, true);
  assert.equal(cfg.clear, true);
});
