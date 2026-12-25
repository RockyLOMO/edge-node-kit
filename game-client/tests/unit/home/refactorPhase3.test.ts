import { describe, expect, it } from 'vitest';
import { loadContent } from '../../helpers';
import { commandPetReact, createPetAiState, stepPetAi } from '../../../src/core/actor/petAi';
import { buildNavGrid } from '../../../src/core/home/roomNav';
import { MINI_GAME_CARDS } from '../../../src/activities/education/miniGamesHub';

describe('Phase 3: 客厅宠物互动条与玩具箱 2x2 益智小游戏角', () => {
  const content = loadContent();

  it('玩具箱益智小游戏角包含 4 大入口（找配对 / 走路线 / 整理玩具 / 场景找物）', () => {
    expect(MINI_GAME_CARDS.map((c) => c.id)).toEqual(['pairs', 'route', 'sorting', 'find']);
  });

  it('宠物 AI 支持客厅追光点（chase）并可在触碰光点后触发 laser_catch 事件', () => {
    const nav = buildNavGrid(content.furniture, []);
    const s0 = createPetAiState({ x: 180, y: 270 }, false);
    const s1 = commandPetReact(s0, 'chase', { nav, defs: content.furniture, placed: [] }, () => 0.35);
    expect(s1.mode).toBe('react');
    expect(s1.reactKind).toBe('chase');
    expect(s1.laser?.active).toBe(true);

    // 模拟多帧推进直到追到光点或完成
    let cur = s1;
    let caught = false;
    for (let i = 0; i < 120; i++) {
      const res = stepPetAi(cur, { nav, defs: content.furniture, placed: [], playerPos: { x: 140, y: 280 }, sleeping: false }, 50, () => 0.5);
      cur = res.state;
      if (res.events.some((e) => e.type === 'laser_catch')) caught = true;
    }
    expect(caught).toBe(true);
  });

  it('宠物 AI 支持家具躲猫猫（hide）并触发 hide_peek 气泡事件', () => {
    const nav = buildNavGrid(content.furniture, []);
    const s0 = createPetAiState({ x: 180, y: 270 }, false);
    const s1 = commandPetReact(s0, 'hide', { nav, defs: content.furniture, placed: [] }, () => 0.5);
    expect(s1.reactKind).toBe('hide');
    let cur = s1;
    let peeked = false;
    for (let i = 0; i < 80; i++) {
      const res = stepPetAi(cur, { nav, defs: content.furniture, placed: [], playerPos: { x: 140, y: 280 }, sleeping: false }, 60, () => 0.5);
      cur = res.state;
      if (res.events.some((e) => e.type === 'hide_peek')) peeked = true;
    }
    expect(peeked).toBe(true);
  });
});
