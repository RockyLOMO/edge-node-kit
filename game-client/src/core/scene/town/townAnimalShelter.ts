/**
 * 50 号 §6.2：小镇公共动物（鸭 / 兔 / 猫）避雨与恢复策略（纯逻辑、零 DOM、零定时器）。
 *
 * - 复用 49 号物种步速（PET_SPECIES_GAIT）与公共占用簿（OccupancyManager）：不建第二套 AI 或世界 RAF；
 * - 小雨：每只动物按稳定随机种子约 70% 选择避雨、30% 继续短时间活动；
 * - 中 / 大雨、雪、雨夹雪、浓雾、极冷（<0℃）：全部寻庇护；鸭先安全游到池岸再走去避雨，不直接消失或瞬移；
 * - 候选评分 = 距离 + 拥挤惩罚 60u / 已占用；优先 4 处动物小屋，大雨 / 大雪排除无顶棚的树下；
 * - 30 秒或目标失效才重规划，不每帧全图搜索；
 * - 雨雪停止且天气连续适宜 5 分钟后，按每只动物稳定 0..60 秒延迟错峰恢复，不全部同帧冲出。
 * - 57 号 §4.3：走路经 actorMovement（stepActorMotion 扫掠推进，不再自己插值直线）：给了 TownAnimalWorld（小镇导航格 +
 *   实体注册表，scenes/town.ts 建好以后传）时树干 / 荷花池 / 小屋都挡得住、路线绕着走；鸭子游泳时荷花池放行（水域策略）。
 *   目标点在实体里（小屋里的落点）时停在屋外 reach 以内就算到了，不往墙里挤。
 */
import type { WeatherCondition } from '../../../../../shared/weather/weather';
import { build2DNavGrid, findPathDetailed, type NavGrid } from '../../home/roomNav';
import { hashSeed, Rng } from '../../rng';
import { OccupancyManager } from '../navigation/spatialAnchors';
import { PET_SPECIES_GAIT } from '../actor/petSpecies';
import { createActorMotion, stepActorMotion, type ActorMotion, type MotionCollisionContext } from '../movement/actorMovement';
import { PET_SPECIES_FOOTPRINTS } from '../movement/actorFootprints';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { TownParkAnimalDef, TownShelterAnchor, TownShelterKind } from './townProps';
import { isWeatherWelcoming } from '../weather/worldEnvironment';

/** 拥挤惩罚：每个已占用名额等效多走这么多世界单位 */
export const ANIMAL_CROWDING_PENALTY = 60;
/** 寻避雨重规划间隔（目标没失效时至少隔这么久才重算，不每帧全图搜） */
export const ANIMAL_SHELTER_REPLAN_MS = 30_000;
/** 天气转好后需连续适宜这么久才开始错峰恢复活动 */
export const ANIMAL_SHELTER_GOOD_WEATHER_MS = 5 * 60_000;
/** 每只动物错峰恢复的最大额外延迟（0..60 秒稳定派生） */
export const ANIMAL_RECOVERY_STAGGER_MS = 60_000;
/** 池塘小鸭离水上岸点（荷花池南岸合法草地） */
export const POND_DUCK_EXIT_BANK = { x: 1320, y: 3036 } as const;

const TIER_BONUS: Readonly<Record<TownShelterKind, number>> = {
  animal_shelter: 0,
  bus_shelter: 90,
  building_eave: 120,
  tree: 240,
};

/** 稳定种子决定小雨时是否避雨（约 70% 避雨，30% 继续活动） */
export function animalLightRainShelters(animalId: string): boolean {
  const h = hashSeed(`light-rain:${animalId}`) % 1000;
  return h < 700;
}

/** 每只动物稳定的错峰恢复延迟（0..60,000ms） */
export function animalRecoveryDelayMs(animalId: string): number {
  return Math.round((hashSeed(`shelter-recover:${animalId}`) % 1000) * (ANIMAL_RECOVERY_STAGGER_MS / 1000));
}

/** 这一刻这只动物要不要避雨 / 避雪 */
export function animalSeeksShelter(animalId: string, condition: WeatherCondition | null | undefined, temperatureC: number | null, coldBelowC = 0): boolean {
  if (!condition || condition.phenomenon === 'unknown') return false;
  if (condition.phenomenon === 'rain') {
    if (condition.intensity <= 0) return false;
    return condition.intensity === 1 ? animalLightRainShelters(animalId) : true;
  }
  if (condition.phenomenon === 'snow' || condition.phenomenon === 'sleet') return condition.intensity >= 1;
  if (condition.phenomenon === 'fog') return condition.intensity >= 2;
  return temperatureC !== null && temperatureC < coldBelowC;
}

/** 大雨 / 大雪：只选有顶棚的避雨处，不把树下当防雷避险 */
export function isHeavyShelterWeather(condition: WeatherCondition | null | undefined): boolean {
  if (!condition) return false;
  return (condition.phenomenon === 'rain' || condition.phenomenon === 'snow' || condition.phenomenon === 'sleet') && condition.intensity >= 3;
}

export const shelterSlotKey = (shelterId: string, slotIndex: number): string => `town_shelter:${shelterId}:${slotIndex}`;

function occupiedCount(shelter: TownShelterAnchor, occupancy: OccupancyManager, ignoreActor?: string): number {
  let used = 0;
  for (let i = 0; i < shelter.capacity; i++) {
    const h = occupancy.holderOf(shelterSlotKey(shelter.id, i));
    if (h && h.actorId !== ignoreActor) used += 1;
  }
  return used;
}

function firstFreeSlot(shelter: TownShelterAnchor, occupancy: OccupancyManager, ignoreActor?: string): number {
  for (let i = 0; i < shelter.capacity; i++) {
    const h = occupancy.holderOf(shelterSlotKey(shelter.id, i));
    if (!h || h.actorId === ignoreActor) return i;
  }
  return -1;
}

/**
 * 为一只动物挑选合法避雨点与空位：
 * 评分 = 直线距离 + 已占用数 × 60 + 类别偏置（动物小屋最优先）；
 * heavy = true（大雨 / 大雪）只看有实体顶棚的候选；全部满员时退回最近有顶棚候选，不让动物凭空消失。
 */
export function pickTownShelter(
  animalId: string,
  pos: { readonly x: number; readonly y: number },
  shelters: readonly TownShelterAnchor[],
  occupancy: OccupancyManager,
  heavy: boolean,
): { readonly shelter: TownShelterAnchor; readonly slot: number; readonly score: number } | null {
  const actor = `animal:${animalId}`;
  const eligible = heavy ? shelters.filter((s) => s.roofed) : shelters;
  let best: { shelter: TownShelterAnchor; slot: number; score: number } | null = null;
  for (const s of eligible) {
    const slot = firstFreeSlot(s, occupancy, actor);
    if (slot < 0) continue;
    const used = occupiedCount(s, occupancy, actor);
    const score = Math.hypot(s.entry.x - pos.x, s.entry.y - pos.y) + used * ANIMAL_CROWDING_PENALTY + TIER_BONUS[s.kind];
    if (!best || score < best.score) best = { shelter: s, slot, score };
  }
  if (best) return best;
  // 极端兜底：有顶棚的全部满员，挑最近的一处门前避一下，绝不消失
  let fallback: { shelter: TownShelterAnchor; slot: number; score: number } | null = null;
  for (const s of eligible) {
    const score = Math.hypot(s.entry.x - pos.x, s.entry.y - pos.y) + TIER_BONUS[s.kind];
    if (!fallback || score < fallback.score) fallback = { shelter: s, slot: 0, score };
  }
  return fallback;
}

export type TownAnimalPhase = 'roam' | 'exit_water' | 'to_shelter' | 'sheltered' | 'returning';

export interface TownAnimalState {
  readonly def: TownParkAnimalDef;
  readonly rng: Rng;
  x: number;
  y: number;
  tx: number;
  ty: number;
  nextAt: number;
  animPhase: number;
  phase: TownAnimalPhase;
  shelterId: string | null;
  shelterSlot: number;
  leaseToken: number;
  replanAtMs: number;
  /** 躲雨后天气转好并达到可恢复时刻（含 5 分钟 + 0..60 秒稳定错峰延迟） */
  recoverAtMs: number | null;
  /** 本帧位移方向 */
  dx: number;
  dy: number;
  moving: boolean;
  /** 57 号：真实走路的状态（ActorMotion，第一次走路时建）；x / y / animPhase 是它的投影 */
  motion?: ActorMotion;
  /** 57 号：这只动物走路用的碰撞上下文（按 world 建一次，world 换了重建） */
  collision?: MotionCollisionContext;
  collisionWorld?: TownAnimalWorld;
}

/**
 * 57 号 §4.3：动物走路的世界——小镇导航格 + 实体注册表（scenes/town.ts 建好以后每帧传）。
 * ignoreInstanceIds：对所有动物放行的实体（鸭子游泳的荷花池：水域是策略不是障碍，别的动物本来也不会走进水里）。
 * 不传 = 一片开阔地（只有单测这么用）：照样经 stepActorMotion 走直线，只是没有东西挡。
 */
export interface TownAnimalWorld {
  readonly grid: NavGrid;
  readonly registry: EntityGeometryRegistry;
  readonly mapId: string;
  readonly ignoreInstanceIds?: ReadonlySet<string>;
}

/** 不传 world 时的开阔地：覆盖整座小镇的范围，格子里全是可走的 */
let openField: NavGrid | null = null;
function openFieldGrid(): NavGrid {
  return (openField ??= build2DNavGrid({ originX: 0, originY: 0, cols: 200, rows: 160, cellSize: 20, defaultWalkable: true }));
}

export function createTownAnimalState(def: TownParkAnimalDef): TownAnimalState {
  return {
    def,
    rng: new Rng(`town-animal-${def.id}`),
    x: def.x,
    y: def.y,
    tx: def.x,
    ty: def.y,
    nextAt: 1200,
    animPhase: 0,
    phase: 'roam',
    shelterId: null,
    shelterSlot: -1,
    leaseToken: 0,
    replanAtMs: 0,
    recoverAtMs: null,
    dx: 0,
    dy: 0,
    moving: false,
  };
}

let animalLeaseSeq = 1;

function releaseAnimalShelter(a: TownAnimalState, occupancy: OccupancyManager): void {
  if (a.shelterId !== null && a.shelterSlot >= 0) {
    occupancy.release(shelterSlotKey(a.shelterId, a.shelterSlot), a.leaseToken);
  }
  a.shelterId = null;
  a.shelterSlot = -1;
}

/** 这只动物的碰撞上下文：按物种的共用身位、自己的动态层 id、world 给的放行名单 */
function collisionFor(a: TownAnimalState, world: TownAnimalWorld | undefined): MotionCollisionContext | undefined {
  if (!world) return undefined;
  if (a.collisionWorld !== world || !a.collision) {
    a.collisionWorld = world;
    a.collision = { registry: world.registry, mapId: world.mapId, footprint: PET_SPECIES_FOOTPRINTS[a.def.species], actorId: `animal:${a.def.id}`, ignoreInstanceIds: world.ignoreInstanceIds };
  }
  return a.collision;
}

/** 去目标点的路线：按物种身位精确寻路；导航格说走不到（鸭子游的水面、草地外）就直线过去——扫掠保证不穿实体 */
function planAnimalPath(grid: NavGrid, from: { x: number; y: number }, target: { x: number; y: number }, radius: number): { x: number; y: number }[] {
  const res = findPathDetailed(grid, from, target, { footprintRadius: radius });
  return res.status === 'reached' || res.status === 'path' ? res.path : [{ x: target.x, y: target.y }];
}

/**
 * 朝 (tx, ty) 走一步（57 号起经 stepActorMotion 扫掠推进）。到了 = 路线走完；或者被实体挡在离目标 reach 以内
 * （小屋里的落点在墙里：停在屋檐下就算进了屋）。速度是不做透视折算的屏幕速度（和 50 号原来的直线一样）。
 */
function moveToward(a: TownAnimalState, tx: number, ty: number, speed: number, dtMs: number, world: TownAnimalWorld | undefined, reach: number): boolean {
  const m = a.motion ?? (a.motion = createActorMotion({ x: a.x, y: a.y }));
  if (Math.abs(m.x - a.x) > 1e-9 || Math.abs(m.y - a.y) > 1e-9) {
    m.x = a.x;
    m.y = a.y;
    m.path = [];
  }
  const collision = collisionFor(a, world);
  const target = { x: tx, y: ty };
  if (m.path.length === 0) {
    const path = planAnimalPath(world?.grid ?? openFieldGrid(), m, target, collision?.footprint.radius ?? 8);
    if (path.length === 0) path.push(target);
    m.path = path;
  }
  const res = stepActorMotion(m, dtMs, { grid: world?.grid ?? openFieldGrid(), speed, collision });
  a.x = m.x;
  a.y = m.y;
  a.dx = tx - m.x;
  a.dy = ty - m.y;
  a.animPhase = m.walkPhase;
  const dist = Math.hypot(a.dx, a.dy);
  const arrived = res.arrived || (res.blocked === true && dist <= reach);
  a.moving = !arrived && res.moved > 0;
  if (arrived) m.path = [];
  return arrived;
}

export interface TownAnimalWeatherInput {
  readonly nowMs: number;
  readonly condition: WeatherCondition | null;
  readonly temperatureC: number | null;
  /** 天气已连续适宜多久（毫秒）：≥ 5 分钟后才触发错峰恢复 */
  readonly goodForMs: number;
  readonly allowMotion: boolean;
}

/**
 * 推进一只小镇公园动物一帧（同时适用于屏幕内与屏外低频推进，无瞬移、不丢状态）。
 */
export function stepTownAnimal(
  a: TownAnimalState,
  dtMs: number,
  shelters: readonly TownShelterAnchor[],
  occupancy: OccupancyManager,
  weather: TownAnimalWeatherInput,
  world?: TownAnimalWorld,
): void {
  const gait = PET_SPECIES_GAIT[a.def.species];
  const wantsShelter = animalSeeksShelter(a.def.id, weather.condition, weather.temperatureC);
  const heavy = isHeavyShelterWeather(weather.condition);
  const welcoming = isWeatherWelcoming(weather.condition, weather.temperatureC);
  const shelterById = (id: string | null): TownShelterAnchor | undefined => (id ? shelters.find((s) => s.id === id) : undefined);

  if (wantsShelter) {
    a.recoverAtMs = null;
    const cur = shelterById(a.shelterId);
    // 重雨 / 大雪下不再继续留在无顶棚树下，立刻换有顶棚的
    const invalid = !cur || (heavy && !cur.roofed);
    if (invalid && (a.phase === 'roam' || a.phase === 'returning' || weather.nowMs >= a.replanAtMs || (heavy && cur && !cur.roofed))) {
      releaseAnimalShelter(a, occupancy);
      const picked = pickTownShelter(a.def.id, a, shelters, occupancy, heavy);
      a.replanAtMs = weather.nowMs + ANIMAL_SHELTER_REPLAN_MS;
      if (picked) {
        const token = ++animalLeaseSeq;
        occupancy.reserve(shelterSlotKey(picked.shelter.id, picked.slot), `animal:${a.def.id}`, token, 1);
        a.shelterId = picked.shelter.id;
        a.shelterSlot = picked.slot;
        a.leaseToken = token;
        // 池塘小鸭还在水里：先安全游到池岸，再去避雨小屋
        if (a.def.species === 'duck' && a.y < POND_DUCK_EXIT_BANK.y - 12 && Math.abs(a.x - a.def.x) < 160) {
          a.phase = 'exit_water';
          a.tx = POND_DUCK_EXIT_BANK.x;
          a.ty = POND_DUCK_EXIT_BANK.y;
        } else {
          const spot = picked.shelter.spots[picked.slot] ?? picked.shelter.entry;
          a.phase = 'to_shelter';
          a.tx = spot.x;
          a.ty = spot.y;
        }
      }
    }
  } else if (a.phase === 'sheltered' || a.phase === 'to_shelter' || a.phase === 'exit_water') {
    // 雨停后连续适宜 5 分钟 + 0..60 秒稳定错峰延迟再恢复活动
    if (welcoming && weather.goodForMs >= ANIMAL_SHELTER_GOOD_WEATHER_MS) {
      if (a.recoverAtMs === null) {
        const elapsedPastFiveMin = weather.goodForMs - ANIMAL_SHELTER_GOOD_WEATHER_MS;
        a.recoverAtMs = weather.nowMs + Math.max(0, animalRecoveryDelayMs(a.def.id) - elapsedPastFiveMin);
      }
      if (weather.nowMs >= a.recoverAtMs) {
        releaseAnimalShelter(a, occupancy);
        a.recoverAtMs = null;
        a.phase = 'returning';
        a.tx = a.def.x;
        a.ty = a.def.y;
      }
    } else if (!welcoming) {
      a.recoverAtMs = null;
    }
  }

  if (!weather.allowMotion) {
    a.moving = false;
    return;
  }

  if (a.phase === 'exit_water') {
    if (moveToward(a, POND_DUCK_EXIT_BANK.x, POND_DUCK_EXIT_BANK.y, gait.walk, dtMs, world, 4)) {
      const target = shelterById(a.shelterId);
      const spot = target ? (target.spots[a.shelterSlot] ?? target.entry) : { x: a.x, y: a.y };
      a.phase = 'to_shelter';
      a.tx = spot.x;
      a.ty = spot.y;
    }
    return;
  }

  if (a.phase === 'to_shelter') {
    const target = shelterById(a.shelterId);
    const spot = target ? (target.spots[a.shelterSlot] ?? target.entry) : null;
    if (!spot) {
      a.phase = 'roam';
      a.moving = false;
      return;
    }
    // 小屋里的落点在墙里：走到屋外一个身位以内（24）就算进了屋，不往墙里挤
    if (moveToward(a, spot.x, spot.y, gait.run, dtMs, world, 24)) {
      a.phase = 'sheltered';
      a.moving = false;
    }
    return;
  }

  if (a.phase === 'sheltered') {
    a.dx = 0;
    a.dy = 0;
    a.moving = false;
    return;
  }

  if (a.phase === 'returning') {
    if (moveToward(a, a.def.x, a.def.y, gait.walk, dtMs, world, 2)) {
      a.phase = 'roam';
      a.nextAt = 1600 + a.rng.next() * 2000;
    }
    return;
  }

  // 正常漫步（保留原 roam 范围，使用 49 号物种步速的一半作悠闲散步）
  a.nextAt -= dtMs;
  if (a.nextAt <= 0) {
    a.nextAt = 2600 + a.rng.next() * 3800;
    a.tx = a.def.roam.x + a.rng.next() * a.def.roam.w;
    a.ty = a.def.roam.y + a.rng.next() * a.def.roam.h;
  }
  moveToward(a, a.tx, a.ty, Math.max(26, gait.walk * 0.45), dtMs, world, 2);
}
