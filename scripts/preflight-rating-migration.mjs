import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { UserStore } from '../dist/auth-store.js';
import { decodeBinary } from '../dist/binary-store.js';
import { ReplayStore } from '../dist/replay-store.js';

async function preflight() {
  const dataDir = resolve(process.env.ROKA_DATA_DIR || 'data');
  const copyDir = await mkdtemp(join(tmpdir(), 'roka-rating-preflight-'));
  const copyPath = join(copyDir, 'users.bin');
  try {
    await copyFile(join(dataDir, 'users.bin'), copyPath);
    const original = await decodeBinary(await readFile(copyPath));
    const replays = new ReplayStore(join(dataDir, 'replays'));
    const users = new UserStore(copyDir);
    await users.ensureReady({
      listRecentForRatingMigration: replays.listRecentForRatingMigration.bind(replays),
      readRawReplay: replays.readRawReplay.bind(replays),
    });
    const { ratingSystemVersion, ratingMigratedAt, ratingMigrationReport } = await decodeBinary(
      await readFile(copyPath),
    );
    return {
      alreadyMigrated: original.ratingSystemVersion === ratingSystemVersion,
      ratingSystemVersion,
      ratingMigratedAt,
      simpleBotRollback: ratingMigrationReport.simpleBotRollback ?? null,
      ratingMigrationReport,
    };
  } finally {
    await rm(copyDir, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify(await preflight(), null, 2));
} catch (error) {
  console.error(`评级迁移预演失败：${error.message}`);
  if (error.cause instanceof Error) console.error(error.cause.message);
  process.exitCode = 1;
}
