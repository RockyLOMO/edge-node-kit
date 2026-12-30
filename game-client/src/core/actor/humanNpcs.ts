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
import { LEGACY_QUEST_NPC_ALIASES } from '../../../../shared/education/questRules';

import { HUMAN_NPC_IDS, NEIGHBOUR_IDS, type HumanNpcId } from '../../../../shared/actor/residents';
export { HUMAN_NPC_IDS, NEIGHBOUR_IDS, type HumanNpcId } from '../../../../shared/actor/residents';

export function isHumanNpcId(id: string | null | undefined): id is HumanNpcId {
  return Boolean(id) && (HUMAN_NPC_IDS as readonly string[]).includes(id as string);
}

// Discovery does not grant a resident a walk-in role. Expansion venues opt in explicitly.
export function canJoinResidentPool(npcId: string, includeNeighbours = false): boolean {
  return includeNeighbours || !NEIGHBOUR_IDS.some((id) => id === npcId);
}

function residentAliases() {
  const direct: Record<string, HumanNpcId> = Object.create(null);
  const inverse: Record<HumanNpcId, string[]> = Object.create(null);
  for (const id of HUMAN_NPC_IDS) inverse[id] = [];
  for (const [alias, id] of Object.entries(LEGACY_QUEST_NPC_ALIASES)) {
    if (!isHumanNpcId(id)) throw new Error(`Unknown resident for ${alias}: ${id}`);
    direct[alias] = id;
    inverse[id].push(alias);
  }
  return { direct: Object.freeze(direct), inverse: Object.freeze(inverse) };
}

const aliases = residentAliases();
export const LEGACY_ANIMAL_TO_HUMAN_NPC: Readonly<Record<string, HumanNpcId>> = aliases.direct;
export const HUMAN_TO_LEGACY_ALIASES: Readonly<Record<HumanNpcId, readonly string[]>> = aliases.inverse;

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
  if (typeof id !== 'string' || !id) return null;
  if (isHumanNpcId(id)) return id;
  return LEGACY_ANIMAL_TO_HUMAN_NPC[id] ?? null;
}

/** 查询某真实人类居民需要同步推进的旧别名列表（未知 ID 返回空） */
export function legacyAliasIdsForHuman(id: string): readonly string[] {
  const human = resolveHumanNpcId(id);
  return human ? HUMAN_TO_LEGACY_ALIASES[human] : [];
}
