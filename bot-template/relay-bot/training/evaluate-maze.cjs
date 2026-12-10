'use strict';

// Maze 1v1 baseline matrix: the acceptance matrix, but on corridor boards.
// 3 opponents (relay control / anti / apex) x maze map x standard size x single
// line x fog off/on x 32 seeds with swapped seats = 384 games at 1000 ticks.
//
//   pnpm run eval:relay:maze
//
// Thin preset over `./evaluate-matrix`: everything can still be overridden from
// the environment (SEED_TO=16, WORKERS=10, OUT=..., SUMMARY=...). The recorded
// baseline lives in `../results/maze-baseline-*` (see ../EVALUATION.md).
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const preset = {
  MAPS: 'maze',
  OPPONENTS: 'relay,anti,apex',
  MODES: '000,010',
  SEED_FROM: '1',
  SEED_TO: '32',
  OUT: 'data/scratch/relay-maze.jsonl',
  SUMMARY: 'data/scratch/relay-maze.json',
};
for (const [key, value] of Object.entries(preset)) process.env[key] ??= value;
// The maze generator seeds off the seed name, so the prefix stays the acceptance
// one: the boards are then the same ones every run of this preset compares.
fs.mkdirSync(path.join(ROOT, 'data/scratch'), { recursive: true });
require('./evaluate-matrix.cjs');
