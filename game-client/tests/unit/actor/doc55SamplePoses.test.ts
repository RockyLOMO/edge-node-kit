/**
 * 55 号 §10.2 固定 12 组搭配的静态多姿态矩阵（H-11 收口）：
 * 18 套搭配 × 2 身形（女 / 男）× 4 朝向 × 5 个真实静态姿态（站 / 坐 / 躺床 / 持伞 / 推车）= 720 个组合检查项。
 * 加上动态服饰矩阵（doc55.garments：18 × 2 × 3 步态 × 4 朝向 = 432 个走 / 跑 / 蹦组合，每组合 32 相位 + 接缝），
 * 合计 1152 个组合检查项（§10.2 的 ≥768 口径）。
 *
 * 静态姿态全部用真实生产渲染 `renderCharacterSVG`（不是拼数据）：
 * - 站 / 躺床 / 持伞 / 推车：`pose: 'stand'`，其中躺床带 `sleeping: true, expression: 'sleepy'`（roomScene.ts 床铺的真实调用），
 *   持伞带 `equippedBags: { rightHandheldId: 'umbrella_basic' }`，推车带 `prop: 'cart'`；
 * - 坐：`pose: 'sit'`（椅子 / 沙发坐姿；此时生产渲染不输出 rig 节点，袖片走静态描边）。
 *
 * 每个组合核对：
 * 1. 合法 SVG，无 NaN / undefined，真的走 55 号新服饰管线（layer-modern-clothing）；
 * 2. 独立预期合同（穿搭 + GarmentSpec）要求的每个衣身层（.layer-garment[data-garment]）都在；
 * 3. 袖片层数对得上：站 / 躺床 / 持伞 / 推车按 `.rig-sleeve-stroke` 的骨段条数，坐姿按静态 `<path data-garment>` 条数；
 * 4. 姿态约束：坐姿无 rig 节点（rig-arm / rig-shin / rig-sleeve-stroke）；躺床脱鞋（无 .layer-shoe）；
 *    持伞的 umbrella_basic 在身体层之后；推车有 prop-cart；⑫ 非对称头饰保留花朵发夹（layer-crown）；
 * 5. 角色 / 衣身不因性别或朝向被吞掉（2 身形 × 4 向逐个真渲染）。
 *
 * 说明：这是几何 / 结构 / 层级层断言，不冒充像素验收；D12 视觉审阅仍按框架口径保持 BLOCKED，需人工签收。
 */
import { describe, expect, it } from 'vitest';
import type { CharacterRenderOptions } from '../../../src/renderers/actor/character';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { loadContent } from '../../helpers';
import { expectedGarmentContract } from '../../dynamic-visual/garmentContract.js';
import {
  GARMENT_BODY_TYPES,
  GARMENT_FACINGS,
  GARMENT_MATRIX_COUNTS,
  GARMENT_OUTFITS,
  lookOf,
  type GarmentBodyType,
} from '../../dynamic-visual/scenarios/doc55Garments.js';

type StaticPoseSpec = {
  readonly id: string;
  readonly label: string;
  readonly options: Omit<CharacterRenderOptions, 'facing'>;
  readonly rig: boolean;
};

/** 5 个 §10.2 静态姿态（走 / 跑 / 蹦 3 个动态步态在 doc55.garments / doc55.garments.lab 各 432 案覆盖） */
export const GARMENT_STATIC_POSES: readonly StaticPoseSpec[] = [
  { id: 'stand', label: '站', options: { pose: 'stand', still: true, shadow: false }, rig: true },
  { id: 'sit', label: '坐', options: { pose: 'sit', still: true, shadow: false }, rig: false },
  {
    id: 'bed',
    label: '躺床',
    options: { pose: 'stand', sleeping: true, expression: 'sleepy', still: true, shadow: false },
    rig: true,
  },
  {
    id: 'umbrella',
    label: '持伞',
    options: { pose: 'stand', equippedBags: { rightHandheldId: 'umbrella_basic' }, still: true, shadow: false },
    rig: true,
  },
  { id: 'cart', label: '推车', options: { pose: 'stand', prop: 'cart', still: true, shadow: false }, rig: true },
];

export const GARMENT_STATIC_MATRIX_COUNTS = {
  outfits: GARMENT_OUTFITS.length,
  bodyTypes: GARMENT_BODY_TYPES.length,
  facings: GARMENT_FACINGS.length,
  poses: GARMENT_STATIC_POSES.length,
  cases: GARMENT_OUTFITS.length * GARMENT_BODY_TYPES.length * GARMENT_FACINGS.length * GARMENT_STATIC_POSES.length,
} as const;

describe('18 组搭配 × 2 身形 × 4 朝向 × 静态姿态矩阵', () => {
  const content = loadContent();

  it('组合口径：静态 720 + 动态 432 = 1152 个组合检查项（≥ 768 的固定口径）', () => {
    expect(GARMENT_STATIC_MATRIX_COUNTS).toMatchObject({ outfits: 18, bodyTypes: 2, facings: 4, poses: 5, cases: 720 });
    expect(GARMENT_MATRIX_COUNTS.cases).toBe(432);
    expect(GARMENT_STATIC_MATRIX_COUNTS.cases + GARMENT_MATRIX_COUNTS.cases).toBe(1152);
    // 各套搭配：每套都必须真有袖子层，才进得了动态 + 静态服饰组合矩阵
    for (const entry of GARMENT_OUTFITS) {
      const expectation = expectedGarmentContract(entry.look.outfit);
      expect(expectation.sleeves.length, `${entry.id}: 必须有袖子层（含短 / 中 / 长袖）`).toBeGreaterThan(0);
    }
  });

  it('18 套搭配 × 2 身形 × 4 向 × 5 静态姿态（720 项）全部走真实生产渲染并通过层级 / 姿态约束', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const entry of GARMENT_OUTFITS) {
      const expectation = expectedGarmentContract(entry.look.outfit);
      const expectedLayerIds = new Set(expectation.layers.map((layer) => layer.garmentId));
      const hasShoes = entry.look.outfit.shoes !== EMPTY_SLOT_IDS.shoes && entry.look.outfit.shoes !== '';
      for (const bodyType of GARMENT_BODY_TYPES as readonly GarmentBodyType[]) {
        const look = lookOf(entry, bodyType);
        for (const facing of GARMENT_FACINGS) {
          for (const pose of GARMENT_STATIC_POSES) {
            checked += 1;
            const label = `${entry.id}/${bodyType}/${facing}/${pose.id}`;
            const svg = renderCharacterSVG(look, content, { ...pose.options, facing });
            const fail = (message: string): void => {
              failures.push(`${label}: ${message}`);
            };
            if (!svg.startsWith('<svg') || !svg.includes('</svg>')) fail('不是合法 SVG');
            if (svg.includes('NaN')) fail('SVG 含 NaN');
            if (svg.includes('undefined')) fail('SVG 含 undefined');
            if (!svg.includes('layer-modern-clothing')) fail('没有走 55 号新服饰管线（缺 layer-modern-clothing）');
            // 身体层：独立预期合同里的每件衣身都在 .layer-garment[data-garment] 里
            for (const layer of expectation.bodyLayers) {
              const re = new RegExp(`class="layer-garment[^"]*"[^>]*data-garment="${layer.garmentId}"`);
              if (!re.test(svg)) fail(`缺衣身层 .layer-garment[data-garment="${layer.garmentId}"]`);
            }
            // 袖片层：站 / 躺床 / 持伞 / 推车是 rig 姿态，坐着是静态姿态。
            // 每层合同袖子在左右两臂上都真的有描边（每件衣服有多条描边：白描边 + 主色 + 装饰），
            // 且不允许出现合同外的袖片（例如被长袖外套隐藏的内层袖片露出来）。
            if (pose.rig) {
              if (!svg.includes('rig-arm')) fail('rig 姿态缺 rig-arm');
              const rigStrokes: { limb: Set<string>; garments: Set<string> } = { limb: new Set(), garments: new Set() };
              for (const tag of svg.match(/<path class="rig-sleeve-stroke"[^>]*>/g) ?? []) {
                const garment = /data-garment="([^"]+)"/.exec(tag)?.[1];
                const limb = /data-limb="([^"]+)"/.exec(tag)?.[1];
                if (garment) rigStrokes.garments.add(garment);
                if (limb) rigStrokes.limb.add(`${limb}:${garment}`);
              }
              if (rigStrokes.garments.size === 0) fail('rig 姿态没有任何 rig-sleeve-stroke');
              for (const layer of expectation.layers) {
                for (const limb of ['a', 'b'] as const) {
                  if (!rigStrokes.limb.has(`${limb}:${layer.garmentId}`)) fail(`手臂 ${limb} 缺袖片层 ${layer.garmentId} 的 rig-sleeve-stroke`);
                }
              }
              for (const garment of rigStrokes.garments) {
                if (!expectedLayerIds.has(garment)) fail(`出现合同外的袖片层 ${garment}`);
              }
            } else {
              if (svg.includes('rig-sleeve-stroke')) fail('坐姿不应输出 rig-sleeve-stroke');
              if (svg.includes('rig-arm')) fail('坐姿不应输出 rig-arm');
              if (svg.includes('rig-shin')) fail('坐姿不应输出 rig-shin');
              const staticPaths: string[] = [...svg.matchAll(/<path data-garment="([^"]+)"/g)].map((m) => m[1]!);
              if (staticPaths.length === 0) fail('坐姿没有任何静态袖片 path');
              for (const layer of expectation.layers) {
                const n = staticPaths.filter((id) => id === layer.garmentId).length;
                if (n < 2) fail(`坐姿静态袖片层 ${layer.garmentId} 只有 ${n} 条 path（应覆盖左右两臂）`);
              }
              for (const garment of new Set(staticPaths)) {
                if (!expectedLayerIds.has(garment)) fail(`坐姿出现合同外的静态袖片层 ${garment}`);
              }
            }
            // 姿态专项约束
            if (pose.id === 'bed') {
              if (svg.includes('class="layer-shoe')) fail('躺床应视觉脱鞋（不应出现 .layer-shoe）');
              if (hasShoes && svg.includes(`data-shoe="${entry.look.outfit.shoes}"`)) fail('躺床仍画出了存档鞋子');
            }
            if (pose.id === 'umbrella') {
              const itemAt = svg.indexOf('class="layer-equipped-handheld"');
              if (itemAt < 0) fail('持伞缺 layer-equipped-handheld');
              if (!svg.includes('data-handheld-id="umbrella_basic"')) fail('持伞缺 data-handheld-id="umbrella_basic"');
              const bodyAt = Math.max(
                svg.indexOf('layer-modern-clothing'),
                svg.indexOf('class="layer-back-body'),
                svg.indexOf('class="layer-side-body'),
              );
              // 右手持伞：朝右 / 正面 / 背面时右手在近侧（物品在身体层之后）；朝左时右手是远侧手，
              // 按 sideViewContent 的既有遮挡规则远侧物品画在身体层之前。
              const expectBehind = facing === 'left';
              if (itemAt >= 0 && bodyAt >= 0) {
                if (expectBehind && itemAt > bodyAt) fail('朝左时远侧右手的伞应排在身体层之前（被身体挡住）');
                if (!expectBehind && itemAt < bodyAt) fail('伞图层排在身体层之前（近侧手持物应可见）');
              }
            }
            if (pose.id === 'cart') {
              if (!/class="layer-prop prop-cart-/.test(svg)) fail('推车缺 layer-prop prop-cart-*');
            }
            // ⑫ 非对称头饰（花朵发夹）保留真实头饰节点
            if (entry.id === 'sweater-kilt' && !svg.includes('data-headwear="crown_clip_flower"')) {
              fail('⑫ 缺非对称头饰 crown_clip_flower 的 layer-crown');
            }
          }
        }
      }
    }
    expect(checked).toBe(720);
    expect(failures, [`静态姿态矩阵失败 ${failures.length} 项`, ...failures.slice(0, 40)].join('\n')).toEqual([]);
  });
});
