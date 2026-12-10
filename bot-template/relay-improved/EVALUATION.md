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
| `fog.js` | `strikeLead`（新） | 250 | 最重那一股的出手再加价，让帝国只喂一条轴线而不是在整条边界上换兵 |
| `fog.js` | `strikeLeadTurn`（新） | 300 | 集中出价的起始 Tick；0 会丢 `relay` 镜像格一胜（种子 30 在第 271 Tick 定局） |

回退到 round 2：`BOT3_ADVANCE=0 BOT3_FOG_STRIKE_LEAD=0`（逐局回到 44/48/43/48/55/60）。回退到 round 1：`BOT3_FOG_STRIKE=0 BOT3_SERIAL_MIRRORBUILD=0 BOT3_ADVANCE=0 BOT3_FOG_STRIKE_LEAD=0`。回退到原始基线：`BOT3_SERIAL=0 BOT3_CLOSING_CROWNS=6 BOT3_FOG_HOMES=0 BOT3_FOG_INVEST=0`。

## 第三阶段（round 3）：把「换兵/合并」换成「向前推进」

两个缺口其实是同一种病：候选评分让「比我弱的格子」比「向前走」更划算，于是整局要么在自家格上合并、要么在整条边界上换兵——物资领先也推不动。

### 明牌：推进层 `advance.js`

明牌单线房间的候选循环一旦进入 `evaluateFrontMove` 就不再走通用分支，而「自家格合并带」（430–520 分）是「夺取带」（63–100 分）的 5 倍；同时 `required`（`assaultStrength`）按**整条路线**计价（前沿 374 兵、距主城 4 格 → 3921，永远付不起），`closing` 又因兵力比 1.01 < 1.35 不接管。结果：末段 46–100% 的 Tick 在自家格合并，`relay/19/seat 1` 最后 200 Tick 是 200 次自家合并、0 次攻击。

`advance.js`（`single-front.js` 判分里的一处分带，`Math.max` 而非接管）只对「引擎会结算、落地不会被反推、推出量 ≥16、沿主城距离场严格向前」的夺取生效，价格取内在合并带本身 `495 - 7*goal + 90`；主城选址 675/580、防守、截断 2000、漏斗 940–1620、主城突袭 2500 仍在它上面。`BOT3_ADVANCE` 关掉后逐局回到 round 2。

### 迷雾：集中出价 `strikeLead`

round 2 的雾中出手把后半局从「不出手」变成「在整条边界上换兵」：12 个 `anti/开` 超时局每 100 Tick 拿下约 50 个敌格，地盘却是平的（mode 2 只在前方留 `send - 守军`、后方留 1 兵，对手下一 Tick 就拿回），1000 Tick 里拔掉的主城 0–1 座，对手主城早已长成 100–500 兵的堡垒。`strikeLead`（默认 **250**，从第 **300** Tick 起）给「最重那一股」的出手再加价，把同一场换兵变成一条轴线：`seed 8/seat 1`、`seed 22/seat 0` 的最重股从 260–339 兵、拔 2–6 座主城，变成 323–443 兵、拔 6–13 座，都在第 900 Tick 后清零对手。

### 合并后（当前默认）

| 对手 | 视野 | 胜/负/超时 | 胜率 | round 2 | 差 | 阶段目标 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| relay | 关 | 53/10/1 | **82.8%** | 68.8% | +14.0pp | ≥75% ✓ |
| relay | 开 | 48/15/1 | 75.0% | 75.0% | 0 | 零退化 ✓ |
| anti | 关 | 50/2/12 | **78.1%** | 67.2% | +10.9pp | ≥75% ✓ |
| anti | 开 | 50/7/7 | 78.1% | 75.0% | +3.1pp | 零退化 ✓ |
| apex | 关 | 56/8/0 | 87.5% | 85.9% | +1.6pp | ≥80%、≤−5pp ✓ |
| apex | 开 | 61/0/3 | 95.3% | 93.8% | +1.5pp | ≤−5pp ✓ |
| 合计 | | 318/42/24 | 82.8% | 298/58/28 | +20 胜 | |

留出集（种子 33–64，384 局）：relay 52/40、anti 53/46、apex 59/58 胜，合计 **308/41/35（80.2%）** 对 round 2 的 279/64/41（72.7%）。明牌三格（`advance` 只在 `single` 房间生效）在留出集上也全部上抬；`relay/开` 62.5% 是该集合最薄的一格。

原始数据：[round3-results.jsonl](round3-results.jsonl) / [round3-summary.json](round3-summary.json)（合并后验收集）与 [round3-holdout-results.jsonl](round3-holdout-results.jsonl) / [round3-holdout-summary.json](round3-holdout-summary.json)（合并后留出集）；两个方向的独立数据分别是 `round3-clear-*`（明牌）与 `round3-fog-*`（迷雾）。诊断与负结果见 [CLEAR.md](CLEAR.md)、[ENDGAME.md](ENDGAME.md)「第 3 轮」、[ECON.md](ECON.md)。

回退：`BOT3_ADVANCE=0 BOT3_FOG_STRIKE_LEAD=0` 逐局回到 round 2（44/48/43/48/55/60）。

### 迷宫回归矩阵（`training/evaluate-maze.cjs`）

验收矩阵只跑 `random` 地图，所以单独给「relay × 迷宫 × 标准尺寸 × 明牌 × 单线 × 16 种子」（32 局）留一个回归入口：

```sh
pnpm run eval:relay-improved:maze     # WORKERS / SEED_TO 可覆盖
```

这条矩阵是 `RISK.md` 里唯一「未测量即生效」的路径（`advance.js` 依附前线规划器，而 `serial`/`closing`/`fog` 都以 800 格收口）。先测了开/关两种默认值：`advance` 在迷宫里确实生效——32 局里 13 局的结果或结束 Tick 变了——但**净值是零**（种子 1 座 0 由胜变负，种子 11 座 0 由负变胜，两边各 16 胜 14 负 2 超时）。因此按「不把没量过的规则留在未测房间」的口径加闸门：`advanceLayer()` 在走廊图上默认关闭（`planner.js` 只通过这一个入口取配置），显式 `enabled` 覆盖仍可强制开启做 A/B。

加闸门后同一矩阵 **16/14/2（50.0%）逐局与关闭时完全一致**（32/32 局 result 与结束 Tick 相同），即迷宫房间回到继承行为，零风险零收益。

### 中局曲线：12 组扫描全部回退（`ECON.md`）

在 round 2 的树上另测了「中局主城 / 增兵曲线」方向（每组 192 局明牌）：涂地换算力、后方 100 兵换主城、建造门槛双向、前线纪律形状、镜像松绑再调、截断全推兜底 / 出价、口袋锚点建城、加厚权重——没有任何一组能在 `relay/关` 与 `anti/关` 上同时抬高一胜，全部回退。两条关键读数：（1）主城上限 `limit` 在明牌房间从不绑定（`productiveTarget` 是对手主城数的函数，实测 9–27，我方整局只建 5–10 座）；（2）胜负局的中局物资几乎重合（`relay/关` t100 主城 4.75 对 4.41、兵力 497 对 498），所以中局主城数不是可加的一档，收益在收尾与出手层。数据 `round3-econ-results.jsonl` / `round3-econ-summary.json`，详细负结果表见 [ECON.md](ECON.md)。
