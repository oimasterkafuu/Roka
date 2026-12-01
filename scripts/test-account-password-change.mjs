import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rmdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  deviceContentType,
  encryptDeviceObservation,
  importDevicePublicKey,
  observeUrl,
  publicKeyUrl,
  readBrowserDeviceEnvelope,
} from './account-device-test-fixture.mjs';

const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'roka-account-password-change-'));
const secret = 'account-password-change-test-secret';
process.env.ROKA_DATA_DIR = dataDir;
process.env.JWT_SECRET = secret;
process.env.NODE_ENV = 'test';
process.env.ROKA_STATIC_CDN = '0';
process.env.WEBHOOK_SECRET = 'account-password-change-webhook';

const { CaptchaService } = require('../dist/server/captcha-service.js');
CaptchaService.prototype.verifyAndConsume = () => ({ ok: true });
const { PasswordChangedDuringLoginError, UserStore } = require('../dist/auth-store.js');
const { decodeBinary } = require('../dist/binary-store.js');
const { loadAccountDeviceCrypto } = require('../dist/server/account-device-crypto.js');
const users = new UserStore(dataDir);
await users.ensureReady();
await users.register('password_user', 'OldPass1');
await users.register('other_user', 'OtherPass1');
await users.register('third_user', 'ThirdPass1');
await users.setAdmin('other_user', true);

const { app, boot } = require('../dist/server.js');
const { chromium } = require(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
let browser;

const login = async (context, username, password) => {
  const response = await context.request.post('/api/auth/login', {
    data: { username, password, captchaId: 'test', captchaCode: 'test' },
  });
  assert.equal(response.status(), 200, await response.text());
};

const status = async (context, method, url, data) => {
  const response = await context.request[method](url, data ? { data } : undefined);
  return { response, body: await response.text() };
};

const apiChange = async (context, data) => status(context, 'post', '/api/auth/change-password', data);

try {
  const concurrentDir = path.join(dataDir, 'concurrent');
  const concurrentStore = new UserStore(concurrentDir);
  await concurrentStore.ensureReady();
  const username = 'concurrent_user';
  await concurrentStore.register(username, 'OldPass1');
  const keptSid = await concurrentStore.createSession(username);
  const removedSid = await concurrentStore.createSession(username);
  const delayedLogin = concurrentStore.verifyPassword(username, 'OldPass1');
  assert.equal(delayedLogin?.username, username);
  const replacement = '新'.repeat(72);
  const passwordChange = concurrentStore.changePassword(
    username,
    'OldPass1',
    replacement,
    replacement,
    keptSid,
  );
  const queuedLogin = concurrentStore.verifyPassword(username, 'OldPass1');
  assert.equal(queuedLogin?.username, username);
  const pendingLogin = assert.rejects(queuedLogin.createSession(), PasswordChangedDuringLoginError);
  assert.deepEqual(await passwordChange, { revokedSessionIds: [removedSid] });
  await assert.rejects(
    delayedLogin.createSession(),
    PasswordChangedDuringLoginError,
    'verification completed before the password change cannot create a session after it',
  );
  await pendingLogin;
  const newVerification = concurrentStore.verifyPassword(username, replacement);
  assert.equal(newVerification?.username, username);
  const newSid = await newVerification.createSession();
  const restartedStore = new UserStore(concurrentDir);
  await restartedStore.ensureReady();
  assert.deepEqual(restartedStore.getAccountAssociationState(username), { username, isolated: true });
  assert.equal(restartedStore.verifyPassword(username, 'OldPass1'), null);
  assert.equal(restartedStore.verifyPassword(username, replacement)?.username, username);
  assert.equal(restartedStore.isSessionValid(username, keptSid), true);
  assert.equal(restartedStore.isSessionValid(username, removedSid), false);
  assert.equal(restartedStore.isSessionValid(username, newSid), true);
  console.log(
    'PASS old-password verification rejected both during and after password change; new login and kept session persist across restart',
  );

  await boot(false);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const contextA = await browserContext();
  const contextB = await browserContext();
  const guestContext = await browserContext();

  await login(contextA, 'password_user', 'OldPass1');
  await login(contextB, 'password_user', 'OldPass1');
  const associationAdmin = await browserContext();
  const thirdAccount = await browserContext();
  await login(associationAdmin, 'other_user', 'OtherPass1');
  await login(thirdAccount, 'third_user', 'ThirdPass1');
  const associationUrl = '/api/admin/account-associations';
  const homepage = await contextA.newPage();
  const visitHome = async (page) => {
    const [response] = await Promise.all([
      page.waitForResponse((item) => new URL(item.url()).pathname === observeUrl, {
        timeout: 10_000,
      }),
      page.goto(base, { waitUntil: 'domcontentloaded' }),
    ]);
    return response;
  };
  const observed = await visitHome(homepage);
  assert.equal(observed.status(), 200);
  const browserValues = await homepage.evaluate(() => ({
    rawToken: localStorage.getItem('roka-account-device'),
    userAgent: navigator.userAgent,
  }));
  const deviceCrypto = await loadAccountDeviceCrypto(dataDir);
  const firstEnvelope = readBrowserDeviceEnvelope(observed.request(), browserValues.userAgent);
  const shared = deviceCrypto.decrypt(firstEnvelope);
  await homepage.close();
  assert.equal(shared.scope, 'browser');
  assert.match(shared.tokenDigest, /^[a-f0-9]{64}$/);
  assert.match(shared.environmentHash, /^[a-f0-9]{64}$/);
  assert.match(browserValues.rawToken, /^[a-f0-9]{64}$/);
  assert.equal(shared.deviceInfo.environment.userAgent, browserValues.userAgent);
  const stored = await readFile(path.join(dataDir, 'account-devices.json'), 'utf8');
  assert.deepEqual(
    JSON.parse(stored).devices.find(({ kind }) => kind === 'environment').accounts[0].deviceInfo[0].details,
    shared.deviceInfo.environment,
  );
  assert.equal(stored.includes(browserValues.rawToken), false);
  const keyResponse = await associationAdmin.request.get(publicKeyUrl);
  assert.equal(keyResponse.status(), 200);
  const publicKey = importDevicePublicKey((await keyResponse.json()).publicKey);
  const observe = async (context, data = shared) => {
    const response = await context.request.post(observeUrl, {
      data: encryptDeviceObservation(publicKey, data),
      headers: { 'content-type': deviceContentType },
    });
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), { ok: true });
  };
  await observe(associationAdmin);
  await observe(thirdAccount);
  const assertAssociation = async (expected) => {
    const listing = await associationAdmin.request.get(associationUrl);
    const groups = (await listing.json()).items;
    assert.equal(groups.length, 1);
    const detail = await associationAdmin.request.get(`${associationUrl}/${groups[0].id}`);
    assert.equal(detail.status(), 200);
    const data = await detail.json();
    assert.deepEqual(
      data.accounts.items.map(({ username }) => username),
      expected,
    );
    assert.ok(
      data.edges.items.every(({ accounts }) => accounts.every((account) => expected.includes(account))),
    );
    assert.doesNotMatch(
      JSON.stringify(data),
      /digest|deviceInfo|userAgent|accountAssociationIsolatedAt|password-changed/,
    );
  };
  await assertAssociation(['other_user', 'password_user', 'third_user']);

  assert.equal(
    (
      await status(guestContext, 'post', '/api/auth/change-password', {
        currentPassword: 'OldPass1',
        newPassword: 'NewPass1',
        confirmPassword: 'NewPass1',
      })
    ).response.status(),
    401,
    'guest cannot change a password',
  );

  for (const [payload, message] of [
    [
      { currentPassword: 'wrong-current', newPassword: 'NewPass1', confirmPassword: 'NewPass1' },
      'current password rejection',
    ],
    [
      { currentPassword: 'OldPass1', newPassword: 'short', confirmPassword: 'short' },
      'short password rejection',
    ],
    [
      { currentPassword: 'OldPass1', newPassword: 'x'.repeat(73), confirmPassword: 'x'.repeat(73) },
      'long password rejection',
    ],
    [
      { currentPassword: 'OldPass1', newPassword: 123456, confirmPassword: 123456 },
      'invalid JSON type rejection',
    ],
    [
      { currentPassword: 'OldPass1', newPassword: 'NewPass1', confirmPassword: 'OtherPass1' },
      'confirmation mismatch rejection',
    ],
    [
      { currentPassword: 'OldPass1', newPassword: 'OldPass1', confirmPassword: 'OldPass1' },
      'same password rejection',
    ],
  ]) {
    const result = await apiChange(contextA, { ...payload, username: 'other_user' });
    assert.equal(result.response.status(), 400, message);
    assert.match(result.body, /error/);
    assert.equal((await contextA.request.get('/api/auth/me')).status(), 200, `${message}: current session`);
    assert.equal((await contextB.request.get('/api/auth/me')).status(), 200, `${message}: other session`);
  }

  const usersFile = path.join(dataDir, 'users.bin');
  const before = await decodeBinary(await readFile(usersFile));
  const beforeUser = before.users.find((user) => user.username === 'password_user');
  assert.ok(beforeUser);
  assert.equal(beforeUser.accountAssociationIsolatedAt, undefined);
  const oldSalt = beforeUser.passwordSalt;
  const oldHash = beforeUser.passwordHash;
  const beforeOther = before.users.find((user) => user.username === 'other_user');
  assert.ok(beforeOther);

  for (const [body, contentType, expectedStatus] of [
    ['{broken-json', 'application/json', 400],
    [JSON.stringify({ currentPassword: 'x'.repeat(2048) }), 'application/json', 413],
    ['text', 'text/plain', 415],
  ]) {
    const response = await contextA.request.post('/api/auth/change-password', {
      data: body,
      headers: { 'content-type': contentType },
    });
    assert.equal(response.status(), expectedStatus);
    assert.equal(response.headers()['cache-control'], 'no-store');
    assert.doesNotMatch(await response.text(), /broken-json/);
  }

  const backupFixture = `${usersFile}.test-original`;
  await rename(usersFile, backupFixture);
  await mkdir(usersFile);
  try {
    const failure = await apiChange(contextA, {
      currentPassword: 'OldPass1',
      newPassword: 'RejectedPass1',
      confirmPassword: 'RejectedPass1',
    });
    assert.equal(failure.response.status(), 500);
    assert.deepEqual(JSON.parse(failure.body), { error: '密码修改失败，请稍后重试。' });
    for (const context of [contextA, contextB]) {
      assert.equal((await context.request.get('/api/auth/me')).status(), 200);
    }
    await assertAssociation(['other_user', 'password_user', 'third_user']);
  } finally {
    await rmdir(usersFile);
    await rename(backupFixture, usersFile);
  }

  const revokedPage = await contextB.newPage();
  await revokedPage.goto(`${base}/u/password_user`);
  await revokedPage.waitForFunction(() => profileSocket.connected);
  const revokedReload = revokedPage.waitForEvent('framenavigated');

  const bodyUsernameChange = await apiChange(contextA, {
    username: 'other_user',
    currentPassword: 'OldPass1',
    newPassword: 'ApiPass1',
    confirmPassword: 'ApiPass1',
  });
  assert.equal(bodyUsernameChange.response.status(), 200, bodyUsernameChange.body);
  await revokedReload;
  await assertAssociation(['other_user', 'third_user']);
  const reopenedHome = await contextA.newPage();
  const repeated = await visitHome(reopenedHome);
  assert.equal(repeated.status(), 200);
  const repeatedEnvelope = readBrowserDeviceEnvelope(repeated.request(), browserValues.userAgent);
  assert.notDeepEqual(repeatedEnvelope, firstEnvelope);
  assert.deepEqual(deviceCrypto.decrypt(repeatedEnvelope), shared);
  await assertAssociation(['other_user', 'third_user']);
  await reopenedHome.close();
  await revokedPage.locator('#login-btn').waitFor({ state: 'visible' });
  assert.equal(await revokedPage.locator('#password-change-card').isVisible(), false);
  assert.equal(await contextA.request.get('/api/auth/me').then((response) => response.status()), 200);
  assert.equal(await contextB.request.get('/api/auth/me').then((response) => response.status()), 401);

  const ownPage = await contextA.newPage();
  await ownPage.goto(`${base}/u/password_user`);
  await ownPage.waitForFunction(
    () => getComputedStyle(document.querySelector('#password-change-card')).display !== 'none',
  );
  assert.equal(await ownPage.locator('#password-change-card').isVisible(), true);
  assert.equal(await ownPage.locator('#current-password').getAttribute('type'), 'password');
  assert.equal(await ownPage.locator('#current-password').getAttribute('autocomplete'), 'current-password');
  assert.equal(await ownPage.locator('#new-password').getAttribute('autocomplete'), 'new-password');
  assert.equal(await ownPage.locator('#confirm-password').getAttribute('autocomplete'), 'new-password');
  await ownPage.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await ownPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await ownPage.setViewportSize({ width: 390, height: 844 });
  assert.equal(await ownPage.locator('#password-change-card').isVisible(), true);
  assert.equal(await ownPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  await ownPage.locator('#current-password').fill('ApiPass1');
  await ownPage.locator('#new-password').fill('short');
  await ownPage.locator('#confirm-password').fill('short');
  await ownPage.locator('#password-change-btn').click();
  assert.equal(
    await ownPage.locator('#password-change-status').textContent(),
    '密码长度必须在 6 到 72 位之间。',
  );
  assert.equal(await contextB.request.get('/api/auth/me').then((response) => response.status()), 401);

  await ownPage.locator('#new-password').fill('NewPass1');
  await ownPage.locator('#confirm-password').fill('Mismatch1');
  await ownPage.locator('#password-change-btn').click();
  assert.equal(await ownPage.locator('#password-change-status').textContent(), '两次输入的新密码不一致。');

  let changeRequests = 0;
  let releaseRequest;
  const requestGate = new Promise((resolve) => {
    releaseRequest = resolve;
  });
  await ownPage.locator('#confirm-password').fill('NewPass1');
  const changeRoute = '**/api/auth/change-password';
  await ownPage.route(changeRoute, (route) => route.abort(), { times: 1 });
  await ownPage.locator('#password-change-btn').click();
  await ownPage.waitForFunction(
    () => document.querySelector('#password-change-status').textContent === '网络请求失败，请稍后重试。',
  );
  assert.equal(await ownPage.locator('#password-change-btn').isEnabled(), true);
  await ownPage.route(changeRoute, async (route) => {
    changeRequests += 1;
    await requestGate;
    await route.continue();
  });
  try {
    await ownPage.locator('#password-change-btn').click();
    assert.equal(await ownPage.locator('#password-change-btn').isDisabled(), true);
    await ownPage.locator('#password-change-form').dispatchEvent('submit', { cancelable: true });
  } finally {
    releaseRequest();
  }
  await ownPage.waitForFunction(
    () => document.querySelector('#password-change-status').textContent === '密码修改成功。',
  );
  assert.equal(changeRequests, 1, 'duplicate submission is suppressed');
  assert.equal(await ownPage.locator('#current-password').inputValue(), '');
  assert.equal(await ownPage.locator('#new-password').inputValue(), '');
  assert.equal(await ownPage.locator('#confirm-password').inputValue(), '');

  assert.equal(await ownPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const otherPage = await contextA.newPage();
  await otherPage.goto(`${base}/u/other_user`);
  await otherPage.waitForFunction(() => document.querySelector('#profile-main').style.display !== 'none');
  assert.equal(await otherPage.locator('#password-change-card').isVisible(), false);
  assert.equal(
    await otherPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );

  const guestPage = await guestContext.newPage();
  await guestPage.goto(`${base}/u/password_user`);
  await guestPage.waitForFunction(() => document.querySelector('#profile-main').style.display !== 'none');
  assert.equal(await guestPage.locator('#password-change-card').isVisible(), false);

  assert.equal(await contextA.request.get('/api/auth/me').then((response) => response.status()), 200);
  assert.equal(await contextB.request.get('/api/auth/me').then((response) => response.status()), 401);
  await ownPage.close();
  await otherPage.close();

  const newLogin = await browserContext();
  await login(newLogin, 'password_user', 'NewPass1');
  const oldLogin = await browserContext();
  assert.equal(
    (
      await oldLogin.request.post('/api/auth/login', {
        data: { username: 'password_user', password: 'OldPass1', captchaId: 'test', captchaCode: 'test' },
      })
    ).status(),
    401,
    'old password is invalid after change',
  );
  const otherLogin = await browserContext();
  await login(otherLogin, 'other_user', 'OtherPass1');
  assert.equal(
    (
      await oldLogin.request.post('/api/auth/change-password', {
        data: {
          username: 'other_user',
          currentPassword: 'NewPass1',
          newPassword: 'OtherPass2',
          confirmPassword: 'OtherPass2',
        },
      })
    ).status(),
    401,
    'body username cannot bypass authentication',
  );

  const after = await decodeBinary(await readFile(usersFile));
  const afterUser = after.users.find((user) => user.username === 'password_user');
  const otherUser = after.users.find((user) => user.username === 'other_user');
  assert.ok(afterUser && otherUser);
  assert.notEqual(afterUser.passwordSalt, oldSalt, 'password salt changes');
  assert.notEqual(afterUser.passwordHash, oldHash, 'password hash changes');
  assert.ok(Number.isSafeInteger(afterUser.accountAssociationIsolatedAt));
  assert.equal(afterUser.accountAssociationIsolationReason, 'password-changed');
  assert.equal(otherUser.accountAssociationIsolatedAt, undefined);
  const serializedUsers = JSON.stringify(after.users);
  for (const password of ['OldPass1', 'ApiPass1', 'NewPass1', 'OtherPass1', 'OtherPass2', 'RejectedPass1']) {
    assert.equal(serializedUsers.includes(password), false, `plaintext ${password} is absent`);
  }
  assert.equal(otherUser.passwordSalt, beforeOther.passwordSalt);
  assert.equal(otherUser.passwordHash, beforeOther.passwordHash);

  await Promise.all([
    revokedPage.close(),
    guestPage.close(),
    newLogin.close(),
    oldLogin.close(),
    otherLogin.close(),
  ]);
  await contextA.close();
  await contextB.close();
  await guestContext.close();
  await associationAdmin.close();
  await thirdAccount.close();
  console.log(
    'PASS password-change HTTP, atomic write failure, current session retention, and Socket revocation',
  );
  console.log(
    'PASS Chromium owner/other/guest, validation, network failure, duplicate submit, and 1440/390 layout',
  );
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}

async function browserContext() {
  if (!browser) {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    });
  }
  return browser.newContext({
    baseURL: `http://127.0.0.1:${app.server.address().port}`,
    serviceWorkers: 'block',
  });
}
