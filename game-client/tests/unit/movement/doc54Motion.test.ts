import { DUCK_SWIM_PROFILE, PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { ActorMotionController, type ActorGaitState, type MotionInput } from '../../../src/core/scene/movement/actorMotion';
import { animalPose, petLegReach, PET_LEG_REACH_MARGIN, type PetLegRest } from '../../../src/core/scene/movement/animalSolver';
import { PET_CANVAS_UNITS_PER_WORLD, PET_SPECIES_GAIT } from '../../../src/core/scene/actor/petSpecies';
import { HUMAN_GAIT3D_SPECS, LAB_GAIT_SCALE, humanGait3DToGaitFrame, solveHumanGait3D } from '../../../src/core/scene/movement/humanGait3d';
import { GAIT_BLEND_MS, GAIT_SPECS, armPoseOf, type ArmRigRest, type LegRigRest } from '../../../src/core/scene/movement/gait';
import { seatedVisualSortY } from '../../../src/core/scene/contracts';
import { BUILT_IN_HOME_OBJECT_MAP, chairSeatSpec, functionOfFurniture } from '../../../src/core/home/homeObjects';
import { HOME_MAX_COL, HOME_MIN_COL, HOME_TOTAL_COLS, normalizeRotation } from '../../../src/core/home/room';
import { buildNavGrid, findFurnitureApproach } from '../../../src/core/home/roomNav';
import { HUMAN_BODY_PROFILES, renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { renderFurnitureSVG } from '../../../src/renderers/home/furniture';
import { renderPet4DirInner } from '../../../src/renderers/actor/pets';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { PET_ACTOR_SCALE, PET_ART } from '../../../src/ui/scene/actor/worldActorNode';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { applyMatrix, parseSvgTransform } from '../../dynamic-visual/probes/anchors.js';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { runDynamicVisualCase } from '../../dynamic-visual/core/runner.js';
import { PetLabAdapter } from '../../dynamic-visual/adapters/pet.js';
import { PET_FIXTURE_CASES, buildDoc57PetsScenario, serializePetFixture } from '../../dynamic-visual/scenarios/doc57Pets.js';
import type { PetKind } from '../../../src/core/types';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';
import { defaultPhysicalInventory, changeUmbrella, umbrellaSlot } from '../../../../shared/inventory/inventory';

const content = loadContent();
const input: MotionInput = { key:'actor', kind:'human_shoe', x:0,y:0, moving:true, visible:true, surface:'home_wood' };

it('每千份周期的双支撑、腾空和支撑脚相对地面速度',()=>{
  for (const gait of ['walk','run','skip'] as const) {
    const spec=HUMAN_GAIT3D_SPECS[gait];
    const counts=[0,0,0];
    for(let i=0;i<1000;i++){
      const input = { kind:gait, phase:(i+.5)/1000, blend:1, motionScale:1, pxPerUnit:1/LAB_GAIT_SCALE, facing:'right' } as const;
      const { legs } = solveHumanGait3D(input);
      const next = solveHumanGait3D({ ...input, phase:input.phase+.0001 }).legs;
      counts[Number(legs.left.grounded)+Number(legs.right.grounded)]++;
      for(const leg of Object.values(legs)) if(leg.grounded) {
        const end = next[leg.side];
        expect(end.grounded).toBe(true);
        expect((leg.sole3.w - end.sole3.w) * LAB_GAIT_SCALE).toBeCloseTo(.0002*spec.stride,8);
      }
    }
    expect(counts).toEqual(gait==='walk'?[0,800,200]:gait==='run'?[360,640,0]:[560,440,0]);
  }
});

it('全六种人体体型与玩家在 walk/run/skip 下数值有限且手臂后摆有效', () => {
  const sideLeg: LegRigRest = { hipX: 160, hipY: 300, kneeX: 142, kneeY: 344, soleX: 136, soleY: 378 };
  const sideArm: ArmRigRest = { sx: 164, sy: 216, ex: 181.8, ey: 245.5, wx: 192, wy: 272, inward: 1 };
  const upperLen = Math.hypot(sideArm.ex - sideArm.sx, sideArm.ey - sideArm.sy);

  // walk 后摆腕位在肩后至少 20% 上臂水平投影；run 后摆肘在肩后且腕有明确后摆行程
  const walkBack = armPoseOf(sideArm, GAIT_SPECS.walk, -1, 'side', 1);
  expect(sideArm.sx - walkBack.wx).toBeGreaterThanOrEqual(upperLen * 0.2);
  const runBack = armPoseOf(sideArm, GAIT_SPECS.run, -1, 'side', 1);
  expect(runBack.ex).toBeLessThan(sideArm.sx);
  expect(runBack.wx).toBeLessThan(sideArm.wx - 10);

  for (const [profileId, scale] of Object.entries(HUMAN_BODY_PROFILES)) {
    const svg = renderCharacter4DirInner(
      { appearance: { skin: 'peach', eyes: 'violet', bodyType: scale.defaultBodyType }, outfit: DEFAULT_OUTFIT },
      content,
      { bodyProfile: profileId as keyof typeof HUMAN_BODY_PROFILES },
    );
    expect(svg, profileId).toContain('class="rig-arm"');
    expect(svg, profileId).toContain('data-ends=');
    const pxPerUnit = 1 / 0.265 / scale.widthScale;
    for (const kind of ['walk', 'run', 'skip'] as const) {
      for (let i = 0; i < 16; i++) {
        const legs = { a: sideLeg, b: sideLeg };
        const pose = solveHumanGait3D({ kind, phase: i / 16, blend: 1, facing: 'right', pxPerUnit, motionScale: 1 }, legs);
        const frame = humanGait3DToGaitFrame(pose, legs, 'right');
        expect(Number.isFinite(frame.hipRise), `${profileId}:${kind}:${i}`).toBe(true);
        expect(frame.torso).not.toContain('NaN');
        for (const leg of frame.legs) {
          expect(leg.thigh + leg.shin + leg.foot).not.toContain('NaN');
        }
      }
    }
  }
});

it('兔子两档每周期一次主跳，后足起跳与前足落地后收腿均有离地窗；鸭泳不产地印且四物种均含背视图',()=>{
  for(const kind of ['walk','run'] as const){
    const profile=PET_FAMILIES_V2_PROFILES.rabbit[+(kind==='run')];
    let airborne=false, flights=0, rising=false, jumps=0;
    for(let i=0;i<1000;i++){
      const phase=(i+.5)/1000;
      const flying=profile.feet.every(f=>(phase-f.at+1)%1>=f.stance);
      if(flying&&!airborne) flights++;
      airborne=flying;
      const pose=animalPose('rabbit',{phase,kind,blend:1},1);
      expect(pose.feet.every(foot=>foot.height>0)).toBe(flying);
      if(pose.lift>0&&!rising) jumps++;
      rising=pose.lift>0;
      if(phase>.26&&phase<.53) expect(flying&&rising).toBe(true);
    }
    expect(flights).toBe(2);
    expect(jumps).toBe(1);
  }
  const duckCtrl = new ActorMotionController();
  const prints: unknown[] = [];
  duckCtrl.advance({ key: 'duck', kind: 'duck', x: 0, y: 0, moving: true, visible: true, surface: 'grass', swimming: true }, 0, (s) => prints.push(s));
  duckCtrl.advance({ key: 'duck', kind: 'duck', x: 60, y: 0, moving: true, visible: true, surface: 'grass', swimming: true }, 200, (s) => prints.push(s));
  expect(prints).toHaveLength(0);
  for (const species of ['cat', 'dog', 'rabbit', 'duck'] as const) {
    const svg = renderPet4DirInner(species, content.petDef(species)!);
    expect(svg, species).toContain('pet-view-back');
    expect(svg, species).toContain('pet-view-front');
    expect(svg, species).toContain('pet-view-side');
  }
});

it('斜线迟滞、快速反向保持、折线路程与传送隔离',()=>{
  const c=new ActorMotionController();
  const calls:unknown[]=[];
  const step=(x:number,y:number,now:number,extra:Partial<MotionInput>={})=>
    c.advance({...input,humanScale:LAB_GAIT_SCALE,x,y,...extra},now,e=>calls.push(e));
  step(0,0,0);
  step(24,0,100,{trace:[{x:0,y:14},{x:24,y:14}]});
  // 角色以实验室比例迈步，三段折线共 52u，经过两次触地。
  expect(c.state.spec?.stride).toBeCloseTo(25, 9);
  expect(c.state.phase).toBeCloseTo((52/(2*c.state.spec!.stride))%1);
  expect(calls).toHaveLength(2);
  expect(c.state.facing).toBe('down');
  step(25,1.01,200);
  step(26,2,300);
  expect(c.state.facing).toBe('down');
  step(30,2,400);
  step(26,2,470);
  expect(c.state.facing).toBe('right');
  step(22,2,500);
  expect(c.state.facing).toBe('left');
  step(99,2,520,{discontinuity:'portal',visible:false});
  step(120,2,540);
  expect(calls).toHaveLength(2);
});


it('朝向迟滞带减少斜向误入上下，GAIT_BLEND_MS 内起停权重平滑单调', () => {
  // 45° 斜向首次起步 |dx| >= |dy| 进入水平侧视而非上下
  const a = new ActorMotionController();
  const mk = (x: number, y: number) => ({ key: 'p2-dir', kind: 'human_shoe' as const, x, y, moving: true, visible: true, surface: 'home_wood' as const, gait: 'walk' as const });
  a.advance(mk(0, 0), 0);
  a.advance(mk(10, 10), 100);
  expect(a.state.facing).toBe('right');
  // 1.4 倍斜率仍在水平迟滞带内（需 >1.5 才离开水平），距上次转向 >90ms
  a.advance(mk(20, 24), 210);
  expect(a.state.facing).toBe('right');
  // |dy| > 1.5|dx| 才切到上下
  a.advance(mk(20, 40), 320);
  expect(a.state.facing).toBe('down');

  // 已处 down 时 |dx| ≤ 1.1|dy| 迟滞带保持 down，超出 1.1 才切水平
  const b = new ActorMotionController();
  const mb = (x: number, y: number) => ({ ...mk(x, y), key: 'p2-dir-b' });
  b.advance(mb(0, 0), 0);
  b.advance(mb(0, 10), 100);
  expect(b.state.facing).toBe('down');
  b.advance(mb(10.5, 20), 210);
  expect(b.state.facing).toBe('down');
  b.advance(mb(25, 30), 320);
  expect(b.state.facing).toBe('right');

  // GAIT_BLEND_MS（128ms，8 帧）渐入单调、每帧增幅 ≤ 1/8，停步渐出单调且 8 帧内归零
  const c = new ActorMotionController();
  const mc = (x: number, moving: boolean) => ({ ...mk(x, 0), key: 'p2-blend', moving });
  c.advance(mc(0, true), 0);
  let x = 0, prevBlend = c.state.blend, now = 0;
  const frames = Math.ceil(GAIT_BLEND_MS / 16);
  for (let i = 0; i < frames; i++) {
    now += 16; x += 1;
    c.advance(mc(x, true), now);
    expect(c.state.blend).toBeGreaterThanOrEqual(prevBlend);
    expect(c.state.blend - prevBlend).toBeLessThanOrEqual(16 / GAIT_BLEND_MS + 1e-9);
    prevBlend = c.state.blend;
  }
  expect(c.state.blend).toBe(1);
  prevBlend = 1;
  for (let i = 0; i < frames; i++) {
    now += 16;
    c.advance(mc(x, false), now);
    expect(c.state.blend).toBeLessThanOrEqual(prevBlend);
    prevBlend = c.state.blend;
  }
  expect(c.state.blend).toBe(0);
});

it('雨伞互斥，开合还伞不改原状态或另一只手；背向沙发遮挡与接近方向符合规范',()=>{
  let state=defaultPhysicalInventory('54');
  const initial=state;
  for(const action of ['take','close','open','return'] as const){
    const result=changeUmbrella(state,'right_hand',action);
    if(!result.ok) throw Error(result.code);
    state=result.next;
    if(action!=='return') expect(changeUmbrella(state,'left_hand','take').ok).toBe(false);
    expect(state.hands.left_hand).toBeNull();
  }
  expect(umbrellaSlot(initial)).toBeNull();
  expect(state.hands).toEqual(initial.hands);
  expect(state.revision).toBe(initial.revision+4);

  // 玄关雨伞架、鞋柜、客厅泰迪与背向沙发契约
  expect(BUILT_IN_HOME_OBJECT_MAP.get('entryway_umbrella_rack')?.fn).toBe('umbrella_rack');
  expect(BUILT_IN_HOME_OBJECT_MAP.get('entryway_shoe_cabinet')?.fn).toBe('shoe_cabinet');
  expect(functionOfFurniture(content.furniture.get('teddy')!)).toBe('teddy');
  const sofaDef = content.furniture.get('sofa')!;
  expect([0, 1, 2, 3].map((r) => normalizeRotation(sofaDef, r))).toEqual([0, 0, 2, 3]);
  expect(renderFurnitureSVG(sofaDef, { rotation: 3 })).toContain('data-sofa-back="true"');
  const backSofa = { instanceId: 'welcome_sofa', furnitureId: 'sofa', x: 1, y: 4, rotation: 3, z: 0, state: {}, placedAt: 1 };
  const seat = chairSeatSpec(sofaDef, backSofa);
  expect(seat.facing).toBe('up');
  // 背向沙发坐姿 sortY 小于沙发下沿 (320)，靠背遮挡下身、头肩露在上方
  expect(seatedVisualSortY('chair', seat.y, seat.facing)).toBeLessThan((backSofa.y + 3 + sofaDef.h) * 40);
  // 背向沙发接近优先较小 y（电视侧）
  const nav = buildNavGrid(content.furniture, [backSofa], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  const approach = findFurnitureApproach(nav, content.furniture, backSofa, { x: 220, y: 308 });
  expect(approach).not.toBeNull();
  expect(approach!.point.y).toBeLessThan((backSofa.y + 3) * 40);
  expect(HOME_MAX_COL - HOME_MIN_COL).toBe(64);
});

// ---------------------------------------------------------------------------
// 57 号 T11：宠物的支撑爪不滑步（regression 记录 bug pet-support-paw-slides，RED 在 eb7a34b0）
// 走游戏的真实路径：FootprintLayer.track（ActorMotionController.advance）按物种地速推进相位、落脚印，gaitOf('pet') 的 state
// 原样交给 ActorGaitRig；每帧从真的写进 DOM 的 transform / path 反推爪的世界位置（世界 = (svg − PET_ART.foot) × PET_ACTOR_SCALE + 根）。
// ---------------------------------------------------------------------------

const globals = globalThis as Record<string, unknown>;
/** 纯 Node 里跑 FootprintLayer + rig 需要的最小 document / window：createElementNS 给脚印节点池，motionOn() 读动效开关 */
async function withPetDom<T>(run: () => T | Promise<T>): Promise<T> {
  const prevDocument = globals.document;
  const prevWindow = globals.window;
  globals.document = {
    documentElement: { dataset: { motion: 'on' } },
    createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
  };
  globals.window = { matchMedia: () => ({ matches: false }) };
  try {
    return await run();
  } finally {
    if (prevDocument === undefined) delete globals.document;
    else globals.document = prevDocument;
    if (prevWindow === undefined) delete globals.window;
    else globals.window = prevWindow;
  }
}

interface PetPawReader {
  readonly index: number;
  readonly origin: { x: number; y: number };
  readonly socket: { x: number; y: number };
  readonly bone: number;
  readonly ankleOff: number;
  readonly bendSign: 1 | -1;
  readonly pawWrap: FakeSvgEl;
  readonly leg: FakeSvgEl;
}
interface PetRigFrame {
  readonly now: number;
  readonly x: number;
  readonly state: ActorGaitState;
  readonly paws: { readonly center: { x: number; y: number }; readonly attach: { x: number; y: number }; readonly root: { x: number; y: number }; readonly knee: { x: number; y: number }; readonly ankle: { x: number; y: number }; readonly socket: { x: number; y: number } }[];
}
const LEG_D = /^M(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Q(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)$/;
const pair = (a: number, b: number) => ({ x: a, y: b });
const hypot = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function mountPet(species: PetKind) {
  const art = renderPet4DirInner(species, content.petDef(species)!);
  const root = parseFakeSvg(`<g class="room-pet is-walking" data-facing="right">${art}</g>`, 'g').children[0]!;
  const side = root.querySelector('.pet-view-side[data-pose="upright"]')!;
  // 侧视标记里后脚先于前脚输出；按 data-paw 排好，下标就是爪的编号
  const paws: PetPawReader[] = side.querySelectorAll('g[data-paw]').map((group) => {
    const [x, y] = group.getAttribute('data-origin')!.split(',').map(Number);
    const [sx, sy] = group.getAttribute('data-socket')!.split(',').map(Number);
    return {
      index: Number(group.getAttribute('data-paw')),
      origin: pair(x!, y!),
      socket: pair(sx!, sy!),
      bone: Number(group.getAttribute('data-bone')),
      ankleOff: Number(group.getAttribute('data-ankle-off')),
      bendSign: Number(group.getAttribute('data-bend')!.split(',')[0]) < 0 ? (-1 as const) : (1 as const),
      pawWrap: group.querySelector('.pet-paw-wrap')!,
      leg: group.querySelector('.pet-leg-fill')!,
    };
  }).sort((a, b) => a.index - b.index);
  const torso = side.querySelector('.pet-torso')!;
  const rig = new ActorGaitRig(root as unknown as Element);
  if (!rig.riggable) throw new Error(`${species}: the pet art has no animal views for ActorGaitRig`);
  const legs: PetLegRest[] = paws.map((p) => ({ index: p.index, x: p.origin.x, y: p.origin.y, sx: p.socket.x, sy: p.socket.y, bone: p.bone, ankleOff: p.ankleOff }));
  return { rig, paws, legs, frame: (now: number, x: number, state: ActorGaitState | null): PetRigFrame => {
    rig.apply(state, 'right');
    const torsoM = parseSvgTransform(torso.getAttribute('transform'))!;
    return {
      now,
      x,
      // gaitOf 给的是控制器的活 state：这一帧的相位 / 混合权重要留快照，不能跟着控制器往下走
      state: { ...state! },
      paws: paws.map((p) => {
        const matrix = parseSvgTransform(p.pawWrap.getAttribute('transform'))!;
        const center = applyMatrix(matrix, p.origin.x, p.origin.y);
        const attach = applyMatrix(matrix, p.origin.x, p.origin.y - p.ankleOff);
        const m = LEG_D.exec(p.leg.getAttribute('d') ?? '');
        if (!m) throw new Error(`paw ${p.index}: leg path d is not "M x y Q x y x y"`);
        const [sX, sY, kX, kY, aX, aY] = m.slice(1).map(Number);
        return { center, attach, root: pair(sX!, sY!), knee: pair(kX!, kY!), ankle: pair(aX!, aY!), socket: applyMatrix(torsoM, p.socket.x, p.socket.y) };
      }),
    };
  } };
}

/** 和游戏一帧一样：tick 阶段 footprints.track（相位、脚印），提交阶段 rig.apply(gaitOf)；朝右沿 x 匀速走，帧长 1/60 s，走够 4 个原始周期 */
function walkPet(species: PetKind, gait: 'walk' | 'run', swimming = false) {
  const pet = mountPet(species);
  const layer = new FootprintLayer(null);
  const speed = PET_SPECIES_GAIT[species][gait];
  const dt = 1000 / 60;
  const frames = Math.ceil((4 * 1000 * PET_FAMILIES_V2_PROFILES[species][+(gait === 'run')].distance) / speed / dt) + 2;
  const rows: PetRigFrame[] = [];
  for (let k = 0; k < frames; k++) {
    const now = k * dt;
    const x = (speed * now) / 1000;
    layer.track({ key: 'pet', kind: species, x, y: 0, moving: true, visible: true, surface: 'home_wood', gait, swimming }, now);
    rows.push(pet.frame(now, x, layer.gaitOf('pet')));
  }
  return { pet, rows, speed, dt };
}

const worldOf = (row: PetRigFrame, p: { x: number; y: number }) => pair((p.x - PET_ART.footX) * PET_ACTOR_SCALE + row.x, (p.y - PET_ART.footY) * PET_ACTOR_SCALE);
/** 爪贴着地面：rig 写出的爪心 y 就是 data-origin 的 y（支撑期抬起量为 0，写入精度 0.001） */
const planted = (paw: PetPawReader, f: PetRigFrame['paws'][number]) => Math.abs(f.center.y - paw.origin.y) <= 0.0015;
/** D05 的定义（assertions/index.ts D05_GroundContactCheck）：一只支撑爪在一段连续支撑窗内的累计世界位移（逐帧 |Δ| 相加），取最大窗 */
function supportDrift(rows: readonly PetRigFrame[], paw: PetPawReader) {
  let start: { x: number; y: number } | null = null;
  let total = 0;
  let worst = 0;
  for (const row of rows) {
    const f = row.paws[paw.index]!;
    if (!planted(paw, f)) {
      start = null;
      total = 0;
      continue;
    }
    const w = worldOf(row, f.center);
    if (start) {
      total += hypot(w, start);
      worst = Math.max(worst, total);
    }
    start = w;
  }
  return worst;
}

const PET_SPECIES: readonly PetKind[] = ['cat', 'dog', 'rabbit', 'duck'];

it('57 号 T11 宠物支撑爪不滑步：四物种 × 走 / 跑按地速走真实 FootprintLayer.track → ActorGaitRig 路径，支撑爪世界漂移 ≤ 1u；落地 / 离地腿在可达半径内、踝没被 IK 钳、膝在中垂线上且弯向不变', async () => {
  await withPetDom(() => {
    expect(PET_CANVAS_UNITS_PER_WORLD).toBe(PET_ACTOR_SCALE);
    const table: string[] = [];
    for (const species of PET_SPECIES) {
      for (const gait of ['walk', 'run'] as const) {
        const label = `${species} ${gait}`;
        const raw = PET_FAMILIES_V2_PROFILES[species][+(gait === 'run')].distance;
        const { pet, rows, speed } = walkPet(species, gait);
        // rig 给控制器装的是腿够得着的行程（advance 从下一帧起按它推进相位）；原始行程够得着的档位装的就是 PET_FAMILIES_V2_PROFILES 表的值
        const reach = petLegReach(species, gait === 'run', pet.legs);
        const profile = rows[0]!.state.profile!;
        expect(profile, `${label}: the rig installed a profile into the controller state`).toBeDefined();
        expect(profile.distance, `${label}: installed cycle distance = petLegReach`).toBe(reach.distance);
        expect(profile.distance, `${label}: calibrated stride fits real legs without shortening`).toBe(raw);
        const oversized = { ...profile, distance: raw * 10 };
        const shortened = petLegReach(species, gait === 'run', pet.legs, oversized);
        expect(shortened.distance).toBeLessThan(oversized.distance);
        expect(shortened.distance).toBeGreaterThanOrEqual(raw);
        expect(shortened.travel.every((t, i) => t <= shortened.half[i]! + 1e-9)).toBe(true);
        expect(profile.feet, `${label}: foot timing unchanged`).toEqual(PET_FAMILIES_V2_PROFILES[species][+(gait === 'run')].feet);
        // 步频随行程：相位每周期走 profile.distance 个世界单位（脚步 / 落印节奏与画面同一个数）
        const steady = rows.filter((r) => r.state.blend === 1);
        expect(steady.length, `${label}: reaches the steady state`).toBeGreaterThan(60);
        let unwrapped = 0;
        for (let i = 1; i < steady.length; i++) {
          const d = steady[i]!.state.phase - steady[i - 1]!.state.phase;
          unwrapped += d < 0 ? d + 1 : d;
        }
        expect(unwrapped * profile.distance).toBeCloseTo(steady[steady.length - 1]!.x - steady[0]!.x, 6);

        // 每只爪：支撑窗内的累计世界漂移（D05 的算法，限 1u）
        const drifts: number[] = [];
        for (const paw of pet.paws) drifts.push(supportDrift(steady, paw));
        for (const [i, d] of drifts.entries()) expect(d, `${label}: paw ${i} support drift per stance window`).toBeLessThanOrEqual(1);

        // 腿：每一帧踝的目标都在 IK 的可达半径内（2·bone − 0.35），写出的踝就是目标（没被钳）；膝在挂点—踝的中垂线上、弯向不变
        let maxReach = 0;
        let maxTouchReach = 0;
        let touched = 0;
        for (let i = 0; i < steady.length; i++) {
          const row = steady[i]!;
          pet.paws.forEach((paw, pi) => {
            const f = row.paws[pi]!;
            const R = 2 * paw.bone - 0.35;
            const targetReach = hypot(f.attach, f.socket);
            maxReach = Math.max(maxReach, targetReach / R);
            expect(targetReach, `${label}: paw ${paw.index} frame ${i} leg within reach`).toBeLessThanOrEqual(R);
            expect(hypot(f.ankle, f.attach), `${label}: paw ${paw.index} frame ${i} ankle remains connected through toe rotation`).toBeLessThanOrEqual(0.01);
            expect(hypot(f.attach, f.center)).toBeCloseTo(paw.ankleOff, 5);
            const toKnee = hypot(f.knee, f.root);
            const toAnkle = hypot(f.knee, f.ankle);
            expect(Math.abs(toKnee - toAnkle), `${label}: paw ${paw.index} frame ${i} knee on the perpendicular bisector`).toBeLessThanOrEqual(0.1);
            const cross = (f.ankle.x - f.root.x) * (f.knee.y - f.root.y) - (f.ankle.y - f.root.y) * (f.knee.x - f.root.x);
            expect(Math.sign(cross), `${label}: paw ${paw.index} frame ${i} knee keeps its bend direction`).toBe(-paw.bendSign);
            // 落地 / 离地的那一帧：爪贴地、在最前 / 最后，腿伸到 PET_LEG_REACH_MARGIN × R 以内
            const prev = i > 0 ? steady[i - 1]!.paws[pi]! : null;
            const isPlanted = planted(paw, f);
            const wasPlanted = prev !== null && planted(paw, prev);
            if (prev && isPlanted !== wasPlanted) {
              touched += 1;
              maxTouchReach = Math.max(maxTouchReach, targetReach / R);
              expect(targetReach / R, `${label}: paw ${paw.index} at touchdown / toe-off`).toBeLessThanOrEqual(PET_LEG_REACH_MARGIN + 0.01);
            }
          });
        }
        expect(touched, `${label}: every paw touches down and lifts off in the steady window`).toBeGreaterThanOrEqual(pet.paws.length * 2);
        const cycleMs = (1000 * profile.distance) / speed;
        table.push(
          `${label}: cycle ${raw} → ${profile.distance.toFixed(3)} u (${(1000 * raw) / speed} → ${cycleMs.toFixed(0)} ms, ${((speed / profile.distance) * profile.feet.length).toFixed(2)} steps/s); ` +
            `stance travel ${reach.travel.map((t) => (2 * t).toFixed(2)).join('/')} of reach ${reach.half.map((h) => (2 * h).toFixed(2)).join('/')} canvas u; ` +
            `max leg reach ${(maxReach * 100).toFixed(1)}% (touchdown/toe-off ${(maxTouchReach * 100).toFixed(1)}%), support drift ${drifts.map((d) => d.toFixed(4)).join('/')} u`,
        );
      }
    }
    console.log(`PET PAW SUPPORT (production path)\n${table.join('\n')}`);
  });
});

it('57 号 T11 行程合同：原地循环支撑行程等于地面行程、以肩髋垂线为中点、接缝连续；鸭泳用独立水中档且不装陆地行程', async () => {
  await withPetDom(() => {
    for (const species of PET_SPECIES) {
      for (const gait of ['walk', 'run'] as const) {
        const label = `${species} ${gait}`;
        const pet = mountPet(species);
        const controller = new ActorMotionController();
        const input: MotionInput = { key: 'pet', kind: species, x: 0, y: 0, moving: true, visible: true, surface: 'home_wood', gait };
        const frames = Array.from({ length: 33 }, (_, i) => {
          controller.advance({ ...input, discontinuity: 'pose' }, 0);
          controller.state.phase = i / 32;
          controller.state.blend = 1;
          return pet.frame(i, 0, controller.state);
        });
        const profile = frames[0]!.state.profile!;
        for (const paw of pet.paws) {
          const foot = profile.feet.find((f) => f.index === paw.index)!;
          const travel = (profile.distance * foot.stance) / PET_CANVAS_UNITS_PER_WORLD;
          const first = frames[0]!.paws[paw.index]!.center;
          const last = frames[32]!.paws[paw.index]!.center;
          expect(hypot(first, last), `${label}: paw ${paw.index} seam (phase 0 = phase 1)`).toBeLessThanOrEqual(1e-9);
          for (const f of frames) {
            const q = (f.state.phase - foot.at + 1) % 1;
            const read = f.paws[paw.index]!;
            const c = read.center;
            // 按渲染出来的抬起量分支撑 / 摆动（和 adapter 的接触判据一样）：离地那一帧 q = stance 抬起量还是 0，算支撑
            if (planted(paw, read)) {
              expect(q, `${label}: paw ${paw.index} planted only in stance`).toBeLessThanOrEqual(foot.stance + 1e-9);
              // rig 把爪心写到 0.001（animalRig.ts fine）：比较精度取写入精度
              expect(c.x - paw.socket.x, `${label}: paw ${paw.index} stance sweep at phase ${f.state.phase}`).toBeCloseTo(travel * (0.5 - q / foot.stance), 2);
            } else {
              expect(q, `${label}: paw ${paw.index} lifted only in swing`).toBeGreaterThan(foot.stance);
              expect(c.y, `${label}: paw ${paw.index} lifted at phase ${f.state.phase}`).toBeLessThan(paw.origin.y);
            }
            // 摆动期的兔爪还会前探、后蹬。用足部局部踝点核对实际行程，避免把翻掌投影当成滑步。
            const pose = animalPose(species, f.state, 1);
            const step = pose.feet.find(f => f.index === paw.index)!;
            const reach = petLegReach(species, gait === 'run', pet.legs);
            expect(read.attach.x - paw.socket.x).toBeCloseTo(Math.max(-reach.half[paw.index]!, Math.min(reach.half[paw.index]!, step.forward)), 2);
            if (species !== 'rabbit' || pose.lift <= 0) expect(Math.abs(read.attach.x - paw.socket.x)).toBeLessThanOrEqual(travel / 2 + 0.001);
          }
        }
      }
    }
    // 鸭泳没有地面支撑，rig 不装陆地 profile。绕踝转动的脚蹼跟随两脚反相的水中椭圆。
    const duck = mountPet('duck');
    const controller = new ActorMotionController();
    const input: MotionInput = { key: 'pet', kind: 'duck', x: 0, y: 0, moving: true, visible: true, surface: 'grass', gait: 'walk', swimming: true };
    const frames = Array.from({ length: 33 }, (_, i) => {
      controller.advance({ ...input, discontinuity: 'pose' }, 0);
      controller.state.phase = i / 32;
      controller.state.blend = 1;
      return duck.frame(i, 0, controller.state);
    });
    expect(frames.every((f) => f.state.profile === undefined)).toBe(true);
    for (const f of frames) {
      for (const paw of duck.paws) {
        const at = DUCK_SWIM_PROFILE.feet.find((foot) => foot.index === paw.index)!.at;
        const q = (f.state.phase - at + 1) % 1;
        const foot = f.paws[paw.index]!;
        expect(foot.attach.x - paw.origin.x, `duck swim paw ${paw.index} phase ${f.state.phase}`).toBeCloseTo(6.2 * Math.cos(2 * Math.PI * q), 2);
        expect(foot.attach.y + paw.ankleOff - paw.origin.y, `duck swim paw ${paw.index} height`).toBeCloseTo(-2.6 * Math.sin(2 * Math.PI * q), 2);
        expect(hypot(foot.attach, foot.ankle)).toBeLessThanOrEqual(.001);
      }
    }
  });
});

const UPDATE_PET_FIXTURE = process.env.UPDATE_DOC57_PET_FIXTURE === '1';
it.skipIf(!UPDATE_PET_FIXTURE)('重录 fixtures/doc57-pets.json：UPDATE_DOC57_PET_FIXTURE=1 npx vitest run tests/unit/movement/doc54Motion.test.ts（默认跳过；rig / solver 改了、录下的帧跟着变时才重录） @opt-in', async () => {
  await withPetDom(async () => {
    const scenario = buildDoc57PetsScenario();
    const reports = [];
    for (const id of PET_FIXTURE_CASES) {
      const testCase = scenario.cases.find((c) => c.id === id);
      expect(testCase, `fixture case ${id} is in the matrix`).toBeDefined();
      reports.push({ id, ...(await runDynamicVisualCase(testCase!, new PetLabAdapter(), ALL_ASSERTIONS, new AbortController().signal)) });
    }
    writeFileSync(new URL('../../dynamic-visual/fixtures/doc57-pets.json', import.meta.url), serializePetFixture(reports));
  });
});

// ───────────────────── 57 号 T04（Lane C）：牵手拖拽走公共移动核心；扔出去的球对着实体碰撞体弹 ─────────────────────
import { afterEach, describe, vi } from 'vitest';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { WALK_PHASE_RATE } from '../../../src/core/scene/movement/actorMovement';
import { BALL_FOOTPRINT } from '../../../src/core/scene/home/homeEntities';

const TABLE_BOTTOM = 282;
function stubRoomGlobals(): void {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
}
function makeRoomSim(playerAt: { x: number; y: number }, petAt: { x: number; y: number }) {
  const scope = new SceneScope();
  const sim = new RoomSimulation(scope, content.furniture, [], true, { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined }, true, { point: playerAt, petPoint: petAt, facing: 'down', zoneId: 'kitchen' });
  const step = (dtMs: number): void => (sim as unknown as { tick(dtMs: number): void }).tick(dtMs);
  return { sim, step, dispose: () => { sim.dispose(); scope.dispose(); } };
}

describe('57 号 T04：牵手拖拽（stepDraggedMotion）与球', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('按住主角往餐桌里拖：被挡在桌腿外一个身位处；每一步都是真的——frameTravel / trace 按实际位移记，相位按 WALK_PHASE_RATE 推', () => {
    stubRoomGlobals();
    const { sim, step, dispose } = makeRoomSim({ x: 996, y: 340 }, { x: 1480, y: 330 });
    try {
      const pm = (sim as unknown as { player: { motion: { walkPhase: number; frameTravel?: { screen: number; moveTimeMs: number }; trace?: unknown[] } } }).player.motion;
      sim.startHandHold({ x: 996, y: 200 });
      step(16);
      // 第一帧在空地上走满一帧：真实位移 60×1.15×0.78（竖向透视）×16ms ≈ 0.86，相位按 16ms × WALK_PHASE_RATE 推进，trace 记着这一帧走过的路
      expect(pm.frameTravel!.moveTimeMs).toBeCloseTo(16, 6);
      expect(pm.walkPhase).toBeCloseTo(16 * WALK_PHASE_RATE, 6);
      expect(pm.frameTravel!.screen).toBeGreaterThan(0.5);
      expect(pm.frameTravel!.screen).toBeLessThan(1.2);
      expect(pm.trace!.length).toBeGreaterThan(0);
      for (let f = 0; f < 90; f++) step(16);
      const pose = sim.getPlayerPose();
      expect(pose.y, `停在桌腿外：y ${pose.y}`).toBeGreaterThanOrEqual(TABLE_BOTTOM + 11 - 0.05);
      expect(pose.y).toBeLessThan(TABLE_BOTTOM + 11 + 0.5);
      expect(pose.x).toBeCloseTo(996, 0);
      // 顶在桌腿上的帧：没有位移就不推进相位、不算走了路
      const phaseBefore = pm.walkPhase;
      step(16);
      expect(pm.walkPhase - phaseBefore).toBeLessThan(16 * WALK_PHASE_RATE * 0.05);
      expect(pm.frameTravel!.screen).toBeLessThan(0.05);
      expect(canOccupy(pose, { radius: 11, layer: 'player', rx: 11, ry: 11 }, sim.entityGeometry.queryMapColliders('home'))).toBe(true);
      sim.endHandHold();
    } finally {
      dispose();
    }
  });

  it('拖拽不能穿过睡着的小伙伴，绕开后仍被餐桌挡住', () => {
    stubRoomGlobals();
    const { sim, step, dispose } = makeRoomSim({ x: 996, y: 340 }, { x: 996, y: 310 });
    try {
      sim.startHandHold({ x: 996, y: 200 });
      for (let f = 0; f < 90; f++) step(16);
      expect(sim.getPlayerPose().y).toBeCloseTo(329.01, 1);
      sim.updateHandHold({ x: 1027, y: 330 });
      for (let f = 0; f < 60; f++) step(16);
      sim.updateHandHold({ x: 1027, y: 200 });
      for (let f = 0; f < 90; f++) step(16);
      const pose = sim.getPlayerPose();
      expect(pose.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + 11 - 0.05);
      expect(pose.y).toBeLessThan(TABLE_BOTTOM + 11 + 0.5);
      expect(sim.getPetPose()).toMatchObject({ x: 996, y: 310 });
      sim.endHandHold();
    } finally {
      dispose();
    }
  });

  it('扔出去的球对着实体注册表的碰撞体扫掠：撞在桌腿下沿弹回下方，落点不压实体；没碰到就是一条直线', () => {
    stubRoomGlobals();
    const { sim, dispose } = makeRoomSim({ x: 996, y: 316 }, { x: 1480, y: 330 });
    try {
      const bounced = sim.planThrownBall({ x: 996, y: 316 }, { x: 996, y: 240 });
      expect(bounced.points).toHaveLength(3);
      expect(bounced.hitInstanceIds).toContain('home_dining');
      const [, hit, rest] = bounced.points;
      expect(hit!.y).toBeCloseTo(TABLE_BOTTOM + BALL_FOOTPRINT.radius + 0.01, 1);
      expect(rest!.y).toBeGreaterThan(hit!.y);
      expect(canOccupy(rest!, BALL_FOOTPRINT, sim.entityGeometry.queryMapColliders('home'))).toBe(true);
      const straight = sim.planThrownBall({ x: 600, y: 300 }, { x: 700, y: 300 });
      expect(straight).toEqual({ points: [{ x: 600, y: 300 }, { x: 700, y: 300 }], hitInstanceIds: [] });
    } finally {
      dispose();
    }
  });
});
