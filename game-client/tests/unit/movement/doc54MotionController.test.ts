/**
 * 54 号 T15 + T17：统一运动控制器与接触事件流合同（doc54MotionController）。
 *
 * 覆盖 T15 全部 9 项约束与量化阈值：
 * 1. actorKey + epoch + seq + limbId 单调递增（同一触地边界只发一次事件，不重发不漏发）；
 * 2. 四足（cat / dog / rabbit）发出 FL/FR/HL/HR，兔子成对前后脚不等同人形 L/R；
 * 3. 无位移不推进地面步态、不产地面脚印；
 * 4. 传送 / discontinuity=portal / 跨距离重置 epoch 与 seq，不补历史脚印；
 * 5. visible=false 不影响逻辑相位、cumulativePhase、seq 与次级时钟；
 * 6. surface='none' 只禁地面装饰，不改变真实运动与接触节奏；
 * 7. airborne=true / attached=true / surface='water' 均产生 0 地面脚印；
 * 8. 鸭子游泳与合法水面（含小屋泳池 isPoolWaterPoint 与小镇荷花池 isPointInTownPond）只产生 water 接触与水花节点池，绝不产地面印；
 * 9. 消费者装饰上限（MAX_FOOTPRINTS_PER_FRAME）或回调限频绝不反改运动相位；
 * 10. 16 / 33 / 100ms 分段后 cumulativePhase 差 <= 0.001，接触 limbId / 顺序 / 数量一致，接触点误差 <= 0.1 世界单位，
 *     触地与接触事件同一 tick 触发，正常脚印延迟 <= 1 帧，世界脚印与支撑漂移 <= 1u。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ActorMotionController,
  type MotionInput,
} from '../../../src/core/scene/movement/actorMotion';
import {
  FOOTPRINT_SHAPES,
  FOOTPRINT_SURFACES,
  TELEPORT_DISTANCE,
  type MotionContactEvent,
} from '../../../src/core/scene/movement/footsteps';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { isPoolWaterPoint } from '../../../src/core/home/room';
import { isPointInTownPond } from '../../../src/core/scene/town/townProps';
import { FakeSvgEl } from '../../fakeSvg';
import { readFileSync } from 'node:fs';

function withFakeDom<T>(run: () => T): T {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  vi.stubGlobal('document', {
    documentElement: { dataset: { motion: 'on' } },
    createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
  });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  try {
    return run();
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  }
}

describe('54 号 T15 / T17：统一接触事件流与脚印 / 水花', () => {
  it('同一触地边界只发一次事件，维持 actorKey + epoch + seq + limbId 单调序列', () => {
    const c = new ActorMotionController();
    const events: MotionContactEvent[] = [];
    const base: MotionInput = {
      key: 'player',
      kind: 'human_shoe',
      x: 0,
      y: 260,
      moving: true,
      visible: true,
      surface: 'home_wood',
      gait: 'walk',
    };
    c.advance(base, 0, { onContact: (e) => events.push(e) });
    expect(events).toHaveLength(0);
    const epoch1 = c.state.epoch!;
    for (let i = 1; i <= 25; i++) {
      c.advance({ ...base, x: i * 8 }, i * 100, { onContact: (e) => events.push(e) });
    }
    expect(events.length).toBeGreaterThanOrEqual(4);
    events.forEach((ev, idx) => {
      expect(ev.actorKey).toBe('player');
      expect(ev.epoch).toBe(epoch1);
      expect(ev.seq).toBe(idx + 1);
      expect(['L', 'R']).toContain(ev.limbId);
      expect(ev.contactKind).toBe('ground');
    });
    // 原地踏步帧或零时间零位移帧绝不重复在边界多发事件
    const beforeStop = events.length;
    c.advance({ ...base, x: 200, moving: false }, 2550, { onContact: (e) => events.push(e) });
    c.advance({ ...base, x: 200, moving: false }, 2650, { onContact: (e) => events.push(e) });
    expect(events.length).toBe(beforeStop);
  });

  it('四足 cat/dog/rabbit 发出 FL/FR/HL/HR，兔子前后成对落脚不等同人形双脚 L/R', () => {
    for (const species of ['cat', 'dog', 'rabbit'] as const) {
      const c = new ActorMotionController();
      const events: MotionContactEvent[] = [];
      const base: MotionInput = {
        key: `pet:${species}`,
        kind: species,
        x: 0,
        y: 240,
        moving: true,
        visible: true,
        surface: 'grass',
        gait: 'walk',
      };
      c.advance(base, 0, { onContact: (e) => events.push(e) });
      for (let i = 1; i <= 30; i++) {
        c.advance({ ...base, x: i * 6 }, i * 60, { onContact: (e) => events.push(e) });
      }
      const limbs = new Set(events.map((e) => e.limbId));
      expect(limbs).toEqual(new Set(['FL', 'FR', 'HL', 'HR']));
      expect(events.some((e) => e.limbId === 'L' || e.limbId === 'R')).toBe(false);
    }
  });

  it.each([
    ['walk', 28, .03, .56, .62],
    ['run', 44, .02, .54, .59],
  ] as const)('兔子 %s：后爪先成对着地，前爪依次接续，下一周期由左后爪先落地', (gait, cycle, hr, fl, fr) => {
    // profile.feet 按落脚时间排序，数组下标不等于解剖槽位。直接核对控制器发出的两轮足别和触地相位。
    const c = new ActorMotionController();
    const events: MotionContactEvent[] = [];
    for (let i = 0; i <= 32; i++) {
      c.advance({
        key: 'pet:rabbit', kind: 'rabbit', gait, x: cycle * i / 16, y: 240,
        moving: true, visible: true, surface: 'grass',
      }, i * 30, { onContact: e => events.push(e) });
    }
    // 初始相位 0 已落地，不补发 HL。相位走满一圈后，下一次 HL 是最后一个事件。
    const round = [['HR', hr], ['FL', fl], ['FR', fr], ['HL', 0]];
    expect(events.map(e => [e.limbId, e.phase])).toEqual([...round, ...round]);
    expect(c.state.cumulativePhase).toBeCloseTo(2, 10);
  });

  it('无位移不推进地面步态；传送 / discontinuity=portal 递增 epoch 且不补发历史脚印', () => {
    withFakeDom(() => {
      const root = new FakeSvgEl('g');
      const layer = new FootprintLayer(root as unknown as Element);
      const c = new ActorMotionController();
      const base: MotionInput = { key: 'hero', kind: 'human_shoe', x: 100, y: 200, moving: false, visible: true, surface: 'grass' };
      c.advance(base, 0);
      const p0 = c.state.phase;
      const e0 = c.state.epoch!;
      c.advance(base, 100);
      c.advance({ ...base, x: 100 }, 200);
      expect(c.state.phase).toBe(p0);
      expect(c.state.cumulativePhase).toBe(0);

      let telePrints = 0;
      layer.track({ ...base, moving: true, x: 100, y: 200 }, 0, () => void (telePrints += 1));
      layer.track({ ...base, moving: true, x: 100 + TELEPORT_DISTANCE + 80, y: 200, discontinuity: 'portal' }, 50, () => void (telePrints += 1));
      expect(telePrints).toBe(0);
      expect(layer.activeCount).toBe(0);

      c.advance({ ...base, moving: true, x: 100 }, 0);
      c.advance({ ...base, moving: true, x: 140 }, 100);
      const prevEpoch = c.state.epoch!;
      expect(prevEpoch).toBeGreaterThanOrEqual(e0);
      c.advance({ ...base, moving: true, x: 140 + TELEPORT_DISTANCE + 50, discontinuity: 'portal' }, 150);
      expect(c.state.epoch).toBe(prevEpoch + 1);
      expect(c.state.cumulativePhase).toBe(0);
    });
  });

  it('visible=false、surface=none 与消费上限/限频只影响装饰层，绝不改真实运动相位与接触节奏', () => {
    withFakeDom(() => {
      const runSeq = (visible: boolean, surface: 'grass' | 'none') => {
        const layer = new FootprintLayer(new FakeSvgEl('g') as unknown as Element);
        const events: MotionContactEvent[] = [];
        for (let i = 0; i <= 20; i++) {
          layer.track(
            { key: 'a', kind: 'human_shoe', x: i * 15, y: 200, moving: true, visible, surface, gait: 'walk' },
            i * 80,
            { onContact: (e) => events.push(e), onFootfall: () => undefined },
          );
        }
        return { layer, gait: layer.gaitOf('a')!, events };
      };
      const visibleGrass = runSeq(true, 'grass');
      const hiddenGrass = runSeq(false, 'grass');
      const visibleNone = runSeq(true, 'none');

      expect(visibleGrass.layer.activeCount).toBe(FOOTPRINT_SURFACES.grass.maxPerActor);
      expect(hiddenGrass.layer.activeCount).toBe(0);
      expect(visibleNone.layer.activeCount).toBe(0);
      expect(hiddenGrass.gait.phase).toBeCloseTo(visibleGrass.gait.phase, 12);
      expect(hiddenGrass.gait.cumulativePhase).toBeCloseTo(visibleGrass.gait.cumulativePhase!, 12);
      expect(visibleNone.gait.phase).toBeCloseTo(visibleGrass.gait.phase, 12);
      expect(visibleNone.gait.cumulativePhase).toBeCloseTo(visibleGrass.gait.cumulativePhase!, 12);
      expect(visibleNone.events.map((e) => [e.seq, e.limbId, e.phase])).toEqual(visibleGrass.events.map((e) => [e.seq, e.limbId, e.phase]));

      // 单帧跨越多个步距：装饰层截断为 MAX_FOOTPRINTS_PER_FRAME=2，不影响控制器累积相位
      const c = new ActorMotionController();
      const throttleLayer = new FootprintLayer(new FakeSvgEl('g') as unknown as Element);
      const longStep = FOOTPRINT_SHAPES.human_shoe.stride * 4;
      c.advance({ key: 't', kind: 'human_shoe', x: 0, y: 200, moving: true, visible: true, surface: 'grass' }, 0);
      c.advance({ key: 't', kind: 'human_shoe', x: longStep, y: 200, moving: true, visible: true, surface: 'grass' }, 100);
      throttleLayer.track({ key: 't', kind: 'human_shoe', x: 0, y: 200, moving: true, visible: true, surface: 'grass' }, 0);
      throttleLayer.track({ key: 't', kind: 'human_shoe', x: longStep, y: 200, moving: true, visible: true, surface: 'grass' }, 100);
      expect(throttleLayer.gaitOf('t')!.cumulativePhase).toBeCloseTo(c.state.cumulativePhase!, 12);
      expect(throttleLayer.activeCount).toBeLessThanOrEqual(3);
    });
  });

  it('airborne=true、attached=true、surface=water 产生 0 地面脚印；鸭泳在泳池与荷花池产生 pooled water 水花', () => {
    withFakeDom(() => {
      const root = new FakeSvgEl('g');
      const layer = new FootprintLayer(root as unknown as Element);
      const events: MotionContactEvent[] = [];
      for (const stateFlag of [
        { airborne: true },
        { attached: true },
        { surface: 'water' as const },
      ]) {
        const key = JSON.stringify(stateFlag);
        for (let i = 0; i <= 12; i++) {
          layer.track(
            {
              key,
              kind: 'cat',
              x: i * 10,
              y: 220,
              moving: true,
              visible: true,
              surface: 'grass',
              ...stateFlag,
            },
            i * 80,
            { onContact: (e) => events.push(e) },
          );
        }
      }
      expect(layer.activeCount).toBe(0);
      expect(layer.splashCount).toBe(0);
      expect(events.some((e) => e.contactKind === 'air')).toBe(true);

      // 验证泳池与荷花池坐标判定，以及鸭子移动 / 静止浮水统一产出 water 水花（62 号 V3 泳池右移 +280u）
      expect(isPoolWaterPoint({ x: 1570, y: 205 })).toBe(true);
      expect(isPointInTownPond(1320, 2950)).toBe(true);
      let splashes = 0;
      layer.track({ key: 'duck', kind: 'duck', x: 1570, y: 205, moving: false, swimming: true, visible: true, surface: 'water' }, 0);
      for (let i = 1; i <= 40; i++) {
        layer.track(
          { key: 'duck', kind: 'duck', x: 1570, y: 205, moving: false, swimming: true, visible: true, surface: 'water' },
          i * 50,
          { onSplash: () => void (splashes += 1) },
        );
      }
      expect(layer.activeCount).toBe(0);
      expect(splashes).toBeGreaterThanOrEqual(2);
      expect(layer.splashCount).toBeGreaterThan(0);
      expect(layer.splashPoolSize).toBeLessThanOrEqual(32);

      // 水花按寿命过期回收并清场
      layer.commit(5000);
      expect(layer.splashCount).toBe(0);
    });
  });

  it('16/33/100ms 分段后累计相位差 <= 0.001、limbId 与顺序一致、接触位置误差 <= 0.1 世界单位', () => {
    const runSubdivision = (dtMs: number) => {
      const c = new ActorMotionController();
      const events: MotionContactEvent[] = [];
      const speedPxPerMs = 0.09; // 90 u/s，小于单帧 TELEPORT_DISTANCE
      const base: MotionInput = {
        key: 'subdiv',
        kind: 'human_shoe',
        x: 0,
        y: 300,
        moving: true,
        visible: true,
        surface: 'grass',
        gait: 'walk',
      };
      c.advance(base, 0, { onContact: (e) => events.push(e) });
      for (let t = dtMs; t < 1650; t += dtMs) {
        c.advance({ ...base, x: t * speedPxPerMs }, t, { onContact: (e) => events.push(e) });
      }
      c.advance({ ...base, x: 1650 * speedPxPerMs }, 1650, { onContact: (e) => events.push(e) });
      return { phase: c.state.phase, cum: c.state.cumulativePhase!, events };
    };

    const ref = runSubdivision(100);
    for (const dt of [16, 33]) {
      const cur = runSubdivision(dt);
      expect(Math.abs(cur.cum - ref.cum)).toBeLessThanOrEqual(0.001);
      expect(Math.abs(cur.phase - ref.phase)).toBeLessThanOrEqual(0.001);
      expect(cur.events.length).toBe(ref.events.length);
      expect(cur.events.map((e) => e.limbId)).toEqual(ref.events.map((e) => e.limbId));
      cur.events.forEach((ev, idx) => {
        const r = ref.events[idx]!;
        expect(Math.hypot(ev.x - r.x, ev.y - r.y)).toBeLessThanOrEqual(0.1);
      });
    }
  });

  it('接触点世界误差 <= 1u 且 FootprintLayer 不迟于当前帧落印；shopStage 不再为移动宠物维护独立步行步态钟', () => {
    withFakeDom(() => {
      const layer = new FootprintLayer(new FakeSvgEl('g') as unknown as Element);
      const events: MotionContactEvent[] = [];
      const emitted: { x: number; y: number }[] = [];
      layer.track({ key: 'w', kind: 'human_shoe', x: 0, y: 200, moving: true, visible: true, surface: 'grass' }, 0);
      for (let t = 16; t <= 1600; t += 16) {
        layer.track(
          { key: 'w', kind: 'human_shoe', x: t * 0.08, y: 200, moving: true, visible: true, surface: 'grass' },
          t,
          { onContact: (e) => events.push(e), onFootfall: (x, y) => emitted.push({ x, y }) },
        );
      }
      expect(events.length).toBeGreaterThan(0);
      expect(emitted.length).toBe(events.length);
      events.forEach((ev, idx) => {
        expect(Math.hypot(emitted[idx]!.x - ev.x, emitted[idx]!.y - ev.y)).toBeLessThanOrEqual(1.0);
      });
    });

    const shopStageCode = readFileSync(
      new URL('../../../src/ui/service/shopStage.ts', import.meta.url),
      'utf8',
    );
    expect(shopStageCode).toContain('this.petPos.hop = petMotion.walkPhase;');
    expect(shopStageCode).not.toContain('this.petPos.hop += dtSec * 12');
  });
});
