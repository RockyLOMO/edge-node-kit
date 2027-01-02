# TestHub 统一 API（调用方唯一入口文档）

> **核心原则（强制）**：**TestHub server 负责全部调度逻辑与测试时间预估，调用方都是轻量 HTTP API 客户端。**
> 本地主模型 / AI Agent 只调用本文接口（或等价轻量封装 `test-hub/cli.mjs`），不在本地做测试时间预估、不选机、不判断 GA 是否可用、不决定分片或重试策略。
> **分支与执行环境也完全收口**：agent 只需把代码 `git push` 到自己的分支后传 `branches` 分支名；从远端拉取分支、锁定 SHA、GA 代码快照、音频资源准备与并发控制全部由 Hub 服务端完成。调用方只需指定任意分支名（`feat/*`、`fix/*` 等均可）与测试选择器，不需要关心公开镜像仓 `main`、音频包或 GA 配额。

本文面向调用方（AI Agent / 本地主模型 / 运维脚本）。物理机与 GA（GitHub Actions 原生公开 CI）在对外接口中是**完全同构的统一数据结构**：
- 入参最多只能传可选的 `prefer`（`'ga' | 'physical'`：`physical` 时物理池有在线权重即全部排物理池、全离线才回退 GA；`ga` 为 GA 权重 ×4 倾向），最终由服务端按权重与固有规则决定；
- 返回统一抽象数据结构，包含 `machineId` / `machineKind`（标识走哪类机器）与硬件信息（`cpuModel` / `cpus` / `memTotalMb` / `gpuModel`）、统一 `state` / `error` / 时间字段 / `traceId`；
- **绝不对外暴露** GA 连接信息、GitHub token、GitHub runId / `externalUrl` / `htmlUrl` 或任何「直接触发 GA」的接口。

---

## 1. 接入、鉴权与 TraceId

- **Base URL**：生产 Hub 为 `https://star-test.example.invalid`（独立域名根路径，**不带 `/testhub` 前缀**；内网/本机回环 `http://127.0.0.1:17471`）。下文路径均相对 Base URL（如 `POST /v1/jobs` 即 `<base>/v1/jobs`）。旧地址 `https://ci.example.invalid:666/testhub` 已停用。
- **鉴权**：除标注「公开」的接口外，均需请求头 `Authorization: Bearer <adminToken>`。令牌从本机配置读取（`TESTHUB_CONFIG` 环境变量指定路径，默认 `~/.testhub/cli.json`，内容为 `{ "url": "...", "adminToken": "..." }`），**不要把令牌写进命令行参数、日志或仓库**。
- **TraceId（`x-b3-traceid`）**：
  - 请求可带 `x-b3-traceid`（16 或 32 位非全零十六进制），Hub 原样沿用；不带或格式非法时 Hub 自动生成新的 32 位 hex。
  - 所有 HTTP 响应头都带 `x-b3-traceid`（错误响应 JSON 的 `traceId` 字段同源返回）。
  - `cli.mjs` 单条命令内所有 HTTP 请求共享同一个 traceId；报错时 stderr JSON 含 `traceId`。
  - 批次摘要含顶层 `traceId`（提交链路 traceId）与每个单元的 `units[].traceId`（该测试单元在 TestAgent 上的执行 traceId；物理机单元与 TestAgent 本地日志里的 `traceId` 完全一致，GA 单元未接入 TestAgent 日志时为 `null`）。
- **通用错误响应**：非 2xx 返回 `{ "ok": false, "code": "INVALID_REQUEST", "error": "...", "traceId": "..." }`。

---

## 2. AI Agent 标准流程

**所有测试都在 TestHub 执行**；Agent 只做轻量 HTTP/CLI 调用，不在本机直接跑测试套件、不做本地时间估时、不选机、不决定分片。

### 2A. 一键到终态（推荐默认）：`node test-hub/cli.mjs run`

```bash
node test-hub/cli.mjs run --branch <已推送分支> --test <文件1> --test <文件2>
# 或 --tests-file <JSON数组/文本文件>；或 --suite full（服务端枚举该分支全部测试文件）
# 大批量后台挂起等待这一条命令结束即可
```
- `run` 是 `test-hub/cli.mjs` 内封装的一键客户端流程：内部先调 `/v1/estimates` 做 30 分钟确认门禁检查（`requiresUserConfirmation=true` 且未传 `--yes` 时不提交），再自动带固定幂等 `id` 调 `POST /v1/jobs`（网络超时/5xx/524 自动用同一 `id` 重试），然后用 `GET /v1/jobs/<id>/wait` 服务端长轮询等待（游标完全内部管理；单次挂起分段为 `timeout<=30s` 以避开代理约 100s 超时，遇 Cloudflare `524` 或其它瞬时网关/网络错误按 `isTransientHttpError` 退避并按原游标重连，绝不重新提交批次，不输出中间事件），最后只向 stdout 输出**一行最终结果 JSON**。
- **退出码**：`0` 全部通过；`1` 真实测试失败/阻塞/取消（输出含 `failures` 清单，真实失败绝不自动重跑）；`3` 需用户确认（结果 JSON `code: "NEED_USER_CONFIRMATION"`，询问用户后加 `--yes` 重跑同一命令）；`124` 本地等待超时（输出带 `resumeHint`，用 `node test-hub/cli.mjs run --resume <批次id>` 续等，不重新 estimate 或提交）；`2` 参数或接口错误。
- **基础设施未执行自动补跑与合并结果**：`run` 内部与 Hub 服务端都会处理“run 结束但 GA matrix 分片被跳过、文件 `started:false` 无结果”的情况——未执行文件自动单独重派（偏好物理池，最多 2 次自动重试），已通过结果保留，正常不会把这类跳片当成最终失败抛给 Agent。发生补跑时，`run` 最终 JSON 由原批与补跑批按文件/视觉分片合并去重（`mergeRetrySummaries`），`units`/`total`/`counts`/`status`/`failures` 反映**全部测试**而非只显示补跑子批，并附 `originalJobId`（首批号）与 `batchChain`（全部批次号链）；`id` 仍是最后一棒批次号。
- **`run` 失败清单字段**：`failures` 每项为 `{ file, state, error, files?, outputTail?, branch?, machineKind? }`（最多前 20 条）：`file` 由 `pickFailureFile` 从 `outputTail`/`error` 中匹配组内真实失败文件（匹配不到回退组首），`files` 在多文件组时给出组内全部文件，`outputTail` 由 CLI 自动经 `GET /v1/units/<unitId>/result` 拉取（末尾 ≤2000 字符，无需再发一次 `logs`）。

### 2B. 底层分步 HTTP 接口（`run` 内部使用，也可手工调用）

1. **预估（只读）**：`POST /v1/estimates`（或 `node test-hub/cli.mjs estimate`）。
   - 门禁只用 `estimatedHubSeconds`：`requiresUserConfirmation: true`（`estimatedHubSeconds > 1800`，超 30 分钟）须先询问用户确认。`estimatedLocalSeconds` 与 `requiresTestHub` 为参考信息字段，不作为选择本地执行的依据（Agent 所有测试都在 TestHub 跑）。
2. **提交**：`POST /v1/jobs`（或 `cli.mjs submit`），推荐显式传固定 UUID `id` 以便超时重试幂等返回同一批次。
   - **分支只需 push 到远端**：`branches` / `--branch` 支持任意分支前缀（如 `feat/...`、`fix/...`、`test/...`，单次 1..8 个）；全部由 Hub 服务端 `branchRemotes` 从远端拉取并锁定 SHA，CLI 不做任何本地镜像同步。
   - **大批测试列表与全量套件**：`--tests-file <文件>`（每行一个选择器或 JSON 字符串数组，空行与 `#` 注释忽略）与 `--test` 合并去重（≤512 个）；跑全量套件用 `--suite full`（由服务端枚举分支全部测试文件，不受 512 上限约束，不能与 `--test`/`--tests-file`/`--retry-failed-from` 同用；`--suite full` 与 `--full` 输出不截断含义不同）。`tooling` 选择器支持 `tools/agent/tests`、`tools/testing/tests` 与 `test-hub/tests` 下的 `.test.mjs`。
   - 参数错误返回 `400`；分支规划失败返回 `400 PLAN_FAILED`（`error` 含可读原因，不含 token 或本机绝对路径）。
3. **实时结果通知（HTTP 长轮询，由服务端挂起）**：把 `watch` 挂为后台任务，或直接调用 `GET /v1/jobs/<id>/wait?after=<cursor>&timeout=...`。
   - Hub 服务端持有该长轮询连接不返回，直到**出现新的失败/阻塞/取消单元**或**整批到达终态**时立即响应——agent 无需定时来问。
   - `cli.mjs watch <id> [--after <cursor>]` 内部每轮订阅窗口为 480 秒（单次 HTTP `/wait` 挂起分段为 `timeout<=30s`，避开 Cloudflare 约 100s 代理 524 超时），窗口空等或分段空返回都由 CLI 静默携带最新 `cursor` 续等，**不退出、不输出、不打扰模型**；只有新增失败/阻塞/取消或批次终态时才退出进程，从而唤醒作为后台任务宿主的主模型。遇 `524`/`502`/`503`/`504` 等瞬时错误（统一走 `isTransientHttpError`）与网络错误自动退避重连（不重试非瞬时的 4xx）。`wait` 子命令（`runWait`）单次长轮询同样分段 ≤30s 并对瞬时错误自动退避重试至 `--timeout` 预算耗尽（退出码 `124`）。
   - **`watch` / `status` / `result` 默认精简输出**（省主模型上下文）：非 `--full` 时只输出 `{ id, repo, traceId, status, done, safeToWait, cursor, total, counts, machines, failures, alerts, etaSeconds, ...extra }`，其中 `failures` 包含 `failed` **以及 `blocked`、`cancelled`** 单元，每项为 `{ file, state, error, files?, branch?, machineKind? }`（`run` 命令还会自动补 `outputTail`；最多前 20 条，超出带 `failuresTotal`）——被失败/阻塞事件唤醒时直接在输出里就能看到原因，无需再发请求；`submit` 默认返回同样精简摘要并附 `submitted: true`；需要全部 `units` 明细时加 `--full` 或直接调 HTTP 接口。
   - 收到唤醒（`watch` 退出或 `wait` 返回非空增量）后：失败可先 `report` / `logs` / `evidence` 定位并重跑，整批结束调用 `result` 领取报告与增量核对。
4. **重跑失败**：`POST /v1/jobs` 传 `retryFailedFrom: "<原批id>"`（或 `cli.mjs submit --repo ... --branch ... --retry-failed-from <原批id>`），只重跑原批 `failed` / `blocked` / `cancelled` 单元。

CLI 退出码：`0` 成功/通过（`watch` 因新增失败事件唤醒也为 `0` 且 `reason: "event"`，需看输出中的 `failures` 与 `status`），`1` 批次终态有失败/阻塞/取消（或初次 `watch` 即发现未通过单元），`2` 参数或接口错误，`124` 单次 `wait` 超时（`watch` 内部已处理 124 续等，不会把 124 暴露给模型）。

---

## 3. 测试预估接口 `POST /v1/estimates`

只在 TestHub server 侧计算：使用 Hub SQLite `unit_runs` 历史样本（每个文件最近 ≤20 条 `passed` 记录取中位数、每种测试 `kind` 最近 ≤200 条取中位数，无样本时用类型基准值），结合服务端当前在线物理权重/槽位与 GA 权重分配模拟，算出**本地串行耗时**与 **TestHub 墙钟耗时**。

- **权限**：`Bearer adminToken`；**不建批次、不触发任何任务**：传显式 `tests` 时纯内存计算不读 git；传 `suite: 'full'` 时服务端拉取指定分支 ref 并只读枚举 commit 文件列表后计算。
- **请求体**（只允许下列字段，多余字段返回 400）：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `repo` | string | 是 | 仓库别名，如 `"xiaowang"`（须为 Hub `repos` 中登记的别名） |
| `tests` | string[] | 条件必填 | 测试选择器列表，1..512 个（文件路径如 `game-client/tests/unit/home/a.test.ts`，或固定 token `@docs`、`@game-build` 等）；`suite: 'full'` 时须省略或传 `[]` |
| `suite` | string | 否 | 仅支持 `'full'`：由服务端枚举分支全部测试文件（`game-unit`/`server-unit`/`game-e2e`/`tooling`），不受 512 上限约束 |
| `branch` / `branches` | string / string[] | 否 | 仅与 `suite: 'full'` 搭配：指定预估分支（默认 `['main']`，`branches` 1..8 个）；不带 `suite` 传这两个字段返回 400 |
| `prefer` | string | 否 | `'ga'` 或 `'physical'`，与 `POST /v1/jobs` 同一 `allocateExecutionTargets` 规则参与预估模拟（`physical` 时物理池在线即全排物理池，影响 `estimatedHubSeconds` 与确认门禁） |

- **响应示例**：

```json
{
  "ok": true,
  "repo": "xiaowang",
  "selectorCount": 12,
  "filesCount": 12,
  "sampledFiles": 10,
  "estimatedLocalSeconds": 420,
  "estimatedHubSeconds": 95,
  "requiresTestHub": true,
  "requiresUserConfirmation": false,
  "thresholds": { "localMaxSeconds": 300, "confirmSeconds": 1800 },
  "breakdown": {
    "physicalSeconds": 180,
    "physicalParallelSlots": 6,
    "physicalItems": 3,
    "gaSerialSeconds": 240,
    "gaDispatches": 1,
    "gaWallSeconds": 95,
    "effectiveWeights": { "ga": 100, "physical": 15 }
  }
}
```

- **字段口径**：`estimatedLocalSeconds` 为本地串行总耗时参考估算秒数（`requiresTestHub` 仅为其 `>thresholds.localMaxSeconds` 的参考布尔标记；两者都是参考信息字段，不作本地/Hub 执行位置分流依据，AI Agent 所有测试都在 TestHub 跑）；`estimatedHubSeconds` 为按权重分到物理池与 GA 后两边并行墙钟的最大值秒数（30 分钟确认门禁基准，`>thresholds.confirmSeconds` 即 `requiresUserConfirmation=true`）；`thresholds` 为上述参考阈值与确认门禁阈值的常量回显；`sampledFiles` 表示有多少个文件命中了真实历史样本。

---

## 4. 触发任务与重跑 `POST /v1/jobs`

**这是调用方唯一的任务提交入口**（`retryFailedFrom` 也在同一接口完成重跑）。服务端解析分支精确 SHA、按权重与固有规则把单元分配到物理池和 GA，合并为**一个统一批次 `id`** 返回。

- **权限**：`Bearer adminToken`。
- **请求体**（只允许 `JOB_FIELDS` 内字段，传其它字段如 `cloudEligible`、`requireLabels` 一律 400）：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `repo` | string | 是 | Hub 登记的仓库别名（`xiaowang` 走项目受管入口） |
| `branches` | string[] | 是 | **1..8** 个分支名（如 `["feat/202612-74"]`；`plan` 单次执行上限 8，更多请分批提交）。已 `git push` 到仓库远端即可；Hub 配置了 `branchRemotes` 时由服务端自动拉取并锁定精确 SHA（也兼容旧的 `test/*` `/v1/mirror` 模式） |
| `tests` | string[] | 条件必填 | 1..512 个测试选择器；当传了 `retryFailedFrom` 或 `suite: 'full'` 时可省略或传 `[]`（`suite: 'full'` 时不允许传非空 `tests`） |
| `suite` | string | 否 | 仅支持 `'full'`：服务端从分支 commit 文件树枚举全部测试文件（`domain.mjs` `fullSuiteSelectorsFromFiles` 按 `PATH_PATTERNS` 单源过滤），多分支取并集去重后走同一 `plan`/`groupPlan` 规划链路；不能与 `retryFailedFrom` 同用 |
| `id` | string | 否 | 调用方自带 UUID（请求幂等键）。相同 `id` + 相同指纹返回原批次；相同 `id` + 不同内容返回 409 `ID_CONFLICT` |
| `prefer` | string | 否 | `'ga'` 或 `'physical'`。`physical`：物理池有在线权重时全部进物理池（含 GA 可执行项），物理池全离线才回退 GA；`ga`：GA 权重 ×4 倾向（非独占），最终由服务端按权重与固有规则决定 |
| `retryFailedFrom` | string | 否 | 原批次 UUID（重跑专用）。只挑原批 `failed`/`blocked`/`cancelled` 单元；动态视觉单元只带失败分片；跨通道自动归一（例如原 GA 失败项可重跑到物理或 GA，由服务端权重决定） |
| `afterJob` | string | 否 | 前序批次 UUID。服务端锁定本批提交与选择器，前序到达终态后自动派发；等待期间 `waitingFor` 为前序 id |
| `domains` | string[] | 否 | 按业务域过滤测试文件（如 `["home","supermarket"]`） |
| `visualShards` | object | 否 | `{ "<spec.ts路径>": [0,3] }` 指定动态视觉分片下标；不存在的分片返回 400，不静默少跑 |
| `visualCases` | object | 否 | `{ "<spec.ts路径>": ["<64位hash>"] }` 指定动态视觉用例子集 |
| `balanceVisual` | boolean | 否 | 动态视觉分片是否按历史耗时均衡（默认 `true`） |
| `warmServer` | boolean | 否 | 分到物理机执行的 `game-e2e` 是否使用 TestAgent 常驻 server 池（默认 `true`；GA 执行不涉及） |
| `retainVisualEvidence` | boolean | 否 | 动态视觉分片是否上传 60 号采集媒体产物（录像/逐帧）到 Hub 供发布门禁/审阅拉回（默认 `false`，日常批次零额外媒体上传；开启后成功与失败都恢复，CLI 传 `--retain-visual-evidence`） |

- **响应**：`200 OK`，返回 §6 的统一批次摘要（含 `cursor`、`units` 初始为 `pending` / `queued`）。GA 派发在后台异步完成（即使 GitHub 暂未响应也不阻塞提交 HTTP 返回），其单元立即以 `state: "pending"` 出现在 `units` 中，与物理单元同构。

---

## 5. 查询状态与实时长轮询

### 5.1 `GET /v1/jobs/<id>`（查询状态）
返回 `200` + 统一批次摘要（含 `cursor`）。批次不存在返回 404。只读，不触发任何调度或 GitHub 请求。

### 5.2 `GET /v1/jobs`（批次列表）
返回 `200` + 数组，每项为统一批次摘要。调用方日常定位自己的批次优先用 `id`，无需扫描列表。

看板/管理端分页搜索接口 `GET /v1/batches`（`Bearer adminToken`）支持查询参数 `limit`（1..200，默认 50）、`offset`（≥0，默认 0）、`machineKind`（`physical` / `ga`，按批次**实际包含的执行池单元**过滤：含物理单元的批次在 `physical` 下命中、含 GA 单元的批次在 `ga` 下命中，混合批次两边都命中）、`status`、`kind`、`machine`、`q`（关键词，≤120 字符），返回 `{ ok: true, total, limit, offset, items }`（把已关联的 GA run 折叠进对应统一批次卡并附 `ciJobs` 明细，未关联统一批次的 GA run 以 `source: 'ga-ci'` 单独出现）。

看板左侧搜索框下方的批次列表卡片排版与术语统一：
- **执行池标签在最前**：左上角依次是池标签 `物理机` / `GA` / `物理机+GA`（`batchPoolInfo`：优先按 `units[].machineKind` / `machineId` 判定，未关联 `runId` 的 GA 派发单元 `machineKind` 也为 `'ga'`，因此排队中即可标出 GA；兜底参考 `nodes` / `ciJobs` / `prefer`）与批号短码，右侧为状态徽标。
- **时间与耗时**：底部依次为 `创建时间 yyyy-MM-dd HH:mm:ss`（`YYYY-MM-DD HH:mm:ss` 本地时间完整格式）和**紧跟其后的** `耗时：N 分 M 秒`（右侧保留 `完成数/总数`）。
- **统一称「耗时」**：看板不再出现「已历时」「执行耗时」字样。列表卡片与详情「提交时间」KPI 副行统一用 `耗时：...`（`jobElapsedSpanMs`：终态 = 完成时间 − 提交时间（最晚单元完成 / GA Job `completed_at` 最大值），进行中 = 当前时间 − 提交时间并每秒刷新，绝无「即将完成」ETA 文案）。

### 5.3 `GET /v1/jobs/<id>/wait?after=<cursor>&timeout=<秒>`（长轮询订阅）
- **参数**：`after`（必填，取上次响应的 `cursor`）、`timeout`（可选，秒，范围 `0..600`，支持小数，缺省 `600`；传 `0` 立即返回当前摘要不挂起）。只接受这两个查询参数且不可重复（其它参数、重复参数、缺失/非法 `after` 均返回 400）。
- **立即返回条件**（满足其一即返回当前摘要 + 新 `cursor`）：
  1. 当前批次已到终态（`passed` / `failed` / `blocked` / `cancelled`）；
  2. `after` 与当前 `cursor` 不一致（意味着自上次以来出现了新的 `failed` / `blocked` / `cancelled` 单元，或批次刚变为终态）；
  3. 挂起达到 `timeout` 秒仍无变化：返回当前摘要 + 相同语义的 `cursor`（`status` 仍非终态）。调用方收到超时响应后**直接用新 `cursor` 静默续发 `wait`**，不需要输出或询问模型（`cli.mjs watch` 已自动这么做）。
- **为什么不用裸 WebSocket 推送或 agent 定时轮询**：长轮询把连接挂在 Hub 服务端，测试失败/完成时 `safeNotify` 立即触发响应；同时它仍是纯 HTTP，不需要调用方维护常驻连接进程，瞬时断线用同一 `after=<cursor>` 重连即可（`cursor` 由内容哈希派生，重连不丢事件、不漏新增失败）。

---

## 6. 统一返回数据结构（物理机与 GA 完全同构）

### 6.1 批次摘要字段（`POST /v1/jobs`、`GET /v1/jobs/<id>`、`wait` 返回主体）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 统一批次 UUID（无论内部混排了多少物理单元与 GA 单元，都是这一个批次号） |
| `repo` | string | 仓库别名 |
| `traceId` | string \| null | 提交批次的 traceId |
| `status` | string | 批次状态：`queued` / `running` / `passed` / `failed` / `blocked` / `cancelled`（终态时：有 `blocked` 优先报 `blocked`，否则有 `failed` 报 `failed`，否则全 `cancelled` 报 `cancelled`，全通过 `passed`） |
| `total` | number | 单元总数 |
| `counts` | object | `{ pending, reserved, running, committing, passed, failed, blocked, cancelled }` 各状态计数 |
| `units` | object[] | 统一单元数组（结构见 6.2，物理与 GA 字段完全一致） |
| `cursor` | string | 长轮询游标（传给 `wait` 的 `after` 或 `watch --after`） |
| `inputs` | object[] | `[{ branch, sha }]` 固定受测提交 |
| `branches` | string[] | 分支列表 |
| `submittedAt` | number | 提交毫秒时间戳 |
| `finishedAt` | number \| null | 批次完成毫秒时间戳（终态非空：取最晚单元完成 / GA Job `completed_at` / GA Run `updated_at`；非终态为 `null`）。终态批次耗时 = `finishedAt − submittedAt` |
| `etaSeconds` | number \| null | 粗略剩余秒数参考（终态为 0；仅供展示，不作门禁） |
| `safeToWait` | boolean | 是否适合继续挂起 `watch`/`wait`（非暂停、未终态、无 `NO_CLIENTS` 告警或存在在跑/GA 待完成单元） |
| `alerts` | object[] | 例如 `[{ "code": "NO_CLIENTS" }]`（非终态且有待派物理工作、无在线物理机、也无 GA 在执行） |
| `paused` | boolean | 仅暂停时出现，`true` |
| `prefer` | string | 可选：调用方提交时传入的偏好 `'ga'` 或 `'physical'`（仅倾向，非强制路由），未传时不出现 |
| `afterJob` / `waitingFor` | string | 有前序依赖时出现；`waitingFor` 非空表示正在等前序批次 |

**明确不返回的字段**：批次摘要不含 `ga`、`dispatches`、`externalUrl`、GitHub `runId`、GitHub token 或任何内部连接/触发对象。

### 6.2 统一单元字段（`units[]`，物理机与 GA 同一抽象结构）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `unitId` | string | 单元唯一 id（十六进制哈希） |
| `kind` | string | `game-unit` / `server-unit` / `tooling` / `game-e2e` / `node` 等测试类型 |
| `file` | string | 主测试文件路径（GA 单元恒为单文件；物理多文件组批时 `files` 含全部文件） |
| `files` | string[] | 该单元包含的测试文件列表（失败定位与 `retryFailedFrom` 以此为依据） |
| `branch` / `sha` | string \| null | 受测分支与精确提交 SHA |
| `state` | string | `pending`（排队/待派）/ `reserved`（已预留待启动）/ `running`（执行中）/ `committing`（提交结果中）/ `passed`（通过）/ `failed`（测试失败）/ `blocked`（环境/准备/前置阶段未通过导致未执行或结果缺失）/ `cancelled`（已取消） |
| `error` | string \| null | 失败或阻塞原因详情（GA 测试失败会列出前 3 条失败用例名与断言原因，GA `prepare` 未通过、git 准备失败原因、单测超时原因等也汇总在此字段） |
| `started` | boolean | 是否已开始执行 |
| `startedAt` / `finishedAt` | number \| null | 开始/结束毫秒时间戳（终态单元与终态批次摘要顶层均保证给出非空 `finishedAt`；GA 取 Job `completed_at`，缺失时退回 Run `updated_at` 与 Hub 回收落库时间） |
| `durationMs` | number \| null | 执行耗时毫秒 |
| `prepareMs` / `executionMs` | number \| null | 准备耗时 / 纯执行耗时（有数据时给出） |
| `machineId` | string \| null | 执行机器标识：物理机为其 `machineId`（如 `gj-pc`），GA 执行机为 `ga-ci`（尚未分配为 `null`） |
| `machineKind` | string \| null | `'physical'` 或 `'ga'`——**标识走了哪类机器**：GA 派发单元从 Hub 决定分给 GA 起 `machineKind` 即为 `'ga'`（即使尚未关联 `runId`，此时 `machineId` 仍为 `null`）；物理机单元分配后为 `'physical'`，未分配时为 `'physical'` 或 `null` |
| `cpuModel` | string \| null | 执行机器 CPU 型号（GA 从 Job 日志硬件块回收真实 runner CPU 型号） |
| `cpus` | number \| null | 执行机器逻辑 CPU 线程数 |
| `memTotalMb` | number \| null | 执行机器总内存 MB |
| `gpuModel` | string \| null | 执行机器 GPU 型号（无独显/无数据时为 `null` 或虚拟标识） |
| `progress` | object | 有用例计数时出现：`{ total, passed, failed, skipped }` |
| `traceId` | string \| null | 该单元的执行 traceId（物理机与 TestAgent 日志一致；GA 为 `null` 时以批次 `traceId` 关联） |
| `visual` / `attempt` / `failureKind` | 视单元类型 | 动态视觉分片信息（仅物理视觉分片）、尝试次数、物理失败分类（`product` / `infra` 等，GA 已把结论归入 `state`/`error`） |

---

## 7. 查询结果与重跑

### 7.1 `POST /v1/jobs/<id>/result`（领取结果与增量核对）
- **权限**：`Bearer adminToken`。
- **请求体**：`{}`（或 `{ "dryRun": true }` 只预览不追加增量提交、`{ "domains": ["home"] }` 限定增量域）。
- **返回**：统一批次摘要 + `cursor` + `report`（同 `GET /report`）+ `increments`（当原批已到终态且未暂停时，服务端比较分支最新 SHA 与原批受测 SHA：相同则 `changed` 不变；有差异时按影响分析选择增量用例并以确定性子批次 id 自动追加执行，幂等不重复建单；返回 `increments: [{ branch, base, head, changed, jobId, review }]`）。

### 7.2 `GET /v1/jobs/<id>/report`（只读报告）
- **权限**：`Bearer adminToken`；纯只读，不创建增量批次。
- **返回**：`{ id, repo, inputs, status, counts, final, breakdown, issues }`
  - `final`：是否已到终态。
  - `breakdown`：按 `sha + kind` 分组的 `groups` / `selectors` / `states` / `attempts` / `prepareMs` / `executionMs` / `cases` 汇总。
  - `issues`：所有 `failed` / `blocked` / `cancelled` 单元列表，每项含 `{ unitId, sha, kind, state, files, machineId, attempt, visual, failureKind, error }`（GA 失败同样在这里列出，`error` 带失败详情）。

### 7.3 重跑 `POST /v1/jobs`（带 `retryFailedFrom`）
```json
{
  "repo": "xiaowang",
  "branches": ["test/home-fix"],
  "retryFailedFrom": "3a908c1d-31ad-4fff-8a63-e8ec836419bb",
  "prefer": "physical"
}
```
只把原批未通过（`failed`/`blocked`/`cancelled`）单元收集成新批次执行（动态视觉自动只挑失败分片下标）；原批没有未通过单元时返回 400。

### 7.4 取消与暂停
- `POST /v1/jobs/<id>/cancel`（空 body 即可）：取消该统一批次（物理未跑单元撤租约、在跑租约吊销；未启动的 GA 派发标记取消不再触发；已关联的 GA 在跑项在批次摘要中标记 `cancelled`）。返回 `{ ok, id, cancelledUnits, status }`。
- `POST /v1/jobs/<id>/policy`：body `{ "paused": true|false }` 暂停/恢复新派单（在跑单元继续结算）。

### 7.4.1 详细结果只读查询（成功与失败同构，分页）

物理单元（TestAgent 经 `command.mjs` 在 `XW_CASE_REPORT_DIR` 下用本地 verify 同源 `resultDetails` 解析 Vitest / Playwright / node:test 报告）与 GA 单元统一返回计数与错误；物理单元的逐用例明细在 `done` 前经既有 `POST /v1/agent/evidence`（名称 `test-results.json`，请求头 `x-evidence-sha256` 校验）上传。`done` 只带小型标量/计数（`caseSummary`、`detail: { name, size, sha256 }`）和脱敏 `outputTail`（**成功与失败都带**，≤10000 字符），避免 Socket.IO `validateJsonTree` 超限导致 `done` 被拒。

- **`GET /v1/jobs/<id>/results`**（admin Bearer，纯只读 `GET`，**不像 `POST /result` 那样触发增量提交**）：
  - 查询参数（只允许下列参数且不重复）：`state`（逗号分隔单元状态或 `all`，默认 `all`，可传 `state=failed,blocked,cancelled` 只拉失败单元）、`limit`（1..200，默认 50）、`after`（上一页返回的 `nextAfter` 游标，按 `unitId` 字典序键集分页）、`tail=1`（可选内联 `outputTail`）。
  - 返回 `{ ok, id, status, done, counts, inputs, total, remainingAfterPage, nextAfter, units }`：`total` 是符合 `state` 过滤的总单元数，`nextAfter === null` 表示最后一页。
  - 每个 `units[]` 项含 `{ unitId, kind, file, files, branch, sha, state, machineId, machineKind, attempt, started, startedAt, finishedAt, durationMs, prepareMs, executionMs, error, failureKind, progress, visual, caseSummary, detailAvailable, detailUrl, ... }`；`detailUrl` 可直接用于下一条接口（GA 自动带 `?job=<批号>`）。
- **`GET /v1/units/<unitId>/result`**（admin Bearer，纯只读）：
  - 物理单元在原有 `{ ok, found, unit, result, full }` 旁新增 `detail`：默认只返回元数据（`{ available, sha256, size, counts, unexpectedSkips, casesTruncated, outputTail }`，不内嵌用例数组，响应轻量）。`test-results.json` 读取时按 `detail.sha256` 与 `size` 复核，不一致返回 `detail.available=false` 与 `reason`（如 `sha256-mismatch`），绝不提供未核哈希的用例。
  - 传 `?cases=all|failed|passed|skipped&after=<数字下标>&limit=<1..2000>` 时返回 `detail.cases = { filter, total, after, items, nextAfter }`。用例 `status` 保留 `resultDetails` 原始状态（`passed`/`expected`/`failed`/`timedOut`/`skipped`/`deferred` 等），可直接交给本地 `isCase` / `isPass` 门禁。
  - GA 单元不在物理账本中：传 `?job=<批号>`（或直接用 `/results` 给出的 `detailUrl`）返回该 GA 文件的逐文件明细（`kind: 'ga-unit-summary'`、`counts`、含前几条失败用例名与断言摘要的 `error`、`durationMs`）。
- **`node test-hub/cli.mjs details <批号>`**：`GET /v1/jobs/<id>/results` 的薄客户端：
  - 不带 `--out`：拉单页（`--state` / `--after` / `--limit` / `--tail`），退出码恒为查询是否成功（测试失败看 `status`/`state`，退出码仍 0）。
  - 加 `--out <目录>`：自动游标翻页拉齐所有匹配单元（默认 `limit=200`），逐单元再拉全部 `cases` 页（单单元内分批 1000 条），写 `<目录>/units/<unitId>.json`（含 `unit`、`detail`、`outputTail`、`cases`）和 `<目录>/index.json`（每项记录 `detailFile` 与 `detailSha256`）。stdout 只打印拉取摘要与 `indexPath`，避免大 JSON 刷爆调用方上下文。
  - 加 `--out` 时再加 `--evidence`：额外下载各单元证据文件到 `<目录>/evidence/<unitId>/`，并在存在 `visual-evidence.json` 时核对 `complete` 与逐文件 SHA-256，把结论写进 `index.json` 的 `visualEvidence` 字段。

### 7.5 失败日志与证据下载（调用方诊断辅助）
- `node test-hub/cli.mjs logs <批号> [--unit <id前缀或文件名子串>] [--out <目录>]`：拉取失败/阻塞/取消单元的输出日志（`--all` 拉全部）。
- `node test-hub/cli.mjs evidence <批号> [--unit ...] [--all] --out <目录>`：下载证据文件到 `<目录>/<unitId>/<name>`（不传 `--unit`/`--all` 时只选 `failed`/`blocked`/`cancelled` 单元；传 `--unit <id前缀或文件名子串>` 也可选中 `passed` 单元）。该命令只是下载器，**不会替你判断证据完整性与哈希**，调用方须按下文规则自行核对。
- `POST /v1/jobs/<id>/policy` 之外，`node test-hub/job-policy.mjs pause|resume <批号>` 也是本地管理脚本封装。

#### 7.5.1 证据列表与下载 HTTP 接口（调用方唯一读取入口）
- `GET /v1/units/<unitId>/evidence`（需 `Bearer adminToken`）：`200` 返回 `{ ok: true, unit: "<unitId>", files: [{ name, size }] }`，列出该单元 Hub 已落盘的**全部**证据相对路径 `name` 与字节数 `size`（`name` 为正斜杠相对路径，不含目录项或临时文件）。
- `GET /v1/units/<unitId>/evidence/<path...>`（需 `Bearer adminToken`）：下载单个文件原始字节；把 `name` 按 `/` 分段、逐段 `encodeURIComponent` 后拼到 `/evidence/` 之后（如段 `"walk@0.25x.webm"` 编码结果为 `"walk%40" + "0.25x.webm"`）。
  - 响应头带 `X-Content-Type-Options: nosniff` 与 `Content-Disposition: attachment`；`.json` / `.png` / `.md` 等返回对应 MIME，`.webm` / `.mp4` / `.svg` / `.html` 返回 `application/octet-stream`——**一律按二进制字节保存后核对 SHA-256**，不要依赖内联播放或执行。
  - 路径穿越（`..`、反斜杠、绝对路径、超深路径等）返回 `400`，不存在返回 `404`。agent token 调这两个管理端读取接口返回 `401`。

#### 7.5.2 失败证据契约（保持不变）
- 失败/阻塞单元（TestAgent 子进程退出码非 0 或准备失败）照旧在 `done` 前尽力上传 `collectFailureEvidence` 结果：`error-context.md` 优先，含报告/清单 JSON、文本日志与有限截图；**仍跳过 `.webm`/`.mp4`/`trace.zip`/`.zip` 等大二进制**。
- 不带 `scope` 参数的 `POST /v1/agent/evidence` 上限与旧契约一致：**单文件 ≤2 MiB（413 `PAYLOAD_TOO_LARGE`）、非视觉命名空间单单元 ≤48 个文件、单单元总量 ≤12 MiB**；支持可选请求头 `x-evidence-sha256`（不符返回 400 `EVIDENCE_DIGEST_MISMATCH`）。`scope=visual` 上传的媒体文件统一存放在 `<unitEvidence>/visual/` 子目录下，两套配额与文件名完全隔离、互不挤占（因此视觉包传满后 `test-results.json` 与失败证据仍正常落盘）。

#### 7.5.3 动态视觉分片产物按需恢复（提交带 `retainVisualEvidence: true` / CLI `--retain-visual-evidence`）
仅当提交批次显式开启 `retainVisualEvidence` 时（物理 `u.spec.retainVisualEvidence === true` 且 `kind === 'game-e2e'`、`units[].visual` 非空），TestAgent 才会在上报 `done` 之前从本单元隔离受信运行目录 `<workDir>/evidence/<runId>` **成功与失败都恢复**视觉产物到 Hub；未开启的日常批次不做任何媒体上传，失败仍走 §7.5.2 轻量失败证据。

- **严格选取范围（不收集任意文件）**：
  1. 本单元 60 号 run 级 `manifest.json`（位于 `<runDir>/dynamic-root/<specKey>/manifest.json`）中 `cases[].artifacts[]` **声明的全部产物**：逐帧 `frame`、局部放大 `frame-detail`、`video` 录像（**含 1× 原速与 `clips/<clipId>@0.25x.webm` 等慢放录像**）、`contact-sheet`、`trajectory`、`frame-timing` / `metrics` JSON；
  2. 60 号报告文件：根级 `manifest.json`、`metrics.json`、`summary.json`、`index.html`，每个 case 的 `<caseDir>/manifest.json`、`<caseDir>/metrics.json`；
  3. 本单元隔离目录下的 `plan.json`（存在时附带，记录分片计划与 `inputFingerprint`）。
- **路径与文件系统安全**：每个产物必须满足规范相对路径（`a.path` 解析后与原字符串完全一致，拒绝 `..`、`./`、双斜杠、反斜杠、绝对路径、盘符、非法字符与超深路径），`resolve` 包含在 runDir 内，逐级 `lstat` 拒绝符号链接/junction 并做 `realpath` 包含复核。未在 manifest 声明的文件（临时脚本、环境文件、`trace.zip` 等）一律不收。
- **Hub 端存储命名（`visual/` 子目录隔离）**：`manifest.json`、`<caseDir>/...` 等视觉产物在 Hub 磁盘与 `GET .../evidence` 列表中的 `name` 前缀为 `visual/`（例如 `visual/manifest.json`、`visual/<caseHash>/clips/walk@0.25x.webm`），`visual-evidence.json` 索引位于单元证据根（不带 `visual/` 前缀），且索引内 `files[].name` 仍是**相对 60 `outRoot` 的逻辑路径**（不带 `visual/` 前缀）。因此调用方下载 `visual/<f.name>` 后按 `<f.name>` 落到本地目录 `<specDir>/`（`<specDir>/manifest.json`、`<specDir>/<caseHash>/...`），`<specDir>` 就直接是一个合法的 60 采集目录，可直接交给 `visual:review --report <specDir>` 或 `dynamicVisualEvidenceProblems` 核验。
- **有界更大上限（仅限 Hub 账本核验的动态视觉单元）**：TestAgent 视觉恢复使用既有上传路由 `POST /v1/agent/evidence?unit=<unitId>&name=<name>&scope=visual`（agent Bearer 鉴权，且 Hub 检查账本 `u.spec.visual` 为合法分片、`kind === 'game-e2e'`、文件名为动态视觉 spec、且归本机所有；否则 `403 FORBIDDEN`）。`scope=visual` 的扩展名白名单为 `.json/.png/.jpg/.jpeg/.svg/.webm/.mp4/.html/.md/.txt/.log`，有界上限为：**单文件 ≤64 MiB、单单元 ≤4000 个文件、单单元总量 ≤512 MiB**。支持可选请求头 `x-evidence-sha256`（64 位 hex），Hub 边流式写临时文件边算 SHA-256，哈希或配额不符即删除临时文件并拒绝（绝不把错字节落位），成功原子落盘返回 `{ ok: true, name, size, sha256 }`。
- **完成度索引 `visual-evidence.json`**（`name === "visual-evidence.json"`，JSON，含中文可读 `reason`）：
  - TestAgent 开始上传前先写一份 `status: "in-progress", complete: false` 的索引覆盖旧文件，全部预期项处理完后**最后写入终态索引**（`status` 为 `"finished"` 或 `"incomplete"`）。这样即使进程中途崩溃，Hub 上也不会残留旧 attempt 的 `complete: true`。
  - 字段：

    | 字段 | 类型 | 含义 |
    | --- | --- | --- |
    | `version` / `kind` | number / string | 固定 `1` / `"testhub-visual-artifact-recovery"` |
    | `unit` / `attempt` / `runId` | string / number / string | 单元 id、尝试次数、本次隔离运行的 `runId`（与 60 `manifest.json` 的 `runId` 一致） |
    | `status` | string | `"in-progress"`（上传中）/ `"finished"`（流程走完）/ `"incomplete"`（未收齐） |
    | `complete` | boolean | **仅表示「声明产物与报告的回收完整性」**（所有预期项均在本地齐全且经 Hub 上传并核对哈希成功，`missing` 为空、无 `problems`）。**不代表 D12 视觉审阅 PASS！** |
    | `reviewStatus` | string \| null | 60 `manifest.json` 的 `reviewStatus`（如新采集未审阅通常为 `"reviewPending"`），视觉审阅结论以 60 审阅流程为准 |
    | `manifest` / `manifestSha256` | string / string \| null | 60 run `manifest.json` 的 `name`（`"manifest.json"`）与其经 Hub 核验的 SHA-256（未成功上传为 `null`） |
    | `expectedCount` / `uploadedCount` / `expectedBytes` / `uploadedBytes` | number | `files` 数组的项数 / 已成功上传项数，以及 `files` 总字节 / 已成功上传项总字节；`complete=true` 时 `expectedCount === uploadedCount` 且 `expectedBytes === uploadedBytes` |
    | `localMissingCount` | number | 本地收集阶段未进入上传候选的缺失/拒绝/超上限项数量（`complete=true` 时为 `0`） |
    | `files` | object[] | 每项 `{ name, size, sha256, kind, uploaded, error? }`：`uploaded: true` 的项其 `sha256` 为 Hub 收到并复核过的字节 SHA-256；`uploaded: false` 的项表示未成功传到 Hub |
    | `missing` | object[] | 所有本地缺失/越界/类型拒绝/超限**以及上传失败**的预期项 `{ name, path, reason }`；`complete=false` 时保证非空 |
    | `problems` | string[] | 收集/绑定层面的问题（如缺 60 `manifest.json`、`runId` 与隔离目录不符、缺计划 `caseHash`、冲突路径等） |

- **调用方领取与核验步骤（必须按此判定完整，不得从 `state === 'passed'` 或有任意截图就推断完整）**：
  1. 等批次终态后调 `GET /v1/units/<unitId>/evidence` 拿完整文件列表 `files`。
  2. 列表里**必须存在** `visual-evidence.json`；下载并解析它。若不存在（例如旧版 TestAgent 未跑新代码、网络中断或单元并非新流程执行）或 `complete !== true` 或 `status !== 'finished'` 或 `missing.length !== 0`，一律按**证据恢复未完成**处理（该单元测试本身仍可能是 `passed`，重跑或联系运维前不要把它当成已可审阅的完整证据包）。
  3. 核对 `meta.unit === unitId`、`meta.uploadedCount === meta.expectedCount`、`meta.expectedBytes === meta.uploadedBytes`，并且 `meta.files` 中每个 `uploaded === true` 的项在 Hub 列表中都能找到 `'visual/' + item.name` 且 `size` 一致。
  4. 下载 `visual/<item.name>` 时逐个核对 SHA-256 与字节数等于 `item.sha256 / size`；未签收前核对落盘的 `manifest.json` 文件 SHA-256 等于 `meta.manifestSha256`。
  5. 把视觉文件去掉 `visual/` 前缀后落盘到 `<specDir>/`，用 `npm run visual:review -- --report <specDir> ...` 实看签收 D12。若本地已有 `reviews.json`，再次同步证据时**不要覆盖本地已签收更新过的 `manifest.json` / `summary.json` / `metrics.json`**。

---

## 8. CLI 命令与 HTTP API 对应表（`node test-hub/cli.mjs <cmd>`）

> `cli.mjs` 是纯 HTTP 薄客户端（不读写本地镜像、不调用本机 Git），跨分支验证统一使用 `main` 检出的最新 `test-hub/cli.mjs`（写绝对路径调用）或直接调本文 HTTP API；服务端支持任意已推送分支。

| CLI 命令 | 对应接口 / 说明 |
| --- | --- |
| `run`（支持 `--test`/`--tests-file` 或 `--suite full`） | 组合调用 `POST /v1/estimates` + `POST /v1/jobs` + `GET /v1/jobs/<id>/wait`（内部封装确认门禁、幂等重试、游标自管、infra-only blocked 补跑合并与失败 `outputTail` 拉取；退出码 0/1/3/124） |
| `estimate (--repo xiaowang --test <f> ... [--tests-file <文件>] \| --suite full [--branch <b> ...]) [--prefer ga\|physical]` | `POST /v1/estimates`（只预估不执行；`--tests-file` 支持换行文本或 JSON 字符串数组，与 `--test` 合并去重） |
| `submit --repo xiaowang --branch <b> (--test <f> ... [--tests-file <文件>] \| --suite full) [--prefer ga\|physical] [--after-job <id>] [--id <uuid>] [--retain-visual-evidence]` | `POST /v1/jobs`（统一提交入口；`--branch` 单次 1..8 个任意已推送分支，非 `test/*` 分支自动交服务端拉取） |
| `submit --repo xiaowang --branch <b> --retry-failed-from <原批id> [--prefer ga\|physical]` | `POST /v1/jobs`（重跑失败） |
| `status <id> [--full]` | `GET /v1/jobs/<id>`（默认精简摘要含 `traceId`；`--full` 输出完整 JSON） |
| `list [--full]` | `GET /v1/jobs` |
| `watch <id> [--after <cursor>] [--full]` | 循环 `GET /v1/jobs/<id>/wait`（外层订阅窗口 480s，单次挂起分段 `timeout<=30s`）：内部静默续等，瞬时错误（含 HTTP 524，走统一 `isTransientHttpError`）退避重连，**仅在新增失败/阻塞/取消或批次终态时退出进程**（后台任务方式挂起即可让模型被即时唤醒，无定时轮询） |
| `wait <id> --after <cursor> [--timeout 1..600]` | 单次 `GET /v1/jobs/<id>/wait`（超时退出码 `124`） |
| `result <id> [--full] [--dry-run] [--domains ...]` | `POST /v1/jobs/<id>/result` |
| `report <id>` | `GET /v1/jobs/<id>/report` |
| `cancel <id>` | `POST /v1/jobs/<id>/cancel` |
| `logs <id>` / `evidence <id> --out <dir>` | 拉取失败日志 / 下载证据文件（`evidence` 默认只选未通过单元，传 `--unit` 或 `--all` 可选通过单元） |
| `details <id> [--state <s>] [--after <c>] [--limit <n>] [--tail]` | `GET /v1/jobs/<id>/results`（纯只读分页，不触发增量；成功与失败单元都含计数） |
| `details <id> [--state <s>] --out <dir> [--evidence]` | 游标翻页拉齐各单元全部 `cases` 与 `outputTail` 写 `<dir>/units/*.json` 与带 `detailSha256` 的 `<dir>/index.json`；`--evidence` 另下证据并核 `visual-evidence.json` |
| `ga-config [--weight N] [--max-parallel 1..20] [--owner O] [--repo R] [--workflow-id W] [--ref REF]` | `GET`/`POST /v1/ga-config`（管理端 GA 权重、并发预算与目标设置，默认 `weight: 100`、`maxParallel: 5`，`maxParallel` 允许整数 1..20） |

已删除、不再提供（调用一律失败）的旧入口：
- `POST /v1/gh-ci/runs`、`GET /v1/gh-ci/status`、`GET /v1/gh-dispatch/status` → **404**。
- CLI 子命令 `gh-trigger`、`gh-status`，提交参数 `--cloud-eligible`、`--require-label` 及请求字段 `cloudEligible`、`requireLabels` → 拒绝（退出码 2 / HTTP 400）。
- 看板「在 GA 运行」弹框 → 已移除；调用方没有任何直接指定 GA 或触发 GA 的通道。

---

## 9. 服务端调度规则（调用方无需实现，仅供理解结果）

全部实现位于 Hub 服务端 `test-hub/dispatch-policy.mjs` 与 `test-hub/server.mjs`：

1. **池间权重**：
   - 物理池权重 = 当前所有**在线且启用**的物理节点 `weight` 之和（单机默认 **5**，整数 ≥1，在节点设置弹框或 `POST /v1/nodes/:id/policy` 配置）；同时乘池可用性：物理池权重为 0（全离线/禁用）时全部交给可用池。
   - GA 权重 = `ga-config` 中的 `weight`（默认 **100**，整数 0..100000，`0` 表示不按权重派 GA；未配置 GitHub token 时 GA 视为不可用）。
   - 调用方传 `prefer: 'physical'` 时：**物理池有在线权重（`wPhys > 0`）则 GA 权重置 0**，GA 可执行项也全部进入物理池排队；只有物理池无在线权重（全离线）且 GA 可用时才回退 GA（避免 `--prefer physical` 仍有大半被 4× 权重漏去 GA）。调用方传 `prefer: 'ga'` 时：GA 基础权重大于 0 则乘 `PREFER_WEIGHT_FACTOR = 4`，另一侧仍保留基础权重按平滑加权轮询分单。偏好侧不可用时自动落到另一侧可用池，绝不卡死。
2. **恒走物理机的固有规则（不受 `prefer` 与权重影响）**：
   - FPS / 帧率渲染性能测试（文件名含 `fps` 的测试，或 `.spec` 文件名含 `performance`）——并且物理机侧仍要求非虚拟显卡（`gpu.kind !== 'virtual'`）；
   - 摄像头专项测试（文件名含 `camera`/`selfie` 的 `game-e2e` `.spec`）——物理机侧软优先有物理摄像头的机器（`estimateOf` 优先级：交互会话摄像头机 / `camera` 标签机 ×1 > Session 0 摄像头机 ×2.5 > 无摄像头机 ×4），优先非硬排除，摄像头机离线时其它物理机可兜底（`test-hub/camera.mjs`，回归测试 `test-hub/tests/testhub-camera.test.mjs`）；
   - 动态视觉分片单元（依赖 Hub 视觉分片计划与证据链）；
   - 固定检查 token（`@docs`、`@browser-check`、`@voice`、`@server-typecheck`、`@game-build`）；
   - 非 `xiaowang` profile（`node` / `maven` / `gradle`）或不属于 GA 白名单路径模式的单元。
   - **物理机独占测量（对多实例并发同样生效）**：分到物理机的 **FPS / 帧率渲染性能单元**、**摄像头专项 E2E 单元** 与 **动态视觉分片单元** 在物理调度账本中以 `exclusive` 独占测量单元派发（`test-hub/engine.mjs` `isExclusiveMeasurementUnit` → `engine.submit` 写入 ledger 单元顶层 `exclusive`，不改下发给 TestAgent 的 `spec`）。规则（复用 `tools/testing/scheduler-dispatch.mjs` `machineEligibility` 既有 `exclusive` 契约，容量拒绝码为 `NO_CAPACITY`，绝不会因排队等待空闲机而触发永久 `blocked`）：
     - 独占单元只在完全空闲（`running + reserved = 0`，含已预留待启动窗口）的物理机启动；
     - 独占单元在预留或运行期间，同机即使有多实例空余槽（`targetSlots` 扩容到 2/3），其它任何单元（普通单测、普通 E2E 或第二个独占单元）都不会派入同机（`#machineViews` 的 `exclusiveActive` / `activeCount` 把 `reserved` 与 `running` 一并计入）；
     - 反向对称：机器上已有普通单元运行或预留时，独占视觉 / FPS / 摄像头单元也不会并入该机；
     - 普通单元之间仍按 `multi-instance` 标签 + CPU 预算规则正常多实例叠加，互不影响。
     - 回归测试：`test-hub/tests/testhub-multi-instance-hub.test.mjs`（`exclusive visual / FPS measurement units never share a physical machine in either direction`、`ordinary units still pack multi-instance slots when no exclusive measurement is present`）。
   - 其余（`game-unit`、`server-unit`、`tooling` → GA `test-hub` 套件，非视觉非 FPS 非摄像头 `game-e2e` → GA `playwright` 套件）按权重在两个池之间平滑加权轮询分配。
3. **分支、GA 代码快照与音频全部由服务端准备（agent 只传分支名）**：
   - **服务端拉分支**（`test-hub/branch-sync.mjs`）：Hub `server.json` 可配置 `"branchRemotes": { "xiaowang": "https://github.com/<owner>/<private-repo>.git" }`（生产已配）。提交 `POST /v1/jobs` 时 Hub 服务端在 `plan` 前用 Hub 自身 GitHub token 把请求分支 fetch 到 seed 的 `refs/xw-testhub/fetched/<repo>/<branch>`（不改 `refs/heads/*`、不碰 worktree），据此锁定精确 SHA，物理 bundle、音频与 GA 都从这个 SHA 取。分支未 push 到远端时立即返回 `400 PLAN_FAILED` 并在 `error` 指明分支名提示先 push。调用方 CLI 不执行本地镜像上传；如服务端仓库配置了 `/v1/mirror` 模式，由服务端接口自身处理，不由 `submit` 隐式触发。
   - **GA 代码快照**（`test-hub/ga-workspace-sync.mjs`）：分到 GA 的 dispatch 先在服务端进入 `preparing`（对外单元投影为统一 `pending`，`safeToWait` 正常可等）。Hub 从 seed 按精确 `<sha>` 导出代码，走与手动同步完全相同的 `buildPublicMirror`（白名单 + 域名/路径脱敏 + 秘密扫描门禁）生成公开仓不可变快照分支 `dispatch/<40hex sha>`（非强推、绝不改公开 `main`、按 SHA 单飞 + 磁盘缓存 + 远端存在性核验）。含私钥/token 的分支会被扫描直接拦下并标记失败，绝不推上公开仓。
   - **音频自动准备**：Hub 直接按 git 对象树流式计算音频 `packHash`（按音频 tree OID 缓存，与 `computeAudioPackInfo` 逐字节一致）：若与公开 `baseRef` 的 `packHash` 相同，直接复用 `baseRef` 的 `asset`（通常 `audio-pack.tar.gz`，零上传）；不同则检查公开仓 Release `assets-audio` 是否已有 `audio-pack-<packHash>.tar.gz`，没有则从该 `<sha>` 异步打包上传，并把 `asset` 字段写进该快照分支的 `.ci-audio-pack.json`。GA workflow 按 `asset` 下载并以 `.ci-audio-pack.json` 哈希做缓存（找不到 hash 资产时兜底 `audio-pack.tar.gz`）。
   - **凭据安全**：git 推送/fetch 的 token 只通过子进程 env `TESTHUB_GIT_TOKEN` + 临时 `GIT_ASKPASS` 脚本传递，清空 `credential.helper`，绝不写进命令行参数、remote URL 或 `.git/config`，错误消息脱敏。GA 侧依然 `permissions: contents: read`、`persist-credentials: false`、不接触任何私服域名与 token。
4. **GA 并发预算（`maxParallel`，默认 5，1..20）与执行透明**：
   - **单 run + matrix 吃满预算并发**：Hub 把分到 GA 的单元按 `(suite, sha)` 分组（同一 sha 的不同分支别名合并，不重复跑；不跨 suite 混装，避免单测等 `game-build`），单块上限 `maxFilesPerRun=512` / `maxFilesChars=48000`（单次提交 ≤512 选择器时同 suite 通常就 1 个 run），matrix 分片数 `shards = min(maxParallel, 文件数)`，配合 `strategy.max-parallel: 20`（GitHub 托管 Linux 并发硬顶）并发跑满预算（默认 `maxParallel=5` 即 5 个 matrix job 并发；设 20 时单 run 最多 20 个 matrix job 并发）。
   - **跨批次串行排队不放大总并发**：所有 Hub 发起的 `workflow_dispatch` 的 `ref` 固定为公开仓 baseRef（GA 设置 `ref`，默认 `main`），共享同一 `concurrency.group`（`tests-${{ github.ref }}`，无 `cancel-in-progress`），且 Hub 触发侧串行闸门（`isGaDispatchBlockingNewTrigger`）只在上一个 run 拿到并发锁后才触发下一个，避免 GitHub 只保留 1 个 pending 导致前一个 pending run 被取消。因此不同批次/不同 suite 的 workflow run 在 GitHub 侧串行执行，每个活跃 run 内部最多 `min(maxParallel, 文件数)` 个 matrix job 并发（不超 `maxParallel` 预算，且 `maxParallel ≤ 20`）。**评估结论**：拆成多个 GA run 若放在不同 ref 虽能同时跑，但 N 个 run × maxParallel matrix 会把并发放大到 N×maxParallel 超预算；若放在同一 ref 则受 `concurrency.group` 串行化，并发并不会增加，反而多付多份 `prepare`/`npm ci`/构建开销。所以由 Hub 把测试 list 合并成每 suite 单 run、用 matrix 分片吃满 `maxParallel` 是更优解（这也是 `max-parallel` 设计本意）。
   - **workflow ref 与代码 checkout 分离**：`workflow_dispatch` 用固定 `ref`（取编排 workflow 与 concurrency 组），Job 内三处 `actions/checkout` 统一 `ref` 为 `inputs.checkout_ref || github.ref`（Hub 传入 `checkout_ref = dispatch/<sha>`），因此 GA 真正 checkout 执行的是调用方分支的代码、测试与脚本。触发带 `tag`（dispatch id）并体现在 `run-name` 的 `[tag]` 中，Hub 按 `headBranch + [tag]` 精确关联 runId（未带 tag 的旧升级窗口运行才走保守时间窗兜底且不抢占带其它 tag 的 run）。
   - Hub 后台把 GA 执行结果与物理账本并入同一个批次 `id`：结果就绪以 SQLite（`unit_runs`）持久化行为准——日志回收按 GitHub Job 整批入库，**某文件一旦在库中有结果行（`passed`/`failed`）即立即落定**（运行中批次未产出的其它文件继续 `running`/`pending`，已产出的失败文件立即带断言错误与 `progress` 透出，不必等整个 workflow 跑完），**不受 Hub 重启丢失内存 `harvested` 标志或 `prepare`/`game-build` 非矩阵日志未回收的影响**，已完结批次绝不会从 `failed`/`passed` 回退成 `running`。
   - 尚无结果行的文件按以下顺序兜底投影：`run.conclusion === 'cancelled'` → `cancelled`；`prepare` 未通过（仅当 `prepare` 的 `conclusion` 已非空且非 `success` 才判未通过；仍在 `queued`/`in_progress` 时 `conclusion` 为 `null`，属于正常进行中，绝不提前判 `blocked`、绝不误触发终态回退或假 `blocked` 长轮询唤醒）或 `game-build` 失败/超时/取消（`failure`/`timed_out`/`cancelled`/`startup_failure`）→ `blocked`（错误注明阶段与真实 conclusion）；矩阵 Job（排除 `prepare`/`game-build`）未全部完成或仍在日志回收宽限内（矩阵全部完成后 180s；已完成 Job 的日志接口短暂 404 或空正文不标记已回收，下轮继续拉取）→ `running`/`pending`；矩阵已落定后按兜底归类——矩阵中存在 `failure`/`timed_out` 任务标 `failed`（注明未产出结果的 Job 名），其余无结果文件标 `blocked`（被跳过或无结果输出）。
   - GA 日志回收队列优先服务 Hub 统一批次钉住的 run（`pinnedRunIds`，仅非终态批次钉住，终态后从名单移除），其后按「已完成终态日志（`needFinal`）优先、较新 run id 优先」排序（每轮最多 6 个 Job 日志），保证 Hub 发起的批次在公开仓高频 push 场景下不会被挤在队尾；`conclusion === 'skipped'` 的 Job 直接标记已处理，不下载日志也不占用回收配额。run 列表请求带 `If-None-Match` ETag：**收到 `304 Not Modified` 只跳过 run 列表覆盖，仍照常刷新 jobs 并补拉未回收日志**（避免稳态无新 run 时每轮 304 提前返回导致日志停拉）；已缓存为 `completed` 的钉住 run 不重复请求 `/runs/{id}` 元数据；掉出最近列表但仍有已完成未回收日志的桶保留到全部回收完再清理。`preparing` 最终失败时对应 dispatch 全部单元转 `blocked` 并在 `error` 说明原因，立即唤醒长轮询。状态与硬件取自 Job 日志的 `XW_HOST_CHUNK` / `XW_RESULT_CHUNK`。
   - 看板统一批次列表把已关联的 GA run 折叠进对应统一批次卡（硬件并入 `nodes`），不重复出现独立的 `ghci:` 卡片。

---

### 9.1 统一工具链分发与看板约定（管理/运维参考）

- **工具链分发接口**（内部运维通道，不对测试任务调用方暴露 GA 控制）：`GET /v1/toolchain/manifest` 与 `GET|HEAD /v1/toolchain/windows-git` 接受 agent Bearer 或 admin Bearer。前者返回钉死版本 `tag`/`gitVersion`/`assetName`/`sha256`/`sizeBytes`；后者流式下发官方 `PortableGit 2.56.1.2` 包（Hub 首次从官方 Release 下载并校验 SHA256 后缓存在 `<dir>/toolchain-archives/`，多 TestAgent 拉取共享单飞与缓存）。TestAgent 生产 `main()` 启动自动拉取并验哈希安装到 `<agent.dir 同级>/toolchain/`，随后本进程及测试子进程 `git`/`bash`/`tar` 全部走该统一工具链。
- **GA 镜像基线**：`test.yml` 固定 `runs-on: ubuntu-24.04`，避免 `ubuntu-latest` 滚动换版造成 git/coreutils 漂移。
- **GA 实测硬件多配置摘要**：`/v1/viewer-status`、`/api/status` 中的 `githubCi` 除原有 `hostSummary`（最近单条硬件，保留兼容）外，新增 `hostSummaries` 数组：按 `cpuModel | cpus | memTotalMb | gpu.model` 去重保留**最近最多 10 组不同硬件配置**，按最近观测时间倒序，每项含 `{ cpuModel, cpus, memTotalMb, gpu, at, jobName, sampleJobs }`。看板 GA 概览用药丸标签展示权重 / `maxParallel` / 目标 / `ref` / Token 状态，并渲染最多 10 张紧凑硬件卡（CPU 去 `(R)/(TM)` 与频率尾缀、GPU 显示短标签，完整原文在鼠标悬停 `title` 中）。
- **看板统一两层详情（先通用、后个性化）**：所有批次（统一 `source: 'testhub'`、GA `source: 'ga-ci'`、历史 `historyOnly`）共用**同一套通用详情组件**（`detailJobView` 将 GA `ciJobs`/已入库文件行与历史文件行规整为统一 `units` 视图后交给 `renderSelectedJob` 渲染 `#job-content`）。通用层包含状态徽章与批号、`仓库` 与分支/SHA 复制标签、四张 KPI（`已完成 / 总数`、`剩余估算`、`执行中单元`、`提交时间`）、进度条与图例、用例进度、`正在执行的测试`、`失败与异常摘要`、`测试单元明细`（筛选/排序/展开硬件与错误详情、GA Job 外链）。术语统一为 **`提交时间`**（详情 KPI 标签）与 **`耗时`**（KPI 副行 `耗时：...`：运行中 = 当前时间 − 提交时间；终态 = 完成时间（`finishedAt` 或最晚单元/Job 完成时间）− 提交时间；不再使用「已历时」「执行耗时」「xx 分钟前提交」；「创建时间」仅用于批次列表卡片的时间标签）。已关联到统一批次的 GA run 的 `ciJobs` 与节点硬件优先从 Hub 的 pinned run 缓存（`ghCiReader.getRun(runId)`）读取，即使该 run 已掉出最近列表快照也不会丢 Job 明细。
- **服务端 git HTTPS 后端统一 OpenSSL**：Hub 与 TestAgent 的 git 网络子进程在 Windows 下统一带 `-c http.sslBackend=openssl` 与 `-c http.schannelCheckRevoke=false`（统一 PortableGit 2.56.1 的 schannel 在吊销服务器不可达时仍会报 `CRYPT_E_REVOCATION_OFFLINE`，改走 OpenSSL 配合包内 CA bundle 验证证书链；绝不设 `sslVerify=false`）。
- **Hub 部署启停交接**：`server.mjs` 主进程收到 `SIGINT`/`SIGTERM` 完成 `close()`（停 HTTP/Socket.IO、关 SQLite 与引擎、写盘并释放协调锁）后显式 `process.exit(0)`，避免后台读取器定时器令进程残留；`deploy/test-hub/activate-remote.ps1` 在强杀旧 Hub 后执行 `Wait-Process` 并轮询 CIM 确认内核进程对象已回收，且仅当 `coordinator.lock` 记录的 PID 已无任何活进程时才删除残留锁文件，杜绝新旧实例交接时的 `COORDINATOR_BUSY` 竞态误回滚。
- **看板个性化层（`#job-personalized`）与默认选中**：页面加载/刷新默认选中左侧列表可见第一条（最新一条）。详情内部阅读顺序为：通用概览（状态/仓库分支/4 KPI/进度）→ 通用摘要（正在执行的测试 / 失败与异常摘要）→ **个性化层 `#job-personalized`**（避免长文件明细把摘要推到深处）→ 通用 `测试单元明细` 列表。个性化层按类型展示各自特有部分：GA 批次展示 `GitHub Actions 运行`（Run 标题/编号与「在 GitHub 查看 Run ↗」外链）、`执行机器（抽象执行节点 · CPU / 内存）` 硬件卡（`GA 节点 #1..N`、短 CPU 型号、线程、内存、GPU 短标签）以及 `批次内执行任务 · GitHub Jobs` 表（Job 状态、CPU/内存、文件结果统计、`耗时` 与 Job 外链）；历史物理批次展示执行机器硬件卡；关联了 GA Jobs 的统一活跃批次也会在下方列出该 GitHub Jobs 表。

---

## 10. 错误日志自动上报（复用 game 同一套 TraceId + JSONL + 限流/帧解析实现）

TestHub 与 TestAgent 的报错自动落本地 JSONL 并上传 Hub，与 game 复用 `shared/gm/client-error-core.mjs`（`extractStackFrames` 栈帧提取与 `createClientErrorLimiter` 限流器单一实现，game 前端 `clientErrors.ts` 与服务端 `gm/clientError.ts` 同样引用该文件），**不写第二套查询器**。

- **保留时长硬约束：只存 24 小时**。按 UTC 小时切分文件 `testhub-error-YYYY-MM-DD-HH.jsonl`，存放在 Hub `<dir>/logs/`（以及 TestAgent 本机 `<dir>/logs/`）；每次写入跨小时窗口时自动删除所有早于 `当前时间 - 24h` 的小时文件。与批次账本 30 天保留期互不相干。
- **JSONL 字段**：与 game-server Pino 日志同构：`time`（ISO）、`level: 50`、`event: "testhub_error"`、`traceId`、`source`（`hub` / `testagent` / `dashboard`）、`msg`、`stage`、`code`（可空）、`machineId`、`unitId`（可空）、`err: { message, stack }`；15 秒窗口按 `(stage, code, msg)` 去重，令牌与 Bearer 头脱敏，URL query 清洗不写入。
- **自动上报来源**：
  1. **TestAgent 本地报错**（`prepare` 检出失败、`command-prepare` 失败、测试非零退出、`offer` 未捕获异常、Socket 通道异常）：先写本机 `<agent-dir>/logs/testhub-error-*.jsonl`（供离线排查），同时后台 fire-and-forget 上传到 Hub `POST /v1/agent/error-log`（带 agent Bearer token 与 `x-b3-traceid`；上传失败静默，绝不影响测试执行与结果上报）。Hub 用鉴权的 `machineId` 强制覆盖上报体里的 `machineId` 防伪造。
  2. **TestHub 看板页面报错**（`window.onerror`、`unhandledrejection`、状态轮询 `fetch` 异常）：页面自动 POST `/v1/error-logs`（也支持经本地 `viewer.mjs` 同源转发），调用栈帧用 `./client-error-core.mjs` 统一解析。
  3. **Hub 自身错误**：批次单元 `done` 非零退出（`stage: hub:unit-failed`）、Hub HTTP 5xx（`stage: hub:http`）自动写入 Hub 本地 JSONL。
- **限流与端点**：
  - `POST /v1/agent/error-log`：需 `Bearer <agentToken>`，body `{ entries: [...] }`（1..20 条）；单台机器限流 120 条/分钟。
  - `POST /v1/error-logs`：**公开接口、无需 admin token**（与 game 匿名 `/diagnostics/client-error` 同理），body `{ entries: [...] }`（1..5 条，`kind` 限 `error`/`unhandledrejection`/`fetch`/`timeout`）；按 IP 限流 6 条/分钟、全局 60 条/分钟。返回 `{ ok: true, accepted, traceId }`。

### 用 game 现成工具按 TraceId 一条命令联查

TestHub 的 `testhub_error` 记录已被 `scripts/diagnostics.mjs` 归类为 `server_error`，因此直接复用 game 的诊断命令（`--since` 默认就是 24 小时，与 TestHub 日志保留期一致）：

```powershell
# 查某个 traceId 在 Hub 错误日志中的完整错误与堆栈（把 <hub-dir> 换成 Hub 数据目录）
npm run --silent diagnostics -- --file <hub-dir>/logs --trace-id <traceId> --json

# 在 TestAgent 机器本机查该机错误日志
npm run --silent diagnostics -- --file <agent-dir>/logs --trace-id <traceId> --json
```

---

## 11. 管理端设置与看板补充说明（非日常调用方接口）

以下接口供看板管理弹框与管理员使用（均需 `Bearer adminToken`，看板弹框内令牌只存页面内存变量 `adminTokenMemory`）：

- **GA 设置** `GET /v1/ga-config` / `POST /v1/ga-config`（均需 `Bearer adminToken`；`POST` 允许部分字段增量合并落盘 `ga-config.json` 并热生效，返回 `{ ok: true, config }`；`config` 字段为 `{ owner, repo, workflowId, ref, weight, maxParallel, hasToken, configured }`，绝不回显 token 本体）：只接受以下 **6 个字段**，其余字段一律 400 拒绝（含旧 `slots` / `enabled` / `maxConcurrentJobs`）：
  - `weight`（整数 `0..100000`，默认 `100`；`0` 表示不按权重自动派 GA）；
  - `maxParallel`（整数 **`1..20`**，默认 `5`；GA 全局并发预算上限，决定单 run matrix 分片数上限 `shards = min(maxParallel, 文件数)` 与 GA 串行闸门预算）；
  - `owner`、`repo`（非空且不含 `..`）、`workflowId`（默认 `test.yml`）、`ref`（默认 `main`，字符集 `[A-Za-z0-9][A-Za-z0-9/._-]*`）。
  CLI 对应命令：`node test-hub/cli.mjs ga-config [--weight 100] [--max-parallel 1..20] [--owner O] [--repo R] [--workflow-id W] [--ref REF]`（不带参数为 `GET`，带任意参数为 `POST`）。看板「GA 设置」弹框可编辑 `weight`、`maxParallel`（`1..20`）与目标字段；看板顶部 GA 概览展示权重、`maxParallel`、目标、Token 状态与最近实测硬件卡。
- **数据保留与工作目录设置** `GET /v1/data-retention` / `POST /v1/data-retention`（均需 `Bearer adminToken`；看板右上角「设置」弹框）：`retentionDays`（整数 1..90，默认 **3**）、`workDir`（绝对路径字符串或 `null` 恢复默认 `D:\.runtime\testhub\work`）、`runNow`（boolean，`true` 立即触发一次全集群清理）。持久化在 `<dir>/data-retention.json`；心跳 ACK 下发 `dataRetention` 指令（`sweepEveryMs` 默认 `86400000`，即平时每 **24 小时（一天）**自动清理一次，epoch 变更或 `runNow` 立即清理），TestAgent 清理结果经 `health` 带 `dataCleanup` 上报并在 `/v1/nodes` 透出 `agentCleanup`。
- **专用种子自动刷新**（均需 `Bearer adminToken`）：`GET /v1/seeds` 返回 `{ ok, settings: { enabled, auto, branch, repo }, target: { repo, branch, sha, resolvedAt } | null, machines: [...] }`，每台机器行含 `machineId/online/enabled/running/reserved/autoExcluded/pending/lastResult/seedState` 等；`POST /v1/seeds/config`（也允许 `PUT`）增量更新 `{ enabled?: boolean, auto?: boolean, branch?: string, repo?: string }`（未知字段或非法类型 400），持久化到 `<dir>/seed-sync.json`；`POST /v1/seeds/refresh` body `{ branch?: string, repo?: string, machineIds?: string[], force?: boolean, npmCi?: "auto"|"always" }`：解析目标分支最新 SHA（失败 400 `SEED_TARGET_RESOLVE_FAILED`），未传 `machineIds` 时自动挑选在线启用且非 `autoExcluded`、未上报 `detached=false` 的物理机（无可用目标 400 `NO_TARGET_MACHINE`），为每台目标生成独立 `requestId` 并入队待下发与 30 分钟 bundle 下载授权，返回 `{ ok: true, target, directives }`。指令经 Socket.IO `health` ACK 的 `seedSync` 字段下发，TestAgent 在 `health` body 上报 `seedState` 与 `seedSyncResult`（`engine.mjs` 清洗后挂到节点快照并在 `GET /v1/nodes` 透出）；`GET /v1/bundle/:repo/:sha` 在原「有测试单元分配」鉴权之外，额外放行该机器被 `seedSync` 指令显式授权的 `(machineId, repo, sha)`。TestAgent 本地硬门强制「分离 HEAD（拒绝 `main` 等活分支检出，如 `youfan-pc` 活主检出）+ 无已跟踪文件改动 + 本机空闲」，`checkout --detach` 不带 `--force`，仅按 lockfile 哈希变化/缺失 `node_modules`/`npmCi=always` 在对应子工程异步执行 `npm ci`。CLI 对应命令：`node test-hub/cli.mjs seeds [--watch] [--timeout 秒] [--enabled true|false] [--auto true|false] [--branch <b>]`（无配置参数走 `GET /v1/seeds`，带任一配置参数走 `POST /v1/seeds/config`）与 `node test-hub/cli.mjs seed-refresh [--branch <b>] [--machines m1,m2] [--reinstall] [--watch] [--timeout 秒]`（`--reinstall` 映射 `npmCi="always"`；`--watch` 每 5s 轮询 `GET /v1/seeds` 直至无 `pending` 且无 `inFlight` 或超过 `--timeout`，默认 600s）。详见 `README.md`「专用种子自动推送与刷新」。
- **一键分发 `cli.json` 配置**（需 `Bearer adminToken`）：`POST /v1/nodes/<id>/cli-config`，body `{}` 或 `{ enabled: true|false }`（`true`/空为开启托管并立即下发，`false` 为取消托管、不删除本地文件；仅允许 `enabled` 布尔字段，未知机器 404、非法字段 400）。被托管机器在自己的 Socket.IO `health` ACK 收到 `cliConfig: { epoch, adminToken }`（其它机器无此字段），TestAgent 写入本地固定 `<os.homedir()>/.testhub/cli.json`（`url` 取本机 `config.url`，无 BOM UTF-8，幂等不重写一致文件），并在 `health` body `cliConfig` 上报非敏感状态（`adminTokenSha256` 指纹、`sha256`、`url`、`path`、`ok`、`inFlight`、`appliedEpoch` 等，绝不含 token 原文）。`/v1/nodes` 与 `/v1/viewer-status` 的每个节点项新增 `cliConfig` 字段：`{ targeted, synced, state, path, url, appliedEpoch, appliedAt, lastDispatchedAt, error }`，`synced=true` 对应看板卡片 `✓ 已分发` 标签。CLI：`node test-hub/cli.mjs cli-config [--machine <id>] [--enable true|false] [--watch] [--timeout 秒]`。
- **物理机设置** `POST /v1/nodes/<id>/policy`（及 `/remark`、`/labels`）：`weight`（整数 ≥1，默认 **5**）、`enabled`、`delivery`、`cpuBudget`（按机器独立的 CPU 预算补丁；全局仅保留默认预算，看板无全局预算修改弹框）。看板设置弹框统一走 `settingsWrite` 白名单（`POST` 字面量仅允许在 `settingsWrite` 与固定错误上报函数 `reportPageError` 各出现 1 次，由架构测试 DASH 门禁强制）；本地 `viewer.mjs` 对设置写要求调用方自带 Bearer token 原样转发，对 `/v1/error-logs` 免 token 转发。
- **看板滚动位置与卡片排版稳定**：自动刷新 / 后台轮询不调用 `scrollIntoView`、不改变 `window` 滚动位置（`renderBatchList` 内禁止 `scrollIntoView`；仅用户主动点「切回最新批次」时只调整 `#batch-list` 内部 `scrollTop`）。物理机卡片的 `cli.json 分发状态（✓ 已分发）` 与 `版本` 同一行紧跟在版本号后面显示（不换行），下一独立行为 `清理`。正式部署标签显示 `Game Server（正式服）`。
- **延迟展示（仅参考，不参与调度）**：物理机 TestAgent 在 `health` body 上报上一次心跳往返耗时 `latencyMs`（ms），Hub 按机器保留最近 10 次采样求简单平均（非法/越界值忽略，新会话清零）并挂在节点快照 `latencyMs`，经 `/v1/nodes` 与 `/api/status` 透出，看板物理机卡片显示「延迟：平均 X ms（本机→Hub）」。看板顶部连接状态旁显示浏览者浏览器到 Hub 的平均往返延迟：每次成功刷新 `/api/status` 后探测一次 `GET /healthz`，取最近 10 次采样平均（`viewer-latency`，纯前端内存，不落存储）。
- **看板物理机卡片区排版**：物理机网格第一张卡为 **「AnZhi Server」纯展示卡**（`/api/status`、`/v1/viewer-status` 的顶层 `anzhiServer` 字段：`displayOnly: true`，展示 CPU 使用率/型号、可用与总内存 `freeMemMb`/`totalMemMb`、D 盘存储 `diskDrive`（`'D:\\'`）/`diskFreeBytes`/`diskTotalBytes`、Hub 版本 `hubVersion` 与宿主机在线状态）。**它只用于展示 AnZhi 宿主机状况，不进 `nodes` 数组、不计入物理机数量或容量/权重统计、不参与调度，也没有设置/启停按钮。**
- **WebSocket 规则不变**：物理 Hub 与物理 TestAgent 之间的六个控制操作（`health`/`pull`/`accept`/`started`/`renew`/`done`）只走 Socket.IO（`test-hub/socket.mjs`，Engine.IO 路径 `/v1/agent/io`），不提供 HTTP POST 后备；浏览器看板保持 HTTP GET 轮询（不建 WebSocket/SSE）。GA 不装 TestAgent、不连 Hub，只由 Hub 单向调用 GitHub API。
