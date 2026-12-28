import { describe, expect, it } from 'vitest';
import { readJson, loadContent } from '../../helpers';
import { CITIZEN_PRESETS, SIX_CITIZEN_PRESET_IDS, resolveEffectiveNpcLook } from '../../../src/core/actor/humanLooks';
import { isHumanNpc } from '../../../src/core/actor/humanNpcs';
import { validResidentStyle } from '../../../src/core/actor/residentStyle';
import { splitPaletteSuffix } from '../../../src/renderers/actor/clothingPalettes';
import { isFreeToUse } from '../../../../shared/actor/clothing';
import { humanActorArtKey } from '../../../src/ui/scene/actor/worldActorNode';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { renderCharacter4DirInner, renderCharacterSVG } from '../../../src/renderers/actor/character';
import type { ItemDef, Look, NpcDef } from '../../../src/core/types';

const content = loadContent();
const raw = readJson('content/npcs.json') as { npcs: NpcDef[] };
const humans = raw.npcs.filter(isHumanNpc);
const itemOf = (id: string): ItemDef => {
  const item = content.item(id);
  expect(item, `${id} must exist in the catalogue`).toBeDefined();
  return item as ItemDef;
};

function assertWearable(outfit: Look['outfit'], slot: keyof Look['outfit'], label: string): ItemDef {
  const id = outfit[slot] as string | undefined;
  expect(id, `${label}.${slot} must be explicit`).toBeDefined();
  const item = itemOf(id as string);
  expect(item.slot, `${label}.${slot} -> ${id} has the wrong slot`).toBe(slot);
  expect(item.price, `${label}.${slot} -> ${id} must be a free item`).toBe(0);
  return item;
}

describe('55 号 §7：NPC 基础装（npcs.json + 匿名来客预设）', () => {
  it('74 号 25 位实名居民的 300 对组合都有两项以上非配色差异', () => {
    expect(humans).toHaveLength(25);
    expect(new Set(humans.map(n => n.bodyProfile)).size).toBe(6);
    const shapes = humans.map(n => {
      const { appearance, outfit } = n.look;
      expect(validResidentStyle(appearance.styling), n.id).toBe(true);
      for (const id of Object.values(outfit)) {
        if (!id.endsWith('_none')) expect(isFreeToUse(itemOf(id)), n.id + '/' + id).toBe(true);
      }
      for (const facing of ['down', 'left', 'right', 'up'] as const) {
        const svg = renderCharacterSVG(n.look, content, { facing, still: true, bodyProfile: n.bodyProfile });
        expect(svg, n.id + '/' + facing).not.toMatch(/NaN|undefined|Infinity/);
        if (facing === 'down' && appearance.styling?.face) expect(svg).toContain('resident-head-detail');
      }
      const garment = [outfit.top, outfit.dress, outfit.bottom, outfit.outerwear]
        .map(id => splitPaletteSuffix(id ?? '').baseId).join('/');
      return [outfit.hairStyle, appearance.styling?.face, garment,
        [appearance.styling?.accessory, splitPaletteSuffix(outfit.crown ?? '').baseId].join('/')];
    });
    let count = 0;
    for (let i = 0; i < shapes.length; i++) for (let j = i + 1; j < shapes.length; j++) {
      const differences = shapes[i].filter((v, k) => shapes[j][k] !== v).length;
      expect(differences, `${humans[i].id} / ${humans[j].id}`).toBeGreaterThanOrEqual(2);
      count++;
    }
    expect(count).toBe(300);
  });

  it('雨果和布朗的外套不同，临时染发不会摘掉半月镜或写回基础形象', () => {
    const hugo = resolveEffectiveNpcLook(content, 'hugo', null, 0)!.look;
    const brown = resolveEffectiveNpcLook(content, 'brown', null, 0)!.look;
    expect(hugo.outfit).toMatchObject({ outerwear: 'outerwear_stand_p14', bottom: 'bottom_turnup_p17' });
    expect(brown.outfit.outerwear).toBe('outerwear_shawl_p20');
    const styled = resolveEffectiveNpcLook(content, 'hugo', null, 0, { hairColor: 'hairc_brown' })!.look;
    expect(styled.appearance.styling?.hair).toBeUndefined();
    expect(styled.appearance.styling?.face).toBe('half-moon');
    expect(hugo.appearance.styling).toMatchObject({ hair: 'snow', face: 'half-moon' });
  });

  it('同一服装下的发束、脸部细节、配饰分别使世界人物的美术缓存失效', () => {
    const base = humans[0].look;
    const key = (styling: Look['appearance']['styling']) => humanActorArtKey({
      look: { ...base, appearance: { ...base.appearance, styling } },
    });
    const keys = [key(undefined), key({ hair: 'snow' }), key({ face: 'square' }), key({ accessory: 'bow' })];
    expect(new Set(keys).size).toBe(keys.length);
    expect(key({ face: 'square' })).toBe(keys[2]);
  });

  it('every human NPC keeps its uniform assignment', () => {
    const uniforms: Record<string, string | undefined> = Object.fromEntries(raw.npcs.map((n) => [n.id, n.uniform]));
    expect(uniforms.leo).toBe('supermarket');
    expect(uniforms.ethan).toBe('bakery');
    expect(uniforms.anna).toBe('hair_salon');
    expect(uniforms.lily).toBe('boutique');
    expect(uniforms.owen).toBe('security_guard');
    expect(uniforms.grace).toBe('bank_teller_f');
    expect(uniforms.david).toBe('bank_teller_m');
    expect(uniforms.sam).toBe('supermarket_staff');
    expect(uniforms.mia).toBe('food_staff');
  });

  it('every boy / man in npcs.json wears explicit free top + bottom instead of a dress', () => {
    const males = humans.filter((n) => n.look.appearance.bodyType === 'boy');
    expect(males.length).toBeGreaterThanOrEqual(8);
    for (const npc of males) {
      const outfit = npc.look.outfit;
      expect(outfit.dress, `${npc.id} must not wear a dress`).toBe('dress_none');
      assertWearable(outfit, 'top', npc.id);
      assertWearable(outfit, 'bottom', npc.id);
      if (outfit.outerwear !== undefined) assertWearable(outfit, 'outerwear', npc.id);
      if (outfit.socks !== undefined) assertWearable(outfit, 'socks', npc.id);
      assertWearable(outfit, 'shoes', npc.id);
    }
  });

  it('all NPC look items are free, exist, and sit in their declared slot', () => {
    for (const npc of raw.npcs) {
      const outfit = npc.look.outfit;
      for (const [slot, id] of Object.entries(outfit)) {
        if (typeof id !== 'string' || id.endsWith('_none')) continue;
        const item = itemOf(id);
        expect(item.slot, `${npc.id}.${slot} -> ${id}`).toBe(slot);
        expect(item.price, `${npc.id}.${slot} -> ${id}`).toBe(0);
      }
    }
  });

  it('anonymous visitor presets: every male preset wears free top + bottom, female presets keep their skirts', () => {
    const presets = Object.values(CITIZEN_PRESETS);
    expect(presets).toHaveLength(12);
    const male = presets.filter((p) => p.look.appearance.bodyType === 'boy');
    const female = presets.filter((p) => p.look.appearance.bodyType === 'girl');
    expect(male).toHaveLength(6);
    expect(female).toHaveLength(6);
    for (const preset of male) {
      const outfit = preset.look.outfit;
      expect(outfit.dress, `${preset.id} must not wear a dress`).toBe('dress_none');
      assertWearable(outfit, 'top', preset.id);
      assertWearable(outfit, 'bottom', preset.id);
      assertWearable(outfit, 'shoes', preset.id);
      if (outfit.socks !== undefined) assertWearable(outfit, 'socks', preset.id);
    }
    for (const preset of female) {
      const outfit = preset.look.outfit;
      expect(outfit.dress, `${preset.id} keeps her dress`).not.toBe('dress_none');
      assertWearable(outfit, 'dress', preset.id);
    }
    for (const id of SIX_CITIZEN_PRESET_IDS) {
      expect(CITIZEN_PRESETS[id], `six-profile preset ${id} must exist`).toBeDefined();
    }
    // 六种体型都覆盖，男女各三名
    expect(new Set(SIX_CITIZEN_PRESET_IDS.map((id) => CITIZEN_PRESETS[id].look.appearance.bodyType))).toEqual(new Set(['boy', 'girl']));
  });

  it('supermarket and supermarket_staff uniforms project data-uniform across all four directions without mutating outfit', () => {
    for (const uniform of ['supermarket_staff', 'supermarket'] as const) {
      for (const bodyType of ['girl', 'boy'] as const) {
        const outfit = { ...DEFAULT_OUTFIT, top: 'top_cloud_tee', bottom: 'bottom_denim_shorts', dress: 'dress_none' };
        const before = { ...outfit };
        const four = renderCharacter4DirInner(
          { appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit },
          content,
          { uniform, equippedBags: { leftHandheldId: 'wand_star' } },
        );
        for (const dir of ['down', 'up', 'side-right', 'side-left']) {
          const nextIdx = four.indexOf(`dir-${dir}`);
          expect(nextIdx, `${uniform}/${bodyType}/${dir}`).toBeGreaterThanOrEqual(0);
          expect(
            four.slice(nextIdx, four.indexOf('<g class="dir-view', nextIdx + 1) === -1 ? undefined : four.indexOf('<g class="dir-view', nextIdx + 1)),
            `${uniform}/${bodyType}/${dir} missing data-uniform`,
          ).toContain(`data-uniform="${uniform}"`);
        }
        for (const facing of ['down', 'up', 'left', 'right'] as const) {
          for (const pose of ['stand', 'sit'] as const) {
            const svg = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit }, content, { uniform, facing, pose });
            expect(svg, `${uniform}/${bodyType}/${facing}/${pose}`).toContain(`data-uniform="${uniform}"`);
          }
        }
        expect(outfit).toEqual(before);
      }
    }
  });
});
