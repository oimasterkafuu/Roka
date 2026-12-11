'use strict';

// Mediterranean + Archipelago 1v1 baseline matrix: the acceptance matrix, but
// on the two island map families. 3 opponents (relay control / anti / apex) x
// 2 maps x standard size (normal, 1v1 ratio 0.34) x single line x fog off/on x
// 64 seeds with swapped seats = 1536 games capped at 1000 ticks.
//
//   WORKERS=12 pnpm run eval:relay:medit-islands
//
// Thin preset over `./evaluate-matrix`: everything can still be overridden from
// the environment (SEED_TO=16, WORKERS=10, OUT=..., SUMMARY=...). The seed
// prefix stays `medit-baseline`, the shared board identity of the island
// matrices: the map is generated from the seed name, so changing the prefix
// changes the boards and breaks per-game comparison with earlier island runs.
// The recorded baseline lives in `../results/medit-islands-baseline-*` (see
// ../EVALUATION.md).
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const preset = {
  MAPS: 'mediterranean,archipelago',
  OPPONENTS: 'relay,anti,apex',
  MODES: '000,010',
  SEED_PREFIX: 'medit-baseline',
  SEED_FROM: '1',
  SEED_TO: '64',
  TICKS: '1000',
  OUT: 'data/scratch/relay-medit-islands.jsonl',
  SUMMARY: 'data/scratch/relay-medit-islands.json',
};
for (const [key, value] of Object.entries(preset)) process.env[key] ??= value;
fs.mkdirSync(path.join(ROOT, 'data/scratch'), { recursive: true });
require('./evaluate-matrix.cjs');
