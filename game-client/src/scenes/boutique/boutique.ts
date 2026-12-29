import type { Game } from '../../game';
import type { Pose } from '../../core/types';
import { makeId } from '../../core/rng';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { observeObject } from '../../ui/scene/interaction/observeObject';
import { residentQuestActions } from '../../ui/scene/interaction/residentQuestActions';
import { SeatSessionController } from '../../core/interaction/seats';
import { rackItems } from '../../core/interaction/tryOn';
import { HOME_INDOOR_PROFILE as profile } from '../../core/scene/actor/indoorActorProfile';
import { BOUTIQUE_STAFF } from '../../core/scene/actor/npcSchedules';
import {
  BOUTIQUE_ANCHORS as anchors, BOUTIQUE_MAP_ID as venue, BOUTIQUE_BOUNDS as bounds, BOUTIQUE_DOORS,
  BOUTIQUE_PARTITIONS, BOUTIQUE_STATIONS, BOUTIQUE_ZONES as zones, BOUTIQUE_ARRIVAL, BOUTIQUE_PORTAL,
  BOUTIQUE_BY_ID, BOUTIQUE_MANIFEST, buildBoutiqueEntityNav, type BoutiqueStation,
} from '../../core/scene/boutique/boutiqueMap';
import { boutiqueWindowLooks } from '../../core/scene/boutique/windowLooks';
import { worldClock } from '../../core/scene/clock/worldClock';
import { DynamicDoorController } from '../../core/scene/interaction/dynamicDoors';
import { consumePortalArrival, portalReturnTargetOf, preparePortalTransition } from '../../core/scene/mapRegistry';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../core/scene/movement/actorFootprints';
import { PetFollower, PlayerWalker } from '../../core/scene/movement/actorMovement';
import { humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { moveSession } from '../../core/scene/movement/movementIntent';
import { setPortalReturnTarget } from '../../core/scene/navigation/portalReturn';
import { registerSceneVenue } from '../../core/service/fourVenuesAdapter';
import { ServiceRegistry } from '../../core/service/serviceRuntime';
import { FASHION_POSTS } from '../../core/service/fashionPosts';
import { createFashionSettlementAdapter, fashionSession } from '../../core/service/venues/boutique';
import { boutiqueRoomSvg, boutiqueStationSvg, fashionWindowPeople, sampleHangerSvg } from '../../renderers/boutique/boutiqueScene';
import { economyGateway } from '../../storage/economyGateway';
import { h, mount, svgGroup, svgNode } from '../../ui/dom';
import { hasOpenModal, motionOn, toast } from '../../ui/feedback';
import { LandscapeViewportController } from '../../ui/interaction/landscapeViewport';
import { focusZoneCamera2D, zoneForCamera2D } from '../../ui/interaction/sceneCamera';
import { actorPoseSnapshot, SceneNpcLayer } from '../../ui/scene/actor/npcProjection';
import { bindPetCompanionView } from '../../ui/scene/actor/petCompanionView';
import {
  actorSubparts, createHumanActorNode, createPetActorNode, humanActorArtKey, updateHumanArt, updatePetArt, type HumanActorArt,
} from '../../ui/scene/actor/worldActorNode';
import { registerVenueNpcCollision, unregisterVenueNpcCollision, worldNpcs } from '../../ui/scene/actor/worldNpcs';
import { groundTap, GroundTapRecognizer } from '../../ui/scene/interaction/groundTap';
import { bindIndoorControls, indoorGroundTap } from '../../ui/scene/interaction/indoorControls';
import { EntityInteractionPanel, type ObjectMenuAction } from '../../ui/scene/interaction/objectActionMenu';
import { bindSlidingDoorLeaves } from '../../ui/scene/interaction/slidingDoorView';
import { spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { FootprintLayer } from '../../ui/scene/movement/footprintLayer';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { MirrorLayer } from '../../ui/scene/rendering/mirrorLayer';
import { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import { SceneRuntime } from '../../ui/scene/sceneRuntime';
import { registerSceneStatusSource } from '../../ui/scene/sceneStatusSlot';
import { createSceneServiceHost } from '../../ui/scene/service/serviceRuntime';
import { registerShopVisit } from '../../ui/scene/service/shopVisit';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { SceneScope } from '../../ui/scope';
import type { Scene } from '../../ui/shell';
import { needsPickup, openCheckout, openMaterials, openPickup } from '../../activities/boutique/checkout';
import { openDesignStudio } from '../../activities/boutique/designStudio';
import { openFitting } from '../../activities/boutique/fitting';
import { openMakeupMirror } from '../../activities/boutique/makeupMirror';
import { openPhoto } from '../../activities/boutique/photo';
import { openRack } from '../../activities/boutique/rack';
import { createShopping } from '../../activities/boutique/shopping';
import { mountShow, openMemory, openShow, openWish } from '../../activities/boutique/show';
import { handleWorkStation, mountWork, openWork } from '../../activities/boutique/work';
import { stockRail } from './stock';
import { fittingRooms } from './rooms';
import { registerHudExitInterceptor } from '../../ui/shell';
import { boutiqueGuests } from './guests';
import type { BoutiqueContext } from './context';
import '../../styles/boutique/house.css';

const stationSelector='[data-boutique-station],[data-boutique-part]';
const tapSelector=stationSelector+', [data-npc]';
const owner = (id:string) => ({kind:'station' as const,id,sceneId:venue});

export function boutiqueScene(game:Game):Scene {
  let current:SceneScope|undefined;
  return {
    mount(root) {
      current?.dispose();
      const scope=current=new SceneScope();
      const characterId=game.s.profile.characterId;
      const active=()=>scope.active && game.hasProfile && game.s.profile.characterId===characterId;
      const stage=h('div',{class:'scene-immersive immersive-scene-root boutique-scene','data-map-id':venue});
      const svg=svgNode(boutiqueRoomSvg());
      stage.append(svg); mount(root,stage);
      const runtime=new SceneRuntime({sceneId:venue,sessionId:makeId('btq'),scope,cameraBounds:bounds});
      const renderer=new SceneRenderer({svg,diagnostics:runtime.diagnostics});
      runtime.attachRenderer(renderer); scope.own(()=>renderer.dispose());
      const panel=new EntityInteractionPanel(scope);
      stage.append(panel.el); scope.own(()=>panel.close());
      const voice=new SceneVoiceQueue(game,scope);
      const taps=new GroundTapRecognizer();
      const resize=()=>runtime.setViewport(stage.clientWidth||1180,stage.clientHeight||820);
      const viewport=new LandscapeViewportController({scope,onChange:()=>{panel.close(); resize();}});
      resize();
      let preferred:string|null='window', station='door', locks=0, cameraLocks=0;
      let parked=false, seatedPet=false, pose:Pose|undefined;
      let previewGaitKind:'walk'|'run'|null=null, previewGaitPhase=0, worldCoverLocks=0;
      const nav=new SceneZoneNavigation({scope,zones,mode:'corners',initialZoneId:'window',
        ariaLabel:'Fashion House areas / 时尚馆分区',
        onNavigate:z=>{
          if (cameraLocks) return;
          game.audio.click(); panel.close(); taps.clear(); preferred=z.id;
          const point=focusZoneCamera2D(z,runtime.camera.metrics);
          runtime.setCameraTarget2D(point.x,point.y,!motionOn());
        },
        onCancelNavSpeech:()=>voice.clearPending(), onSpeakZone:z=>game.speakSpeech('boutique-zones-'+z.id),
      });
      stage.append(nav.el);
      panel.onLayoutChange(layout=>nav.setOccludedSides(layout?.occludedSides??null));
      runtime.setCameraTarget2D(0,0,true);

      const services=new ServiceRegistry();
      registerSceneVenue(services,venue,createFashionSettlementAdapter((command,commandId)=>
        economyGateway.submit(game,command,{commandId})));
      const host=createSceneServiceHost({venueId:venue,scope,registry:services,actorId:characterId});
      registerShopVisit(game,scope,venue,{serviceHost:host});
      const session=fashionSession(host);
      const notifications = new Set<()=>void>();
      const shop=createShopping(game, refresh);
      scope.own(shop.dispose);
      scope.own(registerSceneStatusSource({
        getStatus:()=>session.job?{icon:'🧵',...FASHION_POSTS[session.job.role],
          progress:{done:session.job.sequence,total:session.job.steps.length}}:({icon:'🛍️',en:'Fashion House',zh:'星光时尚馆',
          detailEn:`${shop.basket.size} in bag · ${shop.trial.rail.length} to try`,
          detailZh:`购物 ${shop.basket.size} 件 · 试穿 ${shop.trial.rail.length} 件`}),
        subscribe:fn=>{notifications.add(fn); return ()=>notifications.delete(fn);},
      }));
      for (const def of BOUTIQUE_MANIFEST.defs) runtime.geometry.registerDefinition(def);
      runtime.geometry.registerEntities(BOUTIQUE_MANIFEST.instances);
      const registry=runtime.geometry.registry;
      let navGrid=buildBoutiqueEntityNav(registry).inflated;
      registerVenueNpcCollision(venue,registry,navGrid);
      scope.own(()=>unregisterVenueNpcCollision(venue));
      const door=new DynamicDoorController(BOUTIQUE_DOORS,registry);
      const partitions=new DynamicDoorController(BOUTIQUE_PARTITIONS,registry);
      scope.own(()=>{door.dispose(); partitions.dispose();});
      const doorViews=new Map<string,(ratio:number)=>void>();
      const roomLights=new Map<string,SVGElement>();
      const looks=boutiqueWindowLooks(game.s,game.content);
      function insertFixture(p:BoutiqueStation,front=false) {
        const items=rackItems(game.content.raw.items.items,p);
        const choices=items.filter((item,i)=>!i||!item.geometryId||item.geometryId!==items[i-1].geometryId);
        const fragment=boutiqueStationSvg(p, p.id==='gown2'?choices.slice(3):choices, game.content,looks,front);
        const root=svgGroup(fragment,front?{'data-boutique-part':p.id,'aria-hidden':'true'}:{
          'data-boutique-station':p.id,tabindex:'0',role:'button','aria-label':p.en+' '+p.zh,
        });
        if (!front) {
          const hit=document.createElementNS('http://www.w3.org/2000/svg','rect');
          hit.setAttribute('width',String(p.w));hit.setAttribute('height',String(p.h));
          hit.setAttribute('fill','transparent'); hit.setAttribute('pointer-events','all');
          root.prepend(hit);
        }
        root.querySelectorAll<SVGGElement>('[data-sliding-door]').forEach(node=>{
          doorViews.set(p.id,bindSlidingDoorLeaves(node,scope));
        });
        const light=root.querySelector<SVGElement>('[data-fitting-light]');
        if (light) roomLights.set(p.id,light);
        const backdrop=p.kind==='mat'||p.kind==='runway'||p.kind==='stock';
        const id='boutique:'+p.id+(front?':front':'');
        renderer.add({id,assetId:'boutique.'+p.id,layer:backdrop?'static-objects':'y-sorted',x:p.x,y:p.y,
          sortY:p.y+(p.kind==='fitting'&&!front?8:p.h),visible:true,
          bounds:{offsetX:-12,offsetY:-88,width:p.w+24,height:p.h+110}}, {root});
      }
      for (const p of BOUTIQUE_STATIONS) {
        insertFixture(p);
        if (p.kind==='fitting') {
          insertFixture(p,true);
          partitions.setOpenness(p.id,1);
          doorViews.get(p.id)?.(1);
        }
      }
      runtime.requestFlush();
      const mirrors=new MirrorLayer();
      mirrors.mount(svg);
      const footprints=new FootprintLayer(svg.querySelector('[data-layer="ground-fx"]'));
      scope.own(()=>footprints.clear());
      const arrival=consumePortalArrival(characterId,venue)??BOUTIQUE_ARRIVAL;
      const walker=new PlayerWalker(arrival.point,{grid:navGrid,session:moveSession,hooks:{
        onUnreachable:()=>toast('Try a clear path · 换个位置再试试','gentle'),
        onWalkStart:p=>spawnTapRipple(renderer,p,(ms,fn)=>void scope.after(ms,fn)),
        onRunStart:p=>spawnTapRipple(renderer,p,(ms,fn)=>void scope.after(ms,fn),true),
      }});
      walker.setFacingDir(arrival.facing);
      walker.setCollisionContext({registry,mapId:venue,footprint:PLAYER_FOOTPRINT,actorId:'player'});
      const pet=new PetFollower(arrival.petPoint,{grid:navGrid,species:game.s.pet.kind});
      pet.setCollisionContext({registry,mapId:venue,footprint:PET_FOOTPRINT,actorId:'pet:follower'});
      scope.own(()=>{pet.setCollisionContext(undefined); walker.setCollisionContext(undefined);});
      const interaction=new InteractionLifecycle({actions:runtime.actions,occupancy:runtime.occupancy,
        voice:voice.interactionPort(),walk:req=>req.stand ? walker.walkToPoint(req.stand,req.faceX??req.stand.x,req.onArrive,
          {alternates:req.alternates,arrivalFacing:'look_at',onCancel:req.onCancel,onUnreachable:req.onUnreachable}) : 'unreachable'});
      const seats=new SeatSessionController({actorId:'player',interaction,occupancy:runtime.occupancy,geometry:registry,mapId:venue,
        grid:()=>navGrid,isCurrent:active,actor:{
          get pos(){return walker.pos;},
          applySeated:s=>walker.setPose(s.x,s.y,s.facing,{lock:true}),
          applyStanding:(pt,dir)=>walker.setPose(pt.x,pt.y,dir,{lock:false}),
        },onBusy:()=>toast('Seat taken · 座位有人啦','gentle')});
      scope.own(()=>seats.dispose());

      const playerArt=():HumanActorArt=>({
        look:pose||previewGaitKind?shop.trial.look:game.s.profile,seated:!previewGaitKind&&(!!seats.active||pose==='sit'),
        bodyPose:pose??undefined,
        gesture:undefined,equippedBags:pose||previewGaitKind?shop.previewEquipment():shop.carried(),
        handItems:pose||previewGaitKind||seats.active?undefined:shop.hanger,
      });
      const player=createHumanActorNode(game.content,playerArt(),{content:game.content,cls:'room-character boutique-player',
        attrs:{'data-entity':'player'},assetKey:'boutique.player',profile});
      player.root.style.pointerEvents='none';
      const petNode=createPetActorNode(game.content,{kind:game.s.pet.kind,accessory:game.s.pet.accessory,color:game.s.pet.color},
        {content:game.content,cls:'room-pet',attrs:{'data-entity':'pet'},assetKey:'boutique.pet',profile});
      petNode.root.style.pointerEvents='none';
      const paintPet=bindPetCompanionView(petNode,pet,motionOn);
      const syncPet=()=>updatePetArt(renderer,'pet',game.content,{
        kind:game.s.pet.kind,color:game.s.pet.color,
        accessory:pose?shop.trial.petAccessory:game.s.pet.accessory,
      });
      let artKey=player.appearanceKey;
      // A culled actor may receive a new drawing only on re-entry. Bind once per committed drawing.
      const boundHangers=new WeakSet<Element>();
      function bindHanger(actorId:string,itemId?:string) {
        if (!itemId) return;
        const art=renderer.getArtNode(actorId), drawing=art?.firstElementChild;
        if (!art || !drawing || boundHangers.has(drawing)) return;
        const item=game.content.item(itemId);
        if (!item) return;
        for (const socket of art.querySelectorAll<SVGGElement>('[data-slot-item]')) {
          if (socket.dataset.slotItem!==encodeURIComponent(item.id)) continue;
          socket.replaceChildren(svgGroup(sampleHangerSvg(item)));
          boundHangers.add(drawing);
        }
      }
      let twirlStart=0, visibleMs=0;
      renderer.addActor(actorPoseSnapshot({id:'player',...walker.pos,walking:false,facing:walker.facingDir,scale:profile.human.scale}),
        {assetId:'boutique.player',subparts:actorSubparts(player),neverCull:true});
      renderer.addActor(actorPoseSnapshot({id:'pet',kind:'pet',...arrival.petPoint,walking:false,facing:'down',scale:profile.pet.scale}),
        {assetId:'boutique.pet',subparts:actorSubparts(petNode)});
      const isVisible=(x:number,y:number)=>runtime.isWorldPointOnScreen(x,64,y);
      worldNpcs.prewarm(Object.values(BOUTIQUE_STAFF).map(staff=>staff.id));
      const npcLayer=new SceneNpcLayer({actorProfile:profile,renderer,mapId:venue,content:game.content,diagnostics:runtime.diagnostics,
        playerPos:()=>walker.pos,playerRoute:()=>walker.motion.path,footsteps:{layer:()=>footprints,visible:isVisible},
        resolveResidentLook:(id,now)=>guests.fittings.appearance(id,now),
        idleFacingFor:id=>guests.fittings.facing(id),
        handItemsFor:id=>guests.fittings.hanger(id),
        attrsFor:id=>guests.fittings.attrs(id),
        onTap:id=>{
          if (locks || !active()) return;
          const manager=id===BOUTIQUE_STAFF.manager.id;
          if (manager) {
            const work=()=>approach('checkout',()=>openWork(ctx));
            if (!residentQuestActions(game,venue,id,{runtime,renderer}).length) return work();
            seats.standUp();
            npcLayer.approach(id,{
              walkTo:(at,onArrive,onCancel)=>walker.walkToPoint(at,at.x,onArrive,{onCancel}),
              onArrive:live=>{
                if (!active() || locks || hasOpenModal() || Math.hypot(live.x-walker.pos.x,live.y-walker.pos.y)>76) return;
                panel.activate({targetId:id,worldX:live.x,worldY:live.y,titleEn:live.nameEn,titleZh:live.nameZh,icon:'💬',
                  languageMode:game.s.settings.languageMode,actions:[
                    ...residentQuestActions(game,venue,id,{runtime,renderer}),
                    {id:'work',icon:'🧵',en:'Work',zh:'开始打工',onClick:work},
                  ]},runtime.panelProjection({worldX:live.x,worldY:live.y,targetW:76,targetH:124,
                    actor:walker.pos,compact:viewport.current.compact,rotationDeg:viewport.current.rotationDeg}));
              },
              onUnreachable:()=>toast('Come a little closer · 靠近一点再打招呼吧','gentle'),
            });
          }
          else if (id===BOUTIQUE_STAFF.tailor.id) activate(BOUTIQUE_BY_ID.get('fabric')!);
          else {
            const npc=npcLayer.viewOf(id);
            if (npc) toast(`Hello, ${npc.nameEn}! · ${npc.nameZh}，你好！`,'gentle');
          }
        }});
      scope.own(()=>npcLayer.dispose());
      const rooms=fittingRooms(scope,runtime.occupancy,partition,(id,busy)=>{
        roomLights.get(id)?.setAttribute('data-fitting-light',busy?'busy':'free');
      });
      const guests=boutiqueGuests(scope,runtime,npcLayer,svg,rooms,game,()=>renderer.getPixiWorld());

      function refresh() {
        if (!active()) return;
        shop.synchronize();
        syncPet();
        const display=svg.querySelector('[data-boutique-total]');
        if (display) display.textContent=String(shop.basket.total);
        const window=svg.querySelector('[data-window-looks]');
        const next=boutiqueWindowLooks(game.s,game.content);
        if (window && JSON.stringify(looks)!==JSON.stringify(next)) {
          looks.splice(0,looks.length,...next);
          window.replaceChildren(svgGroup(fashionWindowPeople(game.content,looks)));
        }
        for (const fn of notifications) fn();
      }
      function closeup(options?:{allowCamera?:boolean}) {
        panel.close(); taps.clear();
        locks++;
        if (!options?.allowCamera && ++cameraLocks===1) nav.setOverlayHidden(true);
        let closed=false;
        return ()=>{
          if (closed) return;
          closed=true;
          if (!options?.allowCamera && --cameraLocks===0) nav.setOverlayHidden(false);
          if (--locks===0) {
            if (seatedPet) { seats.standUp(); seatedPet=false; }
            refresh();
          }
        };
      }
      function walk(id:string):Promise<boolean> {
        const stand=anchors[id];
        if (!stand || !active()) return Promise.resolve(false);
        seats.standUp();
        return new Promise(resolve=>{
          interaction.run({actorId:'player',target:owner(id),actionId:'approach',stand,isCurrent:active,
            perform:()=>{station=id; stage.dataset.boutiqueAt=station; return true;},
            onSettled:r=>resolve(r.status==='committed'&&active())});
        });
      }
      const stock=stockRail(runtime,renderer,scope,()=>{
        navGrid=buildBoutiqueEntityNav(registry).inflated;
        walker.setGrid(navGrid);
        pet.setGrid(buildBoutiqueEntityNav(registry,PET_FOOTPRINT).inflated);
        registerVenueNpcCollision(venue,registry,navGrid);
      });
      async function moveStockCart(out:boolean) {
        if (!active() || (out && session.job?.role!=='boutique_stock')) return false;
        const unlock=closeup();
        try {
          if (!await walk('stockLoader')) return false;
          partition('stock',1);
          if (!await stock.move(out) || !active()) return false;
          if (out && !await walk('stockPick')) return false;
          const back=await walk('stock');
          if (back) partition('stock',0);
          return back;
        } finally {unlock();}
      }
      const ctx:BoutiqueContext={game,runtime,scope,stage,host,stars:new Set(),get station(){return station;},
        preview:()=>shop.trial.look,setPreview:look=>shop.trial.replace(look),...guests,
        previewGear:()=>({equipment:shop.previewEquipment(),petAccessory:shop.trial.petAccessory,trial:shop.trial.missing.length>0}),
        moveStockCart,
        addItem:shop.addItem,addMaterial:shop.addMaterial,walk,closeup,active,refresh,
        parkPet:value=>{ parked=value; },
        pose:value=>{pose=value;if(value)previewGaitKind=null;syncPet();twirlStart=visibleMs;if (value && !walker.walking) walker.setFacingDir('down');},
        getPixiWorld:()=>renderer.getPixiWorld(),
        setWorldCovered:covered=>{ worldCoverLocks=Math.max(0,worldCoverLocks+(covered?1:-1)); renderer.setPresentationActive(worldCoverLocks===0); if(worldCoverLocks===0) renderer.flush(); },
        previewGait:kind=>{previewGaitKind=kind;if(kind){pose=undefined;}}, 
      };
      function sit(id:string,then?:()=>void) {
        const p=BOUTIQUE_BY_ID.get(id)!;
        seats.sit({id,instanceId:'boutique:'+id,stationId:id,owner:owner(id),noun:{en:p.en,zh:p.zh}},
          {id:'sit',onSeated:()=>{
            if (!active()) return;
            station=id;
            if (then) { seatedPet=true; then(); }
          }});
      }
      function partition(id:string,openness:number) {
        partitions.setOpenness(id,openness);
        doorViews.get(id)?.(openness);
      }
      async function fitting(p:BoutiqueStation) {
        const booking=rooms.book(p,'player',true);
        if (!booking) { toast('All three rooms are busy · 三间都有人，稍等一下','gentle'); return; }
        const {room,inside,move}=booking;
        const release=()=>{booking.release();seatedPet=false;};
        seatedPet=true;
        if (!await walk(inside) || !booking.occupy()) { release(); return; }
        station=room.id;
        walker.setFacingDir('down');
        openFitting(ctx,shop,{room,move,release:()=>{
          release();
          if (active()) void walk(room.id);
        }});
      }
      async function leave() {
        if (!await walk('threshold')) return;
        const target=portalReturnTargetOf(venue,BOUTIQUE_PORTAL.id);
        if (!target || !preparePortalTransition(characterId,venue,BOUTIQUE_PORTAL.id)) return;
        game.speakActionSpeech('boutique-actions-exit-1'); setPortalReturnTarget(target);
        game.goScene('town',{preserveVoice:true});
      }
      function approach(id:string,run:()=>void) {
        void walk(id).then(ok=>{ if (ok && !locks && active() && !handleWorkStation(ctx)) run(); });
      }
      function activate(p:BoutiqueStation) {
        if (!active() || locks || hasOpenModal()) return;
        const actions:ObjectMenuAction[]=[];
        const action=(icon:string,en:string,zh:string,run:()=>void,at=p.id)=>
          actions.push({id:p.id+'-'+actions.length,icon,en,zh,onClick:()=>approach(at,run)});
        const useRack=()=>openRack(ctx,shop,p,item=>{
          if (item.slot==='shoes') sit('bench',()=>openFitting(ctx,shop,{item}));
          else openFitting(ctx,shop,{item});
        });
        switch(p.kind) {
          case 'door': action('🚪','Leave','返回小镇',()=>void leave()); break;
          case 'window':
            action('👗','Today’s look','看搭配',()=>openFitting(ctx,shop,{window:true}));
            action('🎴','Memory','搭配记忆',()=>openMemory(ctx));
            action('💌','Style wish','英语心愿',()=>openWish(ctx));
            action('🎀','Look at the bow','看蝴蝶结',()=>observeObject(game,voice,'ribbon',
              (en,zh)=>toast(en+' · '+zh,'info'),venue)); break;
          case 'checkout':
            action('🛍️','Pay','结账',()=>openCheckout(ctx,shop));
            if (needsPickup(ctx)) action('🧺','Pick up','取材料',()=>openPickup(ctx));
            action('🧵','Work','开始打工',()=>openWork(ctx)); break;
          case 'bagStand':
            if (shop.hasRibbon) {
              action('🛍️','My bag','查看购物袋',()=>openCheckout(ctx,shop,true));
              action('🪝','Put back','挂回架子',shop.putRibbonBack);
            } else action('🛍️','Take bag','拿购物袋',shop.takeRibbon);
            break;
          case 'fitting': action('🎀','Try on','试穿',()=>void fitting(p)); break;
          case 'studio':
            action('🧵','Design','做衣服',()=>openDesignStudio(ctx));
            if (p.id==='fabric') action('🧶','Supplies','买材料',()=>openMaterials(ctx,shop));
            break;
          case 'makeup': case 'seat': {
            const id=p.kind==='makeup'?'stool':p.id;
            actions.push({id:'sit',icon:'🪑',en:p.en,zh:p.zh,onClick:()=>sit(id,
              id==='stool'?()=>openMakeupMirror(ctx):id==='bench'?()=>openFitting(ctx,shop,{shoes:true}):undefined)});
            break;
          }
          case 'camera': case 'photo': action('📷','Photo','拍照',()=>openPhoto(ctx)); break;
          case 'runway': action('🌟','Show','走秀',()=>openShow(ctx)); break;
          case 'stock': case 'chest': case 'cart':
            action('🧺','Stockroom','查看仓库',()=>toast('Ask Iris about work · 找艾莉姐姐接工作吧','gentle'),'stock'); break;
          case 'mat': action('🐾',parked?'Come along':'Rest here',parked?'继续跟随':'来休息',()=>ctx.parkPet(!parked)); break;
          default:
            if (p.id==='stockHooks') action('🪝','Hang clothes','挂衣服',
              ()=>toast('Ask Iris about work · 找艾莉姐姐接工作吧','gentle'));
            else action('👗','Browse','挑选',useRack);
        }
        panel.activate({targetId:p.id,worldX:p.x+p.w/2,worldY:p.y+p.h,titleEn:p.en,titleZh:p.zh,actions,languageMode:game.s.settings.languageMode,
          speakNounOnActivate:true,onListenNoun:()=>game.speakSpeech('boutique-objects-'+p.id.toLowerCase())},
          runtime.panelProjection({worldX:p.x+p.w/2,worldY:p.y+p.h,targetW:p.w,targetH:p.h,
            actor:walker.pos,compact:viewport.current.compact,rotationDeg:viewport.current.rotationDeg}));
      }
      function targetOf(target:EventTarget|null) {
        const el = target instanceof Element && target.closest<SVGGElement>(stationSelector);
        return el ? BOUTIQUE_BY_ID.get(el.dataset.boutiqueStation??el.dataset.boutiquePart??'') : undefined;
      }
      scope.listen(svg,'click',e=>{
        if (locks || !active() || hasOpenModal()) return;
        if (panel.isOpen) {panel.close();return;}
        const p=targetOf(e.target);
        if (p) {taps.clear(); activate(p); return;}
        const event=e as MouseEvent;
        const point=runtime.clientToWorld(svg,event,viewport.current.rotationDeg);
        if (!point) return;
        runtime.actions.cancelActor('player','cancel');
        seats.standUp();
        groundTap(walker,taps,indoorGroundTap(event,venue,viewport.current),
          extra=>walker.moveTo(point,extra),speakGait);
      });
      scope.listen(svg,'keydown',e=>{
        const event=e as KeyboardEvent;
        const p=targetOf(e.target);
        if (p && ['Enter',' '].includes(event.key)) { event.preventDefault(); activate(p); }
      });
      scope.own(registerHudExitInterceptor(()=>{
        if (!locks && !hasOpenModal()) activate(BOUTIQUE_BY_ID.get('door')!);
        else toast('Finish here first · 请先完成或退出当前活动','gentle');
        return true;
      }));
      bindIndoorControls({scope,runtime,stage:()=>cameraLocks?null:svg,rotation:()=>viewport.current.rotationDeg,allowYPan:true,
        stageHit:target=>panel.isOpen||hasOpenModal()?'backdrop':target.closest(tapSelector)?'fixed':'ground',
        stageTapTarget:(target,base)=>panel.isOpen?base:target.closest(tapSelector)??base,
        navigationTarget:target=>{
          // A workbench may lock camera panning while its own next-table button is still active.
          // Only opted-in controls share indoor release and duplicate-click suppression.
          const control=target.closest<HTMLButtonElement>('button[data-workbench-activate]:not(:disabled):not([data-grab])');
          if (control && stage.contains(control) && !hasOpenModal()) return control;
          return !cameraLocks?target.closest<HTMLButtonElement>('button[data-zone-nav-target][aria-hidden="false"]'):null;
        },
        onStageDrag:(_e,_svg,claim,started,delta)=>{
          if (started) { taps.clear(); panel.close(); }
          if (claim==='camera_pan') { preferred=null; runtime.panCameraByLogical(delta.x,delta.y); }
        }});
      scope.own(registerMapOverviewProvider(()=>({
        mapId:venue,titleEn:'Starry Fashion House',titleZh:'星光时尚馆',
        worldBounds:{minX:0,minY:0,maxX:bounds.worldMaxX,maxY:bounds.worldMaxY},
        playerPos:{...walker.pos,facing:walker.facingDir},
        cameraRect:{x:runtime.camera.x,y:runtime.camera.y,w:runtime.camera.metrics.viewW,h:runtime.camera.metrics.viewH},
        zones:zones.map(z=>({id:z.id,icon:z.icon,en:z.en,zh:z.zh,x:z.minX,y:z.minY!,w:z.maxX-z.minX,h:z.maxY!-z.minY!,
          color:'#f397af44'})),
        landmarks:BOUTIQUE_STATIONS.map(p=>({...p,icon:zones.find(z=>p.x>=z.minX&&p.x<z.maxX&&p.y>=z.minY!&&p.y<z.maxY!)?.icon??'✨',kind:p.kind==='door'?'door' as const:'fixture' as const})),
      })));
      runtime.onTick(dt=>{
        if (!active()) return;
        const now=performance.now();
        host.tick(dt,now);
        door.tick(dt,[{id:'player',position:walker.pos,path:walker.motion.path,speed:192,radius:11}]);
        doorViews.get('door')?.(door.openness('door'));
        walker.tick(dt);visibleMs+=dt;
        if(previewGaitKind)previewGaitPhase=(previewGaitPhase+dt/(previewGaitKind==='run'?420:640))%1;
        if (pose==='twirl' && !walker.walking && motionOn()) {
          const facings=['down','right','up','left'] as const;
          walker.setFacingDir(facings[Math.floor((visibleMs-twirlStart)/135)%4]);
        }
        const docked=parked||seatedPet;
        pet.tick(dt,walker.pos,walker.facing,docked?{target:anchors.cushion}:undefined); paintPet();
        const worldNow=worldClock.now();
        guests.advanceGuests(worldNow,dt);
        npcLayer.sync(worldNow,dt);
        for (const [id,visit] of guests.fittings.visits) {
          if (visit.step==='carry') bindHanger(id,visit.sample.id);
        }
        const art=playerArt();
        const key=humanActorArtKey(art,profile);
        if (key!==artKey) {
          artKey=key; mirrors.invalidate(); updateHumanArt(renderer,'player',game.content,art,key);
        }
        bindHanger('player',art.handItems?.left??art.handItems?.right);
        const sitting=!!seats.active;
        const petMoving=(pet.motion.frameTravel?.screen??0)>.01;
        footprints.track({key:'player',kind:humanFootprintKindOf(game.s.profile.outfit,game.content),...walker.pos,
          moving:walker.walking,attached:sitting,surface:'indoor_tile',gait:walker.gait,
          visible:isVisible(walker.pos.x,walker.pos.y),trace:walker.motion.trace},now);
        footprints.track({key:'pet',kind:game.s.pet.kind,x:pet.motion.x,y:pet.motion.y,moving:petMoving,attached:false,
          surface:'indoor_tile',gait:pet.motion.jogging?'run':'walk',actionAnim:pet.animation,
          visible:isVisible(pet.motion.x,pet.motion.y),trace:pet.motion.trace},now);
        mirrors.sync(game,{...walker.pos,facingDir:walker.facingDir},footprints.gaitOf('player'),
          undefined,undefined,false,false,guests.mirrorGuests(worldNow),pose||previewGaitKind?shop.trial.look:shop.trial.look);
        const previewGaitState=previewGaitKind?{kind:previewGaitKind,phase:previewGaitPhase,blend:1,elapsedMs:previewGaitPhase*640} as unknown as ReturnType<typeof footprints.gaitOf>:footprints.gaitOf('player');
        const playerSnap: ReturnType<typeof actorPoseSnapshot> & { staticPoseArt?: boolean } = {
          ...actorPoseSnapshot({id:'player',...walker.pos,facing:walker.facingDir,walking:previewGaitKind?true:walker.walking,
            jogging:previewGaitKind==='run'?true:walker.jogging,skipping:walker.skipping,poseLocked:sitting,sortY:seats.active?.sortY,
            gait:previewGaitState,trace:walker.motion.trace,scale:profile.human.scale}),
          staticPoseArt: Boolean(pose && pose !== 'stand') && !walker.walking && !previewGaitKind,
        };
        renderer.updateActor(playerSnap);
        renderer.updateActor(actorPoseSnapshot({id:'pet',kind:'pet',x:pet.motion.x,y:pet.motion.y,facing:pet.motion.facingDir,
          walking:petMoving,idleFacing:'down',jogging:pet.motion.jogging,trace:pet.motion.trace,scale:profile.pet.scale}));
      });
      runtime.onCommit(()=>{
        renderer.setCameraRect(runtime.getCameraViewRect(),true);
        nav.setCurrentZone(zoneForCamera2D(runtime.camera.x,runtime.camera.y,runtime.camera.metrics,zones,preferred));
        footprints.commit(performance.now());
      });
      scope.own(()=>runtime.dispose());
      mountShow(ctx); mountWork(ctx);
      runtime.enter();
    },
    unmount(){ current?.dispose(); current=undefined; },
  };
}
