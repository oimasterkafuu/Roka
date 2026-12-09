'use strict';

// Per-cell win/loss/timeout table for one or more result files, plus the delta
// against a reference file. Diagnostics only; used by the endgame study.
//
//   node bot-template/relay-improved/training/endgame-table.cjs a.jsonl [b.jsonl]
const fs = require('node:fs');

function read(file) {
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function cell(row) {
  return `${row.opponent}/${row.fog ? 'fog' : 'clear'}${row.multi ? '/multi' : ''}${row.large ? '/large' : ''}`;
}

function tally(rows) {
  const cells = new Map();
  for (const row of rows) {
    const key = cell(row);
    const entry = cells.get(key) ?? { win: 0, loss: 0, timeout: 0, seeds: new Set() };
    entry[row.result] += 1;
    entry.seeds.add(`${row.seed}#${row.seat}`);
    cells.set(key, entry);
  }
  return cells;
}

function line(name, entry) {
  const games = entry.win + entry.loss + entry.timeout;
  const rate = ((entry.win / games) * 100).toFixed(1);
  return `${name.padEnd(22)} ${String(entry.win).padStart(3)}/${String(entry.loss).padStart(3)}/${String(entry.timeout).padStart(3)}  ${rate.padStart(5)}%  (${games} games)`;
}

function main() {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error('usage: endgame-table.cjs <results.jsonl> [reference.jsonl]');
  const runs = files.map((file) => ({ file, cells: tally(read(file)) }));
  const keys = [...new Set(runs.flatMap((run) => [...run.cells.keys()]))].sort();
  for (const key of keys) {
    console.log(`== ${key}`);
    for (const run of runs) {
      const entry = run.cells.get(key);
      if (!entry) continue;
      console.log(`  ${line(run.file.replace(/^.*[\\/]/, ''), entry)}`);
    }
    if (runs.length > 1) {
      const [a, b] = runs.map((run) => run.cells.get(key));
      if (a && b) {
        const rate = (entry) => entry.win / (entry.win + entry.loss + entry.timeout);
        console.log(
          `  delta win ${String(b.win - a.win).padStart(4)}  rate ${((rate(b) - rate(a)) * 100).toFixed(1)}pp`,
        );
      }
    }
  }
  const total = (run) => {
    const sum = { win: 0, loss: 0, timeout: 0, seeds: new Set() };
    for (const entry of run.cells.values())
      for (const key of Object.keys(sum)) sum[key] += entry[key];
    return sum;
  };
  for (const run of runs) console.log(`total ${run.file.replace(/^.*[\\/]/, '')}: ${line('', total(run)).trim()}`);
}

main();
