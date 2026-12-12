'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createBoard } = require('./planner');
const {
  DEFAULTS,
  islandsConfig,
  islandsOrders,
  islandsTailOrders,
  isActive,
  knownSwampShare,
  plainDistance,
  tieActive,
} = require('./islands');

const players = [
  { id: 1, team: 1, army: 10, land: 1, dead: 0 },
  { id: 2, team: 2, army: 10, land: 1, dead: 0 },
];

// 5x5 room: one crown in the corner, `swamps` neutral swamp cells, the rest
// unclaimed plain. The share is exact, so the clear/fog gates can be pinned.
function room(swamps, fog = false) {
  const b = createBoard(5, 5, 1);
  b.grid_type.fill(200);
  b.grid_type[0] = 101;
  for (let i = 1; i <= swamps; i++) b.grid_type[i] = 204;
  b.fogMode = fog;
  return b;
}

test('measure the swamp share over the cells the team has seen', () => {
  const b = room(13);
  assert.equal(knownSwampShare(b), 13 / 25);
  b.fog.fill(1);
  b.fog[1] = 0;
  b.fog[2] = 0;
  // Only the two revealed swamps count once the rest (including the crown) is
  // hidden.
  assert.equal(knownSwampShare(b), 1);
});

test('keep the clear gate above the Mediterranean share and the fog gate at 0.48', () => {
  const config = islandsConfig({}, {});
  assert.equal(DEFAULTS.minSwamp, 0.48);
  assert.equal(DEFAULTS.minSwampClear, 0.55);
  const clear = room(13); // 0.52: a Mediterranean-like clear board
  assert.equal(isActive(clear, 10, players, false, config), false);
  const fog = room(13, true);
  assert.equal(isActive(fog, 10, players, false, config), true);
  // A swamp-heavy archipelago clear board arms the layer.
  const islands = room(16); // 0.64
  assert.equal(isActive(islands, 10, players, false, config), true);
});

test('stand down as soon as a rival reaches the clear frontier', () => {
  const config = islandsConfig({}, {});
  const b = room(16);
  b.grid_type[24] = 2; // rival cell in the far corner
  b.army_cnt[24] = 10;
  // Distance 4 from the crown at 0 is outside the frontier gate.
  assert.equal(isActive(b, 10, players, false, config), true);
  // The measured gate is 1: a rival two cells out still leaves the race ours.
  b.grid_type[24] = 200;
  b.grid_type[2] = 2; // distance 2 from the crown
  assert.equal(isActive(b, 10, players, false, config), true);
  b.grid_type[2] = 200;
  b.grid_type[1] = 2; // adjacent to our crown
  assert.equal(isActive(b, 10, players, false, config), false);
});

test('claim the best unclaimed plain and never price an unclaimed mountain', () => {
  const b = createBoard(3, 3, 1);
  b.grid_type.fill(200);
  b.grid_type[0] = 101;
  b.grid_type[1] = 201; // mountain next to the crown
  b.army_cnt[0] = 5;
  const config = { ...islandsConfig({}, {}), minSwamp: 0, minSwampClear: 0 };
  const [order] = islandsOrders(b, 10, players, false, null, config);
  assert.ok(order, 'the layer emits one order');
  assert.equal(order.from, 0);
  assert.equal(order.to, 3, 'the mountain is skipped for the plain below it');
  assert.equal(order.mode, 2);
});

test('stop after the burst window', () => {
  const b = room(16);
  const config = islandsConfig({}, {});
  assert.equal(isActive(b, DEFAULTS.until, players, false, config), true);
  assert.equal(isActive(b, DEFAULTS.until + 1, players, false, config), false);
  assert.equal(isActive(room(16, true), DEFAULTS.fogUntil + 1, players, false, config), false);
});

test('plainDistance measures steps to the nearest unclaimed plain', () => {
  const b = createBoard(3, 3, 1);
  b.grid_type.fill(204);
  b.grid_type[8] = 200;
  const dist = plainDistance(b);
  assert.equal(dist[8], 0);
  assert.equal(dist[7], 1);
  assert.equal(dist[0], 4);
});

// --- known-plain tail (`ISLANDS_FOG_TAIL`) -------------------------------

// 5x5 fog room with a crown in the corner and `plains` unclaimed plains next to
// it; everything else is swamp (share >= 0.5, so the burst layer and the tail
// both arm on it).
function tailRoom(plains = [1, 2, 5, 6, 10]) {
  const b = createBoard(5, 5, 1);
  b.grid_type.fill(204);
  b.grid_type[0] = 101;
  for (const i of plains) b.grid_type[i] = 200;
  b.army_cnt[0] = 5;
  b.fogMode = true;
  return b;
}
const tailOn = (env = {}) => islandsConfig({ ISLANDS_FOG_TAIL: '1', ...env }, {});

test('the tail is on by default and only arms in the fog 1v1 window', () => {
  assert.equal(DEFAULTS.fogTail, true);
  assert.equal(tailOn().fogTail, true);
  assert.equal(islandsConfig({ ISLANDS_FOG_TAIL: '0' }, {}).fogTail, false);
  assert.equal(DEFAULTS.tailFrom, 45);
  assert.equal(DEFAULTS.tailUntil, 60);
  const b = tailRoom();
  const planned = [{ from: 2, to: 7, mode: 2 }];
  assert.equal(
    islandsTailOrders(b, 50, players, false, planned, islandsConfig({ ISLANDS_FOG_TAIL: '0' }, {})),
    planned,
  );
  const config = tailOn();
  for (const turn of [DEFAULTS.tailFrom, DEFAULTS.tailFrom + 1, DEFAULTS.tailUntil - 1])
    assert.notEqual(islandsTailOrders(b, turn, players, false, planned, config), planned);
  for (const turn of [DEFAULTS.tailFrom - 1, DEFAULTS.tailUntil])
    assert.equal(islandsTailOrders(b, turn, players, false, planned, config), planned);
  // Teams, multi-line rooms and clear rooms never arm the tail.
  assert.equal(
    islandsTailOrders(b, 50, [...players, { id: 3, team: 3, land: 1 }], false, planned, config),
    planned,
  );
  assert.equal(islandsTailOrders(b, 50, players, true, planned, config), planned);
  b.fogMode = false;
  assert.equal(islandsTailOrders(b, 50, players, false, planned, config), planned);
});

test('the tail never touches a corridor board or a Mediterranean swamp share', () => {
  const config = tailOn();
  const corridor = tailRoom();
  for (const i of [4, 8, 12, 16, 20, 24, 3, 7]) corridor.grid_type[i] = 201;
  const planned = [{ from: 1, to: 2, mode: 2 }];
  assert.equal(islandsTailOrders(corridor, 50, players, false, planned, config), planned);
  // A fogged Mediterranean board tops out below the 0.5 gate: 12/25 = 0.48.
  const med = createBoard(5, 5, 1);
  med.grid_type.fill(200);
  med.grid_type[0] = 101;
  for (let i = 1; i <= 12; i++) med.grid_type[i] = 204;
  med.army_cnt[0] = 5;
  med.fogMode = true;
  assert.equal(knownSwampShare(med), 12 / 25);
  assert.equal(islandsTailOrders(med, 50, players, false, planned, config), planned);
});

test('the tail only captures a plain that is visible right now', () => {
  const config = tailOn();
  const b = tailRoom([2, 6]);
  const planned = [{ from: 2, to: 7, mode: 2 }];
  // Neighbours of the crown (1, 5) are swamp: nothing to bank.
  assert.equal(islandsTailOrders(b, 50, players, false, planned, config), planned);
  // An unknown cell reads as plain in fog; it is not a target for the tail.
  b.grid_type[1] = 200;
  b.fog[1] = 2;
  assert.equal(islandsTailOrders(b, 50, players, false, planned, config), planned);
  // Explored but currently fogged is known terrain, still not a live capture.
  b.fog[1] = 1;
  assert.equal(islandsTailOrders(b, 50, players, false, planned, config), planned);
  // Visible plain next to our territory: the tail takes the frame.
  b.fog[1] = 0;
  assert.deepEqual(islandsTailOrders(b, 50, players, false, planned, config), [{ from: 0, to: 1, mode: 2 }]);
});

test('the tail leaves builds and planned plain captures to the planner, and keeps merges when asked', () => {
  const config = tailOn({ ISLANDS_TAIL_MERGE: '0' });
  const b = tailRoom();
  const build = [{ from: 0, to: 0, build: 'c' }];
  assert.equal(islandsTailOrders(b, 50, players, false, build, config), build);
  b.grid_type[2] = 51; // our own city: a merge target
  const merge = [{ from: 1, to: 2, mode: 2 }];
  b.grid_type[2] = 51;
  assert.equal(islandsTailOrders(b, 50, players, false, merge, config), merge);
  b.grid_type[2] = 200;
  const plain = [{ from: 1, to: 2, mode: 2 }];
  assert.equal(islandsTailOrders(b, 50, players, false, plain, config), plain);
  // Nothing to capture at all: the inherited plan comes back by identity.
  const empty = tailRoom([10]);
  assert.equal(islandsTailOrders(empty, 50, players, false, plain, config), plain);
});

test('the optional land and cover gates stand the tail down', () => {
  const b = tailRoom();
  const planned = [{ from: 2, to: 7, mode: 2 }];
  const behind = [
    { id: 1, team: 1, army: 10, land: 22 },
    { id: 2, team: 2, army: 10, land: 20 },
  ];
  const land0 = tailOn({ ISLANDS_TAIL_LAND: '0' });
  const land5 = tailOn({ ISLANDS_TAIL_LAND: '5' });
  assert.equal(land0.tailLand, 0);
  assert.equal(islandsTailOrders(b, 50, behind, false, planned, land0), planned);
  assert.deepEqual(islandsTailOrders(b, 50, behind, false, planned, land5), [{ from: 0, to: 1, mode: 2 }]);
  // A visible rival two cells from the crown trips `TAIL_CONTACT=2`; the same
  // board with `TAIL_CONTACT=1` is still out of contact and keeps the tail on.
  const contact = tailRoom();
  contact.grid_type[2] = 2;
  contact.army_cnt[2] = 4;
  const near = tailOn({ ISLANDS_TAIL_CONTACT: '2' });
  const far = tailOn({ ISLANDS_TAIL_CONTACT: '1' });
  assert.equal(islandsTailOrders(contact, 50, players, false, planned, near), planned);
  assert.deepEqual(islandsTailOrders(contact, 50, players, false, planned, far), [
    { from: 0, to: 1, mode: 2 },
  ]);
});

test('the merge policy replaces the planner merge by default and can keep it explicitly', () => {
  const b = tailRoom();
  b.grid_type[2] = 51; // our own city
  const merge = [{ from: 1, to: 2, mode: 2 }];
  assert.equal(DEFAULTS.tailMerge, true);
  assert.equal(islandsTailOrders(b, 50, players, false, merge, tailOn({ ISLANDS_TAIL_MERGE: '0' })), merge);
  assert.deepEqual(islandsTailOrders(b, 50, players, false, merge, tailOn()), [
    { from: 0, to: 1, mode: 2 },
  ]);
  // A build stays the planner's frame under both policies.
  const build = [{ from: 0, to: 0, build: 'c' }];
  assert.equal(islandsTailOrders(b, 50, players, false, build, tailOn({ ISLANDS_TAIL_MERGE: '1' })), build);
});

// --- burst near-tie rule (`ISLANDS_TIE`) ---------------------------------

const tieOn = (variant, env = {}) =>
  islandsConfig({ ISLANDS_TIE: String(variant), ...env }, {});
const claim = (b, turn, env) => islandsOrders(b, turn, players, false, null, islandsConfig(env, {}));

// Fog island room: 22 of the 24 passable cells are swamp (share 0.917), so the
// burst layer and the near-tie rule both arm on it.
function tieRoom(setup) {
  const b = createBoard(5, 5, 1);
  b.grid_type.fill(204);
  b.grid_type[0] = 101;
  b.fogMode = true;
  setup(b);
  return b;
}

test('the near-tie rule is on by default and never leaves the archipelago fog shape', () => {
  const b = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[5] = 200;
    board.army_cnt[0] = 5;
  });
  const planned = [{ from: 0, to: 1, mode: 2 }];
  assert.equal(DEFAULTS.tie, 1);
  assert.equal(DEFAULTS.tieEps, 0.1);
  assert.equal(tieActive(b, 10, players, false, islandsConfig({}, {})), true);
  // The default path resolves equal targets by the lowest index (variant 1).
  assert.deepEqual(claim(b, 10, {}), planned);
  assert.deepEqual(claim(b, 10, { ISLANDS_TIE: '0' }), planned);
  // Variants only ever move the single expansion order, not the frame shape.
  for (const variant of [1, 2, 3, 4, 5, 6]) {
    const [order] = claim(b, 10, { ISLANDS_TIE: String(variant) });
    assert.equal(order.mode, 2);
    assert.equal(order.from, 0);
  }
  // Clear rooms are inert: the Mediterranean clear cell keeps its order.
  b.fogMode = false;
  for (const variant of [1, 2, 3, 4, 5, 6]) {
    assert.equal(tieActive(b, 10, players, false, tieOn(variant)), false);
    assert.deepEqual(claim(b, 10, { ISLANDS_TIE: String(variant) }), planned);
  }
  // A fogged room below the 0.5 known swamp share is the Mediterranean shape.
  const med = createBoard(5, 5, 1);
  med.grid_type.fill(200);
  med.grid_type[0] = 101;
  for (let i = 1; i <= 11; i++) med.grid_type[i] = 204;
  med.army_cnt[0] = 5;
  med.fogMode = true;
  assert.ok(knownSwampShare(med) < 0.5);
  for (const variant of [1, 2, 3, 4, 5, 6]) {
    assert.equal(tieActive(med, 10, players, false, tieOn(variant)), false);
    assert.deepEqual(
      islandsOrders(med, 10, players, false, null, tieOn(variant)),
      islandsOrders(med, 10, players, false, null, islandsConfig({}, {})),
    );
  }
});

test('the near-tie rule stands down on corridors, team rooms and multi-line rooms', () => {
  const b = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[5] = 200;
    board.army_cnt[0] = 5;
  });
  assert.equal(tieActive(b, 10, players, false, tieOn(2)), true);
  const corridor = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[5] = 200;
    board.army_cnt[0] = 5;
    for (const i of [3, 4, 9, 14, 19, 24, 18, 13, 8, 7]) board.grid_type[i] = 201;
  });
  assert.equal(tieActive(corridor, 10, players, false, tieOn(2)), false);
  assert.equal(tieActive(b, 10, [...players, { id: 3, team: 3, land: 1 }], false, tieOn(2)), false);
  assert.equal(tieActive(b, 10, players, true, tieOn(2)), false);
});

test('variants 1 and 2 resolve an equal score by lower and higher target index', () => {
  // Two equally-paid plains. The leaf order finds (2 -> 7) first; variant 1 is
  // the lowest target (3 -> 4) and variant 2 is the highest (2 -> 7).
  const b = tieRoom((board) => {
    board.grid_type[2] = 1;
    board.grid_type[3] = 1;
    board.grid_type[1] = 201;
    board.grid_type[8] = 201;
    board.grid_type[7] = 200;
    board.grid_type[4] = 200;
    board.army_cnt[2] = 5;
    board.army_cnt[3] = 5;
  });
  assert.deepEqual(claim(b, 10, { ISLANDS_TIE: '0' }), [{ from: 2, to: 7, mode: 2 }]);
  assert.deepEqual(claim(b, 10, {}), [{ from: 3, to: 4, mode: 2 }]);
  assert.deepEqual(claim(b, 10, { ISLANDS_TIE: '1' }), [{ from: 3, to: 4, mode: 2 }]);
  assert.deepEqual(claim(b, 10, { ISLANDS_TIE: '2' }), [{ from: 2, to: 7, mode: 2 }]);
});

test('variants 3 and 4 resolve an equal score by crown distance', () => {
  // (1 -> 2) is two steps from our crown, (6 -> 7) is three.
  const b = tieRoom((board) => {
    board.grid_type[1] = 1;
    board.grid_type[6] = 1;
    board.grid_type[2] = 200;
    board.grid_type[7] = 200;
    board.army_cnt[0] = 1;
    board.army_cnt[1] = 5;
    board.army_cnt[6] = 5;
  });
  assert.deepEqual(claim(b, 10, {}), [{ from: 1, to: 2, mode: 2 }]);
  assert.deepEqual(claim(b, 10, { ISLANDS_TIE: '3' }), [{ from: 1, to: 2, mode: 2 }]);
  assert.deepEqual(claim(b, 10, { ISLANDS_TIE: '4' }), [{ from: 6, to: 7, mode: 2 }]);
});

test('variant 5 gives a plain the near-tie against a swamp hop', () => {
  // At t45 a plain from a 2-stack pays 6.6 and a one-step hop from a 6-stack
  // pays 6.8. Epsilon 0.5 flips that pair; 0.1 keeps the hop (a real gap of 0.2
  // is not a near-tie at the finer epsilon).
  const b = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[5] = 1;
    board.army_cnt[0] = 2;
    board.army_cnt[5] = 6;
  });
  assert.deepEqual(claim(b, 45, {}), [{ from: 5, to: 6, mode: 2 }]);
  assert.deepEqual(claim(b, 45, { ISLANDS_TIE: '5', ISLANDS_TIE_EPS: '0.5' }), [
    { from: 0, to: 1, mode: 2 },
  ]);
  assert.deepEqual(claim(b, 45, { ISLANDS_TIE: '5', ISLANDS_TIE_EPS: '0.1' }), [
    { from: 5, to: 6, mode: 2 },
  ]);
  // The epsilon never crosses a whole point: with the plain a full point ahead
  // the hop cannot win, and with the hop a full point ahead the plain cannot.
  const hop = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[5] = 1;
    board.army_cnt[0] = 2;
    board.army_cnt[5] = 2;
  });
  assert.deepEqual(claim(hop, 45, { ISLANDS_TIE: '5', ISLANDS_TIE_EPS: '0.5' }), [
    { from: 0, to: 1, mode: 2 },
  ]);
});

test('variant 6 lets a feed walk within the epsilon take the tick', () => {
  // Capture: the 6-stack claims plain 1 for 7.8. Feed: the 9-stack walks toward
  // the same plain for 8.98. The 0.1 epsilon puts the walk just ahead.
  const b = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[6] = 1;
    board.grid_type[12] = 1;
    board.army_cnt[0] = 1;
    board.army_cnt[6] = 6;
    board.army_cnt[12] = 9;
  });
  assert.deepEqual(claim(b, 45, {}), [{ from: 6, to: 1, mode: 2 }]);
  assert.deepEqual(claim(b, 45, { ISLANDS_TIE: '6', ISLANDS_TIE_EPS: '0.1' }), [
    { from: 12, to: 7, mode: 2 },
  ]);
});

test('the seat and turn knobs narrow the near-tie rule', () => {
  const b = tieRoom((board) => {
    board.grid_type[1] = 200;
    board.grid_type[5] = 200;
    board.army_cnt[0] = 5;
  });
  assert.equal(tieActive(b, 10, players, false, tieOn(2, { ISLANDS_TIE_SEAT: '0' })), true);
  assert.equal(tieActive(b, 10, players, false, tieOn(2, { ISLANDS_TIE_SEAT: '1' })), false);
  assert.equal(tieActive(b, 10, players, false, tieOn(2, { ISLANDS_TIE_TURN: '30' })), false);
  assert.equal(tieActive(b, 30, players, false, tieOn(2, { ISLANDS_TIE_TURN: '30' })), true);
  // The seat reads `me - 1`, so the second seat sees the opposite knob.
  b.me = 2;
  b.grid_type[0] = 102;
  assert.equal(tieActive(b, 10, players, false, tieOn(2, { ISLANDS_TIE_SEAT: '1' })), true);
  assert.equal(tieActive(b, 10, players, false, tieOn(2, { ISLANDS_TIE_SEAT: '0' })), false);
});
