'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createBoard } = require('./planner');
const {
  DEFAULTS,
  islandsConfig,
  islandsOrders,
  isActive,
  knownSwampShare,
  plainDistance,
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

test('keep the clear gate above the Mediterranean share and the fog gate at 0.5', () => {
  const config = islandsConfig({}, {});
  assert.equal(DEFAULTS.minSwamp, 0.5);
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
