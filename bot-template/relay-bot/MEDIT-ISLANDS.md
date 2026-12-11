# 地中海 / 群岛要塞合并记录

本文件记录 `feat/relay-medit-islands` 把两条历史工作合并进 `relay-bot` 的过程、取舍和最终成绩。没有做全新方向的实验：所有策略层都来自现成工作，只在本合并树上重测和少量重定标。

## 来源

- `feat/medit-bot`（28 个提交，基于 `71608f9` / v3.18.0）：地中海 1v1 的明牌串行搜索、收尾门控、主城开工时点、迷雾经济/反打/守卫合并。
- `C:\Users\reson\Downloads\islands-bot`（基于 `2bee732` / v3.19.0 的交付包）：群岛要塞爆发期圈地层与 `archipelago.js` 的透传参数。
- 本分支的 `relay-bot` 起点：`2bee732` / v3.19.0，含迷宫第三阶段。合并时保留 v3.19 的迷宫路径，不把 `feat/medit-bot` 的 v3.18 文件整体覆盖回来。

## 合并进来的层

| 模块 | 来源 | 作用 | 默认 |
| --- | --- | --- | --- |
| `serply.js` | medit-bot | 明牌单线镜像的一 Tick 精确搜索 | 关 |
| `serply2.js` | medit-bot | 用对手真实下一手做两层搜索；第 25 轮起候选池扩到全部合法指令 | 开，`shadow.armed` 才生效 |
| `mcrown3.js` | medit-bot | 对手持有 100+ 可见大堆时停止新开主城（主城开工时点） | 开，明牌单线 |
| `mfinish.js` | medit-bot | t600 后把 `closing` 的入场门控换成「均势或更好」，让滚动主柱提前出发 | 开，影子已上膛的镜像局 |
| `fog.js` 新增 | medit-bot | 迷雾后方反打 `counter`、守备保留合并 `guardMerge`、精确攻击模式 `mode`、明牌战斗进迷雾 `clearCombat`、迟到王冠上限 `lateCeil` | `counter` / `guardMerge` 开，其余关 |
| `fog.js` 重定标 | medit-bot | `econLand 1.3 -> 0`、`invest on -> off`、`strikeTurn 200 -> 150` | 只对非迷宫房生效 |
| `islands.js` | islands-bot | 爆发窗内按「到最近未占领平原的步数场」圈地，平原按 `51 - tick` 计价，沼泽只买缩短陆地距离的过路 | 开，按实测沼泽占比门控 |
| `planner.js` 透传 | islands-bot | `archipelagoConfig(archOverrides())`：走廊圈地层 `until=45`、`contact=8` | 群岛房 |
| `shadow.js` / `serply2.js` 模型 | medit-bot + 本分支 | 重放 `frozen/`（`relay` 对手的逐字节对照）而不是四文件旧快照；带 suspend/re-arm 与先手防御环跳过 | 开 |

`shadow.js` 的预测目标从 `./baseline/planner` 改为 `./frozen/planner`：本矩阵的 `relay` 对手就是 `frozen/`，重放它才能让 `serply2`、`mfinish`、`mcrown3` 的镜像门控真正上膛。`./baseline/` 仍作为缺包时的回退。

## 合并时的取舍

1. **迷宫保持 v3.19 路径**。`fog.js` 的 medit 默认值只对非迷宫房生效；`planner.js` 在 `isMazeBoard` 时恢复 `econLand=1.3`、`invest=true`、`strikeTurn=200`，并关掉新增的 `counter` / `guardMerge`。`mcrown3` / `mfinish` / `serply2` / `islands` 本身都带 `!maze` 或地形门控。
2. **岛岸不再吃地中海**。`islands.js` 的沼泽门槛拆成明牌 `0.55`、迷雾 `0.5`：地中海明牌最高约 0.51，若按 islands-bot 的 0.5 会让 `anti/mediterranean/clear` 少一胜；迷雾未探索格子被跳过，0.55 会推迟群岛的圈地几 Tick，所以保留 0.5。
3. **群岛迷雾单独重定标**。islands-bot 的 `fogUntil=35`、`home`/4 在本矩阵的 `relay` 镜像是 58.6%；改为 `45`、`frontier`/2 后到 65.6%（128 局）。这一组默认只在群岛雾房生效（地中海沼泽占比低于门槛）。
4. **群岛迷雾关掉守卫合并**。`guardMerge` 在开阔地中海是正收益，但在群岛雾房净 -2 胜（镜像是 +2、anti 是 -2、apex 是 +2，总计 +2 后仍选关）：它的 560-740 合并在沼泽地图上定价失配。`planner.js` 按 `swampShare >= 0.55` 判群岛并关掉。
5. **主城开工时点按地图分档**。medit-bot 的默认是 t100；在本树的开阔地图上 t70 更好（地中海 apex 明牌 +6 胜、random +2），群岛房 t100 更好（t60 时 apex 群岛明牌 -3）。因此非群岛用 t70，群岛仍 t100；显式设置 `BOT3_MEDIT_CROWN3_TURN` 时以环境变量为准。

## 最终基线

固定矩阵与 [EVALUATION.md](EVALUATION.md) 的「地中海 / 群岛要塞基线矩阵」完全一致：3 对手 × 2 地图 × 标准尺寸 × 单线 × 迷雾关/开 × 64 种子换边 = 1536 局，1000 Tick 上限。对照为 `frozen/` 的 v3.19.0 逐字节副本，`anti` / `apex` 动态加载 v3.19.0。

数据：`results/medit-islands-merged-results.jsonl` / `results/medit-islands-merged-summary.json`。种子 1–8 的 192 局独立复跑与全量逐局相同。

| 对手 | 地图 | 视野 | 基线 胜/负/超时 | 合并后 胜/负/超时 | 胜率 | Δ |
| --- | --- | --- | --- | --- | ---: | ---: |
| relay | mediterranean | 关 | 59/59/10 | 106/11/11 | **82.8%** | +36.7pp |
| relay | mediterranean | 开 | 62/62/4 | 94/34/0 | **73.4%** | +25.0pp |
| relay | archipelago | 关 | 62/62/4 | 93/35/0 | **72.7%** | +24.2pp |
| relay | archipelago | 开 | 62/62/4 | 84/40/4 | **65.6%** | +17.2pp |
| anti | mediterranean | 关 | 119/0/9 | 119/0/9 | 93.0% | 0.0pp |
| anti | mediterranean | 开 | 85/2/41 | 120/0/8 | **93.8%** | +27.3pp |
| anti | archipelago | 关 | 104/14/10 | 112/12/4 | **87.5%** | +6.3pp |
| anti | archipelago | 开 | 82/36/10 | 105/13/10 | **82.0%** | +18.0pp |
| apex | mediterranean | 关 | 99/29/0 | 110/18/0 | **85.9%** | +8.6pp |
| apex | mediterranean | 开 | 99/3/26 | 123/0/5 | **96.1%** | +18.8pp |
| apex | archipelago | 关 | 115/13/0 | 124/4/0 | **96.9%** | +7.0pp |
| apex | archipelago | 开 | 111/6/11 | 122/4/2 | **95.3%** | +8.6pp |
| **合计** | | | **1059/348/129** | **1312/171/53** | **85.4%** | **+16.5pp** |

按对手：`relay` 377/120/15（73.6%）、`anti` 456/25/31（89.1%）、`apex` 479/26/7（93.6%）。`compare.cjs` 对这张基线判 **PASS（12/12 格）**，翻转计数：负->胜 226、胜->负 56、超时->胜 101、胜->超时 18。

## 非目标地图的防退化

对照同样重冻到 v3.19.0，因此不能和旧文档里 v3.18 对照下的 82.8% / 89.1% 直接比较。用同一套当前对照复跑：

| 矩阵 | 结果 | 备注 |
| --- | --- | --- |
| `random` 384 局 | 308/54/22（**80.2%**） | relay 87/39/2、anti 109/1/18、apex 112/14/2 |
| `maze` 384 局 | 299/65/20（**77.9%**） | relay 67/53/8（镜像 ~52%）、anti 118/0/10、apex 114/12/2；anti/apex 与原 v3.19 归档一致 |

迷宫两格的 anti/apex 与 v3.19 归档的 118/0/10、114/12/2 完全相同；relay 格是镜像标定（对照与候选同源）。random 的 384 局比合并前的同对照镜像基线高，没有出现地图族退化。

## 群岛明牌再定标（`exp/it1-islands`）

目标是把 `relay`（镜像）的群岛两格从 84/40/4（迷雾）、93/35/0（明牌）推到 ≥96 胜。每个实验都只跑同两张 128 局格（`medit-baseline-1..64` 换边、`relay` 冻结对照、`MAPS=archipelago`、单线），`WORKERS=4`、前台、一次只动一个因子。基线复跑与记录逐局相同（41/22/1 + 43/18/3、46/18/0 + 47/17/0），比较都以「两半各自」为准。

迷雾格（`MODES=010`，128 局）：所有旋钮都已在局部最优，任何方向都掉胜。

| 旋钮 | 取值 | W/L/T | Δ |
| --- | --- | --- | ---: |
| 默认 | — | 84/40/4 | 0 |
| `FOG_UNTIL` | 40 / 43 / 48 / 50 | 80/47/1 · 82/44/2 · 83/41/4 · 83/42/3 | -4 · -2 · -1 · -1 |
| `FOG_GATE` | home | 84/41/3 | 0（1 负→超时） |
| `FOG_DEFEND` | 1 · 3 | 84/40/4 · 84/40/4 | 0（逐局零翻转：门从未触发） |
| `MIN_SWAMP` | 0.45 · 0.48 · 0.55 | 82/42/4 · 85/39/4 · 77/48/3 | -2 · +1 · -7 |
| `WATER` | 0 · 3 · 9 | 84/40/4 · 84/40/4 · 81/41/6 | 0 · 0 · -3 |
| `STOCK` | 0 · 0.6 | 72/54/2 · 78/47/3 | -12 · -6 |
| `MODE` | patch | 75/51/2 | -9 |
| `FOG_START` | 3 · 10 | 72/54/2 · 73/52/3 | -12 · -11 |
| `BUILDS` · `ARCH_LAND` · `ARCH_UNTIL` 60 | 1 · 1 · 60 | 84/40/4 | 0（逐局相同） |
| 整层关掉 | `ISLANDS=0` | 30/33/1（1–32） | -11 |

前四个 Tick 的圈地就是这一格的全部收益（`fogStart` 3/10 各掉 11–12 胜），`WATER` 的沼泽过路在 128 局里根本没有改变过结果（0/3/6 逐局相同）。两个候选机制都试过、都掉胜：`ISLANDS_EDGE`（落到未占领邻居的数量）1/2/4 → 75/52/1、78/48/2、78/48/2；`ISLANDS_ISLE`（连通未占领块大小取 log2 桶）1/2/4 → 83/41/4（与权重无关、逐局相同）。机制代码在量测后全部回退，不留在默认值里。

迷雾的 40 个负局集中在 t100–200（24 局），且 t50 我方地 -1.5、兵 -45、t100 地 -9：输在爆发期的地/兵差，而层已经把这 128 局从 30/33/1 抬到 84/40/4。剩下的差距不在这一层的旋钮上。

明牌格（`MODES=000`）：`UNTIL` 40/43/48、`GATE=home`、`DEFEND=0/3` 全部逐局相同，因为 frontier 门在 t34（`contact=2`）就已经把帧交还，窗口尾与门的松紧都不参与决策。真正的杠杆是门的贴脸距离：`DEFEND=1`（对手贴到相邻才交还）多跑约 6 个爆发 Tick。

| 旋钮 | 取值 | W/L/T（128 局） | Δ |
| --- | --- | --- | ---: |
| 默认 | — | 93/35/0（46/18/0 · 47/17/0） | 0 |
| `UNTIL` · `GATE=home` · `DEFEND=0/3` | 40/43/48 · home · 0/3 | 93/35/0 | 0（逐局相同） |
| **`DEFEND`** | **1** | **103/25/0（52/12/0 · 51/13/0）** | **+10（+6 · +4）** |
| `DEFEND=1` + `UNTIL` 43 / 48 | | 52/12/0 · 51/13/0（1–32） | 0 · -1 |
| `DEFEND=1` + `MODE=patch` | | 38/26/0（1–32） | -8 |
| `DEFEND=1` + `MIN_SWAMP_CLEAR` 0.5 / 0.6 | | 52/12/0 · 52/12/0（1–32） | 0 · 0 |
| `DEFEND=1` + `WATER` 3 / 9 | | 52/12/0 · 51/13/0（1–32） | 0 · -1 |
| `DEFEND=1` + `STOCK` 0 / 0.6 | | 48/16/0 · 53/11/0（1–32） | -4 · +1 |
| `DEFEND=1` + `EDGE` 2 / `ISLE` 2 | | 52/12/0 · 52/12/0（1–32） | 0 · 0 |

全班翻转 12 负→胜 / 2 胜→负，两半同向（+6、+4）。t50 兵 553 对 480（原 547/484）、t100 地 -0.7（原 -1.3）、t250 地 +0.9（原 -1.4）、每局建造 6.01 次（原 5.65）：多出的 6 个 Tick 直接换成地、兵与开工。`STOCK=0.6` 的 +1 在 64 局内是 1σ 以内，不采纳（一次只改一个有量测的因子）。

最终全量 1536 局（`WORKERS=4`，数据 `results/medit-islands-retune-*`）：**1326/156/54（86.3%）**，对照合并基线 1312/171/53（85.4%），`compare.cjs` 判 `PASS（12/12 格）`，翻转 负→胜 21、胜→负 6、超时→胜 3、胜→超时 4。

| 对手 | 地图 | 视野 | 合并基线 | 再定标后 | Δ |
| --- | --- | --- | --- | --- | ---: |
| relay | archipelago | 关 | 93/35/0 | **103/25/0（80.5%）** | +10 |
| relay | archipelago | 开 | 84/40/4 | 84/40/4（65.6%） | 0 |
| anti | archipelago | 关 | 112/12/4 | **115/8/5（89.8%）** | +3 |
| anti | archipelago | 开 | 105/13/10 | 105/13/10 | 0 |
| apex | archipelago | 关 | 124/4/0 | **125/3/0（97.7%）** | +1 |
| apex | archipelago | 开 | 122/4/2 | 122/4/2 | 0 |
| relay | mediterranean | 关 | 106/11/11 | 106/11/11 | 0（逐局相同） |
| relay | mediterranean | 开 | 94/34/0 | 94/34/0 | 0（逐局相同） |
| anti | mediterranean | 关/开 | 119/0/9 · 120/0/8 | 同 | 0（逐局相同） |
| apex | mediterranean | 关/开 | 110/18/0 · 123/0/5 | 同 | 0（逐局相同） |

没有一格退化。地中海两图沼泽占比（≤0.51）低于 `minSwampClear=0.55`，这一层根本不武装，所以两图逐局不变；`random` 与 `maze` 两个 384 局屏幕也逐字节相同（`MODES` 与 `ISLANDS=0` 之外的路径没有被触碰）。

## 复现

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:relay
WORKERS=12 pnpm run eval:relay:medit-islands
WORKERS=12 OUT=bot-template/relay-bot/results/medit-islands-merged-results.jsonl \
  SUMMARY=bot-template/relay-bot/results/medit-islands-merged-summary.json \
  pnpm run eval:relay:medit-islands
WORKERS=12 pnpm run eval:relay          # 随机图 384 局
WORKERS=12 pnpm run eval:relay:maze     # 迷宫 384 局
```

## 已知边界

- `relay` 迷雾仍是全矩阵最弱的两格：地中海 73.4%、群岛 65.6%。地中海这一格在 medit-bot 的第 24–29 轮已系统搜索过，剩余差距被判定为视野/指令经济上限；群岛这一格主要受迷雾单线互锁与 frozen 对照同源影响。`exp/it1-islands` 又扫过一遍群岛迷雾（窗口/门/守卫距离/沼泽门槛/过路价/堆叠价/own-patch/起步 Tick 以及两种落点机制），全部非正，这一层在 65.6% 上已经到顶：见上一节的迷雾表。
- 群岛明牌这一格已由 `defend=1` 提到 80.5%（103/128），门从「对手两格内交还」改为「贴脸才交还」。这一条只在明牌生效（迷雾用 `fogDefend=2`，该门在迷雾里从未触发）。
- `serply2` 的宽池搜索约 30–35 ms/Tick，只在 `shadow.armed` 的明牌镜像局生效；本机 12 worker 下全量 1536 局约 15 分钟。
- `anti/mediterranean/clear` 与基线逐局同为 119/0/9，是本表唯一 0.0pp 的格；任何把 `islands` 门槛放回 0.5 的改动都会让它掉一胜。

## 已知平原尾巴（`exp/it5-tail`，默认关）

群岛迷雾格 84/40/4（65.6%）的负局集中在 t100–199，t100 时地 -9、兵 -108；把整层延长到 48/50 是 -1，因为延长段继续付「盲跳沼泽」的钱。这一轮只试一个假设：爆发期过后（t45+）把帧交给一条**只吃已知平原**的尾巴，不跳沼泽、不喂兵、不打没见过的格子，没有这种捕获就把帧原样还回规划器。

机制都在 `islands.js`，调用点在 `strategy.js`：规划器先出单，`islandsTailOrders` 再决定是否把它换成一次「当前可见的相邻未占领平原」捕获。门控 = 迷雾房 + 单线 + 2 人 + 非迷宫 + 已知沼泽占比 ≥ 0.5（与爆发层同一个 `MIN_SWAMP`），窗口 `TAIL_FROM=45`..`TAIL_UNTIL=60`。可选的 `ISLANDS_TAIL_LAND`（`-1` 关；`0/2/5` = 只有 `self.land <= enemyLand + margin` 时才跑）与 `ISLANDS_TAIL_CONTACT`（`0` 关；`2/4` = 视野内对手离我方领土不超过该距离就交还）默认都关。规划器的 build 永远不抢；merge 默认保留（`ISLANDS_TAIL_MERGE=0`），打开后才允许用平原捕获替换。

群岛迷雾 128 局（`medit-baseline-1..64` 换边、`relay` 冻结对照、`WORKERS=4`）：

| 配置 | W/L/T | Δ | 1–32 | 33–64 |
| --- | --- | ---: | --- | --- |
| 基线（尾巴关，逐局相同） | 84/40/4 | 0 | 41/22/1 | 43/18/3 |
| `FOG_TAIL=1`，保留 merge | 86/39/3 | +2 | 41/22/1 | 45/17/2 |
| 同上 + `TAIL_UNTIL=55` / `70` | 85/40/3 · 85/40/3 | +1 · +1 | — | — |
| `FOG_TAIL=1`，替换 merge | 87/38/3 | +3 | 41/22/1 | 46/16/2 |
| 同上 + `TAIL_UNTIL=55` / `58` / `70` | 85/40/3 · 85/40/3 · 84/41/3 | +1 · +1 · 0 | — | — |
| 同上 + `TAIL_LAND=5`（**本轮最好**） | **88/37/3** | **+4** | 41/22/1 | 47/15/2 |
| 同上 + `TAIL_LAND=0` / `2` / `8` / `12` | 86/38/4 · 87/38/3 · 87/38/3 · 87/38/3 | +2 · +3 · +3 · +3 | — | — |
| 同上 + `TAIL_UNTIL=62` / `55` | 88/37/3 · 85/40/3 | +4 · +1 | — | — |
| 保留 merge + `TAIL_LAND=0/2/5` | 85/39/4 · 86/39/3 · 86/39/3 | +1 · +2 · +2 | — | — |
| `TAIL_CONTACT=2` / `4`（两种 merge 策略都试过） | 84/40/4 | 0 | 逐局相同 | — |

全量 1536 局（`FOG_TAIL=1 TAIL_MERGE=1 TAIL_LAND=5`，`WORKERS=4`）：**1333/151/52（86.8%）**，对照 1326/156/54；`compare.cjs` 判 `PASS（12/12 格）`，翻转 负→胜 6、胜→负 1、超时→胜 3、胜→超时 1。没有一格掉胜：`anti/archipelago/fog` 105/13/10 → 108/12/8（+3 胜），`apex/archipelago/fog` 122/4/2 → 122/3/3（-1 负 +1 超时），其余十格逐局相同。

为什么只有 +4：尾巴窗口里规划器的单大多不是「扩张」——8 局调试统计（`ISLANDS_DEBUG=1`）里 117 个武装帧中 73 帧是 merge、17 帧是 build、9 帧本来就是已知平原捕获、17 帧没有可吃平原，真正的尾巴捕获只有 1 帧。打开 `TAIL_MERGE` 后能吃的帧多了，但负局的缺口在尾巴之前就已经存在：loss→loss 的 36 局在 t50 就是兵 434 对 482、地 35.9 对 37.5，t100 变成兵 187 对 306；尾巴把 t50 的兵从 432 抬到 434、t100 的兵从 182 抬到 187，对 -119 的兵差不构成决定性改变。`TAIL_CONTACT=2/4` 完全不动结果，说明武装帧里总有对手在 4 格以内，这条门只是把尾巴关掉。因此这一层到 88/128 封顶，**默认关**（`DEFAULTS.fogTail=false`），不满足 ≥96 的目标；关闭时全量 1536 局与 `results/medit-islands-retune-results.jsonl` 逐局相同（仅 CHECKPOINTS 键不同）。

复现：

```sh
ISLANDS_FOG_TAIL=1 ISLANDS_TAIL_MERGE=1 ISLANDS_TAIL_LAND=5 WORKERS=4 \
  MAPS=archipelago OPPONENTS=relay MODES=010 SEED_PREFIX=medit-baseline SEED_FROM=1 SEED_TO=64 \
  CHECKPOINTS=50,100,150,250 OUT=/tmp/tl-m60l5.jsonl SUMMARY=/tmp/tl-m60l5.json \
  pnpm run eval:relay:medit-islands
ISLANDS_DEBUG=1 SEEDS=medit-baseline-1 TICKS=1000 OPPONENTS=relay MAPS=archipelago MODES=010 \
  node bot-template/relay-bot/training/evaluate.cjs    # 逐帧尾巴/规划器取舍
```
