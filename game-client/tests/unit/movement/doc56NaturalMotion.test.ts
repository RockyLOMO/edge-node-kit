import { PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { BONES, REST } from '../../../src/core/scene/movement/upperLimb';
import type { Pose } from '../../../src/core/types';
import type { ActorPosture } from '../../../src/core/scene/contracts';
import { WEARABLE_HANDHELD_MAP } from '../../../../shared/inventory/inventory';
import { it, expect } from 'vitest';
import { ActorMotionController, validateProfile } from '../../../src/core/scene/movement/actorMotion';
import { animalPose } from '../../../src/core/scene/movement/animalSolver';
import { GAIT_SPECS, armPoseOf, armDriveOf } from '../../../src/core/scene/movement/gait';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { type CharacterProp,type ActorGesture,HUMAN_BODY_PROFILES,renderCharacterSVG } from '../../../src/renderers/actor/character';
import { type GripId,handPaths,GRIP_IDS, renderHandArt, resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { loadContent } from '../../helpers';

const content=loadContent();
const dirs=['up','down','left','right'] as const;
// 鞋履也用 data-edge 记录描边色，只统计手掌的拇指侧和小指侧。
const palmEdges=(svg:string)=>Array.from(svg.matchAll(/\bdata-edge="(thumb|little)"/g),m=>m[1]);
it('两种站姿的掌缘随朝向镜像，正面虎口高于背面，提包手不受影响',()=>{
  const bag={instanceId:'test',defId:'carry.handbag.small' as const,skinId:'bag_heart',ownerId:'demo',
    location:{kind:'equipped' as const,slot:'left_hand' as const}};
  for(const bodyType of ['girl','boy'] as const) for(const facing of ['down','up'] as const) for(const gloves of ['gloves_none','gloves_magic']){
    const look={appearance:{bodyType,skin:'peach',eyes:'brown'},outfit:{...DEFAULT_OUTFIT,gloves}};
    const spread=bodyType==='girl';
    const svg=renderCharacterSVG(look,content,{facing});
    const edge=facing==='down'?'thumb':'little';
    expect(palmEdges(svg)).toEqual([edge,edge]);
    for(const side of ['left','right']){
      const hand=svg.split('class="layer-hand" data-hand="'+side+'"')[1].split('</g>')[0];
      const outside=(side==='left')===(facing==='down')?1:-1;
      const edgeLine=hand.match(/data-edge="(thumb|little)" d="M([-\d.]+) ([\d.]+)/);
      expect(edgeLine?.[1]).toBe(edge);
      // 拇指并入主轮廓。用掌根线相对指尖的位置检验旋掌，不固定贝塞尔控制点。
      const outline=hand.match(/data-joint="wrist"[^>]*\/><path d="([^"]+)"/)?.[1] ?? '';
      const coordinates=outline.match(/[-\d.]+/g)?.map(Number) ?? [];
      const fingertip=Math.max(...coordinates.filter((_,i)=>i%2===1));
      const padX=Number(edgeLine?.[2]);
      const padRatio=Number(edgeLine?.[3])/fingertip;
      expect(fingertip).toBeGreaterThan(18);
      expect(padX).toBeGreaterThan(spread ? -7 : .5);
      expect(padX).toBeLessThan(spread ? -3 : 4);
      expect(padRatio).toBeGreaterThan(facing==='down' ? .4 : .55);
      expect(padRatio).toBeLessThan(facing==='down' ? .53 : .75);
      expect(hand).toContain('scale('+outside+' 1)');
      expect(hand).not.toMatch(/<path d="M[-\d.]+ [-\d.]+L/);
    }
    const held=renderCharacterSVG(look,content,{facing,equippedBags:{leftHandBag:bag}});
    expect(held).toContain('data-hand="left" data-grip="handle"');
    expect(palmEdges(held)).toEqual([edge]);
    expect(held).toContain('data-hand="right" data-grip="relaxed"');
  }
});
it('挥手时空闲手保留掌缘，坐姿、侧面和主动握持按视角投影',()=>{
  expect(palmEdges(renderCharacterSVG({outfit:DEFAULT_OUTFIT},content,{pose:'wave'}))).toEqual(['thumb']);
  for(const opts of [{pose:'sit'},{facing:'left'},{facing:'right'},{gesture:'steer'}] as const){
    expect(palmEdges(renderCharacterSVG({outfit:DEFAULT_OUTFIT},content,opts))).toEqual([]);
  }
});
it('U56-01/06 rejects invalid contacts and exercises every paw in both phases',()=>{
  for (const pet of ['cat','dog','rabbit','duck'] as const) for(const run of [0,1]) {
    const p=PET_FAMILIES_V2_PROFILES[pet][run];
    expect(()=>validateProfile({...p,feet:p.feet.map(f=>({...f,stance:2}))},p.feet.length)).toThrow(RangeError);
    validateProfile(p,pet==='duck'?2:4);
    for(const f of p.feet){
      let support=0;
      for(let i=0;i<1000;i++){
        const phase=(i+.5)/1000;
        const pose=animalPose(pet,{kind:run?'run':'walk',phase,blend:1},1);
        const foot=pose.feet.find(a=>a.index===f.index)!;
        if((phase-f.at+1)%1<f.stance){ support++; if(foot.height!==0) throw Error('stance lift'); }
        else if(!(foot.height>0)) throw Error('no swing');
      }
      expect(support).toBeCloseTo(f.stance*1000);
    }
  }
});
it('U56-02 phase, secondary motion and contacts depend on travel, not frame size',()=>{
  function trace(dt:number){
    const c=new ActorMotionController(), hits:number[]=[];
    for(let t=0;t<2000+dt;t+=dt){
      const now=Math.min(2000,t);
      c.advance({x:now*.09,y:0,key:'cat',kind:'cat',moving:true,surface:'home_wood',visible:true},now,s=>hits.push(s.side,Math.round(s.x*100)));
    }
    return {hits,phase:c.state.phase,tail:animalPose('cat',c.state,1).tail};
  }
  const ref=trace(100);
  for(const dt of [16,33]){
    const t=trace(dt);
    expect(t.hits).toEqual(ref.hits);
    expect(t.phase).toBeCloseTo(ref.phase,5);
    expect(t.tail).toBeCloseTo(ref.tail,5);
  }
});
it('U56-03 blends shoulder and elbow angles without shrinking bones',()=>{
  const r={sx:0,sy:0,ex:3,ey:32,wx:10,wy:61,inward:1 as const};
  for(const spec of Object.values(GAIT_SPECS)) for(let i=0;i<32;i++) for(const w of [.3,1]){
    const p=armPoseOf(r,spec,armDriveOf(spec,i/32,0),'side',w);
    const {elbow:e,wrist:v}=p.solution;
    expect(Math.hypot(e.x,e.y,e.z)).toBeCloseTo(34,5);
    expect(Math.hypot(v.x-e.x,v.y-e.y,v.z-e.z)).toBeCloseTo(32,5);
    expect(p.wx).toBeCloseTo(v.z);
    expect(p.wy).toBeCloseTo(v.y);
  }
});
it('U56-04 ten grips share the finger and palm transform',()=>{
  for(const facing of dirs) for(const side of ['left','right'] as const) for(const grip of GRIP_IDS) for(const glove of [null,{fill:'#fff',stroke:'#aaa',cuff:'#ddd'}]){
    const anchor=resolveLimbPose({facing,bodyType:'girl',pose:'stand'}).hands[side];
    const art=renderHandArt({anchor,grip,glove,skin:{fill:'#ffe',stroke:'#baa'},scale:1});
    if(art.front) expect(art.front.match(/transform="([^"]+)/)?.[1]).toBe(art.back.match(/transform="([^"]+)/)?.[1]);
    if(grip==='grip'||grip==='handle') expect(art.front).toContain('data-curl');
  }
});
it('U56-05/07 bare wrist and ankle caps share solid fill with open contours',()=>{
  for(const facing of dirs) for(const bodyType of ['boy','girl'] as const) for(const skin of ['peach','cream','honey','cocoa'] as const){
    const svg=renderCharacterSVG({appearance:{bodyType,skin,eyes:'violet'},outfit:{...DEFAULT_OUTFIT,shoes:'shoes_none',socks:'socks_none'}},content,{facing});
    const joints=[...svg.matchAll(/<circle data-joint="(wrist|ankle)"[^>]*fill="(#[\da-f]+)"\/><path d="([^"]+)" fill="([^"]+)"/gi)];
    expect(joints.map(j=>j[1]).sort()).toEqual(['ankle','ankle','wrist','wrist']);
    for(const j of joints){expect(j[2]).toBe(j[4]);expect(j[3]).not.toMatch(/[zZ]/);}
  }
});

it('U56-07 each footwear combination renders on both feet, with the toes facing forward',()=>{
  for(const facing of dirs) for(const bodyType of ['girl','boy'] as const) for(const state of ['bare','shoe','sock','sock_shoe']){
    const outfit={...DEFAULT_OUTFIT,shoes:state.includes('shoe')?'shoes_pink':'shoes_none',socks:state.includes('sock')?'socks_white':'socks_none'};
    const svg=renderCharacterSVG({appearance:{bodyType,skin:'peach',eyes:'violet'},outfit},content,{facing});
    expect(svg.split('data-footwear="'+state+'"').length).toBeGreaterThanOrEqual(3);
    if(state==='bare') for(const m of svg.matchAll(/class="layer-foot"([^]*?)<\/g>/g))
      expect((m[1].match(/<circle cx=/g)??[]).length).toBe(facing==='down'?5:facing==='up'?0:3);
  }
});
it('a brush curls the fingers of the raised arm and leaves the other hand at rest',()=>{
  const svg=renderCharacterSVG({outfit:DEFAULT_OUTFIT},content,{gesture:'brush'});
  expect(svg).toContain('class="layer-hand-fingers" data-hand="left" data-grip="grip"');
  expect(svg).toContain('class="layer-hand" data-hand="right" data-grip="relaxed"');
});

it('U56-A01 女孩双臂自然展开，男孩放松垂臂，侧面手腕在肩下',()=>{
  for(const facing of dirs) for(const bodyType of ['girl','boy'] as const){
    const profile=facing==='left'||facing==='right';
    for(const {shoulder:s,wrist:w} of Object.values(resolveLimbPose({facing,bodyType,pose:'stand'}).arms)){
      const angle=Math.atan2(Math.abs(w.x-s.x),w.y-s.y)*180/Math.PI;
      if(profile) expect(angle).toBeLessThan(3);
      else {
        expect(angle).toBeGreaterThan(bodyType==='girl'?24:9);
        expect(angle).toBeLessThan(bodyType==='girl'?28:11);
      }
    }
  }
});
it('站姿不覆盖手型预览、坐姿和挥手时的动作基准',()=>{
  for(const bodyType of ['girl','boy'] as const) for(const facing of dirs){
    const base={bodyType,facing,pose:'stand'} as const;
    const preview=resolveLimbPose({...base,preview:{left:{curl:.75}}});
    expect(preview.hands.left.arm.solution.angles).toEqual({...REST,curl:.75});
    expect(preview.hands.right.arm.solution.angles).toEqual(REST);
    const wave=resolveLimbPose({...base,pose:'wave'});
    expect(wave.hands.right.arm.solution.angles).toEqual(REST);
    const sit=resolveLimbPose({...base,pose:'sit'});
    for(const hand of Object.values(sit.hands)){
      expect(hand.arm.solution.angles).toMatchObject({twist:-54,wrist:0,deviation:0});
    }
  }
});
it('U56-A03 running changes the projected palm',()=>{
  const r={sx:126,sy:208,ex:122,ey:242,wx:118,wy:273,inward:1 as const};
  const back=(drive:number)=>armPoseOf(r,GAIT_SPECS.run,drive,'front',1).projection.back;
  expect(back(1)).toBeGreaterThanOrEqual(.75);
  expect(back(-1)).toBeLessThanOrEqual(.25);
});
it('U56-A05 basket never constrains the free hand',()=>{
  for(const facing of dirs){
    const base={facing,bodyType:'girl',pose:'stand'} as const;
    expect(resolveLimbPose({...base,prop:'basket'}).hands.left).toEqual(resolveLimbPose(base).hands.left);
  }
});
it('U56-A06 all cameras retain the scanner and card hand',()=>{
  for(const facing of dirs) for(const gesture of ['scan','tap_card'] as const){
    expect(renderCharacterSVG({outfit:DEFAULT_OUTFIT},content,{facing,gesture})).toContain('data-hand="right" data-grip="'+(gesture==='scan'?'grip':'pinch')+'"');
  }
});
const bodies=[{bodyType:'girl'},{bodyType:'boy'},...Object.entries(HUMAN_BODY_PROFILES).map(([profile,p])=>({
  bodyType:p.defaultBodyType,bodyProfile:profile as keyof typeof HUMAN_BODY_PROFILES
}))] as const;
const sides=['left','right'] as const;
it('U56-A01/A02 all profiles project fixed bones and the correct resting surface',()=>{
  for(const body of bodies)for(const facing of dirs){
    const pose=resolveLimbPose({...body,facing,pose:'stand'});
    const profile='bodyProfile' in body?HUMAN_BODY_PROFILES[body.bodyProfile]:undefined;
    for(const side of sides){
      const {arm,restingEdge}=pose.hands[side];
      const {angles,projection}=arm.solution;
      const spread=body.bodyType==='girl';
      expect(angles.abduction).toBeGreaterThanOrEqual(spread?25:15);
      expect(angles.abduction).toBeLessThanOrEqual(spread?27:17);
      const {wx,wy}=arm.solution;
      const angle=Math.atan2(Math.abs(wx)*(profile?.widthScale??1),wy*(profile?.heightScale??1))*180/Math.PI;
      if(facing==='up'||facing==='down'){
        expect(angle).toBeGreaterThan(spread?24:9);
        expect(angle).toBeLessThan(spread?29:12);
        expect(Math.abs(arm.wrist.x-160)).toBeGreaterThan(spread?61:47);
        expect(Math.abs(arm.wrist.x-160)).toBeLessThan(spread?65:48);
        expect(restingEdge).toBe(facing==='up'?'little':'thumb');
        if(spread){
          const visible=facing==='down'?projection.back:projection.palm;
          expect(visible).toBeGreaterThan(.63);
          expect(visible).toBeLessThan(.74);
          expect(projection.width).toBeGreaterThan(.8);
        }else expect(Math.abs(projection.face)).toBeLessThan(.08);
      }else{
        expect(angle).toBeLessThan(3);
        const visible=side===facing?projection.back:projection.palm;
        expect(visible).toBeGreaterThan(spread ? .46 : .95);
        if(spread) expect(visible).toBeLessThan(.56);
      }
    }
    for(const skin of ['cream','peach','cocoa','honey'])for(const dress of ['shirt_blue',DEFAULT_OUTFIT.dress,'dress_aurora']){
      const svg=renderCharacterSVG({appearance:{bodyType:body.bodyType,skin,eyes:'violet'},outfit:{...DEFAULT_OUTFIT,dress}},content,
        {facing,bodyProfile:'bodyProfile' in body?body.bodyProfile:undefined});
      expect(svg.match(/data-joint="wrist"/g)).toHaveLength(2);
      expect(svg).not.toMatch(/NaN|Infinity/);
    }
  }
});
it('U56-A03/A07 continuous three-dimensional cycle and open wrist across every profile',()=>{
  for(const body of bodies) for(const facing of dirs) for(const spec of Object.values(GAIT_SPECS)){
    const {hands}=resolveLimbPose({...body,facing,pose:'stand'});
    for(const side of sides){
      const {arm}=hands[side],{shoulder,elbow,wrist}=arm;
      const index=hands[side].slot==='near'||hands[side].slot==='canvasLeft'?0:1;
      const r={body:body.bodyType,facing,sx:shoulder.x,sy:shoulder.y,ex:elbow.x,ey:elbow.y,wx:wrist.x,wy:wrist.y,inward:index===0?1 as const:-1 as const};
      const view=facing==='up'?'back':facing==='down'?'front':'side';
      const start=armPoseOf(r,spec,1,view,1e-5,1,1,1,.84,undefined,hands[side].angle);
      expect(Math.hypot(start.wx-wrist.x,start.wy-wrist.y)).toBeLessThan(.003);
      expect(Math.abs(start.turn)).toBeLessThan(.01);
      expect(start.projection.face).toBeCloseTo(arm.solution.projection.face, 4);
      const cycle=Array.from({length:33},(_,i)=>{
        const d=(lag:number)=>armDriveOf(spec,i/32+.54+spec.contactAt/2+index*.5-lag,index);
        return armPoseOf(r,spec,d(0),view,1,1,1,d(.06),d(.09)).solution;
      });
      for(const [i,s] of cycle.entries()){
        const {elbow:e,wrist:w,palmNormal:n,fingerAxis:f,thumbAxis:t}=s;
        const [u,v]=BONES[body.bodyType];
        if(Math.abs(Math.hypot(e.x,e.y,e.z)-u)>.01||Math.abs(Math.hypot(w.x-e.x,w.y-e.y,w.z-e.z)-v)>.01)throw Error('bone stretch');
        if(Math.abs(n.x*t.x+n.y*t.y+n.z*t.z)+Math.abs(n.x*f.x+n.y*f.y+n.z*f.z)>1e-5)throw Error('non-orthogonal palm');
        if(i&&Math.abs(cycle[i-1].angles.twist-s.angles.twist)>20)throw Error('axial flip');
        const paths=handPaths(s.projection,6.5,1);
        if(/[Zz]|NaN/.test(paths[0])||!paths[0].endsWith('6.5 0'))throw Error('closed wrist');
      }
      expect(cycle[32].angles.twist).toBeCloseTo(cycle[0].angles.twist,6);
      expect(cycle[32].projection.angle).toBeCloseTo(cycle[0].projection.angle,6);
      if(facing==='down'&&spec===GAIT_SPECS.run){
        expect(cycle[0].projection.back).toBeLessThanOrEqual(.25);
        expect(cycle[16].projection.back).toBeGreaterThanOrEqual(.75);
        expect(cycle[16].projection.width).toBeGreaterThan(cycle[0].projection.width);
        expect(cycle[16].angles.twist).toBeGreaterThan(35);
      }
    }
  }
});
it('U56-A04 controller blends gait changes, stops at rest, releases the same hand on cancel',()=>{
  for(const dt of [16,33,100]){
    const actor=new ActorMotionController();
    const input={key:'hero',kind:'human_shoe',x:0,y:0,surface:'home_wood',visible:true,moving:true} as const;
    let now=0;
    actor.advance(input,now);
    for(const gait of ['walk','run','skip','walk'] as const){
      for(let ms=0;ms<300;){
        const step=Math.min(dt,300-ms);
        ms+=step;now+=step;
        actor.advance({...input,x:now/10,gait,dragHand:'left'},now);
        expect(actor.state.dragHand).toBe('left');
        if(ms>=140)expect(actor.state.transition).toBe(1);
      }
    }
    const phase=actor.state.phase;
    actor.advance({...input,x:now/10,moving:false},now+200);
    expect(actor.state).toMatchObject({phase,blend:0,pull:0});
    expect(actor.state.dragHand).toBeUndefined();
  }
});
it('U56-A05 real inventory and every prop use the anatomical hand',()=>{
  for(const facing of dirs){
    for(const id of [...Object.keys(WEARABLE_HANDHELD_MAP),'umbrella_basic','umbrella_folded'])for(const side of sides){
      const equippedBags=side==='left'?{leftHandheldId:id}:{rightHandheldId:id};
      const svg=renderCharacterSVG({outfit:DEFAULT_OUTFIT},content,{facing,equippedBags,gesture:'hug_teddy'});
      expect(svg.split('data-handheld-id="'+id+'"')[1]?.split('>')[0]).toContain('data-hand="'+side+'"');
      expect(svg).not.toContain('data-hug-teddy');
      expect(svg.match(/class="layer-hand"/g)).toHaveLength(2);
    }
    const props:Record<CharacterProp,GripId>={none:'relaxed',microphone:'grip',basket:'handle',cart:'push',trolley:'push',tray:'support',box:'support'};
    for(const prop of Object.keys(props) as CharacterProp[]){
      const hands=resolveLimbPose({bodyType:'girl',pose:'stand',facing,prop}).hands;
      expect(hands.right.arm.intent.grip).toBe(props[prop]);
      expect(hands.left.arm.intent.grip).toBe(prop==='basket'||prop==='microphone'?'relaxed':props[prop]);
    }
  }
});
it('U56-A06 exhaustive gesture, posture and pose mapping, including view-dependent visibility',()=>{
  const gestures:Record<ActorGesture,[GripId,GripId]>={
    none:['relaxed','relaxed'],cover_eyes:['open','open'],hug_teddy:['support','support'],give_toy:['support','support'],
    wave:['open','relaxed'],scoop:['relaxed','grip'],taste:['relaxed','grip'],water:['relaxed','grip'],
    hold_box:['support','support'],pat:['open','relaxed'],brush:['grip','relaxed'],laser_point:['grip','relaxed'],point:['point','relaxed'],
    scan:['relaxed','grip'],bath_scrub:['open','open'],offer_cash:['relaxed','pinch'],tap_card:['relaxed','pinch'],steer:['steering','steering']
  };
  const poses:Record<Pose,GripId>={stand:'relaxed',jump:'open',wave:'open',twirl:'open',sit:'relaxed'};
  const postures:Record<ActorPosture,Pose>={free:'stand',approaching:'stand',acting:'stand',seated:'sit',lying:'stand',bathing:'sit',exiting:'stand'};
  for(const facing of dirs){
    for(const gesture of Object.keys(gestures) as ActorGesture[]){
      const hands=resolveLimbPose({bodyType:'girl',pose:'stand',facing,gesture}).hands;
      expect(sides.map(side=>hands[side].arm.intent.grip)).toEqual(gestures[gesture]);
      if(gesture==='cover_eyes')expect(hands.left.arm.solution.palmNormal.z).toBeLessThan(-.5);
      const svg=renderCharacterSVG({outfit:DEFAULT_OUTFIT},content,{facing,gesture});
      expect(svg.match(/class="layer-hand"/g)).toHaveLength(2);
    }
    for(const pose of [...Object.values(postures),...Object.keys(poses) as Pose[]]){
      const hands=resolveLimbPose({bodyType:'girl',pose,facing}).hands;
      expect(hands.left.arm.intent.grip).toBe(poses[pose]);
      if(pose==='wave')expect(hands.left.arm.solution.palmNormal.z).toBeGreaterThan(.75);
    }
  }
});
