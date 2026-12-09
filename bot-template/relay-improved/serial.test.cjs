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
