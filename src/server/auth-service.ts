import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { Server as SocketIOServer } from 'socket.io';
import { UserStore } from '../auth-store';

interface AuthPayload extends jwt.JwtPayload {
  sub: string;
  sid: string;
}

interface AuthUser {
  username: string;
  /** 会话 ID（JWT sid 声明）；仅内存使用，用于派生连接级会话戳。 */
  sid?: string;
}

interface AuthRequest extends FastifyRequest {
  authUser?: AuthUser;
}

class AuthService {
  private readonly jwtCookie = 'auth_token';

  private readonly referralCookie = 'roka_referral';

  private readonly jwtTtlSeconds = 7 * 24 * 3600;

  private readonly referralTtlSeconds = 30 * 24 * 3600;

  private readonly jwtSecret = process.env.JWT_SECRET ?? randomBytes(32).toString('hex');

  private readonly userSocketIds = new Map<string, Set<string>>();

  private ioRef: SocketIOServer | null = null;

  private readonly sessionActivations = new Map<string, Promise<void>>();

  constructor(private readonly userStore: UserStore) {}

  isPublicPath(pathname: string, method = 'GET'): boolean {
    const normalizedPathname =
      pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    const normalizedMethod = method.toUpperCase();

    if (normalizedPathname === '/postreceive') {
      return true;
    }
    if (
      normalizedPathname === '/login' ||
      normalizedPathname === '/login.html' ||
      normalizedPathname === '/updating.html'
    ) {
      return normalizedMethod === 'GET';
    }
    if (normalizedPathname === '/sw-fallback.json') {
      return normalizedMethod === 'GET' || normalizedMethod === 'HEAD';
    }
    if (
      normalizedPathname === '/api/auth/login' ||
      normalizedPathname === '/api/auth/register' ||
      normalizedPathname === '/api/auth/logout' ||
      normalizedPathname === '/api/auth/captcha' ||
      (normalizedPathname === '/api/referrals/click' && normalizedMethod === 'POST')
    ) {
      return true;
    }
    if (normalizedPathname === '/socket.io' || normalizedPathname.startsWith('/socket.io/')) {
      return true;
    }
    // Public, read-only introduction resources; never broaden API/write access.
    if (
      /^\/intro\/(?:player\.js|assets\/(?:manifest\.json|[A-Za-z0-9_-]+\.[a-f0-9]{16}\.(?:json|gltf|bin|hdr|jpg|png|webp|woff2|mp3)))$/.test(
        normalizedPathname,
      )
    ) {
      return normalizedMethod === 'GET' || normalizedMethod === 'HEAD';
    }
    if (/\.(css|js|png|jpg|jpeg|gif|svg|ico|otf|woff2|mp3)$/i.test(normalizedPathname)) {
      return normalizedMethod === 'GET';
    }
    if (normalizedMethod !== 'GET') {
      return false;
    }

    if (/^\/invite(\/[A-Za-z0-9_-]+)?$/.test(normalizedPathname)) {
      return true;
    }

    const publicPages = new Set([
      '/',
      '/develop',
      '/develop/bot',
      '/about',
      '/community',
      '/ambassadors',
      '/replays',
      '/tutorial',
      '/tutorial/interactive',
    ]);
    if (publicPages.has(normalizedPathname) || normalizedPathname === '/replays/local') {
      return true;
    }
    if (/^\/u\/[A-Za-z0-9_-]+$/.test(normalizedPathname) || /^\/replays\/[^/]+$/.test(normalizedPathname)) {
      return true;
    }

    const publicApiPaths = new Set([
      '/api/rooms',
      '/api/replays',
      '/api/announcement',
      '/api/leaderboard',
      '/api/online',
      '/api/user-colors',
      '/api/users/search',
      '/api/feeds',
      '/api/map-examples',
      '/api/contributors',
      '/api/stargazers',
      '/api/ambassadors',
      '/api/version',
    ]);
    if (publicApiPaths.has(normalizedPathname)) {
      return true;
    }
    if (
      /^\/api\/profile\/[A-Za-z0-9_-]+(?:\/feeds|\/replays)?$/.test(normalizedPathname) ||
      /^\/api\/(?:getreplay|downloadreplay)\/[^/]+$/.test(normalizedPathname)
    ) {
      return true;
    }
    return false;
  }

  getTokenFromCookie(cookieHeader?: string): string | null {
    if (!cookieHeader) {
      return null;
    }
    const cookies = this.parseCookies(cookieHeader);
    return cookies[this.jwtCookie] ?? null;
  }

  getReferralFromCookie(cookieHeader?: string): string | null {
    if (!cookieHeader) return null;
    return this.parseCookies(cookieHeader)[this.referralCookie] ?? null;
  }

  setReferralCookie(reply: FastifyReply, username: string): void {
    const parts = [
      `${this.referralCookie}=${encodeURIComponent(username)}`,
      'Path=/',
      `Max-Age=${this.referralTtlSeconds}`,
      'HttpOnly',
      'SameSite=Lax',
    ];
    if (process.env.NODE_ENV === 'production') parts.push('Secure');
    this.appendCookie(reply, parts.join('; '));
  }

  clearReferralCookie(reply: FastifyReply): void {
    const parts = [`${this.referralCookie}=`, 'Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'];
    if (process.env.NODE_ENV === 'production') parts.push('Secure');
    this.appendCookie(reply, parts.join('; '));
  }

  signAuthToken(username: string, sessionId: string): string {
    return jwt.sign({ sub: username, sid: sessionId }, this.jwtSecret, { expiresIn: this.jwtTtlSeconds });
  }

  verifyAuthToken(token: string | null): AuthUser | null {
    if (!token) {
      return null;
    }

    try {
      const payload = jwt.verify(token, this.jwtSecret) as AuthPayload;
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
        return null;
      }

      if (!this.userStore.isSessionValid(payload.sub, payload.sid)) {
        return null;
      }

      return { username: payload.sub, sid: payload.sid };
    } catch {
      return null;
    }
  }

  /** 会话戳：由会话密钥派生的连接级凭据，随常规页面数据下发给已登录会话。 */
  sessionStamp(sessionId: string): string {
    return createHmac('sha256', this.jwtSecret).update(`web:${sessionId}`).digest('hex');
  }

  /** 校验连接随常规事件上报的会话派生值（绑定会话戳与连接 id）。 */
  verifyClientSig(sessionId: string, clientId: string, sig: string): boolean {
    if (!sessionId || !clientId || !sig) {
      return false;
    }
    const expected = createHash('sha256')
      .update(`${this.sessionStamp(sessionId)}:${clientId}`)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(sig));
    return a.length === b.length && timingSafeEqual(a, b);
  }

  setAuthCookie(reply: FastifyReply, token: string): void {
    const parts = [
      `${this.jwtCookie}=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${this.jwtTtlSeconds}`,
      'HttpOnly',
      'SameSite=Lax',
    ];
    if (process.env.NODE_ENV === 'production') {
      parts.push('Secure');
    }
    this.appendCookie(reply, parts.join('; '));
  }

  clearAuthCookie(reply: FastifyReply): void {
    const parts = [`${this.jwtCookie}=`, 'Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'];
    if (process.env.NODE_ENV === 'production') {
      parts.push('Secure');
    }
    this.appendCookie(reply, parts.join('; '));
  }

  attachSocketServer(io: SocketIOServer): void {
    this.ioRef = io;
  }

  trackSocket(username: string, socketId: string): void {
    if (!this.userSocketIds.has(username)) {
      this.userSocketIds.set(username, new Set());
    }
    this.userSocketIds.get(username)?.add(socketId);
  }

  untrackSocket(username: string, socketId: string): void {
    const set = this.userSocketIds.get(username);
    if (!set) {
      return;
    }
    set.delete(socketId);
    if (set.size === 0) {
      this.userSocketIds.delete(username);
    }
  }

  /** Serialize cross-sid activation so an already revoked handshake cannot evict the winner. */
  async activateSession(username: string, sid: string, socketId?: string): Promise<void> {
    const previous = this.sessionActivations.get(username) ?? Promise.resolve();
    const activation = previous
      .catch(() => undefined)
      .then(async () => {
        if (!this.userStore.isSessionValid(username, sid)) throw new Error('登录已失效。');
        const oldSids = new Set<string>();
        for (const id of this.userSocketIds.get(username) ?? []) {
          const socket = this.ioRef?.sockets.sockets.get(id);
          const oldSid = socket?.data.sessionSid;
          if (socket?.connected && typeof oldSid === 'string' && oldSid !== sid) oldSids.add(oldSid);
        }
        for (const oldSid of oldSids) {
          await this.userStore.clearSession(username, oldSid, sid);
          this.disconnectSessionSockets(username, oldSid, 'new-login');
        }
        if (!this.userStore.isSessionValid(username, sid)) throw new Error('登录已失效。');
        if (socketId && this.ioRef?.sockets.sockets.get(socketId)?.connected) {
          this.trackSocket(username, socketId);
        }
      });
    this.sessionActivations.set(username, activation);
    try {
      await activation;
    } finally {
      if (this.sessionActivations.get(username) === activation) this.sessionActivations.delete(username);
    }
  }

  disconnectSessionSockets(username: string, sid: string, reason = 'session-ended'): void {
    for (const id of [...(this.userSocketIds.get(username) ?? [])]) {
      const socket = this.ioRef?.sockets.sockets.get(id);
      if (socket?.data.sessionSid !== sid) continue;
      socket.emit('force_logout', { reason });
      socket.disconnect(true);
      this.untrackSocket(username, id);
    }
  }

  async cleanupExpiredSessions(): Promise<void> {
    await this.userStore.cleanupExpiredSessions();
    for (const [username, ids] of this.userSocketIds) {
      for (const id of [...ids]) {
        const socket = this.ioRef?.sockets.sockets.get(id);
        if (!socket) {
          this.untrackSocket(username, id);
          continue;
        }
        if (!this.userStore.isSessionValid(username, String(socket.data.sessionSid ?? ''))) {
          this.disconnectSessionSockets(username, String(socket.data.sessionSid ?? ''), 'expired');
        }
      }
    }
  }

  disconnectUserSockets(username: string, reason = 'session-ended'): void {
    if (!this.ioRef) {
      return;
    }
    const ids = this.userSocketIds.get(username);
    if (!ids) {
      return;
    }

    for (const id of ids) {
      const socket = this.ioRef.sockets.sockets.get(id);
      socket?.emit('force_logout', { reason });
      socket?.disconnect(true);
    }
    this.userSocketIds.delete(username);
  }

  disconnectOtherUserSockets(username: string, keepSocketId: string): void {
    if (!this.ioRef) {
      return;
    }
    const ids = this.userSocketIds.get(username);
    if (!ids) {
      return;
    }

    for (const id of ids) {
      if (id === keepSocketId || this.ioRef.sockets.sockets.get(id)?.handshake.query?.home === '1') {
        continue;
      }
      this.ioRef.sockets.sockets.get(id)?.disconnect(true);
    }
  }

  private appendCookie(reply: FastifyReply, cookie: string): void {
    const current = reply.getHeader('Set-Cookie');
    const cookies = Array.isArray(current) ? current.map(String) : current ? [String(current)] : [];
    reply.header('Set-Cookie', [...cookies, cookie]);
  }

  private parseCookies(cookieHeader = ''): Record<string, string> {
    const cookies: Record<string, string> = {};
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) {
        continue;
      }
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      cookies[key] = decodeURIComponent(value);
    }
    return cookies;
  }
}

export { AuthService };
export type { AuthRequest, AuthUser };
