import { bindPetCompanionView } from '../../ui/scene/actor/petCompanionView';
import { actorWorldBounds, outdoorActorArt } from '../../ui/scene/actor/worldActorNode';
import { createEquippedBagsView } from '../../ui/scene/actor/equippedBagsView';
import { treeCrownBox } from '../../core/scene/town/townProps';
import { TOWN_OBSERVATIONS } from '../../core/scene/town/townObservations';
import { chooseNearestEntityStand } from '../../core/interaction/sceneStands';
import { TownLifeController } from '../../ui/scene/town/townLifeController';
import { occludesProjection, type ProjectedOccluder } from '../../ui/scene/rendering/sceneDepth';
import '../../styles/town/street.css';
import { ROAD_CROSS_SECTION, TOWN_BUS_STOPS } from '../../core/scene/town/townLayout';
import { bindTownPicnic } from '../../activities/inventory/bagsPanel';
import { carriedHumanMeals, giftCarriedMeal, residentAcceptsMeal } from '../../activities/home/mealVisit';
import { enterKitchen, leaveKitchen } from '../../storage/kitchenGateway';
/**
 * 二维可行走的星语小镇（41 号 V3）。
 *
 * 场景只负责装配数据与处理业务，底层全部复用公共能力：
 * - SceneRuntime（唯一的帧循环与两阶段提交）+ SceneRenderer（稳定实体节点、增量 Y 排序、屏外裁剪）；
 * - 空间 / 道路 / 景观 / 建筑来自 townLayout / townRoadNetwork / townProps 的同一份数据，
 *   美术由 renderers/townGround / townFacades / townProps 画出；
 * - 主角移动用公共 PlayerWalker（与小屋同一套 108/184 速度、自动小跑、步态、到达与取消），
 *   宠物用公共 PetFollower（真实寻路，不穿障碍）；
 * - 居民由会话级 WorldNpcService 按现实时间投影（SceneNpcLayer），沿人行道 / 斑马线 / 广场走；
 * - 昼夜与路灯由 worldClock 的纯函数按当地分钟驱动，只在跨过边界时写 DOM；
 * - 公交（48 号）整块在 ui/scene/townBusController.ts：这里只创建车辆模拟、把站牌 / 车身的点击、主循环的 tick、
 *   灯光边界和公交公司门户接过去；人物在车上时不走路、不产脚印、不参与屏外指示和居民招呼。
 */
import type { Game } from '../../game';
import type { FacingDir, SceneId } from '../../core/types';
import { isPixelPassable, type Vec2 } from '../../core/home/roomNav';
import type { Scene } from '../../ui/shell';
import { openPuzzle } from '../../activities/education/puzzle';
import { availableActivity } from '../../activities/education/playPanel';
import { openSorting } from '../../activities/education/sorting';
import { featureUnlocked, storyDone } from '../../core/education/progress';
import { canStart } from '../../core/education/quests';
import { residentQuestOffers, residentTownLines } from '../../core/education/residentOffers';
import { residentQuestActions } from '../../ui/scene/interaction/residentQuestActions';
import { residentStoryBeat, residentStoryFacts, resolveResidentProfile } from '../../core/actor/residentProfile';
import { resolveEffectiveNpcLook } from '../../core/actor/humanLooks';
import { makeId } from '../../core/rng';
import { PetFollower, PlayerWalker, type WalkDispatchStatus, type WalkRequest } from '../../core/scene/movement/actorMovement';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../core/scene/movement/actorFootprints';
import { moveSession } from '../../core/scene/movement/movementIntent';
import {
  HOME_DOORS,
  HOME_UNITS,
  TOWN_BUILDINGS,
  TOWN_CAMERA_VIEW_H,
  TOWN_DEFAULT_SPAWN,
  TOWN_LEGACY_WORLD,
  TOWN_MAP_ID,
  TOWN_PARK_ANIMALS,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  TOWN_ZONES,
  buildingBaseY,
  buildTownNavGrid,
  homeUnitOf,
  homeUnitsOfBuilding,
  townEntityBuild,
  townProps,
  type HomeDoor,
  type HomeUnit,
  type TownBuildingDef,
  type TownParkAnimalDef,
  type TownPropDef,
} from '../../core/scene/town/townSceneDef';
import { entityAnchorPoint } from '../../core/scene/navigation/worldAnchors';
import { clearNpcCollision, registerNpcCollision } from '../../core/scene/actor/npcRuntime';
import { consumePortalArrival, MAP_REGISTRY_MAP, preparePortalTransition } from '../../core/scene/mapRegistry';
import { consumePortalReturnTarget, setPortalReturnTarget } from '../../core/scene/navigation/portalReturn';
import { computeOutdoorVisualState } from '../../core/scene/weather/outdoorVisual';
import { applyOutdoorStyleVars } from '../../ui/scene/weather/outdoorEnvironmentView';
import { computeLighting, lightingKey, localDaySeconds, worldClock } from '../../core/scene/clock/worldClock';
import { busUniformFor, busWork } from '../../core/scene/bus_company/busWork';
import { RESIDENT_IDS, worldNpcs } from '../../ui/scene/actor/worldNpcs';
import { displayNameOfItem, HOME_DISH_MAP } from '../../core/inventory/inventory';
import { buildingThumbSVG } from '../../renderers/town/buildings';
import { scopeIds, scopeRefs } from '../../renderers/uid';
import { townFacadeArt } from '../../renderers/town/townFacades';
import { boutiqueWindowLooks } from '../../core/scene/boutique/windowLooks';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { townGroundMarkup, townWeatherStyleVars } from '../../renderers/town/townGround';
import { busDepotGroundMarkup, busStopPadMarkup } from '../../renderers/bus_company/busArt';
import {
  renderTownPropInner,
  townLightLayerMarkup,
  townParkLightLayerMarkup,
  townPropBounds,
  townPropSymbols,
} from '../../renderers/town/townProps';
import { formatMinuteOfDay, isShopOpenAt, minutesUntilNextOpen, SHOP_IDS, type ShopId } from '../../../../shared/clock/worldSchedule';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { ACTIVITY_LABEL, GREET_REACH, HAIL_RANGE, HAIL_WAIT_MS, SceneNpcLayer, type NpcView } from '../../ui/scene/actor/npcProjection';
import { actorSubparts, updateHumanArt, createHumanActorNode, createPetActorNode, humanActorArtKey, type HumanActorArt, type WorldActorNode } from '../../ui/scene/actor/worldActorNode';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, motionOn, openModal, toast } from '../../ui/feedback';
import { LandscapeViewportController, clientDeltaToLogical } from '../../ui/interaction/landscapeViewport';
import { focusPointCamera2D, focusZoneCamera2D, zoneForCamera2D } from '../../ui/interaction/sceneCamera';
import { busyScenes, npcAvatar } from '../../ui/kit';
import { arbitratePointerGesture } from '../../ui/scene/interaction/gestureArbiter';
import { bindPointerReleases, isDirectPointer } from '../../ui/scene/interaction/pointerRelease';
import { EntityInteractionPanel, type ObjectMenuAction, type ObjectMenuConfig } from '../../ui/scene/interaction/objectActionMenu';
import { onResidentLocate } from '../../ui/scene/actor/residentLocate';
import { hasResidentDelivery } from '../../core/education/residentOffers';
import { KnockCooldown, residentDoorStatus, type ResidentDoorView } from '../../ui/scene/actor/residentStatus';
import { OffscreenPlayerIndicator } from '../../ui/scene/navigation/offscreenIndicator';
import { SceneRenderer, setAttrIfChanged } from '../../ui/scene/rendering/sceneRenderer';
import { BufferedSvgLayer } from '../../ui/scene/rendering/bufferedSvgLayer';
import { FootprintLayer } from '../../ui/scene/movement/footprintLayer';
import { groundTap, GroundTapRecognizer, pointerKind } from '../../ui/scene/interaction/groundTap';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { createDestRing, spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { FOOTPRINT_SNOW_THRESHOLD, humanFootprintKindOf, type FootprintSurface } from '../../core/scene/movement/footsteps';
import { buildTownRoadNetwork } from '../../core/scene/town/townRoadNetwork';
import { OBJECT_APPROACH_JOG_THRESHOLD, OccupancyManager, occupancySlotKey, type EntityStandPoint } from '../../core/scene/navigation/spatialAnchors';
import { canOccupy, sweepQueryBounds } from '../../core/scene/navigation/collision';
import type { SceneEntityRef } from '../../core/scene/contracts';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { SeatSessionController, type SeatSpec } from '../../core/interaction/seats';
import { isPointInTownPond, townAnimalShelters, townBenchLayout } from '../../core/scene/town/townProps';
import { createTownAnimalState, stepTownAnimal, type TownAnimalState } from '../../core/scene/town/townAnimalShelter';
import { weatherFxPlan } from '../../core/scene/weather/weatherFx';
import { weatherKindOf } from '../../core/scene/weather/weatherWords';
import { isWeatherWelcoming, surfaceVisualKey, worldEnvironment } from '../../core/scene/weather/worldEnvironment';
import { WeatherLayer } from '../../ui/scene/weather/weatherLayer';
import { weatherAmbientModeOf } from '../../ui/voice/audio';
import { SceneRuntime } from '../../ui/scene/sceneRuntime';
import type { CollisionDebugLayer } from '../../ui/scene/navigation/collisionDebug';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { createTownBusSim, isBusStopPropKind, TownBusController } from '../../ui/scene/bus_company/townBusController';
import { runtimeSwitches } from '../../ui/scene/rendering/renderDiagnostics';
import { SceneScope } from '../../ui/scope';
import '../../styles/bus_company/busTown.css';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 光照检查的频率：真实时间每分钟才可能跨过边界 */
const LIGHT_CHECK_MS = 1000;
/** 住宅 / 门牌小菜单按真实状态刷新的频率（43 号 A4：有人出门 / 到家才重画） */
const HOME_PANEL_CHECK_MS = 1000;
/** 敲门之后到门内应声的间隔：先有敲门声，稍等一下才有人回答 */
const KNOCK_REPLY_DELAY_MS = 380;

function starMarkup(r: number, fill: string, stroke: string): string {
  const s = r * 0.42;
  return `<path d="M0 ${-r}L${s} ${-s}L${r} 0L${s} ${s}L0 ${r}L${-s} ${s}L${-r} 0L${-s} ${-s}Z" fill="${fill}" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round"/>`;
}

/** 营业牌随景物装配一次；昼夜与营业表变化时只更新两行文字和营业色。 */
function bindShopSign(shop: ShopId, root: SVGGElement, host: SVGGElement) {
  function line(y: number, size: number, weight: number) {
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', '0');
    text.setAttribute('y', String(y));
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', String(size));
    text.setAttribute('font-weight', String(weight));
    text.setAttribute('font-family', 'var(--font-cute)');
    text.setAttribute('data-artwork-text', 'true');
    return host.appendChild(text);
  }
  const status = line(-82, 11.5, 900);
  const hours = line(-69, 9.4, 800);
  hours.setAttribute('fill', '#6B4F3A');
  return { shop, root, status, hours };
}

interface AnimalState {
  readonly state: TownAnimalState;
  readonly node: WorldActorNode;
}

export function townScene(game: Game, notice?: string): Scene {
  let scope: SceneScope | null = null;
  let runtime: SceneRuntime | null = null;
  let viewportCtrl: LandscapeViewportController | null = null;
  let panel: EntityInteractionPanel | null = null;
  let zoneNav: SceneZoneNavigation | null = null;
  let voiceQueue: SceneVoiceQueue | null = null;
  let debugLayer: CollisionDebugLayer | null = null;

  return {
    mount(root: HTMLElement): void {
      // 43 号 §7 诊断：从进小镇开始量，分别记下导航网格、整个挂载、到第一帧画出来各用了多久
      const mountStartedAt = performance.now();
      scope = new SceneScope();
      const myScope = scope;
      const lang = () => game.s.settings.languageMode;
      const label = (en: string, zh: string) => bilingual(en, zh, lang());
      const props = townProps();
      const navStartedAt = performance.now();
      // 57 号 M2-1 / C07：先拿表派生的道路网格（进程内只建一次；下面登记完注册表再按几何版本核对一次）
      let navGrid = buildTownNavGrid();
      const navGridMs = performance.now() - navStartedAt;

      const pairedArrival = game.hasProfile ? consumePortalArrival(game.s.profile.characterId, 'town') : null;
      const returnTarget = consumePortalReturnTarget('town');
      const start: Vec2 = pairedArrival?.point ?? (returnTarget ? { x: returnTarget.x, y: returnTarget.y } : { x: TOWN_DEFAULT_SPAWN.x, y: TOWN_DEFAULT_SPAWN.y });

      // ── DOM：舞台 + 唯一的世界 SVG ──
      const stageWrap = h('div', { class: 'town-2d-root immersive-scene-root', 'data-town-2d': 'true' });
      const stageEl = h('div', { class: 'town-2d-stage', 'data-town-stage': 'true' });
      const subtitleBar = h('div', { class: 'scene-subtitle-pill bank-subtitle', hidden: true });
      stageWrap.appendChild(stageEl);
      mount(root, stageWrap);
      voiceQueue = new SceneVoiceQueue(game, myScope);

      let subOff: (() => void) | null = null;
      const showSubtitle = (en: string, zh: string, ms = 2600): void => {
        subOff?.();
        subtitleBar.hidden = false;
        mount(subtitleBar, bilingual(en, zh, lang()));
        subOff = myScope.after(ms, () => {
          subtitleBar.hidden = true;
          subOff = null;
        });
      };

      const runtimeInst = new SceneRuntime({
        sceneId: 'town',
        sessionId: makeId('town'),
        scope: myScope,
        cameraBounds: {
          worldMinX: 0,
          worldMaxX: TOWN_WORLD_W,
          worldMinY: 0,
          worldMaxY: TOWN_WORLD_H,
          cameraAxes: 'xy',
          // 与秘密小屋 ROOM_H=360 完全同世界尺度：人物约 106 高，门净高 125–165
          viewH: TOWN_CAMERA_VIEW_H,
          defaultViewW: 518,
          minViewW: 360,
          maxViewW: 780,
          minViewH: TOWN_CAMERA_VIEW_H,
          maxViewH: TOWN_CAMERA_VIEW_H,
        },
        initialCamX: Math.max(0, start.x - 260),
        initialCamY: Math.max(0, start.y - 200),
      });
      runtime = runtimeInst;

      // ── 世界 SVG：静态地面 + 深度排序实体 + 夜色遮罩 + 灯光层 + 特效 ──
      const uid = makeId('tw');
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'town-2d-svg');
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      svg.setAttribute('role', 'group');
      svg.setAttribute('aria-label', 'Starry Town 星语小镇');
      // 母版定义在 defs 里，地面层 / 灯光层 / 景物实例各自引用它们：定义方和引用方加同一个实例后缀才引用得上
      const propRefs = (markup: string): string => scopeRefs(markup, uid, 'twp_');
      const defs = document.createElementNS(SVG_NS, 'defs');
      defs.innerHTML = scopeIds(townPropSymbols(), uid);
      const environment = document.createElementNS(SVG_NS, 'g');
      environment.setAttribute('data-layer', 'environment');
      environment.setAttribute('pointer-events', 'none');
      environment.innerHTML = propRefs(scopeIds(`${townGroundMarkup().markup}${busDepotGroundMarkup()}${busStopPadMarkup()}`, uid));
      // 47 号 §6：脚印在地面之上、人物 / 树冠 / 建筑之下，并且位于夜间暗化层之下（随昼夜自然变暗）
      const groundFx = document.createElementNS(SVG_NS, 'g');
      groundFx.setAttribute('data-layer', 'ground-fx');
      groundFx.setAttribute('pointer-events', 'none');
      const footprints = new FootprintLayer(groundFx);
      myScope.own(() => footprints.clear());
      const ySorted = document.createElementNS(SVG_NS, 'g');
      ySorted.setAttribute('data-layer', 'y-sorted');
      const night = document.createElementNS(SVG_NS, 'rect');
      night.setAttribute('class', 'tw-night');
      // 夜色跟随世界而非屏幕，视口平移时要覆盖整片画面和缓冲边缘。
      night.setAttribute('x', '-200');
      night.setAttribute('y', '-200');
      night.setAttribute('width', String(TOWN_WORLD_W + 400));
      night.setAttribute('height', String(TOWN_WORLD_H + 400));
      night.setAttribute('pointer-events', 'none');
      const lights = document.createElementNS(SVG_NS, 'g');
      lights.setAttribute('class', 'tw-light');
      lights.setAttribute('pointer-events', 'none');
      // 灯光层：路灯 / 窗灯 + 48 号 §8 的 32 组公园景观灯 + 公交公司与车库的夜间灯光（同一组 CSS 变量驱动）
      lights.innerHTML = propRefs(scopeIds(townLightLayerMarkup() + townParkLightLayerMarkup(), uid));
      const fx = document.createElementNS(SVG_NS, 'g');
      fx.setAttribute('data-layer', 'fx');
      fx.setAttribute('pointer-events', 'none');
      svg.append(defs, environment, groundFx, ySorted, night, lights, fx);
      // 地面材质由路网同一份数据派生：车行面 / 人行铺装 / 斑马线是硬地，其余是草地
      const roadNet = buildTownRoadNetwork();
      const surfaceAt = (x: number, y: number): FootprintSurface => {
        if (isPointInTownPond(x, y)) return 'water';
        return roadNet.isOnVehicle(x, y) || roadNet.isOnWalk(x, y) || roadNet.isOnCrosswalk(x, y) ? 'paving' : 'grass';
      };
      stageEl.append(svg);
      // 50 号 §9：小镇整幅户外雨雪雾层（盖在世界 SVG 上面、HUD 与字幕之下，不裁切）
      const weatherLayer = new WeatherLayer(stageEl, 5002);
      myScope.own(() => {
        weatherLayer.dispose();
        game.audio.setWeatherAmbient('off');
      });
      stageEl.append(subtitleBar);

      const renderer = new SceneRenderer({
        svg, diagnostics: runtimeInst.diagnostics,
        bufferedWorld: new BufferedSvgLayer(svg, () => runtimeInst.camera.metrics, runtimeInst.diagnostics),
      });
      runtimeInst.attachRenderer(renderer);
      lights.querySelectorAll<SVGGElement>('[data-light-area]').forEach((node, i) => {
        const [x, y, width, height] = node.dataset.lightArea!.split(' ').map(Number);
        renderer.adoptStatic('town:light:' + i, node, { bounds: { x, y, width, height } });
      });
      runtimeInst.diagnostics.recordFullRebuild();

      // ── 公交（48 号）：整块运行时在 ui/scene/townBusController.ts，这里只装配 ──
      // 人物在车上（乘车或驾驶）时，地面上的点击一律不接：走路、坐下、敲门、招呼居民都等下车再说
      let busCtl: TownBusController | null = null;
      const busGrounded = (): boolean => !busCtl?.onBus;

      // ── 公共移动：主角（与小屋同一套）与宠物 ──
      let seated = false;
      /** 玩家坐着时占的是哪张长椅的哪一座（居民想坐时会改站到旁边） */
      let seatedBenchSeat: string | null = null;
      /** 座椅公共底层会话（跨场景复用）：占座 token 预约/释放、站位选择与落座/起身都由它统一执行 */
      let seatSession: SeatSessionController | null = null;
      const destRing = createDestRing(renderer);
      destRing.style.display = 'none';
      // 49 号 §3：点地面的双击识别（拖镜头、滚轮、分区导航、多指时清掉，见下面的手势仲裁）
      const groundTaps = new GroundTapRecognizer();
      const rippleAfter = (ms: number, fn: () => void): void => void myScope.after(ms, fn);
      const standUp = (): void => {
        seatSession?.standUp();
      };
      // 57 号 M3 / R1 / C07：清单（26 栋建筑 + 全部景物 + 车库门洞：树干圆、喷泉 / 荷花池精确椭圆、带 solid 的景物矩形）整批登记进
      // SceneRuntime.geometry（卸载随运行时清空；以前每次挂载各建一张 754 个实例的注册表、永不清理）；道路网格按几何版本核对：
      // 注册表就是表派生世界的全量登记时沿用它，运行时挪了 / 加了实体才按注册表重建（buildTownNavGrid(registry)）
      const geometry = runtimeInst.geometry;
      const townManifest = townEntityBuild();
      for (const def of townManifest.defs) geometry.registerDefinition(def);
      geometry.registerEntities(townManifest.instances);
      const townGeometry = geometry.registry;
      navGrid = buildTownNavGrid(townGeometry);
      // 57-B：居民的实体碰撞上下文 + 场景的导航格（在 worldNpcs.scheduleCompile 之前登记）；公园动物走同一个注册表，
      // 荷花池对动物放行（水域是策略：鸭子游进去，别的动物本来不往水里走）
      registerNpcCollision(TOWN_MAP_ID, townGeometry, navGrid);
      const townAnimalWorld = { grid: navGrid, registry: townGeometry, mapId: TOWN_MAP_ID, ignoreInstanceIds: new Set(['town:prop_pond']) };
      /** 某个实例某个锚点的世界点（建筑门 / 长椅座位 / 车库门）：走近、入座都读注册表 */
      const stand = (instanceId: string, anchorId = 'approach'): Vec2 => entityAnchorPoint(townGeometry, instanceId, anchorId) ?? { x: TOWN_DEFAULT_SPAWN.x, y: TOWN_DEFAULT_SPAWN.y };

      const walker = new PlayerWalker({ x: start.x, y: start.y }, {
        grid: navGrid,
        session: moveSession,
        hooks: {
          onUnreachable: () => {
            game.audio.gentle();
            showSubtitle("I can't reach that spot.", '那里过不去，换个地方试试吧～', 1800);
          },
          onWalkStart: (dest, ringAt) => {
            standUp();
            destRing.style.display = '';
            destRing.setAttribute('transform', `translate(${ringAt.x.toFixed(1)} ${ringAt.y.toFixed(1)})`);
            spawnTapRipple(renderer, dest, rippleAfter);
          },
          // 49 号 §3：双击升级为跑，目的地圈再荡开第二道波纹
          onRunStart: (dest) => spawnTapRipple(renderer, dest, rippleAfter, true),
          onWalkEnd: () => {
            destRing.style.display = 'none';
          },
        },
      });
      walker.setFacingDir(pairedArrival?.facing ?? 'down');
      // 57 号 M1 §3.3：玩家和小屋是同一个身位（PLAYER_FOOTPRINT，半径 11）；小镇道路网格不膨胀，精度由局部扫掠保证
      const playerCollision = { registry: townGeometry, mapId: TOWN_MAP_ID, footprint: PLAYER_FOOTPRINT, actorId: 'player' };
      walker.setCollisionContext(playerCollision);

      let socialGesture: TownLifeController['gestureFor'] | undefined;
      const readEquippedBags = createEquippedBagsView(game, myScope);
      const playerLook = (watering=false): HumanActorArt => outdoorActorArt({
        look: { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit },
        equippedBags: readEquippedBags(),
        seated,
        seatedFacing: seatSession?.active?.facing,
        seatContact: seatSession?.active?.spec.surfaceY !== undefined,
        // 48 号：在公交司机岗上时穿司机制服（由岗位会话派生，不写进存档里的穿搭）；
        // 付车费时做一个真实手势（递钱 / 刷卡），由公交控制器按付款进度给出
        uniform: busUniformFor(busWork.get()),
        gesture: busCtl?.playerGesture() ?? socialGesture?.('player'),
        directionalGesture: !busCtl?.playerGesture() && socialGesture?.('player') === 'point',
      }, watering ? {watering:true} : undefined);
      let playerArtKey = humanActorArtKey(playerLook());
      const playerNode = createHumanActorNode(game.content, playerLook(), {
        content: game.content,
        cls: 'room-character world-player',
        hit: { x: -24, y: -98, width: 48, height: 102 },
        attrs: { 'data-town-player': 'true', 'data-entity': 'player' },
        assetKey: 'town.player',
      });
      playerNode.root.style.pointerEvents = 'none';
      renderer.add(
        { id: 'player', assetId: 'town.player', layer: 'y-sorted', x: start.x, y: start.y, sortY: start.y, visible: true, facing: walker.facingDir, neverCull: true },
        actorSubparts(playerNode),
      );

      const petDef = game.content.petDef(game.s.pet.kind);
      const petStart = pairedArrival?.petPoint ?? { x: start.x - 42, y: start.y + 10 };
      const petFollower = new PetFollower(petStart, {
        species: petDef?.id, grid: navGrid,
        waitTarget: (_pet, player) => busCtl?.petWaitTarget(player) ?? null,
        roamAllowed: (_from, point) => !roadNet.isOnVehicle(point.x, point.y),
      });
      const petCollision = petDef ? { registry: townGeometry, mapId: TOWN_MAP_ID, footprint: PET_FOOTPRINT, actorId: 'pet:follower' } : undefined;
      if (petCollision) {
        petFollower.setCollisionContext(petCollision);
        myScope.own(() => petFollower.setCollisionContext(undefined));
      }
      let paintCompanion: (() => void) | undefined;
      if (petDef) {
        const petNode = createPetActorNode(game.content, { kind: game.s.pet.kind, accessory: game.s.pet.accessory, color: game.s.pet.color }, {
          content: game.content,
          cls: 'room-pet world-pet',
          attrs: { 'data-town-pet': 'true' },
          assetKey: 'town.pet',
        });
        paintCompanion = bindPetCompanionView(petNode, petFollower, motionOn);
        petNode.root.style.pointerEvents = 'none';
        renderer.add(
          { id: 'pet', assetId: 'town.pet', layer: 'y-sorted', x: petStart.x, y: petStart.y, sortY: petStart.y, visible: true, facing: 'down', neverCull: true },
          actorSubparts(petNode),
        );
      }

      // ── 只读地图总览（与场景同一份坐标） ──
      myScope.own(
        registerMapOverviewProvider(() => {
          const cm = runtimeInst.camera.metrics;
          return {
            mapId: 'town',
            titleEn: 'Starry Town',
            titleZh: '星语小镇',
            worldBounds: { minX: 0, minY: 0, maxX: TOWN_WORLD_W, maxY: TOWN_WORLD_H },
            playerPos: { x: walker.pos.x, y: walker.pos.y, facing: walker.facingDir },
            cameraRect: { x: runtimeInst.camera.x, y: runtimeInst.camera.y, w: cm.viewW, h: cm.viewH },
            zones: TOWN_ZONES.map((z) => ({
              id: z.id, icon: z.icon, en: z.en, zh: z.zh, x: z.minX, y: z.minY ?? 0, w: z.maxX - z.minX, h: (z.maxY ?? TOWN_WORLD_H) - (z.minY ?? 0),
            })),
            roads: roadNet.chains.map(c => ({ points: c.samples, closed: c.closed,
              width: ROAD_CROSS_SECTION[c.kind].vehicleHalf * 2 })),
            landmarks: [
              // Keep one real canopy per block. Vehicles, people and weather stay in the live scene.
              ...Array.from(new Map(props.all.filter(p => p.kind.startsWith('town.tree.') || p.kind.startsWith('town.flowerbed.'))
                .map(p => [Math.floor(p.y / 320) * 100 + Math.floor(p.x / 320), p] as const)).values()).map(p => ({
                id: p.id, symbol: p.kind, icon: '', en: '', zh: '', x: p.x - 55, y: p.y - 110, w: 110, h: 110,
              })),
              ...TOWN_BUILDINGS.map(b => ({ id: b.id, icon: b.icon, en: b.en, zh: b.zh,
                x: b.x, y: b.top, w: b.width, h: b.height, kind: 'building' as const })),
              ...TOWN_BUS_STOPS.map(b => ({ ...b.rect, id: b.id, icon: '', symbol: 'bus', en: 'Bus Stop', zh: '公交站' })),
              ...HOME_DOORS.map(d => ({ id: d.id, icon: '', en: 'Door', zh: '家门',
                x: d.x - 24, y: d.y - 40, w: 48, h: 40, kind: 'door' as const })),
            ],
          };
        }),
      );

      // ── 统一交互面板外壳 ──
      const panelInst = new EntityInteractionPanel(myScope);
      stageEl.appendChild(panelInst.el);
      panelInst.onLayoutChange((layout) => {
        zoneNav?.setOccludedSides(layout ? layout.occludedSides : null);
      });
      panel = panelInst;
      const projectionFor = (worldX: number, worldY: number, targetW = 96, targetH = 120) =>
        runtimeInst.panelProjection({
          worldX,
          worldY,
          targetW,
          targetH,
          actor: walker.pos,
          compact: viewportCtrl?.current.compact ?? false,
          rotationDeg: viewportCtrl?.current.rotationDeg ?? 0,
          safeInsets: viewportCtrl?.current.safeInsets,
        });
      const isRegisteredApproach = (point: Vec2): point is EntityStandPoint =>
        'anchorId' in point && 'kind' in point && point.kind === 'approach';
      /** 走过去再做事：到不了就温柔提示，绝不隔着老远执行；返回这次步行的派发结果 */
      const walkThen = (
        target: Vec2,
        opts: { faceX: number; alternates?: readonly Vec2[]; fixedFacing?: FacingDir; ringAt?: Vec2; strictArrival?: boolean; reachTolerance?: number; onCancel?: () => void; onUnreachable?: () => void },
        onArrive: () => void,
      ): WalkDispatchStatus => {
        // 坐着时新的走近先起身（释放座位预约并解锁），否则 walker 会因姿态锁直接判不可达
        standUp();
        // Doors and registered approaches are already resolved. A second ring of candidates can
        // land inside a solid edge or in the lane even when the navigation grid reports a clear point.
        const registered = isRegisteredApproach(target);
        const fixedFacing = opts.fixedFacing ?? (registered ? target.facing : undefined);
        const request: WalkRequest = {
          ...opts, fixedFacing, arrivalFacing: fixedFacing ? 'fixed' : 'look_at',
          strictArrival: registered || opts.strictArrival, jogThreshold: OBJECT_APPROACH_JOG_THRESHOLD,
        };
        const status = request.strictArrival
          ? walker.walkToSpot(target, { ...request, onArrive })
          : walker.walkToPoint(target, opts.faceX, onArrive, request);
        if (status === 'unreachable') toast('那里过不去，绕一下试试吧～', 'gentle');
        return status;
      };

      // 57 号 R3 / R4 / H-07：统一交互生命周期（走位仍由本场景的 PlayerWalker / walkThen 完成，只做端口适配）。
      // 到达才执行 perform、动作句只在提交后读一次；座位等排他锚点经 OccupancyManager 预约，取消 / 失败自动释放。
      const interaction = new InteractionLifecycle({
        actions: runtimeInst.actions,
        occupancy: runtimeInst.occupancy,
        walk: (req) => {
          if (!req.stand) return 'unreachable';
          return walkThen(
            req.stand,
            {
              faceX: req.faceX ?? req.stand.x,
              alternates: req.alternates,
              reachTolerance: isRegisteredApproach(req.stand) ? req.reachTolerance : undefined,
              onCancel: req.onCancel,
              onUnreachable: req.onUnreachable ? () => req.onUnreachable?.() : undefined,
            },
            req.onArrive,
          );
        },
        voice: voiceQueue?.interactionPort() ?? null,
      });

      // ── 营业 / 昼夜：统一现实时钟的纯函数给出，只在跨过边界时写 DOM ──
      const townMinute = (): number => localDaySeconds(worldClock.now()).seconds / 60;
      const shopOpen = (shop: ShopId): boolean => isShopOpenAt(shop, townMinute(), worldClock.settings.hours);
      const closedHint = (shop: ShopId): { en: string; zh: string } => {
        const at = formatMinuteOfDay(townMinute() + minutesUntilNextOpen(shop, townMinute(), worldClock.settings.hours));
        return { en: `Closed · Opens ${at}`, zh: `已打烊 · ${at} 开门` };
      };
      const SHOP_SIGN: Readonly<Record<string, ShopId>> = { sign_supermarket: 'supermarket', sign_bank: 'bank', sign_bus_company: 'bus_company' };

      // ── 建筑：参数化临街立面，一次登记为稳定实体 ──
      const buildingArt = new Map<string, SVGGElement>();
      const breadDisplays: Vec2[] = [];
      const windowDolls: { node: SVGGElement; index: number; signature: string }[] = [];
      const refreshWindowDolls = () => {
        const looks = boutiqueWindowLooks(game.s, game.content);
        for (const slot of windowDolls) {
          const look = looks[slot.index];
          const signature = JSON.stringify(look) ?? '';
          if (slot.signature === signature) continue;
          slot.signature = signature;
          slot.node.replaceChildren(...(look ? [svgNode(renderCharacterSVG(look, game.content, {
            still: true, shadow: false, label: 'Window display',
          }), { width: '320', height: '400', 'aria-hidden': 'true' })] : []));
        }
      };
      for (const b of TOWN_BUILDINGS) {
        const g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', 'tw-bld');
        g.setAttribute('data-town-building', b.id);
        g.setAttribute('data-scene', b.id);
        g.setAttribute('role', 'button');
        g.setAttribute('tabindex', '0');
        g.setAttribute('aria-label', `${b.en} ${b.zh}`);
        g.setAttribute('transform', `translate(${b.x} ${b.top})`);
        // 实体节点以墙基为脚点（渲染器按实体坐标统一写 transform），立面美术的局部坐标从屋顶向下画，
        // 所以整体上移一个楼高，让墙基正好落在脚点上
        // 命中面只覆盖可见体量（到墙基线为止）；立面美术本身不接收指针事件，
        // 否则门前的落地阴影会吞掉「点地面走路」
        const art = townFacadeArt(b);
        g.innerHTML = `<g transform="translate(0 ${-b.height})"><g class="tw-bld-art">${art.markup}</g><rect class="tw-bld-hit" x="-10" y="-8" width="${b.width + 20}" height="${b.height + 8}" fill="transparent"/></g>`;
        for (const [i, display] of art.windows.entries()) {
          const en = display.word;
          if (en === 'bread') breadDisplays.push({ x: display.x + display.w / 2, y: display.y + display.h / 2 });
          if (!en || b.doors.some(d => Math.abs(d.spec.x - display.x - display.w / 2) < (d.spec.width + display.w) / 2)) continue;
          const [zh, icon] = { bread: ['面包', '🥖'], Book: ['书', '📖'], Window: ['窗户', '🪟'] }[en];
          const glass = document.createElementNS(SVG_NS, 'rect');
          glass.setAttribute('x', String(display.x - b.x));
          glass.setAttribute('y', String(display.y - buildingBaseY(b)));
          glass.setAttribute('width', String(display.w));
          glass.setAttribute('height', String(display.h));
          glass.setAttribute('fill', 'transparent');
          glass.setAttribute('role', 'button');
          glass.setAttribute('tabindex', '0');
          glass.setAttribute('aria-label', en + ' ' + zh);
          glass.setAttribute('data-window-word', en);
          const readWord = (e: Event) => {
            e.stopPropagation();
            if (!busGrounded()) return;
            const x = display.x + display.w / 2, y = display.y + display.h;
            panelInst.activate({
              targetId: 'display_' + b.id + '_' + i, worldX: x, worldY: y,
              titleEn: en, titleZh: zh, icon, languageMode: lang(), speakNounOnActivate: true,
              onListenNoun: () => voiceQueue?.speakNoun(en, zh),
              actions: [{ id: 'read', en, zh, icon, onClick: () => showSubtitle(en, zh, 1900) }],
            }, projectionFor(x, y, display.w, display.h));
          };
          glass.addEventListener('click', readWord);
          glass.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); readWord(e); }
          });
          g.append(glass);
        }
        g.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          game.audio.click();
          openBuildingPanel(b);
        });
        g.addEventListener('keydown', (e: KeyboardEvent) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          openBuildingPanel(b);
        });
        const artEl = g.querySelector<SVGGElement>('.tw-bld-art')!;
        buildingArt.set(b.id, artEl);
        if (b.theme === 'boutique') {
          for (const node of g.querySelectorAll<SVGGElement>('[data-fashion-window]')) {
            windowDolls.push({ node, index: Number(node.dataset.fashionWindow), signature: '' });
          }
          refreshWindowDolls();
        }
        renderer.add(
          { id: `bld_${b.id}`, assetId: `town.facade.${b.id}`, layer: 'y-sorted', x: b.x, y: buildingBaseY(b), sortY: buildingBaseY(b), visible: true, bounds: { offsetX: -14, offsetY: -(b.height + 14), width: b.width + 28, height: b.height + 28 } },
          { root: g, artEl, parkOffscreen: true },
        );
      }
      const refreshBuildingState = (): void => {
        const busy = new Set(busyScenes(game.s, game.content));
        for (const b of TOWN_BUILDINGS) {
          const locked = !b.comingSoon && b.id !== 'english' && Boolean(game.content.scene(b.id)) && !game.content.sceneUnlocked(b.id, game.s.progress.unlocks).ok;
          const node = renderer.getNode(`bld_${b.id}`);
          if (!node) continue;
          node.classList.toggle('is-locked', locked);
          node.classList.toggle('is-soon', Boolean(b.comingSoon));
          node.classList.toggle('is-busy', busy.has(b.id));
          node.dataset.open = b.shop ? (shopOpen(b.shop) ? 'true' : 'false') : 'na';
        }
      };
      /**
       * 47 号 §3.1 / §3.2：建筑的一次点击统一走公共激活分派。
       * - 营业中 / 可进入：单一动作直接执行（走到实际门口 → 门禁与营业复查 → 进门），不弹只有一项的菜单；
       * - 建设中：保留现有「走过去看牌子」动作，直接执行；
       * - 已知打烊 / 未解锁：原地轻提示（名词 + 状态），不触发长距离自动寻路，避免走到门口才吃闭门羹。
       */
      const openBuildingPanel = (b: TownBuildingDef): void => {
        if (!busGrounded()) return;
        if (b.homes?.length) return openResidencePanel(b);
        const locked = !b.comingSoon && b.id !== 'english' && Boolean(game.content.scene(b.id)) && !game.content.sceneUnlocked(b.id, game.s.progress.unlocks).ok;
        const closed = Boolean(b.shop) && !shopOpen(b.shop as ShopId);
        const hint = b.comingSoon
          ? { en: 'Coming Soon', zh: '建设中，敬请期待' }
          : locked
            ? { en: 'Locked', zh: game.content.sceneUnlocked(b.id, game.s.progress.unlocks).hint }
            : closed
              ? closedHint(b.shop as ShopId)
              : undefined;
        const blocked = locked || closed;
        panelInst.activate(
          {
            targetId: `bld_${b.id}`,
            worldX: b.x + b.width * 0.5,
            worldY: buildingBaseY(b) + 20,
            titleEn: b.en,
            titleZh: b.zh,
            icon: b.icon,
            subtitleEn: hint?.en,
            subtitleZh: hint?.zh,
            languageMode: lang(),
            speakNounOnActivate: true,
            onListenNoun: () => {
              voiceQueue?.speakNoun(b.en, b.zh);
              showSubtitle(b.en, b.zh, 1800);
            },
            actions: blocked
              ? []
              : [
                  {
                    id: `enter_${b.id}`,
                    icon: b.comingSoon ? '🪧' : '🚪',
                    en: b.comingSoon ? 'Check Sign' : 'Walk & Enter',
                    zh: b.comingSoon ? '走过去看看牌子' : '走过去进入',
                    onClick: () => enterBuilding(b),
                  },
                ],
          },
          projectionFor(b.x + b.width * 0.5, buildingBaseY(b) + 20, b.width, b.height + 30),
        );
      };
      const enterBuilding = (b: TownBuildingDef): void => {
        // 57 号 R3 / R6：门前的站位读注册表（town:bld_<id> 的 door 锚点 = townAnchors 的 door_<id>，和成对门户的 approach 同一点）
        const doorStand = stand(`town:bld_${b.id}`, 'door');
        walkThen(
          doorStand,
          {
            faceX: doorStand.x,
            fixedFacing: 'up',
            // 目的地高亮圈画在真实门口：孩子一眼看得到「点中了，正在走过去」
            ringAt: doorStand,
            // 行进中点任意空地会取消这次直达：给一个轻反馈，不让「没点中」的错觉引发连点
            onCancel: () => {
              game.audio.gentle();
              game.speakAction('Okay, maybe later.');
              showSubtitle('Okay, maybe later.', '好，先不去那里啦～', 1400);
            },
          },
          () => {
            if (b.comingSoon || (b.id !== 'english' && !game.content.scene(b.id))) return showComingSoon(b);
            if (b.id !== 'english') {
              const check = game.content.sceneUnlocked(b.id, game.s.progress.unlocks);
              if (!check.ok) {
                toast(check.hint, 'gentle');
                game.audio.gentle();
                return;
              }
            }
            // 打烊只停止新的入场：营业表之外的超市 / 银行不再放人进去
            if (b.shop && !shopOpen(b.shop)) {
              game.audio.gentle();
              const closed = closedHint(b.shop);
              toast(`${closed.en} ${closed.zh}`, 'gentle');
              return;
            }
            const charId = game.s.profile.characterId;
            const entrance = MAP_REGISTRY_MAP.get('town')?.portals.find(p => p.targetMapId === b.id && p.direction !== 'exit');
            if (entrance && !preparePortalTransition(charId, 'town', entrance.id)) return;
            setPortalReturnTarget({ returnScene: 'town', buildingId: b.id, x: b.door.x, y: b.doorY, zoneId: b.district });
            if (b.id === 'english') void game.go('english');
            else game.goScene(b.id as SceneId, { preserveVoice: true });
          },
        );
      };
      const showComingSoon = (b: TownBuildingDef): void => {
        const soon = game.content.raw.scenes.comingSoon.find((c) => c.id === b.id);
        const unlocked = featureUnlocked(b.id, game.s);
        openModal({
          title: soon?.name ?? b.zh,
          titleContent: label(b.en, soon?.name ?? b.zh),
          closeContent: label('Close', '关闭'),
          className: 'modal-guide',
          content: h(
            'div',
            { class: 'soon-body' },
            h('div', { class: 'soon-thumb', html: buildingThumbSVG(b.id, 150) }),
            h(
              'p',
              { class: 'guide-text' },
              unlocked ? '克莱尔镇长：这里已经可以开工啦，正在装修中，敬请期待！' : `克莱尔镇长：${soon?.hint ?? '这里还在筹备中'}。现在先去别的地方玩吧～`,
            ),
          ),
          actions: [{ label: label('Got It', '知道啦'), variant: 'pink' }],
        });
      };
      refreshBuildingState();

      // ── 43 号住宅（A4）：立面与门牌显示住户的真实状态（在家 / 外出 / 在路上），在家可以敲门。
      // 住宅没有室内地图，「在家」是逻辑位置 home_<npcId>：不提供进入，也不把居民瞬移到门外 ──
      /** 住户的英文名 / 中文名（外观与名字都来自同一份居民名录） */
      const residentNames = (npcIds: readonly string[]): { en: string; zh: string } => {
        const defs = npcIds.map((id) => game.content.npcs.get(id)).filter((def): def is NonNullable<typeof def> => Boolean(def));
        return { en: defs.map((def) => def.en).join(' · '), zh: defs.map((def) => def.name).join('、') };
      };
      /** 敲门和当面闲聊共用居民的双语故事。敲门只播放，不会推进交谈步骤。 */
      const knockLineOf = (npcId: string): { en: string; zh: string } => {
        const profile = resolveResidentProfile(game.content, npcId);
        if (!profile) return residentTownLines[npcId] ?? { en: 'Hello!', zh: '你好！' };
        return residentStoryBeat(profile, residentStoryFacts(profile, game.content,
          { npcs: game.s.npcs, progress: game.play?.confirmedProgress }, worldNpcs.placement(npcId), townMinute()));
      };
      /** 敲门冷却（43 号 §14.4）：按住宅单元记——独栋一户一门，公寓六个单元分别记 */
      const knockGate = new KnockCooldown();
      const knockAt = (unit: HomeUnit): void => {
        const door = HOME_DOORS.find((d) => d.id === unit.doorAnchorId);
        if (!door) return;
        // 真实动作：先走到门口，到了才敲；走不到就不敲
        walkThen({ x: door.x, y: door.y }, { faceX: door.x, fixedFacing: 'up' }, () => {
          const nowMs = worldClock.now();
          // 冷却期内再点：不叠加新的气泡 / 语音
          if (!knockGate.tryKnock(unit.unitId, nowMs)) return;
          const st = residentDoorStatus(unit.npcId, nowMs);
          if (!st || st.presence !== 'home') {
            // 面板开着的时候人刚好出门了：如实说没人应门，不播放任何回应
            game.audio.gentle();
            showSubtitle('No one answers.', '没有人应门。', 2000);
            return;
          }
          game.audio.pop();
          const line = knockLineOf(unit.npcId);
          const name = residentNames([unit.npcId]);
          myScope.after(KNOCK_REPLY_DELAY_MS, () => {
            game.speakPrompt(line.en);
            showSubtitle(line.en, `${name.zh}（门内）：${line.zh}`, 3400);
          });
        });
      };
      /** 住宅小菜单的挂点（门牌在墙上 / 立面在墙基） */
      interface HomePanelTarget {
        readonly targetId: string;
        readonly worldX: number;
        readonly worldY: number;
        readonly width: number;
        readonly height: number;
      }
      /** 正开着的住宅小菜单：每秒按真实状态刷新一次（状态变了才重画） */
      let homePanel: {
        units: readonly HomeUnit[];
        door: HomeDoor;
        target: HomePanelTarget;
        titleEn: string;
        titleZh: string;
        icon: string;
        selected: string;
        signature: string;
      } | null = null;
      const presenceIcon = (presence: ResidentDoorView['presence']): string => (presence === 'home' ? '🟢' : presence === 'on_the_way' ? '🟡' : '⚪');
      const homePanelConfig = (): ObjectMenuConfig => {
        const cur = homePanel!;
        const views = cur.units.map((unit) => ({
          unit, st: residentDoorStatus(unit.npcId), name: residentNames([unit.npcId]),
          delivery: hasResidentDelivery(game.content, game.s, unit.npcId),
        })).sort((a, b) => Number(b.delivery) - Number(a.delivery) ||
          Number(b.st?.presence === 'home') - Number(a.st?.presence === 'home') ||
          (a.unit.unitNo ?? '').localeCompare(b.unit.unitNo ?? ''));
        cur.signature = views.map((v) => `${v.unit.unitId}:${v.delivery}:${v.st?.presence ?? 'none'}:${v.st?.detailEn ?? ''}`).join('|');
        const single = cur.units.length === 1 ? views[0] : null;
        const doorActions = (unit: HomeUnit): ObjectMenuAction[] => [
          {
            id: `knock_${unit.unitId}`, icon: '🔔', en: 'Knock', zh: '敲门',
            disabled: residentDoorStatus(unit.npcId)?.presence !== 'home',
            onClick: () => knockAt(unit),
          },
          {
            id: `walk_${unit.doorAnchorId}`, icon: '🚪', en: 'Walk to the Door', zh: '走到门前',
            onClick: () => {
              const door = HOME_DOORS.find((d) => d.id === unit.doorAnchorId) ?? cur.door;
              const name = residentNames([unit.npcId]);
              walkThen({ x: door.x, y: door.y }, { faceX: door.x, fixedFacing: 'up' }, () => {
                showSubtitle(`${name.en}'s home.`, `${name.zh}的家。`, 2400);
              });
            },
          },
        ];
        const picked = single ? null : views.find((v) => v.unit.unitId === cur.selected) ?? null;
        return {
          targetId: cur.target.targetId,
          worldX: cur.target.worldX,
          worldY: cur.target.worldY,
          worldWidth: cur.target.width,
          worldHeight: cur.target.height,
          titleEn: cur.titleEn,
          titleZh: cur.titleZh,
          icon: cur.icon,
          // 一户：标题下直接写状态；多户：标题下写户数，各户状态在格子角标里
          subtitleEn: single?.st ? (single.st.detailEn ? `${single.st.stateEn} · ${single.st.detailEn}` : single.st.stateEn) : `${cur.units.length} homes`,
          subtitleZh: single?.st ? (single.st.detailZh ? `${single.st.stateZh} · ${single.st.detailZh}` : single.st.stateZh) : `${cur.units.length} 户`,
          languageMode: lang(),
          onListenNoun: () => {
            voiceQueue?.speakNoun(cur.titleEn, cur.titleZh);
            showSubtitle(cur.titleEn, cur.titleZh, 1800);
          },
          items: single
            ? undefined
            : views.map((v) => ({
                id: v.unit.unitId,
                icon: npcAvatar(game, v.unit.npcId, 56),
                en: v.unit.unitNo ? `${v.unit.unitNo} · ${v.name.en}` : v.name.en,
                zh: v.unit.unitNo ? `${v.unit.unitNo} · ${v.name.zh}` : v.name.zh,
                badge: v.st ? `${v.delivery ? '📬 ' : ''}${presenceIcon(v.st.presence)} ${v.st.stateEn}` : undefined,
                active: v.unit.unitId === cur.selected,
                kind: 'navigate' as const,
                onClick: () => {
                  homePanel = { ...cur, selected: v.unit.unitId };
                  // 47 号 §3.1：点选住户走公共物品级分派（只有一件可直接执行的事就直接做，否则展开该户子菜单）
                  panelInst.activateItemSelection(homePanelConfig(), projectionFor(cur.target.worldX, cur.target.worldY, cur.target.width, cur.target.height));
                },
              })),
          itemSubmenu: picked?.st
            ? {
                itemId: picked.unit.unitId,
                icon: npcAvatar(game, picked.unit.npcId, 56),
                titleEn: picked.unit.unitNo ? `Unit ${picked.unit.unitNo} · ${picked.name.en}` : picked.name.en,
                titleZh: picked.unit.unitNo ? `${picked.unit.unitNo} 室 · ${picked.name.zh}` : picked.name.zh,
                statusEn: picked.st.detailEn ? `${picked.st.stateEn} · ${picked.st.detailEn}` : picked.st.stateEn,
                statusZh: picked.st.detailZh ? `${picked.st.stateZh} · ${picked.st.detailZh}` : picked.st.stateZh,
                onListenTitle: () => {
                  voiceQueue?.speakNoun(picked.name.en, picked.name.zh);
                  showSubtitle(picked.name.en, picked.name.zh, 1600);
                },
                actions: doorActions(picked.unit),
              }
            : null,
          actions: single ? doorActions(single.unit) : [],
        };
      };
      /**
       * 住宅 / 门牌小菜单（43 号 §4.3 / §11.4）：列出这扇门（或这栋楼）的住户与真实状态，
       * 在家可敲门，另有一个「走到门前」（不进入）。一户一菜单，多户（公寓六户 / 双户）用格子 + 二级菜单，不开大框。
       */
      const openHomePanel = (units: readonly HomeUnit[], door: HomeDoor, target: HomePanelTarget, titleEn: string, titleZh: string, icon: string, selectUnitId?: string): void => {
        homePanel = { units, door, target, titleEn, titleZh, icon, selected: selectUnitId ?? (units.length > 1 ? '' : units[0].unitId), signature: '' };
        panelInst.activate(homePanelConfig(), projectionFor(target.worldX, target.worldY, target.width, target.height));
      };
      /** 面板开着的时候有人出门 / 到家（状态变了）才重画，不每帧重建 DOM */
      const refreshHomePanel = (): void => {
        const cur = homePanel;
        if (!cur || !panelInst.isOpen || panelInst.targetId !== cur.target.targetId) return;
        const before = cur.signature;
        const cfg = homePanelConfig();
        if (homePanel!.signature !== before) panelInst.update(cfg, projectionFor(cur.target.worldX, cur.target.worldY, cur.target.width, cur.target.height));
      };
      const openResidencePanel = (b: TownBuildingDef): void => {
        const homes = homeUnitsOfBuilding(b.id);
        // 一栋楼一扇门（独栋 / 公寓）：门就是面板的落点；双户两扇门：落点在立面，各户走自己的门
        const only = b.doors.length === 1 ? HOME_DOORS.find((d) => d.id === b.doors[0].id) : undefined;
        const door = only ?? HOME_DOORS.find((d) => d.unitIds.includes(homes[0]?.unitId ?? '')) ?? HOME_DOORS[0];
        openHomePanel(
          homes, door,
          { targetId: `bld_${b.id}`, worldX: b.x + b.width * 0.5, worldY: buildingBaseY(b) + 20, width: b.width, height: b.height + 30 },
          b.en, b.zh, b.icon,
        );
      };
      /**
       * 门牌小菜单（43 号 §4.3 / §11.4）：这块牌子属于哪一户、此刻在不在家。
       * 独栋 / 双户的门牌就是那一户；公寓墙上的单元门牌打开公寓入口的菜单——六个单元分开列、按单元敲门，先选中这一户。
       */
      const openDoorplatePanel = (p: TownPropDef): void => {
        const unit: HomeUnit | undefined = homeUnitOf(p.residents?.[0] ?? p.unitId ?? '');
        const door = unit ? HOME_DOORS.find((d) => d.id === unit.doorAnchorId) : undefined;
        if (!unit || !door) return;
        const units = HOME_UNITS.filter((u) => u.doorAnchorId === door.id);
        const single = units.length === 1;
        openHomePanel(
          units,
          door,
          { targetId: `prop_${p.id}`, worldX: p.x, worldY: p.y - 70, width: 70, height: 60 },
          single ? unit.doorLabelEn : door.labelEn,
          single ? unit.doorLabelZh : door.labelZh,
          '🪧',
          unit.unitId,
        );
      };

      // ── 景物：母版 + 实例；装饰不吞点击，可互动的 few 件走统一面板 ──
      const propNodes = new Map<string, SVGGElement>();
      const shopSigns: ReturnType<typeof bindShopSign>[] = [];
      const canopies: Array<{ el: SVGGElement; front: ProjectedOccluder; fading: boolean }> = [];
      // 50 号 §6.2：4 处公共动物小屋和其余立体景物同层参与 Y 排序与屏外裁剪
      for (const p of [...props.upright, ...props.shelters]) {
        const g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', 'tw-prop');
        g.setAttribute('data-prop', p.id);
        g.setAttribute('data-kind', p.kind);
        g.setAttribute('transform', `translate(${p.x} ${p.y})`);
        const artEl = document.createElementNS(SVG_NS, 'g');
        artEl.setAttribute('pointer-events', 'none');
        artEl.innerHTML = propRefs(renderTownPropInner(p));
        g.appendChild(artEl);
        const shop = SHOP_SIGN[p.id];
        if (shop) {
          const sign = artEl.querySelector<SVGGElement>('[data-sign-text]');
          if (sign) shopSigns.push(bindShopSign(shop, g, sign));
        }
        const bounds = townPropBounds(p);
        const interactive = p.kind === 'town.doorplate' || Boolean(TOWN_OBSERVATIONS[p.kind]) || isBusStopPropKind(p.kind);
        if (interactive) {
          g.classList.add('is-interactive');
          g.setAttribute('role', 'button');
          g.setAttribute('tabindex', '0');
          g.setAttribute('aria-label', `${p.en ?? ''} ${p.zh ?? ''}`);
          // 装饰部分一律不参与命中，只有这块透明热区可点：点树叶不会吞掉地面点击
          const hit = document.createElementNS(SVG_NS, 'rect');
          const pad = p.kind === 'town.doorplate' && p.variant ? 0 : 8;
          hit.setAttribute('x', ((bounds?.offsetX ?? -20) - pad).toFixed(1));
          hit.setAttribute('y', ((bounds?.offsetY ?? -30) - pad).toFixed(1));
          hit.setAttribute('width', ((bounds?.width ?? 40) + pad * 2).toFixed(1));
          hit.setAttribute('height', ((bounds?.height ?? 36) + pad * 2).toFixed(1));
          hit.setAttribute('fill', 'transparent');
          g.appendChild(hit);
          const activateProp = (e: Event) => {
            e.stopPropagation();
            if (!busGrounded()) return;
            game.audio.click();
            if (p.kind === 'town.doorplate') openDoorplatePanel(p);
            // 公交站的站牌 / 线路牌 / 候车亭：交给公交运行时（走到等候点 → 选线路和目的站）
            else if (isBusStopPropKind(p.kind) && p.busStopId) {
              busCtl?.tapStopProp({ id: p.id, kind: p.kind, busStopId: p.busStopId, x: p.x, y: p.y, width: bounds?.width ?? 60, height: bounds?.height ?? 40 });
            } else openPropPanel(p, bounds?.width ?? 60, bounds?.height ?? 40);
          };
          g.addEventListener('click', activateProp);
          g.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateProp(e); }
          });
        } else {
          g.style.pointerEvents = 'none';
        }
        // 树冠淡出：人物走到大树后面时树冠变透；48 号 §8 的树上串灯和树冠是同一组，灯珠跟着一起淡
        if (p.kind === 'town.tree.blossom' || p.kind === 'town.tree.shade' || p.kind === 'park.tree_string') {
          const canopy = g.querySelector<SVGGElement>('.tw-canopy');
          const host = p.treeId ? props.byId(p.treeId) : p;
          if (canopy && host) {
            const box = treeCrownBox(host);
            canopies.push({ el: canopy, fading: false, front: {
              x: host.x, y: host.y, sortY: host.y, order: 0,
              bounds: { offsetX: box.x0, offsetY: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 },
            } });
          }
        }
        propNodes.set(p.id, artEl);
        renderer.add(
          // 门牌挂在墙上：脚点与建筑墙基同高，深度优先级抬到建筑立面之上（同一 sortY 时后画）
          { id: `prop_${p.id}`, assetId: p.kind, layer: 'y-sorted', x: p.x, y: p.y, sortY: p.kind === 'town.bench' ? p.y + (p.solid?.y ?? 0) : p.y, visible: true, depthPriority: p.kind === 'town.pond' ? -1 : p.kind === 'town.doorplate' ? 1 : 0, bounds: bounds ?? undefined },
          { root: g, artEl, parkOffscreen: !!bounds },
        );
        if (p.kind === 'town.bench' && p.rot === 180 && p.solid) {
          const back = document.createElementNS(SVG_NS, 'g');
          back.innerHTML = propRefs('<use href="#twp_bench_back"/>');
          back.setAttribute('pointer-events', 'none');
          back.setAttribute('data-bench-back', p.id);
          renderer.add({ id: `back_${p.id}`, assetId: p.kind, layer: 'y-sorted', x: p.x, y: p.y,
            sortY: p.y + p.solid.y + p.solid.h, visible: true, bounds: bounds ?? undefined }, { root: back });
        }
      }
      const seatTakenByNpc = (benchId: string, seat: number): boolean => {
        for (const id of RESIDENT_IDS) {
          const leg = npcLayer.viewOf(id)?.placement.leg;
          if (leg?.kind === 'act' && leg.seat && leg.seat.benchId === benchId && leg.seat.seat === seat) return true;
        }
        return false;
      };
      const benchSeatOwner = (benchInstanceId: string): SceneEntityRef => ({ sceneId: 'town', kind: 'station', id: benchInstanceId });
      const townBenchSeatSpec = (p: TownPropDef): SeatSpec => {
        const layout = townBenchLayout(p.rot === 180);
        const instanceId = `town:prop_${p.id}`;
        return {
          id: `town-seat:${p.id}`,
          instanceId,
          owner: benchSeatOwner(instanceId),
          noun: { en: p.en ?? 'Bench', zh: p.zh ?? '长椅' },
          seatKind: layout.contact.kind,
          surfaceY: p.y + layout.surfaceY,
          voiceDefId: 'garden-bench',
        };
      };
      seatSession = new SeatSessionController({
        actorId: 'player',
        interaction,
        occupancy: runtimeInst.occupancy,
        geometry: townGeometry,
        mapId: TOWN_MAP_ID,
        grid: () => navGrid,
        isCurrent: () => busGrounded() && runtimeInst.lifecycle === 'active',
        isSeatTakenByOther: (spec, anchorId) => {
          const m = /^seat_(\d+)$/.exec(anchorId);
          if (!m) return true;
          return seatTakenByNpc(spec.instanceId.replace(/^town:prop_/, ''), Number(m[1]));
        },
        actor: {
          get pos() { return walker.pos; },
          applySeated: (s) => {
            walker.setPose(s.x, s.y, s.facing, { lock: true });
            showSubtitle('Sit down and rest for a while.', '坐下来歇一会儿吧～', 2200);
          },
          applyStanding: (exit, facing) => {
            walker.setPose(exit.x, exit.y, facing, { lock: false });
          },
        },
        onChange: (a) => {
          seated = a !== null;
          const m = a ? /^seat_(\d+)$/.exec(a.anchorId) : null;
          seatedBenchSeat = a && m ? `${a.spec.instanceId.replace(/^town:prop_/, '')}:${Number(m[1])}` : null;
        },
        onBusy: () => {
          game.audio.gentle();
          toast('两个座位都有人啦～', 'gentle');
        },
        onRejected: (_spec, messageEn) => {
          if (messageEn) {
            game.audio.gentle();
            showSubtitle(messageEn, '这个位子有人啦，换一个吧～', 2000);
          }
        },
      });
      myScope.own(() => { seatSession?.dispose(); seatSession = null; });
      const benchSeatAvailable = (p: TownPropDef, seat: number): boolean =>
        seatSession ? seatSession.seatAvailable(townBenchSeatSpec(p), `seat_${seat}`) : false;
      /** 66 号图3：小镇长椅入座统一委托公共 SeatSessionController（新凳子带 seat 锚点即可复用） */
      const sitOnBench = (p: TownPropDef): void => {
        seatSession?.sit(townBenchSeatSpec(p));
      };
      const openPropPanel = (p: TownPropDef, width: number, height: number): void => {
        const actions: ObjectMenuAction[] = [];
        const look = TOWN_OBSERVATIONS[p.kind];
        if (!look) return;
        const propSpeech = p.kind.startsWith('town.flowerbed.') ? { en: 'flower', zh: '花' }
          : p.en && p.zh ? { en: p.en, zh: p.zh } : undefined;
        let subtitle: { en: string; zh: string } | undefined = look.en && look.zh ? { en: look.en, zh: look.zh } : undefined;
        const icon = look.icon;
        if (p.kind === 'town.bench') {
          const free = ([1, 2] as const).filter((n) => benchSeatAvailable(p, n));
          if (free.length) {
            actions.push({
              id: `sit_${p.id}`, icon: '🪑', en: 'Sit and Rest', zh: '坐下休息一会儿',
              onClick: () => sitOnBench(p),
            });
          } else {
            actions.push({ id: `full_${p.id}`, icon: '🪑', en: 'Both Seats Are Taken', zh: '两个座位都有人啦', disabled: true, onClick: () => undefined });
          }
        } else if (p.kind === 'town.store_sign') {
          const shop = SHOP_SIGN[p.id];
          subtitle = shopOpen(shop) ? { en: `Open · ${formatMinuteOfDay(worldClock.settings.hours[shop].openMinute)} – ${formatMinuteOfDay(worldClock.settings.hours[shop].closeMinute)}`, zh: '营业中' } : closedHint(shop);
        }
        const visit = (actionId: string, perform: () => void): void => {
          const id = `${TOWN_MAP_ID}:prop_${p.id}`;
          const choice = chooseNearestEntityStand(townGeometry, TOWN_MAP_ID, {
            instanceIds: [id], kinds: ['approach'], from: walker.pos, grid: navGrid,
            accept: anchorId => anchorId === look.anchor,
          });
          const point = choice && [choice.stand, ...choice.alternates].find(candidate =>
            canOccupy(candidate, PLAYER_FOOTPRINT, townGeometry.queryMapColliders(
              TOWN_MAP_ID, sweepQueryBounds(candidate, { x: 0, y: 0 }, PLAYER_FOOTPRINT),
            )));
          if (!point) return showSubtitle("I can't reach that spot.", '那里过不去，换个地方试试吧～', 1800);
          interaction.run({
            actorId: 'player', target: { sceneId: 'town', kind: 'station', id },
            actionId, stand: point, faceX: p.x,
            isCurrent: () => busGrounded() && runtimeInst.lifecycle === 'active',
            perform: () => { perform(); return true; },
          });
        };
        if (p.kind === 'town.wayfinding_sign') {
          actions.push({ id: 'ask_park', icon: '🗺️', en: "Where's the Park?", zh: '去公园怎么走？',
            onClick: () => visit('ask_park', () => street.pointToPark()) });
        }
        actions.push({
          id: `look_${p.id}`, icon: '👀',
          en: p.kind === 'town.store_sign' ? 'Walk Over and Check' : 'Walk Over and Look',
          zh: p.kind === 'town.store_sign' ? '走过去看看营业牌' : '走过去看看',
          onClick: () => visit(`look_${p.id}`, () => {
            if (!street.inspect(p) && subtitle) showSubtitle(subtitle.en, subtitle.zh, 2800);
          }),
        });
        panelInst.activate(
          {
            targetId: `prop_${p.id}`,
            worldX: p.x,
            worldY: p.y,
            titleEn: p.en ?? 'Scenery',
            titleZh: p.zh ?? '景物',
            icon,
            subtitleEn: subtitle?.en,
            subtitleZh: subtitle?.zh,
            languageMode: lang(),
            onListenNoun: propSpeech ? () => voiceQueue?.speakNoun(propSpeech.en, propSpeech.zh) : undefined,
            speakNounOnActivate: true,
            actions,
          },
          projectionFor(p.x, p.y, width, height),
        );
      };

      // ── 隐藏的发现星星：走过去收集 ──
      const starIds = new Set<string>();
      const paintDiscoveries = (): void => {
        const list = game.content.raw.scenes.discoveries.filter((d) => d.scene === 'town' && !game.s.progress.discovered.includes(d.id));
        for (const id of [...starIds]) {
          if (!list.some((d) => d.id === id)) {
            renderer.remove(`star_${id}`, true);
            starIds.delete(id);
          }
        }
        for (const d of list) {
          if (starIds.has(d.id)) continue;
          // 隐藏星星的内容坐标是按扩建前的世界写的：仍按原 4200×3500 换算，世界变大不改变它们的落点
          const sx = Math.round(d.x * TOWN_LEGACY_WORLD.w);
          const sy = Math.max(150, Math.min(TOWN_LEGACY_WORLD.h - 70, Math.round(d.y * TOWN_LEGACY_WORLD.h)));
          const g = document.createElementNS(SVG_NS, 'g');
          g.setAttribute('class', 'town-2d-star');
          g.setAttribute('data-discovery', d.id);
          g.setAttribute('role', 'button');
          g.setAttribute('tabindex', '0');
          g.setAttribute('aria-label', `Hidden star ${d.hint}`);
          const radius = 22;
          g.innerHTML = `<circle r="${radius}" fill="transparent"/>${starMarkup(10, '#FDE047', '#FFFFFF')}`;
          g.addEventListener('click', (e: Event) => {
            e.stopPropagation();
            if (!busGrounded()) return;
            game.audio.sparkle();
            interaction.run({
              actorId: 'player',
              target: { sceneId: 'town', kind: 'station', id: `${TOWN_MAP_ID}:star_${d.id}` },
              actionId: 'collect_discovery',
              stand: { x: sx, y: sy + 18 },
              faceX: sx,
              isCurrent: () => runtimeInst.lifecycle === 'active',
              perform: () => {
                collectDiscovery(d.id);
                return true;
              },
            });
          });
          renderer.add({ id: `star_${d.id}`, assetId: 'town.star', layer: 'y-sorted', x: sx, y: sy, sortY: sy, visible: true, depthPriority: 3,
            bounds: { offsetX: -radius, offsetY: -radius, width: 2 * radius, height: 2 * radius } }, { root: g });
          starIds.add(d.id);
        }
      };
      const collectDiscovery = (id: string): void => {
        void game.emit({ type: 'find', discovery: id }).then(() => {
          if (root.isConnected) paintDiscoveries();
        });
        game.speakAction('You found a hidden star!');
        showSubtitle('You found a hidden star!', '找到了一颗藏起来的星光！');
      };

      // ── 公园动物：真实物种，按 50 号 §6.2 共享避雨占用簿与错峰恢复，绝不说话 ──
      const animalShelters = townAnimalShelters(props);
      const shelterOccupancy = new OccupancyManager();
      let animalWeatherGoodSince: number | null = null;
      const animals: AnimalState[] = [];
      for (const a of TOWN_PARK_ANIMALS) {
        if (!game.content.petDef(a.species)) continue;
        const node = createPetActorNode(game.content, { kind: a.species }, {
          content: game.content,
          cls: 'room-pet town-animal',
          hit: { x: -30, y: -56, width: 60, height: 64 },
          attrs: { 'data-town-animal': a.id, role: 'button', tabindex: '0', 'aria-label': `${a.en} ${a.zh}` },
          assetKey: `town.animal.${a.id}`,
        });
        node.root.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          if (!busGrounded()) return;
          game.audio.click();
          const lower = a.en.toLowerCase();
          panelInst.activate(
            {
              targetId: `animal_${a.id}`,
              worldX: ax0(a),
              worldY: a.y,
              titleEn: a.en,
              titleZh: a.zh,
              icon: '🐾',
              languageMode: lang(),
              onListenNoun: () => {
                game.audio.petCall(a.species);
                showSubtitle(a.en, a.zh, 1600);
              },
              actions: [
                {
                  id: `watch_${a.id}`, icon: '👀', en: 'Watch Gently', zh: '悄悄看看它',
                  onClick: () => {
                    const st = animals.find((x) => x.state.def.id === a.id)?.state;
                    const ax = st?.x ?? a.x;
                    const ay = st?.y ?? a.y;
                    walkThen({ x: ax - 52, y: ay + 6 }, { faceX: ax, alternates: [{ x: ax + 52, y: ay + 6 }, { x: ax, y: ay + 54 }] }, () => {
                      game.audio.petCall(a.species);
                      showSubtitle(`Look at the cute ${lower}!`, `看呀，这只${a.zh}真可爱！`, 2400);
                    });
                  },
                },
              ],
            },
            projectionFor(ax0(a), ay0(a), 72, 74),
          );
        });
        renderer.add(
          { id: `animal_${a.id}`, assetId: `town.animal.${a.id}`, layer: 'y-sorted', x: a.x, y: a.y, sortY: a.y, visible: true, facing: 'down', bounds: { offsetX: -36, offsetY: -64, width: 72, height: 74 } },
          actorSubparts(node),
        );
        animals.push({ state: createTownAnimalState(a), node });
      }
      const ax0 = (a: TownParkAnimalDef): number => animals.find((x) => x.state.def.id === a.id)?.state.x ?? a.x;
      const ay0 = (a: TownParkAnimalDef): number => animals.find((x) => x.state.def.id === a.id)?.state.y ?? a.y;

      // ── 居民投影：会话级时间线按现实时间驱动 ──
      worldNpcs.scheduleCompile();
      let focusNpc: string | null = null;
      let handoffRecipient: string | null = null;
      let enteredTownMealAccess = false;
      const townMealGeneration = game.sessionGeneration;
      myScope.own(() => {
        if (game.sessionGeneration !== townMealGeneration) return;
        if (handoffRecipient) worldNpcs.resume(handoffRecipient, 'talk');
        if (enteredTownMealAccess) void leaveKitchen(game, 'town');
      });
      const park = TOWN_ZONES.find((zone) => zone.id === 'garden_park')!;
      const picnicPosition = (): Vec2 | null => {
        if (!myScope.active || !busGrounded() || walker.walking || seated) return null;
        const { x, y } = walker.pos;
        const center = { x, y: y + 20 };
        const corners = [
          { x: x - 37, y: center.y - 12 }, { x: x + 37, y: center.y - 12 },
          { x: x - 37, y: center.y + 12 }, { x: x + 37, y: center.y + 12 },
        ];
        return corners.every((p) => p.x >= park.minX && p.x <= park.maxX && p.y >= (park.minY ?? 0) &&
          p.y <= (park.maxY ?? TOWN_WORLD_H) && surfaceAt(p.x, p.y) === 'grass' && isPixelPassable(navGrid, p.x, p.y)) ? center : null;
      };
      let picnicOpen = false;
      myScope.own(bindTownPicnic(game, {
        canOpen: () => !picnicOpen && Boolean(picnicPosition()),
        open(bagId) {
          if (picnicOpen) return;
          picnicOpen = true;
          void (async () => {
            try {
              const { openPicnicStage, picnicMeals } = await import('../../activities/home/diningStage');
              const center = picnicPosition();
              const stack = picnicMeals(game, bagId)[0];
              if (!center || !stack) {
                picnicOpen = false;
                return;
              }
              const { renderDishSVG } = await import('../../renderers/kitchen/foodStages');
              if (!myScope.active) return;
              const blanket = document.createElementNS(SVG_NS, 'g');
              blanket.setAttribute('pointer-events', 'none');
              blanket.setAttribute('data-town-picnic-set', 'true');
              blanket.innerHTML = '<rect x="-36" y="-11" width="72" height="22" rx="5" fill="#ec9996" stroke="#fff3e0" stroke-width="2"/><path d="M-33-5H33M-33 4H33M-22-9V9M0-9V9M22-9V9" fill="none" stroke="#ffd4d0" stroke-width="3"/>';
              if (HOME_DISH_MAP.has(stack.sku)) {
                blanket.append(svgNode(renderDishSVG(stack.sku, stack.dishLook?.look), { x: '-18', y: '-16', width: '36', height: '32' }));
              } else {
                const snack = document.createElementNS(SVG_NS, 'text');
                snack.setAttribute('text-anchor', 'middle');
                snack.textContent = displayNameOfItem(stack.itemKind, stack.sku).icon;
                blanket.append(snack);
              }
              renderer.add({
                id: 'town:picnic', assetId: 'town.picnic', layer: 'y-sorted', x: center.x, y: center.y,
                sortY: center.y - 24, visible: true, bounds: { offsetX: -38, offsetY: -17, width: 76, height: 33 },
              }, { root: blanket });
              openPicnicStage(game, myScope, {
                bagId,
                canContinue: () => {
                  const current = picnicPosition();
                  return Boolean(current && Math.hypot(current.x - center.x, current.y - center.y) < 6);
                },
                onTick: (tick) => runtimeInst.onTick(tick),
                onClose: () => {
                  picnicOpen = false;
                  renderer.remove('town:picnic', true);
                },
              });
            } catch {
              picnicOpen = false;
              renderer.remove('town:picnic', true);
              if (myScope.active) toast(label('Could not spread the picnic.', '现在不能铺开野餐垫。'), 'info');
            }
          })();
        },
      }));
      // 在车上时居民看不见主角：招呼、让路、上门排队都当作「附近没有玩家」
      const BUS_OFFSTAGE: Vec2 = { x: -9999, y: -9999 };
      const npcLayer = new SceneNpcLayer({
        renderer,
        outdoorFor: (id,placement) => street.outdoorFor(id,placement),
        gestureFor: id => socialGesture?.(id),
        idleFacingFor: id => street.gestureFacingFor(id),
        mapId: 'town',
        content: game.content,
        diagnostics: runtimeInst.diagnostics,
        playerPos: () => (busGrounded() ? walker.pos : BUS_OFFSTAGE),
        footsteps: { layer: () => footprints, visible: (x, y) => runtimeInst.isWorldPointOnScreen(x, 64, y),
          surface: surfaceAt, distant: (x, y) => !runtimeInst.isWorldPointOnScreen(x, -120, y),
          snow: () => worldEnvironment.snapshot.memory.snow >= FOOTPRINT_SNOW_THRESHOLD },
        resolveResidentLook: (id, nowMs) => resolveEffectiveNpcLook(game.content, id, game.hasProfile ? game.s : null, nowMs),
        seatContact: ({ benchId }) => {
          const bench = props.byId(benchId);
          return bench?.kind === 'town.bench' ? townBenchLayout(bench.rot === 180).contact : undefined;
        },
        seatAccess: {
          collision: playerCollision,
          grid: () => navGrid,
          instanceOf: ({ benchId }) => {
            const bench = props.byId(benchId);
            return bench?.kind === 'town.bench' ? townBenchSeatSpec(bench).instanceId : undefined;
          },
        },
        seatTaken: (benchId, seat) =>
          seatedBenchSeat === `${benchId}:${seat}` ||
          runtimeInst.occupancy.statusOf(occupancySlotKey(benchSeatOwner(`town:prop_${benchId}`), `seat_${seat}`)) !== 'free',
        onTap: (id) => {
          if (!busGrounded()) return;
          game.audio.click();
          openNpcPanel(id);
        },
      });
      // SceneNpcLayer 已选好居民侧前方的站位。再围绕它找最近点，可能停在对话/递餐距离以外。
      const walkToResident = (id: string) => (target: Vec2, onArrive: () => void, onCancel: () => void) =>
        walkThen(target, { faceX: npcLayer.viewOf(id)?.x ?? target.x, strictArrival: true, onCancel }, onArrive);
      const offerMeal = (id: string): void => {
        if (handoffRecipient || !myScope.active || !residentAcceptsMeal(id, 'town')) {
          if (myScope.active) toast(label('Maybe later', '现在不方便'), 'info');
          return;
        }
        const meals = carriedHumanMeals(game);
        if (!meals.length) {
          toast(label('Bring a prepared meal in your bag.', '在包里备一份做好的菜。'), 'info');
          return;
        }
        const beginHandoff = (stackId: string) => {
          if (!myScope.active || !residentAcceptsMeal(id, 'town')) return;
          npcLayer.approach(id, {
            walkTo: walkToResident(id),
            onArrive: (live) => {
              const canHandOff = () => {
                const recipient = npcLayer.viewOf(live.id);
                return Boolean(myScope.active && busGrounded() && !walker.walking && recipient &&
                  Math.hypot(walker.pos.x - recipient.x, walker.pos.y - recipient.y) <= GREET_REACH &&
                  residentAcceptsMeal(live.id, 'town'));
              };
              if (handoffRecipient) {
                if (handoffRecipient !== live.id) worldNpcs.resume(live.id, 'talk');
                return;
              }
              if (!canHandOff()) {
                worldNpcs.resume(live.id, 'talk');
                return;
              }
              handoffRecipient = live.id;
              void (async () => {
                try {
                  enteredTownMealAccess = true;
                  const access = await enterKitchen(game, 'town');
                  if (!myScope.active) return;
                  if (!access.ok) {
                    toast(label(access.messageEn, access.messageZh), 'info');
                    return;
                  }
                  if (canHandOff() && await giftCarriedMeal(game, stackId, live.id) && myScope.active) {
                    game.audio.pop();
                    showSubtitle('Thank you!', `${live.nameZh} 收下了一份菜。`, 2000);
                  }
                } catch {
                  if (myScope.active) toast(label('Could not confirm the handoff.', '赠餐结果还没有确认。'), 'info');
                } finally {
                  handoffRecipient = null;
                  if (myScope.active && game.sessionGeneration === townMealGeneration) worldNpcs.resume(live.id, 'talk');
                }
              })();
            },
            onUnreachable: () => toast(label('I cannot reach them here.', '现在走不到那里。'), 'info'),
          });
        };
        if (meals.length === 1) {
          beginHandoff(meals[0].stackId);
        } else {
          const chooser = openModal({
            title: 'Offer a plate · 送一份菜',
            content: h('div', { class: 'meal-controls' }, ...meals.map((stack) => {
              const meta = displayNameOfItem(stack.itemKind, stack.sku);
              return candyBtn(label(meta.en, meta.zh), 'cream', () => {
                chooser.close();
                beginHandoff(stack.stackId);
              });
            })),
          });
        }
      };
      const openNpcPanel = (id: string): void => {
        const view = npcLayer.viewOf(id);
        if (!view) return;
        // 招手停步：点中正在走动、且在可招呼距离内的居民，对方立刻停下转身等待
        if (view.walking && Math.hypot(view.x - walker.pos.x, view.y - walker.pos.y) <= HAIL_RANGE) {
          worldNpcs.pause(id, 'hail', worldClock.now() + HAIL_WAIT_MS);
        }
        const activity = ACTIVITY_LABEL[view.activity];
        panelInst.activate(
          {
            targetId: `npc_${id}`,
            worldX: view.x,
            worldY: view.y - 8,
            titleEn: view.nameEn,
            titleZh: view.nameZh,
            icon: '💬',
            subtitleEn: [view.titleEn, activity.en].filter(Boolean).join(' · '),
            subtitleZh: [view.titleZh, activity.zh].filter(Boolean).join(' · '),
            languageMode: lang(),
            onListenNoun: () => {
              voiceQueue?.speakNoun(view.nameEn, view.nameZh);
              showSubtitle(view.nameEn, view.nameZh, 1600);
            },
            actions: [
              {
                id: `talk_${id}`, icon: '👋', en: 'Walk & Talk', zh: '走过去打招呼',
                onClick: () => {
                  focusNpc = id;
                  npcLayer.approach(id, {
                    walkTo: walkToResident(id),
                    onArrive: (live) => greetResident(live),
                    onUnreachable: () => {
                      game.audio.gentle();
                      showSubtitle("I can't reach them right now.", '现在走不过去，等一下再找 TA 吧～', 2000);
                    },
                  });
                },
              },
              ...street.contextActions(view),
              ...(residentAcceptsMeal(id, 'town') && carriedHumanMeals(game).length > 0
                ? [{
                  id: `gift_meal_${id}`, icon: '🍽️', en: 'Offer a Plate', zh: '送一份菜',
                  onClick: () => offerMeal(id),
                }]
                : []),
            ],
          },
          projectionFor(view.x, view.y - 8, 76, 124),
        );
      };
      const greetResident = (view: NpcView): void => {
        const inReach = () => {
          const live = npcLayer.viewOf(view.id);
          return myScope.active && busGrounded() && !walker.walking && live &&
            Math.hypot(live.x - walker.pos.x, live.y - walker.pos.y) <= GREET_REACH;
        };
        if (!inReach()) {
          worldNpcs.resume(view.id, 'talk');
          showSubtitle("I can't reach them right now.", '现在走不过去，等一下再找 TA 吧～', 2000);
          return;
        }
        worldNpcs.pause(view.id, 'talk', worldClock.now() + 15000);
        openResidentDialogue(view, () => Boolean(inReach()));
      };
      const openResidentDialogue = (view: NpcView, inReach: () => boolean): void => {
        const npcId = view.id;
        const line = residentTownLines[npcId];
        const activity = line?.activity;
        const actions = residentQuestActions(game, 'town', npcId, { runtime: runtimeInst, renderer });
        const chat = knockLineOf(npcId);
        let topic: { en: string; zh: string } = line ?? chat;
        if (activity === 'puzzle') {
          // 已有拼图只恢复对应实例；否则优先镇长首次挑战，并保留同一居民承接的舞台挑战。
          const challenges = (game.content.questCatalog.byNpc.get(npcId) ?? [])
            .filter(t => t.kind === 'challenge' && t.scene === 'town' &&
              t.steps.some(step => step.type === 'activity' && step.mode === 'puzzle'));
          const active = availableActivity(game, 'puzzle');
          const completed = challenges.some(t => t.npc === npcId && storyDone(game.s.progress, t.id));
          if (completed) topic = chat;
          if (active) {
            actions.push({
              id: 'resume_puzzle', icon: '🧩', en: 'Finish Picture', zh: '继续拼图',
              onClick: () => {
                if (availableActivity(game, 'puzzle')?.questId === active.questId) openPuzzle(game, true);
              },
            });
          } else {
            for (const t of challenges.sort((a, b) => Number(b.npc === npcId) - Number(a.npc === npcId))) {
              if (!canStart(t, game.s, game.content).ok) continue;
              const primary = t.npc === npcId;
              actions.push({
                id: t.id, icon: '🧩', en: primary ? "Mayor’s Puzzle" : 'Picture Puzzle',
                zh: primary ? '镇长的魔法拼图' : '舞台拼图',
                onClick: async () => {
                  if (availableActivity(game, 'puzzle') || !canStart(t, game.s, game.content).ok) return;
                  if (!(await game.do({ type: 'startQuest', templateId: t.id })) || !inReach()) return;
                  const bound = availableActivity(game, 'puzzle');
                  if (bound && game.s.quests.some(q => q.questId === bound.questId && q.templateId === t.id)) openPuzzle(game, true);
                },
              });
            }
          }
          actions.push({
            id: 'free_puzzle', icon: '✨', en: completed ? 'Play Again' : 'Free Puzzle',
            zh: completed ? '再拼一次' : '自由拼图', onClick: () => openPuzzle(game),
          });
        } else if (activity === 'sorting') {
          actions.push(
            { id: 'sort', icon: '🎀', en: 'Tidy Up', zh: '一起整理', onClick: () => openSorting(game, 'sort', false) },
            { id: 'find', icon: '🔍', en: 'Find Objects', zh: '场景找物', onClick: () => openSorting(game, 'find', false) },
          );
        } else if (activity) {
          const destination = TOWN_BUILDINGS.find(b => b.id === activity);
          if (destination) actions.push({
            id: activity, icon: '👣', en: "Let's Play", zh: '一起去玩', onClick: () => enterBuilding(destination),
          });
        } else if (line) {
          actions.push({
            id: 'tip', icon: '💡', en: 'Local Tip', zh: '小镇小贴士',
            onClick: () => {
              game.speakPrompt(line.en);
              showSubtitle(line.en, line.zh, 4300);
            },
          });
        }
        actions.push({
          id: 'chat', icon: '💬', en: 'Chat', zh: '聊聊天',
          onClick: () => {
            // 交付要明确点选。日常闲聊仍能推进原有问候任务，不能顺便完成一条故事。
            if (!residentQuestOffers(game.content, game.s, 'town', npcId).some(o => o.kind === 'delivery')) {
              void game.emit({ type: 'talk', npc: npcId });
            }
            game.speakPrompt(chat.en);
            showSubtitle(chat.en, `${view.nameZh}：${chat.zh}`, 3900);
            worldNpcs.pause(npcId, 'talk', worldClock.now() + 6000);
          },
        });
        panelInst.activate({
          targetId: `dialogue_${npcId}`, worldX: view.x, worldY: view.y - 8,
          titleEn: view.nameEn, titleZh: view.nameZh, icon: npcAvatar(game, npcId, 56),
          subtitleEn: topic.en, subtitleZh: topic.zh, languageMode: lang(), wrapLabels: true,
          onListenNoun: () => {
            game.speakEn(topic.en);
            showSubtitle(topic.en, topic.zh, 3900);
          },
          actions: actions.map(action => ({ ...action, onClick: () => {
            if (!inReach()) return;
            street.conversed(npcId);
            action.onClick();
          } })),
        }, projectionFor(view.x, view.y - 8, 76, 124));
      };

      // ── 四角双语分区导航：只移动镜头，不传送人物 ──
      const navInst = new SceneZoneNavigation({
        scope: myScope,
        zones: TOWN_ZONES,
        mode: 'corners',
        initialZoneId: pairedArrival?.zoneId ?? returnTarget?.zoneId ?? 'civic_plaza',
        onNavigate: (zone) => {
          panelInst.close();
          // 镜头去了别处：之前点过的那一下不能再算双击
          groundTaps.clear();
          const target = focusZoneCamera2D(zone, runtimeInst.camera.metrics);
          runtimeInst.setCameraTarget2D(target.x, target.y);
        },
        onCancelNavSpeech: () => {
          voiceQueue?.clearPending();
          game.voice.stop();
        },
        onSpeakZone: (zone) => {
          game.speakAction(zone.en);
          showSubtitle(zone.en, zone.zh, 1800);
        },
      });
      zoneNav = navInst;
      stageEl.appendChild(navInst.el);

      // ── 只读定位（43 号 §14.4）：星光手机联系人详情的「Where? 在哪儿」——
      // 只把镜头平滑移到该居民此刻的真实位置（和四角分区导航是同一套纯镜头移动），不传送、不加速、不改日程 ──
      myScope.own(
        onResidentLocate('town', (_npcId, x, y) => {
          panelInst.close();
          groundTaps.clear();
          const target = focusPointCamera2D(x, y, runtimeInst.camera.metrics);
          runtimeInst.setCameraTarget2D(target.x, target.y);
        }),
      );

      // ── 被动只读的屏外主角提示 ──
      const offInst = new OffscreenPlayerIndicator({
        scope: myScope,
        onFindPlayer: () => {
          game.audio.click();
          groundTaps.clear();
          const pt = focusPointCamera2D(walker.pos.x, walker.pos.y, runtimeInst.camera.metrics);
          runtimeInst.setCameraTarget2D(pt.x, pt.y);
        },
      });
      stageEl.appendChild(offInst.el);

      // ── 手势仲裁：拖动只平移镜头；点地面走路 ──
      let ptrActive = false;
      let ptrId = -1;
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastY = 0;
      let panned = false;
      const gestureAt = (e: PointerEvent, rotationDeg: 0 | 90) => arbitratePointerGesture({
        insideMenu: false,
        hitDraggableItem: false,
        hitPlayerActor: false,
        allowCameraPan: true,
        allowYPan: true,
        dxClient: e.clientX - startX,
        dyClient: e.clientY - startY,
        rotationDeg,
      });
      // 橱窗是建筑内独立的控件。按下和松手必须命中同一控件，拖镜后即使浏览器漏发 click 也只激活一次。
      const buildingControl = (hit: Element) => svg.contains(hit) ? hit.closest('[data-window-word], [data-town-building]') : null;
      let pressedBuilding: Element | null = null;
      bindPointerReleases(myScope, {
        accepts: e => isDirectPointer(e) && e.target instanceof Element && !!buildingControl(e.target),
        onPress: e => { pressedBuilding = buildingControl(e.target as Element); },
        onCancel: () => {
          if (!pressedBuilding) return;
          pressedBuilding = null;
          ptrActive = false;
          groundTaps.clear();
        },
        onRelease: e => {
          const target = pressedBuilding;
          pressedBuilding = null;
          if (!target || !ptrActive || e.pointerId !== ptrId) return 'suppress';
          ptrActive = false;
          groundTaps.clear();
          if (panned || gestureAt(e, viewportCtrl?.current.rotationDeg ?? 0).claim !== 'tap') return 'suppress';
          return { target, resolve: buildingControl };
        },
      });
      // A touch swipe may not synthesize a click. Clear its latch before a *new*
      // pointerdown reaches a control that stops bubbling (zone buttons, asides).
      myScope.listen(stageEl, 'pointerdown', ev => {
        if ((ev as PointerEvent).isPrimary) panned = false;
      }, true);
      myScope.listen(stageEl, 'pointerdown', (ev: Event) => {
        const e = ev as PointerEvent;
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        const t = e.target as Element | null;
        if (t?.closest('.object-action-menu, .scene-zone-nav, .offscreen-player-indicator, .bus-hud')) return;
        // 多指：这一下不接，上一击也不再是双击的候选
        if (ptrActive) groundTaps.clear();
        ptrActive = true;
        ptrId = e.pointerId;
        startX = lastX = e.clientX;
        startY = lastY = e.clientY;
        panned = false;
      });
      myScope.listen(window, 'pointermove', (ev: Event) => {
        const e = ev as PointerEvent;
        if (!ptrActive || e.pointerId !== ptrId) return;
        const rot = viewportCtrl?.current.rotationDeg ?? 0;
        const res = gestureAt(e, rot);
        if (panned || res.claim === 'camera_pan') {
          if (!panned) {
            panned = true;
            // 49 号 §3：镜头一动，双击候选立刻作废
            groundTaps.clear();
            panelInst.close();
            // 48 号 §11.7：用户一拖镜头，跟车视角立刻松开（想跟随时可以再点回来）
            busCtl?.releaseFollow();
          }
          const delta = clientDeltaToLogical(e.clientX - lastX, e.clientY - lastY, rot);
          runtimeInst.panCameraByLogical(delta.dx, delta.dy);
        }
        lastX = e.clientX;
        lastY = e.clientY;
      });
      // 在建筑 / 人物上按住拖动镜头后松手，浏览器仍会在同一个元素上触发 click：
      // 捕获阶段拦掉这一下，避免「拖完镜头弹出面板」。下一次按下时 panned 会先归零。
      myScope.listen(stageEl, 'click', (ev: Event) => {
        if (!panned || (ev as MouseEvent).detail === 0) return;
        ev.stopPropagation();
        ev.preventDefault();
        myScope.after(0, () => {
          panned = false;
        });
      }, true);
      myScope.listen(window, 'pointerup', (ev: Event) => {
        const e = ev as PointerEvent;
        if (!ptrActive || e.pointerId !== ptrId) return;
        ptrActive = false;
        if (panned) return;
        const t = e.target as Element | null;
        // 停稳开门的公交车自己处理点击（上车 / 接司机班），不当作点地面
        // 49 号 §3：点建筑、人物、公交、只是关面板，都不是「点了空地」——照旧处理，但断开双击候选
        if (t?.closest('[data-town-building], [data-npc-id], .is-interactive, .town-2d-star, .town-animal, .town-bus[data-tappable="true"], .town-bus-depot-door')) {
          groundTaps.clear();
          return;
        }
        // 人在车上：地面上的点击不走路（要下车请用乘车卡上的「下车」）
        if (!busGrounded()) {
          groundTaps.clear();
          return;
        }
        if (panelInst.isOpen) {
          groundTaps.clear();
          panelInst.close();
          return;
        }
        const rect = stageEl.getBoundingClientRect();
        const rotated = viewportCtrl?.current.rotated ?? false;
        const lx = rotated ? e.clientY - rect.top : e.clientX - rect.left;
        const ly = rotated ? rect.right - e.clientX : e.clientY - rect.top;
        // 坐着的时候点地面 = 起身再走；49 号 §3：同一个地面入口里识别双击（第二击只升级为跑，不重新分派）
        standUp();
        groundTap(
          walker,
          groundTaps,
          { x: lx, y: ly, at: performance.now(), map: 'town', pointer: pointerKind(e) },
          (req) => {
            const target = runtimeInst.logicalPxToWorld(lx, ly);
            return walker.moveTo(busCtl?.platformLanding(target) ?? target, req);
          },
          speakGait,
        );
      });

      const hudBottomOf = (): number => {
        const hud = document.querySelector<HTMLElement>('.top-hud');
        return hud ? Math.ceil(hud.offsetTop + hud.offsetHeight) : 56;
      };
      // 主角离屏指示器要的 HUD 下沿：只在视口变了、以及每秒一次的巡检里重算。每帧去读 offsetHeight 会逼浏览器在
      // 帧中间先强制排版一次，提交之后浏览器还要再排一次（43 号 A5 采样：这一处占主线程约 5%）
      let hudBottom = 56;
      viewportCtrl = new LandscapeViewportController({
        scope: myScope,
        onChange: () => {
          const st = viewportCtrl?.current;
          if (!st) return;
          runtimeInst.setViewport(st.logicalW, st.logicalH);
          hudBottom = Math.min(96, hudBottomOf());
          navInst.setHudBottom(hudBottomOf());
          busCtl?.setHudBottom(hudBottomOf());
        },
      });
      const st0 = viewportCtrl.current;
      const m0 = runtimeInst.setViewport(st0.logicalW, st0.logicalH);
      const focus0 = focusPointCamera2D(walker.pos.x, walker.pos.y, m0);
      runtimeInst.setCameraTarget2D(focus0.x, focus0.y, true);
      hudBottom = Math.min(96, hudBottomOf());
      navInst.setHudBottom(hudBottomOf());

      myScope.own(
        game.subscribe(() => {
          if (root.isConnected) {
            refreshWindowDolls();
            refreshBuildingState();
            paintDiscoveries();
          }
        }),
      );
      paintDiscoveries();

      // ── 公交（48 号）：四辆车、站点交互、乘车与司机班都在 TownBusController 里 ──
      // 车辆模拟每次进小镇新建一次并按绝对时间摆好初始位置；控制器的一切资源挂在场景作用域上
      // 路网编译不出合法路线时这里是 null：小镇照常可玩，只是暂时没有公交（不白屏）
      // A passenger still follows the real camera. Only publish its viewport while the
      // exterior is on screen, including the frame in which it becomes visible again.
      let wCamX = Number.NaN;
      let wCamY = Number.NaN;
      let wCamW = Number.NaN;
      let wCamH = Number.NaN;
      const syncExteriorCamera = (): void => {
        const camRect = runtimeInst.getCameraViewRect();
        renderer.setCameraRect(camRect, true);
        if (camRect.x !== wCamX || camRect.y !== wCamY || camRect.width !== wCamW || camRect.height !== wCamH) {
          wCamX = camRect.x;
          wCamY = camRect.y;
          wCamW = camRect.width;
          wCamH = camRect.height;
          weatherLayer.setViewport(camRect.x, camRect.y, camRect.width, camRect.height, null);
        }
      };
      const busSim = createTownBusSim(worldClock.now());
      if (busSim) {
        busCtl = new TownBusController({
          readEquippedBags,
          participants: worldNpcs,
          weather: weatherLayer.el,
          syncExteriorCamera,
          voice: voiceQueue.interactionPort(),
          onAskAboutPark: question => street.askAboutPark(question),
          game,
          scope: myScope,
          stageEl,
          svg,
          runtime: runtimeInst,
          renderer,
          panel: panelInst,
          walker,
          pet: petFollower,
          playerCollision,
          petCollision,
          sim: busSim,
          scopeRefs: propRefs,
          projectionFor,
          walkThen,
          subtitle: showSubtitle,
          lang,
        });
        busCtl.setHudBottom(hudBottomOf());
        busCtl.start(worldClock.now());
      }

      // ── 50 号 §7.2 / §9：真实天气 / 魔法天气的粒子、晨雾、积雪 / 湿润 / 积水材质（纯 CSS 变量，零整图重建）──
      let weatherSurfaceKey = '';
      const applyWeather = (): void => {
        const snapshot = worldEnvironment.snapshot;
        const ph = snapshot.effective.phenomenon;
        stageWrap.dataset.weather = weatherKindOf(snapshot.effective);
        stageWrap.dataset.magicWeather = snapshot.magic ? 'true' : 'false';
        stageWrap.dataset.weatherPrecip = ph === 'rain' || ph === 'snow' || ph === 'sleet' ? '1' : '0';
        svg.dataset.townSnow = String(snapshot.levels.snow);
        svg.dataset.townWet = String(snapshot.levels.wet);
        svg.dataset.townPuddle = String(snapshot.levels.puddle);
        const plan = weatherFxPlan(snapshot.effective, {
          minuteOfDay: townMinute(),
          wet: snapshot.memory.wet,
          reducedMotion: !motionOn(),
        });
        weatherLayer.setPlan(plan);
        game.audio.setWeatherAmbient(weatherAmbientModeOf(plan));
        // 公交行车灯：白天雨雪雾强度 ≥ 1 开灯
        busCtl?.applyLighting(townMinute(), shopOpen('bus_company'), snapshot.effective);
        const sKey = surfaceVisualKey(snapshot.memory);
        if (sKey !== weatherSurfaceKey) {
          weatherSurfaceKey = sKey;
          for (const [k, v] of Object.entries(townWeatherStyleVars(snapshot.memory))) {
            svg.style.setProperty(k, v);
          }
        }
      };
      myScope.own(worldEnvironment.subscribe(() => applyWeather()));

      // ── 昼夜 / 路灯 / 窗灯：时间边界才更新 ──
      let lightKey = '';
      let outdoorVisualKey = '';
      const applyLighting = (): void => {
        const minute = townMinute();
        const companyOpen = shopOpen('bus_company');
        // 48 号的车灯与公园景观灯有自己的一套边界（core/scene/busLighting）；50 号接入有效天气开白天雨雪雾行车灯
        busCtl?.applyLighting(minute, companyOpen, worldEnvironment.snapshot.effective);
        applyWeather();
        const ov = computeOutdoorVisualState(minute, worldEnvironment.snapshot.effective);
        outdoorVisualKey = applyOutdoorStyleVars(svg, ov, outdoorVisualKey);
        let openMask = 0;
        for (const shop of SHOP_IDS) openMask = openMask * 2 + Number(shopOpen(shop));
        const key = `${lightingKey(minute)}|${worldClock.settingsRevision}|${openMask}`;
        if (key === lightKey) return;
        lightKey = key;
        const lighting = computeLighting(minute);
        svg.dataset.townMinute = String(Math.floor(minute));
        svg.dataset.townPhase = lighting.phase;
        svg.dataset.townLamp = String(Math.round(lighting.streetLamp * 20));
        // 夜色是柔和的靛蓝绘本暮色：整体透明度封顶在 0.5 左右，人物 / 路牌 / 门户始终看得清
        svg.style.setProperty('--tw-dark', (lighting.darkness * 0.6).toFixed(3));
        svg.style.setProperty('--tw-lamp', lighting.streetLamp.toFixed(3));
        svg.style.setProperty('--tw-home', lighting.homeWindow.toFixed(3));
        svg.style.setProperty('--tw-interior', lighting.interior.toFixed(3));
        for (const shop of SHOP_IDS) svg.style.setProperty('--tw-shop-' + shop, shopOpen(shop) ? '1' : '0');
        // 营业牌：现实营业状态与下次开门时间
        for (const { shop, root, status, hours } of shopSigns) {
          const open = shopOpen(shop);
          const subEn = open
            ? `${formatMinuteOfDay(worldClock.settings.hours[shop].openMinute)} – ${formatMinuteOfDay(worldClock.settings.hours[shop].closeMinute)}`
            : `Opens ${formatMinuteOfDay(minute + minutesUntilNextOpen(shop, minute, worldClock.settings.hours))}`;
          const title = open ? 'OPEN · 营业中' : 'CLOSED · 已打烊';
          setAttrIfChanged(status, 'fill', open ? '#047857' : '#B91C1C');
          if (status.textContent !== title) status.textContent = title;
          if (hours.textContent !== subEn) hours.textContent = subEn;
          root.classList.toggle('is-closed', !open);
        }
        refreshBuildingState();
      };
      applyLighting();
      myScope.own(worldClock.onClockChange(applyLighting));

      const street:TownLifeController = new TownLifeController({
        game, scope: myScope, stage: stageEl, runtime: runtimeInst, voice: voiceQueue, roads: roadNet, props,
        get grid() { return navGrid; },
        ground: groundFx, fx, lights, renderer, propNodes, buildings: buildingArt, breadDisplays, subtitle: showSubtitle,
        player: () => walker.pos, pet: () => petDef ? petFollower.motion : undefined,
        duck: () => animals.find(a => a.state.def.species === 'duck' && a.state.phase === 'roam')?.state,
        grounded: busGrounded, vehicles: () => busCtl?.vehicles ?? [], shelters:animalShelters,
        viewOf: id => npcLayer.viewOf(id),
        actorNode: id => renderer.getNode(id),
        projection: (actor, other) => runtimeInst.panelProjection({
          worldX: actor.x, worldY: actor.y, targetW: 62, targetH: 112, actor: other,
          compact: viewportCtrl?.current.compact ?? false, rotationDeg: viewportCtrl?.current.rotationDeg ?? 0,
          safeInsets: viewportCtrl?.current.safeInsets,
        }),
        walking: () => walker.walking,
        blocked: () => {
          const stage = runtimeInst.actions.currentOf('player')?.stage;
          return Boolean(ptrActive || busCtl?.busy || seated || panelInst.isOpen || handoffRecipient
            || walker.jogging || runtimeInst.lifecycle !== 'active'
            || stage && stage !== 'settled' && stage !== 'cancelled' && stage !== 'failed');
        },
        activate: (object, id, point, canUse, perform) => {
          const [en, zh, icon] = object === 'kite' ? ['Kite', '风筝', '🪁'] : ['Puddle', '水洼', '💦'];
          game.audio.click();
          panelInst.activate({
            targetId: id, worldX: point.x, worldY: point.y, titleEn: en, titleZh: zh, icon, languageMode: lang(),
            onListenNoun: () => voiceQueue?.speakNoun(en, zh), speakNounOnActivate: true,
            actions: [{ id: 'play_' + object, icon, en: object === 'kite' ? 'Fly the Kite' : 'Splash',
              zh: object === 'kite' ? '放风筝' : '踩水洼', onClick: () => {
                interaction.run({
                  actorId: 'player', target: { sceneId: 'town', kind: 'station', id: 'town:' + id },
                  actionId: 'play_' + object, stand: stand('town:' + id), faceX: point.x, reachTolerance: 5,
                  isCurrent: () => busGrounded() && runtimeInst.lifecycle === 'active' && canUse(),
                  perform: () => { perform(); return true; },
                });
              } }],
          }, projectionFor(point.x, point.y, 36, 36));
        },
      });
      socialGesture = id => street.gestureFor(id);

      // ── 主循环：模拟 → 相机 → 居民 / 宠物 / 动物 → 统一提交 ──
      const humanBounds = actorWorldBounds('human');
      const person = (p: Vec2): ProjectedOccluder => ({ x: p.x, y: p.y, sortY: p.y, order: 1, bounds: humanBounds });
      let previousOcclusion = '';
      let lightAt = 0;
      let homePanelAt = 0;
      runtimeInst.onTick((dtMs) => {
        // 角色已经关掉、场景还没来得及卸载（回角色选择、会话被吊销、晚安模式）：这一帧什么都不做。
        // 下面的脚印采样要读当前角色的造型与宠物，读「没有角色」会抛错，把路由打断——页面就停在没有角色的小镇里。
        if (!game.hasProfile) return;
        const nowMs = worldClock.now();
        const realNowMs = worldClock.realNow();
        const allowMotion = motionOn();
        walker.tick(dtMs);
        debugLayer?.sync();
        // 宠物：公共跟随策略；主人落座时在旁边停下等候；主人在车上时宠物也在车上（不追车、不落地）
        if (!seated && busGrounded()) if (petDef) petFollower.tick(dtMs, walker.pos, walker.facing);
        // 公园动物：50 号 §6.2 共享避雨策略 + 49 号物种步速（雨雪进公共动物小屋，鸭先上岸，雨停 5 分钟后错峰恢复）
        const envSnap = worldEnvironment.snapshot;
        street.setWeather(envSnap,localDaySeconds(nowMs).seconds/60);
        const envTemp = envSnap.realKnown ? (envSnap.real?.temperatureC ?? null) : envSnap.effectiveTemperatureC;
        if (isWeatherWelcoming(envSnap.effective, envTemp)) {
          if (animalWeatherGoodSince === null) animalWeatherGoodSince = realNowMs;
        } else {
          animalWeatherGoodSince = null;
        }
        const animalWeather = {
          nowMs: realNowMs,
          condition: envSnap.effective,
          temperatureC: envTemp,
          goodForMs: animalWeatherGoodSince !== null ? Math.max(0, realNowMs - animalWeatherGoodSince) : 0,
          allowMotion,
        };
        for (const entry of animals) {
          const a = entry.state;
          // 57-B：动物按小镇导航格 + 实体注册表走（树干 / 小屋 / 喷泉挡得住，荷花池放行），不再直线插值穿过去
          stepTownAnimal(a, dtMs, animalShelters, shelterOccupancy, animalWeather, townAnimalWorld);
          if (entry.node.root.dataset.shelterPhase !== a.phase) {
            entry.node.root.dataset.shelterPhase = a.phase;
          }
          if (a.shelterId) {
            if (entry.node.root.dataset.shelterId !== a.shelterId) entry.node.root.dataset.shelterId = a.shelterId;
          } else if (entry.node.root.dataset.shelterId !== undefined) {
            delete entry.node.root.dataset.shelterId;
          }
        }
        // 居民：按现实时间投影
        npcLayer.sync(nowMs, dtMs);
        // 48 号公交：推进四辆车、消化到站 / 上下车事件、同步车身（附近行人 = 主角、宠物和靠近车的居民）
        const npcViews = npcLayer.views();
        // 性能对照（§9）可以关掉公交运行时来量无车基线：默认一直是开的
        if (runtimeSwitches.bus) busCtl?.tick(dtMs, nowMs, npcViews);
        street.tick(dtMs, nowMs, npcViews, allowMotion);
        const onBus = !busGrounded();
        // 在候车椅上坐着的人上了车：座位让出来，但走位锁留给公交控制器（人物在车上不走路）
        if (onBus && seated) {
          seatSession?.standUp({ reposition: false });
        }
        // 47 号 §6：真实落脚采样（主角 / 宠物 / 在场居民 / 公园动物），只有连续位移才产印；屏外不生成、不补
        // 48 号 §5 / §11.3：乘车、驾驶、上下车对齐都不接入落脚采样——在车上时主角和宠物根本不上报，
        // 落地后从那一刻的落脚点重新开始
        const fpNow = performance.now();
        // 49↔50 联动：户外地表积雪 S ≥ 15 时脚印自动切为浅冷灰蓝雪地压痕色
        const snowOnGround = envSnap.memory.snow >= FOOTPRINT_SNOW_THRESHOLD;
        const onScreen = (x: number, y: number): boolean => runtimeInst.isWorldPointOnScreen(x, 64, y);
        if (onBus) {
          for (const key of ['player','pet']) footprints.track({key, kind: key==='pet'?game.s.pet.kind:'human_shoe', x:walker.pos.x,y:walker.pos.y,moving:false,visible:false,surface:'none',attached:true,discontinuity:'portal'}, fpNow);
        } else {
          footprints.track(
            {
              key: 'player',
              kind: humanFootprintKindOf(game.s.profile.outfit, game.content),
              x: walker.pos.x,
              y: walker.pos.y,
              moving: walker.walking && !seated,
              attached: seated,
              surface: surfaceAt(walker.pos.x, walker.pos.y),
              visible: onScreen(walker.pos.x, walker.pos.y),
              // 49 号 §5.1：步态决定步距（走 24 / 跑 34 / 蹦跳 26），沿这一帧真实经过的路径点落印
              gait: walker.gait,
              trace: walker.motion.trace,
              snow: snowOnGround,
            },
            fpNow,
          );
          if (petDef) {
            const petDuckInPond = game.s.pet.kind === 'duck' && isPointInTownPond(petFollower.motion.x, petFollower.motion.y);
            footprints.track(
              {
                key: 'pet',
                kind: game.s.pet.kind,
                x: petFollower.motion.x,
                y: petFollower.motion.y,
                moving: (petFollower.motion.frameTravel?.screen ?? 0) > 0.01, gait: petFollower.motion.jogging ? 'run' : 'walk', actionAnim: petFollower.animation,
                swimming: petDuckInPond,
                attached: seated,
                surface: petDuckInPond ? 'water' : surfaceAt(petFollower.motion.x, petFollower.motion.y),
                visible: onScreen(petFollower.motion.x, petFollower.motion.y),
                trace: petFollower.motion.trace,
                snow: snowOnGround,
              },
              fpNow,
            );
          }
        }
        for (const entry of animals) {
          const a = entry.state;
          const duckInPond = a.def.species === 'duck' && isPointInTownPond(a.x, a.y);
          const surface = duckInPond ? 'water' : surfaceAt(a.x, a.y);
          footprints.track(
            {
              key: `animal:${a.def.id}`,
              kind: a.def.species,
              distant: !runtimeInst.isWorldPointOnScreen(a.x, -120, a.y),
              x: a.x,
              y: a.y,
              moving: a.moving,
              swimming: duckInPond,
              attached: a.phase === 'sheltered' && !duckInPond && Boolean(a.shelterId),
              surface,
              visible: onScreen(a.x, a.y),
              snow: snowOnGround,
            },
            fpNow,
          );
          if (duckInPond) {
            if (entry.node.root.dataset.anim !== 'swim') entry.node.root.dataset.anim = 'swim';
          } else if (entry.node.root.dataset.anim === 'swim') {
            delete entry.node.root.dataset.anim;
          }
          renderer.update(`animal_${a.def.id}`, {
            x: a.x,
            y: a.y,
            gait: footprints.gaitOf('animal:' + a.def.id),
            sortY: a.y,
            facing: a.moving ? (Math.abs(a.dx) >= Math.abs(a.dy) ? (a.dx >= 0 ? 'right' : 'left') : a.dy < 0 ? 'up' : 'down') : 'down',
            flipX: a.moving && a.dx < 0 ? -1 : 1,
            walking: a.moving || duckInPond,
          });
        }
        // 主角：外观只在换装 / 坐姿变化时重画
        const art=playerLook(!onBus && !walker.walking && street.watering('player'));
        const key = humanActorArtKey(art);
        if (key !== playerArtKey) {
          playerArtKey = key;
          updateHumanArt(renderer, 'player', game.content, art, key);
        }
        const walking = walker.walking;
        // 49 号 §5：走和跑不再整身起伏，腿脚 / 手臂由步态（与脚印同一个相位）局部更新
        renderer.update('player', {
          x: walker.pos.x,
          y: walker.pos.y,
          sortY: seatSession?.active?.sortY ?? walker.pos.y,
          facing: seatSession?.active?.facing ?? walker.facingDir,
          flipX: walker.facingDir === 'left' ? -1 : 1,
          walking,
          jogging: walker.jogging,
          skipping: walking && walker.skipping,
          poseLocked: seated,
          // 坐着时姿态锁定，不再让步态快照的朝向覆盖坐姿朝向（与银行一致）
          gait: seated || onBus ? null : footprints.gaitOf('player'),
        });
        const petWalking = (petFollower.motion.frameTravel?.screen ?? 0) > 0.01;
        if (petDef) {
          paintCompanion?.();
          renderer.update('pet', {
            x: petFollower.motion.x,
            y: petFollower.motion.y,
            gait: footprints.gaitOf('pet'),
            sortY: petFollower.motion.y,
            facing: petFollower.motion.facingDir,
            flipX: petFollower.motion.facingDir === 'left' ? -1 : 1,
            walking: petWalking,
            jogging: petFollower.motion.jogging,
          });
        }
        const m = runtimeInst.camera.metrics;
        if (!busCtl?.insideCabin) syncExteriorCamera();
        const curZone = zoneForCamera2D(runtimeInst.camera.x, runtimeInst.camera.y, m, TOWN_ZONES);
        if (curZone) navInst.setCurrentZone(curZone);
        // 人在车上：屏外指示器不指人（主角此刻不在地面上；车走远了跟车视角 / 手动镜头自己会处理）
        offInst.update({
          hidden: onBus,
          playerLogicalX: (walker.pos.x - runtimeInst.camera.x) * m.scale,
          playerLogicalY: (walker.pos.y - runtimeInst.camera.y) * m.scale,
          stageW: m.stageW,
          stageH: m.stageH,
          isMoving: walking,
          hudBottom,
        });
        // 树冠遮挡：主角或正在招呼的居民走到大树后面时，树冠淡出到 0.45，保留前后层次又不丢视野
        if (focusNpc && !worldNpcs.pauseReason(focusNpc)) focusNpc = null;
        const focus = focusNpc ? npcLayer.viewOf(focusNpc) : undefined;
        const keyOfOcclusion = `${busGrounded() ? walker.pos.x + '/' + walker.pos.y : ''}|${focus?.x}/${focus?.y}`;
        if (keyOfOcclusion !== previousOcclusion) {
          previousOcclusion = keyOfOcclusion;
          const player = busGrounded() ? person(walker.pos) : undefined;
          const other = focus && person(focus);
          for (const c of canopies) {
            const fading = Boolean(player && occludesProjection(c.front, player) || other && occludesProjection(c.front, other));
            if (fading !== c.fading) {
              c.fading = fading;
              c.el.classList.toggle('is-fading', fading);
            }
          }
        }
        if (realNowMs - lightAt > LIGHT_CHECK_MS) {
          lightAt = realNowMs;
          applyLighting();
          // HUD 的高度也可能因为内容变了而变（没有伴随视口变化），跟着这次巡检一起重算
          hudBottom = Math.min(96, hudBottomOf());
          busCtl?.setHudBottom(hudBottom);
        }
        // 住宅 / 门牌小菜单：有人出门、到家或正在回家时状态会变，每秒看一次，变了才重画
        if (realNowMs - homePanelAt > HOME_PANEL_CHECK_MS) {
          homePanelAt = realNowMs;
          refreshHomePanel();
        }
      });

      // 43 号 §7 诊断：进镇的耗时——挂载本身、导航网格、第一帧提交完以后（这时画面已经画出来、可以操作）
      const diag = runtimeInst.diagnostics;
      diag.setMetrics({
        townNavGridMs: navGridMs,
        townMountMs: performance.now() - mountStartedAt,
        townEntities: renderer.entityCount,
        townIndexedEntities: renderer.indexStats.indexed,
        townIndexedCells: renderer.indexStats.cells,
      });
      let frames = 0;
      let navRevision = geometry.geometryRevision(TOWN_MAP_ID);
      runtimeInst.onCommit(() => {
        footprints.commit(performance.now());
        frames += 1;
        // 第一帧已经提交并画出来、循环进入第二帧：从这里算「可交互」
        if (frames === 2) diag.setMetrics({ townEnterToInteractiveMs: performance.now() - mountStartedAt });
        // 57 号 C07：几何版本动了才按注册表重建道路网格（行人掩码一起重算），主角 / 宠物按新网格复核剩下的路
        if (geometry.geometryRevision(TOWN_MAP_ID) === navRevision) return;
        navRevision = geometry.geometryRevision(TOWN_MAP_ID);
        navGrid = buildTownNavGrid(townGeometry);
        walker.setGrid(navGrid);
        petFollower.setGrid(navGrid);
        registerNpcCollision(TOWN_MAP_ID, townGeometry, navGrid);
        townAnimalWorld.grid = navGrid;
      });
      // 57 号 §7：开发构建且网址带 ?collisionDebug=1 时挂碰撞调试图层（import.meta.env.DEV 写在这一行，生产构建整段是死代码）
      if (import.meta.env.DEV) {
        void import('../../ui/scene/navigation/collisionDebug').then((m) => {
          if (runtimeInst.lifecycle === 'disposed' || !svg.isConnected) return;
          debugLayer?.dispose();
          debugLayer = m.loadCollisionDebugLayer(svg, {
            registry: townGeometry,
            mapId: TOWN_MAP_ID,
            footprint: PLAYER_FOOTPRINT,
            actorPos: () => walker.pos,
            path: () => walker.motion.path,
            trace: () => walker.motion.trace ?? [],
            simulation: {
              pause: () => runtimeInst.pauseSimulation(),
              resume: () => runtimeInst.resumeSimulation(),
              step: () => runtimeInst.requestSimulationStep(),
              isPaused: () => runtimeInst.isSimulationPaused(),
            },
          });
        });
      }

      runtimeInst.enter();
      if (notice) toast(notice, 'gentle');
    },

    unmount(): void {
      panel?.close();
      panel = null;
      zoneNav = null;
      voiceQueue = null;
      viewportCtrl = null;
      debugLayer?.dispose();
      debugLayer = null;
      clearNpcCollision(TOWN_MAP_ID);
      runtime?.dispose();
      runtime = null;
      scope?.dispose();
      scope = null;
    },
  };
}
