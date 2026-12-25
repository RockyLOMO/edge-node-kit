import { describe, expect, it } from 'vitest';
import { freshSave, loadContent } from '../../helpers';
import { roomOf } from '../../../src/core/rules';
import { solvePanelLayout } from '../../../src/core/scene/interaction/panelLayout';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { buildBathtubMenu, buildPetMenu, type HomeMenuHost } from '../../../src/activities/home/homeMenus';
import type { Game } from '../../../src/game';

describe('Doc 38 M2: Panel expansion, independent beds, floor sit, bathroom FX, pet Care deduplication', () => {
  const content = loadContent();

  it('T08: PanelLayoutSolver actively expands complex panels into clear space without overlapping target', () => {
    const res = solvePanelLayout({
      stageW: 1180,
      stageH: 820,
      hudBottom: 60,
      targetRect: { x: 180, y: 260, width: 90, height: 140 },
      preferredWidth: 336,
      preferredHeight: 360,
      expandWidth: 420,
      expandHeight: 480,
      compact: false,
    });
    expect(res.placement).toBe('right');
    expect(res.overlapsTarget).toBe(false);
    expect(res.rect.width).toBeGreaterThanOrEqual(336);
    expect(res.rect.height).toBeGreaterThanOrEqual(360);
    expect(res.columns).toBeGreaterThanOrEqual(3);
  });

  it('T12: Built-in bed and placed furniture bed maintain completely independent blanket and pillow states', () => {
    const save = freshSave(content);
    const homeRoom = roomOf(save, 'home');
    const room = {
      ...homeRoom,
      furniture: [
        ...homeRoom.furniture,
        { instanceId: 'bed_extra_1', furnitureId: 'bed', x: 2, y: 2, rotation: 0, z: 1, state: {}, placedAt: 1 },
      ],
    };
    const svg = renderRoomSVG(content, room, {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      bedroomV3: {
        wardrobeOpen: false,
        toyboxOpen: false,
        bedBlanketOn: true,
        bedPillowSide: 'left',
        bedState: (id) =>
          id === 'furn:bed_extra_1'
            ? { blanketOn: false, pillowSide: 'right' }
            : { blanketOn: true, pillowSide: 'left' },
      },
    });
    expect(svg).toContain('data-bed-id="bedroom_bed" data-blanket-on="true"');
    expect(svg).toContain('data-bed-id="furn:bed_extra_1" data-blanket-on="false"');
    expect(svg).toContain('data-bed-id="bedroom_bed" data-pillow-side="left"');
    expect(svg).toContain('data-bed-id="furn:bed_extra_1" data-pillow-side="right"');
  });

  it('T14: Floor sit renders true seated posture without floating pink ring', () => {
    const save = freshSave(content);
    const svg = renderRoomSVG(content, roomOf(save, 'home'), {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      charAction: 'sit_floor',
    });
    expect(svg).toContain('char-action-sit_floor');
    expect(svg).toContain('data-pose="floor-sit"');
    expect(svg).not.toContain('fill="#FCE7F3" stroke="#F9A8D4"');
  });

  it('T10, T11, T17: Toilet flush (standing), bathtub water toggle, and timed bath bubbles render cleanly', () => {
    const save = freshSave(content);
    const homeRoom = roomOf(save, 'home');
    const svgOn = renderRoomSVG(content, homeRoom, {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      pet: { kind: save.pet.kind, accessory: save.pet.accessory, sleeping: false, happy: true },
      seat: { id: 'bath_tub', x: -292, y: 274, facing: 'down', kind: 'bathtub', fx: 'bath' },
      toiletFlushing: true,
      bathtubWaterOn: true,
      bathtubWaterLevel: 0.85,
      playerBathBubblesActive: true,
      petBathBubblesActive: true,
    });
    expect(svgOn).toContain('data-toilet-flushing="true"');
    expect(svgOn).toContain('data-bathtub-water-on="true"');
    expect(svgOn).toContain('bath-water-stream');
    expect(svgOn).toContain('data-player-bath-bubbles="true"');
    expect(svgOn).toContain('data-pet-bath-bubbles="true"');

    const svgOff = renderRoomSVG(content, homeRoom, {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      pet: { kind: save.pet.kind, accessory: save.pet.accessory, sleeping: false, happy: true },
      toiletFlushing: false,
      bathtubWaterOn: false,
      playerBathBubblesActive: false,
      petBathBubblesActive: false,
    });
    expect(svgOff).not.toContain('data-toilet-flushing="true"');
    expect(svgOff).toContain('data-bathtub-water-on="false"');
    expect(svgOff).not.toContain('data-player-bath-bubbles="true"');
    expect(svgOff).not.toContain('data-pet-bath-bubbles="true"');
  });

  it('T11 & T15: Bathtub menu toggles water on/off and Pet Care tab omits duplicate Play button', () => {
    const save = freshSave(content);
    const fakeGame = { s: save, content } as unknown as Game;
    const hostBase: HomeMenuHost = {
      game: fakeGame,
      voiceQueue: {} as HomeMenuHost['voiceQueue'],
      activeSeat: null,
      bathtubWaterOn: false,
      isSleepingOnBed: false,
      charAction: 'stand',
      petWishActive: false,
      speakGroupAndBubble: () => undefined,
      speakNounAndBubble: () => undefined,
      closeMenu: () => undefined,
      runSinkAction: () => undefined,
      runBathtubAction: () => undefined,
      toggleFridgeDoor: () => true,
      openKitchenModal: () => undefined,
      toggleWardrobe: () => undefined,
      openFullWardrobe: () => undefined,
      twirlAtMirror: () => undefined,
      petPanelTab: 'actions',
      setPetPanelTab: () => undefined,
      runPetPlayMode: () => undefined,
      equipPetAccessory: () => undefined,
      startPetWish: () => undefined,
      runPlayerAction: () => undefined,
      runPetQuickAction: () => undefined,
      openFullPetDock: () => undefined,
    };

    const tubOff = buildBathtubMenu(hostBase, -292, 280);
    expect(tubOff.actions.some((a) => a.id === 'water_on')).toBe(true);
    expect(tubOff.actions.some((a) => a.id === 'water_off')).toBe(false);

    const tubOn = buildBathtubMenu({ ...hostBase, bathtubWaterOn: true }, -292, 280);
    expect(tubOn.actions.some((a) => a.id === 'water_off')).toBe(true);
    expect(tubOn.actions.some((a) => a.id === 'water_on')).toBe(false);

    const petCare = buildPetMenu(hostBase, 200, 280);
    expect(petCare.tabs?.some((t) => t.id === 'play')).toBe(true);
    expect(petCare.actions.some((a) => a.id === 'pet_play')).toBe(false);
  });
});
