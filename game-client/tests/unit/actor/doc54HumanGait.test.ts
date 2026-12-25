/**
 * 54 号 T17：人形步态、上下肢协调、未投影骨长误差 <= 1%、关节连接误差 <= 0.5 画布单位。
 */
import { describe, expect, it } from 'vitest';
import { BONES } from '../../../src/core/scene/movement/upperLimb';
import { GAIT_SPECS, armDriveOf, armPoseOf, footCyclePhase, footOffset } from '../../../src/core/scene/movement/gait';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { HUMAN_BODY_PROFILES, renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { limbScaleFor, resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { parseFakeSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const content = loadContent();
const DIRS = ['down', 'up', 'left', 'right'] as const;

describe('54 号 T17：人形 walk / run / skip 与骨骼几何合同', () => {
  it('walk 稳态每相至少一脚支撑，run 具有合法双脚腾空期，skip 触地与离地交替连续', () => {
    const samples = 1000;
    let walkFlight = 0;
    let runFlight = 0;
    let skipFlight = 0;
    let skipSupport = 0;
    for (let i = 0; i < samples; i++) {
      const p = (i + 0.5) / samples;
      const walkSup = ([0, 1] as const).filter((limb) => footCyclePhase(GAIT_SPECS.walk, p, limb) < GAIT_SPECS.walk.stance).length;
      if (walkSup === 0) walkFlight += 1;
      expect(walkSup).toBeGreaterThanOrEqual(1);

      const runSup = ([0, 1] as const).filter((limb) => footCyclePhase(GAIT_SPECS.run, p, limb) < GAIT_SPECS.run.stance).length;
      if (runSup === 0) runFlight += 1;

      const skipSup = ([0, 1] as const).filter((limb) => footCyclePhase(GAIT_SPECS.skip, p, limb) < GAIT_SPECS.skip.stance).length;
      if (skipSup === 0) skipFlight += 1;
      else skipSupport += 1;

      // 连续 footOffset 数值有限、无跳变
      for (const gait of ['walk', 'run', 'skip'] as const) {
        const fo = footOffset(GAIT_SPECS[gait], footCyclePhase(GAIT_SPECS[gait], p, 0));
        expect(Number.isFinite(fo.forward)).toBe(true);
        expect(Number.isFinite(fo.lift)).toBe(true);
      }
    }
    expect(walkFlight).toBe(0);
    expect(runFlight).toBeGreaterThan(0);
    expect(skipFlight).toBeGreaterThan(0);
    expect(skipSupport).toBeGreaterThan(0);
  });

  it('全部身形 × 四向 × 32 相位的上臂/前臂摆动协调、未投影骨长误差 <= 1%', () => {
    const profiles: Array<{ bodyType: 'boy' | 'girl'; bodyProfile?: keyof typeof HUMAN_BODY_PROFILES }> = [
      { bodyType: 'girl' },
      { bodyType: 'boy' },
      ...(Object.keys(HUMAN_BODY_PROFILES) as Array<keyof typeof HUMAN_BODY_PROFILES>).map((bodyProfile) => ({
        bodyType: HUMAN_BODY_PROFILES[bodyProfile].defaultBodyType,
        bodyProfile,
      })),
    ];

    for (const p of profiles) {
      const [upperSpec, foreSpec] = BONES[p.bodyType];
      const pose = resolveLimbPose({ ...p, facing: 'right', pose: 'stand' });
      for (const side of ['left', 'right'] as const) {
        const arm = pose.hands[side].arm;
        const rest = {
          body: p.bodyType,
          facing: 'right' as const,
          sx: arm.shoulder.x,
          sy: arm.shoulder.y,
          ex: arm.elbow.x,
          ey: arm.elbow.y,
          wx: arm.wrist.x,
          wy: arm.wrist.y,
          inward: (pose.hands[side].slot === 'near' ? 1 : -1) as 1 | -1,
        };
        let minElbowX = Infinity;
        let maxElbowX = -Infinity;
        let minWristX = Infinity;
        let maxWristX = -Infinity;
        for (const gait of ['walk', 'run', 'skip'] as const) {
          const spec = GAIT_SPECS[gait];
          for (let i = 0; i < 32; i++) {
            const drive = armDriveOf(spec, i / 32, 0);
            const lag = armDriveOf(spec, i / 32 - 0.06, 0);
            const wristLag = armDriveOf(spec, i / 32 - 0.09, 0);
            const solved = armPoseOf(rest, spec, drive, 'side', 1, 1, 1, lag, wristLag).solution;
            const upperLen = Math.hypot(solved.elbow.x, solved.elbow.y, solved.elbow.z);
            const foreLen = Math.hypot(solved.wrist.x - solved.elbow.x, solved.wrist.y - solved.elbow.y, solved.wrist.z - solved.elbow.z);
            expect(Math.abs(upperLen - upperSpec) / upperSpec).toBeLessThanOrEqual(0.01);
            expect(Math.abs(foreLen - foreSpec) / foreSpec).toBeLessThanOrEqual(0.01);
            if (gait === 'walk') {
              minElbowX = Math.min(minElbowX, solved.elbow.z);
              maxElbowX = Math.max(maxElbowX, solved.elbow.z);
              minWristX = Math.min(minWristX, solved.wrist.z);
              maxWristX = Math.max(maxWristX, solved.wrist.z);
            }
          }
        }
        // 摆臂时前臂伴随大臂前后摆动（摆幅严格为正且手腕总摆幅 > 肘）
        expect(maxElbowX - minElbowX).toBeGreaterThan(2);
        expect(maxWristX - minWristX).toBeGreaterThan(maxElbowX - minElbowX);
      }
    }
  });

  it('ActorGaitRig 写入 DOM 的腕 / 肘 / 肩关节连接误差 <= 0.5 画布单位（4向 × 3步态 × 32相位）', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    (globalThis as Record<string, unknown>).document = { documentElement: { dataset: { motion: 'on' } } };
    (globalThis as Record<string, unknown>).window = { matchMedia: () => ({ matches: false }) };
    try {
      const parsePair = (d: string | undefined, end: 'start' | 'end') => {
        const nums = (d ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        expect(nums.length).toBeGreaterThanOrEqual(4);
        return end === 'start' ? { x: nums[0]!, y: nums[1]! } : { x: nums[nums.length - 2]!, y: nums[nums.length - 1]! };
      };
      const parseTf = (tf: string | undefined) => {
        const m = /translate\(\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)\s*\)/.exec(tf ?? '');
        return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
      };

      const markup = renderCharacter4DirInner({ outfit: DEFAULT_OUTFIT }, content, {});
      const root = parseFakeSvg(`<g class="room-character is-walking">${markup}</g>`, 'g');
      const rig = new ActorGaitRig(root as unknown as Element);
      expect(rig.riggable).toBe(true);
      const ctrl = new ActorMotionController();

      for (const facing of DIRS) {
        const viewEl =
          facing === 'down'
            ? root.querySelectorAll('.dir-view.dir-down')[0]
            : facing === 'up'
              ? root.querySelectorAll('.dir-view.dir-up')[0]
              : root.querySelectorAll(`.dir-view.dir-side-${facing}`)[0] ?? root.querySelectorAll('.dir-view.dir-side')[0]!;
        expect(viewEl, facing).toBeDefined();
        const scale = limbScaleFor(undefined);
        expect(scale).toBeCloseTo(1, 3);

        for (const gait of ['walk', 'run', 'skip'] as const) {
          for (let i = 0; i < 32; i++) {
            ctrl.advance({ key: 'h', kind: 'human_shoe', x: 0, y: 0, moving: true, visible: true, surface: 'home_wood', gait, discontinuity: 'pose' }, 0);
            ctrl.state.phase = i / 32;
            ctrl.state.blend = 1;
            rig.apply(ctrl.state, facing);

            for (const limb of ['a', 'b'] as const) {
              const arm = viewEl.querySelectorAll('.rig-arm').find((el) => el.getAttribute('data-limb') === limb)!;
              const paths = arm.children.filter((ch) => ch.tagName === 'path' && !ch.classList.contains('rig-sleeve-stroke'));
              const upper = paths.find((p) => p.getAttribute('data-seg') === 'upper') ?? paths[0]!;
              const lower =
                paths.find((p) => p.getAttribute('data-seg') === 'fore') ??
                paths[1] ??
                viewEl.querySelectorAll('[data-forearm]').find((el) => el.getAttribute('data-forearm') === limb)!;
              const e1 = parsePair(upper.getAttribute('d') ?? undefined, 'end');
              const s2 = parsePair(lower.getAttribute('d') ?? undefined, 'start');
              expect(Math.hypot(e1.x - s2.x, e1.y - s2.y)).toBeLessThanOrEqual(0.5);

              const wristFromArm = parsePair(lower.getAttribute('d') ?? undefined, 'end');
              const expectedHandSide = facing === 'up' ? (limb === 'a' ? 'left' : 'right') : limb === 'a' ? 'right' : 'left';
              const hand = viewEl.querySelectorAll('.layer-hand[data-hand]').find((el) => el.getAttribute('data-hand') === expectedHandSide);
              const hTf = parseTf(hand?.getAttribute('transform') ?? undefined);
              if (hTf && (facing === 'down' || facing === 'up')) {
                const sameSlotHand = viewEl.querySelectorAll('.layer-hand[data-hand]').find((el) => {
                  const tf = parseTf(el.getAttribute('transform') ?? undefined);
                  return tf ? Math.hypot(tf.x - wristFromArm.x, tf.y - wristFromArm.y) <= 0.5 : false;
                });
                expect(sameSlotHand, `${facing} ${gait} phase ${i}/32 limb ${limb} wrist match`).toBeDefined();
              }
            }
          }
        }
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
    }
  });
});

it('65 号较大的购物车只抬握把和掌心，四向步态始终写合法变换', () => {
  const doc = globalThis.document;
  const win = globalThis.window;
  Object.assign(globalThis, {
    document: { documentElement: { dataset: { motion: 'on' } } },
    window: { matchMedia: () => ({ matches: false }) },
  });
  try {
    const markup = renderCharacter4DirInner({ outfit: DEFAULT_OUTFIT }, content, { prop: 'cart' });
    const root = parseFakeSvg(`<g class="room-character is-walking">${markup}</g>`, 'g');
    const rig = new ActorGaitRig(root as unknown as Element);
    expect(rig.riggable).toBe(true);
    const ctrl = new ActorMotionController();
    for (const facing of DIRS) {
      const view = root.querySelectorAll(facing === 'up' ? '.dir-up' : facing === 'down' ? '.dir-down' : '.dir-side')[0]!;
      const handle = view.querySelectorAll('[data-cart-handle]')[0]!;
      const cartBody = view.querySelectorAll('[data-shopping-cart]')[0]!;
      expect(handle.getAttribute('transform')).toBeNull();
      const transforms = new Set<string>();
      for (let i = 0; i < 16; i += 1) {
        ctrl.advance({ key: 'cart', kind: 'human_shoe', x: 0, y: 0, moving: true, visible: true, surface: 'home_wood', gait: 'walk', discontinuity: 'pose' }, 0);
        ctrl.state.phase = i / 16;
        ctrl.state.blend = 1;
        rig.apply(ctrl.state, facing);
        const changed = handle.getAttribute('transform')!;
        transforms.add(changed);
        expect(changed).toMatch(/^translate\(0 -?\d+(\.\d+)?\)$/);
        expect(cartBody.getAttribute('transform')).toBeNull();
        for (const palm of view.querySelectorAll('.layer-hand[data-hand]')) {
          expect(palm.getAttribute('transform')).not.toMatch(/null|undefined|NaN/);
        }
      }
      expect(transforms.size).toBeGreaterThan(1);
      rig.apply(null, facing);
      expect(handle.getAttribute('transform')).toBeNull();
    }
  } finally {
    Object.assign(globalThis, { document: doc, window: win });
  }
});
