/**
 * 48 号 §7 / §11.4：司机半自动模式的 HUD（玩家坐在驾驶座上时，顶部居中的驾驶卡）。
 *
 * - 五个意图按钮：Start / Stop at Station / Open Door / Close Door / Depart。车辆仍由公共状态机和
 *   防碰撞守卫驱动，按钮只是下达意图；被拒绝时只说提示语，不判失败（由控制器处理）；
 * - 跟车视角开关与乘车时共用同一个开关类；接车默认开，拖镜头即松开；
 * - 车内小视图里主角坐在驾驶座（司机制服 + 握方向盘手势），宠物坐客座；
 * - 还没轮到自己上车时只显示一条状态条（「去车库门口等」/「去公交公司站等」），不占地方。
 * 这里不碰存档、网络和车辆模拟：按钮把意图交回给小镇的公交控制器。
 */
import type { BusDriverCommand, BusRouteId, BusVehicleState } from '../../../core/scene/bus_company/busContracts';
import { h, mount } from '../../dom';
import { candyBtn } from '../../feedback';
import type { LanguageMode } from '../interaction/objectActionMenu';
import type { SceneScope } from '../../scope';
import { busLineBadgeSvg } from './busPanels';
import { BusFollowToggle, BusText, busCabinMarkup, type BusCabinArt, type BusChipArgs } from './busRideHud';

export type BusDriverHudState = 'none' | 'awaiting' | 'ready' | 'driving';

const COMMAND_LABELS: ReadonlyArray<{ readonly cmd: BusDriverCommand; readonly en: string; readonly zh: string }> = [
  { cmd: 'start', en: 'Start', zh: '启动' },
  { cmd: 'stop_at_station', en: 'Stop at Station', zh: '靠站停车' },
  { cmd: 'open_door', en: 'Open Door', zh: '开门' },
  { cmd: 'close_door', en: 'Close Door', zh: '关门' },
  { cmd: 'depart', en: 'Depart', zh: '出发' },
];

/** 司机下一句该做什么（纯函数：车辆状态 → 双语短句）。yielding = 正在礼让行人 / 车辆 / 路口 */
export function busDriverStatusText(v: Pick<BusVehicleState, 'phase' | 'doorOpen' | 'speed' | 'atStop'>, yielding: boolean): { readonly en: string; readonly zh: string } {
  if (yielding && v.speed <= 0 && (v.phase === 'cruise' || v.phase === 'slow' || v.phase === 'stopped' || v.phase === 'depart')) {
    return { en: 'Waiting for the road to be clear.', zh: '正在等前面的路空出来。' };
  }
  switch (v.phase) {
    case 'parked':
    case 'ready':
      return { en: 'In the depot. Press Start to begin your loop.', zh: '车在车库里：点「启动」开始跑这一圈。' };
    case 'boarding':
      return v.doorOpen
        ? { en: 'Doors are open. Close the doors, then depart.', zh: '车门开着：先关门，再出发。' }
        : { en: 'At the station. Open the doors, or depart.', zh: '靠站了：可以开门，或者直接出发。' };
    case 'approach':
      return { en: 'Slowing down for the station.', zh: '正在进站减速。' };
    case 'depart':
      // 司机模式下到站停稳后车门不会自己开：车停在这站等司机开门或出发（不在站上的 depart 是等路空）
      return v.atStop
        ? { en: 'At the station. Open the doors, or depart.', zh: '靠站了：可以开门，或者直接出发。' }
        : { en: 'Leaving the station.', zh: '正在离站。' };
    case 'returning':
      return { en: 'Heading back to the depot.', zh: '正在回车库。' };
    case 'slow':
    case 'stopped':
      return { en: 'Slowing down. Stop at the station when a bus stop is near.', zh: '正在减速：看到站牌时点「靠站停车」。' };
    default:
      return { en: 'Driving. Stop at the station when a bus stop is near.', zh: '行驶中：看到站牌时点「靠站停车」。' };
  }
}

export class BusDriverHud {
  readonly el: HTMLElement;
  readonly follow: BusFollowToggle;
  private readonly card: HTMLElement;
  private readonly cabin: HTMLElement = h('div', { class: 'bus-cabin', 'data-driving': 'driver' });
  private readonly cabinArt: HTMLElement = h('div', { class: 'bus-cabin-art' });
  private readonly cabinPlayer: HTMLElement = h('div', { class: 'bus-cabin-actor bus-cabin-player' });
  private readonly cabinPet: HTMLElement = h('div', { class: 'bus-cabin-actor bus-cabin-pet' });
  private readonly badge: HTMLElement = h('span', { class: 'bus-hud-badge', 'aria-hidden': 'true' });
  private readonly title: BusText;
  private readonly status: BusText;
  private readonly chipHost: HTMLElement = h('div', { class: 'bus-chips' });
  private readonly lang: () => LanguageMode;
  private chip: { el: HTMLElement; text: BusText; key: string } | null = null;
  private state: BusDriverHudState = 'none';
  private cabinKey = '';
  private badgeKey = '';
  private routeId: BusRouteId | null = null;

  constructor(opts: {
    readonly scope: SceneScope;
    readonly lang: () => LanguageMode;
    readonly onCommand: (cmd: BusDriverCommand) => void;
    readonly onToggleFollow: (next: boolean) => void;
  }) {
    this.lang = opts.lang;
    this.follow = new BusFollowToggle(opts.lang, opts.onToggleFollow);
    this.title = new BusText(opts.lang, 'bus-hud-route');
    this.status = new BusText(opts.lang, 'bus-hud-status');
    const commands = h(
      'div',
      { class: 'bus-driver-actions' },
      ...COMMAND_LABELS.map((c) => {
        const label = new BusText(opts.lang, 'bus-btn-label');
        label.set(c.en, c.zh);
        return candyBtn(label.el, c.cmd === 'start' || c.cmd === 'depart' ? 'pink' : 'cream', () => opts.onCommand(c.cmd), {
          class: 'btn-sm bus-driver-btn',
          'data-bus-driver-cmd': c.cmd,
          'aria-label': `${c.en} ${c.zh}`,
        });
      }),
    );
    this.cabin.append(this.cabinArt, this.cabinPet, this.cabinPlayer);
    this.card = h(
      'div',
      { class: 'bus-hud-card bus-driver-card', hidden: true },
      h('div', { class: 'bus-hud-head' }, this.badge, this.title.el, h('span', { class: 'bus-hud-status-wrap', role: 'status' }, this.status.el)),
      h('div', { class: 'bus-hud-body' }, this.cabin, h('div', { class: 'bus-driver-commands' }, commands, this.follow.el)),
    );
    this.el = h(
      'div',
      {
        class: 'bus-hud bus-driver-hud',
        'data-bus-hud': 'driver',
        'data-bus-driver-hud': 'true',
        'data-driver-state': 'none',
        role: 'region',
        'aria-label': 'Bus driver 公交车司机',
        hidden: true,
      },
      this.chipHost,
      this.card,
    );
    opts.scope.own(() => this.hide());
  }

  get driverState(): BusDriverHudState {
    return this.state;
  }

  setHudBottom(px: number): void {
    this.el.style.setProperty('--bus-hud-top', `${Math.max(40, Math.min(96, Math.round(px))) + 8}px`);
  }

  hide(): void {
    this.setState('none');
    this.card.hidden = true;
    this.hideChip();
  }

  /** 还没轮到上车：只有一条状态条 */
  showChip(state: Exclude<BusDriverHudState, 'none' | 'driving'>, a: BusChipArgs): void {
    this.setState(state);
    this.card.hidden = true;
    const key = `${a.icon}|${a.en}|${a.zh}`;
    if (!this.chip) {
      this.chip = {
        el: h('div', { class: 'bus-chip', 'data-bus-chip': 'driver', role: 'status' }, h('span', { class: 'bus-chip-ico', 'aria-hidden': 'true' })),
        text: new BusText(this.lang, 'bus-chip-text'),
        key: '',
      };
    }
    if (this.chip.key !== key) {
      this.chip.key = key;
      this.chip.el.firstElementChild!.textContent = a.icon;
      this.chip.text.set(a.en, a.zh);
      mount(this.chip.el, this.chip.el.firstElementChild!, this.chip.text.el);
    }
    if (this.chip.el.parentNode !== this.chipHost) this.chipHost.appendChild(this.chip.el);
  }

  hideChip(): void {
    this.chip?.el.remove();
  }

  /** 坐在驾驶座上：驾驶卡（文字与车内小视图都是变了才写） */
  showDriving(a: { readonly routeId: BusRouteId; readonly statusEn: string; readonly statusZh: string; readonly cabin: BusCabinArt }): void {
    this.setState('driving');
    this.hideChip();
    this.card.hidden = false;
    if (this.badgeKey !== a.routeId) {
      this.badgeKey = a.routeId;
      this.badge.innerHTML = busLineBadgeSvg(a.routeId);
    }
    if (this.routeId !== a.routeId) {
      this.routeId = a.routeId;
      this.el.dataset.driverRoute = a.routeId;
    }
    this.title.set('You are the driver', '你是司机');
    this.status.set(a.statusEn, a.statusZh);
    if (this.cabinKey !== a.cabin.key) {
      this.cabinKey = a.cabin.key;
      this.cabin.dataset.doorOpen = a.cabin.doorOpen ? 'true' : 'false';
      this.cabinArt.innerHTML = busCabinMarkup(a.cabin);
      this.cabinPlayer.innerHTML = a.cabin.playerSvg;
      this.cabinPet.innerHTML = a.cabin.petSvg ?? '';
      this.cabinPet.hidden = !a.cabin.petSvg;
    }
  }

  private setState(state: BusDriverHudState): void {
    this.state = state;
    this.el.dataset.driverState = state;
    this.el.hidden = state === 'none';
  }
}
