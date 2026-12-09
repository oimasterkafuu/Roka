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
