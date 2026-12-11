'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { crown3Config, founderAllowed, siteAllowed, outpostAllowed, DEFAULTS } = require('./mcrown3');

const env = (extra) => ({ ...extra });

test('a rival with no doom stack keeps the inherited crown economy', () => {
  const cfg = crown3Config({}, env({}));
  assert.deepStrictEqual(cfg, DEFAULTS);
  // Past the horizon, a spreading rival (max stack 55) is still an economy race.
  const spreading = { turn: 400, rivalStack: 55, enemyDist: 9 };
  assert.equal(founderAllowed(cfg, spreading), true);
  assert.equal(siteAllowed(cfg, spreading), true);
  assert.equal(outpostAllowed(cfg, spreading), true);
  // Before the horizon every path is open regardless of the rival's shape.
  assert.equal(siteAllowed(cfg, { turn: 100, rivalStack: 200 }), true);
  assert.equal(outpostAllowed(cfg, { turn: 100, rivalStack: 200, enemyDist: 9 }), true);
});

test('a rival doom stack closes the horizon', () => {
  const cfg = crown3Config({}, env({}));
  const racing = { turn: 101, rivalStack: 100, enemyDist: 9 };
  assert.equal(founderAllowed(cfg, racing), false);
  assert.equal(siteAllowed(cfg, racing), false);
  assert.equal(outpostAllowed(cfg, racing), false);
});

test('no config at all (fog/multi/maze) leaves the inherited path untouched', () => {
  for (const config of [null, undefined]) {
    assert.equal(founderAllowed(config, { turn: 400, rivalStack: 200 }), true);
    assert.equal(siteAllowed(config, { turn: 400, rivalStack: 200 }), true);
    assert.equal(outpostAllowed(config, { turn: 400, rivalStack: 200 }), true);
  }
});

test('BOT3_MEDIT_CROWN3=0 disables the layer', () => {
  const cfg = crown3Config({}, env({ BOT3_MEDIT_CROWN3: '0' }));
  assert.equal(cfg.enabled, false);
  assert.equal(siteAllowed(cfg, { turn: 400, rivalStack: 200 }), true);
  assert.equal(outpostAllowed(cfg, { turn: 400, rivalStack: 200 }), true);
});

test('BOT3_MEDIT_CROWN3=off is the same switch as 0', () => {
  assert.equal(crown3Config({}, env({ BOT3_MEDIT_CROWN3: 'off' })).enabled, false);
  assert.equal(crown3Config({}, env({ BOT3_MEDIT_CROWN3: '1' })).enabled, true);
});

test('TURN moves the horizon and 0 removes it', () => {
  const early = crown3Config({}, env({ BOT3_MEDIT_CROWN3_TURN: '40' }));
  assert.equal(siteAllowed(early, { turn: 40, rivalStack: 999 }), true);
  assert.equal(siteAllowed(early, { turn: 41, rivalStack: 999 }), false);
  const never = crown3Config({}, env({ BOT3_MEDIT_CROWN3_TURN: '0' }));
  assert.equal(siteAllowed(never, { turn: 900, rivalStack: 999 }), true);
});

test('STACK moves the doom-stack threshold', () => {
  const cfg = crown3Config({}, env({ BOT3_MEDIT_CROWN3_STACK: '150' }));
  assert.equal(siteAllowed(cfg, { turn: 120, rivalStack: 149 }), true);
  assert.equal(siteAllowed(cfg, { turn: 120, rivalStack: 150 }), false);
  const always = crown3Config({}, env({ BOT3_MEDIT_CROWN3_STACK: '0' }));
  assert.equal(siteAllowed(always, { turn: 120, rivalStack: 0 }), false);
});

test('RESUME closes the window again and 0 keeps it open', () => {
  const cfg = crown3Config({}, env({}));
  assert.equal(founderAllowed(cfg, { turn: 150, rivalStack: 999 }), false);
  assert.equal(founderAllowed(cfg, { turn: 151, rivalStack: 999 }), true);
  const open = crown3Config({}, env({ BOT3_MEDIT_CROWN3_RESUME: '0' }));
  assert.equal(founderAllowed(open, { turn: 900, rivalStack: 999 }), false);
});

test('SITE / OUTPOST switches remove one founding path each', () => {
  const noSite = crown3Config({}, env({ BOT3_MEDIT_CROWN3_SITE: '0' }));
  assert.equal(siteAllowed(noSite, { turn: 10, rivalStack: 0 }), false);
  assert.equal(outpostAllowed(noSite, { turn: 10, rivalStack: 0 }), true);
  const noOutpost = crown3Config({}, env({ BOT3_MEDIT_CROWN3_OUTPOST: '0' }));
  assert.equal(outpostAllowed(noOutpost, { turn: 10, rivalStack: 0 }), false);
  assert.equal(siteAllowed(noOutpost, { turn: 10, rivalStack: 0 }), true);
});

test('DIST keeps forward outposts out', () => {
  const cfg = crown3Config({}, env({ BOT3_MEDIT_CROWN3_DIST: '4' }));
  assert.equal(outpostAllowed(cfg, { turn: 10, rivalStack: 0, enemyDist: 5 }), true);
  assert.equal(outpostAllowed(cfg, { turn: 10, rivalStack: 0, enemyDist: 3 }), false);
  // The site path has no distance rule of its own.
  assert.equal(siteAllowed(cfg, { turn: 10, rivalStack: 0 }), true);
});

test('a mirror duel is skipped unless asked for', () => {
  const cfg = crown3Config({}, env({}));
  const racingMirror = { turn: 120, rivalStack: 500, mirror: true };
  assert.equal(founderAllowed(cfg, racingMirror), true);
  assert.equal(siteAllowed(cfg, racingMirror), true);
  assert.equal(outpostAllowed(cfg, racingMirror), true);
  // BOT3_MEDIT_CROWN3_MIRROR=1 prices the mirror room like any other room.
  const forced = crown3Config({}, env({ BOT3_MEDIT_CROWN3_MIRROR: '1' }));
  assert.equal(founderAllowed(forced, racingMirror), false);
  // A non-mirror room is unaffected by the switch.
  assert.equal(founderAllowed(cfg, { turn: 120, rivalStack: 500, mirror: false }), false);
});

test('garbage env values fall back to the shipped defaults', () => {
  const cfg = crown3Config({}, env({ BOT3_MEDIT_CROWN3_TURN: 'nope', BOT3_MEDIT_CROWN3_STACK: '' }));
  assert.equal(cfg.turn, DEFAULTS.turn);
  assert.equal(cfg.stack, DEFAULTS.stack);
  assert.equal(cfg.enabled, DEFAULTS.enabled);
});
