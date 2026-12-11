'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { finishConfig, finishUpdate, freshFinish, DEFAULTS } = require('./mfinish');

const env = (extra) => ({ ...extra });
const room = (extra) => ({
  turn: 700,
  single: true,
  multi: false,
  fog: false,
  maze: false,
  mirror: true,
  closeSkip: false,
  army: 3000,
  enemyArmy: 3000,
  enemyCrowns: 24,
  danger: 0,
  ...extra,
});

test('shipped defaults are the measured mirror gate', () => {
  const cfg = finishConfig({}, env({}));
  assert.deepStrictEqual(cfg, DEFAULTS);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.startTurn, 600);
  assert.equal(cfg.floor, 0.95);
  assert.equal(cfg.minCrowns, 2);
  assert.equal(cfg.pushTurn, 500);
  assert.equal(cfg.pushScale, 0.75);
  assert.equal(cfg.hold, 0);
});

test('a late parity mirror opens the phase', () => {
  const board = {};
  const out = finishUpdate(board, room(), finishConfig({}, env({})));
  assert.equal(out.active, true);
  assert.equal(out.entries, 1);
  assert.deepStrictEqual(out.entry, { turn: 700, army: 3000, enemyArmy: 3000, enemyCrowns: 24 });
});

test('every gate keeps the inherited planner', () => {
  const cfg = finishConfig({}, env({}));
  const closed = [
    room({ turn: 599 }),
    room({ enemyArmy: 3160 }),
    room({ danger: 1 }),
    room({ mirror: false, enemyCrowns: 0 }),
    room({ single: false }),
    room({ multi: true }),
    room({ fog: true }),
    room({ maze: true }),
    room({ closeSkip: true }),
    room({ enemyCrowns: 1 }),
  ];
  for (const input of closed) assert.equal(finishUpdate({}, input, cfg).active, false, JSON.stringify(input));
});

test('BOT3_MEDIT_FINISH=0 is the A/B switch', () => {
  assert.equal(finishConfig({}, env({ BOT3_MEDIT_FINISH: '0' })).enabled, false);
  assert.equal(finishConfig({}, env({ BOT3_MEDIT_FINISH: 'off' })).enabled, false);
  assert.equal(finishUpdate({}, room(), finishConfig({}, env({ BOT3_MEDIT_FINISH: '0' }))).active, false);
});

test('the mirror proof is latched but a home threat still releases it', () => {
  const cfg = finishConfig({}, env({}));
  const board = {};
  assert.equal(finishUpdate(board, room({ mirror: true }), cfg).active, true);
  // The shadow layer pauses to re-arm; the finished proof keeps the phase on.
  assert.equal(finishUpdate(board, room({ mirror: false }), cfg).active, true);
  // A real home threat hands the tick back to the stock defence.
  assert.equal(finishUpdate(board, room({ mirror: false, danger: 2 }), cfg).active, false);
  assert.equal(finishUpdate(board, room({ mirror: false }), cfg).active, true);
});

test('HOLD latches the phase open until a home is threatened', () => {
  const cfg = finishConfig({}, env({ BOT3_MEDIT_FINISH_HOLD: '1' }));
  const board = {};
  assert.equal(finishUpdate(board, room(), cfg).active, true);
  // Army ratio falls under the floor: with HOLD the phase stays in.
  assert.equal(finishUpdate(board, room({ army: 1200 }), cfg).active, true);
  assert.equal(finishUpdate(board, room({ army: 1200, danger: 1 }), cfg).active, false);
});

test('a non-mirror game never arms the latch', () => {
  const cfg = finishConfig({}, env({}));
  const board = {};
  finishUpdate(board, room({ mirror: false }), cfg);
  assert.deepStrictEqual(board.mfinish, freshFinish());
});

test('the push knobs are passed straight through', () => {
  const cfg = finishConfig({}, env({ BOT3_MEDIT_FINISH_PUSH: '450', BOT3_MEDIT_FINISH_SCALE: '0.5' }));
  const out = finishUpdate({}, room(), cfg);
  assert.equal(out.pushTurn, 450);
  assert.equal(out.pushScale, 0.5);
});

test('out-of-range knobs clamp instead of throwing', () => {
  const cfg = finishConfig(
    {},
    env({ BOT3_MEDIT_FINISH_FLOOR: '9', BOT3_MEDIT_FINISH_SCALE: '0', BOT3_MEDIT_FINISH_CROWNS: '0' }),
  );
  assert.equal(cfg.floor, 4);
  assert.equal(cfg.pushScale, 0.1);
  assert.equal(cfg.minCrowns, 1);
});
