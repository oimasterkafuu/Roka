'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { GameEngine } = require('../../../dist/game-engine');
const { buildScheduledReplayActions } = require('../../../dist/game-engine/replay-scheduling');
const { decodeRpl } = require('../../../dist/rpl');
const { attachStrategy } = require(
  process.env.RELAY_ENTRY ? path.resolve(process.env.RELAY_ENTRY) : '../strategy',
);

async function main() {
  const replay = await decodeRpl(fs.readFileSync(process.argv[2]));
  await GameEngine.buildReplayFromActions(replay);
  const { meta } = replay;
  const seat = Number(process.argv[3] || 2) - 1;
  const fork = Number(process.argv[4] || 0);
  if (!Number.isSafeInteger(fork) || fork < 0 || fork >= replay.total_turns) throw Error('Invalid fork tick');
  if (
    meta.player_names.length !== 2 ||
    ![0, 1].includes(seat) ||
    replay.surrenders.length ||
    !meta.multi_line
  )
    throw Error('Expected a two-seat multi-line archive without surrender events');
  const enemy = 1 - seat;
  const { scheduledBatches } = buildScheduledReplayActions(replay, replay.rows, replay.cols);
  const socket = new EventEmitter();
  const ids = ['seat1', 'seat2'];
  const handle = attachStrategy(socket, { room: 'arena' });
  const decisionMs = [];
  let engine;
  try {
    socket.on('attack', ({ x, y, dx, dy, mode }) => engine.addMove(ids[seat], x, y, dx, dy, mode));
    socket.on('build', ({ x, y, op }) => engine.addBuild(ids[seat], x, y, op));
    socket.emit('set_id', ids[seat]);
    socket.emit('room_update', { ...meta, in_game: true });
    engine = await GameEngine.create(meta, ids, ids, 'arena', {
      emitInitMap: (id, init) => id === ids[seat] && socket.emit('init_map', init),
      update(id, frame) {
        if (id !== ids[seat]) return;
        const start = performance.now();
        socket.emit('update', frame);
        if (!frame.game_end) decisionMs[frame.turn] = performance.now() - start;
      },
      md5: (id) => id,
      chatMessage() {},
      endGame() {},
      replayStore: { saveReplay: async () => 'local' },
    });
    for (let tick = 1; tick <= fork; tick++) {
      engine.pmove = scheduledBatches.map((schedule) =>
        (schedule.get(tick) ?? []).map((op, index) => ({ ...op, seq: index + 1 })),
      );
      await engine.gameTick([], new Set([0, 1]));
    }
    await engine.sendMap(false);
    for (let tick = fork + 1; tick <= replay.total_turns; tick++) {
      const actions = scheduledBatches[enemy].get(tick) ?? [];
      engine.pmove[enemy] = actions.map((op, index) => ({ ...op, seq: index + 1 }));
      const ended = await engine.gameTick([], new Set([enemy]));
      const frame = engine.buildReplayFrame(ended);
      const row = {
        tick,
        ended,
        executed: engine.executedTurnMoves,
        enemyDropped: actions.length - engine.executedTurnMoves[enemy].length,
        decisionMs: decisionMs[tick - 1],
        grid_type: frame.grid_type,
        isolated: frame.isolated,
        army_cnt: frame.army_cnt,
        leaderboard: frame.leaderboard,
      };
      console.log(JSON.stringify(row));
      if (ended || tick === replay.total_turns) break;
      await engine.sendMap(false);
    }
  } finally {
    handle.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
