/**
 * 48 号 §5 / §11.7：乘车 HUD 与公交状态条（小镇舞台顶部的轻量卡片，不占中央画面）。
 *
 * - 乘车卡：线路色块 + 线路名、目的站 / 下一站、车内小视图（坐着的主角、宠物和其它乘客的小圆点）、
 *   「下车」（只在车停稳开门时可点）和「跟车视角」开关（上车默认开，拖镜头即松开，见 AGENTS §2.1 第 3 条）；
 * - 状态条：等车时（面板被关掉也看得见：去哪一站、下一班多久，可取消）和上次留下的乘车（取消并退钱 / 了结）；
 * - 车内小视图只是一张静态插画：人物用公共角色渲染器的坐姿（司机在岗时加司机制服和握方向盘手势），
 *   外观没变就不重画；人物在场景里的那个节点此时是隐藏的（乘车不走路、不产脚印）；
 * - 位置在顶部 HUD 下方的正中，左右让开四角分区导航；高度随顶部 HUD 重算，不在帧循环里读布局。
 * 这里不碰存档、网络和车辆模拟：按钮把意图交回给小镇的公交控制器。
 */
import type { BusRouteId } from '../../../core/scene/bus_company/busContracts';
import { h, mount } from '../../dom';
import { candyBtn } from '../../feedback';
import type { LanguageMode } from '../interaction/objectActionMenu';
import type { SceneScope } from '../../scope';
import { busLineBadgeSvg } from './busPanels';

/** 车内小视图的画布尺寸（CSS 像素） */
export const BUS_CABIN_W = 216;
export const BUS_CABIN_H = 90;
const EDGE = '#0F2A4A';
const SEAT = '#FDE68A';
const SEAT_LINE = '#D97706';
/** 8 个客座的中心（车头在右）：乘车时宠物坐左下那一个 */
const SEATS: ReadonlyArray<readonly [number, number]> = [[76, 32], [102, 32], [128, 32], [154, 32], [76, 62], [102, 62], [128, 62], [154, 62]];
const DOT_COLORS = ['#F472B6', '#60A5FA', '#34D399', '#FBBF24', '#A78BFA', '#FB7185', '#22D3EE'];

export type BusRideHudState = 'none' | 'waiting' | 'aboard' | 'alighting' | 'leftover';

export interface BusCabinArt {
  /** 变了才重画车内小视图 */
  readonly key: string;
  readonly color: string;
  readonly doorOpen: boolean;
  /** 车上除主角以外的乘客数 */
  readonly riders: number;
  /** true = 主角坐在驾驶座（司机任务），宠物坐客座 */
  readonly driving: boolean;
  /** 主角的坐姿 <svg>（公共角色渲染器的输出） */
  readonly playerSvg: string;
  /** 宠物的 <svg>；没有宠物为 null */
  readonly petSvg: string | null;
}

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

/**
 * 车内小视图的车体（纯 SVG 字符串，不含人物）：车厢、客座、驾驶座、靠人行道一侧的两扇门（开门时是深色门洞和门灯）。
 * 方向盘只在没有司机坐着的时候画在这里：主角当司机时，轮圈由人物渲染器的握方向盘手势围着两只手掌画出来。
 * 没有滤镜、没有逐帧动画。
 */
export function busCabinMarkup(o: { readonly color: string; readonly doorOpen: boolean; readonly riders: number; readonly driving: boolean }): string {
  // 宠物坐的那个客座不画乘客圆点：乘车时是左下 (76, 62)，司机模式时是它右边一个 (102, 62)
  const free = SEATS.filter((_, i) => i !== (o.driving ? 5 : 4));
  const dots = free
    .slice(0, Math.min(o.riders, free.length))
    .map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="5.6" fill="${DOT_COLORS[i % DOT_COLORS.length]}" stroke="#FFFFFF" stroke-width="1.4"/>`)
    .join('');
  const door = (cx: number): string =>
    o.doorOpen
      ? `<rect x="${cx - 11}" y="77" width="22" height="8" rx="2" fill="#1E293B" opacity="0.85"/><ellipse cx="${cx}" cy="85" rx="15" ry="4.5" fill="#FFE9A8" opacity="0.7"/>`
      : `<rect x="${cx - 11}" y="77" width="22" height="8" rx="3" fill="#E0F2FE" stroke="#0284C7" stroke-width="1.2"/>`;
  return `<svg class="bus-cabin-svg" width="${BUS_CABIN_W}" height="${BUS_CABIN_H}" viewBox="0 0 ${BUS_CABIN_W} ${BUS_CABIN_H}" aria-hidden="true">
    <ellipse cx="${BUS_CABIN_W / 2}" cy="86" rx="104" ry="5" fill="rgba(60,60,70,0.2)"/>
    <rect x="3" y="7" width="210" height="76" rx="18" fill="${o.color}" stroke="${EDGE}" stroke-width="2.4"/>
    <rect x="11" y="15" width="194" height="60" rx="12" fill="#FFF7E6"/>
    <rect x="205" y="22" width="6" height="50" rx="3" fill="#E0F2FE" stroke="#0284C7" stroke-width="1"/>
    <rect x="12" y="50" width="52" height="9" rx="4" fill="${SEAT}" stroke="${SEAT_LINE}" stroke-width="1.4"/>
    ${SEATS.map(([x, y]) => `<rect x="${x - 11}" y="${y - 8}" width="22" height="16" rx="5" fill="${SEAT}" stroke="${SEAT_LINE}" stroke-width="1.4"/>`).join('')}
    <rect x="171" y="36" width="22" height="22" rx="6" fill="${SEAT}" stroke="${SEAT_LINE}" stroke-width="1.4"/>
    ${o.driving ? '' : '<circle cx="201" cy="47" r="6.5" fill="none" stroke="' + EDGE + '" stroke-width="2.6"/>'}
    ${dots}
    ${door(70)}${door(138)}
  </svg>`;
}

export class BusRideHud {
  readonly el: HTMLElement;
  readonly follow: BusFollowToggle;
  private readonly card: HTMLElement;
  private readonly cabin: HTMLElement = h('div', { class: 'bus-cabin' });
  private readonly cabinArt: HTMLElement = h('div', { class: 'bus-cabin-art' });
  private readonly cabinPlayer: HTMLElement = h('div', { class: 'bus-cabin-actor bus-cabin-player' });
  private readonly cabinPet: HTMLElement = h('div', { class: 'bus-cabin-actor bus-cabin-pet' });
  private readonly badge: HTMLElement = h('span', { class: 'bus-hud-badge', 'aria-hidden': 'true' });
  private readonly route: BusText;
  private readonly next: BusText;
  private readonly getOff: HTMLButtonElement;
  private readonly chips = new Map<string, { el: HTMLElement; text: BusText; key: string }>();
  private readonly chipHost: HTMLElement;
  private readonly lang: () => LanguageMode;
  private cabinKey = '';
  private badgeKey = '';
  private canGetOff: boolean | null = null;
  private state: BusRideHudState = 'none';
  private routeId: BusRouteId | null = null;

  constructor(opts: {
    readonly scope: SceneScope;
    readonly lang: () => LanguageMode;
    readonly onGetOff: () => void;
    readonly onToggleFollow: (next: boolean) => void;
  }) {
    this.lang = opts.lang;
    this.route = new BusText(opts.lang, 'bus-hud-route');
    this.next = new BusText(opts.lang, 'bus-hud-next');
    this.follow = new BusFollowToggle(opts.lang, opts.onToggleFollow);
    const getOffLabel = new BusText(opts.lang, 'bus-btn-label');
    getOffLabel.set('Get off', '下车');
    this.getOff = candyBtn(getOffLabel.el, 'pink', opts.onGetOff, {
      class: 'btn-sm bus-getoff-btn',
      'data-bus-get-off': 'true',
      disabled: true,
      'aria-label': 'Get off 下车',
    });
    this.cabin.append(this.cabinArt, this.cabinPet, this.cabinPlayer);
    this.card = h(
      'div',
      { class: 'bus-hud-card' },
      h('div', { class: 'bus-hud-head' }, this.badge, this.route.el, this.next.el),
      h('div', { class: 'bus-hud-body' }, this.cabin, h('div', { class: 'bus-hud-actions' }, this.getOff, this.follow.el)),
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

  /** 乘车卡：线路、下一站、车内小视图、下车按钮（文字与插画都是变了才写） */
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
    readonly cabin: BusCabinArt;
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
    if (this.cabinKey !== a.cabin.key) {
      this.cabinKey = a.cabin.key;
      this.cabin.dataset.doorOpen = a.cabin.doorOpen ? 'true' : 'false';
      this.cabin.dataset.driving = a.cabin.driving ? 'driver' : 'rider';
      this.cabinArt.innerHTML = busCabinMarkup(a.cabin);
      this.cabinPlayer.innerHTML = a.cabin.playerSvg;
      this.cabinPet.innerHTML = a.cabin.petSvg ?? '';
      this.cabinPet.hidden = !a.cabin.petSvg;
    }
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
