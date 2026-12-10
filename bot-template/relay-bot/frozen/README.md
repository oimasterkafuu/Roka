# 冻结对照（`main` 的 relay-bot）

本目录是 `main` 上 `bot-template/relay-bot` 的**逐字节副本**，取自提交
`71608f9`（`chore(release): merge #204 with v3.18.0`，v3.18.0）。复制了全部策略
模块（`*.js`，含 `baseline/` 子目录里的旧快照），不含 `index.js`（socket 入口）、
文档、测试与依赖清单。

```sh
for f in bot-template/relay-bot/*.js; do
  [ "$(basename "$f")" = index.js ] || git show 71608f9:"$f" > bot-template/relay-bot/frozen/"$(basename "$f")"
done
git show 71608f9:bot-template/relay-bot/baseline/planner.js > bot-template/relay-bot/frozen/baseline/planner.js
# baseline/ 下其余三个文件同理
```

## 为什么冻结

评测里的 `relay` 对手原本指向**当前工作树**的 `bot-template/relay-bot/strategy.js`
——那在分离模板的时期是对的（`relay-bot` 是托管版本，`relay-improved` 是候选）。
本轮把 `relay-improved` 全量并入 `relay-bot` 之后，工作树里的 `relay-bot` 就是
**候选**，如果对照还指向它，就变成自己打自己、而且每次改动都会悄悄重设基线。
在 `feat/relay-maze` 开始时，对照已按当时最新的 `main`（`71608f9`）重新冻结，
因此迷宫基线矩阵里 `relay` 一格是镜像标定（候选与对照同源），之后的改动以它为准。

因此对照固定在 `main` 的最后一个版本上：`training/evaluate.cjs` 的 `relay`
入口是 `require('../../frozen/strategy')`，`training/matrix.cjs` 也把本目录的
源码哈希写进报告，任一侧的改动都能被查出来。

## 约束

- 这个目录**不参与**托管（`index.js` 不在里面，服务端不会把它当模板）。
- 不要在这里修 bug 或调参；它只是对照组。要更新对照组，必须换一个明确的
  `main` 提交并同步改这份说明。
- `matrix.cjs` 的 `treeHash()` 会把本目录的 `*.js` 计入「对手源码哈希」，
  顶层 `relay-bot/*.js` 的哈希只覆盖候选自己。
