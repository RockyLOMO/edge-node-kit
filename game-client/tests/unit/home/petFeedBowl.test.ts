import { describe, expect, it } from 'vitest';
import { renderPet4DirInner, renderPetSVG } from '../../../src/renderers/actor/pets';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { makeRoom } from '../../../src/core/save/default';
import { freshSave, loadContent } from '../../helpers';
import type { Look } from '../../../src/core/types';

describe('pet feeding bowl: no duplicate baked bowl in liveSim & species-matched food', () => {
  const content = loadContent();

  it('renders corn for duck (no dog bone fallback) when static bowl is enabled', () => {
    const duckDef = content.petDef('duck')!;
    const svg = renderPetSVG('duck', duckDef, { action: 'feed' });
    expect(svg).toContain('data-pet-inline-bowl="duck"');
    expect(svg).toContain('data-pet-food-corn="true"');
  });

  it('hides inline static bowl when hideActionFx is true (liveSim renders single .pet-prop-bowl)', () => {
    const duckDef = content.petDef('duck')!;
    const hidden = renderPet4DirInner('duck', duckDef, { action: 'feed', hideZzz: true, hideActionFx: true });
    expect(hidden).not.toContain('data-pet-inline-bowl');
    expect(hidden).not.toContain('data-pet-food-corn');

    const save = freshSave(content, 'c_bowl');
    const look: Look = { appearance: { skin: 'peach', eyes: 'blue', bodyType: 'girl' }, outfit: save.profile.outfit };
    const room = makeRoom('c_bowl', 'home', 'pink_dream', []);
    const roomSvg = renderRoomSVG(content, room, {
      liveSim: true,
      character: look,
      pet: { kind: 'duck', name: 'Pip', accessory: 'petacc_none', color: 'yellow', action: 'feed', sleeping: false, happy: true },
    });
    expect(roomSvg).not.toContain('data-pet-inline-bowl');
    expect(roomSvg).toContain('data-pet-props="1"');
  });
});
