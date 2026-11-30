# AGENTS.md

## 包管理器

- 统一使用 `pnpm`，禁止使用 `npm` 或 `yarn`。
- 首次安装依赖：`pnpm install`
- 新增依赖：`pnpm add <pkg>` / `pnpm add -D <pkg>`
- 删除依赖：`pnpm remove <pkg>`
- 提交前应确保 `pnpm-lock.yaml` 与 `package.json` 一致。

## 项目开发准则

- Node 与依赖管理：
  - 使用 `package.json` 中声明的 `packageManager` 版本（通过 Corepack 管理）。
  - 不手动编辑 `dist/` 产物，源码修改应在 `src/` 与 `static/` 下进行。
- 日常开发流程：
  - 启动开发：`pnpm run dev`
  - 类型构建检查：`pnpm run build`
  - 代码检查：`pnpm run lint`
  - 自动格式化：`pnpm run format`
  - Bot 集成测试：`pnpm run test:bot`（临时数据目录启动服务，两个 random-patch-bot 自动开局）
  - 超级随机专项：`pnpm run test:mega-random`（按地形族分层检查真实引擎输出、地形结构、分区内出生分布、断路、最弱席位、组队、迷雾和逐格回放）。骨架 ID 不得成为房间选项。
  - 房间大地图仅限管理员房主开启。真实 socket 测试中，需要开启大地图的账号应显式具有管理员权限。引擎与回放仍支持大地图。
- 提交前最小检查：
  - `pnpm run lint`
  - `pnpm run build`
  - `pnpm run format`
- 变更原则：
  - 单次提交聚焦一个主题，避免混入无关改动。
  - 本项目的需求变更应直接替换目标实现。禁止为兼容旧算法或旧回放新增 legacy 副本、版本分叉或双路径，也不得把兼容逻辑包装成可选参数、类型字段或测试夹具。只有用户在当次需求中明确要求时才可例外。
  - 修改行为时，需同步更新 `README.md`（如运行方式、接口、配置变化）。
  - 涉及结构/功能变化时（新增/删除/移动文件、改动文件职责、改协议或数据格式），需同步更新根目录 `MAP.md` 项目地图。

## 迷雾与回放协议

- 房间 `fog_mode` 为 `normal | explored | visible`；服务端按 Tick 计算队伍视野、维护差分基线和最后所见建筑记忆。普通己方格提供 3×3 视野，己方指挥所/主城提供 5×5 视野，孤军只看自身；客户端不得从全知棋盘推测实时探索历史。
- `RKL1` 原档只存操作、事件和校验；观看 worker 用同一引擎逐 Tick 还原队伍可见性和建筑记忆；改动协议时同时更新存储、编码、解码、缓存校验和测试，不增加旧格式兼容路径。

## 设备观察协议

- 生产 HTTPS/TLS 之上使用应用层混合加密。已登录的同源 `GET /api/account-device/public-key` 返回 Base64 SPKI DER 公钥，`POST /api/account-device/observe` 仅接受 `application/octet-stream` 的 `RDEV` v1 信封。两条路由均 `no-store`，观察信封上限 16 KiB，设备观察请求不记入 IP 活动。
- 每次请求用 RSA-OAEP（3072 位、SHA-256）封装新 AES-256 密钥，用 AES-GCM、随机 12 字节 IV 和 16 字节标签加密整个 UTF-8 JSON，magic 和版本作为附加认证数据。16 位大端封装长度固定为 384。私钥独立原子写入 `ROKA_DATA_DIR/account-device-private.pem`（`0600`）并跨重启复用。私钥仅留在服务端数据目录。
- 服务端解密后沿用原 schema 校验、设备数据库明文配置与管理员查询。旧 JSON 请求返回 415。测试只使用临时目录生成的私钥，并通过公开公钥和 `scripts/account-device-test-fixture.mjs` 构造测试请求。

## 分支与推送流程

- **任何更新完成并验证后，第一时间推送到 GitHub**。生产部署以 GitHub `main` 为准（webhook 触发自动 `git reset --hard origin/main` + 构建 + 重启）：只在本地改等于没有生效，且未推送的本地改动会被下一次自动部署直接覆盖丢失。
- **每个功能独立分支**：
  - 从 `main` 切出功能分支（`feat/xxx`、`fix/xxx` 等命名）；
  - 功能分支上可以随时 commit（仍需符合 Conventional Commits 与 GPG 签名）；
  - 功能完成并通过提交前最小检查后合并回 `main`（`--no-ff` 保留功能边界），随后立即 push。
- **并行开发**：较复杂的功能可由主 Agent 派发子 Agent 在各自的功能分支上开发；子 Agent 完成后汇报结果，由主 Agent 统一合并回 `main` 并推送。
- 不要在服务器工作区保留未提交、未推送的改动（包括文档与配置）。
- **每次修改必须立即推送到远端**（GitHub `main`），不得只停留在本地，防止与他人/自动化流程产生冲突。

## Git 网络代理

- 执行 GitHub 的 `fetch`、`pull`、`push` 等联网操作时，若本机代理可用，自动优先使用代理；本地 `git commit` 不需要网络代理。
- 已知本机 `mihomo` 的 HTTP 代理为 `http://127.0.0.1:7890`；先检查监听端口，再通过 `git ls-remote origin HEAD` 验证代理可访问当前远端，不将代理仅有监听等同于可用。
- 使用命令级配置，不修改全局 Git 配置；清除当前命令的 `no_proxy` / `NO_PROXY`，避免已有 `*` 设置绕过代理。例如：
  ```sh
  env -u no_proxy -u NO_PROXY git -c http.proxy=http://127.0.0.1:7890 -c http.version=HTTP/1.1 push origin main
  ```
- 代理不可用时尝试正常直连；两者都失败时保留本地提交并明确报告失败，不关闭 TLS 证书校验、不强制推送。启动或更改系统代理服务需有用户授权。
- 使用代理不改变提交、合并、推送所需的用户授权范围，也不改变签名与分支规范。

## 版本号更新

- **任何合并进 `main` 的更新都必须更新 `package.json` 中的版本号，无一例外**：无论改动大小（小功能、缺陷修复、文档、配置、样式调整等），也无论是否来自 Dependabot。
- **版本号规则（SemVer）**：
  - `major`：破坏性变更；
  - `minor`：新功能（`feat`）；
  - `patch`：缺陷修复、依赖更新、文档、杂项等其余改动（依赖更新一律 `patch`）。
- **手动改动（非 PR 流程）**：在功能分支上随改动一起提升版本号，使用 `pnpm version <major|minor|patch> --no-git-tag-version`（只修改 `package.json`，不产生 git tag），随后与本次改动一起提交。
- **PR 流程**：统一使用 `.github/workflows/bump-version-and-merge.yml` 自动提升版本号并合并：
  - 在 PR 下评论 `OK. <major|minor|patch> [merge|squash|rebase]`（仅限 oimasterkafuu），或通过 `workflow_dispatch` 手动触发；
  - 工作流会在 PR 分支上自动 `pnpm version` 提升版本号并提交，然后按指定策略合并。

## 依赖更新（Dependabot）

- **Dependabot 配置**：npm 生态，检查频率为每天（`daily`），`open-pull-requests-limit: 0`（不限数量），配置见 `.github/dependabot.yml`。
- **Dependabot PR 必须第一时间处理**，不积压。
- Dependabot 更新同样必须更新版本号（一律 `patch`），走上一节的 PR 流程（`bump-version-and-merge.yml`）。
- 多个 Dependabot PR 按顺序逐个处理：合并一个后再处理下一个，避免锁文件/版本号并发冲突；出现冲突时合并 `main` 后用 `pnpm install --lockfile-only` 重新生成锁文件。
- 已合并的 Dependabot 分支及时删除。

## 代码安全扫描（CodeQL）

- 仓库已启用 CodeQL 扫描（`.github/workflows/codeql.yml`）：`push`/`pull_request` 到 `main`、每周一定时触发，语言为 javascript-typescript（build-mode: none）。
- **CodeQL 扫描出的告警必须第一时间修复**（含日常维护巡检时发现的），修复后推送并确认告警闭环，不留 open 状态积压。

## 提交身份与签名

- 提交作者必须配置为：
  - `user.name`: `oimasterkafuu`
  - `user.email`: `hi@oim.moe`（与 GPG 密钥 uid 一致）
- 所有提交必须使用 GPG 签名（`commit.gpgsign=true`）：
  - `user.signingkey`: `BEF250058DD26AF6FA0BA5834BFA82BF714AA7FE`（uid 为 `oimasterkafuu <hi@oim.moe>`）
  - 密钥备份由维护者保管，导入后可用 `git log --show-signature` 验证。
- 提交前若不确定身份配置，先运行 `git config user.name && git config user.email` 确认；禁止以自动生成的身份（如 `root@localhost`）提交。

## 提交格式规范（Conventional Commits）

- 提交信息格式：
  - `<type>(<scope>): <subject>`
- `type` 建议值：
  - `feat` 新功能
  - `fix` 缺陷修复
  - `refactor` 重构（不改变外部行为）
  - `perf` 性能优化
  - `docs` 文档变更
  - `style` 纯样式/格式调整（不改逻辑）
  - `test` 测试相关
  - `chore` 杂项维护（构建、工具、依赖等）
  - `ci` CI/CD 配置变更
  - `revert` 回滚提交
- 书写要求：
  - `subject` 使用祈使句，简洁明确，英语，首字母小写，不超过 72 个字符。
  - 需要补充背景时，在正文说明 `why` 与影响范围。
  - 破坏性变更需在正文或页脚标注 `BREAKING CHANGE:`。

示例：

```text
feat(replay): record team exploration history
fix(auth): invalidate previous session on re-login
docs(readme): replace npm commands with pnpm
chore(deps): migrate lockfile to pnpm-lock.yaml
```
