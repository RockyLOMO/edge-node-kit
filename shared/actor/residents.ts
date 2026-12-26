/**
 * 74 号 §2A–B / A10–A12：前后端共用的实名人类居民权威名册（纯数据，无 DOM / 存储 / 网络副作用）。
 *
 * - 前 19 位沿用原实名居民固定顺序，后 6 位为新增邻居（june / kai / rue / finn / tess / hugo）；
 * - 客户端 `core/actor/humanNpcs.ts` 与共享厨房用餐联系人（`shared/kitchen/kitchen.ts`）统一消费本元组，
 *   不各自维护第二份名单；普通短信联系人池、打工池与非目标地图来客池不因本表自动扩员；
 * - 旧动物别名（mimi / bear / kitty / fox / sheep 等）与真实动物 ID 不属于本表，也不在共享层做别名映射。
 */
export const NEIGHBOUR_IDS = [
  'june', 'kai', 'rue', 'finn', 'tess', 'hugo',
] as const;

export const HUMAN_NPC_IDS = [
  'claire', 'leo', 'ethan', 'anna', 'lily', 'princess',
  'owen', 'grace', 'david', 'sam', 'mia',
  'brown', 'lin', 'lucas', 'chloe', 'timmy', 'nora', 'iris', 'zoe',
  ...NEIGHBOUR_IDS,
] as const;

export type HumanNpcId = (typeof HUMAN_NPC_IDS)[number];
