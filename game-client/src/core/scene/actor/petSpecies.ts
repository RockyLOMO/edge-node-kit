/**
 * 49 号 §7：四种小伙伴各自的地面速度和专属行为目录（纯数据）。
 *
 * - 地面速度：猫 74/120、狗 80/132、鸭 62/90、兔 70/115（走 / 跑，世界单位每秒），步距 15 / 18 / 13 / 22；
 * - 平时一次空闲结束后的决策权重：跟随 / 漫步 / 休息 / 普通家具 / 专属行为；
 * - 26 项专属行为（猫 7、狗 7、鸭 5、兔 7）：触发前都要检查目标存在、空闲、合法，缺了就跳过这一项，不凭空造目标。
 *   持续时间都是现实秒，同一个动作默认 30 秒内不再选（长休息 60 秒）。
 * 50 号 §6.1 另有一张院子里的目标表 PET_OUTDOOR_ACTIONS（天气适宜时才选），这张表和权重不动。
 */
import type { PetKind } from '../../types';
import type { SurfaceKind } from './surfaceAttachment';

export interface SpeciesGait {
  readonly walk: number;
  readonly run: number;
  /** 每落脚一步的长度（世界单位）：脚印和局部动画共用 */
  readonly stride: number;
}

export const PET_SPECIES_GAIT: Readonly<Record<PetKind, SpeciesGait>> = {
  cat: { walk: 74, run: 120, stride: 15 },
  dog: { walk: 80, run: 132, stride: 18 },
  duck: { walk: 62, run: 90, stride: 13 },
  rabbit: { walk: 70, run: 115, stride: 22 },
};

/**
 * 宠物画布（100×100）上 1 个世界单位占多少画布单位——与 ui/scene/worldActorNode 的 PET_ACTOR_SCALE 同值。
* 步幅、抬脚按世界单位定义（PET_FAMILIES_V2_PROFILES 的 distance / lift、PET_SPECIES_GAIT），画到腿上是画布单位，两边换算都用这一个数；
 * core 不依赖 ui，所以这里单独写一份，doc54Motion 的测试钉住它与 PET_ACTOR_SCALE 相等。
 */
export const PET_CANVAS_UNITS_PER_WORLD = 0.54;

/** 决策类别 */
export const PET_DECISIONS = ['follow', 'wander', 'rest', 'furniture', 'species'] as const;
export type PetDecision = (typeof PET_DECISIONS)[number];

export const PET_SPECIES_WEIGHTS: Readonly<Record<PetKind, Readonly<Record<PetDecision, number>>>> = {
  cat: { follow: 15, wander: 15, rest: 20, furniture: 10, species: 40 },
  dog: { follow: 35, wander: 15, rest: 20, furniture: 10, species: 20 },
  duck: { follow: 20, wander: 20, rest: 10, furniture: 10, species: 40 },
  rabbit: { follow: 15, wander: 15, rest: 10, furniture: 10, species: 40 },
};

/** 触发条件（除目标表面之外还要满足的） */
export type PetActionWhen =
  | 'always'
  /** 主人在附近（约 150 单位内） */
  | 'player_near'
  /** 主人站着没动 */
  | 'player_still'
  /** 主人睡着了，或者主人在卧室 */
  | 'player_in_bedroom'
  /** 主人在玄关附近，或者门口这块地方没人用 */
  | 'player_near_door'
  /** 场上真的有一颗正在滚的玩具球（追球演出进行中） */
  | 'live_ball';

export interface PetActionDef {
  readonly id: string;
  readonly species: PetKind;
  /** 专属候选内部的权重 */
  readonly weight: number;
  /** 需要的表面种类；不写 = 不占表面 */
  readonly surface?: readonly SurfaceKind[];
  /** 走到这些家具（id）旁边再做：不占家具本体，只借它旁边的合法站位（抓猫爬架、嗅家具、在食盆边轻啃）；'any' = 任意一件落地家具；
   *  'garden' = 50 号：院子里随便找一块空地（巡逻、蹦跳、站望） */
  readonly walkTo?: readonly string[] | 'any' | 'garden';
  /** 只在这些拥有者上（家具 id 或 builtin:id）；不写 = 任意同种表面 */
  readonly owners?: readonly string[];
  readonly when?: PetActionWhen;
  /** 待在面上 / 原地做多久（毫秒） */
  readonly hold: readonly [number, number];
  /** 同一个动作多久内不再选（毫秒） */
  readonly cooldownMs: number;
  /** 画面上的动作名：渲染层按它挑局部动画 */
  readonly anim: string;
}

const SEC = 1000;
const cat: readonly PetActionDef[] = [
  { id: 'cat_jump_up', species: 'cat', weight: 20, surface: ['rest', 'perch'], owners: ['bed', 'builtin:bedroom_bed', 'sofa', 'builtin:dining', 'cloud_chair'], hold: [8 * SEC, 15 * SEC], cooldownMs: 30 * SEC, anim: 'look' },
  { id: 'cat_climb', species: 'cat', weight: 18, surface: ['perch'], owners: ['cat_tree'], hold: [8 * SEC, 15 * SEC], cooldownMs: 30 * SEC, anim: 'perch' },
  { id: 'cat_watch_window', species: 'cat', weight: 12, surface: ['perch'], owners: ['builtin:window'], hold: [8 * SEC, 15 * SEC], cooldownMs: 30 * SEC, anim: 'look' },
  { id: 'cat_curl', species: 'cat', weight: 20, surface: ['rest'], hold: [15 * SEC, 30 * SEC], cooldownMs: 60 * SEC, anim: 'curl' },
  { id: 'cat_stretch', species: 'cat', weight: 10, hold: [2 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'stretch' },
  { id: 'cat_groom', species: 'cat', weight: 12, hold: [3 * SEC, 5 * SEC], cooldownMs: 30 * SEC, anim: 'groom' },
  { id: 'cat_scratch', species: 'cat', weight: 8, walkTo: ['cat_tree'], hold: [3 * SEC, 3 * SEC], cooldownMs: 30 * SEC, anim: 'scratch' },
];
const dog: readonly PetActionDef[] = [
  { id: 'dog_guard', species: 'dog', weight: 25, surface: ['ground'], owners: ['builtin:front-door-threshold'], when: 'player_near_door', hold: [15 * SEC, 30 * SEC], cooldownMs: 30 * SEC, anim: 'lie' },
  { id: 'dog_bedside', species: 'dog', weight: 25, surface: ['ground'], owners: ['builtin:bedroom_bed'], when: 'player_in_bedroom', hold: [20 * SEC, 40 * SEC], cooldownMs: 60 * SEC, anim: 'lie' },
  { id: 'dog_wait', species: 'dog', weight: 15, when: 'player_still', hold: [10 * SEC, 20 * SEC], cooldownMs: 30 * SEC, anim: 'sit' },
  { id: 'dog_wag', species: 'dog', weight: 10, when: 'player_near', hold: [3 * SEC, 3 * SEC], cooldownMs: 30 * SEC, anim: 'wag' },
  { id: 'dog_sniff', species: 'dog', weight: 10, walkTo: 'any', hold: [2 * SEC, 4 * SEC], cooldownMs: 30 * SEC, anim: 'sniff' },
  { id: 'dog_roll', species: 'dog', weight: 5, hold: [2 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'roll' },
  { id: 'dog_fetch', species: 'dog', weight: 10, when: 'live_ball', hold: [0, 0], cooldownMs: 30 * SEC, anim: 'run' },
];
const duck: readonly PetActionDef[] = [
  { id: 'duck_enter_swim', species: 'duck', weight: 40, surface: ['water'], hold: [10 * SEC, 25 * SEC], cooldownMs: 30 * SEC, anim: 'swim' },
  { id: 'duck_splash', species: 'duck', weight: 20, surface: ['water'], hold: [3 * SEC, 5 * SEC], cooldownMs: 30 * SEC, anim: 'splash' },
  { id: 'duck_shake', species: 'duck', weight: 10, hold: [2 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'shake' },
  { id: 'duck_flap', species: 'duck', weight: 15, hold: [2 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'flap' },
  { id: 'duck_peck', species: 'duck', weight: 15, hold: [2 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'peck' },
];
const rabbit: readonly PetActionDef[] = [
  { id: 'rabbit_watch', species: 'rabbit', weight: 25, hold: [3 * SEC, 6 * SEC], cooldownMs: 30 * SEC, anim: 'stand' },
  { id: 'rabbit_nose', species: 'rabbit', weight: 10, hold: [2 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'nose' },
  { id: 'rabbit_ears', species: 'rabbit', weight: 10, hold: [2 * SEC, 3 * SEC], cooldownMs: 30 * SEC, anim: 'ears' },
  { id: 'rabbit_binky', species: 'rabbit', weight: 15, hold: [1 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'binky' },
  // 食盆本身没有「有没有食物」的存档状态：盆摆在屋里就算有东西可啃；只是表现，不扣任何库存、不发奖励
  { id: 'rabbit_nibble', species: 'rabbit', weight: 15, walkTo: ['paw_bowl'], hold: [3 * SEC, 5 * SEC], cooldownMs: 30 * SEC, anim: 'nibble' },
  { id: 'rabbit_loaf', species: 'rabbit', weight: 15, surface: ['rest'], hold: [10 * SEC, 20 * SEC], cooldownMs: 60 * SEC, anim: 'loaf' },
  { id: 'rabbit_hide', species: 'rabbit', weight: 10, surface: ['shelter'], owners: ['toy_tunnel'], hold: [5 * SEC, 10 * SEC], cooldownMs: 30 * SEC, anim: 'hide' },
];

export const PET_SPECIES_ACTIONS: Readonly<Record<PetKind, readonly PetActionDef[]>> = { cat, dog, duck, rabbit };

/** 五棵树、两块宠物垫、泳池、宠物小屋在表面占用簿里的拥有者（和 surfaceAttachment 的 gardenSurfaces 对上） */
const GARDEN_TREES: readonly string[] = ['builtin:garden_tree_shade_01', 'builtin:garden_tree_blossom_01', 'builtin:garden_tree_shade_02', 'builtin:garden_tree_blossom_02', 'builtin:garden_tree_shade_03'];
const GARDEN_MATS: readonly string[] = ['builtin:garden_mat_1', 'builtin:garden_mat_2'];

/**
 * 50 号 §6.1：天气适宜时在院子里的专属目标（§6.1 的表）——同一份 PetActionDef、同一台状态机，不加第二套 AI。
 * 只有房间仿真给了户外环境、而且适宜（07:00–18:00、不下雨雪、不是浓雾、不太冷、躲过雨的已经等够）时才会被选到；
 * 不并进 PET_SPECIES_ACTIONS：49 号那 26 项目录和各物种合计 100 的权重原样不动。
 */
const outdoorCat: readonly PetActionDef[] = [
  { id: 'cat_garden_perch', species: 'cat', weight: 55, surface: ['perch'], owners: GARDEN_TREES, hold: [10 * SEC, 20 * SEC], cooldownMs: 45 * SEC, anim: 'perch' },
  { id: 'cat_garden_sun', species: 'cat', weight: 45, surface: ['rest'], owners: GARDEN_MATS, hold: [10 * SEC, 20 * SEC], cooldownMs: 45 * SEC, anim: 'curl' },
];
const outdoorDog: readonly PetActionDef[] = [
  { id: 'dog_garden_patrol', species: 'dog', weight: 50, walkTo: 'garden', hold: [3 * SEC, 5 * SEC], cooldownMs: 30 * SEC, anim: 'sniff' },
  { id: 'dog_garden_rest', species: 'dog', weight: 50, surface: ['rest'], owners: GARDEN_MATS, hold: [10 * SEC, 20 * SEC], cooldownMs: 45 * SEC, anim: 'lie' },
];
const outdoorDuck: readonly PetActionDef[] = [
  { id: 'duck_garden_pool', species: 'duck', weight: 70, surface: ['water'], owners: ['builtin:garden_pool'], hold: [10 * SEC, 25 * SEC], cooldownMs: 30 * SEC, anim: 'swim' },
  { id: 'duck_garden_splash', species: 'duck', weight: 30, surface: ['water'], owners: ['builtin:garden_pool'], hold: [3 * SEC, 5 * SEC], cooldownMs: 30 * SEC, anim: 'splash' },
];
const outdoorRabbit: readonly PetActionDef[] = [
  { id: 'rabbit_garden_watch', species: 'rabbit', weight: 40, walkTo: 'garden', hold: [3 * SEC, 6 * SEC], cooldownMs: 30 * SEC, anim: 'stand' },
  { id: 'rabbit_garden_binky', species: 'rabbit', weight: 35, walkTo: 'garden', hold: [1 * SEC, 2 * SEC], cooldownMs: 30 * SEC, anim: 'binky' },
  { id: 'rabbit_garden_loaf', species: 'rabbit', weight: 25, surface: ['rest'], owners: GARDEN_MATS, hold: [10 * SEC, 20 * SEC], cooldownMs: 45 * SEC, anim: 'loaf' },
];

export const PET_OUTDOOR_ACTIONS: Readonly<Record<PetKind, readonly PetActionDef[]>> = { cat: outdoorCat, dog: outdoorDog, duck: outdoorDuck, rabbit: outdoorRabbit };

/** 全部 26 项室内专属（猫 7、狗 7、鸭 5、兔 7），id 唯一；PET_OUTDOOR_ACTIONS 的 9 项保留独立表供院子天气门控 */
export const PET_ACTIONS: readonly PetActionDef[] = [...cat, ...dog, ...duck, ...rabbit];

/** 49+50 号全部 35 项宠物专属行为（26 室内 + 9 户外），用于动作目录核对、Motion Lab 与 54 号 T16 动态门禁 */
export const PET_ALL_ACTIONS: readonly PetActionDef[] = [...PET_ACTIONS, ...outdoorCat, ...outdoorDog, ...outdoorDuck, ...outdoorRabbit];

export function petActionOf(id: string): PetActionDef | undefined {
  return PET_ACTIONS.find((a) => a.id === id);
}

export function petActionOfAll(id: string): PetActionDef | undefined {
  return PET_ALL_ACTIONS.find((a) => a.id === id);
}

/**
 * 在候选里按权重抽一个；candidates 为空返回 null。不修改入参。
 */
export function pickWeighted<T extends { readonly weight: number }>(candidates: readonly T[], rand: () => number): T | null {
  if (!candidates.length) return null;
  const total = candidates.reduce((sum, c) => sum + Math.max(0, c.weight), 0);
  if (total <= 0) return null;
  let roll = Math.min(total - 1e-9, Math.max(0, rand()) * total);
  for (const c of candidates) {
    roll -= Math.max(0, c.weight);
    if (roll < 0) return c;
  }
  return candidates[candidates.length - 1]!;
}

/** 按权重选一次决策类别 */
export function pickDecision(species: PetKind, rand: () => number): PetDecision {
  const weights = PET_SPECIES_WEIGHTS[species];
  return pickWeighted(
    PET_DECISIONS.map((decision) => ({ decision, weight: weights[decision] })),
    rand,
  )!.decision;
}
