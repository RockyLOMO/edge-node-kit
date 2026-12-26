/**
 * 57 号 M3 / T05：六域实体几何注册表审计 + 覆盖清单生成。
 *
 * - 五张非小屋地图（银行 / 超市 / 小镇 / 美容院 / 公交公司）的实体注册表都由各自 scene-def 模块的 builder 生成，
 *   场景闭包里不再手写矩形；这里按 builder 的装配清单逐实例审计：0 缺碰撞声明、0 重复实例 ID、0 非法锚点、
 *   0 none 无理由、每个 solid 实例占地都压到导航阻挡格、导航挡的格子都能用实体 + 地形 + 边距解释；
 * - 小屋（home）用 homeEntities 的 buildHomeEntityRegistry，从注册表反推清单核对（小屋归另一个工作包，这里只核对任务书列出的几项）；
 * - 环境变量 UPDATE_PLAN57_AUDIT=1 时同时写出 docs/game/reports/plan57-entity-audit.json 和 PLAN-57-ENTITY-AUDIT.md，
 *   否则只断言；默认还会核对已提交的 JSON 里五张地图的部分和现在生成的一致（清单不能过期）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { NavGrid, NavRect2D } from '../../../src/core/home/roomNav';
import { build2DNavGrid, buildNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import { canOccupy, collisionCounters, resolveNavCellSize } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import type { ResolvedCollider } from '../../../src/core/scene/navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import type { EntityNavGrid } from '../../../src/core/scene/navigation/entityNav';
import { planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import { BANK_ENTRY_ARRIVAL, findPairedPortal } from '../../../src/core/scene/mapRegistry';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import {
  auditEntityRegistry,
  auditWorldEntityDefs,
  isCleanAudit,
  registryFromManifest,
  type EntityAudit,
  type EntityAuditRow,
  type EntityBuildManifest,
} from '../../../src/core/scene/entityAudit';
import {
  BANK_ANCHORS,
  BANK_SOLID_RECTS,
  bankBenchSolidRects,
  bankCounterSolidRects,
  bankEntityBuild,
  buildBankEntityNav,
  buildBankEntityRegistry,
  buildBankNavGrid,
} from '../../../src/core/scene/bank/bankSceneDef';
import {
  MARKET_ANCHORS,
  MARKET_SKU_SLOTS,
  MARKET_SCENE_DEF,
  MARKET_STATIONS,
  MARKET_WALL_RECTS,
  buildMarketEntityNav,
  buildMarketEntityRegistry,
  buildMarketNavGrid,
  marketEntityBuild,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { marketAccessSegments } from '../../../src/core/scene/supermarket/marketLayout';
import { renderMarketStationArtSVG } from '../../../src/renderers/supermarket/marketScene';
import {
  TOWN_ACTIVITY_ANCHORS,
  TOWN_NAV_CELL,
  TOWN_TREE_TRUNK_DEF_ID,
  TOWN_WORLD_W,
  benchSeatAnchors,
  buildTownEntityRegistry,
  buildTownNavGrid,
  townEntityBuild,
} from '../../../src/core/scene/town/townSceneDef';
import {
  BEAUTY_ARRIVALS,
  BEAUTY_FLOOR,
  BEAUTY_PROPS,
  BEAUTY_SALON_SCENE_DEF,
  beautyEntityBuild,
  buildBeautyEntityNav,
  buildBeautyEntityRegistry,
  buildBeautySalonNavGrid,
} from '../../../src/core/scene/hair_salon/beautyMap';
import {
  BUS_COMPANY_ARRIVALS,
  BUS_COMPANY_FLOOR,
  BUS_COMPANY_PROPS,
  BUS_COMPANY_SCENE_DEF,
  BUS_COMPANY_WALLS,
  buildBusCompanyEntityNav,
  buildBusCompanyEntityRegistry,
  buildBusCompanyNavGrid,
  busCompanyEntityBuild,
} from '../../../src/core/scene/bus_company/busCompanySceneDef';
import { TOWN_BUILDINGS, TOWN_DEFAULT_SPAWN, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import { HOME_MAP_ID, HOME_DOOR_BACK_WALL_DEF_ID, HOME_DOOR_BACK_WALL_ID, buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import { buildHomeNavGrid } from '../../../src/core/home/homeStarterLayout';
import { loadContent } from '../../helpers';

const UPDATE = process.env.UPDATE_PLAN57_AUDIT === '1';
const REPORTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/game/reports');
const JSON_PATH = resolve(REPORTS_DIR, 'plan57-entity-audit.json');
const MD_PATH = resolve(REPORTS_DIR, 'PLAN-57-ENTITY-AUDIT.md');

type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

interface MapAuditInput {
  readonly mapId: string;
  readonly builderName: string;
  readonly builder: () => EntityGeometryRegistry;
  readonly manifest: () => EntityBuildManifest;
  readonly nav: () => NavGrid;
  readonly navPad?: number;
  readonly floorRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly worldTerrainRects?: readonly NavRect2D[];
  /** 导航栅格比实体小的已知实例（精确椭圆 vs 0.86 外接矩形） */
  readonly beyondNavAllowed: readonly string[];
}

const TOWN_BORDER_TOP: readonly NavRect2D[] = [{ id: 'border_top', x: 0, y: 0, width: TOWN_WORLD_W, height: 20 }];

const MAPS: readonly MapAuditInput[] = [
  {
    mapId: 'bank',
    builderName: 'buildBankEntityRegistry',
    builder: buildBankEntityRegistry,
    manifest: bankEntityBuild,
    nav: buildBankNavGrid,
    beyondNavAllowed: [],
  },
  {
    mapId: 'supermarket',
    builderName: 'buildMarketEntityRegistry',
    builder: buildMarketEntityRegistry,
    manifest: marketEntityBuild,
    nav: buildMarketNavGrid,
    beyondNavAllowed: [],
  },
  {
    mapId: 'town',
    builderName: 'buildTownEntityRegistry',
    builder: buildTownEntityRegistry,
    manifest: townEntityBuild,
    nav: buildTownNavGrid,
    // townPropNavRect 给景物 solid 四周各留 5；北边界 20 宽是地形不是实体
    navPad: 5,
    worldTerrainRects: TOWN_BORDER_TOP,
    // 喷泉的椭圆比 0.86 外接矩形多出的 11 / 7 单位没有跨过任何一条 20 格线，荷花池多出的跨过了（审计里逐实例记）
    beyondNavAllowed: ['town:prop_pond'],
  },
  {
    mapId: 'hair_salon',
    builderName: 'buildBeautyEntityRegistry',
    builder: buildBeautyEntityRegistry,
    manifest: beautyEntityBuild,
    nav: buildBeautySalonNavGrid,
    floorRect: BEAUTY_FLOOR,
    beyondNavAllowed: [],
  },
  {
    mapId: 'bus_company',
    builderName: 'buildBusCompanyEntityRegistry',
    builder: buildBusCompanyEntityRegistry,
    manifest: busCompanyEntityBuild,
    nav: buildBusCompanyNavGrid,
    floorRect: BUS_COMPANY_FLOOR,
    beyondNavAllowed: [],
  },
];

function auditMap(m: MapAuditInput): EntityAudit {
  return auditEntityRegistry(m.builder(), m.mapId, {
    instances: m.manifest().instances,
    nav: m.nav(),
    navPad: m.navPad,
    floorRect: m.floorRect,
    worldTerrainRects: m.worldTerrainRects,
  });
}

// ───────────────────── 报告 ─────────────────────

interface MapSummary {
  readonly mapId: string;
  readonly builder: string;
  readonly enumeration: 'manifest' | 'derived';
  readonly instances: number;
  readonly solid: number;
  readonly trigger: number;
  readonly none: number;
  readonly definitions: number;
  readonly verified: number;
  readonly explained: number;
  readonly invalid: number;
  readonly navBlockedCells: number | null;
  readonly unexplainedBlockedCells: number | null;
  readonly cellsBeyondNav: number | null;
  readonly anchorsOffNav: number | null;
}

interface Plan57AuditReport {
  readonly plan: 57;
  readonly kind: 'plan57-entity-audit';
  readonly generator: string;
  readonly maps: Record<string, EntityAudit>;
  readonly summary: readonly MapSummary[];
  readonly worldEntityDefs: ReturnType<typeof auditWorldEntityDefs>;
  readonly knownIssues: readonly string[];
  readonly unmigrated: readonly { readonly id: string; readonly where: string; readonly reason: string }[];
}

const KNOWN_ISSUES: readonly string[] = [
  '65 号横版超市：20 u 占地审计格与按身位膨胀的 10 u 实体细格都保留果蔬站位。两间北墙内室使用同一导航及实体几何注册表',
  '小镇喷泉 / 荷花池：实体几何是精确椭圆（迁移前 scenes/town.ts 的扫掠形状就是这个），43 号导航网格用 0.86 外接矩形 townPropNavRect；矩形是椭圆的子集，所以导航栅格不变。荷花池的椭圆比矩形多出的部分跨过了 20 单位格线、压到 16 个导航可走格（beyond-nav 逐实例记着）；喷泉多出的 11 / 7 单位没有跨过格线，0 格。如果按「精确椭圆会改变阻挡格就退回旧矩形 solid + 椭圆 trigger」处理，今天的扫掠会被放松（人物能多走进椭圆尖端 11–18 单位），所以保留椭圆 solid、导航照旧',
  '银行渲染层里的引导隔离带（542 / 596 两根立柱）和金库装饰只有渲染坐标、没有数据表条目，不在注册表里',
  '小屋归 57 号 home 工作包：这里只从注册表反推清单核对（旋转 / 缩放按 0 / 1 记录），校准过的餐桌比 40 格的 dining 障碍块多压 3 个可走格是那边的已知近似',
];

const UNMIGRATED: readonly Plan57AuditReport['unmigrated'][number][] = [
  {
    id: 'static-mini-game-scenes',
    where: 'scenes/salon.ts / scenes/shop.ts / scenes/garden.ts（美妆衣帽间 / 小镇精品店 / 魔法花园）',
    reason:
      '三个场景没有世界行走（面板 / 苗圃 / 衣柜操作，人物不在地图上走动），也没有地面实体需要碰撞——是独立小游戏，按 57 号 §5「其他可达世界」记录为不迁移；面包房 / 服饰店已由移动 lane 迁到 actorMovement + core/shopRoom.buildShopRoomWorld 的实体几何上（提交 5908f49b），不再是未迁移项',
  },
  {
    id: 'bank-guard-npc-and-call-screen',
    where: 'scenes/bank.ts 保安大叔 / 叫号屏',
    reason: '保安是 NPC（actor）不是实体，不登记；叫号屏是墙挂设备，登记为 none。两者都不该有地面碰撞，这是定论不是遗漏',
  },
];

function summarize(mapId: string, builder: string, a: EntityAudit): MapSummary {
  const c = a.counters;
  return {
    mapId,
    builder,
    enumeration: c.enumeration,
    instances: c.instances,
    solid: c.byMode.solid,
    trigger: c.byMode.trigger,
    none: c.byMode.none,
    definitions: c.definitions,
    verified: c.byStatus.verified,
    explained: c.byStatus.explained,
    invalid: c.byStatus.invalid,
    navBlockedCells: a.nav?.navBlockedCells ?? null,
    unexplainedBlockedCells: a.nav?.unexplainedBlockedCells ?? null,
    cellsBeyondNav: a.nav?.cellsBeyondNav ?? null,
    anchorsOffNav: a.nav?.anchorsOffNav.length ?? null,
  };
}

function auditHome(): EntityAudit | null {
  // 小屋：homeEntities 由另一个工作包维护；它存在就按同一套审计核对（清单从注册表反推）
  const content = loadContent();
  const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
  // T05 本来的审计输入是 40 格兼容阻挡图 buildNavGrid（后墙按同一份 GARDEN 几何补进它的内置阻挡格，树也照旧整格挡）；
  // 生产 RoomSimulation / 宠物 / 寻路仍走 buildHomeNavGrid（实体注册表派生、树干按真实圆形碰撞），这里不替换
  const nav = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  return auditEntityRegistry(registry, HOME_MAP_ID, { nav });
}

function buildReport(): Plan57AuditReport {
  const maps: Record<string, EntityAudit> = {};
  const summary: MapSummary[] = [];
  for (const m of MAPS) {
    const a = auditMap(m);
    maps[m.mapId] = a;
    summary.push(summarize(m.mapId, m.builderName, a));
  }
  const home = auditHome();
  if (home) {
    maps[HOME_MAP_ID] = home;
    summary.push(summarize(HOME_MAP_ID, 'buildHomeEntityRegistry（清单从注册表反推）', home));
  }
  return { plan: 57, kind: 'plan57-entity-audit', generator: 'game-client/tests/unit/integration/doc57SceneEntityAudit.test.ts（UPDATE_PLAN57_AUDIT=1）', maps, summary, worldEntityDefs: auditWorldEntityDefs(), knownIssues: KNOWN_ISSUES, unmigrated: UNMIGRATED };
}

/** 已知近似 / 非阻挡理由：按 地图 × 理由前缀 汇总（explained 的行） */
function approximationGroups(report: Plan57AuditReport): Array<{ mapId: string; prefix: string; count: number; sample: string }> {
  const groups = new Map<string, { mapId: string; prefix: string; count: number; sample: string }>();
  for (const a of Object.values(report.maps)) {
    for (const row of a.rows) {
      const note = row.verification.notes.find((n) => !n.startsWith('beyond-nav') && !n.startsWith('derived-instance') && !n.startsWith('outside-floor'));
      if (row.verification.status !== 'explained' || !note) continue;
      const prefix = note.split(':')[0];
      const key = `${a.mapId}|${prefix}`;
      const g = groups.get(key);
      if (g) g.count += 1;
      else groups.set(key, { mapId: a.mapId, prefix, count: 1, sample: note });
    }
  }
  return [...groups.values()].sort((x, y) => x.mapId.localeCompare(y.mapId) || x.prefix.localeCompare(y.prefix));
}

function renderMarkdown(report: Plan57AuditReport): string {
  const name = (id: string): string =>
    ({ bank: '银行 bank', supermarket: '超市 supermarket', town: '小镇 town', hair_salon: '美容院 hair_salon', bus_company: '公交公司 bus_company', home: '小屋 home' })[id] ?? id;
  const out: string[] = [];
  out.push('# Plan 57 · 实体几何审计（M1 / M3 覆盖清单）');
  out.push('');
  out.push('> 57 号 §5：六个世界域的地面实体全部显式声明物理模式（solid / trigger / none），碰撞随实体定义走，实例只给世界变换。本文件和 `plan57-entity-audit.json` 由单测生成，不手改。');
  out.push('');
  out.push('## 1. 目的与口径');
  out.push('');
  out.push('- 五张非小屋地图的实体注册表由各 scene-def 模块的 builder 生成（场景闭包里不再手写矩形），小屋由 `core/scene/homeEntities.ts` 的 `buildHomeEntityRegistry` 生成；');
  out.push('- 每个已注册实例一行：defId、assetId、实例 ID、mapId、变换、碰撞体局部尺寸与模式、锚点、来源（哪张数据表）、验证状态；');
  out.push('- 验证状态：`verified` = solid 且占地和导航阻挡格对得上；`explained` = none（有明确理由）或已知近似（行上写明）；`invalid` = 缺声明 / 重复 ID / 非法锚点 / none 无理由 / 占地压不到任何阻挡格 / 导航挡了却解释不了；');
  out.push('- 导航核对两个方向：地面内每个导航阻挡格都要被某个 solid 实体的精确占地（或声明了的地形矩形、小镇景物外扩 5 的边距）盖住；每个 solid 实体的占地至少压到一个阻挡格；实体压到导航可走格的（导航栅格比实体小）按实例记成 beyond-nav；');
  out.push('- 站位（approach）落在导航不可走格、或落进任何 solid 里的，分别计入 anchorsOffNav / invalidAnchors。');
  out.push('');
  out.push('## 2. 各地图汇总');
  out.push('');
  out.push('| 地图 | builder | 实例 | solid / trigger / none | verified / explained / invalid | 定义 | 导航阻挡格 | 未解释 | 压到可走格 | 站位不在可走格 |');
  out.push('|---|---|---:|---|---|---:|---:|---:|---:|---:|');
  for (const s of report.summary) {
    out.push(
      `| ${name(s.mapId)} | \`${s.builder}\` | ${s.instances} | ${s.solid} / ${s.trigger} / ${s.none} | ${s.verified} / ${s.explained} / ${s.invalid} | ${s.definitions} | ${s.navBlockedCells ?? '—'} | ${s.unexplainedBlockedCells ?? '—'} | ${s.cellsBeyondNav ?? '—'} | ${s.anchorsOffNav ?? '—'} |`,
    );
  }
  out.push('');
  const counterNames: ReadonlyArray<[keyof EntityAudit['counters'], string]> = [
    ['missingColliderDeclarations', '缺碰撞声明'],
    ['nonSolidWithoutReason', 'none 无理由'],
    ['duplicateInstanceIds', '重复实例 ID'],
    ['invalidAnchors', '非法锚点'],
    ['unknownOrigin', '未知原点'],
    ['unknownDefinitions', '未知定义'],
    ['unregisteredInstances', '清单未注册'],
  ];
  const offending = Object.values(report.maps).flatMap((a) => counterNames.filter(([k]) => a.counters[k] !== 0).map(([k, label]) => `${name(a.mapId)} ${label} ${a.counters[k]}`));
  out.push(
    offending.length
      ? `计数器非零项：${offending.join('、')}；worldEntityDefs 校验错误 ${report.worldEntityDefs.errors.length}、重复 defId ${report.worldEntityDefs.duplicateDefIds.length}。`
      : `计数器（五张地图 + 小屋全部为 0）：${counterNames.map(([, l]) => l).join('、')}；worldEntityDefs 校验错误 ${report.worldEntityDefs.errors.length}、重复 defId ${report.worldEntityDefs.duplicateDefIds.length}。`,
  );
  out.push('');
  out.push('## 3. 各地图登记了什么');
  out.push('');
  out.push('- **银行** `buildBankEntityRegistry()`：取号机、三张等候长椅、两个柜台（solid，占地取自 `BANK_SOLID_RECTS`：长椅那条 318 宽的矩形沿 x 三等分、柜台在两个柜台锚点的中点一分为二，并集和旧矩形完全一样，导航不变）；入口 / 出口大门（门洞，none）和悬空叫号屏（墙挂，none）。站位：玩家接近点 `BANK_ANCHORS`，座位 `BANK_BENCH_SEATS`（每张椅子 2 座），柜员工位 `BANK_NPC_ANCHORS.b_teller_work_*`。');
  out.push('- **超市** `buildMarketEntityRegistry()`：从 `MARKET_STATIONS` 派生固定设施占地，与 `MARKET_WALL_RECTS` 的地形共同登记。当前 ' + MARKET_WALL_RECTS.length + ' 段地形墙 + ' + MARKET_STATIONS.filter(s => s.solid?.length).length + ' 个带 solid 的设施（共 ' + report.maps.supermarket.counters.byMode.solid + ' 个 solid 实例）；接近点取站台的 standX / standY，座椅设施另挂 `seat` 锚点供公共 SeatSessionController 落座；收银台的顾客队列、Leo 与打工收银员脚点，以及扫描和交接触点均由 `MARKET_CHECKOUT_WORKSPACE` 派生；其余 6 个站台为 none（门洞 / 门禁闸 / 地面贴纸与标线 / 动态补货车），两扇门户的站位 = 成对门户的 approachAnchor、门槛 = thresholdAnchor；29 个在架 SKU 作为 surface 位置的小件挂在各自站台上，不独立占地。');
  out.push('- **小镇** `buildTownEntityRegistry()`：26 栋建筑（整栋体量矩形，每扇外门在墙基线上 8 处有 portal 门槛（= mapRegistry townPortal 的 threshold）、`townAnchors()` 的主门 / 出口门门前站位）、全部景物（含 4 座动物小屋）、48 号车库门洞（none 实体 `town:depot_gate`，带门槛和门内站位，成对门户 town_to_bus_depot 绑它）：树是树干圆 `town_tree_trunk`（树冠只遮挡），喷泉 / 荷花池是精确椭圆 solid，花坛 / 长椅 / 围栏 / 信箱 / 有底座的公园灯 / 候车亭 … 用景物自己的 solid 矩形，细杆 / 门牌 / 草花丛 / 水面灯为 none；长椅座位、活动点、公交站等候与排队位按 `townAnchors()` 的 owner 挂到对应实例。');
  out.push('- **美容院** `buildBeautyEntityRegistry()`：`BEAUTY_PROPS` 全量 33 件道具（原点 = 道具盒中心），solid 里 id 等于道具 id 的矩形迁成局部形状；被道具代管的 5 件共享设施（wash_shelf / wash_cart / style_cart / color_cart / makeup_bar）各自成为独立 solid 实例，代管的小件变为 none；站位取 customerStand / staffStand / sitPoint 和 `BEAUTY_PORTALS` 的门槛。');
  out.push('- **公交公司** `buildBusCompanyEntityRegistry()`：9 面墙（带门洞的墙是一个实例：门洞两侧两段，厚墙里的大门门脚以下再一段 below_opening——57 号 R6 给两扇大门开了真的能站进去的门洞，成对门户的门槛在门洞里）+ 15 件设施（原点 = 布局矩形中心），占地和 `buildBusCompanyNavGrid` 用同一组 `wallCollisionRects` / `propSolidRects`；售票柜台另有 `BUS_COMPANY_ANCHORS.counterStaff` 和三个排队位，两扇门各有门槛（portal 锚点 = `BUS_COMPANY_PORTALS.*.threshold`）。');
  out.push('');
  out.push('## 4. 已知近似与非阻挡理由（explained）');
  out.push('');
  const groups = approximationGroups(report);
  out.push('| 地图 | 理由前缀 | 实例数 | 示例 |');
  out.push('|---|---|---:|---|');
  for (const g of groups) out.push(`| ${name(g.mapId)} | \`${g.prefix}\` | ${g.count} | ${g.sample.replaceAll('|', '\\|')} |`);
  out.push('');
  const beyond = Object.values(report.maps).flatMap((a) => Object.entries(a.nav?.cellsBeyondNavByInstance ?? {}).map(([id, n]) => `- ${name(a.mapId)} \`${id}\`：${n} 格`));
  out.push('导航栅格比实体小的格子（beyond-nav，导航可走、实体占地压到）：');
  out.push(...(beyond.length ? beyond : ['- 无']));
  out.push('');
  out.push('### 已知问题（不在本工作包修复范围）');
  out.push('');
  for (const k of report.knownIssues) out.push(`- ${k}`);
  out.push('');
  out.push('## 5. 未迁移项及原因');
  out.push('');
  out.push('| 项 | 位置 | 原因 |');
  out.push('|---|---|---|');
  for (const u of report.unmigrated) out.push(`| ${u.id} | ${u.where} | ${u.reason} |`);
  out.push('');
  out.push('## 6. 重新生成');
  out.push('');
  out.push("在 `game-client/` 下：`UPDATE_PLAN57_AUDIT=1 npx vitest run tests/unit/integration/doc57SceneEntityAudit.test.ts`（PowerShell：`$env:UPDATE_PLAN57_AUDIT='1'; npx vitest run tests/unit/integration/doc57SceneEntityAudit.test.ts; Remove-Item Env:UPDATE_PLAN57_AUDIT`）。不带环境变量时只断言，并核对已提交 JSON 里五张地图的部分和现算的一致。");
  out.push('');
  return out.join('\n');
}

const markdown = (): string => renderMarkdown(getReport());

let cachedReport: Plan57AuditReport | null = null;
function getReport(): Plan57AuditReport {
  if (!cachedReport) cachedReport = buildReport();
  return cachedReport;
}

/** JSON 文本：结构缩进 2，实例每行一个——小镇 754 行也能按行看 diff，文件比整体缩进小一半 */
function json(): string {
  const report = getReport();
  const mapText = Object.entries(report.maps)
    .map(([mapId, a]) => {
      const { rows, ...rest } = a;
      const inner = `${JSON.stringify(rest, null, 2).slice(0, -2)},\n  "rows": [\n${rows.map((r) => `    ${JSON.stringify(r)}`).join(',\n')}\n  ]\n}`;
      return `    ${JSON.stringify(mapId)}: ${inner.split('\n').map((l, i) => (i === 0 ? l : `    ${l}`)).join('\n')}`;
    })
    .join(',\n');
  const { maps: _maps, ...top } = report;
  const topText = JSON.stringify(top, null, 2).slice(0, -2);
  return `${topText},\n  "maps": {\n${mapText}\n  }\n}\n`;
}

// ───────────────────── 工具 ─────────────────────

function blockedCells(grid: NavGrid, floor: Rect | null): Set<string> {
  const out = new Set<string>();
  const cs = grid.cellSize ?? 40;
  const ox = grid.originX ?? grid.originCol * cs;
  const oy = grid.originY ?? 120;
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      if (grid.walkable[r][c]) continue;
      if (floor) {
        const cx = ox + c * cs + cs / 2;
        const cy = oy + r * cs + cs / 2;
        if (cx < floor.x || cx >= floor.x + floor.width || cy < floor.y || cy >= floor.y + floor.height) continue;
      }
      out.add(`${c},${r}`);
    }
  }
  return out;
}

function solidWorldRects(registry: EntityGeometryRegistry, mapId: string): Array<{ instanceId: string; minX: number; minY: number; maxX: number; maxY: number }> {
  return registry
    .queryMapColliders(mapId)
    .filter((c) => c.mode === 'solid')
    .map((c) => ({ instanceId: c.instanceId, minX: c.aabb.minX, minY: c.aabb.minY, maxX: c.aabb.maxX, maxY: c.aabb.maxY }));
}

function area(rs: readonly { minX: number; minY: number; maxX: number; maxY: number }[]): number {
  return rs.reduce((s, r) => s + (r.maxX - r.minX) * (r.maxY - r.minY), 0);
}

function overlap(a: { minX: number; minY: number; maxX: number; maxY: number }, b: typeof a): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

function rowsOf(a: EntityAudit, prefix: string): EntityAuditRow[] {
  return a.rows.filter((r) => r.instanceId.startsWith(prefix));
}

function anchors(row: EntityAuditRow, kind: string): EntityAuditRow['anchors'] {
  return row.anchors.filter((x) => x.kind === kind);
}

// ───────────────────── 测试 ─────────────────────

describe('57 T05: scene entity registries live with the scene definition', () => {
  for (const m of MAPS) {
    it(`57 T05: ${m.mapId} audit is clean and every solid footprint lines up with the navigation grid`, () => {
      const a = auditMap(m);
      const c = a.counters;
      expect(c.enumeration).toBe('manifest');
      expect(c.missingColliderDeclarations).toBe(0);
      expect(c.duplicateInstanceIds).toBe(0);
      expect(c.invalidAnchors).toBe(0);
      expect(c.unknownOrigin).toBe(0);
      expect(c.unknownDefinitions).toBe(0);
      expect(c.unregisteredInstances).toBe(0);
      // 每个非 solid 实体都有 nonSolidReason
      expect(c.nonSolidWithoutReason).toBe(0);
      for (const row of a.rows) if (row.mode === 'none') expect(row.nonSolidReason, row.instanceId).toBeTruthy();
      // 每个 solid 实例占地至少压到一个导航阻挡格
      const nav = a.nav!;
      expect(nav.solidInstancesOnBlockedCell).toBe(nav.solidInstances);
      // 导航挡的格子都能解释；实体压到可走格的只有声明过的已知实例
      expect(nav.unexplainedBlockedCells).toBe(0);
      expect(Object.keys(nav.cellsBeyondNavByInstance).sort()).toEqual([...m.beyondNavAllowed].sort());
      expect(nav.anchorsOffNav).toEqual([]);
      if (m.mapId === 'supermarket') {
        const rack = MARKET_STATIONS.find(s => s.id === 'stand_produce')!;
        const grid = buildMarketEntityNav(m.builder()).inflated;
        const stand = { x: rack.standX, y: rack.standY };
        expect(isPixelWalkable(grid, stand.x, stand.y)).toBe(true);
        expect(planApproachPath(grid, MARKET_ANCHORS.entranceSpawn, [stand]).status).toBe('path_found');
      }
      expect(isCleanAudit(a)).toBe(true);
      expect(c.byStatus.invalid).toBe(0);
      // 注册表里没有清单之外的实例，也没有清单里没注册的
      const registry = m.builder();
      const registryIds = new Set(registry.queryMapColliders(m.mapId).map((c) => c.instanceId));
      for (const id of registryIds) expect(m.manifest().instances.some((i) => i.instanceId === id), id).toBe(true);
    });

    it(`57 T05: ${m.mapId} builder is idempotent (two builds give the same registry and the same audit)`, () => {
      const a1 = auditMap(m);
      const a2 = auditMap(m);
      expect(JSON.stringify(a1)).toBe(JSON.stringify(a2));
      const r1 = m.builder().queryMapColliders(m.mapId) as ResolvedCollider[];
      const r2 = m.builder().queryMapColliders(m.mapId) as ResolvedCollider[];
      expect(r1.length).toBeGreaterThan(0);
      expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    });
  }

  it('57 T05: world entity defs (home dining table / chairs) stay valid', () => {
    const w = auditWorldEntityDefs();
    expect(w.errors).toEqual([]);
    expect(w.duplicateDefIds).toEqual([]);
    expect(w.totalDefs).toBeGreaterThan(0);
  });

  it('57 T05: bank has three separate waiting benches with two seats each; the split keeps the old footprint and the navigation raster', () => {
    const registry = buildBankEntityRegistry();
    const rects = solidWorldRects(registry, 'bank');
    const benches = rects.filter((r) => r.instanceId.startsWith('bank:bench_'));
    expect(benches.map((b) => b.instanceId).sort()).toEqual(['bank:bench_1', 'bank:bench_2', 'bank:bench_3']);
    const old = BANK_SOLID_RECTS[1];
    // 三条互不重叠、并集面积 = 旧矩形面积、外接框 = 旧矩形
    for (let i = 0; i < benches.length; i++) for (let j = i + 1; j < benches.length; j++) expect(overlap(benches[i], benches[j])).toBe(false);
    expect(area(benches)).toBe(old.width * old.height);
    expect(Math.min(...benches.map((b) => b.minX))).toBe(old.x);
    expect(Math.max(...benches.map((b) => b.maxX))).toBe(old.x + old.width);
    expect(Math.min(...benches.map((b) => b.minY))).toBe(old.y);
    expect(Math.max(...benches.map((b) => b.maxY))).toBe(old.y + old.height);
    // 两个柜台同理
    const counters = rects.filter((r) => r.instanceId.startsWith('bank:counter_'));
    const oldCounters = BANK_SOLID_RECTS[2];
    expect(counters).toHaveLength(2);
    expect(overlap(counters[0], counters[1])).toBe(false);
    expect(area(counters)).toBe(oldCounters.width * oldCounters.height);
    expect(Math.min(...counters.map((b) => b.minX))).toBe(oldCounters.x);
    expect(Math.max(...counters.map((b) => b.maxX))).toBe(oldCounters.x + oldCounters.width);
    // 全部 solid 的并集面积 = 旧三块矩形面积之和（没有多出来也没有少）
    expect(area(rects)).toBe(BANK_SOLID_RECTS.reduce((s, r) => s + r.width * r.height, 0));

    // 导航栅格不变：用旧的一条矩形和用拆开的三条 / 两条分别建网格，被挡的格子完全一样
    const gridOf = (blockedRects: readonly NavRect2D[]) =>
      build2DNavGrid({ originX: 64, originY: 196, cols: Math.ceil((1556 - 64) / 18), rows: Math.ceil((342 - 196) / 18), cellSize: 18, defaultWalkable: true, blockedRects });
    expect(blockedCells(gridOf([old]), null)).toEqual(blockedCells(gridOf(bankBenchSolidRects()), null));
    expect(blockedCells(gridOf([oldCounters]), null)).toEqual(blockedCells(gridOf(bankCounterSolidRects()), null));
    // buildBankNavGrid 本身（旧矩形）和注册表精确占地压到的格子一致（审计已核：unexplained = 0）
    const a = auditMap(MAPS[0]);
    const benchRows = rowsOf(a, 'bank:bench_');
    expect(benchRows).toHaveLength(3);
    for (const row of benchRows) {
      const seats = anchors(row, 'seat');
      expect(seats.map((s) => s.id).sort()).toEqual(['seat_1', 'seat_2']);
      expect(anchors(row, 'approach')).toHaveLength(1);
      expect(seats.every((s) => s.facing === 'down')).toBe(true);
    }
    // 取号机与柜台各有接近点，柜台另有柜员工位
    expect(anchors(rowsOf(a, 'bank:ticket_kiosk')[0], 'approach')).toHaveLength(1);
    for (const row of rowsOf(a, 'bank:counter_')) {
      expect(anchors(row, 'approach').map((x) => x.id).sort()).toEqual(['approach', 'staff']);
    }
  });

  it('57 T05: town keeps tree trunks as circles and water as exact ellipses whose nav raster (0.86 bounding rect) is a subset', () => {
    const a = auditMap(MAPS[2]);
    const trees = a.rows.filter((r) => r.defId === TOWN_TREE_TRUNK_DEF_ID);
    expect(trees.length).toBeGreaterThan(100);
    for (const t of trees) {
      expect(t.colliders).toHaveLength(1);
      expect(t.colliders[0].shape?.kind).toBe('circle');
      expect(t.colliders[0].mode).toBe('solid');
      // 树干圆在 43 号导航的 14×10 盒子（外扩 5）里面
      const w = t.colliders[0].world!;
      expect(w.maxX - w.minX).toBe(14);
    }
    const water = a.rows.filter((r) => r.colliders.some((c) => c.shape?.kind === 'ellipse'));
    expect(water.map((w) => w.instanceId).sort()).toEqual(['town:prop_fountain', 'town:prop_pond']);
    for (const w of water) {
      expect(w.colliders[0].mode).toBe('solid');
      expect(w.colliders[0].active).toBe(true);
      expect(w.verification.notes.some((n) => n.startsWith('nav-raster-subset'))).toBe(true);
    }
    // 导航：0.86 外接矩形的格子都在椭圆占地里（unexplained = 0 已证），椭圆多压到的格子在 beyond-nav 里逐实例记着
    const nav = a.nav!;
    expect(nav.cellsBeyondNavByInstance['town:prop_pond']).toBeGreaterThan(0);
    expect(nav.blockedExplainedByTerrain).toBeGreaterThan(0); // border_top
    expect(nav.blockedExplainedByNavPad).toBeGreaterThan(0); // townPropNavRect 的 5
    // 小镇格尺寸 20，一张网格；建筑每栋都有门口门槛
    const buildings = a.rows.filter((r) => r.instanceId.startsWith('town:bld_'));
    expect(buildings).toHaveLength(26);
    for (const b of buildings) expect(anchors(b, 'portal').length, b.instanceId).toBeGreaterThan(0);
    expect(buildNavGridCellSize()).toBe(TOWN_NAV_CELL);
    // 长椅保留 2 座与公共接近点。居民活动和玩家观察有自己在实体上的站位。
    const byId = (id: string) => a.rows.find((r) => r.instanceId === id)!;
    expect(anchors(byId('town:prop_res_bench_n'), 'seat').map((x) => x.id)).toEqual(['seat_1', 'seat_2']);
    expect(anchors(byId('town:prop_res_bench_n'), 'approach').map((x) => x.id)).toEqual(['approach']);
    const activityAt = (owner: string, ids: readonly string[]) => {
      const spots = TOWN_ACTIVITY_ANCHORS.filter(a => a.owner === owner);
      expect(spots.map(a => a.id)).toEqual(ids);
      return spots.map(({ x, y }) => ({ x, y }));
    };
    const standsAt = (id: string) => anchors(byId('town:prop_' + id), 'approach')
      .map(a => ({ id: a.id, world: a.world }));
    const publicBench = benchSeatAnchors().find(a => a.id === 'park_bench_approach')!;
    expect(standsAt('park_bench')).toEqual([
      { x: publicBench.x, y: publicBench.y },
      ...activityAt('park_bench', ['t_park_bench', 't_picnic', 't_patchwork']),
    ].map((world, i) => ({ id: i ? 'approach_' + (i + 1) : 'approach', world })));
    expect(standsAt('fountain')).toEqual([
      ...activityAt('fountain', ['t_mayor', 't_fountain_view', 't_sketch_view', 't_clock_view', 't_plaza_guide', 't_plaza_kite'])
        .map((world, i) => ({ id: i ? 'approach_' + (i + 1) : 'approach', world })),
      { id: 'inspect', world: { x: 1900, y: 1502 } },
    ]);
    const busStop = a.rows.find((r) => r.instanceId.startsWith('town:prop_bus_stop_') && !r.instanceId.includes('_bench') && !r.instanceId.includes('_shelter') && !r.instanceId.includes('_board'))!;
    expect(anchors(busStop, 'approach').map((x) => x.id).sort()).toEqual(['approach', 'queue_1', 'queue_2', 'queue_3']);
    // 座位是真实坐标：benchSeatAnchors 的世界点就是解析出来的世界点
    const expectedSeat = benchSeatAnchors().find((x) => x.id === 'res_bench_n_seat_1')!;
    expect(byId('town:prop_res_bench_n').anchors.find((x) => x.id === 'seat_1')!.world).toEqual({ x: expectedSeat.x, y: expectedSeat.y });
  });

  it('57 T05: supermarket registers the 29 on-shelf SKUs as surface items and names assets the way the renderer does', () => {
    const a = auditMap(MAPS[1]);
    const skus = a.rows.filter((r) => r.defId === 'supermarket_sku');
    expect(skus).toHaveLength(MARKET_SKU_SLOTS.length);
    expect(skus).toHaveLength(29);
    for (const s of skus) {
      expect(s.location).toBe('surface');
      expect(s.mode).toBe('none');
      expect(s.colliders.every((c) => !c.active)).toBe(true);
    }
    // 隔间侧墙由相邻厕位共用，收银台的多段碰撞仍属于同一设施。
    expect(MARKET_WALL_RECTS).toHaveLength(43);
    expect(MARKET_STATIONS.filter(s => s.solid?.length)).toHaveLength(30);
    expect(a.counters.byMode.solid).toBe(73);
    expect(a.rows.find((r) => r.instanceId === 'supermarket:wall_top')?.colliders[0].group).toBe('wall');
    // 每个站台都在注册表里：站台的 standX / standY 就是某个实例的 approach 站位；assetId 和渲染器画出来的 data-asset-id 同名
    const rowByStand = new Map<string, EntityAuditRow>();
    for (const row of a.rows) for (const x of anchors(row, 'approach')) if (x.id === 'approach') rowByStand.set(`${x.world.x},${x.world.y}`, row);
    for (const st of MARKET_STATIONS) {
      const row = rowByStand.get(`${st.standX},${st.standY}`);
      expect(row, st.id).toBeDefined();
      const markup = renderMarketStationArtSVG(st.id, {});
      expect(markup, st.id).toContain(`data-asset-id="${row!.assetId}"`);
    }
    // 收银台的三个服务脚点与扫描和交接触点同源。
    const checkout = a.rows.find((r) => r.instanceId === 'supermarket:checkout_body')!;
    const checkoutAnchors = anchors(checkout, 'approach');
    expect(checkoutAnchors.map((x) => x.id).sort()).toEqual(['approach', 'leo', 'queue', 'staff']);
    expect(checkoutAnchors.find((x) => x.id === 'staff')?.world).toEqual(MARKET_ANCHORS.cashierStand);
    expect(checkoutAnchors.find((x) => x.id === 'leo')?.world).toEqual({ x: MARKET_ANCHORS.leoPos.x, y: MARKET_ANCHORS.leoPos.y });
    expect(anchors(checkout, 'surface').find(x => x.id === 'scanner')?.world).toEqual(MARKET_ANCHORS.checkoutScanner);
    expect(anchors(checkout, 'surface').find(x => x.id === 'handoff')?.world).toEqual(MARKET_ANCHORS.checkoutHandoff);
  });

  it('57 T05: hair salon promotes the 5 shared fixtures to their own solid instances and turns the carrier tools non-blocking', () => {
    const a = auditMap(MAPS[3]);
    expect(a.counters.byMode.solid).toBe(20);
    expect(a.counters.byMode.none).toBe(18);
    expect(a.rows).toHaveLength(BEAUTY_PROPS.length + 5);
    const fixtureIds = ['wash_shelf', 'wash_cart', 'style_cart', 'color_cart', 'makeup_bar'].map((id) => `hair_salon:${id}`);
    for (const id of fixtureIds) {
      const row = a.rows.find((r) => r.instanceId === id)!;
      expect(row, id).toBeDefined();
      expect(row.mode).toBe('solid');
    }
    for (const carrier of ['tool_shampoo', 'tool_dryer', 'tool_scissors', 'tool_dye_bowl', 'tool_lipstick']) {
      const row = a.rows.find((r) => r.instanceId === `hair_salon:${carrier}`)!;
      expect(row.mode, carrier).toBe('none');
      expect(row.nonSolidReason, carrier).toMatch(/^counter-top-item/);
    }
    // 四张服务椅各有 seat / approach / staff 三类锚点
    for (const seat of ['seat_wash', 'seat_style', 'seat_color', 'seat_makeup']) {
      const row = a.rows.find((r) => r.instanceId === `hair_salon:${seat}`)!;
      expect(anchors(row, 'seat').map((x) => x.id)).toEqual(['seat']);
      expect(anchors(row, 'approach').map((x) => x.id).sort()).toEqual(['approach', 'staff']);
      expect(row.mode).toBe('solid');
    }
    // 两扇门有门槛（portal）和门内站位
    for (const door of ['entry_door', 'exit_door']) {
      const row = a.rows.find((r) => r.instanceId === `hair_salon:${door}`)!;
      expect(anchors(row, 'portal')).toHaveLength(1);
      expect(row.mode).toBe('none');
    }
  });

  it('57 T05: bus company walls with a door opening are one instance with two local segments and the opening stays walkable', () => {
    const registry = buildBusCompanyEntityRegistry();
    const a = auditMap(MAPS[4]);
    expect(BUS_COMPANY_PROPS.filter((p) => p.solid?.length !== 0)).toHaveLength(10);
    expect(a.counters.byMode.solid).toBe(BUS_COMPANY_WALLS.length + 10); // 9 面墙 + 10 件 solid 设施
    expect(a.counters.byMode.none).toBe(5);
    expect(a.rows.filter((r) => r.instanceId.startsWith('bus_company:wall_'))).toHaveLength(BUS_COMPANY_WALLS.length);
    const staffSouth = a.rows.find((r) => r.instanceId === 'bus_company:wall_staff_south')!;
    expect(staffSouth.colliders.map((c) => c.id).sort()).toEqual(['east_of_opening', 'west_of_opening']);
    expect(staffSouth.colliders.every((c) => c.active && c.mode === 'solid')).toBe(true);
    // 门洞 (550..600 × 260..305) 没有任何碰撞体：玩家脚点能站在门洞正中
    const colliders = registry.queryMapColliders('bus_company') as ResolvedCollider[];
    // 57 号 M1 §3.3：玩家身位是 PLAYER_FOOTPRINT（半径 11），门洞 50 宽两侧各留 25，站得下
    expect(canOccupy({ x: 575, y: 282 }, PLAYER_FOOTPRINT, colliders)).toBe(true);
    expect(canOccupy({ x: 520, y: 282 }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    // 售票柜台：顾客站位 + 售票员站位 + 三个排队位
    const counter = a.rows.find((r) => r.instanceId === 'bus_company:ticket_counter')!;
    expect(anchors(counter, 'approach').map((x) => x.id).sort()).toEqual(['approach', 'queue_1', 'queue_2', 'queue_3', 'staff']);
    // 两张等候长椅各有两个座位
    for (const b of ['waiting_bench_1', 'waiting_bench_2']) {
      const row = a.rows.find((r) => r.instanceId === `bus_company:${b}`)!;
      expect(anchors(row, 'seat').map((x) => x.id).sort()).toEqual(['seat_1', 'seat_2']);
      expect(anchors(row, 'approach').map((x) => x.id).sort()).toEqual(['approach', 'approach_2']);
    }
    expect(BUS_COMPANY_PROPS).toHaveLength(15);
  });

  it('57 T05: home (other work package) — counters clean and every solid footprint overlaps a blocked 40-grid cell', () => {
    // homeEntities 由 57 号 home 工作包维护；它在（静态导入成功）就按同一套审计核对，清单从注册表反推
    const home = getReport().maps[HOME_MAP_ID];
    expect(home).toBeDefined();
    const c = home.counters;
    expect(c.enumeration).toBe('derived');
    expect(c.missingColliderDeclarations).toBe(0);
    expect(c.duplicateInstanceIds).toBe(0);
    expect(c.invalidAnchors).toBe(0);
    expect(c.nonSolidWithoutReason).toBe(0);
    expect(c.byStatus.invalid).toBe(0);
    const nav = home.nav!;
    expect(nav.solidInstancesOnBlockedCell).toBe(nav.solidInstances);
    // 小屋导航与注册表的差异（校准过的餐桌比 40 格障碍块多压的格子）照实报告，不在这里拦
    expect(nav.unexplainedBlockedCells).toBe(0);
    for (const row of home.rows) if (row.mode === 'none') expect(row.nonSolidReason, row.instanceId).toBeTruthy();
    // 新增的院门后墙（门洞上沿 y 120..140，中心 x=1232，厚 10）：是注册表里的合法 solid，审计 verified、不报 no-blocked-nav-cell
    const backWall = home.rows.find((r) => r.instanceId === HOME_DOOR_BACK_WALL_ID);
    expect(backWall, HOME_DOOR_BACK_WALL_ID).toBeDefined();
    expect(backWall!.defId).toBe(HOME_DOOR_BACK_WALL_DEF_ID);
    expect(backWall!.mode).toBe('solid');
    expect(backWall!.colliders).toHaveLength(1);
    expect(backWall!.colliders[0]).toMatchObject({ id: 'body', mode: 'solid', active: true });
    expect(backWall!.colliders[0].world).toEqual({ minX: 1227, minY: 120, maxX: 1237, maxY: 140 });
    expect(backWall!.verification.status).toBe('verified');
    expect(backWall!.verification.notes.some((n) => n.startsWith('no-blocked-nav-cell'))).toBe(false);
    // 生产导航格（buildHomeNavGrid，从注册表派生）第 30 列第 0 行由这道后墙挡住，occupant 记的也是它
    const grid = buildHomeNavGrid(
      buildHomeEntityRegistry({ defs: loadContent().furniture, placed: [], extendedHome: true }),
      { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS },
    );
    expect(grid.walkable[0][30 - HOME_MIN_COL]).toBe(false);
    expect(grid.occupant[0][30 - HOME_MIN_COL]).toBe(HOME_DOOR_BACK_WALL_ID);
  });

  it('57 T05: the committed plan57-entity-audit.json matches what the builders produce now (five maps; home may drift with its own work package)', () => {
    if (UPDATE) return;
    expect(existsSync(JSON_PATH), JSON_PATH).toBe(true);
    const committed = JSON.parse(readFileSync(JSON_PATH, 'utf8')) as Plan57AuditReport;
    expect(committed.kind).toBe('plan57-entity-audit');
    const report = getReport();
    for (const m of MAPS) {
      expect(committed.maps[m.mapId], m.mapId).toBeDefined();
      // 文件里 rows 写在最后（每行一个实例），所以按结构比较而不是比字符串
      expect(committed.maps[m.mapId]).toEqual(report.maps[m.mapId]);
    }
    expect(committed.summary.filter((s) => s.mapId !== HOME_MAP_ID)).toEqual(report.summary.filter((s) => s.mapId !== HOME_MAP_ID));
    expect(existsSync(MD_PATH), MD_PATH).toBe(true);
  });

  it.skipIf(!UPDATE)('57 T05: UPDATE_PLAN57_AUDIT=1 — gates pass, then write plan57-entity-audit.json and PLAN-57-ENTITY-AUDIT.md @opt-in', () => {
    const report = getReport();
    for (const m of MAPS) expect(isCleanAudit(report.maps[m.mapId]!), m.mapId).toBe(true);
    const home = report.maps[HOME_MAP_ID];
    if (home) expect(home.counters.byStatus.invalid, 'home').toBe(0);
    mkdirSync(REPORTS_DIR, { recursive: true });
    writeFileSync(JSON_PATH, json(), 'utf8');
    writeFileSync(MD_PATH, markdown(), 'utf8');
    // eslint-disable-next-line no-console
    console.log(`[57 T05] wrote ${JSON_PATH} (${json().length} bytes) and ${MD_PATH} (${markdown().length} bytes)`);
  });
});

// ───────────────────── 57 号 Lane D：五张公共地图在实体上（R1 生命周期 / M2-1 导航 / R6 门户 / T06 可达性） ─────────────────────

/** 四张室内地图：入口点、布局粗格、装配清单（小镇是室外大地图，道路网格另测） */
const INDOOR_MAPS: readonly {
  readonly mapId: string;
  readonly build: () => EntityBuildManifest;
  readonly nav: () => NavGrid;
  readonly entityNav: (registry: EntityGeometryRegistry) => EntityNavGrid;
  readonly accessSegments?: typeof marketAccessSegments;
  readonly entry: { readonly x: number; readonly y: number };
}[] = [
  { mapId: 'bank', build: bankEntityBuild, nav: buildBankNavGrid, entityNav: buildBankEntityNav, entry: { x: BANK_ENTRY_ARRIVAL.point.x, y: BANK_ENTRY_ARRIVAL.point.y } },
  { mapId: 'supermarket', accessSegments: marketAccessSegments, build: marketEntityBuild, nav: buildMarketNavGrid, entityNav: buildMarketEntityNav, entry: { x: MARKET_ANCHORS.entranceSpawn.x, y: MARKET_ANCHORS.entranceSpawn.y } },
  { mapId: 'hair_salon', build: beautyEntityBuild, nav: buildBeautySalonNavGrid, entityNav: buildBeautyEntityNav, entry: { x: BEAUTY_ARRIVALS.entry.point.x, y: BEAUTY_ARRIVALS.entry.point.y } },
  { mapId: 'bus_company', build: busCompanyEntityBuild, nav: buildBusCompanyNavGrid, entityNav: buildBusCompanyEntityNav, entry: { x: BUS_COMPANY_ARRIVALS.entry.point.x, y: BUS_COMPANY_ARRIVALS.entry.point.y } },
];

/** 注册表里 kind 类型的全部锚点世界点 */
function anchorsOf(registry: EntityGeometryRegistry, mapId: string, kind: 'approach' | 'portal'): Array<{ instanceId: string; id: string; x: number; y: number }> {
  return registry.queryMapAnchors(mapId, kind).map((r) => ({ instanceId: r.instanceId, id: r.anchor.id, x: r.anchor.point.x, y: r.anchor.point.y }));
}

describe('57 号 Lane D：五张公共地图在实体上（R1 / M2-1 / R6 / T06）', () => {
  it('注册表对重复实例 id 报错；审计按清单把重复数出来记成 invalid，不崩', () => {
    const manifest = bankEntityBuild();
    const dup = manifest.instances.filter((i) => i.instanceId === 'bank:ticket_kiosk');
    expect(dup).toHaveLength(1);
    const duplicated: EntityBuildManifest = { defs: manifest.defs, instances: [...manifest.instances, { ...dup[0]! }] };
    expect(() => registryFromManifest(duplicated)).not.toThrow();
    const a = auditEntityRegistry(registryFromManifest(duplicated), 'bank', { instances: duplicated.instances });
    expect(a.counters.duplicateInstanceIds).toBe(2);
    expect(a.counters.instances).toBe(manifest.instances.length + 1);
    const rows = a.rows.filter((r) => r.instanceId === 'bank:ticket_kiosk');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.verification.status).toBe('invalid');
      expect(row.verification.notes).toContain('duplicate-instance-id');
    }
    expect(isCleanAudit(a)).toBe(false);
  });

  it('装配清单是静态数据的派生，进程内只算一次；经 SceneRuntime.geometry 登记的注册表和独立装配的逐项一致，dispose 后一个不留', () => {
    for (const m of MAPS) expect(m.manifest(), m.mapId).toBe(m.manifest());
    for (const m of INDOOR_MAPS) {
      const scope = new SceneScope();
      const runtime = new SceneRuntime({
        sceneId: m.mapId,
        sessionId: `sess-${m.mapId}`,
        scope,
        cameraBounds: { worldMinX: 0, worldMaxX: 2000, defaultViewW: 600, viewH: 360 },
      });
      const manifest = m.build();
      for (const def of manifest.defs) runtime.geometry.registerDefinition(def);
      expect(runtime.geometry.registerEntities(manifest.instances)).toBe(manifest.instances.length);
      const live = runtime.geometry.registry;
      const reference = registryFromManifest(manifest);
      const key = (c: { id: string; instanceId: string }) => `${c.instanceId}#${c.id}`;
      expect(live.queryMapColliders(m.mapId).map(key).sort()).toEqual(reference.queryMapColliders(m.mapId).map(key).sort());
      expect(anchorsOf(live, m.mapId, 'approach')).toEqual(anchorsOf(reference, m.mapId, 'approach'));
      expect(anchorsOf(live, m.mapId, 'portal')).toEqual(anchorsOf(reference, m.mapId, 'portal'));
      expect(live.geometryRevision(m.mapId)).toBe(reference.geometryRevision(m.mapId));
      // 第二次挂载同一个清单：再登记一份同样的实例（新的运行时），不会因为 id 重复报错
      runtime.geometry.commit();
      scope.dispose();
      expect(runtime.geometry.registry.listInstances(m.mapId)).toHaveLength(0);
      expect(runtime.geometry.registry.queryMapColliders(m.mapId)).toHaveLength(0);
      expect(runtime.geometry.registry.queryMapAnchors(m.mapId)).toHaveLength(0);
      expect(runtime.geometry.registerEntity(manifest.instances[0]!)).toBe(false);
    }
    // 小镇：754 个实例 + 车库门洞，同样经运行时登记、同样清空
    const scope = new SceneScope();
    const runtime = new SceneRuntime({ sceneId: 'town', sessionId: 'sess-town', scope, cameraBounds: { worldMinX: 0, worldMaxX: 6600, defaultViewW: 600, viewH: 360 } });
    const townManifest = townEntityBuild();
    for (const def of townManifest.defs) runtime.geometry.registerDefinition(def);
    expect(runtime.geometry.registerEntities(townManifest.instances)).toBe(townManifest.instances.length);
    expect(townManifest.instances.length).toBeGreaterThan(750);
    scope.dispose();
    expect(runtime.geometry.registry.listInstances('town')).toHaveLength(0);
  });

  it('导航从注册表派生：室内细格按身位膨胀、同一注册表同一版本不重建、版本变了才重建；布局粗格进程内只建一次', () => {
    for (const m of INDOOR_MAPS) {
      expect(m.nav()).toBe(m.nav());
      const registry = registryFromManifest(m.build());
      const before = collisionCounters.rasterRebuilds;
      const nav1 = m.entityNav(registry);
      const builds = collisionCounters.rasterRebuilds - before;
      expect(builds).toBeGreaterThanOrEqual(1);
      expect(m.entityNav(registry)).toBe(nav1);
      expect(collisionCounters.rasterRebuilds - before).toBe(builds);
      // 细格边长按地图域：40 的布局粗格 → 20，10 / 18 的 → 10（resolveNavCellSize('indoor')）
      expect(nav1.cellSize).toBe(resolveNavCellSize('indoor', m.nav().cellSize ?? 40));
      expect(nav1.inflated.walkable.length).toBeGreaterThan(0);
      // 版本变了（登记一件新实体）：重建成另一份
      registry.registerInstance({ instanceId: `${m.mapId}:late`, defId: m.build().defs[0]!.defId, mapId: m.mapId, transform: { x: 1e6, y: 1e6, rotation: 0, scaleX: 1, scaleY: 1 } });
      const nav2 = m.entityNav(registry);
      expect(nav2).not.toBe(nav1);
      expect(nav2.geometryRevision).toBe(registry.geometryRevision(m.mapId));
    }
  });

  it('T06 / M1-3.3.11：四张室内地图的每个 approach 站位都能站下半径 11 的玩家、落在膨胀细格上、从入口走得过去', () => {
    for (const m of INDOOR_MAPS) {
      const registry = registryFromManifest(m.build());
      const colliders = registry.queryMapColliders(m.mapId);
      const nav = m.entityNav(registry);
      const inf = nav.inflated;
      for (const a of anchorsOf(registry, m.mapId, 'approach')) {
        // 这一点本身放得下一个身位（不在任何 solid 的 11 单位以内）
        expect(canOccupy(a, PLAYER_FOOTPRINT, colliders), `${m.mapId} ${a.instanceId}#${a.id} (${a.x},${a.y}) 可站`).toBe(true);
        // 落在膨胀细格的可走格上（整格离实体 ≥ 11），不是只在不膨胀的二级上
        expect(isPixelWalkable(inf, a.x, a.y), `${m.mapId} ${a.instanceId}#${a.id} 在膨胀细格上`).toBe(true);
        // Each side of a paired portal must have its own walkable endpoint.
        const segments = m.accessSegments?.(m.entry, a) ?? [{ from: m.entry, to: a }];
        expect(segments.at(-1)?.to).toEqual(a);
        for (const { from, to } of segments) {
          const trace = `${m.mapId} ${a.instanceId}#${a.id} (${from.x},${from.y}) → (${to.x},${to.y})`;
          for (const point of [from, to]) {
            expect(canOccupy(point, PLAYER_FOOTPRINT, colliders), trace).toBe(true);
            expect(isPixelWalkable(inf, point.x, point.y), trace).toBe(true);
          }
          const plan = planApproachPath(inf, from, [to]);
          expect(['path_found', 'already_in_range'], `${trace}: ${plan.status}`).toContain(plan.status);
        }
      }
    }
  });

  it('R6 门户绑定：五张公共地图每扇成对门户的 approach / threshold 都是注册表里的 approach / portal 锚点（0 个没绑上）', () => {
    const same = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.hypot(a.x - b.x, a.y - b.y) < 0.5;
    const unbound: string[] = [];
    const check = (mapId: string, portalId: string, approach: { x: number; y: number }, threshold: { x: number; y: number }, registry: EntityGeometryRegistry): void => {
      const approaches = anchorsOf(registry, mapId, 'approach');
      const portals = anchorsOf(registry, mapId, 'portal');
      if (!approaches.some((a) => same(a, approach))) unbound.push(`${mapId}:${portalId} approach (${approach.x},${approach.y})`);
      if (!portals.some((p) => same(p, threshold))) unbound.push(`${mapId}:${portalId} threshold (${threshold.x},${threshold.y})`);
    };
    // 超市 / 美容院 / 公交公司：SceneDef 里登记的门户（场景自己声明的 approachAnchor / thresholdAnchor）
    for (const [scene, registry] of [
      [MARKET_SCENE_DEF, registryFromManifest(marketEntityBuild())],
      [BEAUTY_SALON_SCENE_DEF, registryFromManifest(beautyEntityBuild())],
      [BUS_COMPANY_SCENE_DEF, registryFromManifest(busCompanyEntityBuild())],
    ] as const) {
      for (const p of scene.portals) check(scene.id, p.id, p.approachAnchor, p.thresholdAnchor, registry);
    }
    // 银行：BANK_ANCHORS 的 approachX / approachY 和门位（mapRegistry 的 bank_entry_door / bank_exit_door 用的就是它们）
    const bank = registryFromManifest(bankEntityBuild());
    for (const door of [BANK_ANCHORS.entranceDoor, BANK_ANCHORS.exitDoor]) check('bank', door.id, { x: door.approachX, y: door.approachY }, door, bank);
    // 小镇：每栋门店的主门 / 出口门（mapRegistry townPortal：门前站位 = 墙基 + 26，门槛 = 墙基 − 8）+ 车库门
    const town = registryFromManifest(townEntityBuild());
    for (const b of TOWN_BUILDINGS) {
      if (b.homes?.length) continue;
      const base = buildingBaseY(b);
      check('town', `door_${b.id}`, { x: b.door.x, y: base + 26 }, { x: b.door.x, y: base - 8 }, town);
      if (b.exitDoor) check('town', `door_${b.id}_exit`, { x: b.exitDoor.x, y: b.exitDoorY ?? b.doorY }, { x: b.exitDoor.x, y: base - 8 }, town);
    }
    const depot = findPairedPortal('town', 'town_to_bus_depot')!;
    check('town', depot.id, depot.approach, depot.threshold, town);
    expect(unbound).toEqual([]);
    // 超市入口：任务书点名的那个锚点——门户的 approachAnchor 就是注册表里 entrance_door 的 approach（= MARKET_ANCHORS.entranceSpawn）
    const entrance = anchorsOf(registryFromManifest(marketEntityBuild()), 'supermarket', 'approach').find((a) => a.instanceId === 'supermarket:entrance_door')!;
    expect(entrance).toMatchObject({ id: 'approach', x: MARKET_SCENE_DEF.portals[0]!.approachAnchor.x, y: MARKET_SCENE_DEF.portals[0]!.approachAnchor.y });
    expect(entrance).toMatchObject({ x: MARKET_ANCHORS.entranceSpawn.x, y: MARKET_ANCHORS.entranceSpawn.y });
  });

  it('小镇：注册表就是表派生世界的全量登记时沿用表派生的道路网格（不重建）；运行时登记 / 挪了实体才按注册表重建（叠加新占地），掩码一起重算', () => {
    const table = buildTownNavGrid();
    expect(buildTownNavGrid()).toBe(table);
    const registry = registryFromManifest(townEntityBuild());
    expect(buildTownNavGrid(registry)).toBe(table);
    // 挪一张长椅到小镇默认出生点旁（表网格里可走）：版本偏离，重建的那一份把长椅新位置的格子挡住；表网格本身不变（npcRuntime.graphOf 不传注册表，永远拿它）。
    // 已知边界：重建是在表网格上「只挡不放」——运行时挪走的实体，原位置的表格子仍然挡着（表是静态数据，不在运行时改）
    const bench = townEntityBuild().instances.find((i) => i.instanceId === 'town:prop_res_bench_n')!;
    const movedTo = { x: TOWN_DEFAULT_SPAWN.x, y: TOWN_DEFAULT_SPAWN.y + 20 };
    registry.updateInstance({ ...bench, transform: { x: movedTo.x, y: movedTo.y, rotation: 0, scaleX: 1, scaleY: 1 } });
    const rebuilt = buildTownNavGrid(registry);
    expect(rebuilt).not.toBe(table);
    expect(buildTownNavGrid(registry)).toBe(rebuilt);
    expect(rebuilt.masks?.pedestrian).toBeDefined();
    expect(rebuilt.masks!.pedestrian).not.toBe(table.masks!.pedestrian);
    expect(isPixelWalkable(table, movedTo.x, movedTo.y + 10)).toBe(true);
    expect(isPixelWalkable(rebuilt, movedTo.x, movedTo.y)).toBe(false);
    expect(isPixelWalkable(table, movedTo.x, movedTo.y)).toBe(true);
    expect(table.walkable.some((row, r) => row.some((w, c) => w !== rebuilt.walkable[r]![c]))).toBe(true);
  });
});

function buildNavGridCellSize(): number {
  return buildTownNavGrid().cellSize ?? 0;
}
