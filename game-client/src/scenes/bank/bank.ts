import { registerSceneVenue } from '../../core/service/fourVenuesAdapter';
import { bindPetCompanionView } from '../../ui/scene/actor/petCompanionView';
/**
 * 星光银行（Starlight Bank）沉浸式场景与全流程银行业务（Doc 37 M5 & M6 + 补充项 #1 / #2 / #3 / #4 / #5）。
 *
 * 架构严格复用公共底层：
 * - SceneRuntime + SceneScope + buildBankNavGrid + findNavPath（真实连续走路，绝不瞬移，无 followWalkCamera）；
 * - SceneZoneNavigation（linear 左右边缘双语导航 + 自动朗读目标区英文名 + 浮层展开避让）；
 * - OffscreenPlayerIndicator（P0 屏外主角边缘头像指示器，点击平滑聚焦 Find Me）；
 * - EntityInteractionPanel（同一交互面板外壳：保安大叔、取号机、等候长椅、1/2 号柜台、出口大门）；
 * - LandscapeViewportController + GestureArbiter（S10 竖屏逻辑横屏 + 滑动绝不误触）；
 * - EconomyGateway + dynamicSpeech（真实人类保安/柜员/顾客、补充项 #5 取号前存单检查、
 *   等额兑换 + 储蓄存单 + 凭存单取款 + 查账与领息 + 容量感知出钞 + 离线横幅 + 同 commandId 重试）。
 */
import type { Game } from '../../game';
import type { Scene } from '../../ui/shell';
import { resolveEffectiveNpcLook } from '../../core/actor/humanLooks';
import {
  BILL_DENOM_IDS,
  COIN_DENOM_IDS,
  DENOM_IDS,
  DENOM_SPEC_MAP,
  WALLET_TIERS,
  accrueDepositInterest,
  cloneCashBag,
  emptyCashBag,
  executeBankExchange,
  splitInterestCents,
  sumCash,
  walletUsage,
  type CashBag,
  type DenomId,
  type WalletTierId,
} from '../../core/economy/currency';
import { PetFollower, PlayerWalker, type WalkDispatchStatus, type WalkRequest } from '../../core/scene/movement/actorMovement';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../core/scene/movement/actorFootprints';
import { moveSession } from '../../core/scene/movement/movementIntent';
import { BANK_STAFF_IDS } from '../../core/scene/actor/npcSchedules';
import { evaluateDirectedGate } from '../../core/scene/mapRegistry';
import { clearNpcCollision, registerNpcCollision } from '../../core/scene/actor/npcRuntime';
import { isPixelWalkable, type Vec2 } from '../../core/home/roomNav';
import { worldClock } from '../../core/scene/clock/worldClock';
import { BANK_BUSINESS_COMMANDS, isShopOpenAt, operationAllowsCommand, venueMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import { ACTIVITY_LABEL, SceneNpcLayer } from '../../ui/scene/actor/npcProjection';
import { actorSubparts, updateHumanArt, createHumanActorNode, createPetActorNode, humanActorArtKey, type HumanActorArt, type WorldActorNode } from '../../ui/scene/actor/worldActorNode';
import { worldNpcs, type LeaseHandle } from '../../ui/scene/actor/worldNpcs';
import {
  BANK_ANCHORS,
  BANK_EXCHANGE_PRESETS,
  BANK_FLOOR_MAX_X,
  BANK_FLOOR_MAX_Y,
  BANK_FLOOR_MIN_X,
  BANK_FLOOR_MIN_Y,
  BANK_MAP_ID,
  BANK_SERVICES,
  BANK_WORLD_H,
  BANK_DIRECTED_GATES,
  BANK_WORLD_W,
  BANK_ZONES,
  bankBenchInstanceOf,
  bankEntityBuild,
  buildBankEntityNav,
  precheckBankWithdraw,
  type BankExchangePreset,
  type BankServiceType,
} from '../../core/scene/bank/bankSceneDef';
import { ServiceRegistry } from '../../core/service/serviceRuntime';
import {
  bankHoursText,
  createBankQueueSession,
  createBankSettlementAdapter,
  type BankQueueSessionEvent,
  type BankQueueView,
} from '../../core/service/venues/bank';
import { entityAnchorPoint } from '../../core/scene/navigation/worldAnchors';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { SeatSessionController, type SeatSpec } from '../../core/interaction/seats';
import {
  BANK_ENTRY_ARRIVAL,
  consumePortalArrival,
  portalReturnTargetOf,
  preparePortalTransition,
} from '../../core/scene/mapRegistry';
import { setPortalReturnTarget } from '../../core/scene/navigation/portalReturn';
import { planAmountSpeech, planExchangeSpeech, planQueueCallSpeech } from '../../core/voice/dynamicSpeech.mjs';
import { makeId } from '../../core/rng';
import { equippedBagsViewOfSave } from '../../core/inventory/inventory';
import { BANK_ART_FOOT_OFFSET, renderBankBackgroundSVG } from '../../renderers/bank/bankScene';
import { renderTellerCounterSVG } from '../../renderers/fixtures/bankFixtures';
import { renderDenomSVG } from '../../renderers/economy/currency';
import { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import { FootprintLayer } from '../../ui/scene/movement/footprintLayer';
import { groundTap, GroundTapRecognizer, pointerKind } from '../../ui/scene/interaction/groundTap';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { activeOperation, operationIdFor, startShopOperation } from '../../ui/scene/service/shopOperation';
import {
  economyGateway,
  isEconomyOnline,
  renderEconomyRetryBar,
  renderOfflineEconomyBanner,
  shouldUseServerEconomy,
  type EconomyGatewayResult,
} from '../../storage/economyGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, motionOn, flyCoinsFrom, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { triggerCelebration } from '../../ui/motion/celebration';
import { LandscapeViewportController, clientDeltaToLogical } from '../../ui/interaction/landscapeViewport';
import { focusZoneCamera2D, zoneForCamera2D } from '../../ui/interaction/sceneCamera';
import { arbitratePointerGesture } from '../../ui/scene/interaction/gestureArbiter';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { EntityInteractionPanel } from '../../ui/scene/interaction/objectActionMenu';
import { OffscreenPlayerIndicator } from '../../ui/scene/navigation/offscreenIndicator';
import { SceneRuntime } from '../../ui/scene/sceneRuntime';
import { registerSceneStatusSource } from '../../ui/scene/sceneStatusSlot';
import type { CollisionDebugLayer } from '../../ui/scene/navigation/collisionDebug';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { createSceneTimedEventsOrNull, watchVenueOpen } from '../../ui/scene/service/serviceEvents';
import { createSceneServiceHost } from '../../ui/scene/service/serviceRuntime';
import { createServiceProjectionBinding, type ServiceProjectionBinding } from '../../ui/scene/service/serviceProjection';
import { SceneScope } from '../../ui/scope';
import { registerShopVisit } from '../../ui/scene/service/shopVisit';

/** 银行职员的后台通道：柜员在柜台后面走动，玩家与宠物止步于营业大厅（NPC 规划路线用同一份门禁） */
const BANK_STAFF_GATE = BANK_DIRECTED_GATES[0];

/** 沿用历史的场景钩子：端到端用例与热点点击继续用这些 data-* 找到职员 */
const BANK_STAFF_ATTR: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  owen: { 'data-bank-actor': 'guard' },
  grace: { 'data-bank-actor': 'teller_1' },
  david: { 'data-bank-actor': 'teller_2' },
};
const TELLER_OF: Readonly<Record<1 | 2, { id: string; post: string; other: string; otherPost: string }>> = {
  1: { id: 'grace', post: 'b_teller_work_1', other: 'david', otherPost: 'b_teller_work_2' },
  2: { id: 'david', post: 'b_teller_work_2', other: 'grace', otherPost: 'b_teller_work_1' },
};

const PAY_DENOMS: readonly DenomId[] = ['bill_50', 'bill_20', 'bill_10', 'bill_5', 'coin_5', 'coin_2', 'coin_1'];

export function bankScene(game: Game): Scene {
  let scope: SceneScope | null = null;
  let runtime: SceneRuntime | null = null;
  let viewportCtrl: LandscapeViewportController | null = null;
  let panel: EntityInteractionPanel | null = null;
  let zoneNav: SceneZoneNavigation | null = null;
  let voiceQueue: SceneVoiceQueue | null = null;
  let activeCounterModal: ModalHandle | null = null;
  let debugLayer: CollisionDebugLayer | null = null;

  let queueHost: ReturnType<typeof createSceneServiceHost> | null = null;
  let queueSession: ReturnType<typeof createBankQueueSession> | null = null;
  let timedEvents: ReturnType<typeof createSceneTimedEventsOrNull> = null;
  const IDLE_QUEUE_VIEW: BankQueueView = {
    status: 'idle',
    service: null,
    counterNo: 1,
    code: '',
    displayNumber: 0,
    nowServingCode: 'A01',
    nowServingCounterNo: 1,
    taskId: null,
    ticketId: null,
    arriveRemainingMs: null,
  };
  const queueView = (): BankQueueView => queueSession?.view() ?? IDLE_QUEUE_VIEW;

  return {
    mount(root: HTMLElement): void {
      scope = new SceneScope();
      const myScope = scope;
      const lang = () => game.s.settings.languageMode;
      const label = (en: string, zh: string) => bilingual(en, zh, lang());

      // ── 59 号 M5：银行取号排队走服务运行层（Business 会话 + 内核队列 / 工单；2200 / 35000 计时由宿主可见时钟推进） ──
      const queueRegistry = new ServiceRegistry('production');
      const bankSettlement = createBankSettlementAdapter({ nowMs: () => worldClock.realNow() });
      registerSceneVenue(queueRegistry, 'bank', bankSettlement);
      queueHost = createSceneServiceHost({
        venueId: 'bank',
        scope: myScope,
        registry: queueRegistry,
        actorId: game.s.profile.characterId,
      });
      let onQueueEvent: (event: BankQueueSessionEvent) => void = () => undefined;
      queueSession = createBankQueueSession({
        host: queueHost,
        characterId: game.s.profile.characterId,
        useServer: () => shouldUseServerEconomy(game),
        startOperation: (service) => startShopOperation(game, 'bank', 'bank_business', service),
        onEvent: (event) => onQueueEvent(event),
      });
      myScope.own(() => {
        queueSession?.dispose();
        queueSession = null;
      });
      registerShopVisit(game, myScope, 'bank', {
        // 59 号补充 1：进店 / 业务登记 / 查询的答复交给银行的取号会话（银行业务按 issued 重排票）再由宿主恢复，
        // 这次营业会话结束（切换 / 退出 / 被接管）时宿主按 takeover 逆序释放
        serviceHost: {
          rehydrateFromVisit: (dto) => {
            if (!queueHost) return undefined;
            return queueHost.rehydrateFromVisit(queueSession ? queueSession.enrichVisit(dto) : dto);
          },
          close: (reason) => {
            if (queueSession) queueSession.close(reason);
            else queueHost?.close(reason);
          },
        },
      });
      // 59 号 F13 / T29：服务投影绑定复用超市同一条只读投影（状态槽 / 面板字幕 / 轻提醒）；
      // panel 在下方才实例化，用属性代理把面板的实时状态交给绑定，宿主事件就能就地刷新打开的银行面板
      const projection: ServiceProjectionBinding = createServiceProjectionBinding(queueHost, {
        panel: {
          get isOpen() { return panel?.isOpen ?? false; },
          get targetId() { return panel?.targetId ?? null; },
          update: (config) => panel?.update(config),
        },
      });
      // 进入星光银行时异步刷新服务端权威经济投影（获取最新银行存单与利息）
      if (isEconomyOnline(game)) {
        void economyGateway.refreshProjection(game);
      }

      const arrival = consumePortalArrival(game.s.profile.characterId, 'bank');

      const stageWrap = h('div', {
        class: 'bank-scene-root immersive-scene-root',
        'data-bank-scene': 'true',
      });
      const stageEl = h('div', { class: 'bank-stage', 'data-bank-stage': 'true' });
      const worldEl = h('div', {
        class: 'bank-world',
        style: { width: `${BANK_WORLD_W}px`, height: `${BANK_WORLD_H}px` },
      });

      const bgHost = h('div', { class: 'bank-bg-host' });
      bgHost.innerHTML = renderBankBackgroundSVG(queueView().nowServingCode, queueView().counterNo);

      // Doc 39 M3/M5：统一 SVG 世界实体与柜台遮挡层（彻底淘汰 HTML left/top/zIndex 定位，共享 SceneRenderer 增量排序）
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const entitiesSvg = document.createElementNS(SVG_NS, 'svg');
      entitiesSvg.setAttribute('viewBox', `0 0 ${BANK_WORLD_W} ${BANK_WORLD_H}`);
      entitiesSvg.setAttribute('width', String(BANK_WORLD_W));
      entitiesSvg.setAttribute('height', String(BANK_WORLD_H));
      entitiesSvg.setAttribute('class', 'bank-entities-svg');
      // 47 号 §6：脚印层在人物之下、背景之上（银行地面统一按室内瓷砖）
      const groundFx = document.createElementNS(SVG_NS, 'g');
      groundFx.setAttribute('data-layer', 'ground-fx');
      const footprints = new FootprintLayer(groundFx);
      const yLayer = document.createElementNS(SVG_NS, 'g');
      yLayer.setAttribute('data-layer', 'y-sorted');
      const fxLayer = document.createElementNS(SVG_NS, 'g');
      fxLayer.setAttribute('data-layer', 'fx');

      const hotspotsLayer = h('div', { class: 'bank-hotspots-layer' });
      const subtitleBar = h('div', {
        class: 'scene-subtitle-pill bank-subtitle',
        'data-bank-subtitle': 'true',
        hidden: true,
      });
      const ticketBanner = h('div', {
        class: 'bank-ticket-pill',
        'data-bank-ticket-pill': 'true',
        hidden: true,
      });

      // 打烊后的大厅夜色：亮度按营业表写入 CSS 变量，叫号屏与入口灯保持可见
      const night = document.createElementNS(SVG_NS, 'rect');
      night.setAttribute('class', 'tw-night tw-night-indoor');
      night.setAttribute('width', '100%');
      night.setAttribute('height', '100%');
      night.setAttribute('pointer-events', 'none');
      entitiesSvg.append(groundFx, yLayer, night, fxLayer);

      worldEl.append(bgHost, entitiesSvg, hotspotsLayer);
      stageEl.append(worldEl, ticketBanner, subtitleBar);
      stageWrap.appendChild(stageEl);
      mount(root, stageWrap);

      voiceQueue = new SceneVoiceQueue(game, myScope);

      const statusListeners = new Set<() => void>();
      const notifyStatus = () => {
        for (const fn of statusListeners) fn();
      };
      myScope.own(
        registerSceneStatusSource({
          getStatus: () => {
            const q = queueView();
            // 没有取号 / 排队时交给公共服务投影（岗位 / 工单 / 票号），有本地票时保留银行自己的号段文案（B02 等）
            if (q.status === 'idle') return projection.status();
            if (q.status === 'waiting') {
              return {
                icon: '🎫',
                en: `Ticket ${q.code} · 1 ahead`,
                zh: `号码 ${q.code} · 前面 1 位`,
                tone: 'info',
              };
            }
            if (q.status === 'called') {
              return {
                icon: '🔔',
                en: `${q.code} → Counter #${q.counterNo}`,
                zh: `请 ${q.code} 到 ${q.counterNo} 号柜台`,
                tone: 'success',
              };
            }
            if (q.status === 'missed') {
              return {
                icon: '⏳',
                en: `Missed ${q.code}`,
                zh: `${q.code} 已过号`,
                tone: 'warn',
              };
            }
            return {
              icon: '🏦',
              en: `Serving ${q.code} · #${q.counterNo}`,
              zh: `${q.counterNo} 号柜台办理中`,
              tone: 'success',
            };
          },
          subscribe: (fn) => {
            statusListeners.add(fn);
            return () => statusListeners.delete(fn);
          },
        }),
      );

      myScope.own(
        registerMapOverviewProvider(() => ({
          mapId: 'bank',
          titleEn: 'Starlight Bank',
          titleZh: '星光银行',
          worldBounds: { minX: 0, minY: 0, maxX: BANK_WORLD_W, maxY: BANK_WORLD_H },
          playerPos: { x: walker.pos.x, y: walker.pos.y, facing: walker.facingDir },
          zones: BANK_ZONES.map((z) => ({
            id: z.id,
            en: z.en,
            zh: z.zh,
            icon: z.icon,
            x: z.minX,
            y: 0,
            w: z.maxX - z.minX,
            h: BANK_WORLD_H,
          })),
          landmarks: Object.values(BANK_ANCHORS).filter(a => a.id !== 'bank_guard').map(a => {
            const door = a.id.endsWith('_door');
            const w = a.id.startsWith('counter') ? 144 : a.id.startsWith('bench') ? 98 : 64;
            return { ...a, x: a.x - w / 2, y: a.y - 48, w, h: 48, icon: '',
              kind: door ? 'door' as const : 'fixture' as const };
          }),
        })),
      );

      let subtitleOff: (() => void) | null = null;
      const showSubtitle = (en: string, zh: string, ms = 3400) => {
        subtitleOff?.();
        subtitleBar.hidden = false;
        mount(subtitleBar, bilingual(en, zh, lang()));
        subtitleOff = myScope.after(ms, () => {
          subtitleBar.hidden = true;
          subtitleOff = null;
        });
      };

      const refreshCallScreen = () => {
        const q = queueView();
        const screenText = bgHost.querySelector('[data-bank-screen-code="true"]');
        if (screenText) {
          const nextText = `${q.nowServingCode || 'A01'} → #${q.nowServingCounterNo}`;
          if (screenText.textContent !== nextText) screenText.textContent = nextText;
        }
        updateCountersArt(q.status === 'called' || q.status === 'serving' ? q.counterNo : null);
        notifyStatus();
        // 正常叫号状态已收敛到全局顶部只读 SceneStatusSlot；仅过号时提供轻量重叫条，绝不常驻遮挡画面
        if (q.status !== 'missed') {
          ticketBanner.hidden = true;
          return;
        }
        ticketBanner.hidden = false;
        mount(
          ticketBanner,
          h('span', { class: 'btp-badge' }, `🎫 ${q.code}`),
          h('span', { class: 'btp-text' }, label(`Missed ${q.code}`, `${q.code} 已过号`)),
          candyBtn(label('Recall', '重叫'), 'pink', () => {
            // 重叫发起的叫号事件会走 onQueueEvent 的 called 分支（刷新 + 重新计过号 + 播报），这里不重复播
            queueSession?.recallMissed();
            refreshCallScreen();
          }, { class: 'btn-xs', 'data-bank-recall': 'true' }),
        );
      };

      // 取号会话的事件 → 原有界面反馈（叫号语音、字幕、重叫条、状态槽都从同一个只读视图派生）
      onQueueEvent = (event: BankQueueSessionEvent) => {
        switch (event.type) {
          case 'issued':
            game.audio.coin();
            refreshCallScreen();
            showSubtitle(
              `Your ticket is ${event.view.code}. Please wait a moment!`,
              `已取号 ${event.view.code}，请到等候区稍等一下哦～`,
              3000,
            );
            game.speakAction('Please take a number.');
            return;
          case 'adopted':
            refreshCallScreen();
            showSubtitle(
              `Your ticket is ${event.view.code}. Please wait a moment!`,
              `已接回你的号码 ${event.view.code}，请稍等叫号哦～`,
              3000,
            );
            return;
          case 'called': {
            game.audio.sparkle();
            refreshCallScreen();
            const callPlan = planQueueCallSpeech(event.view.displayNumber || 1, 'please');
            voiceQueue?.speakDynamicPlan(callPlan);
            showSubtitle(
              `${callPlan.en} Counter ${event.view.counterNo}!`,
              `${callPlan.zh} 请到 ${event.view.counterNo} 号柜台办理！`,
              4500,
            );
            return;
          }
          case 'missed':
            refreshCallScreen();
            showSubtitle('Your number was missed. Tap Recall!', '过号啦，点「重叫」可以重新叫号哦！', 3500);
            return;
          case 'issueFailed':
            game.audio.gentle();
            showSubtitle(event.failure.messageEn, event.failure.messageZh, 3200);
            return;
          case 'serving':
          case 'settled':
          case 'ended':
            refreshCallScreen();
            return;
          case 'changed':
            // 倒计时走秒只在可见时钟上流动，状态槽不显示秒数：不必每帧重画
            return;
        }
      };

      const runtimeInst = new SceneRuntime({
        sceneId: 'bank',
        sessionId: makeId('bank'),
        scope: myScope,
        cameraBounds: {
          worldMinX: 0,
          worldMaxX: BANK_WORLD_W,
          worldMinY: 0,
          worldMaxY: BANK_WORLD_H,
          cameraAxes: 'x',
          viewH: BANK_WORLD_H,
        },
        initialCamX: 0,
      });
      runtime = runtimeInst;

      // ── 公共 SceneRenderer：柜台、主角、宠物与职员 / 来客都是稳定实体 ──
      const renderer = new SceneRenderer({ svg: entitiesSvg, diagnostics: runtimeInst.diagnostics });
      runtimeInst.attachRenderer(renderer);
      runtimeInst.diagnostics.recordFullRebuild();

      let lastActiveCounter: 1 | 2 | null | undefined = undefined;
      const counter1G = document.createElementNS(SVG_NS, 'g');
      counter1G.setAttribute('class', 'bank-counter-node');
      counter1G.setAttribute('data-bank-counter', '1');
      const counter2G = document.createElementNS(SVG_NS, 'g');
      counter2G.setAttribute('class', 'bank-counter-node');
      counter2G.setAttribute('data-bank-counter', '2');
      const updateCountersArt = (activeCounterNo: 1 | 2 | null) => {
        if (activeCounterNo === lastActiveCounter) return;
        lastActiveCounter = activeCounterNo;
        counter1G.innerHTML = renderTellerCounterSVG({ counterNum: 1, open: true, active: activeCounterNo === 1 });
        counter2G.innerHTML = renderTellerCounterSVG({ counterNum: 2, open: true, active: activeCounterNo === 2 });
      };
      updateCountersArt(null);
      // 两个透明玻璃柜台（sortY = 柜台锚点上方 3：柜员在台后、顾客在台前，前后遮挡自然成立）；
      // 脚点和渲染器背景图里的柜台同一张表（BANK_ANCHORS + BANK_ART_FOOT_OFFSET），不在这里抄坐标
      const counterFoot = (a: { x: number; y: number }): { x: number; y: number; sortY: number } => ({ x: a.x, y: a.y + BANK_ART_FOOT_OFFSET.counter, sortY: a.y - 3 });
      const counter1At = counterFoot(BANK_ANCHORS.counter1);
      const counter2At = counterFoot(BANK_ANCHORS.counter2);
      renderer.add(
        { id: 'counter_1', assetId: 'bank.counter_1', layer: 'y-sorted', ...counter1At, visible: true, neverCull: true },
        { root: counter1G },
      );
      renderer.add(
        { id: 'counter_2', assetId: 'bank.counter_2', layer: 'y-sorted', ...counter2At, visible: true, neverCull: true },
        { root: counter2G },
      );

      // ── 主角与宠物：公共移动核心（与小屋同一套速度 / 步态 / 到达与取消） ──
      let seated = false;
      /** 座椅公共底层会话（与小镇 / 超市同一套）：座位 token 预约 / 释放与落座 / 起身闭环统一由它执行 */
      let seatSession: SeatSessionController | null = null;
      const playerLook = (): HumanActorArt => ({
        look: { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit },
        equippedBags: equippedBagsViewOfSave(game.s),
        seated,
      });
      // 49 号 §3：点地面的双击识别（拖镜头、多指、pointercancel、分区导航时清掉）
      // 57 号 M3 / R1：碰撞几何和导航都从实体注册表来——清单（取号机、三张长椅、两个柜台、门洞、叫号屏）整批登记进
      // SceneRuntime.geometry（卸载随运行时清空，不再每次挂载各自建一张永不清理的注册表），寻路用按身位膨胀的细格
      const geometry = runtimeInst.geometry;
      const bankManifest = bankEntityBuild();
      for (const def of bankManifest.defs) geometry.registerDefinition(def);
      geometry.registerEntities(bankManifest.instances);
      const bankGeometry = geometry.registry;
      /** 某个实例某个锚点的世界点（站位 / 座位 / 门槛）：走近设施、入座都读注册表，不再读手写锚点表 */
      const stand = (instanceId: string, anchorId = 'approach'): Vec2 => entityAnchorPoint(bankGeometry, instanceId, anchorId) ?? BANK_ENTRY_ARRIVAL.point;
      let bankNav = buildBankEntityNav(bankGeometry);
      let navGrid = bankNav.inflated;
      // 57-B：居民在这张地图上的实体碰撞上下文（时间线上的人推进时对照注册表；动态层的登记那一半在 59 的 worldNpcs）
      registerNpcCollision(BANK_MAP_ID, bankGeometry, navGrid);
      const groundTaps = new GroundTapRecognizer();
      const walker = new PlayerWalker(
        { x: arrival?.point.x ?? BANK_ENTRY_ARRIVAL.point.x, y: arrival?.point.y ?? BANK_ENTRY_ARRIVAL.point.y },
        {
          grid: navGrid,
          session: moveSession,
          gateCheck: (from, path) => {
            let prev = from;
            for (const next of path) {
              const res = evaluateDirectedGate(BANK_STAFF_GATE, prev, next, { actorKind: 'player' });
              if (!res.allowed) return res;
              prev = next;
            }
            return null;
          },
          hooks: {
            onUnreachable: () => {
              game.audio.gentle();
              showSubtitle("I can't reach that spot.", '那里过不去，绕一下再走吧～', 2000);
            },
            onBlocked: (gate) => {
              game.audio.gentle();
              showSubtitle(gate.messageEn ?? '', gate.messageZh ?? '', 2600);
            },
            onWalkStart: (dest) => {
              if (seated) {
                seatSession?.standUp({ reposition: false });
                walker.setLocked(false);
              }
              spawnTapRipple(renderer, dest, (ms, fn) => void myScope.after(ms, fn));
            },
            // 49 号 §3：双击升级为跑，目的地再荡开第二道波纹
            onRunStart: (dest) => spawnTapRipple(renderer, dest, (ms, fn) => void myScope.after(ms, fn), true),
          },
        },
      );
      walker.setFacingDir(arrival?.facing ?? BANK_ENTRY_ARRIVAL.facing);
      // 57 号 M1 §3.3：玩家和小屋是同一个身位（PLAYER_FOOTPRINT，半径 11），不在场景里写 4 那种过渡值；
      // 57-B：actorId 把主角登记进注册表的动态层（角色之间的软碰撞 / 窄道让行靠它）
      const playerCollision = { registry: bankGeometry, mapId: BANK_MAP_ID, footprint: PLAYER_FOOTPRINT, actorId: 'player' };
      walker.setCollisionContext(playerCollision);
      let lastPlayerKey = '';
      const playerNode = createHumanActorNode(game.content, playerLook(), {
        content: game.content,
        // room-character 不能省：四向画面只显示朝向那一面的样式（base.css）挂在 .room-character 上，
        // 少了它正面 / 背面 / 侧面三张会同时画出来叠在一起
        cls: 'room-character bank-actor is-player',
        hit: { x: -36, y: -104, width: 72, height: 112 },
        attrs: { 'data-bank-player': 'true', 'data-entity': 'player' },
        assetKey: 'bank.player',
      });
      playerNode.root.style.pointerEvents = 'none';
      renderer.add(
        { id: 'player', assetId: 'bank.player', layer: 'y-sorted', x: walker.pos.x, y: walker.pos.y, sortY: walker.pos.y, visible: true, facing: walker.facingDir, neverCull: true },
        actorSubparts(playerNode),
      );

      const petDef = game.content.petDef(game.s.pet.kind);
      const petStart = { x: arrival?.petPoint.x ?? BANK_ENTRY_ARRIVAL.petPoint.x, y: arrival?.petPoint.y ?? BANK_ENTRY_ARRIVAL.petPoint.y };
      const petFollower = new PetFollower(petStart, { species: petDef?.id, grid: navGrid });
      if (petDef) {
        petFollower.setCollisionContext({ registry: bankGeometry, mapId: BANK_MAP_ID, footprint: PET_FOOTPRINT, actorId: 'pet:follower' });
        myScope.own(() => petFollower.setCollisionContext(undefined));
      }
      const petNode: (WorldActorNode & { appearanceKey: string }) | null = petDef
        ? createPetActorNode(game.content, { kind: game.s.pet.kind, accessory: game.s.pet.accessory, color: game.s.pet.color }, {
            content: game.content,
            cls: 'room-pet bank-pet',
            attrs: { 'data-bank-pet': 'true', 'data-entity': 'pet' },
            assetKey: 'bank.pet',
          })
        : null;
      const paintCompanion = petNode ? bindPetCompanionView(petNode, petFollower, motionOn) : undefined;
      if (petNode) {
        petNode.root.style.pointerEvents = 'none';
        renderer.add(
          { id: 'pet', assetId: 'bank.pet', layer: 'y-sorted', x: petStart.x, y: petStart.y, sortY: petStart.y, visible: true, facing: 'down', neverCull: true },
          actorSubparts(petNode),
        );
      }

      // ── 职员与来客：会话级居民时间线的投影（保安、两位柜员按班表在岗 / 轮休，来客取号候场） ──
      // 显式预热本行职员（进店就要见到人），其余居民交给空闲队列
      worldNpcs.prewarm(BANK_STAFF_IDS);
      const bankSummons = new Map<string, { post: string; handle: LeaseHandle }>();
      const breakHeld = new Set<string>();
      /** 柜员还在回窗口的路上：记下「到了之后才开始办业务」 */
      const pendingCounterOpen = new Map<1 | 2, () => void>();
      const npcLayer = new SceneNpcLayer({
        renderer,
        mapId: 'bank',
        content: game.content,
        diagnostics: runtimeInst.diagnostics,
        playerPos: () => walker.pos,
        seatAccess: { collision: playerCollision, grid: () => navGrid, instanceOf: bankBenchInstanceOf },
        footsteps: { layer: () => footprints, visible: (x, y) => runtimeInst.isWorldPointOnScreen(x, 64, y) },
        resolveResidentLook: (id, nowMs) => resolveEffectiveNpcLook(game.content, id, game.hasProfile ? game.s : null, nowMs),
        attrsFor: (id) => BANK_STAFF_ATTR[id] ?? { 'data-bank-actor': 'visitor' },
        onTap: (id) => {
          game.audio.click();
          const view = npcLayer.viewOf(id);
          if (!view) return;
          void game.emit({ type: 'talk', npc: id });
          npcLayer.approach(id, {
            walkTo: (target, onArrive, onCancel) => walker.walkToPoint(target, target.x, onArrive, { onCancel }),
            onArrive: (live) => {
              void live;
              if (id === 'owen') {
                game.speakAction('Welcome to Starlight Bank! Please get a number at the ticket machine.');
                showSubtitle('Welcome to Starlight Bank! Please get a number at the ticket machine.', '欢迎来到星光银行！请先去前面取号机取号哦。', 3200);
              } else {
                const line = ACTIVITY_LABEL[view.activity];
                showSubtitle(line.en, `${view.nameZh}：${line.zh}`, 2600);
              }
              worldNpcs.pause(id, 'talk', worldClock.now() + 5000);
            },
          });
        },
      });
      // 离开银行：把借调 / 暂停都交还给日程，居民在别处从原地继续
      myScope.own(() => {
        pendingCounterOpen.clear();
        for (const [id, s] of bankSummons.entries()) worldNpcs.endLease(id, s.handle);
        for (const id of breakHeld) worldNpcs.resume(id, 'hold');
        npcLayer.dispose();
      });
      /** 这位柜员此刻是否真的站在窗口（正在走回去的路上不算） */
      const tellerAtPost = (no: 1 | 2): boolean => {
        const leg = npcLayer.viewOf(TELLER_OF[no].id)?.placement.leg;
        return leg?.kind === 'act' && leg.at.anchorId === TELLER_OF[no].post;
      };
      /** 玩家要到柜台办业务：当班柜员若在休息 / 巡场，立刻从当前位置走回窗口（借调被拒绝时状态不变） */
      const ensureTellerAtPost = (no: 1 | 2): void => {
        const t = TELLER_OF[no];
        if (worldNpcs.hasLease(t.id)) return;
        const leg = npcLayer.viewOf(t.id)?.placement.leg;
        if (!leg || (leg.kind === 'act' && leg.at.anchorId === t.post)) return;
        const result = worldNpcs.startLease(t.id, {
          owner: 'bank',
          taskId: `bank-summon:${t.id}:${t.post}`,
          final: 'stay',
          stops: [{ mapId: 'bank', anchorId: t.post, activity: 'work', facing: 'down' }],
        });
        if (result.ok) bankSummons.set(t.id, { post: t.post, handle: result.handle });
      };

      const paintPlayer = (): void => {
        const key = humanActorArtKey(playerLook());
        if (key !== lastPlayerKey) {
          lastPlayerKey = key;
          updateHumanArt(renderer, 'player', game.content, playerLook(), key);
        }
        const walking = walker.walking;
        // 49 号 §5：走和跑不再整身起伏，腿脚 / 手臂由步态（与脚印同一个相位）局部更新
        renderer.update('player', {
          x: walker.pos.x,
          y: walker.pos.y,
          sortY: walker.pos.y,
          facing: seated ? (seatSession?.active?.facing ?? 'down') : walker.facingDir,
          flipX: !seated && walker.facingDir === 'left' ? -1 : 1,
          walking,
          jogging: walker.jogging,
          skipping: walking && walker.skipping,
          poseLocked: seated,
          gait: seated ? null : footprints.gaitOf('player'),
        });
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
      };

      paintPlayer();
      renderer.flush();

      /** 起身：释放座位预约 / 占用并回到合法脱离站位、解除姿态锁（坐在长椅上时点地面或选择别的交互都先走这里） */
      const standUp = (): void => {
        seatSession?.standUp();
      };

      // 57 号 R3 / R4 / H-07：统一交互生命周期（走位仍由本场景 PlayerWalker 完成，只做端口适配）。
      // 到达才执行 perform、动作句只在提交后读一次；座位经 OccupancyManager 预约，取消 / 失败自动释放。
      const interaction = new InteractionLifecycle({
        actions: runtimeInst.actions,
        occupancy: runtimeInst.occupancy,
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
            toast('过不去那里哦，换个位置再试试吧～', 'gentle');
          }
          return status;
        },
        voice: voiceQueue?.interactionPort() ?? null,
      });

      // ── 统一交互面板外壳 ──
      const panelInst = new EntityInteractionPanel(myScope);
      stageEl.appendChild(panelInst.el);
      panelInst.onLayoutChange((layout) => {
        zoneNav?.setOccludedSides(layout ? layout.occludedSides : null);
      });
      panel = panelInst;

      // ── 边缘双语分区导航（linear 左右底角，不移动人物、自动朗读目的区英文名、无常驻圆球） ──
      const navInst = new SceneZoneNavigation({
        scope: myScope,
        zones: BANK_ZONES,
        mode: 'linear',
        showQuickIndex: false,
        initialZoneId: arrival?.zoneId ?? 'entrance',
        onNavigate: (zone) => {
          panelInst.close();
          // 镜头去了别处：之前点过的那一下不能再算双击
          groundTaps.clear();
          const target = focusZoneCamera2D(zone, runtimeInst.camera.metrics);
          runtimeInst.setCameraTarget(target.x);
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

      // ── 被动只读屏外方向提示（严禁点击切镜头或瞬移） ──
      const offInst = new OffscreenPlayerIndicator({ scope: myScope, onFindPlayer: () => {} });
      stageEl.appendChild(offInst.el);

      // ── 真实行走（在按注册表派生的细格上 A* 寻路，绝不瞬移，不强拉镜头） ──
      const walkTo = (tx: number, ty: number, onArrive?: () => void, req?: Pick<WalkRequest, 'forceRun'>): WalkDispatchStatus => {
        const clampedX = Math.max(BANK_FLOOR_MIN_X, Math.min(BANK_FLOOR_MAX_X, tx));
        const clampedY = Math.max(BANK_FLOOR_MIN_Y, Math.min(BANK_FLOOR_MAX_Y, ty));
        const status = walker.walkToSpot({ x: clampedX, y: clampedY }, { onArrive, arrivalFacing: 'keep_last', ...req });
        if (status !== 'unreachable') return status;
        const near = nearestStandable({ x: clampedX, y: clampedY });
        if (near) {
          const retry = walker.walkToSpot(near, { onArrive, arrivalFacing: 'keep_last', ...req });
          if (retry !== 'unreachable') return retry;
        }
        if (onArrive) {
          game.audio.gentle();
          toast('过不去那里哦，换个位置再试试吧～', 'gentle');
        }
        return 'unreachable';
      };
      /** 座位等落在碰撞体里的点：取它下方最近的合法站位 */
      const nearestStandable = (pt: { x: number; y: number }): { x: number; y: number } | null => {
        for (let dy = 18; dy <= 90; dy += 18) {
          if (isPixelWalkable(navGrid, pt.x, pt.y + dy)) return { x: pt.x, y: pt.y + dy };
        }
        return null;
      };

      const bankClosed = (): boolean => !isShopOpenAt('bank', venueMinuteOfDay(worldClock.now()), worldClock.settings.hours);
      const startTicketFor = (service: BankServiceType): void => {
        // 打烊后不再发新号：已在店里的玩家可以办完手上的业务或随时离开
        if (bankClosed()) {
          game.audio.gentle();
          toast(`星光银行已打烊（${bankHoursText()}），明天再来办业务吧～`, 'gentle');
          return;
        }
        // 补充项 #5：取款前置存单检查
        if (service === 'withdraw') {
          const check = precheckBankWithdraw(
            game.s.inventory.walletReceipts ?? [],
            game.s.inventory.piggyReceipts ?? [],
          );
          if (check.status !== 'ok') {
            game.audio.gentle();
            openWithdrawPrecheckModal(check.messageEn, check.messageZh);
            return;
          }
        }
        if (!queueSession) return;
        // 取号 = 开始一笔柜台业务（43 号 §11.5）：服务端模式由会话先开始业务、等服务端确认了才出号；
        // 本地模式直接在内核签发；断网 / 拒绝 / 内核守卫都通过会话的 issueFailed 事件统一提示
        void queueSession.takeTicket(service);
      };

      const openWithdrawPrecheckModal = (msgEn: string, msgZh: string) => {
        openModal({
          title: 'Bring Your Savings Receipt / 请带上银行存单',
          titleContent: label('Bring Your Savings Receipt', '取款前先看看存单'),
          closeContent: label('Close', '关闭'),
          kind: 'notice',
          className: 'modal-notice',
          content: h(
            'div',
            { class: 'bank-precheck-body', 'data-bank-withdraw-precheck': 'true' },
            h('p', null, label(msgEn, msgZh)),
          ),
          actions: [
            {
              label: label('Check Balance & Claim Interest', '先取号查账 / 领利息'),
              variant: 'mint',
              onClick: () => startTicketFor('inquiry'),
            },
            {
              label: label('Okay, Got It', '知道啦'),
              variant: 'cream',
            },
          ],
        });
      };

      // ── 柜台全流程业务弹窗（兑换 / 存钱 / 取款 / 查账与领息） ──
      const openCounterServiceModal = (counterNo: 1 | 2, initialTab?: BankServiceType) => {
        // 当班柜员若正在休息：玩家来了就回窗口（班表的下一段在岗时间到了再交还日程）；
        // 人还没走到窗口之前不开始办业务：提示稍等，到位后再打开
        ensureTellerAtPost(counterNo);
        if (!tellerAtPost(counterNo)) {
          if (pendingCounterOpen.has(counterNo)) return;
          pendingCounterOpen.set(counterNo, () => openCounterServiceModal(counterNo, initialTab));
          const teller = game.content.npcs.get(TELLER_OF[counterNo].id);
          showSubtitle(`${teller?.en ?? 'The teller'} is coming back to the counter.`, `${teller?.name ?? '柜员'}正在回窗口，请稍等一下哦～`, 2600);
          return;
        }
        const queueNow = queueView();
        if (queueNow.status === 'called') {
          // 走到柜台：票 called → serving、工单 issued → active（到位才服务）
          queueSession?.confirmArrival();
          refreshCallScreen();
        }
        window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: true, source: 'bank-counter' } }));

        let tab: BankServiceType = initialTab ?? queueNow.service ?? (counterNo === 2 ? 'deposit' : 'exchange');
        let exchangeCustom = false;
        let giveBag: CashBag = emptyCashBag();
        let recvBag: CashBag = emptyCashBag();
        let depositBag: CashBag = emptyCashBag();
        let busy = false;
        let lastError: Extract<EconomyGatewayResult, { ok: false }> | null = null;
        let pendingRetry: (() => void) | null = null;
        let noticeText = '';

        const body = h('div', { class: 'bank-counter-modal', 'data-bank-counter-modal': String(counterNo) });

        const execExchange = async (
          give: Partial<Record<DenomId, number>>,
          receive: Partial<Record<DenomId, number>>,
          reuseCmdId?: string,
        ) => {
          if (busy) return;
          lastError = null;
          pendingRetry = null;

          // 找出代表面额供动态英语播报（如 "Five 1-star coins exchange for one 5-star banknote."）
          const giveEntries = DENOM_IDS.filter((id) => (give[id] ?? 0) > 0);
          const recvEntries = DENOM_IDS.filter((id) => (receive[id] ?? 0) > 0);

          if (!shouldUseServerEconomy(game)) {
            const ok = await game.do({ type: 'bankExchange', give, receive });
            if (ok) {
              finishExchangeFx(give, receive, giveEntries, recvEntries);
            }
            renderCounter();
            return;
          }

          busy = true;
          renderCounter();
          const cmdId = reuseCmdId ?? makeId('cmd');
          const res = await economyGateway.submit(game, { kind: 'bank_exchange', give, receive }, { commandId: cmdId, operationId: operationIdFor(game, 'bank', { kind: 'bank_exchange' }) });
          busy = false;
          if (!res.ok) {
            lastError = res;
            if (res.retryable) pendingRetry = () => void execExchange(give, receive, cmdId);
            game.audio.gentle();
            renderCounter();
            return;
          }
          finishExchangeFx(give, receive, giveEntries, recvEntries);
          renderCounter();
        };

        const finishExchangeFx = (
          give: Partial<Record<DenomId, number>>,
          receive: Partial<Record<DenomId, number>>,
          giveEntries: DenomId[],
          recvEntries: DenomId[],
        ) => {
          giveBag = emptyCashBag();
          recvBag = emptyCashBag();
          game.audio.fanfare();
          triggerCelebration();
          flyCoinsFrom(body, 5);
          if (giveEntries.length === 1 && recvEntries.length === 1) {
            const gId = giveEntries[0];
            const rId = recvEntries[0];
            const plan = planExchangeSpeech(give[gId] ?? 1, gId, receive[rId] ?? 1, rId, 'exchange');
            voiceQueue?.speakDynamicPlan(plan);
            noticeText = `✨ ${plan.zh}`;
          } else {
            const amt = sumCash(receive);
            const plan = planAmountSpeech('have', amt);
            voiceQueue?.speakDynamicPlan(plan);
            noticeText = `✨ 等额兑换 ${amt} 星光币完成！`;
          }
        };

        const execDeposit = async (cash: CashBag, reuseCmdId?: string) => {
          if (busy || sumCash(cash) <= 0) return;
          lastError = null;
          pendingRetry = null;

          if (!shouldUseServerEconomy(game)) {
            toast('银行存钱生息需要连接账号服务器以签发权威存单哦。', 'gentle');
            return;
          }

          busy = true;
          renderCounter();
          const cmdId = reuseCmdId ?? makeId('cmd');
          const res = await economyGateway.submit(game, { kind: 'bank_deposit', cash }, { commandId: cmdId, operationId: operationIdFor(game, 'bank', { kind: 'bank_deposit' }) });
          busy = false;
          if (!res.ok) {
            lastError = res;
            if (res.retryable) pendingRetry = () => void execDeposit(cloneCashBag(cash), cmdId);
            game.audio.gentle();
            renderCounter();
            return;
          }
          const amt = sumCash(cash);
          depositBag = emptyCashBag();
          game.audio.fanfare();
          triggerCelebration();
          const plan = planAmountSpeech('deposit', amt);
          voiceQueue?.speakDynamicPlan(plan);
          noticeText = `🧾 已存入 ${amt} 星光币，银行存单已放进你的随身钱包！（每日单利 1%）`;
          renderCounter();
        };

        const execWithdraw = async (receiptId: string, principal: number, reuseCmdId?: string) => {
          if (busy) return;
          lastError = null;
          pendingRetry = null;

          if (!shouldUseServerEconomy(game)) {
            toast('银行取款需要连接账号服务器校验存单哦。', 'gentle');
            return;
          }

          busy = true;
          renderCounter();
          const cmdId = reuseCmdId ?? makeId('cmd');
          const res = await economyGateway.submit(
            game,
            { kind: 'bank_withdraw_deposit', receiptId },
            { commandId: cmdId, operationId: operationIdFor(game, 'bank', { kind: 'bank_withdraw_deposit' }) },
          );
          busy = false;
          if (!res.ok) {
            lastError = res;
            if (res.retryable) pendingRetry = () => void execWithdraw(receiptId, principal, cmdId);
            game.audio.gentle();
            renderCounter();
            return;
          }
          const totalOut = typeof res.detail?.totalPayout === 'number' ? res.detail.totalPayout : principal;
          game.audio.fanfare();
          triggerCelebration();
          flyCoinsFrom(body, 7);
          const plan = planAmountSpeech('withdraw', totalOut);
          voiceQueue?.speakDynamicPlan(plan);
          noticeText = `🎉 存单赎回成功！共取回 ${totalOut} 星光币入随身钱包！`;
          renderCounter();
        };

        const execClaimInterest = async (reuseCmdId?: string) => {
          if (busy) return;
          lastError = null;
          pendingRetry = null;

          if (!shouldUseServerEconomy(game)) {
            toast('领取利息需要连接账号服务器结算银行时间哦。', 'gentle');
            return;
          }

          busy = true;
          renderCounter();
          const cmdId = reuseCmdId ?? makeId('cmd');
          const res = await economyGateway.submit(game, { kind: 'bank_claim_interest' }, { commandId: cmdId, operationId: operationIdFor(game, 'bank', { kind: 'bank_claim_interest' }) });
          busy = false;
          if (!res.ok) {
            lastError = res;
            if (res.retryable) pendingRetry = () => void execClaimInterest(cmdId);
            game.audio.gentle();
            renderCounter();
            return;
          }
          const claimed = typeof res.detail?.claimedCoins === 'number' ? res.detail.claimedCoins : 0;
          game.audio.fanfare();
          triggerCelebration();
          flyCoinsFrom(body, 5);
          const plan = planAmountSpeech('earned_interest', claimed);
          voiceQueue?.speakDynamicPlan(plan);
          noticeText = `✨ 领取银行利息 ${claimed} 星光币成功！`;
          renderCounter();
        };

        const renderCounter = () => {
          if (!game.hasProfile) return;
          const inv = game.s.inventory;
          const cash = cloneCashBag(inv.cashWallet);
          const tier: WalletTierId = inv.walletTier && inv.walletTier in WALLET_TIERS ? inv.walletTier : 'starter';
          const walletReceipts = inv.walletReceipts ?? [];
          const piggyReceipts = inv.piggyReceipts ?? [];
          const deposits = inv.bankMirror?.deposits ?? [];
          const activeDeposits = deposits.filter((d) => d.status === 'active');
          const usage = walletUsage(cash, walletReceipts.length, tier);
          const offline = shouldUseServerEconomy(game) && !isEconomyOnline(game);
          // 取号时选定的业务决定这次能办哪些（43 号 §3：兑换号不能拿去办新存款）；
          // 没有服务端业务记录（纯本地）时四类都可选
          const ticketOperation = activeOperation(game, 'bank');
          const services =
            ticketOperation && ticketOperation.kind === 'bank_business'
              ? BANK_SERVICES.filter((svc) => {
                  const command = BANK_BUSINESS_COMMANDS[svc.id]?.[0];
                  return command !== undefined && operationAllowsCommand(ticketOperation, { kind: command });
                })
              : BANK_SERVICES;
          if (services.length && !services.some((svc) => svc.id === tab)) tab = services[0].id;

          const tabs = h(
            'div',
            { class: 'bank-modal-tabs', role: 'tablist' },
            ...services.map((svc) =>
              candyBtn(
                h('span', null, `${svc.icon} `, label(svc.en, svc.zh)),
                tab === svc.id ? 'pink' : 'cream',
                () => {
                  tab = svc.id;
                  lastError = null;
                  noticeText = '';
                  renderCounter();
                },
                { class: 'btn-sm', 'data-bank-tab': svc.id },
              ),
            ),
          );

          let contentNode: HTMLElement;
          if (tab === 'exchange') {
            if (!exchangeCustom) {
              const availablePresets = BANK_EXCHANGE_PRESETS.map((p: BankExchangePreset) => {
                const check = executeBankExchange(cash, p.give, p.receive, tier, walletReceipts.length);
                return { preset: p, check };
              });
              contentNode = h(
                'div',
                { class: 'bank-tab-pane' },
                h(
                  'div',
                  { class: 'bank-pane-head' },
                  h('span', null, label('Quick Equal Exchange (Same Total Value)', '常用等额兑换（总金额严格不变）')),
                  candyBtn(label('Custom Picker', '自由选面额'), 'purple', () => {
                    exchangeCustom = true;
                    giveBag = emptyCashBag();
                    recvBag = emptyCashBag();
                    renderCounter();
                  }, { class: 'btn-sm', 'data-bank-custom-toggle': 'true' }),
                ),
                h(
                  'div',
                  { class: 'bank-preset-grid' },
                  ...availablePresets.map(({ preset, check }) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: `bank-preset-btn${check.ok ? '' : ' is-disabled'}`,
                        'data-bank-preset': preset.id,
                        disabled: busy || offline || !check.ok,
                        onclick: () => void execExchange(preset.give, preset.receive),
                      },
                      h('div', { class: 'bpb-title' }, label(preset.en, preset.zh)),
                      !check.ok ? h('span', { class: 'bpb-reason' }, check.guidanceZh) : h('span', { class: 'bpb-ok' }, '✓ 可立即兑换'),
                    ),
                  ),
                ),
              );
            } else {
              const giveVal = sumCash(giveBag);
              const recvVal = sumCash(recvBag);
              const check = executeBankExchange(cash, giveBag, recvBag, tier, walletReceipts.length);
              contentNode = h(
                'div',
                { class: 'bank-tab-pane' },
                h(
                  'div',
                  { class: 'bank-pane-head' },
                  h('strong', null, label(`Give: ${giveVal} ★  =  Get: ${recvVal} ★`, `交出：${giveVal} 币  ↔  换得：${recvVal} 币`)),
                  candyBtn(label('Quick Recipes', '返回快捷兑换'), 'cream', () => {
                    exchangeCustom = false;
                    renderCounter();
                  }, { class: 'btn-sm' }),
                ),
                h(
                  'div',
                  { class: 'bank-custom-cols' },
                  h(
                    'div',
                    { class: 'bank-custom-col glass-card' },
                    h('div', { class: 'bcc-title' }, label('1. Give from Wallet', '① 从钱包交出')),
                    ...PAY_DENOMS.map((id) =>
                      h(
                        'div',
                        { class: 'bank-denom-line' },
                        svgNode(renderDenomSVG(id, true)),
                        h('span', { class: 'bdl-name' }, `${DENOM_SPEC_MAP[id].zh} (${cash[id]})`),
                        h('button', {
                          type: 'button',
                          class: 'piggy-qty-btn',
                          disabled: busy || giveBag[id] <= 0,
                          onclick: () => {
                            giveBag[id] -= 1;
                            renderCounter();
                          },
                        }, '−'),
                        h('strong', null, String(giveBag[id])),
                        h('button', {
                          type: 'button',
                          class: 'piggy-qty-btn',
                          disabled: busy || giveBag[id] >= cash[id],
                          onclick: () => {
                            giveBag[id] += 1;
                            renderCounter();
                          },
                        }, '+'),
                      ),
                    ),
                  ),
                  h(
                    'div',
                    { class: 'bank-custom-col glass-card' },
                    h('div', { class: 'bcc-title' }, label('2. Receive from Bank', '② 想要换得的面额')),
                    ...PAY_DENOMS.map((id) =>
                      h(
                        'div',
                        { class: 'bank-denom-line' },
                        svgNode(renderDenomSVG(id, true)),
                        h('span', { class: 'bdl-name' }, DENOM_SPEC_MAP[id].zh),
                        h('button', {
                          type: 'button',
                          class: 'piggy-qty-btn',
                          disabled: busy || recvBag[id] <= 0,
                          onclick: () => {
                            recvBag[id] -= 1;
                            renderCounter();
                          },
                        }, '−'),
                        h('strong', null, String(recvBag[id])),
                        h('button', {
                          type: 'button',
                          class: 'piggy-qty-btn',
                          disabled: busy || recvBag[id] >= 30,
                          onclick: () => {
                            recvBag[id] += 1;
                            renderCounter();
                          },
                        }, '+'),
                      ),
                    ),
                  ),
                ),
                !check.ok && (giveVal > 0 || recvVal > 0)
                  ? h('div', { class: 'piggy-warn-box' }, label(check.guidanceEn, check.guidanceZh))
                  : null,
                h(
                  'div',
                  { class: 'piggy-commit-bar' },
                  candyBtn(label('Clear', '清空'), 'cream', () => {
                    giveBag = emptyCashBag();
                    recvBag = emptyCashBag();
                    renderCounter();
                  }, { class: 'btn-sm' }),
                  candyBtn(label('Confirm Exchange', '确认等额兑换'), 'pink', () => void execExchange(cloneCashBag(giveBag), cloneCashBag(recvBag)), {
                    class: 'btn-sm',
                    'data-bank-exchange-submit': 'true',
                    disabled: busy || offline || !check.ok,
                  }),
                ),
              );
            }
          } else if (tab === 'deposit') {
            for (const id of DENOM_IDS) {
              if (depositBag[id] > cash[id]) depositBag[id] = cash[id];
            }
            const depTotal = sumCash(depositBag);
            const receiptFull = usage.remReceipts <= 0;
            contentNode = h(
              'div',
              { class: 'bank-tab-pane' },
              h(
                'div',
                { class: 'bank-rate-banner' },
                '✨ ',
                label(
                  'Daily Simple Interest: 1% per full 24h! Receipt goes into your wallet.',
                  '储蓄单利每天 1%（满 24 小时计息）！存完会发一张银行存单放进随身钱包。',
                ),
              ),
              receiptFull
                ? h('div', { class: 'piggy-warn-box' }, label('Receipt slot is full! Store a receipt in your piggy bank at home first.', '随身存单夹已满，请先回家把旧存单收进存钱罐哦。'))
                : null,
              h(
                'div',
                { class: 'bank-denom-picker-grid' },
                ...([...BILL_DENOM_IDS].reverse().concat([...COIN_DENOM_IDS].reverse()) as DenomId[]).map((id) =>
                  h(
                    'div',
                    { class: `piggy-denom-card${cash[id] === 0 ? ' is-empty' : ''}` },
                    svgNode(renderDenomSVG(id, true)),
                    h('span', { class: 'piggy-denom-count' }, `${DENOM_SPEC_MAP[id].zh} (${cash[id]})`),
                    h(
                      'div',
                      { class: 'piggy-qty-controls' },
                      h('button', {
                        type: 'button',
                        class: 'piggy-qty-btn',
                        disabled: busy || depositBag[id] <= 0,
                        onclick: () => {
                          depositBag[id] -= 1;
                          renderCounter();
                        },
                      }, '−'),
                      h('strong', { class: 'piggy-qty-num' }, String(depositBag[id])),
                      h('button', {
                        type: 'button',
                        class: 'piggy-qty-btn',
                        disabled: busy || depositBag[id] >= cash[id],
                        onclick: () => {
                          depositBag[id] += 1;
                          renderCounter();
                        },
                      }, '+'),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { class: 'piggy-commit-bar' },
                h('strong', null, label(`Deposit: ${depTotal} ★`, `准备存入：${depTotal} 星光币`)),
                candyBtn(label('Deposit & Get Receipt', '确认存钱拿存单'), 'pink', () => void execDeposit(cloneCashBag(depositBag)), {
                  class: 'btn-sm',
                  'data-bank-deposit-submit': 'true',
                  disabled: busy || offline || receiptFull || depTotal <= 0,
                }),
              ),
            );
          } else if (tab === 'withdraw') {
            const carriedDeposits = activeDeposits.filter((d) => walletReceipts.includes(d.receiptId));
            const homeDeposits = activeDeposits.filter((d) => piggyReceipts.includes(d.receiptId));
            const nowMs = Date.now();
            contentNode = h(
              'div',
              { class: 'bank-tab-pane' },
              carriedDeposits.length
                ? h(
                    'div',
                    { class: 'bank-deposit-list' },
                    ...carriedDeposits.map((dep) => {
                      const est = accrueDepositInterest(dep.principal, dep.lastAccruedAt, nowMs);
                      return h(
                        'div',
                        { class: 'bank-deposit-card glass-card', 'data-bank-deposit-card': dep.receiptId },
                        h(
                          'div',
                          { class: 'bdc-info' },
                          h('strong', null, `🧾 ${dep.principal} ★ (${dep.receiptId})`),
                          h(
                            'span',
                            { class: 'muted small' },
                            label(
                              `Pending interest: +${(est.addedCents / 100).toFixed(2)} ★`,
                              `待结利息：+${(est.addedCents / 100).toFixed(2)} ★`,
                            ),
                          ),
                        ),
                        candyBtn(
                          label('Withdraw Cash', '取出本息'),
                          'mint',
                          () => void execWithdraw(dep.receiptId, dep.principal),
                          { class: 'btn-sm', disabled: busy || offline },
                        ),
                      );
                    }),
                  )
                : h(
                    'div',
                    { class: 'piggy-warn-box' },
                    homeDeposits.length
                      ? label(
                          `You have ${homeDeposits.length} receipt(s) in your piggy bank at home. Walk home to bring them!`,
                          `你有 ${homeDeposits.length} 张存单存在家里的存钱罐里，回家把存单放进随身钱包再来取款哦！`,
                        )
                      : label('No carried savings receipts to withdraw.', '随身钱包里暂时没有可取款的存单。'),
                  ),
              homeDeposits.length
                ? h(
                    'p',
                    { class: 'muted small' },
                    label(
                      `Stored safely at home: ${homeDeposits.map((d) => `${d.principal} ★`).join(', ')}`,
                      `家中存钱罐保管中：${homeDeposits.map((d) => `${d.principal} 币`).join('、')}`,
                    ),
                  )
                : null,
            );
          } else {
            const totalPrincipal = activeDeposits.reduce((s, d) => s + d.principal, 0);
            const nowMs = Date.now();
            const estAdded = activeDeposits.reduce(
              (s, d) => s + accrueDepositInterest(d.principal, d.lastAccruedAt, nowMs).addedCents,
              0,
            );
            const totalCents = (inv.bankMirror?.fractionalInterestCents ?? 0) + estAdded;
            const split = splitInterestCents(totalCents);
            contentNode = h(
              'div',
              { class: 'bank-tab-pane' },
              h(
                'div',
                { class: 'bank-inquiry-grid' },
                h(
                  'div',
                  { class: 'wallet-asset-card glass-card' },
                  h('span', null, label('Active Savings Principal', '银行在存本金')),
                  h('strong', { class: 'wac-val' }, `${totalPrincipal} ★`),
                  h('span', { class: 'muted small' }, `${activeDeposits.length} active receipt(s)`),
                ),
                h(
                  'div',
                  { class: 'wallet-asset-card glass-card' },
                  h('span', null, label('Accrued Interest', '累计利息')),
                  h('strong', { class: 'wac-val' }, `${split.wholeCoins}.${String(split.remainingCents).padStart(2, '0')} ★`),
                  candyBtn(
                    label(`Claim ${split.wholeCoins} ★ Interest`, `领取 ${split.wholeCoins} 币利息`),
                    'gold',
                    () => void execClaimInterest(),
                    {
                      class: 'btn-sm',
                      'data-bank-claim-interest': 'true',
                      disabled: busy || offline || split.wholeCoins <= 0,
                    },
                  ),
                ),
              ),
              activeDeposits.length
                ? h(
                    'div',
                    { class: 'bank-deposit-list' },
                    ...activeDeposits.map((d) => {
                      const loc = walletReceipts.includes(d.receiptId)
                        ? label('In Wallet', '随身钱包中')
                        : label('At Home (Piggy Bank)', '家中存钱罐中');
                      return h(
                        'div',
                        { class: 'bank-deposit-card glass-card' },
                        h('strong', null, `🧾 ${d.principal} ★`),
                        h('span', { class: 'chip' }, loc),
                      );
                    }),
                  )
                : h('p', { class: 'muted small' }, label('No active bank deposits yet.', '还没有正在生息的储蓄存单。')),
            );
          }

          mount(
            body,
            offline ? renderOfflineEconomyBanner(lang()) : null,
            lastError ? renderEconomyRetryBar(lastError, lang(), () => pendingRetry?.(), busy) : null,
            h(
              'div',
              { class: 'bank-wallet-strip' },
              h('span', null, `👛 ${sumCash(cash)} ★`),
              h('span', null, `💵 ${usage.bills}/${usage.maxBills}`),
              h('span', null, `★ ${usage.coins}/${usage.maxCoins}`),
              h('span', null, `🧾 ${usage.receipts}/${usage.maxReceipts}`),
            ),
            noticeText ? h('div', { class: 'piggy-notice', role: 'status' }, noticeText) : null,
            tabs,
            contentNode,
          );
        };

        const modalHandle = openModal({
          title: `Starlight Bank · Counter ${counterNo}`,
          titleContent: label(`Starlight Bank · Counter ${counterNo}`, `星光银行 · ${counterNo} 号柜台`),
          closeContent: label('Done', '离开柜台'),
          kind: 'activity',
          className: 'modal-wide modal-bank-counter',
          content: body,
          actions: [],
          onClose: () => {
            activeCounterModal = null;
            offSub();
            window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: false, source: 'bank-counter' } }));
            if (queueView().status === 'serving') {
              // 离开柜台 = 办完：内核就绪 → 结算回执 → 票 completed（适配器本地回执，柜台命令走各自的 economyGateway）
              void queueSession?.settleOnLeave().catch(() => refreshCallScreen());
            }
          },
        });
        activeCounterModal = modalHandle;
        const offSub = game.subscribe(() => {
          if (document.body.contains(body)) renderCounter();
        });
        renderCounter();
      };

      // ── 场景内可点击实体热点（全部复用 EntityInteractionPanel，先走近再执行） ──
      const openBankEntityPanel = (
        id: string,
        worldX: number,
        worldY: number,
        en: string,
        zh: string,
        icon: string,
        actions: Array<{ id: string; icon: string; en: string; zh: string; run: () => void }>,
      ) => {
        const m = runtimeInst.camera.metrics;
        const st = viewportCtrl?.current;
        const px = (worldX - runtimeInst.camera.x) * m.scale;
        const py = (worldY - runtimeInst.camera.y) * m.scale;
        const actorPx = (walker.pos.x - runtimeInst.camera.x) * m.scale;
        const actorPy = (walker.pos.y - runtimeInst.camera.y) * m.scale;
        const hud = document.querySelector<HTMLElement>('.top-hud');
        const config = {
          targetId: id,
          titleEn: en,
          titleZh: zh,
          icon,
          languageMode: lang(),
          worldX,
          worldY,
          onListenNoun: () => {
            voiceQueue?.speakNoun(en, zh);
            showSubtitle(en, zh, 2000);
          },
          actions: actions.map((a) => ({
            id: a.id,
            icon: a.icon,
            en: a.en,
            zh: a.zh,
            kind: 'execute' as const,
            onClick: () => {
              standUp();
              a.run();
            },
          })),
        };
        // 47 号 §3.1：单一可直接执行的动作直接执行（先走近再执行），否则展示原面板。
        // 59 号 T29：多动作面板合入服务投影字幕 / 轻提醒；单动作热点若被投影补上提醒条会从「直接执行」退化成
        // 「先弹面板再点一次」，柜台叫号场景尤其会打断原有一步进柜台的流程，因此单动作保持原配置。
        panelInst.activate(
          actions.length === 1 ? config : projection.decorate(config),
          {
            logicalX: px,
            logicalY: py,
            stageW: m.stageW,
            stageH: m.stageH,
            compact: st?.compact ?? false,
            rotationDeg: st?.rotationDeg ?? 0,
            safeInsets: st?.safeInsets,
            hudBottom: hud ? Math.round(hud.getBoundingClientRect().height) : 48,
            targetRect: { x: px - 42, y: py - 70, width: 84, height: 110 },
            actorRect: { x: actorPx - 36, y: actorPy - 110, width: 72, height: 120 },
          },
        );
      };

      const addHotspot = (
        id: string,
        left: number,
        top: number,
        width: number,
        height: number,
        en: string,
        zh: string,
        onClick: () => void,
      ) => {
        const btn = h('button', {
          type: 'button',
          class: 'bank-hotspot',
          'data-bank-hotspot': id,
          'aria-label': `${en} ${zh}`,
          style: { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` },
          onclick: (e: Event) => {
            e.stopPropagation();
            game.audio.click();
            onClick();
          },
        });
        hotspotsLayer.appendChild(btn);
      };

      /**
       * 66 号图3：银行等候长椅入座委托公共 SeatSessionController（与小镇 / 超市同一套底层能力）。
       * 站位从注册表派生并在入场前经导航格校验；入座预约占用、起身释放 token 并回到合法接近站位（不留在长椅碰撞体内）。
       */
      const bankBenchSeatSpec = (b: { id: string; en: string; zh: string }): SeatSpec => {
        const instanceId = `bank:${b.id}`;
        return {
          id: `bank-seat:${b.id}`,
          instanceId,
          owner: { sceneId: 'bank', kind: 'station', id: instanceId },
          noun: { en: b.en, zh: b.zh },
          seatKind: 'chair',
          voiceDefId: 'bank_waiting_bench',
        };
      };
      seatSession = new SeatSessionController({
        actorId: 'player',
        interaction,
        occupancy: runtimeInst.occupancy,
        geometry: bankGeometry,
        mapId: BANK_MAP_ID,
        grid: () => navGrid,
        isCurrent: () => runtimeInst.lifecycle === 'active',
        actor: {
          get pos() { return walker.pos; },
          applySeated: (s) => {
            walker.setPose(s.x, s.y, s.facing, { lock: true });
            paintPlayer();
            showSubtitle('Sit down and wait for your number.', '坐下来安心等候叫号吧～', 2200);
          },
          applyStanding: (exit, facing) => {
            walker.setPose(exit.x, exit.y, facing, { lock: false });
            paintPlayer();
          },
        },
        onChange: (a) => { seated = a !== null; paintPlayer(); },
        onBusy: () => {
          game.audio.gentle();
          toast('座位都有人啦，稍等一下～', 'gentle');
        },
        onRejected: (_spec, messageEn) => {
          if (messageEn) {
            game.audio.gentle();
            showSubtitle(messageEn, '这个位子有人啦，换一个吧～', 2000);
          }
        },
      });
      myScope.own(() => { seatSession?.dispose(); seatSession = null; });
      const sitOnBench = (b: { id: string; en: string; zh: string }): void => {
        seatSession?.sit(bankBenchSeatSpec(b));
      };

      // 1. 保安大叔（1620×360 同小屋尺度热区，H-07 走统一交互生命周期）
      addHotspot('guard', 206, 146, 76, 108, 'Security Guard', '保安大叔', () => {
        openBankEntityPanel('guard', BANK_ANCHORS.guard.x, BANK_ANCHORS.guard.y - 40, 'Security Guard', '保安大叔', '👮', [
          {
            id: 'greet_guard',
            icon: '👋',
            en: 'Say Hello',
            zh: '打招呼问路',
            run: () =>
              interaction.run({
                actorId: 'player',
                target: { sceneId: 'bank', kind: 'actor', id: 'bank:guard' },
                actionId: 'talk',
                stand: { x: BANK_ANCHORS.guard.approachX, y: BANK_ANCHORS.guard.approachY },
                faceX: BANK_ANCHORS.guard.x,
                isCurrent: () => runtimeInst.lifecycle === 'active',
                perform: () => {
                  game.speakAction('Welcome to Starlight Bank! Please get a number at the ticket machine.');
                  showSubtitle(
                    'Welcome to Starlight Bank! Please get a number at the ticket machine.',
                    '欢迎来到星光银行！请先去前面取号机取号哦。',
                  );
                  return true;
                },
              }),
          },
        ]);
      });

      // 2. 取号机（含 4 项业务 + 补充项 #5 取款前存单检查）：H-07 走统一交互生命周期
      addHotspot('ticket_kiosk', 446, 142, 64, 108, 'Ticket Machine', '触屏取号机', () => {
        openBankEntityPanel(
          'ticket_kiosk',
          BANK_ANCHORS.ticketKiosk.x,
          BANK_ANCHORS.ticketKiosk.y - 36,
          'Ticket Machine',
          '星光取号机',
          '🎫',
          BANK_SERVICES.map((svc) => ({
            id: `ticket_${svc.id}`,
            icon: svc.icon,
            en: svc.en,
            zh: svc.zh,
            run: () => {
              const kioskStand = stand('bank:ticket_kiosk');
              interaction.run({
                actorId: 'player',
                target: { sceneId: 'bank', kind: 'station', id: 'bank:ticket_kiosk' },
                actionId: `ticket_${svc.id}`,
                stand: kioskStand,
                faceX: BANK_ANCHORS.ticketKiosk.x,
                alternates: nearestStandable(kioskStand) ? [nearestStandable(kioskStand)!] : undefined,
                isCurrent: () => runtimeInst.lifecycle === 'active',
                perform: () => {
                  startTicketFor(svc.id);
                  return true;
                },
              });
            },
          })),
        );
      });

      // 3. 等候区长椅（3 张真实可坐）：走近长椅的 approach 锚点，坐到 1 号座（座位点也在注册表里）
      for (const b of [BANK_ANCHORS.bench1, BANK_ANCHORS.bench2, BANK_ANCHORS.bench3]) {
        addHotspot(b.id, b.x - 42, 202, 84, 56, b.en, b.zh, () => {
          openBankEntityPanel(b.id, b.x, b.y - 16, b.en, b.zh, '🪑', [
            {
              id: `sit_${b.id}`,
              icon: '🪑',
              en: 'Sit and Wait',
              zh: '坐下等候叫号',
              run: () => sitOnBench(b),
            },
          ]);
        });
      }

      // 4. 1 号与 2 号柜台：顾客站在柜台前的 approach 锚点
      for (const [counterNo, anchor] of [
        [1, BANK_ANCHORS.counter1],
        [2, BANK_ANCHORS.counter2],
      ] as const) {
        addHotspot(anchor.id, anchor.x - 66, 118, 132, 122, anchor.en, anchor.zh, () => {
          openBankEntityPanel(anchor.id, anchor.x, anchor.y - 38, anchor.en, anchor.zh, '🏦', [
            {
              id: `serve_${counterNo}`,
              icon: '💼',
              en: 'Talk to Teller',
              zh: '到柜台办理业务',
              run: () => {
                const counterStand = stand(`bank:${anchor.id}`);
                interaction.run({
                  actorId: 'player',
                  target: { sceneId: 'bank', kind: 'station', id: `bank:${anchor.id}` },
                  actionId: `serve_${counterNo}`,
                  stand: counterStand,
                  faceX: anchor.x,
                  alternates: nearestStandable(counterStand) ? [nearestStandable(counterStand)!] : undefined,
                  isCurrent: () => runtimeInst.lifecycle === 'active',
                  perform: () => {
                    const q = queueView();
                    if (q.status === 'idle') {
                      game.audio.gentle();
                      game.speakAction('Please get a number at the ticket machine first.');
                      showSubtitle(
                        'Please get a number at the ticket machine first!',
                        '请先去左边取号机取个号再来柜台哦！',
                        3000,
                      );
                      return true;
                    }
                    if (q.status === 'waiting') {
                      game.audio.gentle();
                      showSubtitle('Almost your turn! Watch the screen.', '马上就叫到你的号啦，看大屏哦～', 2400);
                      return true;
                    }
                    if (q.status === 'missed') {
                      queueSession?.recallMissed();
                      refreshCallScreen();
                    }
                    openCounterServiceModal(counterNo);
                    return true;
                  },
                });
              },
            },
          ]);
        });
      }

      // 5. 出口大门（经成对门户返回小镇星光银行门前）
      addHotspot('exit_door', 1468, 72, 98, 122, 'Exit to Town', '离开银行回小镇', () => {
        openBankEntityPanel('exit_door', BANK_ANCHORS.exitDoor.x, BANK_ANCHORS.exitDoor.y - 36, 'Exit to Town', '返回星语小镇', '🚪', [
          {
            id: 'leave_bank',
            icon: '🚶',
            en: 'Leave Bank',
            zh: '走出星光银行',
            run: () => {
              const doorStand = stand('bank:exit_door');
              interaction.run({
                actorId: 'player',
                target: { sceneId: 'bank', kind: 'station', id: 'bank:exit_door' },
                actionId: 'leave_bank',
                stand: doorStand,
                faceX: BANK_ANCHORS.exitDoor.x,
                alternates: nearestStandable(doorStand) ? [nearestStandable(doorStand)!] : undefined,
                isCurrent: () => runtimeInst.lifecycle === 'active',
                perform: () => {
                  preparePortalTransition(game.s.profile.characterId, 'bank', 'bank_exit_door');
                  // 回到小镇银行门前的落点取自成对门户（与建筑门同一个数据源）
                  const back = portalReturnTargetOf('bank', 'bank_exit_door');
                  if (back) setPortalReturnTarget(back);
                  game.goScene('town', { preserveVoice: true });
                  return true;
                },
              });
            },
          },
        ]);
      });

      // ── 手势仲裁：平移镜头 / 点地面走路（无自动追镜，不误触） ──
      let ptrActive = false;
      let ptrId = -1;
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastY = 0;
      let panned = false;

      myScope.listen(stageEl, 'pointerdown', (ev: Event) => {
        const e = ev as PointerEvent;
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        const targetEl = e.target as HTMLElement | null;
        if (targetEl?.closest('.object-action-menu, .scene-zone-nav, .offscreen-player-indicator, .bank-ticket-pill')) return;
        // 多指：这一下不接，上一击也不再是双击的候选
        if (ptrActive) groundTaps.clear();
        ptrActive = true;
        ptrId = e.pointerId;
        startX = lastX = e.clientX;
        startY = lastY = e.clientY;
        panned = false;
      });
      // 系统手势抢走了指针：这一下不算点击
      myScope.listen(window, 'pointercancel', () => groundTaps.clear());

      myScope.listen(window, 'pointermove', (ev: Event) => {
        const e = ev as PointerEvent;
        if (!ptrActive || e.pointerId !== ptrId) return;
        const rot = viewportCtrl?.current.rotationDeg ?? 0;
        const res = arbitratePointerGesture({
          insideMenu: false,
          hitDraggableItem: false,
          hitPlayerActor: false,
          allowCameraPan: true,
          allowYPan: false,
          dxClient: e.clientX - startX,
          dyClient: e.clientY - startY,
          rotationDeg: rot,
        });
        if (panned || res.claim === 'camera_pan') {
          if (!panned) {
            panned = true;
            // 49 号 §3：镜头一动，双击候选立刻作废
            groundTaps.clear();
            panelInst.close();
          }
          const delta = clientDeltaToLogical(e.clientX - lastX, e.clientY - lastY, rot);
          runtimeInst.panCameraByLogical(delta.dx, 0);
        }
        lastX = e.clientX;
        lastY = e.clientY;
      });

      myScope.listen(window, 'pointerup', (ev: Event) => {
        const e = ev as PointerEvent;
        if (!ptrActive || e.pointerId !== ptrId) return;
        ptrActive = false;
        if (panned) return;
        const targetEl = e.target as HTMLElement | null;
        // 49 号 §3：点设施、只是关面板，都不是「点了空地」——照旧处理，但断开双击候选
        if (targetEl?.closest('.bank-hotspot')) {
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
        const pt = runtimeInst.logicalPxToWorld(lx, ly);
        if (pt.y < BANK_FLOOR_MIN_Y - 24) {
          groundTaps.clear();
          return;
        }
        // 坐着时点地面 / 人物 = 起身再走：先释放座位预约并解锁 (H-07)
        standUp();
        // 点在人物身上：人物自己的交互照旧，顺带走到他旁边也照旧，但这一下不算「点了空地」
        if (targetEl?.closest('[data-npc-id], [data-entity]')) {
          groundTaps.clear();
          walkTo(pt.x, pt.y);
          return;
        }
        // 49 号 §3：同一个地面入口里识别双击（第二击只升级为跑，不重新分派）
        groundTap(
          walker,
          groundTaps,
          { x: lx, y: ly, at: performance.now(), map: 'bank', pointer: pointerKind(e) },
          (req) => walkTo(pt.x, pt.y, undefined, req),
          speakGait,
        );
      });

      // ── 视口尺寸与逻辑横屏同步 ──
      const syncCameraSize = () => {
        const st = viewportCtrl?.current;
        const w = st ? st.logicalW : Math.max(320, stageEl.clientWidth || window.innerWidth);
        const hPx = st ? st.logicalH : Math.max(240, stageEl.clientHeight || window.innerHeight);
        runtimeInst.setViewport(w, hPx);
        const hud = document.querySelector<HTMLElement>('.top-hud');
        if (hud) navInst.setHudBottom(Math.ceil(hud.offsetTop + hud.offsetHeight));
      };

      viewportCtrl = new LandscapeViewportController({
        scope: myScope,
        onChange: () => syncCameraSize(),
      });
      syncCameraSize();

      // ── 营业 / 灯光：只在开门 / 打烊两个边界写 DOM（59 号 §6.2：营业定时事件由 SceneScope 上的注册表触发，不再每帧轮询） ──
      let openState: boolean | null = null;
      const applyLighting = (knownOpen?: boolean): void => {
        const open = knownOpen ?? !bankClosed();
        if (open === openState) return;
        openState = open;
        entitiesSvg.style.setProperty('--tw-dark', open ? '0' : '0.28');
        if (!open && root.isConnected) toast(`星光银行打烊啦（${bankHoursText()}）：手上的业务可以办完，出口照常开放～`, 'info', 4200);
      };
      applyLighting();
      timedEvents = createSceneTimedEventsOrNull(myScope, {
        nowWallMs: () => queueHost?.serverClock.nowMs() ?? worldClock.realNow(),
        nowWorldMs: () => worldClock.now(),
        nowVisibleMs: () => queueHost?.visibleClock.elapsedMs() ?? 0,
        paused: () => (queueHost ? !queueHost.visibleClock.isVisible() : true),
      });
      // 营业开 / 闭（venue:bank:open）：开门、打烊各触发一次；场景循环只调 tick，不排自己的定时器
      watchVenueOpen(timedEvents, 'bank', (open) => applyLighting(open), { fireImmediately: true });

      // ── 主循环：公共移动 + 宠物跟随 + 居民投影 + 屏外主角指示器 ──
      let lastWorldTransform = '';
      runtimeInst.onCommit(() => footprints.commit(performance.now()));
      // 57 号 R1 / M2-1：几何版本动了（这一帧有人登记 / 挪了实体）才重建导航细格并让主角按新网格复核剩下的路；没动零开销
      let navRevision = bankNav.geometryRevision;
      runtimeInst.onCommit(() => {
        if (geometry.geometryRevision(BANK_MAP_ID) === navRevision) return;
        navRevision = geometry.geometryRevision(BANK_MAP_ID);
        bankNav = buildBankEntityNav(bankGeometry);
        navGrid = bankNav.inflated;
        walker.setGrid(navGrid);
        petFollower.setGrid(navGrid);
        registerNpcCollision(BANK_MAP_ID, bankGeometry, navGrid);
      });
      // 57 号 §7：开发构建且网址带 ?collisionDebug=1 时挂碰撞调试图层（import.meta.env.DEV 写在这一行，生产构建整段是死代码）
      if (import.meta.env.DEV) {
        void import('../../ui/scene/navigation/collisionDebug').then((m) => {
          if (runtimeInst.lifecycle === 'disposed' || !entitiesSvg.isConnected) return;
          debugLayer?.dispose();
          debugLayer = m.loadCollisionDebugLayer(entitiesSvg, {
            registry: bankGeometry,
            mapId: BANK_MAP_ID,
            footprint: PLAYER_FOOTPRINT,
            get nav() {
              return bankNav;
            },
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
      runtimeInst.onTick((dtMs) => {
        // 角色已经关掉、场景还没来得及卸载（回角色选择、会话被吊销、晚安模式）：这一帧什么都不做。
        // 下面的脚印采样要读当前角色的造型与宠物，读「没有角色」会抛错，把路由打断——页面就停在没有角色的银行里。
        if (!game.hasProfile) return;
        // 59 号服务宿主驱动：可见时钟按 dt（隐藏冻结）、墙钟按真实流逝；同步业务定时事件（营业开闭）
        queueHost?.tick(dtMs, performance.now());
        timedEvents?.tick();
        const nowMs = worldClock.now();
        walker.tick(dtMs);
        // 柜员岗位规则：轮休必须等另一位柜员已在岗；玩家正在这个窗口办业务时柜员不离岗
        const tickQueue = queueView();
        for (const no of [1, 2] as const) {
          const t = TELLER_OF[no];
          if (worldNpcs.hasLease(t.id)) {
            const scheduled = worldNpcs.schedulePlacement(t.id, nowMs)?.leg;
            if (scheduled?.kind === 'act' && scheduled.at.anchorId === t.post) {
              const summon = bankSummons.get(t.id);
              worldNpcs.endLease(t.id, summon?.handle);
              bankSummons.delete(t.id);
            }
            continue;
          }
          const leg = npcLayer.viewOf(t.id)?.placement.leg;
          const servingHere = (tickQueue.status === 'called' || tickQueue.status === 'serving') && tickQueue.counterNo === no;
          const wantsBreak = leg?.kind === 'walk' && leg.entryId.startsWith('break');
          const other = worldNpcs.placement(t.other, nowMs)?.leg;
          const otherOnDuty = other?.kind === 'act' && other.at.anchorId === t.otherPost;
          if ((servingHere || (wantsBreak && !otherOnDuty)) && leg) {
            breakHeld.add(t.id);
            worldNpcs.pause(t.id, 'hold', nowMs + 1000, nowMs);
          } else if (breakHeld.delete(t.id)) {
            worldNpcs.resume(t.id, 'hold');
          }
        }
        if (petDef) petFollower.tick(dtMs, walker.pos, walker.facing);
        npcLayer.sync(nowMs, dtMs);
        // 47 号 §6：真实落脚采样（主角 / 宠物 / 在场居民），只有连续位移才产印
        const fpNow = performance.now();
        const onScreen = (x: number, y: number): boolean => runtimeInst.isWorldPointOnScreen(x, 64, y);
        footprints.track(
          // 49 号 §5.1：步态决定步距（走 24 / 跑 34），沿这一帧真实经过的路径点落印
          { key: 'player', kind: humanFootprintKindOf(game.s.profile.outfit, game.content), x: walker.pos.x, y: walker.pos.y, moving: walker.walking && !seated, attached: seated, surface: 'indoor_tile', visible: onScreen(walker.pos.x, walker.pos.y), gait: walker.gait, trace: walker.motion.trace },
          fpNow,
        );
        footprints.track(
          { key: 'pet', kind: game.s.pet.kind, x: petFollower.motion.x, y: petFollower.motion.y, moving: (petFollower.motion.frameTravel?.screen ?? 0) > 0.01, gait: petFollower.motion.jogging ? 'run' : 'walk', actionAnim: petFollower.animation, attached: seated, surface: 'indoor_tile', visible: onScreen(petFollower.motion.x, petFollower.motion.y), trace: petFollower.motion.trace },
          fpNow,
        );
        // 柜员走回窗口了：现在才开始办业务
        for (const [no, proceed] of [...pendingCounterOpen]) {
          if (!tellerAtPost(no)) continue;
          pendingCounterOpen.delete(no);
          proceed();
        }

        // 同步世界变换（仅变更时写入，并同步相机可视矩形给 SceneRenderer）
        const m = runtimeInst.camera.metrics;
        const nextTransform = `translate3d(${Math.round(-runtimeInst.camera.x * m.scale)}px, ${Math.round(-runtimeInst.camera.y * m.scale)}px, 0) scale(${m.scale})`;
        if (nextTransform !== lastWorldTransform) {
          lastWorldTransform = nextTransform;
          worldEl.style.transform = nextTransform;
        }
        renderer.setCameraRect(runtimeInst.getCameraViewRect());

        // 同步边缘导航当前分区
        const curZone = zoneForCamera2D(runtimeInst.camera.x, runtimeInst.camera.y, m, BANK_ZONES);
        if (curZone) navInst.setCurrentZone(curZone);

        // 同步被动只读的屏外主角指示器
        offInst.update({
          playerLogicalX: (walker.pos.x - runtimeInst.camera.x) * m.scale,
          playerLogicalY: (walker.pos.y - runtimeInst.camera.y) * m.scale,
          stageW: m.stageW,
          stageH: m.stageH,
          isMoving: walker.walking,
          hudBottom: 48,
        });

        paintPlayer();
        debugLayer?.sync();
      });

      runtimeInst.enter();
      refreshCallScreen();
    },

    unmount(): void {
      activeCounterModal?.close();
      activeCounterModal = null;
      queueSession?.dispose();
      queueSession = null;
      timedEvents = null;
      queueHost = null;
      panel?.close();
      panel = null;
      zoneNav = null;
      voiceQueue = null;
      viewportCtrl = null;
      debugLayer?.dispose();
      debugLayer = null;
      clearNpcCollision(BANK_MAP_ID);
      runtime?.dispose();
      runtime = null;
      scope?.dispose();
      scope = null;
    },
  };
}
