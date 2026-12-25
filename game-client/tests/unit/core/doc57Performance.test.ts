import { describe, expect, it } from 'vitest';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { createActorFootprint, sweepMove, collisionCounters, resetCollisionCounters } from '../../../src/core/scene/navigation/collision';
import { build2DNavGrid, findPathDetailed } from '../../../src/core/home/roomNav';
import { WORLD_ENTITY_DEFS } from '../../../src/core/scene/worldEntityDefs';

describe('Plan 57 M5 Performance Budgets', () => {
  it('T09: 50 local sweep queries against 1000 static entities stay local to the spatial index (counters, not wall clock)', () => {
    const reg = new EntityGeometryRegistry();
    for (const d of WORLD_ENTITY_DEFS) reg.registerDefinition(d);

    for (let i = 0; i < 1000; i++) {
      const col = i % 50;
      const row = Math.floor(i / 50);
      // 57 号：占位的 town_tree / public_bench 定义已删（没有生产调用方），压力场景改用真实在用的餐桌 / 餐椅定义
      reg.registerInstance({
        instanceId: `static_${i}`,
        defId: i % 2 === 0 ? 'dining_table' : 'kitchen_chair',
        mapId: 'perf_town',
        transform: { x: col * 120 + 60, y: row * 120 + 60, rotation: 0, scaleX: 1, scaleY: 1 },
      });
    }
    const revisionBefore = reg.geometryRevision('perf_town');

    const footprint = createActorFootprint(12, 8, 'player');
    resetCollisionCounters();
    for (let a = 0; a < 50; a++) {
      const x = (a * 97) % 5800 + 20;
      const y = (a * 53) % 2200 + 20;
      const localColliders = reg.queryMapColliders('perf_town', {
        minX: x - 40,
        minY: y - 40,
        maxX: x + 40,
        maxY: y + 40,
      });
      // 局部查询只拿附近几件家具，绝不把全图 1000 件候选交给窄相
      expect(localColliders.length).toBeLessThanOrEqual(8);
      sweepMove({ x, y }, { x: 14, y: -9 }, footprint, localColliders);
    }
    // 57 号 §7：计数候选/窄相，碰撞查询不随全图物体线性增长；查询不改几何版本、不触发导航栅格重建
    expect(collisionCounters.broadPhaseQueries).toBe(50);
    expect(collisionCounters.candidates).toBeLessThanOrEqual(50 * 8);
    expect(collisionCounters.sweeps).toBe(50);
    expect(collisionCounters.rasterRebuilds).toBe(0);
    expect(reg.geometryRevision('perf_town')).toBe(revisionBefore);
  });

  it('T09 supplement: large outdoor map line-of-sight path is deterministic and does not expand the A* frontier', () => {
    const nav = build2DNavGrid({
      originX: 0,
      originY: 0,
      cols: 80,
      rows: 40,
      cellSize: 40,
      defaultWalkable: true,
    });
    const res = findPathDetailed(nav, { x: 40, y: 40 }, { x: 3120, y: 1520 });
    expect(res.status).toBe('path');
    // 空旷地图上起终点直视可达：直接返回直线终点，不进入 A* 展开
    if (res.status !== 'path') {
      throw new Error(`expected a direct path on an open map, got "${res.status}"`);
    }
    expect(res.path).toEqual([{ x: 3120, y: 1520 }]);
    // 重复调用结果一致（同一网格无状态泄漏）
    expect(findPathDetailed(nav, { x: 40, y: 40 }, { x: 3120, y: 1520 })).toEqual(res);
  });
});
