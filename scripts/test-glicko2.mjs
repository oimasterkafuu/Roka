import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serialize } from 'node:v8';
import { UserStore } from '../dist/auth-store.js';
import { decodeBinary, encodeBinary } from '../dist/binary-store.js';
import {
  compareTeams,
  GLICKO2,
  inflateDeviation,
  publicRating,
  settleGlicko2,
  updateGlicko2,
} from '../dist/glicko2.js';
import { getReplayId } from '../dist/replay-store.js';
import { encodeRpl } from '../dist/rpl.js';
import { GameEngine } from '../dist/game-engine.js';
import { recalculateRatings } from '../dist/rating-recalculation.js';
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

test('display rating uses game count independently of RD and clamps at zero', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 20].map((games) => publicRating(1500, games)),
    [0, 750, 1125, 1313, 1500],
  );
  assert.equal(publicRating(1200, 0, 1200), 0);
  assert.equal(publicRating(1200, 2, 1200), 900);
  assert.equal(publicRating(-400, 20), 0);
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
    ...state(1500, 350),
    ratingGames: 0,
    provisional: true,
  });
  assert.equal(users.getDisplayRating('NewPlayer', start).rating, 0);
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
  assert.equal(persisted.users.find((user) => user.username === 'Veteran').lastPlayedAt, start + 2);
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
  await seedRatings(users, { Second: 1240.6 }, now - day);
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
      const { rating, ratingHistory } = settled.getPublicProfile(name);
      assert.equal(ratingHistory.at(-1).r, rating);
    }
  }
});

test('hybrid recalculation preserves Elo evidence and settles verified matches using one pre-match state', async (context) => {
  const dir = await temp(context);
  const cutoff = now - 7 * day;
  const unratedFrom = now - day / 2;
  const archivedAt = unratedFrom - 1_000;
  const stoppedAt = now;
  const alice = {
    username: 'Alice',
    createdAt: 1,
    rating: 99,
    points: 200,
    sessions: [{ sid: 'fixture', createdAt: 1, expiresAt: now + day }],
    github: { id: 1 },
  };
  const newUser = { username: 'NewPlayer', createdAt: cutoff + 1000, rating: 9999, extra: { banned: false } };
  const idleUser = { username: 'Idle', createdAt: cutoff + 1000, rating: 9999 };
  const users = [alice, newUser, idleUser];
  const before = structuredClone(users);
  const prefix = [
    { t: cutoff - 2 * day, r: 250 },
    { t: cutoff - day, r: 321 },
  ];
  const legacy = [
    {
      ...alice,
      username: 'alice',
      rating: 1200,
      ratingGames: 21,
      ratingHistory: [...prefix, { t: cutoff, r: 500 }],
    },
  ];
  const rows = [];
  async function add(
    difficulty,
    token,
    time,
    players = ['Alice', 'NewPlayer'],
    teams = [1, 2],
    corrupt = false,
  ) {
    const actions = await recordFixture(
      {
        width_ratio: 1,
        height_ratio: 1,
        city_ratio: 0.12,
        mountain_ratio: 0.18,
        swamp_ratio: 0,
        speed: 1,
        map_mode: 'random',
        map_region: 'china',
        map_size: 'normal',
        map_token: token,
        multi_line: false,
        allow_team: true,
        fog_mode: 'visible',
        player_names: players,
        player_teams: teams,
        ai_difficulty: difficulty,
        server_bot_seats: difficulty === 'normal' ? [] : [2],
      },
      4,
    );
    if (corrupt) actions.state_crc = (actions.state_crc ^ 1) >>> 0;
    const bytes = Buffer.from(await encodeRpl(actions));
    const id = getReplayId(bytes);
    const terminal = corrupt ? { rank: players, teams: [] } : await GameEngine.verifyReplayResult(actions);
    await writeFile(join(dir, `${id}.rpl`), bytes);
    rows.push({ ...terminal, id, turn: 2, time: time / 1000 });
    return { id, terminal };
  }
  const first = await add('simple', 'old-simple', archivedAt);
  const second = await add('normal', 'normal-duel', archivedAt);
  await add('simple', 'today-simple', unratedFrom);
  await add('very_easy', 'today-very-easy', unratedFrom + 1000);
  await add('normal', 'today-unfair', unratedFrom + 2000, ['Alice', 'NewPlayer', 'Unknown'], [1, 2, 1]);
  await add('normal', 'invalid-terminal', unratedFrom + 3000, undefined, undefined, true);
  const mismatch = await add('normal', 'invalid-index', unratedFrom + 4000);
  rows.find((row) => row.id === mismatch.id).rank.reverse();
  const saveIndex = () => writeFile(join(dir, 'index.bin'), serialize(rows));
  await saveIndex();
  const window = { cutoff, unratedFrom, stoppedAt, expectedReplays: rows.length };
  const corrected = await recalculateRatings(users, legacy, dir, window);
  assert.deepEqual(users, before);
  rows.reverse();
  await saveIndex();
  assert.deepEqual(await recalculateRatings(corrected.users, legacy, dir, window), corrected);
  assert.deepEqual(corrected.summary.unratedReasons, {
    simple_mode: 1,
    very_easy_mode: 1,
    unequal_team_sizes: 1,
  });
  assert.deepEqual(corrected.summary.exclusionReasons, {
    engine_terminal_checksum: 1,
    index_result_mismatch: 1,
  });
  assert.deepEqual(corrected.unknownAccounts, new Map([['unknown', 1]]));
  const ordered = [first, second].sort((first, second) => (first.id < second.id ? -1 : 1));
  assert.deepEqual(
    [...corrected.ratedGameIds],
    ordered.map(({ id }) => id),
  );
  const [correctedAlice, correctedNew, correctedIdle] = corrected.users;
  assert.deepEqual(correctedAlice.ratingHistory.slice(0, 2), prefix);
  assert.deepEqual(
    correctedAlice.ratingHistory.slice(2).map(({ t }) => t),
    [archivedAt, archivedAt + 1],
  );
  assert.deepEqual(
    correctedNew.ratingHistory.map(({ t }) => t),
    [archivedAt, archivedAt + 1],
  );
  assert.deepEqual(
    [correctedAlice.ratingGames, correctedNew.ratingGames, correctedIdle.ratingGames],
    [22, 2, 0],
  );
  assert.deepEqual(correctedAlice.sessions, alice.sessions);
  assert.deepEqual(correctedAlice.github, alice.github);
  assert.equal(correctedAlice.points, alice.points);
  assert.deepEqual(correctedNew.extra, newUser.extra);
  assert.equal(correctedIdle.rating, 1200);
  assert.equal(correctedIdle.ratingDeviation, 350);
  assert.equal(correctedIdle.lastGameAt, 0);
  let left = state(321 + 1200 / 2 ** 20, inflateDeviation(100, 0.06, archivedAt - prefix.at(-1).t));
  let right = state(1200, 350);
  for (const [index, match] of ordered.entries()) {
    if (index) {
      left.ratingDeviation = inflateDeviation(left.ratingDeviation, left.ratingVolatility, 1);
      right.ratingDeviation = inflateDeviation(right.ratingDeviation, right.ratingVolatility, 1);
    }
    const score = Number(match.terminal.rank[0] === 'Alice');
    [left, right] = [
      updateGlicko2(left, [{ ...right, score }]),
      updateGlicko2(right, [{ ...left, score: 1 - score }]),
    ];
    assert.equal(
      correctedAlice.ratingHistory[index + 2].r,
      Math.max(0, Math.round(left.rating - 1200 / 2 ** (21 + index))),
    );
    assert.equal(
      correctedNew.ratingHistory[index].r,
      Math.max(0, Math.round(right.rating - 1200 / 2 ** (1 + index))),
    );
  }
  for (const [actual, expected] of [
    [correctedAlice, left],
    [correctedNew, right],
  ]) {
    close(actual.rating, expected.rating);
    close(actual.ratingVolatility, expected.ratingVolatility);
    close(
      actual.ratingDeviation,
      inflateDeviation(expected.ratingDeviation, expected.ratingVolatility, stoppedAt - archivedAt - 1),
    );
    assert.equal(actual.lastGameAt, archivedAt + 1);
    assert.equal(actual.lastPlayedAt, archivedAt + 1);
  }
  await rm(join(dir, `${first.id}.rpl`));
  await assert.rejects(recalculateRatings(users, legacy, dir, window), /主索引不一致/);
});

test('startup blocks old and erroneous rating stores without rewriting them', async (context) => {
  const dir = await temp(context);
  const store = new UserStore(dir);
  await store.ensureReady(now);
  await store.register('Fixture', 'fixture-pass');
  const file = join(dir, 'users.bin');
  const valid = await readFile(file);
  const snapshot = await decodeBinary(valid);
  for (const ratingSystemVersion of [undefined, 1]) {
    const outdated = await encodeBinary({ ...snapshot, ratingSystemVersion });
    await writeFile(file, outdated);
    await assert.rejects(new UserStore(dir).ensureReady(now), /离线混合重算/);
    assert.deepEqual(await readFile(file), outdated);
  }
  await writeFile(file, valid);
  await new UserStore(dir).ensureReady(now);
  assert.deepEqual(await readFile(file), valid);
});

test('startup backs up and migrates v2 ratings and history once', async (context) => {
  const dir = await temp(context);
  const file = join(dir, 'users.bin');
  const backup = `${file}.bak`;
  const store = new UserStore(dir);
  await store.ensureReady(now);
  for (const name of ['Rated', 'Negative', 'Idle']) await store.register(name, 'fixture-pass');
  const fixture = await decodeBinary(await readFile(file));
  assert.equal(fixture.ratingSystemVersion, 3);
  const [rated, negative, idle] = fixture.users;
  Object.assign(rated, {
    rating: 1420.75,
    ratingGames: 2,
    ratingDeviation: 80,
    ratingVolatility: 0.051,
    ratingDeviationAt: now - 1,
    lastPlayedAt: now - 2,
    lastGameAt: now - 3,
    ratingHistory: [
      { t: now - day, r: 1380 },
      { t: now - 3, r: 1421 },
    ],
    points: 1234,
    sessions: [{ sid: 'active-session', createdAt: now - 10, expiresAt: now + day }],
    extra: { preserved: true },
  });
  Object.assign(negative, {
    rating: -455.5,
    ratingGames: 1,
    ratingDeviation: 120,
    ratingVolatility: 0.07,
    ratingDeviationAt: now - 4,
    lastPlayedAt: now - 4,
    lastGameAt: now - 4,
    ratingHistory: [{ t: now - 4, r: 0 }],
    registeredIp: '192.0.2.1',
  });
  Object.assign(idle, { rating: -900, ratingHistory: [{ t: now - 9, r: -901 }] });
  Object.assign(fixture, {
    ratingSystemVersion: 2,
    ratedGameIds: new Set(['already-rated']),
    referralClicks: { rated: 19 },
    extra: { metadata: 'preserved' },
  });
  const original = await encodeBinary(fixture);
  await writeFile(file, original);
  await rm(backup);
  await mkdir(backup);
  await assert.rejects(new UserStore(dir).ensureReady(now));
  assert.deepEqual(await readFile(file), original);
  await rm(backup, { recursive: true });

  const upgraded = new UserStore(dir);
  await upgraded.ensureReady(now);
  const migrated = await readFile(file);
  assert.deepEqual(await decodeBinary(migrated), {
    ...fixture,
    ratingSystemVersion: 3,
    users: [
      {
        ...rated,
        rating: 1720.75,
        ratingHistory: [
          { t: now - day, r: 1530 },
          { t: now - 3, r: 1346 },
        ],
      },
      { ...negative, rating: -155.5 },
      { ...idle, rating: -600 },
    ],
  });
  assert.deepEqual(await readFile(backup), original);
  assert.equal(upgraded.getPublicProfile('Rated').rating, 1346);
  assert.equal(upgraded.getPublicProfile('Rated').maxRating, 1530);
  assert.equal(upgraded.getPublicProfile('Rated').provisional, false);
  assert.equal(upgraded.getPublicProfile('Negative').rating, 0);
  assert.equal(upgraded.getPublicProfile('Idle').rating, 0);
  assert.deepEqual(
    upgraded.listTopRated(10, now).map(({ username }) => username),
    ['Rated', 'Negative'],
  );

  const restarted = new UserStore(dir);
  await restarted.ensureReady(now);
  assert.deepEqual(await readFile(file), migrated);
  assert.deepEqual(await readFile(backup), original);
  await restarted.applyRatedGame(
    'already-rated',
    [result('Rated', 1, 1), result('Negative', 2, 2)],
    'normal',
    now,
  );
  assert.deepEqual(await readFile(file), migrated);

  await writeFile(file, Buffer.from('corrupt'));
  const recovered = new UserStore(dir);
  await recovered.ensureReady(now);
  assert.deepEqual(await decodeBinary(await readFile(file)), await decodeBinary(migrated));
  assert.deepEqual(await readFile(backup), original);
  await recovered.register('Newbie', 'fixture-pass');
  assert.equal(recovered.getRating('Newbie').rating, 1500);
  assert.deepEqual(recovered.getDisplayRating('Newbie'), {
    ...state(0, 350),
    ratingGames: 0,
    provisional: true,
  });
  const newbieProfile = recovered.getPublicProfile('Newbie');
  assert.deepEqual(newbieProfile.ratingHistory, []);
  assert.equal(newbieProfile.rating, 0);
  assert.equal(newbieProfile.maxRating, 0);
  assert.equal(newbieProfile.ratingRawRank, null);
  assert.equal((await decodeBinary(await readFile(file))).ratingSystemVersion, 3);
});

test('v2 history uses actual game counts after trimming and exact rounding at the last positive point', async (context) => {
  const dir = await temp(context);
  const file = join(dir, 'users.bin');
  const store = new UserStore(dir);
  await store.ensureReady(now);
  for (const name of ['Single', 'Early', 'Trimmed']) await store.register(name, 'fixture-pass');
  const fixture = await decodeBinary(await readFile(file));
  fixture.ratingSystemVersion = 2;
  const [single, early, trimmed] = fixture.users;
  Object.assign(single, {
    rating: 827,
    ratingGames: 1,
    ratingHistory: [{ t: now - 1, r: 227 }],
  });
  Object.assign(early, {
    rating: 1180.75,
    ratingGames: 3,
    ratingHistory: [
      { t: now - 3, r: 0 },
      { t: now - 2, r: 1700 },
      { t: now - 1, r: 1031 },
    ],
  });
  Object.assign(trimmed, {
    rating: 1000,
    ratingGames: 1002,
    ratingHistory: Array.from({ length: 1000 }, (_, index) => ({
      t: now - 1000 + index,
      r: index === 0 ? 1700 : 1000,
    })),
  });
  await writeFile(file, await encodeBinary(fixture));
  const upgraded = new UserStore(dir);
  await upgraded.ensureReady(now);

  const singleProfile = upgraded.getPublicProfile('Single');
  assert.deepEqual(singleProfile.ratingHistory, [{ t: now - 1, r: 377 }]);
  assert.equal(singleProfile.rating, 377);
  assert.equal(singleProfile.maxRating, 377);

  const earlyProfile = upgraded.getPublicProfile('Early');
  assert.deepEqual(earlyProfile.ratingHistory, [
    { t: now - 3, r: 0 },
    { t: now - 2, r: 1925 },
    { t: now - 1, r: 1293 },
  ]);
  assert.equal(earlyProfile.rating, 1293);
  assert.equal(earlyProfile.maxRating, 1925);

  const trimmedProfile = upgraded.getPublicProfile('Trimmed');
  assert.equal(trimmedProfile.ratingHistory.length, 1000);
  assert.deepEqual(trimmedProfile.ratingHistory.slice(0, 2), [
    { t: now - 1000, r: 1963 },
    { t: now - 999, r: 1281 },
  ]);
  assert.deepEqual(trimmedProfile.ratingHistory.at(-1), { t: now - 1, r: 1300 });
  assert.equal(trimmedProfile.rating, 1300);
  assert.equal(trimmedProfile.maxRating, 1963);
});

test('profile peak follows the current display rating with no history', async (context) => {
  const users = new UserStore(await temp(context));
  await users.ensureReady(now);
  await users.register('Profile', 'fixture-pass');
  const account = users.usersByKey.get('profile');
  for (const [games, displayRating] of [
    [0, 0],
    [1, 750],
    [20, 1500],
  ]) {
    account.ratingGames = games;
    assert.equal(users.getRating('Profile').rating, 1500);
    const { rating, maxRating, ratingHistory } = users.getPublicProfile('Profile');
    assert.equal(rating, displayRating);
    assert.equal(maxRating, displayRating);
    assert.deepEqual(ratingHistory, []);
  }
});

test('profile peak uses the maximum of current and historical display ratings', async (context) => {
  const users = new UserStore(await temp(context));
  await users.ensureReady(now);
  await users.register('Profile', 'fixture-pass');
  const account = users.usersByKey.get('profile');
  Object.assign(account, { rating: 1400, ratingGames: 1, ratingHistory: [{ t: now, r: 650 }] });
  assert.equal(users.getPublicProfile('Profile').rating, 650);
  assert.equal(users.getPublicProfile('Profile').maxRating, 650);
  Object.assign(account, { rating: 1900, ratingGames: 20 });
  assert.equal(users.getPublicProfile('Profile').maxRating, 1900);
  account.ratingHistory.push({ t: now + 1, r: 2000 }, { t: now + 2, r: 1800 });
  assert.equal(users.getPublicProfile('Profile').maxRating, 2000);
});
