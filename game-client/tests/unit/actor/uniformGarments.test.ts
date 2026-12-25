import { describe, expect, it } from 'vitest';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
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
});
