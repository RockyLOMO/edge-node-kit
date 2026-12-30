import { describe, expect, it } from 'vitest';
import { renderCharacterRigPartSources, type RigSlicePartBundle } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';
import { runGait3DProperties } from './gait3dProperties';

/**
 * `gait3d` 3D 步态数学属性测试与部件源契约测试（供 TestHub 正式 Vitest 套件执行；本地不得直接运行 vitest）。
 * `gait3dProperties.ts` 只依赖 fast-check；部件源断言只调纯字符串 `renderCharacterRigPartSources`（零 DOM、零 Pixi 运行时依赖）。
 */
describe('gait3d 纯 3D 步态（fast-check 属性）', () => {
  it('随机 phase/blend/facing/kind/速度下满足有限性、骨长刚性、半周期镜像、支撑脚世界漂移 <0.05u 与 walk/run 指标', async () => {
    const report = await runGait3DProperties({ numRuns: 200, seed: 20261228 });
    const failed = report.results.filter((r) => !r.passed);
    expect(failed.map((r) => `${r.name}: ${r.error}`)).toEqual([]);
    expect(report.passed).toBe(true);
  });
});

describe('renderCharacterRigPartSources 四向同源绘本切片契约', () => {
  const content = loadContent();
  const bag = (slot: 'left_hand' | 'right_hand') => ({
    instanceId: 'b_' + slot,
    defId: 'carry.handbag.small' as const,
    skinId: 'bag_heart',
  });

  const stripDefs = (svg: string): string => svg.replace(/<defs>[\s\S]*?<\/defs>/g, '');

  it('统一 320×400 逻辑画布与 640×800（2× DPR）整数像素尺寸，且脚底锚点 (160,378)', () => {
    const b = renderCharacterRigPartSources({ outfit: { ...DEFAULT_OUTFIT, dress: 'dress_pink', hairStyle: 'hair_long' } }, content, {});
    expect(b.logicalWidth).toBe(320);
    expect(b.logicalHeight).toBe(400);
    expect(b.pixelWidth).toBe(640);
    expect(b.pixelHeight).toBe(800);
    expect(b.rasterScale).toBe(2);
    expect(b.groundAnchor).toEqual({ x: 160, y: 378 });
    expect(Object.keys(b.slices).sort()).toEqual(['down', 'right', 'up']); // left 不单独产切片，复用 right 镜像

    for (const view of ['down', 'up', 'right'] as const) {
      const sl: RigSlicePartBundle = b.slices[view];
      for (const partSvg of Object.values(sl.parts)) {
        expect(partSvg).toContain('viewBox="0 0 320 400"');
        expect(partSvg).toContain('width="640"');
        expect(partSvg).toContain('height="800"');
      }
      for (const side of ['left', 'right'] as const) {
        expect(sl.palms[side].svg).toContain('width="640" height="800"');
        expect(Number.isFinite(sl.palms[side].restAngleDeg)).toBe(true);
        expect(sl.legs[side].shoeSvg).toContain('width="640" height="800"');
        expect(sl.legs[side].shoeSvg.length).toBeGreaterThan(100);
      }
    }
  });

  it('正/侧切片含同源五官，背面 headBase 绝无正面眼睛五官；按朝向迟滞选切片时 left 镜像 right', () => {
    const b = renderCharacterRigPartSources({ outfit: { ...DEFAULT_OUTFIT, dress: 'dress_pink', hairStyle: 'hair_long' } }, content, {});
    const downFace = stripDefs(b.slices.down.parts.headBase);
    const sideFace = stripDefs(b.slices.right.parts.headBase);
    const upHead = stripDefs(b.slices.up.parts.headBase);
    expect(downFace.includes('eyeIris_')).toBe(true);
    expect(sideFace.includes('eyeIris_')).toBe(true);
    expect(upHead.includes('eyeIris_')).toBe(false);
    expect(upHead.includes('eyeGrad_')).toBe(false);
    expect(upHead.length).toBeGreaterThan(20); // 颈 + 耳皮肤
  });

  it('裤装无裙摆（hasContent.skirt=false）且双腿裤筒参数非空；裙装裙摆非空', () => {
    const pants = renderCharacterRigPartSources(
      { outfit: { ...DEFAULT_OUTFIT, dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight' } },
      content,
      {},
    );
    for (const view of ['down', 'up', 'right'] as const) {
      expect(pants.slices[view].hasContent.skirt).toBe(false);
      expect(pants.slices[view].legs.left.pant).not.toBeNull();
      expect(pants.slices[view].legs.right.pant).not.toBeNull();
    }
    const dress = renderCharacterRigPartSources({ outfit: { ...DEFAULT_OUTFIT, dress: 'dress_pink' } }, content, {});
    expect(dress.slices.down.hasContent.skirt).toBe(true);
    expect(dress.slices.down.legs.left.pant).toBeNull();
  });

  it('手提包挂在掌心 pivot 且不重复画进 torso/gear 壳片，背包单独走 gear 层', () => {
    const b = renderCharacterRigPartSources(
      { outfit: { ...DEFAULT_OUTFIT, dress: 'dress_pink' } },
      content,
      {
        equippedBags: {
          leftHandBag: bag('left_hand'),
          rightHandBag: bag('right_hand'),
          backBag: {
            instanceId: 'bp',
            defId: 'carry.backpack.basic',
            skinId: 'bag_unicorn_backpack',
          },
        },
      },
    );
    for (const view of ['down', 'up', 'right'] as const) {
      const sl = b.slices[view];
      for (const side of ['left', 'right'] as const) {
        const hi = sl.handItems[side];
        expect(hi).not.toBeNull();
        expect(hi!.svg).toContain('width="640" height="800"');
        // palms.pivot 是腕点，handItems.pivot 是掌心挂柄点（距腕约 PALM_OFFSET≈6 单位，二者不重合）
        const palmFromWrist = Math.hypot(hi!.pivot.x - sl.palms[side].pivot.x, hi!.pivot.y - sl.palms[side].pivot.y);
        expect(palmFromWrist).toBeGreaterThan(3);
        expect(palmFromWrist).toBeLessThan(12);
        // 手提包不重复混进躯干
        expect(stripDefs(sl.parts.torsoClothing).includes('bag_heart')).toBe(false);
      }
    }
  });
});
