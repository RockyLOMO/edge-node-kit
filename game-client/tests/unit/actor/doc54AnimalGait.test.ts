/**
 * 54 号 T16 + T17：四物种步态、骨长合同（<= 1%）与全部 35 项宠物专属行为动态闭环验收（doc54AnimalGait）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ActorMotionController, animals } from '../../../src/core/scene/movement/actorMotion';
import { animalPose } from '../../../src/core/scene/movement/animalSolver';
import { solveQuadrupedLimbIK } from '../../../src/core/scene/movement/biomechanics';
import { PET_ALL_ACTIONS } from '../../../src/core/scene/actor/petSpecies';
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
        const at = animals[s][0].feet.map((f) => f.at);
        expect(new Set(at).size).toBe(4);
      }
      // 兔子慢跳 vs 快跳：步距增大、后腿相位差 <= 0.03、悬空比例更高
      const slowRabbit = animals.rabbit[0];
      const fastRabbit = animals.rabbit[1];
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
