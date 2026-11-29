import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GameEngine } from '../dist/game-engine.js';
import { ReplayStore } from '../dist/replay-store.js';
import { decodeRpl } from '../dist/rpl.js';
import { LobbyService } from '../dist/server/lobby-service.js';
import { settleGlicko2, updateGlicko2 } from '../dist/glicko2.js';

const players = ['human', 'hosted', 'third_party'];
const config = {
  width_ratio: 0.6,
  height_ratio: 0.6,
  city_ratio: 0.5,
  mountain_ratio: 0.5,
  swamp_ratio: 0.5,
  speed: 1,
  allow_team: false,
  fog_mode: 'visible',
  multi_line: false,
  map_token: 'ai-difficulty-test',
  map_mode: 'random',
  map_region: 'han',
  map_size: 'normal',
  player_names: players,
  player_teams: [1, 2, 3],
  server_bot_seats: [2],
};
const createGame = (overrides, callbacks) =>
  GameEngine.create({ ...config, ...overrides }, players, players, 'test-arena', {
    emitInitMap() {},
    update() {},
    chatMessage() {},
    endGame() {},
    md5: (sid) => sid,
    ...callbacks,
  });

const neighbors = ({ n, m }, [row, col]) =>
  [
    [row - 1, col],
    [row + 1, col],
    [row, col - 1],
    [row, col + 1],
  ].filter(([x, y]) => x >= 0 && y >= 0 && x < n && y < m);

for (const multiLine of [false, true]) {
  test(`all three difficulties grow the expected tiles at every tick (${multiLine ? 'multi-line' : 'single-line'})`, async () => {
    const normal = await createGame({ ai_difficulty: 'normal', multi_line: multiLine });
    const simple = await createGame({ ai_difficulty: 'simple', multi_line: multiLine });
    const veryEasy = await createGame({ ai_difficulty: 'very_easy', multi_line: multiLine });
    assert.deepEqual(normal.generals, simple.generals);
    assert.deepEqual(normal.generals, veryEasy.generals);
    const [humanRow, humanCol] = neighbors(normal, normal.generals[0]).find(
      ([row, col]) => normal.owner[row][col] === 0,
    );
    const [crownRow, crownCol] = simple.generals[1];
    const [[plainRow, plainCol], [cityRow, cityCol], [secondCrownRow, secondCrownCol]] = neighbors(simple, [
      crownRow,
      crownCol,
    ]).filter(([row, col]) => simple.owner[row][col] === 0);
    const cells = [
      [plainRow, plainCol, 0],
      [cityRow, cityCol, -1],
      [secondCrownRow, secondCrownCol, -2],
    ];
    const isolated = simple.owner
      .flatMap((row, x) => row.flatMap((owner, y) => (owner ? [] : [[x, y]])))
      .find(([row, col]) => simple.generals.every(([x, y]) => Math.abs(row - x) + Math.abs(col - y) > 3));
    const [isolatedRow, isolatedCol] = isolated;
    for (const engine of [normal, simple, veryEasy]) {
      for (const [row, col, tile] of [...cells, [isolatedRow, isolatedCol, 0]]) {
        engine.owner[row][col] = 2;
        engine.gridType[row][col] = tile;
        engine.armyCnt[row][col] = 80;
      }
      engine.owner[humanRow][humanCol] = 1;
      engine.gridType[humanRow][humanCol] = 0;
      engine.armyCnt[humanRow][humanCol] = 80;
    }
    let isolatedDecay = false;
    for (let tick = 1; tick <= 105; tick++) {
      assert.equal(await normal.gameTick(), false);
      assert.equal(await simple.gameTick(), false);
      assert.equal(await veryEasy.gameTick(), false);
      for (const [index, [row, col]] of simple.generals.entries()) {
        assert.equal(normal.armyCnt[row][col], 1 + tick);
        assert.equal(simple.armyCnt[row][col], 1 + (index === 1 ? Math.floor(tick / 2) : tick));
        assert.equal(veryEasy.armyCnt[row][col], simple.armyCnt[row][col]);
      }
      const base = Math.floor(tick / 50);
      const burst = multiLine ? 0 : Math.max(0, Math.min(50, tick) - 25);
      for (const engine of [normal, simple, veryEasy]) {
        assert.equal(
          engine.armyCnt[plainRow][plainCol],
          80 + base + (engine === veryEasy ? 0 : burst),
          `hosted plain tick ${tick}`,
        );
        assert.equal(engine.armyCnt[humanRow][humanCol], 80 + base + burst, `human plain tick ${tick}`);
        assert.equal(engine.armyCnt[cityRow][cityCol], 80 + base, `city tick ${tick}`);
      }
      assert.equal(normal.armyCnt[secondCrownRow][secondCrownCol], 80 + tick);
      assert.equal(simple.armyCnt[secondCrownRow][secondCrownCol], 80 + Math.floor(tick / 2));
      assert.equal(
        veryEasy.armyCnt[secondCrownRow][secondCrownCol],
        simple.armyCnt[secondCrownRow][secondCrownCol],
      );
      assert.equal(simple.isolated[isolatedRow][isolatedCol], simple.armyCnt[isolatedRow][isolatedCol] > 0);
      assert.deepEqual(simple.isolated, normal.isolated);
      assert.deepEqual(veryEasy.isolated, normal.isolated);
      assert.equal(simple.armyCnt[isolatedRow][isolatedCol], normal.armyCnt[isolatedRow][isolatedCol]);
      isolatedDecay ||= simple.armyCnt[isolatedRow][isolatedCol] < 80;
    }
    assert.equal(isolatedDecay, true);
  });
}

function checkPlayback(initial, patches, live) {
  const fields = ['army_cnt', 'grid_type', 'isolated'];
  const state = Object.fromEntries(fields.map((field) => [field, [...initial[field]]]));
  assert.equal(patches.length, live.length - 1);
  for (const [tick, frame] of live.entries()) {
    for (const field of fields) {
      const diff = tick ? patches[tick - 1].forward[field] : [];
      for (let index = 0; index < diff.length; index += 2) state[field][diff[index]] = diff[index + 1];
      assert.deepEqual(state[field], frame[field], `${field} at Tick ${tick}`);
    }
  }
}

for (const difficulty of ['normal', 'simple', 'very_easy']) {
  test(`recorded RKL1 reconstructs the ${difficulty} match board at every tick`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roka-difficulty-replay-'));
    try {
      const replayStore = new ReplayStore(dir);
      await replayStore.ensureReady();
      const engine = await createGame({ ai_difficulty: difficulty, fog_mode: 'normal' }, { replayStore });
      const live = [engine.buildReplayFrame(false)];
      const [row, col] = engine.generals[1];
      const [targetRow, targetCol] = neighbors(engine, [row, col]).find(
        ([targetX, targetY]) => engine.gridType[targetX][targetY] === 0,
      );
      for (let tick = 1; tick <= 55; tick++) {
        if (tick === 4) engine.addMove('hosted', row, col, targetRow, targetCol, 2);
        assert.equal(await engine.gameTick(), false);
        live.push(engine.buildReplayFrame(false));
      }
      assert.equal(engine.owner[targetRow][targetCol], 2);
      engine.surrender('human');
      engine.surrender('third_party');
      assert.equal(await engine.gameTick(), true);
      live.push(engine.buildReplayFrame(true));
      assert.deepEqual(
        engine
          .buildGameResult()
          .filter((entry) => entry.server_bot)
          .map((entry) => entry.uid),
        ['hosted'],
      );
      const [entry] = await replayStore.listReplays();
      const raw = await replayStore.readRawReplay(entry.id);
      const actions = await decodeRpl(raw);
      assert.equal(actions.version, 'RKL1');
      assert.equal(actions.meta.ai_difficulty, difficulty);
      assert.equal(raw[8] >> 5, ['normal', 'simple', 'very_easy'].indexOf(difficulty));
      assert.deepEqual(actions.meta.server_bot_seats, [2]);
      const { initial, patches } = await GameEngine.buildReplayFromActions(actions);
      checkPlayback(initial, patches, live);

      assert.deepEqual(await replayStore.readRawReplay(entry.id), raw);
      await assert.rejects(
        GameEngine.buildReplayFromActions({ ...actions, state_crc: (actions.state_crc + 1) >>> 0 }),
        /终局校验/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('room eligibility uses display Rating and a strict host exception', ({ mock }) => {
  const ratings = { host: 1000, below: 999, equal: 1000, high: 1100, low: 799, cutoff: 800, bot: 1200 };
  const getDisplayRating = mock.fn((uid) => ({ rating: ratings[uid.toLowerCase()] }));
  const lobby = new LobbyService(null, { getDisplayRating });
  const player = (uid, team = 1) => ({ uid, sid: uid, team });
  const host = player('host');
  const bot = {
    ...player('bot'),
    serverBot: true,
    serverBotAllowSimple: true,
    serverBotSimpleDeltaRating: 400,
  };
  const validate = (members, requester = host, difficulty = 'simple') =>
    lobby.validateAiDifficultyChange(members, requester, difficulty);
  const denied = (members, requester) => assert.match(validate(members, requester), /Rating/);

  assert.match(validate([host]), /不支持简单模式/);
  assert.match(validate([host, { ...bot, serverBotAllowSimple: false }]), /不支持简单模式/);
  assert.match(validate([host, { ...bot, serverBotSimpleDeltaRating: 1.5 }]), /不支持简单模式/);
  assert.equal(validate([host, bot], host, 'normal'), undefined);
  assert.match(
    validate([host, { ...bot, serverBotAllowSimple: false }], host, 'very_easy'),
    /不支持极易模式/,
  );
  const below = player('below');
  const low = player('low');
  assert.equal(validate([host, below, bot], below), undefined);
  assert.equal(validate([host, below, bot], below, 'very_easy'), undefined);
  assert.match(validate([host, bot], host, 'very_easy'), /Rating/);
  for (const uid of ['equal', 'high']) {
    const member = player(uid);
    denied([host, member, low, bot], member);
    denied([member, bot], member);
    assert.equal(validate([member, low, bot], member), undefined);
  }
  assert.equal(validate([host, bot, { ...low, bot: true }]), undefined);
  denied([host, bot, player('cutoff')]);
  denied([host, bot, player('low', 0)]);
  getDisplayRating.mock.resetCalls();
  denied([host, bot, player('HOST'), player('BOT')]);
  assert.deepEqual(
    getDisplayRating.mock.calls.map((call) => call.arguments[0]),
    ['bot', 'host'],
  );
  const hostedRequester = { ...bot, serverBotSimpleDeltaRating: 0 };
  denied([hostedRequester, low], hostedRequester);

  const otherBot = { ...bot, uid: 'low' };
  assert.match(validate([host, bot, otherBot]), /不支持简单模式/);
  ratings.low = 1200;
  assert.match(validate([host, bot, { ...otherBot, serverBotAllowSimple: false }]), /不支持简单模式/);
  assert.match(validate([host, bot, { ...otherBot, serverBotSimpleDeltaRating: 401 }]), /不支持简单模式/);
  assert.equal(validate([host, below, bot, otherBot], below), undefined);
});

test('normal difficulty uses the full rating for hosted seats', () => {
  const result = [
    { uid: 'human', team: 1, rank: 1 },
    { uid: 'hosted', team: 2, rank: 2, server_bot: true },
  ];
  const state = (rating) => ({ rating, ratingDeviation: 80, ratingVolatility: 0.06 });
  for (const botRating of [1200, 50, -25]) {
    const updates = settleGlicko2(result, (uid) => state(uid === 'human' ? 1200 : botRating));
    assert.deepEqual([...updates.keys()], ['human', 'hosted']);
    assert.deepEqual(updates.get('human'), updateGlicko2(state(1200), [{ ...state(botRating), score: 1 }]));
    assert.deepEqual(updates.get('hosted'), updateGlicko2(state(botRating), [{ ...state(1200), score: 0 }]));
  }
});

test('opening messages skip missing sockets, spectators and sockets outside the game room', ({ mock }) => {
  const previewRatedDuel = mock.fn(() => new Map([['human', { win: 23, loss: -18 }]]));
  const lobby = new LobbyService(null, { previewRatedDuel });
  const send = mock.method(lobby, 'sendSystemMessage', () => undefined);
  const io = {
    sockets: {
      sockets: new Map([
        ['human', { rooms: new Set(['game_current']) }],
        ['spectator', { rooms: new Set(['game_current']) }],
        ['elsewhere', { rooms: new Set(['game_other']) }],
      ]),
    },
  };
  lobby.sendRatingStartMessages(io, 'current', ['human', 'offline', 'spectator'], {
    ai_difficulty: 'normal',
    player_names: ['human', 'bot', 'spectator'],
    player_teams: [1, 2, 0],
  });
  assert.equal(previewRatedDuel.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(send.mock.calls[0].arguments.slice(1), [
    'human',
    'sid',
    '',
    0,
    '本局计分：预计获胜 +23，落败 −18',
  ]);
  lobby.sendRatingStartMessages(io, 'current', ['elsewhere', 'offline'], {
    ai_difficulty: 'simple',
    player_names: ['human', 'bot'],
    player_teams: [1, 2],
  });
  assert.equal(send.mock.callCount(), 1);
});
