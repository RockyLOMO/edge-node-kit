import { registerSceneVenue } from '../../core/service/fourVenuesAdapter';
import { bindPetCompanionView } from '../../ui/scene/actor/petCompanionView';
/**
 * 星光公交公司室内（Starlight Bus Company · #/bus_company — 48 号 §3.1 / §6 / §7 / §11）。
 *
 * 公共底层原样复用，场景只装配配置、提交意图、处理「售票」和「接司机班」这两件领域业务：
 * - SceneRuntime + SceneScope + buildBusCompanyNavGrid + PlayerWalker / PetFollower：真实连续走路、宠物跟随、员工门外等待；
 * - SceneRenderer（柜台与人物按 Y 排序）+ FootprintLayer + SceneZoneNavigation（四角）+ OffscreenPlayerIndicator；
 * - EntityInteractionPanel.activate（47 号单动作）：只有一个可直接执行的动作就直接走近执行，多个动作用面板，全禁用只给名词轻提示；
 * - 成对门户（大门回小镇、车库门通车库）、registerShopVisit、只读 SceneStatusSlot、同源 MapOverview、HUD 回镇拦截；
 * - 公交网关和 shared/bus 的目录：买卡 / 充值、售票任务、司机任务全部服务端权威，断网不垫付、不退款、不发工资。
 *
 * 岗位状态在 core/scene/busWork.ts（和小镇司机运行时共用）：售票员在储物柜入离职，司机在调度板接单后从车库门走去上车。
 * 值班售票员和来买票的顾客是会话级的临时人物（不是实名居民，不进日程），和主角走同一个移动核心。
 */
import { venueHoursLabel } from '../../core/service/serviceClocks';
import '../../styles/bus_company/busCompany.css';
import type { Game } from '../../game';
import type { Scene } from '../../ui/shell';
import { registerHudExitInterceptor } from '../../ui/shell';
import type { FacingDir } from '../../core/types';
import {
  BUS_CLERK_TASKS_PER_SHIFT,
  BUS_DRIVER_TASKS,
  BUS_PRODUCT_MAP,
  BUS_PRODUCTS,
  BUS_ROUTES,
  busClerkShiftKey,
  busOfferText,
  isBusPassProduct,
  type BusPassProductId,
  type BusProductId,
} from '../../../../shared/bus_company/bus';
import { formatMinuteOfDay, isShopOpenAt, localDateTime } from '../../../../shared/clock/worldSchedule';
import type { BusCardDto, BusClerkOrderDto, BusRouteIdDto, BusWorkTaskDto, EconomyProjectionDto } from '../../../../shared/protocol';
import { DENOM_SPEC_MAP, emptyCashBag, sumCash, type CashBag, type DenomId } from '../../core/economy/currency';
import { humanPresetLook } from '../../core/actor/humanLooks';
import { equippedBagsViewOfSave } from '../../core/inventory/inventory';
import { makeId } from '../../core/rng';
import type { Vec2 } from '../../core/home/roomNav';
import { clampFloorPoint, isPixelWalkable, type NavGrid } from '../../core/home/roomNav';
import { createActorMotion, PetFollower, PlayerWalker, stepActorMotion, type ActorMotion, type MotionCollisionContext, type WalkDispatchStatus, type WalkRequest } from '../../core/scene/movement/actorMovement';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../core/scene/movement/actorFootprints';
import { moveSession } from '../../core/scene/movement/movementIntent';
import { BUS_FLEET_SEEDS, BUS_ROUTE_SEEDS, BUS_STOP_SEEDS } from '../../core/scene/bus_company/busContracts';
import {
  BUS_COMPANY_ANCHORS,
  BUS_COMPANY_ARRIVALS,
  BUS_COMPANY_CAMERA_BOUNDS,
  BUS_COMPANY_DIRECTED_GATES,
  BUS_COMPANY_MAP_ID,
  BUS_COMPANY_PORTALS,
  BUS_COMPANY_PROP_MAP,
  BUS_COMPANY_WORLD_H,
  BUS_COMPANY_WORLD_W,
  BUS_COMPANY_ZONES,
  buildBusCompanyEntityNav,
  buildBusCompanyNavGrid,
  busCompanyEntityBuild,
  inBusCompanyStaffArea,
  type BusCompanyPropDef,
  type BusCompanyPropId,
} from '../../core/scene/bus_company/busCompanySceneDef';
import { busDriverSignUpOpen, busFleetDisplay, busUniformFor, busWork, clerkChangeOf, clerkTaskDefOf, type BusClerkTaskState } from '../../core/scene/bus_company/busWork';
import { busSpeechId, busSpeechZh } from '../../core/scene/bus_company/busSpeech';
import { humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { checkGates, consumePortalArrival, findPairedPortal, preparePortalTransition, type GateCheckContext, type GateCheckResult } from '../../core/scene/mapRegistry';
import { setPortalReturnTarget } from '../../core/scene/navigation/portalReturn';
import { entityAnchorPoint } from '../../core/scene/navigation/worldAnchors';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { chooseNearestEntityStand } from '../../core/interaction/sceneStands';
import { bindInteractionVoice } from '../../core/interaction/voiceBinding';
import type { SceneEntityRef } from '../../core/scene/contracts';
import { clearNpcCollision, registerNpcCollision } from '../../core/scene/actor/npcRuntime';
import { occupancySlotKey, planApproachPath } from '../../core/scene/navigation/spatialAnchors';
import { localDaySeconds, worldClock } from '../../core/scene/clock/worldClock';
import { planAmountSpeech } from '../../core/voice/dynamicSpeech.mjs';
import { renderDenomSVG } from '../../renderers/economy/currency';
import { renderBusCompanyHotspotsSVG, renderBusCompanyRoomSVG, renderBusCompanyStaticPropsSVG, renderBusPassCardSVG, renderDispatchBoardSVG, renderTicketCounterSVG } from '../../renderers/bus_company/busCompanyScene';
import { issueBusDriverTask, purchaseBusPass, BUS_OFFLINE_ZH, type BusGatewayFailure } from '../../storage/busGateway';
import { ServiceRegistry } from '../../core/service/serviceRuntime';
import {
  BUS_CLERK_LEASE_OWNER,
  BUS_CLERK_TIMING,
  busClerkCustomerParticipantRequest,
  createBusClerkSession,
  createBusCompanySettlementAdapter,
  type BusClerkNotice,
  type BusCompanySettlementAdapter,
  type BusClerkWorkTask,
  type BusEconomySubmit,
} from '../../core/service/venues/busCompany';
import { economyGateway, isEconomyOnline, renderEconomyRetryBar, renderOfflineEconomyBanner } from '../../storage/economyGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, motionOn, flyCoinsFrom, hasOpenModal, onModalChange, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { triggerCelebration } from '../../ui/motion/celebration';
import { LandscapeViewportController, clientDeltaToLogical } from '../../ui/interaction/landscapeViewport';
import { focusPointCamera2D, focusZoneCamera2D, zoneForCamera2D } from '../../ui/interaction/sceneCamera';
import { arbitratePointerGesture } from '../../ui/scene/interaction/gestureArbiter';
import { FootprintLayer } from '../../ui/scene/movement/footprintLayer';
import { groundTap, GroundTapRecognizer, pointerKind } from '../../ui/scene/interaction/groundTap';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { EntityInteractionPanel, type LanguageMode, type MenuProjection, type ObjectMenuAction, type ObjectMenuConfig } from '../../ui/scene/interaction/objectActionMenu';
import { OffscreenPlayerIndicator } from '../../ui/scene/navigation/offscreenIndicator';
import { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import { SceneRuntime } from '../../ui/scene/sceneRuntime';
import type { CollisionDebugLayer } from '../../ui/scene/navigation/collisionDebug';
import { registerSceneStatusSource, type SceneStatus } from '../../ui/scene/sceneStatusSlot';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { registerShopVisit } from '../../ui/scene/service/shopVisit';
import { createSceneServiceHost } from '../../ui/scene/service/serviceRuntime';
import { createServiceProjectionBinding, type ServiceProjectionBinding } from '../../ui/scene/service/serviceProjection';
import { createSceneTimedEventsOrNull, watchVenueOpen } from '../../ui/scene/service/serviceEvents';
import { SceneNpcLayer } from '../../ui/scene/actor/npcProjection';
import { registerLeaseOwner, worldNpcs, type LeaseHandle } from '../../ui/scene/actor/worldNpcs';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { SceneScope } from '../../ui/scope';
import { actorSubparts, updateHumanArt, createHumanActorNode, createPetActorNode, humanActorArtKey, type HumanActorArt, type WorldActorNode } from '../../ui/scene/actor/worldActorNode';
import { showWorldBubble } from '../../ui/interaction/worldBubble';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 公司钱箱的 7 种面额，从大到小（和收银台的钱箱同一个顺序） */
const DRAWER_DENOMS: readonly DenomId[] = ['bill_50', 'bill_20', 'bill_10', 'bill_5', 'coin_5', 'coin_2', 'coin_1'];
const DENOM_LABEL: Readonly<Record<DenomId, string>> = {
  coin_1: '1-coin',
  coin_2: '2-coin',
  coin_5: '5-coin',
  bill_5: '5-note',
  bill_10: '10-note',
  bill_20: '20-note',
  bill_50: '50-note',
};
/** 可以递给顾客的 4 样东西：单程票和三种次数卡 */
const GIVEABLE: readonly BusProductId[] = ['bus_cash_single', 'bus_pass_4', 'bus_pass_10', 'bus_pass_20'];
/** 值班售票员的外观：早班、晚班各一个匿名预设（不是实名居民） */
const CLERK_PRESETS = ['citizen_adult_woman', 'citizen_young_man'] as const;

// ───────────────────── 会话级临时人物 ─────────────────────

interface WalkLeg {
  readonly target: Vec2;
  readonly facing?: FacingDir;
  /** 到了这一站先站一会儿（在排队位等下一位） */
  readonly pauseMs?: number;
  readonly onArrive?: () => void;
}

type GateCheck = (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;

/**
 * 公司里的临时人物（值班售票员、来买票的顾客）：每一段路都真实寻路、连续推进，
 * 不瞬移、不穿墙、不过门禁。它不是实名居民，不进居民日程。
 * 57 号 M2-3：推进时带实体碰撞上下文（墙、柜台、长椅的精确占地），寻路网格也是按身位膨胀、从注册表派生的细格——
 * 以前它只有网格、没有碰撞体，路径点贴着墙走时会画进墙里。导出给单测核对「被墙挡住」。
 */
export class CompanyWalker {
  readonly motion: ActorMotion;
  private legs: WalkLeg[] = [];
  private current: WalkLeg | null = null;
  private pauseLeftMs = 0;
  private onBlocked: (() => void) | null = null;
  private grid: NavGrid;
  private collision: MotionCollisionContext | undefined;
  /** 这一段路已经重规划过几次（顶住实体后） */
  private replans = 0;

  constructor(
    start: Vec2,
    grid: NavGrid,
    private readonly gateCheck: GateCheck,
  ) {
    this.motion = createActorMotion(start);
    this.grid = grid;
  }

  get walking(): boolean {
    return this.motion.path.length > 0;
  }

  /** 还有没走完的路或没站完的停留 */
  get busy(): boolean {
    return this.current !== null || this.legs.length > 0 || this.pauseLeftMs > 0;
  }

  /** 57 号 M2-3：绑定实体碰撞上下文（墙 / 设施的精确占地）；人形 NPC 和玩家同一个身位 */
  setCollisionContext(ctx: MotionCollisionContext | undefined): void {
    this.collision = ctx;
  }

  /** 导航网格换了（几何版本变了重建细格）时同步；还在走的路下一段按新网格规划 */
  setGrid(grid: NavGrid): void {
    this.grid = grid;
  }

  setPose(x: number, y: number, facing: FacingDir): void {
    this.stop();
    this.motion.x = x;
    this.motion.y = y;
    this.face(facing);
  }

  face(facing: FacingDir): void {
    this.motion.facingDir = facing;
    this.motion.facing = facing === 'left' ? -1 : 1;
  }

  stop(): void {
    this.legs = [];
    this.current = null;
    this.pauseLeftMs = 0;
    this.replans = 0;
    this.motion.path = [];
  }

  /** 按顺序走到几个点；最后一点到了才触发 onArrive */
  goTo(targets: readonly Vec2[], opts: { facing?: FacingDir; pauseMs?: number; onArrive?: () => void; onBlocked?: () => void } = {}): void {
    this.stop();
    this.onBlocked = opts.onBlocked ?? null;
    if (!targets.length) {
      opts.onArrive?.();
      return;
    }
    this.legs = targets.map((target, i) => ({
      target,
      facing: i === targets.length - 1 ? opts.facing : undefined,
      pauseMs: i === targets.length - 1 ? 0 : opts.pauseMs,
      onArrive: i === targets.length - 1 ? opts.onArrive : undefined,
    }));
    this.startLeg();
  }

  private startLeg(): void {
    const leg = this.legs.shift();
    if (!leg) {
      this.current = null;
      return;
    }
    this.current = leg;
    this.replans = 0;
    const plan = planApproachPath(this.grid, { x: this.motion.x, y: this.motion.y }, [leg.target], { gateCheck: this.gateCheck });
    if (plan.status === 'path_found') this.motion.path = plan.path;
    else if (plan.status === 'already_in_range') this.arrive();
    else {
      const blocked = this.onBlocked;
      this.stop();
      blocked?.();
    }
  }

  private arrive(): void {
    const leg = this.current;
    if (!leg) return;
    this.current = null;
    this.motion.path = [];
    if (leg.facing) this.face(leg.facing);
    leg.onArrive?.();
    if (leg.pauseMs && leg.pauseMs > 0) {
      this.pauseLeftMs = leg.pauseMs;
      return;
    }
    this.startLeg();
  }

  tick(dtMs: number): void {
    if (this.pauseLeftMs > 0) {
      this.pauseLeftMs -= dtMs;
      if (this.pauseLeftMs > 0) return;
      this.pauseLeftMs = 0;
      this.startLeg();
      return;
    }
    if (this.motion.path.length === 0) return;
    // 57 号 M2-3：和主角同一个推进核心，带实体碰撞——被墙 / 柜台挡住时沿法线停住、切向滑移，不画进实体里
    const res = stepActorMotion(this.motion, dtMs, { grid: this.grid, collision: this.collision });
    if (res.arrived) {
      this.arrive();
      return;
    }
    if (!res.replanNeeded || !this.current) return;
    // 顶住实体挤不动：按当前网格从当前位置重新规划到这一站的目标（最多三次，再挤不动就按被拦处理，不在原地无限重规划）
    this.replans += 1;
    if (this.replans > MAX_COMPANY_REPLANS) {
      const blocked = this.onBlocked;
      this.stop();
      blocked?.();
      return;
    }
    this.legs.unshift(this.current);
    this.current = null;
    this.motion.path = [];
    this.startLeg();
  }
}

/** 一段路顶住实体后最多重规划这么多次 */
const MAX_COMPANY_REPLANS = 3;

interface CompanyActor {
  readonly id: string;
  readonly node: WorldActorNode & { appearanceKey: string };
  readonly walker: CompanyWalker;
  art: HumanActorArt;
  artKey: string;
  phase: number;
  seated: boolean;
  /** 这个人现在在不在大厅里（在场）；在场才登记进渲染器 */
  onScreen: boolean;
  /** 已经登记进渲染器 */
  mounted: boolean;
}

// ───────────────────── 只显示、不朗读的文案与小图 ─────────────────────

/** 顾客的订单怎么说：想买什么、递来多少钱。找零多少不在这里出现——要玩家自己算 */
function orderText(taskKey: string, order: BusClerkOrderDto | null): { en: string; zh: string } {
  if (!order) return { en: '', zh: '' };
  const def = clerkTaskDefOf(taskKey);
  const product = order.productId ? BUS_PRODUCT_MAP[order.productId] : null;
  const request =
    def?.kind === 'top_up'
      ? { en: `Please top up ${def.rides} rides.`, zh: `请帮我充值 ${def.rides} 次。` }
      : product
        ? { en: `One ${product.en}, please.`, zh: `买一张${product.zh}。` }
        : { en: 'One ticket, please.', zh: '买一张票。' };
  return { en: `${request.en} Here ${order.tender === 1 ? 'is' : 'are'} ${order.tender} coins.`, zh: `${request.zh}给你 ${order.tender} 币。` };
}

function passIcon(productId: BusProductId, width = 96): SVGSVGElement {
  return svgNode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-36 -24 72 48" width="${width}" height="${Math.round((width * 48) / 72)}" aria-hidden="true">${renderBusPassCardSVG(productId)}</svg>`,
  );
}

function denomIcon(id: DenomId): SVGSVGElement {
  return svgNode(renderDenomSVG(id, true));
}

// ───────────────────── 场景 ↔ 弹窗之间的约定 ─────────────────────

interface CounterContext {
  readonly game: Game;
  readonly scope: SceneScope;
  readonly lang: () => LanguageMode;
  /** 朗读一句登记在 town-bus 下的固定对白，并显示中英字幕 */
  say(key: string): void;
  /** 让顾客再说一遍递来多少钱（用已有的数字片段拼出来，不新增语音） */
  speakTender(tender: number): void;
  /** 现在是否营业 / 能否联网办理 */
  open(): boolean;
  online(): boolean;
  /** 钱包里的公交卡：null = 还没有卡，undefined = 还没读到服务端投影 */
  card(): BusCardDto | null | undefined;
  setCard(card: BusCardDto): void;
  /** 这一班已交回的单数 */
  clerkDone(): number;
  /** 59 号 M5：经售票员会话交回这一单（complete_bus_work_task 由会话经宿主 / 经济适配器发出） */
  settleClerk(input: { readonly changeGiven: number; readonly productIdGiven: string; readonly commandId?: string }): Promise<
    | { readonly ok: true; readonly creditedAmount: number }
    | { readonly ok: false; readonly commandId: string; readonly code: string; readonly retryable: boolean; readonly offline: boolean; readonly terminal: boolean; readonly messageEn: string; readonly messageZh: string }
  >;
  /** 一单交回成功（服务端已发工资）：顾客离场、进度 +1、叫下一位（59 号起状态由会话通知推进，这里只留面子钩子） */
  clerkOrderPaid(credited: number): void;
  /** 手上这张任务作废（过期等）：顾客离开，岗位保留 */
  clerkTaskLost(messageEn: string, messageZh: string): void;
  /** 弹窗开关：开着的时候大厅里的人不走动 */
  trackModal(handle: ModalHandle | null): void;
}

// ───────────────────── 买卡 / 充值（顾客） ─────────────────────

const PASS_OFFERS = BUS_PRODUCTS.filter((p): p is (typeof BUS_PRODUCTS)[number] & { id: BusPassProductId } => isBusPassProduct(p.id));

function openPassOffers(ctx: CounterContext): void {
  const { game, scope } = ctx;
  const lang = ctx.lang;
  const body = h('div', { class: 'bus-company-modal', 'data-bus-pass-modal': 'true' });
  let pending: BusPassProductId | null = null;
  let busy = false;
  let notice: HTMLElement | null = null;
  let failure: BusGatewayFailure | null = null;
  let retry: (() => void) | null = null;

  const walletTotal = (): number => {
    const inv = game.s.inventory;
    return inv.cashWallet ? sumCash(inv.cashWallet) : inv.coins;
  };

  const buy = async (productId: BusPassProductId, reuseCommandId?: string): Promise<void> => {
    if (busy) return;
    busy = true;
    failure = null;
    retry = null;
    notice = null;
    render();
    const res = await purchaseBusPass(game, productId, reuseCommandId ? { commandId: reuseCommandId } : undefined);
    busy = false;
    if (!scope.active || !body.isConnected) return;
    if (!res.ok) {
      // 断网、余额不足、卡满了：如实带服务端的话，本地不垫付；弱网重试用同一个 commandId
      failure = res;
      if (res.retryable) retry = () => void buy(productId, res.commandId);
      game.audio.gentle();
      render();
      return;
    }
    const detail = res.detail;
    ctx.setCard(detail.card);
    pending = null;
    game.audio.fanfare();
    triggerCelebration();
    ctx.say('clerk-correct');
    notice = bilingual(
      `${detail.ridesAdded} rides added! Your bus card has ${detail.card.rides} ${detail.card.rides === 1 ? 'ride' : 'rides'} left.`,
      `充上了 ${detail.ridesAdded} 次！公交卡里现在有 ${detail.card.rides} 次。`,
      lang(),
    );
    render();
  };

  const render = (): void => {
    const card = ctx.card();
    const offline = !ctx.online();
    const open = ctx.open();
    const canBuy = open && !offline;
    const status =
      card === undefined
        ? bilingual('Checking your bus card…', '正在查看你的公交卡…', lang())
        : card
          ? bilingual(`Your bus card: ${card.rides} ${card.rides === 1 ? 'ride' : 'rides'} left`, `你的公交卡还剩 ${card.rides} 次`, lang())
          : bilingual('No bus card yet. Your first pass makes one.', '你还没有公交卡：买第一份套餐就会得到一张。', lang());
    const chosen = pending;
    const price = chosen ? BUS_PRODUCT_MAP[chosen].price : 0;
    mount(
      body,
      offline ? renderOfflineEconomyBanner(lang()) : null,
      failure ? renderEconomyRetryBar(failure, lang(), () => retry?.(), busy) : null,
      h(
        'section',
        { class: 'checkout-work glass-card', 'data-bus-passes': 'true' },
        h(
          'div',
          { class: 'checkout-step-head' },
          h('span', { class: 'checkout-step-badge' }, '🚌'),
          h('strong', null, bilingual('Bus Passes', '公交卡套餐', lang())),
          candyBtn('🔊', 'cream', () => game.speakEn('Bus Card'), { class: 'btn-sm', 'aria-label': 'Listen' }),
        ),
        h('p', { class: 'bus-card-status', 'data-bus-card-status': 'true' }, status),
        h('p', { class: 'muted small' }, bilingual(`Wallet: ${walletTotal()} coins. A bus ride costs 3 coins.`, `随身钱包：${walletTotal()} 币。坐一次车 3 币。`, lang())),
        open ? null : h('div', { class: 'piggy-warn-box' }, bilingual(`Closed now. The ticket counter is open ${venueHoursLabel('bus_company')}.`, `现在打烊啦：售票柜台 ${venueHoursLabel('bus_company')} 营业。`, lang())),
        h(
          'div',
          { class: 'bus-offer-list' },
          ...PASS_OFFERS.map((product) => {
            // 48 号 §11.2：只写「次数 · 总价 · 立省」三个整数，不出现均价小数
            const offer = busOfferText(product);
            const selected = chosen === product.id;
            return h(
              'button',
              {
                type: 'button',
                class: `bus-offer-btn${selected ? ' is-selected' : ''}`,
                'data-bus-offer': product.id,
                disabled: busy || !canBuy,
                'aria-pressed': selected ? 'true' : 'false',
                onclick: () => {
                  game.audio.click();
                  pending = selected ? null : product.id;
                  notice = null;
                  failure = null;
                  render();
                },
              },
              passIcon(product.id),
              h(
                'span',
                { class: 'bus-offer-text' },
                h('strong', null, `${product.en} · `, h('span', { lang: 'zh-CN' }, product.zh)),
                h('span', { class: 'bus-offer-line' }, bilingual(offer.en, offer.zh, lang())),
              ),
            );
          }),
        ),
        chosen
          ? h(
              'div',
              { class: 'piggy-commit-bar', 'data-bus-confirm': 'true' },
              h('span', null, bilingual(`Pay ${price} coins from your wallet?`, `从随身钱包付 ${price} 币？`, lang())),
              candyBtn(bilingual(`Pay ${price} Coins`, `付 ${price} 币`, lang()), 'pink', () => void buy(chosen), {
                class: 'btn-sm',
                'data-bus-pay': 'true',
                disabled: busy || !canBuy,
              }),
              candyBtn(
                bilingual('Not Yet', '先不买'),
                'cream',
                () => {
                  pending = null;
                  render();
                },
                { class: 'btn-sm' },
              ),
            )
          : null,
        notice ? h('p', { class: 'checkout-feedback', role: 'status' }, notice) : null,
      ),
    );
  };

  const handle = openModal({
    title: 'Bus Passes · 公交卡套餐',
    titleContent: bilingual('Bus Passes', '公交卡套餐', lang()),
    closeContent: bilingual('Done', '完成', lang()),
    kind: 'activity',
    className: 'modal-wide modal-bus-company',
    content: body,
    actions: [],
    onClose: () => {
      offSub();
      ctx.trackModal(null);
    },
  });
  ctx.trackModal(handle);
  if (!ctx.online()) ctx.say('offline');
  const offSub = game.subscribe(() => {
    if (body.isConnected) render();
  });
  render();
}

// ───────────────────── 售票：算找零、递票（售票员） ─────────────────────

function openTicketCounter(ctx: CounterContext, task: BusClerkTaskState): void {
  const { game, scope } = ctx;
  const lang = ctx.lang;
  const body = h('div', { class: 'bus-company-modal', 'data-bus-ticket-modal': 'true' });
  const order = task.order;
  let tray: CashBag = emptyCashBag();
  let given: BusProductId | null = null;
  let wrongCount = 0;
  let feedback: HTMLElement | null = null;
  let busy = false;
  let failure: BusGatewayFailure | null = null;
  let retry: (() => void) | null = null;
  const tenderDenom = DRAWER_DENOMS.find((id) => DENOM_SPEC_MAP[id].value === order.tender);

  const submit = async (reuseCommandId?: string): Promise<void> => {
    const product = given;
    if (busy || !product) return;
    if (clerkChangeOf(order) !== sumCash(tray) || product !== order.productId) {
      // 找错了或递错了：本地先看一眼——不扣任何东西、任务留着，数一数再来一次
      wrongCount += 1;
      tray = emptyCashBag();
      game.audio.gentle();
      ctx.say('clerk-wrong');
      feedback = bilingual('Not quite. Count the coins again, then give the change.', '还差一点点：再数一数硬币，重新找零吧。', lang());
      render();
      return;
    }
    busy = true;
    failure = null;
    retry = null;
    feedback = null;
    render();
    const res = await ctx.settleClerk({ changeGiven: sumCash(tray), productIdGiven: product, ...(reuseCommandId ? { commandId: reuseCommandId } : {}) });
    busy = false;
    if (!scope.active || !body.isConnected) return;
    if (!res.ok) {
      game.audio.gentle();
      if (res.terminal) {
        // 服务端说这张工单已经不能再办（已结算 / 已过期 / 被接管）：会话已按逆序本地放掉，关窗提示
        handle.close();
        ctx.clerkTaskLost(res.messageEn, res.messageZh);
        return;
      }
      failure = res as unknown as BusGatewayFailure;
      if (res.retryable) retry = () => void submit(res.commandId);
      render();
      return;
    }
    game.audio.fanfare();
    triggerCelebration();
    flyCoinsFrom(body, 5);
    ctx.say('clerk-correct');
    handle.close();
    ctx.clerkOrderPaid(res.creditedAmount);
  };

  const render = (): void => {
    const offline = !ctx.online();
    const total = sumCash(tray);
    mount(
      body,
      offline ? renderOfflineEconomyBanner(lang()) : null,
      failure ? renderEconomyRetryBar(failure, lang(), () => retry?.(), busy) : null,
      h(
        'section',
        { class: 'checkout-work glass-card', 'data-bus-order': task.taskKey },
        h(
          'div',
          { class: 'checkout-step-head' },
          h('span', { class: 'checkout-step-badge' }, `Order ${Math.min(ctx.clerkDone() + 1, BUS_CLERK_TASKS_PER_SHIFT)}/${BUS_CLERK_TASKS_PER_SHIFT}`),
          h('strong', null, bilingual("The customer's order", '顾客的订单', lang())),
          candyBtn('🔊', 'cream', () => ctx.speakTender(order.tender), { class: 'btn-sm', 'aria-label': 'Listen' }),
        ),
        h(
          'div',
          { class: 'bus-order-card' },
          passIcon(order.productId ?? 'bus_cash_single', 72),
          h(
            'span',
            { class: 'bus-order-text' },
            h('span', { lang: 'en' }, orderText(task.taskKey, order).en),
            h('span', { lang: 'zh-CN' }, orderText(task.taskKey, order).zh),
            h(
              'span',
              { class: 'bus-order-money' },
              h('span', null, bilingual(`Pays ${order.tender}`, `递来 ${order.tender} 币`, lang())),
              tenderDenom ? denomIcon(tenderDenom) : null,
              h('strong', null, bilingual(`Price ${order.price}`, `应收 ${order.price} 币`, lang())),
            ),
          ),
        ),
        h('p', { class: 'checkout-eq-line', 'data-bus-change-eq': 'true' }, `${order.tender} − ${order.price} = ?`),
        h(
          'div',
          { class: 'checkout-tray-box' },
          h(
            'div',
            { class: 'checkout-tray-head' },
            h('span', null, bilingual('Change tray (from the cash drawer)', '找零托盘（从公司钱箱拿）', lang())),
            h('strong', { 'data-bus-change-total': 'true' }, `${total}`),
            total > 0
              ? candyBtn(
                  bilingual('Clear', '倒回去'),
                  'cream',
                  () => {
                    tray = emptyCashBag();
                    game.audio.click();
                    render();
                  },
                  { class: 'btn-sm' },
                )
              : null,
          ),
          h(
            'div',
            { class: 'checkout-tray-bills' },
            total > 0
              ? DRAWER_DENOMS.flatMap((id) =>
                  Array.from({ length: tray[id] }, () =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'checkout-tray-chip',
                        'aria-label': `Remove ${DENOM_LABEL[id]}`,
                        onclick: () => {
                          tray[id] -= 1;
                          game.audio.click();
                          render();
                        },
                      },
                      denomIcon(id),
                    ),
                  ),
                )
              : h('span', { class: 'muted small' }, bilingual('Tap notes and coins below to make the change.', '点下面的纸币和硬币，凑出要找给顾客的钱。', lang())),
          ),
        ),
        h(
          'div',
          { class: 'checkout-wallet-picker' },
          ...DRAWER_DENOMS.map((id) =>
            h(
              'button',
              {
                type: 'button',
                class: 'checkout-wallet-btn',
                disabled: busy || offline,
                dataset: { busDrawer: id },
                'aria-label': `Put a ${DENOM_LABEL[id]} in the tray`,
                onclick: () => {
                  tray[id] += 1;
                  game.audio.coin();
                  render();
                },
              },
              denomIcon(id),
              h('span', { class: 'checkout-wallet-cnt' }, `+${DENOM_SPEC_MAP[id].value}`),
            ),
          ),
        ),
        h(
          'div',
          { class: 'bus-give-row' },
          h('span', { class: 'bus-give-label' }, bilingual('Hand over:', '递给顾客：', lang())),
          ...GIVEABLE.map((id) =>
            h(
              'button',
              {
                type: 'button',
                class: `bus-give-btn${given === id ? ' is-selected' : ''}`,
                'data-bus-give': id,
                'aria-pressed': given === id ? 'true' : 'false',
                onclick: () => {
                  given = id;
                  game.audio.click();
                  render();
                },
              },
              passIcon(id, 56),
              h('span', null, BUS_PRODUCT_MAP[id].en),
            ),
          ),
        ),
        wrongCount >= 2
          ? h('div', { class: 'checkout-hint-card stage-1' }, h('strong', null, `${order.price} → ${order.tender}: count up from ${order.price} to ${order.tender}.`))
          : null,
        feedback ? h('p', { class: 'checkout-feedback', role: 'status' }, feedback) : null,
        candyBtn(bilingual('Give the Change & Ticket', '找零并递给顾客'), 'mint', () => void submit(), {
          class: 'checkout-pay-btn',
          'data-bus-serve': 'true',
          disabled: busy || offline || !given,
        }),
      ),
    );
  };

  const handle = openModal({
    title: 'Ticket Counter · 售票柜台',
    titleContent: bilingual('Ticket Counter', '售票柜台', lang()),
    closeContent: bilingual('Step Away', '先离开柜台'),
    kind: 'activity',
    className: 'modal-wide modal-bus-company',
    content: body,
    actions: [],
    onClose: () => {
      // 没交回就关掉：顾客还在柜台前等，任务留着，随时可以回来接着办
      offSub();
      ctx.trackModal(null);
    },
  });
  ctx.trackModal(handle);
  const offSub = game.subscribe(() => {
    if (body.isConnected) render();
  });
  render();
}

// ───────────────────── 线路与时刻（只看不买） ─────────────────────

function openRouteMap(lang: () => LanguageMode, track: (handle: ModalHandle | null) => void): void {
  const body = h(
    'div',
    { class: 'bus-company-modal', 'data-bus-routes': 'true' },
    h('p', { class: 'muted small' }, bilingual(`Both loops run ${venueHoursLabel('bus_company')}. A ride is 3 coins, or 1 ride on your bus card.`, `两条环线都 ${venueHoursLabel('bus_company')} 运营。坐一次车 3 币，刷公交卡扣 1 次。`, lang())),
    ...BUS_ROUTE_SEEDS.map((route, i) =>
      h(
        'section',
        { class: 'glass-card bus-route-card', 'data-bus-route': route.id },
        h(
          'div',
          { class: 'bus-route-head' },
          h('span', { class: 'bus-route-chip', style: { background: route.color } }, String(i + 1)),
          h('strong', null, `${route.en} · `, h('span', { lang: 'zh-CN' }, route.zh)),
          h('span', { class: 'chip' }, BUS_FLEET_SEEDS.filter((b) => b.route === route.id).map((b) => b.id.replace(/^bus_/, '')).join(' · ')),
        ),
        h(
          'ol',
          { class: 'bus-stop-list' },
          ...route.stopOrder.map((stopId) => {
            const stop = BUS_STOP_SEEDS.find((s) => s.id === stopId)!;
            const both = BUS_ROUTE_SEEDS.filter((r) => r.stopOrder.includes(stopId)).length > 1;
            return h(
              'li',
              { 'data-bus-stop': stopId },
              h('span', { class: 'bus-stop-dot', style: { background: route.color } }),
              h('span', { lang: 'en' }, stop.en),
              h('span', { lang: 'zh-CN' }, stop.zh),
              both ? h('span', { class: 'chip' }, bilingual('2 lines', '两条线', lang())) : null,
            );
          }),
        ),
      ),
    ),
  );
  const handle = openModal({
    title: 'Bus Routes · 公交线路',
    titleContent: bilingual('Bus Routes', '公交线路', lang()),
    closeContent: bilingual('Close', '关闭', lang()),
    kind: 'activity',
    className: 'modal-wide modal-bus-company',
    content: body,
    actions: [],
    onClose: () => track(null),
  });
  track(handle);
}

function openTimetable(lang: () => LanguageMode, minuteOfDay: number, track: (handle: ModalHandle | null) => void): void {
  const hours = worldClock.settings.hours.bus_company;
  const open = isShopOpenAt('bus_company', minuteOfDay, worldClock.settings.hours);
  const body = h(
    'div',
    { class: 'bus-company-modal', 'data-bus-timetable': 'true' },
    h(
      'p',
      { class: 'bus-timetable-status', 'data-bus-service-open': open ? 'true' : 'false' },
      open
        ? bilingual(`Buses are running now. Service ends at ${formatMinuteOfDay(hours.closeMinute)}.`, `公交车正在运营，末班到 ${formatMinuteOfDay(hours.closeMinute)}。`, lang())
        : bilingual(`Buses are resting. Service starts at ${formatMinuteOfDay(hours.openMinute)}.`, `公交车回库休息啦，${formatMinuteOfDay(hours.openMinute)} 开始发车。`, lang()),
    ),
    h(
      'table',
      { class: 'bus-timetable', 'data-bus-timetable-table': 'true' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, bilingual('Bus', '车辆', lang())),
          h('th', null, bilingual('Line', '线路', lang())),
          h('th', null, bilingual('First departure', '头班', lang())),
          h('th', null, bilingual('One loop, at least', '一圈至少', lang())),
        ),
      ),
      h(
        'tbody',
        null,
        ...BUS_FLEET_SEEDS.map((bus) => {
          const route = BUS_ROUTES.find((r) => r.id === bus.route)!;
          const loopMin = Math.ceil(route.minLoopMs / 60_000);
          return h(
            'tr',
            { 'data-bus-timetable-bus': bus.id },
            h('td', null, h('span', { class: 'bus-route-chip', style: { background: bus.color } }, bus.id.replace(/^bus_/, ''))),
            h('td', null, `${route.en} `, h('span', { lang: 'zh-CN' }, route.zh)),
            h('td', null, formatMinuteOfDay(bus.departMinute)),
            h('td', null, bilingual(`${loopMin} min`, `${loopMin} 分钟`, lang())),
          );
        }),
      ),
    ),
    h('p', { class: 'muted small' }, bilingual('Planned timetable: each bus leaves the depot, then keeps looping until closing time.', '这是计划班次：每辆车从车库发车，一圈一圈跑到收车。', lang())),
  );
  const handle = openModal({
    title: 'Timetable · 时刻表',
    titleContent: bilingual('Timetable', '时刻表', lang()),
    closeContent: bilingual('Close', '关闭', lang()),
    kind: 'activity',
    className: 'modal-wide modal-bus-company',
    content: body,
    actions: [],
    onClose: () => track(null),
  });
  track(handle);
}

// ───────────────────── 场景 ─────────────────────

export function busCompanyScene(game: Game): Scene {
  let scope: SceneScope | null = null;
  let runtime: SceneRuntime | null = null;
  let viewportCtrl: LandscapeViewportController | null = null;
  let panel: EntityInteractionPanel | null = null;
  let voiceQueue: SceneVoiceQueue | null = null;
  let activeModal: ModalHandle | null = null;
  let hudExitOff: (() => void) | null = null;
  let debugLayer: CollisionDebugLayer | null = null;
  /** 这次挂载属于哪个角色：换角色 / 退出登录时岗位状态不能带到下一个角色身上 */
  let mountedCharacterId: string | null = null;
  /** 未经过门户就离开（切角色 / 会话吊销 / 路由切换）时的售票会话收尾（由 mount 里装上） */
  let endClerkOnUnmount: ((sameCharacter: boolean) => void) | null = null;

  return {
    mount(root: HTMLElement): void {
      scope = new SceneScope();
      const myScope = scope;
      mountedCharacterId = game.s.profile.characterId;
      const lang = (): LanguageMode => game.s.settings.languageMode;
      // 布局粗格先只当地板外框用；主角 / 宠物 / 临时人物的寻路网格是下面按注册表派生的细格
      let navGrid = buildBusCompanyNavGrid();
      const minuteNow = (): number => localDaySeconds(worldClock.now()).seconds / 60;
      const isOpen = (): boolean => isShopOpenAt('bus_company', minuteNow(), worldClock.settings.hours);
      const isOnline = (): boolean => isEconomyOnline(game);

      // 进店登记挪到服务宿主 / 售票会话建好之后（59 号补充 1：登记答复交给宿主恢复本店未结工单）
      const arrival = consumePortalArrival(game.s.profile.characterId, 'bus_company') ?? BUS_COMPANY_ARRIVALS.entry;

      // ── 世界：一张 SVG，环境 / 脚印 / 静态设施 / Y 排序 / 夜色 / 特效 / 点击热区七层 ──
      const stageWrap = h('div', { class: 'bus-company-scene-root immersive-scene-root', 'data-bus-company-scene': 'true' });
      const stageEl = h('div', { class: 'bus-company-stage', 'data-bus-company-stage': 'true' });
      const worldEl = h('div', { class: 'bus-company-world', style: { width: `${BUS_COMPANY_WORLD_W}px`, height: `${BUS_COMPANY_WORLD_H}px` } });
      const entitiesSvg = document.createElementNS(SVG_NS, 'svg');
      entitiesSvg.setAttribute('viewBox', `0 0 ${BUS_COMPANY_WORLD_W} ${BUS_COMPANY_WORLD_H}`);
      entitiesSvg.setAttribute('width', String(BUS_COMPANY_WORLD_W));
      entitiesSvg.setAttribute('height', String(BUS_COMPANY_WORLD_H));
      entitiesSvg.setAttribute('class', 'bus-company-entities-svg');
      const envLayer = document.createElementNS(SVG_NS, 'g');
      envLayer.setAttribute('data-layer', 'environment');
      envLayer.innerHTML = renderBusCompanyRoomSVG();
      const groundFx = document.createElementNS(SVG_NS, 'g');
      groundFx.setAttribute('data-layer', 'ground-fx');
      const footprints = new FootprintLayer(groundFx);
      const staticLayer = document.createElementNS(SVG_NS, 'g');
      staticLayer.setAttribute('data-layer', 'static-objects');
      staticLayer.innerHTML = `<g data-bus-dispatch-host="true"></g>${renderBusCompanyStaticPropsSVG([], { dispatch: false })}`;
      const dispatchHost = staticLayer.querySelector<SVGGElement>('[data-bus-dispatch-host="true"]')!;
      const yLayer = document.createElementNS(SVG_NS, 'g');
      yLayer.setAttribute('data-layer', 'y-sorted');
      const night = document.createElementNS(SVG_NS, 'rect');
      night.setAttribute('class', 'tw-night tw-night-indoor');
      night.setAttribute('x', '0');
      night.setAttribute('y', '0');
      night.setAttribute('width', '100%');
      night.setAttribute('height', '100%');
      night.setAttribute('pointer-events', 'none');
      const fxLayer = document.createElementNS(SVG_NS, 'g');
      fxLayer.setAttribute('data-layer', 'fx');
      const hitLayer = document.createElementNS(SVG_NS, 'g');
      hitLayer.setAttribute('data-layer', 'interaction');
      hitLayer.innerHTML = renderBusCompanyHotspotsSVG();
      entitiesSvg.append(envLayer, groundFx, staticLayer, yLayer, night, fxLayer, hitLayer);
      const bubbleLayer = h('div', { class: 'room-bubble-layer', 'aria-hidden': 'false' });
      const subtitleBar = h('div', { class: 'scene-subtitle-pill bus-company-subtitle', 'data-bus-company-subtitle': 'true', hidden: true });
      worldEl.append(entitiesSvg);
      stageEl.append(worldEl, bubbleLayer, subtitleBar);
      stageWrap.appendChild(stageEl);
      mount(root, stageWrap);

      voiceQueue = new SceneVoiceQueue(game, myScope);

      // ── 状态 ──
      let card: BusCardDto | null | undefined = undefined;
      let busy = false;
      let leaving = false;
      let seated = false;
      let seatedOn: BusCompanyPropId | null = null;
      let seatedBenchToken: number | null = null;
      let seatPoint: Vec2 | null = null;
      /** 第几趟步行（每次派发 +1）；放行标记记的是「哪一趟可以去储物柜」，上一趟被取消不会误清这一趟 */
      let walkSeq = 0;
      /** 去储物柜入离职的那一趟：顾客也可以走员工门（门禁只放行这一趟） */
      let passToken = 0;
      /** 玩家已经走到收银机前、这一单的顾客还在路上：顾客到了柜台前再打开接待面板（中途改主意走开就作废） */
      let serveWhenCustomerArrives = false;
      let preferredZoneId: string | null = arrival.zoneId;
      let modalOpen = false;
      let openMenuProp: BusCompanyPropDef | null = null;

      // ── 字幕、语音、气泡 ──
      let subtitleOff: (() => void) | null = null;
      const showSubtitle = (en: string, zh: string, ms = 3400): void => {
        subtitleOff?.();
        subtitleBar.hidden = false;
        mount(subtitleBar, bilingual(en, zh, lang()));
        subtitleOff = myScope.after(ms, () => {
          subtitleBar.hidden = true;
          subtitleOff = null;
        });
      };
      /** 朗读一句登记在 town-bus 下的固定对白（按逻辑语音 id），字幕用目录里的英文和 busSpeech 的中文 */
      const say = (key: string): void => {
        const speech = game.content.speech(busSpeechId(key));
        if (!speech) return;
        game.speakActionSpeech(busSpeechId(key));
        showSubtitle(speech.text, busSpeechZh(key));
      };
      const speakTender = (tender: number): void => {
        const plan = planAmountSpeech('have', tender);
        voiceQueue?.speakDynamicPlan(plan);
        showSubtitle(plan.en, plan.zh, 3000);
      };
      const bubbleAt = (wx: number, wy: number, en: string, zh: string, icon?: string, tag?: string): void => {
        const pt = runtimeInst.worldToLogicalPx(wx, wy);
        const vp = viewportCtrl?.current;
        const stageW = stageEl.clientWidth || vp?.logicalW || 1180;
        const stageH = stageEl.clientHeight || vp?.logicalH || 820;
        showWorldBubble(bubbleLayer, {
          xPct: Math.max(10, Math.min(90, (pt.x / stageW) * 100)),
          yPct: Math.max(12, Math.min(86, (pt.y / stageH) * 100)),
          en,
          zh,
          icon,
          languageMode: lang(),
          tag,
          scope: myScope,
        });
      };
      const reportFailure = (res: BusGatewayFailure): void => {
        game.audio.gentle();
        if (res.offline) say('offline');
        else showSubtitle(res.messageEn, res.messageZh, 4200);
        toast(res.messageZh, 'gentle', 4200);
      };

      // ── 运行时、渲染器、镜头 ──
      const runtimeInst = new SceneRuntime({ sceneId: 'bus_company', sessionId: makeId('bus-company'), scope: myScope, cameraBounds: BUS_COMPANY_CAMERA_BOUNDS });
      runtime = runtimeInst;
      const renderer = new SceneRenderer({ svg: entitiesSvg, diagnostics: runtimeInst.diagnostics });
      runtimeInst.attachRenderer(renderer);
      const panelInst = new EntityInteractionPanel(myScope);
      panel = panelInst;
      stageEl.appendChild(panelInst.el);

      // ── 门禁：在岗的人可以过员工门；顾客只在去储物柜的那一趟放行；宠物在门外等 ──
      const gateFor = (ctx: GateCheckContext): GateCheck => (from, path) => checkGates(BUS_COMPANY_DIRECTED_GATES, from, path, ctx);
      const playerGate: GateCheck = (from, path) => {
        // 已经站在员工区里的人一定出得来：入职被服务端拒绝（打烊 / 断网）、下班后还站在储物柜前，都会从「员工」变回「顾客」，
        // 只认岗位和放行标记的话，这个人就永远过不了员工门、被关在后台
        const staff = busWork.get().role !== 'none' || passToken !== 0 || inBusCompanyStaffArea(from);
        return gateFor({ actorKind: 'player', role: staff ? 'employee' : 'customer' })(from, path);
      };
      const petGate: GateCheck = gateFor({ actorKind: 'pet' });
      // 公司里的临时人物都是普通来客身份：过不了员工门（值班售票员的活动范围本来就在后台和柜台之间，不用过门）
      const npcGate: GateCheck = gateFor({ actorKind: 'npc', profile: 'npc_pedestrian', role: 'customer' });

      // ── 主角与宠物 ──
      // 57 号 M3 / R1 / M2-1：清单（9 面墙 + 15 件设施）整批登记进 SceneRuntime.geometry（卸载随运行时清空，不再每次挂载各建一张
      // 永不清理的注册表）；寻路用按身位膨胀、从注册表派生的细格；走近 / 入座 / 售票员位都读注册表里的锚点
      const geometry = runtimeInst.geometry;
      const busManifest = busCompanyEntityBuild();
      for (const def of busManifest.defs) geometry.registerDefinition(def);
      geometry.registerEntities(busManifest.instances);
      const busCompanyGeometry = geometry.registry;
      /** 某件设施某个锚点的世界点（approach / approach_2 / seat_N / staff / queue_N / portal） */
      const stand = (propId: BusCompanyPropId, anchorId = 'approach'): Vec2 => entityAnchorPoint(busCompanyGeometry, `${BUS_COMPANY_MAP_ID}:${propId}`, anchorId) ?? BUS_COMPANY_ARRIVALS.entry.point;
      /** 售票员的岗位：售票柜台后面的 staff 锚点（BUS_COMPANY_ANCHORS.counterStaff 登记进去的那一个） */
      const counterStaffStand = (): Vec2 => stand('ticket_counter', 'staff');
      let busNav = buildBusCompanyEntityNav(busCompanyGeometry);
      navGrid = busNav.inflated;
      // 57-B：居民的实体碰撞上下文（访客居民走进公司时推进对照注册表；公司里的临时人物自己带碰撞上下文）
      registerNpcCollision(BUS_COMPANY_MAP_ID, busCompanyGeometry, navGrid);
      // 49 号 §3：点地面的双击识别（拖镜头、多指、pointercancel、分区导航时清掉）
      const groundTaps = new GroundTapRecognizer();
      const walker = new PlayerWalker({ ...arrival.point }, {
        grid: navGrid,
        gateCheck: playerGate,
        session: moveSession,
        hooks: {
          onUnreachable: () => {
            game.audio.gentle();
            showSubtitle("I can't reach that spot.", '那里过不去，绕一下再走吧～', 2000);
          },
          onBlocked: (gate) => {
            game.audio.gentle();
            showSubtitle(gate.messageEn ?? '', gate.messageZh ?? '', 2600);
          },
          onWalkStart: (dest) => spawnTapRipple(renderer, dest, (ms, fn) => void myScope.after(ms, fn)),
          // 49 号 §3：双击升级为跑，目的地再荡开第二道波纹
          onRunStart: (dest) => spawnTapRipple(renderer, dest, (ms, fn) => void myScope.after(ms, fn), true),
        },
      });
      walker.setFacingDir(arrival.facing);
      // 57 号 M1 §3.3：玩家和小屋是同一个身位（PLAYER_FOOTPRINT，半径 11）
      walker.setCollisionContext({ registry: busCompanyGeometry, mapId: BUS_COMPANY_MAP_ID, footprint: PLAYER_FOOTPRINT, actorId: 'player' });
      let lastPlayerKey = '';
      const playerLook = (): HumanActorArt => ({
        look: { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit },
        equippedBags: equippedBagsViewOfSave(game.s),
        seated,
        uniform: busUniformFor(busWork.get()),
      });
      const playerNode = createHumanActorNode(game.content, playerLook(), {
        content: game.content,
        // room-character 不能省：四向画面只显示朝向那一面的样式（base.css）挂在 .room-character 上
        cls: 'room-character bus-company-actor is-player',
        hit: { x: -36, y: -104, width: 72, height: 112 },
        attrs: { 'data-bus-company-player': 'true', 'data-entity': 'player' },
        assetKey: 'bus_company.player',
      });
      playerNode.root.style.pointerEvents = 'none';
      renderer.add(
        { id: 'player', assetId: 'bus_company.player', layer: 'y-sorted', x: walker.pos.x, y: walker.pos.y, sortY: walker.pos.y, visible: true, facing: walker.facingDir, neverCull: true },
        actorSubparts(playerNode),
      );
      const petDef = game.content.petDef(game.s.pet.kind);
      const petFollower = new PetFollower({ ...arrival.petPoint }, { species: petDef?.id, grid: navGrid, gateCheck: petGate });
      if (petDef) {
        petFollower.setCollisionContext({ registry: busCompanyGeometry, mapId: BUS_COMPANY_MAP_ID, footprint: PET_FOOTPRINT, actorId: 'pet:follower' });
        myScope.own(() => petFollower.setCollisionContext(undefined));
      }
      const petNode: (WorldActorNode & { appearanceKey: string }) | null = petDef
        ? createPetActorNode(game.content, { kind: game.s.pet.kind, accessory: game.s.pet.accessory, color: game.s.pet.color }, {
            content: game.content,
            cls: 'room-pet bus-company-pet',
            attrs: { 'data-bus-company-pet': 'true', 'data-entity': 'pet' },
            assetKey: 'bus_company.pet',
          })
        : null;
      const paintCompanion = petNode ? bindPetCompanionView(petNode, petFollower, motionOn) : undefined;
      if (petNode) {
        petNode.root.style.pointerEvents = 'none';
        renderer.add(
          { id: 'pet', assetId: 'bus_company.pet', layer: 'y-sorted', x: petFollower.motion.x, y: petFollower.motion.y, sortY: petFollower.motion.y, visible: true, facing: 'down', neverCull: true },
          actorSubparts(petNode),
        );
      }
      let petWaiting = false;

      // ── 柜台（Y 排序：售货员站在它后面，顾客站在它前面） ──
      const counterDef = BUS_COMPANY_PROP_MAP.get('ticket_counter')!;
      const counterG = document.createElementNS(SVG_NS, 'g');
      counterG.setAttribute('class', 'bus-company-counter-node');
      counterG.innerHTML = renderTicketCounterSVG();
      renderer.add(
        { id: 'ticket_counter', assetId: 'bus_company.fixture.ticket_counter', layer: 'y-sorted', x: counterDef.x, y: counterDef.y + counterDef.h, sortY: counterDef.y + counterDef.h, visible: true, neverCull: true },
        { root: counterG },
      );

      // ── 临时人物：值班售票员、来买票的顾客 ──
      // 「在场」= 登记进渲染器（visible: true），「离场」= 从渲染器里摘掉，而不是翻 visible 标记：
      // 渲染器对「隐藏 → 再显示」且位置没变的节点不会补写根节点的 transform（2026-12-11 实测：值班售票员被画到了世界原点）。
      // 进场时位置本来就是新的（从员工门 / 大门走进来），离场时人已经走到了门口，摘掉即可。
      const addActor = (id: string, start: Vec2, art: HumanActorArt, clickable: boolean): CompanyActor => {
        const node = createHumanActorNode(game.content, art, {
          content: game.content,
          cls: `room-character bus-company-actor${clickable ? ' is-clickable' : ''}`,
          hit: { x: -26, y: -100, width: 52, height: 104 },
          attrs: { 'data-bus-company-actor': id, 'data-entity': 'npc' },
          assetKey: `bus_company.${id}`,
        });
        if (!clickable) node.root.style.pointerEvents = 'none';
        // 57 号 M2-3：临时人物和主角同一个身位、同一张细格，推进时带实体碰撞（不穿墙、不穿柜台）
        const companyWalker = new CompanyWalker(start, navGrid, npcGate);
        companyWalker.setCollisionContext({ registry: busCompanyGeometry, mapId: BUS_COMPANY_MAP_ID, footprint: NPC_FOOTPRINT, actorId: `npc:company-${id}` });
        return { id, node, walker: companyWalker, art, artKey: humanActorArtKey(art), phase: 0, seated: false, onScreen: false, mounted: false };
      };
      const mountActor = (actor: CompanyActor): void => {
        if (actor.mounted) return;
        const m = actor.walker.motion;
        renderer.add(
          { id: actor.id, assetId: `bus_company.${actor.id}`, layer: 'y-sorted', x: m.x, y: m.y, sortY: m.y, visible: true, facing: m.facingDir, neverCull: true },
          actorSubparts(actor.node),
        );
        actor.mounted = true;
      };
      const unmountActor = (actor: CompanyActor): void => {
        if (!actor.mounted) return;
        renderer.remove(actor.id, true);
        actor.mounted = false;
      };
      const paintActor = (actor: CompanyActor | null): void => {
        if (!actor) return;
        if (!actor.onScreen) {
          unmountActor(actor);
          return;
        }
        mountActor(actor);
        const key = humanActorArtKey(actor.art);
        if (key !== actor.artKey) {
          actor.artKey = key;
          updateHumanArt(renderer, actor.id, game.content, actor.art, key);
        }
        const m = actor.walker.motion;
        const walking = actor.walker.walking;
        // 49 号 §5：与主角同一套人类步态（相位来自同一个脚印采样器）
        renderer.update(actor.id, {
          x: m.x,
          y: m.y,
          sortY: actor.seated ? m.y + 4 : m.y,
          facing: actor.seated ? 'down' : m.facingDir,
          flipX: !actor.seated && m.facingDir === 'left' ? -1 : 1,
          walking,
          poseLocked: actor.seated,
          gait: actor.seated ? null : footprints.gaitOf(`npc:${actor.id}`),
        });
      };
      const paintPlayer = (): void => {
        const art = playerLook();
        const key = humanActorArtKey(art);
        if (key !== lastPlayerKey) {
          lastPlayerKey = key;
          updateHumanArt(renderer, 'player', game.content, art, key);
          // 人物节点上带一份「现在穿的公交工作服」（没有就清空）：和刚才重画的画面出自同一个外观 key
          playerNode.root.dataset.busUniform = art.uniform ?? '';
        }
        const walking = walker.walking;
        // 49 号 §5：走和跑不再整身起伏，腿脚 / 手臂由步态（与脚印同一个相位）局部更新
        renderer.update('player', {
          x: walker.pos.x,
          y: walker.pos.y,
          sortY: seatPoint ? seatPoint.y + 4 : walker.pos.y,
          facing: seated ? 'down' : walker.facingDir,
          flipX: !seated && walker.facingDir === 'left' ? -1 : 1,
          walking,
          jogging: walker.jogging,
          skipping: walker.walking && walker.skipping,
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

      let npcClerk: CompanyActor | null = null;
      let pendingClerkReturn = false;
      const npcClerkArt = (seatedNow: boolean): HumanActorArt => {
        const preset = humanPresetLook(game.content, CLERK_PRESETS[minuteNow() < 14 * 60 + 30 ? 0 : 1]);
        return { look: preset?.look ?? null, bodyProfile: preset?.bodyProfile, uniform: 'bus_clerk', seated: seatedNow };
      };
      const ensureNpcClerk = (): CompanyActor | null => {
        if (!npcClerk) npcClerk = addActor('clerk', counterStaffStand(), npcClerkArt(false), true);
        return npcClerk;
      };
      // 同事去休息椅的右侧位子坐：左侧位子前面是「STAFF REST」牌子，坐过去正好把牌子挡住（座位点读注册表的 seat_2）
      const restSeat = stand('staff_rest', 'seat_2');
      /** 玩家当售票员时，值班的同事去休息椅坐着 */
      const npcClerkToBreak = (): void => {
        pendingClerkReturn = false;
        const npc = npcClerk;
        if (!npc || !npc.onScreen || !openStateNow()) return;
        npc.seated = false;
        npc.walker.goTo([restSeat], {
          facing: 'down',
          onArrive: () => {
            npc.seated = true;
            npc.art = npcClerkArt(true);
          },
        });
      };
      const npcClerkToCounter = (): void => {
        const npc = npcClerk;
        if (!npc || !npc.onScreen || !openStateNow()) {
          pendingClerkReturn = false;
          return;
        }
        const c = counterStaffStand();
        if (Math.hypot(walker.pos.x - c.x, walker.pos.y - c.y) < 46) {
          pendingClerkReturn = true;
          return;
        }
        pendingClerkReturn = false;
        npc.seated = false;
        npc.art = npcClerkArt(false);
        npc.walker.goTo([c], { facing: 'down' });
      };
      /** 开门：值班售票员从员工门里走出来，站到柜台后面 */
      const npcClerkArrive = (): void => {
        pendingClerkReturn = false;
        const npc = ensureNpcClerk();
        if (!npc) return;
        npc.onScreen = true;
        npc.seated = false;
        npc.art = npcClerkArt(false);
        npc.walker.setPose(BUS_COMPANY_ANCHORS.staffDoorInside.x, BUS_COMPANY_ANCHORS.staffDoorInside.y, 'down');
        if (busWork.get().role === 'clerk') npcClerkToBreak();
        else npcClerkToCounter();
      };
      /** 打烊：值班售票员走回员工门里 */
      const npcClerkExit = (): void => {
        pendingClerkReturn = false;
        const npc = npcClerk;
        if (!npc || !npc.onScreen) return;
        npc.seated = false;
        npc.art = npcClerkArt(false);
        npc.walker.goTo([BUS_COMPANY_ANCHORS.staffDoorInside], {
          facing: 'up',
          onArrive: () => {
            npc.onScreen = false;
          },
        });
      };

      // ───────────────────── 59 号 M5：售票员会话 + 访客走位（worldNpcs 统一参与者）+ 服务宿主 ─────────────────────
      // 经济提交：接单 / 交回 / 放回就是 48 号那三条权威命令，payload 不变；本地（无账号）不允许打工（48 号起要求联网）
      const submitBusWork: BusEconomySubmit = async (command, opts) => {
        if (!isOnline()) {
          return { ok: false, commandId: opts.commandId, code: 'OFFLINE', retryable: true, offline: true, messageEn: 'Needs internet.', messageZh: '需要联网办理，联网后再来哦' };
        }
        const res = await economyGateway.submit(game, command, { commandId: opts.commandId, operationId: opts.operationId ?? null });
        return res.ok
          ? { ok: true, detail: res.detail, serverRevision: res.projection.serverRevision }
          : { ok: false, commandId: res.commandId, retryable: res.retryable, offline: res.offline, code: res.code, ...(res.status !== undefined ? { status: res.status } : {}), messageEn: res.messageEn, messageZh: res.messageZh };
      };
      const busAdapter: BusCompanySettlementAdapter = createBusCompanySettlementAdapter({ submit: submitBusWork, nowMs: () => worldClock.realNow() });
      const busRegistry = new ServiceRegistry('production');
      registerSceneVenue(busRegistry, 'bus_company', busAdapter, ['purchase_bus_pass', 'clerk']);
      const busHost = createSceneServiceHost({ venueId: 'bus_company', scope: myScope, registry: busRegistry, actorId: game.s.profile.characterId });
      myScope.own(() => busHost.dispose());
      // 59 号 F13 / T29：复用超市同一条服务投影绑定（状态槽 / 面板字幕 / 轻提醒 / RoleProjection 岗位步骤）
      const projection: ServiceProjectionBinding = createServiceProjectionBinding(busHost, { panel: panelInst });
      const busTimedEvents = createSceneTimedEventsOrNull(myScope, {
        nowWallMs: () => busHost.serverClock.nowMs(),
        nowWorldMs: () => worldClock.now(),
        nowVisibleMs: () => busHost.visibleClock.elapsedMs(),
        paused: () => !busHost.visibleClock.isVisible(),
      });
      // 公交公司在 worldNpcs 的租约资格（访客规则：入口淡入、同时在场上限 1、六个市民预设轮转）
      registerLeaseOwner({ ...BUS_CLERK_LEASE_OWNER });

      let clerkVisit: { taskId: string; handle: LeaseHandle; npcId: string } | null = null;
      const busCustomerPort = {
        enter: (task: BusClerkWorkTask): boolean => {
          const res = worldNpcs.requestParticipant(busClerkCustomerParticipantRequest(task, busHost.venue), worldClock.now());
          if (!res.ok) return false;
          clerkVisit = { taskId: task.taskId, handle: res.handle, npcId: res.handle.npcId };
          return true;
        },
        atQueueSpot: (): boolean => {
          if (!clerkVisit) return false;
          return worldNpcs.leaseArrived(clerkVisit.npcId, worldClock.now(), clerkVisit.handle);
        },
        sendToCounter: (): void => {
          if (!clerkVisit) return;
          const ext = worldNpcs.extendLease(clerkVisit.npcId, {
            owner: 'bus_company',
            handle: clerkVisit.handle,
            final: 'stay',
            stops: [{ mapId: BUS_COMPANY_MAP_ID, anchorId: 'bc_counter_customer', activity: 'serve' }],
          });
          if (ext.ok) clerkVisit.handle = ext.handle;
        },
        atCounter: (): boolean => {
          if (!clerkVisit) return false;
          return worldNpcs.leaseArrived(clerkVisit.npcId, worldClock.now(), clerkVisit.handle);
        },
        sendAway: (thanks: boolean): void => {
          if (!clerkVisit) return;
          const placement = worldNpcs.placement(clerkVisit.npcId, worldClock.now());
          if (thanks) {
            game.speakAction('See you next time!');
            bubbleAt(placement?.x ?? BUS_COMPANY_ANCHORS.counterCustomer.x, (placement?.y ?? BUS_COMPANY_ANCHORS.counterCustomer.y) - 10, 'Thank you! See you next time!', '谢谢，下次见！', '👋', 'bus-order');
          }
          worldNpcs.extendLease(clerkVisit.npcId, {
            owner: 'bus_company',
            handle: clerkVisit.handle,
            final: 'leave',
            stops: [{ mapId: BUS_COMPANY_MAP_ID, anchorId: 'bc_exit_out', activity: 'leave' }],
          });
          clerkVisit = null;
        },
        remove: (): void => {
          if (clerkVisit) {
            worldNpcs.endLease(clerkVisit.npcId, clerkVisit.handle);
            clerkVisit = null;
          }
        },
        anyPresent: (): boolean => {
          const now = worldClock.now();
          return worldNpcs.activeParticipants('bus_company', now).some((handle) => {
            const pl = worldNpcs.placement(handle.npcId, now);
            return Boolean(pl && pl.mapId === BUS_COMPANY_MAP_ID && pl.kind !== 'offstage');
          });
        },
      };

      // 服务端工单内容 → busWork 岗位状态用的 DTO（只用来记岗位 / 班次进度；任务本身由会话持有）
      const busWorkDtoOf = (task: BusClerkWorkTask): BusWorkTaskDto => ({
        taskId: task.serverTaskId ?? task.taskId,
        job: 'clerk',
        taskKey: task.taskKey,
        wage: task.wage,
        routeId: null,
        busId: null,
        issuedAt: Date.now(),
        expiresAt: task.expiresAtMs ?? Date.now() + 20 * 60_000,
        order: task.order,
      });
      const sessionTaskState = (): BusClerkTaskState | null => {
        const task = busSession.task;
        return task ? { taskId: task.taskId, taskKey: task.taskKey, order: task.order } : null;
      };

      const busSession = createBusClerkSession({
        host: busHost,
        adapter: busAdapter,
        characterId: game.s.profile.characterId,
        port: busCustomerPort,
        clerkDoneCount: () => busWork.get().clerkDone,
        tasksPerShift: BUS_CLERK_TASKS_PER_SHIFT,
        makeTaskId: () => makeId('bclerk'),
        notify: (notice) => onBusClerkNotice(notice),
      });
      myScope.own(() => busSession.dispose());

      const npcLayer = new SceneNpcLayer({
        renderer,
        mapId: BUS_COMPANY_MAP_ID,
        content: game.content,
        diagnostics: runtimeInst.diagnostics,
        playerPos: () => walker.pos,
        footsteps: { layer: () => footprints, visible: (x, y) => runtimeInst.isWorldPointOnScreen(x, 64, y) },
        attrsFor: (_id, kind): Readonly<Record<string, string>> => (kind === 'visitor' ? { 'data-bus-customer': 'true' } : {}),
        onTap: (id) => {
          if (id.startsWith('participant:')) {
            const text = sessionTaskState() ? orderText(busSession.task!.taskKey, busSession.task!.order) : null;
            if (text) bubbleAt(BUS_COMPANY_ANCHORS.counterCustomer.x, BUS_COMPANY_ANCHORS.counterCustomer.y - 10, text.en, text.zh, '💬', 'bus-order');
          }
        },
      });
      myScope.own(() => npcLayer.dispose());

      registerShopVisit(game, myScope, 'bus_company', {
        serviceHost: {
          rehydrateFromVisit: (dto) => busHost.rehydrateFromVisit(busSession.enrichVisit(dto)),
          close: (reason) => busSession.close(reason),
        },
      });

      function onBusClerkNotice(notice: BusClerkNotice): void {
        switch (notice.type) {
          case 'issued': {
            const dto = busWorkDtoOf(notice.task);
            if (!busWork.startClerk(dto, shiftKeyNow())) {
              void busSession.cancel('cancelled');
              return;
            }
            // 手上那张由会话持有（busWork 只记岗位 / 本班进度）
            busWork.clearClerkTask();
            syncStatusSlot();
            refreshOpenMenu();
            break;
          }
          case 'issueFailed': {
            busy = false;
            game.audio.gentle();
            const f = notice.failure;
            if (f.kind === 'local' && f.code === 'SHIFT_FULL') {
              showSubtitle(f.messageEn, f.messageZh, 4200);
              toast(f.messageZh, 'info', 3800);
            } else if (f.kind === 'local' && f.code === 'HOST_CLOSED') {
              toast('这位角色的会话已经结束了，请重新进店～', 'info');
            } else {
              showSubtitle(f.messageEn, f.messageZh, 4200);
              toast(f.messageZh || '现在不能接这单，请稍后再试', 'gentle', 4200);
            }
            refreshOpenMenu();
            break;
          }
          case 'rehydrated': {
            // 进店答复里恢复出一张售票工单：订单内容从经济投影的 busWork 带回来
            if (!isOnline()) {
              void busSession.discard(notice.taskId);
              return;
            }
            void economyGateway
              .readProjection(game)
              .then((projection) => {
                if (!myScope.active) return;
                const bw = projection?.busWork ?? null;
                if (bw && bw.job === 'clerk' && bw.taskId === notice.taskId) {
                  if (!busSession.task) busSession.adopt(bw);
                } else if (busSession.task?.taskId === notice.taskId) {
                  void busSession.discard(notice.taskId);
                }
              })
              .catch(() => undefined);
            break;
          }
          case 'adopted': {
            if (busWork.startClerk(busWorkDtoOf(notice.task), shiftKeyNow())) busWork.clearClerkTask();
            serveWhenCustomerArrives = false;
            toast('🔁 接着上次的售票任务继续！', 'info', 3600);
            syncStatusSlot();
            refreshOpenMenu();
            break;
          }
          case 'customerOrdering': {
            const text = orderText(notice.task.taskKey, notice.task.order);
            say('clerk-order');
            bubbleAt(BUS_COMPANY_ANCHORS.counterCustomer.x, BUS_COMPANY_ANCHORS.counterCustomer.y - 10, text.en, text.zh, '💬', 'bus-order');
            refreshOpenMenu();
            if (serveWhenCustomerArrives) {
              serveWhenCustomerArrives = false;
              const current = sessionTaskState();
              if (myScope.active && !modalOpen && current) openTicketCounter(counterCtx, current);
            }
            break;
          }
          case 'settled': {
            busy = false;
            const credited = notice.rewardCoins ?? 0;
            busWork.completeClerkOrder();
            say('clerk-wage');
            toast(`🎉 售票正确！工资 +${credited} 星光币，已经放进随身钱包。`, 'success', 3800);
            syncStatusSlot();
            refreshOpenMenu();
            if (busWork.get().clerkDone >= BUS_CLERK_TASKS_PER_SHIFT) {
              busHost.visibleClock.scheduleAfter(BUS_CLERK_TIMING.SHIFT_DONE_DELAY_MS, () => {
                if (myScope.active && busWork.get().role === 'clerk') {
                  say('clerk-shift-done');
                  toast('👏 这一班的 3 单售票全部完成！去储物柜下班吧。', 'success', 3800);
                }
              });
            } else {
              busHost.visibleClock.scheduleAfter(BUS_CLERK_TIMING.NEXT_TASK_DELAY_MS, () => {
                if (myScope.active && busWork.get().role === 'clerk' && !busSession.task && !modalOpen) void requestNextClerkTask();
              });
            }
            break;
          }
          case 'settleFailed': {
            if (!modalOpen) {
              game.audio.gentle();
              showSubtitle(notice.failure.messageEn, notice.failure.messageZh, 4200);
              toast(notice.failure.messageZh, 'gentle', 4200);
            }
            refreshOpenMenu();
            break;
          }
          case 'ended': {
            busy = false;
            serveWhenCustomerArrives = false;
            if (notice.reason === 'expired') {
              game.audio.gentle();
              showSubtitle('This ticket task has expired.', '这张售票任务已经过期了。', 3600);
              toast('这张售票任务已经过期了，可以重新接一单～', 'info', 3600);
            } else if (notice.reason === 'shop_closed') {
              toast('公交公司打烊啦，手上的任务已结束～', 'info', 3600);
            } else if (notice.reason === 'takeover') {
              toast('这位角色的会话已结束，本次售票任务已取消。', 'info');
            }
            syncStatusSlot();
            refreshOpenMenu();
            break;
          }
        }
      }

      // ── 走到某个站位；到不了就原地提示，绝不瞬移 ──
      const standUp = (): void => {
        if (seatedBenchToken !== null) {
          runtimeInst.occupancy.releaseToken(seatedBenchToken);
          seatedBenchToken = null;
        }
        if (!seated) return;
        seated = false;
        seatedOn = null;
        seatPoint = null;
        walker.setLocked(false);
        refreshOpenMenu();
      };
      interface BusWalkOpts {
        fixedFacing?: FacingDir;
        staffPass?: boolean;
        keepFacing?: boolean;
        alternates?: readonly Vec2[];
        onCancel?: () => void;
        onUnreachable?: () => void;
        extra?: Pick<WalkRequest, 'forceRun'>;
      }
      const walkTo = (
        target: Vec2,
        onArrive: () => void,
        opts: BusWalkOpts = {},
      ): WalkDispatchStatus => {
        if (seated) standUp();
        // 新的一趟步行（点空地、点别的设施）表示玩家改主意了：不再等顾客到了就自动开始接待
        serveWhenCustomerArrives = false;
        const clamped = clampFloorPoint(target, navGrid);
        const token = ++walkSeq;
        const clearPass = (): void => {
          if (passToken === token) passToken = 0;
        };
        const req = {
          // 点空地走路保留末段朝向（不反着看）；点设施时由调用方指定朝向
          arrivalFacing: opts.fixedFacing ? ('fixed' as const) : opts.keepFacing ? ('keep_last' as const) : ('look_at' as const),
          fixedFacing: opts.fixedFacing,
          alternates: opts.alternates,
          faceX: clamped.x,
          onArrive: () => {
            clearPass();
            onArrive();
          },
          onCancel: () => {
            clearPass();
            opts.onCancel?.();
          },
          onUnreachable: opts.onUnreachable
            ? () => {
                clearPass();
                opts.onUnreachable?.();
              }
            : undefined,
        };
        // 派发新的一趟会先取消上一趟（触发上一趟的 onCancel）；放行标记按「哪一趟」记，所以不会互相误清
        passToken = opts.staffPass ? token : 0;
        const full = { ...req, ...opts.extra };
        let status = walker.walkToSpot(clamped, full);
        if (status === 'unreachable' && !isPixelWalkable(navGrid, clamped.x, clamped.y)) status = walker.moveTo(clamped, { ...full, maxDrift: 24 });
        if (status === 'unreachable') opts.onUnreachable?.();
        if (status !== 'walking') clearPass();
        return status;
      };

      // 57 号 H-07：统一交互生命周期（走位仍走本场景 walkTo / guard；到达并提交后才改姿态与读动作句；座位走 OccupancyManager 预约/释放）
      let pendingWalkOpts: BusWalkOpts = {};
      const interaction = new InteractionLifecycle({
        actions: runtimeInst.actions,
        occupancy: runtimeInst.occupancy,
        walk: (req) => {
          const wopts = pendingWalkOpts;
          pendingWalkOpts = {};
          if (!req.stand) return 'unreachable';
          return walkTo(req.stand, req.onArrive, {
            ...wopts,
            alternates: req.alternates,
            onCancel: req.onCancel,
            onUnreachable: () => req.onUnreachable?.(),
          });
        },
        voice: voiceQueue?.interactionPort() ?? null,
      });
      const runPropAction = (
        prop: BusCompanyPropDef,
        actionId: string,
        wopts: BusWalkOpts,
        performFn: () => void,
        standTarget: Vec2 = stand(prop.id),
      ): void => {
        pendingWalkOpts = wopts;
        interaction.run({
          actorId: 'player',
          target: { sceneId: 'bus_company', kind: 'station', id: `${BUS_COMPANY_MAP_ID}:${prop.id}` },
          actionId,
          stand: standTarget,
          faceX: prop.x + prop.w / 2,
          isCurrent: () => runtimeInst.lifecycle === 'active' && !leaving,
          onSettled: (outcome) => {
            if (outcome.status === 'unreachable') {
              game.audio.gentle();
              showSubtitle("I can't reach that spot.", '那里过不去，绕一下再试试吧～', 2000);
            }
          },
          perform: () => {
            performFn();
            return true;
          },
        });
      };

      // ── 岗位：售票员（59 号 M5：签发 / 到位 / 接待 / 交回 / 取消 / 恢复都在 BusClerkSession 上） ──
      const startClerkTask = async (first: boolean): Promise<void> => {
        busy = true;
        const task = await busSession.start();
        busy = false;
        if (!myScope.active || !task) return;
        if (first) {
          game.audio.sparkle();
          say('clerk-hire');
          toast('🎫 你现在是售票员啦！站到柜台后面，顾客会来排队。', 'success', 3600);
          walkTo(counterStaffStand(), () => undefined, { fixedFacing: 'down' });
        }
      };
      const hireClerk = async (): Promise<void> => {
        if (!requireOpen() || !requireOnline() || busy) return;
        await startClerkTask(true);
      };
      /** 这一单交回后的下一单：打烊或断网就不再接，去储物柜下班 */
      const requestNextClerkTask = async (): Promise<void> => {
        if (!myScope.active || modalOpen || busy) return;
        if (busWork.get().role !== 'clerk' || busSession.task) return;
        if (!isOpen()) {
          say('clerk-shift-done');
          toast('打烊啦：今天不再接新的售票任务，去储物柜下班吧。', 'info', 3600);
          return;
        }
        if (!isOnline()) {
          say('offline');
          return;
        }
        await startClerkTask(false);
      };
      const clerkOrderPaid = (_credited: number): void => {
        // 59 号：完成后的进度 / 工资提示 / 下一位调度都在 onBusClerkNotice('settled') 里（会话通知先到）
      };
      const clerkTaskLost = (messageEn: string, messageZh: string): void => {
        serveWhenCustomerArrives = false;
        game.audio.gentle();
        showSubtitle(messageEn, messageZh, 4200);
        toast(messageZh, 'gentle', 4200);
      };
      /**
       * 下班：换回自己的穿搭；手上的售票任务由会话按 release_bus_work_task 放回（司机的任务不在这里结束）。
       * quiet = 场景马上要卸载：访客直接收起来；否则访客自己走出大门。
       */
      const endClerkShift = (quiet: boolean): void => {
        if (busWork.get().role !== 'clerk') return;
        serveWhenCustomerArrives = false;
        activeModal?.close();
        busSession.endShift({ quiet, release: true });
        busWork.endClerk();
        if (!quiet) {
          game.audio.click();
          say('clerk-quit');
          toast('👏 下班啦！已换回你自己的衣服和随身包。', 'success', 3200);
        }
      };
      endClerkOnUnmount = (sameCharacter: boolean): void => {
        if (busWork.get().role !== 'clerk') return;
        serveWhenCustomerArrives = false;
        busSession.endShift({ quiet: true, release: sameCharacter });
        busWork.endClerk();
      };

      // ── 岗位：司机 ──
      /** 去车库：走到右下角的车库门，经成对门户到室外站场（司机的任务留给小镇运行时） */
      const goToDepot = (): void => {
        pendingWalkOpts = { fixedFacing: 'right' };
        interaction.run({
          actorId: 'player',
          target: { sceneId: 'bus_company', kind: 'station', id: `${BUS_COMPANY_MAP_ID}:exit_to_depot` },
          actionId: 'exit_to_depot',
          stand: stand('exit_to_depot'),
          faceX: stand('exit_to_depot').x + 40,
          isCurrent: () => runtimeInst.lifecycle === 'active' && !leaving,
          perform: () => {
            leaveScene(BUS_COMPANY_PORTALS.depot.id);
            return true;
          },
        });
      };
      /** 在调度板前选了一条线路：服务端签发这一圈的任务，穿上司机制服。去车库由玩家自己走过去（点车库门），不替他走、不把他直接带出大厅 */
      const startDriverTask = async (routeId: BusRouteIdDto): Promise<void> => {
        if (!isOpen()) {
          game.audio.gentle();
          say('service-closed');
          return;
        }
        if (!busDriverSignUpOpen(minuteNow())) {
          game.audio.gentle();
          showSubtitle(`Driving sign-up is closed for today. New loops are not taken after ${formatMinuteOfDay(worldClock.settings.driver.cutoff)}.`, `今天的司机班次已经截止了（${formatMinuteOfDay(worldClock.settings.driver.cutoff)} 之后不再新接整圈任务）。`, 3600);
          return;
        }
        if (!requireOnline() || busy) return;
        busy = true;
        const res = await issueBusDriverTask(game, routeId);
        busy = false;
        if (!myScope.active) return;
        if (!res.ok) {
          // 手上还有一单售票没交回、班次已满……都如实带服务端的话
          reportFailure(res);
          return;
        }
        busWork.startDriver(res.detail.task);
        game.audio.sparkle();
        say('driver-hands-over');
        toast('🚌 你是这一圈的司机啦！从右下角的车库门走去上车。', 'success', 3800);
      };

      // ── 坐下 / 起身（57 号 H-07：OccupancyManager 预约 + chooseNearestEntityStand + bindInteractionVoice） ──
      const seatTaken = (seat: Vec2): boolean => {
        const npc = npcClerk;
        return Boolean(npc && npc.onScreen && npc.seated && Math.hypot(npc.walker.motion.x - seat.x, npc.walker.motion.y - seat.y) < 14);
      };
      const sitOnBench = (prop: BusCompanyPropDef, preferredAnchor?: string): void => {
        standUp();
        const instanceId = `${BUS_COMPANY_MAP_ID}:${prop.id}`;
        const owner: SceneEntityRef = { sceneId: 'bus_company', kind: 'station', id: instanceId };
        const choice = chooseNearestEntityStand(busCompanyGeometry, BUS_COMPANY_MAP_ID, {
          from: walker.pos,
          grid: navGrid,
          instanceIds: [instanceId],
          kinds: ['seat'],
          accept: (anchorId) => {
            if (preferredAnchor && anchorId !== preferredAnchor) return false;
            const idx = Number(anchorId.split('_')[1] ?? 1) - 1;
            const pt = prop.seats?.[idx] ?? stand(prop.id, anchorId);
            return runtimeInst.occupancy.statusOf(occupancySlotKey(owner, anchorId)) === 'free' && !seatTaken(pt);
          },
        });
        if (!choice) {
          game.audio.gentle();
          showSubtitle('Someone is sitting here.', '这个位子有人坐啦，换一个吧～', 2000);
          return;
        }
        const chosenSeat = stand(prop.id, choice.anchorId);
        const voice = bindInteractionVoice({
          defId: prop.id === 'staff_rest' ? 'bus_staff_rest' : 'bus_waiting_bench',
          noun: { en: prop.en, zh: prop.zh },
          actionId: 'sit',
          declaredActions: ['sit', 'stand'],
        });
        pendingWalkOpts = { fixedFacing: choice.facing ?? 'down' };
        interaction.run({
          actorId: 'player',
          target: owner,
          actionId: 'sit',
          stand: { x: choice.stand.x, y: choice.stand.y },
          faceX: chosenSeat.x,
          alternates: choice.alternates,
          reserve: { owner, anchorId: choice.anchorId, priority: 3 },
          voice,
          isCurrent: () => runtimeInst.lifecycle === 'active' && !leaving,
          onSettled: (outcome) => {
            if (outcome.status === 'rejected' && outcome.messageEn) {
              game.audio.gentle();
              showSubtitle(outcome.messageEn, '这个位子有人坐啦，换一个吧～', 2000);
            }
          },
          perform: ({ token }) => {
            seated = true;
            seatedOn = prop.id;
            seatedBenchToken = token;
            seatPoint = chosenSeat;
            walker.setPose(chosenSeat.x, chosenSeat.y, choice.facing ?? 'down', { lock: true });
            showSubtitle('Sit down and wait.', '坐下来歇一会儿吧～', 2200);
            return true;
          },
        });
      };

      // ── 离开场景：经成对门户回小镇。售票员就此下班；司机的任务留给小镇运行时 ──
      const leaveScene = (portalId: string): void => {
        if (leaving) return;
        leaving = true;
        standUp();
        runtimeInst.actions.cancelActor('player', 'scene_leave');
        endClerkShift(true);
        closeOverlays();
        const charId = game.s.profile.characterId;
        preparePortalTransition(charId, 'bus_company', portalId);
        const back = findPairedPortal('bus_company', portalId);
        const townArrival = back ? findPairedPortal(back.targetMapId, back.targetPortalId)?.arrival : undefined;
        if (townArrival) {
          setPortalReturnTarget({ returnScene: 'town', buildingId: 'bus_company', x: townArrival.point.x, y: townArrival.point.y, zoneId: townArrival.zoneId });
        }
        game.goScene('town', { preserveVoice: true });
      };

      // ── 面板（47 号单动作分派） ──
      const projectionFor = (prop: BusCompanyPropDef): MenuProjection =>
        runtimeInst.panelProjection({
          worldX: prop.x + prop.w / 2,
          worldY: prop.y + prop.h,
          targetW: prop.w,
          targetH: prop.h,
          actor: walker.pos,
          compact: viewportCtrl?.current.compact ?? false,
          rotationDeg: viewportCtrl?.current.rotationDeg ?? 0,
          safeInsets: viewportCtrl?.current.safeInsets,
        });
      const act = (id: string, icon: string, en: string, zh: string, onClick: () => void, extra: Partial<ObjectMenuAction> = {}): ObjectMenuAction => ({ id, icon, en, zh, onClick, ...extra });
      const listenProp = (prop: BusCompanyPropDef): void => {
        if (prop.nounEn) voiceQueue?.speakNoun(prop.nounEn, prop.zh);
      };
      const serveOrder = (): void => {
        const task = sessionTaskState();
        if (busWork.get().role !== 'clerk' || !task) {
          game.audio.gentle();
          showSubtitle('No customer is waiting right now.', '现在没有顾客在等哦。', 2000);
          return;
        }
        if (modalOpen) return;
        if (busSession.customerPhase !== 'ordering') {
          // 这一位顾客还在路上：到了柜台前再开始接待，不对着空柜台找零
          serveWhenCustomerArrives = true;
          showSubtitle('Your customer is walking up to the counter…', '顾客正走到柜台前，稍等一下哦～', 2400);
          return;
        }
        openTicketCounter(counterCtx, task);
      };
      /** 按当前真实状态给出这件设施的动作，交给公共激活入口分派 */
      const propMenuConfig = (prop: BusCompanyPropDef): ObjectMenuConfig => {
        const st = busWork.get();
        const open = isOpen();
        const online = isOnline();
        const staff = st.role !== 'none';
        const base = {
          targetId: `bus_company:${prop.id}`,
          titleEn: prop.en,
          titleZh: prop.zh,
          icon: prop.icon,
          languageMode: lang(),
          worldX: prop.x + prop.w / 2,
          worldY: prop.y + prop.h,
          worldWidth: prop.w,
          worldHeight: prop.h,
          // 面板里的动作名都要读全（「Drive the Town Loop · 8 coins」的工资不能被省略号吃掉）：放不下就折行
          wrapLabels: true,
          onListenNoun: () => listenProp(prop),
        };
        const closedHint = { subtitleEn: `Closed · ${venueHoursLabel('bus_company')}`, subtitleZh: `已打烊 · ${venueHoursLabel('bus_company')}` };
        switch (prop.id) {
          case 'bus_entry':
            return {
              ...base,
              actions: [
                act('leave', '🚶', 'Leave · Back to Town', '离开，回小镇', () =>
                  runPropAction(prop, 'leave_bus_company', { fixedFacing: 'down' }, () => leaveScene(BUS_COMPANY_PORTALS.entry.id)),
                ),
              ],
            };
          case 'ticket_counter':
            if (st.role === 'clerk') {
              return { ...base, actions: [act('on_duty', '🎫', 'On duty — use the Cash Register', '你在当班：请到收银机接待顾客', () => undefined, { disabled: true })] };
            }
            return {
              ...base,
              ...(open ? null : closedHint),
              onListenNoun: () => (open ? listenProp(prop) : say('service-closed')),
              actions: [
                act('buy_pass', '💳', card ? 'Top Up Bus Card' : 'Buy a Bus Card', card ? '给公交卡充值' : '买一张公交卡', () => runPropAction(prop, 'buy_pass', { fixedFacing: 'up' }, () => openPassOffers(counterCtx)), { disabled: !open }),
              ],
            };
          case 'card_display':
            return {
              ...base,
              actions: [act('view_offers', '💳', 'See Bus Pass Offers', '看看公交卡套餐', () => runPropAction(prop, 'view_offers', { fixedFacing: 'up' }, () => openPassOffers(counterCtx)))],
            };
          case 'cash_register':
            if (st.role === 'clerk' && busSession.task) {
              return { ...base, actions: [act('serve_order', '🧾', 'Serve the Customer', '接待顾客（算找零）', () => runPropAction(prop, 'serve_order', { fixedFacing: 'down' }, serveOrder))] };
            }
            if (st.role === 'clerk') {
              const full = st.clerkDone >= BUS_CLERK_TASKS_PER_SHIFT;
              return {
                ...base,
                subtitleEn: full ? 'All 3 orders are done for this shift' : !open ? `Closed · ${venueHoursLabel('bus_company')}` : undefined,
                subtitleZh: full ? '这一班的 3 单都完成了' : !open ? `已打烊 · ${venueHoursLabel('bus_company')}` : undefined,
                actions: [act('next_order', '🧾', 'Call the Next Customer', '叫下一位顾客', () => runPropAction(prop, 'next_order', { fixedFacing: 'down' }, () => void requestNextClerkTask()), { disabled: !open || !online || full })],
              };
            }
            return { ...base, actions: [act('register_staff', '🧾', 'Ticket clerks only', '只有售票员才能使用收银机', () => undefined, { disabled: true })] };
          case 'route_board':
            return {
              ...base,
              actions: [act('view_routes', '🗺️', 'See the Route Map', '查看线路图', () => runPropAction(prop, 'view_routes', { fixedFacing: 'up' }, () => openRouteMap(lang, trackModal)))],
            };
          case 'timetable_board':
            return {
              ...base,
              actions: [act('view_timetable', '🕒', 'Check Departures', '查看发车时刻', () => runPropAction(prop, 'view_timetable', { fixedFacing: 'up' }, () => openTimetable(lang, minuteNow(), trackModal)))],
            };
          case 'waiting_bench_1':
          case 'waiting_bench_2':
          case 'staff_rest': {
            const staffOnly = prop.id === 'staff_rest';
            if (staffOnly && !staff) {
              return { ...base, actions: [act('staff_only', '☕', 'Bus staff only', '员工休息区，只有公交员工可以坐', () => undefined, { disabled: true })] };
            }
            if (seated && seatedOn === prop.id) {
              return { ...base, actions: [act('stand_up', '😊', 'Stand Up', '起身', standUp)] };
            }
            const seats = prop.seats ?? [];
            return {
              ...base,
              // 57 号 H-07：入座全走 InteractionLifecycle + chooseNearestEntityStand + OccupancyManager 预约
              actions: seats.map((_, i) =>
                act(`sit_${i + 1}`, '🪑', `Sit · Seat ${i + 1}`, `坐下 · ${i + 1} 号位`, () => sitOnBench(prop, `seat_${i + 1}`)),
              ),
            };
          }
          case 'staff_door':
            return { ...base, subtitleEn: 'Bus staff only', subtitleZh: '仅公交员工通行', actions: [] };
          case 'staff_locker':
            if (st.role === 'clerk') {
              return {
                ...base,
                actions: [
                  busSession.task
                    ? act('back_to_counter', '🎫', 'Back to the Counter', '回到柜台继续', () => walkTo(counterStaffStand(), () => undefined, { fixedFacing: 'down' }))
                    : act('next_order', '🎫', 'Call the Next Customer', '叫下一位顾客', () => void requestNextClerkTask(), {
                        disabled: !open || !online || st.clerkDone >= BUS_CLERK_TASKS_PER_SHIFT,
                      }),
                  act('quit_clerk', '👋', 'Finish Shift · Change Clothes', '下班 · 换回自己的衣服', () => endClerkShift(false)),
                ],
              };
            }
            if (st.role === 'driver') {
              return { ...base, subtitleEn: 'Finish your driving task first', subtitleZh: '先完成司机任务，再来当售票员', actions: [act('clerk_after_drive', '🎫', 'Work as Ticket Clerk', '当售票员', () => undefined, { disabled: true })] };
            }
            return {
              ...base,
              ...(open ? null : closedHint),
              onListenNoun: () => (open ? listenProp(prop) : say('service-closed')),
              actions: [act('hire_clerk', '🎫', 'Work as Ticket Clerk', '当售票员', () => runPropAction(prop, 'hire_clerk', { staffPass: true, fixedFacing: 'up' }, () => void hireClerk()), { disabled: !open || !online })],
            };
          case 'water_dispenser':
            return staff
              ? {
                  ...base,
                  actions: [
                    act('drink', '🚰', 'Drink Water', '喝杯水', () =>
                      runPropAction(prop, 'drink', { fixedFacing: 'up' }, () => {
                        game.audio.sparkle();
                        bubbleAt(prop.x + prop.w / 2, prop.y - 6, 'Refreshing water!', '接了一杯清凉的水，真解渴！', '💧', 'water');
                        game.speakPrompt('Refreshing water!');
                      }),
                    ),
                  ],
                }
              : { ...base, actions: [act('staff_only', '🚰', 'Bus staff only', '员工休息区，只有公交员工可以来喝水', () => undefined, { disabled: true })] };
          case 'dispatch_board': {
            if (st.role === 'driver' && st.driverTask) {
              return { ...base, actions: [act('go_depot', '🚌', 'Go to the Depot', '走去车库上车', goToDepot)] };
            }
            const late = !busDriverSignUpOpen(minuteNow());
            const reasonEn = !open ? `Closed · ${venueHoursLabel('bus_company')}` : late ? `Sign-up closed after ${formatMinuteOfDay(worldClock.settings.driver.cutoff)}` : !online ? 'Needs internet' : undefined;
            const reasonZh = !open ? `已打烊 · ${venueHoursLabel('bus_company')}` : late ? `${formatMinuteOfDay(worldClock.settings.driver.cutoff)} 之后不再新接班次` : !online ? '需要联网办理' : undefined;
            return {
              ...base,
              subtitleEn: reasonEn,
              subtitleZh: reasonZh,
              actions: BUS_DRIVER_TASKS.map((def) => {
                const route = BUS_ROUTE_SEEDS.find((r) => r.id === def.routeId)!;
                // 和其它设施一样走统一交互生命周期先走到调度板前，再向服务端接这一圈
                return act(`drive_${def.routeId}`, '🚌', `Drive the ${route.en} · ${def.wage} coins`, `${route.zh} · ${def.wage} 币`, () =>
                  runPropAction(prop, `drive_${def.routeId}`, { fixedFacing: 'up' }, () => void startDriverTask(def.routeId)), {
                  disabled: !open || !online || late,
                });
              }),
            };
          }
          case 'cleaning_tools':
            return { ...base, actions: [] };
          case 'exit_to_depot':
            return staff
              ? { ...base, actions: [act('go_depot', '🚌', 'Walk to the Bus Depot', '从这扇门走去车库', goToDepot)] }
              : {
                  ...base,
                  subtitleEn: 'Bus staff only',
                  subtitleZh: '员工通道：先在调度板接一个司机任务',
                  actions: [act('depot_staff', '🚌', 'Bus staff only', '只有公交员工可以走这扇门', () => undefined, { disabled: true })],
                };
          default:
            return { ...base, actions: [] };
        }
      };
      const activateProp = (id: BusCompanyPropId): void => {
        const prop = BUS_COMPANY_PROP_MAP.get(id);
        if (!prop) return;
        game.audio.click();
        openMenuProp = prop;
        const decision = panelInst.activate(projection.decorate(propMenuConfig(prop)), projectionFor(prop));
        if (decision.outcome !== 'panel') openMenuProp = null;
      };
      const refreshOpenMenu = (): void => {
        if (!openMenuProp || !panelInst.isOpen) return;
        panelInst.update(projection.decorate(propMenuConfig(openMenuProp)), projectionFor(openMenuProp));
      };
      const closeOverlays = (): void => {
        openMenuProp = null;
        panelInst.close();
      };
      const trackModal = (handle: ModalHandle | null): void => {
        activeModal = handle;
      };
      const requireOpen = (): boolean => {
        if (isOpen()) return true;
        game.audio.gentle();
        say('service-closed');
        return false;
      };
      const requireOnline = (): boolean => {
        if (isOnline()) return true;
        game.audio.gentle();
        say('offline');
        toast(BUS_OFFLINE_ZH, 'gentle', 3200);
        return false;
      };
      const shiftKeyNow = (): string => {
        const local = localDateTime(worldClock.now());
        return busClerkShiftKey(local.dateKey, local.minuteOfDay);
      };
      const counterCtx: CounterContext = {
        game,
        scope: myScope,
        lang,
        say,
        speakTender,
        open: isOpen,
        online: isOnline,
        card: () => card,
        setCard: (next) => {
          card = next;
          refreshOpenMenu();
        },
        clerkDone: () => busWork.get().clerkDone,
        settleClerk: async ({ changeGiven, productIdGiven, commandId }) => {
          const res = await busSession.settle({ changeGiven, productIdGiven }, commandId ? { commandId } : {});
          if (res.ok) return { ok: true, creditedAmount: res.receipt.rewardCoins ?? 0 };
          const f = res.failure;
          return {
            ok: false,
            commandId: f.commandId,
            code: f.code,
            retryable: f.retryable,
            offline: f.offline,
            terminal: f.kind === 'terminal',
            messageEn: f.messageEn,
            messageZh: f.messageZh,
          };
        },
        clerkOrderPaid,
        clerkTaskLost,
        trackModal,
      };

      // ── 营业 / 调度板 ──
      let openState: boolean | null = null;
      const openStateNow = (): boolean => openState === true;
      let dispatchKey = '';
      const refreshDispatchBoard = (): void => {
        const fleet = busFleetDisplay(minuteNow());
        const key = fleet.map((b) => `${b.busId}:${b.onRoad ? 1 : 0}`).join('|');
        if (key === dispatchKey) return;
        dispatchKey = key;
        dispatchHost.innerHTML = renderDispatchBoardSVG(fleet);
      };
      const applyOpenState = (): void => {
        const open = isOpen();
        if (open === openState) return;
        const first = openState === null;
        openState = open;
        entitiesSvg.style.setProperty('--tw-dark', open ? '0' : '0.22');
        if (open) {
          npcClerkArrive();
          if (first) myScope.after(700, () => say('clerk-welcome'));
        } else {
          npcClerkExit();
          if (!first && stageWrap.isConnected) toast(`公交公司打烊啦（${venueHoursLabel('bus_company')}）：手上的业务可以办完，出口照常开放～`, 'info', 4200);
        }
        refreshOpenMenu();
      };

      myScope.own(worldClock.onClockChange(() => {
        const hours = worldClock.settings.hours.bus_company;
        for (const node of entitiesSvg.querySelectorAll('[data-hours-field]')) {
          const field = node.getAttribute('data-hours-field');
          const label = field === 'open' ? formatMinuteOfDay(hours.openMinute)
            : field === 'close' ? formatMinuteOfDay(hours.closeMinute)
            : field === 'range' ? venueHoursLabel('bus_company') : null;
          if (label !== null && node.textContent !== label) node.textContent = label;
        }
        refreshOpenMenu();
      }));

      // 59 号 §6.2：营业开 / 闭与车队班次是定时事件（真实状态变化才触发），不再每秒轮询
      watchVenueOpen(busTimedEvents, 'bus_company', () => {
        applyOpenState();
        refreshDispatchBoard();
        refreshOpenMenu();
      });
      busTimedEvents?.register<string>({
        id: 'venue:bus_company:fleet',
        read: (ctx) => busFleetDisplay(Math.floor(ctx.minuteOfDay)).map((b) => (b.busId + ':' + (b.onRoad ? '1' : '0'))).join('|'),
        onChange: () => refreshDispatchBoard(),
      });

      // ── 顶部只读状态槽：顾客 / 售票员（进度）/ 司机 ──
      const statusListeners = new Set<() => void>();
      const localStatus = (): SceneStatus => {
        const st = busWork.get();
        if (st.role === 'clerk') return { icon: '🎫', en: 'Ticket Clerk', zh: '售票员', progress: { done: st.clerkDone, total: BUS_CLERK_TASKS_PER_SHIFT } };
        if (st.role === 'driver') {
          const route = BUS_ROUTE_SEEDS.find((r) => r.id === st.driverTask?.routeId);
          return { icon: '🚌', en: `Driver · ${route?.en ?? ''}`, zh: `司机 · ${route?.zh ?? ''}` };
        }
        return { icon: '🚌', en: 'Customer', zh: '顾客' };
      };
      const currentStatus = (): SceneStatus => {
        const projected = projection.status();
        if (!projected) return localStatus();
        const st = busWork.get();
        // 售票员的每班单数进度由公交领域提供，岗位 / 工单 / 步骤文案来自公共 RoleProjection
        if (st.role === 'clerk') {
          return { ...projected, progress: { done: st.clerkDone, total: BUS_CLERK_TASKS_PER_SHIFT } };
        }
        return projected;
      };
      const syncStatusSlot = (): void => {
        for (const fn of [...statusListeners]) fn();
      };
      myScope.own(
        registerSceneStatusSource({
          getStatus: currentStatus,
          subscribe: (fn) => {
            statusListeners.add(fn);
            return () => statusListeners.delete(fn);
          },
        }),
      );
      // 岗位一变：状态槽、面板、值班同事（玩家上岗她去休息，玩家下班她回柜台）跟着变；制服在下一帧按状态重画
      myScope.own(
        busWork.subscribe(() => {
          syncStatusSlot();
          if (busWork.get().role === 'clerk') npcClerkToBreak();
          else npcClerkToCounter();
          refreshOpenMenu();
        }),
      );

      // ── 同源只读地图总览、HUD 回镇拦截 ──
      myScope.own(
        registerMapOverviewProvider(() => {
          const cm = runtimeInst.camera.metrics;
          return {
            mapId: 'bus_company',
            titleEn: 'Starlight Bus Company',
            titleZh: '星光公交公司',
            worldBounds: { minX: 0, minY: 0, maxX: BUS_COMPANY_WORLD_W, maxY: BUS_COMPANY_WORLD_H },
            playerPos: { x: walker.pos.x, y: walker.pos.y, facing: walker.facingDir },
            cameraRect: { x: runtimeInst.camera.x, y: runtimeInst.camera.y, w: cm.viewW, h: cm.viewH },
            zones: BUS_COMPANY_ZONES.map((z) => ({
              id: z.id,
              icon: z.icon,
              en: z.en,
              zh: z.zh,
              x: z.minX,
              y: z.minY ?? 0,
              w: z.maxX - z.minX,
              h: (z.maxY ?? BUS_COMPANY_WORLD_H) - (z.minY ?? 0),
              color: `${z.accent}26`,
            })),
            landmarks: [...BUS_COMPANY_PROP_MAP.values()]
              .filter((p) => p.kind === 'door' || p.id === 'ticket_counter' || p.id === 'dispatch_board')
              .map((p) => ({ id: p.id, icon: p.icon, en: p.en, zh: p.zh, x: p.x, y: p.y, w: p.w, h: p.h, kind: p.kind === 'door' ? ('door' as const) : ('fixture' as const) })),
          };
        }),
      );
      hudExitOff = registerHudExitInterceptor(() => {
        leaveScene(BUS_COMPANY_PORTALS.entry.id);
        return true;
      });

      // ── 取一次权威投影：公交卡，以及手上的司机任务（跨场景保留） ──
      const applyProjection = (projection: EconomyProjectionDto | null): void => {
        if (!projection || !myScope.active) return;
        card = projection.busCard ?? null;
        const work = projection.busWork ?? null;
        const st = busWork.get();
        // 司机班次不随离开室内结束：任务还在就继续当司机；交回或作废了就换回自己的衣服
        if (work?.job === 'driver' && st.role !== 'clerk') {
          if (st.driverTask?.taskId !== work.taskId) busWork.startDriver(work);
        } else if (st.role === 'driver' && !work) {
          busWork.endDriver();
        }
        refreshOpenMenu();
      };
      if (isOnline()) void economyGateway.refreshProjection(game).then(applyProjection);

      // ── 四角分区导航（只移动镜头，不传送人物） ──
      const navInst = new SceneZoneNavigation({
        scope: myScope,
        zones: BUS_COMPANY_ZONES,
        mode: 'corners',
        initialZoneId: arrival.zoneId,
        showQuickIndex: false,
        ariaLabel: '公交公司分区四角导航',
        onNavigate: (zone) => {
          closeOverlays();
          game.audio.click();
          preferredZoneId = zone.id;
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
      panelInst.onLayoutChange((layout) => {
        navInst.setOccludedSides(layout ? layout.occludedSides : null);
      });
      stageEl.appendChild(navInst.el);
      const offInst = new OffscreenPlayerIndicator({ scope: myScope, onFindPlayer: () => undefined });
      stageEl.appendChild(offInst.el);

      // ── 点击 / 键盘激活设施；拖动平移镜头；点空白走路 ──
      const isOverlayTarget = (el: Element | null): boolean =>
        Boolean(el?.closest('.object-action-menu, .entity-interaction-hint, .scene-zone-nav, .offscreen-player-indicator, .world-bubble.is-clickable'));
      myScope.listen(hitLayer, 'keydown', (ev) => {
        const e = ev as KeyboardEvent;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const propEl = (e.target as Element | null)?.closest<SVGElement>('[data-bus-prop]');
        if (!propEl?.dataset.busProp) return;
        e.preventDefault();
        activateProp(propEl.dataset.busProp as BusCompanyPropId);
      });
      let ptrActive = false;
      let ptrId = -1;
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastY = 0;
      let panned = false;
      myScope.listen(stageEl, 'pointerdown', (ev) => {
        const e = ev as PointerEvent;
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if (isOverlayTarget(e.target as Element | null)) return;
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
      myScope.listen(window, 'pointermove', (ev) => {
        const e = ev as PointerEvent;
        if (!ptrActive || e.pointerId !== ptrId) return;
        const rot = viewportCtrl?.current.rotationDeg ?? 0;
        const res = arbitratePointerGesture({
          insideMenu: false,
          hitDraggableItem: false,
          hitPlayerActor: false,
          allowCameraPan: true,
          allowYPan: true,
          dxClient: e.clientX - startX,
          dyClient: e.clientY - startY,
          rotationDeg: rot,
        });
        if (panned || res.claim === 'camera_pan') {
          if (!panned) {
            panned = true;
            // 49 号 §3：镜头一动，双击候选立刻作废
            groundTaps.clear();
            closeOverlays();
          }
          const delta = clientDeltaToLogical(e.clientX - lastX, e.clientY - lastY, rot);
          runtimeInst.panCameraByLogical(delta.dx, delta.dy);
        }
        lastX = e.clientX;
        lastY = e.clientY;
      });
      myScope.listen(window, 'pointerup', (ev) => {
        const e = ev as PointerEvent;
        if (!ptrActive || e.pointerId !== ptrId) return;
        ptrActive = false;
        if (panned) return;
        const target = e.target as Element | null;
        if (isOverlayTarget(target)) return;
        // 以下都不是「点了空地」。49 号 §3：照旧处理，但会断开双击候选——不然紧接着点一下空地会被误认成双击
        const notGround = (): void => groundTaps.clear();
        // 点值班售票员 = 点售票柜台（买卡 / 充值）
        if (target?.closest('[data-bus-company-actor="clerk"]')) {
          notGround();
          activateProp('ticket_counter');
          return;
        }
        const propEl = target?.closest<SVGElement>('[data-bus-prop]');
        if (propEl?.dataset.busProp) {
          notGround();
          activateProp(propEl.dataset.busProp as BusCompanyPropId);
          return;
        }
        if (panelInst.isOpen) {
          notGround();
          closeOverlays();
          return;
        }
        if (seated) {
          notGround();
          standUp();
          return;
        }
        const rect = stageEl.getBoundingClientRect();
        const rotated = viewportCtrl?.current.rotated ?? false;
        const lx = rotated ? e.clientY - rect.top : e.clientX - rect.left;
        const ly = rotated ? rect.right - e.clientX : e.clientY - rect.top;
        const pt = runtimeInst.logicalPxToWorld(lx, ly);
        if (!isPixelWalkable(navGrid, pt.x, pt.y)) {
          notGround();
          return;
        }
        // 点在别的 actor（顾客、小伙伴）身上：他的交互照旧，顺带走到旁边也照旧，只是不算点了空地
        const onActor = Boolean(target?.closest('[data-bus-company-actor], [data-entity]'));
        if (onActor) notGround();
        // 49 号 §3：同一个地面入口里识别双击（第二击只升级为跑，不重新分派）
        if (onActor) walkTo(pt, () => undefined, { keepFacing: true });
        else {
          groundTap(
            walker,
            groundTaps,
            { x: lx, y: ly, at: performance.now(), map: 'bus_company', pointer: pointerKind(e) },
            (extra) => walkTo(pt, () => undefined, { keepFacing: true, extra }),
            speakGait,
          );
        }
      });
      myScope.sub(onModalChange, () => {
        modalOpen = hasOpenModal();
      });
      modalOpen = hasOpenModal();

      // ── 视口尺寸与逻辑横屏同步 ──
      const syncCameraSize = (): void => {
        const st = viewportCtrl?.current;
        const w = st ? st.logicalW : Math.max(320, stageEl.clientWidth || window.innerWidth);
        const hPx = st ? st.logicalH : Math.max(240, stageEl.clientHeight || window.innerHeight);
        runtimeInst.setViewport(w, hPx);
        const hud = document.querySelector<HTMLElement>('.top-hud');
        if (hud) navInst.setHudBottom(Math.ceil(hud.offsetTop + hud.offsetHeight));
      };
      viewportCtrl = new LandscapeViewportController({ scope: myScope, onChange: () => syncCameraSize() });
      syncCameraSize();
      const initFocus = focusPointCamera2D(arrival.point.x, arrival.point.y - 30, runtimeInst.camera.metrics);
      runtimeInst.setCameraTarget2D(initFocus.x, initFocus.y, true);

      // ── 首帧 ──
      applyOpenState();
      refreshDispatchBoard();
      // 进门时已经开门：值班售票员直接在柜台后（场景刚挂载，不算凭空出现）
      if (openStateNow()) {
        const npc = ensureNpcClerk();
        if (npc) {
          npc.onScreen = true;
          npc.walker.setPose(counterStaffStand().x, counterStaffStand().y, 'down');
          if (busWork.get().role === 'clerk') {
            npc.walker.setPose(restSeat.x, restSeat.y, 'down');
            npc.seated = true;
            npc.art = npcClerkArt(true);
          }
        }
      }
      paintPlayer();
      renderer.flush();

      // ── 主循环：公共移动 + 宠物 + 临时人物 + 脚印 + 镜头同步（单一 RAF） ──
      let lastWorldTransform = '';
      runtimeInst.onCommit(() => footprints.commit(performance.now()));
      // 57 号 R1 / M2-1：几何版本动了才重建导航细格，主角 / 宠物 / 临时人物按新网格复核剩下的路
      let navRevision = busNav.geometryRevision;
      runtimeInst.onCommit(() => {
        if (geometry.geometryRevision(BUS_COMPANY_MAP_ID) === navRevision) return;
        navRevision = geometry.geometryRevision(BUS_COMPANY_MAP_ID);
        busNav = buildBusCompanyEntityNav(busCompanyGeometry);
        navGrid = busNav.inflated;
        walker.setGrid(navGrid);
        petFollower.setGrid(navGrid);
        npcClerk?.walker.setGrid(navGrid);
        registerNpcCollision(BUS_COMPANY_MAP_ID, busCompanyGeometry, navGrid);
        npcLayer.sync(worldClock.now(), 0);
      });
      // 57 号 §7：开发构建且网址带 ?collisionDebug=1 时挂碰撞调试图层（import.meta.env.DEV 写在这一行，生产构建整段是死代码）
      if (import.meta.env.DEV) {
        void import('../../ui/scene/navigation/collisionDebug').then((m) => {
          if (runtimeInst.lifecycle === 'disposed' || !entitiesSvg.isConnected) return;
          debugLayer?.dispose();
          debugLayer = m.loadCollisionDebugLayer(entitiesSvg, {
            registry: busCompanyGeometry,
            mapId: BUS_COMPANY_MAP_ID,
            footprint: PLAYER_FOOTPRINT,
            get nav() {
              return busNav;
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
        if (!game.hasProfile) return;
        // 59 号 M5：服务宿主（可见时钟 / 墙钟 / 过期清扫 / 访客到位安全复查）由这一个循环驱动
        busHost.tick(dtMs, performance.now());
        busTimedEvents?.tick();
        const nowMs = worldClock.now();
        debugLayer?.sync();
        npcClerk?.walker.tick(modalOpen ? 0 : dtMs);
        if (!modalOpen) {
          walker.tick(dtMs);
          if (pendingClerkReturn) {
            const c = counterStaffStand();
            if (Math.hypot(walker.pos.x - c.x, walker.pos.y - c.y) >= 46) {
              npcClerkToCounter();
            }
          }
          if (petDef) petFollower.tick(dtMs, walker.pos, walker.facing);
          // 主人进了员工区：宠物在员工门外的等待位坐等（进出门禁时各提示一次）
          const waiting = petFollower.waitingAnchor !== null;
          if (waiting !== petWaiting) {
            petWaiting = waiting;
            if (waiting) bubbleAt(petFollower.motion.x, petFollower.motion.y - 40, 'Waiting outside the staff door!', '我在员工通道门外乖乖等你出来哦！', '🐾', 'pet-wait');
          }
        }
        // 59 号 M5：访客（参与者的真实租约走位）由统一 NPC 投影层推进；售票会话只读真实到位状态
        npcLayer.sync(nowMs, modalOpen ? 0 : dtMs);
        busSession.sync();
        // 47 号 §6：真实落脚采样（主角 / 宠物 / 在场的人），只有连续位移才产印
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
        for (const actor of [npcClerk]) {
          if (!actor || !actor.onScreen) continue;
          footprints.track(
            { key: `npc:${actor.id}`, kind: 'human_shoe', x: actor.walker.motion.x, y: actor.walker.motion.y, moving: actor.walker.walking && !actor.seated, attached: actor.seated, surface: 'indoor_tile', visible: onScreen(actor.walker.motion.x, actor.walker.motion.y), gait: 'walk' },
            fpNow,
          );
        }
        const m = runtimeInst.camera.metrics;
        const nextTransform = `translate3d(${Math.round(-runtimeInst.camera.x * m.scale)}px, ${Math.round(-runtimeInst.camera.y * m.scale)}px, 0) scale(${m.scale})`;
        if (nextTransform !== lastWorldTransform) {
          lastWorldTransform = nextTransform;
          worldEl.style.transform = nextTransform;
        }
        renderer.setCameraRect(runtimeInst.getCameraViewRect());
        const curZone = zoneForCamera2D(runtimeInst.camera.x, runtimeInst.camera.y, m, BUS_COMPANY_ZONES, preferredZoneId);
        if (curZone) navInst.setCurrentZone(curZone);
        offInst.update({
          playerLogicalX: (walker.pos.x - runtimeInst.camera.x) * m.scale,
          playerLogicalY: (walker.pos.y - runtimeInst.camera.y) * m.scale,
          stageW: m.stageW,
          stageH: m.stageH,
          isMoving: walker.walking,
          safeInsets: viewportCtrl?.current.safeInsets,
          hudBottom: 48,
        });
        paintPlayer();
        paintActor(npcClerk);
        if (openMenuProp && panelInst.isOpen) panelInst.reposition(projectionFor(openMenuProp));
      });

      runtimeInst.enter();
    },

    unmount(): void {
      // 换了角色或退出登录：岗位状态清空，不把制服和任务带给下一个角色
      const sameCharacter = game.hasProfile && game.s.profile.characterId === mountedCharacterId;
      if (!sameCharacter) busWork.reset();
      // 没经过门户就离开（切角色、会话吊销）：售票员照样下班，换回自己的穿搭；司机的任务留给小镇运行时
      endClerkOnUnmount?.(sameCharacter);
      endClerkOnUnmount = null;
      if (busWork.get().role === 'clerk') busWork.endClerk();
      hudExitOff?.();
      hudExitOff = null;
      activeModal?.close();
      activeModal = null;
      panel?.close();
      panel = null;
      voiceQueue = null;
      viewportCtrl = null;
      debugLayer?.dispose();
      debugLayer = null;
      clearNpcCollision(BUS_COMPANY_MAP_ID);
      runtime?.dispose();
      runtime = null;
      scope?.dispose();
      scope = null;
    },
  };
}
