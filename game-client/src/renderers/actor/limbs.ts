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

import { REST, projectArm, type ArmAngles, type ArmSolution, type PalmProjection } from '../../core/scene/movement/upperLimb';
import type { ActorGesture, CharacterProp } from './character';
import { bowMark, cloudPath, mixGarmentHex, shoeDesignOf, sockDesignOf, starPath, type ShoeStyle, type SockPattern } from './clothingArt';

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
  /** 画在小腿之下（脚掌 / 鞋面） */
  readonly under: string;
  /** 画在小腿之上（袜筒 / 靴筒） */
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
export function gestureFrame(id:string,side:AnatomicalSide,body:BodyType,facing:FacingDir,time:number){
  if(id!=='wave'&&id!=='pat'&&id!=='brush'&&id!=='bath_scrub'&&id!=='cover_eyes')return;
  const {angles,target}=ACTIONS[id];
  const [x,y,z]=target!;
  const wave=id==='wave';
  const reach=wave||id==='cover_eyes'?Math.min(1,time/180):1;
  const stroke=wave||id==='cover_eyes'?0:Math.sin(time*.012);
  const deviation=wave?13*Math.sin(Math.min(1,time/1500)*Math.PI*6):0;
  const bodySign=side==='right'?1:-1;
  // Lift the hand in front of the body, maintaining the elbow pole.
  return projectArm(body,side,facing,{...REST,...angles,deviation,wrist:(angles.wrist??0)+stroke*6},
    {x:(8+(x-8)*reach+stroke*4)*bodySign,y:65+(y-65)*reach+stroke*2,z:z*reach+Math.sin(reach*Math.PI)*31});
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
  const angles={...REST,...intent.angles,...override};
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

/** One solid silhouette. The thumb recedes at the ulnar edge and the
 * finger separations grow from zero with the projected palm surface. */
export function handPaths(p:PalmProjection,r:number,mirror:number,width=p.width) {
  const face=Math.abs(p.face);
  const half=8*width;
  const x=(u:number)=>f1(u*half);
  const k=Math.min(1,face*1.15);
  const t=(1-k)*(1-p.thumbDepth)*.5;
  const tip=+(f1(15+(11-10*p.curl)*(.35+.65*p.length)));
  const mid=f1(tip-3);
  const bend=(1-k)*(.5+p.curl);
  const inside=x(-.88-bend*.48);
  const end=x(-.1-bend*.48);
  const outside=x(.29+.55*k);
  const contour=`M${-r} 0C${-r} 5 ${x(-1)} 7 ${x(-1)} 11 Q${x(-.94)} 14 ${inside} ${mid}
    Q${x(-1.09-bend*.57)} ${f1(tip-.7)} ${end} ${tip} Q${x(.18+.66*k)} ${f1(tip-.45)} ${outside} ${mid}
    Q${x(.52+.49*k)} ${f1(15+t*3)} ${x(.64+.41*k)} 14 C${x(1.3)} 13 ${r} 5 ${r} 0`;
  const side=p.thumbX*mirror;
  const start=x(.64*(1-k)+side*.91);
  const height=f1(Math.abs(p.face)<.03?(p.thumbDepth>0?14:19):14+5*t);
  const thumb=`M${start} ${height} Q${x(side*.42-.08)} ${height} ${x(.26*(1-k)+side*.6)} ${f1(11+5*t)} L${x(.4*(1-k)+side*.85)} ${f1(8+5*t)}`;
  const crease=f1(tip-(4+4*k));
  const split=(v:number)=>`M${x(v)} ${f1(tip-.5)}q${f1(k*.4)} ${f1(-1.5*k)} 0 ${f1(-7*k)}`;
  const knuckles=[-.56,0,.56].map(u=>`M${x(u-.15*p.back)} ${f1(tip-6.6)}q${f1(p.back)} ${f1(-1.4*p.back)} ${f1(2*p.back)} 0`).join('');
  const digits=`M${x(-.85+.36*k)} ${f1(tip-.3)} Q${x(-.48)} ${mid} ${x(-.45)} ${crease}`+
    (k>.08?split(-.01)+split(.48):'')+(p.back>.08?knuckles:'')+
    (p.palm>.08?`M${x(-.5*p.palm)} 10q${x(.36*p.palm)} ${f1(2*p.palm)} ${x(.8*p.palm)} 0`:'');
  return [contour,thumb,digits];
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
    const [contour,thumb,digits]=handPaths(projection,r,mirror,width);
    const detail=edge?`data-edge="${edge}" `:'';
    return {back:`<g ${cls} transform="${tf}" data-contour="${mirror}"${input.width?` data-width="${input.width}"`:''}>
      <circle data-joint="wrist" cx="0" cy="0" r="${r}" fill="${fill}"/><path d="${contour}" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linecap="round"/>
      <path ${detail}d="${thumb}" fill="${fill}" stroke="${stroke}" stroke-width="1.15" stroke-linecap="round"/>
      <path d="${digits}" fill="none" stroke="${stroke}" stroke-width=".9" stroke-linecap="round"/>${cuff}</g>`,front:''};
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
  /** 可选背面鞋视角（仅 Pixi 2.5D 阶段一 `up` 切片传入；缺省时 2D SVG 输出原样不变）：'heel' = 后跟朝镜头/鞋尖朝前，'sole' = 抬脚后踢露出鞋底 */
  readonly backShoeMode?: 'heel' | 'sole';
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
function dorsalFoot(skin: HandColors, toes: boolean, r:number, heel?:boolean): string {
  const body = skinJoint('ankle',-12.5,r,
    heel ? `C${-r} -6 -10 3 -6 5 Q0 8 6 5 C10 3 ${r} -6 ${r} -12.5`
      : `C${-r} -6 -10.4 -.5 -9.4 4.2 C-8.6 7.4 8.6 7.4 9.4 4.2 C10.4 -.5 ${r} -6 ${r} -12.5`,skin);
  if (!toes || heel) return body;
  const toe = (x: number, y: number, r: number): string =>
    `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="${skin.fill}" stroke="${skin.stroke}" stroke-width="1.2"/>`;
  return (
    body +
    toe(-8.2, 4.2, 2.0) +
    toe(-5.5, 5.4, 2.3) +
    toe(-2.2, 6.1, 2.5) +
    toe(1.6, 6.3, 2.7) +
    toe(6.0, 5.7, 3.4)
  );
}

/** 侧面足：脚跟在后、脚尖朝 +X，三枚可见趾丘 */
function profileFoot(skin: HandColors, toes: boolean, r:number): string {
  const body = skinJoint('ankle',-12.5,r,
    `C${-r} -6 -11.4 -2 -10.4 1.4 C-9.4 3.4 11.5 3.8 15.6 3.2 C19 2.6 19.6 -1 16.4 -3 C11 -6 ${r} -9 ${r} -12.5`,skin);
  if (!toes) return body;
  const toe = (x: number, y: number, r: number): string =>
    `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="${skin.fill}" stroke="${skin.stroke}" stroke-width="1.1"/>`;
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

/** 高帮 / 短靴 / 中筒靴的靴筒筒高（与 renderFootArt 中 legTube 入参同源） */
export function bootShaftTubeHeight(cut: FootwearCut, legH: number): number {
  if (cut === 'boot') return Math.min(22, Math.max(12, legH - 6));
  if (cut === 'high') return Math.max(10, Math.round(legH * 0.3));
  if (cut === 'mid') return 7;
  return 0;
}

/** 沿可见小腿画袜筒 / 靴筒 */
function legTube(anchor: FootAnchor, height: number, fill: string, stroke: string, band: string | null, inner = ''): string {
  const l = anchor.leg;
  if (!l) return '';
  const bottom = anchor.sole.y - 3;
  const top = Math.max(l.y + 1, bottom - height);
  const h = Math.max(0, bottom - top);
  if (h <= 0) return '';
  const tf = l.rot ? ` transform="rotate(${l.rot[0]} ${l.rot[1]} ${l.rot[2]})"` : '';
  const x = l.x - 0.9;
  const w = l.w + 1.8;
  const bandH = Math.min(4.2, h * 0.4);
  return (
    `<g${tf}><rect x="${f1(x)}" y="${f1(top)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(Math.min(4, w / 2))}" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/>` +
    (band ? `<rect x="${f1(x)}" y="${f1(top)}" width="${f1(w)}" height="${f1(bandH)}" rx="2" fill="${band}"/>` : '') +
    inner +
    '</g>'
  );
}

/**
 * 55 号新袜子在小腿上的袜筒：袜口 y 由袜长按「膝 → 脚踝」这段小腿的归一长度算出来
 * （ankle 0.18、crew 0.48、knee 0.95、over_knee / tights 整段并越过膝）。船袜没有袜筒，返回 null。
 */
export function sockShinTopOf(sock: ItemDef, kneeY: number, ankleY: number): number | null {
  const len = Math.max(1, ankleY - kneeY);
  switch (sockDesignOf(sock.geometryId)?.height ?? sockDesignOf(sock.id)?.height) {
    case 'ankle':
      return ankleY - Math.max(9, len * 0.18);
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

/** 一节袜筒：比腿宽一点的同形圆角矩形 + 袜口撞色边 + 筒里的图案；rot 是侧面腿自带的旋转 */
export function renderSockTube(sock: ItemDef, geo: { x: number; top: number; w: number; bottom: number }, rot?: readonly [number, number, number]): string {
  const sc = sockColorsOf(sock);
  const h = Math.max(0, geo.bottom - geo.top);
  if (h <= 0) return '';
  const tf = rot ? ` transform="rotate(${rot[0]} ${rot[1]} ${rot[2]})"` : '';
  const bandH = Math.min(4.2, h * 0.4);
  const pattern = sockDesignOf(sock.geometryId)?.pattern ?? sockDesignOf(sock.id)?.pattern;
  const inner = pattern ? designedSockPattern(pattern, sock, 'tube', { x: geo.x, y: geo.top, w: geo.w, h }) : '';
  return (
    `<g${tf}><rect x="${f1(geo.x)}" y="${f1(geo.top)}" width="${f1(geo.w)}" height="${f1(h)}" rx="${f1(Math.min(4, geo.w / 2))}" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.2"/>` +
    `<rect x="${f1(geo.x)}" y="${f1(geo.top)}" width="${f1(geo.w)}" height="${f1(bandH)}" rx="2" fill="${sock.accent ?? '#FFFFFF'}"/>` +
    inner +
    '</g>'
  );
}

/**
 * 参数化足部：裸足（五趾）、仅袜、仅鞋、袜 + 鞋四种状态。
 * - 鞋袜叠穿由鞋的 `footwearCut` 统一决定：low 露出袜口，mid 只在长袜时露出，boot 完全盖住，open（凉鞋 / 水晶鞋）透出袜色或裸足；
 * - 脱鞋不脱袜、脱袜不脱鞋；鞋款美术沿用原有鞋面装饰。
 */
export function renderFootArt(input: FootArtInput): FootArt {
  const { anchor, state, scale } = input;
  const sock = state === 'sock' || state === 'sock_shoe' ? input.sock ?? null : null;
  const shoe = state === 'shoe' || state === 'sock_shoe' ? input.shoe ?? null : null;
  const skin = input.skin;
  const sc = sock ? sockColorsOf(sock) : null;
  // 船袜只包住脚尖和脚掌前段：脚本身仍是肤色，上面盖一小片袜色
  const noShow = Boolean(sock) && sockHeightOf(sock) === 'no_show';
  const footFill: HandColors = sc && !noShow ? { fill: sc.fill, stroke: sc.stroke } : skin;
  const noShowCover = noShow && sc
    ? (anchor.profile
      ? `<path d="M7.4 -7.6C11.4 -6.6 16.4 -4.6 16.4 -3C15.6 -1.6 14 1.2 12.6 3.4C10.4 3.6 7 3.6 5 3.5C5.6 0 6.4 -4 7.4 -7.6Z" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.1" stroke-linejoin="round"/>`
      : `<path d="M-9.6 -0.6C-10.8 1.2 -11.6 3.2 -10.6 5.4C-8.6 8.6 8.6 8.6 10.6 5.4C11.6 3.2 10.8 1.2 9.6 -0.6C5 1.4 -5 1.4 -9.6 -0.6Z" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.1" stroke-linejoin="round"/>`)
    : '';
  const mirror = anchor.mirror ? -1 : 1;
  const tf = `translate(${f1(anchor.sole.x)} ${f1(anchor.sole.y)}) scale(${mirror * scale} ${scale})`;
  const cut = shoeCutOf(shoe);
  const sockHeight = sockHeightOf(sock);
  const legH = anchor.leg ? anchor.leg.h : 0;
  const sockTubeH = sockTubeHeight(sockHeight, legH);
  const highCutH = Math.max(10, Math.round(legH * 0.3));
  const shoeStyle = shoe ? shoeStyleOf(shoe) : undefined;
  /** 袜筒里的图案（55 号新袜子）：筒的位置按 legTube 的同一套算法算出来 */
  const sockTubeInner = (height: number): string => {
    if (!sock || !anchor.leg) return '';
    const pattern = sockDesignOf(sock.geometryId)?.pattern ?? sockDesignOf(sock.id)?.pattern;
    if (!pattern) return '';
    const bottom = anchor.sole.y - 3;
    const top = Math.max(anchor.leg.y + 1, bottom - height);
    return designedSockPattern(pattern, sock, 'tube', { x: anchor.leg.x - 0.9, y: top, w: anchor.leg.w + 1.8, h: Math.max(0, bottom - top) });
  };
  const under: string[] = [];
  const over: string[] = [];

  if (!shoe || cut === 'open') {
    // 裸足 / 仅袜 / 凉鞋与水晶鞋下面透出的脚
    const radius=+f1((anchor.leg?.w??13)/(2*scale));
    if (anchor.heel && !anchor.profile && input.backShoeMode === 'sole' && !shoe) {
      under.push(backBareSoleArt(footFill, anchor, scale, state));
    } else {
      under.push(`<g class="layer-foot" data-foot="${anchor.side}" data-footwear="${state}" transform="${tf}">${anchor.profile ? profileFoot(footFill, !sock,radius) : dorsalFoot(footFill, !sock,radius,anchor.heel)}${noShowCover}${sock && !noShow ? sockPattern(sock) : ''}</g>`);
    }
    if (sock && sockTubeH > 0 && !input.skipTube) {
      over.push(legTube(anchor, sockTubeH, sc!.fill, sc!.stroke, sock.accent ?? '#FFFFFF', sockTubeInner(sockTubeH)));
    }
  } else if (sock) {
    // 穿鞋 + 袜：袜口是否露出由鞋的层级与袜长共同决定
    const shoeCoverH = cut === 'boot' ? legH + 20 : cut === 'high' ? highCutH : cut === 'mid' ? 14 : 6;
    const visible = sockTubeH > shoeCoverH ? sockTubeH : 0;
    if (visible > 0 && !input.skipTube) over.push(legTube(anchor, visible, sc!.fill, sc!.stroke, sock.accent ?? '#FFFFFF', sockTubeInner(visible)));
  }
  if (shoe) {
    const shaftStroke = shoe.shade ?? (cut === 'boot' ? '#92400E' : '#1E3A8A');
    // 彩虹雨靴：靴筒上几道彩虹条
    const shaftInner = shoeStyle === 'rainbow_boot' && anchor.leg
      ? rainbowShaft(anchor.leg, anchor.sole.y - 3, bootShaftTubeHeight('boot', legH))
      : '';
    if (input.backShoeMode !== 'sole') {
      if (cut === 'boot') over.push(legTube(anchor, bootShaftTubeHeight(cut, legH), shoe.color ?? '#FBBF24', shaftStroke, shoe.accent ?? null, shaftInner));
      else if (cut === 'high') over.push(legTube(anchor, bootShaftTubeHeight(cut, legH), shoe.color ?? '#2563EB', shaftStroke, shoe.accent ?? '#FFFFFF'));
      else if (cut === 'mid') over.push(legTube(anchor, bootShaftTubeHeight(cut, legH), shoe.color ?? '#60A5FA', shaftStroke, shoe.accent ?? null));
    }
    if (anchor.heel && !anchor.profile && input.backShoeMode) {
      under.push(backViewShoeArt(shoe, anchor, scale, cut, state, input.backShoeMode));
    } else {
      under.push(shoeArt(shoe, anchor, scale, cut, state));
    }
  }
  return { under: under.join(''), over: over.join('') };
}

/** 背面抬脚后踢时的光脚/袜脚脚底视角（脚跟在上、前掌在下，无正向脚趾） */
function backBareSoleArt(skin: HandColors, anchor: FootAnchor, scale: number, state: FootwearState): string {
  const tf = `translate(${f1(anchor.sole.x)} ${f1(anchor.sole.y)}) scale(${anchor.mirror ? -scale : scale} ${scale})`;
  return `<g class="layer-foot" data-foot="${anchor.side}" data-footwear="${state}" transform="${tf}"><path d="M-6.4 -8.2C-8.2 -4.8 -8 -0.6 -7.6 2.2C-7.2 6.8 -4.4 9.4 0 9.4C4.4 9.4 7.2 6.8 7.6 2.2C8 -0.6 8.2 -4.8 6.4 -8.2C4.2 -10 -4.2 -10 -6.4 -8.2Z" fill="${skin.fill}" stroke="${skin.stroke}" stroke-width="1.3" stroke-linejoin="round"/></g>`;
}

/** 背面（up）鞋美术：'heel' 为脚尖朝前背对镜头的后跟视角（无正面鞋带/鞋舌/点饰），'sole' 为跑步后踢露出鞋底视角 */
function backViewShoeArt(
  shoe: ItemDef,
  anchor: FootAnchor,
  scale: number,
  cut: FootwearCut,
  state: FootwearState,
  mode: 'heel' | 'sole',
): string {
  const c = shoe.color ?? '#FF6FA8';
  const a = shoe.accent ?? '#FFFFFF';
  const style = shoeStyleOf(shoe);
  const s = shoe.shade ?? (style ? SHOE_OUTLINE : '#831843');
  const tf = `translate(${f1(anchor.sole.x)} ${f1(anchor.sole.y)}) scale(${anchor.mirror ? -scale : scale} ${scale})`;
  const cls = `class="layer-shoe" data-shoe="${shoe.id}" data-cut="${cut}" data-footwear="${state}" data-back-mode="${mode}"`;

  if (shoe.glass) {
    const body = mode === 'sole'
      ? '<ellipse cx="0" cy="0.5" rx="8.6" ry="10.2" fill="rgba(186,230,253,0.62)" stroke="#38BDF8" stroke-width="1.5"/><ellipse cx="0" cy="0.5" rx="5.8" ry="7.4" fill="rgba(255,255,255,0.45)"/>'
      : '<ellipse cx="0" cy="-1.2" rx="10.4" ry="6.8" fill="rgba(186,230,253,0.58)" stroke="#38BDF8" stroke-width="1.6"/><path d="M-7.2 1.8Q0 4.6 7.2 1.8" fill="none" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round"/>';
    return `<g ${cls} transform="${tf}">${body}</g>`;
  }

  const lightSole =
    style === 'runner' || style === 'canvas' || style === 'basketball' || style === 'star_high' || style === 'skate' || style === 'velcro' || style === 'rainbow_boot' || shoe.id === 'shoes_sneakers';

  if (mode === 'sole') {
    const padFill = lightSole ? a : mixGarmentHex(c, '#FFFFFF', 0.62);
    const tread = mixGarmentHex(s, padFill, 0.35);
    return `<g ${cls} transform="${tf}">` +
      `<path d="M-7.2 -9C-9 -5.4 -8.8 -0.6 -8.4 2.4C-8 7.4 -5 10.2 0 10.2C5 10.2 8 7.4 8.4 2.4C8.8 -0.6 9 -5.4 7.2 -9C4.8 -11 -4.8 -11 -7.2 -9Z" fill="${c}" stroke="${s}" stroke-width="1.5" stroke-linejoin="round"/>` +
      `<path d="M-5.2 -7C-6.6 -4.2 -6.5 -0.4 -6.2 2C-5.8 5.6 -3.6 7.8 0 7.8C3.6 7.8 5.8 5.6 6.2 2C6.5 -0.4 6.6 -4.2 5.2 -7C3.4 -8.6 -3.4 -8.6 -5.2 -7Z" fill="${padFill}" stroke="${tread}" stroke-width="0.9" stroke-linejoin="round"/>` +
      `<path d="M-4.2 -3.4H4.2M-4.6 0.4H4.6M-3.8 4H3.8" fill="none" stroke="${tread}" stroke-width="1.2" stroke-linecap="round" opacity="0.72"/>` +
      `</g>`;
  }

  if (cut === 'open') {
    // 凉鞋背面：后跟固定带 + 后跟鞋底，无正向交叉前带
    return `<g ${cls} transform="${tf}">` +
      `<path d="M-9.2 1.8Q0 5.4 9.2 1.8L8.6 5.2Q0 8.2 -8.6 5.2Z" fill="${c}" stroke="#0F766E" stroke-width="1.2" stroke-linejoin="round"/>` +
      `<path d="M-8.4 -3.8Q0 -1.8 8.4 -3.8" fill="none" stroke="${a}" stroke-width="2.6" stroke-linecap="round"/>` +
      `</g>`;
  }

  const shaft = cut === 'boot' ? `<path d="M-8.2 -13.2H8.2L8.8 -4.4H-8.8Z" fill="${c}" stroke="#92400E" stroke-width="1.3"/>` : '';
  const soleFill = lightSole ? a : mixGarmentHex(c, s, 0.48);
  const heelTab = lightSole || cut === 'boot' || cut === 'high'
    ? `<path d="M-2.4 -8.6Q0 -10.8 2.4 -8.6Z" fill="${a}" stroke="${s}" stroke-width="0.9" stroke-linejoin="round"/>`
    : '';
  return `<g ${cls} transform="${tf}">${shaft}` +
    `<path d="M-8.6 -9.4C-9.8 -4.4 -10.2 0.8 -8.6 4.2C-6.4 6.8 6.4 6.8 8.6 4.2C10.2 0.8 9.8 -4.4 8.6 -9.4C5.4 -7.4 -5.4 -7.4 -8.6 -9.4Z" fill="${c}" stroke="${s}" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<path d="M-8.8 1.6Q0 5 8.8 1.6L8.4 4.2C6.4 6.8 -6.4 6.8 -8.4 4.2Z" fill="${soleFill}" stroke="${s}" stroke-width="0.9" stroke-linejoin="round"/>` +
    `<path d="M-6.2 -7.6Q0 -5.8 6.2 -7.6" fill="none" stroke="${lightSole ? a : s}" stroke-width="1.3" stroke-linecap="round" opacity="0.75"/>` +
    `<path d="M0 -6.6V-1.4" fill="none" stroke="${s}" stroke-width="1.1" stroke-linecap="round" opacity="0.45"/>` +
    `${heelTab}</g>`;
}

/** 一双鞋的鞋型（55 号新鞋按款式特征表；旧鞋没有，沿用原来的 ID 分支） */
function shoeStyleOf(shoe: ItemDef): ShoeStyle | undefined {
  return shoeDesignOf(shoe.geometryId)?.style ?? shoeDesignOf(shoe.id)?.style;
}

const RAINBOW = ['#F87171', '#FBBF24', '#34D399', '#60A5FA', '#A78BFA'] as const;

/** 彩虹雨靴靴筒上的横向彩条（和 legTube 同一套位置算法） */
function rainbowShaft(leg: NonNullable<FootAnchor['leg']>, bottom: number, height: number): string {
  const top = Math.max(leg.y + 1, bottom - height);
  const x = leg.x - 0.9;
  const w = leg.w + 1.8;
  const stripes: string[] = [];
  RAINBOW.forEach((color, i) => {
    const y = top + 4.6 + i * 3.2;
    if (y + 2.4 <= bottom - 1.2) stripes.push(`<rect x="${f1(x + 1)}" y="${f1(y)}" width="${f1(w - 2)}" height="2.4" rx="1.2" fill="${color}"/>`);
  });
  return stripes.join('');
}

function shoeArt(shoe: ItemDef, anchor: FootAnchor, scale: number, cut: FootwearCut, state: FootwearState): string {
  const c = shoe.color ?? '#FF6FA8';
  const a = shoe.accent ?? '#FFFFFF';
  const tf = `translate(${f1(anchor.sole.x)} ${f1(anchor.sole.y)}) scale(${anchor.mirror ? -scale : scale} ${scale})`;
  const cls = `class="layer-shoe" data-shoe="${shoe.id}" data-cut="${cut}" data-footwear="${state}"`;
  if (shoe.glass) {
    return `<g ${cls} transform="${tf}"><ellipse cx="0" cy="0" rx="13.5" ry="8" fill="rgba(186,230,253,0.55)" stroke="#38BDF8" stroke-width="1.6"/><circle cx="-4" cy="-2" r="1.4" fill="#FFFFFF"/><circle cx="5" cy="1" r="1" fill="#FFFFFF"/></g>`;
  }
  const style = shoeStyleOf(shoe);
  if (style) return styledShoeArt(style, shoe, anchor, scale, cut, state);
  if (cut === 'open') {
    // 凉鞋：只有鞋底和脚背上的带子，脚（裸足或袜子）从中间露出来
    if (anchor.profile) {
      return `<g ${cls} transform="${tf}"><path d="M-10.6 1.8C-6 4.6 12 4.8 19.2 2.4" fill="none" stroke="${c}" stroke-width="3.2" stroke-linecap="round"/><path d="M-3 -6.4L3.4 -9.2L9.4 -2.6" fill="none" stroke="${a}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></g>`;
    }
    return `<g ${cls} transform="${tf}"><path d="M-10.9 4.4C-9.6 9.8 9.6 9.8 10.9 4.4L10.4 7.6C8.8 11.4 -8.8 11.4 -10.4 7.6Z" fill="${c}" stroke="#0F766E" stroke-width="1.2" stroke-linejoin="round"/><path d="M-9.4 -2.6L-3.6 -9.4L1.4 -1.4L8 -9" fill="none" stroke="${a}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></g>`;
  }
  if (anchor.profile) {
    // 侧面：鞋尖朝 +X 的小轮廓（比裸足略大），保留鞋款主色与鞋跟
    const boot = cut === 'boot' ? '<path d="M-8.5 -12.5H4.5L5 -6H-9Z" fill="' + c + '" stroke="#92400E" stroke-width="1.3"/>' : '';
    return `<g ${cls} transform="${tf}">${boot}<path d="M-11.5 -5.5C-12.5 -1 -11.5 3.4 -8 3.6L14 3.6C19 3.4 20 -1 16.6 -3.4C11 -6 6 -8.5 3.5 -10.5L-8 -9.5Z" fill="${c}" stroke="#831843" stroke-width="1.5" stroke-linejoin="round"/></g>`;
  }
  // 正面 / 背面：脚尖朝镜头的圆头鞋
  const shaft = cut === 'boot' ? `<path d="M-8.6 -13.5H8.6L9.4 -4H-9.4Z" fill="${c}" stroke="#92400E" stroke-width="1.3"/>` : '';
  return `<g ${cls} transform="${tf}">${shaft}<path d="M-9.6 -9.6C-11.4 -4 -12.4 1.4 -10.6 5.4C-8.6 8.6 8.6 8.6 10.6 5.4C12.4 1.4 11.4 -4 9.6 -9.6C6 -7.4 -6 -7.4 -9.6 -9.6Z" fill="${c}" stroke="#831843" stroke-width="1.5" stroke-linejoin="round"/>${shoeDeco(shoe)}</g>`;
}

function shoeDeco(shoe: ItemDef): string {
  const a = shoe.accent ?? '#FFFFFF';
  switch (shoe.id) {
    case 'shoes_ribbon':
      return `<path d="M0 -1L-5 -4.4C-6.6 -2.4 -6.6 0.6 -5 2.2ZM0 -1L5 -4.4C6.6 -2.4 6.6 0.6 5 2.2Z" fill="${a}" stroke="#BE185D" stroke-width="0.9"/><circle cx="0" cy="-1" r="1.5" fill="#FDE047"/>`;
    case 'shoes_star':
      return `<path d="M0 -4.6L1.2 -1.6L4.4 -1.4L1.9 0.6L2.8 3.8L0 2L-2.8 3.8L-1.9 0.6L-4.4 -1.4L-1.2 -1.6Z" fill="#FDE047"/>`;
    case 'shoes_petal':
      return [0, 72, 144, 216, 288].map((deg) => `<circle cx="${f1(2.6 * Math.cos((deg * Math.PI) / 180))}" cy="${f1(-0.8 + 2.6 * Math.sin((deg * Math.PI) / 180))}" r="2" fill="#FCE7F3"/>`).join('') + '<circle cx="0" cy="-0.8" r="1.5" fill="#FDE047"/>';
    case 'shoes_pearl':
      return [-4, 0, 4].map((x, i) => `<circle cx="${x}" cy="${-3 + (i === 1 ? 2.4 : 0)}" r="1.8" fill="#FFFFFF" stroke="#A78BFA" stroke-width="0.6"/>`).join('');
    case 'shoes_sneakers':
      return `<path d="M-4 -6.4H4M-4.4 -3.6H4.4M-4.8 -0.8H4.8" stroke="${a}" stroke-width="1.6" stroke-linecap="round"/>`;
    case 'shoes_lavender':
      return `<path d="M0 -1L-4.4 -3.8C-5.8 -2.2 -5.8 0.2 -4.4 1.8ZM0 -1L4.4 -3.8C5.8 -2.2 5.8 0.2 4.4 1.8Z" fill="#F3E8FF" stroke="#A78BFA" stroke-width="0.8"/>`;
    case 'shoes_golden':
      return `<path d="M0 -4.2L1.1 -1.5L4 -1.3L1.8 0.5L2.6 3.4L0 1.8L-2.6 3.4L-1.8 0.5L-4 -1.3L-1.1 -1.5Z" fill="#FFFBEB"/>`;
    case 'shoes_rainboots':
      return `<path d="M-9.4 -10.4H9.4" stroke="${a}" stroke-width="2"/>`;
    default:
      return `<circle cx="-3.6" cy="-3.4" r="1.6" fill="#FEF08A"/><circle cx="3.6" cy="-3.4" r="1.6" fill="#FEF08A"/>`;
  }
}

// ───────────────────── 55 号 §5.10 的 14 款新鞋（按鞋型出图） ─────────────────────

const SHOE_OUTLINE = '#7C2D5A';
/** 正 / 背面（脚尖朝镜头）的鞋身 */
const DORSAL_SHOE = 'M-9.6 -9.6C-11.4 -4 -12.4 1.4 -10.6 5.4C-8.6 8.6 8.6 8.6 10.6 5.4C12.4 1.4 11.4 -4 9.6 -9.6C6 -7.4 -6 -7.4 -9.6 -9.6Z';
/** 侧面（脚尖朝 +X）的鞋身 */
const PROFILE_SHOE = 'M-11.5 -5.5C-12.5 -1 -11.5 3.4 -8 3.6L14 3.6C19 3.4 20 -1 16.6 -3.4C11 -6 6 -8.5 3.5 -10.5L-8 -9.5Z';

/**
 * 14 款新鞋：同一个鞋身轮廓，靠鞋型特征区分 —— 鞋带 / 魔术贴 / 扣带 / 厚底 / 侧星 / 拉链 / 彩虹条 / 动物拖鞋。
 * 鞋帮（high / mid / boot）由 renderFootArt 按鞋帮高度另画一段筒；这里只画鞋面和装饰。
 */
function styledShoeArt(style: ShoeStyle, shoe: ItemDef, anchor: FootAnchor, scale: number, cut: FootwearCut, state: FootwearState): string {
  const c = shoe.color ?? '#FF6FA8';
  const a = shoe.accent ?? '#FFFFFF';
  const s = shoe.shade ?? SHOE_OUTLINE;
  const tf = `translate(${f1(anchor.sole.x)} ${f1(anchor.sole.y)}) scale(${anchor.mirror ? -scale : scale} ${scale})`;
  const cls = `class="layer-shoe" data-shoe="${shoe.id}" data-cut="${cut}" data-footwear="${state}" data-style="${style}"`;
  const p = Boolean(anchor.profile);
  const line = (d: string, color: string, width: number, extra = ''): string => `<path d="${d}" stroke="${color}" stroke-width="${width}" fill="none" stroke-linecap="round" stroke-linejoin="round"${extra}/>`;
  const shape = (d: string, fill: string, stroke = s, width = 1.2): string => `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round"/>`;
  const dot = (x: number, y: number, r: number, fill: string): string => `<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="${fill}"/>`;
  const star = (x: number, y: number, r: number): string => `<path d="${starPath(r)}" transform="translate(${f1(x)} ${f1(y)})" fill="${a}"/>`;

  if (style === 'sandal' || style === 'bear_slipper' || style === 'bunny_slipper') {
    // 开口鞋：脚（或袜子）从鞋里露出来，这里只画鞋底和鞋面
    const slipper = style !== 'sandal';
    let art = '';
    if (p) {
      art += slipper
        ? shape('M-3.4 -10.2C3 -12.6 9.4 -9.6 14 -6.2C17.8 -3.4 20.6 -0.6 17.4 2.8C14 4.6 7 4.6 0.6 4.4L-4.6 4.2C-7.6 2.8 -7.4 -5 -3.4 -10.2Z', c)
        : line('M-10.6 1.8C-6 4.6 12 4.8 19.2 2.4', c, 3.2) + line('M-8.4 -3.6L-4 -8.4L1.6 -2.8', c, 2.6) + line('M-3 -6.4L3.4 -9.2L9.4 -2.6', a, 2.6) + dot(3.4, -9.2, 1.3, '#FDE047') + dot(-4, -8.4, 1.3, '#FDE047');
      if (slipper) {
        art += line('M-4.4 2.4L16.6 2.4', a, 1.4);
        if (style === 'bear_slipper') {
          art += dot(9.6, -10.2, 3.4, c) + `<circle cx="9.6" cy="-10.2" r="3.4" fill="none" stroke="${s}" stroke-width="1.2"/>` + dot(9.6, -10.2, 1.8, a) + dot(13.2, -4.8, 1.1, '#4A1D42') + `<ellipse cx="16.6" cy="-2.2" rx="2.8" ry="2.2" fill="#FFFFFF"/>` + dot(17.4, -2.8, 1.1, '#4A1D42');
        } else {
          art += shape('M8.4 -9.8C6.6 -19.6 12.6 -21 13.8 -10.6Z', a) + shape('M12.2 -10.2C12.2 -19.2 17.8 -19.2 16.8 -10Z', c) + dot(14.4, -13.6, 1, a) + dot(14, -4.8, 1.1, '#4A1D42') + dot(17.6, -2.6, 1.3, '#F472B6') + dot(12.6, -1.6, 1.6, '#FBCFE8');
        }
      }
    } else {
      art += slipper
        ? shape('M-10.6 -1.6C-10.6 -7.4 10.6 -7.4 10.6 -1.6C10.6 5.2 6 9 0 9C-6 9 -10.6 5.2 -10.6 -1.6Z', c) + line('M-9 6.6Q0 9.8 9 6.6', a, 1.4)
        : shape('M-10.9 4.4C-9.6 9.8 9.6 9.8 10.9 4.4L10.4 7.6C8.8 11.4 -8.8 11.4 -10.4 7.6Z', c, '#0F766E') + line('M-9.6 -2.4L-3.8 -9.2L1.4 -1.6L8 -9.2', a, 2.6) + line('M-9 -5.6L-4.2 -11.4L1.8 -4.8L7.6 -11', c, 2.2) + dot(-3.8, -9.2, 1.3, '#FDE047') + dot(8, -9.2, 1.3, '#FDE047');
      if (slipper) {
        if (style === 'bear_slipper') {
          art += dot(-7, -3.8, 3, c) + `<circle cx="-7" cy="-3.8" r="3" fill="none" stroke="${s}" stroke-width="1.2"/>` + dot(7, -3.8, 3, c) + `<circle cx="7" cy="-3.8" r="3" fill="none" stroke="${s}" stroke-width="1.2"/>` + dot(-7, -3.8, 1.6, a) + dot(7, -3.8, 1.6, a) + dot(-3.6, 1.4, 1.2, '#4A1D42') + dot(3.6, 1.4, 1.2, '#4A1D42') + `<ellipse cx="0" cy="4.4" rx="3.4" ry="2.6" fill="#FFFFFF"/>` + dot(0, 3.6, 1.3, '#4A1D42');
        } else {
          art += shape('M-7.8 -4.6C-10.6 -14.4 -4.8 -17.4 -3 -6.4Z', c) + shape('M7.8 -4.6C10.6 -14.4 4.8 -17.4 3 -6.4Z', c) + shape('M-7 -6C-8.6 -12.6 -5.4 -14.4 -4.2 -7.4Z', '#FBCFE8') + shape('M7 -6C8.6 -12.6 5.4 -14.4 4.2 -7.4Z', '#FBCFE8') + dot(-3.4, 1.6, 1.2, '#4A1D42') + dot(3.4, 1.6, 1.2, '#4A1D42') + dot(0, 4, 1.4, '#F472B6') + dot(-5.6, 3.6, 1.5, '#FBCFE8') + dot(5.6, 3.6, 1.5, '#FBCFE8');
        }
      }
    }
    return `<g ${cls} transform="${tf}">${art}</g>`;
  }

  const body = shape(p ? PROFILE_SHOE : DORSAL_SHOE, c);
  let art = '';
  const sole = (thick = false): string => {
    if (p) return thick
      ? shape('M-11.4 0.4L19.2 0.4L17.6 3.6L-8 3.6C-10.4 3.6 -11.2 2.4 -11.4 0.4Z', a)
      : line('M-11.2 1.8L18.8 1.8', a, 2);
    return thick
      ? shape('M-11.2 3Q0 9.6 11.2 3L11.8 6.2Q0 13.6 -11.8 6.2Z', a, s, 1)
      : shape('M-11 4.2Q0 10.2 11 4.2L10.6 5.4C8.6 8.6 -8.6 8.6 -10.6 5.4Z', a, s, 0.8);
  };
  const laces = (fat = false): string => {
    const w = fat ? 2.6 : 1.7;
    return p
      ? line(fat ? 'M-2.6 -8.8L4 -5.8M0.2 -10L6.4 -7.2' : 'M-1.4 -8.8L4.4 -6.4M1 -9.8L6.6 -7.4', a, w)
      : line(fat ? 'M-5.6 -6.2H5.6M-6 -3.2H6M-6.4 -0.2H6.4' : 'M-4.6 -6.2H4.6M-5 -3.6H5M-5.4 -1H5.4', a, w);
  };
  const glitter = (): string => (p ? [[-6, -5.4], [-1, -7], [4.6, -6.2], [9, -4.4], [2, -1.6], [12, -1.6], [-4, 0]] : [[-5.4, -4.6], [2.4, -6], [-1, -1.4], [5.6, -2], [-6.6, 1], [4, 2.6], [-2.6, 4.6]])
    .map(([x, y], i) => dot(x, y, 1.1, i % 3 === 0 ? '#FDE047' : '#FFFFFF')).join('');

  switch (style) {
    case 'canvas':
      art = sole() + laces() + (p ? shape('M11.4 -5.8C15 -5.2 17.8 -3.4 16.6 -2.6C14.4 -0.8 10.6 1.6 9.2 3.4L14 3.6C19 3.4 20 -1 16.6 -3.4Z', a) : shape('M-9.8 1.6Q0 5.6 9.8 1.6Q8 4.4 0 4.6Q-8 4.4 -9.8 1.6Z', a));
      if (!p) art += dot(-6.2, -6.2, 0.9, s) + dot(6.2, -6.2, 0.9, s) + dot(-6.6, -3.6, 0.9, s) + dot(6.6, -3.6, 0.9, s);
      break;
    case 'basketball':
      art = p
        ? shape('M-2.4 -10.2L-1.4 -14.2Q2 -15.6 5 -13.4L5.6 -8.2Z', a) + line('M-7 0.2Q1 -5.4 9.6 -2', a, 2) + sole()
        : sole() + line('M-9.2 0.4Q-3.4 -3.2 3.4 -1.2Q7.4 0 9.8 2.8', a, 2) + laces() + shape('M-4.2 -9Q0 -7.4 4.2 -9L4.6 -6.4Q0 -5 -4.6 -6.4Z', a);
      break;
    case 'star_high':
      art = sole() + (p ? star(8.6, -1.4, 3.2) + line('M-9.6 -2L-7.8 1.6', a, 2) : star(0, 1.4, 3.8) + line('M-9.8 -2.6L-7.6 3.6M9.8 -2.6L7.6 3.6', a, 2)) + laces();
      break;
    case 'runner':
      art = sole(true) + (p ? line('M-3.4 -6.8L-0.6 0M1.6 -8L4.2 0M6.4 -8L8.8 0', a, 2) : line('M-6.6 -6L-3 3.2M-1.8 -6.6L1.8 3.4M3 -6.4L6.6 3.2', a, 2) + shape('M-4.2 -9Q0 -7.4 4.2 -9L4.6 -6.4Q0 -5 -4.6 -6.4Z', a));
      break;
    case 'skate':
      art = p
        ? shape('M-11.6 0.6L19.4 0.6L17.8 3.8L-8.2 3.8C-10.6 3.8 -11.4 2.6 -11.6 0.6Z', a, s, 1) + laces(true) + line('M-8 -0.6Q2 -3.6 12 -1.6', c, 1.6)
        : shape('M-11.4 3.4Q0 9.8 11.4 3.4L12.2 7Q0 14.2 -12.2 7Z', a, s, 1) + laces(true) + line('M-10.2 0.8Q0 5 10.2 0.8', c, 1.6);
      break;
    case 'velcro':
      art = sole() + (p ? line('M-6.2 -8L-2.8 1.2M-1 -9.4L2.4 1.2', a, 2.6) : line('M-9.2 -5.2H9.2M-9.8 -1.6H9.8', a, 2.6)) + (p ? dot(-4.6, -3.4, 0.8, s) + dot(0.6, -4.2, 0.8, s) : dot(-3, -5.2, 0.8, s) + dot(3, -5.2, 0.8, s) + dot(-3, -1.6, 0.8, s) + dot(3, -1.6, 0.8, s));
      break;
    case 'mary_jane':
      art = p
        ? line('M-7.8 -7.2L-4.2 2.2', a, 2.6) + dot(-4.6, -2.6, 1.6, '#FDE047') + `<circle cx="-4.6" cy="-2.6" r="1.6" fill="none" stroke="${s}" stroke-width="0.7"/>`
        : line('M-10.4 -3Q0 -0.6 10.4 -3', a, 2.6) + dot(6.8, -2.4, 1.6, '#FDE047') + `<circle cx="6.8" cy="-2.4" r="1.6" fill="none" stroke="${s}" stroke-width="0.7"/>` + line('M-5 -7.4Q-2 -8.4 1 -8', '#FFFFFF', 1.4, ' opacity=".55"');
      break;
    case 'bow_flat':
      art = bowMark(p ? -3.4 : 0, p ? -10 : -4.8, p ? 10 : 11, a, s, '#FDE047') + line(p ? 'M6 -6.4Q10 -7.6 13.4 -5.8' : 'M-5.4 1Q0 3.4 5.4 1', '#FFFFFF', 1.4, ' opacity=".55"');
      break;
    case 'sparkle_flat':
      art = glitter() + (p ? dot(-2, -11, 2.2, '#FDE047') + `<circle cx="-2" cy="-11" r="2.2" fill="none" stroke="${s}" stroke-width="0.8"/>` : dot(0, -6.6, 2.4, '#FDE047') + `<circle cx="0" cy="-6.6" r="2.4" fill="none" stroke="${s}" stroke-width="0.8"/>`);
      break;
    case 'ankle_boot':
      art = p
        ? line('M2.6 -10L1.6 2.6', a, 1.4, ' stroke-dasharray="1.2 1.2"') + line('M-9.8 -4.6L2.2 -4.2', c, 2.6) + shape('M-3 -5.4L0.4 -5.2L0.6 -3L-3.2 -3.2Z', a, s, 0.8)
        : line('M7.6 -9.2L8.8 2.6', a, 1.4, ' stroke-dasharray="1.2 1.2"') + line('M-9.6 -4.6Q0 -2.6 9.6 -4.6', c, 2.6) + shape('M-1.6 -5.8L1.8 -5.6L2 -3.2L-1.8 -3.4Z', a, s, 0.8);
      break;
    case 'rainbow_boot':
      art = p
        ? line('M-8.6 -6Q-6.4 -2 -8.2 3', RAINBOW[0], 1.8) + line('M-3.4 -9.4Q-1 -3 -3 3.6', RAINBOW[1], 1.8) + line('M2.6 -10.6Q5 -4 3.4 3.6', RAINBOW[2], 1.8) + line('M-11.2 1.8L18.8 1.8', a, 2)
        : line('M-9.6 -5.6Q0 -3 9.6 -5.6', RAINBOW[0], 1.8) + line('M-10.2 -2.4Q0 0.4 10.2 -2.4', RAINBOW[1], 1.8) + line('M-10.6 0.8Q0 3.6 10.6 0.8', RAINBOW[2], 1.8) + shape('M-11 4.2Q0 10.2 11 4.2L10.6 5.4C8.6 8.6 -8.6 8.6 -10.6 5.4Z', a, s, 0.8);
      break;
    default:
      break;
  }
  return `<g ${cls} transform="${tf}">${body}${art}</g>`;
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
