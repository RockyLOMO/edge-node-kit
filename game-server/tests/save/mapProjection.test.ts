/**
 * 69 号 §7 / §10：按域投影与持久域存储（真实 SQLite 临时库）。
 *
 * 覆盖：12 图与门户、home/bakery 分存、按需读取隔离、learning 摘要与受控字段、
 * 相册索引分页 20/21 与 50/51、错误游标、个人资产守恒、merge 不丢数据、
 * 只触碰变更域的写入、严格版本/格式校验和损坏数据保护。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.ts';
import { openDb, type Db } from '../../src/db.ts';
import {
  PLAY_DOMAIN_KEYS,
  PLAY_GLOBAL_DOMAIN_MAP,
  PLAY_MAP_IDS,
  PLAY_UPDATE_REQUIRED_MESSAGE,
  RETIRED_PLAY_MAP_IDS,
  isRetiredPlayMapId,
  type PlayMapId,
  type PlayViewDto,
} from '../../../shared/save/playProtocol.ts';
import {
  PLAIN_TOWN_MAP_IDS,
  isPlainTownMapId,
  plainMapPortal,
} from '../../../shared/save/portals.ts';
import {
  albumPageFor,
  buildMapView,
  createCharacterRecordInTx,
  getDomainRow,
  loadBundle,
  mirrorExternalBundleWriteInTx,
  readDomainRows,
  readHead,
  readSaveMirror,
  requireActiveHead,
  writeCharacterBundleInTx,
} from '../../src/save/domainStore.ts';
import {
  albumIndexOf,
  buildDomainDeltaView,
  buildPlayView,
  decodeAlbumCursor,
  encodeAlbumCursor,
  mergeDomainsToBundle,
  pageAlbumIndex,
  splitBundleToDomains,
  type DomainRow,
  type DomainSlice,
  type PlayBundleRoot,
} from '../../src/save/projection.ts';
import {
  auditMapRegistry,
  findLegalPortal,
  isPlayMapId,
  isPortalPair,
  listMapRegistrations,
  mapRegistration,
} from '../../src/save/mapRegistry.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';

let db: Db;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dreamtown-map-projection-'));
  db = openDb(join(dir, 'test.sqlite'));
  const insertUser = db.raw.prepare(
    "INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'h', ?, ?)",
  );
  insertUser.run('u1', 'u1', 'U1', NOW, NOW);
  insertUser.run('u2', 'u2', 'U2', NOW, NOW);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(
  characterId = 'c1',
  mutate: (profile: any) => void = () => {},
  userId = 'u1',
): PlayBundleRoot {
  const bundle = makeBundle(characterId, mutate) as PlayBundleRoot;
  db.tx(() => {
    createCharacterRecordInTx(db, userId, characterId, bundle, NOW);
  });
  return bundle;
}

function withRoomsBundle(characterId = 'c1', mutate?: (profile: any) => void): PlayBundleRoot {
  return makeBundle(characterId, (p) => {
    const base = p.rooms[0];
    p.rooms = [
      {
        ...structuredClone(base),
        roomId: `${characterId}:home`,
        characterId,
        furniture: [
          { instanceId: 'f_home_bed', furnitureId: 'bed', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: 1 },
        ],
      },
      {
        ...structuredClone(base),
        roomId: `${characterId}:bakery`,
        characterId,
        themeId: 'strawberry',
        furniture: [
          { instanceId: 'f_bakery_table', furnitureId: 'table', x: 1, y: 1, rotation: 0, z: 0, state: {}, placedAt: 1 },
        ],
      },
    ];
    mutate?.(p);
  }) as PlayBundleRoot;
}

function albumBundle(characterId: string, count: number): PlayBundleRoot {
  return makeBundle(characterId, (p) => {
    p.learning.skills = { 'math.add20': { independent: 4, hinted: 1, skipped: 0 } };
    p.learning.levels = { math: 2, english: 1 };
    p.learning.streaks = { math: 3 };
    p.learning.recent = [{ at: 10, skillId: 'math.add20', outcome: 'independent', label: 'add' }];
    p.learning.evidence = [{ instanceId: 'ev1', at: 10, activityId: 'sorting', skillId: 'math.add20', questionIds: ['q1'], firstAttempt: true, correctCount: 1, assisted: false }];
    p.album = Array.from({ length: count }, (_, i) => {
      const n = String(i + 1).padStart(2, '0');
      return {
        photoId: `p${n}`,
        characterId,
        sceneId: 'home',
        createdAt: 1000 + i,
        background: 'castle',
        expression: 'smile',
        pose: 'stand',
        look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: { dress: 'dress_pink' }, secret: 'hide' },
        subjectName: '小莓',
        stickers: [{ id: 's1', x: 0.1, y: 0.2, size: 20, extra: 'hide' }],
        svg: `<svg data-photo="${n}"><rect width="1" height="1"/></svg>`,
        pngDataUrl: 'data:image/png;base64,AAAA',
        secret: 'hide',
      };
    });
  }) as PlayBundleRoot;
}

function rowsOfSlices(slices: DomainSlice[], version = 1): DomainRow[] {
  return slices.map((slice) => ({
    domain_key: slice.domainKey,
    map_id: slice.mapId,
    format_version: 1,
    domain_version: version,
    content_json: slice.contentJson,
    content_hash: slice.contentHash,
    last_changed_version: version,
    updated_at: NOW,
  }));
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function appErrorOf(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error('expected AppError');
}

function viewJson(view: PlayViewDto): string {
  return JSON.stringify(view);
}

describe('地图注册表与 12 图', () => {
  it('12 个 SceneId 全部登记、持久域唯一且自检通过', () => {
    expect(auditMapRegistry()).toEqual([]);
    expect(PLAY_MAP_IDS).toHaveLength(12);
    expect(listMapRegistrations()).toHaveLength(12);
    const domains = new Set<string>();
    for (const mapId of PLAY_MAP_IDS) {
      const reg = mapRegistration(mapId);
      expect(reg, mapId).toBeDefined();
      expect(reg!.mapId).toBe(mapId);
      expect(reg!.domainKey).toBe(mapId);
      expect(domains.has(reg!.domainKey)).toBe(false);
      domains.add(reg!.domainKey);
    }
    expect([...domains].sort()).toEqual(PLAY_DOMAIN_KEYS.filter((key) => key !== 'core').sort());
    expect(mapRegistration('home')!.requiredData).toEqual(['rooms']);
    expect(mapRegistration('bakery')!.requiredData).toEqual(['rooms']);
    expect(mapRegistration('garden')!.requiredData).toEqual(['garden']);
    expect(mapRegistration('english')!.requiredData).toEqual(['learning']);
    expect(mapRegistration('album')!.requiredData).toEqual(['items']);
    expect(mapRegistration('album')!.optionalPages).toEqual(['album']);
    expect(mapRegistration('album')!.traversable).toBe(false);
  });

  it('门户与现有实际注册表一致：双向精确成对，不能靠任意回程门跳图', () => {
    expect(isPortalPair('home', 'home_front_door', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_home', 'home')).toBe(true);
    expect(isPortalPair('supermarket', 'market_entry_door', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_supermarket_entry', 'supermarket')).toBe(true);
    expect(isPortalPair('supermarket', 'market_exit_door', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_supermarket_exit', 'supermarket')).toBe(true);
    expect(isPortalPair('bank', 'bank_entry_door', 'town')).toBe(true);
    expect(isPortalPair('bank', 'bank_exit_door', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_bank', 'bank')).toBe(true);
    expect(isPortalPair('bus_company', 'bus_company_entry', 'town')).toBe(true);
    expect(isPortalPair('bus_company', 'bus_company_exit_door', 'town')).toBe(true);
    expect(isPortalPair('bus_company', 'bus_company_depot_door', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_bus_company', 'bus_company')).toBe(true);
    expect(isPortalPair('town', 'town_to_bus_depot', 'bus_company')).toBe(true);
    // 保留星光美容院（hair_salon 不是 plainMap），入口与出口都只与小镇成对
    expect(isPortalPair('hair_salon', 'hair_salon_entry', 'town')).toBe(true);
    expect(isPortalPair('hair_salon', 'hair_salon_exit', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_hair_salon', 'hair_salon')).toBe(true);
    expect(mapRegistration('hair_salon')!.portals.map((p) => ({
      id: p.id,
      toMapId: p.toMapId,
      targetPortalId: p.targetPortalId,
    }))).toEqual([
      { id: 'hair_salon_entry', toMapId: 'town', targetPortalId: 'town_to_hair_salon' },
      { id: 'hair_salon_exit', toMapId: 'town', targetPortalId: 'town_to_hair_salon' },
    ]);
    expect(isPlainTownMapId('hair_salon')).toBe(false);
    expect(plainMapPortal('town', 'hair_salon')).toBeUndefined();
    expect(plainMapPortal('hair_salon', 'town')).toBeUndefined();
    expect(findLegalPortal('hair_salon', 'hair_salon_exit')).toEqual({
      id: 'hair_salon_exit',
      toMapId: 'town',
      targetPortalId: 'town_to_hair_salon',
    });

    // 70 号 T1：星光时尚馆是沉浸式地图，走显式登记的门户对与入场落脚点
    const town = mapRegistration('town')!;
    const boutique = mapRegistration('boutique')!;
    expect(isPlayMapId('boutique')).toBe(true);
    expect(boutique).toMatchObject({
      mapId: 'boutique',
      domainKey: 'boutique',
      requiredData: [],
      optionalPages: [],
      arrivals: ['boutique_entry'],
      traversable: true,
    });
    expect(boutique.portals).toEqual([
      { id: 'boutique_exit_door', toMapId: 'town', targetPortalId: 'town_to_boutique' },
    ]);
    expect(town.portals.find((p) => p.id === 'town_to_boutique')).toEqual({
      id: 'town_to_boutique',
      toMapId: 'boutique',
      targetPortalId: 'boutique_exit_door',
    });
    expect(findLegalPortal('boutique', 'boutique_exit_door')).toEqual({
      id: 'boutique_exit_door',
      toMapId: 'town',
      targetPortalId: 'town_to_boutique',
    });
    expect(findLegalPortal('town', 'town_to_boutique')).toEqual({
      id: 'town_to_boutique',
      toMapId: 'boutique',
      targetPortalId: 'boutique_exit_door',
    });
    expect(isPortalPair('boutique', 'boutique_exit_door', 'town')).toBe(true);
    expect(isPortalPair('town', 'town_to_boutique', 'boutique')).toBe(true);
    // 时尚馆不再走 plainMap 规则；非登记方向、伪造出口、错误目标均未授权
    expect(plainMapPortal('town', 'boutique')).toBeUndefined();
    expect(plainMapPortal('boutique', 'town')).toBeUndefined();
    expect(isPlainTownMapId('boutique')).toBe(false);
    expect(findLegalPortal('town', 'boutique_exit_door')).toBeUndefined();
    expect(findLegalPortal('boutique', 'town_to_boutique')).toBeUndefined();
    expect(isPortalPair('boutique', 'boutique_exit_door', 'bank')).toBe(false);
    expect(isPortalPair('boutique', 'boutique_exit_door', 'boutique')).toBe(false);
    expect(isPortalPair('boutique', 'boutique_exit_door_forged', 'town')).toBe(false);
    expect(isPortalPair('town', 'town_to_boutique', 'bank')).toBe(false);
    expect(isPortalPair('town', 'town_to_boutique_forged', 'boutique')).toBe(false);

    // 伪造、目标不匹配、自跳、游戏里不存在的门户都不能通过
    expect(isPortalPair('home', 'home_front_door', 'bank')).toBe(false);
    expect(isPortalPair('home', 'home_front_door', 'supermarket')).toBe(false);
    expect(isPortalPair('town', 'town_to_home', 'bank')).toBe(false);
    expect(isPortalPair('town', 'town_to_supermarket_entry', 'bank')).toBe(false);
    expect(isPortalPair('town', 'town_to_home', 'town')).toBe(false);
    expect(isPortalPair('town', 'town_to_bakery', 'garden')).toBe(false);
    expect(isPortalPair('home', 'forged_portal', 'town')).toBe(false);
    expect(isPortalPair('album', 'anything', 'home')).toBe(false);
    expect(town.portals.map((p) => p.id)).toEqual([
      'town_to_home',
      'town_to_supermarket_entry',
      'town_to_supermarket_exit',
      'town_to_bank',
      'town_to_bus_company',
      'town_to_bus_depot',
      'town_to_hair_salon',
      'town_to_boutique',
      'town_to_bakery',
      'town_to_garden',
      'town_to_shop',
      'town_to_english',
    ]);
    expect(town.portals.map((p) => p.id)).not.toContain('town_to_salon');

    // 四个现有开放 plainMap 地点（bakery / garden / shop / english）与小镇同源成对
    expect([...PLAIN_TOWN_MAP_IDS]).toEqual(['bakery', 'garden', 'shop', 'english']);
    for (const mapId of PLAIN_TOWN_MAP_IDS) {
      expect(isPlainTownMapId(mapId), mapId).toBe(true);
      expect(plainMapPortal('town', mapId), mapId).toBe(`town_to_${mapId}`);
      expect(plainMapPortal(mapId, 'town'), mapId).toBe(`${mapId}_exit_door`);
      const otherMap = mapId === 'garden' ? 'shop' : 'garden';
      const portals = mapRegistration(mapId)!.portals;
      expect(portals.map((p) => ({ id: p.id, toMapId: p.toMapId })), mapId).toEqual([
        { id: `${mapId}_exit_door`, toMapId: 'town' },
      ]);
      expect(isPortalPair(mapId, `${mapId}_exit_door`, 'town'), mapId).toBe(true);
      expect(isPortalPair('town', `town_to_${mapId}`, mapId), mapId).toBe(true);
      expect(isPortalPair(mapId, `${mapId}_exit_door`, otherMap), mapId).toBe(false);
      expect(isPortalPair(mapId, `${mapId}_exit_door`, mapId), mapId).toBe(false);
      expect(isPortalPair(mapId, `${mapId}_exit_door_forged`, 'town'), mapId).toBe(false);
      expect(isPortalPair('town', `town_to_${mapId}`, otherMap), mapId).toBe(false);
      expect(isPortalPair('town', `town_to_${mapId}_forged`, mapId), mapId).toBe(false);
    }
    for (const reg of listMapRegistrations()) {
      for (const portal of reg.portals) {
        expect(isPortalPair(reg.mapId, portal.id, portal.toMapId), `${reg.mapId}:${portal.id}`).toBe(true);
      }
    }
  });

  it('已退役 salon 不再登记，门户与地图读取显式拒绝', () => {
    seed('c1');
    expect(RETIRED_PLAY_MAP_IDS).toEqual(['salon']);
    expect(isRetiredPlayMapId('salon')).toBe(true);
    expect(PLAY_UPDATE_REQUIRED_MESSAGE).toContain('更新');
    expect(isPlayMapId('salon')).toBe(false);
    expect(isPlainTownMapId('salon')).toBe(false);
    expect(mapRegistration('salon')).toBeUndefined();
    expect(findLegalPortal('salon', 'salon_exit_door')).toBeUndefined();
    expect(findLegalPortal('town', 'town_to_salon')).toBeUndefined();
    expect(plainMapPortal('town', 'salon')).toBeUndefined();
    expect(plainMapPortal('salon', 'town')).toBeUndefined();
    expect(PLAY_MAP_IDS).not.toContain('salon');
    expect(PLAY_DOMAIN_KEYS).not.toContain('salon');
    expect(listMapRegistrations().map((r) => r.mapId)).not.toContain('salon');
    expect(isPortalPair('salon', 'salon_exit_door', 'town')).toBe(false);
    expect(isPortalPair('salon', 'salon_entry', 'town')).toBe(false);
    expect(isPortalPair('town', 'town_to_salon', 'salon')).toBe(false);
    expect(mapRegistration('town')!.portals.map((p) => p.id)).not.toContain('town_to_salon');
    // 有效角色读取退役地图也必须显式报错，不能回退到别的空档或默认地图
    const retiredView = appErrorOf(() => buildMapView(db, 'u1', 'c1', 'salon' as PlayMapId));
    expect(retiredView.code).toBe('MAP_NOT_FOUND');
    expect(retiredView.status).toBe(404);
    expect(auditMapRegistry()).toEqual([]);
  });
});

describe('按图投影、分开存储与读取隔离', () => {
  it('12 张图都只投影目标图字段，带受控核心资产和 learning 摘要', () => {
    const richBundle = (characterId: string): PlayBundleRoot => withRoomsBundle(characterId, (p) => {
      p.inventory.coins = 123;
      p.inventory.ownedItems = ['dress_pink', 'dress_blue'];
      p.inventory.presets = [{ id: 'preset_1', name: '日常', outfit: { dress: 'dress_pink' } }];
      p.progress.storyFlags = { 'home-geometry-v3': true };
      p.garden.plots[0] = { id: 0, flower: 'rose', stage: 2 };
      p.learning.skills = { 'math.add20': { independent: 4, hinted: 1, skipped: 0 } };
      p.learning.levels = { math: 2, english: 1 };
      p.learning.streaks = { math: 3 };
      p.learning.recent = [{ at: 10, skillId: 'math.add20', outcome: 'independent', label: 'add' }];
      p.learning.evidence = [{ instanceId: 'ev1', at: 10, activityId: 'sorting', skillId: 'math.add20', questionIds: ['q1'], firstAttempt: true, correctCount: 1, assisted: false }];
      p.album = [{
        photoId: 'p1',
        characterId,
        sceneId: 'home',
        createdAt: 1000,
        background: 'castle',
        expression: 'smile',
        pose: 'stand',
        look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: { dress: 'dress_pink' } },
        subjectName: '小莓',
        stickers: [],
        svg: '<svg><rect width="1" height="1"/></svg>',
        pngDataUrl: 'data:image/png;base64,AAAA',
      }];
    });
    db.tx(() => createCharacterRecordInTx(db, 'u1', 'c1', richBundle('c1'), NOW));
    db.tx(() => createCharacterRecordInTx(db, 'u1', 'c2', richBundle('c2'), NOW));

    for (const mapId of PLAY_MAP_IDS) {
      const { view, head, domainVersion } = buildMapView(db, 'u1', 'c2', mapId);
      expect(view.mapId, mapId).toBe(mapId);
      expect(view.characterId).toBe('c2');
      expect(head.version).toBe(1);
      expect(domainVersion).toBe(1);
      expect((view.profile as any).nickname).toBe('小莓');
      expect((view.inventory as any).coins).toBe(123);
      expect((view.inventory as any).ownedItems).toEqual(['dress_pink', 'dress_blue']);
      expect((view.progress as any).storyFlags).toEqual({ 'home-geometry-v3': true });

      // 所有图都有 learning 摘要；english 才带 recent / evidence 明细
      const learning = view.learning as Record<string, any>;
      expect(learning.characterId).toBe('c2');
      expect(learning.skills).toEqual({ 'math.add20': { independent: 4, hinted: 1, skipped: 0 } });
      expect(learning.levels).toEqual({ math: 2, english: 1 });
      expect(learning.streaks).toEqual({ math: 3 });
      if (mapId === 'english') {
        expect(learning.recent).toEqual([{ at: 10, skillId: 'math.add20', outcome: 'independent', label: 'add' }]);
        expect(learning.evidence).toEqual([{ instanceId: 'ev1', at: 10, activityId: 'sorting', skillId: 'math.add20', questionIds: ['q1'], firstAttempt: true, correctCount: 1, assisted: false }]);
      } else {
        expect(learning).not.toHaveProperty('recent');
        expect(learning).not.toHaveProperty('evidence');
      }

      if (mapId === 'home') {
        expect((view.rooms ?? []).map((r) => r.roomId)).toEqual(['c2:home']);
        expect((view.rooms ?? [])[0].furniture).toEqual([
          expect.objectContaining({ instanceId: 'f_home_bed' }),
        ]);
        expect(viewJson(view)).not.toContain('f_bakery_table');
        expect(view).not.toHaveProperty('garden');
        expect(view).not.toHaveProperty('album');
      } else if (mapId === 'bakery') {
        expect((view.rooms ?? []).map((r) => r.roomId)).toEqual(['c2:bakery']);
        expect((view.rooms ?? [])[0].furniture).toEqual([
          expect.objectContaining({ instanceId: 'f_bakery_table' }),
        ]);
        expect(viewJson(view)).not.toContain('f_home_bed');
        expect(view).not.toHaveProperty('garden');
        expect(view).not.toHaveProperty('album');
      } else if (mapId === 'garden') {
        expect((view.garden as any).plots[0]).toEqual({ id: 0, flower: 'rose', stage: 2 });
        expect(view).not.toHaveProperty('rooms');
        expect(view).not.toHaveProperty('album');
      } else if (mapId === 'album') {
        expect(view.album).toBeDefined();
        expect(view.album!.items).toHaveLength(1);
        expect(view.album!.items[0]).toMatchObject({ photoId: 'p1', characterId: 'c2', createdAt: 1000 });
        expect(view.album!.items[0]).not.toHaveProperty('svg');
        expect(view.album!.items[0]).not.toHaveProperty('pngDataUrl');
        expect(viewJson(view)).not.toContain('<svg');
        expect(viewJson(view)).not.toContain('data:image/png');
        expect(view).not.toHaveProperty('rooms');
        expect(view).not.toHaveProperty('garden');
      } else {
        expect(view).not.toHaveProperty('rooms');
        expect(view).not.toHaveProperty('garden');
        expect(view).not.toHaveProperty('album');
      }
    }

    // 第二个角色（c1）同样可读，且 core 域行用全局保留键 '*'
    const home = buildMapView(db, 'u1', 'c1', 'home').view;
    expect((home.rooms ?? [])[0].roomId).toBe('c1:home');
    expect((home.inventory as any).coins).toBe(123);
    expect(getDomainRow(db, 'u1', 'c1', 'core')!.map_id).toBe(PLAY_GLOBAL_DOMAIN_MAP);
  });

  it('home 与 bakery 分开存储，其他地图不保存个人资产副本', () => {
    seed('c1', (p) => {
      // 把默认 home 房间替换为 home + bakery 两个房间
      const base = p.rooms[0];
      p.rooms = [
        { ...structuredClone(base), roomId: 'c1:home', furniture: [{ instanceId: 'f_home', furnitureId: 'bed', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: 1 }] },
        { ...structuredClone(base), roomId: 'c1:bakery', furniture: [{ instanceId: 'f_bakery', furnitureId: 'table', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: 1 }] },
      ];
      p.inventory.coins = 55;
    });
    const rows = readDomainRows(db, 'u1', 'c1');
    const byKey = new Map(rows.map((row) => [row.domain_key, row]));
    const homeContent = JSON.parse(byKey.get('home')!.content_json) as { rooms: Array<{ roomId: string; furniture: Array<{ instanceId: string }> }> };
    const bakeryContent = JSON.parse(byKey.get('bakery')!.content_json) as { rooms: Array<{ roomId: string; furniture: Array<{ instanceId: string }> }> };
    expect(homeContent.rooms.map((r) => r.roomId)).toEqual(['c1:home']);
    expect(homeContent.rooms[0].furniture.map((f) => f.instanceId)).toEqual(['f_home']);
    expect(bakeryContent.rooms.map((r) => r.roomId)).toEqual(['c1:bakery']);
    expect(bakeryContent.rooms[0].furniture.map((f) => f.instanceId)).toEqual(['f_bakery']);
    for (const row of rows) {
      if (row.domain_key === 'core') continue;
      expect(row.content_json, row.domain_key).not.toContain('"coins"');
      expect(row.content_json, row.domain_key).not.toContain('"ownedItems"');
    }
    expect(byKey.get('core')!.content_json).toContain('"coins":55');
  });

  it('按需读取：不依赖整档镜像，损坏其他地图域不影响目标图', () => {
    seed('c1', (p) => {
      p.inventory.coins = 55;
    });
    // 整档镜像坏掉：地图投影与 loadBundle 仍从 character_domains 按需读取
    db.raw.prepare('UPDATE saves SET save_json = ? WHERE user_id = ? AND character_id = ?').run('{broken', 'u1', 'c1');
    const home = buildMapView(db, 'u1', 'c1', 'home');
    expect(home.view.mapId).toBe('home');
    const loaded = loadBundle(db, 'u1', 'c1');
    expect(loaded.profiles[0].profile.characterId).toBe('c1');
    expect(loaded.profiles[0].inventory.coins).toBe(55);

    // 删掉整档镜像也不影响投影
    db.raw.prepare('DELETE FROM saves WHERE user_id = ? AND character_id = ?').run('u1', 'c1');
    expect(buildMapView(db, 'u1', 'c1', 'home').view.mapId).toBe('home');

    // 损坏 garden 域：home 仍能读，garden 与全量读取安全报错
    seed('c2');
    db.raw.prepare("UPDATE character_domains SET content_json = '{not-json' WHERE user_id = ? AND character_id = ? AND domain_key = 'garden'").run('u1', 'c2');
    expect(buildMapView(db, 'u1', 'c2', 'home').view.mapId).toBe('home');
    expect(appErrorOf(() => buildMapView(db, 'u1', 'c2', 'garden')).code).toBe('TEMPORARY_UNAVAILABLE');
    expect(appErrorOf(() => readDomainRows(db, 'u1', 'c2')).code).toBe('TEMPORARY_UNAVAILABLE');
    // 相册页只读 head + album 域，不碰坏掉的 garden 域
    expect(albumPageFor(db, 'u1', 'c2', undefined, 20).page).toEqual({ items: [], total: 0, nextCursor: null });
    // 默认存档只有 home 房间时，bakery 域存在且是合法空列表（不是用 home 房间顶替）
    expect(buildMapView(db, 'u1', 'c2', 'bakery').view.rooms).toEqual([]);

    // 损坏 bakery 域：home 正常，bakery 报错
    seed('c3');
    db.raw.prepare("UPDATE character_domains SET content_json = '{not-json' WHERE user_id = ? AND character_id = ? AND domain_key = 'bakery'").run('u1', 'c3');
    expect(buildMapView(db, 'u1', 'c3', 'home').view.mapId).toBe('home');
    expect(appErrorOf(() => buildMapView(db, 'u1', 'c3', 'bakery')).code).toBe('TEMPORARY_UNAVAILABLE');

    // 账号/角色隔离
    expect(appErrorOf(() => buildMapView(db, 'u2', 'c1', 'home')).code).toBe('NOT_FOUND');
    expect(getDomainRow(db, 'u2', 'c1', 'core')).toBeUndefined();
    expect(readDomainRows(db, 'u2', 'c1')).toEqual([]);
    expect(appErrorOf(() => albumPageFor(db, 'u2', 'c1', undefined, 20)).code).toBe('NOT_FOUND');
  });

  it('读取隔离：albumPageFor 不读整档，缺相册域或相册行损坏安全报错', () => {
    seed('c1', (p) => {
      p.album = [{
        photoId: 'p1', characterId: 'c1', sceneId: 'home', createdAt: 1,
        background: 'castle', expression: 'smile', pose: 'stand',
        look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: {} }, subjectName: '小莓', stickers: [],
        svg: '<svg/>', pngDataUrl: 'data:image/png;base64,AAAA',
      }];
    });
    const page = albumPageFor(db, 'u1', 'c1', undefined, 20);
    expect(page.page.items).toEqual([expect.objectContaining({ photoId: 'p1' })]);
    expect(page.page.items[0]).not.toHaveProperty('svg');
    expect(page.page.items[0]).not.toHaveProperty('pngDataUrl');
    db.raw.prepare('UPDATE saves SET save_json = ? WHERE user_id = ? AND character_id = ?').run('not-json', 'u1', 'c1');
    expect(albumPageFor(db, 'u1', 'c1', undefined, 20).page.total).toBe(1);
    // 相册行哈希不符
    db.raw.prepare("UPDATE character_domains SET content_hash = ? WHERE user_id = ? AND character_id = ? AND domain_key = 'album'").run('0'.repeat(64), 'u1', 'c1');
    expect(appErrorOf(() => albumPageFor(db, 'u1', 'c1', undefined, 20)).code).toBe('TEMPORARY_UNAVAILABLE');
    // 缺失相册行
    seed('c2');
    db.raw.prepare("DELETE FROM character_domains WHERE user_id = ? AND character_id = ? AND domain_key = 'album'").run('u1', 'c2');
    expect(appErrorOf(() => albumPageFor(db, 'u1', 'c2', undefined, 20)).code).toBe('TEMPORARY_UNAVAILABLE');
    expect(appErrorOf(() => buildMapView(db, 'u1', 'c2', 'album')).code).toBe('TEMPORARY_UNAVAILABLE');
  });
});

describe('相册索引分页与错误游标', () => {
  it('20/21 条：默认 20 条一页，21 条两页；请求 21/50 条不重复不遗漏', () => {
    seed('c1', (p) => {
      Object.assign(p, structuredClone(albumBundle('c1', 21).profiles[0]));
    });
    const first = albumPageFor(db, 'u1', 'c1', undefined, undefined);
    expect(first.page.total).toBe(21);
    expect(first.page.items).toHaveLength(20);
    expect(first.page.nextCursor).not.toBeNull();
    const firstIds = first.page.items.map((x) => x.photoId);
    expect(firstIds[0]).toBe('p21');
    expect(firstIds[19]).toBe('p02');
    const second = albumPageFor(db, 'u1', 'c1', first.page.nextCursor, undefined);
    expect(second.page.total).toBe(21);
    expect(second.page.items.map((x) => x.photoId)).toEqual(['p01']);
    expect(second.page.nextCursor).toBeNull();
    const all = [...firstIds, ...second.page.items.map((x) => x.photoId)];
    expect(new Set(all).size).toBe(21);
    expect(all.sort()).toEqual(Array.from({ length: 21 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`).sort());

    const twentyOne = albumPageFor(db, 'u1', 'c1', undefined, 21);
    expect(twentyOne.page.items).toHaveLength(21);
    expect(twentyOne.page.nextCursor).toBeNull();
    const fiftyCap = albumPageFor(db, 'u1', 'c1', undefined, 50);
    expect(fiftyCap.page.items).toHaveLength(21);
    expect(fiftyCap.page.nextCursor).toBeNull();

    // 数字 20 条（边界）：20 条正好一页，游标为空
    seed('c20', (p) => {
      Object.assign(p, structuredClone(albumBundle('c20', 20).profiles[0]));
    });
    const exactlyTwenty = albumPageFor(db, 'u1', 'c20', undefined, undefined);
    expect(exactlyTwenty.page.items).toHaveLength(20);
    expect(exactlyTwenty.page.nextCursor).toBeNull();
    expect(exactlyTwenty.page.total).toBe(20);

    // 通过地图投影读相册同样分页、无历史图片正文
    const mapPage = buildMapView(db, 'u1', 'c1', 'album', { limit: 21 });
    expect(mapPage.view.album!.items).toHaveLength(21);
    expect(viewJson(mapPage.view)).not.toContain('<svg');
    expect(viewJson(mapPage.view)).not.toContain('data:image/png');
    expect(viewJson(mapPage.view)).not.toContain('"secret"');
  });

  it('50/51 条：最多 50 条一页，51 条下一页 1 条；51 被钳制为 50', () => {
    seed('c1', (p) => {
      Object.assign(p, structuredClone(albumBundle('c1', 51).profiles[0]));
    });
    const first = albumPageFor(db, 'u1', 'c1', undefined, 50);
    expect(first.page.total).toBe(51);
    expect(first.page.items).toHaveLength(50);
    expect(first.page.nextCursor).not.toBeNull();
    const second = albumPageFor(db, 'u1', 'c1', first.page.nextCursor, 50);
    expect(second.page.items.map((x) => x.photoId)).toEqual(['p01']);
    expect(second.page.nextCursor).toBeNull();
    expect(new Set([...first.page.items, ...second.page.items].map((x) => x.photoId)).size).toBe(51);

    const clamped = albumPageFor(db, 'u1', 'c1', undefined, 51);
    expect(clamped.page.items).toHaveLength(50);
    expect(clamped.page.nextCursor).not.toBeNull();
    expect(pageAlbumIndex(albumIndexOf(albumBundle('c1', 51).profiles[0].album), undefined, 51).items).toHaveLength(50);

    // 默认 20 条翻页：20 + 20 + 11
    const p1 = albumPageFor(db, 'u1', 'c1', undefined, undefined);
    const p2 = albumPageFor(db, 'u1', 'c1', p1.page.nextCursor, undefined);
    const p3 = albumPageFor(db, 'u1', 'c1', p2.page.nextCursor, undefined);
    expect([p1.page.items.length, p2.page.items.length, p3.page.items.length]).toEqual([20, 20, 11]);
    expect(p3.page.nextCursor).toBeNull();
    const ids = [...p1.page.items, ...p2.page.items, ...p3.page.items].map((x) => x.photoId);
    expect(new Set(ids).size).toBe(51);
  });

  it('同一时间的照片用 photoId 稳定排序；错误游标安全报错而不是返回第一页', () => {
    const album = [
      { photoId: 'a', createdAt: 5 },
      { photoId: 'b', createdAt: 5 },
      { photoId: 'c', createdAt: 5 },
      { photoId: 'd', createdAt: 9 },
    ];
    const page = pageAlbumIndex(album, undefined, 2);
    expect(page.items.map((x) => x.photoId)).toEqual(['d', 'c']);
    const next = pageAlbumIndex(album, page.nextCursor, 2);
    expect(next.items.map((x) => x.photoId)).toEqual(['b', 'a']);
    expect(next.nextCursor).toBeNull();

    seed('c1');
    for (const bad of ['not-base64-json', Buffer.from(JSON.stringify(['x'])).toString('base64url'), Buffer.from(JSON.stringify([1, 2])).toString('base64url')]) {
      expect(decodeAlbumCursor(bad)).toBeNull();
      const err = appErrorOf(() => albumPageFor(db, 'u1', 'c1', bad, 20));
      expect(err.code).toBe('VALIDATION_FAILED');
      expect(err.status).toBe(400);
      const mapErr = appErrorOf(() => buildMapView(db, 'u1', 'c1', 'album', { cursor: bad }));
      expect(mapErr.code).toBe('VALIDATION_FAILED');
      const viewErr = appErrorOf(() => buildPlayView(makeBundle('c1') as PlayBundleRoot, 'album', { cursor: bad }));
      expect(viewErr.code).toBe('VALIDATION_FAILED');
      // 纯函数页不把坏游标当成第一页
      const safePage = pageAlbumIndex(album, bad, 20);
      expect(safePage.items).toEqual([]);
      expect(safePage.nextCursor).toBeNull();
      expect(safePage.total).toBe(4);
    }
    // 指向末尾之后的合法游标返回空页，不重复最后一条
    const afterEnd = encodeAlbumCursor({ photoId: 'a', createdAt: 1 } as any);
    const endPage = pageAlbumIndex(album, afterEnd, 20);
    expect(endPage.items).toEqual([]);
    expect(endPage.nextCursor).toBeNull();
    expect(decodeAlbumCursor(afterEnd)).toEqual({ photoId: 'a', createdAt: 1 });
  });
});

describe('变更 delta 遵守同一投影规则', () => {
  it('只给当前目标图字段，learning 摘要受控，album 不带历史图片', () => {
    const bundle = withRoomsBundle('c1', (p) => {
      p.learning.skills = { 'math.add20': { independent: 4, hinted: 1, skipped: 0 } };
      p.learning.levels = { math: 2, english: 1 };
      p.learning.streaks = { math: 3 };
      p.learning.recent = [{ at: 10, skillId: 'math.add20', outcome: 'independent', label: 'add' }];
      p.learning.evidence = [{ instanceId: 'ev1', at: 10, activityId: 'sorting', skillId: 'math.add20', questionIds: ['q1'], firstAttempt: true, correctCount: 1, assisted: false }];
      p.album = [{
        photoId: 'p1', characterId: 'c1', sceneId: 'home', createdAt: 1000,
        background: 'castle', expression: 'smile', pose: 'stand',
        look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: {} }, subjectName: '小莓', stickers: [],
        svg: '<svg><rect width="1" height="1"/></svg>', pngDataUrl: 'data:image/png;base64,AAAA',
      }];
    });

    const coreDelta = buildDomainDeltaView(bundle, 'core', 'home');
    expect(coreDelta).toMatchObject({ characterId: 'c1', mapId: 'home' });
    expect((coreDelta.inventory as any).coins).toBe(25);
    expect(coreDelta).not.toHaveProperty('rooms');
    expect(coreDelta).not.toHaveProperty('garden');
    expect(coreDelta).not.toHaveProperty('album');
    expect(coreDelta.learning).toMatchObject({ characterId: 'c1', levels: { math: 2, english: 1 } });
    expect(coreDelta.learning).not.toHaveProperty('recent');
    expect(coreDelta.learning).not.toHaveProperty('evidence');

    const homeDelta = buildDomainDeltaView(bundle, 'home', 'home');
    expect((homeDelta.rooms ?? []).map((r) => r.roomId)).toEqual(['c1:home']);
    expect(JSON.stringify(homeDelta)).not.toContain('f_bakery_table');
    expect(homeDelta).not.toHaveProperty('inventory');
    expect(homeDelta).not.toHaveProperty('garden');
    const homeOnTown = buildDomainDeltaView(bundle, 'home', 'town');
    expect(homeOnTown).not.toHaveProperty('rooms');

    const bakeryDelta = buildDomainDeltaView(bundle, 'bakery', 'bakery');
    expect((bakeryDelta.rooms ?? []).map((r) => r.roomId)).toEqual(['c1:bakery']);
    expect(JSON.stringify(bakeryDelta)).not.toContain('f_home_bed');
    const bakeryOnHome = buildDomainDeltaView(bundle, 'bakery', 'home');
    expect(bakeryOnHome).not.toHaveProperty('rooms');

    const gardenDelta = buildDomainDeltaView(bundle, 'garden', 'garden');
    expect(gardenDelta.garden).toMatchObject({ characterId: 'c1' });
    expect(buildDomainDeltaView(bundle, 'garden', 'home')).not.toHaveProperty('garden');

    const englishOnHome = buildDomainDeltaView(bundle, 'english', 'home');
    expect(englishOnHome.learning).toMatchObject({ levels: { math: 2, english: 1 } });
    expect(englishOnHome.learning).not.toHaveProperty('evidence');
    const englishOnEnglish = buildDomainDeltaView(bundle, 'english', 'english');
    expect(englishOnEnglish.learning).toHaveProperty('evidence');

    const albumDelta = buildDomainDeltaView(bundle, 'album', 'home');
    expect((albumDelta.album as any).items).toHaveLength(1);
    expect(JSON.stringify(albumDelta)).not.toContain('<svg');
    expect(JSON.stringify(albumDelta)).not.toContain('data:image/png');

    const marketDelta = buildDomainDeltaView(bundle, 'supermarket', 'home');
    expect(marketDelta.mapId).toBe('home');
    expect(marketDelta).not.toHaveProperty('rooms');
  });
});

describe('mergeDomainsToBundle、个人资产与域版本', () => {
  it('split → merge 不丢数据：home/bakery 房间、花园、学习、核心资产和信封元数据都保留', () => {
    const bundle = withRoomsBundle('c1', (p) => {
      p.inventory.coins = 88;
      p.inventory.ownedItems = ['dress_pink', 'dress_blue'];
      p.inventory.presets = [{ id: 'preset_1', name: '日常', outfit: { dress: 'dress_pink' } }];
      p.inventory.physical = {
        revision: 1, bags: [], stacks: [], hands: { left_hand: null, right_hand: null, twoHandTool: null },
        backBagId: null, completedHomeRecipes: [], selectedRecipeKey: 'cake', firstUseGuidesDone: [], deliveries: [],
      };
      p.progress.storyFlags = { 'home-geometry-v3': true };
      p.npcs.friendship = { claire: 4 };
      p.quests = [{ questId: 'q1', characterId: 'c1', templateId: 't1', kind: 'story', title: 'Q', scene: 'home', npc: 'claire', params: {}, seed: 1, stepIndex: 0, stepState: { done: [], flag: false }, cooked: [], status: 'active', createdAt: 1 }];
      p.garden.plots[0] = { id: 0, flower: 'rose', stage: 2 };
      p.garden.bouquets = 1;
      p.learning.skills = { 'math.add20': { independent: 4, hinted: 1, skipped: 0 } };
      p.learning.levels = { math: 2, english: 1 };
      p.learning.streaks = { math: 3 };
      p.learning.recent = [{ at: 10, skillId: 'math.add20', outcome: 'independent', label: 'add' }];
      p.learning.evidence = [{ instanceId: 'ev1', at: 10, activityId: 'sorting', skillId: 'math.add20', questionIds: ['q1'], firstAttempt: true, correctCount: 1, assisted: false }];
    });
    const slices = splitBundleToDomains(bundle);
    const rows = rowsOfSlices(slices);
    const merged = mergeDomainsToBundle('c1', rows, {
      exportedAt: bundle.exportedAt,
      contentVersion: bundle.app?.contentVersion,
      appSchemaVersion: bundle.app?.schemaVersion,
    });
    expect(merged).toEqual(bundle);
    const rooms = merged.profiles[0].rooms as Array<{ roomId: string }>;
    expect(rooms.map((r) => r.roomId)).toEqual(['c1:home', 'c1:bakery']);
    expect(merged.profiles[0].inventory.coins).toBe(88);
    expect(merged.profiles[0].inventory.ownedItems).toEqual(['dress_pink', 'dress_blue']);
    expect(merged.profiles[0].inventory.physical.selectedRecipeKey).toBe('cake');
    expect(merged.profiles[0].garden.bouquets).toBe(1);
    expect(merged.profiles[0].learning.levels).toEqual({ math: 2, english: 1 });

    // 不传 meta 时从 core 域内的信封元数据恢复
    const mergedNoMeta = mergeDomainsToBundle('c1', rows);
    expect(mergedNoMeta).toEqual(bundle);

    // 投影里的个人资产与合并后的核心一致
    const view = buildPlayView(merged, 'home');
    expect((view.inventory as any).coins).toBe(88);
    expect((view.inventory as any).ownedItems).toEqual(['dress_pink', 'dress_blue']);
    expect((view.rooms ?? []).map((r) => r.roomId)).toEqual(['c1:home']);
  });

  it('坏行、缺域、格式/哈希不符都安全报错，绝不静默归零', () => {
    const bundle = withRoomsBundle('c1');
    const rows = rowsOfSlices(splitBundleToDomains(bundle));
    const cloneRows = (): DomainRow[] => rows.map((row) => ({ ...row }));

    // 缺任一持久域
    for (const missing of ['core', 'home', 'bakery', 'garden', 'english', 'album', 'supermarket'] as const) {
      const partial = cloneRows().filter((row) => row.domain_key !== missing);
      const err = appErrorOf(() => mergeDomainsToBundle('c1', partial));
      expect(err.code, missing).toBe('TEMPORARY_UNAVAILABLE');
    }
    // 坏 JSON / 哈希不符 / 格式版本不符 / 重复域 / 不属于该角色
    const badJson = cloneRows();
    badJson.find((r) => r.domain_key === 'core')!.content_json = '{bad';
    expect(appErrorOf(() => mergeDomainsToBundle('c1', badJson)).code).toBe('TEMPORARY_UNAVAILABLE');

    const badHash = cloneRows();
    badHash.find((r) => r.domain_key === 'home')!.content_hash = 'f'.repeat(64);
    expect(appErrorOf(() => mergeDomainsToBundle('c1', badHash)).code).toBe('TEMPORARY_UNAVAILABLE');

    const badFormat = cloneRows();
    badFormat.find((r) => r.domain_key === 'garden')!.format_version = 2;
    expect(appErrorOf(() => mergeDomainsToBundle('c1', badFormat)).code).toBe('TEMPORARY_UNAVAILABLE');

    const duplicate = [...cloneRows(), { ...cloneRows().find((r) => r.domain_key === 'core')! }];
    expect(appErrorOf(() => mergeDomainsToBundle('c1', duplicate)).code).toBe('TEMPORARY_UNAVAILABLE');

    // 哈希正确但内容形状损坏（core 缺 inventory）也不能归零放行
    const shapeBad = cloneRows();
    const coreRow = shapeBad.find((r) => r.domain_key === 'core')!;
    coreRow.content_json = JSON.stringify({ profile: { characterId: 'c1' }, progress: {}, pet: {}, npcs: {}, quests: [], settings: {} });
    coreRow.content_hash = hashOf(coreRow.content_json);
    expect(appErrorOf(() => mergeDomainsToBundle('c1', shapeBad)).code).toBe('TEMPORARY_UNAVAILABLE');

    // 角色 ID 不一致
    expect(appErrorOf(() => mergeDomainsToBundle('c2', cloneRows())).code).toBe('TEMPORARY_UNAVAILABLE');
    // 房间错放到别的域/别的角色
    const wrongRoom = cloneRows();
    const homeRow = wrongRoom.find((r) => r.domain_key === 'home')!;
    const homeContent = JSON.parse(homeRow.content_json);
    homeContent.rooms.push(structuredClone(JSON.parse(wrongRoom.find((r) => r.domain_key === 'bakery')!.content_json).rooms[0]));
    homeRow.content_json = JSON.stringify(homeContent);
    homeRow.content_hash = hashOf(homeRow.content_json);
    expect(appErrorOf(() => mergeDomainsToBundle('c1', wrongRoom)).code).toBe('TEMPORARY_UNAVAILABLE');
  });

  it('写入只触碰变更域：未变域的版本、哈希、更新时间保持原样', () => {
    seed('c1', (p) => {
      const base = p.rooms[0];
      p.rooms = [
        {
          ...structuredClone(base),
          roomId: 'c1:home',
          furniture: [{ instanceId: 'f_home', furnitureId: 'bed', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: 1 }],
        },
        {
          ...structuredClone(base),
          roomId: 'c1:bakery',
          furniture: [{ instanceId: 'f_bakery', furnitureId: 'table', x: 1, y: 1, rotation: 0, z: 0, state: {}, placedAt: 1 }],
        },
      ];
    });
    const before = new Map(readDomainRows(db, 'u1', 'c1').map((row) => [row.domain_key, { ...row }]));

    const bundle2 = makeBundle('c1') as PlayBundleRoot;
    // 用当前磁盘域内容重建完整正文（保留 home/bakery 两间房）
    const current = mergeDomainsToBundle('c1', readDomainRows(db, 'u1', 'c1'));
    bundle2.profiles[0] = structuredClone(current.profiles[0]);
    bundle2.profiles[0].inventory.coins = 77;
    db.tx(() => {
      writeCharacterBundleInTx(db, 'u1', 'c1', bundle2, { version: 2, dataEpoch: 1, nowIso: LATER });
    });
    expect(readHead(db, 'u1', 'c1')).toMatchObject({ version: 2, data_epoch: 1, map_id: 'home' });
    const after2 = new Map(readDomainRows(db, 'u1', 'c1').map((row) => [row.domain_key, { ...row }]));
    expect(after2.get('core')!.domain_version).toBe(2);
    expect(after2.get('core')!.last_changed_version).toBe(2);
    expect(after2.get('core')!.updated_at).toBe(LATER);
    expect(JSON.parse(after2.get('core')!.content_json).inventory.coins).toBe(77);
    for (const row of readDomainRows(db, 'u1', 'c1')) {
      if (row.domain_key === 'core') continue;
      const prev = before.get(row.domain_key)!;
      expect(row.domain_version, row.domain_key).toBe(prev.domain_version);
      expect(row.last_changed_version, row.domain_key).toBe(prev.last_changed_version);
      expect(row.content_hash, row.domain_key).toBe(prev.content_hash);
      expect(row.updated_at, row.domain_key).toBe(prev.updated_at);
    }

    // 只改 bakery 房间：只有 bakery 域变化，core/home 不动
    const bundle3 = structuredClone(bundle2);
    const bakeryRoom = (bundle3.profiles[0].rooms as any[]).find((r) => r.roomId === 'c1:bakery');
    bakeryRoom.furniture[0].x = 5;
    db.tx(() => {
      writeCharacterBundleInTx(db, 'u1', 'c1', bundle3, { version: 3, dataEpoch: 1, nowIso: '2026-01-03T00:00:00.000Z' });
    });
    const after3 = new Map(readDomainRows(db, 'u1', 'c1').map((row) => [row.domain_key, { ...row }]));
    expect(after3.get('bakery')!.domain_version).toBe(2);
    expect(after3.get('bakery')!.last_changed_version).toBe(3);
    expect(after3.get('core')!.domain_version).toBe(2);
    expect(after3.get('core')!.content_hash).toBe(after2.get('core')!.content_hash);
    expect(after3.get('home')!.domain_version).toBe(1);
    expect(after3.get('home')!.content_hash).toBe(before.get('home')!.content_hash);
    expect((buildMapView(db, 'u1', 'c1', 'bakery').view.rooms ?? [])[0].roomId).toBe('c1:bakery');
    expect((buildMapView(db, 'u1', 'c1', 'home').view.rooms ?? [])[0].roomId).toBe('c1:home');
  });
});

describe('严格校验与损坏数据保护', () => {
  it('角色 ID、版本、代次、地图与存档格式严格校验', () => {
    const bundle = makeBundle('c1') as PlayBundleRoot;
    seed('c1');

    // 重复建角
    expect(appErrorOf(() => db.tx(() => createCharacterRecordInTx(db, 'u1', 'c1', bundle, NOW))).code).toBe('CHARACTER_ALREADY_EXISTS');
    // 非法角色 ID
    expect(appErrorOf(() => createCharacterRecordInTx(db, 'u1', 'bad id!', makeBundle('c1') as PlayBundleRoot, NOW)).code).toBe('VALIDATION_FAILED');
    expect(appErrorOf(() => requireActiveHead(db, 'u1', 'bad id!')).code).toBe('NOT_FOUND');

    // 版本必须递增且为安全整数
    const next = makeBundle('c1') as PlayBundleRoot;
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', next, { version: 1, dataEpoch: 1 })).code).toBe('VERSION_CONFLICT');
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', next, { version: 0, dataEpoch: 1 })).code).toBe('VALIDATION_FAILED');
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', next, { version: 1.5, dataEpoch: 1 })).code).toBe('VALIDATION_FAILED');
    // 数据代次过期
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', next, { version: 2, dataEpoch: 9 })).code).toBe('DATA_EPOCH_STALE');
    // 非法地图
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', next, { version: 2, dataEpoch: 1, mapId: 'nowhere' as PlayMapId })).code).toBe('MAP_NOT_FOUND');
    // 存档格式、版本、角色 id 对不上
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', { ...structuredClone(next), format: 'other' }, { version: 2, dataEpoch: 1 })).code).toBe('INVALID_SAVE');
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', { ...structuredClone(next), formatVersion: 99 }, { version: 2, dataEpoch: 1 })).code).toBe('SAVE_TOO_NEW');
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', { ...structuredClone(next), profiles: [makeBundle('c2').profiles[0]] }, { version: 2, dataEpoch: 1 })).code).toBe('INVALID_SAVE');
    const wrongNested = makeBundle('c1');
    wrongNested.profiles[0].inventory.characterId = 'c9';
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', wrongNested as PlayBundleRoot, { version: 2, dataEpoch: 1 })).code).toBe('INVALID_SAVE');
    const wrongRoom = makeBundle('c1');
    wrongRoom.profiles[0].rooms[0].roomId = 'c9:home';
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', wrongRoom as PlayBundleRoot, { version: 2, dataEpoch: 1 })).code).toBe('INVALID_SAVE');
    // 镜像/头部没有被失败写入改动
    expect(readHead(db, 'u1', 'c1')!.version).toBe(1);
    expect(readSaveMirror(db, 'u1', 'c1')!.server_revision).toBe(1);
    // 新建已存在角色（created 标记）
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c1', next, { version: 1, dataEpoch: 1, created: true })).code).toBe('CHARACTER_ALREADY_EXISTS');

    // opts.mapId 为服务端权威，不被来包 profile.lastScene 覆盖
    const moved = structuredClone(next);
    moved.profiles[0].profile.lastScene = 'home';
    const head = db.tx(() => writeCharacterBundleInTx(db, 'u1', 'c1', moved, { version: 2, dataEpoch: 1, mapId: 'town', nowIso: LATER }));
    expect(head.map_id).toBe('town');
    expect(head.version).toBe(2);
  });

  it('交易/镜像写入与读取缺失状态安全报错，不自动升级或构造空档', () => {
    const bundle = makeBundle('c1') as PlayBundleRoot;
    seed('c1');
    const next = structuredClone(bundle);
    next.profiles[0].inventory.coins = 99;
    db.tx(() => mirrorExternalBundleWriteInTx(db, 'u1', 'c1', next, 2, LATER));
    expect(readHead(db, 'u1', 'c1')).toMatchObject({ version: 2, data_epoch: 1 });
    expect(JSON.parse(getDomainRow(db, 'u1', 'c1', 'core')!.content_json).inventory.coins).toBe(99);
    expect(readSaveMirror(db, 'u1', 'c1')!.server_revision).toBe(2);
    // 镜像版本不能倒退/重复
    expect(appErrorOf(() => mirrorExternalBundleWriteInTx(db, 'u1', 'c1', next, 2, LATER)).code).toBe('VERSION_CONFLICT');
    expect(appErrorOf(() => mirrorExternalBundleWriteInTx(db, 'u1', 'c1', next, 1, LATER)).code).toBe('VERSION_CONFLICT');

    // 旧服务端留下的仅 saves 行（没有 head/域）不能直接写或读成新档
    db.raw.prepare(
      `INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at)
       VALUES (?, ?, 1, 2, 'old', ?, '{}', 10, ?, ?, NULL)`,
    ).run('u1', 'legacy', JSON.stringify(makeBundle('legacy')), NOW, NOW);
    expect(appErrorOf(() => loadBundle(db, 'u1', 'legacy')).code).toBe('DATA_EPOCH_STALE');
    expect(appErrorOf(() => mirrorExternalBundleWriteInTx(db, 'u1', 'legacy', makeBundle('legacy') as PlayBundleRoot, 2, LATER)).code).toBe('DATA_EPOCH_STALE');
    // 镜像写入失败不留下空档或头部
    expect(readHead(db, 'u1', 'legacy')).toBeUndefined();
    expect(getDomainRow(db, 'u1', 'legacy', 'core')).toBeUndefined();

    // 损坏的整档 JSON / 角色不匹配的镜像正文不影响 loadBundle 域重组；缺失镜像元数据仍安全报错
    db.raw.prepare('UPDATE saves SET save_json = ? WHERE user_id = ? AND character_id = ?').run('{broken', 'u1', 'c1');
    expect(loadBundle(db, 'u1', 'c1').profiles[0].profile.characterId).toBe('c1');
    db.raw.prepare('UPDATE saves SET save_json = ? WHERE user_id = ? AND character_id = ?').run(JSON.stringify(makeBundle('c9')), 'u1', 'c1');
    expect(loadBundle(db, 'u1', 'c1').profiles[0].profile.characterId).toBe('c1');
    db.raw.prepare('DELETE FROM saves WHERE user_id = ? AND character_id = ?').run('u1', 'c1');
    expect(appErrorOf(() => loadBundle(db, 'u1', 'c1')).code).toBe('TEMPORARY_UNAVAILABLE');
    // 但域投影仍可用（服务端字符域才是权威读取源）
    expect(buildMapView(db, 'u1', 'c1', 'home').view.mapId).toBe('home');

    // 损坏 head（map_id 非法）安全报错
    seed('c2');
    db.raw.prepare('UPDATE character_heads SET map_id = ? WHERE user_id = ? AND character_id = ?').run('nowhere', 'u1', 'c2');
    expect(appErrorOf(() => requireActiveHead(db, 'u1', 'c2')).code).toBe('TEMPORARY_UNAVAILABLE');
    expect(appErrorOf(() => buildMapView(db, 'u1', 'c2', 'home')).code).toBe('TEMPORARY_UNAVAILABLE');

    // 域格式版本不符安全报错
    seed('c3');
    db.raw.prepare("UPDATE character_domains SET format_version = 2 WHERE user_id = ? AND character_id = ? AND domain_key = 'core'").run('u1', 'c3');
    expect(appErrorOf(() => buildMapView(db, 'u1', 'c3', 'home')).code).toBe('TEMPORARY_UNAVAILABLE');
    expect(appErrorOf(() => readDomainRows(db, 'u1', 'c3')).code).toBe('TEMPORARY_UNAVAILABLE');

    // 写入时已有角色的域缺失也不能悄悄补齐（整笔事务回滚，不留下更新后的 head/镜像）
    seed('c4');
    db.raw.prepare("DELETE FROM character_domains WHERE user_id = ? AND character_id = ? AND domain_key = 'garden'").run('u1', 'c4');
    const c4 = makeBundle('c4') as PlayBundleRoot;
    expect(appErrorOf(() => db.tx(() => writeCharacterBundleInTx(db, 'u1', 'c4', c4, { version: 2, dataEpoch: 1 }))).code).toBe('TEMPORARY_UNAVAILABLE');
    expect(readHead(db, 'u1', 'c4')!.version).toBe(1);
    expect(readSaveMirror(db, 'u1', 'c4')!.server_revision).toBe(1);
    expect(getDomainRow(db, 'u1', 'c4', 'garden')).toBeUndefined();
    expect(readDomainRows(db, 'u1', 'c4')).toHaveLength(PLAY_DOMAIN_KEYS.length - 1);
  });
});
