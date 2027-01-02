# TestHub 多机回归

TestHub 运行在 AnZhi，只做调度、分发和结果存储。三台测试机运行同一份轻量 TestAgent（即 TestClient，源码与入口 `test-hub/testagent/agent.mjs`，安装解包后为 `test-hub/testagent/agent.mjs`；`progress.mjs` 同目录，共享的 `checkout.mjs`/`socket.mjs` 在 `test-hub/` 下）。调度、权重分配、估时、标签与 CPU 预算闭环全部在 Hub（`test-hub/`），TestAgent 只负责报健康、领任务、跑子进程、回报结果/证据并自动上报错误日志。机器名称只用于识别和报告。服务端持有唯一调度账本。客户端获取精确提交、执行受管测试并汇报结果。测试平台与游戏服务相互独立。

[TestHub 公网入口](https://star-test.example.invalid/) 使用独立域名根路径（**不带 `/testhub` 前缀**），Nginx 将该域名的请求（含 `/v1/agent/io` WebSocket 升级）直接反代到 AnZhi Hub `127.0.0.1:17471`，与游戏站 `https://ci.example.invalid:666/` 分离（不再共用同源前缀，也不受游戏根路径 Service Worker 影响；旧地址 `https://ci.example.invalid:666/testhub` 已停用不可达）。看板需要只读凭据；配置了 Dashboard 任务的主控机可直接访问 [本机看板](http://127.0.0.1:17472/)。管理接口需要 adminToken（看板弹框内输入、仅存浏览器内存；本地 Dashboard 的只读 viewer 代转不代写设置）。客户端（TestAgent `agent.json`、CLI `~/.testhub/cli.json`）的 `url` 统一配置为 `https://star-test.example.invalid`。正常运行无需客户端直连 SSH 或 Git 源站。

[远程 Shell 需求记录](SHELL-REQUIREMENTS.md) 已暂停，未实现或部署。

## 统一入口、调度收口与调用方 API（先看这里）

**TestHub server 负责全部调度逻辑与测试时间预估，调用方都是轻量 API。** 本地主模型调用 TestHub 只有一个通用入口、一套 HTTP API（触发任务、预估时间、查询状态、长轮询实时通知、结果、重跑），完整参数、响应字段、错误日志与示例见 **[TestHub 统一 API 文档](API.md)**。

- **统一提交与重跑**：`POST /v1/jobs`（CLI `node test-hub/cli.mjs submit --repo xiaowang --branch <b> --test <f> ...`）。重跑同一接口传 `retryFailedFrom`（CLI `--retry-failed-from <原批uuid>`），自动收集原批 `failed`/`blocked`/`cancelled` 单元（动态视觉只带失败分片）。入参只接受可选 `prefer: 'ga'|'physical'`（`physical`：物理池在线即全部排物理池，物理池全离线才回退 GA；`ga`：GA 权重 ×4 倾向）与 `--suite full`（服务端枚举分支全部测试文件，不受 `--test` ≤512 上限约束），拒绝 `cloudEligible`、`requireLabels` 等选池参数。
- **按权重在物理机与 GA 间分配（`test-hub/dispatch-policy.mjs`）**：物理机单机 `weight` 默认 **5**（池权重 = 在线且启用物理机 `weight` 之和），GA `weight` 默认 **100**（`weight: 0` 表示不按权重派 GA）。可上 GA 的单元按平滑加权轮询在两池分配；`prefer` 把偏好侧正基础权重乘以 `4`（不改变必须性；偏好侧权重 0 或未配置 token 时自动落到另一侧可用池）。**恒走物理机的固有项**：FPS/性能测试（且排除虚拟显卡节点）、物理摄像头专项 E2E（文件名含 `camera`/`selfie` 的 `.spec`）、动态视觉分片、固定 token（`@docs`/`@game-build` 等）与非 `xiaowang` profile。
- **GA 调度由服务端内部完成**：Hub 把分到 GA 的文件按 `suite` 切块，后台单向调 GitHub `workflow_dispatch`（公开仓 `RockyLOMO/edge-node-kit` 的 `test.yml`，`strategy.max-parallel: 20` 为 GitHub 托管 Linux 硬顶；Hub GA `maxParallel` 默认 **5**、**1..20** 可配，单 run matrix `shards = min(maxParallel, 文件数)` 决定实际并发分片数；同 `ref` `concurrency.group` 排队不取消，Hub 触发侧串行闸门防 pending 顶替），关联 run 并读 Job 日志 `XW_HOST_CHUNK`/`XW_RESULT_CHUNK` 回收硬件与逐文件结果。`workflow_dispatch` 与关联过程全部在 Hub 后台异步执行，`submit` 立即返回统一批次摘要（GA 单元初始为 `pending`）。触发侧串行闸门只暂缓「仍在 `ghCiReader` 缓存且触发 15 分钟内未拿到并发锁」的排队 run（已回收并清出缓存、或排队超 15 分钟的旧 `linked` run 不阻塞新触发；`run` 掉出缓存但 SQLite 已有成绩行时按真实成绩投影，批次不永远卡 `queued`）。`workflow_dispatch` 响应前先把状态与触发时间落盘，避免进程重启重复触发；关联 run 后该 run 写入 SQLite 的 `job_id` 归属统一批次，被钉住的 run 不会被挤出跟踪列表。
- **统一 Git/Bash/GNU tar 工具链与镜像基线**：Windows TestAgent 与 Hub 由 `toolchain.mjs` 自动安装并激活官方 `PortableGit 2.56.1.2`（SHA256 钉死校验，优先经 Hub `/v1/toolchain/windows-git` agent 鉴权分发，回退 GitHub 官方源，再回退本机 PATH），TestHub 的 git 子进程与测试子进程 `PATH` 统一走该工具链，不为机器本地 bsdtar、WSL bash 或缺失 bash 写兼容分叉；GA `test.yml` 固定 `runs-on: ubuntu-24.04`。
- **公开仓 GA 不连私服**：GA job 只 checkout 公开仓自身分支代码跑测试（`checkout_ref` 指向 Hub 按提交精确 SHA 生成、经 `test-hub/scripts/sync-public-mirror.mjs` 同一白名单 + 脱敏 + 秘密扫描门禁推送的 `dispatch/<sha>` 分支，`workflow_dispatch` 的 `ref` 仍固定为公开仓 `main`），绝不连接 TestHub、不带私服域名或 token；`main` 的基线发布同样只经 `sync-public-mirror.mjs`。分支代码与音频准备全部收口在 Hub 服务端（`ga-workspace-sync.mjs`），调用方无需关心公开镜像 `main`。`test.yml` 显式 `files` 触发时严格匹配：单测仅收 `game-client/tests/unit/`、`game-server/tests/` 的 `.test.ts`，某套件无匹配文件则跳过而不回退全量，显式文件按 `shards` 切非空分片。
- **对调用方统一数据结构**：物理机与 GA 的单元在 `units[]` 里字段完全一致（`unitId`/`kind`/`file`/`files`/`state`/`error`/`durationMs`/`machineId`/`machineKind`/`cpuModel`/`cpus`/`memTotalMb`/`gpuModel`/`progress`/`traceId`）。GA 失败（含断言错误与 `prepare` 阻塞原因）直接体现在 `error` 与 `state` 中。**摘要与单元绝不暴露 GitHub URL、runId、token 或连接信息。**
- **旧入口已删除（404 / 报错）**：`POST /v1/gh-ci/runs`、`GET /v1/gh-ci/status`、`GET /v1/gh-dispatch/status` 返回 404；CLI `gh-trigger`、`gh-status` 及 `--cloud-eligible`、`--require-label` 已删除；看板「在 GA 运行」弹框已移除；`test-hub/gh-dispatch.mjs`、`gh-runs.mjs`、`testagent/run-cloud.mjs` 已删除。

## 机器两类抽象（物理机 / GA）与看板管理设置

- **Socket.IO 唯一控制通道（仅物理机 TestAgent ↔ Hub）**：`health`/`pull`/`accept`/`started`/`renew`/`done` 六个控制操作只通过 Socket.IO 传输（Engine.IO 路径 `/v1/agent/io`，客户端 `socket.mjs` `createSocket` 按 `config.url` 的路径前缀拼接 `${prefix}/v1/agent/io`：新公网域名根路径前缀为空即 `/v1/agent/io`，与 Hub 服务端 `path` `/v1/agent/io` 一致；仅 `http://127.0.0.1:<port>/<自定义前缀>` 内网调试场景才带前缀，`transports: ['websocket']`），统一经 `test-hub/socket.mjs` 封装（`agent-protocol.mjs` 定义事件与 ACK 外壳）。六个 HTTP POST 控制入口已删除（返回 404）。HTTPS 通道保留：证据上传 `/v1/agent/evidence`、bundle 下载 `/v1/bundle/`、物理机共享音频按需接口 `/v1/assets/*`，以及错误日志上报 `/v1/agent/error-log`（需 agent Bearer 凭据）。
- **机器两类展示与 AnZhi 纯展示卡**：
  - **AnZhi Server（纯展示，排物理机第一位）**：看板物理机网格第一张卡展示 AnZhi 宿主机自身状况（`/api/status`、`/v1/viewer-status` 的顶层 `anzhiServer` 字段：`displayOnly: true`，CPU 使用率与型号、可用/总内存、D 盘存储 `diskDrive`/`diskFreeBytes`/`diskTotalBytes` 剩余/总量、Hub 版本）。它只是排版放在第一位，不进 `nodes` 数组、不计入物理机数量/容量/权重、不参与派单，也没有设置/启停按钮。
  - **物理机**：`/v1/nodes` 与 `/api/status` 节点带 `machineKind: 'physical'`、`cpus`（逻辑线程数）、`cpuModel`（CPU 型号，TestAgent 随 health 上报，Hub 清洗去控制字符截断 160 字）、`weight`（池间分配权重，默认 5）、`gpu: { model, kind }`（`kind` 为 `discrete` 独显 / `integrated` 集显 / `virtual` 虚拟显卡 / `unknown`）与 `camera: { model, kind, count, interactive }`（`kind` 为 `physical` 物理摄像头 / `virtual` 虚拟摄像头 / `none` 无；排除 RDP 重定向总线与扫描仪，虚拟摄像头单独归类为 `virtual`；`interactive` 表示 Agent 进程是否在非 Session 0 的交互会话）。节点卡片显示 CPU 型号与线程数、GPU 型号与分类徽标、摄像头行、延迟（`latencyMs`：TestAgent 每 4s 心跳往返采样，Hub 取最近 10 次平均，仅参考）、备注名（始终以 `machineId` 为主键）与操作按钮（批次内筛选、测试记录、设置）。看板顶部连接状态旁显示浏览者浏览器到 Hub 的平均延迟（每次刷新探测 `GET /healthz`，最近 10 次平均，仅参考）。TestAgent 空闲为省电轻载：health 每 4s 一次（`os.cpus()` 差值零外部采样）、磁盘 `statfs` 30s 缓存、摄像头每 60s 后台异步刷新缓存、pull 空转间隔 1.5s。
  - **GA（GitHub Actions 原生公开 CI）**：GA 区展示 `githubCi` 快照（`test-hub/gh-ci-runs.mjs`）与权重配置：当前 GA `weight`（默认 100）、公开仓与 workflow/ref、最近实测硬件行（`githubCi.hostSummary` 的 CPU 型号、线程数、内存、GPU）。GA 执行的实时单元与终态结果并入对应统一批次卡与 `units`。
- **设置弹框（可编辑，管理令牌只存内存）**：
  - 物理机「设置」弹框：编辑备注（`POST /v1/nodes/:id/remark`，去控制字符最长 32 字）、权重 `weight`（整数 ≥1，默认 5）、启停与 delivery（`POST /v1/nodes/:id/policy`）、标签增删与「启用物理机多实例并发」勾选框（与 `multi-instance` 标签双向同步，走 `POST /v1/nodes/:id/labels`）。**CPU 预算按机器维度在本机「设置」中设置**（`targetPercent`/`hardCapPercent`/`maxInstances` 及高级 `deadbandPercent`/`minExpandIntervalMs`/`minFreeMemMbPerInstance`），通过 `POST /v1/nodes/:id/policy` 的 `cpuBudget` 字段（部分键增量合并，传 `null` 清除本机覆盖恢复默认）持久化到 `node-policy.json`；`/v1/nodes` 返回 `cpuBudget`（生效值）与 `cpuBudgetCustom`（本机覆盖）。**全局仅保留默认预算值，看板不再提供全局「多实例预算」弹框**（后端 `GET/POST /v1/cpu-budget` 仍保留给 CLI/脚本）。**本机跑测试目录也在本机「设置」中覆盖**：「本机跑测试目录」输入框通过 `POST /v1/nodes/:id/policy` 的 `workDir` 字段（绝对路径字符串覆盖；`null` 或空串清除覆盖恢复跟随全局默认，经 `validateWorkDirInput` 校验）持久化到 `node-policy.json`；`/v1/nodes` 与 `/api/status` 返回 `workDirCustom`（本机覆盖值，未设为 `null`）、`workDirDefault`（当前全局默认目录）及 TestAgent 实际回报的 `workDir`，节点卡在覆盖时显示「目录（本机）：…」。`AnZhi Server` 纯展示卡不弹设置框。
  - GA 区只有 **「GA 设置」弹框**（`openGaPoolSettings`）：编辑 `weight`（0..100000，默认 100）、`maxParallel`（1..20，默认 5）、`owner`/`repo`（默认 `RockyLOMO/edge-node-kit`）/`workflowId`（默认 `test.yml`）/`ref`（默认 `main`），走 `GET`/`POST /v1/ga-config`（落盘 `<data>/ga-config.json` 热生效，后端只接受这 6 个键）。**没有「在 GA 运行」弹框**，看板与 API 都不提供手动直触 GA 的按钮/接口。
  - 安全收口（由架构测试 DASH 守卫强制）：看板无 `<form>`/WebSocket/SSE/localStorage/sessionStorage；全文 `'POST'` 字面量只允许在两处各出现 1 次：管理设置统一入口 `settingsWrite(path, body)`（先经 `SETTINGS_WRITE_PATH_RE` 白名单正则校验路径，Bearer token 来自页面内存变量 `adminTokenMemory`）和页面错误自动上报 `reportPageError`（固定端点常量 `ERROR_REPORT_ENDPOINT = './v1/error-logs'`，不带 `adminToken`）。另有 `tsc --checkJs` TS2304/TS2552/TDZ 未声明标识符门禁。管理令牌绝不写浏览器存储；本地 `viewer.mjs` 对设置写要求调用方自带 Bearer token 原样转发、对 `/v1/error-logs` 免 token 转发，并代理 `/api/status`、`/api/runs`、`/api/batches` 读请求。
- **顶部部署状态板块与 Hub 版本**：看板顶部「部署状态」有三张卡：`game-server`（正式，`Game Server（含前端）`）、`game-server-dev`（dev 服，`Game Server Dev（dev 服）`）与 `test-hub`（`Test Hub`）。上半部恒定展示最近一次 workflow run（`deploy-game.yml` / `deploy-game-dev.yml` / `deploy-test-hub.yml`）的状态徽标、时间（`push` 时即触发分支）旁的蓝色「分支：`<branch>`」胶囊（优先取 `branch`：新版 dev 部署 `run-name` 为 `Deploy game dev (<目标分支>)`，`deploy-status.mjs` 从 `display_title` 解析出 `branch` 目标分支；其它/旧 run 回退 `head_branch`。悬停提示列出目标分支、触发 ref 与 `event` 触发方式）、`workflow #runNumber` 与 GitHub 外链（最近一次即使失败或进行中也不隐藏）；下半部三张卡统一排版为「当前版本（短 12 位 SHA）+ 时间」：Test Hub 取 Hub 自身 `hubInfo.version` 与 `deployedAt`；Game Server 正式/dev 分别由两个 `createGameReleaseReader` 实例读同机 `http://127.0.0.1:4180/release.json`（`inputConfig.gameReleaseUrl` / `GAME_RELEASE_URL` 覆盖，`gameRelease` 字段）与 `http://127.0.0.1:4181/release.json`（`inputConfig.gameDevReleaseUrl` / `DEV_GAME_RELEASE_URL` 覆盖，`gameDevRelease` 字段，30s TTL 懒刷新，使用独立 `fetch`/`deps.gameReleaseFetchImpl`（dev 另支持 `deps.gameDevReleaseFetchImpl`，缺省回退 `gameReleaseFetchImpl`），不占 GitHub API `deps.fetchImpl`）得到实际运行版本，并匹配 `lastSuccess`（或最近一次成功 run）`head_sha` 得出部署完成时间（`lastSuccess` 额外带 `headBranch`，SHA 匹配时「当前版本」悬停提示也带上分支名）；若手动用 `source_branch` 指定其它源分支部署（如把 `main` 或 `feat/*` 发到 dev），workflow 的 `head_sha` 是触发分支 `dev` 的 SHA，与实际部署提交不同，此时「当前版本」仍以同机 `release.json` 探测到的真实运行版本为准，「时间」显示 `—` 并在悬停提示说明原因。桌面宽屏三卡一行（3 列），≤1180px 两列，≤980px 单列。数据来自 `deploy-status.mjs`（ETag/304、TTL 与失败退避，快照不含 GitHub token）。公开只读 `GET /version` 返回 `{ ok, version, deployedAt, startedAt }`（`version` 来自部署包内 `build-info.json` 的 commit SHA；`/healthz` 保持 `{ ok: true }` 不变）。
- **统一批次抽象与执行记录（物理机与 GA 同为抽象执行节点，已合并搜索）**：
  - **提交批次只有一个统一批号 `id`**：调用方 `POST /v1/jobs` 得到的 `id` 下同时承载分到物理机的单元与分到 GA 的单元（单任务也是一个批次，`source: 'testhub'`，标题「统一测试批次」）。`GET /v1/jobs/<id>` 与 `watch`/`wait` 把两边单元合并为同构 `units[]` 并统一汇总 `counts`/`status`。未归属任何 Hub 统一批次的公开仓原生 CI run（例如公开仓 push 自动触发的 run）仍以 `ghci:<runId>`、`source: 'ga-ci'` 作为历史/外部批次展示。
  - 查询接口 `GET /api/batches`（viewer Basic）与 `GET /v1/batches`（admin），支持 `machineKind`（`physical`/`ga`，按批次实际包含的物理 / GA 单元过滤，混合批次两边均命中）、`machine`、`status`、`kind`、`q` 与 `limit`/`offset`：合并账本统一批次（`listSummaries()` / `readSummary(id)`）、SQLite `unit_runs` 按 `job_id` 聚合的历史批次与 `githubCi.runs` 中未归属的 run；已归属统一批次的 runId 在 `nodes` 中合并执行硬件（含 GA runner 的 CPU/内存/GPU），不再单独生成重复 `ghci:` 卡。已关联 GA run 若落在 `ghci:` SQL 缓存键中也会被 `ownerMapForRuns()` 过滤掉。GA 派生单元自规划起 `machineKind='ga'`（未关联 `runId` 时 `machineId` 为 `null`），统一摘要透出可选 `prefer`。
  - 看板批次列表卡片（`#batch-list`）左上先显示执行池标签（`物理机` / `GA` / `物理机+GA`），底部显示 `创建时间 yyyy-MM-dd HH:mm:ss` 并紧跟 `耗时：...`；全站耗时标签统一为「耗时」（详情 KPI 副行与列表卡片共用 `batchElapsedText` / `jobElapsedSpanMs`，不再出现「已历时」「执行耗时」）。
  - 查询与搜索：`q` 支持按批号/标题/分支/节点/机器 CPU 关键字及 `searchBatchIdsByKeyword(q)` 文件名/错误文本命中批次检索。批次明细接口 `GET /api/runs` / `GET /v1/runs` 支持 `batch=<batchId>` 参数返回该批已落库文件 + 实时在跑/GA 单元记录。
  - `unit_runs`（30 天保留）同构存储：物理终态写账本单元，GA 完成 Job 由 `gh-ci-runs.mjs` 写（`machine_id='ga-ci'`、`run_key='ghci:<runId>:<jobId>:<file>'` 幂等 upsert），入库前经 `ci-summary.mjs` `sanitizeResultSummary` 白名单清洗；Hub 把 GA run 关联到统一批次时调 `history.reassignGaRunJob(runId, jobId)` 改写归属 `job_id`。
- **FPS / 帧率渲染性能测试只走有显卡物理机（`test-hub/gpu-perf.mjs`）**：识别文件名为 `*fps*` 的 `.test/.spec`，或浏览器 `.spec` 性能测试（文件名含 `performance`，如 `drag-performance` / `town-performance`；`doc43Performance.test.ts` 这类纯 CPU 算法单测不算）。调度上硬排除 GA（`gaSuiteForItem` 返回 `null`、`isFpsAllowedMachine` 拒绝 `ga-ci`）与虚拟显卡节点（`gpu.kind==='virtual'`），`prefer: 'ga'` 也不改变这一规则；物理侧软优先独显（`discrete`），独显高负载时其它非虚拟显卡物理机自然兜底。
- **摄像头专项测试走物理机并优先有摄像头的机器（`test-hub/camera.mjs`、`test-hub/testagent/camera-info.mjs`）**：识别 `.spec` 且文件名含 `camera`/`selfie` 的 `game-e2e` 单元（`cameraBooth.test.ts` 等单测不算），以 `exclusive` 独占物理机运行（防两台浏览器抢同一颗摄像头），`gaSuiteForItem` 恒返回 `null` 不进 GA。TestAgent 通过 `detectCameraInfo()` 探测摄像头并以 `camera` 字段随 health 上报（也可在 Hub 给节点手动加 `camera` 标签视为有摄像头）。Hub 在 `estimateOf` 里按 F 完成时间软优先：交互会话且有物理摄像头的机器（或带 `camera` 标签的机器）权重最高（×1），Session 0（S4U）摄像头机器次之（×2.5），无摄像头物理机器再次（×4）——**优先非硬排除**，有摄像头机器离线时其它物理机仍可兜底，绝不硬卡或误报 `blocked`。要让 Windows 节点的 TestAgent 真正用到物理摄像头，节点需切到交互会话模式（`activate.ps1 -Role Agent -AgentLogonType Interactive`），S4U Session 0 下浏览器受会话隔离限制打不开摄像头。回归测试：`test-hub/tests/testhub-camera.test.mjs`。

## 测试入口收口与 GA 原生 CI 细节

- **测试执行位置与估时收口**：测试时间预估只在 Hub server 上做（`POST /v1/estimates` / `node test-hub/cli.mjs estimate`），本地不再执行任何测试时间估时。AI Agent 的所有测试套件一律走 TestHub，不在本机跑套件（也不转本机 `verify:job` 规避）；`requiresUserConfirmation=true`（`estimatedHubSeconds > 1800`，TestHub 执行预估超过 30 分钟）**必须先询问用户是否执行**后再提交（`run` 加 `--yes`）。`command.mjs` / `npm run verify` 只供人类手动调试与 TestAgent / GA 执行端内部使用。SSH 分发 `tools/xw-remote` 已删除，`npm run verify` 只做本机验证（`distribute.mjs` 只做范围计划/testAdvice，执行交给本机 `runner.mjs`）。
- **公开仓 CI 工作流（`test-hub/runner/test.yml` → 同步为公开仓 `.github/workflows/test.yml`）**：
  - `permissions: contents: read`，第三方 action 全部 pin commit SHA（`actions/checkout` v4.2.2、`actions/setup-node` v4.4.0、`actions/cache` v5.1.0），`push` 默认跑 `unit`，`workflow_dispatch` 可跑 `unit/playwright/game-unit/server-unit/test-hub/all`。
  - 并发与分片：`strategy.max-parallel: 20`（GitHub 托管 Linux 并发硬顶），实际矩阵并发由 Hub `maxParallel`（默认 **5**，范围 **1..20** 可配）经 `shards` 输入控制（`shards = min(maxParallel, 文件数)`）；`unit` 未指定文件时自动轮询切成 `game-unit` 4 片、`server-unit` 2 片、`test-hub` 2 片（避免单个巨型 job 成为长板）；`playwright` 用 Playwright 原生 `--shard=i/N`（`shards` 1..32，GitHub Matrix 单 run 上限 256 个 job）。**多 E2E 分片共享一次构建**：当套件含 `playwright`（`prepare` 输出 `needs_e2e=true`）时先由 `game-build` job 以 `XW_CI_SHARED_AUDIO=1` 跑一次 `command.mjs game-build`，拆掉 `dist/assets/audio` 软链并校验体积（<150MiB）后把 `dist` 与 `dist-lab` 打成 `game-e2e-dist` artifact（`retention-days: 1`）；各 Playwright 分片下载该 artifact、把 `dist/assets/audio` 链接回本机已恢复的音频缓存目录，并设 `XW_TESTHUB_SKIP_BUILD=1` 经 `command.mjs game-e2e` 只跑 Playwright 不再重复构建；纯单测套件 `game-build` 跳过且 `run` 的 `if: ${{ !failure() && !cancelled() }}` 不受影响。Playwright 用 `E2E_CHANNEL=bundled` 与 `E2E_TIMEOUT_SCALE=2` 及 `node node_modules/playwright/cli.js install --with-deps chromium chromium-headless-shell` 安装锁定浏览器。所有套件经项目受管入口（`command.mjs` / `npm test` 委托 `command.mjs`）经 `runGuarded` 管理子进程树执行（默认 `--maxWorkers=2` 与 `quarantine.json` 隔离过滤由 `commands.mjs` 单源注入），跑在 GitHub 官方 runner 本地，绝不回连私服。
  - 音频（静态共享资源）不进公开 git（避免 450MB 克隆和 LFS 1GB/月流量耗尽），也不让 GA 从私服 Hub 拉（不合规）。音频按 `.ci-audio-pack.json` 的 `packHash` 做 `actions/cache` key，缓存 miss 才从**本公开仓自己的 GitHub Release** `assets-audio`（`audio-pack.tar.gz`）CDN 下载一次并 `if: always()` 写回缓存。`game-unit` 与 Playwright job 恢复音频（有单测 `existsSync` 校验语音文件存在），`server-unit` 与 `test-hub` job 不恢复音频。
- **日志回执规范（`test-hub/ci-summary.mjs`）**：`formatMarkerLines(marker, obj)` 把 JSON 转 base64 按 2400 字符切成 `XW_<marker>_CHUNK i/total <piece>`；`parseMarkerChunks` 容忍 GitHub 时间戳前缀与 ANSI 码重组。`dual-test-reporter.mjs` 同时实现 Playwright 与 Vitest reporter 接口（按文件聚合并去重重试），`node-test-reporter.mjs` 以 Node `node --test --test-reporter` 异步生成器协议输出同构结果，两者都只向 stdout 打印 `XW_HOST` / `XW_RESULT` 分块与可读 `[ci-summary]` 行，**绝不发网络请求**。

## 物理机共享音频与构建加速

- **痛点**：仓库受控文件里 95% 以上是音频（`game-client/public/assets/audio` 约 21,566 个 mp3 / 416MB），原先每个 slot 任务结束删整个工作区，下一任务 `git checkout` 重写 2 万多个小文件；`vite build` 又把它们原样复制一份进 `dist`（约 450MB）。
- **Hub 按需接口**：`GET /v1/assets/audio-manifest?repo=xiaowang&sha=<40hex>`（`git ls-tree -r -l -z` 生成相对路径、字节数与 git blob sha1，按 commit 内存缓存 + single-flight）、`GET /v1/assets/audio-blob?repo=...&sha=...&oid=...`（`git cat-file blob` 单文件兜底）与 `POST /v1/assets/audio-pack`（body `{ repo, sha, oids }` 每批 ≤256 个白名单 blob，Hub 用一次持久 `git cat-file --batch` 流式输出二进制帧流，避免 2 万多次 HTTP 与 `git.exe` 进程创建；客户端断连即杀子进程）。均 `requireAgent` 且要求 `agentHasAssignment`（本机该 SHA 有 `running` 授权）；TestAgent 优先走批量帧流，遇 404/405（旧 Hub）或单批断流自动回退逐 blob 补齐，接口完全不可用时回退普通全量检出。
- **TestAgent 共享缓存（`test-hub/testagent/shared-audio.mjs`）**：存在 `<config.dir>/shared-assets/` 下（整机一份）：
  - `blobs/<gitBlobSha1>`：不可变内容寻址文件，流式写入临时文件并校验字节数与 `git hash-object` 同规则的 sha1（`blob <size>\0` 前缀）后才原子 rename，坏数据绝不入库；
  - `trees/<commitSha>/<relPath>`：指向 `blobs/` 的硬链接目录树（零额外磁盘占用，跨 commit 共享相同 blob）；在临时目录拼好完整树再原子切换，多个并发 slot 在同一进程内串行同步、只下载缺失 blob（平时增量为 0 下载）。
  - `prepare({ ..., audioTreeDir })` 在检出前写 `.git/info/sparse-checkout`（`/*` + 排除 `!/game-client/public/assets/audio/`，非 cone 模式），git 完全跳过 2 万多个音频写盘，检出的 `game-client/public/assets/audio` 建成指向共享树的 junction；`cleanupSlotCheckout` 显式先拆链接再删 slot，绝不伤共享缓存。
- **构建期免复制音频**：TestAgent（含预热池 `warm-servers.mjs`）跑构建时自动带 `XW_CI_SHARED_AUDIO=1`，`game-client/vite.config.ts` 此时 `copyPublicDir: false` 并在 `closeBundle` 复制非音频 `public/` 文件 + 把 `dist/assets/audio` 做成指向 `public/assets/audio` 的链接；随后 `build-sw.mjs` 透过链接照常读取音频计算 `audioVersion`。生产与本地默认构建不设该变量，行为完全不变。

## TraceId（72 号轻量链路关联）与错误日志自动上报

`test-hub/trace-context.mjs` 与 `game-server/src/trace-context.ts` 同契约：16/32 位十六进制（非全零）合法化、`AsyncLocalStorage` 隔离、`traceLogPrefix()`。`cli.mjs` 每次命令生成一个 traceId，其全部 HTTP 请求与 TestAgent HTTP 请求带 `x-b3-traceid`（Hub 所有 HTTP 响应头也回写 `x-b3-traceid`，错误 JSON 与 `compactSummary` 含 `traceId`）；`socket.mjs` 客户端 `call` 在 wire 包装加 `traceId`（原 body 不可变、不放宽 256 KiB 包上限与字符串长度校验），Hub `attachSocket` 门禁校验后剥离 `traceId` 并在 `runWithTrace` 内执行。Hub 在 HTTP 非 2xx（非 `/healthz`）和 `accept`/`started`/`done` 与异常时打单行安全 `[traceId=...]` 日志（不含 query/token/body）；`handleAgent` 同时把当前执行 `traceId` 记入 `unitTraceMap`，使 `GET /v1/jobs/<id>` 的 `units[].traceId` 与该物理单元在 TestAgent 上 accept/started/done 的 traceId 完全一致；`summary.traceId` 记录批次提交时的 traceId。TestAgent 在 `runWithTrace` 内执行单元并在 `writeLog` 加前缀（重连补发 health 用独立新 ID，不与用户单元串）。查问题时取响应头 `x-b3-traceid` 或 `units[].traceId` 搜 Hub/Agent/服务端日志与下方错误 JSONL 即可。

### 错误日志自动上报（复用 game 同一套实现，只保留 24h）

- **共享底层（禁止复制第二套）**：栈帧提取 `extractStackFrames` 与限流器 `createClientErrorLimiter` 唯一实现位于 `shared/gm/client-error-core.mjs`（类型声明同目录 `.d.mts`），game 前端 `clientErrors.ts`、game 服务端 `gm/clientError.ts`、TestHub `error-log.mjs` 与看板 `dashboard.js`（动态 import `./client-error-core.mjs`）全部直接复用。TestHub 的查询同样复用 `scripts/diagnostics.mjs`（`classifyRecord` 把 `event === 'testhub_error'` 归为 `server_error`）。
- **模块 `test-hub/error-log.mjs`（Hub 与 TestAgent 共用）**：写入 Pino 同构 JSONL（`time` ISO、`level: 50`、`event: 'testhub_error'`、`traceId`、`source`、`stage`、`code`、`machineId`、`unitId`、`msg`、`err: { message, stack }`），按 UTC 小时切分文件 `<dir>/logs/testhub-error-YYYY-MM-DD-HH.jsonl`。15 秒按 `(stage, code, msg)` 去重、脱敏 Bearer 与已知 token、限流；**严格只保留 24 小时**：每次跨小时首次写入时删除所有文件小时早于 `now - 24h` 的日志文件（与账本 30 天保留期分开）。
- **自动触发点**：
  - TestAgent（`test-hub/testagent/agent.mjs`）：`prepare` 失败、`command-prepare` 失败、测试非零退出（`stage: 'test-failed'`）、`offer` 未捕获异常、Socket 通道异常均自动写本机 JSONL 并经 `POST /v1/agent/error-log`（Bearer agent token、带 `x-b3-traceid`、8s 超时、失败静默）上传 Hub。Hub 端 `ingestFromAgent` 用鉴权 `machineId` 强制覆盖上报的 `machineId`。
  - 看板页面（`dashboard.js` 的 `reportPageError`）：`window` `error`/`unhandledrejection` 与 `poll()` 异常自动上报 `./v1/error-logs`（30s 去重、10 次/分钟前端自限；服务端 `ingestFromWeb` 按 IP 6/min、全局 60/min 限流、清洗 URL/query，无需 admin token）。`viewer.mjs` 对该路径免 token 转发，并在转发设置写与错误上报时透传 `x-b3-traceid`。
  - Hub 自身：单元 `done` 非零退出（`hub:unit-failed`）与 HTTP 5xx（`hub:http`）自动记录。
- **一条命令排查**：`npm run --silent diagnostics -- --file <Hub或Agent的dir>/logs --trace-id <traceId> --json`（`--since` 默认 24h，与保留期一致）。

## 部署与升级

- **工作流文件**：`.github/workflows/deploy-game.yml`（原 `deploy-anzhi.yml`，`name: Deploy game`，推 `main` 部署正式 game-server 与前端）、`deploy-game-dev.yml`（原 `deploy-anzhi-dev.yml`，`name: Deploy game dev`，推 `preview` 部署灰度，`paths-ignore`/`concurrency` 保持原样）、`.github/workflows/deploy-test-hub.yml`（`name: Deploy test-hub`，推 `test-hub/**` 等路径触发，部署 Hub 到 AnZhi）。旧 `.github/workflows/testhub-agent.yml` 已删除。
- **Hub GA 部署（`deploy-test-hub.yml`）**：CI 做入口 `node --check` 与 `node --test test-hub/tests/testhub-trace.test.mjs` 冒烟（无需 npm 依赖），写 `test-hub/build-info.json`（`version = GITHUB_SHA`），跑 `python3 test-hub/package.py release/test-hub.tgz`（包含全部依赖闭包与 `build-info.json`）。`deploy/test-hub/upload.py` 沿用 `ANZHI_DEPLOY` SSH 严格 hostKey pin 固定单一路由直连 `endpoint`（已移除关闭的 `6014` 备用回退），上传到 `D:/.runtime/testhub/incoming/<32hex>/app.tgz` 并用 `activate-remote.ps1` 激活：
  - 独占锁与 staging 归属校验、SHA256 校验，解到全新版本目录 `D:/.runtime/testhub/releases/<Version>-<32hex>/test-hub`；
  - 预 import `server.mjs`、`testagent/agent.mjs`、`viewer.mjs`；
  - 只更新计划任务 `XW-TestHub-Hub` 的 Action（保留原 Principal/Triggers/Settings），精确按命令行含 `server.json` + `server.mjs` 停止旧 Hub PID，启动后轮询 `http://127.0.0.1:17471/version` 直到 `.version` 等于本次 SHA；失败自动恢复旧 Action 并重启回滚；成功后安全清理非保留旧版本目录。
- **物理 TestAgent 升级**：Hub 升级不会自动替换各物理机已安装的 TestAgent 文件；给物理机下发新 `agent.mjs` / `checkout.mjs` / `shared-audio.mjs` / `gpu-info.mjs` 时，用新包内容原地覆盖安装目录（如 `D:\.runtime\testhub\app\testhub\`），再以管理员运行该目录下 `activate.ps1 -Role Agent`——它内置排空检查（有测试子进程在跑会拒绝切换）、模块预加载检查并复用原 node.exe 重启 `XW-TestHub-Agent`。音频按需下载需 Hub 先升级到含 `/v1/assets/*` 的版本。

## 多实例标签、CPU 预算与失败诊断（新增）

- **标签门控多实例**：机器默认严格单实例（一次 1 个单元，行为与旧版一致）。只有机器带 `multi-instance` 标签（且 CPU 预算 `enabled: true`）时，Hub 才允许给它同时下发多个单元。标签既可写在节点 `agent.json` 的 `labels` 中上报，也可由管理员在 Hub 侧在线增删（持久化在 `<dir>/machine-labels.json`，重启保留）：
  ```powershell
  node.exe test-hub/cli.mjs labels gj-pc                       # 查看该机标签与并发状态
  node.exe test-hub/cli.mjs labels gj-pc --add multi-instance  # 打多实例标签（Hub 侧立即生效，无需重启）
  node.exe test-hub/cli.mjs labels gj-pc --remove multi-instance
  ```
- **可变更 CPU 预算（全局默认 + 按机器覆盖）**：全局默认配置持久化在 `<dir>/cpu-budget.json`（仅作默认基准，看板无全局修改入口）；每台物理机的独立覆盖存 `node-policy.json` 的 `cpuBudget`（看板该机「设置」弹框或 `POST /v1/nodes/:id/policy` 设置/清除），经 `mergeMachineCpuBudget` 合成该机生效预算后传给 `HubEngine` 的 `cpuBudgetOf(machineId)`，下一次健康上报与拉取即生效，无需重启 Hub 或 Agent。CLI 修改全局默认仍可用：
  ```powershell
  node.exe test-hub/cli.mjs cpu-budget                        # 查看当前预算
  node.exe test-hub/cli.mjs cpu-budget --target-percent 65 --hard-cap-percent 70 --max-instances 3 --deadband-percent 10
  ```
  参数：`enabled`（总开关，默认 `true`；未打标签机器不受多实例影响）、`targetPercent`（默认 65）、`hardCapPercent`（默认 70、上限 70，同时下发给多实例机器共享 CPU 组会话作为 OS 总 CPU 硬顶）、`maxInstances`（默认 3）、`deadbandPercent`（默认 10，目标下沿 = target−deadband）、`minExpandIntervalMs`（默认 15000，两次向上扩路最小间隔）、`minFreeMemMbPerInstance`（默认 2048，内存准入保留）。规则：CPU 低于目标下沿时按间隔平滑补 1 路靠近预算；落在目标区间保持不加；高于目标暂停加路；达到硬顶停领新单（不杀健康在跑任务）。所有多实例单元共享 TestAgent 按 `hardCapPercent` 创建的一个 Windows Job Object CPU 组（`withCpuGroup` 会话，不写本机 `scheduler.json`、不经本机租约排队；子进程经 `XW_TESTHUB_CPU_GROUP` 传入组名、由 `command.mjs` 挂入同一 CPU 组），并使用独立 `slotKey` 检出子目录避免 `game-client/dist` 互踩，任务结束后安全清理该子目录（不触碰种子 `node_modules`）。预算与槽位占满时由 Hub 服务端排队。**独占测量例外**：分到物理机的动态视觉分片（`visual`）、FPS 性能单元与摄像头专项 E2E 单元以 `exclusive` 独占单元调度——独占机只在 `running + reserved = 0` 时启动，独占预留/运行期间其它单元不并入同机，其它机器已有单元在跑时也不并入独占单元（`NO_CAPACITY` 排队等待空闲机，不永久 blocked）；普通单元仍正常多实例叠加（`engine.mjs` `isExclusiveMeasurementUnit`、`API.md` 调度规则）。
- **管理页展示**：节点卡片展示 CPU、执行/预留/空闲槽、内存（可用/总量）、TestAgent 工作目录所在盘剩余空间（例如 D 盘任务只显示 D 盘盘符与空间）、标签与运行状态（离线/已禁用/执行中/空闲可派发等）、物理节点 `TestAgent` 版本（`agentVersion` 前 12 位，自更新同步后显示为 Hub 发布 commit SHA）。展示数据与内存准入（`minFreeMemMbPerInstance`）之外，硬盘空间纯展示不参与任何调度判断。

### 工作目录、临时文件与数据保留清理（默认工作目录 `D:\.runtime\testhub\work`、默认保留 3 天）

- **统一收口原则**：「丢了会影响排查/复用」的数据放**工作目录**（默认 `D:\.runtime\testhub\work`）：测试证据 `evidence/<runId>`、检出 `checkouts/<repo>/...`；「丢了不影响」的**临时文件**放**系统临时目录下的 `testhub` 子目录**（`testhubTempRoot()` = `<系统tmp>/testhub`，幂等不嵌套），TestAgent 子进程的 `TMP`/`TEMP`/`TMPDIR`/`E2E_SCRATCH_ROOT` 统一指向它，不散落系统 tmp 根目录、不写主仓 `game-client/test-results`、不占工作目录证据目录。
- **设置（看板右上角「设置」或 `GET/POST /v1/data-retention`，管理员鉴权）**：字段 `{ retentionDays?: 1..90 整数(默认 3), workDir?: 绝对路径|null(默认 D:\.runtime\testhub\work), runNow?: boolean }`，持久化在 Hub `<dir>/data-retention.json`。**顶部「设置」里的 `workDir` 只是全局默认目录（只传递默认值）**：只下发给在单机「设置」中没有单独覆盖 `workDir` 的 TestAgent；单机的本机目录由 `node-policy.json` 的 `workDir` 覆盖（优先级：**本机覆盖 > 全局默认目录 > 本机 `agent.json` 原有目录**）。Hub 在 `health` ACK 的 `dataRetention.workDir` 中下发合并后的目标值（本机覆盖或全局默认非空则发具体路径；两者都未设时发 `null`，代理保持本地 `agent.json` 目录不动；代理曾应用过覆盖后再收到 `null` 时回退 `directive.defaultWorkDir`）。TestAgent 校验并探测可写后切换新工作目录（供之后新任务使用；正在跑的任务继续用启动时的 `workDirAtStart` 跑完收尾，互不串目录）并写回本机 `agent.json` 的 `dir` 持久化，重启/自更新后保持。
- **Hub 触发 → TestAgent 清理（清理逻辑共用、两边都清）**：Hub 在心跳 ACK 下发 `dataRetention: { days, workDir, defaultWorkDir, epoch, sweepEveryMs }`（`sweepEveryMs` 默认 **24 小时 = 一天一次**）。`retentionDays` 或全局 `workDir` 变更、`runNow: true` 均递增 `epoch`，在线 TestAgent 下一次心跳立即应用工作目录并执行一次清理（单机 `policy.workDir` 覆盖变更只切该机目录、不改全局 `epoch`，避免为单台改目录触发全池清扫）；平时每 24 小时按同策略滚动清理（首次收到指令也执行一次）。TestAgent 通过 `sweepTestDataRootsAsync` 在**独立 Worker 线程**里执行同一个 `sweepTestDataRoots` 清理引擎（内部统一走同一个 `runCleanupCandidates` 安全删除循环；规则只此一份，Worker 只是把同步磁盘遍历/`Atomics.wait` 删除重试移出主进程事件循环，避免杀软/EDR 扫盘阻塞把心跳与 pull 定时器一起饿死。Worker 与超时定时器均 `unref`、默认 5 分钟超时强杀、停机 `signal` 立即终止；测试经 `deps.sweepTestDataRoots` 注入桩时不拉起 Worker）：同时扫描**当前工作目录与默认工作目录**（`evidence` 与 `checkouts` 按保留天数清，`tmp/` 子目录按临时规则清）、**`<系统tmp>/testhub`**（临时规则：holder 已死/无 holder、无活跃引用且过 2h 短保护期即清，不等满 3 天）与**系统 tmp 根下历史 `dreamtown-e2e-*` 孤儿**（同时扫 `TMPDIR`/`TEMP`/`TMP`/`os.tmpdir()` 去重后的根；严格只匹配该前缀且 holder 已死，绝不碰其它目录）。工作目录的 `bundles/` 超期 bundle 缓存也按保留天数一并清理（覆盖 `<sha>` 非 slot 检出、`slot-*` 孤儿检出、`work/evidence` 与 `work/bundles`）。
- **安全边界与 Hub 自清理**：只删普通非软链接子目录，拒绝根/`.git`/跨平台盘符路径；删除复用 `removeTreeWithinRoot`（只 unlink junction/符号链接本身，绝不穿透到种子目录）；在跑任务与热备服务占用目录（含进程 cwd 所在检出）一律跳过。Hub 自身调用同一临时清理函数清理 `<系统tmp>/testhub`，并按同一保留天数清理 `<cfg.dir>/evidence/<unitId>` 非在跑单元与 `<cfg.dir>/bundles/`（含 `<repo>/` 子目录）超期 `.bundle` 缓存；Hub 平时每 **24 小时（一天）**定时自清理，并在启动 20 秒后立即执行一次自清理（部署后无需等满 24 小时即可收掉历史 bundle 与超期证据）。TestAgent 完成后在心跳上报 `dataCleanup`，节点卡与 `/v1/nodes` 可见（卡片 `清理：…` 悬停提示含 24 小时周期说明）。
- **TestAgent 入口判定与首心跳时序（2027-01-01）**：所有入口（`testagent/agent.mjs`、`cli.mjs`、`server.mjs`、`submit-plan.mjs`、`viewer.mjs`）统一用 `test-hub/entry-point.mjs` 的 `isMainModuleEntry` 判断是否直接运行主脚本（先比 `resolve` 绝对路径，不等再比 `realpathSync`，穿透 symlink/junction 目录与 Windows 盘符大小写差异；安装目录位于符号链接下时 `agent.mjs` 不再静默 exit 0、自更新开关 `isMainAgentEntry` 也不再被误关。自更新换文件的 `self-update.ps1` 仍要求任务 Action 包含 `<appRoot>` 真实路径，故符号链接安装目录的任务入口建议写真实路径）。TestAgent 心跳超时 `HEALTH_TIMEOUT_MS = 10_000`（覆盖公网冷启动 Socket.IO 建连与首次 ACK），单次 health 等本地 GPU/摄像头探测缓存上限 `HW_SNAPSHOT_WAIT_MS = 1_500`（慢探测下一轮 4s 心跳从缓存补齐）；启动时先 `await` 首轮 `sendHealth()` 完成再进入 `pull` 主循环（Hub 先经 `health` 登记 `sessionId`，避免首发 `pull` 撞 `STALE_LEASE` 或超时假告警；重连仍走既有 `postApi` `healthGate`）；`scheduleWindowMs` 软分派窗口从拉单循环起点计时（不吞进首轮 health/硬件探测耗时），且循环内各 `pause` 退避不超过剩余窗口（到期即醒、干净退出）；`beginShutdown` 同时中止 `healthAbort` 与 `shutdownController`，在途首轮心跳不拖延停机。
- **公共能力与复用目录（入口判定 / 非阻塞清理 / 首心跳时序）**：

  | 用途 / 关键词 | 源码与符号 | 契约与限制 | 扩展点 | 真实调用方 | 测试 |
  | --- | --- | --- | --- | --- | --- |
  | 主入口脚本判定、symlink/junction 穿透、argv[1] 比较 | `test-hub/entry-point.mjs` `isMainModuleEntry(moduleUrl, entry = process.argv[1])` | 纯函数返回 `boolean`；路径不存在、解析失败或空 entry 返回 `false`，不抛异常；仅依赖 node 内置模块（符合 D4） | 纯参数函数，各入口直接 import，无全局状态 | `testagent/agent.mjs`（`main` 与 `isMainAgentEntry`）、`cli.mjs`、`server.mjs`、`submit-plan.mjs`、`viewer.mjs` | `test-hub/tests/testhub-entry-point.test.mjs`（纯函数 + junction 路径真实子进程回归） |
  | 本机工作目录优先级合并、单机 workDir 覆盖下发 | `test-hub/retention.mjs` `resolveEffectiveWorkDir(machineOverride, globalWorkDir, fallbackDefault = null)` | 纯函数：本机覆盖 > 全局默认 > fallback；`null`/`''`/纯空白视为未设置；不改文件系统 | 纯参数函数 | `server.mjs`（`listNodes` `workDirDefault` 与 `handleAgent` 健康 ACK `dataRetention.workDir`）、`test-hub/AGENTS.md` 与本文档说明 | `test-hub/tests/testhub-retention.test.mjs`（纯函数优先级）、`test-hub/tests/testhub-batches-budget.test.mjs`（HTTP 端到端覆盖/清除/非法拒绝） |
  | 数据保留清理异步隔离、防扫盘阻塞冻结心跳 | `test-hub/retention.mjs` `sweepTestDataRootsAsync(options, { timeoutMs, signal, workerFactory } = {})`（Worker 入口 `test-hub/retention-worker.mjs` 调同一 `sweepTestDataRoots`） | 返回 `Promise<清理统计>`；默认超时 `SWEEP_WORKER_TIMEOUT_MS`（5 分钟）；超时/abort 立即拒绝并终止 Worker；Worker 与定时器均 `unref`；`workerData` 只传纯数据字段，函数与 `AbortSignal` 不进 Worker | 第二参 `timeoutMs`/`signal`/`workerFactory`（仅测试注入）；同步 `sweepTestDataRoots` 保持不变供 Hub 自清理与纯函数单测 | `testagent/agent.mjs` `maybeTriggerDataSweep`（默认 `retentionSweepImpl`） | `test-hub/tests/testhub-retention.test.mjs`（真实 Worker 清理、Worker `Atomics.wait` 期间主循环定时器持续跳动、超时/abort/预 abort 终止 Worker） |
  | TestAgent 首心跳确认会话后再拉单、冷启动建连超时余量 | `test-hub/testagent/agent.mjs` `runAgent`（`startHealth` 返回首轮 Promise，`HEALTH_TIMEOUT_MS = 10_000`） | 首轮 `sendHealth()` 完成（成功或超时失败）后才进 pull 主循环；失败不阻塞后续重试；停机 abort 会同时中断首轮 health | 测试经 `deps.rpc` / `deps.postApi` 注入桩 | `runAgent` 主循环 | `test-hub/tests/testhub-flow-lite.test.mjs`（首个 RPC 为 health、首 pull 在 health 后、超时预算 ≥5s） |

### TestAgent 自动升级（自拉自更新）

Hub 发布新版本后，物理 TestAgent 自动检测、拉取、校验、软排空并自换文件重启，无需人工 SSH 逐台升级：

- **发布包与版本来源**：CI `Deploy test-hub` 在打包前写入 `test-hub/build-info.json`（`version = GITHUB_SHA`）并用 `package.py` 生成唯一发布包 `test-hub.tgz`；`deploy/test-hub/activate-remote.ps1` 校验 SHA-256 后把同一份原版归档另存为 `<Root>/releases/agent-<Version>.tgz`（保留最近 3 个，随旧 release 一起清理）。包内同时包含 `test-hub/`、`tools/`、`shared/`、`game-client/` 源码（`build-info.json` 随之分发到各 TestAgent）。
- **版本发现（复用现有 Socket.IO `health`）**：TestAgent 每 4s 心跳带 `agentVersion`（本地 `test-hub/build-info.json` 的 `version`）；Hub 在 `health` ACK 中附加 `agentRelease: { version, sha256, sizeBytes }`（仅当 Hub 自身版本为 40 位小写 commit SHA 且 `releases/agent-<version>.tgz` 存在时附加；`dev`/`null` 版本绝不向生产 TestAgent 下发升级目标）。控制面 6 个 Socket.IO 事件白名单不变，未新增事件。
- **下载通道（HTTPS 文件通道，同工具链分发先例）**：`GET /v1/agent-release/manifest` 与 `GET /v1/agent-release/package`（支持 `HEAD`），`requireAgent` Bearer 或 admin Bearer 鉴权；包响应带 `content-length`、`x-agent-release-sha256`、`x-agent-release-version`。
- **四阶段安全升级**（实现于 `test-hub/testagent/self-update.mjs`、`agent.mjs` 与 `test-hub/self-update.ps1`）：
  1. **后台预准备（不影响在跑测试）**：本地版本 ≠ Hub `agentRelease.version`（且非冷却中的失败版本）时后台拉包，核验字节数与 SHA-256（同时核对响应头哈希），解包到 `<workDir>/self-update/<version>/stage`（**`prepareAgentUpdate` 先用 `realpathSync` 规范化 `<workDir>/self-update` 真实路径再建版本目录与写包解包**：Windows bsdtar 默认拒绝穿越祖先路径中的符号链接，若 `workDir` 在软链接/junction 下如 `D:\.runtime -> E:\.runtime`，未规范化会报 `Cannot extract through symlink` 导致自更新卡进失败冷却），核对必需文件与包内 `build-info.json.version === 目标 version`，并在 stage 内用 Node 子进程做 `agent.mjs`/`server.mjs` 模块导入预检。任一步失败记日志并冷却 **10 分钟**，期间 Agent 照常拉单跑测试。
  2. **软排空（不硬杀任何测试）**：预检通过后主循环停止调用 `/v1/agent/pull`（Hub 只在 `pull` 回复中派单，因此不再接到新任务；个别在途已返回但未启动的 offer 由 Hub 租约 TTL 自动过期重派）。停止派单与内层是否启动拉到的 offer 共用唯一判据 `isSelfUpdateDraining()`（仅 `ready`/`draining` 为真，`preparing` 后台下载准备期间照常拉单并启动单元，避免首心跳即见新版本时把首单误丢导致空跑交接）。已在跑单元继续执行、`renew` 和上报 `done`，直到 `runner.jobs.size === 0`（`jobs` 在 `done` 完成后才删除，且 `runOffer` 第一行同步登记，无空窗竞态）。
  3. **独立计划任务交接**：归零后 TestAgent 同步注册并启动专用交接计划任务 `XW-TestHub-Agent-SelfUpdate-Handover`（由 Task Scheduler 服务拉起，属于独立 Job Object——不能由 TestAgent 自己 `spawn` 子进程做交接，因为 Windows 计划任务/OpenSSH 会话 Job 是 `KILL_ON_JOB_CLOSE`，TestAgent 退出会把子进程一并杀死）。该交接任务的登录身份沿用原 `XW-TestHub-Agent` 任务（`LogonType`/`RunLevel` 直接沿用；`UserId` 从任务 XML 原始 SID 解析并转换为 `机器名\用户名` 或 `域\用户名` 限定名，避免本地用户名与计算机同名时被当成机器名拒绝），参数写入 `handover-params.json`；只有确认交接任务进入 `Running` 后 TestAgent 才 `break` 主循环走正常 `finally`（停 health、`closeWarmServers`、`pool.close`、`rpc.close`）以退出码 0 干净退出；若注册/启动失败则抛错继续正常运行不退出。交接任务为常驻维护定义（任务名 `XW-TestHub-Agent-SelfUpdate-Handover`，无周期触发、按需 `Start-ScheduledTask` 唤起，`MultipleInstances IgnoreNew` + 10 分钟 `ExecutionTimeLimit` 兜底，正常情况下 `State=Ready` 处于就绪待命而非运行中）。
  4. **换文件、保登录模式重启与失败回滚**：交接脚本 `self-update.ps1` 用内核命名互斥锁 `Local\XW-TestHub-Agent-SelfUpdate`（进程消亡自动释放）防并发，先核对计划任务 `XW-TestHub-Agent` 唯一 Action 指向本 `<appRoot>/testhub/testagent/agent.mjs`，等待旧进程退出（上限 180s，超时未退出则不碰任何文件直接退出，绝不强杀）→ 备份 `testhub`/`tools`/`shared`/`game-client` 到 `<appRoot>/backups/pre-selfupdate-<时间戳>/` → 按映射覆盖（包内 `test-hub/` → 安装目录 `testhub/`，其余 `tools/`/`shared/`/`game-client/` 同名，不删除本地私有文件）→ 在 `<appRoot>/testhub` 内跑模块导入冒烟并复核 `build-info.json` 版本 → 直接 `Enable-ScheduledTask` / `Start-ScheduledTask` **原任务**（不调用 `register.ps1`、不改任务定义，因此 `Principal.LogonType`（如 `gj-pc` 的 `Interactive`、其余机的 `S4U`）100% 原样保留）→ 45s 内确认新 `agent.mjs` 进程 Running；若冒烟或启动失败，**自动从备份恢复代码并重新拉起旧版**。
  - **结果与状态**：`<appRoot>/self-update-last.json` 记录最近一次交接结果（`ok`/`version`/`logonType`/`pid`/`backupDir` 或 `error`/`rolledBack`）；每次交接的逐步检查点日志在 `<workDir>/self-update/<version>/self-update-steps.log`；`self-update` 目录下其它历史版本暂存由帮手成功后自动清理。看板节点卡片的 `版本` 行可直接观察每台 TestAgent 是否已收敛到 Hub 当前版本。
  - **首次启用条件**：只运行于专用安装目录（`<appRoot>/testhub/testagent/` 且 `<appRoot>` 无 `.git`/`package.json`），且主入口直接运行 `agent.mjs`（测试导入 `runAgent` 默认关闭，除非显式注入 `deps.selfUpdate.enabled`）。已运行不含自更新代码的旧 TestAgent 需先完成一次到含本功能版本的升级，此后新版本全部自动完成。

- **完整错误与跨机证据**：
  - TestAgent 执行 `game-e2e` 使用独立 `runDir` 与产物目录（视觉分片照旧，普通 E2E 用 `batchEnvOverrides` 隔离），失败时在 `done` 前把关键证据（`error-context.md`、`manifest.json`/报告 JSON、日志与有限截图，单文件 ≤2MiB、单单元 ≤12MiB、≤48 个）上传到 Hub `<dir>/evidence/<unitId>/`，并在结果里附带脱敏 `outputTail`（服务端 `error` 上限放宽到 4000）。
  - 查看失败日志/输出：`node.exe test-hub/cli.mjs logs <批号> [--unit <id前缀或文件子串>] [--out <目录>]`（成功取数退出码 0）。
  - 下载跨机失败证据到本地直接阅读截图与 `error-context.md`：`node.exe test-hub/cli.mjs evidence <批号> [--unit ...] --out <目录>`。
  - 只补原批失败单元（动态视觉自动只带失败分片）：`node.exe test-hub/cli.mjs submit --repo xiaowang --branch <分支> --id <新uuid> --retry-failed-from <原批uuid> --full`。
  - 只跑指定分片：`--test <spec路径> --visual-shard <spec路径>=0,3,6`。

### 专用种子自动推送与刷新（自动同步 `gj-pc` / `xsy-pc` 等分离 HEAD 专用种子，保护活主检出）

物理池跑 E2E / 动态视觉时，slot 检出只有在自身全部 lockfile 与种子 `package-lock.json`（CRLF 归一）一致时才链接种子的 `node_modules`（见 `checkout.mjs` `linkNodeModules`），绝不自动 `npm ci`。为让 `gj-pc`、`xsy-pc` 这类专用种子随 `main` 自动跟进依赖（例如新增 `pixi.js` 后无需人工 SSH 跑 `npm ci`），TestHub 内置「Hub 自动推送 + TestAgent 本地安全执行」的种子刷新机制：

- **触发方式（两种）**：
  1. **自动轮询（默认开启）**：`server.mjs` 在启动 25s 后与每 60s 检查一次：解析目标分支（默认 `main`，经 `branchSync.ensureBranches` + `checkout.mjs` `branchHead` 取最新提交 SHA），通过 `seed-sync-hub.mjs` 的 `autoTick` 只向「在线启用、`running=0` 且 `reserved=0`、不在 `autoExcluded`、不在冷却期、无在途指令、已上报 `seedState.head` 且偏离目标 SHA」的物理机下发。设置持久化在 Hub `<dir>/seed-sync.json`（`enabled` 总开关、`auto` 自动轮询开关、`branch` 目标分支，默认均为 `true`/`true`/`main`）。
  2. **手动下发**：管理员调 `POST /v1/seeds/refresh` 或 `node test-hub/cli.mjs seed-refresh [--branch main] [--machines gj-pc,xsy-pc] [--reinstall] [--watch]`。不传 `--machines` 时 Hub 自动挑选在线启用的物理机并排除 `autoExcluded` 与已上报 `detached=false` 的机器（因此 `youfan-pc` 不会被默认批量误选）。
- **控制面与下载通道（零新增控制事件）**：指令经既有 Socket.IO `health` ACK 附加字段 `seedSync: { requestId, repo, branch, sha, npmCi, force, issuedAt }` 下发（复用 6 个控制事件白名单，符合架构门禁）；TestAgent 在 `health` body 上报 `seedState`（`head/branch/detached/trackedDirty/lockHashes/inFlight/activeRequestId`，其中 `lockHashes` 的键为非空项目名 `root`/`game-client`/`game-server`，严禁用空字符串键——Hub `validateJsonTree` 会以 400 拒绝空键）与 `seedSyncResult`（最近一次执行结果摘要），Hub 在 `/v1/nodes` 与 `GET /v1/seeds` 透出。git 对象通过既有 HTTPS `GET /v1/bundle/<repo>/<sha>` 下载 bundle（支持增量 `base` 失败自动回退完整包），由 Hub 针对该次指令对精确的 `(machineId, repo, sha)` 授予 30 分钟临时下载授权（`seedSyncController.isBundleAuthorized`），不影响普通测试单元的 bundle 授权判定。TestAgent 拉到 bundle 后只 fetch 到本地独立命名空间 `refs/xw-seed-sync/<sha>`（`fetch.fsckObjects=true`），**绝不 `git fetch origin`**（专用种子的 `origin` 常指向已失效的旧目录）。
- **TestAgent 本地硬安全门（`seed-sync.mjs` `executeSeedRefresh` / `preflightSeedSafety`）**：
  1. **仅允许分离 HEAD（detached）**：`git symbolic-ref -q --short HEAD` 有输出（即处于 `main` 等具名分支）一律拒绝执行，返回 `permanent: true`。`youfan-pc` 的种子就是活主检出 `D:\projs\xiaowang`（分支 `main`），即使被显式 `--machines youfan-pc` 强发也会在本地拒绝，Hub 收到 `permanent` 拒绝后自动把该机写入持久化 `autoExcluded`，之后自动轮询不再给它下发（手动显式指定仍可再次尝试，但仍被本地硬门拒绝）。此外还拒绝非 git 目录、盘符根/过浅路径以及与 TestAgent 工作目录相同的目录。
  2. **拒绝覆盖本地改动**：`git status --porcelain --untracked-files=no` 非空（或 git 状态读取失败按脏处理）时不执行；`git checkout --quiet --detach <sha>` **不带 `--force`**，也不碰未跟踪文件。
  3. **空闲执行、双重确认**：仅在本机 `runner.jobs.size === 0`（无在跑任务）时启动；下载 bundle 后、`checkout` 前以及每次 `npm ci` 前都再次检查空闲与干净。遇忙自动跳过本次，Hub 在后续轮询继续择机下发。
  4. **按需 `npm ci`**：对根目录、`game-client`、`game-server` 中实际存在 `package-lock.json` 的子工程，只有 `lockfile` 哈希（CRLF 归一 sha256）在 checkout 前后发生变化、`node_modules` 目录缺失、或显式 `--reinstall`（`npmCi='always'`）时才在该子工程执行 `npm ci --no-audit --no-fund`（经 `node` 直接调用 `npm-cli.js`、不经 shell，异步 `spawn` 执行不阻塞心跳与 Socket.IO 事件循环，10 分钟超时杀进程树）。仅 HEAD 移动而 lockfile 未变时秒级完成。
  5. **超时与冷却**：单次执行总预算 15 分钟；Hub 端指令 TTL 20 分钟（过期自动清除 pending），成功后冷却 60s、普通失败冷却 15 分钟再自动重试；每台机器单独 `requestId`（`ss-<hex>`），幂等去重。所有上报结果字段经 `sanitizeSeedState`/`sanitizeSeedSyncResult` 白名单与长度截断清洗。
- **代码位置与复用**：
  - `test-hub/seed-sync.mjs`：共享纯规则与 TestAgent 执行器（只 import `checkout.mjs`、`toolchain.mjs` 与 node 内置模块，满足 D4 TestAgent 分层约束），导出 `executeSeedRefresh`、`summarizeLocalSeed`、`preflightSeedSafety`、`validateSeedSyncDirective`、`sanitizeSeedState`、`sanitizeSeedSyncResult`、`lockHashesOfDir`、`sha256LockContent`、`isValidSeedBranch`、`resolveNpmCliPath`、`defaultRunNpmCi`。
  - `test-hub/seed-sync-hub.mjs`：Hub 侧状态控制器 `createSeedSyncController`（设置持久化、`autoExcluded`、pending/grant 生命周期、冷却与 `/v1/seeds` 视图），仅由 `server.mjs` 引用。
  - 测试：`test-hub/tests/testhub-seed-sync.test.mjs`（纯函数与安全门、真实临时 git 仓 bundle 拉取与按 lockfile 差异 `npm ci`、attached/dirty/busy 零触碰验证、Hub 控制器 TTL/持久化/授权隔离、`start()` 起真实 Hub 走 Socket.IO health 与 `/v1/seeds*`、`/v1/bundle` 授权、CLI `buildRequest`）。

### 一键分发 `cli.json` 配置（物理机卡片点击分发，已分发打 ✓）

让物理机上的 agent 直接运行 `cli.mjs` 而无需手工配置 `~/.testhub/cli.json`：管理员在 TestHub 看板「物理机」卡片底部点击 **「分发配置」** 按钮，Hub 即把 `cli.json`（`{ url, adminToken }`）下发到该机器；卡片上实时显示状态标签（紧跟在 **`版本`** 同一行的版本号后面、不换行，形如 `版本：xxxxxxxxxxxx` **`✓ 已分发` cli.json**）：**`✓ 已分发`**（绿色，按钮变为「重新分发」）/ **`分发中…`** / **`未分发`**（灰色）/ **`分发失败`**（红色，鼠标悬停看原因）。AnZhi Server 纯展示卡与 GA 卡片不显示此按钮。

- **触发与取消托管**：
  - 接口：`POST /v1/nodes/<id>/cli-config`（`Bearer adminToken`），body `{}` 或 `{ enabled: true }` 为下发/开启托管，`{ enabled: false }` 为取消托管（停止后续下发，**不删除**机器上已生成的 `cli.json`）；未知机器 404、非法字段 400。`listNodes()`（`/v1/nodes`、`/v1/viewer-status`）为每台机器附带计算好的 `cliConfig` 展示对象。
  - CLI：`node test-hub/cli.mjs cli-config`（查看全部物理机分发状态）、`node test-hub/cli.mjs cli-config --machine xsy-pc [--enable true|false] [--watch] [--timeout 秒]`（手动下发/取消，支持等待结果）。
- **指令下发与本地落盘（复用 health 通道，不新增 Socket.IO 控制事件）**：
  - 被点击过的机器进入 Hub `targets` 名单并持久化到 `<dir>/cli-config-distribution.json`（只存 `epoch` 与 targets 元数据，**绝不落盘 adminToken 明文**）；**只有 targets 中的机器**会在自己的 `health` ACK 收到 `cliConfig: { epoch, adminToken }`（`adminToken` 取自 Hub 自身 `server.json` 的 `adminToken`），其它机器的 ACK 完全不含该字段。
  - TestAgent 收到后写到**本地固定路径** `<os.homedir()>/.testhub/cli.json`（**路径由本地计算，不接受指令传路径**，杜绝路径穿越）；`url` 取 TestAgent 自身的控制面 `config.url`（规范化规则与 `cli.mjs` `loadConfig` 完全一致）；原子写入 **无 BOM UTF-8**（LF 换行），文件位于当前用户私有目录 `~/.testhub/` 下并**继承其私有 ACL**（默认仅本人 + `SYSTEM` + `Administrators` 可读），不通过 `icacls` 改写继承链以免 SID 解析差异锁死访问。
  - **幂等与自修复**：本地文件内容已与目标一致时不重写（保留原 mtime 与权限）；已纳入 `targets` 的机器，若本地 `cli.json` 被删或内容被改，TestAgent 的 30s 只读扫描发现漂移后会在下一次收到幂等指令时自动补齐，并同步恢复看板 ✓ 状态。
- **打勾判定与防泄漏**：TestAgent 在 `health` body 上报 `cliConfig` 状态——只含 `ok/inFlight/url/path/sha256/adminTokenSha256/appliedEpoch/appliedAt/checkedAt/error`，其中 `adminTokenSha256` 是 `sha256("testhub-cli-admin-token\0" + adminToken)` 的**域分隔指纹**，**绝不回传 token 原文或文件全文**（`sanitizeCliConfigState` 白名单清洗，`/v1/nodes` 响应不含 adminToken）。`synced`（打 ✓）条件：`ok === true` 且 `inFlight !== true` 且上报的 `adminTokenSha256` 等于当前 Hub `adminToken` 指纹且 `sha256` 与 `url` 有效。
- **代码与测试**：`test-hub/cli-config-sync.mjs`（共享纯规则 + TestAgent 写入器，只依赖 node 内置模块，符合 D4）、`test-hub/cli-config-hub.mjs`（Hub 状态控制器，仅 `server.mjs` 引用）；看板写请求走 `settingsWrite` 与 `SETTINGS_WRITE_PATH_RE` 白名单（本地 `viewer.mjs` `WRITE_PATH_RE` 同步放行 `cli-config`）。测试：`test-hub/tests/testhub-cli-config.test.mjs`。

## 客户端与节点策略

客户端通过 **Socket.IO**（`transports: ['websocket']`，基于 WSS 长连接）连接 Hub，传送心跳、领取、启动确认、续约及结果；断线时在跑调用的本地等待立即以临时错误结算、绝不重发缓存包，下一次调用通过 Socket.IO 立即重新建连，业务重试仍只由 health 4s、pull 退避、renew 5s 与 `postConfirm` 有限次重试决定。**硬约束：TestHub 所有 WebSocket 必须走 Socket.IO，禁止手写裸 WebSocket（`WebSocket`/`WebSocketServer`/`ws`/`utilsBundle`），统一入口为 `test-hub/socket.mjs`。** 依赖以自包含 ESM vendor 包形式存放在 `test-hub/vendor/`（`socket.io@4.8.4` 与 `socket.io-client@4.8.4` 经 esbuild 打包，打包脚本 `test-hub/scripts/build-socketio-vendor.mjs`），修改 Socket.IO 版本后运行该脚本重新生成并提交，部署包自动包含 vendor 文件，测试机无需 npm install。文件传输走独立 HTTPS，从服务器下载 Git bundle，按固定 SHA 在本机隔离目录检出。服务器端节点策略保存在数据目录的 node-policy.json，热加载。未注册节点不能参加。节点策略只改变新任务的分配和输入来源，允许已有任务跑完。

| 命令末尾动作 | 效果 |
| --- | --- |
| drain | 停接新任务，保留心跳和在途任务，等待 running 与 reserved 归零 |
| enable | 恢复接单 |
| auto | 优先复用本地已有提交，缺失时向 Hub 获取文件 |
| hub | 除已验证的缓存与种子同 SHA 外，由 Hub 分发增量或完整包，不向外部 Git 站点拉取 |
| seed | 限本地已有对象，缺失返回准备错误 |

```powershell
node.exe test-hub/node-policy.mjs gj-pc hub
node.exe test-hub/node-policy.mjs gj-pc drain
node.exe test-hub/node-policy.mjs gj-pc enable
```

实际部署中，AnZhi 的客户端停用。gj-pc 使用 hub 方式。测试机的 Agent 以 Highest 运行，启动时检查提升后的令牌，未通过则退出。测试子进程继承客户端权限，必须限制提交权限，只允许可信仓库和已审查的候选。Hub、Gateway 及 Dashboard 以 Limited 运行。服务端、客户端和网页的令牌相互独立。

## 提交和查询

**对外调用方接口的唯一权威文档是 [TestHub 统一 API](API.md)**（含 `POST /v1/jobs`、`POST /v1/estimates`、`GET /v1/jobs/<id>`、`GET /v1/jobs/<id>/wait`、`result`/`report`、重跑与统一字段表）。下面为等价的轻量 CLI 用法。在包含 TestHub 的工作树运行，或在已安装的 app 目录执行。账号配置来自本机用户目录下的 `.testhub/cli.json`，也可以用 `TESTHUB_CONFIG` 选择配置。不要把凭据传在命令行或放进仓库。

```powershell
# 0) 本地不做时间估时：先让 Hub 用历史样本预估（5 分钟与 30 分钟门禁）
node.exe test-hub/cli.mjs estimate --repo xiaowang --test game-client/tests/unit/home/a.test.ts

# 1) 统一提交（唯一入口；可选 --prefer ga|physical 只是倾向，最终服务端按权重决定）
node.exe test-hub/cli.mjs submit --repo xiaowang --branch test/example --test tools/testing/tests/bounded-read.test.mjs
node.exe test-hub/cli.mjs submit --repo xiaowang --branch test/example --test game-client/tests/unit/home/a.test.ts --prefer ga

# 2) 实时通知：挂后台任务运行 watch（Hub 服务端挂起长轮询，新增失败或终态立即退出唤醒；480s 空等内部静默续等）
node.exe test-hub/cli.mjs watch <批号> --after <cursor>

# 3) 状态 / 结果 / 重跑 / 错误日志
node.exe test-hub/cli.mjs status <批号> --full
node.exe test-hub/cli.mjs report <批号>
node.exe test-hub/cli.mjs result <批号>
node.exe test-hub/cli.mjs submit --repo xiaowang --branch test/example --retry-failed-from <批号>
```

- 每次提交记录批号、分支、SHA 和测试选择。可自带 UUID 作请求 ID。重复提交同一请求时用同一 ID，网络中断先查询。等待结束不会取消任务。
- 主 Agent 只需仓库、分支、选择器和批号。机器上线、离线、CPU 高、静默、排队与接管只更新看板，不触发唤醒。TestAgent 只向已配置的 Hub 建立出站连接，没有对外的 Shell 接口。
- 节点以当前用户的管理员令牌运行，仅接入可信仓库、经过审查的分支与授权用例。测试代码能使用该用户的权限。服务器和客户端只接收登记的仓库别名、精确分支和选择器，禁止传任意命令。模型宿主使用事件等待，服务器不接受任意唤醒命令。
- 服务目录独立于每日测试目录。AnZhi 通过独立 Gateway 对接 FRP。服务端使用私有的 `server.json`，每台客户端使用各自的 `agent.json`。安装脚本 `register.ps1` 按角色注册当前用户的独立任务，不改变游戏服务。运维时先核对任务执行路径，避免误操作其它工作负载。

## 多任务合并验证

1. 按 Git 历史、变更树和已登记的证据确认每个任务的输入。隔离准备一次性 `test/*` 分支，保留原 Worktree。已经包含的内容不重复合并。冲突需要核实业务含义，不整文件选边。未提交的内容必须先纳入候选提交。
2. **生产默认（服务端收口模式）**：agent 只需 `git push` 自己的任意分支（如 `feat/202612-74`）到 origin，然后 `cli.mjs submit --branch feat/202612-74 ...`（或直接调 `POST /v1/jobs`）。Hub `server.json` 配置了 `branchRemotes` 时由服务端直接从私有远端拉取分支到 seed 独立 ref 命名空间并锁定 SHA，无需本地镜像或 `test/*` 前缀；分到 GA 的代码快照（`dispatch/<sha>`）与音频包也由 Hub 自动准备。
2b. 调用方 CLI 为纯 HTTP 客户端，不在本机打镜像包或做本地分支同步；分支统一由 Hub 服务端从配置的远端仓库拉取并锁定 SHA。
3. 在合并结果上取受影响用例并集，同一提交、测试类型和准确选择器只执行一次。多分支参数用于比较不同输入，不能直接把两个提交同名的测试合掉。不同断言和执行环境分别保留验证。重试只针对失败、未执行或输入失效的部分。
4. 用例结果和验收结论分开。测试单元执行完成不能代替来源校验、动态视觉签收、跳过和未执行检查。无证据不结清待回归账本，不自动推送发布分支。

## 合并计划预览

已确认候选包含各原任务的输入后，可以在同一条命令中重复传入 `--plan`。不同阶段使用测试类型及准确的选择器去重，输出原始数和去重数。参数文件接受 `{ "plan": { coverage, level, blocked, tests } }` 或直接含这些字段的计划对象（也可取本机 `npm run verify:plan -- --json` 输出里的 `fullPlan`）。未映射的动态输入单独复核。禁止 T4、被阻塞的计划和未识别的测试阶段。去掉 `--dry-run` 后按指定批号提交。

```powershell
node.exe test-hub/submit-plan.mjs --branch test/<候选> --id <UUID> --plan A.json --plan B.json --dry-run
```

需要依次运行不同提交时，在 submit 或 submit-plan 加 `--after-job <前序批号>`。服务器现在就锁定后继的提交与用例，返回 `waitingFor`。前序完成后自动派发，前序失败也会继续。前序不存在或指定自身会拒绝，等待期间不计派发超时。

## 调度与进度

新批次的普通浏览器测试每个文件独立派发。空闲节点可以接下一个文件，断线只需重分未完成的分片或文件。已分派的多文件任务照常完成。同批先发单元测试、构建和静态检查，再发浏览器测试，同类仍按关键路径排序。不同批次仍按原有公平规则竞争。耗时估算仅取同仓库成功样本，按类型取中位数，视觉分片按执行文件分别估算，不与普通浏览器用例混用。估时不改变超时预算。

## 长规格分片

服务端从受测 SHA 的动态视觉清单读取既有分片，先验证完整覆盖和无重复，再给支持分片的客户端派发。客户端按授权在独立目录写入计划并执行同一受管命令，进度随续约上传。每片有自己的租约、失败记录和证据路径。已提交批次不重排，整文件测试保持整文件执行。分片跑完仍需按项目质量门禁合并证据并进行视觉签收。

### 准备失败与接管

执行器启动前发生基础设施错误，Hub 暂停给该节点派单 120 秒，保留下次接管机会给其他节点。冷却自动结束，正常测试失败不会触发冷却。增量 Git 包校验确认包头无效或缺少指定提交时，客户端只回退一次完整包。取消、超时和权限错误不按内容损坏处理。诊断只记录校验阶段、分类和退出状态等元数据。

### 暂停与恢复

管理员执行 `node.exe test-hub/job-policy.mjs pause <批号> [更多批号]` 可暂停新派单。已在执行的工作继续结算，已完成的记录不变。暂停状态跨重启保留，暂停期间领取结果不触发增量。把 `pause` 改为 `resume` 后继续分配剩余单元。新范围需要独立批号时，显式提交目标测试即可。

## 数据保留

TestHub 在本机保存任务账本、结果和按分钟的 CPU 样本。以终态首次记录时间计算 30 天保留期。清理跳过活跃任务、有其它引用的单元和无法证明归属的文件。原项目的验收报告和 Git 仓库按各自规则保管。已收口出账本但仍留在服务端状态里的非账本批次（如 GA-only 批次）保留同一套过期判定，每 5 分钟扫描一次，不在 2 秒调度节拍里每拍全量重算。看板状态接口 `/api/status` 与 `/v1/viewer-status` 共用 2 秒短缓存（账本 seq、机器心跳快照 seq、策略、Hub 侧标签或 jobs 变更时立即失效），合并无变更窗口内的并发重复请求。

## 运行与保活

- 使用 Node 24。平台入口只监听回环，公网入口只接受 HTTPS 和 WSS。凭据由用户目录下的独立配置提供，每机不同，不能复制进安装包。服务配置包括 `port`、`dir`、`adminToken`、`agents`（机器标识到独立令牌）、`repos`（仓库别名到 path、profile，可加 remote 或 refPrefix）。客户端配置包括 `machineId`、`url`、`token`、`dir` 和 `repos`。CLI 配置包括 `url` 和 `adminToken`。
- 仓库 profile 可选 `node`（Node 测试文件）、`maven`、`gradle`（完整 Java 测试类名）和 `xiaowang`（按项目入口运行）。运行时及对应依赖需在各节点准备好。TestClient 使用自己的检出目录，按 SHA 复用，锁文件匹配时链接种子依赖（锁文件不一致的种子由「专用种子自动推送与刷新」维护对齐，见上节）。只接入可信代码。执行任意仓库代码不具备沙箱隔离能力。
- 从项目根目录执行 `python.exe -X utf8 test-hub/package.py <新的压缩包路径>`。解包到独立应用目录。仅在确认节点空闲后切换执行版本。安装目录中的 `register.ps1 -Role Hub`、`register.ps1 -Role Agent`、`register.ps1 -Role Dashboard` 分别注册当前用户的任务。相同任务名但路径、动作或所有者不符时停止。
- 任务默认使用 S4U 开机启动。若已确认某节点仅在 S4U 下出现 Git 无法退出，可在空闲时用 `activate.ps1 -Role Agent -AgentLogonType Interactive` 选择当前用户登录启动，仍要求 Highest。后续更新保留所选模式，显式传 S4U 可切回。Interactive 用户注销期间由 Hub 转派，适合有常驻登录的节点。客户端要求管理员权限，其他角色权限不足可退到登录触发。再加每分钟定时触发及失败重启，在运行的实例忽略重复触发。维护时先停止派单并等在途任务收尾。仅停止任务会被重复触发拉起。用 `Get-ScheduledTask -TaskName XW-TestHub-*` 检查状态和触发器，再用 `nodes` 查新鲜心跳。
- 客户端每 3 秒上报 CPU，每 5 秒续约。失联按租约回收。仅未完成组需要重领，组内不保存浏览器状态。连续 120 秒无输出在看板提示。E2E 采用受管执行时限，静默本身不终止浏览器测试。其它任务按 5 分钟和预计时长三倍中较长值处理静默。已运行进程先终止并确认，或等租约到期后接管。
- `status <批号> --full` 返回 `inputs`、`units`。通过 `machineId`、`attempt`、`files`、`prepareMs`、`executionMs`、`failureKind` 和 `error` 定位问题。准备耗时从授予租约算到收到实际进程启动确认，含传输和检出。耗时估计用于排队参考。查询 `GET /v1/history/<机器标识>?since=<毫秒时间戳>` 需管理令牌。
- watch 通过有鉴权的长轮询订阅，自动续等并重连，带上次游标只返回新增失败或终态（单次 HTTP 挂起分段 ≤30s 避开 Cloudflare 100s 524 超时，单次订阅窗口 480s 内部静默续等）。`run`/`watch`/`wait` 的长轮询与 `submit` 重试统一走 `isTransientHttpError`（网络错误、`408/429/500/502/503/504` 与 Cloudflare `524` 自动退避重试，非瞬时 4xx 立即报错；游标只在成功响应后推进，绝不因重试重复提交批次）。不传游标时首次补发已有失败。wait 提供有时限的单次等待，124 表示超时。宿主需能接收任务完成事件，关闭的模型进程无法由此启动。
- report 是只读报告，按 SHA 和类型汇总任务组、选择器数与错误。仅有进度数据的组计入用例统计，失败组不能推定所有用例失败。result 另做提交差异分析，包含 report 和 increments。

## 按提交追踪增量

用 `status` 查询不会派发新任务。原批到终态后，`node.exe test-hub/cli.mjs result <批号> --full` 用服务器端的分支最新提交与原批各分支已测提交比较。分支代码统一由 Hub 服务端通过 `branchRemotes` 拉取核对。相同提交无需追加。变更通过项目影响分析选出增量，返回 `increments` 中的 base、head、changed、jobId、review。相同父批、分支和提交对重复领取不会重复提交。当同仓库、单分支、同一 SHA 和完整选择器集合已有无前置依赖的排队、运行中或通过批次，自动补测会返回其 jobId 并标记 reused，显式提交仍可独立复现。新的增量运行结束后应对该子批继续取结果。不能确定影响范围时检查 review，保留原 SHA 的事实，不能把原成绩当成新 SHA 已通过。
