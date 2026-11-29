import { isMissingFileError } from './binary-store';
import { GameEngine } from './game-engine';
import { buildFinalRank } from './game-engine/leaderboard';
import { compareTeams, GLICKO2, inflateDeviation, ratingUsernameKey, updateGlicko2 } from './glicko2';
import type { GlickoRating } from './glicko2';
import { isReplayIdValid, replayIndexHasPlayer } from './replay-store';
import type { ReplayStore } from './replay-store';
import { decodeRpl } from './rpl';
import { getMatchUnratedReason } from './rating-eligibility';
import type { GameResultEntry, ReplayActionData, ReplayListItem, UnratedReason } from './types';

export const RATING_SYSTEM_VERSION = 1;
const WINDOW_MS = 7 * GLICKO2.periodMs;
const EXCLUDED_DATE = '2026-11-28';
const TIME_ZONE = 'Asia/Shanghai';
const SHANGHAI_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const LEGACY_INITIAL_RATING = 1200;
const ANCHOR_DELAY_MS = 15_000;
const EXPERIENCE_GAMES = 20;
const EXPERIENCED_RD = 100;
export const RATING_HISTORY_MAX = 1000;
export const SIMPLE_ROLLBACK_USERNAME = 'yuelan';
const ROLLBACK_DATE = '2026-11-29';
const ROLLBACK_FROM = Date.parse(`${ROLLBACK_DATE}T00:00:00+08:00`);
const ROLLBACK_UNTIL = ROLLBACK_FROM + GLICKO2.periodMs;

export interface RatingHistoryPoint {
  t: number;
  r: number;
  migration?: true;
}

interface LegacyRating {
  username: string;
  createdAt: number;
  rating?: number;
  ratingGames?: number;
  ratingHistory?: RatingHistoryPoint[];
  lastGameAt?: number;
}

interface MigratedRating extends GlickoRating {
  ratingGames?: number;
  lastPlayedAt: number;
  ratingDeviationAt: number;
  ratingHistory: RatingHistoryPoint[];
}

interface RollbackReplay {
  id: string;
  at: number;
  simple: boolean;
  outcome: 'win' | 'loss';
}

interface SimpleBotRollback {
  username: string;
  date: string;
  ratingBefore: number;
  ratingAfter: number;
  gamesBefore: number;
  gamesAfter: number;
  lastPlayedAtBefore: number;
  lastPlayedAtAfter: number;
  matches: {
    id: string;
    archivedAt: number;
    settledAt: number;
    outcome: RollbackReplay['outcome'];
    observedDelta: number;
    revertedDelta: number;
  }[];
}

type ExclusionReason =
  | 'excluded_date'
  | 'invalid_id'
  | 'duplicate_id'
  | 'missing_file'
  | 'corrupt_or_id_mismatch'
  | UnratedReason
  | 'insufficient_players_or_teams'
  | 'incomplete_structure'
  | 'missing_or_ambiguous_anchor';

export interface RatingMigrationReport {
  window: { from: number; until: number; timeZone: string };
  excludedDates: string[];
  scanned: number;
  included: number;
  excluded: number;
  reasons: Partial<Record<ExclusionReason, number>>;
  exclusions: { id: string | null; time: number; reason: ExclusionReason }[];
  users: number;
  defaultUsers: number;
  calibratedUsers: number;
  simpleBotRollback?: SimpleBotRollback;
  parameters: typeof GLICKO2 & {
    windowMs: number;
    anchorDelayMs: number;
    legacyInitialRating: number;
    experienceGames: number;
    experiencedDeviation: number;
  };
}

const oldDisplayRating = (rating: number, games: number): number =>
  games > 0 ? Math.max(0, Math.round(rating - LEGACY_INITIAL_RATING / 2 ** games)) : 0;

const experienceDeviation = (games: number): number =>
  GLICKO2.maxDeviation -
  ((GLICKO2.maxDeviation - EXPERIENCED_RD) * Math.min(EXPERIENCE_GAMES, Math.max(0, games))) /
    EXPERIENCE_GAMES;

const defaultDeviation = (games: number, lastPlayedAt: number, now: number): number =>
  lastPlayedAt > 0
    ? inflateDeviation(experienceDeviation(games), GLICKO2.initialVolatility, now - lastPlayedAt)
    : GLICKO2.maxDeviation;

function rejectRollback(reason: string): never {
  throw new Error(`${SIMPLE_ROLLBACK_USERNAME} ${ROLLBACK_DATE} 简单局评级回滚中止：${reason}`);
}

function reconcileSimpleBotRollback(
  user: LegacyRating,
  replays: readonly RollbackReplay[],
  now: number,
): SimpleBotRollback {
  const games = user.ratingGames ?? 0;
  const history = user.ratingHistory ?? [];
  if (!Number.isSafeInteger(games) || games < 0 || history.length !== Math.min(games, RATING_HISTORY_MAX)) {
    rejectRollback('旧计分局数与历史点数量不一致。');
  }
  if (
    history.some(
      (point, index) =>
        !Number.isSafeInteger(point.t) ||
        point.t <= (history[index - 1]?.t ?? 0) ||
        point.t >= now ||
        !Number.isSafeInteger(point.r) ||
        point.r < 0 ||
        point.migration,
    )
  ) {
    rejectRollback('旧评级历史的数据或顺序无效。');
  }
  if (games > 0 && user.rating === undefined) rejectRollback('缺少当前旧内部 Rating。');
  const ratingBefore = oldDisplayRating(user.rating ?? LEGACY_INITIAL_RATING, games);
  const lastPlayedAtBefore = history.at(-1)?.t ?? 0;
  if (ratingBefore !== (history.at(-1)?.r ?? 0) || lastPlayedAtBefore !== (user.lastGameAt ?? 0)) {
    rejectRollback('当前公开分或最后计分时间与旧历史不一致。');
  }
  const tail = history.filter((point) => point.t >= ROLLBACK_FROM);
  if (tail.length !== replays.length) rejectRollback('归档回放与计分历史无法逐场对应。');
  const firstIndex = history.length - tail.length;
  const matches: SimpleBotRollback['matches'] = [];
  const removed = new Set<number>();
  let ratingAfter = ratingBefore;
  for (const [index, replay] of replays.entries()) {
    const point = tail[index];
    const matchesTime = (at: number) => point.t >= at && point.t <= at + ANCHOR_DELAY_MS;
    if (
      replay.at <= (replays[index - 1]?.at ?? 0) ||
      !matchesTime(replay.at) ||
      (index > 0 && matchesTime(replays[index - 1].at)) ||
      (index + 1 < replays.length && matchesTime(replays[index + 1].at))
    )
      rejectRollback('归档顺序或回放与计分时间的对应关系不唯一。');
    if (!replay.simple || replay.at >= ROLLBACK_UNTIL) continue;
    const previous = history[firstIndex + index - 1];
    if (!previous && games > history.length) rejectRollback('缺少首场待回滚对局的赛前公开分。');
    const observedDelta = point.r - (previous?.r ?? 0);
    ratingAfter -= observedDelta;
    removed.add(point.t);
    matches.push({
      id: replay.id,
      archivedAt: replay.at,
      settledAt: point.t,
      outcome: replay.outcome,
      observedDelta,
      revertedDelta: observedDelta === 0 ? 0 : -observedDelta,
    });
  }
  const lastPlayedAtAfter = history.filter((point) => !removed.has(point.t)).at(-1)?.t ?? 0;
  if (!lastPlayedAtAfter && games > matches.length) rejectRollback('缺少剩余计分记录的最后计分时间。');
  if (!Number.isSafeInteger(ratingAfter)) rejectRollback('校正后的公开分超出精确整数范围。');
  return {
    username: SIMPLE_ROLLBACK_USERNAME,
    date: ROLLBACK_DATE,
    ratingBefore,
    ratingAfter,
    gamesBefore: games,
    gamesAfter: games - matches.length,
    lastPlayedAtBefore,
    lastPlayedAtAfter,
    matches,
  };
}

const replayResult = (
  item: ReplayListItem,
  replay: ReplayActionData,
): GameResultEntry[] | ExclusionReason => {
  const seats = replay.meta.player_names.flatMap((uid, seat) => {
    const team = replay.meta.player_teams[seat];
    return team > 0 ? [{ uid, team, seat }] : [];
  });
  if (seats.length < 2 || new Set(seats.map((seat) => seat.team)).size < 2)
    return 'insufficient_players_or_teams';
  const players = new Map(seats.map((seat) => [seat.uid, seat]));
  if (
    new Set(seats.map((seat) => ratingUsernameKey(seat.uid))).size !== seats.length ||
    seats.some((seat) => !ratingUsernameKey(seat.uid)) ||
    !Array.isArray(item.rank) ||
    item.rank.length !== seats.length ||
    new Set(item.rank).size !== seats.length ||
    item.rank.some((uid) => !players.has(uid)) ||
    item.turn !== Math.floor(replay.total_turns / 2) ||
    !Array.isArray(item.teams)
  )
    return 'incomplete_structure';
  const result: GameResultEntry[] = [];
  const teams = new Map<number, { members: string[]; color: number }>();
  for (const [index, uid] of item.rank.entries()) {
    const player = players.get(uid)!;
    result.push({ uid, team: player.team, rank: index + 1 });
    const team = teams.get(player.team) ?? { members: [], color: player.seat + 1 };
    team.members.push(uid);
    team.color = Math.min(team.color, player.seat + 1);
    teams.set(player.team, team);
  }
  if (
    item.teams.length !== teams.size ||
    [...teams.values()].some((team, index) => {
      const indexed = item.teams?.[index];
      return (
        !indexed ||
        indexed.color !== team.color ||
        !Array.isArray(indexed.members) ||
        indexed.members.length !== team.members.length ||
        indexed.members.some((uid, seat) => uid !== team.members[seat])
      );
    })
  )
    return 'incomplete_structure';
  return result;
};

export async function calibrateRatingMigration(
  users: readonly LegacyRating[],
  store: Pick<ReplayStore, 'listRecentForRatingMigration' | 'readRawReplay'>,
  now: number,
) {
  const from = now - WINDOW_MS;
  const updated = new Map<string, MigratedRating>();
  const legacy = new Map(
    users.map((user) => [
      ratingUsernameKey(user.username),
      {
        ...user,
        history: [...(user.ratingHistory ?? [])]
          .filter((point) => point.t > 0 && point.t < now)
          .sort((first, second) => first.t - second.t),
      },
    ]),
  );
  const calibration = new Map<string, { ratingDeviation: number; ratingVolatility: number; at: number }>();
  const report: RatingMigrationReport = {
    window: { from, until: now, timeZone: TIME_ZONE },
    excludedDates: [EXCLUDED_DATE],
    scanned: 0,
    included: 0,
    excluded: 0,
    reasons: {},
    exclusions: [],
    users: legacy.size,
    defaultUsers: 0,
    calibratedUsers: 0,
    parameters: {
      ...GLICKO2,
      windowMs: WINDOW_MS,
      anchorDelayMs: ANCHOR_DELAY_MS,
      legacyInitialRating: LEGACY_INITIAL_RATING,
      experienceGames: EXPERIENCE_GAMES,
      experiencedDeviation: EXPERIENCED_RD,
    },
  };
  const target = legacy.get(SIMPLE_ROLLBACK_USERNAME);
  const rollbackUser =
    target && now > ROLLBACK_FROM && target.createdAt < ROLLBACK_UNTIL ? target : undefined;
  if (rollbackUser && from > ROLLBACK_FROM) rejectRollback('回滚日期超出允许读取的七天窗口。');
  const rollbackReplays: RollbackReplay[] = [];
  const candidates = await store.listRecentForRatingMigration(
    from,
    now,
    rollbackUser && SIMPLE_ROLLBACK_USERNAME,
  );
  if (
    rollbackUser &&
    candidates.some((item) => {
      const at = item.time * 1000;
      return (
        at < ROLLBACK_FROM &&
        at + ANCHOR_DELAY_MS >= ROLLBACK_FROM &&
        replayIndexHasPlayer(item, SIMPLE_ROLLBACK_USERNAME) &&
        rollbackUser.history.some((point) => point.t >= ROLLBACK_FROM && point.t <= at + ANCHOR_DELAY_MS)
      );
    })
  )
    rejectRollback('归档与计分时间跨日，无法可靠区分午夜前后的场次。');
  const idCounts = new Map<string, number>();
  const archiveTimes = new Map<string, number[]>();
  for (const item of candidates) {
    idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
    const keys = new Set(
      Array.isArray(item.rank)
        ? item.rank.filter((uid) => typeof uid === 'string').map(ratingUsernameKey)
        : [],
    );
    for (const key of keys) {
      const times = archiveTimes.get(key) ?? [];
      times.push(item.time * 1000);
      archiveTimes.set(key, times);
    }
  }
  for (const user of legacy.values()) {
    const rating = oldDisplayRating(user.rating ?? LEGACY_INITIAL_RATING, user.ratingGames ?? 0);
    const lastPlayedAt = user.lastGameAt ?? 0;
    updated.set(ratingUsernameKey(user.username), {
      rating,
      ratingDeviation: defaultDeviation(user.ratingGames ?? 0, lastPlayedAt, now),
      ratingVolatility: GLICKO2.initialVolatility,
      lastPlayedAt,
      ratingDeviationAt: now,
      ratingHistory: [{ t: now, r: rating, migration: true }],
    });
  }
  const exclude = (item: ReplayListItem, reason: ExclusionReason) => {
    if (
      rollbackUser &&
      item.time * 1000 >= ROLLBACK_FROM &&
      replayIndexHasPlayer(item, SIMPLE_ROLLBACK_USERNAME) &&
      (reason === 'invalid_id' ||
        reason === 'duplicate_id' ||
        reason === 'missing_file' ||
        reason === 'corrupt_or_id_mismatch')
    ) {
      rejectRollback(`相关归档无法验证（${reason}）。`);
    }
    report.excluded += 1;
    report.reasons[reason] = (report.reasons[reason] ?? 0) + 1;
    const id =
      typeof item.id === 'string' && item.id.length === 12 && isReplayIdValid(item.id) ? item.id : null;
    report.exclusions.push({ id, time: item.time * 1000, reason });
  };
  for (const item of candidates) {
    report.scanned += 1;
    const at = item.time * 1000;
    if (SHANGHAI_DAY.format(at) === EXCLUDED_DATE) {
      exclude(item, 'excluded_date');
      continue;
    }
    if (typeof item.id !== 'string' || item.id.length !== 12 || !isReplayIdValid(item.id)) {
      exclude(item, 'invalid_id');
      continue;
    }
    if (idCounts.get(item.id) !== 1) {
      exclude(item, 'duplicate_id');
      continue;
    }
    let replay: ReplayActionData;
    try {
      replay = await decodeRpl(await store.readRawReplay(item.id));
    } catch (error) {
      exclude(item, isMissingFileError(error) ? 'missing_file' : 'corrupt_or_id_mismatch');
      continue;
    }
    if (rollbackUser && at >= ROLLBACK_FROM) {
      const participates = replay.meta.player_names.some(
        (name, seat) =>
          replay.meta.player_teams[seat] > 0 && ratingUsernameKey(name) === SIMPLE_ROLLBACK_USERNAME,
      );
      if (participates || replayIndexHasPlayer(item, SIMPLE_ROLLBACK_USERNAME)) {
        const entries = replayResult(item, replay);
        const member =
          typeof entries === 'string'
            ? undefined
            : entries.find(({ uid }) => ratingUsernameKey(uid) === SIMPLE_ROLLBACK_USERNAME);
        if (!participates || typeof entries === 'string' || !member)
          rejectRollback('相关归档的席位或名次不一致。');
        const simple = replay.meta.ai_difficulty === 'simple';
        if (simple && !replay.meta.server_bot_seats.some((seat) => replay.meta.player_teams[seat - 1] > 0)) {
          rejectRollback('简单局缺少可核对的参赛托管 Bot。');
        }
        if (simple && at < ROLLBACK_UNTIL) {
          const verified = await GameEngine.buildReplayFromActions(replay).catch(() => undefined);
          const final = verified && (verified.patches.at(-1)?.forward ?? verified.initial);
          const rank = final && buildFinalRank(final.leaderboard);
          if (
            !rank ||
            rank.length !== item.rank.length ||
            rank.some((uid, index) => uid !== item.rank[index])
          ) {
            rejectRollback(`回放 ${item.id} 的终局校验失败或名次与归档不一致。`);
          }
        }
        rollbackReplays.push({
          id: item.id,
          at,
          simple,
          outcome: member.team === entries[0].team ? 'win' : 'loss',
        });
      }
    }
    const unratedReason = getMatchUnratedReason(replay.meta.ai_difficulty, replay.meta.player_teams);
    if (unratedReason) {
      exclude(item, unratedReason);
      continue;
    }
    const result = replayResult(item, replay);
    if (typeof result === 'string') {
      exclude(item, result);
      continue;
    }
    const members = result.flatMap((entry) => {
      const key = ratingUsernameKey(entry.uid);
      const user = legacy.get(key);
      const games = user?.ratingGames ?? 0;
      if (!user || !Number.isSafeInteger(games) || games < user.history.length || user.rating === undefined)
        return [];
      const after = user.history.findIndex((point) => point.t >= at);
      const anchor = user.history[after];
      if (
        !anchor ||
        anchor.t > at + ANCHOR_DELAY_MS ||
        (user.history[after + 1]?.t ?? Infinity) <= at + ANCHOR_DELAY_MS ||
        archiveTimes.get(key)?.filter((time) => time <= anchor.t && anchor.t <= time + ANCHOR_DELAY_MS)
          .length !== 1 ||
        (after === user.history.length - 1 && anchor.r !== oldDisplayRating(user.rating, games))
      )
        return [];
      const priorGames = games - user.history.length + after;
      const before = user.history[after - 1];
      if (priorGames > 0 && (!before || !Number.isInteger(before.r) || before.r <= 0)) return [];
      const rating =
        priorGames === 0 ? LEGACY_INITIAL_RATING : before.r + LEGACY_INITIAL_RATING / 2 ** priorGames;
      const state = calibration.get(key);
      const ratingVolatility = state?.ratingVolatility ?? GLICKO2.initialVolatility;
      const ratingDeviation = inflateDeviation(
        state?.ratingDeviation ?? experienceDeviation(priorGames),
        ratingVolatility,
        at - (state?.at ?? before?.t ?? at),
      );
      return [{ ...entry, key, rating, ratingDeviation, ratingVolatility, settledAt: anchor.t }];
    });
    if (members.length !== result.length) {
      exclude(item, 'missing_or_ambiguous_anchor');
      continue;
    }
    const opponentsFor = compareTeams(members);
    for (const member of members) {
      const { ratingDeviation, ratingVolatility } = updateGlicko2(member, opponentsFor(member.team));
      calibration.set(member.key, { ratingDeviation, ratingVolatility, at });
      const snapshot = updated.get(member.key)!;
      snapshot.lastPlayedAt = Math.max(snapshot.lastPlayedAt, member.settledAt);
    }
    report.included += 1;
  }
  for (const [key, state] of calibration) {
    const snapshot = updated.get(key)!;
    snapshot.ratingDeviation = inflateDeviation(
      state.ratingDeviation,
      state.ratingVolatility,
      now - state.at,
    );
    snapshot.ratingVolatility = state.ratingVolatility;
  }
  if (rollbackUser) {
    const rollback = reconcileSimpleBotRollback(rollbackUser, rollbackReplays, now);
    report.simpleBotRollback = rollback;
    if (rollback.matches.length > 0) {
      const snapshot = updated.get(SIMPLE_ROLLBACK_USERNAME)!;
      snapshot.rating = rollback.ratingAfter;
      snapshot.ratingGames = rollback.gamesAfter;
      snapshot.lastPlayedAt = rollback.lastPlayedAtAfter;
      snapshot.ratingHistory = [{ t: now, r: snapshot.rating, migration: true }];
      if (!calibration.has(SIMPLE_ROLLBACK_USERNAME)) {
        snapshot.ratingDeviation = defaultDeviation(rollback.gamesAfter, rollback.lastPlayedAtAfter, now);
      }
    }
  }
  report.calibratedUsers = calibration.size;
  report.defaultUsers = report.users - calibration.size;
  return { updated, report };
}
