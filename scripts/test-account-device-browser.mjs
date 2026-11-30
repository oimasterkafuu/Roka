import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadAccountDeviceCrypto } from '../dist/server/account-device-crypto.js';
import {
  ciphertextOffset,
  ivOffset,
  observeUrl,
  publicKeyUrl,
  readBrowserDeviceEnvelope,
} from './account-device-test-fixture.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
const base = 'http://127.0.0.1:1';
const adminApi = '/api/admin/account-associations';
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
let dataDir;
let deviceCrypto;

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'roka-account-device-browser-'));
  deviceCrypto = await loadAccountDeviceCrypto(dataDir);
  browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
});
after(async () => {
  await browser?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function mockPage(testContext, handler, options = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', ...options });
  testContext.after(() => context.close());
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const response = handler(url, route.request());
      if (!response && url.pathname === publicKeyUrl) {
        return route.fulfill({
          json: { publicKey: deviceCrypto.publicKey },
          headers: { 'cache-control': 'no-store' },
        });
      }
      return route.fulfill(response ?? { json: { items: [], colors: {} } });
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

async function decodeObservation(response, page) {
  assert.equal(response.status(), 200);
  const body = readBrowserDeviceEnvelope(response.request(), await page.evaluate(() => navigator.userAgent));
  const observation = deviceCrypto.decrypt(body);
  assert.ok(observation);
  return { body, observation };
}

async function visitAndCapture(page) {
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === observeUrl);
  await page.goto(base);
  return decodeObservation(await response, page);
}

async function visitAndObserve(page) {
  return (await visitAndCapture(page)).observation;
}

test('the authenticated home page observes device details with the original digests', async (testContext) => {
  let username = '';
  const requests = [];
  const page = await mockPage(
    testContext,
    (url) => {
      if (url.pathname === '/api/auth/me') {
        requests.push('auth');
        return username ? { json: { username } } : { status: 401, json: {} };
      }
      if (url.pathname === publicKeyUrl) requests.push('key');
      if (url.pathname === observeUrl) {
        requests.push('observe');
        return { json: { ok: true } };
      }
    },
    {
      locale: 'en-US',
      timezoneId: 'Asia/Shanghai',
      screen: { width: 1600, height: 900 },
      deviceScaleFactor: 1.25,
    },
  );
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'languages', { value: ['en-US', 'zh-CN', 'ja'] });
    const draw = CanvasRenderingContext2D.prototype.fillText;
    const readPixels = CanvasRenderingContext2D.prototype.getImageData;
    window.featureDraws = 0;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      if (text === 'Roka 012345') {
        window.featureDraws += 1;
        this.featureCanvas = true;
      }
      return draw.call(this, text, ...args);
    };
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const pixels = readPixels.call(this, ...args);
      if (this.featureCanvas) window.featurePixelHash = window.crypto.subtle.digest('SHA-256', pixels.data);
      return pixels;
    };
  });
  await page.goto(base);
  await page.locator('#login-btn').waitFor();
  assert.deepEqual(requests, ['auth']);
  assert.equal(await page.evaluate(() => localStorage.getItem('roka-account-device')), null);

  username = 'Alice';
  const { observation: first, body: firstBody } = await visitAndCapture(page);
  const expectedRender = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    const info = debug && {
      vendor: gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
      renderer: gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
    };
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return info ?? null;
  });
  const supportsRender = !!expectedRender;
  if (process.env.ROKA_REQUIRE_WEBGL === '1') assert.equal(supportsRender, true);
  assert.deepEqual(requests.slice(0, 2), ['auth', 'auth']);
  assert.deepEqual(
    requests.filter((kind) => kind !== 'auth'),
    ['key', 'observe'],
  );
  const raw = await page.evaluate(() => localStorage.getItem('roka-account-device'));
  assert.match(raw, digest);
  assert.deepEqual(Object.keys(first).sort(), [
    'deviceInfo',
    'environmentHash',
    ...(supportsRender ? ['renderHash'] : []),
    'scope',
    'tokenDigest',
  ]);
  assert.equal(first.scope, 'browser');
  const expected = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    languages: ['en-US', 'zh-CN', 'ja'],
    timeZone: 'Asia/Shanghai',
    browserFamily: 'chromium',
    browserVersionBucket: Math.floor(Number(navigator.userAgent.match(/Chrome\/(\d+)/)[1]) / 5) * 5,
    os: /Linux/.test(navigator.userAgent) ? 'linux' : /Windows/.test(navigator.userAgent) ? 'windows' : 'mac',
    screen: {
      width: 1600,
      height: 900,
      orientation: screen.orientation.type,
      colorDepth: screen.colorDepth,
      devicePixelRatio: 1.25,
    },
    hardware: {
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      maxTouchPoints: navigator.maxTouchPoints,
    },
    capabilities: {
      webAssembly: 'WebAssembly' in window,
      offscreenCanvas: 'OffscreenCanvas' in window,
      webgl2: 'WebGL2RenderingContext' in window,
      mediaSource: 'MediaSource' in window,
      videoDecoder: 'VideoDecoder' in window,
      sharedWorker: 'SharedWorker' in window,
    },
  }));
  assert.deepEqual(first.deviceInfo, {
    environment: expected,
    ...(supportsRender ? { render: expectedRender } : {}),
  });
  const hash = (kind, value) =>
    createHash('sha256').update(`roka-account-device:${base}:${kind}:${value}`).digest('hex');
  const environmentInput = [
    [expected.browserFamily, expected.browserVersionBucket],
    expected.os,
    expected.platform,
    hash('languages', '["en-us","zh-cn","ja"]'),
    hash('timezone', expected.timeZone),
    Object.values(expected.screen),
    Object.values(expected.hardware),
    Object.values(expected.capabilities),
  ];
  assert.equal(first.environmentHash, hash('environment-v2', JSON.stringify(environmentInput)));
  assert.equal(first.tokenDigest, hash('browser', raw));
  if (supportsRender) {
    const canvasHash = await page.evaluate(async () =>
      Array.from(new Uint8Array(await window.featurePixelHash)),
    );
    const gpuHash = hash('webgl', JSON.stringify([expectedRender.vendor, expectedRender.renderer]));
    assert.equal(first.renderHash, hash('render-v2', gpuHash + Buffer.from(canvasHash).toString('hex')));
  }
  assert.equal(JSON.stringify(first).includes(raw), false);
  const repeat = page.waitForResponse((item) => new URL(item.url()).pathname === observeUrl);
  await page.evaluate(() => window.rokaObserveAccountDevice());
  const { observation: repeated, body: repeatedBody } = await decodeObservation(await repeat, page);
  assert.deepEqual(repeated, first);
  assert.notDeepEqual(repeatedBody, firstBody);
  assert.notDeepEqual(
    repeatedBody.subarray(ivOffset, ciphertextOffset),
    firstBody.subarray(ivOffset, ciphertextOffset),
  );
  assert.deepEqual(
    requests.filter((kind) => kind !== 'auth'),
    ['key', 'observe', 'observe'],
  );
  assert.equal(await page.evaluate(() => window.featureDraws), supportsRender ? 1 : 0);
  username = 'Bob';
  assert.deepEqual(await visitAndObserve(page), first);
  assert.equal(await page.getByText('小号管理', { exact: true }).count(), 0);
});

test('blocked persistent storage uses an ephemeral digest and unavailable SubtleCrypto skips observation', async (testContext) => {
  let noSubtleObservations = 0;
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

  const noSubtle = await mockPage(testContext, (url) => {
    if (url.pathname === observeUrl) noSubtleObservations += 1;
    return handler(url);
  });
  await noSubtle.addInitScript(() => Object.defineProperty(window.crypto, 'subtle', { value: undefined }));
  await noSubtle.goto(base);
  await noSubtle.evaluate(() => window.rokaObserveAccountDevice());
  assert.equal(noSubtleObservations, 0);
  assert.equal(await noSubtle.evaluate(() => localStorage.getItem('roka-account-device')), null);
});

test('blocked WebGL or canvas readback still reports token and environment details', async (testContext) => {
  const handler = (url) => {
    if (url.pathname === '/api/auth/me') return { json: { username: 'Alice' } };
    if (url.pathname === observeUrl) return { json: { ok: true } };
  };
  const noWebGL = await mockPage(testContext, handler);
  await noWebGL.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type.startsWith('webgl')) return null;
      return getContext.call(this, type, ...args);
    };
  });
  const noCanvas = await mockPage(testContext, handler);
  await noCanvas.addInitScript(() => {
    CanvasRenderingContext2D.prototype.getImageData = () => {
      throw new DOMException('Readback disabled', 'SecurityError');
    };
  });
  for (const page of [noWebGL, noCanvas]) {
    const payload = await visitAndObserve(page);
    assert.deepEqual(Object.keys(payload).sort(), ['deviceInfo', 'environmentHash', 'scope', 'tokenDigest']);
    assert.match(payload.environmentHash, digest);
    assert.match(payload.tokenDigest, digest);
    assert.deepEqual(Object.keys(payload.deviceInfo), ['environment']);
    assert.equal(payload.deviceInfo.environment.userAgent, await page.evaluate(() => navigator.userAgent));
  }
});

test('the admin tab renders group and account counts, paginates, and handles empty and error states', async (testContext) => {
  const now = Date.UTC(2026, 10, 29);
  const browserEvidence = { kind: 'browser', weight: 100, confidence: 'high' };
  const environment = { kind: 'environment', weight: 45, confidence: 'medium' };
  const render = { kind: 'render', weight: 75, confidence: 'medium-high' };
  const group = {
    id: 'alice',
    accountCount: 3,
    deviceCount: 2,
    confidence: 'high',
    score: 100,
    evidence: [browserEvidence, render, environment],
    firstSeenAt: now,
    lastSeenAt: now,
  };
  let detailFailed = false;
  let listFailed = false;
  const page = await mockPage(
    testContext,
    (url) => {
      if (url.pathname === '/api/auth/me') return { json: { username: 'Admin', isAdmin: true } };
      const pageNumber = Number(url.searchParams.get('page') ?? '1');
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
                { username: 'Bob', evidence: [browserEvidence, environment] },
              ]
            : [{ username: '<img src=x>', evidence: [browserEvidence] }];
        const edge = url.searchParams.has('edgePage')
          ? { accounts: ['Bob', 'Charlie'], score: 100, evidence: [browserEvidence], confidence: 'high' }
          : { accounts: ['Alice', 'Bob'], score: 100, evidence: [render, environment], confidence: 'high' };
        return { json: { group, accounts: { items, total: 3 }, edges: { items: [edge], total: 2 } } };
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
  await groupItem.getByText('3 个账号 · 2 个浏览器或会话令牌').waitFor();
  assert.match(
    await groupItem.locator('summary').textContent(),
    /组内最低边分 100.*置信度 高.*浏览器环境摘要（中，45 分）.*首次：.*最近：/s,
  );
  assert.equal(await groupItem.getByText('Alice').count(), 0);
  await groupItem.locator('summary').click();
  await groupItem.getByText('账号加载失败。').waitFor();
  await groupItem.getByText('关联边加载失败。').waitFor();
  await groupItem.getByRole('button', { name: '重试账号' }).click();
  await groupItem.getByRole('button', { name: '重试关联边' }).click();
  await groupItem.getByText('已显示 2 / 3 个账号').waitFor();
  assert.deepEqual(await groupItem.locator('ul').first().locator('li strong').allTextContents(), [
    'Alice',
    'Bob',
  ]);
  await groupItem.getByText('Alice ↔ Bob · 100 分 · 高').waitFor();
  await groupItem.getByRole('button', { name: '加载更多关联边' }).click();
  await groupItem.getByText('Bob ↔ Charlie · 100 分 · 高').waitFor();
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
  await groupItem.getByText('3 个账号 · 2 个浏览器或会话令牌').waitFor();
  assert.deepEqual(errors, []);
});
