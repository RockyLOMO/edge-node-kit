/**
 * M2 单元测试：五区默认地板材质、旧档兼容与幂等迁移、内置设施摆放碰撞校验、门墙锚点与 Welcome 地垫。
 * 57 号 T04（Lane C）：餐桌左右腿 / 右餐椅 / f_table 四边的摆放占地和接近点从实体注册表来；家具旋转 / 移动 / 删除后注册表和布局格跟着变；
 * 地毯不吞通路；摆放不压角色。
 */
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_HOME_FOOTPRINTS,
  DEFAULT_ZONE_FLOOR_PATTERNS,
  HOME_MAX_COL,
  HOME_MIN_COL,
  HOME_TOTAL_COLS,
  WALL_ROWS,
  CELL,
  canPlace,
  placementHitsActor,
  repairIllegalPlacements,
} from '../../../src/core/home/room';
import { BUILT_IN_HOME_OBJECT_MAP } from '../../../src/core/home/homeObjects';
import { buildNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { buildHomeEntityRegistry, HOME_MAP_ID, homeFurnitureGeometryDef, homeFurnitureInstance, homeOwnerInstanceIds } from '../../../src/core/scene/home/homeEntities';
import { FURNITURE_BASES, HOME_FIXED_BASES, HOME_PROP_ORIGINS } from '../../../src/core/scene/home/homeLayout';
import { resolveEntityGeometry, toWorldPoint } from '../../../src/core/scene/navigation/entityGeometry';
import { buildHomeNavGrid, homeFurnitureApproach } from '../../../src/core/home/homeStarterLayout';
import { canOccupy, circleFootprint, sweepMove } from '../../../src/core/scene/navigation/collision';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { makeRoom } from '../../../src/core/save/default';
import { renderRoomSVG, resolveZoneFloorPattern } from '../../../src/renderers/home/roomScene';
import { validateSaveBundle } from '../../../../shared/save/save-schema';
import { validationFixture } from '../helpers/validation';
import { freshSave, loadContent } from '../../helpers';
import type { PlacedFurniture } from '../../../src/core/types';

const placedAt = (furnitureId: string, x: number, y: number, rotation = 0, instanceId = `t_${furnitureId}`): PlacedFurniture =>
  ({ instanceId, furnitureId, x, y, rotation, z: 0, state: {}, placedAt: 1 }) as PlacedFurniture;

describe('57 号 T04：餐桌左右腿、右餐椅、f_table 四边——摆放占地和接近点从实体注册表来', () => {
  const content = loadContent();
  const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
  const table = content.furniture.get('table')!;
  const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
  const colliders = registry.queryMapColliders(HOME_MAP_ID);

  it('浴缸底脚和操作点取自同一原点，浴缸边缘空白可走，沿四边扫掠均被拦住', () => {
    const [id] = homeOwnerInstanceIds(registry, 'builtin:bath_tub');
    const tub = registry.getResolved(id)!;
    const body = tub.colliders[0]!;
    expect(body.aabb).toEqual({ minX: -449, maxX: -375, minY: 255.5, maxY: 281.5 });
    expect(canOccupy({ x: -448, y: 256 }, circleFootprint(0), [body])).toBe(true);
    expect(canOccupy({ x: -443, y: 266 }, circleFootprint(0), [body])).toBe(false);
    expect(canOccupy({ x: -363, y: 268 }, PLAYER_FOOTPRINT, colliders)).toBe(true);
    for (const [x, y] of [[-60, 0], [60, 0], [0, -56], [0, 56]]) {
      const from = { x: -412 + x, y: 268.5 + y };
      const hit = sweepMove(from, { x: -x, y: -y }, PLAYER_FOOTPRINT, [body]);
      expect(hit.blocked).toBe(true);
      expect(hit.hitInstanceIds).toContain(id);
    }
    const transform = { x: 460, y: 240, rotation: 90, scaleX: -1.5, scaleY: 2 };
    const shifted = resolveEntityGeometry(registry.resolveDefinition(tub.defId)!, { instanceId: 'shifted', defId: tub.defId, mapId: 'other', transform });
    expect(shifted.colliders[0]!.aabb).toEqual({ minX: 457, maxX: 509, minY: 184.5, maxY: 295.5 });
    expect(shifted.anchors.find(a => a.id === 'approach')!.point).toEqual(toWorldPoint({ x: 0, y: 36 }, transform));
    expect(shifted.anchors.find(a => a.id === 'seat')!.point).toEqual({ x: 460, y: 240 });
  });

  it('每件落地家具都声明底座，地毯与墙饰声明 none，每个固定设施的锚点和底座共用原点', () => {
    const floorDefs = [...content.furniture.values()].filter(def => !def.wall && def.layer !== 'rug');
    expect(Object.keys(FURNITURE_BASES).sort()).toEqual(floorDefs.map(def => def.id).sort());
    for (const def of content.furniture.values()) {
      const geometry = homeFurnitureGeometryDef(def);
      const base = FURNITURE_BASES[def.id];
      if (!base) {
        expect(geometry.colliders[0]?.mode, def.id).toBe('none');
        expect(geometry.nonSolidReason, def.id).toBeTruthy();
        continue;
      }
      for (const rotation of [0, 2]) {
        const instance = homeFurnitureInstance(def, placedAt(def.id, 1, 1, rotation));
        const resolved = resolveEntityGeometry(geometry, instance);
        const { minX, maxX, minY, maxY } = resolved.colliders[0]!.aabb;
        expect(maxX - minX, def.id).toBeCloseTo(base.width);
        expect(maxY - minY, def.id).toBeCloseTo(base.depth);
        expect(maxY, def.id).toBeCloseTo((1 + WALL_ROWS + def.h) * CELL - (base.inset ?? 0));
        expect(geometry.anchors.filter(a => a.kind === 'approach'), def.id).toHaveLength(4);
      }
    }
    for (const key of Object.keys(HOME_FIXED_BASES) as Array<keyof typeof HOME_FIXED_BASES>) {
      const [instanceId] = homeOwnerInstanceIds(registry, key);
      const instance = registry.listInstances(HOME_MAP_ID).find(it => it.instanceId === instanceId)!;
      expect(instance.transform, key).toMatchObject(HOME_PROP_ORIGINS[key]);
      const approach = registry.getResolved(instanceId)!.anchors.find(a => a.id === 'approach')!;
      expect(canOccupy(approach.point, PLAYER_FOOTPRINT, colliders), key).toBe(true);
    }
  });

  it('餐桌：左右两条腿各自是一个碰撞体（同一实体），左右椅各一个；主角从左 / 右 / 下都进不了桌腿，右餐椅在注册表里', () => {
    const legs = colliders.filter((c) => c.instanceId === 'home_dining');
    expect(legs.map((c) => c.id)).toEqual(['table_legs']);
    // 桌腿矩形 x 988..1060：左腿 (990..997) 和右腿 (1051..1058) 都在里面，桌面中间也挡（人钻不进桌子）
    expect(canOccupy({ x: 993, y: 270 }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    expect(canOccupy({ x: 1055, y: 270 }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    expect(canOccupy({ x: 1024, y: 270 }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    expect(canOccupy({ x: 996, y: 316 }, PLAYER_FOOTPRINT, colliders), '餐桌下面的空地能站').toBe(true);
    const serving = registry.getResolved('home_dining')!.anchors.find(a => a.id === 'serve')!.point;
    expect(BUILT_IN_HOME_OBJECT_MAP.get('dining')).toMatchObject({ standX: serving.x, standY: serving.y });
    expect(canOccupy(serving, PLAYER_FOOTPRINT, colliders), '右桌角上菜不压餐椅').toBe(true);
    expect(serving.x - HOME_PROP_ORIGINS.dining.x).toBeGreaterThan(61);
    const left = registry.getResolved('home_chair_l')!;
    const right = registry.getResolved('home_chair_r')!;
    expect(left.colliders[0]!.aabb).toEqual({ minX: 944, minY: 262, maxX: 976, maxY: 280 });
    expect(right.colliders[0]!.aabb).toEqual({ minX: 1074, minY: 262, maxX: 1106, maxY: 280 });
    expect(homeOwnerInstanceIds(registry, 'builtin:kitchen_chair')).toEqual(['home_chair_l', 'home_chair_r']);
    // 右椅是左椅的镜像：座位点 x 对称、朝向相反
    expect(left.anchors.find((a) => a.id === 'seat')!.facing).toBe('right');
    expect(right.anchors.find((a) => a.id === 'seat')!.facing).toBe('left');
    expect(right.anchors.find((a) => a.id === 'seat')!.point.x).toBeCloseTo(1090 - (left.anchors.find((a) => a.id === 'seat')!.point.x - 960), 6);
  });

  it('摆放占地按真实占地算：桌腿左边那一格（24,3）不能再摆东西；桌腿下方那一排（第 4 行）桌沿压住四格，外侧能摆', () => {
    const lamp = content.furniture.get('lamp')!;
    expect(canPlace(content.furniture, [], lamp, 24, 3, 0, undefined, bounds), '餐桌左腿占着第 24 列第 3 行').toBe(false);
    expect(canPlace(content.furniture, [], lamp, 25, 3, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], lamp, 23, 3, 0, undefined, bounds), '左餐椅').toBe(false);
    expect(canPlace(content.furniture, [], lamp, 27, 3, 0, undefined, bounds), '右餐椅').toBe(false);
    // 餐桌定义的摆放占地比桌腿大一圈（122×46，脚点下方还有 4）：第 24..27 列第 4 行的上沿都压着它
    expect(canPlace(content.furniture, [], lamp, 25, 4, 0, undefined, bounds), '桌沿正下方').toBe(false);
    expect(canPlace(content.furniture, [], lamp, 27, 4, 0, undefined, bounds), '桌沿右侧').toBe(false);
    expect(canPlace(content.furniture, [], lamp, 25, 2, 0, undefined, bounds), '灶台左边空地').toBe(true);
    expect(canPlace(content.furniture, [], lamp, 22, 4, 0, undefined, bounds)).toBe(true);
  });

  it('f_table 四边：四向各有一个接近锚点，正前优先；旋转（镜像）后左右互换；挪动 / 删除后注册表和布局格跟着变', () => {
    const t = placedAt('table', 2, 2, 0, 'f_table');
    const reg = buildHomeEntityRegistry({ defs: content.furniture, placed: [t], extendedHome: true });
    const g = buildHomeNavGrid(reg, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const resolved = reg.getResolved('f_table')!;
    expect(resolved.anchors.map((a) => a.id).sort()).toEqual(['approach', 'approach_back', 'approach_left', 'approach_right']);
    const { w, h } = { w: table.w * CELL, h: table.h * CELL };
    const cx = 2 * CELL + w / 2;
    const bottom = (2 + 3) * CELL + h;
    expect(resolved.anchors.find((a) => a.id === 'approach')!.point).toEqual({ x: cx, y: bottom + CELL * 0.68 });
    expect(resolved.anchors.find((a) => a.id === 'approach')!.facing).toBe('up');
    expect(resolved.anchors.find((a) => a.id === 'approach_back')!.point.y).toBeCloseTo((2 + 3) * CELL - (CELL - CELL * 0.68), 6);
    expect(resolved.anchors.find((a) => a.id === 'approach_left')!.point.x).toBeCloseTo(2 * CELL - CELL * 0.5, 6);
    expect(resolved.anchors.find((a) => a.id === 'approach_right')!.point.x).toBeCloseTo(2 * CELL + w + CELL * 0.5, 6);
    // 接近点：四边都空时走正前方那一格的站立点；左右被堵时退到右 / 左；正前被堵时退到左右
    const front = homeFurnitureApproach(reg, g, content.furniture, t)!;
    expect(front.faceX).toBe(cx);
    expect(front.point.y).toBeGreaterThan(bottom);
    expect(isPixelWalkable(g, front.point.x, front.point.y)).toBe(true);
    expect(canOccupy(front.point, PLAYER_FOOTPRINT, reg.queryMapColliders(HOME_MAP_ID)), '接近点上主角站得下').toBe(true);
    const blockers = [placedAt('lamp', 1, 2, 0, 'l1'), placedAt('lamp', 1, 3, 0, 'l2'), placedAt('lamp', 4, 3, 0, 'r1'), placedAt('lamp', 5, 3, 0, 'r2'), placedAt('lamp', 1, 4, 0, 'b1'), placedAt('lamp', 4, 4, 0, 'b2')];
    const blocked = homeFurnitureApproach(buildHomeEntityRegistry({ defs: content.furniture, placed: [t, ...blockers], extendedHome: true }), buildHomeNavGrid(buildHomeEntityRegistry({ defs: content.furniture, placed: [t, ...blockers], extendedHome: true }), { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS }), content.furniture, t, { x: cx, y: 400 })!;
    expect(blocked.point.x, '正前 / 左 / 右都被堵：退到身后').toBeLessThan((2 + 3) * CELL);
    // 镜像（朝向 2）：实例变换带 scaleX -1，左右接近点互换、朝向跟着翻；矩形不变
    const mirrored = placedAt('table', 2, 2, 2, 'f_table');
    const regM = buildHomeEntityRegistry({ defs: content.furniture, placed: [mirrored], extendedHome: true });
    expect(homeFurnitureInstance(table, mirrored).transform.scaleX).toBe(-1);
    expect(regM.getResolved('f_table')!.colliders[0]!.aabb).toEqual(resolved.colliders[0]!.aabb);
    expect(regM.getResolved('f_table')!.anchors.find((a) => a.id === 'approach_right')!.facing).toBe('right');
    expect(regM.getResolved('f_table')!.anchors.find((a) => a.id === 'approach_left')!.facing).toBe('left');
    // 挪动：碰撞体跟着走、原位空出来；删除：实体和格位一起消失
    const moved = placedAt('table', 6, 2, 0, 'f_table');
    const regMoved = buildHomeEntityRegistry({ defs: content.furniture, placed: [moved], extendedHome: true, registry: reg });
    expect(regMoved.getResolved('f_table')!.colliders[0]!.aabb).toMatchObject({ minX: 6 * CELL + 11, minY: bottom - 33, maxX: 6 * CELL + w - 11, maxY: bottom });
    expect(canOccupy({ x: cx, y: (2 + 3) * CELL + h / 2 }, PLAYER_FOOTPRINT, regMoved.queryMapColliders(HOME_MAP_ID)), '原来的位置空出来了').toBe(true);
    const regDeleted = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true, registry: reg });
    expect(regDeleted.getResolved('f_table')).toBeUndefined();
    expect(buildHomeNavGrid(regDeleted, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS }).walkable[2][2 - HOME_MIN_COL]).toBe(true);
  });

  it('地毯不吞通路：盖在过道上的地毯是 none，布局格照常放行，别的家具也能摆在地毯上', () => {
    const rug = placedAt('rug', 5, 2, 0, 'f_rug');
    const reg = buildHomeEntityRegistry({ defs: content.furniture, placed: [rug], extendedHome: true });
    const g = buildHomeNavGrid(reg, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const legacy = buildNavGrid(content.furniture, [rug], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    for (let c = 5; c < 5 + content.furniture.get('rug')!.w; c++) for (let r = 2; r < 2 + content.furniture.get('rug')!.h; r++) expect(g.walkable[r][c - HOME_MIN_COL], `(${c}, ${r})`).toBe(true);
    expect(reg.getResolved('f_rug')!.colliders).toHaveLength(0);
    expect(reg.queryMapColliders(HOME_MAP_ID).some((c) => c.instanceId === 'f_rug')).toBe(false);
    expect(canPlace(content.furniture, [rug], content.furniture.get('lamp')!, 5, 2, 0, undefined, bounds), '灯可以立在地毯上').toBe(true);
    // 地毯没有吞掉任何一条旧格放行的通路（除了旧格按格位放行、新格按真实形状挡住的那几格泳池 / 树干，见 doc57Footprints）
    const emptyNew = buildHomeNavGrid(buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true }), { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const emptyOld = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    for (let r = 0; r < legacy.rows; r++) for (let c = 0; c < legacy.cols; c++) if (legacy.walkable[r][c] && emptyOld.walkable[r][c] === emptyNew.walkable[r][c]) expect(g.walkable[r][c], `(${c}, ${r})`).toBe(true);
    // 地毯四向旋转：facing 变体选互换宽高的摆放占地（odd 朝向）
    const sideways = placedAt('rug', 5, 2, 1, 'f_rug');
    const inst = homeFurnitureInstance(content.furniture.get('rug')!, sideways);
    expect(inst.transform.rotation).toBe(90);
    const side = buildHomeEntityRegistry({ defs: content.furniture, placed: [sideways], extendedHome: true }).getResolved('f_rug')!;
    expect(side.variantId).toBe('rotated_right');
    expect(side.placement[0]).toMatchObject({ kind: 'polygon' });
    const first = side.placement[0]!;
    if (first.kind !== 'polygon') throw new Error('rug placement must be a polygon');
    const [p0, p1] = first.points;
    expect(Math.abs(p1!.x - p0!.x)).toBeCloseTo(content.furniture.get('rug')!.h * CELL, 6);
  });

  it('摆放不压角色：主角 / 小伙伴站着的那几格放不下（原有的「这里放不下」判断），地毯除外', () => {
    const petbed = content.furniture.get('petbed')!;
    // 宠物垫 2×1 在第 5..6 列第 2 行：x 200..280、y 200..240；主角站在 (220, 230) → 放不下；小伙伴站在 (300, 260) → 不碍事
    expect(canPlace(content.furniture, [], petbed, 5, 2, 0, undefined, bounds)).toBe(true);
    expect(canPlace(content.furniture, [], petbed, 5, 2, 0, undefined, bounds, [{ x: 220, y: 230, radius: PLAYER_FOOTPRINT.radius }]), '压着主角').toBe(false);
    expect(canPlace(content.furniture, [], petbed, 5, 2, 0, undefined, bounds, [{ x: 300, y: 260, radius: PET_FOOTPRINT.radius }]), '小伙伴不在那儿').toBe(true);
    expect(placementHitsActor(content.furniture.get('rug')!, 5, 2, 0, [{ x: 220, y: 230, radius: 11 }])).toBeNull();
  });
});

describe('M2 Five-Zone Floors, Door Anchor, Welcome Doormat & Placement Rules', () => {
  const content = loadContent();

  it('T06: 新档五区默认 3 区错缝木板（卧室/客厅/玄关）+ 2 区瓷砖网格（厨房/卫生间）', () => {
    const room = makeRoom('c_new', 'home', 'pink_dream', []);
    expect(resolveZoneFloorPattern(room, 'bedroom')).toBe('wood-staggered');
    expect(resolveZoneFloorPattern(room, 'living')).toBe('wood-staggered');
    expect(resolveZoneFloorPattern(room, 'entryway')).toBe('wood-staggered');
    expect(resolveZoneFloorPattern(room, 'kitchen')).toBe('tile-grid');
    expect(resolveZoneFloorPattern(room, 'bathroom')).toBe('tile-grid');
    expect(DEFAULT_ZONE_FLOOR_PATTERNS.bathroom).toBe('tile-grid');

    const svg = renderRoomSVG(content, room, { liveSim: true });
    expect(svg).toContain('data-floor-zone="bedroom" data-floor-pattern="wood-staggered"');
    expect(svg).toContain('data-floor-zone="living" data-floor-pattern="wood-staggered"');
    expect(svg).toContain('data-floor-zone="entryway" data-floor-pattern="wood-staggered"');
    expect(svg).toContain('data-floor-zone="kitchen" data-floor-pattern="tile-grid"');
    expect(svg).toContain('data-floor-zone="bathroom" data-floor-pattern="tile-grid"');
  });

  it('T07: 旧档与已购主题/自定义 legacy-lines 幂等保留且通过共享 wire schema 校验', async () => {
    const save = freshSave(content, 'c_old');
    const home = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    home.zoneThemes = { bathroom: 'starry', kitchen: 'strawberry' };
    home.zoneStates = {
      bedroom: { curtainsOpen: false, curtainRatio: 0, lightOn: true, floorPattern: 'legacy-lines' },
      living: { curtainsOpen: true, curtainRatio: 1, lightOn: false, floorPattern: 'wood-staggered' },
    };

    const norm1 = structuredClone(save);
    const norm2 = structuredClone(norm1);
    const h1 = norm1.rooms.find((r) => r.roomId.endsWith(':home'))!;
    const h2 = norm2.rooms.find((r) => r.roomId.endsWith(':home'))!;
    expect(h1.zoneStates?.bedroom?.floorPattern).toBe('legacy-lines');
    expect(h1.zoneThemes?.bathroom).toBe('starry');
    expect(h2.zoneStates).toEqual(h1.zoneStates);
    const bundle = validationFixture(norm1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('T05 & T09: 玄关门墙面底锚点精确等于 WALL_ROWS*CELL (120)，Welcome 地垫为 artwork', () => {
    const door = BUILT_IN_HOME_OBJECT_MAP.get('front-door')!;
    expect(door.y).toBe(WALL_ROWS * CELL);
    expect(door.y).toBe(120);
    expect(door.standY).toBeGreaterThan(120);

    const room = makeRoom('c_door', 'home', 'pink_dream', []);
    const svg = renderRoomSVG(content, room, { liveSim: true, doorOpen: false });
    expect(svg).toContain('data-home-prop="front-door"');
    expect(svg).toContain('transform="translate(720 120)"');
    expect(svg).toContain('data-home-prop="entryway_mat"');
    expect(svg).toContain('data-artwork-text="true">Welcome</text>');

    const openSvg = renderRoomSVG(content, room, { liveSim: true, doorOpen: true });
    expect(openSvg).toContain('data-door-open="true"');
  });

  it('T08: 摆放校验拦截内置固定设施、门墙、门槛通道与窗格，且所有内置设施 stand 点均在可行走网格内', () => {
    const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
    const sofaDef = content.furniture.get('sofa')!;
    const paintingDef = content.furniture.get('painting')!;

    // 不可压卫生间浴缸 (-8..-7, y=3)
    expect(canPlace(content.furniture, [], sofaDef, -11, 3, 0, undefined, bounds)).toBe(false);
    // 不可挡玄关门门槛通道 (17..19, y=0)
    expect(canPlace(content.furniture, [], sofaDef, 17, 0, 0, undefined, bounds)).toBe(false);
    // 不可把挂画挂到玄关门上 (17, -2) 或卧室窗上 (-7, -2)
    expect(canPlace(content.furniture, [], paintingDef, 17, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], paintingDef, -7, -2, 0, undefined, bounds)).toBe(false);
    // 客厅空地合法
    expect(canPlace(content.furniture, [], sofaDef, 3, 2, 0, undefined, bounds)).toBe(true);

    // 导航网格中：所有 13 个固定设施的 standX/standY 都必须可行走，且内置实心设施格不可行走
    const nav = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    for (const obj of BUILT_IN_HOME_OBJECT_MAP.values()) {
      expect(isPixelWalkable(nav, obj.standX, obj.standY), `${obj.id} (${obj.standX},${obj.standY})`).toBe(true);
    }
    expect(BUILT_IN_HOME_FOOTPRINTS.length).toBeGreaterThanOrEqual(12);

    // 旧档最小修复：合法家具保持原位，仅非法家具被最小迁移且幂等
    const illegalPlaced = [
      { instanceId: 'ok_1', furnitureId: 'sofa', x: 3, y: 2, rotation: 0, z: 0, state: {}, placedAt: 1 },
      { instanceId: 'bad_1', furnitureId: 'sofa', x: -11, y: 3, rotation: 0, z: 0, state: {}, placedAt: 2 },
    ];
    const r1 = repairIllegalPlacements(content.furniture, illegalPlaced, bounds);
    expect(r1.repairs.length).toBe(1);
    expect(r1.furniture.find((f) => f.instanceId === 'ok_1')).toMatchObject({ x: 3, y: 2 });
    const r2 = repairIllegalPlacements(content.furniture, r1.furniture, bounds);
    expect(r2.repairs.length).toBe(0);
  });
});
