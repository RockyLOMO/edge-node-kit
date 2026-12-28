/**
 * 小屋摆放/推荐布局的服务端纯规则：与 game-client/src/core/home/room.ts、
 * homeStarterLayout.ts、homeLayout.ts 的格位边界、内置设施占位、朝向和初始布局种子同源。
 * 只看服务端可信家具目录与角色真实拥有的家具实例，不接收客户端整图布局。
 */
import {
  HOME_MAX_COL,
  HOME_MIN_COL,
} from '../../../../shared/home/home-geometry.ts';
import type { GameContent } from './content.ts';
import { ProgressIntentError } from './errors.ts';
import type { AnyRecord } from './state.ts';

export const CELL = 40;
export const COLS = 10;
export const WALL_ROWS = 3;
export const FLOOR_ROWS = 6;
export const GARDEN_MIN_COL = 31;
const WINDOW_X = 4;
const WINDOW_W = 2;
const WINDOW_Y = -WALL_ROWS + 1;
const WINDOW_H = 2;

export interface ColBounds {
  minCol: number;
  maxCol: number;
}

export function roomKey(characterId: string, room: string): string {
  return `${characterId}:${room}`;
}

export function roomOf(save: AnyRecord, room: 'home' | 'bakery'): AnyRecord {
  const characterId = String(save.profile.characterId);
  const key = roomKey(characterId, room);
  let record = (save.rooms as AnyRecord[]).find((entry) => entry && entry.roomId === key);
  if (!record) {
    record = {
      roomId: key,
      characterId,
      themeId: 'strawberry',
      furniture: [],
      ambience: { time: 'day', weather: 'sunny' },
      petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
      layouts: [],
      ...(room === 'home' ? { curtainsOpen: true } : {}),
    };
    (save.rooms as AnyRecord[]).push(record);
  }
  if (!Array.isArray(record.furniture)) record.furniture = [];
  if (!record.ambience || typeof record.ambience !== 'object') record.ambience = { time: 'day', weather: 'sunny' };
  if (!record.petSpot || typeof record.petSpot !== 'object') record.petSpot = { kind: 'floor', x: 0.5, y: 0.86 };
  if (!Array.isArray(record.layouts)) record.layouts = [];
  return record;
}

export function normalizeRotation(def: AnyRecord, rotation: number): number {
  if (def.id === 'sofa') return rotation === 3 ? 3 : rotation === 2 ? 2 : 0;
  if (def.layer === 'rug') return ((Math.round(rotation) % 4) + 4) % 4;
  const r = Math.abs(Math.round(rotation));
  return r === 2 || r % 2 === 1 ? 2 : 0;
}

export function sizeOf(def: AnyRecord, rotation: number): { w: number; h: number } {
  return def.layer === 'rug' && rotation % 2 === 1 ? { w: def.h, h: def.w } : { w: def.w, h: def.h };
}

export interface BuiltInFootprint {
  id: string;
  wall?: boolean;
  blocksNav: boolean;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 与 game-client/src/core/scene/home/homeLayout.ts 的 BUILT_IN_HOME_FOOTPRINTS / HOME_KEEP_CLEAR 同源。 */
export const BUILT_IN_HOME_FOOTPRINTS: readonly BuiltInFootprint[] = [
  { id: 'bath_sink', blocksNav: true, minX: -13, maxX: -11, minY: 0, maxY: 2 },
  { id: 'bath_toilet', blocksNav: true, minX: -14, maxX: -12, minY: 3, maxY: 4 },
  { id: 'bath_tub', blocksNav: true, minX: -11, maxX: -9, minY: 3, maxY: 4 },
  { id: 'wardrobe', blocksNav: true, minX: -9, maxX: -7, minY: 0, maxY: 2 },
  { id: 'bedroom_nightstand', blocksNav: true, minX: -9, maxX: -8, minY: 3, maxY: 4 },
  { id: 'bedroom_bed', blocksNav: true, minX: -7, maxX: -5, minY: 2, maxY: 4 },
  { id: 'mirror', blocksNav: true, minX: -4, maxX: -3, minY: 0, maxY: 1 },
  { id: 'bedroom_toybox', blocksNav: true, minX: -4, maxX: -3, minY: 4, maxY: 5 },
  { id: 'front-door-wall', wall: true, blocksNav: false, minX: 17, maxX: 19, minY: -3, maxY: 0 },
  { id: 'front-door-threshold', blocksNav: false, minX: 17, maxX: 19, minY: 0, maxY: 2 },
  { id: 'town_guide_book', blocksNav: true, minX: 14, maxX: 16, minY: 3, maxY: 4 },
  { id: 'fridge', blocksNav: true, minX: 22, maxX: 24, minY: 0, maxY: 2 },
  { id: 'stove', blocksNav: true, minX: 26, maxX: 28, minY: 0, maxY: 2 },
  { id: 'kitchen_chair', blocksNav: true, minX: 23, maxX: 24, minY: 3, maxY: 4 },
  { id: 'kitchen_chair_right', blocksNav: true, minX: 27, maxX: 28, minY: 3, maxY: 4 },
  { id: 'dining', blocksNav: true, minX: 25, maxX: 27, minY: 3, maxY: 4 },
  { id: 'garden_door_wall', blocksNav: true, minX: 31, maxX: 32, minY: 3, maxY: 6 },
  { id: 'garden_pool', blocksNav: true, minX: 35, maxX: 41, minY: 1, maxY: 3 },
  { id: 'garden_pet_house', blocksNav: true, minX: 44, maxX: 45, minY: 0, maxY: 2 },
  { id: 'garden_pet_house', blocksNav: true, minX: 46, maxX: 47, minY: 0, maxY: 2 },
  { id: 'garden_bench', blocksNav: true, minX: 37, maxX: 39, minY: 3, maxY: 5 },
  { id: 'garden_swing', blocksNav: true, minX: 45, maxX: 47, minY: 4, maxY: 5 },
  { id: 'garden_tree_shade_01', blocksNav: true, minX: 32, maxX: 33, minY: 0, maxY: 1 },
  { id: 'garden_tree_blossom_01', blocksNav: true, minX: 33, maxX: 34, minY: 0, maxY: 1 },
  { id: 'garden_tree_shade_02', blocksNav: true, minX: 42, maxX: 43, minY: 0, maxY: 1 },
  { id: 'garden_tree_shade_03', blocksNav: true, minX: 48, maxX: 49, minY: 5, maxY: 6 },
  { id: 'garden_tree_blossom_02', blocksNav: true, minX: 48, maxX: 49, minY: 0, maxY: 1 },
  { id: 'garden_flower_01', blocksNav: true, minX: 32, maxX: 33, minY: 5, maxY: 6 },
  { id: 'garden_flower_02', blocksNav: true, minX: 35, maxX: 37, minY: 5, maxY: 6 },
  { id: 'garden_flower_03', blocksNav: true, minX: 40, maxX: 42, minY: 5, maxY: 6 },
  { id: 'garden_flower_04', blocksNav: true, minX: 46, maxX: 47, minY: 5, maxY: 6 },
  { id: 'garden_flower_05', blocksNav: true, minX: 36, maxX: 38, minY: 0, maxY: 1 },
  { id: 'garden_flower_06', blocksNav: true, minX: 38, maxX: 40, minY: 0, maxY: 1 },
  { id: 'garden_flower_07', blocksNav: true, minX: 43, maxX: 44, minY: 0, maxY: 1 },
  { id: 'garden_wish_fountain', blocksNav: true, minX: 41, maxX: 44, minY: 4, maxY: 5 },
];

const HOME_KEEP_CLEAR: readonly BuiltInFootprint[] = [
  { id: 'keep:door-corridor', blocksNav: false, minX: 30, maxX: 33, minY: 0, maxY: 3 },
  { id: 'keep:pool-entry', blocksNav: false, minX: 36, maxX: 39, minY: 3, maxY: 4 },
  { id: 'keep:pool-side-exit', blocksNav: false, minX: 41, maxX: 42, minY: 1, maxY: 4 },
  { id: 'keep:pet-house-door', blocksNav: false, minX: 45, maxX: 46, minY: 0, maxY: 4 },
  { id: 'keep:fountain', blocksNav: false, minX: 41, maxX: 44, minY: 5, maxY: 6 },
  { id: 'keep:bench', blocksNav: false, minX: 37, maxX: 39, minY: 3, maxY: 6 },
  { id: 'keep:swing', blocksNav: false, minX: 45, maxX: 47, minY: 3, maxY: 5 },
];

const OUTDOOR_FURNITURE = new Set([
  'petbed', 'dog_cushion', 'cushion', 'paw_bowl', 'pet_fountain', 'pet_tub', 'plant', 'flower', 'flower_stand',
  'star_tent', 'bunny_slide', 'toy_tunnel', 'balloon_stand', 'bouquet_rack',
]);

function cellsOf(def: AnyRecord, x: number, y: number, rotation: number): string[] {
  const { w, h } = sizeOf(def, rotation);
  const out: string[] = [];
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) out.push(`${x + c},${y + r}`);
  return out;
}

function inBounds(def: AnyRecord, x: number, y: number, rotation: number, bounds?: ColBounds): boolean {
  const { w, h } = sizeOf(def, rotation);
  const minCol = bounds?.minCol ?? 0;
  const maxCol = bounds?.maxCol ?? COLS;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < minCol || x + w > maxCol) return false;
  return def.wall ? y >= -WALL_ROWS && y + h <= 0 : y >= 0 && y + h <= FLOOR_ROWS;
}

function isWindowCell(cell: string): boolean {
  const [cx, cy] = cell.split(',').map(Number);
  if (cy >= 0 || cy < WINDOW_Y || cy >= WINDOW_Y + WINDOW_H) return false;
  const livingWin = cx >= WINDOW_X && cx < WINDOW_X + WINDOW_W;
  const bedroomWin = cx >= -7 && cx < -5;
  return livingWin || bedroomWin;
}

function furnitureAllowedIn(def: AnyRecord, cells: readonly string[]): boolean {
  const garden = cells.some((cell) => Number(cell.split(',')[0]) >= GARDEN_MIN_COL);
  if (def.wall) return !garden;
  return !garden || OUTDOOR_FURNITURE.has(String(def.id));
}

function cellHitsFootprint(cell: string, footprint: BuiltInFootprint): boolean {
  const [cx, cy] = cell.split(',').map(Number);
  return cx >= footprint.minX && cx < footprint.maxX && cy >= footprint.minY && cy < footprint.maxY;
}

function hitsBuiltInPlacement(cell: string, isWall: boolean, isRug: boolean): boolean {
  for (const builtIn of BUILT_IN_HOME_FOOTPRINTS) {
    if (Boolean(builtIn.wall) !== isWall) continue;
    if (isRug && !builtIn.blocksNav) continue;
    if (cellHitsFootprint(cell, builtIn)) return true;
  }
  return false;
}

/** 与游戏 canPlace 的格位/内置设施/墙面重叠规则一致（不含角色脚下动态检查）。 */
export function canPlace(
  defs: ReadonlyMap<string, AnyRecord>,
  placed: readonly AnyRecord[],
  def: AnyRecord,
  x: number,
  y: number,
  rotation: number,
  ignoreId?: string,
  bounds?: ColBounds,
): boolean {
  const rot = normalizeRotation(def, rotation);
  if (!inBounds(def, x, y, rot, bounds)) return false;
  const mine = new Set(cellsOf(def, x, y, rot));
  const checkBuiltIns = Boolean(bounds && (bounds.minCol < 0 || bounds.maxCol > COLS)) || x < 0 || x >= COLS;
  if (checkBuiltIns) {
    if (!furnitureAllowedIn(def, [...mine])) return false;
    if (!def.wall && [...mine].some((cell) => HOME_KEEP_CLEAR.some((keep) => cellHitsFootprint(cell, keep)))) return false;
  }
  if (def.wall) {
    for (const cell of mine) {
      if (isWindowCell(cell)) return false;
      if (checkBuiltIns && hitsBuiltInPlacement(cell, true, false)) return false;
    }
  } else if (checkBuiltIns) {
    for (const cell of mine) {
      if (hitsBuiltInPlacement(cell, false, def.layer === 'rug')) return false;
    }
  }
  for (const other of placed) {
    if (other.instanceId === ignoreId) continue;
    const otherDef = defs.get(String(other.furnitureId));
    if (!otherDef) continue;
    if (!!otherDef.wall !== !!def.wall) continue;
    if ((otherDef.layer === 'rug') !== (def.layer === 'rug')) continue;
    for (const cell of cellsOf(otherDef, Number(other.x), Number(other.y), Number(other.rotation))) {
      if (mine.has(cell)) return false;
    }
  }
  return true;
}

export function relocateItemsOnFurnitureRemoved(items: AnyRecord[] | undefined, furnitureInstanceId: string): AnyRecord[] | undefined {
  if (!Array.isArray(items)) return items;
  let movedIdx = 0;
  return items.map((item) => {
    const location = item?.location;
    const onRemoved = location && (location.kind === 'anchor' || location.kind === 'container') &&
      location.owner?.kind === 'furniture' && location.owner?.id === furnitureInstanceId;
    if (!onRemoved) return item;
    const x = -288 + (movedIdx % 4) * 26;
    const y = 316 - Math.floor(movedIdx / 4) * 14;
    movedIdx += 1;
    return { ...item, location: { kind: 'floor', zoneId: 'bedroom', x, y } };
  });
}

export function resetPetSpotIfOn(home: AnyRecord, furnitureInstanceId: string): void {
  if (home.petSpot?.kind === 'furniture' && home.petSpot.instanceId === furnitureInstanceId) {
    home.petSpot = { kind: 'floor', x: 0.5, y: 0.86 };
  }
}

export function removeFurnitureKeepingItems(home: AnyRecord, removedInstanceIds: readonly string[]): void {
  for (const instanceId of removedInstanceIds) {
    if (Array.isArray(home.sceneItems) && home.sceneItems.length) {
      home.sceneItems = relocateItemsOnFurnitureRemoved(home.sceneItems, instanceId);
    }
    resetPetSpotIfOn(home, instanceId);
  }
}

// ───────────────────── 推荐布局（与 game homeStarterLayout.ts 的种子一致） ─────────────────────

type Seed = [string, string, number, number, (string | undefined)?, (number | undefined)?];

const COMMON_SEEDS: readonly Seed[] = [
  ['welcome_clock', 'clock', 12, -2],
  ['starter_living_art', 'painting', 1, -2],
  ['starter_bedroom_art', 'painting', 28, -2, 'kitchen'],
  ['f_rug', 'rug', 1, 2],
  ['welcome_sofa', 'sofa', 1, 4, 'living', 3],
  ['starter_tv_console', 'tv_console', 1, 0],
  ['f_table', 'table', 1, 2],
  ['starter_floor_lamp', 'floor_lamp', 0, 0],
  ['welcome_bookshelf', 'bookshelf', 6, 0],
  ['welcome_plant', 'plant', 16, 0, 'entryway'],
  ['welcome_teddy', 'teddy', 7, 4],
  ['welcome_cloud_chair', 'cloud_chair', 6, 2],
  ['starter_bedroom_vanity', 'vanity', -2, 0, 'bedroom'],
  ['starter_bedroom_stool', 'vanity_stool', -2, 1, 'bedroom'],
  ['f_lamp', 'lamp', -3, 0, 'bedroom'],
  ['starter_paw_bowl', 'paw_bowl', 12, 0],
  ['starter_pet_fountain', 'pet_fountain', 13, 0],
];
const PET_BED_SEED: Seed = ['welcome_petbed', 'petbed', 9, 3];
const PET_SEEDS: Record<string, readonly Seed[]> = {
  cat: [['starter_cat_tree', 'cat_tree', 9, 0], PET_BED_SEED, ['starter_yarn', 'yarn_basket', 12, 2]],
  dog: [['starter_dog_cushion', 'dog_cushion', 9, 3], ['starter_dog_toys', 'dog_toy_basket', 9, 0]],
  rabbit: [['starter_bunny_slide', 'bunny_slide', 9, 0], ['starter_tunnel', 'toy_tunnel', 9, 3], ['welcome_petbed', 'petbed', 12, 2]],
  duck: [['starter_duck_nest', 'duck_nest', 9, 3], ['starter_duck_tub', 'pet_tub', 9, 0]],
};

export interface StarterSlot {
  instanceId: string;
  furnitureId: string;
  x: number;
  y: number;
  rotation: number;
  z: number;
  state: Record<string, string | boolean>;
  placedAt: number;
}

export function buildStarterSlots(content: GameContent, petKind: string, baseTime: number): StarterSlot[] {
  const kind = content.pets.some((pet) => pet.id === petKind) ? petKind : String(content.pets[0]?.id ?? 'cat');
  const seeds = [...COMMON_SEEDS, ...(PET_SEEDS[kind] ?? [])];
  const out: StarterSlot[] = [];
  for (let i = 0; i < seeds.length; i++) {
    const [instanceId, furnitureId, x, y, , seedRot] = seeds[i];
    if (!content.furniture.has(furnitureId)) continue;
    const rotation = seedRot ?? (furnitureId === 'sofa' ? 3 : 0);
    out.push({
      instanceId,
      furnitureId,
      x,
      y,
      rotation,
      z: 0,
      state: {},
      placedAt: Number.isFinite(baseTime) ? Math.trunc(baseTime) + i : i,
    });
  }
  return out;
}

export function recommendHomeLayout(save: AnyRecord, content: GameContent): { placed: AnyRecord[]; missing: string[]; stored: AnyRecord[] } {
  const home = roomOf(save, 'home');
  const otherRooms = (save.rooms as AnyRecord[]).filter((room) => room !== home);
  const used = new Set<string>(
    otherRooms.flatMap((room) => (Array.isArray(room.furniture) ? room.furniture : []).map((item: AnyRecord) => String(item.instanceId))),
  );
  const inventory = Array.isArray(save.inventory.furniture) ? save.inventory.furniture as AnyRecord[] : [];
  const missing: string[] = [];
  const placed: AnyRecord[] = [];
  const baseTime = Number(save.profile.createdAt) || 0;
  for (const slot of buildStarterSlots(content, String(save.pet?.kind ?? ''), baseTime)) {
    const matches = inventory.filter((item) => !used.has(String(item.instanceId)) && item.furnitureId === slot.furnitureId);
    const owned = matches.find((item) => item.instanceId === slot.instanceId) ?? matches[0];
    if (!owned) {
      missing.push(slot.furnitureId);
      continue;
    }
    used.add(String(owned.instanceId));
    const prev = (home.furniture as AnyRecord[]).find((item) => item.instanceId === owned.instanceId);
    placed.push({
      ...slot,
      instanceId: String(owned.instanceId),
      placedAt: prev?.placedAt ?? slot.placedAt,
      state: prev?.state ?? {},
    });
  }
  if (!placed.length) throw new ProgressIntentError('CANNOT_PLACE', '没有可以摆放的家具');
  const bounds: ColBounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
  const check: AnyRecord[] = [];
  for (const item of placed) {
    const def = content.furniture.get(String(item.furnitureId));
    if (!def || !canPlace(content.furniture, check, def, Number(item.x), Number(item.y), Number(item.rotation), String(item.instanceId), bounds)) {
      throw new ProgressIntentError('CANNOT_PLACE', '推荐布局放不下');
    }
    check.push(item);
  }
  const stored = (home.furniture as AnyRecord[]).filter((item) => !used.has(String(item.instanceId)));
  for (const removed of stored) {
    if (Array.isArray(home.sceneItems) && home.sceneItems.length) {
      home.sceneItems = relocateItemsOnFurnitureRemoved(home.sceneItems, String(removed.instanceId));
    }
    resetPetSpotIfOn(home, String(removed.instanceId));
  }
  home.furniture = placed;
  return { placed, missing, stored };
}

const PLACED_KEYS = new Set(['instanceId', 'furnitureId', 'x', 'y', 'rotation', 'z', 'state', 'placedAt']);
const STATE_KEY_RE = /^[a-z:]{1,24}$/;

function sanitizePlacedState(raw: unknown): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [key, value] of Object.entries(raw as AnyRecord)) {
    if (count >= 20) break;
    if (!STATE_KEY_RE.test(key)) continue;
    if (typeof value === 'boolean') {
      out[key] = value;
      count += 1;
    } else if (typeof value === 'string') {
      out[key] = value.slice(0, 32);
      count += 1;
    }
  }
  return out;
}

export function undoRecommendedHomeLayout(save: AnyRecord, content: GameContent, previous: unknown, now: number): void {
  if (!Array.isArray(previous) || previous.length > 200) {
    throw new ProgressIntentError('CANNOT_PLACE', '还原布局数据不合法');
  }
  const home = roomOf(save, 'home');
  const inventory = Array.isArray(save.inventory.furniture) ? save.inventory.furniture as AnyRecord[] : [];
  const ownedById = new Map(inventory.map((item) => [String(item.instanceId), String(item.furnitureId)]));
  const usedByOtherRooms = new Set<string>(
    (save.rooms as AnyRecord[]).filter((room) => room !== home).flatMap((room) =>
      (Array.isArray(room.furniture) ? room.furniture : []).map((item: AnyRecord) => String(item.instanceId)),
    ),
  );
  const seen = new Set<string>();
  const bounds: ColBounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
  const normalized: AnyRecord[] = [];
  for (const raw of previous) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ProgressIntentError('CANNOT_PLACE', '布局条目必须为对象');
    const entry = raw as AnyRecord;
    for (const key of Object.keys(entry)) if (!PLACED_KEYS.has(key)) throw new ProgressIntentError('CANNOT_PLACE', '布局条目包含未知字段');
    const { instanceId, furnitureId, x, y, rotation, z, state, placedAt } = entry;
    if (typeof instanceId !== 'string' || typeof furnitureId !== 'string') throw new ProgressIntentError('CANNOT_PLACE', '布局家具 id 不合法');
    if (!Number.isInteger(x) || !Number.isInteger(y) || typeof z !== 'number' || !Number.isFinite(z) || !Number.isInteger(rotation)) {
      throw new ProgressIntentError('CANNOT_PLACE', '布局坐标不合法');
    }
    const def = content.furniture.get(furnitureId);
    if (!def) throw new ProgressIntentError('CANNOT_PLACE', '布局包含未知家具');
    if (ownedById.get(instanceId) !== furnitureId) throw new ProgressIntentError('CANNOT_PLACE', '布局包含未拥有的家具实例');
    if (seen.has(instanceId) || usedByOtherRooms.has(instanceId)) throw new ProgressIntentError('CANNOT_PLACE', '家具实例重复或已在另一个房间');
    const rot = normalizeRotation(def, rotation);
    if (!canPlace(content.furniture, normalized, def, x, y, rot, instanceId, bounds)) {
      throw new ProgressIntentError('CANNOT_PLACE', '还原位置放不下');
    }
    const current = (home.furniture as AnyRecord[]).find((item) => item.instanceId === instanceId);
    const normalizedAt = typeof placedAt === 'number' && Number.isFinite(placedAt) && placedAt >= 0 && placedAt <= 4_102_444_800_000
      ? Math.trunc(placedAt)
      : Number(current?.placedAt) || now;
    normalized.push({
      instanceId,
      furnitureId,
      x,
      y,
      rotation: rot,
      z: Math.max(-9, Math.min(9, Math.trunc(z))),
      state: current?.state ?? sanitizePlacedState(state),
      placedAt: normalizedAt,
    });
    seen.add(instanceId);
  }
  for (const item of home.furniture as AnyRecord[]) {
    if (seen.has(String(item.instanceId))) continue;
    if (Array.isArray(home.sceneItems) && home.sceneItems.length) {
      home.sceneItems = relocateItemsOnFurnitureRemoved(home.sceneItems, String(item.instanceId));
    }
    resetPetSpotIfOn(home, String(item.instanceId));
  }
  home.furniture = normalized;
}
