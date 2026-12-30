/**
 * 54 号 T16 + T17：四物种步态、骨长合同（<= 1%）与全部 35 项宠物专属行为动态闭环验收（doc54AnimalGait）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import type { NavGrid } from '../../../src/core/home/roomNav';
import type { FacingDir, PetKind } from '../../../src/core/types';
import { animalPose } from '../../../src/core/scene/movement/animalSolver';
import { solveQuadrupedLimbIK } from '../../../src/core/scene/movement/biomechanics';
import { PET_ALL_ACTIONS, PET_SPECIES_GAIT, PET_CANVAS_UNITS_PER_WORLD } from '../../../src/core/scene/actor/petSpecies';
import { stepPetAi, createPetAiState, commandPetReact, startPetBehavior, type PetAiState } from '../../../src/core/actor/petAi';
import { buildNavGrid } from '../../../src/core/home/roomNav';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { renderPet4DirInner } from '../../../src/renderers/actor/pets';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces } from '../../../src/core/scene/actor/surfaceAttachment';
import { GARDEN, HOME_MIN_COL, HOME_TOTAL_COLS, isPoolWaterPoint } from '../../../src/core/home/room';
import type { PlacedFurniture } from '../../../src/core/types';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { runDynamicVisualCase } from '../../dynamic-visual/core/runner.js';
import { PetLabAdapter } from '../../dynamic-visual/adapters/pet.js';
import {
  DOC54_PET_ACTIONS_CASES,
  PET_BEHAVIOR_CONTRACTS,
} from '../../dynamic-visual/scenarios/doc54PetActions.js';

const content = loadContent();

async function withAnimalDom<T>(run: () => T | Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevWin = g.window;
  g.document = {
    documentElement: { dataset: { motion: 'on' } },
    createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
  };
  g.window = { matchMedia: () => ({ matches: false }) };
  try {
    return await run();
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
  }
}

describe('54 号 T17：猫 / 狗 / 兔 / 鸭步态特征与四足骨长误差 <= 1%', () => {
  it('猫狗四肢相位、兔子慢/快跳区分与后腿相位差 <= 0.03、鸭走/快步至少一脚着地且游泳零地面印', async () => {
    await withAnimalDom(async () => {
      // 猫/狗对角步态
      for (const s of ['cat', 'dog'] as const) {
        const at = PET_FAMILIES_V2_PROFILES[s][0].feet.map((f) => f.at);
        expect(new Set(at).size).toBe(4);
      }
      // 兔子慢跳 vs 快跳：步距增大、后腿相位差 <= 0.03、悬空比例更高
      const slowRabbit = PET_FAMILIES_V2_PROFILES.rabbit[0];
      const fastRabbit = PET_FAMILIES_V2_PROFILES.rabbit[1];
      expect(fastRabbit.distance).toBeGreaterThan(slowRabbit.distance);
      expect(fastRabbit.lift).toBeGreaterThan(slowRabbit.lift);
      expect(Math.abs(slowRabbit.feet[0]!.at - slowRabbit.feet[1]!.at)).toBeLessThanOrEqual(0.03);
      expect(Math.abs(fastRabbit.feet[0]!.at - fastRabbit.feet[1]!.at)).toBeLessThanOrEqual(0.03);

      const flightCount = (kind: 'walk' | 'run') => {
        let f = 0;
        for (let i = 0; i < 1000; i++) {
          const p = (i + 0.5) / 1000;
          const pose = animalPose('rabbit', { kind, phase: p, blend: 1 }, 1);
          if (pose.feet.every((ft) => ft.height > 0)) f += 1;
        }
        return f;
      };
      expect(flightCount('run')).toBeGreaterThan(flightCount('walk'));

      // 鸭走 / 快步至少一脚着地
      for (const kind of ['walk', 'run'] as const) {
        for (let i = 0; i < 1000; i++) {
          const p = (i + 0.5) / 1000;
          const pose = animalPose('duck', { kind, phase: p, blend: 1 }, 1);
          expect(pose.feet.some((f) => f.height === 0)).toBe(true);
        }
      }

      // 鸭泳 0 地面印
      const layer = new FootprintLayer(new FakeSvgEl('g') as unknown as Element);
      for (let i = 0; i < 20; i++) {
        layer.track({ key: 'duck', kind: 'duck', x: 1290 + i * 2, y: 205, moving: true, swimming: true, visible: true, surface: 'water' }, i * 100);
      }
      expect(layer.activeCount).toBe(0);
    });
  });

  it('四物种在 walk/run 全相位下非投影骨段与关节连接误差 <= 1% / <= 0.5 画布单位', async () => {
    await withAnimalDom(() => {
      const c = new ActorMotionController();
      for (const species of ['cat', 'dog', 'rabbit', 'duck'] as const) {
        const def = content.petDef(species)!;
        const markup = renderPet4DirInner(species, def, {});
        const root = parseFakeSvg(`<g class="room-pet is-walking">${markup}</g>`, 'g');
        const rig = new ActorGaitRig(root as unknown as Element);
        const sideView = root.querySelectorAll('.pet-view-side[data-pose="upright"]')[0]!;
        const pawEls = sideView.querySelectorAll('[data-paw]');
        for (const gait of ['walk', 'run'] as const) {
          for (let i = 0; i < 32; i++) {
            c.advance({ key: species, kind: species, x: 0, y: 0, moving: true, visible: true, surface: 'home_wood', gait, discontinuity: 'pose' }, 0);
            c.state.phase = i / 32;
            c.state.blend = 1;
            rig.apply(c.state, 'right');

            for (const paw of pawEls) {
              const bone = Number(paw.getAttribute('data-bone'));
              const d = paw.querySelectorAll('.pet-leg-fill')[0]!.getAttribute('d')!;
              const nums = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
              const [sx, sy, kx, ky, ax, ay] = [nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!];
              const upper = Math.hypot(kx - sx, ky - sy);
              const lower = Math.hypot(ax - kx, ay - ky);
              const direct = Math.hypot(ax - sx, ay - sy);
              // 二次贝塞尔控制点在中垂线上，两点线段之和 >= sock->ankle 且满足可达边界
              expect(direct).toBeLessThanOrEqual(2 * bone + 1e-3);
              const ik = solveQuadrupedLimbIK({
                socketX: sx,
                socketY: sy,
                targetPawX: ax,
                targetPawY: ay + Number(paw.getAttribute('data-ankle-off')),
                boneLength: bone,
                ankleOffsetY: Number(paw.getAttribute('data-ankle-off')),
                bendSign: 1,
                maxKneeBend: 1.8,
              });
              expect(Math.hypot(ik.ankleX - ax, ik.ankleY - ay)).toBeLessThanOrEqual(0.5);
              expect(Math.abs(upper - lower) / Math.max(1e-6, upper)).toBeLessThanOrEqual(0.01);
            }
          }
        }
      }
    });
  });
});

describe('54 号 T16：全部 35 项宠物专属行为合同、生产触发与动态骨骼闭环', () => {
  it('精确提取并登记 35 项宠物专属行为（26 室内 + 9 户外），CSS 仅作局部微动画、rig 激活时关闭整体关键帧', () => {
    expect(PET_ALL_ACTIONS).toHaveLength(35);
    expect(DOC54_PET_ACTIONS_CASES).toHaveLength(35);
    expect(PET_BEHAVIOR_CONTRACTS).toHaveLength(35);
    expect(new Set(PET_BEHAVIOR_CONTRACTS.map((c) => c.behaviorId)).size).toBe(35);

    const css = readFileSync(new URL('../../../src/styles/scenes.css', import.meta.url), 'utf8');
    expect(css).toContain('.room-pet.is-rig-active .pet-body-anim');
    expect(css).toContain('[data-anim="hide"]');
  });

  it('35 项全部通过 PetLabAdapter + ActorGaitRig + AnimalSolver 动态骨骼门禁，含 binky 蓄力/腾空/落地三阶段', async () => {
    await withAnimalDom(async () => {
      const adapter = new PetLabAdapter();
      for (const testCase of DOC54_PET_ACTIONS_CASES) {
        const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, new AbortController().signal);
        const auto = report.assertions.filter((a) => a.id !== 'D12_VisualReviewCheck');
        expect(auto.every((a) => a.verdict === 'PASS'), `${testCase.id}: ${auto.map((a) => `${a.id}=${a.verdict}(${a.reason ?? ''})`).join('; ')}`).toBe(true);
      }

      // 兔子 binky 必须真实包含开始屈膝(0..0.2)、腾空高跳(0.2..0.72)、落地缓冲(0.72..1.0)
      const c = new ActorMotionController();
      c.advance({ key: 'rabbit', kind: 'rabbit', x: 0, y: 0, moving: false, visible: true, surface: 'grass', actionAnim: 'binky', discontinuity: 'pose' }, 0);
      c.state.blend = 1;
      c.state.phase = 0.1;
      const preload = animalPose('rabbit', c.state, 1);
      c.state.phase = 0.46;
      const apex = animalPose('rabbit', c.state, 1);
      c.state.phase = 0.86;
      const landing = animalPose('rabbit', c.state, 1);
      c.state.phase = 1.0;
      const exit = animalPose('rabbit', c.state, 1);
      expect(preload.lift).toBeLessThan(0);
      expect(preload.feet.every((f) => f.height === 0)).toBe(true);
      expect(apex.lift).toBeGreaterThan(5);
      expect(apex.feet.every((f) => f.height > 5)).toBe(true);
      expect(landing.lift).toBeLessThan(0);
      expect(landing.feet.every((f) => f.height === 0)).toBe(true);
      expect(Math.abs(exit.lift)).toBeLessThan(1e-6);
    });
  });

  it('真实场景 AI（startPetBehavior / dog_fetch / rabbit_hide / duck_garden_pool）正确完成进入→保持→退出释放，无幽灵占用', () => {
    const defs = content.furniture;
    const placed: PlacedFurniture[] = [
      { instanceId: 'tunnel-1', furnitureId: 'toy_tunnel', x: 6, y: 5, rotation: 0, z: 0 },
      { instanceId: 'tree-1', furnitureId: 'cat_tree', x: 2, y: 4, rotation: 0, z: 0 },
    ] as PlacedFurniture[];
    const nav = buildNavGrid(defs, placed, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const occupancy = new OccupancyManager();
    const surfaces = new SurfaceBoard(occupancy);
    surfaces.rebuild(buildHomeSurfaces({ nav, defs, placed }));
    const ctx = { waterOn: ['builtin:bath_tub'] };

    // 1. dog_fetch 真实接球（保留 live_ball，触发时记录 cooldown）
    let dog: PetAiState = { ...createPetAiState({ x: 200, y: 260 }, false, { x: 140, y: 260 }), species: 'dog' };
    dog = commandPetReact(dog, 'play', { defs, nav, placed, playerPos: { x: 140, y: 260 }, nowMs: 1000 }, () => 0.5);
    expect(dog.reactKind).toBe('play');
    expect(dog.ball?.active).toBe(true);
    expect(dog.actionLastAt?.dog_fetch).toBe(1000);

    // 2. rabbit_hide 经过 approach → mount → attached(hide) → dismount → ground，占用完整释放
    let rabbit: PetAiState = { ...createPetAiState({ x: 260, y: 260 }, false, { x: 120, y: 260 }), species: 'rabbit' };
    rabbit = startPetBehavior(rabbit, 'rabbit_hide', {
      nav,
      defs,
      placed,
      playerPos: { x: 120, y: 260 },
      sleeping: false,
      surfaces,
      surfaceCtx: ctx,
      species: 'rabbit',
      nowMs: 2000,
    })!;
    expect(rabbit).not.toBeNull();
    let cur = rabbit;
    const seenPhases = new Set<string>();
    for (let step = 0; step < 300 && cur.mode === 'autonomy'; step++) {
      if (cur.action) seenPhases.add(cur.action.phase);
      cur = stepPetAi(
        cur,
        { nav, defs, placed, playerPos: { x: 120, y: 260 }, sleeping: false, surfaces, surfaceCtx: ctx, species: 'rabbit', nowMs: 2000 + step * 100 },
        100,
        () => 0.5,
      ).state;
    }
    expect(seenPhases).toContain('attached');
    expect(cur.mode).toBe('idle');
    expect(surfaces.heldBy('pet')).toHaveLength(0);

    // 3. duck_garden_pool 在泳池水面上完成进入→游水→离水退回地面
    const env = { outdoorOk: true, goodForMs: 600_000, mustComeIn: false, night: false, homePoint: { x: 400, y: 260 }, outdoors: { minX: GARDEN.minX, maxX: GARDEN.maxX } };
    let duck: PetAiState = { ...createPetAiState({ x: GARDEN.poolEntry.outside.x - 40, y: GARDEN.poolEntry.outside.y }, false, { x: 200, y: 260 }, nav), species: 'duck' };
    duck = startPetBehavior(duck, 'duck_garden_pool', {
      nav,
      defs,
      placed,
      playerPos: { x: 200, y: 260 },
      sleeping: false,
      surfaces,
      surfaceCtx: ctx,
      species: 'duck',
      environment: env,
      nowMs: 5000,
    })!;
    expect(duck).not.toBeNull();
    let curDuck = duck;
    let inWater = false;
    for (let step = 0; step < 500 && curDuck.mode === 'autonomy'; step++) {
      if (curDuck.action?.phase === 'attached' && isPoolWaterPoint(curDuck)) inWater = true;
      curDuck = stepPetAi(
        curDuck,
        {
          nav,
          defs,
          placed,
          playerPos: { x: 200, y: 260 },
          sleeping: false,
          surfaces,
          surfaceCtx: ctx,
          species: 'duck',
          environment: env,
          nowMs: 5000 + step * 100,
        },
        100,
        () => 0.5,
      ).state;
    }
    expect(inWater).toBe(true);
    expect(curDuck.mode).toBe('idle');
    expect(surfaces.heldBy('pet')).toHaveLength(0);
  });
});


/**
 * 宠物四方向拟真门禁（真实 stepActorMotion 位移 → perspective25d 控制器 → ActorGaitRig 写出的 DOM transform）。
 * 正/背面腿垂直跨距仅约 5.4–10.7 画布单位，而支撑期根在屏幕纵向上的真实行程更长，零滑步与不压瘪腿不可兼得；
 * 这里的门禁锁定：四向步频一致（run 上下不再比左右快 28%）、侧视零滑步、正/背面滑步在安全腿长窗内收敛且上下对称、
 * IK 不顶死拉直（reachSat < 1%）、不塌进挂点，以及相位地面路程与 m.frameTravel.ground 严格同源。
 */
const PET_WIDE_GRID: NavGrid = {
  cols: 400, rows: 400, originX: -10000, originY: -10000,
  cell: 50, cellSize: 50, floorMinX: -9000, floorMaxX: 9000, floorMinY: -9000, floorMaxY: 9000,
} as unknown as NavGrid;

function mulTfM(a: readonly number[], b: readonly number[]): number[] {
  return [
    a[0]! * b[0]! + a[2]! * b[1]!, a[1]! * b[0]! + a[3]! * b[1]!,
    a[0]! * b[2]! + a[2]! * b[3]!, a[1]! * b[2]! + a[3]! * b[3]!,
    a[0]! * b[4]! + a[2]! * b[5]! + a[4]!, a[1]! * b[4]! + a[3]! * b[5]! + a[5]!,
  ];
}

function tfOf(text: string | null): number[] {
  let acc = [1, 0, 0, 1, 0, 0];
  for (const m of (text ?? '').matchAll(/(translate|rotate|scale)\(([^)]+)\)/g)) {
    const p = m[2]!.trim().split(/[\s,]+/).map(Number);
    let t = [1, 0, 0, 1, 0, 0];
    if (m[1] === 'translate') t = [1, 0, 0, 1, p[0]!, p[1] ?? 0];
    else if (m[1] === 'scale') t = [p[0]!, 0, 0, p[1] ?? p[0]!, 0, 0];
    else {
      const r = (p[0]! * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
      if (p.length >= 3) t = mulTfM([1, 0, 0, 1, p[1]!, p[2]!], mulTfM([c, sn, -sn, c, 0, 0], [1, 0, 0, 1, -p[1]!, -p[2]!]));
      else t = [c, sn, -sn, c, 0, 0];
    }
    acc = mulTfM(acc, t);
  }
  return acc;
}

function rootLocalOf(root: FakeSvgEl, node: FakeSvgEl, x: number, y: number): { x: number; y: number } {
  let m = [1, 0, 0, 1, 0, 0];
  for (let el: FakeSvgEl | null = node; el && el !== root; el = el.parentNode) {
    m = mulTfM(tfOf(el.getAttribute('transform')), m);
  }
  return { x: m[0]! * x + m[2]! * y + m[4]!, y: m[1]! * x + m[3]! * y + m[5]! };
}

function measurePetDir(pet: PetKind, kind: 'walk' | 'run', facing: FacingDir) {
  const markup = renderPet4DirInner(pet, content.petDef(pet)!, {});
  const root = parseFakeSvg(
    '<g class="room-pet is-walking" data-facing="' + facing + '"><g transform="scale(' + (facing === 'left' ? -1 : 1) + ' 1) translate(-50 -95)">' + markup + '</g></g>',
    'g',
  );
  const rig = new ActorGaitRig(root as unknown as Element);
  const viewName = facing === 'down' ? 'front' : facing === 'up' ? 'back' : 'side';
  const view = root.querySelector('.pet-view-' + viewName + '[data-pose="upright"]')!;
  const groups = Array.from(view.querySelectorAll('g[data-paw]'))
    .sort((a, b) => Number(a.getAttribute('data-paw')) - Number(b.getAttribute('data-paw')))
    .map(g => {
      const [ox, oy] = g.getAttribute('data-origin')!.split(',').map(Number);
      return {
        pawIdx: Number(g.getAttribute('data-paw')), ox: ox!, oy: oy!,
        wrap: g.querySelector('.pet-paw-wrap')!, fill: g.querySelector('.pet-leg-fill')!,
        bone: Number(g.getAttribute('data-bone') ?? 11),
      };
    });

  const m = createActorMotion({ x: 0, y: 0 }, facing);
  m.jogging = kind === 'run';
  m.path = [{
    x: facing === 'right' ? 60000 : facing === 'left' ? -60000 : 0,
    y: facing === 'down' ? 60000 : facing === 'up' ? -60000 : 0,
  }];
  const mc = new ActorMotionController();
  const groundSpeed = PET_SPECIES_GAIT[pet][kind === 'run' ? 'run' : 'walk'];
  const dt = 1000 / 60;
  let now = 0;
  const touch = new Map<number, { wx: number; wy: number; maxD: number; rootX: number; rootY: number }>();
  const slips: number[] = [], rootTravels: number[] = [];
  let cyc = 0, prevPhase: number | null = null, groundSum = 0, phaseStart = 0, phaseEnd = 0;
  let symErrMax = 0, satFrames = 0, nPaw = 0, minSpan = Number.POSITIVE_INFINITY;

  for (let f = 0; f < 300; f++) {
    now += dt;
    stepActorMotion(m, dt, { groundSpeed, grid: PET_WIDE_GRID });
    mc.advance({
      key: 'pet4-' + pet, kind: pet, moving: true, visible: true, surface: 'home_wood', gait: kind,
      x: m.x, y: m.y, trace: m.trace, perspective25d: true,
    }, now);
    rig.apply(mc.state, facing);
    const st = mc.state;
    const profile = st.profile!;
    if (f >= 90) {
      if (prevPhase !== null) { let d = st.phase - prevPhase; if (d < -0.5) d += 1; cyc += d; }
      if (f === 90) phaseStart = st.cumulativePhase ?? 0;
      phaseEnd = st.cumulativePhase ?? 0;
      if (f > 90) groundSum += m.frameTravel?.ground ?? 0;
            for (const g of groups) {
        const nums = (g.fill.getAttribute('d') ?? '').match(/-?[0-9.]+/g)!.map(Number);
        const [sx, sy, kx, ky, ax, ay] = [nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!];
        const upper = Math.hypot(kx - sx, ky - sy), lower = Math.hypot(ax - kx, ay - ky);
        const span = Math.hypot(ax - sx, ay - sy);
        symErrMax = Math.max(symErrMax, Math.abs(upper - lower) / Math.max(1e-6, upper));
        minSpan = Math.min(minSpan, span);
        nPaw++;
        if (span >= 2 * g.bone - 0.35 - 0.01) satFrames++;

        const loc = rootLocalOf(root, g.wrap, g.ox, g.oy);
        const wx = m.x + loc.x * PET_CANVAS_UNITS_PER_WORLD;
        const wy = m.y + loc.y * PET_CANVAS_UNITS_PER_WORLD;
        const footIndex = facing === 'left' || facing === 'up' ? g.pawIdx ^ 1 : g.pawIdx;
        const foot = profile.feet.find(ft => ft.index === footIndex)!;
        const inStance = (st.phase - foot.at + 1) % 1 < foot.stance;
        const open = touch.get(g.pawIdx);
        if (inStance) {
          if (!open) touch.set(g.pawIdx, { wx, wy, maxD: 0, rootX: m.x, rootY: m.y });
          else open.maxD = Math.max(open.maxD, Math.hypot(wx - open.wx, wy - open.wy));
        } else if (open) {
          const rt = Math.hypot(m.x - open.rootX, m.y - open.rootY);
          if (rt > 1e-3) { slips.push(open.maxD); rootTravels.push(rt); }
          touch.delete(g.pawIdx);
        }
      }
    }
    prevPhase = st.phase;
  }
  const tSec = (299 - 90) / 60;
  const profile = mc.state.profile!;
  const stepsPerSec = (cyc / tSec) * profile.feet.length;
  const slipPct = slips.length ? (100 * (slips.reduce((a, b) => a + b, 0) / slips.length)) / (rootTravels.reduce((a, b) => a + b, 0) / rootTravels.length) : 0;
  const phaseGround = (phaseEnd - phaseStart) * profile.distance;
  return {
    stepsPerSec,
    slipPct,
    symErrPct: symErrMax * 100,
    reachSatPct: (100 * satFrames) / Math.max(1, nPaw),
    minSpan,
    phaseGround,
    frameGround: groundSum,
  };
}

describe('75 号 Review P2：宠物四方向步频、滑步、骨长稳定与 P0-A 路程同源门禁', () => {
  it('cat/dog/rabbit/duck × walk/run × 四方向：步频四向差 <5%、侧视滑步 <2%、正背面滑步包络与对称、IK 不饱和不塌腿', async () => {
    await withAnimalDom(() => {
      const dirs: readonly FacingDir[] = ['left', 'right', 'down', 'up'];
      for (const pet of ['cat', 'dog', 'rabbit', 'duck'] as const) {
        for (const kind of ['walk', 'run'] as const) {
          const byDir = Object.fromEntries(dirs.map(d => [d, measurePetDir(pet, kind, d)])) as Record<FacingDir, ReturnType<typeof measurePetDir>>;
          const freqs = dirs.map(d => byDir[d].stepsPerSec);
          const meanF = freqs.reduce((a, b) => a + b, 0) / freqs.length;
          const diffPct = ((Math.max(...freqs) - Math.min(...freqs)) / meanF) * 100;
          expect(diffPct, `${pet} ${kind} 四向步频差% ${freqs.join(',')}`).toBeLessThan(5);

          for (const d of dirs) {
            const m = byDir[d];
            const label = `${pet} ${kind} ${d} ${JSON.stringify(m)}`;
            expect(m.frameGround, `${label} 有真实位移`).toBeGreaterThan(1);
            expect(Math.abs(m.phaseGround - m.frameGround) / m.frameGround, `${label} 相位地面路程 vs frameTravel.ground`).toBeLessThan(1e-6);
            expect(m.symErrPct, `${label} 上下段长对称 <=1%`).toBeLessThanOrEqual(1);
            expect(m.reachSatPct, `${label} IK maxReach 饱和`).toBeLessThan(1);
            expect(m.minSpan, `${label} 腿不塌进挂点 minSpan`).toBeGreaterThan(1.5);
            if (d === 'left' || d === 'right') {
              expect(m.slipPct, `${label} 侧视滑步`).toBeLessThan(2);
            } else {
              // 正/背面腿长安全窗包络（改前 walk down 59.6–67.6%、run down 44–61%）
              expect(m.slipPct, `${label} 正/背面滑步包络`).toBeLessThan(kind === 'walk' ? 45 : 55);
            }
          }
          if (kind === 'run') {
            // 修正 28% 步频差后正/背面滑步对称收敛（不再靠反相超快步频掩盖单向滑步）
            expect(Math.abs(byDir.down.slipPct - byDir.up.slipPct), `${pet} run 正背滑步对称`).toBeLessThan(5);
          }
        }
      }
    });
  }, 20000);

  it('四足物种特征不被四向拟真改动破坏：猫狗四足相位、兔后足同步蹦跳腾空、鸭陆地摇摆与游泳零地面印', async () => {
    await withAnimalDom(() => {
      for (const s of ['cat', 'dog'] as const) {
        expect(PET_FAMILIES_V2_PROFILES[s][0].feet).toHaveLength(4);
        expect(new Set(PET_FAMILIES_V2_PROFILES[s][0].feet.map(f => f.at)).size).toBe(4);
      }
      // 兔子后足同相（|at 差| ≤ 0.03）且 run 腾空帧多于 walk
      const rbW = PET_FAMILIES_V2_PROFILES.rabbit[0], rbR = PET_FAMILIES_V2_PROFILES.rabbit[1];
      expect(rbR.distance).toBeGreaterThan(rbW.distance);
      expect(Math.abs(rbW.feet.find(f => f.index === 2)!.at - rbW.feet.find(f => f.index === 3)!.at)).toBeLessThanOrEqual(0.03);
      const airborne = (kind: 'walk' | 'run') => {
        let n = 0;
        for (let i = 0; i < 200; i++) {
          const pose = animalPose('rabbit', { kind, phase: i / 200, blend: 1 }, 1);
          if (pose.feet.every(f => f.height > 0.01)) n++;
        }
        return n;
      };
      expect(airborne('run')).toBeGreaterThan(airborne('walk'));

      // 鸭子陆地摇摆 sway 非零且 walk 始终至少一爪着地；游泳是划水相位、不装可达地面 profile
      const swayVals = [];
      for (let i = 0; i < 64; i++) swayVals.push(Math.abs(animalPose('duck', { kind: 'walk', phase: i / 64, blend: 1 }, 1).sway));
      expect(Math.max(...swayVals)).toBeGreaterThan(1);
      const layer = new FootprintLayer(new FakeSvgEl('g') as unknown as Element);
      for (let i = 1; i <= 40; i++) {
        layer.track({ key: 'duck-swim4', kind: 'duck', x: 0, y: i * 1.5, moving: true, visible: true, surface: 'water', swimming: true, gait: 'walk' }, i * 50);
        expect(layer.activeCount).toBe(0);
      }
      // 鸭泳 animalRig 不装可达地面 profile（state.profile 保持未安装）
      const duckArt = renderPet4DirInner('duck', content.petDef('duck')!, {});
      const dRoot = parseFakeSvg('<g class="room-pet is-walking">' + duckArt + '</g>', 'g');
      const dRig = new ActorGaitRig(dRoot as unknown as Element);
      const swimState: Parameters<typeof dRig.apply>[0] = { species: 'duck', kind: 'walk', phase: 0.3, blend: 1, swimming: true };
      dRig.apply(swimState, 'left');
      expect(swimState?.profile).toBeUndefined();
    });
  });
});
