import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import { chromium } from 'playwright';
import { PollStore } from '../dist/poll-store.js';
import { UserStore } from '../dist/auth-store.js';
import { CHAT_RETENTION_MS } from '../dist/server/chat-moderation.js';
import { CONTENT_CHINESE_TERMS, CONTENT_ENGLISH_TERMS } from '../dist/server/content-policy.js';
import { SecurityAuditStore } from '../dist/server/security-audit.js';

const temp = await mkdtemp(path.join(tmpdir(), 'roka-community-'));
const dataDir = path.join(temp, 'http');
const storeDir = path.join(temp, 'store');
const require = createRequire(import.meta.url);
const baseTime = Date.now();
const election = {
  question: '下一次活动',
  options: [{ text: '选项一' }, { text: '选项二' }],
  startsAt: baseTime + 1000,
  endsAt: baseTime + 2000,
};
const xss = '<img src=x onerror=window.communityInjected=true>';

async function testStores() {
  let now = baseTime;
  const store = new PollStore(storeDir, () => now);
  await store.ensureReady();
  assert.equal(store.get('viewer'), null);
  await assert.rejects(store.vote('viewer', 'unknown'), /暂无/);
  await assert.rejects(
    store.edit({ ...election, options: [{ text: 'A B' }, { text: 'AB ' }] }, 'admin'),
    /重复/,
  );
  await assert.rejects(store.edit({ ...election, endsAt: election.startsAt }, 'admin'), /时间/);
  await store.edit(election, 'admin');
  const [first, second] = store.get('viewer').options;
  assert.equal(store.get('viewer').status, 'scheduled');
  await assert.rejects(store.vote('viewer', first.id), /尚未开始/);
  now = election.startsAt;
  const attempts = await Promise.allSettled([
    store.vote('Viewer', first.id),
    store.vote('viewer', second.id),
  ]);
  assert.deepEqual(
    attempts.map(({ status }) => status),
    ['fulfilled', 'rejected'],
  );
  assert.match(attempts[1].reason.message, /已投票/);
  assert.equal(store.get('viewer').selectedOptionId, first.id);
  assert.equal(store.get('other').selectedOptionId, null);
  assert.equal(store.get('other').totalVotes, 1);
  await store.vote('another', second.id);
  await store.edit(
    { ...election, question: '改题', options: [{ id: first.id, text: '修改' }, { text: '新选项' }] },
    'admin',
  );
  assert.equal(store.get('another').hasVoted, true);
  assert.equal(store.get('another').selectedOptionId, second.id);
  assert.equal(store.get('viewer').options[0].votes, 1);
  const reopened = new PollStore(storeDir, () => now);
  await reopened.ensureReady();
  assert.deepEqual(reopened.get('viewer'), store.get('viewer'));
  now = election.endsAt;
  await assert.rejects(reopened.vote('other', first.id), /已结束/);
  now = election.startsAt;
  await reopened.reset('admin');
  const filename = path.join(storeDir, 'poll.json');
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')).voters, {});
  await writeFile(filename, 'broken');
  const recovered = new PollStore(storeDir, () => now);
  await recovered.ensureReady();
  assert.equal(recovered.get('viewer').hasVoted, false);
  assert.equal(recovered.get('viewer').totalVotes, 0);
  await recovered.vote('Viewer', first.id);

  const audit = new SecurityAuditStore(storeDir, () => now);
  await audit.ensureReady();
  const chat = await audit.record({
    type: 'chat_manual_review',
    action: 'flag_for_review',
    reason: '测试',
    username: 'viewer',
    chat: { room: 'test', text: 'plain' },
  });
  assert.equal(await audit.resolveReview(chat.id, 'admin', 'ignored'), true);
  now += CHAT_RETENTION_MS;
  assert.equal(audit.list().length, 0);
  await audit.expireChat();
  assert.equal(
    JSON.parse(await readFile(path.join(storeDir, 'security-audit.json'), 'utf8')).entries.length,
    0,
  );
  console.log(
    'PASS poll serialization, stable IDs, deleted choice policy, restart/backup/reset and 7-day chat expiry',
  );
}

async function testHttpAndBrowser() {
  const secret = 'community-specialized-test-secret';
  process.env.NODE_ENV = 'test';
  process.env.ROKA_DATA_DIR = dataDir;
  process.env.ROKA_STATIC_CDN = '0';
  process.env.JWT_SECRET = secret;
  process.env.WEBHOOK_SECRET = secret;
  const userStore = new UserStore(dataDir);
  await userStore.ensureReady();
  const cookies = new Map();
  for (const username of ['chief', 'moderator', 'other_admin', 'viewer', 'review_target', 'other_voter']) {
    await userStore.register(username, 'example-password');
    const sid = await userStore.createSession(username);
    cookies.set(username, jwt.sign({ sub: username, sid }, secret));
  }
  for (const name of ['moderator', 'other_admin']) await userStore.setAdmin(name, true);
  const audit = new SecurityAuditStore(dataDir);
  await audit.ensureReady();
  const roomFlag = await audit.record({
    type: 'chat_manual_review',
    action: 'flag_for_review',
    reason: '公开聊天命中',
    username: 'review_target',
    chat: { room: '<b>审核房间</b>', gameId: 'match-1', text: '测试正文 ' + xss },
  });
  const ignoreFlag = await audit.record({
    type: 'username_manual_review',
    action: 'flag_for_review',
    reason: '用户名命中',
    username: 'other_voter',
  });
  const peerFlag = await audit.record({
    type: 'possible_ban_evasion',
    action: 'flag_for_review',
    reason: '测试关联',
    username: 'other_admin',
    relatedUsernames: ['viewer'],
  });
  const { CaptchaService } = require('../dist/server/captcha-service.js');
  CaptchaService.prototype.buildCode = () => 'ABCD';
  const { app, boot } = require('../dist/server.js');
  let browser;
  try {
    await boot(false);
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    async function call(route, username, payload) {
      const response = await fetch(base + route, {
        headers: {
          ...(username ? { cookie: `auth_token=${cookies.get(username)}` } : {}),
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }),
      });
      const json = await response.json();
      return { status: response.status, headers: response.headers, json };
    }
    for (const [name, status] of [
      [undefined, 401],
      ['viewer', 403],
    ]) {
      assert.equal((await call('/api/admin/poll', name, election)).status, status);
      assert.equal((await call('/api/admin/poll/reset', name, { confirmed: true })).status, status);
      assert.equal((await call('/api/admin/security/pending', name)).status, status);
      assert.equal((await call('/api/admin/security/ignore', name, { eventId: roomFlag.id })).status, status);
      assert.equal((await call('/api/admin/ban/reason', name, {})).status, status);
    }
    assert.equal((await call('/api/poll')).status, 401);
    assert.equal((await call('/api/poll', 'viewer')).json.poll, null);
    const adminEdit = {
      ...election,
      question: xss + 'x'.repeat(120),
      options: [{ text: xss + 'x'.repeat(40) }, election.options[1]],
      startsAt: Date.now() - 60000,
      endsAt: Date.now() + 600000,
    };
    assert.equal(
      (
        await call('/api/admin/poll', 'chief', {
          ...adminEdit,
          options: [{ text: 'a' }, { text: 'b' }, { text: 'c', votes: 1 }],
        })
      ).status,
      400,
    );
    assert.equal(
      (await call('/api/admin/poll', 'chief', { ...adminEdit, question: 'x'.repeat(17000) })).status,
      413,
    );
    assert.equal((await call('/api/admin/poll/reset', 'chief', { confirmed: 'true' })).status, 400);

    const community = await fetch(base + '/community');
    assert.equal(community.status, 200);
    assert.equal(community.headers.get('cache-control'), 'public, max-age=0');
    const html = await community.text();
    for (const term of [...CONTENT_CHINESE_TERMS, ...CONTENT_ENGLISH_TERMS])
      assert.ok(!html.includes(term), 'private policy term absent');
    assert.equal(
      (await fetch(base + '/community', { headers: { 'if-none-match': community.headers.get('etag') } }))
        .status,
      304,
    );
    const challenge = (await call('/api/auth/captcha')).json;
    const registration = {
      username: 'shabi_name',
      password: 'example-password',
      captchaId: challenge.captchaId,
      captchaCode: 'ABCD',
    };
    await delay(1150);
    const firstRegister = await call('/api/auth/register', undefined, registration);
    assert.equal(firstRegister.json.code, 'warning_required');
    assert.equal((await call('/api/profile/shabi_name')).status, 404);
    assert.equal(
      (await call('/api/auth/register', undefined, { ...registration, confirmed: true })).status,
      200,
    );
    const consumed = await call('/api/auth/register', undefined, { ...registration, confirmed: true });
    assert.match(consumed.json.error, /验证码已失效/);
    assert.equal(
      (
        await call('/api/admin/ban', 'moderator', {
          username: 'chief',
          eventId: roomFlag.id,
          permanent: true,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('/api/admin/ban', 'moderator', {
          username: 'moderator',
          eventId: roomFlag.id,
          permanent: true,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call('/api/admin/ban', 'moderator', {
          username: 'other_admin',
          eventId: peerFlag.id,
          permanent: true,
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('/api/admin/ban', 'chief', { username: 'viewer', eventId: roomFlag.id, permanent: true }))
        .status,
      409,
    );
    assert.equal(
      (await call('/api/admin/ban/reason', 'chief', { username: 'viewer', reason: '未封禁' })).status,
      409,
    );

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox'],
    });
    const errors = [];
    async function newPage(username, width) {
      const mobile = width === 390;
      const context = await browser.newContext({
        viewport: { width, height: 840 },
        isMobile: mobile,
        hasTouch: mobile,
        serviceWorkers: 'block',
      });
      if (username)
        await context.addCookies([{ name: 'auth_token', value: cookies.get(username), url: base }]);
      await context.addInitScript(() => {
        localStorage.setItem('roka_notify_prompt_shown', '1');
        localStorage.setItem('roka_intro_offered_v1', '1');
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      return page;
    }
    async function assertLayout(page, width, element) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (element) {
        const bounds = await element.boundingBox();
        assert.ok(bounds);
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
        assert.ok(await element.evaluate((node) => node.scrollWidth <= node.clientWidth));
      }
    }
    async function assertPollLayout(page, width) {
      const card = page.locator('#poll-card');
      const announcement = page.locator('#announcement-card');
      await assertLayout(page, width, card);
      const pollBounds = await card.boundingBox();
      const announcementBounds = await announcement.boundingBox();
      assert.ok(announcementBounds);
      assert.equal(pollBounds.x, announcementBounds.x);
      assert.equal(pollBounds.width, announcementBounds.width);
      assert.ok(pollBounds.y + pollBounds.height < announcementBounds.y);
      assert.equal(await page.locator('#poll-card + #announcement-card').count(), 1);
      assert.equal(await announcement.getByRole('button', { name: '社区投票' }).count(), 0);
      for (const row of await card.locator('.poll-option').all()) {
        const text = await row.locator('.poll-option-text').boundingBox();
        const count = await row.locator('.poll-count').boundingBox();
        assert.ok(text.width > 0 && text.x + text.width <= count.x);
        assert.ok(count.x + count.width <= pollBounds.x + pollBounds.width);
      }
    }
    const guest = await newPage(null, 390);
    const guestPollRequests = [];
    guest.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/poll') guestPollRequests.push(request.url());
    });
    await guest.goto(base);
    await guest.locator('#login-btn').waitFor();
    assert.equal(await guest.locator('#poll-card').isHidden(), true);
    assert.equal(await guest.locator('#poll-admin').isHidden(), true);
    assert.equal(await guest.locator('#poll-editor').isHidden(), true);
    await guest.locator('#login-btn').click();
    await guest.locator('.center a[href="/community"]').click();
    await guest.getByRole('heading', { name: '社区规范与隐私政策' }).waitFor();
    assert.equal(await guest.locator('.site-nav a[aria-current=page]').getAttribute('href'), '/community');
    assert.deepEqual(guestPollRequests, []);
    await assertLayout(guest, 390);

    const viewer = await newPage('viewer', 1440);
    await viewer.goto(base);
    const viewerCard = viewer.locator('#poll-card');
    await viewerCard.getByRole('heading', { name: '社区投票' }).waitFor();
    await viewerCard.getByText('暂无社区投票').waitFor();
    assert.equal(await viewerCard.locator('.poll-option').count(), 0);
    assert.equal(await viewerCard.locator('#poll-vote').isHidden(), true);
    assert.equal(await viewer.locator('#poll-admin').isHidden(), true);
    await assertPollLayout(viewer, 1440);

    const admin = await newPage('chief', 390);
    await admin.goto(base);
    const adminCard = admin.locator('#poll-card');
    const editor = admin.locator('#poll-editor');
    const reset = adminCard.getByRole('button', { name: '重置票数' });
    await adminCard.getByText('暂无社区投票').waitFor();
    assert.equal(await reset.isHidden(), true);
    await assertPollLayout(admin, 390);
    await adminCard.getByRole('button', { name: '创建投票' }).click();
    await editor.getByRole('heading', { name: '创建社区投票' }).waitFor();
    await editor.locator('#poll-edit-question').fill(adminEdit.question);
    const optionInputs = editor.locator('#poll-edit-options input');
    await optionInputs.first().fill(adminEdit.options[0].text);
    await optionInputs.last().fill(adminEdit.options[1].text);
    await editor.locator('#poll-save').click();
    await editor.waitFor({ state: 'hidden' });
    await viewerCard.getByRole('heading', { name: adminEdit.question, exact: true }).waitFor();
    assert.equal(await viewerCard.locator('#poll-admin').isHidden(), true);
    assert.equal(await viewerCard.locator('img, script').count(), 0);
    assert.equal(await viewerCard.getByText(adminEdit.options[0].text, { exact: true }).count(), 1);
    assert.equal(await viewerCard.getByText('0 票（0%）', { exact: true }).count(), 2);
    await assertPollLayout(viewer, 1440);
    await assertPollLayout(admin, 390);

    const configured = await call('/api/poll', 'chief');
    const [first, second] = configured.json.poll.options;
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () => call('/api/poll/vote', 'other_voter', { optionId: second.id })),
    );
    assert.equal(concurrent.filter(({ status }) => status === 200).length, 1);
    assert.equal(concurrent.filter(({ status }) => status === 409).length, 5);
    const viewerPoll = await call('/api/poll', 'viewer');
    assert.equal(viewerPoll.headers.get('cache-control'), 'no-store');
    assert.equal(viewerPoll.json.poll.selectedOptionId, null);
    assert.equal(viewerPoll.json.poll.totalVotes, 1);
    assert.doesNotMatch(JSON.stringify(viewerPoll.json), /other_voter|updatedBy|"voters"/);
    await viewerCard.getByText('1 票（100%）', { exact: true }).waitFor();
    await viewerCard.getByText(/进行中 · 共 1 票/).waitFor();
    const vote = viewerCard.getByRole('button', { name: '提交投票' });
    assert.equal(await vote.isDisabled(), true);
    await viewerCard.getByRole('radio').first().check();
    await vote.click();
    const chosen = viewerCard.locator('.poll-option').filter({ hasText: '我的选择' });
    await chosen.getByText('我的选择', { exact: true }).waitFor();
    assert.match(await chosen.innerText(), /1 票（50%）/);
    assert.equal(await vote.isHidden(), true);
    assert.equal(await viewerCard.getByRole('radio').count(), 0);
    assert.equal(await viewer.locator('dialog[open]').count(), 0);
    await adminCard.getByText(/进行中 · 共 2 票/).waitFor();
    assert.equal((await call('/api/poll/vote', 'viewer', { optionId: second.id })).status, 409);

    await adminCard.getByRole('button', { name: '编辑', exact: true }).click();
    await editor.locator('#poll-edit-question').fill('修改后的题目');
    await optionInputs.first().fill('选项二');
    await editor.locator('#poll-save').click();
    await editor
      .locator('#poll-editor-error')
      .getByText(/不能重复/)
      .waitFor();
    assert.equal(await optionInputs.first().inputValue(), '选项二');
    await optionInputs.first().fill('改名后仍有票');
    await editor.locator('.poll-move-down').first().click();
    await assertLayout(admin, 390, editor);
    await editor.locator('#poll-save').click();
    await editor.waitFor({ state: 'hidden' });
    await adminCard.getByText('修改后的题目').waitFor();
    await viewerCard.getByText('修改后的题目').waitFor();
    await chosen.getByText('改名后仍有票').waitFor();
    assert.equal((await call('/api/poll', 'viewer')).json.poll.options[1].id, first.id);
    assert.match(await chosen.innerText(), /1 票（50%）/);
    const dismissed = admin.waitForEvent('dialog');
    await Promise.all([reset.click(), dismissed.then((popup) => popup.dismiss())]);
    assert.match((await dismissed).message(), /确定清空所有票数和投票记录/);
    assert.equal((await call('/api/poll', 'viewer')).json.poll.totalVotes, 2);
    admin.once('dialog', (popup) => popup.accept());
    await reset.click();
    await viewerCard.getByText(/共 0 票/).waitFor();
    assert.equal(await viewerCard.getByText('0 票（0%）', { exact: true }).count(), 2);
    assert.equal((await call('/api/poll', 'viewer')).json.poll.hasVoted, false);
    await viewer.setViewportSize({ width: 390, height: 840 });
    await assertPollLayout(viewer, 390);
    await viewerCard.getByRole('radio').last().check();
    await vote.click();
    await chosen.getByText('改名后仍有票').waitFor();
    assert.match(await chosen.innerText(), /1 票（100%）/);
    assert.equal(await viewer.locator('dialog[open]').count(), 0);
    const savedPoll = (await call('/api/poll', 'chief')).json.poll;
    for (const [startOffset, endOffset, status] of [
      [60000, 120000, '尚未开始'],
      [-120000, -60000, '已结束'],
    ]) {
      const now = Date.now();
      const changed = await call('/api/admin/poll', 'chief', {
        question: savedPoll.question,
        options: savedPoll.options.map(({ id, text }) => ({ id, text })),
        startsAt: now + startOffset,
        endsAt: now + endOffset,
      });
      assert.equal(changed.status, 200);
      await adminCard.getByText(status + ' · 共 1 票', { exact: false }).waitFor();
      assert.equal(await adminCard.getByRole('radio').count(), 0);
      assert.equal(await adminCard.locator('#poll-vote').isHidden(), true);
    }
    await viewer.setViewportSize({ width: 1440, height: 840 });

    await admin.goto(base + '/admin#security');
    const chatCard = admin.locator('#security-pending .review-card').filter({ hasText: 'review_target' });
    await chatCard.waitFor();
    assert.match(await chatCard.innerText(), /审核房间.*match-1.*测试正文/);
    assert.equal(await chatCard.locator('img, script, b').count(), 0);
    const ignoreCard = admin.locator('#security-pending .review-card').filter({ hasText: 'other_voter' });
    await ignoreCard.getByRole('button', { name: '忽略' }).click();
    await ignoreCard.waitFor({ state: 'detached' });
    assert.equal((await call('/api/admin/security/ignore', 'chief', { eventId: ignoreFlag.id })).status, 409);
    await admin.locator('#security-resolution').selectOption('ignored');
    await admin.locator('#security-search').click();
    await admin
      .locator('#security-events-body')
      .getByText(/已忽略 · chief/)
      .waitFor();
    await chatCard.getByRole('button', { name: '一键封禁' }).click();
    assert.equal(await admin.locator('#ban-target').innerText(), 'review_target');
    assert.equal(await admin.locator('#ban-reason').inputValue(), '发布不当言论');
    await admin.locator('#ban-custom-reason').fill('  ' + xss + '  ');
    await admin.locator('#ban-confirm').click();
    await chatCard.waitFor({ state: 'detached' });
    const beforeEdit = (await call('/api/admin/users', 'chief')).json.items.find(
      (user) => user.username === 'review_target',
    );
    assert.equal(beforeEdit.ban.reason, xss);
    const resolution = (await call('/api/admin/security/events?resolution=banned', 'chief')).json.items[0];
    assert.equal(resolution.id, roomFlag.id);
    assert.equal(resolution.reviewedBy, 'chief');
    assert.ok(resolution.reviewedAt);
    await admin.locator('#tab-users').click();
    const targetRow = admin.locator('#users-body tr').filter({ hasText: 'review_target' });
    assert.equal(await targetRow.locator('img').count(), 0);
    await targetRow.getByRole('button', { name: '编辑封禁理由' }).click();
    assert.equal(await admin.locator('#ban-custom-reason').inputValue(), xss);
    await admin.locator('#ban-custom-reason').fill('更新后的封禁理由');
    await admin.locator('#ban-confirm').click();
    await targetRow.getByText(/更新后的封禁理由/).waitFor();
    const afterEdit = (await call('/api/admin/users', 'chief')).json.items.find(
      (user) => user.username === 'review_target',
    );
    assert.deepEqual(afterEdit.banHistory, beforeEdit.banHistory);
    assert.equal(afterEdit.bannedUntil, beforeEdit.bannedUntil);
    assert.deepEqual(afterEdit.ban, { ...beforeEdit.ban, reason: '更新后的封禁理由' });
    assert.equal(
      (await call('/api/admin/ban/reason', 'chief', { username: 'review_target', reason: 'x'.repeat(201) }))
        .status,
      400,
    );
    const summary = (await call('/api/admin/security/dashboard', 'chief')).json.summary;
    assert.equal(summary.pendingReviews, 2);
    assert.equal(summary.pendingBanEvasions, 1);

    const feedText = '傻逼 ' + xss;
    const feedInput = viewer.locator('#feed-input');
    await feedInput.fill(feedText);
    viewer.once('dialog', (popup) => popup.dismiss());
    await viewer.locator('#feed-post-btn').click();
    await viewer.waitForFunction(() => !feedPosting);
    assert.equal(await feedInput.inputValue(), feedText);
    assert.equal((await call('/api/feeds')).json.items.length, 0);
    viewer.once('dialog', (popup) => popup.accept());
    await viewer.locator('#feed-post-btn').click();
    await viewer.locator('#feed-list .feed-item').first().waitFor();
    assert.equal(await feedInput.inputValue(), '');
    assert.equal(await viewer.locator('#feed-list img').count(), 0);

    await viewer.goto(base + '/games/moderation-test');
    const chat = viewer.locator('#chatroom-input');
    await chat.waitFor();
    const chatText = '傻逼 浏览器聊天 ' + xss;
    await chat.fill(chatText);
    viewer.once('dialog', (popup) => popup.dismiss());
    await chat.press('Enter');
    await viewer.waitForFunction(() => !chatSending);
    assert.equal(await chat.inputValue(), chatText);
    assert.equal(
      await viewer.locator('#chat-messages-container').getByText(chatText, { exact: false }).count(),
      0,
    );
    viewer.once('dialog', (popup) => popup.accept());
    await chat.press('Enter');
    await viewer.locator('#chat-messages-container').getByText(chatText, { exact: false }).waitFor();
    await viewer.waitForFunction(() => !chatSending);
    assert.equal(await chat.inputValue(), '');
    assert.equal(await viewer.locator('#chat-messages-container img').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await app.close();
  }
  const reopened = new SecurityAuditStore(dataDir);
  await reopened.ensureReady();
  assert.equal(reopened.list({ resolution: 'ignored' })[0].id, ignoreFlag.id);
  assert.equal(reopened.list({ resolution: 'banned' })[0].id, roomFlag.id);
  const users = new UserStore(dataDir);
  await users.ensureReady();
  assert.equal(users.getBanStatus('review_target').ban.reason, '更新后的封禁理由');
  console.log(
    'PASS poll HTTP, real captcha, guest access, 1440/390px poll card, XSS, ignore/ban/reason and restart',
  );
}

try {
  await testStores();
  await testHttpAndBrowser();
} finally {
  await rm(temp, { recursive: true, force: true });
}
