# relay-improved 1v1 基线矩阵

本模板用于在**随机地图 + 标准地图大小 + 单线模式**下针对性提升 1v1 实力。下表的数字是模板刚复制完成、策略代码与 `main` 的 `relay-bot` 完全一致时测得的基线，后续改动都与它配对比较。

固定条件：

- 地图：`MAPS=random`，标准地图大小（`large=false`，1v1 比例 0.34，`map_size=normal`）。
- 队列：单线（`multi=false`）。
- 视野：迷雾关（`fog_mode=visible`）与迷雾开（`fog_mode=normal`，隐藏未探索地形）。`explored`（保留已探索地形）不在评测范围内。
- 种子：`relay-improved-baseline-1..32`，每个种子交换出生位打两局。
- 对手：`relay`（当前 `main` 的 `bot-template/relay-bot` 工作树，非历史快照）、`anti`（Anti-Human）、`apex`（固定提交 `33fdac9` 的 Apex）。
- 每局上限 1000 Tick，达到上限仍有两名存活者记为超时；超时计入胜率分母。
- 规模：32 种子 × 2 出生位 × 3 对手 × 2 视野 = **384 局**，每格（对手 × 视野）64 局。

两个策略都通过托管入口 `attachStrategy` 参赛，只收自己座位的开局与更新帧；引擎、增长、调度与战斗规则与正式对局一致，测试时钟每 Tick 推进 500 毫秒。

## 基线结果

| 对手 | 视野 | 局数 | 胜 | 负 | 超时 | 胜率 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| relay | 关 | 64 | 30 | 30 | 4 | 46.9% |
| relay | 开 | 64 | 31 | 31 | 2 | 48.4% |
| anti | 关 | 64 | 32 | 13 | 19 | 50.0% |
| anti | 开 | 64 | 37 | 17 | 10 | 57.8% |
| apex | 关 | 64 | 54 | 10 | 0 | 84.4% |
| apex | 开 | 64 | 53 | 2 | 9 | 82.8% |
| 合计 | | 384 | 237 | 103 | 44 | 61.7% |

按对手汇总：

| 对手 | 局数 | 胜 | 负 | 超时 | 胜率 |
| --- | ---: | ---: | ---: | ---: | ---: |
| relay | 128 | 61 | 61 | 6 | 47.7% |
| anti | 128 | 69 | 30 | 29 | 53.9% |
| apex | 128 | 107 | 12 | 9 | 83.6% |

按视野汇总：迷雾关 116 胜 / 53 负 / 23 超时（60.4%），迷雾开 121 胜 / 50 负 / 21 超时（63.0%）。

各格终局时点（不含超时局）：

| 对手 | 视野 | 平均结束 Tick | 胜局平均 Tick | 最晚结束 Tick |
| --- | --- | ---: | ---: | ---: |
| relay | 关 | 344.0 | 344.0 | 577 |
| relay | 开 | 273.8 | 273.8 | 644 |
| anti | 关 | 510.5 | 461.2 | 985 |
| anti | 开 | 478.6 | 347.3 | 921 |
| apex | 关 | 195.3 | 193.6 | 560 |
| apex | 开 | 358.1 | 338.8 | 988 |

## 基线解读

- **与 `relay` 的对局是标定，不是成绩。** 基线时本模板的策略模块与 `bot-template/relay-bot` 逐字节相同（见 `baseline-summary.json` 中 `sourceSha256` 与 `settings.relayOpponent.sourceSha256` 相等），因此 47.7% 只说明镜像对局在先后手和引擎执行顺序下基本对称：61 胜 61 负，扣除 6 局超时后为 50.0%。要证明提升，必须在 `relay` 一格明显高于 50%，模板内的比较门槛设为 65%。
- **`anti` 是主要缺口。** 53.9% 里有 29 局（22.7%）打到 1000 Tick 上限，说明面对 Anti-Human 的筑垒推进时既守得住也收不掉尾，另有 30 局直接落败。
- **`apex` 已大幅领先**（83.6%，胜局平均 194～339 Tick），可以把这里当作回归保护区，避免为单线改进牺牲它。
- **迷雾开反而略好**（63.0% 对 60.4%），且超时更少；单线明牌没有带来额外优势，说明当前短板在推进与收尾，而不是信息。
- **领土曲线在开局后段被追平并反超**：第 25 Tick 平均领土 18.68 对 17.68，第 50 Tick 37.38 对 37.95，第 100 Tick 48.08 对 51.96。开局阶段略有领先，第 50 Tick 之后转入劣势，这是后续调参最值得下手的区间。

anti 两格的终局诊断与两个默认改动（迷雾主城经济、收尾漏斗的兵力门槛）见 [ENDGAME.md](ENDGAME.md)，对应 384 局结果 `exp-endgame-results.jsonl` / `exp-endgame-summary.json`。

原始逐局数据见 [baseline-results.jsonl](baseline-results.jsonl)（含每局 `checkpoints`、`executed`、`investments`），汇总见 [baseline-summary.json](baseline-summary.json)。

> 上表是**模板刚复制完**的基线。此后模板新增了单线仲裁层 `serial.js`，在同一个 384 局矩阵上把合计胜率从 61.7% 提到 71.4%（`relay` 62.5%/71.9%、`anti` 60.9%/60.9%、`apex` 87.5%/84.4%），迷雾开的 `relay` 格复现了同族先前工作的 76.6% 量级。逐格数字、留出集（种子 33–64）、逐规则消融与负结果见 [SERIAL.md](SERIAL.md)；用 `BOT3_SERIAL_ENABLED=0` 可逐局回到本表。

## 复现与后续比较

在仓库根目录使用 Node.js 22 或更高版本和项目指定的 pnpm，并先构建引擎：

```sh
pnpm install --frozen-lockfile
pnpm run build
WORKERS=10 pnpm run eval:relay-improved
```

`eval:relay-improved` 的默认值就是上表矩阵（`SEED_FROM=1 SEED_TO=32 OPPONENTS=relay,anti,apex MAPS=random MODES=000,010 TICKS=1000`），逐种子分片并行，结果写到 `data/scratch/relay-improved-results.jsonl` 与 `data/scratch/relay-improved-summary.json`；可用 `OUT` / `SUMMARY` 指定位置。`MODES` 的三位依次是大图、迷雾、多线，因此 `000` 是标准图明牌单线、`010` 是标准图迷雾单线。

单格快跑（每种子 12 局）：

```sh
SEED_FROM=1 SEED_TO=1 WORKERS=1 OUT=/tmp/screen.jsonl SUMMARY=/tmp/screen.json pnpm run eval:relay-improved
```

改动后与基线配对比较（按 `对手/地图/视野/队列/种子/出生位` 对齐，并打印每格胜负超时与胜率）：

```sh
pnpm run eval:relay-improved:compare data/scratch/relay-improved-results.jsonl
```

评测使用 Node 模拟时钟，地图由种子复现；同机同参数下 384 局可逐局复现，但不同机器负载可能改变策略的 CPU 预算分支，从而影响个别对局。

## 第一阶段验收（round 1）

同一矩阵（384 局，种子 1–32）加两个新层后达标。改动见 [SERIAL.md](SERIAL.md)（单线仲裁：爆发期涂地优先、截断、建造纪律，迷雾与明牌各一套闸门）与 [ENDGAME.md](ENDGAME.md)（迷雾主城经济 + 收尾漏斗的「对手已铺开」门控）。

| 对手 | 视野 | 局数 | 胜 | 负 | 超时 | 胜率 | 基线胜率 | 差 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| relay | 关 | 64 | 42 | 19 | 3 | 65.6% | 46.9% | +18.7pp |
| relay | 开 | 64 | 45 | 19 | 0 | 70.3% | 48.4% | +21.9pp |
| anti | 关 | 64 | 43 | 13 | 8 | 67.2% | 50.0% | +17.2pp |
| anti | 开 | 64 | 43 | 8 | 13 | 67.2% | 57.8% | +9.4pp |
| apex | 关 | 64 | 55 | 9 | 0 | 85.9% | 84.4% | +1.5pp |
| apex | 开 | 64 | 54 | 1 | 9 | 84.4% | 82.8% | +1.6pp |
| 合计 | | 384 | 282 | 69 | 33 | 73.4% | 61.7% | +11.7pp |

四格 <60% 的目标全部越过（最低 65.6%），apex 两格未退化（55 ≥ 54、54 ≥ 53）。留出集（种子 33–64，同矩阵 384 局）用于检查不是对这 32 个种子过拟合：

| 对手 | 视野 | 胜/负/超时 | 胜率 |
| --- | --- | --- | ---: |
| relay | 关 | 40/23/1 | 62.5% |
| relay | 开 | 44/20/0 | 68.8% |
| anti | 关 | 44/8/12 | 68.8% |
| anti | 开 | 37/11/16 | 57.8% |
| apex | 关 | 52/12/0 | 81.3% |
| apex | 开 | 53/2/9 | 82.8% |
| 合计 | | 270/76/38 | 70.3% |

留出集里 `relay`（两格）与 `anti` 关的收益都复现，`anti` 开只有 57.8%（16 个超时），是下一轮的首要目标；apex 两格比验收集低 4.6pp / 1.6pp，仍在基线值附近。

原始数据：[baseline-results.jsonl](baseline-results.jsonl) 是改前的基线，[round1-results.jsonl](round1-results.jsonl) 是本表（验收集），[holdout-results.jsonl](holdout-results.jsonl) 是留出集，各配同名 `-summary.json`。

### 调参时的一个陷阱

评测在同一个 Node 进程里挂两个座位，`BOT3_*` 环境变量对**双方**同时生效（对手 `relay-bot` 读同名开关）。因此「只改我方」的 A/B 必须改本模板的默认值（或走本模板独有的开关，如 `BOT3_SERIAL_*`、`BOT3_FOG_ECON_*`），用通用 `BOT3_*` 环境变量扫参会把对照席位一起改掉，结论只对「双方同改」成立。

## 第二阶段验收（round 2）

同一矩阵，目标从「过线」变成「把 1000 Tick 超时局变成胜局」。round 1 的 33 个超时里 22 个在迷雾格，逐 Tick 追踪显示它们不是收入竞速，而是**第 200 Tick 之后整个帝国再也不占领、不出手**（迷雾单线没有前线规划器，走自家格子的 `march` 项 230–250 永远压过敌格的通用评分 60–150）。新增的迷雾出手层（`./fog` `strikeScore`，`BOT3_FOG_STRIKE` 默认 **1600**、`_TURN` 默认 200）把「可见且推得下的敌格」抬到 1600 档。机制、扫描、负结果见 [ENDGAME.md](ENDGAME.md)「第 2 轮」。

| 对手 | 视野 | 局数 | 胜 | 负 | 超时 | 胜率 | round 1 | 差 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| relay | 关 | 64 | 42 | 19 | 3 | 65.6% | 42/19/3 | — |
| relay | 开 | 64 | 48 | 15 | 1 | 75.0% | 45/19/0 | +3 胜 |
| anti | 关 | 64 | 43 | 13 | 8 | 67.2% | 43/13/8 | — |
| anti | 开 | 64 | 48 | 4 | 12 | 75.0% | 43/8/13 | +5 胜 |
| apex | 关 | 64 | 55 | 9 | 0 | 85.9% | 55/9/0 | — |
| apex | 开 | 64 | 60 | 0 | 4 | 93.8% | 54/1/9 | +6 胜 |
| 合计 | | 384 | 296 | 60 | 28 | 77.1% | 282/69/33 | +14 胜 |

四格（relay/关 42、relay/开 48、anti/关 43、anti/开 48）全部 ≥39（≥60.9%），apex 两格 55 ≥ 54、60 ≥ 53 未退化；超时 33 → 28、负局 69 → 60。留出集（种子 33–64，`round2-timeout-holdout-results.jsonl`）278/66/40（round 1：270/76/38）：`anti/开` 37 → **46** 胜、`apex/开` 53 → 56 胜，`relay/开` 44 → 40 胜（本层在镜像房的已知代价，验收集 +3 / 留出集 −4）。

原始数据：[round2-timeout-results.jsonl](round2-timeout-results.jsonl)（验收集）与 [round2-timeout-holdout-results.jsonl](round2-timeout-holdout-results.jsonl)（留出集），各配同名 `-summary.json`。

## 第二阶段（检查点，当前默认配置）

第二轮两个方向都合入并默认开启：`fog.js` 的**雾中出手**（`BOT3_FOG_STRIKE` 1600，从第 200 Tick 起，把「打得动」的可见敌格抬到合并与后方建城之上，修掉迷雾后半局每 200 Tick 只有 0–4 次出手的合并死循环，见 [ENDGAME.md](ENDGAME.md)）与 `serial.js` 的**镜像建造松绑**（`mirrorBuild` 50，仅在影子层证明对手是同源 relay 规划器时把关卡降回引擎价 50，见 [MIRROR.md](MIRROR.md)）。

验收集（种子 1–32，384 局）：

| 对手 | 视野 | 胜/负/超时 | 胜率 | round 1 | 基线 |
| --- | --- | --- | ---: | ---: | ---: |
| relay | 关 | 44/17/3 | 68.8% | 65.6% | 46.9% |
| relay | 开 | 48/15/1 | 75.0% | 70.3% | 48.4% |
| anti | 关 | 43/13/8 | 67.2% | 67.2% | 50.0% |
| anti | 开 | 48/4/12 | 75.0% | 67.2% | 57.8% |
| apex | 关 | 55/9/0 | 85.9% | 85.9% | 84.4% |
| apex | 开 | 60/0/4 | 93.8% | 84.4% | 82.8% |
| 合计 | | 298/58/28 | 77.6% | 73.4% | 61.7% |

留出集（种子 33–64，384 局）：relay 41/40、anti 44/46、apex 52/56 胜，合计 279/64/41（72.7%）对 round 1 的 270/76/38。两个集合合计 1154 局里，六个格都不低于基线，且四格 <60% 的目标从 47%–58% 提到 63%–75%。

当前默认（全部写在代码里，不依赖环境变量）：

| 位置 | 开关 | 默认 | 作用 |
| --- | --- | ---: | --- |
| `serial.js` | `rush` / `fill` / `cut` | 9000 / 0 / 2000 | 爆发期涂地优先、加厚（实测 0 更优）、截断出价 |
| `serial.js` | `cutMin` / `cutMinFog` | 8 / 50 | 明牌下割断是精确的，迷雾下视野会高估小口袋 |
| `serial.js` | `build` / `mirrorBuild` | 100 / 50 | 后方建造纪律；影子层判定为镜像时按引擎价 50 |
| `closing.js` | `minCrowns` / `armyFloor` | 10 / 1.35 | 收尾漏斗只在对手真的铺开时接管 |
| `fog.js` | `homes` / `invest` | 8 / 开 | 迷雾单线的主城上限与 100 兵后方建城 |
| `fog.js` | `econTurn` / `econLand` | 0 / 1.3 | 主城经济只在「我方地盘 ≥1.3 倍对手」时开（区分铺主城型与节奏型） |
| `fog.js` | `strike` / `strikeTurn` | 1600 / 200 | 迷雾后半局把打得动的敌格抬到合并之上 |
| `advance.js` | `delta` / `minSend` | 90 / 16 | 明牌房间把「沿主城距离场向前、引擎会结算」的夺取抬到内在合并带之上（本轮，见 [CLEAR.md](CLEAR.md)） |

回退到 round 1：`BOT3_FOG_STRIKE=0 BOT3_SERIAL_MIRRORBUILD=0`（逐局回到 42/45/43/43/55/54，已知）。回退到原始基线：`BOT3_SERIAL=0 BOT3_CLOSING_CROWNS=6 BOT3_FOG_HOMES=0 BOT3_FOG_INVEST=0`。回退本轮（明牌推进层）：`BOT3_ADVANCE=0`。

## 第二阶段（round 3，明牌两格）

目标是把最低的明牌两格（`relay/明牌` 68.8%、`anti/明牌` 67.2%）提到 ≥48/64。诊断结论与 round 2 的迷雾格同源：明牌单线房间的候选循环一旦进入 `evaluateFrontMove` 就不再走通用分支，而「自家格合并带」（430–520）是「夺取带」（63–100）的 5 倍，于是整局 90–100% 的 Tick 花在自己格子上合并、前线一格都不推进（`relay/19/seat 1` 末 200 Tick：200 次自家合并、0 次攻击，而物资全面领先）。新增的明牌推进层 `advance.js`（`single-front.js` 判分里的一处分带）把「引擎会结算、落地不会被反推、推出量 ≥16、沿主城距离场向前」的夺取抬到 `495 - 7*goal + 90`，即内在合并带本身 +90。

| 对手 | 视野 | 胜/负/超时 | 胜率 | round 2 | 差 |
| --- | --- | --- | ---: | ---: | ---: |
| relay | 关 | 53/10/1 | 82.8% | 68.8% | +14.0pp |
| relay | 开 | 48/15/1 | 75.0% | 75.0% | 0 |
| anti | 关 | 50/2/12 | 78.1% | 67.2% | +10.9pp |
| anti | 开 | 48/4/12 | 75.0% | 75.0% | 0 |
| apex | 关 | 56/8/0 | 87.5% | 85.9% | +1.6pp |
| apex | 开 | 60/0/4 | 93.8% | 93.8% | 0 |
| 合计 | | 315/39/30 | 82.0% | 77.6% | +4.4pp |

留出集（种子 33–64，384 局）：relay 52/40、anti 53/46、apex 59/56 胜，合计 306/40/38（79.7%）对 round 2 的 279/64/41（72.7%）。迷雾三格（`relay/开`、`anti/开`、`apex/开`）在两个集合上都是**逐局一致**（`result` 与结束 `tick` 全部相同，192 局 × 2 集合），即 `single` 闸门在迷雾房间恒为假。

原始数据：[round3-clear-results.jsonl](round3-clear-results.jsonl) / [round3-clear-summary.json](round3-clear-summary.json)（验收集）与 [round3-clear-holdout-results.jsonl](round3-clear-holdout-results.jsonl) / [round3-clear-holdout-summary.json](round3-clear-holdout-summary.json)（留出集）。逐局归因、形态选择（绝对分 vs 同带偏好）、`delta`/`minSend` 扫描与负结果见 [CLEAR.md](CLEAR.md)。
