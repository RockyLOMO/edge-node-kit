/**
 * 路面栅格「盖章」函数的正确性（43 号 A5 性能优化后的对拍）。
 *
 * 这几个函数原来把包围盒里的每一格都算一遍距离；改成按行求 x 区间再写之后，结果必须一个格子都不差。
 * 这里的「标准答案」就是原来的逐格写法（照原样抄在下面当对照），随机生成线段 / 圆 / 栅格逐字节比较。
 */
import { describe, expect, it } from 'vitest';
import {
  clearBandSegment,
  createSurfaceRaster,
  stampBandDisc,
  stampBandSegment,
  stampChain,
  stampDisc,
  stampSegment,
  stampThickPolyline,
  type SurfaceRaster,
} from '../../../src/core/scene/navigation/roadGeometry';
import { Rng } from '../../../src/core/rng';
import { isPixelPassable, isPixelWalkable } from '../../../src/core/home/roomNav';
import { TOWN_BUILDINGS, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import { TOWN_DEPOT_GATE_STAND, TOWN_DEPOT_GATE_THRESHOLD, TOWN_PORTAL_THRESHOLD_LIFT, buildTownNavGrid, townEntityBuild } from '../../../src/core/scene/town/townSceneDef';
import { townAnchors } from '../../../src/core/scene/town/townProps';
import { findPairedPortal } from '../../../src/core/scene/mapRegistry';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { entityAnchorPoint } from '../../../src/core/scene/navigation/worldAnchors';

interface Pt {
  readonly x: number;
  readonly y: number;
}

// ── 对照：最早的逐格判定写法（只在这里用，不进产品代码） ──

function refStampBandSegment(raster: SurfaceRaster, a: Pt, b: Pt, inner: number, outer: number, value: number, capStart: boolean, capEnd: boolean): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    if (inner <= 0) refStampDisc(raster, a, outer, value);
    return;
  }
  const ux = dx / len;
  const uy = dy / len;
  const c0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - outer - raster.originX) / raster.cell));
  const c1 = Math.min(raster.cols - 1, Math.floor((Math.max(a.x, b.x) + outer - raster.originX) / raster.cell));
  const r0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - outer - raster.originY) / raster.cell));
  const r1 = Math.min(raster.rows - 1, Math.floor((Math.max(a.y, b.y) + outer - raster.originY) / raster.cell));
  for (let r = r0; r <= r1; r++) {
    const py = raster.originY + (r + 0.5) * raster.cell;
    for (let c = c0; c <= c1; c++) {
      const px = raster.originX + (c + 0.5) * raster.cell;
      const t = (px - a.x) * ux + (py - a.y) * uy;
      if ((!capStart && t < 0) || (!capEnd && t > len)) continue;
      const tc = t < 0 ? 0 : t > len ? len : t;
      const d = Math.hypot(px - (a.x + ux * tc), py - (a.y + uy * tc));
      if (d >= inner && d <= outer) raster.data[r * raster.cols + c] |= value;
    }
  }
}

function refClearBandSegment(raster: SurfaceRaster, a: Pt, b: Pt, inner: number, outer: number, value: number): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  const ux = dx / len;
  const uy = dy / len;
  const c0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - outer - raster.originX) / raster.cell));
  const c1 = Math.min(raster.cols - 1, Math.floor((Math.max(a.x, b.x) + outer - raster.originX) / raster.cell));
  const r0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - outer - raster.originY) / raster.cell));
  const r1 = Math.min(raster.rows - 1, Math.floor((Math.max(a.y, b.y) + outer - raster.originY) / raster.cell));
  for (let r = r0; r <= r1; r++) {
    const py = raster.originY + (r + 0.5) * raster.cell;
    for (let c = c0; c <= c1; c++) {
      const px = raster.originX + (c + 0.5) * raster.cell;
      const t = Math.max(0, Math.min(len, (px - a.x) * ux + (py - a.y) * uy));
      const d = Math.hypot(px - (a.x + ux * t), py - (a.y + uy * t));
      if (d >= inner && d <= outer) raster.data[r * raster.cols + c] &= ~value;
    }
  }
}

function refStampBandDisc(raster: SurfaceRaster, center: Pt, inner: number, outer: number, value: number, clear = false): void {
  const c0 = Math.max(0, Math.floor((center.x - outer - raster.originX) / raster.cell));
  const c1 = Math.min(raster.cols - 1, Math.floor((center.x + outer - raster.originX) / raster.cell));
  const r0 = Math.max(0, Math.floor((center.y - outer - raster.originY) / raster.cell));
  const r1 = Math.min(raster.rows - 1, Math.floor((center.y + outer - raster.originY) / raster.cell));
  for (let r = r0; r <= r1; r++) {
    const py = raster.originY + (r + 0.5) * raster.cell;
    for (let c = c0; c <= c1; c++) {
      const px = raster.originX + (c + 0.5) * raster.cell;
      const d = Math.hypot(px - center.x, py - center.y);
      if (d < inner || d > outer) continue;
      if (clear) raster.data[r * raster.cols + c] &= ~value;
      else raster.data[r * raster.cols + c] |= value;
    }
  }
}

function refStampDisc(raster: SurfaceRaster, center: Pt, radius: number, value: number): void {
  const c0 = Math.max(0, Math.floor((center.x - radius - raster.originX) / raster.cell));
  const c1 = Math.min(raster.cols - 1, Math.floor((center.x + radius - raster.originX) / raster.cell));
  const r0 = Math.max(0, Math.floor((center.y - radius - raster.originY) / raster.cell));
  const r1 = Math.min(raster.rows - 1, Math.floor((center.y + radius - raster.originY) / raster.cell));
  for (let r = r0; r <= r1; r++) {
    const py = raster.originY + (r + 0.5) * raster.cell;
    for (let c = c0; c <= c1; c++) {
      const px = raster.originX + (c + 0.5) * raster.cell;
      if (Math.hypot(px - center.x, py - center.y) <= radius) raster.data[r * raster.cols + c] |= value;
    }
  }
}

function refStampChain(raster: SurfaceRaster, samples: readonly Pt[], closed: boolean, inner: number, outer: number, value: number): void {
  const segCount = closed ? samples.length : samples.length - 1;
  for (let i = 0; i < segCount; i++) {
    refStampBandSegment(raster, samples[i], samples[(i + 1) % samples.length], inner, outer, value, closed || i > 0, closed || i < segCount - 1);
  }
  for (let i = 0; i < samples.length; i++) {
    if (!closed && (i === 0 || i === samples.length - 1)) continue;
    refStampBandDisc(raster, samples[i], inner, outer, value);
  }
}

// ── 随机用例 ──

/** 栅格：格子边长 4，坐标原点可偏移；预先填上随机底色，这样「清掉某一位」也能对拍 */
function randomRaster(rng: Rng): SurfaceRaster {
  const base = createSurfaceRaster(240, 160, 4);
  const originX = rng.pick([0, 0, -30, 37.5]);
  const originY = rng.pick([0, 0, -20, 11.25]);
  const data = new Uint8Array(base.cols * base.rows);
  for (let i = 0; i < data.length; i++) data[i] = rng.int(0, 255);
  return { ...base, originX, originY, data };
}

/** 线段端点：一半是任意方向，四分之一水平、四分之一竖直（正好落在格线上），偶尔两点重合 */
function randomSegment(rng: Rng): [Pt, Pt] {
  const x = () => rng.int(-40, 280) + rng.next() * 3.3;
  const y = () => rng.int(-40, 200) + rng.next() * 3.3;
  const a = { x: x(), y: y() };
  const kind = rng.int(0, 9);
  if (kind === 0) return [a, { ...a }];
  if (kind <= 2) return [a, { x: x(), y: a.y }];
  if (kind <= 4) return [a, { x: a.x, y: y() }];
  return [a, { x: x(), y: y() }];
}

describe('路面栅格盖章：按行求区间以后和逐格判定逐字节一致', () => {
  it('stampBandSegment / clearBandSegment：任意方向、水平、竖直、平头和圆头、圆环带', () => {
    const rng = new Rng('road-raster:segment');
    for (let round = 0; round < 1500; round++) {
      const [a, b] = randomSegment(rng);
      const outer = rng.int(2, 44) + rng.next();
      const inner = rng.chance(0.5) ? 0 : rng.int(0, Math.floor(outer)) + rng.next() * 0.5;
      const value = 1 << rng.int(0, 5);
      const capStart = rng.chance(0.5);
      const capEnd = rng.chance(0.5);
      const expected = randomRaster(rng);
      const actual = { ...expected, data: new Uint8Array(expected.data) };
      refStampBandSegment(expected, a, b, inner, outer, value, capStart, capEnd);
      stampBandSegment(actual, a, b, inner, outer, value, capStart, capEnd);
      expect([...actual.data], `round ${round}: (${a.x.toFixed(2)},${a.y.toFixed(2)})→(${b.x.toFixed(2)},${b.y.toFixed(2)}) inner ${inner.toFixed(2)} outer ${outer.toFixed(2)} caps ${capStart}/${capEnd}`).toEqual([...expected.data]);
      // 清掉同一条环带
      refClearBandSegment(expected, a, b, inner, outer, value);
      clearBandSegment(actual, a, b, inner, outer, value);
      expect([...actual.data], `clear round ${round}`).toEqual([...expected.data]);
    }
  });

  it('stampBandDisc / stampDisc：圆环带、整圆、清位', () => {
    const rng = new Rng('road-raster:disc');
    for (let round = 0; round < 800; round++) {
      const center = { x: rng.int(-40, 280) + rng.next() * 3.3, y: rng.int(-40, 200) + rng.next() * 3.3 };
      const outer = rng.int(2, 44) + rng.next();
      const inner = rng.chance(0.4) ? 0 : rng.int(0, Math.floor(outer)) + rng.next() * 0.5;
      const value = 1 << rng.int(0, 5);
      const clear = rng.chance(0.4);
      const expected = randomRaster(rng);
      const actual = { ...expected, data: new Uint8Array(expected.data) };
      refStampBandDisc(expected, center, inner, outer, value, clear);
      stampBandDisc(actual, center, inner, outer, value, clear);
      expect([...actual.data], `band disc round ${round}`).toEqual([...expected.data]);
      refStampDisc(expected, center, outer, value);
      stampDisc(actual, center, outer, value);
      expect([...actual.data], `disc round ${round}`).toEqual([...expected.data]);
    }
  });

  it('整条中心线（开链 / 闭合链、小径）：按顺序盖章后的结果一致', () => {
    const rng = new Rng('road-raster:chain');
    for (let round = 0; round < 200; round++) {
      const count = rng.int(2, 9);
      const samples: Pt[] = [];
      for (let i = 0; i < count; i++) samples.push({ x: rng.int(10, 230) + rng.next(), y: rng.int(10, 150) + rng.next() });
      const closed = rng.chance(0.5);
      const outer = rng.int(4, 30) + rng.next();
      const inner = rng.chance(0.5) ? 0 : rng.int(0, Math.floor(outer)) + rng.next() * 0.5;
      const value = 1 << rng.int(0, 5);
      const expected = randomRaster(rng);
      const actual = { ...expected, data: new Uint8Array(expected.data) };
      refStampChain(expected, samples, closed, inner, outer, value);
      stampChain(actual, samples, closed, inner, outer, value);
      expect([...actual.data], `chain round ${round}`).toEqual([...expected.data]);
      // 小径：每段圆头 + 中间节点补圆
      const half = rng.int(3, 14) + rng.next();
      const expectedPath = randomRaster(rng);
      const actualPath = { ...expectedPath, data: new Uint8Array(expectedPath.data) };
      for (let i = 0; i < samples.length - 1; i++) refStampBandSegment(expectedPath, samples[i], samples[i + 1], 0, half, value, true, true);
      for (let i = 1; i < samples.length - 1; i++) refStampBandDisc(expectedPath, samples[i], 0, half, value);
      stampThickPolyline(actualPath, samples, half, value);
      expect([...actualPath.data], `path round ${round}`).toEqual([...expectedPath.data]);
      // stampSegment 只是 inner = 0 的别名
      const expectedSeg = randomRaster(rng);
      const actualSeg = { ...expectedSeg, data: new Uint8Array(expectedSeg.data) };
      refStampBandSegment(expectedSeg, samples[0], samples[1], 0, half, value, true, false);
      stampSegment(actualSeg, samples[0], samples[1], half, value, true, false);
      expect([...actualSeg.data], `segment round ${round}`).toEqual([...expectedSeg.data]);
    }
  });
});

describe('57 号 Lane D：小镇的出口门 / 车库门站位上了道路网格（T06 门户）', () => {
  it('每栋门店的出口门 / 员工门在 townAnchors() 里都有门前站位（door_<建筑>_exit），在人行铺装上、玩家和行人都走得到', () => {
    const grid = buildTownNavGrid();
    const ped = grid.masks!.pedestrian!;
    const anchors = townAnchors();
    const shops = TOWN_BUILDINGS.filter((b) => !b.homes?.length);
    const withExit = shops.filter((b) => b.exitDoor);
    expect(withExit.length).toBeGreaterThan(0);
    for (const b of withExit) {
      const a = anchors.find((it) => it.id === `door_${b.id}_exit`)!;
      expect(a, b.id).toMatchObject({ x: b.exitDoor!.x, y: b.exitDoorY ?? b.doorY, facing: 'down', kind: 'door', owner: b.id });
      expect(isPixelPassable(grid, a.x, a.y, ped), `${a.id} 在人行铺装上`).toBe(true);
      expect(isPixelWalkable(grid, a.x, a.y), `${a.id} 玩家可走`).toBe(true);
      // 主门也在，而且两扇门不重叠
      const main = anchors.find((it) => it.id === `door_${b.id}`)!;
      expect(Math.hypot(main.x - a.x, main.y - a.y), b.id).toBeGreaterThan(60);
    }
    // 注册表里同一扇门的门槛（墙基线上 8）和成对门户 townPortal 的 threshold 同一点
    const registry = registryFromManifest(townEntityBuild());
    for (const b of shops) {
      const base = buildingBaseY(b);
      for (const door of b.doors) {
        const portal = entityAnchorPoint(registry, `town:bld_${b.id}`, door.id)!;
        expect(portal, `${b.id} ${door.id}`).toEqual({ x: door.spec.x, y: base - TOWN_PORTAL_THRESHOLD_LIFT });
      }
      const approach = entityAnchorPoint(registry, `town:bld_${b.id}`, 'door')!;
      expect(approach, b.id).toEqual({ x: b.door.x, y: base + 26 });
      if (b.exitDoor) expect(entityAnchorPoint(registry, `town:bld_${b.id}`, 'door_exit'), b.id).toEqual({ x: b.exitDoor.x, y: b.exitDoorY ?? b.doorY });
    }
    expect(TOWN_PORTAL_THRESHOLD_LIFT).toBe(8);
  });

  it('车库门：门内站位 / 门槛是成对门户 town_to_bus_depot 的 approach / threshold，都登记在 none 实体 town:depot_gate 上，站位在道路网格上可走', () => {
    const portal = findPairedPortal('town', 'town_to_bus_depot')!;
    expect(TOWN_DEPOT_GATE_STAND).toEqual({ x: portal.approach.x, y: portal.approach.y });
    expect(TOWN_DEPOT_GATE_THRESHOLD).toEqual({ x: portal.threshold.x, y: portal.threshold.y });
    expect(TOWN_DEPOT_GATE_THRESHOLD.y).toBe(TOWN_DEPOT_GATE_STAND.y - 12);
    const registry = registryFromManifest(townEntityBuild());
    const gate = registry.getResolved('town:depot_gate')!;
    expect(gate.colliders).toHaveLength(0);
    expect(entityAnchorPoint(registry, 'town:depot_gate', 'approach')).toEqual({ x: TOWN_DEPOT_GATE_STAND.x, y: TOWN_DEPOT_GATE_STAND.y });
    expect(entityAnchorPoint(registry, 'town:depot_gate', 'portal')).toEqual({ x: TOWN_DEPOT_GATE_THRESHOLD.x, y: TOWN_DEPOT_GATE_THRESHOLD.y });
    const grid = buildTownNavGrid();
    expect(isPixelWalkable(grid, TOWN_DEPOT_GATE_STAND.x, TOWN_DEPOT_GATE_STAND.y)).toBe(true);
    // 车库门不在任何建筑上：站位的 owner 是门洞实体自己，不是某栋楼
    expect(townAnchors().some((a) => a.x === TOWN_DEPOT_GATE_STAND.x && a.y === TOWN_DEPOT_GATE_STAND.y)).toBe(false);
  });
});
