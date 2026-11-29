import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SESSION_TTL_MS } from '../auth-store';

const DIGEST = /^[a-f0-9]{64}$/;
const PAGE_SIZE = 20;
const EVIDENCE = {
  browser: { evidence: 'random-browser-token', confidence: 'high' },
  session: { evidence: 'random-browser-token', confidence: 'low' },
  signal: { evidence: 'coarse-signal', confidence: 'low' },
} as const;
type Kind = keyof typeof EVIDENCE;
type EvidenceSummary = { kind: Kind } & (typeof EVIDENCE)[Kind];

interface Seen {
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
}

interface AccountDevice extends Seen {
  account: string;
  sessions: [digest: string, seenAt: number][];
}

interface DeviceObservation extends Seen {
  digest: string;
  kind: Kind;
  accounts: AccountDevice[];
}

interface AccountSummary extends Seen {
  username: string;
  evidence: EvidenceSummary[];
}

interface AssociationEdge {
  accounts: [string, string];
  evidence: 'random-browser-token';
  confidence: 'high';
  firstSeenAt: number;
  lastSeenAt: number;
}

interface GroupSummary extends Seen {
  id: string;
  accountCount: number;
  deviceCount: number;
  confidence: 'high' | 'low';
  evidence: EvidenceSummary[];
}

interface Group {
  summary: GroupSummary;
  accounts: AccountSummary[];
  edges: AssociationEdge[];
}

export interface Observation {
  tokenDigest?: string;
  scope?: 'browser' | 'session';
  signalHash?: string;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && DIGEST.test(value);
}

export function parseAccountDeviceObservation(body: unknown): Observation | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).some((key) => !['tokenDigest', 'scope', 'signalHash'].includes(key))) return null;
  const { tokenDigest, scope, signalHash } = body as Record<string, unknown>;
  if (signalHash !== undefined && !isDigest(signalHash)) return null;
  if (isDigest(tokenDigest) && (scope === 'browser' || scope === 'session')) {
    return { tokenDigest, scope, signalHash: signalHash as string | undefined };
  }
  return tokenDigest === undefined && scope === undefined && isDigest(signalHash) ? { signalHash } : null;
}

function normalize(username: string): string {
  return username.trim().toLowerCase();
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSeen(value: Seen): boolean {
  return (
    !!value &&
    isTimestamp(value.firstSeenAt) &&
    isTimestamp(value.lastSeenAt) &&
    value.lastSeenAt >= value.firstSeenAt &&
    Number.isSafeInteger(value.count) &&
    value.count > 0
  );
}

function readDevices(value: unknown): Map<string, DeviceObservation> {
  const devices = (value as { devices?: DeviceObservation[] })?.devices;
  if (!Array.isArray(devices)) throw new Error('Invalid account device store');
  const result = new Map<string, DeviceObservation>();
  for (const device of devices) {
    if (
      !isSeen(device) ||
      !isDigest(device.digest) ||
      result.has(device.digest) ||
      typeof device.kind !== 'string' ||
      !Object.hasOwn(EVIDENCE, device.kind) ||
      !Array.isArray(device.accounts) ||
      !device.accounts.length
    ) {
      throw new Error('Invalid device observation');
    }
    const accounts = new Set<string>();
    const observations = device.accounts.map((entry): AccountDevice => {
      if (
        !isSeen(entry) ||
        typeof entry.account !== 'string' ||
        !/^[a-z0-9_-]+$/.test(entry.account) ||
        accounts.has(entry.account) ||
        !Array.isArray(entry.sessions) ||
        !entry.sessions.every(
          (session) =>
            Array.isArray(session) && session.length === 2 && isDigest(session[0]) && isTimestamp(session[1]),
        )
      ) {
        throw new Error('Invalid account-device observation');
      }
      accounts.add(entry.account);
      const { account, firstSeenAt, lastSeenAt, count, sessions } = entry;
      return { account, firstSeenAt, lastSeenAt, count, sessions };
    });
    const { digest, kind, firstSeenAt, lastSeenAt, count } = device;
    result.set(digest, { digest, kind, firstSeenAt, lastSeenAt, count, accounts: observations });
  }
  return result;
}

function mergeSeen(previous: Seen | undefined, next: Seen): Seen {
  return previous
    ? {
        firstSeenAt: Math.min(previous.firstSeenAt, next.firstSeenAt),
        lastSeenAt: Math.max(previous.lastSeenAt, next.lastSeenAt),
        count: previous.count + next.count,
      }
    : { firstSeenAt: next.firstSeenAt, lastSeenAt: next.lastSeenAt, count: next.count };
}

function evidence(kinds: Set<Kind>): EvidenceSummary[] {
  return (Object.keys(EVIDENCE) as Kind[])
    .filter((kind) => kinds.has(kind))
    .map((kind) => ({ kind, ...EVIDENCE[kind] }));
}

function pageOf<Item>(items: Item[], page: number) {
  const offset = (page - 1) * PAGE_SIZE;
  return { items: items.slice(offset, offset + PAGE_SIZE), page, pageSize: PAGE_SIZE, total: items.length };
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export class AccountDeviceStore {
  private readonly file: string;
  private devices = new Map<string, DeviceObservation>();
  private writes = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly secret: string,
    private readonly canonicalUsername: (account: string) => string | null,
  ) {
    this.file = path.join(dataDir, 'account-devices.json');
  }

  async ensureReady(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      this.devices = readDevices(JSON.parse(await readFile(this.file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      this.devices.clear();
    }
  }

  observe(username: string, sid: string, observation: Observation, now = Date.now()): Promise<void> {
    const account = normalize(username);
    const sessionDigest = this.digest('session-dedup', sid);
    const inputs: [Kind, string][] = [];
    if (observation.tokenDigest && observation.scope)
      inputs.push([observation.scope, observation.tokenDigest]);
    if (observation.signalHash) inputs.push(['signal', observation.signalHash]);
    const write = this.writes.then(async () => {
      if (!this.canonicalUsername(account)) return;
      const updates = new Map<string, DeviceObservation>();
      for (const [kind, input] of inputs) {
        const digest = this.digest(kind, input);
        const device = this.devices.get(digest);
        const previous = device?.accounts.find((entry) => entry.account === account);
        const sessions = previous?.sessions.filter(([, at]) => at > now - SESSION_TTL_MS) ?? [];
        if (sessions.some(([value]) => value === sessionDigest)) continue;
        sessions.push([sessionDigest, now]);
        const seen = { firstSeenAt: now, lastSeenAt: now, count: 1 };
        const accounts = device?.accounts.filter((entry) => entry.account !== account) ?? [];
        accounts.push({ account, sessions, ...mergeSeen(previous, seen) });
        updates.set(digest, { digest, kind, accounts, ...mergeSeen(device, seen) });
      }
      if (!updates.size) return;
      const next = new Map([...this.devices, ...updates]);
      const temp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ devices: [...next.values()] }), { mode: 0o600, flag: 'wx' });
        await rename(temp, this.file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      this.devices = next;
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  listGroups(page: number) {
    return pageOf(
      this.buildGroups().map((group) => group.summary),
      page,
    );
  }

  getGroup(id: string, page: number, edgePage: number) {
    const group = this.buildGroups().find((item) => item.summary.id === id);
    if (!group) return null;
    return {
      group: group.summary,
      accounts: pageOf(group.accounts, page),
      edges: pageOf(group.edges, edgePage),
    };
  }

  private digest(namespace: string, value: string): string {
    return createHmac('sha256', this.secret).update(`account-device:${namespace}:${value}`).digest('hex');
  }

  private buildGroups(): Group[] {
    const accounts = new Map<string, { username: string; seen: Seen; kinds: Set<Kind> }>();
    const parents = new Map<string, string>();
    const devices = [...this.devices.values()].map((device) => ({
      kind: device.kind,
      entries: device.accounts
        .filter((entry) => {
          const previous = accounts.get(entry.account);
          const username = previous?.username ?? this.canonicalUsername(entry.account);
          if (!username) return false;
          const kinds = previous?.kinds ?? new Set<Kind>();
          kinds.add(device.kind);
          accounts.set(entry.account, { username, seen: mergeSeen(previous?.seen, entry), kinds });
          parents.set(entry.account, entry.account);
          return true;
        })
        .sort((left, right) => compareKeys(left.account, right.account)),
    }));
    const root = (key: string): string => {
      let current = key;
      while (current !== parents.get(current)) {
        const parent = parents.get(current);
        parents.set(current, parents.get(parent));
        current = parent;
      }
      return current;
    };
    for (const { kind, entries } of devices) {
      if (kind !== 'browser' || entries.length < 2) continue;
      for (const entry of entries.slice(1)) {
        const left = root(entries[0].account);
        const right = root(entry.account);
        if (left !== right) {
          if (left < right) parents.set(right, left);
          else parents.set(left, right);
        }
      }
    }

    const groups = new Map<string, Group>();
    const groupKinds = new Map<string, Set<Kind>>();
    for (const key of [...accounts.keys()].sort(compareKeys)) {
      const id = root(key);
      const { username, seen, kinds } = accounts.get(key);
      const group = groups.get(id) ?? {
        summary: { id, accountCount: 0, deviceCount: 0, confidence: 'low', evidence: [], ...seen, count: 0 },
        accounts: [],
        edges: [],
      };
      group.accounts.push({ username, evidence: evidence(kinds), ...seen });
      Object.assign(group.summary, mergeSeen(group.summary, seen), { accountCount: group.accounts.length });
      groups.set(id, group);
      const combined = groupKinds.get(id) ?? new Set<Kind>();
      for (const kind of kinds) combined.add(kind);
      groupKinds.set(id, combined);
    }

    for (const { kind, entries } of devices) {
      if (kind === 'signal' || !entries.length) continue;
      for (const id of new Set(entries.map((entry) => root(entry.account)))) {
        groups.get(id).summary.deviceCount += 1;
      }
      if (kind !== 'browser' || entries.length < 2) continue;
      const [anchor, ...peers] = entries;
      const group = groups.get(root(anchor.account));
      for (const peer of peers) {
        group.edges.push({
          accounts: [accounts.get(anchor.account).username, accounts.get(peer.account).username],
          ...EVIDENCE.browser,
          firstSeenAt: Math.max(anchor.firstSeenAt, peer.firstSeenAt),
          lastSeenAt: Math.max(anchor.lastSeenAt, peer.lastSeenAt),
        });
      }
    }

    for (const { summary, edges } of groups.values()) {
      summary.evidence = evidence(groupKinds.get(summary.id));
      if (edges.length) summary.confidence = 'high';
      edges.sort(
        (left, right) =>
          compareKeys(normalize(left.accounts[0]), normalize(right.accounts[0])) ||
          compareKeys(normalize(left.accounts[1]), normalize(right.accounts[1])) ||
          left.firstSeenAt - right.firstSeenAt ||
          left.lastSeenAt - right.lastSeenAt,
      );
    }
    return [...groups.values()].sort(
      (left, right) =>
        right.summary.accountCount - left.summary.accountCount ||
        compareKeys(left.summary.id, right.summary.id),
    );
  }
}
