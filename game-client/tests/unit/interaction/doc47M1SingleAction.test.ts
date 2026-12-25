/**
 * 47 号 M1 — 公共单动作激活分派（纯逻辑）。
 *
 * 覆盖 §3.3 要求的分型矩阵：单 / 双 / 零、禁用、confirm / edit / navigate、数量、物品、页签、More、完整面板、
 * 提醒条、子菜单，以及直接执行的重入 / 连点 / 抛错 / 异步防重。
 * 面板的 DOM 落地（不创建菜单、旧面板静默关闭、update 永不触发）由 iPad E2E 验证。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ActivationGate,
  DIRECT_REPEAT_GUARD_MS,
  resolveActivation,
  resolveItemSubmenuActivation,
  type ActivationActionLike,
  type ActivationConfigLike,
} from '../../../src/core/interaction/activation';

const act = (id: string, extra: Partial<ActivationActionLike> = {}): ActivationActionLike => ({ id, ...extra });
const cfg = (over: Partial<ActivationConfigLike> = {}): ActivationConfigLike => ({ targetId: 't1', actions: [], ...over });

describe('47 M1 — resolveActivation 分型', () => {
  it('单一可用 execute：无其它内容 → direct，只带那一个动作', () => {
    const d = resolveActivation(cfg({ actions: [act('open')] }));
    expect(d).toEqual({ outcome: 'direct', action: { id: 'open' }, reason: 'single-execute' });
  });

  it('未标 kind 的动作按 execute 处理（现有场景的默认写法）', () => {
    expect(resolveActivation(cfg({ actions: [act('walk_enter')] })).outcome).toBe('direct');
  });

  it('两个可见动作 → 保留面板', () => {
    const d = resolveActivation(cfg({ actions: [act('sit'), act('look')] }));
    expect(d).toEqual({ outcome: 'panel', action: null, reason: 'multiple-actions' });
  });

  it('两个动作里一个禁用：选择仍有意义 → 保留面板，不把禁用项当成不存在', () => {
    const d = resolveActivation(cfg({ actions: [act('knock', { disabled: true }), act('walk')] }));
    expect(d.outcome).toBe('panel');
    expect(d.reason).toBe('multiple-actions');
  });

  it('0 个动作 → 轻提示，不触发', () => {
    expect(resolveActivation(cfg())).toEqual({ outcome: 'disabled', action: null, reason: 'no-actions' });
  });

  it('只剩禁用 / 锁定动作 → 轻提示，不强行触发', () => {
    expect(resolveActivation(cfg({ actions: [act('sit', { disabled: true })] })).reason).toBe('all-disabled');
    expect(resolveActivation(cfg({ actions: [act('enter', { locked: true })] })).reason).toBe('all-disabled');
  });

  it('confirm / edit 永不跳过（数量、价格、权限、不可逆操作）', () => {
    expect(resolveActivation(cfg({ actions: [act('buy', { kind: 'confirm' })] }))).toEqual({ outcome: 'panel', action: null, reason: 'single-confirm' });
    expect(resolveActivation(cfg({ actions: [act('qty', { kind: 'edit' })] }))).toEqual({ outcome: 'panel', action: null, reason: 'single-edit' });
  });

  it('navigate 只有显式声明 directEligible 才直达', () => {
    expect(resolveActivation(cfg({ actions: [act('page', { kind: 'navigate' })] }))).toEqual({ outcome: 'panel', action: null, reason: 'single-navigate' });
    expect(resolveActivation(cfg({ actions: [act('open_book', { kind: 'navigate', directEligible: true })] }))).toEqual({
      outcome: 'direct',
      action: { id: 'open_book', kind: 'navigate', directEligible: true },
      reason: 'single-navigate',
    });
  });

  it.each([
    ['qty', { qty: { value: 1 } }, 'has-qty'],
    ['tabs', { tabs: [{ id: 'a' }] }, 'has-tabs'],
    ['items', { items: [] }, 'has-items'],
    ['itemSubmenu', { itemSubmenu: { itemId: 'i1', actions: [] } }, 'has-item-submenu'],
    ['bodyAdapter', { bodyAdapter: () => undefined }, 'has-body'],
    ['onMore', { onMore: () => undefined }, 'has-more'],
    ['forceFull', { forceFull: true }, 'force-full'],
    ['banner', { banner: { tone: 'offline' } }, 'has-banner'],
  ])('带 %s 时保留面板，哪怕只有一个动作', (_name, extra, reason) => {
    const d = resolveActivation(cfg({ actions: [act('only')], ...(extra as Partial<ActivationConfigLike>) }));
    expect(d).toEqual({ outcome: 'panel', action: null, reason });
  });

  it('空页签数组不算内容；null / undefined 的可选内容也不算', () => {
    expect(resolveActivation(cfg({ actions: [act('only')], tabs: [], items: null, itemSubmenu: null, banner: null })).outcome).toBe('direct');
  });

  it('分型只取决于配置本身：同一配置每次结果一致，不含任何场景分支', () => {
    const c = cfg({ actions: [act('a'), act('b')] });
    expect(resolveActivation(c)).toEqual(resolveActivation(c));
  });
});

describe('47 M1 — 物品级子菜单分型', () => {
  it('只有一个可执行的普通动作、没有需要先读的提示 → direct（状态描述行不挡）', () => {
    const d = resolveItemSubmenuActivation({ itemId: 'dress_pink', actions: [act('wear_dress_pink', { kind: 'execute' })] });
    expect(d.outcome).toBe('direct');
    expect(d.action?.id).toBe('wear_dress_pink');
    expect(d.reason).toBe('submenu-single-execute');
  });

  it('选择手槽 / 多个动作 → 保留子菜单', () => {
    expect(resolveItemSubmenuActivation({ itemId: 'bag', actions: [act('carry_left'), act('carry_right')] }).outcome).toBe('panel');
  });

  it('有需要先读的提示 → 保留子菜单', () => {
    const d = resolveItemSubmenuActivation({ itemId: 'bag', actions: [act('wear_backpack')], hintEn: 'Take off your current backpack first.', hintZh: '先取下' });
    expect(d.outcome).toBe('panel');
    expect(d.reason).toBe('submenu-needs-panel');
  });

  it('唯一动作被禁用 / 锁定 / 不是 execute → 保留子菜单', () => {
    expect(resolveItemSubmenuActivation({ itemId: 'x', actions: [act('wear', { disabled: true })] }).outcome).toBe('panel');
    expect(resolveItemSubmenuActivation({ itemId: 'x', actions: [act('wear', { locked: true })] }).outcome).toBe('panel');
    expect(resolveItemSubmenuActivation({ itemId: 'x', actions: [act('buy', { kind: 'confirm' })] }).outcome).toBe('panel');
    expect(resolveItemSubmenuActivation({ itemId: 'x', actions: [] }).outcome).toBe('panel');
  });
});

describe('47 M1 — ActivationGate：一次激活只执行一次', () => {
  const direct = (targetId = 't1', id = 'open') => resolveActivation({ targetId, actions: [act(id)] });

  it('同一目标在保护间隔内连点：第二次 noop，动作不会执行两遍', () => {
    let now = 1000;
    const gate = new ActivationGate(() => now);
    const run = vi.fn();
    expect(gate.guard('t1', direct()).outcome).toBe('direct');
    gate.run('t1', 'open', run);
    now += DIRECT_REPEAT_GUARD_MS - 1;
    expect(gate.guard('t1', direct())).toEqual({ outcome: 'noop', action: null, reason: 'repeat-activation' });
    now += 1;
    expect(gate.guard('t1', direct()).outcome).toBe('direct');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('不同目标互不影响', () => {
    const gate = new ActivationGate(() => 1000);
    gate.run('t1', 'open', () => undefined);
    expect(gate.guard('t2', direct('t2', 'open')).outcome).toBe('direct');
  });

  it('同步重入：动作回调里对同一目标、同一动作再次直接激活 → noop，不会死循环', () => {
    const gate = new ActivationGate(() => 1000);
    let runs = 0;
    // 动作回调里又对同一目标、同一动作发起直接激活（真实场景里可能是「到了再执行一次」的同步链）
    const action = (): void => {
      runs += 1;
      const d = gate.guard('t1', direct());
      if (d.outcome === 'direct' && d.action) gate.run('t1', d.action.id, action);
    };
    gate.run('t1', 'open', action);
    expect(runs).toBe(1);
    // 派发结束后同目标仍在保护间隔内：按连点处理
    expect(gate.guard('t1', direct())).toEqual({ outcome: 'noop', action: null, reason: 'repeat-activation' });
  });

  it('回调里为同一目标打开面板 / 轻提示不受门卫限制（它们不提交事务）', () => {
    const gate = new ActivationGate(() => 1000);
    gate.run('t1', 'open', () => {
      expect(gate.guard('t1', { outcome: 'panel', action: null, reason: 'multiple-actions' }).outcome).toBe('panel');
      expect(gate.guard('t1', { outcome: 'disabled', action: null, reason: 'no-actions' }).outcome).toBe('disabled');
    });
  });

  it('回调抛错：门卫不会卡在「派发中」，后续激活照常判定', () => {
    let now = 1000;
    const gate = new ActivationGate(() => now);
    expect(() => gate.run('t1', 'open', () => { throw new Error('boom'); })).toThrow('boom');
    expect(gate.guard('t1', direct())).toEqual({ outcome: 'noop', action: null, reason: 'repeat-activation' });
    now += DIRECT_REPEAT_GUARD_MS;
    expect(gate.guard('t1', direct()).outcome).toBe('direct');
  });

  it('异步回调（走到位之后再触发的后续激活）不算重入，但仍受同目标连点保护', async () => {
    let now = 1000;
    const gate = new ActivationGate(() => now);
    gate.run('t1', 'walk', () => undefined);
    await Promise.resolve();
    expect(gate.guard('t1', direct('t1', 'follow_up')).outcome).toBe('noop');
    now += DIRECT_REPEAT_GUARD_MS;
    expect(gate.guard('t1', direct('t1', 'follow_up')).outcome).toBe('direct');
  });

  it('面板 / 轻提示结果原样透传', () => {
    const gate = new ActivationGate(() => 1000);
    const panel = { outcome: 'panel', action: null, reason: 'has-items' } as const;
    expect(gate.guard('t1', panel)).toBe(panel);
  });
});
