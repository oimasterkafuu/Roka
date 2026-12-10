# Relay 1v1 单线验收矩阵

本模板的 1v1 单线实力用两组固定矩阵验收，都是 **标准地图大小 + 单线 + 迷雾关/开 + 32 种子换边 + 3 个对手 = 384 局**，每局上限 1000 Tick：

- `random` 地图（主验收矩阵，`pnpm run eval:relay`）；
- `maze` 迷宫地图（迷宫基线矩阵，`pnpm run eval:relay:maze`）。

对手里的 `relay` 是冻结在 `main` 最后一个版本的自己（[frozen/](frozen/README.md)，`feat/relay-maze` 起点已重新冻结到 `71608f9`，v3.18.0），`anti` 是 Anti-Human，`apex` 是固定提交 `33fdac9` 的 Apex。

固定条件：

- 地图：`MAPS=random`，标准大小（`large=false`，1v1 比例 0.34，`map_size=normal`）。
- 队列：单线（`multi=false`）；视野：迷雾关（`fog_mode=visible`）与迷雾开（`fog_mode=normal`）。`explored` 不在验收范围内（见 [RISK.md](RISK.md)）。
- 种子：`relay-improved-baseline-1..32`，每个种子交换出生位打两局。**种子前缀沿用 `relay-improved-baseline`**：地图由种子名（`map_token`）生成，换前缀就是换棋盘，历史数据便无法逐局对照；它是棋盘标识，不是模板名。
- 规模：32 × 2 × 3 × 2 = **384 局**，每格（对手 × 视野）64 局；超时计入胜率分母。

两个策略都通过托管入口 `attachStrategy` 参赛，只收自己座位的开局与更新帧；引擎、增长、调度与战斗规则与正式对局一致，测试时钟每 Tick 推进 500 毫秒。

## 基线（合并前）

下表是本模板还是 `main` 上那个 `relay-bot` 时的成绩（当时的对照是同一份代码，所以 `relay` 两格是镜像标定）：

| 对手 | 视野 | 胜/负/超时 | 胜率 |
| --- | --- | --- | ---: |
| relay | 关 | 30/30/4 | 46.9% |
| relay | 开 | 31/31/2 | 48.4% |
| anti | 关 | 32/13/19 | 50.0% |
| anti | 开 | 37/17/10 | 57.8% |
| apex | 关 | 54/10/0 | 84.4% |
| apex | 开 | 53/2/9 | 82.8% |
| 合计 | | 237/103/44 | 61.7% |

镜像标定说明：两个座位跑同一份代码时 47.7% 只说明先后手与引擎执行顺序基本对称（61 胜 61 负，扣掉 6 局超时为 50.0%）。要证明提升，`relay` 一格必须明显高于 50%。

## 三个阶段与本轮结果

三个方向都按「先定点诊断、再改默认值、最后在 384 局上验收」推进，机制与负结果各有专文：

| 阶段 | 目标格 | 改了什么 | 文档 | 数据 |
| --- | --- | --- | --- | --- |
| 1 | relay 两格、anti 两格 | 单线仲裁层 `serial.js`（爆发期涂地、截断、建造纪律，明牌/迷雾两套闸门）+ 迷雾主城经济与收尾漏斗门控 | [SERIAL.md](SERIAL.md)、[ENDGAME.md](ENDGAME.md) | `results/round1-*` |
| 2 | anti 迷雾、apex 迷雾 | 迷雾出手层 `strikeScore`（修「第 200 Tick 后只剩自家合并」）+ 影子闸门下的镜像建城松绑 `mirrorBuild` | [ENDGAME.md](ENDGAME.md)、[MIRROR.md](MIRROR.md) | `results/round2-*` |
| 3 | relay 明牌、anti 明牌 | 明牌推进行军 `advance.js`（`single` 房间把夺取抬回合并带）+ 迷雾「最重一股」集中出价 `strikeLead` | [CLEAR.md](CLEAR.md)、[ENDGAME.md](ENDGAME.md) | `results/round3-*` |

当前默认在验收集（种子 1–32）上的成绩：

| 对手 | 视野 | 胜/负/超时 | 胜率 | 基线 | 差 |
| --- | --- | --- | ---: | ---: | ---: |
| relay | 关 | 53/10/1 | **82.8%** | 46.9% | +35.9pp |
| relay | 开 | 48/15/1 | 75.0% | 48.4% | +26.6pp |
| anti | 关 | 50/2/12 | 78.1% | 50.0% | +28.1pp |
| anti | 开 | 50/7/7 | 78.1% | 57.8% | +20.3pp |
| apex | 关 | 56/8/0 | 87.5% | 84.4% | +3.1pp |
| apex | 开 | 61/0/3 | 95.3% | 82.8% | +12.5pp |
| 合计 | | 318/42/24 | **82.8%** | 61.7% | +21.1pp |

留出集（种子 33–64，同一矩阵 384 局，用来检查不是对这 32 个种子过拟合）：relay 52/40、anti 53/46、apex 59/58 胜，合计 **308/41/35（80.2%）**；六个格都不低于基线。原始数据在 [results/](results)：

| 文件 | 内容 |
| --- | --- |
| `baseline-*` | 合并前基线（上表，237/103/44） |
| `round1-*` / `round2-*` / `round3-*` | 三个阶段各自的验收集（`round2-*` 是阶段 2 合并后的检查点） |
| `round2-holdout-*` / `round3-holdout-*` | 留出集（种子 33–64） |
| `maze-*` | 旧迷宫回归矩阵（32 局，`advance` 闸门证据） |
| `maze-baseline-*` | 迷宫基线矩阵（`feat/relay-maze` 起点，384 局） |
| `maze-round1-*` | 迷宫第一阶段合并后（走廊战术 + 迷雾整包，384 局） |
| `maze-round2-*` | 迷宫第 23 轮（迷雾走廊收入上限，384 局） |
| `maze-round2-holdout-*` | 第 23 轮留出种子 33-48（`relay,anti` × 迷雾，64 局） |
| `maze-round3-*` | 迷宫第二阶段最终（收入上限 + 明牌走廊敌格定价，384 局） |
| `regression-baseline-*` | 防退化屏幕（`feat/relay-maze` 起点，64 局） |
| `post-merge-*` / `post-merge-holdout-*` | 全量并入 `relay-bot` 之后用冻结对照重跑的同一矩阵：**384/384 与 384/384 逐局一致**（结果与结束 Tick 全同），迷宫 32/32 一致 |

（这些 JSON 是当时的运行记录，`settings.bot` 字段里保留着历史上的模板路径；注意与仓库根目录 `relay-bot/baseline-results.jsonl` 区分——后者是本模板更早一支 2048 局历史基线，见 [BASELINE.md](BASELINE.md)。）

## 迷宫基线矩阵

`random` 地图的验收矩阵不覆盖走廊地形，所以迷宫单独跑同一套矩阵（对手 `relay`/`anti`/`apex` × 标准尺寸 × 单线 × 迷雾关/开 × 种子 1–32 换边 = 384 局）：

```sh
WORKERS=12 pnpm run eval:relay:maze     # 默认即 384 局；SEED_TO / WORKERS / OUT / SUMMARY 可覆盖
```

`feat/relay-maze` 分支起点的基线（候选与对照同源，`sourceSha256` 两边同为 `d6abf03…`，即 `main` `71608f9` 的逐字节冻结），数据 `results/maze-baseline-*`：

| 对手 | 视野 | 胜/负/超时 | 胜率 |
| --- | --- | --- | ---: |
| relay | 关 | 31/31/2 | 48.4% |
| relay | 开 | 25/25/14 | 39.1% |
| anti | 关 | 60/1/3 | 93.8% |
| anti | 开 | 42/19/3 | 65.6% |
| apex | 关 | 44/18/2 | 68.8% |
| apex | 开 | 59/3/2 | 92.2% |
| 合计 | | 261/97/26 | **68.0%** |

按对手汇总：`anti` 102/20/6（79.7%）、`apex` 103/21/4（80.5%）、`relay` 56/56/16（43.8%）。

镜像标定：`relay` 两格的**决胜局**正好各 31/31 与 25/25，说明先后手与引擎执行顺序对称；胜率低于 50% 的部分全部是超时（迷雾单线镜像在迷宫里会互相卡住 14 局）。所以在这组矩阵上要证明提升，`relay` 两格必须明显超过上表的 48.4% / 39.1%，而不只是过 50%。

`RISK.md` 里 `advance.js` 的迷宫闸门（`advanceLayer()` 在走廊图上默认关闭）由 `advance.test.cjs` 与 `strategy.test.cjs` 断言；闸门开关的逐局一致性来自旧的 32 局屏幕（`results/maze-*`），这组 384 局矩阵是它之上的更大样本。

### 第一阶段（`feat/relay-maze`）

三支并行实验（迷雾整包、走廊战术、明牌封顶）合并后，同一套 384 局矩阵，数据 `results/maze-round1-*`：

| 对手 | 视野 | 基线 | 合并后 | 胜率 | 基线 |
| --- | --- | --- | --- | ---: | ---: |
| relay | 关 | 31/31/2 | 47/16/1 | **73.4%** | 48.4% |
| relay | 开 | 25/25/14 | 49/15/0 | **76.6%** | 39.1% |
| anti | 关 | 60/1/3 | 62/0/2 | 96.9% | 93.8% |
| anti | 开 | 42/19/3 | 42/5/17 | 65.6% | 65.6% |
| apex | 关 | 44/18/2 | 52/12/0 | 81.3% | 68.8% |
| apex | 开 | 59/3/2 | 63/0/1 | 98.4% | 92.2% |
| 合计 | | 261/97/26 | 315/48/21 | **82.0%** | 68.0% |

两次独立运行逐格逐局相同（确定可复现）。三处机制：走廊涂色期延长（`SINGLE_FROM 250 → 350`）、走廊王冠下限（明牌/迷雾各 4，`mazeCrown`）、迷雾走廊整包（`fog.js` 不再排除迷宫 + 唯一储备 26 + 涂色 350 + 前沿 200 + 走廊王冠经济 + 目标场常驻）。细节与消融见 [BOT3_MAZE.md](BOT3_MAZE.md) 第 12、21、22 轮。

已知代价：`anti` 迷雾的 14 个负局变成 14 个 1000 Tick 超时（胜率与基线相同）。`BOT3_MAZE_CROWN_FOG=5` 能把这一格换回 75.0%，代价是 `relay` 迷雾从 76.6% 降到 65.6%。

### 第二阶段（`feat/relay-maze`，第 23-24 轮）

两支实验各自只动一处，合并后共用一个矩阵，数据 `results/maze-round3-*`：

| 对手 | 视野 | 第 22 轮 | 现在 | 胜率 | 目标 |
| --- | --- | --- | --- | ---: | --- |
| relay | 关 | 47/16/1 | **49/15/0** | **76.6%** | >=75% |
| anti | 开 | 42/5/17 | **51/2/11** | **79.7%** | >=75% |
| relay | 开 | 49/15/0 | 49/15/0 | 76.6% | 零退化 |
| apex | 关 | 52/12/0 | **53/10/1** | 82.8% | 零退化 |
| anti | 关 | 62/0/2 | **63/0/1** | 98.4% | >=90% |
| apex | 开 | 63/0/1 | **64/0/0** | 100.0% | >=90% |
| 合计 | | 315/48/21 | **329/42/13** | 85.7% | - |

- **第 23 轮**（`results/maze-round2-*`）：`anti/maze/fog` 的 17 个超时不是缺目标，是中局赢下地图后被王座复利反超；开放图的迷雾经济（`fog.js` `homes = 8`）是走廊上唯一会开的收入门。走廊独占新开关 `BOT3_FOG_MAZE_HOMES`（默认 14，`0` 回落 8）把这一格从 42 抬到 51，`apex` 迷雾 63 抬到 64，`relay` 迷雾保住 49（轨迹变了但胜负不变，余量为 0）。留出 33-48：`anti` 24 抬到 27。
- **第 24 轮**（`results/maze-round3-*`）：`relay/maze/clear` 的 17 个非胜局里有 14 个在 t100 已落后，可回收窗口是 t50-99 -- 负局把 3.3 个 Tick 多花在自身合并上，却少占 2.2 次中立格、少打 1.6 次敌格。原因是 `serial` 在迷宫退出、前线规划器 t350 才到，一个**确切吃得下**的敌方格只有 60-150 分，低于自身合并的 60-250 分。新开关 `BOT3_MAZE_STRIKE`（默认 250，`0` = 关）在明牌走廊、前线规划器未接管时把 `send > units[j]` 的敌格抬到 `250 + min(60, 6*sqrt(send)) + min(40, 2(send-units[j]))`，地盘比超过 1.5 倍时退场。留出 33-64：`relay` 44 抬到 49，`apex` 46 抬到 52，`anti` 63 抬到 64。

两次合并的验证：明牌三格在迷雾改动下逐局 `result`/`tick`/`investments` 全同；迷雾三格在明牌改动下 64/64 逐局相同（`clearSerial` 与 `isMazeBoard` 门控互相正交）；随机图防退化屏幕 64 局 **0 次翻转**（28/28/8，与基线逐局相同）；完整矩阵两次独立运行逐格逐局相同。

合并树的留出段（种子 33-48，192 局，数据 `results/maze-round3-holdout-*`）：`relay` 明牌 25/32（78.1%）、`anti` 明牌 32/32、`apex` 明牌 25/32（78.1%）、`anti` 迷雾 27/32（84.4%）、`apex` 迷雾 30/32（93.8%）、**`relay` 迷雾 17/32（53.1%）**。两个新机制在留出段上都站得住（明牌镜像 78.1%，anti 迷雾 84.4%），只有迷雾镜像这一格在留出段明显更弱 —— 它在 1-32 上的 49 胜没有余量，是下一阶段的首要目标。

## 防退化屏幕

改动过程中先用一个便宜的子集截住退化：`relay` 冻结对照 × `random` × 标准尺寸 × 单线 × 迷雾关/开 × 种子 1–16 换边 = **64 局**（种子是验收矩阵的前半）。它与验收矩阵同前缀、同模式位，所以每一局都能在完整矩阵里找到配对项。

```sh
WORKERS=12 pnpm run eval:relay:regress  # 默认即 64 局
node bot-template/relay-bot/training/compare.cjs \
  data/scratch/relay-regress.jsonl \
  bot-template/relay-bot/results/regression-baseline-results.jsonl
```

`feat/relay-maze` 起点的参考成绩（同样是对照同源，镜像标定），数据 `results/regression-baseline-*`：

| 对手 | 地图 | 视野 | 胜/负/超时 | 胜率 |
| --- | --- | --- | --- | ---: |
| relay | random | 关 | 14/14/4 | 43.8% |
| relay | random | 开 | 14/14/4 | 43.8% |
| 合计 | | | 28/28/8 | **43.8%** |

两个视野格的决胜局都是 14/14，8 个超时是单线镜像的互锁。用 `compare.cjs` 对这份参考做配对比较：只要翻转出现「胜 → 负/超时」就是退化，屏幕通过后才值得跑完整 384 局。

## 当前默认值

| 位置 | 开关 | 默认 | 作用 |
| --- | --- | ---: | --- |
| `serial.js` | `rush` / `fill` / `cut` | 9000 / 0 / 2000 | 爆发期涂地优先、加厚（实测 0 更优）、截断出价 |
| `serial.js` | `cutMin` / `cutMinFog` | 8 / 50 | 明牌下割断精确；迷雾视野会高估小口袋 |
| `serial.js` | `build` / `mirrorBuild` | 100 / 50 | 后方建造纪律；影子层判定为镜像时按引擎价 50 |
| `closing.js` | `minCrowns` / `armyFloor` | 10 / 1.35 | 收尾漏斗只在对手真的铺开时接管 |
| `fog.js` | `homes` / `invest` | 8 / 开 | 迷雾单线的主城上限与 100 兵后方建城 |
| `fog.js` | `econTurn` / `econLand` | 0 / 1.3 | 主城经济只在「我方地盘 ≥1.3 倍对手」时开 |
| `fog.js` | `strike` / `strikeTurn` / `strikeLead` | 1600 / 200 / 250（t300 起） | 迷雾后半局把打得动的敌格抬到合并之上，并集中喂一条轴线 |
| `advance.js` | `delta` / `minSend` | 90 / 16 | 明牌房间把「沿主城距离场向前、引擎会结算」的夺取抬到内在合并带之上 |

逐层回退：`BOT3_SERIAL=0`、`BOT3_CLOSING=0`、`BOT3_FOG=0`、`BOT3_ADVANCE=0`、`BOT3_FINISH=0`（对应文档里有每一层的单独数据）；回到合并前：以上全部置 0。

## 复现

```sh
pnpm install --frozen-lockfile
pnpm run build
WORKERS=10 pnpm run eval:relay        # 384 局随机图验收矩阵
WORKERS=12 pnpm run eval:relay:maze   # 384 局迷宫基线矩阵
WORKERS=12 pnpm run eval:relay:regress # 64 局防退化屏幕（relay × random × 种子 1–16）
pnpm run eval:relay:compare <候选.jsonl>  # 与基线配对比较（按 对手/地图/视野/队列/种子/出生位 对齐）
```

`eval:relay` 的默认值就是上表矩阵（`SEED_FROM=1 SEED_TO=32 OPPONENTS=relay,anti,apex MAPS=random MODES=000,010 TICKS=1000`），逐种子分片并行，结果默认写到 `data/scratch/relay-results.jsonl` 与 `data/scratch/relay-summary.json`（`OUT` / `SUMMARY` 可改）。`MODES` 三位依次是大图、迷雾、多线：`000` 是标准图明牌单线，`010` 是标准图迷雾单线。单格快跑可用 `SEED_FROM=1 SEED_TO=1 WORKERS=1`。

评测使用 Node 模拟时钟，地图由种子复现；同机同参数下 384 局可逐局复现，不同机器负载可能改变策略的 CPU 预算分支，从而影响个别对局。

## 调参时的一个陷阱

评测在同一个 Node 进程里挂两个座位，通用 `BOT3_*` 环境变量对**双方**同时生效（冻结对照也读同名开关）。因此「只改我方」的 A/B 必须改本模板的代码默认值，或走本模板独有的变量名（`BOT3_SERIAL_*`、`BOT3_FOG_ECON_*`、`BOT3_ADVANCE*`）；用通用变量扫参会把对照席位一起改掉，结论只对「双方同改」成立。

## 诊断工具

- `training/trace-endgame.cjs`：单局逐 Tick 导出真实棋盘、双方发出的指令与引擎实际执行的指令（`CELLS=0` 只留汇总行）。
- `training/endgame-table.cjs`：多个结果 JSONL 的逐格胜/负/超时与相对基线的差值。
- `training/compare.cjs`：按单元格（对手/地图/视野/队列/种子/出生位）配对比较候选与基线。
