import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../core/scene/navigation/spatialAnchors';
import { GRIP_IDS, PALM_OFFSET, limbScaleFor, type GripId } from '../../../renderers/actor/limbs';
import { BONES, REST,type ArmSolution,type HandSide } from '../../../core/scene/movement/upperLimb';
import type { LimbPose } from '../../../renderers/actor/limbs';
import type { ActorGesture, CharacterProp } from '../../../renderers/actor/character';
import type { Content } from '../../../core/content';
import type { Appearance, BodyType, FacingDir, HumanBodyProfileId, Look, Outfit, PetKind } from '../../../core/types';
import { DEFAULT_OUTFIT } from '../../../core/save/default';
import { ActorMotionController, human, validateProfile, animals, type ActorGaitState } from '../../../core/scene/movement/actorMotion';
import { animalPose, petLegReach, type PetLegRest } from '../../../core/scene/movement/animalSolver';
import { perspectiveSpeedScale } from '../../../core/scene/movement/biomechanics';
import { GAIT_SPECS, REDUCED_MOTION_GAIT_SCALE, footCyclePhase, footGrounded, gaitViewOf, type GaitKind } from '../../../core/scene/movement/gait';
import { PET_SPECIES_GAIT, PET_ALL_ACTIONS, PET_CANVAS_UNITS_PER_WORLD } from '../../../core/scene/actor/petSpecies';
import { HUMAN_BODY_PROFILES, renderCharacter4DirInner, renderCharacterRigPartSources, type CharacterRenderOptions, type CharacterRigPartSources } from '../../../renderers/actor/character';
import { renderPet4DirInner } from '../../../renderers/actor/pets';
import { motionOn } from '../../feedback';

/** 画布前后手臂槽位 a/b 到解剖左右手的映射（纯函数，供握点误差计算） */
function armHandMappingForFacing(facing: FacingDir): Readonly<Record<'a' | 'b', 'left' | 'right'>> {
  const view = gaitViewOf(facing);
  const nearHand: 'left' | 'right' = view === 'front' ? 'right' : view === 'back' ? 'left' : facing === 'left' ? 'left' : 'right';
  return { a: nearHand, b: nearHand === 'left' ? 'right' : 'left' };
}

/** 世界比例下每个世界单位在角色画布里占的像素；体型预设的整身缩放要除回去 */
function pxPerUnitOf(root: Element): number {
  const raw = root.querySelector('.layer-body-profile')?.getAttribute('data-body-profile') as keyof typeof HUMAN_BODY_PROFILES | null;
  const scale = Number(root.closest?.('[data-actor-scale]')?.getAttribute('data-actor-scale')) || 0.265;
  return 1 / scale / (raw && HUMAN_BODY_PROFILES[raw] ? HUMAN_BODY_PROFILES[raw].widthScale : 1);
}

/**
 * 76 号阶段 3：Motion Lab 已切纯 Pixi 单轨，生产代码不再 import 或实例化旧 2D DOM 步态绑定器。
 * 仅测试通道（60 号采集宿主、Node 尺子单测）可通过 setMotionLabDomGeometryProbeFactory 显式注入
 * 测试探针（实现在 tests/probes/rigDomGeometryProbe.ts），由探针驱动 DOM transform 供几何采集比对。
 */
export interface MotionLabDomGeometryProbe {
  readonly riggable: boolean;
  inspect?: (side: HandSide, solution: ArmSolution) => void;
  apply(state: ActorGaitState | null, facing: FacingDir | undefined, actionMs?: number): void;
}
export type MotionLabDomProbeFactory = (root: SVGGElement) => MotionLabDomGeometryProbe;

let externalProbeFactory: MotionLabDomProbeFactory | null = null;

export function setMotionLabDomGeometryProbeFactory(factory: MotionLabDomProbeFactory | null): void {
  externalProbeFactory = factory;
}

declare const __MOTION_COMMIT_SHA__: string | undefined;
declare const __MOTION_SOURCE_DIGEST__: string | undefined;

export interface LabTelemetry {
  readonly speedU: number;
  readonly cadenceHz: number;
  readonly cumulativePhase: number;
  readonly phase: number;
  readonly supportLimbs: readonly string[];
  readonly airborne: boolean;
  readonly unprojectedBoneLengths: Readonly<Record<string, number>>;
  /** 支撑期足端相对触地点的最大二维世界漂移（世界单位，同时含 worldX / worldY） */
  readonly supportFootDriftU: number;
  readonly supportFootDriftXU: number;
  readonly supportFootDriftYU: number;
  /** 支撑滑步占比（%）：已完成支撑窗内「足端最大二维世界漂移 / 该窗根的屏幕世界行程」均值 */
  readonly supportFootSlipPct: number;
  /** 各展示朝向的支撑统计（driftU 世界单位，slipPct 为 %；尚无完成支撑窗时 slipPct 为 null） */
  readonly supportByDir: Readonly<Record<string, { readonly driftU: number; readonly slipPct: number | null }>>;
  readonly jointConnectionError: number | null;
  readonly gripPointError: number | null;
  readonly domWrites: number;
  readonly totalDomWrites: number;
  readonly svgRebuilds: number;
}

/**
 * 60 号 §4 采集桥读出的一个点，在角色画布坐标里（人物 320×400，宠物各自的画布）。
 * 这个朝向的画面里没有显示这个节点时拿不到坐标：visible = false，x / y 是 NaN（不拿 0 冒充）。
 */
export interface LabAnchor {
  readonly id: string;
  readonly kind: 'joint' | 'paw' | 'part' | 'mark';
  readonly x: number;
  readonly y: number;
  readonly space: 'svg';
  readonly visible: boolean;
  /** 手臂和腿是 a（画布左）还是 b（画布右）；爪是序号 */
  readonly limb?: string;
  readonly side?: string;
  readonly meta?: Readonly<Record<string, number | string>>;
}

/** 定到一个相位后取到的一帧：画面和关节读数来自同一次渲染（renderSeq 相同） */
export interface LabFrame {
  readonly facing: FacingDir;
  readonly phase: number;
  readonly q: number;
  readonly renderSeq: number;
  readonly anchors: readonly LabAnchor[];
  readonly svg: string;
}

export interface LabClipFrame {
  /** 这一帧实际画进录像的时刻（录制时钟，毫秒） */
  readonly tMs: number;
  /** 按标称帧率它本该到达的时刻 */
  readonly scheduledMs: number;
  readonly seq: number;
}

/** 一段真实连续录像：每个动画帧都录了进去，带回每帧时序 */
export interface LabClip {
  readonly mime: 'video/webm' | 'video/mp4';
  readonly bytes: Uint8Array;
  /** 同一份录像的 base64（页面求值只带得回普通数据） */
  readonly bytesBase64: string;
  readonly frames: readonly LabClipFrame[];
  readonly nominalFps: number;
  readonly fps: number;
  /** 播放倍率：1 原速；0.25 = 用四分之一速度真实录下来的慢放 */
  readonly speed: number;
  readonly cycles: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
}

/** 步态参数（和面板「运动参数」里的滑块一一对应） */
export interface LabGaitSpec {
  readonly stride?: number;
  readonly rate?: number;
  readonly armSwing?: number;
  readonly elbow?: number;
  readonly lag?: number;
  readonly wrist?: number;
  readonly palmWidth?: number;
  readonly bob?: number;
  readonly sway?: number;
  readonly stance?: number;
  readonly hind?: number;
}

export interface LabViewSpec {
  /** null = 回到四向；给了就只出这一个朝向 */
  readonly facing?: FacingDir | null;
  readonly zoom?: number;
  readonly focus?: string;
  readonly overlay?: string;
}

/**
 * pointsOf 的一个参考点：节点自身用户坐标里的一个点、节点某个属性里的 "x,y"、或节点包围盒的中心 / 底边中点。
 * 底边中点给「从肩垂下来、另一头在下面」的部件用（袖口那一头）。
 */
export type LabPointRef =
  | { readonly x: number; readonly y: number }
  | { readonly attr: string }
  /** 路径 d 的起点 / 终点（生产袖片描边每帧写 `M x0 y0 L x1 y1`，节点自身用户坐标） */
  | { readonly path: 'start' | 'end' }
  | 'bbox-center'
  | 'bbox-bottom';

/**
 * pointsOf 的一次查询：按选择器取这个朝向里**露出来**的全部节点，原样带回若干属性，
 * 并把每个节点上的若干参考点换算成角色画布坐标（和 anchorsOf / marksOf 同一个空间）。
 * 通用读取：服饰片、宠物腿挂点这类「没有关节锚点、但要按合同量距离」的部件都用它，不为每种部件加一个专用方法。
 */
export interface LabPointQuery {
  readonly selector: string;
  /** 原样带回的属性（读不到 = 空串） */
  readonly attrs?: readonly string[];
  /** 参考点名 → 参考点 */
  readonly points: Readonly<Record<string, LabPointRef>>;
  /** 参考点所在的坐标系：默认 'self'（节点自身用户坐标）；'parent' = 父节点的用户坐标（静止点经父节点矩阵） */
  readonly space?: 'self' | 'parent';
}

export interface LabPointNode {
  /** 这个节点在选择器匹配里的序号（文档序） */
  readonly index: number;
  readonly attrs: Readonly<Record<string, string>>;
  /** 每个参考点：拿不到矩阵或属性时 visible = false、x / y 是 NaN（不拿 0 冒充） */
  readonly points: Readonly<Record<string, { readonly x: number; readonly y: number; readonly visible: boolean }>>;
}

/** D09 遮挡的一条层规则：前层 / 后层节点在本朝向里各由一个选择器唯一定位（同一次真实渲染） */
export interface LabLayerRule {
  readonly frontId: string;
  readonly backId: string;
  readonly frontSelector: string;
  readonly backSelector: string;
}

/** 一层节点的真实渲染状态（全部来自此刻 DOM / 计算样式；paintIndex = 文档序先序，越大越晚画 = 越靠上） */
export interface LabLayerNodeInfo {
  readonly id: string;
  readonly selector: string;
  readonly paintIndex: number;
  readonly visible: boolean;
  /** 沿祖先链乘起来的有效 opacity（0..1） */
  readonly opacity: number;
  /** 角色画布坐标的轴对齐包围盒（和锚点同一个空间） */
  readonly bbox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** 一对前后层的遮挡证据：DOM 顺序 + 可见性 / 有效透明度 + 重叠区像素 alpha（只栅格化前层，真实解码后采样） */
export interface LabLayerEvidence {
  readonly frontId: string;
  readonly backId: string;
  readonly frontPaintsAbove: boolean | null;
  readonly frontVisible: boolean;
  readonly backVisible: boolean;
  readonly frontOpacity: number;
  readonly backOpacity: number;
  readonly overlapAlpha: { readonly coverage: number; readonly meanAlpha: number } | null;
  readonly front: LabLayerNodeInfo;
  readonly back: LabLayerNodeInfo;
  readonly overlap: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
}

/** 宠物采集桥读到的一个锚点：id / 坐标口径和 Node 通道（adapters/pet.ts）一致，坐标是宠物画布（svg）单位 */
export interface LabPetAnchor {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

/**
 * 宠物采集桥的一帧读出（真实 DOM，不改节点，和 Node 通道的 PetLabAdapter.observeFrame 同一组口径）：
 * - anchors：爪 / 腿根 / 膝 / 踝 / 躯干挂点 / 头颈 / 尾根 / 耳根 / 翼根；
 * - lifts：每只爪的抬起量（静止爪心经父节点矩阵的 y − 渲染爪心的 y）；
 * - angles：从 transform 的 rotate 与渲染出的腿根→踝方向读出的关节角；
 * - profileDistance / cycleMs：真实运动控制器当前用的名义步距和周期（和 Lab 读数同源）。
 */
export interface LabPetObservation {
  readonly species: string;
  readonly facing: FacingDir;
  readonly viewName: 'front' | 'side' | 'back';
  readonly anchors: readonly LabPetAnchor[];
  readonly lifts: Readonly<Record<string, number>>;
  readonly angles: Readonly<Record<string, number>>;
  readonly profileDistance: number;
  readonly cycleMs: number;
  /** 控制器的二级时间状态（动物尾巴 / 耳朵的慢摆用 state.time / state.energy，和相位无关）：连续回放会累积真实时间，
   *  固定相位 seek 重置成 0；Node 通道对照时同步这两个数才能对齐时间驱动的关节角 */
  readonly secondaryTimeSec: number;
  readonly secondaryEnergy: number;
}

/** 连续录像的标称帧率 */
const CLIP_FPS = 60;

export function mountMotionLab(app: HTMLElement, content:Content, opts?: { domGeometryProbeFactory?: MotionLabDomProbeFactory }) {
  const domProbeFactory: MotionLabDomProbeFactory | null = opts?.domGeometryProbeFactory ?? externalProbeFactory;
  // 纯 Pixi 单轨：默认始终 Pixi 2.5D 上屏；仅显式注入 DOM 几何探针的测试采集通道默认保留 SVG 探针画面供逐帧几何采集。
  let labRenderMode: 'svg' | 'pixi' = domProbeFactory ? 'svg' : 'pixi';
  const panel=document.createElement('section');
  panel.style.cssText='position:fixed;inset:0;z-index:99999;background:#fff8ed;color:#39325c;padding:4vh 4vw;overflow:auto;font:16px system-ui';
  panel.innerHTML=`<h1>Motion Lab · 步态观察</h1><style>section[data-lab] :is(button,select){margin:4px;padding:10px;border-radius:12px;background:white;border:1px solid #99659b;color:#563556;font:inherit}section[data-lab]>svg{overflow:hidden}section[data-lab] .room-character,section[data-lab] .room-pet{animation:none}</style>`;
  panel.dataset.lab='56';
  app.replaceChildren(panel);
  function select(label:string, values:string[]) {
    const el=document.createElement('select');
    el.ariaLabel=label;
    for(const value of values) el.add(new Option(value,value));
    panel.append(label,el);
    return el;
  }
  function button(name:string, run:()=>void) {
    const b=document.createElement('button');
    b.textContent=name;b.onclick=run;panel.append(b);return b;
  }
  const who=select('角色',['player','boy',...Object.keys(HUMAN_BODY_PROFILES),...Object.keys(animals)]);
  const gestures:ActorGesture[]=['none','cover_eyes','pat','brush','bath_scrub','hug_teddy','give_toy','hold_box','scan','offer_cash','laser_point','point','steer','tap_card'];
  const mode=select('动作',['walk','run','skip','swim','hug','sit','stand','wave','jump','twirl','floorSit','hold_hand',...gestures.slice(1)]);
  const equipment=select('装备',['none','left open','right open','left folded','right folded','left wand','right wand','left rocket','right rocket','bag L','bag R','both','back','cart','basket','tray','box','trolley']);
  const speed=select('速度',['1','0.5','0.25']);
  const zoom=select('倍率',['3','2','1']);
  const count=select('数量',['四向','1','10','30','60']);
  const behavior=select('行为',['默认',...PET_ALL_ACTIONS.map(a=>a.id)]);
  const ground=select('地面',['home_wood','indoor_tile','paving']);
  const costume=select('外观',['默认','短发赤脚','shirt_blue','换色']);
  /** 60 号 §4 采集桥写入的外观覆盖（任意 16 槽穿搭），用于逐帧视觉验收；为空时按上面的下拉框 */
  let outfitOverride: Partial<Outfit> | null = null;
  const scene=document.createElementNS('http://www.w3.org/2000/svg','svg');
  scene.setAttribute('viewBox','0 0 1120 460');
  scene.style.cssText='display:block;width:100%;max-height:58vh;margin:12px auto';
  const slider=document.createElement('input');
  slider.type='range';slider.min='0';slider.max='1024';slider.style.width='65%';
  slider.ariaLabel='步态相位';
  const readout=document.createElement('output');
  const details=document.createElement('pre');
  details.style.cssText='white-space:pre-wrap;font:14px monospace';
  let rest:LimbPose|undefined;
  const live:Partial<Record<HandSide,ArmSolution>>={};
  let q=0;
  const moving=()=>['walk','run','skip','swim'].includes(mode.value);
  const duration=()=>mode.value==='jump'?700:mode.value==='wave'?1500:1800;
  const dirs=['right','left','down','up'] as const;
  let rigs:(MotionLabDomGeometryProbe|null)[]=[];
  /** 采集桥只看一个朝向时记在这里（null = 照下拉框的数量出四向或网格） */
  let soloDir:FacingDir|null=null;
  /** 和 rigs 同序：每个画面的朝向、它的根节点 */
  let rigDirs:readonly FacingDir[]=[];
  let rigRoots:readonly SVGGElement[]=[];
  /** 每画一帧加一：取 SVG 或截图时记下它是第几次渲染，画面和同一帧的关节读数才能对上 */
  let renders=0;
  const controller=new ActorMotionController();
  let phase=0,playing=true,prev=0;
  const species=()=>Object.hasOwn(animals,who.value)?who.value as PetKind:undefined;
  const kind=():GaitKind=>mode.value==='run'?'run':mode.value==='skip'&&!species()?'skip':'walk';
  const shoes=select('鞋袜',['默认','bare','sock','shoe','sock_shoe']);
  const tone=select('肤色',['peach','cream','honey','cocoa']);
  const eyeTone=select('瞳色',['violet','brown','blue','green']);
  const glove=select('手套',['无','gloves_magic']);
  const grip=select('手形',['自动',...GRIP_IDS]);
  const preset=select('参数',['56','54']);
  const focus=select('局部',['全身','左臂 ×3','右臂 ×3','腕 ×2','腕 ×3','踝 ×2','踝 ×3']);
  const direction=select('特写朝向',['down','up','left','right']);
  const overlay=select('标记',['关闭','关节与握点']);
  const controls=document.createElement('details');
  controls.innerHTML='<summary>运动参数</summary>';
  panel.append(controls);
  function range(label:string,min:number,max:number,step:number,value:number){
    const el=document.createElement('input');
    el.type='range';el.ariaLabel=label;
    Object.assign(el,{min,max,step,value});
    const out=document.createElement('output');
    const row=document.createElement('label');
    row.style.display='inline-block';
    row.append(label,el,out);
    controls.append(row);
    el.oninput=()=>{out.value=el.value;build();};
    return el;
  }
  function handControls(side:string){
    const intent=select(side+'手意图',['自动','自定义','bag','umbrella','folded','wand',...GRIP_IDS]);
    controls.append(intent);
    const abduction=range(side+'肩外张',0,30,.5,REST.abduction);
    const swing=range(side+'肩摆',-45,45,.5,REST.swing);
    const flex=range(side+'肘屈',0,120,1,REST.flex);
    const twist=range(side+'前臂轴旋',-90,90,1,REST.twist);
    const wrist=range(side+'腕屈',-20,20,1,0);
    const curl=range(side+'指卷曲',0,1,.01,REST.curl);
    for(const el of [abduction,swing,flex,twist,wrist,curl]) el.addEventListener('input',()=>{intent.value='自定义';},true);
    intent.onchange=build;
    return {intent,angles:()=>intent.value==='自定义'?{abduction:+abduction.value,swing:+swing.value,flex:+flex.value,twist:+twist.value,wrist:+wrist.value,curl:+curl.value}:undefined};
  }
  const left=handControls('左'),right=handControls('右');
  function preview(){
    const angles={left:left.angles(),right:right.angles()};
    const custom=(side:typeof left)=>GRIP_IDS.find(id=>id===side.intent.value);
    const grips={left:custom(left),right:custom(right)};
    return {angles:angles.left||angles.right?angles:undefined,grips:grips.left||grips.right?grips:undefined};
  }
  const stride=range('步距',19,36,1,GAIT_SPECS.walk.stride), rate=range('速度%',75,110,1,100);
  const arm=range('摆臂',0,45,1,GAIT_SPECS.walk.armSwing), elbow=range('屈肘',0,100,1,GAIT_SPECS.walk.elbow), lag=range('滞后',0,.15,.01,GAIT_SPECS.walk.lag??0);
  const wrist=range('腕角',-12,12,1,GAIT_SPECS.walk.wrist??1), palm=range('掌宽',.5,1,.05,.65);
  const bob=range('起伏',0,7,.1,GAIT_SPECS.walk.bob), sway=range('重心',0,4,.1,GAIT_SPECS.walk.sway??1.5);
  let customWidth=false;
  palm.addEventListener('input',()=>{customWidth=true;},true);
  const stance=range('前足支撑',.1,.95,.01,.65), hind=range('后足支撑',.1,.95,.01,.65);
  const ears=range('耳幅',0,30,1,12), tail=range('尾幅',0,30,1,11), hz=range('次级 Hz',0,2,.01,.67);

  /**
   * 侧视腿的静止几何，按物种缓存：和 animalRig.bind 读同一组 data-*（data-origin / data-socket / data-bone / data-ankle-off，
   * 缺省值也照它），只有侧视把行程画成水平位移，腿够不够得着只按它的腿算。resetControls 在 build 之前跑，画面里还是
   * 上一个物种的美术，所以这里自己渲染一份不挂上页面的美术来读（和 doc57.pet adapter 的 readPetRigTable 同一个做法）；
   * 关节脚的几何只跟物种有关，每个物种读一次就够。
   */
  const sideLegs=new Map<PetKind,readonly PetLegRest[]>();
  function legsOf(pet:PetKind):readonly PetLegRest[] {
    const cached=sideLegs.get(pet);
    if(cached) return cached;
    const holder=document.createElementNS('http://www.w3.org/2000/svg','g');
    holder.innerHTML=renderPet4DirInner(pet,content.petDef(pet)!);
    const legs=Array.from(holder.querySelectorAll('.pet-view-side[data-pose="upright"] [data-paw]'),el=>{
      const [x,y]=el.getAttribute('data-origin')!.split(',').map(Number);
      const [sx,sy]=(el.getAttribute('data-socket')??`${x},${y-14}`).split(',').map(Number);
      return {index:Number(el.getAttribute('data-paw')),x,y,sx,sy,bone:Number(el.getAttribute('data-bone')??11),ankleOff:Number(el.getAttribute('data-ankle-off')??2.2)};
    });
    sideLegs.set(pet,legs);
    return legs;
  }
  function resetControls(){
    const k=kind(), pet=species(), baseline=preset.value==='54';
    const spec=GAIT_SPECS[k];
    const p=pet?animals[pet][+(k==='run')]:undefined;
    const old={walk:[24,25,25,1.2],run:[34,40,95,2.6],skip:[26,45,65,6]}[k];
    // 宠物的默认步距 = 腿够得着的行程：游戏里 animalRig.useReachableProfile 把 petLegReach 的结果装进控制器（03b8cb54），
    // 原始行程够不着的档位（猫走 30 → 27.65、狗走 36 → 27.41 ……）周期被缩短、步频提高、地面速度不变。Lab 里 configure()
    // 显式设了 profile，rig 只夹爪的摆幅、不改行程——滑块停在 animals 表的原始值时，读数（行程 · 速度 · 步/s）是原始数，
    // 腿却只扫够得着的那一段。默认值改成同一个 petLegReach 的 distance，读数和腿才是一回事。
    // 滑块还得停得住这个数：下限不能高于它（鸭走 19.79 < 20 会被夹成 20）、步进细到 0.01（整数步进会把 27.65 取成 28）。
    // 鸭泳例外：没有地面支撑，游戏里不装可达行程、按 animals 表原来的周期游，这里也照原始值
    const swim=mode.value==='swim';
    const strideDefault=pet&&p?(swim?p.distance:petLegReach(pet,k==='run',legsOf(pet)).distance):baseline?old[0]:spec.stride;
    const [min,max]=p?[Math.min(20,Math.floor(strideDefault)),54]:k==='walk'?[19,28]:k==='run'?[28,Math.max(36,spec.stride)]:[23,30];
    Object.assign(stride,{min,max,step:p?.01:1,value:strideDefault});
    arm.value=String(baseline?old[1]:spec.armSwing);
    elbow.value=String(baseline?old[2]:spec.elbow);
    bob.value=String(p?.bob??(baseline?old[3]:spec.bob));
    lag.value=baseline?'0':String(spec.lag??0);wrist.value=baseline?'0':String(spec.wrist??0);sway.value=baseline?'0':String(spec.sway??0);
    stance.value=String(p?.feet.find(f=>f.index===0)?.stance??spec.stance);
    hind.value=String(p?.feet.find(f=>f.index===2)?.stance??.6);
    ears.value=pet==='rabbit'?'18':pet==='dog'?'12':'4';
    tail.value=pet==='dog'?'21':pet==='cat'?'11':'4';
    hz.value=pet==='dog'?'.94':'.67';
    for(const el of [arm,elbow,lag,wrist,sway,palm]) el.disabled=!!pet;
    for(const el of [stance,hind,ears,tail,hz]) el.disabled=!pet;
    hind.disabled=!pet||pet==='duck';
    for(const el of controls.querySelectorAll('input')) el.nextElementSibling!.textContent=el.value;
  }
  function configureState(state:ActorGaitState){
    const pet=species(),k=kind();
    state.spec={...GAIT_SPECS[k],stride:+stride.value,armSwing:+arm.value,elbow:+elbow.value,lag:+lag.value,
      wrist:+wrist.value,sway:+sway.value,bob:+bob.value};
    if(preset.value==='54') state.spec={...state.spec,backSwing:k==='walk'?22:k==='run'?35:30};
    state.frequency=+hz.value;state.earAmplitude=+ears.value;state.tailAmplitude=+tail.value;
    if(pet){
      const p=animals[pet][+(k==='run')];
      state.profile={...p,distance:+stride.value,bob:+bob.value,feet:p.feet.map(f=>({...f,stance:f.index<2?+stance.value:+hind.value}))};
      validateProfile(state.profile,pet==='duck'?2:4);
    }else state.profile=human(k,state.spec);
  }
  function configure(){
    configureState(controller.state);
    for(const sim of rigSims) if(sim.ctrl!==controller) configureState(sim.ctrl.state);
  }
  /** 每个展示画面一套独立的模拟根与运动控制器：按各自朝向的真实 (dx, dy) 驱动 perspective25d 控制器 */
  interface RigSim { ctrl:ActorMotionController; x:number; y:number; now:number; ground:number }
  const DIR_VEC:Readonly<Record<FacingDir,readonly [number,number]>>={right:[1,0],left:[-1,0],down:[0,1],up:[0,-1]};
  let rigSims:RigSim[]=[];
  let rigWorldPerCanvas:number[]=[];

  // ── Pixi 2.5D 阶段一（仅 /lab/ 闭环） ──
  // 纯 Pixi 单轨懒加载 pixi.js / ActorPixiStage；仅测试探针采集模式下才使用 DOM SVG 呈现。
  type PixiStageMod=typeof import('../actor/actorPixiStage');
  type PixiStageInstance=Awaited<ReturnType<PixiStageMod['ActorPixiStage']['create']>>;
  type PixiRenderModeKey='svg'|'pixi';
  type PixiTimingsLike={solveMs:number;graphicsMs:number;renderMs:number;totalMs:number};
  type PixiSlotBuildMeta={
    bundleKey:string;
    bodyType:BodyType;
    look:Partial<Look>;
    opts:Omit<CharacterRenderOptions,'facing'|'pose'|'floorSit'|'still'>;
    armSwingScale:{left:number;right:number};
  };
  interface PixiBenchSample { rafNow:number; drawCpuMs:number; svgApplyMs:number; timings:PixiTimingsLike|null; domWrites:number }
  interface MotionLabExistingApi {
    setOutfit(patch:Partial<Outfit>|null):void;
    setAppearance(patch:Partial<Appearance>):void;
    setWho(id:string):void;
    setMode(id:string):void;
    setEquipment(id:string):void;
    setView(view:LabViewSpec):void;
    setBehavior(id:string):void;
    setPreset(id:string):void;
    setGait(spec:LabGaitSpec):void;
  }
  const RENDER_MODE_LABELS:Record<PixiRenderModeKey,string>={svg:'DOM 探针采集',pixi:'Pixi 2.5D'};
  const pixiModeValue=():PixiRenderModeKey=>labRenderMode;
  const pixiModeKeyFromInput=(raw:string):PixiRenderModeKey=>{
    if(raw==='svg'&&domProbeFactory)return 'svg';
    return 'pixi';
  };
  type PetPixiInstance=import('./motionLabPetPixi').MotionLabPetPixiRenderer;
  let petPixiRenderer:PetPixiInstance|null=null;
  let petPixiPromise:Promise<PetPixiInstance|null>|null=null;
  let pixiMod:PixiStageMod|null=null;
  let pixiModPromise:Promise<PixiStageMod>|null=null;
  let pixiStagePromise:Promise<PixiStageInstance>|null=null;
  let pixiStage:PixiStageInstance|null=null;
  let pixiStageError:string|null=null;
  let pixiSlotCount=0;
  let pixiDirtySlots=true;
  let pixiSyncChain:Promise<unknown>=Promise.resolve();
  const pixiBundleCache=new Map<string,CharacterRigPartSources>();
  let builtBaseTransform:string[]=[];
  let builtBaseSlot:Array<{x:number;y:number;scale:number}>=[];
  let builtPixiMeta:PixiSlotBuildMeta[]=[];
  const sliceFacingBySlot:Record<string,FacingDir>={};
  let lastSharedStateProof={ slotsCompared:0, identicalStateRefs:0 };
  let lastRafNow=performance.now();
  let benchSampler:((s:PixiBenchSample)=>void)|null=null;

  // 覆盖层 position:fixed 挂到 document.body（不包裹 scene、不改 section 直接子节点结构）。
  // 懒创建：仅首次进入 Pixi 单轨模式时才创建并 appendChild 到 document.body，
  // 保证测试探针采集模式（含无 document.body 的单测假 DOM 环境）挂载零额外 DOM、零 WebGL。
  let pixiViewportClip:HTMLDivElement|null=null;
  let pixiHost:HTMLDivElement|null=null;
  function ensurePixiOverlayDom():boolean {
    if(pixiViewportClip&&pixiHost)return true;
    if(typeof document==='undefined'||!document.body||typeof document.body.appendChild!=='function')return false;
    const clip=document.createElement('div');
    clip.style.cssText='position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;pointer-events:none;z-index:100000;display:none;';
    const host=document.createElement('div');
    host.style.cssText='position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;';
    clip.appendChild(host);
    document.body.appendChild(clip);
    pixiViewportClip=clip;
    pixiHost=host;
    return true;
  }

  function layoutPixiOverlay():void {
    const clip=pixiViewportClip,host=pixiHost;
    if (!clip || !host || pixiModeValue()==='svg') return;
    const sr=scene.getBoundingClientRect();
    const vb=scene.viewBox?.baseVal;
    if (!vb || vb.width<=0 || vb.height<=0 || sr.width<=0 || sr.height<=0) return;
    // 标准 xMidYMid meet 映射：直接把 scene 用户坐标 (u,v) 换算到视口像素，不依赖外层 <svg> getScreenCTM 原点差异
    const scale=Math.min(sr.width/vb.width,sr.height/vb.height);
    const cw=vb.width*scale,ch=vb.height*scale;
    const ox=sr.left+(sr.width-cw)/2,oy=sr.top+(sr.height-ch)/2;
    clip.style.left=`${ox}px`;
    clip.style.top=`${oy}px`;
    clip.style.width=`${cw}px`;
    clip.style.height=`${ch}px`;
    host.style.left=`${(0-vb.x)*scale}px`;
    host.style.top=`${(0-vb.y)*scale}px`;
    host.style.width=`${1120*scale}px`;
    host.style.height=`${460*scale}px`;
  }

  /** 同步 Pixi 覆盖层位置与场景画布：单轨模式下 scene 只作透明参考层，不显示 DOM 步态画面 */
  function applyPixiDomLayout():void {
    const modeKey=pixiModeValue();
    const pet=Boolean(species());
    const probeMode=modeKey==='svg'&&Boolean(domProbeFactory);
    for(let i=0;i<rigRoots.length;i++){
      const el=rigRoots[i]!;
      el.style.display='';
      const baseTf=builtBaseTransform[i];
      if(baseTf!==undefined&&el.getAttribute('transform')!==baseTf)el.setAttribute('transform',baseTf);
    }
    if(probeMode){
      scene.style.opacity='';
      scene.style.pointerEvents='';
      if(pixiViewportClip)pixiViewportClip.style.display='none';
      if(pixiStage)pixiStage.setCanvasVisible(false);
      petPixiRenderer?.setVisible(false);
      return;
    }
    ensurePixiOverlayDom();
    if(pixiViewportClip)pixiViewportClip.style.display='block';
    scene.style.opacity='0';
    scene.style.pointerEvents='none';
    if(pet){
      if(pixiStage)pixiStage.setCanvasVisible(false);
      if(petPixiRenderer){petPixiRenderer.attachTo(pixiHost!);petPixiRenderer.setVisible(true);}
      layoutPixiOverlay();
      return;
    }
    petPixiRenderer?.setVisible(false);
    if(pixiStage){pixiStage.setCanvasVisible(true);pixiStage.attachCanvas(pixiHost!);}
    layoutPixiOverlay();
  }

  async function ensurePixiReady():Promise<PixiStageInstance> {
    if(pixiStage)return pixiStage;
    if(pixiStagePromise)return pixiStagePromise;
    pixiModPromise??=import('../actor/actorPixiStage');
    const p=(async()=>{
      try{
        const mod=await pixiModPromise!;
        pixiMod=mod;
        const st=await mod.ActorPixiStage.create();
        if(!ensurePixiOverlayDom()||!pixiHost)throw new Error('Motion Lab Pixi 需要可用的 document.body 挂载覆盖层');
        st.attachCanvas(pixiHost);
        pixiStage=st;
        return st;
      }catch(err){
        pixiStagePromise=null;
        pixiStageError=err instanceof Error?err.message:String(err);
        throw err;
      }
    })();
    pixiStagePromise=p;
    return p;
  }

  function getOrBuildBundle(meta:PixiSlotBuildMeta):CharacterRigPartSources {
    const hit=pixiBundleCache.get(meta.bundleKey);
    if(hit)return hit;
    const made=renderCharacterRigPartSources(meta.look,content,meta.opts);
    if(pixiBundleCache.size>=8){
      const oldest=pixiBundleCache.keys().next().value;
      if(oldest!==undefined)pixiBundleCache.delete(oldest);
    }
    pixiBundleCache.set(meta.bundleKey,made);
    return made;
  }

  function syncPixiSlots():Promise<void> {
    const task=async():Promise<void>=>{
      if(pixiModeValue()==='svg'||species())return;
      const st=await ensurePixiReady();
      applyPixiDomLayout();
      const specs=[];
      const pet=species();
      for(let i=0;i<rigDirs.length;i++){
        const meta=builtPixiMeta[i];
        const base=builtBaseSlot[i];
        if(pet||!meta||!base)continue;
        specs.push({bundleKey:meta.bundleKey,bundle:getOrBuildBundle(meta),bodyType:meta.bodyType,slotX:base.x,slotY:base.y,slotScale:base.scale});
        const dir=rigDirs[i]??'right';
        sliceFacingBySlot[String(i)]=dir;
      }
      await st.syncSpecs(specs);
      pixiSlotCount=specs.length;
      pixiDirtySlots=false;
      st.resetWorldLocks();
    };
    const run=pixiSyncChain.then(task,task);
    pixiSyncChain=run.catch(()=>{});
    return run;
  }

  function headingDegOfDir(dir:FacingDir):number {
    return dir==='down'?0:dir==='right'?90:dir==='up'?180:-90;
  }

  function renderPixiFromLab(useWorldLock:boolean):PixiTimingsLike|null {
    const st=pixiStage;
    if(!st||pixiModeValue()==='svg'||species())return null;
    layoutPixiOverlay();
    const mScale=motionOn()?1:REDUCED_MOTION_GAIT_SCALE;
    const inputs=[];
    const n=Math.min(rigDirs.length,pixiSlotCount);
    let sameRef=0,compared=0;
    for(let i=0;i<n;i++){
      const sim=rigSims[i];
      const dir=rigDirs[i]??'right';
      const base=builtBaseSlot[i];
      const meta=builtPixiMeta[i];
      if(!sim||!base){continue;}
      // state 直接取该画面 2D rig.apply 使用的同一个 sim.ctrl.state（引用级共享，不新建控制器）
      const stRef=sim.ctrl.state;
      const headingDeg=headingDegOfDir(dir);
      const prevSlice=sliceFacingBySlot[String(i)]??dir;
      const sliceFacing=pixiMod?pixiMod.hystereticSliceFacing(headingDeg,prevSlice):dir;
      sliceFacingBySlot[String(i)]=sliceFacing;
      inputs.push({
        state:stRef,
        motionScale:mScale,
        headingDeg,
        sliceFacing,
        armSwingScale:meta?.armSwingScale,
        useWorldLock:useWorldLock&&moving(),
        visible:true,
        slotX:base.x,
        slotY:base.y,
        slotScale:base.scale,
      });
      compared++;
      if(stRef===sim.ctrl.state)sameRef++;
    }
    lastSharedStateProof={slotsCompared:compared,identicalStateRefs:sameRef};
    if(!inputs.length)return null;
    return st.renderFrame(inputs,{renderNow:true});
  }

  function ensurePetPixiReady():Promise<PetPixiInstance|null> {
    if(petPixiRenderer)return Promise.resolve(petPixiRenderer);
    if(petPixiPromise)return petPixiPromise;
    petPixiPromise=import('./motionLabPetPixi').then(async(mod)=>{
      const inst=await mod.MotionLabPetPixiRenderer.create(content);
      if(!petPixiRenderer)petPixiRenderer=inst;else inst.dispose();
      applyPixiDomLayout();
      return petPixiRenderer;
    }).catch((e:unknown)=>{pixiStageError=e instanceof Error?e.message:String(e);return null;});
    return petPixiPromise;
  }

  function petSlotsNow(){
    const pet=species();
    const slots:import('./motionLabPetPixi').LabPetSlotRenderSpec[]=[];
    if(!pet)return slots;
    const action=activeBehaviorAction();
    const color=costume.value==='换色'?'#cda277':undefined;
    for(let i=0;i<rigDirs.length;i++){
      const base=builtBaseSlot[i];
      const sim=rigSims[i]??rigSims[0];
      if(!base||!sim)continue;
      slots.push({
        x:base.x,y:base.y,scale:base.scale,facing:rigDirs[i]??'right',species:pet,
        artKey:JSON.stringify([pet,action?.anim??null,color??null]),gait:sim.ctrl.state,
      });
    }
    return slots;
  }

  function renderPetPixiFromLab(settled=false):Promise<void>{
    if(pixiModeValue()!=='pixi'||!species())return Promise.resolve();
    ensurePixiOverlayDom();
    applyPixiDomLayout();
    const run=async()=>{
      const inst=await ensurePetPixiReady();
      if(!inst||pixiModeValue()!=='pixi'||!species())return;
      applyPixiDomLayout();
      const mScale=motionOn()?1:REDUCED_MOTION_GAIT_SCALE;
      const slots=petSlotsNow();
      if(settled)await inst.drawSettled(slots,mScale);else inst.drawContinuous(slots,mScale);
    };
    if(settled)return run();
    void run();
    return Promise.resolve();
  }

  async function applyRenderModeSelection():Promise<void> {
    if(pixiModeValue()==='svg'&&!domProbeFactory)labRenderMode='pixi';
    applyPixiDomLayout();
    if(pixiModeValue()==='svg'){applyPixiDomLayout();return;}
    if(species()){
      await ensurePetPixiReady();
      await renderPetPixiFromLab(true);
      applyPixiDomLayout();
      return;
    }
    await ensurePixiReady();
    await syncPixiSlots();
    applyPixiDomLayout();
    renderPixiFromLab(false);
  }

  async function ensurePixiSyncedIfNeeded():Promise<void> {
    if(pixiModeValue()!=='pixi'||species())return;
    await ensurePixiReady();
    if(pixiDirtySlots||!pixiStage||pixiSlotCount!==rigDirs.length)await syncPixiSlots();
  }

  /** window.motionLab 的 setXxx 会同步 build()；此辅助在 build 完成后等待 Pixi 槽位与纹理就绪并重画一帧确定画面 */
  async function afterExternalBuild():Promise<void> {
    if(pixiModeValue()==='svg'){applyPixiDomLayout();return;}
    await applyRenderModeSelection();
  }

  async function measurePixiFrames(opts:{frames?:number;warmupFrames?:number}={}):Promise<Record<string,unknown>> {
    const targetIntervals=Math.max(30,Math.min(1200,Math.floor(opts.frames??180)));
    const warmupFrames=Math.max(1,Math.min(300,Math.floor(opts.warmupFrames??50)));
    const prevPlaying=playing;
    const prevMotion=document.documentElement.dataset.motion;
    const prevSpeed=speed.value;
    const prevRate=rate.value;
    playing=true;toggle.textContent='暂停';
    document.documentElement.dataset.motion='on';
    speed.value='1';rate.value='100';
    const collect=(n:number):Promise<PixiBenchSample[]>=>new Promise((resolve,reject)=>{
      const arr:PixiBenchSample[]=[];
      const timer=setTimeout(()=>{benchSampler=null;reject(new Error('Motion Lab benchmark rAF timeout'));},45000);
      benchSampler=(s)=>{
        arr.push(s);
        if(arr.length>=n){clearTimeout(timer);benchSampler=null;resolve(arr);}
      };
    });
    try{
      if(pixiModeValue()!=='svg'&&!species()){await ensurePixiReady();await syncPixiSlots();applyPixiDomLayout();}
      await collect(warmupFrames);
      if(pixiStage)pixiStage.resetWorldLocks();
      const beforeRaster=pixiStage?pixiStage.stats().textureCache.rasterizations:0;
      const samples=await collect(targetIntervals+1);
      const afterStats=pixiStage?pixiStage.stats():null;
      const deltas:number[]=[];
      for(let i=1;i<samples.length;i++){const d=samples[i]!.rafNow-samples[i-1]!.rafNow;if(d>0)deltas.push(d);}
      const spanMs=samples.length>1?samples[samples.length-1]!.rafNow-samples[0]!.rafNow:0;
      const statsOf=(vals:number[])=>{
        const sorted=[...vals].sort((a,b)=>a-b);
        const pick=(q:number)=>sorted.length?sorted[Math.min(sorted.length-1,Math.floor(q*(sorted.length-1)))]!:0;
        const mean=vals.reduce((a,b)=>a+b,0)/Math.max(1,vals.length);
        return {mean:+mean.toFixed(3),p50:+pick(0.5).toFixed(3),p95:+pick(0.95).toFixed(3),p99:+pick(0.99).toFixed(3)};
      };
      const sumArr=(fn:(s:PixiBenchSample)=>number)=>statsOf(samples.map(fn));
      const fps=spanMs>0?((samples.length-1)*1000)/spanMs:0;
      const isPixi=pixiModeValue()!=='svg'&&!species();
      const modeLabel=pixiModeSelLabel();
      return {
        renderMode:isPixi?pixiModeValue():'svg',renderModeLabel:modeLabel,
        size:rigs.length,countValue:count.value,who:who.value,mode:mode.value,equipment:equipment.value,
        intervals:deltas.length,warmupFrames,
        fps:+fps.toFixed(2),
        frameMs:statsOf(deltas),
        drawCpuMs:sumArr(s=>s.drawCpuMs),
        svgApplyMs:sumArr(s=>s.svgApplyMs),
        pixiSegments:isPixi?{
          gait3dSolveMs:sumArr(s=>s.timings?.solveMs??0),
          graphicsRedrawMs:sumArr(s=>s.timings?.graphicsMs??0),
          pixiRenderSubmitMs:sumArr(s=>s.timings?.renderMs??0),
          threeStageSumMeanMs:+(samples.reduce((a,s)=>a+(s.timings?s.timings.solveMs+s.timings.graphicsMs+s.timings.renderMs:0),0)/Math.max(1,samples.length)).toFixed(3),
        }:null,
        domWritesPerFrame:+(samples.reduce((a,s)=>a+s.domWrites,0)/Math.max(1,samples.length)).toFixed(1),
        textureRasterizationsDuringMeasure:afterStats?afterStats.textureCache.rasterizations-beforeRaster:0,
        contextCount:afterStats?afterStats.contextCount:0,
        pixiTickerStarted:afterStats?afterStats.pixiTickerStarted:null,
        maxStanceDriftU:afterStats?afterStats.maxStanceDriftU:null,
        devicePixelRatio:window.devicePixelRatio,
      };
    }finally{
      benchSampler=null;
      playing=prevPlaying;toggle.textContent=playing?'暂停':'播放';
      if(prevMotion===undefined)delete document.documentElement.dataset.motion;else document.documentElement.dataset.motion=prevMotion;
      speed.value=prevSpeed;rate.value=prevRate;
    }
  }
  function pixiModeSelLabel():string{return pixiModeValue()==='pixi'?RENDER_MODE_LABELS.pixi:RENDER_MODE_LABELS.svg;}

  let elapsed=0,travel=0;
  let lastOutfit: Outfit = { ...DEFAULT_OUTFIT };
  let lastHeld: { left: string | null; right: string | null; back: string | null; equipment: string; prop: string | null } = { left: null, right: null, back: null, equipment: 'none', prop: null };
  let lastFrameDomWrites = 0;
  let totalDomWrites = 0;
  let svgRebuilds = 0;
  interface StanceRecord { wx:number; wy:number; rootX:number; rootY:number; maxD:number; maxDx:number; maxDy:number }
  let supportFootDriftMax = 0;
  let supportFootDriftXMax = 0;
  let supportFootDriftYMax = 0;
  let supportSlipSum = 0;
  let supportSlipCount = 0;
  const stanceTouchdowns = new Map<string, StanceRecord>();
  const perDirDrift = new Map<FacingDir,{maxD:number;slipSum:number;count:number}>();
  function resetSupportDriftStats(): void {
    supportFootDriftMax = 0;
    supportFootDriftXMax = 0;
    supportFootDriftYMax = 0;
    supportSlipSum = 0;
    supportSlipCount = 0;
    stanceTouchdowns.clear();
    perDirDrift.clear();
  }
  function supportByDirSummary(): Record<string,{driftU:number;slipPct:number|null}> {
    const out: Record<string,{driftU:number;slipPct:number|null}> = {};
    for (const d of rigDirs) {
      const stat = perDirDrift.get(d);
      out[d] = {
        driftU: Number((stat?.maxD ?? 0).toFixed(4)),
        slipPct: stat && stat.count > 0 ? Number((stat.slipSum / stat.count).toFixed(2)) : null,
      };
    }
    return out;
  }
  const domObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === 'attributes') { totalDomWrites += 1; }
          else if (r.type === 'childList') { svgRebuilds += 1; }
        }
      })
    : null;
  domObserver?.observe(scene, { subtree: true, childList: true, attributes: true });
  const drainDomRecords = (): { attrs: number; children: number } => {
    if (!domObserver) return { attrs: 0, children: 0 };
    let attrs = 0;
    let children = 0;
    for (const r of domObserver.takeRecords()) {
      if (r.type === 'attributes') { attrs += 1; totalDomWrites += 1; }
      else if (r.type === 'childList') { children += 1; svgRebuilds += 1; }
    }
    return { attrs, children };
  };
  const activeBehaviorAction = () => {
    const pet = species();
    return pet ? PET_ALL_ACTIONS.find((a) => a.id === behavior.value && a.species === pet) : undefined;
  };
  const motionCommitSha = (): string => (typeof __MOTION_COMMIT_SHA__ !== 'undefined' ? __MOTION_COMMIT_SHA__ : '');
  const motionSourceDigest = (): string => {
    const injected = typeof __MOTION_SOURCE_DIGEST__ !== 'undefined' ? __MOTION_SOURCE_DIGEST__ : '';
    if (injected) return injected;
    const raw = JSON.stringify({
      gaitSpecs: GAIT_SPECS,
      petAnimals: animals,
      bones: BONES,
      grips: GRIP_IDS,
    });
    let h = 0x811c9dc5;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `fnv1a-${(h >>> 0).toString(16).padStart(8, '0')}`;
  };
  const GAIT_INPUTS: Readonly<Record<keyof LabGaitSpec, HTMLInputElement>> = { stride, rate, armSwing: arm, elbow, lag, wrist, palmWidth: palm, bob, sway, stance, hind };
  const all = <T extends Element>(root: Element, selector: string) => Array.from(root.querySelectorAll<T>(selector));
  const numbers = (text: string | null | undefined): number[] => (text ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const endsOf = (text: string | null | undefined, at: 'start' | 'end') => {
    const n = numbers(text);
    if (n.length < 4) return null;
    const i = at === 'start' ? 0 : n.length - 2;
    return { x: n[i]!, y: n[i + 1]! };
  };
  const pairOf = (text: string | undefined, fallback: readonly [number, number]) => {
    const n = numbers(text);
    return n.length >= 2 ? { x: n[0]!, y: n[1]! } : { x: fallback[0], y: fallback[1] };
  };
  const VIEW_SELECTOR = '.dir-view,.pet-view,[data-pose],.pet-view-front,.pet-view-side,.pet-view-back';
  const canvasOrigin=():readonly [number,number]=>species()?[50,95]:[160,378];
  const PET_LEG_PATH = /^M\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)\s+Q\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)$/;
  const distance=()=>controller.state.profile!.distance;
  const velocity=()=>{
    const pet=species();
    const action=activeBehaviorAction();
    const g=action?.anim==='run'?'run':kind();
    return (pet?PET_SPECIES_GAIT[pet][g==='run'?'run':'walk']:g==='run'?ACTOR_JOG_SPEED:ACTOR_WALK_SPEED)*Number(rate.value)/100;
  };
  function build(){
    drainDomRecords();
    configure();
    svgRebuilds += 1;
    resetSupportDriftStats();
    const factor=focus.value.endsWith('3')?3:2;
    const cy=focus.value.includes('臂')?392-124*.265*Number(zoom.value):focus.value.startsWith('腕')?392-28*Number(zoom.value):385;
    const w=1120/factor,h=460/factor;
    const offset=focus.value.startsWith('左')?1:focus.value.startsWith('右')?-1:0;
    // 只出一个朝向时它固定摆在第一个位置
    const cx=(soloDir?140:140+280*dirs.findIndex(d=>d===direction.value))+offset*(direction.value==='up'?-1:1)*32;
    rest=undefined;
    scene.setAttribute('viewBox',focus.value==='全身'?'0 0 1120 460':`${cx-w/2} ${cy-h/2} ${w} ${h}`);
    const pet=species();
    const profile=who.value as keyof typeof HUMAN_BODY_PROFILES;
    const manual=preview();
    const modeId=mode.value;
    const gesture=modeId==='hug'?'hug_teddy':gestures.find(v=>v===modeId);
    const pose=modeId==='sit'||modeId==='floorSit'||modeId==='steer'?'sit':modeId==='wave'||modeId==='jump'||modeId==='twirl'?modeId:'stand';
    const inspect=(p:LimbPose,dir:string)=>{if(dir===direction.value)rest=p;};
    scene.innerHTML='<path d="M0 392H1120" stroke="#b7968e" stroke-width="2"/>';
    if(overlay.value!=='关闭'){
      const unit=10*Number(zoom.value);
      for(let x=0;x<=1120;x+=unit) scene.insertAdjacentHTML('beforeend',`<path d="M${x} 392v8" stroke="#80503d"/>`);
    }
    const action=PET_ALL_ACTIONS.find(a=>a.id===behavior.value && a.species===pet);
    const grid=count.value!=='四向';
    const total=soloDir?1:grid?Number(count.value):4;
    const cols=Math.ceil(Math.sqrt(total*2));
    const rows=Math.ceil(total/cols);
    const builtDirs:FacingDir[]=[];
    const builtRoots:SVGGElement[]=[];
    const builtBaseTfArr:string[]=[];
    const builtBaseSlotArr:Array<{x:number;y:number;scale:number}>=[];
    const builtMetaArr:PixiSlotBuildMeta[]=[];
    let recordedOutfit: Outfit = { ...DEFAULT_OUTFIT, ...(outfitOverride ?? {}) };
    let recordedHeld: { left: string | null; right: string | null; back: string | null; equipment: string; prop: string | null } = { left: null, right: null, back: null, equipment: equipment.value, prop: null };
    rigs=Array.from({length:total},(_,i)=>{
      const dir=soloDir??dirs[i%4];
      const root=document.createElementNS(scene.namespaceURI,'g') as SVGGElement;
      root.setAttribute('class',(pet?'room-pet':'room-character')+' is-walking');
      root.setAttribute('data-facing',dir);
      let baseTf=`translate(${140+280*i} 392) scale(${(pet?.54:.265)*Number(zoom.value)})`;
      let baseSlotX=140+280*i,baseSlotY=392,baseSlotScale=(pet?.54:.265)*Number(zoom.value);
      if(grid) {
        const x=(i%cols+.5)*1120/cols;
        const y=(Math.floor(i/cols)+.9)*460/rows;
        baseSlotX=x;baseSlotY=y;baseSlotScale=(pet?.54:.265)*Math.min(1,3.5/rows);
        baseTf=`translate(${x} ${y}) scale(${baseSlotScale})`;
      }
      root.setAttribute('transform',baseTf);
      builtBaseTfArr.push(baseTf);
      builtBaseSlotArr.push({x:baseSlotX,y:baseSlotY,scale:baseSlotScale});
      if(action) root.setAttribute('data-anim',action.anim);
      const bag=(slot:'left_hand'|'right_hand')=>({instanceId:'demo',defId:'carry.handbag.small' as const,skinId:'bag_heart',ownerId:'demo',location:{kind:'equipped' as const,slot}});
      const choice=(side:HandSide)=> {
        const v=side==='left'?left.intent.value:right.intent.value;
        if(v!=='自动')return v==='umbrella'?'open':v==='open'?'none':v;
        return equipment.value==='both'||equipment.value===(side==='left'?'bag L':'bag R')?'bag':
          equipment.value.startsWith(side)?equipment.value.split(' ')[1]:'none';
      };
      const rod=(v:string)=>v==='wand'?'wand_star':v==='rocket'?'handheld_toy_rocket':v==='open'?'umbrella_basic':v==='folded'?'umbrella_folded':null;
      const bags={leftHandheldId:rod(choice('left')),rightHandheldId:rod(choice('right')),
        leftHandBag:choice('left')==='bag'?bag('left_hand'):null,rightHandBag:choice('right')==='bag'?bag('right_hand'):null,
        backBag:equipment.value==='back'?{...bag('left_hand'),defId:'carry.backpack.basic' as const,skinId:'bag_unicorn_backpack',location:{kind:'equipped' as const,slot:'back' as const}}:null};
      const outfit={...DEFAULT_OUTFIT,...(outfitOverride??{})};
      if(costume.value!=='默认'&&costume.value!=='换色') Object.assign(outfit,{hairStyle:'hair_short_curls',crown:'crown_none',shoes:'shoes_none'});
      if(costume.value==='shirt_blue') outfit.dress='shirt_blue';
      if(shoes.value!=='默认'){
        outfit.shoes=shoes.value.includes('shoe')?'shoes_pink':'shoes_none';
        outfit.socks=shoes.value.includes('sock')?'socks_white':'socks_none';
      }
      if(glove.value!=='无') outfit.gloves=glove.value;
      const prop=['cart','basket','tray','trolley','box'].includes(equipment.value)?equipment.value as CharacterProp:undefined;
      if (i === 0) {
        recordedOutfit = outfit;
        recordedHeld = {
          left: bags.leftHandheldId ?? bags.leftHandBag?.skinId ?? null,
          right: bags.rightHandheldId ?? bags.rightHandBag?.skinId ?? null,
          back: bags.backBag?.skinId ?? null,
          equipment: equipment.value,
          prop: prop ?? null,
        };
      }
      const bType:BodyType=HUMAN_BODY_PROFILES[profile]?.defaultBodyType??(who.value==='boy'?'boy':'girl');
      const pixiLook:Partial<Look>={appearance:{skin:tone.value,eyes:eyeTone.value as Appearance['eyes'],bodyType:bType},outfit};
      const pixiOpts:Omit<CharacterRenderOptions,'facing'|'pose'|'floorSit'|'still'>={
        bodyProfile:HUMAN_BODY_PROFILES[profile]?profile:undefined,
        gesture:gesture==='none'?undefined:gesture,
        equippedBags:bags,
        handPreview:{grip:grip.value==='自动'?undefined:grip.value as GripId,width:customWidth?+palm.value:undefined},
      };
      const bundleKey=JSON.stringify([pixiLook,pixiOpts.bodyProfile??null,pixiOpts.gesture??null,bags,pixiOpts.handPreview?.grip??null,pixiOpts.handPreview?.width??null]);
      builtMetaArr.push({
        bundleKey,bodyType:bType,look:pixiLook,opts:pixiOpts,
        armSwingScale:{
          left:bags.leftHandBag?0.32:bags.leftHandheldId?0.2:1,
          right:bags.rightHandBag?0.32:bags.rightHandheldId?0.2:1,
        },
      });
      const art=pet?renderPet4DirInner(pet,content.petDef(pet)!,{action:action?.anim,color:costume.value==='换色'?'#cda277':undefined}):renderCharacter4DirInner({
        appearance:{skin:tone.value,eyes:eyeTone.value as Appearance['eyes'],bodyType:HUMAN_BODY_PROFILES[profile]?.defaultBodyType??(who.value==='boy'?'boy':'girl')},outfit
      },content,{bodyProfile:HUMAN_BODY_PROFILES[profile]?profile:undefined,pose,floorSit:modeId==='floorSit',
        gesture,equippedBags:bags,prop,
        handPreview:{...manual,inspect,grip:grip.value==='自动'?undefined:grip.value as GripId,width:customWidth?+palm.value:undefined}});
      root.innerHTML=`<g transform="scale(${dir==='left'?-1:1} 1) translate(${pet?'-50 -95':'-160 -378'})">${art}</g>`;
      if(overlay.value!=='关闭') for(const joint of root.querySelectorAll('circle[data-joint]')){
        joint.setAttribute('stroke','#008c9a');joint.setAttribute('stroke-width','.6');
        if(joint.getAttribute('data-joint')==='wrist') joint.parentElement!.insertAdjacentHTML('beforeend',`<circle cy="${PALM_OFFSET}" r="1.6" fill="#ce225d"/>`);
      }
      scene.append(root);
      const rig=domProbeFactory?domProbeFactory(root):null;
      if(rig&&dir===direction.value&&!grid) rig.inspect=(side,sol)=>{live[side]=sol;};
      builtDirs.push(dir);builtRoots.push(root);
      return rig;
    });
    lastOutfit = recordedOutfit;
    lastHeld = recordedHeld;
    rigDirs=builtDirs;rigRoots=builtRoots;rigWorldPerCanvas=rigRoots.map((el)=>pet?PET_CANVAS_UNITS_PER_WORLD:1/pxPerUnitOf(el));
    builtBaseTransform=builtBaseTfArr;builtBaseSlot=builtBaseSlotArr;builtPixiMeta=builtMetaArr;
    pixiDirtySlots=true;
    // 主展示朝向（特写朝向，缺省回退第一个）共用主 controller，使 telemetry / exportEvidence 与该画面严格对应
    const mainIdx=Math.max(0,rigDirs.indexOf(direction.value as FacingDir));
    rigSims=rigDirs.map((_,i)=>({ctrl:i===mainIdx?controller:new ActorMotionController(),x:0,y:0,now:0,ground:0}));
    drainDomRecords();
    draw(phase);
    applyPixiDomLayout();
    if(pixiModeValue()!=='svg') void applyRenderModeSelection().catch((e:unknown)=>{pixiStageError=e instanceof Error?e.message:String(e);});
  }
  function limbLabelsOf(pet: PetKind | undefined, idx: number): string {
    if (!pet) return idx === 0 ? 'L' : 'R';
    if (pet === 'duck') return idx === 0 ? 'L' : 'R';
    return (['HL', 'HR', 'FL', 'FR'] as const)[idx] ?? `L${idx}`;
  }
  function computeTelemetry(): LabTelemetry {
    const pet = species();
    const action = activeBehaviorAction();
    const actionMoving = action ? action.anim === 'run' : false;
    const isMovingNow = pet && action ? actionMoving : moving();
    const speedU = isMovingNow ? velocity() : 0;
    const profile = controller.state.profile ?? (pet ? animals[pet][+(kind() === 'run')] : human(kind(), controller.state.spec));
    const feet = profile.feet;
    const cadenceHz = isMovingNow && profile.distance > 0 ? (speedU * feet.length) / profile.distance : 0;
    const isSwim = Boolean(pet === 'duck' && (mode.value === 'swim' || action?.anim === 'swim' || action?.anim === 'splash'));
    const inBinkyAir = Boolean(action?.anim === 'binky' && phase >= 0.2 && phase < 0.72);
    const supportLimbs = isSwim || inBinkyAir
      ? []
      : isMovingNow
        ? feet.filter((f) => (phase - f.at + 1) % 1 < f.stance).map((f) => limbLabelsOf(pet, f.index))
        : feet.map((f) => limbLabelsOf(pet, f.index));
    const airborne = isMovingNow ? (feet.length > 0 && supportLimbs.length === 0 && !isSwim) : inBinkyAir;

    const facing = (rigDirs.includes(direction.value as FacingDir) ? direction.value : rigDirs[0] ?? 'right') as FacingDir;
    const profileId = HUMAN_BODY_PROFILES[who.value as keyof typeof HUMAN_BODY_PROFILES] ? who.value as HumanBodyProfileId : undefined;
    const bodyType = pet ? undefined : (profileId ? HUMAN_BODY_PROFILES[profileId].defaultBodyType : who.value === 'boy' ? 'boy' : 'girl');
    const unprojected: Record<string, number> = {};
    if (bodyType) {
      const [upperSpec, foreSpec] = BONES[bodyType];
      const lScale = limbScaleFor(profileId);
      unprojected.upperArmSpec = Number(upperSpec.toFixed(4));
      unprojected.forearmSpec = Number(foreSpec.toFixed(4));
      unprojected.thighSpec = Number((39 * lScale).toFixed(4));
      unprojected.shinSpec = Number((39 * lScale).toFixed(4));
      for (const side of ['left', 'right'] as const) {
        const sol = live[side] ?? rest?.hands[side].arm.solution;
        if (sol) {
          unprojected[`${side}UpperArm`] = Number(Math.hypot(sol.elbow.x, sol.elbow.y, sol.elbow.z).toFixed(4));
          unprojected[`${side}Forearm`] = Number(Math.hypot(sol.wrist.x - sol.elbow.x, sol.wrist.y - sol.elbow.y, sol.wrist.z - sol.elbow.z).toFixed(4));
        }
      }
    } else if (pet) {
      const rootEl = rigRoots[rigDirs.indexOf(facing)] ?? rigRoots[0];
      if (rootEl) {
        for (const paw of rootEl.querySelectorAll('[data-paw]')) {
          const idx = paw.getAttribute('data-paw') ?? '0';
          const bone = Number(paw.getAttribute('data-bone') ?? NaN);
          if (Number.isFinite(bone)) unprojected[`paw${idx}Bone`] = Number(bone.toFixed(4));
        }
      }
    }

    let jointConnectionError: number | null = null;
    let gripPointError: number | null = null;
    const anchors = anchorsOf(facing);
    if (!pet && anchors.length) {
      let maxGap = 0;
      let hasGap = false;
      const handOf = armHandMappingForFacing(facing);
      for (const limb of ['a', 'b'] as const) {
        const handSide = handOf[limb];
        const armWrist = anchors.find((a) => a.id === `arm:${limb}:wrist` && a.visible);
        const handWrist = anchors.find((a) => a.id === `hand:${handSide}:wrist` && a.visible);
        if (armWrist && handWrist) {
          maxGap = Math.max(maxGap, Math.hypot(armWrist.x - handWrist.x, armWrist.y - handWrist.y));
          hasGap = true;
        }
      }
      if (hasGap) jointConnectionError = Number(maxGap.toFixed(4));
      const rootEl = rigRoots[rigDirs.indexOf(facing)];
      const hasHeld = Boolean(lastHeld.left || lastHeld.right || lastHeld.prop);
      if (rootEl && hasHeld) {
        let maxGripErr = 0;
        let hasGrip = false;
        for (const side of ['left', 'right'] as const) {
          const palmAnchor = anchors.find((a) => a.id === `hand:${side}:palm` && a.visible);
          const sol = live[side] ?? rest?.hands[side].arm.solution;
          if (palmAnchor && sol) {
            const wristAnchor = anchors.find((a) => a.id === `hand:${side}:wrist` && a.visible);
            if (wristAnchor) {
              const r = (sol.projection.angle * Math.PI) / 180;
              const lScale = rest?.limbScale ?? limbScaleFor(profileId);
              const reach = PALM_OFFSET * lScale;
              const expectedX = wristAnchor.x - Math.sin(r) * reach;
              const expectedY = wristAnchor.y + Math.cos(r) * reach;
              maxGripErr = Math.max(maxGripErr, Math.hypot(palmAnchor.x - expectedX, palmAnchor.y - expectedY));
              hasGrip = true;
            }
          }
        }
        if (hasGrip) gripPointError = Number(maxGripErr.toFixed(4));
      }
    } else if (pet) {
      try {
        const obs = petObservationOf(facing);
        if (obs) {
          const anchorMap = new Map(obs.anchors.map((a) => [a.id, a]));
          let maxGap = 0;
          let countGap = 0;
          for (const k of ['0', '1', '2', '3']) {
            const sock = anchorMap.get(`socket_${k}`);
            const rootA = anchorMap.get(`leg_root_${k}`);
            const ankle = anchorMap.get(`ankle_${k}`);
            const pawAttach = anchorMap.get(`paw_attach_${k}`);
            if (sock && rootA && Number.isFinite(sock.x) && Number.isFinite(rootA.x)) {
              maxGap = Math.max(maxGap, Math.hypot(sock.x - rootA.x, sock.y - rootA.y));
              countGap += 1;
            }
            if (ankle && pawAttach && Number.isFinite(ankle.x) && Number.isFinite(pawAttach.x)) {
              maxGap = Math.max(maxGap, Math.hypot(ankle.x - pawAttach.x, ankle.y - pawAttach.y));
              countGap += 1;
            }
          }
          if (countGap > 0) jointConnectionError = Number(maxGap.toFixed(4));
        }
      } catch {
        // view hidden / headless fake DOM without CTM: derive analytical socket gap from solver pose
        const p = animalPose(pet, controller.state, controller.state.blend);
        if (p.feet.some((f) => !Number.isFinite(f.forward))) jointConnectionError = NaN;
      }
    }

    return {
      speedU: Number(speedU.toFixed(2)),
      cadenceHz: Number(cadenceHz.toFixed(3)),
      cumulativePhase: Number((controller.state.cumulativePhase ?? 0).toFixed(4)),
      phase: Number(phase.toFixed(4)),
      supportLimbs,
      airborne,
      unprojectedBoneLengths: unprojected,
      supportFootDriftU: Number(supportFootDriftMax.toFixed(4)),
      supportFootDriftXU: Number(supportFootDriftXMax.toFixed(4)),
      supportFootDriftYU: Number(supportFootDriftYMax.toFixed(4)),
      supportFootSlipPct: Number((supportSlipCount > 0 ? supportSlipSum / supportSlipCount : 0).toFixed(2)),
      supportByDir: supportByDirSummary(),
      jointConnectionError,
      gripPointError,
      domWrites: lastFrameDomWrites,
      totalDomWrites,
      svgRebuilds,
    };
  }
  type TfMat = readonly [number, number, number, number, number, number];
  function mulTf(a: TfMat, b: TfMat): TfMat {
    return [
      a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
    ];
  }
  function tfAttr(text: string | null): TfMat {
    let acc: TfMat = [1, 0, 0, 1, 0, 0];
    for (const m of (text ?? '').matchAll(/(translate|rotate|scale)\(([^)]+)\)/g)) {
      const args = m[2]!.trim().split(/[\s,]+/).map(Number);
      let t: TfMat = [1, 0, 0, 1, 0, 0];
      if (m[1] === 'translate') t = [1, 0, 0, 1, args[0]!, args[1] ?? 0];
      else if (m[1] === 'scale') t = [args[0]!, 0, 0, args[1] ?? args[0]!, 0, 0];
      else {
        const rad = (args[0]! * Math.PI) / 180, c = Math.cos(rad), sn = Math.sin(rad);
        if (args.length >= 3) {
          const cx = args[1]!, cy = args[2]!;
          t = mulTf([1, 0, 0, 1, cx, cy], mulTf([c, sn, -sn, c, 0, 0], [1, 0, 0, 1, -cx, -cy]));
        } else t = [c, sn, -sn, c, 0, 0];
      }
      acc = mulTf(acc, t);
    }
    return acc;
  }
  /** 节点局部点 (x, y) 在 rig 根坐标系里的位置：纯 transform 属性链，不依赖 getCTM，Node 与浏览器同一结果 */
  function inRigRoot(root: SVGGElement, node: Element, x: number, y: number): { x: number; y: number } {
    let m: TfMat = [1, 0, 0, 1, 0, 0];
    for (let el: Element | null = node; el && el !== root; el = el.parentElement ?? ((el as unknown as { parentNode?: Element | null }).parentNode ?? null)) {
      m = mulTf(tfAttr(el.getAttribute('transform')), m);
    }
    return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
  }
  /** 按方向规则挑出容器内当前朝向实际显示的 .dir-view 层 */
  function activeDirView(root: SVGGElement, facing: FacingDir): Element | null {
    const fOf = (el: Element): FacingDir => {
      const c = el.getAttribute('class') ?? '';
      return c.includes('dir-up') ? 'up' : c.includes('dir-side-left') ? 'left' : c.includes('dir-side') ? 'right' : 'down';
    };
    const views = Array.from(root.querySelectorAll('.dir-view'));
    const target = gaitViewOf(facing);
    return views.find((el) => gaitViewOf(fOf(el)) === target && fOf(el) === facing)
      ?? views.find((el) => gaitViewOf(fOf(el)) === target)
      ?? views[0]
      ?? null;
  }
  function updateSupportDrift(): void {
    if (labRenderMode === 'pixi' && !domProbeFactory) { stanceTouchdowns.clear(); return; }
    const pet = species();
    const action = activeBehaviorAction();
    const actionMoving = action ? action.anim === 'run' : false;
    const isMovingNow = pet && action ? actionMoving : moving();
    if (!isMovingNow || (pet === 'duck' && (mode.value === 'swim' || action?.anim === 'swim' || action?.anim === 'splash'))) {
      stanceTouchdowns.clear();
      return;
    }
    // 覆盖画面上每个实际展示的 rig：世界足端位置 = 该 rig 模拟根世界位置 (sim.x, sim.y) + 足端在根坐标系偏移 × 根比例。
    // 人的鞋底用 rig 自身的 footCyclePhase / footGrounded 判定支撑窗（leg a 对应 limb 0），宠物按 animalRig 的 paw→foot 映射判定。
    for (let ri = 0; ri < rigRoots.length; ri++) {
      const root = rigRoots[ri];
      const sim = rigSims[ri];
      if (!root || !sim) continue;
      const facing = rigDirs[ri] ?? 'right';
      const st = sim.ctrl.state;
      if (st.blend < 0.999) {
        // 起步 blend 渐入段不计入稳态支撑滑步，清空未闭合支撑窗避免跨渐入结算
        for (const key of [...stanceTouchdowns.keys()]) if (key.startsWith(`${ri}:`)) stanceTouchdowns.delete(key);
        continue;
      }
      const worldPerCanvas = rigWorldPerCanvas[ri] ?? (pet ? PET_CANVAS_UNITS_PER_WORLD : 0.265);
      const spec = st.spec ?? GAIT_SPECS[kind()];
      const profile = st.profile ?? (pet ? animals[pet][+(st.kind === 'run')] : human(st.kind, spec));

      let dirStat = perDirDrift.get(facing);
      if (!dirStat) { dirStat = { maxD: 0, slipSum: 0, count: 0 }; perDirDrift.set(facing, dirStat); }

      const watch: Array<{ key: string; inStance: boolean; node: Element | null; x: number; y: number }> = [];
      if (pet) {
        const viewName = facing === 'down' ? 'front' : facing === 'up' ? 'back' : 'side';
        const view = root.querySelector(`.pet-view-${viewName}[data-pose="upright"]`);
        if (!view) continue;
        const groups = Array.from(view.querySelectorAll('g[data-paw]')).sort((a, b) => Number(a.getAttribute('data-paw')) - Number(b.getAttribute('data-paw')));
        for (const group of groups) {
          const pawIdx = Number(group.getAttribute('data-paw'));
          const footIndex = facing === 'left' || facing === 'up' ? pawIdx ^ 1 : pawIdx;
          const f = profile.feet.find((item) => item.index === footIndex);
          const wrap = group.querySelector('.pet-paw-wrap');
          if (!f || !wrap) continue;
          const [ox0, oy0] = (group.getAttribute('data-origin') ?? '0,0').split(',').map(Number);
          watch.push({ key: `${ri}:paw:${pawIdx}`, inStance: (st.phase - f.at + 1) % 1 < f.stance, node: wrap, x: ox0 ?? 0, y: oy0 ?? 0 });
        }
      } else {
        const view = activeDirView(root, facing);
        if (!view) continue;
        for (const [limb, limbName] of [[0, 'a'], [1, 'b']] as const) {
          const shin = view.querySelector(`.rig-shin[data-limb="${limbName}"]`);
          const q = footCyclePhase(spec, st.phase, limb);
          if (!shin) { watch.push({ key: `${ri}:leg:${limbName}:sole`, inStance: false, node: null, x: 0, y: 0 }); continue; }
          const [sx, sy] = (shin.getAttribute('data-sole') ?? '160,378').split(',').map(Number);
          watch.push({ key: `${ri}:leg:${limbName}:sole`, inStance: footGrounded(spec, q), node: shin, x: sx ?? 160, y: sy ?? 378 });
        }
      }

      for (const item of watch) {
        if (!item.inStance || !item.node) {
          const td = stanceTouchdowns.get(item.key);
          if (td) {
            const rootScreenTravel = Math.hypot(sim.x - td.rootX, sim.y - td.rootY);
            if (rootScreenTravel > 1e-3) {
              const slip = (100 * td.maxD) / rootScreenTravel;
              supportSlipSum += slip;
              supportSlipCount += 1;
              dirStat.slipSum += slip;
              dirStat.count += 1;
            }
          }
          stanceTouchdowns.delete(item.key);
          continue;
        }
        const local = inRigRoot(root, item.node, item.x, item.y);
        const wx = sim.x + local.x * worldPerCanvas;
        const wy = sim.y + local.y * worldPerCanvas;
        const td = stanceTouchdowns.get(item.key);
        if (!td) {
          stanceTouchdowns.set(item.key, { wx, wy, rootX: sim.x, rootY: sim.y, maxD: 0, maxDx: 0, maxDy: 0 });
        } else {
          const dx = Math.abs(wx - td.wx), dy = Math.abs(wy - td.wy), d = Math.hypot(dx, dy);
          td.maxD = Math.max(td.maxD, d);
          td.maxDx = Math.max(td.maxDx, dx);
          td.maxDy = Math.max(td.maxDy, dy);
          supportFootDriftMax = Math.max(supportFootDriftMax, d);
          supportFootDriftXMax = Math.max(supportFootDriftXMax, dx);
          supportFootDriftYMax = Math.max(supportFootDriftYMax, dy);
          dirStat.maxD = Math.max(dirStat.maxD, d);
        }
      }
    }
  }
  function buildEvidencePayload() {
    const pet = species();
    const profileId = HUMAN_BODY_PROFILES[who.value as keyof typeof HUMAN_BODY_PROFILES] ? who.value : null;
    const bodyType = pet ?? (profileId ? HUMAN_BODY_PROFILES[profileId as keyof typeof HUMAN_BODY_PROFILES].defaultBodyType : who.value === 'boy' ? 'boy' : 'girl');
    return {
      seed: controller.state.seed ?? 0,
      profile: profileId ?? who.value,
      bodyType,
      facing: direction.value,
      gait: controller.state.kind,
      behavior: behavior.value,
      outfit: lastOutfit,
      heldItem: lastHeld,
      sourceDigest: motionSourceDigest(),
      commitSHA: motionCommitSha(),
      version: preset.value,
      actor: who.value,
      mode: mode.value,
      equipment: equipment.value,
      left: left.intent.value,
      right: right.intent.value,
      ...preview(),
      q,
      speed: velocity(),
      palm: +palm.value,
      state: controller.state,
      telemetry: computeTelemetry(),
      readout: details.textContent,
    };
  }
  function draw(p:number,dt?:number) {
    const drawT0=performance.now();
    const pet=species();
    const action=activeBehaviorAction();
    const actionMoving=action?action.anim==='run':false;
    const isMovingNow=pet&&action?actionMoving:moving();
    const isSwimNow=Boolean(pet&&(action?action.anim==='swim'||action.anim==='splash':mode.value==='swim'));
    const gaitNow:GaitKind=actionMoving?'run':kind();
    if(!rigSims.length) rigSims=[{ctrl:controller,x:0,y:0,now:0,ground:0}];
    const baseInput={key:'demo',kind:pet??'human_shoe',moving:isMovingNow,visible:true,surface:ground.value as 'home_wood'|'indoor_tile'|'paving',gait:gaitNow,swimming:isSwimNow,actionAnim:action?.anim,perspective25d:true} as const;
    for(const sim of rigSims) configureState(sim.ctrl.state);
    if(dt===undefined){
      elapsed=isMovingNow||action?0:p*duration();
      travel=0;
      for(let i=0;i<rigSims.length;i++){
        const sim=rigSims[i]!,dir=rigDirs[i]??(direction.value as FacingDir);
        sim.x=0;sim.y=0;sim.now=0;sim.ground=0;
        sim.ctrl.advance({...baseInput,x:0,y:0,discontinuity:'pose'},0);
        sim.ctrl.state.phase=(p+1)%1;
        sim.ctrl.state.blend=1;
        sim.ctrl.state.actionAnim=action?.anim;
        sim.ctrl.state.facing=dir;
      }
    }else{
      elapsed+=dt;
      const vGround=velocity(),stepSec=dt/1000;
      // 与 stepActorMotion 同一速度口径：非人形小跑屏幕速度 = 地面速度 × perspectiveSpeedScale，控制器经 perspectiveGroundDistance
      // 还原地面路程 groundLen = vGround*dt；人形 run 屏幕速度不乘 0.78，控制器 use25d=false 时 groundLen = length 同样等于 vGround*dt。
      const scaleToScreen=gaitNow==='run';
      for(let i=0;i<rigSims.length;i++){
        const sim=rigSims[i]!,dir=rigDirs[i]??'right';
        const [ux,uy]=DIR_VEC[dir]??[1,0];
        const vScreen=isMovingNow?vGround*(scaleToScreen?1:perspectiveSpeedScale(ux,uy)):0;
        sim.x+=ux*vScreen*stepSec;
        sim.y+=uy*vScreen*stepSec;
        if(isMovingNow)sim.ground+=vGround*stepSec;
        sim.now+=dt;
        sim.ctrl.advance({...baseInput,moving:isMovingNow,x:sim.x,y:sim.y},sim.now);
      }
      const mainSim=rigSims[Math.max(0,rigDirs.indexOf(direction.value as FacingDir))]??rigSims[0]!;
      travel=mainSim.ground;
    }
    const primarySim=rigSims[Math.max(0,rigDirs.indexOf(direction.value as FacingDir))]??rigSims[0]!;
    phase=isMovingNow||action?primarySim.ctrl.state.phase:(elapsed/duration())%1;
    q=isMovingNow?(phase-(primarySim.ctrl.state.spec?.contactAt??0)/2+.46)%1:phase;
    const hasCustomPetMismatch=Boolean(pet)&&behavior.value!=='默认'&&!action;
    const locked=(!isMovingNow&&!action)||hasCustomPetMismatch;
    for(const sim of rigSims){
      if(locked)sim.ctrl.state.blend=0;
      if(mode.value==='hold_hand'){sim.ctrl.state.dragHand='left';sim.ctrl.state.pull=1;}
    }
    live.left=live.right=undefined;
    drainDomRecords();
    const svgApplyT0=performance.now();
    // 纯 Pixi 单轨只把同一 sim.ctrl.state 送给 Pixi；只有测试注入的 DOM 探针采集模式才驱动 DOM 几何探针。
    if(labRenderMode==='svg'&&domProbeFactory){
      rigs.forEach((rig,i)=>{
        if(!rig)return;
        const sim=rigSims[i]??primarySim;
        rig.apply((locked&&pet)||left.intent.value==='自定义'||right.intent.value==='自定义'?null:sim.ctrl.state,rigDirs[i],elapsed%duration());
      });
    }
    const svgApplyMs=performance.now()-svgApplyT0;
    const { attrs } = drainDomRecords();
    lastFrameDomWrites = attrs;
    renders+=1;
    updateSupportDrift();
    let pixiTimingsNow:PixiTimingsLike|null=null;
    if(pixiModeValue()==='pixi'&&!species()){
      if(pixiStage&&!pixiDirtySlots){pixiTimingsNow=renderPixiFromLab(dt!==undefined);}
      else{void applyRenderModeSelection().catch(()=>undefined);}
    }else if(pixiModeValue()==='pixi'&&pet&&petPixiRenderer){
      layoutPixiOverlay();
      petPixiRenderer.drawContinuous(petSlotsNow(),motionOn()?1:REDUCED_MOTION_GAIT_SCALE);
    }
    const tel=computeTelemetry();
    const metricSummary = `累计φ ${tel.cumulativePhase.toFixed(3)} · 支撑 [${tel.supportLimbs.join(',') || '腾空'}] · 漂移 ${tel.supportFootDriftU.toFixed(3)}u (X ${tel.supportFootDriftXU.toFixed(3)} / Y ${tel.supportFootDriftYU.toFixed(3)}) · 滑步 ${tel.supportFootSlipPct.toFixed(1)}% · 连接误差 ${tel.jointConnectionError ?? '-'} · 握点误差 ${tel.gripPointError ?? '-'} · DOM写 ${tel.domWrites} · SVG重建 ${tel.svgRebuilds}`;
    if(rest&&count.value==='四向'){
      const fmt=(v:number)=>v.toFixed(2);
      details.textContent=(['left','right'] as const).map(side=>{
        const hand=rest!.hands[side],s=live[side]??hand.arm.solution;
        const {x,y}=hand.arm.shoulder;
        const vector=(p:typeof s.wrist)=>[p.x,p.y,p.z].map(fmt).join(',');
        const a=s.angles;
        const w=s.wrist,e=s.elbow;
        const reach=6*rest!.limbScale;
        const r=s.projection.angle*Math.PI/180;
        // Anatomical clearance from the trunk, even in profile or across the chest.
        const gap=(hand.arm.bodyType==='boy'?36:34)+(side==='right'?w.x:-w.x)-30-6.5;
        return `${side} · ${hand.arm.intent.action}  肩 ${fmt(a.swing)}° / 外张 ${fmt(a.abduction)}°  肘 ${fmt(a.flex)}°  轴旋 ${fmt(a.twist)}°  腕 ${fmt(a.wrist)}°  卷曲 ${fmt(a.curl)}  掌背 ${fmt(s.projection.back)}
掌法向 (${vector(s.palmNormal)})  拇指轴 (${vector(s.thumbAxis)})  骨长 ${fmt(Math.hypot(e.x,e.y,e.z))}/${fmt(Math.hypot(w.x-e.x,w.y-e.y,w.z-e.z))}  握点 ${fmt(x+s.wx-Math.sin(r)*reach)},${fmt(y+s.wy+Math.cos(r)*reach)}  腕侧净距 ${fmt(gap)}`;
      }).join('\n') + `\n${metricSummary}`;
    }else details.textContent=metricSummary;
    slider.value=String(phase*1024);
    const activeProfile = controller.state.profile ?? (pet ? animals[pet][+(gaitNow === 'run')] : human(gaitNow, controller.state.spec));
    const feet=activeProfile.feet;
    const contact=feet.map(f=>!isSwimNow&&(phase-f.at+1)%1<f.stance?'●':'○').join(' ');
    readout.textContent=' q '+q.toFixed(3)+' · φ '+phase.toFixed(3)+' · '+activeProfile.distance+' u · '+tel.speedU.toFixed(1)+' u/s · '+tel.cadenceHz.toFixed(2)+' 步/s · '+travel.toFixed(1)+' u · '+contact+' · DOM '+tel.domWrites+' / '+tel.svgRebuilds;
    if(benchSampler)benchSampler({rafNow:lastRafNow,drawCpuMs:performance.now()-drawT0,svgApplyMs,timings:pixiTimingsNow,domWrites:lastFrameDomWrites});
  }
  function download(blob:Blob, name:string) {
    const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
  }
  const toggle=button('暂停',()=>{playing=!playing;toggle.textContent=playing?'暂停':'播放';});
  function seek(p:number){playing=false;toggle.textContent='播放';draw(p);}
  button('q 0',()=>seek(moving()?(controller.state.spec?.contactAt??0)/2+.54:0));
  button('单帧',()=>seek(phase+1/32));
  button('减少动态',()=>{const el=document.documentElement;el.dataset.motion=el.dataset.motion==='off'?'on':'off';draw(phase);});
  button('参数 JSON',()=>download(new Blob([JSON.stringify(buildEvidencePayload(),null,2)],{type:'application/json'}),'motion.json'));
  button('证据 JSON',()=>download(new Blob([JSON.stringify(buildEvidencePayload(),null,2)],{type:'application/json'}),'motion-evidence.json'));
  // Inline visibility before exporting. SVG-as-image has no access to the scene stylesheet.
  function snapshot(){
    const copy=scene.cloneNode(true) as SVGSVGElement;
    const selector='.dir-view,.pet-view,[data-pose],.pet-view-front,.pet-view-side,.pet-view-back';
    const originals=scene.querySelectorAll(selector);
    copy.querySelectorAll(selector).forEach((el,i)=>{
      if(getComputedStyle(originals[i]).display==='none') el.remove();
    });
    copy.removeAttribute('style');
    copy.setAttribute('width','1120');
    copy.setAttribute('height','460');
    return new XMLSerializer().serializeToString(copy);
  }


  /**
   * 60 号 §4：录一段真实的连续画面——每个动画帧都把当下这一帧的画面画进 canvas，由 MediaRecorder 编码成视频
   * （不是拿静态帧拼的）。返回录像字节和每一帧的时序：实际到达的时刻、按标称帧率本该到达的时刻、序号。
   * speed 是播放倍率：1 原速，0.25 = 用四分之一速度真实录下来的慢放。界面上的「录制」按钮拿同一份结果存文件。
   */
  async function recordClip(opts:{cycles?:number;speed?:number}={}):Promise<LabClip> {
    if(typeof MediaRecorder==='undefined') throw new Error('Motion Lab: MediaRecorder is unavailable');
    const canvas=document.createElement('canvas');
    canvas.width=1120;canvas.height=460;
    const ctx=canvas.getContext('2d');
    if(!ctx) throw new Error('Motion Lab: 2D canvas is unavailable');
    const stream=canvas.captureStream(CLIP_FPS);
    const chunks:Blob[]=[];
    const recorder=new MediaRecorder(stream,{videoBitsPerSecond:6_000_000});
    let encodedBytes=0;
    recorder.ondataavailable=e=>{
      if(!e.data.size) return;
      chunks.push(e.data);
      encodedBytes+=e.data.size;
    };
    let failure:DOMException|undefined;
    recorder.onerror=e=>{failure=(e as Event & {error:DOMException}).error;};
    const stopped=new Promise<void>((resolve)=>{recorder.onstop=()=>resolve();});
    const rate=opts.speed??Number(speed.value);
    const cycles=opts.cycles??3;
    const frames:LabClipFrame[]=[];
    record.disabled=true;
    const old=phase;
    const inputs=panel.querySelectorAll('select,input,button');
    for(const el of inputs) el.setAttribute('inert','');
    try {
      playing=false;
      const cycle=moving()?1000*distance()/velocity():duration();
      // 尾部留一点余量，编码器收尾会丢掉最后几帧。
      const leadOut=160*rate;
      draw(0);
      const from=elapsed;
      const startedAtMs=performance.now();
      let last=startedAtMs;
      // Chrome 冷启动编码器可能比整段短动作还久。先录真实首姿，收到视频数据再推进动作。
      // 保留首姿期间的逐帧时序，只有媒体初始化设上限，不改变动作的周期数或播放倍率。
      const startupDeadline=startedAtMs+10_000;
      recorder.start(160);
      while(panel.isConnected && !failure && elapsed-from<cycles*cycle+leadOut){
        const now=await new Promise<number>(resolve=>requestAnimationFrame(resolve));
        if(encodedBytes>1024) draw(phase,Math.min(100,Math.max(0,now-last))*rate);
        else if(now>=startupDeadline) throw new Error(`Motion Lab: encoder startup timed out (${encodedBytes} bytes)`);
        last=now;
        const img=new Image();
        img.src=URL.createObjectURL(new Blob([snapshot()],{type:'image/svg+xml'}));
        try {
          await img.decode();
          ctx.fillStyle='#fff8ed';ctx.fillRect(0,0,1120,460);
          ctx.drawImage(img,0,0);
          ctx.font='17px monospace';ctx.fillStyle='#523856';
          ctx.fillText([who.value,mode.value,equipment.value,speed.value+'×','q '+q.toFixed(3),'φ '+phase.toFixed(3),
            ...(['left','right'] as const).map(side=>side+' '+(live[side]??rest?.hands[side].arm.solution)?.angles.twist.toFixed(1)+'°')].join('  '),16,29);
        } finally {URL.revokeObjectURL(img.src);}
        frames.push({tMs:performance.now()-startedAtMs,scheduledMs:frames.length*1000/CLIP_FPS,seq:frames.length});
      }
      await new Promise(requestAnimationFrame);
      if(recorder.state!=='inactive') recorder.stop();
      await stopped;
      if(failure) throw failure;
      if(elapsed-from<cycles*cycle) throw new Error('Motion Lab: recording interrupted');
      const endedAtMs=performance.now();
      const bytes=new Uint8Array(await new Blob(chunks).arrayBuffer());
      // 页面求值只能带回普通数据：录像按 base64 交出去（每次最多编码 32K 字节，免得参数表溢出）
      let bytesBase64='';
      for(let at=0;at<bytes.length;at+=0x8000) bytesBase64+=String.fromCharCode(...bytes.subarray(at,at+0x8000));
      return {bytes,bytesBase64:btoa(bytesBase64),mime:recorder.mimeType.split(';')[0]==='video/mp4'?'video/mp4':'video/webm',
        frames,nominalFps:CLIP_FPS,fps:frames.length*1000/Math.max(1,endedAtMs-startedAtMs),speed:rate,cycles,startedAtMs,endedAtMs};
    } finally {
      if(recorder.state!=='inactive') recorder.stop();
      stream.getTracks().forEach(track=>track.stop());
      for(const el of inputs) el.removeAttribute('inert');
      record.disabled=false;
      seek(old);
    }
  }
  const record=button('录制 3 周期',async()=>{
    const clip=await recordClip();
    const name=[who.value,mode.value,equipment.value,shoes.value,speed.value].join('-');
    download(new Blob([clip.bytes as BlobPart],{type:clip.mime}),name+(clip.mime==='video/mp4'?'.mp4':'.webm'));
  });
  record.disabled=typeof MediaRecorder==='undefined';
  button('32 帧',()=>{
    const old=phase;
    const frames=Array.from({length:32},(_,i)=>{seek(i/32+(moving()?(controller.state.spec?.contactAt??0)/2+.54:0));return snapshot();});
    seek(old);
    download(new Blob([JSON.stringify(frames)],{type:'application/json'}),'motion-frames.json');
  });
  slider.oninput=()=>seek(Number(slider.value)/1024);
  panel.append(scene,slider,readout,details);
  for(const el of [who,mode,equipment,zoom,count,behavior,costume,ground,shoes,tone,eyeTone,glove,grip,focus,direction,overlay]) el.onchange=build;
  function applyBehaviorSelection(id: string): void {
    behavior.value = id;
    if (id !== '默认') {
      const action = PET_ALL_ACTIONS.find((a) => a.id === id);
      if (action) {
        who.value = action.species;
        mode.value = action.anim === 'run' ? 'run' : action.anim === 'swim' || action.anim === 'splash' ? 'swim' : 'walk';
      }
    }
    resetControls();
    build();
  }
  behavior.onchange=()=>applyBehaviorSelection(behavior.value);
  who.onchange=()=>{behavior.value='默认';resetControls();build();};
  mode.onchange=preset.onchange=()=>{phase=0;resetControls();build();};
  resetControls();
  build();
  let probe:((now:number,cost:number)=>void)|undefined;
  const measure=button('测量 30 秒',()=>{
    const started=performance.now(), frames:number[]=[], commits:number[]=[];
    let writes=0,changes=0;
    const observer=new MutationObserver(records=>{
      for(const r of records) if(r.type==='attributes') writes++; else changes++;
    });
    const size=rigs.length;
    measure.disabled=true;
    probe=(now,cost)=>{
      if(!frames.length && now-started<5000) return;
      if(!frames.length) observer.observe(scene,{subtree:true,childList:true,attributes:true});
      frames.push(now-prev);
      commits.push(cost);
      if(now-started<35000) return;
      observer.disconnect();
      probe=undefined;
      measure.disabled=false;
      const stats=(values:number[])=>{
        values.sort((a,b)=>a-b);
        return [.50,.95,.99].map(q=>values[Math.floor(values.length*q)]);
      };
      const report={size,who:who.value,mode:mode.value,frames:frames.length,frameMs:stats(frames),commitMs:stats(commits),writes,changes,
        heap:(performance as Performance & {memory?:{usedJSHeapSize:number}}).memory?.usedJSHeapSize};
      download(new Blob([JSON.stringify(report)]),'metrics-'+size+'.json');
    };
  });
  function frame(now:number){
    if (!panel.isConnected) {
      if(pixiViewportClip)pixiViewportClip.style.display='none';
      petPixiRenderer?.dispose();petPixiRenderer=null;petPixiPromise=null;
      pixiStage?.dispose();pixiStage=null;
      return;
    }
    if(pixiModeValue()==='pixi')layoutPixiOverlay();
    lastRafNow=now;
    const before=performance.now();
    if(playing && prev) draw(phase,Math.min(100,now-prev)*Number(speed.value));
    probe?.(now,performance.now()-before);
    prev=now;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ───────── 60 号 §4 采集桥的读出：关节、标记点、单朝向画面、单帧 ─────────

  /**
   * 一个根节点里四向（宠物是三向）的标记都在，靠样式表把别的视图藏起来、只露出当前这一向。
   * 藏起来的视图里的节点在浏览器里照样拿得到矩阵（读出来是不动的静止值），所以读数之前先按真实显示状态把它们筛掉。
   */
  function shownIn(root:Element):(node:Element)=>boolean {
    const hidden=new Set<Element>();
    const underHidden=(node:Element):boolean=>{
      for(let n=node.parentElement;n&&n!==root;n=n.parentElement) if(hidden.has(n)) return true;
      return false;
    };
    const readStyle=typeof getComputedStyle==='function'?getComputedStyle:null;
    for(const view of all(root,VIEW_SELECTOR)){
      if((readStyle&&readStyle(view).display==='none')||underHidden(view)) hidden.add(view);
    }
    // 视图容器自己被藏起来，或者它在某个被藏起来的容器里，都算看不见
    return (node)=>!hidden.has(node)&&!underHidden(node);
  }

  /** 画面里脚底（人物 160, 378；宠物 50, 95）被挪到根节点原点：读数时补回去 */

  /**
   * 节点上的一个局部点，换算到它所在角色的画布坐标（人物 320×400，宠物各自的画布），和画面上看到的位置一致
   * （朝左的画面是镜像过的，坐标也跟着镜像）。节点自己另有 display:none 时拿不到矩阵：返回 null，调用方照实记成看不见。
   */
  function toCanvas(root:SVGGElement,node:SVGGraphicsElement|null,x:number,y:number):{x:number;y:number}|null{
    const toScene=node?.getCTM()??null;
    const canvas=root.getCTM();
    if(!toScene||!canvas) return null;
    const m=canvas.inverse().multiply(toScene);
    const [ox,oy]=canvasOrigin();
    return {x:m.a*x+m.c*y+m.e+ox,y:m.b*x+m.d*y+m.f+oy};
  }

  /**
   * 某个朝向画面里的关节和标记点（画布坐标），读的是此刻真实渲染出来的节点，只含当前露出来的这一向：
   * 人——肩 / 肘 / 腕（骨骼层每帧重写皮肤两段的 d）、掌心、髋 / 膝 / 踝 / 脚底、头心；宠物——爪、头、耳、尾、身。
   * id 形如 arm:a:elbow、hand:left:palm、leg:b:knee、paw:0、pet:tail。
   */
  function anchorsOf(facing:FacingDir,rootNode?:SVGGElement):LabAnchor[] {
    const root=rootNode??rigRoots[rigDirs.indexOf(facing)];
    if(!root) return [];
    const shown=shownIn(root);
    // 按节点找同组的节点时只在它自己那个视图里找：四向的标记在同一个根节点里，按整个根节点找会拿到别的视图里的
    const within=<T extends Element>(node:Element,selector:string)=>(node.closest(VIEW_SELECTOR)??root).querySelector<T>(selector);
    const out:LabAnchor[]=[];
    const add=(id:string,kind:LabAnchor['kind'],node:SVGGraphicsElement|null,pt:{x:number;y:number}|null,extra:{limb?:string;side?:string}={})=>{
      if(!node||!shown(node)) return;
      const p=pt?toCanvas(root,node,pt.x,pt.y):null;
      out.push({id,kind,x:p?.x??NaN,y:p?.y??NaN,space:'svg',visible:p!==null,...extra});
    };
    for(const arm of all<SVGGElement>(root,'.rig-arm')){
      const limb=arm.dataset.limb==='b'?'b':'a';
      // 55 号起袖片描边（class rig-sleeve-stroke）也排在这个组里并带 data-seg；皮肤两段按 data-seg 找，
      // 不能按下标取（否则会拿到袖片）。兼容旧渲染：没有 data-seg 时退回组内第 0 / 第 1 条 path。
      const skinPaths=Array.from(arm.querySelectorAll<SVGPathElement>(':scope > path')).filter((el)=>!el.classList.contains('rig-sleeve-stroke'));
      const upper=skinPaths.find((el)=>el.getAttribute('data-seg')==='upper')??skinPaths[0]??null;
      // 正面视角的前臂不排在手臂组里，单独输出为 [data-forearm]
      const lower=skinPaths.find((el)=>el.getAttribute('data-seg')==='fore')??skinPaths[1]??within<SVGPathElement>(arm,`[data-forearm="${limb}"]`);
      add(`arm:${limb}:shoulder`,'joint',upper,endsOf(upper?.getAttribute('d'),'start'),{limb});
      add(`arm:${limb}:elbow`,'joint',upper,endsOf(upper?.getAttribute('d'),'end'),{limb});
      add(`arm:${limb}:wrist`,'joint',lower,endsOf(lower?.getAttribute('d'),'end'),{limb});
    }
    for(const hand of all<SVGGElement>(root,'.layer-hand[data-hand]')){
      const side=hand.dataset.hand==='left'?'left':'right';
      add(`hand:${side}:wrist`,'joint',hand,{x:0,y:0},{side});
      add(`hand:${side}:palm`,'joint',hand,{x:0,y:PALM_OFFSET},{side});
    }
    // 脚部美术以脚底为原点摆放，踝在它上方 12.5（乘体型系数）
    const footScale=limbScaleFor(HUMAN_BODY_PROFILES[who.value as keyof typeof HUMAN_BODY_PROFILES]?who.value as HumanBodyProfileId:undefined);
    for(const shin of all<SVGGElement>(root,'.rig-shin')){
      if(!shown(shin)) continue;
      const limb=shin.dataset.limb==='b'?'b':'a';
      const thigh=within<SVGGElement>(shin,`.rig-thigh[data-limb="${limb}"]`);
      const sole=pairOf(shin.dataset.sole,[160,378]);
      add(`leg:${limb}:hip`,'joint',thigh,pairOf(shin.dataset.hip,[160,300]),{limb});
      add(`leg:${limb}:knee`,'joint',shin,pairOf(shin.dataset.knee,[160,339]),{limb});
      // data-sole 和 rig 算 transform 用的是同一套静止坐标（rig-shin 的父坐标系），必须经 rig-shin 自己的 CTM 换算；
      // 经 rig-foot 换算会把脚掌保持平稳的那次旋转也算进去，侧视摆动时脚底读数是错的（与 Node 通道口径不一致）
      add(`leg:${limb}:ankle`,'joint',shin,{x:sole.x,y:sole.y-12.5*footScale},{limb});
      add(`leg:${limb}:sole`,'joint',shin,sole,{limb});
    }
    // 头心跟着躯干起伏 / 前倾：正背面没有单独的头节点，取躯干组里的 (160, 134)
    const torso=all<SVGGElement>(root,'.rig-torso').find(shown)??null;
    add('head:center','part',torso,{x:160,y:134});
    for(const paw of all<SVGGraphicsElement>(root,'[data-paw]')){
      add(`paw:${paw.dataset.paw}`,'paw',paw,pairOf(paw.dataset.origin,[0,0]),{limb:paw.dataset.paw});
    }
    const parts:readonly (readonly [string,string])[]=[['head','.pet-head'],['ears','.pet-ears'],['tail','.pet-tail'],['torso','.pet-torso']];
    for(const [name,selector] of parts) for(const [k,node] of all<SVGGraphicsElement>(root,selector).entries()){
      if(!shown(node)) continue;
      let box:DOMRect|null=null;
      try{box=node.getBBox();}catch{box=null;}
      add(`pet:${name}${k?':'+k:''}`,'part',node,box?{x:box.x+box.width/2,y:box.y+box.height/2}:null);
    }
    return out;
  }

  /** 任意节点的包围盒中心（服饰片、背包、头发……按选择器给）；meta 里带选择器和包围盒在节点坐标系里的宽高 */
  function marksOf(facing:FacingDir,selectors:readonly string[]):LabAnchor[] {
    const root=rigRoots[rigDirs.indexOf(facing)];
    if(!root) return [];
    const shown=shownIn(root);
    const out:LabAnchor[]=[];
    selectors.forEach((selector,s)=>{
      all<SVGGraphicsElement>(root,selector).forEach((node,k)=>{
        if(!shown(node)) return;
        let box:DOMRect|null=null;
        try{box=node.getBBox();}catch{box=null;}
        const p=box?toCanvas(root,node,box.x+box.width/2,box.y+box.height/2):null;
        out.push({id:`mark:${s}:${k}`,kind:'mark',x:p?.x??NaN,y:p?.y??NaN,space:'svg',visible:p!==null,
          meta:{selector,width:box?.width??NaN,height:box?.height??NaN}});
      });
    });
    return out;
  }

  /**
   * 一次查询读出这个朝向里露出来的全部匹配节点：属性原样带回，每个节点上的参考点换算成角色画布坐标。
   * 只读渲染结果，不改任何节点；藏起来的视图里的节点不返回（和 anchorsOf / marksOf 同一口径）。
   */
  function pointsOf(facing:FacingDir,query:LabPointQuery):LabPointNode[]{
    const root=rigRoots[rigDirs.indexOf(facing)];
    if(!root) return [];
    const shown=shownIn(root);
    const space=query.space??'self';
    const out:LabPointNode[]=[];
    all<SVGGraphicsElement>(root,query.selector).forEach((node,k)=>{
      if(!shown(node)) return;
      const attrs:Record<string,string>={};
      for(const name of query.attrs??[]) attrs[name]=node.getAttribute(name)??'';
      let box:DOMRect|null=null;
      const boxOf=():DOMRect|null=>{ if(box===null){ try{box=node.getBBox();}catch{box=null;} } return box; };
      // 父节点在 DOM 类型里是 HTMLElement | null；只有真的拿得到矩阵的 SVG 节点才算数
      const parent=node.parentElement as unknown as SVGGraphicsElement|null;
      const base:SVGGraphicsElement|null=space==='parent'?(parent&&typeof parent.getCTM==='function'?parent:null):node;
      const points:Record<string,{x:number;y:number;visible:boolean}>={};
      for(const [name,ref] of Object.entries(query.points)){
        let local:{x:number;y:number}|null=null;
        if(typeof ref==='string'){
          const b=boxOf();
          local=b?{x:b.x+b.width/2,y:ref==='bbox-bottom'?b.y+b.height:b.y+b.height/2}:null;
        }else if('attr' in ref){
          const n=numbers(node.getAttribute(ref.attr));
          local=n.length>=2?{x:n[0]!,y:n[1]!}:null;
        }else if('path' in ref){
          const n=numbers(node.getAttribute('d'));
          local=n.length>=4?(ref.path==='start'?{x:n[0]!,y:n[1]!}:{x:n[n.length-2]!,y:n[n.length-1]!}):null;
        }else local={x:ref.x,y:ref.y};
        const p=local&&base?toCanvas(root,base,local.x,local.y):null;
        points[name]={x:p?.x??NaN,y:p?.y??NaN,visible:p!==null};
      }
      out.push({index:k,attrs,points});
    });
    return out;
  }

  /**
   * D09 的遮挡层证据（真实 DOM + 真实像素）：按规则解析本朝向里露出来的前 / 后层节点，读文档序（paintIndex）、
   * 可见性、沿祖先链乘起来的有效 opacity、画布坐标包围盒；重叠区只把**前层**克隆进独立 SVG（保留祖先 transform 链与
   * 同视图 defs、去掉其它兄弟层），经 data URI 真实解码后画进 canvas 数 alpha 覆盖率。不是读整帧截图的近似，
   * 也不是按样式猜：前层自己实际画出了多少 alpha 就是多少。节点找不到 / 不唯一 / 没有矩阵直接抛错，不编数。
   */
  async function layerEvidenceOf(facing: FacingDir, rules: readonly LabLayerRule[]): Promise<LabLayerEvidence[]> {
    if (!Array.isArray(rules) || rules.length === 0) throw new Error('Motion Lab layer evidence: at least one rule is required');
    const root = rigRoots[rigDirs.indexOf(facing)];
    if (!root) throw new Error(`Motion Lab layer evidence: no rig for facing "${facing}"`);
    const shown = shownIn(root);
    const ns = 'http://www.w3.org/2000/svg';
    const allNodes = Array.from(root.querySelectorAll('*'));
    const resolveRuleNode = (layerId: string, selector: string): { element: SVGGraphicsElement; info: LabLayerNodeInfo } => {
      const matches = all<SVGGraphicsElement>(root, selector).filter(shown);
      if (matches.length === 0) {
        throw new Error(`Motion Lab layer evidence: layer "${layerId}" selector "${selector}" matched no visible node in facing "${facing}"`);
      }
      if (matches.length > 1) {
        throw new Error(`Motion Lab layer evidence: layer "${layerId}" selector "${selector}" matched ${matches.length} visible nodes in facing "${facing}" (must be unique)`);
      }
      const element = matches[0]!;
      if (typeof element.getBBox !== 'function' || typeof element.getCTM !== 'function') {
        throw new Error(`Motion Lab layer evidence: layer "${layerId}" node cannot provide bbox / CTM`);
      }
      let visible = shown(element);
      let opacity = 1;
      for (let el: Element | null = element; el; el = el.parentElement) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') visible = false;
        const o = Number.parseFloat(cs.opacity);
        if (Number.isFinite(o)) opacity *= Math.max(0, Math.min(1, o));
        if (el === root) break;
      }
      let box: DOMRect | null = null;
      try { box = element.getBBox(); } catch { box = null; }
      if (!box || !(box.width > 0) || !(box.height > 0)) visible = false;
      const paintIndex = allNodes.indexOf(element);
      if (paintIndex < 0) throw new Error(`Motion Lab layer evidence: layer "${layerId}" node is not under the rig root`);
      const corners: Array<{ x: number; y: number }> = [];
      const b = box ?? { x: 0, y: 0, width: 0, height: 0 };
      for (const [x, y] of [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]] as const) {
        const p = toCanvas(root, element, x, y);
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error(`Motion Lab layer evidence: canvas matrix unavailable for layer "${layerId}"`);
        corners.push(p);
      }
      const xs = corners.map((c) => c.x);
      const ys = corners.map((c) => c.y);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      return {
        element,
        info: {
          id: layerId,
          selector,
          paintIndex,
          visible,
          opacity: Number(opacity.toFixed(6)),
          bbox: { x: Number(minX.toFixed(4)), y: Number(minY.toFixed(4)), width: Number((Math.max(...xs) - minX).toFixed(4)), height: Number((Math.max(...ys) - minY).toFixed(4)) },
        },
      };
    };
    const intersect = (a: LabLayerNodeInfo['bbox'], b: LabLayerNodeInfo['bbox']): LabLayerEvidence['overlap'] => {
      const x = Math.max(a.x, b.x);
      const y = Math.max(a.y, b.y);
      const right = Math.min(a.x + a.width, b.x + b.width);
      const bottom = Math.min(a.y + a.height, b.y + b.height);
      if (right <= x || bottom <= y) return null;
      return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), width: Number((right - x).toFixed(4)), height: Number((bottom - y).toFixed(4)) };
    };
    const stripChainOpacity = (el: Element): void => {
      el.removeAttribute('opacity');
      const style = el.getAttribute('style');
      if (style) {
        const cleaned = style.replace(/opacity\s*:[^;]*;?/gi, '').trim();
        if (cleaned) el.setAttribute('style', cleaned); else el.removeAttribute('style');
      }
    };
    const rasterizeFront = async (element: SVGGraphicsElement, info: LabLayerNodeInfo, overlap: NonNullable<LabLayerEvidence['overlap']>): Promise<{ coverage: number; meanAlpha: number }> => {
      const px = 2;
      const width = Math.max(8, Math.ceil(overlap.width * px));
      const height = Math.max(8, Math.ceil(overlap.height * px));
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('xmlns', ns);
      svg.setAttribute('viewBox', `${overlap.x} ${overlap.y} ${overlap.width} ${overlap.height}`);
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      const viewRoot = element.closest(VIEW_SELECTOR) ?? root;
      const defsHolders = new Set<Element>(Array.from(viewRoot.querySelectorAll('defs')));
      for (const child of Array.from(root.children)) if (child.tagName.toLowerCase() === 'defs') defsHolders.add(child);
      for (const defs of defsHolders) svg.append(defs.cloneNode(true));
      const [ox, oy] = canvasOrigin();
      const outer = document.createElementNS(ns, 'g');
      outer.setAttribute('transform', `translate(${ox} ${oy})`);
      outer.setAttribute('opacity', String(info.opacity));
      svg.append(outer);
      const chain: Element[] = [];
      for (let el: Element | null = element; el && el !== root; el = el.parentElement) chain.unshift(el);
      if (chain.length === 0 || chain[chain.length - 1] !== element) throw new Error(`Motion Lab layer evidence: layer "${info.id}" is detached from the rig root`);
      let parent: Element = outer;
      for (let i = 0; i < chain.length; i++) {
        const original = chain[i]!;
        const shallow = original.cloneNode(false) as Element;
        stripChainOpacity(shallow);
        parent.append(shallow);
        if (i === chain.length - 1) {
          for (const child of Array.from(original.childNodes)) shallow.append(child.cloneNode(true));
        }
        parent = shallow;
      }
      const markup = new XMLSerializer().serializeToString(svg);
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(`Motion Lab layer evidence: rasterising front layer "${info.id}" failed (standalone SVG did not decode)`));
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
      });
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Motion Lab layer evidence: 2D canvas context unavailable for layer rasterisation');
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const data = ctx.getImageData(0, 0, width, height).data;
      let covered = 0;
      let sum = 0;
      const n = width * height;
      for (let i = 0; i < n; i++) {
        const a = data[i * 4 + 3]!;
        if (a > 0) covered += 1;
        sum += a;
      }
      return { coverage: Number((covered / n).toFixed(6)), meanAlpha: Number((sum / n / 255).toFixed(6)) };
    };
    const resolved = new Map<string, { element: SVGGraphicsElement; info: LabLayerNodeInfo }>();
    const resolveCached = (layerId: string, selector: string): { element: SVGGraphicsElement; info: LabLayerNodeInfo } => {
      const existing = resolved.get(layerId);
      if (existing) {
        if (existing.info.selector !== selector) throw new Error(`Motion Lab layer evidence: layer "${layerId}" given two different selectors ("${existing.info.selector}" / "${selector}")`);
        return existing;
      }
      const got = resolveRuleNode(layerId, selector);
      resolved.set(layerId, got);
      return got;
    };
    const out: LabLayerEvidence[] = [];
    for (const rule of rules) {
      const front = resolveCached(rule.frontId, rule.frontSelector);
      const back = resolveCached(rule.backId, rule.backSelector);
      const overlap = intersect(front.info.bbox, back.info.bbox);
      const overlapAlpha = overlap && front.info.visible && back.info.visible ? await rasterizeFront(front.element, front.info, overlap) : null;
      out.push({
        frontId: rule.frontId,
        backId: rule.backId,
        frontPaintsAbove: front.info.paintIndex > back.info.paintIndex,
        frontVisible: front.info.visible,
        backVisible: back.info.visible,
        frontOpacity: front.info.opacity,
        backOpacity: back.info.opacity,
        overlapAlpha,
        front: front.info,
        back: back.info,
        overlap,
      });
    }
    return out;
  }

  /**
   * 宠物 transform 自己写出的枢轴点（它所在用户空间的坐标）：尾段 translate(-cx -cy)（躯干 / 头 / 尾 / 翼）或
   * rotate(a cx cy)（耳）。和 Node 通道 adapters/pet.ts 的 pivotOfTransform 同一口径。
   */
  function petPivotOfTransform(text: string | null): { x: number; y: number } {
    const t = text ?? '';
    const tail = /translate\(\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)\s*\)\s*$/.exec(t);
    if (tail) return { x: -Number(tail[1]), y: -Number(tail[2]) };
    const rot = /rotate\(\s*-?\d+(?:\.\d+)?[\s,]+(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)\s*\)/.exec(t);
    if (rot) return { x: Number(rot[1]), y: Number(rot[2]) };
    throw new Error(`Motion Lab pet observation: transform "${t}" does not name a pivot (translate(-cx -cy) / rotate(a cx cy))`);
  }

  /** transform 里唯一的 rotate 角度（度）；没有旋转 = 0；多个 = 报错（rig 从不这样写） */
  function petRotateDegOf(text: string | null): number {
    const rots = [...(text ?? '').matchAll(/rotate\(\s*(-?\d+(?:\.\d+)?)(?:\s|,|\))/g)];
    if (rots.length === 0) return 0;
    if (rots.length > 1) throw new Error(`Motion Lab pet observation: transform "${String(text)}" has ${rots.length} rotate() terms; the rig writes at most one`);
    return Number(rots[0]![1]);
  }

  /** 侧视腿路径 d：M 挂点 Q 膝 踝（animalRig 写的唯一形态）；别的形态读不懂 = 报错，不猜 */

  /**
   * 宠物真实 DOM 的一帧读出（和 Node 通道 adapters/pet.ts 的 observeFrame 同一组锚点 / 角度，全部经 getCTM 换算到
   * 角色画布坐标，只读当前露出的视图）。它不是另一套动态测试架构：坐标口径、锚点 id、角度定义都和 Node 通道一致，
   * 浏览器 lane 只是把假 DOM 换成真实渲染，交给同一套断言 / runner / 报告。
   */
  function petObservationOf(facing: FacingDir): LabPetObservation | null {
    const root = rigRoots[rigDirs.indexOf(facing)];
    if (!root) return null;
    const petKind = species();
    if (!petKind) return null;
    const shown = shownIn(root);
    const viewName: LabPetObservation['viewName'] = facing === 'down' ? 'front' : facing === 'up' ? 'back' : 'side';
    const view = root.querySelector<SVGGElement>(`.pet-view-${viewName}[data-pose="upright"]`);
    if (!view || !shown(view)) throw new Error(`Motion Lab pet observation: the upright ${viewName} view is not shown for ${petKind} (${facing})`);
    const fail = (what: string): never => {
      throw new Error(`Motion Lab pet observation: ${what}`);
    };
    const query = <T extends Element>(selector: string, what: string): T => {
      const el = view.querySelector<T>(selector);
      if (!el) fail(`node not found: ${what} (${selector})`);
      return el!;
    };
    const pair = (text: string | null | undefined, what: string, fallback?: readonly [number, number]): { x: number; y: number } => {
      if (text === null || text === undefined || text.trim() === '') {
        if (fallback) return { x: fallback[0], y: fallback[1] };
        fail(`${what} is missing or not "x,y" (got "${String(text)}")`);
      }
      const parts = (text ?? '').trim().split(/[\s,]+/).map(Number);
      if (parts.length !== 2 || !parts.every(Number.isFinite)) fail(`${what} is missing or not "x,y" (got "${String(text)}")`);
      return { x: parts[0]!, y: parts[1]! };
    };
    const number = (text: string | null | undefined, what: string, fallback?: number): number => {
      if ((text === null || text === undefined || text === '') && fallback !== undefined) return fallback;
      const n = Number(text);
      if (text === null || text === undefined || text === '' || !Number.isFinite(n)) fail(`${what} is missing or not a number (got "${String(text)}")`);
      return n;
    };
    const canvas = (node: SVGGraphicsElement, x: number, y: number, what: string): { x: number; y: number } => {
      const p = toCanvas(root, node, x, y);
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) fail(`canvas matrix unavailable for ${what}`);
      return p!;
    };
    const anchors: LabPetAnchor[] = [];
    const add = (id: string, p: { x: number; y: number }): void => {
      anchors.push({ id, x: p.x, y: p.y });
    };

    // ---- 1. 爪和腿：.pet-paw-wrap 的 transform 作用在 data-origin 上；.pet-leg-fill 的 d（M 挂点 Q 膝 踝）
    const torsoEl = view.querySelector<SVGGElement>('.pet-torso') ?? view.querySelector<SVGGElement>('.pet-chest');
    if (!torsoEl) fail('node not found: torso / chest (.pet-torso, .pet-chest)');
    const bodyEllipse = torsoEl!.querySelector<SVGEllipseElement>('ellipse');
    if (!bodyEllipse) fail('node not found: torso ellipse');
    const centerOf = (node: Element): { x: number; y: number } => ({
      x: number(node.getAttribute('cx'), 'center cx', 0),
      y: number(node.getAttribute('cy'), 'center cy', 0),
    });
    const headEl = query<SVGGElement>('.pet-head', 'head');
    const headCircle = Array.from(headEl.querySelectorAll<SVGCircleElement>('circle')).find((c) => number(c.getAttribute('r'), 'head circle r', 0) >= 20);
    if (!headCircle) fail('the first circle inside .pet-head is not the head (r < 20): the renderer changed its markup');
    const tailEl = query<SVGGElement>('.pet-tail', 'tail');
    const earsEl = query<SVGGElement>('.pet-ears', 'ears');
    const wings: Array<{ side: 'l' | 'r'; group: SVGGElement; ellipse: SVGEllipseElement }> = [];
    for (const side of ['l', 'r'] as const) {
      const group = view.querySelector<SVGGElement>(`.pet-wing-${side}`);
      if (!group) continue;
      const ellipse = group.querySelector<SVGEllipseElement>('ellipse');
      if (!ellipse) fail(`node not found: wing ${side} ellipse`);
      wings.push({ side, group, ellipse: ellipse! });
    }

    const partTransform = (el: Element): { pivot: { x: number; y: number }; rotateDeg: number } => {
      const text = el.getAttribute('transform');
      return { pivot: petPivotOfTransform(text), rotateDeg: petRotateDegOf(text) };
    };
    const torsoPart = partTransform(torsoEl!);
    const headPart = partTransform(headEl);
    const tailPart = partTransform(tailEl);
    const earsPart = partTransform(earsEl);

    // 爪 / 腿 / 挂点（先算，角度要用）
    interface PawRecord {
      index: number;
      paw: { x: number; y: number };
      root: { x: number; y: number };
      ankle: { x: number; y: number };
      pitchDeg: number;
    }
    const paws: PawRecord[] = [];
    const lifts: Record<string, number> = {};
    const pawGroups = all<SVGGElement>(view, 'g[data-paw]');
    if (pawGroups.length === 0) fail('no jointed feet (g[data-paw]) in the shown view');
    // 按 data-paw 序号排列：Node 通道 readPetStructure 按 0..3 取爪，文档序在侧面 / 镜像渲染里不一定同序
    pawGroups.sort((a, b) => Number(a.getAttribute('data-paw')) - Number(b.getAttribute('data-paw')));
    for (const group of pawGroups) {
      const index = number(group.getAttribute('data-paw'), 'paw index');
      if (!Number.isInteger(index) || index < 0) fail(`paw index is not a non-negative integer (got "${String(group.getAttribute('data-paw'))}")`);
      const origin = pair(group.getAttribute('data-origin'), `paw ${index} data-origin`);
      const socketText = group.getAttribute('data-socket');
      const socket = socketText === null ? { x: origin.x, y: origin.y - 14 } : pair(socketText, `paw ${index} data-socket`);
      number(group.getAttribute('data-bone'), `paw ${index} data-bone`);
      const ankleOff = number(group.getAttribute('data-ankle-off'), `paw ${index} data-ankle-off`);
      const legPath = group.querySelector<SVGPathElement>('.pet-leg-fill');
      if (!legPath) fail(`node not found: paw ${index} leg path (.pet-leg-fill)`);
      const pawWrap = group.querySelector<SVGGElement>('.pet-paw-wrap');
      if (!pawWrap) fail(`node not found: paw ${index} paw wrap (.pet-paw-wrap)`);
      const paw = canvas(pawWrap!, origin.x, origin.y, `paw ${index} center`);
      const pawAttach = canvas(pawWrap!, origin.x, origin.y - ankleOff, `paw ${index} ankle attach`);
      // 静止爪心（data-origin 经 g[data-paw] 父节点的矩阵）与渲染出的爪心在 y 上的差 = 抬起量
      const stationary = canvas(group, origin.x, origin.y, `paw ${index} stationary center`);
      lifts[String(index)] = stationary.y - paw.y;
      add(`paw_${index}`, paw);
      add(`paw_attach_${index}`, pawAttach);
      const pathPoints = (() => {
        const m = PET_LEG_PATH.exec((legPath!.getAttribute('d') ?? '').trim());
        if (!m) fail(`paw ${index} leg path d is not "M x y Q x y x y" (got "${String(legPath!.getAttribute('d'))}")`);
        const n = (m ?? []).slice(1).map(Number);
        return {
          start: canvas(legPath!, n[0]!, n[1]!, `paw ${index} leg root`),
          control: canvas(legPath!, n[2]!, n[3]!, `paw ${index} knee`),
          end: canvas(legPath!, n[4]!, n[5]!, `paw ${index} ankle`),
        };
      })();
      add(`leg_root_${index}`, pathPoints.start);
      add(`knee_${index}`, pathPoints.control);
      add(`ankle_${index}`, pathPoints.end);
      add(`socket_${index}`, canvas(torsoEl!, socket.x, socket.y, `paw ${index} socket on the torso`));
      paws.push({
        index,
        paw,
        root: pathPoints.start,
        ankle: pathPoints.end,
        pitchDeg: petRotateDegOf(pawWrap!.getAttribute('transform')),
      });
    }

    // ---- 2. 部件锚点：头圆 / 躯干椭圆 / 翼椭圆中心（和 Node 通道 probeAnchors 的 center 同一口径）
    add('head', canvas(headCircle!, centerOf(headCircle!).x, centerOf(headCircle!).y, 'head circle'));
    const bodyCenter = centerOf(bodyEllipse!);
    add('torso', canvas(bodyEllipse!, bodyCenter.x, bodyCenter.y, 'torso ellipse'));
    for (const wing of wings) {
      const c = centerOf(wing.ellipse);
      add(`wing_${wing.side}`, canvas(wing.ellipse, c.x, c.y, `wing ${wing.side} ellipse`));
    }

    // ---- 3. 躯干 / 头颈 / 尾根 / 耳根 / 翼根：子段矩阵作用于枢轴 ≡ 父段矩阵作用于同一个静止点
    add('torso_pivot', canvas(torsoEl!, torsoPart.pivot.x, torsoPart.pivot.y, 'torso pivot'));
    add('neck_head', canvas(headEl, headPart.pivot.x, headPart.pivot.y, 'neck under the head'));
    add('neck_torso', canvas(torsoEl!, headPart.pivot.x, headPart.pivot.y, 'neck on the torso'));
    add('tail_root_tail', canvas(tailEl, tailPart.pivot.x, tailPart.pivot.y, 'tail root under the tail'));
    add('tail_root_torso', canvas(torsoEl!, tailPart.pivot.x, tailPart.pivot.y, 'tail root on the torso'));
    add('ear_root_ear', canvas(earsEl, earsPart.pivot.x, earsPart.pivot.y, 'ear root under the ears'));
    add('ear_root_head', canvas(headEl, earsPart.pivot.x, earsPart.pivot.y, 'ear root on the head'));
    for (const wing of wings) {
      const w = partTransform(wing.group);
      add(`wing_root_${wing.side}_wing`, canvas(wing.group, w.pivot.x, w.pivot.y, `wing ${wing.side} root under the wing`));
      add(`wing_root_${wing.side}_torso`, canvas(torsoEl!, w.pivot.x, w.pivot.y, `wing ${wing.side} root on the torso`));
    }

    // ---- 4. 关节角（度）：transform 的 rotate + 腿根→踝的方向；和 Node 通道同一组键名
    const angles: Record<string, number> = {
      torso_pitch: torsoPart.rotateDeg,
      head_tilt: headPart.rotateDeg,
      tail: tailPart.rotateDeg,
      ears: earsPart.rotateDeg,
    };
    for (const wing of wings) angles[`wing_${wing.side}`] = petRotateDegOf(wing.group.getAttribute('transform'));
    for (const paw of paws) {
      angles[`leg_${paw.index}`] = (Math.atan2(paw.ankle.x - paw.root.x, paw.ankle.y - paw.root.y) * 180) / Math.PI;
      angles[`paw_pitch_${paw.index}`] = paw.pitchDeg;
    }
    const profile = controller.state.profile;
    if (!profile || !Number.isFinite(profile.distance)) fail('the motion controller has no profile distance');
    const distanceNow = profile!.distance;
    const velocityNow = velocity();
    if (!(velocityNow > 0) || !Number.isFinite(velocityNow)) fail(`motion velocity is not positive (${String(velocityNow)})`);
    return {
      species: petKind,
      facing,
      viewName,
      anchors,
      lifts,
      angles,
      profileDistance: distanceNow,
      cycleMs: (1000 * distanceNow) / velocityNow,
      secondaryTimeSec: controller.state.time ?? 0,
      secondaryEnergy: controller.state.energy ?? 1,
    };
  }

  /** 一个朝向的画面单独取出来，坐标换回角色画布（人物默认 0 0 320 400）：给逐帧截图和局部放大用 */
  function viewOf(facing:FacingDir,box?:string):string {
    const root=rigRoots[rigDirs.indexOf(facing)];
    if(!root) return '';
    const [x,y,w,h]=(box??(species()?'-12 -12 124 124':'0 0 320 400')).split(' ').map(Number);
    if([x,y,w,h].some((n)=>!Number.isFinite(n))||w<=0||h<=0) throw new RangeError('Motion Lab: bad viewBox '+String(box));
    const copy=root.cloneNode(true) as Element;
    // 导出前把藏起来的视图去掉：SVG 当图片用时读不到场景样式表
    const shown=shownIn(root);
    const views=all(root,VIEW_SELECTOR);
    all(copy,VIEW_SELECTOR).forEach((el,k)=>{
      if(!shown(views[k]!)) el.remove();
    });
    const inner=copy.firstElementChild;
    // 里面那组把画布原点挪到脚底并按朝向镜像：外面补一次平移，画面回到画布坐标
    const [ox,oy]=canvasOrigin();
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}" width="${Math.round(w)}" height="${Math.round(h)}"><g transform="translate(${ox} ${oy})">${inner?new XMLSerializer().serializeToString(inner):''}</g></svg>`;
  }

  /** 定到某个相位，取这一帧：画面（单朝向、画布坐标）和关节读数出自同一次渲染 */
  function frameAt(facing:FacingDir,phase:number,box?:string):LabFrame {
    seek(phase);
    return {facing,phase,q,renderSeq:renders,anchors:anchorsOf(facing),svg:viewOf(facing,box)};
  }

  // 60 号 §4：开发期采集桥。本模块只在开发构建里加载（main.ts 仅在 DEV 下动态 import），生产包里没有；
  // 逐帧视觉验收脚本用它固定外观 / 身形 / 动作 / 相位后截图或取 SVG，不写游戏存档，不另起动画引擎。
  Object.assign(window, {
    motionLab: {
      setOutfit(patch: Partial<Outfit> | null) { outfitOverride = patch; build(); },
      setAppearance(patch: Partial<Appearance>) {
        if(patch.skin!==undefined){
          if(![...tone.options].some(o=>o.value===patch.skin)) throw new RangeError('Motion Lab: unknown skin '+patch.skin);
          tone.value=patch.skin;
        }
        if(patch.eyes!==undefined){
          if(![...eyeTone.options].some(o=>o.value===patch.eyes)) throw new RangeError('Motion Lab: unknown eyes '+patch.eyes);
          eyeTone.value=patch.eyes;
        }
        // 体型预设（成人 / 儿童）和宠物由 setWho 选，这里不碰；只切男孩 / 女孩的基础身形
        if(patch.bodyType!==undefined){
          if(patch.bodyType!=='boy'&&patch.bodyType!=='girl') throw new RangeError('Motion Lab: unknown body type '+String(patch.bodyType));
          if(!Object.hasOwn(HUMAN_BODY_PROFILES,who.value)&&!species()) who.value=patch.bodyType==='boy'?'boy':'player';
        }
        build();
      },
      setWho(id: string) { who.value = id; behavior.value = '默认'; resetControls(); build(); },
      setBehavior(id: string) {
        if (id !== '默认' && !PET_ALL_ACTIONS.some((a) => a.id === id)) throw new RangeError('Motion Lab: unknown behavior ' + id);
        applyBehaviorSelection(id);
      },
      setMode(id: string) {
        if (![...mode.options].some((option) => option.value === id)) throw new RangeError('Motion Lab: unknown mode ' + id);
        mode.value = id; phase = 0; resetControls(); build();
      },
      setGait(spec: LabGaitSpec) {
        for(const [key,value] of Object.entries(spec)){
          const input=GAIT_INPUTS[key as keyof LabGaitSpec];
          if(!input||typeof value!=='number'||!Number.isFinite(value)) throw new RangeError('Motion Lab: unknown gait parameter '+key);
          input.value=String(value);
          if(key==='palmWidth') customWidth=true;
          input.nextElementSibling!.textContent=input.value;
        }
        build();
      },
      setEquipment(id: string) {
        if (![...equipment.options].some((option) => option.value === id)) throw new RangeError('Motion Lab: unknown equipment ' + id);
        equipment.value = id; build();
      },
      setPreset(id: string) {
        if (![...preset.options].some((option) => option.value === id)) throw new RangeError('Motion Lab: unknown preset ' + id);
        preset.value = id; phase = 0; resetControls(); build();
      },
      /** 画面：facing = null 回到四向；给了就只出这一个朝向（裁剪、特写和放大沿用面板上的选项） */
      setView(view: LabViewSpec) {
        if('facing' in view){
          if(view.facing!==null&&!dirs.includes(view.facing as FacingDir)) throw new RangeError('Motion Lab: unknown facing '+String(view.facing));
          soloDir=view.facing??null;
          if(view.facing) direction.value=view.facing;
        }
        if(view.zoom!==undefined){
          if(![...zoom.options].some(o=>o.value===String(view.zoom))) throw new RangeError('Motion Lab: unknown zoom '+String(view.zoom));
          zoom.value=String(view.zoom);
        }
        if(view.focus!==undefined){
          if(![...focus.options].some(o=>o.value===view.focus)) throw new RangeError('Motion Lab: unknown focus '+String(view.focus));
          focus.value=view.focus;
        }
        if(view.overlay!==undefined){
          if(![...overlay.options].some(o=>o.value===view.overlay)) throw new RangeError('Motion Lab: unknown overlay '+String(view.overlay));
          overlay.value=view.overlay;
        }
        build();
      },
      setPlaying(on: boolean) { playing = on; },
      seek(p: number) { seek(p); },
      /** 确定性推进一帧实时回放（走 draw(p, dt) 连续分支，供自动化与测试不依赖 RAF 驱动） */
      advance(dtMs: number) { if (dtMs > 0) draw(phase, dtMs); },
      phase: () => phase,
      /** 到现在一共画了多少帧：取到的画面和同一帧的关节读数靠它对上 */
      renderSeq: () => renders,
      state: () => ({
        who: who.value, behavior: behavior.value, mode: mode.value, equipment: equipment.value, preset: preset.value, speed: Number(speed.value),
        gait: controller.state.spec, facings: [...rigDirs], simFacings: rigSims.map((sim) => sim.ctrl.state.facing ?? null), simPhases: rigSims.map((sim) => Number(sim.ctrl.state.phase.toFixed(4))),
      }),
      /** 54/56/60 号实时测量指标（直接来自 solver / rig / DOM 探针） */
      telemetry: computeTelemetry,
      /** 导出结构化运动证据 JSON（含 seed / profile / bodyType / facing / gait / outfit / heldItem / sourceDigest / commitSHA） */
      exportEvidence: buildEvidencePayload,
      /** 四个朝向的整幅画面（场景坐标 1120×460） */
      svg: () => snapshot(),
      /** 只取一个朝向，坐标换回角色画布（人物 320×400） */
      viewSvg: viewOf,
      /** 这个朝向画面里的关节和标记点（画布坐标） */
      anchors: anchorsOf,
      /** 宠物这一帧的真实 DOM 读出：与 Node 通道同口径的爪 / 腿 / 部件锚点、抬起量、关节角、名义步距 */
      petObservation: petObservationOf,
      /** D09 遮挡层证据：前 / 后层的文档序、可见性、有效透明度、包围盒与重叠区像素 alpha 覆盖率 */
      layerEvidence: layerEvidenceOf,
      /** 任意节点的包围盒中心（服饰片、背包、头发……按选择器给） */
      marks: marksOf,
      /** 按选择器读露出来的全部节点：属性原样带回，参考点换算成画布坐标（服饰片 / 腿挂点这类没有关节锚点的部件） */
      points: pointsOf,
      /** 定到某个相位，取这一帧的画面和关节读数 */
      frame: frameAt,
      /** 真实连续录像：每个动画帧都录进去，带回每帧时序 */
      record: recordClip,
    },
  });

  // ── 独立 Pixi 采样桥（不改动 window.motionLab 的任何字段或默认行为；仅阶段一 Lab 验证用） ──
  const mlApi=():MotionLabExistingApi=>(window as unknown as {motionLab:MotionLabExistingApi}).motionLab;
  Object.assign(window, {
    motionLabPixi: {
      async ready() {
        await applyRenderModeSelection();
        return this.state();
      },
      getRenderMode:()=>pixiModeSelLabel(),
      getRenderModeKey:()=>pixiModeValue(),
      async setRenderMode(mode:string) {
        const key=pixiModeKeyFromInput(mode);
        labRenderMode=key;
        pixiDirtySlots=true;
        await applyRenderModeSelection();
        return this.state();
      },
      async setOutfit(patch:Partial<Outfit>|null) { mlApi().setOutfit(patch); await afterExternalBuild(); },
      async setAppearance(patch:Partial<Appearance>) { mlApi().setAppearance(patch); await afterExternalBuild(); },
      async setWho(id:string) { mlApi().setWho(id); await afterExternalBuild(); },
      async setMode(id:string) { mlApi().setMode(id); await afterExternalBuild(); },
      async setEquipment(id:string) { mlApi().setEquipment(id); await afterExternalBuild(); },
      async setView(view:LabViewSpec) { mlApi().setView(view); await afterExternalBuild(); },
      async setBehavior(id:string) { mlApi().setBehavior(id); await afterExternalBuild(); },
      async setPreset(id:string) { mlApi().setPreset(id); await afterExternalBuild(); },
      async setGait(spec:LabGaitSpec) { mlApi().setGait(spec); await afterExternalBuild(); },
      async setCount(countId:string) {
        if(![...count.options].some((o)=>o.value===countId))throw new RangeError('Motion Lab Pixi: unknown count '+countId);
        count.value=countId;build();await afterExternalBuild();
      },
      async setMotionOn(on:boolean) { document.documentElement.dataset.motion=on?'on':'off';draw(phase); },
      setPlaying(on:boolean) { playing=on;toggle.textContent=on?'暂停':'播放'; },
      async seek(p:number) {
        seek(p);
        if(pixiModeValue()==='pixi'&&!species()){
          await ensurePixiSyncedIfNeeded();
          renderPixiFromLab(false);
        }else if(pixiModeValue()==='pixi'&&species()){
          await renderPetPixiFromLab(true);
        }
        return {phase,renderSeq:renders};
      },
      async advance(dtMs:number) {
        if(dtMs>0)draw(phase,dtMs);
        if(pixiModeValue()==='pixi'&&!species()){
          await ensurePixiSyncedIfNeeded();
          renderPixiFromLab(true);
        }else if(pixiModeValue()==='pixi'&&species()){
          await renderPetPixiFromLab(false);
        }
        return {phase,renderSeq:renders};
      },
      phase:()=>phase,
      renderSeq:()=>renders,
      slotLayout:()=>builtBaseSlot.map((b,i)=>({
        index:i,facing:rigDirs[i],
        baseX:b.x,baseY:b.y,baseScale:b.scale,
        pairScale:b.scale*0.62,pairOffset:b.scale*72,
        svgX:b.x-b.scale*72,pixiX:b.x+b.scale*72,
      })),
      state:()=>({
        renderMode:pixiModeSelLabel(),
        renderModeKey:pixiModeValue(),
        playing,phase,
        rigs:rigs.length,
        pixiReady:Boolean(pixiStage),
        pixiSlotCount,
        pixiDirtySlots,
        pixiError:pixiStageError,
        sharedStateProof:lastSharedStateProof,
        contextCount:pixiStage?pixiStage.stats().contextCount:0,
        pixiTickerStarted:pixiStage?pixiStage.stats().pixiTickerStarted:null,
      }),
      stats:()=>pixiStage?pixiStage.stats():null,
      resetDrift:()=>{pixiStage?.resetWorldLocks();},
      gpuInfo:()=>{
        const c=document.createElement('canvas');
        const gl=(c.getContext('webgl2')??c.getContext('webgl')) as WebGLRenderingContext|null;
        if(!gl)return null;
        const ext=gl.getExtension('WEBGL_debug_renderer_info');
        return {version:gl.getParameter(gl.VERSION) as string,renderer:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) as string:gl.getParameter(gl.RENDERER) as string,vendor:ext?gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) as string:gl.getParameter(gl.VENDOR) as string};
      },
      textureInfo:()=>({
        logicalExpected:{width:320,height:400},
        pixelExpected:{width:640,height:800,resolution:2},
        samples:pixiStage?pixiStage.textureSamples(12):[],
        cache:pixiStage?pixiStage.stats().textureCache:null,
        contextCount:pixiStage?pixiStage.stats().contextCount:0,
      }),
      svgIntegrity:()=>({
        baseTransformsMatch:rigRoots.every((el,i)=>el.getAttribute('transform')===builtBaseTransform[i]),
        allRootsVisible:rigRoots.every((el)=>el.style.display!=='none'),
        isDirectChildOfPanel:scene.parentElement===panel,
        viewBox:scene.getAttribute('viewBox'),
      }),
      measureFrames:measurePixiFrames,
    },
  });
}
