import { MotionLabSupport } from './motionLabSupport';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../core/scene/navigation/spatialAnchors';
import { GRIP_IDS, PALM_OFFSET, limbScaleFor, type GripId } from '../../../renderers/actor/limbs';
import { BONES, REST,type ArmSolution,type HandSide } from '../../../core/scene/movement/upperLimb';
import type { LimbPose } from '../../../renderers/actor/limbs';
import type { ActorGesture, CharacterProp } from '../../../renderers/actor/character';
import type { Content } from '../../../core/content';
import type { Appearance, FacingDir, HumanBodyProfileId, Outfit, PetKind } from '../../../core/types';
import { DEFAULT_OUTFIT } from '../../../core/save/default';
import { ActorMotionController, human, limbIdOf, resolvedHumanSpec, validateProfile, type ActorGaitState, type ContactProfile } from '../../../core/scene/movement/actorMotion';
import { animalPose, petLegReach, type PetLegRest } from '../../../core/scene/movement/animalSolver';
import { DEFAULT_HUMAN_RUN_SCALE, perspectiveSpeedScale, runScaleOf } from '../../../core/scene/movement/biomechanics';
import { DUCK_SWIM_PROFILE, PET_FAMILIES_V2_PROFILES, petGaitTuningOf } from '../../../core/scene/movement/petGaitFamilies';
import { HUMAN_GAIT3D_SPECS } from '../../../core/scene/movement/humanGait3d';
import type { GaitKind } from '../../../core/scene/movement/gait';
import { PET_SPECIES_GAIT, PET_ALL_ACTIONS, PET_CANVAS_UNITS_PER_WORLD } from '../../../core/scene/actor/petSpecies';
import { HUMAN_BODY_PROFILES, renderCharacter4DirInner } from '../../../renderers/actor/character';
import { renderPet4DirInner } from '../../../renderers/actor/pets';
import { ActorGaitRig, DEFAULT_ARM_GAIN, armHandMappingForFacing, pxPerUnitOf } from '../actor/actorGaitRig';
import { h } from '../../dom';
import { SceneScope } from '../../scope';
import { mountMotionLabSandbox, type MotionLabSandboxHandle } from './motionLabSandbox';
import { LAB_TAB_STYLES } from './motionLabSandboxView';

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
const CLIP_WIDTH = 1120;
const CLIP_HEIGHT = 460;
const CLIP_BITS_PER_SECOND = 6_000_000;

type CaptureTrack = MediaStreamTrack & { requestFrame?: () => void };

/** 把当前场景 SVG 字符串解码成可 drawImage 的位图；完成后释放临时 URL。 */
function decodeClipFrame(xml: string): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
  const img = new Image();
  img.src = url;
  return img.decode().then(
    () => { URL.revokeObjectURL(url); return img; },
    error => { URL.revokeObjectURL(url); throw error; },
  );
}

/**
 * 冷启动编码器在首次交回编码数据前不会把输入画面写成视频帧（旧版因此先画静止首姿，实测正片静止 0.19–2.1s）。
 * 正片开录前用独立同尺寸画布把编码器跑到出包；这段热身画面不进正片、也不计入正片时序。
 */
async function warmUpClipEncoder(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = CLIP_WIDTH; canvas.height = CLIP_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CaptureTrack | undefined;
  if (!track || typeof track.requestFrame !== 'function') { stream.getTracks().forEach(t => t.stop()); return; }
  let recorder: MediaRecorder | undefined;
  try {
    recorder = new MediaRecorder(stream, { videoBitsPerSecond: CLIP_BITS_PER_SECOND });
    const warm = recorder;
    let gotChunk = false;
    const stopped = new Promise<void>(resolve => { warm.onstop = () => resolve(); });
    warm.ondataavailable = e => { if (e.data && e.data.size > 1024) gotChunk = true; };
    ctx.fillStyle = '#fff8ed'; ctx.fillRect(0, 0, CLIP_WIDTH, CLIP_HEIGHT);
    warm.start(100);
    const deadline = performance.now() + 3000;
    let step = 0;
    while (!gotChunk && performance.now() < deadline) {
      ctx.fillStyle = '#fff8ed'; ctx.fillRect(0, 0, CLIP_WIDTH, CLIP_HEIGHT);
      ctx.fillStyle = '#b7968e'; ctx.fillRect(20 + (step++ % 30) * 8, 30, 90, 50);
      track.requestFrame();
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    if (warm.state !== 'inactive') warm.stop();
    await stopped;
  } catch {
    // 热身异常不阻塞正片；正片自己的编码与错误处理照常走
  } finally {
    if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch { /* 已停止 */ } }
    stream.getTracks().forEach(t => t.stop());
  }
}

type LabView = 'sandbox' | 'capture';
type CaptureBridge = ReturnType<typeof mountCapture>;

/** 独立宿主先处理验收目录和图鉴。动作页由调用方提供默认视图，显式 capture 优先。 */
export function motionLabViewOf(search: string, fallback: LabView = 'capture'): LabView {
  const query = new URLSearchParams(search);
  if (query.get('mode') === 'capture') return 'capture';
  return query.get('motionLab') === '1' ? 'sandbox' : fallback;
}

// 编译期校验本表与采集桥一一对应。只有实际调用采集方法才同步切模式，
// 检查属性、获取 sandbox 句柄、浏览器探测 then/toJSON 等都不会触发采集。
const CAPTURE_METHODS: Record<keyof CaptureBridge, true> = {
  setOutfit: true, setAppearance: true, setWho: true, setBehavior: true, setMode: true,
  setGait: true, setEquipment: true, setPreset: true, setView: true, setPlaying: true,
  seek: true, advance: true, phase: true, renderSeq: true, state: true, telemetry: true,
  exportEvidence: true, svg: true, viewSvg: true, anchors: true, petObservation: true,
  layerEvidence: true, marks: true, points: true, frame: true, record: true,
};

function captureMethods(getCapture: () => CaptureBridge): CaptureBridge {
  const keys = Object.keys(CAPTURE_METHODS) as (keyof CaptureBridge)[];
  return Object.fromEntries(keys.map(name => [name, (...args: unknown[]) => {
    const method = getCapture()[name] as (...values: unknown[]) => unknown;
    return method(...args);
  }])) as CaptureBridge;
}

const LAB_LAYOUT = `
.motion-lab-shell{position:fixed;inset:0;z-index:99999;overflow:auto;background:#fff8ed}
.lab-tabs{position:absolute;z-index:100000;display:flex;gap:8px;top:6px;left:max(12px,calc(50% - 578px));font:15px/1.3 var(--font-cute)}
.lab-tabs button{width:90px;height:46px}
[data-lab-view="capture"] .lab-tabs{position:fixed;left:auto;right:4vw}
`;

const mountedLabs = new WeakMap<HTMLElement, () => void>();

export function mountMotionLab(app: HTMLElement, content: Content, opts?: { initialView?: LabView }) {
  mountedLabs.get(app)?.();
  const search = typeof window !== 'undefined' && typeof window.location?.search === 'string'
    ? window.location.search : '';
  const shell = h('div', { class: 'motion-lab-shell' });
  const host = h('div');
  const tabs = h('nav', { class: 'lab-tabs', 'aria-label': '实验室模式' });
  const buttons = (['sandbox', 'capture'] as const).map(view => {
    const button = h('button', { type: 'button', dataset: { labTab: view }, text: view === 'sandbox' ? '沙盒实操' : '60号采集' });
    button.onclick = () => setLabView(view);
    tabs.append(button);
    return button;
  });
  shell.append(h('style', { text: LAB_TAB_STYLES + LAB_LAYOUT }), tabs, host);
  app.replaceChildren(shell);

  let capture: CaptureBridge | null = null;
  let sandbox: MotionLabSandboxHandle | null = null;
  let captureScope: SceneScope | null = null;
  let disposed = false;
  function unmountView() {
    captureScope?.dispose();
    captureScope = capture = null;
    sandbox?.dispose();
    sandbox = null;
    host.replaceChildren();
  }
  function setLabView(view: LabView) {
    if (disposed) throw new Error('Motion Lab: disposed');
    if (view !== 'sandbox' && view !== 'capture') throw new RangeError('Motion Lab: unknown view');
    if (view === 'sandbox' ? sandbox : capture) return;
    unmountView();
    app.dataset.labView = view;
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.labTab === view));
    if (view === 'sandbox') sandbox = mountMotionLabSandbox(host, content);
    else {
      captureScope = new SceneScope();
      capture = mountCapture(host, content, captureScope);
    }
  }
  const bridge = {
    ...captureMethods(() => { setLabView('capture'); return capture!; }),
    setLabView,
    get sandbox() { return sandbox; },
  };
  const owner = typeof window === 'undefined' ? null : window as Window & { motionLab?: typeof bridge };
  function dispose() {
    if (disposed) return;
    disposed = true;
    unmountView();
    if (owner?.motionLab === bridge) delete owner.motionLab;
    mountedLabs.delete(app);
    delete app.dataset.labView;
    app.replaceChildren();
  }
  mountedLabs.set(app, dispose);
  try {
    setLabView(opts?.initialView ?? motionLabViewOf(search));
    if (owner) owner.motionLab = bridge;
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

function mountCapture(app: HTMLElement, content: Content, scope: SceneScope) {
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
  const who=select('角色',['player','boy',...Object.keys(HUMAN_BODY_PROFILES),...Object.keys(PET_FAMILIES_V2_PROFILES)]);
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
  let rigs:ActorGaitRig[]=[];
  /** 采集桥只看一个朝向时记在这里（null = 照下拉框的数量出四向或网格） */
  let soloDir:FacingDir|null=null;
  /** 和 rigs 同序：每个画面的朝向、它的根节点 */
  let rigDirs:readonly FacingDir[]=[];
  let rigRoots:readonly SVGGElement[]=[];
  /** 每画一帧加一：取 SVG 或截图时记下它是第几次渲染，画面和同一帧的关节读数才能对上 */
  let renders=0;
  const controller=new ActorMotionController();
  let phase=0,playing=true,prev=0;
  const species=()=>Object.hasOwn(PET_FAMILIES_V2_PROFILES,who.value)?who.value as PetKind:undefined;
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
  const tuned=new Set<HTMLInputElement>();
  function range(label:string,min:number,max:number,step:number,value:number){
    const el=document.createElement('input');
    el.type='range';el.ariaLabel=label;
    Object.assign(el,{min,max,step,value});
    const out=document.createElement('output');
    const row=document.createElement('label');
    row.style.display='inline-block';
    row.append(label,el,out);
    controls.append(row);
    el.oninput=()=>{tuned.add(el);out.value=el.value;build();};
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
    for(const el of [abduction,swing,flex,twist,wrist,curl]) scope.listen(el,'input',()=>{intent.value='自定义';},true);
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
  const stride=range('步距',19,36,1,HUMAN_GAIT3D_SPECS.walk.stride), rate=range('速度%',75,110,1,100);
  const arm=range('摆臂',0,45,1,HUMAN_GAIT3D_SPECS.walk.armSwing), elbow=range('屈肘',0,100,1,HUMAN_GAIT3D_SPECS.walk.elbow), lag=range('滞后',0,.15,.01,HUMAN_GAIT3D_SPECS.walk.lag??0);
  const wrist=range('腕角',-12,12,1,HUMAN_GAIT3D_SPECS.walk.wrist??1), palm=range('掌宽',.5,1,.05,.65);
  const bob=range('起伏',0,13,.05,HUMAN_GAIT3D_SPECS.walk.bob), sway=range('重心',0,4,.1,HUMAN_GAIT3D_SPECS.walk.sway??1.5);
  let customWidth=false;
  scope.listen(palm,'input',()=>{customWidth=true;},true);
  const stance=range('前足支撑',.1,.95,.01,.65), hind=range('后足支撑',.1,.95,.01,.65);
  const ears=range('耳幅',0,30,1,12), tail=range('尾幅',0,30,1,11), hz=range('次级 Hz',0,3,.01,.67);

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
  let petProfile:ContactProfile|undefined;
  function resetControls(){
    tuned.clear();
    const k=kind(), pet=species(), baseline=preset.value==='54';
    const spec=HUMAN_GAIT3D_SPECS[k];
    const old={walk:[24,25,25,1.2],run:[34,40,95,2.6],skip:[26,45,65,6]}[k];
    const run=k==='run', swim=swimming();
    // 与实景一致：陆地按真实腿长裁剪周期，游泳按水面行程。默认值保留完整精度，只有人工调过的滑块参与覆盖。
    const p=pet?(swim?DUCK_SWIM_PROFILE:petLegReach(pet,run,legsOf(pet)).profile):undefined;
    petProfile=p;
    const tuning=pet&&petGaitTuningOf(pet,run,swim);
    const strideDefault=p?.distance??(baseline?old[0]:spec.stride);
    const [min,max]=p?[Math.min(20,Math.floor(strideDefault)),54]:k==='walk'?[19,28]:k==='run'?[28,Math.max(36,spec.stride)]:[23,30];
    Object.assign(stride,{min,max,step:p?.01:1,value:strideDefault});
    arm.value=String(baseline?old[1]:spec.armSwing);
    elbow.value=String(baseline?old[2]:spec.elbow);
    bob.value=String(p?.bob??(baseline?old[3]:spec.bob));
    lag.value=baseline?'0':String(spec.lag??0);wrist.value=baseline?'0':String(spec.wrist??0);sway.value=baseline?'0':String(spec.sway??0);
    stance.value=String(p?.feet.find(f=>f.index===0)?.stance??spec.stance);
    hind.value=String(p?.feet.find(f=>f.index===2)?.stance??.6);
    ears.value=String(tuning?.earAmplitude??0);
    tail.value=String(tuning?.tailAmplitude??0);
    hz.value=String(tuning?.frequency??0);
    for(const el of [arm,elbow,lag,wrist,sway,palm]) el.disabled=!!pet;
    stance.disabled=!pet||swim;
    hind.disabled=!pet||pet==='duck';
    ears.disabled=!tuning?.earAmplitude;
    tail.disabled=!tuning;
    hz.disabled=!tuning?.frequency;
    for(const el of controls.querySelectorAll('input')) el.nextElementSibling!.textContent=el.value;
  }
  function configureState(state:ActorGaitState,index:number){
    const pet=species(),k=kind();
    state.frequency=tuned.has(hz)?+hz.value:undefined;
    state.earAmplitude=tuned.has(ears)?+ears.value:undefined;
    state.tailAmplitude=tuned.has(tail)?+tail.value:undefined;
    if(pet&&petProfile){
      const p=petProfile;
      state.spec=undefined;
      state.profile=[stride,bob,stance,hind].some(el=>tuned.has(el))?{
        ...p,distance:tuned.has(stride)?+stride.value:p.distance,bob:tuned.has(bob)?+bob.value:p.bob,
        feet:p.feet.map(f=>{
          const slider=f.index<2?stance:hind;
          return tuned.has(slider)?{...f,stance:+slider.value}:f;
        }),
      }:p;
      validateProfile(state.profile,pet==='duck'?2:4);
      return;
    }
    const base={...HUMAN_GAIT3D_SPECS[k],stride:+stride.value,armSwing:+arm.value,elbow:+elbow.value,lag:+lag.value,
      wrist:+wrist.value,sway:+sway.value,bob:+bob.value};
    if(preset.value==='54') base.backSwing=k==='walk'?22:k==='run'?35:30;
    state.spec=k==='skip'?base:resolvedHumanSpec(k,rigWorldPerCanvas[index],runFactor(rigDirs[index]),base);
    state.profile=human(k,state.spec);
  }
  /** 每个展示画面按各自朝向的真实 (dx, dy) 驱动独立控制器。 */
  interface RigSim { ctrl:ActorMotionController; x:number; y:number; now:number; ground:number }
  const DIR_VEC:Readonly<Record<FacingDir,readonly [number,number]>>={right:[1,0],left:[-1,0],down:[0,1],up:[0,-1]};
  let rigSims:RigSim[]=[];
  let rigWorldPerCanvas:number[]=[];
  let elapsed=0,travel=0;
  let lastOutfit: Outfit = { ...DEFAULT_OUTFIT };
  let lastHeld: { left: string | null; right: string | null; back: string | null; equipment: string; prop: string | null } = { left: null, right: null, back: null, equipment: 'none', prop: null };
  let lastFrameDomWrites = 0;
  let totalDomWrites = 0;
  let svgRebuilds = 0;
  const support = new MotionLabSupport();
  const domObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === 'attributes') { totalDomWrites += 1; }
          else if (r.type === 'childList') { svgRebuilds += 1; }
        }
      })
    : null;
  domObserver?.observe(scene, { subtree: true, childList: true, attributes: true });
  if (domObserver) scope.own(() => domObserver.disconnect());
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
  const kind=():GaitKind=>activeBehaviorAction()?.anim==='run'||mode.value==='run'?'run':mode.value==='skip'&&!species()?'skip':'walk';
  function swimming(){
    const action=activeBehaviorAction();
    return species()==='duck'&&(action?action.anim==='swim'||action.anim==='splash':mode.value==='swim');
  }
  const motionCommitSha = (): string => (typeof __MOTION_COMMIT_SHA__ !== 'undefined' ? __MOTION_COMMIT_SHA__ : '');
  const motionSourceDigest = (): string => {
    const injected = typeof __MOTION_SOURCE_DIGEST__ !== 'undefined' ? __MOTION_SOURCE_DIGEST__ : '';
    if (injected) return injected;
    const raw = JSON.stringify({
      gaitSpecs: HUMAN_GAIT3D_SPECS,
      petFamilies: PET_FAMILIES_V2_PROFILES,
      duckSwim: DUCK_SWIM_PROFILE,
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
  const runFactor=(dir:FacingDir)=>!species()&&kind()==='run'?runScaleOf(DEFAULT_HUMAN_RUN_SCALE,...DIR_VEC[dir]):1;
  const velocity=(dir=rigDirs.find(dir=>dir===direction.value)??rigDirs[0])=>{
    const pet=species();
    const g=kind();
    return (pet?PET_SPECIES_GAIT[pet][g==='run'?'run':'walk']:g==='run'?ACTOR_JOG_SPEED*runFactor(dir):ACTOR_WALK_SPEED)*Number(rate.value)/100;
  };
  function build(){
    drainDomRecords();
    svgRebuilds += 1;
    support.reset();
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
    const action=activeBehaviorAction();
    const grid=count.value!=='四向';
    const total=soloDir?1:grid?Number(count.value):4;
    const cols=Math.ceil(Math.sqrt(total*2));
    const rows=Math.ceil(total/cols);
    const builtDirs:FacingDir[]=[];
    const builtRoots:SVGGElement[]=[];
    let recordedOutfit: Outfit = { ...DEFAULT_OUTFIT, ...(outfitOverride ?? {}) };
    let recordedHeld: { left: string | null; right: string | null; back: string | null; equipment: string; prop: string | null } = { left: null, right: null, back: null, equipment: equipment.value, prop: null };
    rigs=Array.from({length:total},(_,i)=>{
      const dir=soloDir??dirs[i%4];
      const root=document.createElementNS(scene.namespaceURI,'g') as SVGGElement;
      root.setAttribute('class',(pet?'room-pet':'room-character')+' is-walking');
      root.setAttribute('data-facing',dir);
      root.setAttribute('transform',`translate(${140+280*i} 392) scale(${(pet?.54:.265)*Number(zoom.value)})`);
      if(grid) {
        const x=(i%cols+.5)*1120/cols;
        const y=(Math.floor(i/cols)+.9)*460/rows;
        root.setAttribute('transform',`translate(${x} ${y}) scale(${(pet?.54:.265)*Math.min(1,3.5/rows)})`);
      }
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
      const rig=new ActorGaitRig(root);
      if(dir===direction.value&&!grid) rig.inspect=(side,sol)=>{live[side]=sol;};
      builtDirs.push(dir);builtRoots.push(root);
      return rig;
    });
    lastOutfit = recordedOutfit;
    lastHeld = recordedHeld;
    rigDirs=builtDirs;rigRoots=builtRoots;rigWorldPerCanvas=rigRoots.map((el)=>pet?PET_CANVAS_UNITS_PER_WORLD:1/pxPerUnitOf(el));
    // 主展示朝向（特写朝向，缺省回退第一个）共用主 controller，使 telemetry / exportEvidence 与该画面严格对应
    const mainIdx=Math.max(0,rigDirs.indexOf(direction.value as FacingDir));
    rigSims=rigDirs.map((_,i)=>({ctrl:i===mainIdx?controller:new ActorMotionController(),x:0,y:0,now:0,ground:0}));
    rigSims.forEach((sim,i)=>configureState(sim.ctrl.state,i));
    drainDomRecords();
    draw(phase);
  }
  function computeTelemetry(): LabTelemetry {
    const pet = species();
    const action = activeBehaviorAction();
    const actionMoving = action ? action.anim === 'run' : false;
    const isMovingNow = pet && action ? actionMoving : moving();
    const speedU = isMovingNow ? velocity() : 0;
    const profile = controller.state.profile!;
    const feet = profile.feet;
    const cadenceHz = isMovingNow && profile.distance > 0 ? (speedU * feet.length) / profile.distance : 0;
    const isSwim = swimming();
    const inBinkyAir = Boolean(action?.anim === 'binky' && phase >= 0.2 && phase < 0.72);
    const supportLimbs = isSwim || inBinkyAir
      ? []
      : isMovingNow
        ? feet.filter((f) => (phase - f.at + 1) % 1 < f.stance).map((f) => limbIdOf(pet, f.index))
        : feet.map((f) => limbIdOf(pet, f.index));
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
      ...support.summary(rigDirs),
      jointConnectionError,
      gripPointError,
      domWrites: lastFrameDomWrites,
      totalDomWrites,
      svgRebuilds,
    };
  }
  function updateSupportDrift(): void {
    const pet = species();
    const action = activeBehaviorAction();
    const walking = pet && action ? action.anim === 'run' : moving();
    if (!walking || swimming()) {
      support.endStances();
      return;
    }
    for (let i = 0; i < rigRoots.length; i++) {
      const root = rigRoots[i], sim = rigSims[i];
      if (!root || !sim) continue;
      support.sample(i, root, sim, rigDirs[i] ?? 'right', sim.ctrl.state, rigWorldPerCanvas[i]!);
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
    const pet=species();
    const action=activeBehaviorAction();
    const actionMoving=action?action.anim==='run':false;
    const isMovingNow=pet&&action?actionMoving:moving();
    const isSwimNow=swimming();
    const gaitNow=kind();
    const perspective25d=Boolean(pet)||gaitNow==='skip';
    const baseInput={key:'demo',kind:pet??'human_shoe',moving:isMovingNow,visible:true,surface:ground.value as 'home_wood'|'indoor_tile'|'paving',gait:gaitNow,swimming:isSwimNow,actionAnim:action?.anim,perspective25d} as const;
    if(dt===undefined){
      elapsed=isMovingNow||action?0:p*duration();
      travel=0;
      for(let i=0;i<rigSims.length;i++){
        const sim=rigSims[i]!,dir=rigDirs[i]??(direction.value as FacingDir);
        sim.x=0;sim.y=0;sim.now=0;sim.ground=0;
        sim.ctrl.advance({...baseInput,humanScale:pet?undefined:rigWorldPerCanvas[i],x:0,y:0,discontinuity:'pose'},0);
        sim.ctrl.state.phase=(p+1)%1;
        sim.ctrl.state.blend=1;
        sim.ctrl.state.actionAnim=action?.anim;
        sim.ctrl.state.facing=dir;
      }
    }else{
      elapsed+=dt;
      const stepSec=dt/1000;
      // 与实景共用方向倍率，横跑时速度与有效步距同时增加，保持四向同频。
      for(let i=0;i<rigSims.length;i++){
        const sim=rigSims[i]!,dir=rigDirs[i]??'right';
        const [ux,uy]=DIR_VEC[dir]??[1,0];
        const vGround=velocity(dir);
        const vScreen=isMovingNow?vGround*(perspective25d&&gaitNow!=='run'?perspectiveSpeedScale(ux,uy):1):0;
        sim.x+=ux*vScreen*stepSec;
        sim.y+=uy*vScreen*stepSec;
        if(isMovingNow)sim.ground+=vGround*stepSec;
        sim.now+=dt;
        sim.ctrl.advance({...baseInput,humanScale:pet?undefined:rigWorldPerCanvas[i],x:sim.x,y:sim.y},sim.now);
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
    const armGain=!pet&&gaitNow!=='skip'&&(tuned.has(arm)||preset.value==='54')
      ? DEFAULT_ARM_GAIN[gaitNow]*Number(arm.value)/HUMAN_GAIT3D_SPECS[gaitNow].armSwing:undefined;
    rigs.forEach((rig,i)=>{
      const sim=rigSims[i]??primarySim;
      rig.apply((locked&&pet)||left.intent.value==='自定义'||right.intent.value==='自定义'?null:sim.ctrl.state,rigDirs[i],elapsed%duration(),armGain);
    });
    const { attrs } = drainDomRecords();
    lastFrameDomWrites = attrs;
    renders+=1;
    updateSupportDrift();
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
    const activeProfile = controller.state.profile!;
    const feet=activeProfile.feet;
    const contact=feet.map(f=>!isSwimNow&&(phase-f.at+1)%1<f.stance?'●':'○').join(' ');
    readout.textContent=' q '+q.toFixed(3)+' · φ '+phase.toFixed(3)+' · '+activeProfile.distance+' u · '+tel.speedU.toFixed(1)+' u/s · '+tel.cadenceHz.toFixed(2)+' 步/s · '+travel.toFixed(1)+' u · '+contact+' · DOM '+tel.domWrites+' / '+tel.svgRebuilds;
  }
  function download(blob:Blob, name:string) {
    const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);a.download=name;a.click();
    const revoke = scope.own(() => URL.revokeObjectURL(a.href));
    scope.after(5000, revoke);
  }
  const toggle=button('暂停',()=>{playing=!playing;toggle.textContent=playing?'暂停':'播放';});
  function seek(p:number){playing=false;toggle.textContent='播放';draw(p);}
  button('q 0',()=>seek(moving()?(controller.state.spec?.contactAt??0)/2+.54:0));
  button('单帧',()=>seek(phase+1/32));
  button('减少动态',()=>{const el=document.documentElement;el.dataset.motion=el.dataset.motion==='off'?'on':'off';draw(phase);});
  button('参数 JSON',()=>download(new Blob([JSON.stringify(buildEvidencePayload(),null,2)],{type:'application/json'}),'motion.json'));
  button('证据 JSON',()=>download(new Blob([JSON.stringify(buildEvidencePayload(),null,2)],{type:'application/json'}),'motion-evidence.json'));
  // Inline visibility before exporting. SVG-as-image has no access to the scene stylesheet.
  function serializeScene(hiddenIndices?: readonly number[]): string {
    const copy=scene.cloneNode(true) as SVGSVGElement;
    const selector='.dir-view,.pet-view,[data-pose],.pet-view-front,.pet-view-side,.pet-view-back';
    if(hiddenIndices){
      // 预给的静态下标对应静态 NodeList，逐个移除不受前面移除影响，结果与逐个 getComputedStyle 完全一致
      const list=copy.querySelectorAll(selector);
      for(const i of hiddenIndices) list[i]?.remove();
    }else{
      const originals=scene.querySelectorAll(selector);
      copy.querySelectorAll(selector).forEach((el,i)=>{
        if(getComputedStyle(originals[i]).display==='none') el.remove();
      });
    }
    copy.removeAttribute('style');
    copy.setAttribute('width','1120');
    copy.setAttribute('height','460');
    return new XMLSerializer().serializeToString(copy);
  }
  function snapshot(){
    return serializeScene();
  }


  // 录像等待当前场景的下一帧，不申请第二条 RAF。切换视图时立即结束等待、释放编码器与视频轨道。
  let pendingFrame: { resolve(now: number): void; reject(reason: Error): void } | null = null;
  const interrupted = () => new DOMException('Motion Lab: recording interrupted', 'AbortError');
  function nextFrame() {
    return new Promise<number>((resolve, reject) => {
      if (!scope.active) reject(interrupted());
      else pendingFrame = { resolve, reject };
    });
  }

  /**
   * 60 号 §4：录一段真实的连续画面——每拍把当下推进后的画面画进 canvas，并用手动抓帧（requestFrame）逐帧交给编码器，
   * 保证「画几帧就推几帧」：frames 只记真实推进画面的帧及其真实推出时刻，不按空转循环次数虚报帧数与帧率；
   * 开录前先热身编码器、首帧预先上屏，开录即推进动作，消除首段静止，录满 cycles 周期后再补真实运动收尾防止编码器截尾。
   * speed 是播放倍率：1 原速，0.25 = 用四分之一速度真实录下来的慢放。界面上的「录制」按钮拿同一份结果存文件。
   */
  async function recordClip(opts:{cycles?:number;speed?:number}={}):Promise<LabClip> {
    if(typeof MediaRecorder==='undefined') throw new Error('Motion Lab: MediaRecorder is unavailable');
    if(record.disabled) throw new Error('Motion Lab: recording already in progress');
    const canvas=document.createElement('canvas');
    canvas.width=CLIP_WIDTH;canvas.height=CLIP_HEIGHT;
    const ctx=canvas.getContext('2d');
    if(!ctx) throw new Error('Motion Lab: 2D canvas is unavailable');
    let stream=canvas.captureStream(0);
    let manualTrack=stream.getVideoTracks()[0] as CaptureTrack|undefined;
    if(!manualTrack||typeof manualTrack.requestFrame!=='function'){
      stream.getTracks().forEach(track => track.stop());
      stream=canvas.captureStream(CLIP_FPS);
      manualTrack=undefined;
    }
    const pushToStream=()=>{ manualTrack?.requestFrame?.(); };
    const chunks:Blob[]=[];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream,{videoBitsPerSecond:CLIP_BITS_PER_SECOND});
    } catch (error) {
      stream.getTracks().forEach(track => track.stop());
      throw error;
    }
    const release = scope.own(() => {
      pendingFrame?.reject(interrupted());
      pendingFrame = null;
      if (recorder.state !== 'inactive') recorder.stop();
      stream.getTracks().forEach(track => track.stop());
    });
    recorder.ondataavailable=e=>{if(e.data&&e.data.size)chunks.push(e.data);};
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
      await warmUpClipEncoder();
      if (!scope.active || !panel.isConnected) throw interrupted();
      playing=false;
      const cycle=moving()?1000*distance()/velocity():duration();
      draw(0);
      const from=elapsed;
      // 录制期间视图显隐不变，隐藏视图下标只算一次，避免每帧 getComputedStyle 触发布局重算
      const selector='.dir-view,.pet-view,[data-pose],.pet-view-front,.pet-view-side,.pet-view-back';
      const origViews=scene.querySelectorAll(selector);
      const hiddenIndices:number[]=[];
      origViews.forEach((el,i)=>{if(getComputedStyle(el).display==='none')hiddenIndices.push(i);});
      const overlayText=()=>[who.value,mode.value,equipment.value,speed.value+'×','q '+q.toFixed(3),'φ '+phase.toFixed(3),
        ...(['left','right'] as const).map(side=>side+' '+(live[side]??rest?.hands[side].arm.solution)?.angles.twist.toFixed(1)+'°')].join('  ');
      const paint=(img:HTMLImageElement,text:string)=>{
        ctx.fillStyle='#fff8ed';ctx.fillRect(0,0,CLIP_WIDTH,CLIP_HEIGHT);
        ctx.drawImage(img,0,0);
        ctx.font='17px monospace';ctx.fillStyle='#523856';
        ctx.fillText(text,16,29);
      };
      // 首帧在开录前就画到 canvas，recorder.start 后立刻推出第 0 帧；随后每拍推进与推出同时进行
      paint(await decodeClipFrame(serializeScene(hiddenIndices)),overlayText());
      if (!scope.active || !panel.isConnected) throw interrupted();
      recorder.start(160);
      const startedAtMs=performance.now();
      const pushNow=()=>{
        pushToStream();
        const seq=frames.length;
        frames.push({tMs:Math.round((performance.now()-startedAtMs)*100)/100,scheduledMs:seq*1000/CLIP_FPS,seq});
      };
      pushNow();
      const produce=(dtWallMs:number)=>{
        draw(phase,Math.min(100,Math.max(0,dtWallMs))*rate);
        return {ready:decodeClipFrame(serializeScene(hiddenIndices)),text:overlayText()};
      };
      let pending=produce(1000/CLIP_FPS);
      let lastWall=performance.now();
      const flushStage=async()=>{
        const stage=pending;
        paint(await stage.ready,stage.text);
        if (!scope.active) throw interrupted();
        pushNow();
      };
      const nextStage=()=>{
        const now=performance.now();
        pending=produce(now-lastWall);
        lastWall=now;
      };
      // 满 cycles 周期且实推帧数过 60（frameCount>60 的验收下限）后才进入收尾；收尾同样推进真实动作
      const minFrames=72,tailWallMs=320;
      const targetAnimMs=cycles*cycle;
      while(panel.isConnected && !failure && (elapsed-from<targetAnimMs || frames.length<minFrames)){
        await flushStage();
        nextStage();
        await nextFrame();
      }
      const tailEnd=performance.now()+tailWallMs;
      while(panel.isConnected && !failure && performance.now()<tailEnd){
        await flushStage();
        nextStage();
        await nextFrame();
      }
      await flushStage();
      await nextFrame();
      if(recorder.state!=='inactive') recorder.stop();
      await stopped;
      if (!scope.active) throw interrupted();
      if(failure) throw failure;
      if(elapsed-from<cycles*cycle) throw new Error('Motion Lab: recording interrupted');
      const bytes=new Uint8Array(await new Blob(chunks).arrayBuffer());
      // 页面求值只能带回普通数据：录像按 base64 交出去（每次最多编码 32K 字节，免得参数表溢出）
      let bytesBase64='';
      for(let at=0;at<bytes.length;at+=0x8000) bytesBase64+=String.fromCharCode(...bytes.subarray(at,at+0x8000));
      const lastT=frames[frames.length-1]!.tMs;
      const lastInterval=frames.length>1?Math.max(1,lastT-frames[frames.length-2]!.tMs):1000/CLIP_FPS;
      // endedAtMs 与 tMs 同一录制时钟：落在最后一帧的结束时刻，使 measuredFps 反映真实有效帧率
      const endedAtMs=startedAtMs+lastT+lastInterval;
      return {bytes,bytesBase64:btoa(bytesBase64),mime:recorder.mimeType.split(';')[0]==='video/mp4'?'video/mp4':'video/webm',
        frames,nominalFps:CLIP_FPS,fps:frames.length*1000/Math.max(1,endedAtMs-startedAtMs),speed:rate,cycles,startedAtMs,endedAtMs};
    } finally {
      release();
      if (scope.active) {
        for(const el of inputs) el.removeAttribute('inert');
        record.disabled=false;
        seek(old);
      }
    }
  }
  const record=button('录制 3 周期',async()=>{
    const clip=await recordClip().catch(error => {
      if (scope.active) throw error;
      return null;
    });
    if (!clip || !scope.active) return;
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
    const stopMeasure = scope.own(() => observer.disconnect());
    const size=rigs.length;
    measure.disabled=true;
    probe=(now,cost)=>{
      if(!frames.length && now-started<5000) return;
      if(!frames.length) observer.observe(scene,{subtree:true,childList:true,attributes:true});
      frames.push(now-prev);
      commits.push(cost);
      if(now-started<35000) return;
      stopMeasure();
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
  scope.raf((_dt, now) => {
    if (!panel.isConnected) { scope.dispose(); return; }
    const before=performance.now();
    if(playing && prev) draw(phase,Math.min(100,now-prev)*Number(speed.value));
    probe?.(now,performance.now()-before);
    prev=now;
    pendingFrame?.resolve(now);
    pendingFrame = null;
  });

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
  return {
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
          tuned.add(input);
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
        gait: controller.state.spec ?? null, facings: [...rigDirs], simFacings: rigSims.map((sim) => sim.ctrl.state.facing ?? null), simPhases: rigSims.map((sim) => Number(sim.ctrl.state.phase.toFixed(4))),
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
  };
}
