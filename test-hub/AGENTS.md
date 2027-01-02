# AGENTS.md — TestHub 测试分发与公开 CI 仓规则

适用于 `test-hub/` 开发、运维与所有经 TestHub 调度测试的 Agent。仓库级通用红线见根目录 [AGENTS.md](../AGENTS.md)；接口字段与退出码契约见 [API.md](API.md)，部署、种子同步与 TestAgent 运维手册见 [README.md](README.md)。

## 1. 唯一测试入口与 Agent 轻量调用

- **唯一入口**：AI Agent 的所有测试套件（Vitest 单测、Playwright E2E、工具测试）统一由 TestHub 执行，不在本机直接跑测试套件、不转本机 `verify`/`command.mjs` 跑套件、不做本地时间估时。
- **默认一条命令跑到终态**：
  ```bash
  node test-hub/cli.mjs run --branch <已推送分支> --test <路径1> --test <路径2>
  # 大批列表用 --tests-file <json或文本>；全量用 --suite full；本地等待超时续等用 --resume <批次id>
  ```
  - 退出码：`0` 全部通过；`1` 真实测试失败/阻塞/取消（JSON `failures` 带真实失败文件 `file`、组内 `files` 与 `outputTail`）；`3` Hub 预估超 30 分钟（`estimatedHubSeconds > 1800`，`requiresUserConfirmation=true`）须先询问用户同意后再加 `--yes` 提交；`124` 本地等待超时（批次仍在 TestHub 跑，用 `--resume <id>` 续等，绝不重复提交）。
  - `run` 内部自动完成：预估与 30 分钟确认门禁 → 幂等 UUID 提交与瞬时错误退避重试 → `/v1/jobs/<id>/wait` 服务端长轮询（分段 `timeout<=30s` 避开 Cloudflare 100s 524，统一 `isTransientHttpError` 含 HTTP 524 自动按原游标退避重连，不重提批次）→ 仅对 `started:false` 基础设施未执行项自动按 `--prefer physical` 补跑（最多 2 次，合并进最终摘要；真实 `failed` 绝不自动重跑）。
  - 手工分步调试用 `submit` → 后台 `watch` → `result` / `report`。入参只传分支、测试选择器（单次去重 ≤512；全量传 `--suite full`）与可选 `prefer`（`physical`：物理池在线即全排物理池，全离线才回退 GA；`ga`：GA 正权重 ×4；默认不传按权重分配）。**无对外直触 GA 或指定物理机的接口。**

## 2. 通信、统一单元结构与管理页约束

- **Socket.IO 统一通信**：Hub、物理机 TestAgent 与运维脚本的实时通道统一走 Socket.IO（只经 `test-hub/socket.mjs` 封装，Hub 用 `socket.io`，客户端用 `socket.io-client`，自包含 ESM vendor 分发；控制操作只走 Socket.IO，无 HTTP POST 后备；静态守卫见 `test-hub/tests/testhub-architecture.test.mjs`）。TestAgent 只主动连 Hub，不开入站端口。GA 是公开仓 CI runner，不装 TestAgent、不连 Hub。生产 Hub Base URL 为 `https://star-test.example.invalid`（独立域名根路径、无 `/testhub` 前缀，Engine.IO 路径 `/v1/agent/io`；旧 `https://ci.example.invalid:666/testhub` 已停用）。
- **详细结果与性能约束**：成功与失败单元都带 `caseSummary` 计数与 `outputTail`（`done` 内只放标量/计数，不放超 512 的数组以免 `validateJsonTree` 拒绝）；逐用例明细经 `test-results.json` 在 HTTP 证据通道上传，读取统一走只读 `GET /v1/jobs/<id>/results`（`state`/`limit`/`after` 分页）与 `GET /v1/units/<id>/result?cases=...` 或 CLI `details`（查询勿用会触发增量的 `POST /result`）。60 号视觉媒体产物体量大，只在显式 `--retain-visual-evidence` 时上传并落在 `visual/` 子目录独立配额下，日常批次默认零媒体上传。
- **统一单元数据结构**：物理机与 GA 单元对外返回统一字段：`machineId`、`machineKind`（`physical` / `ga`）、硬件信息（`cpuModel`/`cpus`/`memTotalMb`/`gpuModel`）、`state`、`error`、`durationMs`、`progress`、`traceId`。同一批次混排物理与 GA 归并为单一 `id` 与单张看板批次卡；**绝不暴露 GA token、GitHub URL/runId 或直触 GA 接口**。
- **权重调度与固有物理项**：物理单机默认 `weight=5`，GA 默认 `weight=100`（`0` 为关闭权重派发）。FPS/帧率性能测试（`*fps*`、`performance.spec`）、动态视觉分片、固定 token（`@docs`/`@game-build` 等）与非 `xiaowang` profile **恒走物理机**（FPS 硬禁虚拟显卡物理节点，软优先空闲独显）。
- **管理页与看板**：只用 HTTP GET 轮询（禁 WebSocket/SSE）。物理机网格首卡为 AnZhi Server 纯展示卡（`displayOnly=true`，不进 `nodes`、不派单、无设置按钮）。物理机弹框编辑备注/启停/权重/标签；GA 仅在「GA 设置」弹框改 `weight`/`maxParallel`/`owner`/`repo`/`workflowId`/`ref`。写操作经 `settingsWrite` 白名单（路径正则校验、页面内存 Bearer、不落浏览器存储或 URL），页面报错经免 token 限流接口 `reportPageError`（固定 `./v1/error-logs`）。批次列表默认选可见第一条（最新）；详情头部展示「执行耗时」。

## 3. GA 公开仓原生 CI 约束（B1）

- **公开测试镜像仓**：`RockyLOMO/edge-node-kit`（PUBLIC）。调用方只需将分支 push 到私有 `origin`，Hub 服务端通过 `branchRemotes` 拉分支锁 SHA，再经 `buildPublicMirror`（白名单 + 脱敏 + 秘密扫描门禁）推送不可变快照分支 `dispatch/<sha>`（绝不改公开 `main`，不通过秘密扫描不推）。严禁手工拷贝本地文件绕过 `test-hub/scripts/sync-public-mirror.mjs` 往公开仓推送。
- **单向调度，GA 绝不连私服**：方向仅为 **Hub → GitHub REST API 单向**。公开仓 Secrets 保持 0，私服域名统一脱敏为 `.invalid`。`workflow_dispatch` `ref` 固定公开仓 `baseRef`（默认 `main`，workflow 来自 `test-hub/runner/test.yml`），Job 内 `checkout_ref` 检出 `dispatch/<sha>`，共享 `concurrency.group`（不设 `cancel-in-progress`）使跨批次串行排队不放大并发。
- **并发与安全预算**：`maxParallel` 默认 5（可配 `1..20`），单 run `shards = min(maxParallel, 文件数)`、`strategy.max-parallel <= 20`、`permissions: contents: read`、checkout `persist-credentials: false`、第三方 action pin 完整 SHA、`runs-on: ubuntu-24.04`、单 job 超时 ≤60m（外层 `timeout 50m`）。显式文件严格区分 `game-unit`/`server-unit`（`.test.ts`）与 `game-e2e`（`.spec.ts`），无匹配文件跳过不回退全量；多 E2E 分片共享一次 `game-build` 产物。
- **音频缓存**：音频不进公开 git/LFS，由 Hub 按音频 tree OID 算 `packHash` 复用或上传 `edge-node-kit` Release（tag `assets-audio`），写入快照分支 `.ci-audio-pack.json`，Runner 侧配合 `actions/cache` 恢复。
- **真实结果与合规**：GA 仅 `E2E_TIMEOUT_SCALE=2` 放宽技术等待上限，不改产品时钟或断言；按 tag 关联 run 并解析 Job 日志 `XW_HOST_CHUNK`/`XW_RESULT_CHUNK` 入库 `unit_runs`。禁止秒级循环触发、超量堆叠或跑无关负载。

## 4. 执行进程、统一工具链、自动升级与 24h 错误日志

- **排队唯一在 Hub，CPU 组硬顶 ≤70%**：TestAgent 不自行排队/选机/重试，不写本机 `scheduler.json` heavy lease。多实例（`offer.sharedLease`）经 `test-hub/testagent/lease.mjs::createLeasePool` 复用 `tools/agent/resources.mjs::withCpuGroup` 创建单个 Windows Job Object CPU 组（硬顶 ≤70%），经 `XW_TESTHUB_CPU_GROUP` 传给 `command.mjs` 挂入同组；单实例由 `runGuarded` 管理私有 Job Object（≤70%）。`command.mjs` 与 `verify` 共用 `unitWorkerArgs`（默认 `--maxWorkers=2`）与 `quarantineArgs`。
- **统一 Git/Bash/tar 工具链**：Windows 物理 TestAgent 与 Hub 统一经 `test-hub/toolchain.mjs` 安装校验官方 `PortableGit 2.56.1.2`（SHA-256 钉死，先拉 Hub `/v1/toolchain/windows-git` → 回退 GitHub → 回退 PATH），仅前置注入子进程 `PATH`，不改系统全局 PATH；脚本不写 bsdtar/WSL 分叉。
- **主入口判定与防事件循环冻结**：所有入口判断直接运行主脚本统一走 `test-hub/entry-point.mjs` `isMainModuleEntry`（`realpath` 穿透软链接/junction），禁各入口自写 `process.argv[1]` 字符串比较；TestAgent 数据保留清理默认经 `retention.mjs` `sweepTestDataRootsAsync` 在 Worker 线程执行（同一 `sweepTestDataRoots` 引擎），首轮 `health` 完成后才发首个 `pull`（详见 [README.md](README.md) 中「TestAgent 入口判定与首心跳时序」与公共能力表）。
- **TestAgent 自动升级**：Hub 发布 40 位 SHA 新版后经 Socket.IO `health` ACK 下发 `agentRelease`；TestAgent 从 `/v1/agent-release/package` 拉包验 SHA-256 与模块预检 → 停止 `pull` 软排空 → 独立 `self-update.ps1` 换文件并以原 `Start-ScheduledTask` 重启（保留 `Interactive`/`S4U`、失败自动回滚），详见 [README.md](README.md#testagent-自动升级自拉自更新)。
- **TraceId 与 24h 错误日志**：TestAgent、Hub 与看板报错复用 `shared/gm/client-error-core.mjs` 写同构 JSONL（`<dir>/logs/testhub-error-YYYY-MM-DD-HH.jsonl`，**仅保留 24 小时**自动清理）；HTTP 头 `x-b3-traceid` 贯通 CLI/Hub/Socket.IO/TestAgent（对应 `units[].traceId`），统一排查命令：`npm run --silent diagnostics -- --file <dir>/logs --trace-id <id> --json`。批次账本与 `unit_runs` 本地保留 30 天。
- **测试机 SSH 维护红线**（仅用于经授权的安装维护，日常测试/传码严禁走 SSH）：连接表唯一来源 `.ci-keys\ssh\public-access.md`（仓库外不入库，每次现读不缓存），只取「入口」栏 STCP 本机 `127.0.0.1:2201`–`2204`（需本机 frpc 在跑），不走公网/内网直连/已关 `601x`；凭据与路径不进日志或仓库。
