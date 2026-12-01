import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  ciphertextOffset,
  deviceContentType,
  encryptDeviceBytes,
  encryptDeviceObservation,
  importDevicePublicKey,
  ivOffset,
  observeUrl,
  publicKeyUrl,
  wrappedKeyOffset,
} from './account-device-test-fixture.mjs';
import { seedRatings } from './rating-test-fixture.mjs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UserStore } from '../dist/auth-store.js';
import { loadAccountDeviceCrypto } from '../dist/server/account-device-crypto.js';
import { AccountDeviceStore, qualifiesForAssociation } from '../dist/server/account-device-store.js';

const secret = 'account-device-tests';
const token = { tokenDigest: 'a'.repeat(64), scope: 'browser' };
const otherToken = { tokenDigest: 'b'.repeat(64), scope: 'browser' };
const environmentHash = 'c'.repeat(64);
const renderHash = 'd'.repeat(64);
const privateFeature = 'raw-feature-sentinel';
const environment = {
  userAgent: `Mozilla/5.0 (X11; Linux x86_64) Chrome/145.0.0.0 ${privateFeature}`,
  platform: 'Linux x86_64',
  languages: ['zh-CN', 'en-US'],
  timeZone: 'Asia/Shanghai',
  browserFamily: 'chromium',
  browserVersionBucket: 145,
  os: 'linux',
  screen: {
    width: 1920,
    height: 1080,
    orientation: 'landscape-primary',
    colorDepth: 24,
    devicePixelRatio: 1.25,
  },
  hardware: { hardwareConcurrency: 8, deviceMemory: null, maxTouchPoints: 0 },
  capabilities: {
    webAssembly: true,
    offscreenCanvas: true,
    webgl2: true,
    mediaSource: true,
    videoDecoder: false,
    sharedWorker: true,
  },
};
const render = { vendor: 'Test Vendor', renderer: 'Test Renderer' };
const environmentObservation = { environmentHash, deviceInfo: { environment } };
const renderObservation = { renderHash, deviceInfo: { render } };
const features = { environmentHash, renderHash, deviceInfo: { environment, render } };
const session = { ...token, scope: 'session' };
const canonical = new Map(
  ['Alice', 'Bob', 'Charlie', 'David', 'Eve', 'Frank'].map((name) => [name.toLowerCase(), name]),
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
    ['Bob', 'bob-first', { ...token, ...environmentObservation }, instant + 1],
    ['ALICE', 'alice-first', { ...token, ...environmentObservation }, instant + 2],
    ['Alice', 'alice-second', token, instant + 5],
    ['Bob', 'bob-second', token, instant + 6],
    ['Bob', 'bob-third', renderObservation, instant + 7],
    ['Charlie', 'charlie-first', renderObservation, instant + 8],
  ];
  let store = await open();
  await Promise.all(observations.map((entry) => store.observe(...entry)));
  const initial = await readFile(file, 'utf8');
  store = await open();
  await store.observe(' alice ', 'alice-first', { ...token, ...environmentObservation }, instant + 2);
  assert.equal(await readFile(file, 'utf8'), initial);
  const summary = store.listGroups(1).items[0];
  assert.equal(summary.accountCount, 2);
  assert.equal(summary.deviceCount, 1);
  assert.equal(summary.count, 7);
  assert.equal(summary.firstSeenAt, instant + 1);
  assert.equal(summary.lastSeenAt, instant + 7);
  assert.equal(summary.score, 200);
  assert.equal(summary.confidence, 'high');
  const detail = store.getGroup('alice', 1, 1);
  assert.deepEqual(detail.edges.items[0], {
    accounts: ['Alice', 'Bob'],
    score: 200,
    confidence: 'high',
    firstSeenAt: instant + 2,
    lastSeenAt: instant + 6,
    count: 3,
    evidence: [
      {
        kind: 'browser',
        confidence: 'high',
        weight: 200,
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
    [[['Alice', 'Bob'], 200]],
  );
  const reversed = await open(path.join(dir, 'reversed'));
  for (const entry of observations.toReversed()) await reversed.observe(...entry);
  assert.deepEqual(reversed.getGroup('alice', 1, 1), detail);
});

test('ordinary groups require 100 points and score each evidence kind once', async (testContext) => {
  for (const score of [59, 60, 75, 99]) assert.equal(qualifiesForAssociation(score), false);
  assert.equal(qualifiesForAssociation(100), true);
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
  await observePair('Alice', 'Bob', environmentObservation, 1);
  await observePair(
    'Alice',
    'Bob',
    {
      environmentHash: 'e'.repeat(64),
      deviceInfo: { environment: { ...environment, timeZone: 'UTC' } },
    },
    2,
  );
  await observePair('Charlie', 'David', renderObservation, 3);
  assert.equal(store.listGroups(1).total, 0);
  await observePair('Alice', 'Bob', session, 4);
  assert.equal(store.listGroups(1).total, 0);
  await observePair('Alice', 'Bob', renderObservation, 5);
  const edge = store.getGroup('alice', 1, 1).edges.items[0];
  assert.equal(edge.score, 135);
  assert.equal(edge.confidence, 'medium-high');
  assert.deepEqual(
    edge.evidence.map(({ kind, weight, count }) => [kind, weight, count]),
    [
      ['render', 75, 1],
      ['environment', 45, 2],
      ['session', 15, 1],
    ],
  );
  await observePair('Bob', 'Eve', otherToken, 6);
  assert.deepEqual(
    store.getGroup('alice', 1, 1).edges.items[1].evidence.map(({ kind }) => kind),
    ['browser'],
  );
  assert.deepEqual(
    store.getGroup('alice', 1, 1).accounts.items.map(({ username }) => username),
    ['Alice', 'Bob', 'Eve'],
  );
  isolated.add('bob');
  assert.equal(store.listGroups(1).total, 0);
  assert.equal(store.getGroup('alice', 1, 1), null);
  await store.observe('Bob', 'new-sid', { ...otherToken, ...environmentObservation }, instant + 7);
  assert.equal(store.listGroups(1).total, 0);
  assert.match(await readFile(file, 'utf8'), /"account":\s*"bob"/);
});

test('six accounts linked by 135-point evidence disappear until the candidate has five eligible members', async (testContext) => {
  const { dir } = await temporaryData(testContext);
  const eligible = new Map(canonical);
  const isolated = new Set();
  const store = new AccountDeviceStore(dir, secret, (key) => {
    const username = eligible.get(key);
    return username ? { username, isolated: isolated.has(key) } : null;
  });
  await store.ensureReady();
  const weak = { ...features, ...session };
  const five = ['Alice', 'Bob', 'Charlie', 'David', 'Eve'];
  for (const username of five) await store.observe(username, 'first', weak, instant);

  const ordinary = store.getGroup('alice', 1, 1);
  assert.deepEqual(store.listAccountGroups(), [five]);
  assert.equal(ordinary.group.accountCount, 5);
  assert.equal(ordinary.group.count, 15);
  assert.equal(ordinary.group.deviceCount, 1);
  assert.equal(ordinary.group.score, 135);
  assert.equal(ordinary.edges.total, 10);
  assert.ok(ordinary.edges.items.every(({ score }) => score === 135));

  await store.observe('Frank', 'first', weak, instant + 1);
  assert.deepEqual(store.listAccountGroups(), []);
  assert.equal(store.listGroups(1).total, 0);
  assert.equal(store.getGroup('alice', 1, 1), null);

  eligible.delete('frank');
  assert.deepEqual(store.getGroup('alice', 1, 1), ordinary);
  eligible.set('frank', 'Frank');
  isolated.add('frank');
  await store.observe('Frank', 'after-password-change', weak, instant + 2);
  assert.deepEqual(store.listAccountGroups(), [five]);
  assert.deepEqual(store.getGroup('alice', 1, 1), ordinary);
});

test('a shared browser token confirms six accounts with a 200-point cap', async (testContext) => {
  const { dir } = await temporaryData(testContext);
  const store = new AccountDeviceStore(dir, secret, accountState);
  await store.ensureReady();
  for (const username of canonical.values()) await store.observe(username, 'first', token, instant);
  for (const username of ['Alice', 'Bob']) {
    await store.observe(username, 'second', { ...features, ...session }, instant + 1);
  }

  const detail = store.getGroup('alice', 1, 1);
  const evidence = [
    { kind: 'browser', confidence: 'high', weight: 200 },
    { kind: 'render', confidence: 'medium-high', weight: 75 },
    { kind: 'environment', confidence: 'medium', weight: 45 },
    { kind: 'session', confidence: 'low', weight: 15 },
  ];
  assert.deepEqual(detail.group, {
    id: 'alice',
    accountCount: 6,
    deviceCount: 2,
    confidence: 'high',
    score: 200,
    evidence,
    firstSeenAt: instant,
    lastSeenAt: instant + 1,
    count: 12,
  });
  assert.deepEqual(store.listGroups(1).items, [detail.group]);
  assert.deepEqual(store.listAccountGroups(), [[...canonical.values()]]);
  assert.equal(detail.edges.total, 15);
  for (const [index, edge] of detail.edges.items.entries()) {
    assert.equal(edge.score, 200);
    assert.equal(edge.confidence, 'high');
    assert.deepEqual(
      edge.evidence.map(({ kind, confidence, weight }) => ({ kind, confidence, weight })),
      index === 0 ? evidence : evidence.slice(0, 1),
    );
  }
});

test('mixed candidates retain only browser components, independent of observation order', async (testContext) => {
  const { dir } = await temporaryData(testContext);
  const browserPair = { ...token, tokenDigest: 'e'.repeat(64) };
  const observations = [
    ['Alice', token],
    ['Bob', token],
    ['Bob', otherToken],
    ['Charlie', otherToken],
    ['David', browserPair],
    ['Eve', browserPair],
    ['Alice', features],
    ['Charlie', features],
    ['David', { ...features, ...session }],
    ['Frank', { ...features, ...session }],
    ['Frank', { ...token, tokenDigest: 'f'.repeat(64) }],
  ].map(([username, observation], index) => [username, `session-${index}`, observation, instant + index]);
  const build = async (directory, entries) => {
    const store = new AccountDeviceStore(directory, secret, accountState);
    await store.ensureReady();
    for (const entry of entries) await store.observe(...entry);
    return store;
  };
  const store = await build(dir, observations);
  const reversed = await build(path.join(dir, 'reversed'), observations.toReversed());
  assert.deepEqual(store.listAccountGroups(), [
    ['Alice', 'Bob', 'Charlie'],
    ['David', 'Eve'],
  ]);
  assert.deepEqual(reversed.listAccountGroups(), store.listAccountGroups());

  const first = store.getGroup('alice', 1, 1);
  const second = store.getGroup('david', 1, 1);
  assert.deepEqual(store.listGroups(1), {
    items: [first.group, second.group],
    page: 1,
    pageSize: 20,
    total: 2,
  });
  assert.deepEqual(store.listGroups(2), { items: [], page: 2, pageSize: 20, total: 2 });
  assert.equal(store.getGroup('frank', 1, 1), null);
  assert.deepEqual(
    first.edges.items.map(({ accounts }) => accounts),
    [
      ['Alice', 'Bob'],
      ['Bob', 'Charlie'],
    ],
  );
  assert.deepEqual(
    second.edges.items.map(({ accounts }) => accounts),
    [['David', 'Eve']],
  );

  assert.equal(first.group.count, 8);
  assert.equal(second.group.count, 5);
  assert.equal(first.group.lastSeenAt, instant + 7);
  assert.equal(second.group.lastSeenAt, instant + 8);
  for (const { group, accounts, edges } of [first, second]) {
    assert.equal(group.accountCount, group.id === 'alice' ? 3 : 2);
    assert.equal(group.deviceCount, 2);
    assert.equal(group.score, 200);
    assert.equal(group.confidence, 'high');
    assert.deepEqual(group.evidence, [{ kind: 'browser', confidence: 'high', weight: 200 }]);
    assert.equal(accounts.total, group.accountCount);
    assert.equal(edges.total, group.accountCount - 1);
    const pageTwo = store.getGroup(group.id, 2, 2);
    assert.deepEqual(pageTwo.accounts, { items: [], page: 2, pageSize: 20, total: accounts.total });
    assert.deepEqual(pageTwo.edges, { items: [], page: 2, pageSize: 20, total: edges.total });
    assert.deepEqual(reversed.getGroup(group.id, 1, 1), store.getGroup(group.id, 1, 1));
    assert.deepEqual(reversed.getGroup(group.id, 2, 2), pageTwo);
  }
  for (const page of [1, 2]) assert.deepEqual(reversed.listGroups(page), store.listGroups(page));
});

test('historical v2 observations survive startup and distinct device details survive a restart', async (testContext) => {
  const { dir, file } = await temporaryData(testContext);
  const seen = { firstSeenAt: instant, lastSeenAt: instant, count: 1 };
  const hmac = (kind, value) =>
    createHmac('sha256', secret).update(`account-device:${kind}:${value}`).digest('hex');
  const historical = {
    digest: hmac('environment', environmentHash),
    kind: 'environment',
    ...seen,
    accounts: [{ account: 'alice', sessions: [[hmac('session-dedup', 'sid'), instant]], ...seen }],
  };
  const snapshot = JSON.stringify({ version: 2, devices: [historical] });
  await writeFile(file, snapshot, { mode: 0o600 });
  const store = new AccountDeviceStore(dir, secret, accountState);
  await store.ensureReady(assert.fail);
  assert.equal(await readFile(file, 'utf8'), snapshot);
  assert.deepEqual(store.listDeviceConfigurations('Alice'), []);
  await store.observe('Alice', 'sid', { ...token, ...features }, instant + 1);
  const updatedEnvironment = {
    ...environment,
    userAgent: environment.userAgent.replace('145.0.0.0', '145.1.0.0'),
  };
  await store.observe(
    'Alice',
    'sid',
    { environmentHash, deviceInfo: { environment: updatedEnvironment } },
    instant + 2,
  );
  const secondEnvironment = { ...environment, timeZone: 'UTC' };
  await store.observe(
    'Alice',
    'sid',
    { environmentHash: 'e'.repeat(64), deviceInfo: { environment: secondEnvironment } },
    instant + 3,
  );
  const saved = await readFile(file, 'utf8');
  const { version, devices } = JSON.parse(saved);
  assert.equal(version, 2);
  const historicAccount = devices.find(({ digest }) => digest === historical.digest).accounts[0];
  const { deviceInfo, ...historicEvidence } = historicAccount;
  assert.deepEqual(historicEvidence, historical.accounts[0]);
  assert.deepEqual(
    deviceInfo.map(({ details, lastSeenAt }) => [details, lastSeenAt]),
    [
      [environment, instant + 1],
      [updatedEnvironment, instant + 2],
    ],
  );
  const persistedRender = devices.find(({ kind }) => kind === 'render').accounts[0].deviceInfo[0];
  assert.deepEqual(persistedRender.details, render);
  assert.deepEqual(persistedRender.environmentIds, [deviceInfo[0].id]);
  assert.equal(devices.find(({ kind }) => kind === 'browser').accounts[0].deviceInfo, undefined);
  const restarted = new AccountDeviceStore(dir, secret, accountState);
  await restarted.ensureReady(assert.fail);
  assert.deepEqual(restarted.listDeviceConfigurations('alice'), [
    { lastSeenAt: instant + 3, environment: secondEnvironment, renders: [] },
    { lastSeenAt: instant + 2, environment: updatedEnvironment, renders: [] },
    { lastSeenAt: instant + 1, environment, renders: [render] },
  ]);
  await restarted.observe('Alice', 'sid', { ...token, ...features }, instant + 4);
  assert.deepEqual(restarted.listDeviceConfigurations('alice')[0], {
    lastSeenAt: instant + 4,
    environment,
    renders: [render],
  });
  const updated = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(updated.devices.find(({ digest }) => digest === historical.digest).accounts[0].count, 1);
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
  await store.observe('singleton', 'first', renderObservation, instant);
  assert.equal(store.listGroups(1).items.length, 20);
  assert.equal(store.listGroups(2).items.length, 1);
  assert.equal(store.listGroups(2).total, 21);
  assert.equal(store.getGroup('singleton', 1, 1), null);
  isolated.add('pair20b');
  assert.deepEqual(store.listGroups(2), { items: [], page: 2, pageSize: 20, total: 20 });
  assert.equal(store.getGroup('pair20a', 1, 1), null);
  const hub = { tokenDigest: 'f'.repeat(64), scope: 'browser' };
  for (let index = 0; index < 21; index += 1) {
    await store.observe(`hub${index.toString().padStart(2, '0')}`, 'first', hub, instant);
  }
  for (const username of ['hub00', 'pair19a', 'singleton']) {
    await store.observe(username, 'bridge', features, instant);
  }
  assert.equal(store.listGroups(1).items[0].id, 'hub00');
  assert.deepEqual(
    store.listGroups(2).items.map(({ id }) => id),
    ['pair19a'],
  );
  assert.equal(store.listGroups(2).total, 21);
  assert.equal(store.getGroup('pair19a', 1, 1).edges.total, 1);
  assert.equal(store.getGroup('singleton', 1, 1), null);
  const detail = store.getGroup('hub00', 2, 2);
  assert.equal(detail.accounts.total, 21);
  assert.equal(detail.accounts.items.length, 1);
  assert.equal(detail.edges.total, 210);
  assert.equal(detail.edges.items.length, 20);
  assert.deepEqual(detail.edges.items[0].accounts, ['hub01', 'hub02']);
});

test('key initialization creates a missing data directory and concurrent starts reuse a single private key', async (testContext) => {
  const { dir } = await temporaryData(testContext);
  const dataDir = path.join(dir, 'missing');
  const [first, second] = await Promise.all([
    loadAccountDeviceCrypto(dataDir),
    loadAccountDeviceCrypto(dataDir),
  ]);
  assert.equal(first.publicKey, second.publicKey);
  assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(dataDir), ['account-device-private.pem']);
  const key = await stat(path.join(dataDir, 'account-device-private.pem'));
  assert.equal(key.mode & 0o777, 0o600);
});

test('HTTP observation authenticates encrypted envelopes, preserves privacy, and reuses the key after restart', async (testContext) => {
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
  const require = createRequire(import.meta.url);
  const serverPath = require.resolve('../dist/server.js');
  const start = async () => {
    delete require.cache[serverPath];
    const { app, boot } = require(serverPath);
    await boot(false);
    return app;
  };
  let app = await start();
  const keyFile = path.join(dir, 'account-device-private.pem');
  const adminUrl = '/api/admin/account-associations';
  const ip = '203.0.113.71';
  const randomToken = 'abcdef01'.repeat(8);
  const canvasPixels = [24, 52, 16, 255, 30, 0, 42, 255];
  const withEnvironment = (value) => ({ environmentHash, deviceInfo: { environment: value } });
  const withRender = (value) => ({ renderHash, deviceInfo: { render: value } });
  const get = (url, cookie) => app.inject({ url, headers: cookie ? { cookie } : {} });
  const sendEnvelope = (payload, cookie, contentType = deviceContentType) =>
    app.inject({
      method: 'POST',
      url: observeUrl,
      payload,
      headers: { ...(cookie ? { cookie } : {}), 'x-real-ip': ip, 'content-type': contentType },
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
    const signedOutKey = await get(publicKeyUrl);
    assert.equal(signedOutKey.statusCode, 401);
    assert.equal(signedOutKey.headers['cache-control'], 'no-store');
    const keyResponse = await get(publicKeyUrl, alice);
    assert.equal(keyResponse.statusCode, 200);
    assert.equal(keyResponse.headers['cache-control'], 'no-store');
    const keyJson = keyResponse.json();
    assert.deepEqual(Object.keys(keyJson), ['publicKey']);
    const publicKey = importDevicePublicKey(keyJson.publicKey);
    assert.equal(publicKey.asymmetricKeyType, 'rsa');
    assert.equal(publicKey.asymmetricKeyDetails.modulusLength, 3072);
    const keyStats = await stat(keyFile);
    assert.equal(keyStats.mode & 0o777, 0o600);
    const observe = (payload, cookie) => sendEnvelope(encryptDeviceObservation(publicKey, payload), cookie);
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
      { ...token, environmentHash },
      { ...token, renderHash },
      { ...token, deviceInfo: {} },
      { ...environmentObservation, deviceInfo: { environment, render } },
      { ...renderObservation, deviceInfo: { render, ip } },
      { ...renderObservation, deviceInfo: { render: [], environment } },
      withEnvironment({ ...environment, ip }),
      withEnvironment({ ...environment, screen: { ...environment.screen, secret: true } }),
      withEnvironment({ ...environment, hardware: { ...environment.hardware, deviceMemory: -1 } }),
      withEnvironment({ ...environment, screen: { ...environment.screen, width: 1280.5 } }),
      withEnvironment({ ...environment, screen: { ...environment.screen, devicePixelRatio: '2' } }),
      withEnvironment({ ...environment, capabilities: { ...environment.capabilities, webgl2: 1 } }),
      withEnvironment({ ...environment, userAgent: 'x'.repeat(1025) }),
      withEnvironment({ ...environment, languages: ['en-US', 42] }),
      withEnvironment({ ...environment, languages: ['x'.repeat(65)] }),
      withEnvironment({ ...environment, languages: Array(65).fill('en-US') }),
      withEnvironment({ ...environment, timeZone: null }),
      withEnvironment({ ...environment, browserVersionBucket: 148 }),
      withRender({ ...render, renderer: 'x'.repeat(1025) }),
      withRender({ ...render, canvasPixels }),
      { ...token, randomToken },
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
    const oversized = await observe(
      withEnvironment({ ...environment, userAgent: 'x'.repeat(16 * 1024) }),
      alice,
    );
    assert.equal(oversized.statusCode, 413);
    assert.equal(oversized.headers['cache-control'], 'no-store');
    const valid = encryptDeviceObservation(publicKey, token);
    const flipByte = (offset) => {
      const payload = Buffer.from(valid);
      payload[offset] ^= 1;
      return payload;
    };
    const wrongPublicKey = generateKeyPairSync('rsa', { modulusLength: 3072 }).publicKey;
    const invalidEnvelopes = {
      empty: Buffer.alloc(0),
      magic: flipByte(0),
      version: flipByte(4),
      length: flipByte(6),
      shortHeader: valid.subarray(0, wrappedKeyOffset - 1),
      shortWrappedKey: valid.subarray(0, ivOffset - 1),
      shortIv: valid.subarray(0, ciphertextOffset - 1),
      missingCiphertext: valid.subarray(0, ciphertextOffset + 16),
      truncated: valid.subarray(0, -1),
      trailing: Buffer.concat([valid, Buffer.from([0])]),
      wrappedKey: flipByte(wrappedKeyOffset),
      iv: flipByte(ivOffset),
      ciphertext: flipByte(ciphertextOffset),
      tag: flipByte(valid.length - 1),
      wrongRsaKey: encryptDeviceObservation(wrongPublicKey, token),
      shortAesKey: encryptDeviceBytes(publicKey, Buffer.from(JSON.stringify(token)), randomBytes(16)),
      invalidJson: encryptDeviceBytes(publicKey, Buffer.from(`{${privateFeature}`)),
      trailingJson: encryptDeviceBytes(publicKey, Buffer.from(`${JSON.stringify(token)}{}`)),
      invalidUtf8: encryptDeviceBytes(publicKey, Buffer.from([0xc0, 0xaf])),
      unencrypted: Buffer.from(JSON.stringify(token)),
    };
    for (const [kind, payload] of Object.entries(invalidEnvelopes)) {
      const response = await sendEnvelope(payload, alice);
      assert.equal(response.statusCode, 400, kind);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(response.json(), { error: '设备观察数据无效。' });
    }
    for (const payload of [JSON.stringify(token), `{${privateFeature}`]) {
      const response = await sendEnvelope(payload, alice, 'application/json');
      assert.equal(response.statusCode, 415);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(response.json(), { error: '设备观察请求格式不受支持。' });
    }
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 2, devices: [] });

    for (const cookie of [alice, alice]) {
      const response = await observe({ ...token, ...features }, cookie);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { ok: true });
      assert.equal(response.headers['cache-control'], 'no-store');
    }
    assert.equal((await get(adminUrl, admin)).json().total, 0);
    assert.equal((await get(`${adminUrl}?page=2`, admin)).json().total, 0);
    assert.equal((await get(`${adminUrl}/alice`, admin)).statusCode, 404);
    assert.deepEqual((await observe(renderObservation, bob)).json(), { ok: true });
    assert.equal((await get(adminUrl, admin)).json().total, 0);
    const bobEnvironment = {
      ...environment,
      userAgent: environment.userAgent.replace(privateFeature, 'Bob browser'),
    };
    assert.deepEqual(
      (
        await observe(
          { ...token, ...environmentObservation, deviceInfo: { environment: bobEnvironment } },
          bob,
        )
      ).json(),
      { ok: true },
    );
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
            `${ip.replaceAll('.', '\\.')}|${token.tokenDigest}|${environmentHash}|${renderHash}|digest|deviceInfo|${privateFeature}|${render.renderer}`,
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
    assert.equal(detail.edges.items[0].score, 200);
    assert.deepEqual(
      detail.edges.items[0].evidence.map(({ kind }) => kind),
      ['browser', 'render', 'environment'],
    );
    assert.equal((await get(`${adminUrl}/missing`, admin)).statusCode, 404);
    const detailUrl = (username) => `/api/admin/users/${username}/device-observations`;
    for (const [cookie, status] of [
      [undefined, 401],
      [bob, 403],
      [admin, 200],
    ]) {
      const response = await get(detailUrl('ALICE') + '?username=Bob', cookie);
      assert.equal(response.statusCode, status);
      assert.equal(response.headers['cache-control'], 'no-store');
      if (status !== 200) continue;
      assert.deepEqual(response.json(), { items: [{ lastSeenAt: ratedAt, environment, renders: [render] }] });
      assert.doesNotMatch(
        response.body,
        /digest|environmentHash|renderHash|tokenDigest|canvasPixels|203\.0\.113\.71|Bob browser/i,
      );
    }
    assert.deepEqual((await get(detailUrl('bob'), admin)).json(), {
      items: [
        { lastSeenAt: ratedAt, environment: bobEnvironment, renders: [] },
        { lastSeenAt: ratedAt, environment: null, renders: [render] },
      ],
    });
    for (const username of ['DeviceAdmin', 'missing', '%2Fetc%2Fpasswd']) {
      const empty = await get(detailUrl(username), admin);
      assert.equal(empty.statusCode, 200);
      assert.deepEqual(empty.json(), { items: [] });
    }
    const users = await get('/api/admin/users', admin);
    assert.equal(users.statusCode, 200);
    assert.doesNotMatch(
      users.body,
      /deviceInfo|environmentHash|renderHash|tokenDigest|userAgent|Test Renderer/i,
    );

    for (const route of ['/admin', '/admin.html']) {
      assert.equal((await get(route)).headers.location, '/login');
      assert.equal((await get(route, alice)).headers.location, '/');
      assert.match((await get(route, admin)).body, /小号管理/);
    }
    const after = await Promise.all(publicUrls.map(async (url) => (await get(url)).json()));
    assert.deepEqual(after, before);
    assert.doesNotMatch(JSON.stringify(after), /deviceInfo|environmentHash|renderHash|tokenDigest|userAgent/);
    const saved = await readFile(file, 'utf8');
    const { devices } = JSON.parse(saved);
    for (const device of devices) {
      assert.equal(device.accounts.length, 2);
      for (const account of device.accounts) {
        assert.equal(account.count, 1);
        const expected = account.account === 'alice' ? environment : bobEnvironment;
        const details = account.deviceInfo?.map((entry) => entry.details);
        assert.deepEqual(
          details,
          device.kind === 'environment' ? [expected] : device.kind === 'render' ? [render] : undefined,
        );
      }
    }
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.doesNotMatch(
      saved,
      new RegExp(
        `"ip"|203\\.0\\.113\\.71|${randomToken}|canvasPixels|${token.tokenDigest}|${environmentHash}|${renderHash}`,
        'i',
      ),
    );

    const pendingEnvelope = encryptDeviceObservation(publicKey, otherToken);
    await app.close();
    app = await start();
    const restartedKey = await get(publicKeyUrl, alice);
    assert.equal(restartedKey.statusCode, 200);
    assert.deepEqual(restartedKey.json(), keyJson);
    assert.equal((await stat(keyFile)).ino, keyStats.ino);
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    assert.equal(await readFile(file, 'utf8'), saved);
    const pendingResponse = await sendEnvelope(pendingEnvelope, alice);
    assert.equal(pendingResponse.statusCode, 200);
    assert.deepEqual(pendingResponse.json(), { ok: true });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).devices.length, devices.length + 1);
  } finally {
    await app.close();
  }
});
