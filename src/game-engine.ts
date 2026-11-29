import { randomInt } from 'node:crypto';
import {
  GeneralPos,
  Grid,
  MapMode,
  SeededRandom,
  Tile,
  normalizeMapToken,
  resolveMapSeed,
  resolveSeededTerrainRatio,
} from './map/map-core';
import { generateArchipelagoMap } from './map/archipelago-map-generator';
import { generateMediterraneanMap } from './map/mediterranean-map-generator';
import { generateHuaxiaMap } from './map/huaxia-map-generator';
import { DEFAULT_MAP_REGION, normalizeMapRegion } from './map/huaxia-regions';
import { assignMazeSeats, generateMazeMap } from './map/maze-map-generator';
import { generateRandomMap } from './map/random-map-generator';
import { generateMegaRandomMap } from './map/mega-random-map-generator';
import type { ReplayStore } from './replay-store';
import {
  AFK_MIN_MS,
  AFK_MIN_TURNS,
  ISOLATED_DECAY_RATIO,
  ISOLATED_GRACE_TICKS,
  LEFT_GAME,
} from './game-engine/constants';
import { selectRandomGenerals } from './game-engine/general-selection';
import { buildFinalRank, buildFinalRankTeams, buildLeaderboard } from './game-engine/leaderboard';
import { getMatchUnratedReason } from './rating-eligibility';
import { buildFullVisionArrays, FlatMapArrays } from './game-engine/map-encoding';
import { FogVision, VisionSnapshot } from './game-engine/fog-vision';
import { buildReplayPatch, getDiff } from './game-engine/replay-helpers';
import { buildScheduledReplayActions } from './game-engine/replay-scheduling';
import { stateCrc } from './rpl-check';
import type { ReplayPlayerOp } from './types';
import { applyTickGrowth } from './game-engine/tick-growth';
import {
  AiDifficulty,
  ChatScope,
  FogMode,
  GameConfig,
  GameResultEntry,
  LeaderboardEntry,
  MapRegion,
  MoveMode,
  QueuedOpKind,
  ReplayActionData,
  ReplayData,
  ReplayFrame,
  ReplayPatch,
  ReplayMeta,
  ReplayTeamVision,
  REPLAY_OPS_VERSION,
  isAiDifficulty,
  isFogMode,
  UpdatePayload,
} from './types';

type Move = [number, number, number, number, MoveMode];

export interface TutorialBoard {
  gridType: Grid<Tile>;
  owner: Grid<number>;
  armyCnt: Grid<number>;
}

export interface TutorialStepResult {
  turn: number;
  gameEnd: boolean;
  removedSeq: number[];
  executed: QueuedOp[];
}

/**
 * 玩家队列操作：'m' 推兵 / 'b' 建造指挥所（X）/ 'c' 升级主城（C）。
 */
type QueuedOp =
  | { kind: 'm'; x: number; y: number; dx: number; dy: number; mode: MoveMode; seq: number }
  | { kind: 'b' | 'c'; x: number; y: number; seq: number };

/**
 * 建造指挥所 / 升级主城的兵力消耗。
 */
const BUILD_COST = 50;

export type GameDisciplineCause = 'manual_surrender' | 'leave' | 'afk' | 'disconnect_timeout';

export interface GameDisciplineEvent {
  gameId: string;
  username: string;
  cause: GameDisciplineCause;
  turn: number;
  elapsedMs: number;
  occurredAt: number;
  /** 本局实际玩家总数（参赛者席位数，不含观战者）。 */
  playerCount: number;
}

interface GameCallbacks {
  update: (sid: string, data: UpdatePayload) => void;
  emitInitMap: (
    sid: string,
    data: {
      n: number;
      m: number;
      player_ids: string[];
      ai_difficulty: AiDifficulty;
      server_bot_seats: number[];
      general: GeneralPos;
      next_seq?: number;
      queue_ops?: QueuedOp[];
      /** 全局队列模式对局标记与队列数（仅全局队列模式下发；缺省为单线）。 */
      multi_line?: boolean;
      line_count?: number;
    },
  ) => void;
  chatMessage: (
    id: string,
    scope: ChatScope,
    sender: string,
    color: number,
    text: string,
    team?: boolean,
  ) => void;
  endGame: (gid: string, result: GameResultEntry[]) => void;
  disciplineEvent?: (event: GameDisciplineEvent) => void;
  /**
   * 实时帧排行榜装饰回调（仅实时对局调用，回放重建不调用）：
   * 用于给榜单条目追加仅当局生效的连接级标记（如 [AI] 身份标识）。
   */
  annotateLeaderboard?: (entries: LeaderboardEntry[]) => void;
  md5: (input: string) => string;
  replayStore: Pick<ReplayStore, 'saveReplay'>;
}

const clampMapSizeRatio = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0.5;
  }
  // 上限需容纳大地图：人数比例峰值约 1.24，大地图 ×2 后约 2.5。
  return Math.max(0.2, Math.min(3, value));
};

const MOVE_DX = [-1, 1, 0, 0];
const MOVE_DY = [0, 0, -1, 1];

export class GameEngine {
  private readonly update: (sid: string, data: UpdatePayload) => void;

  private readonly emitInitMap: GameCallbacks['emitInitMap'];

  private readonly chatMessage: GameCallbacks['chatMessage'];

  private readonly endGame: GameCallbacks['endGame'];

  private readonly disciplineEvent: NonNullable<GameCallbacks['disciplineEvent']>;

  private readonly annotateLeaderboard: NonNullable<GameCallbacks['annotateLeaderboard']>;

  private readonly md5: GameCallbacks['md5'];

  private readonly replayStore: GameCallbacks['replayStore'];

  readonly names: string[];

  private readonly playerSids: string[];

  private readonly playerIds: string[];

  private readonly playerSidToIndex: Map<string, number>;

  private readonly team: number[];

  private readonly widthRatio: number;

  private readonly heightRatio: number;

  private readonly cityRatio: number;

  private readonly mountainRatio: number;

  private readonly swampRatio: number;

  private readonly speed: number;

  private readonly mapToken: string;

  private readonly mapSeed: string;

  private readonly mapMode: MapMode;

  private readonly mapRegion: MapRegion;

  private readonly fogMode: FogMode;

  private readonly aiDifficulty: AiDifficulty;

  private readonly serverBotSeats: ReadonlySet<number>;

  private readonly simpleCrownOwners: ReadonlySet<number>;

  private fogVision: FogVision | null = null;

  private fullVision: FlatMapArrays | null = null;

  /** 多线争锋开关：false 时单线串行（每 Tick 每玩家只执行队首第一条有效指令）。 */
  private readonly multiLine: boolean;

  private readonly rng: SeededRandom;

  private readonly replayMeta: ReplayMeta;

  private readonly gid: string;

  private readonly pstat: number[];

  /**
   * 操作大队列：玩家 → 按到达顺序排列的待执行指令。两种模式共用单一队列，
   * 区别只在 Tick 调度（单线串行 / 全局队列并行，见 gameTick）。
   */
  private readonly pmove: QueuedOp[][];

  /**
   * 每条队列的起始点（队列第一条待发指令的出发格，随已执行指令链逐格推进）。
   * 与 pmove[player] 平行；全局队列路由（链式挂尾/分兵）只发生在全局队列模式。
   */
  private readonly nextSeq: number[];

  /**
   * 全局入队时间序登记（元素 = 队列编号，与队列内容一一对应）：
   * 全局队列模式的 Q/E 全局撤回（R2）据此定位最后一条指令所在队列。
   */

  private readonly lstMove: Array<QueuedOp | null>;

  /** 本 Tick 每名玩家所有出队操作的 seq（执行或丢弃）。 */
  private readonly lstMoves: number[][];

  private readonly watching: boolean[];

  private readonly spec: boolean[];

  private readonly playerSnapshotLast: (VisionSnapshot | undefined)[];

  private readonly deadOrder: number[];

  private readonly replayOps: ReplayPlayerOp[][];
  private executedTurnMoves: QueuedOp[][] = [];
  private readonly lastActionTick: number[];
  private readonly surrenders: ReplayActionData['surrenders'] = [];

  private isolatedReinforced: Grid<boolean> = [];

  private readonly externalSpectatorSids: Set<string>;

  /**
   * 观战视角偏好：sid → 队伍编号（仅迷雾对局生效；缺省/0 = 全图全视野）。
   * 覆盖中途进房的外部观战者与观战席/已战败玩家；存活参赛者被 setSpectatorView 拒绝。
   */
  private readonly spectatorViewTeams: Map<string, number>;

  /** 外部观战者按 sid 维护的最后实际下发快照，用于差分广播。 */
  private readonly spectatorSnapshotLast = new Map<string, VisionSnapshot>();

  private readonly afkLastMoveTurn: number[];

  private readonly afkLastMoveAt: number[];

  /**
   * 每名玩家 socket 断开的时间戳（null = 在线）。宽限期内不投降，
   * 重连时由 rebindPlayer 清回 null，超时由 expireDisconnect 投降。
   */
  private readonly disconnectedAt: Array<number | null>;

  private readonly enableAfkSurrender: boolean;

  private readonly startAt: number;

  private owner: Grid<number> = [];

  private armyCnt: Grid<number> = [];

  private gridType: Grid<Tile> = [];

  private isolated: Grid<boolean> = [];

  /**
   * 每格连续处于孤军状态的 Tick 数（0 = 非孤军）。用于断链宽限期与每回合衰减节奏。
   */
  private isolatedAge: Grid<number> = [];

  private st: Grid<boolean> = [];

  private generals: GeneralPos[] = [];

  private assignedSeats?: GeneralPos[];

  private n = 0;

  private m = 0;

  private turn = 0;

  private deadCount = 0;

  private recentKills: Record<string, string> = {};

  private tickTimer: NodeJS.Timeout | null = null;

  /** 终局幂等标记：正常终局与部署更新清算（forceFinish）共用，防止重复结算。 */
  private finished = false;

  private lastTickAt = 0;

  private constructor(
    gameConf: GameConfig,
    playerSids: string[],
    playerIds: string[],
    gid: string,
    callbacks: GameCallbacks,
  ) {
    this.startAt = Date.now();
    this.update = callbacks.update;
    this.emitInitMap = callbacks.emitInitMap;
    this.chatMessage = callbacks.chatMessage;
    this.endGame = callbacks.endGame;
    this.disciplineEvent = callbacks.disciplineEvent ?? (() => undefined);
    this.annotateLeaderboard = callbacks.annotateLeaderboard ?? (() => undefined);
    this.md5 = callbacks.md5;
    this.replayStore = callbacks.replayStore;

    this.playerSids = [...playerSids];
    this.playerIds = [...playerIds];
    this.playerSidToIndex = new Map(playerSids.map((sid, idx) => [sid, idx]));

    this.speed = gameConf.speed;
    this.names = [...gameConf.player_names];
    this.team = [...gameConf.player_teams];

    this.mapToken = normalizeMapToken(gameConf.map_token) || 'default';
    this.mapMode = gameConf.map_mode;
    this.mapRegion = normalizeMapRegion(gameConf.map_region ?? DEFAULT_MAP_REGION);
    this.fogMode = gameConf.fog_mode;
    this.aiDifficulty = gameConf.ai_difficulty ?? 'normal';
    this.serverBotSeats = new Set(gameConf.server_bot_seats);
    this.simpleCrownOwners = this.aiDifficulty === 'normal' ? new Set() : this.serverBotSeats;
    this.multiLine = gameConf.multi_line === true;
    this.mapSeed = resolveMapSeed(
      this.mapMode,
      this.mapMode === 'huaxia' ? `${this.mapRegion}:${this.mapToken}` : this.mapToken,
    );
    this.rng = new SeededRandom(this.mapSeed);
    const seededCityRatio = resolveSeededTerrainRatio(this.mapSeed, 'city_ratio');
    const seededMountainRatio = resolveSeededTerrainRatio(this.mapSeed, 'mountain_ratio');
    this.widthRatio = clampMapSizeRatio(gameConf.width_ratio);
    this.heightRatio = clampMapSizeRatio(gameConf.height_ratio);
    this.cityRatio = seededCityRatio;
    this.mountainRatio = seededMountainRatio;
    this.swampRatio = gameConf.swamp_ratio;
    this.replayMeta = {
      width_ratio: gameConf.width_ratio,
      height_ratio: gameConf.height_ratio,
      city_ratio: seededCityRatio,
      mountain_ratio: seededMountainRatio,
      swamp_ratio: gameConf.swamp_ratio,
      speed: gameConf.speed,
      allow_team: gameConf.allow_team,
      fog_mode: this.fogMode,
      ai_difficulty: this.aiDifficulty,
      server_bot_seats: [...this.serverBotSeats],
      multi_line: this.multiLine,
      map_token: this.mapToken,
      map_mode: gameConf.map_mode,
      map_region: this.mapRegion,
      player_names: [...gameConf.player_names],
      player_teams: [...gameConf.player_teams],
      map_size: gameConf.map_size === 'large' ? 'large' : 'normal',
    };

    const pcnt = playerSids.length;
    this.pstat = Array.from({ length: pcnt }, () => 0);
    // 初始队列：单线对局恒为一条；全局队列模式从 0 条起步，随指令路由动态开辟（条数不设上限）。
    this.pmove = Array.from({ length: pcnt }, () => [] as QueuedOp[]);
    this.nextSeq = Array.from({ length: pcnt }, () => 1);
    this.lstMove = Array.from({ length: pcnt }, () => null);
    this.lstMoves = Array.from({ length: pcnt }, () => [] as number[]);
    this.watching = Array.from({ length: pcnt }, () => true);
    this.spec = Array.from({ length: pcnt }, () => false);
    this.playerSnapshotLast = Array.from({ length: pcnt });
    this.deadOrder = Array.from({ length: pcnt }, () => 0);
    this.replayOps = Array.from({ length: pcnt }, () => []);
    this.lastActionTick = Array(pcnt).fill(0);
    this.externalSpectatorSids = new Set<string>();
    this.spectatorViewTeams = new Map<string, number>();
    this.afkLastMoveTurn = Array.from({ length: pcnt }, () => 0);
    this.afkLastMoveAt = Array.from({ length: pcnt }, () => this.startAt);
    this.disconnectedAt = Array.from({ length: pcnt }, () => null);
    this.enableAfkSurrender = gid !== '__replay_build__';

    this.gid = gid;
  }

  static async create(
    gameConf: GameConfig,
    playerSids: string[],
    playerIds: string[],
    gid: string,
    callbacks: GameCallbacks,
  ): Promise<GameEngine> {
    const engine = new GameEngine(gameConf, playerSids, playerIds, gid, callbacks);
    await engine.initializeMap();
    engine.selectGenerals();

    for (const [index, sid] of playerSids.entries()) {
      engine.sendInitMap(sid, index);
    }

    return engine;
  }

  static async createTutorial(config: GameConfig, board?: TutorialBoard): Promise<GameEngine> {
    const seats = config.player_names.map((_, index) => String(index + 1));
    const engine = new GameEngine(config, seats, seats, '__replay_build__', {
      update: () => undefined,
      emitInitMap: () => undefined,
      chatMessage: () => undefined,
      endGame: () => undefined,
      md5: (input) => input,
      replayStore: { saveReplay: async () => '' },
    });
    if (board) engine.initializeTutorialBoard(board);
    else {
      await engine.initializeMap();
      engine.selectGenerals();
    }
    return engine;
  }

  private initializeTutorialBoard(board: TutorialBoard): void {
    this.n = board.gridType.length;
    this.m = board.gridType[0]?.length ?? 0;
    this.gridType = board.gridType.map((row) => [...row]);
    this.owner = board.owner.map((row) => [...row]);
    this.armyCnt = board.armyCnt.map((row) => [...row]);
    this.isolated = Array.from({ length: this.n }, () => Array.from({ length: this.m }, () => false));
    this.isolatedAge = Array.from({ length: this.n }, () => Array.from({ length: this.m }, () => 0));
    this.isolatedReinforced = Array.from({ length: this.n }, () =>
      Array.from({ length: this.m }, () => false),
    );
    this.fogVision =
      this.fogMode === 'visible' ? null : new FogVision(this.fogMode, this.n * this.m, this.team);
    this.applyConnectivity();
    this.advanceVision();
  }

  stepForTutorial(): TutorialStepResult {
    const gameEnd = this.advanceTick();
    return {
      turn: this.turn,
      gameEnd,
      removedSeq: [...this.lstMoves[0]],
      executed: this.executedTurnMoves[0].map((operation) => ({ ...operation })),
    };
  }

  frameForTutorial(povTeam = 0): Omit<VisionSnapshot, 'fog'> & { turn: number; fog?: number[] } {
    return { ...this.snapshotFields(this.buildSnapshotFor(-1, povTeam)), turn: this.turn };
  }

  queueForTutorial(playerSid = this.playerSids[0]): QueuedOp[] {
    const player = this.playerSidToIndex.get(playerSid);
    return player === undefined ? [] : this.pmove[player].map((operation) => ({ ...operation }));
  }

  private sendInitMap(sid: string, index: number): void {
    this.emitInitMap(sid, {
      n: this.n,
      m: this.m,
      player_ids: [...this.playerIds],
      ai_difficulty: this.aiDifficulty,
      server_bot_seats: [...this.serverBotSeats],
      general: this.generals[index] ?? [-1, -1],
      next_seq: this.nextSeq[index] ?? 1,
      queue_ops: this.pmove[index]?.map((op) => ({ ...op })) ?? [],
      ...(this.multiLine ? { multi_line: true } : {}),
    });
  }

  static async buildReplayBaseMap(meta: ReplayMeta): Promise<{
    n: number;
    m: number;
    grid_type: number[];
    army_cnt: number[];
  }> {
    if ((meta.map_mode as string) === ['twin', 'continents'].join('_')) {
      throw new Error('该地图模式已移除，无法生成新地图。');
    }
    const dummyPlayerSids = meta.player_names.map((_, index) => `replay_sid_${index}`);
    const dummyPlayerIds = meta.player_names.map((_, index) => `replay_id_${index}`);

    const engine = new GameEngine(
      {
        ...meta,
        allow_team: meta.allow_team ?? false,
        ai_difficulty: meta.ai_difficulty ?? 'normal',
        server_bot_seats: meta.server_bot_seats ?? [],
        multi_line: meta.multi_line === true,
        map_size: meta.map_size ?? 'normal',
        map_region: normalizeMapRegion(meta.map_region),
      },
      dummyPlayerSids,
      dummyPlayerIds,
      '__replay_build__',
      {
        update: () => undefined,
        emitInitMap: () => undefined,
        chatMessage: () => undefined,
        endGame: () => undefined,
        disciplineEvent: () => undefined,
        md5: (input) => input,
        replayStore: {
          saveReplay: async () => '',
        } as unknown as ReplayStore,
      },
    );

    await engine.initializeMap();
    engine.selectGenerals();
    const snapshot = engine.buildInitialReplayMapArrays();
    return {
      n: engine.n,
      m: engine.m,
      ...snapshot,
    };
  }

  static async buildReplayFromActions(
    replay: ReplayActionData,
    progress?: (tick: number) => void,
  ): Promise<ReplayData> {
    const vision = new Map<number, ReplayTeamVision>();
    let estimatedBytes = 0;
    let initial: ReplayFrame;
    let previous: ReplayFrame;
    const keyframes = new Map<number, ReplayFrame>();
    const stride = Math.max(64, Math.ceil((replay.total_turns * replay.rows * replay.cols * 24) / (8 << 20)));
    const patches: ReplayPatch[] = [];
    const engine = await this.runReplay(replay, (engine, frame, isInitial) => {
      estimatedBytes +=
        engine.fogVision?.recordTimeline(vision, engine.turn, (team) => engine.isTeamAlive(team)) ?? 0;
      if (isInitial) {
        initial = previous = frame;
        return;
      }
      const patch = buildReplayPatch(previous, frame);
      for (const part of [patch.forward, patch.backward]) {
        estimatedBytes +=
          512 +
          part.leaderboard.length * 160 +
          8 * (part.grid_type.length + part.army_cnt.length + part.isolated.length);
      }
      if (estimatedBytes > 96 * 1024 * 1024) throw Error('回放超过客户端播放内存限制');
      patches.push(patch);
      if (engine.turn % stride === 0) keyframes.set(engine.turn, frame);
      if (engine.turn % 32 === 0 || frame.game_end) progress?.(engine.turn);
      previous = frame;
    });
    if (patches.length === 0) initial.game_end = true;
    return { n: engine.n, m: engine.m, meta: engine.replayMeta, keyframes, stride, initial, patches, vision };
  }

  static async verifyReplayResult(replay: ReplayActionData) {
    const engine = await this.runReplay(replay);
    const leaderboard = engine.buildLeaderboard();
    return { rank: buildFinalRank(leaderboard), teams: buildFinalRankTeams(leaderboard) };
  }

  private static async runReplay(
    replay: ReplayActionData,
    capture?: (engine: GameEngine, frame: ReplayFrame, isInitial: boolean) => void,
  ): Promise<GameEngine> {
    if (
      replay?.version !== REPLAY_OPS_VERSION ||
      !isFogMode(replay.meta.fog_mode) ||
      !isAiDifficulty(replay.meta.ai_difficulty)
    )
      throw Error('回放版本不兼容。');
    const dummyPlayerSids = replay.meta.player_names.map((_, index) => `replay_sid_${index}`);
    const dummyPlayerIds = replay.meta.player_names.map((_, index) => `replay_id_${index}`);

    const engine = new GameEngine(replay.meta, dummyPlayerSids, dummyPlayerIds, '__replay_build__', {
      update: () => undefined,
      emitInitMap: () => undefined,
      chatMessage: () => undefined,
      endGame: () => undefined,
      disciplineEvent: () => undefined,
      md5: (input) => input,
      replayStore: {
        saveReplay: async () => '',
      } as unknown as ReplayStore,
    });

    await engine.initializeMap();
    engine.selectGenerals();

    if (engine.n !== replay.rows || engine.m !== replay.cols) throw Error('回放损坏：地图尺寸不匹配');
    const { scheduledBatches } = buildScheduledReplayActions(replay, engine.n, engine.m);
    const manual = new Map<number, number[]>(),
      afkSurrenders = new Map<number, number[]>();
    for (const [tick, seat, phase] of replay.surrenders) {
      const map = phase ? manual : afkSurrenders;
      if (!map.has(tick)) map.set(tick, []);
      map.get(tick).push(seat);
    }
    const surrender = (tick: number) => {
      for (const seat of manual.get(tick) ?? [])
        if (!engine.applySurrenderByIndex(seat, 'manual_surrender')) throw Error('回放损坏：投降时序');
    };
    if (!replay.total_turns) surrender(0);
    if (capture) capture(engine, engine.buildReplayFrame(false), true);
    while (engine.turn < replay.total_turns) {
      const nextTurn = engine.turn + 1;
      surrender(engine.turn);
      // These are already-executed batches, not pending topology/queue snapshots.
      const executedPlayers = new Set<number>();
      for (let p = 0; p < scheduledBatches.length; p += 1) {
        const actions = scheduledBatches[p].get(nextTurn);
        if (actions) {
          executedPlayers.add(p);
          engine.pmove[p] = actions.map((op, i) => ({ ...op, seq: i + 1 }));
        }
      }
      const gameEnd = await engine.gameTick(afkSurrenders.get(nextTurn), executedPlayers);
      for (const player of executedPlayers) {
        if (engine.executedTurnMoves[player].length !== scheduledBatches[player].get(nextTurn)!.length) {
          throw new Error(`回放不兼容：玩家 ${player + 1} 在 Tick ${nextTurn} 的操作未能执行。`);
        }
      }
      if (gameEnd && nextTurn < replay.total_turns) {
        throw new Error(`回放不兼容：对局在 Tick ${nextTurn} 提前结束。`);
      }
      const isFinalFrame = gameEnd || engine.turn >= replay.total_turns;
      if (isFinalFrame) surrender(engine.turn);
      if (capture) capture(engine, engine.buildReplayFrame(isFinalFrame), false);
    }
    if (stateCrc(engine.buildReplayFrame(true)) !== replay.state_crc) throw Error('回放损坏：终局校验失败');
    return engine;
  }

  startGame(): void {
    const delay = Math.max(10, this.startAt + 2000 - Date.now());
    this.tickTimer = setTimeout(() => {
      void this.beginLoop();
    }, delay);
  }

  private async beginLoop(): Promise<void> {
    this.lastTickAt = Date.now();
    this.initAfkTracking(this.lastTickAt);
    await this.sendMap(false);
    this.scheduleNextTick();
  }

  private initAfkTracking(nowMs: number): void {
    for (let p = 0; p < this.playerSids.length; p += 1) {
      if (this.team[p] === 0 || this.pstat[p] === LEFT_GAME) {
        continue;
      }
      this.afkLastMoveTurn[p] = this.turn;
      this.afkLastMoveAt[p] = nowMs;
    }
  }

  private scheduleNextTick(): void {
    const elapsed = Date.now() - this.lastTickAt;
    const delay = Math.max(10, 500 / this.speed - elapsed);
    this.tickTimer = setTimeout(() => {
      void this.tickOnce();
    }, delay);
  }

  private async tickOnce(): Promise<void> {
    this.lastTickAt = Date.now();
    const ended = await this.gameTick();
    // 清算路径（forceFinish）可能在本 Tick 结算期间接管终局，避免重复 finishGame。
    if (this.finished) {
      return;
    }
    if (ended) {
      this.finishGame();
      return;
    }
    this.scheduleNextTick();
  }

  private async initializeMap(): Promise<void> {
    const requiredPlayers = this.team.filter((team) => team !== 0).length;
    let generated;
    if (this.mapMode === 'maze') {
      const maze = generateMazeMap(this.rng, {
        widthRatio: this.widthRatio,
        heightRatio: this.heightRatio,
        cityRatio: this.cityRatio,
        mountainRatio: this.mountainRatio,
        swampRatio: this.swampRatio,
        requiredPlayers,
      });
      generated = maze;
      this.assignedSeats = assignMazeSeats(maze.generals, this.mapSeed);
    } else if (this.mapMode === 'mega_random') {
      const mega = generateMegaRandomMap(
        this.rng,
        this.heightRatio,
        this.widthRatio,
        this.team.filter((team) => team !== 0),
      );
      generated = mega;
      this.assignedSeats = mega.generals;
    } else if (this.mapMode === 'archipelago') {
      generated = generateArchipelagoMap(this.rng, {
        widthRatio: this.widthRatio,
        heightRatio: this.heightRatio,
        cityRatio: this.cityRatio,
        mountainRatio: this.mountainRatio,
        swampRatio: this.swampRatio,
        requiredPlayers,
      });
    } else if (this.mapMode === 'mediterranean') {
      generated = generateMediterraneanMap(this.rng, {
        widthRatio: this.widthRatio,
        heightRatio: this.heightRatio,
        cityRatio: this.cityRatio,
        mountainRatio: this.mountainRatio,
        swampRatio: this.swampRatio,
        requiredPlayers,
      });
    } else if (this.mapMode === 'huaxia') {
      generated = generateHuaxiaMap(this.rng, {
        widthRatio: this.widthRatio,
        heightRatio: this.heightRatio,
        cityRatio: this.cityRatio,
        mountainRatio: this.mountainRatio,
        swampRatio: this.swampRatio,
        mapRegion: this.mapRegion,
      });
    } else {
      generated = generateRandomMap(this.rng, {
        widthRatio: this.widthRatio,
        heightRatio: this.heightRatio,
        cityRatio: this.cityRatio,
        mountainRatio: this.mountainRatio,
        swampRatio: this.swampRatio,
      });
    }

    this.n = generated.n;
    this.m = generated.m;
    this.owner = generated.owner;
    this.armyCnt = generated.armyCnt;
    this.gridType = generated.gridType;
    this.st = generated.st;
    this.isolated = Array.from({ length: this.n }, () => Array.from({ length: this.m }, () => false));
    this.isolatedReinforced = Array.from({ length: this.n }, () =>
      Array.from({ length: this.m }, () => false),
    );
    this.isolatedAge = Array.from({ length: this.n }, () => Array.from({ length: this.m }, () => 0));
  }

  private selectGenerals(): void {
    const requiredPlayers = this.team.filter((team) => team !== 0).length;
    const selectionContext = {
      n: this.n,
      m: this.m,
      st: this.st,
      gridType: this.gridType,
      rng: this.rng,
    };
    const selected = this.assignedSeats ?? selectRandomGenerals(selectionContext, requiredPlayers);

    for (let i = 0; i < this.n; i += 1) {
      for (let j = 0; j < this.m; j += 1) {
        if (this.st[i][j] && this.gridType[i][j] === -2) {
          this.gridType[i][j] = 0;
          this.owner[i][j] = 0;
          this.armyCnt[i][j] = 0;
        }
      }
    }

    this.generals = Array.from({ length: this.playerSids.length }, () => [-1, -1]);
    let cursor = 0;
    for (let i = 0; i < this.playerSids.length; i += 1) {
      if (this.team[i] === 0) {
        this.pstat[i] = LEFT_GAME;
        continue;
      }
      const picked = selected[cursor];
      if (!picked || (picked[0] === -1 && picked[1] === -1)) {
        this.pstat[i] = LEFT_GAME;
      } else {
        this.generals[i] = [picked[0], picked[1]];
        this.gridType[picked[0]][picked[1]] = -2;
        this.owner[picked[0]][picked[1]] = i + 1;
        this.armyCnt[picked[0]][picked[1]] = 1;
      }
      cursor += 1;
    }
    if (this.fogMode !== 'visible') this.fogVision = new FogVision(this.fogMode, this.n * this.m, this.team);
    this.advanceVision();
  }

  private chkxy(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.n && y < this.m;
  }

  private buildLeaderboard() {
    return buildLeaderboard({
      n: this.n,
      m: this.m,
      owner: this.owner,
      armyCnt: this.armyCnt,
      playerSidsLength: this.playerSids.length,
      names: this.names,
      team: this.team,
      pstat: this.pstat,
      deadOrder: this.deadOrder,
      leftGameValue: LEFT_GAME,
    });
  }

  private buildInitialReplayMapArrays(): {
    grid_type: number[];
    army_cnt: number[];
    isolated: number[];
  } {
    return (this.fullVision ??= buildFullVisionArrays(this.boardState()));
  }

  private buildReplayFrame(gameEnd: boolean): ReplayFrame {
    const snapshot = this.buildInitialReplayMapArrays();
    return {
      grid_type: snapshot.grid_type,
      army_cnt: snapshot.army_cnt,
      isolated: snapshot.isolated,
      lst_move: { x: -1, y: -1, dx: -1, dy: -1, half: false, mode: 0, op: 'm' },
      lst_moves: [],
      leaderboard: this.buildLeaderboard(),
      turn: this.turn,
      kills: {},
      game_end: gameEnd,
      is_diff: false,
    };
  }

  private recordReplayTurnMoves(): void {
    for (const [seat, moves] of this.executedTurnMoves.entries()) {
      if (!moves.length) continue;
      const gap = this.turn - this.lastActionTick[seat] - 1;
      if (gap) this.replayOps[seat].push({ op: 'w', n: gap });
      this.replayOps[seat].push({
        op: 'q',
        actions: moves.map((action) =>
          action.kind === 'm'
            ? { kind: action.kind, x: action.x, y: action.y, dx: action.dx, dy: action.dy, mode: action.mode }
            : { kind: action.kind, x: action.x, y: action.y },
        ),
      });
      this.lastActionTick[seat] = this.turn;
    }
  }

  private buildFinalRank(): string[] {
    return buildFinalRank(this.buildLeaderboard());
  }

  private buildFinalRankTeams(): { members: string[]; color: number }[] {
    return buildFinalRankTeams(this.buildLeaderboard());
  }

  getCompletionStats(): { turn: number; elapsedMs: number } {
    return { turn: this.turn, elapsedMs: Math.max(0, Date.now() - this.startAt) };
  }

  private buildGameResult(): GameResultEntry[] {
    const leaderboard = this.buildLeaderboard();
    const sorted = buildFinalRank(leaderboard);
    const rankByUid = new Map<string, number>(sorted.map((uid, index) => [uid, index + 1]));
    const result: GameResultEntry[] = [];
    for (const entry of leaderboard) {
      result.push({
        uid: entry.uid,
        team: entry.team,
        rank: rankByUid.get(entry.uid) ?? leaderboard.length,
        ...(this.serverBotSeats.has(entry.id) ? { server_bot: true } : {}),
      });
    }
    return result;
  }

  /**
   * 迷雾是否作用于该玩家：仅存活参赛者被过滤；观战席（team 0）、
   * 已出局转观战者与外部观战者始终全视野。
   */
  private fogAppliesToPlayer(p: number): boolean {
    return this.fogVision !== null && this.team[p] !== 0 && !this.spec[p] && this.pstat[p] !== LEFT_GAME;
  }

  /** 当前棋盘状态（fog-vision / map-encoding 共用的输入视图）。 */
  private boardState() {
    return {
      n: this.n,
      m: this.m,
      gridType: this.gridType,
      owner: this.owner,
      armyCnt: this.armyCnt,
      isolated: this.isolated,
      isolatedAge: this.isolatedAge,
    };
  }

  private advanceVision(): void {
    this.fullVision = null;
    this.fogVision?.advance(this.boardState());
  }

  /**
   * 按接收者构建地图快照（p = -1 表示观战者）。迷雾对局中存活参赛者得到
   * 视野过滤后的数组与 fog 标记；其余接收者为全视野。fog 仅在迷雾对局
   * 中非 null（全视野接收者为全 0，用于复位客户端可能残留的遮罩）。
   */
  private buildSnapshotFor(p: number, povTeam = 0): VisionSnapshot {
    const full = this.buildInitialReplayMapArrays();
    const team = p >= 0 && this.fogAppliesToPlayer(p) ? this.team[p] : povTeam;
    return this.fogVision?.snapshot(team, full) ?? { ...full, fog: null };
  }

  private snapshotFields(snapshot: VisionSnapshot, previous?: VisionSnapshot) {
    const baseline = snapshot.fog_color && !previous?.fog_color ? undefined : previous;
    const fields: Pick<
      UpdatePayload,
      'grid_type' | 'army_cnt' | 'isolated' | 'fog' | 'fog_color' | 'is_diff'
    > = {
      grid_type: baseline ? getDiff(snapshot.grid_type, baseline.grid_type) : snapshot.grid_type,
      army_cnt: baseline ? getDiff(snapshot.army_cnt, baseline.army_cnt) : snapshot.army_cnt,
      isolated: baseline ? getDiff(snapshot.isolated, baseline.isolated) : snapshot.isolated,
      is_diff: Boolean(baseline),
    };
    if (snapshot.fog) fields.fog = baseline?.fog ? getDiff(snapshot.fog, baseline.fog) : snapshot.fog;
    if (snapshot.fog_color) {
      fields.fog_color = baseline?.fog_color
        ? getDiff(snapshot.fog_color, baseline.fog_color)
        : snapshot.fog_color;
    }
    return fields;
  }

  private async sendMap(stat: boolean): Promise<void> {
    let historyHash: string | undefined;
    const unratedReason = stat
      ? getMatchUnratedReason(this.replayMeta.ai_difficulty, this.replayMeta.player_teams)
      : undefined;
    const ratingStatus = unratedReason ? { unrated_reason: unratedReason } : {};

    const kills = this.recentKills;
    this.recentKills = {};
    const leaderboard = this.buildLeaderboard();
    // 连接级身份标记（[AI] 前缀数据源）只落在实时帧上；回放重建不走此路径。
    this.annotateLeaderboard(leaderboard);

    for (let p = -1; p < this.playerSids.length; p += 1) {
      if (p !== -1 && !this.watching[p]) {
        continue;
      }
      // 观战席/已战败玩家可按 spectatorViewTeams 选择的队伍视角接收迷雾帧；
      // diff 基线始终记录「最后实际下发的快照」，跨视角切换由 setSpectatorView
      // 补发的全量帧重新对齐，因此这里照常 diff 即可。
      const povTeam = p >= 0 && this.fogVision ? this.spectatorPovTeam(this.playerSids[p]) : 0;
      const snapshot = this.buildSnapshotFor(p, povTeam);

      const fullSnapshot = stat || p === -1 || this.turn % 50 === 0 || randomInt(51) === 0;
      const removed = p === -1 ? [] : [...this.lstMoves[p]];
      const executed = removed.length ? new Set(this.executedTurnMoves[p].map((op) => op.seq)) : null;
      const dropped = executed ? removed.filter((seq) => !executed.has(seq)) : [];

      const payload: UpdatePayload = {
        ...this.snapshotFields(snapshot, fullSnapshot ? undefined : this.playerSnapshotLast[p]),
        lst_moves: removed,
        ...(dropped.length ? { dropped_moves: dropped } : {}),
        leaderboard,
        turn: this.turn,
        kills,
        game_end: stat,
        ...ratingStatus,
      };

      if (historyHash) {
        payload.replay = historyHash;
      }

      if (p !== -1) {
        this.playerSnapshotLast[p] = snapshot;
        this.lstMove[p] = null;
        this.lstMoves[p] = [];
        this.update(this.playerSids[p], payload);
      } else {
        if (stat) {
          historyHash = await this.saveHistory();
          payload.replay = historyHash;
        }
        // 外部观战者按 sid 独立维护基线；视角切换/新连接后的首帧为全量，
        // 后续与玩家一样只发送数组差分。
        for (const spectatorSid of this.externalSpectatorSids) {
          const povTeam = this.fogVision ? this.spectatorPovTeam(spectatorSid) : 0;
          const spectatorSnapshot = this.buildSnapshotFor(-1, povTeam);
          const previous = this.spectatorSnapshotLast.get(spectatorSid);
          const spectatorPayload: UpdatePayload = {
            ...this.snapshotFields(spectatorSnapshot, stat ? undefined : previous),
            lst_moves: [],
            leaderboard,
            turn: this.turn,
            kills,
            game_end: stat,
            ...ratingStatus,
          };
          if (historyHash) spectatorPayload.replay = historyHash;
          this.spectatorSnapshotLast.set(spectatorSid, spectatorSnapshot);
          this.update(spectatorSid, spectatorPayload);
        }
      }
    }
  }

  private buildFullVisionPayload(gameEnd: boolean): UpdatePayload {
    return this.buildFullFramePayload(-1, gameEnd);
  }

  /** 由快照组装全量帧（is_diff=false）。 */
  private fullFrameFromSnapshot(snapshot: VisionSnapshot, gameEnd: boolean): UpdatePayload {
    const leaderboard = this.buildLeaderboard();
    this.annotateLeaderboard(leaderboard);
    return {
      ...this.snapshotFields(snapshot),
      lst_moves: [],
      leaderboard,
      turn: this.turn,
      kills: {},
      game_end: gameEnd,
    };
  }

  /**
   * 全量帧（is_diff=false）：观战者恒为全视野；参赛者按迷雾规则过滤，
   * 用于断线重连换绑后的状态补发。
   */
  private buildFullFramePayload(p: number, gameEnd: boolean): UpdatePayload {
    return this.fullFrameFromSnapshot(this.buildSnapshotFor(p), gameEnd);
  }

  private enqueue(
    player: number,
    op:
      | { kind: 'm'; x: number; y: number; dx: number; dy: number; mode: MoveMode }
      | { kind: 'b' | 'c'; x: number; y: number },
  ): void {
    this.pmove[player].push({ ...op, seq: this.nextSeq[player]++ } as QueuedOp);
  }
  addMove(playerSid: string, x: number, y: number, dx: number, dy: number, mode: MoveMode = 0): void {
    const player = this.playerSidToIndex.get(playerSid);
    if (player === undefined || this.pstat[player] === LEFT_GAME) return;
    this.enqueue(player, { kind: 'm', x, y, dx, dy, mode });
  }
  addBuild(playerSid: string, x: number, y: number, kind: 'b' | 'c'): void {
    const player = this.playerSidToIndex.get(playerSid);
    if (player === undefined || this.pstat[player] === LEFT_GAME) return;
    this.enqueue(player, { kind, x, y });
  }
  clearQueue(playerSid: string): void {
    const p = this.playerSidToIndex.get(playerSid);
    if (p !== undefined) this.pmove[p].length = 0;
  }
  popQueue(playerSid: string): void {
    const p = this.playerSidToIndex.get(playerSid);
    if (p !== undefined) this.pmove[p].pop();
  }
  retractLast(playerSid: string): void {
    this.popQueue(playerSid);
  }

  addSpectator(sid: string): void {
    if (this.externalSpectatorSids.has(sid)) {
      return;
    }
    this.externalSpectatorSids.add(sid);
    this.sendInitMap(sid, -1);
    const snapshot = this.buildSnapshotFor(-1);
    this.spectatorSnapshotLast.set(sid, snapshot);
    this.update(sid, this.fullFrameFromSnapshot(snapshot, false));
  }

  removeSpectator(sid: string): void {
    this.externalSpectatorSids.delete(sid);
    this.spectatorViewTeams.delete(sid);
    this.spectatorSnapshotLast.delete(sid);
  }

  private isTeamAlive(teamId: number): boolean {
    return this.team.some(
      (team, index) => team === teamId && this.deadOrder[index] === 0 && this.pstat[index] !== LEFT_GAME,
    );
  }

  private spectatorPovTeam(sid: string): number {
    const teamId = this.spectatorViewTeams.get(sid) ?? 0;
    return teamId > 0 && this.isTeamAlive(teamId) ? teamId : 0;
  }

  /**
   * 观战视角切换（纯显示层，仅迷雾对局）：team > 0 时该连接改看指定队伍的
   * 迷雾视野，team <= 0、队伍不存在或已全员淘汰时恢复全图。存活参赛者的请求直接忽略，
   * 防止借观战视角窥探他队视野；对局内玩家的迷雾计算不受影响。
   * 切换后立即补发一帧全量帧（并同步 diff 基线），客户端无需等到下个 Tick。
   */
  setSpectatorView(sid: string, team: number): void {
    if (!this.fogVision || this.isActiveParticipant(sid)) {
      return;
    }
    const povTeam = Number.isInteger(team) && team > 0 && this.isTeamAlive(team) ? team : 0;
    if (povTeam > 0) {
      this.spectatorViewTeams.set(sid, povTeam);
    } else {
      this.spectatorViewTeams.delete(sid);
    }
    const snapshot = this.buildSnapshotFor(-1, povTeam);
    // 基线 = 最后实际下发的快照；视角切换后下一帧从新视野全量开始。
    const idx = this.playerSidToIndex.get(sid);
    if (idx !== undefined) {
      this.playerSnapshotLast[idx] = snapshot;
    }
    if (this.externalSpectatorSids.has(sid)) {
      this.spectatorSnapshotLast.set(sid, snapshot);
    }
    this.update(sid, this.fullFrameFromSnapshot(snapshot, false));
  }

  /**
   * 该连接是否为当前对局中仍存活的参赛者。
   * 观战席位（team 0）、已战败/已投降玩家均返回 false，
   * 用于放行对局进行中「下局模式」（观战/参与）的换队请求。
   */
  isActiveParticipant(sid: string): boolean {
    const idx = this.playerSidToIndex.get(sid);
    return idx !== undefined && this.team[idx] !== 0 && this.deadOrder[idx] === 0;
  }

  /**
   * 标记玩家掉线：只记录时间戳，不投降、不清队列、不移除 watching；
   * 已排队操作在宽限期内继续正常执行。
   */
  markDisconnected(sid: string): boolean {
    if (!this.enableAfkSurrender) {
      return false;
    }
    const id = this.playerSidToIndex.get(sid);
    if (typeof id === 'undefined') {
      return false;
    }
    if (this.team[id] === 0 || this.pstat[id] === LEFT_GAME) {
      return false;
    }
    this.disconnectedAt[id] = Date.now();
    return true;
  }

  /**
   * 按用户名查找仍在参赛（team!==0 且未出局）的玩家，返回其当前 sid。
   * 不要求已标记断线，以覆盖顶号时新连接的 join_game_room 先于
   * 旧 socket 的 disconnect 事件到达的竞态。
   */
  findPlayerSidByName(username: string): string | null {
    for (let i = 0; i < this.playerSids.length; i += 1) {
      if (this.names[i] === username && this.team[i] !== 0 && this.pstat[i] !== LEFT_GAME) {
        return this.playerSids[i];
      }
    }
    return null;
  }

  /**
   * 按玩家序号取当前 sid（断线重连换绑后随动），
   * 供对局外服务层做连接级的实时帧装饰（如 [AI] 身份标识）。
   */
  playerSidAt(index: number): string | null {
    return index >= 0 && index < this.playerSids.length ? this.playerSids[index] : null;
  }

  /**
   * 断线重连换绑：把玩家的 sid/client_id（md5(sid)）换到新 socket，
   * 清空操作队列（客户端 route 已丢，避免幽灵操作）、重置 AFK 计时，
   * 并补发 init_map + 全量视野帧让客户端恢复画面。
   */
  rebindPlayer(oldSid: string, newSid: string): boolean {
    const id = this.playerSidToIndex.get(oldSid);
    if (typeof id === 'undefined') {
      return false;
    }
    this.spectatorSnapshotLast.delete(oldSid);
    this.spectatorSnapshotLast.delete(newSid);
    this.playerSidToIndex.delete(oldSid);
    this.playerSidToIndex.set(newSid, id);
    this.playerSids[id] = newSid;
    this.playerIds[id] = this.md5(newSid);
    // 观战视角偏好随 sid 换绑迁移（观战席/已战败玩家重连后保留所选视角）。
    const requestedPovTeam = this.spectatorViewTeams.get(oldSid) ?? 0;
    if (requestedPovTeam > 0) {
      this.spectatorViewTeams.delete(oldSid);
      this.spectatorViewTeams.set(newSid, requestedPovTeam);
    }
    const povTeam = this.fogVision && this.isTeamAlive(requestedPovTeam) ? requestedPovTeam : 0;
    this.disconnectedAt[id] = null;
    this.watching[id] = true;
    this.afkLastMoveTurn[id] = this.turn;
    this.afkLastMoveAt[id] = Date.now();
    this.pmove[id].length = 0;
    this.sendInitMap(newSid, id);
    // 换绑后补发全量帧：保留观战席/已战败玩家已选的观战视角；同时把 diff 基线
    // 对齐到本次补发的快照（客户端 init_map 已重置棋盘，后续 diff 以此为准）。
    const snapshot = this.buildSnapshotFor(id, povTeam);
    this.playerSnapshotLast[id] = snapshot;
    this.update(newSid, this.fullFrameFromSnapshot(snapshot, false));
    return true;
  }

  /**
   * 宽限期到期：仍以旧 sid 登记断线的玩家以「挂机」原因投降（复用挂机投降路径）。
   * 已重连（sid 已换绑或时间戳已清除）时返回 false，天然幂等；
   * 宽限期内已被对手击杀（LEFT_GAME）时不再重复投降，但仍返回 true 以便调用方完成离开清理。
   */
  expireDisconnect(sid: string): boolean {
    if (!this.enableAfkSurrender) {
      return false;
    }
    const id = this.playerSidToIndex.get(sid);
    if (typeof id === 'undefined' || this.disconnectedAt[id] === null) {
      return false;
    }
    this.disconnectedAt[id] = null;
    if (this.applySurrenderByIndex(id, 'disconnect_timeout')) {
      this.sendSystemMessage(`${this.names[id]} 掉线超过宽限期，自动投降并转为观战。`);
      this.scheduleImmediateTick();
    }
    return true;
  }

  sendMessage(sid: string, data: { text: string; team: boolean }): boolean {
    const id = this.playerSidToIndex.get(sid);
    if (typeof id === 'undefined') {
      return false;
    }
    const text = data.text.trim();
    if (text.length === 0) {
      return false;
    }
    const uid = this.names[id];
    if (data.team) {
      for (let i = 0; i < this.playerSids.length; i += 1) {
        if (this.team[i] === this.team[id]) {
          this.chatMessage(this.playerSids[i], 'sid', uid, id + 1, text, true);
        }
      }
      return true;
    }

    this.chatMessage(this.gid, 'room', uid, id + 1, text);
    return true;
  }

  private sendSystemMessage(text: string): void {
    this.chatMessage(this.gid, 'room', '', 0, text);
  }

  private markEliminated(playerIndex: number): void {
    if (this.pstat[playerIndex] !== LEFT_GAME) {
      this.pstat[playerIndex] = LEFT_GAME;
      this.deadCount += 1;
      this.deadOrder[playerIndex] = this.deadCount;
    }
    this.spec[playerIndex] = true;
  }

  /**
   * 拆除一名玩家的全部锚点（主城/指挥所降级为普通格），并将其所有领土
   * 打入孤军状态（标记 isolated、isolatedAge=1）。尚未 isolated 的格子
   * 施加与断链相同的减半惩罚（1 兵特例保持为 1），减半后兵力归零的格子
   * 变为中立；此前断链时已 isolated（已减半过）的格子不再重复减半。
   * 之后按既有孤军规则自然衰减至中立。
   */
  private teardownEmpire(victim: number): void {
    for (let i = 0; i < this.n; i += 1) {
      for (let j = 0; j < this.m; j += 1) {
        if (this.owner[i][j] === victim) {
          if (this.gridType[i][j] === -1 || this.gridType[i][j] === -2) {
            this.gridType[i][j] = 0;
          }
          if (!this.isolated[i][j]) {
            this.armyCnt[i][j] = this.armyCnt[i][j] === 1 ? 1 : Math.floor(this.armyCnt[i][j] / 2);
            if (this.armyCnt[i][j] <= 0) {
              this.neutralizeTerritory(i, j);
              continue;
            }
          }
          this.isolated[i][j] = true;
          this.isolatedAge[i][j] = 1;
        }
      }
    }
  }

  /**
   * 败者出局：领土【不】转移给攻击方，全部保持原归属并减半后进入孤军衰减。
   * attacker = 0（系统接管 AFK/掉线）走同一代码路径，不再特殊处理。
   */
  private kill(attacker: number, victim: number): void {
    this.teardownEmpire(victim);

    this.markEliminated(victim - 1);

    if (attacker > 0 && victim > 0) {
      this.recentKills[this.md5(this.playerSids[victim - 1])] = this.names[attacker - 1];
      this.sendSystemMessage(`${this.names[attacker - 1]} 攻陷了 ${this.names[victim - 1]} 的主城。`);
    } else if (victim > 0) {
      this.recentKills[this.md5(this.playerSids[victim - 1])] = '系统';
    }
  }

  private countCrowns(ownerId: number): number {
    let count = 0;
    for (let i = 0; i < this.n; i += 1) {
      for (let j = 0; j < this.m; j += 1) {
        if (this.gridType[i][j] === -2 && this.owner[i][j] === ownerId) {
          count += 1;
        }
      }
    }
    return count;
  }

  private chkMove(x: number, y: number, dx: number, dy: number, p: number): boolean {
    return (
      this.chkxy(x, y) &&
      this.chkxy(dx, dy) &&
      Math.abs(x - dx) + Math.abs(y - dy) === 1 &&
      this.owner[x][y] === p + 1 &&
      !this.isolated[x][y] &&
      this.armyCnt[x][y] > 0 &&
      this.gridType[dx][dy] !== 1
    );
  }

  /**
   * 智能分兵：B 为其他三个方向上所有非己方相邻格的可动兵力（兵力 - 1）总和，
   * 保留 = B + 1，理论推出 = max(0, A - B - 1)。本次目标格不参与保留计算。
   * 半兵取理论推出减半取整；全冲只保留 1 兵。推出量物理上限为 A - 1。
   */
  private computePush(x: number, y: number, dx: number, dy: number, mode: MoveMode): number {
    const total = this.armyCnt[x][y];
    const cap = Math.max(0, total - 1);
    if (mode === 2) {
      return cap;
    }

    let defense = 0;
    for (let d = 0; d < 4; d += 1) {
      const nx = x + MOVE_DX[d];
      const ny = y + MOVE_DY[d];
      if (nx === dx && ny === dy) {
        continue;
      }
      if (!this.chkxy(nx, ny) || this.gridType[nx][ny] === 1) {
        continue;
      }
      const neighborOwner = this.owner[nx][ny];
      if (neighborOwner > 0 && this.team[neighborOwner - 1] === this.team[this.owner[x][y] - 1]) {
        continue;
      }
      defense += this.armyCnt[nx][ny] - 1;
    }

    const theoretical = Math.max(0, total - defense - 1);
    const push = mode === 1 ? Math.floor(theoretical / 2) : theoretical;
    return Math.min(push, cap);
  }

  /**
   * 结算一次推兵。返回 true 表示产生了实际效果；
   * 推出 0 兵时推兵无效，不产生任何状态变化。
   * 攻击兵力严格大于防守兵力才占领；未严格大于（含相等）时进攻失败但双方
   * 结算损耗：进攻方损失全部推出兵力，防守方减去等量兵力（最低到 0，
   * 不变更归属、不摧毁建筑）。
   */
  private attack(x: number, y: number, dx: number, dy: number, mode: MoveMode): boolean {
    const cnt = this.computePush(x, y, dx, dy, mode);
    if (cnt <= 0) {
      return false;
    }

    const attacker = this.owner[x][y];
    const defender = this.owner[dx][dy];

    if (this.isolated[dx][dy] && defender > 0 && this.team[defender - 1] === this.team[attacker - 1]) {
      // 接收新兵后，本次孤军周期不再享有重连翻倍（含自有及存活/已故队友）。
      this.isolatedReinforced[dx][dy] = true;
    }

    if (defender === attacker) {
      this.armyCnt[x][y] -= cnt;
      this.armyCnt[dx][dy] += cnt;
      return true;
    }

    if (defender > 0 && this.team[defender - 1] === this.team[attacker - 1]) {
      this.armyCnt[x][y] -= cnt;
      this.armyCnt[dx][dy] += cnt;
      if (
        this.gridType[dx][dy] !== -2 ||
        (this.pstat[defender - 1] !== LEFT_GAME && this.countCrowns(defender) >= 2)
      ) {
        this.owner[dx][dy] = attacker;
      }
      return true;
    }

    if (cnt <= this.armyCnt[dx][dy]) {
      // 进攻失败但双方互损：进攻方损失全部推出兵力，防守方减去等量兵力（最低到 0）。
      this.armyCnt[x][y] -= cnt;
      this.armyCnt[dx][dy] -= cnt;
      return true;
    }

    // 攻击成功：防守兵力全灭，新兵力 = 推出兵力 − 防守兵力；建筑被摧毁。
    const wasCrown = this.gridType[dx][dy] === -2;
    const defense = this.armyCnt[dx][dy];
    this.armyCnt[x][y] -= cnt;
    if (defender > 0) {
      this.fogVision?.observeTerritoryLoss(dx * this.m + dy, defender, attacker);
    }
    if (this.gridType[dx][dy] === -1 || wasCrown) {
      this.gridType[dx][dy] = 0;
    }
    this.owner[dx][dy] = attacker;
    this.armyCnt[dx][dy] = cnt - defense;
    this.isolated[dx][dy] = false;
    this.isolatedAge[dx][dy] = 0;
    this.isolatedReinforced[dx][dy] = false;

    if (wasCrown && defender > 0 && this.countCrowns(defender) === 0) {
      // 敌方最后一座主城被占领：立即出局，剩余领土全部沦为孤军（见 kill）。
      this.kill(attacker, defender);
    }
    return true;
  }

  /**
   * X 建指挥所：己方、正常状态、普通地块、兵力 >= 50。
   * 正常状态即已连通己方任意主城或指挥所。
   */
  private chkBuildCity(x: number, y: number, p: number): boolean {
    return (
      this.chkxy(x, y) &&
      this.owner[x][y] === p + 1 &&
      !this.isolated[x][y] &&
      this.gridType[x][y] === 0 &&
      this.armyCnt[x][y] >= BUILD_COST
    );
  }

  /**
   * C 升级主城：己方、正常状态的指挥所、兵力 >= 50。
   */
  private chkUpgradeCrown(x: number, y: number, p: number): boolean {
    return (
      this.chkxy(x, y) &&
      this.owner[x][y] === p + 1 &&
      !this.isolated[x][y] &&
      this.gridType[x][y] === -1 &&
      this.armyCnt[x][y] >= BUILD_COST
    );
  }

  private neutralizeTerritory(row: number, col: number): void {
    this.fogVision?.observeTerritoryLoss(row * this.m + col, this.owner[row][col], null);
    this.owner[row][col] = 0;
    this.armyCnt[row][col] = 0;
    this.isolated[row][col] = false;
    this.isolatedAge[row][col] = 0;
    this.isolatedReinforced[row][col] = false;
  }

  private applyIsolatedDecay(x: number, y: number): void {
    const current = this.armyCnt[x][y];
    const decay = Math.max(1, Math.ceil(current * ISOLATED_DECAY_RATIO));
    if (current - decay <= 0) {
      this.neutralizeTerritory(x, y);
      if (this.gridType[x][y] === -1 || this.gridType[x][y] === -2) {
        this.gridType[x][y] = 0;
      }
      return;
    }
    this.armyCnt[x][y] = current - decay;
  }

  /**
   * 重算全部玩家的领土连通，并处理断链减半、孤军衰减、重连翻倍的即时状态转移。
   * 连通按【队伍】计算：以队内任意存活成员的主城/指挥所为锚点，经由队内存活成员
   * 的格子四方向连通——只要整支队伍在某一块里还握有任意一座主城/指挥所，
   * 该块内全队领土都保持正常可操控。已出局玩家的领土不参与连通（kill/投降时已
   * 强制打入孤军），继续衰减直至中立。
   * 断裂衰减节奏：断链瞬间减半（1 兵特例保持为 1）后进入 5 回合（10 Tick）宽限期，
   * 宽限期内只快速闪烁不衰减；第 11 Tick 起每回合（2 Tick）执行一次 5% 衰减。
   */
  private isAliveTeamMember(ownerId: number, teamId: number): boolean {
    return this.team[ownerId - 1] === teamId && this.pstat[ownerId - 1] !== LEFT_GAME;
  }

  private applyConnectivity(): void {
    const connected: Grid<boolean> = Array.from({ length: this.n }, () =>
      Array.from({ length: this.m }, () => false),
    );

    const visitQueue: number[] = [];
    const processedTeams = new Set<number>();
    for (let p = 0; p < this.playerSids.length; p += 1) {
      if (this.pstat[p] === LEFT_GAME) {
        continue;
      }
      const teamId = this.team[p];
      if (processedTeams.has(teamId)) {
        continue;
      }
      processedTeams.add(teamId);
      visitQueue.length = 0;
      for (let i = 0; i < this.n; i += 1) {
        for (let j = 0; j < this.m; j += 1) {
          const tile = this.gridType[i][j];
          const ownerId = this.owner[i][j];
          if (ownerId > 0 && (tile === -2 || tile === -1) && this.isAliveTeamMember(ownerId, teamId)) {
            connected[i][j] = true;
            visitQueue.push(i * this.m + j);
          }
        }
      }

      let head = 0;
      while (head < visitQueue.length) {
        const index = visitQueue[head];
        head += 1;
        const x = Math.floor(index / this.m);
        const y = index % this.m;
        for (let d = 0; d < 4; d += 1) {
          const nx = x + MOVE_DX[d];
          const ny = y + MOVE_DY[d];
          if (!this.chkxy(nx, ny) || connected[nx][ny]) {
            continue;
          }
          const nOwner = this.owner[nx][ny];
          if (nOwner <= 0 || !this.isAliveTeamMember(nOwner, teamId) || this.gridType[nx][ny] === 1) {
            continue;
          }
          connected[nx][ny] = true;
          visitQueue.push(nx * this.m + ny);
        }
      }
    }

    for (let i = 0; i < this.n; i += 1) {
      for (let j = 0; j < this.m; j += 1) {
        const ownerId = this.owner[i][j];
        if (ownerId <= 0) {
          this.isolated[i][j] = false;
          this.isolatedAge[i][j] = 0;
          this.isolatedReinforced[i][j] = false;
          continue;
        }

        const wasIsolated = this.isolated[i][j];
        if (connected[i][j]) {
          if (wasIsolated) {
            // 仅未接兵且兵力大于 1 的孤军恢复翻倍；接兵标记在本次重连后清除。
            if (this.armyCnt[i][j] > 1 && !this.isolatedReinforced[i][j]) this.armyCnt[i][j] *= 2;
            this.isolated[i][j] = false;
            this.isolatedAge[i][j] = 0;
            this.isolatedReinforced[i][j] = false;
          }
          continue;
        }

        if (!wasIsolated) {
          this.isolatedReinforced[i][j] = false;
          // 新断链：立即减半（1 兵特例保持为 1），随后进入宽限期，本 Tick 不衰减。
          this.isolated[i][j] = true;
          this.isolatedAge[i][j] = 1;
          this.armyCnt[i][j] = this.armyCnt[i][j] === 1 ? 1 : Math.floor(this.armyCnt[i][j] / 2);
          if (this.armyCnt[i][j] <= 0) {
            this.neutralizeTerritory(i, j);
          }
          continue;
        }

        // 孤军衰减：前 10 Tick（5 回合）为宽限期，只闪烁不衰减；
        // 第 11 Tick 起每回合（每 2 Tick）执行一次 5% 衰减。
        this.isolatedAge[i][j] += 1;
        if (this.isolatedAge[i][j] > ISOLATED_GRACE_TICKS && this.isolatedAge[i][j] % 2 === 1) {
          this.applyIsolatedDecay(i, j);
        }
      }
    }
  }

  private async gameTick(
    replayAfkSurrenders: number[] = [],
    replayExecuted?: ReadonlySet<number>,
  ): Promise<boolean> {
    const gameEnd = this.advanceTick(replayAfkSurrenders, replayExecuted);
    if (!replayExecuted) {
      this.recordReplayTurnMoves();
      await this.sendMap(gameEnd);
    }
    return gameEnd;
  }

  private advanceTick(replayAfkSurrenders: number[] = [], replayExecuted?: ReadonlySet<number>): boolean {
    this.executedTurnMoves = this.playerSids.map(() => []);
    this.turn += 1;
    const nowMs = Date.now();

    applyTickGrowth({
      turn: this.turn,
      multiLine: this.multiLine,
      n: this.n,
      m: this.m,
      gridType: this.gridType,
      owner: this.owner,
      armyCnt: this.armyCnt,
      isolated: this.isolated,
      simpleCrownOwners: this.simpleCrownOwners,
      noBurstOwners: this.aiDifficulty === 'very_easy' ? this.serverBotSeats : undefined,
      pstat: this.pstat,
      leftGameValue: LEFT_GAME,
    });

    for (let p = 0; p < this.playerSids.length; p += 1) {
      if (this.pstat[p] !== 0) {
        this.pstat[p] = Math.min(this.pstat[p] + 1, LEFT_GAME);
        if (this.pstat[p] === LEFT_GAME - 1) {
          this.kill(0, p + 1);
        }
      }
    }

    const order = Array.from({ length: this.playerSids.length }, (_, i) => i);
    if (this.turn % 2 === 1) {
      order.reverse();
    }

    const movedThisTurn = Array.from({ length: this.playerSids.length }, () => false);
    for (const p of order) {
      if (this.pstat[p] === LEFT_GAME) {
        continue;
      }
      if (this.multiLine) {
        // 全局队列并行（issue #107）：把大队列中的移动指令看作有向边，
        // 每 Tick 所有入度为 0 的头部指令各执行一步（失效即丢弃）；
        // 建造指令在其格子不再是任何待发移动指令的出发格时尝试执行。
        // 空队列不消耗 Tick——只有一条指令链时节奏与单线完全一致。
        const queue = this.pmove[p];
        const moveTargets = new Set(queue.filter((op) => op.kind === 'm').map((op) => `${op.dx},${op.dy}`));
        const blockedStarts = new Set(queue.filter((op) => op.kind === 'm').map((op) => `${op.x},${op.y}`));
        // 环检测（issue #121）：拓扑剥离后仍有剩余的移动指令即成环（如 A→B、B→A
        // 互为目标），其入度永不为 0 会死锁。每 Tick 按入队序（seq 最小）强制
        // 尝试一条成环节点打破死锁——执行成功则环被拆开，失效则正常丢弃。
        const peeled = new Set<number>();
        let peeling = true;
        while (peeling) {
          peeling = false;
          const liveTargets = new Set(
            queue
              .filter((op): op is Extract<QueuedOp, { kind: 'm' }> => op.kind === 'm' && !peeled.has(op.seq))
              .map((op) => `${op.dx},${op.dy}`),
          );
          for (const op of queue) {
            if (op.kind !== 'm' || peeled.has(op.seq)) continue;
            if (!liveTargets.has(`${op.x},${op.y}`)) {
              peeled.add(op.seq);
              peeling = true;
            }
          }
        }
        const cycledOp = queue.find((op) => op.kind === 'm' && !peeled.has(op.seq));
        const forcedSeq = cycledOp ? cycledOp.seq : -1;
        const removed: number[] = [];
        for (const op of [...queue]) {
          const key = `${op.x},${op.y}`;
          const eligible =
            replayExecuted?.has(p) ||
            (op.kind === 'm' ? !moveTargets.has(key) || op.seq === forcedSeq : !blockedStarts.has(key));
          if (!eligible) continue;
          const ok =
            op.kind === 'm'
              ? this.chkMove(op.x, op.y, op.dx, op.dy, p) && this.attack(op.x, op.y, op.dx, op.dy, op.mode)
              : op.kind === 'b'
                ? this.chkBuildCity(op.x, op.y, p) &&
                  ((this.armyCnt[op.x][op.y] -= BUILD_COST), (this.gridType[op.x][op.y] = -1), true)
                : this.chkUpgradeCrown(op.x, op.y, p) &&
                  ((this.armyCnt[op.x][op.y] -= BUILD_COST), (this.gridType[op.x][op.y] = -2), true);
          removed.push(op.seq);
          if (ok) {
            this.lstMove[p] = op;
            this.executedTurnMoves[p].push(op);
            movedThisTurn[p] = true;
          }
        }
        this.pmove[p] = queue.filter((op) => !removed.includes(op.seq));
        this.lstMoves[p] = removed;
      } else {
        // 单线串行（旧协议语义）：每 Tick 每玩家只从大队列头部依次弹出指令，
        // 丢弃失效指令，直到成功执行第一条有效指令为止；本 Tick 不再执行后续
        // 指令。所有被摘除指令（执行 + 丢弃）的 seq 全部进 lstMoves[p] 下发，
        // 保证客户端按 seq 摘除本地镜像后箭头/建造标志同步不错乱。
        const queue = this.pmove[p];
        const removed: number[] = [];
        while (queue.length > 0) {
          const op = queue[0];
          let ok = false;
          if (op.kind === 'm') {
            ok = this.chkMove(op.x, op.y, op.dx, op.dy, p) && this.attack(op.x, op.y, op.dx, op.dy, op.mode);
          } else if (op.kind === 'b') {
            ok =
              this.chkBuildCity(op.x, op.y, p) &&
              ((this.armyCnt[op.x][op.y] -= BUILD_COST), (this.gridType[op.x][op.y] = -1), true);
          } else {
            ok =
              this.chkUpgradeCrown(op.x, op.y, p) &&
              ((this.armyCnt[op.x][op.y] -= BUILD_COST), (this.gridType[op.x][op.y] = -2), true);
          }
          removed.push(op.seq);
          queue.shift();
          if (ok) {
            this.lstMove[p] = op;
            this.executedTurnMoves[p].push(op);
            movedThisTurn[p] = true;
            break;
          }
        }
        this.lstMoves[p] = removed;
      }
    }

    this.applyConnectivity();

    for (let p = 0; p < movedThisTurn.length; p += 1) {
      if (!movedThisTurn[p]) {
        continue;
      }
      this.afkLastMoveTurn[p] = this.turn;
      this.afkLastMoveAt[p] = nowMs;
    }
    // Recorded AFK events occur after moves/connectivity, just like the live check.
    for (const player of replayAfkSurrenders) {
      if (!this.applySurrenderByIndex(player, 'afk')) {
        throw new Error(`回放不兼容：玩家 ${player + 1} 无法在 Tick ${this.turn} 挂机投降。`);
      }
    }
    this.applyAfkSurrender(nowMs);

    const aliveTeams: Record<number, true> = {};
    for (const p of order) {
      if (this.pstat[p] !== LEFT_GAME) {
        aliveTeams[this.team[p]] = true;
      }
    }

    const gameEnd = Object.keys(aliveTeams).length <= 1;
    this.advanceVision();
    return gameEnd;
  }

  leaveGame(sid: string): void {
    const id = this.playerSidToIndex.get(sid);
    if (typeof id === 'undefined') {
      return;
    }
    this.applySurrenderByIndex(id, 'leave');
    this.pmove[id].length = 0;
    this.watching[id] = false;
    this.sendSystemMessage(`${this.names[id]} 离开了游戏。`);
    this.scheduleImmediateTick();
  }

  surrender(sid: string): void {
    const id = this.playerSidToIndex.get(sid);
    if (typeof id === 'undefined') {
      return;
    }
    const changed = this.applySurrenderByIndex(id, 'manual_surrender');
    if (!changed) {
      return;
    }
    this.sendSystemMessage(`${this.names[id]} 投降并转为观战。`);
    this.scheduleImmediateTick();
  }

  private applyAfkSurrender(nowMs: number): void {
    if (!this.enableAfkSurrender) {
      return;
    }
    for (let p = 0; p < this.playerSids.length; p += 1) {
      // 掉线宽限期内的玩家不参与 AFK 判定（由 expireDisconnect 单独处理超时）。
      if (this.team[p] === 0 || this.pstat[p] === LEFT_GAME || this.disconnectedAt[p] !== null) {
        continue;
      }
      const idleTurns = this.turn - this.afkLastMoveTurn[p];
      const idleMs = nowMs - this.afkLastMoveAt[p];
      if (idleTurns < AFK_MIN_TURNS || idleMs < AFK_MIN_MS) {
        continue;
      }
      if (!this.applySurrenderByIndex(p, 'afk')) {
        continue;
      }
      this.sendSystemMessage(`${this.names[p]} 因挂机自动投降并转为观战。`);
    }
  }

  /**
   * 投降 = 立即放弃所有控制权：
   * - 若队伍内还有其他存活成员，全部领土（含兵力）转移给编号最小的存活队友，
   *   主城降级为指挥所（哨所）；
   * - 否则（FFA 或队伍已无其他存活成员），主城与所有指挥所被拆除为普通空地，
   *   领土减半后打入孤军，进入自然衰减流程。
   */
  private applySurrenderByIndex(playerIndex: number, cause: GameDisciplineCause): boolean {
    if (this.pstat[playerIndex] === LEFT_GAME) {
      return false;
    }
    this.surrenders.push([this.turn, playerIndex, cause === 'afk' ? 0 : 1]);
    const heir = this.findSurrenderHeir(playerIndex);
    if (heir >= 0) {
      this.transferEmpire(playerIndex + 1, heir + 1);
    } else {
      this.teardownEmpire(playerIndex + 1);
    }
    this.markEliminated(playerIndex);
    this.fullVision = null;
    this.fogVision?.invalidateSnapshots();
    this.recentKills[this.md5(this.playerSids[playerIndex])] =
      cause === 'afk' || cause === 'disconnect_timeout' ? '挂机' : '投降';
    this.pmove[playerIndex].length = 0;
    this.disciplineEvent({
      gameId: this.gid,
      username: this.names[playerIndex],
      cause,
      turn: this.turn,
      elapsedMs: Date.now() - this.startAt,
      occurredAt: Date.now(),
      playerCount: this.playerSids.length,
    });
    return true;
  }

  private findSurrenderHeir(playerIndex: number): number {
    const teamId = this.team[playerIndex];
    for (let p = 0; p < this.playerSids.length; p += 1) {
      if (p !== playerIndex && this.team[p] === teamId && this.pstat[p] !== LEFT_GAME) {
        return p;
      }
    }
    return -1;
  }

  private transferEmpire(fromOwner: number, toOwner: number): void {
    for (let i = 0; i < this.n; i += 1) {
      for (let j = 0; j < this.m; j += 1) {
        if (this.owner[i][j] !== fromOwner) {
          continue;
        }
        this.owner[i][j] = toOwner;
        if (this.gridType[i][j] === -2) {
          this.gridType[i][j] = -1;
        }
      }
    }
  }

  private scheduleImmediateTick(): void {
    if (!this.tickTimer) {
      return;
    }
    clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      void this.tickOnce();
    }, 10);
  }

  private async saveHistory(): Promise<string> {
    const replayId = await this.replayStore.saveReplay(
      {
        version: REPLAY_OPS_VERSION,
        meta: this.replayMeta,
        total_turns: this.turn,
        player_ops: this.replayOps,
        rows: this.n,
        cols: this.m,
        state_crc: stateCrc(this.buildReplayFrame(true)),
        surrenders: this.surrenders,
      },
      {
        rank: this.buildFinalRank(),
        teams: this.buildFinalRankTeams(),
        turn: Math.floor(this.turn / 2),
      },
    );
    return replayId;
  }

  private finishGame(endMessage?: string): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (endMessage) {
      this.sendSystemMessage(endMessage);
    } else {
      let winners = '';
      for (let p = 0; p < this.playerSids.length; p += 1) {
        if (this.pstat[p] !== LEFT_GAME) {
          winners += winners.length > 0 ? `,${this.names[p]}` : this.names[p];
        }
      }
      if (winners.length > 0) {
        this.sendSystemMessage(`${winners} 获胜。`);
      } else {
        this.sendSystemMessage('本局结束，无人获胜。');
      }
    }
    this.endGame(this.gid, this.buildGameResult());
  }

  /**
   * 部署更新宽限期清算：立即停表，以当前战况按正常终局路径结束对局——
   * sendMap(true) 广播终局帧并存档回放（名次取 buildFinalRank 当前排行榜），
   * finishGame 经 endGame 回调完成 rating 结算与房间清理。幂等。
   */
  async forceFinish(endMessage: string): Promise<void> {
    if (this.finished || !this.tickTimer) {
      return;
    }
    clearTimeout(this.tickTimer);
    this.tickTimer = null;
    await this.sendMap(true);
    // 期间若有在途 Tick 已自然终局，finishGame 内的 finished 守卫保证只结算一次。
    this.finishGame(endMessage);
  }
}

export type { Move, QueuedOp, QueuedOpKind };
