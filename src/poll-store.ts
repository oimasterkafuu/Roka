import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { isMissingFileError, readFileWithBackup, writeFileAtomicWithBackup } from './binary-store';

export const POLL_QUESTION_MAX = 200;
export const POLL_OPTION_MAX = 100;
export const POLL_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface PollOptionInput {
  id?: string;
  text: string;
}

interface PollInput {
  question: string;
  options: PollOptionInput[];
  startsAt: number;
  endsAt: number;
}

interface Poll extends Omit<PollInput, 'options'> {
  options: { id: string; text: string; votes: number }[];
  voters: Record<string, string>;
  updatedAt: number;
  updatedBy: string;
}

export class PollError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const isTimestamp = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;

const normalizePoll = (input: PollInput): PollInput => {
  const question = input.question.trim();
  if (!question || question.length > POLL_QUESTION_MAX) throw new PollError('投票题目需为 1–200 字。');
  if (input.options.length < 2 || input.options.length > 10) throw new PollError('投票需要 2–10 个选项。');
  const options = input.options.map(({ id, text }) => ({ id, text: text.trim() }));
  if (options.some(({ text }) => !text || text.length > POLL_OPTION_MAX)) {
    throw new PollError('每个选项需为 1–100 字。');
  }
  if (new Set(options.map(({ text }) => text.replace(/\s/gu, ''))).size !== options.length) {
    throw new PollError('投票选项不能重复。');
  }
  if (!isTimestamp(input.startsAt) || !isTimestamp(input.endsAt) || input.endsAt <= input.startsAt) {
    throw new PollError('投票结束时间必须晚于开始时间。');
  }
  return { question, options, startsAt: input.startsAt, endsAt: input.endsAt };
};

const parsePoll = (content: Buffer): Poll => {
  const poll = JSON.parse(content.toString('utf8')) as Poll;
  normalizePoll(poll);
  if (
    !isTimestamp(poll.updatedAt) ||
    typeof poll.updatedBy !== 'string' ||
    !poll.voters ||
    Object.getPrototypeOf(poll.voters) !== Object.prototype
  )
    throw new Error('Invalid poll metadata');
  const counts = new Map<string, number>();
  for (const [username, id] of Object.entries(poll.voters)) {
    if (!/^[a-z0-9_]{3,20}$/.test(username) || typeof id !== 'string' || !POLL_ID_PATTERN.test(id)) {
      throw new Error('Invalid poll voter');
    }
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const ids = new Set<string>();
  for (const option of poll.options) {
    if (
      typeof option.id !== 'string' ||
      !POLL_ID_PATTERN.test(option.id) ||
      ids.has(option.id) ||
      option.votes !== (counts.get(option.id) ?? 0)
    )
      throw new Error('Invalid poll option');
    ids.add(option.id);
  }
  return poll;
};

const pollStatus = (poll: Poll, now: number) =>
  now < poll.startsAt ? 'scheduled' : now < poll.endsAt ? 'open' : 'ended';

export class PollStore {
  private readonly file: string;
  private current: Poll | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly now = Date.now,
  ) {
    this.file = path.join(dataDir, 'poll.json');
  }

  async ensureReady(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      this.current = await readFileWithBackup(this.file, parsePoll);
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
  }

  get(username: string) {
    const poll = this.current;
    if (!poll) return null;
    const key = username.toLowerCase();
    const selectedOptionId = Object.hasOwn(poll.voters, key) ? poll.voters[key] : null;
    const serverTime = this.now();
    return {
      question: poll.question,
      options: poll.options.map((option) => ({ ...option })),
      startsAt: poll.startsAt,
      endsAt: poll.endsAt,
      updatedAt: poll.updatedAt,
      status: pollStatus(poll, serverTime),
      serverTime,
      totalVotes: poll.options.reduce((sum, option) => sum + option.votes, 0),
      hasVoted: selectedOptionId !== null,
      selectedOptionId,
    };
  }

  edit(input: PollInput, username: string): Promise<void> {
    return this.update((poll) => {
      const { options, ...fields } = normalizePoll(input);
      const available = new Map(poll?.options.map(({ id, votes }) => [id, votes]));
      return {
        ...fields,
        options: options.map(({ id, text }) => {
          if (id === undefined) return { id: randomUUID(), text, votes: 0 };
          const votes = available.get(id);
          if (votes === undefined) throw new PollError('选项已变更或重复，请重新打开投票。', 409);
          available.delete(id);
          return { id, text, votes };
        }),
        voters: poll?.voters ?? {},
        updatedAt: this.now(),
        updatedBy: username,
      };
    });
  }

  vote(username: string, optionId: string): Promise<void> {
    return this.update((poll) => {
      if (!poll) throw new PollError('暂无社区投票。', 404);
      const key = username.toLowerCase();
      if (Object.hasOwn(poll.voters, key)) throw new PollError('你已投票，不可改选或撤回。', 409);
      const status = pollStatus(poll, this.now());
      if (status !== 'open')
        throw new PollError(status === 'scheduled' ? '投票尚未开始。' : '投票已结束。', 409);
      if (!poll.options.some(({ id }) => id === optionId)) throw new PollError('选项不存在。', 404);
      return {
        ...poll,
        options: poll.options.map((option) =>
          option.id === optionId ? { ...option, votes: option.votes + 1 } : option,
        ),
        voters: { ...poll.voters, [key]: optionId },
      };
    });
  }

  reset(username: string): Promise<void> {
    return this.update((poll) => {
      if (!poll) throw new PollError('暂无社区投票。', 404);
      return {
        ...poll,
        options: poll.options.map((option) => ({ ...option, votes: 0 })),
        voters: {},
        updatedAt: this.now(),
        updatedBy: username,
      };
    }, true);
  }

  private update(change: (poll: Poll | null) => Poll, reset = false): Promise<void> {
    const task = this.queue.then(async () => {
      const next = change(this.current);
      const previous = reset ? next : this.current;
      const backup = previous ? Buffer.from(JSON.stringify(previous)) : undefined;
      await writeFileAtomicWithBackup(this.file, JSON.stringify(next), backup, 0o600);
      this.current = next;
    });
    this.queue = task.catch(() => undefined);
    return task;
  }
}
