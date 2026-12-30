import type { FacingDir } from '../../../core/types';
import { installReachablePetProfile, petMotionProfile, type ActorGaitState, type ContactProfile } from '../../../core/scene/movement/actorMotion';
import { PET_CANVAS_UNITS_PER_WORLD } from '../../../core/scene/actor/petSpecies';
import { animalBobScale, animalPose, animalSideTorso, petLegReach, petLegSafeRadius, type PetLegReach, type PetLegRest } from '../../../core/scene/movement/animalSolver';
import {
  QUADRUPED_FRONT_BACK_DEPTH_SCALE,
  QUADRUPED_FRONT_BACK_LIFT_SCALE,
  PERSPECTIVE_Y_SCALE,
  createQuadrupedTorsoMatrix,
  solveQuadrupedLimbIK,
  transformQuadrupedSocket,
} from '../../../core/scene/movement/biomechanics';

const pos = (v: number) => Math.round(v * 20) / 20;
/**
 * 爪心 / 腿路径端点的写入精度（0.001 画布单位）。支撑期爪在世界里必须钉住不动：0.05 的量子（≈ 0.027 世界单位）
 * 逐帧累加，一段 20 帧的支撑里能凑出近 1 世界单位的「漂移」，比滑步门限只差一点；写细了才是真的不动。
 */
const fine = (v: number) => Math.round(v * 1000) / 1000;
const angle = (v: number) => Math.round(v * 10) / 10;
/** 正 / 背面：爪往前 / 往后画成屏幕纵向位移时，离挂点最近的那一瞬腿至少还留这么长（画布单位），不缩成一个点 */
const FRONT_BACK_LEG_ROOM = 2.2;

/**
 * 游戏里宠物没有自己的 profile：FootprintLayer 的控制器按 animals 表的原始行程推进相位、落脚印。哪一档腿够不着这么长的行程，
 * rig 就把够得着的行程装进 state.profile——advance 下一步起按它推进相位和落印，步频提高、地面速度不变；这里的支撑期行程
 * 读的也是 state.profile，所以爪的行程、根的行程、脚印落点始终是同一个数。外层显式设了 profile（Lab 的滑块、doc57.pet adapter）
 * 就不碰，只拿半程上限夹爪的摆幅。鸭泳没有地面支撑、按 animals 表原来的周期游，不装（装过的撤掉）。
 */
function useReachableProfile(
  state: ActorGaitState,
  cache: WeakMap<ContactProfile, PetLegReach>,
  legs: readonly PetLegRest[] | null,
): PetLegReach | null {
  if (!legs || !state.species) return null;
  const run = state.kind === 'run';
  const base = petMotionProfile(state.species, state, true);
  let reach = cache.get(base);
  if (!reach) {
    reach = petLegReach(state.species, run, legs, base, state.petSolver);
    cache.set(base, reach);
  }
  installReachablePetProfile(state, base, reach.profile);
  return reach;
}

function attrSlot(el: Element | null, attr: string) {
  if (!el) return () => {};
  const rest = el.getAttribute(attr);
  let last = rest;
  return (value: string | null) => {
    const next = value ?? rest;
    if (last === next) return;
    if (next === null) el.removeAttribute(attr);
    else el.setAttribute(attr, next);
    last = next;
  };
}

function setRigPartActive(el: Element, active: boolean): void {
  const style = (el as HTMLElement | SVGElement).style;
  if (!style) return;
  if (active) {
    style.transformBox = 'view-box';
    style.transformOrigin = '0px 0px';
    style.animation = 'none';
  } else {
    style.transformBox = '';
    style.transformOrigin = '';
    style.animation = '';
  }
}

function bind(root: Element) {
  const paws = Array.from(root.querySelectorAll('[data-paw]'), (el) => {
    const [x, y] = el.getAttribute('data-origin')!.split(',').map(Number);
    const [sx, sy] = (el.getAttribute('data-socket') ?? `${x},${y - 14}`).split(',').map(Number);
    const bone = Number(el.getAttribute('data-bone') ?? 11);
    const ankleOff = Number(el.getAttribute('data-ankle-off') ?? 2.2);
    const [rawBendSign, rawMaxBend] = (el.getAttribute('data-bend') ?? '1,1.8').split(',').map(Number);
    const bendSign: 1 | -1 = rawBendSign < 0 ? -1 : 1;
    const maxBend = Number.isFinite(rawMaxBend) ? rawMaxBend : 1.8;
    const bridgeDy = Number(el.getAttribute('data-bridge-dy') ?? 2.6);
    const outline = el.querySelector('.pet-leg-outline');
    const fill = el.querySelector('.pet-leg-fill');
    const pawWrap = el.querySelector('.pet-paw-wrap') ?? el.children[1] ?? null;
    const ankleJoin = el.querySelector('.pet-ankle-join');
    return {
      x,
      y,
      sx,
      sy,
      bone,
      ankleOff,
      bendSign,
      maxBend,
      bridgeDy,
      index: Number(el.getAttribute('data-paw')),
      outlineD: attrSlot(outline, 'd'),
      fillD: attrSlot(fill, 'd'),
      pawTf: attrSlot(pawWrap, 'transform'),
      ankleCx: attrSlot(ankleJoin, 'cx'),
      ankleCy: attrSlot(ankleJoin, 'cy'),
    };
  });
  const parts = Array.from(
    root.querySelectorAll('.pet-head,.pet-ears,.pet-tail,.pet-wing,.pet-torso,.pet-chest,.pet-belly,.pet-feet,.pet-foot'),
    (el) => ({
      el,
      write: attrSlot(el, 'transform'),
      classes: el.classList,
    }),
  );
  return { paws, parts, submerge: 0, lastTime: undefined as number | undefined };
}

/** 与控制器共用秒时钟，暂停/慢放时水线也暂停/慢放。换向时保留水深，卸载与切回旧算法则归零。 */
function submergeOf(view: ReturnType<typeof bind>, state: ActorGaitState, target: number): number {
  if (state.species !== 'duck' || state.petSolver !== 'families-v2') {
    view.submerge = 0;
    view.lastTime = undefined;
    return 0;
  }
  const now = state.time ?? 0;
  const dt = Math.max(0, now - (view.lastTime ?? now));
  view.lastTime = now;
  view.submerge += (target - view.submerge) * -Math.expm1(-dt / .09);
  return view.submerge;
}

function resetView(view: ReturnType<typeof bind>): void {
  view.submerge = 0;
  view.lastTime = undefined;
  for (const part of view.parts) {
    part.write(null);
    setRigPartActive(part.el, false);
  }
  for (const p of view.paws) {
    p.outlineD(null);
    p.fillD(null);
    p.pawTf(null);
    p.ankleCx(null);
    p.ankleCy(null);
  }
}

export function bindAnimalRig(root: Element) {
  const views = ['front', 'side', 'back']
    .map((v) => root.querySelector('.pet-view-' + v + '[data-pose="upright"]'))
    .map((el) => el && bind(el));
  if (!views.some(Boolean)) return null;
  // 只有侧视把行程画成水平位移，腿够不够得着按它的腿算（正 / 背面把行程画成景深，另有缩放）；没有侧视就不装 profile
  const sideLegs = views[1]?.paws ?? null;
  const reachCache = new WeakMap<ContactProfile, PetLegReach>();
  const familyCache = new WeakMap<ContactProfile, PetLegReach>();
  let active: ReturnType<typeof bind> | null = null;
  const hostEl = typeof root.closest === 'function' ? root.closest('.room-pet') : null;

  return (state: ActorGaitState | null, facing: FacingDir, weight: number) => {
    const side = facing === 'left' || facing === 'right';
    const next = state?.species && weight > 0.002 ? views[side ? 1 : facing === 'up' ? 2 : 0] : null;
    hostEl?.classList?.toggle?.('is-rig-active', Boolean(next));
    if (active && active !== next) {
      if (next) {
        next.submerge = active.submerge;
        next.lastTime = active.lastTime;
      }
      resetView(active);
    }
    if (next && active !== next) for (const part of next.parts) setRigPartActive(part.el, true);
    active = next;
    if (!state?.species) return;
    const species = state.species;
    // 先于姿态：装进去的 profile 这一步 animalPose 就读（权重为 0 的帧也要装，advance 下一帧才按它推进相位）
    const family = state.petSolver === 'families-v2';
    const swimming = state.swimming && (!family || species === 'duck');
    const reach = useReachableProfile(state, family ? familyCache : reachCache, sideLegs);
    if (!next) return;
    const pose = animalPose(species, state, weight);
    pose.lift -= submergeOf(next, state, pose.waterSubmergeY ?? 0);
    const torsoMat = side
      ? animalSideTorso(pose)
      : createQuadrupedTorsoMatrix(
          pose.sway,
          -pose.lift,
          pose.rollDeg === undefined ? pose.pitch * .4 : pose.rollDeg + pose.pitch * .25,
          pose.scaleX,
          pose.scaleY,
          50,
          facing === 'up' ? 74 : 76,
        );
    const torsoTf = `translate(${pos(torsoMat.pivotX + torsoMat.tx)} ${pos(torsoMat.pivotY + torsoMat.ty)}) rotate(${angle(torsoMat.pitchDeg)}) scale(${torsoMat.scaleX.toFixed(3)} ${torsoMat.scaleY.toFixed(3)}) translate(${-torsoMat.pivotX} ${-torsoMat.pivotY})`;

    for (const { write, classes } of next.parts) {
      if (classes.contains('pet-feet') || classes.contains('pet-foot')) {
        continue;
      }
      if (classes.contains('pet-ears')) {
        if (state.secondary !== false || family) {
          const earCx = side ? (species === 'dog' ? 54 : 56) : 50;
          const earCy = side && species === 'dog' ? 37 : 35;
          write(family
            ? `translate(${earCx} ${earCy}) rotate(${angle(pose.ears)}) translate(${-earCx} ${-earCy})`
            : `rotate(${angle(pose.ears)} ${earCx} ${earCy})`);
        }
        continue;
      }
      if (classes.contains('pet-tail')) {
        const [rx, ry] = side
          ? species === 'rabbit'
            ? [21, 70]
            : species === 'duck'
              ? [28, 71]
              : [30, 70]
          : species === 'rabbit'
            ? [67, 81]
            : species === 'duck'
              ? [63, 78]
              : [61, 80];
        const ts = transformQuadrupedSocket(torsoMat, rx, ry);
        write(
          `translate(${pos(ts.x)} ${pos(ts.y)}) rotate(${angle(torsoMat.pitchDeg * 0.65 + pose.tail)}) translate(${-rx} ${-ry})`,
        );
        continue;
      }
      if (classes.contains('pet-head')) {
        const [nx, ny] = side ? [58, 59] : [50, 61];
        const ns = transformQuadrupedSocket(torsoMat, nx, ny);
        const headTilt = side ? pose.pitch * (pose.headPitchFactor ?? .28)
          : pose.familyId ? torsoMat.pitchDeg * pose.headPitchFactor! : pose.sway * 1.1;
        const headX = ns.x + (side ? pose.headBobX ?? 0 : 0);
        write(`translate(${pos(headX)} ${pos(ns.y)}) rotate(${angle(headTilt)}) translate(${-nx} ${-ny})`);
        continue;
      }
      if (classes.contains('pet-wing')) {
        const leftWing = classes.contains('pet-wing-l');
        const wx = leftWing ? 32 : 68;
        const wy = 70;
        const ws = transformQuadrupedSocket(torsoMat, wx, wy);
        const flap = (leftWing ? pose.wingFlapL : pose.wingFlapR) ?? (leftWing ? -1 : 1) * Math.abs(pose.sway) * 2.2;
        write(`translate(${pos(ws.x)} ${pos(ws.y)}) rotate(${angle(torsoMat.pitchDeg + flap)}) translate(${-wx} ${-wy})`);
        continue;
      }
      write(torsoTf);
    }

    // 正 / 背面：前后是景深，画成屏幕纵向位移（迈向镜头的爪子下沉、后撤的上收，背面相反），抬脚只露一点。
    // 理想景深斜率 = 根屏幕纵向位移 / 相位地面路程（state.screenYRatio，与 stepActorMotion / advance 同源）。
    // 受腿几何约束时按「窗口内单一直线」收缩：上收界为 upAllow（保留 FRONT_BACK_LEG_ROOM）、
    // 下伸界为 downAllow（petLegSafeRadius 可达圆半径内扣除躯干起伏上界），把 [−upAllow, downAllow] 窗口放不下的部分
    // 均匀缩放为 kFit 并平移到窗口中心，支撑全程一条直线无平台无折角，两端点严格落在腿长安全窗内。

    for (const p of next.paws) {
      const index = facing === 'left' || facing === 'up' ? p.index ^ 1 : p.index;
      const foot = pose.feet.find((f) => f.index === index)!;
      const sock = transformQuadrupedSocket(torsoMat, p.sx, p.sy);
      // 侧面：脚沿地面前后迈步、抬起，行程中点在肩 / 髋挂点（data-socket）的垂线下方——落地时在前、离地在后，前后对称，
      // 腿能用上整个可达半径；摆幅不超过 petLegReach 的半程上限（Lab 给了够不着的 stride 时腿不被 IK 钳直）。
      // 鸭泳没有支撑期行程，划水是绕爪心静止位置的往返，中点不动。
      const half = reach?.half[p.index] ?? Infinity;
      const forward = side || swimming ? Math.max(-half, Math.min(half, foot.forward)) : foot.forward;
      const targetPawX = side ? (swimming ? p.x : p.sx) + forward : p.x + pose.sway * 0.35;
      let depthY = 0;
      if (side) {
        depthY = p.y - foot.height;
      } else if (swimming) {
        depthY = p.y - foot.height * QUADRUPED_FRONT_BACK_LIFT_SCALE + foot.forward * QUADRUPED_FRONT_BACK_DEPTH_SCALE;
      } else {
        const profile = petMotionProfile(species, state);
        const stanceFrac = profile.feet.find((f) => f.index === index)?.stance ?? 0.5;
        const halfExc = (profile.distance * stanceFrac) / (2 * PET_CANVAS_UNITS_PER_WORLD);
        const ratio = state.screenYRatio ?? PERSPECTIVE_Y_SCALE;
        const restSpanY = p.y - p.ankleOff - p.sy;
        const upAllow = Math.max(0, restSpanY - FRONT_BACK_LEG_ROOM);
        const safeR = petLegSafeRadius(p.bone);
        const maxSafeDy = Math.sqrt(Math.max(0, safeR * safeR - (p.x - p.sx) * (p.x - p.sx)));
        // 新横滚会额外抬起近侧挂点，投影窗口要给肩/髋预留 1px。
        const torsoLiftMax = profile.bob * animalBobScale(species) + (pose.familyId ? 1 : 0);
        const downAllow = Math.max(0, maxSafeDy - restSpanY - torsoLiftMax);
        const kFit = halfExc * ratio > 1e-6 ? Math.min(1, (upAllow + downAllow) / (2 * halfExc * ratio)) : 1;
        // 支撑期 foot.forward 是线性的，乘统一 kFit 再加窗口中心 c 使整条轨迹同为直线（无中点折角误差峰）且两端恰好落在 [-upAllow, downAllow]
        const center = (downAllow - upAllow) / 2;
        const rawDepth = foot.forward * (facing === 'up' ? -1 : 1);
        // 腾空抬升属于全身平移，不按正背面抬爪透视折损，否则大跳会把后腿拉直。
        const airborne = pose.familyId === 'lagomorph_hop' ? Math.max(0, pose.lift) : 0;
        depthY = p.y - (foot.height - airborne) * QUADRUPED_FRONT_BACK_LIFT_SCALE - airborne + center + rawDepth * ratio * kFit;
      }
      const targetPawY = depthY;
      const ik = solveQuadrupedLimbIK({
        socketX: sock.x,
        socketY: sock.y,
        targetPawX,
        targetPawY,
        boneLength: p.bone,
        ankleOffsetY: p.ankleOff,
        bendSign: p.bendSign,
        maxKneeBend: side ? p.maxBend : 0.45,
      });
      const d = `M${fine(ik.sockX)} ${fine(ik.sockY)} Q${fine(ik.kneeX)} ${fine(ik.kneeY)} ${fine(ik.ankleX)} ${fine(ik.ankleY)}`;
      p.outlineD(d);
      p.fillD(d);
      const pitch = side ? angle(foot.pitch * (pose.familyId === 'avian_waddle_swim' ? 1 : .55)) : 0;
      p.pawTf(family
        ? `translate(${fine(ik.pawX)} ${fine(ik.pawY)}) rotate(${pitch}) translate(${-p.x} ${-p.y})`
        : `translate(${fine(ik.pawX - p.x)} ${fine(ik.pawY - p.y)})${side ? ` rotate(${pitch} ${p.x} ${p.y})` : ''}`);
      p.ankleCx(String(fine(ik.pawX)));
      p.ankleCy(String(fine(ik.pawY - p.bridgeDy)));
    }
  };
}
