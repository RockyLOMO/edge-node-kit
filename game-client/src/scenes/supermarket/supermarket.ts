import { registerSceneVenue } from '../../core/service/fourVenuesAdapter';
/**
 * 星光超市（Star Supermarket · #/supermarket — Doc 38 M6a/M6b/M6c + 采纳建议 #1/#4 + 59 号 M5）。
 *
 * - 2400×540 横版双排主厅，左右分区导航、手势纵移，仓库和卫生间经北墙门进入；
 * - 顶部零可点模式/购物车条，只读状态收口至全局顶部中央 SceneStatusSlot（打工那段来自 59 号服务投影，场景只补货单进度）；
 * - 进门默认无推车、保留个人穿着与随身包；提包点推车架提供一键「放进车篮并推车」顺手组合动作；
 * - 真实商品分布于货架与冷柜，结账前校验真实装包容量（现有包 / +1币环保袋 / 领取台 / 退回）；
 * - 购物区「无购物空车出口」路标直达阿阳空车放行通道；仓库门与卫生间门自动让宠物在门外安全等待；
 * - 找阿阳老板入职/离职，穿统一员工制服覆层（不改存档穿搭），畅玩采购帮手 / 补货员（3 档难度+库存守恒）/ 收银员 3 类打工：
 *   59 号起三份打工都在服务运行层上走（core/service/venues/supermarket.ts 的打工会话 + SceneServiceHost）——签发 / 到位 / 就绪 /
 *   交回经内核，工资只认服务端回执，顾客经 requestParticipant 申请，释放按回滚链逆序；进店答复里的 activeTasks 恢复未结的打工任务；
 * - 餐饮休息区（仅吃随身已购食品、免费饮水机、垃圾桶、停车位）与卫生间（如厕冲水、洗手、烘干）全套轻量拟真互动。
 */
import { formatMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import type { Game } from '../../game';
import type { Scene } from '../../ui/shell';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { resolveEffectiveNpcLook } from '../../core/actor/humanLooks';
import { marketVisitorTalk } from '../../core/scene/supermarket/marketVisitorPlan';
import { MARKET_SHELF_CAPACITY, expandClerkCargoSkus } from '../../core/scene/supermarket/marketNpcWork';
import { MARKET_CHECKOUT_WORKSPACE, MARKET_GATE_OPENINGS, MARKET_NPC_STANDS, MARKET_RESTROOM_STALLS, MARKET_STATION_LAYOUT, marketRoomsAt, restroomGenderAt, type MarketRoom } from '../../core/scene/supermarket/marketLayout';
import { PixiDropHitBridge } from '../../ui/scene/interaction/pixiDropHitBridge';
import { MARKET_STAFF, MARKET_STAFF_IDS } from '../../core/scene/actor/npcSchedules';
import { HOME_INDOOR_PROFILE } from '../../core/scene/actor/indoorActorProfile';
import { actorWorldBounds } from '../../ui/scene/actor/worldActorNode';
import { MARKET_AUTO_DOOR_IDS } from '../../core/scene/supermarket/marketDoors';
import { MarketCartPool, MARKET_TOTAL_CARTS } from '../../core/scene/supermarket/marketCartPool';
import {
  canPlayerBorrowShoppingCart, canPlayerPushShoppingCart, canPlayerUseRestockTrolley,
  transferShelfToCart, shelfLine, MAX_CART_ITEMS, MAX_PER_SKU, type ShelfPickup,
} from '../../core/scene/supermarket/marketCartRules';
import { CART_DOCK_IDS, MARKET_RACK_CAPACITY, rackSlotLocalX, stepRackSlotPositions, type CartDockId } from '../../core/scene/supermarket/marketCartSlots';
import {
  CHECKOUT_BELT_ITEM_Y,
  checkoutBeltItemLocalX,
  createCheckoutBeltState,
  startCheckoutBelt,
  stepCheckoutBelt,
  type CheckoutBeltItemSpec,
  type CheckoutBeltState,
} from '../../core/scene/supermarket/checkoutBelt';
import { MARKET_GATE_TEXT } from '../../core/scene/gatePolicy/market';
import { worldClock } from '../../core/scene/clock/worldClock';
import { Rng, makeId } from '../../core/rng';
import { openSewingDrawer } from '../../ui/interaction/sewingDrawer';
import { type MarketShelfItem, type SupermarketItemDef } from '../../core/inventory/shopCatalog';
import {
  BAG_CATALOG,
  buildCheckoutPackingPlan,
  equippedBagsViewOfSave,
  getEquippedBags,
  physicalOfSave,
  resolveSupermarketSku,
  isPortableStackKind,
  resolveFashionMaterial,
  stacksAtPickupCounter,
  type BagDefId,
  type CheckoutPackingPlan,
  type RecipeShoppingList,
} from '../../core/inventory/inventory';
import {
  MARKET_ANCHORS,
  MARKET_CAMERA_BOUNDS,
  marketCameraBoundsFor,
  MARKET_PANORAMA_ZONES,
  MARKET_ZONE_FOCUS_POINTS,
  type MarketZoneId,
  MARKET_SEWING_DRAWER, MARKET_STOCK_IDS,
  MARKET_SKU_SLOTS,
  MARKET_SKU_SLOT_MAP,
  MARKET_STATIONS, MARKET_DIRECTED_GATES,
  MARKET_STATION_MAP,
  MARKET_WORLD_H,
  MARKET_WORLD_W,
  type MarketStationId,
} from '../../core/scene/supermarket/marketCatalog';
import {
  RESTOCK_MAX_HAND_CARRY,
  RESTOCK_MAX_TROLLEY_CARRY,
  computeSupermarketQuote,
  createOrderSession,
  type SupermarketJobType,
  type SupermarketOrderSession, type PricedCartLine,
} from '../../core/scene/supermarket/marketCommerce';
import {
  SUPERMARKET_ENTRY_ARRIVAL,
  consumePortalArrival,
  preparePortalTransition,
} from '../../core/scene/mapRegistry';
import { applyCountedTransfer, type CountedCartLine } from '../../core/scene/interaction/containerTransfer';
import { createDisplayStock, createStockReservation, returnStock, stockRevision, stockShortage, takeStock } from '../../core/interaction/stockTransfer';
import { formatSkuRequestVariants } from '../../core/scene/voice/speechGroups.mjs';
import { economyGateway, isEconomyOnline, type EconomyGatewayResult } from '../../storage/economyGateway';
import { openCheckoutCounter, type CheckoutItem } from '../../activities/supermarket/checkoutCounter';
import { openTransferView } from '../../activities/inventory/transferView';
import { MarketSimulation } from '../../activities/supermarket/marketSimulation';
import { recipeShoppingList, registerRecipeCartSource, renderRecipeShoppingRows } from '../../activities/kitchen/recipeShoppingView';
import { ServiceRegistry } from '../../core/service/serviceRuntime';
import {
  createMarketWorkSession,
  createSupermarketSettlementAdapter,
  marketCustomerLeaseRetryMs,
  marketCustomerParticipantRequest,
  MARKET_WORK_TIMING,
  type MarketEconomySubmit,
  type MarketWorkNotice,
  type MarketWorkTask,
} from '../../core/service/venues/supermarket';
import { renderMarketStationArtSVG, renderMarketSceneSVG, renderMarketSkuGlyph, renderMarketSkuArtSVG, marketSkuLabel } from '../../renderers/supermarket/marketScene';
import type { CharacterProp } from '../../renderers/actor/character';
import { renderParkedCartArt, renderSkuProduct, renderSkuThumbnailSVG } from '../../renderers/fixtures/marketFixtures';
import type { CartProductArt } from '../../renderers/objects/shoppingCart';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, on, svgGroup, svgNode } from '../../ui/dom';
import { setAttrIfChanged } from '../../ui/scene/rendering/sceneRenderer';
import { candyBtn, closeModal, hasOpenModal, motionOn, onModalChange, openModal, showSuccessToast, toast, type ModalHandle } from '../../ui/feedback';
import { LandscapeViewportController } from '../../ui/interaction/landscapeViewport';
import { focusPointCamera2D, zoneForCamera2D } from '../../ui/interaction/sceneCamera';
import { SceneScope } from '../../ui/scope';
import { registerShopVisit } from '../../ui/scene/service/shopVisit';
import { activeOperation, startShopOperation } from '../../ui/scene/service/shopOperation';
import { showWorldBubble } from '../../ui/interaction/worldBubble';
import { bindIndoorControls, indoorGroundTap } from '../../ui/scene/interaction/indoorControls';
import { createItemOutlines } from '../../ui/scene/interaction/itemOutlines';
import { ItemMotionController } from '../../ui/scene/interaction/itemMotionController';
import { createSceneOpacityPulse } from '../../ui/motion/motionTimeline';
import { createVisibleTimedState } from '../../ui/scene/service/serviceEvents';
import { mountMarketForeground, syncMarketFocus } from '../../ui/scene/supermarket/marketForeground';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { OffscreenPlayerIndicator } from '../../ui/scene/navigation/offscreenIndicator';
import { EntityInteractionPanel, type MenuProjection, type ObjectMenuAction, type ObjectMenuConfig } from '../../ui/scene/interaction/objectActionMenu';
import { SceneRuntime, topHudBottom } from '../../ui/scene/sceneRuntime';
import type { SceneEntityRef } from '../../core/scene/contracts';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { SeatSessionController } from '../../core/interaction/seats';
import { buildToiletMenu } from '../../ui/scene/interaction/toiletMenu';
import type { ToiletUse } from '../../core/interaction/toilet';
import { diningSeatMenuActionIds, diningTableTapMode, marketSeatSpecForStation, seatedStationMenuKind, type MarketSeatSpec } from '../../core/scene/supermarket/marketSeats';
import { checkoutShoppingBagFee } from '../../core/inventory/inventory';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { observeObject } from '../../ui/scene/interaction/observeObject';
import { residentQuestActions } from '../../ui/scene/interaction/residentQuestActions';
import { registerSceneStatusSource, type SceneStatus } from '../../ui/scene/sceneStatusSlot';
import { createSceneServiceHost } from '../../ui/scene/service/serviceRuntime';
import { createServiceProjectionBinding, type ServiceProjectionBinding } from '../../ui/scene/service/serviceProjection';
import { worldNpcs } from '../../ui/scene/actor/worldNpcs';
import { registerHudExitInterceptor } from '../../ui/shell';

const MARKET_ACTOR_BOUNDS = actorWorldBounds('human', undefined, HOME_INDOOR_PROFILE);
const MARKET_HEAD_OFFSET = -MARKET_ACTOR_BOUNDS.offsetY + 6;
const MARKET_TAP_TARGET = '[data-market-sku],[data-market-station],[data-market-door]';
const MARKET_ACTOR_TARGET = '[data-npc-id],[data-entity="pet"],[data-entity="player"]';
const { manager } = MARKET_STAFF;
const managerPost = MARKET_NPC_STANDS[manager.post];

export function supermarketScene(game: Game): Scene {
  const scope = new SceneScope();
  const root = h('div', { class: 'market-scene-root', 'data-market-scene': 'v5-2d', 'data-market-room': 'main' });
  const stageHost = h('div', { class: 'room-stage live-stage' });
  const canvasWrap = h('div', { class: 'room-canvas-wrap live-canvas-wrap' });
  const bubbleLayer = h('div', { class: 'room-bubble-layer', 'aria-hidden': 'false' });
  canvasWrap.append(bubbleLayer);
  stageHost.append(canvasWrap);

  const arrival = consumePortalArrival(game.s.profile.characterId, 'supermarket') ?? SUPERMARKET_ENTRY_ARRIVAL;
  const runtime = new SceneRuntime({
    sceneId: 'supermarket',
    sessionId: makeId('market-2d'),
    scope,
    cameraBounds: MARKET_CAMERA_BOUNDS,
    initialCamX: Math.max(0, arrival.point.x - 240),
    initialCamY: 0,
  });
  const voiceQueue = new SceneVoiceQueue(game, scope);
  const objectMenu = new EntityInteractionPanel(scope);
  const itemMotion = new ItemMotionController(scope, runtime.inFlight, runtime);
  let marketInteraction: InteractionLifecycle;
  let seatSession: SeatSessionController | null = null;
  let activeStationToken: number | null = null;
  const releaseStationToken = (): void => {
    if (activeStationToken !== null) {
      runtime.occupancy.releaseToken(activeStationToken);
      activeStationToken = null;
    }
  };

  let preferredZoneId: string | null = 'entrance';
  let viewedRoom: MarketRoom | null = null;
  // Main-floor gestures never expose the interior behind its north wall.
  const publicMinY = 0;
  const focusPublicCamera = (x: number, y: number, instant = !motionOn()) => {
    const target = focusPointCamera2D(x, y, runtime.camera.metrics);
    runtime.setCameraTarget2D(target.x, Math.max(publicMinY, target.y), instant);
  };
  const zoneNav = new SceneZoneNavigation({
    scope,
    zones: MARKET_PANORAMA_ZONES,
    mode: 'linear',
    initialZoneId: 'entrance',
    showQuickIndex: false,
    ariaLabel: 'Supermarket areas / 超市分区导航',
    onNavigate: (z) => {
      cancelPointer();
      closeOverlays();
      game.audio.click();
      preferredZoneId = z.id;
      // 镜头去了别处：之前点过的那一下不能再算双击
      sim.clearGroundTaps();
      const anchor = MARKET_ZONE_FOCUS_POINTS[z.id as MarketZoneId][0];
      focusPublicCamera(anchor.x, anchor.y);
    },
    onCancelNavSpeech: () => voiceQueue.clearPending(),
    onSpeakZone: (z) => voiceQueue.speakNoun(z.en, z.zh),
  });
  const offscreenPlayer = new OffscreenPlayerIndicator({
    scope,
    focusLabel: 'Show my character / 查看我的位置',
    onFindPlayer: () => {
      cancelPointer();
      closeOverlays();
      if (viewedRoom) return;
      const point = sim.getPlayerPose();
      focusPublicCamera(point.x, point.y);
    },
  });
  objectMenu.onLayoutChange((layout) => {
    zoneNav.setOccludedSides(layout ? layout.occludedSides : null);
  });

  // ── 核心状态（进门无车、保留随身包与穿搭，5 辆购物车守恒池） ──
  let role: 'customer' | 'employee' = 'customer';
  const cartPool = new MarketCartPool(MARKET_TOTAL_CARTS);
  let hasCart = false;
  let cartParked = false;
  type CartPickup = { phase: 'requesting' | 'rolling'; itemKey: string };
  let cartPickup: CartPickup | undefined;
  let trolleyAway = false;
  scope.own(worldNpcs.bindMarketTrolleyAvailability(() => !session.usingTrolley()));
  let personalBagInCart = false;
  let lockerBagCount = 0;
  let exitPermit: 'none' | 'paid' | 'empty_pass' = 'none';
  let checkoutLocked = false;
  let doorOpenId: 'entrance_door' | 'exit_door' | null = null;
  let scannerActive = false;
  let hasEmptyCup = false;
  let diningFoodIcon: string | undefined;

  // 购物车、货架库存、打工任务状态
  let cart = new Map<string, CountedCartLine>();
  let customerSession: SupermarketOrderSession | null = null;
  const displayStock = createDisplayStock(MARKET_STOCK_IDS, MARKET_SHELF_CAPACITY, 20);
  const { shelfStocks, warehouseStocks } = displayStock;
  const reservedOrderStock = createStockReservation(displayStock, MARKET_SHELF_CAPACITY);
  const recipeBoard = h('div', { class: 'market-recipe-board', hidden: true });
  let cartRecipe: RecipeShoppingList | null = null;
  let recipeSheet: ModalHandle | null = null;
  let recipeSheetBody: HTMLElement | null = null;
  let recipeSheetKey = '';
  const openStationIds = new Set<string>();

  // ── 59 号 M5：三个岗位的打工都在服务运行层上（签发 / 到位 / 就绪 / 交回 / 取消 / 进店恢复） ──
  // 场景不再有自己的工单状态机：岗位 = 会话手上那张工单的岗位；货单 / 清单 / 进度在会话的 MarketWorkTask 里
  let lastGatewayResult: EconomyGatewayResult | null = null;
  /** 经济命令一律经 economyGateway（先 flush、读云端版本、7.5 秒超时、回填投影都在网关里）；接入账号后即使离线也不本地发薪 */
  const submitMarketWork: MarketEconomySubmit = async (command, opts) => {
    lastGatewayResult = null;
    const res = await economyGateway.submit(game, command, { commandId: opts.commandId, operationId: opts.operationId ?? null });
    lastGatewayResult = res;
    return res.ok ? { ok: true, detail: res.detail, serverRevision: res.projection.serverRevision } : res;
  };
  const adapter = createSupermarketSettlementAdapter({ submit: submitMarketWork });
  const registry = new ServiceRegistry('production');
  registerSceneVenue(registry, 'supermarket', adapter);
  const host = createSceneServiceHost({ venueId: 'supermarket', scope, registry, actorId: game.s.profile.characterId });
  // 宿主由场景现有的那一个循环驱动（SceneRuntime.onTick），不另开 rAF：可见时钟按 dt、墙钟按真实流逝、过期清扫
  runtime.onTick((dtMs) => host.tick(dtMs, performance.now()));
  const waterCue = createVisibleTimedState<true>(scope, host.visibleClock, () => draw());
  const sanitizerCue = createVisibleTimedState<true>(scope, host.visibleClock, () => draw());
  const restroomCue = createVisibleTimedState<'toilet' | 'sink' | 'dryer'>(scope, host.visibleClock, () => draw());
  let toiletUse: ToiletUse | undefined;
  let restroomActiveStationId: string | null = null;
  // 工作会话在 sim 之后才创建，而 MarketSimulation 构造函数会同步调 gateProvider.hasRestockTrolley → activeJob。
  // 经提前声明的 sessionHandle 读取，会话挂上之前按 null/无载具处理，避免闭包提前求值踩 TDZ。
  let sessionHandle: ReturnType<typeof createMarketWorkSession> | null = null;
  const activeJob = (): SupermarketJobType | null => sessionHandle?.task?.job ?? null;

  let canvas: SVGSVGElement | null = null;
  let drawOffs: Array<() => void> = [];
  let openMenuBuilder: (() => ObjectMenuConfig | null) | null = null;
  const skuQtyDraft = new Map<string, number>();
  let transferEffectToken = 0;
  const cartTransfers = new Map<string, { qty: number; token: number }>();
  const productArt = new Map<string, CartProductArt>();
  let cartProducts: readonly CartProductArt[] = [];
  let cartProductsKey = '';
  let lastAddedCartKey: string | undefined;
  const projectCartProducts = () => {
    const ready = Array.from(cart).flatMap(([key, line]) => {
      const qty = line.qty - (cartTransfers.get(key)?.qty ?? 0);
      if (qty <= 0) return [];
      let item = productArt.get(key);
      if (!item) {
        item = { skuId: line.sku, artwork: renderSkuProduct(line.sku, line.icon) };
        productArt.set(key, item);
      }
      return [{ key, qty, item }];
    });
    const focused = ready.find(entry => entry.key === lastAddedCartKey);
    const firstOfEach = ready.filter(entry => entry !== focused).slice(focused ? -5 : -6);
    if (focused) firstOfEach.push(focused);
    const rear: CartProductArt[] = [];
    for (const entry of firstOfEach) {
      for (let i = 1; i < entry.qty && rear.length + firstOfEach.length < 6; i += 1) rear.push(entry.item);
    }
    const display = [...rear, ...firstOfEach.map(entry => entry.item)];
    const key = display.map(item => item.skuId).join('|');
    if (key !== cartProductsKey) {
      cartProductsKey = key;
      cartProducts = display;
    }
    return cartProducts;
  };
  let indoorControls: ReturnType<typeof bindIndoorControls> | undefined;
  let foreground: ReturnType<typeof mountMarketForeground> | undefined;
  const fixturePress = createItemOutlines(runtime, 'data-market-pressed');
  let replacingFixtureNodes = false;
  const clearPressedTarget = () => {
    if (!replacingFixtureNodes) fixturePress.clear();
  };
  const pressFixture = (owner: SVGGraphicsElement, rebind = false) => {
    const id = owner.dataset.marketSku ?? owner.dataset.marketStation;
    if (!id) return;
    const station = owner.dataset.marketStation && MARKET_STATION_MAP.get(owner.dataset.marketStation as MarketStationId);
    fixturePress.show({ owner, id, instances: station ? sim.stationGeometryIds(station) : [] }, rebind);
  };
  const rebindPressedFixture = () => {
    const owner = fixturePress.activeOwner();
    if (!owner || owner.isConnected) return;
    const replacement = owner.dataset.marketSku
      ? skuNodes.get(owner.dataset.marketSku)?.node
      : owner.dataset.marketStation ? stationArtNodes.get(owner.dataset.marketStation)?.parentNode : null;
    if (replacement instanceof SVGGraphicsElement) pressFixture(replacement, true);
    else fixturePress.clear();
  };
  const navClearance = { top: 0, bottom: 0 };
  const measureNavClearance = () => {
    navClearance.top = 0;
    navClearance.bottom = 0;
    zoneNav.el.querySelectorAll<HTMLElement>('[data-zone-nav-dir]').forEach(button => {
      const side = button.dataset.zoneNavDir?.startsWith('up') ? 'top' : 'bottom';
      navClearance[side] = Math.max(navClearance[side], button.offsetHeight + 8);
    });
  };
  const cancelPointer = () => indoorControls?.cancel();
  let viewport: LandscapeViewportController | null = null;
  const rng = new Rng(makeId('sm2d'));

  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);

  const totalCartCount = (): number => {
    let n = 0;
    for (const l of cart.values()) n += l.qty;
    return n;
  };

  // ── 顶部只读状态槽：打工那段读 59 号服务投影（岗位 / 阶段 / 票号由内核状态投影而来），场景只补货单进度；顾客那段照旧 ──
  const projection: ServiceProjectionBinding = createServiceProjectionBinding(host, { panel: objectMenu });
  const statusListeners = new Set<() => void>();
  const getCurrentSceneStatus = (): SceneStatus => {
    if (role === 'employee') {
      const base = projection.status();
      // 入职了还没接单：投影里没有工单，显示当班中
      if (!base) return { icon: '🧑‍💼', en: 'Employee · On Duty', zh: '员工·当班中' };
      // 内核的步骤进度数的是命令步骤（接单 / 交回），货单拿了几件、货架补了几件是超市自己的领域进度，由场景补上
      const progress = session.progress();
      return progress && progress.total > 0 ? { ...base, progress } : base;
    }
    const cnt = totalCartCount();
    if (exitPermit === 'paid') return { icon: '✅', en: 'Paid · Exit Open', zh: '已结账·可离场' };
    if (exitPermit === 'empty_pass') return { icon: '🚪', en: 'No-Purchase Exit', zh: '空车放行' };
    return hasCart
      ? { icon: '🛒', en: `Customer · Cart (${cnt})`, zh: `顾客·购物车(${cnt})` }
      : { icon: '🛒', en: 'Customer · Entrance', zh: '顾客·入口未借车' };
  };
  // 投影绑定自己也向状态槽登记了一个源（槽只认最后登记的那个）：场景的源在它之后登记，顾客 / 打工两种状态从同一个源出；
  // 投影变化时它那边触发的重画读到的也是这里的 getStatus
  scope.own(
    registerSceneStatusSource({
      getStatus: () => getCurrentSceneStatus(),
      subscribe: (fn) => {
        statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      },
    }),
  );
  const syncStatusSlot = () => {
    for (const fn of [...statusListeners]) fn();
  };

  const currentPlayerProp = (): CharacterProp => {
    if (cartPickup?.phase === 'rolling') return 'cart';
    const job = role === 'employee' ? activeJob() : null;
    // 59 号 / 57 号 C13：推车 / 补货车时的步态约束与组合身位由 MarketSimulation 每帧按 gateProvider 自己对齐（syncCartConstraint），
    // 场景只翻自己的 hasCart / cartParked / 手推车状态，不再在这里喊 sim
    if (role === 'employee') {
      // 图2：员工上班期间一律不推顾客购物车（也不因搬运计数显示购物车模型）
      if (job === 'shopping_assistant') return 'basket';
      if (job === 'stock_clerk') {
        if (session.usingTrolley()) return 'trolley';
        return session.carriedTotal() > 0 ? 'box' : 'none';
      }
      return 'none';
    }
    return canPlayerPushShoppingCart(role, hasCart, cartParked) ? 'cart' : 'none';
  };

  const showBubbleAt = (
    wx: number,
    wy: number,
    en: string,
    zh: string,
    icon?: string,
    tag?: string,
    extra?: { align?: 'left' | 'center'; iconSvg?: string },
  ) => {
    const pt = runtime.worldToLogicalPx(wx, wy);
    const { stageW, stageH } = runtime.camera.metrics;
    showWorldBubble(bubbleLayer, {
      xPct: Math.max(10, Math.min(90, (pt.x / stageW) * 100)),
      yPct: Math.max(12, Math.min(86, (pt.y / stageH) * 100)),
      en,
      zh,
      ...(icon ? { icon } : {}),
      ...(extra?.iconSvg ? { iconSvg: extra.iconSvg } : {}),
      ...(extra?.align ? { align: extra.align } : {}),
      languageMode: game.s.settings.languageMode,
      tag,
    });
  };

  const inspectSku = (skuId: string) => {
    const slot = MARKET_SKU_SLOT_MAP.get(skuId);
    if (!slot) return;
    const [request] = formatSkuRequestVariants(skuId, 1);
    const line = voiceQueue.inspect({ ...slot.item, line: { en: request.en, zh: `我想要一份${slot.item.zh}。` } });
    showBubbleAt(slot.x, slot.y - 36, line.en, line.zh, slot.item.icon, 'inspect');
  };

  const closeOverlays = () => {
    openMenuBuilder = null;
    objectMenu.close(false);
  };

  // ── 打烊后老板已回家：没结账的商品放回货架，空手离场（不扣钱、不带走商品） ──
  const returnUnpaidAfterClosing = (): boolean => {
    if (sim.isOpen() || sim.npcInMarket(manager.id) || totalCartCount() === 0 || exitPermit === 'paid') return false;
    for (const line of cart.values()) {
      if (isPortableStackKind(line.kind)) returnStock(shelfStocks, warehouseStocks, line.sku, line.qty, MARKET_SHELF_CAPACITY);
    }
    cart = new Map();
    exitPermit = 'empty_pass';
    toast('已打烊：未结账的商品已放回货架，可以空手离开超市～', 'info', 3600);
    syncStatusSlot();
    draw();
    return true;
  };

  // ── 店里的人：职员与顾客都是会话级居民时间线的投影，点击走统一的走近 / 问候 ──
  const onNpcTap = (id: string): void => {
    cancelCartPickup();
    seatSession?.standUp();
    const view = sim.npcView(id);
    if (!view) return;
    if (id === manager.id) return talkToLeo();
    cancelPointer();
    closeOverlays();
    releaseStationToken();
    runtime.actions.cancelActor('player', 'cancel');
    // 走近这位居民，再根据此刻的购物路线或工作状态打招呼。
    const line = game.content.npcs.get(id)?.hello[0];
    sim.approachNpc(id, {
      walkTo: (target, onArrive, onCancel) => sim.walkPlayerTo(target, { onArrive, onCancel }),
      onArrive: (live) => {
        if (live.kind === 'resident') void game.emit({ type: 'talk', npc: id });
        const activity = live.placement.kind === 'act' ? live.placement.leg : null;
        if (worldNpcs.marketRouteOf(id)) {
          const visitor = marketVisitorTalk(live.activity, activity?.kind === 'act' ? activity.at.anchorId : undefined);
          showBubbleAt(live.x, live.y - MARKET_HEAD_OFFSET, visitor.en, visitor.zh, '💬', 'npc-talk');
        } else if (MARKET_STAFF_IDS.includes(id)) {
          showBubbleAt(live.x, live.y - MARKET_HEAD_OFFSET, 'Take your time! Shout if you need a hand.', '慢慢逛，需要帮忙叫我一声哦！', '😊', 'staff');
        } else if (line) {
          game.speakPrompt(line);
          showBubbleAt(live.x, live.y - MARKET_HEAD_OFFSET, line, `${live.nameZh}：${game.content.npcs.get(id)?.lines[0] ?? ''}`, '💬', 'npc-talk');
        } else {
          showBubbleAt(live.x, live.y - MARKET_HEAD_OFFSET, 'Hi! Just doing a little shopping.', `${live.nameZh}：来买点东西～`, '👋', 'npc-talk');
        }
      },
    });
  };
  let waitLeoAtPost = false;
  let leoApproachActive = false;
  let leoRequest = 0;
  const talkToLeo = (): void => {
    waitLeoAtPost = false;
    releaseStationToken();
    if (!sim.npcInMarket(manager.id)) {
      game.audio.gentle();
      showBubbleAt(managerPost.x, managerPost.y - MARKET_HEAD_OFFSET, `Leo has gone home. The market opens at ${formatMinuteOfDay(worldClock.settings.hours.supermarket.openMinute)}!`, `阿阳老板已经回家啦，超市 ${formatMinuteOfDay(worldClock.settings.hours.supermarket.openMinute)} 开门～`, '🏠', manager.tag);
      return;
    }
    // 召回在玩家接近阶段就占住岗位，避免阿阳先到了又被班表带走。
    const request = ++leoRequest;
    leoApproachActive = true;
    sim.summonStaffToPost(manager.id, manager.post);
    marketInteraction.run({
      actorId: 'player',
      target: { sceneId: 'supermarket', kind: 'actor', id: manager.id },
      actionId: 'talk_leo',
      reachTolerance: 6,
      stand: MARKET_ANCHORS.customerQueue,
      faceX: managerPost.x,
      isCurrent: () => runtime.lifecycle === 'active' && sim.npcInMarket(manager.id),
      perform: () => {
        // 阿阳还在走回收银台：等他真的到位再开菜单，不在他没到岗时就开始服务
        if (sim.staffAtPost(manager.id, manager.post)) openLeoMenu();
        else waitLeoAtPost = true;
        return true;
      },
      onSettled: ({ status }) => {
        if (request !== leoRequest) return;
        leoApproachActive = false;
        if (status !== 'committed') sim.cancelStaffSummon(manager.id);
      },
    });
  };

  const sim = new MarketSimulation({
    runtime,
    content: game.content,
    resolveResidentLook: (id, nowMs) => resolveEffectiveNpcLook(game.content, id, game.hasProfile ? game.s : null, nowMs),
    cb: {
      onFrame: () => {
        const away = session.usingTrolley() || worldNpcs.marketTrolleyInUse();
        if (away !== trolleyAway) draw();
        repositionObjectMenu();
        syncNavAndIndicator();
      },
      onUnreachable: (pt) => {
        game.audio.gentle();
        showBubbleAt(pt.x, pt.y - 48, "I can't reach that spot.", '那里过不去哦，绕开货架试试吧～', '🚧', 'unreach');
      },
      onGateBlocked: (res) => {
        game.audio.gentle();
        const p = sim.getPlayerPose();
        showBubbleAt(
          p.x,
          p.y - MARKET_HEAD_OFFSET,
          res.messageEn ?? 'Please follow the supermarket signs!',
          res.messageZh ?? '请按超市指引通行哦！',
          '🚧',
          'gate',
        );
        // The catalog maps these prompts to existing local recorded clips.
        if (res.code === 'RETURN_TROLLEY') game.speakActionSpeech('shop-gates-return-trolley');
        else if (res.messageEn) game.speakPrompt(res.messageEn);
      },
      onPetWaitingAtDoor: (where) => {
        const p = sim.getPetPose();
        showBubbleAt(
          p.x,
          p.y - 44,
          where === 'warehouse' ? 'My pet is waiting outside the stock room.' : where === 'restroom' ? 'My pet is waiting outside the restroom.' : 'My pet is waiting by the staff door.',
          where === 'warehouse' ? '我的小伙伴在仓库门外等。' : where === 'restroom' ? '我的小伙伴在卫生间门外等。' : '我的小伙伴在员工门边等。',
          '🐾',
          'pet-wait',
        );
      },
      onWorkCustomerArrived: () => {
        // 顾客真的走到了排队位：工单 issued → active（59 号 `5.1 arrived 行；之前拿齐的货这时才就绪）
        session.confirmArrival();
        const wc = sim.getWorkCustomer();
        if (wc) {
          game.audio.sparkle();
          showBubbleAt(wc.x, wc.y - MARKET_HEAD_OFFSET, `Hi! I'm ready at checkout!`, `${wc.labelZh}到收银台排队啦！`, '💬', 'work-cust');
        }
        syncStatusSlot();
        draw();
      },
      onWorkCustomerExited: () => {
        draw();
      },
      onWorkCustomerLost: () => {
        if (session.task?.order) requestWorkCustomer(session.task, 0);
      },
      onStaffAtPost: (id, post) => {
        if (id !== manager.id || post !== manager.post || !waitLeoAtPost) return;
        waitLeoAtPost = false;
        openLeoMenu();
      },
      onStaffUnavailable: (id) => {
        if (id !== manager.id || !waitLeoAtPost) return;
        waitLeoAtPost = false;
        toast('阿阳还没到收银台，等他回来后再试。', 'info');
      },
      onStaffComing: (id) => {
        const view = sim.npcView(id);
        if (view) showBubbleAt(view.x, view.y - MARKET_HEAD_OFFSET, 'On my way!', '正在过来！', '👣', 'staff-coming');
      },
      onLeaseRejected: (id) => {
        if (session.task?.order?.npcId === id && session.stage() === 'issued') {
          const retryTask = session.task;
          host.visibleClock.scheduleAfter(1000, () => {
            if (session.task === retryTask && session.stage() === 'issued') requestWorkCustomer(retryTask, 0);
          });
          return;
        }
        game.audio.gentle();
        showBubbleAt(managerPost.x, managerPost.y - MARKET_HEAD_OFFSET, "I'll be right back at the checkout!", '我马上回收银台，请稍等一下哦～', '🏃', id);
      },
      onOpenStateChanged: (open) => {
        syncStatusSlot();
        if (!open && root.isConnected) toast('超市打烊啦：手上的结账可以做完，出口照常开放～', 'info', 4200);
        draw();
      },
    },
    gateProvider: {
      role: () => role,
      // hasCart 是「这位顾客借了车」：出口放行规则（gateContext）也看它，车停在餐饮停车位时仍然是借了车的状态
      hasCart: () => hasCart,
      // 图2：员工（所有岗位）一律不能推顾客购物车；顾客车停在餐饮停车位时也不推
      pushingCart: () => canPlayerPushShoppingCart(role, hasCart, cartParked),
      // 57 号 C13：补货员推出仓库的补货手推车——和购物车同一套（固定双手、组合身位），且限补货理货员岗位
      hasRestockTrolley: () => canPlayerUseRestockTrolley({ role, job: activeJob() }).ok && Boolean(sessionHandle?.usingTrolley()),
      hasValidExitPermit: () => exitPermit !== 'none' || role === 'employee',
      hasUnpaidItems: () => totalCartCount() > 0 && exitPermit !== 'paid',
    },
    arrival: { point: arrival.point, petPoint: arrival.petPoint, facing: arrival.facing },
    playerArt: { look: { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit }, equippedBags: equippedBagsViewOfSave(game.s) },
    pet: game.content.petDef(game.s.pet.kind) ? { kind: game.s.pet.kind, accessory: game.s.pet.accessory, color: game.s.pet.color } : null,
    onNpcTap,
    keepStaffAtPost: (id) => id === manager.id && (leoApproachActive || waitLeoAtPost || checkoutLocked || objectMenu.targetId === 'checkout_counter'),
  });

  // 76 号单轨：小物品持握预览走 GPU drag-preview，购物车篮投放走 SpatialHitResolver 纯数学查询（废除每帧 elementsFromPoint）
  const pixiDropBridge = new PixiDropHitBridge(() => sim.getRenderer().getPixiWorld());
  pixiDropBridge.bindItemMotion(itemMotion);
  scope.own(() => pixiDropBridge.dispose());

  // 57 号 H-07：超市全部站点、SKU 挑选、阿阳接洽、门户统一切入公共交互生命周期
  marketInteraction = new InteractionLifecycle({
    actions: runtime.actions,
    occupancy: runtime.occupancy,
    walk: (req) => {
      if (!req.stand) return 'unreachable';
      const status = sim.walkPlayerTo(req.stand, {
        arrivalFacing: 'look_at',
        faceX: req.faceX ?? req.stand.x,
        reachTolerance: req.reachTolerance,
        fixedStand: req.reachTolerance === 6,
        onArrive: req.onArrive,
        onCancel: req.onCancel,
        onUnreachable: req.onUnreachable,
      });
      if (status === 'unreachable') {
        game.audio.gentle();
        toast('那里过不去，换个位置再试试吧～', 'gentle');
      }
      return status;
    },
    voice: voiceQueue.interactionPort(),
  });

  // ── 图3：超市全部凳子（入口长椅 / 餐桌椅 / 员工休息座 / 4 个马桶）共用公共 SeatSessionController ──
  seatSession = new SeatSessionController({
    actorId: 'player',
    interaction: marketInteraction,
    occupancy: runtime.occupancy,
    geometry: runtime.geometry.registry,
    mapId: 'supermarket',
    grid: () => sim.entityNavGrid.gridFor(sim.getPlayerPose()),
    isCurrent: () => runtime.lifecycle === 'active',
    actor: {
      get pos() { return sim.getPlayerPose(); },
      applySeated: (s) => { sim.applyPlayerSeated(s); draw(); },
      applyStanding: (exit, facing) => { sim.releasePlayerSeat(exit, facing); draw(); },
    },
    onChange: (active) => {
      if (!active) toiletUse = undefined;
      foreground?.updateSeat(active?.spec.stationId);
      draw();
      syncStatusSlot();
      if (active?.spec.bubble) {
        showBubbleAt(
          active.seatPoint.x,
          active.seatPoint.y - MARKET_HEAD_OFFSET - 20,
          active.spec.bubble.en,
          active.spec.bubble.zh,
          active.spec.bubble.icon,
          'seat',
        );
      }
    },
    onBusy: () => {
      game.audio.gentle();
      showBubbleAt(sim.getPlayerPose().x, sim.getPlayerPose().y - MARKET_HEAD_OFFSET, 'No free seat right now.', '座位都坐满啦，稍等一会儿再来吧～', '💬', 'seat-busy');
    },
    onRejected: (spec, messageEn) => {
      if (!messageEn) return;
      game.audio.gentle();
      showBubbleAt(sim.getPlayerPose().x, sim.getPlayerPose().y - MARKET_HEAD_OFFSET, messageEn, `暂时坐不了${spec.noun.zh}，换一个试试吧～`, '💬', 'seat-rej');
    },
  });
  // 点地走路、走向设施 / 门洞、外部改姿态时自动先从座位起身，绝不带锁走路
  sim.setExternalWalkStandUpHandler(() => { seatSession?.standUp(); });
  scope.own(() => {
    seatSession?.dispose();
    seatSession = null;
    sim.setExternalWalkStandUpHandler(null);
  });

  const playerGender = (): 'men' | 'women' => (game.s.profile.appearance?.bodyType === 'boy' ? 'men' : 'women');
  const restroomHalfAllowed = (stationId: MarketStationId): boolean => {
    const station = MARKET_STATION_MAP.get(stationId);
    const half = station && restroomGenderAt(station);
    if (!half || half === playerGender()) return true;
    const text = half === 'men' ? MARKET_GATE_TEXT.restroomMenOnly : MARKET_GATE_TEXT.restroomWomenOnly;
    game.audio.gentle();
    const p = sim.getPlayerPose();
    showBubbleAt(p.x, p.y - MARKET_HEAD_OFFSET, text.messageEn, text.messageZh, '🚻', 'restroom-gender');
    game.speakPrompt(text.messageEn);
    return false;
  };

  const trySitInMarketSeat = (spec: MarketSeatSpec, bubbleOverride?: { en: string; zh: string; icon?: string }, action?: { id: string; onSeated(): void }): void => {
    if (!restroomHalfAllowed(spec.stationId)) return;
    if (canPlayerPushShoppingCart(role, hasCart, cartParked)) {
      game.audio.gentle();
      const p = sim.getPlayerPose();
      showBubbleAt(p.x, p.y - MARKET_HEAD_OFFSET, 'Park or return your cart first!', '先把购物车停到停车位或归还，再坐下休息吧～', '🛒', 'seat-cart');
      return;
    }
    if (session.usingTrolley()) {
      game.audio.gentle();
      toast('先把补货手推车停好再坐下休息哦～', 'gentle');
      return;
    }
    openMenuBuilder = null;
    objectMenu.close(false);
    seatSession?.sit(bubbleOverride ? { ...spec, bubble: bubbleOverride } : spec, action);
  };

  const openToiletMenu = (stationId: MarketStationId, seatSpec: MarketSeatSpec): void => {
    const st = MARKET_STATION_MAP.get(stationId)!;
    const listen = () => voiceQueue.speakNoun(st.en, st.zh);
    openMenu(() => buildToiletMenu({
      targetId: `station:${stationId}`, x: st.x, y: st.y,
      languageMode: game.s.settings.languageMode, audio: game.audio,
      seated: seatSession?.active?.spec.stationId === stationId, activity: toiletUse, listen,
      speak: (group, icon) => {
        const line = voiceQueue.speakActionGroup(group);
        const p = sim.getPlayerPose();
        if (line) showBubbleAt(p.x, p.y - MARKET_HEAD_OFFSET - 12, line.en, line.zh, icon, 'toilet');
      },
      sit: (use, done, id) => {
        const onSeated = () => { toiletUse = use; done(); draw(); };
        if (seatSession?.active?.spec.stationId === stationId) onSeated();
        else trySitInMarketSeat(seatSpec, undefined, { id, onSeated });
      },
      flush: duration => {
        toiletUse = undefined;
        restroomActiveStationId = stationId;
        restroomCue.activate('toilet', duration);
        draw();
      },
      stand: () => { seatSession?.standUp(); },
    }));
  };

  // ── 59 号 M5：打工会话——签发 / 到位 / 就绪 / 交回 / 取消 / 进店恢复都在运行层上，场景只把它的事演出来 ──
  /**
   * 工单顾客进场（59 号 `4.1）：按统一入口申请参与者（种类 / 岗位 / 资格策略 / 过期记在租约上），把参与者句柄交给
   * MarketSimulation 接管走位——一个分配入口，sim 不再开第二笔租约。借不到人（被别的业务借走 / 走不到 / 已到期）只提示，不复制同一位居民。
   */
  /**
   * 借不到就再借：这位居民还走在上一单的离场路上时（还车 → 出口）租约没结束，申请是 BUSY（见 marketCustomerLeaseRetryMs）；
   * 稍后在宿主的可见时钟上再借（页面隐藏即冻结）。等待期间换岗 / 取消 / 离店了（这张不再是手上这张）就不再借。
   */
  const requestWorkCustomer = (task: MarketWorkTask, attempts = 0): void => {
    const order = task.order;
    if (!order || session.task !== task) return;
    const res = worldNpcs.requestParticipant(marketCustomerParticipantRequest(task, host.venue, worldClock.now()));
    if (!res.ok) {
      const retryMs = marketCustomerLeaseRetryMs(res.code, attempts + 1);
      if (retryMs !== null) {
        host.visibleClock.scheduleAfter(retryMs, () => requestWorkCustomer(task, attempts + 1));
        return;
      }
      game.audio.gentle();
      showBubbleAt(MARKET_ANCHORS.customerQueue.x, MARKET_ANCHORS.customerQueue.y - 60, 'Your customer cannot come right now.', `${order.customerZh}现在过不来，可以换一个岗位哦～`, '😢', 'work-cust');
      return;
    }
    sim.spawnWorkCustomer(res.handle, order.customerEn, order.customerZh);
  };
  const jobLabelZh = (job: SupermarketJobType): string => (job === 'shopping_assistant' ? '采购帮手' : job === 'stock_clerk' ? '补货理货员' : '收银员');
  const repeatAssistantOrder = (task: MarketWorkTask): void => {
    if (!task.order || session.task?.taskId !== task.taskId) return;
    const lines = session.missingPicks().filter(line => line.have < line.need);
    const point = sim.npcView(manager.id) ?? managerPost;
    showBubbleAt(point.x, point.y - MARKET_HEAD_OFFSET,
      lines.length ? lines.map(line => `${line.en} ×${line.need - line.have}`).join(' · ') : 'The basket is ready.',
      lines.length ? lines.map(line => `${line.zh} ×${line.need - line.have}`).join('、') : '采购篮已备齐。',
      '🧺', 'assistant-order');
    voiceQueue.speakSequence(task.order.spokenLines.length ? task.order.spokenLines : ['Can you help me find these items?']);
  };

  const onWorkNotice = (notice: MarketWorkNotice): void => {
    switch (notice.type) {
      case 'issued': {
        const { task } = notice;
        if (task.order && task.job === 'cashier') {
          sim.walkPlayerTo(MARKET_ANCHORS.cashierStand, { arrivalFacing: 'fixed', fixedFacing: 'down', fixedStand: true });
          toast(`💳 收银员就位！等待 ${task.order.customerZh} 走来结账并算好找零哦！`, 'info', 3800);
          game.speakPrompt('Welcome to checkout! Ready to scan!');
        } else if (task.order) {
          toast(`🛒 采购帮手任务：帮 ${task.order.customerZh} 拿 ${task.order.items.map((x) => `${x.item.zh}×${x.qty}`).join('、')}！`, 'info', 4000);
          repeatAssistantOrder(task);
        } else if (task.restock) {
          toast(
            `📦 ${task.restock.tierLabelZh}：到收银区北墙的员工仓库取货，补齐 ${task.restock.lines.map((l) => `${l.zh}(${l.currentShelf}→${l.targetShelf})`).join('、')}！`,
            'info',
            4500,
          );
          game.speakPrompt('Please restock the shelves from the stock room!');
        }
        // 状态槽那一档是投影先变的（宿主签发工单时手上这张还没接上）：货单 / 清单的领域进度（0/N）这时才补得上，要让槽重读一次
        syncStatusSlot();
        // 接单 / 换岗后手里的道具（采购帮手的篮子、补货员的纸箱 / 推车）随岗位变：外观只在 draw 里交给 sim.setPlayerLook，这里不画就还是旧道具
        draw();
        break;
      }
      case 'issueFailed': {
        game.audio.gentle();
        const { failure } = notice;
        if (failure.kind === 'local' && failure.code === 'HOST_CLOSED') toast('这位角色的会话已经结束了，请重新进店打工～', 'info');
        else if (failure.kind === 'local' && !sim.isOpen()) toast('超市打烊啦，明天再来打工吧～', 'info');
        else toast(failure.messageZh || '现在不能接这单，请稍后再试。', 'info', 3200);
        break;
      }
      case 'adopted': {
        // 重新进店 / 重连：服务端说这位角色还有一单没交回——穿上制服接着做（内容已丢的那张只能放弃）；员工不推购物车
        releasePlayerCart(false);
        seatSession?.standUp();
        role = 'employee';
        if (notice.task.contentLost) {
          toast(`📋 上次有一单${jobLabelZh(notice.task.job)}任务还没交回，货单内容没有保存下来：可以找阿阳老板放弃这单，或换一个岗位～`, 'info', 5000);
        } else {
          toast(`🔁 接着上次的${jobLabelZh(notice.task.job)}任务继续！`, 'info', 3600);
        }
        syncStatusSlot();
        draw();
        break;
      }
      case 'settled': {
        reservedOrderStock.commit(notice.task.taskId);
        game.audio.fanfare();
        const { task } = notice;
        const summary = task.order ? (task.job === 'cashier' ? `${task.order.customerZh} 结账完成！` : `完成 ${task.order.customerZh} 采购单！`) : '货架补货全部达标！';
        // 工资只认服务端回执的实发金额（notice.rewardCoins）；本地模式没有金额，只说已发入钱包
        showSuccessToast(
          notice.rewardCoins === null ? `🎉 ${summary} 工资已发入随身钱包！` : `🎉 ${summary} 获得工资 +${notice.rewardCoins} 星光币！`,
          3600,
        );
        syncStatusSlot();
        draw();
        break;
      }
      case 'settleFailed': {
        game.audio.gentle();
        toast(notice.failure.messageZh || '这次没能交回，请稍后再试。', 'info', 3200);
        break;
      }
      case 'ended': {
        reservedOrderStock.release(notice.task.taskId);
        if (notice.reason === 'expired') toast('⏰ 这单打工任务过期了，重新接一单吧～', 'info');
        syncStatusSlot();
        draw();
        break;
      }
    }
  };
  const session = createMarketWorkSession({
    host,
    adapter,
    characterId: game.s.profile.characterId,
    rng,
    levelOf: (dimension) => adaptiveLevelOf(game.s.progress.mastery, dimension),
    shelfStocks: () => shelfStocks,
    warehouseStocks: () => warehouseStocks,
    hooks: {
      customerEnter: (task) => requestWorkCustomer(task),
      // 顾客离场：从出口走出去（结算 / 取消 / 过期 / 打烊 / 被接管都走这条），不瞬移
      customerLeave: () => sim.dismissWorkCustomer(),
      // 工位释放：补货员手里 / 推车上的货放回仓库架（库存守恒），收银台扫描灯熄灭
      stationRelease: (_taskId, carried) => {
        for (const [sku, qty] of carried) returnStock(shelfStocks, warehouseStocks, sku, qty, 0);
        scannerActive = false;
        draw();
      },
      actionLockRelease: () => {
        syncStatusSlot();
        draw();
      },
      notify: onWorkNotice,
    },
  });
  sessionHandle = session;

  // M6a：注册同源只读 MapOverview
  scope.own(
    registerMapOverviewProvider(() => {
      const p = sim.getPlayerPose();
      const cm = runtime.camera.metrics;
      return {
        mapId: 'supermarket',
        titleEn: 'Star Supermarket',
        titleZh: '星光超市',
        worldBounds: { minX: 0, minY: MARKET_CAMERA_BOUNDS.worldMinY ?? 0, maxX: MARKET_WORLD_W, maxY: MARKET_WORLD_H },
        playerPos: { x: p.x, y: p.y, facing: p.facingDir },
        cameraRect: { x: runtime.camera.x, y: runtime.camera.y, w: cm.viewW, h: cm.viewH },
        zones: MARKET_PANORAMA_ZONES.map((z) => ({
          id: z.id,
          icon: z.icon,
          en: z.en,
          zh: z.zh,
          x: z.minX,
          y: z.minY ?? 0,
          w: z.maxX - z.minX,
          h: (z.maxY ?? MARKET_WORLD_H) - (z.minY ?? 0),
          color: z.accent + '26',
        })),
        arrows: MARKET_DIRECTED_GATES.filter(g => g.kind === 'one_way_entry' || g.kind === 'checkout_exit')
          .map(g => {
            const midpoint = (g.spanMin + g.spanMax) / 2;
            return g.axis === 'x' ? { x: g.linePos, y: midpoint, direction: g.allowedDir }
              : { x: midpoint, y: g.linePos, direction: g.allowedDir };
          }),
        landmarks: MARKET_STATIONS.map(st => ({
          ...st, x: st.x - st.w / 2, y: st.y - st.h,
          kind: st.id.endsWith('_door') ? 'door' as const : 'fixture' as const,
        })),
      };
    }),
  );

  // M6a：拦截顶部 HUD 返回小镇按钮，防止携未付商品或逆行绕过单向流程
  scope.own(
    // Both walking to the correct door and refusing exit consume the HUD request.
    registerHudExitInterceptor(() => {
      if (role === 'employee') {
        toast('请先找阿阳老板结束打工再离开超市哦！', 'gentle');
        game.audio.gentle();
        return true;
      }
      // 先归还没结账的商品（打烊后老板已回家时放回货架，不扣钱），再检查还有没有未付商品（43 号 `3）
      returnUnpaidAfterClosing();
      if (totalCartCount() > 0 && exitPermit !== 'paid') {
        toast('购物车里还有未结账的商品哦，请先去阿阳收银台结账！', 'gentle');
        game.audio.gentle();
        return true;
      }
      if (sim.hasEnteredSalesFloor() && exitPermit === 'none') {
        toast('请从收银台结账，或点击「无购物出口」走正规出口离开哦！', 'gentle');
        game.audio.gentle();
        return true;
      }
      const id = sim.hasEnteredSalesFloor() || exitPermit !== 'none' ? 'exit_door' : 'entrance_door';
      const station = MARKET_STATION_MAP.get(id);
      if (station && !viewedRoom) focusPublicCamera(station.standX, station.standY - 40);
      handleStationClick(id);
      return true;
    }),
  );

  const navChanged = runtime.projectionChanged();
  const menuChanged = runtime.projectionChanged();
  const recipeChanged = runtime.projectionChanged();
  const syncNavAndIndicator = () => {
    const p = sim.getPlayerPose();
    const moving = sim.isPlayerMoving();
    const vp = viewport?.current;
    const hudBottom = topHudBottom();
    const hidden = Boolean(viewedRoom) || objectMenu.isOpen || hasOpenModal();
    if (!navChanged(p.x, p.y, moving, vp, hudBottom, navClearance.top, navClearance.bottom, preferredZoneId, hidden)) return;
    const { x, metrics } = runtime.camera;
    const zId = zoneForCamera2D(x, 0, metrics, MARKET_PANORAMA_ZONES, preferredZoneId);
    if (zId) zoneNav.setCurrentZone(zId);
    const { stageW, stageH } = metrics;
    const pt = runtime.worldToLogicalPx(p.x, p.y - 46);
    zoneNav.setHudBottom(hudBottom);
    offscreenPlayer.update({
      playerLogicalX: pt.x,
      playerLogicalY: pt.y,
      stageW,
      stageH,
      isMoving: moving,
      safeInsets: { top: vp?.safeInsets.top ?? 0, left: vp?.safeInsets.left ?? 0, right: vp?.safeInsets.right ?? 0, bottom: (vp?.safeInsets.bottom ?? 0) + navClearance.bottom },
      hudBottom: hudBottom + navClearance.top,
      hidden,
    });
  };

  const makeProjection = (worldX: number, worldY: number, worldW = 72, worldH = 72): MenuProjection => {
    const pt = runtime.worldToLogicalPx(worldX, worldY);
    const vp = viewport?.current;
    const { stageW, stageH } = runtime.camera.metrics;
    const scale = runtime.camera.metrics.scale;
    const rw = Math.max(44, worldW * scale);
    const rh = Math.max(44, worldH * scale);
    const pPose = sim.getPlayerPose();
    const pPt = runtime.worldToLogicalPx(pPose.x + MARKET_ACTOR_BOUNDS.offsetX, pPose.y + MARKET_ACTOR_BOUNDS.offsetY);
    return {
      logicalX: pt.x,
      logicalY: pt.y,
      stageW,
      stageH,
      compact: vp?.compact ?? false,
      rotationDeg: vp?.rotationDeg ?? 0,
      safeInsets: vp?.safeInsets,
      hudBottom: topHudBottom(),
      targetRect: { x: pt.x - rw * 0.5, y: pt.y - rh * 0.5, width: rw, height: rh },
      actorRect: { x: pPt.x, y: pPt.y, width: MARKET_ACTOR_BOUNDS.width * scale, height: MARKET_ACTOR_BOUNDS.height * scale },
    };
  };

  /** 47 号 `3.1：用户激活统一入口——单一可直接执行的动作直接执行，否则展示原面板；面板配置先经服务投影补字幕 / 轻提醒（59 号 F13） */
  const openMenu = (builder: () => ObjectMenuConfig | null) => {
    const cfg = builder();
    if (!cfg) return;
    cancelPointer();
    openMenuBuilder = builder;
    const decision = objectMenu.activate(projection.decorate(cfg), makeProjection(cfg.worldX, cfg.worldY, cfg.worldWidth, cfg.worldHeight));
    if (decision.outcome === 'direct' || decision.outcome === 'noop') openMenuBuilder = null;
  };

  const repositionObjectMenu = () => {
    if (!objectMenu.isOpen || !openMenuBuilder) return;
    const bounds = objectMenu.worldBounds;
    if (!bounds) return;
    const point = sim.getPlayerPose();
    if (!menuChanged(objectMenu.targetId, bounds.x, bounds.y, bounds.width, bounds.height,
        point.x, point.y, viewport?.current, topHudBottom())) return;
    objectMenu.reposition(makeProjection(bounds.x, bounds.y, bounds.width, bounds.height));
  };

  const refreshOpenMenu = () => {
    if (!objectMenu.isOpen || !openMenuBuilder) return;
    const cfg = openMenuBuilder();
    if (cfg) objectMenu.update(projection.decorate(cfg), makeProjection(cfg.worldX, cfg.worldY, cfg.worldWidth, cfg.worldHeight));
  };

  // ── 顺手借车与还车（采纳建议 #1：手提包一键放进车篮并推车） ──
  /**
   * 借车 = 开始一笔购物（43 号 `11.5）：要等服务器确认了这笔业务才算借到，打烊后凭它把账结完。
   * 断网时不发起新业务，温和提示「需要联网办理」；服务器没确认（已打烊等）也不借车。
   */
  const beginShopping = async (x: number, y: number): Promise<boolean> => {
    const existing = activeOperation(game, 'supermarket');
    if (existing?.kind === 'shopping' && existing.status === 'started') return true;
    const started = await startShopOperation(game, 'supermarket', 'shopping', 'shopping');
    if (started.ok) return started.operation.kind === 'shopping';
    if (!scope.active || runtime.lifecycle !== 'active') return false;
    game.audio.gentle();
    showBubbleAt(x, y - 72, started.messageEn, started.messageZh, '📶', 'cart');
    return false;
  };
  const cancelCartPickup = (): void => {
    const pickup = cartPickup;
    if (!pickup) return;
    cartPickup = undefined;
    // 只有还没正式借到手（hasCart=false）的预借车辆才退回车架；已经借到手的车绝不能因点击别处被退回池里（守恒！）
    if (!hasCart) cartPool.returnDirectlyToRack('player');
    root.classList.remove('market-taking-cart');
    if (pickup.phase === 'rolling') itemMotion.cancelItem(pickup.itemKey);
    if (scope.active && runtime.lifecycle === 'active') draw();
  };

  function releasePlayerCart(toReturn: boolean): void {
    cancelCartPickup();
    if (cartPool.carryingCount('player') > 0) cartPool.releaseActorToReturn('player');
    if (cartPool.hasHeld('player')) {
      if (toReturn) cartPool.depositToReturn('player');
      else cartPool.returnDirectlyToRack('player');
    }
    hasCart = false;
    cartParked = false;
    personalBagInCart = false;
  }

  function reportCartRuleDenied(messageEn: string, messageZh: string): void {
    game.audio.gentle();
    const p = sim.getPlayerPose();
    showBubbleAt(p.x, p.y - MARKET_HEAD_OFFSET, messageEn, messageZh, '🚫', 'cart-rule');
    game.speakPrompt(messageEn);
  }

  const takeCart = (withBag: boolean): void => {
    const verdict = canPlayerBorrowShoppingCart({ role, hasCart, cartPickupActive: Boolean(cartPickup) });
    if (!verdict.ok) {
      if (verdict.code === 'EMPLOYEE_NO_CART') reportCartRuleDenied(verdict.messageEn, verdict.messageZh);
      return;
    }
    if (!cartPool.borrowFromRack('player')) {
      game.audio.gentle();
      toast('入口暂时没有购物车啦，店员马上从回收区推过来～', 'info');
      return;
    }
    const st = MARKET_STATION_MAP.get('cart_rack')!;
    const pickup: CartPickup = { phase: 'requesting', itemKey: 'market:shopping-cart:pickup' };
    cartPickup = pickup;
    seatSession?.standUp();
    sim.cancelWalk();
    const isCurrent = () => scope.active && runtime.lifecycle === 'active' && cartPickup === pickup;
    void beginShopping(st.x, st.y).then((ok) => {
      if (!isCurrent()) {
        if (!hasCart) cartPool.returnDirectlyToRack('player');
        return;
      }
      const stillAllowed = canPlayerBorrowShoppingCart({ role, hasCart: false, cartPickupActive: false }).ok;
      if (!ok || !stillAllowed || role === 'employee') {
        cartPool.returnDirectlyToRack('player');
        cartPickup = undefined;
        draw();
        return;
      }
      const finish = () => {
        if (!isCurrent()) return;
        cartPickup = undefined;
        root.classList.remove('market-taking-cart');
        // 图2：到达手部那一刻再次校验角色，异步期间入职的员工不拿到车
        if (!canPlayerBorrowShoppingCart({ role, hasCart: false, cartPickupActive: false }).ok) {
          cartPool.returnDirectlyToRack('player');
          draw();
          return;
        }
        if (withBag) personalBagInCart = true;
        hasCart = true;
        cartParked = false;
        game.audio.sparkle();
        showBubbleAt(
          st.x,
          st.y - 72,
          withBag ? 'Put my bag in the cart! Ready to shop!' : 'I got a shopping cart!',
          withBag ? '手提包放进车篮啦，推着小车去逛超市！' : '借到购物车啦，出发逛超市！',
          '🛒',
          'cart',
        );
        game.speakPrompt(withBag ? 'I put my bag in the cart.' : 'Let me get a shopping cart.');
        syncStatusSlot();
        draw();
      };
      playCartHandoff('cart_rack', pickup, false, finish);
    });
  };

  // Draw the actual held pose before measuring its grip. Pickup and return
  // traverse the same wheel anchors in opposite directions; only landing
  // changes ownership. Cancellation leaves a borrowed cart in the hands.
  const playCartHandoff = (dock: CartDockId, transfer: CartPickup, returning: boolean, finish: () => void): void => {
    root.classList.add('market-taking-cart');
    transfer.phase = 'rolling';
    draw();
    const motion = sim.cartDockMotion(dock, returning);
    if (!motion) {
      cancelCartPickup();
      return;
    }
    itemMotion.play({
      ...motion, itemKey: transfer.itemKey, token: ++transferEffectToken, durationMs: 480, motionStyle: 'roll', depthRenderer: sim.getRenderer(),
      onComplete: finish, onCancel: cancelCartPickup,
    });
  };

  const returnCart = (dock: CartDockId): void => {
    if (!hasCart || cartPickup || !cartPool.hasHeld('player')) {
      game.audio.click();
      return;
    }
    if (cartParked) {
      toast('先从餐饮区的停车位取回购物车吧！', 'gentle');
      return;
    }
    if (totalCartCount() > 0 && exitPermit !== 'paid') {
      game.audio.gentle();
      toast('购物车里还有商品哦，先去结账或放回货架吧～', 'gentle');
      return;
    }
    const transfer: CartPickup = { phase: 'rolling', itemKey: 'market:shopping-cart:return' };
    cartPickup = transfer;
    playCartHandoff(dock, transfer, true, () => {
      if (!scope.active || runtime.lifecycle !== 'active' || cartPickup !== transfer) return;
      root.classList.remove('market-taking-cart');
      cartPickup = undefined;
      const deposited = dock === 'cart_rack' ? cartPool.returnDirectlyToRack('player') : cartPool.depositToReturn('player');
      if (!deposited) { draw(); return; }
      hasCart = false;
      showSuccessToast(personalBagInCart ? '🎒 归还购物车并拿回个人手提包啦！' : '🛒 购物车已整齐归还！');
      personalBagInCart = false;
      game.audio.sparkle();
      syncStatusSlot();
      draw();
    });
  };

  const openCartRackMenu = () => {
    const st = MARKET_STATION_MAP.get('cart_rack')!;
    const bags = equippedBagsViewOfSave(game.s);
    const hasHandheld = Boolean(bags.leftHandBag || bags.rightHandBag);

    if (role === 'employee') {
      const rule = canPlayerBorrowShoppingCart({ role: 'employee', hasCart: false });
      if (!rule.ok) reportCartRuleDenied(rule.messageEn, rule.messageZh);
      return;
    }

    openMenu(() => {
      const actions: ObjectMenuAction[] = [];
      // 图2：雇员（所有岗位）不提供任何借购物车 / 手推购物车菜单动作
      if (role === 'employee') return null;
      if (!hasCart) {
        if (cartPool.rackCount <= 0) {
          actions.push({
            id: 'rack_empty',
            icon: '⏳',
            en: 'Waiting for Carts',
            zh: '车架暂空，等待店员补充',
            variant: 'cream',
            disabled: true,
            onClick: () => {},
          });
        } else if (hasHandheld) {
          actions.push({
            id: 'put_bag_and_cart',
            icon: '🛒',
            en: 'Put bag in cart & take cart',
            zh: '放进车篮并推车',
            variant: 'pink',
            onClick: () => takeCart(true),
          });
        } else {
          actions.push({
            id: 'take_cart',
            icon: '🛒',
            en: 'Take Shopping Cart',
            zh: '借一辆购物车',
            variant: 'pink',
            onClick: () => takeCart(false),
          });
        }
      } else {
        actions.push({
          id: 'return_cart',
          icon: '🅿️',
          en: 'Return Cart',
          zh: '归还购物车',
          variant: 'cream',
          onClick: () => returnCart('cart_rack'),
        });
      }
      return {
        targetId: 'station:cart_rack',
        titleEn: 'Shopping Carts',
        titleZh: '购物车架',
        icon: '🛒',
        languageMode: game.s.settings.languageMode,
        worldX: st.x,
        worldY: st.y - 44,
        actions,
      };
    });
  };

  // ── 结账前装包预览（M0b + M6a：禁止扣钱后截断或自动入家中冰箱） ──
  const openCustomerPackingAndCheckout = () => {
    if (checkoutLocked) return;
    const rawLines = [...cart.values()].map((l) => ({ id: l.sku, kind: l.kind, qty: l.qty }));
    const quote = computeSupermarketQuote(rawLines, {
      materialPrices: worldClock.settings.fashion.materialPrices,
      content: game.content,
      ownedThemes: game.s.inventory.ownedThemes,
    });
    if (!quote.ok) {
      game.audio.gentle();
      toast('购物车还是空的哦，先挑一些喜欢的商品吧！', 'gentle');
      return;
    }
    if (!customerSession || customerSession.settled || customerSession.total !== quote.total) {
      customerSession = createOrderSession('customer', quote.lines);
    }

    const portableGoods = quote.lines.flatMap(l => isPortableStackKind(l.kind) ? [{kind:l.kind,id:l.id,qty:l.qty}] : []);
    const deliveredGoods = quote.lines.filter(l => !isPortableStackKind(l.kind));
    const quoteRevision = worldClock.settingsRevision;

    let buyShoppingBag = false;
    let usePickupForOverflow = false;
    const packBox = h('div', { class: 'market-packing-preview' });

    const renderPreview = () => {
      const phys = physicalOfSave(game.s);
      const plan = buildCheckoutPackingPlan(phys, portableGoods, {
        mapId: 'supermarket',
        allowNewShoppingBags: buyShoppingBag ? 1 : 0,
        usePickupCounter: usePickupForOverflow,
      });
      const bagCost = plan.buyShoppingBags;
      const grandTotal = quote.total + bagCost;
      const pickupCount = plan.allocations.filter((a) => a.target.kind === 'pickup_counter').length;

      mount(
        packBox,
        h('p', { class: 'muted small' }, label('Check how your items will be packed before paying:', '付款前先看看商品会装进哪个包里（绝不直接塞进远方家中冰箱）：')),
        h(
          'div',
          { class: 'mp-summary-list' },
          ...quote.lines.map((l) =>
            h('div', { class: 'mp-line' }, h('span', null, `${l.icon ?? '🛍️'} ${l.en} ${l.zh} ×${l.qty}`), h('strong', null, `${l.lineTotal} ★`)),
          ),
          bagCost > 0 ? h('div', { class: 'mp-line' }, h('span', null, `🛍️ Eco Shopping Bag 环保购物袋 ×${bagCost}`), h('strong', null, `${bagCost} ★`)) : null,
        ),
        deliveredGoods.length > 0
          ? h('div', { class: 'kitchen-bag-tip' }, label('Large home items will be delivered directly to your House!', '🏠 家具/全屋主题等大件商品将由超市配送到家！'))
          : null,
        plan.fits
          ? h(
              'div',
              { class: 'kitchen-bag-tip' },
              '✅ ',
              label(
                `Fits in your bags! (${plan.allocations.length} packed, ${pickupCount} at pickup)`,
                `装得下！已规划装入随身包（领取台暂存 ${pickupCount} 项）`,
              ),
            )
          : h(
              'div',
              { class: 'mb-pickup-alert' },
              '⚠️ ',
              label(
                `Not enough bag space (${plan.shortUnits}u short). Add a 1-coin Eco Bag or leave extra at Pickup Counter!`,
                `当前随身包容量还差 ${plan.shortUnits} 格！可加购 1 币环保袋，或暂存打包领取台。`,
              ),
            ),
        h(
          'div',
          { class: 'row wrap' },
          candyBtn(
            buyShoppingBag ? label('✓ +1 ★ Eco Bag Added', '✓ 已加购 1 币环保袋') : label('+1 ★ Add Eco Shopping Bag', '+1 币加购环保购物袋 (14格)'),
            buyShoppingBag ? 'mint' : 'cream',
            () => {
              buyShoppingBag = !buyShoppingBag;
              renderPreview();
            },
            { class: 'btn-sm', 'data-pack-add-bag': 'true' },
          ),
          !plan.fits || usePickupForOverflow
            ? candyBtn(
                usePickupForOverflow ? label('✓ Extra to Pickup Counter', '✓ 超出放领取台') : label('Hold Extra at Pickup', '超额暂存领取台'),
                usePickupForOverflow ? 'purple' : 'cream',
                () => {
                  usePickupForOverflow = !usePickupForOverflow;
                  renderPreview();
                },
                { class: 'btn-sm', 'data-pack-pickup': 'true' },
              )
            : null,
        ),
        h(
          'div',
          { class: 'row wrap' },
          candyBtn(
            label(`Pay Now (${grandTotal} ★)`, `去付钱（共 ${grandTotal} 币）`),
            'pink',
            () => {
              if (!plan.fits) {
                game.audio.gentle();
                toast('请先加购 1 币环保袋或选择暂存领取台，确保所有商品都能带走！', 'gentle');
                return;
              }
              packModal.close();
              if (quoteRevision !== worldClock.settingsRevision && quote.lines.some(l => l.kind === 'material')) {
                customerSession = null;
                openCustomerPackingAndCheckout();
                toast(label('Please check the new prices.', '材料价签更新了，请重新确认。'), 'gentle');
                return;
              }
              startRealCheckout(quote.lines, plan);
            },
            { disabled: !plan.fits, 'data-pack-confirm': 'true' },
          ),
          candyBtn(label('Keep Shopping', '再逛逛'), 'cream', () => packModal.close(), { class: 'btn-sm' }),
        ),
      );
    };

    const packModal = openModal({
      title: 'Packing & Checkout / 装包与结账',
      titleContent: label('Packing & Checkout', '装包与结账'),
      closeContent: label('Back', '返回'),
      kind: 'activity',
      content: packBox,
      actions: [],
    });
    renderPreview();
  };

  const flashCheckoutResult = createSceneOpacityPulse(scope, runtime);
  const flashSettled = () => {
    const light = canvas?.querySelector<SVGElement>('[data-market-checkout-success]');
    if (light) flashCheckoutResult(light);
  };

  /** 图8 先让顾客在无遮挡的真实结算台上看商品从左往右滚过老板凹位扫码、POS 屏幕按真实单价跳价，再打开键盘收银弹窗（可见时钟，离场/取消自动作废） */
  const runBeltPreviewThenOpen = (openModalNow: () => void): void => {
    const token = ++beltPreviewToken;
    beltPreviewActive = true;
    showBubbleAt(managerPost.x, managerPost.y - MARKET_HEAD_OFFSET, 'Scanning on the belt!', '阿阳在传送带上扫码，看屏幕跳价！', '🧾', 'belt-preview');
    host.visibleClock.scheduleAfter(motionOn() ? 3200 : 1200, () => {
      if (token !== beltPreviewToken || !scope.active || !root.isConnected || runtime.lifecycle !== 'active') return;
      beltPreviewActive = false;
      openModalNow();
    });
  };

  let coinFlySeq = 0;
  const flyCoinsToWallet = () => {
    const pw = sim.getRenderer().getPixiWorld();
    const svg = sim.getRenderer().getPixiWorld()?.worldSvg;
    if (!pw || !svg) return;
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    // 右上角钱包按钮区域屏幕坐标 → 世界坐标
    const walletPt = new DOMPoint(Math.min(window.innerWidth - 270, window.innerWidth * 0.78), 52).matrixTransform(ctm.inverse());
    const start = { x: MARKET_CHECKOUT_WORKSPACE.handoff.x, y: MARKET_CHECKOUT_WORKSPACE.handoff.y - 16 };
    const seq = ++coinFlySeq;
    const coinArt = '<circle cx="0" cy="0" r="11" fill="#FFD86B" stroke="#C98A2B" stroke-width="2.4"/><circle cx="0" cy="0" r="7.2" fill="none" stroke="#FFF3B8" stroke-width="1.6"/><text x="0" y="4" text-anchor="middle" font-size="11" font-weight="900" fill="#A96B1E">★</text>';
    for (let i = 0; i < 5; i += 1) {
      const dx = (i - 2) * 7;
      itemMotion.play({
        itemKey: `wallet-coin:${seq}:${i}`, token: coinFlySeq * 100 + i,
        artworkSvg: coinArt,
        from: { x: start.x + dx, y: start.y - (i % 2) * 8 },
        to: { x: walletPt.x + (i - 2) * 3, y: walletPt.y + (i % 2) * 3 },
        durationMs: 520 + i * 55, arcHeight: 46,
        onComplete: () => {
          if (i === 4) for (let k = 0; k < 5; k += 1) pw.worldFx.emitSparkle(walletPt.x + (Math.random() - 0.5) * 28, walletPt.y + (Math.random() - 0.5) * 20);
        },
      });
    }
  };

  const startRealCheckout = (
    lines: readonly PricedCartLine[],
    packing: CheckoutPackingPlan,
  ) => {
    if (beltPreviewActive) return;
    checkoutLocked = true;
    scannerActive = true;
    draw();
    // goods/items 只放真实商品；环保袋费由 packing.buyShoppingBags 在 checkoutCounter / 服务端 / 本地 rules 统一核算，不塞 kind:service 的 eco_bag
    const items: CheckoutItem[] = lines.map((l) => ({
      id: l.id,
      en: l.en,
      zh: l.zh,
      price: l.unitPrice,
      qty: l.qty,
      kind: l.kind,
      icon: l.icon,
    }));
    startBeltForOrder(
      lines.map((l) => ({ id: l.id, sku: isPortableStackKind(l.kind) ? l.id : undefined, icon: l.icon, qty: l.qty, price: l.unitPrice })),
      lines.reduce((sum, l) => sum + l.unitPrice * l.qty, 0) + checkoutShoppingBagFee(packing.buyShoppingBags),
    );
    runBeltPreviewThenOpen(() => {
      openCheckoutCounter(game, {
      mode: 'customer',
      shopNameEn: 'Star Supermarket',
      shopNameZh: '星光超市',
      bossNameEn: 'Leo',
      bossNameZh: '阿阳老板',
      scene: 'supermarket',
      receiptOnly: true,
      orderId: customerSession?.orderId,
      items,
      packing,
      onComplete: () => {
        checkoutLocked = false;
        scannerActive = false;
        stopBelt();
        cart = new Map();
        customerSession = null;
        exitPermit = 'paid';
        game.audio.sparkle();
        flyCoinsToWallet();
        const pwNow = sim.getRenderer().getPixiWorld();
        pwNow?.worldFx.emitConfetti({ x: MARKET_CHECKOUT_WORKSPACE.handoff.x, y: MARKET_CHECKOUT_WORKSPACE.handoff.y - 30 }, { tag: 'market-checkout' });
        showSuccessToast('结账成功！还车后可以从出口回小镇。', 3800);
        syncStatusSlot();
        draw();
        flashSettled();
      },
      onCancel: () => {
        checkoutLocked = false;
        scannerActive = false;
        stopBelt();
        draw();
      },
      });
    });
  };

  // ── 员工 3 类打工（59 号 M5：流程在 core/service/venues/supermarket.ts 的打工会话里，这里只是入口） ──
  /** 接单：会话生成货单 / 清单并在运行层上签发，签发后的演出在 onWorkNotice（type = issued） */
  const startJob = (job: SupermarketJobType): void => {
    releasePlayerCart(true);
    seatSession?.standUp();
    void session.start(job);
  };
  /** 采购帮手交付：工单已就绪（顾客到位 + 货拿齐）才交回；交回经运行层发 complete_market_work，工资只认回执 */
  const deliverAssistantOrder = (): void => {
    const task = session.task;
    if (!task?.order || task.job !== 'shopping_assistant') return;
    if (session.stage() !== 'ready') {
      // 未到达不服务（59 号 `5.1）：顾客还没走到排队位，或者货还没拿齐
      if (!session.isComplete()) {
        const miss = session.missingPicks().map((m) => `${m.zh}还差${m.need - m.have}`).join('、');
        toast(`还差一点点：${miss}`, 'info');
      } else {
        const custInfo = sim.getWorkCustomer();
        if (!custInfo) {
          requestWorkCustomer(task, 0);
          toast(`${task.order.customerZh}正在赶来收银台，马上就到啦～`, 'info');
        } else {
          toast(`${custInfo.labelZh}正在走来收银台，马上就到啦～`, 'info');
        }
      }
      return;
    }
    // 交回成功后她从出口离场（会话的 participantLease 释放 → dismissWorkCustomer）
    void session.settle();
  };
  /**
   * 收银员：收银台（算总价 / 找零）是领域验证器，算对了才交回——收银台的自定义提交就是运行层的 settle
   * （complete_market_work，工资 = 这张工单的服务端工资；收银台的重试按钮复用同一个 commandId）。
   */
  const runCashierCheckout = (): void => {
    const task = session.task;
    if (!task?.order || task.job !== 'cashier') return;
    const stage = session.stage();
    if (stage !== 'active' && stage !== 'ready') {
      toast('等顾客走到收银台再来扫码找零哦～', 'info');
      return;
    }
    if (beltPreviewActive) return;
    const ord = task.order;
    session.markReady();
    startBeltForOrder(ord.items.map((x) => ({ id: x.item.id, sku: x.item.id, icon: x.item.icon, qty: x.qty, price: x.item.price })), ord.items.reduce((s, x) => s + x.item.price * x.qty, 0));
    runBeltPreviewThenOpen(() => {
      const handle = openCheckoutCounter(game, {
      mode: 'work',
      shop: 'supermarket',
      shopNameEn: 'Star Supermarket',
      shopNameZh: '星光超市',
      bossNameEn: 'Leo',
      bossNameZh: '阿阳老板',
      customerNameEn: ord.customerEn,
      customerNameZh: ord.customerZh,
      orderId: ord.orderId,
      items: ord.items.map((x) => ({
        id: x.item.id,
        en: x.item.en,
        zh: x.item.zh,
        price: x.item.price,
        qty: x.qty,
        kind: 'pantry',
        icon: x.item.icon,
      })),
      customWorkSubmit: async ({ commandId, independent, hintsUsed }) => {
            const res = await session.settle({ commandId, independent, hintsUsed, quiet: true });
            if (res.ok) {
              // 收银台只认网关的结果形状：就是这次交回经 economyGateway 拿到的那份
              const gateway = lastGatewayResult;
              if (gateway?.ok) return gateway;
              throw new Error('Market work settled without an economy gateway result');
            }
            // 服务端说这张工单不能再办（已结算过 / 不存在）：会话已经把它放掉，收银台没有可重试的了
            if (res.failure.kind === 'terminal') closeModal(handle);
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
        stopBelt();
        showSuccessToast(`🎉 收银准确！${ord.customerZh} 开心离开啦！`);
        syncStatusSlot();
        draw();
      },
      onCancel: () => stopBelt(),
      });
    });
  };
  // ── 老板阿阳互动菜单（结账 / 空车放行 / 入职 / 选岗 / 离职） ──
  const openLeoMenu = () => {
    openMenu(() => {
      const actions: ObjectMenuAction[] = sim.staffAtPost(manager.id, manager.post)
        ? residentQuestActions(game, 'supermarket', manager.id, { runtime, renderer: sim.getRenderer() })
        : [];
      if (role === 'customer') {
        if (totalCartCount() > 0) {
          actions.push({
            id: 'leo_checkout',
            icon: '💳',
            en: 'Checkout',
            zh: '结账买单',
            variant: 'pink',
            onClick: () => openCustomerPackingAndCheckout(),
          });
        } else {
          actions.push({
            id: 'leo_empty_pass',
            icon: '🚪',
            en: 'Empty Cart Exit Pass',
            zh: '空车无购物放行',
            variant: 'mint',
            onClick: () => {
              exitPermit = 'empty_pass';
              game.audio.sparkle();
              showBubbleAt(managerPost.x, managerPost.y - MARKET_HEAD_OFFSET, 'No problem! The exit gate is open!', '没关系，出口小门为你打开啦，欢迎下次再来！', '😊', manager.tag);
              game.speakPrompt('See you next time!');
              syncStatusSlot();
              draw();
            },
          });
        }
        actions.push({
          id: 'leo_hire',
          icon: '🧑‍💼',
          en: 'Work Here',
          zh: '申请在这里打工',
          variant: 'purple',
          onClick: () => {
            if (totalCartCount() > 0) {
              game.audio.gentle();
              toast('请先把购物车里的商品结账或放回货架，再换员工制服打工哦！', 'gentle');
              return;
            }
            releasePlayerCart(true);
            seatSession?.standUp();
            role = 'employee';
            game.audio.sparkle();
            showBubbleAt(managerPost.x, managerPost.y - MARKET_HEAD_OFFSET, 'Welcome to the team! Pick a job!', '欢迎入职星光超市！选一份工作开始吧！', '⭐', manager.tag);
            syncStatusSlot();
            draw();
            // 入职后老板菜单重开的那一下属于打工流程的短计时：约在宿主的可见时钟上（页面隐藏即冻结），不用裸 scope.after
            host.visibleClock.scheduleAfter(MARKET_WORK_TIMING.HIRE_MENU_REOPEN_MS, () => {
              if (root.isConnected) openLeoMenu();
            });
          },
        });
      } else {
        // 员工模式：可交付任务、切换 3 大岗位或离职恢复个人衣服（岗位 / 就绪与否都问打工会话，不再有场景自己的工单状态）
        const task = session.task;
        if (task?.order && task.job === 'shopping_assistant') {
          const complete = session.isComplete();
          actions.push({
            id: 'job_repeat_order',
            icon: '🔊',
            en: 'Hear the Order Again',
            zh: '重听订单',
            variant: 'purple',
            kind: 'edit',
            onClick: () => {
              // 重听是一次提示：记到这张工单上，交回时如实报给服务端（用过提示就没有独立完成的加奖）
              session.noteHint();
              repeatAssistantOrder(task);
            },
          }, {
            id: 'job_deliver_order',
            icon: '✅',
            en: complete ? 'Deliver Order' : 'Check List',
            zh: complete ? '交付采购清单领工资' : '查看还差哪些货',
            variant: 'mint',
            onClick: () => deliverAssistantOrder(),
          });
        }
        if (task?.order && task.job === 'cashier') {
          actions.push({
            id: 'job_run_cashier',
            icon: '💳',
            en: 'Scan & Checkout Customer',
            zh: '给排队顾客扫码找零',
            variant: 'pink',
            onClick: () => runCashierCheckout(),
          });
        }
        if (task?.contentLost) {
          // 刷新页面后恢复的那张：服务端还在，但货单 / 清单内容已不在——只能放掉（服务端那行到截止时刻自己过期）
          actions.push({
            id: 'job_abandon',
            icon: '📝',
            en: 'Give Up This Task',
            zh: '放弃这单打工任务',
            variant: 'cream',
            onClick: () => void session.cancel('cancelled'),
          });
        }
        const job = activeJob();
        actions.push(
          {
            id: 'job_shop_asst',
            icon: '🛒',
            en: 'Shopping Assistant',
            zh: '采购帮手',
            variant: 'cream',
            active: job === 'shopping_assistant',
            onClick: () => startJob('shopping_assistant'),
          },
          {
            id: 'job_stock_clerk',
            icon: '📦',
            en: 'Stock Clerk',
            zh: '补货理货员',
            variant: 'cream',
            active: job === 'stock_clerk',
            onClick: () => startJob('stock_clerk'),
          },
          {
            id: 'job_cashier',
            icon: '💳',
            en: 'Cashier',
            zh: '收银员',
            variant: 'cream',
            active: job === 'cashier',
            onClick: () => startJob('cashier'),
          },
          {
            id: 'leo_quit',
            icon: '👋',
            en: 'Quit Shift',
            zh: '下班恢复穿搭',
            variant: 'gold',
            onClick: () => {
              releasePlayerCart(false);
              seatSession?.standUp();
              role = 'customer';
              // 手上的工单按逆序放掉（顾客从出口走出去、手里的货放回仓库架）；服务端任务到截止时刻自己过期
              void session.cancel('cancelled');
              game.audio.click();
              showSuccessToast('👏 下班啦！已脱下员工制服，恢复你的个人穿搭和随身包！');
              syncStatusSlot();
              draw();
            },
          },
        );
      }

      return {
        // 面板开在收银台（老板阿阳的工位）：59 号服务投影按这个设施写字幕 / 提醒（可以结算了、店关了）
        targetId: 'checkout_counter',
        titleEn: 'Boss Leo',
        titleZh: '阿阳老板',
        icon: '🧑‍💼',
        languageMode: game.s.settings.languageMode,
        worldX: managerPost.x,
        worldY: managerPost.y - 54,
        actions,
      };
    });
  };

  const skuTransferArt = (skuId: string, icon: string) =>
    `<g transform="scale(.62) translate(-24 -24)">${renderSkuProduct(skuId, icon)}</g>`;

  const animateCartTransfer = (
    skuId: string, icon: string, quantity: number, shelf: { x: number; y: number }, adding: boolean,
  ) => {
    const cargo = sim.cartCargoPoint(cartParked);
    if (!cargo) return;
    const itemKey = (resolveFashionMaterial(skuId) ? 'material:' : 'pantry:') + skuId;
    itemMotion.cancelItem(itemKey);
    const token = ++transferEffectToken;
    if (adding) cartTransfers.set(itemKey, { qty: quantity, token });
    const finish = () => {
      if (cartTransfers.get(itemKey)?.token !== token) return;
      cartTransfers.delete(itemKey);
      draw();
    };
    const onArrive = () => {
      finish();
      // 车篮落位果冻微震 + 星点尘埃（76 号 GSAP + PixiFxLayer）
      const pw = sim.getRenderer().getPixiWorld();
      if (!pw) return;
      const land = adding ? cargo : shelf;
      pw.worldFx.emitDust(land.x, land.y + 4);
      for (let k = 0; k < 3; k += 1) pw.worldFx.emitSparkle(land.x + (k - 1) * 9, land.y - 8);
      if (adding) {
        const playerRoot = sim.getRenderer().getNode('player');
        const cartCont = playerRoot ? pw.getEntityJuiceNodeByDomRoot(playerRoot.querySelector('[data-shopping-cart]')) : null;
        if (cartCont) pw.motion.squish(cartCont, 'tap');
      }
    };
    itemMotion.play({
      itemKey, token,
      artworkSvg: skuTransferArt(skuId, icon),
      from: adding ? shelf : cargo,
      to: adding ? cargo : shelf,
      durationMs: 260,
      arcHeight: 13,
      onComplete: onArrive,
      onCancel: finish,
    });
  };

  const pickupFor = (item: MarketShelfItem): ShelfPickup => ({
    item, loanId: cartPool.loanId('player'), stockVersion: stockRevision(shelfStocks, item.id),
  });

  /** Both the quantity menu and a confirmed drop enter here. Nothing is deducted during pickup or approach. */
  const addToCart = (request: ShelfPickup, qty: number): boolean => {
    const item = request.item;
    const slot = resolveFashionMaterial(item.id) ? MARKET_SEWING_DRAWER : MARKET_SKU_SLOT_MAP.get(item.id);
    if (!slot || !scope.active || runtime.lifecycle !== 'active') return false;
    const result = transferShelfToCart(request, qty, {
      role, parked: cartParked, loanId: hasCart ? cartPool.loanId('player') : undefined,
      busy: !!cartPickup || checkoutLocked || !!viewedRoom, open: sim.isOpen(), shelf: shelfStocks, cart,
    });
    if (!result.ok) {
      game.audio.gentle();
      if (result.reason === 'cart') toast(label('Get a cart first.', '请先借一辆车'), 'info');
      else if (result.reason === 'full') toast(label('Your cart is full.', '车满了'), 'info');
      else if (result.reason === 'empty') toast(label('Sold out.', '卖完啦'), 'info');
      else if (result.reason === 'busy') toast(label('Please wait.', '暂时不能拿取商品'), 'info');
      else toast('货架上的商品数量变了，请重新选择。', 'info');
      return false;
    }
    cart = result.lines;
    lastAddedCartKey = shelfLine(item).key;
    exitPermit = 'none';
    game.audio.pop();
    animateCartTransfer(item.id, item.icon, qty, slot, true);
    const line = voiceQueue.speakActionGroup('sm_add_cart');
    showBubbleAt(slot.x, slot.y - 44, `${item.en} ×${qty} · ${line?.en ?? ''}`, `${item.zh} ×${qty} · ${line?.zh ?? ''} 每份 ${item.price} 币。`, item.icon, 'sku');
    syncStatusSlot();
    draw();
    return true;
  };

  function returnOne(item:MarketShelfItem, slot:{ x:number; y:number }) {
    if (!scope.active || checkoutLocked || !hasCart || role !== 'customer') return;
    const result = applyCountedTransfer(cart, {
      kind:'counted', direction:'cart_to_shelf', line:shelfLine(item), deltaQty:1,
      maxPerSku:MAX_PER_SKU, maxTotalItems:MAX_CART_ITEMS,
    });
    if (!result.ok || !result.data) return;
    cart = result.data.lines;
    if (returnStock(shelfStocks, warehouseStocks, item.id, 1, MARKET_SHELF_CAPACITY)) animateCartTransfer(item.id, item.icon, 1, slot, false);
    else toast(label('Shelf full. Item returned to stock.', '货架已满，商品退回仓库存货。'), 'info');
    game.audio.click();
    syncStatusSlot();
    draw();
  }

  const approachSku = (skuId: string, drop?: ShelfPickup): void => {
    const slot = MARKET_SKU_SLOT_MAP.get(skuId);
    if (!slot) return;
    waitLeoAtPost = false;
    releaseStationToken();
    marketInteraction.run({
      actorId: 'player',
      target: { sceneId: 'supermarket', kind: 'item', id: `supermarket:sku:${skuId}` },
      actionId: drop ? 'add_cart' : 'inspect_sku',
      reachTolerance: 6,
      stand: { x: slot.standX, y: slot.standY },
      faceX: slot.x,
      isCurrent: () => scope.active && runtime.lifecycle === 'active' && !viewedRoom && !hasOpenModal(),
      perform: () => {
        if (drop) return addToCart(drop, 1);
        // The physical fruit bin keeps its illustrated label even at zero stock.
        observeObject(game, voiceQueue, skuId,
          (en, zh) => showBubbleAt(slot.x, slot.y - 36, en, zh, slot.item.icon, 'inspect'),
          'supermarket', true);
        openSkuMenu(skuId);
        return true;
      },
    });
  };

  let heldSku: ShelfPickup | null = null;
  const clearHeldSku = () => {
    heldSku = null;
    itemMotion.clearPreview();
  };
  const pickupSku = (origin: Element, event: PointerEvent) => {
    const item = MARKET_SKU_SLOT_MAP.get(origin.getAttribute('data-market-sku') ?? '')?.item;
    const point = canvas && runtime.clientToWorld(canvas, event, viewport?.current.rotationDeg ?? 0);
    if (!item || !point || objectMenu.isOpen || !canPlayerPushShoppingCart(role, hasCart, cartParked) ||
        !cartPool.hasHeld('player') || !shelfStocks[item.id] || checkoutLocked || cartPickup || !sim.isOpen()) return false;
    clearPressedTarget();
    if (!itemMotion.beginPreview(skuTransferArt(item.id, item.icon), point)) return false;
    heldSku = pickupFor(item);
    return true;
  };
  const dropSku = (event: PointerEvent, stage: SVGSVGElement) => {
    const request = heldSku;
    if (!request) return;
    const { item } = request;
    const slot = MARKET_SKU_SLOT_MAP.get(item.id);
    const point = runtime.clientToWorld(stage, event, viewport?.current.rotationDeg ?? 0);
    // Only release needs native hit testing for foreground occlusion and the actual drop surface.
    const player = sim.getRenderer().getNode('player');
    const onBasket = player && canPlayerPushShoppingCart(role, hasCart, cartParked) && itemMotion.hitsDropSurface(player, event);
    clearHeldSku();
    if (!slot || !point) return;
    if (onBasket && request.loanId === cartPool.loanId('player')) {
      approachSku(item.id, request);
    } else if (motionOn()) {
      itemMotion.play({
        itemKey: `preview:${item.id}`, token: ++transferEffectToken, artworkSvg: skuTransferArt(item.id, item.icon),
        from: point, to: slot, durationMs: 160, onComplete: () => undefined,
      });
    }
  };

  // ── 点击单个商品 SKU ──
  const openSkuMenu = (skuId: string) => {
    const slot = MARKET_SKU_SLOT_MAP.get(skuId);
    if (!slot) return;
    const item: SupermarketItemDef = slot.item;
    const previousQty = skuQtyDraft.get(skuId) ?? 1;
    if (role === 'customer') {
      const inCart = cart.get(`pantry:${skuId}`)?.qty ?? 0;
      const available = Math.min(
        shelfStocks[skuId] ?? 0,
        MAX_PER_SKU - inCart,
        MAX_CART_ITEMS - totalCartCount(),
      );
      skuQtyDraft.set(skuId, Math.max(1, Math.min(previousQty, available)));
    } else if (!skuQtyDraft.has(skuId)) {
      skuQtyDraft.set(skuId, previousQty);
    }

    openMenu(() => {
      const stock = shelfStocks[skuId] ?? 0;
      const inCart = cart.get(`pantry:${skuId}`)?.qty ?? 0;
      const task = role === 'employee' && session.task?.job === 'shopping_assistant' ? session.task : null;
      const remaining = task ? session.remainingPick(skuId, task.taskId) : undefined;
      const limit = Math.max(1, Math.min(MAX_PER_SKU, remaining ?? Math.max(stock, inCart)));
      const qty = Math.min(skuQtyDraft.get(skuId) ?? 1, limit);
      const actions: ObjectMenuAction[] = [];
      let subtitleEn = remaining === undefined ? `Shelf Stock: ${stock}` : `Still needed: ${remaining}`;
      let subtitleZh = remaining === undefined ? `货架剩余 ${stock}` : `订单还需 ${remaining}`;

      const restockTask = role === 'employee' ? session.task : null;
      if (restockTask?.restock) {
        const carried = session.carriedOf(skuId);
        const targetLine = restockTask.restock.lines.find((l) => l.skuId === skuId);
        if (carried > 0 && targetLine) {
          const full = { en: 'Shelf full. Keep the items with you.', zh: '货架已满，货物仍在你手上或推车里。' };
          const free = stockShortage(shelfStocks, skuId, MARKET_SHELF_CAPACITY);
          const remainingToPlace = Math.max(0, targetLine.neededQty - (restockTask.delivered.get(skuId) ?? 0));
          const placeable = Math.min(carried, remainingToPlace, free);
          if (placeable === 0) {
            subtitleEn = free === 0 ? full.en : 'This shelf is ready.';
            subtitleZh = free === 0 ? full.zh : '这个货柜已经补好了。';
          }
          actions.push({
            id: 'restock_place',
            icon: '📦',
            en: placeable > 0 ? `Restock ×${placeable}` : subtitleEn,
            zh: placeable > 0 ? `放上货架 (+${placeable})` : subtitleZh,
            variant: 'mint',
            disabled: placeable === 0,
            onClick: () => {
              // 进度记在会话的工单上（已上架 = delivered），货架库存是场景的；放齐了会话把工单推进到 ready
              const placed = session.task?.taskId === restockTask.taskId ? session.placeCarried(skuId) : 0;
              if (placed <= 0) {
                const shelfFull = stockShortage(shelfStocks, skuId, MARKET_SHELF_CAPACITY) === 0;
                toast(shelfFull ? label(full.en, full.zh) : label('Check your restock list.', '请检查补货清单。'), 'info');
                return;
              }
              returnStock(shelfStocks, warehouseStocks, skuId, placed, MARKET_SHELF_CAPACITY);
              game.audio.sparkle();
              showBubbleAt(slot.x, slot.y - 44, `Restocked ${item.en}!`, `${item.zh}补货 +${placed}！`, item.icon, 'restock');
              if (session.stage() === 'ready') {
                // 全部补货目标达成：记一次补货学习证据，交回领工资（服务端核对清单）
                void game.do({
                  type: 'recordDifficulty',
                  dimension: 'math_restock',
                  attempt: { independent: true, hintsUsed: 0, usedFinalFallback: false, elapsedSec: 18 },
                });
                void session.settle();
              }
              syncStatusSlot();
              draw();
            },
          });
        }
      } else if (task?.order) {
        actions.push({
          id: 'pick_for_cust',
          icon: '🧺',
          en: `Pick ×${qty}`,
          zh: `帮顾客拿 ×${qty}`,
          variant: 'pink',
          disabled: (remaining ?? 0) < qty || stock < qty,
          onClick: () => {
            if (!reservedOrderStock.take(task.taskId, skuId, qty, () => session.pick(skuId, qty, task.taskId))) {
              toast('请查看订单上还差哪些商品。', 'info');
              return;
            }
            game.audio.pop();
            const point = sim.getPlayerPose();
            itemMotion.play({
              itemKey: `work:${task.taskId}:${skuId}`,
              token: ++transferEffectToken,
              artworkSvg: renderMarketSkuGlyph(skuId, item.icon),
              from: { x: slot.x, y: slot.y },
              to: { x: point.x + point.facing * 16, y: point.y - 38 },
              durationMs: 260,
              arcHeight: 16,
              onComplete: () => undefined,
            });
            showBubbleAt(slot.x, slot.y - 44, `Picked ${qty} ${item.en}!`, `已帮顾客拿了 ${qty} 个${item.zh}！`, item.icon, 'pick');
            syncStatusSlot();
            draw();
          },
        });
      } else {
        const request = pickupFor(item);
        if (!stock) { subtitleEn = 'Sold out.'; subtitleZh = '卖完啦'; }
        else if (!hasCart || cartParked) { subtitleEn = 'Get a cart first.'; subtitleZh = '请先借一辆车'; }
        else if (totalCartCount() >= MAX_CART_ITEMS || inCart >= MAX_PER_SKU) { subtitleEn = 'Your cart is full.'; subtitleZh = '车满了'; }
        actions.push({
          id: 'add_cart',
          icon: '🛒',
          en: `Put in Cart`,
          zh: `放进购物车`,
          variant: 'pink',
          disabled: stock < qty || totalCartCount() + qty > MAX_CART_ITEMS || inCart + qty > MAX_PER_SKU,
          onClick: () => { addToCart(request, qty); },
        });
        if (inCart > 0) {
          actions.push({
            id: 'return_shelf',
            icon: '↩️',
            en: 'Put Back 1',
            zh: '放回 1 个',
            variant: 'cream',
            onClick: () => returnOne(item,slot),
          });
        }
      }

      return {
        targetId: `sku:${skuId}`,
        titleEn: item.en,
        titleZh: item.zh,
        icon: svgNode(renderMarketSkuGlyph(skuId, item.icon)),
        priceLabel: `★ ${item.price}`,
        subtitleEn,
        subtitleZh,
        languageMode: game.s.settings.languageMode,
        worldX: slot.x,
        worldY: slot.y - 16,
        onListenNoun: () => voiceQueue.speakNoun(item.en, item.zh),
        qty:
          role === 'customer' || activeJob() === 'shopping_assistant'
            ? {
                value: qty,
                min: 1,
                max: limit,
                unitPrice: task ? undefined : item.price,
                onChange: (n) => {
                  skuQtyDraft.set(skuId, n);
                  refreshOpenMenu();
                },
              }
            : undefined,
        actions,
      };
    });
  };

  // ── 仓库取货补货菜单（M6b / M6c 严格库存守恒 + 手推车扩容） ──
  const openWarehouseRackMenu = () => {
    const st = MARKET_STATION_MAP.get('warehouse_rack')!;
    if (role !== 'employee') {
      game.audio.gentle();
      toast('员工仓库仅限超市员工进入，先找阿阳老板入职哦！', 'gentle');
      return;
    }
    openMenu(() => {
      const task = session.task;
      const restock = task?.restock;
      if (!task || !restock) {
        return {
          targetId: 'warehouse_rack',
          titleEn: 'Stock Room Racks',
          titleZh: '仓库货箱架',
          icon: '📦',
          languageMode: game.s.settings.languageMode,
          worldX: st.x,
          worldY: st.y - 44,
          actions: [
            {
              id: 'start_restock_now',
              icon: '📋',
              en: 'Start Restock Task',
              zh: '领取补货任务',
              variant: 'pink',
              onClick: () => startJob('stock_clerk'),
            },
          ],
        };
      }
      const carrierLimit = () => session.usingTrolley() ? RESTOCK_MAX_TROLLEY_CARRY : RESTOCK_MAX_HAND_CARRY;
      const maxCap = carrierLimit();
      const curCarried = session.carriedTotal();
      const actions: ObjectMenuAction[] = restock.lines.map((line) => {
        const done = task.delivered.get(line.skuId) ?? 0;
        const holding = session.carriedOf(line.skuId);
        const stillNeed = Math.max(0, line.neededQty - done - holding);
        const takeAmt = Math.min(stillNeed, maxCap - curCarried, warehouseStocks[line.skuId] ?? 0);
        return {
          id: `load_${line.skuId}`,
          icon: line.icon,
          en: stillNeed > 0 ? `Load ${line.en} (+${takeAmt})` : `${line.en} Ready ✓`,
          zh: `需补 ${line.neededQty} · 已拿 ${holding}/${line.neededQty - done}`,
          variant: stillNeed > 0 ? 'mint' : 'cream',
          disabled: takeAmt <= 0,
          kind: 'edit',
          onClick: () => {
            if (takeAmt <= 0 || session.task?.taskId !== task.taskId) return;
            const stage = session.stage();
            if (stage !== 'issued' && stage !== 'active') return;
            const remaining = line.neededQty - (task.delivered.get(line.skuId) ?? 0) - session.carriedOf(line.skuId);
            if (takeAmt > remaining || takeAmt > carrierLimit() - session.carriedTotal() ||
                !takeStock(warehouseStocks, line.skuId, takeAmt)) {
              refreshOpenMenu();
              return;
            }
            session.addCarried(line.skuId, takeAmt);
            // 补货员没有顾客、没有排队：第一次从仓库架取货就是「到位」（工单 issued → active）
            session.confirmArrival();
            game.audio.pop();
            showBubbleAt(st.x, st.y - 70, `Loaded ${takeAmt} ${line.en}!`, `已装车/拿起 ${line.zh} ×${takeAmt}，快送去货架吧！`, line.icon, 'load');
            syncStatusSlot();
            draw();
            refreshOpenMenu();
          },
        };
      });
      return {
        // 面板开在仓库架：59 号服务投影按这个设施写字幕（补货员的付款 / 交回工位就是它）
        targetId: 'warehouse_rack',
        titleEn: restock.tierLabelEn,
        titleZh: `${restock.tierLabelZh} (${curCarried}/${maxCap})`,
        icon: '📦',
        languageMode: game.s.settings.languageMode,
        worldX: st.x,
        worldY: st.y - 44,
        actions,
      };
    });
  };

  // ── 餐饮区菜单（仅吃随身已购商品，严禁吃未付车内物或家中冰箱远端物！） ──
  const diningEdibleStacks = () => {
    const phys = physicalOfSave(game.s);
    const eqIds = new Set(getEquippedBags(phys).map((b) => b.instanceId));
    return phys.stacks
      .filter((s) => s.quantity > 0 && s.location.kind === 'bag' && eqIds.has(s.location.bagId))
      .map((s) => ({ stack: s, sku: resolveSupermarketSku(s.sku) }))
      .filter((e) => e.sku && e.sku.readyToEat);
  };

  const openDiningMenu = () => {
    const st = MARKET_STATION_MAP.get('dining_table')!;
    openMenu(() => {
      const edibleStacks = diningEdibleStacks();

      const actions: ObjectMenuAction[] = [];
      if (edibleStacks.length > 0) {
        actions.push(
          ...edibleStacks.slice(0, 4).map((e) => ({
            id: `eat_${e.stack.stackId}`,
            icon: e.sku!.icon,
            en: `Eat ${e.sku!.en} (×${e.stack.quantity})`,
            zh: `享用随身${e.sku!.zh}`,
            variant: 'pink' as const,
            onClick: () => {
              void (async () => {
                const res = await economyGateway.submit(game, {
                  kind: 'consume_item',
                  stackId: e.stack.stackId,
                  currentMapId: 'supermarket',
                });
                if (!res.ok) {
                  game.audio.gentle();
                  toast(res.messageZh, 'gentle');
                  return;
                }
                diningFoodIcon = e.sku!.icon;
                hasEmptyCup = true;
                game.audio.sparkle();
                showBubbleAt(st.x, st.y - 68, `Yummy ${e.sku!.en}!`, `真好吃！在餐饮区享用了${e.sku!.zh}！`, e.sku!.icon, 'eat');
                game.speakPrompt('Yummy! That is delicious!');
                draw();
              })();
            },
          })),
        );
      }

      // 图3：餐饮桌椅真实坐下（复用公共座椅底层），坐下状态只给起身不重复给坐下
      const seatIds = diningSeatMenuActionIds(Boolean(seatSession?.isSeated));
      const seatSpec = marketSeatSpecForStation('dining_table');
      if (seatSpec && seatIds.includes('dining_sit')) {
        actions.push({
          id: 'dining_sit',
          icon: '☕',
          en: 'Sit & Rest',
          zh: '坐下休息一会儿',
          variant: 'cream',
          onClick: () => trySitInMarketSeat(seatSpec, { en: 'Taking a nice break!', zh: '在餐饮区坐下来歇一会儿真舒服！', icon: '☕' }),
        });
      }
      if (seatIds.includes('dining_stand')) {
        actions.push({
          id: 'dining_stand',
          icon: '👟',
          en: 'Stand Up',
          zh: '起身离座',
          variant: 'mint',
          onClick: () => seatSession?.standUp(),
        });
      }

      return {
        targetId: 'station:dining_table',
        titleEn: 'Dining Table',
        titleZh: '餐饮休息桌',
        icon: '🍽️',
        languageMode: game.s.settings.languageMode,
        worldX: st.x,
        worldY: st.y - 40,
        actions,
      };
    });
  };

  // ── 家居主题 + 物理包具购买菜单 ──
  const openDecorAndBagsMenu = () => {
    const st = MARKET_STATION_MAP.get('stand_decor')!;
    openMenu(() => {
      const phys = physicalOfSave(game.s);
      const ownedBagDefs = new Set(phys.bags.map((b) => b.defId));
      const actions: ObjectMenuAction[] = BAG_CATALOG.filter((b) => b.price > 0 && !ownedBagDefs.has(b.id))
        .slice(0, 3)
        .map((b) => ({
          id: `buy_bag_${b.id}`,
          icon: '🎒',
          en: `${b.en} (${b.capacityUnits}u · ${b.price}★)`,
          zh: `买${b.zh}`,
          variant: 'purple',
          onClick: () => {
            void (async () => {
              if (isEconomyOnline(game)) {
                const res = await economyGateway.submit(game, { kind: 'buy_bag', defId: b.id as BagDefId });
                if (!res.ok) {
                  game.audio.gentle();
                  toast(res.messageZh, 'gentle');
                  return;
                }
                game.audio.fanfare();
                showSuccessToast(`🎒 成功购买「${b.zh}」(${b.capacityUnits} 格)！打开随身包即可背上～`);
                draw();
              } else {
                toast('购买新包具需要联网确认哦！', 'gentle');
              }
            })();
          },
        }));
      const firstUnownedTheme = game.content.raw.items.roomThemes.find((t) => !game.s.inventory.ownedThemes.includes(t.id));
      if (firstUnownedTheme) {
        actions.push({
          id: `cart_theme_${firstUnownedTheme.id}`,
          icon: '🎨',
          en: `Add ${firstUnownedTheme.name} (${firstUnownedTheme.price}★)`,
          zh: '加入购物车（结账配送到家）',
          variant: 'mint',
          onClick: () => {
            if (!hasCart) {
              toast('先借购物车再加入商品哦！', 'gentle');
              return;
            }
            const res = applyCountedTransfer(cart, {
              kind: 'counted',
              direction: 'shelf_to_cart',
              line: {
                key: `theme:${firstUnownedTheme.id}`,
                sku: firstUnownedTheme.id,
                kind: 'theme',
                unitPrice: firstUnownedTheme.price,
                en: `${firstUnownedTheme.name} Theme`,
                zh: firstUnownedTheme.name,
                icon: '🎨',
                color: '#EC4899',
              },
              deltaQty: 1,
              maxPerSku: 1,
              maxTotalItems: MAX_CART_ITEMS,
            });
            if (res.ok && res.data) {
              cart = res.data.lines;
              lastAddedCartKey = `theme:${firstUnownedTheme.id}`;
              game.audio.pop();
              showSuccessToast(`🎨 已把「${firstUnownedTheme.name}」加入购物车，结账后配送到家！`);
              syncStatusSlot();
              draw();
            }
          },
        });
      }
      return {
        targetId: 'station:stand_decor',
        titleEn: 'Bags & Home Decor',
        titleZh: '包具与家居主题',
        icon: '🎨',
        languageMode: game.s.settings.languageMode,
        worldX: st.x,
        worldY: st.y - 44,
        actions,
      };
    });
  };

  // ── 统一处理所有超市站点点击（H-07 全部走 InteractionLifecycle） ──
  const handleStationClick = (stationId: MarketStationId) => {
    const st = MARKET_STATION_MAP.get(stationId);
    if (!st) return;
    waitLeoAtPost = false;
    releaseStationToken();

    // 采纳建议 #4：点击「无购物出口」地面标识，直接寻路去阿阳空车通道！
    if (stationId === 'no_purchase_sign') {
      game.audio.click();
      showBubbleAt(st.x, st.y - 68, 'Walking to No-Purchase Checkout!', '跟着地面标识走去阿阳空车放行通道！', '🚶', 'sign');
      talkToLeo();
      return;
    }

    if (stationId === 'checkout_counter') return talkToLeo();

    // 图3：长椅 / 休息座一点即坐（直接走公共 SeatSessionController 的选位 → 预约 → 落座流程）
    const directSeatSpec = stationId === 'entrance_bench' || stationId === 'warehouse_break_nook'
      ? marketSeatSpecForStation(stationId)
      : null;
    if (directSeatSpec) {
      trySitInMarketSeat(directSeatSpec);
      return;
    }

    // 图3：正坐在该马桶 / 餐桌椅上时点同一目标，原地开菜单（保住冲水、起身等仅坐姿可见的动作）；
    // 点别处仍走 marketInteraction → walkPlayerTo，由 externalWalkStandUp 先起身再前往。
    const seatedMenu = seatedStationMenuKind(stationId, seatSession?.active?.spec.stationId ?? null);
    if (seatedMenu === 'toilet') {
      if (!restroomHalfAllowed(stationId)) return;
      const seatSpec = marketSeatSpecForStation(stationId);
      if (seatSpec) openToiletMenu(stationId, seatSpec);
      return;
    }
    if (seatedMenu === 'dining') {
      openDiningMenu();
      return;
    }
    // 空手点餐桌椅直接坐下（单次寻路），避免单动作菜单直通在 marketInteraction.perform 内嵌套发起坐下寻路被外层取消
    if (stationId === 'dining_table' && diningTableTapMode(diningEdibleStacks().length > 0) === 'sit-directly') {
      const seatSpec = marketSeatSpecForStation('dining_table');
      if (seatSpec) {
        trySitInMarketSeat(seatSpec);
        return;
      }
    }

    const portal = stationId === 'entrance_door' || stationId === 'exit_door';
    const stationTarget: SceneEntityRef = { sceneId: 'supermarket', kind: 'station', id: `supermarket:${stationId}` };
    marketInteraction.run({
      actorId: 'player',
      target: stationTarget,
      actionId: `use_${stationId}`,
      reachTolerance: portal || stationId === 'dining_table' || stationId === 'cart_rack' || stationId === 'cart_return' ? 6 : undefined,
      stand: { x: st.standX, y: st.standY },
      faceX: st.x,
      isCurrent: () => runtime.lifecycle === 'active',
      onSettled: (outcome) => {
        if (outcome.status === 'rejected' && outcome.messageEn) {
          game.audio.gentle();
          toast('这里正忙着呢，稍等一下吧～', 'gentle');
        }
      },
      perform: () => {
        if (stationId === 'cart_rack') {
          openCartRackMenu();
          return true;
        }
        if (stationId === 'locker_bank') {
          openMenu(() => ({
            targetId: 'station:locker_bank',
            titleEn: 'Customer Lockers',
            titleZh: '入口储物柜',
            icon: '🔐',
            languageMode: game.s.settings.languageMode,
            worldX: st.x,
            worldY: st.y - 48,
            actions: [
              {
                id: 'locker_store',
                icon: '📥',
                en: lockerBagCount > 0 ? 'Take Bag Back' : 'Store Handheld Bag',
                zh: lockerBagCount > 0 ? '取回寄存包' : '寄存手提包',
                variant: 'mint',
                onClick: () => {
                  lockerBagCount = lockerBagCount > 0 ? 0 : 1;
                  game.audio.click();
                  showSuccessToast(lockerBagCount > 0 ? '🔐 已临时寄存包包到储物柜！' : '🎒 已从储物柜取回包包！');
                  draw();
                },
              },
            ],
          }));
          return true;
        }
        if (stationId === 'pickup_counter') {
          openTransferView(game, {
            rightEndpoint: { kind: 'pickup_counter', mapId: 'supermarket' },
            rightTitleEn: 'Pickup & Packing',
            rightTitleZh: '打包领取台',
            onChanged: () => draw(),
          });
          return true;
        }
        if (stationId === 'cart_return') {
          if (role === 'employee') {
            // 员工（含回收）由公共店员逻辑逐辆补回，玩家角色自己不手推顾客购物车
            game.audio.click();
            showBubbleAt(st.x, st.y - 54, 'Sam brings carts back one by one!', '店员会把回收区的车一辆辆推回入口车架，员工不用手推顾客购物车哦～', '🛒', 'cart-ret');
            return true;
          }
          returnCart(stationId);
          return true;
        }
        if (stationId === 'promo_board') {
          game.audio.sparkle();
          game.speakPrompt('Everything looks so fresh today.');
          showBubbleAt(
            st.x,
            st.y - 78,
            'Everything looks so fresh today.',
            '今天看起来样样都新鲜！',
            '🍎',
            'promo',
            { align: 'center', iconSvg: renderSkuThumbnailSVG('apple', '🍎', 26) },
          );
          return true;
        }
        if (stationId === 'sanitizer_station') {
          sanitizerCue.activate(true, 1200);
          game.audio.sparkle();
          showBubbleAt(st.x, st.y - 64, 'Clean hands!', '双手干净啦，安心挑食材！', '🧴', 'sanitizer');
          draw();
          return true;
        }
        if (stationId === 'warehouse_locker') {
          if (role !== 'employee') {
            game.audio.click();
            showBubbleAt(st.x, st.y - 68, 'Staff lockers!', '这里是员工更衣柜，找阿阳老板应聘就能换上制服啦～', '🧥', 'wh-locker');
            return true;
          }
          openMenu(() => ({
            targetId: 'station:warehouse_locker',
            titleEn: 'Staff Locker',
            titleZh: '员工更衣柜',
            icon: '🧥',
            languageMode: game.s.settings.languageMode,
            worldX: st.x,
            worldY: st.y - 56,
            actions: [
              {
                id: 'tidy_uniform',
                icon: '✨',
                en: 'Check Uniform',
                zh: '整理制服',
                variant: 'mint',
                onClick: () => {
                  game.audio.sparkle();
                  showBubbleAt(st.x, st.y - 68, 'Looking neat and ready!', '绿色围裙和工牌都整理得精神极啦！', '✨', 'wh-locker');
                },
              },
              {
                id: 'clock_out_locker',
                icon: '👋',
                en: 'Change Out (End Shift)',
                zh: '换回便装下班',
                variant: 'gold',
                onClick: () => {
                  releasePlayerCart(false);
                  seatSession?.standUp();
                  role = 'customer';
                  void session.cancel('cancelled');
                  game.audio.click();
                  showSuccessToast('👏 已在更衣柜换回便装下班啦！');
                  syncStatusSlot();
                  draw();
                },
              },
            ],
          }));
          return true;
        }
        if (stationId === 'warehouse_break_nook') {
          game.audio.sparkle();
          showBubbleAt(st.x, st.y - 56, 'Time for warm tea!', '员工休息角喝杯热茶、歇一歇吧～', '☕', 'wh-break');
          return true;
        }
        if (stationId === 'warehouse_supply_crates') {
          const lowSkus = MARKET_SKU_SLOTS.filter((s) => (shelfStocks[s.item.id] ?? 0) <= 2);
          const lowCarts = cartPool.rackCount <= 2 && cartPool.returnCount > 0;
          game.audio.click();
          if (!lowSkus.length && !lowCarts) {
            showBubbleAt(st.x, st.y - 66, 'All shelves and carts look full!', '货架商品和入口购物车都很充足哦！', '📋', 'wh-crates');
          } else {
            const parts: string[] = [];
            if (lowSkus.length) parts.push(`${lowSkus.length} 款商品待补货`);
            if (lowCarts) parts.push(`入口待补购物车（回收区有 ${cartPool.returnCount} 辆）`);
            showBubbleAt(st.x, st.y - 66, `${lowSkus.length} low items${lowCarts ? ', carts low' : ''}!`, parts.join('；'), '📋', 'wh-crates');
          }
          return true;
        }
        if (stationId === 'snack_counter') {
          game.audio.sparkle();
          showBubbleAt(st.x, st.y - 68, 'Warm snacks right here!', '简餐小吧台：热乎面包和点心随时欢迎享用！', '🥐', 'snack');
          return true;
        }
        if (stationId === 'exit_door' || stationId === 'entrance_door') {
          if (stationId === 'entrance_door' && (totalCartCount() > 0 || sim.hasEnteredSalesFloor())) {
            game.audio.gentle();
            toast('请从收银台结账后走出口大门回小镇哦！', 'gentle');
            return true;
          }
          if (role === 'employee') {
            game.audio.gentle();
            toast('先找阿阳老板结束打工再回小镇哦！', 'gentle');
            return true;
          }
          if (totalCartCount() > 0 && exitPermit !== 'paid' && !returnUnpaidAfterClosing()) {
            game.audio.gentle();
            toast('还有未付商品，先去阿阳收银台结账吧！', 'gentle');
            return true;
          }
          doorOpenId = stationId;
          game.audio.click();
          draw();
          scope.after(260, () => {
            if (runtime.lifecycle !== 'active' || doorOpenId !== stationId) return;
            const pose = sim.getPlayerPose();
            if (Math.hypot(pose.x - st.standX, pose.y - st.standY) > 6) {
              doorOpenId = null;
              draw();
              return;
            }
            preparePortalTransition(
              game.s.profile.characterId,
              'supermarket',
              stationId === 'exit_door' ? 'market_exit_door' : 'market_entry_door',
            );
            game.goScene('town', { preserveVoice: true });
          });
          return true;
        }
        if (stationId === 'warehouse_rack') {
          openWarehouseRackMenu();
          return true;
        }
        if (stationId === 'warehouse_trolley') {
          if (session.usingTrolley()) {
            session.toggleTrolley();
            game.audio.click();
            showSuccessToast('已停放补货手推车');
            draw();
            return true;
          }
          const trolleyRule = canPlayerUseRestockTrolley({ role, job: activeJob() });
          if (!trolleyRule.ok) {
            game.audio.gentle();
            showBubbleAt(st.x, st.y - 68, trolleyRule.messageEn, trolleyRule.messageZh, '🛒', 'trolley-rule');
            game.speakPrompt(trolleyRule.messageEn);
            return true;
          }
          if (!worldNpcs.requestMarketTrolley()) {
            const holderId = MARKET_STAFF_IDS.find(id => worldNpcs.marketTrolleyHeldBy(id));
            const holder = holderId ? sim.npcView(holderId) : null;
            if (holder) showBubbleAt(holder.x, holder.y - MARKET_HEAD_OFFSET, 'Returning the trolley.', '正在归还手推车。', '🛒', 'trolley-return');
            return true;
          }
          session.toggleTrolley();
          game.audio.click();
          showSuccessToast(session.usingTrolley() ? '🛒 推上补货手推车啦！单次最多可搬 8 件！' : '已停放补货手推车');
          draw();
          return true;
        }
        if (stationId === MARKET_SEWING_DRAWER.id) {
          openSewingDrawer(game, {
            quantity:id => cart.get('material:' + id)?.qty ?? 0,
            stock:id => shelfStocks[id] ?? 0,
            take:item => addToCart(pickupFor(item),1),
            putBack:item => returnOne(item,MARKET_SEWING_DRAWER),
          });
          return true;
        }
        if (stationId === 'stand_decor') {
          openDecorAndBagsMenu();
          return true;
        }
        if (stationId === 'dining_table') {
          openDiningMenu();
          return true;
        }
        if (stationId === 'water_dispenser') {
          waterCue.activate(true, 1400);
          hasEmptyCup = true;
          game.audio.sparkle();
          showBubbleAt(st.x, st.y - 68, 'Refreshing free water!', '接了一杯免费温水，真解渴！', '💧', 'water');
          game.speakPrompt('Refreshing water!');
          draw();
          return true;
        }
        if (stationId === 'trash_bin') {
          if (hasEmptyCup) {
            hasEmptyCup = false;
            diningFoodIcon = undefined;
            game.audio.pop();
            showBubbleAt(st.x, st.y - 54, 'Clean and tidy!', '空杯扔进垃圾桶啦，真讲卫生！', '♻️', 'trash');
            draw();
          } else {
            game.audio.click();
            showBubbleAt(st.x, st.y - 54, 'Trash bin for empty cups!', '这里只扔空杯和包装纸，不扔完好商品哦！', '♻️', 'trash');
          }
          return true;
        }
        if (stationId === 'cart_parking') {
          if (!hasCart) {
            toast('当前没有推购物车哦！', 'info');
            return true;
          }
          cartParked = !cartParked;
          game.audio.click();
          showSuccessToast(cartParked ? '🅿️ 购物车已停在餐饮停车位！' : '🛒 重新推起购物车！');
          draw();
          return true;
        }
        if (stationId.startsWith('restroom_toilet_')) {
          if (!restroomHalfAllowed(stationId)) return true;
          const seatSpec = marketSeatSpecForStation(stationId);
          if (seatSpec) openToiletMenu(stationId, seatSpec);
          return true;
        }
        if (stationId.startsWith('restroom_sink_')) {
          if (!restroomHalfAllowed(stationId)) return true;
          restroomActiveStationId = stationId;
          restroomCue.activate('sink', 1500);
          game.audio.sparkle();
          const sp = sim.getPlayerPose();
          showBubbleAt(sp.x, sp.y - MARKET_HEAD_OFFSET - 12, 'Wash my hands!', '把小手洗得香喷喷！', '🧼', 'rr');
          game.speakPrompt('Wash my hands!');
          draw();
          return true;
        }
        if (stationId.startsWith('restroom_dryer_')) {
          if (!restroomHalfAllowed(stationId)) return true;
          restroomActiveStationId = stationId;
          restroomCue.activate('dryer', 1200);
          game.audio.pop();
          const dp = sim.getPlayerPose();
          showBubbleAt(dp.x, dp.y - MARKET_HEAD_OFFSET - 12, 'Warm hand dryer!', '呼呼吹干小手啦！', '💨', 'rr');
          draw();
          return true;
        }
        if (st.hasDoor) {
          if (openStationIds.has(stationId)) openStationIds.delete(stationId);
          else openStationIds.add(stationId);
          game.audio.click();
          draw();
        }
        return true;
      },
    });
  };

  // ── 推车架固定槽位平滑推进 / 补位 + 店员推车入架地面平滑推进层（不重建 innerHTML） ──
  const cartDocks = CART_DOCK_IDS.map(id => ({
    id, canvas: null as SVGSVGElement | null, slots: [] as SVGGElement[],
    label: null as SVGTextElement | null, count: -1, positions: [] as number[], settled: false,
  }));

  const syncRackSlots = (dtMs: number): void => {
    if (!canvas?.isConnected) return;
    for (const dock of cartDocks) {
      if (dock.canvas !== canvas) {
        dock.canvas = canvas;
        dock.slots = Array.from(canvas.querySelectorAll<SVGGElement>(`[data-cart-dock="${dock.id}"] [data-market-rack-slot]`)).reverse();
        dock.label = canvas.querySelector<SVGTextElement>(`[data-cart-count="${dock.id}"] text`);
        dock.count = -1;
      }
      // A server reservation stays in the rack until the handoff actually begins.
      const raw = dock.id === 'cart_rack' ? cartPool.rackCount + Number(cartPickup?.phase === 'requesting') : cartPool.returnCount;
      const count = Math.min(MARKET_RACK_CAPACITY, Math.max(0, raw));
      const changed = dock.count !== count;
      if (changed) {
        const offset = dock.count - count;
        dock.positions = Array.from({ length: count }, (_, k) =>
          dock.count < 0 ? rackSlotLocalX(k) : dock.positions[k + offset] ?? rackSlotLocalX(0));
        dock.count = count;
        if (dock.label) dock.label.textContent = `× ${count}`;
        dock.slots.forEach((slot, k) => {
          slot.setAttribute('visibility', k < count ? 'visible' : 'hidden');
          slot.toggleAttribute('data-market-rack-cart', k < count);
        });
      } else if (dock.settled) continue;
      const next = motionOn() ? stepRackSlotPositions(dock.positions, count, dtMs) : dock.positions.map((_, k) => rackSlotLocalX(k));
      dock.settled = true;
      next.forEach((x, k) => {
        if (changed || x !== dock.positions[k]) dock.slots[k]?.setAttribute('transform', `translate(${x} 0)`);
        if (x !== rackSlotLocalX(k)) dock.settled = false;
      });
      dock.positions = next;
    }
  };

  const staffGlideNodes = new Map<string, SVGGElement>();
  const syncStaffCartGlides = (): void => {
    const glides = worldNpcs.marketStaffCartGlides();
    if (!glides.length && !staffGlideNodes.size) return;
    if (!canvas?.isConnected) return;
    const renderer = sim.getRenderer();
    const layer = renderer.getLayer('y-sorted');
    if (!layer) return;
    const alive = new Set(glides.map((g) => g.id));
    for (const [id, node] of staffGlideNodes) {
      if (!alive.has(id)) { node.remove(); staffGlideNodes.delete(id); }
    }
    for (const g of glides) {
      let node = staffGlideNodes.get(g.id);
      if (!node) {
        node = svgGroup(renderParkedCartArt(), {
          'data-market-staff-cart-glides': '', 'data-staff-cart-glide': g.id.replace(/[^a-zA-Z0-9_-]/g, ''), 'pointer-events': 'none',
        });
        staffGlideNodes.set(g.id, node);
      }
      if (node.parentNode !== layer) layer.appendChild(node);
      renderer.updatePartDepth(node, g.y);
      setAttrIfChanged(node, 'transform', `translate(${g.x.toFixed(2)} ${g.y.toFixed(2)})`, runtime.diagnostics);
    }
  };

  // ── 图8 真实收银传送带：商品从左往右滚动 → 扫码位 → POS 计数显示（价格与结账仍走原结算逻辑） ──
  let beltState: CheckoutBeltState = createCheckoutBeltState();
  let beltTotalPrice = 0;
  let beltHasPrices = false;
  let beltPreviewToken = 0;
  let beltPreviewActive = false;
  let beltRunning = false;
  let beltLastAmountText = '';
  let paintedBelt: CheckoutBeltState | undefined;
  let beltSlatsEl: SVGGElement | null = null;
  let beltItemsHostEl: SVGGElement | null = null;
  let beltPosAmountEl: SVGTextElement | null = null;
  const beltItemNodes = new Map<string, SVGGElement>();

  const bindBeltDom = (): boolean => {
    if (!canvas?.isConnected) return false;
    if (beltSlatsEl?.isConnected && beltItemsHostEl?.isConnected) return true;
    const slats = canvas.querySelector<SVGGElement>('[data-market-belt-slats]');
    const host = canvas.querySelector<SVGGElement>('[data-market-belt-items]');
    const pos = canvas.querySelector<SVGTextElement>('[data-market-pos-amount]');
    if (!slats || !host) return false;
    if (slats !== beltSlatsEl || host !== beltItemsHostEl) {
      paintedBelt = undefined;
      beltSlatsEl = slats;
      beltItemsHostEl = host;
      beltPosAmountEl = pos;
      beltItemNodes.clear();
      beltLastAmountText = '';
    } else {
      beltPosAmountEl = pos;
    }
    return true;
  };

  const paintCheckoutBelt = (dtMs: number): void => {
    // Allow the final stop to clear the receipt once, then skip even the binding checks.
    if (!beltRunning && !beltState.items.length && paintedBelt === beltState) return;
    if (!canvas?.isConnected) return;
    if (beltRunning && beltState.items.length && runtime.lifecycle === 'active') beltState = stepCheckoutBelt(beltState, dtMs, true);
    if (!bindBeltDom() || paintedBelt === beltState) return;
    paintedBelt = beltState;
    setAttrIfChanged(beltSlatsEl!, 'transform', `translate(${(-beltState.slatPhase).toFixed(2)} 0)`, runtime.diagnostics);
    const host = beltItemsHostEl!;
    const alive = new Set(beltState.items.map((it) => it.key));
    for (const [key, node] of beltItemNodes) {
      if (!alive.has(key)) { node.remove(); beltItemNodes.delete(key); }
    }
    for (const item of beltState.items) {
      let node = beltItemNodes.get(item.key);
      if (!node) {
        // 贴带面与居中：原画幅约 48 宽、中心 x=24、底边约 py=42；s=0.52 时 translate(-12.48, -21.84) 把中心映射到 x=0、底边映射到外层原点(皮带顶面 y=-85)
        node = svgGroup(`<g transform="translate(-12.48 -21.84) scale(0.52)">${item.artwork}</g>`, { 'data-belt-item': item.skuId.replace(/[^a-zA-Z0-9_-]/g, ''), 'data-gpu-subpart': '' });
        beltItemNodes.set(item.key, node);
        host.appendChild(node);
      }
      const x = checkoutBeltItemLocalX(item.progress);
      setAttrIfChanged(node, 'transform', `translate(${x.toFixed(2)} ${CHECKOUT_BELT_ITEM_Y - 4})`, runtime.diagnostics);
    }
    if (beltPosAmountEl) {
      const ratio = beltState.totalToScan > 0 ? beltState.scanned / beltState.totalToScan : 0;
      const amount = beltState.totalToScan > 0
        ? (beltHasPrices
          ? (beltState.scanned >= beltState.totalToScan ? beltTotalPrice : Math.min(beltTotalPrice, beltState.scannedValue))
          : Math.round(beltTotalPrice * ratio))
        : 0;
      const text = `¥${amount}`;
      if (text !== beltLastAmountText) {
        beltLastAmountText = text;
        beltPosAmountEl.textContent = text;
      }
    }
  };

  const startBeltForOrder = (
    lines: readonly { id: string; sku?: string; icon?: string; qty: number; price?: number }[],
    totalPrice: number,
  ): void => {
    const specs: CheckoutBeltItemSpec[] = [];
    lines.forEach((l, idx) => {
      const skuId = l.sku ?? l.id;
      const qty = Math.max(1, Math.min(6, Math.floor(l.qty)));
      for (let i = 0; i < qty && specs.length < 8; i++) {
        specs.push({
          key: `${idx}:${l.id}:${i}`,
          skuId,
          icon: l.icon ?? '🛍️',
          artwork: renderSkuProduct(skuId, l.icon ?? '🛍️'),
          price: l.price,
        });
      }
    });
    beltTotalPrice = totalPrice;
    beltHasPrices = specs.length > 0 && specs.some((sp) => (sp.price ?? 0) > 0);
    beltRunning = true;
    beltState = startCheckoutBelt(specs, beltState.slatPhase);
    for (const node of beltItemNodes.values()) node.remove();
    beltItemNodes.clear();
    paintCheckoutBelt(0);
  };

  const stopBelt = (): void => {
    beltPreviewToken += 1;
    beltPreviewActive = false;
    beltRunning = false;
    beltState = { ...createCheckoutBeltState(), slatPhase: beltState.slatPhase };
    for (const node of beltItemNodes.values()) node.remove();
    beltItemNodes.clear();
    paintCheckoutBelt(0);
  };

  // ── 稳定节点的局部更新（首次挂载构建整图，之后按状态只 patch 变化的子树） ──
  const stationStateKeys = new Map<string, string>();
  const skuStateKeys = new Map<string, string>();
  const stationArtNodes = new Map<string, SVGGElement>();
  const skuNodes = new Map<string, { node: SVGGElement; art: SVGGElement }>();

  const buildStationKey = (stationId: MarketStationId, pickupCount: number): string => {
    switch (stationId) {
      case 'entrance_door':
      case 'exit_door':
        return `${doorOpenId === stationId ? '1' : '0'}`;
      case 'locker_bank':
        return `${lockerBagCount}`;
      case 'cart_rack':
      case 'cart_return':
        // 固定槽位常驻 DOM，车辆增减只切 visibility / transform（平滑补入/补位），绝不重建 innerHTML
        return 'rack:fixed-slots';
      case 'sanitizer_station':
        return sanitizerCue.value === true ? '1' : '0';
      case 'warehouse_trolley':
        return trolleyAway ? 'borrowed' : 'parked';
      case 'cart_parking':
        return cartParked ? `occupied:${cartProductsKey}` : 'empty';
      case 'fridge_meat':
      case 'freezer_seafood':
      case 'fridge_dairy':
        return `${openStationIds.has(stationId) ? '1' : '0'}`;
      case 'checkout_counter':
        return scannerActive ? 'scanning' : 'idle';
      case 'pickup_counter':
        return `${pickupCount}`;
      case 'dining_table':
        return `${diningFoodIcon ?? ''}`;
      case 'water_dispenser':
        return waterCue.value === true ? '1' : '0';
      case 'restroom_toilet_m1':
      case 'restroom_toilet_m2':
      case 'restroom_toilet_w1':
      case 'restroom_toilet_w2':
      case 'restroom_sink_men':
      case 'restroom_dryer_men':
      case 'restroom_sink_women':
      case 'restroom_dryer_women': {
        return stationRestroomCueFor(stationId) ?? 'idle';
      }
      default:
        return 'static';
    }
  };

  const stationRestroomCueFor = (stationId: MarketStationId): 'toilet' | 'sink' | 'dryer' | ToiletUse | null => {
    if (toiletUse && seatSession?.active?.spec.stationId === stationId) return toiletUse;
    if (!restroomCue.value || restroomActiveStationId !== stationId) return null;
    if (stationId.startsWith('restroom_toilet_')) return restroomCue.value === 'toilet' ? 'toilet' : null;
    if (stationId.startsWith('restroom_sink_')) return restroomCue.value === 'sink' ? 'sink' : null;
    if (stationId.startsWith('restroom_dryer_')) return restroomCue.value === 'dryer' ? 'dryer' : null;
    return null;
  };

  const useInteriorDoor = (id: string): void => {
    cancelPointer();
    closeOverlays();
    releaseStationToken();
    waitLeoAtPost = false;
    runtime.actions.cancelActor('player', 'cancel');
    const point = sim.getPlayerPose();
    const stall = MARKET_RESTROOM_STALLS.find(s => s.opening.id === id);
    if (stall) {
      if (marketRoomsAt(point) !== stall.room) return;
      const [left, right] = stall.jambs;
      if (point.y < stall.opening.linePos && point.x >= left.x && point.x <= right.x + right.width) {
        sim.walkPlayerTo(stall.outside, { fixedStand: true, arrivalFacing: 'fixed', fixedFacing: 'down' });
      } else {
        handleStationClick(stall.stationId as MarketStationId);
      }
      return;
    }
    const gateId = MARKET_AUTO_DOOR_IDS.find(gate => gate === id);
    if (!gateId) return;
    const door = MARKET_GATE_OPENINGS[gateId];
    const towardPositive = point[door.axis] < door.linePos;
    sim.walkPlayerThroughDoor(gateId, towardPositive ? 1 : -1);
  };

  const drawPlayerLook = (): void => {
    const playerProp = currentPlayerProp();
    const job = role === 'employee' ? activeJob() : null;
    // 图6/员工推车：玩家补货员已拿（或已装上补货车）的具体 SKU 展开成 cargoSkus，交给公共 crate / trolley 画真实商品而非空白包裹箱
    const carriedLoad: Record<string, number> = {};
    if (job === 'stock_clerk') {
      const carried = session.task?.carried;
      if (carried) for (const [sku, count] of carried) if (count > 0) carriedLoad[sku] = count;
    }
    const cargoSkus = expandClerkCargoSkus(carriedLoad, 6);
    sim.setPlayerLook({
      look: { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit },
      uniform: role === 'employee' ? 'supermarket_staff' : undefined,
      prop: playerProp,
      equippedBags: equippedBagsViewOfSave(game.s),
      ...(playerProp === 'cart' && personalBagInCart ? { badge: 'bag-in-cart' as const } : {}),
      ...(cargoSkus.length > 0 ? { cargoSkus } : {}),
    });
  };

  const refreshRecipeSheet = (): void => {
    if (!recipeSheetBody) return;
    const list = cartRecipe;
    if (!list) {
      recipeSheet?.close();
      return;
    }
    const key = JSON.stringify(list);
    if (recipeSheetKey === key) return;
    recipeSheetKey = key;
    mount(recipeSheetBody,
      h('h3', null, label(list.recipeEn, list.recipeZh)),
      list.readyToCook ? h('p', { class: 'recipe-book-note is-ready' }, label('Ready to prep at home!', '食材齐啦，回家可以备菜！')) : null,
      renderRecipeShoppingRows(game, list),
    );
  };

  recipeBoard.append(candyBtn(label('Recipe list', '食谱清单'), 'cream', () => {
    if (!cartRecipe || recipeSheet) return;
    recipeSheetBody = h('section', { class: 'recipe-book-section market-recipe-sheet' });
    recipeSheet = openModal({
      titleContent: label('Recipe shopping list', '食谱购物清单'),
      closeContent: label('Fold list', '收起清单'),
      content: recipeSheetBody,
      kind: 'activity',
      onClose: () => { recipeSheet = null; recipeSheetBody = null; recipeSheetKey = ''; },
    });
    refreshRecipeSheet();
  }, { 'data-market-open-recipe': 'true', 'aria-haspopup': 'dialog' }));

  let recipeX = NaN, recipeY = NaN;
  const positionRecipeBoard = (): void => {
    if (!cartRecipe || !hasCart || viewedRoom) {
      if (!recipeBoard.hidden) recipeBoard.hidden = true;
      return;
    }
    const cargo = sim.cartCargoPoint(cartParked);
    if (!recipeChanged(cargo?.x, cargo?.y, recipeBoard.hidden)) return;
    const point = cargo ? runtime.worldToStagePct(cargo.x, cargo.y) : null;
    const visible = !!point && point.xPct > 4 && point.xPct < 96 && point.yPct > 16 && point.yPct < 92;
    if (recipeBoard.hidden === visible) recipeBoard.hidden = !visible;
    if (!visible || !point) return;
    const { stageW, stageH } = runtime.camera.metrics;
    const x = Math.round(point.xPct * stageW / 100);
    const y = Math.round(point.yPct * stageH / 100);
    if (x === recipeX && y === recipeY) return;
    recipeX = x;
    recipeY = y;
    recipeBoard.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    recipeBoard.classList.toggle('is-left', point.xPct > 70);
  };

  // ── 渲染：静态底图一次生成；人物由 SceneRenderer 管理；其余状态只做局部增量 patch ──
  const draw = () => {
    if (!root.isConnected) return;

    const { x: camX, y: camY, metrics } = runtime.camera;
    // 任务目标商品在货架上高亮：还差哪些，问会话手上的工单
    const highlightSkuIds = new Set<string>();
    const task = role === 'employee' ? session.task : null;
    if (task?.restock) {
      for (const l of task.restock.lines) {
        if ((task.delivered.get(l.skuId) ?? 0) < l.neededQty) highlightSkuIds.add(l.skuId);
      }
    } else if (task?.order) {
      for (const l of task.order.items) {
        if ((task.picked.get(l.item.id) ?? 0) < l.qty) highlightSkuIds.add(l.item.id);
      }
    }

    trolleyAway = session.usingTrolley() || worldNpcs.marketTrolleyInUse();
    sim.setParkedVehicles(!trolleyAway, cartParked);
    const physical = physicalOfSave(game.s);
    const pickupCount = stacksAtPickupCounter(physical, 'supermarket').length;
    cartRecipe = role === 'customer' ? recipeShoppingList(game, physical.selectedRecipeKey, physical) : null;
    const recipeNeeds = new Map<string, number>(cartRecipe?.lines.filter((line) => line.buy > 0).map((line) => [line.sku, line.buy]));
    refreshRecipeSheet();
    const displayProducts = projectCartProducts();
    const stationArtOpts = {
      openStationIds,
      cartRackCount: cartPool.rackCount,
      returnedCartCount: cartPool.returnCount,
      sanitizerActive: sanitizerCue.value === true,
      trolleyAway,
      cartParked,
      cartProducts: displayProducts,
      scannerActive,
      waterPouring: waterCue.value === true,
      restroomActive: null,
      diningFoodIcon,
      lockerOccupiedCount: lockerBagCount,
      pickupCount,
      doorOpenId,
    };
    // 主角：制服 / 购物车 / 真实装备的外观交给公共人物节点，只在变化时重画内层
    drawPlayerLook();
    sim.setCartProducts(displayProducts);
    positionRecipeBoard();

    // 增量路径：SVG 根节点与静态背景保持身份不变，仅按需 patch 变化子树
    if (canvas && canvas.isConnected) {
      for (const st of MARKET_STATIONS) {
        const key = buildStationKey(st.id, pickupCount);
        if (stationStateKeys.get(st.id) !== key) {
          stationStateKeys.set(st.id, key);
          sim.getRenderer().updateAppearance(`station:${st.id}`, key, () => renderMarketStationArtSVG(st.id, {
            ...stationArtOpts,
            restroomActive: stationRestroomCueFor(st.id),
          }));
        }
      }
      for (const slot of MARKET_SKU_SLOTS) {
        const stock = shelfStocks[slot.item.id] ?? 0;
        const isHighlighted = highlightSkuIds.has(slot.item.id);
        const recipeNeed = recipeNeeds.get(slot.item.id) ?? 0;
        const key = `${stock}|${isHighlighted ? '1' : '0'}|${recipeNeed}`;
        if (skuStateKeys.get(slot.item.id) !== key) {
          skuStateKeys.set(slot.item.id, key);
          const sku = skuNodes.get(slot.item.id);
          if (sku) {
            const { node: skuNode } = sku;
            skuNode.dataset.stock = String(stock);
            skuNode.dataset.recipeNeed = String(recipeNeed);
            skuNode.setAttribute('aria-label', marketSkuLabel(slot, recipeNeed));
            skuNode.classList.toggle('is-out', stock <= 0);
            skuNode.classList.toggle('is-task-target', isHighlighted);
            sim.getRenderer().updateAppearance(`sku:${slot.item.id}`, key,
              () => renderMarketSkuArtSVG(slot, stock, isHighlighted, recipeNeed));
          }
        }
      }
      rebindPressedFixture();
      sim.getRenderer().setCameraRect(runtime.getCameraViewRect(), true);
      syncRackSlots(0);
      paintCheckoutBelt(0);
      return;
    }

    if (canvas) {
      // Cancel pointer capture, while the shared cue follows its replacement.
      replacingFixtureNodes = true;
      try { cancelPointer(); } finally { replacingFixtureNodes = false; }
    }
    for (const off of drawOffs) off();
    drawOffs = [];

    const svg = svgNode(
      renderMarketSceneSVG({
        camX,
        camY,
        viewW: metrics.viewW,
        viewH: metrics.viewH,
        shelfStocks,
        ...stationArtOpts,
        restroomActiveFor: stationRestroomCueFor,
        highlightSkuIds,
        recipeNeeds,
      }),
    ) as SVGSVGElement;

    const old = canvasWrap.querySelector(':scope > svg.room-svg');
    if (old) old.replaceWith(svg);
    else canvasWrap.prepend(svg);
    canvas = svg;
    runtime.diagnostics.recordFullRebuild();

    stationStateKeys.clear();
    stationArtNodes.clear();
    for (const st of MARKET_STATIONS) {
      stationStateKeys.set(st.id, buildStationKey(st.id, pickupCount));
      const art = svg.querySelector<SVGGElement>(`[data-market-station="${st.id}"] > .market-station-art`);
      if (art) stationArtNodes.set(st.id, art);
    }
    skuNodes.clear();
    for (const node of svg.querySelectorAll<SVGGElement>('[data-market-sku]')) {
      const art = node.querySelector<SVGGElement>('[data-market-sku-art]');
      if (node.dataset.marketSku && art) skuNodes.set(node.dataset.marketSku, { node, art });
    }
    skuStateKeys.clear();
    for (const slot of MARKET_SKU_SLOTS) {
      skuStateKeys.set(slot.item.id, `${shelfStocks[slot.item.id] ?? 0}|${highlightSkuIds.has(slot.item.id) ? '1' : '0'}|${recipeNeeds.get(slot.item.id) ?? 0}`);
    }

    rebindPressedFixture();
    sim.attachSvg(svg);
    const renderer = sim.getRenderer();
    // Measure the full graphic once (including labels and floor shadows), with room for moving leaves and stock markers.
    for (const [id, artEl] of stationArtNodes) {
      const node = artEl.parentNode as SVGGElement;
      renderer.adoptStatic(`station:${id}`, node, {
        artEl, appearanceKey: stationStateKeys.get(id), padding: 32,
        onVisibilityChange: () => syncMarketFocus(node),
      });
    }
    for (const [id, { node, art }] of skuNodes) {
      renderer.adoptStatic(`sku:${id}`, node, {
        artEl: art, appearanceKey: skuStateKeys.get(id), padding: 16,
        onVisibilityChange: () => syncMarketFocus(node),
      });
    }
    // Register existing groups in place. Room visibility and the wall/floor paint order stay intact.
    const backdropParts = svg.querySelectorAll<SVGGElement>(
      '[data-market-wall-zone], [data-market-north-window], [data-market-pendant], [data-market-doormat], [data-market-dining-rug]',
    );
    backdropParts.forEach((node, index) => renderer.adoptStatic(`backdrop:${index}`, node));
    foreground = mountMarketForeground(svg, renderer);
    foreground.update(sim.getPlayerPose());
    renderer.flush();
    foreground.updateSeat(seatSession?.active?.spec.stationId);
    itemMotion.attachFxLayer(svg.querySelector<SVGGElement>('[data-layer="fx"]'));
    syncRackSlots(0);
    syncStaffCartGlides();
    paintCheckoutBelt(0);

    drawOffs.push(
      on(svg, 'keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const target = (event.target as Element).closest('[data-market-door],[data-market-station],[data-market-sku]');
        if (!target) return;
        event.preventDefault();
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      }),
      on(svg, 'click', (e) => {
        const t = e.target as Element | null;
        if (!t) return;
        cancelCartPickup();
        // 49 号 `3：点到人物、商品、设施或者只是关面板，都不是「点了空地」——照旧处理，但断开双击候选，
        //           不然紧接着点一下空地会被误认成双击
        const notGround = (): void => sim.clearGroundTaps();

        if (objectMenu.isOpen && !t.closest(MARKET_TAP_TARGET)) {
          notGround();
          releaseStationToken();
          closeOverlays();
          return;
        }
        const doorId = t.closest<SVGGElement>('[data-market-door]')?.dataset.marketDoor;
        if (doorId) {
          notGround();
          voiceQueue.inspect({ en: 'Door', zh: '门', ownership: 'public' });
          useInteriorDoor(doorId);
          return;
        }
        // NPC 的点击由公共投影层处理。
        if (t.closest(MARKET_ACTOR_TARGET)) {
          notGround();
          // A seated actor can cover the entire fixture. Reopen its own menu
          // through the same station dispatch, keeping the reservation intact.
          const seat = seatSession?.active?.spec;
          if (seat?.stationId && t.closest('[data-entity="player"]') && seatedStationMenuKind(seat.stationId, seat.stationId)) {
            handleStationClick(seat.stationId as MarketStationId);
          }
          return;
        }
        // 1) 点具体 SKU 商品
        const skuEl = t.closest<SVGGElement>('[data-market-sku]');
        if (skuEl?.dataset.marketSku) {
          notGround();
          inspectSku(skuEl.dataset.marketSku);
          approachSku(skuEl.dataset.marketSku);
          return;
        }
        // 2) 点任意站点设施
        const stEl = t.closest<SVGGElement>('[data-market-station]');
        if (stEl?.dataset.marketStation) {
          notGround();
          const station = MARKET_STATION_MAP.get(stEl.dataset.marketStation as MarketStationId);
          if (!station) return;
          const phrase = station.browseSpeechGroup ? voiceQueue.rotator.next(station.browseSpeechGroup) : null;
          const line = voiceQueue.inspect({ en: station.en, zh: station.zh, ownership: 'public', ...(phrase && { line: phrase }) });
          showBubbleAt(station.x, station.y - station.h, line.en, line.zh, station.icon, 'inspect');
          handleStationClick(station.id);
          return;
        }
        // 3) 点空白处关闭面板或沿二维地面行走（保留行进末段朝向，绝不反着看）
        if (objectMenu.isOpen) {
          notGround();
          releaseStationToken();
          closeOverlays();
          return;
        }
        if (canvas) {
          waitLeoAtPost = false;
          releaseStationToken();
          runtime.actions.cancelActor('player', 'cancel');
          const pt = runtime.clientToWorld(canvas, e, viewport?.current.rotationDeg ?? 0);
          if (pt) sim.groundTapTo(pt, indoorGroundTap(e, 'supermarket', viewport?.current));
        }
      }),
    );
  };

  return {
    mount(container: HTMLElement): void {
      mount(root, stageHost, recipeBoard, objectMenu.el, zoneNav.el, offscreenPlayer.el);
      mount(container, root);

      scope.own(registerRecipeCartSource(game, () => Object.fromEntries(
        [...cart.values()].filter((line) => line.kind === 'pantry').map((line) => [line.sku, line.qty]),
      )));
      scope.own(worldNpcs.bindMarketStock({
        shelfStocks,
        warehouseStocks,
        canRestock: (sku: string) => !session.task?.restock?.lines.some((line) => line.skuId === sku),
        onChanged: draw,
      }));
      scope.own(worldNpcs.bindMarketCarts({ pool: cartPool, onChanged: draw }));
      registerShopVisit(game, scope, 'supermarket', {
        onRegistered: (instance) => worldNpcs.beginMarketVisit(instance, game.content.npcs),

        // 59 号补充 1：每份登记答复交给打工会话——先挑出本店的打工任务（最新的一张，内容从会话记忆补回），再由宿主恢复工单 / 票 / 截止时刻；
        // 这次登记的会话结束（切换 / 退出 / 被接管）时宿主按 takeover 逆序释放
        serviceHost: {
          rehydrateFromVisit: (dto) => host.rehydrateFromVisit(session.enrichVisit(dto)),
          close: (reason) => session.close(reason),
        },
      });

      indoorControls = bindIndoorControls({
        scope,
        stage: () => canvas,
        rotation: () => viewport?.current.rotationDeg ?? 0,
        allowYPan: true,
        minCameraY: publicMinY,
        runtime,
        stageHit: (target) => {
          if (objectMenu.isOpen || hasOpenModal()) return 'backdrop';
          if (target.closest('[data-entity="player"]')) return seatSession?.active || checkoutLocked ? 'fixed' : 'player';
          const sku = target.closest<SVGGElement>('[data-market-sku]')?.dataset.marketSku;
          if (sku && canPlayerPushShoppingCart(role, hasCart, cartParked) && shelfStocks[sku] > 0 &&
              !cartPickup && !checkoutLocked && sim.isOpen()) return 'hold';
          return target.closest(MARKET_TAP_TARGET) || target.closest(MARKET_ACTOR_TARGET) ? 'fixed' : 'ground';
        },
        stageTapTarget: (target, stage) => {
          if (objectMenu.isOpen) return stage;
          return target.closest(MARKET_ACTOR_TARGET) ?? target.closest(MARKET_TAP_TARGET) ?? stage;
        },
        navigationTarget: (target) => {
          const button = target.closest<HTMLButtonElement>('button[data-zone-nav-target][aria-hidden="false"]');
          return button && !zoneNav.el.hidden && zoneNav.el.contains(button) ? button : null;
        },
        onStagePress: (target, hit) => {
          const fixture = target.closest<SVGGraphicsElement>('[data-market-station],[data-market-sku]');
          if (fixture || hit !== 'ground') sim.clearGroundTaps();
          if (fixture && !objectMenu.isOpen && !hasOpenModal()) pressFixture(fixture);
          else clearPressedTarget();
        },
        onStageDrag: (event, stage, claim, started, delta) => {
          if (started) {
            sim.clearGroundTaps();
            clearPressedTarget();
          }
          if (claim === 'camera_pan' && !viewedRoom) {
            preferredZoneId = null;
            runtime.panCameraByLogical(delta.x, delta.y, publicMinY);
          }
          if (claim === 'item_drag' || claim === 'hand_hold') {
            const at = runtime.clientToWorld(stage, event, viewport?.current.rotationDeg ?? 0);
            if (!at) return cancelPointer();
            if (claim === 'item_drag') return itemMotion.movePreview(at);
            if (started) {
              cancelCartPickup();
              releaseStationToken();
              runtime.actions.cancelActor('player', 'cancel');
              sim.startHandHold(at);
            } else sim.updateHandHold(at);
          }
        },
        onItemLift: pickupSku,
        onItemDrop: dropSku,
        onStageRelease: () => {
          clearHeldSku();
          sim.endHandHold();
        },
        onCancel: () => {
          clearHeldSku();
          clearPressedTarget();
          sim.endHandHold();
          sim.clearGroundTaps();
        },
      });

      viewport = new LandscapeViewportController({
        scope,
        onChange: (vp) => {
          cancelPointer();
          runtime.setViewport(vp.logicalW, vp.logicalH);
          measureNavClearance();
          sim.getRenderer().setCameraRect(runtime.getCameraViewRect(), true);
          syncNavAndIndicator();
        },
      });
      const initVp = viewport.current;
      runtime.setViewport(initVp.logicalW, initVp.logicalH);
      focusPublicCamera(MARKET_ZONE_FOCUS_POINTS.entrance[0].x, runtime.camera.metrics.viewH / 2, true);
      const navObserver = new MutationObserver(measureNavClearance);
      navObserver.observe(zoneNav.el, { childList: true, subtree: true });
      scope.own(() => navObserver.disconnect());
      measureNavClearance();
      runtime.onCommit(() => {
        const point = sim.getPlayerPose();
        const room = marketRoomsAt(point);
        if (room !== viewedRoom) {
          const hadRoom = viewedRoom !== null || room !== null;
          viewedRoom = room;
          root.dataset.marketRoom = room ?? 'main';
          zoneNav.el.hidden = Boolean(room);
          const { logicalW, logicalH } = viewport?.current ?? initVp;
          runtime.setViewport(logicalW, logicalH, marketCameraBoundsFor(room));
          if (!room) {
            preferredZoneId = null;
            focusPublicCamera(point.x, runtime.camera.metrics.viewH / 2, true);
          }
          sim.getRenderer().setCameraRect(runtime.getCameraViewRect(), true);
          measureNavClearance();
          if (hadRoom) sim.getRenderer().getPixiWorld()?.playTransitionVeil(340);
        }
        foreground?.update(point);
        for (const id of MARKET_AUTO_DOOR_IDS) foreground?.updateDoor(id, sim.doors.openness(id));
        if (room && room !== 'warehouse') {
          for (const { opening } of MARKET_RESTROOM_STALLS) foreground?.updateDoor(opening.id, sim.doors.openness(opening.id));
        }
        positionRecipeBoard();
      });

      scope.sub(onModalChange, () => {
        const modal = hasOpenModal();
        if (modal) {
          cancelPointer();
          cancelCartPickup();
        }
        sim.setPaused(modal);
      });
      scope.own(
        game.subscribe(() => {
          if (root.isConnected) {
            syncStatusSlot();
            draw();
          }
        }),
      );

      // 推车架槽位平滑补位 / 店员推进、收银传送带滚动：都挂在场景公共运行时上（页面隐藏自动冻结），不另起 rAF
      let scannerGlowAcc = 0;
      let mistAcc = 0;
      const pwTick = () => sim.getRenderer().getPixiWorld();
      scope.own(runtime.onTick((dtMs) => {
        paintCheckoutBelt(dtMs);
        const pw = pwTick();
        if (!pw) return;
        if (scannerActive && !viewedRoom) {
          scannerGlowAcc += dtMs;
          if (scannerGlowAcc >= 180) {
            scannerGlowAcc = 0;
            pw.worldFx.emitGlowPulse(MARKET_CHECKOUT_WORKSPACE.scanner.x, MARKET_CHECKOUT_WORKSPACE.scanner.y - 4, { color: 0x62f4a8, scale: 0.85, lifeMs: 420, alpha: 0.85 });
          }
        } else scannerGlowAcc = 0;
        // 冷链柜极轻冷气微雾（仅镜头附近冷柜，低频低开销）
        if (!viewedRoom) {
          mistAcc += dtMs;
          if (mistAcc >= 480) {
            mistAcc = 0;
            const vb = pw.currentViewWorldBox;
            for (const cid of ['fridge_meat', 'freezer_seafood', 'fridge_dairy'] as const) {
              const st = MARKET_STATION_LAYOUT[cid];
              if (!st || st.at.x < vb.minX - 40 || st.at.x > vb.maxX + 40 || st.at.y < vb.minY - 60 || st.at.y > vb.maxY + 80) continue;
              pw.worldFx.emitSteam(st.at.x - 34, st.at.y - 6, { scale: 0.75, alpha: 0.13, color: 0xe6f8ff });
              pw.worldFx.emitSteam(st.at.x + 28, st.at.y - 10, { scale: 0.7, alpha: 0.12, color: 0xe6f8ff });
            }
          }
        }
      }));
      scope.own(runtime.onCommit((dtMs) => {
        syncRackSlots(dtMs);
        syncStaffCartGlides();
      }));

      runtime.enter();
      syncStatusSlot();
      draw();
      syncNavAndIndicator();
    },

    unmount(): void {
      recipeSheet?.close();
      cancelCartPickup();
      cancelPointer();
      waitLeoAtPost = false;
      releaseStationToken();
      for (const off of drawOffs) off();
      drawOffs = [];
      closeOverlays();
      // 先停会话对宿主事件的监听：scope 销毁时宿主的离场回滚照样逆序释放工位 / 顾客（释放回调绑在资源包上），不再往场景里发通知
      session.dispose();
      sim.dispose();
      runtime.dispose();
      scope.dispose();
    },
  };
}
