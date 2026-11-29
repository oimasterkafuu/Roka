import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { UserStore } from '../dist/auth-store.js';
import { decodeBinary } from '../dist/binary-store.js';
import { decodeRpl } from '../dist/rpl.js';
import { seedRatings } from './rating-test-fixture.mjs';

const room = 'simple-ai-test';
const secret = 'ai-difficulty-test-secret';
const difficultyTabs = '#tabs-ai-difficulty';
const simpleDeltaRating = 200;
const activeTab = `${difficultyTabs} .inverted`;
const metadata = (data) => [data.ai_difficulty, data.server_bot_seats];
const ratingMessage = ({ text }) => /^本局(?:计分|不计 Rating)/.test(text);
const hostedChat = 'Hosted Bot room-only fixture';
const hostedLobbyChat = 'Hosted Bot lobby-only fixture';
const signed = (value) => (value > 0 ? `+${value}` : String(value).replace('-', '−'));

function packet(socket, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for ${event}`));
    }, 15_000);
    function listener(data) {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, listener);
      resolve(data);
    }
    socket.on(event, listener);
  });
}

test(
  'live rating messages, hosted difficulty, settlement, replay and chat isolation',
  { timeout: 120_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roka-difficulty-room-'));
    const sockets = [];
    let child;
    let browser;
    let log = '';
    try {
      const store = new UserStore(dir);
      await store.ensureReady();
      const tokens = {};
      for (const name of ['host', 'watcher', 'hosted_bot', 'low_rating']) {
        await store.register(name, 'local-test-pass');
        const sid = await store.rotateSession(name);
        tokens[name] = jwt.sign({ sub: name, sid }, secret, { expiresIn: '1h' });
      }
      await seedRatings(store, { host: 1200, hosted_bot: 1200, watcher: 1100, low_rating: 999 });
      const aiRating = store.getDisplayRating('hosted_bot').rating;
      assert.equal(store.getDisplayRating('host').rating, aiRating);
      assert.equal(store.getDisplayRating('watcher').rating, aiRating - simpleDeltaRating / 2);
      assert.equal(store.getDisplayRating('low_rating').rating, aiRating - simpleDeltaRating - 1);
      const probe = createServer();
      probe.listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const { port } = probe.address();
      await new Promise((resolve) => probe.close(resolve));
      const base = `http://127.0.0.1:${port}`;
      const templates = join(dir, 'bot-template');
      await mkdir(join(templates, 'anti-human-bot'), { recursive: true });
      await symlink(resolve('static'), join(dir, 'static'));
      for (const name of ['apex-bot', 'relay-bot', 'simple-strategy-bot']) {
        const source = resolve('bot-template', name);
        const target = join(templates, name);
        await mkdir(target);
        for (const file of ['package.json', 'strategy.js'])
          await symlink(join(source, file), join(target, file));
      }
      await writeFile(
        join(templates, 'anti-human-bot', 'strategy.js'),
        `
        const { attachStrategy } = require(${JSON.stringify(resolve('bot-template/anti-human-bot/server-bot.js'))});
        exports.attachStrategy = (socket, options) => {
          const sendLobbyMessage = (data) => {
            if (!data.players?.some((player) => player.server_bot)) return;
            socket.off('room_update', sendLobbyMessage);
            socket.emit('send_message', { text: ${JSON.stringify(hostedLobbyChat)}, team: false });
          };
          socket.on('room_update', sendLobbyMessage);
          socket.on('init_map', () => socket.once('update', () =>
            socket.emit('send_message', { text: ${JSON.stringify(hostedChat)}, team: false })));
          return attachStrategy(socket, options);
        };
      `,
      );
      child = spawn(process.execPath, [resolve('dist/server.js'), '--port', String(port)], {
        cwd: dir,
        env: {
          ...process.env,
          ROKA_DATA_DIR: dir,
          ROKA_STATIC_CDN: '0',
          NODE_ENV: 'test',
          ROKA_BOT_TOKENS: 'third-party-token:third_party,same-name-token:hosted_bot,outside-token:outsider',
          JWT_SECRET: secret,
          WEBHOOK_SECRET: 'ai-difficulty-webhook-secret',
        },
      });
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          log += String(chunk);
        });
      for (let retry = 0; ; retry++) {
        if (
          await fetch(base)
            .then((response) => response.ok)
            .catch(() => false)
        )
          break;
        assert.ok(retry < 100 && child.exitCode === null, `server did not start: ${log}`);
        await sleep(100);
      }
      const request = async (path, body) => {
        const response = await fetch(`${base}${path}`, {
          method: body ? 'POST' : 'GET',
          headers: { cookie: `auth_token=${tokens.host}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      };
      const connect = async (token, observing = false, targetRoom = room) => {
        const socket = io(base, {
          auth: { token },
          autoConnect: false,
          reconnection: false,
          transports: ['websocket'],
        });
        sockets.push(socket);
        const roomUpdate = packet(socket, 'room_update');
        const init = observing && packet(socket, 'init_map');
        socket.on('connect', () => socket.emit('join_game_room', { room: targetRoom }));
        socket.connect();
        return { socket, roomUpdate: await roomUpdate, init: init && (await init) };
      };
      const ratingState = async () =>
        (await decodeBinary(await readFile(join(dir, 'users.bin')))).users.map(
          ({
            username,
            rating,
            ratingDeviation,
            ratingVolatility,
            ratingGames,
            lastPlayedAt,
            ratingDeviationAt,
            ratingHistory,
          }) => ({
            username,
            rating,
            ratingDeviation,
            ratingVolatility,
            ratingGames,
            lastPlayedAt,
            ratingDeviationAt,
            ratingHistory,
          }),
        );
      const readOptional = (name) =>
        readFile(join(dir, name)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
      const checkReplay = async (reason, winners, difficulty, teams) => {
        const { items: archives } = await request('/api/replays');
        const recent = archives.find((item) => item.id && !checkedReplays.has(item.id));
        assert.ok(recent, `No new replay in ${archives.length} archives`);
        checkedReplays.add(recent.id);
        assert.equal(recent.unrated_reason, reason);
        assert.deepEqual(recent.rank.slice(0, winners.length).sort(), [...winners].sort());
        const html = await (await fetch(`${base}/replays/${recent.id}`)).text();
        assert.ok(html.includes(`<meta name="roka-replay-unrated" content="${reason ?? ''}" />`));
        const raw = await (await fetch(`${base}/api/getreplay/${recent.id}`)).arrayBuffer();
        const replay = await decodeRpl(new Uint8Array(raw));
        assert.equal(replay.version, 'RKL1');
        assert.equal(replay.meta.ai_difficulty, difficulty);
        if (teams) assert.deepEqual(replay.meta.player_teams.filter(Boolean).sort(), teams);
        assert.doesNotMatch(
          JSON.stringify(replay),
          /本局计分|本局不计 Rating|unrated_reason|Hosted Bot room-only fixture/,
        );
        return recent.id;
      };
      const checkedReplays = new Set();
      const outsider = (await connect('outside-token', false, 'outside-rating')).socket;
      const outsideMessages = [];
      outsider.on('chat_message', (message) => outsideMessages.push(message));
      const originalRatings = await ratingState();
      const originalAudit = (await request('/api/admin/chat-audit')).items;
      const originalSecurity = (await request('/api/admin/security/events')).items;
      const originalFeed = await readOptional('feeds.bin');

      browser = await chromium.launch({
        ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-background-networking',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ],
      });
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await context.addInitScript(() => localStorage.setItem('roka_notify_prompt_shown', '1'));
      await context.route('**/*', (route) =>
        route.request().url().startsWith(base) ? route.continue() : route.abort(),
      );
      await context.addCookies([{ name: 'auth_token', value: tokens.host, url: base }]);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.goto(`${base}/games/${room}`);
      await page.waitForFunction(() => document.querySelector('#host-true').style.display === '');
      const assertTab = (label) =>
        page.waitForFunction(
          ([selector, expected]) => document.querySelector(selector)?.textContent === expected,
          [activeTab, label],
        );
      const tryChange = (difficulty) =>
        page.evaluate((value) => socket.emit('change_game_conf', { ai_difficulty: value }), difficulty);
      const simpleHint = page
        .locator('#ai-difficulty-section')
        .getByText(/简单和极易模式下，官方 Bot 主城只在偶数 Tick 增兵/);
      assert.equal(await page.locator(difficultyTabs).isVisible(), false);
      const { socket: thirdParty, roomUpdate } = await connect('third-party-token');
      assert.equal(roomUpdate.players.find((player) => player.uid === 'third_party').bot, true);
      const rejected = packet(thirdParty, 'room_update');
      await tryChange('simple');
      assert.equal((await rejected).ai_difficulty, 'normal');
      assert.equal(await page.locator(difficultyTabs).isVisible(), false);
      thirdParty.disconnect();

      const { items } = await request('/api/admin/bot-templates');
      assert.deepEqual(
        items.map((item) => item.id),
        ['anti-human-bot', 'apex-bot', 'relay-bot', 'simple-strategy-bot'],
      );
      for (const [index, template] of items.entries()) {
        const tier = index % 2 === 0 ? 'simple' : 'very_easy';
        const label = tier === 'simple' ? '简单' : '极易';
        const reason = `${tier}_mode`;
        const config = {
          allowTeam: false,
          allowFog: false,
          allowMultiLine: false,
          allowSimple: index !== 0,
          simpleDeltaRating,
        };
        const { bot } = await request('/api/admin/bots/start', {
          username: 'hosted_bot',
          room,
          template: template.id,
          ...config,
        });
        await page.locator(difficultyTabs).waitFor({ state: 'visible' });
        await simpleHint.waitFor({ state: 'visible' });
        await assertTab('中等');
        if (index === 0) {
          await page
            .locator('#chat-messages-container')
            .getByText(hostedLobbyChat, { exact: false })
            .waitFor();
        }
        const watcher = index === 0 ? await connect(tokens.watcher) : null;
        let low = await connect(tokens.low_rating);
        if (watcher) {
          const unsupported = packet(watcher.socket, 'room_update');
          await tryChange('simple');
          assert.equal((await unsupported).ai_difficulty, 'normal');
          const updated = packet(watcher.socket, 'room_update');
          config.allowSimple = true;
          await request('/api/admin/bots/config', { id: bot.id, ...config });
          await updated;
          const denied = packet(watcher.socket, 'room_update');
          watcher.socket.emit('change_game_conf', { ai_difficulty: 'simple', speed: 2 });
          const state = await denied;
          assert.equal(state.ai_difficulty, 'normal');
          assert.equal(state.speed, 1);

          for (const difficulty of ['simple', 'very_easy']) {
            const rejected = packet(low.socket, 'room_update');
            low.socket.emit('change_game_conf', { ai_difficulty: difficulty, speed: 2 });
            assert.deepEqual(metadata(await rejected), metadata(state));
          }
          const guestContext = await browser.newContext();
          await guestContext.addInitScript(() => localStorage.setItem('roka_notify_prompt_shown', '1'));
          await guestContext.route('**/*', (route) =>
            route.request().url().startsWith(base) ? route.continue() : route.abort(),
          );
          await guestContext.addCookies([{ name: 'auth_token', value: tokens.low_rating, url: base }]);
          const guest = await guestContext.newPage();
          await guest.goto(`${base}/games/${room}`);
          await guest.locator(`${difficultyTabs}[data-readonly="1"]`).waitFor();
          const guestTabs = guest.locator(`${difficultyTabs} .inline-button`);
          assert.equal(await guestTabs.count(), 3);
          await guest.evaluate(() => {
            window.difficultyEmits = 0;
            const emit = socket.emit.bind(socket);
            socket.emit = (event, ...args) => {
              if (event === 'change_game_conf') window.difficultyEmits++;
              return emit(event, ...args);
            };
          });
          for (const tab of await guestTabs.all()) {
            assert.match(await tab.getAttribute('class'), /\breadonly\b/);
            await tab.dispatchEvent('click');
          }
          assert.equal(await guest.evaluate(() => window.difficultyEmits), 0);
          await assertTab('中等');
          const allowed = packet(watcher.socket, 'room_update', (data) => data.ai_difficulty === 'simple');
          await tryChange('simple');
          await allowed;
          await guest.waitForFunction(
            (selector) => document.querySelector(selector)?.textContent === '简单',
            activeTab,
          );
          const stillSimple = guest.evaluate(
            () =>
              new Promise((resolve) => {
                socket.once('room_update', (data) => resolve(data.ai_difficulty));
                socket.emit('change_game_conf', { ai_difficulty: 'normal' });
              }),
          );
          assert.equal(await stillSimple, 'simple');
          await guestContext.close();
          low.socket.disconnect();
          low = await connect(tokens.low_rating);
          await assertTab('简单');
          await page.locator(difficultyTabs).getByText('中等', { exact: true }).click();
          await assertTab('中等');

          const spectating = packet(low.socket, 'room_update', (data) =>
            data.players.some((player) => player.uid === 'low_rating' && player.team === 0),
          );
          low.socket.emit('change_team', { team: 0 });
          await spectating;
          const deniedHost = packet(watcher.socket, 'room_update');
          await tryChange('simple');
          assert.equal((await deniedHost).ai_difficulty, 'normal');

          const participating = packet(low.socket, 'room_update', (data) =>
            data.players.some((player) => player.uid === 'low_rating' && player.team !== 0),
          );
          low.socket.emit('change_team', { team: 1 });
          await participating;
        }
        const changed =
          watcher && packet(watcher.socket, 'room_update', (data) => data.ai_difficulty === 'simple');
        await page.locator(difficultyTabs).getByText(label, { exact: true }).click();
        if (changed) {
          assert.equal(
            (await changed).players.find((player) => player.uid === 'hosted_bot').server_bot,
            true,
          );
          await page.reload();
          await page.locator(difficultyTabs).waitFor({ state: 'visible' });
          await assertTab('简单');
          await page.waitForFunction(() => document.querySelector('#host-true').style.display === '');
          const normalAgain = packet(
            watcher.socket,
            'room_update',
            (data) => data.ai_difficulty === 'normal',
          );
          await page.locator(difficultyTabs).getByText('中等', { exact: true }).click();
          await normalAgain;
          const simpleAgain = packet(
            watcher.socket,
            'room_update',
            (data) => data.ai_difficulty === 'simple',
          );
          await page.locator(difficultyTabs).getByText('简单', { exact: true }).click();
          await simpleAgain;
          watcher.socket.disconnect();
        }
        await assertTab(label);
        low.socket.disconnect();
        const speed = page.waitForFunction(() => getTabVal('game-speed') === '4x');
        await page.evaluate(() => socket.emit('change_game_conf', { speed: 4 }));
        await speed;
        await page.evaluate(() => {
          window.difficultyFrames = new Map();
          socket.on('init_map', (data) => {
            window.difficultyInit = data;
          });
          socket.on('update', (data) => {
            window.difficultyFrames.set(data.turn, data);
          });
        });
        await page.evaluate(() => socket.emit('change_ready', { ready: true }));
        await page.waitForFunction(() => window.difficultyFrames.has(1));
        await page
          .locator('#chat-messages-container')
          .getByText(`本局不计 Rating（${label}模式）`, { exact: true })
          .last()
          .waitFor();
        if (index === 0) {
          await page.locator('#chat-messages-container').getByText(hostedChat, { exact: false }).waitFor();
        }
        const { init, frameZero, frameOne } = await page.evaluate(() => ({
          init: window.difficultyInit,
          frameZero: window.difficultyFrames.get(0),
          frameOne: window.difficultyFrames.get(1),
        }));
        assert.deepEqual(metadata(init), [tier, [2]], template.id);
        const hostCrown = init.general[0] * init.m + init.general[1];
        assert.equal(frameZero.grid_type[hostCrown], 101);
        const botCrown = frameZero.grid_type.indexOf(102);
        assert.ok(botCrown >= 0);
        const armies = [...frameZero.army_cnt];
        if (frameOne.is_diff) {
          for (let offset = 0; offset < frameOne.army_cnt.length; offset += 2) {
            armies[frameOne.army_cnt[offset]] = frameOne.army_cnt[offset + 1];
          }
        } else armies.splice(0, armies.length, ...frameOne.army_cnt);
        assert.equal(armies[hostCrown], 2, template.id);
        assert.equal(armies[botCrown], 1, template.id);

        if (index === 0) {
          const spectator = await connect('same-name-token', true);
          assert.deepEqual(metadata(spectator.init), ['simple', [2]]);
          assert.deepEqual(
            spectator.init.general,
            [-1, -1],
            'third-party token must not take over the hosted seat',
          );
          spectator.socket.disconnect();
          const hostSid = await page.evaluate(() => socket.id);
          await page.evaluate(() => socket.disconnect().connect());
          await page.waitForFunction(
            (oldSid) =>
              socket.connected && socket.id !== oldSid && window.difficultyInit.player_ids[0] === client_id,
            hostSid,
          );
          assert.deepEqual(metadata(await page.evaluate(() => window.difficultyInit)), ['simple', [2]]);
          await request('/api/admin/bots/config', {
            id: bot.id,
            ...config,
            allowSimple: false,
            simpleDeltaRating: 0,
          });
          await page.waitForFunction(() => getTabVal('ai-difficulty') === '中等');
        }
        await page.waitForFunction(() => [...window.difficultyFrames.keys()].some((turn) => turn > 20));
        await page.evaluate(() => {
          window.difficultySettled = false;
          socket.once('home_leaderboard', () => (window.difficultySettled = true));
        });
        await page.evaluate(() => socket.emit('surrender'));
        await page.waitForFunction(() =>
          [...window.difficultyFrames.values()].some((frame) => frame.game_end),
        );
        await page.waitForFunction(() => window.difficultySettled);
        assert.deepEqual(await ratingState(), originalRatings);
        assert.equal(
          await page.evaluate(
            () => [...window.difficultyFrames.values()].find((frame) => frame.game_end).unrated_reason,
          ),
          reason,
        );
        assert.match(
          await page.locator('#match-unrated-reason').innerText(),
          new RegExp(`${label} Bot 模式`),
        );
        const replayId = await checkReplay(reason, ['hosted_bot'], tier, [1, 2]);
        if (index < 2) {
          const playback = await context.newPage();
          await playback.goto(`${base}/replays/${replayId}`);
          await playback.getByText(`不计 Rating（${label} Bot 模式）`, { exact: true }).waitFor();
          await playback.close();
        }
        await page.locator('#status-alert').getByRole('button', { name: '返回房间', exact: true }).click();
        if (index === items.length - 1) {
          const { socket: observer } = await connect('third-party-token');
          const reset = packet(
            observer,
            'room_update',
            (data) => !data.in_game && data.players.every((player) => player.bot === true),
          );
          await page.evaluate(() => socket.disconnect());
          assert.equal((await reset).ai_difficulty, 'normal');
          observer.disconnect();
        }
        await request('/api/admin/bots/stop', { id: bot.id });
        if (index < items.length - 1) await page.locator(difficultyTabs).waitFor({ state: 'hidden' });
      }
      const play = async (targetRoom, names, teams, reason) => {
        const participants = [];
        for (const name of names) participants.push((await connect(tokens[name], false, targetRoom)).socket);
        const spectator = (await connect('third-party-token', false, targetRoom)).socket;
        const change = async (socket, event, payload, predicate) => {
          const update = packet(socket, 'room_update', predicate);
          socket.emit(event, payload);
          await update;
        };
        await change(spectator, 'change_team', { team: 0 }, (data) =>
          data.players.some(({ uid, team }) => uid === 'third_party' && team === 0),
        );
        if (teams) {
          await change(participants[0], 'change_game_conf', { allow_team: true }, (data) => data.allow_team);
          await change(participants.at(-1), 'change_team', { team: 2 }, (data) =>
            data.players.some(({ uid, team }) => uid === names.at(-1) && team === 2),
          );
        }
        const participantMessages = participants.map(() => []);
        participants.forEach((socket, index) =>
          socket.on('chat_message', (message) => {
            if (ratingMessage(message)) participantMessages[index].push(message);
          }),
        );
        const spectatorMessages = [];
        spectator.on('chat_message', (message) => {
          if (ratingMessage(message)) spectatorMessages.push(message);
        });
        const started = packet(participants[0], 'update', (data) => data.turn >= 1);
        const before = await ratingState();
        const preview = store.previewRatedDuel(names.map((uid, index) => ({ uid, team: index + 1 })));
        for (const socket of participants) socket.emit('change_ready', { ready: true });
        await started;
        assert.deepEqual(await ratingState(), before);
        assert.deepEqual(spectatorMessages, []);
        for (const [index, messages] of participantMessages.entries()) {
          const expected = preview.get(names[index]);
          const text = reason
            ? '本局不计 Rating（参赛队伍人数不一致）'
            : expected
              ? `本局计分：预计获胜 ${signed(expected.win)}，落败 ${signed(expected.loss)}`
              : undefined;
          assert.deepEqual(
            messages.map(({ sender, color, room, text }) => ({ sender, color, room, text })),
            text ? [{ sender: '', color: 0, room: undefined, text }] : [],
          );
        }
        const settled = packet(participants[0], 'home_leaderboard');
        const final = packet(participants[0], 'update', (data) => data.game_end);
        participants.at(-1).emit('surrender');
        if (!teams && participants.length > 2) participants[1].emit('surrender');
        assert.equal((await final).unrated_reason, reason);
        await settled;
        const after = await ratingState();
        if (reason) assert.deepEqual(after, before);
        else
          for (const name of names) {
            const old = before.find(({ username }) => username === name);
            const current = after.find(({ username }) => username === name);
            assert.equal(current.ratingGames, old.ratingGames + 1);
          }
        await checkReplay(reason, teams ? names.slice(0, -1) : [names[0]], 'normal', teams);
        for (const socket of [...participants, spectator]) socket.disconnect();
      };
      await play('rating-unequal', ['host', 'watcher', 'low_rating'], [1, 1, 2], 'unequal_team_sizes');
      await play('rating-duel', ['host', 'watcher']);
      await play('rating-ffa', ['host', 'watcher', 'low_rating']);
      assert.deepEqual(
        outsideMessages.filter(
          (message) => ratingMessage(message) || [hostedChat, hostedLobbyChat].includes(message.text),
        ),
        [],
      );
      assert.deepEqual((await request('/api/admin/chat-audit')).items, originalAudit);
      assert.deepEqual((await request('/api/admin/security/events')).items, originalSecurity);
      assert.deepEqual(await readOptional('feeds.bin'), originalFeed);
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error(log);
      throw error;
    } finally {
      for (const socket of sockets) socket.disconnect();
      await browser?.close();
      if (child?.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
