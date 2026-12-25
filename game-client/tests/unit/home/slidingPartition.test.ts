import { describe, expect, it } from 'vitest';
import { roomOf } from '../../../src/core/rules';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

import { GARDEN } from '../../../src/core/home/room';
import { PLAYER_FOOTPRINT, PET_SPECIES_FOOTPRINTS } from '../../../src/core/scene/movement/actorFootprints';
import { canOccupy, isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { buildHomeEntityRegistry, HOME_DOOR_LEAF_ID, HOME_MAP_ID, homeDoorLeafInstance, homeOwnerInstanceIds } from '../../../src/core/scene/home/homeEntities';
import { GARDEN_DOOR_SLANT_K, GARDEN_DOOR_SLANT_TOP_X } from '../../../src/renderers/home/gardenScene';

const content = loadContent();

describe('小屋室内外移门', () => {
  it('门叶与墙身进入世界深度层，地面踏步保留在背景层', () => {
    const save = freshSave(content);
    const renderAt = (charY: number, petY: number) => parseFakeSvg(renderRoomSVG(content, roomOf(save, 'home'), {
      liveSim: true,
      character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      charPose: { x: 1244, y: charY, facing: 1 },
      pet: { kind: 'duck', name: 'Duck', accessory: save.pet.accessory, sleeping: false, happy: false },
      petPose: { x: 1234, y: petY, facing: 1 },
    }));
    const svg = renderAt(200, 201);
    const world = svg.querySelectorAll('[data-layer="y-sorted"]')[0];
    const floor = svg.querySelectorAll('[data-layer="backdrop"]')[0];
    const door = svg.querySelector('[data-home-prop="garden_auto_door"]');
    const wall = svg.querySelector('[data-garden-wall-segment="0"]');
    const rear = svg.querySelector('[data-garden-door-rear-jamb]');
    const player = svg.querySelector('[data-character="1"]');
    const pet = svg.querySelector('[data-entity="pet"]');

    expect(door?.parentNode?.getAttribute('data-layer')).toBe('y-sorted');
    expect(wall?.parentNode?.getAttribute('data-layer')).toBe('y-sorted');
    expect(floor?.querySelector('.garden-door-steps')).toBeTruthy();
    expect(wall?.getAttribute('pointer-events')).toBe('none');
    expect(rear?.getAttribute('pointer-events')).toBe('none');
    for (const actor of [player, pet]) {
      expect(actor?.parentNode).toBe(world);
      expect(world?.children.indexOf(rear!)).toBeLessThan(world?.children.indexOf(actor!) ?? -1);
      expect(world?.children.indexOf(wall!)).toBeGreaterThan(world?.children.indexOf(actor!) ?? -1);
    }

    // parseFakeSvg 的根下面才是 <svg>：querySelector('[data-layer=…]') 只看直接子节点，这里要按后代找（与上面 world / floor 的取法一致）
    const below = renderAt(307, 132).querySelectorAll('[data-layer="y-sorted"]')[0]!;
    const order = (selector: string) => below.children.indexOf(below.querySelector(selector)!);
    expect(order('[data-entity="pet"]')).toBeLessThan(order('[data-garden-door-rear-jamb]'));
    expect(order('[data-garden-wall-segment="0"]')).toBeLessThan(order('[data-entity="player"]'));
    expect(order('[data-entity="player"]')).toBeLessThan(order('[data-garden-wall-segment="1"]'));
  });

  it('墙脚与关闭的门叶挡住玩家及鸭子的身位，打开后门洞净空', () => {
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const wallIds = homeOwnerInstanceIds(registry, 'builtin:garden_door_wall');
    const walls = registry.queryMapColliders(HOME_MAP_ID).filter(collider => wallIds.includes(collider.instanceId));
    const trackX = (y: number) => GARDEN_DOOR_SLANT_TOP_X + (y - GARDEN.floorTop) * GARDEN_DOOR_SLANT_K;
    const wallFoot = { x: trackX(GARDEN.door.y2 + 2), y: GARDEN.door.y2 + 2 };
    const doorway = { x: trackX(GARDEN.door.y1 + 17), y: GARDEN.door.y1 + 17 };
    const forward = { x: GARDEN.door.x - 45, y: 190 };
    const back = { x: GARDEN.door.x + 45, y: 190 };

    for (const footprint of [PLAYER_FOOTPRINT, PET_SPECIES_FOOTPRINTS.duck]) {
      expect(canOccupy(wallFoot, footprint, walls)).toBe(false);
      expect(isSegmentClear(forward, back, footprint, walls)).toBe(true);
      for (const open of [false, true]) {
        registry.updateInstance(homeDoorLeafInstance(open));
        const barrier = registry.queryMapColliders(HOME_MAP_ID).filter(collider => collider.instanceId === HOME_DOOR_LEAF_ID);
        expect(canOccupy(doorway, footprint, barrier)).toBe(open);
        expect(isSegmentClear(forward, back, footprint, barrier)).toBe(open);
        expect(isSegmentClear(back, forward, footprint, barrier)).toBe(open);
      }
    }
  });

});
