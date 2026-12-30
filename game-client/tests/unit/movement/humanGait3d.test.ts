import { afterEach, describe, expect, it, vi } from 'vitest';
import { build2DNavGrid, type Vec2 } from '../../../src/core/home/roomNav';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import type { MotionContactEvent } from '../../../src/core/scene/movement/footsteps';
import {
  GAIT_SPECS, REDUCED_MOTION_GAIT_SCALE, angleDelta, armDriveOf, armPoseOf, footCyclePhase, footGrounded, gaitViewOf,
  type GaitKind, type LegRigRest, type LimbTransforms,
} from '../../../src/core/scene/movement/gait';
import {
  HUMAN_GAIT3D_SPECS, LAB_GAIT_SCALE, STRIDE_ANKLE_HEIGHT, humanGait3DToGaitFrame, solveHumanGait3D,
  type HumanGait3DPoint,
} from '../../../src/core/scene/movement/humanGait3d';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { BONES, REST, type ArmSolution } from '../../../src/core/scene/movement/upperLimb';
import type { BodyType, FacingDir } from '../../../src/core/types';
import { renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { prepareProjectedShoes } from '../../../src/ui/scene/actor/projectedLegArt';
import { sandboxCostume } from '../../../src/ui/scene/movement/motionLabSandbox';
import { applyMatrix, mulMatrix, parseSvgTransform } from '../../dynamic-visual/probes/anchors';
import { parseFakeSvg, FakeSvgEl } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const content = loadContent();
const directions = ['right', 'left', 'down', 'up'] as const;
const kinds = ['walk', 'run', 'skip'] as const;
const samples = 64;
const pxPerUnit = 1 / LAB_GAIT_SCALE;
const grid = build2DNavGrid({ originX: -500, originY: -500, cols: 40, rows: 40, cellSize: 25 });
const targets = { right: { x: 400, y: 0 }, left: { x: -400, y: 0 }, down: { x: 0, y: 400 }, up: { x: 0, y: -400 } };
const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);
const length3 = (a: HumanGait3DPoint, b: HumanGait3DPoint) => Math.hypot(a.u - b.u, a.v - b.v, a.w - b.w);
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
  const markup = renderCharacter4DirInner(bodyType === 'boy' ? sandboxCostume().look : {
    appearance: { skin: 'peach', eyes: 'blue', bodyType },
    outfit: { ...DEFAULT_OUTFIT, dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight' },
  }, content, { pose: 'stand', expression: 'smile' });
  const art = parseFakeSvg(markup);
  art.setAttribute('data-actor-scale', String(LAB_GAIT_SCALE));
  // 沙盒的对称外观左右共用一张侧面 SVG。切换方向时只换解剖槽位和外层镜像。
  const root = art.querySelector(gaitViewOf(facing) === 'side' ? '.dir-side' : `.dir-${facing}`)!;
  const read = (slot: string) => restOf(root.querySelector(`.rig-shin[data-limb="${slot}"]`)!);
  return { art, root, rest: { a: read('a'), b: read('b') } };
}

function mountRig(facing: FacingDir, bodyType: BodyType = 'boy') {
  vi.stubGlobal('document', {
    documentElement: { dataset: { motion: 'on' } },
    createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
  });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  const mounted = mount(facing, bodyType);
  const art = mounted.art as unknown as Element;
  prepareProjectedShoes(art);
  return { ...mounted, rig: new ActorGaitRig(art) };
}

// 沿 60 号 SVG 探针的矩阵路径还原画面。裤筒上端在小腿局部空间，必须每帧精确跟住大腿髋点。
function geometry(r: LegRigRest, tf: LimbTransforms) {
  const thigh = parseSvgTransform(tf.thigh);
  const shin = parseSvgTransform(tf.shin);
  if (!thigh || !shin || !parseSvgTransform(tf.foot)) throw new Error('invalid SVG gait transform');
  const hip = applyMatrix(thigh, r.hipX, r.hipY);
  const knee = applyMatrix(shin, r.kneeX, r.kneeY);
  const sole = applyMatrix(shin, r.soleX, r.soleY);
  const ankle = applyMatrix(shin, r.soleX, r.soleY - STRIDE_ANKLE_HEIGHT);
  const pant = applyMatrix(shin, tf.pantHipX, tf.pantHipY);
  const ratios = [
    distance(hip, knee) / Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY),
    distance(knee, sole) / Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY),
  ];
  return { hip, knee, ankle, sole, ratios, seamError: distance(hip, pant) };
}

const strideOf = { walk: 25, run: 46, skip: 24 } as const;

function followPath(facing: FacingDir, kind: GaitKind, dt: number, ticks: number, runScale?: Vec2) {
  const actor = createActorMotion({ x: 0, y: 0 }, facing);
  actor.jogging = kind === 'run';
  actor.path = [targets[facing]];
  const controller = new ActorMotionController();
  const groundSpeed = actor.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
  const perspective25d = kind === 'skip';
  const frames = [];
  const contacts: MotionContactEvent[] = [];
  for (let i = 0; i <= ticks; i++) {
    if (i > 0) stepActorMotion(actor, dt, { grid, groundSpeed, perspective25d, runScale });
    controller.advance({
      key: 'human-77', kind: 'human_shoe', gait: kind, humanSolver: 'projected-3d',
      visible: true, moving: actor.path.length > 0, surface: 'paving', perspective25d,
      x: actor.x, y: actor.y, trace: actor.trace, runScale,
    }, i * dt, { onContact: event => contacts.push(event) });
    frames.push({ x: actor.x, y: actor.y, state: { ...controller.state } });
  }
  const factor = kind === 'run' && runScale ? runScale[gaitViewOf(facing) === 'side' ? 'x' : 'y'] : 1;
  expect(controller.state.spec?.stride).toBe(strideOf[kind] * factor);
  expect(controller.state.facing).toBe(facing);
  return { frames, contacts };
}

// 每周期走两步。走真实路径并预热一个周期，再留两个完整周期，避免用不足一整段的支撑期稀释滑步。
function simulate(facing: FacingDir, kind: GaitKind) {
  const speed = kind === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
  const dt = 2000 * strideOf[kind] / (speed * samples);
  const { frames, contacts } = followPath(facing, kind, dt, 3 * samples);
  expect(frames.at(-1)!.state.cumulativePhase).toBeCloseTo(3, 8);
  expect(contacts).toHaveLength(6);
  for (const { phase } of contacts) expect(phase % .5).toBeCloseTo(HUMAN_GAIT3D_SPECS[kind].contactAt / 2, 8);
  expect(frames[samples].state.blend).toBe(1);
  return frames.slice(samples);
}

function measure(facing: FacingDir, frames: ReturnType<typeof simulate>, motionScale: number) {
  const { rest } = mount(facing, 'boy');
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
    const soles: Vec2[] = [];
    for (const leg of [pose.legs.left, pose.legs.right]) {
      const { index, grounded, kneeInteriorDeg } = leg;
      const q = kind === 'skip' ? footCyclePhase(spec, phase, index) : (phase + (leg.side === 'left' ? .5 : 0) + 1e-9) % 1;
      if (grounded !== footGrounded(spec, q) || Math.abs(leg.q - q) > 1e-6) throw new Error(`out-of-phase foot ${index} at ${phase}`);
      const { hip, knee, ankle, ratios: pair, seamError } = points[index];
      let sole = points[index].sole;
      if (kind === 'skip') {
        ratios.push(...pair);
      } else {
        if (!leg.ankle3 || !leg.ankle) throw new Error('missing V2 ankle');
        // V2 把踝与鞋底分开。三维腿骨长固定，正背面按实际投影验收缩短后的 SVG 线段。
        if (Math.abs(length3(leg.hip3, leg.knee3) - 39) > .05 || Math.abs(length3(leg.knee3, leg.ankle3) - 38) > .05) {
          throw new Error(`stretched ${leg.side} leg at ${phase}`);
        }
        ratios.push(distance(hip, knee) / distance(leg.hip, leg.knee), distance(knee, ankle) / distance(leg.knee, leg.ankle));
        if (gaitViewOf(facing) !== 'side') {
          const lane = leg.side === 'right' ? 8.2 : -8.2;
          const lateral = [leg.hip3, leg.knee3, leg.ankle3, leg.sole3].map(p => Math.abs(p.u - lane));
          if (Math.max(...lateral) > 1e-6) throw new Error(`3D lateral drift: ${facing} ${kind} ${phase}`);
          checkStraightLane(index ? rest.b : rest.a, frame.legs[index], points[index], phase);
        }
        // 跟着实际小腿末端，补回踝下的鞋底厚度和脚跟/足尖滚动造成的抬升。
        const vertical = gaitViewOf(facing) === 'side' ? 1 : Math.cos(12 * Math.PI / 180);
        sole = { x: ankle.x, y: ankle.y + (leg.ankle3.v - leg.sole3.v) * vertical };
      }
      soles.push(sole);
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
    depth.push(Math.abs(soles[0].y - soles[1].y));
  }
  expect(slips.length).toBeGreaterThanOrEqual(2);
  return { ratios, errors, depth, rises, support, swing, slip: Math.max(...slips) };
}

function checkStraightLane(rest: LegRigRest, tf: LimbTransforms, { hip, knee, ankle }: ReturnType<typeof geometry>, phase: number) {
  // 正背面收窄整条腿，保留三维关节轨道。沿踝轴的鞋掌应竖直，不随髋部的横移内旋。
  const inset = 1 - (hip.x - 160) / (rest.hipX - 160);
  if (!(inset >= .10 && inset <= .12)) throw new Error(`髋线收窄比例 ${inset}，相位 ${phase}`);
  const shoe = parseSvgTransform(`${tf.shin} ${tf.foot}`)!;
  const tip = applyMatrix(shoe, rest.soleX, rest.soleY);
  if (range([hip.x, knee.x, ankle.x, tip.x]) >= .1 || Math.abs(toDegrees(shoe.b, shoe.a)) >= .1) {
    throw new Error(`膝、踝或鞋掌偏离正背面直行轨道，相位 ${phase}`);
  }
}

describe('77 号人物投影 · 每周期 64 帧，真实移动与 SVG 骨架', () => {
  for (const kind of ['walk', 'run'] as const) it(`${kind} 四向每秒位移与步频相同，足迹交替且相隔 ${strideOf[kind]}u`, () => {
    const speed = kind === 'walk' ? 60 : 192;
    for (const facing of directions) {
      // 独立采一秒，不按目标步距推算 dt，避免步频或纵向速度偏差被预设的周期数掩盖。
      const { frames, contacts } = followPath(facing, kind, 1000 / 60, 60);
      const end = frames.at(-1)!;
      expect(distance(frames[0], end)).toBeCloseTo(speed, 6);
      expect(2 * end.state.cumulativePhase!).toBeCloseTo(speed / strideOf[kind], 6);
      expect(contacts.map(c => c.limbId)).toEqual(kind === 'walk' ? ['L', 'R'] : ['L', 'R', 'L', 'R']);
      const along = gaitViewOf(facing) === 'side' ? 'x' : 'y';
      contacts.slice(1).forEach((p, i) => {
        expect(Math.abs(p[along] - contacts[i][along])).toBeCloseTo(strideOf[kind], 6);
      });
    }
  });

  for (const facing of directions) for (const kind of kinds) {
    it(`${facing} ${kind} 两段骨长、裤筒与世界坐标支撑脚`, () => {
      const frames = simulate(facing, kind);
      const m = measure(facing, frames, 1);
      const side = gaitViewOf(facing) === 'side';
      expect(Math.min(...m.ratios)).toBeGreaterThanOrEqual(side || kind !== 'skip' ? .96 : .65);
      expect(Math.max(...m.ratios)).toBeLessThanOrEqual(side || kind !== 'skip' ? 1.04 : 1.08);
      expect(Math.max(...m.errors)).toBeLessThan(.1);
      if (kind === 'run') expect(m.slip).toBeLessThan(side ? 10 : 8);
      if (kind === 'walk') {
        expect(m.slip).toBeLessThan(8);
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

describe('77 号人物投影 · 跑步调速', () => {
  const run = { key:'runner', kind:'human_shoe', humanSolver:'projected-3d', gait:'run',
    surface:'paving', moving:true, visible:true, x:0, y:0 } as const;
  const scale = { x:1.3, y:.8 };
  for (const facing of directions) it(`${facing} 改步距不改步频，脚印、锁地和骨长跟随同一规格`, () => {
    const axis = gaitViewOf(facing) === 'side' ? 'x' : 'y';
    const dt = 2000 * strideOf.run / (ACTOR_JOG_SPEED * samples);
    for (const gain of [scale, { x:.8, y:1.3 }, { x:1.05, y:1 }]) {
      const { frames, contacts } = followPath(facing, 'run', dt, samples * 3, gain);
      const end = frames.at(-1)!, factor = gain[axis];
      expect(end.state.cumulativePhase).toBeCloseTo(3, 8);
      expect(distance(frames[0], end)).toBeCloseTo(6 * strideOf.run * factor, 6);
      expect(contacts.map(c => c.limbId)).toEqual(['L', 'R', 'L', 'R', 'L', 'R']);
      const ahead = 24 * LAB_GAIT_SCALE * Math.min(1, factor);
      contacts.forEach((c, i) => expect(Math.abs(c[axis])).toBeCloseTo((i + 1) * strideOf.run * factor + ahead, 6));
      const m = measure(facing, frames.slice(samples), 1);
      expect(m.slip).toBeLessThan(8);
      expect(Math.max(...m.errors)).toBeLessThan(.1);
      const spec = end.state.spec!;
      const foot = (phase: number) => solveHumanGait3D({ kind:'run', phase, spec, facing, pxPerUnit, blend:1, motionScale:1 }).legs.right;
      expect(foot(spec.stance - .01).grounded).toBe(true);
      expect(foot(spec.stance + .01).sole3.v).toBeGreaterThan(0);
    }
  });

  it('同帧转弯按段计步，实时拖动滑杆只影响之后的路程', () => {
    const c = new ActorMotionController();
    const x = 23 * scale.x, y = 23 * scale.y;
    const hits: MotionContactEvent[] = [];
    const opts = { onContact: (event: MotionContactEvent) => hits.push(event) };
    c.advance({ ...run, runScale:scale }, 0);
    c.advance({ ...run, runScale:scale, x, y, trace:[{ x, y:0 }] }, 200, opts);
    expect(c.state.cumulativePhase).toBeCloseTo(.5, 8);
    const d = 23 * 1.05 / Math.SQRT2;
    c.advance({ ...run, runScale:scale, x:x+d, y:y+d }, 300, opts);
    expect(c.state.cumulativePhase).toBeCloseTo(.75, 8);
    c.advance({ ...run, runScale:{ x:.8, y:1 }, x:x+d+23*.8, y:y+d }, 400, opts);
    expect(c.state.cumulativePhase).toBeCloseTo(1, 8);
    expect(hits.map(hit => hit.limbId)).toEqual(['L', 'R']);
    c.advance({ ...run, humanSolver:'legacy-2d', moving:false, x:x+d+23*.8, y:y+d }, 410);
    expect(c.state.spec).toBeUndefined();
  });

  it('100% 等于省略参数，原解算、走路、蹦跳和宠物忽略调速', () => {
    expect(followPath('right', 'run', 16, 40, { x:1, y:1 })).toEqual(followPath('right', 'run', 16, 40));
    for (const change of [{ humanSolver:'legacy-2d' }, { gait:'walk' }, { gait:'skip' }, { kind:'cat' }] as const) {
      const advance = (runScale?: Vec2) => {
        const c = new ActorMotionController();
        const input = { ...run, ...change, runScale };
        c.advance(input, 0);
        c.advance({ ...input, x:65 }, 300);
        return c.state;
      };
      expect(advance(scale)).toEqual(advance());
    }
  });
});

describe('77 号人物投影 · 对称性、起停和脚掌滚转', () => {
  it('延长跑步步距后，两脚从腾空到承重平稳衔接，足端不跳位', () => {
    for (const facing of directions) for (const side of ['right', 'left'] as const) {
      const touchdown = [-.002, 0, .002].map(delta => {
        const phase = ((side === 'right' ? 1 : .5) + delta) % 1;
        const { sole3, grounded } = solveHumanGait3D({ kind:'run', phase, blend:1, facing, pxPerUnit, motionScale:1 }).legs[side];
        // 从人体局部前进轴还原到地面。落脚瞬间前后各取千分之二周期（约 1ms）。
        return { grounded, x:sole3.w + 2 * delta * strideOf.run * pxPerUnit, y:sole3.v };
      });
      expect(touchdown.map(p => p.grounded)).toEqual([false, true, true]);
      expect(touchdown[1].x).toBeCloseTo(24, 4);
      expect(touchdown[0].y).toBeGreaterThan(0);
      expect(distance(touchdown[0], touchdown[1])).toBeLessThan(.1);
      expect(distance(touchdown[1], touchdown[2])).toBeLessThan(.01);
    }
  });

  for (const kind of kinds) {
    it(`${kind} 换腿错开半周期后，三维关节在矢状面两侧镜像`, () => {
      let error = 0;
      for (const facing of directions) {
        const pose = (phase: number) => solveHumanGait3D({ kind, phase, blend: 1, facing, pxPerUnit, motionScale: 1 });
        for (let i = 0; i < samples; i++) {
          const a = pose(i / samples).legs.right;
          const b = pose((i / samples + .5) % 1).legs.left;
          for (const joint of ['hip3', 'knee3', 'ankle3', 'sole3'] as const) {
            if (joint === 'ankle3' && kind === 'skip') continue;
            const l = a[joint]!, r = b[joint]!;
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

  it('侧走着地、贴掌、蹬离单调连续，滚转角覆盖 -13° 到 +35°', () => {
    const spec = HUMAN_GAIT3D_SPECS.walk;
    for (const facing of ['left', 'right'] as const) {
      const angles = Array.from({ length: 101 }, (_, i) => {
        const phase = spec.contactAt / 2 + spec.stance * i / 100;
        const pose = solveHumanGait3D({ kind: 'walk', phase, blend: 1, facing, pxPerUnit, motionScale: 1 });
        return pose.legs.right.footPitchDeg;
      });
      expect(angles[0]).toBeCloseTo(-13, 4);
      expect(angles[50]).toBeCloseTo(0, 4);
      expect(angles[100]).toBeCloseTo(35, 4);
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

// V2 分解图的八个独立验收帧。右脚落地为 0，列为相位百分比、鞋底离地、
// SVG 鞋掌角、右上臂及右前臂相对竖直线的绝对角。后两列取自图中方向，不读取求解器插值表。
const landmarks = {
  walk: [
    [0, 0, -13, -35, -26], [9, 0, 0, -31, -21], [25, 0, 0, -8, 6], [42, 0, 6, 21, 44],
    [55, 0, 25, 23, 48], [67, 6, 48, 8, 28], [80, 5, 6, -20, -7], [93, 1.6, -12, -33, -24],
  ],
  run: [
    [0, 0, -6, -80, -23], [12, 0, 0, -61, -11], [25, 0, 13, 6, 111], [42, 16, 57, 33, 143],
    [50, 28, 73, 25, 137], [62, 36, 78, -5, 98], [75, 30, 54, -68, -17], [92, 36, 11, -94, -30],
  ],
} as const;

const pathCoords = (el: FakeSvgEl) => el.getAttribute('d')!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
const toDegrees = (x: number, y: number) => Math.atan2(x, y) * 180 / Math.PI;

function checkArm(root: FakeSvgEl, slot: string, arm: ArmSolution) {
  const group = root.querySelector(`.rig-arm[data-limb="${slot}"]`)!;
  expect(group.dataset.body).toBe('boy');
  const [sx, sy, ex, ey] = pathCoords(group.querySelector('[data-seg="upper"]')!);
  const [x, y, wx, wy] = pathCoords(group.querySelector('[data-seg="fore"]') ?? root.querySelector(`[data-forearm="${slot}"]`)!);
  expect([x, y]).toEqual([ex, ey]);
  expect(Math.hypot(ex - sx - arm.ex, ey - sy - arm.ey)).toBeLessThan(.08);
  expect(Math.hypot(wx - sx - arm.wx, wy - sy - arm.wy)).toBeLessThan(.08);
  const { elbow: e, wrist: w } = arm;
  expect(Math.hypot(e.x, e.y, e.z)).toBeCloseTo(BONES.boy[0], 5);
  expect(Math.hypot(w.x - e.x, w.y - e.y, w.z - e.z)).toBeCloseTo(BONES.boy[1], 5);
  // 以腕点匹配实际手掌，避免把共用侧面镜像的 data-hand 当作实时解剖侧。
  expect(arm.projection.curl).toBe(REST.curl);
  expect(arm.projection.curl).toBeLessThan(.25);
  const palm = root.querySelectorAll('.layer-hand[data-hand]').find(node => {
    const tf = parseSvgTransform(node.getAttribute('transform'))!;
    return Math.hypot(tf.e - wx, tf.f - wy) < .1;
  })!;
  expect(palm.dataset.grip).toBe('relaxed');
  expect(palm.querySelector('[data-curl]')).toBeNull();
  const outline = pathCoords(palm.querySelector('path')!);
  // 即使掌面沿景深缩短，放松的指尖也应伸出掌面，至少距腕心 18 个手部局部单位。
  expect(Math.max(...outline.filter((_, i) => i % 2 === 1))).toBeGreaterThanOrEqual(18);
  const sleeves = group.querySelectorAll('.rig-sleeve-stroke[data-seg="upper"]');
  expect(sleeves.length).toBeGreaterThan(0);
  for (const sleeve of sleeves) {
    const coords = pathCoords(sleeve);
    sleeve.dataset.span!.split(',').map(Number).forEach((t, i) => {
      expect(Math.hypot(coords[2*i] - sx - (ex - sx)*t, coords[2*i+1] - sy - (ey - sy)*t)).toBeLessThan(.09);
    });
  }
}

function checkShorts(root: FakeSvgEl, slot: string, r: LegRigRest) {
  const thigh = root.querySelector(`.rig-thigh[data-limb="${slot}"]`)!;
  const shin = root.querySelector(`.rig-shin[data-limb="${slot}"]`)!;
  const t = parseSvgTransform(shin.getAttribute('transform'))!;
  const hip = applyMatrix(parseSvgTransform(thigh.getAttribute('transform'))!, r.hipX, r.hipY);
  const knee = applyMatrix(t, r.kneeX, r.kneeY);
  // 短裤轮廓四边形第 2、3 个顶点组成裤口。还原到画布后中点应落在大腿轴上。
  const pants = shin.querySelector('.rig-pants[data-kind="shorts"]')!;
  const [, , ax, ay, bx, by] = pathCoords(pants.querySelector('[data-pant-layer="silhouette"]')!);
  const fabric = parseSvgTransform(`${shin.getAttribute('transform')} ${pants.getAttribute('transform')}`)!;
  const hem = applyMatrix(fabric, (ax + bx)/2, (ay + by)/2);
  const width = distance(applyMatrix(fabric, ax, ay), applyMatrix(fabric, bx, by));
  expect(Math.abs(width - Number(pants.dataset.hemW))).toBeLessThan(.2);
  const span = distance(hip, knee);
  expect(distance(hip, hem)/span).toBeGreaterThan(.4);
  expect(distance(hip, hem)/span).toBeLessThan(.85);
  expect(Math.abs((hem.x - hip.x)*(knee.y - hip.y) - (hem.y - hip.y)*(knee.x - hip.x))/span).toBeLessThan(.1);
  return shin;
}

function checkShoe(shin: FakeSvgEl, facing: FacingDir, pitch: number) {
  const foot = shin.querySelector('.rig-foot')!;
  expect(foot.querySelector('[data-shoe="shoes_low_runner"]')).toBeTruthy();
  if (gaitViewOf(facing) === 'side') {
    const m = parseSvgTransform(`${shin.getAttribute('transform')} ${foot.getAttribute('transform')}`)!;
    expect(toDegrees(m.b, m.a)).toBeCloseTo(pitch, 2);
    expect(Math.hypot(m.a, m.b)).toBeCloseTo(1, 3);
    return;
  }
  const face = facing === 'up' ? 'heel' : 'toe';
  const upper = foot.querySelector(`[data-shoe-view="${face}"]`)!;
  expect(upper.getAttribute('display')).not.toBe('none');
  expect(parseSvgTransform(upper.getAttribute('transform'))).toBeTruthy();
  const sole = foot.querySelector('[data-shoe-view="sole"]')!;
  expect(sole.querySelector('[data-shoe-tread]')).toBeTruthy();
  // 俯视 12° 时，只有朝相机翻起的鞋底能看到底纹。
  expect(sole.getAttribute('display') !== 'none').toBe((facing === 'up' ? pitch : -pitch) > 12);
}

function screenTravel(facing: FacingDir, kind: 'walk' | 'run', armGain?: number) {
  const { root, rig } = mountRig(facing);
  const side = gaitViewOf(facing) === 'side';
  // 手掌局部原点是腕点；小腿局部末端扣掉鞋底厚度是踝点。还原完整的角色内变换，
  // 计入躯干、扭肩和前臂共同产生的摆幅，排除根节点在地图上的位移。
  const tracks = root.querySelectorAll('.layer-hand[data-hand],.rig-shin').map(node => {
    const r = node.matches('.rig-shin') ? restOf(node) : undefined;
    const point = r ? { x:r.soleX, y:r.soleY - STRIDE_ANKLE_HEIGHT } : { x:0, y:0 };
    return { node, point, joint: r ? 'ankle' : 'wrist', positions: [] as number[] };
  });
  for (const { state } of simulate(facing, kind).slice(0, samples)) {
    rig.apply(state, facing, undefined, armGain);
    for (const { node, point, positions } of tracks) {
      let tf = parseSvgTransform(node.getAttribute('transform'))!;
      for (let p = node.parentNode; p && p !== root; p = p.parentNode) {
        tf = mulMatrix(parseSvgTransform(p.getAttribute('transform'))!, tf);
      }
      const { x, y } = applyMatrix(tf, point.x, point.y);
      positions.push((side ? x : y) * LAB_GAIT_SCALE);
    }
  }
  const spans = (joint: string) => tracks.filter(t => t.joint === joint).map(t => range(t.positions));
  return { wrist: spans('wrist'), ankle: spans('ankle') };
}

describe('沙盒摆臂调节 · 实际 SVG 与求解器隔离', () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const kind of ['walk', 'run'] as const) {
    it(`${kind} 从收臂到增强时两腕行程递增，两踝行程不变`, () => {
      const [still, reduced, normal, large] = [0, .85, 1, 1.2].map(gain => screenTravel('right', kind, gain));
      expect(normal.wrist).toHaveLength(2);
      for (const i of [0, 1]) {
        // 调到零时手腕仍随躯干整体平移。
        expect(still.wrist[i]).toBeLessThan(5);
        expect(reduced.wrist[i]).toBeGreaterThan(still.wrist[i]);
        expect(normal.wrist[i]).toBeGreaterThan(reduced.wrist[i]);
        expect(large.wrist[i]).toBeGreaterThan(normal.wrist[i]);
      }
      for (const pose of [still, reduced, large]) expect(pose.ankle).toEqual(normal.ankle);
    });
  }

  for (const facing of directions) it(`${facing} 调节只驱动 A 走跑双臂、手掌与袖片`, () => {
    const { root, rig } = mountRig(facing);
    const arms = new Map<string, ArmSolution>();
    rig.inspect = (side, solution) => arms.set(side, solution);
    const attrs = (selector: string, attr = 'transform') => root.querySelectorAll(selector).map(n => n.getAttribute(attr));
    const sample = (kind: GaitKind, phase: number, projected: boolean, gain?: number) => {
      arms.clear();
      rig.apply({ kind, phase, blend:1, humanSolver:projected ? 'projected-3d' : 'legacy-2d' }, facing, undefined, gain);
      if (projected && kind !== 'skip') {
        const nearRight = facing === 'right' || facing === 'down';
        checkArm(root, 'a', arms.get(nearRight ? 'right' : 'left')!);
        checkArm(root, 'b', arms.get(nearRight ? 'left' : 'right')!);
      }
      return {
        hands: attrs('.layer-hand[data-hand]'), sleeves: attrs('.rig-sleeve-stroke', 'd'),
        body: attrs('.rig-torso,.rig-thigh,.rig-shin,.rig-foot'),
      };
    };
    for (const kind of kinds) for (const phase of [.42, .92]) {
      const legacy = sample(kind, phase, false);
      const normal = sample(kind, phase, true);
      expect(sample(kind, phase, true, 1)).toEqual(normal);
      for (const gain of [0, 1.2]) {
        expect(sample(kind, phase, false, gain)).toEqual(legacy);
        const tuned = sample(kind, phase, true, gain);
        expect(tuned.body).toEqual(normal.body);
        if (kind === 'skip') expect(tuned).toEqual(normal);
        else {
          expect(tuned.hands).not.toEqual(normal.hands);
          expect(tuned.sleeves).not.toEqual(normal.sleeves);
        }
      }
    }
  });
});

describe('沙盒男孩 · 对照 V2 四向八帧', () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const kind of ['walk', 'run'] as const) it(`${kind} 四向完整周期实际腕踝摆幅`, () => {
    const spans = directions.map(facing => screenTravel(facing, kind));
    const vertical: number[] = [];
    for (const [index, { wrist, ankle }] of spans.entries()) {
      const side = gaitViewOf(directions[index]) === 'side';
      expect(wrist).toHaveLength(2);
      expect(ankle).toHaveLength(2);
      for (const travel of ankle) {
        expect(travel).toBeGreaterThanOrEqual(.8 * spans[0].ankle[0]);
        expect(travel).toBeLessThanOrEqual(1.05 * spans[0].ankle[0]);
      }
      // 侧走手腕原约 39.2u，收小约两成；正背面用纵向抬腕行程区分自然走和跑步。
      const [lo, hi] = side
        ? kind === 'walk' ? [31, 33] : [48, 50]
        : kind === 'walk' ? [15, 20] : [29, 33];
      for (const travel of wrist) {
        expect(travel).toBeGreaterThanOrEqual(lo);
        expect(travel).toBeLessThanOrEqual(hi);
        if (!side) vertical.push(travel);
      }
    }
    expect(range(vertical)).toBeLessThan(3);
  });

  it('默认预设是深色短发、星星短袖、蓝短裤和跑鞋，未戴皇冠', () => {
    expect(sandboxCostume().look).toMatchObject({
      appearance: { bodyType: 'boy', skin: 'cocoa', eyes: 'brown' },
      outfit: { hairStyle:'hair_boy_short', hairColor:'hairc_black', crown:'crown_none', dress:'dress_none',
        top:'top_plain_star_p06', bottom:'bottom_denim_shorts_p03', shoes:'shoes_low_runner' },
    });
  });

  for (const facing of directions) for (const kind of ['walk', 'run'] as const) {
    it(`${facing} ${kind} 解剖手脚、腾空与衣鞋绑定`, () => {
      const { root, rig, rest } = mountRig(facing);
      const initial = root.querySelectorAll().length;
      const slot = facing === 'down' || facing === 'right' ? 'a' : 'b';
      const arms = new Map<string, ArmSolution>();
      rig.inspect = (side, solution) => arms.set(side, solution);
      for (const [pct, lift, pitch, upper, fore] of landmarks[kind]) {
        arms.clear();
        rig.apply({ kind, phase:pct/100, blend:1, humanSolver:'projected-3d' }, facing);
        const pose = rig.lastGait3D!;
        const { right, left } = pose.legs;
        expect(right.index).toBe(slot === 'a' ? 0 : 1);
        expect(right.sole3.v).toBeCloseTo(lift, 4);
        expect(right.footPitchDeg).toBeCloseTo(pitch, 4);
        expect(right.grounded).toBe(pct < (kind === 'run' ? 32 : 60));
        expect(left.grounded).toBe((pct + 50) % 100 < (kind === 'run' ? 32 : 60));
        const flying = kind === 'run' && (pct === 42 || pct === 92);
        expect(pose.airborne).toBe(flying);
        if (flying) {
          const [rear, lead] = pct === 42 ? [right, left] : [left, right];
          expect(rear.ankle3!.w).toBeCloseTo(-55, 4);
          expect(lead.ankle3!.w).toBeCloseTo(30, 4);
          expect(Math.abs(rear.kneeInteriorDeg - 149.56)).toBeLessThan(1);
          expect(lead.knee3.w - lead.hip3.w).toBeGreaterThan(30);
          expect(Math.min(right.sole3.v, left.sole3.v)).toBeGreaterThan(15);
        }
        const arm = arms.get('right')!;
        // 走路只收小肩摆，保留各关键帧的屈肘角。跑步角度与原参考图完全一致。
        const swing = kind === 'walk' ? upper * .8 : upper;
        expect(pose.arms!.right.upperDeg).toBeCloseTo(swing, 4);
        expect(pose.arms!.right.forearmDeg).toBeCloseTo(swing + fore - upper, 4);
        // 前后视角把两段骨头一起向上投影，真实屈肘角必须保持，侧面还原躯干前倾后验证绝对角。
        const upperAngle = toDegrees(arm.elbow.z, arm.elbow.y);
        const foreAngle = toDegrees(arm.wrist.z - arm.elbow.z, arm.wrist.y - arm.elbow.y);
        expect(angleDelta(upperAngle, foreAngle)).toBeCloseTo(fore - upper, 4);
        if (gaitViewOf(facing) === 'side') expect(upperAngle - pose.torsoLeanDeg).toBeCloseTo(swing, 4);
        checkArm(root, slot, arm);
        checkArm(root, slot === 'a' ? 'b' : 'a', arms.get('left')!);
        checkShoe(checkShorts(root, slot, rest[slot]), facing, pitch);
      }
      rig.apply({ kind, phase:.42, blend:1, humanSolver:'legacy-2d' }, facing);
      expect(root.querySelectorAll('[data-shoe-view]').every(el => el.getAttribute('display') === 'none')).toBe(true);
      expect(root.querySelectorAll()).toHaveLength(initial);
    });
  }
});

describe('77 号人物投影 · 连续长裤绑定', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('75 号侧走仍沿用 armPoseOf 的规格、肘腕滞后和槽位', () => {
    const facing = 'right';
    const { rig } = mountRig(facing, 'girl');
    const { shoulder, elbow, wrist } = resolveLimbPose({ facing, bodyType: 'girl', pose: 'stand' }).arms.a;
    const rest = { sx: shoulder.x, sy: shoulder.y, ex: elbow.x, ey: elbow.y, wx: wrist.x, wy: wrist.y, inward: 1, facing, body: 'girl' } as const;
    const spec = GAIT_SPECS.walk;
    for (const phase of [.05, .26, .57, .81]) {
      const drive = (lag: number) => armDriveOf(spec, phase - lag, 0);
      const lag = spec.lag ?? 0;
      const expected = armPoseOf(rest, spec, drive(0), 'side', 1, 1, 1, drive(lag), drive(lag ? lag + .02 : 0));
      let observed = false;
      rig.inspect = (side, solution) => {
        if (side !== 'right') return;
        observed = true;
        expect(solution.angles.swing).toBeCloseTo(expected.solution.angles.swing, 7);
        expect(solution.angles.flex).toBeCloseTo(expected.solution.angles.flex, 7);
        expect(solution.angles.wrist).toBeCloseTo(expected.solution.angles.wrist, 7);
      };
      rig.apply({ kind: 'walk', phase, blend: 1 }, facing);
      expect(rig.lastGait3D).toBeNull();
      expect(observed).toBe(true);
    }
  });

  it('真实长裤持续变形，新旧切换复用 SVG，停步恢复原路径', () => {
    const { root, rig } = mountRig('right', 'girl');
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
