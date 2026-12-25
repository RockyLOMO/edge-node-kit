/**
 * 55 号 H-11「服饰遮挡与背带分层」结构专项：
 * - 背带裤（dress_overalls_denim）四个朝向 × 男女双身形的背带画法：正面两条竖带、背面两条交叉带、侧面一条竖带，
 *   坐标与 `clothingArt.ts strapsBibArt` 的合同一致；背带裤走 `.layer-overalls` 衣身层，不依赖旧连衣裙管线。
 * - 双肩包（carry.backpack.basic）四向层序：正面背体外轮廓在身体前、肩带压在身体/外衣之后；背面背体包在后背之上；
 *   侧面侧背体在身体之后、侧肩带在身体之上。顺序按生产渲染出的真实 DOM 文档序核对（不是按字符串猜）。
 * - 外套叠穿（jacket-tee）：外衣层 `.layer-outerwear` 文档序排在内搭 `.layer-top` 之后，且内层袖片按合同隐藏。
 *
 * 注：真实浏览器里的像素 alpha 覆盖率由 doc55.accessories.lab（外套 > 内搭 / 上衣 > 半裙 / 双肩包各向）判；
 * 本文件只钉结构与文档序，不冒充像素证据 / D12 视觉签收。
 */
import { describe, expect, it } from 'vitest';
import { parseFakeSvg } from '../../fakeSvg';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import type { CharacterEquippedBagsView } from '../../../src/renderers/inventory/bagArt';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import type { BodyType, FacingDir, Look } from '../../../src/core/types';
import { loadContent } from '../../helpers';
import { GARMENT_OUTFITS, lookOf } from '../../dynamic-visual/scenarios/doc55Garments.js';

const content = loadContent();
const BODY_TYPES: readonly BodyType[] = ['girl', 'boy'];
const FACINGS: readonly FacingDir[] = ['down', 'up', 'left', 'right'];

const outfitLook = (id: string, bodyType: BodyType): Look => {
  const entry = GARMENT_OUTFITS.find((o) => o.id === id);
  if (!entry) throw new Error(`unknown garment outfit ${id}`);
  return lookOf(entry, bodyType as 'girl' | 'boy');
};

function indexOfOrThrow(svg: string, needle: string, label: string): number {
  const at = svg.indexOf(needle);
  if (at < 0) throw new Error(`${label}: markup does not contain "${needle}"`);
  return at;
}

describe('55 号 H-11：背带裤背带结构与男女双身形', () => {
  const expectedStraps: Readonly<Record<FacingDir, readonly string[]>> = {
    down: ['M146 198 L146 226', 'M174 198 L174 226'],
    up: ['M146 198 L174 274', 'M174 198 L146 274'],
    right: ['M151 198 L151 228'],
    left: ['M151 198 L151 228'],
  };

  it('背带裤四向 × 男女：正面两条竖带 / 背面两条交叉带 / 侧面一条竖带，全部在 .layer-overalls 层内', () => {
    for (const bodyType of BODY_TYPES) {
      const look = outfitLook('overalls', bodyType);
      for (const facing of FACINGS) {
        const label = `overalls/${bodyType}/${facing}`;
        const svg = renderCharacterSVG(look, content, { facing, still: true, shadow: false });
        expect(svg, label).toContain('layer-modern-clothing');
        const root = parseFakeSvg(svg, 'svg');
        const layers = root.querySelectorAll('.layer-overalls');
        expect(layers, `${label}: 恰好一个 .layer-overalls 衣身层`).toHaveLength(1);
        const layer = layers[0]!;
        expect(layer.getAttribute('data-garment'), label).toBe('dress_overalls_denim');
        // 合同外的其它衣身层不应出现（背带裤是连体装）
        expect(root.querySelectorAll('.layer-top, .layer-outerwear, .layer-dress-body, .layer-skirt'), label).toEqual([]);
        const paths = [...layer.querySelectorAll('path')];
        const straps = paths
          .filter((p) => p.getAttribute('stroke-width') === '6')
          .map((p) => p.getAttribute('d'))
          .sort();
        expect(straps, `${label}: 背带裤背带描边`).toEqual([...expectedStraps[facing]].sort());
        if (facing === 'down' || facing === 'up') {
          // 正面 / 背面各把背带画在躯干上（至少两条带端点接近肩线 y=198）
          expect(straps.every((d) => d!.startsWith('M') && d!.includes(' 198 ')), label).toBe(true);
        }
        if (facing === 'up') {
          // 背面是交叉带：一条 146→174，一条 174→146（XY 交叉）
          expect(straps.some((d) => d!.startsWith('M146 198 L174 ')), label).toBe(true);
          expect(straps.some((d) => d!.startsWith('M174 198 L146 ')), label).toBe(true);
        }
        if (facing === 'right' || facing === 'left') {
          // 侧面只露出近侧一条背带（坐标 x=151），左右朝向镜像不改变几何
          expect(straps).toEqual(['M151 198 L151 228']);
        }
      }
    }
  });
});

describe('55 号 H-11：外套叠穿与双肩包层序', () => {
  it('jacket-tee 四向 × 男女：外衣层 .layer-outerwear 排在内搭 .layer-top 之后，内层袖片按合同隐藏', () => {
    for (const bodyType of BODY_TYPES) {
      const look = outfitLook('jacket-tee', bodyType);
      for (const facing of FACINGS) {
        const label = `jacket-tee/${bodyType}/${facing}`;
        const svg = renderCharacterSVG(look, content, { facing, still: true, shadow: false });
        const top = indexOfOrThrow(svg, 'class="layer-garment layer-top"', label);
        const outer = indexOfOrThrow(svg, 'class="layer-garment layer-outerwear"', label);
        expect(outer, `${label}: 外层衣身必须画在内搭之后`).toBeGreaterThan(top);
        // 长袖外套隐藏内层袖片：袖片描边里只有 outerwear_denim，没有 top_plain_star
        const sleeveTags = svg.match(/<path class="rig-sleeve-stroke"[^>]*>/g) ?? [];
        expect(sleeveTags.length, `${label}: 应有外套袖片`).toBeGreaterThan(0);
        expect(sleeveTags.every((tag) => tag.includes('data-garment="outerwear_denim"')), `${label}: 长袖外套隐藏内层袖片`).toBe(true);
      }
    }
  });

  it('双肩包四向 × 男女：背体 / 肩带 / 侧面层的真实 DOM 文档序符合前后遮挡', () => {
    const backBag = {
      instanceId: 'bp_h11',
      defId: 'carry.backpack.basic' as const,
      skinId: 'bag_unicorn_backpack',
      ownerId: 'p1',
      location: { kind: 'equipped' as const, slot: 'back' as const },
    };
    const equippedBags: CharacterEquippedBagsView = { backBag };
    for (const bodyType of BODY_TYPES) {
      const look = outfitLook('jacket-tee', bodyType);
      for (const facing of FACINGS) {
        const label = `backpack/${bodyType}/${facing}`;
        const svg = renderCharacterSVG(look, content, { facing, still: true, shadow: false, equippedBags });
        expect(svg, label).toContain('data-bag-id="bp_h11"');
        if (facing === 'down') {
          const behind = indexOfOrThrow(svg, 'class="layer-equipped-backpack-behind"', label);
          const straps = indexOfOrThrow(svg, 'class="layer-equipped-backpack-straps"', label);
          const body = indexOfOrThrow(svg, 'class="layer-dress layer-modern-clothing"', label);
          expect(behind, `${label}: 正面背体外轮廓在身体之前（身后被身体挡住）`).toBeLessThan(body);
          expect(straps, `${label}: 正面肩带在身体 / 外衣之后`).toBeGreaterThan(body);
          expect(straps, `${label}: 肩带在背体外轮廓之后`).toBeGreaterThan(behind);
        } else if (facing === 'up') {
          const body = indexOfOrThrow(svg, 'class="layer-back-body layer-modern-clothing"', label);
          const pack = indexOfOrThrow(svg, 'class="layer-equipped-backpack-back"', label);
          expect(pack, `${label}: 背面背体包在后背 / 外套之上`).toBeGreaterThan(body);
          expect(svg, `${label}: 背面不输出正面肩带层`).not.toContain('layer-equipped-backpack-straps');
        } else {
          const body = indexOfOrThrow(svg, 'class="layer-side-body layer-modern-clothing"', label);
          const side = indexOfOrThrow(svg, 'class="layer-equipped-backpack-side"', label);
          const strap = indexOfOrThrow(svg, 'class="layer-equipped-backpack-side-strap"', label);
          const nearArm = indexOfOrThrow(svg, 'class="rig-arm" data-limb="a"', label);
          const outer = indexOfOrThrow(svg, 'class="layer-garment layer-outerwear"', label);
          expect(svg.match(/layer-equipped-backpack-side-strap/g) ?? [], `${label}: 侧肩带只输出一次`).toHaveLength(1);
          expect(side, `${label}: 侧面侧背体在身体之后`).toBeLessThan(body);
          expect(strap, `${label}: 侧面肩带在身体与外套之后`).toBeGreaterThan(outer);
          expect(strap, `${label}: 侧面肩带在近侧手臂之前（从手臂内侧穿出）`).toBeLessThan(nearArm);
        }
      }
    }
  });

  it('双肩包侧面（旧连衣裙如 dress_cherry_blossom）：侧肩带在衣身之后、近侧手臂与袖子之前，且不重复输出', () => {
    const backBag = {
      instanceId: 'bp_legacy',
      defId: 'carry.backpack.basic' as const,
      skinId: 'bag_unicorn_backpack',
      ownerId: 'p1',
      location: { kind: 'equipped' as const, slot: 'back' as const },
    };
    const equippedBags: CharacterEquippedBagsView = { backBag };
    const cherryLook: Look = {
      appearance: { skin: 'cocoa', eyes: 'blue', bodyType: 'girl' },
      outfit: {
        ...outfitLook('jacket-tee', 'girl').outfit,
        dress: 'dress_cherry_blossom',
        top: EMPTY_SLOT_IDS.top,
        bottom: EMPTY_SLOT_IDS.bottom,
        outerwear: EMPTY_SLOT_IDS.outerwear,
        shoes: 'shoes_none',
        socks: 'socks_none',
        gloves: 'gloves_none',
        crown: 'crown_none',
      },
    };
    for (const facing of ['left', 'right'] as const) {
      for (const pose of ['stand', 'sit'] as const) {
        const label = `cherry-backpack/${facing}/${pose}`;
        const svg = renderCharacterSVG(cherryLook, content, { facing, pose, still: true, shadow: false, equippedBags });
        expect(svg.match(/layer-equipped-backpack-side-strap/g) ?? [], `${label}: 侧肩带只输出一次`).toHaveLength(1);
        const side = indexOfOrThrow(svg, 'class="layer-equipped-backpack-side"', label);
        const body = indexOfOrThrow(svg, 'class="layer-side-body', label);
        const strap = indexOfOrThrow(svg, 'class="layer-equipped-backpack-side-strap"', label);
        expect(side, `${label}: 侧背体在身体之前`).toBeLessThan(body);
        expect(strap, `${label}: 侧肩带在衣身之后`).toBeGreaterThan(body);
        if (pose === 'stand') {
          const nearArm = indexOfOrThrow(svg, 'class="rig-arm" data-limb="a"', label);
          expect(strap, `${label}: 侧肩带在近侧手臂之前`).toBeLessThan(nearArm);
          const nearSleeve = svg.indexOf('class="rig-sleeve" data-limb="a"');
          if (nearSleeve >= 0) expect(strap, `${label}: 侧肩带在近侧袖子之前`).toBeLessThan(nearSleeve);
        } else {
          // 坐姿女生：静态泡芙袖必须在肩带之上（晚于肩带出现）
          const puff = indexOfOrThrow(svg, '<ellipse cx="156" cy="212" rx="16" ry="14"', label);
          expect(strap, `${label}: 坐姿侧肩带在泡芙袖之前`).toBeLessThan(puff);
        }
      }
    }
  });

  it('12 套 §10.2 搭配都走真实分层衣身：至少一个 .layer-garment 衣身层，且没有空槽渲染成 unknown', () => {
    for (const entry of GARMENT_OUTFITS) {
      for (const bodyType of BODY_TYPES) {
        const look = lookOf(entry, bodyType as 'girl' | 'boy');
        const svg = renderCharacterSVG(look, content, { facing: 'down', still: true, shadow: false });
        const root = parseFakeSvg(svg, 'svg');
        const layers = root.querySelectorAll('.layer-garment');
        expect(layers.length, `${entry.id}/${bodyType}: 至少一个衣身层`).toBeGreaterThan(0);
        expect(layers.every((el) => Boolean(el.getAttribute('data-garment'))), `${entry.id}/${bodyType}: 衣身层带 data-garment`).toBe(true);
        for (const empty of Object.values(EMPTY_SLOT_IDS)) {
          expect(svg.includes(`data-garment="${empty}"`), `${entry.id}/${bodyType}: 空槽 ${empty} 不应成为衣身层`).toBe(false);
        }
        expect(svg, `${entry.id}/${bodyType}`).not.toContain('NaN');
        expect(svg, `${entry.id}/${bodyType}`).not.toContain('undefined');
      }
    }
  });
});
