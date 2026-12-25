/**
 * 59 号 M4 / H-04（§6.2）：定时事件与性能的确定性计数断言。
 *
 * - 定时事件注册表零轮询：没有自己的定时器，tick 才评估，且只在读数真实变化时触发一次；
 * - 暂停（隐藏）期间完全冻结：不读、不触发；
 * - 生产场景循环由现有 SceneServiceHost.tick 驱动，空闲时不挂队列计时器、不建第二份时钟；
 * - 核心服务层与场景里没有裸 setInterval / setTimeout / requestAnimationFrame 轮询。
 * 全部确定性计数，不依赖挂钟耗时。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServiceSettlementAdapter } from '../../../src/core/service/contracts';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { registerFourCoreVenues, type FourCoreVenueAdapters } from '../../../src/core/service/fourVenuesAdapter';
import { SceneScope } from '../../../src/ui/scope';
import { createServiceTimedEvents } from '../../../src/ui/scene/service/serviceEvents';
import { createSceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';
import { projectService } from '../../../src/ui/scene/service/serviceProjection';

/** 2026-12-15 06:00 北京时间（前一天 22:00 UTC） */
const BEFORE_OPEN = Date.UTC(2026, 11, 14, 22, 0, 0);
/** 同日 10:00 北京时间（02:00 UTC） */
const OPEN_AT = Date.UTC(2026, 11, 15, 2, 0, 0);
/** 同日 23:00 北京时间（15:00 UTC） */
const AFTER_CLOSE = Date.UTC(2026, 11, 15, 15, 0, 0);

const scopes: SceneScope[] = [];
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose();
});

const srcOf = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

function createRegistry(): ServiceRegistry {
  const registry = new ServiceRegistry('production');
  const make = (venueId: keyof FourCoreVenueAdapters): ServiceSettlementAdapter => ({
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      return { taskId: input.taskId, authoritative: true, stage: 'settled', settledAtMs: OPEN_AT, rewardCoins: 10 };
    },
    async cancel(input) {
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: OPEN_AT, reason: input.reason };
    },
  });
  registerFourCoreVenues(registry, { supermarket: make('supermarket'), bank: make('bank'), hair_salon: make('hair_salon'), bus_company: make('bus_company'), boutique: make('boutique') });
  return registry;
}

describe('59 性能与定时事件：确定性计数', () => {
  it('时间事件：1000 次 tick 只在状态越界时分两次触发；读数次数 = tick 次数；暂停时完全不读', () => {
    const scope = new SceneScope();
    scopes.push(scope);
    let wall = BEFORE_OPEN;
    let nowVisible = 0;
    let paused = false;
    let reads = 0;
    const events = createServiceTimedEvents(scope, {
      nowWallMs: () => wall,
      nowVisibleMs: () => nowVisible,
      paused: () => paused,
    });
    const fired: boolean[] = [];
    events.register<boolean>({
      id: 'venue:hair_salon:open',
      read: (ctx: { readonly minuteOfDay: number }) => {
        reads += 1;
        return ctx.minuteOfDay >= 480 && ctx.minuteOfDay < 1260;
      },
      onChange: (next: boolean) => fired.push(next),
    });
    expect(events.size).toBe(1);
    // 基线建立：06:00 未开门，只读一次、不触发
    expect(reads).toBe(0);
    events.tick();
    expect(reads).toBe(1);
    expect(fired).toEqual([]);

    // 还差 1 分钟开门：99 次 tick 读数不变，不触发
    wall = OPEN_AT - 2 * 60 * 60_000 - 60_000;
    for (let i = 0; i < 99; i += 1) events.tick();
    expect(reads).toBe(100);
    expect(fired).toEqual([]);

    // 10:00 开门：恰好触发一次
    wall = OPEN_AT;
    for (let i = 0; i < 500; i += 1) events.tick();
    expect(reads).toBe(600);
    expect(fired).toEqual([true]);

    // 隐藏 / 暂停：200 次 tick 一次也不读、不触发
    paused = true;
    for (let i = 0; i < 200; i += 1) {
      nowVisible += 16;
      events.tick();
    }
    expect(reads).toBe(600);
    expect(fired).toEqual([true]);

    // 恢复可见、23:00 已打烊：只补报一次 false（不按错过的分钟补发）
    paused = false;
    wall = AFTER_CLOSE;
    for (let i = 0; i < 300; i += 1) events.tick();
    expect(reads).toBe(900);
    expect(fired).toEqual([true, false]);
  });

  it('空闲宿主：1000 次 tick 不挂任何队列计时器；投影只读、不随帧数增长；无工单的事件数为 0', () => {
    const scope = new SceneScope();
    scopes.push(scope);
    const host = createSceneServiceHost({ venueId: 'hair_salon', scope, registry: createRegistry(), actorId: 'c1', initialServerMs: OPEN_AT, domainEventBus: { publish: () => true } });
    let tickEvents = 0;
    host.on((ev) => {
      if (ev.type === 'tick') tickEvents += 1;
    });
    const before = projectService(host);
    for (let i = 0; i < 1000; i += 1) host.tick(16, OPEN_AT + i * 16);
    const after = projectService(host);
    expect(host.queueManager.pendingTimerCount()).toBe(0);
    expect(host.listWorkOrders()).toEqual([]);
    expect(tickEvents).toBe(0);
    expect(after).toEqual(before);
  });

  it('场景 / 服务层没有裸定时器轮询：服务宿主 tick 是唯一驱动，场景使用共享时间事件注册表', () => {
    const rawTimer = /\b(?:window\.)?(?:setInterval|setTimeout|requestAnimationFrame)\s*\(/;
    for (const rel of [
      '../../../src/ui/scene/service/serviceEvents.ts',
      '../../../src/ui/scene/service/serviceRuntime.ts',
      '../../../src/ui/scene/service/serviceProjection.ts',
      '../../../src/core/service/venues/beauty.ts',
      '../../../src/core/service/venues/busCompany.ts',
      '../../../src/core/service/venues/bank.ts',
      '../../../src/core/service/venues/supermarket.ts',
    ]) {
      const src = srcOf(rel);
      // 去掉注释行再查裸调用（文档注释里会提到 setInterval / rAF 这些名字）
      const code = src
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n');
      expect(rawTimer.test(code), rel).toBe(false);
    }
    for (const rel of ['../../../src/scenes/bank/bank.ts', '../../../src/scenes/hair_salon/hairSalon.ts', '../../../src/scenes/bus_company/busCompany.ts']) {
      const src = srcOf(rel);
      expect(src, rel).toContain('createSceneTimedEventsOrNull');
      expect(src, rel).toContain('watchVenueOpen');
      expect(src, rel).toContain('createSceneServiceHost');
    }
  });
});
