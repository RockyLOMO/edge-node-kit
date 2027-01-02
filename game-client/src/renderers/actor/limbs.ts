/**
 * 47 号 §4：人物肢体公共模块（纯解析 + 纯 SVG 片段；零 DOM / 存档 / 网络依赖）。
 *
 * 单一真源：
 * - `resolveLimbPose()` 一次解析出某个角色在某个视角 / 姿势 / 体型 / 手势 / 道具下的双臂路径、
 *   手腕、掌心（抓握接触点）、手指朝向与双脚锚点；人物美术、手套、鞋袜、随身包具与手持物全部消费同一份结果；
 * - `renderHandArt()` / `renderFootArt()` 是参数化手与足（五指、五趾、袜、鞋、袜口），不按场景分支；
 * - 尺寸基准按 320×400 角色画布、体型比例系数 1 给出（手掌宽 16、高约 17，含手指总长约 30；
 *   足长约 30、宽约 21），实际按 `limbScaleFor(profile)` 随体型缩放，儿童手脚相对身体更小。
 *
 * 旧的 `resolveHandAnchors`（通用挂点表）不再维护：它和真实手臂末端不一致，正是「物品浮空」的根因。
 */
import type { BodyType, FacingDir, HumanBodyProfileId, ItemDef, Pose } from '../../core/types';
import type { ShoeCut, SockHeight } from '../../../../shared/actor/clothing';

import { REST, projectArm, standRest, type ArmAngles, type ArmSolution, type PalmProjection } from '../../core/scene/movement/upperLimb';
import type { ActorGesture, CharacterProp } from './character';
import { cloudPath, sockDesignOf, starPath, type SockPattern } from './clothingArt';
import { svgUid } from '../uid';
import { shoeAppearance, shoeUpper } from './shoeArt';

export interface LimbPoint {
  readonly x: number;
  readonly y: number;
}

export type LimbView = 'front' | 'back' | 'side';
export type AnatomicalSide = 'left' | 'right';
/** 画布槽位：正面 / 背面按画布左右；侧面按近侧 / 远侧 */
export type HandSlot = 'canvasLeft' | 'canvasRight' | 'near' | 'far';
export type LimbLayer = 'front' | 'back';

/** 47 号 §4.1 的十种握持 */
export type GripId =
  | 'relaxed'
  | 'open'
  | 'grip'
  | 'handle'
  | 'pinch'
  | 'push'
  | 'support'
  | 'steering'
  | 'point'
  | 'hold_hand';

export const GRIP_IDS: readonly GripId[] = [
  'relaxed',
  'open',
  'grip',
  'handle',
  'pinch',
  'push',
  'support',
  'steering',
  'point',
  'hold_hand',
];

/** 哪些握持需要「物体夹在掌心与手指之间」：手指画在物体之上 */
const WRAPS_ITEM: Readonly<Record<GripId, boolean>> = {
  relaxed: false,
  open: false,
  grip: true,
  handle: true,
  pinch: true,
  push: true,
  support: true,
  steering: true,
  point: false,
  hold_hand: false,
};

export interface ArmSegment {
  readonly elbow:LimbPoint;
  readonly solution:ArmSolution;
  readonly intent:Intent;
  readonly bodyType:BodyType;
  readonly facing:FacingDir;
  readonly side:AnatomicalSide;
  readonly d: string;
  readonly shoulder: LimbPoint;
  readonly wrist: LimbPoint;
  /** 腕部切线方向（单位向量，手指沿它伸出） */
  readonly dir: LimbPoint;
}

export interface HandAnchor {
  readonly side: AnatomicalSide;
  readonly slot: HandSlot;
  readonly arm: ArmSegment;
  readonly wrist: LimbPoint;
  /** 掌心 / 抓握接触点：真实手掌、手套、物品抓握点共用 */
  readonly palm: LimbPoint;
  /** 手指朝向（度）：把本地 +Y 转到手指方向 */
  readonly angle: number;
  readonly layer: LimbLayer;
  /** 掌面手势的拇指方向。自然垂手另按可见的掌缘投影。 */
  readonly thumb: 1 | -1;
  readonly restingEdge?: 'thumb' | 'little';
}

export interface LegRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** 与小腿美术一致的旋转（度, 旋转中心 x, y） */
  readonly rot?: readonly [number, number, number];
}

export interface FootAnchor {
  readonly side: AnatomicalSide;
  readonly slot: HandSlot;
  /** 脚底中心（地面接触点，脚点基准不变） */
  readonly sole: LimbPoint;
  /** 可见小腿矩形（画长袜 / 靴筒时沿用它）；坐地盘腿等没有直立小腿时为 null */
  readonly leg: LegRect | null;
  /** 足部朝向：正面 / 背面为俯视（脚尖朝镜头），侧面与盘坐为侧面（脚尖朝 +X 或镜像） */
  readonly heel?: boolean;
  readonly profile: boolean;
  /** 侧面足是否水平镜像（画布左侧的脚尖朝左） */
  readonly mirror: boolean;
}

export interface LimbPoseInput {
  readonly facing: FacingDir;
  readonly pose: Pose;
  readonly floorSit?: boolean;
  readonly bodyType: BodyType;
  readonly bodyProfile?: HumanBodyProfileId;
  readonly gesture?: ActorGesture;
  readonly prop?: CharacterProp;
  readonly carry?: Partial<Record<AnatomicalSide,Carry>>;
  readonly preview?: Partial<Record<AnatomicalSide,Partial<ArmAngles>>>;
}

export interface LimbPose {
  readonly view: LimbView;
  /** 正面 / 背面：a = 画布左臂，b = 画布右臂；侧面：a = 近侧臂，b = 远侧臂 */
  readonly arms: { readonly a: ArmSegment; readonly b: ArmSegment };
  /** a / b 是否由手势替换（要画在脸和头发之上，而不是身体层里） */
  readonly gestureArms: { readonly a: boolean; readonly b: boolean };
  /** 按解剖左右手索引 */
  readonly hands: { readonly left: HandAnchor; readonly right: HandAnchor };
  readonly feet: { readonly left: FootAnchor; readonly right: FootAnchor };
  readonly limbScale: number;
}

export interface FootArt {
  /** 画在小腿之下（裸足 / 袜面） */
  readonly under: string;
  /** 画在小腿之上（袜筒 / 一体鞋身与鞋帮） */
  readonly over: string;
}

// ───────────────────── 尺寸基准（体型比例系数 = 1） ─────────────────────

/** 掌心离腕的距离：物品抓握点、袜口、手套袖口都以此为基准 */
export const PALM_OFFSET = 6;
/** 手掌宽 16（15–20）、掌高约 17（18–24 含腕部过渡）、含手指总长约 30（26–32） */
export const HAND_BASE = { palmW: 16, palmLen: 15.5, fingerW: 3.3, thumbW: 3.7 } as const;
/** 足长约 30（28–36）、宽约 21（20–26） */
export const FOOT_BASE = { length: 30, width: 21 } as const;

const BODY_PROFILE_SCALE: Readonly<Record<HumanBodyProfileId, number>> = {
  adult_man: 1.13,
  adult_woman: 1.11,
  young_man: 1.06,
  young_woman: 1.05,
  young_boy: 0.85,
  young_girl: 0.85,
};

/**
 * 肢体比例系数：手脚相对身体的大小随年龄增长比身高更快。
 * 基准 1 对应默认身形；儿童约 0.78，成人约 1.17–1.2。
 */
export function limbScaleFor(profile?: HumanBodyProfileId): number {
  if (!profile) return 1;
  const h = BODY_PROFILE_SCALE[profile];
  return Math.max(0.72, Math.min(1.22, Math.pow(h, 1.5)));
}

type PoseKey = Pose | 'sitFloor';
export type Carry = 'small'|'bag'|'wand'|'umbrella'|'folded';
export type ArmAction = Exclude<ActorGesture | CharacterProp,'none'> | PoseKey | Carry | 'hold_hand';
interface Intent {
  action:ArmAction;
  grip:GripId;
  angles:Partial<ArmAngles>;
  /** Wrist target relative to the shoulder, expressed for the right arm. */
  target?:readonly [number,number,number];
}
type Recipe=Omit<Intent,'action'> & {hand?:AnatomicalSide};
const push:Recipe={grip:'push',target:[2,48,38],angles:{twist:-72}};
const box:Recipe={grip:'support',target:[5,39,36],angles:{twist:15}};
const ticket:Recipe={hand:'right',grip:'pinch',target:[-11,26,54],angles:{twist:35}};
const ACTIONS:Record<ArmAction,Recipe>={
  stand:{grip:'relaxed',angles:{}},
  sit:{grip:'relaxed',target:[-13,54,26],angles:{twist:-54}},
  sitFloor:{grip:'relaxed',target:[-19,58,23],angles:{twist:-58}},
  wave:{hand:'left',grip:'open',target:[42,-25,9],angles:{twist:18,curl:0}},
  scoop:{hand:'right',grip:'grip',target:[-7,37,48],angles:{twist:-34,curl:.8}},
  taste:{hand:'right',grip:'grip',target:[-12,-13,33],angles:{twist:-10,curl:.8}},
  water:{hand:'right',grip:'grip',target:[42,-40,29],angles:{twist:-12,curl:.84}},
  jump:{grip:'open',angles:{swing:28,abduction:64,flex:42,yaw:-40,twist:28,curl:.1}},
  twirl:{grip:'open',angles:{swing:6,abduction:68,flex:14,yaw:-24,twist:-25,curl:.1}},
  small:{grip:'support',target:[14,41,38],angles:{twist:62}},
  bag:{grip:'handle',angles:{abduction:18,flex:15,swing:5,yaw:2,twist:18,curl:.82}},
  microphone:{hand:'right',grip:'grip',target:[-7,7,37],angles:{twist:14,curl:.83}},
  basket:{hand:'right',grip:'handle',angles:{abduction:23,flex:21,swing:10,yaw:2,twist:15,curl:.84}},
  umbrella:{grip:'grip',target:[18,21,40],angles:{twist:8,curl:.85}},
  folded:{grip:'grip',angles:{abduction:16,swing:4,flex:28,yaw:2,twist:16,curl:.82}},
  wand:{grip:'grip',angles:{abduction:17,swing:8,flex:52,yaw:2,twist:20,curl:.8}},
  cart:push,trolley:push,box,hold_box:box,
  tray:{grip:'support',target:[-3,38,36],angles:{twist:83}},
  steer:{grip:'steering',target:[-7,30,42],angles:{twist:5,curl:.72}},
  cover_eyes:{grip:'open',target:[-14,-43,15],angles:{twist:-14,wrist:14,curl:0}},
  hug_teddy:{grip:'support',target:[-7,25,29],angles:{twist:30}},
  give_toy:{grip:'support',target:[-15,30,52],angles:{twist:68}},
  pat:{hand:'left',grip:'open',target:[30,43,31],angles:{twist:-72,curl:.18}},
  brush:{hand:'left',grip:'grip',target:[32,41,30],angles:{twist:-20,curl:.8}},
  bath_scrub:{grip:'open',target:[-12,38,35],angles:{twist:-40}},
  laser_point:{hand:'left',grip:'grip',target:[41,-15,40],angles:{twist:14,curl:.8}},
  point:{hand:'left',grip:'point',target:[41,-15,40],angles:{twist:14,curl:0}},
  scan:{hand:'right',grip:'grip',target:[-12,34,45],angles:{twist:-28,curl:.82}},
  offer_cash:ticket,tap_card:ticket,
  hold_hand:{grip:'hold_hand',target:[22,8,53],angles:{twist:20,curl:.52}},
};
export function gestureFrame(id:string,side:AnatomicalSide,body:BodyType,facing:FacingDir,time:number,override?:{target?:readonly [number,number,number];shoulderShift?:readonly [number,number];wrist?:number;waveLoop?:boolean}){
  if(id!=='wave'&&id!=='pat'&&id!=='brush'&&id!=='bath_scrub'&&id!=='cover_eyes')return;
  const {angles,target}=ACTIONS[id];
  const [x,y,z]=(override?.target??target)!;
  const wave=id==='wave';
  const reach=wave||id==='cover_eyes'?Math.min(1,time/180):1;
  const stroke=wave||id==='cover_eyes'?0:Math.sin(time*.012);
  // waveLoop：1.5s 后不截断相位，按原 500ms 周期继续摆动；不传时逐字使用原公式
  const deviation=wave?(override?.waveLoop?13*Math.sin(time/500*Math.PI*2):13*Math.sin(Math.min(1,time/1500)*Math.PI*6)):0;
  const bodySign=side==='right'?1:-1;
  // Lift the hand in front of the body, maintaining the elbow pole.
  const base=projectArm(body,side,facing,{...REST,...angles,deviation,wrist:override?.wrist??((angles.wrist??0)+stroke*6)},
    {x:(8+(x-8)*reach+stroke*4)*bodySign,y:65+(y-65)*reach+stroke*2,z:z*reach+Math.sin(reach*Math.PI)*31});
  const shift=override?.shoulderShift;
  if(!shift||(!shift[0]&&!shift[1]))return base;
  // 样板可选抬肩：解算以抬起的肩点为原点，再把屏幕位移折算回原肩点偏移，袖根仍连在原肩点
  return {...base,ex:base.ex+shift[0],ey:base.ey+shift[1],wx:base.wx+shift[0],wy:base.wy+shift[1]};
}
export function actionFrame(id:string,time:number,weight:number) {
  if(id==='jump'||id==='twirl'){
    const a=ACTIONS[id].angles;
    const lift=id==='jump'?(.5-.5*Math.cos(time*2*Math.PI/700)):Math.min(1,time/150);
    const w=weight*lift;
    return {swing:REST.swing+(a.swing!-REST.swing)*w,flex:REST.flex+(a.flex!-REST.flex)*w,
      abduction:REST.abduction+(a.abduction!-REST.abduction)*w,yaw:REST.yaw+(a.yaw!-REST.yaw)*w,
      twist:REST.twist+(a.twist!-REST.twist)*w,wrist:-6*Math.sin(time*2*Math.PI/700)*w,curl:.24-.14*w};
  }
  if(id==='hold_hand') return {swing:-3+49*weight,flex:9+26*weight,abduction:7+11*weight,
    twist:2+18*weight,curl:.22+.4*weight};
  return undefined;
}
/** Resolve the elbow against a stationary handle as the shoulder rises. */
export function pushingArm(body:BodyType,side:AnatomicalSide,facing:FacingDir,rise:number){
  const [x,y,z]=push.target!;
  return projectArm(body,side,facing,{...REST,...push.angles},
    {x:side==='right'?x:-x,y:y+rise,z});
}

export function carryAngles(action:string){
  if(action==='bag'||action==='wand'||action==='folded') return {...REST,...ACTIONS[action].angles};
  return undefined;
}
function intentFor(input:LimbPoseInput,side:AnatomicalSide,key:PoseKey):Intent {
  const held=input.carry?.[side];
  const prop=input.prop!=='none'?input.prop:undefined;
  const gesture=input.gesture!=='none'?input.gesture:undefined;
  const eligible=(id:ArmAction)=>{
    // A side-facing seated actor uses the visible hand. Occupied hands keep their original grips.
    if (key==='sit' && (id==='scoop'||id==='taste'||id==='wave') &&
        (input.facing==='left'||input.facing==='right')) return input.facing===side;
    return !ACTIONS[id].hand||ACTIONS[id].hand===side;
  };
  const conflict=gesture&&!ACTIONS[gesture].hand&&(input.carry?.left||input.carry?.right);
  const action=prop&&eligible(prop)?prop:held??(gesture&&!conflict&&eligible(gesture)?gesture:eligible(key)?key:'stand');
  return {...ACTIONS[action],action};
}

function solveHand(input:LimbPoseInput,key:PoseKey,side:AnatomicalSide,slot:HandSlot,scale:number):HandAnchor{
  const intent=intentFor(input,side,key);
  const {bodyType,facing}=input;
  const sign=side==='right'?1:-1;
  const profile=slot==='near'||slot==='far';
  const shoulder={x:profile?(slot==='near'?158:150):160+(slot==='canvasLeft'?-1:1)*(bodyType==='boy'?36:34),
    y:profile?208:bodyType==='boy'?210:208};
  const override=input.preview?.[side];
  const angles=key==='stand' && intent.action==='stand' && !input.preview
    ? standRest(bodyType) : {...REST,...intent.angles,...override};
  const t=override?undefined:intent.target;
  const solution=projectArm(bodyType,side,facing,angles,t?{x:t[0]*sign,y:t[1],z:t[2]}:undefined);
  const {ex,ey,wx,wy,projection}=solution;
  const elbow={x:shoulder.x+ex,y:shoulder.y+ey};
  const wrist={x:shoulder.x+wx,y:shoulder.y+wy};
  const angle=projection.angle;
  const dir={x:-Math.sin(angle*Math.PI/180),y:Math.cos(angle*Math.PI/180)};
  const palm={x:wrist.x+dir.x*PALM_OFFSET*scale,y:wrist.y+dir.y*PALM_OFFSET*scale};
  const d=`M${shoulder.x} ${shoulder.y}L${elbow.x} ${elbow.y}L${wrist.x} ${wrist.y}`;
  const arm={d,bodyType,side,facing,shoulder,elbow,wrist,dir,solution,intent};
  const restingEdge=intent.action==='stand'&&!profile?(facing==='down'?'thumb':'little'):undefined;
  return {arm,slot,side,wrist,palm,angle,layer:slot==='far'?'back':'front',thumb:projection.thumbX<0?-1:1,restingEdge};
}

// ───────────────────── 双脚锚点表 ─────────────────────

interface FootSpec {
  readonly sole: LimbPoint;
  readonly leg: LegRect | null;
  readonly profile?: boolean;
  readonly mirror?: boolean;
}

function footPair(a: FootSpec, b: FootSpec): readonly [FootSpec, FootSpec] {
  return [a, b];
}

const leg = (x: number, y: number, w: number, h: number, rot?: readonly [number, number, number]): LegRect => ({ x, y, w, h, rot });

// In seiza the toes point back underneath the hips. Seat poses keep their own anchors.
const SEIZA_FEET = footPair({ sole: { x: 146, y: 329 }, leg: null }, { sole: { x: 174, y: 329 }, leg: null });
const SEIZA_SIDE_FEET = footPair({ sole: { x: 126, y: 329 }, leg: null }, { sole: { x: 122, y: 336 }, leg: null });

const FRONT_FEET: Readonly<Record<BodyType, Readonly<Record<PoseKey, readonly [FootSpec, FootSpec]>>>> = {
  girl: {
    stand: footPair({ sole: { x: 141, y: 378 }, leg: leg(135, 346, 12, 30) }, { sole: { x: 179, y: 378 }, leg: leg(173, 346, 12, 30) }),
    wave: footPair({ sole: { x: 141, y: 378 }, leg: leg(135, 346, 12, 30) }, { sole: { x: 179, y: 378 }, leg: leg(173, 346, 12, 30) }),
    twirl: footPair({ sole: { x: 141, y: 378 }, leg: leg(135, 346, 12, 30) }, { sole: { x: 179, y: 378 }, leg: leg(173, 346, 12, 30) }),
    jump: footPair({ sole: { x: 141, y: 374 }, leg: leg(135, 352, 12, 20) }, { sole: { x: 179, y: 374 }, leg: leg(173, 352, 12, 20) }),
    sit: footPair({ sole: { x: 140, y: 360 }, leg: leg(134, 314, 13, 44) }, { sole: { x: 180, y: 360 }, leg: leg(173, 314, 13, 44) }),
    sitFloor: SEIZA_FEET,
  },
  boy: {
    stand: footPair({ sole: { x: 139, y: 378 }, leg: leg(133, 332, 13, 42) }, { sole: { x: 181, y: 378 }, leg: leg(174, 332, 13, 42) }),
    wave: footPair({ sole: { x: 139, y: 378 }, leg: leg(133, 332, 13, 42) }, { sole: { x: 181, y: 378 }, leg: leg(174, 332, 13, 42) }),
    twirl: footPair({ sole: { x: 139, y: 378 }, leg: leg(133, 332, 13, 42) }, { sole: { x: 181, y: 378 }, leg: leg(174, 332, 13, 42) }),
    jump: footPair({ sole: { x: 139, y: 378 }, leg: leg(133, 332, 13, 42) }, { sole: { x: 181, y: 378 }, leg: leg(174, 332, 13, 42) }),
    sit: footPair({ sole: { x: 139, y: 360 }, leg: leg(133, 314, 13, 44) }, { sole: { x: 181, y: 360 }, leg: leg(174, 314, 13, 44) }),
    sitFloor: SEIZA_FEET,
  },
};

/** 衬衫（短袖 + 短裤）露出大腿：可见小腿更长，长袜才画得出来 */
const SHIRT_FRONT_LEGS: Readonly<Record<'stand' | 'jump', readonly [LegRect, LegRect]>> = {
  stand: [leg(135, 300, 12, 76), leg(173, 300, 12, 76)],
  jump: [leg(135, 306, 12, 66), leg(173, 306, 12, 66)],
};

const BACK_FEET: Readonly<Record<BodyType, { stand: readonly [FootSpec, FootSpec]; sit: readonly [FootSpec, FootSpec] }>> = {
  girl: {
    stand: footPair({ sole: { x: 141, y: 378 }, leg: leg(135, 346, 12, 30) }, { sole: { x: 179, y: 378 }, leg: leg(173, 346, 12, 30) }),
    sit: footPair({ sole: { x: 141, y: 360 }, leg: leg(135, 318, 12, 38) }, { sole: { x: 179, y: 360 }, leg: leg(173, 318, 12, 38) }),
  },
  boy: {
    stand: footPair({ sole: { x: 139, y: 378 }, leg: leg(133, 332, 13, 42) }, { sole: { x: 181, y: 378 }, leg: leg(174, 332, 13, 42) }),
    sit: footPair({ sole: { x: 139, y: 360 }, leg: leg(133, 316, 13, 40) }, { sole: { x: 181, y: 360 }, leg: leg(174, 316, 13, 40) }),
  },
};

/** 侧面：a = 远侧脚（后），b = 近侧脚（前） */
const SIDE_FEET: Readonly<Record<BodyType, { stand: readonly [FootSpec, FootSpec]; sit: readonly [FootSpec, FootSpec] }>> = {
  girl: {
    stand: footPair(
      { sole: { x: 136, y: 378 }, leg: leg(136, 340, 12, 34, [14, 142, 344]), profile: true },
      { sole: { x: 182, y: 378 }, leg: leg(166, 340, 12, 34, [-14, 172, 344]), profile: true },
    ),
    sit: footPair({ sole: { x: 210, y: 364 }, leg: leg(197, 312, 14, 48), profile: true }, { sole: { x: 222, y: 366 }, leg: leg(207, 314, 14, 48), profile: true }),
  },
  boy: {
    stand: footPair(
      { sole: { x: 136, y: 378 }, leg: leg(134, 330, 13, 44, [12, 140, 340]), profile: true },
      { sole: { x: 182, y: 378 }, leg: leg(166, 330, 13, 44, [-12, 172, 340]), profile: true },
    ),
    sit: footPair({ sole: { x: 210, y: 364 }, leg: leg(197, 312, 14, 48), profile: true }, { sole: { x: 222, y: 366 }, leg: leg(207, 314, 14, 48), profile: true }),
  },
};

const SHIRT_SIDE_LEGS: readonly [LegRect, LegRect] = [leg(136, 304, 12, 70, [14, 142, 344]), leg(166, 304, 12, 70, [-14, 172, 344])];
const SHIRT_BACK_LEGS: Readonly<Record<'stand' | 'sit', readonly [LegRect, LegRect]>> = {
  stand: [leg(135, 300, 12, 76), leg(173, 300, 12, 76)],
  sit: [leg(135, 300, 12, 56), leg(173, 300, 12, 56)],
};

// ───────────────────── 解析 ─────────────────────

function poseKey(pose: Pose, floorSit: boolean): PoseKey {
  if (pose === 'sit') return floorSit ? 'sitFloor' : 'sit';
  return pose;
}

/**
 * 一次解析某个角色的肢体姿态。所有方向美术、手套、鞋袜、物品图层都消费这一份结果。
 */
export function resolveLimbPose(input: LimbPoseInput): LimbPose {
  const { facing, bodyType } = input;
  const key = poseKey(input.pose, Boolean(input.floorSit));
  const scale = limbScaleFor(input.bodyProfile);
  const view: LimbView = facing === 'up' ? 'back' : facing === 'down' ? 'front' : 'side';
  if (view === 'side') {
    const nearHand=solveHand(input,key,facing==='right'?'right':'left','near',scale);
    const farHand=solveHand(input,key,facing==='right'?'left':'right','far',scale);
    const feet = key === 'sitFloor' ? SEIZA_SIDE_FEET : SIDE_FEET[bodyType][input.pose === 'sit' ? 'sit' : 'stand'];
    const nearFoot: FootAnchor = { side: facing === 'right' ? 'right' : 'left', slot: 'near', sole: feet[1].sole, leg: feet[1].leg, profile: true, mirror: key === 'sitFloor' };
    const farFoot: FootAnchor = { side: facing === 'right' ? 'left' : 'right', slot: 'far', sole: feet[0].sole, leg: feet[0].leg, profile: true, mirror: key === 'sitFloor' };
    return {
      view,
      arms: { a: nearHand.arm, b: farHand.arm },
      gestureArms: { a: false, b: false },
      hands: facing === 'right' ? { left: farHand, right: nearHand } : { left: nearHand, right: farHand },
      feet: facing === 'right' ? { left: farFoot, right: nearFoot } : { left: nearFoot, right: farFoot },
      limbScale: scale,
    };
  }

  const canvasLeft=solveHand(input,key,view==='front'?'right':'left','canvasLeft',scale);
  const canvasRight=solveHand(input,key,view==='front'?'left':'right','canvasRight',scale);
  const gestureA=view==='front' && canvasLeft.arm.intent.action===input.gesture;
  const gestureB=view==='front' && canvasRight.arm.intent.action===input.gesture;
  const feetSpec = view === 'front' ? FRONT_FEET[bodyType][key] : key === 'sitFloor' ? SEIZA_FEET : BACK_FEET[bodyType][input.pose === 'sit' ? 'sit' : 'stand'];
  const foot = (spec: FootSpec, slot: HandSlot, side: AnatomicalSide): FootAnchor => ({
    side,
    slot,
    sole: spec.sole,
    leg: spec.leg,
    heel: view==='back',
    profile: Boolean(spec.profile),
    // 俯视足：拇趾朝身体中线，画布右侧那只脚要水平翻转；侧面足按表里的朝向
    mirror: spec.profile ? Boolean(spec.mirror) : slot === 'canvasRight',
  });
  const feet =
    view === 'front'
      ? { left: foot(feetSpec[1], 'canvasRight', 'left'), right: foot(feetSpec[0], 'canvasLeft', 'right') }
      : { left: foot(feetSpec[0], 'canvasLeft', 'left'), right: foot(feetSpec[1], 'canvasRight', 'right') };

  return {
    view,
    arms: { a: canvasLeft.arm, b: canvasRight.arm },
    gestureArms: { a: gestureA, b: gestureB },
    hands: view === 'front' ? { left: canvasRight, right: canvasLeft } : { left: canvasLeft, right: canvasRight },
    feet,
    limbScale: scale,
  };
}

/** 衬衫身形露出大腿时，用更长的小腿矩形覆盖默认腿（长袜 / 靴筒沿用） */
export function shirtLegsFor(view: LimbView, pose: Pose): readonly [LegRect, LegRect] | null {
  if (view === 'front') return SHIRT_FRONT_LEGS[pose === 'jump' ? 'jump' : 'stand'];
  if (view === 'back') return SHIRT_BACK_LEGS[pose === 'sit' ? 'sit' : 'stand'];
  return pose === 'sit' ? null : SHIRT_SIDE_LEGS;
}

// ───────────────────── 手 ─────────────────────

export interface HandColors {
  readonly fill: string;
  readonly stroke: string;
}

export interface HandArtInput {
  readonly width?:number;
  readonly anchor: HandAnchor;
  readonly grip: GripId;
  readonly skin: HandColors;
  /** 手套：五指形态随握持变化，袖口画在腕部 */
  readonly glove?: (HandColors & { readonly cuff: string; readonly variant?: string }) | null;
  readonly scale: number;
}

export interface LimbArt {
  /** 掌心层：画在物体之下 */
  readonly back: string;
  /** 手指层：夹住物体的握持画在物体之上；不夹物体时为空 */
  readonly front: string;
}

interface FingerSpec {
  readonly x: number;
  readonly len: number;
  readonly w: number;
  readonly spread: number;
}

/** 食指、中指、无名指、小指（+X 为拇指侧）；长度各不相同 */
const FINGERS: readonly FingerSpec[] = [
  { x: 5.4, len: 11.5, w: 3.3, spread: 9 },
  { x: 1.8, len: 13, w: 3.4, spread: 2.5 },
  { x: -1.8, len: 12, w: 3.3, spread: -3.5 },
  { x: -5.4, len: 9.4, w: 3.0, spread: -10 },
];

interface GripShape {
  /** 每根手指的可见长度系数（弯曲的手指在正面看起来更短） */
  readonly len: readonly [number, number, number, number];
  readonly spread: number;
  /** 拇指与 +Y 的夹角（度）与长度系数 */
  readonly thumbAngle: number;
  readonly thumbLen: number;
}

const GRIP_SHAPE: Readonly<Record<GripId, GripShape>> = {
  open: { len: [1, 1, 1, 1], spread: 1.6, thumbAngle: 54, thumbLen: 1 },
  relaxed: { len: [0.75, 0.78, 0.73, 0.66], spread: 0.1, thumbAngle: 9, thumbLen: 0.7 },
  hold_hand: { len: [0.7, 0.72, 0.7, 0.66], spread: 0.3, thumbAngle: 22, thumbLen: 0.8 },
  point: { len: [1.08, 0.3, 0.28, 0.26], spread: 0.2, thumbAngle: 12, thumbLen: 0.6 },
  grip: { len: [0.52, 0.54, 0.52, 0.48], spread: 0, thumbAngle: -6, thumbLen: 0.86 },
  handle: { len: [0.5, 0.52, 0.5, 0.46], spread: 0, thumbAngle: 2, thumbLen: 0.8 },
  push: { len: [0.5, 0.52, 0.5, 0.46], spread: 0, thumbAngle: 4, thumbLen: 0.82 },
  steering: { len: [0.52, 0.54, 0.52, 0.48], spread: 0, thumbAngle: -4, thumbLen: 0.86 },
  support: { len: [0.44, 0.46, 0.44, 0.4], spread: -0.4, thumbAngle: 26, thumbLen: 0.8 },
  pinch: { len: [0.62, 0.42, 0.4, 0.36], spread: 0, thumbAngle: 8, thumbLen: 0.92 },
};

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

// SVG implicitly closes the fill only. The stroke ends at the two tangencies.
function skinJoint(joint:'wrist'|'ankle', y:number, r:number, outline:string, {fill,stroke}:HandColors):string {
  return `<circle data-joint="${joint}" cx="0" cy="${y}" r="${r}" fill="${fill}"/><path d="M${-r} ${y}${outline}" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`;
}

function capsule(x1: number, y1: number, x2: number, y2: number, w: number, fill: string, stroke: string): string {
  const d = `M${f1(x1)} ${f1(y1)}L${f1(x2)} ${f1(y2)}`;
  return `<path d="${d}" stroke="${stroke}" stroke-width="${f1(w + 1.5)}" stroke-linecap="round" fill="none"/><path d="${d}" stroke="${fill}" stroke-width="${f1(w)}" stroke-linecap="round" fill="none"/>`;
}

/** 顺着腕口、掌侧、拇指到指根的一条曲线。掌面投影窄时，拇指收向掌心，虎口加深。 */
function palmSide(dir:number, r:number, half:number, face:number, thumbSide:number, base:string) {
  const open = Math.max(0, dir*thumbSide);
  const edge = 1 - Math.max(face, Math.abs(thumbSide));
  const inner = dir < 0;
  const point = (u:number, y:number, folded:number, h:number) =>
    `${f1(dir*half*(u*(1-edge)+folded*edge))} ${f1(y*(1-edge)+h*edge)}`;
  const wrist = `${r*dir} 0`;
  const root = point(1+.62*open, 10+2.1*open, inner ? 1.04 : 1.23, inner ? 11 : 8.5);
  const pad = point(1+.12*open, 10+2*open, inner ? .62 : 1.15, inner ? 11.5 : 11.4);
  const a = `${r*dir} 4`, b = point(1+.4*open, 6+2*open, inner ? 1.09 : 1.22, 5.9);
  const c = point(1+.83*open, 10+5.85*open, 1.24, inner ? 16.9 : 9.5);
  const d = point(1+.39*open, 10+5.7*open, inner ? .69 : 1.19, inner ? 17.5 : 10.4);
  const e = point(1-.07*open, 10+1.4*open, inner ? .38 : 1.09, inner ? 3.6 : 12.45);
  const f = point(.97, 13+1.2*open, inner ? -.07 : .93, inner ? 15.1 : 13.3);
  return inner ? `M${wrist}C${a} ${b} ${root}C${c} ${d} ${pad}C${e} ${f} ${base}`
    : `C${f} ${e} ${pad}C${d} ${c} ${root}C${b} ${a} ${wrist}`;
}

/** 站立和步态共用三条路径。四指的分离度随掌面投影减弱，腕口保持开放。 */
export function handPaths(p:PalmProjection,r:number,mirror:number,width=p.width) {
  const face = Math.min(1, Math.abs(p.face)*1.4);
  const thumbSide = Math.max(-1, Math.min(1, p.thumbX*mirror*1.45));
  const half = (9.35-.7*face)*width;
  const x = (u:number) => f1(u*half);
  const fold = (1-face)*(.48+p.curl);
  const tip = 13 + (1.35 + 3*(1-p.length)*(1-p.curl))*face + (10-9*p.curl)*(.35+.65*p.length);
  const fingerX = (u:number) => x(.89*face*u + (1-face)*(.73*u - .29*(1-u*u)));
  // 掌面与四指共用一条抛物线，掌缘视角沿切线收拢分指弧。
  const arc = (u:number) => tip - 4.1*(u-.17*thumbSide)**2 - fold*(u+.5)*1.8;
  const valley = (u:number) => arc(u) - 1.28*face;
  const tangent = (1-face)/6;
  const h = (u:number, sign:number) => f1(valley(u)+face*1.96 - sign*tangent*(8.2*(u-.17*thumbSide)+fold*1.8));
  const pt = (u:number) => `${fingerX(u + (u === -1 ? .36*(1-face) : 0))} ${f1(valley(u))}`;
  let fingers = '';
  let digits = '';
  for (const u of [-1, -.5, 0, .5]) {
    const a = fingerX(u+tangent + (u === -1 ? face*.075 - .3*(1-face) : 0));
    const b = fingerX(u+.5-tangent - (u === .5 ? face*.075 : 0));
    fingers += `C${a} ${h(u,1)} ${b} ${h(u+.5,-1)} ${pt(u+.5)}`;
    if (u === -1) continue;
    const depth = u === 0 ? 4.6 : face*4.8*Math.min(1, 1+2*u*thumbSide);
    if (depth > .2) {
      const joint = x(u*.78 - fold*.1);
      digits += `M${pt(u)}Q${fingerX(u)} ${f1(valley(u)-.48*depth)} ${joint} ${f1(valley(u)-depth)}`;
    }
  }
  const contour = palmSide(-1, r, half, face, thumbSide, pt(-1)) + fingers + palmSide(1, r, half, face, thumbSide, pt(1));
  const shade = `M${pt(-1)}${fingers}Q${x(-.3*fold)} ${f1(tip+1.9)} ${pt(-1)}`;
  const near = (1+p.thumbDepth)/2;
  const root = x(.73*thumbSide + .51*(1-face));
  const thumb = `M${root} ${f1(10 + 4*(1-near))}q${f1(-1.7*thumbSide - 1.6*(1-face))} -1 ${f1(-2*thumbSide - .8*(1-face))} ${f1(-2 - near*2)}`;
  return [contour, thumb+digits, shade];
}

/**
 * 参数化五指手（本地坐标：原点 = 腕，+Y = 手指方向）。
 * 握持物品时掌心在物体之下、手指在物体之上；空手时手指与掌心同层。
 */
export function renderHandArt(input: HandArtInput): LimbArt {
  const { anchor, scale } = input;
  const shape = GRIP_SHAPE[input.grip];
  const wraps = WRAPS_ITEM[input.grip];
  const fill = input.glove?.fill ?? input.skin.fill;
  const stroke = input.glove?.stroke ?? input.skin.stroke;
  const knuckleY = HAND_BASE.palmLen - 1;

  const relaxed=input.grip==='relaxed';
  const {projection}=anchor.arm.solution;
  const width=input.width??(relaxed?projection.width:.78+.22*projection.width);
  const r=+f1(6.5/scale);
  const half=+f1(8*width);
  const cuff = input.glove
    ? `<rect x="-7.4" y="-5" width="14.8" height="7" rx="3.2" fill="${input.glove.cuff}" stroke="${stroke}" stroke-width="1.3"/>` +
      gloveTrim(input.glove.variant, stroke)
    : '';
  const edge = relaxed && anchor.restingEdge;
  const mirror = edge ? (anchor.slot === 'canvasLeft' ? -1 : 1) : anchor.thumb;
  const tf = `translate(${f1(anchor.wrist.x)} ${f1(anchor.wrist.y)}) rotate(${f1(anchor.angle)}) scale(${mirror * scale} ${scale})`;
  const cls = `class="layer-hand" data-hand="${anchor.side}" data-grip="${input.grip}"`;
  if (relaxed) {
    const [contour,creases,shade]=handPaths(projection,r,mirror,width);
    // 只补腕缘约 17° 的短弧，填上前臂和手掌偏转后的外侧接缝。
    const wristArc = `stroke="${stroke}" stroke-width="1" stroke-dasharray="${f1(.3*r)} ${f1((2*Math.PI-.3)*r)}" stroke-dashoffset="${f1(Math.PI*r)}"`;
    const detail=edge?`data-edge="${edge}" `:'';
    return {back:`<g ${cls} transform="${tf}" data-contour="${mirror}"${input.width?` data-width="${input.width}"`:''}>
      <circle data-joint="wrist" cx="0" cy="0" r="${r}" ${wristArc} fill="${fill}"/><path d="${contour}" fill="${fill}" stroke="${stroke}" stroke-width="1.13" stroke-linecap="round" stroke-linejoin="round"/>
      <path ${detail}d="${creases}" fill="none" stroke="${stroke}" stroke-width=".78" stroke-opacity=".65" stroke-linecap="round"/>
      <path d="${shade}" fill="${stroke}" opacity=".2"/>${cuff}</g>`,front:''};
  }
  const curled=wraps && input.grip!=='support';
  const end=curled?13:16;
  const palm=skinJoint('wrist',0,r,
    `C${-r} 4 ${-half} 7 ${-half} ${end-3} Q${-half} ${end} 0 ${end} T${half} ${end-3} C${half} 7 ${r} 4 ${r} 0`,{fill,stroke});

  const fingers = FINGERS.map((fg, i) => {
    const len = fg.len * shape.len[i]*(.74+.26*projection.length);
    const a = ((fg.spread * shape.spread) * Math.PI) / 180;
    const bx = fg.x*width;
    if(curled && !(input.grip==='pinch' && i===0)){
      const tip=input.grip==='handle'?8:input.grip==='steering'?6+i:6;
      const d=`M${bx} 13 Q${bx-1} 8 ${bx+.6} ${tip}`;
      return `<path data-curl="${i}" d="${d}" stroke="${stroke}" stroke-width="${fg.w+1.3}" stroke-linecap="round" fill="none"/><path d="${d}" stroke="${fill}" stroke-width="${fg.w}" stroke-linecap="round" fill="none"/>`;
    }
    const by = wraps ? knuckleY - 2.5 : knuckleY - 1;
    return capsule(bx, by, bx + Math.sin(a) * len - (relaxed?1:0), by + Math.cos(a) * len, fg.w, fill, stroke);
  }).join('');

  const ta = (shape.thumbAngle * Math.PI) / 180;
  const tl = 9.6 * shape.thumbLen;
  const thumbBase = { x: 6.8*width, y: 5.2 };
  const thumbTip = curled ? {x:input.grip==='pinch'?4:projection.back*4,y:10-projection.back*3} : { x: thumbBase.x + Math.sin(ta) * tl, y: thumbBase.y + Math.cos(ta) * tl };
  const thumb = capsule(thumbBase.x, thumbBase.y, thumbTip.x, thumbTip.y, HAND_BASE.thumbW, fill, stroke);

  if (!wraps) return { back: `<g ${cls} transform="${tf}">${palm}${cuff}${fingers}${thumb}</g>`, front: '' };
  // 夹住物体：拇指根在掌心层，拇指尖与弯曲的四指压在物体之上
  return {
    back: `<g ${cls} transform="${tf}">${palm}${cuff}</g>`,
    front: `<g class="layer-hand-fingers" data-hand="${anchor.side}" data-grip="${input.grip}" transform="${tf}">${fingers}${thumb}</g>`,
  };
}

function gloveTrim(variant: string | undefined, stroke: string): string {
  switch (variant) {
    case 'lace':
      return [-5, -1.7, 1.7, 5].map((x) => `<circle cx="${x}" cy="2.6" r="1.5" fill="#FFFFFF" stroke="${stroke}" stroke-width="0.6"/>`).join('');
    case 'star':
      return `<path d="M0 -3.4L0.9 -1.1L2.4 -1.1L1.2 0.3L1.6 2L0 1L-1.6 2L-1.2 0.3L-2.4 -1.1L-0.9 -1.1Z" fill="#FDE047"/>`;
    case 'winter':
      return [-6, -3.6, -1.2, 1.2, 3.6, 6].map((x) => `<circle cx="${x}" cy="-5" r="2" fill="#FFFFFF" stroke="${stroke}" stroke-width="0.6"/>`).join('');
    case 'magic':
      return `<circle cx="-4" cy="-1.4" r="1" fill="#FFFFFF"/><circle cx="3.6" cy="-1.8" r="0.8" fill="#F0ABFC"/><circle cx="0.6" cy="0.2" r="0.7" fill="#FFFFFF"/>`;
    default:
      return '';
  }
}

// ───────────────────── 足 ─────────────────────

export type FootwearCut = ShoeCut;

export type FootwearState = 'bare' | 'sock' | 'shoe' | 'sock_shoe';

export interface FootArtInput {
  readonly anchor: FootAnchor;
  readonly state: FootwearState;
  readonly skin: HandColors;
  readonly sock?: ItemDef | null;
  readonly shoe?: ItemDef | null;
  readonly scale: number;
  /** 55 号新袜子的袜筒由调用方画进小腿骨节点（跟着小腿转），这里就不再在脚掌节点里画袜筒 */
  readonly skipTube?: boolean;
  /** 阔腿长裤包覆靴口，鞋楦仅露出裤脚以下的部分。 */
  readonly overBoot?: boolean;
  /** 长裤覆盖脚踝，脚背只露出裤脚以外的部分。 */
  readonly coveredInstep?: boolean;
}

const VALID_SHOE_CUTS = new Set<FootwearCut>(['low', 'mid', 'high', 'boot', 'open']);
const VALID_SOCK_HEIGHTS = new Set<SockHeight>(['no_show', 'ankle', 'crew', 'knee', 'over_knee', 'tights']);

export function shoeCutOf(shoe: ItemDef | null | undefined): FootwearCut {
  const cut = (shoe as (ItemDef & { footwearCut?: string }) | null | undefined)?.footwearCut as FootwearCut | undefined;
  return cut && VALID_SHOE_CUTS.has(cut) ? cut : 'low';
}

export function sockHeightOf(sock: ItemDef | null | undefined): SockHeight {
  const h = (sock as (ItemDef & { sockHeight?: string }) | null | undefined)?.sockHeight as SockHeight | undefined;
  return h && VALID_SOCK_HEIGHTS.has(h) ? h : 'ankle';
}

function sockTubeHeight(height: SockHeight, legH: number): number {
  switch (height) {
    case 'no_show':
      return 4;
    case 'ankle':
      return 13;
    case 'crew':
      return Math.max(16, Math.round(legH * 0.5));
    case 'knee':
      return Math.max(0, legH - 3);
    case 'over_knee':
      return Math.max(0, legH + 4);
    case 'tights':
      return Math.max(0, legH + 12);
  }
}

/** 正面 / 背面俯视足：踝在上、五趾在下，拇趾在内侧（+X），五趾与脚掌连成一体 */
function dorsalFoot(skin: HandColors, toes: boolean, r: number, heel?: boolean, toeStroke = skin.stroke): string {
  const body = skinJoint('ankle',-12.5,r,
    heel ? `C${-r} -6 -10 3 -6 5 Q0 8 6 5 C10 3 ${r} -6 ${r} -12.5`
      : `C${-r} -6 -10.4 -.5 -9.4 4.2 C-8.6 7.4 8.6 7.4 9.4 4.2 C10.4 -.5 ${r} -6 ${r} -12.5`,skin);
  if (!toes || heel) return body;
  const toe = (x: number, y: number, r: number): string =>
    `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="${skin.fill}" stroke="${toeStroke}" stroke-width="1.2"/>`;
  return (
    body +
    toe(-8.2, 4.2, 2.0) +
    toe(-5.5, 5.4, 2.3) +
    toe(-2.2, 6.1, 2.5) +
    toe(1.6, 6.3, 2.7) +
    toe(6.0, 5.7, 3.4)
  );
}

function shodProfile(r: number): string {
  return `C-7 -12 -10 -9 -9 -2Q-5 -3 4 -.3Q14 1.8 17 -1Q17 -3 11 -5C6 -7 4 -11 ${r} -12.5`;
}

/** 侧面足：脚跟在后、脚尖朝 +X，三枚可见趾丘 */
function profileFoot(skin: HandColors, toes: boolean, r: number, shod = false, toeStroke = skin.stroke): string {
  const body = skinJoint('ankle',-12.5,r,
    shod ? shodProfile(r)
      : `C${-r} -6 -11.4 -2 -10.4 1.4 C-9.4 3.4 11.5 3.8 15.6 3.2 C19 2.6 19.6 -1 16.4 -3 C11 -6 ${r} -9 ${r} -12.5`,skin);
  if (!toes) return body;
  const toe = (x: number, y: number, r: number): string =>
    `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="${skin.fill}" stroke="${toeStroke}" stroke-width="1.1"/>`;
  return body + toe(11.8, 1.9, 2.1) + toe(14.6, 1.3, 2.3) + toe(17.4, 0.2, 2.6);
}

function sockPattern(sock: ItemDef): string {
  const id = sock.id;
  const accent = sock.accent ?? '#FFFFFF';
  const pattern = sockDesignOf(sock.geometryId)?.pattern ?? sockDesignOf(id)?.pattern;
  if (pattern) return designedSockPattern(pattern, sock);
  if (id === 'socks_rainbow') {
    return `<path d="M-9.2 -8.4H9.2M-9.6 -4.6H9.6M-9.8 -0.8H9.8" stroke="${accent}" stroke-width="2.2"/><path d="M-9.3 -6.5H9.3M-9.7 -2.7H9.7" stroke="#93C5FD" stroke-width="2.2"/>`;
  }
  if (id === 'socks_star') {
    return [-4.4, 3.6]
      .map((x, i) => `<path d="M${x} ${-6 + i * 4.6}l1 2.2 2.4.3-1.8 1.7.5 2.4-2.1-1.2-2.1 1.2.5-2.4-1.8-1.7 2.4-.3Z" fill="${accent}"/>`)
      .join('');
  }
  if (id === 'socks_bunny') {
    return `<ellipse cx="-3.4" cy="-6.6" rx="1.7" ry="4.2" fill="#FFFFFF" stroke="${accent}" stroke-width="0.8"/><ellipse cx="3.4" cy="-6.6" rx="1.7" ry="4.2" fill="#FFFFFF" stroke="${accent}" stroke-width="0.8"/><circle cx="-3.4" cy="1.4" r="1" fill="#4A1D42"/><circle cx="3.4" cy="1.4" r="1" fill="#4A1D42"/>`;
  }
  if (id === 'socks_lace') {
    return [-6, -3, 0, 3, 6].map((x) => `<circle cx="${x}" cy="-9.4" r="1.8" fill="#FFFFFF" stroke="${accent}" stroke-width="0.7"/>`).join('');
  }
  return `<path d="M-8.8 -8.6H8.8" stroke="${accent}" stroke-width="2" stroke-linecap="round"/>`;
}

export function sockColorsOf(sock: ItemDef): { fill: string; stroke: string } {
  const fill = sock.color ?? '#FFFDF5';
  // 浅色袜子需要一条比白色略深的描边，否则在浅色皮肤上看不出轮廓
  const stroke = sock.shade ?? (fill.toUpperCase() === '#FFFFFF' || fill.toUpperCase() === '#FFFDF5' ? '#D6C7B8' : '#B7798F');
  return { fill, stroke };
}

/** 55 号新袜子的图案（按款式特征，不按 ID）：彩点 / 条纹 / 缎带 / 星星 / 云朵；图案画在袜筒和脚面上 */
function designedSockPattern(pattern: SockPattern, sock: ItemDef, part: 'foot' | 'tube' = 'foot', tube?: { x: number; y: number; w: number; h: number }): string {
  const accent = sock.accent ?? '#FFFFFF';
  const shade = sock.shade ?? '#B7798F';
  const dot = (x: number, y: number, r: number, fill: string): string => `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="${fill}"/>`;
  switch (pattern) {
    case 'confetti':
      return part === 'foot'
        ? dot(-5.4, -5.2, 1.3, accent) + dot(3.4, -7, 1.3, '#FDE047') + dot(-1.4, -1.8, 1.3, '#60A5FA') + dot(5.8, -2.4, 1.3, accent) + dot(-7, 0.8, 1.1, '#60A5FA') + dot(1.6, 1.4, 1.1, '#FDE047')
        : tube
          ? dot(tube.x + tube.w * 0.3, tube.y + tube.h * 0.45, 1.2, accent) + dot(tube.x + tube.w * 0.68, tube.y + tube.h * 0.62, 1.1, '#FDE047') + dot(tube.x + tube.w * 0.5, tube.y + tube.h * 0.8, 1.1, '#60A5FA')
          : '';
    case 'stripes':
      return part === 'foot'
        ? `<path d="M-9.4 -8.2H9.4M-9.8 -4.4H9.8" stroke="${accent}" stroke-width="2.2"/><path d="M-9.6 -6.3H9.6" stroke="${shade}" stroke-width="2.2" opacity=".55"/>`
        : tube
          ? `<path d="M${f1(tube.x + 1)} ${f1(tube.y + tube.h * 0.4)}H${f1(tube.x + tube.w - 1)}M${f1(tube.x + 1)} ${f1(tube.y + tube.h * 0.58)}H${f1(tube.x + tube.w - 1)}M${f1(tube.x + 1)} ${f1(tube.y + tube.h * 0.76)}H${f1(tube.x + tube.w - 1)}" stroke="${accent}" stroke-width="2.2"/>`
          : '';
    case 'ribbon':
      // 缎带高筒袜：袜口正中一个缎带结，脚面一道细边
      return part === 'foot'
        ? `<path d="M-8.8 -8.6H8.8" stroke="${accent}" stroke-width="1.4" stroke-linecap="round"/>`
        : tube
          ? `<g transform="translate(${f1(tube.x + tube.w / 2)} ${f1(tube.y + 4.4)}) scale(0.62)"><path d="M0 0C-5 -4.5 -12 -3.5 -10.5 0.5C-10 3.5 -4 3.5 0 0Z" fill="${accent}" stroke="${shade}" stroke-width="1.2" stroke-linejoin="round"/><path d="M0 0C5 -4.5 12 -3.5 10.5 0.5C10 3.5 4 3.5 0 0Z" fill="${accent}" stroke="${shade}" stroke-width="1.2" stroke-linejoin="round"/><circle r="2" fill="#FDE047"/></g>`
          : '';
    case 'star':
      return part === 'foot'
        ? `<path d="${starPath(2.6)}" transform="translate(-3.4 -4.6)" fill="${accent}"/><path d="${starPath(2)}" transform="translate(4.2 -1.4)" fill="${accent}"/>`
        : tube
          ? `<path d="${starPath(2.4)}" transform="translate(${f1(tube.x + tube.w * 0.36)} ${f1(tube.y + tube.h * 0.5)})" fill="${accent}"/><path d="${starPath(1.9)}" transform="translate(${f1(tube.x + tube.w * 0.66)} ${f1(tube.y + tube.h * 0.76)})" fill="${accent}"/>`
          : '';
    case 'cloud':
      return part === 'foot'
        ? `<path d="${cloudPath(9)}" transform="translate(0 -4.2)" fill="${accent}" opacity=".95"/>`
        : tube
          ? `<path d="${cloudPath(7)}" transform="translate(${f1(tube.x + tube.w / 2)} ${f1(tube.y + tube.h * 0.6)})" fill="${accent}" opacity=".9"/>`
          : '';
    default:
      return '';
  }
}

/** 从足底上方 3 单位至靴口。整片鞋身与袜口遮挡共用同一高度。 */
export function bootShaftTubeHeight(cut: FootwearCut, legH: number): number {
  if (cut === 'boot') return Math.min(26, Math.max(19, legH - 4));
  if (cut === 'high') return 17;
  if (cut === 'mid') return 13;
  return 0;
}

/**
 * 55 号新袜子在小腿上的袜筒：袜口 y 由袜长按「膝 → 脚踝」这段小腿的归一长度算出来
 * （ankle 0.18、crew 0.48、knee 0.95、over_knee / tights 整段并越过膝）。船袜没有袜筒，返回 null。
 */
export function sockShinTopOf(sock: ItemDef, kneeY: number, ankleY: number): number | null {
  const len = Math.max(1, ankleY - kneeY);
  switch (sockDesignOf(sock.geometryId)?.height ?? sockDesignOf(sock.id)?.height) {
    case 'ankle':
      return ankleY - Math.max(13, len * 0.18);
    case 'crew':
      return ankleY - len * 0.48;
    case 'knee':
      return kneeY - 4;
    case 'over_knee':
    case 'tights':
      return kneeY - 12;
    default:
      return null;
  }
}

/** 站姿小腿两侧的缓弧。用膝到踝的局部轴，袜面和肤色共用这一条轮廓。 */
export function calfContour(x: number, y: number, dx: number, dy: number, radius: number, ankle: number) {
  const len = Math.hypot(dx, dy);
  const point = (u: number, v: number) => `${f1(x + u)} ${f1(y + v)}`;
  const side = (s: number) => `M${point(s * radius, -1)}C${point(s * (radius + 1.45), len * .3)} ${point(s * (ankle + .3), len * .72)} ${point(s * ankle, len)}`;
  const edge = side(-1) + side(1);
  const body = side(-1) + `Q${point(0, len + 5)} ${point(ankle, len)}`
    + `C${point(ankle + .3, len * .72)} ${point(radius + 1.45, len * .3)} ${point(radius, -1)}`
    + `Q${point(0,-radius * 1.5)} ${point(-radius,-1)}Z`;
  const shade = side(1) + `Q${point(0, len * .6)} ${point(radius, -1)}Z`;
  const transform = `rotate(${f1(Math.atan2(-dx, dy) * 180 / Math.PI)} ${x} ${y})`;
  return { x, y, radius, body, edge, shade, transform };
}

type SockTube = { x: number; top: number; w: number; bottom: number };

/** 一节袜筒，袜口和花纹都在贴腿外缘内。坐姿或有长裤遮挡时保留原来的窄袜筒。 */
export function renderSockTube(sock: ItemDef, geo: SockTube, rot?: readonly [number, number, number], fit?: ReturnType<typeof calfContour>): string {
  const sc = sockColorsOf(sock);
  const h = Math.max(0, geo.bottom - geo.top);
  if (h <= 0) return '';
  const angle = fit?.transform ?? (rot ? `rotate(${rot[0]} ${rot[1]} ${rot[2]})` : '');
  const tf = angle ? ` transform="${angle}"` : '';
  const bandH = Math.min(4.2, h * .16);
  const cuff = !fit || geo.top >= fit.y - 5;
  const pattern = sockDesignOf(sock.geometryId)?.pattern ?? sockDesignOf(sock.id)?.pattern;
  const w = fit ? 2 * fit.radius + 3 : geo.w;
  const x = fit ? fit.x - w / 2 : geo.x;
  const inner = pattern ? designedSockPattern(pattern, sock, 'tube', { x, y: geo.top, w, h }) : '';
  const base = `<rect x="${f1(x)}" y="${f1(geo.top)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(Math.min(4, w / 2))}" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.2"/>`
    + (cuff ? `<rect x="${f1(x)}" y="${f1(geo.top)}" width="${f1(w)}" height="${f1(bandH)}" rx="2" fill="${sock.accent ?? '#FFFFFF'}"/>` : '')
    + inner;
  if (!fit) return `<g${tf}>${base}</g>`;
  const rim = `<path d="${fit.edge}" fill="none" stroke="${sc.stroke}" stroke-width="2.2"/>`;
  const top = f1(geo.top);
  const surface = clipFootArt(base + rim, fit.body);
  return `<g${tf}>${clipFootArt(surface, `M${f1(x)} ${top}h${f1(w)}v${f1(h)}h-${f1(w)}Z`)}</g>`;
}

/** 经典袜的筒口高度和鞋帮遮挡判断，站姿和独立脚部绘制共用。 */
export function visibleSockTop(sock: ItemDef, shoe: ItemDef | null, leg: LegRect, bottom: number): number | null {
  const cut = shoeCutOf(shoe);
  const height = sockTubeHeight(sockHeightOf(sock), leg.h);
  const cover = cut === 'boot' ? Infinity : bootShaftTubeHeight(cut, leg.h) || 6;
  if (shoe && cut !== 'open' && height <= cover) return null;
  return Math.max(leg.y + 1, bottom - height);
}

/** 实际脚背和袜面。整包鞋由鞋身完全遮住时不生成这层。 */
function footSurface(input: FootArtInput, sock: ItemDef | null, model: ReturnType<typeof shoeAppearance> | null): string {
  if (model && !model.instep) return '';
  const art = exposedFoot(input, sock, model);
  const { anchor, scale } = input;
  const leg = anchor.leg;
  // 撇腿时让裁边沿小腿末端转动。外盖裤脚已在鞋层上方，不再重复裁切。
  if (!input.coveredInstep || input.overBoot || !leg) return art;
  const tilt = anchor.profile && leg.rot ? Math.tan(leg.rot[0] * Math.PI / 180) : 0;
  const allowance = tilt ? (anchor.slot === 'near' ? -2.3 : -.8) : 1;
  const y = (leg.y + leg.h - anchor.sole.y + allowance) / scale;
  return clipFootArt(art, `M-22 ${f1(y - 22 * tilt)}L22 ${f1(y + 22 * tilt)}V16H-22Z`);
}

function exposedFoot({ anchor, scale, skin }: FootArtInput, sock: ItemDef | null, model: ReturnType<typeof shoeAppearance> | null): string {
  const sc = sock ? sockColorsOf(sock) : null;
  // 船袜只包住脚尖和脚掌前段：脚本身仍是肤色，上面盖一小片袜色
  const noShow = Boolean(sock) && sockHeightOf(sock) === 'no_show';
  const footFill: HandColors = sc && !noShow ? { fill: sc.fill, stroke: sc.stroke } : skin;
  const bare = !sock && (!model || model.style === 'sandal');
  // 鞋口下的关节只需填平脚背，避免裸足的大圆帽抬高袜口或从侧面凸出。
  const radius = model ? 1.25 : +f1((anchor.leg?.w ?? 13) / (2 * scale));
  const fill = model ? { fill: footFill.fill, stroke: 'none' } : footFill;
  if (anchor.heel && (model?.sole === 'soft' || model?.style === 'sandal')) {
    // 开后跟只露连着小腿的脚跟。两侧细边止于鞋床内，长裤遮挡沿用外层裁切。
    const w = Math.min(7, ((anchor.leg?.w ?? 13) - .5) / (2 * scale));
    const heel = `C${-w} 1 -8 6 0 6C8 6 ${w} 1 ${w} -5`;
    return skinJoint('ankle', -12.5, radius, `L${-w} -5${heel}L${radius} -12.5`, fill)
      + `<path d="M${-w} -5${heel}" fill="none" stroke="${footFill.stroke}" stroke-width="1.05" opacity=".82" stroke-linecap="round"/>`;
  }
  if (anchor.heel && model?.sole === 'flat') {
    // 浅口后帮只露脚踝。收起脚尖和前掌袜花，避免完整脚掌穿过薄底。
    return skinJoint('ankle', -12.5, radius,
      `L-5 -8L-7.5 -6.4Q-8 0 -5 2Q0 4 5 2Q8 0 7.5 -6.4L5 -8L${radius} -12.5`, fill);
  }
  const noShowCover = noShow && sc
    ? (anchor.profile
      ? `<path d="M7.4 -7.6C11.4 -6.6 16.4 -4.6 16.4 -3C15.6 -1.6 14 1.2 12.6 3.4C10.4 3.6 7 3.6 5 3.5C5.6 0 6.4 -4 7.4 -7.6Z" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.1" stroke-linejoin="round"/>`
      : `<path d="M-9.6 -0.6C-10.8 1.2 -11.6 3.2 -10.6 5.4C-8.6 8.6 8.6 8.6 10.6 5.4C11.6 3.2 10.8 1.2 9.6 -0.6C5 1.4 -5 1.4 -9.6 -0.6Z" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.1" stroke-linejoin="round"/>`)
    : '';
  const body = anchor.profile
    ? profileFoot(fill, bare, radius, Boolean(model), footFill.stroke)
    : model?.sole === 'flat'
      ? skinJoint('ankle', -12.5, radius, `C-7 -10 -7 -5 -6.5 1Q0 5 6.5 1C7 -5 7 -10 ${radius} -12.5`, fill)
      : dorsalFoot(fill, bare, radius, anchor.heel, footFill.stroke);
  const trim = noShowCover || (sock && !noShow && (!model || sock.variant || sock.geometryId) ? sockPattern(sock) : '');
  if (!model || !anchor.profile || (model.sole !== 'flat' && model.style !== 'sandal')) return body + trim;
  // 侧面只在脚背内部画船袜和袜花，避免横纹越过鞋带后悬在空中。
  const surface = trim ? clipFootArt(trim, `M${-radius} -12.5${shodProfile(radius)}Z`) : '';
  const instep = anchor.slot === 'far' ? 'M7 -6.6Q8 -6 12 -5' : 'M6.8 -10.4Q7.5 -6.5 12 -5';
  return body + surface + `<path d="${instep}" fill="${footFill.fill}" stroke="${footFill.stroke}" stroke-width="1.05" opacity=".82" stroke-linecap="round"/>`;
}

/**
 * 参数化足部：裸足（五趾）、仅袜、仅鞋、袜 + 鞋四种状态。
 * - 鞋袜叠穿由鞋的 `footwearCut` 统一决定：low 露出袜口，mid 只在长袜时露出，boot 完全盖住，open（凉鞋 / 水晶鞋）透出袜色或裸足；
 * - 脱鞋不脱袜、脱袜不脱鞋；旧鞋和新鞋均按共用鞋型与饰件参数绘制。
 */
export function renderFootArt(input: FootArtInput): FootArt {
  const { anchor, state, scale } = input;
  const sock = state === 'sock' || state === 'sock_shoe' ? input.sock ?? null : null;
  const shoe = state === 'shoe' || state === 'sock_shoe' ? input.shoe ?? null : null;
  const cut = shoeCutOf(shoe);
  // 正背面的鞋楦略宽于踝口，浅口鞋与鞋内的脚背共用这一变换；侧视鞋长、骨骼、鞋底高度均不变。
  const width = !shoe || anchor.profile ? scale : scale * (cut === 'high' || cut === 'boot' ? 1.18 : 1.2);
  const tf = `translate(${f1(anchor.sole.x)} ${f1(anchor.sole.y)}) scale(${anchor.mirror ? -width : width} ${scale})`;
  const leg = anchor.leg;
  const shaft = bootShaftTubeHeight(cut, leg?.h ?? 0);
  const sockBottom = anchor.sole.y - 3;
  const topOfSock = leg && sock && !input.skipTube ? visibleSockTop(sock, shoe, leg, sockBottom) : null;
  const tube = leg && sock && topOfSock !== null
    ? renderSockTube(sock, { x: leg.x - .9, top: topOfSock, w: leg.w + 1.8, bottom: sockBottom }, leg.rot)
    : '';
  const model = shoe && shoeAppearance(shoe, cut);
  const foot = footSurface(input, sock, model);
  if (!model || !shoe) {
    return { under: `<g class="layer-foot" data-foot="${anchor.side}" data-footwear="${state}" transform="${tf}">${foot}</g>`, over: tube };
  }

  // 露出的脚背与鞋口在同一个局部坐标系投影。避免外层袜筒遮住鞋带，也防止走跑时鞋身脱离脚背。
  const view = anchor.profile ? 'side' : anchor.heel ? 'back' : 'front';
  const top = shaft ? -shaft - 3 : anchor.heel && model.sole === 'flat' ? -7 : -11;
  const instep = foot ? `<g class="layer-foot" data-foot="${anchor.side}" data-footwear="${state}">${foot}</g>` : '';
  const lean = anchor.profile && shaft && leg ? shaftLean(anchor.sole, leg, top) : '';
  const upper = shoeUpper(model, view, top);
  const art = instep + (input.overBoot && shaft ? coveredUpper(upper, anchor.profile) : upper);
  const layer = `<g class="layer-shoe" data-shoe="${shoe.id}" data-cut="${cut}"${foot ? '' : ` data-footwear="${state}"`} data-style="${model.style}" data-outsole="${model.sole}" data-edge="${model.paint.ink}" data-top="${top}" transform="${tf}"><g${lean}>${art}</g></g>`;
  return { under: '', over: tube + layer };
}

/** 沿鞋楦收进裤脚，避免高帮提环、翻口和滚边从阔腿裤两侧穿出。 */
function coveredUpper(upper: string, side: boolean): string {
  const d = side ? 'M-6 -12H7L17 -8H25V12H-16V-4Z' : 'M-6 -11H6L10 -4L14 0V12H-14V0L-10 -4Z';
  return clipFootArt(upper, d);
}

function clipFootArt(art: string, d: string): string {
  const id = `foot_${svgUid()}`;
  return `<clipPath id="${id}"><path d="${d}"/></clipPath><g clip-path="url(#${id})">${art}</g>`;
}

/** 侧面的小腿在静止时外撇，筒口跟随其中心线，鞋底原点不动。 */
function shaftLean(sole: LimbPoint, leg: LegRect, top: number): string {
  const [angle, , cy] = leg.rot ?? [0, 0, 0];
  const center = leg.x + leg.w / 2 - Math.tan(angle * Math.PI / 180) * (sole.y + top - cy);
  const shear = Math.min(.46, Math.max(-.46, (center - sole.x) / top));
  return ` transform="matrix(1 0 ${shear.toFixed(3)} 1 0 0)"`;
}

// ───────────────────── 物品抓握契约 ─────────────────────

export interface ItemGrip {
  readonly kind: GripId;
  /** 物品美术内部的抓握点（美术自身坐标） */
  readonly localGripPoint: LimbPoint;
  readonly rotation: number;
  readonly layer: LimbLayer;
  readonly handsRequired: 1 | 2;
}

/** 手持物：握点在下半部杆身 (24,44)；手提包 / 篮子：握点在提柄顶点 (24,10) */
export const HANDHELD_GRIP: ItemGrip = { kind: 'grip', localGripPoint: { x: 24, y: 44 }, rotation: 0, layer: 'front', handsRequired: 1 };
export const HANDBAG_GRIP: ItemGrip = { kind: 'handle', localGripPoint: { x: 24, y: 10 }, rotation: 0, layer: 'front', handsRequired: 1 };
