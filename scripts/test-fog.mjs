// 迷雾远征（issue #27）冒烟测试：
// 1) 临时数据目录 + 随机端口启动 dist/server.js，注册 4 个合成用户；
// 2) 默认正常模式：双人对局开始后校验
//    客户端合并后的局面满足迷雾不变量——
//    a. update 帧携带 fog 数组（全量帧长度 n*m）；
//    b. fog=1 的格子只显示自然地形或最后所见建筑（无兵力），fog=2 仍为 200；
//    c. 己方主城格 fog=0；当前可见范围内只显示实时主城；
// 3) 对照房间：已探索只有 0/1；全部可视不携带 fog 字段。
// 4) 观战视角：真实 update()/render() 覆盖全图→队伍 1→队伍 2→全图及后续差分；
//    dead 成员 tabs 排除与失效选中回退；淘汰队伍自动/手动回退全图且不泄露存活空视野。
// 5) Bot 房间（issue #51）：bot 进房后迷雾被强制关闭，且房主再次开启请求被拒绝。
// 成功 exit 0，失败/超时 exit 1。全程硬上限 90 秒。

import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(rootDir, 'package.json'));
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');

async function testLiveBrowser(baseUrl, tokens, mode) {
  const { chromium } = require(process.env.ROKA_PLAYWRIGHT_MODULE || 'playwright');
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  const errors = [];
  try {
    const pages = [];
    for (const [index, width] of [1440, 390].entries()) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      pages.push(page);
      await page.context().addCookies([{ name: 'auth_token', value: tokens[index], url: baseUrl }]);
      await page.addInitScript(() => localStorage.setItem('roka_notify_prompt_shown', '1'));
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`${baseUrl}/games/ui-${mode}`);
      await page.locator('#tabs-fog-mode').waitFor({ state: 'visible' });
      await page.waitForFunction(() => self_team > 0, null, { timeout: 5000 });
      assert.deepEqual(await page.locator('#tabs-fog-mode .inline-button').allTextContents(), [
        '正常',
        '已探索',
        '全部可视',
      ]);
      assert.equal(await page.locator('#tabs-fog-mode input').inputValue(), '正常');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
    if (mode === 'explored') {
      await pages[0].locator('#tabs-fog-mode .inline-button:not(.readonly)').nth(1).click();
      for (const page of pages) {
        await page.waitForFunction(
          () => document.querySelector('#tabs-fog-mode input').value === '已探索',
          null,
          { timeout: 5000 },
        );
      }
    }
    for (const page of pages) await page.evaluate(() => socket.emit('change_ready', { ready: true }));
    for (const page of pages) {
      const cell = page
        .locator(mode === 'normal' ? '#map td.fog-unexplored' : '#map td.mountain.fog, #map td.swamp.fog')
        .first();
      await cell.waitFor({ state: 'attached' });
      const styles = await cell.evaluate((element) => [
        getComputedStyle(element).backgroundColor,
        getComputedStyle(element).backgroundImage,
        element.textContent,
        getComputedStyle(element).boxShadow,
      ]);
      assert.equal(styles[2], '');
      const swampStyles = await page.evaluate(() => {
        const table = document.createElement('table');
        const row = table.insertRow();
        const cells = ['swamp', 'c1 swamp', 'swamp fog'].map((className) => {
          const cell = row.insertCell();
          cell.className = className;
          return cell;
        });
        document.querySelector('#map').append(table);
        const styles = cells.map((element) => {
          const computed = getComputedStyle(element);
          return { backgroundColor: computed.backgroundColor, boxShadow: computed.boxShadow };
        });
        table.remove();
        return styles;
      });
      assert.notEqual(swampStyles[0].backgroundColor, 'rgb(128, 128, 128)');
      assert.notEqual(swampStyles[1].backgroundColor, 'rgb(128, 128, 128)');
      assert.match(swampStyles[2].boxShadow, /rgba\(0, 0, 0, 0\.32\)/);
      if (mode === 'normal') assert.deepEqual(styles.slice(0, 2), ['rgb(85, 85, 85)', 'none']);
      else {
        assert.notEqual(styles[1], 'none');
        assert.match(styles[3], /rgba\(0, 0, 0, 0\.32\)/);
      }
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        page.viewportSize().width,
      );
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
  log(`Chromium 1440/390：真实房间三态顺序、默认项与 ${mode} 地图样式通过`);
}

const serverEntry = path.join(rootDir, 'dist', 'server.js');

const HARD_TIMEOUT_MS = 90_000;
const SERVER_READY_TIMEOUT_MS = 20_000;
const ROOM_FOG = 'fogroom';
const ROOM_PLAIN = 'plainroom';
const ROOM_BOT = 'botroom';
const BOT_TOKEN = 'test-token-fog';

const startedAt = Date.now();
const children = new Set();
const sockets = new Set();
let dataDir = null;
let finished = false;

function log(message) {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(6);
  console.log(`[test-fog ${elapsed}s] ${message}`);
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

async function signUser(store, jwtSecret, username, password) {
  await store.register(username, password);
  const sid = await store.rotateSession(username);
  return jwt.sign({ sub: username, sid }, jwtSecret, { expiresIn: '1h' });
}

const renderUpdateSource = fs.readFileSync(path.join(rootDir, 'static', 'main', 'render-update.js'), 'utf8');
const roomControlsSource = fs.readFileSync(path.join(rootDir, 'static', 'main', 'room-controls.js'), 'utf8');

function createBrowserRenderer(n, m, multiLine) {
  const cells = Array.from({ length: n }, () =>
    Array.from({ length: m }, () => ({ className: '', innerHTML: '' })),
  );
  const elements = new Map();
  const statusChildren = Array.from({ length: 7 }, () => ({}));
  const statusRoot = { children: [{ children: statusChildren }] };
  const documentStub = {
    getElementById() {
      return { style: { setProperty() {}, removeProperty() {} } };
    },
  };
  function wrap(list) {
    const api = {
      0: list[0],
      length: list.length,
      css(name, value) {
        for (const element of list) {
          element.style ||= {};
          if (typeof name === 'object') Object.assign(element.style, name);
          else if (typeof value !== 'undefined') element.style[name] = value;
        }
        return typeof value === 'undefined' && typeof name === 'string' ? list[0]?.style?.[name] : api;
      },
      html(value) {
        if (typeof value === 'undefined') return list[0]?.innerHTML;
        for (const element of list) element.innerHTML = value;
        return api;
      },
      addClass(name) {
        for (const element of list) element.className = `${element.className || ''} ${name}`.trim();
        return api;
      },
      removeClass(name) {
        for (const element of list) {
          element.className = String(element.className || '')
            .split(/\s+/)
            .filter((item) => item && item !== name)
            .join(' ');
        }
        return api;
      },
      children() {
        return wrap(list.flatMap((element) => element.children || []));
      },
    };
    return api;
  }
  function $(selector) {
    if (typeof selector === 'object') return wrap([selector]);
    if (!elements.has(selector)) {
      elements.set(selector, selector === '#status-alert' ? statusRoot : { style: {} });
    }
    return wrap([elements.get(selector)]);
  }
  const context = vm.createContext({
    $,
    document: documentStub,
    console,
    n,
    m,
    scale: 3,
    player: 0,
    selx: -1,
    sely: -1,
    selt: 1,
    route: [],
    have_route: Array.from({ length: 4 }, () => Array.from({ length: n }, () => Array(m).fill(false))),
    have_build: Array.from({ length: n }, () => Array(m).fill('')),
    grid_type: Array.from({ length: n }, () => Array(m)),
    army_cnt: Array.from({ length: n }, () => Array(m)),
    isolated: Array.from({ length: n }, () => Array(m).fill(0)),
    fog: Array.from({ length: n }, () => Array(m).fill(0)),
    fog_color: null,
    cell_elems: cells,
    extra_selected_cells: [],
    control_group_labels: new Map(),
    cell_html: Array.from({ length: n }, () => Array(m).fill('')),
    dire_class: ['arrow_u', 'arrow_d', 'arrow_l', 'arrow_r'],
    dire_char: ['↑', '↓', '←', '→'],
    is_replay: false,
    match_multi_line: multiLine === true,
    replay_id: null,
    client_id: 'spectator',
    game_ended: false,
    lost: false,
    lb_lock_digits: { army: 0, land: 0 },
    LB_LOCK_DIGITS_MAX: 6,
    match_has_fog: false,
    setRoomTopLeftVisible() {},
    anyRouteQueued: () => false,
    armyCountShrinkClass: () => '',
    usernameEnsureColors() {},
    usernameLinkHtml: (name) => String(name),
    htmlescape: String,
    fogObserverView: () => false,
    fogTeamGame: () => false,
    fogDisplayName: (name) => name,
    refreshSpectateViewTabs() {},
    clearAllRoutes() {},
    hideSurrenderAlert() {},
    refreshSpectateMode() {},
  });
  vm.runInContext(renderUpdateSource, context, { filename: 'static/main/render-update.js' });
  return {
    update(data) {
      context.update(data);
      const map = elements.get('#map');
      assert.notEqual(map?.style?.display, 'none', '真实 render() 不应隐藏地图');
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < m; j++) {
          assert.match(cells[i][j].className, /^s3(?: |$)/, `格子 ${i},${j} 应有有效渲染 class`);
          assert.equal(typeof cells[i][j].innerHTML, 'string', `格子 ${i},${j} 应完成内容渲染`);
        }
      }
    },
    flat(key) {
      if (key === 'fog_color') return Array.from(context.fog_color ?? new Uint8Array(n * m));
      return context[key].flat();
    },
    cells,
  };
}

function assertBrowserBoard(client, label) {
  if (client.browserError) throw client.browserError;
  assert(client.browser, `${client.name}：缺少真实客户端渲染器`);
  for (const key of ['grid_type', 'army_cnt', 'fog', 'fog_color']) {
    assert.deepEqual(
      client.browser.flat(key),
      client.board[key],
      `${client.name}：${label} 后 ${key} 合并结果不一致`,
    );
  }
  assert.equal(
    client.browser.flat('grid_type').length,
    client.n * client.m,
    `${client.name}：${label} 后棋盘长度无效`,
  );
  assert(
    client.browser.cells.flat().some((cell) => /(?:^| )c\d+(?: |$)/.test(cell.className)),
    `${client.name}：${label} 后渲染结果没有任何领地`,
  );
}

function testSpectateViewTabs() {
  const section = { style: {} };
  const tabs = {
    children: [{ value: '全图' }, { innerHTML: '全图' }],
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1);
    },
    get lastChild() {
      return this.children[this.children.length - 1];
    },
  };
  const emitted = [];
  const documentStub = {};
  function wrap(list) {
    const api = {
      0: list[0],
      length: list.length,
      css(name, value) {
        for (const element of list) {
          element.style ||= {};
          element.style[name] = value;
        }
        return api;
      },
      attr(name, value) {
        if (typeof value === 'undefined') return list[0]?.[name];
        for (const element of list) element[name] = value;
        return api;
      },
      val(value) {
        if (typeof value === 'undefined') return list[0]?.value;
        for (const element of list) element.value = value;
        return api;
      },
      html(value) {
        if (typeof value === 'undefined') return list[0]?.innerHTML;
        for (const element of list) element.innerHTML = value;
        return api;
      },
      text(value) {
        for (const element of list) element.innerHTML = String(value);
        return api;
      },
      append(child) {
        for (const element of list) element.children.push(child[0]);
        return api;
      },
      on() {
        return api;
      },
      ready() {
        return api;
      },
    };
    return api;
  }
  function $(selector) {
    if (selector === documentStub) return wrap([documentStub]);
    if (selector === '#spectate-view-section') return wrap([section]);
    if (selector === '#tabs-spectate-view') return wrap([tabs]);
    if (typeof selector === 'object') return wrap([selector]);
    if (typeof selector === 'string' && selector.startsWith('<')) return wrap([{ children: [] }]);
    throw new Error(`观战 tabs 测试不支持的选择器：${selector}`);
  }
  const context = vm.createContext({
    $,
    document: documentStub,
    window: { setInterval() {} },
    _: { debounce: (fn) => fn },
    socket: { emit: (event, data) => emitted.push({ event, data }) },
    is_replay: false,
    in_game: true,
    game_ended: false,
    match_has_fog: true,
    player: 0,
    self_team: 0,
    spectate_view_team: 2,
    max_teams: 16,
    htmlescape: String,
    fogTeamGame(entries) {
      const counts = {};
      for (const entry of entries) {
        counts[entry.team] = (counts[entry.team] || 0) + 1;
        if (counts[entry.team] >= 2) return true;
      }
      return false;
    },
    fogDisplayName: (uid, team, teamGame) => (teamGame ? `队伍 ${team}` : uid),
  });
  vm.runInContext(roomControlsSource, context, { filename: 'static/main/room-controls.js' });
  const alive = [
    { uid: 'alice', team: 1, class_: '' },
    { uid: 'bob', team: 2, class_: '' },
  ];
  context.refreshSpectateViewTabs(alive);
  assert.deepEqual(Array.from(context.spectate_view_labels), ['alice', 'bob'], '存活成员应生成视角 tabs');
  context.refreshSpectateViewTabs([alive[0], { ...alive[1], class_: 'dead' }]);
  assert.deepEqual(Array.from(context.spectate_view_labels), ['alice'], 'dead 成员不得保留视角 tab');
  assert.equal(context.spectate_view_team, 0, '当前选中队伍失效后应复位全图');
  assert.equal(emitted.at(-1)?.event, 'spectate_view', '失效视角应通知服务端');
  assert.equal(emitted.at(-1)?.data?.team, 0, '失效视角应通知服务端回全图');
  assert.equal(tabs.children[0].value, '全图', '失效视角的 tab 选中态应回全图');

  emitted.length = 0;
  context.spectate_view_team = 2;
  context.refreshSpectateViewTabs([
    alive[0],
    { ...alive[1], class_: 'dead' },
    { uid: 'carol', team: 2, class_: '' },
  ]);
  assert(context.spectate_view_labels.includes('carol'), '同队仍有存活成员时应保留队伍视角');
  assert.equal(context.spectate_view_team, 2, '同队仍有存活成员时不得误回全图');
  assert.equal(emitted.length, 0, '有效队伍视角不应触发额外回退');
}

/**
 * 最小对局客户端：进房自动准备；像前端一样合并 update 帧
 * （全量/差分），把合并后的最新局面快照存到 client.board 供断言。
 */
function createGameClient(baseUrl, { cookie, room, name, autoReady = true, botToken, browser = false }) {
  const socket = ioClient(baseUrl, {
    transports: ['websocket', 'polling'],
    extraHeaders: cookie ? { cookie: `auth_token=${encodeURIComponent(cookie)}` } : undefined,
    auth: botToken ? { token: botToken } : undefined,
    reconnection: false,
  });
  sockets.add(socket);

  const client = {
    socket,
    name,
    clientId: '',
    n: 0,
    m: 0,
    general: [-1, -1],
    board: null, // { grid_type, army_cnt, fog, fogFieldSeen, fogFieldAbsent }
    frames: 0,
    updates: [],
  };

  socket.on('set_id', (id) => {
    client.clientId = String(id || '');
    socket.emit('join_game_room', { room });
  });
  socket.on('init_map', (data) => {
    client.n = data.n;
    client.m = data.m;
    client.general = data.general;
    client.board = {
      grid_type: new Array(data.n * data.m).fill(0),
      army_cnt: new Array(data.n * data.m).fill(0),
      isolated: new Array(data.n * data.m).fill(0),
      fog: new Array(data.n * data.m).fill(0),
      fog_color: new Array(data.n * data.m).fill(0),
      fogFieldSeen: false,
      fogFieldAbsent: false,
    };
    client.browser = browser ? createBrowserRenderer(data.n, data.m, data.multi_line) : null;
    client.browserError = null;
  });
  socket.on('update', (data) => {
    if (!client.board) return;
    client.frames += 1;
    client.updates.push(data);
    if (typeof data.fog === 'undefined') client.board.fogFieldAbsent = true;
    else {
      client.board.fogFieldSeen = true;
      if (!data.is_diff) assert.equal(data.fog.length, client.n * client.m);
    }
    const merge = (key, flat) => {
      if (typeof flat === 'undefined') return;
      if (data.is_diff) {
        for (let i = 0; i * 2 < flat.length; i++) {
          client.board[key][flat[i * 2]] = flat[i * 2 + 1];
        }
      } else {
        for (let i = 0; i < flat.length; i++) {
          client.board[key][i] = flat[i];
        }
      }
    };
    merge('grid_type', data.grid_type);
    merge('army_cnt', data.army_cnt);
    merge('isolated', data.isolated);
    merge('fog', data.fog);
    if (data.fog_color === undefined) client.board.fog_color.fill(0);
    else {
      if (data.is_diff) assert.equal(data.fog_color.length % 2, 0);
      else assert.equal(data.fog_color.length, client.n * client.m);
      merge('fog_color', data.fog_color);
    }
    if (client.browser && !client.browserError) {
      try {
        client.browser.update(data);
      } catch (error) {
        client.browserError = error;
      }
    }
  });
  socket.on('room_update', (data) => {
    client.roomFogMode = data.fog_mode;
    if (!autoReady || !client.clientId || !Array.isArray(data?.players) || data?.in_game) return;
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

function assertFogInvariants(client) {
  const { board, n, m, general } = client;
  if (!board.fogFieldSeen) {
    throw new Error(`${client.name}：迷雾对局的 update 帧缺少 fog 字段`);
  }
  assert.ok(Array.isArray(client.updates.at(-1).fog_color), '队伍视角必须收到领土颜色数组');
  let foggedCells = 0;
  for (let idx = 0; idx < n * m; idx++) {
    const code = board.grid_type[idx];
    const fog = board.fog[idx];
    assert.ok([0, 1, 2].includes(fog));
    if (!fog) {
      assert.equal(board.fog_color[idx], code < 200 ? code % 50 : 0);
      continue;
    }
    foggedCells += 1;
    if (fog === 2) {
      assert.equal(code, 200, '从未探索不得泄露地形或建筑');
      assert.equal(board.fog_color[idx], 0, '从未探索不得泄露颜色');
    }
    assert.equal(board.isolated[idx], 0, '迷雾不得泄露断联状态');
    const rememberedBuilding = code >= 51 && code < 150 && code % 50 > 0;
    if (!rememberedBuilding && code !== 200 && code !== 201 && code !== 204) {
      throw new Error(
        `${client.name}：迷雾格 idx=${idx} 泄漏了真实地形/归属信息（grid_type=${code}）`,
      );
    }
    if (board.army_cnt[idx] !== 0) {
      throw new Error(`${client.name}：迷雾格 idx=${idx} 泄漏了兵力（army_cnt=${board.army_cnt[idx]}）`);
    }
  }
  if (foggedCells === 0) {
    throw new Error(`${client.name}：迷雾对局中没有任何迷雾格，过滤未生效`);
  }
  const [gx, gy] = general;
  if (gx >= 0 && board.fog[gx * m + gy] !== 0) {
    throw new Error(`${client.name}：己方主城格被迷雾覆盖`);
  }
}

async function testEliminatedSpectatorView() {
  const { GameEngine } = await import(pathToFileURL(path.join(rootDir, 'dist', 'game-engine.js')).href);
  let browser = null;
  const frames = [];
  let reboundFrame;
  const engine = await GameEngine.create(
    {
      speed: 1,
      width_ratio: 0.34,
      height_ratio: 0.34,
      swamp_ratio: 0.1,
      map_token: 'eliminated-spectator-view',
      map_mode: 'random',
      map_region: 'china',
      allow_team: true,
      fog_mode: 'normal',
      map_size: 'normal',
      player_names: ['alice', 'bob', 'carol'],
      player_teams: [1, 2, 3],
    },
    ['sid-a', 'sid-b', 'sid-c'],
    ['id-a', 'id-b', 'id-c'],
    'eliminated-spectator-view',
    {
      update: (sid, frame) => {
        if (sid === 'sid-b-reconnected') reboundFrame = frame;
        if (sid !== 'spectator' && sid !== 'early-spectator') return;
        frames.push(frame);
        if (sid === 'spectator') browser?.update(frame);
      },
      emitInitMap: (sid, data) => {
        if (sid === 'spectator') browser = createBrowserRenderer(data.n, data.m, data.multi_line);
      },
      chatMessage: () => undefined,
      endGame: () => undefined,
      md5: (input) => input,
      replayStore: { saveReplay: async () => '' },
    },
  );
  for (let i = 0; i < engine.n; i++) {
    for (let j = 0; j < engine.m; j++) {
      engine.owner[i][j] = 0;
      engine.gridType[i][j] = 0;
      engine.armyCnt[i][j] = 0;
    }
  }
  for (let player = 1; player <= 3; player++) {
    engine.owner[0][player] = player;
    engine.gridType[0][player] = -2;
    engine.armyCnt[0][player] = 10;
  }
  const target = engine.m + 2;
  engine.owner[1][2] = 3;
  engine.armyCnt[1][2] = 20;
  engine.advanceVision();
  engine.addSpectator('spectator');
  engine.setSpectatorView('spectator', 2);
  const aliveFrame = frames.at(-1);
  assert.equal(aliveFrame.is_diff, false, '存活队伍视角切换必须发送全量帧');
  assert(
    aliveFrame.fog.some((value) => value === 0),
    '存活队伍必须有可见区域',
  );
  assert(aliveFrame.grid_type.includes(102), '存活队伍必须看到自己的主城');
  assert(browser.cells[0][2].className.includes('general'), '存活队伍主城必须实际渲染');
  assert.equal(aliveFrame.fog_color[target], 3);
  engine.owner[1][2] = 1;
  engine.advanceVision();
  await engine.sendMap(false);
  assert.equal(frames.at(-1).is_diff, true);
  assert.deepEqual(frames.at(-1).fog_color, [target, 1]);
  assert.equal(browser.flat('fog_color')[target], 1);

  engine.isolated[0][2] = true;
  engine.isolated[1][2] = true;
  engine.advanceVision();
  await engine.sendMap(false);
  assert.equal(browser.flat('grid_type')[target], 200);
  assert.match(browser.cells[1][2].className, /\bc1 fog fog-color-memory\b/);
  assert.equal(browser.cells[1][2].innerHTML, '');
  engine.owner[1][2] = 3;
  engine.gridType[1][2] = -1;
  engine.armyCnt[1][2] = 99;
  engine.advanceVision();
  await engine.sendMap(false);
  assert.deepEqual(frames.at(-1).fog_color, []);
  assert.match(browser.cells[1][2].className, /\bc1 fog fog-color-memory\b/);
  assert.equal(engine.rebindPlayer('sid-b', 'sid-b-reconnected'), true);
  assert.equal(reboundFrame.is_diff, false);
  assert.equal(reboundFrame.fog_color[target], 1);
  assert.equal(reboundFrame.fog[target], 1);
  assert.equal(reboundFrame.grid_type[target], 200);
  assert.equal(reboundFrame.army_cnt[target], 0);
  assert.equal(reboundFrame.isolated[target], 0);

  engine.markEliminated(1);
  for (let i = 0; i < engine.n; i++) {
    for (let j = 0; j < engine.m; j++) {
      if (engine.owner[i][j] === 2) {
        engine.owner[i][j] = 0;
        engine.gridType[i][j] = 0;
        engine.armyCnt[i][j] = 0;
      }
    }
  }
  engine.advanceVision();
  await engine.sendMap(false);
  const automaticFallback = frames.at(-1);
  assert.equal(automaticFallback.is_diff, true, '已选队伍淘汰后的自动回退应保持差分广播');
  assert.equal(Object.hasOwn(automaticFallback, 'fog_color'), false);
  assert.ok(browser.flat('fog_color').every((color) => color === 0));
  assert(
    browser.flat('fog').every((value) => value === 0),
    '已选队伍淘汰后不得继续发送全 fog 视野',
  );
  assert(
    browser.cells.flat().some((cell) => cell.className.includes('general')),
    '自动回退后的真实渲染不得空白',
  );
  engine.setSpectatorView('spectator', 2);
  const eliminatedFrame = frames.at(-1);
  assert.equal(eliminatedFrame.is_diff, false, '淘汰队伍视角回退必须发送全量帧');
  assert(
    eliminatedFrame.fog.every((value) => value === 0),
    '淘汰队伍不得留下全 fog 空棋盘',
  );
  assert(
    eliminatedFrame.grid_type.includes(101) && eliminatedFrame.grid_type.includes(103),
    '回退后应显示其他存活队伍',
  );
  assert(
    browser.cells.flat().some((cell) => cell.className.includes('general')),
    '淘汰后真实渲染不得空白',
  );
  await engine.sendMap(false);
  const eliminatedDiff = frames.at(-1);
  assert.equal(eliminatedDiff.is_diff, true, '淘汰视角回退后仍应使用差分广播');
  assert(
    browser.cells.flat().some((cell) => cell.className.includes('general')),
    '淘汰视角后续差分不得空白',
  );

  engine.pstat[1] = 0;
  engine.spec[1] = false;
  engine.deadOrder[1] = 0;
  engine.owner[0][2] = 3;
  engine.gridType[0][2] = -1;
  engine.armyCnt[0][2] = 42;
  engine.advanceVision();
  engine.addSpectator('early-spectator');
  engine.setSpectatorView('early-spectator', 2);
  const earlyFrame = frames.at(-1);
  assert(
    earlyFrame.fog.every((value) => value === 1 || value === 2),
    '存活但无视野源时不得泄露全图',
  );
  assert.deepEqual(earlyFrame.grid_type.slice(1, 4), [101, 102, 103], '空视野保留旧主城，不显示新指挥所');
  assert(earlyFrame.army_cnt.every((army) => army === 0), '空视野不得泄露当前兵力');
  log('场景 4 通过：观战颜色差分、重连记忆、淘汰队伍回退全图与空视野过滤');
}

async function main() {
  ensureBuild();
  testSpectateViewTabs();
  log('观战 tabs 通过：dead 成员排除，失效选中视角自动回全图');

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roka-test-fog-'));
  const port = await findFreePort();
  log(`临时数据目录：${dataDir}，端口：${port}`);

  const { UserStore } = await import(pathToFileURL(path.join(rootDir, 'dist', 'auth-store.js')).href);
  const { ensureRuntimeEnv } = await import(pathToFileURL(path.join(rootDir, 'dist', 'runtime-env.js')).href);
  const store = new UserStore(dataDir);
  await store.ensureReady();
  const env = ensureRuntimeEnv();
  const tokenA = await signUser(store, env.jwtSecret, 'fog_a', 'fog-pass-1');
  const tokenB = await signUser(store, env.jwtSecret, 'fog_b', 'fog-pass-2');
  const tokenC = await signUser(store, env.jwtSecret, 'fog_c', 'fog-pass-3');
  const tokenD = await signUser(store, env.jwtSecret, 'fog_d', 'fog-pass-4');
  const tokenE = await signUser(store, env.jwtSecret, 'fog_e', 'fog-pass-5');
  const tokenS = await signUser(store, env.jwtSecret, 'fog_s', 'fog-pass-6');
  const tokenT = await signUser(store, env.jwtSecret, 'fog_t', 'fog-pass-7');
  const tokenU = await signUser(store, env.jwtSecret, 'fog_u', 'fog-pass-8');
  const tokenV = await signUser(store, env.jwtSecret, 'fog_v', 'fog-pass-9');

  const server = spawn('node', [serverEntry, '--port', String(port)], {
    cwd: rootDir,
    env: {
      ...process.env,
      ROKA_DATA_DIR: dataDir,
      ROKA_STATIC_CDN: '0',
      ROKA_BOT_TOKENS: `${BOT_TOKEN}:bot_fog`,
    },
  });
  children.add(server);
  server.stderr.on('data', (chunk) => log(`服务器 stderr: ${String(chunk).trim()}`));

  log('等待服务器就绪……');
  await waitTcpReady(port, SERVER_READY_TIMEOUT_MS);
  const baseUrl = `http://127.0.0.1:${port}`;

  // 场景 1：迷雾房间
  log('场景 1：开启迷雾远征的房间');
  const a = createGameClient(baseUrl, { cookie: tokenA, room: ROOM_FOG, name: 'A', autoReady: false });
  await waitFor(() => a.clientId !== '', 5000, 'A 进房');
  const b = createGameClient(baseUrl, { cookie: tokenB, room: ROOM_FOG, name: 'B', autoReady: false });
  await waitFor(() => b.clientId !== '', 5000, 'B 进房');
  await waitFor(() => a.roomFogMode === 'normal', 5000, '新房间默认正常');
  a.socket.emit('change_ready', { ready: true });
  b.socket.emit('change_ready', { ready: true });

  await waitFor(() => a.frames >= 3 && b.frames >= 3, 30_000, '迷雾对局帧下发');
  assertFogInvariants(a);
  assertFogInvariants(b);
  assert(a.board.fog.includes(2) && b.board.fog.includes(2));
  log('场景 1 通过：迷雾帧过滤满足全部不变量');

  // 场景 1b：观战者视角切换——默认全图；spectate_view 选定队伍后按该队伍迷雾视野下发；
  // 存活参赛者的切换请求被忽略；切回 0 恢复全图。
  log('场景 1b：观战者选择玩家视角');
  const s = createGameClient(baseUrl, {
    cookie: tokenS,
    room: ROOM_FOG,
    name: 'S',
    autoReady: false,
    browser: true,
  });
  await waitFor(() => s.frames >= 2, 10_000, '观战者收到初始全图帧');
  await waitFor(() => s.updates.some((frame) => frame.is_diff === true), 10_000, '观战者收到差分帧');
  const firstSpectatorFull = s.updates[0];
  const firstSpectatorDiff = s.updates[1];
  if (!firstSpectatorFull || firstSpectatorFull.is_diff !== false) {
    throw new Error('观战者首帧必须是全量帧');
  }
  if (firstSpectatorDiff?.is_diff !== true || !Array.isArray(firstSpectatorDiff.grid_type)) {
    throw new Error('同一外部 sid 的连续观战帧应使用可解析的差分数组');
  }
  const serializedLength = (frame) =>
    ['grid_type', 'army_cnt', 'isolated', 'fog'].reduce(
      (total, key) => total + JSON.stringify(frame[key] ?? []).length,
      0,
    );
  if (serializedLength(firstSpectatorDiff) >= serializedLength(firstSpectatorFull)) {
    throw new Error('观战者第二帧差分数组应小于首个全量数组');
  }
  const countGenerals = (client) => client.board.grid_type.filter((code) => code >= 100 && code < 150).length;
  const countFogged = (client) => client.board.fog.filter((v) => v).length;
  if (!s.board.fogFieldSeen || countFogged(s) !== 0 || countGenerals(s) !== 2) {
    throw new Error('观战者默认应为全图视野（fog 全 0、双方主城可见）');
  }
  assertBrowserBoard(s, '初始全图及后续差分');
  assert.ok(s.updates.every((frame) => !Object.hasOwn(frame, 'fog_color')));

  async function switchSpectatorView(team, label) {
    const start = s.updates.length;
    s.socket.emit('spectate_view', { team });
    await waitFor(() => s.updates.length > start, 10_000, `${label}全量帧`);
    const full = s.updates[start];
    assert.equal(full?.is_diff, false, `${label}必须立即发送全量帧`);
    for (const key of ['grid_type', 'army_cnt', 'isolated', 'fog']) {
      assert.equal(full?.[key]?.length, s.n * s.m, `${label}全量帧 ${key} 长度无效`);
    }
    if (team) assert.equal(full.fog_color.length, s.n * s.m);
    else assert.equal(Object.hasOwn(full, 'fog_color'), false);
    assertBrowserBoard(s, label);
    await waitFor(
      () => s.updates.slice(start + 1).some((frame) => frame.is_diff === true),
      10_000,
      `${label}后续差分帧`,
    );
    const diff = s.updates.slice(start + 1).find((frame) => frame.is_diff);
    assert.equal(Object.hasOwn(diff, 'fog_color'), team > 0);
    assertBrowserBoard(s, `${label}后续差分`);
  }

  await switchSpectatorView(1, '切换到队伍 1');
  assertFogInvariants(s);
  log('观战者队伍 1 视角经真实 update()/render() 后满足迷雾不变量');
  await switchSpectatorView(2, '切换到队伍 2');
  assertFogInvariants(s);
  log('观战者队伍 2 视角经真实 update()/render() 后满足迷雾不变量');
  a.socket.emit('spectate_view', { team: 2 });
  await sleep(1200);
  assertFogInvariants(a);
  log('存活参赛者的视角切换请求已被忽略');
  await switchSpectatorView(0, '切回全图');
  if (countFogged(s) !== 0 || countGenerals(s) !== 2) {
    throw new Error('切回全图后应恢复双方主城及全视野');
  }
  log('场景 1b 通过：多次观战视角切换及后续差分均非空白');
  s.socket.disconnect();
  const rejoined = createGameClient(baseUrl, { cookie: tokenS, room: ROOM_FOG, name: 'S', autoReady: false });
  await waitFor(() => rejoined.frames >= 1, 10_000, '移除后重新加入的观战者收到首帧');
  if (rejoined.updates[0]?.is_diff !== false) {
    throw new Error('移除后重新加入的观战者必须收到新的全量帧');
  }
  rejoined.socket.disconnect();
  const s2 = createGameClient(baseUrl, { cookie: tokenT, room: ROOM_FOG, name: 'S2', autoReady: false });
  await waitFor(() => s2.frames >= 1, 10_000, '独立 sid 观战者收到首帧');
  if (s2.updates[0]?.is_diff !== false) {
    throw new Error('独立 sid 观战者必须从自己的全量基线开始');
  }
  s2.socket.disconnect();
  a.socket.disconnect();
  const rebound = createGameClient(baseUrl, {
    cookie: tokenA,
    room: ROOM_FOG,
    name: 'A rebound',
    autoReady: false,
  });
  await waitFor(() => rebound.frames >= 2, 10_000, '存活玩家重连');
  assert.equal(rebound.updates[0].is_diff, false);
  assert.deepEqual(rebound.board.fog, a.board.fog);
  assert.deepEqual(rebound.board.grid_type, a.board.grid_type);
  assertFogInvariants(rebound);
  rebound.socket.disconnect();
  b.socket.disconnect();

  log('场景 2：全部可视与已探索');
  const exploredRoom = 'explored-room';
  const exploredA = createGameClient(baseUrl, {
    cookie: tokenA,
    room: exploredRoom,
    name: 'A',
    autoReady: false,
  });
  await waitFor(() => exploredA.roomFogMode === 'normal', 5000, '已探索测试房间创建');
  exploredA.socket.emit('change_game_conf', { fog_mode: 'explored' });
  await waitFor(() => exploredA.roomFogMode === 'explored', 5000, '已探索设置同步');
  const exploredB = createGameClient(baseUrl, {
    cookie: tokenB,
    room: exploredRoom,
    name: 'B',
    autoReady: false,
  });
  await waitFor(() => exploredB.roomFogMode === 'explored', 5000, '第二名玩家进入已探索房间');
  exploredA.socket.emit('change_ready', { ready: true });
  exploredB.socket.emit('change_ready', { ready: true });
  await waitFor(() => exploredA.frames >= 3 && exploredB.frames >= 3, 30_000, '已探索对局帧下发');
  for (const client of [exploredA, exploredB]) {
    assertFogInvariants(client);
    assert(!client.board.fog.includes(2));
    assert(
      client.board.grid_type.some(
        (terrain, index) => client.board.fog[index] && [201, 204].includes(terrain),
      ),
    );
    client.socket.disconnect();
  }
  const c = createGameClient(baseUrl, { cookie: tokenC, room: ROOM_PLAIN, name: 'C' });
  await waitFor(() => c.roomFogMode === 'normal', 5000, 'C 进房');
  c.socket.emit('change_game_conf', { fog_mode: 'visible' });
  await waitFor(() => c.roomFogMode === 'visible', 5000, '全部可视设置同步');
  const d = createGameClient(baseUrl, { cookie: tokenD, room: ROOM_PLAIN, name: 'D' });
  await waitFor(() => d.clientId !== '', 5000, 'D 进房');
  await waitFor(() => c.frames >= 3 && d.frames >= 3, 30_000, '普通对局帧下发');
  if (!c.board.fogFieldAbsent || !d.board.fogFieldAbsent) {
    throw new Error('未开启迷雾的对局不应携带 fog 字段');
  }
  if (c.board.fogFieldSeen || d.board.fogFieldSeen) {
    throw new Error('未开启迷雾的对局出现了 fog 字段');
  }
  assert.ok([...c.updates, ...d.updates].every((frame) => !Object.hasOwn(frame, 'fog_color')));
  log('场景 2 通过：普通对局无 fog 或 fog_color 字段');

  // 场景 3：Bot 房间强制禁用迷雾（issue #51）
  log('场景 3：Bot 进房强制关闭迷雾');
  const e = createGameClient(baseUrl, { cookie: tokenE, room: ROOM_BOT, name: 'E', autoReady: false });
  await waitFor(() => e.clientId !== '', 5000, 'E 进房');
  await sleep(300);
  e.socket.emit('change_game_conf', { fog_mode: true });
  await sleep(300);
  assert.equal(e.roomFogMode, 'normal', '布尔设置无效');
  log('纯人类房间可正常开启迷雾');
  const bot = createGameClient(baseUrl, {
    botToken: BOT_TOKEN,
    room: ROOM_BOT,
    name: 'BOT',
    autoReady: false,
  });
  await waitFor(() => bot.clientId !== '', 5000, 'Bot 进房');
  await waitFor(() => e.roomFogMode === 'visible', 5000, 'Bot 进房后强制全部可视');
  log('bot 进房后迷雾已强制关闭');
  e.socket.emit('change_game_conf', { fog_mode: 'normal' });
  e.socket.emit('change_game_conf', { fog_mode: 'explored' });
  await sleep(800);
  if (e.roomFogMode !== 'visible') {
    throw new Error('房间内有 bot 时房主仍能开启迷雾');
  }
  log('场景 3 通过：bot 房间无法开启迷雾');

  await testEliminatedSpectatorView();
  await testLiveBrowser(baseUrl, [tokenS, tokenT], 'normal');
  await testLiveBrowser(baseUrl, [tokenU, tokenV], 'explored');
  finish(0, '测试通过：三态迷雾、观战视角切换、Bot 限制与实时浏览器');
}

main().catch((error) => finish(1, `测试异常：${error.stack || error.message}`));
