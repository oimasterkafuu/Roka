// 回归测试：issue「服务端托管 Bot 有时卡着不动」根因修复。
// 场景 1（turn-1 终局）：组队模式下所有参赛者同一队伍时服务端应拒绝开局
//   （修复前：开局即首 Tick 终局，反复空转）。
// 场景 2（同名换绑冲突）：对局中同名人类连接进房不得接管 bot 令牌连接的席位
//   （修复前：tryRejoin 按用户名误换绑，bot 收不到 update 而卡死）；
//   同时校验 bot 自身断线重连与同名人类正常断线重连仍可换绑恢复。
// 场景 3（大地图权限）：只有管理员房主可以开启大地图，地图面积约为同人数、同种子标准地图的 4 倍。
// 场景 4（只剩 bot 重置房间设置）：准备阶段人类全部离开（观战席人类仍算
//   人类占用）、房间只剩 bot 时设置重置为默认值；对局进行中人类离开不触发，
//   对局结束回到准备阶段后才重置。
// 成功 exit 0，失败/超时 exit 1。全程硬上限 120 秒。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(rootDir, 'package.json'));
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');
const { chromium } = require(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');

const serverEntry = path.join(rootDir, 'dist', 'server.js');

const HARD_TIMEOUT_MS = 120_000;
const SERVER_READY_TIMEOUT_MS = 20_000;
const ROOM_TEAM = 'guardteam';
const ROOM_DUP = 'guarddup';
const ROOM_SIZE_NORMAL = 'gsznorm';
const ROOM_SIZE_LARGE = 'gszbig';
const ROOM_RESET = 'guardrst';
const ROOM_RESET_GAME = 'guardrstg';
const MAP_RESET_TOKEN = 'guard-reset-token';
const MAP_SIZE_TOKEN = 'guard-size-token';
const DUP_USER = 'guard_dup';
const USER_A = 'guard_a';
const USER_B = 'guard_b';
const ADMIN_USER = 'guard_admin';
const BOT_TOKEN = 'guard-bot-token';

const startedAt = Date.now();
const children = new Set();
const sockets = new Set();
let dataDir = null;
let finished = false;

function log(message) {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(6);
  console.log(`[test-lobby-guards ${elapsed}s] ${message}`);
}

function cleanup() {
  for (const socket of sockets) {
    try {
      socket.disconnect();
    } catch {
      // ignore
    }
  }
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  }
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function finish(code, message) {
  if (finished) {
    return;
  }
  finished = true;
  process.exitCode = code;
  cleanup();
  log(message);
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => finish(1, '收到 SIGINT，中止测试'));
setTimeout(() => finish(1, `超过硬上限 ${HARD_TIMEOUT_MS / 1000}s，判定失败`), HARD_TIMEOUT_MS).unref();

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function waitTcpReady(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error('等待服务器就绪超时'));
        } else {
          setTimeout(attempt, 200);
        }
      });
    };
    attempt();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureBuild() {
  if (fs.existsSync(serverEntry)) {
    return;
  }
  const result = spawnSync('pnpm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error('构建失败');
  }
}

async function prepareUsers(dir) {
  const { UserStore } = await import(pathToFileURL(path.join(rootDir, 'dist', 'auth-store.js')).href);
  const { ensureRuntimeEnv } = await import(pathToFileURL(path.join(rootDir, 'dist', 'runtime-env.js')).href);
  const store = new UserStore(dir);
  await store.ensureReady();
  const env = ensureRuntimeEnv();
  const sign = async (username, password) => {
    await store.register(username, password);
    const sid = await store.rotateSession(username);
    return jwt.sign({ sub: username, sid }, env.jwtSecret, { expiresIn: '1h' });
  };
  const tokens = {
    dupToken: await sign(DUP_USER, 'guard-pass-1'),
    tokenA: await sign(USER_A, 'guard-pass-2'),
    tokenB: await sign(USER_B, 'guard-pass-3'),
    adminToken: await sign(ADMIN_USER, 'guard-pass-4'),
  };
  await store.setAdmin(ADMIN_USER, true);
  return tokens;
}

/**
 * 最小房间客户端：connect 后进房，room_update 中发现自己未准备则准备。
 * 暴露收到的 init_map / update / chat_message 供断言。
 */
function createRoomClient(baseUrl, { cookie, token, room, autoReady = true, name }) {
  const socket = ioClient(baseUrl, {
    transports: ['websocket', 'polling'],
    auth: token ? { token } : undefined,
    extraHeaders: cookie ? { cookie: `auth_token=${encodeURIComponent(cookie)}` } : undefined,
    reconnection: false,
  });
  sockets.add(socket);

  const client = {
    socket,
    name,
    clientId: '',
    inits: [],
    updates: 0,
    chats: [],
    kicks: 0,
    roomUpdates: [],
    homeRooms: 0,
  };

  socket.on('set_id', (id) => {
    client.clientId = String(id || '');
    socket.emit('join_game_room', { room });
  });
  socket.on('init_map', (data) => {
    client.inits.push(data);
  });
  socket.on('update', () => {
    client.updates += 1;
  });
  socket.on('chat_message', (data) => {
    client.chats.push(String(data?.text ?? ''));
  });
  socket.on('room_kick', () => {
    client.kicks += 1;
  });
  socket.on('home_rooms', () => {
    client.homeRooms += 1;
  });
  socket.on('room_update', (data) => {
    client.roomUpdates.push(data);
    if (!autoReady || !client.clientId || !Array.isArray(data?.players) || data?.in_game) {
      return;
    }
    const self = data.players.find((player) => String(player?.sid || '') === client.clientId);
    const playing = data.players.filter((player) => Number(player.team) !== 0).length;
    if (self && !self.ready && Number(self.team) !== 0 && playing >= 2) {
      socket.emit('change_ready', { ready: true });
    }
  });
  return client;
}

function waitFor(condition, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`等待超时：${label}`));
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

function broadcastCounts(client) {
  return [client.roomUpdates.length, client.homeRooms, client.chats.length];
}

async function expectQuietCommand(client, observers, event, payload) {
  const before = observers.map(broadcastCounts);
  client.socket.emit(event, payload);
  await sleep(150);
  assert.deepEqual(
    observers.map(broadcastCounts),
    before,
    `${event} ${JSON.stringify(payload)} should be silent`,
  );
}

async function scenarioQuietLobbyCommands(baseUrl, tokenA, tokenB) {
  const room = 'guardquiet';
  const host = createRoomClient(baseUrl, { cookie: tokenA, room, autoReady: false, name: 'host' });
  const member = (client) => lastRoomUpdate(host)?.players.find(({ sid }) => sid === client.clientId);
  await waitFor(() => member(host) && host.chats.length === 1, 5000, 'host joined');
  await expectQuietCommand(host, [host], 'change_ready', { ready: true });
  assert.equal(member(host).ready, false);

  const guest = createRoomClient(baseUrl, { cookie: tokenB, room, autoReady: false, name: 'guest' });
  const observers = [host, guest];
  await waitFor(() => member(guest)?.team === 1 && host.chats.length === 2, 5000, 'guest joined');

  let before = broadcastCounts(host);
  guest.socket.emit('change_team', { team: 0 });
  await waitFor(() => member(guest)?.team === 0 && host.homeRooms > before[1], 5000, 'guest spectating');
  assert.deepEqual(
    broadcastCounts(host),
    before.map((count) => count + 1),
  );
  await expectQuietCommand(guest, observers, 'change_ready', { ready: true });
  await expectQuietCommand(host, observers, 'change_ready', { ready: true });
  await expectQuietCommand(guest, observers, 'change_team', { team: 0 });
  assert.equal(member(guest).ready, false);
  assert.equal(member(host).ready, false);

  before = broadcastCounts(host);
  guest.socket.emit('change_team', { team: 1 });
  await waitFor(() => member(guest)?.team === 1 && host.homeRooms > before[1], 5000, 'guest playing');
  assert.deepEqual(
    broadcastCounts(host),
    before.map((count) => count + 1),
  );
  await expectQuietCommand(host, observers, 'change_team', { team: 2 });

  before = broadcastCounts(host);
  host.socket.emit('change_ready', { ready: 1 });
  await waitFor(() => member(host).ready && host.homeRooms > before[1], 5000, 'host ready');
  assert.deepEqual(broadcastCounts(host), [before[0] + 1, before[1] + 1, before[2]]);
  await expectQuietCommand(host, observers, 'change_ready', { ready: true });

  before = broadcastCounts(host);
  host.socket.emit('change_ready', { ready: false });
  await waitFor(() => !member(host).ready && host.homeRooms > before[1], 5000, 'host unready');
  assert.deepEqual(broadcastCounts(host), [before[0] + 1, before[1] + 1, before[2]]);

  host.socket.disconnect();
  guest.socket.disconnect();
  log('quiet commands and real team/readiness changes passed');
}

async function scenarioSameTeam(baseUrl, tokenA, tokenB) {
  log('场景 1：组队模式全员同队应拒绝开局');
  const a = createRoomClient(baseUrl, { cookie: tokenA, room: ROOM_TEAM, autoReady: false, name: 'A' });
  await waitFor(() => a.clientId !== '', 5000, 'A 进房');
  const b = createRoomClient(baseUrl, { cookie: tokenB, room: ROOM_TEAM, autoReady: false, name: 'B' });
  await waitFor(() => b.clientId !== '', 5000, 'B 进房');

  // A 是房主：开启组队模式（两队成员此前在 FFA 规则下都被归为 team 1，开启后保持 team 1）。
  a.socket.emit('change_game_conf', { allow_team: true });
  await sleep(500);
  a.socket.emit('change_ready', { ready: true });
  b.socket.emit('change_ready', { ready: true });
  // 双方均已准备；等待足够长时间确认不会开局。
  await sleep(4000);
  if (a.inits.length > 0 || b.inits.length > 0) {
    throw new Error('全员同队时仍然开局（收到 init_map），修复无效');
  }
  if (!a.chats.some((text) => text.includes('同一队伍'))) {
    throw new Error('未收到「同一队伍」提示消息');
  }
  log('场景 1a 通过：全员同队未开局且收到提示');

  await expectQuietCommand(a, [a, b], 'change_ready', { ready: true });
  // B 换到队伍 2 后应能正常开局。
  b.socket.emit('change_team', { team: 2 });
  await waitFor(() => a.inits.length > 0 && b.inits.length > 0, 8000, '换队后开局');
  log('场景 1b 通过：调整为不同队伍后正常开局');
  a.socket.disconnect();
  b.socket.disconnect();
}

async function scenarioDuplicateName(baseUrl, dupToken, tokenB) {
  log('场景 2：同名人类连接不得接管 bot 席位');
  // bot 令牌连接（用户名 guard_dup）与人类 guard_b 开局。
  const bot = createRoomClient(baseUrl, { token: BOT_TOKEN, room: ROOM_DUP, name: 'bot' });
  await waitFor(() => bot.clientId !== '', 5000, 'bot 进房');
  const humanB = createRoomClient(baseUrl, { cookie: tokenB, room: ROOM_DUP, name: 'B' });
  await waitFor(() => humanB.clientId !== '', 5000, 'B 进房');
  await waitFor(() => bot.inits.length > 0 && humanB.inits.length > 0, 10_000, '双人对局开局');
  const botGeneral = bot.inits[0]?.general;
  if (!Array.isArray(botGeneral) || botGeneral[0] < 0) {
    throw new Error('bot 未以参赛身份收到 init_map');
  }
  log('对局已开始，bot 为参赛玩家');

  // 同名人类（guard_dup 的浏览器连接）在对局进行中进房：不得抢走 bot 的席位。
  await waitFor(() => bot.updates > 0, 5000, 'bot 收到 update');
  const humanDup = createRoomClient(baseUrl, { cookie: dupToken, room: ROOM_DUP, name: 'human-dup' });
  await waitFor(() => humanDup.clientId !== '', 5000, '同名人类进房');
  await sleep(1000);
  const dupInit = humanDup.inits[humanDup.inits.length - 1];
  if (!dupInit || !Array.isArray(dupInit.general) || dupInit.general[0] >= 0) {
    throw new Error('同名人类未以观战身份收到 init_map（疑似接管了 bot 席位）');
  }
  const observers = [bot, humanB, humanDup];
  await expectQuietCommand(bot, observers, 'change_team', { team: 0 });
  await expectQuietCommand(bot, observers, 'change_ready', { ready: true });
  humanDup.socket.emit('change_team', { team: 0 });
  await waitFor(
    () => lastRoomUpdate(bot)?.players.some(({ sid, team }) => sid === humanDup.clientId && team === 0),
    5000,
    'spectator can change next-game seat during play',
  );
  const updatesAtJoin = bot.updates;
  await sleep(2500);
  if (bot.updates <= updatesAtJoin) {
    throw new Error('同名人类进房后 bot 停止收到 update（席位被换绑）');
  }
  log('场景 2a 通过：同名人类以观战身份进房，bot 持续收到 update');
  humanDup.socket.disconnect();

  // bot 自身断线重连：同身份换绑仍应恢复参赛席位。
  const oldBotSocket = bot.socket;
  const botClientId = bot.clientId;
  oldBotSocket.disconnect();
  await sleep(800);
  const bot2 = createRoomClient(baseUrl, { token: BOT_TOKEN, room: ROOM_DUP, name: 'bot-rejoin' });
  await waitFor(() => bot2.inits.length > 0, 8000, 'bot 重连补发 init_map');
  const rejoinInit = bot2.inits[bot2.inits.length - 1];
  if (!Array.isArray(rejoinInit.general) || rejoinInit.general[0] < 0) {
    throw new Error('bot 断线重连未能恢复参赛席位');
  }
  log(`场景 2b 通过：bot 断线重连恢复席位（旧 clientId=${botClientId.slice(0, 8)}…）`);

  // 同名人类正常断线重连（对局中 B 顶号/刷新）仍应换绑恢复。
  humanB.socket.disconnect();
  await sleep(800);
  const humanB2 = createRoomClient(baseUrl, { cookie: tokenB, room: ROOM_DUP, name: 'B-rejoin' });
  await waitFor(() => humanB2.inits.length > 0, 8000, '人类 B 重连补发 init_map');
  const rejoinInitB = humanB2.inits[humanB2.inits.length - 1];
  if (!Array.isArray(rejoinInitB.general) || rejoinInitB.general[0] < 0) {
    throw new Error('人类断线重连未能恢复参赛席位');
  }
  log('场景 2c 通过：人类断线重连恢复席位');
  bot2.socket.disconnect();
  humanB2.socket.disconnect();
}

async function changeRoomConfig(client, patch) {
  const before = client.roomUpdates.length;
  client.socket.emit('change_game_conf', patch);
  await waitFor(() => client.roomUpdates.length > before, 5000, `房间设置回发 ${JSON.stringify(patch)}`);
  return lastRoomUpdate(client);
}

async function scenarioMapSize(baseUrl, tokenA, tokenB, adminToken) {
  log('场景 3：大地图权限、房主交接及开局尺寸');
  // 同人数（2 人）、同种子开两局：大地图按当前人数的标准地图比例再乘 2。
  const normalA = createRoomClient(baseUrl, {
    cookie: tokenA,
    room: ROOM_SIZE_NORMAL,
    autoReady: false,
    name: 'N-A',
  });
  await waitFor(() => normalA.clientId !== '', 5000, '标准房 A 进房');
  const normalB = createRoomClient(baseUrl, {
    cookie: tokenB,
    room: ROOM_SIZE_NORMAL,
    autoReady: false,
    name: 'N-B',
  });
  await waitFor(() => lastRoomUpdate(normalB)?.players.length === 2, 5000, '标准房 B 进房');
  assert.equal(lastRoomUpdate(normalA).players[0].sid, normalA.clientId);
  for (const requestedSize of ['large', ['large'], 'Large', ' large ', null]) {
    const update = await changeRoomConfig(normalA, { map_size: requestedSize, speed: 2, isAdmin: true });
    assert.equal(update.map_size, 'normal');
    assert.equal(update.speed, 1);
  }
  assert.ok(normalA.chats.some((text) => text.includes('仅管理员可以开启大地图。')));
  const adminGuest = createRoomClient(baseUrl, {
    cookie: adminToken,
    room: ROOM_SIZE_NORMAL,
    autoReady: false,
    name: 'N-admin-guest',
  });
  await waitFor(() => lastRoomUpdate(adminGuest)?.players.length === 3, 5000, '管理员作为非房主进房');
  const adminDenied = await changeRoomConfig(adminGuest, { map_size: 'large', speed: 2 });
  assert.equal(adminDenied.map_size, 'normal');
  assert.equal(adminDenied.speed, 1);
  adminGuest.socket.disconnect();
  await waitFor(() => lastRoomUpdate(normalA)?.players.length === 2, 5000, '管理员离开标准房');
  assert.equal((await changeRoomConfig(normalA, { map_token: MAP_SIZE_TOKEN })).map_token, MAP_SIZE_TOKEN);
  normalA.socket.emit('change_ready', { ready: true });
  normalB.socket.emit('change_ready', { ready: true });
  await waitFor(() => normalA.inits.length > 0 && normalB.inits.length > 0, 8000, '标准房开局');

  const largeA = createRoomClient(baseUrl, {
    cookie: adminToken,
    room: ROOM_SIZE_LARGE,
    autoReady: false,
    name: 'L-A',
  });
  await waitFor(() => largeA.clientId !== '', 5000, '大地图房 A 进房');
  const largeB = createRoomClient(baseUrl, {
    cookie: tokenB,
    room: ROOM_SIZE_LARGE,
    autoReady: false,
    name: 'L-B',
  });
  await waitFor(() => lastRoomUpdate(largeB)?.players.length === 2, 5000, '大地图房 B 进房');
  assert.equal((await changeRoomConfig(largeA, { map_size: 'large' })).map_size, 'large');
  const guestDenied = await changeRoomConfig(largeB, { map_size: 'normal', speed: 2 });
  assert.equal(guestDenied.map_size, 'large');
  assert.equal(guestDenied.speed, 1);
  assert.equal((await changeRoomConfig(largeA, { map_size: 'normal' })).map_size, 'normal');
  const largeConfig = await changeRoomConfig(largeA, { map_size: 'large', map_token: MAP_SIZE_TOKEN });
  assert.equal(largeConfig.map_size, 'large');
  assert.equal(largeConfig.map_token, MAP_SIZE_TOKEN);
  largeA.socket.emit('change_ready', { ready: true });
  largeB.socket.emit('change_ready', { ready: true });
  await waitFor(() => largeA.inits.length > 0 && largeB.inits.length > 0, 8000, '大地图房开局');

  const normalInit = normalA.inits[0];
  const largeInit = largeA.inits[0];
  const normalArea = normalInit.n * normalInit.m;
  const largeArea = largeInit.n * largeInit.m;
  const ratio = largeArea / normalArea;
  log(
    `标准图 ${normalInit.n}x${normalInit.m}=${normalArea}，大地图 ${largeInit.n}x${largeInit.m}=${largeArea}，面积比 ${ratio.toFixed(2)}`,
  );
  const heightRatio = largeInit.n / normalInit.n;
  const widthRatio = largeInit.m / normalInit.m;
  if (!(heightRatio >= 1.8 && heightRatio <= 2.2 && widthRatio >= 1.8 && widthRatio <= 2.2)) {
    throw new Error(
      `大地图长宽比 ${heightRatio.toFixed(2)}x${widthRatio.toFixed(2)} 不在预期范围 [1.8, 2.2] 内`,
    );
  }
  if (!(ratio >= 3.2 && ratio <= 4.8)) {
    throw new Error(`大地图面积比 ${ratio.toFixed(2)} 不在预期范围 [3.2, 4.8] 内`);
  }
  log('场景 3 通过：大地图按当前人数的标准尺寸放大约 2 倍');
  for (const client of [normalA, normalB, largeA, largeB]) {
    client.socket.disconnect();
  }

  const room = 'gszhandoff';
  const outgoing = createRoomClient(baseUrl, { cookie: adminToken, room, autoReady: false, name: 'L-out' });
  await waitFor(() => lastRoomUpdate(outgoing)?.players.length === 1, 5000, '管理员创建交接房间');
  assert.equal((await changeRoomConfig(outgoing, { map_size: 'large' })).map_size, 'large');
  const successor = createRoomClient(baseUrl, { cookie: tokenA, room, autoReady: false, name: 'L-next' });
  await waitFor(() => lastRoomUpdate(successor)?.players.length === 2, 5000, '普通成员进入交接房间');
  outgoing.socket.disconnect();
  await waitFor(
    () => lastRoomUpdate(successor)?.players[0]?.sid === successor.clientId,
    5000,
    '普通成员接任房主',
  );
  assert.equal(lastRoomUpdate(successor).map_size, 'large');
  const inheritedConfig = await changeRoomConfig(successor, { map_token: MAP_SIZE_TOKEN });
  assert.equal(inheritedConfig.map_token, MAP_SIZE_TOKEN);
  assert.equal(inheritedConfig.map_size, 'large');
  const opponent = createRoomClient(baseUrl, { cookie: tokenB, room, autoReady: false, name: 'L-opp' });
  await waitFor(() => lastRoomUpdate(opponent)?.players.length === 2, 5000, '普通对手进入交接房间');
  successor.socket.emit('change_ready', { ready: true });
  opponent.socket.emit('change_ready', { ready: true });
  await waitFor(() => successor.inits.length > 0 && opponent.inits.length > 0, 8000, '交接房间实际开局');
  assert.equal(lastRoomUpdate(successor).map_size, 'normal');
  assert.equal(successor.inits[0].n, normalInit.n);
  assert.equal(successor.inits[0].m, normalInit.m);
  successor.socket.disconnect();
  opponent.socket.disconnect();
  log('场景 3 通过：普通房主继承大地图设置后实际开局使用标准尺寸');
}

function lastRoomUpdate(client) {
  return client.roomUpdates[client.roomUpdates.length - 1];
}

async function scenarioMapSizeBrowser(baseUrl, tokenA, adminToken, dupToken) {
  const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ['--no-sandbox'],
  });
  const tabs = '#tabs-map-size';
  const assertControls = async (page, isAdmin) => {
    const standard = page.locator(tabs).getByText('标准', { exact: true });
    await standard.waitFor({ state: 'visible' });
    for (const control of [
      page.locator(tabs).getByText('大地图', { exact: true }),
      page.getByText('地图面积约为标准地图的 4 倍。', { exact: true }),
    ]) {
      assert.equal(await control.isVisible(), isAdmin);
      assert.equal(await control.evaluate((element) => element.hidden), !isAdmin);
      assert.equal(await control.evaluate((element) => element.getClientRects().length > 0), isAdmin);
    }
    const layout = await page.locator(tabs).evaluate((group) => {
      const bounds = group.getBoundingClientRect();
      const menu = group.closest('#menu');
      const { left, right } = menu.getBoundingClientRect();
      return {
        width: bounds.width,
        left: bounds.left,
        right: bounds.right,
        menuLeft: left,
        menuRight: right,
      };
    });
    assert.ok(
      layout.width > 0 && layout.left >= layout.menuLeft && layout.right <= layout.menuRight,
      `地图大小控件应该完整显示在房间设置内 ${JSON.stringify(layout)}`,
    );
  };
  const reconnect = async (page) => {
    await page.evaluate(() => {
      const previousId = client_id;
      window.rejoinedRoom = null;
      const onUpdate = (data) => {
        if (client_id === previousId || !data.players.some((player) => player.sid === client_id)) return;
        window.rejoinedRoom = data;
        socket.off('room_update', onUpdate);
      };
      socket.on('room_update', onUpdate);
      socket.io.engine.close();
    });
    await page.waitForFunction(() => Boolean(window.rejoinedRoom));
    return page.evaluate(() => window.rejoinedRoom);
  };

  try {
    for (const { width, height, cookie, username } of [
      { width: 1280, height: 900, cookie: adminToken, username: ADMIN_USER },
      { width: 390, height: 844, cookie: dupToken, username: DUP_USER },
    ]) {
      const join = async (authToken, name) => {
        const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
        await context.addInitScript(() => localStorage.setItem('roka_notify_prompt_shown', '1'));
        await context.addCookies([{ name: 'auth_token', value: authToken, url: baseUrl }]);
        const page = await context.newPage();
        const profileGate = Promise.withResolvers();
        await page.route('**/api/auth/me', async (route) => {
          await profileGate.promise;
          await route.continue();
        });
        try {
          await page.goto(`${baseUrl}/games/gszui${width}`, { waitUntil: 'domcontentloaded' });
          await assertControls(page, false);
        } finally {
          profileGate.resolve();
        }
        await page.waitForFunction((expected) => account_name === expected && Boolean(client_id), name);
        return { context, page };
      };

      const admin = await join(cookie, username);
      await assertControls(admin.page, true);
      const regular = await join(tokenA, USER_A);
      await regular.page.locator(`${tabs}[data-readonly="1"]`).waitFor();
      await assertControls(regular.page, false);

      for (const label of ['大地图', '标准', '大地图']) {
        await admin.page.locator(tabs).getByText(label, { exact: true }).click();
        await regular.page.waitForFunction((expected) => getTabVal('map-size') === expected, label);
        await assertControls(regular.page, false);
      }

      assert.equal((await reconnect(regular.page)).map_size, 'large');
      await regular.page.locator(`${tabs}[data-readonly="1"]`).waitFor();
      await assertControls(regular.page, false);
      await regular.context.close();
      await reconnect(admin.page);
      await assertControls(admin.page, true);
      await admin.context.close();
      log(`浏览器回归通过：${width}×${height}，${username} 和普通用户的权限显隐、同步、重连及布局`);
    }
  } finally {
    await browser.close();
  }
}

async function scenarioResetWhenOnlyBots(baseUrl, adminToken, tokenB) {
  log('场景 4：只剩 bot 时房间设置重置为默认值');
  // 人类先进房占据房主位（第三方 bot 令牌先进房时房主是 bot，
  // 只有服务端托管 bot 才永远排在普通成员之后）。
  const a = createRoomClient(baseUrl, {
    cookie: adminToken,
    room: ROOM_RESET,
    autoReady: false,
    name: 'rst-A',
  });
  await waitFor(() => a.clientId !== '', 5000, 'A 进房');
  const bot = createRoomClient(baseUrl, {
    token: BOT_TOKEN,
    room: ROOM_RESET,
    autoReady: false,
    name: 'rst-bot',
  });
  await waitFor(() => bot.clientId !== '', 5000, 'bot 进房');

  // A 是房主：改一组非默认设置（bot 房迷雾强制关闭，不在此列）。
  a.socket.emit('change_game_conf', { map_mode: 'mega_random' });
  await waitFor(
    () => [a, bot].every((client) => lastRoomUpdate(client)?.map_mode === 'mega_random'),
    5000,
    '超级随机广播给房主和另一连接',
  );
  a.socket.emit('change_game_conf', {
    speed: 2,
    allow_team: true,
    map_mode: 'mega_random',
    map_size: 'large',
    map_token: MAP_RESET_TOKEN,
  });
  await waitFor(
    () => {
      const update = lastRoomUpdate(a);
      return (
        update?.speed === 2 &&
        update.map_mode === 'mega_random' &&
        update.map_size === 'large' &&
        update.map_token === MAP_RESET_TOKEN
      );
    },
    5000,
    '自定义设置生效',
  );
  log('自定义设置已生效（speed=2 / mega_random / large / allow_team）');

  // 边界：观战席的人类仍算人类占用——A 离开后 B 还在，不触发重置。
  const b = createRoomClient(baseUrl, { cookie: tokenB, room: ROOM_RESET, autoReady: false, name: 'rst-B' });
  await waitFor(() => b.clientId !== '', 5000, 'B 进房');
  b.socket.emit('change_team', { team: 0 });
  await waitFor(
    () => {
      const update = lastRoomUpdate(b);
      const self = update?.players?.find((player) => String(player?.sid || '') === b.clientId);
      return self && Number(self.team) === 0;
    },
    5000,
    'B 切换到观战席',
  );
  a.socket.disconnect();
  await sleep(1000);
  const afterHostLeft = lastRoomUpdate(bot);
  if (!afterHostLeft || afterHostLeft.speed !== 2 || afterHostLeft.map_mode !== 'mega_random') {
    throw new Error('房主离开但观战人类仍在时设置被重置（应保留自定义设置）');
  }
  log('场景 4a 通过：观战人类仍在房时不触发重置');

  // B 也离开：房间只剩 bot，设置应重置为新建房间默认值。
  b.socket.disconnect();
  await waitFor(
    () => {
      const update = lastRoomUpdate(bot);
      return update && update.speed === 1 && update.players?.length === 1;
    },
    5000,
    '只剩 bot 后设置重置',
  );
  const reset = lastRoomUpdate(bot);
  if (
    reset.map_mode !== 'random' ||
    reset.map_size !== 'normal' ||
    reset.allow_team !== false ||
    reset.fog_mode !== 'visible'
  ) {
    throw new Error(`重置后的设置不是默认值：${JSON.stringify(reset)}`);
  }
  assert.equal(reset.map_token, '', '只剩 Bot 时的默认种子留空');
  assert.equal(reset.map_token_custom, false);
  if (reset.players[0]?.bot !== true) {
    throw new Error('重置后房间内应只剩 bot 成员');
  }
  log('场景 4b 通过：只剩 bot 时设置重置为默认值（种子留空）');
  bot.socket.disconnect();
}

async function scenarioNoResetDuringGame(baseUrl, tokenA) {
  log('场景 5：对局进行中人类离开不触发重置，对局结束后才重置');
  const a = createRoomClient(baseUrl, {
    cookie: tokenA,
    room: ROOM_RESET_GAME,
    autoReady: false,
    name: 'rstg-A',
  });
  await waitFor(() => a.clientId !== '', 5000, 'A 进房');
  const bot = createRoomClient(baseUrl, {
    token: BOT_TOKEN,
    room: ROOM_RESET_GAME,
    autoReady: false,
    name: 'rstg-bot',
  });
  await waitFor(() => bot.clientId !== '', 5000, 'bot 进房');

  a.socket.emit('change_game_conf', { speed: 2, map_mode: 'maze' });
  await waitFor(
    () => {
      const update = lastRoomUpdate(a);
      return update && update.speed === 2 && update.map_mode === 'maze';
    },
    5000,
    '自定义设置生效',
  );
  a.socket.emit('change_ready', { ready: true });
  bot.socket.emit('change_ready', { ready: true });
  await waitFor(() => bot.inits.length > 0 && a.inits.length > 0, 10_000, '双人对局开局');

  // 对局进行中人类断开：走 10 秒宽限期，期间不触发重置（对局中本来就不会有
  // 人员移出；宽限到期移出成员时 resetLobbyConfigIfOnlyBots 也会因对局未结束而跳过）。
  a.socket.disconnect();
  await sleep(2000);
  const duringGame = lastRoomUpdate(bot);
  if (!duringGame || duringGame.speed !== 2 || duringGame.map_mode !== 'maze') {
    throw new Error('对局进行中人类离开后设置被重置（应保持不变）');
  }
  log('场景 5a 通过：对局进行中不触发重置');

  // 人类宽限期到期按挂机投降后 bot 获胜，对局结束回到准备阶段：
  // 房间只剩 bot，此时设置应被重置。
  await waitFor(
    () => {
      const update = lastRoomUpdate(bot);
      return update && update.in_game === false && update.speed === 1 && update.players?.length === 1;
    },
    30_000,
    '对局结束后设置重置',
  );
  const ended = lastRoomUpdate(bot);
  if (ended.map_mode !== 'random') {
    throw new Error(`对局结束后重置不彻底：${JSON.stringify(ended)}`);
  }
  log('场景 5b 通过：对局结束回到准备阶段后设置重置为默认值');
  bot.socket.disconnect();
}

async function scenarioRoomSeed(baseUrl, tokenA, tokenB) {
  const { GameEngine } = await import('../dist/game-engine.js');
  const { decodeRpl } = await import('../dist/rpl.js');
  const room = 'guardseed';
  const connect = (cookie, name) => createRoomClient(baseUrl, { cookie, room, autoReady: false, name });
  const assertSeed = (update, token, label) => {
    assert.equal(update.map_token, token, label);
    assert.equal(update.map_token_custom, token !== '', label);
  };
  const host = connect(tokenA, 'seed-host');
  await waitFor(() => lastRoomUpdate(host)?.players.length === 1, 5000, '新建种子测试房间');
  assertSeed(lastRoomUpdate(host), '', '新建随机房间');

  async function joinGuest() {
    const guest = connect(tokenB, 'seed-guest');
    await waitFor(
      () => [host, guest].every((client) => lastRoomUpdate(client)?.players.length === 2),
      5000,
      '普通成员进房',
    );
    assertSeed(lastRoomUpdate(host), '', '成员加入后的房主广播');
    assertSeed(lastRoomUpdate(guest), '', '成员加入后的成员广播');
    return guest;
  }

  const departingGuest = await joinGuest();
  departingGuest.socket.disconnect();
  await waitFor(() => lastRoomUpdate(host)?.players.length === 1, 5000, '普通成员离房');
  assertSeed(lastRoomUpdate(host), '', '成员离开后的房主广播');
  const guest = await joinGuest();
  const clients = [host, guest];

  host.socket.emit('change_game_conf', { fog_mode: 'visible', speed: 4 });
  await waitFor(
    () => clients.every((client) => lastRoomUpdate(client)?.fog_mode === 'visible'),
    5000,
    '房间设置修改',
  );
  for (const client of clients) assertSeed(lastRoomUpdate(client), '', '无关设置修改不生成种子');

  async function playAndCheckReplay(seed) {
    const updateOffsets = clients.map((client) => client.roomUpdates.length);
    let live;
    let replayId;
    const onUpdate = (update) => {
      if (update.turn === 0 && !update.game_end) live = update;
      if (update.replay) replayId = update.replay;
    };
    host.socket.on('update', onUpdate);
    try {
      for (const client of clients) client.socket.emit('change_ready', { ready: true });
      await waitFor(() => live, 10_000, '实时初始棋盘');
      guest.socket.emit('surrender');
      await waitFor(
        () => replayId && clients.every((client) => lastRoomUpdate(client)?.in_game === false),
        10_000,
        '终局回放和回房广播',
      );
      for (const [index, client] of clients.entries()) {
        const updates = client.roomUpdates.slice(updateOffsets[index]);
        assert.ok(
          updates.some((update) => update.in_game),
          '收到正式开局的房间状态',
        );
        for (const update of updates) assertSeed(update, seed, '对局开始和结束后的房间种子状态');
      }

      const response = await fetch(`${baseUrl}/api/downloadreplay/${encodeURIComponent(replayId)}`);
      assert.equal(response.status, 200);
      const archive = await decodeRpl(Buffer.from(await response.arrayBuffer()));
      assert.equal(archive.version, 'RKL1');
      if (seed) assert.equal(archive.meta.map_token, seed);
      else assert.match(archive.meta.map_token, /^[0-9a-f]{32}$/, '正式开局生成随机种子');
      const { initial } = await GameEngine.buildReplayFromActions(archive);
      assert.equal(live.is_diff, false);
      for (const key of ['grid_type', 'army_cnt', 'isolated']) {
        assert.deepEqual(Array.from(initial[key]), live[key], `回放种子还原实时初始 ${key}`);
      }
    } finally {
      host.socket.off('update', onUpdate);
    }
  }

  await playAndCheckReplay('');

  const customSeed = 'guard-seed-0123456789-abcdefghij';
  host.socket.emit('change_game_conf', { map_token: `  ${customSeed}-ignored  ` });
  await waitFor(
    () => clients.every((client) => lastRoomUpdate(client)?.map_token_custom === true),
    5000,
    '自定义种子广播',
  );
  for (const client of clients) assertSeed(lastRoomUpdate(client), customSeed, '规范化自定义种子');
  await playAndCheckReplay(customSeed);

  host.socket.emit('change_game_conf', { map_token: '   ' });
  await waitFor(
    () => clients.every((client) => lastRoomUpdate(client)?.map_token_custom === false),
    5000,
    '清空自定义种子',
  );
  for (const client of clients) assertSeed(lastRoomUpdate(client), '', '清空后恢复随机且不提前生成');
  for (const client of clients) client.socket.disconnect();
  log('种子回归通过：准备阶段留空、自定义种子归一化并保留、随机和自定义开局均可从 RKL1 重建');
}

async function main() {
  ensureBuild();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roka-test-lobby-guards-'));
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  log(`临时数据目录：${dataDir}，端口：${port}`);

  const { dupToken, tokenA, tokenB, adminToken } = await prepareUsers(dataDir);

  const server = spawn(process.execPath, [serverEntry, '--port', String(port)], {
    cwd: rootDir,
    env: {
      ...process.env,
      ROKA_DATA_DIR: dataDir,
      ROKA_BOT_TOKENS: `${BOT_TOKEN}:${DUP_USER}`,
      ROKA_STATIC_CDN: '0',
    },
  });
  children.add(server);
  server.stderr.on('data', (chunk) => log(`服务器 stderr: ${String(chunk).trim()}`));

  await waitTcpReady(port, SERVER_READY_TIMEOUT_MS);
  log('服务器已就绪');

  await scenarioMapSizeBrowser(baseUrl, tokenA, adminToken, dupToken);
  await scenarioQuietLobbyCommands(baseUrl, tokenA, tokenB);
  await scenarioSameTeam(baseUrl, tokenA, tokenB);
  await scenarioDuplicateName(baseUrl, dupToken, tokenB);
  await scenarioMapSize(baseUrl, tokenA, tokenB, adminToken);
  await scenarioResetWhenOnlyBots(baseUrl, adminToken, tokenB);
  await scenarioNoResetDuringGame(baseUrl, tokenA);
  await scenarioRoomSeed(baseUrl, tokenA, tokenB);

  finish(0, '全部回归场景通过');
}

main().catch((error) => finish(1, `测试失败：${error.stack || error.message}`));
