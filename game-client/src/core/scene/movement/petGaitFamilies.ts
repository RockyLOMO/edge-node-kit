import type { PetKind } from '../../types';
import { PET_CANVAS_UNITS_PER_WORLD } from '../actor/petSpecies';
import type { ActorGaitState } from './actorMotion';
import type { AnimalPose } from './animalSolver';
import { pawStride, profile, validateProfile, type ContactProfile } from './motionProfile';

const FAMILY_IDS = {
  cat: 'feline_stalk_bound', dog: 'canine_trot_gallop', rabbit: 'lagomorph_hop', duck: 'avian_waddle_swim',
} as const;
export type PetGaitFamilyId = typeof FAMILY_IDS[PetKind];
export function petFamilyIdOf(kind: PetKind): PetGaitFamilyId {
  return FAMILY_IDS[kind];
}

export interface PetPoseExtras {
  readonly familyId: PetGaitFamilyId;
  readonly rollDeg: number;
  readonly headBobX: number;
  readonly headPitchFactor: number;
  readonly wingFlapL: number;
  readonly wingFlapR: number;
  readonly waterSubmergeY: number;
}

// profile.lift 以世界单位保存，bob 与 rig 输出都用画布像素。
const lift = (px: number) => px * PET_CANVAS_UNITS_PER_WORLD;
export const PET_FAMILIES_V2_PROFILES: Readonly<Record<PetKind, readonly [ContactProfile, ContactProfile]>> = {
  cat: [profile(26, [.25, .75, 0, .5], .66, lift(4.2), .45, .64), profile(42, [.44, .56, 0, .11], .26, lift(7.2), 4.2, .24)],
  dog: [profile(28, [0, .5, .54, .04], .56, lift(5.6), 1.85), profile(44, [.48, .62, 0, .14], .30, lift(7.5), 3.6, .28)],
  rabbit: [profile(28, [.56, .62, 0, .03], .30, lift(6.4), 7.6, .22), profile(44, [.54, .59, 0, .02], .26, lift(9), 12.5, .18)],
  duck: [profile(19.5, [0, .5], .64, lift(4.2), 1.3), profile(26, [0, .5], .50, lift(5), 2.1)],
};
export const DUCK_SWIM_PROFILE = profile(24, [0, .5], .5, lift(2.6), 1.2);
for (const [kind, pair] of Object.entries(PET_FAMILIES_V2_PROFILES)) {
  for (const p of pair) validateProfile(p, kind === 'duck' ? 2 : 4);
}
validateProfile(DUCK_SWIM_PROFILE, 2);

// 猫狗尾巴有独立的秒时钟。兔尾和鸭尾跟随腾空与摇摆，不另设频率。
const tuning = (earAmplitude: number, tailAmplitude: number, frequency = 0) => ({ earAmplitude, tailAmplitude, frequency } as const);
const gaitTuning = {
  cat: [tuning(4, 14, .62), tuning(4, 9, .62)],
  dog: [tuning(15, 24, 1.65), tuning(24, 28, 2.1)],
  rabbit: [tuning(18, 5), tuning(28, 5)],
  duck: [tuning(0, 16), tuning(0, 20)],
} as const;
const swimTuning = tuning(0, 6);
export function petGaitTuningOf(kind: PetKind, run: boolean, swimming = false) {
  return kind === 'duck' && swimming ? swimTuning : gaitTuning[kind][+run];
}

const TAU = Math.PI * 2;
type FamilyFrame = AnimalPose & PetPoseExtras;
type Body = Pick<FamilyFrame, 'lift' | 'pitch' | 'sway' | 'scaleX' | 'scaleY' | 'tail' | 'ears' | 'headPitchFactor'>
  & Partial<Pick<PetPoseExtras, 'rollDeg' | 'headBobX' | 'wingFlapL' | 'wingFlapR' | 'waterSubmergeY'>>;

// 四足共用支撑相位与蹬地曲线，猫由脊柱伸缩驱动，狗由对角落地后的反弹驱动。
function quadruped(kind: 'cat' | 'dog', s: ActorGaitState, bob: number): Body {
  const run = s.kind === 'run';
  const defaults = petGaitTuningOf(kind, run);
  const tail = (s.tailAmplitude ?? defaults.tailAmplitude) *
    Math.sin(TAU * (s.time ?? 0) * (s.frequency ?? defaults.frequency) + (s.seed ?? 0));
  const ear = s.earAmplitude ?? defaults.earAmplitude;
  const theta = TAU * s.phase;
  const wave = Math.sin(theta);
  const bounce = bob * (.5 - .5 * Math.cos(2 * theta));
  if (kind === 'cat') {
    const stretch = Math.sin(theta - .6);
    return {
      lift: run ? bob * (.5 - .5 * Math.cos(theta)) : bounce, pitch: (run ? 9.5 : 1.6) * wave,
      scaleX: 1 + (run ? .085 : .032) * stretch, scaleY: 1 - (run ? .05 : .015) * stretch,
      sway: run ? 0 : .5 * wave, headPitchFactor: .2,
      tail, ears: ear * Math.sin(theta - .5),
    };
  }
  return {
    lift: bounce, pitch: run ? 5.5 + 6 * wave : 1.8 + 2.4 * wave,
    scaleX: 1 + (run ? .055 : .015) * wave, scaleY: 1 - (run ? .035 : .02) * wave,
    sway: (run ? .8 : .9) * wave, rollDeg: (run ? 2 : 2.5) * wave, headPitchFactor: .45,
    tail, ears: ear * Math.sin(theta - .14 * TAU),
  };
}

const TAKEOFF = .24, LANDING = .56;
// 蹬地与落地两端缓入，躯干、俯仰和四爪伸展共用同一条腾空曲线。
const flightArc = (h: number) => Math.sin(Math.PI * h) ** 1.35;
function rabbit(state: ActorGaitState, run: boolean, bob: number): Body {
  const t = state.phase;
  const defaults = petGaitTuningOf('rabbit', run);
  const ear = (state.earAmplitude ?? defaults.earAmplitude) / defaults.earAmplitude;
  const base = { headPitchFactor: .4, sway: 0, tail: (state.tailAmplitude ?? defaults.tailAmplitude) * Math.sin(TAU * t) };
  if (t < TAKEOFF) {
    const k = Math.sin(Math.PI * t / TAKEOFF);
    return { ...base, lift: -(run ? 2.6 : 1.8) * k, pitch: (run ? 5 : 3) * k, ears: -5 * k * ear,
      scaleX: 1 + (run ? .10 : .07) * k, scaleY: 1 - (run ? .13 : .09) * k };
  }
  if (t < LANDING) {
    const h = (t - TAKEOFF) / (LANDING - TAKEOFF);
    const arc = flightArc(h);
    const tilt = h < .5 ? (run ? 14 : 9) : (run ? 11 : 7.5);
    return { ...base, lift: bob * arc, pitch: -tilt * 2 * arc * Math.cos(Math.PI * h), ears: -defaults.earAmplitude * arc * ear,
      scaleX: 1 - (run ? .05 : .03) * arc, scaleY: 1 + (run ? .08 : .05) * arc };
  }
  const g = (t - LANDING) / (1 - LANDING);
  const cushion = Math.sin(Math.PI * Math.min(1, g / .4));
  return { ...base, lift: -cushion, pitch: 3 * cushion, ears: ear * (run ? 14 : 10) * Math.sin(Math.PI * Math.min(1, g / .55)),
    scaleX: 1 + .03 * cushion, scaleY: 1 - .05 * cushion };
}

function duck(state: ActorGaitState, run: boolean, bob: number): Body {
  const { phase: t, swimming: swim } = state;
  const theta = TAU * t;
  const wave = Math.sin(theta), nod = Math.sin(2 * theta);
  const tail = (state.tailAmplitude ?? petGaitTuningOf('duck', run, swim).tailAmplitude) * wave;
  const base = { ears: 0, headPitchFactor: .35, tail };
  if (swim) return { ...base, lift: bob * wave, pitch: 2.5 * wave, sway: 1.2 * wave, rollDeg: 3 * wave,
    scaleX: 1, scaleY: 1, waterSubmergeY: 4.5 };
  const flap = run ? 18 + 10 * nod : 12 * wave;
  return { ...base, lift: bob * (.5 - .5 * Math.cos(2 * theta)), pitch: run ? 7.5 + 3.5 * nod : 4.2 * nod,
    sway: (run ? 4.5 : 3.8) * wave, rollDeg: (run ? 12 : 9.5) * wave, headBobX: 2.4 * nod,
    wingFlapL: -flap, wingFlapR: flap,
    scaleX: 1 + (run ? .03 : .02) * nod, scaleY: 1 - (run ? .025 : .02) * nod };
}

function familyFeet(kind: PetKind, s: ActorGaitState, p: ContactProfile, body: Body, weight: number) {
  const run = s.kind === 'run';
  return p.feet.map((foot) => {
    const { index } = foot;
    const { q, u, swing, forward } = pawStride(s.phase, foot, p.distance);
    if (kind === 'duck' && s.swimming) {
      return { index, forward: weight * 6.2 * Math.cos(TAU * q), height: weight * p.lift / PET_CANVAS_UNITS_PER_WORLD * Math.sin(TAU * q),
        pitch: weight * 12 * Math.sin(TAU * q) };
    }
    // 猫在摆动后半段才提爪到顶。兔子腾空前探、后蹬，触地后必须立刻回到公共的线性支撑轨迹。
    const arc = kind === 'cat' && !run ? Math.sin(Math.PI * u * (.55 + .45 * u)) : swing;
    let height = p.lift / PET_CANVAS_UNITS_PER_WORLD * Math.max(0, arc) ** 1.18;
    let stretch = 0;
    if (kind === 'rabbit' && body.lift < 0) {
      // 蓄力时肩随躯干下沉，摆动爪同步收低，避免爪心越过肩窝引起膝关节翻转。
      height *= Math.max(.5, 1 + body.lift / 6);
    } else if (kind === 'rabbit' && body.lift > 0) {
      const h = (s.phase - TAKEOFF) / (LANDING - TAKEOFF);
      const open = flightArc(h) * Math.min(1, 5 * swing);
      stretch = (index < 2 ? (run ? 6.5 : 4.5) : -(run ? 5.5 : 4)) * open;
      height += .7 * body.lift * Math.min(1, 5 * swing);
    }
    const pitch = kind === 'duck' ? 20 * Math.sin(TAU * u) : 11 * swing * (1 - 2 * u);
    return { index, forward: (forward + stretch) * weight, height: height * weight, pitch: pitch * weight };
  });
}

export function solvePetFamilyPose(kind: PetKind, state: ActorGaitState, weight: number, p: ContactProfile): FamilyFrame {
  const run = state.kind === 'run';
  const body = kind === 'rabbit' ? rabbit(state, run, p.bob)
    : kind === 'duck' ? duck(state, run, p.bob) : quadruped(kind, state, p.bob);
  return {
    familyId: petFamilyIdOf(kind), lift: weight * body.lift, pitch: weight * body.pitch, sway: weight * body.sway,
    scaleX: 1 + weight * (body.scaleX - 1), scaleY: 1 + weight * (body.scaleY - 1),
    tail: weight * body.tail, ears: weight * body.ears, headPitchFactor: body.headPitchFactor,
    rollDeg: weight * (body.rollDeg ?? 0), headBobX: weight * (body.headBobX ?? 0),
    wingFlapL: weight * (body.wingFlapL ?? 0), wingFlapR: weight * (body.wingFlapR ?? 0),
    waterSubmergeY: weight * (body.waterSubmergeY ?? 0),
    feet: familyFeet(kind, state, p, body, weight),
  };
}
