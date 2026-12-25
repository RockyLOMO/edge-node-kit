# 归档的端到端用例（不再执行）

2026-12-10（43 号方案收口时）归档。这里的 20 个文件在 42 号方案的逐条对比里已经全部失败（其中 18 个在 main 上同样失败），
走的是 35–40 号改造前的界面：旧小镇画布 `.town-canvas`、旧房间编辑器 `.room-canvas`、小屋「互动 / 摆家具 / 房间」页签、
改造前的 v3 超市等。现行覆盖见 `docs/game/development/DOC42-E2E.md` 的「旧用例对应关系」。

- 放在 `game-client/tests/e2e/` 之外：Playwright（`testDir = ./tests/e2e`）不会收集它们，任何验证入口都不再执行。
- 没有删除：原文保留，方便以后查「当时是怎么测的」。要恢复某一条，把它移回 `tests/e2e/`，并按现行界面修好。
- 混在现行文件里的 22 条过时用例没有搬进来（删改现行文件里的用例容易误伤旁边的有效用例），
  仍由 `tools/testing/quarantine.json` 隔离：默认门禁不执行，报告按 deferred 列出。

| 文件 | 当时失败的原因 |
| --- | --- |
| `01-first-play.spec.ts` | 开局金币数等断言是 35–40 号改造前的值 |
| `02-salon-album.spec.ts` | 走旧小镇画布 `.town-canvas`，37 号已改为 2D 小镇 |
| `03-bakery-shop.spec.ts` | 走旧小镇画布和旧房间编辑器 `.room-canvas` |
| `06-deploy-layout.spec.ts` | 设备矩阵的用例体走已不存在的小屋「互动 / 摆家具 / 房间」页签、旧小镇和图鉴页签 |
| `07-touch.spec.ts` | 走旧房间编辑器的页签和 `.room-canvas` |
| `08-english.spec.ts` | 从旧小镇进入英语屋的入口已变 |
| `09-cat-care.spec.ts` | 「照顾小伙伴」现在有圆徽和宠物本体两个按钮，旧选择器歧义 |
| `10-p1-tiers-english.spec.ts` | 旧小镇入口和旧页签结构 |
| `11-garden.spec.ts` | 花园入口和订单文案已变 |
| `12-p2-content.spec.ts` | 旧房间编辑器和旧场景入口 |
| `15-n1.spec.ts` | 旧小屋页签 |
| `16-n2.spec.ts` | 「照顾小伙伴」选择器歧义 |
| `17-n3-english.spec.ts` | 旧英语屋入口 |
| `18-play-quests.spec.ts` | 旧心愿板入口 |
| `19-p2-stories.spec.ts` | 旧故事入口 |
| `21-town-play.spec.ts` | 旧小镇地图 |
| `26-pet-call.spec.ts` | 「照顾小伙伴」选择器歧义 |
| `36-voice-speech-ids.spec.ts` | 挂钟和茶会的入口已变 |
| `37-town-refactor.spec.ts` | 分区索引按钮已按 38 号收口；超市部分是改造前的 v3 展台 |
| `40-home-market-joint.spec.ts` | 走改造前的 v3 超市 |
