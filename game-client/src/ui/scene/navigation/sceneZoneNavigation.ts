/**
 * 统一场景边缘/四角分区导航组件（SceneZoneNavigation，Doc 37 §3 / §9.3 / §16.1 / 补充项 #4）。
 *
 * 小屋、小镇、超市、银行及未来所有沉浸场景共用同一套实现：
 * - 线性模式（linear）：仅在左右边缘展示上一区 / 下一区按钮，彻底消除中下方常驻分区条；
 * - 二维模式（corners）：在视口四角（upLeft / upRight / downLeft / downRight）动态展示当前浏览区的合法邻居；
 * - 强制始终双语：每个有效按钮必须同时显示目的地图标 + 英文主标题 + 中文小标题 + 方向箭头（即使 S10 窄屏也保留双语，触控热区 >= 44px）；
 * - 每次有效点击只平滑移动镜头，绝不传送/移动人物；同时自动朗读目的分区英文名称，快速连点自动取消旧导航语音；
 * - S10 矮屏避让基线（补充项 #4）：左上/右上角按钮顶部严格对齐 top = hudBottom + 8px；
 *   当 EntityInteractionPanel 或星光手机展开时，自动临时淡出/隐藏被遮挡侧导航按钮，关闭后立即恢复。
 */
import type { OccludedSide } from '../../../core/scene/interaction/panelLayout';
import type { SceneZoneDef, ZoneDirection } from '../../../core/scene/contracts';
import { resolveZoneNeighbors } from '../../interaction/sceneCamera';
import { h, mount } from '../../dom';
import type { SceneScope } from '../../scope';

export type ZoneNavMode = 'linear' | 'corners';

export interface SceneZoneNavigationOptions {
  readonly scope: SceneScope;
  readonly zones: readonly SceneZoneDef[];
  readonly mode: ZoneNavMode;
  readonly initialZoneId: string;
  /** 可选自定义目的地图标渲染器（缺省使用 zone.icon） */
  readonly renderIcon?: (zone: SceneZoneDef) => string | Node;
  /** 仅平滑移动镜头到目标分区，绝不传送人物 */
  readonly onNavigate: (zone: SceneZoneDef, dir?: ZoneDirection) => void;
  /** 朗读目标分区英文名称（由宿主接入 VoiceQueue / SpeechId；快速切区前会先调用 onCancelNavSpeech） */
  readonly onSpeakZone?: (zone: SceneZoneDef) => void;
  readonly onCancelNavSpeech?: () => void;
  /** 是否在侧边提供可折叠全区快速索引小入口（默认 false，按需开启，绝不占底中央） */
  readonly showQuickIndex?: boolean;
  /** 索引角标位置（默认 bottomRight 或 left） */
  readonly ariaLabel?: string;
}

const DIR_ARROW: Record<ZoneDirection, string> = {
  left: '‹',
  right: '›',
  upLeft: '↖',
  upRight: '↗',
  downLeft: '↙',
  downRight: '↘',
};

const DIR_TO_OCCLUDED: Record<ZoneDirection, OccludedSide> = {
  left: 'left',
  right: 'right',
  upLeft: 'topLeft',
  upRight: 'topRight',
  downLeft: 'bottomLeft',
  downRight: 'bottomRight',
};

export class SceneZoneNavigation {
  readonly el: HTMLElement;
  private zones: readonly SceneZoneDef[];
  private currentZoneId: string;
  private mode: ZoneNavMode;
  private occludedSides = new Set<OccludedSide>();
  private overlayHidden = false;
  private openOverlaySources = new Set<string>();
  private indexOpen = false;
  private hudBottomPx = 46;
  private navSpeechSeq = 0;
  private lastRenderKey = '';

  constructor(private readonly opts: SceneZoneNavigationOptions) {
    this.zones = opts.zones;
    this.mode = opts.mode;
    this.currentZoneId = opts.initialZoneId;

    this.el = h('nav', {
      class: `scene-zone-nav is-${opts.mode}`,
      'data-scene-zone-nav': opts.mode,
      'aria-label': opts.ariaLabel ?? '场景分区导航',
    });
    this.el.style.setProperty('--zone-nav-top-base', `${this.hudBottomPx + 8}px`);

    // 阻止指针事件冒泡到舞台/镜头
    const stop = (e: Event) => e.stopPropagation();
    opts.scope.listen(this.el, 'pointerdown', stop);
    opts.scope.listen(this.el, 'pointerup', stop);
    opts.scope.listen(this.el, 'click', stop);

    // S10 矮屏避让联动（P1 补充项 #4）：星光手机/钱包/存钱罐等浮层展开时自动临时隐藏边缘导航
    opts.scope.listen(window, 'xw:overlay-toggle', (ev: Event) => {
      const detail = (ev as CustomEvent<{ open?: boolean; source?: string }>).detail;
      const src = detail?.source ?? 'overlay';
      if (detail?.open) this.openOverlaySources.add(src);
      else this.openOverlaySources.delete(src);
      this.setOverlayHidden(this.openOverlaySources.size > 0);
    });

    this.render(true);
    opts.scope.own(() => {
      this.indexOpen = false;
      mount(this.el);
    });
  }

  get activeZoneId(): string {
    return this.currentZoneId;
  }

  get activeZones(): readonly SceneZoneDef[] {
    return this.zones;
  }

  setZones(zones: readonly SceneZoneDef[], mode?: ZoneNavMode): void {
    this.zones = zones;
    if (mode) {
      this.mode = mode;
      this.el.className = `scene-zone-nav is-${mode}`;
      this.el.dataset.sceneZoneNav = mode;
    }
    this.render(true);
  }

  /** A world hotspot can deliberately re-focus its own zone. */
  navigateTo(zoneId: string): boolean {
    const zone = this.zones.find(candidate => candidate.id === zoneId);
    if (!zone) return false;
    this.handleNavigate(zone);
    return true;
  }

  setCurrentZone(zoneId: string): void {
    if (!zoneId || zoneId === this.currentZoneId) return;
    this.currentZoneId = zoneId;
    this.render(false);
  }

  /** S10 矮屏避让基线：二维四角顶部始终 top = hudBottom + 8px */
  setHudBottom(hudBottomPx: number): void {
    const clean = Math.max(40, Math.min(96, Math.round(hudBottomPx)));
    if (clean === this.hudBottomPx) return;
    this.hudBottomPx = clean;
    this.el.style.setProperty('--zone-nav-top-base', `${clean + 8}px`);
  }

  /** 当交互面板或星光手机展开时临时淡出/隐藏被遮挡侧导航按钮，关闭后立即恢复 */
  setOccludedSides(sides: readonly OccludedSide[] | null): void {
    if ((sides?.length ?? 0) === this.occludedSides.size && !sides?.some(s => !this.occludedSides.has(s))) return;
    this.occludedSides.clear();
    for (const side of sides ?? []) this.occludedSides.add(side);
    this.applyOcclusionClasses();
  }

  /** 全屏浮层（如星光手机）展开时临时隐藏全部边缘导航，关闭即恢复 */
  setOverlayHidden(hidden: boolean): void {
    if (this.overlayHidden === hidden) return;
    this.overlayHidden = hidden;
    this.el.classList.toggle('is-overlay-hidden', hidden);
    this.applyOcclusionClasses();
  }

  closeQuickIndex(): void {
    if (!this.indexOpen) return;
    this.indexOpen = false;
    this.render(true);
  }

  private applyOcclusionClasses(): void {
    this.el.querySelectorAll<HTMLElement>('[data-zone-nav-dir]').forEach((btn) => {
      const dir = btn.dataset.zoneNavDir as ZoneDirection | undefined;
      const side = dir ? DIR_TO_OCCLUDED[dir] : undefined;
      const hidden = this.overlayHidden || (side ? this.occludedSides.has(side) : false);
      btn.classList.toggle('is-occluded', hidden);
      btn.setAttribute('aria-hidden', hidden ? 'true' : 'false');
      if (hidden) btn.setAttribute('tabindex', '-1');
      else btn.removeAttribute('tabindex');
    });
  }

  private handleNavigate(target: SceneZoneDef, dir?: ZoneDirection): void {
    this.indexOpen = false;
    this.currentZoneId = target.id;
    this.render(true);
    // 快速切换立即取消上一条尚未播完的导航语音，只播最新目标分区英文名
    this.navSpeechSeq += 1;
    const seq = this.navSpeechSeq;
    this.opts.onCancelNavSpeech?.();
    this.opts.onNavigate(target, dir);
    if (seq === this.navSpeechSeq) {
      this.opts.onSpeakZone?.(target);
    }
  }

  private render(force: boolean): void {
    const neighbors = resolveZoneNeighbors(this.currentZoneId, this.zones, this.mode);
    const dirs: readonly ZoneDirection[] =
      this.mode === 'linear' ? ['left', 'right'] : ['upLeft', 'upRight', 'downLeft', 'downRight'];

    const key = `${this.mode}|${this.currentZoneId}|${this.indexOpen}|${dirs
      .map((d) => `${d}:${neighbors[d]?.id ?? ''}`)
      .join(',')}`;
    if (!force && key === this.lastRenderKey) return;
    this.lastRenderKey = key;

    const nodes: HTMLElement[] = [];

    for (const dir of dirs) {
      const target = neighbors[dir];
      if (!target) continue;
      const iconContent = this.opts.renderIcon ? this.opts.renderIcon(target) : target.icon;
      const isRightSide = dir === 'right' || dir === 'upRight' || dir === 'downRight';
      const arrowEl = h('span', { class: 'szn-arrow', 'aria-hidden': 'true' }, DIR_ARROW[dir]);
      const icoEl = h('span', { class: 'szn-ico', 'aria-hidden': 'true' }, iconContent);
      // 强制保留英中双语（Doc 37 §16.1：普通控件可隐中文，分区导航必须保留双语）
      const textEl = h(
        'span',
        { class: 'szn-labels' },
        h('span', { class: 'szn-en', lang: 'en' }, target.en),
        h('span', { class: 'szn-zh', lang: 'zh-CN' }, target.zh),
      );
      const btn = h(
        'button',
        {
          type: 'button',
          class: `szn-edge-btn szn-dir-${dir}`,
          'data-zone-nav-dir': dir,
          'data-zone-nav-target': target.id,
          'data-zone-nav-speech': target.speechId ?? target.en,
          'aria-label': `${target.en} ${target.zh}`,
          onclick: (e: Event) => {
            e.stopPropagation();
            this.handleNavigate(target, dir);
          },
        },
        ...(isRightSide ? [icoEl, textEl, arrowEl] : [arrowEl, icoEl, textEl]),
      );
      nodes.push(btn);
    }

    // Doc 38 §3.2 / T05：旧常驻索引圆球收口至全局只读 Map，不再渲染重复切区圆球
    if (false && this.opts.showQuickIndex && this.zones.length > 2) {
      const indexBtn = h(
        'button',
        {
          type: 'button',
          class: `szn-index-toggle${this.indexOpen ? ' is-open' : ''}`,
          'data-zone-index-toggle': 'true',
          'aria-expanded': this.indexOpen ? 'true' : 'false',
          'aria-label': 'All areas 全部区域',
          onclick: (e: Event) => {
            e.stopPropagation();
            this.indexOpen = !this.indexOpen;
            this.render(true);
          },
        },
        h('span', { 'aria-hidden': 'true' }, '🧭'),
      );
      nodes.push(indexBtn);

      if (this.indexOpen) {
        const sheet = h(
          'div',
          { class: 'szn-index-sheet', 'data-zone-index-sheet': 'true', role: 'menu' },
          ...this.zones.map((z) => {
            const active = z.id === this.currentZoneId;
            return h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                class: `szn-index-item${active ? ' is-active' : ''}`,
                'data-zone-index-item': z.id,
                'aria-current': active ? 'true' : undefined,
                onclick: (e: Event) => {
                  e.stopPropagation();
                  this.handleNavigate(z);
                },
              },
              h('span', { class: 'szn-ico', 'aria-hidden': 'true' }, this.opts.renderIcon ? this.opts.renderIcon(z) : z.icon),
              h(
                'span',
                { class: 'szn-labels' },
                h('span', { class: 'szn-en', lang: 'en' }, z.en),
                h('span', { class: 'szn-zh', lang: 'zh-CN' }, z.zh),
              ),
            );
          }),
        );
        nodes.push(sheet);
      }
    }

    mount(this.el, ...nodes);
    this.applyOcclusionClasses();
  }
}
