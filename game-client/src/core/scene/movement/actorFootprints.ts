/**
 * 57 号 M1 §3.3 / §3.4：全部角色的地面体型（物理 profile）只有这一份，谁都不在场景里再写身位字面量。
 *
 * - 物理体型是圆（见 collision.ts 的 ActorFootprint）：人形 11、小伙伴 8，都是小屋实测的数（activities/roomSimulation.ts），
 *   五张公共地图上 `createActorFootprint(4, 3, 'player')` 那种 4 的过渡值由地图 lane 换成这里的常量；
 * - 玩家和人形 NPC 是同一套人体（ui/scene/worldActorNode.ts 同一个 WORLD_ACTOR_SCALE），同一身位；换衣服 / 换鞋 / 换发型不改它；
 * - 推车（玩家推购物车 / 补货车、NPC 推购物车 / 补货车）时换成同一份组合身位半径 18，按角色分 player / npc 两层；
 *   身体前后的偏移点（车尾、车头探针）由 pushedBodyPoint 按四向统一换算，不在场景里手写方向分支；
 * - 小伙伴按物种各一条（猫 / 狗 / 鸭 / 兔），目前地面半径都是小屋实测的 8：四种小伙伴的差别在步速和步长
 *   （core/scene/petSpecies.ts 的 PET_SPECIES_GAIT），脚踩地的范围没有按物种单独校准过，校准时只改这张表；
 * - 视觉身高、树冠、衣摆、背包都不是身位（57 号 §3.2）。
 */
import type { Vec2 } from '../../home/roomNav';
import type { FacingDir, PetKind } from '../../types';
import { circleFootprint, type ActorFootprint } from '../navigation/collision';

/** 人形（玩家 / 人形 NPC）的地面半径（世界单位） */
export const HUMANOID_RADIUS = 11;
/** 小伙伴的地面半径（世界单位，四种物种共用） */
export const PET_RADIUS = 8;
/**
 * 推车时的组合身位半径（世界单位）：车推在身前、宽约与人同宽（渲染里车身约 88 个局部单位 ≈ 人的肩宽），
 * 物理体型是圆，组合取半径 18（人形 11 + 车身前伸的 7）；空手恢复人形身位。
 * 玩家推购物车 / 补货车与 NPC 推购物车 / 补货车共用这一个半径，仅角色层不同。
 */
export const PUSHING_RADIUS = 18;

export const PLAYER_FOOTPRINT: ActorFootprint = Object.freeze(circleFootprint(HUMANOID_RADIUS, 'player'));
export const NPC_FOOTPRINT: ActorFootprint = Object.freeze(circleFootprint(HUMANOID_RADIUS, 'npc'));
/** 推车时的组合身位：玩家层 / NPC 层各自沿用原来的碰撞与门禁层规则 */
export const PUSHING_PLAYER_FOOTPRINT: ActorFootprint = Object.freeze(circleFootprint(PUSHING_RADIUS, 'player'));
export const PUSHING_NPC_FOOTPRINT: ActorFootprint = Object.freeze(circleFootprint(PUSHING_RADIUS, 'npc'));

export const PET_SPECIES_FOOTPRINTS: Readonly<Record<PetKind, ActorFootprint>> = Object.freeze({
  cat: Object.freeze(circleFootprint(PET_RADIUS, 'pet')),
  dog: Object.freeze(circleFootprint(PET_RADIUS, 'pet')),
  duck: Object.freeze(circleFootprint(PET_RADIUS, 'pet')),
  rabbit: Object.freeze(circleFootprint(PET_RADIUS, 'pet')),
});

/** 不分物种的小伙伴身位（小屋现用；知道物种时用 PET_SPECIES_FOOTPRINTS 或 actorFootprint('pet', species)） */
export const PET_FOOTPRINT: ActorFootprint = Object.freeze(circleFootprint(PET_RADIUS, 'pet'));

export type ActorFootprintKind = 'player' | 'npc' | 'pet';

function petFootprint(species: PetKind | undefined): ActorFootprint {
  if (species === undefined) return PET_FOOTPRINT;
  const fp = PET_SPECIES_FOOTPRINTS[species];
  if (!fp) throw new Error(`actorFootprint: unknown pet species "${String(species)}"`);
  return fp;
}

/** 按角色种类（小伙伴再按物种）取身位 */
export function actorFootprint(kind: 'player' | 'npc'): ActorFootprint;
export function actorFootprint(kind: 'pet', species?: PetKind): ActorFootprint;
export function actorFootprint(kind: ActorFootprintKind, species?: PetKind): ActorFootprint {
  if (kind === 'player') return PLAYER_FOOTPRINT;
  if (kind === 'npc') return NPC_FOOTPRINT;
  return petFootprint(species);
}

/**
 * 推车时身体上相对脚点的偏移点（世界坐标）：signedDistance 正数朝前、负数朝后；
 * 车尾（负偏移）和车头 / 车身探针（正偏移）共用这一份四向换算。
 */
export function pushedBodyPoint(position: Vec2, facing: FacingDir, signedDistance: number): Vec2 {
  switch (facing) {
    case 'right': return { x: position.x + signedDistance, y: position.y };
    case 'left': return { x: position.x - signedDistance, y: position.y };
    case 'down': return { x: position.x, y: position.y + signedDistance };
    case 'up': return { x: position.x, y: position.y - signedDistance };
  }
}
