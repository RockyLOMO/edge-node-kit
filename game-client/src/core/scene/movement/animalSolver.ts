import { animals, type ActorGaitState, type ContactProfile } from './actorMotion';
import type { PetKind } from '../../types';
import { PET_CANVAS_UNITS_PER_WORLD } from '../actor/petSpecies';
import { createQuadrupedTorsoMatrix, transformQuadrupedSocket, type QuadrupedTorsoMatrix } from './biomechanics';

/**
 * 摆动期的位置曲线 swingEase(u)，u ∈ [0, 1]：0 → 1，两端速度为 0（落地 / 离地那一瞬爪不往前窜），中间是匀速的平顶：
 * 前 SWING_EASE 段速度按平滑步进升到峰值，中段恒定，末段对称降回 0；峰值速度 = 平均的 1 / (1 − SWING_EASE) 倍（0.2 → 1.25 倍，
 * 平滑步进是 1.5 倍）。行程变成真实步幅后，摆动中段抬到最高的爪离肩 / 髋挂点只剩几个画布单位（兔快跳的前爪 8.2 抬起量对
 * 12.9 的挂点高度），爪从挂点正下方经过时腿方向角的变化率 = 水平速度 / 垂直距离，平滑步进的峰值会让它在一帧里转过 25° 以上
 * （D07 关节角相邻帧 ≤ 25°）；平顶把峰值压下来，总位移不变、两端仍然柔和。
 */
const SWING_EASE = 0.2;
/** 躯干起伏放大系数（兔 1.12、其它 1.32）：animalPose 起伏曲线与正/背面腿长余量上界共用同一来源 */
export function animalBobScale(kind: PetKind): number {
  return kind === 'rabbit' ? 1.12 : 1.32;
}
function swingEase(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const peak = 1 / (1 - SWING_EASE);
  if (u < SWING_EASE) {
    const x = u / SWING_EASE;
    return peak * SWING_EASE * (x * x * x - (x * x * x * x) / 2);
  }
  if (u > 1 - SWING_EASE) {
    const y = (1 - u) / SWING_EASE;
    return 1 - peak * SWING_EASE * (y * y * y - (y * y * y * y) / 2);
  }
  return peak * (SWING_EASE / 2 + u - SWING_EASE);
}

export function animalPose(kind: PetKind, state: ActorGaitState, weight: number) {
  const run = state.kind === 'run';
  const profile = state.profile ?? animals[kind][+run];
  const actionAnim = state.actionAnim;
  if (actionAnim && actionAnim !== 'run' && !(kind === 'duck' && (state.swimming || actionAnim === 'swim'))) {
    return solveAnimalActionPose(kind, actionAnim, profile, state, weight);
  }
  const t = state.phase;
  const theta = t * Math.PI * 2;
  const swim = kind === 'duck' && state.swimming;
  // Contacts are sorted by touchdown. For rabbits the two hind paws lead.
  const feet = profile.feet;
  const takeoff = kind === 'rabbit' ? Math.max(feet[0].at + feet[0].stance, feet[1].at + feet[1].stance) : 0;
  const landing = kind === 'rabbit' ? feet[2].at : 1;
  const hop = landing > takeoff ? Math.max(0, Math.min(1, (t - takeoff) / (landing - takeoff))) : 0;
  const arc = 4 * hop * (1 - hop);
  const wave = Math.sin(theta);
  const rabbit = kind === 'rabbit';
  const duck = kind === 'duck';
  const bobScale = animalBobScale(kind);
  const lift =
    (swim
      ? 0.65 * wave
      : profile.bob * (rabbit ? arc : 0.5 - 0.5 * Math.cos((kind === 'cat' && run ? 1 : 2) * theta)) * bobScale) * weight;
  const pitch = swim
    ? 0
    : weight * (duck ? 3.2 * wave : rabbit ? -7.8 * arc * (1 - 2 * hop) : run ? 3.2 + 2.4 * wave : 1.4 * wave);
  const seed = state.seed ?? 0;
  const time = state.time ?? 0;
  const slow = 2 * Math.PI * time * (state.frequency ?? (kind === 'dog' ? 0.94 : 0.67)) + seed + 0.09 * Math.sin(time * 2 + seed);
  const energy = state.energy ?? 1;
  const tail =
    weight *
    (state.tailAmplitude ?? (kind === 'dog' ? 18 : kind === 'cat' ? 11 : 4)) *
    Math.sin(slow) *
    (0.72 + 0.28 * energy);
  const ears =
    weight *
    (state.earAmplitude ?? (rabbit ? 15 : kind === 'dog' ? 10 : 4)) *
    (0.78 * Math.sin(theta - 0.63) + 0.22 * Math.sin(slow - 0.4));
  const compression = rabbit ? weight * (arc - Math.max(0, Math.cos(theta)) ** 4) : 0;
  const stretch = kind === 'cat' ? weight * (run ? 0.028 : 0.01) * Math.sin(theta - 0.7) : 0;
  const sway = duck && !swim ? weight * 1.4 * wave : 0;
  const maxFootLift = duck ? (run ? 4.4 : 3.2) : rabbit ? (run ? 8.2 : 5.8) : run ? 6.8 : 4.2;

  return {
    lift,
    pitch,
    tail,
    ears,
    sway,
    scaleX: 1 + stretch - 0.022 * compression,
    scaleY: 1 + 0.035 * compression,
    feet: profile.feet.map((foot) => {
      const q = (t - foot.at + 1) % 1;
      const u = Math.max(0, (q - foot.stance) / (1 - foot.stance));
      const swing = Math.sin(Math.PI * u);
      const swingArc = Math.pow(Math.max(0, swing), 1.18);
      // 支撑期的行程 = 根在同一时段走的地面路程：ActorMotionController.advance 让相位每周期走 profile.distance 个世界单位，
      // 一只爪撑地占 foot.stance 个周期，根就走了 distance × stance；爪要钉在地面上的同一点，相对身体就得正好后退这么远，
      // 换成画布单位是 × PET_CANVAS_UNITS_PER_WORLD。以行程中点为 0：落地 +行程/2，线性退到离地 −行程/2；
      // 摆动期用 swingEase 从 −行程/2 回到 +行程/2（接缝连续，和支撑期两端对得上）。以前这里是 2·halfTravel（≤ 15 画布单位）
      // 的定值，和根的行程（狗走 36 × 0.65 / 0.54 ≈ 43）对不上，所以爪在地上滑。
      const stanceTravel = (profile.distance * foot.stance) / PET_CANVAS_UNITS_PER_WORLD;
      const forward = swim
        ? 5.5 * Math.cos(2 * Math.PI * q)
        : stanceTravel * (u > 0 ? swingEase(u) - 0.5 : 0.5 - q / foot.stance);
      const height = swim
        ? 2 * Math.sin(2 * Math.PI * q)
        : Math.min(maxFootLift, (profile.lift / PET_CANVAS_UNITS_PER_WORLD) * 0.86) * swingArc;
      return {
        index: foot.index,
        forward: forward * weight,
        height: height * weight,
        pitch: weight * swing * (duck ? 16 : 11) * (1 - 2 * u),
      };
    }),
  };
}

export type AnimalPose = ReturnType<typeof animalPose>;

/** 54 号 T16：35 项宠物专属行为的统一骨骼姿态解算（与步态共用 ActorMotionController 单一时钟，不另起 CSS 位移循环） */
function solveAnimalActionPose(
  kind: PetKind,
  anim: string,
  profile: ContactProfile,
  state: ActorGaitState,
  weight: number,
) {
  const t = state.phase;
  const theta = t * Math.PI * 2;
  const wave = Math.sin(theta);
  const seed = state.seed ?? 0;
  const time = state.time ?? 0;
  const slow = 2 * Math.PI * time * (state.frequency ?? (kind === 'dog' ? 0.94 : 0.67)) + seed + 0.09 * Math.sin(time * 2 + seed);
  const energy = state.energy ?? 1;
  const rabbit = kind === 'rabbit';
  const duck = kind === 'duck';

  let lift = 0;
  let pitch = 0;
  let sway = 0;
  let scaleX = 1;
  let scaleY = 1;
  let tail = weight * (kind === 'dog' ? 14 : kind === 'cat' ? 10 : 4) * Math.sin(slow) * (0.72 + 0.28 * energy);
  let ears = weight * (rabbit ? 14 : kind === 'dog' ? 9 : 4) * Math.sin(slow - 0.4);

  let pawForward = (_index: number) => 0;
  let pawHeight = (_index: number) => 0;
  let pawPitch = (_index: number) => 0;

  if (anim === 'binky') {
    // 蓄力屈膝 [0, 0.2) → 腾空蹬腿收爪 [0.2, 0.72) → 柔和落地缓冲 [0.72, 1.0)：分段点均经过 0，C0 连续且首尾相接
    if (t < 0.2) {
      const k = Math.sin((t / 0.2) * Math.PI);
      lift = -1.6 * k * weight;
      scaleY = 1 - 0.06 * k * weight;
      scaleX = 1 + 0.04 * k * weight;
      pitch = 4 * k * weight;
      ears = -6 * k * weight;
    } else if (t < 0.72) {
      const h = (t - 0.2) / 0.52;
      const arc = 4 * h * (1 - h);
      lift = 9.5 * arc * weight;
      pitch = (-8.5 * Math.sin(2 * Math.PI * h)) * weight;
      sway = 2.4 * Math.sin(2 * Math.PI * h) * weight;
      ears = (16 * arc + 6 * Math.sin(2 * Math.PI * h)) * weight;
      pawHeight = (idx) => (idx < 2 ? 9.2 : 9.8) * arc * weight;
      pawForward = (idx) => (idx < 2 ? -3.2 : 3.4) * arc * weight;
      pawPitch = () => 14 * Math.sin(2 * Math.PI * h) * weight;
    } else {
      const c = Math.sin(((t - 0.72) / 0.28) * Math.PI);
      lift = -1.1 * c * weight;
      scaleY = 1 - 0.04 * c * weight;
      ears = -4 * c * weight;
    }
  } else if (anim === 'stretch') {
    const k = 0.5 - 0.5 * Math.cos(theta);
    scaleX = 1 + 0.065 * k * weight;
    scaleY = 1 - 0.04 * k * weight;
    lift = -0.9 * k * weight;
    pitch = 6.5 * k * weight;
    tail = 18 * k * weight;
    pawForward = (idx) => (idx >= 2 ? 4.8 * k : -3.2 * k) * weight;
  } else if (anim === 'roll') {
    const rock = Math.sin(theta);
    const pulse = 0.5 - 0.5 * Math.cos(theta);
    lift = 1.4 * pulse * weight;
    pitch = 9.5 * rock * weight;
    sway = 5.2 * Math.cos(theta) * weight;
    tail = 16 * Math.sin(2 * theta) * weight;
    pawHeight = (idx) => (2.4 + 1.4 * Math.max(0, Math.sin(theta + idx * 0.7))) * pulse * weight;
    pawForward = (idx) => (idx % 2 === 0 ? 1 : -1) * 2.8 * rock * weight;
  } else if (anim === 'splash') {
    lift = 1.35 * wave * weight;
    pitch = 3.2 * Math.sin(2 * theta) * weight;
    sway = 3.6 * Math.sin(2 * theta) * weight;
    pawForward = (idx) => {
      const q = (t - (profile.feet.find((f) => f.index === idx)?.at ?? 0) + 1) % 1;
      return 5.5 * Math.cos(2 * Math.PI * q) * weight;
    };
    pawHeight = (idx) => {
      const q = (t - (profile.feet.find((f) => f.index === idx)?.at ?? 0) + 1) % 1;
      return 2 * Math.sin(2 * Math.PI * q) * weight;
    };
  } else if (anim === 'flap' || anim === 'shake') {
    const fast = Math.sin(3 * theta);
    sway = (anim === 'flap' ? 4.0 : 3.4) * fast * weight;
    lift = 0.8 * Math.abs(fast) * weight;
    pitch = (anim === 'flap' ? -3.5 * Math.abs(fast) : 2.2 * Math.cos(3 * theta)) * weight;
    tail = 14 * fast * weight;
  } else if (anim === 'curl' || anim === 'lie' || anim === 'loaf' || anim === 'rest' || anim === 'hide') {
    const breathe = Math.sin(theta);
    const hide = anim === 'hide';
    scaleY = 1 - (hide ? 0.11 : 0.08) * weight;
    scaleX = 1 + (hide ? -0.05 : 0.04) * weight;
    lift = ((hide ? -2.2 : -1.8) + 0.35 * breathe) * weight;
    pitch = ((hide ? 4.5 : 1.0) + 0.9 * breathe) * weight;
    ears = (hide ? -12 : 4 * Math.sin(slow)) * weight;
    pawForward = (idx) => (idx >= 2 ? 1.8 : -1.5) * weight;
  } else if (anim === 'sit') {
    lift = (-0.8 + 0.25 * wave) * weight;
    pitch = -5.5 * weight;
    scaleY = 1 - 0.03 * weight;
    tail = 15 * Math.sin(slow) * weight;
    pawForward = (idx) => (idx < 2 ? 2.8 : 0) * weight;
  } else if (anim === 'stand') {
    scaleY = 1 + 0.06 * weight;
    scaleX = 1 - 0.03 * weight;
    lift = (1.0 + 0.3 * wave) * weight;
    pitch = -4.2 * weight;
    ears = (10 * Math.sin(slow) + 4 * wave) * weight;
  } else if (anim === 'wag') {
    lift = 0.45 * (0.5 - 0.5 * Math.cos(2 * theta)) * weight;
    pitch = -1.8 * weight;
    sway = 1.9 * wave * weight;
    tail = 24 * Math.sin(3 * theta) * weight;
  } else if (anim === 'sniff' || anim === 'nibble' || anim === 'peck') {
    const dip = 0.5 - 0.5 * Math.cos(2 * theta);
    pitch = (anim === 'peck' ? 7.2 : 5.2) * dip * weight;
    lift = -0.7 * dip * weight;
    sway = (duck ? 1.2 * wave : 0) * weight;
  } else if (anim === 'groom') {
    const cycle = Math.max(0, wave);
    pitch = 4.2 * cycle * weight;
    lift = -0.5 * cycle * weight;
    pawHeight = (idx) => (idx === 2 ? 2.8 * cycle * weight : 0);
    pawForward = (idx) => (idx === 2 ? 2.6 * cycle * weight : 0);
  } else if (anim === 'scratch') {
    const altA = Math.max(0, Math.sin(2 * theta));
    const altB = Math.max(0, -Math.sin(2 * theta));
    pitch = -2.8 * weight;
    pawHeight = (idx) => (idx === 2 ? 4.4 * altA : idx === 3 ? 4.4 * altB : 0) * weight;
    pawForward = (idx) => (idx === 2 ? 3.8 * altA : idx === 3 ? 3.8 * altB : 0) * weight;
    pawPitch = (idx) => (idx >= 2 ? 10 * (idx === 2 ? altA : altB) : 0) * weight;
  } else if (anim === 'nose' || anim === 'ears') {
    ears = (anim === 'ears' ? 21 : 11) * Math.sin(2 * theta) * weight;
    sway = 0.8 * wave * weight;
  } else {
    // perch / look 或其它静态观察类行为：稳定贴面，细微头耳尾节奏
    pitch = (-1.6 + 1.4 * Math.sin(slow)) * weight;
    sway = 1.2 * Math.sin(slow) * weight;
  }

  return {
    lift,
    pitch,
    tail,
    ears,
    sway,
    scaleX,
    scaleY,
    feet: profile.feet.map((foot) => ({
      index: foot.index,
      forward: pawForward(foot.index),
      height: pawHeight(foot.index),
      pitch: pawPitch(foot.index),
    })),
  };
}

/** 侧视躯干矩阵的枢轴（画布单位）：animalRig 画躯干、算肩 / 髋挂点，petLegReach 算落地 / 离地时的挂点，都是这一个点 */
const SIDE_TORSO_PIVOT = { x: 48, y: 72 } as const;

/** 侧视躯干矩阵：起伏（−lift）→ 俯仰 → 缩放，绕 SIDE_TORSO_PIVOT；rig 每帧和可达性计算共用，不写第二份 */
export function animalSideTorso(pose: AnimalPose): QuadrupedTorsoMatrix {
  return createQuadrupedTorsoMatrix(0, -pose.lift, pose.pitch, pose.scaleX, pose.scaleY, SIDE_TORSO_PIVOT.x, SIDE_TORSO_PIVOT.y);
}

/** solveQuadrupedLimbIK 的可达半径 = 2 × data-bone − 0.35（biomechanics.ts）：超过就把踝拉回圆内，爪会离地、会滑 */
const IK_REACH_SLACK = 0.35;
/** 落地 / 离地时踝到挂点的距离最多到可达半径的这一比例：留余量，腿不贴着钳制边伸直 */
export const PET_LEG_REACH_MARGIN = 0.95;

/** 单腿安全可达圆半径（画布单位）：在 IK maxReach（2·bone − IK_REACH_SLACK）内再留 PET_LEG_REACH_MARGIN 余量 */
export function petLegSafeRadius(boneLength: number): number {
  return PET_LEG_REACH_MARGIN * (2 * boneLength - IK_REACH_SLACK);
}

/**
 * 一只爪在侧视里的静止几何（画布单位）= animalRig 从 data-origin / data-socket / data-bone / data-ankle-off 读出的那几个数：
 * 爪心 (x, y)、躯干内的肩 / 髋挂点 (sx, sy)、单段骨长 bone、踝在爪心上方 ankleOff。
 */
export interface PetLegRest {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly sx: number;
  readonly sy: number;
  readonly bone: number;
  readonly ankleOff: number;
}

export interface PetLegReach {
  /** 按 data-paw：爪心贴地时离静止挂点垂线最远多远（画布单位）——行程半程的上限 */
  readonly half: readonly number[];
  /** 按 data-paw：这一档 profile 下每只爪支撑期行程的半程（画布单位）= distance × stance / 2 / PET_CANVAS_UNITS_PER_WORLD */
  readonly travel: readonly number[];
  /** 腿够得着的周期行程（世界单位）：profile 原来的 distance，够不着就取上限 */
  readonly distance: number;
  /** 原行程够得着就是传入的 profile 本身，否则是换成上限行程的副本（animals 表不改） */
  readonly profile: ContactProfile;
}

/**
 * 这只动物这一档步态，腿够得着的最大周期行程，以及每只爪的半程上限。
 *
 * 几何：animalRig 把爪的行程中点摆在肩 / 髋挂点的垂线下方（落地 sx + 半程、离地 sx − 半程，前后对称，腿能用到整个可达半径）。
 * 一个周期里只有落地和离地两个相位，爪心同时「在最前 / 最后」又「贴着地面」：支撑期是线性后退，摆动期抬着（离挂点更近），
 * 所以腿最长的时刻就是这两个相位。爪贴地时踝比挂点低 dy = y − ankleOff − socket.y（躯干的起伏、俯仰、缩放在这一相位把挂点带到的位置），
 * 可达半径 R 内水平方向还剩 √(R² − dy²)，再按落地在前 / 离地在后的方向扣掉挂点相对静止位置的横移（爪心绕静止的 sx 摆），就是半程上限 half。
 * 行程半程 = distance × stance / 2 / PET_CANVAS_UNITS_PER_WORLD ≤ half，反解出每只爪允许的 distance，取全部爪里最小的。
 *
 * 用在两处：游戏里 animalRig 把够得着的行程装进 state.profile（advance 下一步起按它推进相位、落脚印，步频相应提高，
 * 地面速度不变）；Lab / adapter 显式给了更大的 stride 时拿 half 夹住爪的摆幅，腿不被 IK 钳直。
 */
export function petLegReach(
  kind: PetKind,
  run: boolean,
  legs: readonly PetLegRest[],
  profile: ContactProfile = animals[kind][+run],
): PetLegReach {
  const half: number[] = [];
  const stance: number[] = [];
  let limit = Infinity;
  for (const leg of legs) {
    const foot = profile.feet.find((f) => f.index === leg.index);
    if (!foot) {
      half[leg.index] = Infinity;
      stance[leg.index] = 0;
      continue;
    }
    stance[leg.index] = foot.stance;
    const radius = petLegSafeRadius(leg.bone);
    let reach = Infinity;
    // 落地：爪心在最前 sx + 半程；离地：在最后 sx − 半程。挂点自己随躯干俯仰 / 缩放相对静止位置横移了 socket.x − sx，
    // 爪心是绕静止的 sx 摆的，所以这段横移要按方向从可达的横向余量里扣掉
    for (const [phase, dir] of [[foot.at, 1], [(foot.at + foot.stance) % 1, -1]] as const) {
      const torso = animalSideTorso(animalPose(kind, { kind: run ? 'run' : 'walk', phase, blend: 1, species: kind, profile }, 1));
      const socket = transformQuadrupedSocket(torso, leg.sx, leg.sy);
      const dy = leg.y - leg.ankleOff - socket.y;
      const dx = Math.sqrt(Math.max(0, radius * radius - dy * dy));
      reach = Math.min(reach, dx - dir * (leg.sx - socket.x));
    }
    half[leg.index] = reach;
    limit = Math.min(limit, (2 * reach * PET_CANVAS_UNITS_PER_WORLD) / foot.stance);
  }
  const distance = Math.min(profile.distance, limit);
  // 半程按实际在用的行程算（够不着时已经缩到上限）：rig 给正 / 背面景深缩放用的是它
  const travel = stance.map((s) => (distance * s) / (2 * PET_CANVAS_UNITS_PER_WORLD));
  return { half, travel, distance, profile: profile.distance <= limit ? profile : { ...profile, distance } };
}
