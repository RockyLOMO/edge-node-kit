/**
 * 48 号 §5 / §11.1：公交站面板的配置（全部走 47 号的公共 EntityInteractionPanel.activate，不另造弹层）。
 *
 * 四页：lines（双线站先选线路）→ destinations（选目的站）→ waiting（排队等车，显示下一班 ETA）→
 * boarding（车停稳开门：现金 / 刷卡）；另有接司机班用的「坐上驾驶座」。
 * - 目的站只列「这一站之后按行驶顺序能到的站」，来源是 core/scene/busRideFlow 的纯函数，永远不含当前站；
 * - 付款永远是两个要用户自己点的动作：面板一定展开，不存在「只有一个动作所以直接执行」的路径，更不会自动付款；
 *   没卡 / 卡空 / 钱不够时对应动作禁用，原因写进动作文字和提醒条；
 * - 离线：离线提醒条 + 两个付款动作都禁用，仍显示最后一次知道的余额；
 * - 收班后：只剩一条禁用的状态行——公共分派只给「站名 + 状态」轻提示，不弹面板。
 * 这里只拼 ObjectMenuConfig：不碰存档、网络和车辆模拟，也不在这里决定能不能上车。
 */
import type { LanguageMode, ObjectMenuAction, ObjectMenuConfig, ObjectMenuIcon } from '../interaction/objectActionMenu';
import { BUS_CASH_FARE } from '../../../../../shared/bus_company/bus';
import { formatMinuteOfDay } from '../../../../../shared/clock/worldSchedule';
import { BUS_ROUTE_SEEDS, BUS_SERVICE, BUS_STOP_SEEDS, type BusRouteId, type BusStopId } from '../../../core/scene/bus_company/busContracts';
import { busDestinationsFrom, busLinesAt } from '../../../core/scene/bus_company/busRideFlow';

export type BusStopPanelView = 'lines' | 'destinations' | 'waiting' | 'boarding';
export type BusPayPanelMode = 'cash' | 'card';

/** 付款面板要显示的事实（场景从钱包、公交卡投影读出来；离线时是最后一次知道的值） */
export interface BusStopPanelFacts {
  readonly offline: boolean;
  /** 公交服务是否在营运时段 */
  readonly serviceOpen: boolean;
  readonly walletCoins: number;
  /** 公交卡剩余次数；没有卡为 null */
  readonly cardRides: number | null;
}

/** 面板挂靠的真实目标（站牌 / 线路牌 / 候车亭，或被点的那辆车） */
export interface BusPanelTarget {
  readonly targetId: string;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldWidth: number;
  readonly worldHeight: number;
}

export interface BusStopPanelHandlers {
  readonly onAskAboutPark?: () => void;
  readonly onChooseLine: (routeId: BusRouteId) => void;
  readonly onChooseDestination: (toStop: BusStopId) => void;
  readonly onStopWaiting: () => void;
  readonly onPay: (mode: BusPayPanelMode) => void;
}

/** 车还有多久到：不到这个时间就说「车来啦」 */
export const BUS_ETA_SOON_MS = 15_000;

const stopOf = (stopId: BusStopId) => BUS_STOP_SEEDS.find((s) => s.id === stopId) ?? BUS_STOP_SEEDS[0];
const routeOf = (routeId: BusRouteId) => BUS_ROUTE_SEEDS.find((r) => r.id === routeId) ?? BUS_ROUTE_SEEDS[0];
const lineNo = (routeId: BusRouteId): string => routeId.replace(/^bus_/, '');
/** 线路的名字：1 · Town Loop（英文主、中文小，面板与 HUD 共用同一份写法） */
const lineEn = (routeId: BusRouteId): string => `Line ${lineNo(routeId)} · ${routeOf(routeId).en}`;
const lineZh = (routeId: BusRouteId): string => `${lineNo(routeId)} 路 · ${routeOf(routeId).zh}`;

/** 线路色块图标（和车身上的线路号同一主色） */
export function busLineBadgeSvg(routeId: BusRouteId): string {
  return `<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><rect x="1" y="1" width="20" height="20" rx="6" fill="${routeOf(routeId).color}" stroke="#FFFFFF" stroke-width="1.6"/><text x="11" y="15.6" text-anchor="middle" font-size="13" font-weight="900" fill="#0F2A4A" font-family="var(--font-cute)" data-artwork-text="true">${lineNo(routeId)}</text></svg>`;
}

export function busLineBadge(routeId: BusRouteId): ObjectMenuIcon {
  return { svg: busLineBadgeSvg(routeId) };
}

/** 下一班车的到站文案（纯函数：ETA 毫秒 → 双语短句） */
export function busEtaText(etaMs: number | null): { readonly en: string; readonly zh: string } {
  if (etaMs === null || !Number.isFinite(etaMs)) return { en: 'No more buses today', zh: '今天没有车了' };
  if (etaMs < BUS_ETA_SOON_MS) return { en: 'Arriving now', zh: '马上到站' };
  if (etaMs < 60_000) return { en: `Coming in ${Math.ceil(etaMs / 1000)} s`, zh: `${Math.ceil(etaMs / 1000)} 秒后到站` };
  return { en: `Coming in ${Math.ceil(etaMs / 60_000)} min`, zh: `${Math.ceil(etaMs / 60_000)} 分钟后到站` };
}

interface PanelArgs {
  readonly view: BusStopPanelView;
  readonly stopId: BusStopId;
  readonly routeId: BusRouteId | null;
  readonly toStop: BusStopId | null;
  /** 这一站所选线路下一班车的到站用时；今天不再有车为 null */
  readonly etaMs: number | null;
  readonly facts: BusStopPanelFacts;
  readonly languageMode: LanguageMode;
  readonly target: BusPanelTarget;
  readonly onListenNoun: () => void;
  readonly onClose: () => void;
  readonly handlers: BusStopPanelHandlers;
}

/** 公交站的某一页面板 */
export function busStopPanel(a: PanelArgs): ObjectMenuConfig {
  const stop = stopOf(a.stopId);
  const base = {
    targetId: a.target.targetId,
    worldX: a.target.worldX,
    worldY: a.target.worldY,
    worldWidth: a.target.worldWidth,
    worldHeight: a.target.worldHeight,
    titleEn: `${stop.en} Bus Stop`,
    titleZh: `${stop.zh}公交站`,
    languageMode: a.languageMode,
    // 端到端定位：面板根元素上写着这是哪一站的哪一页（只在面板打开期间存在）
    dataAttrs: { 'data-bus-stop-panel': a.view, 'data-bus-stop': a.stopId },
    onListenNoun: a.onListenNoun,
    onClose: a.onClose,
  };
  // 收班后（营业时段之外，时段读 BUS_SERVICE——59 号 §5.2：时刻由 shared 营业表派生，文案用 formatMinuteOfDay 拼，不写死）：只剩一条禁用的状态行，公共分派只给轻提示
  if (!a.facts.serviceOpen && a.view !== 'boarding') {
    const openText = formatMinuteOfDay(BUS_SERVICE.openMinute);
    const closeText = formatMinuteOfDay(BUS_SERVICE.closeMinute);
    return {
      ...base,
      icon: '🚏',
      subtitleEn: `Service closed · Buses run ${openText} – ${closeText}`,
      subtitleZh: `已收班 · 公交 ${openText} – ${closeText} 运行`,
      actions: [{ id: 'service_closed', icon: '🚌', en: 'Service Closed', zh: '已经收班', disabled: true, onClick: () => undefined }],
    };
  }
  if (a.view === 'lines') {
    return {
      ...base,
      icon: '🚏',
      subtitleEn: 'Two buses stop here',
      subtitleZh: '有两路车经过这一站',
      actions: busLinesAt(a.stopId).map((r) => ({
        id: `line_${r.id}`,
        icon: busLineBadge(r.id),
        en: lineEn(r.id),
        zh: lineZh(r.id),
        // 选线路之后接着选目的站：面板保持展开
        kind: 'navigate' as const,
        onClick: () => a.handlers.onChooseLine(r.id),
      })),
    };
  }
  if (a.view === 'destinations') {
    if (!a.routeId) return { ...base, icon: '🚏', actions: [] };
    const stops: ObjectMenuAction[] = busDestinationsFrom(a.routeId, a.stopId).map((to) => ({
      id: `to_${to}`,
      icon: '🚏',
      en: stopOf(to).en,
      zh: stopOf(to).zh,
      onClick: () => a.handlers.onChooseDestination(to),
    }));
    if (a.handlers.onAskAboutPark && a.stopId !== 'bus_park') stops.push({
      id: 'ask_park', icon: '🌳', en: 'To the park?', zh: '到公园吗？', kind: 'navigate', onClick: a.handlers.onAskAboutPark,
    });
    return {
      ...base,
      icon: busLineBadge(a.routeId),
      subtitleEn: lineEn(a.routeId),
      subtitleZh: lineZh(a.routeId),
      actions: stops,
    };
  }
  if (a.routeId && a.toStop) {
    const to = stopOf(a.toStop);
    if (a.view === 'waiting') {
      const eta = busEtaText(a.etaMs);
      return {
        ...base,
        icon: busLineBadge(a.routeId),
        subtitleEn: `${lineEn(a.routeId)} → ${to.en}`,
        subtitleZh: `${lineZh(a.routeId)} → ${to.zh}`,
        actions: [
          // 到站信息是一行只读状态（禁用动作），旁边留一个「不等了」
          { id: 'next_bus', icon: '🚌', en: eta.en, zh: eta.zh, disabled: true, onClick: () => undefined },
          { id: 'stop_waiting', icon: '✋️', en: 'Stop Waiting', zh: '不等了', onClick: a.handlers.onStopWaiting },
        ],
      };
    }
    return boardingPanel(a, base, to.en, to.zh);
  }
  // 目的站还没选到（流程被打断）：只留站名
  return { ...base, icon: '🚏', actions: [] };
}

/** 上车付款：现金 3 币 / 刷卡扣 1 次；两个动作并存，面板一定展开，付款只由用户的那一下点击发起 */
function boardingPanel(
  a: PanelArgs,
  base: Pick<ObjectMenuConfig, 'targetId' | 'worldX' | 'worldY' | 'worldWidth' | 'worldHeight' | 'languageMode' | 'onListenNoun' | 'onClose'>,
  toEn: string,
  toZh: string,
): ObjectMenuConfig {
  const { offline, walletCoins, cardRides } = a.facts;
  const hasCard = cardRides !== null;
  const cardOk = !offline && hasCard && (cardRides as number) > 0;
  const cashOk = !offline && walletCoins >= BUS_CASH_FARE;
  const line = a.routeId as BusRouteId;
  const wallet = `Wallet ${walletCoins} coin${walletCoins === 1 ? '' : 's'}`;
  const walletZh = `钱包 ${walletCoins} 币`;
  const card = hasCard ? `Card ${cardRides} ride${cardRides === 1 ? '' : 's'} left` : 'No bus card yet';
  const cardZh = hasCard ? `公交卡剩 ${cardRides} 次` : '还没有公交卡';
  // 提醒条：离线 / 缺什么 / 正常时报余额（离线时显示的是最后一次知道的余额）
  const banner = offline
    ? { tone: 'offline' as const, en: `Offline · ${wallet} · ${card}`, zh: `离线 · ${walletZh} · ${cardZh}` }
    : !hasCard
      ? { tone: 'warn' as const, en: `${wallet} · Get a bus card at the Bus Company`, zh: `${walletZh} · 可以去公交公司办一张公交卡` }
      : !cardOk
        ? { tone: 'warn' as const, en: `${wallet} · Card is empty (top up at the Bus Company)`, zh: `${walletZh} · 卡里没有次数了，可以去公交公司充值` }
        : !cashOk
          ? { tone: 'warn' as const, en: `${wallet} · A ticket is ${BUS_CASH_FARE} coins · ${card}`, zh: `${walletZh} · 单程票 ${BUS_CASH_FARE} 币 · ${cardZh}` }
          : { tone: 'info' as const, en: `${wallet} · ${card}`, zh: `${walletZh} · ${cardZh}` };
  const cashEn = walletCoins >= BUS_CASH_FARE ? `Pay cash · ${BUS_CASH_FARE} coins` : `Need ${BUS_CASH_FARE} coins`;
  const cardEn = !hasCard ? 'No bus card' : cardRides === 0 ? 'Card is empty' : `Pay by card · ${cardRides} ride${cardRides === 1 ? '' : 's'}`;
  const cardLabelZh = !hasCard ? '还没有公交卡' : cardRides === 0 ? '卡里没次数了' : `刷卡 · 剩 ${cardRides} 次`;
  const actions: ObjectMenuAction[] = [
    {
      id: 'pay_cash', icon: '💰', variant: 'gold', disabled: !cashOk,
      en: cashEn, zh: cashOk ? `付现金 · ${BUS_CASH_FARE} 币` : '星星币不够',
      onClick: () => a.handlers.onPay('cash'),
    },
    {
      id: 'pay_card', icon: '💳', variant: 'gold', disabled: !cardOk,
      en: cardEn, zh: cardLabelZh,
      onClick: () => a.handlers.onPay('card'),
    },
  ];
  return {
    ...base,
    titleEn: `Bus ${lineNo(line)}`,
    titleZh: `${lineNo(line)} 路公交`,
    icon: '🚌',
    subtitleEn: `To ${toEn} · Get on the bus`,
    subtitleZh: `去${toZh} · 请上车`,
    banner,
    // 付款方式要读全：文字长时折成两行
    wrapLabels: true,
    actions,
  };
}

/** 接司机班：车已在车位上待命（或停在公交公司站），点车身 → 只有一件事：坐上驾驶座（单动作直达） */
export function busDriverSeatPanel(a: {
  readonly busId: string;
  readonly routeId: BusRouteId;
  readonly languageMode: LanguageMode;
  readonly target: BusPanelTarget;
  readonly onListenNoun: () => void;
  readonly onTakeSeat: () => void;
}): ObjectMenuConfig {
  return {
    targetId: a.target.targetId,
    worldX: a.target.worldX,
    worldY: a.target.worldY,
    worldWidth: a.target.worldWidth,
    worldHeight: a.target.worldHeight,
    titleEn: `Bus ${lineNo(a.routeId)}`,
    titleZh: `${lineNo(a.routeId)} 路公交`,
    icon: '🚌',
    subtitleEn: `${lineEn(a.routeId)} · You are the driver now`,
    subtitleZh: `${lineZh(a.routeId)} · 现在你来开车`,
    languageMode: a.languageMode,
    onListenNoun: a.onListenNoun,
    actions: [{ id: 'take_driver_seat', icon: '🚍', en: 'Take the Driver Seat', zh: '坐上驾驶座', variant: 'pink', onClick: a.onTakeSeat }],
  };
}

/** 司机任务还没轮到这辆车：点了别的车只给「去哪儿等」的轻提示（全部禁用 → 不弹面板） */
export function busDriverWaitPanel(a: {
  readonly languageMode: LanguageMode;
  readonly target: BusPanelTarget;
  readonly hintEn: string;
  readonly hintZh: string;
  readonly onListenNoun: () => void;
}): ObjectMenuConfig {
  return {
    targetId: a.target.targetId,
    worldX: a.target.worldX,
    worldY: a.target.worldY,
    worldWidth: a.target.worldWidth,
    worldHeight: a.target.worldHeight,
    titleEn: 'Not Your Bus',
    titleZh: '还不是你的车',
    icon: '🚌',
    subtitleEn: a.hintEn,
    subtitleZh: a.hintZh,
    languageMode: a.languageMode,
    onListenNoun: a.onListenNoun,
    actions: [{ id: 'wait_for_bus', icon: '⏳️', en: 'Wait for Your Bus', zh: '等你的车来', disabled: true, onClick: () => undefined }],
  };
}
