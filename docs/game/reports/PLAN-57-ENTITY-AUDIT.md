# Plan 57 · 实体几何审计（M1 / M3 覆盖清单）

> 57 号 §5：六个世界域的地面实体全部显式声明物理模式（solid / trigger / none），碰撞随实体定义走，实例只给世界变换。本文件和 `plan57-entity-audit.json` 由单测生成，不手改。

## 1. 目的与口径

- 五张非小屋地图的实体注册表由各 scene-def 模块的 builder 生成（场景闭包里不再手写矩形），小屋由 `core/scene/homeEntities.ts` 的 `buildHomeEntityRegistry` 生成；
- 每个已注册实例一行：defId、assetId、实例 ID、mapId、变换、碰撞体局部尺寸与模式、锚点、来源（哪张数据表）、验证状态；
- 验证状态：`verified` = solid 且占地和导航阻挡格对得上；`explained` = none（有明确理由）或已知近似（行上写明）；`invalid` = 缺声明 / 重复 ID / 非法锚点 / none 无理由 / 占地压不到任何阻挡格 / 导航挡了却解释不了；
- 导航核对两个方向：地面内每个导航阻挡格都要被某个 solid 实体的精确占地（或声明了的地形矩形、小镇景物外扩 5 的边距）盖住；每个 solid 实体的占地至少压到一个阻挡格；实体压到导航可走格的（导航栅格比实体小）按实例记成 beyond-nav；
- 站位（approach）落在导航不可走格、或落进任何 solid 里的，分别计入 anchorsOffNav / invalidAnchors。

## 2. 各地图汇总

| 地图 | builder | 实例 | solid / trigger / none | verified / explained / invalid | 定义 | 导航阻挡格 | 未解释 | 压到可走格 | 站位不在可走格 |
|---|---|---:|---|---|---:|---:|---:|---:|---:|
| 银行 bank | `buildBankEntityRegistry` | 9 | 6 / 0 / 3 | 6 / 3 / 0 | 9 | 44 | 0 | 0 | 0 |
| 超市 supermarket | `buildMarketEntityRegistry` | 108 | 73 / 0 / 35 | 73 / 35 / 0 | 80 | 1787 | 0 | 0 | 0 |
| 小镇 town | `buildTownEntityRegistry` | 763 | 354 / 0 / 409 | 352 / 411 / 0 | 70 | 10153 | 0 | 16 | 0 |
| 美容院 hair_salon | `buildBeautyEntityRegistry` | 38 | 20 / 0 / 18 | 20 / 18 / 0 | 38 | 1091 | 0 | 0 | 0 |
| 公交公司 bus_company | `buildBusCompanyEntityRegistry` | 24 | 19 / 0 / 5 | 19 / 5 / 0 | 24 | 1766 | 0 | 0 | 0 |
| 小屋 home | `buildHomeEntityRegistry（清单从注册表反推）` | 37 | 31 / 0 / 6 | 14 / 23 / 0 | 35 | 68 | 0 | 46 | 0 |

计数器（五张地图 + 小屋全部为 0）：缺碰撞声明、none 无理由、重复实例 ID、非法锚点、未知原点、未知定义、清单未注册；worldEntityDefs 校验错误 0、重复 defId 0。

## 3. 各地图登记了什么

- **银行** `buildBankEntityRegistry()`：取号机、三张等候长椅、两个柜台（solid，占地取自 `BANK_SOLID_RECTS`：长椅那条 318 宽的矩形沿 x 三等分、柜台在两个柜台锚点的中点一分为二，并集和旧矩形完全一样，导航不变）；入口 / 出口大门（门洞，none）和悬空叫号屏（墙挂，none）。站位：玩家接近点 `BANK_ANCHORS`，座位 `BANK_BENCH_SEATS`（每张椅子 2 座），柜员工位 `BANK_NPC_ANCHORS.b_teller_work_*`。
- **超市** `buildMarketEntityRegistry()`：从 `MARKET_STATIONS` 派生固定设施占地，与 `MARKET_WALL_RECTS` 的地形共同登记。当前 43 段地形墙 + 30 个带 solid 的设施（共 73 个 solid 实例）；接近点取站台的 standX / standY，座椅设施另挂 `seat` 锚点供公共 SeatSessionController 落座；收银台的顾客队列、Leo 与打工收银员脚点，以及扫描和交接触点均由 `MARKET_CHECKOUT_WORKSPACE` 派生；其余 6 个站台为 none（门洞 / 门禁闸 / 地面贴纸与标线 / 动态补货车），两扇门户的站位 = 成对门户的 approachAnchor、门槛 = thresholdAnchor；29 个在架 SKU 作为 surface 位置的小件挂在各自站台上，不独立占地。
- **小镇** `buildTownEntityRegistry()`：26 栋建筑（整栋体量矩形，每扇外门在墙基线上 8 处有 portal 门槛（= mapRegistry townPortal 的 threshold）、`townAnchors()` 的主门 / 出口门门前站位）、全部景物（含 4 座动物小屋）、48 号车库门洞（none 实体 `town:depot_gate`，带门槛和门内站位，成对门户 town_to_bus_depot 绑它）：树是树干圆 `town_tree_trunk`（树冠只遮挡），喷泉 / 荷花池是精确椭圆 solid，花坛 / 长椅 / 围栏 / 信箱 / 有底座的公园灯 / 候车亭 … 用景物自己的 solid 矩形，细杆 / 门牌 / 草花丛 / 水面灯为 none；长椅座位、活动点、公交站等候与排队位按 `townAnchors()` 的 owner 挂到对应实例。
- **美容院** `buildBeautyEntityRegistry()`：`BEAUTY_PROPS` 全量 33 件道具（原点 = 道具盒中心），solid 里 id 等于道具 id 的矩形迁成局部形状；被道具代管的 5 件共享设施（wash_shelf / wash_cart / style_cart / color_cart / makeup_bar）各自成为独立 solid 实例，代管的小件变为 none；站位取 customerStand / staffStand / sitPoint 和 `BEAUTY_PORTALS` 的门槛。
- **公交公司** `buildBusCompanyEntityRegistry()`：9 面墙（带门洞的墙是一个实例：门洞两侧两段，厚墙里的大门门脚以下再一段 below_opening——57 号 R6 给两扇大门开了真的能站进去的门洞，成对门户的门槛在门洞里）+ 15 件设施（原点 = 布局矩形中心），占地和 `buildBusCompanyNavGrid` 用同一组 `wallCollisionRects` / `propSolidRects`；售票柜台另有 `BUS_COMPANY_ANCHORS.counterStaff` 和三个排队位，两扇门各有门槛（portal 锚点 = `BUS_COMPANY_PORTALS.*.threshold`）。

## 4. 已知近似与非阻挡理由（explained）

| 地图 | 理由前缀 | 实例数 | 示例 |
|---|---|---:|---|
| 银行 bank | `door-opening` | 2 | door-opening: 通行由成对门户控制，无几何阻挡 |
| 银行 bank | `wall-mounted` | 1 | wall-mounted: 墙挂设备，不阻挡 |
| 公交公司 bus_company | `counter-top-item` | 2 | counter-top-item: 售票柜台台面上的小件，碰撞由 ticket_counter 承担 |
| 公交公司 bus_company | `door-opening` | 3 | door-opening: 入口大门开在 south_west 厚墙里（门洞），进出由成对门户 BUS_COMPANY_PORTALS.entry 处理，无几何阻挡 |
| 美容院 hair_salon | `counter-top-item` | 15 | counter-top-item: 台面 / 墙面小件（BEAUTY_PROPS.solid = []），不挡寻路 |
| 美容院 hair_salon | `door-opening` | 2 | door-opening: 门洞在墙带里，进出由成对门户（BEAUTY_PORTALS）处理，无几何阻挡 |
| 美容院 hair_salon | `floor-mat` | 1 | floor-mat: 宠物等候垫是地面软垫，可踩，不阻挡 |
| 超市 supermarket | `door-opening` | 2 | door-opening: 门洞，进出由成对门户（MARKET_SCENE_DEF.portals）处理，无几何阻挡；站位 = 门户的 approachAnchor |
| 超市 supermarket | `dynamic` | 1 | dynamic: 补货车是可推动的动态实体，本身不占货架位；推它的人用推车身位（PUSHING_PLAYER_FOOTPRINT，见 core/scene/actorFootprints.ts） |
| 超市 supermarket | `floor-decal` | 2 | floor-decal: 无购物出口地面贴纸文字（贴地标识，不阻挡通行） |
| 超市 supermarket | `gate` | 1 | gate: 单向入口闸，通行由有向门禁 gate_one_way_entry 控制，无几何阻挡 |
| 超市 supermarket | `surface-item` | 29 | surface-item: 在架商品，不独立占地 |
| 小镇 town | `door-opening` | 1 | door-opening: 车库门是室外车场的门洞（BUS_DEPOT_SEED.gate），进出由成对门户 town_to_bus_depot 处理，无几何阻挡 |
| 小镇 town | `ground-decal` | 136 | ground-decal: 草花丛是平面层地面装饰，不阻挡 |
| 小镇 town | `nav-raster-subset` | 2 | nav-raster-subset: 精确椭圆是扫掠形状（迁移前即是），43 号导航用 0.86 外接矩形 (1832.92,1387 134.16×86)，是椭圆的子集，导航不变 |
| 小镇 town | `thin-pole` | 229 | thin-pole: 路灯细杆不占导航格（43 号 §4.5 细杆规则），只参与遮挡 |
| 小镇 town | `tree-crown` | 4 | tree-crown: 树上串灯挂在锚定树的树冠里，不占行走面 |
| 小镇 town | `wall-mounted` | 25 | wall-mounted: 门牌挂在门 / 墙上（建筑体量内），不设碰撞 |
| 小镇 town | `water-visual` | 14 | water-visual: 喷泉灯只有水面视觉，喷泉本体已经是 solid 椭圆 |

导航栅格比实体小的格子（beyond-nav，导航可走、实体占地压到）：
- 小镇 town `town:prop_pond`：16 格
- 小屋 home `home:bath_tub:0`：4 格
- 小屋 home `home:bedroom_bed:0`：4 格
- 小屋 home `home:bedroom_nightstand:0`：1 格
- 小屋 home `home:bedroom_toybox:0`：3 格
- 小屋 home `home:garden_flower_01:0`：1 格
- 小屋 home `home:garden_flower_04:0`：2 格
- 小屋 home `home:garden_pet_house:0`：2 格
- 小屋 home `home:garden_pet_house:1`：2 格
- 小屋 home `home:garden_pool:0`：12 格
- 小屋 home `home:garden_tree_blossom_01:0`：1 格
- 小屋 home `home:garden_tree_shade_02:0`：1 格
- 小屋 home `home:garden_tree_shade_03:0`：3 格
- 小屋 home `home:garden_wish_fountain:0`：2 格
- 小屋 home `home:mirror:0`：3 格
- 小屋 home `home_chair_l`：1 格
- 小屋 home `home_chair_r`：1 格
- 小屋 home `home_dining`：3 格

### 已知问题（不在本工作包修复范围）

- 65 号横版超市：20 u 占地审计格与按身位膨胀的 10 u 实体细格都保留果蔬站位。两间北墙内室使用同一导航及实体几何注册表
- 小镇喷泉 / 荷花池：实体几何是精确椭圆（迁移前 scenes/town.ts 的扫掠形状就是这个），43 号导航网格用 0.86 外接矩形 townPropNavRect；矩形是椭圆的子集，所以导航栅格不变。荷花池的椭圆比矩形多出的部分跨过了 20 单位格线、压到 16 个导航可走格（beyond-nav 逐实例记着）；喷泉多出的 11 / 7 单位没有跨过格线，0 格。如果按「精确椭圆会改变阻挡格就退回旧矩形 solid + 椭圆 trigger」处理，今天的扫掠会被放松（人物能多走进椭圆尖端 11–18 单位），所以保留椭圆 solid、导航照旧
- 银行渲染层里的引导隔离带（542 / 596 两根立柱）和金库装饰只有渲染坐标、没有数据表条目，不在注册表里
- 小屋归 57 号 home 工作包：这里只从注册表反推清单核对（旋转 / 缩放按 0 / 1 记录），校准过的餐桌比 40 格的 dining 障碍块多压 3 个可走格是那边的已知近似

## 5. 未迁移项及原因

| 项 | 位置 | 原因 |
|---|---|---|
| static-mini-game-scenes | scenes/salon.ts / scenes/shop.ts / scenes/garden.ts（美妆衣帽间 / 小镇精品店 / 魔法花园） | 三个场景没有世界行走（面板 / 苗圃 / 衣柜操作，人物不在地图上走动），也没有地面实体需要碰撞——是独立小游戏，按 57 号 §5「其他可达世界」记录为不迁移；面包房 / 服饰店已由移动 lane 迁到 actorMovement + core/shopRoom.buildShopRoomWorld 的实体几何上（提交 5908f49b），不再是未迁移项 |
| bank-guard-npc-and-call-screen | scenes/bank.ts 保安大叔 / 叫号屏 | 保安是 NPC（actor）不是实体，不登记；叫号屏是墙挂设备，登记为 none。两者都不该有地面碰撞，这是定论不是遗漏 |

## 6. 重新生成

在 `game-client/` 下：`UPDATE_PLAN57_AUDIT=1 npx vitest run tests/unit/integration/doc57SceneEntityAudit.test.ts`（PowerShell：`$env:UPDATE_PLAN57_AUDIT='1'; npx vitest run tests/unit/integration/doc57SceneEntityAudit.test.ts; Remove-Item Env:UPDATE_PLAN57_AUDIT`）。不带环境变量时只断言，并核对已提交 JSON 里五张地图的部分和现算的一致。
