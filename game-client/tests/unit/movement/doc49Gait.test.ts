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
  HUMAN_DIRECTIONAL_STRIDE,
  PROFILE_RUN_ARM_DAMPING,
  REDUCED_MOTION_GAIT_SCALE,
  armDriveOf,
  armPoseOf,
  armSpecForView,
  footCyclePhase,
  footGrounded,
  footOffset,
  footPitchOf,
  frontBackLegPoseOf,
  gaitViewOf,
  hipDropOf,
  hipLiftOf,
  legTransforms,
  solveGaitFrame,
  torsoTransform,
  type ArmRigRest,
  type GaitKind,
  type GaitView,
  type LegRigRest,
} from '../../../src/core/scene/movement/gait';
import { advanceFootstepSampler, createFootstepSampler, footprintStride, gaitCyclePhase } from '../../../src/core/scene/movement/footsteps';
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

type Pt = { x: number; y: number };

/** 解析 rig 输出的 transform 串（translate / rotate / scale），把静止坐标里的点变换到画布坐标 */
function applyTransform(tf: string, p: Pt): Pt {
  let x = p.x;
  let y = p.y;
  const ops = [...tf.matchAll(/(translate|rotate|scale)\(([^)]*)\)/g)].map((m) => ({ op: m[1], n: m[2].split(/\s+/).map(Number) }));
  for (let i = ops.length - 1; i >= 0; i--) {
    const { op, n } = ops[i];
    if (op === 'translate') {
      x += n[0];
      y += n[1];
    } else if (op === 'scale') {
      x *= n[0];
      y *= n[1];
    } else {
      const a = (n[0] * Math.PI) / 180;
      const dx = x - n[1];
      const dy = y - n[2];
      x = n[1] + dx * Math.cos(a) - dy * Math.sin(a);
      y = n[2] + dx * Math.sin(a) + dy * Math.cos(a);
    }
  }
  return { x, y };
}

type LegOut = { thigh: string; shin: string; foot: string };

/** 脚底（dx = 沿脚掌前后偏移：+12 脚尖、−10 脚跟）经过「脚掌 → 小腿」两层 transform 后的画布位置 */
const soleAfter = (t: LegOut, rest: LegRigRest, dx = 0): Pt => applyTransform(t.shin, applyTransform(t.foot, { x: rest.soleX + dx, y: rest.soleY }));

/** 侧面 b 脚（远侧）的静止几何：髋和正面一样在 (160, 300)，膝是 renderers/limbs.ts 侧面站立表里的旋转中心 */
const SIDE_B: LegRigRest = { hipX: 160, hipY: 300, kneeX: 142, kneeY: 344, soleX: 136, soleY: 378 };
/** 正面 a 脚（画布左）的静止几何 */
const FRONT_A: LegRigRest = { hipX: 141, hipY: 300, kneeX: 141, kneeY: 339, soleX: 141, soleY: 378 };
/** 侧面近侧手臂、正面画布左（a）手臂的静止值（肩、肘、腕） */
const SIDE_ARM: ArmRigRest = { sx: 164, sy: 216, ex: 162.23, ey: 249.70, wx: 165.54, wy: 281.35, inward: 1 };
const FRONT_ARM: ArmRigRest = { sx: 126, sy: 208, ex: 104.3, ey: 233.3, wx: 96, wy: 266, inward: 1 };

const leg = (rest: LegRigRest, kind: GaitKind, phase: number, limb: 0 | 1, view: GaitView, w = 1, motionScale = 1): LegOut =>
  legTransforms(rest, GAIT_SPECS[kind], footCyclePhase(GAIT_SPECS[kind], phase, limb), hipLiftOf(GAIT_SPECS[kind], phase), PX, view, w, motionScale);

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
  it('走 25、跑 44、蹦跳 27：脚印步距跟着步态走，动物用各自物种的步距', () => {
    expect(GAIT_SPECS.walk.stride).toBe(25);
    expect(GAIT_SPECS.run.stride).toBe(44);
    expect(GAIT_SPECS.skip.stride).toBe(27);
    for (const kind of ['human_bare', 'human_sock', 'human_shoe'] as const) {
      expect(footprintStride(kind)).toBe(25);
      expect(footprintStride(kind, 'walk')).toBe(25);
      expect(footprintStride(kind, 'run')).toBe(44);
      expect(footprintStride(kind, 'skip')).toBe(27);
    }
    for (const kind of ['cat', 'dog', 'rabbit', 'duck'] as const) expect(footprintStride(kind, 'run')).toBe(footprintStride(kind));
  });

  it('走 / 跑：b 脚在周期起点落地、a 脚在半个周期后落地；蹦跳落在周期的 0.375 / 0.875', () => {
    expect(footCyclePhase(GAIT_SPECS.walk, 0, 1)).toBeCloseTo(0, 6);
    expect(footCyclePhase(GAIT_SPECS.walk, 0.5, 0)).toBeCloseTo(0, 6);
    expect(footCyclePhase(GAIT_SPECS.walk, 0.25, 1)).toBeCloseTo(0.25, 6);
    expect(footCyclePhase(GAIT_SPECS.walk, 1.75, 0)).toBeCloseTo(0.25, 6);
    expect(footCyclePhase(GAIT_SPECS.walk, 0.25, 0)).toBeCloseTo(0.75, 6);
    expect(footCyclePhase(GAIT_SPECS.skip, 0.375, 1)).toBeCloseTo(0, 6);
    expect(footCyclePhase(GAIT_SPECS.skip, 0.875, 0)).toBeCloseTo(0, 6);
  });

  it('支撑脚相对髋匀速后移，摆动脚从髋后回到髋前并抬起', () => {
    const spec = GAIT_SPECS.walk;
    const dist = spec.stride * 2 * spec.stance;
    close(footOffset(spec, 0).forward, dist / 2, 1e-9);
    close(footOffset(spec, spec.stance - 1e-9).forward, -dist / 2, 1e-6);
    // 支撑相线性：四等分点的间距相同
    const q0 = footOffset(spec, 0.075).forward;
    const q1 = footOffset(spec, 0.15).forward;
    const q2 = footOffset(spec, 0.225).forward;
    close(q0 - q1, q1 - q2, 1e-9);
    expect(footOffset(spec, 0.1).lift).toBe(0);
    // 摆动：中点最高、前后居中，两端接上支撑相
    const mid = spec.stance + (1 - spec.stance) / 2;
    expect(footOffset(spec, mid).lift).toBeCloseTo(spec.lift, 9);
    close(footOffset(spec, mid).forward, 0, 1e-9);
    close(footOffset(spec, spec.stance).forward, -dist / 2, 1e-6);
    expect(footGrounded(spec, 0.1)).toBe(true);
    expect(footGrounded(spec, 0.9)).toBe(false);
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

  it('髋要沉多少：正面静止站姿腿是直的，迈步得先沉；侧面两脚分开、膝本来就弯，下沉较少', () => {
    const front = hipDropOf(GAIT_SPECS.walk, 78, 78, PX);
    const side = hipDropOf(GAIT_SPECS.walk, 82.05, 78, PX);
    const span = GAIT_SPECS.walk.stride * GAIT_SPECS.walk.stance * PX;
    close(Math.hypot(span,78-front),78-.35,.001);
    close(Math.hypot(span,78-side),82.05-.35,.001);
    expect(side).toBeLessThan(front);
    // 步距越大沉得越多
    expect(hipDropOf(GAIT_SPECS.run, 78, 78, PX)).toBeLessThan(front);
  });

  it('朝向 → 视角', () => {
    expect(gaitViewOf('down')).toBe('front');
    expect(gaitViewOf('up')).toBe('back');
    expect(gaitViewOf('left')).toBe('side');
    expect(gaitViewOf('right')).toBe('side');
  });
});

describe('49 M1 — 两段式腿：支撑脚不滑步、膝向前弯', () => {
  it('权重为 0 时不输出任何 transform（静止画面与原来一致）', () => {
    expect(legTransforms(SIDE_B, GAIT_SPECS.walk, 0.2, 0, PX, 'side', 0)).toEqual({ thigh: '', shin: '', foot: '', pantHipX: SIDE_B.hipX, pantHipY: SIDE_B.hipY });
    expect(torsoTransform(1.2, 10, 'side', 0)).toBe('');
  });

  it('侧面走路：整个支撑相脚底都在地面上并相对髋匀速后移，腿够得着（不伸缩）', () => {
    const spec = GAIT_SPECS.walk;
    const xs: number[] = [];
    for (const g of [0.3, 0.4, 0.5]) {
      const t = leg(SIDE_B, 'walk', g * spec.stance, 1, 'side');
      const sole = soleAfter(t, SIDE_B);
      close(sole.y, SIDE_B.soleY, 0.12);
      close(sole.x, SIDE_B.hipX + footOffset(spec, g * spec.stance).forward * PX, 0.12);
      expect(t.shin).not.toContain('scale(');
      expect(t.thigh).not.toContain('scale(');
      xs.push(sole.x);
    }
    close(xs[0] - xs[1], xs[1] - xs[2], 0.15);
    // 落地与蹬地的两个极端也够得着
    for (const q of [0.02, 0.28]) expect(leg(SIDE_B, 'walk', q, 1, 'side').shin).not.toContain('scale(');
    // 脚掌在支撑中段放平：脚尖和脚跟都和脚底一样高
    const flat = leg(SIDE_B, 'walk', 0.4 * spec.stance, 1, 'side');
    close(soleAfter(flat, SIDE_B, 12).y, SIDE_B.soleY, 0.1);
    close(soleAfter(flat, SIDE_B, -10).y, SIDE_B.soleY, 0.1);
  });

  it('侧面走路：蹬地时脚尖触地、脚跟抬起；摆动脚离地、摆动中点最高并回到髋下方', () => {
    const spec = GAIT_SPECS.walk;
    const mid = spec.stance + (1 - spec.stance) / 2;
    const swing = leg(SIDE_B, 'walk', mid, 1, 'side');
    const sole = soleAfter(swing, SIDE_B);
    expect(SIDE_B.soleY - sole.y).toBeGreaterThan(spec.lift * PX * 0.8);
    close(sole.x, SIDE_B.hipX, 0.3);
    const toeOff = leg(SIDE_B, 'walk', spec.stance - 0.005, 1, 'side');
    const toe = soleAfter(toeOff, SIDE_B, 12);
    const heel = soleAfter(toeOff, SIDE_B, -10);
    expect(heel.y).toBeLessThan(toe.y - 8);
    expect(toe.y).toBeGreaterThan(SIDE_B.soleY - 3);
    // 大腿绕髋转动，髋本身只随起伏上下移动
    expect(swing.thigh.startsWith('translate(0 ')).toBe(true);
    expect(swing.thigh).toContain('rotate(');
  });

  it('跑步有腾空：两次短腾空里两只脚都离地；支撑相仍贴地', () => {
    for (const phase of [0.45, 0.95]) {
      const a = soleAfter(leg(SIDE_B, 'run', phase, 0, 'side'), SIDE_B);
      const b = soleAfter(leg(SIDE_B, 'run', phase, 1, 'side'), SIDE_B);
      expect(SIDE_B.soleY - a.y).toBeGreaterThan(4);
      expect(SIDE_B.soleY - b.y).toBeGreaterThan(4);
    }
    close(soleAfter(leg(SIDE_B, 'run', 0.08, 1, 'side'), SIDE_B).y, SIDE_B.soleY, 0.05);
  });

  it('蹦跳：蓄力时髋下沉、腾空时整个人离地、落地支撑时有一只脚在地上', () => {
    const frame = (phase: number) => solveGaitFrame({ kind: 'skip', phase, blend: 1, facing: 'right', pxPerUnit: PX, motionScale: 1 }, { a: SIDE_B, b: SIDE_B });
    const air = frame(0.22);
    for (const t of air.legs) expect(SIDE_B.soleY - soleAfter(t, SIDE_B).y).toBeGreaterThan(GAIT_SPECS.skip.bob * PX * 0.8);
    expect(air.hipRise).toBeGreaterThan(GAIT_SPECS.skip.bob * PX - 5);
    expect(air.torso).toContain(`translate(0 ${f1(-air.hipRise)})`);
    close(soleAfter(frame(0.4).legs[1], SIDE_B).y, SIDE_B.soleY, 0.05);
    close(soleAfter(frame(0.9).legs[0], SIDE_B).y, SIDE_B.soleY, 0.05);
    // 蓄力下蹲：髋比落地支撑时更低
    expect(frame(0.0).hipRise).toBeLessThan(frame(0.4).hipRise - 1);
  });

  it('正面 / 背面：有界矢状迈步（svx 不恒 0、横向偏移小）、骨比 ≤110% 与膝朝行进方向、支撑不陷地、摆动脚离地抬起', () => {
    // 正/背面闭式迈步：共享同相髋曲线、支撑腿笔直与摆动单腿微屈，双腿在髋下平行落地（膝横向偏移 <6px、膝内角 >165°），
    // 骨段投影长比严格限制在 [65%, 110%]（实测 [66.0%, 105.1%]，禁止橡皮拉长或压瘪），大小腿比均衡，
    // 髋-踝矢状跨度在 [51.5, 82] 画布 px 窗口内变化（屏幕纵移行程 25–40px，不再有 >120px 橡皮腿）。
    const spec = GAIT_SPECS.walk;
    const viewDir = [['front', 'down'], ['back', 'up']] as const;
    for (const [view, facing] of viewDir) {
      const sxStance: number[][] = [[], []], syAll: number[][] = [[], []];
      let supLiftMax = 0, swingLiftMax = 0, shinRotations = 0, swingFrames = 0, swingTravelBow = 0;
      const dirSign = view === 'front' ? 1 : -1;
      for (let k = 0; k < 32; k++) {
        const phase = k / 32;
        const frame = solveGaitFrame(
          { kind: 'walk', spec, phase, blend: 1, facing, pxPerUnit: PX, motionScale: 1 },
          { a: FRONT_A, b: { hipX: 179, hipY: 300, kneeX: 179, kneeY: 339, soleX: 179, soleY: 378 } },
        );
        for (const l of [0, 1] as const) {
          const r = l === 0 ? FRONT_A : { hipX: 179, hipY: 300, kneeX: 179, kneeY: 339, soleX: 179, soleY: 378 };
          const t = frame.legs[l]!;
          const H = applyTransform(t.thigh, { x: r.hipX, y: r.hipY });
          const K = applyTransform(t.shin, { x: r.kneeX, y: r.kneeY });
          const S = applyTransform(t.shin, { x: r.soleX, y: r.soleY });
          const l1 = Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY), l2 = Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY);
          const thR = (Math.hypot(K.x - H.x, K.y - H.y) / l1) * 100;
          const shR = (Math.hypot(S.x - K.x, S.y - K.y) / l2) * 100;
          expect(thR, `${view} phase=${phase} thigh ratio`).toBeGreaterThanOrEqual(65);
          expect(thR, `${view} phase=${phase} thigh ratio`).toBeLessThanOrEqual(110);
          expect(shR, `${view} phase=${phase} shin ratio`).toBeGreaterThanOrEqual(65);
          expect(shR, `${view} phase=${phase} shin ratio`).toBeLessThanOrEqual(110);
          expect(thR / shR, `${view} phase=${phase} 大腿/小腿投影比均衡`).toBeGreaterThanOrEqual(0.9);
          expect(thR / shR, `${view} phase=${phase} 大腿/小腿投影比均衡`).toBeLessThanOrEqual(1.12);
          expect(Math.abs(K.x - H.x), `${view} phase=${phase} 膝横向偏移小不外撇`).toBeLessThan(6);
          expect(S.y - K.y, `${view} phase=${phase} 脚在膝下方`).toBeGreaterThan(22);
          expect(K.y - H.y, `${view} phase=${phase} 膝在髋下方`).toBeGreaterThan(22);
          const ux = H.x - K.x, uy = H.y - K.y, vx = S.x - K.x, vy = S.y - K.y;
          const kneeAngle = (Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1e-9)))) * 180) / Math.PI;
          expect(kneeAngle, `${view} phase=${phase} 膝不成横向弓形折叠`).toBeGreaterThan(165);
          if (t.shin.includes('rotate(')) shinRotations++;
          const q = footCyclePhase(spec, phase, l);
          const pose = frontBackLegPoseOf(r, spec, q, view, 1, 1, PX, 'walk', undefined, { phase, limb: l });
          syAll[l]!.push(S.y);
          if (footGrounded(spec, q)) {
            sxStance[l]!.push(S.x);
            supLiftMax = Math.max(supLiftMax, pose.footLift);
          } else {
            swingLiftMax = Math.max(swingLiftMax, pose.footLift);
            swingFrames++;
            if ((K.y - (H.y + S.y) / 2) * dirSign > 0) swingTravelBow++;
          }
        }
      }
      expect(swingTravelBow / swingFrames, `${view} 摆动期膝沿行进方向前顶比例`).toBeGreaterThanOrEqual(0.95);
      for (let l = 0; l < 2; l++) {
        const sxSpan = Math.max(...sxStance[l]!) - Math.min(...sxStance[l]!);
        expect(sxSpan, `${view} limb ${l} svx 横向不恒 0 且偏移很小`).toBeGreaterThan(0.5);
        expect(sxSpan, `${view} limb ${l} svx 横向不恒 0 且偏移很小`).toBeLessThan(6);
        const sySpan = Math.max(...syAll[l]!) - Math.min(...syAll[l]!);
        expect(sySpan, `${view} limb ${l} 矢状屏幕纵向行程有界且非零`).toBeGreaterThan(25);
        expect(sySpan, `${view} limb ${l} 矢状屏幕纵向行程有界`).toBeLessThan(40);
      }
      expect(supLiftMax).toBe(0);
      expect(swingLiftMax).toBeGreaterThan(spec.lift);
      expect(shinRotations).toBeGreaterThan(0);
    }
  });

  it('减少动态效果：摆幅变小，支撑脚照样贴地', () => {
    const spec = GAIT_SPECS.walk;
    const mid = spec.stance + (1 - spec.stance) / 2;
    const full = SIDE_B.soleY - soleAfter(leg(SIDE_B, 'walk', mid, 1, 'side'), SIDE_B).y;
    const reduced = SIDE_B.soleY - soleAfter(leg(SIDE_B, 'walk', mid, 1, 'side', 1, REDUCED_MOTION_GAIT_SCALE), SIDE_B).y;
    expect(reduced).toBeLessThan(full);
    expect(reduced).toBeGreaterThan(0);
    close(soleAfter(leg(SIDE_B, 'walk', 0.4 * spec.stance, 1, 'side', 1, REDUCED_MOTION_GAIT_SCALE), SIDE_B).y, SIDE_B.soleY, 0.05);
  });

  it('躯干：跑时前倾、走时几乎不倾；正面只起伏不旋转', () => {
    expect(torsoTransform(2.6, GAIT_SPECS.run.lean, 'side', 1)).toContain(`rotate(${GAIT_SPECS.run.lean} 160 300)`);
    expect(torsoTransform(2.6, GAIT_SPECS.run.lean, 'front', 1)).not.toContain('rotate');
    expect(torsoTransform(0, GAIT_SPECS.run.lean, 'front', 1)).toBe('');
  });

  it('solveGaitFrame 一帧给出两条腿与躯干：跑步腾空时髋升高、支撑时下沉；体型预设只改变单位换算', () => {
    const input = { kind: 'walk' as const, phase: 0.2, blend: 1, facing: 'right' as const, pxPerUnit: PX, motionScale: 1 };
    const frame = solveGaitFrame(input, { a: SIDE_B, b: SIDE_B });
    expect(frame.view).toBe('side');
    expect(frame.legs).toHaveLength(2);
    const scaled = solveGaitFrame({ ...input, pxPerUnit: PX / HUMAN_BODY_PROFILES.adult_man.heightScale }, { a: SIDE_B, b: SIDE_B });
    expect(scaled.legs[1].shin).not.toBe(frame.legs[1].shin);
    expect(solveGaitFrame({ ...input, facing: 'down' }, { a: SIDE_B, b: SIDE_B }).view).toBe('front');
    const runSpec = GAIT_SPECS.run;
    const run = (phase: number) => solveGaitFrame({ ...input, kind: 'run', spec: runSpec, phase, facing: 'down' }, { a: FRONT_A, b: { hipX: 179, hipY: 300, kneeX: 179, kneeY: 339, soleX: 179, soleY: 378 } });
    // 跑步髋部为与走路同相、同形态族的半周期对称曲线（起伏目标 4–8px、硬上界 ≤9px，且大于走路 1.5–4px），
    // 腾空窗内双脚确实离地、支撑窗内不陷地，骨段投影比例保持在 [65%, 110%]。
    const hipRises: number[] = [];
    let flightPhases = 0, flightBothOffGround = 0, supportSinkMax = 0;
    let swingFrames = 0, swingTravelBow = 0;
    for (let k = 0; k < 64; k++) {
      const ph = k / 64;
      const f = run(ph);
      hipRises.push(f.hipRise);
      if (Math.abs(f.hipRise) >= 0.05) expect(f.torso).toContain(`translate(0 ${f1(-f.hipRise)})`);
      const qa = footCyclePhase(runSpec, ph, 0), qb = footCyclePhase(runSpec, ph, 1);
      const pa = frontBackLegPoseOf(FRONT_A, runSpec, qa, 'front', 1, 1, PX, 'run', undefined, { phase: ph, limb: 0 });
      const pb = frontBackLegPoseOf({ hipX: 179, hipY: 300, kneeX: 179, kneeY: 339, soleX: 179, soleY: 378 }, runSpec, qb, 'front', 1, 1, PX, 'run', undefined, { phase: ph, limb: 1 });
      for (const [p, q] of [[pa, qa], [pb, qb]] as const) {
        // 跑步正/背面透视缩短包络 + 膝朝行进方向前顶、双腿在髋下平行不横撇（膝横向偏移 <6px）
        expect(p.thighScale).toBeGreaterThanOrEqual(0.65);
        expect(p.thighScale).toBeLessThanOrEqual(1.1);
        expect(p.shinScale).toBeGreaterThanOrEqual(0.65);
        expect(p.shinScale).toBeLessThanOrEqual(1.1);
        expect(p.soleY - p.kneeY).toBeGreaterThan(22);
        expect(p.kneeY - p.hipY).toBeGreaterThan(22);
        expect(Math.abs(p.kneeX - p.hipX)).toBeLessThan(6);
        if (!footGrounded(runSpec, q)) {
          swingFrames++;
          if (p.kneeY - (p.hipY + p.soleY) / 2 > 0) swingTravelBow++;
        }
      }
      if (!footGrounded(runSpec, qa) && !footGrounded(runSpec, qb)) {
        flightPhases++;
        if (pa.footLift > 0 && pb.footLift > 0) flightBothOffGround++;
      }
      if (footGrounded(runSpec, qa)) supportSinkMax = Math.max(supportSinkMax, Math.max(0, -pa.footLift));
      if (footGrounded(runSpec, qb)) supportSinkMax = Math.max(supportSinkMax, Math.max(0, -pb.footLift));
    }
    const hipAmp = Math.max(...hipRises) - Math.min(...hipRises);
    expect(hipAmp).toBeGreaterThan(4);
    expect(hipAmp).toBeLessThanOrEqual(9);
    expect(swingTravelBow / swingFrames).toBeGreaterThanOrEqual(0.95);
    expect(flightPhases).toBeGreaterThan(12);
    expect(flightBothOffGround).toBe(flightPhases);
    expect(supportSinkMax).toBe(0);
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
    // 66 号起人物水平移动用方向有效步距：走 26（周期 52）、跑 48（周期 96），相位从最近一次落脚起算（见 doc66Motion）。
    // 走到 26：b 脚刚落地，相位 0，同时出现第一枚印
    const walkCycle = 2 * HUMAN_DIRECTIONAL_STRIDE.walk.horizontal;
    const runCycle = 2 * HUMAN_DIRECTIONAL_STRIDE.run.horizontal;
    expect(layer.activeCount).toBe(0);
    while (x < walkCycle / 2) step();
    expect(gait.phase).toBeCloseTo(0, 6);
    expect(layer.activeCount).toBe(1);
    // 再走 8：相位 8/52
    while (x < 34) step();
    expect(gait.phase).toBeCloseTo(8 / walkCycle, 9);
    // 换成跑：步距变了，已走的距离按比例换算，相位连续
    layer.track({ ...input, x: 36, y: 0, gait: 'run' }, t + 16);
    expect(gait.kind).toBe('run');
    expect(gait.phase).toBeCloseTo(8 / walkCycle + 2 / runCycle, 9);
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
    expect(down).toContain('<g class="rig-thigh" data-limb="a"><rect x="135" y="300" width="12" height="47" rx="6" fill="#FFE6D5"/></g>');
    expect(down).toContain('<path class="rig-calf" data-offset="12.5" d="M141 339L141 365.5" stroke="#FFE6D5" stroke-width="12" stroke-linecap="round"/><g class="rig-foot" data-limb="a" data-foot="right">');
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
