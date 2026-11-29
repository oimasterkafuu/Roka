import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profileHtml = fs.readFileSync(path.join(rootDir, 'static/profile.html'), 'utf8');
const profileJs = fs.readFileSync(path.join(rootDir, 'static/profile.js'), 'utf8');

const check = (label, condition) => {
  assert.ok(condition, label);
  console.log(`  ok - ${label}`);
};

check('上方 p-level 标签显示对局数', /id="p-level">-<\/div>\s*<div class="profile-stat-label">对局数<\/div>/.test(profileHtml));
check('p-level 绑定 profile API 的 ratingGames', /\$\('#p-level'\)\.text\(p\.ratingGames\);/.test(profileJs));
check('p-level-label 继续绑定积分等级', /\$\('#p-level-label'\)\.text\(p\.level && p\.level\.level \? p\.level\.level : 1\);/.test(profileJs));
check('积分等级卡片仍存在', /class="points-level-card"[\s\S]*id="p-level-label"[\s\S]*id="p-level-progress"[\s\S]*id="p-level-next"/.test(profileHtml));
check('当前 Rating 下方有评级偏差区域', /id="p-rating"[\s\S]*?id="p-rating-confidence"/.test(profileHtml));
check('最高 Rating 绑定个人页 API 的 maxRating', /\$\('#p-max-rating'\)\.text\(p\.maxRating\);/.test(profileJs));
check('评级偏差与暂定状态来自 API', /ratingDeviation\.toFixed\(1\)[\s\S]*?p\.provisional \? ' · 成绩暂定'/.test(profileJs));
check('波动率只在悬停显示', /\.attr\('title', `波动率 σ \$\{p\.ratingVolatility\.toFixed\(6\)\}`\)/.test(profileJs));
check('曲线提示使用历史显示分和原时间', /title\.textContent = Math\.round\(p\.r\) \+ ' · ' \+ fullTime\(p\.t\);/.test(profileJs));

console.log('\n个人主页统计标签测试通过');
