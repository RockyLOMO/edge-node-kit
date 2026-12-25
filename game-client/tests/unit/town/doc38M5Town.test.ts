import { describe, expect, it } from 'vitest';
import {
  TOWN_BUILDINGS,
  TOWN_CAMERA_VIEW_H,
  TOWN_DEFAULT_SPAWN,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  buildTownNavGrid,
  townBuildingById,
} from '../../../src/core/scene/town/townSceneDef';
import { findPath } from '../../../src/core/home/roomNav';
import { ROOM_H } from '../../../src/core/home/room';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { ALL_HUMAN_BODY_PROFILES, humanPresetLook } from '../../../src/core/actor/humanLooks';
import { townFacadeArt } from '../../../src/renderers/town/townFacades';
import { townGroundMarkup } from '../../../src/renderers/town/townGround';
import { loadContent } from '../../helpers';
import { findPairedPortal } from '../../../src/core/scene/mapRegistry';

import { MARKET_PORTAL_POINTS } from '../../../src/core/scene/supermarket/marketLayout';

const content = loadContent();

describe('Doc 38 M5 / 41 号 V3：二维小镇与小屋同尺度，建筑体量与成对门户同源', () => {
  it('与秘密小屋同一镜头垂直尺度；世界为 6600×5000（43 号扩建，原 4200×3500 的坐标原样保留）；没有已移除的 album 建筑', () => {
    expect(TOWN_CAMERA_VIEW_H).toBe(ROOM_H);
    expect(TOWN_WORLD_W).toBe(6600);
    expect(TOWN_WORLD_H).toBe(5000);
    // 26 栋：原 15 栋 + 43 号新增 10 栋住宅 + 48 号新增公交公司（48 号 §3.1；原 25 栋一栋不删不缩）
    expect(TOWN_BUILDINGS).toHaveLength(26);
    expect(townBuildingById('album')).toBeUndefined();
  });

  it('超市 > 银行 > 小屋的体量由立面尺寸成立；成对门户的门前落点与建筑门 100% 同源', () => {
    const market = townBuildingById('supermarket')!;
    const bank = townBuildingById('bank')!;
    const home = townBuildingById('home')!;
    expect(market.width).toBeGreaterThan(bank.width);
    expect(bank.width).toBeGreaterThan(home.width);
    expect(market.width * market.height).toBeGreaterThan(home.width * home.height * 2);

    const door = (b: typeof home) => ({ x: b.door.x, y: b.doorY });
    expect(findPairedPortal('town', 'town_to_home')?.approach).toEqual(door(home));
    expect(findPairedPortal('town', 'town_to_supermarket_entry')?.approach).toEqual(door(market));
    expect(findPairedPortal('town', 'town_to_supermarket_exit')?.approach).toEqual({ x: market.exitDoorX, y: market.exitDoorY });
    expect(findPairedPortal('town', 'town_to_bank')?.approach).toEqual(door(bank));
    // 进入超市 / 银行的落点在门内，与场景自己的入口站位是同一个点
    //（超市入口站位 57 号 R6 起绑实体注册表 supermarket:entrance_door 的 approach 锚点 = MARKET_SCENE_DEF 的 approachAnchor，
    //  不再是 entranceSpawn 再往门里 16；和进店落点 SUPERMARKET_ENTRY_ARRIVAL 同一点，银行入口一直如此）
    const marketPortal = findPairedPortal('supermarket', 'market_entry_door');
    expect(marketPortal?.approach).toEqual(MARKET_PORTAL_POINTS.entrance.approach);
    expect(marketPortal?.arrival.point).toEqual(MARKET_PORTAL_POINTS.entrance.approach);
    expect(marketPortal!.approach.y).toBeGreaterThan(MARKET_PORTAL_POINTS.entrance.wall.y);
    expect(findPairedPortal('bank', 'bank_entry_door')?.approach).toEqual({ x: 180, y: 274 });

    // 真实世界用的是参数化临街立面：每栋楼都有墙体、门和固定在墙面上的招牌
    for (const b of TOWN_BUILDINGS) {
      const art = townFacadeArt(b);
      expect(art.markup, `${b.id} facade`).toContain('twf-wall');
      expect(art.markup, `${b.id} sign`).toContain(`data-sign="${b.id}"`);
      expect(art.markup, `${b.id} door`).toContain('twf-door');
    }
    expect(townGroundMarkup().markup).toContain(`width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H}"`);
  });

  it('全部建筑门与超市出口都可达；19 位实名居民的外观覆盖全部 6 种人体体型', () => {
    const profiles = new Set(RESIDENT_SCHEDULES.map((s) => humanPresetLook(content, `npc:${s.npcId}`)?.bodyProfile));
    for (const p of ALL_HUMAN_BODY_PROFILES) expect(profiles.has(p), `body profile ${p}`).toBe(true);
    const grid = buildTownNavGrid();
    for (const b of TOWN_BUILDINGS) {
      expect(findPath(grid, TOWN_DEFAULT_SPAWN, { x: b.door.x, y: b.doorY }).length, `path to ${b.id}`).toBeGreaterThan(0);
      if (b.exitDoorX && b.exitDoorY) {
        expect(findPath(grid, TOWN_DEFAULT_SPAWN, { x: b.exitDoorX, y: b.exitDoorY }).length).toBeGreaterThan(0);
      }
    }
  });
});
