import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { deserialize } from 'node:v8';
import { GameEngine } from './game-engine';
import { GLICKO2, inflateDeviation, publicRating, ratingUsernameKey, settleGlicko2 } from './glicko2';
import type { GlickoRating } from './glicko2';
import { getMatchUnratedReason } from './rating-eligibility';
import { getReplayId } from './replay-store';
import { decodeRpl, hasRplMagic } from './rpl';
import type { GameResultEntry, ReplayActionData, ReplayListItem, UnratedReason } from './types';

export const RATING_RECALCULATION_VERSION = 2;
export const RATING_HISTORY_MAX = 1000;
export const legacyInitialRating = 1200;

export interface RatingHistoryPoint {
  t: number;
  r: number;
}

interface RatingAccount {
  username: string;
  createdAt: number;
  rating?: number;
  ratingGames?: number;
  ratingHistory?: RatingHistoryPoint[];
}

interface RatingState extends GlickoRating {
  ratingGames: number;
  lastPlayedAt: number;
  lastGameAt: number;
  ratingDeviationAt: number;
  ratingHistory: RatingHistoryPoint[];
}

interface Window {
  cutoff: number;
  unratedFrom: number;
  stoppedAt: number;
  expectedReplays: number;
}

interface Match {
  id: string;
  archivedAt: number;
  result: GameResultEntry[];
  unrated?: UnratedReason;
  source: string;
}

interface VerifiedReplay {
  meta: Pick<ReplayActionData['meta'], 'player_names' | 'player_teams' | 'ai_difficulty'>;
  totalTurns: number;
  terminal: Awaited<ReturnType<typeof GameEngine.verifyReplayResult>>;
  source: string;
}

type HistoricalExclusion =
  | 'unsupported_archive_format'
  | 'historical_invalid_structure'
  | 'historical_reconstruction_failed'
  | 'historical_terminal_mismatch';

export type ArchiveVerifier = (
  item: ReplayListItem,
  bytes: Buffer,
) => Promise<VerifiedReplay | HistoricalExclusion>;

type Exclusion =
  | HistoricalExclusion
  | 'id_mismatch'
  | 'invalid_rkl1'
  | 'incomplete_index_result'
  | 'invalid_participants'
  | 'engine_map_mismatch'
  | 'engine_terminal_checksum'
  | 'engine_operation_mismatch'
  | 'engine_reconstruction_failed'
  | 'index_result_mismatch'
  | 'insufficient_account_teams';

function accountIndex(accounts: readonly RatingAccount[]) {
  const indexed = new Map<string, RatingAccount>();
  for (const account of accounts) {
    const key = typeof account?.username === 'string' && ratingUsernameKey(account.username);
    if (!key || indexed.has(key) || !Number.isSafeInteger(account.createdAt) || account.createdAt < 0)
      throw new Error('用户库存在无效或重复的账号键。');
    indexed.set(key, account);
  }
  return indexed;
}

function initialState(
  account: RatingAccount,
  legacy: RatingAccount | undefined,
  cutoff: number,
): RatingState {
  const history = legacy?.ratingHistory ?? [];
  if (
    !Array.isArray(history) ||
    history.some(
      (point, index) =>
        !Number.isSafeInteger(point?.t) ||
        point.t <= 0 ||
        !Number.isFinite(point.r) ||
        (index > 0 && history[index - 1].t >= point.t),
    ) ||
    (legacy?.ratingGames !== undefined &&
      (!Number.isSafeInteger(legacy.ratingGames) || legacy.ratingGames < 0))
  )
    throw new Error('旧 Elo 数据包含无效的场数或历史点。');
  const prefix = history.filter((point) => point.t < cutoff);
  const last = prefix.at(-1);
  const ratingGames = Math.max(0, (legacy?.ratingGames ?? 0) - (history.length - prefix.length));
  const experienceDeviation =
    GLICKO2.maxDeviation - ((GLICKO2.maxDeviation - 100) * Math.min(20, ratingGames)) / 20;
  const ratingDeviation = last
    ? inflateDeviation(experienceDeviation, GLICKO2.initialVolatility, cutoff - last.t)
    : GLICKO2.maxDeviation;
  return {
    rating: last ? last.r + legacyInitialRating / 2 ** ratingGames : legacyInitialRating,
    ratingGames,
    lastPlayedAt: last?.t ?? 0,
    lastGameAt: last?.t ?? 0,
    ratingDeviation,
    ratingVolatility: GLICKO2.initialVolatility,
    ratingDeviationAt: Math.max(cutoff, account.createdAt),
    ratingHistory: prefix.slice(-RATING_HISTORY_MAX),
  };
}

function sameOrder(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((name, index) => name === second[index]);
}

function engineExclusion(error: unknown): Exclusion {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('地图尺寸')) return 'engine_map_mismatch';
  if (message.includes('终局校验')) return 'engine_terminal_checksum';
  if (message.includes('未能执行') || message.includes('提前结束') || message.includes('投降时序'))
    return 'engine_operation_mismatch';
  return 'engine_reconstruction_failed';
}

async function verifyMatch(
  item: ReplayListItem,
  bytes: Buffer,
  unratedFrom: number,
  verifyHistorical?: ArchiveVerifier,
): Promise<Match | Exclusion> {
  if (getReplayId(bytes) !== item.id) return 'id_mismatch';
  let verified: VerifiedReplay;
  if (hasRplMagic(bytes)) {
    let replay: ReplayActionData;
    try {
      replay = await decodeRpl(bytes);
    } catch {
      return 'invalid_rkl1';
    }
    try {
      verified = {
        meta: replay.meta,
        totalTurns: replay.total_turns,
        terminal: await GameEngine.verifyReplayResult(replay),
        source: 'RKL1',
      };
    } catch (error) {
      return engineExclusion(error);
    }
  } else {
    const historical = await verifyHistorical?.(item, bytes);
    if (typeof historical === 'string') return historical;
    if (!historical) return 'unsupported_archive_format';
    verified = historical;
  }
  const { meta, terminal, totalTurns, source } = verified;
  const seats = new Map<string, number>();
  const keys = new Set<string>();
  for (const [seat, name] of meta.player_names.entries()) {
    const team = meta.player_teams[seat];
    if (team === 0) continue;
    const key = ratingUsernameKey(name);
    if (!key || keys.has(key) || team <= 0) return 'invalid_participants';
    keys.add(key);
    seats.set(name, team);
  }
  if (new Set(seats.values()).size < 2) return 'invalid_participants';
  if (
    item.turn !== Math.floor(totalTurns / 2) ||
    !Array.isArray(item.rank) ||
    item.rank.length !== seats.size ||
    new Set(item.rank).size !== seats.size ||
    item.rank.some((name) => !seats.has(name)) ||
    (item.teams !== undefined &&
      (!Array.isArray(item.teams) || item.teams.some((team) => !Array.isArray(team?.members))))
  )
    return 'incomplete_index_result';
  if (
    !sameOrder(terminal.rank, item.rank) ||
    (item.teams &&
      (item.teams.length !== terminal.teams.length ||
        item.teams.some(
          (team, index) =>
            team.color !== terminal.teams[index].color ||
            !sameOrder(team.members, terminal.teams[index].members),
        )))
  )
    return 'index_result_mismatch';
  const archivedAt = item.time * 1000;
  return {
    id: item.id,
    archivedAt,
    source,
    result: terminal.rank.map((uid, index) => ({ uid, team: seats.get(uid)!, rank: index + 1 })),
    unrated:
      archivedAt >= unratedFrom ? getMatchUnratedReason(meta.ai_difficulty, [...seats.values()]) : undefined,
  };
}

export async function recalculateRatings<Account extends RatingAccount>(
  currentUsers: readonly Account[],
  legacyUsers: readonly RatingAccount[],
  replayDir: string,
  window: Window,
  onRead?: (count: number) => void,
  verifyHistorical?: ArchiveVerifier,
) {
  const { cutoff, stoppedAt, unratedFrom, expectedReplays } = window;
  if (
    ![cutoff, stoppedAt, unratedFrom, expectedReplays].every(Number.isSafeInteger) ||
    cutoff > unratedFrom ||
    unratedFrom > stoppedAt ||
    expectedReplays < 1
  )
    throw new Error('重算窗口参数无效。');
  const current = accountIndex(currentUsers);
  const legacy = accountIndex(legacyUsers);
  const states = new Map(
    [...current].map(([key, account]) => [key, initialState(account, legacy.get(key), cutoff)]),
  );
  const index = deserialize(await readFile(path.join(replayDir, 'index.bin'))) as ReplayListItem[];
  if (!Array.isArray(index)) throw new Error('主回放索引无效。');
  const candidates = index.filter((item) => item?.time * 1000 >= cutoff && item.time * 1000 <= stoppedAt);
  const files = new Set((await readdir(replayDir)).filter((name) => name.endsWith('.rpl')));
  const unique = new Set(candidates.map((item) => item.id));
  if (
    candidates.length !== expectedReplays ||
    unique.size !== candidates.length ||
    files.size !== unique.size ||
    candidates.some(
      (item) =>
        !Number.isSafeInteger(item.time) ||
        !/^[0-9A-Za-z+-]{12}$/.test(item.id) ||
        !files.has(`${item.id}.rpl`),
    )
  )
    throw new Error(
      `回放窗口文件与主索引不一致（预期 ${expectedReplays}，索引 ${candidates.length}，唯一 ID ${unique.size}，文件 ${files.size}）。`,
    );
  candidates.sort((first, second) => first.time - second.time || (first.id < second.id ? -1 : 1));
  const exclusions: { id: string; reason: Exclusion }[] = [];
  const unrated: { id: string; reason: UnratedReason; participants: string[] }[] = [];
  const ratedGameIds = new Set<string>();
  const encounters = new Map<string, number>();
  const unknownAccounts = new Map<string, number>();
  const preRegistration = new Map<string, number>();
  const verifiedSources: Record<string, number> = {};
  const ratedSources: Record<string, number> = {};
  let read = 0;
  let lastSettlementAt = 0;
  let trimmedHistoryPoints = 0;
  for (const item of candidates) {
    const bytes = await readFile(path.join(replayDir, `${item.id}.rpl`));
    const match = await verifyMatch(item, bytes, unratedFrom, verifyHistorical);
    onRead?.(++read);
    if (typeof match === 'string') {
      exclusions.push({ id: item.id, reason: match });
      continue;
    }
    verifiedSources[match.source] = (verifiedSources[match.source] ?? 0) + 1;
    const legalSeats = new Set<string>();
    let earliestAt = match.archivedAt;
    for (const entry of match.result) {
      const key = ratingUsernameKey(entry.uid);
      const user = current.get(key);
      if (!user) {
        unknownAccounts.set(key, (unknownAccounts.get(key) ?? 0) + 1);
      } else if (user.createdAt > Math.min(match.archivedAt + 999, stoppedAt)) {
        preRegistration.set(key, (preRegistration.get(key) ?? 0) + 1);
      } else {
        legalSeats.add(key);
        earliestAt = Math.max(earliestAt, user.createdAt);
      }
    }
    if (match.unrated) {
      unrated.push({ id: item.id, reason: match.unrated, participants: match.result.map(({ uid }) => uid) });
      continue;
    }
    const at = Math.max(earliestAt, lastSettlementAt + 1);
    if (at > Math.min(match.archivedAt + 999, stoppedAt)) throw new Error('归档秒内无足够空间安排历史时间。');
    const updated = settleGlicko2(
      match.result,
      (username) => {
        const key = ratingUsernameKey(username);
        if (!legalSeats.has(key)) return;
        const state = states.get(key)!;
        return {
          ...state,
          ratingDeviation: inflateDeviation(
            state.ratingDeviation,
            state.ratingVolatility,
            at - state.ratingDeviationAt,
          ),
        };
      },
      false,
    );
    if (!updated.size) {
      exclusions.push({ id: item.id, reason: 'insufficient_account_teams' });
      continue;
    }
    for (const [key, rating] of updated) {
      const state = states.get(key)!;
      Object.assign(state, rating, { lastPlayedAt: at, lastGameAt: at, ratingDeviationAt: at });
      state.ratingGames++;
      state.ratingHistory.push({
        t: at,
        r: publicRating(rating.rating, state.ratingGames, legacyInitialRating),
      });
      if (state.ratingHistory.length > RATING_HISTORY_MAX) {
        state.ratingHistory.shift();
        trimmedHistoryPoints++;
      }
      encounters.set(key, (encounters.get(key) ?? 0) + 1);
    }
    lastSettlementAt = at;
    ratedGameIds.add(item.id);
    ratedSources[match.source] = (ratedSources[match.source] ?? 0) + 1;
  }
  const users = currentUsers.map((account) => {
    const state = states.get(ratingUsernameKey(account.username))!;
    if (state.ratingDeviationAt > stoppedAt) throw new Error('当前用户库包含停服后创建的账号。');
    return {
      ...account,
      ...state,
      ratingDeviation: inflateDeviation(
        state.ratingDeviation,
        state.ratingVolatility,
        stoppedAt - state.ratingDeviationAt,
      ),
      ratingDeviationAt: stoppedAt,
    };
  });
  const countReasons = (rows: readonly { reason: string }[]) => {
    const counts: Record<string, number> = {};
    for (const { reason } of rows) counts[reason] = (counts[reason] ?? 0) + 1;
    return counts;
  };
  const summary = {
    method: 'hybrid-recalculation' as const,
    window,
    indexEntries: index.length,
    indexedWindow: candidates.length,
    read,
    rated: ratedGameIds.size,
    unrated: unrated.length,
    excluded: exclusions.length,
    unratedReasons: countReasons(unrated),
    exclusionReasons: countReasons(exclusions),
    verifiedSources,
    ratedSources,
    participatingAccounts: encounters.size,
    trimmedHistoryPoints,
    legacyAccounts: legacy.size,
    currentAccounts: current.size,
    legacyWithoutPrefix: [...current.keys()].filter((key) => {
      const account = legacy.get(key);
      return account && !account.ratingHistory?.some(({ t }) => t < cutoff);
    }).length,
    legacyWithoutPrefixWithGames: [...legacy].filter(
      ([key, user]) =>
        current.has(key) && user.ratingGames > 0 && !user.ratingHistory?.some(({ t }) => t < cutoff),
    ).length,
  };
  return {
    users,
    ratedGameIds,
    summary,
    exclusions,
    unrated,
    encounters,
    unknownAccounts,
    preRegistration,
    legacy,
  };
}
