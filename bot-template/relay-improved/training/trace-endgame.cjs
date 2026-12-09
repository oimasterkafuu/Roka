'use strict';

// One-game tracer for the endgame study (diagnostics only).
//
// Plays a single 1v1 with the fixed matrix scope (random / standard / single
// line, fog on or off) and writes one JSON row per tick with the ground-truth
// engine state, plus every order each seat emitted on that frame.
//
//   SEED=relay-improved-baseline-1 SEAT=0 OPPONENT=anti FOG=0 \
//     node bot-template/relay-improved/training/trace-endgame.cjs
//
// TRACE_OUT writes the JSONL (default data/scratch/endgame-trace-<seed>-<seat>.jsonl).
// CELLS=0 drops the per-tile dumps and keeps only the aggregate row.
const { EventEmitter } = require('node:events');
const { mock } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { GameEngine } = require('../../../dist/game-engine');
const { resolveMapSizeRatioByPlayers } = require('../../../dist/map/map-size');
const { FIXED_SWAMP_RATIO } = require('../../../dist/server/lobby-service');

const entries = {
  self: () => require(path.resolve(__dirname, process.env.SELF_ENTRY || '../strategy')),
  relay: () => require(path.resolve(__dirname, '../../relay-bot/strategy')),
  anti: () => require(path.resolve(__dirname, '../../anti-human-bot/server-bot')),
  apex: () => require(path.resolve(__dirname, '../../apex-bot/strategy')),
};

async function main() {
  const seed = process.env.SEED;
  if (!seed) throw new Error('SEED is required');
  const seat = Number(process.env.SEAT || 0);
  const limit = Number(process.env.TICKS || 1000);
  const opponentKey = process.env.OPPONENT || 'anti';
  const map = process.env.MAP || 'random';
  const large = process.env.LARGE === '1';
  const fog = process.env.FOG !== '0';
  const multi = process.env.MULTI === '1';
  const withCells = process.env.CELLS !== '0';
  const selfName = 'relay-improved';
  const opName = `relay-${opponentKey}`;
  const out = path.resolve(
    __dirname,
    '../../../',
    process.env.TRACE_OUT || `data/scratch/endgame-trace-${opponentKey}-${seed}-${seat}.jsonl`,
  );

  const lineup = [selfName, opName];
  const names = lineup.map((_, i) => lineup[(i - seat + lineup.length) % lineup.length]);
  const ratio = resolveMapSizeRatioByPlayers(names.length) * (large ? 2 : 1);
  const flags = { multi_line: multi, fog_mode: fog ? 'normal' : 'visible' };
  const ids = names.map((_, i) => 'seat' + (i + 1));
  const sockets = ids.map(() => new EventEmitter());
  const handles = [];
  let engine, lastFrame;
  let frameOrders = [];
  const lines = [];
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  try {
    for (const [index, socket] of sockets.entries()) {
      const id = ids[index];
      socket.id = id;
      socket.connected = true;
      socket.on('attack', ({ x, y, dx, dy, mode }) => {
        frameOrders.push([index, 'm', x, y, dx, dy, mode]);
        engine.addMove(id, x, y, dx, dy, mode);
      });
      socket.on('build', ({ x, y, op }) => {
        frameOrders.push([index, 'b', x, y, op]);
        engine.addBuild(id, x, y, op);
      });
      socket.on('clear_queue', () => engine.clearQueue(id));
      socket.on('pop_queue', () => engine.popQueue(id));
      socket.on('surrender', () => engine.surrender(id));
      const template = index === seat ? entries.self() : entries[opponentKey]();
      handles.push(
        template.attachStrategy(socket, {
          room: 'arena',
          team: 1,
          autoReady: true,
          actionDelayMs: 0,
          log: () => {},
        }),
      );
      socket.emit('connect');
      socket.emit('set_id', id);
      socket.emit('room_update', {
        ...flags,
        in_game: true,
        speed: 1,
        map_mode: map,
        players: ids.map((sid, i) => ({ sid, uid: names[i], team: 1, ready: true })),
      });
    }
    for (const s of sockets) s.emit('starting', {});
    engine = await GameEngine.create(
      {
        ...flags,
        width_ratio: ratio,
        height_ratio: ratio,
        swamp_ratio: FIXED_SWAMP_RATIO,
        map_token: seed,
        map_mode: map,
        map_size: large ? 'large' : 'normal',
        speed: 1,
        allow_team: false,
        player_names: names,
        player_teams: ids.map((_, i) => i + 1),
      },
      ids,
      ids,
      'arena',
      {
        emitInitMap: (id, init) => sockets[ids.indexOf(id)].emit('init_map', init),
        update(id, frame) {
          lastFrame = frame;
          sockets[ids.indexOf(id)].emit('update', frame);
        },
        md5: (id) => id,
        chatMessage() {},
        endGame() {},
        replayStore: { saveReplay: async () => 'local' },
      },
    );
    await engine.sendMap(false);
    let ended = false;
    let endTick = 0;
    for (let tick = 1; tick <= limit; tick++) {
      frameOrders = [];
      mock.timers.tick(500);
      await new Promise((resolve) => setImmediate(resolve));
      ended = await engine.gameTick();
      const row = {
        t: tick,
        seat,
        self: names[seat],
        board: { n: engine.n, m: engine.m, crown: {}, city: {}, land: {}, army: {}, isolated: {} },
        orders: frameOrders,
        // Orders the engine actually popped for our seat this tick (single line
        // pops one per seat per tick), so an emitted batch is not mistaken for
        // work done.
        executed: engine.executedTurnMoves.map((ops) =>
          ops.map((op) =>
            op.kind === 'm'
              ? ['m', op.x, op.y, op.dx, op.dy, op.mode]
              : [op.kind, op.x, op.y],
          ),
        ),
      };
      for (let p = 0; p < names.length; p++) {
        let land = 0,
          army = 0,
          iso = 0,
          crowns = 0,
          cities = 0;
        for (let i = 0; i < engine.n; i++)
          for (let j = 0; j < engine.m; j++) {
            if (engine.owner[i][j] !== p + 1) continue;
            land += 1;
            army += engine.armyCnt[i][j];
            if (engine.isolated[i][j]) iso += 1;
            if (engine.gridType[i][j] === -2) crowns += 1;
            if (engine.gridType[i][j] === -1) cities += 1;
          }
        row.board.land[p] = land;
        row.board.army[p] = army;
        row.board.isolated[p] = iso;
        row.board.crown[p] = crowns;
        row.board.city[p] = cities;
      }
      if (withCells) {
        const cells = [];
        for (let i = 0; i < engine.n; i++)
          for (let j = 0; j < engine.m; j++)
            if (engine.owner[i][j] > 0)
              cells.push([
                i,
                j,
                engine.owner[i][j] - 1,
                engine.gridType[i][j],
                engine.armyCnt[i][j],
                engine.isolated[i][j] ? 1 : 0,
              ]);
        row.cells = cells;
      }
      lines.push(JSON.stringify(row));
      if (ended) {
        endTick = tick;
        break;
      }
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, lines.join('\n') + '\n');
    const winner = lastFrame.leaderboard.find((p) => !p.dead)?.uid;
    console.log(
      JSON.stringify({ seed, seat, tick: endTick, ended, winner, names, out }),
    );
  } finally {
    handles.forEach((h) => h.stop());
    mock.timers.reset();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
