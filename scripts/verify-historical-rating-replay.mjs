import { isDeepStrictEqual } from 'node:util';
import { brotliDecompressSync } from 'node:zlib';
import { deserialize } from 'node:v8';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFinalRank, buildFinalRankTeams } from '../dist/game-engine/leaderboard.js';

const engineRevisions = [
  ['d625211', 'ops-v2', '2026-11-22T19:39:32+08:00'],
  ['6d25039', 'ops-v2', '2026-11-26T19:40:11+08:00'],
  ['86d6e2b', 'ops-v2', '2026-11-26T22:45:35+08:00'],
  ['6e693c1', 'ops-v3', '2026-11-26T22:46:03+08:00'],
  ['39656c3', 'ops-v3', '2026-11-27T01:50:44+08:00'],
  ['68548e4', 'ops-v3', '2026-11-27T02:22:11+08:00'],
  ['7250340', 'ops-v3', '2026-11-27T16:28:27+08:00'],
  ['28ac2a8', 'ops-v3', '2026-11-27T23:25:03+08:00'],
  ['32b421c', 'ops-v3', '2026-11-27T23:55:29+08:00'],
  ['7d8331b', 'ops-v3', '2026-11-28T00:25:07+08:00'],
  ['57cdecd', 'ops-v3', '2026-11-28T07:25:23+08:00'],
];

export async function loadHistoricalArchiveVerifier(engineDir, unratedFrom) {
  const engines = await Promise.all(
    engineRevisions.map(async ([revision, version, timestamp]) => ({
      revision,
      version,
      at: Date.parse(timestamp),
      engine: (await import(pathToFileURL(resolve(engineDir, revision, 'engine.cjs')).href)).GameEngine,
    })),
  );
  return async (item, bytes) => {
    let replay;
    try {
      replay = deserialize(brotliDecompressSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }));
    } catch {
      return 'unsupported_archive_format';
    }
    const { meta, player_ops: operations, total_turns: totalTurns } = replay ?? {};
    const matching = engines.filter(({ version }) => version === replay?.version);
    if (!matching.length) return 'unsupported_archive_format';
    if (
      !Array.isArray(meta?.player_names) ||
      meta.player_names.length < 2 ||
      meta.player_names.length > 64 ||
      !meta.player_names.every((name) => typeof name === 'string') ||
      !Array.isArray(meta.player_teams) ||
      meta.player_teams.length !== meta.player_names.length ||
      !meta.player_teams.every((team) => Number.isSafeInteger(team) && team >= 0 && team <= 16) ||
      !Array.isArray(operations) ||
      operations.length !== meta.player_names.length ||
      !operations.every(Array.isArray) ||
      !Number.isSafeInteger(totalTurns) ||
      totalTurns < 0 ||
      totalTurns > 200_000 ||
      item.turn !== Math.floor(totalTurns / 2) ||
      ![undefined, 'normal', 'simple'].includes(meta.ai_difficulty) ||
      (meta.ai_difficulty === undefined && item.time * 1000 >= unratedFrom)
    )
      return 'historical_invalid_structure';
    const archivedAt = item.time * 1000;
    const predecessors = matching.filter(({ at }) => at <= archivedAt).reverse();
    const successors = matching.filter(({ at }) => at > archivedAt);
    let replayed = false;
    for (const { revision, engine } of [...predecessors, ...successors]) {
      let playback;
      try {
        playback = await engine.buildReplayFromActions(replay);
      } catch {
        continue;
      }
      replayed = true;
      const final = playback.patches.at(-1)?.forward ?? playback.initial;
      if (final.turn !== totalTurns || !final.game_end) continue;
      const terminal = {
        rank: buildFinalRank(final.leaderboard),
        teams: buildFinalRankTeams(final.leaderboard),
      };
      if (isDeepStrictEqual(terminal.rank, item.rank) && isDeepStrictEqual(terminal.teams, item.teams))
        return {
          meta: { ...meta, ai_difficulty: meta.ai_difficulty ?? 'normal' },
          totalTurns,
          terminal,
          source: `${replay.version}/${revision}`,
        };
    }
    return replayed ? 'historical_terminal_mismatch' : 'historical_reconstruction_failed';
  };
}
