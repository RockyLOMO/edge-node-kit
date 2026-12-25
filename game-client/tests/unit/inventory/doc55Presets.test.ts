import { describe, expect, it } from 'vitest';
import { RuleError, type Action } from '../../../src/core/types';
import { apply, freshSave, loadContent, NOW } from '../../helpers';

const content = loadContent();

function tryAction(save: ReturnType<typeof freshSave>, action: Action): RuleError | null {
  try {
    apply(save, action, content);
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(RuleError);
    return error as RuleError;
  }
}

describe('55 号 §7：搭配方案拥有权、去重与全槽应用', () => {
  it('保存方案拒绝未拥有的可见槽与隐藏槽', () => {
    const save = freshSave(content);
    const base = save.profile.outfit;
    const visible = tryAction(save, {
      type: 'savePreset',
      name: '偷穿毛衣',
      outfit: { ...base, dress: 'dress_none', top: 'top_sweater_heart', bottom: 'bottom_denim_shorts' },
    });
    expect(visible?.code).toBe('NOT_OWNED');
    const hidden = tryAction(save, { type: 'savePreset', name: '偷涂口红', outfit: { ...base, lips: 'lips_purple' } });
    expect(hidden?.code).toBe('NOT_OWNED');
    expect(save.inventory.presets).toHaveLength(0);
  });

  it('允许 6 个自定义名字，同名同搭配重复保存不增加条数，不同名各算一套', () => {
    const save = freshSave(content);
    const outfit = {
      ...save.profile.outfit,
      dress: 'dress_none',
      top: 'top_plain_star',
      bottom: 'bottom_sport_shorts',
      shoes: 'shoes_high_canvas',
      socks: 'socks_knee_ribbon',
    };
    const names = ['日常', '上学', '运动', '睡衣', '雨天', '公主'];
    names.forEach((name, index) => apply(save, { type: 'savePreset', name, outfit }, content, NOW + index));
    expect(save.inventory.presets.map((p) => p.name)).toEqual(names);
    apply(save, { type: 'savePreset', name: '运动', outfit }, content, NOW + 10);
    expect(save.inventory.presets).toHaveLength(6);
    // 空名字按默认名「我的搭配」存储，重复点也不会多出一条
    apply(save, { type: 'savePreset', name: '', outfit }, content, NOW + 11);
    apply(save, { type: 'savePreset', name: '   ', outfit }, content, NOW + 12);
    expect(save.inventory.presets).toHaveLength(7);
    expect(save.inventory.presets.at(-1)?.name).toBe('我的搭配');
  });

  it('保存的方案包含全部 16 槽，更新与删除不改库存和拥有物品', () => {
    const save = freshSave(content);
    const outfit = {
      ...save.profile.outfit,
      dress: 'dress_none',
      top: 'top_plain_star',
      bottom: 'bottom_sport_shorts',
      shoes: 'shoes_high_canvas',
      socks: 'socks_knee_ribbon',
      lips: 'lips_natural',
      blush: 'blush_none',
      eyeshadow: 'eyes_none',
    };
    apply(save, { type: 'savePreset', name: '运动', outfit }, content);
    const stored = save.inventory.presets[0];
    expect(Object.keys(stored.outfit).sort()).toEqual(Object.keys(outfit).sort());
    expect(stored.outfit).toEqual(outfit);
    const ownedBefore = [...save.inventory.ownedItems];
    apply(save, { type: 'savePreset', presetId: stored.id, name: '上学', outfit: { ...outfit, top: 'top_hoodie_star' } }, content);
    expect(save.inventory.presets).toHaveLength(1);
    expect(save.inventory.presets[0]).toMatchObject({ id: stored.id, name: '上学' });
    expect(save.inventory.presets[0].outfit.top).toBe('top_hoodie_star');
    apply(save, { type: 'deletePreset', presetId: stored.id }, content);
    expect(save.inventory.presets).toHaveLength(0);
    expect(save.inventory.ownedItems).toEqual(ownedBefore);
  });

  it('应用方案走 setOutfit：未拥有（含隐藏槽）被拒绝，合法方案恢复全部可见与隐藏槽', () => {
    const save = freshSave(content);
    const current = save.profile.outfit;
    const forged = { ...current, dress: 'dress_none', top: 'top_sweater_heart', bottom: 'bottom_denim_shorts' };
    expect(tryAction(save, { type: 'setOutfit', subject: 'self', outfit: forged })?.code).toBe('NOT_OWNED');
    expect(tryAction(save, { type: 'setOutfit', subject: 'self', outfit: { ...current, lips: 'lips_purple' } })?.code).toBe('NOT_OWNED');

    const savedOutfit = {
      ...current,
      dress: 'dress_none',
      top: 'top_hoodie_star',
      bottom: 'bottom_sport_shorts',
      shoes: 'shoes_high_canvas',
      socks: 'socks_knee_ribbon',
      crown: 'crown_none',
      lips: 'lips_natural',
      blush: 'blush_none',
      eyeshadow: 'eyes_none',
    };
    apply(save, { type: 'savePreset', name: '上学', outfit: savedOutfit }, content);
    // 换成另一套（隐藏槽也改掉）
    const changed = { ...savedOutfit, dress: 'dress_galaxy_ball', top: 'top_plain_star', blush: 'blush_pink' };
    apply(save, { type: 'setOutfit', subject: 'self', outfit: changed }, content);
    expect(save.profile.outfit.dress).toBe('dress_galaxy_ball');
    const preset = save.inventory.presets[0];
    apply(save, { type: 'setOutfit', subject: 'self', outfit: preset.outfit }, content);
    expect(save.profile.outfit).toEqual(preset.outfit);
  });
});
