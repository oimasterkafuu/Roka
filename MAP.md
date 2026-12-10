# Roka 项目地图（MAP.md）

> 用途：让后续维护不必每次重新探索代码库——看本图即可定位。
> 约定：**提交涉及结构/功能变化（新增/删除/移动文件、改动职责、改协议）时，必须同步更新本文件**（见 AGENTS.md）。
> 本文与代码同步的基准：main 分支最近提交。发现不一致时以代码为准并顺手修正本文。

## 架构一图流

```
浏览器（无构建原生 JS + jQuery，static/）
   │  REST（/api/*）+ socket.io（对局/房间实时协议）
   ▼
src/server.ts ── Fastify 路由 + socket.io 事件（唯一入口）
   ├── src/server/auth-service.ts     JWT / 多 session、活动标签页互斥与会话断开
   ├── src/server/captcha-service.ts  图形验证码
   ├── src/server/lobby-service.ts    房间/对局状态机、断线宽限期、Glicko-2 结算调度、托管 bot 房长保留
   ├── src/server/presence-service.ts 统一在线状态（活动touch/在线窗口/落盘节流）
   ├── src/server/client-ip.ts / username-policy.ts / registration-security.ts  真实 IP、用户名策略、注册防护与事件复核
   ├── src/server/security-audit.ts  安全事件 0600 原子持久化、2000 条 / 2 MiB 有界审计
   ├── src/server/server-bot-manager.ts  托管策略 Bot 管理器（进程内自连、内存令牌鉴权、重启自动恢复）
   └── src/server/webhook-updater.ts  GitHub push 自动部署（更新排队状态机：禁开局 + 120s 宽限清算）
   ▼
src/game-engine.ts ── 对局核心（Tick 循环、战斗、连通、投降、回放记录）
   ├── src/game-engine/*              常量/主城选择/排行榜/编码/回放工具/增兵
   └── src/map/*                      六种 map_mode 地图生成器、华夏地区配置与年度开放窗口（纯函数）
   ▼
持久化（data/，均被 gitignore）：announcement-store / auth-store / feed-store / replay-store / security-audit.json；server-bots.json（托管 bot 重启恢复状态）；github-stargazers.json（全量 Star 表 + webhook 增量）
```

关键事实：

- 生产入口 `https://roka.oim.moe:444/` 使用 Cloudflare 仅 DNS（`proxied=false`）直连 Nginx。Nginx 的公网入口仅监听 444，终止 TLS 并反代 `http://127.0.0.1:23333`。`/socket.io/` 通过 HTTP/1.1 和 `Upgrade`、`Connection` 头支持 WebSocket。GitHub webhook 使用 `https://roka.oim.moe:444/postreceive`。
- 后端 TypeScript（`src/`）经 `pnpm run build` 编译到 `dist/` 运行；`dist/` 不手工编辑。
- 前端主体使用原生 JS，`static/` 基本原样下发；`scripts/build-pages.mjs` 在 `pnpm run build` 最前自动枚举 `views/` 的同名 Pug 模板并渲染全部 13 个 `static/*.html`（生成 HTML 入库，不手工维护），介绍片由 `scripts/intro/build-intro.mjs` 单独打包至 `static/intro/player.js`；含 `{{V}}` 占位符的文件（全部 HTML、`main.css`、`main.js`、`sw.js`、`sw-register.js`）由服务端替换为 package.json 版本号后发出（静态资源版本号注入，防浏览器缓存旧版 JS/CSS），协议/格式改动需前后端同步（见文末速查表）。
- 静态资源发布：`src/server/static-assets.ts` 启动时批量读取 Git 历史，按文件最后修改 SHA 改写 HTML/preload/Worker，CDN 去除整站 v；注入 `static/asset-runtime.js` 处理逐文件 URL、有序脚本、完整性校验与 CDN 回退，并递归下载 CSS/字体/图片为 blob，避免依赖继承父文件 SHA；首屏内联加载提示等待样式，CSS 图超过 4 秒改用同源原生样式（再等最多 8 秒），默认独立 CDN 优先。未知文件单独回源，ROKA_STATIC_COMMIT 可全文件覆盖。动态接口不经 CDN。
- 玩家身份 = socket.id（sid）；对局协议与格子编码的权威文档是 `static/develop-bot.html`。

## 实时介绍片

- `static/intro.js` / `static/styles/intro.css`：轻量入口、一次性同意弹窗、关于页重播、固定 16:9 舞台、播放控件与取消清理；加载/播放复用同一 range，分别显示禁用 seek 的素材百分比与可 seek 的播放时间。首页认证/通知提示就绪后发送 `roka:home-ready`，防止弹窗堆叠。
- `static/intro/player-source.js` → `player.js`：按需载入、共享 loader 全素材并行预载与解码、plan.duration 驱动的 Web Audio 时间轴、30 fps 调度、WebGL/Canvas 分层合成、按 CSS 显示尺寸 × DPR 调整实时物理分辨率、暂停/跳转/退出生命周期；`scripts/intro/build-intro.mjs` 用 esbuild 构建并生成预压缩资源。
- `static/intro/asset-loading.js`：提供共享 CDN 请求与哈希素材 Cache Storage 持久缓存，以清单顶层任务为固定总数并行预载并汇报单调进度；glTF 父任务等待嵌套依赖，后续 JSON/Blob/模型解码复用同实例结果。可变清单不持久缓存，重写 glTF 内部依赖为去重的 blob URL，退出时取消请求并释放。
- `static/intro/scene.js` / `motion.js` / `gesture.js` / `landform.js` / `architecture.js`：原片三维镜头、原生分辨率 WebGL 与后处理、接地 IK、领队手势权重（leader→ascend 平滑过渡）、连续山脊与沼泽、材质合批和分阶段施工；charge 动画保留给左右对照左侧调用。
- `static/intro/director.js` / `replay-board.js`：1920×1080 逻辑构图、原生分辨率合成、字幕/背景、原生棋盘与隔离闪烁；84–88 秒直接进入 charge_compare 左右对照，真实回放与 16 方模拟数据仅含显示所需字段。
- `static/intro/assets/manifest.json`：哈希模型/共享贴图、120 秒音轨、回放、背景及字体地址；`licenses/` 保留第三方许可。`src/server/auth-service.ts` 只公开读取这些静态资源，`src/server.ts` 协商 gzip/Brotli 并给哈希素材不可变缓存。
- `scripts/intro/build-intro-data.mjs` / `trim-intro-plan.mjs` / `build-intro-fonts.py` / `import-intro-assets.mjs`：从备份制作工程重新准备素材的开发工具，正常站点构建不访问原工程；剪辑变换移除独立 charge 并重排后续 shot/frame/beat。`prepare-intro-media.py` 直接输出原始 120 秒配乐。`scripts/intro/fixtures/intro-replay-hashes.json` 为原始回放状态校验摘要。
- 验证：`scripts/intro/test-intro-{blink-white,data,gesture,media,models,lifecycle,native-resolution}.mjs`、`scripts/test-intro-{assets,entry,cdn}.mjs`、`scripts/test-{static-cdn,cdn-runtime}.mjs`；其中 data 测试覆盖剪点前后映射与连续性，media 测试实测 PCM 120 秒并对期望剪辑做相关/RMS 校验，CDN 测试验证真实并行、稳定进度及有/无持久缓存的复用，入口浏览器测试覆盖同一 range 的加载与 seek 切换。

## 目录结构树

```
├── src/                    # 后端 TypeScript 源码
│   ├── server.ts           # 主入口：Fastify 路由 + socket.io 事件
│   ├── game-engine.ts      # 对局引擎核心（~1500 行）
│   ├── game-engine/        # 引擎子模块（常量/选点/榜单/编码/回放/增兵）
│   ├── map/                # 地图生成器（含 mega_random、huaxia 与九个 map_region）
│   ├── server/             # 服务层：auth / captcha / lobby / webhook / auto-ban-policy（自动封禁策略）
│   ├── types.ts            # 全项目共享类型与协议定义
│   ├── *-store.ts          # 四个持久化存储（公告/用户/动态/回放）
│   ├── binary-store.ts     # 存储底座：v8+brotli 编码、原子写+.bak 备份、合并写盘
│   ├── rpl.ts / rpl-check.ts / replay-worker.js  # RKL1 与浏览器重建
│   ├── text-render.ts      # Markdown+LaTeX → 消毒 HTML（公告/动态共用）
│   ├── rating-color.ts     # Codeforces 风格段位配色
│   └── runtime-env.ts      # .env 引导与密钥自动生成
├── views/                  # Pug 基础布局（含可选共享站点 header）与 13 页同名模板（构建生成 static/*.html）
├── static/                 # 前端（主体原生 JS；全部 HTML 为 Pug 生成物；介绍片独立打包）
│   ├── index.html          # 首页/大厅（脚本基本内联，另加载 /notify.js）
│   ├── site-header.js      # 七个内容/认证/回放列表页共享登录态、用户名组件与退出逻辑
│   ├── game.html           # 对局/回放共用骨架
│   ├── main.js + main/     # 对局/回放主控与模块（加载顺序敏感）
│   ├── notify.js           # 浏览器通知共享模块（首页与对局页共用）
│   ├── username.js         # 统一用户名组件：rating 颜色 + 点击跳主页 + 颜色全局缓存
│   ├── mention-autocomplete.js  # @提及输入补全（data-mention 输入框，候选下拉）
│   ├── sw-register.js      # SW 注册（首页/对局页加载，注册 URL 带 ?v={{V}}）+ sw.js 部署更新兜底 SW
│   ├── sw-fallback.json    # originPort=444，校验或补齐 publicUrl 端口，updating.html 为最终兜底页
│   ├── profile.html|.js    # 个人主页（含推广大使徽章与邀请分享）
│   ├── ambassadors.html|.js # 独立推广大使感谢墙与转化聚合
│   ├── admin.html|.js      # 后台管理页（用户列表/封禁/权限分配）
│   ├── tutorial*           # 文字教程与互动教程的生成页面、交互脚本和浏览器引擎包
│   ├── develop*.html       # 开发指南 + bot 协议权威文档，均为同名 Pug 生成物
│   ├── login.html / about.html
│   ├── styles/             # 样式表（按页面切分，main.css 聚合入口）
│   ├── vendor/katex/       # 本地化 KaTeX（公式渲染）
│   └── *.png / *.mp3 / 字体 # 地块贴图、音效、Quicksand/HYMaQiDuo 字体
├── scripts/                # 维护脚本（数据迁移、bot 冒烟测试、对局观测分析）
├── bot-template/           # random-patch-bot（CLI 协议参考）、simple-strategy-bot、anti-human-bot、apex-bot、relay-bot、relay-improved（均可服务端托管）
├── data/                   # 运行时数据（gitignored）：users.bin / feeds.bin /
│                           #   announcement.json / server-bots.json / github-stargazers.json / replays/*.rpl(+缓存)
├── dist/                   # tsc 构建产物（勿手改）
└── .github/                # dependabot + 唯一的 CI（评论触发升版合并 PR）
```

---

## 后端源码地图（src/）

### 入口与服务层

**src/server.ts** — HTTP+WebSocket 总装入口，全部路由与 socket 事件在此。
`change_game_conf` 仅接受房主的配置修改，开启 `map_size: 'large'` 时以 `UserStore.isAdminUser` 校验房主。非法或越权的地图尺寸 patch 整体拒绝并广播 `room_update`。
房间 `change_ready` / `change_team` 只在有效变更后更新房主活动并广播；拒绝和同值请求静默。实际换队重新检查已准备成员的开局资格，不需要重发同值准备指令。
服务端公开 `GET /invite/:username` 将有效用户名规范化后重定向到 `/login?ref=`；`/invite` 与不存在的用户名返回 404 简洁提示页，均使用认证页面限流。
`boot()` 依次：`ensureRuntimeEnv()` 补全 `.env` → 四个 Store `ensureReady()` → 全局限流（`resolveRateLimitKey` 处理反代真实 IP；插件 429 仅对 GET/HEAD 且明确接受 `text/html` 的页面导航返回中文简洁 HTML，等待秒数取真实 TTL 并与 `Retry-After` 一致，API、静态资源和 socket 保持原有 JSON）→ 认证钩子（AuthService.isPublicPath 按 HTTP method 白名单放行公开页面与只读 GET API，/games/:game_id 与写接口仍保护；首页 guest socket 仅接收全局失效通知）→ REST 路由（认证/动态/公告/排行榜/在线状态/用户搜索/后台管理/回放/房间/地图示例/贡献者/stargazer/版本）→ `SocketIOServer`。贡献者接口 `GET /api/contributors`（公开、匿名只读）由 `contributors-service.ts` 提供安全字段、缓存与故障回退。版本接口 `GET /api/version`（公开）返回 `{version, commit}`：version 读 package.json，commit 为启动时 `git rev-parse HEAD` 缓存（非 git 环境为空字符串），供首页页脚版本号链接。静态资源版本号注入：`renderAssetTemplate`/`serveAssetTemplate` 把含 `{{V}}` 占位符的静态文本文件（全部 HTML 页面路由与 `/main.css`、`/main.js`、`/sw.js`、`/sw-register.js` 显式路由）在启动时替换为 package.json version 并缓存，带 ETag + `Cache-Control: public, max-age=0`（与原 @fastify/static sendFile 语义一致，If-None-Match 命中回 304）；其余静态文件仍由 @fastify/static 直发并忽略未知 query（`?v=` 兜底安全）。后台管理：`GET /admin` 页面与 `GET /api/admin/users`、`POST /api/admin/ban|unban|set-admin` 接口经 `requireAdmin` 统一校验管理员身份（非管理员 403/重定向），`set-admin` 再校验超管；策略 Bot 接口 `GET /api/admin/bots`、`GET /api/admin/bot-templates`、`POST /api/admin/bots/start|config|stop` 经 `requireSuperAdmin`（requireAdmin + 超管），`bot-templates` 返回 `serverBotManager.listTemplates()` 自动枚举的可托管模板，`start` 接收 `{username, room, template, allowTeam, allowFog, allowMultiLine, allowSimple, simpleDeltaRating}` 并校验用户存在且未封禁、房间号长度 1~15、模板可托管，由 `serverBotManager` 在进程内按模板启动（同用户/同房间唯一，冲突 409）；`config` 接收 `{id, allowTeam, allowFog, allowMultiLine, allowSimple, simpleDeltaRating}`，三项许可严格要求 JSON 布尔值，未知 bot 返回 404，持久化失败返回 500 且不改变运行状态；登录路由在密码校验后检查封禁状态（403 拒绝），封禁成功即 `clearSession` + `disconnectUserSockets` 踢下线。socket 中间件支持 cookie JWT、`ROKA_BOT_TOKENS` bot 令牌（命中时置 `socket.data.isBot` 并加入心跳豁免集）与托管 bot 内存临时令牌（`serverBotManager.resolveToken` 命中时置 `isBot` + `isServerBot` + `serverBotAllowTeam` + `serverBotAllowFog` + `serverBotAllowMultiLine`，`join_game_room` 传给 `lobbyService.joinLobby`）；所有 bot 连接（isBot）不参与单连接互斥（不顶号、不被顶号、不计入 userSocketIds）；`?home=1` 连接只做全局通知、不参与单连接互斥。统一在线状态由 `presenceService`（presence-service.ts）承担：已认证 HTTP 请求的 onRequest 钩子（`/api/online` 自身除外）与 socket 连接 + `socket.use` 入站事件拦截（对局操作/聊天等，机械保活的 `room_heartbeat` 除外——它只在处理器里经 `hasLobbyMember` 判定确为房内成员时才计入，房外 socket 的心跳不刷新在线）统一经 `recordPresence` 刷新用户活动时间，bot 连接不刷新；离线→在线转换与 30 秒周期 sweep 判出的在线→离线转换经 2 秒节流广播 `home_online`；`GET /api/online` 返回在线人数（在线窗口内去重用户）与「在线」列表（前 8，全员含当前在线者与查询者自己，按最后活动倒序）；后台管理 `GET /api/admin/users` 的 `lastSeenAt` 以 presence 内存表叠加返回。对局指令（`attack`/`build`/`clear_queue`/`pop_queue`/`surrender`）经 `lobbyService.gameUid` 路由到对局实例；`spectate_view`（观战视角切换，仅迷雾对局）经 `lobbyOfSid` 定位对局后调 `game.setSpectatorView`；`join_game_room` **先 `tryRejoin` 尝试断线重连换绑**（身份匹配：bot 与人类同名连接互不接管席位），否则正常进房/观战；`room_heartbeat` 记录房间心跳（准备阶段 600 秒无心跳、或在房停留累计超 12 小时被踢并收到 `room_kick`），且仅房内成员的心跳计入 presence；真人客户端验证由连接作用域内共用的 `markHumanVerified` 完成——`client_verify`（进房前的提前验证，消除开局时序竞态）与 `room_heartbeat` 携带的 sig 经同一 `authService.verifyClientSig(sessionSid, md5(socket.id), sig)` 校验，命中即把 socket.id 加入 `lobbyService.humanVerified`（按真人、普通 AI、托管 Bot 三档排序，晚到验证也重排；房间列表的 `ai` 标记依据 `!humanVerified.has(sid)`，对局排行榜按开局玩家编号快照此判定；未验证 JWT 第三方 bot 自动标记，无需管理员配置名单）；`disconnect` 调 `checkLeave(..., username, isBot)` 走宽限期挂起。回放路由：`/api/getreplay/:id` 发原始 RKL1 + `X-Replay-Size` 进度头（读取失败不删除原档）；`/api/downloadreplay/:id` 发原始 `.rpl`；两个下载路由经 `handleReplayDownload` 共用每 IP 滚动 60 秒合计 6 次（`lobbyService.hasActiveGames()` 为假时动态放宽到 12 次，切换保留计数）与并发 2 的进程内限额，先检查并发再计尝试，finally 释放，429/503 不计，状态 Map 定时清理且最多 10000 键；`REPLAY_DOWNLOAD_DISABLED=1` 在读取/删库前统一 503 JSON + `Retry-After`。`/api/replays` 与 `/api/profile/:username/replays` 使用独立 `createRateLimit` 检查，避免全局标记跳过列表限流，每 IP 12 次/分钟；`scripts/test-replay-quota.mjs` 经 `boot(false)` + Fastify inject 验证上述限制与普通路由不受影响。`/api/replay-upload` 校验后原样返回上传文件。`usernameAppearance` 统一返回 `{colorClass,title,admin,banned,starred}`，其中 `starred` 直接读取 `UserStore.getPublicAppearance` 的持久化字段；排行榜、在线、用户搜索、个人资料与后台用户列表均直接复用该外观。`GET /api/user-colors?users=a,b,c` 按用户名批量返回同一完整外观（未上榜/未定级降级 rt-unrated，限量 100 个/次），供前端 username.js 组件为回放列表/对局排行榜/聊天等接口原本不带外观的位置补齐；`GET /api/users/search?q=前缀&limit=n` 按前缀返回用户名候选（`userStore.searchUsernames`，空 q 返回前若干），供 @提及补全。动态装饰（`decorateFeedPost`/`decorateFeedComment`）给帖子与评论作者都附同一完整 `authorInfo`，并经 `renderRichTextWithMentions` + `userStore.resolveUsername` 把正文 @提及渲染为用户名链接、返回 `mentions` 列表（不存在的提及降级为普通文本）。
GitHub 绑定路由 `/api/auth/github/start|callback|unlink|star/refresh` 由 GithubService 处理；个人页按公开 DTO 显示 GitHub 链接并保留本人刷新，真实 Star 状态经统一 `usernameAppearance` 接入 `/api/user-colors`、个人页、排行榜、在线、搜索与动态作者外观，只把前半名染金。`boot()` 在用户 Store 就绪后启动 StargazerService 并注册 onClose 清理。`GET /api/stargazers` 是游客公开只读接口，返回 `{items: [{login, avatarUrl, rokaUsername?}], fetchedAt}`；仅 `findUsernameByGithubLogin()` 找到符合用户名规则的绑定时附加 `rokaUsername`，不改持久化 Star 表，未就绪为 `{items: [], fetchedAt: null}`。`POST /postreceive` 按 `x-github-event` 分发：push 保留部署状态机，ping 原样响应，star 的 created/deleted 先原子持久化全量表增量，再经 `UserStore.findUsernameByGithubLogin()` 大小写不敏感找到绑定用户并按数字 ID 调用 `updateGithubStar()`；未绑定仅更新表，其他事件拒绝且不触发部署。

**src/server/lobby-service.ts** — 房间/对局状态机 + 断线宽限期 + 房间心跳踢出 + rating 结算 + 托管 bot 房长保留。
`startGame` 依据当前房主权限将遗留的大地图配置恢复为标准尺寸并广播，然后计算本局地图尺寸。
`scripts/test-lobby-guards.mjs` 用真实 Socket.IO 和 Chromium 验证房主权限、交接后开局尺寸以及两种视口下的地图大小控件。
推广大使激活复用真实 `endGame → applyGameResult`：`gameHumanPlayers` 按开局快照记录真人参赛者，至少两名真人、60 Tick 且 60 秒才调用 `UserStore.activateReferral`；同局多名受邀新玩家可分别激活，重复终局或后续对局不重复计数，激活不改变既有 Rating/积分结算。邀请点击走 `POST /api/referrals/click`，公开聚合走 `GET /api/ambassadors`，管理员复核走 `GET /api/admin/referrals` 与 `POST /api/admin/referrals/exclude`。
进出广播文案按 `lobbySeatName(lobbyId, sid)` 区分席位（issue #122）：team 0 或对局进行中但非该局存活参赛者（中途进房观战/已出局留观）为「观战席」，其余为「自定义房间」，进房（server.ts）、主动离开/心跳踢出/宽限到期/终局清理各路径的 fold 谓语同步区分；宽限到期路径的席位判定须在 `expireDisconnect` 之前取值。
核心 Map：`gameUid`(sid→gameId)、`gameInstances`、`gamePlayers`、`gameLobbyId`、`lobbyOfSid`、`lobbyPlayers`、`lobbyConfig`；宽限期登记表 `pendingRejoins`（键 `${gameId}:${username}`，含旧 sid、旧连接是否 bot 与 10s 定时器）；心跳登记表 `lobbyHeartbeats`（sid→最后心跳时间）+ 进房时间表 `lobbyJoinedAt`（sid→本次进房时间，重进重置）+ bot 豁免集 `heartbeatExempt`（由 server.ts 维护）；官方 Bot 房停留计时 `botDwell`（sid→{uid,gid,sinceMs}，只记未通过 humanVerified 的非官方 AI 进房时房间已是官方 Bot 房的计时段）+ 每日累计桶 `botDwellDaily`（uid→{date,ms}，服务器本地日历日 YYYY-MM-DD 惰性 rollover；**内存态，服务器重启清零**）。`joinLobby` 第四参数 `serverBot`/`serverBotAllowTeam`/`serverBotAllowFog`/`serverBotAllowMultiLine`/`bot`：`serverBot` 托管策略 bot 永远排在普通成员之后（`LobbyPlayer.serverBot` 标记，其组队许可存 `LobbyPlayer.serverBotAllowTeam` 供改配置校验），房主（`players[0]`）三档优先：人类（进房时 `humanVerified` 已命中）插在最后一个既有普通人类之后——人类进房即接任房主；其他非托管成员（令牌/第三方 bot、未通过真人校验的普通连接）插在首个托管 bot 之前，无人类在座时居首位当房主；托管 bot 永远排尾不当房主——首次 client_verify 或 room_heartbeat 补验后按三档稳定重排并广播一次，重复验证不重排或广播；托管 bot 的组队语义由启动参数决定——`serverBotAllowTeam=false` 的 bot 进房时强制关闭组队并规整队伍，`serverBotAllowTeam=true` 时组队开关保持默认关闭、由房主决定（server.ts 的 `change_game_conf` 只对存在 `serverBotAllowTeam!==true` 托管 bot 的房间拦截房主的开启请求并提示），`room_update.players[]` 对托管 bot 成员附带 `server_bot: true` 与 `server_bot_allow_team` 供前端判断是否锁定组队开关。组队模式不再按 bot/人类分池：`pickLeastPopulatedTeam` 为进房成员挑选人数最少的默认队伍（全空时 1 队），`change_team` 请求按原样生效不做修正，房主开启组队也不重排队伍——队伍归属完全由成员自行决定（anti-human-bot 固定首选 2 队，检测到人类同队会自主避让换队）。第三方 bot 或未允许迷雾的托管 bot（`LobbyPlayer.bot` 标记）进房时强制关闭迷雾（issue #51），`change_game_conf` 同样拦截房主开启迷雾的请求，`room_update.players[]` 附带 `bot: true` 供前端禁用迷雾开关并显示提示。全局队列（`LobbyConfig.multi_line`，默认关）沿用同一套规则：第三方 bot 或未允许全局队列的托管 bot（`serverBotAllowMultiLine!==true`）进房时强制关闭并提示，`change_game_conf` 拦截房主开启请求，`room_update` 携带 `multi_line` 供前端房间页显示全局队列标识（`listLobbyRooms` 仍附带 `multi_line` 字段，首页房间列表不再渲染「全局队列」tag）。后台运行中编辑由 `updateServerBotConfig` 同步房内三项许可：改为不允许时立即关闭对应开关（组队同时规整队伍）并广播，改为允许时保留当前开关、仅解除房主操作限制。非官方 AI 每日官方 Bot 房停留上限（`BOT_DWELL_DAILY_LIMIT_MS`=4 小时）：AI 身份与房间 [AI] 标记一致，未通过 `humanVerified` 且非 serverBot 即受限，不看 JWT/token。`joinLobby` 返回值 `{blocked?: string}`——此类连接进入官方 Bot 房（进房时刻房内已有任一 serverBot 成员的快照判定，进入后官方 Bot 离开不追溯）且该 uid 当日历史桶与所有进行中计时段合计 ≥4 小时时拒绝进房（server.ts 的 `join_game_room` 据此跳过 socket.join/room_update/加入广播，改为房间内提示 + `emitHomeRooms`）；正常进房则开始计时段；`leaveLobby`（checkLeave/kickFromLobby/断线宽限到期/对局结束清理等退出路径的汇聚点）把计时段结算进当日桶；`tryRejoin` 换绑把计时段转移到新 sid 且保留 sinceMs（断线重连不丢计时），旧 sid 无记录则不新建；补验真人时 `reorderLobbyForVerification` 结算并停止该 sid 的 AI 计时。`sweepBotDwellLimits` 每分钟在准备阶段自动移出到限 AI 并禁止当日重进，对局进行中不打断，`endGame` 删除 gameInstances 后针对该房间立即再检查；真人与托管 bot 不受限。`checkLeave`：对局中断线 → `game.markDisconnected`，截断旧路由但保留席位，挂 `expireGracePeriod` 定时器，超时以「挂机」投降并完整清理；`tryRejoin`：按用户名找旧 sid（`findPlayerSidByName`）并校验身份匹配（bot 连接只能接管 bot 的旧席位、人类只能接管人类的，以旧 socket 的 `data.isBot` 或宽限期登记为准，防止托管 bot 与同名真人互相抢席位），清定时器、全部 Map 换绑、`game.rebindPlayer` 补发全量状态。`checkReady` 开局条件：非观战成员按已验证真人与 AI（未通过真人校验的连接）分别统计，每个非空组准备人数须达到 ceil(该组人数 / 2)，空组自动满足；两组均达标且总参赛人数至少 2 人才自动开局。组队模式下若所有参赛者处于同一队伍则拒绝开局并提示调整队伍（否则首 Tick 存活队伍数即为 1，开局即终局）。心跳掉线检测（仅房间准备阶段）：`recordLobbyHeartbeat` 刷新时间戳（进房即为基线），`hasLobbyMember` 判定 sid 是否在房（server.ts 的心跳 presence 门闸与心跳记录共用此口径），`startLobbyHeartbeatSweep` 全局单一定时器每分钟扫描，超过 600 秒无心跳、或在房停留累计超过 12 小时（`LOBBY_MAX_DWELL_MS`，防止挂着的标签页靠心跳长期占房并维持在线）且房间未开局的成员由 `kickFromLobby` 复用离开清理逻辑移出房间并下发 `room_kick`（前端跳首页）；对局中的房间与豁免 bot 跳过（停留超限也等本局结束回到准备阶段后再移出）。只剩 bot 自动重置：`resetLobbyConfigIfOnlyBots` 在准备阶段的成员移出路径（`checkLeave`/`kickFromLobby`/`expireGracePeriod`）与 `endGame` 回到准备阶段时判定——剩余成员全部带 `bot` 标记（观战席人类仍算人类占用）且对局未在运行时，用 `defaultLobbyConfig()`（与建房同一默认值来源，含重新随机种子）整体重置房间设置，bot 留房待命；无 bot 的普通房间人走光后成员列表为空，不触发。`startGame` 组装 `GameConfig`（动态地图尺寸——按人数取基础比例，房间开启大地图 `map_size:'large'` 时再 ×2 即面积约 4 倍；自动分队）并注入 io 回调；开局时仅当全部参赛席位（team>0）均未通过真人校验（`!humanVerified.has(sid)`，观战席不计）才强制 4x 速度并提示；已验证真人参战时保留配置速度。排行榜按开局玩家编号保存 `aiFlags` 快照，工厂首次发帧、补验、断线换绑与成员移除均不影响身份，未知编号不标记 AI。`endGame` 里 `applyGameResult` 调度 Glicko-2 结算，清理宽限定时器并重置房间（种子：房主自定义种子 `map_token_custom=true` 沿用不重随机，随机种子每局重随机，issue #86）。`onGameEnded` 回调通知 webhook-updater 解除部署推迟。部署更新排队状态 `updateQueued`：`setUpdateQueued`（webhook-updater hooks 驱动）全局广播 `deploy_queued` 事件并向所有房间重发 `room_update`（`generateRoomConfig` 携带 `update_queued`），进入排队时向有对局的房间发宽限期提示消息；排队期间 `checkReady`/`startGame` 拒绝开局（server.ts 的 `change_ready` 同步拦截并提示「系统即将排队更新，请稍等」）；`settleActiveGamesForUpdate` 在宽限到期时对所有进行中的对局调引擎 `forceFinish` 按当前排行榜名次清算（回放存档/rating/房间清理仍由 endGame 回调完成）。纪律事件与自动封禁：豁免仍依据原有 `LobbyPlayer.bot` 鉴权标志，未验证连接不自动获得处罚豁免；引擎投降/挂机时回调 `handleDisciplineEvent` 记入 `disciplineHistory`（含本局玩家数 `playerCount`），再按 `server/auto-ban-policy.ts` 判定——24h 内快速投降 3 次或 AFK 6 次触发自动封禁（1v1 对局的 AFK 不计数），封禁时长按 `automaticBanCount` 指数增长（1h 起步、7 天上限），连续 14 天无违规经 `shouldResetAutomaticBanCount` 判定后重置计数为 0。

**src/server/server-bot-manager.ts** — 服务端托管策略 Bot 管理器（issue #18，仅超管经 `/api/admin/bots*` 操作）。
不另起进程：每次启动生成随机内存令牌（`tokens` Map：token→{username, allowTeam, allowFog, allowMultiLine, allowSimple, simpleDeltaRating}，server.ts socket 中间件查询 `resolveToken`，命中置 `isBot` + `isServerBot` + `serverBotAllowTeam` + `serverBotAllowFog` + `serverBotAllowMultiLine`，并保存令牌的实时配置引用），在服务器进程内用 socket.io-client 连本机回环地址（端口经 `getPort` 回调读取 listen 端口）完成正常握手。模板发现 `listTemplates()`：枚举 `bot-template/` 一级子目录，存在 `strategy.js` 或 `server-bot.js` 且导出 `attachStrategy` 的目录即为可托管模板（展示名/描述取 package.json），模板 ID 严格为目录名防路径穿越；`random-patch-bot` 是 CLI 参考模板、不在其列。策略按模板 ID 经 `createRequire` 动态加载并缓存（`strategyModules` Map）。`start(username, room, template, config)` 拒绝同用户重复启动与同房间占用（清晰中文错误）；`stop(id)` 拆监听、断连、删令牌；`list()` 出运行中 bot（含模板、全部许可、低难度开启门槛差值和连接状态）。`updateConfig(id, config)` 不重启或替换 bot：先把包含新许可的完整快照原子写盘，成功后同步更新运行记录与令牌；server.ts 经 `getSocketId` 更新当前服务端 socket.data，再调用 `lobbyService.updateServerBotConfig` 更新房内成员标志、关闭不再允许的开关并广播，改为允许只解除限制、不自动开启。写盘失败时运行配置、房间与持久状态全部保持原状。日志走 `console.log` `[server-bot]` 前缀（冒烟脚本据此判定对局行为）。重启自动恢复（issue #28）：start/config/stop 把运行中 bot 的 `{username, room, template, allowTeam, allowFog, allowMultiLine, allowSimple, simpleDeltaRating}` 列表原子写入 `data/server-bots.json`；`restore(validateUsername)` 在 listen 后由 server.ts 调用，逐条重做与手动启动相同的校验（用户存在且未封禁、房间号长度 1~15、模板可加载），全部通过才以原配置自动启动，失效记录记警告跳过并随写盘清除；缺少 template/allowTeam/allowFog/allowMultiLine 的旧记录按 `simple-strategy-bot` + 不允许组队/迷雾/多线恢复。缺少低难度配置时恢复为关闭、门槛差值 0。

**src/server/auth-service.ts** — JWT 签发校验 + 多设备 session 活动互斥。
JWT 载荷 `{sub, sid}`，`sid` 经 `userStore.isSessionValid` 校验（独立 sid 与服务端七天过期记录校验）；cookie 名 `auth_token`，7 天。邀请入口另用 HttpOnly `roka_referral` Cookie（30 天、首个有效入口优先），登录/注册成功清除；`appendCookie` 保证认证与邀请 Set-Cookie 并存。`userSocketIds` 跟踪真人活动连接；`activateSession` 串行处理跨 sid 冲突，仅撤销旧活动 sid；`disconnectOtherUserSockets` 保留同 sid 游戏 rebind，`disconnectSessionSockets` 用于当前 sid logout，`disconnectUserSockets` 用于封禁全踢；`isPublicPath(pathname, method)` 按 method 定义公开页面与只读 GET API 白名单（含 `/invite`、`/invite/<用户名>` 与 `/api/users/search` 提及候选），明确排除对局页、认证当前用户接口和写入接口。

**src/server/captcha-service.ts** — canvas 渲染的一次性图形验证码（注册/登录防机器人）。
4–6 位字符（去易混淆字符），`@napi-rs/canvas` 多画布管线（噪声→mask→正弦扭曲→渐变着色）输出 PNG data URI；`verifyAndConsume` 一次性消费，带 `minSolveMs=1100` 防过快提交；纯内存 5 分钟 TTL。

**src/server/contributors-service.ts** — 关于页贡献者数据服务：匿名分页请求 GitHub Contributors REST，10 秒超时；成功结果内存缓存 6 小时，刷新失败优先回退旧缓存，无缓存时经 `handleContributorsRequest` 返回 503。严格校验用户名、对应 GitHub 主页和 `avatars.githubusercontent.com` 头像 URL，过滤 Bot，按贡献次数排序；内部保留数字 ID 供 UserStore 匹配，公开仍只输出 `login/html_url/avatar_url/contributions`，仅真实 contributor 与 OAuth 绑定数字 ID 一致时附加 `rokaUsername`，本地关联不写入 GitHub 缓存。

**src/server/stargazer-service.ts** — 本地 Star 持久表与 webhook 增量。`start()` 只加载 `data/github-stargazers.json`（兼容 `{fetchedAt, stars}`），无网络抓取、refresh API、失败重试或 timer；缺失/损坏时保持未知且不回写用户字段。`handleStarEvent(created|deleted)` 更新并原子保存表，无历史全量表时新 webhook 表也立即可展示/查询。OAuth 初次绑定只查询已有表；已绑定用户字段只通过 webhook 更新，无启动对账。

**src/server/github-service.ts** — GitHub OAuth 绑定与本地 Star 核验。仅申请 `read:user`；高熵一次性 state 绑定 Roka username+sid、10 分钟过期，PKCE S256，code exchange 后调 `/user` 核验数字 ID；每次授权分配 generation，换绑/解绑清除 pending state 并 Abort 正在执行的请求，回调写入前复验 generation 与 UserStore 当前会话；固定回调地址，不接受手填用户名。access token 用以 JWT_SECRET 独立派生密钥的 AES-256-GCM 加密后交 UserStore，不保存 refresh token。Star 绑定写入只调用 `StargazerService.isStarred()`；个人页自动/手动刷新与刷新 API 已移除，不再请求 `/user/starred`；true/false 正常写入 starred/starVerifiedAt，表未就绪的 null 不写这两个字段。OAuth identity 请求仍按原链路处理 401；请求超时覆盖 fetch 与响应体读取，取消会中止真实 HTTP。

**src/server/presence-service.ts** — 统一在线状态模型：「用户最近一次有效请求/动作时间」为唯一事实来源。
`touch` 刷新内存活动时间（在线 = 最近 5 分钟内有活动；「最后在线」= 该时间戳；在线人数 = 窗口内去重用户数），返回是否离线→在线转换；落盘经 `persist` 回调按每用户 60 秒节流（首次活动立即落盘），`sweep` 把掉出在线窗口的用户移出在线集并兜底落盘（由 server.ts 每 30 秒调用）；`listByActivity` 出全员按最后活动倒序的列表（含在线者，首页「在线」列表）；`seed` 从落盘 `lastSeenAt` 重启恢复。时钟/窗口/节流均可注入，便于假时钟单测（scripts/test-presence.mjs）。
_一句话：统一 presence：touch/在线窗口/落盘节流/重启恢复。_

**src/server/webhook-updater.ts** — GitHub push webhook 自动部署与「更新排队」状态机；star 事件由 server.ts 分发给 StargazerService，不进入部署流程。
`POST /postreceive` 对原始 JSON 校验 `x-hub-signature-256` HMAC，push/star/ping 共用鉴权。开始排队或部署后通过 `setUpdateQueued` 禁止开新局。有对局时启动 `UPDATE_GRACE_MS` 宽限期（默认 120 秒，可由 `ROKA_DEPLOY_GRACE_MS` 覆盖），最后一局结束后开始部署，超时则由 `settleActiveGamesForUpdate` 调用 `forceFinish` 清算。流水线依次更新到 `origin/main`、执行 `pnpm install --frozen-lockfile`、`pnpm run build`，最后通过 systemd 或延迟子进程重启。部署失败时经 `onUpdateAborted` 解除排队。`ROKA_DEPLOY_DRY_RUN=1` 只验证排队流程。

### 对局引擎

**src/game-engine.ts** — 对局核心：全状态 + Tick 主循环；正常模式默认按队伍维护探索历史，迷雾对局按接收者视野过滤（见 fog-vision.ts）。

`GameEngine.create()` 静态工厂生成地图（按 `map_mode` 调 `src/map/` 生成器）并选主城；`startGame → beginLoop → scheduleNextTick` 按 `500/speed` ms 走 `gameTick()`：增兵 → pstat 计数/超时击杀 → 按奇偶反转顺序执行每队队首操作（`chkMove/attack`，含智能分兵 `computePush`；X 建指挥所、C 升级主城均耗 50 兵）→ `applyConnectivity` 队伍级连通 BFS（断链减半、孤军 5 回合宽限后每回合 5% 衰减、重连时仅未接兵且兵力大于 1 的格子翻倍）→ AFK 判定 → 胜负判定 → 计算并缓存队伍视野 → 记录回放 → `sendMap`（diff 帧，每 50 tick 或 1/51 概率全量；`buildSnapshotFor` 按接收者出快照：迷雾对局中存活参赛者经 fog-vision 过滤并附 `fog` 数组，观战/出局者默认全视野+全 0 fog，`fogLast` 按玩家做 diff 基线；观战者经 `spectatorViewTeams`（sid→队伍）选了玩家视角时改收该队伍迷雾帧——`setSpectatorView` 校验非存活参赛者后记录偏好并立即补发全量帧同步 diff 基线；外部观战者按 `spectatorSnapshotLast` 独立维护差分基线，复用 Tick 与队伍级过滤快照，不退回每 tick 全量；队伍全员淘汰后已选/新选该视角均安全回退全图，存活但尚未选主城的队伍仍保持自身迷雾视野）。v3 全局队列：每玩家一个全局大队列（`pmove: QueuedOp[]`，操作按到达顺序入队，入队分配单调递增 seq），不再有战线编号与队列路由。Tick 调度按房间开关 `multi_line`（`multiLine`）分派两种模式：单线串行（默认，`multi_line=false`）——每 Tick 每玩家只从大队列头部依次弹出指令，丢弃失效指令（chkMove/attack 失败、chkBuildCity/chkUpgradeCrown 不满足），直到成功执行第一条有效指令为止，本 Tick 不再执行后续；全局队列并行（`multi_line=true`，issue #107）——把队列里的移动指令看作有向边 (x,y)→(dx,dy)，所有入度为 0 的头部指令各执行一步（chkMove+attack，失效即丢弃），头部出队后下一格指令下一 Tick 自动成为新头部；拓扑剥离后仍成环的移动指令每 Tick 按入队序强制尝试 seq 最小的一条以打破死锁（失效则正常丢弃，issue #121）；建造指令（b/c）不参与入度图，当该格不再是任何待发移动指令的出发格时尝试执行，条件不满足即丢弃；空队列不耗 Tick，单链节奏与单线一致。两种模式的汇报协议同为 `lst_moves: number[]`（本 Tick 所有出队项的 seq，含执行与丢弃，客户端按 seq 摘除本地镜像队列）；`init_map` 开局附 `next_seq/queue_ops`，多线对局另附 `multi_line: true`（单线缺省即旧协议行为）；`RKL1` 按 Tick 记录成功操作和投降阶段。Q/E（`retractLast`）撤回大队列尾部最后一条指令。对外接口：`addMove/addBuild/retractLast/clearQueue/popQueue/addSpectator/setSpectatorView/sendMessage/surrender/leaveGame`（server.ts 把 `pop_queue` 分派到 `retractLast` 撤回全局最后一条（E 键），`clear_queue` 不分模式一律分派到 `clearQueue` 清空操作队列（Q 键，issue #120））。友军推兵进入存活队友主城时累兵；当刻原拥有者主城数 ≥2 则 owner 自动转属出兵玩家，最后一座只累兵；原始回放一律按当前推兵规则重建，显式 `t` 转让不兼容。掉线宽限期三件套：`markDisconnected`（只记 `disconnectedAt[id]`，期间跳过 AFK）、`rebindPlayer`（换绑 sid 与 md5 client_id、清队列防幽灵操作、迁移观战视角偏好、补发 `init_map`（携带 `next_seq`/`queue_ops` 序号同步字段，客户端据此对齐本地 seq 计数，修复断线重连后 lst_moves 错位）+全量帧——迷雾对局按该玩家视野或其选择的观战视角过滤，并把 diff 基线对齐到补发快照）、`expireDisconnect`（超时按「挂机」投降，幂等）——计时编排由 lobby-service 负责。投降 `applySurrenderByIndex`：有存活队友则转移领土，否则拆锚点打入孤军。部署清算 `forceFinish(endMessage)`：停表后走正常终局路径（`sendMap(true)` 存档回放 + `finishGame` 结算，`buildGameResult` 以当前排行榜名次出结果），与正常终局共用 `finished` 幂等守卫防重复结算；`finishGame` 支持自定义结束消息（清算时不报「获胜」）。回放：终局 `saveHistory` 存 RKL1 操作流和投降事件；`buildReplayFromActions` 用 `__replay_build__` 哑引擎重放整场生成 `ReplayData`（重建全知棋盘与队伍视野时间线，并验证终局 CRC）。

**src/game-engine/constants.ts** — 数值常量集中地。
`LEFT_GAME=52`、`AFK_MIN_TURNS=60`/`AFK_MIN_MS=60_000`（挂机投降需同时满足）、`DISCONNECT_GRACE_MS=10_000`（掉线宽限，1 倍速=20 tick）、`ISOLATED_DECAY_RATIO=0.05`、`ISOLATED_GRACE_TICKS=10`、`FOG_VISION_RADIUS=1`（普通格 3×3 视野）、`FOG_BUILDING_VISION_RADIUS=2`（指挥所/主城 5×5 视野）。调平衡数值只改这里。
_一句话：AFK/掉线/孤军等数值常量。_

**src/game-engine/general-selection.ts** — 非迷宫地图的开局主城位置选择。
`selectRandomGenerals`：500 组最大-最小贪心候选按间距评分加权轮盘抽取，含按面积/人数折算的硬性最小间距约束（不可达时放宽到最优可达值）。迷宫生成器直接返回完整布局；`GameEngine` 在实时和回放初始化中用独立种子洗牌后映射到参赛座位。
_一句话：非迷宫选址保持原有逻辑，迷宫消费预选布局。_

**src/game-engine/leaderboard.ts** — 每 tick 排行榜与终局名次。
`buildLeaderboard` 扫图累加 army/land，`class_` 标记 `dead`/`afk`；`buildFinalRank` 存活者优先，出局者按出局先后/领土/兵力决胜（compareFinalRank 比较器）；`buildFinalRankTeams` 为个人全序的队伍分组投影（组序=队伍名次序、组内=个人名次序、color=组内最小玩家 id），归档回放时写入索引供回放列表组队合并展示。
_一句话：每 tick 排行榜与终局名次计算。_

**src/game-engine/map-encoding.ts** — 棋盘状态 → 扁平协议数组。
`buildFullVisionArrays` 产出 `{grid_type, army_cnt, isolated}`；grid_type 编码：山 201、中立 200、沼泽 204/owner+150、指挥所 owner+50、主城 owner+100、普通格 owner；isolated：0 正常/1 宽限期/2 衰减期。前端渲染直接消费，**改动需前后端同步**。
_一句话：棋盘状态 → 扁平协议数组编码。_

**src/game-engine/fog-vision.ts** — 按队伍计算当前视野，维护正常模式探索位集和最后所见建筑与领土颜色，生成带 `fog` 和 `fog_color` 的过滤快照并记录回放视野与记忆时间线。`observeTerritoryLoss` 在己方最后可见领地失去归属时清除建筑记忆，并按敌方占领或自然归零更新颜色记忆。玩家和观战者用最后下发的快照作差分基线。
_一句话：队伍视野、建筑记忆与过滤快照。_

**src/game-engine/replay-helpers.ts** — 帧差分与克隆工具。
`getDiff` 生成 `[index, value]` 对（实时 diff 帧同用）；`buildReplayPatch` 生成 forward/backward 双向 patch。
_一句话：回放/实时帧 diff 与 patch 构建。_

**src/game-engine/replay-scheduling.ts** — RKL1 操作流 → 按回合调度的动作表。
校验坐标、操作和回合，将选中格指令或动作批次解码为 `scheduledBatches` 与 `scheduledSurrenders`。`buildReplayFromActions` 按当前规则逐 tick 重建，无法执行任何一条已记录操作即判为不兼容。
_一句话：RKL1 操作流 → 按回合调度的动作表。_

**src/game-engine/tick-growth.ts** — 兵力增长规则。
主城默认每 tick +1；简单难度下官方托管席位的主城只在偶数 tick +1。正常普通格与指挥所每 50 tick +1。仅单线的正常普通格在第 26–50 tick 每 tick 额外 +1（第 50 tick 合计 +2）；多线没有爆发加成。孤军、沼泽和中立格不产兵。`scripts/test-tick-growth.mjs` 覆盖两种模式下的增长边界，纳入 `pnpm test`。
_一句话：主城/地块/爆发期兵力增长规则。_

### 地图生成（src/map/，纯函数层）

**src/map/map-core.ts** — 公共底座：`Tile` 类型（-2 出生点/-1/0 空/1 山/2 沼泽）、`SeededRandom`（SHA-256(token) 驱动 mulberry32，同 token 同图）、`computeBaseMapDimensions`（随机图的 45×45 按 ratio 缩放取奇）与 `computeFixedMapDimensions`（华夏固定尺寸）、`checkConnection`（并查集，主连通分量 >90%）、`markLargestComponent`、地形系数派生。
_一句话：地图生成器公共底座（Tile 类型、种子 RNG、连通性）。_

**src/map/map-size.ts** — `resolveMapSizeRatioByPlayers`：人数 → 地图宽高比例（二次函数，下限 0.34）；`resolveMapSizeRatioByPlayersAndRegion` 为台湾省应用 1.5 倍边长倍率。
_一句话：人数 → 地图宽高比例的纯函数。_

**src/map/random-map-generator.ts** — 默认随机图：用 `scatterRandomTerrain` 按格撒山/沼泽（上限 0.24/0.16），反复重试直到连通；同时定义所有生成器共用的 `MapGenerationConfig`/`GeneratedMap` 类型。不预置中立城市（城市只由玩家建造）。
_一句话：默认随机图生成 + 生成器公共类型定义。_

**src/map/maze-map-generator.ts**：用 `carveMaze` 为「峡谷回廊」生成 6 张开墙比例不同的连通回廊，联合选择地形、沼泽与主城布局。拥挤时只开足够的内部墙以保证容量；优先保留非死端布局。返回按坐标规整的普通地出生点，`assignMazeSeats` 用独立种子排列座位。

**src/map/maze-layout.ts**：每张候选图最多 5 次最远点重启、52 次单点交换，复用按出生格缓存的 BFS 距离场。按最小点对距离档位、最弱开局平地档位、近程与领地离散度等分层比较。多源 BFS 将等距格均分给最近主城；沼泽分配保留出生格、优先保护半径 6、10 的平地，并扣减平地富余区域的份额。

迷宫只保留当前的生成与初始化路径，不为旧算法或旧录像保留兼容副本、版本标记或双路径；实时对局与地图预览共用此路径，操作回放直接按当前规则重建。

**scripts/evaluate-maze-fairness.mjs / scripts/test-maze-fairness.mjs**：用房间尺寸规则与真实回放初始化对照 720 局公平性矩阵；专项回归覆盖小图拥挤、活局/操作回放、座位洗牌、平地与 Voronoi、其它地图字节不变。通过 `test:map-generation` 纳入 `pnpm test`。


**src/map/crown-spacing.ts / scripts/check-crown-spacing.mjs**：超级随机共用绝对 14 步与按可通行面积计算的相对下限，取较大值，并禁止同行列直通。验收脚本独立在引擎编码棋盘上做四邻 BFS，统计最近敌距、直通及被山阻断的敌对对数，按人数和尺寸比较去除换色和对称变换后的布局。拥挤小图逐种子报告，含 16 席仅距 6 步的回归。

**src/map/mega-random-map-generator.ts / mega-random-seats.ts / map-geometry.ts**：依次负责 16 族等概率地形与实际空区填充（标准散点复用 `scatterRandomTerrain`，峡谷成廊复用 `carveMaze`）、各分区完整候选池抽样与距离场公平筛选、共用的桥梁和分区几何。仅生成器诊断返回族 ID 和渡口位置；不写入房间、示例或回放协议。

**scripts/check-crown-repacking.mjs**：穷举超级随机限次搜索用尽后的确定性重排。按地形族和各队人数的无序组合覆盖全部 2–16 席输入；种子和请求尺寸不参与最后一次重排，座位返回前映射回原玩家顺序。该生成器检查不计入真实引擎样本。

**scripts/test-mega-random.mjs**：复用 `evaluate-maze-fairness.mjs` 的独立引擎棋盘测量，覆盖标准/大图全部人数、地形结构与出生分布、单格断路、岛岸、渡口先到、组队和观战席、正常迷雾、公开示例、RKL1 客户端。输出 `/tmp/roka-mega-random/metrics.json` 与逐族预览。

**scripts/measure-mega-terrain.mjs**：在引擎编码棋盘上用逐行直方图测最大全普通地矩形和方块，独立测不含山沼的最大方块。去掉外圈、归一到 31×31 后，以八种朝向中最小的 Jaccard 距离比较不同种子的山沼位置。超级随机专项按族记录以上指标及峡谷山墙、回廊、最近敌距证据。


**src/map/archipelago-map-generator.ts** — 「群岛要塞」：沼泽海上放 3×3–4×4 矩形岛（互不邻接，≥2×人数+1 个），海岸噪声扩边，多次重启贪心挑分散的玩家出生岛；重试上限 220 次，失败回退随机图。
_一句话：矩形群岛 + 分散出生岛挑选，失败回退随机图。_

**src/map/mediterranean-map-generator.ts** — 「地中海」：椭圆径向公式填中央海（沼泽+零星山），外围环形陆地撒山/沼泽；多源 BFS 算距海距离，在外缘带挑「不靠海」的分散出生点。
_一句话：中央海椭圆 + 环陆出生点分散选址。_

**src/map/huaxia-land.json** — 由 `scripts/generate-huaxia-land.py` 从 Natural Earth 1:50m land v4.0.0 下载并简化的 WGS84 陆地多边形子集；只保留覆盖华夏各视口的真实底图数据。

**scripts/generate-huaxia-land.py** — 可复现底图转换脚本，记录 Natural Earth 下载 URL、版本、公共领域许可和简化参数。

**src/map/huaxia-terrain-data.ts** — 真实 Natural Earth 陆地多边形引用，以及有地理依据但非 DEM 测绘的山脉轴线和游戏化关隘。
_一句话：真实公开陆地底图 + 明确标注的游戏化地形层。_

**src/map/huaxia-regions.ts** — 华夏九地区（秦/汉/唐/辽/宋/元/明/中国/台湾省）的独立经纬度矩形、球面矩形面积和稳定 ID；矩形面积是视口面积，历史疆域面积因没有可靠边界矢量而明确为未知；旧 `qing` / `hong-kong` ID 归一为中国。
_一句话：按代表时期估计的独立地理视口配置。_

**src/map/huaxia-season.ts** — `isHuaxiaSeasonActive(date)` 以 `Asia/Shanghai` 判断每年 10 月 1 日至 10 月 7 日（含全天）的年度开放窗口；纯函数可传固定 Date 测试。
_一句话：华夏地图年度国庆开放窗口。_

**src/map/huaxia-map-generator.ts** — 按地区矩形投影真实陆地多边形，矩形内非历史疆域陆地和离岸岛屿均保留为可见陆地；只有最大陆地连通块的平原进入 `st` 出生池，其他陆块不出生。海陆比例随视口变化；固定山脉层并标记最大连通分量，不读取地图 RNG，种子只在后续出生点选择中生效。
_一句话：地理矩形视口内的真实海陆栅格化生成。_

### 存储与工具

**src/binary-store.ts** — 四个 Store 共用的存储底座（issue #67）：统一 v8 serialize + brotli q6 编码（`encodeBinary`/`decodeBinary`，磁盘格式与历史一致，旧数据免迁移）；`writeFileAtomicWithBackup` 原子写入（临时文件 + rename）并在替换前把旧文件复制为 `.bak`；`readFileWithBackup` 在主文件缺失/损坏时自动回退 `.bak`；`CoalescingFileWriter` 合并写盘——同一文件尚未开始的排队写请求被最新快照合并（先到的等待者随合并后的写一并完成），突发连续写入只压缩落盘一次（brotli 惰性执行，被合并的快照零开销）。
_一句话：存储底座：统一编码、.bak 备份回退、合并写盘。_

**src/auth-store.ts** — 用户/会话/Rating/积分存储（`data/users.bin`，v8 serialize + brotli，经 binary-store 底座）。
密码使用 scrypt 加盐与 `timingSafeEqual` 校验。首个注册用户为唯一超级管理员（`isSuperAdmin`，不可剥夺、不可封禁，同时拥有 admin），旧数据由 `migrateRoles` 初始化超管。超管可用 `setAdmin` 授予或撤销普通管理员权限。`bannedUntil` 为毫秒时间戳，-1 表示永久封禁，缺省表示未封禁。`getBanStatus` 惰性判断到期，`banUser`/`unbanUser` 修改封禁，`listUsersForAdmin` 供后台读取。

Glicko-2 新账号从内部 `R=1500, RD=350, σ=0.06` 开始。`UserStore.ensureReady` 将版本 2 原子备份并升级为版本 3，给内部 R 加 300，并根据 `ratingGames - history.length + i + 1` 换算历史正分点。末个历史点为正分时用精确内部 R 计算，原零分点保留 0。`getDisplayRating` 使用 `max(0, round(R - 1500 / 2 ** ratingGames))`，新账号显示 0，RD 与公式无关。`ratingHistory` 存储窗口前的 Elo 显示分和后续实际计分局的显示分（上限 1000 点）。`getRatingRank` 与榜单共用有效封禁、计分局数与 7 天计分活跃候选集，按显示 Rating、注册时间、用户名稳定排序。`displayRatingRank` 生成个人页分段名次。

积分逻辑集中于 `getGamePoints` 和 `calculateHistoricalPoints`，每局 40 基础分加 40～100 排名分，动态奖励为发帖 30、获得互动 10、点赞他人 10、评论 20。`applyPointsUpdates` 支持正负更新并限制最低为 0。`initializeHistoricalPoints` 依据独立的 `UserFile.pointsMigrationVersion` 一次重建旧积分，避免重复叠加旧奖励。`lastSeenAt` 记录最近一次有效请求或操作，由 presence-service 节流调用 `setLastSeenAt` 写入。`listLastSeen` 供启动时加载在线记录，`resolveUsername` 和 `searchUsernames` 供用户名解析和前缀搜索使用。
可选 IP 字段 `registeredIp` / `lastIp` / `lastIpAt` / `ipHistory` 向后兼容旧 users.bin；注册与登录立即记录，已认证 HTTP 活动按用户+IP 至少 5 分钟节流。历史最多 20 个规范化 IPv4/IPv6，重复 IP 合并时间，超出淘汰最久未活动项；不改变 presence 语义。IP 与历史只由 `listUsersForAdmin` 输出，公开 DTO 不携带。
排行榜 `listTopRated` 只出最近 7 天内有计分比赛且未被封禁的用户。活跃时间 `lastGameAt` 随 `applyRatedGame` 更新。距今 ≥ `LEADERBOARD_INACTIVITY_MS`（7×24×3600×1000）即暂时下榜，重新计分即回榜。Bot 账号与封禁到期的账号适用相同规则。
可选 `github` 记录保存 OAuth 数字 ID、login、绑定时间、加密 access token 与 Star 核验快照；`usersByGithubId` 保证数字 ID 唯一，加载重复记录即拒绝启动。`linkGithub` 在首次 await 前同步完成冲突检查与换绑，`unlinkGithub` 释放 ID，`updateGithubStar` 以预期 ID 阻止迟到响应覆盖解绑/新绑定。公开个人资料只含 login、GitHub URL、Star 状态和核验时间；已 Star 快照超过 `GITHUB_STAR_BADGE_MAX_AGE_MS`（1 小时）仅核验状态标为 stale，持久化金色前半名不变，token 与管理/榜单等 DTO 隔离。
推广大使数据直接保存在 `UserFile.referrals` 与 `referralClicks`，沿用同一原子写盘与重启恢复，不使用 Supabase/数据库。注册时仅给新账号建立一条固定归因并排除自邀；`activateReferral` 在 await 前同步占用状态，保证进程内与跨请求幂等，重复同局返回 duplicate、后续对局或已排除归因不再激活。`getPublicProfile` 只附 `{activatedCount,badgeLevel}`，`listAmbassadorWall` 只出大使用户名与汇总并按名字排序，私人 invitee↔referrer 关系仅 `listReferralsForAdmin` 提供；`excludeReferral` 撤销异常奖励但保留审计记录。
_一句话：用户/会话/Rating/邀请归因存储，brotli 压缩 users.bin。_

**src/feed-store.ts** — 动态存储（`data/feeds.bin`，同 v8+brotli）。
分页 `listPage`/`listByAuthor`，只读迁移快照 `listAll`；发帖 1–300 字 + 30 秒/人冷却（`FeedCooldownException` 带 `retryAfter`）；评论 1–200 字、每帖上限 200 条，`removeComment` 删除评论（权限校验在 server.ts：作者本人或管理员）；点赞切换。server.ts 按发帖/互动操作同步发放与回扣积分。写入（发帖/编辑/评论）经 `parseMentionTokens` 解析正文 @提及存入可选字段 `mentions?: string[]`（旧数据无此字段，读取与渲染均按缺省兼容）。
_一句话：动态帖子/点赞/评论存储（含 @提及落库），带发帖冷却与评论删除。_

**src/announcement-store.ts** — 公告单文件 JSON 存储（`data/announcement.json`），原子串行写 + `.bak` 备份回退（binary-store 底座），`ANNOUNCEMENT_TEXT_MAX=500`。文本本身不渲染，渲染由上层经 `text-render.ts` 完成。
_一句话：公告单文件 JSON 存储，原子串行写。_

**src/replay-store.ts** — 维护内容寻址的 RKL1 文件和索引。观看与下载共享只读路径，校验尾帧与 SHA-256 ID 后发送原档；索引继续使用 v8 和原子备份。


**src/rpl.ts / src/rpl-check.ts** — 跨端的自适应操作编码、严格解码、文件和终局 CRC。协议布局见 README。

**src/replay-worker.js / scripts/build-replay-worker.mjs / src/game-engine/browser-crypto.js** — esbuild 构建同源 worker，使用同步 SHA-256 种子前缀复用引擎；进度、错误和终局校验后的回放返回主线程，棋盘帧数组和领土颜色时间线共用可转移缓冲区。


**src/text-render.ts** — 服务端富文本渲染，公告与动态共用唯一入口 `renderRichText`。
流程：KaTeX 预渲染 `$$..$$`/`$..$` → marked（GFM+breaks）→ 换回公式 HTML → sanitize-html 白名单（仅 http(s)/mailto scheme）过滤 XSS。新增允许的 KaTeX 标签/样式需同步改 `sanitizeOptions`。`renderRichTextWithMentions(text, resolve)` 在其后追加 @提及渲染（动态/评论用）。
_一句话：Markdown+KaTeX 渲染并消毒为安全 HTML（+可选 @提及链接）。_

**src/mentions.ts** — @提及解析与渲染（issue #74）。
`parseMentionTokens` 按 `(?<![A-Za-z0-9_@])@([A-Za-z0-9_]{3,20})(?![A-Za-z0-9_])`（与注册用户名规则一致）提取候选，按出现顺序去重、保留原文大小写；写入时由 feed-store 落库。`renderMentionsInHtml` 在消毒后的 HTML 上按「标签/文本」切分，只在非 code/pre/a 文本里替换：resolve 返回规范用户名则生成 `<a class="mention rt-unrated" data-username>`（链接在消毒后插入，无需放宽白名单），返回 null（用户不存在/改名）则保持普通文本。用户名受正则约束 + HTML 转义，无注入面。
_一句话：@提及解析 + 消毒后 HTML 的安全链接渲染（不存在降级文本）。_

**src/rating-color.ts** — `ratingTier(rating, ratingGames)` → `{className: 'rt-*', title}`，阈值仿 Codeforces（<1200 gray … ≥2400 red），无对局为 unrated；`src/server.ts` 的 `usernameAppearance` 先以有效封禁覆盖为 `rt-banned` / `已封禁`，再对未封禁管理员覆盖为 `rt-admin` / `Headquarters`。CSS 类对应 `static/styles/rating.css`。
_一句话：Codeforces 式 rating 段位颜色映射。_

**src/runtime-env.ts** — 启动期 `.env` 自解析（不依赖 dotenv），`JWT_SECRET`/`WEBHOOK_SECRET` 缺失则自动生成并回写 `.env`。
_一句话：.env 加载与密钥自动生成回写。_

**src/types.ts** — 全项目共享类型与协议常量（纯类型）：`MAX_TEAMS=16`、`MoveMode`（0 智能分兵/1 半兵/2 全冲）、`ChatScope`、`ChatFoldPayload`（chat_message 可选折叠负载 `{name, verb}`：进出类系统消息由客户端连续合并显示，issue #113）、大厅/房间视图（`LobbyConfig`/`RoomUpdatePayload` 含 `fog_mode` 三态模式、`multi_line` 全局队列开关、`map_size` 大地图开关、九地区 `map_region` 华夏字段与 `map_token_custom` 自定义种子标记）、`UpdatePayload`（grid_type/army_cnt/isolated/可选 fog/lst_moves（本 Tick 出队 seq 列表）/leaderboard/kills/is_diff）、回放类型（`ReplayPatch` forward/backward、`ReplayActionData` RKL1 操作流与定序投降事件）、Feed 类型。公开请求拒绝非法地区值，缺省为 `china`。**改协议字段基本都要动这里。**
_一句话：共享类型/协议定义汇总。_

**dist/** — `pnpm run build`（tsc）产物，目录结构与 `src/` 一一对应，是运行时实际加载的代码；勿手改，行为与源码不符时先确认是否重新 build。

---

## 前端源码地图（static/）

原生 JS + jQuery；HTML 均由 `views/` 中的同名 Pug 模板构建生成，不直接维护 `static/*.html`。共享 Header 用于 about、ambassadors、community、login、develop、develop-bot、replays、tutorial-text，其中 replays 保留查询、分页和上传控件；index、game、tutorial、profile、admin、updating 不加载共享 Header。

- **内容/文档页**（about、develop、develop-bot、tutorial-text）：共享 `styles/docs.css` 统一样式与 `docs.js`（登录态展示、`data-goto` 导航、KaTeX 公式渲染，含数学内容的页面引入 `vendor/katex/` 的 katex.min.js + auto-render.min.js）；页面特有样式保留内联。
- **功能页**：index.html / profile.js（REST 交互，socket `home_*` 失效通知驱动刷新）；game.html + main.js + main/\*（对局与回放共用一套骨架，**脚本全局化、加载顺序敏感**）。

### 功能页

**views/index.pug → static/index.html**（~1000 行，脚本基本内联）— 首页/大厅：个人信息、房间列表、回放列表与上传、动态、公告、排行榜、在线人数与「在线」列表。回放板块固定显示最新 10 条，无分页与统计图，上传操作区提供「全部回放」入口。回放列表名次列按队伍合并展示：索引项带 `teams`（终局队伍分组，组序=队伍名次序）时同队一组（组内 `, `、组间 `›`，不展示玩家配色色块），旧数据无 `teams` 回退 `rank` 平铺；名次列成员名与房间列表房主名统一走 `username.js` 组件（rating 颜色 + 点击跳主页，接口不带颜色时经 `/api/user-colors` 批量补色）。
数据走 REST，socket 以 `?home=1` 连接监听 `home_rooms/home_replays/home_leaderboard/home_announcement/home_feeds/home_online` 失效通知（事件无 payload）。顶栏在线人数与右栏「在线」列表（排行榜下方，按最后活动倒序的前 8 位用户及其相对活动时间，含自己与当前在线者）由 `/api/online` 驱动。排行榜与在线条目把完整外观 DTO 直接传给 `usernameLink(item.username, item)`，首次渲染即写入含 `starred` 的缓存并显示 Star 前半名，不依赖个人页或 `/api/user-colors` 二次请求。`home_online` 收到后对比在线人数快照，增加时经 `notify.js` 弹「有玩家上线」后台通知；`home_rooms` 收到后对比房间号快照，出现新房间时弹「有新的房间」后台通知。公告缓存 `announcementRawText` 供编辑回填、注入服务端消毒的 `data.html`；动态列表为就地增量渲染（issue #85）：刷新时已存在的动态在原 DOM 上只更新变化字段并按序重排，新帖插入、消失帖移除，评论展开态与正在输入的评论框/内联编辑态不被打断；最新动态与评论 `authorInfo` 经 `usernameCacheSeed` 同步到既有用户名节点，含 Star 前半名授予与撤销；动态原文与渲染 HTML 分别存 `$item.data('raw-text'/'raw-html')` 供编辑回填与变更检测；动态正文/评论渲染后经 `ensureUsernameColors` 为服务端注入的 @提及链接（`data-username`）批量补 rating 颜色，发帖框与评论框带 `data-mention` 由 mention-autocomplete.js 提供 @提及补全；上传回放 POST `/api/replay-upload` 后以 base64 存 sessionStorage 跳 `/replays/local`。

房间列表在首页脚本启动时立即请求 `/api/rooms`，`home_rooms`、Socket.IO 重连成功和 BFCache 恢复共用调度：请求开始间隔至少 1000 ms，同一文档最多一个请求（含响应体处理）在途，期间的失效信号合并为一次后续刷新。首次连接和普通 `pageshow` 不重复请求，无轮询或失败自动重试。

_一句话：首页大厅，房间/回放/动态/公告/排行榜全内联脚本。_

**views/game.pug → static/game.html** — 对局页与回放页共用 DOM 骨架，无业务脚本。`static/main.js` 和 `static/main/room-controls.js` 同步官方托管 Bot 房间的 AI 难度选择。回放标题只在回放包含托管 Bot 席位时显示难度，`static/main/replay-binary.js` 将原档解码后的 `server_bot_seats` 映射成观看端 `managed_bots`。

**AI 难度协议** — `src/types.ts` 定义 `ai_difficulty`（`normal | simple | very_easy`）与 `server_bot_seats`（开局时冻结、从 1 开始的席位编号）。管理页配置低难度许可 `allowSimple` 和开启门槛差值 `simpleDeltaRating`。`src/server/server-bot-manager.ts` 负责配置持久化、恢复和令牌权限。`src/server.ts` 将权限同步到房间并处理 `change_game_conf`，`src/server/lobby-service.ts` 校验公开 Rating 门槛和房主例外。`src/game-engine.ts` 将难度与席位用于 `init_map`（含断线换绑/外部观战）及 `src/game-engine/tick-growth.ts` 的皇冠与爆发增长。`src/rpl.ts` 用 Meta bit5–6 保存三档难度，观看 worker 重建后提供难度给回放页，原档缓存版本为 7。
按序加载 crown.js → sw-register → username.js → core-globals → notify.js → replay-binary → replay-cache → room-controls → replay-controls → replay-stats → render-update → blink-clock → main.js（顺序敏感）。另加载 `/styles/rating.css`（rt-* 用户名 rating 颜色，对局排行榜/聊天/房间成员名经 username.js 组件使用）。关键 DOM：`#disconnect-banner`（断线横幅）、`#map`、`#menu`、`#status-alert`（按钮按下标访问，改结构需同步 main.js）、`#surrender-alert`（投降确认）、`#spectate-mode`/`#tabs-spectate-mode`（观战中的「下局模式」选择器，仅观战时显示；其容器内另有 `#spectate-view-section`/`#tabs-spectate-view` 观战视角选择器，仅迷雾对局的观战者显示）、`#replay-loading(-bar/-text)`、`#replay-error-alert`、`#replay-view-section`/`#tabs-replay-view`（回放视角选择器，仅迷雾对局回放显示）、`#replay-title`（回放参赛者标题区）、`#replay-stats`/`#tabs-replay-stats`/`#replay-stats-canvas`（回放局势统计图）。

在手机回放中，`#game-info` 将 `#game-leaderboard-scroll`（可滚动的排行榜）与 `#replay-stats` 纵向排列；桌面与实时对局继续使用原有固定定位。排行榜与回放信息区共享 `refreshDeployBanner()` 写入的 `--deploy-offset`。

_一句话：对局/回放页骨架与脚本加载顺序。_

**static/main/replay-stats.js** — 回放参赛者标题与局势统计图（桌面和手机均初始化）。
`initReplayTitle()` 按末帧 leaderboard（最后一个 forward patch，无 patch 用 initial）经 `replayFinalRankGroups` 生成 `#replay-title`——组队局同队成员逗号分隔、队伍间「>」分隔且组序为终局名次序（非队号序），迷雾组队局沿用 fog-team-names 规则只显队名；标题区成员名统一走 `username.js` 组件（`usernameLinkHtml`），不展示玩家配色色块；`initReplayStats()` 从 initial + 各 forward patch 自带的 leaderboard 预计算各队（非组队局=各玩家）每帧兵力/领土序列（O(帧数×玩家数)，不扫棋盘），顺手产出全程兵力/领土最大位数 `replay_stats_max_digits`（issue #93）——回放加载时据此一次锁定排行榜兵力/领土两列宽度（经 render-update.js 的 `applyLeaderboardColumnLock`），统计图顶部最大值标注按预留位数（最宽数字「8」估宽）排版防探出挤压曲线；在排行榜下方 `#replay-stats` 画 canvas 曲线图：居中滑动窗口平均平滑（半径随局长缩放，上限 15）+ 原始值浅色底层、兵力/领土 tabs 切换、组配色读 map.css `.cN` 计算样式（样式表未加载完时读到透明色——透明结果不入缓存且底图绘制延迟重试，防折线永久不可见）；底图离屏缓存，`refreshReplayStatsFrame()`（render-update.js 每帧调用）只 blit 底图 + 画当前帧竖线游标；点击/拖动图面经 `jumpToFrame` 跳转进度。统计图图例（legend）非组队局是用户名，同走 `usernameLinkHtml`；组队局是队名保持纯文本；图例同样不展示配色色块。
桌面宽度下由 `ResizeObserver` 随排行榜尺寸更新图表定位；手机端由 CSS 让图表排在排行榜下方。图表以 Pointer Events 和指针捕获实现进度拖动，抬起、取消、丢失捕获或窗口失焦时清理状态。

_一句话：回放标题区 + 局势统计曲线图（平滑、游标、点击或拖动跳转）。_

**static/main.js** — 对局/回放主控制器：维护单一 `route` 大队列，队列项带 `seq`，按 `init_map.next_seq/queue_ops` 与服务端对齐；Q 清空队列、E 撤回队尾，不分模式（issue #120）。

地图手势（`bindMapGestures()`）只跟踪从 `#map` 或 `#map_back` 按下的指针：单指/鼠标平移、两个地图触点捏合缩放；滚轮缩放也限于地图区域。格子点击和路线操作仍独立于手势处理。
房间心跳在当前连接首次确认成员身份时立即发送，之后每 30 秒一次；重复房间快照不触发上报，断线作废尚未完成的心跳签名。准备按钮与席位选择以服务器快照为准。
回放模式：`/replays/local` 读 sessionStorage 且不缓存；服务端回放先查 replay-cache IndexedDB，命中并解码成功即显示完成进度；失效/损坏则 `fetchReplayWithProgress` 流式下载（`X-Replay-Size` 头更新 `#replay-loading-bar/-text` 进度），解码成功后异步写缓存，写失败不影响观看；加载提示在 document.ready 里显示（main.js 在 head 同步执行，顶层访问不到 DOM），最后 `replayStart`。对局模式：`connect` 隐藏断线横幅并重发 `join_game_room`（支撑 10 秒宽限恢复）；房间心跳（每 30s 一次 `room_heartbeat`，防止准备阶段被服务器因 600 秒无心跳踢出）不随 `connect` 启动，改为收到 `room_update`（仅发给房内 socket，即成员身份确认信号）后启动并立即上报一次，`disconnect`/`room_kick` 时停止——未进房的挂着标签页不再发心跳（服务端对房外心跳也不计 presence）；收到 `room_kick` 跳转首页；`disconnect` 区分顶号（跳首页）与断网（显示横幅）；`room_update` 对比成员 uid 快照检测新玩家进房、`starting` 表示开局，两者在页面后台时经 `notify.js` 弹浏览器通知，同时维护 `roomMemberTeams`（uid→队伍）供聊天色块门闸用——房间成员名（`#teams`）统一走 `username.js` 组件（ready 下划线改内联 style，避免 rt-* 的 text-decoration:none 盖掉）；`chat_message` 渲染按三门闸决定用户名色块——跨房转发（带 `room`）不给色、对局中仅排行榜内未淘汰者给分配颜色（`gameLeaderboard`）、准备阶段仅参赛席（team>0）给座位颜色，观战/房外只显用户名；色块是局内配色（.cN），用户名本身经 username.js 组件渲染（rating 颜色 + 点击跳主页）；连续进出类系统消息折叠（issue #113）：带 `fold` 负载且上一条仍是折叠元素时就地合并更新文案（同类谓语续列人名、同名去重仅保留首次出现（issue #124）、超 3 人截「等 N 人」、谓语混杂降级「进出了房间。」），中间插入任何其他消息即断链，纯函数在 core-globals.js；操作入队 `addroute/addbuild/...` 后 emit（`lost`/`game_ended`/不在对局时直接丢弃不入队不发送，防止本地自增 seq 与服务端错位）；`keypress` 分发 WASD/Z/X/C/Q/E/T/Enter/Esc/空格（X 建指挥所、C 升级主城；Q 清空队列、E 撤销队尾，不分模式，issue #120）。主城转让（issue #81）：`click` 点到队友存活玩家的主城（grid_type 100~149 且排行榜同队）弹 `#crown-transfer-alert` 确认后发 `transfer_crown {x,y}`；收到 `crown_transfer_request` 弹 `#crown-transfer-request-alert`，按钮回 `transfer_crown_reply {accept}`；两个弹窗随 `starting`/`init_map`/`left` 关闭。部署更新排队：`deploy_queued` 事件与 `room_update.update_queued` 驱动——对局中显示 `#deploy-banner`（「系统即将更新」），准备阶段禁用 `#force-start` 并显示「系统即将排队更新，请稍等」（点击与服务端 `change_ready` 双重拦截）。
_一句话：对局/回放主控：socket、输入、队列、回放加载。_

**static/main/core-globals.js** — 跨文件共享常量（须最先加载）：`htmlescape`、方向表、回放魔数 RKL1、`normalizeMapTokenInput`、兵力数字缩字档 `armyCountShrinkClass`（位数 → `army-num-d5~d8` 类名，≤4 位返回空串，issue #116）、`replay_view_team`（回放视角：0 全知 / 队伍编号）、`spectate_view_team`/`fog_mode`/`self_team`（实时观战视角状态：所选队伍、是否迷雾局、自己房间队伍）、`roomMemberTeams`（房间准备阶段 uid→队伍表，room_update 维护，聊天色块门闸用）、`gameLeaderboard`/`lb`（当前对局排行榜，render-update.js 每帧更新，聊天色块门闸用）、`lb_lock_digits`/`LB_LOCK_DIGITS_MAX`（排行榜兵力/领土列宽位数锁定状态，封顶 6 位只增不减，issue #93）、`findGameLeaderboardEntry`（按座位号查榜）以及迷雾局观战/回放共享名称显示助手（`fogTeamGame` 组队局判定——任一队伍 ≥2 人；`fogTeamName`/`fogDisplayName` 组队显队名「队伍 N」、非组队显用户名；`fogObserverView` 判定当前是否迷雾局观战/回放视角）——实时观战视角 tabs、回放标题区与视角 tabs 继续按 fog 规则显队名；终局名次助手（`replayFinalRankCompare`/`replayFinalRankGroups`——与服务端 `compareFinalRank` 逐字一致的排序口径，末帧 leaderboard 现算队伍名次分组，回放标题区用）。

_一句话：共享常量：方向表、回放魔数、转义工具、进出消息折叠纯函数。_

**static/main/render-update.js** — 帧渲染器：`render()` 全量重算格子 class/内容（归属着色、selected/attackable/isolated、迷雾格 `fog` 遮罩、队列箭头（全局队列局逐条队列绘制，着色与普通对局完全一致，不区分队列）、建造角标；深灰格无地形和内容，浅灰格仅显示自然地形；兵力数字超过 4 位时经 `armyCountShrinkClass` 套 em 缩字类只缩不放大，issue #116），仅变化时写 DOM（格子元素与内容走 main.js `init_map` 构建的 `cell_elems`/`cell_html` 缓存表，随 n/m 重建，免每帧 id 选择器查找与 innerHTML 序列化读取，issue #87）；`update(data, options)` 消费 `is_diff` 差分或全量帧（含可选 fog 数组合并），`options.silent` 为静默路径——只应用局面补丁即返回，跳过视野查询/渲染/榜单/统计图等（回放跳转中间帧用，见 replay-controls.js `jumpToFrame`），按 `lst_moves` 序号数组同步本地队列，渲染排行榜/回合计数/爆发期红边（每帧把排序后的榜单写入全局 `lb`/`gameLeaderboard` 供聊天色块门闸查榜），处理 `kills[client_id]` 与 `game_end` 结算弹窗。排行榜名字列统一走 `username.js` 组件（`usernameLinkHtml`，td 保留 `.cN` 作局内配色色块背景，名字链接为 rating 颜色 + 点击跳主页，每帧 `usernameEnsureColors` 批量补色带缓存去重）；「你被 X 击败了」弹窗的击败者名同走组件。兵力/领土列宽锁定（issue #93）：`lb_lock_digits` 记录本局显示过的最大位数（封顶 6、只增不减），经 CSS 变量 `--lb-army-w`/`--lb-land-w` 给 `td.lb-army`/`td.lb-land` 下发 ch 单位 min-width（含 0.5ch 非等宽字体余量），`resetLeaderboardColumnLock` 在 init_map 时重置；回放由 replay-stats.js 预处理一次锁定到全程最大值。回放模式每帧经 `applyReplayFogView` 按 `replay_view_team` 和当前 Tick 二分查询服务端时间线；实时模式由 update 帧是否携带 `fog` 字段置 `fog_mode`，并每帧 `refreshSpectateViewTabs(data.leaderboard)` 维护观战视角 tabs。实时对局（含迷雾观战）的玩家列显示真实用户名链接与实时帧携带的 AI 标记，并用 `fogTeamGame` 判定是否显示队伍表头及每行队号（至少两名玩家同队时显示）；回放保留队伍列并显示真实用户名。组队局回放的排行榜按团队合并：每队一个整体条目显示团队总兵力/领土并按总兵力排序，队内成员按兵力排序缩进附后（成员行显示真实用户名）。每帧末尾调用 `refreshReplayStatsFrame()`（replay-stats.js）刷新统计图游标。
_一句话：帧渲染器：update 帧合并 + 地图/榜单更新。_

**static/main/replay-binary.js** — 启动观看 worker、上报进度并接收检查点、正反差分和队伍视野；按格二分查询视野及最后所见建筑与领土颜色。`render-update.js` 合并实时 `fog_color` 全量或差分，回放则从时间线读取相同的颜色，统一以灰化配色渲染记忆。

**static/main/replay-cache.js** — 浏览器 IndexedDB 回放缓存：原始哈希 ID 为键，存原始 RKL1 ArrayBuffer、缓存版本、下载/最近查看时间、字节长度以及响应的 ETag/Last-Modified（缺失时以首次下载时间+长度兜底）；命中校验当前 `replay_binary_magic` 与版本，不向服务器重新验证不可变 ID。写前同事务按最近查看时间淘汰至 1 GiB / 200 条；禁用、损坏或配额不足时回退网络。
_一句话：回放原始回放的本地 LRU 缓存。_

**static/main/replay-controls.js** — 回放步进/跳转/自动播放（`backTurn/nextTurn/jumpToTurn/jumpToFrame/switchAutoplay`；`jumpToFrame` 按帧下标跳转，供统计图游标点击/拖动使用——前进/后退中间帧均以静默模式应用补丁（`nextTurn(true, silent)`/`backTurn(silent)` → `update(patch, {silent:true})`），仅落点帧走完整 update()，超长回放跳转不再逐帧全量渲染，issue #87）、迷雾对局回放的视角选择器（`initReplayViewTabs` 按 `meta.fog_mode` 与参赛队伍动态生成「全知 + 各视角」tabs——组队局每队一个「队伍 N」、非组队局各玩家用户名，标签经 `replay_view_teams` 映射队伍编号，与观战视角同一套共享规则；`setReplayViewTeam` 切换即时重绘）与投降弹窗显隐。
_一句话：回放步进/跳转/自动播放、视角选择与投降弹窗。_

**static/main/room-controls.js** — 房间大厅 UI：链接复制、设置 tabs 三件套（`getTabVal/setTabVal/initTab`）、地图类型/组队/迷雾/全局队列等开关编解码（`getMapModeCode/setFogModeByCode`/`getMultiLineModeCode/setMultiLineModeByCode` 等）、队伍切换（`change_team`）、房主配置 emit `change_game_conf`（种子失焦上传）、聊天队伍前缀、观战视角选择（`refreshSpectateViewTabs` 按排行榜动态生成「全图 + 各存活视角」tabs——组队局每队一个「队伍 N」、非组队局各玩家用户名，与回放视角同一套共享规则；dead 成员不提供视角，当前选中队伍无存活成员时自动回全图；`onSpectateViewTab` emit `spectate_view` 切换，仅迷雾对局观战者可见，玩家集合不变不重建以保留选中态）。
_一句话：房间设置 tabs、链接复制、队伍与聊天前缀。_
房间大地图按钮与面积说明默认隐藏，`main.js` 仅在 `/api/auth/me` 返回 `isAdmin === true` 后经 `setLargeMapAccess` 显示。`room_update` 只同步尺寸选中状态和房主编辑权限。

**static/main/blink-clock.js** — 全局闪烁时钟：在 `#map` 容器上周期切换 `blink-slow`（1s 衰减期）/`blink-fast`（0.4s 宽限期）/`pulse-soft`（1.2s 教程目标），单元格只挂声明 class，相位统一驱动。
_一句话：#map 容器级闪烁相位时钟，三种周期。_

**views/profile.pug → static/profile.html / profile.js** — 个人主页 `/u/:username`：与首页一致的三栏资料卡/积分等级进度、最高 Rating、分段 Rating 排名、最近 rating 变更、手写 SVG rating 历史折线图（峰值金色高亮）、TA 的动态与回放；不展示积分排名。本人 GitHub 卡片支持 OAuth 绑定/换绑、解绑及未配置/回调异常提示；本人另显示「修改密码」卡片，使用当前密码、新密码和确认新密码提交到 `/api/auth/change-password`，游客和他人主页不显示。公开绑定主页链接只在本页展示，持久化字段 `starred=true` 把个人页用户名前半名染金，其余字符继续继承 rating/封禁/管理员颜色；显式 starred=false 不染金，stale 不影响已保存金色，仓库 Star 链接仅导航。动态部分与首页代码平行（数据源换 `/api/profile/:u/feeds`），游客保留只读展示，登录用户显示已有互动；动态作者/评论与回放名次列的用户名统一走 `username.js` 组件（完整消费 `authorInfo`，含 rating 颜色、Star 前半名与点击跳主页），正文 @提及链接同样经 `ensureUsernameColors` 补色，评论框带 `data-mention` 支持 @提及补全。另以 `?home=1` socket 监听 `home_leaderboard`（rating 结算广播）触发 `usernameColorsInvalidate()` 刷新名字颜色（issue #84）。
_一句话：个人主页逻辑：积分等级/进度、Rating 排名与 SVG Rating 图 + 动态/回放。_
推广大使资料卡只读 `ambassador` 汇总并展示独立徽章，不改用户名 rating 外观；仅当前登录用户查看自己的主页时显示邀请链接与复制按钮，链接为 `/invite/<规范用户名>`。`static/login.html` 把有效 ref 上报服务端固定首个入口，注册提交前等待该请求完成。

**views/ambassadors.pug → static/ambassadors.html + ambassadors.js** — 独立推广大使感谢墙 `/ambassadors`（公开，与 about 的 GitHub 贡献墙分离）：展示全局点击/归因注册/激活/排除聚合和大使徽章汇总，按用户名排序、不设竞技名次；整卡仍跳个人主页，卡内名字由 `usernameLink(..., {element:'span'})` 渲染并批量补色，避免嵌套链接；其余 DOM 经 `textContent` 与属性 API 构建，不渲染或接收受邀玩家对应关系，含真实空状态与失败提示；登录后可直接复制自己的 `/invite/<用户名>` 链接，未登录保留登录并分享按钮。

**views/admin.pug → static/admin.html / admin.js** — 后台管理页 `/admin`（仅管理员；页面入口在首页顶栏，仅 admin 可见）：默认仪表盘，标签包括仪表盘、用户管理、安全风险、聊天审计与仅超管可见的策略 Bot；URL hash 恢复标签，支持方向键，所有动态文本走安全 DOM/text 渲染，无 JS 保留基本可读结构。仪表盘真实汇总用户、注册、封禁、注册拦截、历史用户名自动处置、待复核绕封关联及最近事件。用户列表每页 20 条，显示注册 IP、最近 IP/时间并按用户名或全部有界 IP 历史做子串搜索；保留封禁/解封与超管权限分配。安全风险页支持事件类型/用户名/IP 筛选、绕封关联跳转用户搜索及批量注册拦截，不提供全量扫描。聊天审计与 Bot 原有控件独立保留；Bot 模板枚举、启动、三项许可编辑与停止逻辑不变。
_一句话：后台管理页：真实安全仪表盘、用户/IP 管理、风险复核、聊天审计与策略 Bot 标签。_

**static/login.html** — 登录/注册表单 + 图形验证码 + 离屏蜜罐字段。
_一句话：登录/注册表单 + 验证码 + 蜜罐。_

**views/tutorial-text.pug → static/tutorial-text.html** — 文字版规则教程 + 「地图示例」生成器（走 `/api/map-examples`，用与对局相同的 grid_type 编码渲染）；华夏选项仅在活动期插入下拉框，活动结束时移除，并将已选中的华夏回退为标准地图。HTML 为 Pug 生成物。
_一句话：文字规则教程 + 示例地图生成器。_

**scripts/test-tutorial-huaxia-option.mjs** — 使用 Chromium 和真实 HTTP 服务回归华夏选项的加入、移除、跨活动边界回退、请求与棋盘渲染。

**views/tutorial.pug → static/tutorial.html / tutorial.js** — 互动教程 `/tutorial/interactive`。章节目标、键盘与触屏操作、镜头、队列反馈及迷雾历史由 `static/tutorial.js` 管理。

**src/game-engine/tutorial-sandbox.ts / scripts/build-tutorial-engine.mjs** — 固定场景与本地 `GameEngine` 的桥接。生成 `static/tutorial-engine.js`，逐 Tick 共用正式对局和回放的引擎。`scripts/test-tutorial-sandbox.mjs` 验证帧与队列一致性，`scripts/test-tutorial-ui.mjs` 通过 Chromium 验证章节和响应式布局。
_一句话：互动教程复用正式引擎，提供九章引导与沙盒。_

**views/develop-bot.pug → static/develop-bot.html** — **bot 协议权威文档**：握手鉴权、`set_id`、顶号与 10 秒断线宽限、房间/对局事件、grid_type 编码表、操作集。**协议改动必须同步更新此模板。**
_一句话：bot 协议权威文档，改协议需同步。_

**views/develop.pug → static/develop.html** — 网站贡献指南（与 AGENTS.md/README 呼应，改流程需同步）；HTML 为 Pug 生成物。
_一句话：网站贡献指南 Pug 模板与生成页。_

**views/about.pug → static/about.html / about-contributors.js** — 项目说明 + 来源/许可证致谢；许可证致谢之前依次展示 GitHub 贡献者墙和「Star 支持者」墙，另有简短 Star 说明与仓库链接。`about-contributors.js` 并行匿名读取 `/api/contributors` 与 `/api/stargazers`，以 DOM `textContent`/属性 API 渲染懒加载头像、GitHub 个人页链接（target=_blank + noopener）及贡献次数，并再次校验 login 和 URL；可选 `rokaUsername` 用于贡献者与 Star 卡片，经统一用户名组件生成 `/u/<username>` 链接。两墙共用 `contributors-grid/contributor-card/contributor-link` 样式，桌面与手机均用 `repeat(auto-fit, minmax(..., 1fr))`，单卡或不满一行也拉伸填满；Star 空态为「暂时还没有 Star，欢迎成为第一位支持者」，两墙各自提供加载失败提示，不影响页面其他内容。
_一句话：关于、贡献者/Star 支持者致谢与来源许可证静态页。_

**static/crown.js** — 全局 `crown_html`：主城皇冠内联 SVG（颜色跟随玩家配色）。
_一句话：皇冠 SVG 字符串常量（crown_html）。_

**static/username.js** — 全站统一用户名渲染组件（首页/个人主页/后台/对局页均加载）：`usernameLink(name, info?, extraClass?, opts?)` 构建带 rating 颜色（rt-*）+ 点击跳 `/u/:username` 的链接，`opts.element='span'` 为整卡链接内提供同源纯文本节点；`usernameLinkHtml(name)` 为同源 HTML 字符串版（热路径 innerHTML 重建用，用户名经 htmlescape）；`usernameCacheSeed(map)` 用接口已有外观喂全局缓存（用户名→{colorClass,title,admin,banned,starred}）；`usernameEnsureColors(names)` 批量调 `GET /api/user-colors` 补齐缺失外观（inflight 去重，未上榜/未定级降级 rt-unrated），回填后经 `data-username` 标记自动刷新已渲染链接；`usernameColorsInvalidate()` 在 rating 结算或封禁/解封/管理员权限变更后（服务端广播 `home_leaderboard`，首页/个人页/对局页均监听）清空颜色缓存并为当前页所有已渲染链接重拉颜色，保证等级色跨面板及时更新（issue #84）。所有公开用户名外观出口附 `banned`（由 `userStore.getBanStatus` 判定有效封禁）、`admin` 及布尔 `starred`；有效封禁优先返回 rt-banned（棕色、正常字重、中性 tooltip），未封禁管理员为 rt-admin（黑色加粗）及 Headquarters，首页和个人页不再展示重复管理员标签（issue #97）；`usernameRefreshRendered` 褪旧档列表含 rt-admin/rt-banned，并同步更新颜色、tooltip 与 Star 前半名，父链接 rating/admin 色不变。DOM 用 `.text()`，HTML 版用转义防注入。与局内配色 `.cN` 职责分开：色块/底色=.cN，名字颜色=本组件。
_一句话：统一用户名链接组件 + rating 颜色全局缓存。_

**static/mention-autocomplete.js** — @提及输入补全（首页与个人主页共用，无构建全局脚本）。
自动为带 `data-mention` 的 `input`/`textarea`（首页 `#feed-input` 与动态/评论输入框）挂补全：识别光标前的 `@+局部用户名` 上下文（排除邮箱/`@@`），防抖调 `GET /api/users/search` 拉候选并在输入框下方弹共享下拉（挂 body）；上下键选择、回车/Tab 插入 `@用户名 `、Esc 关闭，插入后派发原生 `input` 事件让页面计数器响应。插入时置 `__mentionSuppressEnter`（`window.mentionAutocompleteShouldIgnoreEnter` 暴露），供评论框 keypress 的 Enter 提交跳过。候选名用 rating 颜色类渲染。
_一句话：@提及候选下拉与键盘插入。_

**static/notify.js** — 浏览器通知共享模块（首页与对局页共用，无构建全局函数）。
`notifyEvent(tag, title, body)`：仅在标签页后台（不可见或无焦点）且权限已授予时弹 Notification；去重两道保险——localStorage 时间戳互斥（5 秒窗口内同 tag 只有一个标签页弹）+ Notification `tag` 参数浏览器自动替换。`maybePromptNotificationPermission()`：`permission === 'default'` 时弹解释窗（复用 `.alert` 样式，说明进房/开局/上线/建房四类触发时机），由「开启通知」按钮手势调 `requestPermission()`；`denied` 永不打扰，解释窗每个浏览器最多弹一次（localStorage 持久化）。
_一句话：Notification 权限引导 + 后台去重弹通知。_

**static/sw-register.js + sw.js + sw-fallback.json + updating.html** — 部署更新兜底 Service Worker。
`sw-register.js` 由 index.html 与 game.html 加载，`load` 后注册 `/sw.js`。`src/server/static-assets.ts` 的同源包装脚本按提交加载 Worker 实现，配置 URL 由 `sw.js` 中的固定提交常量指定。`sw.js` 安装时只预缓存 `/updating.html`。同源 GET 导航遇到网络错误或 HTTP 5xx 时读取配置，验证后最多返回一次 HTTP 301，其他请求直通网络。配置也由静态文件服务公开提供。未能重定向时显示缓存更新页，每 3 秒轮询 `/` 并在服务恢复后刷新。
`scripts/test-sw-fallback.mjs` 用模拟网络验证 Worker，`scripts/test-static-cdn.mjs` 和 `scripts/test-per-file-cdn.mjs` 验证静态服务与 Worker 包装脚本。

### 样式表（static/styles/，main.css 只做 @import 聚合）

- **base.css** — 全局 CSS 变量、字体（CDN 镜像 + 本地子集兜底）、通用组件基座；全局字体排除 KaTeX；含 @提及补全下拉 `.mention-menu` 与正文 `.mention` 链接样式。_全局设计令牌与组件基座（含提及下拉）。_
- **map.css** — 地图格子全部视觉：尺寸档 `.s1–.s6`、颜色 `.c0–.c17`（`code%50==playerId`，每个配色类同时声明背景色与按 WCAG 亮度选取的文字色）、地形背景图、选中/可攻击态、孤军闪烁、建造角标、移动箭头、迷雾格 `.fog`（深色 inset 遮罩）、兵力数字缩字档 `.army-num-d5~d8`（em 相对各尺寸档字号，只缩不放大，issue #116）。_地图格子视觉规则全集。_
- **game-ui.css** — 对局 HUD：排行榜（`tr.dead`/`tr.afk`、组队局回放层级行 `tr.lb-team`/`tr.lb-member`、兵力/领土列宽锁定 `td.lb-army`/`td.lb-land` 经 CSS 变量 min-width，issue #93）、回合计数、`#disconnect-banner` 断线横幅、`#deploy-banner` 部署更新警告横幅、回放控制条、回放参赛者标题区（`#replay-title`）与局势统计图面板（`#replay-stats`，左上/左下圆角）。_对局 HUD 与回放控制条样式。_

- **chat-and-alert.css** — 左下聊天框（含收起态、媒体查询）与 `.alert` 居中弹窗、通知权限引导弹窗（`.notify-permission-*`）。_聊天框与弹窗样式。_
- **home.css** — 首页（`body.home` 作用域隔离）三栏卡片布局 + 动态/公告/排行榜/回放上传弹窗全套。_首页三栏布局与 feed 全套样式。_
- **profile.css** — 个人主页，与 home.css 平行的卡片语言 + rating 变更/历史图。**改 feed/评论样式需与 home.css 双改。\***个人主页样式（与首页平行）。\*
- **admin.css** — 后台管理页：可键盘操作标签、仪表盘指标卡、用户/IP 表格、安全事件与关联卡、搜索/分页、角色徽标、封禁对话框、聊天审计及 Bot 表单；800px 以下管理表格转逐条卡片，页面不横向溢出。_后台管理页样式。_
- **lobby.css** — 房间页：邀请链接卡、队伍分组色块、房主滑条设置。_大厅链接/队伍/滑条设置样式。_
- **rating.css** — `.rt-*` 八档 rating 用户名颜色（后端 `rating-color.ts` 注入类名）+ `.rt-admin` 管理员黑色加粗与 `.rt-banned` 有效封禁棕色正常字重（issue #97）；`game-ui.css` 局内排行榜仍压为白字保证底色可读。_Rating 与身份姓名样式。_
- **tables-and-inputs.css** — 通用表格、`.mobile` 移动端紧凑模式、跨浏览器 range 滑条。_通用表格/移动端/滑条样式。_
- **tutorial.css** — 教程双栏与移动布局、地图视口、目标、待发标记和孤军状态。_教程页样式。_
- **docs.css** — 文档页共享样式（about/develop/develop-bot/tutorial-text）：`.doc-panel`/`.doc-table`/`.formula`/`.tips`/`.kbd`/`.cta-row` 等；各页仅保留特有内联样式（教程的地形列表与地图示例棋盘）。公式由 `docs.js` + `vendor/katex/`（katex.min.js + auto-render.min.js，css/fonts 原有）在客户端渲染，定界符 `$$…$$` / `\[…\]` / `\(…\)`，作用域 `#app`。_文档页共享样式与公式渲染。_

### 资源

- `static/vendor/katex/` — 本地化 KaTeX 发行版（css + 字体），公告/动态公式渲染；升级整体替换。
- 字体：Quicksand（3 档 otf）与 HYMaQiDuo（35/45/55W，ttf + subset woff2，子集是实际加载项）。
- `city/crown/mountain/obstacle/swamp.png` 地块贴图（map.css 引用）；`gong.mp3` 音效。

---

## 配置 / CI / 脚本 / bot 模板

- **package.json** — 脚本入口（dev=tsx 直跑 src、build=build-pages + 介绍片 + tsc、lint、format、test:build-pages、test:rate-limit-html、test:bot、test:server-bot、test:server-bot-config、test:lobby-guards、test:lobby-dwell、test:client-verify、test:bot-dwell-cap、test:guest-access、test:contributors、test:github-link、test:points、test:referral-ambassador、test:deploy-update、test:fog、test:multiline、test:rebind-sync、test:presence、test:map-generation、test:huaxia-season、test:strategy、test:leaderboard、test:storage、test:crown-transfer、test:admin-badge、test:asset-versioning、test:army-num-font、observe:bot）与依赖清单；`packageManager` 锁定 pnpm（Corepack）。

- **scripts/build-pages.mjs / test-build-pages.mjs** — 自动枚举并用 Pug 构建期渲染 `views/*.pug`，经 Prettier 输出全部 13 个同名 `static/*.html`；测试断言 Pug/HTML 同名集合完全相等、连续两次构建字节一致，检查各页关键 DOM、脚本顺序、favicon/`{{V}}` 资源及 standards/quirks 模式，并断言共享 Header 仅用于指定七页、其余六页无共享 Header 资源且保留专用控件，replays 另断言当前导航、唯一 h1 与原有功能控件，纳入 `pnpm test`。

- **scripts/test-home-room-refresh.mjs** — `pnpm run test:home-room-refresh`（纳入 `pnpm test`，需先生成首页并准备 Playwright Chromium）：运行生成的首页，使用内存 API/Socket 替身与浏览器假时钟，验证房间刷新合并、慢响应、失败恢复、重连、模拟 BFCache、渲染及进房返回。不访问生产环境。

- **scripts/test-home-replay-time.mjs** — `pnpm run test:home-replay-time`（需先生成首页并准备 Playwright Chromium）：拦截首页 API，以浏览器假时钟验证回放时间逐秒更新、恢复可见时立即刷新、列表替换后仍可更新，以及 390px 布局与点击跳转。

- **scripts/test-rate-limit-html.mjs** — `pnpm run test:rate-limit-html`（纳入 `pnpm test`，需先构建）：以真实 dist 服务和 `app.inject` 覆盖认证页 60 次/分钟、认证操作 20 次/分钟与全局 1000 次/分钟；验证浏览器 HTML 导航的中文 429、真实 TTL/`Retry-After` 一致性、HEAD，以及默认 `Accept: */*`、API、静态资源、socket 的原有 JSON 错误结构。

- **scripts/test-referral-ambassador.mjs** — `pnpm run test:referral-ambassador`（纳入 `pnpm test`）：UserStore 覆盖邀请注册、自邀/旧账号/无邀请、重复与并发激活、同局多新玩家、异常撤销、徽章阈值、公开字段和文件重启一致；LobbyService 覆盖真人/60 Tick/60 秒门槛及 Rating/积分不变；真实 dist HTTP 服务（仅验证码为测试桩）覆盖首入口 Cookie、注册/登录清理、匿名聚合、管理员权限与撤销；DOM 桩验证感谢墙安全渲染、登录态邀请链接与复制成功/降级/失败；HTTP 覆盖游客邀请入口的 302、大小写归一与 404 提示。需先 `pnpm run build`。

- **scripts/test-contributors.mjs** — `pnpm run test:contributors`（纳入 `pnpm test`）：真实 Fastify 路由与 DOM 桩聚焦回归——无关联响应仅含四个展示字段、贡献次数排序、Bot/非法用户名/非法主页与头像 URL 过滤、分页、6 小时缓存避免重复请求、临时失败回退旧缓存、无缓存失败 503、请求超时、匿名 GET 与拒绝 POST；数字 ID 匹配才附 Roka 用户名，同 login 不同 ID/非法关联不输出。前端覆盖头像/链接/中文贡献次数/懒加载、兄弟 Roka 链接、失败保留提示与静态 GitHub 链接、恶意字段不进入 DOM 且禁用 innerHTML。需先 `pnpm run build`。

- **scripts/test-github-link.mjs** — `pnpm run test:github-link`（纳入 `pnpm test`）：UserStore、GithubService 与 StargazerService 单测 + 真实 dist 服务进程和独立本地 HTTP GitHub mock；覆盖 OAuth/PKCE/state/CSRF/重放/会话、加密 token 与 DTO 隐私、本地 Star true/false/null 与缓存/过期/撤销，断言无 `/user/starred` 请求；本地表覆盖启动 fetch=0、缺失/损坏不重试、无 timer、无用户回写，以及 webhook 表原子持久化/重启。真实服务覆盖游客 `/api/stargazers` 的绑定/未绑定 Roka 用户名 DTO、匿名排行榜/在线/搜索的 Star 与非 Star 布尔外观、签名 star webhook created/deleted、大小写不敏感绑定同步及未绑定事件；Playwright 检查金色前半名各状态、游客首页排行榜与在线列表首次完整 DTO 渲染（不访问个人详情或二次补色，非 Star 无金色节点）、游客冷启动 feed、真实 `home_feeds` 触发已有动态/评论节点 Star 授予与撤销、profile feed 完整消费 `authorInfo`，以及 Star 卡片安全链接、Roka 关联/未绑定卡片、空态和两墙在 1280/390px 下单卡填满整行。仅 mock，不代表真实线上 OAuth 实测。需先 `pnpm run build`。

- **.env.example** — 既有 JWT/webhook 密钥占位、`GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET/GITHUB_REDIRECT_URI` OAuth 示例及 历史 `GITHUB_STARGAZERS_TOKEN` 配置（当前不使用）；OAuth 三项缺失时禁用绑定，Star 表仅本地加载。base URL 覆盖仅供 OAuth 本地 mock。

- **tsconfig.json** — src→dist，CommonJS+ES2022+sourceMap；**刻意关闭严格模式**，改严格度会影响整个 src/ 编译面。
- **eslint.config.cjs** — flat config，只查 `src/**/*.ts`，推荐规则集 + 关闭 `no-explicit-any`；不查 static/。
- **.prettierrc / .prettierignore** — 单引号/分号/尾逗号/110 列；排除 dist、node_modules、static/vendor。
- **.gitignore** — 忽略依赖/产物/运行时数据（data/users.bin、feeds.bin、announcement.json、server-bots.json、replays/、observe-*/）/`.env.*`。
- **.github/dependabot.yml** — npm 依赖每周更新。
- **.github/workflows/bump-version-and-merge.yml** — 唯一 CI：owner 在 PR 评论 `OK. <major|minor|patch> [merge|squash|rebase]` 触发升版本、冲突检测、自动合并（`dev/` 分支合并后删除）。
- **scripts/test-glicko2.mjs** / **scripts/rating-test-fixture.mjs** — `pnpm run test:rating` 覆盖参考算例、资格、逐队结算、混合重算、启动版本门禁、幂等及原子写失败。
- **scripts/recalculate-ratings.mjs** / **scripts/verify-historical-rating-replay.mjs** — 离线评级纠正入口。主索引与窗口文件一一核对后扫描，RKL1 通过现行引擎校验终局，旧操作档由指定的本地历史引擎验证。输出二进制快照、JSON、账号 CSV 与报告。
- **scripts/test-bot.mjs** — `pnpm run test:bot`：临时数据目录起服务 + 两个 bot 自动对局，双方收到 `init_map` 且累计 ≥10 回合即通过。
- **scripts/test-server-bot.mjs** — `pnpm run test:server-bot`：托管策略 bot 冒烟测试——dist 造用户（首个 = 超管）、调 `/api/admin/bots/start` 进程内启动 simple-strategy-bot、random-patch-bot 作对手，另启动 anti-human-bot 校验模板自动枚举（simple-strategy-bot/anti-human-bot 入选、random-patch-bot 排除）、自动准备进入对局、同房间第二个 bot 409、不可托管模板 400、allowTeam=true 房间组队默认关闭且房主可开启、开启后 bot 自主避让到固定的 2 队、人类换到 bot 队伍不被服务端修正且 bot 再次主动避让；保留 403 权限闸、房长保留（host 落在第三方 bot）、allowTeam=false 托管 bot 房间禁止组队（bot 进房强制关闭已开组队 + 房主开启请求被拒绝）、`init_map` + ≥5 条实际 attack、杀服重启后按状态文件（含 template/allowTeam）自动恢复原配置、停止 API 清空列表与状态文件。
- **scripts/test-server-bot-config.mjs** — `pnpm run test:server-bot-config` 在真实 dist 服务中检查超管权限、Bot 启动与编辑校验、Chromium 管理表单及表格、房间设置复位、写盘失败的原子性和重启恢复。
- **scripts/test-ai-difficulty.mjs / scripts/test-ai-difficulty-room.mjs / scripts/test-ai-difficulty-replay.mjs** — `pnpm run test:ai-difficulty` 验证公开 Rating 门槛和房主例外、房间开关、托管席位逐 Tick 皇冠增长、重连观战及 RKL1 重建。房间测试验证个人开局试算、两种不计分原因、回放显示及房间和审计隔离，也可用 `pnpm run test:ai-difficulty-room` 单独执行。
- **scripts/test-lobby-guards.mjs** — `pnpm run test:lobby-guards`：开局/换绑守卫回归——无效准备或同值命令不发房间、首页或聊天通知，有效变更仍通知；组队模式全员同队拒绝开局（换队后可开）、对局中同名人类连接不得接管 bot 席位（以观战进房且 bot 持续收 update）、bot 与人类各自断线重连仍可恢复席位、大地图面积约为标准 4 倍、只剩 bot 时房间设置重置为默认值（观战人类仍算占用不触发；对局进行中不触发、对局结束后才重置）。
- **scripts/test-huaxia-season.mjs** — `pnpm run test:huaxia-season`：用固定 UTC 时间验证 `Asia/Shanghai` 下 9/30 关闭、10/1 开启、10/7 开启、10/8 关闭及次年 10/1 开启。
- **scripts/test-lobby-dwell.mjs** — `pnpm run test:lobby-dwell`：房间停留上限（12 小时）单元测试——tsx 直跑 src 的 LobbyService（假 io 捕获 `room_kick`），覆盖停留超限被踢、未超限保留、对局进行中豁免、heartbeatExempt bot 豁免、原心跳超时踢出不变、离开清理记录且重进重置计时。
- **scripts/test-chat-fold.mjs** — `pnpm run test:chat-fold`：房间进出消息折叠（issue #113/#124）——node vm 加载 `static/main/core-globals.js` 的 `chatFoldAppend/chatFoldText` 纯函数（同类连续合并、同名去重、交错降级「进出了房间。」、超 3 人截断「等 N 人」、断链重起）+ tsx 直跑 src 的 LobbyService 断言 `sendLobbySystemMessage` 的 chat_message 负载仅进出类消息携带可选 `fold: {name, verb}`。
- **scripts/test-spectator-broadcast.mjs** — `pnpm run test:spectator-broadcast`：观战进出广播文案（issue #122）——临时数据目录起 dist 服务 + socket.io-client：准备阶段进出仍广播「自定义房间」；对局进行中进房广播「加入了观战席。」、观战离房广播「离开了观战席。」（text 与 fold 谓语同步断言）；换队到观战席的既有文案不受影响。需先 `pnpm run build`。
- **scripts/test-army-num-font.mjs** — `pnpm run test:army-num-font`（纳入 `pnpm test`）：兵力数字缩字档（issue #116）——node vm 加载 core-globals.js 的 `armyCountShrinkClass` 断言位数 → 档位映射（≤4 位不缩放），解析 map.css 断言各档 em 系数 < 1 且单调不增，再用 @napi-rs/canvas 注册本地 Quicksand-Regular.otf 实测最宽数字「0」在 s1~s6 各档 5~8 位均完整放入格内（无需构建）。
- **scripts/test-swamp-background.mjs** — `pnpm run test:swamp-background`（纳入 `pnpm test`，无需构建）：真实 Chromium 在桌面和手机视口加载 `static/styles/map.css` 和棋盘贴图，比较中性沼泽、空地、玩家沼泽的计算样式，并检查迷雾和孤军样式不受影响。
- **scripts/test-client-verify.mjs** — `pnpm run test:client-verify`：临时数据目录起 dist 服务 + socket.io-client，覆盖 JWT 未验证连接自动标记 AI；已验证真人先发 `client_verify` 紧接进房（不等待 ack/心跳/延时），首次 `room_update` 即无 AI 标记并取得房主优先；`room_heartbeat` 补充路径回归。引擎创建边界验证 JWT 全 AI 4x、真人参战保持配置速度、真人观战不影响 4x、首次发帧与验证集合变更/换绑/成员移除后的排行榜快照稳定。准备门槛覆盖真人与 AI 分组向上取半、未准备组阻止开局和观战忽略；真实 socket 验证混合房真人准备后开局、离开等待房超过宽限期 rating/对局数不变。需先 `pnpm run build`（缺失时自动构建）。
- **scripts/test-bot-dwell-cap.mjs** — `pnpm run test:bot-dwell-cap`：非官方 AI 每日官方 Bot 房停留上限（4 小时）单元测试——AI 身份与房间标记共用 humanVerified，不看 JWT/token；tsx 直跑 src 的 LobbyService，覆盖进官方 Bot 房计时与离开累计、超限被拒、准备阶段自动踢出、对局中不打断及终局立即检查、普通房/真人/托管 bot 不受限、日历日重置、tryRejoin 换绑保留计时、补验真人停止计时、历史与当前计时段合并判定。
- **scripts/test-presence.mjs** — `pnpm run test:presence`：统一在线状态测试。单元部分用假时钟驱动 dist 的 presence-service（活动刷新、过期判离线、去重计数、离线↔在线转换、节流/兜底落盘、「在线」列表全员按活动倒序、seed 恢复）；集成部分临时数据目录起 dist 服务（注入 `ROKA_BOT_TOKENS`），验证任意 API 请求刷新「最后在线」、`/api/online` 自身不计活动、多连接按用户去重、房外 socket 的 `room_heartbeat` 不刷新在线而房间成员的心跳刷新在线、bot 连接不计入在线、重启后从落盘恢复。不跑对局，硬上限 60 秒。

- **scripts/test-deploy-update.mjs** — `pnpm run test:deploy-update` 覆盖排队、宽限清算及恢复开局。隔离 Git 与构建命令后，用本地服务验证构建成功直接重启，失败解除排队且原进程继续响应。

- **scripts/test-fog.mjs** 与 **scripts/test-fog-exploration.mjs** — `pnpm run test:fog` 覆盖三态真实 Socket 房间、Bot 权限、全量与差分观战、地图生成器、攻击夺地与自然归零的颜色记忆。`scripts/fixtures/fog-territory-1f43740.rpl.base64` 保存基线 `1f43740` 录制的 RKL1 原档，验证现行引擎重建以及 Chromium 1440/390 下的可逆步进、跳转和回放隐藏待发箭头。
- **scripts/benchmark-fog-exploration.mjs**：`node --expose-gc scripts/benchmark-fog-exploration.mjs` 测 8 队大型地图 2000 Tick 的运行、回放体积和 Chromium 跳转。

- **scripts/test-multiline.mjs** — `pnpm run test:multiline`：单线串行（`multi_line: false`）引擎级套件（直驱 dist/game-engine.js）——同 Tick 两个不同出发点各发一条指令时每 Tick 只执行一条、第二条原地等待下 Tick；单链逐 Tick 推进节奏；失效队首被丢弃且 seq 进 `lst_moves`（丢弃 + 执行同帧汇报）；执行首条有效指令后本 Tick 不再处理后续（后续失效指令也不当场丢弃）；建造 b/c 同样每 Tick 一条；E 撤回摘除大队列队尾、Q 清空整个大队列（issue #120）；单线 `init_map` 保持旧协议（无 `multi_line` 标记，`next_seq/queue_ops` 保留）。需先 `pnpm run build`。
- **scripts/test-multiline-v2.mjs** — `pnpm run test:multiline-v2`：v3 全局队列（`multi_line: true`）并行套件（直驱 dist/game-engine.js）——单链逐 Tick 节奏与单线一致、两条独立链同 Tick 真并行且 seq 同帧汇报、同格 b+c 按序执行、失效移动被丢弃且 seq 进 `lst_moves`、`init_map` 下发 `next_seq/queue_ops`、Q 清空整个大队列且 E 撤回全局最后一条（统一语义，issue #120）；成环死锁回归（issue #121：二环/三环逐 Tick 拆解排空、失效成环节点丢弃后恢复）。需先 `pnpm run build`。
- **scripts/test-rebind-init-sync.mjs** — `pnpm run test:rebind-sync`（纳入 `pnpm test`）：断线重连换绑 seq 同步回归（直驱 dist/game-engine.js）——验证换绑前后的 `next_seq` 连续、`queue_ops` 清空，观战席带空队列同步字段；开局、换绑和观战的 `init_map` 均仅在多线对局发送 `multi_line: true`。需先 `pnpm run build`。
- **scripts/test-strategy-logic.mjs** — `pnpm run test:strategy`：策略逻辑单元测试——合成 1×m 走廊棋盘直接驱动 `bot/` 纯函数模块（buildContext + planOffense），回归四类行为：优势即打（触发即攻）、集结期入口不出兵切断（防入口易位致纵队折返）、僵死对峙超时解散 + 重集结闸门 + 改善后开打、爆发期路径敌格自然增兵不误判增援弃打。
- **scripts/test-leaderboard-activity.mjs** — `pnpm run test:leaderboard`：隔离 v8+Brotli fixture 验证启动与离线迁移、只改 lastGameAt、原始备份、幂等、原子替换失败与损坏输入不破坏原文件；覆盖旧账号登录/重启不续榜、7 天边界、无证据与非法时间、有效/过期/永久封禁、同分稳定排序、top10 与完整个人排名逐项一致、第 11 名、零分差结算回榜，以及执行真实 profile.js 排名渲染表达式验证 null/0 显示 ASCII `-`。需先 `pnpm run build`。
- **scripts/test-replay-cache.mjs** — `pnpm run test:replay-cache`：Node vm 加载浏览器纯逻辑，断言 ID 键、版本/魔数/长度失效及条数/容量 LRU 淘汰，不依赖浏览器或服务端。
- **scripts/test-game-leaderboard.mjs** — `pnpm run test:game-leaderboard`（纳入 `pnpm test`）：Playwright 在对局页执行帧渲染，验证非组队/组队列布局、迷雾观战、用户名链接、AI 标记与回放团队汇总。
- **scripts/test-replay-controls.mjs** — `pnpm run test:replay-controls`（纳入 `pnpm test`）：模拟 jQuery 点击验证连续播放、暂停和步进，检查计时器清理、速度栏显隐、静默跳转与首帧边界；分块流覆盖已知/未知/不一致总大小在 EOF 后均归一为确定的 100% 进度。
- **scripts/test-replay-mobile.mjs** — `pnpm run test:replay-mobile`（纳入 `pnpm test`，需先构建）：真实 Chromium 载入页面与二进制测试回放，检查托管 Bot 难度显示、移动端布局、触摸点按、图表鼠标/触摸拖动与取消、地图手势、桌面定位及部署横幅避让。
- **scripts/test-storage.mjs** — `pnpm run test:storage`：存储层回归（issue #67）——临时数据目录驱动 dist 四个 Store：突发连续写入状态完整（合并写不丢状态）、`.bak` 备份生成与主文件损坏自动回退、旧格式（v8+brotli q6 历史写法）文件原样可读、回放索引内存缓存/重启恢复/index.bin 损坏回退/deleteReplay 清理、公告损坏回退；需先 `pnpm run build`。
- **scripts/test-mentions.mjs** — `pnpm run test:mentions`：@提及回归（issue #74）——`parseMentionTokens` 边界（去重/邮箱/短于 3 位/长于 20 位/`@@`/词内）与 `renderMentionsInHtml` 行为（命中渲染链接、未命中降级文本、code/pre/a 内不替换、邮箱样文本不替换）＋ `renderRichTextWithMentions` 消毒集成；再用临时数据目录驱动 dist `FeedStore` 验证动态/评论 mentions 落库、重启保留，并手写不含 mentions 的旧格式 `feeds.bin` 验证向后兼容；需先 `pnpm run build`。

- **scripts/test-crown-transfer.mjs** — `pnpm run test:crown-transfer`：自动主城转属单元冒烟——直接驱动 dist `GameEngine`（运行时访问 private 字段布置棋盘），覆盖同队多主城自动转属、最后一座仅累兵、来源保留、cnt=0、三种推兵模式、普通地/指挥所/敌方主城回归；需先 `pnpm run build`。
- **scripts/test-admin-badge.mjs** — `pnpm run test:admin-badge`：管理员与封禁用户名外观（issue #95/#97）回归——第一部分用 node vm + 最小 jQuery/fetch 桩驱动 `static/username.js`（管理员 rt-admin + Headquarters tooltip、无徽标、普通用户不变、撤权恢复 rating）；第二部分临时数据目录起 dist 服务，断言 /api/user-colors、/api/users/search、/api/profile、/api/leaderboard、/api/online、/api/feeds 帖子与评论、/api/admin/users 的管理员与普通用户外观；需先 `pnpm run build`。
- **scripts/test-asset-versioning.mjs** — `pnpm run test:asset-versioning`（纳入 `pnpm test`）：静态资源版本号注入回归——临时数据目录起 dist 服务，断言首页与对局页（/games/:id，造用户登录）响应中全部本地 .js/.css 引用携带 `?v=<package.json version>`、/main.css 响应的 @import 行携带同一版本号、带 ?v= 的静态资源请求返回 200 且内容正确（模板文件占位符已替换、@fastify/static 直发文件忽略未知 query）、模板路由 ETag/If-None-Match 304 缓存语义保持；需先 `pnpm run build`。
- **scripts/analyze-replay-compression.mjs** — RKL1 原档分析：严格校验、按字段统计字节；`--limit=N` 限定扫描数量，`ROKA_DATA_DIR` 可指定数据目录。
- **scripts/observe-bot-match.mjs** — `pnpm run observe:bot`：对局观测/病理分析——临时数据目录起 dist 服务 + 进程内观战 recorder 逐 turn 录完整盘面（`frames.jsonl`），按 `OBS_BOTS` 启动 bot 组合（`strategy:`/`random:`/`legacy:` 前缀，`legacy` 从 git main 导出旧版做 A/B 基准），赛后生成 `report.txt`（往返抖动/送兵/前线停滞/切断无救援/主城沦陷时闲散兵力）；环境变量 `OBS_SPEED`/`OBS_MAP_TOKEN`/`OBS_MAP_MODE`/`OBS_OUT`/`OBS_MAX_MS`，输出默认 `data/observe-*/`（gitignored）。
- **scripts/replay-bot-decisions.mjs** — bot 决策离线复盘：假 socket 驱动真实 `strategy.js` 逐 turn 重放观测目录的 `frames.jsonl`（队列执行按服务端 `chkMove`/`chkBuild` 语义模拟），完整复现跨 tick 决策状态；支持 `--validate`（与 bot 日志逐 op 比对）、`--from/--to`、`--board`、`--cell` 盘面解释；配 `BOT_TRACE=1/2` 输出进攻评估/焦点/候选榜。
- **scripts/extract-replay-frames.mjs** — 回放转帧：从 `data/replays/<id>.rpl`（RKL1）经 `buildReplayFromActions` 校验、重建并展开逐 turn 全量帧，输出 `data/observe-<id>/frames.jsonl` + `meta.json`，供 replay-bot-decisions.mjs 与分析脚本使用。
- **scripts/analyze-game.mjs** — 对局病理分析：基于 observe 目录帧 + 回放 ops 流，汇总逐 turn 双方 land/army、bot 大兵堆位置与距敌距离、进攻时间线。
- **scripts/show-board.mjs** — 复盘打印：输出 observe 目录指定 turn 的 ASCII 棋盘与每格兵力。
- **bot-template/relay-bot/** — 小图策略模板：`index.js` 支持 `BOT_ONCE=1`；`strategy.js` 提供托管入口；`opening.js` 裁剪棋盘并缓存至 Tick 24 的开局；`planner.js` 组合迷宫、迷雾、单线收尾和多线搜索。`baseline/` 为冻结原版 Relay，也是影子与队列预测的模型；`training/` 运行真实引擎、分片验收、配对比较和调参；`baseline-results.jsonl` 与 `baseline-summary.json` 是 PR 原始记录。`pnpm run test:relay` 运行 `relay.test.cjs` 与 `strategy.test.cjs`。
- **bot-template/relay-improved/** — 从 `relay-bot` 复制出的独立模板，专注随机地图 + 标准大小 + 单线的 1v1 提升：策略模块与托管入口同 relay-bot，`training/evaluate.cjs` 的 `relay` 对手改为当前工作树的 `bot-template/relay-bot/strategy.js`（非 `baseline/` 历史快照），`training/evaluate-matrix.cjs` 默认值即 384 局基线（另有 `training/evaluate-maze.cjs` 的迷宫回归矩阵：relay × 迷宫 × 标准尺寸 × 明牌 × 单线 × 16 种子，`pnpm run eval:relay-improved:maze`）（32 种子换边 × relay/anti/apex × 迷雾开/关，1000 Tick 上限），`matrix.cjs` 以内容哈希记录自身与 relay 对手源码（相同代码哈希相同）。基线数据 `baseline-results.jsonl` / `baseline-summary.json`，说明见 `EVALUATION.md`；未写入基线后再改策略的旧数字以 `EVALUATION.md` 为准。`serial.js` 是单线仲裁层（爆发期涂地优先、加厚、截断、建造纪律，明牌与迷雾两种闸门；`planner.js` 只在候选排序前挂一次 `applySerial`），设计与 384 局实测见 `SERIAL.md`，单元测试 `serial.test.cjs`。`pnpm run test:relay-improved` / `eval:relay-improved` / `eval:relay-improved:compare`。 终局方向见 `ENDGAME.md`：round 1 是 anti 两格的迷雾主城经济与收尾漏斗的兵力门槛（384 局数据 `exp-endgame-results.jsonl` / `exp-endgame-summary.json`），round 2 是迷雾出手层 `fog.js` `strikeScore`（`BOT3_FOG_STRIKE` 默认 1600）修掉「第 200 Tick 之后每 200 Tick 只有 0–4 次出手」的合并死循环（验收集 `round2-timeout-results.jsonl` / `round2-timeout-holdout-results.jsonl`）。逐 Tick 单局导出 `training/trace-endgame.cjs`，多个结果文件的逐格对比 `training/endgame-table.cjs`。明牌两格（交集：`single` 前线规划器 + `closing` 漏斗）见 `CLEAR.md`：`advance.js` 是明牌房间的「推进行军」层，在 `single-front.js` 的判分里把「可执行的、沿主城距离场向前的夺取」抬到内在合并带（`495 - 7*goal`）+90，修掉「整局 90%+ 的 Tick 在自己格子上合并、前线永不推进」的死循环（`BOT3_ADVANCE*`，默认开；本轮 384 局 `round3-clear-results.jsonl` / `round3-clear-holdout-results.jsonl`，单元测试 `advance.test.cjs`）。 镜像格（对手是同源副本）的逐局诊断、`shadow` 预热闸门下的 `mirrorBuild` 机制与全部负结果见 `MIRROR.md`（本轮 384 局数据 `round2-mirror-results.jsonl` / `round2-mirror-summary.json`）。 第三阶段（round 3）见 `CLEAR.md`（明牌推进层 `advance.js`，把「沿主城距离场向前、引擎会结算」的夺取抬到内在合并带之上）与 `ECON.md`（中局主城曲线的负结果表），迷雾的集中出价 `BOT3_FOG_STRIKE_LEAD` 记在 `ENDGAME.md`；合并后 384 局验收集 318/42/24、留出集 308/41/35；非验收模式（多线、大图、迷宫、多队、explored）的静态退化面见 `RISK.md`。
- **bot-template/random-patch-bot/** — socket 协议最小参考实现（独立 pnpm 包，仅依赖 socket.io-client）：进房、自动准备、周期发送 `room_heartbeat`、维护 diff 地图、每回合随机走子；协议细节另见 `static/develop-bot.html`。
- **bot-template/apex-bot/** — 战役策略模板：`bot/` 包含图搜索、连通和规则预演、斩杀、最后一段重落座、皇冠经济及迷宫钩子；`bot/multiline.cjs` 和 `strategy.js` 保留并行指令与按序号确认队列。`test/` 纳入 `pnpm test`；`training/` 提供真实引擎评测与配对 bootstrap，历史对手由 `historical.cjs` 从固定 Git 提交加载。

- **bot-template/simple-strategy-bot/** — 综合策略 bot（独立 pnpm 包）：`strategy.js` 为入口与管线编排（socket/房间循环/队列镜像/逐 tick 决策，recentMoves 窗口丢弃互逆操作防往返抖动，常规输送每 tick 限 1 条 op 防挤占扩张/建设），`bot/` 为纯函数决策模块——`board.js`（棋盘视图/距离场/Dijkstra/推兵预演/孤军聚块/咽喉割点识别与双层危险场定量驻军）、`defense.js`（威胁推演与集结布防，活跃威胁逼近触发回防闩锁）、`offense.js`（目标评估/风险路径/集结打击/切断入侵/前线突破集结/打击体检与冷却）、`rescue.js`（被切断孤军的走廊救援评估与止损）、`economy.js`（皇冠/指挥所建设选址）、`logistics.js`（汇集输送/中立扩张）、`opening.js`（开局发育规划器：逐 tick 模拟选最优启动时机，1–30 tick 接管、爆发期后半交还常规管线）；CLI `index.js` 与服务端托管（`src/server/server-bot-manager.ts` 经 `strategy.js` 加载）共用这一份实现；用法见包内 `USAGE.md`。
- **bot-template/anti-human-bot/** — 独立实现的 AI 策略 bot（独立 pnpm 包，依赖 socket.io-client）：自研协议/状态（`bot/state.cjs`）与纯函数决策管线（`bot/policy.cjs` 调度，`bot/threat.cjs` 共享局面分析层——按到达时间衰减的局部威胁场 + 建造竞赛状态，frontline/logistics/building/architecture/defense/campaign/cutoff/column/ffa/interception/rescue/opening/tactics/planner ，并导出 `ownStrandedMass` 共享连通判定——引擎 applyConnectivity 同款锚点 BFS，脖子纪律/campaign 锚点链/frontline maze 关卡评估共用一个口径等模块；`bot/cutoff.cjs` 专责截断（入侵截断 + 散兵单格/两格/三格组合截断 + 割点脖子纪律），`bot/movement-guard.cjs` 为移动护栏；`bot/campaign.cjs` 含浓缩突击（军力占优且出击兵力达决定性规模时 mode2 全冲压皇冠，带脖子截断风险检查与无状态止损，参数 `assaultMargin`/`megaStackMin`；与画圈推进（窄突出部先侧向扫一格把锋面涂成宽 2–3 连通块再前压，参数 `pushFrontWidth`）+ 锚点链（推进走廊按节奏/截断风险落指挥所保连通，参数 `anchorChainGap`/`anchorBuildEvery`；2026-09-27 第二轮加同 tick 预锚——走廊可被 1 tick 切断且大堆 ≥`preemptAnchorMinArmy` 时本 tick 不移动原地起锚，钱不够等 `preemptAnchorWaitTicks` 上限——与腾出格补锚——大堆推进后立即在原位置补锚，两动作不受节奏限制、policy 中压过截断/脖子纪律但让位背水/斩首；2026-09-28 起跳板推进常态化——rally 距最近己方皇冠 ≥`leapfrogMinDepth` 的深入长线推进把「走一步→腾出格补一座指挥所」作为默认节奏（不再要求切断风险，链距 `leapfrogChainGap`，钱不够原地等 `leapfrogWaitTicks` 凑钱，常态化期间不用 mode2 全冲；锚定距离场不查移动护栏的反向禁行边——这是此前补锚在 policy 管线里被卡死的主根因））；`bot/column.cjs` 敌方跳板纵队拦截（敌连通块深入我控区 ≥`columnMinDepth` 格且头部较上 tick 更近才出手：头自带建筑一律打头拆建筑、长纵队优先掐链（冻住 ≥`columnMinMass`）其次侧击腰部、短促自耗型迎头撞头部，出兵方案复用 cutoff 的 `planChokeAttack`；policy 中背水/告急与多路告急之下、普通推进之上）；`bot/frontline.cjs` 含 maze 拓展纪律（迷宫图拓展只派必要兵力、源点关卡贴敌不为拓展削弱咽喉，参数 `mazeMountainRatio`）与阶段化扩张-要塞方针（`fortressPhaseTurn` 起无要塞撑腰的薄皮中立扩张须够厚才拓、皇冠目标按 `lateTerritoryPerCrown` 提速，配套 `lateSkinMin`/`lateMaxCrowns`/`lateAnchorRadius`）与斩首攻冠兵力三级递升（2026-09-28 方针「三」：半兵推得下只出半兵 → 不够试智能全兵 mode0（就近合力、留守义务照算的智能分兵合力口径，余量 `crownSmartMargin`）→ 还不够才退真全兵 mode2（合力余量 `crownFullMargin`））；；此外仅有三处用户方针要求的跨回合防抖——frontline 斩首锁定（合力推皇冠的多 tick 连续攻击）、logistics 工地/集结点滞回（防目标每 tick 跳变来回倒兵）与 campaign 深入决心（已出击大堆 `campaignResolveTicks` 窗口内锁定同一皇冠方向，另一方向评分甩开 `campaignResolveMargin` 或形势剧变才解锁），均非旧版计划状态；2026-09-29 截断失灵根因修复 + 涂色/建造天平矫正：policy 涂色让位块（本 tick 推进只是中立涂色时非紧急截断/可负担建造/经济筹资依次压过涂色——根因是旧调度里非紧急截断只在 !canAdvance 时执行而被涂色无限期饿死；产能落后时经济紧急加 advanceIsPaint 条件把竞赛追赶做实）+ frontline 薄土涂色降权（中立涂色基础分 26→`paintValue`，到达兵力 <`paintThinArrive` 按差值 ×`paintThinPenalty` 扣分、负分中立候选跳过）；2026-09-29 追加方针「身后下刀」：入侵截断与纵队掐链的脖子候选按「比深入块更靠敌锚点一侧」加权（`cutoffBehindBonus`，敌锚点距离场口径），column 短促自耗型迎头撞带 `headOn` 标记、policy 层在截断模块有后方切断点时让位截断）+ 离线训练脚本（`training/`，不含生成物 results/）；入口 `bot.cjs`（CLI，`BOT_TOKEN` 鉴权、默认自动准备且 `BOT_AUTO_READY=0` 可关闭，`/ready`、`/room` 聊天命令控制），`bot/client.cjs` 的 `attachBot` 支持 `preferredTeam`/`autoReady` 初始选项；`server-bot.js` 为服务端托管适配入口（`attachStrategy` 映射为 `{roomName, preferredTeam, autoReady}`），托管启动自动准备并固定首选 2 队。人格层：`bot/client.cjs` 在组队模式下检测人类同队并自主避让换队（首选 2 队 → 最小编号空队 → 纯 bot 队，全满则按兵不动；人类侧不受任何限制）；`bot/trash-talk.cjs` 优势垃圾话（帝国时代 2 嘲讽风格文案库 ≥30 条分四档、多触发器独立冷却、全局冷却 + 每局上限 + 概率门控、wololo 彩蛋仅在对方领土单 tick 暴跌时触发且每局限 1 次）；`bot/surrender.cjs` 绝境投降（严重劣势 + 绝无胜算 + 对方活跃 + 调戏收尾四条全满足才发 GG 投降，独立可测））+ 推进方向纪律（threat.cjs 的 crownDistance 敌核心距离场 + frontline 方向加权/侧翼涂色降权，参数 pushDirectionWeight/flankPaintPenalty/paintDiscardDist）+ 建造阈值分级（architecture.cjs 的 locationRisk/buildFund/frontStable：大后方 rearBuildFund=100/前线 frontBuildFund=150/中间按敌距+威胁场过渡/绝境回落 100，位置不按出生点）+ 前线迁都（logistics 稳定前线格可作工地并获 frontBaseBonus）+ 集兵树形化（缺口 ≥bulkPullMin 时最远子树先动逐级汇聚、深后方大堆 ≥supplyTreeDepth 跳一次性拉出，一次性集满再造）+ 推进方向纪律（threat.cjs 的 crownDistance 敌核心距离场 + frontline 方向加权/侧翼涂色降权，参数 pushDirectionWeight/flankPaintPenalty/paintDiscardDist）+ 建造阈值分级（architecture.cjs 的 locationRisk/buildFund/frontStable：大后方 rearBuildFund=100/前线 frontBuildFund=150/中间按敌距+威胁场过渡/绝境回落 100，位置不按出生点）+ 前线迁都（logistics 稳定前线格可作工地并获 frontBaseBonus；2026-09-28 回调：后方优先、产能富余 frontBaseMinCrowns 后才启用前线选址，frontBaseBonus 下调至 10 且需自带资金/皇冠群撑腰；开局提速 earlyBuildTurns 内距离档按 earlyDistScale 收缩、前线阈值按 earlyFrontFundScale 下调，保底建造 earlyBuildTurns 内不贴敌 50 兵即开工）+ 集兵树形化（缺口 ≥bulkPullMin 时最远子树先动逐级汇聚、深后方大堆 ≥supplyTreeDepth 跳一次性拉出，一次性集满再造；2026-09-30 issue #70 maze 系统性弱点修复（56 败 42 场 maze，复盘 /root/antihuman-review.md）：defense 迷宫反应窗放宽 mazeDefenseHorizon/mazeRallyWindow + 贴境超大兵堆（≥megaStackMin/2）强制预置防线；cutoff 脖子纪律加 mazeNeckWarnRange 跳预警与主动夺备用连通格；frontline 咽喉留守推广到 enemy/city 推进（mazePushNeckKeep 硬下限，含 allInSafe 与消耗冲击）并放宽迷宫后期扩张 mazeLateAnchorRadius/mazeLateSkinMin；campaign 锚点门槛参数化 anchorMinArmy 且迷宫 1 格脖子即无条件落锚（含大堆脚下）；building 迷宫 clusterValue 改惩罚贴邻；policy 迷宫落后时经济让位更早更密；测试 test/maze-systemic.test.cjs；用法见包内 `USAGE.md`，测试 `node --test test/*.test.cjs`。

- **data/** — 全部运行时状态（gitignored）：`users.bin`/`feeds.bin`（v8+brotli）、`announcement.json`、`security-audit.json`（0600、原子写、2000 条 / 2 MiB，无备份）、`server-bots.json`（托管策略 bot 重启自动恢复状态：{username, room, template, allowTeam, allowFog, allowMultiLine, allowSimple, simpleDeltaRating} 列表）、`replays/*.rpl`（另有 `index.bin`）；二进制与公告 Store 写入时自动生成同名 `.bak` 上一代备份（损坏回退用，issue #67）。

---

## 常见任务速查

| 要做什么                         | 动哪里                                                                                                                                                                                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 调平衡数值（AFK/掉线/孤军/增兵） | `src/game-engine/constants.ts`、`tick-growth.ts`                                                                                                                                                                                                         |
| 改对局规则（战斗/连通/投降）     | `src/game-engine.ts`（对局、回放、教程共用）                                                                                                                                                                                                             |
| 改 socket 协议/格子编码          | `src/types.ts`、`src/game-engine/map-encoding.ts`、`src/server.ts`、`src/server/lobby-service.ts`；同步 `static/develop-bot.html`、`bot-template/`、`static/main/*`                                                                                      |
| 改回放格式 | `src/rpl.ts`、`src/rpl-check.ts`、worker、浏览器缓存及协议回归 |
| 加/改 REST API                   | `src/server.ts`（路由集中在此；注意限流与认证钩子）                                                                                                                                                                                                      |
| 改房间/断线/重连逻辑             | `src/server/lobby-service.ts` + `src/game-engine.ts`（宽限三件套）                                                                                                                                                                                       |
| 改公告/动态渲染                  | `src/text-render.ts`（同一管线；加 KaTeX 标签需同步白名单）                                                                                                                                                                                              |
| 改 @提及（解析/补全/渲染）       | `src/mentions.ts`（解析+HTML 渲染）、`src/feed-store.ts`（落库）、`src/server.ts`（装饰 + `/api/users/search`）、`static/mention-autocomplete.js` + `static/styles/base.css` + `static/index.html`/`profile.js`（补全接入）                              |
| 改 Rating/段位                   | `src/auth-store.ts`（分数）、`src/rating-color.ts` + `static/styles/rating.css`（颜色）                                                                                                                                                                  |
| 改地图生成                       | `src/map/`（公共件在 map-core.ts；尺寸比例在 map-size.ts）                                                                                                                                                                                               |
| 改对局页渲染                     | `static/main/render-update.js`（帧合并）、`static/styles/map.css`（视觉）                                                                                                                                                                                |
| 改首页 feed/公告样式             | `static/styles/home.css` + `static/styles/profile.css`（双改）                                                                                                                                                                                           |
| 部署/自动更新                    | `src/server/webhook-updater.ts`（排队状态机/宽限清算/dry-run）+ `src/server/lobby-service.ts`（updateQueued/清算入口）+ `src/game-engine.ts`（forceFinish）+ `static/sw.js`/`sw-fallback.json`/`updating.html`（导航兜底）+ `.github/workflows/bump-version-and-merge.yml` |

- **scripts/test-ready-counts.mjs** — `pnpm run test:ready-counts`（纳入 `pnpm test`）：真实 LobbyService 分组门槛、偶数组、观战排除、room_update/房间列表计数、执行等待房渲染分支检查双计数与精确按钮文字、三档房主稳定排序。

## 对外 API 唯一契约（2.0）

房间查询使用 `GET /api/rooms`；首页为 `/`。实时移动必须提供数值 `mode`，队列操作不接受 `line`。`lst_moves` 仍确认所有出队 `seq`，同一实时帧可向操作所属玩家下发 `dropped_moves`，包含其中被丢弃的 `seq`。重连通过 `init_map.next_seq/queue_ops` 同步。返回房间事件为 `return_room`。房间快照和列表的准备门槛仅使用 `ready_counts`。地图区域请求仅接受现行 `MapRegion`，旧地区转换保留在内部回放读取。部署入口只接受 JSON 与 GitHub HMAC 签名。未知路径返回 404。`scripts/test-api-contract.mjs` 覆盖淘汰接口与当前契约的端到端回归。

- `src/game-engine.ts`：`isolatedReinforced` 记录本次孤军周期是否接兵；实战与回放均仅在重连时兵力大于 1 且未接兵时翻倍。
- `scripts/test-multiline-replay.mjs` 验证原始操作回放与实时对局使用相同地图尺寸和增兵规则；多线无爆发，依赖旧规则的无效操作会被拒绝。
- `scripts/test-isolated-reinforcement.mjs`：真实引擎接兵/重连/生命周期回归，纳入 `pnpm test`；`scripts/audit-isolated-replay.cjs`：按当前规则审计原始 ops。

- 逐文件 CDN 回归：`scripts/test-per-file-cdn.mjs` 使用真实临时 Git 历史检查独立版本与安全回源；`scripts/test-css-per-file-cdn.mjs` 用浏览器检查嵌套 CSS、字体、图片与运行时 import/fetch 的逐文件候选。

- 维护回归：`scripts/test-per-file-cdn.mjs` 覆盖带空白、属性、斜杠及大小写的 script 结束标签，保证 URL 改写跳过脚本正文；`scripts/test-admin-badge.mjs` 按有效封禁不上榜规则校验管理员与普通用户。

### Glicko-2 评级与活跃排名

- `src/glicko2.ts` 实现 Glickman 的波动率求根、逐日 RD 膨胀、暂定资格和逐队比较。`src/auth-store.ts` 排除有效封禁账号，以共用的计算入口执行 1v1 试算和正式结算。正式结算串行原子写入 Rating、RD、σ、比赛时间和曲线点，以每局独立 ID 持久去重。大厅等结算完成才通知首页和部署更新器，结算失败写服务日志。
- `src/rating-eligibility.ts` 为结算、终局帧、回放索引及迁移统一判定 `simple_mode`、`very_easy_mode` 与 `unequal_team_sizes`。`src/replay-store.ts` 将 `unrated_reason` 存入索引，`/replays/:id` 将原因提供给回放页，终局弹窗读取终局 `update` 的原因。`src/server/lobby-service.ts` 通过个人 socket 下发开局试算或原因。该通道只发当前房间参赛者，并且绕过跨房转发与审计。托管 Bot 聊天同样只在房内显示。
- `src/rating-recalculation.ts` 以规范化用户名保留旧 Elo 显示分前缀，用旧初始值 1200 从末点恢复窗口起始内部 R，无前缀账号从内部 1200 起步。重算按验证过的回放推进 Glicko-2，以 1200 为初始值写入新的显示分历史，并重建 ID 去重集合和计分活跃时间。`GameEngine.verifyReplayResult` 与在线播放器共用逐 Tick 重放及终局校验。旧 Elo 或版本 1 库经离线纠正生成版本 2 快照，`UserStore` 启动时再升级至版本 3。
- `/api/profile/:username`、`/api/leaderboard` 和 `/api/auth/me` 返回显示分、RD、σ 与 `provisional`。个人页 API 另返回 `maxRating`，取当前显示分和全部历史显示分的最大值；无历史时取当前显示分。`views/profile.pug` / `static/profile.js` 显示 RD、暂定状态及悬停波动率。显示分用于段位颜色及简单和极易的开启门槛。三档难度均须由房主操作，其他成员的提交收到当前 `room_update`。

- `src/auth-store.ts` 的 `getRatingCandidates(now)` 供 Rating 榜单和个人主页共用。一次读取有效关联组，每组按显示分降序、注册时间升序、用户名升序选代表，再按同一顺序排列符合计分局数、封禁和七天活跃条件的候选。代表不合资格时无人替补。首页从过滤结果截取 Top 10，个人排名使用完整结果并保留原名次分段。无排名时 API 返回 `ratingRawRank: null`、`ratingDisplayRank: '-'`。`scripts/test-account-alt-leaderboard.mjs` 覆盖代表切换、资格、Profile、Top 10 和计分结算。
- `src/rating-activity.js` 校验榜单活跃时间，也供离线活跃时间脚本从有效历史点恢复活动时间。新账号初始时间为 0，计分结算（含 R 不变的平局）刷新比赛时间。
- `scripts/migrate-last-game-at.mjs`：无需构建、直接 Node 运行的一次性离线工具。`node scripts/migrate-last-game-at.mjs --data-dir <path>` 默认 dry-run；显式加 `--apply` 才写入，生产必须先停服务。直接读取 v8+Brotli users.bin，仅修改缺失/非法 lastGameAt，保留其他所有字段；有修改时先创建 `users.bin.last-game-at-original-<时间>-<UUID>.bak` 原始字节备份，再用同目录临时文件原子 rename。报告总量/已有效/history 补齐/无证据置 0/修改数/修复后全部有效/Milkcat 安全摘要；二次执行零修改不写盘、不新建备份。

Anti-Human 迷宫决策：`bot/cutoff.cjs` 共享走廊威胁预算，`bot/frontline.cjs` 将其用于运输留守，`bot/campaign.cjs` 按局部预算推进；`test/maze-oscillation.test.cjs` 覆盖误报召回、运输关卡与局部攻城。路径均相对 `bot-template/anti-human-bot/`。

- `scripts/test-asset-versioning-exit.mjs`：真实运行静态资源测试及临时故障副本，验证成功 exit 0、异常与断言失败 exit 1；纳入 `pnpm test`。SW VM 覆盖脚本版本、运行时配置优先及 window load 延迟注册。

- Apex v3 多线（`bot-template/apex-bot/`）：`bot/controller.cjs` 的 `chooseBatch` 保留单线决策入口；`bot/multiline.cjs` 组合独立动作头、预演组合后的驻军安全，保留主攻/回防/经济送兵链并限制副线预算和低力度扩张，直接推冠与 51 建/101 升不设保守前置；`strategy.js` 按全局 seq 维护完整队列与重连 init 同步，换绑缺省模式标记时保留未结束对局的多线模式。`training/long-eval.cjs --multi-line true` 在真实引擎启用并行；`training/engine.cjs` 按真实成功操作统计所有副线动作。回归见 `test/multiline.test.cjs`（含单线真实终局哈希 parity），原 13×17 回放门槛不变。

### 后台安全审查与 IP 风险

- `src/server/client-ip.ts`：共享真实客户端 IP 解析，只有远端为私网/回环地址时才接受 `X-Real-IP`，公网直连忽略自报头；IPv4 映射与 IPv6 统一规范化，回放限流继续使用同一 key。
- `src/server/username-policy.ts`：仅用于审查，不修改原名；归一化大小写、分隔符与 leetspeak，匹配英文、拼音、站点自定义性取向相关词、带边界的短缩写与完整数字代码；正常词的例外仅屏蔽对应命中，不抵消其他违规词。
- `src/server/registration-security.ts`：注册成功后命中只写一次 `username_manual_review`，不拒绝注册、不封禁、不清会话，无登录复核或扫描定时器。同一真实 IP 滚动 24 小时允许 30 次成功注册，阈值/窗口/期限集中于 `security-audit.ts`。有效永久封禁账号同 IP 新注册只记录 `possible_ban_evasion` 与关联账号，不自动封禁。
- `src/server/security-audit.ts`：`data/security-audit.json` 0600 原子写，2000 条 / 2 MiB 上限；保存扫描结果、注册拦截和风险关联供重启后查询。管理接口 `GET /api/admin/security/dashboard`、`GET /api/admin/security/events` 均走 `requireAdmin`，全部 `/api/admin/*` 响应 no-store。
- `scripts/test-admin-security.mjs`：策略正反例、IP 存储/重启/上限、注册防护，以及回环 HTTP 注册成功、会话有效、单次告警、管理权限/no-store 与公开 DTO 隐私；`scripts/test-admin-security-ui.mjs` 用真实 Chromium 验证后台布局和交互。两者纳入 `pnpm test`。

### 账号设备关联

- `views/index.pug → static/index.html` 与 `static/account-device.js`：认证后的首页向同源公钥接口取 SPKI DER 公钥，在 HTTPS/TLS 之上用 RSA-OAEP 和 AES-GCM 将完整设备观察封装为 `RDEV` v1 二进制请求。每次上报生成新的 AES 密钥和 IV，同页复用公钥、采集和 Canvas 绘制结果。`deviceInfo.environment` 含完整 UA、平台、语言、IANA 时区、浏览器家族和版本桶、OS 分类、屏幕、硬件及平台能力，`deviceInfo.render` 含 WebGL 未屏蔽厂商和渲染器。持久存储不可用时使用临时会话令牌。
- `src/server/account-device-crypto.ts` 验证 `RDEV` v1 信封并认证解密，管理 `ROKA_DATA_DIR/account-device-private.pem` 的首次原子写入（`0600`）及重启复用，仅导出派生公钥。
- `src/server/account-device-store.ts` 严格校验摘要与明文配对及字段边界，以 `0600` 刷盘并原子替换版本 2 的设备数据库 `ROKA_DATA_DIR/account-devices.json`。环境和渲染记录按 HMAC 摘要和账号在 `accounts[].deviceInfo` 保存不同的明文快照和最近观测时间。渲染快照引用同次上报的环境快照。历史版本 2 的无明文观察照常读取。按认证会话和证据摘要去重，查询时排除已改密隔离和不存在的账号。每对账号的持久浏览器、渲染、环境和临时会话证据分别计 200、75、45、15 分，总分封顶 200。先用达到 100 分的边组成候选连通组。至多五个账号的候选组保留原边，超过五个账号的候选组只凭持久浏览器令牌独立达到 200 分的边确认并拆组，即使拆出的小组至多五个账号也沿用严格规则。后台分页与详情及 Rating 代表筛选均使用最终多账号组。
- `src/auth-store.ts`：修改密码在同一次写盘中更新密码哈希、撤销会话并写入隔离标记。`src/server.ts` 将账号状态注入关联存储，将不分页的组成员提供给 Rating 候选计算，注册已登录接口 `GET /api/account-device/public-key` 与仅接收 `application/octet-stream` 的 `POST /api/account-device/observe`（16 KiB），两者均禁止缓存。观察解密并校验后按原方式持久化明文配置，管理员仍按需访问 `/api/admin/users/:username/device-observations` 读取指定账号的配置与最近观测时间。管理员用户列表、关联列表及详情、公开 DTO、个人资料和排行榜均不下发设备摘要或明文。
- `views/admin.pug → static/admin.html` 与 `static/admin.js`、`static/styles/admin.css`：小号管理分别分页展示账号和关联边。用户管理通过「设备」按钮打开键盘可关闭的设备配置弹窗。`scripts/account-device-test-fixture.mjs` 提供统一的二进制请求构造及浏览器请求断言。`scripts/test-account-device*.mjs`、`scripts/test-account-alt-leaderboard.mjs`、`scripts/test-account-password-change.mjs` 与 `scripts/test-admin-security-ui.mjs` 覆盖阈值、权限、信封篡改、重启复用、真实 Chromium 上报、Rating 代表、改密隔离和设备弹窗。

### 聊天审计与反广告（issue #134）

- `src/server/chat-moderation.ts`：公开聊天审计与账号聊天限流、早期发网址后迅速离开的候选检测、10 分钟限聊与管理员解除。`data/chat-audit.json` 为 0600 原子覆盖文件，不留备份；只保留必要字段及去除网址秘密的公开消息，7 天 / 2000 条 / 2 MiB 上限，启动与每分钟清理，队聊不存。
- `src/server.ts`：成功进房、公开发言、退出对局及断线接入审计；游戏内发送通过 `GameEngine.sendMessage` 的 boolean 返回值确认接受后再记录。新增管理员专用 `GET /api/admin/chat-audit`（精确用户/房间/候选筛选、id 游标、100 条上限、no-store）与 `POST /api/admin/chat-release`；原解封同时解除限聊。队聊受账号限流/限聊但不审计。
- `static/admin.html` / `static/admin.js`：聊天审计查询、候选时间证据与解除复核入口；沿用用户管理进行手动封禁。`static/styles/admin.css` 的 `.chat-audit` 作用域负责筛选输入、证据/复核状态、桌面固定列宽及 600px 以下逐条记录布局，公开消息仍仅以 text 渲染。
- `scripts/test-chat-admin-ui.mjs`：`pnpm run test:chat-admin-ui`（纳入 `pnpm test`），Playwright Chromium + 临时静态服务器/合成 API 数据，实测 1440/390px 布局、computedStyle、溢出、pageerror、查询/游标/解除与空态/错误态；先 `pnpm exec playwright install chromium` 准备浏览器。可用 `CHAT_UI_OUTPUT=<目录>` 保存截图/JSON，`CHAT_UI_BASELINE=<git ref>` 采集旧版样式（仅采集，不运行新版布局断言）；`ROKA_PLAYWRIGHT_MODULE` 可指定已有 Playwright 模块。
- `scripts/test-chat-moderation.mjs`、`scripts/test-chat-moderation-server.mjs`：`pnpm run test:chat-moderation`（纳入 `pnpm test`），临时数据与真实 HTTP/socket 回归策略、存储隐私/上限、权限、限聊/重连与解除、游戏聊天及队聊排除。
- issue #137：`lobby-service.ts` 的 `lobbyHostActivity` 按房间保存当前非托管房主 sid 与活动时间；准备阶段 15 分钟无操作复用 `kickFromLobby` 清理并迁移房主，每分钟扫描。`recordLobbyActivity` 由 `server.ts` 的聊天/准备/换队/设置有效操作调用，心跳不续期；迁移、换绑、进入对局与终局清理旧期限。`static/game.html` 显示固定规则，`room_kick.reason` 由 `static/main.js` 提示后返回首页。`scripts/test-lobby-host-idle.mjs` 用假时钟驱动真实大厅与引擎覆盖期限、活动、迁移、清理、对局豁免及终局重置；纳入 `pnpm test`。

### 回放终局 AFK 事件（issue #143）

- `ReplayActionData.surrenders` 按已完成 Tick、席位、阶段和实盘顺序记录 AFK 与手动投降。
- `scripts/test-replay-termination.mjs`：真实引擎 FFA/组队 AFK 终局、中途淘汰与手动投降，逐帧比对地图、兵力、孤军、排行榜与结束标记，并用RKL1 解码器验证终局；按当前迷宫生成无 AFK 事件的操作流，验证 Tick 600 未终局、随后仍可移动，且重建至 Tick 2151。

Anti-Human v3 多线：`bot-template/anti-human-bot/bot/state.cjs` 镜像全局队列与
`next_seq`/`lst_moves` 摘除确认；`bot/client.cjs` 按开关选择单线或多动作发送；
`bot/multiline.cjs` 分配独立主攻/截断/回防/建设/扩张预算并保留待确认链资源；
`bot/planner.cjs` 支持排除已分配源点和目标；`test/multiline.test.cjs` 覆盖协议、
独立并行、同格依赖、环与客户端防重发；`training/arena.cjs` 支持真实 v3 多线与
逐次成功操作计数，`training/multiline-benchmark.cjs` 输出仓库外冻结基线 A/B、
未决率和源码哈希。参考源码与结果仅本地使用，不入库。

- Apex PR163 聚焦修复：`bot-template/apex-bot/bot/rules.cjs`、`bot/planner.cjs` 为多线 board 对象缓存预演、路线安全与纯战术分析；`bot/multiline.cjs` 只为入选副线预演，保护大图主攻送兵链。大图主计划不再让可选截断抢占持续进攻，并取消远距兵堆硬排除；单线规划保持原路径。`test/multiline.test.cjs` 增加大图送兵链保护和跨帧/多线预演隔离回归。
- Apex `planner.cjs` 的多线夺冠续攻在选定突破口后直接继续该计划，避免被尚为空的通用候选覆盖；单线保留旧路径，回归断言下一座皇冠和实际前进方向。

### 实时对局光标与数字编队

- `static/main.js` 处理方向键光标、WASD 推兵、多线选区与数字编队。编队 0–19 仅存于当前对局的客户端内存，`init_map` 重置编号及标签，队列继续使用现有 `attack` 指令。
- `static/main/render-update.js` 与 `static/styles/map.css` 渲染主光标、附加选格与右下角编号。文字教程由 `views/tutorial-text.pug` 生成 `static/tutorial-text.html`。
- `static/main/render-update.js` 在已探索迷雾中叠加本地待发箭头和建造角标。`acknowledgeRoute` 按 `lst_moves` 删除出队操作，结合 `dropped_moves` 和出队前的本地队列回退能唯一匹配的光标。
- `static/main/render-update.js` 使用 `init_map` 的 `multi_line` 标记判断实时对局是否显示第 26–50 Tick 的爆发期红框，单线保留，多线不显示；教程与不携带模式标记的观看回放不受影响。
- `scripts/test-cursor-control-groups.mjs` 用 VM 执行真实客户端键鼠、队列和渲染逻辑，覆盖迷雾中的队列标记、光标回退、实时爆发期红框和回合计数的边界，并验证文字教程生成物。`pnpm run test:cursor-control-groups` 纳入 `pnpm test`。

### 多线争锋回放录制与重建

- `src/game-engine.ts` 每 Tick 按实战执行顺序采集所有成功动作。失效出队通过实时 `lst_moves` 和 `dropped_moves` 确认。全局队列按入度并行，单线每玩家每 Tick 最多执行一个成功动作。
- `GameEngine.buildReplayFromActions` 在 worker 中重建，校验操作可执行性、尺寸和最终棋盘。
- `scripts/test-multiline-replay.mjs` / `scripts/fixtures/multiline-replay.json`：固定地图真实引擎对局、正常终局录制，250 帧逐 Tick 比对地图/兵力/孤军/排行榜与正反补丁；覆盖同 Tick 独立动作、链等待、移动后建造升级、失效确认、单线及旧格式。`pnpm run test:multiline-replay` 纳入 `pnpm test`；加 `--browser` 使用临时 Fastify 服务、真实用户鉴权与 `/api/replay-upload` 校验，再用 Playwright/Chromium 加载真实 `static/game.html` 与全部回放脚本，验收 seek/自动播放与非法档案提示。通过 `ROKA_PLAYWRIGHT_MODULE` / `CHROMIUM_PATH` 指定本地浏览器依赖，`ROKA_REPLAY_ARTIFACT_DIR` 可导出原始 `.rpl` ，`ROKA_REPLAY_SCREENSHOT` 可保存验收截图。无生产请求。

### 回放查询与缓存维护

- `views/replays.pug → static/replays.html` / `static/replays.js`：公开回放查询页，最新列表、用户名/日期过滤、地址栏分页状态及登录上传；`?home=1` socket 监听 `home_leaderboard`，两秒节流后保持当前查询与页码刷新，默认最新 10 条同样生效。
- `scripts/test-replays-page.mjs`：公开页面、回放查询过滤与分页、两秒节流 socket 刷新回归测试。

### 回放与首屏加载动画

- `static/styles/game-ui.css`：轨道覆盖 `<center>` 继承的 `-webkit-center`，填充条显式左对齐并复位 transform；未知大小以 transform 从左进入、横贯全轨道向右离开，减少动态效果模式静态显示。`static/main.js` 保留下载进度接口及 EOF 100% 语义。
- `src/server/static-assets.ts`：`#roka-initial-style` 用 html 伪元素呈现旋转圆环与文字，继续隐藏 body，由资源运行时移除整段样式。
- `scripts/test-replay-loading-ui.mjs` / `pnpm run test:replay-loading-ui`：真实 Chromium 采样生成的 game.html DOM、最终 CSS 与服务端注入 HTML，覆盖桌面/手机百分比几何、单向全轨道动画、状态切换无位移、首屏旋转及移除、减少动态效果和 pageerror；纳入 `pnpm test`，可导出仓库外测量 JSON。

### 社区投票、规范与发布复核

- `src/poll-store.ts`：单投票 `data/poll.json`；串行校验并写入票数和账号选择，备份恢复，惰性时间状态。`src/server.ts` 分离登录查看/投票和管理员编辑/重置，返回 `no-store` 的 DTO；`home_poll` 只通知刷新。`views/index.pug`、`static/home-poll.js` 与 `static/styles/home.css` 在公告上方呈现独立投票卡片，登录后可直接查看和投票；只有管理员可打开创建/编辑对话框或确认重置票数。
- `views/community.pug → static/community.html` / `static/styles/community.css`：公开 `/community` 复用共享导航和静态模板缓存，登录卡与首页页脚也链接到此页。
- `src/server/content-security.ts` 复用现有策略做 `warning_required` 预检；`src/server.ts` 在注册、动态、评论和公开聊天成功后记命中事件，注册前不消费验证码，队聊不审计。`static/main.js` 用 Socket 确认回调保留未发送文本，首页与登录模板用 HTTP 明确确认重试。
- `src/server/security-audit.ts` 持久化 Flag 处置人、时间与结果；聊天审核证据去除网址私密部分，沿用现有聊天到期清理。`static/admin.js` 与 `views/admin.pug` 分开展示待处理队列和可分页、按处置状态筛选的日志。`src/auth-store.ts` 的 `updateCurrentBanReason` 原子更新当前理由，不写封禁历史。
- `scripts/test-community-polls.mjs` 覆盖投票、真实服务与浏览器、审核处置持久化；`scripts/test-admin-security.mjs` / `test-chat-moderation-server.mjs` 覆盖 HTTP/Socket 预检。`static/main.js` 的 `bindMapGestures()` 共用触屏/触控板地图倍率、锚点和边界；`scripts/test-replay-mobile.mjs` 在 Chromium 验证触屏、拖动、捏合及其事件作用域。

### Star 用户外观与冷启动

`UserStore.getPublicAppearance()` 同步读取 users.bin 中的 `github.starred === true`，公开外观总是返回布尔值。`starVerifiedAt/starState` 只表示个人页核验新鲜度，过期不清除金色。启动只读取本地 Star 持久表，不抓取、不重试、不对账或回写用户字段。已绑定用户的 starred 仅由 GitHub webhook created/deleted 更新；初次 OAuth 绑定读取已有本地表，无按需网络抓取。排行榜、在线、动态/评论、搜索、个人页、`/api/user-colors` 共用该字段；房间、对局及回放旧协议通过统一批量补色接口读取。

用户名 DOM/HTML 渲染共享拆分函数，前 `floor(username.length / 2)` 个 ASCII 字符染金，其余继承 rating、管理员或封禁颜色；显式 false 清除缓存金色。保留 `.username-star-initial` 类名兼容既有样式。`pnpm run test:github-link` 覆盖持久化过期状态、重启、启动 fetch=0、无 retry timer、无用户字段回写、webhook、首页无个人页前置请求、前半名长度与 1440/390 浏览器检查。

### 多设备 session 与活动标签页互斥

- `auth-store.ts`：`sessions: {sid, createdAt, expiresAt}[]` 持久化到 users.bin，`createSession` 新增独立七天 session，`rotateSession` 仅保留内部兼容别名、不覆盖旧记录。旧 `sessionId` 读取时迁移，用原 updatedAt 界定最长剩余期限，原 JWT exp 仍有效；加载/登录/校验/每分钟清理过期记录。`clearSession(username, sid)` 定向退出，省略 sid 才撤销全部；封禁直接清空所有 session。`changePassword` 按账号串行处理认证写入，重新生成 salt/hash 并只保留当前 sid。`binary-store.ts` 单独排队执行这次原子写盘，成功后同步更新内存，再处理后续写入。公开 DTO 不包含这些私密记录。
- `auth-service.ts`：按用户串行 `activateSession`，检查新 sid 有效后，只删除其他 sid 的活动真人 Socket 对应的 session；无连接的 sid 保留。首页与游戏均跟踪，同 sid 普通重连不误删。撤销旧活动端后发送 `force_logout` 再断开，拒绝已撤销握手反踢新端；Bot 不加入活动跟踪。
- `server.ts`：注册/登录创建 sid 并处理活动冲突。密码登录使用 `verifyPassword` 返回的会话创建函数，该函数在账号认证写锁内核对验密时的哈希快照。logout 只删当前 sid；一分钟会话自然清理负责删除到期记录、通知到期活动页。此 timer 与社区审核无关，审核无周期任务。
- `views/index.pug → static/index.html` / `static/main.js`：强制下线停止重连并刷新，API 401/握手失败及重新可见身份检查兜底，游客不循环。
- `scripts/test-sessions.mjs`、`test-session-takeover.mjs` / `pnpm run test:session-takeover`：存储迁移、独立 session/重启、七天服务端及 JWT 双重拒绝、定向 logout/封禁全清，加真实双 Chromium context 验证关页保留与重开、跨 sid 首页/游戏冲突、导航/401/200 和同 sid 普通重连；纳入总测试。
- `scripts/test-account-password-change.mjs` / `pnpm run test:account-password-change`：临时 UserStore、HTTP 与 Chromium 验收，覆盖认证与输入校验、并发登录、写盘失败、重启、新 salt/hash、当前 sid 保留、其它 sid 撤销和 Socket 下线，以及本人/他人/游客显隐、网络错误、重复提交和 1440px / 390px 布局。

**回放验收**：`scripts/test-rpl.mjs` 校验破损、旧魔数与终局；`scripts/rpl-fixture.mjs` 从实盘录制测试输入。`scripts/bench-rpl.mjs` 分进程测六类档案；`scripts/bench-rpl-browser.mjs` 用 Chromium 测就绪、单步、视角和跳转。
