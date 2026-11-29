import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { deserialize } from 'node:v8';
import { decodeBinary, encodeBinary } from '../dist/binary-store.js';
import { GLICKO2, publicRating, ratingUsernameKey } from '../dist/glicko2.js';
import {
  legacyInitialRating,
  RATING_RECALCULATION_VERSION,
  recalculateRatings,
} from '../dist/rating-recalculation.js';
import { loadHistoricalArchiveVerifier } from './verify-historical-rating-replay.mjs';

const { values } = parseArgs({
  options: Object.fromEntries(
    [
      'current',
      'legacy',
      'replays',
      'output',
      'cutoff',
      'unrated-from',
      'stopped-at',
      'expected',
      'stop-source',
      'historical-engines',
    ].map((name) => [name, { type: 'string' }]),
  ),
});
if (
  Object.keys(values).filter((key) => key !== 'historical-engines').length !== 9 ||
  Object.values(values).some((value) => !value.trim())
)
  throw new Error(
    '需要 --current --legacy --replays --output --cutoff --unrated-from --stopped-at --expected --stop-source。',
  );

const window = {
  cutoff: Number(values.cutoff),
  unratedFrom: Date.parse(values['unrated-from']),
  stoppedAt: Date.parse(values['stopped-at']),
  expectedReplays: Number(values.expected),
};
const currentPath = await realpath(values.current);
const legacyPath = await realpath(values.legacy);
const current = await decodeBinary(await readFile(currentPath));
const legacy = await decodeBinary(await readFile(legacyPath));
assert.ok(Array.isArray(current?.users) && Array.isArray(legacy?.users), '用户快照无效');
assert.equal(legacy.ratingSystemVersion, undefined, 'Elo 备份的版本不符');
const result = await recalculateRatings(
  current.users,
  legacy.users,
  values.replays,
  window,
  (read) => {
    if (read % 100 === 0 || read === window.expectedReplays)
      console.error(`已验证读取 ${read}/${window.expectedReplays}`);
  },
  values['historical-engines'] &&
    (await loadHistoricalArchiveVerifier(values['historical-engines'], window.unratedFrom)),
);
const { summary, users, ratedGameIds, exclusions, unrated, encounters, unknownAccounts, preRegistration } =
  result;
assert.equal(summary.read, summary.rated + summary.unrated + summary.excluded);
assert.equal(summary.read, window.expectedReplays);
const corrected = {
  ...current,
  users,
  ratingSystemVersion: RATING_RECALCULATION_VERSION,
  ratingMigratedAt: window.stoppedAt,
  ratingMigrationReport: summary,
  ratedGameIds,
};
const bytes = await encodeBinary(corrected);
const decoded = await decodeBinary(bytes);
const stripFields = (object, fields) =>
  Object.fromEntries(Object.entries(object).filter(([key]) => !fields.has(key)));
const storeRatingKeys = new Set([
  'users',
  'ratingSystemVersion',
  'ratingMigratedAt',
  'ratingMigrationReport',
  'ratedGameIds',
]);
const accountRatingKeys = new Set([
  'rating',
  'ratingGames',
  'ratingDeviation',
  'ratingVolatility',
  'lastGameAt',
  'lastPlayedAt',
  'ratingDeviationAt',
  'ratingHistory',
]);
assert.ok(
  isSameValue(stripFields(decoded, storeRatingKeys), stripFields(current, storeRatingKeys)),
  '快照非评级字段不一致',
);
assert.equal(decoded.users.length, current.users.length);
for (const [index, user] of decoded.users.entries()) {
  assert.ok(
    isSameValue(stripFields(user, accountRatingKeys), stripFields(current.users[index], accountRatingKeys)),
    '账号非评级字段不一致',
  );
}
assert.deepEqual(decoded.ratedGameIds, ratedGameIds);

function isSameValue(first, second) {
  try {
    assert.deepEqual(first, second);
    return true;
  } catch {
    return false;
  }
}

const rows = users
  .map((user, index) => {
    const key = ratingUsernameKey(user.username);
    const previous = current.users[index];
    const oldInternalRating = previous.rating ?? legacyInitialRating;
    const migratedInternalRating = user.rating + (GLICKO2.origin - legacyInitialRating);
    return {
      username: user.username,
      oldInternalRating,
      oldPublicRating:
        current.ratingSystemVersion === 1
          ? Math.round(oldInternalRating)
          : publicRating(oldInternalRating, previous.ratingGames ?? 0, legacyInitialRating),
      correctedInternalRating: user.rating,
      correctedPublicRating: publicRating(user.rating, user.ratingGames, legacyInitialRating),
      migratedInternalRating,
      migratedPublicRating: publicRating(migratedInternalRating, user.ratingGames),
      windowRatedGames: encounters.get(key) ?? 0,
      ratingGames: user.ratingGames,
      ratingDeviation: user.ratingDeviation,
      ratingVolatility: user.ratingVolatility,
      historyPoints: user.ratingHistory.length,
      newAccount: !result.legacy.has(key),
    };
  })
  .sort((first, second) => first.username.localeCompare(second.username, 'en'));
const newAccounts = rows.filter((row) => row.newAccount);
const newExamples = newAccounts.filter((row) => row.windowRatedGames).slice(0, 8);
const yuelan = rows.find((row) => ratingUsernameKey(row.username) === 'yuelan');
const yuelanUnrated = unrated.filter((match) =>
  match.participants.some((name) => ratingUsernameKey(name) === 'yuelan'),
);
const safeName = (name) => (/^[A-Za-z0-9_]{3,20}$/.test(name) ? name : '[非账号格式]');
const hash = createHash('sha256').update(bytes).digest('hex');
const postMigration = [];
if (current.ratingSystemVersion === 1 && Number.isSafeInteger(current.ratingMigratedAt)) {
  const index = deserialize(await readFile(resolve(values.replays, 'index.bin')));
  const skipped = new Map(exclusions.map(({ id, reason }) => [id, reason]));
  const unscored = new Map(unrated.map(({ id, reason }) => [id, reason]));
  for (const { id, time } of index
    .filter(({ time }) => time * 1000 > current.ratingMigratedAt && time * 1000 <= window.stoppedAt)
    .sort((first, second) => first.time - second.time || first.id.localeCompare(second.id, 'en'))) {
    const status = ratedGameIds.has(id) ? 'rated' : unscored.has(id) ? 'unrated' : 'excluded';
    const reason = unscored.get(id) ?? skipped.get(id);
    assert.ok(status === 'rated' || reason, '迁移后回放缺少分类');
    postMigration.push({ id, archivedAt: time * 1000, status, reason });
  }
}
const details = {
  ...summary,
  ratingSystemVersion: RATING_RECALCULATION_VERSION,
  legacyInitialRating,
  productionInitialRating: GLICKO2.origin,
  stopSource: values['stop-source'],
  sha256: hash,
  newAccounts: newAccounts.length,
  newRatedAccounts: newAccounts.filter((row) => row.windowRatedGames).length,
  newExamples,
  yuelan,
  yuelanUnrated: yuelanUnrated.map(({ id, reason }) => ({ id, reason })),
  postMigration,
  exclusions,
  unratedMatches: unrated.map(({ id, reason }) => ({ id, reason })),
  unknownAccountKeys: unknownAccounts.size,
  unknownAccounts: [...unknownAccounts].map(([name, appearances]) => ({
    username: safeName(name),
    appearances,
  })),
  preRegistration: Object.fromEntries(preRegistration),
};
const csv = (value) => `"${String(value).replaceAll('"', '""')}"`;
const columns = [
  'username',
  'oldInternalRating',
  'oldPublicRating',
  'correctedInternalRating',
  'correctedPublicRating',
  'migratedInternalRating',
  'migratedPublicRating',
  'windowRatedGames',
  'ratingGames',
  'ratingDeviation',
  'ratingVolatility',
  'historyPoints',
];
const changes = [
  columns.join(','),
  ...rows.map((row) => columns.map((column) => csv(row[column])).join(',')),
].join('\n');
const reasonRows = (reasons) =>
  Object.entries(reasons)
    .map(([reason, count]) => `| \`${reason}\` | ${count} |`)
    .join('\n');
const accountRow = (row) =>
  `| ${row.username} | ${row.oldInternalRating.toFixed(2)} | ${row.oldPublicRating} | ${row.correctedInternalRating.toFixed(2)} | ${row.correctedPublicRating} | ${row.migratedInternalRating.toFixed(2)} | ${row.migratedPublicRating} | ${row.windowRatedGames} | ${row.ratingGames} | ${row.ratingDeviation.toFixed(4)} | ${row.ratingVolatility.toFixed(8)} | ${row.historyPoints} |`;
const shanghai = (at) => new Date(at + 8 * 3_600_000).toISOString().replace('Z', '+08:00');
const report = `# Roka 评级混合重算报告

窗口从 ${shanghai(window.cutoff)} 至 ${shanghai(window.stoppedAt)}（北京时间）。RD 结转时间依据为${values['stop-source']}。

| 项目 | 数量 |
| --- | ---: |
| 主索引条目 | ${summary.indexEntries} |
| 窗口索引和磁盘一一匹配的回放 | ${summary.indexedWindow} |
| 实际读取 | ${summary.read} |
| 计分 | ${summary.rated} |
| 整局不计分 | ${summary.unrated} |
| 排除 | ${summary.excluded} |
| 获得窗口评分的账号 | ${summary.participatingAccounts} |
| 当前账号 / 旧备份账号 | ${summary.currentAccounts} / ${summary.legacyAccounts} |
| 旧备份无前缀的当前账号（其中备份已计分） | ${summary.legacyWithoutPrefix}（${summary.legacyWithoutPrefixWithGames}） |
| 新账号及其中获得窗口评分者 | ${details.newAccounts} / ${details.newRatedAccounts} |
| 回放中缺少当前账号键（仅已验证结果） | ${details.unknownAccountKeys} |
| 回放早于账号注册（不同账号键数） | ${preRegistration.size} |
| 因 1,000 点上限淘汰的历史点 | ${summary.trimmedHistoryPoints} |
| 原迁移时点后归档 | ${postMigration.length}（${postMigration.filter(({ status }) => status === 'rated').length} 场计分） |

## 不计分与排除原因

| 原因 | 场数 |
| --- | ---: |
${reasonRows(summary.unratedReasons)}
${reasonRows(summary.exclusionReasons)}

\`summary.json\` 列出回放 ID、原因与账号键异常。RKL1 校验内容哈希、操作流、引擎终局状态 CRC 及索引名次与队伍。旧操作档校验内容哈希和归档结构，优先用归档时间前的同格式引擎重放，再试相邻同格式版本，以终局名次与队伍均匹配索引为准。缺少当前账号或早于注册的席位不参与评分，且必须至少有两支队伍具备可评分的账号。

| 验证来源 | 通过验证 | 计分 |
| --- | ---: | ---: |
${Object.entries(summary.verifiedSources)
  .map(([source, count]) => `| \`${source}\` | ${count} | ${summary.ratedSources[source] ?? 0} |`)
  .join('\n')}

窗口前 Elo 显示历史逐点保留，最多保留最近 1,000 点。以最后一个前缀显示分加上 \`1200 / 2 ** ratingGames\` 得到窗口起始内部 Rating。没有可验证 Elo 前缀的账号从内部 1200、RD 350 起步。起始场数按旧备份场数减去窗口内历史点数。窗口内新增历史点按旧初始值 1200 计算显示分，同秒按回放 ID 排序，必要时在该秒内递增毫秒。${shanghai(window.unratedFrom)} 起简单／极易与人数不等组队整局不计分。\`ratedGameIds\` 仅记录实际完成结算的回放。

## 账号核对

原显示分沿用输入库版本的显示规则。输出二进制为版本 2，使用初始值 1200 算显示分。生产启动升至版本 3 后，内部 Rating 加 300，显示分以初始值 1500 计算。历史正分点按 \`n = ratingGames - history.length + i + 1\` 恢复当时局数，再换算为 \`max(0, round(r + 300 * (1 - 2 ** -n)))\`。末个历史点为正分时用迁移后的精确内部 Rating 直接计算。原零分点保留 0，历史点时间保留。

| 账号 | 原内部 | 原显示 | v2 内部 | v2 显示 | v3 内部 | v3 显示 | 窗口计分 | 总计分 | RD | σ | 历史点 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${[yuelan, ...newExamples].filter(Boolean).map(accountRow).join('\n')}

yuelan 有 ${yuelanUnrated.length} 场经验证且整局不计分，原因分布为 ${JSON.stringify(Object.fromEntries([...new Set(yuelanUnrated.map(({ reason }) => reason))].map((reason) => [reason, yuelanUnrated.filter((match) => match.reason === reason).length])))}。

## 输出校验

- \`corrected-users.bin\` 共 ${bytes.length} 字节，SHA-256 为 \`${hash}\`。
- 二进制编码后重新解码，逐字段核对所有账号和顶层的非评级数据。
- \`account-changes.csv\` 含全部 ${rows.length} 个账号的统计，\`summary.json\` 含完整回放分类。
`;

const output = resolve(values.output);
await mkdir(output, { recursive: true, mode: 0o700 });
const outputDir = await realpath(output);
const destinations = ['corrected-users.bin', 'summary.json', 'account-changes.csv', 'report.md'];
assert.ok(
  !destinations.some((name) => [currentPath, legacyPath].includes(resolve(outputDir, name))),
  '输出路径覆盖输入',
);
for (const [name, content] of [
  ['summary.json', `${JSON.stringify(details, null, 2)}\n`],
  ['account-changes.csv', `${changes}\n`],
  ['report.md', report],
  ['corrected-users.bin', bytes],
]) {
  const temporary = resolve(outputDir, `.${name}.${process.pid}.tmp`);
  await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
  await rename(temporary, resolve(outputDir, name));
}
console.log(`已写入 ${outputDir}，${summary.rated} 场计分，SHA-256 ${hash}`);
