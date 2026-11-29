import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';

const { chromium } = createRequire(import.meta.url)(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
const base = 'http://127.0.0.1:1';
const adminApi = '/api/admin/account-associations';
const observeUrl = '/api/account-device/observe';
const assets = new Set([
  '/account-device.js',
  '/admin.js',
  '/main.css',
  '/styles/admin.css',
  '/username.js',
  '/notify.js',
  '/vendor/jquery/jquery-3.6.0.min.js',
  '/vendor/socket.io/socket.io-4.0.1.js',
]);
const digest = /^[0-9a-f]{64}$/;
let browser;

before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
});

async function mockPage(testContext, handler, options = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', ...options });
  testContext.after(() => context.close());
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const response = handler(url, route.request()) ?? { json: { items: [], colors: {} } };
      return route.fulfill(response);
    }
    const file =
      url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
    if (!file.endsWith('.html') && !assets.has(file)) return route.fulfill({ status: 404 });
    const type = file.endsWith('.html')
      ? 'text/html'
      : file.endsWith('.js')
        ? 'application/javascript'
        : 'text/css';
    return route.fulfill({
      contentType: type,
      body: await readFile(new URL(`../static${file}`, import.meta.url)),
    });
  });
  return context.newPage();
}

async function visitAndObserve(page) {
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === observeUrl);
  await page.goto(base);
  return (await response).request().postDataJSON();
}

test('the normal home page observes authenticated users using only digests', async (testContext) => {
  let username = '';
  const requests = [];
  const page = await mockPage(testContext, (url) => {
    if (url.pathname === '/api/auth/me') {
      requests.push('auth');
      return username ? { json: { username } } : { status: 401, json: {} };
    }
    if (url.pathname === observeUrl) {
      requests.push('observe');
      return { json: { ok: true } };
    }
  });
  await page.goto(base);
  await page.locator('#login-btn').waitFor();
  assert.deepEqual(requests, ['auth']);
  assert.equal(await page.evaluate(() => localStorage.getItem('roka-account-device')), null);

  username = 'Alice';
  const first = await visitAndObserve(page);
  assert.deepEqual(requests, ['auth', 'auth', 'observe']);
  const raw = await page.evaluate(() => localStorage.getItem('roka-account-device'));
  assert.match(raw, digest);
  assert.deepEqual(Object.keys(first).sort(), ['scope', 'signalHash', 'tokenDigest']);
  assert.equal(first.scope, 'browser');
  assert.match(first.signalHash, digest);
  assert.equal(
    first.tokenDigest,
    createHash('sha256').update(`roka-account-device:${base}:browser:${raw}`).digest('hex'),
  );
  assert.equal(JSON.stringify(first).includes(raw), false);
  username = 'Bob';
  assert.deepEqual(await visitAndObserve(page), first);
  assert.equal(await page.getByText('小号管理', { exact: true }).count(), 0);
});

test('blocked persistent storage or unavailable SubtleCrypto uses an ephemeral session token', async (testContext) => {
  const handler = (url) => {
    if (url.pathname === '/api/auth/me') return { json: { username: 'Alice' } };
    if (url.pathname === observeUrl) return { json: { ok: true } };
  };
  const startPrivateSession = async () => {
    const page = await mockPage(testContext, handler);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        get() {
          throw new DOMException('Storage disabled', 'SecurityError');
        },
      });
    });
    return page;
  };
  const privatePage = await startPrivateSession();
  const first = await visitAndObserve(privatePage);
  assert.equal(first.scope, 'session');
  assert.match(first.tokenDigest, digest);
  assert.deepEqual(await visitAndObserve(privatePage), first);
  await privatePage.context().close();
  const reopened = await visitAndObserve(await startPrivateSession());
  assert.equal(reopened.scope, 'session');
  assert.notEqual(reopened.tokenDigest, first.tokenDigest);

  const noSubtle = await mockPage(testContext, handler);
  await noSubtle.addInitScript(() => Object.defineProperty(window.crypto, 'subtle', { value: undefined }));
  const fallback = await visitAndObserve(noSubtle);
  assert.deepEqual(Object.keys(fallback).sort(), ['scope', 'tokenDigest']);
  assert.equal(fallback.scope, 'session');
  assert.match(fallback.tokenDigest, digest);
  assert.equal(await noSubtle.evaluate(() => localStorage.getItem('roka-account-device')), null);
});

test('the admin tab renders group and account counts, paginates, and handles empty and error states', async (testContext) => {
  const now = Date.UTC(2026, 10, 29);
  const browserEvidence = { kind: 'browser', evidence: 'random-browser-token', confidence: 'high' };
  const signal = { kind: 'signal', evidence: 'coarse-signal', confidence: 'low' };
  const group = {
    id: 'alice',
    accountCount: 3,
    deviceCount: 2,
    confidence: 'high',
    evidence: [browserEvidence, signal],
    firstSeenAt: now,
    lastSeenAt: now,
  };
  let detailFailed = false;
  let listFailed = false;
  const page = await mockPage(
    testContext,
    (url) => {
      if (url.pathname === '/api/auth/me') return { json: { username: 'Admin', isAdmin: true } };
      const pageNumber = Number(url.searchParams.get('page'));
      if (url.pathname === adminApi) {
        if (pageNumber === 2 && !listFailed) {
          listFailed = true;
          return { status: 500, json: {} };
        }
        return { json: { page: pageNumber, pageSize: 1, total: 2, items: pageNumber === 1 ? [group] : [] } };
      }
      if (url.pathname === `${adminApi}/alice`) {
        if (!detailFailed) {
          detailFailed = true;
          return { status: 503, json: {} };
        }
        const items =
          pageNumber === 1
            ? [
                { username: 'Alice', evidence: [browserEvidence] },
                { username: 'Bob', evidence: [browserEvidence, signal] },
              ]
            : [{ username: '<img src=x>', evidence: [browserEvidence] }];
        return { json: { group, accounts: { items, total: 3 } } };
      }
    },
    { viewport: { width: 390, height: 850 } },
  );
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/admin#account-associations`);
  const tab = page.getByRole('tab', { name: '小号管理' });
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  const panel = page.getByRole('tabpanel', { name: '小号管理' });
  const groupItem = panel.locator('details');
  await groupItem.getByText('3 个账号 · 2 台设备').waitFor();
  assert.match(
    await groupItem.locator('summary').textContent(),
    /置信度：高.*粗略信号（低）.*首次：.*最近：/s,
  );
  assert.equal(await groupItem.getByText('Alice').count(), 0);
  await groupItem.locator('summary').click();
  await groupItem.getByText('账号列表加载失败。').waitFor();
  await groupItem.getByRole('button', { name: '重试' }).click();
  await groupItem.getByText('已显示 2 / 3 个账号').waitFor();
  assert.deepEqual(await groupItem.locator('li strong').allTextContents(), ['Alice', 'Bob']);
  await groupItem.getByRole('button', { name: '加载更多账号' }).click();
  await groupItem.getByText('已显示 3 / 3 个账号').waitFor();
  assert.equal(await groupItem.getByText('<img src=x>', { exact: true }).count(), 1);
  assert.equal(await groupItem.locator('img').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await panel.getByRole('button', { name: '下一页' }).click();
  await panel.getByText('分组加载失败。').waitFor();
  await panel.getByRole('button', { name: '重试' }).click();
  await panel.getByText('本页暂无账号关联记录。').waitFor();
  await panel.getByRole('button', { name: '上一页' }).click();
  await groupItem.getByText('3 个账号 · 2 台设备').waitFor();
  assert.deepEqual(errors, []);
});
