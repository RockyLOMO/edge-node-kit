import { describe, expect, it } from 'vitest';
import { freshSave, loadContent, apply, reload } from '../../helpers';
import { roomOf } from '../../../src/core/rules';
import { BATH_FOAM_FADE_MS, BATH_FOAM_FRESH_MS, BATH_FOAM_HOLD_MS, bathFoamView } from '../../../src/core/scene/home/bathFoam';
import { RECENT_OUTFIT_MAX, normalizeRecentOutfitItems, orderByRecentlyWorn, pushRecentlyWorn } from '../../../src/core/actor/recentOutfit';
import { validateSaveBundle } from '../../../../shared/save/save-schema';
import { validationFixture } from '../helpers/validation';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderPhoneGlyphSVG, renderPhoneWallpaperSVG } from '../../../src/renderers/phone/phoneArt';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { commandPetReact, createPetAiState, stepPetAi } from '../../../src/core/actor/petAi';
import { buildNavGrid } from '../../../src/core/home/roomNav';

const content = loadContent();
const ARM_L = /data-ends="126,208,[^>]+data-action="stand"/;
const ARM_R = /data-ends="194,208,[^>]+data-action="stand"/;
const BOY_ARM_L = /data-ends="124,210,[^>]+data-action="stand"/;
const BOY_ARM_R = /data-ends="196,210,[^>]+data-action="stand"/;

function homeRoom() {
  const save = freshSave(content);
  return { save, room: roomOf(save, 'home') };
}

function bedroomV3(extra: Record<string, unknown> = {}) {
  return { wardrobeOpen: true, toyboxOpen: false, bedBlanketOn: true, bedPillowSide: 'left' as const, ...extra };
}

function closetOrder(svg: string): string[] {
  return [...svg.matchAll(/data-wardrobe-garment="([^"]+)"/g)].map((m) => m[1]);
}

describe('浴缸泡泡：加泡泡、出浴后 5 秒逐渐消散', () => {
  it('没有泡泡时为空；刚加入时满格且标记 fresh', () => {
    expect(bathFoamView({ addedAt: 0, fadeAt: 0 }, 1000)).toBeNull();
    const fresh = bathFoamView({ addedAt: 1000, fadeAt: 0 }, 1000 + BATH_FOAM_FRESH_MS - 1);
    expect(fresh).toMatchObject({ level: 1, fading: false, fresh: true, remainingMs: BATH_FOAM_HOLD_MS - BATH_FOAM_FRESH_MS + 1 });
    expect(bathFoamView({ addedAt: 1000, fadeAt: 0 }, 1000 + BATH_FOAM_FRESH_MS)).toMatchObject({ fresh: false, level: 1 });
  });

  it('开始消散后 level 在 5 秒内线性降到 0，散尽后为空', () => {
    const start = 5000;
    const half = bathFoamView({ addedAt: 1000, fadeAt: start }, start + BATH_FOAM_FADE_MS / 2);
    expect(half).toMatchObject({ fading: true, fresh: false, elapsedFadeMs: BATH_FOAM_FADE_MS / 2 });
    expect(half!.level).toBeCloseTo(0.5, 5);
    expect(half!.remainingMs).toBe(BATH_FOAM_FADE_MS / 2);
    expect(bathFoamView({ addedAt: 1000, fadeAt: start }, start + BATH_FOAM_FADE_MS - 1)!.level).toBeGreaterThan(0);
    expect(bathFoamView({ addedAt: 1000, fadeAt: start }, start + BATH_FOAM_FADE_MS)).toBeNull();
  });

  it('渲染：泡沫层带消散进度（重绘续接已过去的时间），泡澡时人物热区只留水面以上', () => {
    const { save, room } = homeRoom();
    const seat = { id: 'bath_tub', x: -292, y: 280, facing: 'down' as const, kind: 'bathtub' as const, fx: 'bath' as const };
    const character = { appearance: save.profile.appearance, outfit: save.profile.outfit };
    const fading = renderRoomSVG(content, room, {
      liveSim: true,
      character,
      seat,
      bathtubFoam: { level: 0.6, fading: true, fresh: false, elapsedFadeMs: 2000, remainingMs: 3000 },
    });
    expect(fading).toContain('class="bath-foam is-fading"');
    expect(fading).toContain('data-bath-foam="fading"');
    expect(fading).toContain('data-bath-foam-level="0.60"');
    expect(fading).toContain('--fade-elapsed:-2000ms');
    expect(fading).toContain('bath-foam-pop');
    // 泡澡人物：热区高度 56（到水面为止），点浴缸底部 = 点浴缸
    expect(fading).toContain('<rect class="entity-hit char-hit" x="-24" y="-98" width="48" height="56" rx="16" fill="transparent"/>');

    const on = renderRoomSVG(content, room, {
      liveSim: true,
      character,
      seat,
      bathtubFoam: { level: 1, fading: false, fresh: true, elapsedFadeMs: 0, remainingMs: 5000 },
    });
    expect(on).toContain('class="bath-foam is-fresh"');
    expect(on).not.toContain('--fade-elapsed');

    const none = renderRoomSVG(content, room, { liveSim: true, character, bathtubFoam: null });
    expect(none).not.toContain('data-bath-foam');
  });
});

describe('小屋衣柜：优先挂出上一次穿过的', () => {
  it('纯函数：归一化去重去未知、截到上限；记一次穿过排到最前；排序把现在穿的和最近的排前面', () => {
    const known = new Set(['a', 'b', 'c']);
    expect(normalizeRecentOutfitItems(['a', 'x', 'b', 'a', 3, null], (id) => known.has(id))).toEqual(['a', 'b']);
    expect(normalizeRecentOutfitItems('nope', (id) => known.has(id))).toEqual([]);
    expect(pushRecentlyWorn(['a', 'b'], 'b')).toEqual(['b', 'a']);
    expect(pushRecentlyWorn(undefined, 'a')).toEqual(['a']);
    expect(pushRecentlyWorn(Array.from({ length: RECENT_OUTFIT_MAX }, (_, i) => `i${i}`), 'new')).toHaveLength(RECENT_OUTFIT_MAX);

    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    expect(orderByRecentlyWorn(items, ['c', 'a'], 'd').map((i) => i.id)).toEqual(['d', 'c', 'a', 'b']);
    expect(orderByRecentlyWorn(items, [], 'b').map((i) => i.id)).toEqual(['b', 'a', 'c', 'd']);
    // 没穿过的保持目录顺序（稳定排序）
    expect(orderByRecentlyWorn(items, []).map((i) => i.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('规则：建号时把身上这套记为最近穿过；自己换装会记，NPC 换装和空槽位不记', () => {
    const save = freshSave(content);
    expect(save.inventory.recentOutfitItems).toEqual([save.profile.outfit.dress, save.profile.outfit.shoes, save.profile.outfit.crown]);
    expect(content.item(save.profile.outfit.crown)?.none).toBeFalsy();

    apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_blue', crown: 'crown_none' } }, content);
    expect(save.inventory.recentOutfitItems?.[0]).toBe('dress_blue');
    expect(save.inventory.recentOutfitItems).not.toContain('crown_none');
    expect(save.inventory.recentOutfitItems).toEqual(['dress_blue', 'dress_pink', save.profile.outfit.shoes, 'crown_gold']);

    const npc = [...content.npcs.keys()][0];
    apply(save, { type: 'setOutfit', subject: npc, outfit: { ...save.profile.outfit, dress: 'dress_yellow' } }, content);
    expect(save.inventory.recentOutfitItems).not.toContain('dress_yellow');

    // 再穿一次已经记过的：排回最前，不重复
    apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_pink' } }, content);
    expect(save.inventory.recentOutfitItems?.[0]).toBe('dress_pink');
    expect(save.inventory.recentOutfitItems?.filter((id) => id === 'dress_pink')).toHaveLength(1);
  });

  it('衣柜只显示已知的最近服饰，不修改角色投影', () => {
    const save = freshSave(content);
    save.inventory.recentOutfitItems = ['dress_blue', 'not_an_item', 'dress_blue', 'shoes_white'];
    const recent = reload(save, content).inventory.recentOutfitItems;
    expect(normalizeRecentOutfitItems(recent, id => Boolean(content.item(id)))).toEqual(['dress_blue', 'shoes_white']);
    expect(recent).toEqual(save.inventory.recentOutfitItems);
    delete save.inventory.recentOutfitItems;
    expect('recentOutfitItems' in reload(save, content).inventory).toBe(false);
  });

  it('线上格式：这一项是可选的，超过 12 件或类型不对一律拒绝', async () => {
    const save = freshSave(content);
    save.inventory.recentOutfitItems = ['dress_blue', 'shoes_white'];
    const bundle = JSON.parse(JSON.stringify(validationFixture(save)));
    expect(validateSaveBundle(bundle).ok).toBe(true);

    delete bundle.profiles[0].inventory.recentOutfitItems;
    expect(validateSaveBundle(bundle).ok).toBe(true);

    bundle.profiles[0].inventory.recentOutfitItems = Array.from({ length: RECENT_OUTFIT_MAX + 1 }, (_, i) => `dress_${i}`);
    expect(validateSaveBundle(bundle).ok).toBe(false);

    bundle.profiles[0].inventory.recentOutfitItems = ['dress_blue', 7];
    expect(validateSaveBundle(bundle).ok).toBe(false);
  });

  it('渲染：衣柜挂出「现在穿的 + 最近穿过的」，搁板放最近穿的鞋和头饰', () => {
    const { save, room } = homeRoom();
    const outfit = { ...save.profile.outfit, dress: 'dress_yellow', shoes: 'shoes_golden', crown: 'crown_bow' };
    const svg = renderRoomSVG(content, room, {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit },
      bedroomV3: bedroomV3({
        ownedItems: [...save.inventory.ownedItems, 'shoes_golden', 'crown_bow'],
        recentOutfitItems: ['dress_cherry_blossom', 'dress_blue', 'crown_bow', 'shoes_golden'],
      }),
    });
    expect(closetOrder(svg)).toEqual(['dress_yellow', 'dress_cherry_blossom', 'dress_blue', 'shoes_golden', 'crown_bow']);

    // 旧档没有历史：现在穿的这件排第一，其余按目录顺序
    const legacy = renderRoomSVG(content, room, {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit: { ...save.profile.outfit, dress: 'dress_mint_ribbon' } },
      bedroomV3: bedroomV3({ ownedItems: save.inventory.ownedItems }),
    });
    expect(closetOrder(legacy)).toEqual(['dress_mint_ribbon', 'dress_pink', 'dress_blue', save.profile.outfit.shoes, 'crown_gold']);
  });
});

describe('交互动作：不再多出手臂', () => {
  const look = { appearance: { skin: 'peach', eyes: 'violet' }, outfit: { ...freshSave(content).profile.outfit } };

  it('手势自己画手臂时，身体里对应的那只原手臂不再画', () => {
    const down = (gesture: 'none' | 'pat' | 'brush' | 'give_toy' | 'cover_eyes' | 'laser_point') =>
      renderCharacterSVG(look, content, { facing: 'down', gesture });
    expect(down('none')).toMatch(ARM_L);
    expect(down('none')).toMatch(ARM_R);

    for (const g of ['pat', 'brush', 'laser_point'] as const) {
      const svg = down(g);
      expect(svg.match(/class="layer-hand"/g)).toHaveLength(2);
      expect(svg, g).toMatch(ARM_L);
      expect(svg, g).not.toMatch(ARM_R);
      expect(svg, g).toContain(`data-gesture="${g}"`);
    }
    for (const g of ['give_toy', 'cover_eyes'] as const) {
      const svg = down(g);
      expect(svg, g).not.toMatch(ARM_L);
      expect(svg, g).not.toMatch(ARM_R);
      expect(svg, g).toContain(`data-gesture="${g}"`);
    }
    expect(down('laser_point')).toContain('class="laser-tip"');
  });

  it('男孩体型同样处理，侧面保留原朝向', () => {
    const boy = { ...look, appearance: { ...look.appearance, bodyType: 'boy' as const } };
    const svg = renderCharacterSVG(boy, content, { facing: 'down', gesture: 'pat' });
    expect(svg).toMatch(BOY_ARM_L);
    expect(svg).not.toMatch(BOY_ARM_R);
    const side = renderCharacterSVG(look, content, { facing: 'right', gesture: 'pat' });
    expect(side).toContain('data-facing="right"');
  });
});

describe('拍枕头：停在床中间', () => {
  it('内置床和已摆放床的枕头都没有左右偏移', () => {
    const { save, room } = homeRoom();
    const withBed = { ...room, furniture: [...room.furniture, { instanceId: 'bed_extra_1', furnitureId: 'bed', x: 2, y: 2, rotation: 0, z: 1, state: {}, placedAt: 1 }] };
    for (const side of ['left', 'right'] as const) {
      const svg = renderRoomSVG(content, withBed, {
        liveSim: true,
        character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
        bedroomV3: { ...bedroomV3({ wardrobeOpen: false }), bedState: () => ({ blanketOn: true, pillowSide: side }) },
      });
      expect(svg).toContain('class="bedroom-bed-pillow" data-bed-pillow="true" data-bed-id="bedroom_bed"');
      expect(svg).toContain('class="placed-bed-pillow" data-bed-pillow="true" data-bed-id="furn:bed_extra_1"');
      expect(svg).not.toMatch(/data-bed-pillow="true"[^>]*transform=/);
    }
  });
});

describe('追光点：光点留在画面里', () => {
  const nav = buildNavGrid(content.furniture, []);
  const input = { nav, defs: content.furniture, placed: [], playerPos: { x: 150, y: 280 }, sleeping: false };
  const bounds = { minX: 100, maxX: 200 };
  const within = (x: number) => x >= bounds.minX - 8 && x <= bounds.maxX + 8;

  it('开局和每次换点都在给定范围内', () => {
    for (const r of [0.05, 0.35, 0.5, 0.95]) {
      const started = commandPetReact(createPetAiState({ x: 140, y: 280 }), 'chase', { ...input, chaseBounds: bounds }, () => r);
      expect(started.laser?.active).toBe(true);
      expect(within(started.laser!.x), `rand ${r}`).toBe(true);
    }
    let cur = commandPetReact(createPetAiState({ x: 140, y: 280 }), 'chase', { ...input, chaseBounds: bounds }, () => 0.5);
    const dots: number[] = [];
    for (let i = 0; i < 400 && dots.length < 4; i++) {
      const res = stepPetAi(cur, { ...input, chaseBounds: bounds }, 40, () => 0.5);
      cur = res.state;
      // 第 4 次扑到后追逐结束（laser 清空），只统计还存在的光点
      for (const ev of res.events) if (ev.type === 'laser_catch' && cur.laser) dots.push(cur.laser.x);
    }
    expect(dots.length).toBeGreaterThan(0);
    expect(dots.every(within)).toBe(true);
  });

  it('不传范围时和原来一样全屋随机', () => {
    const xs = [0.05, 0.5, 0.95].map((r) => commandPetReact(createPetAiState({ x: 140, y: 280 }), 'chase', input, () => r).laser!.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(100);
  });
});

describe('星光手机壁纸与线性图标（公共美术渲染器）', () => {
  const idsOf = (svg: string): string[] => [...svg.matchAll(/(?:^|\s)id="([^"]+)"/g)].map((m) => m[1]);
  const refsOf = (svg: string): string[] => [...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);

  it('壁纸：每次渲染的渐变 id 都带独立后缀，url(#…) 只引用自己这份', () => {
    const a = renderPhoneWallpaperSVG();
    const b = renderPhoneWallpaperSVG();
    expect(a).toContain('class="sp-wallpaper-svg"');
    expect(a).toContain('sp-wp-castle');
    const ids = idsOf(a);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(refsOf(a).length).toBeGreaterThan(0);
    expect(refsOf(a).every((ref) => ids.includes(ref))).toBe(true);
    expect(ids.some((id) => idsOf(b).includes(id))).toBe(false);
  });

  it('线性图标：返回 / 桌面 / 星光 / 信号 / 电量都带 sp-glyph 类和各自的 viewBox', () => {
    for (const name of ['back', 'home', 'sparkle', 'signal', 'battery'] as const) {
      const svg = renderPhoneGlyphSVG(name);
      expect(svg).toMatch(/^<svg viewBox="[^"]+" class="sp-glyph/);
      expect(svg).toContain(`class="sp-glyph sp-glyph-${name}"`);
      expect(svg).toContain('aria-hidden="true"');
    }
    expect(renderPhoneGlyphSVG('signal', 'is-offline')).toContain('class="sp-glyph sp-glyph-signal is-offline"');
  });
});
