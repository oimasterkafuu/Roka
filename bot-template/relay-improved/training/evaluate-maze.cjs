'use strict';

// Dedicated regression matrix: `relay` opponent x maze map x standard size x
// clear (no fog) x single line x 16 seeds, i.e. 32 games capped at 1000 ticks.
//
// The acceptance matrix only covers `random` maps, so this is the guard for the
// one layer that used to reach corridor boards unmeasured (`./advance`, see
// RISK.md). It is a thin preset over `./evaluate-matrix`: everything can still
// be overridden from the environment (SEED_TO=32, WORKERS=8, ...).
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const preset = {
  MAPS: 'maze',
  OPPONENTS: 'relay',
  MODES: '000',
  SEED_FROM: '1',
  SEED_TO: '16',
  OUT: 'data/scratch/relay-improved-maze.jsonl',
  SUMMARY: 'data/scratch/relay-improved-maze.json',
};
for (const [key, value] of Object.entries(preset)) process.env[key] ??= value;
// The maze generator seeds off the seed name, so the prefix stays the acceptance
// one: the boards are then the same ones every run of this preset compares.
fs.mkdirSync(path.join(ROOT, 'data/scratch'), { recursive: true });
require('./evaluate-matrix.cjs');
