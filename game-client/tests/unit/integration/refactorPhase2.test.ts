import { describe, expect, it } from 'vitest';
import { loadContent } from '../../helpers';
import { renderCharacter4DirInner, renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderNpcAvatarSVG } from '../../../src/renderers/actor/npcs';
import { renderPet4DirInner, renderPetSVG } from '../../../src/renderers/actor/pets';
import { createPetAiState, facingDirFromDelta, stepPetAi } from '../../../src/core/actor/petAi';
import { buildNavGrid } from '../../../src/core/home/roomNav';
import { applyAction, createNewSave } from '../../../src/core/rules';
import { STAR_PHONE_CONTACTS } from '../../../src/activities/phone/starPhone';

describe('Phase 2: 人类 NPC、男孩模型、四向转向、宠物轻四向、星光手机', () => {
  const content = loadContent();

  it('小镇向导已切换为克莱尔镇长，且 7 位人类居民均配置合法', () => {
    expect(content.guide().id).toBe('claire');
    expect(content.guide().species).toBe('human');
    for (const id of ['claire', 'leo', 'ethan', 'anna', 'lily', 'iris', 'zoe']) {
      const npc = content.npcs.get(id);
      expect(npc).toBeDefined();
      expect(npc!.species).toBe('human');
      const avatar = renderNpcAvatarSVG('human', true, 80, id);
      expect(avatar).toContain('<svg');
      expect(avatar).toContain('npc-svg');
    }
    expect(STAR_PHONE_CONTACTS.map((c) => c.npcId)).toEqual(['claire', 'leo', 'ethan', 'anna', 'lily', 'iris', 'zoe', 'princess']);
  });

  it('人物渲染器支持男孩体型、职业装、四向视图与推车/提篮/托盘联动', () => {
    const leo = content.npcs.get('leo')!;
    const front = renderCharacterSVG(leo.look, content, { facing: 'down', uniform: 'supermarket', prop: 'cart' });
    const back = renderCharacterSVG(leo.look, content, { facing: 'up', uniform: 'supermarket', prop: 'cart' });
    const right = renderCharacterSVG(leo.look, content, { facing: 'right', uniform: 'supermarket', prop: 'cart' });
    const left = renderCharacterSVG(leo.look, content, { facing: 'left', uniform: 'supermarket', prop: 'cart' });
    // 统一制服管线（uniformGarments）起，整套超市制服走 55 号现代衣饰管线，不再画旧的静态男孩身；
    // 男孩体型仍由肢体解析按 data-body="boy" 给出。
    expect(front).toContain('layer-modern-clothing');
    expect(front).toContain('data-body="boy"');
    expect(front).toContain('data-uniform="supermarket"');
    expect(front).toContain('prop-cart-down');
    expect(back).toContain('data-facing="up"');
    expect(back).toContain('prop-cart-up');
    expect(right).toContain('prop-cart-side');
    expect(left).toContain('scale(-1 1)');

    const fourDir = renderCharacter4DirInner(leo.look, content, { uniform: 'supermarket', prop: 'tray' });
    expect(fourDir).toContain('dir-down');
    expect(fourDir).toContain('dir-up');
    expect(fourDir).toContain('dir-side');
    expect(fourDir).toContain('prop-tray');
  });

  it('宠物支持轻四向侧面奔跑图与 AI facingDir 跟踪', () => {
    const def = content.petDef('cat')!;
    const front = renderPetSVG('cat', def, { facing: 'down' });
    const side = renderPetSVG('cat', def, { facing: 'right' });
    const left = renderPetSVG('cat', def, { facing: 'left' });
    expect(front).toContain('data-facing="down"');
    expect(side).toContain('data-facing="right"');
    expect(left).toContain('scale(-1 1)');
    expect(renderPet4DirInner('cat', def)).toContain('pet-view-side');

    expect(facingDirFromDelta(10, 1)).toBe('right');
    expect(facingDirFromDelta(-10, 1)).toBe('left');
    expect(facingDirFromDelta(1, -10)).toBe('up');
    expect(facingDirFromDelta(1, 10)).toBe('down');

    const nav = buildNavGrid(content.furniture, []);
    const s0 = createPetAiState({ x: 160, y: 270 }, false);
    expect(s0.facingDir).toBe('down');
    const wandering = { ...s0, mode: 'wander' as const, path: [{ x: 260, y: 270 }], timerMs: 3000 };
    const { state: s1 } = stepPetAi(wandering, { nav, defs: content.furniture, placed: [], playerPos: { x: 120, y: 280 }, sleeping: false }, 120, () => 0.5);
    expect(s1.facingDir).toBe('right');
  });

  it('接听星光手机镇长欢迎来电会写入持久标记', () => {
    const save = createNewSave(
      { characterId: 'p2_c1', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1000,
    );
    expect(save.progress.storyFlags['star_phone_welcomed']).toBeUndefined();
    applyAction(save, { type: 'markStarPhoneWelcomed' }, content, { now: 2000, journal: [] });
    expect(save.progress.storyFlags['star_phone_welcomed']).toBe(true);
  });
});
