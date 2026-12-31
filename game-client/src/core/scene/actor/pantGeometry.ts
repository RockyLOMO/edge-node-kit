/**
 * 公共裤装几何：所有长裤/短裤在站立 rig 里画成「一条连续折线描边」而不是「大腿矩形 + 小腿矩形」两节拼接。
 * 纯函数、零 DOM：character.ts 用它生成静止 SVG，ActorGaitRig 每帧用同一组关节在 .rig-shin 局部坐标里重写 d，
 * 因此静止画面与步态第 0 帧完全一致，膝盖永远是折线的同一个顶点（round join 圆角过渡，不再有两节裤筒的接缝/错位）。
 */

export interface PantPt {
  readonly x: number;
  readonly y: number;
}

export interface PantGeomSpec {
  readonly kind: 'pants' | 'shorts';
  /** 裤筒起点沿大腿方向越过髋部向上延伸的距离（藏进腰臀片底下） */
  readonly topExtend: number;
  /** 短裤：路径终点在「髋 → 膝」上的比例（<1，裤脚在膝上） */
  readonly thighCoverT: number;
  /** 长裤：路径终点在「膝 → 脚底」上的比例（已扣除圆头半径） */
  readonly hemPathT: number;
  /** 裤筒宽度（fill 描边宽度） */
  readonly width: number;
  /** 裤片外轮廓顶端（大腿根）宽度，缺省等于 width */
  readonly topWidth?: number;
  /** 裤片外轮廓裤脚平口宽度，缺省等于 width */
  readonly hemWidth?: number;
  /** 当前帧 shin 缩放变换的 from/to/scale（角度制，对应 rotate(to) scale(1,scale) rotate(-from)）；给出后裤口横边在画布上垂直于裤筒轴 */
  readonly shinAxial?: { readonly fromDeg: number; readonly toDeg: number; readonly scale: number };
}

export interface LegLocalRest {
  readonly hipX: number;
  readonly hipY: number;
  readonly kneeX: number;
  readonly kneeY: number;
  readonly soleX: number;
  readonly soleY: number;
}

export interface PantComputed {
  /** 主折线（.rig-shin 局部坐标）：长裤 [start, knee, hem]，短裤 [start, hem] */
  readonly spine: readonly PantPt[];
  /** 真实裤脚位置。短裤在大腿投影极短时仍保留裤口，内芯可以缩至零长。 */
  readonly hemTip: PantPt;
  /** 末段单位方向 */
  readonly hemDir: PantPt;
  /** 裤口横边在局部坐标中的单位方向（默认垂直 hemDir；有 shinAxial 时经 shin 线性变换补偿后在画布上垂直于画布裤轴） */
  readonly hemEdge: PantPt;
  /** 大腿段起止（用于口袋等只在大腿上的装饰，远离膝盖） */
  readonly thighA: PantPt;
  readonly thighB: PantPt;
  /** 末段长度 */
  readonly shinSpan: number;
}

const fmt = (v: number): string => String(Math.round(v * 20) / 20);
const len = (dx: number, dy: number): number => Math.hypot(dx, dy) || 1;

export function computePantPoints(hip: PantPt, rest: LegLocalRest, spec: PantGeomSpec): PantComputed {
  const knee = { x: rest.kneeX, y: rest.kneeY };
  const tdx = knee.x - hip.x;
  const tdy = knee.y - hip.y;
  const tl = Math.hypot(tdx, tdy);
  const tux = tl ? tdx / tl : 0;
  const tuy = tl ? tdy / tl : 1;
  const start = { x: hip.x - tux * spec.topExtend, y: hip.y - tuy * spec.topExtend };

  if (spec.kind === 'shorts') {
    // 大腿迎向镜头时投影可能短于半个裤宽。裤口方向始终取髋→膝，
    // 不能用已扣半径的内芯反推方向，否则它一旦越过起点，裤口就会反跳整整一个裤宽。
    const hx = hip.x + tdx * spec.thighCoverT, hy = hip.y + tdy * spec.thighCoverT;
    const hemTip = tl ? { x: hx + tux * spec.width * .5, y: hy + tuy * spec.width * .5 } : hip;
    const span = tl ? Math.max(0, spec.topExtend + tl * spec.thighCoverT) : 0;
    const hem = span ? { x: hx, y: hy } : start;
    return { spine: [start, hem], hemTip, hemDir: { x: tux, y: tuy }, hemEdge: { x: -tuy, y: tux }, thighA: start, thighB: hem, shinSpan: span };
  }

  const sdx = rest.soleX - knee.x;
  const sdy = rest.soleY - knee.y;
  const sl = len(sdx, sdy);
  const dir = { x: sdx / sl, y: sdy / sl };
  const hem = { x: knee.x + sdx * spec.hemPathT, y: knee.y + sdy * spec.hemPathT };
  const hemTip = { x: hem.x + dir.x * spec.width * 0.5, y: hem.y + dir.y * spec.width * 0.5 };
  const baseEdge = { x: -dir.y, y: dir.x };
  let hemEdge = baseEdge;
  const ax = spec.shinAxial;
  if (ax && Number.isFinite(ax.fromDeg) && Number.isFinite(ax.toDeg) && Number.isFinite(ax.scale) && Math.abs(ax.scale) > 1e-9) {
    // shin 变换的线性部分 L = R(toDeg) · scale(1, scale) · R(-fromDeg)（SVG rotate 为 (x,y)→(x cos - y sin, x sin + y cos)）
    const fr = (ax.fromDeg * Math.PI) / 180, tr = (ax.toDeg * Math.PI) / 180;
    const cf = Math.cos(fr), sf = Math.sin(fr), ct = Math.cos(tr), st = Math.sin(tr), sc = ax.scale;
    const l00 = cf * ct + sf * sc * st, l01 = sf * ct - cf * sc * st;
    const l10 = cf * st - sf * sc * ct, l11 = sf * st + cf * sc * ct;
    // 画布裤轴方向 = L(s_ground)，其中 s_ground = rest.sole - knee；裤口横边方向 e = 归一化(L^-1 · normal(L·s_ground))，
    // 使画布上的裤口横边 L(e) 严格垂直于画布裤轴，同时裤脚中点仍落在裤脊柱延长线上。相似变换下精确退化为 baseEdge。
    const cx = l00 * sdx + l01 * sdy, cy = l10 * sdx + l11 * sdy;
    const det = l00 * l11 - l01 * l10;
    if (Math.hypot(cx, cy) > 1e-9 && Math.abs(det) > 1e-12) {
      const nx = -cy, ny = cx; // 平行于画布法向即可，归一化在局部做
      const ex = (l11 * nx - l01 * ny) / det, ey = (-l10 * nx + l00 * ny) / det;
      const el = Math.hypot(ex, ey);
      if (el > 1e-12) {
        const ux = ex / el, uy = ey / el;
        const sgn = ux * baseEdge.x + uy * baseEdge.y >= 0 ? 1 : -1;
        hemEdge = { x: ux * sgn, y: uy * sgn };
      }
    }
  }
  return { spine: [start, knee, hem], hemTip, hemDir: dir, hemEdge, thighA: start, thighB: knee, shinSpan: sl };
}

export function pantSpineD(points: readonly PantPt[]): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${fmt(p.x)} ${fmt(p.y)}`).join('');
}

/** 平行偏移折线（斜接按角平分线收敛并限幅，急转弯也不会爆点）；offset > 0 表示沿法向 (-dy, dx) 方向 */
export function offsetPantSpine(points: readonly PantPt[], offset: number): PantPt[] {
  if (points.length < 2 || offset === 0) return [...points];
  const normals: PantPt[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const dx = points[i + 1]!.x - points[i]!.x;
    const dy = points[i + 1]!.y - points[i]!.y;
    const l = len(dx, dy);
    normals.push({ x: -dy / l, y: dx / l });
  }
  const out: PantPt[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    if (i === 0) {
      out.push({ x: p.x + normals[0]!.x * offset, y: p.y + normals[0]!.y * offset });
    } else if (i === points.length - 1) {
      const n = normals[normals.length - 1]!;
      out.push({ x: p.x + n.x * offset, y: p.y + n.y * offset });
    } else {
      const n1 = normals[i - 1]!;
      const n2 = normals[i]!;
      const sx = n1.x + n2.x;
      const sy = n1.y + n2.y;
      const sl = Math.hypot(sx, sy);
      if (sl < 1e-4) {
        out.push({ x: p.x + n1.x * offset, y: p.y + n1.y * offset });
      } else {
        const nx = sx / sl;
        const ny = sy / sl;
        const cosHalf = Math.max(0.35, nx * n2.x + ny * n2.y);
        const m = Math.max(-Math.abs(offset) * 2.8, Math.min(Math.abs(offset) * 2.8, offset / cosHalf));
        out.push({ x: p.x + nx * m, y: p.y + ny * m });
      }
    }
  }
  return out;
}

/** 沿折线按弧长比例 t∈[0,1] 取点与单位切向 */
export function pointAlongPant(points: readonly PantPt[], t: number): { point: PantPt; dir: PantPt } {
  const segs: number[] = [];
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const l = Math.hypot(points[i + 1]!.x - points[i]!.x, points[i + 1]!.y - points[i]!.y);
    segs.push(l);
    total += l;
  }
  let target = Math.max(0, Math.min(1, t)) * total;
  for (let i = 0; i < segs.length; i += 1) {
    if (target <= segs[i]! || i === segs.length - 1) {
      const a = points[i]!;
      const b = points[i + 1]!;
      const l = len(b.x - a.x, b.y - a.y);
      const k = segs[i]! > 0 ? Math.max(0, Math.min(1, target / segs[i]!)) : 0;
      return { point: { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }, dir: { x: (b.x - a.x) / l, y: (b.y - a.y) / l } };
    }
    target -= segs[i]!;
  }
  return { point: points[points.length - 1]!, dir: { x: 0, y: 1 } };
}

/** 截取折线弧长比例 [t0, t1] 的子折线（一条 M...L... 路径，供中缝折痕/格纹横线使用） */
export function pantSliceD(points: readonly PantPt[], t0: number, t1: number): string {
  const a = pointAlongPant(points, t0);
  const b = pointAlongPant(points, t1);
  return `M${fmt(a.point.x)} ${fmt(a.point.y)}L${fmt(b.point.x)} ${fmt(b.point.y)}`;
}

/** 让局部矩形/图案的「下方 (0,1)」对齐单位方向 u 所需的 SVG rotate 角度（度） */
export function pantDirAngleDeg(u: PantPt): number {
  return Math.round((Math.atan2(-u.x, u.y) * 180) / Math.PI * 10) / 10;
}

export function pantTranslateRotate(p: PantPt, deg: number): string {
  return deg === 0 ? `translate(${fmt(p.x)} ${fmt(p.y)})` : `translate(${fmt(p.x)} ${fmt(p.y)}) rotate(${deg})`;
}
