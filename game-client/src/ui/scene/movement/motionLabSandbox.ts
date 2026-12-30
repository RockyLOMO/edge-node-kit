import type { Content } from '../../../core/content';
import type { FacingDir, PetKind } from '../../../core/types';
import { EMPTY_SLOT_IDS } from '../../../../../shared/actor/clothing';
import { DEFAULT_APPEARANCE, newOutfit } from '../../../core/save/default';
import { Rng } from '../../../core/rng';
import {
  build2DNavGrid, clampFloorPoint, findPathDetailed, nearestPassablePoint, paintNavMask, withNavMask,
  type NavRect2D, type Vec2,
} from '../../../core/home/roomNav';
import { PET_SPECIES_GAIT } from '../../../core/scene/actor/petSpecies';
import { HOME_INDOOR_PROFILE, WORLD_HUMAN_FRAME } from '../../../core/scene/actor/indoorActorProfile';
import { LAB_GAIT_SCALE } from '../../../core/scene/movement/humanGait3d';
import { actorFootprint } from '../../../core/scene/movement/actorFootprints';
import { MoveSession } from '../../../core/scene/movement/movementIntent';
import { PetFollower, PlayerWalker, stepActorMotion, type MotionCollisionContext, type MotionProjection } from '../../../core/scene/movement/actorMovement';
import { type ActorGaitState, petMotionProfile } from '../../../core/scene/movement/actorMotion';
import { gaitViewOf } from '../../../core/scene/movement/gait';
import { footprintLandingRule, humanFootprintKindOf, type FootprintSurface } from '../../../core/scene/movement/footsteps';
import { ACTOR_WALK_SPEED, ACTOR_JOG_SPEED } from '../../../core/scene/navigation/spatialAnchors';
import { isSegmentClear } from '../../../core/scene/navigation/collision';
import { svgGroup } from '../../dom';
import { motionOn } from '../../feedback';
import { SceneScope } from '../../scope';
import { SceneRuntime } from '../sceneRuntime';
import { ActorGaitRig } from '../actor/actorGaitRig';
import { prepareProjectedShoes } from '../actor/projectedLegArt';
import { bindPetCompanionView } from '../actor/petCompanionView';
import { createHumanActorNode, createPetActorNode, type WorldActorNode } from '../actor/worldActorNode';
import { groundTap, GroundTapRecognizer, pointerKind } from '../interaction/groundTap';
import { incrementalSortLayerChildren, setAttrIfChanged } from '../rendering/sceneRenderer';
import { FootprintLayer } from './footprintLayer';
import { MotionLabSupport } from './motionLabSupport';
import { createSandboxView } from './motionLabSandboxView';

const TARGETS = ['player','cat','dog','rabbit','duck'] as const;
type Target = typeof TARGETS[number];

export interface SandboxTuning {
  walkArmPct: number;
  runArmPct: number;
  runXPct: number;
  runYPct: number;
}
export interface SandboxOptions extends SandboxTuning {
  control: Target;
  formation: 'all' | 'one' | 'none';
  humanSolver: NonNullable<ActorGaitState['humanSolver']>;
  petSolver: NonNullable<ActorGaitState['petSolver']>;
  autoRun: boolean;
  skip: boolean;
  speed: 1 | .5 | .25;
  outfit: 'dress' | 'shortDress' | 'jeans' | 'shorts' | 'boy' | 'barefoot';
  overlay: boolean;
}
export type SandboxAction = 'water' | 'roundtrip' | 'reset' | 'detour' | 'armReset';
const DEFAULT_TUNING: SandboxTuning = { walkArmPct:65, runArmPct:100, runXPct:110, runYPct:100 };
const DEFAULT_PROJECTION: MotionProjection = { perspective25d:true };
// 切换 60 号采集会卸载沙盒；仅同一个实验室宿主保留此次调节，新会话恢复默认。
const tuningSessions = new WeakMap<HTMLElement, SandboxTuning>();

/** 美术、碰撞、地面材质、初始姿态共用的世界坐标；未铺设石板和木地板的陆地是草坪。 */
export const SANDBOX_MAP = {
  width:1180, height:680,
  grid: {originX:40, originY:120, cellSize:20, cols:55, rows:26},
  zones: {
    pavingH: {x:40, y:340, width:1100, height:100},
    pavingV: {x:520, y:120, width:140, height:520},
    wood: {x:660, y:120, width:480, height:220},
    pond: {x:780, y:470, width:280, height:140},
    water: {x:796, y:486, width:248, height:108, radius:48},
  },
  obstacles: [
    {id:'sandbox_bench', x:220, y:250, width:120, height:40, sortY:290},
    {id:'sandbox_flowerbed', x:546, y:216, width:88, height:88, sortY:292},
    {id:'sandbox_pillar_l', x:820, y:220, width:36, height:36, sortY:256},
    {id:'sandbox_pillar_r', x:944, y:220, width:36, height:36, sortY:256},
  ],
  spawn: {
    player:{x:380,y:390}, cat:{x:300,y:390}, dog:{x:320,y:455}, rabbit:{x:240,y:355}, duck:{x:720,y:520},
  },
} as const;
export type SandboxMap = typeof SANDBOX_MAP;
const { zones, obstacles, spawn, width, height } = SANDBOX_MAP;
const SCENE = 'motion_lab_sandbox';
const WATER = 'sandbox_pond';

function landAt(p: Vec2): FootprintSurface {
  const inside = (r: NavRect2D) => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
  return inside(zones.pavingH) || inside(zones.pavingV) ? 'paving' : inside(zones.wood) ? 'home_wood' : 'grass';
}

/** 以圆角水线的有符号距离判断入水（内缩 6u）和离水（外扩 6u）。 */
function inWater(p: Vec2, margin = 0): boolean {
  const w = zones.water;
  const dx = Math.max(0, w.x + w.radius - p.x, p.x - (w.x + w.width - w.radius));
  const dy = Math.max(0, w.y + w.radius - p.y, p.y - (w.y + w.height - w.radius));
  return Math.hypot(dx,dy) <= w.radius + margin;
}

function navigation(runtime: SceneRuntime) {
  const { geometry } = runtime;
  for (const rect of [...obstacles, {id:WATER,...zones.pond}]) {
    const {id, x, y, width:w, height:h} = rect;
    const shape = id === 'sandbox_flowerbed'
      ? {kind:'circle' as const, cx:0, cy:0, r:w/2}
      : {kind:'rect' as const, cx:0, cy:0, w, h};
    geometry.registerDefinition({
      defId:id, assetId:id, origin:'ground-anchor', depthOffset:0, anchors:[], placement:[shape],
      colliders:[{id, shape, mode:'solid', blocks:['player','pet'], group:'ground'}],
    });
    geometry.registerEntity({
      instanceId:id, defId:id, mapId:SCENE,
      transform:{x:x+w/2, y:y+h/2, rotation:0, scaleX:1, scaleY:1},
    });
  }
  const base = build2DNavGrid({...SANDBOX_MAP.grid, defaultWalkable:true, blockedRects:obstacles});
  const grid = withNavMask(base,'land',paintNavMask(base,'land',zones.pond,false));
  // 放大后的人物需要在上边界给头发和跑步腾空留余量。宠物仍可走完整草坪。
  const { cellSize } = SANDBOX_MAP.grid;
  const floorMinY = Math.ceil((LAB_PROFILE.human.footY * LAB_PROFILE.human.scale + 6) / cellSize) * cellSize;
  const playerGrid = { ...grid, floorMinY };
  const playerMask = paintNavMask(grid, 'land', {x:0, y:0, width, height:floorMinY}, false);
  const registry = geometry.registry;
  const solids = registry.queryMapColliders(SCENE);
  const obstaclesOnly = solids.filter(c => c.instanceId !== WATER);
  const landing = footprintLandingRule({colliders:()=>obstaclesOnly, water:p=>inWater(p),
    floor:{minX:grid.floorMinX!,minY:grid.floorMinY!,maxX:grid.floorMaxX!,maxY:grid.floorMaxY!}});
  function forActor(id: Target) {
    const footprint = id === 'player' ? actorFootprint('player') : actorFootprint('pet',id);
    const ignoreInstanceIds = id === 'duck' ? new Set([WATER]) : undefined;
    const mask = id === 'duck' ? undefined : id === 'player' ? playerMask : grid.masks!.land;
    const segmentAllowed = (a: Vec2, b: Vec2) => isSegmentClear(a,b,footprint,solids,ignoreInstanceIds);
    const collision: MotionCollisionContext = {registry, mapId:SCENE, footprint, ignoreInstanceIds, actorId:id};
    return {grid:id === 'player' ? playerGrid : grid, mask, segmentAllowed, collision};
  }
  return {grid, forActor, landing};
}

const DEFAULT_SANDBOX_OUTFIT: SandboxOptions['outfit'] = 'boy';
const LAB_PROFILE = {
  ...HOME_INDOOR_PROFILE, id: 'motion-lab',
  human: { ...WORLD_HUMAN_FRAME, scale: LAB_GAIT_SCALE },
};

/** 默认短发、短袖和短裤，方便对照 V2 步态分解图的肘、膝与鞋底。 */
export function sandboxCostume(preset: SandboxOptions['outfit'] = DEFAULT_SANDBOX_OUTFIT) {
  const boy = preset === 'boy';
  const outfit = newOutfit();
  if (preset === 'barefoot') outfit.shoes = 'shoes_none';
  if (preset === 'shortDress') outfit.hairStyle = 'hair_asym_short';
  if (boy) {
    Object.assign(outfit, {
      hairStyle: 'hair_boy_short', hairColor: 'hairc_black', crown: EMPTY_SLOT_IDS.crown,
      dress: EMPTY_SLOT_IDS.dress, top: 'top_plain_star_p06', bottom: 'bottom_denim_shorts_p03', shoes: 'shoes_low_runner',
    });
  } else if (preset === 'jeans' || preset === 'shorts') {
    outfit.dress = EMPTY_SLOT_IDS.dress;
    outfit.top = 'top_plain_star';
    outfit.bottom = preset === 'shorts' ? 'bottom_denim_shorts_p04' : 'bottom_jeans_straight_p03';
    if (preset === 'shorts') outfit.socks = 'socks_knee_ribbon';
  }
  const appearance = boy
    ? { skin:'cocoa', eyes:'brown', bodyType:'boy' } as const
    : { ...DEFAULT_APPEARANCE, bodyType:'girl' as const };
  return {look:{appearance,outfit}};
}

function sandboxHumanNode(content: Content, art: ReturnType<typeof sandboxCostume>) {
  const node = createHumanActorNode(content, art, {
    content, cls: 'room-character', assetKey: 'player', profile: LAB_PROFILE,
    attrs: { 'data-sandbox-actor': 'player', 'data-actor-scale': String(LAB_PROFILE.human.scale) },
  });
  // 背视长发自然遮住相交的前臂镜像；短发没有镜像，原掌心应与前臂一起在裙摆上、衣身下。
  const back = node.artEl.querySelector('.dir-up .rig-torso');
  const mirrors = back?.querySelector(':scope > .layer-back-palms');
  if (mirrors) back?.querySelector(':scope > .layer-back-hair')?.before(mirrors);
  else if (back) back.querySelector('.layer-back-body > .rig-skirt')?.after(...back.querySelectorAll(':scope > .layer-hand[data-grip="relaxed"]'));
  prepareProjectedShoes(node.artEl);
  return node;
}

type View = ReturnType<typeof createSandboxView>;
type Navigation = ReturnType<typeof navigation>;
type ActorNav = ReturnType<Navigation['forActor']>;

interface ActorSnapshot extends Vec2 {
  facing: FacingDir; gait: ActorGaitState['kind']; moving: boolean; swimming: boolean; visible: boolean;
  phase: number; blend: number; surface: FootprintSurface; footfalls: number; splashes: number;
}
interface SandboxState extends SandboxOptions {
  actors: Record<Target,ActorSnapshot>;
  timeMs: number; footprints: number; splashes: number; svgRebuilds: number;
  cadenceHz: number; supportFootSlipPct: number | null; kneeDeg: {left:number;right:number} | null;
}
export interface MotionLabSandboxHandle {
  dispose(): void;
  getState(): SandboxState;
  tapWorld(x:number, y:number, opts?:{double?:boolean}): void;
  setControl(target:Target): void;
  setSolvers(patch:{human?:SandboxOptions['humanSolver'];pet?:SandboxOptions['petSolver']}): void;
  setSpeed(scale:SandboxOptions['speed']): void;
  setOutfitPreset(id:SandboxOptions['outfit']): void;
  stepFrames(n:number,dtMs?:number): SandboxState;
}

/** 运动一步只更新世界快照和脚印。朝向、节点变换、叠层与排序留到 SceneRuntime 的 commit。 */
class SandboxActor {
  readonly rig: ActorGaitRig;
  readonly motion;
  readonly depth;
  private readonly companion?: () => void;
  private readonly follower: PetFollower | null;
  private projection = DEFAULT_PROJECTION;
  private lastX = 0;
  private lastY = 0;
  private lastFacing: FacingDir = 'right';
  private following = false;
  private kind;
  private rng: Rng;
  visible = true;
  swimming = false;
  moving = false;
  surface: FootprintSurface = 'grass';
  footfalls = 0;
  splashes = 0;

  constructor(readonly id: Target, readonly nav: ActorNav, readonly node: WorldActorNode,
      private readonly footprints: FootprintLayer, private readonly walker: PlayerWalker, content: Content) {
    this.rng = new Rng(id);
    this.kind = id === 'player' ? humanFootprintKindOf(sandboxCostume().look.outfit,content) : id;
    this.follower = id === 'player' ? null : new PetFollower(spawn[id],{...nav, species:id, random:()=>this.rng.next()});
    this.motion = this.follower?.motion ?? walker.motion;
    this.depth = {order:obstacles.length + TARGETS.indexOf(id), sortY:this.motion.y};
    if (this.follower) this.companion = bindPetCompanionView(node,this.follower,()=>this.following && motionOn());
    this.rig = new ActorGaitRig(node.artEl);
    (this.follower ?? walker).setCollisionContext(nav.collision);
  }

  get gait() { return this.footprints.gaitOf(this.id); }
  get facing() { return this.lastFacing; }

  snapshot(): ActorSnapshot {
    const {x,y} = this.motion;
    return {x,y, facing:this.facing, gait:this.gait?.kind ?? 'walk', moving:this.moving, swimming:this.swimming,
      visible:this.visible, phase:this.gait?.phase ?? 0, blend:this.gait?.blend ?? 0, surface:this.surface,
      footfalls:this.footfalls, splashes:this.splashes};
  }

  reset(): void {
    const {x,y} = spawn[this.id];
    this.rng = new Rng(this.id);
    (this.follower ?? this.walker).setPose(x,y,'right');
    this.stop();
    this.lastX = x;
    this.lastY = y;
    this.lastFacing = 'right';
    this.swimming = this.moving = this.following = false;
    this.footfalls = this.splashes = 0;
  }

  stop(): void {
    if (!this.follower) this.walker.cancel();
    this.motion.path = [];
    this.motion.jogging = this.motion.skipping = false;
    this.follower?.releaseYield();
  }

  show(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.stop();
    this.follower?.setCollisionContext(visible ? this.nav.collision : undefined);
    this.footprints.forget(this.id);
    setAttrIfChanged(this.node.root,'display',visible ? null : 'none');
  }

  dress(preset: SandboxOptions['outfit'], content: Content): void {
    const art = sandboxCostume(preset);
    const next = sandboxHumanNode(content,art);
    this.kind = humanFootprintKindOf(art.look.outfit,content);
    this.node.artEl.replaceChildren(...next.artEl.childNodes);
    this.rig.bind();
  }

  requestYield(request: Parameters<PetFollower['requestYield']>[0] | null): boolean {
    if (!request) this.follower?.releaseYield();
    return !!(request && this.visible && this.follower?.requestYield(request));
  }

  advance(dt: number, dir: Vec2 | null, run: boolean, follow: boolean, options: SandboxOptions): void {
    const {motion:m, id, nav, follower} = this;
    this.following = !!follower && follow;
    if (!this.visible || !dt) return;
    if (dir) {
      // 短目标只表达意图。实际脚点始终由公共逐段推进和 sweepMove 决定。
      m.path = [clampFloorPoint({x:m.x + dir.x*48, y:m.y + dir.y*48},nav.grid)];
      m.skipping = id === 'player' && options.skip && !run;
      m.jogging = run;
    }
    // 点地起跑可能由 walker 在 tick 内判定。只提供 A 的跑速参数，由公共推进逐段判断是否跑步。
    if (id !== 'player' || options.humanSolver !== 'projected-3d' || m.skipping) this.projection = DEFAULT_PROJECTION;
    else {
      const x = options.runXPct / 100, y = options.runYPct / 100;
      const scale = this.projection.runScale;
      if (scale?.x !== x || scale.y !== y) this.projection = {perspective25d:false, runScale:{x,y}};
    }
    if (!dir && !follower) {
      this.walker.tick(dt,this.projection);
      return;
    } else if (!dir && follow && follower) {
      follower.tick(dt,this.walker.pos,this.walker.facing);
      return;
    }
    const speeds = id === 'player' ? {run:ACTOR_JOG_SPEED,walk:ACTOR_WALK_SPEED} : PET_SPECIES_GAIT[id];
    const result = stepActorMotion(m,dt,{
      grid:nav.grid,collision:nav.collision,groundSpeed:m.jogging ? speeds.run : speeds.walk,
      ...this.projection,
    });
    if (!dir && result.replanNeeded) this.stop();
  }

  track(time: number, options: SandboxOptions, landing: Navigation['landing']): void {
    if (!this.visible) return;
    const {motion:m} = this;
    this.moving = Math.hypot(m.x - this.lastX,m.y - this.lastY) > 1e-8;
    this.lastX = m.x;
    this.lastY = m.y;
    this.swimming = this.id === 'duck' && inWater(m,this.swimming ? 6 : -6);
    this.surface = this.swimming ? 'water' : landAt(m);
    this.footprints.track({
      key:this.id, x:m.x, y:m.y, trace:this.moving ? m.trace : undefined, moving:this.moving, visible:true,
      ...this.projection,
      kind:this.kind, gait:m.skipping ? 'skip' : m.jogging ? 'run' : 'walk', swimming:this.swimming, surface:this.surface,
      actionAnim:this.following && !this.swimming ? this.follower?.animation : undefined,
      humanSolver:options.humanSolver, petSolver:options.petSolver,
    },time,{onFootfall:()=>this.footfalls++, onSplash:()=>this.splashes++},landing);
    // 收势后控制器会清掉 gait.facing；观察时保留最后一次实际移动的方向，不随寻路中断而转正。
    if (this.moving) this.lastFacing = this.gait?.facing ?? m.facingDir;
  }

  commit(options: SandboxOptions): void {
    if (!this.visible) return;
    const {root,flipEl} = this.node;
    const {x,y} = this.motion;
    const facing = this.facing;
    this.depth.sortY = y;
    setAttrIfChanged(root,'transform',`translate(${x} ${y})`);
    if (setAttrIfChanged(root,'data-facing',facing) && this.follower) {
      // 实景的待机样式默认正脸；沙盒按四向美术当前视图显示，静止也能观察同方向的起停。
      const active = 'pet-view-' + gaitViewOf(facing);
      for (const view of this.node.artEl.querySelectorAll<SVGGElement>('[data-pose="upright"]')) {
        view.style.display = view.classList.contains(active) ? 'inline' : 'none';
      }
    }
    setAttrIfChanged(root,'data-swimming',this.swimming ? 'true' : null);
    setAttrIfChanged(flipEl,'transform',facing === 'left' ? 'scale(-1 1)' : null);
    root.classList.toggle('is-walking',this.moving && !this.swimming);
    this.companion?.();
    const gait = this.gait;
    const armGain = this.id === 'player' && gait?.humanSolver === 'projected-3d' && gait.kind !== 'skip'
      ? (gait.kind === 'run' ? options.runArmPct : options.walkArmPct) / 100
      : undefined;
    this.rig.apply(gait,facing,undefined,armGain);
  }
}

const SUBJECT = {player:'人物',cat:'猫',dog:'狗',rabbit:'兔',duck:'鸭'};
const GAIT = {walk:'走',run:'跑',skip:'跳'};

class SandboxReadout {
  private readonly support = new MotionLabSupport();
  private readonly selected = svgGroup(
    '<ellipse rx="22" ry="9" fill="#ffe1a1" fill-opacity=".5" stroke="#fa9754" stroke-width="2.6"/>' +
    '<path d="M-32 5Q-41 10 -32 15M32 5Q41 10 32 15" fill="none" stroke="#cc7952" stroke-width="2.6" stroke-linecap="round"/>');
  private readonly destination = svgGroup('<circle r="9" fill="#fff" fill-opacity=".6"/><circle r="16" fill="none"/>',
    {stroke:'#388a81','stroke-width':2.5,display:'none'});
  private readonly marks = svgGroup('<text y="-36" font-size="13" font-weight="bold" text-anchor="middle" fill="#603d61" stroke="white" stroke-width="3" paint-order="stroke"/>' +
    '<circle r="3.2" fill="#ed365e" stroke="white"/>'.repeat(4));
  private readonly label = this.marks.querySelector('text')!;
  private readonly dots = Array.from(this.marks.querySelectorAll('circle'));
  private segment = '';
  private refreshAt = 0;
  private lastPhase = 0;
  private lastTime = 0;
  private targetTime = 0;
  private notice = '';
  cadenceHz = 0;
  kneeDeg: SandboxState['kneeDeg'] = null;
  get slipPct() { return this.support.slipPct; }

  constructor(private readonly view: View) {
    view.groundFx.append(this.selected,this.destination);
    view.overlay.append(this.marks);
  }

  target(p: Vec2, time: number, blocked = false): void {
    this.targetTime = time;
    this.notice = blocked ? '此处不可达' : '';
    this.destination.setAttribute('stroke',blocked ? '#e85453' : '#388a81');
    this.destination.setAttribute('transform',`translate(${p.x} ${p.y})`);
    this.destination.removeAttribute('display');
    this.refreshAt = 0;
  }

  reset(): void {
    this.lastTime = this.lastPhase = this.cadenceHz = this.refreshAt = 0;
    this.kneeDeg = null;
    this.segment = this.notice = '';
    this.support.reset();
    this.destination.setAttribute('display','none');
  }

  update(actor: SandboxActor, time: number, opts: SandboxOptions): void {
    const {motion:m, gait:g, rig} = actor;
    if (!g) return;
    const current = [actor.id,actor.facing,g.kind,actor.swimming,opts.humanSolver,opts.petSolver,opts.outfit].join('/');
    if (this.segment !== current) {
      this.segment = current;
      this.support.reset();
      // 人物跨步时让出鞋尖与后蹬的空间，宠物继续沿用脚下选中圈。
      setAttrIfChanged(this.selected.firstElementChild!,'display',actor.id === 'player' ? 'none' : null);
      setAttrIfChanged(this.selected.lastElementChild!,'display',actor.id === 'player' ? null : 'none');
    }
    const legs = rig.lastGait3D?.legs;
    this.kneeDeg = legs ? {left:legs.left.kneeInteriorDeg, right:legs.right.kneeInteriorDeg} : null;
    const phase = g.cumulativePhase ?? 0;
    const feet = g.species ? petMotionProfile(g.species,g).feet.length : 2;
    this.cadenceHz = time > this.lastTime ? Math.max(0,phase-this.lastPhase)*feet*1000/(time-this.lastTime) : 0;
    this.lastTime = time;
    this.lastPhase = phase;
    const points = actor.moving && !actor.swimming ? this.support.sample(0,actor.node.root,m,actor.facing,g) : [];
    if (!actor.moving || actor.swimming) this.support.endStances();
    this.paint(actor,points,time,opts);
    if (time >= this.refreshAt) {
      this.refreshAt = time + 120;
      this.write(actor,opts);
    }
  }

  private paint(actor: SandboxActor, points: Vec2[], time: number, opts: SandboxOptions): void {
    const {x,y} = actor.motion;
    setAttrIfChanged(this.selected,'transform',`translate(${x} ${y})`);
    const elapsed = time - this.targetTime;
    if (elapsed > 1100) {
      this.notice = '';
      setAttrIfChanged(this.destination,'display','none');
    } else if (!this.destination.hasAttribute('display')) {
      setAttrIfChanged(this.destination.lastElementChild!,'r',String(10+elapsed%550/35));
    }
    setAttrIfChanged(this.marks,'display',opts.overlay ? null : 'none');
    if (!opts.overlay) return;
    setAttrIfChanged(this.label,'x',String(Math.min(width-74,Math.max(74,x))));
    const frame = actor.id === 'player' ? LAB_PROFILE.human : LAB_PROFILE.pet;
    const above = y - frame.footY * frame.scale - 12;
    setAttrIfChanged(this.label,'y',String(above < 16 ? y + 34 : above));
    this.dots.forEach((dot,i) => {
      const p = points[i];
      setAttrIfChanged(dot,'display',p ? null : 'none');
      if (p) setAttrIfChanged(dot,'transform',`translate(${p.x} ${p.y})`);
    });
  }

  private write(actor: SandboxActor, opts: SandboxOptions): void {
    const solver = actor.id === 'player' ? (opts.humanSolver === 'projected-3d' ? '3D' : '75号')
      : (opts.petSolver === 'families-v2' ? 'V2' : '原版');
    const motion = actor.swimming ? '游' : actor.moving ? GAIT[actor.gait!.kind] : '停';
    const slip = this.slipPct === null ? '—' : this.slipPct.toFixed(1)+'%';
    const knee = this.kneeDeg ? `膝 L${Math.round(this.kneeDeg.left)}° R${Math.round(this.kneeDeg.right)}°` : '';
    const info = [SUBJECT[actor.id],solver,`${motion} ${this.cadenceHz.toFixed(2)} Hz`,`滑步 ${slip}`,knee];
    this.view.metrics.textContent = this.notice || info.filter(Boolean).join(' · ');
    this.label.textContent = knee || `滑步 ${slip}`;
  }
}

const DIRECTIONS = new Set(['KeyA','KeyD','KeyW','KeyS','ArrowLeft','ArrowRight','ArrowUp','ArrowDown']);
const SHIFT = new Set(['ShiftLeft','ShiftRight']);
function keyboardAxis(keys: Set<string>): Vec2 | null {
  const axis = (key: string,arrow: string) => Number(keys.has('Key'+key) || keys.has('Arrow'+arrow));
  const x = axis('D','Right') - axis('A','Left');
  const y = axis('S','Down') - axis('W','Up');
  const length = Math.hypot(x,y);
  return length ? {x:x/length,y:y/length} : null;
}

class MotionLabSandbox implements MotionLabSandboxHandle {
  private readonly opts: SandboxOptions = {
    control:'player', formation:'all', humanSolver:'projected-3d', petSolver:'families-v2',
    autoRun:true, skip:false, speed:1, outfit:DEFAULT_SANDBOX_OUTFIT, overlay:false, ...DEFAULT_TUNING,
  };
  private readonly scope = new SceneScope();
  private readonly runtime = new SceneRuntime({
    sceneId:SCENE, sessionId:SCENE, scope:this.scope,
    cameraBounds:{worldMinX:0,worldMaxX:width,worldMinY:0,worldMaxY:height,defaultViewW:width,viewH:height,cameraAxes:'fixed'},
  });
  private readonly nav = navigation(this.runtime);
  private readonly session = new MoveSession(()=>this.time);
  private readonly walker = new PlayerWalker(spawn.player,{
    ...this.nav.forActor('player'), session:this.session,
    actorYield:req => this.list.map(a=>a.requestYield(req)).some(Boolean),
  });
  private readonly taps = new GroundTapRecognizer();
  private readonly keys = new Set<string>();
  private readonly view: View;
  private readonly footprints: FootprintLayer;
  private readonly readout: SandboxReadout;
  private readonly actors: Record<Target,SandboxActor>;
  private readonly list: SandboxActor[];
  private readonly depths = new Map<Element,{sortY:number;order:number}>();
  private readonly movers: Element[];
  private readonly observer: MutationObserver;
  private svgRebuilds = 0;
  private lastPet: PetKind = 'cat';
  private time = 0;
  private follow = false;
  private disposed = false;

  constructor(host:HTMLElement, private readonly content:Content) {
    Object.assign(this.opts,tuningSessions.get(host));
    this.scope.own(()=>{
      const {walkArmPct,runArmPct,runXPct,runYPct} = this.opts;
      tuningSessions.set(host,{walkArmPct,runArmPct,runXPct,runYPct});
    });
    this.view = createSandboxView(host,this.scope,SANDBOX_MAP,patch=>this.configure(patch),id=>this.quick(id));
    this.footprints = new FootprintLayer(this.view.groundFx);
    this.readout = new SandboxReadout(this.view);
    obstacles.forEach(({id,sortY},order)=>this.depths.set(this.view.obstacles.get(id)!,{sortY,order}));
    this.actors = Object.fromEntries(TARGETS.map(id=>[id,this.mountActor(id)])) as Record<Target,SandboxActor>;
    this.list = Object.values(this.actors);
    this.movers = this.list.map(a=>a.node.root);
    this.observer = new MutationObserver(records=>this.svgRebuilds += records.length);
    for (const {node} of this.list) this.observer.observe(node.artEl,{childList:true,subtree:true});
    this.scope.own(()=>this.observer.disconnect());
    this.input();
    this.reset();
    this.runtime.onTick(dt=>this.tick(dt));
    this.runtime.onCommit(()=>this.commit());
    this.runtime.enter();
  }

  private mountActor(id:Target): SandboxActor {
    const content = this.content;
    const node = id === 'player' ? sandboxHumanNode(content,sandboxCostume(this.opts.outfit))
      : createPetActorNode(content,{kind:id},{content,cls:'room-pet',assetKey:id,attrs:{'data-sandbox-actor':id}});
    const actor = new SandboxActor(id,this.nav.forActor(id),node,this.footprints,this.walker,content);
    this.view.world.append(node.root);
    this.depths.set(node.root,actor.depth);
    return actor;
  }

  private get controlled() { return this.actors[this.opts.control]; }

  private reset(): void {
    this.keys.clear();
    this.taps.clear();
    this.follow = false;
    this.time = this.svgRebuilds = 0;
    this.session.reset();
    this.session.style = this.opts.skip ? 'skip' : 'normal';
    this.footprints.clear();
    this.readout.reset();
    for (const actor of this.list) {
      actor.reset();
      actor.track(this.time,this.opts,this.nav.landing);
    }
    this.view.sync(this.opts);
    this.commit();
  }

  private configure(patch: Partial<SandboxOptions>): void {
    if (this.disposed) return;
    if (Object.keys(patch).every(key => key in DEFAULT_TUNING)) {
      // 滑动只重画当前相位。保持寻路、按键、足迹及测量窗口连续，不推进模拟时钟。
      Object.assign(this.opts,patch);
      this.view.syncTuning(this.opts);
      if (this.opts.humanSolver === 'projected-3d' && (patch.walkArmPct !== undefined || patch.runArmPct !== undefined)) {
        this.actors.player.commit(this.opts);
      }
      return;
    }
    const prev = this.opts;
    const next = {...prev,...patch};
    if (patch.formation === 'none') next.control = 'player';
    else if (next.control !== 'player') {
      this.lastPet = next.control;
      if (next.formation === 'none') next.formation = 'one';
    }
    if (prev.control !== next.control) {
      this.keys.clear();
      for (const actor of this.list) actor.stop();
      this.follow = next.control === 'player';
    }
    if (prev.outfit !== next.outfit) this.actors.player.dress(next.outfit,this.content);
    if (prev.skip !== next.skip) {
      this.session.style = next.skip ? 'skip' : 'normal';
      if (this.walker.dest) this.walker.moveTo(this.walker.dest,{arrivalFacing:'keep_last',jogThreshold:next.autoRun ? undefined : Infinity});
    }
    Object.assign(this.opts,next);
    for (const a of this.list) {
      a.show(a.id === 'player' || next.formation === 'all' || (next.formation === 'one' && a.id === this.lastPet));
    }
    this.taps.clear();
    this.readout.reset();
    this.view.sync(this.opts);
  }

  private input(): void {
    const {stage} = this.view;
    this.scope.listen(stage,'click',e=>{
      const event = e as MouseEvent;
      const p = this.runtime.clientToWorld(stage,event,0);
      if (p) this.tap(p,event.timeStamp,pointerKind(event));
    });
    this.scope.listen(stage,'pointercancel',()=>this.taps.clear());
    this.scope.listen(window,'keydown',e=>this.keyDown(e));
    this.scope.listen(window,'keyup',e=>{
      if (this.keys.delete(e.code) && DIRECTIONS.has(e.code) && !keyboardAxis(this.keys)) this.controlled.stop();
    });
    const release = ()=>{
      if (keyboardAxis(this.keys)) this.controlled.stop();
      this.keys.clear();
      this.taps.clear();
    };
    this.scope.listen(window,'blur',release);
    this.scope.listen(document,'visibilitychange',release);
  }

  private keyDown(e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const {code} = e;
    if (code === 'Escape') return this.view.closeTuning();
    const field = e.target instanceof Element && e.target.closest('select,input,textarea');
    if (field && !(field.matches('input[type="range"]') && (/^Key[WASD]$/.test(code) || SHIFT.has(code)))) return;
    // 重置或点地面已清空键盘意图，按住旧键产生的系统重复事件不能重新接管角色。
    if (e.repeat) { if (this.keys.has(code)) e.preventDefault(); return; }
    if (DIRECTIONS.has(code) || SHIFT.has(code)) {
      const prior = keyboardAxis(this.keys);
      this.keys.add(code);
      if (DIRECTIONS.has(code) && (!prior || !keyboardAxis(this.keys))) this.controlled.stop();
      this.taps.clear();
    } else if (code === 'Space' && this.opts.control === 'player') this.configure({skip:!this.opts.skip});
    else if (code === 'Tab') {
      if (this.opts.control === 'player') this.setSolvers({human:this.opts.humanSolver === 'projected-3d' ? 'legacy-2d' : 'projected-3d'});
      else this.setSolvers({pet:this.opts.petSolver === 'families-v2' ? 'legacy' : 'families-v2'});
    } else if (/^Digit[1-5]$/.test(code)) this.setControl(TARGETS[Number(code.slice(-1))-1]);
    else return;
    e.preventDefault();
  }

  private tap(point:Vec2, at:number, pointer:string): void {
    if (this.disposed) return;
    this.keys.clear();
    const actor = this.controlled;
    const {grid,mask,segmentAllowed} = actor.nav;
    const dest = nearestPassablePoint(grid,point,mask);
    if (!dest) return this.readout.target(point,this.time,true);
    const tap = {...point, map:SCENE, at, pointer};
    if (actor.id === 'player') {
      this.follow = true;
      let blocked = false;
      groundTap(this.walker,this.taps,tap,req=>this.walker.moveTo(dest,{
        ...req, arrivalFacing:'keep_last', jogThreshold:this.opts.autoRun ? undefined : Infinity,
        onUnreachable:()=>{ blocked = true; this.readout.target(point,this.time,true); },
      }));
      if (!blocked) this.readout.target(this.walker.dest ?? dest,this.time);
      return;
    }
    const run = this.taps.tap(tap) === 'double';
    const path = findPathDetailed(grid,actor.motion,dest,{mask,segmentAllowed,footprintRadius:actor.nav.collision.footprint.radius});
    actor.stop();
    if (path.status !== 'path' && path.status !== 'reached') return this.readout.target(point,this.time,true);
    actor.motion.path = path.path;
    actor.motion.jogging = run;
    this.readout.target(path.dest,this.time);
  }

  private quick(action:SandboxAction): void {
    if (action === 'armReset') return this.configure(DEFAULT_TUNING);
    if (action === 'reset') return this.reset();
    if (action === 'water') {
      this.setControl('duck');
      const {x,y} = this.controlled.swimming ? spawn.duck : {x:920,y:540};
      return this.tapWorld(x,y);
    }
    this.setControl('player');
    this.controlled.stop();
    this.keys.clear();
    this.follow = true;
    if (action === 'detour') return this.tapWorld(180,200,{double:true});
    const go = (p:Vec2,onArrive?:()=>void)=>{
      this.readout.target(p,this.time);
      this.walker.moveTo(p,{arrivalFacing:'keep_last',jogThreshold:Infinity,onArrive});
    };
    go({x:980,y:390},()=>go(spawn.player));
  }

  private tick(dtMs:number): void {
    const dt = Math.min(50,dtMs*this.opts.speed);
    this.time += dt;
    const dir = keyboardAxis(this.keys);
    const run = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    if (dir && this.opts.control === 'player') this.follow = true;
    for (const actor of this.list) {
      actor.advance(dt,actor === this.controlled ? dir : null,run,this.follow,this.opts);
      actor.track(this.time,this.opts,this.nav.landing);
    }
  }

  private commit(): void {
    this.footprints.commit(this.time);
    for (const actor of this.list) actor.commit(this.opts);
    this.view.avoidPlayer(this.actors.player.motion);
    incrementalSortLayerChildren(this.view.world,node=>this.depths.get(node)!,this.movers);
    this.readout.update(this.controlled,this.time,this.opts);
  }

  getState(): SandboxState {
    this.svgRebuilds += this.observer.takeRecords().length;
    const actors = Object.fromEntries(this.list.map(a=>[a.id,a.snapshot()])) as SandboxState['actors'];
    return {...this.opts, actors, timeMs:this.time, footprints:this.footprints.activeCount,
      splashes:this.footprints.splashCount, svgRebuilds:this.svgRebuilds, cadenceHz:this.readout.cadenceHz,
      supportFootSlipPct:this.readout.slipPct, kneeDeg:this.readout.kneeDeg};
  }

  tapWorld(x:number,y:number,opts?:{double?:boolean}): void {
    this.taps.clear();
    this.tap({x,y},this.time,'bridge');
    if (opts?.double) this.tap({x,y},this.time,'bridge');
  }

  setControl(control:Target): void { this.configure({control}); }
  setSolvers({human,pet}:Parameters<MotionLabSandboxHandle['setSolvers']>[0]): void {
    this.configure({humanSolver:human ?? this.opts.humanSolver,petSolver:pet ?? this.opts.petSolver});
  }
  setSpeed(speed:SandboxOptions['speed']): void { this.configure({speed}); }
  setOutfitPreset(outfit:SandboxOptions['outfit']): void { this.configure({outfit}); }

  stepFrames(n:number,dtMs=1000/60): SandboxState {
    if (!this.disposed && Number.isSafeInteger(n) && dtMs > 0 && Number.isFinite(dtMs)) {
      for (let i=0; i<n; i++) {
        this.tick(dtMs);
        this.commit();
      }
    }
    return this.getState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.walker.cancel('scene');
    this.footprints.clear();
    this.scope.dispose();
  }
}

export function mountMotionLabSandbox(host:HTMLElement,content:Content): MotionLabSandboxHandle {
  return new MotionLabSandbox(host,content);
}
