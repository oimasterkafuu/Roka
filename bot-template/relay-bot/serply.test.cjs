'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBoard, chooseOrders } = require('./planner');
const { contextOf, loadBoard } = require('./msim');
const serply = require('./serply');

const players = [
  { id: 1, team: 1, army: 12, land: 4, dead: 0 },
  { id: 2, team: 2, army: 10, land: 3, dead: 0 },
];

// A clear 3x3 single-line frame: our attacker (0) sits next to a neutral plain
// (1) that the rival (2) is about to take, and a second source (7) has its own
// neutral target (8).
function fixture() {
  const b = createBoard(3, 3, 1);
  b.fogMode = false;
  b.grid_type.set([1, 200, 2, 101, 200, 102, 1, 1, 200]);
  b.army_cnt.set([5, 0, 6, 2, 0, 2, 1, 4, 0]);
  return b;
}

const CANDIDATES = [
  { score: 100, from: 0, to: 1, mode: 2, send: 4 },
  { score: 90, from: 7, to: 8, mode: 2, send: 3 },
];
const PRED = { from: 2, to: 1, mode: 2, build: null, relayMe: 2, armed: true };

function scores(b) {
  const ctx = contextOf(b);
  const store = serply.freshStore(b.size);
  loadBoard(store.start, b, null);
  const cfg = serply.config({ plies: 1 }, {});
  const score = (op) => serply.scoreOf(store, ctx, b, 60, 1, 2, [1, 2], op, PRED, cfg);
  return CANDIDATES.map(score);
}

test('defaults: the layer is off and prices a single exact tick', () => {
  const cfg = serply.config({}, {});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.plies, 1);
  assert.equal(cfg.start, 60);
  assert.equal(cfg.mode, 'band');
  assert.ok(cfg.margin > 0);
  assert.equal(serply.config({}, { BOT3_MEDIT_SERPLY: '1' }).enabled, true);
});

test('the tick the rival steals the source from is priced below a live order', () => {
  const [stock, live] = scores(fixture());
  // Tick 61 reverses seat order, so the rival resolves first, takes the neutral
  // plain and the stock order's push becomes a 1:1 trade. The alternative
  // captures its own cell. The exact simulation must see the land difference.
  assert.ok(live > stock, `live ${live} should beat stock ${stock}`);
});

test('adopts the better candidate only past the margin', () => {
  const b = fixture();
  const adopt = serply.choose({
    b,
    turn: 60,
    candidates: CANDIDATES,
    pred: PRED,
    config: serply.config({ enabled: true, start: 0, margin: 3, plies: 1, mode: 'value' }, {}),
  });
  assert.equal(adopt, 1);
  const kept = serply.choose({
    b,
    turn: 60,
    candidates: CANDIDATES,
    pred: PRED,
    config: serply.config({ enabled: true, start: 0, margin: 1000, plies: 1, mode: 'value' }, {}),
  });
  assert.equal(kept, -1);
  const twin = serply.choose({
    b,
    turn: 60,
    candidates: [CANDIDATES[0], { ...CANDIDATES[0], score: 500 }],
    pred: PRED,
    config: serply.config({ enabled: true, start: 0, margin: 0, plies: 1, mode: 'value' }, {}),
  });
  assert.equal(twin, -1, 'a duplicate of the stock order is never adopted');
});

test('band mode only simulates candidates inside the planner band', () => {
  const b = fixture();
  const run = (second, extra = {}) =>
    serply.choose({
      b,
      turn: 60,
      candidates: [{ ...CANDIDATES[0], score: 100 }, second],
      pred: PRED,
      config: serply.config({ enabled: true, start: 0, plies: 1, mode: 'band', band: 0.05, ...extra }, {}),
    });
  // 50 is outside the 5% band of 100: the planner order stays.
  assert.equal(run({ ...CANDIDATES[1], score: 50 }), -1);
  // Inside the band the exact tick decides.
  assert.equal(run({ ...CANDIDATES[1], score: 97 }, { margin: 4 }), 1);
});

test('crown mode stands down when the simulated tick keeps the crown', () => {
  const b = fixture();
  assert.equal(
    serply.choose({
      b,
      turn: 60,
      candidates: CANDIDATES,
      pred: PRED,
      config: serply.config({ enabled: true, start: 0, plies: 1, mode: 'crown', margin: 5 }, {}),
    }),
    -1,
  );
});

test('stands down while disabled, unarmed or before the start turn', () => {
  const b = fixture();
  const base = { enabled: true, start: 0, margin: 3, plies: 1, mode: 'value' };
  assert.equal(
    serply.choose({ b, turn: 60, candidates: CANDIDATES, pred: PRED, config: serply.config({ ...base, enabled: false }, {}) }),
    -1,
  );
  assert.equal(
    serply.choose({
      b,
      turn: 60,
      candidates: CANDIDATES,
      pred: { ...PRED, armed: false },
      config: serply.config(base, {}),
    }),
    -1,
  );
  assert.equal(
    serply.choose({
      b,
      turn: 59,
      candidates: CANDIDATES,
      pred: PRED,
      config: serply.config({ ...base, start: 60 }, {}),
    }),
    -1,
  );
  assert.equal(
    serply.choose({ b, turn: 60, candidates: CANDIDATES, pred: null, config: serply.config(base, {}) }),
    -1,
  );
});

test('flag on without an armed shadow leaves the planner order byte-identical', () => {
  const previous = process.env.BOT3_MEDIT_SERPLY;
  const before = chooseOrders(fixture(), 60, players, false);
  process.env.BOT3_MEDIT_SERPLY = '1';
  try {
    const after = chooseOrders(fixture(), 60, players, false);
    assert.deepEqual(after, before);
    assert.ok(before.length > 0);
  } finally {
    if (previous === undefined) delete process.env.BOT3_MEDIT_SERPLY;
    else process.env.BOT3_MEDIT_SERPLY = previous;
  }
});

test('the promoted candidate keeps the planner side effects intact', () => {
  const b = fixture();
  // An armed shadow state is faked on the board: the planner's own gate reads
  // `b.shadow.armed`, and every other shadow field stays untouched here because
  // the search only reorders candidates.
  b.shadow = { armed: true };
  const previous = process.env.BOT3_MEDIT_SERPLY;
  process.env.BOT3_MEDIT_SERPLY = '1';
  try {
    const orders = chooseOrders(b, 60, players, false);
    assert.equal(orders.length, 1);
    assert.equal(b.lastFrom[orders[0].to], orders[0].from);
    assert.equal(b.lastMove[orders[0].to], 60);
    assert.equal(b.column, orders[0].to);
  } finally {
    if (previous === undefined) delete process.env.BOT3_MEDIT_SERPLY;
    else process.env.BOT3_MEDIT_SERPLY = previous;
  }
});
