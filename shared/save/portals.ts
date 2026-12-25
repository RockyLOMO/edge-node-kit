/**
 * 69 号 §7 / §9：小镇与现有开放非沉浸式地点（plainMap）之间的成对门户同源声明。
 *
 * 服务端 server/src/save/mapRegistry.ts 用它生成并审计真实门户；前端
 * game/src/core/scene/mapRegistry.ts 的 portalForDeparture 也用它替代
 * `town_to_` / `_exit_door` 的泛化拼接，两端只认这一份白名单与命名规则。
 *
 * 规则（70 号 T1）：
 * - 只允许「小镇 ↔ 4 个现有开放可达 plainMap 地点」直连：bakery / garden / shop / english；
 * - 小镇出发固定叫 `town_to_<scene>`，地点回小镇固定叫 `<scene>_exit_door`；
 * - boutique 已升级为沉浸式地图，走 mapRegistry 显式登记的 `town_to_boutique` ↔ `boutique_exit_door`；
 * - 原 salon 已退役（保留 hair_salon 美容院，它不是 plainMap），不得再生成 salon 门户；
 * - 不产生任意场景互跳、未开放（comingSoon）建筑、手机/相册（album）物理入口；
 * - 有独立 MapSpec 门户契约与营业限制的地点（home / supermarket / bank / bus_company / hair_salon / boutique）
 *   不走这里，继续使用各自登记的成对门户。
 *
 * 纯函数、零依赖：服务端 NodeNext 与游戏打包器共用同一实现。
 */
export const PLAIN_TOWN_MAP_IDS = ['bakery', 'garden', 'shop', 'english'] as const;
export type PlainTownMapId = (typeof PLAIN_TOWN_MAP_IDS)[number];

const PLAIN_TOWN_MAP_ID_SET: ReadonlySet<string> = new Set(PLAIN_TOWN_MAP_IDS);

export function isPlainTownMapId(value: unknown): value is PlainTownMapId {
  return typeof value === 'string' && PLAIN_TOWN_MAP_ID_SET.has(value);
}

/**
 * 小镇与现有开放 plainMap 地点之间的成对门户编号。
 * 只有 from/to 恰好一边是 town、另一边是白名单里的开放地点时返回门户编号，否则返回 undefined。
 */
export function plainMapPortal(from: string, to: string): string | undefined {
  if (typeof from !== 'string' || typeof to !== 'string' || from === to) return undefined;
  if (from === 'town' && isPlainTownMapId(to)) return `town_to_${to}`;
  if (to === 'town' && isPlainTownMapId(from)) return `${from}_exit_door`;
  return undefined;
}
