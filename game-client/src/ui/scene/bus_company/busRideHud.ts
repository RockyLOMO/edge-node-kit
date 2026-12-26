/** Passenger room and route, waiting chips and shared driver controls. The host owns the bus. */
import { BUS_ROUTE_SEEDS, BUS_STOP_SEEDS, type BusStopId, type BusRouteId } from '../../../core/scene/bus_company/busContracts';
import { h, mount } from '../../dom';
import { candyBtn } from '../../feedback';
import type { LanguageMode } from '../interaction/objectActionMenu';
import type { SceneScope } from '../../scope';
import { busLineBadgeSvg } from './busPanels';

export type BusRideHudState = 'none' | 'waiting' | 'aboard' | 'alighting' | 'leftover';

export interface BusChipArgs {
  readonly icon: string;
  readonly en: string;
  readonly zh: string;
  readonly actionEn?: string;
  readonly actionZh?: string;
  readonly onAction?: () => void;
}

/** 双语文本（英文主、中文小）：同一对节点反复改字，没变不写 DOM；语言模式变了只调顺序（乘车 / 司机 HUD 共用） */
export class BusText {
  readonly el: HTMLElement;
  private en = '';
  private zh = '';
  private mode: LanguageMode | null = null;
  private readonly enEl = h('span', { lang: 'en' });
  private readonly zhEl = h('span', { lang: 'zh-CN' });

  constructor(private readonly lang: () => LanguageMode, cls: string) {
    this.el = h('span', { class: `bilingual-label ${cls}` }, this.enEl, this.zhEl);
  }

  set(en: string, zh: string): void {
    if (en !== this.en) {
      this.en = en;
      this.enEl.textContent = en;
    }
    if (zh !== this.zh) {
      this.zh = zh;
      this.zhEl.textContent = zh;
    }
    const mode = this.lang();
    if (mode === this.mode) return;
    this.mode = mode;
    mount(this.el, ...(mode === 'en' ? [this.enEl] : mode === 'zh-en' ? [this.zhEl, this.enEl] : [this.enEl, this.zhEl]));
  }
}

/** 跟车视角开关（乘车 / 司机 HUD 共用）：开着 = 选中态（pink + aria-pressed），不用 disabled 表示选中 */
export class BusFollowToggle {
  readonly el: HTMLButtonElement;
  private on = false;
  private readonly label: BusText;

  constructor(lang: () => LanguageMode, onToggle: (next: boolean) => void) {
    this.label = new BusText(lang, 'bus-btn-label');
    this.label.set('Follow', '跟车');
    this.el = candyBtn(this.label.el, 'cream', () => onToggle(!this.on), {
      class: 'btn-sm bus-follow-btn',
      'data-bus-follow-camera': 'off',
      'aria-pressed': 'false',
      'aria-label': 'Follow camera 跟车视角',
    });
  }

  get enabled(): boolean {
    return this.on;
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.el.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.el.dataset.busFollowCamera = on ? 'on' : 'off';
    this.el.classList.toggle('btn-pink', on);
    this.el.classList.toggle('btn-cream', !on);
    this.label.set(on ? 'Following' : 'Follow', on ? '跟车中' : '跟车');
  }
}

export class BusRideHud {
  readonly el: HTMLElement;
  readonly follow: BusFollowToggle;
  private readonly card: HTMLElement;
  private readonly cabin = h('div', { class: 'transit-stage' });
  private readonly stops = h('nav', { class: 'transit-route', 'aria-label': 'Listen to the stops 听站名' });
  private readonly view: HTMLButtonElement;
  private readonly viewLabel: BusText;
  private readonly onListen: (stop: BusStopId) => void;
  private readonly onInterior: (inside: boolean) => void;
  private readonly badge: HTMLElement = h('span', { class: 'bus-hud-badge', 'aria-hidden': 'true' });
  private readonly route: BusText;
  private readonly next: BusText;
  private readonly requested: BusText;
  private readonly getOff: HTMLButtonElement;
  private readonly chips = new Map<string, { el: HTMLElement; text: BusText; key: string }>();
  private readonly chipHost: HTMLElement;
  private readonly lang: () => LanguageMode;
  private badgeKey = '';
  private canGetOff: boolean | null = null;
  private state: BusRideHudState = 'none';
  private routeId: BusRouteId | null = null;

  constructor(opts: {
    readonly scope: SceneScope;
    readonly lang: () => LanguageMode;
    readonly onGetOff: () => void;
    readonly onListen: (stop: BusStopId) => void;
    readonly onInterior: (inside: boolean) => void;
    readonly onToggleFollow: (next: boolean) => void;
  }) {
    this.lang = opts.lang;
    this.onListen = opts.onListen;
    this.onInterior = opts.onInterior;
    this.route = new BusText(opts.lang, 'bus-hud-route');
    this.next = new BusText(opts.lang, 'bus-hud-next');
    this.requested = new BusText(opts.lang, 'transit-request');
    this.requested.el.setAttribute('role', 'status');
    this.requested.el.hidden = true;
    this.follow = new BusFollowToggle(opts.lang, opts.onToggleFollow);
    const getOffLabel = new BusText(opts.lang, 'bus-btn-label');
    getOffLabel.set('Get off', '下车');
    this.getOff = candyBtn(getOffLabel.el, 'pink', opts.onGetOff, {
      class: 'btn-sm bus-getoff-btn',
      'data-bus-get-off': 'true',
      disabled: true,
      'aria-label': 'Get off 下车',
    });
    this.viewLabel = new BusText(opts.lang, 'bus-btn-label');
    this.view = candyBtn(this.viewLabel.el, 'cream', () => this.setInterior(!!this.cabin.hidden), {
      class: 'btn-sm transit-view-toggle', 'aria-label': 'Switch view 切换车内外视角',
    });
    this.card = h(
      'div',
      { class: 'bus-hud-card' },
      h('div', { class: 'bus-hud-head' }, this.badge, this.route.el, this.next.el, this.requested.el,
        h('div', { class: 'bus-hud-actions' }, this.view, this.follow.el, this.getOff)),
      this.stops, this.cabin,
    );
    this.chipHost = h('div', { class: 'bus-chips' });
    this.el = h(
      'div',
      {
        class: 'bus-hud bus-ride-hud',
        'data-bus-hud': 'ride',
        'data-bus-ride-hud': 'true',
        'data-ride-state': 'none',
        role: 'region',
        'aria-label': 'Bus ride 公交车乘车',
        hidden: true,
      },
      this.chipHost,
      this.card,
    );
    opts.scope.own(() => this.hide());
  }

  get rideState(): BusRideHudState {
    return this.state;
  }

  /** 顶部 HUD 的下沿（逻辑像素）：卡片贴在它下面，和四角分区导航同一条基线 */
  setHudBottom(px: number): void {
    this.el.style.setProperty('--bus-hud-top', `${Math.max(40, Math.min(96, Math.round(px))) + 8}px`);
  }

  hide(): void {
    this.setState('none');
    this.card.hidden = true;
    for (const id of [...this.chips.keys()]) this.hideChip(id);
  }

  /** 只显示状态条（等车 / 留下的乘车），乘车卡收起 */
  chipsOnly(state: BusRideHudState): void {
    this.setState(state);
    this.card.hidden = true;
  }

  mountCabin(svg: SVGSVGElement | null): void {
    this.cabin.replaceChildren(...(svg ? [svg] : []));
    this.showRequest(null);
    this.setInterior(!!svg);
  }

  showRequest(id: BusStopId | null): void {
    const stop = id && BUS_STOP_SEEDS.find(s => s.id === id);
    this.requested.el.hidden = !stop;
    if (stop) this.requested.set('Stop at ' + stop.en, '已按铃，到' + stop.zh + '下车');
  }

  private setInterior(inside: boolean): void {
    this.onInterior(inside);
    this.el.dataset.interior = String(inside);
    this.stops.hidden = this.cabin.hidden = !inside;
    this.viewLabel.set(inside ? 'Outside' : 'Inside', inside ? '车外' : '车内');
    this.view.setAttribute('aria-pressed', String(inside));
    this.view.hidden = !this.cabin.firstChild;
  }

  /** The stop strip uses the actual route order. Tapping a name replays its recorded voice. */
  update(a: {
    readonly state: BusRideHudState;
    readonly routeId: BusRouteId;
    /** 线路名与目的站（乘车卡的第一行）：Town Loop → Park / 生活环线 → 公园 */
    readonly toEn: string;
    readonly toZh: string;
    /** 下一站（或「到站啦」） */
    readonly nextEn: string;
    readonly nextZh: string;
    readonly canGetOff: boolean;
    readonly current: BusStopId | null;
    readonly next: BusStopId | null;
    readonly destination: BusStopId;
  }): void {
    this.setState(a.state);
    this.card.hidden = false;
    if (this.badgeKey !== a.routeId) {
      this.badgeKey = a.routeId;
      this.badge.innerHTML = busLineBadgeSvg(a.routeId);
    }
    this.route.set(a.toEn, a.toZh);
    this.next.set(a.nextEn, a.nextZh);
    if (this.canGetOff !== a.canGetOff) {
      this.canGetOff = a.canGetOff;
      this.getOff.disabled = !a.canGetOff;
      // 测试钩子：车停稳开门、可以下车
      this.el.dataset.rideDoorOpen = a.canGetOff ? 'true' : 'false';
    }
    if (this.routeId !== a.routeId) {
      this.routeId = a.routeId;
      this.el.dataset.rideRoute = a.routeId;
    }
    if (this.stops.dataset.route !== a.routeId) {
      this.stops.dataset.route = a.routeId;
      const route = BUS_ROUTE_SEEDS.find(r => r.id === a.routeId)!;
      this.stops.style.setProperty('--line', route.color);
      this.stops.replaceChildren(...route.stopOrder.map(id => {
        const stop = BUS_STOP_SEEDS.find(s => s.id === id)!;
        const label = new BusText(this.lang, 'transit-stop-name');
        label.set(stop.en, stop.zh);
        const button = h('button', {
          type: 'button', 'data-route-stop': id, 'aria-label': stop.en + ' ' + stop.zh,
        }, h('span', { class: 'transit-stop-dot', 'aria-hidden': 'true' }), label.el);
        button.addEventListener('click', () => this.onListen(id));
        return button;
      }));
    }
    this.stops.querySelectorAll<HTMLElement>('[data-route-stop]').forEach(button => {
      const id = button.dataset.routeStop;
      button.setAttribute('aria-current', id === a.current ? 'step' : 'false');
      button.dataset.next = String(id === a.next);
      button.dataset.destination = String(id === a.destination);
    });
  }

  /** 状态条：同一个 id 反复调用只在文字变了的时候改 */
  showChip(id: string, a: BusChipArgs): void {
    const key = `${a.icon}|${a.en}|${a.zh}|${a.actionEn ?? ''}|${a.actionZh ?? ''}`;
    let chip = this.chips.get(id);
    if (!chip) {
      chip = {
        el: h('div', { class: 'bus-chip', 'data-bus-chip': id, role: 'status' }, h('span', { class: 'bus-chip-ico', 'aria-hidden': 'true' })),
        text: new BusText(this.lang, 'bus-chip-text'),
        key: '',
      };
      this.chips.set(id, chip);
    }
    if (chip.key !== key) {
      chip.key = key;
      chip.el.firstElementChild!.textContent = a.icon;
      chip.text.set(a.en, a.zh);
      chip.el.querySelector('.bus-chip-actions')?.remove();
      if (a.onAction && a.actionEn) {
        const action = new BusText(this.lang, 'bus-btn-label');
        action.set(a.actionEn, a.actionZh ?? '');
        chip.el.append(chip.text.el, h('span', { class: 'bus-chip-actions' }, candyBtn(action.el, 'cream', a.onAction, { class: 'btn-sm bus-chip-btn' })));
      } else {
        chip.el.append(chip.text.el);
      }
    }
    if (chip.el.parentNode !== this.chipHost) this.chipHost.appendChild(chip.el);
  }

  hideChip(id: string): void {
    this.chips.get(id)?.el.remove();
    this.chips.delete(id);
  }

  private setState(state: BusRideHudState): void {
    this.state = state;
    this.el.dataset.rideState = state;
    this.el.hidden = state === 'none';
  }
}
