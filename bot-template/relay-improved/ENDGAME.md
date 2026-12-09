# 终局收尾与主城防守（mathcalB / exp-endgame）

本文件记录 relay-improved 模板在**anti 两格**（迷雾关 50.0%、迷雾开 57.8%，合计 128 局里 29 局 1000 Tick 超时、30 局落败）上的诊断与两个默认改动。评测范围与 [EVALUATION.md](EVALUATION.md) 完全一致：随机图、标准尺寸、单线、每种子换边、1000 Tick 上限、胜率分母含超时。对照文件是 `baseline-results.jsonl`。

## 诊断

逐局数据（`baseline-results.jsonl` 的 `checkpoints`/`executed`/`investments`）+ 单局逐 Tick 记录（`training/trace-endgame.cjs`）给出两种完全不同的失败形态：

**A. 迷雾格（10 超时 + 17 负）是收入竞速，不是战场问题。**
迷雾单线房间**没有** `single` 前线规划器（`planner.js` 里 `single = clearSerial && turn >= 28`，迷雾房间为 `false`），因此 `closing` 层根本不会被调用，主城上限退回「每 185 机动兵力一座主城」的兜底值：整局只有 3–4 座主城。而对手会把 40 格地盘换成 20 座主城。追踪 `baseline-4/seat 1`（迷雾，负）：

| Tick | 我方 地 / 兵 / 主城 | 对手 地 / 兵 / 主城 |
| ---: | --- | --- |
| 160 | 72 / 592 / 4 | 36 / 325 / 8 |
| 400 | 77 / 516 / 4 | 43 / 815 / 14 |
| 600 | 63 / 407 / 4 | 77 / 2601 / 20 |
| 800 | 30 / 221 / 4 | 131 / 5688 / 21 |

第 160 Tick 我们有两倍地盘、1.8 倍兵力，但**每次主城产出只有对手的一半**；主城是唯一每 Tick 产兵的地块（`tick-growth.ts`：主城 +1/Tick，普通格 +1/50 Tick），所以第 400 Tick 之后胜负已定。迷雾格的 27 个非胜局全部是这条曲线。

另一条迷雾形态（`baseline-1/seat 0`，超时）是「打得进去但收不掉」：第 250 Tick 我方 85 地 / 579 兵 / 3 主城，对手 48 地 / 278 兵 / 5 主城，之后 750 个 Tick 里我方每 250 Tick 只有 5 个中立夺取、54–77 次敌格攻击，主城数始终 3–4，最终被对手 9 座主城反超。原因同上：没有主城就没有收入，没有收入就压不平最后 5 座主城。

**B. 明牌格（19 超时）是收尾漏斗的时机问题。**
明牌房间走 `single` 前线规划器，`closing`（默认开启，`startTurn=60`、`minCrowns=6`、`armyFloor=1.35`）会在中局接管。追踪 `baseline-1/seat 0`（明牌，超时）：第 500 Tick 之后 `closeIn` 反复开关（兵力比在 1.3–1.7 之间抖动，1.35 的门槛每十几 Tick 就跨一次），接管时**停止建城**（`invest=false`、`develop=false`）并把每 Tick 花在「把后方兵力汇进主柱」的合并上：

| Tick 段 | 合并 | 打敌主城 | 打敌普通格 | 建造 |
| --- | ---: | ---: | ---: | ---: |
| 250–499 | 127 | 12 | 35 | 35 |
| 500–749 | 114 | 23 | 61 | 0 |
| 750–1000 | 170 | 19 | 29 | 0 |

主柱每打下一座主城就被对手回抢，1:1 换兵；同时我们自己的主城经济停摆。第 984 Tick 起主柱连续 11 Tick 连下 11 座主城，第 1000 Tick 对手只剩 2 座——**差两座主城**。这类局不是打不过，是被漏斗拖掉了整个中局。

关掉 `closing`（或把 `armyFloor` 抬到 2.0）后同一格 `anti/clear` 从 32 胜升到 38 胜，说明漏斗在中局是负收益；它被设计出来是为了「均势消耗战」（`closing.js` 注释里 tick 250 兵力比 0.99 的那种），而不是「我方已经 1.4 倍兵力」的局面。

## 改动（两个默认值 + 两个旋钮）

| 变量 | 旧默认 → 新默认 | 作用 |
| --- | --- | --- |
| `BOT3_CLOSING_FLOOR` | 1.35 → **2** | 收尾漏斗只在均势消耗战（或更差）里接管；1.4 倍兵力时不再停止经济 |
| `BOT3_FOG_HOMES` | 0 → **8** | 迷雾单线房间的主城上限抬到 8（原先由机动兵力推出 3–4） |
| `BOT3_FOG_INVEST` | 关 → **开** | 允许后方 100 兵的主城投资（原先被 `pressure` 的迷雾虚高值全部否掉） |
| `BOT3_FOG_ECON_TURN` | 新，**0** | 迷雾主城经济的最早 Tick（见下「取舍」） |
| `BOT3_CLOSING_LEAD` | 新，**0（关）** | 主城数领先 `n` 座时停用漏斗；实测负结果，保留为诊断开关 |

实现：`closing.js`（`DEFAULT_ARMY_FLOOR`、`DEFAULT_CROWN_LEAD`、`crownLead`/`ourCrowns` 判定）、`fog.js`（`DEFAULT_HOMES`、`DEFAULT_ECON_TURN`、`invest` 默认值）、`planner.js` 两处（`ourCrowns: homes.length` 传入 `closingUpdate`；`fogEconomy` 一处判定同时管上限与 100 兵投资）。没有新增机制分支，两个默认值都可以用同名环境变量逐局回退。

## 实测（384 局，`exp-endgame-summary.json`）

| 对手 | 视野 | 基线 胜/负/超时 | 现在 胜/负/超时 | 胜率变化 |
| --- | --- | --- | --- | ---: |
| relay | 关 | 30/30/4 | 32/29/3 | +3.1pp |
| relay | 开 | 31/31/2 | 24/38/2 | **−10.9pp** |
| anti | 关 | 32/13/19 | 38/10/16 | **+9.4pp** |
| anti | 开 | 37/17/10 | 57/2/5 | **+31.3pp** |
| apex | 关 | 54/10/0 | 53/11/0 | −1.6pp |
| apex | 开 | 53/2/9 | 59/1/4 | **+9.4pp** |
| 合计 | | 237/103/44 | 263/91/30 | +6.8pp |

- `anti` 两格：50.0% / 57.8% → **59.4% / 89.1%**。
- `apex` 两格：84.4% / 82.8% → 82.8% / 92.2%。
- `relay` 两格不是本方向的目标（由 serial 层负责），但迷雾格掉 7 胜是本次改动的直接结果，见下面的取舍。

## 取舍与负结果

- **迷雾主城经济与 relay 迷雾镜像冲突。** 同一组开关在 `relay/fog` 上是 31 → 24 胜（两次独立复现），因为对手是节奏型主柱，100 兵的主城在中局前还没回本。`BOT3_FOG_ECON_TURN=200`（只在长局里投资）把它拉回 **33 胜（51.6%）**，但 `anti/fog` 同时掉回 37 胜：anti 的收益恰好来自第 38–200 Tick 的主城。两个值都保留，默认取 0（`anti` +20 胜、`apex` +6 胜、`relay` −7 胜）；如果合并时 `relay` 格不可让，改成 `BOT3_FOG_ECON_TURN=200` 或 `BOT3_FOG_HOMES=0 BOT3_FOG_INVEST=0` 即可逐局回到基线。
- **`BOT3_CLOSING_FLOOR` 的代价是 `apex/clear` 54 → 53。** 该格胜局平均 194 Tick，漏斗本来几乎不参与；这一局是边界噪声（逐局可见 `baseline` 与现值的 tick 差异），但按「零退化」口径仍然是 −1。
- **`BOT3_CLOSING_LEAD=2`（主城数领先 2 座时停用漏斗）实测 `anti/clear` 33 胜**，比直接抬 `armyFloor` 少 5 胜：真实的门控变量是**兵力比**而不是主城数，主城多但兵力只领先 1.4 倍时仍然需要漏斗。默认关，保留为诊断开关。
- **`BOT3_FINISH_ARM=0`（让 `kill.js` 对 anti 生效）在 `armyFloor=2` 之上再测：`anti/clear` 38 → 35 胜、超时 16 → 19**，与 README 里记录的负结果一致（斩杀路线会和主柱抢同一个串行槽，且更长的路线被增援/反偷冠惩罚）。不采用。
- **`BOT3_CLOSING_PUSH=250`**（提前按 75% 路径价投入）：种子 1–16 的 64 局上 31 → 33，但全量 32 局下逐局只有 3 局变化（超时→胜、超时→负、负→胜），净 +1，属于噪声，不采用。
- **`BOT3_CLOSING_FLOOR=1.1`**（更早接管）：`anti/clear` 30 胜，比基线还差 2 局，验证了「漏斗在中局是负收益」的方向性判断。
- **明牌格没有再拿到第 39 胜。** 38/64 里的 16 个超时局，末端形态是「主柱已连下 10+ 座主城、差 1–2 座到 1000 Tick」（`baseline-1`、`baseline-20` 都是这种），剩余差距是单线下「后方兵力到前线的行军 Tick」——`seed 20/seat 0` 最后 250 Tick 有 156 个 Tick 花在往自家格子合并（行军），26 个 Tick 打敌主城。继续压缩需要改「行军/主柱补给」这一层，本轮没有时间验证。

## 诊断工具

- `training/trace-endgame.cjs`：单局逐 Tick 导出真实棋盘（地块/归属/兵力/建筑/孤军）+ 双方当 Tick 发出的指令 + 引擎实际执行的指令。`CELLS=0` 只保留汇总行。
- `training/endgame-table.cjs`：多个结果 JSONL 的逐格胜/负/超时与相对基线的差值。

```sh
# 单局（anti、迷雾、座位 0）
SEED=relay-improved-baseline-4 SEAT=1 OPPONENT=anti FOG=1 CELLS=0 \
  node bot-template/relay-improved/training/trace-endgame.cjs

# 一对结果的逐格对比
node bot-template/relay-improved/training/endgame-table.cjs \
  bot-template/relay-improved/baseline-results.jsonl \
  bot-template/relay-improved/exp-endgame-results.jsonl
```
