'use strict';

// Fast anti-regression screen: `relay` frozen control x random map x standard
// size x single line x fog off/on x 16 seeds with swapped seats = 64 games at
// 1000 ticks. The seeds are the first half of the acceptance matrix, so every
// result pairs game by game with the recorded random-map matrices.
//
//   pnpm run eval:relay:regress
//
// Thin preset over `./evaluate-matrix`: everything can still be overridden from
// the environment (SEED_TO, WORKERS, NO_GATE, ...). To gate a candidate against
// the branch-start reference:
//
//   node bot-template/relay-bot/training/compare.cjs \
//     data/scratch/relay-regress.jsonl \
//     bot-template/relay-bot/results/regression-baseline-results.jsonl
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const preset = {
  MAPS: 'random',
  OPPONENTS: 'relay',
  MODES: '000,010',
  SEED_FROM: '1',
  SEED_TO: '16',
  OUT: 'data/scratch/relay-regress.jsonl',
  SUMMARY: 'data/scratch/relay-regress.json',
};
for (const [key, value] of Object.entries(preset)) process.env[key] ??= value;
fs.mkdirSync(path.join(ROOT, 'data/scratch'), { recursive: true });
require('./evaluate-matrix.cjs');
