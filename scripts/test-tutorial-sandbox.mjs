import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { GameEngine } = require('../dist/game-engine.js');
const { boardFor, configFor, COLS } = require('../dist/game-engine/tutorial-sandbox.js');
const browser = vm.createContext({ TextEncoder });
vm.runInContext(await readFile('static/tutorial-engine.js', 'utf8'), browser);
const { TutorialSandbox } = browser.RokaTutorialEngine;
const plain = (value) => JSON.parse(JSON.stringify(value));
const cell = (row, col) => row * COLS + col;
const move = (x, y, dx, dy, mode = 2) => ({ kind: 'm', x, y, dx, dy, mode });
const callbacks = {
  update() {},
  emitInitMap() {},
  chatMessage() {},
  endGame() {},
  md5: (value) => value,
  replayStore: { saveReplay: async () => '' },
};

test('browser bundle matches live seeded GameEngine through growth, enqueue, undo and clear', async () => {
  const config = configFor('orders', 'normal');
  const live = await GameEngine.create(config, ['1', '2'], ['1', '2'], 'test', callbacks);
  const { GameEngine: BrowserEngine } = browser.RokaTutorialEngine;
  const sandbox = await BrowserEngine.createTutorial(config);
  assert.deepEqual(plain(sandbox.frameForTutorial(1)), live.frameForTutorial(1));
  const [row, col] = live.generals[0];
  const target = [
    [row - 1, col],
    [row + 1, col],
    [row, col - 1],
    [row, col + 1],
  ].find(([targetRow, targetCol]) => live.gridType[targetRow]?.[targetCol] === 0);
  assert.ok(target);
  for (let turn = 1; turn <= 52; turn++) {
    for (const engine of [live, sandbox]) {
      if ([4, 7, 10].includes(turn)) engine.addMove('1', row, col, ...target, turn === 4 ? 2 : 1);
      if (turn === 7) engine.popQueue('1');
      if (turn === 10) engine.clearQueue('1');
    }
    await live.gameTick();
    sandbox.stepForTutorial();
    assert.deepEqual(plain(sandbox.frameForTutorial(1)), live.frameForTutorial(1), `Tick ${turn}`);
    assert.deepEqual(plain(sandbox.queueForTutorial()), live.queueForTutorial());
  }
});

test('browser sandboxes settle real attack order, isolated supply and build validation', async () => {
  const intercept = await TutorialSandbox.create('intercept');
  const config = configFor('intercept', 'visible');
  const live = await GameEngine.create(config, ['1', '2'], ['1', '2'], 'test', callbacks);
  live.initializeTutorialBoard(boardFor('intercept'));
  for (const op of [move(2, 5, 3, 5), move(4, 5, 3, 5), move(3, 5, 3, 6)]) {
    intercept.enqueue(op);
    live.addMove('1', op.x, op.y, op.dx, op.dy, op.mode);
  }
  const first = intercept.step();
  await live.gameTick();
  assert.deepEqual(plain(intercept.frame()), live.frameForTutorial(1));
  assert.deepEqual(plain(intercept.queue()), live.queueForTutorial());
  assert.deepEqual(plain(first.executed.map((op) => op.seq)), [1, 2]);
  assert.equal(intercept.queue().length, 1);
  assert.equal(intercept.frame().grid_type[cell(3, 5)], 1);
  assert.equal(intercept.frame().army_cnt[cell(3, 5)], 5);
  assert.equal(intercept.frame().army_cnt[cell(3, 4)], 15);
  assert.equal(intercept.frame().isolated[cell(3, 4)], 1);

  const build = await TutorialSandbox.create('build');
  build.enqueue({ kind: 'b', x: 3, y: 4 });
  build.enqueue({ kind: 'b', x: 3, y: 3 });
  build.enqueue({ kind: 'c', x: 3, y: 3 });
  const settlement = build.step();
  assert.deepEqual(plain(settlement.removedSeq), [1, 2]);
  assert.deepEqual(plain(settlement.executed.map((op) => op.seq)), [2]);
  assert.equal(build.frame().army_cnt[cell(3, 3)], 60);
  build.step();
  assert.equal(build.frame().grid_type[cell(3, 3)], 101);
  assert.equal(build.frame().army_cnt[cell(3, 3)], 10);
  const fresh = await TutorialSandbox.create('build');
  assert.equal(fresh.frame().turn, 0);
  assert.equal(fresh.queue().length, 0);
});

test('fog modes retain building memory, mask armies and refresh on rescout', async () => {
  const sandbox = await TutorialSandbox.create('fog');
  const target = cell(3, 5);
  const mountain = cell(0, 5);
  const ally = cell(0, 10);
  const normal = () => sandbox.frame('normal', 1);
  assert.equal(normal().fog[cell(1, 0)], 0, 'crown grants radius 2');
  assert.equal(normal().fog[cell(2, 5)], 0, 'scout grants a diagonal sightline');
  assert.equal(normal().fog[cell(1, 5)], 2, 'plain scout does not grant radius 2');
  assert.equal(normal().grid_type[ally], 103, 'teammate supplies shared sight');
  assert.equal(normal().grid_type[mountain], 200);
  assert.equal(sandbox.frame('explored', 1).grid_type[mountain], 201);
  assert.equal(sandbox.frame('visible').fog, undefined);
  sandbox.enqueue(move(2, 2, 3, 2), '2');
  sandbox.step();
  assert.equal(normal().fog[target], 1);
  assert.equal(normal().grid_type[target], 52);
  assert.equal(normal().army_cnt[target], 0);
  assert.equal(normal().fog[cell(3, 4)], 0, 'isolated scouts retain their own tile');
  sandbox.enqueue({ kind: 'c', x: 3, y: 5 }, '2');
  sandbox.step();
  assert.equal(sandbox.frame('visible').grid_type[target], 102);
  assert.equal(normal().grid_type[target], 52);
  sandbox.enqueue(move(3, 1, 3, 2));
  sandbox.step();
  assert.equal(normal().fog[target], 0);
  assert.equal(normal().grid_type[target], 102);
});

test('text rules cover current keyboard, queue, vision, and construction', async () => {
  const text = await readFile('views/tutorial-text.pug', 'utf8');
  assert.doesNotMatch(text, /方向键推兵|空格跳回最近主城|WASD 或方向键/);
  for (const fact of [
    '方向键只移动光标',
    '多线选中所有己方主城',
    '数字编队 0–19',
    'Command',
    'Shift',
    'span.kbd Z',
    'span.kbd Q',
    'span.kbd E',
    'span.kbd X',
    'span.kbd C',
    '50 兵力',
    '100 兵力',
    '3×3',
    '5×5',
    '全局大队列',
    '入度',
    '最后所见',
    '/replays',
  ])
    assert.ok(text.includes(fact), fact);
});
