'use strict';

// Unit tests for the clear-room advance layer (`./advance`).
//
// The layer is one tie-break inside `evaluateFrontMove` (`./single-front`), so
// the tests drive that function directly on a tiny encoded board. The encoding
// is the engine's (`src/game-engine/map-encoding.ts`): owned plain = owner,
// neutral plain = 200, mountain = 201, neutral swamp = 204, city = owner + 50,
// crown = owner + 100.

const test = require('node:test');
const assert = require('node:assert/strict');

const { advanceConfig, advanceLayer, DEFAULT_SCORE, DEFAULT_SLOPE, DEFAULT_DELTA, DEFAULT_MIN_SEND } = require('./advance');
const { createBoard } = require('./planner');
const { evaluateFrontMove } = require('./single-front');

const NEUTRAL = 200;

function front(overrides = {}) {
  const rows = 3,
    cols = 7;
  const b = createBoard(rows, cols, 1);
  b.grid_type.fill(NEUTRAL);
  const units = new Float64Array(b.size);
  const teams = new Uint8Array(b.size);
  // Column 0 is ours (a 200-army stack plus a rear garrison), columns 2..4 are
  // the rival's plain, column 6 is the rival's crown.
  for (let r = 0; r < rows; r++) {
    b.grid_type[r * cols] = 1;
    units[r * cols] = r === 1 ? 200 : 5;
    teams[r * cols] = 1;
    b.grid_type[r * cols + 6] = 101;
    units[r * cols + 6] = 400;
    teams[r * cols + 6] = 2;
  }
  const goal = new Int32Array(b.size).fill(6);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) goal[r * cols + c] = cols - 1 - c;
  return {
    b,
    units,
    teams,
    myTeam: 1,
    turn: 200,
    goal,
    required: new Float64Array(b.size).fill(1),
    homeDist: new Int32Array(b.size).fill(5),
    immediate: new Float64Array(b.size),
    cut: new Float64Array(b.size),
    rescue: new Float64Array(b.size),
    frontDist: new Int32Array(b.size).fill(1),
    route: new Int32Array(b.size).fill(1),
    homes: [cols + 0],
    danger: [],
    site: -1,
    self: { army: 600, land: 21, id: 1 },
    rival: null,
    ffa: false,
    wide: false,
    anchorDist: new Int32Array(b.size).fill(6),
    enemyDist: new Int32Array(b.size).fill(6),
    defense: new Int32Array(b.size).fill(0),
    invest: false,
    backup: false,
    closing: false,
    push: 1,
    lead: -1,
    leadDist: null,
    arch: { waterCap: 0 },
    land: null,
    ...overrides,
  };
}

// The lead stack in the middle row steps one cell down the crown field onto a
// neutral cell; the engine resolves it (200 > 0) and nothing lethal is adjacent.
function step(s, score, config) {
  const from = 1 * 7 + 0;
  const to = 1 * 7 + 1;
  return evaluateFrontMove(
    { ...s, advance: config },
    {
      i: from,
      j: to,
      own: false,
      hostile: false,
      strike: false,
      send: s.units[from] - 1,
      remaining: s.units[from] - 1,
      support: 1,
      exposure: 0,
      intercept: false,
      base: false,
      score,
    },
  );
}

test('advance: config keeps the measured defaults and takes overrides', () => {
  const base = advanceConfig({}, {});
  assert.equal(base.enabled, true);
  assert.equal(base.score, DEFAULT_SCORE, 'the band is the inherited merge band');
  assert.equal(base.slope, DEFAULT_SLOPE);
  assert.equal(base.delta, DEFAULT_DELTA);
  assert.equal(base.minSend, DEFAULT_MIN_SEND, 'a dribble is not an advance');
  assert.equal(base.turn, 0, 'the opening march reads the same field');
  assert.equal(advanceConfig({}, { BOT3_ADVANCE_DELTA: '140' }).delta, 140);
  assert.equal(advanceConfig({}, { BOT3_ADVANCE: '0' }).enabled, false);
});

test('advance: a resolved capture down the crown field outranks the merge band', () => {
  const s = front();
  const off = step(s, 0, advanceConfig({ enabled: false }, {}));
  const on = step(s, 0, advanceConfig({}, {}));
  const targetMoves = s.goal[8];
  const band = DEFAULT_SCORE - DEFAULT_SLOPE * targetMoves + DEFAULT_DELTA;
  assert.ok(off < band, `without the layer the capture keeps its 63-100 band (${off})`);
  assert.ok(on >= band, `with the layer it reaches the merge band plus the margin (${on})`);
});

test('advance: the layer only moves a resolved, affordable, forward capture', () => {
  const on = advanceConfig({}, {});
  const off = advanceConfig({ enabled: false }, {});
  const move = (over = {}) => ({
    i: 7,
    j: 8,
    own: false,
    hostile: false,
    strike: false,
    send: 199,
    remaining: 199,
    support: 1,
    exposure: 0,
    intercept: false,
    base: false,
    ...over,
  });
  // A build on the site is still worth more than the advance.
  assert.ok(DEFAULT_SCORE + DEFAULT_DELTA < 675, 'site funding keeps the tick');
  // A stack smaller than `minSend` is a dribble, not a column.
  const small = front();
  small.units[7] = 10;
  assert.equal(
    evaluateFrontMove({ ...small, advance: on }, move({ send: 9, remaining: 9 })),
    evaluateFrontMove({ ...small, advance: off }, move({ send: 9, remaining: 9 })),
    'a 9-army push is not lifted',
  );
  // Landing next to a stack that beats us is not an advance either.
  const hot = front();
  hot.immediate[8] = 900;
  assert.equal(
    evaluateFrontMove({ ...hot, advance: on }, move()),
    evaluateFrontMove({ ...hot, advance: off }, move()),
    'an unpayable reply is refused',
  );
  // A move that does not lower the field is untouched.
  const flat = front();
  assert.equal(
    evaluateFrontMove({ ...flat, advance: on }, move({ i: 7, j: 14, own: true, remaining: 204 })),
    evaluateFrontMove({ ...flat, advance: off }, move({ i: 7, j: 14, own: true, remaining: 204 })),
    'a lateral own merge keeps its inherited band',
  );
});

test('advance: a corridor board disables the layer through one helper', () => {
  // `RISK.md`: the front planner only reaches a maze board from tick 250, and
  // the band was measured on open maps, so the planner asks `advanceLayer`.
  assert.equal(advanceLayer(true).enabled, false, 'maze boards keep the inherited band');
  assert.equal(advanceLayer(false).enabled, true, 'open boards keep the layer');
  // Explicit overrides still win, so an A/B can force it on for one run.
  assert.equal(advanceLayer(true, { enabled: true }).enabled, true);
});
