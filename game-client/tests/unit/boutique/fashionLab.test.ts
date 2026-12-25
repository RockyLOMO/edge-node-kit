import { expect, it } from 'vitest';
import { FASHION_SAMPLES } from '../../dynamic-visual/scenarios/fashionSamples';
import {
  STUDIO_OUTFITS, GARMENT_BODY_TYPES, GARMENT_FACINGS, GARMENT_GAITS, buildGarmentCase,
} from '../../dynamic-visual/scenarios/doc55Garments';
import { buildGarmentLabCase } from '../../dynamic-visual/scenarios/doc55GarmentsLab';
import { buildGarmentContinuousCase } from '../../dynamic-visual/scenarios/doc55GarmentsContinuous';

it('70 号实验室使用独立样衣，固定相位与 1×/0.25× 连续样本共用实际成衣和 D13 袖片合同', () => {
  const ids = new Set<string>();
  expect(STUDIO_OUTFITS).toHaveLength(12);
  for (const [index,entry] of STUDIO_OUTFITS.entries()) {
    const {cut, ref} = FASHION_SAMPLES[index];
    expect(entry.look.outfit[cut.slot]).toBe(ref);
    for (const body of GARMENT_BODY_TYPES) for (const dir of GARMENT_FACINGS) for (const gait of GARMENT_GAITS) {
      const seed = 700_000 + ids.size;
      const node = buildGarmentCase(entry.id, body, gait, dir, seed);
      const lab = buildGarmentLabCase(entry.id, body, gait, dir, seed);
      const play = buildGarmentContinuousCase(body, gait, dir, seed, entry.id);
      ids.add(node.id); ids.add(lab.id); ids.add(play.id);
      expect(lab.parameters.outfit).toEqual(entry.look.outfit);
      expect(play.parameters.outfit).toEqual(lab.parameters.outfit);
      expect(node.parameters.garmentBindings).toEqual(lab.parameters.garmentBindings);
      expect(play.parameters.garmentBindings).toEqual(lab.parameters.garmentBindings);
      expect(lab.parameters.garmentBindings).not.toEqual([]);
      expect(play.timeline).toMatchObject({speeds:[1,.25], cycles:3});
    }
  }
  expect(ids.size).toBe(12*2*4*3*3);
},30_000);
