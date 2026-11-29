import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const root = path.resolve('static');
let browser;

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  const asset = pathname === '/tutorial/interactive' ? '/tutorial.html' : pathname;
  const resolved = path.resolve(root, '.' + asset);
  if (!resolved.startsWith(root + path.sep)) return response.writeHead(404).end();
  try {
    const body = await readFile(resolved);
    response
      .writeHead(200, { 'content-type': types[path.extname(asset)] || 'application/octet-stream' })
      .end(body);
  } catch {
    response.writeHead(404).end();
  }
});

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
});

async function open(t, viewport, touch = false) {
  const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(6000);
  t.after(() => page.close());
  const errors = [];
  const production = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (/\/api\/|\/socket\.io\//.test(request.url()) || !request.url().includes('127.0.0.1'))
      production.push(request.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/tutorial/interactive`);
  await page.locator('#map td').first().waitFor();
  t.after(() => {
    assert.deepEqual(errors, []);
    assert.deepEqual(production, []);
  });
  return page;
}

function controls(page) {
  const button = (name) => page.locator(`[data-action="${name}"]`);
  const cell = (row, col) => page.locator(`[data-cell="${row},${col}"]`);
  const press = (key) => page.keyboard.press(key);
  const tick = () => button('tick').click();
  const pending = () => page.locator('#tutorial-pending').innerText();
  const settled = () => page.locator('#tutorial-settled').innerText();
  const next = async (title) => {
    assert.equal(await page.locator('#tutorial-status').innerText(), '本关完成');
    await button('next').click();
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
  };
  const drag = async () => {
    const box = await page.locator('#tutorial-viewport').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 30, box.y + 49, { steps: 4 });
    await page.mouse.up();
  };
  const typeOrder = async (row, col, key) => {
    await cell(row, col).click();
    await press(key);
  };
  return { button, cell, press, tick, pending, settled, next, drag, typeOrder };
}

test('desktop completes nine chapters and verifies actual queue, isolation, fog and victory', async (t) => {
  const page = await open(t, { width: 1280, height: 900 });
  const { button, cell, press, tick, pending, settled, next, drag, typeOrder } = controls(page);
  assert.equal(await button('next').isDisabled(), true);
  await drag();
  await page.mouse.wheel(0, -100);
  await typeOrder(3, 1, 'ArrowUp');
  assert.match(await cell(2, 1).getAttribute('class'), /tutorial-cursor/);
  assert.equal(await pending(), '待发 0 条');
  await next('推兵与待发队列');

  await typeOrder(3, 1, 'd');
  await press('d');
  assert.match(await pending(), /待发 2/);
  assert.equal(await cell(3, 2).locator('.tutorial-marker').textContent(), '→');
  await press('e');
  assert.match(await pending(), /待发 1/);
  await press('q');
  assert.equal(await pending(), '待发 0 条');
  await typeOrder(3, 1, 'd');
  await tick();
  await press('z');
  await press('d');
  await tick();
  await press('Shift+d');
  await tick();
  assert.match(await settled(), /智能分兵/);
  await next('多线、多选与编队');

  await typeOrder(3, 1, 'Shift+ArrowRight');
  await cell(5, 1).click({ modifiers: ['Shift'] });
  await press('Control+a');
  assert.equal((await page.locator('.selected-secondary').count()) + 1, 4);
  await press('Space');
  assert.equal((await page.locator('.selected-secondary').count()) + 1, 2);
  await press('Control+Alt+9');
  await cell(3, 1).click();
  await press('Alt+9');
  assert.equal(await page.locator('.control-group-label').count(), 2);
  await press('d');
  await tick();
  assert.match(await settled(), /已执行 2/);
  await next('两路协同截击');

  await typeOrder(2, 5, 's');
  await typeOrder(4, 5, 'w');
  await tick();
  assert.match(await cell(3, 5).getAttribute('class'), /c1/);
  assert.equal(await cell(3, 4).innerText(), '15');
  assert.match(await cell(3, 4).getAttribute('class'), /tutorial-isolated-1/);
  await next('建设与发育');

  await typeOrder(3, 4, 'x');
  await tick();
  assert.match(await settled(), /丢弃/);
  await typeOrder(3, 2, 'x');
  await tick();
  assert.equal(await cell(3, 2).innerText(), '55');
  await press('c');
  await tick();
  await typeOrder(3, 3, 'c');
  assert.match(await pending(), /待发 2/);
  await tick();
  await tick();
  assert.match(await cell(3, 3).getAttribute('class'), /general/);
  const crownBeforeBurst = Number(await cell(3, 3).innerText());
  await button('advance').click();
  assert.equal(await page.locator('#tutorial-turn').innerText(), 'Tick 26');
  assert.match(await page.locator('#tutorial-match-mode').innerText(), /爆发期/);
  assert.equal(await cell(3, 4).innerText(), '21');
  assert.equal(Number(await cell(3, 3).innerText()), crownBeforeBurst + 21);
  await next('断链、衰减与重连');

  await tick();
  assert.equal(await cell(3, 4).innerText(), '20');
  assert.doesNotMatch(await cell(5, 5).getAttribute('class'), /isolated/);
  await button('advance').click();
  assert.equal(await cell(3, 4).innerText(), '19');
  assert.match(await cell(3, 4).getAttribute('class'), /tutorial-isolated-2/);
  await typeOrder(3, 2, 'd');
  await tick();
  assert.equal(await cell(3, 4).innerText(), '38');
  await next('迷雾与队伍视野');

  const fog = page.locator('#tutorial-fog');
  assert.match(await cell(0, 5).getAttribute('class'), /fog-unexplored/);
  await tick();
  await tick();
  assert.match(await cell(3, 5).getAttribute('class'), /city.*fog-memory/);
  assert.equal(await cell(3, 5).innerText(), '');
  await fog.selectOption('explored');
  assert.match(await cell(0, 5).getAttribute('class'), /mountain/);
  await fog.selectOption('visible');
  assert.match(await cell(3, 5).getAttribute('class'), /general/);
  await fog.selectOption('normal');
  await page.locator('#tutorial-observer').selectOption('3');
  assert.match(await cell(0, 10).getAttribute('class'), /general c3/);
  await tick();
  assert.match(await cell(3, 5).getAttribute('class'), /general c2/);
  await page.locator('#tutorial-history').press('ArrowLeft');
  assert.match(await cell(3, 5).getAttribute('class'), /city.*fog-memory/);
  await next('实战考核');

  await typeOrder(3, 1, 'd');
  await tick();
  await tick();
  await tick();
  assert.match(await page.locator('#tutorial-status').innerText(), /失守/);
  await button('reset').click();
  await page.waitForFunction(() => document.querySelector('#tutorial-turn').textContent === 'Tick 0');
  await typeOrder(3, 2, 'x');
  await typeOrder(2, 5, 's');
  await typeOrder(4, 5, 'w');
  await tick();
  await typeOrder(3, 2, 'd');
  await tick();
  await tick();
  await typeOrder(3, 1, 'd');
  await press('d');
  await press('d');
  await press('d');
  await press('d');
  await press('d');
  await press('d');
  await press('d');
  for (let turns = 0; turns < 8; turns++) {
    if (await button('tick').isDisabled()) break;
    await tick();
  }
  await next('自由沙盒');
  await typeOrder(3, 1, 'd');
  await tick();
  assert.match(await settled(), /已执行 1/);
  await button('reset').click();
  await page.waitForFunction(() => document.querySelector('#tutorial-turn').textContent === 'Tick 0');
  assert.equal(await pending(), '待发 0 条');
  await button('previous').click();
  await page.getByRole('heading', { name: '实战考核' }).waitFor();
  assert.equal(await button('next').isDisabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1280);
});

test('390px touch viewport scrolls separately from drag and reaches chapter controls', async (t) => {
  const page = await open(t, { width: 390, height: 844 }, true);
  const { button, cell, pending, next } = controls(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const box = await page.locator('#tutorial-viewport').boundingBox();
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: box.x + 110, y: box.y + 20 }],
  });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: box.x + 134, y: box.y + 45 }],
  });
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const transform = await page.locator('#map').evaluate((element) => element.style.transform);
  assert.match(transform, /24px.*25px/);
  await session.detach();
  await button('zoom-in').tap();
  await page.waitForFunction(
    (previous) => document.querySelector('#map').style.transform !== previous,
    transform,
  );
  await cell(3, 1).tap();
  await page.getByRole('button', { name: '向上', exact: true }).tap();
  await next('推兵与待发队列');
  await cell(3, 1).tap();
  await button('input').tap();
  await page.getByRole('button', { name: '向右', exact: true }).tap();
  assert.match(await pending(), /待发 1/);
  await button('tick').tap();
  assert.match(await cell(3, 2).getAttribute('class'), /c1/);
  await button('reset').tap();
  assert.equal(await pending(), '待发 0 条');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const navigation = await button('reset').boundingBox();
  assert.ok(navigation.y >= 0 && navigation.y + navigation.height <= 844);
});
