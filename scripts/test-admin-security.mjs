import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { inspectUsername, normalizeUsernameForPolicy } = require('../dist/server/username-policy.js');
const { normalizeIpToken } = require('../dist/server/client-ip.js');
const { UserStore } = require('../dist/auth-store.js');
const { decodeBinary, encodeBinary } = require('../dist/binary-store.js');
const {
  SecurityAuditStore,
  SECURITY_AUDIT_MAX_ENTRIES,
  SECURITY_AUDIT_MAX_BYTES,
  REGISTRATION_DENIAL_MS,
} = require('../dist/server/security-audit.js');
const { RegistrationSecurity } = require('../dist/server/registration-security.js');

const dirs = [];
async function tempDir(label) {
  const dir = await mkdtemp(path.join(tmpdir(), `roka-admin-security-${label}-`));
  dirs.push(dir);
  return dir;
}

async function testPolicy() {
  for (const username of [
    'fuckcheng',
    'FuCkChenG',
    'f_u_c_k_cheng',
    'fuck123',
    'sh1thead',
    'shxt_plus',
    'S_h_X_t',
    'nibaba',
    'p0rnuser',
    'd1ck',
    'BigDick',
    'dickcheng',
    'wtfpig',
    'fish_Damn',
    'sb',
    'sb998244353',
    'SB666',
    'nigesb',
    'n1ge_s8',
    'ysb',
    'foo_s_b_bar',
    '114514',
    '114514tt3378',
    'longzai114514',
    '114_514',
    '1919810',
    '54088',
    '54188',
    '5418854188',
    'I54188O',
    '08845',
    'woshigay',
    'woshigay1',
    'gay',
    'gayag',
    'lesbian',
    'homosexual',
    'lgbt',
    'lgbtq',
    'l_g_b_t_q',
    'queer',
    'bisexual',
    'b1sexual',
    'pansexual',
    'pan_sexual',
    'tongxinglian',
    'tong_xing_lian',
    'gouzaizhong',
    'huang_pian',
    'c_0_c_k',
    'k-k-k',
    'neo_n4zi',
    'WhitePower',
    'Dickens_d1ck',
    'grapeshit',
  ]) {
    assert.equal(inspectUsername(username).violated, true, username);
  }
  for (const username of [
    'grass',
    'assistant',
    'classy',
    'analysis',
    'normal_user',
    'sheet_plus',
    'shex_plus',
    'alibaba',
    'scunthorpe',
    'grape',
    'grapes',
    'Dickens',
    'Dickens123',
    'cocktail',
    'Chiang_Kaishek',
    'Kim_Jong_un',
    'CCF_kao_kkksc03',
    'kkksc03',
    'newsboy',
    'atlasbeta',
    'ysbeta',
    'A15899Z',
    'user_5_8',
    '114',
    '514',
    '21145140',
    'x541881y',
  ]) {
    assert.equal(inspectUsername(username).violated, false, username);
  }
  assert.equal(normalizeUsernameForPolicy('Fu7k'), 'futk');
  assert.deepEqual(inspectUsername('Ｄ_１ＣＫ'), { violated: true, normalized: 'dick' });
  assert.equal(normalizeIpToken('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(normalizeIpToken('::FFFF:C000:0201'), '192.0.2.1');
  assert.equal(normalizeIpToken('[2001:0DB8:0:0:0:0:0:1]:443'), '2001:db8::1');
  assert.equal(normalizeIpToken('not-an-ip'), null);
  console.log('PASS username policy and IPv4/IPv6 normalization');
}

async function testIpStorage() {
  const dir = await tempDir('ip');
  const store = new UserStore(dir);
  await store.ensureReady();
  await store.register('ip_user', 'password1', undefined, '::ffff:192.0.2.1');
  let entry = store.listUsersForAdmin()[0];
  assert.equal(entry.registeredIp, '192.0.2.1');
  assert.equal(entry.lastIp, '192.0.2.1');
  assert.equal(entry.ipHistory.length, 1);
  await store.rotateSession('ip_user', '2001:0DB8:0:0:0:0:0:1');
  entry = store.listUsersForAdmin()[0];
  assert.equal(entry.lastIp, '2001:db8::1');
  assert.equal(entry.ipHistory.length, 2);
  const now = Date.now();
  assert.equal(await store.recordActivityIp('ip_user', '2001:db8::1', now), false);
  assert.equal(await store.recordActivityIp('ip_user', '2001:db8::1', now + 300_000), true);
  assert.equal(await store.recordActivityIp('ip_user', '198.51.100.254', now + 300_001), true);
  assert.equal(
    await store.recordActivityIp('ip_user', '2001:db8::1', now + 300_002),
    false,
    'per-user+IP throttle survives switching to another IP and back',
  );
  for (let index = 0; index < 25; index += 1) {
    await store.recordActivityIp('ip_user', `198.51.100.${index + 1}`, now + 300_003 + index);
  }
  entry = store.listUsersForAdmin()[0];
  assert.equal(entry.ipHistory.length, 20);
  assert.equal(
    entry.ipHistory.some((item) => item.ip === '198.51.100.1'),
    false,
  );
  assert.equal(
    entry.ipHistory.some((item) => item.ip === '198.51.100.25'),
    true,
  );
  assert.equal(JSON.stringify(store.getPublicProfile('ip_user')).includes('192.0.2.1'), false);
  assert.equal(JSON.stringify(store.getPublicProfile('ip_user')).includes('registeredIp'), false);
  const restarted = new UserStore(dir);
  await restarted.ensureReady();
  assert.equal(restarted.listUsersForAdmin()[0].ipHistory.length, 20);
  assert.equal(restarted.listUsersForAdmin()[0].lastIp, '198.51.100.25');

  const missingIpDir = await tempDir('missing-ip');
  const snapshot = await decodeBinary(await readFile(path.join(dir, 'users.bin')));
  const [account] = snapshot.users;
  for (const field of ['registeredIp', 'lastIp', 'lastIpAt', 'ipHistory']) delete account[field];
  await writeFile(path.join(missingIpDir, 'users.bin'), await encodeBinary(snapshot));
  const missingIpStore = new UserStore(missingIpDir);
  await missingIpStore.ensureReady();
  const missingIpEntry = missingIpStore.listUsersForAdmin()[0];
  assert.equal(missingIpEntry.registeredIp, null);
  assert.equal(missingIpEntry.lastIp, null);
  assert.deepEqual(missingIpEntry.ipHistory, []);
  console.log('PASS IP registration/login/activity, 20-entry LRU, missing fields and restart');
}

async function registerProtected(security, username, ip) {
  const review = await security.review(username, ip);
  assert.equal(review.allowed, true);
  await security.userStore.register(username, 'password1', undefined, ip);
  await security.afterRegistration(username, ip, review.relatedBannedUsernames);
}

async function testRegistrationReview() {
  const dir = await tempDir('policy');
  const store = new UserStore(dir);
  const audit = new SecurityAuditStore(dir);
  await store.ensureReady();
  await audit.ensureReady();
  let now = Date.now();
  const registration = new RegistrationSecurity(store, audit, () => now);

  await registerProtected(registration, 'fuckcheng', '203.0.113.10');
  assert.equal(store.getBanStatus('fuckcheng').banned, false);
  assert.equal(audit.list({ type: 'username_manual_review' })[0].ip, '203.0.113.10');
  for (let index = 1; index <= 30; index += 1) {
    const username = `batch_${index}`;
    await registerProtected(registration, username, '203.0.113.11');
    assert.equal(store.getBanStatus(username).banned, false);
  }
  now = Date.now();
  const limited = await registration.review('batch_31', '203.0.113.11');
  assert.equal(limited.allowed, false);
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfter, REGISTRATION_DENIAL_MS / 1000);
  assert.equal(store.getPublicProfile('batch_31'), null);
  const restartedAudit = new SecurityAuditStore(dir);
  await restartedAudit.ensureReady();
  const restartedRegistration = new RegistrationSecurity(store, restartedAudit, () => now + 1000);
  assert.equal((await restartedRegistration.review('batch_32', '203.0.113.11')).allowed, false);
  assert.ok(restartedAudit.count('registration_rate_limited') >= 2, 'every rejected attempt is audited');
  now += REGISTRATION_DENIAL_MS + 2000;
  assert.equal((await registration.review('batch_31', '203.0.113.11')).allowed, true);

  await registerProtected(registration, 'banned_peer', '203.0.113.12');
  await store.banUser('banned_peer', -1, '管理员手动封禁');
  const evasionReview = await registration.review('new_peer', '203.0.113.12');
  assert.deepEqual(evasionReview.relatedBannedUsernames, ['banned_peer']);
  await registerProtected(registration, 'new_peer', '203.0.113.12');
  const evasion = audit.list({ type: 'possible_ban_evasion' })[0];
  assert.equal(evasion.username, 'new_peer');
  assert.deepEqual(evasion.relatedUsernames, ['banned_peer']);
  assert.equal(store.getBanStatus('new_peer').banned, false);

  const sid = await store.rotateSession('fuckcheng');
  assert.equal(store.isSessionValid('fuckcheng', sid), true);
  assert.equal(store.getBanStatus('fuckcheng').banned, false);
  for (const module of ['username-policy', 'registration-security']) {
    const source = await readFile(new URL(`../src/server/${module}.ts`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:setInterval|setTimeout)\b/, `${module} does not schedule scans`);
  }
  console.log('PASS registration review-only, session preservation, limits and ban-evasion review');
}

async function testAuditBounds() {
  const dir = await tempDir('bounds');
  const audit = new SecurityAuditStore(dir);
  await audit.ensureReady();
  await Promise.all(
    Array.from({ length: SECURITY_AUDIT_MAX_ENTRIES + 50 }, (_, index) =>
      audit.record({
        type: 'username_rejected',
        action: 'reject_registration',
        reason: '界'.repeat(300),
        username: `user${index}`,
        ip: '203.0.113.30',
      }),
    ),
  );
  assert.equal(audit.list({}, 100).length, 100);
  const snapshot = JSON.parse(await readFile(path.join(dir, 'security-audit.json'), 'utf8'));
  assert.ok(snapshot.entries.length <= SECURITY_AUDIT_MAX_ENTRIES);
  assert.ok((await stat(path.join(dir, 'security-audit.json'))).size <= SECURITY_AUDIT_MAX_BYTES);
  assert.equal((await stat(path.join(dir, 'security-audit.json'))).mode & 0o777, 0o600);
  console.log('PASS security audit 0600, atomic persistence, 2000 entries and 2 MiB bounds');
}

async function testHttpApi() {
  const dir = await tempDir('http');
  const secret = 'admin-security-http-secret';
  const setup = new UserStore(dir);
  await setup.ensureReady();
  await setup.register('security_admin', 'password1', undefined, '198.51.100.1');
  await setup.register('fucklegacy', 'password1', undefined, '198.51.100.2');
  const legacySid = await setup.rotateSession('fucklegacy');
  const adminCookie = `auth_token=${jwt.sign({ sub: 'security_admin', sid: await setup.rotateSession('security_admin') }, secret)}`;
  const legacyCookie = `auth_token=${jwt.sign({ sub: 'fucklegacy', sid: legacySid }, secret)}`;
  const { CaptchaService } = require('../dist/server/captcha-service.js');
  const consumedCaptchas = new Set();
  CaptchaService.prototype.verifyAndConsume = (id) => {
    if (consumedCaptchas.has(id)) return { ok: false, error: '验证码已使用。' };
    consumedCaptchas.add(id);
    return { ok: true };
  };
  process.env.ROKA_DATA_DIR = dir;
  process.env.JWT_SECRET = secret;
  process.env.WEBHOOK_SECRET = secret;
  process.env.NODE_ENV = 'test';
  process.env.ROKA_STATIC_CDN = '0';
  const { app, boot } = require('../dist/server.js');
  try {
    await boot(false);
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const request = async (method, url, { cookie, ip, body } = {}) => {
      const response = await fetch(baseUrl + url, {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(ip ? { 'x-real-ip': ip } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
      });
      const text = await response.text();
      return {
        statusCode: response.status,
        headers: response.headers,
        body: text,
        json: () => JSON.parse(text),
      };
    };
    let captchaCount = 0;
    const authenticate = async (action, username, ip) => {
      const captchaId = `test-${++captchaCount}`;
      const body = { username, password: 'password1', captchaId, captchaCode: 'test' };
      if (action === 'register' && inspectUsername(username).violated) {
        const preflight = await request('POST', '/api/auth/register', {
          ip,
          body: { ...body, confirmed: 'true' },
        });
        assert.equal(preflight.statusCode, 409);
        assert.equal(preflight.json().code, 'warning_required');
        assert.equal(consumedCaptchas.has(captchaId), false);
        body.confirmed = true;
      }
      const response = await request('POST', `/api/auth/${action}`, {
        ip,
        body,
      });
      assert.equal(response.statusCode, 200, `${action} ${username}: ${response.body}`);
      assert.deepEqual(response.json(), { username });
      const authCookie = response.headers.getSetCookie().find((cookie) => cookie.startsWith('auth_token='));
      assert.ok(authCookie, `${action} ${username} sets a session cookie`);
      return authCookie.split(';')[0];
    };
    const assertSession = async (username, cookie) => {
      const response = await request('GET', '/api/auth/me', { cookie });
      assert.equal(response.statusCode, 200, `${username}: ${response.body}`);
      assert.equal(response.json().username, username);
    };
    const eventPath = '/api/admin/security/events?type=username_manual_review';
    const getUsernameReviews = async () => {
      const response = await request('GET', eventPath, { cookie: adminCookie });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json().items;
    };

    for (const [cookie, status] of [
      [undefined, 401],
      [legacyCookie, 403],
    ]) {
      for (const route of ['/api/admin/security/dashboard', eventPath]) {
        const response = await request('GET', route, { cookie });
        assert.equal(response.statusCode, status, route);
        assert.equal(response.headers.get('cache-control'), 'no-store', route);
      }
    }
    await assertSession('fucklegacy', legacyCookie);
    assert.deepEqual(await getUsernameReviews(), [], 'startup and reads do not review existing accounts');
    await authenticate('register', 'normal_http', '198.51.100.3');
    assert.deepEqual(await getUsernameReviews(), [], 'normal registration does not create a review');
    const flaggedUsernames = [
      'FUCKnew',
      'GayNew',
      'd1ckNew',
      '114514New',
      'SB666',
      'ysb',
      'shxt_plus',
      'nibaba',
    ];
    for (const username of flaggedUsernames) {
      const cookie = await authenticate('register', username, '198.51.100.4');
      await assertSession(username, cookie);
    }
    const registrationReviews = await getUsernameReviews();
    assert.deepEqual(
      registrationReviews.map(({ username }) => username).sort(),
      [...flaggedUsernames].sort(),
      'each flagged registration creates exactly one review',
    );
    for (const { action } of registrationReviews) assert.equal(action, 'flag_for_review');

    const normalCookie = await authenticate('login', 'normal_http', '2001:0DB8::2');
    const activity = await request('GET', '/api/auth/me', { cookie: normalCookie, ip: '198.51.100.5' });
    assert.equal(activity.statusCode, 200);
    const users = await request('GET', '/api/admin/users', { cookie: adminCookie });
    assert.equal(users.statusCode, 200);
    assert.equal(users.headers.get('cache-control'), 'no-store');
    const adminUsers = users.json().items;
    const normal = adminUsers.find((user) => user.username === 'normal_http');
    assert.equal(normal.registeredIp, '198.51.100.3');
    assert.equal(normal.lastIp, '198.51.100.5');
    assert.ok(normal.ipHistory.some((item) => item.ip === '2001:db8::2'));
    const publicProfile = await request('GET', '/api/profile/normal_http');
    assert.equal(publicProfile.statusCode, 200);
    assert.equal(JSON.stringify(publicProfile.json()).includes('198.51.100.3'), false);
    assert.equal(JSON.stringify(publicProfile.json()).includes('ipHistory'), false);
    const loginSessions = new Map();
    for (const username of flaggedUsernames) {
      const adminUser = adminUsers.find((user) => user.username === username);
      assert.ok(adminUser, `${username} account exists`);
      assert.equal(adminUser.bannedUntil, null, `${username} is not banned`);
      const profile = await request('GET', `/api/profile/${username}`);
      assert.equal(profile.statusCode, 200, profile.body);
      assert.equal(profile.json().username, username);
      assert.doesNotMatch(
        profile.body,
        /"(?:violated|normalized|terms|matchedTerms|securityEvents|action|reason|bannedUntil|username_manual_review|flag_for_review)"/,
      );
      loginSessions.set(username, await authenticate('login', username, '198.51.100.6'));
    }
    const publishBody = { text: '傻逼 <script>alert(1)</script>' };
    const warning = await request('POST', '/api/feeds', { cookie: normalCookie, body: publishBody });
    assert.equal(warning.statusCode, 409);
    assert.equal(warning.json().code, 'warning_required');
    assert.deepEqual((await request('GET', '/api/feeds')).json().items, []);
    const published = await request('POST', '/api/feeds', {
      cookie: normalCookie,
      body: { ...publishBody, confirmed: true },
    });
    assert.equal(published.statusCode, 200, published.body);
    const postId = published.json().post.id;
    const contentEvents = await request('GET', '/api/admin/security/events?type=content_manual_review', {
      cookie: adminCookie,
    });
    assert.equal(contentEvents.headers.get('cache-control'), 'no-store');
    assert.ok(contentEvents.json().items.some((e) => e.content.postId === postId));
    assert.equal(contentEvents.json().items.length, 1);
    const editBody = { id: postId, text: '草泥马' };
    const commentBody = { id: postId, text: 'nmsl' };
    for (const [suffix, body] of [
      ['edit', editBody],
      ['comment', commentBody],
    ]) {
      const rejected = await request('POST', '/api/feeds/' + suffix, { cookie: normalCookie, body });
      assert.equal(rejected.statusCode, 409);
      assert.equal(rejected.json().code, 'warning_required');
    }
    const unmodified = (await request('GET', '/api/feeds')).json().items[0];
    assert.equal(unmodified.text, publishBody.text);
    assert.equal(unmodified.comments.length, 0);
    const edit = await request('POST', '/api/feeds/edit', {
      cookie: normalCookie,
      body: { ...editBody, confirmed: true },
    });
    assert.equal(edit.statusCode, 200);
    const comment = await request('POST', '/api/feeds/comment', {
      cookie: normalCookie,
      body: { ...commentBody, confirmed: true },
    });
    assert.equal(comment.statusCode, 200);
    const countReviews = async () =>
      (
        await request('GET', '/api/admin/security/events?type=content_manual_review', { cookie: adminCookie })
      ).json().items.length;
    assert.equal(await countReviews(), 3);
    await request('GET', '/api/feeds');
    const like = await request('POST', '/api/feeds/like', {
      cookie: loginSessions.get('ysb'),
      body: { id: postId },
    });
    assert.equal(like.statusCode, 200, like.body);
    const removed = await request('POST', '/api/feeds/comment/delete', {
      cookie: normalCookie,
      body: { id: postId, commentId: comment.json().comment.id },
    });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(await countReviews(), 3, 'reads, likes and deletion do not create reviews');

    const adminBefore = (await request('GET', '/api/admin/users', { cookie: adminCookie })).json().items;
    const publicFeeds = await request('GET', '/api/feeds');
    assert.ok(publicFeeds.json().items.some((p) => p.id === postId));
    for (const field of ['contentResult', 'versionTime', 'terms', 'content_manual_review'])
      assert.equal(publicFeeds.body.includes(field), false);
    assert.deepEqual(
      (await request('GET', '/api/admin/users', { cookie: adminCookie }))
        .json()
        .items.map(({ lastSeenAt, ...user }) => user),
      adminBefore.map(({ lastSeenAt, ...user }) => user),
    );
    const scan = await request('POST', '/api/admin/security/scan', { cookie: adminCookie, body: {} });
    assert.equal(scan.statusCode, 404);
    await assertSession('fucklegacy', legacyCookie);
    for (const [username, cookie] of loginSessions) await assertSession(username, cookie);
    const dashboard = await request('GET', '/api/admin/security/dashboard', { cookie: adminCookie });
    assert.equal(dashboard.statusCode, 200);
    assert.equal(dashboard.json().summary.totalUsers, 3 + flaggedUsernames.length);
    assert.equal(dashboard.json().summary.activeBans, 0);
    assert.equal(dashboard.json().summary.usernameAutoBans, 0);
    assert.deepEqual(
      await getUsernameReviews(),
      registrationReviews,
      'reads, logins and likes do not re-review',
    );
  } finally {
    await app.close();
  }
  console.log(
    'PASS admin HTTP permissions/no-store, IP tracking, private one-time username reviews and active sessions',
  );
}

try {
  await testPolicy();
  await testIpStorage();
  await testRegistrationReview();
  await testAuditBounds();
  await testHttpApi();
} finally {
  await Promise.all(
    dirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  );
}
