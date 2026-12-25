/**
 * 统一交互面板外壳（EntityInteractionPanel，Doc 37 §2）。
 *
 * 小屋、小镇、超市、银行、随身钱包及所有后续沉浸场景共用同一套壳：
 * - 四向动态布局（PanelLayoutSolver）：按目标真实逻辑矩形计算 right/left/below/above，
 *   优先反侧、绝不遮目标本体与动作，空间不足时依次缩减页容量/隐藏次要中文→兜底完整面板；
 * - 标题栏保留对象/人物名，点击标题即可重听名词；默认无独立 🔊/✕ 工具按钮（仅 full 模式显示关闭），
 *   点舞台空白直接关闭（不误发走路）、Esc 关闭、点其他对象无缝切换；
 * - 动作分型（execute / navigate / edit / confirm）：
 *   execute / confirm 先关闭面板并清理上下文再触发命令（避免 onClose 误取消命令），
 *   navigate（翻页/分类/More/子页）与 edit（数量/选币）保持展开；
 * - 支持真实 SVG 缩略图节点（string | Node）、分类页签、商品/衣柜/玩具箱网格、拖出与独立滚动、
 *   以及业务内容 adapter 挂载；
 * - 所有手势严格经 clientDeltaToLogical 转换并拦截冒泡，90° 逻辑横屏下滑动稳定且防误触；
 * - 向宿主实时上报被遮挡的边缘导航方向（occludedSides），S10 矮屏自动临时淡出对应边缘按钮。
 */
import type { SettingsRecord } from '../../../core/types';
import {
  solvePanelLayout,
  type LogicalRect,
  type PanelLayoutResult,
  type PanelPlacement,
  type SafeInsets,
} from '../../../core/scene/interaction/panelLayout';
import {
  ActivationGate,
  resolveActivation,
  resolveItemSubmenuActivation,
  type ActivationDecision,
} from '../../../core/interaction/activation';
import { bilingual } from '../../education/bilingual';
import { h, mount, svgNode } from '../../dom';
import { clientDeltaToLogical } from '../../interaction/landscapeViewport';
import type { SceneScope } from '../../scope';
import {
  arbitratePointerGesture,
  DEFAULT_ITEM_DRAG_DEADZONE,
  DEFAULT_MENU_SWIPE_THRESHOLD,
} from './gestureArbiter';

export type LanguageMode = SettingsRecord['languageMode'];

export type EntityActionKind = 'execute' | 'navigate' | 'edit' | 'confirm';

/** 图标：emoji 文本、已建好的节点，或延迟解析的 SVG 标记（构建菜单配置时不需要 DOM） */
export type ObjectMenuIcon = string | Node | { readonly svg: string };

export interface ObjectMenuAction {
  readonly id: string;
  readonly icon: ObjectMenuIcon;
  readonly en: string;
  readonly zh: string;
  readonly kind?: EntityActionKind;
  readonly variant?: 'pink' | 'cream' | 'purple' | 'gold' | 'mint';
  readonly active?: boolean;
  readonly locked?: boolean;
  readonly disabled?: boolean;
  readonly badge?: string;
  /**
   * 47 号 §3.1：navigate 动作只有显式声明「直接打开也安全、没有额外表单」时才允许一次点击直达；
   * 普通的翻页 / 分类 / 子页 navigate 不设置它。
   */
  readonly directEligible?: boolean;
  readonly onClick: () => void;
}

export interface EntityPanelTab {
  readonly id: string;
  readonly icon: ObjectMenuIcon;
  readonly en: string;
  readonly zh: string;
  readonly badge?: string;
}

export interface EntityPanelItem {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  /** 目录可以推迟创建 DOM，翻到这一页时才生成图标。 */
  readonly icon: ObjectMenuIcon | (() => Node);
  readonly active?: boolean;
  readonly worn?: boolean;
  readonly disabled?: boolean;
  readonly badge?: string;
  readonly priceLabel?: string;
  readonly kind?: EntityActionKind;
  readonly draggable?: boolean;
  readonly dataAttrs?: Readonly<Record<string, string>>;
  readonly onClick: () => void;
  readonly onDragStart?: (e: PointerEvent) => void;
}

export interface EntityPanelBanner {
  readonly tone: 'info' | 'warn' | 'offline';
  readonly en: string;
  readonly zh: string;
}

/** Doc 40：物品列表下方共享物品级二级菜单（点卡选中展开，不另造新弹层、不遮挡主角与分类状态） */
export interface EntityPanelItemSubmenu {
  readonly itemId: string;
  readonly icon: string | Node;
  readonly titleEn: string;
  readonly titleZh: string;
  readonly statusEn?: string;
  readonly statusZh?: string;
  readonly hintEn?: string;
  readonly hintZh?: string;
  readonly onListenTitle?: () => void;
  readonly actions: readonly ObjectMenuAction[];
}

export interface ObjectMenuQtyConfig {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly unitPrice?: number;
  readonly onChange: (nextQty: number) => void;
}

export interface ObjectMenuConfig {
  readonly targetId: string;
  readonly titleEn: string;
  readonly titleZh: string;
  readonly icon?: ObjectMenuIcon;
  readonly priceLabel?: string;
  readonly subtitleEn?: string;
  readonly subtitleZh?: string;
  readonly languageMode: LanguageMode;
  readonly actions: readonly ObjectMenuAction[];
  /** 可选顶部轻提醒条（例如断网提示 / 容量提示） */
  readonly banner?: EntityPanelBanner | null;
  /** 可选分类页签（衣柜 / 宠物子页 / 银行 / 钱包等） */
  readonly tabs?: readonly EntityPanelTab[];
  readonly activeTabId?: string;
  readonly onSelectTab?: (tabId: string) => void;
  /** 可选物品/商品/衣物/票据网格（支持点击与拖出） */
  readonly items?: readonly EntityPanelItem[];
  readonly itemsPerPage?: number;
  readonly itemsEmptyEn?: string;
  readonly itemsEmptyZh?: string;
  /** 可选物品级二级操作菜单（选中某张物品卡后就地展开，保持分类与页码） */
  readonly itemSubmenu?: EntityPanelItemSubmenu | null;
  /** 可选业务自定义内容挂载点（钱包明细、存单详情等） */
  readonly bodyAdapter?: (container: HTMLElement) => void;
  /** 可选数量选择器（超市 SKU / 银行选币等） */
  readonly qty?: ObjectMenuQtyConfig;
  /** 可选固定可达的 More 完整面板入口（确有隐藏内容时才展示） */
  readonly onMore?: () => void;
  readonly moreEn?: string;
  readonly moreZh?: string;
  readonly moreKind?: EntityActionKind;
  /** 点击标题重听对象名词（默认不显示独立 🔊 按钮） */
  readonly onListenNoun?: () => void;
  /**
   * 47 号 §3.1：单动作直接执行时是否顺带播一次对象名词（语音不挡执行）。
   * 默认 false：只有确实希望孩子听到对象名的入口（例如建筑）才打开。
   */
  readonly speakNounOnActivate?: boolean;
  readonly onClose?: () => void;
  /** 默认 false：常规浮层不放独立关闭按钮；仅 full 面板或显式 true 时显示 */
  readonly showCloseButton?: boolean;
  /** 默认 true：execute/confirm 类动作先关面板再执行命令 */
  readonly autoCloseOnExecute?: boolean;
  /** 是否显式打开为完整面板 */
  readonly forceFull?: boolean;
  /** 可选自定义期望宽度 */
  readonly preferredWidth?: number;
  /** Reserve browsing space for a full catalog. Ordinary interactions fit the first page. */
  readonly largeCatalog?: boolean;
  /** 可选：挂到面板根元素上的 data-* 属性（端到端定位某一类面板用，例如公交站的四页面板）；关闭面板时自动清掉 */
  readonly dataAttrs?: Readonly<Record<string, string>>;
  /** 可选：按钮文字过长时折成两行而不是省略号（付款方式这类必须读全的文字）。默认按原样单行省略 */
  readonly wrapLabels?: boolean;
  /** 世界锚点坐标（供外部每帧或镜头变动后 reposition） */
  readonly worldX: number;
  readonly worldY: number;
  /** 可选：目标在世界坐标系中的真实宽高，用于精确计算反侧避让矩形 */
  readonly worldWidth?: number;
  readonly worldHeight?: number;
}

export type EntityPanelAction = ObjectMenuAction;
export type EntityPanelConfig = ObjectMenuConfig;

/** 轻提示停留时长：够读完一行状态，又不挡后续操作 */
const HINT_VISIBLE_MS = 2600;

export interface MenuProjection {
  readonly logicalX: number;
  readonly logicalY: number;
  readonly stageW: number;
  readonly stageH: number;
  readonly compact: boolean;
  readonly rotationDeg: 0 | 90;
  readonly safeInsets?: SafeInsets;
  /** 可选：目标实体在逻辑视口内的实际矩形（优先于点 anchor） */
  readonly targetRect?: LogicalRect;
  /** 可选：主角/动作路径保护矩形 */
  readonly actorRect?: LogicalRect;
  /** 可选：HUD 底部边界（逻辑 px） */
  readonly hudBottom?: number;
  /** 可选：其他需要避让的逻辑矩形 */
  readonly avoidRects?: readonly LogicalRect[];
}

function sameRect(a?: LogicalRect, b?: LogicalRect): boolean {
  return a === b || !!(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

function cloneOrNode(icon: ObjectMenuIcon): string | Node {
  if (typeof icon === 'string') return icon;
  if (icon instanceof Node) return icon.cloneNode(true);
  return svgNode(icon.svg);
}

interface PointerTrack {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  lastClientX: number;
  lastClientY: number;
  readonly scrollHost: HTMLElement | null;
  readonly dragItem: EntityPanelItem | null;
  mode: 'pending' | 'scroll' | 'swipe' | 'drag';
}

export class EntityInteractionPanel {
  readonly el: HTMLElement;
  private cfg: ObjectMenuConfig | null = null;
  /** 当前挂在面板根元素上的自定义 data-* 属性名，关闭时逐个清掉 */
  private appliedAttrs: string[] = [];
  /**
   * 用 setActionLabel 改过文字的动作（动作编号 → 新文字）：之后因为别的原因重画面板时仍用新文字；
   * 换了目标或关闭面板就清掉。
   */
  private labelOverrides = new Map<string, { en: string; zh: string }>();
  private page = 0;
  private itemPage = 0;
  private lastProj: MenuProjection | null = null;
  private lastLayout: PanelLayoutResult | null = null;
  private placed: MenuProjection | null = null;
  private fixedSize?: { width: number; height: number };

  private invalidateSize(): void {
    this.placed = null;
    this.fixedSize = undefined;
    this.el.style.width = this.el.style.height = '';
    this.el.style.maxWidth = this.el.style.maxHeight = '';
  }

  private lastPlacement: PanelPlacement | undefined;
  private lastTransform = '';
  private pointerTrack: PointerTrack | null = null;
  private suppressClickUntil = 0;
  private readonly layoutListeners = new Set<(layout: PanelLayoutResult | null) => void>();
  /** 47 号 §3.1：直接执行的重入 / 连点门卫（纯逻辑，可单测） */
  private readonly gate = new ActivationGate(() => performance.now());
  /** 0 个动作 / 只剩禁用动作时的名词 + 状态轻提示（不拦截点击、自动消失） */
  private readonly hintEl: HTMLElement;
  private cancelHintTimer: (() => void) | null = null;

  constructor(private readonly scope: SceneScope) {
    this.hintEl = h('div', {
      class: 'entity-interaction-hint',
      role: 'status',
      'aria-live': 'polite',
      'data-entity-hint': 'true',
      hidden: true,
    });
    this.el = h('div', {
      class: 'object-action-menu entity-interaction-panel',
      role: 'dialog',
      'aria-label': '互动面板',
      'data-object-menu': 'true',
      'data-entity-panel': 'true',
      hidden: true,
    });

    // 绝对阻止面板内部指针事件冒泡到舞台/镜头层，并用逻辑坐标统一处理滚动、翻页与拖出
    this.scope.listen(this.el, 'pointerdown', (e: Event) => {
      e.stopPropagation();
      const pe = e as PointerEvent;
      if (pe.pointerType === 'mouse' && pe.button !== 0) return;
      const target = pe.target as HTMLElement | null;
      const scrollHost = target?.closest<HTMLElement>('.oam-scroll-body') ?? null;
      const dragEl = target?.closest<HTMLElement>('[data-panel-item-drag="true"]');
      const dragId = dragEl?.dataset.panelItemId;
      const dragItem = dragId ? this.cfg?.items?.find((it) => it.id === dragId && it.onDragStart) ?? null : null;
      this.pointerTrack = {
        pointerId: pe.pointerId,
        startClientX: pe.clientX,
        startClientY: pe.clientY,
        lastClientX: pe.clientX,
        lastClientY: pe.clientY,
        scrollHost,
        dragItem,
        mode: 'pending',
      };
    });

    this.scope.listen(this.el, 'pointermove', (e: Event) => {
      e.stopPropagation();
      const pe = e as PointerEvent;
      const tr = this.pointerTrack;
      if (!tr || pe.pointerId !== tr.pointerId) return;
      const rot = this.lastProj?.rotationDeg ?? 0;
      const total = clientDeltaToLogical(pe.clientX - tr.startClientX, pe.clientY - tr.startClientY, rot);
      const step = clientDeltaToLogical(pe.clientX - tr.lastClientX, pe.clientY - tr.lastClientY, rot);
      tr.lastClientX = pe.clientX;
      tr.lastClientY = pe.clientY;
      const dist = Math.hypot(total.dx, total.dy);

      if (tr.mode === 'pending') {
        const canScrollY =
          Boolean(tr.scrollHost) && (tr.scrollHost!.scrollHeight > tr.scrollHost!.clientHeight + 2);
        // 若起点在可拖动物品（如衣柜/玩具箱/货架商品）上且拖出超死区
        if (tr.dragItem && dist >= DEFAULT_ITEM_DRAG_DEADZONE) {
          const isVerticalScroll = canScrollY && Math.abs(total.dy) > Math.abs(total.dx) * 1.35;
          if (!isVerticalScroll) {
            tr.mode = 'drag';
            this.suppressClickUntil = performance.now() + 360;
            const item = tr.dragItem;
            this.pointerTrack = null;
            item.onDragStart?.(pe);
            return;
          }
        }
        if (canScrollY && Math.abs(total.dy) >= 7 && Math.abs(total.dy) >= Math.abs(total.dx)) {
          tr.mode = 'scroll';
          this.suppressClickUntil = performance.now() + 320;
        } else if (Math.abs(total.dx) >= DEFAULT_MENU_SWIPE_THRESHOLD && Math.abs(total.dx) > Math.abs(total.dy) * 1.25) {
          tr.mode = 'swipe';
          this.suppressClickUntil = performance.now() + 320;
        }
      }

      if (tr.mode === 'scroll' && tr.scrollHost) {
        tr.scrollHost.scrollTop -= step.dy;
      }
    });

    this.scope.listen(this.el, 'pointerup', (e: Event) => {
      e.stopPropagation();
      const pe = e as PointerEvent;
      const tr = this.pointerTrack;
      if (!tr || pe.pointerId !== tr.pointerId) return;
      this.pointerTrack = null;

      if (tr.mode === 'scroll' || tr.mode === 'drag') {
        this.suppressClickUntil = performance.now() + 320;
        return;
      }

      const rot = this.lastProj?.rotationDeg ?? 0;
      const arb = arbitratePointerGesture({
        insideMenu: true,
        hitDraggableItem: false,
        hitPlayerActor: false,
        allowCameraPan: true,
        dxClient: pe.clientX - tr.startClientX,
        dyClient: pe.clientY - tr.startClientY,
        rotationDeg: rot,
      });
      if (arb.menuSwipeDir !== 0) {
        this.suppressClickUntil = performance.now() + 320;
        if (this.hasPagedItems()) {
          this.turnItemPage(arb.menuSwipeDir);
        } else {
          this.turnPage(arb.menuSwipeDir);
        }
      }
    });

    this.scope.listen(this.el, 'pointercancel', (e: Event) => {
      e.stopPropagation();
      this.pointerTrack = null;
    });

    // 捕获阶段仅在滑动/滚动/拖拽后的抑制窗口内拦截误触 click，绝不阻断正常按钮点击
    this.scope.listen(
      this.el,
      'click',
      (e: Event) => {
        if (performance.now() < this.suppressClickUntil) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
        }
      },
      true,
    );

    // 冒泡阶段阻止面板内部 click 穿透到舞台背景（防止触发点地面走路或关面板）
    this.scope.listen(this.el, 'click', (e: Event) => {
      e.stopPropagation();
    });

    this.scope.listen(window, 'keydown', (e: Event) => {
      if (!this.isOpen) return;
      const ke = e as KeyboardEvent;
      if (ke.key === 'Escape') {
        ke.preventDefault();
        this.close();
      } else if (ke.key === 'ArrowLeft') {
        ke.preventDefault();
        if (this.hasPagedItems()) this.turnItemPage(-1);
        else this.turnPage(-1);
      } else if (ke.key === 'ArrowRight') {
        ke.preventDefault();
        if (this.hasPagedItems()) this.turnItemPage(1);
        else this.turnPage(1);
      }
    });

    this.scope.own(() => {
      this.hideHint();
      this.close(false);
    });
  }

  onLayoutChange(listener: (layout: PanelLayoutResult | null) => void): () => void {
    this.layoutListeners.add(listener);
    return () => this.layoutListeners.delete(listener);
  }

  private emitLayout(layout: PanelLayoutResult | null): void {
    for (const fn of this.layoutListeners) fn(layout);
  }

  get isOpen(): boolean {
    return this.cfg !== null && !this.el.hidden;
  }

  get targetId(): string | null {
    return this.cfg?.targetId ?? null;
  }

  get currentPage(): number {
    return this.page;
  }

  get currentItemPage(): number {
    return this.itemPage;
  }

  get currentLayout(): PanelLayoutResult | null {
    return this.lastLayout;
  }

  get worldAnchor(): { x: number; y: number } | null {
    return this.cfg ? { x: this.cfg.worldX, y: this.cfg.worldY } : null;
  }

  get worldBounds(): { x: number; y: number; width?: number; height?: number } | null {
    return this.cfg
      ? { x: this.cfg.worldX, y: this.cfg.worldY, width: this.cfg.worldWidth, height: this.cfg.worldHeight }
      : null;
  }

  open(config: ObjectMenuConfig, proj: MenuProjection): void {
    this.hideHint();
    this.invalidateSize();
    const sameTarget = this.cfg?.targetId === config.targetId;
    this.cfg = config;
    if (!sameTarget) {
      this.page = 0;
      this.itemPage = 0;
      this.lastPlacement = undefined;
      this.labelOverrides.clear();
    }
    this.lastProj = proj;
    this.el.hidden = false;
    this.el.classList.add('is-open');
    this.el.dataset.targetId = config.targetId;
    this.applyPanelAttrs(config);
    // 先按估算布局预解一次（决定列数 / 是否隐藏次要中文 / 是否 full 模式），再渲染并用实测尺寸微调
    this.lastLayout = this.computeLayout(proj, false);
    this.render();
    this.reposition(proj);
  }

  /** 把配置里的自定义 data-* 属性和「文字折行」开关同步到面板根元素上 */
  private applyPanelAttrs(config: ObjectMenuConfig): void {
    for (const key of this.appliedAttrs) this.el.removeAttribute(key);
    const attrs = config.dataAttrs ?? {};
    this.appliedAttrs = Object.keys(attrs);
    for (const key of this.appliedAttrs) this.el.setAttribute(key, attrs[key] ?? '');
    this.el.classList.toggle('is-wrap-labels', Boolean(config.wrapLabels));
  }

  /** 这个动作此刻该显示的文字：被 setActionLabel 改过的用改过的 */
  private labelOf(act: ObjectMenuAction): ObjectMenuAction {
    const over = this.labelOverrides.get(act.id);
    return over ? { ...act, en: over.en, zh: over.zh } : act;
  }

  /**
   * 只改一个动作的文字（例如「下一班多久到」的倒计时），不重画面板：按钮还是原来那一个节点，
   * 正按在上面的手指不会因为整块重画而点空。面板没开或没有这个动作时返回 false、什么都不做；
   * 动作不在当前页上时只记下新文字，翻到它那一页时生效。
   */
  setActionLabel(actionId: string, en: string, zh: string): boolean {
    const cfg = this.cfg;
    if (!this.isOpen || !cfg || !cfg.actions.some((act) => act.id === actionId)) return false;
    this.labelOverrides.set(actionId, { en, zh });
    const button = this.el.querySelector<HTMLElement>(`[data-oam-action="${CSS.escape(actionId)}"]`);
    if (button) {
      button.setAttribute('aria-label', `${en} ${zh}`);
      const label = button.querySelector<HTMLElement>('.oam-btn-lbl');
      if (label) mount(label, bilingual(en, zh, cfg.languageMode));
    }
    return true;
  }

  /**
   * 刷新已打开的面板（状态变化、翻页、选中物品……）。
   * 47 号 §3.1：update 永远不是激活入口——面板没开时保持关闭，绝不自动弹出、更不会触发动作。
   */
  update(config: ObjectMenuConfig, proj?: MenuProjection): void {
    if (!this.isOpen) return;
    const sameTarget = this.cfg?.targetId === config.targetId;
    const sameTab = this.cfg?.activeTabId === config.activeTabId;
    const prev = this.cfg;
    if (!sameTarget || !sameTab || !prev || prev.actions.length !== config.actions.length ||
        !!prev.itemSubmenu !== !!config.itemSubmenu || !!prev.qty !== !!config.qty || !!prev.banner !== !!config.banner ||
        prev.preferredWidth !== config.preferredWidth || prev.largeCatalog !== config.largeCatalog ||
        prev.itemsPerPage !== config.itemsPerPage || prev.languageMode !== config.languageMode ||
        prev.forceFull !== config.forceFull || prev.bodyAdapter || config.bodyAdapter ||
        prev.items?.length !== config.items?.length || !this.fixedSize) this.invalidateSize();
    this.cfg = config;
    if (!sameTarget) {
      this.page = 0;
      this.itemPage = 0;
      this.lastPlacement = undefined;
      this.labelOverrides.clear();
    } else if (!sameTab) {
      this.page = 0;
      this.itemPage = 0;
    }
    if (proj) this.lastProj = proj;
    this.applyPanelAttrs(config);
    if (!this.fixedSize && this.lastProj) this.lastLayout = this.computeLayout(this.lastProj, false);
    this.render();
    if (this.lastProj) this.reposition(this.lastProj);
  }

  /**
   * 47 号 §3.1：用户激活的统一入口（真实物件 / 建筑的点击与键盘激活都走这里）。
   * - 单一可直接执行的有效动作：不创建 / 不展示菜单，按 dispatchAction 的同一语义执行一次；
   * - 多个动作或带数量 / 分类 / 列表 / 子菜单 / 业务内容 / 必要提醒：展示原面板；
   * - 0 个动作或只剩禁用 / 锁定动作：只给名词 + 状态轻提示，不触发任何动作。
   * 返回本次的分派结果，供调用方做自己的界面收尾（例如清掉选择环）。
   */
  activate(config: ObjectMenuConfig, proj: MenuProjection): ActivationDecision<ObjectMenuAction> {
    const decision = this.gate.guard(config.targetId, resolveActivation(config));
    if (decision.outcome === 'direct' && decision.action) {
      const action = decision.action;
      this.hideHint();
      // 旧面板按 dispatchAction 的同一规则静默关闭：不触发会取消新事务的 onClose
      this.close(false);
      if (config.speakNounOnActivate) config.onListenNoun?.();
      this.gate.run(config.targetId, action.id, () => action.onClick());
      return decision;
    }
    if (decision.outcome === 'disabled') {
      this.showHint(config, proj);
      return decision;
    }
    if (decision.outcome === 'noop') return decision;
    this.open(config, proj);
    return decision;
  }

  /**
   * 47 号 §3.1：物品卡被用户点选后的统一入口。
   * 选中的物品只有一个可直接执行的普通动作、且没有需要先读的提示时直接执行（与 activate 同一套门卫），
   * 否则就地展开物品级二级菜单。面板没开时保持关闭。
   */
  activateItemSelection(config: ObjectMenuConfig, proj: MenuProjection): ActivationDecision<ObjectMenuAction> {
    if (!this.isOpen) return { outcome: 'noop', action: null, reason: 'submenu-needs-panel' };
    const submenu = config.itemSubmenu;
    const decision = submenu ? this.gate.guard(config.targetId, resolveItemSubmenuActivation(submenu)) : null;
    if (decision?.outcome === 'direct' && decision.action) {
      const action = decision.action;
      this.close(false);
      this.gate.run(config.targetId, action.id, () => action.onClick());
      return decision;
    }
    this.update(config, proj);
    return decision ?? { outcome: 'panel', action: null, reason: 'submenu-needs-panel' };
  }

  /** 名词 + 状态轻提示：不可点、不挡地面点击、自动消失；不提交任何事务 */
  private showHint(config: ObjectMenuConfig, proj: MenuProjection): void {
    this.hideHint();
    const blocked = config.actions.find((a) => a.disabled || a.locked);
    const statusEn = config.subtitleEn ?? blocked?.en;
    const statusZh = config.subtitleEn ? config.subtitleZh : blocked?.zh;
    mount(
      this.hintEl,
      h('span', { class: 'oam-hint-title' }, bilingual(config.titleEn, config.titleZh, config.languageMode)),
      statusEn ? h('span', { class: 'oam-hint-status' }, bilingual(statusEn, statusZh ?? '', config.languageMode)) : null,
    );
    this.hintEl.dataset.targetId = config.targetId;
    const host = this.el.parentElement;
    if (host && this.hintEl.parentElement !== host) host.appendChild(this.hintEl);
    this.hintEl.hidden = false;
    this.hintEl.classList.add('is-open');
    this.placeHint(proj);
    config.onListenNoun?.();
    this.cancelHintTimer = this.scope.after(HINT_VISIBLE_MS, () => this.hideHint());
  }

  private placeHint(proj: MenuProjection): void {
    const r = this.resolveTargetRect(proj);
    const w = this.hintEl.offsetWidth || 168;
    const hgt = this.hintEl.offsetHeight || 46;
    const top = Math.max(proj.hudBottom ?? 0, proj.safeInsets?.top ?? 0) + 8;
    const left = (proj.safeInsets?.left ?? 0) + 8;
    const right = proj.stageW - (proj.safeInsets?.right ?? 0) - 8;
    const bottom = proj.stageH - (proj.safeInsets?.bottom ?? 0) - 8;
    const x = Math.max(left, Math.min(right - w, r.x + r.width / 2 - w / 2));
    let y = r.y - hgt - 10;
    if (y < top) y = Math.max(top, Math.min(bottom - hgt, r.y + r.height + 10));
    this.hintEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  private hideHint(): void {
    this.cancelHintTimer?.();
    this.cancelHintTimer = null;
    this.hintEl.hidden = true;
    this.hintEl.classList.remove('is-open');
    delete this.hintEl.dataset.targetId;
  }

  close(notify = true): void {
    const prev = this.cfg;
    const wasOpen = prev !== null || !this.el.hidden;
    this.cfg = null;
    this.page = 0;
    this.itemPage = 0;
    this.pointerTrack = null;
    this.lastLayout = null;
    this.lastPlacement = undefined;
    this.lastTransform = '';
    this.el.hidden = true;
    this.el.classList.remove('is-open');
    this.el.classList.remove('is-wrap-labels');
    this.labelOverrides.clear();
    for (const key of this.appliedAttrs) this.el.removeAttribute(key);
    this.appliedAttrs = [];
    delete this.el.dataset.targetId;
    delete this.el.dataset.placement;
    delete this.el.dataset.layoutMode;
    delete this.el.dataset.hideZh;
    this.invalidateSize();
    mount(this.el);
    if (wasOpen) this.emitLayout(null);
    if (notify) prev?.onClose?.();
  }

  private estimatePreferredSize(proj: MenuProjection): {
    width: number;
    height: number;
    expandWidth?: number;
    expandHeight?: number;
  } {
    const cfg = this.cfg;
    if (!cfg) return { width: 180, height: 110 };
    const hasGrid = Boolean(cfg.items || cfg.tabs || cfg.bodyAdapter);
    const manyTabs = (cfg.tabs?.length ?? 0) >= 6;
    const defaultW = cfg.preferredWidth ?? (hasGrid ? (proj.compact ? 236 : manyTabs ? 352 : 336) : proj.compact ? 196 : 244);
    const baseHead = 42;
    const bannerH = cfg.banner ? 38 : 0;
    const tabsH = cfg.tabs?.length ? 48 : 0;
    const qtyH = cfg.qty ? 50 : 0;
    const itemsH = cfg.items ? (proj.compact ? 132 : 240) : 0;
    const submenuH = cfg.itemSubmenu ? (proj.compact ? 118 : 164) : 0;
    const bodyH = cfg.bodyAdapter ? (proj.compact ? 140 : 220) : 0;
    const actRows = cfg.actions.length > 0 ? Math.min(3, Math.ceil(Math.min(cfg.actions.length, 6) / 2)) : 0;
    const actsH = actRows * (proj.compact ? 50 : 56);
    const moreH = cfg.onMore ? 44 : 0;
    const estH = Math.min(
      proj.stageH - 56,
      baseHead + bannerH + tabsH + qtyH + itemsH + submenuH + bodyH + actsH + (itemsH || bodyH ? 0 : moreH) + 24,
    );
    const expand = cfg.largeCatalog && !proj.compact;
    const expandWidth = expand ? Math.min(448, Math.max(defaultW, Math.round(proj.stageW * 0.37))) : undefined;
    const expandHeight = expand ? Math.min(640, Math.max(estH, Math.round(proj.stageH * 0.78))) : undefined;
    return { width: defaultW, height: Math.max(96, estH), expandWidth, expandHeight };
  }

  private resolveTargetRect(proj: MenuProjection): LogicalRect {
    if (proj.targetRect) return proj.targetRect;
    const halfW = proj.compact ? 28 : 36;
    const halfH = proj.compact ? 32 : 42;
    return {
      x: proj.logicalX - halfW,
      y: proj.logicalY - halfH,
      width: halfW * 2,
      height: halfH * 2,
    };
  }

  private computeLayout(proj: MenuProjection, useMeasured: boolean): PanelLayoutResult {
    const est = this.estimatePreferredSize(proj);
    useMeasured = useMeasured && !this.fixedSize;
    // Measure at the intended grid width: wrapping at max-content and then narrowing
    // the panel would reserve a phantom row or hide the footer on later pages.
    const gridWidth = useMeasured && !this.cfg?.largeCatalog && this.cfg?.items
      ? Math.min(est.width, proj.stageW - 16) : 0;
    if (gridWidth) this.el.style.width = `${gridWidth}px`;
    const measuredW = useMeasured ? gridWidth || this.el.offsetWidth : 0;
    // 高度取内容自然高度：面板被上一次布局的 max-height 裁短时 offsetHeight 偏小。外层的 scrollHeight 也不够——
    // 滚动区是会自己收缩的滚动容器，被裁掉的部分不在外层的 scrollHeight 里：要把滚动区「内容的高度」加回来，
    // 就地换成更高的一页（等车 → 上车付款）面板才长得到需要的高度（48 号浏览器实测：付款按钮被裁在面板外面）
    const scrollBody = useMeasured ? this.el.querySelector<HTMLElement>('.oam-scroll-body') : null;
    const naturalH = scrollBody ? this.el.offsetHeight - scrollBody.clientHeight + scrollBody.scrollHeight : 0;
    const measuredH = useMeasured ? Math.max(this.el.offsetHeight, this.el.scrollHeight, naturalH) : 0;
    const preferredWidth = measuredW > 60 ? Math.min(Math.max(measuredW, 140), (est.expandWidth ?? est.width) + 40) : est.width;
    const preferredHeight = measuredH > 40 ? Math.min(measuredH + (this.cfg?.largeCatalog ? 0 : 6), proj.stageH - 48) : est.height;

    return solvePanelLayout({
      stageW: proj.stageW,
      stageH: proj.stageH,
      safeInsets: proj.safeInsets,
      hudBottom: proj.hudBottom,
      targetRect: this.resolveTargetRect(proj),
      actorRect: proj.actorRect,
      avoidRects: proj.avoidRects,
      // 目录标题、查看更多和关闭须同排；靠墙时换侧，不能把物品挤成一列。
      minWidth: this.cfg?.items && this.cfg.showCloseButton ? (proj.compact ? 268 : 320) : undefined,
      preferredWidth: this.fixedSize?.width ?? preferredWidth,
      preferredHeight: this.fixedSize?.height ?? preferredHeight,
      expandWidth: this.fixedSize?.width ?? est.expandWidth,
      expandHeight: this.fixedSize?.height ?? est.expandHeight,
      compact: proj.compact,
      previousPlacement: this.lastPlacement,
      forceFull: this.cfg?.forceFull,
    });
  }

  /** 仅在坐标实际变化时更新位置和避让信息，跟随移动目标或镜头，不重建 DOM */
  reposition(proj: MenuProjection): void {
    this.lastProj = proj;
    if (!this.cfg || this.el.hidden) return;
    const last = this.placed;
    if (last) {
      const a = last.safeInsets, b = proj.safeInsets;
      if (last.stageW !== proj.stageW || last.stageH !== proj.stageH || last.rotationDeg !== proj.rotationDeg ||
          last.compact !== proj.compact || last.hudBottom !== proj.hudBottom || a?.top !== b?.top ||
          a?.bottom !== b?.bottom || a?.left !== b?.left || a?.right !== b?.right) this.invalidateSize();
      else if (last.logicalX === proj.logicalX && last.logicalY === proj.logicalY &&
        sameRect(last.targetRect, proj.targetRect) && sameRect(last.actorRect, proj.actorRect) &&
        last.avoidRects?.length === proj.avoidRects?.length &&
        !last.avoidRects?.some((r, i) => !sameRect(r, proj.avoidRects?.[i]))) return;
    }
    this.placed = proj;
    const previous = this.lastLayout;
    const layout = this.computeLayout(proj, true);
    if (last && this.placed && previous && sameRect(previous.rect, layout.rect) &&
        previous.placement === layout.placement && previous.layoutMode === layout.layoutMode &&
        previous.hideSecondaryZh === layout.hideSecondaryZh && previous.columns === layout.columns &&
        previous.maxPageItems === layout.maxPageItems && this.fixedSize) return;
    this.lastLayout = layout;
    this.lastPlacement = layout.placement;

    // 若降级状态变化（例如切入/退出 full 模式或 hideSecondaryZh），同步重绘一次
    if (previous?.placement !== layout.placement || previous.hideSecondaryZh !== layout.hideSecondaryZh ||
        previous.columns !== layout.columns || previous.maxPageItems !== layout.maxPageItems) {
      this.render();
    }

    const w = `${layout.rect.width}px`, h = `${layout.rect.height}px`;
    if (this.el.style.maxWidth !== w) this.el.style.maxWidth = w;
    if (this.el.style.maxHeight !== h) this.el.style.maxHeight = h;
    if (this.pageCount() > 1 || this.hasPagedItems()) {
      this.fixedSize ??= { width: layout.rect.width, height: layout.rect.height };
      if (this.el.style.width !== w) this.el.style.width = w;
      if (this.el.style.height !== h) this.el.style.height = h;
    }

    const tf = `translate3d(${Math.round(layout.rect.x)}px, ${Math.round(layout.rect.y)}px, 0)`;
    if (tf !== this.lastTransform) {
      this.lastTransform = tf;
      this.el.style.transform = tf;
    }
    if (this.el.dataset.placement !== layout.placement) this.el.dataset.placement = layout.placement;
    if (this.el.dataset.layoutMode !== layout.layoutMode) this.el.dataset.layoutMode = layout.layoutMode;
    const hideZh = String(layout.hideSecondaryZh);
    if (this.el.dataset.hideZh !== hideZh) this.el.dataset.hideZh = hideZh;
    this.emitLayout(layout);
  }

  private pageSize(): number {
    const layoutCap = this.lastLayout?.maxPageItems;
    const compact = this.lastProj?.compact ?? false;
    const base = compact ? 3 : 4;
    return layoutCap ? Math.min(base, Math.max(2, layoutCap)) : base;
  }

  private pageCount(): number {
    if (!this.cfg || this.cfg.actions.length === 0) return 1;
    return Math.max(1, Math.ceil(this.cfg.actions.length / this.pageSize()));
  }

  private itemsPerPage(): number {
    const cfg = this.cfg;
    if (!cfg) return 4;
    if (cfg.itemsPerPage) return cfg.itemsPerPage;
    const compact = this.lastProj?.compact ?? false;
    const cols = this.lastLayout?.columns ?? 2;
    const rectH = this.lastLayout?.rect.height ?? 260;
    const rows = compact ? 2 : rectH >= 380 ? 3 : 2;
    return Math.max(compact ? 3 : 4, cols * rows);
  }

  private smoothScrollBodyToTop(): void {
    const body = this.el.querySelector<HTMLElement>('.oam-scroll-body');
    if (!body) return;
    const reduced =
      document.documentElement.dataset.motion === 'off' ||
      (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (typeof body.scrollTo === 'function') {
      body.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    } else {
      body.scrollTop = 0;
    }
  }

  private itemPageCount(): number {
    const items = this.cfg?.items;
    if (!items || items.length === 0) return 1;
    return Math.max(1, Math.ceil(items.length / this.itemsPerPage()));
  }

  private hasPagedItems(): boolean {
    return Boolean(this.cfg?.items && this.itemPageCount() > 1);
  }

  turnPage(dir: -1 | 1): void {
    const total = this.pageCount();
    const next = Math.max(0, Math.min(total - 1, this.page + dir));
    if (next === this.page) return;
    this.page = next;
    this.render(true);
    this.smoothScrollBodyToTop();
  }

  turnItemPage(dir: -1 | 1): void {
    const total = this.itemPageCount();
    const next = Math.max(0, Math.min(total - 1, this.itemPage + dir));
    if (next === this.itemPage) return;
    this.itemPage = next;
    this.render(true);
    this.smoothScrollBodyToTop();
  }

  private dispatchAction(act: ObjectMenuAction): void {
    if (act.disabled || act.locked) return;
    const cfg = this.cfg;
    const kind: EntityActionKind = act.kind ?? 'execute';
    const shouldClose =
      (cfg?.autoCloseOnExecute !== false) && (kind === 'execute' || kind === 'confirm');
    const fn = act.onClick;
    if (shouldClose) {
      // 先清理面板再执行命令，防止 onClose 回调误取消新命令
      this.close(false);
    }
    this.gate.run(cfg?.targetId ?? '', act.id, fn);
  }

  private dispatchItem(item: EntityPanelItem): void {
    if (item.disabled) return;
    const cfg = this.cfg;
    const kind: EntityActionKind = item.kind ?? 'execute';
    const shouldClose =
      (cfg?.autoCloseOnExecute !== false) && (kind === 'execute' || kind === 'confirm');
    const fn = item.onClick;
    if (shouldClose) {
      this.close(false);
    }
    fn();
  }

  private render(resetScroll = false): void {
    const cfg = this.cfg;
    if (!cfg) return;
    const prevScroll = resetScroll ? 0 : (this.el.querySelector<HTMLElement>('.oam-scroll-body')?.scrollTop ?? 0);
    const layout = this.lastLayout;
    const isFull = layout?.placement === 'full' || cfg.forceFull === true;
    const showClose = cfg.showCloseButton === true || isFull;
    const perPage = this.pageSize();
    const totalPages = this.pageCount();
    if (this.page >= totalPages) this.page = Math.max(0, totalPages - 1);
    const slice = cfg.actions.slice(this.page * perPage, (this.page + 1) * perPage);

    // 标题即对象名，点击重听名词；默认不放独立 🔊/✕ 按钮
    const titleInner = [
      cfg.icon ? h('span', { class: 'oam-icon', 'aria-hidden': 'true' }, cloneOrNode(cfg.icon)) : null,
      h(
        'span',
        { class: 'oam-title-text' },
        bilingual(cfg.titleEn, cfg.titleZh, cfg.languageMode),
        cfg.subtitleEn
          ? h('span', { class: 'oam-subtitle' }, bilingual(cfg.subtitleEn, cfg.subtitleZh ?? '', cfg.languageMode))
          : null,
      ),
      cfg.priceLabel ? h('span', { class: 'oam-price-tag', 'data-oam-price': 'true' }, cfg.priceLabel) : null,
    ];

    const titleEl = cfg.onListenNoun
      ? h(
          'button',
          {
            type: 'button',
            class: 'oam-title oam-title-btn',
            'data-oam-listen': 'true',
            'aria-label': `${cfg.titleEn} ${cfg.titleZh}`,
            onclick: (e: Event) => {
              e.stopPropagation();
              cfg.onListenNoun?.();
            },
          },
          ...titleInner,
        )
      : h('div', { class: 'oam-title' }, ...titleInner);

    const moreInHeader = cfg.showCloseButton === true;
    const moreButton = cfg.onMore
      ? h(
          'button',
          {
            type: 'button',
            class: moreInHeader ? 'oam-tool-btn oam-more-tool' : 'oam-btn oam-more-btn oam-v-purple',
            'data-oam-more': 'true',
            'aria-label': `${cfg.moreEn ?? 'More'} ${cfg.moreZh ?? '更多'}`,
            onclick: (e: Event) => {
              e.stopPropagation();
              const moreFn = cfg.onMore;
              if (cfg.moreKind === 'execute' || cfg.moreKind === 'confirm') {
                this.close(false);
              }
              moreFn?.();
            },
          },
          moreInHeader ? null : h('span', { class: 'oam-btn-ico', 'aria-hidden': 'true' }, '⋯'),
          h(
            'span',
            { class: 'oam-btn-lbl' },
            bilingual(cfg.moreEn ?? 'More', cfg.moreZh ?? '更多', cfg.languageMode),
          ),
        )
      : null;
    const header = h(
      'div',
      { class: 'oam-head' },
      titleEl,
      showClose
        ? h(
            'div',
            { class: 'oam-head-tools' },
            moreInHeader ? moreButton : null,
            h(
              'button',
              {
                type: 'button',
                class: 'oam-tool-btn oam-close-btn',
                'data-oam-close': 'true',
                'aria-label': 'Close 关闭',
                onclick: (e: Event) => {
                  e.stopPropagation();
                  this.close();
                },
              },
              '✕',
            ),
          )
        : null,
    );

    const bannerEl = cfg.banner
      ? h(
          'div',
          { class: `oam-banner is-${cfg.banner.tone}`, 'data-oam-banner': cfg.banner.tone, role: 'status' },
          bilingual(cfg.banner.en, cfg.banner.zh, cfg.languageMode),
        )
      : null;

    const tabsEl = cfg.tabs?.length
      ? h(
          'div',
          { class: cfg.largeCatalog ? 'oam-tabs oam-catalog-tabs' : 'oam-tabs', role: 'tablist', 'aria-label': '分类' },
          ...cfg.tabs.map((tab) => {
            const active = tab.id === cfg.activeTabId;
            return h(
              'button',
              {
                type: 'button',
                role: 'tab',
                class: `oam-tab-btn${active ? ' is-active' : ''}`,
                'data-oam-tab': tab.id,
                'aria-selected': active ? 'true' : 'false',
                'aria-label': `${tab.en} ${tab.zh}`,
                onclick: (e: Event) => {
                  e.stopPropagation();
                  this.itemPage = 0;
                  cfg.onSelectTab?.(tab.id);
                },
              },
              h('span', { class: 'oam-tab-ico', 'aria-hidden': 'true' }, cloneOrNode(tab.icon)),
              h('span', { class: 'oam-tab-en' }, tab.en),
              tab.badge ? h('span', { class: 'oam-tab-badge' }, tab.badge) : null,
            );
          }),
        )
      : null;

    const qtyRow = cfg.qty
      ? h(
          'div',
          { class: 'oam-qty-row', 'data-oam-qty': String(cfg.qty.value) },
          h(
            'button',
            {
              type: 'button',
              class: 'oam-qty-btn',
              'data-oam-qty-dec': 'true',
              disabled: cfg.qty.value <= cfg.qty.min,
              'aria-label': 'Decrease quantity 减少数量',
              onclick: (e: Event) => {
                e.stopPropagation();
                if (cfg.qty && cfg.qty.value > cfg.qty.min) cfg.qty.onChange(cfg.qty.value - 1);
              },
            },
            '−',
          ),
          h(
            'span',
            { class: 'oam-qty-val' },
            cfg.qty.unitPrice !== undefined
              ? `×${cfg.qty.value} · ${cfg.qty.value * cfg.qty.unitPrice} ★`
              : `×${cfg.qty.value}`,
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'oam-qty-btn',
              'data-oam-qty-inc': 'true',
              disabled: cfg.qty.value >= cfg.qty.max,
              'aria-label': 'Increase quantity 增加数量',
              onclick: (e: Event) => {
                e.stopPropagation();
                if (cfg.qty && cfg.qty.value < cfg.qty.max) cfg.qty.onChange(cfg.qty.value + 1);
              },
            },
            '+',
          ),
        )
      : null;

    let itemsSection: HTMLElement | null = null;
    if (cfg.items) {
      const iPerPage = this.itemsPerPage();
      const iPages = this.itemPageCount();
      if (this.itemPage >= iPages) this.itemPage = Math.max(0, iPages - 1);
      const itemSlice = cfg.items.slice(this.itemPage * iPerPage, (this.itemPage + 1) * iPerPage);
      const cols = cfg.itemsPerPage && iPerPage % 4 === 0 && layout
        ? layout.rect.width >= 320 ? 4 : Math.min(2, layout.columns)
        : layout?.columns ?? 2;

      const gridEl =
        itemSlice.length > 0
          ? h(
              'div',
              { class: `oam-item-grid cols-${cols}`, 'data-oam-item-grid': 'true' },
              ...itemSlice.map((item) => {
                const extraProps: Record<string, unknown> = {
                  type: 'button',
                  class: `oam-item-tile${item.active ? ' is-active' : ''}${item.worn ? ' is-worn' : ''}`,
                  'data-panel-item-id': item.id,
                  'data-panel-item-drag': item.draggable || item.onDragStart ? 'true' : undefined,
                  'aria-pressed': item.active || item.worn ? 'true' : undefined,
                  'aria-label': `${item.en} ${item.zh}`,
                  disabled: Boolean(item.disabled),
                  onclick: (e: Event) => {
                    e.stopPropagation();
                    this.dispatchItem(item);
                  },
                };
                if (item.dataAttrs) {
                  for (const [k, v] of Object.entries(item.dataAttrs)) {
                    extraProps[k] = v;
                  }
                }
                return h(
                  'button',
                  extraProps,
                  h('span', { class: 'oam-item-art', 'aria-hidden': 'true' }, typeof item.icon === 'function' ? item.icon() : cloneOrNode(item.icon)),
                  h('span', { class: 'oam-item-lbl' }, bilingual(item.en, item.zh, cfg.languageMode)),
                  item.priceLabel ? h('span', { class: 'oam-item-price' }, item.priceLabel) : null,
                  item.badge
                    ? h('span', { class: `oam-btn-badge${item.worn ? ' is-worn-badge' : ''}` }, item.worn ? `✓ ${item.badge}` : item.badge)
                    : item.worn
                      ? h('span', { class: 'oam-item-worn', 'aria-hidden': 'true' }, '✓')
                      : null,
                );
              }),
            )
          : h(
              'div',
              { class: 'oam-empty-tip' },
              bilingual(cfg.itemsEmptyEn ?? 'Nothing here yet.', cfg.itemsEmptyZh ?? '这里暂时没有物品', cfg.languageMode),
            );

      const itemPager =
        iPages > 1
          ? h(
              'div',
              { class: 'oam-item-pager', 'data-oam-item-page': `${this.itemPage + 1}/${iPages}` },
              h(
                'button',
                {
                  type: 'button',
                  class: 'oam-nav-btn oam-nav-sm',
                  'data-oam-item-prev': 'true',
                  disabled: this.itemPage <= 0,
                  'aria-label': 'Previous page 上一页',
                  onclick: (e: Event) => {
                    e.stopPropagation();
                    this.turnItemPage(-1);
                  },
                },
                '‹',
              ),
              h('span', { class: 'oam-page-num' }, `${this.itemPage + 1}/${iPages}`),
              h(
                'button',
                {
                  type: 'button',
                  class: 'oam-nav-btn oam-nav-sm',
                  'data-oam-item-next': 'true',
                  disabled: this.itemPage >= iPages - 1,
                  'aria-label': 'Next page 下一页',
                  onclick: (e: Event) => {
                    e.stopPropagation();
                    this.turnItemPage(1);
                  },
                },
                '›',
              ),
            )
          : null;

      itemsSection = h('div', { class: 'oam-items-wrap' }, gridEl, itemPager);
    }

    let submenuSection: HTMLElement | null = null;
    if (cfg.itemSubmenu) {
      const sub = cfg.itemSubmenu;
      const subTitleInner = [
        h('span', { class: 'oam-sub-art', 'aria-hidden': 'true' }, cloneOrNode(sub.icon)),
        h(
          'span',
          { class: 'oam-sub-meta' },
          h('span', { class: 'oam-sub-title' }, bilingual(sub.titleEn, sub.titleZh, cfg.languageMode)),
          sub.statusEn
            ? h('span', { class: 'oam-sub-status' }, bilingual(sub.statusEn, sub.statusZh ?? '', cfg.languageMode))
            : null,
        ),
      ];
      const subHeader = sub.onListenTitle
        ? h(
            'button',
            {
              type: 'button',
              class: 'oam-sub-head oam-sub-head-btn',
              'data-oam-sub-listen': 'true',
              'aria-label': `${sub.titleEn} ${sub.titleZh}`,
              onclick: (e: Event) => {
                e.stopPropagation();
                sub.onListenTitle?.();
              },
            },
            ...subTitleInner,
          )
        : h('div', { class: 'oam-sub-head' }, ...subTitleInner);

      const subHint = sub.hintEn
        ? h('div', { class: 'oam-sub-hint', role: 'status' }, bilingual(sub.hintEn, sub.hintZh ?? '', cfg.languageMode))
        : null;

      const subActions =
        sub.actions.length > 0
          ? h(
              'div',
              { class: 'oam-sub-actions' },
              ...sub.actions.map((act) => this.labelOf(act)).map((act) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: `oam-btn oam-sub-btn oam-v-${act.variant ?? 'cream'}${act.active ? ' is-active' : ''}${act.locked ? ' is-locked' : ''}`,
                    'data-oam-sub-action': act.id,
                    'data-oam-action': act.id,
                    'data-oam-kind': act.kind ?? 'execute',
                    'aria-label': `${act.en} ${act.zh}`,
                    disabled: Boolean(act.disabled),
                    onclick: (e: Event) => {
                      e.stopPropagation();
                      this.dispatchAction(act);
                    },
                  },
                  h('span', { class: 'oam-btn-ico', 'aria-hidden': 'true' }, act.locked ? '🔒' : cloneOrNode(act.icon)),
                  h('span', { class: 'oam-btn-lbl' }, bilingual(act.en, act.zh, cfg.languageMode)),
                  act.badge ? h('span', { class: 'oam-btn-badge' }, act.badge) : null,
                ),
              ),
            )
          : null;

      submenuSection = h(
        'div',
        {
          class: 'oam-item-submenu',
          'data-oam-item-submenu': sub.itemId,
          role: 'region',
          'aria-label': `${sub.titleEn} ${sub.titleZh}`,
        },
        subHeader,
        subHint,
        subActions,
      );
    }

    let adapterHost: HTMLElement | null = null;
    if (cfg.bodyAdapter) {
      adapterHost = h('div', { class: 'oam-adapter-body' });
      cfg.bodyAdapter(adapterHost);
    }

    const actionRow =
      slice.length > 0 || (moreButton && !moreInHeader)
        ? h(
            'div',
            {
              class: `oam-actions-row${layout?.layoutMode === 'side' ? ' is-side-layout' : ''}`,
              'data-oam-page': `${this.page + 1}/${totalPages}`,
            },
            totalPages > 1
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'oam-nav-btn',
                    'data-oam-prev': 'true',
                    disabled: this.page <= 0,
                    'aria-label': 'Previous actions 上一页',
                    onclick: (e: Event) => {
                      e.stopPropagation();
                      this.turnPage(-1);
                    },
                  },
                  '‹',
                )
              : null,
            h(
              'div',
              { class: `oam-buttons cols-${layout?.columns ?? 2}` },
              ...slice.map((act) => this.labelOf(act)).map((act) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: `oam-btn oam-v-${act.variant ?? 'cream'}${act.active ? ' is-active' : ''}${act.locked ? ' is-locked' : ''}`,
                    'data-oam-action': act.id,
                    'data-oam-kind': act.kind ?? 'execute',
                    'aria-pressed': act.active ? 'true' : undefined,
                    'aria-label': `${act.en} ${act.zh}`,
                    disabled: Boolean(act.disabled),
                    onclick: (e: Event) => {
                      e.stopPropagation();
                      this.dispatchAction(act);
                    },
                  },
                  h('span', { class: 'oam-btn-ico', 'aria-hidden': 'true' }, act.locked ? '🔒' : cloneOrNode(act.icon)),
                  h('span', { class: 'oam-btn-lbl' }, bilingual(act.en, act.zh, cfg.languageMode)),
                  act.badge ? h('span', { class: 'oam-btn-badge' }, act.badge) : null,
                ),
              ),
              moreInHeader ? null : moreButton,
            ),
            totalPages > 1
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'oam-nav-btn',
                    'data-oam-next': 'true',
                    disabled: this.page >= totalPages - 1,
                    'aria-label': 'Next actions 下一页',
                    onclick: (e: Event) => {
                      e.stopPropagation();
                      this.turnPage(1);
                    },
                  },
                  '›',
                )
              : null,
          )
        : null;

    const pageDots =
      totalPages > 1
        ? h(
            'div',
            { class: 'oam-dots', 'aria-hidden': 'true' },
            ...Array.from({ length: totalPages }, (_, i) =>
              h('span', { class: `oam-dot${i === this.page ? ' is-active' : ''}` }),
            ),
          )
        : null;

    const scrollBody = h(
      'div',
      { class: 'oam-scroll-body' },
      bannerEl,
      tabsEl,
      qtyRow,
      itemsSection,
      submenuSection,
      adapterHost,
      actionRow,
      pageDots,
    );

    mount(this.el, header, scrollBody);
    if (!resetScroll && prevScroll > 0) {
      scrollBody.scrollTop = prevScroll;
    }
  }
}
