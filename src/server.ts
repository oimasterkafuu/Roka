import { createHash, randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { FastifyReply, FastifyRequest } from 'fastify';
import { Server as SocketIOServer } from 'socket.io';
import { Announcement, AnnouncementStore, ANNOUNCEMENT_TEXT_MAX } from './announcement-store';
import { POLL_ID_PATTERN, PollError, PollStore } from './poll-store';
import {
  COMMENT_POINTS,
  formatBanMessage,
  LIKE_POINTS,
  PasswordChangedDuringLoginError,
  POST_POINTS,
  RECEIVED_INTERACTION_POINTS,
  UserStore,
} from './auth-store';
import { COMMENT_TEXT_MAX, FeedCooldownException, FeedStore, POST_TEXT_MAX } from './feed-store';
import { GameEngine } from './game-engine';
import { isHuaxiaSeasonActive } from './map/huaxia-season';
import { resolveMapSizeRatioByPlayers } from './map/map-size';
import { DEFAULT_MAP_REGION, isMapRegion, normalizeMapRegion } from './map/huaxia-regions';
import { ratingTier } from './rating-color';
import { decodeRpl } from './rpl';
import { buildReplayStats } from './server/replay-stats';
import { isReplayIdValid, ReplayStore } from './replay-store';
import { ensureRuntimeEnv } from './runtime-env';
import { renderRichText, renderRichTextWithMentions } from './text-render';
import {
  botForbidsFog,
  FeedComment,
  FeedPost,
  isAiDifficulty,
  isFogMode,
  LobbyConfig,
  MAX_TEAMS,
  MoveMode,
  UnratedReason,
} from './types';
import { AuthRequest, AuthService, AuthUser } from './server/auth-service';
import { loadAccountDeviceCrypto } from './server/account-device-crypto';
import { AccountDeviceStore, parseAccountDeviceObservation } from './server/account-device-store';
import { ChatModeration, CHAT_TEXT_MAX } from './server/chat-moderation';
import { CaptchaService } from './server/captcha-service';
import { ContributorsService, handleContributorsRequest } from './server/contributors-service';
import { GithubService, GithubServiceError } from './server/github-service';
import { StargazerService } from './server/stargazer-service';
import { EditableLobbyKey, FIXED_SWAMP_RATIO, LobbyService } from './server/lobby-service';
import { PresenceService } from './server/presence-service';
import { isSimpleDeltaRating, ServerBotManager, SIMPLE_CONFIG_ERROR } from './server/server-bot-manager';
import { WebhookUpdater } from './server/webhook-updater';
import { StaticAssetDelivery } from './server/static-assets';
import { resolveClientIp, resolveRateLimitKey } from './server/client-ip';
import { RegistrationSecurity } from './server/registration-security';
import { SecurityAuditStore } from './server/security-audit';
import { ContentSecurityService, publicationWarning } from './server/content-security';

const runtimeEnv = ensureRuntimeEnv();
const app = Fastify({ logger: true });

// 版本信息（/api/version）：version 读 package.json；commit 为启动时的 git HEAD
// （部署流程是 webhook git reset --hard + 重启，天然准确），非 git 环境取不到时为空字符串。
const packageVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
})();
const gitCommit = (() => {
  try {
    return execSync('git rev-parse HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return '';
  }
})();

const staticAssets = new StaticAssetDelivery(packageVersion);
const accountDeviceObservePath = '/api/account-device/observe';
const accountDevicePublicKeyPath = '/api/account-device/public-key';

app.addContentTypeParser(
  'application/octet-stream',
  { parseAs: 'buffer', bodyLimit: 1024 * 1024 },
  (_request, payload, done) => {
    done(null, payload);
  },
);

const dataDir = process.env.ROKA_DATA_DIR
  ? path.resolve(process.env.ROKA_DATA_DIR)
  : path.join(process.cwd(), 'data');
const replayStore = new ReplayStore(path.join(dataDir, 'replays'));
const userStore = new UserStore(dataDir, (): string[][] => accountDeviceStore.listAccountGroups());
const accountDeviceStore = new AccountDeviceStore(dataDir, runtimeEnv.jwtSecret, (account) =>
  userStore.getAccountAssociationState(account),
);
const feedStore = new FeedStore(dataDir);
const chatModeration = new ChatModeration(dataDir);
const securityAudit = new SecurityAuditStore(dataDir);
const contentSecurity = new ContentSecurityService(securityAudit);
const announcementStore = new AnnouncementStore(dataDir);
const pollStore = new PollStore(dataDir);
const authService = new AuthService(userStore);
const registrationSecurity = new RegistrationSecurity(userStore, securityAudit);
const captchaService = new CaptchaService();
const contributorsService = new ContributorsService();
const stargazerService = new StargazerService({
  filePath: path.join(dataDir, 'github-stargazers.json'),
  logger: {
    info: (message) => app.log.info(message),
    warn: (message) => app.log.warn(message),
    error: (message, error) => app.log.error({ err: error }, message),
  },
});
const githubService = new GithubService({
  userStore,
  stargazerService,
  jwtSecret: runtimeEnv.jwtSecret,
  clientId: process.env.GITHUB_CLIENT_ID,
  clientSecret: process.env.GITHUB_CLIENT_SECRET,
  redirectUri: process.env.GITHUB_REDIRECT_URI,
  oauthBaseUrl: process.env.GITHUB_OAUTH_BASE_URL,
  apiBaseUrl: process.env.GITHUB_API_BASE_URL,
});
const lobbyService = new LobbyService(
  replayStore,
  userStore,
  (username) => {
    authService.disconnectUserSockets(username, 'banned');
  },
  (error, gameId) => {
    app.log.error({ err: error, gameId }, 'rating settlement failed');
  },
);
// 服务器实际监听端口：listen 前赋值；托管 bot 自连回环地址时读取（API 调用必发生在 listen 后）。
let listenPort = Number(process.env.PORT) || 23333;
const serverBotManager = new ServerBotManager({
  getPort: () => listenPort,
  stateFilePath: path.join(dataDir, 'server-bots.json'),
});
// Socket.IO 实例在 boot() 内创建；webhook 广播回调经此引用延迟绑定
// （webhook 只在 listen 后可达，回调触发时 socketServer 必然已赋值）。
let socketServer: SocketIOServer | null = null;
const DEPLOY_SETTLE_MESSAGE = '系统即将更新，本局按当前名次提前结算。';
const webhookUpdater = new WebhookUpdater(
  app.log,
  runtimeEnv.webhookSecret,
  () => lobbyService.hasActiveGames(),
  {
    onUpdateQueued: (graceMs) => {
      if (socketServer) {
        lobbyService.setUpdateQueued(socketServer, true, graceMs);
      }
    },
    onGraceExpired: () => {
      lobbyService.settleActiveGamesForUpdate(DEPLOY_SETTLE_MESSAGE);
    },
    onUpdateAborted: () => {
      if (socketServer) {
        lobbyService.setUpdateQueued(socketServer, false);
      }
    },
  },
);
lobbyService.onGameEnded = () => webhookUpdater.notifyGameEnded();

const GENERAL_RATE_LIMIT = { max: 1000, timeWindow: '1 minute' };
const WEBHOOK_RATE_LIMIT = { max: 20, timeWindow: '1 minute' };
const AUTH_PAGE_RATE_LIMIT = { max: 60, timeWindow: '1 minute' };
const AUTH_ACTION_RATE_LIMIT = { max: 20, timeWindow: '1 minute' };
const PASSWORD_CHANGE_BODY_LIMIT = 2048;
const RATE_LIMIT_RETRY_AFTER = Symbol('rateLimitRetryAfter');
type RateLimitError = Error & {
  statusCode?: number;
  [RATE_LIMIT_RETRY_AFTER]?: number;
};

const isHtmlPageNavigation = (request: FastifyRequest): boolean => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const pathname = request.url.split('?')[0];
  if (pathname.startsWith('/api/')) return false;
  if (pathname === '/socket.io' || pathname.startsWith('/socket.io/')) return false;
  const extension = path.extname(pathname);
  if (extension && extension !== '.html') return false;
  return Boolean(
    request.headers.accept?.split(',').some((value) => /^text\/html(?:\s*;|\s*$)/i.test(value.trim())),
  );
};

const rateLimitHtml = (retryAfterSeconds: number): string => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>访问过于频繁</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; box-sizing: border-box; padding: 24px; background: #f3f8f8; color: #253042; font-family: sans-serif; }
    main { max-width: 480px; text-align: center; }
    h1 { margin: 0 0 16px; color: teal; font-size: 28px; }
    p { line-height: 1.7; }
  </style>
</head>
<body>
  <main>
    <h1>访问过于频繁</h1>
    <p>当前请求次数已达到上限，请稍后重试。</p>
    <p><strong>请 ${retryAfterSeconds} 秒后再试</strong></p>
  </main>
</body>
</html>`;

const buildRateLimitError = (after: string, ttl: number): RateLimitError => {
  const error = new Error(`Rate limit exceeded, retry in ${after}`) as RateLimitError;
  Object.defineProperty(error, RATE_LIMIT_RETRY_AFTER, {
    value: Math.max(1, Math.ceil(ttl / 1000)),
  });
  error.statusCode = 429;
  return error;
};

const MAP_EXAMPLE_DEFAULT_PLAYER_COUNT = 4;
const MAP_EXAMPLE_MIN_PLAYER_COUNT = 2;
const MAP_EXAMPLE_MAX_PLAYER_COUNT = MAX_TEAMS;
const MAP_EXAMPLE_MAP_MODES: LobbyConfig['map_mode'][] = [
  'random',
  'maze',
  'archipelago',
  'mediterranean',
  'huaxia',
  'mega_random',
];

const USERNAME_REGEX = /^[A-Za-z0-9_]{3,20}$/;
// 首页「在线」列表展示条数（参考排行榜前 10，取 8）。
const ONLINE_LIST_LIMIT = 8;
// 连接/断开频繁，home_online 失效通知做简单节流合并。
const HOME_ONLINE_NOTIFY_DELAY_MS = 2000;
// 在线状态会随时间自然过期（无事件触发），周期扫描掉线用户并补广播。
const PRESENCE_SWEEP_INTERVAL_MS = 30_000;
// 封禁时长入参下限/上限（毫秒）：最短 1 分钟，最长约 100 年（相当于永久之外的极大值）。
const BAN_DURATION_MIN_MS = 60_000;
const BAN_DURATION_MAX_MS = 100 * 365 * 24 * 3600_000;

// 统一在线状态模型：「用户最近一次有效请求/动作时间」是唯一事实来源——
// 在线 = 最近 5 分钟内有活动；「最后在线」= 该时间戳；在线人数 = 在线用户去重计数。
// 任何已认证 HTTP 请求（/api/online 自身除外）与任何 socket 事件都经 recordPresence
// 刷新活动时间，唯一例外是纯机械保活的 room_heartbeat：它只在 socket 确为某房间
// 成员时才计入（见 room_heartbeat 处理器），防止未进房的挂着标签页靠心跳永久在线。
// bot 连接（ROKA_BOT_TOKENS 合成用户 / 服务端托管 bot）不计入。
const presenceService = new PresenceService({
  persist: (username, lastSeenAt) => {
    void userStore.setLastSeenAt(username, lastSeenAt).catch(() => undefined);
  },
});
// home_online 广播在 boot 内创建 io 后赋值；此前（启动期）为空操作。
let notifyHomeOnline: () => void = () => undefined;
// 记录一次用户活动；离线→在线转换时广播 home_online。
const recordPresence = (username: string): void => {
  if (presenceService.touch(username)) {
    notifyHomeOnline();
  }
};

/**
 * Bot 令牌表：ROKA_BOT_TOKENS 格式 "token1:username1,token2:username2"。
 * 仅用于 socket.io 握手认证，合成用户不要求存在于 userStore。
 */
const botTokens = new Map<string, string>();
for (const entry of String(process.env.ROKA_BOT_TOKENS ?? '').split(',')) {
  const trimmed = entry.trim();
  if (!trimmed) {
    continue;
  }
  const separatorIndex = trimmed.indexOf(':');
  if (separatorIndex <= 0) {
    continue;
  }
  const token = trimmed.slice(0, separatorIndex).trim();
  const username = trimmed.slice(separatorIndex + 1).trim();
  if (token && USERNAME_REGEX.test(username)) {
    botTokens.set(token, username);
  }
}

const buildMapExample = async (
  mapMode: LobbyConfig['map_mode'],
  playerCount: number,
  mapRegion = DEFAULT_MAP_REGION,
): Promise<{
  map_mode: LobbyConfig['map_mode'];
  map_region: LobbyConfig['map_region'];
  n: number;
  m: number;
  grid_type: number[];
  army_cnt: number[];
}> => {
  const mapToken = randomBytes(16).toString('hex');
  const mapSizeRatio = resolveMapSizeRatioByPlayers(playerCount);
  const playerNames = Array.from({ length: playerCount }, (_, index) => `P${index + 1}`);
  const playerTeams = Array.from({ length: playerCount }, (_, index) => index + 1);
  const generated = await GameEngine.buildReplayBaseMap({
    ai_difficulty: 'normal',
    server_bot_seats: [],
    multi_line: false,
    map_size: 'normal',
    width_ratio: mapSizeRatio,
    height_ratio: mapSizeRatio,
    city_ratio: 0.5,
    mountain_ratio: 0.5,
    // 与正式对局一致（lobby-service FIXED_SWAMP_RATIO），示例地图应包含沼泽。
    swamp_ratio: FIXED_SWAMP_RATIO,
    speed: 1,
    allow_team: false,
    fog_mode: 'visible',
    map_token: mapToken,
    map_mode: mapMode,
    map_region: normalizeMapRegion(mapRegion),
    player_names: playerNames,
    player_teams: playerTeams,
  });
  return {
    map_mode: mapMode,
    map_region: normalizeMapRegion(mapRegion),
    ...generated,
  };
};

const isMapExampleMode = (value: string): value is LobbyConfig['map_mode'] =>
  MAP_EXAMPLE_MAP_MODES.includes(value as LobbyConfig['map_mode']);

interface DecoratedAnnouncement extends Announcement {
  html: string;
}

interface FeedAuthorInfo {
  colorClass: string;
  title: string;
  admin: boolean;
  banned: boolean;
  starred: boolean;
}

interface DecoratedFeedComment {
  id: string;
  author: string;
  text: string;
  time: number;
  html: string;
  mentions: string[];
  authorInfo: FeedAuthorInfo;
  canManage: boolean;
}

interface DecoratedFeedPost {
  id: string;
  author: string;
  text: string;
  time: number;
  likes: string[];
  comments: DecoratedFeedComment[];
  html: string;
  mentions: string[];
  authorInfo: FeedAuthorInfo;
  canManage: boolean;
}

// @提及解析：用户名存在时返回规范形式，不存在/改名后由渲染层降级为普通文本。
const resolveFeedMention = (token: string): string | null => userStore.resolveUsername(token);

const usernameAppearance = (username: string, rating: number, ratingGames: number) => {
  const admin = userStore.isAdminUser(username);
  const banned = userStore.getBanStatus(username).banned;
  const tier = ratingTier(rating, ratingGames);
  return {
    colorClass: banned ? 'rt-banned' : admin ? 'rt-admin' : tier.className,
    title: banned ? '已封禁' : admin ? 'Headquarters' : tier.title,
    admin,
    banned,
    ...userStore.getPublicAppearance(username),
  };
};

const decorateFeedComment = (comment: FeedComment, viewer: string | null): DecoratedFeedComment => {
  const { rating, ratingGames } = userStore.getDisplayRating(comment.author);
  const rendered = renderRichTextWithMentions(comment.text, resolveFeedMention);
  return {
    ...comment,
    html: rendered.html,
    mentions: rendered.mentions,
    authorInfo: usernameAppearance(comment.author, rating, ratingGames),
    canManage: viewer !== null && (viewer === comment.author || userStore.isAdminUser(viewer)),
  };
};

const decorateFeedPost = (post: FeedPost, viewer: string | null): DecoratedFeedPost => {
  const { rating, ratingGames } = userStore.getDisplayRating(post.author);
  const rendered = renderRichTextWithMentions(post.text, resolveFeedMention);
  return {
    ...post,
    comments: post.comments.map((comment) => decorateFeedComment(comment, viewer)),
    html: rendered.html,
    mentions: rendered.mentions,
    authorInfo: usernameAppearance(post.author, rating, ratingGames),
    canManage: viewer !== null && (viewer === post.author || userStore.isAdminUser(viewer)),
  };
};

const parseMapExamplePlayerCount = (value: unknown): number => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) {
    return MAP_EXAMPLE_DEFAULT_PLAYER_COUNT;
  }
  return Math.max(MAP_EXAMPLE_MIN_PLAYER_COUNT, Math.min(MAP_EXAMPLE_MAX_PLAYER_COUNT, parsed));
};

const REPLAY_DOWNLOAD_STATE_MAX_KEYS = 10_000;
const REPLAY_WINDOW_MS = 60_000;
const REPLAY_DOWNLOAD_DISABLED_RETRY_AFTER_SECONDS = 3600;
const replayDownloadUsage = new Map<string, number[]>();
const replayActiveDownloads = new Map<string, number>();

const cleanupReplayDownloadState = (now: number): void => {
  for (const [key, timestamps] of replayDownloadUsage) {
    const live = timestamps.filter((time) => time > now - REPLAY_WINDOW_MS);
    if (live.length) replayDownloadUsage.set(key, live);
    else replayDownloadUsage.delete(key);
  }
};
const replayDownloadStateCleanupTimer = setInterval(
  () => cleanupReplayDownloadState(Date.now()),
  REPLAY_WINDOW_MS,
);
replayDownloadStateCleanupTimer.unref();

type ReplayDownloadAdmission =
  { allowed: true; release: () => void } | { allowed: false; retryAfter: number; error: string };

const admitReplayDownload = (request: FastifyRequest): ReplayDownloadAdmission => {
  const key = resolveRateLimitKey(request);
  const active = replayActiveDownloads.get(key) ?? 0;
  if (active >= 2) {
    return { allowed: false, retryAfter: 1, error: '同时下载回放最多 2 个，请稍后重试。' };
  }
  if (active === 0 && replayActiveDownloads.size >= REPLAY_DOWNLOAD_STATE_MAX_KEYS) {
    return { allowed: false, retryAfter: 60, error: '回放下载繁忙，请稍后重试。' };
  }
  const now = Date.now();
  const usage = (replayDownloadUsage.get(key) ?? []).filter((time) => time > now - REPLAY_WINDOW_MS);
  const limit = lobbyService.hasActiveGames() ? 6 : 12;
  if (usage.length >= limit) {
    replayDownloadUsage.set(key, usage);
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((usage[usage.length - limit] + REPLAY_WINDOW_MS - now) / 1000)),
      error: `每个 IP 滚动 60 秒最多下载回放 ${limit} 次，请稍后重试。`,
    };
  }
  if (!replayDownloadUsage.has(key) && replayDownloadUsage.size >= REPLAY_DOWNLOAD_STATE_MAX_KEYS) {
    cleanupReplayDownloadState(now);
    if (replayDownloadUsage.size >= REPLAY_DOWNLOAD_STATE_MAX_KEYS) {
      return { allowed: false, retryAfter: 60, error: '回放下载繁忙，请稍后重试。' };
    }
  }
  usage.push(now);
  replayDownloadUsage.set(key, usage);
  replayActiveDownloads.set(key, active + 1);
  let released = false;
  return {
    allowed: true,
    release: () => {
      if (released) return;
      released = true;
      const count = replayActiveDownloads.get(key) ?? 0;
      if (count <= 1) replayActiveDownloads.delete(key);
      else replayActiveDownloads.set(key, count - 1);
    },
  };
};

const replayReadError = (error: unknown, reply: FastifyReply) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT'
    ? reply.code(404).send({ error: '回放不存在。' })
    : reply.code(422).send({ error: '回放格式不支持或回放损坏。' });
const handleReplayDownload = async (
  request: FastifyRequest,
  reply: FastifyReply,
  download: () => Promise<FastifyReply>,
): Promise<FastifyReply> => {
  if (process.env.REPLAY_DOWNLOAD_DISABLED === '1') {
    return reply
      .code(503)
      .header('Retry-After', String(REPLAY_DOWNLOAD_DISABLED_RETRY_AFTER_SECONDS))
      .send({ error: '回放下载暂时停用，请稍后重试。' });
  }

  const admission = admitReplayDownload(request);
  if (admission.allowed === false) {
    return reply
      .code(429)
      .header('Retry-After', String(admission.retryAfter))
      .send({ error: admission.error });
  }

  try {
    return await download();
  } finally {
    admission.release();
  }
};

const parseJsonObject = (text: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
};

if (runtimeEnv.createdKeys.length > 0) {
  app.log.info({ keys: runtimeEnv.createdKeys }, '已自动补全缺失环境变量到 .env。');
}

const boot = async (listen = true): Promise<void> => {
  const accountDeviceCrypto = await loadAccountDeviceCrypto(dataDir);
  await userStore.ensureReady();
  await replayStore.ensureReady();
  await accountDeviceStore.ensureReady((message) => app.log.warn(message));
  await feedStore.ensureReady();
  await chatModeration.ensureReady();
  await securityAudit.ensureReady();
  // Expiry applies even on an idle server; no raw chat is included in error logs.
  const flushChatAudit = (): void => {
    void chatModeration.flush().catch((error) => app.log.error({ err: error }, 'chat audit write failed'));
  };
  const chatAuditTimer = setInterval(() => {
    flushChatAudit();
    void securityAudit
      .expireChat()
      .catch((error) => app.log.error({ err: error }, 'chat review expiry failed'));
  }, 60_000);
  chatAuditTimer.unref();
  await announcementStore.ensureReady();
  await pollStore.ensureReady();
  await userStore.initializeHistoricalPoints(await replayStore.listReplays(), feedStore.listAll());
  await stargazerService.start();
  app.addHook('onClose', async () => stargazerService.stop());

  // 重启恢复：从落盘的 lastSeenAt 重建在线状态内存表。
  presenceService.seed(userStore.listLastSeen());

  await app.register(fastifyRateLimit, {
    max: GENERAL_RATE_LIMIT.max,
    timeWindow: GENERAL_RATE_LIMIT.timeWindow,
    keyGenerator: resolveRateLimitKey,
    errorResponseBuilder: (_request, context) => buildRateLimitError(context.after, context.ttl),
  });
  app.setErrorHandler((error, request, reply) => {
    const rateLimitError = error as RateLimitError;
    const retryAfterSeconds = rateLimitError[RATE_LIMIT_RETRY_AFTER];
    if (
      rateLimitError.statusCode === 429 &&
      retryAfterSeconds !== undefined &&
      isHtmlPageNavigation(request)
    ) {
      return reply
        .code(429)
        .header('Retry-After', String(retryAfterSeconds))
        .type('text/html; charset=utf-8')
        .send(rateLimitHtml(retryAfterSeconds));
    }
    return reply.send(error);
  });
  app.addHook('onRequest', app.rateLimit(GENERAL_RATE_LIMIT));
  app.addHook('onClose', async () => {
    clearInterval(chatAuditTimer);
    await Promise.all([chatModeration.flush(), securityAudit.flush()]);
  });
  app.addHook('onSend', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    if (
      pathname === accountDeviceObservePath ||
      pathname === accountDevicePublicKeyPath ||
      pathname.startsWith('/api/admin/') ||
      pathname === '/api/poll' ||
      pathname.startsWith('/api/poll/')
    ) {
      reply.header('Cache-Control', 'no-store');
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    const token = authService.getTokenFromCookie(request.headers.cookie);
    const authUser = authService.verifyAuthToken(token);
    if (!authUser) {
      if (token) authService.clearAuthCookie(reply);
      if (authService.isPublicPath(pathname, request.method)) {
        return;
      }
      if (pathname.startsWith('/api/')) {
        return reply.code(401).send({ error: '未登录或登录已失效。' });
      }
      return reply.redirect('/login');
    }

    const banStatus = userStore.getBanStatus(authUser.username);
    if (banStatus.banned) {
      return reply.code(403).send({ error: formatBanMessage(banStatus) });
    }
    (request as AuthRequest).authUser = authUser;
    if (
      pathname !== accountDeviceObservePath &&
      pathname !== accountDevicePublicKeyPath &&
      !pathname.startsWith('/api/admin/account-associations')
    ) {
      const clientIp = resolveClientIp(request);
      if (clientIp) {
        void userStore
          .recordActivityIp(authUser.username, clientIp)
          .catch((error) => app.log.error({ err: error }, 'user IP activity write failed'));
      }
    }
    // 任何已认证请求都算一次用户活动；/api/online 自身除外（在线状态查询是被动
    // 轮询，计入会让在线状态自我维持、永不掉线）。
    if (pathname !== '/api/online') {
      recordPresence(authUser.username);
    }
  });

  await app.register(fastifyStatic, {
    root: path.join(process.cwd(), 'static'),
    prefix: '/',
    preCompressed: true,
    setHeaders(response, filePath) {
      if (/[/\\]intro[/\\]assets[/\\][^/\\]+\.[a-f0-9]{16}\./.test(filePath)) {
        response.header('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  });

  await app.register(async (webhookApp) => {
    const webhookRateLimitPreHandler = webhookApp.rateLimit(WEBHOOK_RATE_LIMIT);

    webhookApp.removeContentTypeParser('application/json');
    webhookApp.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, payload, done) => {
      done(null, payload);
    });

    const postReceiveHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const body = request.body;
      const rawBody = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : body ? JSON.stringify(body) : '');
      const headers = request.headers as Record<string, unknown>;

      if (!webhookUpdater.isAuthorized(rawBody, headers)) {
        return reply.code(401).send({ error: 'Webhook signature verification failed.' });
      }

      const eventHeader = request.headers['x-github-event'];
      const event =
        typeof eventHeader === 'string'
          ? eventHeader
          : Array.isArray(eventHeader) && typeof eventHeader[0] === 'string'
            ? eventHeader[0]
            : '';

      if (event === 'ping') {
        return reply.send({ ok: true, event: 'ping' });
      }

      if (event === 'push') {
        const payload = parseJsonObject(rawBody.toString('utf8'));
        if (!payload || typeof payload.ref !== 'string') {
          return reply.code(400).send({ error: 'Invalid webhook payload.' });
        }

        if (payload.ref !== 'refs/heads/main') {
          return reply.send({ ok: true, ignored: true, reason: 'non-main push' });
        }
        const queued = webhookUpdater.requestUpdate();
        return reply.code(202).send({ ok: true, queued });
      }

      if (event === 'star') {
        const payload = parseJsonObject(rawBody.toString('utf8'));
        const action = payload?.action;
        const sender = payload?.sender;
        if (
          (action !== 'created' && action !== 'deleted') ||
          !sender ||
          typeof sender !== 'object' ||
          typeof (sender as Record<string, unknown>).login !== 'string'
        ) {
          return reply.code(400).send({ error: 'Invalid webhook payload.' });
        }
        const login = (sender as Record<string, unknown>).login as string;
        const avatarUrl = (sender as Record<string, unknown>).avatar_url;
        const updated = await stargazerService.handleStarEvent(
          action,
          login,
          typeof avatarUrl === 'string' ? avatarUrl : undefined,
        );
        if (!updated) return reply.code(400).send({ error: 'Invalid webhook payload.' });

        const username = userStore.findUsernameByGithubLogin(login);
        const githubId = username ? userStore.getGithubCredential(username)?.id : undefined;
        if (username && githubId !== undefined) {
          await userStore.updateGithubStar(username, githubId, action === 'created', Date.now());
        }
        return reply.send({ ok: true, event: 'star', starred: action === 'created' });
      }

      return reply.code(400).send({ error: 'Unsupported webhook event.' });
    };

    webhookApp.post('/postreceive', { preHandler: webhookRateLimitPreHandler }, postReceiveHandler);
  });

  // createRateLimit evaluates independently of the global hook's rateLimitRan marker.
  const createIndependentRateLimitPreHandler = (options: {
    max: number;
    timeWindow: string;
    keyGenerator?: (request: FastifyRequest) => string;
  }) => {
    const checkRateLimit = app.createRateLimit(options);
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const result = await checkRateLimit(request);
      if (result.isAllowed !== false) return;
      reply
        .header('x-ratelimit-limit', result.max)
        .header('x-ratelimit-remaining', result.isExceeded ? 0 : result.remaining)
        .header('x-ratelimit-reset', result.ttlInSeconds);
      if (!result.isExceeded) return;
      const retryAfterSeconds = Math.max(1, result.ttlInSeconds);
      reply.header('Retry-After', String(retryAfterSeconds));
      throw buildRateLimitError(`${retryAfterSeconds} seconds`, result.ttl);
    };
  };
  const authPageRateLimitPreHandler = createIndependentRateLimitPreHandler(AUTH_PAGE_RATE_LIMIT);
  const authActionRateLimitPreHandler = createIndependentRateLimitPreHandler(AUTH_ACTION_RATE_LIMIT);
  const checkReplayListRateLimit = app.createRateLimit({ max: 12, timeWindow: '1 minute' });
  const replayListRateLimitPreHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await checkReplayListRateLimit(request);
    if (result.isAllowed === false && result.isExceeded) {
      return reply
        .code(429)
        .header('Retry-After', String(result.ttlInSeconds))
        .send({ error: '回放列表每分钟最多访问 12 次。' });
    }
  };

  const invalidInvite = (_request: FastifyRequest, reply: FastifyReply) =>
    reply.code(404).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Roka - 邀请链接</title><body style="margin:48px auto;padding:0 24px;max-width:640px;font-family:sans-serif;color:#253042;background:#f3f8f8">
<h1 style="color:teal">Roka</h1><p>邀请链接不完整或已失效，请向邀请人复制完整的邀请链接。</p><a href="/" style="color:teal">返回首页</a></body></html>`);

  app.get('/invite', { preHandler: authPageRateLimitPreHandler }, invalidInvite);
  app.get<{ Params: { username: string } }>(
    '/invite/:username',
    { preHandler: authPageRateLimitPreHandler },
    async (request, reply) => {
      const username = userStore.resolveUsername(request.params.username);
      if (!username) return invalidInvite(request, reply);
      return reply.redirect('/login?ref=' + encodeURIComponent(username));
    },
  );

  app.get('/login', { preHandler: authPageRateLimitPreHandler }, async (request, reply) => {
    const token = authService.getTokenFromCookie(request.headers.cookie);
    const authUser = authService.verifyAuthToken(token);
    if (authUser) {
      return reply.redirect('/');
    }
    return serveAssetTemplate(request, reply, 'login.html', 'text/html');
  });

  app.get('/api/auth/captcha', { preHandler: authActionRateLimitPreHandler }, async (_request, reply) => {
    return reply.send(captchaService.createChallenge());
  });

  app.post('/api/referrals/click', { preHandler: authActionRateLimitPreHandler }, async (request, reply) => {
    const existing = authService.getReferralFromCookie(request.headers.cookie);
    if (existing && userStore.resolveUsername(existing)) {
      return reply.send({ ok: true });
    }
    const body = request.body as { referrer?: unknown };
    const referrer = userStore.resolveUsername(String(body?.referrer ?? ''));
    if (!referrer) return reply.send({ ok: false });
    await userStore.recordReferralClick(referrer);
    authService.setReferralCookie(reply, referrer);
    return reply.send({ ok: true });
  });

  app.post('/api/auth/register', { preHandler: authActionRateLimitPreHandler }, async (request, reply) => {
    const body = request.body as {
      username?: string;
      password?: string;
      captchaId?: string;
      captchaCode?: string;
      website?: string;
      confirmed?: unknown;
    };
    const usernameRaw = String(body?.username ?? '');
    const password = String(body?.password ?? '');
    const captchaId = String(body?.captchaId ?? '');
    const captchaCode = String(body?.captchaCode ?? '');
    const honeypot = String(body?.website ?? '').trim();

    if (honeypot.length > 0) {
      return reply.code(400).send({ error: '请求无效。' });
    }

    const warning =
      USERNAME_REGEX.test(usernameRaw.trim()) && publicationWarning(usernameRaw, body?.confirmed, true);
    if (warning) return reply.code(409).send(warning);

    const captchaCheck = captchaService.verifyAndConsume(captchaId, captchaCode);
    if (!captchaCheck.ok) {
      return reply.code(400).send({ error: captchaCheck.error ?? '验证码校验失败。' });
    }

    const clientIp = resolveClientIp(request);
    const review = await registrationSecurity.review(usernameRaw, clientIp);
    if (review.allowed === false) {
      if (review.retryAfter) reply.header('Retry-After', String(review.retryAfter));
      return reply.code(review.status).send({ error: review.error });
    }

    try {
      const referrer = authService.getReferralFromCookie(request.headers.cookie) ?? undefined;
      const username = await userStore.register(usernameRaw, password, referrer, clientIp ?? undefined);
      const sessionId = await userStore.createSession(username, clientIp ?? undefined);
      try {
        await registrationSecurity.afterRegistration(username, clientIp, review.relatedBannedUsernames);
      } catch (error) {
        app.log.error({ err: error }, 'registration security audit write failed');
      }
      await authService.activateSession(username, sessionId);
      const token = authService.signAuthToken(username, sessionId);
      authService.clearReferralCookie(reply);
      authService.setAuthCookie(reply, token);
      return reply.send({ username });
    } catch (error) {
      const message = error instanceof Error ? error.message : '注册失败。';
      const status = message.includes('存在') ? 409 : 400;
      return reply.code(status).send({ error: message });
    }
  });

  app.post('/api/auth/login', { preHandler: authActionRateLimitPreHandler }, async (request, reply) => {
    const body = request.body as {
      username?: string;
      password?: string;
      captchaId?: string;
      captchaCode?: string;
      website?: string;
    };
    const usernameRaw = String(body?.username ?? '');
    const password = String(body?.password ?? '');
    const captchaId = String(body?.captchaId ?? '');
    const captchaCode = String(body?.captchaCode ?? '');
    const honeypot = String(body?.website ?? '').trim();

    if (honeypot.length > 0) {
      return reply.code(400).send({ error: '请求无效。' });
    }

    const captchaCheck = captchaService.verifyAndConsume(captchaId, captchaCode);
    if (!captchaCheck.ok) {
      return reply.code(400).send({ error: captchaCheck.error ?? '验证码校验失败。' });
    }

    const verification = userStore.verifyPassword(usernameRaw, password);
    if (!verification) {
      return reply.code(401).send({ error: '用户名或密码错误。' });
    }

    const { username } = verification;
    const banStatus = userStore.getBanStatus(username);
    if (banStatus.banned) {
      return reply.code(403).send({ error: formatBanMessage(banStatus) });
    }

    let sessionId: string;
    try {
      sessionId = await verification.createSession(resolveClientIp(request) ?? undefined);
    } catch (error) {
      if (error instanceof PasswordChangedDuringLoginError) {
        return reply.code(401).send({ error: '用户名或密码错误。' });
      }
      throw error;
    }
    await authService.activateSession(username, sessionId);

    const token = authService.signAuthToken(username, sessionId);
    authService.clearReferralCookie(reply);
    authService.setAuthCookie(reply, token);
    return reply.send({ username });
  });

  app.post('/api/auth/logout', { preHandler: authActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (authUser) {
      await userStore.clearSession(authUser.username, authUser.sid);
      authService.disconnectSessionSockets(authUser.username, authUser.sid, 'logout');
    }
    authService.clearAuthCookie(reply);
    return reply.send({ ok: true });
  });

  app.post(
    '/api/auth/change-password',
    {
      bodyLimit: PASSWORD_CHANGE_BODY_LIMIT,
      logLevel: 'warn',
      onRequest: async (request, reply) => {
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return reply.code(415).send({ error: '请求必须使用 JSON。' });
        }
      },
      preHandler: authActionRateLimitPreHandler,
      errorHandler: (error, _request, reply) => {
        if (error.statusCode === 400) return reply.code(400).send({ error: '请求无效。' });
        if (error.statusCode === 413) return reply.code(413).send({ error: '请求体过大。' });
        return reply.send(error);
      },
      onSend: async (_request, reply) => {
        reply.header('Cache-Control', 'no-store');
      },
    },
    async (request, reply) => {
      const authUser = (request as AuthRequest).authUser;
      if (!authUser || typeof authUser.sid !== 'string' || authUser.sid.length === 0) {
        return reply.code(401).send({ error: '未登录或登录已失效。' });
      }

      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply.code(400).send({ error: '请求无效。' });
      }
      const payload = body as Record<string, unknown>;
      const currentPassword = payload.currentPassword;
      const newPassword = payload.newPassword;
      const confirmPassword = payload.confirmPassword;
      if (
        typeof currentPassword !== 'string' ||
        typeof newPassword !== 'string' ||
        typeof confirmPassword !== 'string'
      ) {
        return reply.code(400).send({ error: '请求无效。' });
      }

      let result;
      try {
        result = await userStore.changePassword(
          authUser.username,
          currentPassword,
          newPassword,
          confirmPassword,
          authUser.sid,
        );
      } catch (error) {
        request.log.error({ err: error }, 'password change failed');
        return reply.code(500).send({ error: '密码修改失败，请稍后重试。' });
      }
      if ('error' in result) return reply.code(result.status).send({ error: result.error });
      for (const sid of result.revokedSessionIds) {
        authService.disconnectSessionSockets(authUser.username, sid, 'password-changed');
      }
      return reply.send({ ok: true });
    },
  );

  const githubNoStore = (reply: FastifyReply): FastifyReply =>
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');

  app.post(
    '/api/auth/github/start',
    { preHandler: authActionRateLimitPreHandler },
    async (request, reply) => {
      githubNoStore(reply);
      const authUser = (request as AuthRequest).authUser;
      try {
        return reply.send({ url: githubService.startLink(authUser) });
      } catch (error) {
        if (error instanceof GithubServiceError && error.code === 'not-configured') {
          return reply.code(503).send({ error: '管理员尚未配置 GitHub OAuth，暂不能绑定。' });
        }
        return reply.code(400).send({ error: '无法开始 GitHub 绑定，请重新登录后重试。' });
      }
    },
  );

  app.get(
    '/api/auth/github/callback',
    { preHandler: authActionRateLimitPreHandler, logLevel: 'silent' },
    async (request, reply) => {
      githubNoStore(reply);
      const authUser = (request as AuthRequest).authUser;
      const profilePath = `/u/${encodeURIComponent(authUser.username)}`;
      try {
        await githubService.completeLink(authUser, request.query as Record<string, unknown>);
        socketServer?.emit('home_leaderboard');
        return reply.redirect(`${profilePath}?github=linked`);
      } catch (error) {
        const code = error instanceof GithubServiceError ? error.code : 'failed';
        const allowed = new Set(['not-configured', 'state', 'denied', 'exchange', 'identity', 'conflict']);
        return reply.redirect(`${profilePath}?github=${allowed.has(code) ? code : 'failed'}`);
      }
    },
  );

  app.post(
    '/api/auth/github/unlink',
    { preHandler: authActionRateLimitPreHandler },
    async (request, reply) => {
      githubNoStore(reply);
      const authUser = (request as AuthRequest).authUser;
      await githubService.unlink(authUser.username);
      socketServer?.emit('home_leaderboard');
      return reply.send({ ok: true });
    },
  );

  app.get('/api/auth/me', async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    return reply.send({
      username: authUser.username,
      rating: userStore.getDisplayRating(authUser.username),
      ...userStore.getPublicAppearance(authUser.username),
      isAdmin: userStore.isAdminUser(authUser.username),
      isSuperAdmin: userStore.isSuperAdminUser(authUser.username),
      github: {
        configured: githubService.isConfigured(),
        link: userStore.getGithubPublicProfile(authUser.username),
      },
      // 会话戳不下发到 JSON 接口：任何 JWT 持有者（含第三方 bot）都能调本接口
      // 自取戳并伪造 client_verify 洗掉 [AI] 标记。戳只随游戏页 HTML 注入
      // （见 serveGameHtml），socket 直连的 bot 拿不到。
    });
  });

  app.get(accountDevicePublicKeyPath, { logLevel: 'warn' }, async () => ({
    publicKey: accountDeviceCrypto.publicKey,
  }));

  app.post(
    accountDeviceObservePath,
    {
      bodyLimit: 16 * 1024,
      logLevel: 'warn',
      onRequest: async (request, reply) => {
        if (request.headers['content-type']?.trim().toLowerCase() !== 'application/octet-stream') {
          return reply.code(415).send({ error: '设备观察请求格式不受支持。' });
        }
      },
      errorHandler: (error, request, reply) => {
        if (error.statusCode === 400) return reply.code(400).send({ error: '设备观察数据无效。' });
        if (error.statusCode === 413) return reply.code(413).send({ error: '设备观察请求体过大。' });
        if (error.statusCode === 415) return reply.code(415).send({ error: '设备观察请求格式不受支持。' });
        if (error.statusCode === 429) return reply.send(error);
        request.log.error('Account device observation failed');
        return reply.code(500).send({ error: '设备观察暂不可用。' });
      },
    },
    async (request, reply) => {
      const authUser = (request as AuthRequest).authUser;
      if (!authUser) return reply.code(401).send({ error: '未登录或登录已失效。' });
      const observation = parseAccountDeviceObservation(accountDeviceCrypto.decrypt(request.body));
      if (!observation) return reply.code(400).send({ error: '设备观察数据无效。' });
      await accountDeviceStore.observe(authUser.username, authUser.sid, observation);
      return reply.send({ ok: true });
    },
  );

  // ---------- 后台管理（仅管理员；授予/撤销管理员仅超级管理员） ----------

  const adminActionRateLimitPreHandler = app.rateLimit({ max: 60, timeWindow: '1 minute' });

  // 管理接口统一的权限闸：未登录由全局钩子拦截（401），已登录但非管理员在此 403。
  const requireAdmin = (request: FastifyRequest, reply: FastifyReply): AuthUser | null => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser || !userStore.isAdminUser(authUser.username)) {
      void reply.code(403).send({ error: '仅管理员可以执行该操作。' });
      return null;
    }
    return authUser;
  };

  const validateBanTarget = (target: string, admin: AuthUser, reply: FastifyReply): boolean => {
    if (!USERNAME_REGEX.test(target) || !userStore.resolveUsername(target)) {
      void reply.code(404).send({ error: '用户不存在。' });
    } else if (target.toLowerCase() === admin.username.toLowerCase()) {
      void reply.code(400).send({ error: '不能封禁自己。' });
    } else if (userStore.isSuperAdminUser(target)) {
      void reply.code(403).send({ error: '不能封禁超级管理员。' });
    } else if (userStore.isAdminUser(target) && !userStore.isSuperAdminUser(admin.username)) {
      void reply.code(403).send({ error: '只有超级管理员可以封禁管理员。' });
    } else return true;
    return false;
  };

  const associationPage = (value: unknown): number =>
    typeof value === 'string' && /^[1-9][0-9]{0,7}$/.test(value) ? Number(value) : 1;

  app.get('/api/admin/account-associations', { logLevel: 'warn' }, async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const { page } = request.query as { page?: string };
    return reply.send(accountDeviceStore.listGroups(associationPage(page)));
  });

  app.get('/api/admin/account-associations/:id', { logLevel: 'warn' }, async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const { id } = request.params as { id: string };
    const { page, edgePage } = request.query as { page?: string; edgePage?: string };
    const group = accountDeviceStore.getGroup(id, associationPage(page), associationPage(edgePage));
    if (!group) return reply.code(404).send({ error: '未找到该账号关联分组。' });
    return reply.send(group);
  });

  app.get('/api/admin/referrals', async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    return reply.send({ items: userStore.listReferralsForAdmin() });
  });

  app.post(
    '/api/admin/referrals/exclude',
    { preHandler: adminActionRateLimitPreHandler },
    async (request, reply) => {
      const admin = requireAdmin(request, reply);
      if (!admin) return;
      const body = request.body as { invitee?: unknown; reason?: unknown };
      const excluded = await userStore.excludeReferral(
        String(body?.invitee ?? ''),
        String(body?.reason ?? ''),
      );
      if (!excluded) return reply.code(404).send({ error: '没有可排除的邀请归因。' });
      return reply.send({ ok: true });
    },
  );

  const serveAdmin = (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser || !userStore.isAdminUser(authUser.username)) {
      return reply.redirect('/');
    }
    return reply
      .header('Cache-Control', 'no-store')
      .type('text/html')
      .send(renderAssetTemplate('admin.html').body);
  };
  app.get('/admin', async (request, reply) => serveAdmin(request, reply));

  app.get('/api/admin/chat-audit', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as { username?: string; room?: string; candidates?: string; before?: string };
    reply.header('Cache-Control', 'no-store');
    return reply.send({
      items: chatModeration.list({
        username: String(query.username ?? '').slice(0, 20),
        room: String(query.room ?? '').slice(0, 15),
        candidates: query.candidates === '1',
        before: String(query.before ?? '').slice(0, 36) || undefined,
      }),
    });
  });

  app.post(
    '/api/admin/chat-release',
    { preHandler: adminActionRateLimitPreHandler },
    async (request, reply) => {
      const admin = requireAdmin(request, reply);
      if (!admin) return;
      const target = String((request.body as { username?: unknown })?.username ?? '').trim();
      if (!USERNAME_REGEX.test(target) || !userStore.getPublicProfile(target)) {
        return reply.code(404).send({ error: '用户不存在。' });
      }
      chatModeration.release(target, admin.username);
      await chatModeration.flush();
      return reply.send({ ok: true });
    },
  );

  app.get('/api/admin/security/dashboard', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const now = Date.now();
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const users = userStore.listUsersForAdmin();
    const pending = securityAudit.pendingReviews();
    return reply.send({
      summary: {
        totalUsers: users.length,
        activeBans: users.filter((user) => user.bannedUntil !== null).length,
        registrationsToday: users.filter((user) => user.createdAt >= today.getTime()).length,
        registrations7Days: users.filter((user) => user.createdAt >= now - 7 * 24 * 60 * 60 * 1000).length,
        registrationBlocks24Hours: securityAudit.count(
          'registration_rate_limited',
          now - 24 * 60 * 60 * 1000,
        ),
        usernameAutoBans: securityAudit.count('username_auto_banned'),
        pendingBanEvasions: pending.filter((entry) => entry.type === 'possible_ban_evasion').length,
        pendingReviews: pending.length,
      },
      recentEvents: securityAudit.list({}, 10),
      lastScan: securityAudit.latestScan(),
    });
  });

  app.get('/api/admin/security/events', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as {
      type?: unknown;
      username?: unknown;
      ip?: unknown;
      before?: unknown;
      resolution?: unknown;
    };
    const resolution = query.resolution;
    const items = securityAudit.list({
      type: String(query.type ?? '').slice(0, 50),
      username: String(query.username ?? '').slice(0, 100),
      ip: String(query.ip ?? '').slice(0, 100),
      before: String(query.before ?? '').slice(0, 36),
      resolution:
        resolution === 'pending' || resolution === 'ignored' || resolution === 'banned'
          ? resolution
          : undefined,
    });
    return reply.send({ items, nextBefore: items.length === 100 ? items.at(-1)?.id : null });
  });

  app.get('/api/admin/security/pending', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    return reply.send({ items: securityAudit.pendingReviews() });
  });

  const reviewActionOptions = {
    bodyLimit: 4096,
    preHandler: createIndependentRateLimitPreHandler({ max: 60, timeWindow: '1 minute' }),
  };
  app.post('/api/admin/security/ignore', reviewActionOptions, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const { eventId } = (request.body ?? {}) as { eventId?: unknown };
    if (typeof eventId !== 'string' || !POLL_ID_PATTERN.test(eventId)) {
      return reply.code(400).send({ error: '安全事件 ID 无效。' });
    }
    if (!(await securityAudit.resolveReview(eventId, admin.username, 'ignored'))) {
      return reply.code(409).send({ error: '该事件已处置或不再可复核。' });
    }
    return reply.send({ ok: true });
  });

  app.get('/api/admin/users', async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) {
      return;
    }
    return reply.send({
      items: userStore.listUsersForAdmin().map((entry) => {
        // 「最后在线」以 presence 内存表为准（落盘值最多滞后一个节流间隔）。
        const lastSeenAt = presenceService.getLastSeen(entry.username) ?? entry.lastSeenAt;
        return {
          ...entry,
          lastSeenAt,
          ...usernameAppearance(entry.username, entry.rating, entry.ratingGames),
        };
      }),
      viewer: admin.username,
      viewerIsSuperAdmin: userStore.isSuperAdminUser(admin.username),
    });
  });

  app.get<{ Params: { username: string } }>(
    '/api/admin/users/:username/device-observations',
    { logLevel: 'warn' },
    async (request, reply) => {
      if (!requireAdmin(request, reply)) return;
      const username = userStore.resolveUsername(request.params.username);
      return reply.send({ items: username ? accountDeviceStore.listDeviceConfigurations(username) : [] });
    },
  );

  // 封禁：{ username, permanent?: boolean, durationMs?: number }；permanent 优先。
  app.post('/api/admin/ban', reviewActionOptions, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) {
      return;
    }
    const body = request.body as {
      username?: unknown;
      permanent?: unknown;
      durationMs?: unknown;
      reason?: unknown;
      eventId?: unknown;
    };
    const target = String(body?.username ?? '').trim();
    if (!validateBanTarget(target, admin, reply)) return;

    const permanent = body?.permanent === true;
    const durationRaw = Number(body?.durationMs);
    if (!permanent && (!Number.isFinite(durationRaw) || durationRaw <= 0)) {
      return reply.code(400).send({ error: '封禁时长无效。' });
    }
    const bannedUntil = permanent
      ? -1
      : Date.now() + Math.min(BAN_DURATION_MAX_MS, Math.max(BAN_DURATION_MIN_MS, Math.floor(durationRaw)));

    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if ((body?.reason !== undefined && typeof body.reason !== 'string') || reason.length > 200) {
      return reply.code(400).send({ error: '封禁理由不能超过 200 字。' });
    }
    const ban = async () => {
      await userStore.banUser(target, bannedUntil, reason || '管理员手动封禁');
      authService.disconnectUserSockets(target);
      io.emit('home_leaderboard');
    };
    if (body?.eventId !== undefined) {
      if (typeof body.eventId !== 'string' || !POLL_ID_PATTERN.test(body.eventId)) {
        return reply.code(400).send({ error: '安全事件 ID 无效。' });
      }
      const resolved = await securityAudit.resolveReview(
        body.eventId,
        admin.username,
        'banned',
        async (entry) => {
          if (
            entry.username?.toLowerCase() !== target.toLowerCase() ||
            !validateBanTarget(target, admin, reply)
          )
            return false;
          await ban();
          return true;
        },
      );
      if (!resolved && !reply.sent) return reply.code(409).send({ error: '该事件已处置或不属于该用户。' });
      if (reply.sent) return;
    } else await ban();
    return reply.send({ ok: true, bannedUntil });
  });

  app.post('/api/admin/ban/reason', reviewActionOptions, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const { username, reason } = (request.body ?? {}) as { username?: unknown; reason?: unknown };
    if (typeof username !== 'string' || !validateBanTarget(username.trim(), admin, reply)) {
      if (!reply.sent) return reply.code(400).send({ error: '用户名无效。' });
      return;
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 200) {
      return reply.code(400).send({ error: '封禁理由需为 1–200 字。' });
    }
    const ban = await userStore.updateCurrentBanReason(username.trim(), reason);
    if (!ban) return reply.code(409).send({ error: '该用户没有可编辑的有效封禁。' });
    return reply.send({ ok: true, ban });
  });

  app.post('/api/admin/unban', { preHandler: adminActionRateLimitPreHandler }, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) {
      return;
    }
    const body = request.body as { username?: unknown };
    const target = String(body?.username ?? '').trim();
    if (!USERNAME_REGEX.test(target) || !userStore.getPublicProfile(target)) {
      return reply.code(404).send({ error: '用户不存在。' });
    }
    await userStore.unbanUser(target);
    chatModeration.release(target, admin.username);
    await chatModeration.flush();
    io.emit('home_leaderboard');
    return reply.send({ ok: true });
  });

  // 授予/撤销管理员：仅超级管理员；不能修改超级管理员自身。
  app.post('/api/admin/set-admin', { preHandler: adminActionRateLimitPreHandler }, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) {
      return;
    }
    if (!userStore.isSuperAdminUser(admin.username)) {
      return reply.code(403).send({ error: '仅超级管理员可以调整管理员权限。' });
    }
    const body = request.body as { username?: unknown; admin?: unknown };
    const target = String(body?.username ?? '').trim();
    if (!USERNAME_REGEX.test(target) || !userStore.getPublicProfile(target)) {
      return reply.code(404).send({ error: '用户不存在。' });
    }
    try {
      await userStore.setAdmin(target, body?.admin === true);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '操作失败。' });
    }
    io.emit('home_leaderboard');
    return reply.send({ ok: true });
  });

  // ---------- 策略 Bot（仅超级管理员）：服务端进程内运行所选 bot 模板 ----------

  // Bot 管理统一的权限闸：在 requireAdmin 之上再校验超级管理员（与 set-admin 相同）。
  const requireSuperAdmin = (request: FastifyRequest, reply: FastifyReply): AuthUser | null => {
    const admin = requireAdmin(request, reply);
    if (!admin) {
      return null;
    }
    if (!userStore.isSuperAdminUser(admin.username)) {
      void reply.code(403).send({ error: '仅超级管理员可以管理策略 Bot。' });
      return null;
    }
    return admin;
  };

  app.get('/api/admin/bots', async (request, reply) => {
    const admin = requireSuperAdmin(request, reply);
    if (!admin) {
      return;
    }
    return reply.send({ items: serverBotManager.list() });
  });

  // 枚举 bot-template/ 下可托管运行的模板（strategy.js / server-bot.js），供管理页下拉选择。
  app.get('/api/admin/bot-templates', async (request, reply) => {
    const admin = requireSuperAdmin(request, reply);
    if (!admin) {
      return;
    }
    return reply.send({ items: serverBotManager.listTemplates() });
  });

  // 启动：房间、用户名、模板及 Bot 配置。Bot 在服务器
  // 进程内以该用户身份连接本服务器，按所选模板加入房间并自动准备。
  app.post(
    '/api/admin/bots/start',
    { preHandler: adminActionRateLimitPreHandler },
    async (request, reply) => {
      const admin = requireSuperAdmin(request, reply);
      if (!admin) {
        return;
      }
      const body = request.body as {
        username?: unknown;
        room?: unknown;
        template?: unknown;
        allowTeam?: unknown;
        allowFog?: unknown;
        allowMultiLine?: unknown;
        allowSimple?: unknown;
        simpleDeltaRating?: unknown;
      };
      const username = String(body?.username ?? '').trim();
      const room = String(body?.room ?? '').trim();
      const template = String(body?.template ?? '').trim();
      const {
        allowTeam = false,
        allowFog = false,
        allowMultiLine = false,
        allowSimple,
        simpleDeltaRating,
      } = body ?? {};
      if (
        typeof allowTeam !== 'boolean' ||
        typeof allowFog !== 'boolean' ||
        typeof allowMultiLine !== 'boolean'
      ) {
        return reply.code(400).send({ error: 'allowTeam、allowFog、allowMultiLine 必须是布尔值。' });
      }
      if (typeof allowSimple !== 'boolean' || !isSimpleDeltaRating(simpleDeltaRating)) {
        return reply.code(400).send({ error: SIMPLE_CONFIG_ERROR });
      }
      if (!USERNAME_REGEX.test(username) || !userStore.getPublicProfile(username)) {
        return reply.code(404).send({ error: '用户不存在。' });
      }
      const banStatus = userStore.getBanStatus(username);
      if (banStatus.banned) {
        return reply.code(400).send({ error: `${formatBanMessage(banStatus)}不能用于运行 Bot。` });
      }
      if (room.length === 0 || room.length > 15) {
        return reply.code(400).send({ error: '房间号无效（长度 1~15）。' });
      }
      if (!template || !serverBotManager.listTemplates().some((item) => item.id === template)) {
        return reply.code(400).send({ error: '模板不存在或不可托管。' });
      }
      try {
        const bot = serverBotManager.start(username, room, template, {
          allowTeam,
          allowFog,
          allowMultiLine,
          allowSimple,
          simpleDeltaRating,
        });
        return reply.send({ ok: true, bot });
      } catch (error) {
        return reply.code(409).send({ error: error instanceof Error ? error.message : '启动失败。' });
      }
    },
  );

  // 运行中配置：写盘成功后才提交内存与房间变更。
  app.post(
    '/api/admin/bots/config',
    { preHandler: adminActionRateLimitPreHandler },
    async (request, reply) => {
      const admin = requireSuperAdmin(request, reply);
      if (!admin) {
        return;
      }
      const body = request.body as {
        id?: unknown;
        allowTeam?: unknown;
        allowFog?: unknown;
        allowMultiLine?: unknown;
        allowSimple?: unknown;
        simpleDeltaRating?: unknown;
      };
      const id = String(body?.id ?? '').trim();
      const allowTeam = body?.allowTeam;
      const allowFog = body?.allowFog;
      const allowMultiLine = body?.allowMultiLine;
      const allowSimple = body?.allowSimple;
      const simpleDeltaRating = body?.simpleDeltaRating;
      if (
        !id ||
        typeof allowTeam !== 'boolean' ||
        typeof allowFog !== 'boolean' ||
        typeof allowMultiLine !== 'boolean'
      ) {
        return reply.code(400).send({ error: 'id 必填，allowTeam、allowFog、allowMultiLine 必须是布尔值。' });
      }
      if (typeof allowSimple !== 'boolean' || !isSimpleDeltaRating(simpleDeltaRating)) {
        return reply.code(400).send({ error: SIMPLE_CONFIG_ERROR });
      }
      const config = { allowTeam, allowFog, allowMultiLine, allowSimple, simpleDeltaRating };
      try {
        const bot = serverBotManager.updateConfig(id, config);
        if (!bot) {
          return reply.code(404).send({ error: 'Bot 不存在或已停止。' });
        }
        const socketId = serverBotManager.getSocketId(id);
        const botSocket = socketId ? io.sockets.sockets.get(socketId) : undefined;
        if (botSocket?.data.isServerBot === true) {
          botSocket.data.serverBotAllowTeam = allowTeam;
          botSocket.data.serverBotAllowFog = allowFog;
          botSocket.data.serverBotAllowMultiLine = allowMultiLine;
        }
        const room = (socketId && lobbyService.lobbyOfSid.get(socketId)) || bot.room;
        lobbyService.updateServerBotConfig(io, room, bot.username, config);
        return reply.send({ ok: true, bot });
      } catch (error) {
        request.log.error(error, 'failed to update server bot config');
        return reply.code(500).send({ error: '配置保存失败，Bot 仍按原配置运行。' });
      }
    },
  );

  // 停止：{ id }。断开 bot 连接并清理其内存令牌。
  app.post('/api/admin/bots/stop', { preHandler: adminActionRateLimitPreHandler }, async (request, reply) => {
    const admin = requireSuperAdmin(request, reply);
    if (!admin) {
      return;
    }
    const body = request.body as { id?: unknown };
    const id = String(body?.id ?? '').trim();
    if (!serverBotManager.stop(id)) {
      return reply.code(404).send({ error: 'Bot 不存在或已停止。' });
    }
    return reply.send({ ok: true });
  });

  const feedActionRateLimitPreHandler = app.rateLimit({ max: 60, timeWindow: '1 minute' });

  const getPostPointsUpdates = (
    post: FeedPost,
    multiplier: number,
  ): Array<{ username: string; points: number }> => {
    const updates: Array<{ username: string; points: number }> = [
      { username: post.author, points: POST_POINTS * multiplier },
    ];
    for (const username of post.likes) {
      if (username.trim().toLowerCase() === post.author.trim().toLowerCase()) continue;
      updates.push(
        { username: post.author, points: RECEIVED_INTERACTION_POINTS * multiplier },
        { username, points: LIKE_POINTS * multiplier },
      );
    }
    for (const comment of post.comments) {
      updates.push(
        { username: post.author, points: RECEIVED_INTERACTION_POINTS * multiplier },
        { username: comment.author, points: COMMENT_POINTS * multiplier },
      );
    }
    return updates;
  };

  app.get('/api/feeds', async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    const query = request.query as { page?: unknown; limit?: unknown };
    const page = Number.parseInt(String(query.page ?? '1'), 10);
    const limit = Number.parseInt(String(query.limit ?? '10'), 10);
    const result = feedStore.listPage(page, limit);
    return reply.send({
      items: result.items.map((post) => decorateFeedPost(post, authUser?.username ?? null)),
      total: result.total,
      page: result.page,
      pages: result.pages,
    });
  });

  app.post('/api/feeds', { preHandler: feedActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    const body = request.body as { text?: unknown; confirmed?: unknown };
    const text = String(body?.text ?? '').trim();
    const warning = text.length <= POST_TEXT_MAX && publicationWarning(text, body?.confirmed);
    if (warning) return reply.code(409).send(warning);
    try {
      const post = await feedStore.create(authUser.username, text);
      await contentSecurity
        .reviewPost(post)
        .catch((err) => app.log.error({ err }, 'content review audit write failed'));
      await userStore.applyPointsUpdates([{ username: authUser.username, points: POST_POINTS }]);
      io.emit('home_feeds');
      return reply.send({ post: decorateFeedPost(post, authUser.username) });
    } catch (error) {
      if (error instanceof FeedCooldownException) {
        return reply.code(429).send({ error: '发布太频繁，请 30 秒后再试', retryAfter: error.retryAfter });
      }
      return reply.code(400).send({ error: error instanceof Error ? error.message : '发布失败。' });
    }
  });

  app.post('/api/feeds/edit', { preHandler: feedActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    const body = request.body as { id?: unknown; text?: unknown; confirmed?: unknown };
    const post = feedStore.getById(String(body?.id ?? ''));
    if (!post) {
      return reply.code(404).send({ error: '动态不存在。' });
    }
    if (post.author !== authUser.username && !userStore.isAdminUser(authUser.username)) {
      return reply.code(403).send({ error: '没有权限编辑该动态。' });
    }
    const text = String(body?.text ?? '').trim();
    const warning = text.length <= POST_TEXT_MAX && publicationWarning(text, body?.confirmed);
    if (warning) return reply.code(409).send(warning);
    try {
      const updated = await feedStore.update(post.id, text);
      if (updated)
        await contentSecurity
          .reviewPost(updated, authUser.username)
          .catch((err) => app.log.error({ err }, 'content review audit write failed'));
      io.emit('home_feeds');
      return reply.send({ post: decorateFeedPost(updated as FeedPost, authUser.username) });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '编辑失败。' });
    }
  });

  app.post('/api/feeds/delete', { preHandler: feedActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    const body = request.body as { id?: unknown };
    const post = feedStore.getById(String(body?.id ?? ''));
    if (!post) {
      return reply.code(404).send({ error: '动态不存在。' });
    }
    if (post.author !== authUser.username && !userStore.isAdminUser(authUser.username)) {
      return reply.code(403).send({ error: '没有权限删除该动态。' });
    }
    await feedStore.remove(post.id);
    await userStore.applyPointsUpdates(getPostPointsUpdates(post, -1));
    io.emit('home_feeds');
    return reply.send({ ok: true });
  });

  app.post('/api/feeds/like', { preHandler: feedActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    const body = request.body as { id?: unknown };
    const post = feedStore.getById(String(body?.id ?? ''));
    const result = await feedStore.toggleLike(String(body?.id ?? ''), authUser.username);
    if (!result || !post) {
      return reply.code(404).send({ error: '动态不存在。' });
    }
    const sameAuthor = post.author.trim().toLowerCase() === authUser.username.trim().toLowerCase();
    if (!sameAuthor) {
      const points = result.liked ? 1 : -1;
      await userStore.applyPointsUpdates([
        { username: post.author, points: RECEIVED_INTERACTION_POINTS * points },
        { username: authUser.username, points: LIKE_POINTS * points },
      ]);
    }
    io.emit('home_feeds');
    return reply.send(result);
  });

  app.post('/api/feeds/comment', { preHandler: feedActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    const body = request.body as { id?: unknown; text?: unknown; confirmed?: unknown };
    const text = String(body?.text ?? '').trim();
    const warning = text.length <= COMMENT_TEXT_MAX && publicationWarning(text, body?.confirmed);
    if (warning) return reply.code(409).send(warning);
    try {
      const post = feedStore.getById(String(body?.id ?? ''));
      const comment = await feedStore.addComment(String(body?.id ?? ''), authUser.username, text);
      if (!comment || !post) {
        return reply.code(404).send({ error: '动态不存在。' });
      }
      await contentSecurity
        .reviewComment(post.id, comment)
        .catch((err) => app.log.error({ err }, 'content review audit write failed'));
      await userStore.applyPointsUpdates([
        { username: post.author, points: RECEIVED_INTERACTION_POINTS },
        { username: authUser.username, points: COMMENT_POINTS },
      ]);
      io.emit('home_feeds');
      return reply.send({ comment: decorateFeedComment(comment, authUser.username) });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '评论失败。' });
    }
  });

  app.post(
    '/api/feeds/comment/delete',
    { preHandler: feedActionRateLimitPreHandler },
    async (request, reply) => {
      const authUser = (request as AuthRequest).authUser;
      if (!authUser) {
        return reply.code(401).send({ error: '未登录或登录已失效。' });
      }
      const body = request.body as { id?: unknown; commentId?: unknown };
      const post = feedStore.getById(String(body?.id ?? ''));
      if (!post) {
        return reply.code(404).send({ error: '动态不存在。' });
      }
      const comment = post.comments.find((item) => item.id === String(body?.commentId ?? ''));
      if (!comment) {
        return reply.code(404).send({ error: '评论不存在。' });
      }
      if (comment.author !== authUser.username && !userStore.isAdminUser(authUser.username)) {
        return reply.code(403).send({ error: '没有权限删除该评论。' });
      }
      await feedStore.removeComment(post.id, comment.id);
      await userStore.applyPointsUpdates([
        { username: post.author, points: -RECEIVED_INTERACTION_POINTS },
        { username: comment.author, points: -COMMENT_POINTS },
      ]);
      io.emit('home_feeds');
      return reply.send({ ok: true });
    },
  );

  // 公告与动态共用同一条服务端渲染管线（Markdown + LaTeX + sanitize-html 白名单过滤 XSS）。
  const decorateAnnouncement = (announcement: Announcement): DecoratedAnnouncement => ({
    ...announcement,
    html: renderRichText(announcement.text),
  });

  app.get('/api/announcement', async (_request, reply) => {
    return reply.send(decorateAnnouncement(announcementStore.get()));
  });

  app.get('/api/contributors', async (_request, reply) =>
    handleContributorsRequest(contributorsService, reply, (githubId) =>
      userStore.findUsernameByGithubId(githubId),
    ),
  );

  app.get('/api/stargazers', async (_request, reply) => {
    const items = stargazerService.listStargazers().map((item) => {
      const resolved = userStore.findUsernameByGithubLogin(item.login);
      const rokaUsername = typeof resolved === 'string' && USERNAME_REGEX.test(resolved) ? resolved : null;
      return {
        login: item.login,
        avatarUrl: item.avatarUrl,
        ...(rokaUsername ? { rokaUsername } : {}),
      };
    });
    return reply.send({ items, fetchedAt: stargazerService.getFetchedAt() });
  });

  // 版本信息（公开）：首页页脚右下角版本号链接到 GitHub 对应 commit。
  app.get('/api/version', async (_request, reply) => {
    return reply.send({ version: packageVersion, commit: gitCommit });
  });

  app.post('/api/announcement', { preHandler: feedActionRateLimitPreHandler }, async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    if (!userStore.isAdminUser(authUser.username)) {
      return reply.code(403).send({ error: '仅管理员可以发布公告。' });
    }
    const body = request.body as { text?: unknown };
    try {
      const announcement = await announcementStore.set(String(body?.text ?? ''), authUser.username);
      io.emit('home_announcement');
      return reply.send(decorateAnnouncement(announcement));
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : `公告内容不能超过 ${ANNOUNCEMENT_TEXT_MAX} 字。`,
      });
    }
  });

  app.get('/api/poll', async (request, reply) => {
    const user = (request as AuthRequest).authUser!;
    return reply.send({ poll: pollStore.get(user.username) });
  });

  const pollWriteOptions = {
    bodyLimit: 16 * 1024,
    preHandler: createIndependentRateLimitPreHandler({
      max: 20,
      timeWindow: '1 minute',
      keyGenerator: (request) =>
        (request as AuthRequest).authUser?.username.toLowerCase() ?? resolveRateLimitKey(request),
    }),
  };
  const savePoll = async (reply: FastifyReply, user: AuthUser, write: () => Promise<void>) => {
    try {
      await write();
    } catch (error) {
      if (error instanceof PollError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    io.emit('home_poll');
    return reply.send({ poll: pollStore.get(user.username) });
  };
  app.post('/api/poll/vote', pollWriteOptions, async (request, reply) => {
    const user = (request as AuthRequest).authUser!;
    const body = request.body as { optionId?: unknown } | null;
    if (
      !body ||
      Object.keys(body).length !== 1 ||
      typeof body.optionId !== 'string' ||
      !POLL_ID_PATTERN.test(body.optionId)
    ) {
      return reply.code(400).send({ error: '投票选项无效。' });
    }
    const optionId = body.optionId;
    return savePoll(reply, user, () => pollStore.vote(user.username, optionId));
  });
  app.post('/api/admin/poll', pollWriteOptions, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as {
      question?: unknown;
      options?: unknown;
      startsAt?: unknown;
      endsAt?: unknown;
    } | null;
    if (
      !body ||
      Object.keys(body).length !== 4 ||
      typeof body.question !== 'string' ||
      typeof body.startsAt !== 'number' ||
      typeof body.endsAt !== 'number' ||
      !Array.isArray(body.options) ||
      body.options.length < 2 ||
      body.options.length > 10
    ) {
      return reply.code(400).send({ error: '请填写题目、2–10 个选项和有效时间。' });
    }
    const options: { id?: string; text: string }[] = [];
    for (const option of body.options as ({ id?: unknown; text?: unknown } | null)[]) {
      if (
        !option ||
        typeof option.text !== 'string' ||
        Object.keys(option).length !== (option.id === undefined ? 1 : 2) ||
        (option.id !== undefined && (typeof option.id !== 'string' || !POLL_ID_PATTERN.test(option.id)))
      ) {
        return reply.code(400).send({ error: '投票选项无效。' });
      }
      options.push({ id: typeof option.id === 'string' ? option.id : undefined, text: option.text });
    }
    const input = { question: body.question, startsAt: body.startsAt, endsAt: body.endsAt, options };
    return savePoll(reply, admin, () => pollStore.edit(input, admin.username));
  });
  app.post('/api/admin/poll/reset', pollWriteOptions, async (request, reply) => {
    const admin = requireAdmin(request, reply);
    if (!admin) return;
    const body = request.body as { confirmed?: unknown } | null;
    if (!body || Object.keys(body).length !== 1 || body.confirmed !== true) {
      return reply.code(400).send({ error: '请确认重置票数。' });
    }
    return savePoll(reply, admin, () => pollStore.reset(admin.username));
  });

  app.get('/api/leaderboard', async (_request, reply) => {
    const items = userStore.listTopRated(10).map((entry) => ({
      ...entry,
      ...usernameAppearance(entry.username, entry.rating, entry.ratingGames),
    }));
    return reply.send({ items });
  });

  // @提及候选：按前缀搜索用户名（大小写不敏感，最多 10 条），附带用户名颜色。
  // q 为空时返回前若干用户；供动态/评论输入框的提及补全使用。
  app.get('/api/users/search', async (request, reply) => {
    const query = request.query as { q?: unknown; limit?: unknown };
    const limit = Number.parseInt(String(query.limit ?? '8'), 10);
    const names = userStore.searchUsernames(String(query.q ?? ''), limit);
    const items = names.map((username) => {
      const { rating, ratingGames } = userStore.getDisplayRating(username);
      return { username, ...usernameAppearance(username, rating, ratingGames) };
    });
    return reply.send({ items });
  });

  // 按用户名批量查询公开外观，供前端统一用户名组件为接口原本不带外观的位置补齐。
  // starred 与用户外观同源读取持久化字段，不暴露 GitHub 私密绑定字段。
  app.get('/api/user-colors', async (request, reply) => {
    const query = request.query as { users?: unknown };
    const names = String(query.users ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .slice(0, 100);
    const colors: Record<
      string,
      { colorClass: string; title: string; admin: boolean; banned: boolean; starred: boolean }
    > = {};
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(colors, name)) continue;
      const { rating, ratingGames } = userStore.getDisplayRating(name);
      colors[name] = usernameAppearance(name, rating, ratingGames);
    }
    return reply.send({ colors });
  });

  app.get('/api/online', async (_request, reply) => {
    const items = presenceService.listByActivity(ONLINE_LIST_LIMIT).map((entry) => {
      const { rating, ratingGames } = userStore.getDisplayRating(entry.username);
      return { ...entry, ...usernameAppearance(entry.username, rating, ratingGames) };
    });
    return reply.send({ count: presenceService.countOnline(), items });
  });

  app.get('/api/ambassadors', async (_request, reply) => {
    return reply.send({
      conversion: userStore.getReferralConversion(),
      items: userStore.listAmbassadorWall(),
    });
  });

  app.get('/api/profile/:username', async (request, reply) => {
    const { username } = request.params as { username: string };
    const profile = userStore.getPublicProfile(username);
    if (!profile) {
      return reply.code(404).send({ error: '用户不存在。' });
    }
    return reply.send({
      ...profile,
      ...usernameAppearance(profile.username, profile.rating, profile.ratingGames),
      registeredDays: Math.floor((Date.now() - profile.createdAt) / 86400000),
    });
  });

  app.get('/api/profile/:username/feeds', async (request, reply) => {
    const { username } = request.params as { username: string };
    const profile = userStore.getPublicProfile(username);
    if (!profile) {
      return reply.code(404).send({ error: '用户不存在。' });
    }
    const authUser = (request as AuthRequest).authUser;
    const query = request.query as { page?: unknown; limit?: unknown };
    const page = Number.parseInt(String(query.page ?? '1'), 10);
    const limit = Number.parseInt(String(query.limit ?? '10'), 10);
    const result = feedStore.listByAuthor(profile.username, page, limit);
    return reply.send({
      items: result.items.map((post) => decorateFeedPost(post, authUser?.username ?? null)),
      total: result.total,
      page: result.page,
      pages: result.pages,
    });
  });

  app.get(
    '/api/profile/:username/replays',
    { preHandler: replayListRateLimitPreHandler },
    async (request, reply) => {
      const { username } = request.params as { username: string };
      const profile = userStore.getPublicProfile(username);
      if (!profile) {
        return reply.code(404).send({ error: '用户不存在。' });
      }

      const query = request.query as { offset?: unknown; limit?: unknown };
      const offsetRaw = Number.parseInt(String(query.offset ?? '0'), 10);
      const limitRaw = Number.parseInt(String(query.limit ?? '10'), 10);
      const offset = Number.isNaN(offsetRaw) || offsetRaw < 0 ? 0 : offsetRaw;
      const limit = Number.isNaN(limitRaw) || limitRaw <= 0 ? 10 : Math.min(limitRaw, 50);

      const allItems = await replayStore.listReplaysByPlayer(profile.username);
      const items = allItems.slice(offset, offset + limit);
      const next_offset = offset + items.length;
      const has_more = next_offset < allItems.length;

      return reply.send({ items, next_offset, has_more });
    },
  );

  // 静态资源版本号注入（防浏览器缓存旧版 JS/CSS）：HTML 与少量拼静态 URL 的
  // JS/CSS 中以 {{V}} 占位，启动时统一替换为 package.json version（每次发布必
  // bump）并缓存。缓存头语义保持与原 @fastify/static sendFile 一致
  // （Cache-Control: public, max-age=0 + ETag，If-None-Match 命中回 304）。
  // 兜底：某路径若绕过模板由 @fastify/static 直发，残留的 {{V}} 只出现在
  // URL query 里，服务端忽略未知 query，不影响资源加载。
  const assetTemplateCache = new Map<string, { body: string; etag: string }>();
  const renderAssetTemplate = (filename: string): { body: string; etag: string } => {
    let cached = assetTemplateCache.get(filename);
    if (!cached) {
      let body = readFileSync(path.join(process.cwd(), 'static', filename), 'utf8').replaceAll(
        '{{V}}',
        packageVersion,
      );
      if (filename.endsWith('.html')) body = staticAssets.html(body);
      else if (filename === 'sw.js') body = staticAssets.worker(body);
      cached = { body, etag: `"${createHash('sha1').update(body).digest('hex')}"` };
      assetTemplateCache.set(filename, cached);
    }
    return cached;
  };
  const serveAssetTemplate = (
    request: FastifyRequest,
    reply: FastifyReply,
    filename: string,
    contentType: string,
  ): FastifyReply => {
    const { body, etag } = renderAssetTemplate(filename);
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).header('ETag', etag).send();
    }
    return reply
      .header('Cache-Control', 'public, max-age=0')
      .header('ETag', etag)
      .type(contentType)
      .send(body);
  };
  // 引用链入口统一走模板替换：main.css 的 @import 链与 JS 内拼接的静态 URL
  // （sw.js 注册 /sw.js、sw.js 预缓存 /updating.html、main.js 加载 /gong.mp3）。
  app.get('/main.css', async (request, reply) => serveAssetTemplate(request, reply, 'main.css', 'text/css'));
  app.get('/main.js', async (request, reply) =>
    serveAssetTemplate(request, reply, 'main.js', 'application/javascript'),
  );
  app.get('/sw.js', async (request, reply) => {
    if ((request.query as { source?: string }).source === '1')
      return reply
        .header('Cache-Control', 'public, max-age=0')
        .type('application/javascript')
        .send(readFileSync(path.join(process.cwd(), 'static/sw.js'), 'utf8'));
    return serveAssetTemplate(request, reply, 'sw.js', 'application/javascript');
  });
  app.get('/sw-register.js', async (request, reply) =>
    serveAssetTemplate(request, reply, 'sw-register.js', 'application/javascript'),
  );

  // 游戏页 HTML 启动时读一次缓存；会话戳（真人验证凭据）按请求注入 meta。
  // 戳不再经任何 JSON 接口下发——socket 直连的第三方 bot 无法自取戳伪造
  // client_verify，浏览器渲染页面时无感。no-store 防止共享缓存串号。
  const gameHtmlTemplate = renderAssetTemplate('game.html').body;
  const serveGameHtml = (
    request: FastifyRequest,
    reply: FastifyReply,
    unratedReason?: UnratedReason,
  ): FastifyReply => {
    const authUser = (request as AuthRequest).authUser;
    const stamp = authUser?.sid ? authService.sessionStamp(authUser.sid) : '';
    const html = gameHtmlTemplate
      .replace(
        '<meta name="roka-session-stamp" content="" />',
        `<meta name="roka-session-stamp" content="${stamp}" />`,
      )
      .replace(
        '<meta name="roka-replay-unrated" content="" />',
        `<meta name="roka-replay-unrated" content="${unratedReason ?? ''}" />`,
      );
    return reply.header('Cache-Control', 'no-store').type('text/html').send(html);
  };

  // Direct .html links use the same pinned assets and session handling as friendly routes.
  for (const file of readdirSync(path.join(process.cwd(), 'static')).filter((name) =>
    name.endsWith('.html'),
  )) {
    app.get('/' + file, async (request, reply) => {
      if (file === 'game.html') return serveGameHtml(request, reply);
      if (file === 'admin.html') return serveAdmin(request, reply);
      return serveAssetTemplate(request, reply, file, 'text/html');
    });
  }

  app.get('/games/:game_id', async (request, reply) => {
    const params = request.params as { game_id: string };
    const gameId = params.game_id;
    if (gameId.length === 0 || gameId.length > 15) {
      return reply.redirect(`/games/${lobbyService.randomRoomId()}`);
    }
    return serveGameHtml(request, reply);
  });

  app.get('/', async (request, reply) => serveAssetTemplate(request, reply, 'index.html', 'text/html'));

  app.get('/u/:username', async (request, reply) => {
    const { username } = request.params as { username: string };
    if (!USERNAME_REGEX.test(username)) {
      return reply.redirect('/');
    }
    return serveAssetTemplate(request, reply, 'profile.html', 'text/html');
  });

  app.get('/develop', async (request, reply) =>
    serveAssetTemplate(request, reply, 'develop.html', 'text/html'),
  );
  app.get('/develop/bot', async (request, reply) =>
    serveAssetTemplate(request, reply, 'develop-bot.html', 'text/html'),
  );

  app.get('/about', async (request, reply) => serveAssetTemplate(request, reply, 'about.html', 'text/html'));
  app.get('/community', async (request, reply) =>
    serveAssetTemplate(request, reply, 'community.html', 'text/html'),
  );
  app.get('/ambassadors', async (request, reply) =>
    serveAssetTemplate(request, reply, 'ambassadors.html', 'text/html'),
  );
  app.get('/tutorial', async (request, reply) =>
    serveAssetTemplate(request, reply, 'tutorial-text.html', 'text/html'),
  );
  app.get('/tutorial/interactive', async (request, reply) =>
    serveAssetTemplate(request, reply, 'tutorial.html', 'text/html'),
  );

  app.get('/replays', async (request, reply) =>
    serveAssetTemplate(request, reply, 'replays.html', 'text/html'),
  );

  app.get('/replays/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isReplayIdValid(id)) {
      return reply.type('text/plain').send('');
    }
    return serveGameHtml(request, reply, await replayStore.getUnratedReason(id));
  });

  app.get('/api/getreplay/:id', async (request, reply) =>
    handleReplayDownload(request, reply, async () => {
      const { id } = request.params as { id: string };
      if (!isReplayIdValid(id)) {
        return reply.code(404).send({ error: '回放不存在。' });
      }
      try {
        const raw = await replayStore.readRawReplay(id);
        return reply
          .header('X-Replay-Size', raw.length)
          .header('ETag', '"' + id + '"')
          .type('application/octet-stream')
          .send(raw);
      } catch (error) {
        return replayReadError(error, reply);
      }
    }),
  );
  app.get('/api/downloadreplay/:id', async (request, reply) =>
    handleReplayDownload(request, reply, async () => {
      const { id } = request.params as { id: string };
      if (!isReplayIdValid(id)) return reply.code(404).send({ error: '回放不存在。' });
      try {
        const raw = await replayStore.readRawReplay(id);
        return reply
          .header('Content-Disposition', `attachment; filename="roka-replay-${id}.rpl"`)
          .header('X-Replay-Size', raw.length)
          .type('application/octet-stream')
          .send(raw);
      } catch (error) {
        return replayReadError(error, reply);
      }
    }),
  );
  app.post('/api/replay-upload', async (request, reply) => {
    const authUser = (request as AuthRequest).authUser;
    if (!authUser) {
      return reply.code(401).send({ error: '未登录或登录已失效。' });
    }
    try {
      const content = request.body;
      if (!Buffer.isBuffer(content) || content.length === 0) {
        throw new Error('empty body');
      }
      await decodeRpl(content);
      return reply.header('X-Replay-Size', content.length).type('application/octet-stream').send(content);
    } catch {
      return reply.code(422).send({ error: '回放文件不兼容或已损坏。' });
    }
  });

  app.get('/api/replays', { preHandler: replayListRateLimitPreHandler }, async (request, reply) => {
    const query = request.query as {
      offset?: unknown;
      limit?: unknown;
      username?: unknown;
      from?: unknown;
      to?: unknown;
    };
    const offsetRaw = Number.parseInt(String(query.offset ?? '0'), 10);
    const limitRaw = Number.parseInt(String(query.limit ?? '50'), 10);
    const offset = Number.isNaN(offsetRaw) || offsetRaw < 0 ? 0 : offsetRaw;
    const limit = Number.isNaN(limitRaw) || limitRaw <= 0 ? 50 : Math.min(limitRaw, 50);

    let allItems = await replayStore.listReplays();
    if (query.username !== undefined) {
      const username = typeof query.username === 'string' ? userStore.resolveUsername(query.username) : null;
      allItems = username
        ? allItems.filter((item) => Array.isArray(item.rank) && item.rank.includes(username))
        : [];
    }
    const parseTime = (value: unknown): number | undefined =>
      typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
        ? Number(value)
        : undefined;
    const from = parseTime(query.from);
    const to = parseTime(query.to);
    if (from !== undefined) allItems = allItems.filter((item) => item.time >= from);
    if (to !== undefined) allItems = allItems.filter((item) => item.time <= to);
    const items = allItems.slice(offset, offset + limit);
    const next_offset = offset + items.length;
    const has_more = next_offset < allItems.length;

    return reply.send({
      items,
      total: allItems.length,
      next_offset,
      has_more,
      stats: buildReplayStats(allItems),
    });
  });

  app.get('/api/rooms', async (_request, reply) => {
    return reply.send(lobbyService.listLobbyRooms());
  });

  app.get('/api/map-examples', async (request, reply) => {
    const query = request.query as { map_mode?: unknown; map_region?: unknown; players?: unknown };
    const mapModeRaw = String(query.map_mode ?? 'random');
    if (mapModeRaw === ['twin', 'continents'].join('_')) {
      return reply.code(400).send({ error: '该地图模式已移除。' });
    }
    const mapMode = isMapExampleMode(mapModeRaw) ? mapModeRaw : 'random';
    if (mapMode === 'huaxia' && !isHuaxiaSeasonActive(new Date())) {
      return reply.code(403).send({ error: '华夏系列地图仅在每年 10 月 1 日至 10 月 7 日开放。' });
    }
    const players = parseMapExamplePlayerCount(query.players);
    if (query.map_region !== undefined && !isMapRegion(query.map_region)) {
      return reply.code(400).send({ error: '无效的 map_region。' });
    }
    const mapRegion = normalizeMapRegion(query.map_region);
    const example = await buildMapExample(mapMode, players, mapRegion);
    return reply.send({
      players,
      example,
    });
  });

  app.get('/favicon.ico', async (_request, reply) => reply.code(204).send());

  app.setNotFoundHandler(async (_request, reply) => reply.code(404).type('text/plain').send('Not Found'));

  const io = new SocketIOServer(app.server, {
    transports: ['websocket', 'polling'],
  });
  socketServer = io;
  authService.attachSocketServer(io);
  lobbyService.startLobbyHeartbeatSweep(io);

  // home_online 失效通知做简单节流合并：上线/下线转换频繁时最多每 2 秒广播一次。
  let homeOnlineTimer: NodeJS.Timeout | null = null;
  notifyHomeOnline = (): void => {
    if (homeOnlineTimer) {
      return;
    }
    homeOnlineTimer = setTimeout(() => {
      homeOnlineTimer = null;
      io.emit('home_online');
    }, HOME_ONLINE_NOTIFY_DELAY_MS);
  };

  // 在线状态无事件也会过期：周期扫描掉出在线窗口的用户，补广播下线并兜底落盘。
  const presenceSweepTimer = setInterval(() => {
    if (presenceService.sweep().length > 0) {
      notifyHomeOnline();
    }
  }, PRESENCE_SWEEP_INTERVAL_MS);
  presenceSweepTimer.unref();
  const sessionCleanupTimer = setInterval(() => {
    void authService
      .cleanupExpiredSessions()
      .catch((err) => app.log.error({ err }, 'session cleanup failed'));
  }, 60_000);
  sessionCleanupTimer.unref();

  app.addHook('onClose', async () => {
    clearInterval(presenceSweepTimer);
    clearInterval(sessionCleanupTimer);
    clearInterval(replayDownloadStateCleanupTimer);
    lobbyService.stopLobbyHeartbeatSweep();
    if (homeOnlineTimer) {
      clearTimeout(homeOnlineTimer);
    }
    io.close();
  });

  io.use((socket, next) => {
    const fromHandshake =
      typeof socket.handshake.auth?.token === 'string' ? String(socket.handshake.auth.token) : null;

    // Bot 令牌：命中 ROKA_BOT_TOKENS 时直接以对应用户名放行（合成用户）。
    if (fromHandshake) {
      const botUsername = botTokens.get(fromHandshake);
      if (botUsername) {
        socket.data.username = botUsername;
        socket.data.isBot = true;
        next();
        return;
      }

      // 服务端托管策略 Bot：命中管理器生成的内存临时令牌时以指定用户放行，
      // 额外标记 isServerBot（进房不当房主，见 lobby-service.joinLobby）并记录
      // 当前的组队、迷雾与多线许可（后台编辑会同步更新已连接 socket）。
      const serverBot = serverBotManager.resolveToken(fromHandshake);
      if (serverBot) {
        socket.data.username = serverBot.username;
        socket.data.isBot = true;
        socket.data.isServerBot = true;
        socket.data.serverBotAllowTeam = serverBot.allowTeam;
        socket.data.serverBotAllowFog = serverBot.allowFog;
        socket.data.serverBotAllowMultiLine = serverBot.allowMultiLine;
        socket.data.serverBotPermissions = serverBot;
        next();
        return;
      }
    }

    const fromCookie = authService.getTokenFromCookie(socket.handshake.headers.cookie);
    const authUser = authService.verifyAuthToken(fromHandshake ?? fromCookie);

    if (!authUser) {
      if (socket.handshake.query?.home === '1') {
        if (fromCookie || fromHandshake) {
          next(new Error('未登录或登录已失效。'));
          return;
        }
        socket.data.homeGuest = true;
        next();
        return;
      }
      next(new Error('未登录或登录已失效。'));
      return;
    }
    const banStatus = userStore.getBanStatus(authUser.username);
    if (banStatus.banned) {
      next(new Error(formatBanMessage(banStatus)));
      return;
    }

    socket.data.username = authUser.username;
    socket.data.sessionSid = authUser.sid;
    next();
  });

  io.on('connection', async (socket) => {
    const username = String(socket.data.username ?? '');
    const isHomeGuest = socket.data.homeGuest === true;
    if (!username && !isHomeGuest) {
      socket.disconnect(true);
      return;
    }
    if (isHomeGuest) {
      return;
    }

    const isBot = socket.data.isBot === true;
    if (!isBot) socket.on('disconnect', () => authService.untrackSocket(username, socket.id));
    // 统一 presence：连接建立与任何入站 socket 事件（对局操作、聊天等）都算用户活动；
    // room_heartbeat 是纯机械保活包，在此排除——房内成员的心跳由 room_heartbeat
    // 处理器单独计入，房外 socket 的心跳不刷新在线状态。
    // bot 连接不计入在线（ROKA_BOT_TOKENS 合成用户 / 服务端托管 bot）。
    if (!isBot) {
      try {
        await authService.activateSession(username, String(socket.data.sessionSid ?? ''), socket.id);
      } catch {
        socket.emit('force_logout', { reason: 'session-ended' });
        socket.disconnect(true);
        return;
      }
      if (!socket.connected) {
        authService.untrackSocket(username, socket.id);
        return;
      }
      recordPresence(username);
      socket.use((packet, next) => {
        if (!userStore.isSessionValid(username, String(socket.data.sessionSid ?? ''))) {
          socket.emit('force_logout', { reason: 'new-login' });
          socket.disconnect(true);
          return;
        }
        const banStatus = userStore.getBanStatus(username);
        if (banStatus.banned) {
          socket.disconnect(true);
          next(new Error(formatBanMessage(banStatus)));
          return;
        }
        if (packet[0] !== 'room_heartbeat') {
          recordPresence(username);
        }
        next();
      });
    }

    // 首页只接收全局失效通知：不参与「同一用户单连接」互斥，
    // 否则打开首页会踢掉该用户在游戏页/其他标签页的连接（反之亦然）。
    if (socket.handshake.query?.home === '1' && !isBot) {
      authService.trackSocket(username, socket.id);
      socket.on('disconnect', () => authService.untrackSocket(username, socket.id));
      return;
    }

    // bot 连接（ROKA_BOT_TOKENS 合成用户 / 服务端托管 bot）不参与单连接互斥：
    // 托管 bot 复用真实用户名，走互斥会把该用户的浏览器连接顶下线。
    if (!isBot) {
      authService.disconnectOtherUserSockets(username, socket.id);
      authService.trackSocket(username, socket.id);
    }
    socket.join(`sid_${socket.id}`);
    socket.emit('set_id', lobbyService.md5(socket.id));
    const rejectIfBanned = (): boolean => {
      if (isBot) return false;
      const banStatus = userStore.getBanStatus(username);
      if (!banStatus.banned) return false;
      socket.emit('error_message', { error: formatBanMessage(banStatus) });
      socket.disconnect(true);
      return true;
    };

    // ROKA_BOT_TOKENS 鉴权的 bot 无浏览器标签页，豁免房间心跳踢出。
    if (socket.data.isBot) {
      lobbyService.heartbeatExempt.add(socket.id);
    }

    // 连接级会话校验（真人客户端标记，幂等）：上报的派生值命中即把本连接记入
    // humanVerified。room_heartbeat 与 client_verify 共用同一校验入口——
    // client_verify 在进房之前完成验证（消除「进房瞬间开局」首帧误标与
    // set_id 晚到的时序竞态），room_heartbeat 保留为常规周期路径。
    const markHumanVerified = (data?: { sig?: unknown }): void => {
      if (lobbyService.humanVerified.has(socket.id)) return;
      const sessionSid = socket.data.sessionSid;
      if (
        typeof sessionSid === 'string' &&
        typeof data?.sig === 'string' &&
        authService.verifyClientSig(sessionSid, lobbyService.md5(socket.id), data.sig)
      ) {
        lobbyService.humanVerified.add(socket.id);
        const lobbyId = lobbyService.lobbyOfSid.get(socket.id);
        if (lobbyId) {
          lobbyService.reorderLobbyForVerification(lobbyId, socket.id);
        }
        // WebCrypto 摘要是异步的：client_verify 可能晚于进房到达，此时首帧
        // room_update 已按未验证渲染（[AI] 误标的存量显示）。验证一旦落地
        // 立即向所在房间重发 room_update，不等下一次房间状态变化。
        if (lobbyId) {
          lobbyService.emitRoomUpdate(io, lobbyId);
        }
      }
    };

    // 房间页心跳：证明标签页仍然开启；准备阶段超时未上报会被移出房间。
    // 仅当 socket 确为某房间成员时心跳才计入 presence——房外的机械心跳是噪声
    // （挂着的游戏页标签页不得借此维持「在线」），其 presence 随 5 分钟窗口自然过期。
    socket.on('room_heartbeat', (data?: { sig?: unknown }) => {
      lobbyService.recordLobbyHeartbeat(socket.id);
      if (!isBot && lobbyService.hasLobbyMember(socket.id)) {
        recordPresence(username);
      }
      // 连接级会话校验：随常规心跳上报的派生值命中即视为真人客户端连接。
      markHumanVerified(data);
    });

    // 进房前的提前真人验证（独立于心跳周期，幂等可重复），校验逻辑与心跳路径一致。
    socket.on('client_verify', (data?: { sig?: unknown }) => {
      markHumanVerified(data);
    });

    socket.on('attack', (data: { x: unknown; y: unknown; dx: unknown; dy: unknown; mode: unknown }) => {
      const gid = lobbyService.gameUid.get(socket.id);
      if (!gid) {
        return;
      }
      if (!data || Object.hasOwn(data, 'half') || Object.hasOwn(data, 'line')) return;
      if (data.mode !== 0 && data.mode !== 1 && data.mode !== 2) return;
      const mode: MoveMode = data.mode;
      lobbyService.gameInstances
        .get(gid)
        ?.addMove(
          socket.id,
          Number.parseInt(String(data.x), 10),
          Number.parseInt(String(data.y), 10),
          Number.parseInt(String(data.dx), 10),
          Number.parseInt(String(data.dy), 10),
          mode,
        );
    });

    socket.on('build', (data: { x: unknown; y: unknown; op: unknown }) => {
      if (!data || Object.hasOwn(data, 'line')) return;
      const gid = lobbyService.gameUid.get(socket.id);
      if (!gid) {
        return;
      }
      const op = data.op === 'c' ? 'c' : data.op === 'b' ? 'b' : null;
      if (!op) {
        return;
      }
      lobbyService.gameInstances
        .get(gid)
        ?.addBuild(socket.id, Number.parseInt(String(data.x), 10), Number.parseInt(String(data.y), 10), op);
    });

    socket.on('clear_queue', (data?: unknown) => {
      if (data && typeof data === 'object' && Object.hasOwn(data, 'line')) return;
      const gid = lobbyService.gameUid.get(socket.id);
      if (!gid) {
        return;
      }
      const game = lobbyService.gameInstances.get(gid);
      if (!game) {
        return;
      }
      // Q 统一为清空操作队列，不分模式（issue #120）。
      game.clearQueue(socket.id);
    });

    socket.on('pop_queue', (data?: unknown) => {
      if (data && typeof data === 'object' && Object.hasOwn(data, 'line')) return;
      const gid = lobbyService.gameUid.get(socket.id);
      if (!gid) {
        return;
      }
      const game = lobbyService.gameInstances.get(gid);
      if (!game) {
        return;
      }
      game.retractLast(socket.id);
    });

    // 观战视角切换（迷雾对局）：观战者请求按某队伍的迷雾视野观战，team<=0 恢复全图。
    // 存活参赛者的请求由 game.setSpectatorView 内部拒绝，不影响对局内迷雾计算。
    socket.on('spectate_view', (data: { team?: unknown }) => {
      const gid = lobbyService.lobbyOfSid.get(socket.id);
      if (!gid) {
        return;
      }
      const game = lobbyService.gameInstances.get(lobbyService.getLobbyVal(gid));
      if (!game) {
        return;
      }
      const team = Number.parseInt(String(data?.team ?? 0), 10);
      game.setSpectatorView(socket.id, Number.isNaN(team) ? 0 : team);
    });

    socket.on('join_game_room', (data: { room?: string }) => {
      if (rejectIfBanned()) return;
      const room = String(data.room ?? '').trim();
      if (room.length === 0 || room.length > 15) {
        return;
      }
      const roomVal = lobbyService.getLobbyVal(room);

      // 对局进行中的同名参赛玩家视为断线重连：换绑到新 socket 并恢复对局。
      // 传入 isBot 做身份匹配：同名的人类连接不得接管 bot 的席位（反之亦然）。
      if (lobbyService.tryRejoin(io, socket.id, username, room, isBot, socket.data.isServerBot === true)) {
        chatModeration.begin(socket.id, username, room, false);
        socket.join(`game_${roomVal}`);
        lobbyService.emitRoomUpdate(io, room);
        lobbyService.emitHomeRooms(io);
        return;
      }

      if (!lobbyService.lobbyOfSid.has(socket.id)) {
        const hadAllowTeam = lobbyService.lobbyConfig.get(room)?.allow_team === true;
        const previousFogMode = lobbyService.lobbyConfig.get(room)?.fog_mode;
        const hadMultiLine = lobbyService.lobbyConfig.get(room)?.multi_line === true;
        const joinResult = lobbyService.joinLobby(socket.id, username, room, {
          serverBot: socket.data.isServerBot === true,
          serverBotAllowTeam: socket.data.serverBotAllowTeam === true,
          serverBotAllowFog: socket.data.serverBotAllowFog === true,
          serverBotAllowMultiLine: socket.data.serverBotAllowMultiLine === true,
          serverBotAllowSimple: socket.data.serverBotPermissions?.allowSimple === true,
          serverBotSimpleDeltaRating: socket.data.serverBotPermissions?.simpleDeltaRating,
          bot: socket.data.isBot === true,
        });
        // 非官方 AI 当日在官方 Bot 房间的累计停留已达上限：拒绝进房——
        // 不加入房间组、不发 room_update 与加入广播，仅向房间提示原因。
        if (joinResult.blocked) {
          lobbyService.sendLobbySystemMessage(io, roomVal, joinResult.blocked);
          lobbyService.emitHomeRooms(io);
          return;
        }
        chatModeration.begin(socket.id, username, room);
        socket.join(`game_${roomVal}`);
        lobbyService.emitRoomUpdate(io, room);
        // 观战加入与参战加入文案区分（issue #122）：对局进行中进房或落在
        // 观战席（team 0）的成员按「观战席」广播，避免被折叠成「进出了房间」。
        const joinVerb = `加入了${lobbyService.lobbySeatName(room, socket.id)}。`;
        lobbyService.sendLobbySystemMessage(io, roomVal, `${username} ${joinVerb}`, {
          name: username,
          verb: joinVerb,
        });
        // 不允许组队的托管策略 Bot 进房会强制关闭组队（见 lobby-service.joinLobby），补充提示。
        if (
          socket.data.isServerBot === true &&
          socket.data.serverBotAllowTeam !== true &&
          hadAllowTeam &&
          lobbyService.lobbyConfig.get(room)?.allow_team === false
        ) {
          lobbyService.sendLobbySystemMessage(io, roomVal, '官方策略 Bot 进入房间，组队模式已关闭。');
        }
        if (
          socket.data.isBot === true &&
          socket.data.serverBotAllowFog !== true &&
          previousFogMode !== 'visible' &&
          lobbyService.lobbyConfig.get(room)?.fog_mode === 'visible'
        ) {
          lobbyService.sendLobbySystemMessage(io, roomVal, 'Bot 进入房间，迷雾模式已设为全部可视。');
        }
        // 不允许多线的 Bot 进房会强制关闭多线争锋（见 lobby-service.joinLobby），补充提示。
        if (
          socket.data.isBot === true &&
          socket.data.serverBotAllowMultiLine !== true &&
          hadMultiLine &&
          lobbyService.lobbyConfig.get(room)?.multi_line === false
        ) {
          lobbyService.sendLobbySystemMessage(io, roomVal, 'Bot 进入房间，多线争锋已关闭。');
        }
        lobbyService.emitHomeRooms(io);
        if (lobbyService.isLobbyGameRunning(room)) {
          lobbyService.gameInstances.get(roomVal)?.addSpectator(socket.id);
        }
      }
    });

    socket.on('change_team', (data?: { team: unknown }) => {
      if (rejectIfBanned()) return;
      const gid = lobbyService.lobbyOfSid.get(socket.id);
      if (!gid) {
        return;
      }
      if (lobbyService.isLobbyGameRunning(gid)) {
        // 对局进行中仅放行非存活参赛者（观战者/已战败玩家）的换队：
        // 他们的队伍归属只决定下一局的「观战/参与」模式，不影响当前对局；
        // 存活参赛者仍需等对局结束，防止中途换队干扰进行中的对局。
        const runningGame = lobbyService.gameInstances.get(lobbyService.getLobbyVal(gid));
        if (!runningGame || runningGame.isActiveParticipant(socket.id)) {
          return;
        }
      }

      const conf = lobbyService.lobbyConfig.get(gid);
      if (!conf) {
        return;
      }

      let team = Number.parseInt(String(data?.team), 10);
      if (Number.isNaN(team) || team < 0 || team > MAX_TEAMS) {
        return;
      }
      if (!conf.allow_team && team !== 0) {
        team = 1;
      }

      const players = lobbyService.lobbyPlayers.get(gid);
      const player = players?.find((item) => item.sid === socket.id);
      if (!player || player.team === team) {
        return;
      }

      if (player.team === 0 && team !== 0 && lobbyService.getPlayingCount(players) >= MAX_TEAMS) {
        return;
      }

      // 服务端不做 bot/人类分池修正：换队请求按原样生效，由成员自行决定队伍。

      lobbyService.recordLobbyActivity(socket.id);
      player.team = team;
      if (team === 0) {
        player.ready = false;
      }
      const nickname = player.uid;

      const teamName = team === 0 ? '观战席' : conf.allow_team ? `队伍 ${team}` : '参赛者';
      lobbyService.sendLobbySystemMessage(
        io,
        lobbyService.getLobbyVal(gid),
        `${nickname} 加入了${teamName}。`,
        { name: nickname, verb: `加入了${teamName}。` },
      );
      lobbyService.checkReady(io, gid);
      lobbyService.emitHomeRooms(io);
    });

    socket.on('change_ready', (data?: { ready: unknown }) => {
      if (rejectIfBanned()) return;
      const ready = data?.ready;
      if (typeof ready !== 'boolean' && ready !== 0 && ready !== 1) return;
      const gid = lobbyService.lobbyOfSid.get(socket.id);
      if (!gid) {
        return;
      }
      if (lobbyService.isLobbyGameRunning(gid) || lobbyService.isUpdateQueued()) return;

      const players = lobbyService.lobbyPlayers.get(gid);
      const player = players?.find((item) => item.sid === socket.id);
      const nextReady = ready === true || ready === 1;
      if (!player || player.team === 0 || player.ready === nextReady) return;
      if (nextReady && lobbyService.getPlayingCount(players) < 2) return;

      lobbyService.recordLobbyActivity(socket.id);
      player.ready = nextReady;
      lobbyService.checkReady(io, gid);
      lobbyService.emitHomeRooms(io);
    });

    socket.on('change_game_conf', (data: Record<string, unknown>) => {
      try {
        const gid = lobbyService.lobbyOfSid.get(socket.id);
        if (!gid) {
          return;
        }
        if (lobbyService.isLobbyGameRunning(gid)) {
          lobbyService.emitRoomUpdate(io, gid);
          return;
        }

        const oldConf = lobbyService.lobbyConfig.get(gid);
        if (!oldConf) {
          return;
        }

        const players = lobbyService.lobbyPlayers.get(gid);
        if (!players) {
          return;
        }

        const requester = players.find((player) => player.sid === socket.id);
        if (!requester) {
          return;
        }
        const isHost = requester === players[0];
        const requested = data && typeof data === 'object' ? data : {};
        if (!isHost) {
          lobbyService.emitRoomUpdate(io, gid);
          return;
        }

        const roomVal = lobbyService.getLobbyVal(gid);
        const payload = requested;
        const nextConf: LobbyConfig = { ...oldConf };
        const changed: EditableLobbyKey[] = [];
        const hasOwn = (key: string): boolean => Object.prototype.hasOwnProperty.call(payload, key);

        if (hasOwn('map_size')) {
          const mapSize = payload.map_size;
          if (mapSize !== 'normal' && mapSize !== 'large') {
            lobbyService.emitRoomUpdate(io, gid);
            return;
          }
          if (mapSize === 'large' && !userStore.isAdminUser(requester.uid)) {
            lobbyService.sendLobbySystemMessage(io, roomVal, '仅管理员可以开启大地图。');
            lobbyService.emitRoomUpdate(io, gid);
            return;
          }
          if (mapSize !== oldConf.map_size) {
            nextConf.map_size = mapSize;
            changed.push('map_size');
          }
        }

        if (hasOwn('ai_difficulty')) {
          const difficulty = payload.ai_difficulty;
          if (!isAiDifficulty(difficulty)) {
            lobbyService.emitRoomUpdate(io, gid);
            return;
          }
          const error = lobbyService.validateAiDifficultyChange(players, requester, difficulty);
          if (error) {
            lobbyService.sendLobbySystemMessage(io, roomVal, error);
            lobbyService.emitRoomUpdate(io, gid);
            return;
          }
          if (difficulty !== oldConf.ai_difficulty) {
            nextConf.ai_difficulty = difficulty;
            changed.push('ai_difficulty');
          }
        }

        if (hasOwn('speed')) {
          const speed = lobbyService.parseFloatRange(payload.speed, 0.5, 4);
          if (speed !== oldConf.speed) {
            nextConf.speed = speed;
            changed.push('speed');
          }
        }

        if (hasOwn('allow_team')) {
          const allowTeamRaw = payload.allow_team;
          const allowTeam = Boolean(
            allowTeamRaw === true || allowTeamRaw === 1 || allowTeamRaw === '1' || allowTeamRaw === 'true',
          );
          if (allowTeam !== oldConf.allow_team) {
            if (
              allowTeam &&
              players.some((player) => player.serverBot === true && player.serverBotAllowTeam !== true)
            ) {
              // 房间内存在不允许组队的服务端托管策略 Bot 时禁止开启组队：拒绝
              // 改动并回发房间状态复位前端开关（允许组队的托管 bot 房间不受限）。
              lobbyService.sendLobbySystemMessage(io, roomVal, '房间内有官方策略 Bot，不允许开启组队模式。');
              lobbyService.emitRoomUpdate(io, gid);
            } else {
              nextConf.allow_team = allowTeam;
              changed.push('allow_team');
              // 开启组队后不再重排队伍：成员自行换队（bot 自主避让人类）。
            }
          }
        }

        if (hasOwn('fog_mode')) {
          const mode = payload.fog_mode;
          if (!isFogMode(mode)) {
            lobbyService.emitRoomUpdate(io, gid);
          } else if (mode !== oldConf.fog_mode) {
            if (mode !== 'visible' && players.some(botForbidsFog)) {
              lobbyService.sendLobbySystemMessage(io, roomVal, '房间内有 Bot 不支持迷雾，只能选择全部可视。');
              lobbyService.emitRoomUpdate(io, gid);
            } else {
              nextConf.fog_mode = mode;
              changed.push('fog_mode');
            }
          }
        }

        if (hasOwn('multi_line')) {
          const multiLineRaw = payload.multi_line;
          const multiLine = Boolean(
            multiLineRaw === true || multiLineRaw === 1 || multiLineRaw === '1' || multiLineRaw === 'true',
          );
          if (multiLine !== (oldConf.multi_line === true)) {
            if (
              multiLine &&
              players.some(
                (player) =>
                  player.bot === true &&
                  (player.serverBot !== true || player.serverBotAllowMultiLine !== true),
              )
            ) {
              // 房间内有不支持多线争锋的 Bot（第三方或未允许多线的官方托管）时禁止开启：
              // 拒绝改动并回发房间状态复位前端开关。
              lobbyService.sendLobbySystemMessage(io, roomVal, '房间内有 Bot 不支持多线争锋，无法开启。');
              lobbyService.emitRoomUpdate(io, gid);
            } else {
              nextConf.multi_line = multiLine;
              changed.push('multi_line');
            }
          }
        }

        if (hasOwn('map_mode')) {
          const mapModeRaw = String(payload.map_mode ?? oldConf.map_mode);
          if (mapModeRaw === ['twin', 'continents'].join('_')) {
            lobbyService.sendLobbySystemMessage(io, roomVal, '该地图模式已移除，无法选择。');
            lobbyService.emitRoomUpdate(io, gid);
            return;
          }
          let mapMode: LobbyConfig['map_mode'] = 'random';
          if (mapModeRaw === 'maze') {
            mapMode = 'maze';
          } else if (mapModeRaw === 'archipelago') {
            mapMode = 'archipelago';
          } else if (mapModeRaw === 'mediterranean') {
            mapMode = 'mediterranean';
          } else if (mapModeRaw === 'huaxia') {
            if (!isHuaxiaSeasonActive(new Date())) {
              lobbyService.sendLobbySystemMessage(
                io,
                roomVal,
                '华夏系列地图仅在每年 10 月 1 日至 10 月 7 日开放。',
              );
              lobbyService.emitRoomUpdate(io, gid);
              return;
            }
            mapMode = 'huaxia';
          } else if (mapModeRaw === 'mega_random') {
            mapMode = 'mega_random';
          }
          if (mapMode !== oldConf.map_mode) {
            nextConf.map_mode = mapMode;
            changed.push('map_mode');
          }
        }

        if (hasOwn('map_region')) {
          if (!isMapRegion(payload.map_region)) return;
          const mapRegion = normalizeMapRegion(payload.map_region);
          if (mapRegion !== oldConf.map_region) {
            nextConf.map_region = mapRegion;
            changed.push('map_region');
          }
        }

        if (hasOwn('map_token')) {
          const mapToken = lobbyService.normalizeMapToken(payload.map_token);
          if (mapToken !== oldConf.map_token) {
            nextConf.map_token = mapToken;
            nextConf.map_token_custom = mapToken.length > 0;
            changed.push('map_token');
          }
        }

        if (changed.length === 0) {
          return;
        }

        let playingCount = 0;
        for (const player of players) {
          if (player.team === 0) {
            continue;
          }
          if (playingCount >= MAX_TEAMS) {
            player.team = 0;
            player.ready = false;
            continue;
          }
          if (!nextConf.allow_team) {
            player.team = 1;
          }
          playingCount += 1;
        }

        lobbyService.recordLobbyActivity(socket.id);
        lobbyService.lobbyConfig.set(gid, nextConf);

        lobbyService.emitRoomUpdate(io, gid);

        for (const key of changed) {
          lobbyService.sendLobbySystemMessage(
            io,
            roomVal,
            `${requester.uid} 将${lobbyService.formatConfLabel(key)}改为 ${lobbyService.formatConfValue(key, nextConf[key])}。`,
          );
        }
        lobbyService.emitHomeRooms(io);
      } catch {
        return;
      }
    });

    socket.on(
      'send_message',
      (data: { text: string; team: boolean; confirmed?: unknown }, ack?: (result: object) => void) => {
        const respond = (result: object): void => {
          if (typeof ack === 'function') ack(result);
        };
        if (!data || typeof data.text !== 'string') return respond({ error: '聊天内容无效。' });
        const text = data.text.trim();
        const lobbyId = lobbyService.lobbyOfSid.get(socket.id);
        if (!text || text.length > CHAT_TEXT_MAX || !lobbyId) {
          return respond({ error: '聊天内容无效或未加入房间。' });
        }
        const gid = lobbyService.gameUid.get(socket.id);
        const team = Boolean(data.team);
        if (team && !gid) return respond({ error: '当前不在对局中，无法发送队伍消息。' });
        const warning = !team && publicationWarning(text, data.confirmed);
        if (warning) {
          if (typeof ack === 'function') respond(warning);
          else socket.emit('chat_warning', warning);
          return;
        }

        const roomVal = lobbyService.getLobbyVal(lobbyId);
        const auditChat = () => {
          if (team) return;
          if (socket.data.isServerBot !== true) {
            chatModeration.record(socket.id, text, gid);
            flushChatAudit();
          }
          void contentSecurity
            .reviewChat(username, lobbyId, gid, text)
            .catch((err) => app.log.error({ err }, 'chat review audit write failed'));
        };

        const blocked = chatModeration.check(username);
        if (blocked) {
          if (typeof ack !== 'function') socket.emit('error_message', { error: blocked });
          return respond({ error: blocked });
        }
        if (gid) {
          const accepted = lobbyService.gameInstances.get(gid)?.sendMessage(socket.id, { text, team });
          if (!accepted) return respond({ error: '当前不能发送对局消息。' });
          auditChat();
          return respond({ ok: true });
        }

        const players = lobbyService.lobbyPlayers.get(lobbyId);
        if (!players) {
          return respond({ error: '当前不能发送房间消息。' });
        }

        let color = 0;
        let uid = username;
        for (let i = 0; i < players.length; i += 1) {
          if (players[i].sid === socket.id) {
            color = i + 1;
            uid = players[i].uid;
            break;
          }
        }

        lobbyService.recordLobbyActivity(socket.id);
        lobbyService.sendSystemMessage(io, roomVal, 'room', uid, color, text);
        if (socket.data.isServerBot !== true) {
          lobbyService.relayGlobalChat(io, roomVal, lobbyId, uid, color, text);
        }
        auditChat();
        respond({ ok: true });
      },
    );

    socket.on('surrender', () => {
      const gid = lobbyService.gameUid.get(socket.id);
      if (!gid) {
        return;
      }
      lobbyService.gameInstances.get(gid)?.surrender(socket.id);
    });

    const doReturnRoom = (): void => {
      if (lobbyService.gameUid.has(socket.id)) {
        chatModeration.end(socket.id);
        const room = lobbyService.lobbyOfSid.get(socket.id);
        if (room) chatModeration.begin(socket.id, username, room, false);
        flushChatAudit();
      }
      const changed = lobbyService.returnToRoom(io, socket.id);
      if (changed || lobbyService.lobbyOfSid.has(socket.id)) {
        io.to(`sid_${socket.id}`).emit('left', {});
      }
    };

    socket.on('return_room', doReturnRoom);

    socket.on('disconnect', () => {
      chatModeration.end(socket.id);
      flushChatAudit();
      if (!isBot) {
        authService.untrackSocket(username, socket.id);
      }
      lobbyService.heartbeatExempt.delete(socket.id);
      socket.leave(`sid_${socket.id}`);
      lobbyService.checkLeave(
        io,
        socket.id,
        (room) => {
          socket.leave(room);
        },
        username,
        isBot,
      );
    });
  });

  if (!listen) {
    return;
  }

  const cliPortIndex = process.argv.indexOf('--port');
  const cliPort = cliPortIndex >= 0 ? Number(process.argv[cliPortIndex + 1]) : Number.NaN;
  const port = Number.isFinite(cliPort) && cliPort > 0 ? cliPort : Number(process.env.PORT) || 23333;
  listenPort = port;
  await app.listen({ host: '0.0.0.0', port });

  // 重启后自动恢复此前运行中的托管策略 bot；校验与手动启动一致
  // （用户存在且未封禁、房间号合法、策略文件可加载），失效记录只记警告跳过。
  serverBotManager.restore(
    (username) =>
      USERNAME_REGEX.test(username) &&
      Boolean(userStore.getPublicProfile(username)) &&
      !userStore.getBanStatus(username).banned,
  );
};

export { app, boot, lobbyService, cleanupReplayDownloadState };

if (require.main === module) {
  void boot();
}
