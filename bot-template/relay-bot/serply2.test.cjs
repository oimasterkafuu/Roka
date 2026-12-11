'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBoard, chooseOrders } = require('./planner');
const { contextOf, loadBoard, createState, landTotal } = require('./msim');
const serply2 = require('./serply2');
const relay = require('./baseline/planner');

const players = [
  { id: 1, team: 1, army: 12, land: 4, dead: 0 },
  { id: 2, team: 2, army: 10, land: 3, dead: 0 },
];
const teamOf = (id) => id;

// A clear 3x3 single-line frame: our attacker (0) sits next to a neutral plain
// (1) that the rival (2) is about to take, the rival owns a crown (5), and a
// second source (7) has its own neutral target (8).
function fixture() {
  const b = createBoard(3, 3, 1);
  b.fogMode = false;
  b.grid_type.set([1, 200, 2, 101, 200, 102, 1, 1, 200]);
  b.army_cnt.set([5, 0, 6, 2, 0, 2, 1, 4, 0]);
  return b;
}

// A shadow-like prediction: the replayed relay board plus the order it just
// chose (`./shadow` `pred` shape).
function shadowPred(b) {
  const board = relay.createBoard(3, 3, 2);
  board.grid_type.set(b.grid_type);
  board.army_cnt.set(b.army_cnt);
  const pred = {
    from: 2,
    to: 1,
    mode: 2,
    build: null,
    relayMe: 2,
    armed: true,
    state: { board, relayMe: 2, queue: [{ from: 2, to: 1, mode: 2, build: null }] },
  };
  return pred;
}

const CANDIDATES = [
  { score: 100, from: 0, to: 1, mode: 2, send: 4 },
  { score: 97, from: 7, to: 8, mode: 2, send: 3 },
];

test("defaults: off, two plies with the rival's real planner", () => {
  const cfg = serply2.config({}, {});
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.plies, 2);
  assert.equal(cfg.ahead, '1');
  assert.equal(cfg.mode, 'band');
  assert.ok(cfg.margin > 0 && cfg.k > 1 && cfg.budget > 0);
  // Round 22: the wide pool ships on, with its own adoption threshold.
  assert.equal(cfg.wide, true);
  assert.equal(cfg.wideK, 8);
  assert.ok(cfg.wideMargin > cfg.margin);
  assert.equal(serply2.config({}, { BOT3_MEDIT_SERPLY2: '1' }).enabled, true);
  assert.equal(serply2.config({}, { BOT3_MEDIT_SERPLY2_ALL: '0' }).wide, false);
  const tuned = serply2.config(
    {},
    {
      BOT3_MEDIT_SERPLY2: '1',
      BOT3_SERPLY2_BAND: '0.1',
      BOT3_SERPLY2_PLIES: '3',
      BOT3_SERPLY2_K: '4',
      BOT3_SERPLY2_MARGIN: '7',
      BOT3_MEDIT_SERPLY2_ALL_K: '5',
      BOT3_MEDIT_SERPLY2_ALL_MARGIN: '150',
    },
  );
  assert.equal(tuned.band, 0.1);
  assert.equal(tuned.plies, 3);
  assert.equal(tuned.k, 4);
  assert.equal(tuned.margin, 7);
  assert.equal(tuned.wideK, 5);
  assert.equal(tuned.wideMargin, 150);
});

test('the ahead prediction replays relay on a scratch board only', () => {
  const b = fixture();
  const pred = shadowPred(b);
  const store = serply2.freshStore(b.size);
  const state = loadBoard(createState(b.size), b, null);
  const before = {
    lastFrom: Array.from(pred.state.board.lastFrom),
    lastMove: Array.from(pred.state.board.lastMove),
    column: pred.state.board.column,
    grid: Array.from(pred.state.board.grid_type),
  };
  const ops = serply2.predictAhead(pred, store, state, 60, [1, 2], teamOf);
  assert.ok(Array.isArray(ops));
  assert.notEqual(store.aheadBoard, pred.state.board);
  assert.deepEqual(Array.from(pred.state.board.lastFrom), before.lastFrom);
  assert.deepEqual(Array.from(pred.state.board.lastMove), before.lastMove);
  assert.equal(pred.state.board.column, before.column);
  assert.deepEqual(Array.from(pred.state.board.grid_type), before.grid);
});

test('stands down while disabled, unarmed, before the start turn or with a queue', () => {
  const b = fixture();
  const pred = shadowPred(b);
  const base = { enabled: true, start: 0, margin: 0, plies: 2 };
  const run = (over, overPred = pred, turn = 60) =>
    serply2.choose({
      b,
      turn,
      candidates: CANDIDATES,
      pred: overPred,
      leaderboard: players,
      config: serply2.config({ ...base, ...over }, {}),
    });
  assert.equal(run({ enabled: false }), -1);
  assert.equal(run({}, { ...pred, armed: false }), -1);
  assert.equal(run({ start: 60 }, pred, 59), -1, 'before the start turn');
  assert.equal(run({}, null), -1);
  assert.equal(run({}, { ...pred, state: null }), -1);
  assert.equal(
    run({}, { ...pred, state: { ...pred.state, queue: [1, 2].map(() => pred.state.queue[0]) } }),
    -1,
  );
  // A duplicate of the stock order is never adopted.
  assert.equal(run({}, pred, 60), -1);
});

test('the layer never mutates the frame board while it searches', () => {
  const b = fixture();
  const pred = shadowPred(b);
  const grid = Array.from(b.grid_type);
  const army = Array.from(b.army_cnt);
  serply2.choose({
    b,
    turn: 60,
    candidates: CANDIDATES,
    pred,
    leaderboard: players,
    config: serply2.config({ enabled: true, start: 0, plies: 2 }, {}),
  });
  assert.deepEqual(Array.from(b.grid_type), grid);
  assert.deepEqual(Array.from(b.army_cnt), army);
});

function prices(b, pred, cfg) {
  const ctx = contextOf(b);
  const store = serply2.freshStore(b.size);
  loadBoard(store.start, b, null);
  return CANDIDATES.map((op) => {
    const result = serply2.scoreOf(store, ctx, b, 60, pred, op, cfg, teamOf);
    assert.ok(result && Number.isFinite(result.value));
    return result.value;
  });
}

test("the deeper tick is priced by the rival's real planner, not a rollout", () => {
  const b = fixture();
  const pred = shadowPred(b);
  const before = serply2.totals.aheadCalls;
  const deep = prices(b, pred, serply2.config({ enabled: true, plies: 2, ahead: '1' }, {}));
  const afterDeep = serply2.totals.aheadCalls;
  prices(b, pred, serply2.config({ enabled: true, plies: 2, ahead: '0' }, {}));
  // The real opponent model is queried once per simulated line; the symmetric
  // rollout is not, and both models still terminate on a finite value.
  assert.equal(afterDeep - before, deep.length);
  assert.equal(serply2.totals.aheadCalls, afterDeep);
  for (const value of deep) assert.ok(Number.isFinite(value));
});

test('adoption follows the deeper value, and margin still vetoes it', () => {
  const b = fixture();
  const pred = shadowPred(b);
  const cfg = serply2.config(
    { enabled: true, start: 0, band: 1, mode: 'all', margin: 0, plies: 2, wide: false },
    {},
  );
  const [stock, live] = prices(b, pred, cfg);
  const expected = live > stock ? 1 : -1;
  assert.equal(
    serply2.choose({ b, turn: 60, candidates: CANDIDATES, pred, leaderboard: players, config: cfg }),
    expected,
  );
  assert.equal(
    serply2.choose({
      b,
      turn: 60,
      candidates: CANDIDATES,
      pred,
      leaderboard: players,
      config: serply2.config({ ...cfg, margin: 1e6 }, {}),
    }),
    -1,
  );
  // The narrow band must keep the stock order when the difference is inside it.
  assert.equal(
    serply2.choose({
      b,
      turn: 60,
      candidates: [
        { ...CANDIDATES[0], score: 100 },
        { ...CANDIDATES[1], score: 50 },
      ],
      pred,
      leaderboard: players,
      config: serply2.config({ ...cfg, band: 0.05, mode: 'band' }, {}),
    }),
    -1,
  );
});

test('flag on without an armed shadow leaves the planner order byte-identical', () => {
  const previous = process.env.BOT3_MEDIT_SERPLY2;
  const before = chooseOrders(fixture(), 60, players, false);
  process.env.BOT3_MEDIT_SERPLY2 = '1';
  try {
    const after = chooseOrders(fixture(), 60, players, false);
    assert.deepEqual(after, before);
    assert.ok(before.length > 0);
  } finally {
    if (previous === undefined) delete process.env.BOT3_MEDIT_SERPLY2;
    else process.env.BOT3_MEDIT_SERPLY2 = previous;
  }
});

test('fog rooms are refused by the planner gate', () => {
  const previous = process.env.BOT3_MEDIT_SERPLY2;
  const b = fixture();
  b.fogMode = true;
  b.fog.fill(1);
  const before = chooseOrders(b, 60, players, false);
  process.env.BOT3_MEDIT_SERPLY2 = '1';
  try {
    assert.deepEqual(chooseOrders(b, 60, players, false), before);
  } finally {
    if (previous === undefined) delete process.env.BOT3_MEDIT_SERPLY2;
    else process.env.BOT3_MEDIT_SERPLY2 = previous;
  }
});

// The wide pool is every legal order of ours, including shapes the planner drops
// with a non-positive score (a rear bank the band never carries, a build the
// investor gate suppressed, a move into a cell the band does not reach).
test('the wide pool is the whole legal order set', () => {
  const b = fixture();
  // Source 6 is an owned plain with 60 army: the planner's band carries only the
  // two marching orders, so its city build is a wide-pool-only candidate.
  b.army_cnt[6] = 60;
  const pool = serply2.legalPool(b, contextOf(b), 1, teamOf);
  const key = (op) => `${op.from}>${op.to}:${op.build ?? ''}`;
  const keys = new Set(pool.map(key));
  assert.ok(keys.has('0>1:'), 'the marching candidate is in the pool');
  assert.ok(keys.has('6>6:b'), 'the rear build is in the pool');
  // Every move is one step along the adjacency and never onto a mountain.
  for (const op of pool) {
    if (op.build) {
      assert.equal(op.from, op.to);
      continue;
    }
    assert.ok(b.neighbors[op.from].includes(op.to));
    assert.notEqual(b.grid_type[op.to], 201);
  }
  // The pool is priced by the search: one tick of stage 1 per legal order.
  const before = serply2.totals.widePriced;
  serply2.choose({
    b,
    turn: 60,
    candidates: CANDIDATES,
    pred: shadowPred(b),
    leaderboard: players,
    config: serply2.config({ enabled: true, start: 0, wide: true, wideK: 4, wideMargin: 0 }, {}),
  });
  assert.equal(serply2.totals.widePriced - before, pool.length);
});

test('wide mode cannot emit an illegal order', () => {
  // Whatever the search promotes, the planner must still emit a legal order: the
  // injected candidate is appended to its own candidate list, and `take()` only
  // validates the lane guard.
  const b = fixture();
  b.army_cnt[6] = 60;
  const pred = shadowPred(b);
  const cfg = serply2.config({ enabled: true, start: 0, wide: true, wideMargin: 0 }, {});
  const candidates = CANDIDATES.map((op) => ({ ...op }));
  const pick = serply2.choose({ b, turn: 60, candidates, pred, leaderboard: players, config: cfg });
  if (pick < 0) return;
  const op = candidates[pick];
  assert.ok(op.from >= 0 && op.from < b.size);
  assert.ok(op.build === 'b' || op.build === 'c' || b.neighbors[op.from].includes(op.to));
  assert.equal(b.grid_type[op.from] % 50, 1, 'only our own cells may be ordered');
});
