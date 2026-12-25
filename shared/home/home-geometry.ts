/**
 * 小屋几何版本（V1 → V2 → V3）唯一迁移规则与 V3 几何边界（纯函数 / 常量，零依赖）。
 * 供加载期归一化（game/src/core/save/default.ts）、布局（game/src/core/scene/home/homeLayout.ts）、
 * 存档校验（shared/save/save-schema.ts）与跨设备三方合并（shared/save/save-merge.ts）共用，
 * 避免多份偏移表或边界常量各自漂移，并确保三方快照先对齐到同一几何坐标系再合并。
 */

export const HOME_GEOMETRY_V2_FLAG = 'home-geometry-v2';
export const HOME_GEOMETRY_V3_FLAG = 'home-geometry-v3';
export const HOME_GEOMETRY_CELL = 40;

/** 62 号 V3 小屋列范围（左闭右开 [-15, 49)，共 64 列 = 2560u），供前端布局与存档校验共用，防止再次漂移 */
export const HOME_MIN_COL = -15;
export const HOME_MAX_COL = 49;
export const HOME_TOTAL_COLS = HOME_MAX_COL - HOME_MIN_COL; // 64
export const HOME_WORLD_MIN_X = HOME_MIN_COL * HOME_GEOMETRY_CELL; // -600
export const HOME_WORLD_MAX_X = HOME_MAX_COL * HOME_GEOMETRY_CELL; // 1960
export const HOME_WORLD_W = HOME_TOTAL_COLS * HOME_GEOMETRY_CELL; // 2560

/** 存档允许的家具 x 范围：左侧保留 -20 兼容 V1/V2 旧档裕度；右侧为 V3 右开区间最大合法列 HOME_MAX_COL - 1 = 48 */
export const HOME_SAVE_PLACED_MIN_COL = -20;
export const HOME_SAVE_PLACED_MAX_COL = HOME_MAX_COL - 1; // 48

type AnyRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is AnyRecord => typeof v === 'object' && v !== null && !Array.isArray(v);

/** V1 → V2：卧室左扩 3 格，玄关及以右右移 4 格 */
export function homeGeometryV2Offset(col: number): number {
  return col < 0 ? -3 : col >= 10 ? 4 : 0;
}

/** V2 → V3（62 号 §4）：col < 18 不动，18 <= col < 24 加 +4 格，24 <= col < 42 加 +7 格 */
export function homeGeometryV3Offset(col: number): number {
  return col >= 24 && col < 42 ? 7 : col >= 18 && col < 24 ? 4 : 0;
}

export interface HomeGeometryVersionFlags {
  v2: boolean;
  v3: boolean;
}

export function readHomeGeometryFlags(save: AnyRecord | null | undefined): HomeGeometryVersionFlags {
  const progress = isRecord(save?.progress) ? save.progress : undefined;
  const storyFlags = isRecord(progress?.storyFlags) ? progress.storyFlags : undefined;
  return {
    v2: Boolean(storyFlags?.[HOME_GEOMETRY_V2_FLAG]),
    v3: Boolean(storyFlags?.[HOME_GEOMETRY_V3_FLAG]),
  };
}

function shiftRoomGeometry(room: AnyRecord, offset: (col: number) => number): void {
  const layouts: unknown[] = [room, ...(Array.isArray(room.layouts) ? room.layouts : [])];
  for (const layout of layouts) {
    if (!isRecord(layout) || !Array.isArray(layout.furniture)) continue;
    for (const item of layout.furniture) {
      if (isRecord(item) && typeof item.x === 'number' && Number.isFinite(item.x)) {
        item.x += offset(item.x);
      }
    }
  }
  if (Array.isArray(room.sceneItems)) {
    for (const item of room.sceneItems) {
      const loc = isRecord(item) ? item.location : undefined;
      if (isRecord(loc) && loc.kind === 'floor' && typeof loc.x === 'number' && Number.isFinite(loc.x)) {
        loc.x += HOME_GEOMETRY_CELL * offset(loc.x / HOME_GEOMETRY_CELL);
      }
    }
  }
}

/**
 * 原地将存档中的小屋（furniture / layouts / floor sceneItems）按目标几何标记补齐迁移。
 * 只在确实找到对应 `:home` 房间且对应标记尚未置位时执行，不碰非 home 房间、金币或权威资产字段。
 * 返回是否实际执行了迁移。
 */
export function migrateHomeGeometryInPlace(
  save: AnyRecord,
  targets: HomeGeometryVersionFlags = { v2: true, v3: true },
  fallbackCharacterId?: string,
): boolean {
  if (!Array.isArray(save.rooms)) return false;
  const profile = isRecord(save.profile) ? save.profile : undefined;
  const charId = typeof profile?.characterId === 'string' && profile.characterId ? profile.characterId : fallbackCharacterId;
  const home = save.rooms.find(
    (room) => isRecord(room) && typeof room.roomId === 'string' && (charId ? room.roomId === `${charId}:home` : room.roomId.endsWith(':home')),
  );
  if (!isRecord(home)) return false;

  const current = readHomeGeometryFlags(save);
  const runV2 = targets.v2 && !current.v2;
  const runV3 = targets.v3 && !current.v3;
  if (!runV2 && !runV3) return false;

  const progress = isRecord(save.progress) ? save.progress : (save.progress = {});
  const storyFlags = isRecord(progress.storyFlags) ? progress.storyFlags : (progress.storyFlags = {});

  if (runV2) {
    shiftRoomGeometry(home, homeGeometryV2Offset);
    storyFlags[HOME_GEOMETRY_V2_FLAG] = true;
  }
  if (runV3) {
    shiftRoomGeometry(home, homeGeometryV3Offset);
    storyFlags[HOME_GEOMETRY_V3_FLAG] = true;
  }
  return true;
}
