/**
 * 真实人类与真实动物严格分离映射与守卫（Doc 37 §12.1，41 号 §5.1 扩展实名居民）。
 *
 * 原则：
 * - 只有真实人类 NPC（human / princess）才说英语、当镇长/店主/柜员、发短信或发心愿任务；
 * - 宠物与小镇公园动物只表现真实物种的外观、动作和自然叫声，绝不拟人说人类英语；
 * - 旧拟人动物 NPC ID（mimi / bear / kitty / fox / sheep）仅保留作为历史存档、贴纸、相册与旧任务步骤的
 *   无损兼容别名，全部运行期对话与出镜角色统一路由至对应真实人类居民；
 * - 未知 ID 不再悄悄映射成镇长：resolveHumanNpcId 返回 null，由调用方显式处理「这位居民不在」。
 */
import type { NpcDef } from '../types';

/** 19 位实名居民（含时尚馆店长与裁缝）；内容文件 npcs.json 里必须都有 */
export const HUMAN_NPC_IDS = [
  'claire', 'leo', 'ethan', 'anna', 'lily', 'princess',
  'owen', 'grace', 'david', 'sam', 'mia',
  'brown', 'lin', 'lucas', 'chloe', 'timmy', 'nora', 'iris', 'zoe',
] as const;
export type HumanNpcId = (typeof HUMAN_NPC_IDS)[number];

export function isHumanNpcId(id: string | null | undefined): id is HumanNpcId {
  return Boolean(id) && (HUMAN_NPC_IDS as readonly string[]).includes(id as string);
}

/** 旧拟人动物 NPC ID → 现行真实人类居民 ID（一对一稳定承接） */
export const LEGACY_ANIMAL_TO_HUMAN_NPC: Readonly<Record<string, HumanNpcId>> = {
  mimi: 'claire',
  bear: 'ethan',
  kitty: 'anna',
  fox: 'lily',
  sheep: 'princess',
};

/** 真实人类居民承接的历史任务别名列表（用于推进旧档仍指向旧 ID 的任务步骤与好感记录） */
export const HUMAN_TO_LEGACY_ALIASES: Readonly<Record<HumanNpcId, readonly string[]>> = {
  claire: ['mimi'],
  leo: [],
  ethan: ['bear'],
  anna: ['kitty'],
  lily: ['fox'],
  princess: ['sheep'],
  owen: [],
  grace: [],
  david: [],
  sam: [],
  mia: [],
  brown: [],
  lin: [],
  lucas: [],
  chloe: [],
  timmy: [],
  nora: [],
  iris: [],
  zoe: [],
};

/** 判断某 NPC 定义是否为允许说话/经营/发任务的真实人类 */
export function isHumanNpc(npc: Pick<NpcDef, 'species'> | null | undefined): boolean {
  if (!npc) return false;
  const sp = String(npc.species);
  return sp === 'human' || sp === 'princess';
}

/**
 * 将 NPC ID 规范化为真实人类居民 ID（用于全部运行期对话、订单、短信、任务展示）。
 * 未知 ID 返回 null —— 调用方必须处理「找不到」，不能再默认镇长。
 */
export function resolveHumanNpcId(id: string | null | undefined): HumanNpcId | null {
  if (!id) return null;
  if (isHumanNpcId(id)) return id;
  return LEGACY_ANIMAL_TO_HUMAN_NPC[id] ?? null;
}

/** 查询某真实人类居民需要同步推进的旧别名列表（未知 ID 返回空） */
export function legacyAliasIdsForHuman(id: string): readonly string[] {
  const human = resolveHumanNpcId(id);
  return human ? HUMAN_TO_LEGACY_ALIASES[human] : [];
}
