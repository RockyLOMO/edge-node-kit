/**
 * 47 号 §3.1：公共单动作激活分派（纯逻辑，零 DOM 依赖）。
 *
 * 所有真实物件 / 建筑的初次点击与键盘激活都先经过这里，再由 EntityInteractionPanel 落地：
 * - 只有一个可直接执行的有效动作、且没有其它选项 / 详情 / 必要确认时，直接执行那一个动作（不弹空菜单）；
 * - 有数量、分类、物品列表、子菜单、业务内容、More、完整面板、必要提醒条时保留原面板；
 * - 0 个动作或只剩禁用 / 锁定动作时只给名词 / 状态轻提示，绝不强行触发；
 * - update / reposition / 重绘 / 自动恢复不属于激活入口，永远不会触发动作；
 * - 同一次激活只执行一次：同步重入与同一目标的连点由 ActivationGate 拦下。
 *
 * 这里只做分型，不含任何 sceneId 分支；场景只负责按当前真实状态给出 actions 与内容字段。
 */

export type ActivationActionKind = 'execute' | 'navigate' | 'edit' | 'confirm';

export interface ActivationActionLike {
  readonly id: string;
  readonly kind?: ActivationActionKind;
  readonly disabled?: boolean;
  readonly locked?: boolean;
  /**
   * navigate 动作只有显式声明「直接打开也安全、没有额外表单」时才允许直达；
   * 普通的翻页 / 分类 / 子页 navigate 不算。
   */
  readonly directEligible?: boolean;
}

export interface ActivationSubmenuLike<A extends ActivationActionLike = ActivationActionLike> {
  readonly itemId: string;
  readonly actions: readonly A[];
  /** 需要用户读一眼再决定的提示（例如「右手正拿着东西」）：有它就保留子菜单 */
  readonly hintEn?: string;
  readonly hintZh?: string;
}

export interface ActivationConfigLike<A extends ActivationActionLike = ActivationActionLike> {
  readonly targetId: string;
  readonly actions: readonly A[];
  readonly qty?: unknown;
  readonly tabs?: readonly unknown[] | null;
  readonly items?: readonly unknown[] | null;
  readonly itemSubmenu?: ActivationSubmenuLike<A> | null;
  readonly bodyAdapter?: unknown;
  readonly onMore?: unknown;
  readonly forceFull?: boolean;
  readonly banner?: unknown;
}

export type ActivationOutcome = 'direct' | 'panel' | 'disabled' | 'noop';

export type ActivationReason =
  | 'single-execute'
  | 'single-navigate'
  | 'single-confirm'
  | 'single-edit'
  | 'multiple-actions'
  | 'all-disabled'
  | 'no-actions'
  | 'has-qty'
  | 'has-tabs'
  | 'has-items'
  | 'has-item-submenu'
  | 'has-body'
  | 'has-more'
  | 'force-full'
  | 'has-banner'
  | 'submenu-single-execute'
  | 'submenu-needs-panel'
  | 'reentrant'
  | 'repeat-activation';

export interface ActivationDecision<A extends ActivationActionLike = ActivationActionLike> {
  readonly outcome: ActivationOutcome;
  /** 仅 direct：被直接执行的那一个动作 */
  readonly action: A | null;
  /** 审计用原因码 */
  readonly reason: ActivationReason;
}

function decide<A extends ActivationActionLike>(
  action: A | null,
  outcome: ActivationOutcome,
  reason: ActivationReason,
): ActivationDecision<A> {
  return { outcome, action, reason };
}
/**
 * 按当前业务状态判断一次用户激活应该直接执行、展开面板，还是只给轻提示。
 * 显式隐藏的动作不在 actions 里；disabled / locked 的可见动作不会被当成不存在。
 */
export function resolveActivation<A extends ActivationActionLike>(config: ActivationConfigLike<A>): ActivationDecision<A> {
  // 有任何额外内容 / 选择 / 必要提醒：保留面板，哪怕只有一个动作
  if (config.qty) return decide<A>(null, 'panel', 'has-qty');
  if (config.tabs?.length) return decide<A>(null, 'panel', 'has-tabs');
  if (config.items) return decide<A>(null, 'panel', 'has-items');
  if (config.itemSubmenu) return decide<A>(null, 'panel', 'has-item-submenu');
  if (config.bodyAdapter) return decide<A>(null, 'panel', 'has-body');
  if (config.onMore) return decide<A>(null, 'panel', 'has-more');
  if (config.forceFull) return decide<A>(null, 'panel', 'force-full');
  if (config.banner) return decide<A>(null, 'panel', 'has-banner');

  const actions = config.actions;
  const usable = actions.filter((a) => !a.disabled && !a.locked);
  if (usable.length === 0) return decide<A>(null, 'disabled', actions.length ? 'all-disabled' : 'no-actions');
  // 有多个可见动作（哪怕其中有禁用项）：选择本身有意义，保留面板
  if (actions.length !== 1) return decide<A>(null, 'panel', 'multiple-actions');

  const only = usable[0];
  const kind: ActivationActionKind = only.kind ?? 'execute';
  if (kind === 'execute') return decide(only, 'direct', 'single-execute');
  if (kind === 'navigate') {
    return only.directEligible === true ? decide(only, 'direct', 'single-navigate') : decide<A>(null, 'panel', 'single-navigate');
  }
  // confirm / edit：数量、价格、权限、不可逆操作绝不跳过
  return decide<A>(null, 'panel', kind === 'confirm' ? 'single-confirm' : 'single-edit');
}

/**
 * 物品级二级菜单的同规则分派：只有一件可直接执行的普通动作、且没有需要先读的提示时直接执行；
 * 购买、选择手槽、数量、状态提示、多个动作或禁用动作都保留子菜单。
 */
export function resolveItemSubmenuActivation<A extends ActivationActionLike>(
  submenu: ActivationSubmenuLike<A>,
): ActivationDecision<A> {
  const actions = submenu.actions;
  const usable = actions.filter((a) => !a.disabled && !a.locked);
  const single = actions.length === 1 && usable.length === 1 && (usable[0].kind ?? 'execute') === 'execute';
  if (single && !submenu.hintEn && !submenu.hintZh) return decide(usable[0], 'direct', 'submenu-single-execute');
  return decide<A>(null, 'panel', 'submenu-needs-panel');
}

/** 同一目标两次直接执行之间的最短间隔：孩子连点 / 同步回调链不会把一个动作执行两遍 */
export const DIRECT_REPEAT_GUARD_MS = 350;

/**
 * 直接执行的门卫：只做判定与记账，不碰 DOM、不执行业务回调。
 * - 同步重入：某个动作的回调里又对同一目标、同一动作发起直接激活 → noop（防死循环与双执行）；
 * - 同目标连点：距离上一次直接执行不足 DIRECT_REPEAT_GUARD_MS → noop；
 * - 展开面板 / 轻提示不受限制（它们不提交任何事务）。
 */
export class ActivationGate {
  private lastDirect: { targetId: string; actionId: string; at: number } | null = null;
  private dispatching: { targetId: string; actionId: string } | null = null;

  constructor(private readonly now: () => number) {}

  /** 包住一次直接执行：回调抛错也不会让门卫卡在「派发中」 */
  run(targetId: string, actionId: string, fn: () => void): void {
    this.lastDirect = { targetId, actionId, at: this.now() };
    this.dispatching = { targetId, actionId };
    try {
      fn();
    } finally {
      this.dispatching = null;
    }
  }

  /** 在纯分型结果之上叠加重入 / 连点保护 */
  guard<A extends ActivationActionLike>(targetId: string, base: ActivationDecision<A>): ActivationDecision<A> {
    if (base.outcome !== 'direct' || !base.action) return base;
    const cur = this.dispatching;
    if (cur && cur.targetId === targetId && cur.actionId === base.action.id) return decide<A>(null, 'noop', 'reentrant');
    const last = this.lastDirect;
    if (last && last.targetId === targetId && this.now() - last.at < DIRECT_REPEAT_GUARD_MS) {
      return decide<A>(null, 'noop', 'repeat-activation');
    }
    return base;
  }
}
