import { describe, expect, it } from 'vitest';
import {
  MAX_PROFILES,
  SAVE_EYE_IDS,
  SAVE_FLOWER_IDS,
  SAVE_SKIN_IDS,
  SAVE_SLOTS,
  validateSaveBundle,
} from '../../../../shared/save/save-schema';
import {
  HOME_GEOMETRY_CELL,
  HOME_MAX_COL,
  HOME_MIN_COL,
  HOME_SAVE_PLACED_MAX_COL,
  HOME_SAVE_PLACED_MIN_COL,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
} from '../../../../shared/home/home-geometry';
import { inspectPng } from '../../../../shared/save/png';
import { EYE_IDS, SKIN_IDS } from '../../../src/core/save/default';
import {
  CELL,
  HOME_MAX_COL as ROOM_HOME_MAX_COL,
  HOME_MIN_COL as ROOM_HOME_MIN_COL,
  HOME_WORLD_MAX_X as ROOM_HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X as ROOM_HOME_WORLD_MIN_X,
  OUTDOOR_FURNITURE,
} from '../../../src/core/home/room';
import { FLOWER_IDS, SLOTS } from '../../../src/core/types';
import { validationFixture } from '../helpers/validation';
import { apply, freshSave, loadContent, photoFixture, reload } from '../../helpers';
import { itemPlacementKey, physicalLocationOf, sceneItemPlacement } from '../../../src/core/interaction/location';
import { validateGeometryDef, validateGeometryInstance } from '../../../src/core/scene/navigation/entityGeometry';
import { planItemTransfer, sceneItemGeometryDef } from '../../../src/core/scene/interaction/containerTransfer';
import { itemWorldStateOfRoom } from '../../../src/core/inventory/inventory';
import type { TypedActionResult } from '../../../src/core/scene/contracts';

const data = <T>(r: TypedActionResult<T>): T => {
  if (!r.ok || r.data === undefined) throw new Error(`expected ok with data, got ${JSON.stringify(r)}`);
  return r.data;
};

const content = loadContent();

async function bundleOf(id = 'c_ok'): Promise<Record<string, any>> {
  return JSON.parse(JSON.stringify(validationFixture(freshSave(content, id))));
}

function withPhoto(bundle: Record<string, any>, extra: Record<string, unknown>): void {
  const save = freshSave(content, 'c_ok');
  bundle.profiles[0].album = [{ photoId: 'p1', characterId: 'c_ok', ...photoFixture(save), ...extra }];
}

describe('共享的存档格式（游戏和服务端共用）', () => {
  it('常量与游戏里的一致', () => {
    expect([...SAVE_SLOTS]).toEqual([...SLOTS]);
    expect([...SAVE_FLOWER_IDS]).toEqual([...FLOWER_IDS]);
    expect([...SAVE_SKIN_IDS]).toEqual([...SKIN_IDS]);
    expect([...SAVE_EYE_IDS]).toEqual([...EYE_IDS]);
    expect(MAX_PROFILES).toBe(content.raw.economy.maxProfiles);
    expect(CELL).toBe(HOME_GEOMETRY_CELL);
    expect(ROOM_HOME_MIN_COL).toBe(HOME_MIN_COL);
    expect(ROOM_HOME_MAX_COL).toBe(HOME_MAX_COL);
    expect(ROOM_HOME_WORLD_MIN_X).toBe(HOME_WORLD_MIN_X);
    expect(ROOM_HOME_WORLD_MAX_X).toBe(HOME_WORLD_MAX_X);
    expect(HOME_MIN_COL).toBe(-15);
    expect(HOME_MAX_COL).toBe(49);
    expect(HOME_WORLD_MIN_X).toBe(-600);
    expect(HOME_WORLD_MAX_X).toBe(1960);
    expect(HOME_SAVE_PLACED_MIN_COL).toBe(-20);
    expect(HOME_SAVE_PLACED_MAX_COL).toBe(48);
  });

  it('V3 小屋坐标校验与 shared/home-geometry 同源：合法边界与 V2→V3 迁移导入导出通过，越界与小数拒绝', async () => {
    const outdoorDef = [...OUTDOOR_FURNITURE]
      .map((id) => content.furniture.get(id))
      .find((d) => d && !d.wall && d.w === 1 && d.h === 1)!;
    expect(outdoorDef).toBeDefined();

    const makeWithCoords = async (furnX: number, layoutX: number, floorX: number) => {
      const b = await bundleOf('c_v3_bounds');
      const p = b.profiles[0];
      const home = p.rooms.find((r: { roomId: string }) => r.roomId === 'c_v3_bounds:home');
      p.inventory.furniture.push({ instanceId: 'f_bound', furnitureId: outdoorDef.id });
      const placed = { instanceId: 'f_bound', furnitureId: outdoorDef.id, x: furnX, y: 4, rotation: 0, z: 0, state: {}, placedAt: 1 };
      home.furniture = [placed];
      home.layouts = [{ id: 'l_bound', name: '布局一', themeId: home.themeId, furniture: [{ ...placed, x: layoutX }] }];
      home.sceneItems = [{ instanceId: 'si_bound', defId: 'bouncy_ball', location: { kind: 'floor', zoneId: 'garden', x: floorX, y: 260 }, state: {} }];
      return b;
    };

    // 合法 V3 边界：家具 / layout slots 支持 -20..48（保留 V1/V2 左侧裕度），floor sceneItems 支持 -600..1960
    for (const [fx, lx, sx] of [
      [-20, -20, -600],
      [-15, 44, 1880],
      [44, 48, 1960],
      [48, 48, 1960],
    ] as const) {
      const res = validateSaveBundle(await makeWithCoords(fx, lx, sx));
      expect(res.ok, `fx=${fx}, lx=${lx}, sx=${sx}: ${res.ok ? '' : res.errors.join(' ')}`).toBe(true);
    }

    // 越界与小数负例全部拒绝
    for (const bad of [-21, 49, 50, 44.5]) {
      const b = await makeWithCoords(bad, 0, 0);
      expect(validateSaveBundle(b).ok, `furniture.x=${bad}`).toBe(false);
    }
    for (const bad of [-21, 49]) {
      const b = await makeWithCoords(0, bad, 0);
      expect(validateSaveBundle(b).ok, `layout.furniture.x=${bad}`).toBe(false);
    }
    for (const bad of [-601, 1961, 1960.1]) {
      const b = await makeWithCoords(0, 0, bad);
      expect(validateSaveBundle(b).ok, `floor.x=${bad}`).toBe(false);
    }
  });

  it('非法肤色/瞳色/身形外观数据一律拒绝', async () => {
    for (const [field, badVal] of [
      ['skin', 'alien_green'],
      ['eyes', 'laser_red'],
      ['bodyType', 'robot'],
    ] as const) {
      const b = await bundleOf();
      b.profiles[0].profile.appearance[field] = badVal;
      expect(validateSaveBundle(b).ok, `${field}=${badVal}`).toBe(false);
    }
  });

  it('游戏里导出的存档包能通过校验', async () => {
    const result = validateSaveBundle(await bundleOf());
    expect(result.ok,result.ok ? '' : result.errors.join(' ')).toBe(true);
  });

  it('多余字段一律拒绝（不会悄悄丢掉）', async () => {
    const bundle = await bundleOf();
    bundle.profiles[0].inventory.coins = 5;
    bundle.profiles[0].inventory.hack = true;
    const result = validateSaveBundle(bundle);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors.join(' ')).toMatch(/含未知字段 hack/);
  });

  it('设置协议不含中文朗读字段：新导出无 chineseNarration，带该字段按未知字段拒绝（不留旧协议兼容）', async () => {
    const clean = await bundleOf();
    expect('chineseNarration' in clean.profiles[0].settings).toBe(false);
    for (const legacyValue of [true, false]) {
      const bundle = structuredClone(clean);
      bundle.profiles[0].settings.chineseNarration = legacyValue;
      const result = validateSaveBundle(bundle);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.errors.join(' ')).toMatch(/settings 含未知字段 chineseNarration/);
    }
  });

  it('__proto__ / constructor 这类键一律拒绝', () => {
    const raw = JSON.parse('{"format":"dreamtown-save","formatVersion":2,"profiles":[{"__proto__":{"polluted":1}}]}');
    const result = validateSaveBundle(raw);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors.join(' ')).toMatch(/不允许的键/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(validateSaveBundle(JSON.parse('{"constructor":{"prototype":{"x":1}}}')).ok).toBe(false);
  });

  it('各集合的 characterId 必须一致，房间必须属于该角色', async () => {
    const mismatch = await bundleOf();
    mismatch.profiles[0].inventory.characterId = 'c_other';
    expect(validateSaveBundle(mismatch).ok).toBe(false);

    const room = await bundleOf();
    room.profiles[0].rooms[0].roomId = 'c_other:home';
    expect(validateSaveBundle(room).ok).toBe(false);

    const photo = await bundleOf();
    withPhoto(photo, { characterId: 'c_other' });
    expect(validateSaveBundle(photo).ok).toBe(false);
  });

  it('照片快照里有脚本或事件属性就拒绝', async () => {
    for (const svg of ['<svg onload="x()"></svg>', '<svg><script>x()</script></svg>', '<svg><a href="https://evil.example">x</a></svg>']) {
      const bundle = await bundleOf();
      withPhoto(bundle, { svg });
      expect(validateSaveBundle(bundle).ok, svg).toBe(false);
    }
  });

  it('比当前新的版本不会被悄悄截断，而是明确标成 tooNew', async () => {
    const format = await bundleOf();
    format.formatVersion = 99;
    const a = validateSaveBundle(format);
    expect(a.ok).toBe(false);
    expect(a.ok === false && a.tooNew).toBe(true);

    const schema = await bundleOf();
    schema.app = { schemaVersion: 99, contentVersion: 'x' };
    const b = validateSaveBundle(schema);
    expect(b.ok === false && b.tooNew).toBe(true);
  });

  it('照片：可以带图片引用（pngRef），不能同时带内嵌图片，引用格式要合法', async () => {
    const ref = { sha256: 'a'.repeat(64), bytes: 1234 };
    const ok = await bundleOf();
    withPhoto(ok, { pngRef: ref });
    expect(validateSaveBundle(ok).ok).toBe(true);

    const both = await bundleOf();
    withPhoto(both, { pngRef: ref, pngDataUrl: 'data:image/png;base64,AAAA' });
    expect(validateSaveBundle(both).ok).toBe(false);

    for (const bad of [{ sha256: 'xyz', bytes: 10 }, { sha256: 'a'.repeat(64), bytes: 0 }, { sha256: 'a'.repeat(64), bytes: 9_000_000 }]) {
      const bundle = await bundleOf();
      withPhoto(bundle, { pngRef: bad });
      expect(validateSaveBundle(bundle).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('照片：持久域相册索引不带 svg / 内嵌正文也能通过校验；带 svg 时仍做安全检查', async () => {
    const ref = { sha256: 'a'.repeat(64), bytes: 1234 };

    // 持久域相册索引：元数据 + pngRef，没有 svg / pngDataUrl
    const refOnly = await bundleOf();
    withPhoto(refOnly, { pngRef: ref });
    delete refOnly.profiles[0].album[0].svg;
    expect(validateSaveBundle(refOnly).ok).toBe(true);

    // 索引项的 pngRef 也可缺省（与 PlayAlbumPhotoIndexDto 一致）
    const indexOnly = await bundleOf();
    withPhoto(indexOnly, {});
    delete indexOnly.profiles[0].album[0].svg;
    expect(validateSaveBundle(indexOnly).ok).toBe(true);

    // svg 一旦存在仍须安全且不超长，白名单外字段仍拒绝
    const unsafeWithRef = await bundleOf();
    withPhoto(unsafeWithRef, { svg: '<svg><script>x()</script></svg>', pngRef: ref });
    expect(validateSaveBundle(unsafeWithRef).ok).toBe(false);

    const overlong = await bundleOf();
    withPhoto(overlong, { svg: `<svg>${'a'.repeat(600_001)}</svg>` });
    expect(validateSaveBundle(overlong).ok).toBe(false);

    const unknownField = await bundleOf();
    withPhoto(unknownField, { pngRef: ref });
    delete unknownField.profiles[0].album[0].svg;
    unknownField.profiles[0].album[0].extra = 1;
    expect(validateSaveBundle(unknownField).ok).toBe(false);
  });

  it('学习记录里的技能 id 带点（math.add20、en.word.pink、legacy.english）是合法的；别的字符不行', async () => {
    const bundle = await bundleOf();
    bundle.profiles[0].learning.skills = {
      'math.add20': { independent: 3, hinted: 1, skipped: 0 },
      'en.word.pink': { independent: 2, hinted: 0, skipped: 0 },
      'legacy.english': { independent: 12, hinted: 0, skipped: 0 },
    };
    bundle.profiles[0].learning.recent = [{ at: 1, skillId: 'math.add20', outcome: 'independent', label: '加法' }];
    expect(validateSaveBundle(bundle).ok).toBe(true);

    for (const key of ['math add20', 'math/add20', '<script>', 'a'.repeat(65), '']) {
      const bad = await bundleOf();
      bad.profiles[0].learning.skills = { [key]: { independent: 1, hinted: 0, skipped: 0 } };
      expect(validateSaveBundle(bad).ok, key).toBe(false);
    }
    // 居民 id 仍然只能是字母数字下划线减号
    const npc = await bundleOf();
    npc.profiles[0].npcs.friendship = { 'mimi.b': 1 };
    expect(validateSaveBundle(npc).ok).toBe(false);
  });

  it('同一个存档包里角色 id 不能重复，也不能一个都没有', async () => {
    const twice = await bundleOf();
    twice.profiles.push(JSON.parse(JSON.stringify(twice.profiles[0])));
    expect(validateSaveBundle(twice).ok).toBe(false);
    const empty = await bundleOf();
    empty.profiles = [];
    expect(validateSaveBundle(empty).ok).toBe(false);
    expect(validateSaveBundle('not an object').ok).toBe(false);
    expect(validateSaveBundle({ format: 'something-else', formatVersion: 2, profiles: [] }).ok).toBe(false);
  });
});

describe('PNG 文件头检查', () => {
  const png = (width: number, height: number): Uint8Array => {
    const bytes = new Uint8Array(33);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
    new DataView(bytes.buffer).setUint32(16, width, false);
    new DataView(bytes.buffer).setUint32(20, height, false);
    return bytes;
  };

  it('合法 PNG 头返回宽高', () => {
    expect(inspectPng(png(640, 800))).toEqual({ width: 640, height: 800 });
  });

  it('不是 PNG、太短、宽高为 0 都返回 null', () => {
    const notPng = png(1, 1);
    notPng[1] = 0x51;
    expect(inspectPng(notPng)).toBeNull();
    expect(inspectPng(new Uint8Array(10))).toBeNull();
    expect(inspectPng(png(0, 10))).toBeNull();
    const html = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');
    expect(inspectPng(html)).toBeNull();
  });
});

describe('57 号 §6.1 / T10：实体几何不进存档，新旧合法存档的家具 id / 位置 / 库存不被位置同步改动', () => {
  /** 递归收集导出包里的全部键名 */
  const keyPaths = (v: unknown, prefix = '', out = new Set<string>()): Set<string> => {
    if (Array.isArray(v)) v.forEach((x) => keyPaths(x, prefix, out));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) keyPaths(x, prefix ? `${prefix}.${k}` : k, out);
    return out;
  };
  /** 实体几何 / 碰撞索引 / 预约 / 轨迹会用的键：一个都不该出现在存档里 */
  const RUNTIME_ONLY_KEYS = ['colliders', 'geometryRevision', 'placement', 'anchors', 'depthOffset', 'transform', 'scaleX', 'scaleY', 'resolved', 'reservation', 'token', 'trace', 'occupancy', 'aabb', 'shape', 'variantId', 'footprint', 'sweep'];

  it('小物品走完地面 → 手 → 表面 → 容器之后，导出包里只有 instanceId / defId / location / state，没有任何几何 / 索引 / 预约 / 轨迹字段', async () => {
    const save = freshSave(content, 'c_geo');
    const home = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    const teddy = home.sceneItems!.find((it) => it.instanceId === 'bi_teddy_1')!;
    const targets = [
      { kind: 'actor', actorId: 'player', slot: 'right' } as const,
      { kind: 'surface', owner: { kind: 'builtin' as const, id: 'bedroom_bed' }, anchorId: 'bed_top' } as const,
      { kind: 'container', owner: { kind: 'builtin' as const, id: 'bedroom_toybox' } } as const,
    ];
    for (const target of targets) {
      const plan = planItemTransfer(itemWorldStateOfRoom(save, home.roomId)!, teddy.instanceId, target);
      if (!plan.ok) continue;
      const next = data(plan).next;
      apply(save, { type: 'setSceneItems', room: 'home', items: [...next.items] }, content);
      save.inventory.physical!.hands = next.hands;
    }
    expect(home.sceneItems!.find((it) => it.instanceId === teddy.instanceId)!.location.kind).toBe('container');

    const bundle = JSON.parse(JSON.stringify(validationFixture(save)));
    const keys = [...keyPaths(bundle.profiles[0])];
    const leaked = keys.filter((k) => RUNTIME_ONLY_KEYS.some((bad) => k === bad || k.endsWith(`.${bad}`)));
    expect(leaked, leaked.join(', ')).toEqual([]);
    for (const item of home.sceneItems!) {
      expect(Object.keys(item).sort()).toEqual(['defId', 'instanceId', 'location', 'state']);
      expect(Object.keys(item.location).every((k) => ['kind', 'zoneId', 'x', 'y', 'owner', 'anchorId', 'slotId', 'actorId', 'slot'].includes(k))).toBe(true);
    }
    const check = validateSaveBundle(bundle);
    expect(check.ok, check.ok ? '' : check.errors.join(' ')).toBe(true);
  });

  it('手槽引用小物品（hands.*.kind = scene_item）是存档格式允许的写法，读档归一化不会丢掉它', async () => {
    const save = freshSave(content, 'c_handref');
    const home = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    const plan = planItemTransfer(itemWorldStateOfRoom(save, home.roomId)!, 'bi_ball_1', { kind: 'actor', actorId: 'player', slot: 'left' });
    const next = data(plan).next;
    apply(save, { type: 'setSceneItems', room: 'home', items: [...next.items] }, content);
    save.inventory.physical!.hands = next.hands;
    expect(save.inventory.physical!.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: 'bi_ball_1' });

    const bundle = JSON.parse(JSON.stringify(validationFixture(save)));
    const check = validateSaveBundle(bundle);
    expect(check.ok, check.ok ? '' : check.errors.join(' ')).toBe(true);
    const back = reload(save, content);
    expect(back.inventory.physical!.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: 'bi_ball_1' });
    expect(back.rooms.find((r) => r.roomId.endsWith(':home'))!.sceneItems!.find((it) => it.instanceId === 'bi_ball_1')!.location).toEqual({ kind: 'hand', actorId: 'player', slot: 'left' });
  });

  it('新旧合法存档导出再读回：家具 id / 位置、小物品 id / 位置、库存都不变；落点实例的默认 rotation 0 / scale 1 通过几何校验', async () => {
    const save = freshSave(content, 'c_same');
    const home = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    const furnitureBefore = home.furniture.map((f) => [f.instanceId, f.x, f.y, f.rotation]);
    const itemsBefore = home.sceneItems!.map((it) => [it.instanceId, itemPlacementKey(it.location)]);
    const inventoryBefore = JSON.stringify({ owned: save.inventory.ownedItems, physical: save.inventory.physical!.bags, coins: save.inventory.coins });

    const bundle = JSON.parse(JSON.stringify(validationFixture(save)));
    expect(validateSaveBundle(bundle).ok).toBe(true);
    // 模拟读回：序列化 → 反序列化 → 补默认值
    const back = reload(JSON.parse(JSON.stringify(save)), content);
    const homeBack = back.rooms.find((r) => r.roomId.endsWith(':home'))!;
    expect(homeBack.furniture.map((f) => [f.instanceId, f.x, f.y, f.rotation])).toEqual(furnitureBefore);
    expect(homeBack.sceneItems!.map((it) => [it.instanceId, itemPlacementKey(it.location)])).toEqual(itemsBefore);
    expect(JSON.stringify({ owned: back.inventory.ownedItems, physical: back.inventory.physical!.bags, coins: back.inventory.coins })).toEqual(inventoryBefore);


    // 落点实例：默认 rotation 0 / scale 1、位置有限、物理位置和 ItemLocation 一致，全部通过 validateGeometryInstance
    for (const item of homeBack.sceneItems!) {
      const placement = sceneItemPlacement(item, { mapId: 'home' });
      expect(placement, item.instanceId).not.toBeNull();
      const inst = placement!.instance;
      expect(inst.transform.rotation).toBe(0);
      expect(inst.transform.scaleX).toBe(1);
      expect(inst.transform.scaleY).toBe(1);
      expect(inst.location).toBe(physicalLocationOf(item.location));
      expect(validateGeometryInstance(inst)).toEqual([]);
    }
    // 小物品共用的几何定义合法（none 模式 + 明确理由），但它只是运行时的，不在导出包里
    const def = sceneItemGeometryDef('item_teddy_bear');
    expect(validateGeometryDef(def)).toEqual([]);
    expect(JSON.stringify(bundle)).not.toContain('item_teddy_bear');
  });
});
