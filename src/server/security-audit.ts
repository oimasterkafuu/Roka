import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CHAT_RETENTION_MS } from './chat-moderation';

export const SECURITY_AUDIT_MAX_ENTRIES = 2000;
export const SECURITY_AUDIT_MAX_BYTES = 2 * 1024 * 1024;
export const REGISTRATION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const REGISTRATION_MAX_SUCCESSFUL_PER_WINDOW = 30;
export const REGISTRATION_DENIAL_MS = 24 * 60 * 60 * 1000;
export const IP_HISTORY_MAX = 20;
export const IP_ACTIVITY_WRITE_THROTTLE_MS = 5 * 60 * 1000;

export interface UsernameScanResult {
  scanned: number;
  hits: number;
  autoBanned: number;
  skipped: number;
  completedAt: number;
}

export interface ContentCursor {
  time: number;
  keys: string[];
}
export interface ContentScanResult {
  scanned: number;
  posts: number;
  comments: number;
  hits: number;
  completedAt: number;
  cursor: ContentCursor;
}
export interface ContentEvidence {
  kind: 'post' | 'comment';
  postId: string;
  commentId?: string;
  versionTime: number;
  author?: string;
  terms: string[];
  text: string;
}
export type SecurityEventType =
  | 'content_manual_review'
  | 'chat_manual_review'
  | 'content_scan_completed'
  | 'username_rejected'
  | 'username_auto_banned'
  | 'username_manual_review'
  | 'possible_ban_evasion'
  | 'registration_rate_limited'
  | 'username_scan_completed';

export interface SecurityAuditEntry {
  id: string;
  at: number;
  type: SecurityEventType;
  action: string;
  reason: string;
  username?: string;
  ip?: string;
  relatedUsernames?: string[];
  result?: UsernameScanResult;
  content?: ContentEvidence;
  contentResult?: ContentScanResult;
  chat?: { room: string; gameId?: string; text: string };
  reviewedAt?: number;
  reviewedBy?: string;
  resolution?: 'ignored' | 'banned';
}

interface SecurityAuditFile {
  entries: SecurityAuditEntry[];
}

export interface SecurityAuditQuery {
  type?: string;
  username?: string;
  ip?: string;
  resolution?: 'pending' | 'ignored' | 'banned';
  before?: string;
}

export class SecurityAuditStore {
  private entries: SecurityAuditEntry[] = [];
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly now = Date.now,
  ) {
    this.file = path.join(dataDir, 'security-audit.json');
  }

  async ensureReady(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as SecurityAuditFile;
      if (!Array.isArray(parsed.entries)) throw new Error('Invalid security audit');
      this.entries = parsed.entries.filter(
        (entry) =>
          entry &&
          typeof entry.id === 'string' &&
          typeof entry.at === 'number' &&
          Number.isFinite(entry.at) &&
          typeof entry.type === 'string' &&
          typeof entry.action === 'string' &&
          typeof entry.reason === 'string',
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await this.flush();
  }

  async record(entry: Omit<SecurityAuditEntry, 'id' | 'at'> & { at?: number }): Promise<SecurityAuditEntry> {
    const stored: SecurityAuditEntry = {
      ...entry,
      id: randomUUID(),
      at: entry.at ?? this.now(),
      relatedUsernames: entry.relatedUsernames ? [...entry.relatedUsernames] : undefined,
      result: entry.result ? { ...entry.result } : undefined,
    };
    await this.update(async () => [...this.entries, stored]);
    return {
      ...stored,
      relatedUsernames: stored.relatedUsernames ? [...stored.relatedUsernames] : undefined,
    };
  }

  list(query: SecurityAuditQuery = {}, limit = 100): SecurityAuditEntry[] {
    const username = query.username?.trim().toLowerCase() ?? '';
    const ip = query.ip?.trim().toLowerCase() ?? '';
    const capped = Math.max(1, Math.min(100, Math.floor(limit) || 100));
    const entries = this.retained();
    const end = query.before ? entries.findIndex((entry) => entry.id === query.before) : entries.length;
    return entries
      .slice(0, Math.max(0, end))
      .filter(
        (entry) =>
          (!query.type || entry.type === query.type) &&
          (!username ||
            entry.username?.toLowerCase().includes(username) ||
            entry.relatedUsernames?.some((item) => item.toLowerCase().includes(username))) &&
          (!ip || entry.ip?.toLowerCase().includes(ip)) &&
          (!query.resolution ||
            (query.resolution === 'pending'
              ? isPendingReview(entry)
              : entry.resolution === query.resolution)),
      )
      .slice(-capped)
      .reverse()
      .map((entry) => ({
        ...entry,
        relatedUsernames: entry.relatedUsernames ? [...entry.relatedUsernames] : undefined,
        result: entry.result ? { ...entry.result } : undefined,
      }));
  }

  pendingReviews(): SecurityAuditEntry[] {
    return this.retained()
      .filter(isPendingReview)
      .reverse()
      .map((entry) => ({ ...entry }));
  }

  async resolveReview(
    id: string,
    admin: string,
    resolution: NonNullable<SecurityAuditEntry['resolution']>,
    beforeResolve?: (entry: SecurityAuditEntry) => Promise<boolean>,
  ): Promise<boolean> {
    let resolved = false;
    await this.update(async () => {
      const entries = this.retained();
      const entry = entries.find((item) => item.id === id && isPendingReview(item));
      if (!entry || (beforeResolve && !(await beforeResolve({ ...entry })))) return;
      resolved = true;
      return entries.map((item) =>
        item === entry ? { ...entry, reviewedAt: this.now(), reviewedBy: admin, resolution } : item,
      );
    });
    return resolved;
  }

  count(type: SecurityEventType, since = 0): number {
    return this.entries.filter((entry) => entry.type === type && entry.at >= since).length;
  }

  latest(type: SecurityEventType, ip?: string): SecurityAuditEntry | null {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry.type === type && (!ip || entry.ip === ip)) return { ...entry };
    }
    return null;
  }

  latestScan(): UsernameScanResult | null {
    const entry = this.latest('username_scan_completed');
    return entry?.result ? { ...entry.result } : null;
  }

  private retained(entries = this.entries): SecurityAuditEntry[] {
    const cutoff = this.now() - CHAT_RETENTION_MS;
    return entries.filter((entry) => entry.type !== 'chat_manual_review' || entry.at > cutoff);
  }

  private async persist(entries: SecurityAuditEntry[]): Promise<void> {
    const next = this.retained(entries).slice(-SECURITY_AUDIT_MAX_ENTRIES);
    while (
      next.length > 0 &&
      Buffer.byteLength(JSON.stringify({ entries: next })) > SECURITY_AUDIT_MAX_BYTES
    ) {
      next.shift();
    }
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify({ entries: next }), { mode: 0o600 });
    await rename(tmp, this.file);
    this.entries = next;
  }

  flush(): Promise<void> {
    return this.update(async () => this.entries);
  }

  expireChat(): Promise<void> {
    return this.update(async () => {
      const entries = this.retained();
      if (entries.length !== this.entries.length) return entries;
    });
  }

  private update(change: () => Promise<SecurityAuditEntry[] | undefined>): Promise<void> {
    const task = this.queue.then(async () => {
      const next = await change();
      if (next) await this.persist(next);
    });
    this.queue = task.catch(() => undefined);
    return task;
  }
}

const isPendingReview = (entry: SecurityAuditEntry): boolean =>
  entry.action === 'flag_for_review' && !entry.resolution;
