import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serialize } from 'node:v8';
import { UserStore } from '../dist/auth-store.js';
import { decodeBinary, encodeBinary } from '../dist/binary-store.js';
import { compareTeams, GLICKO2, inflateDeviation, settleGlicko2, updateGlicko2 } from '../dist/glicko2.js';
import { getReplayId, ReplayStore } from '../dist/replay-store.js';
import { encodeRpl } from '../dist/rpl.js';
import { seedRatings } from './rating-test-fixture.mjs';
import { recordFixture } from './rpl-fixture.mjs';

const day = GLICKO2.periodMs;
const now = Date.parse('2026-11-29T12:00:00+08:00');
const state = (rating, ratingDeviation) => ({ rating, ratingDeviation, ratingVolatility: 0.06 });
const result = (uid, team, rank) => ({ uid, team, rank });
const duel = [result('NewPlayer', 1, 1), result('Veteran', 2, 2)];
const close = (actual, expected, tolerance = 0.00001) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
const temp = async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'roka-glicko-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('Glickman reference example and a single equal-strength opponent', () => {
  const player = state(1500, 200);
  const opponents = [
    { ...state(1400, 30), score: 1 },
    { ...state(1550, 100), score: 0 },
    { ...state(1700, 300), score: 0 },
  ];
  const updated = updateGlicko2(player, opponents);
  close(updated.rating, 1464.06, 0.02);
  close(updated.ratingDeviation, 151.52, 0.02);
  close(updated.ratingVolatility, 0.059997, 0.000002);
  close(updated.ratingVolatility, 0.059996, 0.0000001);
  assert.deepEqual(updated, updateGlicko2(player, [...opponents].reverse()));
  const win = updateGlicko2(player, [{ ...player, score: 1 }]);
  const loss = updateGlicko2(player, [{ ...player, score: 0 }]);
  const draw = updateGlicko2(player, [{ ...player, score: 0.5 }]);
  const weight = 1 / Math.sqrt(1 + (3 * (200 / 173.7178) ** 2) / Math.PI ** 2);
  const posterior = 1 / (1 / ((200 / 173.7178) ** 2 + win.ratingVolatility ** 2) + weight ** 2 / 4);
  close(win.rating, 1500 + (173.7178 * posterior * weight) / 2);
  close(win.rating + loss.rating, 3000);
  assert.equal(draw.rating, 1500);
  assert.ok(win.ratingDeviation < 200 && draw.ratingDeviation < 200);
  assert.notEqual(draw.ratingVolatility, player.ratingVolatility);
  close(inflateDeviation(80, 0.06, day / 2), Math.hypot(80, (0.06 * 173.7178) / Math.sqrt(2)));
  assert.equal(inflateDeviation(80, 0.06, 10000 * day), 350);
  for (const score of [0, 0.5, 1]) {
    const extreme = updateGlicko2(state(-1e300, 350), [{ ...state(1e300, 30), score }]);
    assert.ok(Object.values(extreme).every(Number.isFinite));
    assert.ok(extreme.ratingDeviation >= 30 && extreme.ratingDeviation <= 350);
    assert.ok(
      extreme.ratingVolatility >= GLICKO2.minVolatility && extreme.ratingVolatility <= GLICKO2.maxVolatility,
    );
  }
});

test('FFA uses pairwise scores and unequal teams use mean rating and independent RD', () => {
  const roster = [
    { ...result('one', 1, 1), ...state(1700, 90) },
    { ...result('two', 1, 4), ...state(1500, 120) },
    { ...result('three', 2, 2), ...state(1550, 80) },
    { ...result('four', 3, 2), ...state(1600, 60) },
  ];
  const opponents = compareTeams(roster);
  assert.deepEqual(opponents(2), [
    { rating: 1600, ratingDeviation: 75, score: 0 },
    { rating: 1600, ratingDeviation: 60, score: 0.5 },
  ]);
  const lookup = (username) => roster.find((member) => member.uid === username);
  const updates = settleGlicko2(roster, lookup);
  assert.deepEqual(updates.get('three'), updateGlicko2(lookup('three'), opponents(2)));
  assert.deepEqual(updates, settleGlicko2([...roster].reverse(), lookup));
  assert.ok(updates.get('one').rating > 1700);
  assert.ok(updates.get('two').rating > 1500);
  assert.ok(updates.get('four').rating < 1600);
});

test('settlement eligibility, queued atomic writes, idempotency and reload', async (context) => {
  const dir = await temp(context);
  const users = new UserStore(dir);
  await users.ensureReady();
  for (const name of ['NewPlayer', 'Veteran', 'Rookie', 'Banned', 'Expired'])
    await users.register(name, 'fixture-pass');
  await seedRatings(users, { Veteran: 200, Banned: 100, Expired: 140 });
  users.usersByKey.get('banned').bannedUntil = -1;
  users.usersByKey.get('expired').bannedUntil = Date.now() - 1;
  await users.persist();
  const start = Date.now();
  assert.deepEqual(users.getRating('NewPlayer', start), {
    ...state(0, 350),
    ratingGames: 0,
    provisional: true,
  });
  await users.applyRatedGame(
    'ineligible',
    [
      result('NewPlayer', 1, 1),
      result('Veteran', 1, 1),
      result('Rookie', 2, 2),
      result('Banned', 2, 2),
      result('VeteranGhost', 0, 4),
      result('Expired', 0, 1),
    ],
    undefined,
    start,
  );
  assert.equal(users.getRating('NewPlayer', start).ratingGames, 0);
  assert.equal(users.getRating('Rookie', start).ratingGames, 1);
  assert.equal(users.getRating('Veteran', start).ratingGames, 21);
  assert.equal(users.getRating('Banned', start).ratingGames, 20);
  assert.equal(users.getRating('Expired', start).ratingGames, 20);
  await users.applyRatedGame(
    'provisionals-only',
    [result('NewPlayer', 1, 1), result('Rookie', 2, 2)],
    undefined,
    start,
  );
  assert.equal(users.getRating('NewPlayer', start).ratingGames, 0);
  await users.applyRatedGame(
    'expired-ban',
    [result('NewPlayer', 1, 1), result('Expired', 2, 2)],
    undefined,
    start,
  );
  assert.equal(users.getRating('Expired', start).ratingGames, 21);
  const file = join(dir, 'users.bin');
  const before = await readFile(file);
  const rating = users.getRating('NewPlayer', start);
  await rm(`${file}.bak`, { force: true });
  await mkdir(`${file}.bak`);
  await assert.rejects(users.applyRatedGame('retry', duel, undefined, start));
  assert.deepEqual(users.getRating('NewPlayer', start), rating);
  assert.deepEqual(await readFile(file), before);
  await rm(`${file}.bak`, { recursive: true });
  await Promise.all([
    users.applyRatedGame('retry', duel, undefined, start),
    users.applyRatedGame('retry', duel, undefined, start),
    users.applyRatedGame('next', duel, undefined, start),
  ]);
  assert.equal(users.getRating('NewPlayer', start).ratingGames, rating.ratingGames + 2);
  const persisted = await decodeBinary(await readFile(file));
  assert.equal(persisted.users.find((user) => user.username === 'Veteran').lastPlayedAt, start);
  const restarted = new UserStore(dir);
  await restarted.ensureReady();
  const snapshot = await readFile(file);
  await restarted.applyRatedGame('retry', duel, undefined, start);
  assert.deepEqual(await readFile(file), snapshot);
  assert.deepEqual(restarted.getRating('NewPlayer', start), users.getRating('NewPlayer', start));
  const future = restarted.getRating('NewPlayer', start + 10000 * day);
  assert.equal(future.rating, users.getRating('NewPlayer', start).rating);
  assert.equal(future.ratingVolatility, users.getRating('NewPlayer', start).ratingVolatility);
  assert.equal(future.ratingDeviation, 350);
});

const legacyUser = (username, rating, ratingGames, ratingHistory = [], lastGameAt) => ({
  username,
  passwordSalt: 'fixture-salt',
  passwordHash: 'fixture-hash',
  sessions: [],
  createdAt: now - 100 * day,
  updatedAt: now - 1,
  rating,
  ratingGames,
  ratingHistory,
  lastGameAt,
  isAdmin: username === 'Human',
  isSuperAdmin: username === 'Human',
});

test('whole-match exclusions preserve all rating state while equal teams settle', async (context) => {
  const dir = await temp(context);
  const users = new UserStore(dir);
  await users.ensureReady();
  const names = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
  for (const name of names) await users.register(name, 'fixture-pass');
  await seedRatings(users, Object.fromEntries(names.map((name, index) => [name, index * 400])), now);
  const file = join(dir, 'users.bin');
  const onDisk = await readFile(file);
  const inMemory = structuredClone(users.usersByKey);
  const entries = (teams, hosted) =>
    teams.map((team, index) => ({
      ...result(names[index], team, team),
      ...(hosted && index === 1 ? { server_bot: true } : {}),
    }));
  for (const [teams, difficulty, reason] of [
    [[1, 2], 'simple', 'simple_mode'],
    [[1, 2], 'very_easy', 'very_easy_mode'],
    [[1, 1, 2], 'normal', 'unequal_team_sizes'],
    [[1, 1, 2, 2, 3], 'normal', 'unequal_team_sizes'],
  ]) {
    for (const hosted of [false, true]) {
      assert.equal(
        await users.applyRatedGame(`${teams}-${hosted}`, entries(teams, hosted), difficulty, now + day),
        reason,
      );
      assert.deepEqual(users.usersByKey, inMemory);
      assert.deepEqual(await readFile(file), onDisk);
    }
  }
  assert.equal(
    await users.applyRatedGame('2v2', entries([1, 1, 2, 2], true), 'normal', now + day),
    undefined,
  );
  assert.deepEqual(
    names.map((name) => users.getRating(name, now + day).ratingGames),
    [21, 21, 21, 21, 20, 20],
  );
  await users.applyRatedGame('2v2v2', entries([1, 1, 2, 2, 3, 3], false), 'normal', now + day);
  assert.deepEqual(
    names.map((name) => users.getRating(name, now + day).ratingGames),
    [22, 22, 22, 22, 21, 21],
  );
});

test('both personal duel previews agree with fixed-time settlement without mutating the store', async (context) => {
  const dir = await temp(context);
  const users = new UserStore(dir);
  await users.ensureReady();
  const names = ['First', 'Second'];
  for (const name of names) await users.register(name, 'fixture-pass');
  await seedRatings(users, { First: 1500.49, Second: 1240.6 }, now - day);
  const original = await readFile(join(dir, 'users.bin'));
  const inMemory = structuredClone(users.usersByKey);
  const seats = names.map((uid, index) => ({ uid, team: index + 1 }));
  const preview = users.previewRatedDuel(seats, now);
  assert.equal(preview.size, 2);
  assert.notDeepEqual(preview.get('First'), preview.get('Second'));
  assert.deepEqual(users.usersByKey, inMemory);
  assert.deepEqual(await readFile(join(dir, 'users.bin')), original);
  for (const winner of names) {
    const copy = await temp(context);
    await writeFile(join(copy, 'users.bin'), original);
    const settled = new UserStore(copy);
    await settled.ensureReady();
    await settled.applyRatedGame(
      winner,
      seats.map((seat) => ({ ...seat, rank: seat.uid === winner ? 1 : 2 })),
      'normal',
      now,
    );
    for (const name of names) {
      const delta = settled.getDisplayRating(name, now).rating - users.getDisplayRating(name, now).rating;
      assert.equal(delta, preview.get(name)[name === winner ? 'win' : 'loss']);
    }
  }
});

test('one-time migration uses bounded replay evidence and preserves exact public anchors', async (context) => {
  const dir = await temp(context);
  const replayDir = join(dir, 'replays');
  await mkdir(replayDir);
  const replays = new ReplayStore(replayDir);
  const opened = [];
  const originalRead = replays.readRawReplay.bind(replays);
  replays.readRawReplay = async (id) => {
    opened.push(id);
    return originalRead(id);
  };
  const boundary = now - 7 * day;
  const first = boundary + 500;
  const second = now - day - 12 * 3600000 - 10_000;
  const ratingHistory = (before, middle, after) => [
    { t: first - day, r: before },
    { t: first, r: middle },
    { t: second + 500, r: after },
  ];
  const original = await encodeBinary({
    users: [
      legacyUser('Human', 1400.49, 25, ratingHistory(1300, 1310, 1400), second + 500),
      legacyUser('Official', 1250.6, 24, ratingHistory(1350, 1320, 1251), second + 500),
      legacyUser('Absent', 1610.4, 16, [{ t: now - 20 * day, r: 1610 }]),
      legacyUser('NoGames', 1200, 0),
    ],
  });
  const file = join(dir, 'users.bin');
  await writeFile(file, original);
  const index = [];
  const archived = async (at, token, options = {}) => {
    const roster = options.names ?? ['Human', 'Official'];
    const bytes = Buffer.from(
      await encodeRpl({
        version: 'RKL1',
        rows: 4,
        cols: 4,
        total_turns: 2,
        state_crc: 123,
        surrenders: [],
        player_ops: roster.map(() => [{ op: 'w', n: 2 }]),
        meta: {
          map_mode: 'random',
          map_region: 'han',
          fog_mode: 'normal',
          width_ratio: 0.5,
          height_ratio: 0.5,
          swamp_ratio: 0.5,
          speed: 1,
          map_token: token,
          ai_difficulty: options.difficulty ?? 'normal',
          player_names: roster,
          player_teams: options.teams ?? [1, 2],
          server_bot_seats: [2],
        },
      }),
    );
    const id = getReplayId(bytes);
    if (!options.missing)
      await writeFile(join(replayDir, `${id}.rpl`), options.corrupt ? bytes.subarray(0, 8) : bytes);
    index.push({
      time: Math.floor(at / 1000),
      id,
      turn: 1,
      rank: roster,
      teams: roster.map((uid, seat) => ({ members: [uid], color: seat + 1 })),
    });
    return id;
  };
  const old = await archived(boundary - 1000, 'too-old');
  const valid = await archived(boundary, 'in-window');
  const validLater = await archived(second, 'second-valid');
  const excludedFirst = await archived(Date.parse('2026-11-28T00:00:00+08:00'), 'bad-map-start');
  const excludedLast = await archived(Date.parse('2026-11-28T23:59:59+08:00'), 'bad-map-end');
  await archived(now - 3600000, 'simple', { difficulty: 'simple' });
  await archived(now - 3610000, 'very-easy', { difficulty: 'very_easy' });
  await archived(now - 3650000, 'unequal', { names: ['Human', 'Official', 'Absent'], teams: [1, 1, 2] });
  await archived(now - 3700000, 'corrupt', { corrupt: true });
  await archived(now - 3800000, 'missing', { missing: true });
  await archived(now - 3900000, 'no-anchors', { names: ['Human', 'Absent'] });
  await archived(now - 4000000, 'one-team', { teams: [1, 1] });
  await archived(now - 4100000, 'bad-index');
  index.at(-1).teams.reverse();
  const hashMismatch = await archived(now - 4200000, 'bad-hash');
  await writeFile(join(replayDir, `${hashMismatch}.rpl`), await readFile(join(replayDir, `${valid}.rpl`)));
  index.push({ time: (now - 4300000) / 1000, id: '../bad/id' });
  const future = await archived(now, 'future');
  await writeFile(join(replayDir, 'index.bin'), serialize(index));
  const users = new UserStore(dir);
  await users.ensureReady(replays, now);
  for (const id of [old, excludedFirst, excludedLast, future]) assert.ok(!opened.includes(id));
  assert.ok(opened.includes(valid) && opened.includes(validLater));
  const output = await readFile(file);
  assert.deepEqual(await readFile(`${file}.bak`), original);
  const migrated = await decodeBinary(output);
  assert.equal(migrated.ratingSystemVersion, 1);
  assert.equal(migrated.ratingMigratedAt, now);
  const report = migrated.ratingMigrationReport;
  assert.equal(report.window.from, boundary);
  assert.equal(report.scanned, 14);
  assert.equal(report.included, 2);
  assert.equal(report.excluded, 12);
  assert.deepEqual(report.reasons, {
    excluded_date: 2,
    invalid_id: 1,
    simple_mode: 1,
    very_easy_mode: 1,
    unequal_team_sizes: 1,
    corrupt_or_id_mismatch: 2,
    missing_file: 1,
    missing_or_ambiguous_anchor: 1,
    insufficient_players_or_teams: 1,
    incomplete_structure: 1,
  });
  assert.equal(report.calibratedUsers, 2);
  assert.equal(report.defaultUsers, 2);
  assert.equal(report.exclusions.length, 12);
  assert.ok(!JSON.stringify(report).includes('fixture-hash'));
  for (const [name, rating, games] of [
    ['Human', 1400, 25],
    ['Official', 1251, 24],
    ['Absent', 1610, 16],
    ['NoGames', 0, 0],
  ]) {
    assert.equal(users.getDisplayRating(name, now).rating, rating);
    assert.equal(users.getDisplayRating(name, now).ratingGames, games);
    assert.deepEqual(users.getPublicProfile(name).ratingHistory, [{ t: now, r: rating, migration: true }]);
  }
  assert.notEqual(users.getRating('Human', now).ratingVolatility, 0.06);
  assert.equal(users.getRating('Absent', now).ratingVolatility, 0.06);
  close(users.getRating('Absent', now).ratingDeviation, inflateDeviation(150, 0.06, 20 * day));
  assert.equal(users.getRating('NoGames', now).ratingDeviation, 350);
  const reloaded = new UserStore(dir);
  replays.listRecentForRatingMigration = () => assert.fail('migration reran');
  await reloaded.ensureReady(replays, now + day);
  assert.deepEqual(await readFile(file), output);
  assert.deepEqual(reloaded.getRating('Human', now), users.getRating('Human', now));
});

test('migration blocks startup on failed write or unreadable index', async (context) => {
  const dir = await temp(context);
  const file = join(dir, 'users.bin');
  const bytes = await encodeBinary({ users: [legacyUser('Human', 1200, 0)] });
  await writeFile(file, bytes);
  await mkdir(`${file}.bak`);
  const failed = new UserStore(dir);
  await assert.rejects(failed.ensureReady(undefined, now));
  await assert.rejects(failed.applyRatedGame('blocked', duel), /尚未完成/);
  assert.deepEqual(await readFile(file), bytes);
  await rm(`${file}.bak`, { recursive: true });
  await mkdir(join(dir, 'replays'));
  await writeFile(join(dir, 'replays', 'index.bin'), Buffer.from('corrupt index'));
  await assert.rejects(new UserStore(dir).ensureReady(undefined, now));
  assert.deepEqual(await readFile(file), bytes);
});

test('yuelan rollback reconciles real archives, preserves interleaved normal results, and runs once', async (context) => {
  const dir = await temp(context);
  const replayDir = join(dir, 'replays');
  await mkdir(replayDir);
  const midnight = now - day / 2;
  const before = { t: midnight - 60_000, r: 700 };
  const matches = [
    { difficulty: 'simple', winner: 'yuelan', score: 720 },
    { difficulty: 'normal', winner: 'Official', score: 731 },
    { difficulty: 'simple', winner: 'Official', score: 722 },
    { difficulty: 'simple', winner: 'yuelan', score: 741 },
  ];
  const history = [before];
  const index = [];
  for (const [offset, match] of matches.entries()) {
    const at = midnight + (offset + 1) * 60_000;
    const archive = await recordFixture(
      {
        map_mode: 'random',
        map_region: 'han',
        map_token: `rollback-${offset}`,
        fog_mode: 'visible',
        width_ratio: 0.6,
        height_ratio: 0.6,
        swamp_ratio: 0.5,
        speed: 1,
        allow_team: false,
        player_names: ['yuelan', 'Official'],
        player_teams: [1, 2],
        server_bot_seats: [2],
        ai_difficulty: match.difficulty,
      },
      3,
      (engine, tick) => {
        if (tick === 3) engine.surrender(match.winner === 'yuelan' ? 'Official' : 'yuelan');
      },
    );
    const bytes = Buffer.from(await encodeRpl(archive));
    const id = getReplayId(bytes);
    await writeFile(join(replayDir, `${id}.rpl`), bytes);
    const rank = match.winner === 'yuelan' ? ['yuelan', 'Official'] : ['Official', 'yuelan'];
    index.push({
      id,
      time: at / 1000,
      rank,
      turn: 1,
      teams: rank.map((uid) => ({
        members: [uid],
        color: uid === 'yuelan' ? 1 : 2,
      })),
    });
    history.push({ t: at + 300, r: match.score });
  }
  const officialHistory = [
    { t: before.t, r: 905 },
    ...history.slice(1).map((point, offset) => ({ t: point.t, r: 906 + offset })),
  ];
  const oldUser = legacyUser('yuelan', 741 + 1200 / 32, 5, history, history.at(-1).t);
  const official = legacyUser('Official', 909 + 1200 / 32, 5, officialHistory, history.at(-1).t);
  const file = join(dir, 'users.bin');
  const indexFile = join(replayDir, 'index.bin');
  const original = await encodeBinary({ users: [oldUser, official] });
  const broken = [
    ['missing replay index entry', original, index.slice(0, -1)],
    [
      'ambiguous second',
      original,
      index.map((item, offset) => (offset === 1 ? { ...item, time: index[0].time } : item)),
    ],
    [
      'wrong ranking',
      original,
      index.map((item, offset) =>
        offset === 0 ? { ...item, rank: [...item.rank].reverse(), teams: [...item.teams].reverse() } : item,
      ),
    ],
    ['wrong game count', await encodeBinary({ users: [{ ...oldUser, ratingGames: 6 }, official] }), index],
    [
      'malformed extra point',
      await encodeBinary({ users: [{ ...oldUser, ratingHistory: [null, ...history] }, official] }),
      index,
    ],
    [
      'missing activity evidence',
      await encodeBinary({ users: [{ ...oldUser, lastGameAt: undefined }, official] }),
      index,
    ],
  ];
  for (const [label, bytes, entries] of broken) {
    await writeFile(file, bytes);
    await writeFile(indexFile, serialize(entries));
    const blocked = new UserStore(dir);
    await assert.rejects(blocked.ensureReady(undefined, now), /yuelan|users\.bin/, label);
    await assert.rejects(blocked.applyRatedGame('blocked', duel), /尚未完成/, label);
    assert.deepEqual(await readFile(file), bytes, label);
    await assert.rejects(readFile(`${file}.bak`), { code: 'ENOENT' });
  }

  await writeFile(file, original);
  await writeFile(indexFile, serialize([...index].reverse()));
  const archivePath = join(replayDir, `${index.at(-1).id}.rpl`);
  const archiveBytes = await readFile(archivePath);
  await rm(archivePath);
  await assert.rejects(new UserStore(dir).ensureReady(undefined, now), /yuelan.*missing_file/);
  assert.deepEqual(await readFile(file), original);
  await assert.rejects(readFile(`${file}.bak`), { code: 'ENOENT' });
  await writeFile(archivePath, archiveBytes);
  const users = new UserStore(dir);
  await users.ensureReady(undefined, now);
  const migrated = await readFile(file);
  const rollback = (await decodeBinary(migrated)).ratingMigrationReport.simpleBotRollback;
  context.diagnostic(JSON.stringify(rollback));
  assert.equal(rollback.ratingBefore, 741);
  assert.equal(rollback.ratingAfter, 711);
  assert.equal(rollback.gamesBefore, 5);
  assert.equal(rollback.gamesAfter, 2);
  assert.equal(rollback.lastPlayedAtAfter, history[2].t);
  assert.deepEqual(
    rollback.matches.map(({ id, outcome, observedDelta, revertedDelta }) => [
      id,
      outcome,
      observedDelta,
      revertedDelta,
    ]),
    [
      [index[0].id, 'win', 20, -20],
      [index[2].id, 'loss', -9, 9],
      [index[3].id, 'win', 19, -19],
    ],
  );
  assert.deepEqual(users.usersByKey.get('yuelan').ratingHistory, [{ t: now, r: 711, migration: true }]);
  assert.equal(users.getDisplayRating('yuelan', now).ratingGames, 2);
  assert.equal(users.getDisplayRating('Official', now).rating, 909);
  assert.equal(users.getDisplayRating('Official', now).ratingGames, 5);
  assert.equal(users.usersByKey.get('official').lastPlayedAt, official.lastGameAt);
  assert.deepEqual(await readFile(`${file}.bak`), original);
  await rm(indexFile);
  const restarted = new UserStore(dir);
  await restarted.ensureReady(undefined, now + day);
  assert.equal(restarted.getDisplayRating('yuelan', now).rating, 711);
  assert.deepEqual(await readFile(file), migrated);
});
