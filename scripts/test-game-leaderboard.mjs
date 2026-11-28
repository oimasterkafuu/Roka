import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
const staticDir = new URL('../static/', import.meta.url);
const game = await readFile(new URL('game.html', staticDir), 'utf8');
const header = ['玩家', '兵力', '领土'];
const teamHeader = ['队伍', ...header];
const alice = { uid: 'Alice', id: 1, team: 1, army: 80, land: 9, class_: '' };
const bot = { uid: 'Bot', id: 2, team: 2, army: 30, land: 3, class_: '', ai: true };
const carol = { uid: 'Carol', id: 3, team: 2, army: 99, land: 11, class_: '' };
const teamEntries = [alice, { ...bot, team: 1 }, carol];

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const url = 'http://roka.test/games/leaderboard';
  await page.route('**/*', (route) =>
    route.request().url() === url ? route.fulfill({ contentType: 'text/html', body: game }) : route.abort(),
  );
  await page.goto(url);

  const table = page.locator('#game-leaderboard');
  const rows = () =>
    table
      .locator('tr')
      .evaluateAll((elements) => elements.map((row) => Array.from(row.cells, (cell) => cell.textContent)));
  const initialRows = await rows();

  for (const path of [
    'vendor/jquery/jquery-3.6.0.min.js',
    'vendor/lodash/lodash-4.17.21.min.js',
    'username.js',
    'main/core-globals.js',
    'main/room-controls.js',
    'main/render-update.js',
  ]) {
    await page.addScriptTag({ path: fileURLToPath(new URL(path, staticDir)) });
  }
  await page.evaluate(() => {
    Object.assign(window, {
      n: 0,
      m: 0,
      grid_type: [],
      army_cnt: [],
      route: [],
      selx: -1,
      extra_selected_cells: [],
      match_multi_line: false,
      general_order: [],
      client_id: 'test-client',
      in_game: true,
      replay_data: { vision: new Map() },
      setRoomTopLeftVisible() {},
      refreshSpectateMode() {},
      spectateEvents: [],
      socket: { emit: (...args) => spectateEvents.push(args) },
    });
    usernameCacheSeed({
      Alice: { colorClass: 'rt-blue' },
      Bot: { colorClass: 'rt-gray' },
      Carol: { colorClass: 'rt-green' },
    });
  });

  const renderFrame = (leaderboard, { fog = false, replay = false } = {}) =>
    page.evaluate(
      ({ leaderboard, fog, replay }) => {
        window.is_replay = replay;
        window.player = fog || replay ? 0 : 1;
        update({ leaderboard, kills: {}, turn: 4, ...(fog ? { fog: [] } : {}) });
      },
      { leaderboard, fog, replay },
    );
  const assertAliceLink = async () => {
    const link = table.locator('td.leaderboard-name.c1 > a.rt-blue[data-username="Alice"]');
    assert.equal(await link.textContent(), 'Alice');
    assert.equal(await link.getAttribute('href'), '/u/Alice');
  };

  await renderFrame([bot, alice]);
  assert.deepEqual(await rows(), [header, ['Alice', '80', '9'], ['[AI] Bot', '30', '3']]);
  await assertAliceLink();

  const liveTeamRows = [
    teamHeader,
    ['2', 'Carol', '99', '11'],
    ['1', 'Alice', '80', '9'],
    ['1', '[AI] Bot', '30', '3'],
  ];
  await renderFrame(teamEntries);
  assert.deepEqual(await rows(), liveTeamRows);
  await assertAliceLink();

  await renderFrame(teamEntries, { fog: true });
  assert.deepEqual(await rows(), liveTeamRows);
  await assertAliceLink();
  await page.evaluate(() => $('#spectate-mode').show());
  await page.locator('#tabs-spectate-view').getByText('队伍 1', { exact: true }).click({ timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => spectateEvents), [['spectate_view', { team: 1 }]]);
  await renderFrame(teamEntries, { fog: true });
  assert.deepEqual(await rows(), liveTeamRows);

  await renderFrame(
    teamEntries.map(({ ai, ...entry }) => entry),
    { replay: true },
  );
  assert.deepEqual(await rows(), [
    teamHeader,
    ['1', '队伍 1', '110', '12'],
    ['', 'Alice', '80', '9'],
    ['', 'Bot', '30', '3'],
    ['2', '队伍 2', '99', '11'],
    ['', 'Carol', '99', '11'],
  ]);
  await assertAliceLink();
  await renderFrame([alice, { ...bot, ai: false }], { replay: true });
  assert.deepEqual(await rows(), [teamHeader, ['1', 'Alice', '80', '9'], ['2', 'Bot', '30', '3']]);
  assert.deepEqual(
    await table.evaluate(({ style }) => [
      style.getPropertyValue('--lb-army-w'),
      style.getPropertyValue('--lb-land-w'),
    ]),
    ['3.5ch', '2.5ch'],
  );
  assert.deepEqual(initialRows, [header]);
  assert.deepEqual(errors, []);
  console.log('PASS game leaderboard: solo, teams, fog spectating, and replay');
} finally {
  await browser.close();
}
