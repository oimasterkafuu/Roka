import { GameEngine } from '../game-engine';
import type { QueuedOp, TutorialBoard } from '../game-engine';
import type { FogMode, GameConfig, ReplayExecutedOp } from '../types';
import type { Tile } from '../map/map-core';

export { GameEngine } from '../game-engine';
export { BURST_START_TURN, BURST_END_TURN } from './tick-growth';

export const ROWS = 7;
export const COLS = 11;
export const FOG_MODES = ['normal', 'explored', 'visible'] as const;

type Cell = [row: number, col: number, owner: number, terrain: Tile, army: number];
type Setup = { cells: Cell[]; multiLine?: boolean; teams?: number[] };

const home: Cell = [3, 1, 1, -2, 80];
const rival: Cell = [3, 9, 2, -2, 12];
const mountain: Cell = [2, 1, 0, 1, 0];
const swamp: Cell = [4, 2, 0, 2, 0];
const bridge: Cell = [3, 5, 2, 0, 17];
const outpost: Cell = [3, 4, 2, 0, 30];
const crossfire: Cell[] = [
  [2, 5, 1, 0, 12],
  [2, 4, 1, -1, 5],
  [4, 5, 1, 0, 12],
  [4, 4, 1, -1, 5],
  outpost,
  bridge,
  [3, 6, 2, 0, 2],
  [3, 7, 2, 0, 2],
  [3, 8, 2, 0, 2],
];

export const setups = {
  camera: { cells: [home, rival, mountain, swamp] },
  orders: { cells: [home, rival, mountain, swamp, [2, 3, 0, 0, 11]] },
  groups: {
    multiLine: true,
    cells: [home, rival, [5, 1, 1, -2, 35], [3, 2, 1, 0, 12], [5, 2, 1, 0, 12], mountain, swamp],
  },
  intercept: { multiLine: true, cells: [home, rival, ...crossfire] },
  build: {
    cells: [home, rival, [3, 2, 1, 0, 105], [3, 3, 1, 0, 110], [3, 4, 1, 0, 20], [3, 5, 0, 0, 4], swamp],
  },
  supply: {
    cells: [
      home,
      rival,
      [3, 2, 1, 0, 60],
      [3, 3, 1, 0, 3],
      [3, 4, 1, 0, 40],
      [3, 5, 1, 0, 20],
      [2, 3, 2, 0, 20],
      [1, 3, 2, -1, 20],
      [5, 6, 1, -1, 20],
      [5, 5, 1, 0, 20],
    ],
  },
  fog: {
    teams: [1, 2, 1],
    cells: [
      [3, 0, 1, -2, 30],
      rival,
      [3, 1, 1, 0, 60],
      [3, 2, 1, 0, 2],
      [3, 3, 1, 0, 16],
      [3, 4, 1, 0, 16],
      [3, 5, 2, -1, 60],
      [2, 2, 2, 0, 15],
      [1, 2, 2, -1, 15],
      [0, 10, 3, -2, 20],
      [0, 5, 0, 1, 0],
      [6, 6, 0, 2, 0],
    ],
  },
  campaign: {
    multiLine: true,
    cells: [
      [3, 1, 1, -2, 85],
      [3, 9, 2, -2, 19],
      ...crossfire,
      [3, 2, 1, 0, 80],
      [3, 3, 0, 0, 4],
      [4, 1, 2, 0, 12],
      [5, 1, 2, -1, 10],
      mountain,
      swamp,
    ],
  },
  free: { multiLine: true, cells: [home, rival, ...crossfire, mountain, swamp] },
} satisfies Record<string, Setup>;

type Scenario = keyof typeof setups;

function grid<T>(value: T): T[][] {
  return Array.from({ length: ROWS }, () => Array<T>(COLS).fill(value));
}

export function boardFor(scenario: Scenario): TutorialBoard {
  const board = { gridType: grid<Tile>(0), owner: grid(0), armyCnt: grid(0) };
  for (const [row, col, owner, terrain, army] of setups[scenario].cells) {
    board.gridType[row][col] = terrain;
    board.owner[row][col] = owner;
    board.armyCnt[row][col] = army;
  }
  return board;
}

export function configFor(scenario: Scenario, fogMode: FogMode): GameConfig {
  const setup: Setup = setups[scenario];
  return {
    width_ratio: 0.3,
    height_ratio: 0.3,
    city_ratio: 0.5,
    mountain_ratio: 0.12,
    swamp_ratio: 0.08,
    speed: 1,
    allow_team: Boolean(setup.teams),
    fog_mode: fogMode,
    ai_difficulty: 'normal',
    multi_line: setup.multiLine ?? false,
    map_token: 'interactive-tutorial',
    map_mode: 'random',
    map_region: 'china',
    map_size: 'normal',
    player_names: setup.teams ? ['你', '对手', '队友'] : ['你', '对手'],
    player_teams: setup.teams ?? [1, 2],
    server_bot_seats: [],
  };
}

export class TutorialSandbox {
  private constructor(private readonly engines: Map<FogMode, GameEngine>) {}

  static async create(scenario: Scenario): Promise<TutorialSandbox> {
    const modes: readonly FogMode[] = scenario === 'fog' ? FOG_MODES : ['visible'];
    const board = boardFor(scenario);
    const engines = await Promise.all(
      modes.map(
        async (mode) => [mode, await GameEngine.createTutorial(configFor(scenario, mode), board)] as const,
      ),
    );
    return new TutorialSandbox(new Map(engines));
  }

  enqueue(operation: ReplayExecutedOp, seat = '1'): void {
    for (const engine of this.engines.values()) {
      if (operation.kind === 'm')
        engine.addMove(seat, operation.x, operation.y, operation.dx, operation.dy, operation.mode);
      else engine.addBuild(seat, operation.x, operation.y, operation.kind);
    }
  }

  editQueue(clear: boolean): void {
    for (const engine of this.engines.values()) {
      if (clear) engine.clearQueue('1');
      else engine.popQueue('1');
    }
  }

  queue(): QueuedOp[] {
    return this.engines.get('visible')!.queueForTutorial();
  }

  frame(mode: FogMode = 'visible', team = 1) {
    return this.engines.get(mode)!.frameForTutorial(team);
  }

  step() {
    let result: ReturnType<GameEngine['stepForTutorial']>;
    for (const engine of this.engines.values()) result = engine.stepForTutorial();
    return result!;
  }
}
