# 素材来源与授权 / Credits

本项目的美术、音效都是原创，语音的来源与说明见下表；不热链、不使用商业游戏提取资源。

## 美术（全部为项目内原创代码绘制的 SVG）

| 清单 renderer | 内容 | 来源 | 授权 |
| --- | --- | --- | --- |
| `character` | 320×400 分层角色（素体、表情、发型、服装、妆容、配饰） | 本仓库原创；基础造型沿用同仓库旧原型 `starlight_princess_dreamhouse.html` | 项目自有，可随项目分发 |
| `item` / `furniture` / `food` / `ingredient` | 衣饰图标、家具、甜品、配料 | 同上 | 项目自有 |
| `npc` / `pet` | 居民头像、宠物 | 本仓库原创 | 项目自有 |
| `background` / `roomTheme` / `stickerFrame` / `icon` | 拍照背景、房间主题、贴纸边框、界面图标 | 本仓库原创 | 项目自有 |

厨房近景沿用商品 SKU、菜品、角色和服饰的原始定义。柜体、餐具、食物加工阶段、双手及工具见 `src/renderers/kitchen/`。购物车、卫浴和分段滑门见 `src/renderers/objects/` 与 `src/renderers/fixtures/`。均为项目内程序化 SVG，项目自有，允许随项目分发。概念图只供对照。

这些素材由 `src/renderers/` 在运行时生成，没有独立的图片文件；清单（`manifest.json`）里 `type` 为 `svg-inline`。
以后要换成手绘 / AI 生成的图片，只需在清单中把对应 `assetId` 的条目改成 `type: "image"` 并填写 `path`、宽高与授权信息，存档不受影响。

## 入口概念宣传插画（51 号，`type: "image"`）

下列 6 张 WebP（1200×750，sRGB 无透明、无 EXIF，图内不含文字）仅用于登录页概念轮播展示（`Concept Art · 概念画面（非实机）`），按需加载且不进入语音整包；创作记录与原始文件指纹见 `game-client/art-src/entry/README.md`。

| 清单 assetId | 路径 | 来源 / 生成方式（2026-12-11） | 发布 SHA256（12 位） | 授权 |
| --- | --- | --- | --- | --- |
| `entry.showcase.home` | `assets/entry/showcase/01-home.webp` | 项目原创概念插画（`image-generator` 生成 + Pillow 转码 1200×750 WebP） | `1d441cf280f4` | 项目自有（`original`），随项目分发 |
| `entry.showcase.town` | `assets/entry/showcase/02-town.webp` | 同上 | `45a359224513` | 项目自有（`original`），随项目分发 |
| `entry.showcase.shopping` | `assets/entry/showcase/03-shopping.webp` | 同上 | `81b439f25573` | 项目自有（`original`），随项目分发 |
| `entry.showcase.money` | `assets/entry/showcase/04-money.webp` | 同上 | `b063ed5c3932` | 项目自有（`original`），随项目分发 |
| `entry.showcase.pets` | `assets/entry/showcase/05-pets.webp` | 同上 | `0ea0494cc799` | 项目自有（`original`），随项目分发 |
| `entry.showcase.learning` | `assets/entry/showcase/06-learning.webp` | 同上 | `c2c703e01b2c` | 项目自有（`original`），随项目分发 |

## 音效与背景音乐

除了下表的小伙伴叫声，其余音效和背景音乐全部由 Web Audio API 实时合成（`src/ui/audio.ts`），没有音频文件。

| 清单 assetId | 小伙伴 | 来源 | 作者 | 许可 |
| --- | --- | --- | --- | --- |
| `sfx.pet-cat` | 小猫咪 | Freesound [479272「New Cat Meow 1」](https://freesound.org/s/479272/) | steffcaffrey | CC0 |
| `sfx.pet-dog` | 小狗 | Freesound [583142「Puppy Bark」](https://freesound.org/s/583142/) | AntumDeluge | CC0 |
| `sfx.pet-rabbit` | 小兔子 | Wikimedia Commons [「Rabbit oinks and squeaks」](https://commons.wikimedia.org/wiki/File:Rabbit_oinks_and_squeaks.wav) | kessir | CC0 |
| `sfx.pet-duck` | 小黄鸭 | Freesound [418509「single quack from a duck」](https://freesound.org/s/418509/) | Mikes-MultiMedia | CC0 |

- 许可都是 **CC0 1.0（公有领域贡献）**，2026-12-06 逐个在来源页面上核对过。CC0 不要求署名，这里仍然记下作者和出处。
- 文件处理：Freesound 的取高质量预览（原始文件要登录才能下载），Commons 的取原始文件；裁掉首尾的安静（兔子那条是从 39 秒的录音里截出来的一声），转成 22.05 kHz 单声道、峰值统一到 −6 dB、MP3 64 kbps，放在 `assets/audio/sfx/`。
- 运行时第一次叫的时候才下载，不随声音包预加载；下载或解码失败时用回原来的合成提示音。

## 语音

英语的单词、物品名和常用句子有预先生成的 MP3，每段一个，放在 `assets/audio/voice/<声音>/`，由 `scripts/gen-voice.mjs` 生成；
家长可以在家长中心切换，也可以选「设备自带」。声音包里没有的句子、播放失败时的兜底，以及中文朗读，用浏览器 / 系统自带的
`speechSynthesis`（**不保证离线可用**，不同设备效果不同）；无论有没有声音，界面始终显示文字与图标，不阻塞游戏。

| 声音包 | 来源 | 授权 |
| --- | --- | --- |
| `maisie` 微软女童声（英音）**默认** | 微软 en-GB-MaisieNeural（微软语音表登记为 Female, Child）；2026-12-20 起经 Azure 官方语音接口生成（`scripts/azure-tts.mjs`），之前的片段由 Edge 在线语音经 edge-tts 生成，是同一个声音 | 随本项目一起分发 |
| `cori-bright` 英音女声·调亮（Piper）**可选** | 开源工具 Piper（`piper-tts` 1.9.0）+ 声音模型 en_GB-cori-high（huggingface.co/rhasspy/piper-voices），在本机离线生成，再用 ffmpeg rubberband 把音调调高 15% | 可随项目分发，依据见下面「Piper 声音的依据」 |
| `cori` 英音女声（Piper）**旧声音** | 同上，不调音调 | 同上。不再补新片段，已经生成的历史音频保留 |

### Piper 声音的依据（2026-12-04 核对）

- 模型卡（https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_GB/cori/high/MODEL_CARD）：训练数据 URL `https://librivox.org`，
  `License: public domain`，`Trained from scratch … All recordings came from LibriVox.org.`
- Piper 官方 COMMERCIAL_USE.md（https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/COMMERCIAL_USE.md）：`en_GB-cori-high | Public domain`，
  归在「Voices trained from scratch」下；同页写明「Whether that reaches a trained model, or audio it produces, is one of the open questions above」。
- Piper 官方 LICENSING.md（https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md）：`The Piper project makes no license grant of its own over voice models`；
  `Whether a trained model is a derivative work of its training corpus is an unsettled legal question. Piper takes no position on it.`
  也就是说：训练数据是公有领域，上游对模型权重和生成音频不作授权表态。
- 生成工具 `piper-tts`：1.3.0 起是 GPL-3.0-or-later（1.2.0 是 MIT），只约束工具本身，不随音频分发。
- 后期处理：ffmpeg（LGPL v2.1+；带 rubberband 滤镜的构建按 GPL v2+）、Rubber Band（GPL v2+）、libmp3lame（LGPL），都是工具许可，没有对输出音频设限的条款。

来源和授权同时登记在素材清单里（`manifest.json` 的 `voices` 和 `voice.<声音>.<片段>` 条目）。新增或替换声音时两边一起更新，单元测试会核对。

## 字体

只使用系统字体回退链，不分发字体文件。

## 第三方代码

### 运行时代码

经用户 2026-12-21 批准，按仓库依赖管理入口安装并精确锁定在 `game-client/package.json` 与 `game-client/package-lock.json`。版本、完整性哈希与许可字段以下均按当前工作区安装包和 lockfile 的实际条目登记；不依赖 CDN、试用插件、在线编辑器或全局对象。`gsap`、`canvas-confetti` 与 `pixi.js` 均进入正式构建产物 `dist/`（`gsap` 在 `motionTimeline` chunk，`canvas-confetti` 由 `celebration.ts` 动态导入拆块，`pixi.js` 拆为按需加载的 WebGL/渲染 chunk，不内联进主入口 `index` chunk；`canvas-confetti` 按用户 2026-12-30 最新指令保留用于庆祝撒花反馈特效）。开发期 `/lab/` 测试宿主亦可经 `vite.lab.config.ts` 单独构建到 `dist-lab/`。

| npm 包 | 锁定版本 | 来源 / 原仓库 | 许可与依据 | 实际使用范围 |
| --- | --- | --- | --- | --- |
| `gsap` | 3.15.1 | npm 正式包；原仓库 [greensock/GSAP](https://github.com/greensock/GSAP) | GreenSock 标准授权：[官方标准授权页](https://gsap.com/community/standard-license/)（包内 `package.json` 的 `license` 字段写作 `Standard 'no charge' license: https://gsap.com/standard-license.`，README 指向 https://gsap.com/standard-license ）。包内 README 版权行为 `Copyright (c) 2008-2026, GreenSock. All rights reserved.`。具体授权范围以官方标准授权页原文为准，本仓库不扩大解释 | 仅由 `game-client/src/ui/motion/motionTimeline.ts` 导入 GSAP 核心包（动态 `import('gsap')`），用于 DOM 与 Pixi 节点的一次性/可控时间线反馈动效（paused timeline、`gsap.context`）；不导入额外插件，不用全局 ticker 改速/休眠，不另开世界帧，不用 `onComplete` 发权威命令 |
| `pixi.js` | 8.24.0 | npm 正式包；原仓库 [pixijs/pixijs](https://github.com/pixijs/pixijs) | **MIT License**，包内 LICENSE 版权行 `Copyright (c) 2013-2023 Mathew Groves, Chad Engler`（PixiJS Team）。要求分发时保留版权与许可声明 | 用户 2026-12-28 批准精确安装；76 号扩展为全游戏 Pixi 单轨渲染：实景世界（`PixiWorldRenderer`）、人物 `ActorPixiRig`、宠物视图、镜面 `RenderTexture`（`PixiMirrorPool`）、`PixiFxLayer` GPU 粒子池与 `/lab/` 共用全局唯一 `Application`/WebGL 上下文，关闭 Pixi ticker、`preserveDrawingBuffer:false`，由 `SceneScope.raf` 可见时钟同步与上屏；美术源仍为 `src/renderers/` 可读 SVG。不驱动步态相位/寻路/世界循环。传递依赖许可见下表注 |
| `canvas-confetti` | 1.9.4 | npm 正式包；原仓库 [catdad/canvas-confetti](https://github.com/catdad/canvas-confetti) | **ISC License**，`Copyright (c) 2020, Kiril Vatev`。许可声明要求分发时保留版权与许可声明（ISC 全文见安装包 LICENSE，构建产物须保留其声明）；包为纯客户端组件，按模块打包同源加载 | 用户 2026-12-30 明确指令保留用于庆祝撒花特效（覆盖 76 号原 §2.1 移除条款）。仅由 `game-client/src/ui/motion/celebration.ts` 动态导入，用于合规撒花（仅首次且非重放的完成回执、按事件去重、`disableForReducedMotion:true`）；只管短暂反馈装饰，不承担游戏时间、步态或世界循环 |
| `@types/canvas-confetti` | 1.9.0 | DefinitelyTyped 类型声明（npm 正式包，仅开发期，不进入 `dist/`） | **MIT**，`Copyright (c) Microsoft Corporation`（见安装包 LICENSE） | 仅供 TypeScript 类型检查，不进入 `dist/` |
| `fast-check` | 5.0.1 | npm 正式包；原仓库 [dubzzz/fast-check](https://github.com/dubzzz/fast-check) | **MIT License**，包内 LICENSE 版权行 `Copyright (c) 2017 Nicolas DUBIEN`。传递依赖 `pure-rand@8.4.2`（MIT） | 用户 2026-12-28 批准精确安装（`devDependencies`）。仅用于 `gait3d` 步态数学属性测试（`tests/unit/movement/`），`src/` 零引用、不进入任何运行时/构建产物 |

- `pixi.js@8.24.0` 传递依赖（按 `game-client/package-lock.json` 实际锁定版本核对 `package.json` `license` 字段）：`colord@2.14.1`（MIT）、`earcut@3.3.0`（ISC）、`eventemitter3@5.0.4`（MIT）、`gifuct-js@2.1.2`（MIT，内含 `js-binary-schema-parser@2.0.3`（MIT））、`ismobilejs@1.1.1`（MIT）、`parse-svg-path@0.2.0`（MIT）、`tiny-lru@11.4.7`（BSD-3-Clause）、`@xmldom/xmldom@0.8.15`（MIT）、`@types/earcut@3.0.0`（MIT，类型声明）、`@webgpu/types@0.1.74`（BSD-3-Clause，类型声明）；全部均为正式 release 版本，`npm audit` 0 漏洞。各包 LICENSE 全文保留在各自 `node_modules/<pkg>/LICENSE`。

- 运行时接入约定见 `AGENTS.md` §2.1 第 24 条和 [66 号方案 §7](../../../docs/66-手机食谱与全屏双手厨房及食材库存闭环实施方案.md#7-动效声音和美术)：依赖只在各自统一适配器/渲染入口导入（`gsap` 仅 `motionTimeline.ts`，`canvas-confetti` 仅 `celebration.ts`，`pixi.js` 仅渲染与 `PixiFxLayer` 粒子层），严禁驱动步态相位或世界模拟循环；进入场景时预取同源拆分块并接入现有资源清单和离线缓存；WebGL/库块加载失败可回退并记诊断；正式验收在标准在线构建核对产物与分包。后续按「最小量引入、按阶段验证」批准的新包，须在安装并实际进入代码时同步在本表登记版本、许可与使用范围。
- 产物大小：按 66 号 §7.1 在标准生产构建后记录拆分前后 gzip 字节（目标两库合计新增 ≤90 KiB gzip，以实测为准）。本次仅维护文档与依赖登记，未运行构建，这里不填写未实测数字。

### 开发期依赖（历史说明，不进入 `dist/` 运行时代码）

Vite（MIT）、TypeScript（Apache-2.0）、Vitest（MIT）、fake-indexeddb（MIT）、@types/node（MIT）、Playwright（Apache-2.0）。
