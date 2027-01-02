import type { FacingDir, PetKind } from '../../types';
import type { Vec2 } from '../../home/roomNav';
import {
  FOOTPRINT_SHAPES,
  TELEPORT_DISTANCE,
  type ContactKind,
  type ContactLimbId,
  type FootprintKind,
  type FootprintSample,
  type FootprintSurface,
  type MotionContactEvent,
} from './footsteps';
import { DEFAULT_HUMAN_RUN_SCALE, perspectiveGroundDistance, runScaleOf, type RunScale } from './biomechanics';
import { GAIT_BLEND_MS, type GaitKind, type GaitSpec } from './gait';
import { profile, type ContactProfile } from './motionProfile';
import { DUCK_SWIM_PROFILE, PET_FAMILIES_V2_PROFILES } from './petGaitFamilies';
export { validateProfile, type ContactProfile } from './motionProfile';
import type { MoveAction } from './gaitCompat';
import { HUMAN_GAIT3D_SPECS, reachableHumanStride } from './humanGait3d';

import { WORLD_HUMAN_FRAME } from '../actor/indoorActorProfile';

const QUADRUPED_LIMB_IDS: readonly [ContactLimbId, ContactLimbId, ContactLimbId, ContactLimbId] = ['FL', 'FR', 'HL', 'HR'];
export function limbIdOf(species: PetKind | undefined, index: number): ContactLimbId {
  if (species === 'cat' || species === 'dog' || species === 'rabbit') {
    return QUADRUPED_LIMB_IDS[index] ?? 'L';
  }
  return index === 0 ? 'L' : 'R';
}

export function human(kind: GaitKind, spec = HUMAN_GAIT3D_SPECS[kind]) {
  const first = spec.contactAt / 2;
  const times = kind === 'skip' ? [first, .5 + first] : [.5 + first, first];
  return profile(2 * spec.stride, times, spec.stance, spec.lift, spec.bob);
}
export function resolvedHumanSpec(kind: 'walk' | 'run', scale: number, factor: number, base: GaitSpec = HUMAN_GAIT3D_SPECS[kind]): GaitSpec {
  const spec = { ...base, stride: base.stride * factor, stance: base.stance / Math.max(1, factor) };
  return { ...spec, stride: reachableHumanStride(kind, spec, scale) };
}

const people = { walk: human('walk'), run: human('run'), skip: human('skip') };

export interface MotionInput extends Vec2 {
  /** 人物 SVG 的世界缩放，用于同时求可达步距与接触相位。 */
  readonly humanScale?: number;
  /** 小跑的速度与步距共用的方向倍率。 */
  readonly runScale?: RunScale;
  readonly key: string;
  readonly kind: FootprintKind;
  readonly moving: boolean;
  readonly surface: FootprintSurface;
  readonly visible: boolean;
  readonly gait?: GaitKind;
  readonly trace?: readonly Vec2[];
  readonly snow?: boolean;
  readonly discontinuity?: 'portal' | 'teleport' | 'pose' | 'resume';
  readonly swimming?: boolean;
  readonly attached?: boolean;
  readonly airborne?: boolean;
  readonly actionAnim?: string;
  readonly distant?: boolean;
  readonly dragHand?:'left'|'right';
  /** 启用 2.5D 地面透视路程折算，使上下走与水平走的步频和落印完全一致 */
  readonly perspective25d?: boolean;
  /** 57 号 C13：有效步态被哪个动作降了级（开着 Skip 偏好又推着车 → gait 已是 walk，这里是原因）；渲染侧只读 */
  readonly gaitLimitedBy?: MoveAction;
}
export interface MotionAdvanceOptions {
  readonly emit?: (sample: FootprintSample) => void;
  readonly onContact?: (event: MotionContactEvent) => void;
}
export interface ActorGaitState {
  kind: GaitKind;
  elapsedMs?:number;
  dragHand?:'left'|'right';
  pull?:number;
  previousKind?:GaitKind;
  transition?:number;
  phase: number;
  cumulativePhase?: number;
  epoch?: number;
  seq?: number;
  blend: number;
  facing?: FacingDir;
  species?: PetKind;
  swimming?: boolean;
  actionAnim?: string;
  /** 可选上身手势标记（如 Lab 样板显式驱动站姿手势）；未传时各 rig 沿用原行为 */
  gesture?: string;
  secondary?: boolean;
  time?: number;
  seed?: number;
  energy?: number;
  profile?: ContactProfile;
  spec?: GaitSpec;
  frequency?: number;
  tailAmplitude?: number;
  earAmplitude?: number;
  /** 单位相位地面路程对应的根屏幕纵向位移比 Σ|dy|/ΣgroundLen（120ms 指数平滑；正/背面景深步幅与真实屏幕纵向行程同源） */
  screenYRatio?: number;
}

/** 外部 profile 优先。切档或进出水时，旧的自动可达行程不能覆盖新档落印与姿态。 */
const installedPetProfiles = new WeakMap<ActorGaitState, { source: ContactProfile; profile: ContactProfile }>();
export function petMotionProfile(kind: PetKind, state: ActorGaitState, sourceOnly = false): ContactProfile {
  const own = installedPetProfiles.get(state);
  if (state.profile && state.profile !== own?.profile) return state.profile;
  const source = kind === 'duck' && state.swimming ? DUCK_SWIM_PROFILE
    : PET_FAMILIES_V2_PROFILES[kind][+(state.kind === 'run')];
  if (!sourceOnly && own?.source === source && state.profile) return state.profile;
  return source;
}

export function installReachablePetProfile(state: ActorGaitState, source: ContactProfile, reachable: ContactProfile) {
  const own = installedPetProfiles.get(state);
  if (state.profile && state.profile !== own?.profile) return;
  if (state.swimming) {
    if (own) {
      delete state.profile;
      installedPetProfiles.delete(state);
    }
  } else if (state.profile !== reachable || own?.source !== source) {
    state.profile = reachable;
    installedPetProfiles.set(state, { source, profile: reachable });
  }
}

function stationaryActionRate(actionAnim: string | undefined, duckSwim: boolean): number {
  if (duckSwim || actionAnim === 'swim') return 0.0007;
  if (!actionAnim) return 0;
  switch (actionAnim) {
    case 'binky':
    case 'splash':
    case 'flap':
    case 'shake':
    case 'scratch':
    case 'wag':
    case 'roll':
    case 'peck':
    case 'groom':
    case 'sniff':
    case 'nibble':
    case 'ears':
    case 'nose':
      return 0.0012;
    case 'stretch':
      return 0.00075;
    default:
      return 0.00035;
  }
}

export class ActorMotionController {
  readonly state: ActorGaitState = {kind:'walk', phase:.5, cumulativePhase:0, epoch:0, seq:0, blend:0};
  lastSeenMs = -Infinity;
  private lastTurn = -Infinity;
  private visible = false;
  private epoch = 0;
  private contactSeq = 0;
  private key?: string;
  private x = 0;
  private y = 0;
  /** 控制器自己写进 state.spec 的方向有效步距规格：用来区分调用方自定义 spec / profile，不覆盖外部值 */
  private installedSpec?: GaitSpec;
  private strideCache?: { kind: GaitKind; scale: number; factor: number; spec: GaitSpec; profile: ContactProfile };

  /** 速度倍率、可达步距与支撑时间共同决定当前相位和脚印位置。 */
  private reachableStride(kind: 'walk' | 'run', scale: number, factor: number): ContactProfile {
    let cached = this.strideCache;
    if (!cached || cached.kind !== kind || cached.scale !== scale || Math.abs(cached.factor - factor) > 1e-9) {
      const spec = resolvedHumanSpec(kind, scale, factor);
      cached = this.strideCache = { kind, scale, factor, spec, profile: human(kind, spec) };
    }
    this.state.spec = this.installedSpec = cached.spec;
    return cached.profile;
  }

  advance(input: MotionInput, now: number, emitOrOpts?: ((sample: FootprintSample) => void) | MotionAdvanceOptions) {
    const emit = typeof emitOrOpts === 'function' ? emitOrOpts : emitOrOpts?.emit;
    const onContact = typeof emitOrOpts === 'function' ? undefined : emitOrOpts?.onContact;
    const state = this.state;
    const wasVisible = this.visible;
    // 54 号 T15：visible 与 surface=none 只控制装饰层，绝不干扰真实运动相位与接触节奏
    this.visible = input.visible;
    const elapsed = now-this.lastSeenMs;
    const changed=this.key!==input.key;
    if(changed){
      this.key=input.key;
      let hash=0;
      for(const ch of input.key) hash=(Math.imul(hash,31)+ch.charCodeAt(0))|0;
      state.seed=(hash>>>0)%6283/1000;
    }
    const reset = changed || Boolean(input.discontinuity) || elapsed < 0 || elapsed > 500 || Math.hypot(input.x-this.x,input.y-this.y)>TELEPORT_DISTANCE;
    if (reset) {
      this.epoch += 1;
      this.contactSeq = 0;
      state.cumulativePhase = 0;
      state.screenYRatio = undefined;
    }
    state.epoch = this.epoch;
    state.seq = this.contactSeq;
    state.secondary = !input.distant || Math.floor(now*.03)!==Math.floor(this.lastSeenMs*.03);
    this.lastSeenMs = now;
    state.species = input.kind.startsWith('human_') ? undefined : input.kind as PetKind;
    state.swimming = state.species === 'duck' && (input.swimming || input.actionAnim === 'swim' || input.actionAnim === 'splash');
    state.actionAnim = input.actionAnim;
    // 只摘除控制器安装的规格，调用方显式传入的规格仍然优先。
    if (this.installedSpec && (state.species || state.profile || state.spec !== this.installedSpec)) {
      if (state.spec === this.installedSpec) delete state.spec;
      this.installedSpec = undefined;
    }
    const next=input.moving||reset?input.gait??'walk':state.kind;
    const dt = reset ? 0 : Math.max(0, elapsed);
    if(!state.species){
      state.elapsedMs=reset?0:(state.elapsedMs??0)+dt;
      if(next!==state.kind&&state.blend>0){
        state.previousKind=state.kind;
        state.transition=0;
      }
      state.transition=reset?1:Math.min(1,(state.transition??1)+dt/140);
      if(state.transition===1) state.previousKind=undefined;
      state.pull=reset?0:Math.min(1,Math.max(0,(state.pull??0)+(input.dragHand?dt:-dt)/140));
      state.dragHand=input.dragHand??(state.pull?state.dragHand:undefined);
    }
    state.kind=next;
    if (next === 'skip' && state.spec === this.installedSpec) {
      delete state.spec;
      this.installedSpec = undefined;
    }
    const useDefaultStride = !state.species && next !== 'skip' && !state.profile
      && (!state.spec || state.spec === this.installedSpec);
    const artScale = typeof input.humanScale === 'number' && input.humanScale > 0 && Number.isFinite(input.humanScale)
      ? input.humanScale : WORLD_HUMAN_FRAME.scale;
    const runScale = next === 'run' ? input.runScale ?? DEFAULT_HUMAN_RUN_SCALE : undefined;
    if (useDefaultStride && (reset || !state.spec || this.strideCache?.kind !== next || this.strideCache.scale !== artScale)) {
      this.reachableStride(next as 'walk' | 'run', artScale, runScale?.y ?? 1);
    }
    const p = state.species ? petMotionProfile(state.species, state)
      : state.profile ?? (useDefaultStride ? this.strideCache!.profile : state.spec ? human(state.kind, state.spec) : people[state.kind]);
    if(reset) state.time=state.energy=0;
    const duckWater = Boolean(state.species === 'duck' && (input.swimming || input.actionAnim === 'swim' || input.actionAnim === 'splash'));
    const stationaryAction = Boolean(!input.moving && !reset && state.species && (duckWater || input.actionAnim));
    if (reset || (!input.moving && !stationaryAction)) {
      if (reset) {
        state.phase = state.species || next !== 'skip' ? 0 : .5;
        this.lastTurn = -Infinity;
      }
      state.blend = reset ? 0 : Math.max(0,state.blend-elapsed/GAIT_BLEND_MS);
      if (reset || !state.blend) {state.facing = undefined;state.time=state.energy=0;}
      this.x=input.x;
      this.y=input.y;
      return;
    }
    if (stationaryAction) {
      // 原地动作 / 鸭水面浮游复用同一运动相位时钟，不另建计时器，也不发射地面脚印
      const delta = dt * stationaryActionRate(input.actionAnim, duckWater);
      const startPhase = state.phase;
      const endPhase = startPhase + delta;
      const maxCycle = Math.floor(endPhase + 1e-12);
      if (onContact && duckWater) {
        for (let cycle = 0; cycle <= maxCycle; cycle++) {
          for (const foot of p.feet) {
            const t = cycle + foot.at;
            if (t <= startPhase + 1e-12 || t > endPhase + 1e-12) continue;
            this.contactSeq += 1;
            state.seq = this.contactSeq;
            const wrappedAt = t - Math.floor(t + 1e-12);
            onContact({
              actorKey: input.key,
              epoch: this.epoch,
              seq: this.contactSeq,
              limbId: limbIdOf(state.species, foot.index),
              kind: input.kind,
              surface: input.surface,
              contactKind: 'water',
              phase: wrappedAt < 1e-12 ? 0 : wrappedAt,
              x: input.x + foot.side * FOOTPRINT_SHAPES[input.kind].lateral,
              y: input.y,
              rotDeg: 0,
              side: foot.side,
            });
          }
        }
      }
      state.cumulativePhase = (state.cumulativePhase ?? 0) + delta;
      const rawPhase = endPhase - Math.floor(endPhase + 1e-12);
      state.phase = rawPhase < 1e-12 ? 0 : rawPhase;
      state.time = (state.time ?? 0) + dt / 1000;
      state.energy = (state.energy ?? 0) + (0.45 - (state.energy ?? 0)) * (-Math.expm1(-dt / 160));
      state.blend = Math.min(1, Math.max(0, state.blend + dt / GAIT_BLEND_MS));
      this.x = input.x;
      this.y = input.y;
      return;
    }
    let moved = false;
    const contactKind: ContactKind =
      state.swimming
        ? 'water'
        : input.airborne || input.attached
          ? 'air'
          : input.surface === 'water'
            ? 'water'
            : 'ground';
    const allowGroundDecal =
      Boolean(emit) &&
      this.visible &&
      wasVisible &&
      input.surface !== 'none' &&
      input.surface !== 'water' &&
      contactKind === 'ground';
    const trace = input.trace;
    let sumAbsDy = 0, sumGroundLen = 0;
    for (let i=0; i<=(trace?.length ?? 0); i++) {
      const to = trace?.[i] ?? input;
      const dx=to.x-this.x, dy=to.y-this.y;
      const length=Math.hypot(dx,dy);
      if (length<1e-6) continue;
      moved=true;
      const horizontal = state.facing === 'right' || state.facing === 'left';
      // 朝向迟滞带（|dx|/|dy| ∈ [2/3, 1.1] 保持原朝向）：离开上下步态需 |dx| > 1.1|dy|，离开水平步态需 |dy| > 1.5|dx|，
      // 45° 附近斜向优先保持 / 进入水平侧视，减少斜向走误入上下步态；首次无朝向时 |dx| >= |dy| 取水平
      const dir = state.facing
        ? horizontal
          ? Math.abs(dy) > Math.abs(dx) * 1.5 ? (dy > 0 ? 'down' : 'up') : dx >= 0 ? 'right' : 'left'
          : Math.abs(dx) > Math.abs(dy) * 1.1 ? (dx > 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up'
        : Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up';
      if (!state.facing || (dir!==state.facing && now-this.lastTurn>=90)) {
        state.facing=dir;
        this.lastTurn=now;
      }
      // 与 actorMovement.stepActorMotion 的 m.frameTravel.ground 同一口径：walk / skip 按透视还原地面路程
      // （移动层屏幕纵移乘 perspectiveSpeedScale），run 按屏幕路程（宠物跟随 catch_up m.jogging=true 与 petAi 快跑
      // 都按未缩放屏幕速度推进，人物 run 同样不乘 0.78）。否则宠物 run 纵向 groundLen = dy/0.78 比横向快 28%，步频分裂。
      const use25d = Boolean(input.perspective25d) && state.kind !== 'run';
      // 人物（无自定义 profile）走 / 跑按这一段的移动方向取有效步距：相位、落脚、IK 的 state.spec 同一个数；
      // 宠物、自定义 profile、skip 使用各自 profile 计算步距与落脚点（不套人形方向步距；groundLen 口径统一由上方 use25d 决定）。
      const groundLen = use25d ? perspectiveGroundDistance(dx, dy) : length;
      const profile = useDefaultStride
        ? this.reachableStride(next as 'walk' | 'run', artScale, runScaleOf(runScale, dx, dy))
        : p;
      sumAbsDy += Math.abs(dy);
      sumGroundLen += groundLen;
      const deltaPhase = groundLen / profile.distance;
      const startPhase = state.phase;
      const end = startPhase + deltaPhase;
      const maxCycle = Math.floor(end + 1e-12);
      if (onContact || allowGroundDecal) {
        const rotDeg = Math.atan2(dx,-dy)*180/Math.PI;
        for (let cycle=0; cycle<=maxCycle; cycle++) for (const foot of profile.feet) {
          const t=cycle+foot.at;
          if (t<=startPhase+1e-12 || t>end+1e-12) continue;
          // Contact is ahead of the moving root at touchdown, then stays fixed in world space.
          const ahead = profile.distance * foot.stance * (state.species ? .5 : (state.spec ?? HUMAN_GAIT3D_SPECS[state.kind]).brake);
          const u=((t-startPhase)*profile.distance+ahead)/groundLen;
          const lateral=foot.side*FOOTPRINT_SHAPES[input.kind].lateral/length;
          const cx = this.x+dx*u-dy*lateral;
          const cy = this.y+dy*u+dx*lateral;
          const limbId = limbIdOf(state.species, foot.index);
          const wrappedAt = t - Math.floor(t + 1e-12);
          const contactPhase = wrappedAt < 1e-12 ? 0 : wrappedAt;
          this.contactSeq += 1;
          state.seq = this.contactSeq;
          if (onContact) {
            onContact({
              actorKey: input.key,
              epoch: this.epoch,
              seq: this.contactSeq,
              limbId,
              kind: input.kind,
              surface: input.surface,
              contactKind,
              phase: contactPhase,
              x: cx,
              y: cy,
              rotDeg,
              side: foot.side,
            });
          }
          if (allowGroundDecal) {
            emit!({
              actorKey: input.key,
              epoch: this.epoch,
              seq: this.contactSeq,
              limbId,
              phase: contactPhase,
              kind: input.kind,
              surface: input.surface,
              side: foot.side,
              x: cx,
              y: cy,
              rotDeg,
            });
          }
        }
      }
      state.cumulativePhase = (state.cumulativePhase ?? 0) + deltaPhase;
      const rawPhase = end - maxCycle;
      state.phase = rawPhase < 1e-12 ? 0 : rawPhase;
      this.x=to.x;
      this.y=to.y;
    }
    if(moved){
      if (sumGroundLen > 1e-9) {
        const ratioY = sumAbsDy / sumGroundLen;
        state.screenYRatio = reset || state.screenYRatio === undefined ? ratioY : state.screenYRatio + (ratioY - state.screenYRatio) * (-Math.expm1(-Math.max(0, elapsed) / 120));
      }
      state.time=(state.time??0)+elapsed/1000;
      const target=state.kind==='run'?1:.55;
      state.energy=(state.energy??0)+(target-(state.energy??0))*(-Math.expm1(-elapsed/160));
    }
    state.blend=Math.min(1,Math.max(0,state.blend+(moved?elapsed:-elapsed)/GAIT_BLEND_MS));
  }
}
