# TestHub 多机回归

TestHub 运行在 AnZhi，只做调度、分发和结果存储。三台测试机运行同一份轻量 TestAgent（即 TestClient，源码与入口 `test-hub/testagent/agent.mjs`，安装解包后为 `test-hub/testagent/agent.mjs`；`progress.mjs` 同目录，共享的 `checkout.mjs`/`socket.mjs` 在 `test-hub/` 下）。调度、标签、CPU 预算闭环全部在 Hub（`test-hub/`），TestAgent 只负责报健康、领任务、跑子进程和回报结果/证据。服务端根据 CPU、在线状态和当前任务分配工作。机器名称只用于识别和报告。服务端持有唯一调度账本。客户端获取精确提交、执行受管测试并汇报结果。测试平台与游戏服务相互独立。

[公网看板](https://ci.example.invalid:666/testhub/) 需要独立只读凭据。配置了 Dashboard 任务的主控机可直接访问 [本机看板](http://127.0.0.1:17472/)。管理接口需要 adminToken（看板弹框内输入、仅存浏览器内存；本地 Dashboard 的只读 viewer 代转不代写）。公网网页与客户端复用现有 666 入口，Nginx 只将 /testhub/ 转到专用 FRP visitor，去掉前缀和游戏 Cookie。客户端配置 url 为 https://ci.example.invalid:666/testhub。正常运行无需客户端直连 SSH 或 Git 源站。

[远程 Shell 需求记录](SHELL-REQUIREMENTS.md) 已暂停，未实现或部署。
[GitHub Actions（GA）接入](GITHUB-ACTIONS.md) 现行方式（2026-12-26 起，B1 原生公开 CI；链接指向已退役旧 WSS 方案的历史存档，仅作追溯）：不再使用连接 Hub 的 WSS 薄云 runner 槽位（`testhub-agent.yml` 已删除、旧 `/v1/gh-dispatch` 外部 worker 派发与 `/v1/agent/bootstrap` 已下线）。公开仓 `RockyLOMO/edge-node-kit` 存放公开游戏/服务端/测试代码和原生 CI 工作流 `test.yml`；GA job 只在 GitHub 托管 runner 上跑公开仓自身 checkout 的测试（含 Playwright 原生 `--shard`），**绝不连接 TestHub**、不放任何私服域名或私服 token。Hub 服务端通过 GitHub 官方 REST API **单向**触发 `workflow_dispatch`、轮询 runs/jobs、下载 Job 纯文本日志（处理 302 跳转时不携带 `Authorization`），解析日志中的结构化硬件块 `XW_HOST_CHUNK` 与测试结果块 `XW_RESULT_CHUNK` 后入库统一搜索。

## 机器两类抽象（物理机 / GA）与看板管理设置

- **Socket.IO 唯一控制通道（仅物理机 TestAgent ↔ Hub）**：`health`/`pull`/`accept`/`started`/`renew`/`done` 六个控制操作只通过 Socket.IO 传输（Engine.IO 路径 `/v1/agent/io/`，公网客户端 `path` 为 `/testhub/v1/agent/io/`、Hub 服务端 `path` 为 `/v1/agent/io`，`transports: ['websocket']`），统一经 `test-hub/socket.mjs` 封装（`agent-protocol.mjs` 定义事件与 ACK 外壳）。六个 HTTP POST 控制入口已删除（返回 404）。HTTPS 通道保留：证据上传 `/v1/agent/evidence`、bundle 下载 `/v1/bundle/`，以及物理机共享音频按需接口 `/v1/assets/audio-manifest`、`/v1/assets/audio-blob` 与批量帧流 `/v1/assets/audio-pack`（均需 agent Bearer 凭据 + 该机器已被分配对应 commit，blob 仅放行该 commit 音频目录树内出现的 git blob oid，杜绝任意读 git 对象）。
- **机器两类展示**：
  - **物理机**：`/v1/nodes` 与 `/api/status` 节点带 `machineKind: 'physical'`、`cpus`（逻辑线程数）、`cpuModel`（CPU 型号，TestAgent 随 health 上报，Hub 清洗去控制字符截断 160 字）与 `gpu: { model, kind }`（`kind` 为 `discrete` 独显 / `integrated` 集显 / `virtual` 虚拟显卡 / `unknown`，TestAgent 启动时探测缓存并随 health 上报）。节点卡片显示 CPU 型号与线程数、GPU 型号与分类徽标、备注名（始终以 `machineId` 为主键）与操作按钮（批次内筛选、测试记录、设置）。TestAgent 空闲为省电轻载：health 每 4s 一次（`os.cpus()` 差值零外部采样）、磁盘 `statfs` 30s 缓存、pull 空转间隔 1.5s。
  - **GA（GitHub Actions 原生公开 CI）**：GA 区展示 `githubCi` 快照（`test-hub/gh-ci-runs.mjs`）：仓库与 workflow（默认 `test.yml`）、最近实测硬件行（`githubCi.hostSummary` 的 CPU 型号、线程数、内存、GPU）及当前批次执行概况。不再渲染 `gh-01..` 旧 WSS 槽位卡，也不保留「旧 WSS 槽位记录」标题或 `gh-runner` 标签归类兼容分支。原底部「GitHub Actions 运行记录」独立表已并入下方统一「批次列表」（旧 DOM 保留 `hidden` 兼容）。
- **设置弹框（可编辑，管理令牌只存内存）**：
  - 物理机「设置」弹框：编辑备注（`POST /v1/nodes/:id/remark`，去控制字符最长 32 字）、启停与 delivery（`POST /v1/nodes/:id/policy`）、标签增删与「启用物理机多实例并发」勾选框（与 `multi-instance` 标签双向同步，走 `POST /v1/nodes/:id/labels`）。**CPU 预算按机器维度在本机「设置」中设置**（`targetPercent`/`hardCapPercent`/`maxInstances` 及高级 `deadbandPercent`/`minExpandIntervalMs`/`minFreeMemMbPerInstance`），通过 `POST /v1/nodes/:id/policy` 的 `cpuBudget` 字段（部分键增量合并，传 `null` 清除本机覆盖恢复默认）持久化到 `node-policy.json`，Hub 热加载后 `budgetForMachine` 生效于该机的槽位计算与多实例租约 `hardCapPercent`；`/v1/nodes` 返回 `cpuBudget`（生效值）与 `cpuBudgetCustom`（本机覆盖）。**全局仅保留默认预算值，看板不再提供全局「多实例预算」弹框**（后端 `GET/POST /v1/cpu-budget` 仍保留给 CLI/脚本）。弹框内同时展示只读「跑测试目录」：`TestAgent` 随 health 上报的 `workDir`（即 `agent.json` 的 `dir`，如 `D:\.runtime\testhub\work`），节点卡也显示该行。
  - GA 区「CI 仓库设置」弹框：编辑 `owner` / `repo`（默认 `RockyLOMO/edge-node-kit`）/ `workflowId`（默认 `test.yml`）/ `ref`（默认 `main`），走 `POST /v1/ga-config`（落盘 `<data>/ga-config.json` 热生效，不再展示旧 WSS `slots` 槽位列表）。
  - GA 区「在 GA 运行」弹框：选择 `suite`（`unit` / `playwright` / `game-unit` / `server-unit` / `test-hub` / `all`）、分片数 `shards`（1..32，默认 4）、可选文件过滤 `files` 与 `ref`，走 `POST /v1/gh-ci/runs` 由 Hub 调 GitHub `workflow_dispatch`。
  - 安全收口（由架构测试 DASH 守卫强制）：看板无 `<form>`/WebSocket/SSE/localStorage/sessionStorage；全文 `'POST'` 字面量只出现在唯一 `settingsWrite(path, body)` 内，先经 `SETTINGS_WRITE_PATH_RE` 白名单正则校验路径（含 `nodes/:id/policy` 等），Bearer token 来自页面内存变量 `adminTokenMemory`；另有 `tsc --checkJs` TS2304/TS2552/TDZ 未声明标识符门禁，防止前端函数漏写导致 `ReferenceError` 中断轮询渲染。管理令牌在弹框中输入、仅存内存，绝不写浏览器存储；本地 `viewer.mjs` 对写请求要求调用方自带 Bearer admin token 原样转发，绝不借宿主 token 代写。
- **顶部部署状态板块与 Hub 版本**：看板顶部两张部署卡（`game-server` 与 `test-hub`）上半部恒定展示最近一次 workflow run 的状态徽标、时间、`workflow #runNumber` 与 GitHub 外链（最近一次即使失败或进行中也不隐藏）；下半部两张卡统一排版为「当前版本（短 12 位 SHA）+ 时间」：Test Hub 取 Hub 自身 `hubInfo.version` 与 `deployedAt`，Game Server 由 `createGameReleaseReader` 读同机 `http://127.0.0.1:4180/release.json`（`GAME_RELEASE_URL` 可覆盖，30s TTL 懒刷新）得到实际运行版本并匹配 `lastSuccess` 部署完成时间（使用独立 `fetch`/`deps.gameReleaseFetchImpl`，不占 GitHub API `deps.fetchImpl`）。数据来自 `deploy-status.mjs`（ETag/304、TTL 与失败退避，快照不含 GitHub token）。公开只读 `GET /version` 返回 `{ ok, version, deployedAt, startedAt }`（`version` 来自部署包内 `build-info.json` 的 commit SHA；`/healthz` 保持 `{ ok: true }` 不变）。
- **统一批次抽象与执行记录（物理机与 GA 同为抽象执行节点，已合并搜索）**：
  - **一切任务先有批次**：物理批次 `batchId = jobId`（单任务提交也是一个批次，`source: 'testhub'`）；GA 批次 `batchId = 'ghci:' + run.id`（GitHub Actions workflow run 映射为一个批次，`source: 'ga-ci'`）。批次内任务对物理批是测试单元（保留原 `units` 详情），对 GA 批是各 GitHub Job（`ciJobs` 数组含 `host` 硬件）与回收落库的文件记录。
  - 查询接口 `GET /api/batches`（viewer Basic）与 `GET /v1/batches`（admin），支持 `machineKind`（`physical`/`ga`）、`machine`、`status`、`kind`、`q` 与 `limit`/`offset`；三源合并（账本 `listSummaries()` + SQLite `unit_runs` 按 `job_id` 聚合 `queryUnitBatchSummaries()` 3s 缓存 + `githubCi.runs`），每项带 `nodes` 执行机器摘要（GA 取 Job 日志回收的 `host.cpuModel`/`cpus`/`memTotalMb`/`gpu.model`），支持按执行机器 CPU/型号/ID 搜索。
  - **原「测试执行记录搜索」并入批次列表搜索**：`q` 除匹配批号/标题/分支/节点外，还经 `searchBatchIdsByKeyword(q)` 匹配 `unit_runs` 的文件路径/错误文本命中批次（`idx_unit_runs_job_id` 索引），输入文件名或报错关键字即可找到包含该记录的物理/GA 批次。点选 GA 批次右侧渲染 `#unified-batch-detail`（执行机器 CPU/线程/内存、每个 Job 状态与执行机器、文件通过/失败与错误摘要、GitHub 外链），点选账本内物理批仍走原 `#job-content` 详情（仅账本外历史物理批用统一归档详情）。
  - 批次明细接口 `GET /api/runs` / `GET /v1/runs` 新增 `batch=<batchId>` 参数：返回该批已落库文件 + 实时在跑单元 + 尚未落库的 GA Job 占位条目，每条记录附加 `cpuModel`/`cpus`/`memTotalMb` 与 `githubJobId`；不带 `batch` 时保持原查询行为。
  - `unit_runs`（30 天保留）同构存储：物理终态写账本单元，GA 完成 Job 由 `gh-ci-runs.mjs` 写（`machine_id='ga-ci'`、`run_key='ghci:<runId>:<jobId>:<file>'` 幂等 upsert，`external_url` 指 GitHub Job），入库前经 `ci-summary.mjs` `sanitizeResultSummary` 白名单清洗。
- **FPS / 帧率渲染性能测试优先有显卡物理机（`test-hub/gpu-perf.mjs`）**：识别文件名为 `*fps*` 的 `.test/.spec`，或浏览器 `.spec` 性能测试（文件名含 `performance`，如 `drag-performance` / `town-performance`；`doc43Performance.test.ts` 这类纯 CPU 算法单测不算）。调度上：硬排除 GA（`ga-ci`/`isGaMachineOf`/`gh-runner` 标签）与虚拟显卡节点（`gpu.kind==='virtual'`），`submit` 时强制 `cloudEligible=false`；软优先独显（`discrete`）——在 `estimateOf` 对非独显预估完成时长乘以惩罚系数（集显 ×2.5、其他物理 ×3，独显 ×1），使全局 `predictFinishSeconds` F 最小者落在独显空闲物理机，独显高负载时集显物理自然兜底不饿死。

## 测试入口收口与 GA 原生 CI 细节

- **测试只保留两类（2026-12-26 用户收口）**：本机受管测试（`command.mjs` / 本机 `npm run verify`）与 TestHub 多机测试（本节 CLI 提交）。`tools/xw-remote` SSH 分发已删除，`npm run verify` 只做本机验证（瘦身的 `distribute.mjs` 负责计划/预算/testAdvice，执行交给本机 `runner.mjs`）。
- **公开仓 CI 工作流（`test-hub/runner/test.yml` → 同步为公开仓 `.github/workflows/test.yml`）**：
  - `permissions: contents: read`，第三方 action 全部 pin commit SHA（`actions/checkout` v4.2.2、`actions/setup-node` v4.4.0、`actions/cache` v5.1.0），`push` 默认跑 `unit`，`workflow_dispatch` 可跑 `unit/playwright/game-unit/server-unit/test-hub/all`。
  - 并发与分片：`max-parallel: 5`（与账号级并发预算 5 对齐）；`unit` 未指定文件时自动轮询切成 `game-unit` 4 片、`server-unit` 2 片、`test-hub` 2 片（避免单个巨型 job 成为长板）；`playwright` 用 Playwright 原生 `--shard=i/N`（`shards` 1..32，GitHub Matrix 单 run 上限 256 个 job）。**多 E2E 分片共享一次构建**：当套件含 `playwright`（`prepare` 输出 `needs_e2e=true`）时先由 `game-build` job 以 `XW_CI_SHARED_AUDIO=1` 跑一次 `command.mjs game-build`，拆掉 `dist/assets/audio` 软链并校验体积（<150MiB）后把 `dist` 与 `dist-lab` 打成 `game-e2e-dist` artifact（`retention-days: 1`）；各 Playwright 分片下载该 artifact、把 `dist/assets/audio` 链接回本机已恢复的音频缓存目录，并设 `XW_TESTHUB_SKIP_BUILD=1` 经 `command.mjs game-e2e` 只跑 Playwright 不再重复构建；纯单测套件 `game-build` 跳过且 `run` 的 `if: ${{ !failure() && !cancelled() }}` 不受影响。Playwright 用 `E2E_CHANNEL=bundled` 与 `E2E_TIMEOUT_SCALE=2` 及 `node node_modules/playwright/cli.js install --with-deps chromium chromium-headless-shell` 安装锁定浏览器。所有套件经项目受管入口（`command.mjs` / `npm test` 委托 `command.mjs`）取得真实本机租约，跑在 GitHub 官方 runner 本地，绝不回连私服。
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

## TraceId（72 号轻量链路关联）

`test-hub/trace-context.mjs` 与 `game-server/src/trace-context.ts` 同契约：16/32 位十六进制（非全零）合法化、`AsyncLocalStorage` 隔离、`traceLogPrefix()`。`cli.mjs` HTTP 请求与 TestAgent HTTP 请求带 `x-b3-traceid`；`socket.mjs` 客户端 `call` 在 wire 包装加 `traceId`（原 body 不可变、不放宽 256 KiB 包上限与字符串长度校验），Hub `attachSocket` 门禁校验后剥离 `traceId` 并在 `runWithTrace` 内执行。Hub 在 HTTP 非 2xx（非 `/healthz`）和 `accept`/`started`/`done` 与异常时打单行安全 `[traceId=...]` 日志（不含 query/token/body）；TestAgent 在 `runWithTrace` 内执行单元并在 `writeLog` 加前缀（重连补发 health 用独立新 ID，不与用户单元串）。查问题时取响应头 `x-b3-traceid` 搜 Hub/Agent/服务端日志里的 `traceId` 即可。

## 部署与升级

- **工作流文件**：`.github/workflows/deploy-game.yml`（原 `deploy-anzhi.yml`，`name: Deploy game`，推 `main` 部署正式 game-server 与前端）、`deploy-game-dev.yml`（原 `deploy-anzhi-dev.yml`，`name: Deploy game dev`，推 `preview` 部署灰度，`paths-ignore`/`concurrency` 保持原样）、`.github/workflows/deploy-test-hub.yml`（`name: Deploy test-hub`，推 `test-hub/**` 等路径触发，部署 Hub 到 AnZhi）。旧 `.github/workflows/testhub-agent.yml` 已删除。
- **Hub GA 部署（`deploy-test-hub.yml`）**：CI 做入口 `node --check` 与 `node --test test-hub/tests/testhub-trace.test.mjs` 冒烟（无需 npm 依赖），写 `test-hub/build-info.json`（`version = GITHUB_SHA`），跑 `python3 test-hub/package.py release/test-hub.tgz`（包含全部依赖闭包与 `build-info.json`）。`deploy/test-hub/upload.py` 沿用 `ANZHI_DEPLOY` SSH 严格 hostKey pin 与主备路由，上传到 `D:/.runtime/testhub/incoming/<32hex>/app.tgz` 并用 `activate-remote.ps1` 激活：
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
  参数：`enabled`（总开关，默认 `true`；未打标签机器不受多实例影响）、`targetPercent`（默认 65）、`hardCapPercent`（默认 70、上限 70，同时下发给多实例机器共享受管租约的 Job Object CPU 组作为 OS 总 CPU 硬顶）、`maxInstances`（默认 3）、`deadbandPercent`（默认 10，目标下沿 = target−deadband）、`minExpandIntervalMs`（默认 15000，两次向上扩路最小间隔）、`minFreeMemMbPerInstance`（默认 2048，内存准入保留）。规则：CPU 低于目标下沿时按间隔平滑补 1 路靠近预算；落在目标区间保持不加；高于目标暂停加路；达到硬顶停领新单（不杀健康在跑任务）。所有多实例单元共享一个外层受管租约（子进程经 `XIAOWANG_HEAVY_LEASE` 直通进入同一 Windows Job Object CPU 组），并使用独立 `slotKey` 检出子目录避免 `game-client/dist` 互踩，任务结束后安全清理该子目录（不触碰种子 `node_modules`）。
- **管理页展示**：节点卡片展示 CPU、执行/预留/空闲槽、内存（可用/总量）、TestAgent 工作目录所在盘剩余空间（例如 D 盘任务只显示 D 盘盘符与空间）、标签与运行状态（离线/已禁用/执行中/空闲可派发等）。展示数据与内存准入（`minFreeMemMbPerInstance`）之外，硬盘空间纯展示不参与任何调度判断。
- **完整错误与跨机证据**：
  - TestAgent 执行 `game-e2e` 使用独立 `runDir` 与产物目录（视觉分片照旧，普通 E2E 用 `batchEnvOverrides` 隔离），失败时在 `done` 前把关键证据（`error-context.md`、`manifest.json`/报告 JSON、日志与有限截图，单文件 ≤2MiB、单单元 ≤12MiB、≤48 个）上传到 Hub `<dir>/evidence/<unitId>/`，并在结果里附带脱敏 `outputTail`（服务端 `error` 上限放宽到 4000）。
  - 查看失败日志/输出：`node.exe test-hub/cli.mjs logs <批号> [--unit <id前缀或文件子串>] [--out <目录>]`（成功取数退出码 0）。
  - 下载跨机失败证据到本地直接阅读截图与 `error-context.md`：`node.exe test-hub/cli.mjs evidence <批号> [--unit ...] --out <目录>`。
  - 只补原批失败单元（动态视觉自动只带失败分片）：`node.exe test-hub/cli.mjs submit --repo xiaowang --branch <分支> --id <新uuid> --retry-failed-from <原批uuid> --full`。
  - 只跑指定分片：`--test <spec路径> --visual-shard <spec路径>=0,3,6`。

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

在包含 TestHub 的工作树运行以下命令，或在已安装的 app 目录执行。账号配置来自本机用户目录下的 `.testhub/cli.json`，也可以用 `TESTHUB_CONFIG` 选择配置。不要把凭据传在命令行或放进仓库。

```powershell
node.exe test-hub/cli.mjs nodes
node.exe test-hub/cli.mjs submit --repo xiaowang --branch test/example --test tools/testing/tests/bounded-read.test.mjs
node.exe test-hub/cli.mjs list
node.exe test-hub/cli.mjs status <批号> --full
node.exe test-hub/cli.mjs watch <批号> --after <cursor>
node.exe test-hub/cli.mjs report <批号>
```

- 每次提交记录批号、分支、SHA 和测试选择。可自带 UUID 作请求 ID。重复提交同一请求时用同一 ID，网络中断先查询。等待结束不会取消任务。
- 主 Agent 只需仓库、分支、选择器和批号。机器上线、离线、CPU 高、静默、排队与接管只更新看板，不触发唤醒。TestAgent 只向已配置的 Hub 建立出站连接，没有对外的 Shell 接口。
- 节点以当前用户的管理员令牌运行，仅接入可信仓库、经过审查的分支与授权用例。测试代码能使用该用户的权限。服务器和客户端只接收登记的仓库别名、精确分支和选择器，禁止传任意命令。模型宿主使用事件等待，服务器不接受任意唤醒命令。
- 服务目录独立于每日测试目录。AnZhi 通过独立 Gateway 对接 FRP。服务端使用私有的 `server.json`，每台客户端使用各自的 `agent.json`。安装脚本 `register.ps1` 按角色注册当前用户的独立任务，不改变游戏服务。运维时先核对任务执行路径，避免误操作其它工作负载。

## 多任务合并验证

1. 按 Git 历史、变更树和已登记的证据确认每个任务的输入。隔离准备一次性 `test/*` 分支，保留原 Worktree。已经包含的内容不重复合并。冲突需要核实业务含义，不整文件选边。未提交的内容必须先纳入候选提交。
2. 获得推送授权后仅推测试分支。私库镜像模式在主控机 cli.json 配置 `"mirrorRoots":{"xiaowang":"D:/projs/xiaowang"}`。submit 和终态 result 自动核对 origin，走 HTTPS 上传 Git 增量包。首个提交的父节点在镜像中不存在时，先运行 `node.exe test-hub/cli.mjs sync --repo xiaowang --branch test/<候选> --base <镜像中已有的祖先SHA>`。只接受同名分支快进。执行中分支变化不改变已被固定的输入。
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

TestHub 在本机保存任务账本、结果和按分钟的 CPU 样本。以终态首次记录时间计算 30 天保留期。清理跳过活跃任务、有其它引用的单元和无法证明归属的文件。原项目的验收报告和 Git 仓库按各自规则保管。

## 运行与保活

- 使用 Node 24。平台入口只监听回环，公网入口只接受 HTTPS 和 WSS。凭据由用户目录下的独立配置提供，每机不同，不能复制进安装包。服务配置包括 `port`、`dir`、`adminToken`、`agents`（机器标识到独立令牌）、`repos`（仓库别名到 path、profile，可加 remote 或 refPrefix）。客户端配置包括 `machineId`、`url`、`token`、`dir` 和 `repos`。CLI 配置包括 `url` 和 `adminToken`。
- 仓库 profile 可选 `node`（Node 测试文件）、`maven`、`gradle`（完整 Java 测试类名）和 `xiaowang`（按项目入口运行）。运行时及对应依赖需在各节点准备好。TestClient 使用自己的检出目录，按 SHA 复用，锁文件匹配时链接种子依赖。只接入可信代码。执行任意仓库代码不具备沙箱隔离能力。
- 从项目根目录执行 `python.exe -X utf8 test-hub/package.py <新的压缩包路径>`。解包到独立应用目录。仅在确认节点空闲后切换执行版本。安装目录中的 `register.ps1 -Role Hub`、`register.ps1 -Role Agent`、`register.ps1 -Role Dashboard` 分别注册当前用户的任务。相同任务名但路径、动作或所有者不符时停止。
- 任务默认使用 S4U 开机启动。若已确认某节点仅在 S4U 下出现 Git 无法退出，可在空闲时用 `activate.ps1 -Role Agent -AgentLogonType Interactive` 选择当前用户登录启动，仍要求 Highest。后续更新保留所选模式，显式传 S4U 可切回。Interactive 用户注销期间由 Hub 转派，适合有常驻登录的节点。客户端要求管理员权限，其他角色权限不足可退到登录触发。再加每分钟定时触发及失败重启，在运行的实例忽略重复触发。维护时先停止派单并等在途任务收尾。仅停止任务会被重复触发拉起。用 `Get-ScheduledTask -TaskName XW-TestHub-*` 检查状态和触发器，再用 `nodes` 查新鲜心跳。
- 客户端每 3 秒上报 CPU，每 5 秒续约。失联按租约回收。仅未完成组需要重领，组内不保存浏览器状态。连续 120 秒无输出在看板提示。E2E 采用受管执行时限，静默本身不终止浏览器测试。其它任务按 5 分钟和预计时长三倍中较长值处理静默。已运行进程先终止并确认，或等租约到期后接管。
- `status <批号> --full` 返回 `inputs`、`units`。通过 `machineId`、`attempt`、`files`、`prepareMs`、`executionMs`、`failureKind` 和 `error` 定位问题。准备耗时从授予租约算到收到实际进程启动确认，含传输和检出。耗时估计用于排队参考。查询 `GET /v1/history/<机器标识>?since=<毫秒时间戳>` 需管理令牌。
- watch 通过有鉴权的长轮询订阅，自动续等并重连，带上次游标只返回新增失败或终态。不传游标时首次补发已有失败。wait 提供有时限的单次等待，124 表示超时。宿主需能接收任务完成事件，关闭的模型进程无法由此启动。\n- report 是只读报告，按 SHA 和类型汇总任务组、选择器数与错误。仅有进度数据的组计入用例统计，失败组不能推定所有用例失败。result --full 另做提交差异分析，包含 report 和 increments。

## 按提交追踪增量

用 `status` 查询不会派发新任务。原批到终态后，`node.exe test-hub/cli.mjs result <批号> --full` 用服务器端的分支最新提交与原批各分支已测提交比较。已配置 remote 时直接拉取，私库模式由已配置 mirrorRoots 的 CLI 校准镜像。相同提交无需追加。变更通过项目影响分析选出增量，返回 `increments` 中的 base、head、changed、jobId、review。相同父批、分支和提交对重复领取不会重复提交。当同仓库、单分支、同一 SHA 和完整选择器集合已有无前置依赖的排队、运行中或通过批次，自动补测会返回其 jobId 并标记 reused，显式提交仍可独立复现。新的增量运行结束后应对该子批继续取结果。不能确定影响范围时检查 review，保留原 SHA 的事实，不能把原成绩当成新 SHA 已通过。
