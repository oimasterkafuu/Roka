# 冻结对照（`main` 的 relay-bot）

本目录是 `main` 上 `bot-template/relay-bot` 的**逐字节副本**，取自提交
`2bee732`（`feat(bot): improve relay-bot's 1v1 single-line play under maze map`，
v3.19.0，`feat/relay-medit-islands` 的起点）。复制了全部策略模块（`*.js`，含
`baseline/` 子目录里的旧快照），不含 `index.js`（socket 入口）、文档、测试与
依赖清单。

```sh
COMMIT=2bee7327dca50258596de4e12a0d47bacdeeb1a3
for f in bot-template/relay-bot/*.js; do
  [ "$(basename "$f")" = index.js ] ||
    git show "$COMMIT:$f" | sed 's/$/\r/' > bot-template/relay-bot/frozen/"$(basename "$f")"
done
for f in bot-template/relay-bot/baseline/*.js; do
  git show "$COMMIT:$f" | sed 's/$/\r/' > bot-template/relay-bot/frozen/baseline/"$(basename "$f")"
done
```

（本机 `core.autocrlf=true`，工作树是 CRLF；用 `sed 's/$/\r/'` 保留行尾，
否则 `matrix.cjs` 的逐字节源码哈希会与候选不一致。）

## 为什么冻结

评测里的 `relay` 对手原本指向**当前工作树**的 `bot-template/relay-bot/strategy.js`
——那在分离模板的时期是对的（`relay-bot` 是托管版本，`relay-improved` 是候选）。
本轮把 `relay-improved` 全量并入 `relay-bot` 之后，工作树里的 `relay-bot` 就是
**候选**，如果对照还指向它，就变成自己打自己、而且每次改动都会悄悄重设基线。

因此对照固定在 `main` 的最后一个版本上：`training/evaluate.cjs` 的 `relay`
入口是 `require('../../frozen/strategy')`，`training/matrix.cjs` 也把本目录的
源码哈希与冻结提交写进报告，任一侧的改动都能被查出来。

`feat/relay-medit-islands` 开始时，对照从 v3.18.0 重新冻结到当前 `main`
（`2bee732`，v3.19.0）。同时 `anti` 与 `apex` 改为从工作树动态接入（不再用
`33fdac9` 的历史 Apex），所以三个对手的策略都对应 v3.19.0；`anti`/`apex` 的工作树版本为 v3.20.0（本 PR 只改 relay-bot，二者自身未改）；`v2` 仍是历史快照。

## 约束

- 这个目录**不参与**托管（`index.js` 不在里面，服务端不会把它当模板）。
- 不要在这里修 bug 或调参；它只是对照组。要更新对照组，必须换一个明确的
  `main` 提交、同步改这份说明，并更新 `training/matrix.cjs` 的
  `RELAY_CONTROL_COMMIT`。
- `matrix.cjs` 的 `treeHash()` 会把本目录的 `*.js` 计入「对手源码哈希」，
  顶层 `relay-bot/*.js` 的哈希只覆盖候选自己。
