import { describe, expect, it } from 'vitest';
import { loadContent, freshSave } from '../../helpers';
import { applyAction } from '../../../src/core/rules';
import { BOUQUET_NPCS } from '../../../src/core/home/garden';
import { HUMAN_NPC_IDS, isHumanNpc, resolveHumanNpcId } from '../../../src/core/actor/humanNpcs';
import {
  TOWN_BUILDINGS,
  TOWN_DEFAULT_SPAWN,
  TOWN_PARK_ANIMALS,
  TOWN_ZONES,
  buildTownNavGrid,
} from '../../../src/core/scene/town/townSceneDef';
import { findPath } from '../../../src/core/home/roomNav';
import { resolveZoneNeighbors } from '../../../src/ui/interaction/sceneCamera';
import { townGroundMarkup } from '../../../src/renderers/town/townGround';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';

const content = loadContent();

describe('Doc 37 M7: 二维可行走梦幻小镇与严格人类/动物分离', () => {
  it('二维小镇 8 个街区（原 4 区 + 43 号 4 个新区）都配了至少两个角的邻接与双语标题，星光银行与全部原有建筑全部纳入地图', () => {
    expect(TOWN_ZONES).toHaveLength(8);
    for (const z of TOWN_ZONES) {
      expect(z.en.length).toBeGreaterThan(0);
      expect(z.zh.length).toBeGreaterThan(0);
      expect(z.icon.length).toBeGreaterThan(0);
      const nb = resolveZoneNeighbors(z.id, TOWN_ZONES, 'corners');
      const count = Object.values(nb).filter(Boolean).length;
      expect(count, `district ${z.id} corner neighbors`).toBeGreaterThanOrEqual(2);
    }

    const ids = TOWN_BUILDINGS.map((b) => b.id);
    expect(ids).toContain('bank');
    expect(ids).toContain('home');
    expect(ids).toContain('supermarket');
    expect(ids).toContain('bakery');
    expect(ids).toContain('theatre_preview');
    expect(ids).not.toContain('salon');
    expect(ids).toContain('hair_salon');
    expect(ids).toContain('boutique');
    expect(ids).toContain('shop');
    expect(ids).toContain('garden');
    expect(ids).toContain('english');
    // Doc 38 §16.1：取消独立「魔法贴纸图鉴」物理建筑，贴纸/相册/食谱统一收归星光手机 App
    expect(ids).not.toContain('album');

    // 静态地面层由同一份道路 / 景观几何派生，世界尺寸与 townLayout 一致
    expect(townGroundMarkup().markup).toContain('width="6600" height="5000"');
  });

  it('二维小镇导航网格从中心出生点到全部 25 栋建筑门前（含星光银行与超大星光超市）均可合法寻路到达', () => {
    const grid = buildTownNavGrid();
    for (const b of TOWN_BUILDINGS) {
      const path = findPath(grid, TOWN_DEFAULT_SPAWN, { x: b.doorX, y: b.doorY });
      expect(path.length, `reachable door for ${b.id}`).toBeGreaterThanOrEqual(1);
      const end = path[path.length - 1];
      expect(Math.hypot(end.x - b.doorX, end.y - b.doorY), `arrive near ${b.id}`).toBeLessThan(48);
    }
  });

  it('严格人类与动物分离（§12.1）：小镇居民、花束客户与全部解析后的对话 NPC 均为真实人类', () => {
    // 25 位实名居民（74 号由 19 扩至 25）都在内容文件里登记为真实人类，各有自己的职业与日程
    expect(RESIDENT_SCHEDULES).toHaveLength(25);
    for (const schedule of RESIDENT_SCHEDULES) {
      expect(HUMAN_NPC_IDS, schedule.npcId).toContain(schedule.npcId);
      const def = content.npcs.get(schedule.npcId);
      expect(def, `resident ${schedule.npcId}`).toBeDefined();
      expect(isHumanNpc(def), `resident ${schedule.npcId} must be human`).toBe(true);
      expect(def?.titleEn?.length, `${schedule.npcId} job title`).toBeGreaterThan(0);
    }
    // 未知的 ID 不再被悄悄当成镇长
    expect(resolveHumanNpcId('nobody_here')).toBeNull();
    expect(resolveHumanNpcId('')).toBeNull();
    for (const npcId of BOUQUET_NPCS) {
      const def = content.npcs.get(npcId);
      expect(isHumanNpc(def), `bouquet customer ${npcId} must be human`).toBe(true);
    }
    // 公园动物均为真实动物物种，不包含任何人类台词字段
    expect(TOWN_PARK_ANIMALS.length).toBeGreaterThanOrEqual(3);
    for (const animal of TOWN_PARK_ANIMALS) {
      expect('lineEn' in animal).toBe(false);
    }
  });

  it('花园茶会任务通过莉莉对话推进步骤与好感度', () => {
    const save = freshSave(content);
    save.progress.storyFlags['done:story_first_decor'] = true;
    save.progress.unlocks.push('garden');
    applyAction(save, { type: 'startQuest', templateId: 'story_garden_tea', seed: 'm7-compat' }, content, {
      now: 1_780_000_000_000,
      journal: [],
    });
    const q = save.quests.find((x) => x.templateId === 'story_garden_tea')!;
    expect(q.stepIndex).toBe(0);
    // 当前花园茶会任务登记 fox，由莉莉回应对话。
    applyAction(save, { type: 'event', event: { type: 'talk', npc: 'lily' } }, content, {
      now: 1_780_000_001_000,
      journal: [],
    });
    expect(q.stepIndex).toBe(1);
    expect(save.npcs.friendship.lily).toBe(1);
    expect(save.npcs.friendship.fox).toBe(1);
  });
});
