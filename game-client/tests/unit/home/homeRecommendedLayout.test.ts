/**
 * 53 号 §12.1 U09：Recommended Layout / 推荐布局 across 3 主题 × 4 宠物、缺件不强买/不免费赠、不借用他房实例、可撤销与重复应用幂等。
 */
import { describe, expect, it } from 'vitest';
import { recommendHome } from '../../../src/core/home/homeStarterLayout';
import { apply, freshSave, loadContent } from '../../helpers';

const content = loadContent();

describe('53 号 U09（homeRecommendedLayout）：推荐布局 12 组合与库存/货币守恒', () => {
  it('覆盖 3 主题 × 4 宠物：已摆状态保留、反复推荐幂等且零货币/库存变动', () => {
    for (const themeId of ['strawberry', 'starry', 'garden']) {
      for (const petKind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
        const save = freshSave(content, `rec_${themeId}_${petKind}`, { themeId, petKind });
        const floorLamp = save.rooms[0].furniture.find((f) => f.furnitureId === 'floor_lamp')!;
        floorLamp.state = { on: true };
        const beforeInv = structuredClone(save.inventory);

        const prevPlaced = structuredClone(save.rooms[0].furniture);
        // 保留已摆落地灯及其开关状态，其余家具收进背包，验证推荐布局恢复全部家具且不丢灯状态
        save.rooms[0].furniture = [floorLamp];
        const preview = recommendHome(content, save);
        expect(preview.missing).toHaveLength(0);
        expect(preview.stored).toHaveLength(0);

        apply(save, { type: 'recommendHome' }, content);
        expect(save.rooms[0].furniture.find((f) => f.instanceId === floorLamp.instanceId)?.state).toEqual({ on: true });
        expect(save.inventory).toEqual(beforeInv);

        const afterFirst = structuredClone(save.rooms[0].furniture);
        apply(save, { type: 'recommendHome' }, content);
        expect(save.rooms[0].furniture).toEqual(afterFirst);
        expect(afterFirst).toHaveLength(prevPlaced.length);
      }
    }
  });

  it('不从其他房间（如烘焙坊）借用实例，仅按缺失列表诚实提示且支持完整撤销', () => {
    const save = freshSave(content, 'rec_bakery_lock', { themeId: 'strawberry', petKind: 'cat' });
    const bakery = save.rooms.find((r) => r.roomId.endsWith(':bakery'))!;
    const floorLamp = save.rooms[0].furniture.find((f) => f.furnitureId === 'floor_lamp')!;
    // 把落地灯放到烘焙坊，从小屋收走并删掉旧电视，模拟跨房间独占 + 老档缺件
    save.rooms[0].furniture = save.rooms[0].furniture.filter(
      (f) => f.instanceId !== floorLamp.instanceId && f.furnitureId !== 'tv_console',
    );
    save.inventory.furniture = save.inventory.furniture.filter((f) => f.furnitureId !== 'tv_console');
    bakery.furniture.push({ ...floorLamp, x: 2, y: 2 });

    const before = structuredClone(save);
    const preview = recommendHome(content, save);
    expect(preview.missing).toEqual(expect.arrayContaining(['tv_console', 'floor_lamp']));
    expect(save).toEqual(before);

    apply(save, { type: 'recommendHome' }, content);
    expect(save.rooms[0].furniture.some((f) => f.instanceId === floorLamp.instanceId)).toBe(false);
    expect(save.rooms[0].furniture.some((f) => f.furnitureId === 'tv_console')).toBe(false);
    expect(bakery.furniture.some((f) => f.instanceId === floorLamp.instanceId)).toBe(true);
    expect(save.inventory.coins).toBe(before.inventory.coins);

    apply(save, { type: 'undoRecommendedHome', previous: before.rooms[0].furniture }, content);
    expect(save.rooms[0].furniture).toEqual(before.rooms[0].furniture);
    expect(save.inventory).toEqual(before.inventory);
  });
});
