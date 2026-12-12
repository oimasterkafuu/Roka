'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  config,
  active,
  classOf,
  biasOf,
  order,
  openingOrder,
  DEFAULTS,
  ISLAND_SWAMP,
} = require('./medfog-tie');

// Mediterranean fog frame: our team is 1, the rival 2, neutral 0.
const frame = (extra) => ({
  teams: new Uint8Array([1, 1, 2, 0, 0, 0, 0, 0, 0, 0]),
  myTeam: 1,
  cols: 10,
  homeDist: new Int32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
  fog: true,
  multi: false,
  maze: false,
  swamp: 0.4,
  explored: 0.7,
  players: 2,
  seat: 1,
  turn: 100,
  ...extra,
});

const room = (extra) => frame(extra);

test('shipped default is the gated composite arm and can be turned off', () => {
  assert.deepStrictEqual(config({}), DEFAULTS);
  assert.equal(DEFAULTS.variant, 10);
  assert.equal(DEFAULTS.strike, 0.5);
  assert.equal(DEFAULTS.merge, 0.1);
  assert.equal(DEFAULTS.seat, 1);
  assert.equal(DEFAULTS.explored, 0.35);
  assert.equal(DEFAULTS.swampMin, 0.25);
  assert.equal(active(config({}), room()), true);
  // `MEDIT_FOG_TIE=0` restores the shipped planner ordering exactly.
  const off = config({ MEDIT_FOG_TIE: '0' });
  assert.equal(active(off, room()), false);
  const candidates = [
    { score: 10, from: 1, to: 2 },
    { score: 12, from: 2, to: 3 },
    { score: 10.4, from: 4, to: 5 },
  ];
  const before = candidates.map((op) => op.from);
  assert.equal(order(off, frame(), candidates), candidates);
  assert.deepStrictEqual(
    candidates.map((op) => op.from),
    before,
  );
});

test('the room gate is the Mediterranean shape only', () => {
  const cfg = config({ MEDIT_FOG_TIE: '5' });
  assert.equal(active(cfg, room()), true);
  assert.equal(active(cfg, room({ swamp: ISLAND_SWAMP })), false, 'archipelago arms at 0.5');
  assert.equal(active(cfg, room({ multi: true })), false);
  assert.equal(active(cfg, room({ maze: true })), false);
  assert.equal(active(cfg, room({ fog: false })), false);
  assert.equal(active(cfg, room({ players: 4 })), false);
  assert.equal(active(cfg, room({ players: 1 })), false);
});

test('the explored, swamp-floor and turn knobs close the random/maze leak', () => {
  const probe = (extra) =>
    active(
      config({
        MEDIT_FOG_TIE: '10',
        MEDIT_FOG_TIE_STRIKE: '0.5',
        MEDIT_FOG_TIE_MERGE: '0.1',
        ...extra,
      }),
      room(),
    );
  // The shipped floors arm on the Mediterranean frame.
  assert.equal(probe({}), true);
  // Explored floor: the Mediterranean frame (0.7) passes 0.6 but not 0.8.
  assert.equal(probe({ MEDIT_FOG_TIE_EXPLORED: '0.6' }), true);
  assert.equal(probe({ MEDIT_FOG_TIE_EXPLORED: '0.8' }), false);
  assert.equal(active(config({}), room({ explored: 0.34 })), false);
  assert.equal(active(config({}), room({ explored: 0.35 })), true);
  // Random structural swamp is 0.04-0.12, so a 0.25-0.35 floor excludes it.
  assert.equal(probe({ MEDIT_FOG_TIE_SWAMP_MIN: '0.25' }), true);
  assert.equal(probe({ MEDIT_FOG_TIE_SWAMP_MIN: '0.5' }), false);
  assert.equal(probe({ MEDIT_FOG_TIE_SWAMP_MIN: '0.3' }), true);
  assert.equal(
    active(config({ MEDIT_FOG_TIE: '10', MEDIT_FOG_TIE_SWAMP_MIN: '0.3' }), room({ swamp: 0.2 })),
    false,
    'a low-swamp room is not the Mediterranean cell',
  );
  assert.equal(active(config({ MEDIT_FOG_TIE: '10', MEDIT_FOG_TIE_SWAMP_MIN: '0.3' }), room({ swamp: 0.12 })), false);
  // Turn floor.
  assert.equal(probe({ MEDIT_FOG_TIE_TURN: '100' }), true);
  assert.equal(probe({ MEDIT_FOG_TIE_TURN: '200' }), false);
  assert.equal(active(config({ MEDIT_FOG_TIE: '10', MEDIT_FOG_TIE_TURN: '100' }), room({ turn: 10 })), false);
});

test('the seat knob restricts the layer to one seat', () => {
  const seat0 = config({ MEDIT_FOG_TIE: '5', MEDIT_FOG_TIE_SEAT: '0' });
  const seat1 = config({ MEDIT_FOG_TIE: '5', MEDIT_FOG_TIE_SEAT: '1' });
  assert.equal(active(seat0, room({ seat: 0 })), true);
  assert.equal(active(seat0, room({ seat: 1 })), false);
  assert.equal(active(seat1, room({ seat: 0 })), false);
  assert.equal(active(seat1, room({ seat: 1 })), true);
});

test('a bias variant without a positive epsilon stays inert', () => {
  const cfg = config({ MEDIT_FOG_TIE: '5', MEDIT_FOG_TIE_EPS: '0' });
  assert.equal(active(cfg, room()), false);
  // The epsilon is clamped below one: it may never outrank a whole point.
  assert.equal(config({ MEDIT_FOG_TIE_EPS: '9' }).eps, 0.9);
});

test('epsilon variants only resolve near-ties toward their class', () => {
  const cfg = config({ MEDIT_FOG_TIE: '5', MEDIT_FOG_TIE_EPS: '0.5' });
  const ctx = frame();
  const strike = { score: 100, from: 1, to: 2 };
  const neutral = { score: 100.4, from: 3, to: 3 };
  const biased = [strike, neutral];
  order(cfg, ctx, biased);
  assert.deepStrictEqual(
    biased.map((op) => op.to),
    [2, 3],
    'a strike within the epsilon takes the near-tie',
  );
  // A whole point of material keeps its order: the epsilon is below one and
  // the ranking is exact, so no bucket can merge the two.
  const behind = [
    { score: 100, from: 1, to: 2 },
    { score: 101, from: 3, to: 3 },
  ];
  order(cfg, ctx, behind);
  assert.deepStrictEqual(
    behind.map((op) => op.to),
    [3, 2],
  );
  // The same pair under the merge variant resolves the other way.
  const merge = config({ MEDIT_FOG_TIE: '4', MEDIT_FOG_TIE_EPS: '0.5' });
  const swapped = [
    { score: 100, from: 1, to: 2 },
    { score: 100.4, from: 3, to: 3 },
  ];
  order(merge, ctx, swapped);
  assert.deepStrictEqual(
    swapped.map((op) => op.to),
    [3, 2],
  );
});

test('candidate classes are build, own merge, strike and neutral advance', () => {
  const ctx = frame();
  assert.equal(classOf({ build: 'b', to: 0 }, ctx), 'build');
  assert.equal(classOf({ to: 1 }, ctx), 'merge');
  assert.equal(classOf({ to: 2 }, ctx), 'strike');
  assert.equal(classOf({ to: 3 }, ctx), 'advance');
  const stretch = config({ MEDIT_FOG_TIE: '8', MEDIT_FOG_TIE_EPS: '0.5' });
  assert.equal(biasOf(stretch, ctx, { build: 'c' }), 0);
  assert.equal(biasOf(stretch, ctx, { to: 2 }), 0.5);
});

test('geometry variants only reorder one score unit apart', () => {
  const ctx = frame();
  // 100 and 100.4 share one bucket; 101.5 is a whole point above the first and
  // 1.1 above the second, so no variant may lift it behind them.
  const pairs = () => [
    { score: 100, from: 2, to: 7 },
    { score: 100.4, from: 1, to: 8 },
    { score: 101.5, from: 3, to: 1 },
  ];
  for (const variant of ['1', '2', '3', '9']) {
    const sorted = pairs();
    order(config({ MEDIT_FOG_TIE: variant }), ctx, sorted);
    assert.equal(sorted[0].to, 1, `variant ${variant} puts the whole point first`);
    assert.deepStrictEqual(
      sorted.slice(1).map((op) => op.to).sort(),
      [7, 8],
      `variant ${variant} keeps the near-tie group behind it`,
    );
  }
  // Reverse inside the equal group.
  const reversed = pairs();
  order(config({ MEDIT_FOG_TIE: '1' }), ctx, reversed);
  assert.deepStrictEqual(
    reversed.map((op) => op.to),
    [1, 8, 7],
  );
  // Column-major inside the equal group: column 7 before column 8.
  const column = [
    { score: 50, from: 2, to: 8 },
    { score: 50, from: 5, to: 7 },
  ];
  order(config({ MEDIT_FOG_TIE: '2' }), ctx, column);
  assert.deepStrictEqual(
    column.map((op) => op.to),
    [7, 8],
  );
  // Nearest own crown first / farthest own crown first.
  const crown = [
    { score: 50, from: 2, to: 8 },
    { score: 50, from: 5, to: 3 },
  ];
  const near = crown.map((op) => ({ ...op }));
  order(config({ MEDIT_FOG_TIE: '3' }), ctx, near);
  assert.deepStrictEqual(
    near.map((op) => op.to),
    [3, 8],
  );
  const far = crown.map((op) => ({ ...op }));
  order(config({ MEDIT_FOG_TIE: '9' }), ctx, far);
  assert.deepStrictEqual(
    far.map((op) => op.to),
    [8, 3],
  );
});

test('the composite variant biases strikes and merges in the same sort', () => {
  const cfg = config({
    MEDIT_FOG_TIE: '10',
    MEDIT_FOG_TIE_STRIKE: '0.5',
    MEDIT_FOG_TIE_MERGE: '0.1',
  });
  const ctx = frame();
  assert.equal(active(cfg, room()), true);
  assert.equal(biasOf(cfg, ctx, { to: 2 }), 0.5, 'strike bias');
  assert.equal(biasOf(cfg, ctx, { to: 1 }), 0.1, 'merge bias');
  assert.equal(biasOf(cfg, ctx, { to: 3 }), 0, 'neutral advance stays unbiased');
  assert.equal(biasOf(cfg, ctx, { build: 'b', to: 0 }), 0, 'builds stay unbiased');
  // Both classes resolve their own near-tie at once: the strike inside 0.5 and
  // the merge inside 0.1, while a whole point still wins.
  const both = [
    { score: 102, from: 5, to: 7 },
    { score: 100, from: 1, to: 2 },
    { score: 100.4, from: 3, to: 3 },
    { score: 100, from: 4, to: 1 },
    { score: 100.05, from: 5, to: 6 },
  ];
  order(cfg, ctx, both);
  assert.deepStrictEqual(
    both.map((op) => op.to),
    [7, 2, 3, 1, 6],
  );
  // Unset knobs fall back to the screened pair (strike 0.5, merge 0.1),
  // and a composite with both classes at zero is inert.
  const wide = config({ MEDIT_FOG_TIE: '10' });
  assert.equal(wide.strike, 0.5);
  assert.equal(wide.merge, 0.1);
  assert.equal(active(config({ MEDIT_FOG_TIE: '10', MEDIT_FOG_TIE_STRIKE: '0', MEDIT_FOG_TIE_MERGE: '0' }), room()), false);
  // The composite is clamped like every other epsilon and stays inside the
  // Mediterranean room gate.
  assert.equal(
    config({ MEDIT_FOG_TIE: '10', MEDIT_FOG_TIE_STRIKE: '9', MEDIT_FOG_TIE_MERGE: '9' }).merge,
    0.9,
  );
  assert.equal(active(cfg, room({ swamp: ISLAND_SWAMP })), false);
  assert.equal(active(cfg, room({ fog: false })), false);
});

test('the opening tie only reorders equal-priority moves', () => {
  const moves = () => [
    { from: 0, to: 8, priority: 900 },
    { from: 1, to: 7, priority: 900 },
    { from: -1, to: -1, priority: 1200 },
  ];
  const off = moves();
  assert.deepStrictEqual(openingOrder(config({}), off), moves());
  const reverse = moves();
  openingOrder(config({ MEDIT_FOG_OPENING_TIE: '1' }), reverse, 10);
  assert.deepStrictEqual(
    reverse.map((move) => move.to),
    [-1, 7, 8],
  );
  const column = moves();
  openingOrder(config({ MEDIT_FOG_OPENING_TIE: '2' }), column, 10);
  assert.deepStrictEqual(
    column.map((move) => move.to),
    [-1, 7, 8],
  );
  // A real priority difference keeps the search's own order and the wait move
  // stays behind a move the search priced the same, but a higher priority wins.
  const higher = [
    { from: 0, to: 8, priority: 900 },
    { from: 1, to: 7, priority: 901 },
    { from: -1, to: -1, priority: 899 },
  ];
  openingOrder(config({ MEDIT_FOG_OPENING_TIE: '1' }), higher, 10);
  assert.deepStrictEqual(
    higher.map((move) => move.to),
    [7, 8, -1],
  );
});
