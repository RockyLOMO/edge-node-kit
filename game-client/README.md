# 星语小镇（game/）

给 7 岁左右孩子的「过家家」小镇《星语小镇》：换装、做菜、摆家具、接心愿、种花、拍照；英语和数学自然长在玩法里，自由玩法永远不强制答题。

- 文档入口：[docs/game/README.md](../docs/game/README.md)；现状：[STATUS](../docs/game/reports/STATUS.md)；待办：[ROADMAP](../docs/game/ROADMAP.md)
- 玩法：[DESIGN](../docs/game/DESIGN.md)；界面：[UI](../docs/game/UI.md)；架构与账号：[OVERVIEW](../docs/game/architecture/OVERVIEW.md)、[SERVER](../docs/game/architecture/SERVER.md)
- 历史原文：[archive](../docs/game/archive/README.md)；旧原型 `../starlight_princess_dreamhouse.html` 原样冻结保留

## 玩什么

下表列 P1 经典场景；现行另有小镇、美发、超市、银行、公交等，全集见 [DESIGN](../docs/game/DESIGN.md)。

| 场景 | 做什么 | 练到什么 |
| --- | --- | --- |
| 我的秘密小屋 | 摆家具、照顾伙伴、做菜 | 方位介词、家具英语 |
| 闪耀美妆衣帽间 | 换装、待客、时装秀、拍照 | 听英语愿望、衣物单词 |
| 甜甜圈魔法屋 | 做甜品、收银算账、布置 | 加减乘法、找零、测量 |
| 魔法花园（P1） | 种花、采摘、花束订单 | 花与颜色英文、数数 |
| 星光英语屋 | 多主题听音选择 | 食物、动物、颜色等词句 |
| 小镇精品店 | 试穿、买衣饰家具、收银 | 百以内加法 |
| 星光手机 App | 贴纸/相册/食谱等（原图鉴并入） | — |

**星级（P1）**：订单 ★–★★★ 三档奖励 5–8 / 10–14 / 16–22 星光币（`economy.json`），自由玩法不强制答题；英语屋整组独立听对得币（词 6、句 10）。

## 技术

Vite 8 + TypeScript 7 + 程序化 SVG 美术源 + PixiJS v8 单轨世界渲染（外层 HTML/DOM HUD 与极薄透明命中代理）。运行时精确锁定 `gsap` 3.15.1（只经 `src/ui/motion/motionTimeline.ts` 导入）、`pixi.js` 8.24.0（场景粒子统一 `PixiFxLayer`）与 `canvas-confetti` 1.9.4（庆祝撒花反馈特效，只经 `src/ui/motion/celebration.ts` 动态导入，用户 2026-12-30 保留；见 [UI](../docs/game/UI.md) §8.1）。
账号、云存档与权威经济/厨房由 `game-server/`（Fastify + 内置 `node:sqlite`）提供：**正式游玩须登录**，联网只走同源 `/api/v1` 与静态素材；IndexedDB 为本机缓存，无统计脚本、浏览器不直连外网。

## 本地开发

Node 推荐按根 `.node-version` **24.22.2**（`game` `^20.19.0 || >=22.12.0`，`server` `>=24.22.2`）。Playwright 只在根装一份，先根目录 `npm ci` 再进 `game-client/`：

```bash
npm ci && npm run dev   # http://127.0.0.1:5173/
```

- 正式游玩需账号服务端（部署见下节）。**自动化验证别用连真档 `game-server/data` 的 `dev:server`/`dev:full`**（见 [专属环境](../docs/game/development/ENVIRONMENT.md) §7）。
- 改 `public/content/*.json` 后跑 `npm run manifest`；emoji 黑白款后补 U+FE0F（`content.test.ts` 查，见 [公共环境](../docs/common/ENVIRONMENT.md) §6）。

## 构建与部署

`npm run build` 产出 `dist/`（类型检查 + 构建 + `sw.js`）；`npm run build:public` 公开构建（三套声音 `public: true` 都进）。Hash 路由支持子路径刷新不 404。**正式游玩必须连同源 `game-server/` 账号服务端，不能只把 `dist/` 传 GitHub Pages 等静态托管**（否则停登录页），部署见 [DEPLOYMENT](../docs/game/deployment/DEPLOYMENT.md)。换协议/主机/端口会读到另一份本地存档。

## 测试

在 `game-client/` 跑 `npm test`（单测）、`npm run test:e2e`（端到端）、`npm run test:all`（全部）。

- E2E 默认用**系统 Chrome**（`E2E_CHANNEL` 未设/空/`chrome`），`bundled` 需先根 `npm run browser:install`（见 [公共测试规范](../docs/common/TESTING.md) §3）。自动起隔离数据的 `game-server/`（端口 4179，`E2E_PORT` 改；`E2E_REUSE_SERVER=1` 仅复用本工程服务）。
- **手工 `playwright test` 必须带 `--output` 独立目录**（否则清空 `game-client/test-results/` 历史产物！）。例：`npx playwright test --headed --output ../.ai/e2e-headed`（日常优先 `npm run test:e2e`）。
- `npm run test:old-engine`：冻结桌面旧内核（Edge 92）手动冒烟，**不属于现行主线验收**（通过输出 `RESULT: PASS`）。

## 浏览器

主线只验收 **iPad Air 11 横屏 1180×820 触控模拟**（旋转用竖屏 820×1180）；PC、手机、旧内核专项冻结。**模拟不冒充真机**，未覆盖真机项见 [STATUS](../docs/game/reports/STATUS.md)。

## 语音

三套声音：`maisie`（微软女童英音，**默认主声音**，走 Azure 官方接口）、`cori-bright`（Piper 本地调亮女声，可选第二套）、`cori`（`legacy` 只留历史音频不补）。家长中心可切换/试听或选设备自带；后台只下选用那套，缺片段用本机英文语音兜底。

**生成规则（最高优先）**：
- **优先微软云 API**：`npm run voice` 默认给 `maisie` 走 **Azure 官方接口**（`scripts/azure-tts.mjs`），**不是只走显卡**。凭据 `AZURE_SPEECH_KEY`/`AZURE_SPEECH_REGION` 或 `keys.json`（`.ci-keys/`）的 `azure_speech`（`apiKey`/`region`）；缺凭据报错记阻塞、不改接口不伪造，密钥不入库。
- **Piper 必须 GPU、禁 CPU**：`PIPER_ONNX_PROVIDER` 只用 `auto`/`dml`/`cuda` 单进程；GPU 失败/用尽即停并报告询问，不兜底。禁设 `PIPER_ONNX_PROVIDER=cpu` 与 `PIPER_ONNX_ALLOW_CPU_ONCE`（脚本遗留开关待清理，禁用）。保留 `pitch: 1.15` rubberband 调音（改了整套重做）。

**增量与校验命令**（在 `game-client/`）：
- 安全增量 `npm run voice` / `npm run voice -- cori-bright`：只补缺/过期/损坏、不删文件，超 50 段加 `--yes`；先 `--dry-run` 预演（不联网不写）。
- `--force` 需先给范围或 `--yes`；`npm run voice:check` 核对一致性。
- `--prune` 单独跑不随生成删：先 `--prune --dry-run` 再 `--prune --yes`（只删 git 已记录文件）。

**新增朗读与素材核对**：
- 先在 `src/core/voice/` 登记（入口 `src/core/voice/voice-catalog.mjs`；撞名显式给 id），`npm test` 后 `npm run voice`；漏主声音音频卡主声音单测与**部署 CI**。`voice-ledger/` 不手改；`npm run manifest` 只认账本 `ready` 片段（生成后自动更新）。
- 细节见 [VOICE.md](../docs/game/architecture/VOICE.md) 与 [CREDITS](public/assets/CREDITS.md)。宠物叫声 `sfx.pet-*`（`public/assets/audio/sfx/` 4 段 CC0，`SFX` 表在 `scripts/gen-manifest.mjs`）首用才下载、失败用合成音（`src/ui/voice/audio.ts`）；换录音同步改 `SFX` 与 `CREDITS`。

## 数据与隐私

- 不采集姓名/生日/位置，无分析脚本；文本按纯文字安全显示。昵称随存档云同步，不只存本机。
- 家长中心可导出/导入备份；云存档见 [SERVER](../docs/game/architecture/SERVER.md)。PIN 非安全认证；禁本地存储提示「临时试玩」，关页即丢。
