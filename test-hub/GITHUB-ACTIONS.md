# GitHub Actions 接入 TestHub（历史 WSS 方案存档，B1 已退役取代）

> **历史退役声明（2026-12-26）**：本文描述的旧 WSS 薄云 runner 方案（`RockyLOMO/testhub-runner`、`testhub-agent.yml`、`gh-01..` 槽位、`gh-runner` 标签、GA TestAgent 经 Socket.IO 连 Hub 领单、看板 WSS 槽位卡片）**已于 2026-12-26 B1 原生公开 CI 全面退役并停用，Hub 已清理旧 WSS 槽位持久化记录，前端不再保留旧槽位兼容展示**。
> **现行唯一 GA 方式为 B1 原生公开 CI**：公开仓 `RockyLOMO/edge-node-kit`（PUBLIC）`main` 存放公开镜像代码与 `.github/workflows/test.yml`（`max-parallel: 5`、`permissions: contents: read`、action pin 完整 SHA、音频走自身 Release + `actions/cache`、Playwright 多分片共享一次构建产物）；GA 不连 TestHub，Hub 只经 GitHub 官方 API `workflow_dispatch` 单向触发并从公开 Job 日志回收硬件与测试结果入库。现行约束见 [test-hub/README.md](README.md)、[AGENTS.md](../AGENTS.md) 与[开发手册「GA 测试与公开仓约束」](../docs/game/development/开发手册.md#ga-测试与公开仓约束)。下文仅作历史追溯，勿按此部署旧 WSS runner。

## 1. 已核实的代码与网络事实（方案前提）

1. **TestAgent 只做出站连接，天然适合 GitHub Runner**：
   - TestAgent 通过 Socket.IO（外部路径 `/testhub/v1/agent/io/`）和 HTTPS（`/v1/agent/evidence`、`/v1/bundle/`）主动连 Hub，Hub 从不反向连 TestAgent。GitHub 托管 runner 只需能访问公网 `https://ci.example.invalid:666/testhub`，不需要 VPN、不需要开入站端口、不需要把测试机暴露到公网。
2. **TestHub 与游戏在同一个 git 仓库**：
   - `test-hub/testagent/agent.mjs`（薄 TestAgent）与被测代码 `game-client/`、`tools/testing/command.mjs` 在同一个仓库的不同分支目录里。GH runner 只需 checkout 含新版 TestAgent 的平台分支即可拿到执行器，被测业务代码由 TestAgent 现有 `prepare`（git bundle / 种子仓）按单元 `sha` 精确拉取。
3. **非 Windows 平台受管租约差异**：
   - `tools/agent/resources.mjs` 的 Windows Job Object（CPU 硬顶）只在 `process.platform === 'win32'` 启用；Linux 下受管租约仍用状态文件协调槽位，但**没有 Windows Job Object 那种 OS 级 CPU 限速**。
   - 推论：**GitHub 托管 runner 的「每台 VM 独立、每次 workflow 用完即毁」恰好抵消了这一点**——云 runner 只要**不打 `multi-instance` 标签**（严格单实例、Playwright `workers:1`），一个 runner VM 同一时刻只跑一个单元，CPU 天然独占，不存在多实例抢 CPU 问题。
4. **账本永久 block 陷阱（必须绕开）**：
   - `scheduler-ledger.mjs` 对「所有候选机器 rejected 都是 `machine-not-allowed` 或 `dependency-failed`」的单元会永久置 `blocked`。
   - 因此**任何「云机器只接某类单元」的限制都必须走 `code: 'NO_CAPACITY'`（容量不足、稍后重试），绝不能返回 `machine-not-allowed`**。这与批 1 的 `requireLabels` 设计一致（缺标签返回 `NO_CAPACITY`）。
5. **GitHub `workflow_dispatch` 的限制**：
   - `ref` 必须是 GitHub 远端已存在的分支或 tag（如 `feat/202612-71` 或推送后的候选测试分支），不能只传任意本地 SHA。SHA 由 runner 内的 TestAgent 从 Hub 账本 offer 中取得并检出。
   - **`inputs` 会显示在 GitHub Actions 页面和 API 里，绝不能放 Token/密钥**。`inputs` 只能放槽位编号、目标批号、运行模式等非敏感信息。

## 2. 总体架构（推荐）：GH Runner = 按需唤醒的临时薄 TestAgent

保持 TestHub 铁律「测试统一由 Hub 调度和记账」，**不在 workflow 里绕过 TestAgent 直接跑测试再手工回传成绩**。GitHub Actions 只承担「弹性执行机容器」的角色：

```
Hub（testhub/，唯一调度与账本权威）
  │  ① 调度循环发现「适合云端、当前本地机消化不动或指定上云」的 pending 单元
  │  ② 有空的云端槽位名额（gh-01..gh-N 未在线且无未释放租约）
  │  ③ 调用 GitHub API：POST /repos/{owner}/{repo}/actions/workflows/testhub-agent.yml/dispatches
  ▼
GitHub Actions 云端 VM（ubuntu-latest，独立 4 核环境）
  │  checkout 平台分支（拿 test-hub/testagent）→ setup Node 24 → 装依赖/缓存 node_modules
  │  从 Secrets 读取该槽位对应的 TestAgent token（绝不走 inputs）
  │  写 agent.json：{ url: Hub地址, token: 槽位token, machineId: 'gh-03', dir: 临时工作目录,
  │                    repos: { xiaowang: { path: 种子目录, profile: 'xiaowang' } },
  │                    labels: ['gh-runner'] }   ← 不打 multi-instance！严格单实例
  ▼
启动 node test-hub/testagent/agent.mjs agent.json（与实体测试机完全同一协议）
  │  health → pull（Hub 决定给它发哪个单元、发几个=1）→ accept → prepare → 跑 command.mjs → started/renew → done
  │  失败时自动通过 POST /v1/agent/evidence 回传 error-context.md / manifest.json / 截图，done 带 outputTail
  │  连续空闲 N 秒（如 60s）或达到 maxMinutes 时优雅退出 → workflow 结束销毁 VM
  ▼
Hub 账本统一结算：通过/失败/证据/进度/重试全部与实体测试机一致
```

为什么这个结构最稳：
- 单元中途 runner 掉线、VM 被回收、测试进程卡死 → **Hub 原有租约过期回收、断线重派机制自动兜底**（5s renew、失联重领），不会丢成绩。
- 同一单元被重复执行 → Hub 的 `offer`/`accept`/`epoch`/`token` 机制保证只结算一次，重复执行无害。
- 测试成绩是否通过完全由 Hub 账本决定，workflow 退出码本身不被当成通过依据（workflow 里让 TestAgent 空闲退出码为 0 即可，或者跑完指定任务集后正常结束）。

### 与「分发任务的时候触发 GH」的两种时序对比

| 方式 | 时序 | 评价 |
| --- | --- | --- |
| **方式一：触发即派单（推荐一期）** | Hub 在派发循环里发现「可上云单元待派 且 有空闲云槽」→ 触发 GH → runner 上线后自己 `pull` 领走这些单元 | 实现最简单、复用 100% 账本公平调度；runner 起来的 1–2 分钟内若本地机先把这些单元抢跑了，runner 上线会自动 `pull` 其他待派单元，只有完全没有可云单元时才空跑几十秒（runner 设 60s 空闲自退，成本极小） |
| 方式二：先预留再触发（二期可选） | Hub 先给 `gh-03` 做好 `offerUnits` 预留 → 立即 `workflow_dispatch` 带 `slot: 'gh-03'` → runner 上线 `pull` 直接拿到已预留给自己的单 | 更严格贴合「先派给 GH 再触发」，但要求 runner 在预留 TTL（当前租约预留期较短）内完成 checkout+依赖安装，**现实里冷启动 > 预留 TTL 会导致预留过期被别人抢走**，所以一期不推荐，除非额外延长云槽预留 TTL |

**结论：用方式一（在 Hub 分发决策点触发 GH，runner 上线从 Hub 领单），并设置云机器准入规则保证「预留给云的任务不会被误派非云任务、云 runner 也不会抢走只允许实体机跑的独占测量」。**

## 3. 什么样的任务允许上 GH（范围门禁）

通过两层限制实现「只把适合云端的单元给云 runner」，全部在 Hub 侧实现：

1. **单元侧标记 `cloudEligible`**（`server.mjs` 在 `executeSubmission` 生成 items 时计算并写进 `unit.spec`）：
   - 一期白名单（安全、确定性强）：
     - `game-unit` / `server-unit` / `node` 等纯 Node 单测（不依赖浏览器渲染性能）；
     - `@docs` 文档检查。
   - 二期评估后才放开：非视觉、非性能的 `game-e2e` 普通功能用例（需要先在 `ubuntu-latest` 验证 `channel: 'chrome'` 与触控模拟在 Linux 下的稳定性）。
2. **明确不上 GH**（写死排除）：
   - 所有动态视觉分片（`spec.visual` 存在：镜头停稳、逐帧节奏、审美签收依赖受控环境）；
   - 性能测量类（`drag-performance`、`dynamic-visual-life` 等带 25ms/50ms 固定帧预算断言的用例——云端 VM 虚拟化噪声大）；
   - `@game-build`（本地构建产物能给后续分片暖场复用，放本地物理机做更划算；GH runner 自己 `prepare` 后会在自己 VM 里独立 build）；
   - 带 `exclusive` / `exclusiveResources` 的独占测量单元。
3. **机器与单元匹配（`scheduler-dispatch.mjs` 的 `machineEligibility`，全部返回 `NO_CAPACITY`）**：
   - 单元 `spec.cloudOnly === true`（若未来允许强制指定只能云端跑）→ 无 `gh-runner` 标签机器返回 `{ ok:false, code:'NO_CAPACITY', reason:'requires cloud runner' }`。
   - 机器有 `gh-runner` 标签、单元无 `cloudEligible` → 同样返回 `{ ok:false, code:'NO_CAPACITY', reason:'unit is not cloud-eligible' }`。
   - 因为两侧都是 `NO_CAPACITY`，即使所有实体机全部离线，非云单元也只会排队 `pending`（`NO_CAPACITY`），**永远不会触发永久 `blocked`**。

## 4. 触发器设计（收口在 Hub `test-hub/`）

新增 `test-hub/gh-dispatch.mjs`（纯策略 + GitHub API 客户端，`server.mjs` 在 `runTick` 中按间隔调用）：

### 配置（`server.json` 新增可选 `github` 段，默认关闭）

```json
{
  "github": {
    "enabled": false,
    "owner": "<GitHub owner>",
    "repo": "<GitHub repo>",
    "workflowId": "testhub-agent.yml",
    "ref": "feat/202612-71",
    "apiBase": "https://api.github.com",
    "slots": ["gh-01", "gh-02", "gh-03", "gh-04"],
    "maxConcurrentRuns": 4,
    "idleExitSeconds": 60,
    "minDispatchIntervalMs": 30000
  }
}
```
- `token` **不进配置文件明文或入库**，从环境变量 `TESTHUB_GH_TOKEN` 读取（fine-grained PAT，仅授权目标仓库 `Actions: Read and write`；或者用 GitHub App 安装 token，二期再换）。
- 每个 `slots[i]`（如 `gh-01`）对应一个预注册的 TestAgent 身份：
  - Hub `server.json` 的 `agents` 里预置 `"gh-01": "<随机强token>"`；
  - GitHub 仓库 Secrets 里预存同名 Secret（如 `TESTHUB_AGENT_TOKEN_GH_01`），workflow 根据非敏感 `inputs.slot` 选择对应 secret 注入环境变量 `TESTHUB_AGENT_TOKEN`。
  - **槽位空闲判断**：`gh-01` 在 `engine.nodes()` 中不在线（`online !== true`）且 Hub 账本里 `gh-01` 没有未释放的 `reserved`/`running` 单元（`l.getMachine('gh-01')?.running.length + reserved.length === 0`），才认为该槽可以触发新的 workflow run。这样即使 Hub 重启也不会重复给同一个 slot 起两个并发 runner 互踢 session。

### 触发算法（伪代码，逻辑清晰无状态漂移）

Hub `runTick` 里每 `>= minDispatchIntervalMs`（默认 30s）检查一次：

1. `!github.enabled` 或没有 `TESTHUB_GH_TOKEN` → 直接返回。
2. 统计当前活跃云 runner 数：池化 `slots` 里在线或仍有租约的槽位数 `activeCloud`。若 `activeCloud >= min(maxConcurrentRuns, slots.length)` → 本轮不触发。
3. 统计 Hub 中当前「`cloudEligible === true`、状态 `pending`、未被暂停、未被前置批阻塞」的单元数 `pendingCloud`（注意：不触发 `offerUnits` 只做只读统计，避免副作用）。如果 `pendingCloud === 0` 且所有在线云 runner 都已在正常工作 → 不触发。
4. 计算本次要触发的槽位数：`need = min(空闲槽位数, maxConcurrentRuns - activeCloud, ceil(pendingCloud / 每 runner 预期消化单元数(如 3)))`，至少为 1（当 `pendingCloud > 0` 时）。
5. 对每个选中的空闲 `slot` 调用一次 `workflow_dispatch`：
   - `POST {apiBase}/repos/{owner}/{repo}/actions/workflows/{workflowId}/dispatches`
   - Headers: `Authorization: Bearer <env token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`
   - Body: `{ ref: github.ref, inputs: { slot: 'gh-01', batch_hint: '<最近批次id>', idle_seconds: '60' } }`（全是无敏感信息的字符串；GitHub 要求 `inputs` 值类型与 workflow 声明一致）
6. 429 / 403 rate limit / 5xx：只记日志并按指数退避（下次间隔翻倍到上限 10 分钟），绝不重试风暴；204 视为成功触发。

### 云 runner 的领取边界（防多抢、防空转）

- 云 runner 是标准薄 TestAgent，不需要为它改 TestAgent 代码。它的「空闲退出」和「单槽运行」怎么实现？
  - **单槽运行**：云 runner 不打 `multi-instance` 标签 → Hub `freeSlots` 恒为 0/1 → 一次只给它发 1 个单元 ✓。
  - **空闲退出**：有两种实现方式（选其一，推荐前者不改 TestAgent）：
    - 在 workflow 里用一个轻量包装脚本 `node test-hub/testagent/run-cloud.mjs`（新增一个 <100 行的云端入口包装器）：内部启动 `runAgent` 并监听「连续 `idleExitSeconds` 秒无活跃任务且无新 offer」→ 主动 abort `runAgent`（借助本次给 `runAgent` 加的 `deps.signal` 或受控停止钩子），干净关闭 socket/定时器后 `process.exit(0)`。这属于运行环境生命周期包装，不引入任何调度决策。
    - 或者在 workflow step 里给 `node agent.mjs` 套 `timeout 45m`，配合 `testagent` 的退出钩子。
  - 由于 TestHub 账本里失败单元会自动按规则重派，云 runner 退出后未完成的任务依然在 Hub `pending`，下一拍可由其它云槽或实体机接手。

## 5. Workflow 文件设计（`.github/workflows/testhub-agent.yml`，实施阶段创建）

关键步骤（示意）：

1. `on: workflow_dispatch`，`inputs`：`slot`（必填字符串，如 `gh-01`）、`idle_seconds`（默认 `'60'`）。`timeout-minutes: 45` 硬上限。
2. `actions/checkout@v4` 拉取平台分支（带 `test-hub/testagent` 代码；私有仓用默认 `GITHUB_TOKEN` 即可，不需要 PAT）。
3. `actions/setup-node@v4` `node-version: '24'`（与 README「使用 Node 24」一致）。
4. 依赖准备与缓存：
   - 用 `actions/cache@v4` 缓存 `node_modules`（key 含 `package-lock.json` hash 与 Node 版本；命中则跳过 `npm ci`，未命中跑 `npm ci`），保证单测与构建速度。
   - 浏览器依赖：若一期只跑 Node 单测/`@docs`，可跳过浏览器安装（最快最省）；二期上 E2E 时用 `ubuntu-latest` 预装的 Chrome，必要时 `npx playwright install --with-deps chrome`（只在缓存未命中层执行）。
   - 准备本地种子目录：把 checkout 出来的仓库目录作为种子路径（或 `git clone --shared . $RUNNER_TEMP/seed && git -C $RUNNER_TEMP/seed checkout <branch>`），使 `delivery: 'auto'`/`'hub'` 优先走增量 bundle、落盘检出快。`node_modules` 链接复用 `linkNodeModules`。
5. 生成 `agent.json`（放在 `$RUNNER_TEMP/testhub-agent.json`，权限 `chmod 600`，不进 `$GITHUB_WORKSPACE`、不 `cat` 打印）：
   - `url`: `${{ secrets.TESTHUB_URL }}`（如 `https://ci.example.invalid:666/testhub`）
   - `token`: 按 `inputs.slot` 映射到对应 Secret（用一小段 Node 脚本读取环境变量映射写文件，避免在 workflow YAML 里拼接 echo 泄露风险）。
   - `machineId`: `${{ inputs.slot }}`（如 `gh-01`）。
   - `labels`: `['gh-runner']`。
   - `repos`: `{ "xiaowang": { "path": "<种子目录绝对路径>", "profile": "xiaowang" } }`。
6. 运行 `node test-hub/testagent/run-cloud.mjs "$RUNNER_TEMP/testhub-agent.json" --max-minutes 40 --idle-seconds "${{ inputs.idle_seconds }}"`。
7. 收尾：`if: always()` 清理临时目录中的 `agent.json`（防止残留到 runner 诊断归档），不额外上传大体积 trace（证据已通过 TestHub `/v1/agent/evidence` 入 Hub）。

## 6. 安全清单

- PAT 只放 Hub 环境变量 `TESTHUB_GH_TOKEN`（最小权限：仅目标仓库 `Actions: RW`），绝不写进仓库、`server.json` 提交内容、CLI 输出或 workflow `inputs`。
- 云 TestAgent token 只放 GitHub Secrets 与 Hub `server.json`（0600 权限），通过 `inputs.slot` 间接索引，不出现在 dispatch API payload 里。
- Hub 公网入口已要求 HTTPS/WSS + Bearer 鉴权；云 `agent.json` `url` 强制 https（`agent.mjs` 的 `validateConfig` 已拒绝非回环 `http://`）。
- GH runner 只跑 Hub 派发的白名单测试命令（`commandFor` 固定映射，禁止任意 shell），不接受 workflow `inputs` 传任意命令执行。
- 账本安全：`machineId` 与 token 一一绑定（`requireAgent` 从 token 解析 `machineId` 并 `assertMachineIdentity`），某个云 slot token 泄露也只能冒充该 slot 身份，不能拉其它机器证据（证据上传还校验了 `u.owner === machineId`）。

## 7. 配额、成本与可观测性

- **并发与频率双闸**：`maxConcurrentRuns`（起步建议 4，实测稳定后再升到 8–16）与 `slots` 池大小共同限制同时运行的 GH VM 数量；`minDispatchIntervalMs` 默认 30s 防抖，API 429 指数退避。
- **成本可控**：workflow 只在手动/API `workflow_dispatch` 时跑，不配 `push`/`pull_request` 自动触发；单 VM 设置 `timeout-minutes: 45` 硬顶与 60s 空闲自退；一期只跑分钟级单测组，避免长厨房分片上云空烧。
- **看板与管理页（已实施）**：管理页统一抽象为「物理机」和「GA（GitHub Actions）」两组只读卡片（GA 卡展示任务并发参数等子类型参数，未启动的已配置 GA 槽位显示为按需唤醒占位），另有独立的「GitHub Actions 运行记录」区块只读列出正在运行与已完成的 workflow runs。看板不提供任何编辑测试机参数的控件。

## 8. 灰度上线步骤（每步都需明确执行授权）

1. **第 0 步（准备）**：合并当前 TestHub 改造分支到选定分支并推到 GitHub（`feat/202612-71` 含 `test-hub/testagent`）。确认 Hub 公网 Socket.IO WSS（`wss://ci.example.invalid:666/testhub/v1/agent/io/`）对 GitHub 出口 IP 可达（无来源 IP 白名单拦截）。
2. **第 1 步（手动单次 smoke）**：手工创建 workflow 文件与 GitHub Secrets（先用 1 个测试 slot `gh-01`），用 `gh workflow run testhub-agent.yml -f slot=gh-01` 或 curl `workflow_dispatch` 手动触发一次；从 TestHub 提交一个 1 文件的 `game-unit`/`node` 测试（`requireLabels:['gh-runner']` 已可用），验证：云 runner 上线 → 连上 Hub → 领到单 → 跑通 → 账本记录通过 → runner 空闲自退。**此步已能验证「触发 GH 跑测试并回传 TestHub」端到端闭环，无需改 Hub 自动触发代码**。
3. **第 2 步（Hub 侧范围门禁）**：在 `scheduler-dispatch.mjs` 的 `machineEligibility` 加 `gh-runner` ↔ `cloudEligible` 双向 `NO_CAPACITY` 门禁（配单元测试验证不会永久 block），`server.mjs` 提交时给白名单单元标 `cloudEligible`。
4. **第 3 步（自动分发触发）**：实现 `test-hub/gh-dispatch.mjs` 接入 `server.mjs` `runTick`，`enabled: true`、`maxConcurrentRuns: 2` 起步跑灰度；观察账本 `gh-*` 节点接单成功率、平均启动开销（dispatch → accept 耗时）、空转率（`pendingCloud` 被本地抢走导致的空跑占比）。若空转率高，再调 `need` 计算或改方式二（延长云槽预留 TTL 的先预留后触发）。
5. **第 4 步（按域放量与 E2E 评估）**：单测稳定后再决定是否把部分非视觉 `game-e2e` 标为 `cloudEligible`（先在 Ubuntu 上验证对应 spec 稳定性，绝不把性能/视觉分片放上去）。

## 9. 一期预估工作量

- workflow 文件 + 云入口包装器 `run-cloud.mjs`：约 0.5 天（含手动 smoke 调通网络/缓存/路径）。
- Hub 范围门禁（`NO_CAPACITY`）与单测：约 0.5 天。
- `test-hub/gh-dispatch.mjs` + 配置/CLI `gh-dispatch --trigger <slot>` 手动触发命令 + 单测（mock GitHub API fetch）：约 1 天。
- 灰度观察与放量：数天线上观察（不占开发阻塞）。
