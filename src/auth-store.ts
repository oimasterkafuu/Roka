import { isValidLastGameAt } from './rating-activity';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { serialize } from 'node:v8';
import type { DisciplineType } from './server/auto-ban-policy';
import type { AiDifficulty, FeedPost, GameResultEntry, ReplayListItem, UnratedReason } from './types';
import { getMatchUnratedReason } from './rating-eligibility';
import { GLICKO2, inflateDeviation, isProvisionalRating, publicRating, settleGlicko2 } from './glicko2';
import type { RatingView } from './glicko2';
import { RATING_HISTORY_MAX, RATING_RECALCULATION_VERSION } from './rating-recalculation';
import type { RatingHistoryPoint } from './rating-recalculation';
import { normalizeIpToken } from './server/client-ip';
import { IP_ACTIVITY_WRITE_THROTTLE_MS, IP_HISTORY_MAX } from './server/security-audit';
import {
  CoalescingFileWriter,
  decodeBinary,
  encodeBinary,
  encodeRawBinary,
  isMissingFileError,
  readFileWithBackup,
  writeFileAtomicWithBackup,
} from './binary-store';

export interface BanRecord {
  startedAt: number;
  bannedUntil: number;
  type: DisciplineType | 'manual' | 'username';
  reason: string;
  triggeredAt: number;
  evidence: string;
}

export interface IpHistoryEntry {
  ip: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface DisciplineRecord {
  occurredAt: number;
  type: DisciplineType | 'normal_surrender' | 'leave' | 'disconnect_timeout';
  turn: number;
  elapsedMs: number;
  evidence: string;
  // 本局实际玩家总数；旧数据无此字段按 undefined 兼容（用于区分 1v1 对局的 afk）。
  playerCount?: number;
}

export interface GithubLinkRecord {
  id: number;
  login: string;
  linkedAt: number;
  accessTokenEncrypted: string;
  starred?: boolean;
  starVerifiedAt?: number;
}

export interface GithubPublicProfile {
  login: string;
  htmlUrl: string;
  starred: boolean;
  starState: 'starred' | 'not-starred' | 'unknown' | 'stale';
  starVerifiedAt: number | null;
}

export type ReferralStatus = 'pending' | 'active' | 'excluded';

export interface ReferralAttribution {
  invitee: string;
  referrer: string;
  registeredAt: number;
  status: ReferralStatus;
  activatedAt?: number;
  activationGameId?: string;
  excludedAt?: number;
  exclusionReason?: string;
}

export interface AmbassadorSummary {
  activatedCount: number;
  badgeLevel: number;
}

export interface AmbassadorWallEntry extends AmbassadorSummary {
  username: string;
}

export interface ReferralConversion {
  clicks: number;
  registrations: number;
  activations: number;
  excluded: number;
}

export type ReferralAdminEntry = ReferralAttribution;

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_LENGTH_ERROR = '密码长度必须在 6 到 72 位之间。';
const isValidPasswordLength = (password: string): boolean => password.length >= 6 && password.length <= 72;

export class PasswordChangedDuringLoginError extends Error {}

type PasswordVerification = {
  username: string;
  createSession: (loginIp?: string) => Promise<string>;
};

type PasswordChangeResult = { revokedSessionIds: string[] } | { status: 400 | 401; error: string };

export interface UserSession {
  sid: string;
  createdAt: number;
  expiresAt: number;
}

export interface StoredUser {
  username: string;
  passwordSalt: string;
  passwordHash: string;
  accountAssociationIsolatedAt?: number;
  accountAssociationIsolationReason?: 'password-changed';
  /** Legacy single sid, consumed on load. New writes use sessions. */
  sessionId?: string | null;
  sessions?: UserSession[];
  createdAt: number;
  updatedAt: number;
  rating?: number;
  ratingGames?: number;
  ratingDeviation?: number;
  ratingVolatility?: number;
  lastPlayedAt?: number;
  ratingDeviationAt?: number;
  // 对局积分；旧数据缺省时按 0 处理。
  points?: number;
  isAdmin?: boolean;
  // 超级管理员：仅首个注册用户一人，不可被剥夺、不可被封禁。
  // 旧数据无此字段，启动时由 migrateRoles 把首个用户（原有 admin）升级为超管（向后兼容）。
  isSuperAdmin?: boolean;
  // 封禁截止时间的 Unix 毫秒时间戳；-1 表示永久封禁；缺省表示未封禁。
  // 到期不解数据，读取时惰性判定为已解除（见 getBanStatus）。
  bannedUntil?: number;
  currentBan?: BanRecord;
  banHistory?: BanRecord[];
  disciplineHistory?: DisciplineRecord[];
  automaticBanCount?: number;
  ratingHistory?: RatingHistoryPoint[];
  // 最后在线时间：用户最近一次有效请求/动作的时间，由 presence-service 统一维护
  // （本字段只是它的持久化落盘）。旧数据无此字段，读取时按 undefined 处理（向后兼容）。
  lastSeenAt?: number;
  // 最后比赛时间：最近一次对局结算（applyRatedGame）的时间。排行榜活跃口径只认
  // 本字段——登录/上线不再续命。旧数据无此字段，读取时按 undefined 处理（向后兼容）。
  lastGameAt?: number;
  registeredIp?: string;
  lastIp?: string;
  lastIpAt?: number;
  ipHistory?: IpHistoryEntry[];
  github?: GithubLinkRecord;
}

export interface PublicProfile extends RatingView {
  username: string;
  maxRating: number;
  points: number;
  level: UserLevelProgress;
  ratingRawRank: number | null;
  ratingDisplayRank: string;
  createdAt: number;
  isAdmin: boolean;
  ratingHistory: RatingHistoryPoint[];
  github?: GithubPublicProfile;
  ambassador: AmbassadorSummary;
}

export interface UserLevelProgress {
  level: number;
  points: number;
  currentLevelPoints: number;
  nextLevelPoints: number | null;
  progress: number;
}

export interface PointsRankEntry {
  username: string;
  points: number;
  level: UserLevelProgress;
  rawRank: number;
  displayRank: string;
}

export interface TopRatedEntry extends RatingView {
  username: string;
}

export interface AdminUserEntry extends RatingView {
  username: string;
  createdAt: number;
  lastSeenAt: number | null;
  registeredIp: string | null;
  lastIp: string | null;
  lastIpAt: number | null;
  ipHistory: IpHistoryEntry[];
  isAdmin: boolean;
  isSuperAdmin: boolean;
  /** -1 表示永久封禁；null 表示未封禁。 */
  bannedUntil: number | null;
  ban: BanRecord | null;
  banHistory: BanRecord[];
}

export interface BanStatus {
  banned: boolean;
  /** -1 表示永久封禁；banned=false 时为 null。 */
  bannedUntil: number | null;
  ban: BanRecord | null;
}

const formatBanDeadline = (timestamp: number): string => {
  const d = new Date(timestamp);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const formatBanMessage = (banStatus: BanStatus): string => {
  const reason = banStatus.ban?.reason?.trim() || '管理员封禁';
  const deadline = banStatus.bannedUntil === -1 ? '永久' : formatBanDeadline(banStatus.bannedUntil ?? 0);
  return `该账号已被封禁。理由：${reason}。解除时间：${deadline}。`;
};

interface UserFile {
  users: StoredUser[];
  pointsMigrationVersion?: number;
  referrals?: ReferralAttribution[];
  referralClicks?: Record<string, number>;
  ratingSystemVersion?: number;
  ratingMigratedAt?: number;
  ratingMigrationReport?: { method: 'hybrid-recalculation' | 'fresh-store' };
  ratedGameIds?: Set<string>;
}
type RatingMetadata = Pick<
  UserFile,
  'ratingSystemVersion' | 'ratingMigratedAt' | 'ratingMigrationReport' | 'ratedGameIds'
>;

const RATING_SYSTEM_VERSION = 3;
const RATING_SCALE_INCREASE = 300;

export const GAME_BASE_POINTS = 40;
export const RANK_BONUS_MIN = 40;
export const RANK_BONUS_MAX = 100;
export const POST_POINTS = 30;
export const RECEIVED_INTERACTION_POINTS = 10;
export const LIKE_POINTS = 10;
export const COMMENT_POINTS = 20;
export const POINTS_MIGRATION_VERSION = 1;
/** @deprecated 使用 getGamePoints(place, totalPlayers)。 */
export const GAME_POINTS = GAME_BASE_POINTS;
export const LEVEL_THRESHOLDS = [0, 100, 1000, 10000, 30000, 100000] as const;
export const AMBASSADOR_BADGE_THRESHOLDS = [1, 3, 10, 25] as const;

export const getAmbassadorBadgeLevel = (activatedCount: number): number => {
  const count = Number.isFinite(activatedCount) ? Math.max(0, Math.floor(activatedCount)) : 0;
  return AMBASSADOR_BADGE_THRESHOLDS.filter((threshold) => count >= threshold).length;
};

export const getGamePoints = (place: number, totalPlayers: number): number => {
  const normalizedPlace = Math.max(1, Math.floor(place));
  const normalizedPlayers = Math.max(normalizedPlace, Math.floor(totalPlayers));
  const rankBonus = Math.min(
    RANK_BONUS_MAX,
    Math.max(RANK_BONUS_MIN, RANK_BONUS_MIN + 10 * (normalizedPlayers - normalizedPlace)),
  );
  return GAME_BASE_POINTS + rankBonus;
};

const addPoints = (points: Map<string, number>, username: string, value: number): void => {
  const key = username.trim().toLowerCase();
  if (key) points.set(key, (points.get(key) ?? 0) + value);
};

export const calculateHistoricalPoints = (
  replays: ReplayListItem[],
  posts: FeedPost[],
): Map<string, number> => {
  const points = new Map<string, number>();
  for (const replay of replays) {
    const players = [
      ...new Set(
        (replay.rank ?? [])
          .filter((username) => typeof username === 'string')
          .map((username) => username.trim().toLowerCase()),
      ),
    ];
    players.forEach((username, index) =>
      addPoints(points, username, getGamePoints(index + 1, players.length)),
    );
  }
  for (const post of posts) {
    addPoints(points, post.author, POST_POINTS);
    for (const username of post.likes ?? []) {
      if (username.trim().toLowerCase() !== post.author.trim().toLowerCase()) {
        addPoints(points, post.author, RECEIVED_INTERACTION_POINTS);
        addPoints(points, username, LIKE_POINTS);
      }
    }
    for (const comment of post.comments ?? []) {
      addPoints(points, post.author, RECEIVED_INTERACTION_POINTS);
      addPoints(points, comment.author, COMMENT_POINTS);
    }
  }
  return points;
};

export const getUserLevelProgress = (rawPoints: number): UserLevelProgress => {
  const points = Number.isFinite(rawPoints) ? Math.max(0, Math.floor(rawPoints)) : 0;
  let levelIndex = 0;
  for (let index = 1; index < LEVEL_THRESHOLDS.length; index += 1) {
    if (points < LEVEL_THRESHOLDS[index]) {
      break;
    }
    levelIndex = index;
  }
  const currentLevelPoints = LEVEL_THRESHOLDS[levelIndex];
  const nextLevelPoints = LEVEL_THRESHOLDS[levelIndex + 1] ?? null;
  const progress =
    nextLevelPoints === null
      ? 1
      : (points - currentLevelPoints) / Math.max(1, nextLevelPoints - currentLevelPoints);
  return {
    level: levelIndex + 1,
    points,
    currentLevelPoints,
    nextLevelPoints,
    progress: Math.max(0, Math.min(1, progress)),
  };
};

export const displayPointsRank = (rawRank: number): string => {
  if (!Number.isFinite(rawRank) || rawRank < 1) return '-';
  const rank = Math.floor(rawRank);
  if (rank <= 20) return String(rank);
  if (rank <= 50) return '20+';
  if (rank <= 100) return '50+';
  if (rank <= 200) return '100+';
  if (rank <= 500) return '200+';
  return '500+';
};

export const displayRatingRank = (rawRank: number): string => {
  if (!Number.isFinite(rawRank) || rawRank < 1) return '-';
  const rank = Math.floor(rawRank);
  if (rank <= 20) return String(rank);
  if (rank <= 50) return '20+';
  if (rank <= 100) return '50+';
  if (rank <= 200) return '100+';
  return '200+';
};

/**
 * 排行榜不活跃下榜阈值：≥7 天没有比赛即从榜单隐藏（rating 数据保留，
 * 重新结算一局后立即回榜）。活跃只认比赛（lastGameAt，对局结算刷新）；
 * 登录、上线不再算活跃。
 */
export const LEADERBOARD_INACTIVITY_MS = 7 * 24 * 3600 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const toBanRecord = (value: unknown): BanRecord | null => {
  if (!isRecord(value)) return null;
  if (
    typeof value.startedAt !== 'number' ||
    typeof value.bannedUntil !== 'number' ||
    typeof value.type !== 'string' ||
    typeof value.reason !== 'string' ||
    typeof value.triggeredAt !== 'number' ||
    typeof value.evidence !== 'string'
  )
    return null;
  return {
    startedAt: value.startedAt,
    bannedUntil: value.bannedUntil,
    type: value.type as BanRecord['type'],
    reason: value.reason,
    triggeredAt: value.triggeredAt,
    evidence: value.evidence,
  };
};

const toDisciplineRecord = (value: unknown): DisciplineRecord | null => {
  if (!isRecord(value)) return null;
  if (
    typeof value.occurredAt !== 'number' ||
    typeof value.type !== 'string' ||
    typeof value.turn !== 'number' ||
    typeof value.elapsedMs !== 'number' ||
    typeof value.evidence !== 'string'
  )
    return null;
  return {
    occurredAt: value.occurredAt,
    type: value.type as DisciplineType,
    turn: value.turn,
    elapsedMs: value.elapsedMs,
    evidence: value.evidence,
    playerCount:
      typeof value.playerCount === 'number' && Number.isFinite(value.playerCount)
        ? value.playerCount
        : undefined,
  };
};

export const GITHUB_STAR_BADGE_MAX_AGE_MS = 60 * 60 * 1000;

const toGithubLinkRecord = (value: unknown): GithubLinkRecord | null => {
  if (!isRecord(value)) return null;
  if (
    !Number.isSafeInteger(value.id) ||
    (value.id as number) <= 0 ||
    typeof value.login !== 'string' ||
    value.login.length > 39 ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(value.login) ||
    value.login.includes('--') ||
    typeof value.linkedAt !== 'number' ||
    !Number.isFinite(value.linkedAt) ||
    typeof value.accessTokenEncrypted !== 'string' ||
    !value.accessTokenEncrypted
  ) {
    return null;
  }
  return {
    id: value.id as number,
    login: value.login,
    linkedAt: value.linkedAt,
    accessTokenEncrypted: value.accessTokenEncrypted,
    starred: typeof value.starred === 'boolean' ? value.starred : undefined,
    starVerifiedAt:
      typeof value.starVerifiedAt === 'number' && Number.isFinite(value.starVerifiedAt)
        ? value.starVerifiedAt
        : undefined,
  };
};

const toGithubPublicProfile = (github: GithubLinkRecord, now: number): GithubPublicProfile => {
  const verifiedAt =
    typeof github.starVerifiedAt === 'number' && Number.isFinite(github.starVerifiedAt)
      ? github.starVerifiedAt
      : null;
  const fresh =
    verifiedAt !== null &&
    verifiedAt > 0 &&
    verifiedAt <= now &&
    now - verifiedAt <= GITHUB_STAR_BADGE_MAX_AGE_MS;
  const starred = github.starred === true;
  const starState =
    starred && fresh
      ? 'starred'
      : github.starred === true && verifiedAt !== null
        ? 'stale'
        : github.starred === false
          ? 'not-starred'
          : 'unknown';
  return {
    login: github.login,
    htmlUrl: `https://github.com/${encodeURIComponent(github.login)}`,
    starred,
    starState,
    starVerifiedAt: verifiedAt,
  };
};

const toStoredUser = (value: unknown): StoredUser | null => {
  if (!isRecord(value)) {
    return null;
  }
  const username = value.username;
  const passwordSalt = value.passwordSalt;
  const passwordHash = value.passwordHash;
  const sessionId = value.sessionId;
  const createdAt = value.createdAt;
  const updatedAt = value.updatedAt;
  if (
    typeof username !== 'string' ||
    typeof passwordSalt !== 'string' ||
    typeof passwordHash !== 'string' ||
    (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') ||
    typeof createdAt !== 'number' ||
    typeof updatedAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    !Number.isFinite(updatedAt)
  ) {
    return null;
  }
  const sessions: UserSession[] = Array.isArray(value.sessions)
    ? value.sessions
        .filter(
          (entry): entry is UserSession =>
            isRecord(entry) &&
            typeof entry.sid === 'string' &&
            entry.sid.length > 0 &&
            typeof entry.createdAt === 'number' &&
            Number.isFinite(entry.createdAt) &&
            typeof entry.expiresAt === 'number' &&
            Number.isFinite(entry.expiresAt) &&
            entry.expiresAt > entry.createdAt &&
            entry.expiresAt <= entry.createdAt + SESSION_TTL_MS,
        )
        .map(({ sid, createdAt, expiresAt }) => ({ sid, createdAt, expiresAt }))
    : typeof sessionId === 'string' && sessionId.length > 0
      ? [{ sid: sessionId, createdAt, expiresAt: updatedAt + SESSION_TTL_MS }]
      : [];
  // Legacy data has no login time. Its last update bounds migration expiry;
  // the original JWT exp still limits the actual remaining lifetime.
  if (!Array.isArray(value.sessions) && sessions.length) sessions[0].createdAt = updatedAt;
  const rating = value.rating;
  const ratingGames = value.ratingGames;
  const points = value.points;
  const lastSeenAt = value.lastSeenAt;
  const bannedUntil = value.bannedUntil;
  const currentBan = toBanRecord(value.currentBan);
  const banHistory = (Array.isArray(value.banHistory) ? value.banHistory : [])
    .map(toBanRecord)
    .filter((item): item is BanRecord => item !== null);
  const disciplineHistory = (Array.isArray(value.disciplineHistory) ? value.disciplineHistory : [])
    .map(toDisciplineRecord)
    .filter((item): item is DisciplineRecord => item !== null);
  const ratingHistoryRaw = Array.isArray(value.ratingHistory) ? value.ratingHistory : [];
  const ratingHistory: RatingHistoryPoint[] = [];
  for (const point of ratingHistoryRaw) {
    if (
      isRecord(point) &&
      typeof point.t === 'number' &&
      Number.isFinite(point.t) &&
      typeof point.r === 'number' &&
      Number.isFinite(point.r)
    ) {
      ratingHistory.push({
        t: point.t,
        r: point.r,
      });
    }
  }
  const registeredIp = typeof value.registeredIp === 'string' ? normalizeIpToken(value.registeredIp) : null;
  const lastIp = typeof value.lastIp === 'string' ? normalizeIpToken(value.lastIp) : null;
  const ipHistory: IpHistoryEntry[] = [];
  for (const item of Array.isArray(value.ipHistory) ? value.ipHistory : []) {
    if (!isRecord(item) || typeof item.ip !== 'string') continue;
    const ip = normalizeIpToken(item.ip);
    if (
      !ip ||
      typeof item.firstSeenAt !== 'number' ||
      !Number.isFinite(item.firstSeenAt) ||
      typeof item.lastSeenAt !== 'number' ||
      !Number.isFinite(item.lastSeenAt)
    )
      continue;
    ipHistory.push({ ip, firstSeenAt: item.firstSeenAt, lastSeenAt: item.lastSeenAt });
  }
  return {
    username,
    passwordSalt,
    passwordHash,
    accountAssociationIsolatedAt:
      typeof value.accountAssociationIsolatedAt === 'number' &&
      Number.isSafeInteger(value.accountAssociationIsolatedAt) &&
      value.accountAssociationIsolatedAt >= 0
        ? value.accountAssociationIsolatedAt
        : undefined,
    accountAssociationIsolationReason:
      value.accountAssociationIsolationReason === 'password-changed' ? 'password-changed' : undefined,
    sessionId: typeof sessionId === 'string' ? sessionId : undefined,
    sessions,
    createdAt,
    updatedAt,
    rating: typeof rating === 'number' && Number.isFinite(rating) ? rating : undefined,
    ratingGames: typeof ratingGames === 'number' && Number.isFinite(ratingGames) ? ratingGames : undefined,
    ratingDeviation: typeof value.ratingDeviation === 'number' ? value.ratingDeviation : undefined,
    ratingVolatility: typeof value.ratingVolatility === 'number' ? value.ratingVolatility : undefined,
    lastPlayedAt: typeof value.lastPlayedAt === 'number' ? value.lastPlayedAt : undefined,
    ratingDeviationAt: typeof value.ratingDeviationAt === 'number' ? value.ratingDeviationAt : undefined,
    points: typeof points === 'number' && Number.isFinite(points) ? points : undefined,
    isAdmin: value.isAdmin === true ? true : undefined,
    isSuperAdmin: value.isSuperAdmin === true ? true : undefined,
    bannedUntil: typeof bannedUntil === 'number' && Number.isFinite(bannedUntil) ? bannedUntil : undefined,
    currentBan: currentBan ?? undefined,
    banHistory,
    disciplineHistory,
    automaticBanCount:
      typeof value.automaticBanCount === 'number' && Number.isFinite(value.automaticBanCount)
        ? value.automaticBanCount
        : undefined,
    ratingHistory,
    lastSeenAt: typeof lastSeenAt === 'number' && Number.isFinite(lastSeenAt) ? lastSeenAt : undefined,
    lastGameAt:
      typeof value.lastGameAt === 'number' && Number.isFinite(value.lastGameAt)
        ? value.lastGameAt
        : undefined,
    registeredIp: registeredIp ?? undefined,
    lastIp: lastIp ?? undefined,
    lastIpAt:
      typeof value.lastIpAt === 'number' && Number.isFinite(value.lastIpAt) ? value.lastIpAt : undefined,
    ipHistory: ipHistory.slice(-IP_HISTORY_MAX),
    github: toGithubLinkRecord(value.github) ?? undefined,
  };
};

const toReferralAttribution = (value: unknown): ReferralAttribution | null => {
  if (!isRecord(value)) return null;
  const status = value.status;
  if (
    typeof value.invitee !== 'string' ||
    typeof value.referrer !== 'string' ||
    typeof value.registeredAt !== 'number' ||
    !Number.isFinite(value.registeredAt) ||
    (status !== 'pending' && status !== 'active' && status !== 'excluded')
  ) {
    return null;
  }
  return {
    invitee: value.invitee,
    referrer: value.referrer,
    registeredAt: value.registeredAt,
    status,
    ...(typeof value.activatedAt === 'number' && Number.isFinite(value.activatedAt)
      ? { activatedAt: value.activatedAt }
      : {}),
    ...(typeof value.activationGameId === 'string' ? { activationGameId: value.activationGameId } : {}),
    ...(typeof value.excludedAt === 'number' && Number.isFinite(value.excludedAt)
      ? { excludedAt: value.excludedAt }
      : {}),
    ...(typeof value.exclusionReason === 'string'
      ? { exclusionReason: value.exclusionReason.slice(0, 200) }
      : {}),
  };
};

const parseUserFile = (value: unknown): UserFile => {
  if (!isRecord(value) || !Array.isArray(value.users)) {
    throw new Error('用户数据结构无效。');
  }
  const users: StoredUser[] = [];
  for (const item of value.users) {
    const parsed = toStoredUser(item);
    if (!parsed) throw new Error('用户数据结构无效。');
    users.push(parsed);
  }
  const referrals = (Array.isArray(value.referrals) ? value.referrals : [])
    .map(toReferralAttribution)
    .filter((item): item is ReferralAttribution => item !== null);
  const referralClicks: Record<string, number> = {};
  if (isRecord(value.referralClicks)) {
    for (const [username, count] of Object.entries(value.referralClicks)) {
      if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
        referralClicks[username.trim().toLowerCase()] = Math.floor(count);
      }
    }
  }
  const ratingSystemVersion = value.ratingSystemVersion;
  if (
    (ratingSystemVersion === RATING_SYSTEM_VERSION || ratingSystemVersion === RATING_RECALCULATION_VERSION) &&
    (!Number.isFinite(value.ratingMigratedAt) ||
      !isRecord(value.ratingMigrationReport) ||
      !['hybrid-recalculation', 'fresh-store'].includes(String(value.ratingMigrationReport.method)) ||
      !(value.ratedGameIds instanceof Set) ||
      [...value.ratedGameIds].some((id) => typeof id !== 'string') ||
      users.some(
        (user) =>
          user.rating === undefined ||
          !Number.isFinite(user.lastPlayedAt) ||
          !Number.isFinite(user.ratingDeviationAt) ||
          !(user.ratingDeviation! >= GLICKO2.minDeviation && user.ratingDeviation! <= GLICKO2.maxDeviation) ||
          !(
            user.ratingVolatility! >= GLICKO2.minVolatility && user.ratingVolatility! <= GLICKO2.maxVolatility
          ),
      ))
  )
    throw new Error('已持久化的 Glicko-2 数据不完整。');
  return {
    users,
    pointsMigrationVersion:
      typeof value.pointsMigrationVersion === 'number' && Number.isFinite(value.pointsMigrationVersion)
        ? value.pointsMigrationVersion
        : 0,
    referrals,
    referralClicks,
    ratingSystemVersion: ratingSystemVersion as UserFile['ratingSystemVersion'],
    ratingMigratedAt: value.ratingMigratedAt as UserFile['ratingMigratedAt'],
    ratingMigrationReport: value.ratingMigrationReport as UserFile['ratingMigrationReport'],
    ratedGameIds: value.ratedGameIds as UserFile['ratedGameIds'],
  };
};

const isBanActive = (deadline: number | undefined, now: number): boolean =>
  deadline !== undefined && (deadline < 0 || deadline > now);

const migrateRatingScale = (source: UserFile): UserFile => ({
  ...source,
  ratingSystemVersion: RATING_SYSTEM_VERSION,
  users: source.users.map((user) => {
    if (user.rating === undefined) throw new Error('已持久化的 Glicko-2 数据不完整。');
    const rating = user.rating + RATING_SCALE_INCREASE;
    const history = user.ratingHistory;
    if (!Array.isArray(history) || history.length === 0) return { ...user, rating };

    const ratingGames = user.ratingGames ?? 0;
    const ratingHistory = history.map((point, index) => {
      const gamesAtPoint = ratingGames - history.length + index + 1;
      if (!(gamesAtPoint >= 1) || !Number.isFinite(point?.r) || point.r <= 0) return point;
      const displayRating =
        index === history.length - 1
          ? publicRating(rating, ratingGames)
          : Math.max(0, Math.round(point.r + RATING_SCALE_INCREASE * (1 - 2 ** -gamesAtPoint)));
      return { ...point, r: displayRating };
    });
    return { ...user, rating, ratingHistory };
  }),
});

const compareRatingRank = (left: StoredUser, right: StoredUser): number => {
  const ratingDiff =
    publicRating(right.rating ?? GLICKO2.origin, right.ratingGames ?? 0) -
    publicRating(left.rating ?? GLICKO2.origin, left.ratingGames ?? 0);
  return ratingDiff || left.createdAt - right.createdAt || left.username.localeCompare(right.username);
};

export class UserStore {
  private readonly binaryFilePath: string;

  private usersByKey = new Map<string, StoredUser>();

  private usersByGithubId = new Map<number, StoredUser>();

  private pointsMigrationVersion = 0;

  private referrals: ReferralAttribution[] = [];

  private referralClicks = new Map<string, number>();

  private ratingMetadata: RatingMetadata = {};

  // 写盘合并串行化：突发连续写入只压缩落盘一次（见 binary-store）。
  private readonly writer: CoalescingFileWriter;

  private readonly authMutationLocks = new Map<string, Promise<void>>();

  constructor(
    dataDir: string,
    private readonly listAccountGroups: () => readonly (readonly string[])[] = () => [],
  ) {
    this.binaryFilePath = path.join(dataDir, 'users.bin');
    this.writer = new CoalescingFileWriter(this.binaryFilePath);
  }

  async ensureReady(now = Date.now()): Promise<void> {
    await mkdir(path.dirname(this.binaryFilePath), { recursive: true });
    let userFile: UserFile;
    let ratingUpgrade: { source: Buffer; updated: UserFile } | undefined;
    try {
      const { snapshot, bytes } = await readFileWithBackup(this.binaryFilePath, async (bytes) => ({
        snapshot: await decodeBinary<UserFile>(bytes),
        bytes,
      }));
      userFile = parseUserFile(snapshot);
      if (userFile.ratingSystemVersion === RATING_RECALCULATION_VERSION) {
        const updated = migrateRatingScale(snapshot);
        userFile = parseUserFile(updated);
        ratingUpgrade = { source: bytes, updated };
      }
    } catch (error) {
      if (!isMissingFileError(error)) throw new Error('users.bin 解析失败。', { cause: error });
      userFile = { users: [] };
    }
    if (
      userFile.ratingSystemVersion !== RATING_SYSTEM_VERSION &&
      (userFile.ratingSystemVersion !== undefined || userFile.users.length > 0)
    )
      throw new Error('旧评级库需要离线混合重算，请安装已验收的 corrected-users.bin。');
    this.replaceUsers(userFile.users);
    this.pointsMigrationVersion = userFile.pointsMigrationVersion ?? 0;
    const seenInvitees = new Set<string>();
    this.referrals = (userFile.referrals ?? []).filter((referral) => {
      const inviteeKey = this.normalize(referral.invitee);
      const referrerKey = this.normalize(referral.referrer);
      const invitee = this.usersByKey.get(inviteeKey);
      const referrer = this.usersByKey.get(referrerKey);
      if (!invitee || !referrer || inviteeKey === referrerKey || seenInvitees.has(inviteeKey)) return false;
      seenInvitees.add(inviteeKey);
      referral.invitee = invitee.username;
      referral.referrer = referrer.username;
      return true;
    });
    this.referralClicks = new Map(
      Object.entries(userFile.referralClicks ?? {}).filter(([username]) =>
        this.usersByKey.has(this.normalize(username)),
      ),
    );
    let migrated = this.migrateRoles();
    for (const user of this.usersByKey.values()) {
      if (user.sessionId !== undefined) {
        delete user.sessionId;
        migrated = true;
      }
      const active = (user.sessions ?? []).filter((session) => session.expiresAt > now);
      if (active.length !== user.sessions?.length) migrated = true;
      user.sessions = active;
    }
    if (userFile.ratingSystemVersion === undefined) {
      this.ratingMetadata = {
        ratingSystemVersion: RATING_SYSTEM_VERSION,
        ratingMigratedAt: now,
        ratingMigrationReport: { method: 'fresh-store' },
        ratedGameIds: new Set(),
      };
      await this.persist();
    } else {
      this.ratingMetadata = {
        ratingSystemVersion: userFile.ratingSystemVersion,
        ratingMigratedAt: userFile.ratingMigratedAt,
        ratingMigrationReport: userFile.ratingMigrationReport,
        ratedGameIds: userFile.ratedGameIds,
      };
      if (ratingUpgrade) {
        await writeFileAtomicWithBackup(
          this.binaryFilePath,
          await encodeBinary(ratingUpgrade.updated),
          ratingUpgrade.source,
        );
      } else if (migrated) await this.persist();
    }
  }

  validateUsernameOrThrow(input: string): string {
    const username = input.trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
      throw new Error('用户名需为 3-20 位，只能包含字母、数字和下划线。');
    }
    return username;
  }

  validatePasswordOrThrow(password: string): void {
    if (!isValidPasswordLength(password)) {
      throw new Error(PASSWORD_LENGTH_ERROR);
    }
  }

  async register(
    usernameInput: string,
    password: string,
    referrerInput?: string,
    registrationIp?: string,
  ): Promise<string> {
    const username = this.validateUsernameOrThrow(usernameInput);
    this.validatePasswordOrThrow(password);

    const key = this.normalize(username);
    if (this.usersByKey.has(key)) {
      throw new Error('用户名已存在。');
    }

    const referrer = referrerInput ? this.usersByKey.get(this.normalize(referrerInput)) : undefined;
    const salt = randomBytes(16).toString('hex');
    const now = Date.now();
    const registeredIp = registrationIp ? normalizeIpToken(registrationIp) : null;
    const user: StoredUser = {
      username,
      passwordSalt: salt,
      passwordHash: this.hashPassword(password, salt),
      sessions: [],
      createdAt: now,
      updatedAt: now,
      rating: GLICKO2.origin,
      ratingGames: 0,
      ratingDeviation: GLICKO2.maxDeviation,
      ratingVolatility: GLICKO2.initialVolatility,
      lastPlayedAt: 0,
      ratingDeviationAt: now,
      points: 0,
      // 首个注册用户 = 超级管理员（同时拥有管理员权限）。
      isAdmin: this.usersByKey.size === 0 ? true : undefined,
      isSuperAdmin: this.usersByKey.size === 0 ? true : undefined,
      ratingHistory: [],
      lastGameAt: 0,
      registeredIp: registeredIp ?? undefined,
      lastIp: registeredIp ?? undefined,
      lastIpAt: registeredIp ? now : undefined,
      ipHistory: registeredIp ? [{ ip: registeredIp, firstSeenAt: now, lastSeenAt: now }] : [],
    };

    this.usersByKey.set(key, user);
    if (referrer && this.normalize(referrer.username) !== key) {
      this.referrals.push({
        invitee: user.username,
        referrer: referrer.username,
        registeredAt: now,
        status: 'pending',
      });
    }
    await this.persist();
    return user.username;
  }

  async recordReferralClick(referrerInput: string): Promise<string | null> {
    const referrer = this.usersByKey.get(this.normalize(referrerInput));
    if (!referrer) return null;
    const key = this.normalize(referrer.username);
    this.referralClicks.set(key, (this.referralClicks.get(key) ?? 0) + 1);
    await this.persist();
    return referrer.username;
  }

  async activateReferral(
    inviteeInput: string,
    gameIdInput: string,
  ): Promise<'activated' | 'duplicate' | 'ineligible'> {
    const gameId = gameIdInput.trim();
    if (!gameId || gameId.length > 64) return 'ineligible';
    const inviteeKey = this.normalize(inviteeInput);
    const referral = this.referrals.find((item) => this.normalize(item.invitee) === inviteeKey);
    if (!referral) return 'ineligible';
    if (referral.status === 'active') {
      return referral.activationGameId === gameId ? 'duplicate' : 'ineligible';
    }
    if (referral.status !== 'pending') return 'ineligible';
    const invitee = this.usersByKey.get(inviteeKey);
    const referrer = this.usersByKey.get(this.normalize(referral.referrer));
    if (!invitee || !referrer || inviteeKey === this.normalize(referrer.username)) return 'ineligible';
    referral.status = 'active';
    referral.activatedAt = Date.now();
    referral.activationGameId = gameId;
    invitee.updatedAt = referral.activatedAt;
    await this.persist();
    return 'activated';
  }

  async excludeReferral(inviteeInput: string, reasonInput: string): Promise<boolean> {
    const referral = this.referrals.find(
      (item) => this.normalize(item.invitee) === this.normalize(inviteeInput),
    );
    if (!referral || referral.status === 'excluded') return false;
    referral.status = 'excluded';
    referral.excludedAt = Date.now();
    referral.exclusionReason = reasonInput.trim().slice(0, 200) || '管理员复核排除';
    await this.persist();
    return true;
  }

  listReferralsForAdmin(): ReferralAdminEntry[] {
    return this.referrals.map((referral) => ({ ...referral }));
  }

  getReferralConversion(): ReferralConversion {
    let clicks = 0;
    for (const count of this.referralClicks.values()) clicks += count;
    return {
      clicks,
      registrations: this.referrals.length,
      activations: this.referrals.filter((referral) => referral.status === 'active').length,
      excluded: this.referrals.filter((referral) => referral.status === 'excluded').length,
    };
  }

  getAmbassadorSummary(usernameInput: string): AmbassadorSummary {
    const key = this.normalize(usernameInput);
    const activatedCount = this.referrals.filter(
      (referral) => referral.status === 'active' && this.normalize(referral.referrer) === key,
    ).length;
    return { activatedCount, badgeLevel: getAmbassadorBadgeLevel(activatedCount) };
  }

  listAmbassadorWall(): AmbassadorWallEntry[] {
    const entries: AmbassadorWallEntry[] = [];
    for (const user of this.usersByKey.values()) {
      const summary = this.getAmbassadorSummary(user.username);
      if (summary.activatedCount > 0) entries.push({ username: user.username, ...summary });
    }
    return entries.sort((a, b) => a.username.localeCompare(b.username));
  }

  verifyPassword(usernameInput: string, password: string): PasswordVerification | null {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user || !this.passwordMatches(user, password)) return null;
    const { username, passwordHash } = user;
    return {
      username,
      createSession: (loginIp) => this.createSessionWithHash(username, passwordHash, loginIp),
    };
  }

  async changePassword(
    usernameInput: string,
    currentPassword: string,
    newPassword: string,
    confirmPassword: string,
    currentSessionId: string,
  ): Promise<PasswordChangeResult> {
    return this.withAuthMutationLock(usernameInput, async () => {
      const user = this.usersByKey.get(this.normalize(usernameInput));
      const now = Date.now();
      const sessions = user?.sessions ?? [];
      const currentSession = sessions.find(
        (session) => session.sid === currentSessionId && session.expiresAt > now,
      );
      if (!user || !currentSession) {
        return { status: 401, error: '未登录或登录已失效。' };
      }
      if (!this.passwordMatches(user, currentPassword)) {
        return { status: 400, error: '当前密码错误。' };
      }
      if (!isValidPasswordLength(newPassword)) {
        return { status: 400, error: PASSWORD_LENGTH_ERROR };
      }
      if (newPassword !== confirmPassword) {
        return { status: 400, error: '两次输入的新密码不一致。' };
      }
      if (Buffer.from(newPassword).equals(Buffer.from(currentPassword))) {
        return { status: 400, error: '新密码不能与当前密码相同。' };
      }

      const passwordSalt = randomBytes(16).toString('hex');
      const changes = {
        passwordSalt,
        passwordHash: this.hashPassword(newPassword, passwordSalt),
        sessions: [currentSession],
        accountAssociationIsolatedAt: now,
        accountAssociationIsolationReason: 'password-changed' as const,
        updatedAt: now,
      };
      await this.writer.write(
        () =>
          this.encodeSnapshot((entry) =>
            entry === user ? { ...entry, ...changes, updatedAt: Math.max(entry.updatedAt, now) } : entry,
          ),
        () => {
          Object.assign(user, changes, { updatedAt: Math.max(user.updatedAt, changes.updatedAt) });
        },
      );

      return {
        revokedSessionIds: sessions
          .filter((session) => session.sid !== currentSessionId)
          .map((session) => session.sid),
      };
    });
  }

  async createSession(usernameInput: string, loginIp?: string): Promise<string> {
    const passwordHash = this.usersByKey.get(this.normalize(usernameInput))?.passwordHash;
    return this.createSessionWithHash(usernameInput, passwordHash, loginIp);
  }

  private async createSessionWithHash(
    usernameInput: string,
    passwordHash: string | undefined,
    loginIp?: string,
  ): Promise<string> {
    return this.withAuthMutationLock(usernameInput, async () => {
      const user = this.usersByKey.get(this.normalize(usernameInput));
      if (!user) throw new Error('用户不存在。');
      if (user.passwordHash !== passwordHash) throw new PasswordChangedDuringLoginError();
      const now = Date.now();
      const sid = randomBytes(24).toString('base64url');
      user.sessions = (user.sessions ?? []).filter((session) => session.expiresAt > now);
      user.sessions.push({ sid, createdAt: now, expiresAt: now + SESSION_TTL_MS });
      delete user.sessionId;
      user.updatedAt = now;
      if (loginIp) this.applyIpRecord(user, loginIp, now);
      await this.persist();
      return sid;
    });
  }

  /** Compatibility for internal callers: creates an independent session. */
  rotateSession(usernameInput: string, loginIp?: string): Promise<string> {
    return this.createSession(usernameInput, loginIp);
  }

  /** Omit sid only for account-wide revocation (e.g. a ban). */
  async clearSession(usernameInput: string, sid?: string, activatingSid?: string): Promise<void> {
    return this.withAuthMutationLock(usernameInput, async () => {
      if (activatingSid && !this.isSessionValid(usernameInput, activatingSid)) {
        throw new Error('登录已失效。');
      }
      const user = this.usersByKey.get(this.normalize(usernameInput));
      if (!user) return;
      user.sessions = sid ? (user.sessions ?? []).filter((session) => session.sid !== sid) : [];
      delete user.sessionId;
      user.updatedAt = Date.now();
      await this.persist();
    });
  }

  async cleanupExpiredSessions(now = Date.now()): Promise<void> {
    let changed = false;
    for (const user of this.usersByKey.values()) {
      const sessions = user.sessions ?? [];
      const active = sessions.filter((session) => session.expiresAt > now);
      if (active.length === sessions.length) continue;
      user.sessions = active;
      changed = true;
    }
    if (changed) await this.persist();
  }

  isSessionValid(usernameInput: string, sid: string): boolean {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user) return false;
    const now = Date.now();
    const sessions = user.sessions ?? [];
    const active = sessions.filter((session) => session.expiresAt > now);
    if (active.length !== sessions.length) {
      user.sessions = active;
      void this.persist().catch(() => undefined);
    }
    return active.some((session) => session.sid === sid);
  }

  getGithubCredential(usernameInput: string): GithubLinkRecord | null {
    const github = this.usersByKey.get(this.normalize(usernameInput))?.github;
    return github ? { ...github } : null;
  }

  // Public appearance is the persisted user field; verification age is status only.
  getPublicAppearance(usernameInput: string): { starred: boolean } {
    return { starred: this.usersByKey.get(this.normalize(usernameInput))?.github?.starred === true };
  }

  getGithubPublicProfile(usernameInput: string, now: number = Date.now()): GithubPublicProfile | null {
    const github = this.usersByKey.get(this.normalize(usernameInput))?.github;
    return github ? toGithubPublicProfile(github, now) : null;
  }

  findUsernameByGithubId(id: number): string | null {
    return this.usersByGithubId.get(id)?.username ?? null;
  }

  findUsernameByGithubLogin(loginInput: string): string | null {
    const login = this.normalize(loginInput);
    for (const user of this.usersByKey.values()) {
      if (user.github && this.normalize(user.github.login) === login) return user.username;
    }
    return null;
  }

  async linkGithub(usernameInput: string, record: GithubLinkRecord): Promise<void> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user) throw new Error('用户不存在。');
    const occupiedBy = this.usersByGithubId.get(record.id);
    if (occupiedBy && occupiedBy !== user) {
      throw new Error('该 GitHub 账号已绑定其他 Roka 账号。');
    }

    const previous = user.github;
    if (previous && previous.id !== record.id) {
      this.usersByGithubId.delete(previous.id);
    }
    user.github = {
      ...record,
      linkedAt: previous?.id === record.id ? previous.linkedAt : record.linkedAt,
    };
    this.usersByGithubId.set(record.id, user);
    user.updatedAt = Date.now();
    await this.persist();
  }

  async unlinkGithub(usernameInput: string): Promise<boolean> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user?.github) return false;
    this.usersByGithubId.delete(user.github.id);
    user.github = undefined;
    user.updatedAt = Date.now();
    await this.persist();
    return true;
  }

  async updateGithubStar(
    usernameInput: string,
    expectedGithubId: number,
    starred: boolean | null,
    verifiedAt: number,
  ): Promise<boolean> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user?.github || user.github.id !== expectedGithubId) return false;
    user.github.starred = starred ?? undefined;
    user.github.starVerifiedAt = starred === null ? undefined : verifiedAt;
    user.updatedAt = Date.now();
    await this.persist();
    return true;
  }

  getRating(usernameInput: string, now = Date.now()): RatingView {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    const ratingVolatility = user?.ratingVolatility ?? GLICKO2.initialVolatility;
    const ratingDeviation = inflateDeviation(
      user?.ratingDeviation ?? GLICKO2.maxDeviation,
      ratingVolatility,
      now - (user?.ratingDeviationAt ?? now),
    );
    return {
      rating: user?.rating ?? GLICKO2.origin,
      ratingGames: user?.ratingGames ?? 0,
      ratingDeviation,
      ratingVolatility,
      provisional: isProvisionalRating(ratingDeviation),
    };
  }

  getDisplayRating(usernameInput: string, now = Date.now()): RatingView {
    const view = this.getRating(usernameInput, now);
    return {
      ...view,
      rating: publicRating(view.rating, view.ratingGames),
    };
  }

  getPoints(usernameInput: string): number {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    return typeof user?.points === 'number' && Number.isFinite(user.points) ? Math.max(0, user.points) : 0;
  }

  async applyPointsUpdates(updates: Array<{ username: string; points: number }>): Promise<void> {
    let changed = false;
    for (const update of updates) {
      const user = this.usersByKey.get(this.normalize(update.username));
      if (!user || !Number.isFinite(update.points)) {
        continue;
      }
      user.points = Math.max(0, this.getPoints(user.username) + update.points);
      user.updatedAt = Date.now();
      changed = true;
    }
    if (changed) {
      await this.persist();
    }
  }

  async initializeHistoricalPoints(replays: ReplayListItem[], posts: FeedPost[]): Promise<void> {
    if (this.pointsMigrationVersion >= POINTS_MIGRATION_VERSION) {
      return;
    }
    const historicalPoints = calculateHistoricalPoints(replays, posts);
    for (const user of this.usersByKey.values()) {
      user.points = Math.max(0, historicalPoints.get(this.normalize(user.username)) ?? 0);
    }
    this.pointsMigrationVersion = POINTS_MIGRATION_VERSION;
    await this.persist();
  }

  listPointsRank(limit = 100): PointsRankEntry[] {
    const capped = Math.max(1, Math.min(1000, Math.floor(limit) || 100));
    const users = [...this.usersByKey.values()].sort((a, b) => {
      const pointDiff = this.getPoints(b.username) - this.getPoints(a.username);
      return pointDiff || a.username.localeCompare(b.username);
    });
    return users.slice(0, capped).map((user, index) => {
      const points = this.getPoints(user.username);
      const rawRank = index + 1;
      return {
        username: user.username,
        points,
        level: getUserLevelProgress(points),
        rawRank,
        displayRank: displayPointsRank(rawRank),
      };
    });
  }

  getPointsRank(usernameInput: string): PointsRankEntry | null {
    const username = this.normalize(usernameInput);
    const users = [...this.usersByKey.values()].sort((a, b) => {
      const pointDiff = this.getPoints(b.username) - this.getPoints(a.username);
      return pointDiff || a.username.localeCompare(b.username);
    });
    const index = users.findIndex((user) => this.normalize(user.username) === username);
    if (index < 0) return null;
    const user = users[index];
    const points = this.getPoints(user.username);
    const rawRank = index + 1;
    return {
      username: user.username,
      points,
      level: getUserLevelProgress(points),
      rawRank,
      displayRank: displayPointsRank(rawRank),
    };
  }

  getRatingRank(
    usernameInput: string,
    now: number = Date.now(),
  ): { rawRank: number; displayRank: string } | null {
    const username = this.normalize(usernameInput);
    const users = this.getRatingCandidates(now);
    const index = users.findIndex((user) => this.normalize(user.username) === username);
    if (index < 0) return null;
    const rawRank = index + 1;
    return { rawRank, displayRank: displayRatingRank(rawRank) };
  }

  async applyRatedGame(
    gameId: string,
    result: readonly GameResultEntry[],
    difficulty: AiDifficulty = 'normal',
    now = Date.now(),
  ): Promise<UnratedReason | undefined> {
    if (!this.ratingMetadata.ratedGameIds) throw new Error('评级存储尚未完成初始化。');
    if (!gameId) throw new Error('计分需要对局 ID。');
    const unratedReason = getMatchUnratedReason(
      difficulty,
      result.map((entry) => entry.team),
    );
    if (unratedReason) return unratedReason;
    const changes = new Map<StoredUser, Partial<StoredUser>>();
    const encode = () => {
      const ratedGameIds = this.ratingMetadata.ratedGameIds!;
      if (ratedGameIds.has(gameId)) return null;
      const updates = this.calculateRatedGame(result, now);
      for (const [key, rating] of updates) {
        const user = this.usersByKey.get(key)!;
        const at = Math.max(now, (user.lastPlayedAt ?? 0) + 1, user.ratingDeviationAt ?? 0);
        const ratingGames = (user.ratingGames ?? 0) + 1;
        changes.set(user, {
          ...rating,
          ratingGames,
          lastPlayedAt: at,
          lastGameAt: at,
          ratingDeviationAt: at,
          ratingHistory: [
            ...(user.ratingHistory ?? []),
            { t: at, r: publicRating(rating.rating, ratingGames) },
          ].slice(-RATING_HISTORY_MAX),
        });
      }
      return this.encodeSnapshot(
        (user) => {
          const changed = changes.get(user);
          return changed
            ? { ...user, ...changed, updatedAt: Math.max(user.updatedAt, changed.lastPlayedAt!) }
            : user;
        },
        { ...this.ratingMetadata, ratedGameIds: new Set([...ratedGameIds, gameId]) },
      );
    };
    await this.writer.write(encode, () => {
      for (const [user, changed] of changes) {
        Object.assign(user, changed, { updatedAt: Math.max(user.updatedAt, changed.lastPlayedAt!) });
      }
      this.ratingMetadata.ratedGameIds!.add(gameId);
    });
  }

  previewRatedDuel(seats: readonly { uid: string; team: number }[], now = Date.now()) {
    const previews = new Map<string, { win: number; loss: number }>();
    if (seats.length !== 2 || seats[0].team === seats[1].team) return previews;
    const firstWins = this.calculateRatedGame(
      seats.map((seat, index) => ({ ...seat, rank: index + 1 })),
      now,
    );
    const secondWins = this.calculateRatedGame(
      seats.map((seat, index) => ({ ...seat, rank: seats.length - index })),
      now,
    );
    for (const [index, seat] of seats.entries()) {
      const key = this.normalize(seat.uid);
      const win = (index === 0 ? firstWins : secondWins).get(key);
      const loss = (index === 0 ? secondWins : firstWins).get(key);
      if (!win || !loss) continue;
      const { rating: current, ratingGames } = this.getDisplayRating(seat.uid, now);
      previews.set(seat.uid, {
        win: publicRating(win.rating, ratingGames + 1) - current,
        loss: publicRating(loss.rating, ratingGames + 1) - current,
      });
    }
    return previews;
  }

  private calculateRatedGame(result: readonly GameResultEntry[], now: number) {
    return settleGlicko2(result, (username) => {
      const user = this.usersByKey.get(this.normalize(username));
      if (!user || isBanActive(user.bannedUntil, now)) return;
      return this.getRating(username, now);
    });
  }

  isAdminUser(usernameInput: string): boolean {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    return user?.isAdmin === true;
  }

  isSuperAdminUser(usernameInput: string): boolean {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    return user?.isSuperAdmin === true;
  }

  /**
   * 封禁状态惰性判定：到期即视为自动解除（顺手清字段并落盘，无后台定时器）。
   */
  getBanStatus(usernameInput: string): BanStatus {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user || typeof user.bannedUntil !== 'number') {
      return { banned: false, bannedUntil: null, ban: null };
    }
    if (isBanActive(user.bannedUntil, Date.now())) {
      return { banned: true, bannedUntil: user.bannedUntil, ban: user.currentBan ?? null };
    }
    user.bannedUntil = undefined;
    user.currentBan = undefined;
    void this.persist().catch(() => undefined);
    return { banned: false, bannedUntil: null, ban: null };
  }

  isBanned(usernameInput: string): boolean {
    return this.getBanStatus(usernameInput).banned;
  }

  async applyBan(
    usernameInput: string,
    bannedUntil: number,
    details: {
      type: BanRecord['type'];
      reason: string;
      triggeredAt?: number;
      evidence?: string;
    },
  ): Promise<BanRecord> {
    return this.withAuthMutationLock(usernameInput, async () => {
      const user = this.usersByKey.get(this.normalize(usernameInput));
      if (!user) throw new Error('用户不存在。');
      if (user.isSuperAdmin === true) throw new Error('不能封禁超级管理员。');
      const now = Date.now();
      const record: BanRecord = {
        startedAt: now,
        bannedUntil,
        type: details.type,
        reason: details.reason,
        triggeredAt: details.triggeredAt ?? now,
        evidence: details.evidence ?? '',
      };
      user.sessions = [];
      delete user.sessionId;
      user.bannedUntil = bannedUntil;
      user.currentBan = record;
      user.banHistory = [...(user.banHistory ?? []), record].slice(-50);
      if (details.type === 'afk' || details.type === 'rapid_surrender') {
        user.automaticBanCount = (user.automaticBanCount ?? 0) + 1;
      }
      user.updatedAt = now;
      await this.persist();
      return record;
    });
  }

  async applyAutomaticDiscipline(
    usernameInput: string,
    bannedUntil: number,
    type: DisciplineType,
    triggeredAt: number,
    evidence: string,
  ): Promise<BanRecord> {
    return this.applyBan(usernameInput, bannedUntil, {
      type,
      reason: type === 'afk' ? '连续挂机' : '消极游戏',
      triggeredAt,
      evidence,
    });
  }

  /** 旧 API 兼容：管理员调用方未提供理由时仍记录为手动封禁。 */
  async banUser(usernameInput: string, bannedUntil: number, reason = '管理员手动封禁'): Promise<void> {
    await this.applyBan(usernameInput, bannedUntil, {
      type: 'manual',
      reason,
    });
  }

  async updateCurrentBanReason(usernameInput: string, reasonInput: string): Promise<BanRecord | null> {
    const reason = reasonInput.trim();
    if (!reason || reason.length > 200) throw new Error('封禁理由需为 1–200 字。');
    return this.withAuthMutationLock(usernameInput, async () => {
      const user = this.usersByKey.get(this.normalize(usernameInput));
      if (!user || user.isSuperAdmin) return null;
      let currentBan: BanRecord | null = null;
      const now = Date.now();
      await this.writer.write(
        () => {
          if (!user.currentBan || !isBanActive(user.bannedUntil, Date.now())) return null;
          currentBan = { ...user.currentBan, reason };
          return this.encodeSnapshot((entry) =>
            entry === user
              ? { ...entry, currentBan: currentBan!, updatedAt: Math.max(entry.updatedAt, now) }
              : entry,
          );
        },
        () => {
          if (currentBan && user.currentBan) user.currentBan = currentBan;
          user.updatedAt = Math.max(user.updatedAt, now);
        },
      );
      return currentBan;
    });
  }

  async unbanUser(usernameInput: string): Promise<void> {
    await this.withAuthMutationLock(usernameInput, async () => {
      const user = this.usersByKey.get(this.normalize(usernameInput));
      if (!user) throw new Error('用户不存在。');
      user.bannedUntil = undefined;
      user.currentBan = undefined;
      user.updatedAt = Date.now();
      await this.persist();
    });
  }

  async recordDisciplineEvent(usernameInput: string, event: DisciplineRecord): Promise<DisciplineRecord[]> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user) return [];
    user.disciplineHistory = [...(user.disciplineHistory ?? []), event].slice(-100);
    await this.persist();
    return user.disciplineHistory;
  }

  listDisciplineEvents(usernameInput: string): DisciplineRecord[] {
    return [...(this.usersByKey.get(this.normalize(usernameInput))?.disciplineHistory ?? [])];
  }

  getAutomaticBanCount(usernameInput: string): number {
    return this.usersByKey.get(this.normalize(usernameInput))?.automaticBanCount ?? 0;
  }

  /** 连续 14 天无违规时把自动封禁梯度计数重置为 0（下次自动封禁从 1 小时重新算起）。 */
  async resetAutomaticBanCount(usernameInput: string): Promise<void> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user || !user.automaticBanCount) return;
    user.automaticBanCount = 0;
    user.updatedAt = Date.now();
    await this.persist();
  }

  /**
   * 授予/撤销管理员权限（调用方需已校验操作者是超级管理员）。
   * 超级管理员自身的权限不可修改。
   */
  async setAdmin(usernameInput: string, isAdmin: boolean): Promise<void> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user) {
      throw new Error('用户不存在。');
    }
    if (user.isSuperAdmin === true) {
      throw new Error('不能修改超级管理员的权限。');
    }
    user.isAdmin = isAdmin ? true : undefined;
    user.updatedAt = Date.now();
    await this.persist();
  }

  /**
   * 后台管理页用户列表：按注册时间升序，rating 为对外显示分。
   */
  listUsersForAdmin(): AdminUserEntry[] {
    const entries: AdminUserEntry[] = [];
    for (const user of this.usersByKey.values()) {
      const ban = this.getBanStatus(user.username);
      entries.push({
        username: user.username,
        ...this.getDisplayRating(user.username),
        createdAt: user.createdAt,
        lastSeenAt:
          typeof user.lastSeenAt === 'number' && Number.isFinite(user.lastSeenAt) ? user.lastSeenAt : null,
        registeredIp: user.registeredIp ?? null,
        lastIp: user.lastIp ?? null,
        lastIpAt: user.lastIpAt ?? null,
        ipHistory: (user.ipHistory ?? []).map((item) => ({ ...item })),
        isAdmin: user.isAdmin === true,
        isSuperAdmin: user.isSuperAdmin === true,
        bannedUntil: ban.banned ? ban.bannedUntil : null,
        ban: ban.banned ? ban.ban : null,
        banHistory: (user.banHistory ?? []).slice(-10),
      });
    }
    entries.sort((a, b) => a.createdAt - b.createdAt);
    return entries;
  }

  async recordActivityIp(usernameInput: string, ipInput: string, at = Date.now()): Promise<boolean> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    const ip = normalizeIpToken(ipInput);
    if (!user || !ip || !Number.isFinite(at)) return false;
    const previous = user.ipHistory?.find((item) => item.ip === ip);
    if (previous && at >= previous.lastSeenAt && at - previous.lastSeenAt < IP_ACTIVITY_WRITE_THROTTLE_MS) {
      return false;
    }
    this.applyIpRecord(user, ip, at);
    await this.persist();
    return true;
  }

  getPublicProfile(usernameInput: string): PublicProfile | null {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user) {
      return null;
    }
    const points = this.getPoints(user.username);
    const ratingRank = this.getRatingRank(user.username);
    const ratingView = this.getDisplayRating(user.username);
    const ratingHistory = user.ratingHistory ?? [];
    return {
      username: user.username,
      ...ratingView,
      maxRating: ratingHistory.reduce((max, point) => Math.max(max, point.r), ratingView.rating),
      points,
      level: getUserLevelProgress(points),
      ratingRawRank: ratingRank?.rawRank ?? null,
      ratingDisplayRank: ratingRank?.displayRank ?? '-',
      createdAt: user.createdAt,
      isAdmin: user.isAdmin === true,
      ratingHistory: [...ratingHistory],
      github: user.github ? toGithubPublicProfile(user.github, Date.now()) : undefined,
      ambassador: this.getAmbassadorSummary(user.username),
    };
  }

  /**
   * 用户名的规范大小写形式（大小写不敏感查找）；用户不存在返回 null。
   * 供 @ 提及解析时判断提及对象是否存在。
   */
  resolveUsername(usernameInput: string): string | null {
    return this.usersByKey.get(this.normalize(usernameInput))?.username ?? null;
  }

  getAccountAssociationState(usernameInput: string): { username: string; isolated: boolean } | null {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    return user
      ? { username: user.username, isolated: user.accountAssociationIsolatedAt !== undefined }
      : null;
  }

  /**
   * 按前缀搜索用户名（大小写不敏感），按用户名升序返回，最多 limit 条。
   * query 为空时返回前 limit 个用户，供 @ 提及候选列表使用。
   */
  searchUsernames(queryInput: string, limit: number): string[] {
    const query = this.normalize(queryInput);
    const capped = Math.max(1, Math.min(20, Math.floor(limit) || 8));
    const matches: string[] = [];
    for (const user of this.usersByKey.values()) {
      if (!query || this.normalize(user.username).startsWith(query)) {
        matches.push(user.username);
      }
    }
    matches.sort((a, b) => a.localeCompare(b));
    return matches.slice(0, capped);
  }

  listTopRated(limit: number, now: number = Date.now()): TopRatedEntry[] {
    const capped = Math.max(1, Math.min(100, Math.floor(limit) || 10));
    return this.getRatingCandidates(now)
      .slice(0, capped)
      .map((user) => ({
        username: user.username,
        ...this.getDisplayRating(user.username, now),
      }));
  }

  private getRatingCandidates(now: number): StoredUser[] {
    const hidden = new Set<StoredUser>();
    for (const group of this.listAccountGroups()) {
      let representative: StoredUser | undefined;
      for (const username of group) {
        const user = this.usersByKey.get(this.normalize(username));
        if (!user || user.accountAssociationIsolatedAt !== undefined || user === representative) continue;
        if (!representative || compareRatingRank(user, representative) < 0) {
          if (representative) hidden.add(representative);
          representative = user;
        } else {
          hidden.add(user);
        }
      }
    }
    return Array.from(this.usersByKey.values())
      .filter(
        (user) =>
          !hidden.has(user) &&
          (user.ratingGames ?? 0) > 0 &&
          !isBanActive(user.bannedUntil, now) &&
          isValidLastGameAt(user.lastGameAt, now) &&
          user.lastGameAt > 0 &&
          now - user.lastGameAt < LEADERBOARD_INACTIVITY_MS,
      )
      .sort(compareRatingRank);
  }

  /**
   * 写入用户「最后在线」时间（presence-service 的落盘回调；值由它统一计算与节流）。
   * 不写 updatedAt：它只是账号字段变更时间，与在线状态无关。
   */
  async setLastSeenAt(usernameInput: string, lastSeenAt: number): Promise<void> {
    const user = this.usersByKey.get(this.normalize(usernameInput));
    if (!user || !Number.isFinite(lastSeenAt)) {
      return;
    }
    user.lastSeenAt = lastSeenAt;
    await this.persist();
  }

  /**
   * 全部用户的「最后在线」落盘记录，供 presence-service 启动时 seed 恢复内存表。
   */
  listLastSeen(): { username: string; lastSeenAt: number }[] {
    const entries: { username: string; lastSeenAt: number }[] = [];
    for (const user of this.usersByKey.values()) {
      if (typeof user.lastSeenAt !== 'number' || !Number.isFinite(user.lastSeenAt)) {
        continue;
      }
      entries.push({ username: user.username, lastSeenAt: user.lastSeenAt });
    }
    return entries;
  }

  /**
   * 角色迁移：首个注册用户固定为超级管理员（同时拥有 admin），其余用户摘除误挂的超管标记。
   * 旧数据里首个用户只有 isAdmin（无 isSuperAdmin），启动时自动升级；返回 true 表示需写盘。
   */
  private migrateRoles(): boolean {
    if (this.usersByKey.size === 0) {
      return false;
    }
    // Map 按文件顺序插入，即注册顺序；第一个即最早注册用户。
    const first = this.usersByKey.values().next().value;
    if (!first) {
      return false;
    }
    let changed = false;
    if (first.isAdmin !== true) {
      first.isAdmin = true;
      changed = true;
    }
    if (first.isSuperAdmin !== true) {
      first.isSuperAdmin = true;
      changed = true;
    }
    for (const user of this.usersByKey.values()) {
      if (user !== first && user.isSuperAdmin === true) {
        user.isSuperAdmin = undefined;
        changed = true;
      }
    }
    return changed;
  }

  private normalize(username: string): string {
    return username.trim().toLowerCase();
  }

  private applyIpRecord(user: StoredUser, ipInput: string, at: number): void {
    const ip = normalizeIpToken(ipInput);
    if (!ip) return;
    const history = user.ipHistory ?? [];
    const existing = history.find((item) => item.ip === ip);
    if (existing) {
      existing.lastSeenAt = at;
    } else {
      if (history.length >= IP_HISTORY_MAX) {
        let oldestIndex = 0;
        for (let index = 1; index < history.length; index += 1) {
          if (history[index].lastSeenAt < history[oldestIndex].lastSeenAt) oldestIndex = index;
        }
        history.splice(oldestIndex, 1);
      }
      history.push({ ip, firstSeenAt: at, lastSeenAt: at });
    }
    user.ipHistory = history;
    user.lastIp = ip;
    user.lastIpAt = at;
  }

  private replaceUsers(users: StoredUser[]): void {
    this.usersByKey = new Map(
      users.map((user) => [
        this.normalize(user.username),
        { ...user, github: user.github ? { ...user.github } : undefined },
      ]),
    );
    this.usersByGithubId = new Map();
    for (const user of this.usersByKey.values()) {
      if (!user.github) continue;
      if (this.usersByGithubId.has(user.github.id)) {
        throw new Error('users.bin 中存在重复的 GitHub 账号绑定。');
      }
      this.usersByGithubId.set(user.github.id, user);
    }
  }

  private hashPassword(password: string, salt: string): string {
    return scryptSync(password, salt, 64).toString('hex');
  }

  private async withAuthMutationLock<T>(usernameInput: string, operation: () => Promise<T>): Promise<T> {
    const key = this.normalize(usernameInput);
    const previous = this.authMutationLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.authMutationLocks.set(key, current);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.authMutationLocks.get(key) === current) this.authMutationLocks.delete(key);
    }
  }

  private passwordMatches(user: StoredUser, password: string): boolean {
    const hashBuffer = Buffer.from(user.passwordHash, 'hex');
    const compare = Buffer.from(this.hashPassword(password, user.passwordSalt), 'hex');
    return hashBuffer.length === compare.length && timingSafeEqual(hashBuffer, compare);
  }

  private encodeSnapshot(
    transformUser?: (user: StoredUser) => StoredUser,
    ratingMetadata = this.ratingMetadata,
  ): Promise<Buffer> {
    const data: UserFile = {
      users: Array.from(this.usersByKey.values(), (user) => transformUser?.(user) ?? user),
      pointsMigrationVersion: this.pointsMigrationVersion,
      referrals: this.referrals.map((referral) => ({ ...referral })),
      referralClicks: Object.fromEntries(this.referralClicks),
      ...ratingMetadata,
    };
    return encodeRawBinary(serialize(data));
  }

  private persist(): Promise<void> {
    return this.writer.write(() => this.encodeSnapshot());
  }
}
