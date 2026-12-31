/** Anatomical space relative to the shoulder: +X actor right, +Y down, +Z forward.
 * The left camera is mirrored once by the character's outer group. Units are
 * local to the body profile, never inferred from foreshortened screen segments. */
import type { FacingDir, BodyType } from '../../types';

export type HandSide = 'right' | 'left';
export interface Vec3 { x:number; y:number; z:number }
export interface ArmAngles {
  swing:number; abduction:number; flex:number; yaw:number;
  twist:number; wrist:number; deviation:number; curl:number;
}
export const REST:ArmAngles={swing:-2, abduction:16, flex:21.8, yaw:72, twist:72, wrist:0, deviation:0, curl:.22};

/** 空手站姿与步态起止共用。女孩舒展双臂并略偏腕，男孩放松垂手。动作、预览和握持沿用 REST。 */
const STANDING_ARMS: Record<BodyType, ArmAngles> = {
  girl: { ...REST, abduction: 26, flex: 8, yaw: 0, twist: -45, wrist: -10, deviation: -14, curl: .12 },
  boy: { ...REST, flex: 13 },
};
export function standRest(body: BodyType = 'girl'): Readonly<ArmAngles> {
  return STANDING_ARMS[body];
}

export const BONES = {girl:[34,32],boy:[35,33]} as const;
const rad=Math.PI/180;
const vec=(x:number,y:number,z:number)=>({x,y,z});
const mix=(a:Vec3,b:Vec3,s:number,t:number)=>vec(s*a.x+t*b.x,s*a.y+t*b.y,s*a.z+t*b.z);
const dot=(a:Vec3,b:Vec3)=>a.x*b.x+a.y*b.y+a.z*b.z;
const unit=(a:Vec3)=>{const k=1/(Math.hypot(a.x,a.y,a.z)||1);return vec(a.x*k,a.y*k,a.z*k);};
const rotate=(a:Vec3,b:Vec3,degrees:number)=>mix(a,b,Math.cos(degrees*rad),Math.sin(degrees*rad));
const ortho=(a:Vec3,b:Vec3)=>unit(mix(a,b,1,-dot(a,b)));
const cross=(a:Vec3,b:Vec3)=>vec(a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x);
const clamp=(n:number)=>Math.min(1,Math.max(-1,n));

export function projectArm(body:BodyType,side:HandSide,facing:FacingDir,angles:ArmAngles,
  target?:Vec3, lengths:readonly [number,number]=BONES[body]){
  const sign=side==='right'?1:-1;
  const [upper,fore]=lengths;
  const {swing,abduction,flex,yaw,twist,wrist,deviation,curl}=angles;
  const lateral=vec(sign,0,0), down=vec(0,1,0), forward=vec(0,0,1);
  const vertical=rotate(down,forward,swing);
  const out=rotate(lateral,vertical,-abduction);
  const bend=rotate(rotate(forward,down,-swing),out,-yaw);
  let u=rotate(vertical,lateral,abduction);
  let f=rotate(u,bend,flex);
  let thumb=rotate(bend,u,-flex);
  let actual=angles;
  if(target){
    // Fixed-length two-bone IK. A downward, backward pole keeps elbows
    // below raised hands. Clamp the reach before solving the triangle.
    const axis=unit(target);
    const span=Math.max(Math.sqrt(upper**2+fore**2+2*upper*fore*Math.cos(148*rad)),
      Math.min(upper+fore-.08,Math.hypot(target.x,target.y,target.z)));
    const along=(upper*upper-fore*fore+span*span)/(2*span);
    const pole=ortho(vec(.22*sign,1,-.7),axis);
    u=mix(axis,pole,along/upper,Math.sqrt(1-(along/upper)**2));
    f=mix(axis,u,span/fore,-upper/fore);
    thumb=unit(mix(f,u,dot(u,f),-1));
    actual={...angles,flex:Math.acos(clamp(dot(u,f)))/rad,swing:Math.atan2(u.z,u.y)/rad,abduction:Math.asin(clamp(sign*u.x))/rad};
  }
  const elbow=mix(u,f,upper,0),end=mix(elbow,f,1,fore);
  // Twist acts about the forearm. Wrist flexion and deviation are separate rotations.
  const inward=unit(cross(thumb,f));
  const normal=rotate(mix(inward,f,sign,0),thumb,twist);
  const lateralThumb=rotate(thumb,inward,-sign*twist);
  const palmNormal=rotate(normal,f,-wrist);
  const fingers=rotate(f,normal,wrist);
  const thumbAxis=rotate(lateralThumb,fingers,-deviation);
  const fingerAxis=rotate(fingers,lateralThumb,deviation);
  const front=facing==='down', profile=facing==='right'||facing==='left';
  const x=(v:Vec3)=>profile?v.z:front?-v.x:v.x;
  const z=(v:Vec3)=>profile?(facing==='right'?v.x:-v.x):front?v.z:-v.z;
  const face=z(palmNormal);
  const fx=x(fingerAxis),fy=fingerAxis.y;
  const length=Math.hypot(fx,fy);
  const angle=Math.atan2(-fx,fy)/rad;
  const thumbX=(x(thumbAxis)*fy-thumbAxis.y*fx)/(length||1);
  const width=Math.sqrt(.42+.58*thumbX*thumbX);
  const projection={face,back:Math.max(0,-face),palm:Math.max(0,face),width,length,angle,
    thumbX,thumbDepth:z(thumbAxis),curl};
  return {elbow,wrist:end,palmNormal,thumbAxis,fingerAxis,angles:actual,projection,
    ex:x(elbow),ey:elbow.y,wx:x(end),wy:end.y};
}
export type ArmSolution=ReturnType<typeof projectArm>;
export type PalmProjection=ArmSolution['projection'];

