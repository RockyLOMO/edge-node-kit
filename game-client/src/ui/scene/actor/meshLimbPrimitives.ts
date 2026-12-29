/**
 * 76 号 §3.1.1：固定拓扑动态肢体网格图元（纯数学写 Float32Array，零运行时三角剖分 / 零 earcut / 零对象分配）。
 *
 * 每个图元在创建时分配固定长度的 positions / uvs / indices 和固定 MeshGeometry：
 * - 胶囊（圆头线段）：11 顶点（1 圆心 + 10 圆环点）+ 固定扇形索引（10 三角形 = 30 索引），
 *   通过预计算的圆环单位方向表做纯加减乘法写入位置，支撑段膝关节弯曲处自然圆滑重叠；
 * - 四边形 / 多段带（裤缝、裤脚、袖口条纹、袖段色带）：每段固定 4 顶点 6 索引，未用段折叠为 (0,0) 零面积退化三角形；
 * - 凸多边形扇形填充（裤筒外轮廓 4/6 点、裤脚翻边 4 点）：固定 6 顶点 + 4 扇形三角形，多点重复末点自然退化为零面积；
 * - 所有图元顶点数 ≤ 100 且共享 Texture.WHITE（uv 恒 0.5 取纯白），Pixi MeshPipe 默认全部合批为同一纹理批次，
 *   颜色通过 `mesh.tint` 指定。写入后调用 `commitSolidMesh` 触发 Buffer/Geometry/Mesh 脏更新链即可被批处理打包。
 */
import { Buffer, Mesh, MeshGeometry, Rectangle, Texture } from 'pixi.js';

export interface SolidMesh {
  readonly mesh: Mesh<MeshGeometry>;
  readonly geometry: MeshGeometry;
  readonly positions: Float32Array;
  readonly posBuffer: Buffer;
}

const RING_N = 5;

interface RingSample {
  readonly endCap: boolean;
  readonly du: number;
  readonly dn: number;
}

/** 10 个周界采样点：末圆右半圆 5 点（从 -n 侧到 +n 侧），起始圆左半圆 5 点（从 +n 侧回 -n 侧） */
const CAPSULE_RING: readonly RingSample[] = (() => {
  const out: RingSample[] = [];
  for (let i = 0; i < RING_N; i += 1) {
    const a = -Math.PI / 2 + (Math.PI * i) / (RING_N - 1);
    out.push({ endCap: true, du: Math.cos(a), dn: Math.sin(a) });
  }
  for (let i = 0; i < RING_N; i += 1) {
    const a = Math.PI / 2 + (Math.PI * i) / (RING_N - 1);
    out.push({ endCap: false, du: Math.cos(a), dn: Math.sin(a) });
  }
  return out;
})();

export const CAPSULE_VERTEX_COUNT = 11;

function makeSolidMesh(positions: Float32Array, indices: Uint32Array, label: string): SolidMesh {
  const uvs = new Float32Array(positions.length).fill(0.5);
  const geometry = new MeshGeometry({
    positions,
    uvs,
    indices,
    shrinkBuffersToFit: false,
  });
  const mesh = new Mesh({ geometry, texture: Texture.WHITE, label });
  mesh.eventMode = 'none';
  mesh.boundsArea = new Rectangle(-600, -600, 1600, 1800);
  const posBuffer = geometry.getBuffer('aPosition');
  return { mesh, geometry, positions, posBuffer };
}

export function commitSolidMesh(m: SolidMesh): void {
  m.posBuffer.update(m.positions.byteLength);
}

/** 创建圆头胶囊网格（顶点 11，索引 30） */
export function createCapsuleMesh(label: string): SolidMesh {
  const indices = new Uint32Array(30);
  for (let i = 0; i < 10; i += 1) {
    indices[i * 3] = 0;
    indices[i * 3 + 1] = i + 1;
    indices[i * 3 + 2] = i === 9 ? 1 : i + 2;
  }
  const positions = new Float32Array(CAPSULE_VERTEX_COUNT * 2);
  return makeSolidMesh(positions, indices, label);
}

export function writeCapsule(m: SolidMesh, x0: number, y0: number, x1: number, y1: number, width: number): void {
  const r = width * 0.5;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const ux = len > 1e-5 ? dx / len : 0;
  const uy = len > 1e-5 ? dy / len : 1;
  const nx = -uy;
  const ny = ux;
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  const p = m.positions;
  p[0] = cx;
  p[1] = cy;
  for (let i = 0; i < 10; i += 1) {
    const s = CAPSULE_RING[i]!;
    const baseX = s.endCap ? x1 : x0;
    const baseY = s.endCap ? y1 : y0;
    const o = (i + 1) * 2;
    p[o] = baseX + (ux * s.du + nx * s.dn) * r;
    p[o + 1] = baseY + (uy * s.du + ny * s.dn) * r;
  }
  commitSolidMesh(m);
}

/** 创建 N 段四边形带网格（N*4 顶点，N*6 索引），用于裤缝/裤脚边/袖段/侧条纹 */
export function createQuadBandMesh(maxSegments: number, label: string): SolidMesh {
  const indices = new Uint32Array(maxSegments * 6);
  for (let s = 0; s < maxSegments; s += 1) {
    const b = s * 4;
    const o = s * 6;
    indices[o] = b;
    indices[o + 1] = b + 1;
    indices[o + 2] = b + 2;
    indices[o + 3] = b;
    indices[o + 4] = b + 2;
    indices[o + 5] = b + 3;
  }
  return makeSolidMesh(new Float32Array(maxSegments * 8), indices, label);
}

export function writeSegmentQuad(p: Float32Array, offsetFloats: number, x0: number, y0: number, x1: number, y1: number, width: number): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy) || 1;
  const hx = (-dy / len) * (width * 0.5);
  const hy = (dx / len) * (width * 0.5);
  p[offsetFloats] = x0 + hx;
  p[offsetFloats + 1] = y0 + hy;
  p[offsetFloats + 2] = x1 + hx;
  p[offsetFloats + 3] = y1 + hy;
  p[offsetFloats + 4] = x1 - hx;
  p[offsetFloats + 5] = y1 - hy;
  p[offsetFloats + 6] = x0 - hx;
  p[offsetFloats + 7] = y0 - hy;
}

export function collapseQuadSlots(p: Float32Array, fromSeg: number, toSeg: number): void {
  p.fill(0, fromSeg * 8, toSeg * 8);
}

export function writePolylineBand(m: SolidMesh, pts: readonly { readonly x: number; readonly y: number }[], width: number, maxSegments: number): void {
  const segs = Math.min(maxSegments, Math.max(0, pts.length - 1));
  for (let s = 0; s < segs; s += 1) {
    const a = pts[s]!;
    const b = pts[s + 1]!;
    writeSegmentQuad(m.positions, s * 8, a.x, a.y, b.x, b.y, width);
  }
  collapseQuadSlots(m.positions, segs, maxSegments);
  commitSolidMesh(m);
}

/** 创建固定 6 顶点凸多边形扇形填充网格（支持 3..6 点，不足补末点退化） */
export function createPolygonFillMesh(maxPoints: number, label: string): SolidMesh {
  const triCount = Math.max(1, maxPoints - 2);
  const indices = new Uint32Array(triCount * 3);
  for (let i = 0; i < triCount; i += 1) {
    indices[i * 3] = 0;
    indices[i * 3 + 1] = i + 1;
    indices[i * 3 + 2] = i + 2;
  }
  return makeSolidMesh(new Float32Array(maxPoints * 2), indices, label);
}

export function writePolygonFill(m: SolidMesh, pts: readonly { readonly x: number; readonly y: number }[], maxPoints: number): void {
  const n = Math.min(maxPoints, pts.length);
  if (n === 0) return;
  const p = m.positions;
  for (let i = 0; i < maxPoints; i += 1) {
    const src = pts[i < n ? i : n - 1]!;
    p[i * 2] = src.x;
    p[i * 2 + 1] = src.y;
  }
  commitSolidMesh(m);
}

export function setMeshZ(mesh: Mesh, z: number): void {
  if (mesh.zIndex !== z) mesh.zIndex = z;
}
