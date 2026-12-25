import { describe, expect, it, vi } from 'vitest';
import { SceneScope } from '../../../src/ui/scope';
import { computeSafeStage, fitIntoSafeStage } from '../../../src/ui/stageLayout';
import { shouldShowOrientationGuard } from '../../../src/ui/platform/orientationGuard';

describe('M0 · SceneScope', () => {
  it('按后进先出顺序清理资源并统计存活作用域数，且 guard 在销毁后屏蔽回调', () => {
    const base = SceneScope.aliveCount;
    const scope = new SceneScope();
    expect(SceneScope.aliveCount).toBe(base + 1);
    expect(scope.active).toBe(true);

    const order: string[] = [];
    scope.own(() => order.push('first'));
    const removeSecond = scope.own(() => order.push('second'));
    scope.own(() => order.push('third'));
    expect(scope.size).toBe(3);

    removeSecond();
    expect(order).toEqual(['second']);
    expect(scope.size).toBe(2);

    const guarded = scope.guard((n: number) => n * 2);
    expect(guarded(4)).toBe(8);

    scope.dispose();
    expect(scope.active).toBe(false);
    expect(scope.size).toBe(0);
    expect(SceneScope.aliveCount).toBe(base);
    expect(order).toEqual(['second', 'third', 'first']);
    expect(guarded(4)).toBeUndefined();

    // 销毁后新登记的清理函数立即执行，幂等 dispose 不重复减计数
    const late = vi.fn();
    scope.own(late);
    expect(late).toHaveBeenCalledTimes(1);
    scope.dispose();
    expect(SceneScope.aliveCount).toBe(base);
  });

  it('after / every 定时器在 dispose 时自动取消', () => {
    vi.useFakeTimers();
    try {
      const scope = new SceneScope();
      const once = vi.fn();
      const loop = vi.fn();
      scope.after(100, once);
      scope.every(50, loop);

      vi.advanceTimersByTime(60);
      expect(loop).toHaveBeenCalledTimes(1);
      expect(once).not.toHaveBeenCalled();

      scope.dispose();
      vi.advanceTimersByTime(500);
      expect(loop).toHaveBeenCalledTimes(1);
      expect(once).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('M0 · stageLayout 安全舞台区域计算', () => {
  it('扣除顶部动作条与底部家具抽屉后，在 iPad Air 11" 横屏上精确计算安全区', () => {
    const stage = { x: 0, y: 64, width: 1180, height: 756 };
    const topDock = { x: 140, y: 72, width: 900, height: 74 };
    const bottomDrawer = { x: 40, y: 650, width: 1100, height: 170 };

    const res = computeSafeStage(stage, [topDock, bottomDrawer]);
    expect(res.insets.top).toBe(82); // 72+74 - 64
    expect(res.insets.bottom).toBe(170); // 64+756 - 650
    expect(res.insets.left).toBe(0);
    expect(res.insets.right).toBe(0);
    expect(res.rect.height).toBe(756 - 82 - 170);

    const fitted = fitIntoSafeStage(res.rect, 400, 360, 8);
    expect(fitted.width).toBeCloseTo(fitted.height * (400 / 360), 3);
    expect(fitted.y).toBeGreaterThanOrEqual(res.rect.y);
    expect(fitted.y + fitted.height).toBeLessThanOrEqual(res.rect.y + res.rect.height + 0.01);
  });

  it('无浮动障碍物时舞台面积占比为 100%，极端遮挡时按比例退让保留底线', () => {
    const stage = { x: 0, y: 0, width: 1000, height: 600 };
    const clear = computeSafeStage(stage, []);
    expect(clear.areaRatio).toBe(1);

    const extreme = computeSafeStage(
      stage,
      [
        { x: 0, y: 0, width: 1000, height: 420 },
        { x: 0, y: 260, width: 1000, height: 340 },
      ],
      0.3,
    );
    expect(extreme.rect.height).toBeGreaterThanOrEqual(600 * 0.3 - 1);
  });
});

describe('M0 · orientationGuard 纯横屏守卫规则', () => {
  it('其他游玩场景竖屏触发，秘密小屋走自动逻辑横屏不阻断，横屏关闭，登录页与家长中心允许竖屏', () => {
    expect(shouldShowOrientationGuard(820, 1180, 'home')).toBe(false);
    expect(shouldShowOrientationGuard(820, 1180, 'bakery')).toBe(true);
    // Doc 37 M5/M7：二维小镇与星光银行均接入自动逻辑横屏，不再被旧竖屏拦截层阻断
    expect(shouldShowOrientationGuard(390, 844, 'town')).toBe(false);
    expect(shouldShowOrientationGuard(390, 844, 'bank')).toBe(false);
    expect(shouldShowOrientationGuard(1180, 820, 'home')).toBe(false);
    expect(shouldShowOrientationGuard(1280, 720, 'town')).toBe(false);
    expect(shouldShowOrientationGuard(820, 1180, 'parent')).toBe(false);
    expect(shouldShowOrientationGuard(390, 844, null)).toBe(false);
  });
});
