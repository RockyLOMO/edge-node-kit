import { afterEach, describe, expect, it, vi } from 'vitest';
import { build2DNavGrid, type Vec2 } from '../../../src/core/home/roomNav';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import {
  REDUCED_MOTION_GAIT_SCALE, armDriveOf, armPoseOf, footCyclePhase, footGrounded, gaitViewOf,
  type GaitKind, type LegRigRest, type LimbTransforms,
} from '../../../src/core/scene/movement/gait';
import {
  HUMAN_GAIT3D_SPECS, humanGait3DToGaitFrame, solveHumanGait3D,
} from '../../../src/core/scene/movement/humanGait3d';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import type { BodyType, FacingDir } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { WORLD_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';
import { applyMatrix, parseSvgTransform } from '../../dynamic-visual/probes/anchors';
import { parseFakeSvg, type FakeSvgEl } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const content = loadContent();
const directions = ['right', 'left', 'down', 'up'] as const;
const kinds = ['walk', 'run', 'skip'] as const;
const samples = 64;
const pxPerUnit = 1 / WORLD_ACTOR_SCALE;
const grid = build2DNavGrid({ originX: -500, originY: -500, cols: 40, rows: 40, cellSize: 25 });
const targets = { right: { x: 400, y: 0 }, left: { x: -400, y: 0 }, down: { x: 0, y: 400 }, up: { x: 0, y: -400 } };
const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);
const range = (values: number[]) => Math.max(...values) - Math.min(...values);

function restOf(shin: FakeSvgEl): LegRigRest {
  const [hipX, hipY, kneeX, kneeY, soleX, soleY] = ['hip', 'knee', 'sole'].flatMap(key => {
    const pair = shin.getAttribute(`data-${key}`)!.split(',').map(Number);
    if (pair.length !== 2 || !pair.every(Number.isFinite)) throw new Error(`invalid rig-shin ${key}`);
    return pair;
  });
  return { hipX, hipY, kneeX, kneeY, soleX, soleY };
}

function mount(facing: FacingDir, bodyType: BodyType = 'girl') {
  const markup = renderCharacterSVG({
    appearance: { skin: 'peach', eyes: 'blue', bodyType },
    outfit: { ...DEFAULT_OUTFIT, dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight' },
  }, content, { facing, still: true });
  const root = parseFakeSvg(markup);
  root.setAttribute('class', gaitViewOf(facing) === 'side' ? `dir-side dir-side-${facing}` : `dir-${facing}`);
  const read = (slot: string) => restOf(root.querySelector(`.rig-shin[data-limb="${slot}"]`)!);
  return { root, rest: { a: read('a'), b: read('b') } };
}

// 沿 60 号 SVG 探针的矩阵路径还原画面。裤筒上端在小腿局部空间，必须每帧精确跟住大腿髋点。
function geometry(r: LegRigRest, tf: LimbTransforms) {
  const thigh = parseSvgTransform(tf.thigh);
  const shin = parseSvgTransform(tf.shin);
  if (!thigh || !shin || !parseSvgTransform(tf.foot)) throw new Error('invalid SVG gait transform');
  const hip = applyMatrix(thigh, r.hipX, r.hipY);
  const knee = applyMatrix(shin, r.kneeX, r.kneeY);
  const sole = applyMatrix(shin, r.soleX, r.soleY);
  const pant = applyMatrix(shin, tf.pantHipX, tf.pantHipY);
  const ratios = [
    distance(hip, knee) / Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY),
    distance(knee, sole) / Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY),
  ];
  return { hip, knee, sole, ratios, seamError: distance(hip, pant) };
}

// 每周期走两步。走真实路径并预热一个周期，再留两个完整周期，避免用不足一整段的支撑期稀释滑步。
function simulate(facing: FacingDir, kind: GaitKind) {
  const actor = createActorMotion({ x: 0, y: 0 }, facing);
  actor.jogging = kind === 'run';
  actor.path = [targets[facing]];
  const controller = new ActorMotionController();
  const groundSpeed = actor.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
  const stride = { walk: 21, run: 38, skip: 24 }[kind];
  const dt = 2000 * stride / (groundSpeed * samples);
  const frames = [];
  const contacts: number[] = [];
  for (let i = 0; i <= 3 * samples; i++) {
    if (i > 0) stepActorMotion(actor, dt, { grid, groundSpeed });
    controller.advance({
      key: 'human-77', kind: 'human_shoe', gait: kind, humanSolver: 'projected-3d',
      visible: true, moving: actor.path.length > 0, surface: 'paving', perspective25d: true,
      x: actor.x, y: actor.y, trace: actor.trace,
    }, i * dt, { onContact: event => contacts.push(event.phase) });
    if (i >= samples) frames.push({ x: actor.x, y: actor.y, state: { ...controller.state } });
  }
  expect(controller.state.spec?.stride).toBe(stride);
  expect(controller.state.cumulativePhase).toBeCloseTo(3, 8);
  expect(contacts).toHaveLength(6);
  for (const phase of contacts) expect(phase % .5).toBeCloseTo(HUMAN_GAIT3D_SPECS[kind].contactAt / 2, 8);
  expect(controller.state.facing).toBe(facing);
  expect(frames[0].state.blend).toBe(1);
  return frames;
}

function measure(facing: FacingDir, frames: ReturnType<typeof simulate>, motionScale: number) {
  const { rest } = mount(facing);
  const ratios: number[] = [], errors: number[] = [], depth: number[] = [], rises: number[] = [];
  const support: number[] = [], swing: number[] = [], slips: number[] = [];
  const touches = new Map<number, { root: Vec2; foot: Vec2; drift: number }>();
  for (const root of frames) {
    const { kind, spec, phase, blend } = root.state;
    if (!spec) throw new Error('missing controller gait spec');
    const pose = solveHumanGait3D({ kind, spec, phase, blend, facing, pxPerUnit, motionScale }, rest);
    const frame = humanGait3DToGaitFrame(pose, rest, facing);
    const points = [geometry(rest.a, frame.legs[0]), geometry(rest.b, frame.legs[1])];
    rises.push(frame.hipRise);
    depth.push(Math.abs(points[0].sole.y - points[1].sole.y));
    for (const leg of [pose.legs.left, pose.legs.right]) {
      const { index, grounded, kneeInteriorDeg } = leg;
      const q = footCyclePhase(spec, phase, index);
      if (grounded !== footGrounded(spec, q)) throw new Error(`out-of-phase foot ${index} at ${phase}`);
      const { sole, ratios: pair, seamError } = points[index];
      ratios.push(...pair);
      errors.push(seamError);
      if (!grounded) {
        touches.delete(index);
        const t = (q - spec.stance) / (1 - spec.stance);
        if (t >= .25 && t <= .75) swing.push(kneeInteriorDeg);
        continue;
      }
      if (Math.abs(leg.sole3.v) > 1e-6) throw new Error(`floating support foot at ${phase}`);
      support.push(kneeInteriorDeg);
      // 左视画面在角色外层镜像。只从触地时刻开始量，忽略开头正在支撑的半段。
      const foot = { x: root.x + (facing === 'left' ? -1 : 1) * sole.x / pxPerUnit, y: root.y + sole.y / pxPerUnit };
      if (q < 1 / samples - 1e-8) touches.set(index, { root, foot, drift: 0 });
      const hit = touches.get(index);
      if (!hit) continue;
      hit.drift = Math.max(hit.drift, distance(foot, hit.foot));
      if (q + 1 / samples >= spec.stance) slips.push(100 * hit.drift / distance(root, hit.root));
    }
  }
  expect(slips.length).toBeGreaterThanOrEqual(2);
  return { ratios, errors, depth, rises, support, swing, slip: Math.max(...slips) };
}

describe('77 号人物投影 · 每周期 64 帧，真实移动与 SVG 骨架', () => {
  for (const facing of directions) for (const kind of kinds) {
    it(`${facing} ${kind} 两段骨长、裤筒与世界坐标支撑脚`, () => {
      const frames = simulate(facing, kind);
      const m = measure(facing, frames, 1);
      const side = gaitViewOf(facing) === 'side';
      expect(Math.min(...m.ratios)).toBeGreaterThanOrEqual(side ? .96 : .65);
      expect(Math.max(...m.ratios)).toBeLessThanOrEqual(side ? 1.04 : 1.08);
      expect(Math.max(...m.errors)).toBeLessThan(.1);
      if (side && kind === 'run') expect(m.slip).toBeLessThan(10);
      if (kind === 'walk') {
        expect(m.slip).toBeLessThan(side ? 8 : 45);
        if (side) {
          expect(Math.min(...m.support)).toBeGreaterThanOrEqual(146);
          expect(Math.max(...m.support)).toBeLessThanOrEqual(170);
          expect(Math.min(...m.swing)).toBeGreaterThanOrEqual(118);
          expect(Math.min(...m.swing)).toBeLessThanOrEqual(144);
          expect(range(m.rises)).toBeGreaterThanOrEqual(2.2);
          expect(range(m.rises)).toBeLessThanOrEqual(5.5);
        } else expect(Math.max(...m.depth)).toBeGreaterThanOrEqual(20);
      }
      const reduced = measure(facing, frames, REDUCED_MOTION_GAIT_SCALE);
      // SVG translate / rotate 分别量化至 0.05px / 0.1°，允许一次取整的漂移差。
      expect(reduced.slip).toBeLessThanOrEqual(m.slip + .25);
    });
  }
});

describe('77 号人物投影 · 对称性、起停和脚掌滚转', () => {
  for (const kind of kinds) {
    it(`${kind} 换腿错开半周期后，三维关节在矢状面两侧镜像`, () => {
      let error = 0;
      for (const facing of directions) {
        const pose = (phase: number) => solveHumanGait3D({ kind, phase, blend: 1, facing, pxPerUnit, motionScale: 1 });
        for (let i = 0; i < samples; i++) {
          const a = pose(i / samples).legs.right;
          const b = pose((i / samples + .5) % 1).legs.left;
          for (const joint of ['hip3', 'knee3', 'sole3'] as const) {
            const l = a[joint], r = b[joint];
            error = Math.max(error, Math.abs(l.u + r.u), Math.abs(l.v - r.v), Math.abs(l.w - r.w));
          }
        }
      }
      expect(error).toBeLessThan(1e-4);
    });
  }

  it('blend=0 精确归位到两种体型各自 SVG 的髋、膝、脚底', () => {
    let error = 0;
    for (const bodyType of ['girl', 'boy'] as const) for (const facing of directions) {
      const { rest } = mount(facing, bodyType);
      for (const kind of kinds) for (const phase of [0, .25, .5, .75]) {
        const pose = solveHumanGait3D({ kind, phase, blend: 0, facing, pxPerUnit, motionScale: 1, bodyType }, rest);
        const frame = humanGait3DToGaitFrame(pose, rest, facing);
        [rest.a, rest.b].forEach((r, i) => {
          const p = geometry(r, frame.legs[i]);
          error = Math.max(error, distance(p.hip, { x: r.hipX, y: r.hipY }),
            distance(p.knee, { x: r.kneeX, y: r.kneeY }), distance(p.sole, { x: r.soleX, y: r.soleY }));
        });
      }
    }
    expect(error).toBeLessThan(.05);
  });

  it('侧走着地、贴掌、蹬离单调连续，滚转角覆盖 -13° 到 +28°', () => {
    const spec = HUMAN_GAIT3D_SPECS.walk;
    for (const facing of ['left', 'right'] as const) {
      const angles = Array.from({ length: 101 }, (_, i) => {
        const phase = spec.contactAt / 2 + spec.stance * i / 100;
        const pose = solveHumanGait3D({ kind: 'walk', phase, blend: 1, facing, pxPerUnit, motionScale: 1 });
        return [pose.legs.left, pose.legs.right].find(l => l.index === 1)!.footPitchDeg;
      });
      expect(angles[0]).toBeCloseTo(-13, 4);
      expect(angles[50]).toBeCloseTo(0, 4);
      expect(angles[100]).toBeCloseTo(28, 4);
      const deltas = angles.slice(1).map((a, i) => a - angles[i]);
      expect(Math.min(...deltas)).toBeGreaterThanOrEqual(-1e-6);
      expect(Math.max(...deltas)).toBeLessThan(2);
    }
  });

  it('非有限输入及大步距不会污染骨架或 SVG', () => {
    const { rest } = mount('right');
    for (const bad of [NaN, Infinity, -1, 0, 54]) {
      const pose = solveHumanGait3D({
        kind: 'walk', spec: { ...HUMAN_GAIT3D_SPECS.walk, stride: bad },
        phase: bad === 54 ? .15 : bad, blend: bad === 54 ? 1 : bad,
        facing: 'right', pxPerUnit: bad === 54 ? pxPerUnit : bad, motionScale: 1,
      }, rest);
      const frame = humanGait3DToGaitFrame(pose, rest, 'right');
      // JSON 序列化会把 NaN 和 Infinity 转成 null。
      expect(JSON.stringify({ pose, frame })).not.toMatch(/NaN|Infinity|:null/);
    }
  });
});

describe('77 号人物投影 · 连续长裤绑定', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('侧走手臂沿用 armPoseOf，肘部和腕部依次滞后，方向槽位正确', () => {
    vi.stubGlobal('document', { documentElement: { dataset: { motion: 'on' } } });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const facing = 'right';
    const { root } = mount(facing);
    const rig = new ActorGaitRig(root as unknown as Element);
    const { shoulder, elbow, wrist } = resolveLimbPose({ facing, bodyType: 'girl', pose: 'stand' }).arms.a;
    const rest = { sx: shoulder.x, sy: shoulder.y, ex: elbow.x, ey: elbow.y, wx: wrist.x, wy: wrist.y, inward: 1, facing, body: 'girl' } as const;
    const spec = { ...HUMAN_GAIT3D_SPECS.walk, minFlex: 18, elbow: 32, lag: .04, armSwing: 22, backSwing: 18 };
    for (const phase of [.05, .26, .57, .81]) {
      const drive = (lag: number) => armDriveOf(spec, phase - lag, 0);
      const expected = armPoseOf(rest, spec, drive(0), 'side', 1, 1, 1, drive(spec.lag), drive(spec.lag + .02));
      let observed = false;
      rig.inspect = (side, solution) => {
        if (side !== 'right') return;
        observed = true;
        expect(solution.angles.swing).toBeCloseTo(expected.solution.angles.swing, 7);
        expect(solution.angles.flex).toBeCloseTo(expected.solution.angles.flex, 7);
        expect(solution.angles.wrist).toBeCloseTo(expected.solution.angles.wrist, 7);
      };
      rig.apply({ kind: 'walk', humanSolver: 'projected-3d', phase, blend: 1 }, facing);
      expect(observed).toBe(true);
    }
  });

  it('真实长裤持续变形，新旧切换复用 SVG，停步恢复原路径', () => {
    vi.stubGlobal('document', { documentElement: { dataset: { motion: 'on' } } });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const { root } = mount('right');
    const rig = new ActorGaitRig(root as unknown as Element);
    const pants = root.querySelectorAll('.rig-pants');
    expect(pants).toHaveLength(2);
    const paths = pants.map(el => el.querySelector('[data-pant-layer="silhouette"]')!);
    const before = paths.map(el => el.getAttribute('d'));
    const seen = paths.map(() => new Set<string>());
    const frames = simulate('right', 'walk');
    for (const { state } of frames.slice(0, samples)) {
      rig.apply(state, 'right');
      expect(rig.lastGait3D?.phase).toBeCloseTo(state.phase, 7);
      paths.forEach((path, index) => {
        const d = path.getAttribute('d');
        expect(d).toBeTruthy();
        expect(d).not.toMatch(/NaN|Infinity/);
        seen[index].add(d!);
      });
    }
    for (const changes of seen) expect(changes.size).toBeGreaterThan(1);
    rig.apply({ kind: 'walk', humanSolver: 'legacy-2d', phase: .1, blend: 1 }, 'right');
    expect(rig.lastGait3D).toBeNull();
    rig.apply(frames[0].state, 'right');
    rig.apply(null, 'right');
    paths.forEach((path, index) => {
      expect(root.querySelectorAll('.rig-pants')[index].querySelector('[data-pant-layer="silhouette"]')).toBe(path);
      expect(path.getAttribute('d')).toBe(before[index]);
    });
  });
});
