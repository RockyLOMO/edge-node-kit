/**
 * 43 号 §7（A5）：连续地图的性能能力——均匀格空间索引、渲染器按候选裁剪、路线图在 1× / 2× / 4× 地图上的开销、
 * 路线缓存的冷 / 热耗时、100 人名册的编译预算、20 次切图不累积。
 *
 * 这里只测纯规则和 Node 里能跑的部分（渲染器用 tests/fakeSvg.ts 的轻量节点模拟）；
 * 真实浏览器里的帧率、进镇耗时、DOM 数量见 tests/e2e/45-plan43-town-performance.spec.ts。
 * 耗时类的断言先预热（避免把 JIT 预热算进去），并且按机器速度校准放大预算：见 machineScale()。
 * 地标启发式是否生效不看耗时，看「展开的格数」（RouteGraph.lastExpanded，和机器快慢无关）。
 */
import { describe, expect, it } from 'vitest';
import { RouteGraph } from '../../../src/core/scene/navigation/routeGraph';
import {
  compileResidentTimelines,
  graphOf,
  resetRoutePlanStats,
  planAnchorWalk,
  resetRouteCaches,
  routeCacheSize,
  routePlanStats,
  ROUTE_CACHE_MAX,
  setRouteCacheLimit,
} from '../../../src/core/scene/actor/npcRuntime';
import { RESIDENT_SCHEDULES, type NpcSchedule } from '../../../src/core/scene/actor/npcSchedules';
import { TOWN_MAP_ID, buildTownNavGrid, townPedestrianMask, townEntityBuild } from '../../../src/core/scene/town/townSceneDef';
import { BANK_MAP_ID, bankEntityBuild, buildBankEntityNav } from '../../../src/core/scene/bank/bankSceneDef';
import { collisionCounters } from '../../../src/core/scene/navigation/collision';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { TOWN_WORLD_H, TOWN_WORLD_W } from '../../../src/core/scene/town/townLayout';
import { anchorIdsOf, anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { Rng } from '../../../src/core/rng';
import { SpatialGrid } from '../../../src/ui/scene/navigation/spatialGrid';
import { SceneRenderer, SPATIAL_CHUNK } from '../../../src/ui/scene/rendering/sceneRenderer';
import { FakeSvgEl, makeEntityNode, makeWorldSvg } from '../../fakeSvg';

const pct = (values: readonly number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
};
/** 跑 fn 若干轮，返回每轮耗时（毫秒）；先空跑两轮预热 */
const timed = (rounds: number, fn: (round: number) => void): number[] => {
  fn(-2);
  fn(-1);
  const out: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const started = performance.now();
    fn(round);
    out.push(performance.now() - started);
  }
  return out;
};

/**
 * 机器速度校准（45 号 §6）：耗时类断言不卡绝对毫秒，而是按「这台机器做同一份固定工作要多久」放大预算。
 *
 * 固定工作是一段和被测代码无关的确定性循环：类型化数组上的伪随机数、二叉堆排序、前缀和。它不调用 RouteGraph ——
 * 被测算法自己退化（建图、规划变慢）时，这份工作的耗时不变，预算不跟着放宽，该红的照样红。
 * （原来拿「建一张路线图」的耗时当基准：那正是被测代码，它一退化，预算就被一起放大，测试反而变绿。）
 * 一次预热后跑 3 次取中位数；开发机（2026-12-10）空闲时 60–75 毫秒，记 DEV_PROBE_MS = 60，系数约 1。
 * 慢机器、同时跑着别的任务的机器系数更大；到 CALIBRATION_MAX 就不再放宽。
 *
 * 预算本身（§7：路由 p95 ≤ 30 ms）是给目标设备的：这里乘了系数只说明「没有退化」，不等于目标设备达标；
 * 目标设备由浏览器实测和真机把关（见 45 号 e2e 和 docs/game/reports/PLAN-43-EVIDENCE.md §6），单测不替它下结论。
 */
const DEV_PROBE_MS = 60;
const CALIBRATION_MAX = 8;
/** 固定工作的校验和：每次都一样，说明这段活确实是同一份（没有随机器、随时间变化） */
const PROBE_CHECKSUM = 422616275943424;
function fixedWork(): number {
  const n = 65536;
  const data = new Float64Array(n);
  const heap = new Int32Array(n);
  let size = 0;
  let seed = 0x2f6e2b1;
  let sum = 0;
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < n; i++) { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; data[i] = seed; }
    size = 0;
    for (let i = 0; i < n; i++) { // 压进二叉堆
      let at = size++;
      heap[at] = data[i] | 0;
      while (at > 0) { const parent = (at - 1) >> 1; if (heap[parent] <= heap[at]) break; const t = heap[parent]; heap[parent] = heap[at]; heap[at] = t; at = parent; }
    }
    for (let i = 0; i < n; i++) { // 依次弹出
      sum += heap[0];
      heap[0] = heap[--size];
      let at = 0;
      for (;;) {
        const l = at * 2 + 1;
        const r = l + 1;
        let m = at;
        if (l < size && heap[l] < heap[m]) m = l;
        if (r < size && heap[r] < heap[m]) m = r;
        if (m === at) break;
        const t = heap[m]; heap[m] = heap[at]; heap[at] = t; at = m;
      }
    }
    for (let i = 1; i < n; i++) data[i] = (data[i] + data[i - 1]) & 0x7fffffff; // 前缀和
  }
  return sum;
}
let speedScale: number | null = null;
const machineScale = (): number => {
  if (speedScale === null) {
    fixedWork();
    const samples = [0, 0, 0].map(() => { const started = performance.now(); fixedWork(); return performance.now() - started; });
    speedScale = Math.min(CALIBRATION_MAX, Math.max(1, samples.sort((a, b) => a - b)[1]! / DEV_PROBE_MS));
  }
  return speedScale;
};

describe('45 号 §6：独立校准', () => {
  it('固定工作每次算出同一个校验和，系数一次算好、有限且在 [1, 上限] 里', () => {
    expect(fixedWork()).toBe(PROBE_CHECKSUM);
    const scale = machineScale();
    expect(scale).toBeGreaterThanOrEqual(1);
    expect(scale).toBeLessThanOrEqual(CALIBRATION_MAX);
    expect(machineScale()).toBe(scale);
  });
});

describe('43 号 A5 §7：均匀格空间索引', () => {
  it('跨格登记、按矩形查询并去重；移除后空格子回收', () => {
    const grid = new SpatialGrid(100);
    grid.insert('big', { minX: 50, minY: 50, maxX: 650, maxY: 350 });
    grid.insert('a', { minX: 10, minY: 10, maxX: 20, maxY: 20 });
    grid.insert('b', { minX: 910, minY: 910, maxX: 920, maxY: 920 });
    // big 横跨 7 列、纵跨 4 列（第 0 列到第 6 列，第 0 行到第 3 行）；a 在 (0,0) 已经被它占着；b 在 (9,9)
    expect(grid.cellCount).toBe(7 * 4 + 1);
    expect(grid.size).toBe(3);
    expect([...grid.query({ minX: 0, minY: 0, maxX: 100, maxY: 100 })].sort()).toEqual(['a', 'big']);
    // 同一个实体跨多格只返回一次：big 占了这里 28 个格子，结果里只有它和 a
    const seen = grid.query({ minX: 0, minY: 0, maxX: 700, maxY: 400 });
    expect([...seen].sort()).toEqual(['a', 'big']);
    expect([...grid.query({ minX: 900, minY: 900, maxX: 950, maxY: 950 })]).toEqual(['b']);
    expect(grid.query({ minX: 5000, minY: 5000, maxX: 5100, maxY: 5100 }).size).toBe(0);
    // 查询结果并进传入的集合
    const out = new Set(['x']);
    grid.query({ minX: 0, minY: 0, maxX: 1000, maxY: 1000 }, out);
    expect([...out].sort()).toEqual(['a', 'b', 'big', 'x']);
    grid.remove('big');
    expect(grid.size).toBe(2);
    expect(grid.cellCount).toBe(2);
    expect(grid.has('big')).toBe(false);
    expect(grid.boxOf('a')).toEqual({ minX: 10, minY: 10, maxX: 20, maxY: 20 });
    grid.clear();
    expect(grid.size).toBe(0);
    expect(grid.cellCount).toBe(0);
  });

  it('动态实体跨格：只改它前后占用的格子，别的格子不动', () => {
    const grid = new SpatialGrid(100);
    grid.insert('walker', { minX: 40, minY: 40, maxX: 60, maxY: 60 });
    const cellBefore = grid.cellCount;
    // 重新登记 = 更新位置
    grid.insert('walker', { minX: 240, minY: 540, maxX: 260, maxY: 560 });
    expect(grid.cellCount).toBe(cellBefore);
    expect([...grid.query({ minX: 0, minY: 0, maxX: 100, maxY: 100 })]).toEqual([]);
    expect([...grid.query({ minX: 200, minY: 500, maxX: 300, maxY: 600 })]).toEqual(['walker']);
    expect(grid.boxOf('walker')).toEqual({ minX: 240, minY: 540, maxX: 260, maxY: 560 });
  });

  it('6600×5000 小镇规模：查询结果包含所有真正相交的实体，而且远少于总数', () => {
    const grid = new SpatialGrid(SPATIAL_CHUNK);
    const rng = new Rng('a5:grid');
    const boxes = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
    for (let i = 0; i < 2400; i++) {
      const w = rng.int(12, 420);
      const h = rng.int(12, 300);
      // 整个包围盒都落在世界里的景物（树、路灯、长椅、住宅……）
      const x = rng.int(0, TOWN_WORLD_W - w);
      const y = rng.int(h, TOWN_WORLD_H);
      const box = { minX: x, minY: y - h, maxX: x + w, maxY: y };
      boxes.set(`e${i}`, box);
      grid.insert(`e${i}`, box);
    }
    expect(grid.size).toBe(2400);
    // 640 一格：6600×5000 最多 11×8 格
    expect(grid.cellCount).toBeLessThanOrEqual(Math.ceil(TOWN_WORLD_W / SPATIAL_CHUNK) * Math.ceil(TOWN_WORLD_H / SPATIAL_CHUNK));
    let candidates = 0;
    for (let sample = 0; sample < 12; sample++) {
      // iPad 横屏一屏大约 1200×700 世界单位，再加 144 的离开缓冲
      const cam = { minX: rng.int(-150, TOWN_WORLD_W - 1100), minY: rng.int(-150, TOWN_WORLD_H - 600), maxX: 0, maxY: 0 };
      cam.maxX = cam.minX + 1500;
      cam.maxY = cam.minY + 1000;
      const found = grid.query(cam);
      const exact = [...boxes].filter(([, box]) => box.maxX >= cam.minX && box.minX <= cam.maxX && box.maxY >= cam.minY && box.minY <= cam.maxY).map(([id]) => id);
      for (const id of exact) expect(found.has(id), `${id} 真正和镜头相交，必须在候选里`).toBe(true);
      candidates += found.size;
    }
    // 平均每次查询的候选不到实体总数的四分之一
    expect(candidates / 12).toBeLessThan(2400 / 4);
  });
});

describe('43 号 A5 §7：渲染器按索引查候选做迟滞裁剪', () => {
  const ENTER = 40;
  const EXIT = 100;

  it('镜头一路扫过整张地图：在屏 / 屏外和「每个实体都判一遍」完全一致，但每次只判候选里的', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, cullEnterMargin: ENTER, cullExitMargin: EXIT });
    const rng = new Rng('a5:renderer');
    const boxes = new Map<string, { x: number; y: number; w: number; h: number }>();
    const nodes = new Map<string, FakeSvgEl>();
    renderer.setCameraRect({ x: 0, y: 0, width: 1200, height: 700 });
    for (let i = 0; i < 420; i++) {
      const id = `static_${i}`;
      const x = rng.int(100, TOWN_WORLD_W - 100);
      const y = rng.int(200, TOWN_WORLD_H - 60);
      const w = rng.int(24, 520);
      const h = rng.int(40, 300);
      boxes.set(id, { x, y, w, h });
      const node = makeEntityNode(id);
      nodes.set(id, node.rawRoot);
      renderer.add({ id, assetId: 'town.prop', layer: 'y-sorted', x, y, sortY: y, visible: true, bounds: { offsetX: -w / 2, offsetY: -h, width: w, height: h } }, node);
    }
    // 30 个会动的（居民、动物）
    for (let i = 0; i < 30; i++) {
      const id = `npc_${i}`;
      const x = rng.int(100, TOWN_WORLD_W - 100);
      const y = rng.int(200, TOWN_WORLD_H - 60);
      boxes.set(id, { x, y, w: 40, h: 96 });
      const node = makeEntityNode(id);
      nodes.set(id, node.rawRoot);
      renderer.add({ id, assetId: 'npc', layer: 'y-sorted', x, y, sortY: y, visible: true, bounds: { offsetX: -20, offsetY: -96, width: 40, height: 96 } }, node);
    }
    // 一个不裁剪的主角
    const player = makeEntityNode('player');
    renderer.add({ id: 'player', assetId: 'actor', layer: 'y-sorted', x: 3000, y: 2500, sortY: 2500, visible: true, neverCull: true, bounds: { offsetX: -20, offsetY: -96, width: 40, height: 96 } }, player);
    renderer.flush();

    /** 参照模型：不看索引，按同样的进入 / 离开缓冲逐个实体判定 */
    const model = new Map<string, boolean>();
    const judge = (id: string, was: boolean): boolean => {
      const box = boxes.get(id)!;
      const margin = was ? EXIT : ENTER;
      return box.x + box.w / 2 >= cam.minX - margin && box.x - box.w / 2 <= cam.maxX + margin && box.y >= cam.minY - margin && box.y - box.h <= cam.maxY + margin;
    };
    let cam = { minX: 0, minY: 0, maxX: 1200, maxY: 700 };
    for (const id of boxes.keys()) model.set(id, judge(id, true));
    const check = (): void => {
      for (const [id, on] of model) {
        const attr = nodes.get(id)!.getAttribute('data-offscreen');
        expect(attr === 'true', `${id} 屏外标记`).toBe(!on);
      }
      // 主角永远在屏上
      expect(player.rawRoot.getAttribute('data-offscreen')).toBeNull();
      const stats = renderer.indexStats;
      expect(stats.staticCount + stats.dynamicCount).toBe(boxes.size);
      expect(stats.cells).toBeLessThanOrEqual(Math.ceil(TOWN_WORLD_W / SPATIAL_CHUNK) * Math.ceil(TOWN_WORLD_H / SPATIAL_CHUNK) * 2);
      // 候选（要重新判定的）始终少于全部被裁剪的实体
      expect(stats.lastCandidates).toBeLessThan(boxes.size);
    };
    check();

    // 镜头走一条固定的路线：横穿 → 斜着回 → 四个角，每步都和参照模型一致
    const path: Array<[number, number]> = [];
    for (let x = 0; x <= TOWN_WORLD_W - 1200; x += 130) path.push([x, 0]);
    for (let i = 0; i <= 40; i++) path.push([TOWN_WORLD_W - 1200 - i * 120, i * 100]);
    path.push([0, TOWN_WORLD_H - 700], [TOWN_WORLD_W - 1200, TOWN_WORLD_H - 700], [0, 0], [2600, 1800]);
    for (const [x, y] of path) {
      cam = { minX: x, minY: y, maxX: x + 1200, maxY: y + 700 };
      renderer.setCameraRect({ x, y, width: 1200, height: 700 });
      renderer.flush();
      for (const [id, was] of model) model.set(id, judge(id, was));
      check();
    }
    // 会动的实体位移后进了动态索引，静态索引没被动过
    for (let i = 0; i < 30; i++) {
      const id = `npc_${i}`;
      const box = boxes.get(id)!;
      box.x = (box.x + 700) % (TOWN_WORLD_W - 200) + 100;
      renderer.update(id, { x: box.x, sortY: box.y });
    }
    renderer.flush();
    for (const [id, was] of model) model.set(id, judge(id, was));
    check();
    expect(renderer.indexStats.dynamicCount).toBe(30);
    expect(renderer.indexStats.staticCount).toBe(420);

    // 卸载一个静态、一个动态实体：索引和「已可见」集合同步变小；节点身份不变
    renderer.remove('static_0', true);
    renderer.remove('npc_0', true);
    boxes.delete('npc_0');
    model.delete('npc_0');
    model.delete('static_0');
    renderer.flush();
    expect(renderer.indexStats).toMatchObject({ staticCount: 419, dynamicCount: 29, indexed: 448 });
    // 没被卸载的实体节点身份不变
    expect(renderer.getNode('static_1')).toBe(nodes.get('static_1'));
    expect(renderer.has('static_0')).toBe(false);
    // 没有相机矩形时被裁掉的全部回到屏上
    renderer.setCameraRect(null);
    renderer.flush();
    for (const node of nodes.values()) if (node !== nodes.get('static_0') && node !== nodes.get('npc_0')) expect(node.getAttribute('data-offscreen')).toBeNull();
    renderer.dispose();
    expect(renderer.indexStats.indexed).toBe(0);
  });
});

describe('43 号 A5 §7：路线图与路线缓存（1× / 2× / 4× 地图）', () => {
  it('1× 小镇：路线图常驻数组约 4.2 MiB、所有通行身份共用一张；冷规划 p95 ≤ 30 ms、热规划（缓存命中）p95 ≤ 1 ms', () => {
    resetRouteCaches();
    resetRoutePlanStats();
    const graph = graphOf('town')!;
    const cells = buildTownNavGrid().cols * buildTownNavGrid().rows;
    expect(cells).toBe(82500);
    // pass 1 + weight 4 + gScore 8 + cameFrom 4 + stamp 4 + closed 1 + 地标 8×4 = 54 字节 / 格
    expect(graph.memoryBytes()).toBe(cells * 54);
    expect(graph.memoryBytes()).toBeLessThan(4.5 * 1024 * 1024);
    expect(graph.passableCount).toBeGreaterThan(8000);
    // 小镇的路线图和通行身份无关：换一个身份拿到的是同一张图，不会再复制一份整张图的数组
    expect(graphOf('town', 'npc_pedestrian')).toBe(graph);
    expect((graphOf('town', 'bank_staff' as never) ?? graph)).toBe(graph);
    expect(routePlanStats().graphs).toBe(1);
    const ids = anchorIdsOf('town').filter((id) => !/_seat_/.test(id));
    const rng = new Rng('a5:route');
    // 195 对互不相同的锚点（同一对规划两次的话，第二次就是缓存命中，不算冷规划）
    const seen = new Set<string>();
    const pairs: Array<readonly [string, string]> = [];
    while (pairs.length < 195) {
      const a = ids[rng.int(0, ids.length - 1)]!;
      const b = ids[rng.int(0, ids.length - 1)]!;
      if (a === b || seen.has(`${a}|${b}`)) continue;
      seen.add(`${a}|${b}`);
      pairs.push([a, b]);
    }
    // 冷 = 这一对锚点第一次规划；热 = 同一对经缓存再要一遍
    const expanded: number[] = [];
    for (const [from, to] of pairs) {
      expect(planAnchorWalk('town', from, to), `${from} -> ${to}`).not.toBeNull();
      expanded.push(graph.lastExpanded);
    }
    for (const [from, to] of pairs) expect(planAnchorWalk('town', from, to)).not.toBeNull();
    const stats = routePlanStats();
    expect(stats.plans).toBe(pairs.length);
    expect(stats.hits).toBe(pairs.length);
    expect(stats.landmarksReady).toBe(true);
    const scale = machineScale();
    const passable = graph.passableCount;
    // 未缩放的实测值也记下来：乘了系数只说明「没有退化」，目标设备的预算（p95 ≤ 30 ms）是否达标看这一行，如实记，不冒充通过
    console.log(`[A5_ROUTE_1X] 冷规划 p50 ${stats.coldMs.p50} / p95 ${stats.coldMs.p95} / 最大 ${stats.coldMs.max} ms；缓存命中 p95 ${stats.hotMs.p95} ms；路线图构建 ${stats.graphBuildMs} ms（历史观测 210 ms）；${(graph.memoryBytes() / 1048576).toFixed(2)} MiB；展开格数 p50 ${pct(expanded, 0.5)} / p95 ${pct(expanded, 0.95)} / 最大 ${Math.max(...expanded)}（可站 ${passable} 格）；机器速度系数 ${scale.toFixed(2)}（独立固定工作）；未缩放是否满足目标设备预算 p95 ≤ 30 ms：${stats.coldMs.p95 <= 30 ? '是' : '否'}`);
    // 地标启发式真的少展开了节点（和机器快慢无关）：195 条冷规划里，展开的格数最多也只占可站格的一小部分
    expect(pct(expanded, 0.95)).toBeLessThan(passable / 4);
    // 工程预算（§7：路由 p95 ≤ 30 ms）按机器速度系数放大：这是退化门禁，不是目标设备的验收
    expect(stats.coldMs.p95).toBeLessThanOrEqual(30 * scale);
    expect(stats.hotMs.p95).toBeLessThanOrEqual(1 * scale);
    resetRouteCaches();
  });

  it('路线缓存：同一对锚点只规划一次（命中不涨规划次数），超上限淘汰最久没用的', () => {
    resetRouteCaches();
    const ids = anchorIdsOf('town').filter((id) => !/_seat_/.test(id));
    const before = routePlanStats();
    expect(planAnchorWalk('town', ids[3], ids[9])).not.toBeNull();
    const afterFirst = routePlanStats();
    expect(afterFirst.plans - before.plans).toBe(1);
    expect(routePlanStats().hits - before.hits).toBe(0);
    expect(planAnchorWalk('town', ids[3], ids[9])).not.toBeNull();
    expect(routePlanStats().plans).toBe(afterFirst.plans);
    expect(routePlanStats().hits).toBe(before.hits + 1);
    setRouteCacheLimit(4);
    for (const id of ids.slice(0, 8)) planAnchorWalk('town', ids[40], id);
    expect(routeCacheSize()).toBeLessThanOrEqual(4);
    // 被淘汰的那一对再要：重新规划一次
    const plans = routePlanStats().plans;
    planAnchorWalk('town', ids[3], ids[9]);
    expect(routePlanStats().plans).toBe(plans + 1);
    setRouteCacheLimit(ROUTE_CACHE_MAX);
    resetRouteCaches();
  });

  it('2× / 4× 地图（把小镇网格按比例放大，纯压力数据）：每张路线图的常驻数组、建图耗时、规划的 p95', () => {
    const base = buildTownNavGrid();
    const mask = townPedestrianMask();
    const ids = anchorIdsOf('town').filter((id) => !/_seat_/.test(id));
    const anchors = ids.map((id) => anchorPoint('town', id)!);
    // 先在 1× 上挑出 160 对确实走得通的锚点，记下它们吸附到的格子；放大后走同一对格子（拓扑完全一样，只是变远了）
    const real = new RouteGraph({ grid: base, mask });
    const rng = new Rng('a5:scale');
    const pairs: Array<readonly [{ c: number; r: number }, { c: number; r: number }]> = [];
    for (let i = 0; i < 400 && pairs.length < 160; i++) {
      const a = anchors[rng.int(0, anchors.length - 1)]!;
      const b = anchors[rng.int(0, anchors.length - 1)]!;
      if (a.id === b.id) continue;
      const sa = real.snap({ x: a.x, y: a.y });
      const sb = real.snap({ x: b.x, y: b.y });
      if (!sa || !sb || !real.plan({ x: a.x, y: a.y }, { x: b.x, y: b.y })) continue;
      pairs.push([{ c: Math.floor(sa.x / 20), r: Math.floor(sa.y / 20) }, { c: Math.floor(sb.x / 20), r: Math.floor(sb.y / 20) }]);
    }
    expect(pairs).toHaveLength(160);
    const report: string[] = [];
    const p95Of = new Map<number, number>();
    for (const scale of [2, 4]) {
      // 每个原始格放大成 scale×scale 个格：道路拓扑和小镇完全一样，只是世界变大了（格数成倍变多）
      const cols = base.cols * scale;
      const rows = base.rows * scale;
      const stretch = <T,>(src: readonly (readonly T[] | undefined)[], blank: T): T[][] =>
        Array.from({ length: rows }, (_row, r) => {
          const line = src[Math.floor(r / scale)] ?? [];
          return Array.from({ length: cols }, (_col, c) => line[Math.floor(c / scale)] ?? blank);
        });
      // 放大后的世界边界也要跟着放大（否则点会被夹回原来那张图的范围内）
      const grid = {
        ...base, cols, rows,
        floorMaxX: base.floorMaxX! * scale, floorMaxY: base.floorMaxY! * scale,
        walkable: stretch(base.walkable, false), occupant: stretch(base.occupant, null),
      };
      const tiled = stretch(mask, false);
      const buildStarted = performance.now();
      const graph = new RouteGraph({ grid, mask: tiled });
      const buildMs = performance.now() - buildStarted;
      // 原始格 (c, r) 放大后的那一块里，取中间那个格的中心
      const pointOf = (cell: { c: number; r: number }): { x: number; y: number } => ({
        x: (cell.c * scale + Math.floor(scale / 2)) * 20 + 10,
        y: (cell.r * scale + Math.floor(scale / 2)) * 20 + 10,
      });
      const ms: number[] = [];
      for (const [from, to] of pairs) {
        const started = performance.now();
        const route = graph.plan(pointOf(from), pointOf(to));
        ms.push(performance.now() - started);
        expect(route).not.toBeNull();
      }
      const bytes = cols * rows * 54;
      expect(graph.memoryBytes()).toBe(bytes);
      p95Of.set(scale, pct(ms, 0.95));
      report.push(`${scale}×: ${cols}×${rows}=${cols * rows} 格，常驻数组 ${(bytes / 1048576).toFixed(1)} MiB，可站 ${graph.passableCount}，建图 ${buildMs.toFixed(0)} ms，规划 p50 ${pct(ms, 0.5).toFixed(1)} / p95 ${pct(ms, 0.95).toFixed(1)} / 最大 ${Math.max(...ms).toFixed(1)} ms`);
      // 整张图的常驻数组在几十 MiB 以内（§7：新单图约 4.25 MiB，不能按身份再复制）
      expect(bytes).toBeLessThanOrEqual(72 * 1024 * 1024);
    }
    console.log(`[A5_ROUTE_STRESS] ${report.join(' | ')}；机器速度系数 ${machineScale().toFixed(2)}`);
    // 工程预算（§7：路由 p95 ≤ 30 ms）：放大 2 倍（面积 4 倍）开发机上实测约 5 ms，仍在预算内；
    // 这里给慢机器留一半余量（45 ms），再按机器速度系数放大。放大 4 倍（面积 16 倍）路线的格数成 4 倍变长，冷规划实测约 29 ms，贴着预算——
    // 这就是 §7「条件分层路由」的触发线：真要把地图做到这个规模，才需要「路网粗图选走廊 + 20 格局部细化」，
    // 现在的 6600×5000（实测 p95 约 2 ms）不需要
    expect(p95Of.get(2)!).toBeLessThanOrEqual(45 * machineScale());
  }, 30_000);

  it('地标表分片建：每片不超过预算，没建完也能规划出同样的路线，建完以后展开的节点变少', () => {
    const grid = buildTownNavGrid();
    const mask = townPedestrianMask();
    const full = new RouteGraph({ grid, mask });
    expect(full.prepared).toBe(true);
    const sliced = new RouteGraph({ grid, mask, deferLandmarks: true });
    expect(sliced.prepared).toBe(false);
    const home = anchorPoint('town', 'res_claire_door')!;
    const plaza = anchorPoint('town', 't_plaza_n')!;
    const from = { x: home.x, y: home.y };
    const to = { x: plaza.x, y: plaza.y };
    const expected = full.plan(from, to);
    expect(expected).not.toBeNull();
    const fullExpanded = full.lastExpanded;
    // 一片都没建：照样能规划，路线一样能走通（只是展开的节点多一些）
    const early = sliced.plan(from, to);
    expect(early).not.toBeNull();
    const earlyExpanded = sliced.lastExpanded;
    expect(earlyExpanded).toBeGreaterThan(fullExpanded);
    // 分片建完：每一片都不超预算（留一点计时误差的余量），最后和一次建完的结果逐字节一致
    const scale = machineScale();
    let slices = 0;
    const over: number[] = [];
    while (!sliced.prepared) {
      const started = performance.now();
      sliced.prepare(2);
      const spent = performance.now() - started;
      // 每次至少推进一次出堆，所以只有第一片可能因为刚开始而略超
      over.push(spent);
      slices += 1;
      expect(slices).toBeLessThan(20000);
    }
    // 绝大多数片都在预算附近：只有每换一个地标的第一片会多一点（阈值按机器速度系数放大）
    expect(over.filter((ms) => ms > 6 * scale).length).toBeLessThanOrEqual(over.length / 50 + 2);
    const late = sliced.plan(from, to);
    expect(late).not.toBeNull();
    // 路线长度和一次建完的相同（启发式只影响展开多少节点，不影响最短路的权重和）
    expect(Math.abs(late!.length - expected!.length)).toBeLessThan(1e-6);
    // 建完以后展开的节点和一次建完的一样，比一片都没建时少
    expect(sliced.lastExpanded).toBe(fullExpanded);
    expect(sliced.lastExpanded).toBeLessThan(earlyExpanded);
    expect(sliced.memoryBytes()).toBe(full.memoryBytes());
    expect(sliced.memoryBytes()).toBe(buildTownNavGrid().cols * buildTownNavGrid().rows * 54);
  });
});

describe('43 号 A5 §7：100 人名册的编译预算', () => {
  it('100 位居民分批编译：每一批都有上限，编完 100 人后查询不再编译，缓存条数有界', () => {
    resetRouteCaches();
    resetRoutePlanStats();
    const claire = RESIDENT_SCHEDULES.find((schedule) => schedule.npcId === 'claire')!;
    // 11 扇独栋 / 双户的门各住 9 户左右，公寓那扇门不住人（都按克莱尔一天的作息出门）
    const doors = anchorIdsOf('town').filter((id) => /^res_.*_door$/.test(id) && id !== 'res_apartment_door');
    expect(doors.length).toBe(11);
    const roster: NpcSchedule[] = Array.from({ length: 100 }, (_, i) => ({
      ...claire,
      npcId: `stress_${i}`,
      homeExit: doors[i % doors.length],
      homeUnitId: `stress_home_${i}`,
      entries: claire.entries.map((entry) => ({ ...entry, id: `${entry.id}_${i}` })),
    }));
    // 第一批 10 人：路线图和常用路线都建好
    const first = timed(1, () => compileResidentTimelines(roster.slice(0, 10)))[0];
    // 剩下 90 人：同门住户一起编译（每扇门 9 户左右）
    const batchSizes: number[] = [];
    for (let start = 10; start < roster.length; start += 10) {
      const batch = timed(1, () => compileResidentTimelines(roster.slice(start, start + 10)));
      batchSizes.push(batch[0]);
    }
    let warnings = 0;
    for (const timeline of compileResidentTimelines(roster).values()) warnings += timeline.warnings.length;
    const stats = routePlanStats();
    expect(stats.cacheSize).toBeLessThanOrEqual(ROUTE_CACHE_MAX);
    expect(stats.plans).toBeGreaterThan(0);
    console.log(`[A5_ROSTER_100] 首批 10 人 ${first.toFixed(1)} ms，其后每批 10 人 p95 ${pct(batchSizes, 0.95).toFixed(1)} ms（最大 ${Math.max(...batchSizes).toFixed(1)} ms）；规划 ${stats.plans} 次、命中 ${stats.hits} 次，缓存 ${stats.cacheSize} 条，路线图 ${stats.graphs} 张，告警 ${warnings}`);
    // 再编译一遍同样的 100 人：全部走缓存，不再规划
    const plans = routePlanStats().plans;
    compileResidentTimelines(roster);
    expect(routePlanStats().plans).toBe(plans);
    resetRouteCaches();
  });
});

describe('57 号 Lane D：反复切图 20 次——注册表经 SceneRuntime.geometry 登记 / 清空，表派生网格和细格缓存不累积', () => {
  it('小镇 + 银行各挂载 / 卸载 20 次：每次卸载后注册表里这张地图一个实例都不剩；小镇道路网格始终是同一张（754 个实例的全量登记不触发重建）；银行细格只在第一次建', () => {
    const townGrid = buildTownNavGrid();
    const townManifest = townEntityBuild();
    expect(townManifest.instances.length).toBeGreaterThan(750);
    const mount = (mapId: string): { scope: SceneScope; runtime: SceneRuntime } => {
      const scope = new SceneScope();
      const runtime = new SceneRuntime({ sceneId: mapId, sessionId: `perf-${mapId}`, scope, cameraBounds: { worldMinX: 0, worldMaxX: 2000, defaultViewW: 600, viewH: 360 } });
      const manifest = mapId === 'town' ? townManifest : bankEntityBuild();
      for (const def of manifest.defs) runtime.geometry.registerDefinition(def);
      runtime.geometry.registerEntities(manifest.instances);
      return { scope, runtime };
    };
    const rastersBefore = collisionCounters.rasterRebuilds;
    for (let i = 0; i < 20; i++) {
      const town = mount('town');
      expect(town.runtime.geometry.registry.listInstances(TOWN_MAP_ID)).toHaveLength(townManifest.instances.length);
      // 注册表就是表派生世界的全量登记：拿到的仍是进程内那一张道路网格，不重建（行人掩码也是同一份）
      const grid = buildTownNavGrid(town.runtime.geometry.registry);
      expect(grid).toBe(townGrid);
      expect(grid.masks!.pedestrian).toBe(townGrid.masks!.pedestrian);
      town.scope.dispose();
      expect(town.runtime.geometry.registry.listInstances(TOWN_MAP_ID)).toHaveLength(0);
      const bank = mount('bank');
      expect(bank.runtime.geometry.registry.listInstances(BANK_MAP_ID)).toHaveLength(bankEntityBuild().instances.length);
      const nav = buildBankEntityNav(bank.runtime.geometry.registry);
      expect(nav.inflated.rows).toBe(16);
      bank.scope.dispose();
      expect(bank.runtime.geometry.registry.listInstances(BANK_MAP_ID)).toHaveLength(0);
    }
    // 细格缓存按注册表身份走：每张新注册表建一次（20 次），同一张注册表上重复要不再建——版本没动就是零重建
    expect(collisionCounters.rasterRebuilds - rastersBefore).toBe(20);
    const again = mount('bank');
    buildBankEntityNav(again.runtime.geometry.registry);
    const built = collisionCounters.rasterRebuilds;
    for (let i = 0; i < 20; i++) buildBankEntityNav(again.runtime.geometry.registry);
    expect(collisionCounters.rasterRebuilds).toBe(built);
    again.scope.dispose();
  });
});
