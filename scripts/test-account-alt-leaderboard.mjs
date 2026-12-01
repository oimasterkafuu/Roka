import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LEADERBOARD_INACTIVITY_MS, UserStore } from '../dist/auth-store.js';
import { AccountDeviceStore } from '../dist/server/account-device-store.js';
import {
  deviceContentType,
  encryptDeviceObservation,
  importDevicePublicKey,
  observeUrl,
  publicKeyUrl,
} from './account-device-test-fixture.mjs';
import { seedRatings } from './rating-test-fixture.mjs';

const password = 'test-password-1';
const secret = 'alt-leaderboard-test-secret';
const token = { scope: 'browser', tokenDigest: 'a'.repeat(64) };
const names = (entries) => entries.map(({ username }) => username);

async function makeStore(context, ratings) {
  const dir = await mkdtemp(path.join(tmpdir(), 'roka-alt-leaderboard-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  let groupReads = 0;
  const users = new UserStore(dir, () => {
    groupReads += 1;
    return devices.listAccountGroups();
  });
  const devices = new AccountDeviceStore(dir, secret, (account) => users.getAccountAssociationState(account));
  await users.ensureReady();
  await devices.ensureReady();
  for (const username of Object.keys(ratings)) await users.register(username, password);
  const now = Date.now();
  await seedRatings(users, ratings, now);
  return { dir, users, devices, now, readCount: () => groupReads };
}

function assertUnranked(users, username) {
  assert.equal(users.getRatingRank(username), null);
  const profile = users.getPublicProfile(username);
  assert.equal(profile.ratingRawRank, null);
  assert.equal(profile.ratingDisplayRank, '-');
}

test('live group membership filters the full Rating ranking before top ten and never filters Points', async (context) => {
  const ordinary = Array.from({ length: 11 }, (_, index) => `Player${String(index).padStart(2, '0')}`);
  const { users, devices, readCount } = await makeStore(context, {
    High: 2600,
    Middle: 2500,
    Low: 2400,
    ...Object.fromEntries(ordinary.map((username, index) => [username, 2300 - index])),
  });
  const observe = (username) => devices.observe(username, `session-${username}`, token);
  await users.applyPointsUpdates([{ username: 'Low', points: 100 }]);
  const pointsBefore = users.listPointsRank();

  await observe(' hIGH ');
  assert.deepEqual(names(users.listTopRated(10)), ['High', 'Middle', 'Low', ...ordinary.slice(0, 7)]);
  await observe('low');
  assertUnranked(users, 'Low');
  assert.equal(users.getRatingRank('Middle').rawRank, 2);
  await observe('MIDDLE');

  const readsBefore = readCount();
  assert.deepEqual(names(users.listTopRated(10)), ['High', ...ordinary.slice(0, 9)]);
  assert.equal(readCount(), readsBefore + 1);
  assertUnranked(users, 'middle');
  assertUnranked(users, 'low');
  assert.deepEqual(names(users.listTopRated(100)), ['High', ...ordinary]);
  for (const [index, username] of ordinary.entries()) {
    assert.equal(users.getPublicProfile(username).ratingRawRank, index + 2);
  }
  assert.deepEqual(users.listPointsRank(), pointsBefore);

  users.usersByKey.delete('high');
  assert.equal(users.getRatingRank('Middle').rawRank, 1);
  assertUnranked(users, 'Low');
  users.usersByKey.delete('middle');
  assert.equal(users.getRatingRank('Low').rawRank, 1);
});

test('a browser-confirmed group of six has one Rating representative', async (context) => {
  const ratings = { Alpha: 2100, Bravo: 2200, Charlie: 2600, Delta: 2400, Echo: 2500, Foxtrot: 2300 };
  const { users, devices } = await makeStore(context, { ...ratings, Solo: 2450 });
  for (const username of Object.keys(ratings)) await devices.observe(username, username, token);

  assert.deepEqual(names(users.listTopRated(10)), ['Charlie', 'Solo']);
  for (const username of Object.keys(ratings).filter((member) => member !== 'Charlie')) {
    assertUnranked(users, username);
  }
  assert.equal(users.getRatingRank('Solo').rawRank, 2);
});

test('Rating ranks final browser components and recomputes after password isolation', async (context) => {
  const ratings = { Alpha: 2500, Bravo: 2400, Charlie: 2300, Delta: 2600, Echo: 2200, Foxtrot: 2000 };
  const { users, devices } = await makeStore(context, ratings);
  const weak = {
    scope: 'session',
    tokenDigest: 'b'.repeat(64),
    environmentHash: 'c'.repeat(64),
    renderHash: 'd'.repeat(64),
  };
  for (const username of Object.keys(ratings)) await devices.observe(username, username, weak);
  for (const username of ['Alpha', 'Bravo']) await devices.observe(username, username, token);
  for (const username of ['Charlie', 'Delta']) {
    await devices.observe(username, username, { ...token, tokenDigest: 'e'.repeat(64) });
  }

  assert.deepEqual(names(users.listTopRated(10)), ['Delta', 'Alpha', 'Echo', 'Foxtrot']);
  assertUnranked(users, 'Bravo');
  assertUnranked(users, 'Charlie');
  assert.equal(users.getRatingRank('Echo').rawRank, 3);

  const sid = await users.createSession('Foxtrot');
  const nextPassword = 'test-password-2';
  assert.deepEqual(await users.changePassword('Foxtrot', password, nextPassword, nextPassword, sid), {
    revokedSessionIds: [],
  });
  assert.deepEqual(names(users.listTopRated(10)), ['Delta', 'Foxtrot']);
  assertUnranked(users, 'Alpha');
  assertUnranked(users, 'Echo');
  assert.equal(users.getRatingRank('Foxtrot').rawRank, 2);
});

test('display Rating and both tie breakers select one representative before eligibility checks', async (context) => {
  const { users, devices, now } = await makeStore(context, { Alpha: 2500, Bravo: 2500, Charlie: 2500 });
  const alpha = users.usersByKey.get('alpha');
  const bravo = users.usersByKey.get('bravo');
  const charlie = users.usersByKey.get('charlie');
  Object.assign(alpha, { createdAt: now - 1, rating: 3250, ratingGames: 1 });
  Object.assign(bravo, { createdAt: now - 2 });
  Object.assign(charlie, { createdAt: now - 2 });
  for (const username of ['Charlie', 'Alpha', 'Bravo']) {
    await devices.observe(username, username, token);
  }
  assert.deepEqual(names(users.listTopRated(10)), ['Bravo']);
  bravo.lastGameAt = now - LEADERBOARD_INACTIVITY_MS;
  assert.deepEqual(users.listTopRated(10), []);
  bravo.lastGameAt = now;
  bravo.bannedUntil = now + LEADERBOARD_INACTIVITY_MS;
  assert.deepEqual(users.listTopRated(10), []);
  bravo.bannedUntil = undefined;
  bravo.rating = 4001;
  bravo.ratingGames = 0;
  assert.deepEqual(users.listTopRated(10), []);
  assertUnranked(users, 'Alpha');
  assertUnranked(users, 'Bravo');
  assertUnranked(users, 'Charlie');

  bravo.rating = 3999;
  assert.deepEqual(names(users.listTopRated(10)), ['Charlie']);
  alpha.createdAt = now - 3;
  assert.deepEqual(names(users.listTopRated(10)), ['Alpha']);
});

test('a hidden account gains Rating in rated games and appears only after overtaking the representative', async (context) => {
  const { users, devices, now } = await makeStore(context, { Main: 1900, Alternate: 1500, Opponent: 1700 });
  for (const username of ['Main', 'Alternate']) await devices.observe(username, username, token);
  assertUnranked(users, 'Alternate');
  const result = [
    { uid: 'Alternate', team: 1, rank: 1 },
    { uid: 'Opponent', team: 2, rank: 2 },
  ];
  const start = users.getDisplayRating('Alternate', now);
  assert.equal(await users.applyRatedGame('alt-win-1', result, 'normal', now + 1), undefined);
  const after = users.getDisplayRating('Alternate', now + 1);
  assert.equal(after.ratingGames, start.ratingGames + 1);
  assert.ok(after.rating > start.rating);
  assert.ok(users.getPublicProfile('Alternate').ratingHistory.at(-1).r > start.rating);
  assertUnranked(users, 'Alternate');

  const main = users.usersByKey.get('main');
  main.rating = after.rating + 1;
  assert.ok(users.getRatingRank('Main'));
  assertUnranked(users, 'Alternate');
  assert.equal(await users.applyRatedGame('alt-win-2', result, 'normal', now + 2), undefined);
  assert.ok(users.getRatingRank('Alternate'));
  assert.ok(users.getRatingRank('Opponent'));
  assertUnranked(users, 'Main');
});

test('public HTTP leaderboard and profiles update after observe and successful password change', async (context) => {
  const { dir, now } = await makeStore(context, { Main: 2500, Alt: 2400, Shadow: 2300, Solo: 2200 });
  context.mock.method(Date, 'now', () => now);
  Object.assign(process.env, {
    ROKA_DATA_DIR: dir,
    JWT_SECRET: secret,
    WEBHOOK_SECRET: secret,
    NODE_ENV: 'test',
    ROKA_STATIC_CDN: '0',
  });
  const { CaptchaService } = await import('../dist/server/captcha-service.js');
  context.mock.method(CaptchaService.prototype, 'verifyAndConsume', () => ({ ok: true }));
  const { app, boot } = await import('../dist/server.js');
  await boot(false);
  try {
    const post = (url, payload, cookie) =>
      app.inject({ method: 'POST', url, payload, headers: cookie ? { cookie } : {} });
    const login = async (username) => {
      const response = await post('/api/auth/login', { username, password });
      assert.equal(response.statusCode, 200);
      return [response.headers['set-cookie']]
        .flat()
        .find((header) => header.startsWith('auth_token='))
        .split(';')[0];
    };
    const board = async () => {
      const response = await app.inject('/api/leaderboard');
      assert.equal(response.statusCode, 200);
      return names(response.json().items);
    };
    const profile = async (username) => {
      const response = await app.inject(`/api/profile/${username}`);
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    const main = await login('MAIN');
    const alt = await login('alt');
    const shadow = await login('shadow');
    const key = await app.inject({ url: publicKeyUrl, headers: { cookie: main } });
    assert.equal(key.statusCode, 200);
    const publicKey = importDevicePublicKey(key.json().publicKey);
    const observe = async (cookie) => {
      const response = await app.inject({
        method: 'POST',
        url: observeUrl,
        payload: encryptDeviceObservation(publicKey, token),
        headers: { cookie, 'content-type': deviceContentType },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { ok: true });
    };
    await observe(main);
    assert.deepEqual(await board(), ['Main', 'Alt', 'Shadow', 'Solo']);
    const original = await profile('aLT');
    assert.equal(original.ratingRawRank, 2);
    await observe(shadow);
    await observe(alt);
    assert.deepEqual(await board(), ['Main', 'Solo']);
    assert.deepEqual(await profile('Alt'), { ...original, ratingRawRank: null, ratingDisplayRank: '-' });
    assert.equal((await profile('Solo')).ratingRawRank, 2);

    const newPassword = 'test-password-2';
    const change = (currentPassword) =>
      post('/api/auth/change-password', { currentPassword, newPassword, confirmPassword: newPassword }, main);
    assert.equal((await change('incorrect-password')).statusCode, 400);
    assert.deepEqual(await board(), ['Main', 'Solo']);
    assert.deepEqual((await change(password)).json(), { ok: true });
    assert.deepEqual(await board(), ['Main', 'Alt', 'Solo']);
    assert.deepEqual(await profile('Alt'), original);
    assert.equal((await profile('Shadow')).ratingRawRank, null);
    assert.equal((await profile('Solo')).ratingRawRank, 3);
    await observe(main);
    assert.deepEqual(await board(), ['Main', 'Alt', 'Solo']);
  } finally {
    await app.close();
  }
});
