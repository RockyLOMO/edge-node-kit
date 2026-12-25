import { expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { freshSave, loadContent } from '../../helpers';

it('side shorts taper into the moving thighs without a hanging waist flap', () => {
  const content = loadContent();
  const { profile } = freshSave(content);
  const { dress, outerwear } = EMPTY_SLOT_IDS;
  for (const bodyType of ['girl', 'boy'] as const) {
    for (const facing of ['left', 'right'] as const) {
      const draw = (bottom: string) => renderCharacterSVG({
        appearance: { ...profile.appearance, bodyType },
        outfit: { ...profile.outfit, dress, top: 'top_rainbow_stripe', bottom, outerwear },
      }, content, { facing });
      for (const bottom of [EMPTY_SLOT_IDS.bottom, 'bottom_sport_shorts', 'bottom_denim_shorts', 'bottom_sailor_shorts']) {
        const svg = draw(bottom);
        const shell = svg.match(/class="layer-garment-hip"[^>]*><path d="([^"]+)"/)![1];
        const hips = [...svg.matchAll(/data-hip="([\d.]+),([\d.]+)"/g)];
        const widths = [...svg.matchAll(/class="rig-pants"[^>]*data-kind="shorts"[^>]*data-w="([\d.]+)"/g)].map((m) => m[1]);
        expect(hips).toHaveLength(2);
        expect(widths).toHaveLength(2);
        const [x, y] = hips[0].slice(1).map(Number);
        // The waist panel starts and finishes at its lower corners. At the shared
        // side-view hip, neither edge should hang beyond the articulated shorts.
        const [, left, low] = shell.match(/^M([\d.]+) ([\d.]+)/)!.map(Number);
        const right = Number(shell.match(/([\d.]+) [\d.]+$/)?.[1] ?? shell.match(/([\d.]+) [\d.]+ V[\d.]+$/)![1]);
        const radius = Math.max(...widths.map(Number)) / 2;
        expect(Math.abs(low - y)).toBeLessThanOrEqual(3);
        expect(Math.max(x - left, right - x)).toBeLessThanOrEqual(radius + 2);
        expect(right - left).toBeGreaterThanOrEqual(radius);
        expect(svg.includes('rig-skirt')).toBe(false);
      }
      expect(draw('bottom_tennis_pleats').includes('rig-skirt')).toBe(true);
    }
  }
});
