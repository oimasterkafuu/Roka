import assert from 'node:assert/strict';
import { seedRatings } from './rating-test-fixture.mjs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UserStore } from '../dist/auth-store.js';
import { AccountDeviceStore } from '../dist/server/account-device-store.js';

const secret = 'account-device-tests';
const token = { tokenDigest: 'a'.repeat(64), scope: 'browser' };
const otherToken = { tokenDigest: 'b'.repeat(64), scope: 'browser' };
const signalHash = 'c'.repeat(64);
const canonical = new Map(
  ['Alice', 'Bob', 'Charlie', 'David', 'Eve'].map((name) => [name.toLowerCase(), name]),
);
const instant = Date.UTC(2026, 10, 29);

async function temporaryData(testContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'roka-account-device-'));
  testContext.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'account-devices.json') };
}

test('high-confidence edges form deterministic groups and authentication-session retries are idempotent', async (testContext) => {
  const { dir, file } = await temporaryData(testContext);
  const open = async () => {
    const store = new AccountDeviceStore(dir, secret, (account) => canonical.get(account));
    await store.ensureReady();
    return store;
  };
  let store = await open();
  await Promise.all([
    store.observe('Bob', 'bob-first', { ...token, signalHash }, instant + 1),
    store.observe('ALICE', 'alice-first', { ...token, signalHash }, instant + 2),
    store.observe(' alice ', 'alice-first', { ...token, signalHash }, instant + 3),
  ]);
  const initial = await readFile(file, 'utf8');
  store = await open();
  await store.observe('Alice', 'alice-first', { ...token, signalHash }, instant + 4);
  assert.equal(await readFile(file, 'utf8'), initial);
  const summary = store.listGroups(1).items[0];
  assert.equal(summary.accountCount, 2);
  assert.equal(summary.deviceCount, 1);
  assert.equal(summary.count, 4);
  assert.equal(summary.firstSeenAt, instant + 1);
  assert.equal(summary.lastSeenAt, instant + 2);
  assert.deepEqual(store.getGroup('alice', 1, 1).edges.items, [
    {
      accounts: ['Alice', 'Bob'],
      evidence: 'random-browser-token',
      confidence: 'high',
      firstSeenAt: instant + 2,
      lastSeenAt: instant + 2,
    },
  ]);

  await store.observe('Charlie', 'charlie-first', { ...otherToken, signalHash }, instant + 5);
  await store.observe('David', 'david-first', { signalHash }, instant + 6);
  const session = { ...token, scope: 'session' };
  await store.observe('David', 'david-first', session, instant + 7);
  await store.observe('Eve', 'eve-first', session, instant + 8);
  assert.deepEqual(
    store.listGroups(1).items.map(({ id }) => id),
    ['alice', 'charlie', 'david', 'eve'],
  );
  const david = store.getGroup('david', 1, 1);
  assert.equal(david.group.confidence, 'low');
  assert.equal(david.edges.total, 0);
  assert.deepEqual(
    david.group.evidence.map(({ kind, confidence }) => [kind, confidence]),
    [
      ['session', 'low'],
      ['signal', 'low'],
    ],
  );

  await store.observe('Bob', 'bob-second', otherToken, instant + 9);
  assert.deepEqual(
    store.getGroup('alice', 1, 1).accounts.items.map(({ username }) => username),
    ['Alice', 'Bob', 'Charlie'],
  );
  const snapshot = JSON.parse(await readFile(file, 'utf8'));
  const bridge = snapshot.devices.find(
    (device) => device.kind === 'browser' && device.accounts.some(({ account }) => account === 'charlie'),
  );
  bridge.accounts = bridge.accounts.filter(({ account }) => account !== 'bob');
  await writeFile(file, JSON.stringify(snapshot));
  assert.deepEqual(
    (await open()).listGroups(1).items.map(({ id }) => id),
    ['alice', 'charlie', 'david', 'eve'],
  );
});

test('missing and malformed data recover and atomic writes preserve the committed state', async (testContext) => {
  const { dir, file } = await temporaryData(testContext);
  const store = new AccountDeviceStore(dir, secret, (account) => canonical.get(account));
  await store.ensureReady();
  assert.equal(store.listGroups(1).total, 0);
  for (const broken of ['{invalid', JSON.stringify({ devices: [null] })]) {
    await writeFile(file, broken);
    await store.ensureReady();
    assert.equal(store.listGroups(1).total, 0);
  }
  const originalInode = (await stat(file)).ino;
  await store.observe('Alice', 'session-text', token, instant);
  assert.notEqual((await stat(file)).ino, originalInode);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ['account-devices.json']);
  const contents = await readFile(file, 'utf8');
  assert.equal(contents.includes(token.tokenDigest), false);
  assert.equal(contents.includes('session-text'), false);

  await rename(file, `${file}.backup`);
  await mkdir(file);
  await assert.rejects(store.observe('Bob', 'bob-first', token, instant + 1));
  assert.equal(await readFile(`${file}.backup`, 'utf8'), contents);
  assert.equal(store.listGroups(1).items[0].accountCount, 1);
  await rm(file, { recursive: true });
  await rename(`${file}.backup`, file);
  await store.observe('Bob', 'bob-first', token, instant + 1);
  assert.equal(store.listGroups(1).items[0].accountCount, 2);
  assert.deepEqual(await readdir(dir), ['account-devices.json']);
});

test('HTTP observation is authenticated and private admin summaries and details leave public DTOs unchanged', async (testContext) => {
  const { dir, file } = await temporaryData(testContext);
  const accounts = new UserStore(dir);
  await accounts.ensureReady();
  for (const username of ['BootstrapAdmin', 'Alice', 'Bob', 'DeviceAdmin']) {
    await accounts.register(username, 'password1');
  }
  await accounts.setAdmin('DeviceAdmin', true);
  const ratedAt = Date.now();
  await seedRatings(accounts, { Alice: 605 }, ratedAt);
  testContext.mock.method(Date, 'now', () => ratedAt);

  Object.assign(process.env, {
    ROKA_DATA_DIR: dir,
    JWT_SECRET: secret,
    WEBHOOK_SECRET: secret,
    NODE_ENV: 'test',
    ROKA_STATIC_CDN: '0',
  });
  const { CaptchaService } = await import('../dist/server/captcha-service.js');
  testContext.mock.method(CaptchaService.prototype, 'verifyAndConsume', () => ({ ok: true }));
  const { app, boot } = await import('../dist/server.js');
  await boot(false);
  const observeUrl = '/api/account-device/observe';
  const adminUrl = '/api/admin/account-associations';
  const ip = '203.0.113.71';
  const get = (url, cookie) => app.inject({ url, headers: cookie ? { cookie } : {} });
  const observe = (payload, cookie) =>
    app.inject({
      method: 'POST',
      url: observeUrl,
      payload,
      headers: { ...(cookie ? { cookie } : {}), 'x-real-ip': ip },
    });
  const login = async (username) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password: 'password1' },
    });
    assert.equal(response.statusCode, 200);
    const headers = [response.headers['set-cookie']].flat();
    return headers.find((header) => header.startsWith('auth_token=')).split(';')[0];
  };

  try {
    const alice = await login('alice');
    const bob = await login('Bob');
    const admin = await login('DeviceAdmin');
    const publicUrls = ['/api/profile/Alice', '/api/leaderboard'];
    const before = await Promise.all(publicUrls.map(async (url) => (await get(url)).json()));
    assert.equal(before[1].items[0].username, 'Alice');
    assert.equal((await observe(token)).statusCode, 401);
    assert.equal((await get(adminUrl, admin)).json().total, 0);
    for (const payload of [
      { ...token, ip },
      { ...token, userAgent: 'raw' },
      { ...token, username: 'Bob' },
      { ...token, confidence: 'high' },
      { ...token, signalHash: ip },
      { ...token, tokenDigest: `${token.tokenDigest}\n` },
      { ...token, scope: 'other' },
      { scope: 'browser', signalHash },
      {},
      [],
    ])
      assert.equal((await observe(payload, alice)).statusCode, 400, JSON.stringify(payload));
    await assert.rejects(readFile(file), { code: 'ENOENT' });

    for (const cookie of [alice, alice, bob]) {
      const response = await observe({ ...token, signalHash }, cookie);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { ok: true });
    }
    for (const route of [adminUrl, `${adminUrl}/alice`]) {
      for (const [cookie, expected] of [
        [undefined, 401],
        [alice, 403],
        [admin, 200],
      ]) {
        const response = await get(route, cookie);
        assert.equal(response.statusCode, expected);
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.doesNotMatch(
          response.body,
          new RegExp(`${ip.replaceAll('.', '\\.')}|${token.tokenDigest}|${signalHash}|digest`, 'i'),
        );
      }
    }
    const summary = (await get(adminUrl, admin)).json();
    assert.deepEqual(
      [summary.total, summary.pageSize, summary.items[0].accountCount, summary.items[0].deviceCount],
      [1, 20, 2, 1],
    );
    assert.deepEqual((await get(`${adminUrl}?page=2`, admin)).json().items, []);
    const detail = (await get(`${adminUrl}/alice`, admin)).json();
    assert.deepEqual(
      detail.accounts.items.map(({ username }) => username),
      ['Alice', 'Bob'],
    );
    assert.deepEqual(detail.edges.items[0].accounts, ['Alice', 'Bob']);
    assert.equal((await get(`${adminUrl}/missing`, admin)).statusCode, 404);

    for (const route of ['/admin', '/admin.html']) {
      assert.equal((await get(route)).headers.location, '/login');
      assert.equal((await get(route, alice)).headers.location, '/');
      assert.match((await get(route, admin)).body, /小号管理/);
    }
    assert.deepEqual(await Promise.all(publicUrls.map(async (url) => (await get(url)).json())), before);
    assert.doesNotMatch(await readFile(file, 'utf8'), /"ip"|203\.0\.113\.71|"userAgent"/i);
  } finally {
    await app.close();
  }
});
