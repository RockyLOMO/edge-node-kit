import { registerSceneVenue } from '../../core/service/fourVenuesAdapter';
import { bindPetCompanionView } from '../../ui/scene/actor/petCompanionView';
import { venueHoursLabel } from '../../core/service/serviceClocks';
import { MirrorLayer } from '../../ui/scene/rendering/mirrorLayer';
/**
 * 52 号 M3 / M4：星光美容院（Starlight Beauty Salon · #/hair_salon）沉浸式二维物理地图场景。
 *
 * 严格复用公共底层：
 * - SceneRuntime + SceneRenderer + SceneScope + SceneZoneNavigation（四角邻接）+ MapOverview + SceneStatusSlot；
 * - PlayerWalker（49 号步态/双击跑/体力）+ PetFollower（补充 #4：入座/打工自动去宠物等候垫休息，结束/离店恢复跟随）；
 * - SceneNpcLayer（R02 实名居民统一外观解析 + 当前工单临时造型覆层）+ WorldNpcService R01 句柄租约与坐稳校验；
 * - EntityInteractionPanel（47 号单动作直达）+ openCheckoutCounter（受控 beauty_service_purchase / complete_service_work）；
 * - 顾客模式：Anna/镜前选服务 → 4 向 CharacterPreview 免费试造型 → 收银台原子扣款 → 立刻播 "Please take a seat!" 并高亮首张椅子 →
 *   按 wash → style → color → makeup 顺序真实入座动画 + 每完成一区渐进揭示新外观（补充 #3）；
 * - 打工模式：三岗位（洗护助理/发型师/美容师）+ 实名人类顾客借调 + L1/L2/L3 听力与分级提示 + 收银找零（补充 #5 付款面额上限）+ NPC 造型持久化。
 */
import '../../styles/hair_salon/beautySalon.css';
import type { Game } from '../../game';
import type { Scene } from '../../ui/shell';
import type { ItemDef, Look, Outfit } from '../../core/types';
import { isPurchasable } from '../../../../shared/actor/clothing';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import {
  BEAUTY_ROLES,
  BLUSH_CATALOG,
  CLIP_SERVICES,
  EYE_COLOR_CATALOG,
  EYESHADOW_CATALOG,
  HAIR_COLOR_CATALOG,
  HAIRSTYLE_CATALOG,
  LIPS_CATALOG,
  SKIN_CATALOG,
  WASH_SERVICES,
  quoteBeautyServices,
  resolveBeautyService,
  beautyCustomerPaymentDenomCap,
  beautySalaryForTask,
  type BeautyActionKind,
  type BeautyRoleId,
  type BeautyServiceEntry,
  type BeautyZone,
} from '../../../../shared/actor/appearance';
import { formatMinuteOfDay, isShopOpenAtInstant, minutesUntilNextOpen, venueMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import type { CashBagDto, ServiceWorkStepDto, ServiceWorkTaskDto } from '../../../../shared/protocol';
import { cashBagToLegacyWallet, cloneCashBag } from '../../core/economy/currency';
import { adaptiveLevelOf, normalizeMastery, type MasteryState } from '../../core/education/difficulty';
import type { LearningRecord } from '../../core/types';
import { resolveEffectiveNpcLook } from '../../core/actor/humanLooks';
import { equippedBagsViewOfSave } from '../../core/inventory/inventory';
import { makeId } from '../../core/rng';
import type { Vec2 } from '../../core/home/roomNav';
import { clampFloorPoint } from '../../core/home/roomNav';
import { PetFollower, PlayerWalker } from '../../core/scene/movement/actorMovement';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../core/scene/movement/actorFootprints';
import { moveSession } from '../../core/scene/movement/movementIntent';
import {
  BEAUTY_ANCHORS,
  BEAUTY_ARRIVALS,
  BEAUTY_CAMERA_BOUNDS,
  BEAUTY_MAP_ID,
  BEAUTY_PROP_MAP,
  BEAUTY_SEATS,
  BEAUTY_WORLD_H,
  BEAUTY_WORLD_W,
  BEAUTY_ZONES,
  beautyEntityBuild,
  buildBeautyEntityNav,
  buildBeautySalonNavGrid,
  type BeautyPropDef,
  type BeautyPropId,
} from '../../core/scene/hair_salon/beautyMap';
import { humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { consumePortalArrival, preparePortalTransition } from '../../core/scene/mapRegistry';
import { setPortalReturnTarget } from '../../core/scene/navigation/portalReturn';
import { entityAnchorPoint } from '../../core/scene/navigation/worldAnchors';
import { clearNpcCollision, registerNpcCollision } from '../../core/scene/actor/npcRuntime';
import { RESIDENT_SCHEDULES } from '../../core/scene/actor/npcSchedules';
import { worldClock } from '../../core/scene/clock/worldClock';
import { worldEnvironment } from '../../core/scene/weather/worldEnvironment';
import type { BeautyOptionCard } from '../../core/service/serviceWorkOrder';
import { ServiceRegistry } from '../../core/service/serviceRuntime';
import { LEARNING_PROFILES, LearningTaskOrchestrator } from '../../core/service/education';
import {
  SALON_CUSTOMER_CANDIDATES,
  createBeautySettlementAdapter,
  createBeautyWorkSession,
  type BeautyEconomyOutcome,
  type BeautyEconomySubmit,
  type BeautyWorkSession,
  type SalonWorkNotice,
} from '../../core/service/venues/beauty';
import { openCheckoutCounter, type CheckoutItem } from '../../activities/supermarket/checkoutCounter';
import { renderBeautyEffectSvg, renderBeautySalonBackgroundSvg, type BeautyWindowWeather } from '../../renderers/hair_salon/beautySalonScene';
import { economyGateway, shouldUseServerEconomy } from '../../storage/economyGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode, withKeptFocus } from '../../ui/dom';
import { createCharacterPreview } from '../../ui/entry/characterPreview';
import { candyBtn, motionOn, closeModal, hasOpenModal, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { triggerCelebration } from '../../ui/motion/celebration';
import { LandscapeViewportController, clientDeltaToLogical } from '../../ui/interaction/landscapeViewport';
import { focusPointCamera2D, focusZoneCamera2D, zoneForCamera2D } from '../../ui/interaction/sceneCamera';
import { FootprintLayer } from '../../ui/scene/movement/footprintLayer';
import { groundTap, GroundTapRecognizer, pointerKind } from '../../ui/scene/interaction/groundTap';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { SceneNpcLayer } from '../../ui/scene/actor/npcProjection';
import { EntityInteractionPanel, type MenuProjection, type ObjectMenuAction } from '../../ui/scene/interaction/objectActionMenu';
import { OffscreenPlayerIndicator } from '../../ui/scene/navigation/offscreenIndicator';
import { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import { SceneRuntime } from '../../ui/scene/sceneRuntime';
import type { CollisionDebugLayer } from '../../ui/scene/navigation/collisionDebug';
import { registerSceneStatusSource, type SceneStatus } from '../../ui/scene/sceneStatusSlot';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { SceneScope } from '../../ui/scope';
import { actorSubparts, updateHumanArt, createHumanActorNode, createPetActorNode, humanActorArtKey, type HumanActorArt, type WorldActorNode } from '../../ui/scene/actor/worldActorNode';
import { worldNpcs, type LeaseHandle } from '../../ui/scene/actor/worldNpcs';
import { showWorldBubble } from '../../ui/interaction/worldBubble';
import { createSceneServiceHost } from '../../ui/scene/service/serviceRuntime';
import { createServiceProjectionBinding, type ServiceProjectionBinding } from '../../ui/scene/service/serviceProjection';
import { createSceneTimedEventsOrNull, watchVenueOpen } from '../../ui/scene/service/serviceEvents';
import type { SceneEntityRef } from '../../core/scene/contracts';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { registerShopVisit } from '../../ui/scene/service/shopVisit';
import { leaseOwnerOf, leaseRoleOf, registerLeaseOwner } from '../../ui/scene/actor/worldNpcs';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ACTION_VOICE: Readonly<Record<BeautyActionKind, readonly [string, string]>> = {
  wash_bubble: ['Wash your hair.', "Let's wash your hair."],
  wash_mask: ['Apply conditioner.', "Let's condition your hair."],
  wash_dry: ['Blow-dry your hair.', "Let's dry your hair."],
  brush: ['Comb your hair.', "Let's brush your hair."],
  'style.cut': ['Cut your hair.', "Let's give you a haircut."],
  'style.braid': ['Braid your hair.', "Let's make braids."],
  'style.curl': ['Curl your hair.', "Let's make some curls."],
  dye: ['Color your hair.', "Let's dye your hair."],
  clip: ['Put on a hair clip.', "Let's add a clip."],
  lips: ['Apply lipstick.', "Let's add some lip color."],
  blush: ['Apply blush.', "Let's add some blush."],
  eyeshadow: ['Apply eyeshadow.', "Let's add some eyeshadow."],
  eyeColor: ['Choose an eye color.', "Let's try a new eye color."],
  removeMakeup: ['Remove the makeup.', "Let's clean your face."],
};

function windowWeatherOf(): BeautyWindowWeather {
  const eff = worldEnvironment.snapshot.effective;
  if (eff.phenomenon === 'rain' || eff.phenomenon === 'sleet') {
    return { skyTop: '#94A3B8', skyBottom: '#CBD5E1', outdoorNote: 'rain' };
  }
  if (eff.phenomenon === 'snow') {
    return { skyTop: '#CBD5E1', skyBottom: '#F1F5F9', outdoorNote: 'snow' };
  }
  if (eff.phenomenon === 'fog') {
    return { skyTop: '#CBD5E1', skyBottom: '#E2E8F0', outdoorNote: 'fog' };
  }
  return { skyTop: '#BAE6FD', skyBottom: '#FEF9C3', outdoorNote: 'clear' };
}

/** 本地（无账号服务端）模式下的顾客付款袋：与 game-server/src/hair_salon/beauty.ts 的 buildCustomerCashBag 同一条规则 */
function buildLocalCustomerCashBag(total: number, mathLevel: 1 | 2 | 3): { totalPaid: number; bag: Partial<CashBagDto> } {
  const cap = beautyCustomerPaymentDenomCap(total, mathLevel);
  if (total <= 0) return { totalPaid: 0, bag: {} };
  if (total <= 5) return { totalPaid: 10, bag: { bill_10: 1 } };
  if (total <= 10) {
    if (cap >= 20 && mathLevel >= 2) return { totalPaid: 20, bag: { bill_20: 1 } };
    return { totalPaid: 10, bag: { bill_10: 1 } };
  }
  if (total <= 20) {
    if (cap >= 50 && mathLevel >= 3) return { totalPaid: 50, bag: { bill_50: 1 } };
    return { totalPaid: 20, bag: { bill_20: 1 } };
  }
  if (total <= 50) return { totalPaid: 50, bag: { bill_50: 1 } };
  const fifties = Math.ceil(total / 50);
  return { totalPaid: fifties * 50, bag: { bill_50: fifties } };
}

/** 本地模式下发一张美容院工单（镜像服务端 issue_service_work 的产物：步骤 / 总价 / 付款袋 / 工资 / 截止时刻） */
function buildLocalBeautyDto(input: {
  readonly taskId: string;
  readonly role: BeautyRoleId;
  readonly npcId: string;
  readonly level: 1 | 2 | 3;
  readonly serviceIds: readonly string[];
  readonly mathLevel: 1 | 2 | 3;
  readonly nowMs: number;
}): ServiceWorkTaskDto | null {
  const quote = quoteBeautyServices([...input.serviceIds], null, { allowSameLook: true, mathCheckoutLevel: 1 });
  if (!quote.ok) return null;
  const customerCash = buildLocalCustomerCashBag(quote.total, input.mathLevel);
  const steps: ServiceWorkStepDto[] = quote.services.map((svc, index) => ({
    index,
    serviceId: svc.id,
    zone: svc.zone,
    actionKind: svc.actionKind,
    price: svc.price,
    done: false,
  }));
  return {
    taskId: input.taskId,
    shop: 'hair_salon',
    role: input.role,
    npcId: input.npcId,
    level: input.level,
    status: 'issued',
    steps,
    total: quote.total,
    customerPaidTotal: customerCash.totalPaid,
    customerPaidBag: customerCash.bag,
    expectedChange: customerCash.totalPaid - quote.total,
    salary: beautySalaryForTask(input.level, input.taskId),
    createdAt: new Date(input.nowMs).toISOString(),
    expiresAt: new Date(input.nowMs + 20 * 60_000).toISOString(),
    completedAt: null,
  };
}

interface PendingCustomerReveal {
  readonly orderId: string;
  readonly services: readonly BeautyServiceEntry[];
  readonly remainingZones: BeautyZone[];
  visibleLook: Look;
  readonly finalLook: Look;
  animating: boolean;
}

/** 打工场景的展示阶段（权威阶段在 59 号服务宿主 / BeautyWorkSession 里，这里只记场景自己的走位表现） */
type SalonWorkPhase = 'idle' | 'arriving' | 'requested' | 'seated' | 'checking_out';

export function hairSalonScene(game: Game): Scene {
  let scope: SceneScope | null = null;
  let activeModal: ModalHandle | null = null;
  let debugLayer: CollisionDebugLayer | null = null;

  return {
    mount(root) {
      const myScope = new SceneScope();
      scope = myScope;
      const charId = game.s.profile.characterId;
      const arrival = consumePortalArrival(charId, 'hair_salon') ?? BEAUTY_ARRIVALS.entry;
      // 布局粗格先只当地板外框用；主角 / 宠物的寻路网格是下面按注册表派生的细格
      let navGrid = buildBeautySalonNavGrid();
      const lang = () => game.s.settings.languageMode;
      const label = (en: string, zh: string) => bilingual(en, zh, lang());

      // ── 世界 DOM / SVG 结构（与公交公司 / 银行 / 超市同一图层与变换契约） ──
      const host = h('div', { class: 'scene-immersive beauty-salon-scene immersive-scene-root', 'data-map-id': 'hair_salon', 'data-beauty-salon-scene': 'true' });
      const stageEl = h('div', { class: 'room-viewport beauty-viewport' });
      const worldEl = h('div', { class: 'beauty-world', style: { width: `${BEAUTY_WORLD_W}px`, height: `${BEAUTY_WORLD_H}px` } });
      const worldSvg = document.createElementNS(SVG_NS, 'svg');
      worldSvg.setAttribute('viewBox', `0 0 ${BEAUTY_WORLD_W} ${BEAUTY_WORLD_H}`);
      worldSvg.setAttribute('width', String(BEAUTY_WORLD_W));
      worldSvg.setAttribute('height', String(BEAUTY_WORLD_H));
      worldSvg.setAttribute('class', 'beauty-world-svg');

      const bgLayer = document.createElementNS(SVG_NS, 'g');
      bgLayer.setAttribute('data-layer', 'environment');
      const groundFxLayer = document.createElementNS(SVG_NS, 'g');
      groundFxLayer.setAttribute('data-layer', 'ground-fx');
      const entityLayer = document.createElementNS(SVG_NS, 'g');
      entityLayer.setAttribute('data-layer', 'y-sorted');
      const highlightLayer = document.createElementNS(SVG_NS, 'g');
      highlightLayer.setAttribute('data-layer', 'highlight');
      const fxLayer = document.createElementNS(SVG_NS, 'g');
      fxLayer.setAttribute('data-layer', 'fx');
      worldSvg.append(bgLayer, groundFxLayer, entityLayer, highlightLayer, fxLayer);

      const bubbleLayer = h('div', { class: 'room-bubble-layer', 'aria-hidden': 'false' });
      worldEl.append(worldSvg);
      stageEl.append(worldEl, bubbleLayer);
      host.append(stageEl);
      mount(root, host);

      const paintBackground = (): void => {
        const bgSvg = svgNode(renderBeautySalonBackgroundSvg(windowWeatherOf()));
        bgLayer.replaceChildren(...Array.from(bgSvg.childNodes));
      };
      paintBackground();

      const runtime = new SceneRuntime({
        sceneId: 'hair_salon',
        sessionId: makeId('hair-salon'),
        scope: myScope,
        cameraBounds: BEAUTY_CAMERA_BOUNDS,
      });
      const renderer = new SceneRenderer({ svg: worldSvg, diagnostics: runtime.diagnostics });
      runtime.attachRenderer(renderer);
      myScope.own(() => renderer.dispose());

      const footprints = new FootprintLayer(groundFxLayer);
      myScope.own(() => footprints.clear());

      const panel = new EntityInteractionPanel(myScope);
      stageEl.appendChild(panel.el);
      myScope.own(() => panel.close());
      const voiceQueue = new SceneVoiceQueue(game, myScope);
      // 59 号 M5：美容院场景接入服务运行层——签发 / 到位 / 验收 / 就绪 / 结算 / 取消 / 恢复都走 BeautyWorkSession，
      // 宿主挂在这一个 SceneRuntime 的循环上（不另开 rAF），顾客租约走 worldNpcs 的统一参与者申请。
      const salonOwner = leaseOwnerOf('hair_salon');
      if (salonOwner) registerLeaseOwner({ ...salonOwner, participantPolicyId: 'hair_salon' });

      const syncCameraSize = (): void => {
        const w = stageEl.clientWidth || viewportCtrl?.current.logicalW || 1180;
        const hPx = stageEl.clientHeight || viewportCtrl?.current.logicalH || 820;
        runtime.setViewport(w, hPx);
      };
      const viewportCtrl = new LandscapeViewportController({
        scope: myScope,
        onChange: () => syncCameraSize(),
      });
      syncCameraSize();

      // ── 业务状态 ──
      let workRole: BeautyRoleId | null = null;
      let workPhase: SalonWorkPhase = 'idle';
      let workSubmitting = false;
      let cancelEndedSilent = false;
      let pendingReveal: PendingCustomerReveal | null = null;
      let playerSeatedZone: BeautyZone | null = null;
      let salonSeatToken: number | null = null;
      let salonInteraction: InteractionLifecycle | null = null;
      const releaseSalonSeatToken = (): void => {
        if (salonSeatToken !== null) {
          runtime.occupancy.releaseToken(salonSeatToken);
          salonSeatToken = null;
        }
      };
      /** 顾客正在走向服务椅（还没入座）：这一段小伙伴也先去等候垫，见 syncPetDocking */
      let headingToSeat = false;
      let petDockedAtMat = false;
      let actionCount = 0;

      const isSalonOpen = (): boolean => isShopOpenAtInstant('hair_salon', worldClock.now(), undefined, worldClock.settings.hours);

      // 59 号 M5：经济提交（服务端走 economyGateway；本地模式由场景内的进程内台账镜像服务端同一口径）
      const localBeautyTasks = new Map<string, ServiceWorkTaskDto>();
      let localBeautySeq = 1;
      const localBeautyFailure = (commandId: string, code: string, messageZh: string, messageEn = messageZh): BeautyEconomyOutcome & { ok: false } => ({
        ok: false,
        commandId,
        code,
        retryable: false,
        offline: false,
        messageEn,
        messageZh,
      });
      const submitBeautyWork: BeautyEconomySubmit = async (command, opts) => {
        if (shouldUseServerEconomy(game)) {
          const res = await economyGateway.submit(game, command, { commandId: opts.commandId, operationId: opts.operationId ?? null });
          return res.ok
            ? { ok: true, detail: res.detail, serverRevision: res.projection.serverRevision }
            : { ok: false, commandId: res.commandId, retryable: res.retryable, offline: res.offline, code: res.code, ...(res.status !== undefined ? { status: res.status } : {}), messageEn: res.messageEn, messageZh: res.messageZh };
        }
        const nowMs = worldClock.now();
        if (command.kind === 'issue_service_work') {
          const taskId = `swt_local_${localBeautySeq++}`;
          const dto = buildLocalBeautyDto({
            taskId,
            role: command.role,
            npcId: command.npcId,
            level: command.level === 3 ? 3 : command.level === 2 ? 2 : 1,
            serviceIds: command.serviceIds,
            mathLevel: command.mathLevel === 3 ? 3 : command.mathLevel === 2 ? 2 : 1,
            nowMs,
          });
          if (!dto) return localBeautyFailure(opts.commandId, 'COMMAND_REJECTED', '暂时无法领取工单，请稍后再试。', 'The work order could not be created.');
          localBeautyTasks.set(taskId, dto);
          return { ok: true, detail: { task: dto, reused: false } };
        }
        if (command.kind === 'advance_service_work') {
          const current = localBeautyTasks.get(command.taskId);
          if (!current) return localBeautyFailure(opts.commandId, 'NOT_FOUND', '找不到这张工单。', 'Work order not found.');
          const nextIndex = current.steps.findIndex((s) => !s.done);
          const step = current.steps[command.stepIndex];
          if (nextIndex !== command.stepIndex || !step || step.serviceId !== command.serviceId) {
            return localBeautyFailure(opts.commandId, 'COMMAND_REJECTED', '步骤顺序不对，请重新看看顾客的要求。', 'The step does not match the current order.');
          }
          const steps = current.steps.map((s, index) => (index === command.stepIndex ? { ...s, done: true } : s));
          const allDone = steps.every((s) => s.done);
          const next: ServiceWorkTaskDto = { ...current, steps, status: allDone ? 'ready_checkout' : 'servicing' };
          localBeautyTasks.set(command.taskId, next);
          return { ok: true, detail: { task: next } };
        }
        if (command.kind === 'complete_service_work') {
          const current = localBeautyTasks.get(command.taskId);
          if (!current) return localBeautyFailure(opts.commandId, 'NOT_FOUND', '找不到这张工单。', 'Work order not found.');
          if (current.status !== 'ready_checkout') return localBeautyFailure(opts.commandId, 'COMMAND_REJECTED', '请先完成顾客的全部服务哦！', 'Please finish the service first.');
          if (command.changeGiven !== current.expectedChange) return localBeautyFailure(opts.commandId, 'COMMAND_REJECTED', '找零不对，请再数一数哦！', 'The change is not right.');
          localBeautyTasks.delete(command.taskId);
          return { ok: true, detail: { taskId: command.taskId, creditedAmount: current.salary } };
        }
        localBeautyTasks.delete(command.taskId);
        return { ok: true, detail: { taskId: command.taskId, status: 'cancelled', reused: false } };
      };

      const adapter = createBeautySettlementAdapter({ submit: submitBeautyWork, nowMs: () => worldClock.realNow() });
      const registry = new ServiceRegistry('production');
      registerSceneVenue(registry, 'hair_salon', adapter);
      const serviceHost = createSceneServiceHost({ venueId: 'hair_salon', scope: myScope, registry, actorId: charId });
      myScope.own(() => serviceHost.dispose());
      // 59 号 F13 / T29：复用超市同一条服务投影绑定（状态槽 / 面板字幕 / 轻提醒），工位高亮与状态槽走 RoleProjection
      const projection: ServiceProjectionBinding = createServiceProjectionBinding(serviceHost, { panel });
      const salonTimedEvents = createSceneTimedEventsOrNull(myScope, {
        nowWallMs: () => serviceHost.serverClock.nowMs(),
        nowWorldMs: () => worldClock.now(),
        nowVisibleMs: () => serviceHost.visibleClock.elapsedMs(),
        paused: () => !serviceHost.visibleClock.isVisible(),
      });

      // 学习编排的镜像对象：同一条规则核心的 learning / mastery，只从已核验的尝试产生学习意图
      const learningMirror: LearningRecord = structuredClone(game.s.learning);
      const masteryMirror: MasteryState = normalizeMastery(structuredClone(game.s.progress.mastery));
      const replaceMirror = <T extends object>(target: T, source: T): void => {
        for (const key of Object.keys(target)) delete (target as Record<string, unknown>)[key];
        Object.assign(target, source);
      };
      const refreshLearningMirrors = (): void => {
        if (!game.hasProfile) return;
        replaceMirror(learningMirror, structuredClone(game.s.learning));
        replaceMirror(masteryMirror, normalizeMastery(structuredClone(game.s.progress.mastery)));
      };
      const reported = new Set<string>();
      const reportPractice = async (): Promise<void> => {
        for (const commit of orchestrator.commits()) {
          if (!game.hasProfile || game.s.profile.characterId !== charId) return;
          if (!commit.committed || !commit.event || reported.has(commit.evidenceId)) continue;
          const { dimension, outcome, evidenceId, event } = commit;
          const { hintsUsed, usedFinalFallback, elapsedSec } = event.payload;
          reported.add(evidenceId);
          const attempt = { independent: outcome === 'independent', hintsUsed: Number(hintsUsed),
            usedFinalFallback: Boolean(usedFinalFallback), elapsedSec: Number(elapsedSec) };
          const skillIds = [...LEARNING_PROFILES[dimension].skillIds];
          if (!await game.do({ type: 'recordDifficulty', dimension, attempt })) {
            reported.delete(evidenceId);
            return;
          }
          if (skillIds.length && game.hasProfile && game.s.profile.characterId === charId) {
            await game.do({ type: 'learning', skillIds, outcome, label: '美容院工单' });
          }
        }
      };
      const orchestrator = new LearningTaskOrchestrator({
        characterId: charId,
        runtime: serviceHost.runtime,
        learning: learningMirror,
        mastery: masteryMirror,
        curriculum: game.s.settings.curriculum,
        recentOrderSignatures: [...(game.s.progress.recentOrderSignatures ?? [])],
      });

      /** 当前工单的顾客租约（按会话工单号索引；取消 / 切图 / 结算都会走对应的释放钩子） */
      const salonLeases = new Map<string, { npcId: string; handle: LeaseHandle }>();
      const pickAvailableCustomerNpc = (nowMs: number): string | null => {
        for (const id of SALON_CUSTOMER_CANDIDATES) {
          if (leaseRoleOf('hair_salon', id, RESIDENT_SCHEDULES) !== 'customer') continue;
          if (worldNpcs.hasLease(id, nowMs)) continue;
          return id;
        }
        return null;
      };

      const session: BeautyWorkSession = createBeautyWorkSession({
        host: serviceHost,
        adapter,
        characterId: charId,
        levelOf: (dimension) => adaptiveLevelOf(game.s.progress.mastery, dimension),
        orchestrator,
        hooks: {
          pickCustomer: () => pickAvailableCustomerNpc(worldClock.now()),
          currentLookOf: (npcId) => {
            const curNpc = resolveEffectiveNpcLook(game.content, npcId, game.hasProfile ? game.s : null, worldClock.now());
            if (!curNpc) return {};
            const fields: Record<string, string | undefined> = {
              skin: curNpc.look.appearance.skin,
              eyes: curNpc.look.appearance.eyes,
              hairStyle: curNpc.look.outfit.hairStyle,
              hairColor: curNpc.look.outfit.hairColor,
              lips: curNpc.look.outfit.lips,
              blush: curNpc.look.outfit.blush,
              eyeshadow: curNpc.look.outfit.eyeshadow,
              crown: curNpc.look.outfit.crown,
            };
            return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
          },
          customerEnter: (task) => {
            const res = worldNpcs.requestParticipant(
              {
                venueId: 'hair_salon',
                taskId: task.taskId,
                kind: 'resident_customer',
                roleId: task.role,
                eligiblePolicyId: 'hair_salon',
                candidates: SALON_CUSTOMER_CANDIDATES,
                stops: [
                  { mapId: BEAUTY_MAP_ID, anchorId: 'hs_entry_in', activity: 'leave', facing: 'right' },
                  { mapId: BEAUTY_MAP_ID, anchorId: 'hs_reception_customer', activity: 'queue', facing: 'up' },
                ],
                final: 'stay',
                ...(task.expiresAtMs !== undefined ? { expiresAtMs: task.expiresAtMs } : {}),
              },
              worldClock.now(),
            );
            if (!res.ok) return false;
            salonLeases.set(task.taskId, { npcId: res.handle.npcId, handle: res.handle });
            workPhase = 'arriving';
            const npcDef = game.content.npcs.get(res.handle.npcId);
            showBubble(
              BEAUTY_ANCHORS.entryIn.x + 60,
              BEAUTY_ANCHORS.entryIn.y - 54,
              `${npcDef?.en ?? res.handle.npcId} is coming in!`,
              `${npcDef?.name ?? res.handle.npcId}走进美容院啦！快去接待区打招呼～`,
              '👋',
            );
            syncStatusSlot();
            syncGuideHighlight();
            return true;
          },
          customerSeat: (taskId, zone) => {
            const lease = salonLeases.get(taskId);
            if (!lease) return;
            const seat = BEAUTY_SEATS[zone];
            const ext = worldNpcs.extendLease(lease.npcId, {
              owner: 'hair_salon',
              handle: lease.handle,
              final: 'stay',
              stops: [
                {
                  mapId: BEAUTY_MAP_ID,
                  anchorId: seat.approachAnchorId,
                  activity: 'sit',
                  facing: seat.facing,
                  seat: { benchId: `hs_${seat.id}`, seat: 1, fallback: seat.approachAnchorId },
                },
              ],
            });
            if (ext.ok) {
              lease.handle = ext.handle;
              workPhase = 'seated';
              syncGuideHighlight();
            }
          },
          customerCheckout: (taskId) => {
            const lease = salonLeases.get(taskId);
            if (!lease) return;
            const ext = worldNpcs.extendLease(lease.npcId, {
              owner: 'hair_salon',
              handle: lease.handle,
              final: 'stay',
              stops: [{ mapId: BEAUTY_MAP_ID, anchorId: 'hs_checkout_customer', activity: 'queue', facing: 'up' }],
            });
            if (ext.ok) lease.handle = ext.handle;
            syncGuideHighlight();
          },
          customerDepart: (taskId) => {
            const lease = salonLeases.get(taskId);
            if (!lease) return;
            worldNpcs.extendLease(lease.npcId, {
              owner: 'hair_salon',
              handle: lease.handle,
              final: 'leave',
              stops: [{ mapId: BEAUTY_MAP_ID, anchorId: 'hs_exit_out', activity: 'leave', facing: 'right' }],
            });
            salonLeases.delete(taskId);
            workPhase = 'idle';
            syncStatusSlot();
            syncGuideHighlight();
          },
          customerLeave: (taskId) => {
            const lease = salonLeases.get(taskId);
            if (lease) worldNpcs.endLease(lease.npcId, lease.handle);
            salonLeases.delete(taskId);
            if (!session.task) {
              workPhase = 'idle';
              workSubmitting = false;
            }
            syncStatusSlot();
            syncGuideHighlight();
          },
          stationRelease: () => undefined,
          actionLockRelease: () => undefined,
          previewReverted: () => {
            syncGuideHighlight();
          },
          notify: (notice) => onSalonWorkNotice(notice),
        },
      });
      myScope.own(() => session.dispose());
      void pickAvailableCustomerNpc;

      const showBubble = (wx: number, wy: number, en: string, zh: string, icon = '✨'): void => {
        const pt = runtime.worldToLogicalPx(wx, wy);
        const stageW = stageEl.clientWidth || viewportCtrl.current.logicalW || 1180;
        const stageH = stageEl.clientHeight || viewportCtrl.current.logicalH || 820;
        showWorldBubble(bubbleLayer, {
          xPct: Math.max(10, Math.min(90, (pt.x / stageW) * 100)),
          yPct: Math.max(12, Math.min(86, (pt.y / stageH) * 100)),
          en,
          zh,
          icon,
          languageMode: lang(),
          scope: myScope,
        });
      };

      const speakToolAction = (kind: BeautyActionKind): void => {
        const pair = ACTION_VOICE[kind];
        const line = pair[actionCount++ % pair.length];
        game.speakAction(line, { interrupt: true });
      };

      // ── 主角与宠物（复用公共 PlayerWalker / PetFollower + 补充 #4 宠物等候垫停靠） ──
      // 57 号 M3 / R1 / M2-1：清单（BEAUTY_PROPS 全量 + 5 件共享设施）整批登记进 SceneRuntime.geometry（卸载随运行时清空），
      // 寻路用按身位膨胀、从注册表派生的细格；走近 / 入座 / 员工位都读注册表里的锚点
      const geometry = runtime.geometry;
      const beautyManifest = beautyEntityBuild();
      for (const def of beautyManifest.defs) geometry.registerDefinition(def);
      geometry.registerEntities(beautyManifest.instances);
      const beautyGeometry = geometry.registry;
      /** 某个道具某个锚点的世界点（approach / staff / seat / portal） */
      const stand = (propId: BeautyPropId, anchorId = 'approach'): Vec2 => entityAnchorPoint(beautyGeometry, `${BEAUTY_MAP_ID}:${propId}`, anchorId) ?? BEAUTY_ANCHORS.entryIn;
      let beautyNav = buildBeautyEntityNav(beautyGeometry);
      navGrid = beautyNav.inflated;
      // 57-B：居民的实体碰撞上下文（在 worldNpcs.prewarm 之前登记）
      registerNpcCollision(BEAUTY_MAP_ID, beautyGeometry, navGrid);
      const startPt = clampFloorPoint(arrival.point, navGrid);
      const walker = new PlayerWalker(startPt, {
        grid: navGrid,
        session: moveSession,
        hooks: {
          // 到不了（当场没路，或者走着走着挤不动 / 离目标太远）：这一程自己带了提示的（入座、收银台）由那边说，其余统一轻声说一句
          onUnreachable: (_pt, own) => {
            if (own) return;
            game.audio.gentle();
            toast('那里过不去，换个位置再试试吧～', 'gentle');
          },
          onWalkStart: (dest) => spawnTapRipple(renderer, dest, (ms, fn) => void myScope.after(ms, fn)),
          onRunStart: (dest) => spawnTapRipple(renderer, dest, (ms, fn) => void myScope.after(ms, fn), true),
        },
      });
      walker.setFacingDir(arrival.facing ?? 'right');
      // 57 号 M1 §3.3：玩家和小屋是同一个身位（PLAYER_FOOTPRINT，半径 11）
      walker.setCollisionContext({ registry: beautyGeometry, mapId: BEAUTY_MAP_ID, footprint: PLAYER_FOOTPRINT, actorId: 'player' });

      // 57 号 H-07：美容院全部设施 / 工位 / 顾客接引 / 门户统一切入 InteractionLifecycle + OccupancyManager
      salonInteraction = new InteractionLifecycle({
        actions: runtime.actions,
        occupancy: runtime.occupancy,
        walk: (req) => {
          if (!req.stand) return 'unreachable';
          const status = walker.walkToPoint(
            { x: req.stand.x, y: req.stand.y },
            req.faceX ?? req.stand.x,
            req.onArrive,
            {
              alternates: req.alternates,
              arrivalFacing: 'look_at',
              onCancel: req.onCancel,
              onUnreachable: req.onUnreachable,
            },
          );
          if (status === 'unreachable') {
            game.audio.gentle();
            toast('那里过不去，换个位置再试试吧～', 'gentle');
          }
          return status;
        },
        voice: voiceQueue.interactionPort(),
      });

      const currentPlayerLook = (): HumanActorArt => {
        const baseLook = pendingReveal
          ? pendingReveal.visibleLook
          : { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit };
        return {
          look: baseLook,
          uniform: workRole ? 'hair_salon' : undefined,
          seated: playerSeatedZone !== null,
          equippedBags: equippedBagsViewOfSave(game.s),
        };
      };

      const playerNode: WorldActorNode & { appearanceKey: string } = createHumanActorNode(game.content, currentPlayerLook(), {
        content: game.content,
        cls: 'room-character beauty-player',
        hit: { x: -24, y: -98, width: 48, height: 102 },
        attrs: { 'data-entity': 'player' },
        assetKey: 'beauty.player',
      });
      playerNode.root.style.pointerEvents = 'none';
      const mirrors = new MirrorLayer();
      mirrors.mount(worldSvg);
      let lastPlayerKey = playerNode.appearanceKey;
      renderer.add(
        { id: 'player', assetId: 'beauty.player', layer: 'y-sorted', x: startPt.x, y: startPt.y, sortY: startPt.y, visible: true, facing: walker.facingDir, neverCull: true },
        actorSubparts(playerNode),
      );

      const petDef = game.content.petDef(game.s.pet.kind);
      const petStart = clampFloorPoint(arrival.petPoint ?? { x: startPt.x - 24, y: startPt.y + 30 }, navGrid);
      const petFollower = new PetFollower(petStart, { species: petDef?.id, grid: navGrid });
      if (petDef) {
        petFollower.setCollisionContext({ registry: beautyGeometry, mapId: BEAUTY_MAP_ID, footprint: PET_FOOTPRINT, actorId: 'pet:follower' });
        myScope.own(() => petFollower.setCollisionContext(undefined));
      }
      const petNode = petDef
        ? createPetActorNode(
            game.content,
            { kind: game.s.pet.kind, accessory: game.s.pet.accessory, color: game.s.pet.color },
            { content: game.content, cls: 'room-pet beauty-pet', attrs: { 'data-entity': 'pet', 'data-beauty-pet': 'true' }, assetKey: 'beauty.pet' },
          )
        : null;
      const paintCompanion = petNode ? bindPetCompanionView(petNode, petFollower, motionOn) : undefined;
      if (petNode) {
        petNode.root.style.pointerEvents = 'none';
        renderer.add(
          { id: 'pet', assetId: 'beauty.pet', layer: 'y-sorted', x: petStart.x, y: petStart.y, sortY: petStart.y, visible: true, facing: 'down', neverCull: true },
          actorSubparts(petNode),
        );
      }

      /**
       * 补充 #4：坐服务椅或进入打工模式时宠物去等候垫安静休息；起身且非打工时恢复跟随。
       * 走向服务椅的那一段也算入座：上一张椅子的服务一结束小伙伴就从等候垫往回跟，顾客紧接着走向下一张椅子时，
       * 它正好从侧面穿到顾客脚前、把人挤离路线（慢机器上端到端实测：被挤到造型椅边上报了去不了）。
       */
      const syncPetDocking = (): void => {
        const shouldDock = playerSeatedZone !== null || headingToSeat || workRole !== null;
        if (shouldDock !== petDockedAtMat) {
          petDockedAtMat = shouldDock;
          if (petNode) petNode.root.dataset.petDocked = shouldDock ? 'true' : 'false';
          if (shouldDock) {
            showBubble(
              BEAUTY_ANCHORS.petWaitingMat.x,
              BEAUTY_ANCHORS.petWaitingMat.y - 36,
              'Your pet is resting on the waiting mat!',
              '小伙伴乖乖去宠物等候垫休息啦～',
              '🐾',
            );
          }
        }
      };

      // ── 实名 NPC 投影（R02 接入统一外观解析 + 当前工单临时覆层） ──
      worldNpcs.prewarm(['anna', 'claire', 'lily', 'leo', 'ethan']);
      const npcLayer = new SceneNpcLayer({
        renderer,
        mapId: 'hair_salon',
        content: game.content,
        diagnostics: runtime.diagnostics,
        playerPos: () => walker.pos,
        footsteps: { layer: () => footprints, visible: (x, y) => runtime.isWorldPointOnScreen(x, 64, y) },
        resolveResidentLook: (npcId, nowMs) => {
          const currentTask = session.task;
          const tempOverlay = currentTask && currentTask.npcId === npcId ? currentTask.tempOverlay : null;
          return resolveEffectiveNpcLook(game.content, npcId, game.hasProfile ? game.s : null, nowMs, tempOverlay);
        },
        attrsFor: (id): Readonly<Record<string, string>> =>
          id === 'anna' ? { 'data-beauty-anna': 'true' } : { 'data-beauty-customer': id },
        onTap: (npcId) => {
          game.audio.click();
          if (npcId === 'anna') {
            handleAnnaTap();
            return;
          }
          if (session.task && session.task.npcId === npcId) {
            handleWorkCustomerTap();
            return;
          }
          const view = npcLayer.viewOf(npcId);
          if (view) {
            showBubble(view.x, view.y - 84, `Hello from ${view.nameEn}!`, `${view.nameZh}来星光美容院做造型啦～`, '💬');
          }
        },
      });

      // ── 椅位引导高亮（补充 #3 付款后高亮首张目标服务椅） ──
      const syncGuideHighlight = (): void => {
        let targetZone: BeautyZone | null = null;
        if (pendingReveal && pendingReveal.remainingZones.length > 0) {
          targetZone = pendingReveal.remainingZones[0];
        } else if (session.task && !session.task.contentLost && (session.stage() === 'active' || session.stage() === 'issued')) {
          const step = session.task.order.steps[session.task.stepIndex];
          if (step) targetZone = step.service.zone;
        }
        highlightLayer.replaceChildren();
        if (!targetZone) return;
        const seat = BEAUTY_SEATS[targetZone];
        const ring = document.createElementNS(SVG_NS, 'ellipse');
        ring.setAttribute('cx', String(seat.sit.x));
        ring.setAttribute('cy', String(seat.sit.y + 8));
        ring.setAttribute('rx', '46');
        ring.setAttribute('ry', '24');
        ring.setAttribute('class', 'beauty-seat-highlight');
        ring.setAttribute('data-guide-highlight', seat.id);
        highlightLayer.appendChild(ring);
      };

      const spawnActionFx = (kind: BeautyActionKind, pt: Vec2, durationMs: number): void => {
        const fx = svgNode(renderBeautyEffectSvg(kind, pt.x, pt.y));
        fxLayer.appendChild(fx);
        if (kind === 'wash_bubble' || kind === 'wash_mask') game.audio.startToolLoop('beauty-wash', 'wash');
        else if (kind === 'wash_dry') game.audio.startToolLoop('beauty-dryer', 'dryer');
        myScope.after(durationMs, () => {
          fx.remove();
          game.audio.stopToolLoop('beauty-wash');
          game.audio.stopToolLoop('beauty-dryer');
        });
      };

      // ── 顶部只读状态槽 & 地图总览 & 四角分区导航 ──
      const statusListeners = new Set<() => void>();
      const localStatus = (): SceneStatus => {
        if (workRole) {
          const roleMeta = BEAUTY_ROLES[workRole];
          const progress = session.progress();
          const progressText = progress ? `${progress.done}/${progress.total}` : '待接单';
          return {
            icon: roleMeta.icon,
            en: `${roleMeta.en} · ${progressText}`,
            zh: `${roleMeta.zh} · ${progressText}`,
          };
        }
        if (pendingReveal && pendingReveal.remainingZones.length > 0) {
          return {
            icon: '✨',
            en: `Salon Service · ${pendingReveal.remainingZones.length} left`,
            zh: `顾客造型中 · 剩 ${pendingReveal.remainingZones.length} 区`,
          };
        }
        return {
          icon: '💇',
          en: isSalonOpen() ? 'Starlight Beauty Salon' : `Closed (${venueHoursLabel('hair_salon')})`,
          zh: isSalonOpen() ? '星光美容院' : `已打烊（${venueHoursLabel('hair_salon')}）`,
        };
      };
      const currentStatus = (): SceneStatus => {
        const projected = projection.status();
        if (projected) {
          // 状态槽的步骤数仍是美容院的领域进度（服务步骤数），岗位 / 阶段 / 工位文案来自公共 RoleProjection
          const progress = workRole ? session.progress() : null;
          return progress && projected.progress ? { ...projected, progress } : projected;
        }
        return localStatus();
      };
      const syncStatusSlot = (): void => {
        for (const fn of statusListeners) fn();
      };
      // 59 号 §6.2：营业开 / 闭是定时事件（只在状态真实变化时触发一次），不在每帧比较时钟
      watchVenueOpen(salonTimedEvents, 'hair_salon', () => syncStatusSlot());
      myScope.own(
        registerSceneStatusSource({
          getStatus: currentStatus,
          subscribe: (fn) => {
            statusListeners.add(fn);
            return () => statusListeners.delete(fn);
          },
        }),
      );

      myScope.own(
        registerMapOverviewProvider(() => {
          const cm = runtime.camera.metrics;
          return {
            mapId: 'hair_salon',
            titleEn: 'Starlight Beauty Salon',
            titleZh: '星光美容院',
            worldBounds: { minX: 0, minY: 0, maxX: BEAUTY_WORLD_W, maxY: BEAUTY_WORLD_H },
            playerPos: { x: walker.pos.x, y: walker.pos.y, facing: walker.facingDir },
            cameraRect: { x: runtime.camera.x, y: runtime.camera.y, w: cm.viewW, h: cm.viewH },
            zones: BEAUTY_ZONES.map((z) => ({
              id: z.id,
              icon: z.icon,
              en: z.en,
              zh: z.zh,
              x: z.minX,
              y: z.minY ?? 0,
              w: z.maxX - z.minX,
              h: (z.maxY ?? BEAUTY_WORLD_H) - (z.minY ?? 0),
            })),
            landmarks: [
              { id: 'anna', icon: '👩', en: 'Anna', zh: '安娜店长', x: BEAUTY_ANCHORS.annaPost.x, y: BEAUTY_ANCHORS.annaPost.y, w: 32, h: 32, kind: 'fixture' as const },
              { id: 'pet_waiting_mat', icon: '🐾', en: 'Pet Mat', zh: '宠物等候垫', x: BEAUTY_ANCHORS.petWaitingMat.x, y: BEAUTY_ANCHORS.petWaitingMat.y, w: 40, h: 30, kind: 'fixture' as const },
            ],
          };
        }),
      );

      const groundTaps = new GroundTapRecognizer();
      const zoneNav = new SceneZoneNavigation({
        scope: myScope,
        zones: BEAUTY_ZONES,
        mode: 'corners',
        initialZoneId: arrival.zoneId ?? 'reception',
        showQuickIndex: false,
        ariaLabel: '星光美容院分区四角导航',
        onNavigate: (zone) => {
          groundTaps.clear();
          const target = focusZoneCamera2D(zone, runtime.camera.metrics);
          runtime.setCameraTarget2D(target.x, target.y);
          game.speakAction(zone.en, { interrupt: true });
        },
        onCancelNavSpeech: () => game.voice.stop(),
      });
      stageEl.appendChild(zoneNav.el);

      const offscreen = new OffscreenPlayerIndicator({ scope: myScope, onFindPlayer: () => undefined });
      stageEl.appendChild(offscreen.el);

      const focusWorldPoint = (wx: number, wy: number, instant = false): void => {
        const target = focusPointCamera2D(wx, wy, runtime.camera.metrics);
        runtime.setCameraTarget2D(target.x, target.y, instant);
        const cur = zoneForCamera2D(runtime.camera.x, runtime.camera.y, runtime.camera.metrics, BEAUTY_ZONES, null);
        if (cur) zoneNav.setCurrentZone(cur);
      };

      const projectionForPoint = (wx: number, wy: number): MenuProjection =>
        runtime.panelProjection({
          worldX: wx,
          worldY: wy,
          targetW: 64,
          targetH: 88,
          actor: walker.pos,
          compact: viewportCtrl.current.compact,
          rotationDeg: viewportCtrl.current.rotationDeg,
        });

      // 初始镜头对准接待区（安娜与接待台完整落在顶部 HUD 下方，且入口与洗头区可见）
      focusWorldPoint(260, 210, true);

      // ───────────────────── M3：顾客模式（镜前预览 + 原子扣款 + 渐进揭示） ─────────────────────

      const openCustomerSalonModal = (): void => {
        if (!isSalonOpen()) {
          const nowMs = worldClock.now();
          const mins = minutesUntilNextOpen('hair_salon', venueMinuteOfDay(nowMs), worldClock.settings.hours);
          const hours = worldClock.settings.hours.hair_salon;
          toast(`星光美容院营业时间 ${formatMinuteOfDay(hours.openMinute)}–${formatMinuteOfDay(hours.closeMinute)}（约 ${mins} 分钟后开门），现在可以先免费照镜子试造型哦`, 'gentle');
        }
        const selectedIds = new Set<string>();
        let activeTab: 'wash' | 'hairStyle' | 'hairColor' | 'makeup' | 'eyes' | 'skin' | 'clip' | 'collection' = 'hairStyle';
        const unlocks = game.content.itemsInCategory('hair').filter(item =>
          (item.slot === 'hairStyle' || item.slot === 'hairColor') && isPurchasable(item));
        let unlock: ItemDef | undefined;
        let previewSkin = game.s.profile.appearance.skin;

        const computePreviewLook = (): Look => {
          const outfit: Outfit = { ...game.s.profile.outfit };
          let eyes = game.s.profile.appearance.eyes;
          if (activeTab === 'collection') {
            if (unlock && (unlock.slot === 'hairStyle' || unlock.slot === 'hairColor')) outfit[unlock.slot] = unlock.id;
            return { appearance: { ...game.s.profile.appearance }, outfit };
          }
          for (const sid of selectedIds) {
            const svc = resolveBeautyService(sid);
            if (!svc?.targetKind || !svc.targetId) continue;
            if (svc.targetKind === 'eyes') eyes = svc.targetId;
            else if (svc.targetKind === 'hairStyle') outfit.hairStyle = svc.targetId;
            else if (svc.targetKind === 'hairColor') outfit.hairColor = svc.targetId;
            else if (svc.targetKind === 'lips') outfit.lips = svc.targetId;
            else if (svc.targetKind === 'blush') outfit.blush = svc.targetId;
            else if (svc.targetKind === 'eyeshadow') outfit.eyeshadow = svc.targetId;
            else if (svc.targetKind === 'crown') outfit.crown = svc.targetId;
          }
          return { appearance: { ...game.s.profile.appearance, skin: previewSkin, eyes }, outfit };
        };

        const preview = createCharacterPreview(
          game.content,
          {
            look: computePreviewLook(),
            themeId: 'strawberry',
            petKind: game.s.pet.kind,
            petColor: game.s.pet.color ?? 'white',
            nickname: game.s.profile.nickname,
            step: 1,
          },
          { onRotate: (_f, en) => game.speakAction(en, { interrupt: true }) },
        );

        const rightCol = h('div', { class: 'beauty-modal-right' });
        const content = h('div', { class: 'beauty-customer-modal', 'data-beauty-customer-modal': 'true' }, preview.root, rightCol);

        const redrawPreview = () => preview.update({
          look: computePreviewLook(), themeId: 'strawberry', petKind: game.s.pet.kind,
          petColor: game.s.pet.color ?? 'white', nickname: game.s.profile.nickname, step: 1,
        });

        const toggleServiceId = (svc: BeautyServiceEntry): void => {
          if (selectedIds.has(svc.id)) {
            selectedIds.delete(svc.id);
            game.audio.click();
          } else {
            if (svc.targetKind) {
              for (const existing of [...selectedIds]) {
                if (resolveBeautyService(existing)?.targetKind === svc.targetKind) selectedIds.delete(existing);
              }
            }
            selectedIds.add(svc.id);
            game.audio.sparkle();
            game.speakAction(svc.en, { interrupt: true });
          }
          redrawPreview();
          renderModalBody();
        };

        const renderModalBody = (): void => {
          const mathLv = adaptiveLevelOf(game.s.progress.mastery, 'math_checkout');
          const curLookSnap = {
            skin: game.s.profile.appearance.skin,
            eyes: game.s.profile.appearance.eyes,
            hairStyle: game.s.profile.outfit.hairStyle,
            hairColor: game.s.profile.outfit.hairColor,
            lips: game.s.profile.outfit.lips,
            blush: game.s.profile.outfit.blush,
            eyeshadow: game.s.profile.outfit.eyeshadow,
            crown: game.s.profile.outfit.crown,
          };
          const quote = selectedIds.size ? quoteBeautyServices([...selectedIds], curLookSnap, { mathCheckoutLevel: mathLv }) : null;

          const tabs: Array<{ id: typeof activeTab; en: string; zh: string; icon: string }> = [
            { id: 'wash', icon: '💧', en: 'Wash', zh: '洗护' },
            { id: 'hairStyle', icon: '💇', en: 'Hairstyle', zh: '发型' },
            { id: 'hairColor', icon: '🎨', en: 'Color', zh: '发色' },
            { id: 'collection', icon: '🎀', en: 'Collect', zh: '永久收藏' },
            { id: 'makeup', icon: '💄', en: 'Makeup', zh: '妆容' },
            { id: 'eyes', icon: '👁️', en: 'Eyes', zh: '瞳色' },
            { id: 'clip', icon: '🎀', en: 'Clips', zh: '发饰' },
            { id: 'skin', icon: '✨', en: 'Skin (Free)', zh: '肤色(免费)' },
          ];

          const tabBar = h(
            'div',
            { class: 'beauty-tab-bar', role: 'tablist' },
            ...tabs.map((t) =>
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  class: `beauty-tab-btn${activeTab === t.id ? ' active' : ''}`,
                  'data-beauty-tab': t.id,
                  'aria-selected': String(activeTab === t.id),
                  onclick: () => {
                    activeTab = t.id;
                    game.audio.click();
                    redrawPreview();
                    withKeptFocus(renderModalBody);
                  },
                },
                `${t.icon} `, label(t.en, t.zh),
              ),
            ),
          );

          let gridNodes: HTMLElement[] = [];
          if (activeTab === 'collection') {
            // A collection purchase grants a catalog ID. Only a paid service may
            // change the authoritative hair, so the two receipts are never mixed.
            const owns = (item: ItemDef) => game.s.inventory.ownedItems.includes(item.id);
            const cards = unlocks.map(item => h('button', {
              type: 'button', class: `beauty-opt-card${unlock === item ? ' is-selected' : ''}`,
              'aria-pressed': String(unlock === item), 'data-hair-unlock': item.id,
              onclick: () => { unlock = item; game.speakEn(item.en); redrawPreview(); withKeptFocus(renderModalBody); },
            }, svgNode(renderItemIconSVG(item, 55)), label(item.en, item.zh),
            owns(item) ? label('Owned', '已有') : label(item.price + ' coins', item.price + ' 星光币')));
            const selected = unlock;
            const summary = h('div', { class: 'beauty-modal-summary' },
              label('Collect only. Styling is separate.', '收藏不改变当前发型，造型服务另选。'),
              candyBtn(label('Checkout', '去结账'), 'gold', () => {
                if (!selected || owns(selected) || !isSalonOpen()) return;
                if (activeModal) closeModal(activeModal);
                startCustomerCheckout([], 0, [], selected);
              }, { disabled: !selected || owns(selected) || !isSalonOpen(), 'data-hair-collect': 'true' }));
            mount(rightCol, tabBar, h('div', { class: 'beauty-opt-grid' }, ...cards), summary);
            return;
          }
          if (activeTab === 'skin') {
            gridNodes = SKIN_CATALOG.map((sk) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `beauty-opt-card${previewSkin === sk.id ? ' is-selected' : ''}`,
                  'data-skin-id': sk.id,
                  onclick: () => {
                    previewSkin = sk.id;
                    game.audio.sparkle();
                    game.speakAction(`${sk.en}.`, { interrupt: true });
                    void game.do({ type: 'setAppearance', appearance: { ...game.s.profile.appearance, skin: sk.id } });
                    redrawPreview();
                    renderModalBody();
                  },
                },
                h('span', { class: 'beauty-swatch', style: { background: sk.swatch ?? '#FFE2CE' } }),
                h('span', { class: 'beauty-opt-en' }, sk.en),
                h('span', { class: 'beauty-opt-zh' }, `${sk.zh} · 免费`),
              ),
            );
          } else {
            const list: readonly BeautyServiceEntry[] =
              activeTab === 'wash'
                ? WASH_SERVICES
                : activeTab === 'hairStyle'
                  ? HAIRSTYLE_CATALOG.map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean)
                  : activeTab === 'hairColor'
                    ? HAIR_COLOR_CATALOG.map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean)
                    : activeTab === 'eyes'
                      ? EYE_COLOR_CATALOG.map((e) => resolveBeautyService(`svc:eyeColor_${e.id}`)!).filter(Boolean)
                      : activeTab === 'clip'
                        ? CLIP_SERVICES
                        : [...LIPS_CATALOG, ...BLUSH_CATALOG, ...EYESHADOW_CATALOG]
                            .map((e) => resolveBeautyService(`svc:${e.id}`)!)
                            .filter(Boolean);

            gridNodes = list.map((svc) => {
              const isCurrent =
                Boolean(svc.targetKind && svc.targetId) &&
                curLookSnap[svc.targetKind as keyof typeof curLookSnap] === svc.targetId;
              const picked = selectedIds.has(svc.id);
              return h(
                'button',
                {
                  type: 'button',
                  class: `beauty-opt-card${picked ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`,
                  'data-beauty-service': svc.id,
                  disabled: isCurrent,
                  onclick: () => toggleServiceId(svc),
                },
                h('span', { class: 'beauty-opt-en' }, `${svc.icon} ${svc.en}`),
                h('span', { class: 'beauty-opt-zh' }, isCurrent ? `${svc.zh}（当前）` : `${svc.zh} · ${svc.price} 币`),
              );
            });
          }

          const summaryBar = h(
            'div',
            { class: 'beauty-modal-summary' },
            h(
              'div',
              { class: 'beauty-quote-text' },
              quote?.ok
                ? `共 ${quote.services.length} 项 · 合计 ${quote.total} 币${quote.bundleDiscount ? '（含全套妆容8币优惠）' : ''}${quote.mathDiscount ? '（含满20减5）' : ''}`
                : quote?.error ?? '点击上方服务在镜前试造型，满意后再去收银台付款哦～',
            ),
            h(
              'div',
              { class: 'beauty-modal-actions' },
              candyBtn(label('Confirm & Pay', '去收银台结账'), 'gold', () => {
                if (!quote?.ok) {
                  toast(quote?.error ?? '请先选一项服务哦', 'gentle');
                  return;
                }
                if (!isSalonOpen()) {
                  toast(`美容院已打烊（${venueHoursLabel('hair_salon')}），今天先免费镜前试造型吧～`, 'gentle');
                  return;
                }
                if (activeModal) closeModal(activeModal);
                startCustomerCheckout(quote.services, quote.bundleDiscount + quote.mathDiscount, quote.orderedZones);
              }, { disabled: !quote?.ok || !isSalonOpen(), 'data-beauty-confirm-order': 'true' }),
            ),
          );

          mount(rightCol, tabBar, h('div', { class: 'beauty-opt-grid' }, ...gridNodes), summaryBar);
        };

        renderModalBody();
        activeModal = openModal({
          title: 'Starlight Beauty Salon · 镜前试造型与选服务',
          content,
          className: 'modal-wide beauty-modal-shell',
          onClose: () => {
            preview.dispose();
            activeModal = null;
          },
        });
      };

      const startCustomerCheckout = (
        services: readonly BeautyServiceEntry[],
        totalDiscount: number,
        orderedZones: readonly BeautyZone[],
        unlock?: ItemDef,
      ): void => {
        const beforeLook: Look = {
          appearance: { ...game.s.profile.appearance },
          outfit: { ...game.s.profile.outfit },
        };
        const items: CheckoutItem[] = unlock
          ? [{ id: unlock.id, kind: 'item', en: unlock.en, zh: unlock.zh, price: unlock.price, qty: 1 }]
          : services.map((s) => ({
          id: s.id,
          en: s.en,
          zh: s.zh,
          price: s.price,
          qty: 1,
          kind: 'service',
          icon: s.icon,
        }));
        const stableOrderId = makeId('beauty-order');

        // 57 号 R3 / H-07：走近的点 = 注册表里收银台的顾客站位（approach 锚点）
        const checkoutStand = stand('checkout_counter');
        salonInteraction?.run({
          actorId: 'player',
          target: { sceneId: 'hair_salon', kind: 'station', id: `${BEAUTY_MAP_ID}:checkout_counter` },
          actionId: 'customer_checkout',
          stand: checkoutStand,
          faceX: BEAUTY_ANCHORS.checkoutCustomer.x,
          isCurrent: () => runtime.lifecycle === 'active' && !workRole && !hasOpenModal(),
          perform: () => {
            openCheckoutCounter(game, {
              mode: 'customer',
              shopNameEn: 'Starlight Beauty Salon',
              shopNameZh: '星光美容院',
              bossNameEn: 'Anna',
              bossNameZh: '安娜姐姐',
              items,
              discount: totalDiscount,
              scene: 'hair_salon',
              orderId: stableOrderId,
              receiptOnly: !!unlock,
              customCustomerSubmit: !unlock && shouldUseServerEconomy(game)
                ? ({ orderId, commandId, paidCash }) =>
                    economyGateway.submit(
                      game,
                      {
                        kind: 'beauty_service_purchase',
                        orderId,
                        serviceIds: services.map((s) => s.id),
                        paid: paidCash,
                        discount: totalDiscount,
                      },
                      { commandId },
                    )
                : undefined,
              onComplete: async () => {
                if (unlock) {
                  toast(label('In your collection!', '已永久收藏这款造型。'), 'info');
                  return;
                }
                const patch: Record<string, string> = {};
                for (const svc of services) {
                  if (svc.targetKind && svc.targetId) {
                    if (svc.targetKind === 'crown' && !game.s.inventory.ownedItems.includes(svc.targetId)) continue;
                    patch[svc.targetKind] = svc.targetId;
                  }
                }
                if (!shouldUseServerEconomy(game) && Object.keys(patch).length > 0) {
                  await game.do({ type: 'applyBeautyService', patch });
                }
                const finalLook: Look = {
                  appearance: { ...game.s.profile.appearance },
                  outfit: { ...game.s.profile.outfit },
                };
                // 补充 #3：付款成功后立刻语音 "Please take a seat!" 并高亮第一张目标服务椅，按区渐进揭示新外观
                pendingReveal = {
                  orderId: stableOrderId,
                  services,
                  remainingZones: [...orderedZones],
                  visibleLook: { appearance: { ...beforeLook.appearance }, outfit: { ...beforeLook.outfit } },
                  finalLook,
                  animating: false,
                };
                syncStatusSlot();
                syncGuideHighlight();
                game.speakPrompt('Please take a seat!');
                const firstSeat = BEAUTY_SEATS[orderedZones[0] ?? 'style'];
                showBubble(
                  firstSeat.sit.x,
                  firstSeat.sit.y - 46,
                  'Please take a seat!',
                  '付款成功！请到高亮的服务椅入座体验造型吧～',
                  '💺',
                );
                focusWorldPoint(firstSeat.sit.x, firstSeat.sit.y);
              },
            });
            return true;
          },
        });
      };

      /** 补充 #3：顾客入座对应服务椅，播放真实动作并渐进揭示该区新外观 */
      const runCustomerSeatZone = (zone: BeautyZone): void => {
        if (!pendingReveal || pendingReveal.animating) return;
        const nextZone = pendingReveal.remainingZones[0];
        if (nextZone !== zone) {
          const wantSeat = BEAUTY_SEATS[nextZone];
          toast(`请先去高亮的「${BEAUTY_PROP_MAP.get(wantSeat.id)?.zh ?? nextZone}」哦！`, 'gentle');
          game.speakAction('Please take a seat!', { interrupt: true });
          return;
        }
        const seat = BEAUTY_SEATS[zone];
        const zoneServices = pendingReveal.services.filter((s) => s.zone === zone);
        pendingReveal.animating = true;
        // 走过去的这一段小伙伴先去等候垫（见 syncPetDocking）
        headingToSeat = true;
        syncPetDocking();
        /** 没走到椅子就收场（报了去不了，或者被新的移动打断）：放开这一程，高亮还在，玩家再点一次椅子 */
        const releaseSeatWalk = (interrupted: boolean): void => {
          headingToSeat = false;
          syncPetDocking();
          if (!pendingReveal) return;
          pendingReveal.animating = false;
          syncStatusSlot();
          if (!interrupted) {
            toast(`没走到「${BEAUTY_PROP_MAP.get(seat.id)?.zh ?? zone}」，请再点一次高亮的服务椅哦！`, 'gentle');
            game.speakAction('Please take a seat!', { interrupt: true });
          }
        };
        // 57 号 R3 / H-07：服务椅的顾客站位读注册表，走统一交互生命周期与座位占用预约
        const seatApproach = stand(seat.id);
        const seatOwner: SceneEntityRef = { sceneId: 'hair_salon', kind: 'station', id: `${BEAUTY_MAP_ID}:${seat.id}` };
        if (!salonInteraction) {
          releaseSalonSeatToken();
          releaseSeatWalk(false);
          return;
        }
        salonInteraction.run({
          actorId: 'player',
          target: seatOwner,
          actionId: 'sit_reveal',
          stand: seatApproach,
          faceX: seat.sit.x,
          reserve: { owner: seatOwner, anchorId: 'seat', priority: 3 },
          isCurrent: () => runtime.lifecycle === 'active' && Boolean(pendingReveal),
          onSettled: (outcome) => {
            if (
              outcome.status === 'cancelled' ||
              outcome.status === 'unreachable' ||
              outcome.status === 'rejected' ||
              outcome.status === 'blocked'
            ) {
              releaseSalonSeatToken();
              releaseSeatWalk(outcome.status === 'cancelled');
            }
          },
          perform: ({ token }) => {
            releaseSalonSeatToken();
            salonSeatToken = token;
            playerSeatedZone = zone;
            headingToSeat = false;
            syncPetDocking();
            const firstAction = zoneServices[0]?.actionKind ?? 'style.cut';
            speakToolAction(firstAction);
            spawnActionFx(firstAction, seat.sit, 1600);
            showBubble(seat.sit.x, seat.sit.y - 60, ACTION_VOICE[firstAction][0], `正在进行${zoneServices.map((s) => s.zh).join('、')}…`, '✨');
            myScope.after(1650, () => {
              releaseSalonSeatToken();
              if (!pendingReveal) return;
              const nextVisOutfit: Outfit = { ...pendingReveal.visibleLook.outfit };
              const nextVisApp = { ...pendingReveal.visibleLook.appearance };
              for (const svc of zoneServices) {
                if (!svc.targetKind || !svc.targetId) continue;
                if (svc.targetKind === 'eyes') nextVisApp.eyes = pendingReveal.finalLook.appearance.eyes;
                else if (svc.targetKind === 'hairStyle') nextVisOutfit.hairStyle = pendingReveal.finalLook.outfit.hairStyle;
                else if (svc.targetKind === 'hairColor') nextVisOutfit.hairColor = pendingReveal.finalLook.outfit.hairColor;
                else if (svc.targetKind === 'lips') nextVisOutfit.lips = pendingReveal.finalLook.outfit.lips;
                else if (svc.targetKind === 'blush') nextVisOutfit.blush = pendingReveal.finalLook.outfit.blush;
                else if (svc.targetKind === 'eyeshadow') nextVisOutfit.eyeshadow = pendingReveal.finalLook.outfit.eyeshadow;
                else if (svc.targetKind === 'crown') nextVisOutfit.crown = pendingReveal.finalLook.outfit.crown;
              }
              pendingReveal.visibleLook = { appearance: nextVisApp, outfit: nextVisOutfit };
              pendingReveal.remainingZones.shift();
              pendingReveal.animating = false;
              playerSeatedZone = null;
              syncPetDocking();

              if (pendingReveal.remainingZones.length === 0) {
                pendingReveal = null;
                triggerCelebration();
                game.speakPrompt('Your hair looks great!');
                showBubble(seat.approach.x, seat.approach.y - 64, 'Your hair looks great!', '全部造型完成啦，闪闪发光真好看！', '🌟');
              } else {
                const upcoming = BEAUTY_SEATS[pendingReveal.remainingZones[0]];
                game.speakPrompt('Please take a seat!');
                showBubble(upcoming.sit.x, upcoming.sit.y - 48, 'Next station!', '这一步完成啦，请前往下一张高亮服务椅！', '💺');
                focusWorldPoint(upcoming.sit.x, upcoming.sit.y);
              }
              syncStatusSlot();
              syncGuideHighlight();
            });
            return true;
          },
        });
      };

      // ───────────────────── M4 / 59 号 M5：三岗位打工（服务运行层会话 + 真实顾客租约 + 学习编排） ─────────────────────

      const cancelActiveWork = async (silent = false): Promise<void> => {
        if (!session.task) return;
        cancelEndedSilent = silent;
        workSubmitting = false;
        if (activeModal) {
          closeModal(activeModal);
          activeModal = null;
        }
        await session.cancel('cancelled');
        cancelEndedSilent = false;
      };

      const startNextWorkOrder = async (): Promise<void> => {
        if (!workRole) {
          toast('请先找安娜姐姐入职一个美容院岗位哦！', 'gentle');
          return;
        }
        if (session.task) {
          toast('当前已经有一位顾客正在服务中哦！', 'gentle');
          return;
        }
        if (!isSalonOpen()) {
          toast(`美容院已打烊（${venueHoursLabel('hair_salon')}），明天营业时间再来打工吧！`, 'gentle');
          return;
        }
        refreshLearningMirrors();
        const started = await session.start(workRole);
        if (started) {
          syncStatusSlot();
          syncGuideHighlight();
        }
      };

      /** 顾客在服务椅真正坐稳后把内核从 issued 推进到 active（未到位不服务） */
      const syncSalonArrival = (): void => {
        const task = session.task;
        if (!task || workPhase !== 'seated' || session.stage() !== 'issued') return;
        const lease = salonLeases.get(task.taskId);
        if (!lease) return;
        if (!worldNpcs.leaseSeated(lease.npcId, BEAUTY_MAP_ID, lease.handle)) return;
        if (session.confirmArrival()) {
          syncStatusSlot();
          syncGuideHighlight();
        }
      };

      const handleWorkCustomerTap = (): void => {
        const task = session.task;
        if (!task) return;
        const view = npcLayer.viewOf(task.npcId);
        if (!view) return;
        if (task.contentLost) {
          toast('这张工单的内容没有保存下来，请取消后重新接待。', 'info');
          return;
        }
        if (workPhase === 'arriving') {
          const receptionStaff = stand('reception_desk', 'staff');
          salonInteraction?.run({
            actorId: 'player',
            target: { sceneId: 'hair_salon', kind: 'actor', id: task.npcId },
            actionId: 'greet_customer',
            stand: receptionStaff,
            faceX: view.x,
            isCurrent: () => runtime.lifecycle === 'active' && session.task === task && !task.contentLost,
            perform: () => {
              const vis = session.visibility();
              const showEn = vis ? vis.textVisible : task.order.initialTextVisible;
              const showZh = vis ? vis.zhVisible : task.order.initialZhVisible;
              game.speakPrompt('Good morning! How can I help you?', {
                started: () => undefined,
                failed: () => game.speakPrompt(task.order.promptEn),
                ended: () => game.speakPrompt(task.order.promptEn),
              });
              showBubble(
                view.x,
                view.y - 84,
                showEn ? task.order.promptEn : 'Listen to the request!',
                showZh ? task.order.promptZh : '听一听顾客想要什么造型吧！（点工位可重听）',
                '💬',
              );
              session.greet();
              syncStatusSlot();
              syncGuideHighlight();
              return true;
            },
          });
          return;
        }
        if (session.stage() === 'issued') {
          toast('等顾客走到服务椅坐稳再开始操作哦～', 'gentle');
          return;
        }
        if (session.stage() === 'active') {
          const step = task.order.steps[task.stepIndex];
          if (step) openStationWorkPicker(step.service.zone);
          return;
        }
        if (session.stage() === 'ready') {
          openBeautyWorkCheckout();
        }
      };

      /** 打工工位选项弹窗（L1 双语3选 / L2 英文4–6选+按需中文 / L3 全站池+分级提示、零答案泄露；可见性由学习编排给） */
      const openStationWorkPicker = (zone: BeautyZone): void => {
        const task = session.task;
        if (!task || task.contentLost) return;
        const step = task.order.steps[task.stepIndex];
        if (!step) return;
        if (step.service.zone !== zone) {
          toast('请前往当前高亮的服务工位帮顾客造型哦！', 'gentle');
          game.speakAction('Listen to the request again.', { interrupt: true });
          return;
        }
        const lease = salonLeases.get(task.taskId);
        if (!lease || !worldNpcs.leaseSeated(lease.npcId, BEAUTY_MAP_ID, lease.handle)) {
          toast('等顾客走到服务椅坐稳再开始操作哦～', 'gentle');
          return;
        }
        if (session.stage() !== 'active') return;
        const seat = BEAUTY_SEATS[zone];
        // 57 号 R3 / H-07：员工站位读注册表（服务椅实例的 staff 锚点），走统一交互生命周期
        const staffStand = stand(seat.id, 'staff');
        salonInteraction?.run({
          actorId: 'player',
          target: { sceneId: 'hair_salon', kind: 'station', id: `${BEAUTY_MAP_ID}:${seat.id}` },
          actionId: 'work_station',
          stand: staffStand,
          faceX: seat.sit.x,
          isCurrent: () => runtime.lifecycle === 'active' && session.task === task && !activeModal,
          perform: () => {
            workPhase = 'seated';
            const bodyHost = h('div', { class: 'beauty-work-picker', 'data-work-level': String(task.order.level) });
            const drawPicker = (): void => {
              if (session.task !== task) return;
              const vis = session.visibility();
              const showEn = vis ? vis.textVisible : task.order.level <= 2;
              const showZh = vis ? vis.zhVisible : task.order.level === 1;
              const counts = session.attemptCounts();
              const hintMax = task.order.level === 2 ? 1 : task.order.level === 3 ? 2 : 0;
              const hintLabel =
                task.order.level === 2
                  ? '💡 中文提示'
                  : counts.hintLevel === 0
                    ? '💡 看英文'
                    : counts.hintLevel === 1
                      ? '💡 看中文'
                      : '💡 已显示提示';
              const header = h(
                'div',
                { class: 'beauty-work-prompt-card' },
                h('p', { class: 'beauty-work-en', 'data-prompt-en': showEn ? 'visible' : 'hidden' }, showEn ? task.order.promptEn : '🎧 Tap "Listen" to hear the customer!'),
                showZh ? h('p', { class: 'beauty-work-zh' }, task.order.promptZh) : null,
                h(
                  'div',
                  { class: 'beauty-work-tools-row' },
                  candyBtn('🔊 Listen 重听', 'cream', () => game.speakEn(task.order.promptEn)),
                  task.order.level >= 2
                    ? candyBtn(
                        hintLabel,
                        'cream',
                        () => {
                          const res = session.requestHint();
                          if (res && res.ok) drawPicker();
                          else if (res && !res.ok && res.reason === 'exhausted') game.audio.gentle();
                        },
                        { disabled: counts.hintLevel >= hintMax },
                      )
                    : null,
                ),
              );
              const cards = step.options.map((opt: BeautyOptionCard) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'beauty-work-opt-card',
                    'data-work-option': opt.serviceId,
                    onclick: () => void handleWorkOptionPick(opt, seat),
                  },
                  h('span', { class: 'beauty-work-opt-ico' }, opt.icon),
                  h('span', { class: 'beauty-work-opt-en' }, opt.en),
                  task.order.level === 1 || showZh ? h('span', { class: 'beauty-work-opt-zh' }, opt.zh) : null,
                ),
              );
              mount(bodyHost, header, h('div', { class: 'beauty-work-opt-grid' }, ...cards));
            };
            drawPicker();
            activeModal = openModal({
              title: `步骤 ${task.stepIndex + 1} / ${task.order.steps.length} · ${BEAUTY_ROLES[task.role].zh}`,
              content: bodyHost,
              className: 'modal-wide beauty-work-modal',
              onClose: () => {
                activeModal = null;
              },
            });
            return true;
          },
        });
      };

      const handleWorkOptionPick = async (opt: BeautyOptionCard, seat: (typeof BEAUTY_SEATS)[BeautyZone]): Promise<void> => {
        const task = session.task;
        if (!task || workSubmitting) return;
        const step = task.order.steps[task.stepIndex];
        if (!step) return;
        if (opt.serviceId !== step.service.id) {
          // 选错只记一次答错（不自动提示、不提交）；不关闭弹窗
          await session.performStep(opt.serviceId);
          game.audio.gentle();
          game.speakAction('Try again.', { interrupt: true });
          toast('不是这项哦，再听一遍顾客的要求吧～', 'gentle');
          return;
        }
        if (activeModal) {
          closeModal(activeModal);
          activeModal = null;
        }
        workSubmitting = true;
        speakToolAction(step.service.actionKind);
        spawnActionFx(step.service.actionKind, seat.sit, 1400);
        refreshLearningMirrors();
        const accepted = await session.performStep(opt.serviceId);
        if (!accepted) {
          workSubmitting = false;
          toast('这张工单暂时不能继续操作哦。', 'gentle');
        }
      };

      const openBeautyWorkCheckout = (): void => {
        const task = session.task;
        if (!task || task.contentLost) {
          game.audio.gentle();
          game.speakAction('Please finish the service first.', { interrupt: true });
          toast(task?.contentLost ? '这张工单的内容没有保存下来，请取消后重新接待。' : '请先完成顾客的全部服务哦！', 'gentle');
          return;
        }
        if (session.stage() !== 'ready') {
          game.audio.gentle();
          game.speakAction('Please finish the service first.', { interrupt: true });
          toast('请先完成顾客的全部服务哦！', 'gentle');
          return;
        }
        if (workPhase === 'checking_out') return;
        workPhase = 'checking_out';
        const npcDef = game.content.npcs.get(task.npcId);
        const items: CheckoutItem[] = task.order.steps.map((st) => ({
          id: st.service.id,
          en: st.service.en,
          zh: st.service.zh,
          price: st.service.price,
          qty: 1,
          kind: 'service',
          icon: st.service.icon,
        }));
        const workSubtotal = items.reduce((sum, it) => sum + it.price * it.qty, 0);
        const workDiscount = Math.max(0, workSubtotal - task.order.total);
        const customerPaidWallet = task.serverTask?.customerPaidBag ? cashBagToLegacyWallet(cloneCashBag(task.serverTask.customerPaidBag)) : undefined;
        const checkoutStaff = stand('checkout_counter', 'staff');
        /**
         * 没走到收银台（报了去不了，或者被新的移动打断）：把「结账中」放回「就位」——不收回去的话之后再点收银台 / 顾客都在这道门上
         * 直接 return，工单卡到过期（50–60 集成验收 2026-12-16 修）。
         */
        const releaseCheckoutWalk = (interrupted: boolean): void => {
          if (session.task !== task || session.stage() !== 'ready') return;
          workPhase = 'seated';
          if (!interrupted) toast('没走到收银台，请再点一次收银台或顾客哦～', 'gentle');
        };
        if (!salonInteraction) {
          releaseCheckoutWalk(false);
          return;
        }
        salonInteraction.run({
          actorId: 'player',
          target: { sceneId: 'hair_salon', kind: 'station', id: `${BEAUTY_MAP_ID}:checkout_counter` },
          actionId: 'work_checkout',
          stand: checkoutStaff,
          faceX: BEAUTY_ANCHORS.checkoutCustomer.x,
          isCurrent: () => runtime.lifecycle === 'active' && session.task === task && session.stage() === 'ready',
          onSettled: (outcome) => {
            if (
              outcome.status === 'cancelled' ||
              outcome.status === 'unreachable' ||
              outcome.status === 'rejected' ||
              outcome.status === 'blocked'
            ) {
              releaseCheckoutWalk(outcome.status === 'cancelled');
            }
          },
          perform: () => {
            openCheckoutCounter(game, {
              mode: 'work',
              shop: 'hair_salon',
              shopNameEn: 'Starlight Beauty Salon',
              shopNameZh: '星光美容院',
              bossNameEn: 'Anna',
              bossNameZh: '安娜姐姐',
              customerNameEn: npcDef?.en ?? task.npcId,
              customerNameZh: npcDef?.name ?? task.npcId,
              items,
              discount: workDiscount,
              customerPaid: customerPaidWallet,
              dimension: 'math_checkout',
              orderId: task.taskId,
              customWorkSubmit: async ({ commandId, changeGiven, independent, hintsUsed }) => {
                refreshLearningMirrors();
                const res = await session.settle({ commandId, changeGiven, independent, hintsUsed });
                if (res.ok) return { ok: true, commandId };
                return {
                  ok: false,
                  commandId,
                  retryable: res.failure.retryable,
                  offline: res.failure.offline,
                  code: res.failure.code,
                  messageEn: res.failure.messageEn,
                  messageZh: res.failure.messageZh,
                };
              },
              onComplete: () => {
                syncStatusSlot();
                syncGuideHighlight();
              },
              onCancel: () => {
                if (session.task === task && session.stage() === 'ready') workPhase = 'seated';
              },
            });
            return true;
          },
        });
      };

      function onSalonWorkNotice(notice: SalonWorkNotice): void {
        switch (notice.type) {
          case 'issued': {
            workPhase = 'arriving';
            syncStatusSlot();
            syncGuideHighlight();
            break;
          }
          case 'noCustomer': {
            game.speakAction('No customers right now.', { interrupt: true });
            showBubble(BEAUTY_ANCHORS.annaPost.x, BEAUTY_ANCHORS.annaPost.y - 68, 'No customers right now.', '现在镇上的邻居们都在忙，稍等一下再来接待吧～', '🕒');
            break;
          }
          case 'issueFailed': {
            const f = notice.failure;
            game.audio.gentle();
            if (f.kind === 'local' && f.code === 'HOST_CLOSED') toast('美容院的营业会话已经结束了，请重新进店～', 'info');
            else if (f.kind === 'local' && f.code === 'BUSY') toast('当前已经有一位顾客正在服务中哦！', 'gentle');
            else if (f.kind === 'local' && f.code === 'CUSTOMER_GONE') toast('这位顾客刚刚走开啦，再点一次接待下一位吧！', 'gentle');
            else toast(f.messageZh || '暂时无法领取工单，请稍后再试', 'gentle');
            break;
          }
          case 'adopted': {
            workRole = notice.task.role;
            workPhase = session.stage() === 'ready' ? 'seated' : 'arriving';
            workSubmitting = false;
            syncPetDocking();
            toast(notice.task.contentLost ? '上次的美容院工单内容没有保存下来，只能取消后重新接待～' : '接着上次的美容院工单继续！', 'info');
            syncStatusSlot();
            syncGuideHighlight();
            break;
          }
          case 'arrived': {
            syncStatusSlot();
            syncGuideHighlight();
            break;
          }
          case 'stepAdvanced': {
            workSubmitting = false;
            const task = notice.task;
            if (!notice.last) {
              const nextStep = task.order.steps[task.stepIndex];
              const nextSeat = BEAUTY_SEATS[nextStep?.service.zone ?? 'style'];
              showBubble(nextSeat.sit.x, nextSeat.sit.y - 54, 'Next step!', '这一步完成啦，顾客正前往下一张椅子！', '✨');
            } else {
              const lastZone = task.order.steps[Math.max(0, notice.stepIndex - 1)]?.service.zone ?? 'style';
              const lastSeat = BEAUTY_SEATS[lastZone];
              game.speakPrompt("That's exactly what I wanted!");
              showBubble(lastSeat.sit.x, lastSeat.sit.y - 60, "That's exactly what I wanted!", '顾客非常满意！正在前往收银台结账～', '🌟');
              void reportPractice();
            }
            syncStatusSlot();
            syncGuideHighlight();
            break;
          }
          case 'advanceFailed': {
            workSubmitting = false;
            game.audio.gentle();
            toast(notice.failure.messageZh || '步骤提交失败，请重试', 'gentle');
            break;
          }
          case 'settled': {
            workSubmitting = false;
            workPhase = 'idle';
            if (!shouldUseServerEconomy(game)) {
              const task = notice.task;
              const override = { ...task.tempOverlay, updatedAt: Math.floor(worldClock.realNow()), sourceTaskId: task.taskId };
              void game.do({ type: 'applyNpcBeauty', npcId: task.npcId, override });
            }
            showBubble(
              BEAUTY_ANCHORS.checkoutStaff.x,
              BEAUTY_ANCHORS.checkoutStaff.y - 68,
              'Great job! Here is your pay!',
              notice.rewardCoins === null ? '工资已经发到随身钱包啦！顾客带着新造型出门逛街咯～' : `获得工资 +${notice.rewardCoins} 星光币！顾客带着新造型出门逛街咯～`,
              '🌟',
            );
            syncStatusSlot();
            syncGuideHighlight();
            break;
          }
          case 'settleFailed': {
            workSubmitting = false;
            if (session.task && session.stage() === 'ready') workPhase = 'seated';
            game.audio.gentle();
            toast(notice.failure.messageZh || '暂时无法结算，请稍后再试', 'gentle');
            break;
          }
          case 'ended': {
            workSubmitting = false;
            workPhase = 'idle';
            if (activeModal) {
              closeModal(activeModal);
              activeModal = null;
            }
            if (notice.reason === 'expired') toast('⏰ 这单美容院工单过期了，重新接待一位顾客吧～', 'info');
            else if (notice.reason === 'shop_closed') toast('美容院打烊啦，手上的工单已结束～', 'info');
            else if (notice.reason === 'takeover') toast('这位角色的会话已结束，本次工单已取消。', 'info');
            else if (!cancelEndedSilent) toast('已取消当前美容院工单，顾客已离开。', 'info');
            syncStatusSlot();
            syncGuideHighlight();
            break;
          }
        }
      }

      const openApplyWorkModal = (): void => {
        const body = h(
          'div',
          { class: 'beauty-role-grid' },
          ...(['wash_assistant', 'hair_stylist', 'makeup_artist'] as const).map((rId) => {
            const info = BEAUTY_ROLES[rId];
            return candyBtn(`${info.icon} ${info.en} · ${info.zh}`, workRole === rId ? 'pink' : 'cream', () => {
              workRole = rId;
              syncPetDocking();
              syncStatusSlot();
              if (activeModal) closeModal(activeModal);
              game.speakAction(`Welcome! You are our ${info.en}!`, { interrupt: true });
              toast(`已换上围裙，成为${info.zh}！小伙伴已去宠物等候垫休息。`, 'success');
              void startNextWorkOrder();
            }, { class: 'beauty-role-btn', 'data-beauty-role': rId });
          }),
        );
        activeModal = openModal({
          title: 'Starlight Beauty Salon · 选择打工岗位',
          content: body,
          onClose: () => {
            activeModal = null;
          },
        });
      };

      const handleAnnaTap = (): void => {
        const actions: ObjectMenuAction[] = [];
        if (!workRole) {
          actions.push(
            { id: 'customer_service', icon: '✨', en: 'Beauty Services & Mirror', zh: '顾客试造型与选服务', onClick: () => openCustomerSalonModal() },
            { id: 'apply_work', icon: '💼', en: 'Work at Salon', zh: '应聘打工（三岗位）', onClick: () => openApplyWorkModal() },
          );
        } else {
          if (!session.task) {
            actions.push({ id: 'next_customer', icon: '👋', en: 'Welcome Customer', zh: '接待下一位顾客', onClick: () => void startNextWorkOrder() });
          } else {
            actions.push({ id: 'cancel_order', icon: '✖️', en: 'Cancel Current Order', zh: '取消当前工单', onClick: () => void cancelActiveWork() });
          }
          actions.push(
            {
              id: 'switch_role',
              icon: '🔄',
              en: 'Switch Role',
              zh: '切换岗位',
              onClick: () => {
                if (session.task) void cancelActiveWork(true);
                openApplyWorkModal();
              },
            },
            {
              id: 'clock_out',
              icon: '🚪',
              en: 'Clock Out',
              zh: '下班换回便装',
              onClick: () => {
                void cancelActiveWork(true);
                workRole = null;
                syncPetDocking();
                syncStatusSlot();
                toast('已经下班换回便装啦，小伙伴来找你咯！', 'info');
              },
            },
          );
        }
        panel.activate(
          projection.decorate({
            targetId: 'anna',
            titleEn: 'Anna',
            titleZh: '安娜店长',
            icon: '👩',
            worldX: BEAUTY_ANCHORS.annaPost.x,
            worldY: BEAUTY_ANCHORS.annaPost.y,
            languageMode: lang(),
            actions,
          }),
          projectionForPoint(BEAUTY_ANCHORS.annaPost.x, BEAUTY_ANCHORS.annaPost.y),
        );
      };

      const leaveToTown = (portalId: 'hair_salon_entry' | 'hair_salon_exit'): void => {
        // 57 号 R3 / R6 / H-07：门内站位读注册表，走统一交互生命周期（防半途取消或离开后切场）
        const doorId = portalId === 'hair_salon_exit' ? 'exit_door' : 'entry_door';
        const dest = stand(doorId);
        salonInteraction?.run({
          actorId: 'player',
          target: { sceneId: 'hair_salon', kind: 'station', id: `${BEAUTY_MAP_ID}:${doorId}` },
          actionId: 'leave_salon',
          stand: dest,
          faceX: dest.x,
          isCurrent: () => runtime.lifecycle === 'active',
          perform: () => {
            preparePortalTransition(charId, 'hair_salon', portalId);
            setPortalReturnTarget({ returnScene: 'town', buildingId: 'hair_salon', x: 1290, y: 405, zoneId: 'home_lane' });
            game.goScene('town', { preserveVoice: true });
            return true;
          },
        });
      };

      const handlePropTap = (prop: BeautyPropDef): void => {
        if (prop.id === 'entry_door' || prop.id === 'exit_door') {
          leaveToTown(prop.id === 'exit_door' ? 'hair_salon_exit' : 'hair_salon_entry');
          return;
        }
        if (prop.id === 'reception_desk') {
          handleAnnaTap();
          return;
        }
        if (prop.id === 'checkout_counter' || prop.id === 'cash_tray') {
          if (workRole) openBeautyWorkCheckout();
          else openCustomerSalonModal();
          return;
        }
        if (prop.kind === 'mirror') {
          if (workRole && session.task && prop.serviceZone) {
            openStationWorkPicker(prop.serviceZone);
          } else {
            openCustomerSalonModal();
          }
          return;
        }
        if ((prop.kind === 'seat' || prop.kind === 'tool') && prop.serviceZone) {
          if (pendingReveal && !workRole) {
            runCustomerSeatZone(prop.serviceZone);
            return;
          }
          if (workRole && session.task) {
            openStationWorkPicker(prop.serviceZone);
            return;
          }
          if (!workRole) {
            openCustomerSalonModal();
            return;
          }
          toast('先找安娜店长接待一位顾客吧！', 'gentle');
          return;
        }
        if (prop.id === 'pet_waiting_mat') {
          showBubble(prop.x + prop.w / 2, prop.y - 16, 'Pet Waiting Mat', '宠物专属等候垫：入座或打工时小伙伴在这里休息哦', '🐾');
          game.speakAction('Pet Waiting Mat', { interrupt: true });
        }
      };

      // ── 指针手势（滑动镜头 vs 单/双击寻路 vs 点击设施） ──
      const pointerToWorld = (clientX: number, clientY: number): Vec2 => {
        const rect = stageEl.getBoundingClientRect();
        const cm = runtime.camera.metrics;
        const rx = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
        const ry = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
        return { x: runtime.camera.x + rx * cm.viewW, y: runtime.camera.y + ry * cm.viewH };
      };

      let dragState: { id: number; startX: number; startY: number; lastX: number; lastY: number; dragged: boolean } | null = null;
      const onPointerDown = (e: PointerEvent): void => {
        if (hasOpenModal()) return;
        if ((e.target as Element | null)?.closest('.object-action-menu, .scene-zone-nav, .offscreen-player-indicator')) return;
        dragState = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, dragged: false };
      };
      const onPointerMove = (e: PointerEvent): void => {
        if (!dragState || dragState.id !== e.pointerId) return;
        const dx = e.clientX - dragState.lastX;
        const dy = e.clientY - dragState.lastY;
        const total = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
        if (!dragState.dragged && total >= 10) {
          dragState.dragged = true;
          groundTaps.clear();
          panel.close();
        }
        if (dragState.dragged) {
          const rot = viewportCtrl.current.rotationDeg ?? 0;
          const delta = clientDeltaToLogical(dx, dy, rot);
          runtime.panCameraByLogical(delta.dx, delta.dy);
          const cur = zoneForCamera2D(runtime.camera.x, runtime.camera.y, runtime.camera.metrics, BEAUTY_ZONES, null);
          if (cur) zoneNav.setCurrentZone(cur);
        }
        dragState.lastX = e.clientX;
        dragState.lastY = e.clientY;
      };
      const onPointerUp = (e: PointerEvent): void => {
        if (!dragState || dragState.id !== e.pointerId) return;
        const wasDragged = dragState.dragged;
        dragState = null;
        if (wasDragged || hasOpenModal()) return;
        const target = e.target as Element | null;
        const hotspot = target?.closest<Element>('[data-beauty-prop]');
        if (hotspot) {
          groundTaps.clear();
          const propId = hotspot.getAttribute('data-beauty-prop') as BeautyPropId;
          const prop = BEAUTY_PROP_MAP.get(propId);
          if (prop) {
            game.audio.click();
            handlePropTap(prop);
          }
          return;
        }
        if (target?.closest('[data-npc]')) {
          groundTaps.clear();
          return;
        }
        panel.close();
        releaseSalonSeatToken();
        runtime.actions.cancelActor('player', 'cancel');
        const pt = clampFloorPoint(pointerToWorld(e.clientX, e.clientY), navGrid);
        const rect = stageEl.getBoundingClientRect();
        groundTap(
          walker,
          groundTaps,
          { x: e.clientX - rect.left, y: e.clientY - rect.top, at: performance.now(), map: 'hair_salon', pointer: pointerKind(e) },
          (extra) => walker.walkToPoint(pt, pt.x, () => undefined, extra),
          speakGait,
        );
      };
      myScope.listen(stageEl, 'pointerdown', onPointerDown as EventListener);
      myScope.listen(stageEl, 'pointermove', onPointerMove as EventListener);
      myScope.listen(stageEl, 'pointerup', onPointerUp as EventListener);
      myScope.listen(window, 'pointercancel', () => groundTaps.clear());

      myScope.listen(worldSvg, 'keydown', (ev) => {
        const e = ev as KeyboardEvent;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const hotspot = (e.target as Element | null)?.closest<Element>('[data-beauty-prop]');
        if (!hotspot) return;
        e.preventDefault();
        const prop = BEAUTY_PROP_MAP.get(hotspot.getAttribute('data-beauty-prop') as BeautyPropId);
        if (prop) handlePropTap(prop);
      });

      // ── 统一主循环（SceneRuntime 托管，零独立 RAF） ──
      runtime.onCommit(() => footprints.commit(performance.now()));
      // 57 号 R1 / M2-1：几何版本动了才重建导航细格，主角 / 宠物按新网格复核剩下的路
      let navRevision = beautyNav.geometryRevision;
      runtime.onCommit(() => {
        if (geometry.geometryRevision(BEAUTY_MAP_ID) === navRevision) return;
        navRevision = geometry.geometryRevision(BEAUTY_MAP_ID);
        beautyNav = buildBeautyEntityNav(beautyGeometry);
        navGrid = beautyNav.inflated;
        walker.setGrid(navGrid);
        petFollower.setGrid(navGrid);
        registerNpcCollision(BEAUTY_MAP_ID, beautyGeometry, navGrid);
      });
      // 57 号 §7：开发构建且网址带 ?collisionDebug=1 时挂碰撞调试图层（import.meta.env.DEV 写在这一行，生产构建整段是死代码）
      if (import.meta.env.DEV) {
        void import('../../ui/scene/navigation/collisionDebug').then((m) => {
          if (runtime.lifecycle === 'disposed' || !worldSvg.isConnected) return;
          debugLayer?.dispose();
          debugLayer = m.loadCollisionDebugLayer(worldSvg, {
            registry: beautyGeometry,
            mapId: BEAUTY_MAP_ID,
            footprint: PLAYER_FOOTPRINT,
            get nav() {
              return beautyNav;
            },
            actorPos: () => walker.pos,
            path: () => walker.motion.path,
            trace: () => walker.motion.trace ?? [],
            simulation: {
              pause: () => runtime.pauseSimulation(),
              resume: () => runtime.resumeSimulation(),
              step: () => runtime.requestSimulationStep(),
              isPaused: () => runtime.isSimulationPaused(),
            },
          });
        });
      }
      runtime.onTick((dtMs) => {
        if (!game.hasProfile) return;
        // 59 号 M5：服务宿主的可见时钟 / 墙钟 / 过期清扫由这一个循环驱动（不另开 rAF）
        serviceHost.tick(dtMs, performance.now());
        salonTimedEvents?.tick();
        const nowMs = worldClock.now();
        const fpNow = performance.now();
        walker.tick(dtMs);
        debugLayer?.sync();

        // 补充 #4：宠物停靠等候垫时走到 (1110,752)，否则正常跟随主角
        const petTarget = petDockedAtMat ? BEAUTY_ANCHORS.petWaitingMat : walker.pos;
        if (petDef) petFollower.tick(dtMs, walker.pos, walker.facing, petDockedAtMat ? { target: petTarget } : undefined);

        npcLayer.sync(nowMs, dtMs);
        syncSalonArrival();

        const nextArt = currentPlayerLook();
        const key = humanActorArtKey(nextArt);
        if (key !== lastPlayerKey) {
          lastPlayerKey = key;
          mirrors.invalidate();
          updateHumanArt(renderer, 'player', game.content, nextArt, key);
        }
        const playerPos = playerSeatedZone ? BEAUTY_SEATS[playerSeatedZone].sit : walker.pos;
        const seatedNow = playerSeatedZone !== null;
        mirrors.sync(game, { ...playerPos, facingDir: seatedNow ? BEAUTY_SEATS[playerSeatedZone!].facing : walker.facingDir },
          footprints.gaitOf('player'));
        renderer.update('player', {
          x: playerPos.x,
          y: playerPos.y,
          sortY: seatedNow ? playerPos.y + 4 : playerPos.y,
          facing: seatedNow ? BEAUTY_SEATS[playerSeatedZone!].facing : walker.facingDir,
          flipX: !seatedNow && walker.facingDir === 'left' ? -1 : 1,
          walking: walker.walking && !seatedNow,
          jogging: walker.jogging,
          skipping: walker.walking && walker.skipping,
          poseLocked: seatedNow,
          gait: seatedNow ? null : footprints.gaitOf('player'),
        });
        playerNode.root.classList.toggle('is-seated', seatedNow);

        if (petNode) {
          paintCompanion?.();
          const petWalking = (petFollower.motion.frameTravel?.screen ?? 0) > 0.01;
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

        const cm = runtime.camera.metrics;
        const onScreen = (wx: number, wy: number): boolean =>
          wx >= runtime.camera.x - 60 && wx <= runtime.camera.x + cm.viewW + 60 && wy >= runtime.camera.y - 60 && wy <= runtime.camera.y + cm.viewH + 60;

        footprints.track(
          {
            key: 'player',
            kind: humanFootprintKindOf(game.s.profile.outfit, game.content),
            x: walker.pos.x,
            y: walker.pos.y,
            moving: walker.walking && !seatedNow,
            attached: seatedNow,
            surface: 'indoor_tile',
            visible: onScreen(walker.pos.x, walker.pos.y),
            gait: walker.gait,
            trace: walker.motion.trace,
          },
          fpNow,
        );
        footprints.track(
          {
            key: 'pet',
            kind: game.s.pet.kind,
            x: petFollower.motion.x,
            y: petFollower.motion.y,
            moving: (petFollower.motion.frameTravel?.screen ?? 0) > 0.01, gait: petFollower.motion.jogging ? 'run' : 'walk', actionAnim: petFollower.animation,
            attached: seatedNow,
            surface: 'indoor_tile',
            visible: onScreen(petFollower.motion.x, petFollower.motion.y),
            trace: petFollower.motion.trace,
          },
          fpNow,
        );

        const nextTransform = `translate3d(${Math.round(-runtime.camera.x * cm.scale)}px, ${Math.round(-runtime.camera.y * cm.scale)}px, 0) scale(${cm.scale})`;
        if (worldEl.style.transform !== nextTransform) worldEl.style.transform = nextTransform;

        const lp = runtime.worldToLogicalPx(playerPos.x, playerPos.y);
        offscreen.update({
          playerLogicalX: lp.x,
          playerLogicalY: lp.y,
          stageW: cm.stageW,
          stageH: cm.stageH,
          isMoving: walker.walking,
          safeInsets: viewportCtrl.current.safeInsets,
          hudBottom: 48,
        });
      });

      // 59 号补充 1：进店 / 重连 / 接管恢复——来访答复里的服务端时刻与未结工单交给宿主；
      // 刷新后恢复要等经济投影里的 serviceWork DTO（会话先搁置，拿到内容再水合）
      registerShopVisit(game, myScope, 'hair_salon', {
        serviceHost: {
          rehydrateFromVisit: (dto) => {
            const result = serviceHost.rehydrateFromVisit(session.enrichVisit(dto));
            if (session.awaitingProjectionContent) {
              void economyGateway
                .readProjection(game)
                .then((projection) => {
                  session.applyServerTaskProjection(projection?.serviceWork ?? null);
                })
                .catch(() => {
                  session.applyServerTaskProjection(null);
                });
            }
            return result;
          },
          close: (reason) => session.close(reason),
        },
      });

      runtime.enter();

      // ── 离场清理（释放租约、占位与交易锁、工具循环声、作用域定时器） ──
      myScope.own(() => {
        releaseSalonSeatToken();
        runtime.dispose();
        game.audio.stopToolLoop();
        for (const [taskId, lease] of [...salonLeases]) {
          worldNpcs.endLease(lease.npcId, lease.handle);
          salonLeases.delete(taskId);
        }
        npcLayer.dispose();
        if (activeModal) {
          closeModal(activeModal);
          activeModal = null;
        }
      });

      syncStatusSlot();
      syncGuideHighlight();

      showBubble(
        BEAUTY_ANCHORS.annaPost.x,
        BEAUTY_ANCHORS.annaPost.y - 68,
        'Welcome to Starlight Beauty Salon!',
        isSalonOpen()
          ? '欢迎来到星光美容院！点安娜姐姐选造型或打工吧～'
          : `现在已打烊（${formatMinuteOfDay(worldClock.settings.hours.hair_salon.openMinute)}–${formatMinuteOfDay(worldClock.settings.hours.hair_salon.closeMinute)}），可以免费照镜子试造型哦`,
        '💇',
      );
      game.speakPrompt('Welcome to Starlight Beauty Salon!');
    },
    unmount() {
      debugLayer?.dispose();
      debugLayer = null;
      clearNpcCollision(BEAUTY_MAP_ID);
      scope?.dispose();
      scope = null;
    },
  };
}
