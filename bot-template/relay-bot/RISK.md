# 非验收模式的退化面（静态分析）

三个阶段的收益全部在**随机地图 + 标准尺寸 + 单线 + 迷雾关/开**的 1v1 房间里量出来的。本文件只做静态核对：从 `strategy.js` 的房间解析一路对齐每个新层的闸门，回答「其他模式会不会被这套改动带到」以及「哪些格是没有实测就生效的」。**没有运行新评测**，结论全部来自代码路径。

## 闸门矩阵

房间判据来自 `strategy.js`（`multi_line`）与 `planner.js:372` 的 `clearSerial = !multi && !(b.fogMode ?? b.fog.includes(1))`；`b.fogMode` 由 `Array.isArray(frame.fog)` 推出，`fog_mode: 'visible'` 时服务端发 `fog: null`（`src/game-engine/fog-vision.ts`），所以「可见」按明牌算。

| 模式 | `serial.js` | `closing.js` | `advance.js` | `fog.js` 三层 | `finish` | `mirrorBuild` |
| --- | --- | --- | --- | --- | --- | --- |
| 明牌单线 ≤800（验收） | 开（`clear` 分支） | 开 | 开 | — | 开（影子武装后） | 开（影子武装后） |
| 迷雾单线 ≤800（验收） | 开（`fog` 分支） | — | — | 开 | 开（影子武装后） | 开（影子武装后） |
| 任意多线 | 关 | 关 | 关 | 关 | 关 | 关 |
| 明牌单线 >800 | 关 | 关 | **开（唯一例外，仅限非迷宫）** | — | 关（同 `!multi`） | 开（闸门独立） |
| 迷雾单线 >800 | 关 | 关 | — | 关 | 关 | 开 |
| 迷宫明牌单线 | 关（`!maze`） | 开（继承，t≥250） | **关（`advanceLayer`）** | — | 开 | 关（迷宫非 relay） |
| 迷宫迷雾 | 关 | 关 | — | 关（`fogCfg.maze=false`） | 关 | 关 |
| 2v2 / 3+ 队单线 | 开 | 开 | 开 | 开 | 开 | 关（非 relay） |
| `fog_mode: visible` | 开（按明牌） | 开 | 开 | — | 开 | 开 |
| `fog_mode: explored` | 开（按迷雾） | — | — | 开 | 开 | 开 |

证据：`planner.js:1610`（`serialOn` 的 `!multi`、`size<=800`、`!maze`、`fogRoom ? fog : clear`）、`closing.js:134`（`input.multi` 直接返回）、`single-front.js:211`（`advance` 分支）、`planner.js:469`（`front` 只在 `clearSerial` 且 `turn≥28`/迷宫 `≥250` 时存在）、`planner.js:389`（`fogOpen` 的 `!multi`/`!maze`/`size`）、`planner.js:862`（`!multi`）、`shadow.js:305`（`multi`/非明牌返回 `null`，所以 `b.shadow.armed` 只可能在同源镜像房间里为真）。

## 逐模式结论

**1. 多线（任意地图、任意迷雾）：新增层全部惰性。** 五层各自的闸门都含 `!multi`，`advance` 依附的 `front` 只在 `single` 里构造，`mirrorBuild` 依附的影子层在 `multi` 下直接返回 `null`。唯一的代价是每 Tick 多调用 4 个 `config()`（读 `process.env` 与 `RELAY_IMPROVED_CONFIG`），可以忽略。**退化风险：无（同样也没有收益）。**

**2. 大图（>800 格）单线：`advance` 是唯一没有尺寸闸门的一层（迷宫已加闸门）。** `serial`/`closing`/`fog` 都以 `maxBoard = 800` 收口，`advance` 只由 `front` 的存在与否决定（`planner.js:834` 读配置，`single-front.js:211` 使用），而 `front` 对尺寸不设防。于是 20×20 以上的明牌单线房间会吃到「前进带 +90」这条只在 15×15 上量过的规则。它的形态是**同带 tie-break**（`495 - 7*goal + 90`），被 `required` 分期、`closing` 带（940–1620）、主城选址（675）、防御与斩首压在下面，所以最坏情况是「多前进一步、少合并一次」。**退化风险：低-中，属于未实测即生效。**

**3. 迷宫明牌单线：已加闸门（本轮）。** 关闸前 `advance` 会跟着继承的前线规划器在 t250 后生效：在 32 局的迷宫回归屏幕（relay × 标准尺寸 × 明牌 × 单线 × 16 种子，即 `SEED_TO=16 MODES=000 OPPONENTS=relay pnpm run eval:relay:maze`）上它改动了 13 局的结果或结束 Tick，但净值零（各种子换边后各 16 胜 14 负 2 超时）。既然没有收益，就按「未测量即不生效」处理：`advanceLayer()` 在 `isMazeBoard` 上默认关闭，闸门后 32 局逐局与关闭时一致。`serial` 早已是 `!maze`，两者现在同口径。**退化风险：无（与继承行为逐局相同）。**

**3b. 走廊专用的两层新规则（第一阶段）。** `maze.js` 的 `mazeCrown()` 只按 `isMazeBoard && !multi` 生效，不设尺寸闸：大图单线迷宫（>800 格）也会把王冠下限提到 4，而 `serial`/`closing`/`fog` 在那种房间全部退出，等于「只抬经济、不给收尾工具」。`fog-maze.js` 的迷雾走廊整包（目标场常驻、唯一储备 26、涂色 350、前沿 200、走廊王冠经济）闸在 `isMazeBoard` ∧ 迷雾 ∧ 单线 ∧ `size <= 800`，尺寸上限与其它迷雾层相同；`mazeFogTargets` 与 `mazeEcon` 又各自带 `!clearSerial`，因此明牌走廊逐字节不变（384 局验证）。两地都未测多队与大地图。`BOT3_FOG_MAZE_HOMES`（第 23 轮，默认 14）同属这一层：它只替换走廊上开放图迷雾经济的王座上限，多线走廊、开放图与明牌一律走原路径（多线迷宫 32 局、明牌 384 局、随机图 64 局逐局相同）；但它让走廊上我们领先时的王座数可达 15 座，镜像格的轨迹因此变化（胜负不变，49 胜没有余量）。迷雾侧的对位是 `BOT3_FOG_MAZE_AIM`（默认开）与 `BOT3_FOG_MAZE_STRIKE`/`_TURN`（600/t60）：前者在视野里出现对手格时把涂色锁到接触车道，后者把「`send > units[j]` 的敌格」抬到自身合并之上。两者都读 `mazeFogOpen`，而该量在明牌迷宫房间里也会为真（实测 192 局明牌逐局不变，但改这条表达式必须重跑明牌三格）。`BOT3_MAZE_STRIKE`（第 24 轮，默认 250）只抬「能确切吃下的敌方格」的分数，不增删候选，闸门是 `isMazeBoard && !multi && clearSerial && !single`，因此迷雾、随机图、多线全部惰性，大图迷宫里与 `mazeCrown` 有同一块未测面。**退化风险：低-中（只在大图迷宫里属于未实测即生效）。**

**4. 2v2 与 3+ 队 FFA 单线：三处隐含「只有一个对手」。**
- `serial.js` 的 `cutValue`（`:223`）把所有敌方队伍当同一连通体做 BFS（只要 `owner !== 0 && owner !== mine` 就通行），`severedArmy` 却累加**所有**敌方队伍的不可达格。多队局里这既可能低估割断（对手的敌队帮你连通），也可能高估（把敌队 B 的孤块算成战果），出价 2000 + 4×severed 会因此失真。
- `closing.js` 只吃 `rival`（`assessOpponents` 选出的最强对手）的主城与兵力（`planner.js:844`）。淘汰是**按玩家**结算的（`game-engine.ts` 的 `teardownEmpire`/`markEliminated`），2v2 里把一支主柱全部砸在一个人身上并不能结束对局，而漏斗接管期间 `invest=false`、`develop=false` 会停掉自己的主城经济。
- `fog.js` 的 `econLand` 分母取「单个对手最大地盘」（`planner.js:486`），2v2 下每个对手只有一半地盘 → 1.3 倍门槛更容易过，迷雾经济会比 1v1 更早开。

三者都不会在 1v1 里出现，但多队房里是**未实测的行为差异**，且与验收的口径无关。**退化风险：中（不是崩溃，是打法错位）。**

**5. `fog_mode: explored`：按迷雾处理，和已实测的 `normal` 走同一条路径。** 引擎在 explored 下保留 `exploration` 位图并把记得的terrain 发回来，但未在当前视野内的格子 `army_cnt = 0`、`fog = 1`。代码里只有 `hostile`（靠 `grid_type` 还原的建筑码）且 `units[j] = 0` 的格子会被 `strikeScore` 命中——也就是「记得的敌方主城/指挥所，但不知道守军」，这正是本阶段把 7 个超时转成 4 胜 3 负的那类出手。explored 与 normal 的差别只在记忆时长，不改变这条判据。**退化风险：低-中（方向已被实测支持，但可见面更大，出手会更频繁）。**

**6. `fog_mode: visible`：服务端发 `fog: null`，客户端判为明牌，直接走验收明牌路径。** 没有额外风险。

**7. 非随机地图（mediterranean / archipelago / swamp-heavy / twin 等）：闸门只按尺寸、迷雾、多线，不按地图类型，因此全套生效。** 规则本身与地图形状无关（爆发涂地只认 `PLAIN` 中立格、割断只认建筑锚点、推进只认主城距离场），但 `cutMin = 8`、`burst 26..50`、`minCrowns = 10` 这些常数是在 15×15 随机图上定的；沼泽图 `PLAIN` 比例低会让爆发涂地与 `advance` 自然减弱（方向安全），群岛图则可能让割断阈值偏松。**退化风险：低-中，未实测。**

## 结构性风险（与模式无关）

- **`cut` 的每 Tick 全盘扫描**：`applySerial` 对每格我方前沿算一次 `cutValue`（BFS O(n)），整体约 O(n·deg·n)。800 格时每 Tick 约 10⁵–10⁶ 次访存，实测 384 局 5–8 分钟可以接受；把 `maxBoard` 调大之前要重新估时。
- **`RELAY_IMPROVED_CONFIG` 每 Tick 重新 `JSON.parse`**（`serial.js:138`）：外部注入畸形 JSON 会每 Tick 抛错并中断决策。这个变量是本模板独有的，正常部署不会设置。
- **`advance.js` 的配置在雾/多线房间也会读**（`planner.js:834`），只是不进入 `front`，无害。

## 建议（未实施，需要先有对应房间的实测）

1. ~~给 `advance` 加迷宫闸门~~ **已完成**（`advanceLayer`，配套迷宫基线矩阵 `pnpm run eval:relay:maze`，见 [EVALUATION.md](EVALUATION.md)）；尺寸闸门仍未加：`serial`/`closing` 用 `maxBoard = 800`，`advance` 没有，大图明牌单线仍会吃到这条带。要加需要先在大图上量一轮（当前没有任何大图数据）。
2. 多队房间：给 `closing` 与 `serial` 的割断加 `ffa`（`teams > 2`）或「队伍数 > 2」闸门，或者把 `enemyAnchors`/`cutValue` 改成按 owner 分别求 severance。
3. `RELAY_IMPROVED_CONFIG` 解析加一次缓存 + `try/catch`，避免畸形输入把每 Tick 都打断。
4. 若要把本模板投到 non-random 房间，先在 `mediterranean`/`archipelago` 各跑一轮 32 种子，确认 `cutMin`/`minCrowns` 不需要按图重标。
5. 走廊五层：`mazeCrown`/`mazeStrike`/`fogMazeStrike` 没有尺寸闸（大图迷宫会只涨经济、没有 `serial`/`closing`），`fog-maze` 整包与 `BOT3_FOG_MAZE_HOMES` 都按 800 格收口。若出现大图迷宫房间，先补尺寸闸再测。

回退方式与验收配置见 [EVALUATION.md](EVALUATION.md)：`BOT3_SERIAL=0`、`BOT3_CLOSING=0`、`BOT3_ADVANCE=0`、`BOT3_FOG=0`、`BOT3_FINISH=0` 可以逐层撤掉。
