import assert from 'node:assert/strict';
import { seedRatings } from './rating-test-fixture.mjs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UserStore } from '../dist/auth-store.js';
import { AccountDeviceStore, qualifiesForAssociation } from '../dist/server/account-device-store.js';

const secret = 'account-device-tests';
const token = { tokenDigest: 'a'.repeat(64), scope: 'browser' };
const otherToken = { tokenDigest: 'b'.repeat(64), scope: 'browser' };
const environmentHash = 'c'.repeat(64);
const renderHash = 'd'.repeat(64);
const privateFeature = 'raw-feature-sentinel';
const canonical = new Map(
  ['Alice', 'Bob', 'Charlie', 'David', 'Eve'].map((name) => [name.toLowerCase(), name]),
);
const instant = Date.UTC(2026, 10, 29);
const accountState = (account) => {
  const username = canonical.get(account);
  return username ? { username, isolated: false } : null;
};

async function temporaryData(testContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'roka-account-device-'));
  testContext.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'account-devices.json') };
}

test('per-type evidence is counted once per session and groups are deterministic across input order and restart', async (testContext) => {
  const { dir, file } = await temporaryData(testContext);
  const open = async (directory = dir) => {
    const store = new AccountDeviceStore(directory, secret, accountState);
    await store.ensureReady();
    return store;
  };
  const observations = [
    ['Bob', 'bob-first', { ...token, environmentHash }, instant + 1],
    ['ALICE', 'alice-first', { ...token, environmentHash }, instant + 2],
    ['Alice', 'alice-second', token, instant + 5],
    ['Bob', 'bob-second', token, instant + 6],
    ['Bob', 'bob-third', { renderHash }, instant + 7],
    ['Charlie', 'charlie-first', { renderHash }, instant + 8],
  ];
  let store = await open();
  await Promise.all(observations.map((entry) => store.observe(...entry)));
  const initial = await readFile(file, 'utf8');
  store = await open();
  await store.observe(' alice ', 'alice-first', { ...token, environmentHash }, instant + 9);
  assert.equal(await readFile(file, 'utf8'), initial);
  const summary = store.listGroups(1).items[0];
  assert.equal(summary.accountCount, 3);
  assert.equal(summary.deviceCount, 1);
  assert.equal(summary.count, 8);
  assert.equal(summary.firstSeenAt, instant + 1);
  assert.equal(summary.lastSeenAt, instant + 8);
  assert.equal(summary.score, 75);
  assert.equal(summary.confidence, 'medium-high');
  const detail = store.getGroup('alice', 1, 1);
  assert.deepEqual(detail.edges.items[0], {
    accounts: ['Alice', 'Bob'],
    score: 100,
    confidence: 'high',
    firstSeenAt: instant + 2,
    lastSeenAt: instant + 6,
    count: 3,
    evidence: [
      {
        kind: 'browser',
        confidence: 'high',
        weight: 100,
        firstSeenAt: instant + 2,
        lastSeenAt: instant + 6,
        count: 2,
      },
      {
        kind: 'environment',
        confidence: 'medium',
        weight: 45,
        firstSeenAt: instant + 2,
        lastSeenAt: instant + 2,
        count: 1,
      },
    ],
  });
  assert.deepEqual(
    detail.edges.items.map(({ accounts, score }) => [accounts, score]),
    [
      [['Alice', 'Bob'], 100],
      [['Bob', 'Charlie'], 75],
    ],
  );
  const reversed = await open(path.join(dir, 'reversed'));
  for (const entry of observations.toReversed()) await reversed.observe(...entry);
  assert.deepEqual(reversed.getGroup('alice', 1, 1), detail);
});

test('only qualifying account pairs join groups, including an exact 60-point edge', async (testContext) => {
  assert.equal(qualifiesForAssociation(59), false);
  assert.equal(qualifiesForAssociation(60), true);
  const { dir, file } = await temporaryData(testContext);
  const isolated = new Set();
  const store = new AccountDeviceStore(dir, secret, (account) => ({
    username: canonical.get(account),
    isolated: isolated.has(account),
  }));
  await store.ensureReady();
  const observePair = async (left, right, observation, time) => {
    await store.observe(left, 'sid', observation, instant + time);
    await store.observe(right, 'sid', observation, instant + time);
  };
  const session = { ...token, scope: 'session' };
  await observePair('Alice', 'Bob', { environmentHash }, 1);
  await observePair('Alice', 'Bob', { environmentHash: 'e'.repeat(64) }, 2);
  await observePair('Charlie', 'David', session, 3);
  assert.equal(store.listGroups(1).total, 0);
  await observePair('Alice', 'Bob', session, 4);
  const exactEdge = store.getGroup('alice', 1, 1).edges.items[0];
  assert.equal(exactEdge.score, 60);
  assert.equal(exactEdge.confidence, 'medium');
  assert.deepEqual(
    exactEdge.evidence.map(({ kind, weight, count }) => [kind, weight, count]),
    [
      ['environment', 45, 2],
      ['session', 15, 1],
    ],
  );
  await observePair('Bob', 'Eve', otherToken, 5);
  assert.deepEqual(
    store.getGroup('alice', 1, 1).accounts.items.map(({ username }) => username),
    ['Alice', 'Bob', 'Eve'],
  );
  isolated.add('bob');
  assert.equal(store.listGroups(1).total, 0);
  assert.equal(store.getGroup('alice', 1, 1), null);
  await store.observe('Bob', 'new-sid', { ...otherToken, environmentHash }, instant + 6);
  assert.equal(store.listGroups(1).total, 0);
  assert.match(await readFile(file, 'utf8'), /"account":"bob"/);
});

test('legacy and malformed data reset atomically, later startups retain v2 and failed writes preserve it', async (testContext) => {
  const { dir, file } = await temporaryData(testContext);
  const store = new AccountDeviceStore(dir, secret, accountState);
  await store.ensureReady();
  const empty = { version: 2, devices: [] };
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), empty);
  assert.equal(store.listGroups(1).total, 0);
  const warnings = [];
  const warn = (message) => warnings.push(message);
  const legacy = {
    devices: [{ digest: token.tokenDigest, kind: 'browser', accounts: ['alice', 'bob'] }],
    edges: ['old'],
    groups: ['old'],
  };
  await writeFile(file, JSON.stringify(legacy));
  const legacyInode = (await stat(file)).ino;
  await store.ensureReady(warn);
  assert.notEqual((await stat(file)).ino, legacyInode);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), empty);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ['account-devices.json']);
  for (const broken of ['{invalid', JSON.stringify({ version: 2, devices: [null, token.tokenDigest] })]) {
    await writeFile(file, broken);
    await store.ensureReady(warn);
    assert.equal(store.listGroups(1).total, 0);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), empty);
  }
  assert.deepEqual(warnings, [
    'Reset obsolete account device observations',
    'Reset malformed account device store',
    'Reset malformed account device store',
  ]);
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
  assert.equal(store.listGroups(1).total, 0);
  await rm(file, { recursive: true });
  await rename(`${file}.backup`, file);
  await store.observe('Bob', 'bob-first', token, instant + 1);
  assert.equal(store.listGroups(1).items[0].accountCount, 2);
  assert.deepEqual(await readdir(dir), ['account-devices.json']);
  const finalInode = (await stat(file)).ino;
  await store.ensureReady(warn);
  assert.equal((await stat(file)).ino, finalInode);
  assert.equal(store.listGroups(1).total, 1);
  const future = JSON.stringify({ version: 3, devices: [] });
  await writeFile(file, future);
  await assert.rejects(store.ensureReady(warn), /Unsupported account device store version/);
  assert.equal(await readFile(file, 'utf8'), future);
});

test('list and detail paginate only qualifying groups and pairs', async (testContext) => {
  const { dir } = await temporaryData(testContext);
  const isolated = new Set();
  const store = new AccountDeviceStore(dir, secret, (username) => ({
    username,
    isolated: isolated.has(username),
  }));
  await store.ensureReady();
  for (let index = 0; index < 21; index += 1) {
    const id = index.toString().padStart(2, '0');
    const shared = { tokenDigest: id.repeat(32), scope: 'browser' };
    await store.observe(`pair${id}a`, 'first', shared, instant);
    await store.observe(`pair${id}b`, 'first', shared, instant);
  }
  await store.observe('singleton', 'first', { renderHash }, instant);
  assert.equal(store.listGroups(1).items.length, 20);
  assert.equal(store.listGroups(2).items.length, 1);
  assert.equal(store.listGroups(2).total, 21);
  assert.equal(store.getGroup('singleton', 1, 1), null);
  isolated.add('pair20b');
  assert.deepEqual(store.listGroups(2), { items: [], page: 2, pageSize: 20, total: 20 });
  assert.equal(store.getGroup('pair20a', 1, 1), null);
  const hub = { renderHash: 'f'.repeat(64) };
  for (let index = 0; index < 21; index += 1) {
    await store.observe(`hub${index.toString().padStart(2, '0')}`, 'first', hub, instant);
  }
  const detail = store.getGroup('hub00', 2, 2);
  assert.equal(detail.accounts.total, 21);
  assert.equal(detail.accounts.items.length, 1);
  assert.equal(detail.edges.total, 210);
  assert.equal(detail.edges.items.length, 20);
  assert.deepEqual(detail.edges.items[0].accounts, ['hub01', 'hub02']);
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
    const unauthenticated = await observe(token);
    assert.equal(unauthenticated.statusCode, 401);
    assert.equal(unauthenticated.headers['cache-control'], 'no-store');
    assert.equal((await get(adminUrl, admin)).json().total, 0);
    for (const payload of [
      { ...token, ip },
      { ...token, userAgent: privateFeature },
      { ...token, username: 'Bob' },
      { ...token, confidence: 'high' },
      { ...token, signalHash: environmentHash },
      { ...token, environmentHash: ip },
      { ...token, environmentHash: null },
      { ...token, renderHash: 'g'.repeat(64) },
      { ...token, renderHash: renderHash.slice(1) },
      { ...token, renderHash: renderHash.toUpperCase() },
      { ...token, tokenDigest: `${token.tokenDigest}\n` },
      { ...token, scope: 'other' },
      { scope: 'browser', environmentHash },
      {},
      [],
    ]) {
      const response = await observe(payload, alice);
      assert.equal(response.statusCode, 400, JSON.stringify(payload));
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(response.json(), { error: '设备观察数据无效。' });
    }
    const malformed = await app.inject({
      method: 'POST',
      url: observeUrl,
      payload: `{${privateFeature}`,
      headers: { cookie: alice, 'content-type': 'application/json' },
    });
    assert.equal(malformed.statusCode, 400);
    assert.deepEqual(malformed.json(), { error: '设备观察数据无效。' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 2, devices: [] });

    for (const cookie of [alice, alice]) {
      const response = await observe({ ...token, environmentHash, renderHash }, cookie);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { ok: true });
      assert.equal(response.headers['cache-control'], 'no-store');
    }
    assert.equal((await get(adminUrl, admin)).json().total, 0);
    assert.equal((await get(`${adminUrl}?page=2`, admin)).json().total, 0);
    assert.equal((await get(`${adminUrl}/alice`, admin)).statusCode, 404);
    assert.deepEqual((await observe({ renderHash }, bob)).json(), { ok: true });
    assert.deepEqual((await observe({ ...token, environmentHash }, bob)).json(), { ok: true });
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
          new RegExp(
            `${ip.replaceAll('.', '\\.')}|${token.tokenDigest}|${environmentHash}|${renderHash}|digest`,
            'i',
          ),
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
    assert.equal(detail.edges.items[0].score, 100);
    assert.deepEqual(
      detail.edges.items[0].evidence.map(({ kind }) => kind),
      ['browser', 'render', 'environment'],
    );
    assert.equal((await get(`${adminUrl}/missing`, admin)).statusCode, 404);

    for (const route of ['/admin', '/admin.html']) {
      assert.equal((await get(route)).headers.location, '/login');
      assert.equal((await get(route, alice)).headers.location, '/');
      assert.match((await get(route, admin)).body, /小号管理/);
    }
    assert.deepEqual(await Promise.all(publicUrls.map(async (url) => (await get(url)).json())), before);
    assert.doesNotMatch(
      await readFile(file, 'utf8'),
      new RegExp(
        `"ip"|203\\.0\\.113\\.71|"userAgent"|${privateFeature}|${token.tokenDigest}|${environmentHash}|${renderHash}`,
        'i',
      ),
    );
  } finally {
    await app.close();
  }
});
