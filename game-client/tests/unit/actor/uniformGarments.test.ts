import { describe, expect, it } from 'vitest';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { humanActorInnerMarkup } from '../../../src/ui/scene/actor/worldActorNode';
import { loadContent } from '../../helpers';

const content = loadContent();
const FACINGS = ['down', 'up', 'left', 'right'] as const;
const GESTURES = [undefined, 'point', 'pat', 'offer_cash'] as const;

describe('统一衣饰管线职业制服回归（超市店员 & 店长 Leo）', () => {
  it('supermarket_staff 在女孩/男孩（含 dress_none）四向及手势下不透空、不黑裙、带可动袖片', () => {
    for (const bodyType of ['girl', 'boy'] as const) {
      for (const dress of ['dress_none', DEFAULT_OUTFIT.dress]) {
        const look = {
          appearance: { skin: 'peach' as const, eyes: 'violet' as const, bodyType },
          outfit: { ...DEFAULT_OUTFIT, dress },
        };
        for (const facing of FACINGS) {
          for (const gesture of GESTURES) {
            const svg = renderCharacterSVG(look, content, {
              uniform: 'supermarket_staff',
              facing,
              gesture,
              prop: gesture === 'offer_cash' ? 'cart' : 'none',
            });
            const label = `${bodyType}/${dress}/${facing}/${gesture ?? 'idle'}`;
            expect(svg, label).toContain('data-uniform="supermarket_staff"');
            expect(svg, label).toContain('rig-sleeve-stroke');
            expect(svg, label).not.toMatch(/stop-color="none"/i);
            expect(svg, label).not.toContain('url(#dressGrad_');
            expect(svg, label).not.toMatch(/<path[^>]*class="[^"]*torso[^"]*"[^>]*fill="none"/i);
          }
        }
      }
    }
  });

  it('supermarket 店长 Leo 四向及手势下袖片随臂转动，正背面浅色衬衫一致，无珍珠项链与背面粉弧', () => {
    const leoLook = {
      appearance: { skin: 'tan' as const, eyes: 'brown' as const, bodyType: 'boy' as const },
      outfit: { ...DEFAULT_OUTFIT, dress: 'dress_none' },
    };
    for (const facing of FACINGS) {
      for (const gesture of GESTURES) {
        const svg = renderCharacterSVG(leoLook, content, {
          uniform: 'supermarket',
          facing,
          gesture,
          prop: gesture === 'offer_cash' ? 'cart' : 'none',
        });
        const label = `leo/${facing}/${gesture ?? 'idle'}`;
        expect(svg, label).toContain('data-uniform="supermarket"');
        expect(svg, label).toContain('rig-sleeve-stroke');
        expect(svg, label).not.toMatch(/stop-color="none"/i);
        expect(svg, label).not.toContain('url(#dressGrad_');
        // 白色衬衫与深绿长裤在正面与背面均存在，不再出现背面被硬编码成亮绿 #10B981 上衣
        expect(svg, label).toContain('#FFFFFF');
        expect(svg, label).toContain('#065F46');
        if (facing === 'up') {
          expect(svg, label).not.toContain('fill="#10B981"');
          expect(svg, label).not.toContain('#F472B6');
        }
        if (facing === 'down') {
          expect(svg, label).not.toContain('#F9A8D4');
        }
      }
    }
  });

  it('74 指路 point 手势在四向分组里都含真实手臂与手掌（侧/背面不产出 0 尺寸空组）', () => {
    const html = humanActorInnerMarkup(content, {
      look: { outfit: { ...DEFAULT_OUTFIT, bag: 'bag_none', wand: 'wand_none' }, appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' } },
      gesture: 'point',
      directionalGesture: true,
    });
    const blocks = html.split('<g class="dir-view ');
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    const seen = new Set<string>();
    for (const block of blocks.slice(1)) {
      const dirClass = block.slice(0, block.indexOf('>'));
      if (!dirClass.startsWith('dir-down') && !dirClass.startsWith('dir-up') && !dirClass.startsWith('dir-side')) continue;
      seen.add(dirClass);
      const m = /<g class="layer-gesture" data-gesture="point">([\s\S]*?)<\/g>\s*(?:<g|<\/g>)/.exec(block);
      // 取整个标记组（含内部嵌套 <g>）：直接统计标记起点后的 path/ellipse 数量
      const start = block.indexOf('data-gesture="point"');
      expect(start, dirClass).toBeGreaterThanOrEqual(0);
      const tail = block.slice(start, start + 12000);
      const groupEnd = tail.indexOf('</g>');
      expect(groupEnd, dirClass).toBeGreaterThan(0);
      const inner = tail.slice(0, groupEnd);
      expect(inner, dirClass).toMatch(/<path[^>]*d="M[^"]{20,}"/);
      void m;
    }
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it('公交司机制服与售票制服背面统一层含非零高度几何（纯水平描边线 bbox 高度为 0 判不可见）', () => {
    for (const uniform of ['bus_driver', 'bus_clerk'] as const) {
      const svg = renderCharacterSVG({ outfit: { ...DEFAULT_OUTFIT, bag: 'bag_none', wand: 'wand_none' } }, content, {
        uniform, facing: 'up', pose: 'stand', still: true,
      });
      const re = new RegExp(`<g class="layer-uniform" data-uniform="${uniform}">([\\s\\S]*?)</g>`, 'g');
      const groups = [...svg.matchAll(re)];
      expect(groups.length, uniform).toBeGreaterThanOrEqual(1);
      for (const g of groups) {
        const inner = g[1];
        // 必须含闭合填充面片或矩形（非单条水平线）
        const hasArea = /<rect\b/.test(inner) || /<path[^>]*\bZ\b[^>]*fill=/.test(inner) || /<path[^>]*fill="(?!none)[^"]+"/.test(inner);
        expect(hasArea, `${uniform} back group ${inner}`).toBe(true);
        const nums = (inner.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
        const ys = nums.filter((_, idx) => idx % 2 === 1).concat([...inner.matchAll(/\by="([\d.]+)"\s+height="([\d.]+)"/g)].flatMap(m => [Number(m[1]), Number(m[1]) + Number(m[2])]));
        expect(Math.max(...ys) - Math.min(...ys), `${uniform} y span`).toBeGreaterThanOrEqual(6);
      }
    }
  });
});
