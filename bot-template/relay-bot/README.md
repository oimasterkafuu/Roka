# Relay

现行 Relay 集成了原 Bot 3.0 的小图 1v1 策略研究，保留原版 Relay 的开局与协议行为。

## 1v1 单线（随机图 / 标准尺寸）的验收矩阵

本模板的 1v1 单线实力用固定矩阵验收：对手为冻结在 `main` 最后一个版本的 Relay（`frozen/`，见 [frozen/README.md](frozen/README.md)）、`anti-human-bot` 与 `apex-bot`；标准尺寸、单线、迷雾开/关，32 种子换边，每局 1000 Tick，各 384 局，`random` 与 `maze` 两套地图各跑一遍；另有地中海/群岛要塞 64 种子、1536 局的专项矩阵。逐格胜/负/超时与机制默认值见 [EVALUATION.md](EVALUATION.md)，合并历史工作的逐层记录见 [MEDIT-ISLANDS.md](MEDIT-ISLANDS.md)。原始数据在 [results/](results)（`baseline-*` 是随机图改动前，`round3-*` 是随机图当前默认，`maze-baseline-*` 是迷宫基线矩阵，`maze-round1-*` 是迷宫第一阶段合并后，`maze-round2-*`/`maze-round3-*` 是第二阶段（含留出段 `maze-round2-holdout-*`），`maze-round4-*`~`maze-round6-*` 是第三阶段（含 33-64、97-128 段留出），`regression-baseline-*` 是 64 局防退化屏幕，`medit-islands-baseline-*` 是岛岸 1536 局基线，`medit-islands-merged-*` 是合并 medit-bot + islands-bot 后的 1312/171/53，`medit-islands-retune-*` 是群岛明牌再定标 1326/156/54，`medit-islands-tail-*` 是群岛迷雾尾巴 1333/151/52，`medit-islands-final-*` 是地中海迷雾近等价 + 群岛尾巴 1335/148/53，`medit-islands-bursttie-*` 是群岛爆发近等价 1341/145/50）。

```sh
pnpm run build
WORKERS=10 pnpm run eval:relay          # 384 局随机图验收矩阵
WORKERS=12 pnpm run eval:relay:maze     # 384 局迷宫基线矩阵（relay/anti/apex × 迷宫 × 明牌/迷雾 × 32 种子换边）
WORKERS=12 pnpm run eval:relay:regress  # 64 局防退化屏幕（relay 对照 × 随机图 × 明牌/迷雾 × 16 种子换边）
WORKERS=12 pnpm run eval:relay:medit-islands # 1536 局地中海/群岛要塞（64 种子换边）
pnpm run eval:relay:compare <候选.jsonl> # 与基线配对比较
pnpm run test:relay
```

本轮（三个阶段的 1v1 提升）新增模块：`serial.js`（单线仲裁：爆发期涂地、截断、建造纪律，[SERIAL.md](SERIAL.md)）、`advance.js`（明牌房间的推进行军，[CLEAR.md](CLEAR.md)）、`closing.js` 的收尾门控（[ENDGAME.md](ENDGAME.md)）、`fog.js` 的迷雾出手与主城经济（[ENDGAME.md](ENDGAME.md)、`MIRROR.md`）、`shadow` 影子闸门下的镜像建城松绑（[MIRROR.md](MIRROR.md)）、中局经济负结果（[ECON.md](ECON.md)）、非验收模式的静态退化面（[RISK.md](RISK.md)）。

岛岸合并新增模块：`serply.js` / `serply2.js`（明牌镜像的串行搜索，[MEDIT-ISLANDS.md](MEDIT-ISLANDS.md)）、`mcrown3.js`（主城开工时点）、`mfinish.js`（镜像收尾门控）、`islands.js`（群岛爆发期圈地），以及 `fog.js` 的迷雾反打、守备保留合并、精确攻击模式与迷雾经济重定标。影子/`serply2` 的模型指向 `frozen/`（实际 `relay` 对手）；迷宫房在 `planner.js` 恢复 v3.19 的迷雾默认值，避免岛岸改动移动走廊矩阵。

下文是 Relay 世代的调参记录（多线、迷雾、迷宫、超随机等），路径与数字都描述本模板自身的历史；1v1 单线的验收结论以上面这一节与 [EVALUATION.md](EVALUATION.md) 为准。

现行 Relay 集成了原 Bot 3.0 的小图 1v1 策略研究，保留原版 Relay 的开局与协议行为。本节给出运输线防守的配对实测。后文 2048 局基线与各轮总结使用历史评测数据。

### 明牌多线的运输线和主城防守

双人明牌多线摊开后，两个各有 2 兵的来源可以在同一 Tick 各出 1 兵攻击同一敌格。规划器在现有批次上试走，要求所有己方订单能执行、守住切口，而且比原单多孤立一支有机动兵的敌军。安全后方从 T50 起可先接收相邻驻军，随后按序建指挥所并升主城。普通地完整投资需 100 兵，已有指挥所升级需 50 兵。能保护大块补给的割点也可先建指挥所。

与 `3aa10a3` 换席配对 448 局，双方均为 **367 胜、72 负、9 超时**，逐局胜负相同。超级随机对 apex 的种子 15、seat0，第二主城从 T165 提前到 T119，由真实引擎在 T119 连续执行建造和升级。明牌多线 256 局中两版均执行 7 次建造、7 次升级。逐局建造事件在评测输出 `investments` 中，格式为 `[Tick, b或c, 行, 列]`。

一对一明牌多线在生成整批订单后，检查唯一主城、下一步可能被夺的割点和已孤立的驻军。`supply-defense.js` 用 `msim` 按下一 Tick 的席位顺序比较原单、补防、截击与恢复连通的候选。远程回援与发育留兵要求领土和连通产兵格都达到对手的两倍，按敌军沿一条最短路可合并的驻军和主城到敌军抵达前的自然增长估算缺口。近敌与割点可直接触发防守。`planner.js` 按最终发出的批次更新落点、走廊和队列历史。

与 `3f59578` 配对实测，每局上限 1000 Tick，按胜/负/超时计。`mega_random` 原 96 对 **74/22/0 → 79/17/0**，小图 256 对 **202/45/9 → 204/43/9**。三场首轮退化均恢复胜局，群岛 apex 种子 7 seat1 在 T176 胜、群岛 anti 种子 19 seat1 在 T869 胜、地中海 v2 种子 7 seat0 在 T171 胜。原 352 对相对基线有 7 场负转胜。另取 12 个独立种子确认 `mega_random`，96 对 **81/15/0 → 84/12/0**，其中 4 场负转胜，冻结 relay 种子 25 seat0 由 T379 胜转为 T227 负。最终策略逐帧决策 P95 在原超级随机组为 10.39 ms、小图全组为 2.70 ms、独立组为 4.56 ms。

原档 `p6ueRsAdQi3i` 固定对手操作，最终策略从 T44 或 T61 接管，均在 T89 守剩 8 兵、68 格全部连通。T75 才接管仍失守。回放在 T89 截止。可用下列命令复查 T61 以后的逐格状态、订单与耗时。

```sh
node bot-template/relay-bot/training/replay-duel.cjs data/replays/p6ueRsAdQi3i.rpl 2 61
```

该工具用指定席位的托管入口处理实时帧，在原档最后一 Tick 停止。常规评测可设 `DECISION_TIMING=1`，每局 JSON 的 `decisionMs` 按输入帧 Tick 记录同步耗时。

当前主线已合入迷宫走廊相位、单线收尾纵队、迷雾单线层、第 7–13 轮的默认层（先涂地、影子预测、迷雾迷宫、反向救援、群岛、抢地、沼泽惩罚 + 武装斩杀），第 15–16 轮的多线扩张形状层与持续施压层，第 17–18 轮的三 Tick 精确搜索，第 19 轮的两个后方主城层，以及第 20 轮的岛屿浅层取兵、走廊层与草地迷雾补环，并同步上游 relay 的 opening/reinforcement pricing 与多线 burst 移除。最终小图 1v1 基线为 **1759/237/52（85.9%）**，较第 13 轮基线 1688/299/61 **+71 胜且逐格零退化**；Relay 单线 8 格全部 >=65%，多线 8 格 56.3%–96.9%（六格达标：random 明牌 68.8%、maze 明牌 68.8%、arch 明牌 81.3%、arch 迷雾 78.1%、med 明牌与迷雾均 96.9%；两格 18/32 未达标，证据见 [MULTI.md](MULTI.md)、[ROUND19-ROUNDUP.md](ROUND19-ROUNDUP.md) 与 [ROUND20-ROUNDUP.md](ROUND20-ROUNDUP.md)）。完整矩阵见 [BASELINE.md](BASELINE.md)，后续方向见 [NEXT.md](NEXT.md)，第 15–16 轮汇总见 [ROUND16-ROUNDUP.md](ROUND16-ROUNDUP.md)。

## 基线（新引擎，最终）

对手为 Apex / Anti-Human / Bot(2.0) / Relay，官方小图，随机、迷宫、群岛、地中海四种地图，迷雾开/关、多线开/关，每格 32 局（16 个种子 × 双方换边），每局上限 1000 Tick，共 2048 局。胜 = 对手先被淘汰，负 = 自己先被淘汰，超时 = 到达 1000 Tick 时双方仍存活。

引擎为上游 `6821598`（多线 burst 已移除），relay 对手为同步上游后的最新版本。项目初始的 1490/424/134 使用旧引擎与旧 relay，只能作为历史记录，不能与新引擎逐格比较。

| 对手       | 局数 |   胜 |  负 | 超时 |  胜率 |
| ---------- | ---: | ---: | --: | ---: | ----: |
| Apex       |  512 |  471 |  28 |   13 | 92.0% |
| Anti-Human |  512 |  455 |  35 |   22 | 88.9% |
| Bot(2.0)   |  512 |  463 |  37 |   12 | 90.4% |
| Relay      |  512 |  370 | 137 |    5 | 72.3% |
| 合计       | 2048 | 1759 | 237 |   52 | 85.9% |

| 地图   | 局数 |  胜 |  负 | 超时 |  胜率 |
| ------ | ---: | --: | --: | ---: | ----: |
| 随机   |  512 | 428 |  66 |   18 | 83.6% |
| 迷宫   |  512 | 436 |  69 |    7 | 85.2% |
| 群岛   |  512 | 442 |  63 |    7 | 86.3% |
| 地中海 |  512 | 453 |  39 |   20 | 88.5% |

| 模式        | 局数 |  胜 |  负 | 超时 |  胜率 |
| ----------- | ---: | --: | --: | ---: | ----: |
| 全图 / 单线 |  512 | 408 |  88 |   16 | 79.7% |
| 全图 / 多线 |  512 | 473 |  39 |    0 | 92.4% |
| 迷雾 / 单线 |  512 | 406 |  74 |   32 | 79.3% |
| 迷雾 / 多线 |  512 | 472 |  36 |    4 | 92.2% |

非 Relay 三对手全部 >=50% 且无负向格；Relay **14/16 格达标**——单线 8 格 65.6%–71.9%，多线 random 明牌 68.8%、maze 明牌 68.8%、arch 明牌 81.3%、arch 迷雾 78.1%、med 明牌与迷雾均 96.9%，其余两格 18/32（证据见 [MULTI.md](MULTI.md)、[ROUND16-ROUNDUP.md](ROUND16-ROUNDUP.md)、[ROUND17-ROUNDUP.md](ROUND17-ROUNDUP.md)）。完整 64 格逐项数据见 [BASELINE.md](BASELINE.md)，原始逐局记录见 [baseline-results.jsonl](baseline-results.jsonl) 与 [baseline-summary.json](baseline-summary.json)。

## 结构

- `strategy.js`：托管/CLI 共用入口，维护座位、队列序号、帧同步与心跳。
- `planner.js`：逐 Tick 决策；处理扩张、建造、战役、救援与迷雾记忆。
- `opening.js`：前 24 Tick 的等待、汇兵与并行扩张规划。
- `single-front.js`：单线对手评估、补给切断、围城与集结路线。
- `maze.js`：迷宫（走廊）层：地图判定、集中式前线规划器的推迟启用、走廊王冠下限、可选的走廊换线纪律，以及明牌走廊的两处中局交换——割断定价 `BOT3_MAZE_SEVER`（默认 `1`，打开 `./cut` 的 `cutValue`，只开明牌走廊）与「列对列」追击 `BOT3_MAZE_DUEL`（默认 `320`，`DUEL_MARGIN=1.2`、`DUEL_NEAR=4`、`DUEL_UNTIL=250`）；`relay/maze/clear` 49 → **52**（种子 1-32），见 [BOT3_MAZE.md](BOT3_MAZE.md)「第 25 轮」。
- `closing.js`：小图单线终局的收尾层（见下节），默认开启。
- `land.js`：沼泽重图抢地层：按地形结构（沼泽占比）判定地图，在明牌单线、我方地盘落后于对手时停用收尾漏斗（默认开启，`BOT3_LANDFIRST=0` 关闭；`BOT3_LAND_CAPTURE`/`_PAINT`/`BOT3_LANDBURST`/`BOT3_ISLANDCROWN` 为实测为负、默认关闭的可开关项，见 [LAND.md](LAND.md)）。
- `kill.js`：单线斩杀层（第 13 轮起默认开启，但只在影子层 `armed`——已证明对手是被重放的 relay 规划器——时生效；`BOT3_FINISH=0` 关闭，`BOT3_FINISH_ARM=0` 去掉门控，见 [SHADOW.md](SHADOW.md)）。
- `multi.js`：多线 focus 层（burst 已随上游移除而默认关闭；默认关闭，`BOT3_MULTI=1` 开启，见 [MULTI.md](MULTI.md)）。
- `mshape.js`：多线房间扩张形状层（第 15 轮，**默认开启**，`BOT3_MSHAPE=0` 回基线）：把继承的 16 单上限放开到全部候选、让「会废掉一次占领的合并」排在占领之后（引擎里合并目标当 Tick 不能出手，`strategy.js` 又会在队列非空时跳过规划）、并在已大幅领先或走廊按实测退场；实测默认值 `SLOTS=64 STEAL=100 LEAD=110`：Relay 多线 8 格 512 局 +10 胜、全量 2048 局 +6 胜且零退化；与 `mhalf.js` 组合后全量 1702/290/56（+14，零退化），因此默认开启（见 [ROUND15-MSHAPE.md](ROUND15-MSHAPE.md)）。
- `mhalf.js`：多线房间「持续施压」层（第 16 轮，**默认开启**，`BOT3_MHALF=0` 回基线）：按我方领土到前线环的跳数场重新排序**自己的合并**——把「补满一个本 Tick 无法出兵、补后达到 3 兵（全冲推出的下限）」的合并排到最前（跳数越深扣分越多），并把补不满的合并压到占领之下；另有一条默认关闭的 `retain` 模式策略（半兵保留滚动驻军）。实测（`mshape` 之上）：种子 1–16 的 256 局 `129 → 136`（+7，random 明牌 21/32 达标），独立半区 17–32 回吐 `-6`，合计 512 局基本持平；但全量 2048 局 `1702/290/56`（83.1%，相对上一版基线 +14、逐格零退化，组合基线成立），因此随 `mshape` 一起默认开启；`retain` 模式因「占领至少需要三兵」在结构上惰性，保持默认关闭（见 [ROUND16-MHALF.md](ROUND16-MHALF.md)）。
- `mtune.js`：多线评估的自博弈调参层（第 17 轮，默认关闭，`BOT3_MTUNE=1` + `BOT3_MTUNE_JSON` 开启）：用一个 JSON 球（14 个加性分数权重 + 7 个 mshape/mhalf 旋钮，默认值即第 16 轮数值）统一拥有多线房间的占领/敌格/合并/拱形/切断/脉冲/王冠行军/防御价格与订单上限、领先门控，只改分数、不新增机制；配套 `bot-template/relay-bot/training/tune.cjs` 在真实引擎上做可续跑的坐标下降/随机重启搜索（种子 1–8 训练、9–16 选择、17–32 确认）。实测：107 个候选在 128 局训练块上只散布在 60–70 胜，冻结权重 1–16 为 `136 → 140`、17–32 为 `119 → 120`、全量 2048 局净 0 胜（4 格 +7 / 4 格 −7），每格均未达 65%，因此默认关闭（见 [ROUND17-MTUNE.md](ROUND17-MTUNE.md)）。
- `m2ply.js` + `msim.js` + `mqueue.js`：多线精确搜索层（第 17–18 轮，**默认开启**，`BOT3_M3PLY=0` 关闭；`BOT3_M2PLY=1 BOT3_M3PLY=0` 复现第 17 轮两 Tick 版本）：`msim` 是引擎的精确一 Tick 仿真（增长、多线队列的链式/成环/建造背压、推兵与 1:1 互损、连通性减半与衰减、主城斩杀），`mqueue` 重放 relay 的规划器预测它下一 Tick 的整批指令（整盘逐格校验门，任何漂移即停用），`m2ply` 用三 Tick 仿真 + 「剩余脉冲折现」的地盘估值（外加兵力、主城安全、环宽、断链）在规划器候选之外补充它从不提出的横向合并与一对多灌兵，超过余量才改选。实测：512 局明牌多线 51.4% → 57.6%，验收屏 256 局 136 → 143（random 明牌 68.8%、med 明牌 65.6% 过线），全量 2048 局 1702 → 1709 且零退化，8.2ms/Tick、改选率 30%（见 [MSIM.md](MSIM.md)、[ROUND18-MSEARCH3.md](ROUND18-MSEARCH3.md)）。
- `mazerush.js`：走廊（迷宫）多线层（第 20 轮，**默认开启**，仅迷宫多线，`BOT3_MAZERUSH=0` 关闭）：按 `mhalf` 走廊路由重排通道合并、向环格追加多路灌兵、迷雾里给十六单一个走廊分支目标；maze 明牌 18→22、迷雾 16→18。
- `foggrass.js`：草地迷雾补环节奏层（第 20 轮，**默认开启**，仅 `fog ∧ multi ∧ 沼泽<25% ∧ 非走廊`，`BOT3_FOGRASS=0` 关闭）：脉冲帧补环合并会压过它正在武装的占领（脉冲 Tick 我们拿 10.1 格、relay 16.7 格），降低该帧的重载奖励即可收回；random 迷雾 17→19。
- `mcrown2.js` 岛屿浅层取兵：`BOT3_MCROWN2_SHALLOW=55` 默认开启，岛屿图（沼泽≥55%）把后方金库的采集带整体下移一跳；arch 迷雾 19→25。
- `bankgate.js`：几何门控后方主城层（第 19 轮，**默认开启，仅明牌房间**，`BOT3_BANKGATE=0` 关闭）：第 18 轮的后方金库机制 + 实测几何门控（前线无中立地可拿、后方盆地存得住兵、地盘不领先），把 hop≥3 的搁浅兵力汇成主城；随机图实测为「管道」因此被排除，迷雾房间交给 `mcrown2.js` 的迷雾版（分工比任一层全房间实测 +4 胜）。
- `mcrown2.js`：沼泽迷雾后方主城层（第 19 轮，**默认开启**，`BOT3_FOGBANK=0` 关闭）：只在迷雾房间且全图沼泽占比 ≥30%（迷雾下仍可见）时启动，把 hop≥3 的搁浅兵力沿 BFS 场一格一格汇入后方金库，50 兵建指挥所、再 50 兵升主城（+1 兵/Tick）；实测迷雾多线 65 → 82 胜（med 迷雾 30/32），其余 62 格 0.0pp（`BOT3_MCROWN2=1` 是第 18 轮不分迷雾的全图版本，实测 3 格退化）。第 20 轮（默认关闭，`BOT3_MCROWN2_SHALLOW`）：在沼泽占比 ≥55% 的岛上把汇兵带从 hop≥3 缩短到 hop≥2——群岛的金库被第一次 50 兵建城抽干，能补满主城的那部分兵力恰好浅一跳；`relay/archipelago/fog/multi` 19 → **24/32**（独立半区 18 → 21），其余 15 个 Relay 格逐局一致、Relay 半区 +5 胜，见 [ROUND20-ARCHFOG.md](ROUND20-ARCHFOG.md)。
- `mtune.js`：多线评分自博弈调参层（第 17 轮，默认关闭，`BOT3_MTUNE=1` + `BOT3_MTUNE_JSON`）：一个 JSON 球持有 14 个加性评分权重与 7 个层旋钮，配合 `bot-template/relay-bot/training/tune.cjs`（128 局 16 秒、内容哈希可续跑）；最佳冻结集在样本内 +4 但样本外 +1、全量净 0，因此保留为工具而不是默认路径（见 [ROUND17-ROUNDUP.md](ROUND17-ROUNDUP.md)）。
- `fog.js`：迷雾单线前线瞄准/柱状推进层（默认开启，`BOT3_FOG=0` 关闭；第 21 轮起走廊（迷宫）也不再排除，`BOT3_FOG_MAZE=0` 回到旧路径）。柱状推进的「先涂地」封顶默认开启（`BOT3_FOG_PAINT3=0` 回到 round-4 基线，见 [BOT3_FOG.md](BOT3_FOG.md)）。迷雾出手层 `strikeScore` 默认开启（`BOT3_FOG_STRIKE` 默认 `1600`、`BOT3_FOG_STRIKE_TURN` 默认 `200`）：把「可见且推得下的敌格」抬到 1600 档，修掉第 200 Tick 之后每 200 Tick 只有 0–4 次出手、其余全是自家合并的死循环（见 [ENDGAME.md](ENDGAME.md)「第 2 轮」）。`BOT3_FOG_INVEST_SCORE`（默认等于 `INVEST_SCORE` 700）与 `BOT3_FOG_ECON_PEAK`（默认关）是实测为负的诊断开关。
- `fog-multi.js`：迷雾多线 burst 土地竞赛门控（多线 burst 移除后默认关闭，`BOT3_FOG_MULTI=1` 开启，见 [BOT3_FOG.md](BOT3_FOG.md)）。
- `fog-maze.js`：迷雾迷宫层：走廊目标场、中立格涂色加分、柱状推进、换线纪律与王冠经济门控（第 11 轮起默认开启，`BOT3_MAZEFOG3=0` 关闭，见 [BOT3_MAZE.md](BOT3_MAZE.md)）。第 21 轮起它也是**迷雾局走廊**的唯一所有者：目标场在层退场（`known`/`endTurn`）后仍保留（`mazeFogRoom && !clearSerial`），储备 `BOT3_FOG_MAZE_GUESS`（默认 `26`，走廊唯一储备值）、涂色分 `BOT3_FOG_MAZE_CAPTURE`（`350`）、前沿加成 `BOT3_FOG_MAZE_HARASS`（`200`），并新增走廊王冠经济 `BOT3_FOG_MAZE_CROWN_TURN`（`250`）/`_CROWN_LAND`（`25`）/`_CROWN_HOMES`（`8`）/`_CROWN_MASS`（`100`）/`_CROWN_KNOWN`（关）；`relay/maze/fog` 25/25/14 → **46/17/1**（种子 1-32），明牌格逐字节不变。
- `fog-oracle.js`：迷雾情报层：用未迷雾的排行榜反推对手内部驻军密度、剩余中立格与王冠数（默认关闭，`BOT3_FOGORACLE=1` 开启，见 [BOT3_FOG_ORACLE.md](BOT3_FOG_ORACLE.md)）。
- `cut.js`：隔离/切断经济学实验层（默认仅反向救援 `BOT3_CUTSAVE` 开启：`_MIN=10 _BEHIND=1 _SHARE=10`；其余时间/定价/加固/多线开关默认关闭；`BOT3_CUTSAVE=0` 关闭，见 [CUT.md](CUT.md)）。
- `strategy.test.cjs`：短局穷举、峡谷、迷宫判定、收尾层、斩杀层、多线/迷雾层与协议回归。
- `shadow.js`：relay 规划器的影子副本，逐帧重放它的 `chooseOrders` 以提前一 Tick 知道它要走的指令，并按引擎结算顺序重新给候选评分（默认开启，`BOT3_SHADOW=0` 关闭）。第 13 轮起 `_PUNISH` 反抢也默认开，但用 `BOT3_SHADOW_PUNISH_SWAMP`（默认 0.35）限定在沼泽重图，见 [SHADOW.md](SHADOW.md)。
- `shadow-probe.cjs`：单局预测精度探针（逐帧对照 relay 实际发出的指令），仅用于测量。
- `archfog-probe.cjs`：第 20 轮群岛/迷雾多线探针：单局逐 Tick 输出双方地盘/兵力/主城、我方独岛普查、隔离兵力、孤立格、指令按目标地形与归属拆分，并可直接接 `BOT3_MCROWN2_TRACE=1` 的金库普查（见 [ROUND20-ARCHFOG.md](ROUND20-ARCHFOG.md)）。
- `archipelago.js`：群岛（沼泽占比 ≥55%）陆地竞速层（默认开启，`BOT3_ARCH=0` 关闭）：`BOT3_ARCH_LAND` 把 burst 期目标换成最近无人小岛（迷雾房间同样生效，但只在看不到任何敌方格时推进，`BOT3_ARCH_FOG_QUIET=0` 取消该迷雾门控；`BOT3_ARCH_LAND_FOG=0` 退回仅清晰房间）、`BOT3_ARCH_FRONT` 用可见敌方前线替代远处主城、`BOT3_ARCH_WATER` 封顶远离陆地的沼泽推进、`BOT3_ARCH_CROWN` 在独占小岛放宽建城（见 [BOT3_ARCH.md](BOT3_ARCH.md)）。
- `strategy.test.cjs`：短局穷举、峡谷、迷宫判定、收尾层、斩杀层、多线/迷雾层、影子层与协议回归。

- `NEXT.md`：暂停时保留的后续重启方向、负结果与复现方式。
- `index.js`：独立运行的 CLI。

## 收尾层（closing）

`closing.js` 只在小图（`<= 800` 格）、单线、对手已铺开至少 6 座主城、我方兵力不低于对手 1.35 倍、且没有主城受威胁时接管计划：停建主城/指挥所与升级，把帝国兵力汇聚到最大的那一股，这股部队在“打穿剩余路径所需兵力”（`required`）足够前原地等待、其余兵力持续汇入，足够后沿主城距离场推进；主城攻击与两 Tick 围城仍保持更高优先级。威胁出现时该阶段自动暂停并交还防御评分（非一次性闩锁）。

- 开关：`BOT3_CLOSING=0` 恢复基线行为（逐局与基线完全一致）。其余可调项：`BOT3_CLOSING_BOARD`、`BOT3_CLOSING_TURN`（默认 60）、`BOT3_CLOSING_CROWNS`、`BOT3_CLOSING_FLOOR`、`BOT3_CLOSING_PUSH`（默认 0=关闭）、`BOT3_CLOSING_PUSH_SCALE`（默认 0.75）。
- 迟速双段：新 relay 在约 110 Tick 就铺开到 6 座主城，旧 120 的启用点整整晚一个阶段；`BOT3_CLOSING_TURN` 降到 60 并用满量矩阵验证零退化。实验开关 `BOT3_CLOSING_PUSH=250 BOT3_CLOSING_PUSH_SCALE=0.75` 会在该 Tick 后让主柱按 `required` 的比例提前投入（把“等凑齐整条路径的兵力”改成“后期按比例压上”），在 16 种子 relay 矩阵上多 1 胜（`relay/random/clear/single` 17 -> 18）且没有任何格子退化，但默认关闭，仍走纯 `required` 门控。
- 迷雾单线不走这一层：planner 只在 `clearSerial` 房间（非多线、非迷雾）调用 `closingUpdate`，迷雾单线由 `fog.js` 的集结-突袭教条负责。
- 新引擎最终 2048 局中，`BOT3_CLOSING_TURN=60` 的收尾层贡献 +6 胜（round6 1615/374/59 → 最终 1621/367/60），逐格零退化；旧引擎的 1490→1519/414/115 仅作历史记录。

## 终结层实验（默认关闭）

`kill.js` 移植了 Bot(2.0) 斩杀层「证明本 Tick / 短 ETA 可斩杀且不会先被斩杀」的思路，但没有照搬 Apex 的图搜索：

- 反向需求场：从所有可见敌方王冠多源 Dijkstra，`need[目标] = 驻军 + 1`，己方锚点按 `need - (army - 1)` 递减、敌方格按 `need + 驻军 + 1` 递增；一次搜索覆盖全部王冠。
- 逐 Tick 复算：每 Tick 只发射最佳路线的第一步，并按 `present - 1` 的全推模型正向重算，防守方增长按到达 Tick 计入（对进攻方保守），所以路线被堵就自然停止发射，不会沿旧计划行军。
- 竞速：仅当目标是敌方最后一冠时，反手用同一搜索估计对手斩杀我方王冠的最短 ETA，要求 `我方 ETA + margin <= 对方 ETA`。
- 切断与增援：路线上的己方割点若在到达前被敌方威胁击穿则否决；目标格还必须吃得下 `threat`（四步内敌方可达兵力的衰减值）的增援。
- 迷雾下只允许攻击可见王冠、只走可见格，绝不按记忆中的空驻军规划。

开关与参数：

| 变量                        | 默认 | 含义                                                             |
| --------------------------- | ---: | ---------------------------------------------------------------- |
| `BOT3_FINISH`               | 开启 | 仅在对局被影子层 `armed`（对手 = relay 规划器）时生效；`0` 关闭 |
| `BOT3_FINISH_ETA`           |    2 | 路线 Tick 上限                                                   |
| `BOT3_FINISH_SURPLUS`       |   60 | 非斩首路线需要留在目标冠上的富余兵力                             |
| `BOT3_FINISH_DECAP_SURPLUS` |    1 | 斩首路线的最低富余兵力                                           |
| `BOT3_FINISH_MARGIN`        |    1 | 斩首时要求的先手 Tick                                            |
| `BOT3_FINISH_TURN`          |   45 | 最早生效 Tick                                                    |
| `BOT3_FINISH_ARM`           |    1 | `0` 去掉「影子层已 armed」门控（实验用；会让 anti 退化）          |
| `BOT3_LANDFIRST`            | 开启 | 沼泽重图抢地层；`0` 回到 round-11 行为                           |
| `BOT3_LAND_CLOSE_SKIP`      |    1 | 落后时停用收尾漏斗（`_CLOSE_UNTIL` 可让它在某 tick 后回来）      |
| `BOT3_LAND_CAPTURE`         |    0 | 落后时中立格夺取加分（实测 130 为负）                            |
| `BOT3_LAND_PAINT`           |    0 | 明牌版「先涂地」封顶（实测 155 为负，13 局胜→超时）              |
| `BOT3_LANDBURST`            | 关闭 | 26..49 burst 窗口抢地加分（`_BURST` 默认 220，实测净负）         |
| `BOT3_ISLANDCROWN`          | 关闭 | 王冠上限/间距（`_HOMES`=6、`_SPREAD`=3，实测 −3.9pp）            |
| `BOT3_LAND_SWAMP_SHARE`     | 0.35 | 判定「沼泽重」的沼泽占比阈值                                     |
| `BOT3_LAND_CLOSE_ALWAYS`    |    0 | 忽略土地竞速、沼泽单线一律停用收尾漏斗（实测中性）               |
| `BOT3_LAND_SITE`            |    0 | 建址候选保底分（实测无位移，默认惰性）                           |
| `BOT3_LAND_DEVELOP`         |    0 | 强制打开 develop 闸门（实测无位移，默认惰性）                    |

### 实测结论（配对比较，均对 `baseline-results.jsonl`）

| 配置                        | 规模                        |           Δ胜率 |
| --------------------------- | --------------------------- | --------------: |
| 默认（ETA 7 / 富余 25）     | 2 种子全矩阵 256 局         |          +0.4pp |
| 默认，仅 relay+anti         | 4 种子 256 局               |          −0.8pp |
| `MARGIN=0`（允许同速对杀）  | 4 种子 256 局               |          −1.2pp |
| `SURPLUS=1, ETA=10`（激进） | 4 种子 256 局               |          −1.6pp |
| 仅斩首（ETA 7）             | 4 种子 256 局               |           0.0pp |
| 仅斩首（ETA 7）             | 8 种子 512 局               |          −0.4pp |
| `ETA=2, SURPLUS=25`         | anti 单线三格 16 种子 96 局 |          −1.0pp |
| `ETA=2, SURPLUS=60`         | anti 单线三格 16 种子 96 局 |           0.0pp |
| `ETA=4` / `ETA=7` 仅斩首    | anti 单线三格 16 种子 96 局 | −4.2pp / −5.2pp |
| `ETA=7, SURPLUS=25`         | anti 单线三格 16 种子 96 局 |          −8.3pp |

- 越长、越激进的斩杀路线越差：relay 的启发式已经覆盖相邻与围城窗口，而 3 Tick 以上的「可证明」路线会被对手增援、割断补给或反向偷冠惩罚（与 Bot(2.0) 测到的 `maxEta:1` 结论一致）。
- 16 个 Relay 镜像格在**所有**配置下都是 0.0pp：对称局面里双方斩杀 ETA 相同，竞速校验必然否决，层无法制造系统性优势；`MARGIN=0` 只是让双方互相偷冠，净收益为零。
- 因此交付形态是「能力 + 开关 + 记录」，默认保持 planner 原路径不变（与基线逐局一致）。若后续要真正提升单线终结，方向应是经济/囤兵政策（例如地中海单线长期囤积上千兵力却不进攻），而不是更长的斩杀路线。

## 王冠经济门控（第 11 轮，默认开启）

第 11 轮修掉了迷雾迷宫层唯一的退化局（`anti/迷宫/迷雾单线` 种子 9 座位 0：基线 277 Tick 胜 → 层 580 Tick 负）。逐 Tick 追踪显示它不是土地或兵力问题，而是**经济政策**：对手把 43~48 格地盘换成 20+ 座王冠（排行榜兵力 450 → 968 → 3775），本层只有 2 座。

修复不再靠退场判据，而是**从排行榜兵力读出对手王冠数的下界**：王冠是唯一每 Tick 产出的地块，所以非成长 Tick 的兵力增量就是 `王冠 - 战损 - 建造`；取最近 16 个增量的**中位数**（最大值会被「孤军合流加倍」这种一次几十点的事件污染）。当对手下界 >= 4 且我方 <= 3 座王冠时，本层把整帧交回普通规划器（谓词而非锁存，我们自己建起王冠后会重新接管）。

实测（16 种子，每格 32 局）：`anti/迷宫/迷雾单线` 29/32 → **30/32**（与基线逐局一致），`Relay/迷宫/迷雾单线` 21/32 不变；32 局 Relay 迷宫迷雾单线里该中位数从没有超过 3，退化局在 t100 就是 4。全量 2048 局 **1636/352/60（79.9%）对基线 1621/367/60**，64 格无任何一格胜率低于基线，Relay 有 4 格 >= 65%（迷宫/随机/地中海 迷雾单线 + 迷宫全图单线）。`BOT3_MAZEFOG3` 因此改为**默认开启**（`=0` 关闭捆绑）；`BOT3_FOG_MAZE_ECON=0` 只关闭门控。细节与扫描表见 [BOT3_MAZE.md](BOT3_MAZE.md)「第 11 轮」。

## 组合实验（第 8 轮，默认不开）

第 8 轮把两个第 7 轮的正向机制（`BOT3_MAZEFOG3` 迷雾迷宫层、`BOT3_CUTSAVE` 反向切断）放到同一张 16 种子 Relay 网格上组合，并对每个退化格做定向修复。**两个机制在各自的格子外都只是 ±1 局噪声，无法同时满足「Relay 每格 >= 65% 且零退化格」，因此默认配置保持不变（全部开关仍为关闭）**。

| 机制                     | 作用范围                  |          Relay 512 局 |                      全量 2048 局 |                       退化格 |
| ------------------------ | ------------------------- | --------------------: | --------------------------------: | ---------------------------: |
| `BOT3_MAZEFOG3=1`        | 仅迷宫图（`isMazeBoard`） |             274（+5） |                       1627（+6）¹ | 1（anti 迷宫迷雾单线 -1 局） |
| `BOT3_CUTSAVE=1 _MIN=10` | 全图                      |             276（+7） | 未跑全量（`_MIN=30` 为 1632/+11） |                4（各 -1 局） |
| 两者组合                 | —                         | **281（+12，54.9%）** |  **1644/341/63（80.3%，+23 胜）** |                5（各 -1 局） |

组合网格（Relay，16 种子 × 双座位 = 512 局/配置；`>=65%` 格数 / Relay 退化格数）：

| `MAZEFOG3` | `CUTSAVE_MIN` | `CUTTIME` | Relay 胜 | >=65% 格 | Relay 退化格            |
| ---------- | ------------- | --------- | -------: | -------: | ----------------------- |
| 开         | 6             | 关        |      279 |        3 | 群岛/地中海 迷雾单线 -1 |
| 开         | 10            | 关        |  **281** |        3 | 无                      |
| 开         | 20            | 关        |  **281** |        3 | 无                      |
| 开         | 30            | 关        |      279 |        3 | 无                      |
| 开         | 6             | 开        |      278 |        3 | 群岛/地中海 迷雾单线 -1 |
| 开         | 10            | 开        |      279 |        3 | 地中海 迷雾单线 -1      |
| 开         | 20            | 开        |      279 |        3 | 地中海 迷雾单线 -1      |
| 开         | 30            | 开        |      278 |        3 | 地中海 迷雾单线 -1      |
| 关         | 6             | 关        |      274 |        2 | 群岛/地中海 迷雾单线 -1 |
| 关         | 10            | 关        |      276 |        2 | 无                      |
| 关         | 20            | 关        |      276 |        2 | 无                      |
| 关         | 30            | 关        |      274 |        2 | 无                      |
| 关         | 6             | 开        |      273 |        2 | 群岛/地中海 迷雾单线 -1 |
| 关         | 10            | 开        |      274 |        2 | 地中海 迷雾单线 -1      |
| 关         | 20            | 开        |      274 |        2 | 地中海 迷雾单线 -1      |
| 关         | 30            | 开        |      273 |        2 | 地中海 迷雾单线 -1      |

`BOT3_CUTTIME` 在所有格子里都是负向（-1~-2 局），组合中继续关闭。`CUTSAVE_MIN=10` 与 `20` 在 Relay 上逐格完全相同，`6` 会多丢群岛迷雾单线 1 局，`30` 会把随机全图单线的 +2 还回去。

最佳组合（`BOT3_MAZEFOG3=1 BOT3_CUTSAVE=1 BOT3_CUTSAVE_MIN=10`）的 Relay 逐格：

| 格子             | 候选 W/L/T     | 基线 W/L/T |    Δwin | 门禁           |
| ---------------- | -------------- | ---------- | ------: | -------------- |
| 迷宫 全图 单线   | 22/10/0        | 21/11/0    |  +3.1pp | **PASS 68.8%** |
| 迷宫 迷雾 单线   | 21/11/0        | 16/16/0    | +15.6pp | **PASS 65.6%** |
| 地中海 迷雾 单线 | 22/10/0        | 22/10/0    |   0.0pp | **PASS 68.8%** |
| 随机 全图 单线   | 19/13/0        | 17/15/0    |  +6.3pp | 59.4%          |
| 随机 迷雾 单线   | 20/12/0        | 16/16/0    | +12.5pp | 62.5%          |
| 其余 11 格       | 与基线逐格一致 | —          |   0.0pp | 46.9%~59.4%    |

全量 2048 局的 5 个退化格各丢 1 局：`anti/群岛/迷雾单线` 21←22、`anti/迷宫/迷雾单线` 29←30、`anti/地中海/迷雾单线` 24←25、`apex/迷宫/全图单线` 26←27、`apex/随机/全图单线` 29←30；其余 59 格全部 >=50% 且不低于基线。

归因（分别单独实测；¹ 迷雾迷宫层只作用于迷宫图，`planner.js` 的每个钩子都以 `mazeFogRoom = isMazeBoard && enabled` 为前置，所以 1627 是「四对手迷宫 512 局实测 +6 胜」加上「非迷宫格不可变」推算得出，未单独跑完整全量）：

- 迷雾迷宫层的全部改动都落在迷宫图（`planner.js` 的每个钩子都以 `mazeFogRoom = isMazeBoard && enabled` 为前置），四对手迷宫 512 局为 425W/76L/11T 对 419/83/10（+6 胜），唯一退化是 `anti/迷宫/迷雾单线` 1 局；非迷宫 12 个 Relay 格在 16 个网格配置里逐格完全相同。
- `CUTSAVE` 的收益是 Relay 随机 +6、迷宫 +1，以及 anti 三个全图单线格各 +1；代价是 `anti` 两个迷雾单线格与 `apex` 两个全图单线格各 -1 局。

定向修复全部实测为负（细节见 [BOT3_MAZE.md](BOT3_MAZE.md) 与 [CUT.md](CUT.md)）：迷雾迷宫层 30 个变体里只有 `CAPTURE=100` 与 `TURN=80` 能修掉 anti 那 1 局，代价是 Relay 迷宫迷雾单线掉到 19/32（59.4%，低于 65% 门禁），且同一个 `CAPTURE=100` 让 `apex`/`bot-2.0` 的迷宫迷雾单线各丢 1 局——1 局级的偏移在四对手矩阵里只是被搬到别的格子。`CUTSAVE` 的定价扫描（`CAP=90`、`GAIN=1`、`MIN` 6/10/20/30）也全部保留至少 2 个退化格。

结论（第 8 轮）：**默认仍然一个都不开**。若要按「Relay 门槛优先」取舍，唯一推荐的单开关是 `BOT3_MAZEFOG3=1`（Relay 迷宫迷雾单线 50.0% -> 65.6%，全量净 +6 胜，代价是 anti 1 局）；组合（`MAZEFOG3 + CUTSAVE _MIN=10`）净 +23 胜、Relay +12 胜，是「总量最优但带 5 个 -1 局」的选项，需要维护者明确接受这 5 局。

### 第 11 轮：定位门禁让组合通过严格门禁（默认仍关闭）

第 8 轮修不动的是 `CUTSAVE` 的 5 个退化格；第 11 轮改为筛**触发局面**（`BOT3_CUTSAVE_BEHIND` 只在兵力落后时武装、`BOT3_CUTSAVE_SHARE` 只在孤岛 >= 己方兵力 10% 时武装，门禁读排行榜而不是可见格子），于是：

| 配置                              | 屏幕 768 局胜 | `CUTSAVE` 退化格 |
| --------------------------------- | ------------: | ---------------- |
| `MAZEFOG3=1`（参照）              |           558 | —                |
| `+ CUTSAVE MIN=10`（第 8 轮形态） |           563 | 6 格各 -1        |
| `+ BEHIND=1`                      |           563 | 2 格各 -1        |
| `+ BEHIND=1 SHARE=10`（本轮推荐） |           562 | **0**            |

推荐组合 `BOT3_MAZEFOG3=1 BOT3_CUTSAVE=1 BOT3_CUTSAVE_MIN=10 BOT3_CUTSAVE_BEHIND=1 BOT3_CUTSAVE_SHARE=10` 的全量 2048 局为 **1640/339/69（80.1%，+19 胜）**：63/64 格 >= 基线且 >= 50%，唯一退化格是迷雾迷宫层自己的 `anti/迷宫/迷雾单线` 29/32（并行分支修复后归零），Relay 侧 `迷宫全图/迷宫迷雾/地中海迷雾/随机迷雾` 四格分别为 65.6% / 65.6% / 68.8% / 68.8%。多线 32 格逐格 0.0pp。完整扫描、归因与复现见 [CUT.md](CUT.md)「第 11 轮」；本层仍然默认关闭（不静默默认开启），采用时用上面那一行环境变量。

## 运行

```sh
pnpm install
BOT_SERVER=http://127.0.0.1:23333 BOT_ROOM=room BOT_TOKEN=token pnpm start
pnpm test
```

服务端托管入口为 `require('./strategy').attachStrategy(socket, options)`，模板名为 `relay-bot`。CLI 设置 `BOT_ONCE=1` 后等整局结算，再断开退出。现有实验仍使用 `BOT3_*` 开关。

## 评测

先构建真实引擎，再分批运行验收矩阵；每批保持前台运行，结束后合并：

```sh
pnpm run build
SEED_FROM=1 SEED_TO=4 WORKERS=4 OUT=/tmp/bot3-1.jsonl SUMMARY=/tmp/bot3-1.json node bot-template/relay-bot/training/evaluate-matrix.cjs
SEED_FROM=5 SEED_TO=8 WORKERS=4 OUT=/tmp/bot3-2.jsonl SUMMARY=/tmp/bot3-2.json node bot-template/relay-bot/training/evaluate-matrix.cjs
SEED_FROM=9 SEED_TO=12 WORKERS=4 OUT=/tmp/bot3-3.jsonl SUMMARY=/tmp/bot3-3.json node bot-template/relay-bot/training/evaluate-matrix.cjs
SEED_FROM=13 SEED_TO=16 WORKERS=4 OUT=/tmp/bot3-4.jsonl SUMMARY=/tmp/bot3-4.json node bot-template/relay-bot/training/evaluate-matrix.cjs
node bot-template/relay-bot/training/summarize.cjs /tmp/bot3-1.jsonl /tmp/bot3-2.jsonl /tmp/bot3-3.jsonl /tmp/bot3-4.jsonl
pnpm run eval:relay:compare /tmp/bot3-1.jsonl
```

`training/compare.cjs` 按 `(对手, 地图, 迷雾, 多线, 种子, 座位)` 与基线配对，可传入完整结果或两种子快速筛查；对原版 Relay 每格要求 65%，其余每格要求 50% 且不低于配对基线，未达标时退出码为 1（`NO_GATE=1` 仅报告）。新输出默认写入 `data/scratch/`，不会覆盖随包提交的原始基线。对手标签 `relay` 指 `frozen/` 里 `main` `2bee732`（v3.19.0）的逐字节副本；`anti`、`apex` 从工作树动态加载（策略同为 v3.19.0；工作树 v3.20.0；本 PR 只改 relay-bot），`v2` 从固定提交 `33fdac9` 加载（需 Git 历史与 `tar`）。

岛岸地图专项基线：`WORKERS=12 pnpm run eval:relay:medit-islands`，默认 `MAPS=mediterranean,archipelago` × 标准尺寸 × 单线 × 迷雾关/开 × 种子 `medit-baseline-1..64` 换边 = 1536 局。合并历史工作前为 `results/medit-islands-baseline-*`（1059/348/129，68.9%），合并后为 `results/medit-islands-merged-*`（1312/171/53，85.4%），当前为 `results/medit-islands-bursttie-*`（1341/145/50，87.3%）；逐层记录见 [MEDIT-ISLANDS.md](MEDIT-ISLANDS.md) 与 [EVALUATION.md](EVALUATION.md)。

也可一次性跑完整 16 个种子。`OPPONENTS`、`MAPS`、`MODES`、`TICKS` 与 `SEED_PREFIX` 可覆盖默认值；`MODES` 的三位依次为大小图、迷雾、多线，基线使用 `000,001,010,011`。评测器只加载各对手的公开托管入口，并使用正式引擎的地图、增长、调度与战斗规则。
