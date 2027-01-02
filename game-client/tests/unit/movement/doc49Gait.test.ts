/**
 * 49 号 M1 — 公共步态核心：相位、落脚、两段式腿、手臂、脚印同步与 rig 节点契约。
 *
 * - 相位只由走过的位移推进：脚印（步距 21 / 30 / 25）和腿脚画面读同一个相位，落脚与印一一对应；
 * - 支撑脚在世界里不动（不滑步）：从 rig 输出的 transform 反算脚底位置来核对，膝只向前弯；
 * - 正 / 背面有界矢状面关节迈步：小横向交替偏移、膝踝随关节转动、投影骨长比有界；
 * - 手臂由对侧脚的轨迹驱动，跑步屈肘；减少动态效果只降画面幅度；
 * - 人物美术在站立姿态里输出稳定的 rig 节点（腿 / 脚 / 躯干 / 手臂），坐姿、洗澡没有。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GAIT_BLEND_MS,
  GAIT_SPECS,
  PROFILE_RUN_ARM_DAMPING,
  REDUCED_MOTION_GAIT_SCALE,
  armDriveOf,
  armPoseOf,
  armSpecForView,
  footCyclePhase,
  footPitchOf,
  gaitViewOf,
  hipLiftOf,
  torsoTransform,
  type ArmRigRest,
  type GaitKind,
} from '../../../src/core/scene/movement/gait';
import { HUMAN_GAIT3D_SPECS, LAB_GAIT_SCALE, humanGait3DToGaitFrame, reachableHumanStride, solveHumanGait3D, strideAnkleHeight, strideFootPhase } from '../../../src/core/scene/movement/humanGait3d';
import { geometry, length3, mount, range } from './gaitGeometry';
import { advanceFootstepSampler, createFootstepSampler, gaitCyclePhase } from '../../../src/core/scene/movement/footsteps';
import { ActorMotionController, type MotionInput } from '../../../src/core/scene/movement/actorMotion';
import { PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { HUMAN_BODY_PROFILES, renderCharacter4DirInner, renderCharacterSVG } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';

const content = loadContent();
const look = (over: Partial<Record<string, string>> = {}, bodyType: 'girl' | 'boy' = 'girl') => ({
  appearance: { skin: 'peach' as const, eyes: 'violet' as const, bodyType },
  outfit: { ...DEFAULT_OUTFIT, ...over },
});

/** 世界比例 0.265 下每个世界单位在 320×400 角色画布里占的像素 */
const PX = 1 / 0.265;
const close = (a: number, b: number, eps = 0.25) => expect(Math.abs(a - b)).toBeLessThan(eps);
const f1 = (v: number): string => (Math.round(v * 20) / 20).toString();

const SIDE_ARM: ArmRigRest = { sx: 164, sy: 216, ex: 162.23, ey: 249.70, wx: 165.54, wy: 281.35, inward: 1 };
const FRONT_ARM: ArmRigRest = { sx: 126, sy: 208, ex: 104.3, ey: 233.3, wx: 96, wy: 266, inward: 1 };

/** 效果层用到的最小假节点 */
class StubNode {
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  markup = '';
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | undefined {
    return this.attrs.get(name);
  }
  set innerHTML(value: string) {
    this.markup = value;
  }
  get innerHTML(): string {
    return this.markup;
  }
  appendChild(child: StubNode): StubNode {
    return child;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('49 M1 — 步态表与相位', () => {
  it('标准比例下纵向走 25、跑 46、蹦跳 24，宠物按物种和步态落印', () => {
    const cycle = (kind: MotionInput['kind'], distance: number, gait?: GaitKind) => {
      const c = new ActorMotionController();
      const input: MotionInput = { key:kind, kind, gait, moving:true, visible:true, surface:'grass', x:0, y:0, humanScale:LAB_GAIT_SCALE };
      const contacts: number[] = [];
      c.advance(input, 0);
      c.advance({ ...input, y:distance }, 400, { onContact: e => contacts.push(e.y) });
      expect(c.state.cumulativePhase).toBeCloseTo(1, 9);
      return contacts;
    };
    for (const kind of ['human_bare', 'human_sock', 'human_shoe'] as const) {
      for (const [gait, stride] of [[undefined, 25], ['walk', 25], ['run', 46], ['skip', 24]] as const) {
        const contacts = cycle(kind, 2 * stride, gait);
        expect(contacts).toHaveLength(2);
        expect(contacts[1] - contacts[0]).toBeCloseTo(stride, 9);
      }
    }
    for (const kind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
      for (const gait of ['walk', 'run'] as const) {
        const profile = PET_FAMILIES_V2_PROFILES[kind][+(gait === 'run')];
        expect(cycle(kind, profile.distance, gait)).toHaveLength(profile.feet.length);
      }
    }
  });

  it('走跑由解剖右脚在周期起点落地，转身只改变画布槽位；蹦跳落在周期的 0.375 / 0.875', () => {
    for (const kind of ['walk', 'run'] as const) for (const facing of ['down', 'up', 'left', 'right'] as const) {
      const spec = HUMAN_GAIT3D_SPECS[kind];
      const right = facing === 'right' || facing === 'down' ? 0 : 1;
      const left = right === 0 ? 1 : 0;
      expect(strideFootPhase(spec, 0, facing, right)).toBeCloseTo(0, 6);
      expect(strideFootPhase(spec, .5, facing, left)).toBeCloseTo(0, 6);
      expect(strideFootPhase(spec, .25, facing, right)).toBeCloseTo(.25, 6);
      expect(strideFootPhase(spec, 1.75, facing, left)).toBeCloseTo(.25, 6);
      expect(strideFootPhase(spec, .25, facing, left)).toBeCloseTo(.75, 6);
    }
    expect(footCyclePhase(GAIT_SPECS.skip, 0.375, 1)).toBeCloseTo(0, 6);
    expect(footCyclePhase(GAIT_SPECS.skip, 0.875, 0)).toBeCloseTo(0, 6);
  });

  it('侧走支撑脚相对根匀速后移，抬脚后从髋后摆回髋前，两端连续', () => {
    const spec = HUMAN_GAIT3D_SPECS.walk;
    const foot = (phase: number) => solveHumanGait3D({
      kind:'walk', facing:'right', phase, blend:1, pxPerUnit:1 / LAB_GAIT_SCALE, motionScale:1,
    }).legs.right;
    const strike = foot(0).sole3.w;
    expect(strike).toBeGreaterThan(0);
    for (const phase of [0, .075, .15, .225, spec.stance - 1e-6]) {
      const leg = foot(phase);
      expect(leg.grounded).toBe(true);
      expect(leg.sole3.v).toBe(0);
      expect((strike - leg.sole3.w) * LAB_GAIT_SCALE).toBeCloseTo(2 * phase * spec.stride, 8);
    }
    const back = foot(spec.stance);
    expect(back.sole3.w).toBeLessThan(0);
    expect(back.sole3.w).toBeCloseTo(foot(spec.stance - 1e-6).sole3.w, 3);
    expect(foot(.72).sole3.v).toBeCloseTo(6, 6);
    expect(foot(.9).sole3.w).toBeGreaterThan(0);
    expect(foot(.9).grounded).toBe(false);
    expect(foot(1 - 1e-6).sole3.w).toBeCloseTo(strike, 3);
    expect(foot(1 - 1e-6).sole3.v).toBeCloseTo(0, 3);
  });

  it('髋部起伏：走 / 跑在落脚时最低、支撑中段最高；蹦跳先下蹲再腾空', () => {
    for (const kind of ['walk', 'run'] as const) {
      const spec = GAIT_SPECS[kind];
      for (let i = 0; i < 40; i++) {
        const lift = hipLiftOf(spec, (i + 0.5) / 40);
        expect(lift).toBeGreaterThanOrEqual(-1e-9);
        expect(lift).toBeLessThanOrEqual(spec.bob + 1e-9);
      }
      expect(hipLiftOf(spec, spec.bobPeak)).toBeCloseTo(spec.bob, 9);
    }
    const skip = GAIT_SPECS.skip;
    expect(hipLiftOf(skip, 0.05)).toBeLessThan(0);
    expect(hipLiftOf(skip, 0.225)).toBeCloseTo(skip.bob, 6);
    expect(hipLiftOf(skip, 0.725)).toBeCloseTo(skip.bob, 6);
    expect(hipLiftOf(skip, 0.95)).toBeLessThan(0);
  });

  it('脚掌：落地时脚尖翘起，支撑中段放平，蹬地时脚跟抬起', () => {
    const spec = GAIT_SPECS.walk;
    expect(footPitchOf(spec, 0)).toBeCloseTo(-spec.toeUp, 9);
    expect(footPitchOf(spec, 0.4 * spec.stance)).toBe(0);
    expect(footPitchOf(spec, spec.stance - 1e-9)).toBeCloseTo(spec.heelUp, 5);
    expect(footPitchOf(GAIT_SPECS.skip, 0.1)).toBe(0);
  });

  it('手臂与对侧的脚同步：b 脚刚落地在前时 a 手向前、b 手向后', () => {
    const spec = GAIT_SPECS.walk;
    expect(armDriveOf(spec, 0.05, 0)).toBeGreaterThan(0.5);
    expect(armDriveOf(spec, 0.05, 1)).toBeLessThan(0);
    for (const p of [0, 0.13, 0.3, 0.5, 0.77, 0.91]) {
      expect(Math.abs(armDriveOf(spec, p, 0))).toBeLessThanOrEqual(1);
      expect(Math.abs(armDriveOf(spec, p, 1))).toBeLessThanOrEqual(1);
    }
  });

  it('角色缩小时按支撑行程限制步幅，髋踝距离始终在两段骨骼可达范围内', () => {
    for (const kind of ['walk', 'run'] as const) {
      const spec = HUMAN_GAIT3D_SPECS[kind];
      expect(reachableHumanStride(kind, spec, 1 / PX)).toBeLessThan(spec.stride);
      expect(reachableHumanStride(kind, spec, LAB_GAIT_SCALE)).toBe(spec.stride);
      for (const facing of ['down', 'right'] as const) for (let i = 0; i < 64; i++) {
        const pose = solveHumanGait3D({ kind, facing, phase:i/64, blend:1, motionScale:1, pxPerUnit:PX });
        for (const leg of Object.values(pose.legs)) {
          expect(length3(leg.hip3, leg.ankle3!)).toBeLessThan(77);
        }
      }
    }
  });

  it('朝向 → 视角', () => {
    expect(gaitViewOf('down')).toBe('front');
    expect(gaitViewOf('up')).toBe('back');
    expect(gaitViewOf('left')).toBe('side');
    expect(gaitViewOf('right')).toBe('side');
  });
});

describe('49 M1 — 两段式腿：支撑脚不滑步、膝向前弯', () => {
  function sample(kind: GaitKind, phase: number, facing: 'right' | 'up' | 'down' = 'right', motionScale = 1, blend = 1, pxPerUnit = PX) {
    const rest = facing === 'right' ? side : facing === 'up' ? back : front;
    const pose = solveHumanGait3D({ kind, facing, phase, blend, pxPerUnit, motionScale }, rest);
    const frame = humanGait3DToGaitFrame(pose, rest, facing);
    return { ...pose, frame, rest };
  }
  const side = mount('right').rest, front = mount('down').rest, back = mount('up').rest;

  it('权重归零后 SVG 关节回到各自静止骨点，躯干无位移', () => {
    const { frame } = sample('walk', .2, 'right', 1, 0);
    const { hip, knee, ankle } = geometry(side.a, frame.legs[0]);
    expect(hip.x).toBeCloseTo(side.a.hipX, 3);
    expect(knee.x).toBeCloseTo(side.a.kneeX, 3);
    expect(ankle.x).toBeCloseTo(side.a.soleX, 3);
    expect(frame.torso).toBe('');
    expect(torsoTransform(1.2, 10, 'side', 0)).toBe('');
  });

  it('侧走支撑期足底贴地，踝相对根匀速后移，两段腿骨不伸缩', () => {
    const spec = HUMAN_GAIT3D_SPECS.walk;
    const stride = reachableHumanStride('walk', spec, 1 / PX);
    for (let i = 0; i < 60; i++) {
      const q = i / 100;
      const { legs, frame } = sample('walk', q);
      const leg = legs.right;
      const { ankle } = geometry(side.a, frame.legs[0]);
      expect(leg.grounded).toBe(true);
      expect(leg.sole3.v).toBe(0);
      const worldFoot = (ankle.x - side.a.hipX) / PX + 2 * stride * q;
      expect(worldFoot).toBeCloseTo(2 * stride * spec.stance * spec.brake, 3);
      expect(ankle.y + strideAnkleHeight(leg.footPitchDeg, true)).toBeCloseTo(side.a.soleY, 3);
      close(length3(leg.hip3, leg.knee3), 39, .05);
      close(length3(leg.knee3, leg.ankle3!), 38, .05);
    }
  });

  it('走路先脚跟落地、支撑中放平、蹬离时脚跟抬起，摆腿离地后回到髋下', () => {
    const foot = (q: number) => sample('walk', q).legs.right;
    expect(foot(0).footPitchDeg).toBeLessThan(0);
    expect(foot(.25).footPitchDeg).toBeCloseTo(0, 6);
    expect(foot(.59).footPitchDeg).toBeGreaterThan(30);
    expect(foot(.59).sole3.v).toBe(0);
    expect(foot(.75).sole3.v).toBeGreaterThan(foot(.9).sole3.v);
    expect(foot(.75).sole3.v).toBeGreaterThan(5);
    expect(Math.abs(foot(.8).ankle3!.w)).toBeLessThan(5);
  });

  it('跑步每周期有两次双脚腾空，承重脚始终贴地', () => {
    for (const phase of [.42, .92]) {
      const pose = sample('run', phase);
      expect(pose.airborne).toBe(true);
      for (const leg of Object.values(pose.legs)) expect(leg.sole3.v).toBeGreaterThan(15);
    }
    expect(sample('run', .08).legs.right.sole3.v).toBe(0);
  });

  it('蹦跳蓄力时髋下沉、腾空时双脚离地、支撑时单足着地', () => {
    const support = sample('skip', .485), air = sample('skip', .735);
    expect(support.airborne).toBe(false);
    expect(support.frame.hipRise).toBeLessThan(0);
    expect(Object.values(support.legs).filter(leg => leg.grounded && leg.sole3.v === 0)).toHaveLength(1);
    expect(air.airborne).toBe(true);
    expect(air.frame.hipRise).toBeGreaterThan(10);
    for (const leg of Object.values(air.legs)) expect(leg.sole3.v).toBeGreaterThan(5);
  });

  it('正面与背面保持两条直行轨道，膝盖沿行进方向弯曲，踝和裤筒均跟随关节', () => {
    for (const facing of ['up', 'down'] as const) {
      const heights: number[] = [];
      for (let i = 0; i < 64; i++) {
        const { legs, frame, rest } = sample('walk', i / 64, facing);
        for (const leg of Object.values(legs)) {
          const { hip, knee, ankle, seamError } = geometry(leg.index ? rest.b : rest.a, frame.legs[leg.index]);
          expect(range([hip.x, knee.x, ankle.x])).toBeLessThan(.1);
          expect(seamError).toBeLessThan(.1);
          expect(knee.y).toBeGreaterThan(hip.y);
          expect(ankle.y).toBeGreaterThan(knee.y);
          expect(leg.knee3.w).toBeGreaterThan((leg.hip3.w + leg.ankle3!.w) / 2);
          if (leg.grounded) expect(leg.sole3.v).toBe(0);
          else heights.push(leg.sole3.v);
        }
      }
      expect(Math.max(...heights)).toBeGreaterThan(5);
    }
  });

  it('减少动态效果只缩小抬脚幅度，支撑脚仍贴地', () => {
    const reduced = sample('walk', .75, 'right', REDUCED_MOTION_GAIT_SCALE);
    expect(reduced.legs.right.sole3.v).toBeCloseTo(sample('walk', .75).legs.right.sole3.v * REDUCED_MOTION_GAIT_SCALE, 6);
    expect(sample('walk', .25, 'right', REDUCED_MOTION_GAIT_SCALE).legs.right.sole3.v).toBe(0);
  });

  it('躯干侧跑前倾大于步行，正面不旋转，体型只改变单位换算', () => {
    const run = sample('run', .12);
    expect(run.torsoLeanDeg).toBeGreaterThan(sample('walk', .12).torsoLeanDeg);
    expect(run.frame.torso).toContain('rotate(');
    expect(sample('run', .12, 'down').frame.torso).not.toContain('rotate');
    const scaled = sample('run', .12, 'right', 1, 1, PX / HUMAN_BODY_PROFILES.adult_man.heightScale);
    expect(scaled.frame.view).toBe('side');
    expect(scaled.torsoLeanDeg).toBe(run.torsoLeanDeg);
    expect(sample('run', .12, 'down').frame.view).toBe('front');
  });

  it('投影跑步髋部随腾空抬高，双脚离地，膝前屈且不横撇', () => {
    let flightPhases = 0, supportPhases = 0;
    const hipRises: number[] = [];
    for (let i = 0; i < 64; i++) {
      const { frame, legs, airborne } = sample('run', i / 64, 'down');
      hipRises.push(frame.hipRise);
      if (Math.abs(frame.hipRise) >= .05) expect(frame.torso).toContain('translate(0 ' + f1(-frame.hipRise) + ')');
      if (airborne) flightPhases++;
      for (const leg of Object.values(legs)) {
        close(length3(leg.hip3, leg.knee3), 39, .05);
        close(length3(leg.knee3, leg.ankle3!), 38, .05);
        expect(leg.hip.x).toBeCloseTo(leg.knee.x, 6);
        expect(leg.ankle!.x).toBeCloseTo(leg.knee.x, 6);
        expect(leg.knee3.w).toBeGreaterThan((leg.hip3.w + leg.ankle3!.w) / 2);
        if (airborne) expect(leg.sole3.v).toBeGreaterThan(0);
        if (leg.grounded) {
          expect(leg.sole3.v).toBe(0);
          supportPhases++;
        }
      }
    }
    expect(range(hipRises)).toBeGreaterThan(10);
    expect(range(hipRises)).toBeLessThanOrEqual(13);
    expect(flightPhases).toBeGreaterThan(12);
    expect(supportPhases).toBeGreaterThan(30);
  });
});

describe('49 M1 — 手臂：对侧驱动、跑步屈肘、手里拿东西时摆幅减半', () => {
  it('侧面：驱动为正时肘和腕向前，为负时向后；肩不动，路径经过肘止于腕', () => {
    const spec = GAIT_SPECS.walk;
    const fwd = armPoseOf(SIDE_ARM, spec, 1, 'side', 1);
    const back = armPoseOf(SIDE_ARM, spec, -1, 'side', 1);
    expect(fwd.wx).toBeGreaterThan(SIDE_ARM.wx);
    expect(back.wx).toBeLessThan(SIDE_ARM.wx);
    expect(Math.atan2(fwd.ex-SIDE_ARM.sx,fwd.ey-SIDE_ARM.sy)*180/Math.PI).toBeCloseTo(spec.armSwing);
    expect(back.wx).toBeLessThan(SIDE_ARM.sx - 7);
    expect(back.ex).toBeLessThan(SIDE_ARM.ex);
    expect(fwd.d.startsWith(`M${SIDE_ARM.sx} ${SIDE_ARM.sy}`)).toBe(true);
    expect(fwd.d.endsWith(`L${f1(fwd.wx)} ${f1(fwd.wy)}`)).toBe(true);
    // 权重 0 = 静止
    expect(armPoseOf(SIDE_ARM, spec, 1, 'side', 0).wx).toBe(SIDE_ARM.wx);
    expect(armPoseOf(SIDE_ARM, spec, 1, 'side', 0).wy).toBe(SIDE_ARM.wy);
  });

  it('跑步屈肘：手腕抬到腰以上，比走路抬得多', () => {
    const run = armPoseOf(SIDE_ARM, GAIT_SPECS.run, 0.6, 'side', 1);
    const walk = armPoseOf(SIDE_ARM, GAIT_SPECS.walk, 0.6, 'side', 1);
    expect(SIDE_ARM.wy - run.wy).toBeGreaterThan(30);
    expect(SIDE_ARM.wy - walk.wy).toBeGreaterThan(0);
    expect(SIDE_ARM.wy - walk.wy).toBeLessThan(SIDE_ARM.wy - run.wy - 15);
  });

  it('手里拿着东西：摆过的角度正好一半，腕的位移随之变小', () => {
    const spec = GAIT_SPECS.walk;
    const full = armPoseOf(SIDE_ARM, spec, 1, 'side', 1);
    const half = armPoseOf(SIDE_ARM, spec, 1, 'side', 1, 0.5);
    expect(full.wx - SIDE_ARM.wx).toBeGreaterThan(4);
    close(half.swing, full.swing * 0.5, 1e-9);
    expect(Math.abs(half.wx - SIDE_ARM.wx)).toBeLessThan(Math.abs(full.wx - SIDE_ARM.wx) * 0.8);
    expect(Math.sign(half.wx - SIDE_ARM.wx)).toBe(Math.sign(full.wx - SIDE_ARM.wx));
  });

  it('正面：前臂抬起时手向身体中线收到腰胸之间；不摆时回到静止', () => {
    const run = armPoseOf(FRONT_ARM, GAIT_SPECS.run, 1, 'front', 1);
    expect(run.wx).toBeGreaterThan(FRONT_ARM.wx);
    expect(run.wx).toBeGreaterThan(FRONT_ARM.sx);
    expect(run.wx).toBeLessThan(160);
    expect(run.wy).toBeLessThan(FRONT_ARM.wy - 40);
    expect(run.wy).toBeGreaterThan(FRONT_ARM.sy - 12);
    expect(Math.abs(run.turn)).toBeGreaterThan(90);
    const idle = armPoseOf(FRONT_ARM, GAIT_SPECS.walk, 1, 'front', 0);
    expect(idle.wx).toBe(FRONT_ARM.wx);
    expect(idle.turn).toBeCloseTo(0, 9);
  });
});

describe('49 M1 — 脚印与步态共用一个相位', () => {
  it('跑步每 44 落一枚印：b 脚落地时相位 0，a 脚落地时相位 0.5', () => {
    const s = createFootstepSampler();
    advanceFootstepSampler(s, 0, 0, 'human_shoe', 'paving', 2, 44);
    expect(advanceFootstepSampler(s, 43, 0, 'human_shoe', 'paving', 2, 44)).toHaveLength(0);
    const first = advanceFootstepSampler(s, 50, 0, 'human_shoe', 'paving', 2, 44);
    expect(first).toHaveLength(1);
    close(first[0].x, 44, 1e-6);
    expect(first[0].side).toBe(-1);
    expect(gaitCyclePhase(s, 44)).toBeCloseTo(6 / 88, 6);
    const second = advanceFootstepSampler(s, 88, 0, 'human_shoe', 'paving', 2, 44);
    expect(second).toHaveLength(1);
    close(second[0].x, 88, 1e-6);
    expect(second[0].side).toBe(1);
    expect(gaitCyclePhase(s, 44)).toBeCloseTo(0.5, 6);
    // 走路：走了一步的一半时相位 0.75（与脚印层给腿脚画面的相位一致）
    const w = createFootstepSampler();
    advanceFootstepSampler(w, 0, 0, 'human_shoe', 'paving');
    advanceFootstepSampler(w, 12, 0, 'human_shoe', 'paving');
    expect(gaitCyclePhase(w, 24)).toBeCloseTo(0.5 + 12 / 48, 6);
  });

  it('一个帧内拐弯：印落在真实走过的折线上，不按帧首尾的直线切角', () => {
    const s = createFootstepSampler();
    advanceFootstepSampler(s, 0, 0, 'human_shoe', 'paving', 2, 24, []);
    const prints = advanceFootstepSampler(s, 40, 30, 'human_shoe', 'paving', 2, 24, [{ x: 40, y: 0 }]);
    expect(prints).toHaveLength(2);
    // 第一枚在横段 24 处、偏向一侧 6；第二枚在竖直段 8 处，不在 (0,0)→(40,30) 的斜线上
    close(prints[0].x, 24, 1e-6);
    close(Math.abs(prints[0].y), 6, 1e-6);
    close(prints[0].rotDeg, 90, 1e-6);
    close(prints[1].x, 40 - 6, 1e-6);
    close(prints[1].y, 8, 1e-6);
    close(prints[1].rotDeg, 180, 1e-6);
  });

  it('效果层给出每个 actor 的步态快照：起步 128 毫秒渐入、停步渐出、换步态相位不跳', () => {
    vi.stubGlobal('document', { createElementNS: () => new StubNode() });
    const layer = new FootprintLayer(new StubNode() as unknown as Element);
    const input = { key: 'player', kind: 'human_shoe' as const, moving: true, visible: true, surface: 'paving' as const };
    expect(layer.gaitOf('player')).toBeNull();
    layer.track({ ...input, x: 0, y: 0 }, 0);
    expect(layer.gaitOf('player')!.blend).toBe(0);
    // 16 毫秒一帧、每帧 2 个单位：从重新起步那一帧算起 GAIT_BLEND_MS（128ms，第 8 帧）权重到 1
    const gait = layer.gaitOf('player')!;
    let x = 0;
    let t = 0;
    const step = (): void => {
      x += 2;
      t += 16;
      layer.track({ ...input, x, y: 0 }, t);
    };
    step();
    for (let i = 0; i < 30 && gait.blend < 1; i++) {
      expect(gait.blend).toBeCloseTo((i + 1) * 16 / GAIT_BLEND_MS, 9);
      step();
    }
    expect(gait.kind).toBe('walk');
    expect(gait.blend).toBe(1);
    expect(t).toBe(128);
    expect(t).toBeGreaterThanOrEqual(GAIT_BLEND_MS);
    expect(layer.gaitOf('player')).toBe(gait);
    const walkCycle = 2 * reachableHumanStride('walk', HUMAN_GAIT3D_SPECS.walk, .265);
    const runCycle = 2 * reachableHumanStride('run', HUMAN_GAIT3D_SPECS.run, .265) * 1.1;
    expect(layer.activeCount).toBe(0);
    while (x < walkCycle / 2) step();
    expect(gait.phase).toBeCloseTo(x / walkCycle, 6);
    expect(layer.activeCount).toBe(1);
    while (x < 34) step();
    expect(gait.phase).toBeCloseTo(x / walkCycle, 9);
    // 换成跑：步距变了，已走的距离按比例换算，相位连续
    layer.track({ ...input, x: 36, y: 0, gait: 'run' }, t + 16);
    expect(gait.kind).toBe('run');
    expect(gait.phase).toBeCloseTo((x / walkCycle + 2 / runCycle) % 1, 9);
    // 停下：权重在 GAIT_BLEND_MS（128ms）内回到 0
    for (let i = 1; i <= 8; i++) layer.track({ ...input, x: 36, y: 0, moving: false }, t + 16 + i * 16);
    expect(gait.blend).toBe(0);
    // 再起步：权重重新上升，脚印从当前位置重新累计
    for (let i = 1; i <= 9; i++) layer.track({ ...input, x: 36 + i * 2, y: 0 }, t + 400 + i * 16);
    expect(gait.blend).toBe(1);
  });
});

describe('49 M1 — 人物美术的 rig 节点契约', () => {
  const inner = renderCharacter4DirInner(look({ shoes: 'shoes_none' }), content, {});
  const count = (re: RegExp, svg = inner): number => [...svg.matchAll(re)].length;

  it('站立：每个视角都有 rig-legs / rig-torso，每条腿有大腿、小腿、脚，每只手臂可动', () => {
    expect(count(/class="dir-view dir-(?:down|up|side dir-side-right)"/g)).toBe(3);
    expect(count(/class="rig-legs"/g)).toBe(3);
    expect(count(/class="rig-torso"/g)).toBe(3);
    expect(count(/class="rig-thigh"/g)).toBe(6);
    expect(count(/class="rig-shin"/g)).toBe(6);
    expect(count(/class="rig-foot"/g)).toBe(6);
    expect(count(/class="rig-arm"/g)).toBe(6);
    // 手、脚的既有标记原样保留（47 号的契约不变）
    expect(count(/class="layer-hand" data-hand="/g)).toBe(6);
    expect(count(/class="layer-foot" data-foot="/g)).toBe(6);
    expect(count(/class="layer-shoe"/g)).toBe(0);
  });

  it('腿脚在躯干之前：rig-legs 紧跟在 rig-torso 前面，每个视角一组', () => {
    for (const view of ['dir-down', 'dir-up', 'dir-side dir-side-right']) {
      const start = inner.indexOf(`<g class="dir-view ${view}">`);
      const legs = inner.indexOf('<g class="rig-legs">', start);
      const torso = inner.indexOf('<g class="rig-torso">', start);
      const next = inner.indexOf('<g class="dir-view ', start + 10);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(legs).toBeGreaterThan(start);
      expect(torso).toBeGreaterThan(legs);
      expect(torso).toBeLessThan(next < 0 ? inner.length : next);
    }
  });

  it('静止几何写在 data- 上：正面髋在腿正上方、膝在裙摆下；侧面两条腿共用一个髋，膝是原矩形的旋转中心', () => {
    const down = inner.slice(inner.indexOf('dir-down'), inner.indexOf('dir-up'));
    expect(down).toContain('class="rig-shin" data-limb="a" data-hip="141,300" data-knee="141,339" data-sole="141,378"');
    expect(down).toContain('class="rig-shin" data-limb="b" data-hip="179,300" data-knee="179,339" data-sole="179,378"');
    const side = inner.slice(inner.indexOf('dir-side-right'));
    expect(side).toContain('data-hip="160,300" data-knee="142,344" data-sole="136,378"');
    expect(side).toContain('data-hip="160,300" data-knee="172,344" data-sole="182,378"');
  });

  it('裙装：大腿段补在裙摆下面（静止时被盖住），裸腿连接到踝心；脚在 rig-foot 里', () => {
    const down = inner.slice(inner.indexOf('dir-down'), inner.indexOf('dir-up'));
    const thigh = down.slice(down.indexOf('<g class="rig-thigh" data-limb="a">'), down.indexOf('<g class="rig-shin" data-limb="a"'));
    expect(thigh).toContain('<g class="rig-thigh" data-limb="a"><rect x="135" y="300" width="12" height="47" rx="6" fill="#FFE6D5"/><g data-leg-surface="thigh" transform="translate(141 339) rotate(0)">');
    const shin = down.slice(down.indexOf('<g class="rig-shin" data-limb="a"'), down.indexOf('<g class="rig-thigh" data-limb="b">'));
    expect(shin).toContain('<g class="rig-calf" data-offset="12.5"><path d="M141 339L141 365.5" stroke="#FFE6D5" stroke-width="12" stroke-linecap="round"/><g data-leg-surface="calf" transform="rotate(0 141 339)">');
    expect(shin).toContain('</g></g><g class="rig-foot" data-limb="a" data-foot="right">');
  });

  it('衬衫露出大腿：原矩形在膝盖处分成上下两段并交叠', () => {
    const svg = renderCharacterSVG(look({ dress: 'shirt_blue' }), content, {});
    expect(svg).toContain('<rect x="135" y="300" width="12" height="47" rx="6" fill="#FFE6D5"/>');
    expect(svg).toContain('<rect x="135" y="331" width="12" height="45" rx="6" fill="#FFE6D5"/>');
  });

  it('坐姿、洗澡没有 rig（不走路的姿态保持原来的画法）；男生身形同样拆分', () => {
    expect(renderCharacterSVG(look(), content, { pose: 'sit' })).not.toContain('rig-shin');
    expect(renderCharacterSVG(look(), content, { bathMode: true })).not.toContain('rig-shin');
    expect(renderCharacterSVG(look({}, 'boy'), content, {})).toContain('class="rig-shin" data-limb="a" data-hip="139.5,300" data-knee="139.5,339" data-sole="139,378"');
  });

  it('手里拿的东西带 data-hand；推车时手臂照旧（原姿态优先，由绑定点判断）', () => {
    const wand = renderCharacterSVG(look({ wand: 'wand_star' }), content, {});
    expect(wand).toContain('class="layer-wand" data-hand="right"');
    const cart = renderCharacterSVG(look(), content, { prop: 'cart' });
    expect(cart).toContain('class="layer-prop prop-cart-down"');
    expect(cart).toContain('class="rig-arm"');
    // 举激光笔时那只手臂由手势层接管：身体层里只剩另一只带 rig-arm 的手臂
    const point = renderCharacterSVG(look(), content, { gesture: 'laser_point' });
    expect(point).toContain('class="rig-arm" data-limb="a"');
    expect(point).not.toContain('class="rig-arm" data-limb="b"');
  });
});

describe('66 号：侧面投影下跑步摆臂的有效规格', () => {
  it('非侧面、或不是跑步：原样返回同一份规格，不另建对象', () => {
    expect(armSpecForView(GAIT_SPECS.run, 'front', 1)).toBe(GAIT_SPECS.run);
    expect(armSpecForView(GAIT_SPECS.run, 'back', 1)).toBe(GAIT_SPECS.run);
    expect(armSpecForView(GAIT_SPECS.run, 'side', 0)).toBe(GAIT_SPECS.run);
    expect(armSpecForView(GAIT_SPECS.walk, 'side', 0)).toBe(GAIT_SPECS.walk);
    expect(armSpecForView(GAIT_SPECS.skip, 'side', 0)).toBe(GAIT_SPECS.skip);
  });

  it('侧面跑步：肩部弧线和后摆各按跑步权重收敛，屈肘、滞后、步长等其余参数原样', () => {
    const run = GAIT_SPECS.run;
    const full = armSpecForView(run, 'side', 1);
    expect(full).not.toBe(run);
    expect(full.armSwing).toBeCloseTo(run.armSwing * (1 - PROFILE_RUN_ARM_DAMPING.armSwing), 12);
    expect(full.backSwing).toBeCloseTo(run.backSwing * (1 - PROFILE_RUN_ARM_DAMPING.backSwing), 12);
    expect({ ...full, armSwing: run.armSwing, backSwing: run.backSwing }).toEqual({ ...run });
    // 步态过渡中（走 ↔ 跑的混合）取中间值：恰好在基准和全幅收敛的一半
    const half = armSpecForView(run, 'side', 0.5);
    expect(half.armSwing).toBeCloseTo((run.armSwing + full.armSwing) / 2, 12);
    expect(half.backSwing).toBeCloseTo((run.backSwing + full.backSwing) / 2, 12);
    // 传入的规格不被改写
    expect(GAIT_SPECS.run).toBe(run);
    expect(run.armSwing).toBe(35);
  });
});
