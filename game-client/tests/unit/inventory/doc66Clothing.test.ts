import { describe, expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();
const { profile } = freshSave(content);

const OUTER_PANTS = [
  { id: 'bottom_relaxed_denim_shorts', fitted: 'bottom_denim_shorts', part: 'thigh' },
  { id: 'bottom_relaxed_cargo_shorts', fitted: 'bottom_cargo_shorts', part: 'thigh' },
  { id: 'bottom_relaxed_chinos', fitted: 'bottom_chinos', part: 'shin' },
  { id: 'bottom_relaxed_cargo_pants', fitted: 'bottom_cargo_pants', part: 'shin' },
] as const;

function tubeWidths(markup: string, part: 'thigh' | 'shin'): readonly number[] {
  const kind = part === 'thigh' ? 'shorts' : 'pants';
  const pattern = new RegExp(`class="rig-pants"[^>]*data-kind="${kind}"[^>]*data-w="([\\d.]+)"`, 'g');
  return [...markup.matchAll(pattern)].map((match) => Number(match[1]));
}

describe('贴身裤装与有裤筒的外穿款', () => {
  it.each(OUTER_PANTS)('$id 以独立商品上架，保留旧版型 ID 和存档', ({ id, fitted }) => {
    const original = content.item(fitted);
    const relaxed = content.item(id);
    expect(original?.zh).toContain('紧身');
    expect(original?.en).toContain('fitted');
    expect(relaxed?.zh).toContain('宽松');
    expect(relaxed?.en).toContain('relaxed');
    expect(relaxed).toMatchObject({ slot: 'bottom', geometryId: id, assetId: `item.${id}` });
    expect(relaxed!.price).toBeGreaterThan(0);
    const icon = renderItemIconSVG(relaxed!);
    expect(icon).toContain(`data-garment="${id}"`);
    expect(icon).toContain('class="garment-leg-opening"');
  });

  it.each(OUTER_PANTS)('$id 男女四向均有宽裤筒和独立裤脚边', ({ id, fitted, part }) => {
    for (const bodyType of ['girl', 'boy'] as const) {
      for (const facing of ['down', 'up', 'left', 'right'] as const) {
        const draw = (bottom: string) => renderCharacterSVG({
          appearance: { ...profile.appearance, bodyType },
          outfit: { ...profile.outfit, ...EMPTY_SLOT_IDS, top: 'top_plain_star', bottom },
        }, content, { facing });
        const outerSvg = draw(id);
        const fittedSvg = draw(fitted);
        const widths = tubeWidths(outerSvg, part);
        const fittedWidths = tubeWidths(fittedSvg, part);
        expect(widths).toHaveLength(2);
        expect(fittedWidths).toHaveLength(2);
        // 宽松款裤筒须严格宽于紧身款：当前宽松工装裤比紧身款宽 1u（data-w 28 对 27、男 29 对 28），不要求差值 >1
        widths.forEach((width, i) => expect(width).toBeGreaterThan(fittedWidths[i]));
        expect(outerSvg.match(/class="garment-leg-opening"/g)).toHaveLength(2);
        expect(fittedSvg).not.toContain('class="garment-leg-opening"');
        expect(draw(EMPTY_SLOT_IDS.bottom)).not.toContain('class="garment-leg-opening"');
      }
    }
  });
});
