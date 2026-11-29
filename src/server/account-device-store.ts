import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SESSION_TTL_MS } from '../auth-store';

const DIGEST = /^[a-f0-9]{64}$/;
const PAGE_SIZE = 20;
const STORE_VERSION = 2;
const EDGE_THRESHOLD = 60;
const SCORE_CAP = 100;
const EVIDENCE = {
  browser: { confidence: 'high', weight: 100 },
  render: { confidence: 'medium-high', weight: 75 },
  environment: { confidence: 'medium', weight: 45 },
  session: { confidence: 'low', weight: 15 },
} as const;
type Kind = keyof typeof EVIDENCE;
const KINDS = Object.keys(EVIDENCE) as Kind[];
type Confidence = (typeof EVIDENCE)[Kind]['confidence'];
type EvidenceSummary = { kind: Kind; confidence: Confidence; weight: number };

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

interface AssociationEdge extends Seen {
  accounts: [string, string];
  evidence: (EvidenceSummary & Seen)[];
  confidence: Confidence;
  score: number;
}

interface GroupSummary extends Seen {
  id: string;
  accountCount: number;
  deviceCount: number;
  confidence: Confidence;
  score: number;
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
  environmentHash?: string;
  renderHash?: string;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && DIGEST.test(value);
}

export function parseAccountDeviceObservation(body: unknown): Observation | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (
    Object.keys(body).some((key) => !['tokenDigest', 'scope', 'environmentHash', 'renderHash'].includes(key))
  ) {
    return null;
  }
  const { tokenDigest, scope, environmentHash, renderHash } = body as Record<string, unknown>;
  const result: Observation = {};
  if (tokenDigest !== undefined || scope !== undefined) {
    if (!isDigest(tokenDigest) || (scope !== 'browser' && scope !== 'session')) return null;
    Object.assign(result, { tokenDigest, scope });
  }
  if (environmentHash !== undefined) {
    if (!isDigest(environmentHash)) return null;
    result.environmentHash = environmentHash;
  }
  if (renderHash !== undefined) {
    if (!isDigest(renderHash)) return null;
    result.renderHash = renderHash;
  }
  return Object.keys(result).length ? result : null;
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
  return KINDS.filter((kind) => kinds.has(kind)).map((kind) => ({ kind, ...EVIDENCE[kind] }));
}

export function qualifiesForAssociation(score: number): boolean {
  return score >= EDGE_THRESHOLD;
}

function confidenceForScore(score: number): Confidence {
  if (score >= EVIDENCE.browser.weight) return 'high';
  if (score >= EVIDENCE.render.weight) return 'medium-high';
  return 'medium';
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
    private readonly accountState: (account: string) => { username: string; isolated: boolean } | null,
  ) {
    this.file = path.join(dataDir, 'account-devices.json');
  }

  async ensureReady(warn: (message: string) => void = console.warn): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    let content: string;
    try {
      content = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await this.replaceDevices(new Map());
      return;
    }
    let stored: { version?: unknown; devices?: unknown } | null = null;
    try {
      stored = JSON.parse(content);
      if (stored?.version === STORE_VERSION) {
        if (Object.keys(stored).some((key) => key !== 'version' && key !== 'devices')) {
          throw new Error('Invalid account device store');
        }
        this.devices = readDevices(stored);
        return;
      }
    } catch {
      stored = null;
    }
    if (typeof stored?.version === 'number' && stored.version > STORE_VERSION) {
      throw new Error('Unsupported account device store version');
    }
    const oldVersion =
      Array.isArray(stored?.devices) && (stored.version === undefined || stored.version === 1);
    await this.replaceDevices(new Map());
    warn(oldVersion ? 'Reset obsolete account device observations' : 'Reset malformed account device store');
  }

  observe(username: string, sid: string, observation: Observation, now = Date.now()): Promise<void> {
    const account = normalize(username);
    const sessionDigest = this.digest('session-dedup', sid);
    const inputs: [Kind, string][] = [];
    if (observation.tokenDigest && observation.scope)
      inputs.push([observation.scope, observation.tokenDigest]);
    if (observation.environmentHash) inputs.push(['environment', observation.environmentHash]);
    if (observation.renderHash) inputs.push(['render', observation.renderHash]);
    const write = this.writes.then(async () => {
      if (!this.accountState(account)) return;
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
      await this.replaceDevices(new Map([...this.devices, ...updates]));
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  private async replaceDevices(next: Map<string, DeviceObservation>): Promise<void> {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: STORE_VERSION, devices: [...next.values()] }), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      await rename(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    this.devices = next;
  }

  listAccountGroups(): string[][] {
    return this.buildGroups().map(({ accounts }) => accounts.map(({ username }) => username));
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
    const environments = new Map<string, Map<string, AccountDevice>>();
    const tokenAccounts: AccountDevice[][] = [];
    const pairs = new Map<string, { left: string; right: string; matches: Map<Kind, Seen> }>();
    const combineMatch = (matches: Map<Kind, Seen>, kind: Kind, left: Seen, right: Seen) => {
      matches.set(
        kind,
        mergeSeen(matches.get(kind), {
          firstSeenAt: Math.max(left.firstSeenAt, right.firstSeenAt),
          lastSeenAt: Math.max(left.lastSeenAt, right.lastSeenAt),
          count: Math.min(left.count, right.count),
        }),
      );
    };
    for (const { kind, digest, accounts: observed } of this.devices.values()) {
      const entries = observed.filter((entry) => {
        const previous = accounts.get(entry.account);
        const state = previous ?? this.accountState(entry.account);
        if (!state || ('isolated' in state && state.isolated)) return false;
        const kinds = previous?.kinds ?? new Set<Kind>();
        kinds.add(kind);
        accounts.set(entry.account, {
          username: state.username,
          seen: mergeSeen(previous?.seen, entry),
          kinds,
        });
        parents.set(entry.account, entry.account);
        return true;
      });
      if (kind === 'environment') {
        for (const entry of entries) {
          const indexed = environments.get(entry.account) ?? new Map<string, AccountDevice>();
          indexed.set(digest, entry);
          environments.set(entry.account, indexed);
        }
        continue;
      }
      if (kind === 'browser' || kind === 'session') tokenAccounts.push(entries);
      entries.sort((left, right) => compareKeys(left.account, right.account));
      for (const [index, left] of entries.entries()) {
        for (let peer = index + 1; peer < entries.length; peer += 1) {
          const right = entries[peer];
          const key = `${left.account}:${right.account}`;
          const pair = pairs.get(key) ?? { left: left.account, right: right.account, matches: new Map() };
          combineMatch(pair.matches, kind, left, right);
          pairs.set(key, pair);
        }
      }
    }
    const root = (key: string): string => {
      let current = key;
      while (current !== parents.get(current)) {
        const parent = parents.get(current);
        parents.set(current, parents.get(parent));
        current = parent;
      }
      return current;
    };
    const qualified: { anchor: string; edge: AssociationEdge }[] = [];
    const linked = new Set<string>();
    for (const { left, right, matches } of pairs.values()) {
      const leftEnvironment = environments.get(left);
      const rightEnvironment = environments.get(right);
      if (leftEnvironment && rightEnvironment) {
        for (const [digest, entry] of leftEnvironment) {
          const peer = rightEnvironment.get(digest);
          if (peer) combineMatch(matches, 'environment', entry, peer);
        }
      }
      const matched = evidence(new Set(matches.keys())).map((item) => ({
        ...item,
        ...matches.get(item.kind),
      }));
      const score = Math.min(
        SCORE_CAP,
        matched.reduce((sum, item) => sum + item.weight, 0),
      );
      if (!qualifiesForAssociation(score)) continue;
      const leftRoot = root(left);
      const rightRoot = root(right);
      if (leftRoot < rightRoot) parents.set(rightRoot, leftRoot);
      if (rightRoot < leftRoot) parents.set(leftRoot, rightRoot);
      linked.add(left);
      linked.add(right);
      qualified.push({
        anchor: left,
        edge: {
          accounts: [accounts.get(left).username, accounts.get(right).username],
          score,
          confidence: confidenceForScore(score),
          evidence: matched,
          ...matched.reduce<Seen>((seen, item) => mergeSeen(seen, item), undefined),
        },
      });
    }

    const groups = new Map<string, Group>();
    const groupKinds = new Map<string, Set<Kind>>();
    for (const key of [...linked].sort(compareKeys)) {
      const id = root(key);
      const { username, seen, kinds } = accounts.get(key);
      const group = groups.get(id) ?? {
        summary: {
          id,
          accountCount: 0,
          deviceCount: 0,
          confidence: 'high',
          score: SCORE_CAP,
          evidence: [],
          ...seen,
          count: 0,
        },
        accounts: [],
        edges: [],
      };
      group.accounts.push({ username, evidence: evidence(kinds), ...seen });
      Object.assign(group.summary, mergeSeen(group.summary, seen), { accountCount: group.accounts.length });
      groups.set(id, group);
    }

    for (const entries of tokenAccounts) {
      for (const id of new Set(
        entries.filter((entry) => linked.has(entry.account)).map((entry) => root(entry.account)),
      )) {
        groups.get(id).summary.deviceCount += 1;
      }
    }
    for (const { anchor, edge } of qualified) {
      const id = root(anchor);
      const group = groups.get(id);
      group.edges.push(edge);
      group.summary.score = Math.min(group.summary.score, edge.score);
      const kinds = groupKinds.get(id) ?? new Set<Kind>();
      for (const { kind } of edge.evidence) kinds.add(kind);
      groupKinds.set(id, kinds);
    }

    for (const { summary, edges } of groups.values()) {
      summary.evidence = evidence(groupKinds.get(summary.id));
      summary.confidence = confidenceForScore(summary.score);
      edges.sort(
        (left, right) =>
          compareKeys(normalize(left.accounts[0]), normalize(right.accounts[0])) ||
          compareKeys(normalize(left.accounts[1]), normalize(right.accounts[1])),
      );
    }
    return [...groups.values()]
      .filter(({ summary }) => summary.accountCount >= 2)
      .sort(
        (left, right) =>
          right.summary.accountCount - left.summary.accountCount ||
          compareKeys(left.summary.id, right.summary.id),
      );
  }
}
