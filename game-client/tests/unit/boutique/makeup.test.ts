import { describe, expect, it } from 'vitest';
import { freshSave, loadContent, NOW } from '../../helpers';
import { applyAction } from '../../../src/core/rules';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { isHairClip } from '../../../src/renderers/actor/headwearArt';
import { BOUTIQUE_STATIONS } from '../../../src/core/scene/boutique/boutiqueMap';
import {
  advanceMakeup, beginMakeup, MAKEUP_TARGETS, makeupZones, ownedMakeupOutfit,
  type MakeupLook, type MakeupTool, type MakeupZone,
} from '../../../src/core/interaction/makeup';
import {
  advancePath, angleDelta, coveredCells, strokeSpan, sweptMask, type WorkbenchInputType,
} from '../../../src/core/interaction/workbenchContact';

const catalog = loadContent();
const item = (id: string) => {
  const result = catalog.item(id);
  if (!result) throw new Error(id);
  return result;
};
const initial: MakeupLook = {
  outfit: { ...DEFAULT_OUTFIT, blush: 'blush_none', crown: 'crown_none' }, powder: 0, stars: 0,
};
const make = (tool: MakeupTool, id?: string, dipped = true) => beginMakeup(initial, tool, id ? item(id) : undefined, dipped);
type State = ReturnType<typeof make>;
const send = (s: State, type: WorkbenchInputType, zone: MakeupZone, dx = 0, dy = 0): State => {
  const { x, y } = MAKEUP_TARGETS[zone];
  return advanceMakeup(s, { type, x: x + dx, y: y + dy, at: s.at + 10 });
};
const swipe = (s: State, zone: MakeupZone, dx: number) => send(send(s, 'down', zone, -dx / 2), 'up', zone, dx / 2);
const twist = (s: State, degrees: number) => {
  const a = degrees * Math.PI / 180;
  return send(send(s, 'down', 'cap', 40), 'up', 'cap', 40 * Math.cos(a), 40 * Math.sin(a));
};

describe('70 Z08 · 美妆手势与不付费试用', () => {
  it('腮红先蘸色，两颊各够 36 px 才完成，同侧不能重复', () => {
    const dry = make('blush', 'blush_rose', false);
    expect(makeupZones(dry.data)).toEqual([]);
    expect(swipe(dry, 'left', 44).data.sides).toBe(0);
    const wet = make('blush', 'blush_rose');
    expect(swipe(wet, 'left', 35).data.sides).toBe(0);
    const left = swipe(wet, 'left', 36);
    expect(left.data.look).toBe(initial);
    expect(makeupZones(left.data)).toEqual(['right']);
    expect(swipe(left, 'left', 60).data.completed).toBe(false);
    const done = swipe(left, 'right', -36);
    expect(done.data.look.outfit.blush).toBe('blush_rose');
    expect(done.data.completed).toBe(true);
    expect(makeupZones(done.data)).toEqual([]);
    expect(initial.outfit.blush).toBe('blush_none');
  });

  it('唇彩先转 60 度，再划 32 px，反向转动不重复累加', () => {
    const lip = make('lips', 'lips_berry');
    expect(swipe(lip, 'mouth', 40).data.completed).toBe(false);
    expect(twist(lip, 59).data.prepared).toBe(false);
    const moved = send(send(lip, 'down', 'cap', 40), 'move', 'cap', 30, 30);
    expect(send(moved, 'up', 'cap', 40).data.prepared).toBe(false);
    const opened = twist(lip, -60);
    expect(opened.data.prepared).toBe(true);
    expect(swipe(opened, 'mouth', 31).data.completed).toBe(false);
    expect(swipe(opened, 'mouth', 32).data.look.outfit.lips).toBe('lips_berry');
    expect(angleDelta(Math.PI - .1, -Math.PI + .1)).toBeCloseTo(.2 * 180 / Math.PI);
  });

  it('蘸取也能单步求助，宽划只计算划过脸颊的部分，划到另一侧不会合并', () => {
    let dry = make('blush', 'blush_rose', false);
    for (let i = 0; i < 3; i++) dry = send(dry, 'tap', 'left');
    const wet = send(dry, 'assist', 'left');
    expect(wet.data).toMatchObject({ prepared: true, sides: 0, hint: 2, misses: 0 });
    expect(swipe(wet, 'right', 124).data.sides).toBe(2);
    const one = send(wet, 'down', 'left', -30);
    const outside = send(one, 'move', 'left', 30);
    expect(send(outside, 'up', 'right').data.sides).toBe(0);
    const patch = { x: 0, y: 0, width: 80, height: 40 };
    const clipped = strokeSpan({ x: -90, y: -90 }, { x: 90, y: 90 }, patch);
    expect(clipped?.minX).toBeCloseTo(-20);
    expect(clipped?.maxX).toBeCloseTo(20);
    expect(strokeSpan({ x: -90, y: 50 }, { x: 90, y: 50 }, patch)).toBeUndefined();
  });

  it('眼影以 24 px 为界，取消后只保留上一次完整落笔，点击与键盘走同一路径', () => {
    const shadow = make('eyeshadow', 'eyes_blue');
    expect(swipe(shadow, 'eyeLeft', 23).data.sides).toBe(0);
    const left = swipe(shadow, 'eyeLeft', 24);
    const current = send(send(left, 'down', 'eyeRight', -18), 'move', 'eyeRight', 20);
    expect(current.data.progress).toBe(1);
    expect(send(current, 'assist', 'eyeRight')).toBe(current);
    const cancelled = advanceMakeup(current, { type: 'cancel', at: 90 });
    expect(cancelled.data).toBe(left.data);
    expect(send(cancelled, 'up', 'eyeRight')).toBe(cancelled);
    expect(send(cancelled, 'tap', 'eyeRight').data.look.outfit.eyeshadow).toBe('eyes_blue');
  });

  it('轻拍粉扑只留在镜前，星贴可以揭开再贴或直接拖到脸颊', () => {
    const left = send(make('powder'), 'tap', 'left');
    const both = send(left, 'tap', 'right');
    expect(both.data).toMatchObject({ completed: true, look: { powder: 3, stars: 0 } });
    expect(both.data.look.outfit).toBe(initial.outfit);
    const sheet = beginMakeup(both.data.look, 'stars');
    expect(send(sheet, 'tap', 'right').data.look.stars).toBe(0);
    expect(send(send(sheet, 'down', 'sheet'), 'up', 'sheet', 0, -29).data.prepared).toBe(false);
    const lifted = send(send(sheet, 'down', 'sheet'), 'up', 'sheet', 0, -30);
    const first = send(lifted, 'tap', 'left');
    expect(first.data.look.stars).toBe(1);
    expect(makeupZones(first.data)).toEqual(['sheet']);
    const second = send(send(send(first, 'down', 'sheet'), 'move', 'sheet', 0, -54), 'up', 'right');
    expect(second.data).toMatchObject({ completed: true, look: { powder: 3, stars: 3 } });
    expect(second.data.look.outfit).toBe(initial.outfit);
  });

  it('镜台按和人物渲染相同的规则识别单款与多色发夹，王冠和发箍不误入', () => {
    const clips = catalog.raw.items.items.filter(i => i.slot === 'crown' && isHairClip(i.geometryId ?? i.id)).map(i => i.id);
    expect(clips).toEqual(expect.arrayContaining(['crown_strawberry_clip', 'crown_moon_clip', 'crown_clip_flower_p02', 'crown_clip_butterfly']));
    expect(clips).not.toContain('crown_gold');
    expect(clips).not.toContain('crown_rainbow_band');
  });

  it('发夹落到发区，卸妆棉覆盖目标 60% 才擦除，别的区域不动', () => {
    const clip = make('crown', 'crown_strawberry_clip');
    expect(send(clip, 'tap', 'left').data.completed).toBe(false);
    const clipped = send(clip, 'tap', 'hair');
    expect(clipped.data.look.outfit.crown).toBe('crown_strawberry_clip');
    const wipe = beginMakeup({ ...clipped.data.look, stars: 2, powder: 3 }, 'wipe');
    const width = MAKEUP_TARGETS.hair.width * .6;
    expect(swipe(wipe, 'hair', width - 1).data.look).toBe(wipe.data.look);
    const clear = swipe(wipe, 'hair', width);
    expect(clear.data.look).toEqual({ ...initial, stars: 2, powder: 3 });
    const remaining = send(clear, 'tap', 'right');
    expect(remaining.data.look).toEqual({ ...initial, powder: 1 });
    expect(makeupZones(remaining.data)).toEqual(['left']);
    const clean = send(remaining, 'tap', 'left');
    expect(makeupZones(clean.data)).toEqual([]);
    expect(send(clean, 'tap', 'right').data).toBe(clean.data);
  });

  it('两次偏离给示范，三次只帮助一步，不能一次代做全脸', () => {
    const start = make('blush', 'blush_rose');
    const twice = swipe(swipe(start, 'left', 20), 'right', 22);
    expect(twice.data.hint).toBe(1);
    expect(send(twice, 'assist', 'left').data.sides).toBe(0);
    const third = send(twice, 'tap', 'mouth');
    const helped = send(third, 'assist', 'left');
    expect(helped.data).toMatchObject({ sides: 1, hint: 2, completed: false, misses: 0 });
    expect(send(helped, 'assist', 'right').data.sides).toBe(1);
  });

  it('提交只取当前拥有且本次变动的妆容，不覆盖最新服装、发型或已借试穿装', () => {
    const actual = { ...initial.outfit, hairStyle: 'hair_bob', dress: 'dress_pink' };
    const before = { ...initial.outfit, blush: 'blush_lavender', dress: 'dress_blue' };
    const after = { ...before, lips: 'lips_red', eyeshadow: 'eyes_blue', crown: 'crown_strawberry_clip' };
    const allowed = (id: string) => ['lips_red', 'blush_lavender'].includes(id);
    expect(ownedMakeupOutfit(actual, before, after, allowed)).toEqual({ ...actual, lips: 'lips_red' });
    expect(ownedMakeupOutfit(actual, before, after, () => false)).toBe(actual);
  });

  it('把免费眼影和借用唇彩交给实际穿戴规则，试妆不发货、不扣款', () => {
    const save = freshSave(catalog);
    const before = { ...save.profile.outfit };
    const { coins, ownedItems } = structuredClone(save.inventory);
    const lips = send(send(make('lips', 'lips_berry'), 'tap', 'cap'), 'tap', 'mouth');
    const brush = beginMakeup(lips.data.look, 'eyeshadow', item('eyes_blue'));
    const after = send(send(brush, 'tap', 'eyeLeft'), 'tap', 'eyeRight');
    const outfit = ownedMakeupOutfit(before, initial.outfit, after.data.look.outfit, id => ownedItems.includes(id));
    applyAction(save, { type: 'setOutfit', subject: 'self', outfit }, catalog, { now: NOW, journal: [] });
    expect(save.profile.outfit).toEqual({ ...before, eyeshadow: 'eyes_blue' });
    expect(save.inventory.coins).toBe(coins);
    expect(save.inventory.ownedItems).toEqual(ownedItems);
  });

  it('实名工作台和镜前各动作匹配现有的英语目录，每个动作两句可重听', () => {
    for (const target of BOUTIQUE_STATIONS) {
      const id = 'boutique-objects-' + target.id.toLowerCase();
      expect(catalog.speech(id)?.text.toLowerCase(), id).toEqual(target.en.toLowerCase());
    }
    for (const key of ['blush', 'lips', 'eyeshadow', 'stars', 'crown', 'wipe', 'powder']) {
      expect(catalog.speech('boutique-tools-' + key)?.clips.length, key).toBeGreaterThan(0);
    }
    for (const [prefix, keys] of [['beauty', ['blush', 'lips', 'shadow', 'clip', 'remove']],
      ['boutique', ['dip', 'twist', 'peel', 'stars', 'powder']]] as const) {
      for (const key of keys) {
        const first = catalog.speech(prefix + '-actions-' + key + '-1');
        const second = catalog.speech(prefix + '-actions-' + key + '-2');
        expect(first?.text, key).toMatch(/[.!]$/);
        expect(second?.text, key).toMatch(/[.!]$/);
        expect(first?.text).not.toEqual(second?.text);
      }
    }
  });
});

describe('厨房、美妆与工坊共用接触几何', () => {
  it('合并的长划经过所有格，往返不重复，32 号格可计数，超界不填满边缘', () => {
    const grid = { x: 0, y: 0, width: 80, height: 40, cols: 8, rows: 4 };
    const a = { x: -10, y: 35 }, b = { x: 115, y: 35 };
    const mask = sweptMask(0, a, b, grid);
    expect(coveredCells(mask)).toBe(8);
    expect(sweptMask(mask, b, a, grid)).toBe(mask);
    expect(sweptMask(0, a, { x: -2, y: 0 }, grid)).toBe(0);
    expect(coveredCells(sweptMask(0, { x: 2, y: 2 }, { x: 32, y: 32 }, grid))).toBe(4);
  });

  it('连续命中顺序点，反向扫过时不会一次拿到所有进度', () => {
    const path = [10, 20, 30, 40].map(x => ({ x, y: 10 }));
    const a = { x: 0, y: 9 }, b = { x: 45, y: 9 };
    expect(advancePath(0, path, a, b, 2)).toBe(4);
    expect(advancePath(0, path, b, a, 2)).toBe(1);
    expect(advancePath(0, path, a, b, .1)).toBe(0);
  });
});
