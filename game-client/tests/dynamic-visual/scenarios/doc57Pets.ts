/**
 * 57 号宠物矩阵（60 号 §6「猫/狗/兔/鸭」、57 号 §9 T15、TESTING.md §6.3.2 B.2）：
 * 猫 / 狗 / 兔 / 鸭 × 走 / 跑 × 下 / 上 / 左 / 右 = 32 个循环组合 × 32 相位 + 接缝帧 = 1056 个相位状态（1024 + 32 接缝），
 * 另鸭泳四向 × 32 相位 + 接缝 = 132。共 36 个 case，全部走 doc57.pet adapter（实验室固定相位，真实 solver + rig）。
 *
 * 参数里的连接表 / 骨表不是手抄的渲染器常量：readPetRigTable 把真实标记（renderPet4DirInner）挂起来读 data-origin /
 * data-socket / data-ankle-off，所以渲染器改了挂点，表跟着变；改了 pets.ts / animalRig.ts / animalSolver.ts / petSpecies.ts /
 * motionLab.ts（以及 actorGaitRig / actorMotion / biomechanics / worldActorNode 这些 adapter 真正调用的模块）就选中这些 case。
 *
 * 检测器的适用范围（不适用的写源码依据，不是放宽）：
 * - D01 连接 ≤ 0.5 画布单位：每只爪「上段腿根 ↔ 躯干挂点」「踝 ↔ 爪的踝挂点」；头颈、尾根、耳根、（鸭的）翼根「子段矩阵下 ↔ 父段矩阵下」；
 * - D06 刚性骨长：踝→爪（data-ankle-off，rig 把爪心平移到踝正下方，是唯一真正刚性的段），误差上限 = rig 原来的取整量子 / 骨长
 *   （见 PET_POSITION_QUANTUM；rig 现在把爪心和腿路径写到 0.001，实际误差远低于它）。腿本身是带限弯的二次贝塞尔（solveQuadrupedLimbIK 的 maxKneeBend 夹住膝，膝只是控制点，曲线
 *   不过它），data-bone 是可达半径的一半，不是渲染出的骨长：60 号 §5 D06「柔性部分独立形态约束，不套刚性」，所以腿不进 D06，
 *   由 D01（根与踝的连接）、D07（腿方向角连续）和测试里的可达半径核对（踝离挂点 ≤ 2 × bone − 0.35）覆盖；
 * - D05 支撑爪世界漂移 ≤ 1u（门禁，默认开）：侧视陆地 case 按名义行程重建世界坐标（根 = 步距 × 相位，ActorMotionController.advance
 *   的 phase += groundLen / distance；爪 = (svg − 画布脚点) / zoom + 根）后声明 D05——一只支撑爪在一段支撑窗内的累计世界漂移 > 1u
 *   就是滑步，TESTING.md §6.3.2 C「接地与脚步」：滑步即失败，57 号 T11 同。实验室固定相位本身是原地循环（motionLab.ts seek 分支
 *   travel = 0），但 solver 写出的支撑期行程（animalSolver.ts animalPose：distance × stance / PET_CANVAS_UNITS_PER_WORLD，爪以
 *   肩 / 髋挂点垂线为中点前后各半）和根的名义行程必须是同一个地面路程的两种单位，名义行程正是拿来比它们的；行程超出腿的可达半径时
 *   animalRig.useReachableProfile 把 petLegReach 缩短后的 distance 装进 state.profile（游戏里 advance 按它推进相位，步频提高），
 *   adapter 的名义行程也设成同一个数。实景 trace adapter 用真实行程再判一遍，两层不互相替代。
 *   正 / 背面把景深画成 y，接触读不出来；鸭泳没有地面支撑：这两种情况任何模式下都不声明 D05，理由逐条写在 notApplicable。
 *   显式 grounding: 'scene-lane' 只把侧视陆地 case 的 D05 退回「原地循环」的不适用口径，给实验室单独看别的检测器用——它给出的
 *   结果没有接地结论，不能当矩阵通过；
 * - D07 关节角相邻帧 ≤ 25°：实测最大 14.98°（兔快跳侧视的腿方向），翻转 / 索引错位都在 30° 以上；比框架默认的 35° 严；
 * - D08 接缝 ≤ 3°（55/56 的角接缝阈值）：角度全部从 transform 的 rotate 读。
 */
import { DUCK_SWIM_PROFILE, PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import type { ContactProfile } from '../../../src/core/scene/movement/motionProfile';
import type { PetKind } from '../../../src/core/types';
import type { BoneSpec, ConnectionSpec, CoordinationParameters, SupportWindowsParameters } from '../assertions/index.js';
import { D14_ID, D15_ID } from '../assertions/index.js';
import {
  PET_ADAPTER_ID,
  PET_ADAPTER_VERSION,
  PET_SPECIES,
  PET_SWIM_SPECIES,
  ankleId,
  legRootId,
  pawAttachId,
  pawId,
  petViewOf,
  readPetRigTable,
  socketId,
  supportFootId,
  type PetPawNodes,
} from '../adapters/pet.js';
import type { ScenarioDef } from '../core/registry.js';
import { PROTOCOL_VERSION, VISUAL_REVIEW_ASSERTION_ID, type CaseDef, type Facing, type FrameSample } from '../core/types.js';

export const PET_SCENARIO_ID = 'doc57.pets';
/**
 * 扩展矩阵的 scenario id：同一批物种 × 动作 × 朝向，但额外声明 D14 / D15。
 * 它是清单里独立的一份（自己的 case id / caseHash / runner），所以默认矩阵的 caseHash 一个不变、既有证据不失效；
 * 也不能和默认矩阵共用 case id——注册表和清单都要求 case id 全局唯一。
 */
export const PET_EXTENDED_SCENARIO_ID = 'doc57.pets.extended';
/**
 * 真实连续回放矩阵（57 号 §9 T15 / 60 号 §5 缺口行 37 / 38）：4 个代表 case 经动作实验室真实 rAF 回放逐帧采集，
 * 每案直到累计 3 个完整周期（cycle 递增），同时录 1× 与 0.25× 两段真实录像。它不是固定相位矩阵的替代：
 * 0/1 接缝由 36 案固定相位扩展矩阵判，连续 lane 负责真实时间推进、连续支撑窗 / 反相对 / 真实录像证据。
 */
export const PET_CONTINUOUS_SCENARIO_ID = 'doc57.pets.continuous';
export const PET_DOMAIN = 'pet';
export const PET_FACINGS: readonly Facing[] = ['down', 'up', 'left', 'right'];
/** 陆地步态（猫狗走 / 跑、兔慢 / 快跳、鸭走 / 快步）：solver 的 kind */
export const PET_LAND_GAITS: readonly ('walk' | 'run')[] = ['walk', 'run'];
export const PET_PHASES = 32;
/** 固定相位 + 接缝帧 */
export const PET_FRAMES_PER_CASE = PET_PHASES + 1;

/**
 * 改到它们就重跑这 36 个 case 的真实生产路径（相对仓库根）。animalRig 在 ui/scene 下（planner 的 SHARED_PRODUCTION_FILES 同路径）。
 */
export const PET_PRODUCTION_DEPENDENCIES: readonly string[] = [
  'game-client/src/renderers/actor/pets.ts',
  'game-client/src/ui/scene/actor/animalRig.ts',
  'game-client/src/core/scene/movement/animalSolver.ts',
  'game-client/src/core/scene/movement/petGaitFamilies.ts',
  'game-client/src/core/scene/movement/motionProfile.ts',
  'game-client/src/core/scene/actor/petSpecies.ts',
  'game-client/src/ui/scene/movement/motionLab.ts',
  'game-client/src/ui/scene/actor/actorGaitRig.ts',
  'game-client/src/core/scene/movement/actorMotion.ts',
  'game-client/src/core/scene/movement/biomechanics.ts',
  'game-client/src/ui/scene/actor/worldActorNode.ts',
  'game-client/tests/dynamic-visual/adapters/pet.ts',
  'game-client/tests/fakeSvg.ts',
];

/** D07：相邻帧（1/32 周期）任一关节角的最大变化（度） */
export const PET_MAX_DELTA_DEG = 25;
/** D08：0/1 接缝（55/56 的角接缝阈值，度） */
export const PET_MAX_SEAM_DEG = 3;
/**
 * D06 的误差上限用的取整量子：animalRig.ts 原来把所有位置按 round(v × 20) / 20 写（躯干 transform 现在仍是）。踝→爪只有 1.6–2.4
 * 画布单位长：一个量子就是它 2–3%，所以这段骨的 D06 上限取一个量子（0.05 / 骨长），不是默认的 1%——默认 1% 比渲染精度还小，
 * 量到的是浮点取整的边界噪声，不是骨拉长。支撑爪要钉在地上不滑（D05），爪心和腿路径现在写到 0.001（animalRig.ts fine），
 * 这一段骨的实际误差 ≤ 0.001，上限不动。
 */
export const PET_POSITION_QUANTUM = 0.05;

/**
 * D05 的口径：nominal-travel = 按名义行程重建世界坐标后声明（侧视陆地 case 的默认 = 门禁）；
 * scene-lane = 不声明（正 / 背面、鸭泳的默认，理由与行程无关；侧视陆地 case 上只能显式退回，见 buildDoc57PetsScenario）
 */
export type PetGrounding = 'scene-lane' | 'nominal-travel';

interface RigTable {
  readonly paws: readonly PetPawNodes[];
  readonly wingSides: readonly ('l' | 'r')[];
}

const tableCache = new Map<string, RigTable>();

/** 这个物种在这个朝向下 rig 会动的全部静止数据（挂真实标记读，按物种 + 朝向缓存） */
export function petRigTable(species: PetKind, facing: Facing): RigTable {
  const key = `${species}:${facing}`;
  let table = tableCache.get(key);
  if (!table) {
    table = readPetRigTable(species, facing);
    tableCache.set(key, table);
  }
  return table;
}

export const petCaseId = (species: PetKind, action: string, facing: Facing): string => `doc57.pet.${species}.${action}.${facing}`;
/** 扩展矩阵的 case id：默认 id + `.extended`（与默认矩阵一一对应，但全局唯一） */
export const petExtendedCaseId = (species: PetKind, action: string, facing: Facing): string => `${petCaseId(species, action, facing)}.extended`;

const isSide = (facing: Facing): boolean => facing === 'left' || facing === 'right';

/** 这个 case 适用的断言 id；不适用的连同理由记在 notApplicable */
export function petAssertionIds(
  facing: Facing,
  swimming: boolean,
  grounding: PetGrounding = 'scene-lane',
): { readonly ids: readonly string[]; readonly notApplicable: Readonly<Record<string, string>> } {
  const ids = ['D01_ConnectionCheck', 'D06_BoneLengthCheck', 'D07_MotionContinuityCheck', 'D08_CycleSeamCheck'];
  const notApplicable: Record<string, string> = {};
  if (swimming) {
    notApplicable.D05_GroundContactCheck = '鸭泳在水面：没有地面支撑爪，不画水中地印（54 号 §7 表「鸭 swim：无地面支撑」；animalSolver swim 分支）';
  } else if (!isSide(facing)) {
    notApplicable.D05_GroundContactCheck =
      '正 / 背面把步幅景深画成屏幕 y（animalRig.ts QUADRUPED_FRONT_BACK_DEPTH_SCALE，抬起量 ×0.3）：落地的爪在屏幕上照样前后动，实验室里分不出接触；世界漂移归实景 trace adapter';
  } else if (grounding === 'nominal-travel') {
    ids.push('D05_GroundContactCheck');
  } else {
    notApplicable.D05_GroundContactCheck =
      '显式退回（grounding: "scene-lane"）：实验室固定相位是原地循环（motionLab.ts seek 分支 travel = 0），这里不重建世界行程，本 case 没有接地结论；' +
      '侧视陆地 case 默认按名义行程重建并声明 D05（buildDoc57PetsScenario 的默认口径），世界里的支撑爪漂移另由 57 的实景 trace adapter 用真实行程判定';
  }
  ids.push(VISUAL_REVIEW_ASSERTION_ID);
  return { ids, notApplicable };
}

export function petConnections(table: RigTable): ConnectionSpec[] {
  const out: ConnectionSpec[] = [];
  for (const paw of table.paws) {
    out.push({ parentAnchorId: socketId(paw.index), childAnchorId: legRootId(paw.index) });
    out.push({ parentAnchorId: ankleId(paw.index), childAnchorId: pawAttachId(paw.index) });
  }
  out.push({ parentAnchorId: 'neck_torso', childAnchorId: 'neck_head' });
  out.push({ parentAnchorId: 'tail_root_torso', childAnchorId: 'tail_root_tail' });
  out.push({ parentAnchorId: 'ear_root_head', childAnchorId: 'ear_root_ear' });
  for (const side of table.wingSides) out.push({ parentAnchorId: `wing_root_${side}_torso`, childAnchorId: `wing_root_${side}_wing` });
  return out;
}

export function petBones(table: RigTable): BoneSpec[] {
  return table.paws.map((paw) => ({
    startAnchorId: ankleId(paw.index),
    endAnchorId: pawId(paw.index),
    restLength: paw.ankleOff,
    maxErrorRatio: PET_POSITION_QUANTUM / paw.ankleOff,
  }));
}

export function petAngleKeys(table: RigTable): string[] {
  return [
    'torso_pitch',
    'head_tilt',
    'tail',
    'ears',
    ...table.wingSides.map((side) => `wing_${side}`),
    ...table.paws.flatMap((paw) => [`leg_${paw.index}`, `paw_pitch_${paw.index}`]),
  ];
}

// ---------------------------------------------------------------------------
// D14 / D15（60 号 §5 缺口行 37 / 38）：可选的扩展检测器声明
//
// 默认矩阵不声明它们：`tests/unit/dynamicVisualPets.test.ts` 逐字钉死了默认 case 的 assertionIds（RED-bound 记录），
// 所以扩展只经 buildDoc57PetsScenario({ extendedDetectors: true }) / buildPetCase(..., extended = true) 打开。
// ---------------------------------------------------------------------------

/** 腿方向角的键名（adapters/pet.ts 的 observeFrame 写进 state.angles 的 leg_<i>） */
export const legAngleKey = (index: number): string => `leg_${index}`;

/** 同一带两只脚的落地相位差（周期比例）达到它，合同上才算反相对 */
export const PET_ANTIPHASE_MIN_PHASE_DELTA = 0.4;

/** 两个落地相位的循环距离（0..0.5） */
function phaseDelta(a: number, b: number): number {
  const d = Math.abs(a - b) % 1;
  return d > 0.5 ? 1 - d : d;
}

/**
 * D14 的反相对：从步态档案读合同，不是从渲染结果反推。
 * `PET_FAMILIES_V2_PROFILES[物种][走/跑].feet[].at` 是每只脚的落地相位；同一带的两只脚（index 0/1 = 前带，2/3 = 后带；鸭只有 0/1）
 * 落地相位差 ≈ 半个周期 → 两只腿的摆动方向应当反相。
 * 猫狗奔跑及兔跳同带爪相继落地，不做反相要求。鸭泳的两腿划水按独立水中档案的 foot.at 判断。
 */
export function petAntiPhasePairs(profile: ContactProfile, table: RigTable): { a: string; b: string }[] {
  const known = new Set(table.paws.map((paw) => paw.index));
  const byIndex = new Map(profile.feet.map((foot) => [foot.index, foot] as const));
  const girdles: readonly (readonly [number, number])[] = known.has(2) ? [[0, 1], [2, 3]] : [[0, 1]];
  const out: { a: string; b: string }[] = [];
  for (const [i, j] of girdles) {
    const fi = byIndex.get(i);
    const fj = byIndex.get(j);
    if (!fi || !fj || !known.has(i) || !known.has(j)) continue;
    if (phaseDelta(fi.at, fj.at) >= PET_ANTIPHASE_MIN_PHASE_DELTA) out.push({ a: legAngleKey(i), b: legAngleKey(j) });
  }
  return out;
}

/** D15 的参数：每只爪一个世界坐标锚点（与 D05 的 supportFootAnchorIds 同一组），阈值用检测器默认（每窗漂移 ≤ 1u、每只脚至少一个窗） */
export function petSupportWindows(table: RigTable): SupportWindowsParameters {
  return { footAnchorIds: table.paws.map((paw) => supportFootId(paw.index)) };
}

export interface PetExtendedAssertions {
  readonly ids: readonly string[];
  readonly notApplicable: Readonly<Record<string, string>>;
  readonly coordination?: CoordinationParameters;
  readonly supportWindows?: SupportWindowsParameters;
}

/**
 * 这个 case 适用的扩展检测器（D14 协调 / D15 支撑窗结构）。不适用的一律写源码依据，不放宽阈值：
 * - D14 只在侧视声明：`animalRig.ts` 的非侧视分支不用步幅前向（`targetPawX = p.x + pose.sway * 0.35`），
 *   腿方向角里没有前后摆动，反相位读不出来（量出来会是「太平」的 BLOCKED，不是结论）；
 * - D14 还要档案里真有同带反相对（petAntiPhasePairs）；没有就是合同上不反相（猫狗跑、兔跳），不声明；
 * - D15 只在「读得到接触 + 按名义行程重建了世界坐标」的 case 声明，与 D05 同一个适用面：泳姿没有地面支撑、
 *   正 / 背面把景深画成屏幕 y 读不出接触、显式 scene-lane 退回的 case 没有接地结论。
 */
export function petExtendedAssertions(
  species: PetKind,
  action: 'walk' | 'run' | 'swim',
  facing: Facing,
  grounding: PetGrounding,
  table: RigTable,
): PetExtendedAssertions {
  const swimming = action === 'swim';
  const ids: string[] = [];
  const notApplicable: Record<string, string> = {};
  let coordination: CoordinationParameters | undefined;
  let supportWindows: SupportWindowsParameters | undefined;

  const profile = swimming ? DUCK_SWIM_PROFILE : PET_FAMILIES_V2_PROFILES[species][+(action === 'run')];
  const pairs = petAntiPhasePairs(profile, table);
  if (!isSide(facing)) {
    notApplicable[D14_ID] =
      '正 / 背面读不到腿的真实摆动方向：animalRig.ts 的非侧视分支不用步幅前向（targetPawX = p.x + pose.sway * 0.35），' +
      '腿方向角不含前后摆动，反相位无从测量';
  } else if (pairs.length === 0) {
    notApplicable[D14_ID] =
      `步态档案里没有同带反相对：${profileName(species, action)}.feet 的落地相位 at = ` +
      `${profile.feet.map((f) => `${f.index}:${f.at}`).join(' / ')}，同带相位差不足 ${PET_ANTIPHASE_MIN_PHASE_DELTA} 周期，` +
      '合同上这两只脚就不是反相摆动；单段腿（无肩-肘-腕三级）也没有滞后链可声明';
  } else {
    ids.push(D14_ID);
    coordination = { antiPhase: pairs };
  }

  if (swimming) {
    notApplicable[D15_ID] =
      '鸭泳在水面：没有地面支撑爪，接触探针只喂水面、不产生 supportFootIds（54 号 §7 表「鸭 swim：无地面支撑」；animalSolver swim 分支）';
  } else if (!isSide(facing)) {
    notApplicable[D15_ID] =
      '正 / 背面把步幅景深画成屏幕 y（animalRig.ts QUADRUPED_FRONT_BACK_DEPTH_SCALE，抬起量 ×0.3）：落地的爪在屏幕上照样前后动，接触读不出来，没有支撑窗可测';
  } else if (grounding !== 'nominal-travel') {
    notApplicable[D15_ID] =
      '显式退回（grounding: "scene-lane"）：实验室固定相位是原地循环（motionLab.ts seek 分支 travel = 0），这里不重建世界行程，本 case 没有支撑窗结论';
  } else {
    ids.push(D15_ID);
    supportWindows = petSupportWindows(table);
  }

  return { ids, notApplicable, ...(coordination ? { coordination } : {}), ...(supportWindows ? { supportWindows } : {}) };
}

function profileName(species: PetKind, action: 'walk' | 'run' | 'swim') {
  return action === 'swim' ? 'DUCK_SWIM_PROFILE' : `PET_FAMILIES_V2_PROFILES.${species}[${+(action === 'run')}]`;
}

/**
 * 一条 case：物种 × 动作（walk / run / swim）× 朝向，32 相位 + 接缝。
 * extended = true 时额外声明 D14 / D15（默认 false：默认矩阵的 assertionIds 被 dynamicVisualPets.test.ts 逐字钉住）。
 */
export function buildPetCase(
  species: PetKind,
  action: 'walk' | 'run' | 'swim',
  facing: Facing,
  seed: number,
  grounding: PetGrounding = 'scene-lane',
  extended = false,
): CaseDef {
  const swimming = action === 'swim';
  const table = petRigTable(species, facing);
  const base = petAssertionIds(facing, swimming, grounding);
  const extra = extended ? petExtendedAssertions(species, action, facing, grounding, table) : null;
  // D12 视觉审阅永远排最后（registry / runner 按「最后一个是 REVIEW」核对）
  const ids = extra && extra.ids.length > 0 ? [...base.ids.slice(0, -1), ...extra.ids, base.ids[base.ids.length - 1]!] : base.ids;
  const notApplicable = extra ? { ...base.notApplicable, ...extra.notApplicable } : base.notApplicable;
  return {
    id: extended ? petExtendedCaseId(species, action, facing) : petCaseId(species, action, facing),
    subject: { kind: 'animal', id: species, profile: action, geometryKey: 'pet-art-100-jointedfeet-v1', tags: [species, 'motion-lab'] },
    actionId: action,
    view: petViewOf(facing),
    timeline: { kind: 'cycle', phases: PET_PHASES, minFrames: PET_FRAMES_PER_CASE, seamCheck: true, sampleMode: 'fixed-phase' },
    seed,
    adapterId: PET_ADAPTER_ID,
    dependencies: PET_PRODUCTION_DEPENDENCIES,
    assertionIds: ids,
    parameters: {
      species,
      action,
      gait: swimming ? 'walk' : action,
      swimming,
      grounding,
      connections: petConnections(table),
      bones: petBones(table),
      supportFootAnchorIds: table.paws.map((paw) => supportFootId(paw.index)),
      angleKeys: petAngleKeys(table),
      maxDeltaDeg: PET_MAX_DELTA_DEG,
      maxSeamDeg: PET_MAX_SEAM_DEG,
      contactObservable: !swimming && isSide(facing),
      notApplicable,
      ...(extra?.coordination ? { coordination: extra.coordination } : {}),
      ...(extra?.supportWindows ? { supportWindows: extra.supportWindows } : {}),
      pawCount: table.paws.length,
      source: {
        profile: profileName(species, action),
        labPreset: '56（motionLab resetControls 默认档，速度 100%）',
        phaseStates: PET_FRAMES_PER_CASE,
      },
    },
  };
}

/**
 * 整份矩阵：陆地 物种数 × 2 × 4 + 会游泳的物种（目录：鸭）四向 = 36 个 case。
 * seed = 570000 + 物种在目录里的序号 × 1000 + 动作序号（走 0 / 跑 100 / 泳 200）+ 朝向序号：目录末尾追加新物种不改老 case 的 seed；
 * 重排目录会改 seed（seed 是 case 定义的一部分，caseHash 跟着变、旧证据失效——这是对的）。
 *
 * D05 的默认口径：侧视（左 / 右）陆地 case 用 nominal-travel——按名义行程重建世界坐标并声明 D05，支撑爪滑步（累计漂移 > 1u）
 * 即 FAIL；正 / 背面、鸭泳任何口径下都不声明 D05，理由在 parameters.notApplicable。opts.grounding 是显式覆盖（也只作用在侧视陆地
 * case 上）：'scene-lane' 把它们的 D05 退回不适用口径，结果没有接地结论，不能当矩阵通过。
 *
 * opts.extendedDetectors = true 时额外声明 D14（协调）/ D15（每脚每窗支撑结构），适用面与理由见 petExtendedAssertions；
 * 默认不声明（默认矩阵的 assertionIds 被 dynamicVisualPets.test.ts 逐字钉住）。
 */
export function buildDoc57PetsScenario(opts: { readonly grounding?: PetGrounding; readonly extendedDetectors?: boolean } = {}): ScenarioDef {
  const override = opts.grounding;
  const extended = opts.extendedDetectors === true;
  const groundingOf = (action: 'walk' | 'run' | 'swim', facing: Facing): PetGrounding =>
    override ?? (action !== 'swim' && isSide(facing) ? 'nominal-travel' : 'scene-lane');
  const cases: CaseDef[] = [];
  PET_SPECIES.forEach((species, si) => {
    PET_LAND_GAITS.forEach((gait) => {
      PET_FACINGS.forEach((facing, fi) => {
        cases.push(buildPetCase(species, gait, facing, 570_000 + si * 1000 + (gait === 'run' ? 100 : 0) + fi, groundingOf(gait, facing), extended));
      });
    });
    if (PET_SWIM_SPECIES.includes(species)) {
      PET_FACINGS.forEach((facing, fi) => {
        cases.push(buildPetCase(species, 'swim', facing, 570_000 + si * 1000 + 200 + fi, groundingOf('swim', facing), extended));
      });
    }
  });
  return {
    id: extended ? PET_EXTENDED_SCENARIO_ID : PET_SCENARIO_ID,
    domain: PET_DOMAIN,
    dependencies: ['game-client/tests/dynamic-visual/scenarios/doc57Pets.ts'],
    cases,
  };
}

// ---------------------------------------------------------------------------
// 真实连续回放矩阵（doc57.pets.continuous）
//
// 4 个 case 覆盖：侧视陆地走（猫）、侧视陆地跑（狗）、鸭泳（水）、正 / 背面陆地（兔）；
// 浏览器 lane 用 LabPetPageAdapter 在动作实验室真实 rAF 回放里逐帧采集（连续帧间隔是真实回放窗口，不是固定 1/32 相位）。
// ---------------------------------------------------------------------------

/** 连续 lane 的浏览器 adapter id（与 tests/e2e/domains/labPetAdapter.ts 的 LAB_PET_ADAPTER_ID 同一个 id） */
export const PET_CONTINUOUS_ADAPTER_ID = 'lab.pet';
/** D07 连续采样的相邻帧间隔是真实回放窗口（默认 100ms × 0.25 = 25ms 运动），角度变化按周期内可能值放宽到 60°（同基线连续规格） */
export const PET_CONTINUOUS_MAX_DELTA_DEG = 60;
export const PET_CONTINUOUS_FRAME_RATE = 60 as const;
export const PET_CONTINUOUS_CYCLES = 3;

export interface PetContinuousSpec {
  readonly species: PetKind;
  readonly action: 'walk' | 'run' | 'swim';
  readonly facing: Facing;
  readonly seed: number;
}

/** 连续回放覆盖的 4 个代表 case：不同物种、不同动作（走 / 跑 / 泳）、不同朝向（侧 / 正） */
export const PET_CONTINUOUS_CASES: readonly PetContinuousSpec[] = [
  { species: 'cat', action: 'walk', facing: 'right', seed: 580_100 },
  { species: 'dog', action: 'run', facing: 'left', seed: 580_200 },
  { species: 'duck', action: 'swim', facing: 'right', seed: 580_300 },
  { species: 'rabbit', action: 'walk', facing: 'down', seed: 580_400 },
];

export const petContinuousCaseId = (species: PetKind, action: string, facing: Facing): string =>
  `${petCaseId(species, action, facing)}.continuous`;

/**
 * 连续 lane 不声明的检测器与源码依据（新场景必须逐个写清，不能静默缺席）：
 * D05 / D14 / D15 的适用面由 petAssertionIds / petExtendedAssertions 按朝向 / 泳姿决定，这里只补与采样方式 / 宠物主体无关的那些。
 */
const PET_CONTINUOUS_NOT_APPLICABLE: Readonly<Record<string, string>> = {
  D02_AttachmentCheck: '宠物连续 lane 没有手持物：锚点只有爪 / 腿 / 头尾耳翼（adapters/pet.ts 与 motionLab.ts 的 petObservation）',
  D03_TrajectoryCheck:
    '连续回放是动作实验室里的原地循环（motionLab 实时回放只推进步态相位，不移动世界根）：没有真实根位移轨迹；世界里的实际路径归 doc57.trace 场景',
  D04_CollisionCheck: '实验室回放不跑碰撞（没有障碍、没有穿透数据）：碰撞归 doc57.trace 场景',
  D08_CycleSeamCheck:
    '连续采样帧间隔是真实回放窗口，不是固定 1/32 相位：0/1 接缝由固定相位扩展矩阵 doc57.pets.extended 的 D08 判定（seamCheck: false）；这里不拿连续帧冒充接缝',
  D09_OcclusionCheck: '宠物锚点不带分层 zIndex / 像素遮挡证据（遮挡归服饰分层通道）',
  D10_SpeedSyncCheck:
    '连续 lane 的帧时序由 frameTiming 如实记录，但 D10 的速度同步口径（脚印 / 位移速度对照）只在 doc57.trace 的 cruise 窗口声明；这里不把回放窗口当游戏速度合同',
  D11_StateTransitionCheck: '循环回放不产生 start / arrive 等状态机事件（motionLab 不产生状态迁移）',
  D13_GarmentAttachmentCheck: '宠物没有服饰',
};

/**
 * 一条连续回放 case：真实 rAF 回放 3 个周期、录 1× 与 0.25× 两段真实录像；D01 / D06 / D07 + 适用的 D05 / D14 / D15 + D12。
 * notApplicable 覆盖全部 15 个检测器里没声明的那些（含按朝向 / 泳姿不适用者），理由写源码依据。
 */
export function buildPetContinuousCase(spec: PetContinuousSpec): CaseDef {
  const { species, action, facing, seed } = spec;
  const swimming = action === 'swim';
  const table = petRigTable(species, facing);
  const grounding: PetGrounding = action !== 'swim' && isSide(facing) ? 'nominal-travel' : 'scene-lane';
  const base = petAssertionIds(facing, swimming, grounding);
  const extra = petExtendedAssertions(species, action, facing, grounding, table);
  // 固定相位的 0/1 接缝断言在连续 lane 不声明（由扩展矩阵判）；D12 视觉审阅永远排最后
  const baseIds = base.ids.filter((id) => id !== 'D08_CycleSeamCheck');
  const reviewId = baseIds[baseIds.length - 1]!;
  const ids = [...baseIds.slice(0, -1), ...extra.ids, reviewId];
  const notApplicable: Record<string, string> = {
    ...base.notApplicable,
    ...extra.notApplicable,
    ...PET_CONTINUOUS_NOT_APPLICABLE,
  };
  // 防御：没声明的检测器必须都有不适用理由，不能因为新增检测器悄悄漏掉（审计也会红）
  for (const id of ALL_DETECTOR_IDS) {
    if (!ids.includes(id) && typeof notApplicable[id] !== 'string') {
      throw new Error(`doc57.pets.continuous: ${id} is neither declared nor marked notApplicable for ${species}.${action}.${facing}`);
    }
  }
  return {
    id: petContinuousCaseId(species, action, facing),
    subject: { kind: 'animal', id: species, profile: action, geometryKey: 'pet-art-100-jointedfeet-v1', tags: [species, 'motion-lab', 'continuous'] },
    actionId: action,
    view: petViewOf(facing),
    timeline: {
      kind: 'cycle',
      cycles: PET_CONTINUOUS_CYCLES,
      speeds: [1, 0.25],
      minFrames: 1,
      seamCheck: false,
      sampleMode: 'continuous',
      frameRate: PET_CONTINUOUS_FRAME_RATE,
    },
    seed,
    adapterId: PET_CONTINUOUS_ADAPTER_ID,
    dependencies: PET_PRODUCTION_DEPENDENCIES,
    assertionIds: ids,
    parameters: {
      species,
      action,
      gait: swimming ? 'walk' : action,
      swimming,
      grounding,
      continuous: true,
      connections: petConnections(table),
      bones: petBones(table),
      supportFootAnchorIds: table.paws.map((paw) => supportFootId(paw.index)),
      angleKeys: petAngleKeys(table),
      maxDeltaDeg: PET_CONTINUOUS_MAX_DELTA_DEG,
      maxSeamDeg: PET_MAX_SEAM_DEG,
      contactObservable: !swimming && isSide(facing),
      notApplicable,
      ...(extra.coordination ? { coordination: extra.coordination } : {}),
      ...(extra.supportWindows ? { supportWindows: extra.supportWindows } : {}),
      pawCount: table.paws.length,
      source: {
        profile: profileName(species, action),
        labPreset: '56（motionLab resetControls 默认档，速度 100%）',
        sampleMode: 'continuous',
        cycles: PET_CONTINUOUS_CYCLES,
        frameRate: PET_CONTINUOUS_FRAME_RATE,
        speeds: [1, 0.25],
        playbackSpeedOfSampling: 0.25,
      },
    },
  };
}

const ALL_DETECTOR_IDS = [
  'D01_ConnectionCheck',
  'D02_AttachmentCheck',
  'D03_TrajectoryCheck',
  'D04_CollisionCheck',
  'D05_GroundContactCheck',
  'D06_BoneLengthCheck',
  'D07_MotionContinuityCheck',
  'D08_CycleSeamCheck',
  'D09_OcclusionCheck',
  'D10_SpeedSyncCheck',
  'D11_StateTransitionCheck',
  'D12_VisualReviewCheck',
  D14_ID,
  D15_ID,
  'D13_GarmentAttachmentCheck',
] as const;

export function buildDoc57PetContinuousScenario(): ScenarioDef {
  return {
    id: PET_CONTINUOUS_SCENARIO_ID,
    domain: PET_DOMAIN,
    dependencies: [
      'game-client/tests/dynamic-visual/scenarios/doc57Pets.ts',
      'game-client/tests/e2e/domains/labPetAdapter.ts',
      'game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts',
    ],
    cases: PET_CONTINUOUS_CASES.map(buildPetContinuousCase),
  };
}

/** 矩阵的形态（测试核对数量用）：陆地 物种数 × 2 × 4，鸭泳 1 × 4 */
export const PET_MATRIX_COUNTS = {
  landCases: PET_SPECIES.length * PET_LAND_GAITS.length * PET_FACINGS.length,
  swimCases: PET_SWIM_SPECIES.length * PET_FACINGS.length,
  landPhaseStates: PET_SPECIES.length * PET_LAND_GAITS.length * PET_FACINGS.length * PET_FRAMES_PER_CASE,
  swimPhaseStates: PET_SWIM_SPECIES.length * PET_FACINGS.length * PET_FRAMES_PER_CASE,
} as const;

// ---------------------------------------------------------------------------
// 真实夹具 fixtures/doc57-pets.json 的格式与重录
// ---------------------------------------------------------------------------

/** 夹具里每个 case 录的帧（相位序号） */
export const PET_FIXTURE_FRAMES = [0, 8, 16, 24, 32] as const;
/** 夹具录的 4 个 case：侧视陆地（接地门禁）、鸭泳、兔快跳侧视、正 / 背面 */
export const PET_FIXTURE_CASES = [
  petCaseId('cat', 'walk', 'right'),
  petCaseId('duck', 'swim', 'down'),
  petCaseId('rabbit', 'run', 'left'),
  petCaseId('dog', 'walk', 'up'),
] as const;
/** 夹具数值保留的小数位（dynamicVisualPets.test.ts 按 1e-3 比较） */
export const PET_FIXTURE_DECIMALS = 4;

const fixtureNumber = (v: number): number => {
  const r = Number(v.toFixed(PET_FIXTURE_DECIMALS));
  return Object.is(r, -0) ? 0 : r;
};

/** 一个 case 的夹具条目（每个帧：相位、锚点 [x, y, 空间]、关节角、撑地的爪） */
function petFixtureCase(report: { readonly caseHash: string; readonly frames: readonly FrameSample[] }): string {
  const frames: Record<string, string> = {};
  for (const i of PET_FIXTURE_FRAMES) {
    const f = report.frames[i];
    if (!f) throw new Error(`doc57.pets fixture: frame ${i} missing (got ${report.frames.length} frames)`);
    const anchors: Record<string, string> = {};
    for (const a of f.anchors) anchors[a.id] = JSON.stringify([fixtureNumber(a.p.x), fixtureNumber(a.p.y), a.p.space]);
    const angles: Record<string, number> = {};
    for (const [key, value] of Object.entries(f.state.angles as Record<string, number>)) angles[key] = fixtureNumber(value);
    frames[String(i)] =
      `{"phase":${JSON.stringify(fixtureNumber(f.phase ?? i / PET_PHASES))},"anchors":{${Object.entries(anchors).map(([id, v]) => `${JSON.stringify(id)}:${v}`).join(',')}}` +
      `,"angles":${JSON.stringify(angles)},"groundedFeet":${JSON.stringify((f.state.groundedFeet as readonly string[] | undefined) ?? null)}}`;
  }
  return `{"caseHash":${JSON.stringify(report.caseHash)},"frameCount":${report.frames.length},"frames":{${Object.entries(frames).map(([i, v]) => `${JSON.stringify(i)}:${v}`).join(',')}}}`;
}

/**
 * 把跑完的 case 写成夹具文本——与 fixtures/doc57-pets.json 现有的排版逐字节同一种写法：顶层键 1 空格缩进，frames 一行，每个 case 一行。
 * 重录开关（opt-in）：`UPDATE_DOC57_PET_FIXTURE=1 npx vitest run tests/unit/doc54Motion.test.ts`——那里的「重录 doc57-pets.json」用例
 * 默认跳过，开关打开时按 PET_FIXTURE_CASES 跑真实 rig 并覆盖夹具。dynamicVisualPets.test.ts 的夹具用例只读不写（它是滑步门禁的
 * RED 记录，不改）；rig / solver 改了、录下的帧跟着变时才重录，重录后的夹具仍要过那个用例的逐项核对。
 */
export function serializePetFixture(
  reports: ReadonlyArray<{ readonly id: string; readonly caseHash: string; readonly frames: readonly FrameSample[] }>,
): string {
  const byId = new Map(reports.map((r) => [r.id, r] as const));
  const lines = PET_FIXTURE_CASES.map((id) => {
    const report = byId.get(id);
    if (!report) throw new Error(`doc57.pets fixture: case ${id} was not run`);
    return `  ${JSON.stringify(id)}: ${petFixtureCase(report)}`;
  });
  return (
    `{\n "protocolVersion": ${JSON.stringify(PROTOCOL_VERSION)},\n "adapter": ${JSON.stringify(`${PET_ADAPTER_ID}@${PET_ADAPTER_VERSION}`)},\n` +
    ` "frames": [${[...PET_FIXTURE_FRAMES].join(',')}],\n "cases": {\n${lines.join(',\n')}\n }\n}\n`
  );
}
