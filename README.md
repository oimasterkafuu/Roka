<p align="center">
  <img src="static/icons/icon-192.png" alt="Roka" width="96" />
</p>

# Roka

Roka 是一个实时方格领土战争游戏，玩法类似 generals.io。玩家扩张领土、建设主城与指挥所，在 FFA 或组队对局中攻占敌方主城并存活到最后。

项目使用 TypeScript、Fastify 和 Socket.IO 构建服务端，前端以原生 JavaScript 为主。对局由服务端按 Tick 结算，支持断线重连、观战和完整回放。

## 主要功能

- 实时 FFA 与组队对局，多种地图、地图尺寸、随机种子和三种迷雾模式（默认正常）。
- 可见的中性沼泽使用比空地略亮的浅灰底；已占领的沼泽使用玩家配色，视野外显示自然地形和最后所见的领土颜色。
- 实时对局用方向键移动光标、用 WASD 推兵。数字编队 0–19 仅在当前对局有效，多线争锋支持多选与同步推兵。快捷键见 `/tutorial`。
- `/tutorial/interactive` 是纯浏览器互动沙盘，使用对局与回放的 `GameEngine`。可逐 Tick 练习队列、编队、两路截击、建设和孤军，比较三种迷雾与历史视角，再完成实战考核或自由练习。沙盘练习无需登录或连接房间。
- 实时对局的第 26–50 Tick 爆发期红框只在单线显示；多线争锋无爆发期，不显示红框。
- 孤军格恢复连通时，仅当前兵力大于 1 且本次孤军期间未接兵的格子翻倍；1 兵保持为 1，已接兵格保持当前兵力。
- 用户注册登录、登录后修改本人密码、Rating、积分、个人主页、动态、评论和推广大使。
- 房间聊天、实时在线状态、浏览器通知和管理员后台。
- 对局回放观看、下载、本地上传，以及按用户和日期查询历史回放。
- GitHub 绑定与 Star 金色前半名；关于页公开展示贡献者和全部 Star 支持者。
- 可独立运行或由服务端托管的策略 Bot，协议说明见 `/develop/bot`。
- 官方托管 Bot 可授权所在房间使用「简单」AI 难度。
- 房间设置默认使用标准尺寸。只有管理员能看到「大地图」选项，只有管理员房主可以开启它。普通房主开局时，遗留的大地图配置自动恢复为标准尺寸。
- 首次访问介绍片、静态资源 CDN 与故障回源。

## 峡谷回廊

迷宫模式按实际参赛人数一并生成走廊、主城和沼泽。它在多张带环路的连通迷宫中选址，尽量避开死端，并在保留交战间距的前提下优先改善最弱玩家半径 6、10 步内的产兵平地。领地按到主城的最短路划分，并列格等分；沼泽优先放在远离开局扩张范围、平地份额较多的区域。最终主城位置经独立的种子洗牌才分给座位。

迷宫只保留当前的生成与初始化路径，不为旧算法或旧录像保留兼容副本、版本标记或双路径。实时对局与操作回放使用相同的地图生成和座位分配规则；操作回放直接按当前规则重建。已编码的观看帧、其它地图和房间设置不变。

`pnpm run test:maze-fairness` 运行专项回归（也包含在 `pnpm run test:map-generation` 和 `pnpm test` 中）。使用 `pnpm exec tsx scripts/evaluate-maze-fairness.mjs /tmp/maze-final.json /tmp/maze-baseline.json` 对照基线；不传基线即可生成基线 JSON。两次均通过引擎和房间尺寸规则测量 2–16 人、标准与 large、每档 24 个固定种子。

## 超级随机

房主选择「超级随机」（`mega_random`）后，种子从 16 个地形族中等概率抽取一个。除原有的平原、岛屿和多桥等地形，还可能抽到逐格分布山地与沼泽的「标准散点」，或有连续山墙及宽通道的「峡谷成廊」。房间不会预告抽签结果。山地不可通过；沼泽可通过，没有资源或开局奖励。

生成器只在实际空地内补地形：逐一打散全普通地的 7×7 方块，以及宽 6 格、长 14 格的横向或纵向空带。补入的小片山地或沼泽周围留出两格绕行空间，渡口保持可通行。山区更常长出山块，水系更常形成湿地；狭窄的峡谷回廊不因长度而被填塞。潮岛、护城河和平行地带的轮廓也会随种子偏移。同族重排仍按这些规则生成，不会回退到无障碍平原。

实际地形确定后，出生点从各分区全部合格格随机抽取，再按步行距离筛选，保持扩张空间、沼泽负担、最近敌距和普通地领地公平。个人岛间要涉沼，队伍岛把相邻的队友分区连成陆地；曲流和三陆的每组渡口不能由同一人全部独占先到。固定种子、人数、尺寸和队伍配置可重现同一开局；公开示例、实战及 RKL1 回放共用引擎生成路径。

`pnpm run test:mega-random` 在真实引擎初始棋盘上验证标准和大图的 2–16 人开局：每族 108 张，共 1,728 张。逐图测量最大全平原正方形和矩形，另把皇冠也当平地，检查每个 7×7 区域确有山或沼泽。同族、同人数、同尺寸的种子两两比较内部障碍位置，忽略地形换色、旋转和镜像。峡谷另测连续山墙和两侧夹墙的可通行回廊，沿用全图可达与皇冠检查。专项还复测宽高比例均为 0.34 的 8、12、16 人小图，含旧开局仅距 6 步的 `cramped-crowns-16-0`。逐族指标、峡谷种子证据和 16 张 ASCII 预览写入 `/tmp/roka-mega-random/`。

常规候选用尽时，超级随机按原地形族和各队人数，在对应人数的大图尺寸上确定性重排，使用相同的公平性与间距校验。修改地形、选位或限次重试逻辑后，运行 `pnpm exec tsx scripts/check-crown-repacking.mjs` 穷举超级随机重排的 16 个地形族 × 913 种队伍组合；也可在命令末尾指定要检查的地形族。

## 生产入口

正式站点为 `https://roka.oim.moe:444/`。Cloudflare DNS 记录设为仅 DNS（`proxied=false`），客户端直连生产 Nginx。Nginx 的公网入口仅监听 444，在该端口终止 TLS 并反代 `http://127.0.0.1:23333`。Socket.IO 路径 `/socket.io/` 使用 `proxy_http_version 1.1` 并转发 `Upgrade` 与 `Connection` 握手头，以支持 WebSocket 升级。

GitHub webhook 的 Payload URL 为 `https://roka.oim.moe:444/postreceive`。GitHub 推送触发的自动部署在构建成功后重启服务。

## 本地开发

需要 Node.js，并使用仓库声明的 pnpm 版本。首次运行：

```shell
corepack enable
pnpm install
pnpm run dev
```

开发服务默认监听 `http://localhost:23333`，开发模式默认使用同源静态资源。

构建并启动生产服务：

```shell
pnpm run build
pnpm run start
```

`pnpm run build` 会先用 Pug 将 `views/` 中的页面模板渲染到 `static/`，再构建介绍片和 TypeScript。`static/` 下的 HTML 页面均由 `views/` 中的同名 Pug 模板生成，HTML 不作为手工维护源。

共享 Header 仅用于 about、ambassadors、login、develop、develop-bot 五页。index、game、tutorial、tutorial-text、replays 保留各自专用布局与控件；profile、admin、updating 也使用各自的专用或独立结构，以上页面均不加载共享 Header。

文字教程的地图示例仅在中国时区 10 月 1 日至 7 日将「华夏系列」加入地图类型下拉框。页面每分钟检查一次；活动结束时若仍选中华夏，会切回标准地图并隐藏地区控件。活动期外直接请求华夏示例仍返回 403。

运行数据默认保存在 `data/`。环境配置示例见 `.env.example`；常用变量包括：

- `PORT`：HTTP 监听端口。
- `ROKA_DATA_DIR`：运行数据目录。
- `ROKA_STATIC_CDN=0`：关闭静态资源 CDN，使用同源资源。
- `GITHUB_STARGAZERS_TOKEN`：历史配置，当前 Star 服务只读本地表和接收 webhook，不使用此 token 或发起抓取。

同源 GET 页面导航遇到网络错误或 HTTP 5xx 时，Service Worker 按 `static/sw.js` 中写死的 GitHub CDN 提交 URL 读取 `static/sw-fallback.json`，超时为 2.5 秒，且拒绝 CDN 重定向。此 URL 独立于静态资源 CDN 开关。配置验证通过后，浏览器最多执行一次 HTTP 301 重定向。重定向仅保留固定公开页面的路径，丢弃原查询参数与片段，其余路径回到目标首页。配置不可用、目标与当前源相同或导航已带重定向标记时，显示缓存的更新页，待服务恢复后自动刷新。

`static/sw-fallback.json` 的 `originPort` 为 `444`，`publicUrl` 为 `https://roka.oim.moe:444/`。Worker 校验显式端口与 `originPort` 一致，并为省略端口的 `publicUrl` 补上 `originPort`。现有固定提交的配置也解析到 `:444`。入口变更时，先发布新版 JSON，再将 `static/sw.js` 的配置 URL 和 SW 测试中的固定提交改为已发布 JSON 的提交 SHA。

## GitHub Star 与支持者墙

服务启动仅加载 `data/github-stargazers.json` 本地持久表，不访问 GitHub、不安排失败重试，也不批量回写用户字段。GitHub `star` webhook 复用 `POST /postreceive` 和原有 HMAC 签名，实时处理加星、退星并更新已绑定用户。OAuth 绑定只查询这张本地表；个人主页不自动刷新，也不提供手动刷新按钮或接口，不再逐用户请求 GitHub Star API；表尚未就绪时保持未知状态，不写入新的核验结果。

游客可访问 `GET /api/stargazers`，返回 `{items, fetchedAt}`。关于页的贡献者墙与 Star 支持者墙共用自适应卡片网格，空表会显示支持者招募提示。

## 社区投票与规范

公开页面 `/community` 说明玩家与 Bot 行为、审核和数据保留规则。登录后可在首页公告上方的独立投票卡片查看状态、选项、票数和百分比，并直接投票；未配置时显示空态。`GET /api/poll` 返回汇总票数和本人的选择，`POST /api/poll/vote` 接收 `{ optionId }`，每账号一票，不可改选或撤回。投票按时间惰性开启和关闭。

管理员可从卡片创建、编辑投票或二次确认重置票数。`POST /api/admin/poll` 保存 `{ question, options: [{ id?, text }], startsAt, endsAt }`（毫秒时间戳）；改名、重排或改变投票时间保留原选项 ID 的票数。删除选项后，其原投票人仍视为已投。只有 `POST /api/admin/poll/reset` 携带 `{ confirmed: true }` 才清零并允许再次投票。票数和投票人一起原子写入 `data/poll.json`，重置同时更新恢复备份；Socket `home_poll` 仅作刷新通知，不携带投票内容或身份。`pnpm run test:community-polls` 验证存储、接口及真实浏览器流程。

## 后台安全审查

后台「安全风险」集中展示未处置事件，仪表盘按实际待办计数。用户注册 IP、最近 IP 与最多 20 条 IP 历史仅通过管理员 API 返回。同 IP 永久封禁关联只进入人工复核，不自动连坐；同一真实 IP 滚动 24 小时最多成功注册 30 个账号，后续注册拒绝 24 小时。安全事件保存在 `data/security-audit.json`，最多 2000 条且不超过 2 MiB；公开聊天证据最长保留七天。

管理员可通过 `GET /api/admin/security/pending` 查看待办，通过 `POST /api/admin/security/ignore` 提交 `{ eventId }` 忽略，或在 `POST /api/admin/ban` 附带 `eventId` 处理对应事件。`GET /api/admin/security/events` 支持处置状态筛选和向前分页，保留已忽略、已封禁的日志。`POST /api/admin/ban/reason` 接收 `{ username, reason }`，仅修改当前有效封禁的理由（1–200 字），不改变期限、证据或历史。这些接口与 `GET /api/admin/security/dashboard` 均要求管理员权限并返回 `Cache-Control: no-store`。

## 小号管理

已登录的浏览器打开首页时，通过同源 `POST /api/account-device/observe` 上报设备观察。生产继续使用 HTTPS/TLS，浏览器在 TLS 之上用 Web Crypto 对整个请求体做应用层混合加密。已登录的同源 `GET /api/account-device/public-key` 返回 Base64 编码的 SPKI DER 公钥 `publicKey`，响应禁止缓存。浏览器可在同一页面复用公钥，每次请求都生成新的 AES-256 密钥和 12 字节随机 IV。RSA-OAEP（3072 位、SHA-256）封装 AES 密钥，AES-GCM 加密 UTF-8 JSON 并附加 16 字节认证标签。接口仅接受 `application/octet-stream`，旧 JSON 请求返回 415。信封依次为 4 字节 `RDEV`、1 字节版本 `1`、2 字节大端封装密钥长度 `384`、封装密钥、IV、密文和认证标签。`RDEV` 和版本字节作为 AES-GCM 的附加认证数据。接口按当前会话识别账号，限制整个信封为 16 KiB，解密后按原 schema 严格校验，成功返回 `{ok:true}` 且禁止缓存。缺少所需 Web Crypto 能力时静默跳过上报。

`tokenDigest` 与 `scope` 成对使用，环境摘要和渲染摘要分别与 `deviceInfo.environment` 和 `deviceInfo.render` 成对上报。环境明文包括完整 UA、`navigator.platform`、完整语言列表、IANA 时区、浏览器家族和版本桶、操作系统分类、屏幕宽高及方向、色深、像素比、逻辑核心数、设备内存、触点数，以及 WebAssembly、OffscreenCanvas、WebGL2、MediaSource、VideoDecoder、SharedWorker 的支持情况。渲染明文包括 WebGL 调试扩展提供的未屏蔽厂商和渲染器。摘要和明文来自同一次采集，重复上报复用当前页面的计算结果。WebGL 或 Canvas 不可用时省略渲染摘要和对应明文，也允许仅上报令牌摘要。

服务首次启动时在 `ROKA_DATA_DIR/account-device-private.pem`（默认 `data/account-device-private.pem`）以 `0600` 权限原子写入独立私钥文件，重启后复用该文件并从中派生公钥。设备数据库 `ROKA_DATA_DIR/account-devices.json`（默认 `data/account-devices.json`）沿用版本 2，以 `0600` 权限写入并刷盘后原子替换。服务端解密后仍按原格式落盘，摘要以区分证据类型的 HMAC 保存，环境和渲染记录下各账号的 `deviceInfo` 数组保存不同的明文快照和各自的最近观测时间，管理员照常查看。渲染快照引用同次上报的环境快照，供站主分析设备运行能力。历史版本 2 观察在重启后保留，未采集明文的记录缺省该字段。同一登录会话对同一摘要的重复报告只计一次，相同的明文快照更新最近观测时间。设备观察不收集 IP，不上传原始随机令牌、Cookie 数据、Canvas 像素或图像。持久存储不可用时退回标签页会话存储，再退回当前页面内存。

每对账号的持久浏览器令牌、渲染摘要、环境摘要和临时会话令牌分别计 200、75、45、15 分。每种证据只加权一次，总分封顶 200。先排除已改密隔离及已不存在的账号，再用达到 100 分的边组成候选连通组。候选组有五个及以下账号时，保留这些边。超过五个账号时，在原候选组内仅保留持久浏览器令牌独立达到 200 分的边，重新计算连通组。在这个严格阶段，渲染、环境和临时会话三项合计最多 135 分，只作为已由浏览器令牌确认的边的补充证据展示。拆出的组继续沿用严格规则，即使组内只剩五个及以下账号。后台展示和 Rating 代表筛选均使用最终分组，分组置信度取决于组内最低边分。不同使用者共用设备或环境时也可能被关联，分数仅供人工复核。登录后成功修改密码会在同一次账号写盘中标记隔离，其余有效成员重新参与分组。该账号之后的观察也排除在分组之外。

后台「小号管理」只展示至少两个账号的分组，展开可按页查看账号与关联边的置信度、分数和证据类型。管理员接口为 `GET /api/admin/account-associations?page=1` 和 `GET /api/admin/account-associations/:id?page=1&edgePage=1`。列表、账号和关联边各每页 20 条，消失的分组详情返回 404。后台「用户管理」每个账号的「设备」按钮通过仅管理员可用的 `GET /api/admin/users/:username/device-observations` 按需读取该账号的明文配置与观测时间。无资料或账号不存在时返回空列表。详情接口不返回摘要或内部记录标识，响应禁止缓存。管理员用户列表、关联列表与关联详情均不包含设备明文或摘要，公开 DTO、个人资料和排行榜不包含设备观察或关联数据。应用日志不记录设备明文。构建后运行 `pnpm run test:account-device` 验证，可用 `pnpm exec playwright install chromium` 准备浏览器。

Rating 排行每组只考虑当前显示分最高的账号，同分按注册时间和用户名升序决定。代表从组内全部有效且未隔离的账号中选出，其不满足计分局数、活跃或封禁条件时，组内无账号上榜。代表随显示分和关联变化重新计算，改密隔离后按独立账号判断。首页前十与个人资料共用过滤后的名次，未上榜的个人资料显示 `-`。积分排行、对局内排行和 Rating 结算各自沿用原规则。构建后运行 `pnpm run test:leaderboard` 验证。

## 检查与测试

提交前运行：

```shell
pnpm run lint
pnpm run build
pnpm run format
```

完整服务端与浏览器回归测试：

```shell
pnpm test
```

构建后可用 `pnpm run test:cursor-control-groups` 单独验证对局光标、编队和文字教程。

常用单项测试：

```shell
pnpm run test:bot
pnpm run test:github-link
pnpm run test:replays-page
pnpm run test:replay-cache
pnpm run test:fog
pnpm run test:replay-controls
pnpm run test:replay-mobile
pnpm run test:guest-access
pnpm run test:build-pages
pnpm run test:game-leaderboard
pnpm run test:mega-random
```

`test:build-pages` 覆盖全部 13 页的同名 Pug/HTML 集合、连续构建字节一致性、关键 DOM 与脚本顺序，并断言共享 Header 只出现在指定五页，其余八页保留专用控件且不加载共享 Header 资源。

构建后运行 `pnpm run test:tutorial-huaxia-option`，在真实 Chromium 中验证文字教程华夏下拉选项、活动边界回退和地图渲染。
构建后运行 `pnpm run test:tutorial`，检查浏览器沙盒与服务端引擎的逐 Tick 一致性，并用 Chromium 在桌面与触屏视口操作章节。

部分浏览器测试需要 Playwright 和 Chromium，可通过 `ROKA_PLAYWRIGHT_MODULE` 与 `CHROMIUM_PATH` 指定已有安装。

## 对局排行榜

实时对局（含迷雾观战）的「玩家」列显示真实用户名，并保留已有的 AI 标记。仅当至少两名玩家同队时显示「队伍」列；非组队局只显示玩家、兵力和领土三列。回放榜单和观战视角标签保持原样。

## 回放查询与缓存

`/replays` 是公开回放查询页。游客可查看最新 10 条回放，或按用户名、日期范围查询；查询结果每页 50 条，条件和页码保留在地址栏。对局结算后页面会通过 socket 在两秒节流后刷新当前视图，连接失败不影响手动查询。登录后可上传 `.rpl` 文件观看。

手机回放保留参赛者标题、可滚动的排行榜和兵力/领土走势图；可用触摸或鼠标拖动图表跳转进度，地图不会跟随移动。只有从地图或地图背景开始的手势才能平移或缩放地图。

回放标题仅在至少有一个托管 Bot 席位时显示 AI 难度。房间准备区始终显示当前所选难度。

`GET /api/replays` 支持 `offset`、`limit`（最多 50）以及可选的 `username`、`from`、`to`。时间参数使用 Unix 秒并包含端点；响应中的 `total` 是过滤后、分页前的记录数。

观看与下载下发同一份不可变 `.rpl`；上传校验成功后原样返回，不转码。IndexedDB v6 条目只缓存原档，worker 负责解码、从种子重建地图、逐 Tick 重放和终局校验。首见、队伍视野、最后所见建筑和领土颜色、排行榜和棋盘均不存盘。客户端生成可逆差分、视野与记忆变化索引和稀疏检查点；跳转从较近的当前帧或检查点开始。服务端不保存观看副本。旧文件不兼容，不转换。

### RKL1 文件布局

数字默认无符号；定长多字节字段小端，`U` 为最短 ULEB128（最多 5 字节）。所有计数、坐标、长度、枚举和 EOF 都要校验。

1. **头**：`52 4b 4c 01`、布局标志 1 字节、`U(meta 字节数)`、meta、操作流，最后固定 26 字节 CHECK。布局 bit0=全局按 Tick（否则按席位）；bit1=坐标预测；bit2=整段操作流 raw DEFLATE；bit3=标签分栏。编码器实编各组合，取字节数最小者；并列保留先尝试者（按 bit3、bit1、bit0、bit2 从外到内各从 0 到 1）。
2. **Meta**：地图、地区、规则各 1 字节。地图枚举 `random/maze/archipelago/mediterranean/huaxia/mega_random`，地区 `china/qin/han/tang/liao/song/yuan/ming/taiwan`。规则低两位为 `normal/explored/visible`，bit2–4 为组队、多线、大图，bit5–6 取 `0=normal, 1=simple, 2=very_easy`，保留原有中等与简单编码。宽比、高比、沼泽比、速度依次为一字节百分数（0–253）或 `ff` + float64。字符串表为 `U(条数)` + 若干 `U(UTF-8 字节数)` 和字节。首项地图 token，各席位存 `U(名字索引), U(队号×2+托管位)`。城市/山地比例由种子派生。
3. **操作**：控制流先写 `U(投降数)`，每项 `U(已完成 Tick), U(零基席位×2+阶段)`，同 Tick 保留实盘顺序；阶段 0 是该 Tick 连通后 AFK，1 是 Tick 间的手动/离开。按席位布局先写各席位的非空批次数，再逐席位写 `U(距该席上批的空 Tick 数)`；全局布局逐批写 `U(Tick 增量×席数+席位)`。前一 Tick 初值 0。多线批次另写 `U(动作数−1)`，单线隐含 1。尾部等待由总 Tick 推导。
4. **动作**：`cell=row×cols+col`，原点可写绝对格号，或相对该席上个动作终点（建造为原点，初值 0）的 ZigZag 增量。标签 0–11=`mode×4+方向`，方向依次上、下、左、右；12/13=建造/升级。交错布局写 `U(坐标码×16+标签)`；分栏布局为 `U(控制流长度) + 控制流 + ceil(动作数/2) 字节标签 + 坐标 U 序列`，先低半字节，奇数个标签最后高半字节为 0。
5. **尾帧**：ASCII `CHECK`，依次 `u32 总 Tick, u8 席数, u16 行, u16 列, u32 动作数, u32 终局 CRC, u32 文件 CRC`。CRC-32/IEEE；文件 CRC 覆盖除自身外全部字节。终局 CRC 输入为 Tick、行优先全量 `grid_type/army_cnt/isolated`、依榜单次序的 `id/team/army/land/dead`，每值 `u32le`。ID 另取整档 SHA-256 前 9 字节 Base64（`/` 换 `-`），读取时验证。CRC 检测损坏，不是签名。

文件及解压操作流上限各 8 MiB、50 万动作、20 万 Tick、65,535 格。观看端按变化量计费，超过 96 MiB 估算预算会明确拒绝；检查点间距至少 64 Tick，随地图和局长扩大。预算不等于进程 RSS。运行 `pnpm run build` 后，用 `pnpm run test:rpl`、`pnpm run test:fog`、`node scripts/test-multiline-replay.mjs --browser` 验证；`node scripts/bench-rpl.mjs .` 输出分布基准 JSON。

## 项目结构

- `src/`：TypeScript 服务端、游戏引擎和持久化存储。
- `views/`：Pug 页面模板，构建期生成 `static/` 下对应 HTML。
- `static/`：网页、客户端脚本与样式。
- `scripts/`：构建工具、 fixtures 和回归测试。
- `bot-template/`：可独立运行或服务端托管的 Bot 模板。
- `MAP.md`：项目结构与关键实现索引。

各 Bot 的安装和运行方式见对应目录下的 `README.md` 或 `USAGE.md`。

### Apex 与 Relay 策略 Bot

管理员可在「策略 Bot」选择 `apex-bot` 或 `relay-bot`，按房间需要允许迷雾和多线。升级后，旧的托管配置会自动恢复到对应的现行模板，已保存的房间和权限保持不变；此前若有记录指向已移除的 `relay-improved` 模板，该条会记一条警告并跳过，需要重新选择模板托管。

- [Apex](bot-template/apex-bot/README.md)：基于原 Bot 2.0 的战役策略，结合战术斩杀、经济竞赛和大图突击，保留 Apex 的多线队列支持。运行 `BOT_ROOM=房间号 BOT_TOKEN=令牌 pnpm run bot:apex`；回归 `pnpm run test:apex`；真实引擎评测 `pnpm run eval:apex --help`。
- [Relay](bot-template/relay-bot/README.md)：基于原 Bot 3.0 的小图策略，加入迷宫走廊、迷雾侦察和多线搜索，保留裁剪棋盘的开局搜索与增援定价；1v1 单线另有专门验收矩阵（`serial.js` 单线仲裁、`advance.js` 明牌推进、迷雾出手与主城经济、收尾漏斗门控，以及合并自 medit-bot / islands-bot 的 `serply2.js` 镜像搜索、`mcrown3.js` 主城开工时点、`islands.js` 群岛圈地），成绩与机制见 [EVALUATION.md](bot-template/relay-bot/EVALUATION.md) 与 [MEDIT-ISLANDS.md](bot-template/relay-bot/MEDIT-ISLANDS.md)。运行 `BOT_ROOM=房间号 BOT_TOKEN=令牌 pnpm run bot:relay`；回归 `pnpm run test:relay`；构建后 `pnpm run eval:relay` 跑 384 局验收矩阵，`pnpm run eval:relay:maze` 跑迷宫回归，`pnpm run eval:relay:medit-islands` 跑 1536 局地中海/群岛要塞基线，`pnpm run eval:relay:compare <候选.jsonl>` 与基线配对比较。`BOT_ONCE=1` 让 Relay 等整局结算后退出，即使中途被淘汰也会等到结算。

两者均默认连接 `http://127.0.0.1:23333`，可用 `BOT_SERVER` 覆盖。Relay 的[原始 2048 局数据和复现条件](bot-template/relay-bot/BASELINE.md)是历史基线，并非整合后重新测得的成绩。

### AI 难度

超级管理员可在「策略 Bot」的启动表单和运行列表中配置 `allowSimple`（允许简单和极易）与 `simpleDeltaRating`（仅用于开启门槛）。`POST /api/admin/bots/start` 和 `POST /api/admin/bots/config` 均要求传入布尔值 `allowSimple` 与 `0`～`4000`（含）的整数 `simpleDeltaRating`。两项随 Bot 配置一起原子保存和恢复，缺少任一字段的旧记录按 `false` 和 `0` 恢复。

开局前三档 AI 难度均由房主修改，其他成员只能查看。开启 `simple` 或 `very_easy` 需要已授权的官方托管 Bot。房主公开 Rating 严格低于 `Bot 公开 Rating − 门槛差值 / 2` 时可以开启。达到或超过该门槛时，房内另有参赛用户（`team !== 0`，排除房主和托管 Bot）的公开 Rating 须严格低于 `Bot 公开 Rating − 门槛差值`。多个托管 Bot 须全部授权且公开 Rating 和门槛差值均一致。房主可切回中等 `normal`（默认），撤销许可或房间重置也会恢复为中等。

- **中等 `normal`**每 Tick 为托管 Bot 皇冠增兵，并按常规规则在单线 Tick 26–50 为普通领土额外增兵。等人数对局按资格计分。
- **简单 `simple`**在偶数 Tick 为托管 Bot 皇冠增兵，保留普通领土爆发。整局不计 Rating。
- **极易 `very_easy`**在偶数 Tick 为托管 Bot 皇冠增兵。单线 Tick 26–50 只对托管 Bot 的普通领土取消爆发加成，Tick 50 的基础增长照常执行。多线各档均无爆发。整局不计 Rating。

`init_map` 和 `RKL1` 记录难度与托管席位（从 1 开始，对应 `player_ids`／`player_names` 的顺序），供对局显示与回放重建。构建后运行 `pnpm run test:ai-difficulty` 验证引擎、房间、回放和 Rating，运行 `pnpm run test:server-bot-config` 验证管理页、API 和配置恢复。

### Glicko-2 评级

Glicko-2 使用浮点内部 Rating `R` 结算。新账号从 `R=1500, RD=350, σ=0.06` 起算，比例为 `173.7178`，波动率约束为 `τ=0.5`。API、榜单、用户名颜色和新写入的历史点使用显示分 `max(0, round(R - 1500 / 2 ** ratingGames))`。新账号显示 0，扣减量随计分场数增加而减半，与 RD 无关。个人页最高 Rating 取当前显示分和全部历史显示分的最大值；无历史时取当前显示分。每过 24 小时增加一个不活跃周期，按实际经过的时间连续计算 `RD² + (173.7178σ)² × 周期数`，只增加 RD。结算时先纳入不活跃膨胀，再执行一次标准活跃周期更新。RD 限制在 30～350，σ 限制在 0.0001～0.2。

版本 `3.14.2` 启动时将 `ratingSystemVersion=2` 的 `users.bin` 原子备份到 `users.bin.bak`，再原子写入版本 3。所有账号（含零局）的内部 Rating 加 300。历史点按 `n = ratingGames - history.length + i + 1` 恢复当时的计分场数。正分点换算为 `max(0, round(r + 300 * (1 - 2 ** -n)))`，末个历史点为正分时直接用迁移后的内部 Rating 计算，以消除二次取整误差。原零分点保留 0。迁移保留历史点时间、RD、σ、场数、计分时间和非评级字段。后续启动直接加载版本 3。

每局按队伍最好名次对其他队伍做胜／平／负逐队比较（1／0.5／0），同场比较一起参与一次更新。对手队伍的分取算术平均，RD 为 `√ΣRD² / n`。账号须是有效参赛者且未有效封禁，`RD > 110` 的暂定成绩只有在另一队至少有一个非暂定参赛者时才更新。只有暂定账号的对局不产生评级。结算以每局独立 ID 去重，评级、场数、时间和历史一起写盘。个人页与榜单 API 返回 `ratingDeviation`、`ratingVolatility` 和 `provisional`，个人页展示 RD 与暂定状态，悬停可看 σ。

简单、极易和实际队伍人数不一致的对局整场不计 Rating，任何参赛者的 R、RD、σ、计分场数、最后计分时间和评级曲线均不变。中等难度的等人数对局按资格计分，包含有 Bot 的对局。开局时，计分 1v1 的玩家各自在左下角收到自己的预计胜负分差。简单、极易和人数不等的对局在开局、终局和在线回放页显示不计分原因。开局系统消息仅发到本房参赛者，不进入后台审计、动态或回放原档。托管 Bot 的聊天仅在本房发送，不进入常规聊天审计；公开聊天命中仍可进入社区复核。

混合评级纠正离线执行。曲线保留北京时间 2026 年 11 月 22 日 21:16:41.960 以前的 Elo 历史，之后按归档时间和回放 ID 顺序重算 Glicko-2，整条曲线保留最近 1,000 点。起始计分场数为旧备份总场数减去窗口内历史点数，下限为 0。窗口起始内部 Rating 由末个前缀显示点加 `1200 / 2 ** ratingGames` 获得。没有窗口前历史的账号以内部 1200、RD 350 起步。新增历史点使用初始值 1200 计算显示分。离线重算允许全暂定席位的已验证对局建立评级。北京时间 2026 年 11 月 29 日起归档的简单、极易及人数不等组队赛整局不计分，旧简单赛可通过核验计分。最终以指定停服时间结转 RD。

构建后执行 `node scripts/recalculate-ratings.mjs --current <当前用户库> --legacy <Elo备份> --replays <窗口回放目录> --output <输出目录> --cutoff 1795353401960 --unrated-from 2026-11-29T00:00:00+08:00 --stopped-at <停服时间> --expected 1502 --stop-source <时间依据>`。对历史操作档，`--historical-engines <目录>` 提供 `scripts/verify-historical-rating-replay.mjs` 所列的本地历史引擎。可用 `git archive <版本> src` 解出对应源码，再用 `pnpm exec esbuild <路径>/src/game-engine.ts --bundle --platform=node --format=cjs --outfile=<目录>/<版本>/engine.cjs` 构建。脚本核对所有窗口文件和索引、验证档案结果、生成版本 2 的 `corrected-users.bin`、JSON、账号 CSV 与 Markdown 报告。无版本或版本 1 的旧库依旧通过离线纠正得到版本 2 快照。将已验收的快照作为 `users.bin` 加载后，启动迁移会将它升级至版本 3。构建后运行 `pnpm run test:rating` 验证结算、版本迁移与混合重算。

### 迷雾与回放

房间设置 `fog_mode` 依次为 `normal`（正常，默认）、`explored`（已探索）和 `visible`（全部可视）。队友共享视野；普通己方格提供 3×3 视野，己方指挥所和主城提供 5×5 视野，断联格只看自身。正常模式的深灰格未探索，没有归属色。视野外已探索格保留自然地形、最后看见的建筑和灰化的领土颜色，隐藏兵力、断联状态和实时归属。看到该格时刷新颜色，看到中立地块时清除颜色。已探索模式从开局就显示视野外的自然地形，领土颜色仍需亲眼看见。含不支持迷雾的 Bot 时，只能选择全部可视。

己方最后可见的领地被敌方成功占领时，队伍清除该格的建筑记忆并记下攻击方颜色。进入迷雾后显示自然地形与灰化的攻击方颜色，隐藏兵力、断联状态和此后未看见的建筑。己方领地因孤军衰减、断链减半或投降与系统清算而归零时，清除原有的领土颜色和建筑记忆。迷雾观战、重连和回放队伍视角遵循同一规则。历史 `RKL1` 逐 Tick 按现行规则重算，回放前进、后退、自动播放和跳转均按当时视野显示建筑与领土颜色。

实时对局中，已探索迷雾会显示自己的待发箭头与建造角标。服务器丢弃移动时，客户端按 `seq` 将能唯一匹配的单选或多选光标退到堵塞前的本地格。

## 许可

本项目以 [AGPL-3.0-only](LICENSE) 许可开源。

### 注册、动态与评论事件核查

注册、动态发布或编辑、评论和公开聊天在写入前预检。命中时 HTTP 返回 `409` 和 `code: warning_required`；聊天使用 `send_message` 回调（无回调时发 `chat_warning`）。拒绝或取消不创建内容、不消费验证码、不触发发布冷却。显式带 `confirmed: true` 重试且成功后才记录待复核事件，不自动封禁、删帖或扣分。队伍聊天不进入审核，新证据不保存 URL 私密部分；没有全量扫描或审核定时扫描。运行 `pnpm run test:content-moderation`、`pnpm run test:admin-security`、`pnpm run test:admin-security-ui` 和 `pnpm run test:chat-moderation` 验证这些流程。

对局和回放地图支持以指针为中心的触控板捏合，以及现有的触屏捏合和鼠标平移。普通滚动和地图外的浏览器缩放不被地图处理。`pnpm run test:replay-mobile` 使用 Chromium 触屏/CDP 与合成事件校验这些交互，不代表实机触控板测试。

### Star 用户外观与冷启动

`UserStore.getPublicAppearance()` 同步读取 users.bin 中的 `github.starred === true`，公开外观总是返回布尔值。`starVerifiedAt/starState` 只表示个人页核验新鲜度，过期不清除金色。启动只读取本地 Star 持久表，不抓取、不重试、不对账或回写用户字段。已绑定用户的 starred 仅由 GitHub webhook created/deleted 更新；初次 OAuth 绑定读取已有本地表，无按需网络抓取。排行榜、在线、动态/评论、搜索、个人页、`/api/user-colors` 共用该字段；房间、对局及回放旧协议通过统一批量补色接口读取。

用户名 DOM/HTML 渲染共享拆分函数，前 `floor(username.length / 2)` 个 ASCII 字符染金，其余继承 rating、管理员或封禁颜色；显式 false 清除缓存金色。保留 `.username-star-initial` 类名兼容既有样式。`pnpm run test:github-link` 覆盖持久化过期状态、重启、启动 fetch=0、无 retry timer、无用户字段回写、webhook、首页无个人页前置请求、前半名长度与 1440/390 浏览器检查。

### 多设备 session 与活动标签页互斥

每次登录新增独立 sid，创建时间起七天到期；JWT exp 与服务端持久化过期时间双重校验。设备关闭标签页不会删除 session，重新打开可继续登录。logout 只删除当前 sid；封禁清空该账号所有 session。旧单 sid 数据在读取时迁移，原 JWT 有效期仍限制实际可用时间；服务端在加载、校验、登录及每分钟自然清理时删除过期记录。

登录或建立真人首页/游戏 Socket 时，只撤销同账号其他 sid 的活动连接所对应的 session。没有活动连接的设备 session 保留；同 sid 首页/游戏标签及普通重连不会被当作另一设备。旧活动端先收到 `force_logout`（`reason: new-login`）再断开，停止重连并整页刷新；已撤销 sid 的 API 401、握手拒绝与下次页面加载兜底，避免旧页反踢循环。Bot 不参与真人 session 活动互斥。

`pnpm run test:session-takeover` 包含存储迁移/七天过期/定向退出/封禁单测，以及真实 HTTP 与双 Chromium context：关页保留、重新打开、跨 sid 首页/游戏冲突、两旧页实际导航、旧 cookie 401、新端 200、同 sid 重连与 logout 隔离。验证码服务在专项测试中固定通过，登录/会话/socket/页面均为真实实现；纳入 `pnpm test`。

### 登录后修改密码

本人个人主页的「修改密码」卡片要求当前密码、新密码和确认新密码。新密码沿用注册时的 6–72 位规则，并且不能与当前密码相同。`POST /api/auth/change-password` 只从当前登录会话识别账号。修改成功后保留当前 sid，撤销同账号其它 session 并断开对应活动 Socket。改密前通过的旧密码校验在改密后无法创建会话。构建后运行 `pnpm run test:account-password-change` 可验证接口、会话和 Chromium 页面行为。

## 回放与首屏加载动画

未知回放大小时，加载条从轨道左侧进入，向右横贯后离开并循环；已知大小时左缘固定，按百分比向右增长，下载结束显示 100%。CDN 首屏样式准备期间显示 CSS 旋转圆环和「Roka 加载中…」，样式就绪后一起移除。减少动态效果模式使用静态指示。

`pnpm run test:replay-loading-ui`（纳入 `pnpm test`，需先构建）使用真实 Chromium，在 1440/390 视口测量 0/25/75/100% 几何位置、单周期动画相位、状态切换、首屏旋转和移除、布局溢出与脚本错误。先运行 `pnpm exec playwright install chromium` 准备浏览器；可用 `ROKA_PLAYWRIGHT_MODULE` / `CHROMIUM_PATH` 指定浏览器依赖，`ROKA_LOADING_OUTPUT=<仓库外目录>` 导出测量 JSON。

`pnpm run test:replay-mobile`（纳入 `pnpm test`，需先构建）在 Chromium 中加载真实回放页面与测试回放，验证窄屏与旋转布局、连续触摸操作、图表拖动与取消、地图平移与双指缩放，以及桌面布局和部署横幅避让。浏览器配置与回放加载测试相同。

`pnpm run test:swamp-background`（纳入 `pnpm test`，无需构建）在桌面和手机视口加载真实棋盘样式，检查中性沼泽、空地及玩家沼泽的底色，并确保沼泽本身没有阴影或滤镜。浏览器配置与回放加载测试相同；可用 `ROKA_SWAMP_OUTPUT=<仓库外目录>` 导出棋盘截图。
