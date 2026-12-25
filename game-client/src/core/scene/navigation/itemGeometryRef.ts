/**
 * 57 号 M1-3.1.4 / R5：物品定义 → 实体几何定义 id（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * - `ItemDef.geometryRef` 是 55 号分支加在 core/types.ts 上的字段（本分支还没有），所以这里按结构类型读，不改 types.ts；
 *   小屋小物品定义（SceneItemDef）、家具定义、背包 / 商品定义都满足这个结构，一个函数通吃；
 * - 没写 geometryRef 的物品按 id 推断，推断规则全仓只在这里一份：
 *     1. 「不戴 / 卸掉」的空槽位 id（bag_none、wand_none、petacc_none……）没有世界实体，返回 undefined；
 *     2. 其余一律是 `${ITEM_GEOMETRY_DEF_PREFIX}${id}`（item_ + 物品 id）：同一种物品一个几何定义，和地图无关。
 *        各地图按地图命名的变体（小屋摆放家具是 homeEntities 的 home_furniture_<id>）要指向它时，在定义上显式写 geometryRef；
 * - 返回的只是一个名字：注册表里没有这个定义 = 这件物品没有世界几何（不登记、不阻挡），调用方用
 *   EntityGeometryRegistry.resolveDefinition 判断，不要在这里查注册表（这里不依赖注册表，55 的纯衣柜目录也能调用）。
 */
export const ITEM_GEOMETRY_DEF_PREFIX = 'item_';

/** 能被 itemGeometryRef 读取的最小结构：有 id，可能带 geometryRef */
export interface ItemGeometryRefSource {
  readonly id?: string;
  readonly geometryRef?: string;
}

/** 空槽位 id 的写法（和 shared/save/save-merge.ts 的 isNoneId 同一条规则）：以 _none 结尾 */
const NONE_ID = /(^|_)none$/;

/** 按物品 id 推断几何定义 id（见文件头的两条规则） */
export function inferItemGeometryRef(id: string | undefined): string | undefined {
  if (typeof id !== 'string' || !id) return undefined;
  if (NONE_ID.test(id)) return undefined;
  return `${ITEM_GEOMETRY_DEF_PREFIX}${id}`;
}

/**
 * 物品定义对应的几何定义 id：显式写的 geometryRef 优先（去首尾空白，空串当作没写），没有就按 id 推断；
 * 既没有 geometryRef 也没有 id（或者根本不是定义对象）时返回 undefined = 没有世界几何。
 */
export function itemGeometryRef(def: ItemGeometryRefSource | null | undefined): string | undefined {
  if (!def || typeof def !== 'object') return undefined;
  const explicit = typeof def.geometryRef === 'string' ? def.geometryRef.trim() : '';
  if (explicit) return explicit;
  return inferItemGeometryRef(def.id);
}
