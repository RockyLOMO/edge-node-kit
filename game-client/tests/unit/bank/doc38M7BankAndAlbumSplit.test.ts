import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadContent, freshSave } from '../../helpers';
import {
  BANK_ANCHORS,
  BANK_WORLD_H,
  BANK_WORLD_W,
  BANK_ZONES,
  buildBankNavGrid,
} from '../../../src/core/scene/bank/bankSceneDef';
import { findPath } from '../../../src/core/home/roomNav';
import { renderBankBackgroundSVG, renderBankCountersFrontSVG } from '../../../src/renderers/bank/bankScene';
import {
  BANK_ENTRY_ARRIVAL,
  clearPortalTransition,
  consumePortalArrival,
  preparePortalTransition,
} from '../../../src/core/scene/mapRegistry';
import { PHONE_APPS } from '../../../src/activities/phone/starPhone';
import { BUILT_IN_HOME_OBJECT_MAP } from '../../../src/core/home/homeObjects';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { applyAction } from '../../../src/core/rules';
import { deriveRecipeShoppingList, physicalOfSave } from '../../../src/core/inventory/inventory';
import { HOME_DISHES } from '../../../src/core/inventory/shopCatalog';

const content = loadContent();

describe('Doc 38 M7 + M7b: 星光银行同尺度升级 + 图鉴拆分手机 9 宫格与小屋实体居民手册', () => {
  it('M7 (T29): 星光银行采用与小屋同尺度 1620×360、复用 M4 设施与柜台前景层、成对门户双向一致', () => {
    expect(BANK_WORLD_W).toBe(1620);
    expect(BANK_WORLD_H).toBe(360);
    expect(BANK_ZONES).toHaveLength(5);

    const bgSvg = renderBankBackgroundSVG('B04', 2);
    expect(bgSvg).toContain('bank.fixture.door');
    expect(bgSvg).toContain('bank.fixture.ticket_kiosk');
    expect(bgSvg).toContain('bank.fixture.led_display');
    expect(bgSvg).toContain('bank.fixture.waiting_bench');
    expect(bgSvg).toContain('bank.fixture.vault_decor');
    expect(bgSvg).toContain('B04 → #2');

    const frontSvg = renderBankCountersFrontSVG(2);
    expect(frontSvg).toContain('bank.fixture.teller_counter');
    expect(frontSvg).toContain('WINDOW 1');
    expect(frontSvg).toContain('WINDOW 2');

    // 入口进银行 & 出口回小镇双向成对门户
    clearPortalTransition();
    const enter = preparePortalTransition('char_bank_1', 'town', 'town_to_bank');
    expect(enter?.targetMapId).toBe('bank');
    expect(enter?.point).toEqual(BANK_ENTRY_ARRIVAL.point);
    const consumedEnter = consumePortalArrival('char_bank_1', 'bank');
    expect(consumedEnter?.point).toEqual(BANK_ENTRY_ARRIVAL.point);

    const exit = preparePortalTransition('char_bank_1', 'bank', 'bank_exit_door');
    expect(exit?.targetMapId).toBe('town');
    expect(exit?.targetPortalId).toBe('town_to_bank');

    // A* 寻路可从入口直达出口且绕开取号机障碍
    const grid = buildBankNavGrid();
    const p = findPath(
      grid,
      { x: BANK_ANCHORS.entranceDoor.approachX, y: BANK_ANCHORS.entranceDoor.approachY },
      { x: BANK_ANCHORS.exitDoor.approachX, y: BANK_ANCHORS.exitDoor.approachY },
    );
    expect(p.length).toBeGreaterThanOrEqual(1);
    expect(Math.round(p[p.length - 1].x)).toBe(BANK_ANCHORS.exitDoor.approachX);
  });

  it('M7b (T52–T60): 星光手机升级为真实应用（儿童频道为占位），零传送审计覆盖手机与居民手册', () => {
    expect(PHONE_APPS).toHaveLength(10);
    expect(PHONE_APPS.map((a) => a.id)).toEqual([
      'messages',
      'contacts',
      'wishes',
      'weather',
      'stickers',
      'photos',
      'recipes',
      'kidsTv',
      'camera',
      'browser',
    ]);
    expect(PHONE_APPS.filter((a) => a.placeholder).map((a) => a.id)).toEqual(['kidsTv', 'browser']);

    const phoneSrc = readFileSync(resolve(process.cwd(), 'src/activities/phone/starPhone.ts'), 'utf8');
    expect(phoneSrc).toContain('createPhoneCameraBooth');
    const guideSrc = readFileSync(resolve(process.cwd(), 'src/activities/town/townGuideBook.ts'), 'utf8');
    const mainSrc = readFileSync(resolve(process.cwd(), 'src/main.ts'), 'utf8');
    expect(phoneSrc).not.toMatch(/\bgame\.(go|goScene)\s*\(/);
    expect(guideSrc).not.toMatch(/\bgame\.(go|goScene)\s*\(/);
    // 旧 album 与 salon 均已退役：不在 scenes.json 与 LAZY_SCENES；main.ts 路由守卫安全拦截并恢复原路径、提示更新
    expect(content.scene('album')).toBeUndefined();
    expect(content.scene('salon')).toBeUndefined();
    expect(content.templates.get('wish_photo')?.scene).toBe('boutique');
    expect(mainSrc).not.toContain('./scenes/album');
    expect(mainSrc).not.toContain('./scenes/service/salon');
    expect(mainSrc).not.toContain('./scenes/salon');
    expect(mainSrc).toContain("name === 'album'");
    expect(mainSrc).toContain('!Object.hasOwn(SCENES, name) && !Object.hasOwn(LAZY_SCENES, name)');
    expect(mainSrc).toContain('restoreRoute(displayedPath)');
    expect(mainSrc).toContain('Please update your game. / 这个入口已关闭，请更新游戏。');
  });

  it('M7b (T55–T59): 小屋内置实体居民手册 book.town_guide 可达渲染；食谱购物清单与灶台待做标记真实联动', () => {
    const bookObj = BUILT_IN_HOME_OBJECT_MAP.get('town_guide_book');
    expect(bookObj?.fn).toBe('town_guide_book');
    expect(bookObj?.zone).toBe('entryway');

    const save = freshSave(content);
    const room = save.rooms.find((r) => r.roomId.endsWith(':home') || r.roomId === 'home') ?? save.rooms[0];
    const roomSvg = renderRoomSVG(content, room, { liveSim: true });
    expect(roomSvg).toContain('data-home-prop="town_guide_book"');
    expect(roomSvg).toContain('data-asset-id="book.town_guide"');

    // 食谱实时购物清单 + 标记灶台待做（66 号：21 道家常菜，清单每行带分位置与采购数字字段）
    expect(HOME_DISHES).toHaveLength(21);
    const firstDish = HOME_DISHES[0];
    const listBefore = deriveRecipeShoppingList(physicalOfSave(save), firstDish.key);
    expect(listBefore).not.toBeNull();
    expect(listBefore!.lines.some((l) => l.missing > 0)).toBe(true);
    for (const line of listBefore!.lines) {
      for (const field of ['fridge', 'pantry', 'bags', 'hands', 'tray', 'inPickup', 'buy', 'pick', 'pay'] as const) {
        expect(Number.isInteger(line[field]), `${line.sku}.${field}`).toBe(true);
        expect(line[field], `${line.sku}.${field}`).toBeGreaterThanOrEqual(0);
      }
    }

    applyAction(
      save,
      { type: 'setSelectedRecipeKey', recipeKey: firstDish.key },
      content,
      { now: 2000, journal: [] },
    );
    expect(physicalOfSave(save).selectedRecipeKey).toBe(firstDish.key);
  });
});
