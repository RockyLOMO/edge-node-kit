/**
 * M3 单元测试：
 * - T10: 男/女体型四向真坐姿（正/侧/背均有屈膝坐姿几何，不是直腿贴人物）
 * - T12: 单一浴缸前/后层拆分（无双浴缸）、入浴临时泳衣覆盖且绝不改动存档装扮
 * - T13: 台盆洗手 vs 洗脸视觉特效与气泡锚点明显不同
 * - T14: 穿衣镜仅在人物/宠物真实走近时显示对应镜像，远离立即清空
 */
import { describe, expect, it } from 'vitest';
import { renderCharacterSVG, renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { MIRROR_FACING, renderBedroomMirrorSVG, resolveMirrorReflection } from '../../../src/renderers/interactiveObjects/bedroomObjects';
import { renderEquippedBagsLayers } from '../../../src/renderers/inventory/bagArt';
import { PALM_OFFSET, resolveLimbPose, type HandAnchor } from '../../../src/renderers/actor/limbs';
import { renderPet4DirInner } from '../../../src/renderers/actor/pets';
import { commandPetReact, createPetAiState, petNestSleepPoint, stepPetAi } from '../../../src/core/actor/petAi';
import { buildNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { makeRoom } from '../../../src/core/save/default';
import { freshSave, loadContent } from '../../helpers';
import type { Look } from '../../../src/core/types';
import { BUILT_IN_HOME_OBJECTS, bedSleepSpec, chairSeatSpec } from '../../../src/core/home/homeObjects';
import { buildHomeEntityRegistry, homeFurnitureInstance, homeOwnerInstanceIds } from '../../../src/core/scene/home/homeEntities';
import { buildHomeNavGrid } from '../../../src/core/home/homeStarterLayout';
import { HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import type { PlacedFurniture } from '../../../src/core/types';

describe('57 号 T04：卧床 / 坐马桶——注册表里的座位 / 卧姿 / 接近锚点和姿态用的那几个数是同一份', () => {
  const content = loadContent();
  const defs = content.furniture;
  const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
  const grid = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  const anchor = (objectId: string, anchorId: string) => {
    const ids = homeOwnerInstanceIds(registry, `builtin:${objectId}`);
    for (const id of ids) {
      const hit = registry.getResolved(id)?.anchors.find((a) => a.id === anchorId);
      if (hit) return hit;
    }
    return undefined;
  };

  it('内置设施的 approach 锚点 = BUILT_IN_HOME_OBJECTS 的停靠点，seat / sleep 锚点 = 坐 / 躺的那一点（马桶、浴缸、台盆、大床、餐椅）', () => {
    for (const obj of BUILT_IN_HOME_OBJECTS) {
      const approach = anchor(obj.id, 'approach');
      if (!approach) continue;
      expect([approach.point.x, approach.point.y], `${obj.id} approach`).toEqual([obj.standX, obj.standY]);
      // 停靠点都在从注册表派生的布局格的可走格上（和 homeFloorAndPlacement T08 对旧格的要求一样）；
      // 离设施不足一个身位的（衣柜前 6、泳池前 8）由走路目标的合法化挪出去，不是锚点的事
      expect(isPixelWalkable(grid, approach.point.x, approach.point.y), `${obj.id} 停靠点在可走格上`).toBe(true);
      // 马桶 / 浴缸 / 台盆 / 大床 / 餐椅：坐（躺）的那一点和朝向就是姿态用的数；泳池的「座位」是入水点（授权附着，另算）、长椅见下一个用例
      if (obj.seatX === undefined || obj.id === 'garden_pool' || obj.id === 'garden_bench') continue;
      const seat = anchor(obj.id, obj.id === 'bedroom_bed' ? 'sleep' : 'seat');
      expect(seat!.point.x, `${obj.id} seat x`).toBe(obj.seatX!);
      expect(seat!.facing, `${obj.id} seatFacing`).toBe(obj.seatFacing);
      expect(seat!.point.y, `${obj.id} seat y`).toBe(obj.seatY!);
    }
    // 马桶：坐在 (−512, 284) 朝下、站在 (−512, 314) 走近；大床：躺在 (−232, 256)、站在 (−232, 314)；泳池的入水点 / 出水点是表面锚点
    expect(anchor('bath_toilet', 'seat')).toMatchObject({ kind: 'seat', facing: 'down', point: { x: -512, y: 284 } });
    expect(anchor('bedroom_bed', 'sleep')).toMatchObject({ kind: 'sleep', facing: 'down', point: { x: -232, y: 256 } });
    expect(anchor('bedroom_bed', 'approach')!.point).toEqual({ x: -232, y: 314 });
    expect(anchor('garden_pool', 'water_entry')).toMatchObject({ kind: 'surface', point: { x: 1512, y: 231 } });
    expect(anchor('garden_pool', 'approach')!.point).toEqual({ x: 1512, y: 253 });
  });

  it('右餐椅的座位是左餐椅的镜像；长椅两个座位都在座面上', () => {
    const right = registry.getResolved('home_chair_r')!;
    expect(BUILT_IN_HOME_OBJECTS.find((o) => o.id === 'kitchen_chair_right')).toMatchObject({ seatX: 1103, seatY: 274, seatFacing: 'left' });
    expect(right.anchors.find((a) => a.id === 'seat')).toMatchObject({ facing: 'left', point: { x: 1103, y: 274 } });
    const bench = registry.getResolved('home:garden_bench:0')!;
    expect(bench.anchors.filter((a) => a.kind === 'seat').map((a) => a.point)).toEqual([{ x: 1504, y: 313.8 }, { x: 1538, y: 313.8 }]);
    expect(BUILT_IN_HOME_OBJECTS.find((o) => o.id === 'garden_bench')).toMatchObject({ seatX: 1504, seatY: 313.8, seatFacing: 'down' });
  });

  it('已摆放的床和椅子：实体的 sleep / seat 锚点就是 bedSleepSpec / chairSeatSpec 算出来的那一点（镜像朝向跟着翻）', () => {
    const bed = { instanceId: 'b_1', furnitureId: 'bed', x: 2, y: 1, rotation: 0, z: 0, state: {}, placedAt: 1 } as PlacedFurniture;
    const stool = { instanceId: 'c_1', furnitureId: 'vanity_stool', x: -2, y: 2, rotation: 0, z: 0, state: {}, placedAt: 1 } as PlacedFurniture;
    const stoolM = { ...stool, instanceId: 'c_2', x: -4, rotation: 2 } as PlacedFurniture;
    const reg = buildHomeEntityRegistry({ defs, placed: [bed, stool, stoolM], extendedHome: true });
    const sleep = reg.getResolved('b_1')!.anchors.find((a) => a.id === 'sleep')!;
    const spec = bedSleepSpec(defs.get('bed')!, bed);
    expect(sleep.kind).toBe('sleep');
    expect(sleep.point.x).toBeCloseTo(spec.centerX, 6);
    expect(sleep.point.y).toBeCloseTo(spec.seatY, 6);
    expect(sleep.facing).toBe('down');
    for (const item of [stool, stoolM]) {
      const seat = reg.getResolved(item.instanceId)!.anchors.find((a) => a.id === 'seat');
      const chair = chairSeatSpec(defs.get('vanity_stool')!, item);
      if (seat) {
        expect([seat.point.x, seat.point.y], item.instanceId).toEqual([chair.x, chair.y]);
      }
    }
    // 镜像的凳子：左右接近点互换
    const plain = reg.getResolved('c_1')!.anchors;
    const mirrored = reg.getResolved('c_2')!.anchors;
    expect(plain.find((a) => a.id === 'approach_left')!.facing).toBe('right');
    expect(mirrored.find((a) => a.id === 'approach_left')!.facing).toBe('left');
    expect(homeFurnitureInstance(defs.get('vanity_stool')!, stoolM).transform.scaleX).toBe(-1);
  });
});

describe('M3 4-Dir Sitting, Single Layered Bathtub, Swimwear Override, Basin & Mirror Proximity', () => {
  const content = loadContent();
  const baseSave = freshSave(content, 'c_m3');
  const girlLook: Look = {
    appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
    outfit: { ...baseSave.profile.outfit, wings: 'wings_fairy', crown: 'crown_gold', shoes: 'shoes_pink' },
  };
  const boyLook: Look = {
    appearance: { skin: 'honey', eyes: 'blue', bodyType: 'boy' },
    outfit: { ...baseSave.profile.outfit },
  };

  it('T10: 男/女体型正面、侧面、背面坐姿均生成真实屈膝几何（data-pose="sit"）', () => {
    for (const look of [girlLook, boyLook]) {
      const frontSit = renderCharacterSVG(look, content, { pose: 'sit', facing: 'down' });
      const rightSit = renderCharacterSVG(look, content, { pose: 'sit', facing: 'right' });
      const leftSit = renderCharacterSVG(look, content, { pose: 'sit', facing: 'left' });
      const backSit = renderCharacterSVG(look, content, { pose: 'sit', facing: 'up' });

      expect(frontSit).toContain('is-seated-front');
      expect(frontSit).toContain('data-pose="sit"');
      expect(rightSit).toContain('is-seated-side');
      expect(rightSit).toContain('data-pose="sit"');
      expect(leftSit).toContain('scale(-1 1)');
      expect(leftSit).toContain('is-seated-side');
      expect(backSit).toContain('is-seated-back');

      // 4DirInner 同时包含正/背/侧坐姿
      const fourDir = renderCharacter4DirInner(look, content, { pose: 'sit' });
      expect(fourDir).toContain('is-seated-front');
      expect(fourDir).toContain('is-seated-side');
      expect(fourDir).toContain('is-seated-back');
    }
  });

  it('T12: 入浴时全场仅存在 1 套浴缸外壳（无双浴缸），且仅渲染期临时换泳衣不改原装扮', () => {
    const room = makeRoom('c_m3', 'home', 'pink_dream', []);
    const originalOutfit = JSON.parse(JSON.stringify(girlLook.outfit));

    const emptySvg = renderRoomSVG(content, room, {
      liveSim: true,
      character: girlLook,
      charPose: { x: -412, y: 316, facingDir: 'down' },
    });
    expect(emptySvg.match(/data-bathtub-shell="1"/g)?.length).toBe(1);

    const bathSvg = renderRoomSVG(content, room, {
      liveSim: true,
      character: girlLook,
      charPose: { x: -412, y: 280, facingDir: 'down' },
      seat: { id: 'bath_tub', x: -412, y: 280, facing: 'down', kind: 'bathtub', fx: 'bath' },
    });
    // 严格只有 1 套浴缸外壳，绝不出现旧版双层 bath-front-overlay
    expect(bathSvg.match(/data-bathtub-shell="1"/g)?.length).toBe(1);
    expect(bathSvg).not.toContain('bath-front-overlay');
    // 入浴穿儿童友好临时泳衣，无翅膀/皇冠/礼服
    expect(bathSvg).toContain('data-bath-swimwear="true"');
    expect(bathSvg).toContain('data-bath-mode="true"');
    expect(bathSvg).not.toContain('layer-wings');
    expect(bathSvg).not.toContain('layer-crown');
    // 原装扮对象未被修改
    expect(girlLook.outfit).toEqual(originalOutfit);

    // 男生体型同样支持临时泳衣覆盖
    const boyBath = renderCharacterSVG(boyLook, content, { bathMode: true, pose: 'sit' });
    expect(boyBath).toContain('data-bath-swimwear="true"');
  });

  it('T13: 台盆洗手与洗脸动作、水流/泡泡锚点显著区分', () => {
    const room = makeRoom('c_m3', 'home', 'pink_dream', []);
    const handsSvg = renderRoomSVG(content, room, {
      liveSim: true,
      character: girlLook,
      seat: { id: 'bath_sink', x: -430, y: 212, facing: 'up', kind: 'sink', fx: 'wash' },
    });
    const faceSvg = renderRoomSVG(content, room, {
      liveSim: true,
      character: girlLook,
      seat: { id: 'bath_sink', x: -430, y: 212, facing: 'up', kind: 'sink', fx: 'wash_face' },
    });

    expect(handsSvg).toContain('data-sink-fx="wash_hands"');
    expect(handsSvg).toContain('data-sink-actor-fx="wash_hands"');
    expect(faceSvg).toContain('data-sink-fx="wash_face"');
    expect(faceSvg).toContain('data-sink-actor-fx="wash_face"');
  });

  it('T14: 穿衣镜严格按实体真实距离显示人物/宠物镜像，无人靠近仅保留镜面高光', () => {
    // 站在镜面后方或齐平位置（y <= my）不映出镜像；站在镜面前方（y > my）正常映出
    expect(resolveMirrorReflection({ playerPose: { x: -152, y: 150 }, mirrorX: -152, mirrorY: 168 }).showPlayer).toBe(false);
    expect(resolveMirrorReflection({ playerPose: { x: -152, y: 168 }, mirrorX: -152, mirrorY: 168 }).showPlayer).toBe(false);
    expect(resolveMirrorReflection({ playerPose: { x: -152, y: 169 }, mirrorX: -152, mirrorY: 168 }).showPlayer).toBe(true);
    // 都远离镜子 (-32, 168) -> 空镜面
    const far = resolveMirrorReflection({
      playerPose: { x: 185, y: 292 },
      petPose: { x: 256, y: 304 },
    });
    expect(far.showPlayer).toBe(false);
    expect(far.showPet).toBe(false);

    const emptyMirror = renderBedroomMirrorSVG({
      look: girlLook,
      content,
      playerPose: { x: 185, y: 292 },
      petPose: { x: 256, y: 304 },
      pet: { kind: 'cat', accessory: 'petacc_none', color: 'cream' },
      tag: 't1',
    });
    expect(emptyMirror).toContain('data-mirror-reflection="empty"');
    expect(emptyMirror).not.toContain('mirror-player-reflection');
    expect(emptyMirror).not.toContain('mirror-pet-reflection');

    // 仅主角靠近
    const playerOnly = renderBedroomMirrorSVG({
      look: girlLook,
      content,
      playerPose: { x: -156, y: 206 },
      petPose: { x: 256, y: 304 },
      pet: { kind: 'cat', accessory: 'petacc_none', color: 'cream' },
      tag: 't2',
    });
    expect(playerOnly).toContain('data-mirror-reflection="player"');
    expect(playerOnly).toContain('mirror-player-reflection');
    expect(playerOnly).not.toContain('mirror-pet-reflection');

    // 仅宠物靠近
    const petOnly = renderBedroomMirrorSVG({
      look: girlLook,
      content,
      playerPose: { x: 185, y: 292 },
      petPose: { x: -160, y: 210 },
      pet: { kind: 'dog', accessory: 'petacc_none', color: 'cream' },
      tag: 't3',
    });
    expect(petOnly).toContain('data-mirror-reflection="pet"');
    expect(petOnly).not.toContain('mirror-player-reflection');
    expect(petOnly).toContain('mirror-pet-reflection');

    // 两者同时靠近
    const both = renderBedroomMirrorSVG({
      look: girlLook,
      content,
      playerPose: { x: -156, y: 206 },
      petPose: { x: -170, y: 218 },
      pet: { kind: 'rabbit', accessory: 'petacc_none', color: 'pink' },
      tag: 't4',
    });
    expect(both).toContain('data-mirror-reflection="both"');
    expect(both).toContain('mirror-player-reflection');
    expect(both).toContain('mirror-pet-reflection');

    // 49 号 M5：倒影带四向画面和步态绑定点（每个朝向一份 rig-legs / rig-torso），朝向由 roomEditor 每帧按镜子里的方向写
    const count = (svg: string, needle: string): number => svg.split(needle).length - 1;
    expect(playerOnly).toContain('<g class="mirror-player-reflection room-character" data-facing="down"');
    for (const layer of ['dir-view dir-down', 'dir-view dir-up', 'dir-view dir-side dir-side-right dir-side-own', 'dir-view dir-side dir-side-left dir-side-own']) {
      expect(playerOnly, layer).toContain(`<g class="${layer}">`);
    }
    expect(count(playerOnly, '<g class="rig-legs">'), 'each direction has its own legs').toBe(4);
    expect(count(playerOnly, '<g class="rig-torso">')).toBe(4);
    expect(playerOnly).not.toContain('class="blink"');
    // 照镜子转圈时是一张固定的姿势图，不接步态
    const twirl = renderBedroomMirrorSVG({ look: girlLook, content, playerPose: { x: -156, y: 206 }, twirling: true, tag: 't5' });
    expect(twirl).toContain('data-mirror-reflection="player"');
    expect(twirl).toContain('<g class="mirror-player-reflection" transform=');
    expect(twirl).not.toContain('room-character');
    expect(twirl).not.toContain('dir-view');
    // 镜子里的朝向是反过来的那一个
    expect(MIRROR_FACING).toEqual({ up: 'down', down: 'up', left: 'right', right: 'left' });
  });

  it('坐姿（马桶/椅子）、盘坐与跳跃动作下，真实手掌与物件抓握点重合（误差 ≤ 2 角色单位）', () => {
    const stand = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' });
    const sit = resolveLimbPose({ facing: 'down', pose: 'sit', bodyType: 'girl' });
    const floorSit = resolveLimbPose({ facing: 'down', pose: 'sit', floorSit: true, bodyType: 'girl' });
    const jump = resolveLimbPose({ facing: 'down', pose: 'jump', bodyType: 'girl' });

    // 六类姿势的掌心各不相同：坐姿收拢到膝上、盘坐更低、跳跃高举
    expect(sit.hands.right.palm).not.toEqual(stand.hands.right.palm);
    expect(floorSit.hands.right.palm.y).toBeGreaterThan(sit.hands.right.palm.y);
    expect(jump.hands.right.palm.y).toBeLessThan(stand.hands.right.palm.y);

    /** 从真正画出来的手（layer-hand 的 transform）反算掌心：腕 + 手指方向 × 掌长 */
    const drawnPalm = (svg: string, side: 'left' | 'right'): { x: number; y: number } => {
      const m = svg.match(new RegExp(`class="layer-hand" data-hand="${side}"[^>]*transform="translate\\(([-\\d.]+) ([-\\d.]+)\\) rotate\\(([-\\d.]+)\\) scale\\(([-\\d.]+) ([-\\d.]+)\\)"`));
      expect(m, `缺少 ${side} 手`).not.toBeNull();
      const [, x, y, deg, , sy] = m!.map(Number);
      const rad = (deg * Math.PI) / 180;
      return { x: x - Math.sin(rad) * PALM_OFFSET * sy, y: y + Math.cos(rad) * PALM_OFFSET * sy };
    };
    const drawnItem = (svg: string, cls: string): { x: number; y: number } => {
      const m = svg.match(new RegExp(`class="${cls}"[^>]*transform="translate\\(([-\\d.]+) ([-\\d.]+)\\)`));
      expect(m, `缺少 ${cls}`).not.toBeNull();
      return { x: Number(m![1]), y: Number(m![2]) };
    };
    const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);
    const anchorOf = (h: HandAnchor): { x: number; y: number } => ({ x: h.palm.x, y: h.palm.y });

    for (const [name, pose, floorSitFlag] of [['stand', 'stand', false], ['sit', 'sit', false], ['floorSit', 'sit', true], ['jump', 'jump', false]] as const) {
      const svg = renderCharacterSVG(girlLook, content, { pose, floorSit: floorSitFlag, expression: 'happy', equippedBags: { rightHandheldId: 'wand_star', leftHandBag: null } });
      const expected = resolveLimbPose({ facing: 'down', pose, floorSit: floorSitFlag, bodyType: 'girl', carry: { right: 'wand' } });
      // 解剖右手（正面在画布左侧）拿魔杖
      expect(dist(drawnPalm(svg, 'right'), drawnItem(svg, 'layer-equipped-handheld')), name).toBeLessThanOrEqual(2);
      expect(dist(drawnItem(svg, 'layer-equipped-handheld'), anchorOf(expected.hands.right)), name).toBeLessThanOrEqual(2);
    }

    // 物品层与解析器同源：直接调用物品层时也落在掌心上
    const sitLayers = renderEquippedBagsLayers('down', { rightHandheldId: 'wand_star' }, sit.hands);
    expect(sitLayers.frontLayer).toContain(`translate(${sit.hands.right.palm.x} ${sit.hands.right.palm.y})`);
    const jumpLayers = renderEquippedBagsLayers('down', { leftHandheldId: 'wand_star' }, jump.hands);
    expect(jumpLayers.frontLayer).toContain(`translate(${jump.hands.left.palm.x} ${jump.hands.left.palm.y})`);
  });

  it('宠物去垫子睡觉途中保持行走态，到达后落在垫子正中进入睡姿且 liveSim 不重复画内置 z z', () => {
    const petbed = { instanceId: 'pb_1', furnitureId: 'petbed', x: 6, y: 2, rotation: 0 as const, z: 1, state: {}, placedAt: 1 };
    const placed = [petbed];
    const nav = buildNavGrid(content.furniture, placed);
    const start = createPetAiState({ x: 80, y: 260 }, false, { x: 120, y: 260 });
    const going = commandPetReact(start, 'sleep', { nav, defs: content.furniture, placed }, () => 0.5);
    expect(going.mode).toBe('react');
    expect(going.reactKind).toBe('sleep');
    expect(going.path.length).toBeGreaterThan(0);

    let st = going;
    let arrived = false;
    for (let i = 0; i < 400; i++) {
      const res = stepPetAi(st, { nav, defs: content.furniture, placed, playerPos: { x: 120, y: 260 }, sleeping: true }, 50, () => 0.5);
      st = res.state;
      if (res.events.some((ev) => ev.type === 'react_done' && ev.kind === 'sleep')) {
        arrived = true;
        break;
      }
    }
    expect(arrived).toBe(true);
    expect(st.mode).toBe('sleep');
    const nestPt = petNestSleepPoint(content.furniture, petbed);
    expect(st.x).toBeCloseTo(nestPt.x, 1);
    expect(st.y).toBeCloseTo(nestPt.y, 1);

    const catDef = content.petDef('cat')!;
    const livePetSvg = renderPet4DirInner('cat', catDef, { sleeping: true, hideZzz: true });
    expect(livePetSvg).not.toContain('>z<');
  });

  it('已摆放床具在 liveSim 下支持被子收放且掀开被子时不再残留静态粉被', () => {
    const room = makeRoom('c_m3', 'home', 'pink_dream', [
      { instanceId: 'guest_bed_1', furnitureId: 'bed', x: 1, y: 1, rotation: 0 as const, z: 1, state: {}, placedAt: 1 },
    ]);
    const svgUp = renderRoomSVG(content, room, {
      liveSim: true,
      character: girlLook,
      bedroomV3: {
        wardrobeOpen: false,
        toyboxOpen: false,
        bedBlanketOn: true,
        bedPillowSide: 'left',
        bedState: () => ({ blanketOn: true, pillowSide: 'left' }),
      },
    });
    expect(svgUp).toContain('data-bed-quilt="true" data-bed-id="furn:guest_bed_1" data-blanket-on="true"');

    const svgFolded = renderRoomSVG(content, room, {
      liveSim: true,
      character: girlLook,
      bedroomV3: {
        wardrobeOpen: false,
        toyboxOpen: false,
        bedBlanketOn: true,
        bedPillowSide: 'left',
        bedState: (id) => ({ blanketOn: id !== 'furn:guest_bed_1', pillowSide: 'left' }),
      },
    });
    expect(svgFolded).toContain('data-bed-quilt="true" data-bed-id="furn:guest_bed_1" data-blanket-on="false"');
    expect(svgFolded).toContain('class="placed-bed-blanket is-folded"');
  });
});
