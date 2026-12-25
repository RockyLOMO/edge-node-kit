/**
 * 60 号 §7 的轨迹图：planned / actual 用不同线型，起点 / 终点、碰撞 / 滑移 / 接触 / 事件 / 失败 / 掉帧标记，
 * 世界坐标标尺和网格。输出独立 SVG 文件（HTML 里用 <img> 懒加载引用，也可单独打开）。
 *
 * - 所有点必须在同一坐标空间（Point.space）；混单位直接抛 TrajectoryPlotError，不画「看起来对」的图；
 * - 标记只从证据里推：state.penetration > 0 = 碰撞；state.blocked && state.moving = 滑移（被挡住还在动）；
 *   接触探针的事件（plant / lift / footstep / …）= 接触；其余事件 = 事件；断言失败帧 / 审阅缺陷帧 = 失败；
 *   timing.droppedBefore > 0 或 duplicate = 掉帧；state.keyFrames 列出的 = 关键帧；
 * - 文本全部转义；坐标 / 标签不带任何用户内容之外的东西，不引用外部资源。
 */
import type { FrameSample, Point } from '../core/types.js';

export type TrajectoryMarkerKind = 'event' | 'collision' | 'slide' | 'contact' | 'fail' | 'key' | 'dropped';

export interface TrajectoryMarker {
  readonly frame: number;
  readonly tMs: number;
  readonly label: string;
  readonly kind: TrajectoryMarkerKind;
  readonly p: Point;
}

export interface TrajectoryBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface TrajectoryCircle {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly label?: string;
}

export interface TrajectoryPlotInput {
  /** 实际轨迹（root 序列或 trace 折线），同一空间 */
  readonly actual: readonly Point[];
  /** 计划轨迹，同一空间；没有就不画（不造对照） */
  readonly planned?: readonly Point[];
  readonly markers?: readonly TrajectoryMarker[];
  /** 场景边界（parameters.bounds），同一空间 */
  readonly bounds?: TrajectoryBox;
  /** 障碍圆（parameters.obstacles），同一空间 */
  readonly obstacles?: readonly TrajectoryCircle[];
  readonly title?: string;
}

export interface TrajectoryPlotResult {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly space: string;
  readonly actualPoints: number;
  readonly plannedPoints: number;
  readonly markers: number;
}

export interface FrameTrajectory {
  readonly actual: readonly Point[];
  readonly planned: readonly Point[];
  readonly markers: readonly TrajectoryMarker[];
  /** 没有可画的轨迹时说明原因（报告里显式展示，不造图） */
  readonly notes: readonly string[];
  readonly bounds?: TrajectoryBox;
  readonly obstacles: readonly TrajectoryCircle[];
}

export class TrajectoryPlotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrajectoryPlotError';
  }
}

export const CONTACT_EVENT_PATTERN = /^(plant|lift|footstep|touch|attach|release|land|takeoff|detach)\b/i;

const SPACES = new Set(['svg', 'world', 'css-px', 'device-px']);
const COLORS: Readonly<Record<TrajectoryMarkerKind | 'start' | 'end', string>> = {
  event: '#2563eb',
  collision: '#dc2626',
  slide: '#f97316',
  contact: '#0d9488',
  fail: '#dc2626',
  key: '#7c3aed',
  dropped: '#d97706',
  start: '#16a34a',
  end: '#dc2626',
};
const MARKER_NAMES: Readonly<Record<TrajectoryMarkerKind | 'start' | 'end', string>> = {
  start: '起点',
  end: '终点',
  collision: '碰撞（penetration > 0）',
  slide: '滑移（blocked 且仍在移动）',
  contact: '接触（plant / lift / footstep）',
  event: '事件',
  fail: '失败帧 / 缺陷帧',
  key: '关键帧（state.keyFrames）',
  dropped: '掉帧 / 重复帧',
};

export function escapeXml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2))));
const isPoint = (p: unknown): p is Point => {
  if (!p || typeof p !== 'object') return false;
  const q = p as Record<string, unknown>;
  return typeof q.x === 'number' && Number.isFinite(q.x) && typeof q.y === 'number' && Number.isFinite(q.y) && typeof q.space === 'string' && SPACES.has(q.space);
};
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 「好看的」刻度步长（1 / 2 / 5 × 10^k），让刻度大约 10 格 */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const frac = raw / base;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * base;
}

function sameSpace(points: readonly Point[], what: string): string {
  if (points.length === 0) throw new TrajectoryPlotError(`${what} has no points`);
  const space = points[0]!.space;
  const foreign = points.find((p) => p.space !== space);
  if (foreign) throw new TrajectoryPlotError(`${what} mixes coordinate spaces ("${space}" and "${foreign.space}"): convert them first, refusing to plot mixed units`);
  return space;
}

function longestTrace(frames: readonly FrameSample[], key: 'trace' | 'plannedTrace'): Point[] | undefined {
  let best: Point[] | undefined;
  for (const f of frames) {
    const trace = f[key];
    if (!trace || trace.length < 2) continue;
    if (!trace.every(isPoint)) continue;
    if (!best || trace.length > best.length) best = [...trace];
  }
  return best;
}

function readBox(value: unknown): TrajectoryBox | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const b = value as Record<string, unknown>;
  if (!num(b.minX) || !num(b.minY) || !num(b.maxX) || !num(b.maxY) || b.maxX < b.minX || b.maxY < b.minY) return undefined;
  return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
}

function readObstacles(value: unknown): TrajectoryCircle[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: TrajectoryCircle[] = [];
  for (const o of value) {
    if (!o || typeof o !== 'object') continue;
    const r = o as Record<string, unknown>;
    if (num(r.x) && num(r.y) && num(r.radius) && r.radius > 0) out.push({ x: r.x, y: r.y, r: r.radius, ...(typeof r.id === 'string' ? { label: r.id } : {}) });
  }
  return out;
}

/**
 * 从帧样本里取出轨迹和标记。actual 优先用最长的那条 trace（路径至今），没有 trace 用 root 序列；
 * planned 用最长的 plannedTrace。空间不一致、点非法都在 notes 里说明并跳过那一段。
 */
export function trajectoryFromFrames(
  frames: readonly FrameSample[],
  opts: { readonly failedFrames?: readonly number[]; readonly defectFrames?: readonly number[]; readonly bounds?: unknown; readonly obstacles?: unknown } = {},
): FrameTrajectory {
  const notes: string[] = [];
  const roots = frames.map((f) => f.root);
  const validRoots = roots.filter(isPoint);
  const bounds = readBox(opts.bounds);
  const obstacles = readObstacles(opts.obstacles);
  const empty: FrameTrajectory = { actual: [], planned: [], markers: [], notes: [], ...(bounds ? { bounds } : {}), obstacles: obstacles ?? [] };
  if (validRoots.length < roots.length) notes.push(`${roots.length - validRoots.length} 帧的 root 缺失或非法，已跳过`);
  if (validRoots.length === 0) return { ...empty, notes: [...notes, '没有 root 点：无法画轨迹图'] };
  let space: string;
  try {
    space = sameSpace(validRoots, 'root');
  } catch (err) {
    return { ...empty, notes: [...notes, err instanceof Error ? err.message : String(err)], obstacles: [] };
  }
  const trace = longestTrace(frames, 'trace');
  let actual: Point[] = validRoots;
  if (trace) {
    if (trace.every((p) => p.space === space)) actual = trace;
    else notes.push(`trace 在 "${trace[0]!.space}" 空间、root 在 "${space}" 空间：轨迹图用 root 序列`);
  }
  const plannedTrace = longestTrace(frames, 'plannedTrace');
  const planned = plannedTrace && plannedTrace.every((p) => p.space === space) ? plannedTrace : [];
  if (plannedTrace && planned.length === 0) notes.push(`plannedTrace 在 "${plannedTrace[0]!.space}" 空间，和 root 不一致：不画计划轨迹`);

  const failed = new Set(opts.failedFrames ?? []);
  for (const f of opts.defectFrames ?? []) failed.add(f);
  const keyFrames = new Set<number>();
  for (const f of frames) {
    const listed = f.state.keyFrames;
    if (Array.isArray(listed)) for (const k of listed) if (typeof k === 'number' && Number.isInteger(k)) keyFrames.add(k);
  }
  const markers: TrajectoryMarker[] = [];
  for (const f of frames) {
    const p = f.root;
    if (!isPoint(p) || p.space !== space) continue;
    const state = f.state ?? {};
    let kind: TrajectoryMarkerKind | undefined;
    let label = '';
    if (failed.has(f.frame)) {
      kind = 'fail';
      label = 'FAIL';
    } else if (num(state.penetration) && state.penetration > 0) {
      kind = 'collision';
      label = `penetration ${fmt(state.penetration)}`;
    } else if (state.blocked === true && state.moving === true) {
      kind = 'slide';
      label = 'slide';
    } else if ((f.timing && f.timing.droppedBefore > 0) || (f.timing as { duplicate?: boolean } | undefined)?.duplicate === true) {
      kind = 'dropped';
      label = f.timing && f.timing.droppedBefore > 0 ? `dropped ${f.timing.droppedBefore}` : 'duplicate render';
    } else if (f.events.length > 0) {
      const contacts = f.events.filter((e) => CONTACT_EVENT_PATTERN.test(e));
      kind = contacts.length > 0 ? 'contact' : 'event';
      label = f.events.join(', ');
    } else if (keyFrames.has(f.frame)) {
      kind = 'key';
      label = 'key';
    }
    if (kind) markers.push({ frame: f.frame, tMs: f.tMs, label: `#${f.frame} ${f.tMs}ms ${label}`, kind, p });
  }
  if (opts.bounds !== undefined && !bounds) notes.push('parameters.bounds 形状不对（需要 minX/minY/maxX/maxY）：不画边界');
  if (opts.obstacles !== undefined && !obstacles) notes.push('parameters.obstacles 不是数组：不画障碍');
  return { actual, planned, markers, notes, ...(bounds ? { bounds } : {}), obstacles: obstacles ?? [] };
}

/** 画 SVG：宽高默认 900×640；所有坐标保留 2 位小数 */
export function buildTrajectorySvg(input: TrajectoryPlotInput, opts: { readonly width?: number; readonly height?: number } = {}): TrajectoryPlotResult {
  const width = opts.width ?? 900;
  const height = opts.height ?? 640;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 200 || height < 200) throw new TrajectoryPlotError(`plot size must be >= 200x200, got ${width}x${height}`);
  const actual = input.actual;
  if (!actual.every(isPoint)) throw new TrajectoryPlotError('actual contains an invalid point (non-finite coordinate or unknown space)');
  const space = sameSpace(actual, 'actual');
  const planned = input.planned ?? [];
  if (!planned.every(isPoint)) throw new TrajectoryPlotError('planned contains an invalid point (non-finite coordinate or unknown space)');
  if (planned.length > 0 && planned[0]!.space !== space) {
    throw new TrajectoryPlotError(`planned is in "${planned[0]!.space}" but actual is in "${space}": refusing to plot mixed units`);
  }
  const markers = (input.markers ?? []).filter((m) => isPoint(m.p) && m.p.space === space);
  const bounds = input.bounds && input.bounds.maxX >= input.bounds.minX && input.bounds.maxY >= input.bounds.minY ? input.bounds : undefined;
  const obstacles = (input.obstacles ?? []).filter((o) => num(o.x) && num(o.y) && num(o.r) && o.r > 0);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const extend = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const p of actual) extend(p.x, p.y);
  for (const p of planned) extend(p.x, p.y);
  for (const m of markers) extend(m.p.x, m.p.y);
  if (bounds) {
    extend(bounds.minX, bounds.minY);
    extend(bounds.maxX, bounds.maxY);
  }
  for (const o of obstacles) {
    extend(o.x - o.r, o.y - o.r);
    extend(o.x + o.r, o.y + o.r);
  }
  if (!Number.isFinite(minX)) throw new TrajectoryPlotError('nothing to plot: no points');
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  // 极小的活动范围（原地动作）也给出 ±1 单位的画幅，别把点放大到整张纸
  if (spanX < 2) {
    minX -= (2 - spanX) / 2;
    maxX += (2 - spanX) / 2;
  }
  if (spanY < 2) {
    minY -= (2 - spanY) / 2;
    maxY += (2 - spanY) / 2;
  }
  const padX = (maxX - minX) * 0.08;
  const padY = (maxY - minY) * 0.08;
  minX -= padX;
  maxX += padX;
  minY -= padY;
  maxY += padY;

  const margin = { left: 58, top: 18, right: 18, bottom: 60 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const scale = Math.min(plotW / (maxX - minX), plotH / (maxY - minY));
  const ox = margin.left + (plotW - (maxX - minX) * scale) / 2;
  const oy = margin.top + (plotH - (maxY - minY) * scale) / 2;
  // 世界 / SVG 坐标都是 y 向下（和屏幕一致），这里不翻转
  const px = (x: number): number => ox + (x - minX) * scale;
  const py = (y: number): number => oy + (y - minY) * scale;
  const fpx = (x: number): string => px(x).toFixed(1);
  const fpy = (y: number): string => py(y).toFixed(1);
  const pathOf = (points: readonly Point[]): string => points.map((p, i) => `${i === 0 ? 'M' : 'L'}${fpx(p.x)} ${fpy(p.y)}`).join(' ');
  const step = niceStep(Math.max(maxX - minX, maxY - minY) / 10);
  const stepLabel = fmt(step);

  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(input.title ?? 'trajectory')}">`);
  parts.push('<title>trajectory</title>');
  parts.push(`<rect width="${width}" height="${height}" fill="#ffffff"/>`);
  parts.push(`<text x="${margin.left}" y="14" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#0f172a">${escapeXml(input.title ?? 'trajectory')}</text>`);

  // 网格 + 刻度
  parts.push('<g class="grid" stroke="#e2e8f0" stroke-width="1">');
  const partsTicks: string[] = [];
  for (let x = Math.ceil(minX / step) * step; x <= maxX; x += step) {
    parts.push(`<line x1="${fpx(x)}" y1="${fpy(minY)}" x2="${fpx(x)}" y2="${fpy(maxY)}"/>`);
    partsTicks.push(`<text class="tick" x="${fpx(x)}" y="${height - margin.bottom + 16}" font-family="system-ui, sans-serif" font-size="11" fill="#475569" text-anchor="middle">${escapeXml(fmt(Number(x.toFixed(6))))}</text>`);
  }
  for (let y = Math.ceil(minY / step) * step; y <= maxY; y += step) {
    parts.push(`<line x1="${fpx(minX)}" y1="${fpy(y)}" x2="${fpx(maxX)}" y2="${fpy(y)}"/>`);
    partsTicks.push(`<text class="tick" x="${margin.left - 8}" y="${(py(y) + 4).toFixed(1)}" font-family="system-ui, sans-serif" font-size="11" fill="#475569" text-anchor="end">${escapeXml(fmt(Number(y.toFixed(6))))}</text>`);
  }
  parts.push('</g>');
  parts.push(...partsTicks);
  parts.push(`<text class="axis" x="${width - margin.right}" y="${height - margin.bottom + 16}" font-family="system-ui, sans-serif" font-size="11" fill="#475569" text-anchor="end">x (${escapeXml(space)})</text>`);
  parts.push(`<text class="axis" x="${margin.left - 8}" y="${margin.top + 4}" font-family="system-ui, sans-serif" font-size="11" fill="#475569" text-anchor="end">y (${escapeXml(space)})</text>`);

  // 边界与障碍
  if (bounds) {
    parts.push(
      `<g class="bounds"><rect x="${fpx(bounds.minX)}" y="${fpy(bounds.minY)}" width="${((bounds.maxX - bounds.minX) * scale).toFixed(1)}" height="${((bounds.maxY - bounds.minY) * scale).toFixed(1)}" fill="none" stroke="#64748b" stroke-width="1.5" stroke-dasharray="4 3"/><title>scene bounds</title></g>`,
    );
  }
  for (const o of obstacles) {
    parts.push(
      `<g class="obstacle"><circle cx="${fpx(o.x)}" cy="${fpy(o.y)}" r="${(o.r * scale).toFixed(1)}" fill="#fecaca" fill-opacity="0.5" stroke="#dc2626" stroke-width="1.2"/><title>${escapeXml(o.label ? `obstacle ${o.label}` : 'obstacle')}</title></g>`,
    );
  }

  // 轨迹：planned 虚线、actual 实线
  if (planned.length > 0) {
    parts.push(`<g class="planned-group"><path class="planned" d="${pathOf(planned)}" fill="none" stroke="${COLORS.event}" stroke-width="2" stroke-dasharray="8 5" stroke-linejoin="round" stroke-linecap="round"/><title>planned (${planned.length} points)</title></g>`);
  }
  parts.push(`<g class="actual-group"><path class="actual" d="${pathOf(actual)}" fill="none" stroke="#0f172a" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/><title>actual (${actual.length} points)</title></g>`);

  // 起点 / 终点
  const first = actual[0]!;
  const last = actual[actual.length - 1]!;
  parts.push(
    `<g class="start"><circle cx="${fpx(first.x)}" cy="${fpy(first.y)}" r="7" fill="${COLORS.start}" stroke="#ffffff" stroke-width="2"/><text x="${(px(first.x) + 11).toFixed(1)}" y="${(py(first.y) - 9).toFixed(1)}" font-family="system-ui, sans-serif" font-size="12" font-weight="600" fill="${COLORS.start}">起</text><title>start</title></g>`,
  );
  parts.push(
    `<g class="end"><rect x="${(px(last.x) - 6).toFixed(1)}" y="${(py(last.y) - 6).toFixed(1)}" width="12" height="12" fill="${COLORS.end}" stroke="#ffffff" stroke-width="2"/><text x="${(px(last.x) + 11).toFixed(1)}" y="${(py(last.y) + 16).toFixed(1)}" font-family="system-ui, sans-serif" font-size="12" font-weight="600" fill="${COLORS.end}">终</text><title>end</title></g>`,
  );

  // 标记
  parts.push('<g class="markers">');
  for (const m of markers) {
    const x = px(m.p.x);
    const y = py(m.p.y);
    const color = COLORS[m.kind];
    const title = escapeXml(`${MARKER_NAMES[m.kind]} ${m.label}`);
    switch (m.kind) {
      case 'collision':
      case 'fail':
        // 失败帧画红圈，碰撞画叉
        parts.push(
          m.kind === 'fail'
            ? `<g class="marker marker-fail"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10" fill="none" stroke="${color}" stroke-width="3"/><title>${title}</title></g>`
            : `<g class="marker marker-collision"><path d="M${(x - 6).toFixed(1)} ${(y - 6).toFixed(1)} L${(x + 6).toFixed(1)} ${(y + 6).toFixed(1)} M${(x - 6).toFixed(1)} ${(y + 6).toFixed(1)} L${(x + 6).toFixed(1)} ${(y - 6).toFixed(1)}" stroke="${color}" stroke-width="3" stroke-linecap="round"/><title>${title}</title></g>`,
        );
        break;
      case 'slide':
        parts.push(`<g class="marker marker-slide"><path d="M${x.toFixed(1)} ${(y - 7).toFixed(1)} L${(x + 7).toFixed(1)} ${(y + 6).toFixed(1)} L${(x - 7).toFixed(1)} ${(y + 6).toFixed(1)} Z" fill="${color}" stroke="#ffffff" stroke-width="1.5"/><title>${title}</title></g>`);
        break;
      case 'contact':
        parts.push(`<g class="marker marker-contact"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="${color}" stroke="#ffffff" stroke-width="1.5"/><title>${title}</title></g>`);
        break;
      case 'dropped':
        parts.push(`<g class="marker marker-dropped"><rect x="${(x - 5).toFixed(1)}" y="${(y - 5).toFixed(1)}" width="10" height="10" fill="${color}" stroke="#ffffff" stroke-width="1.5"/><title>${title}</title></g>`);
        break;
      case 'key':
        parts.push(`<g class="marker marker-key"><rect x="${(x - 5).toFixed(1)}" y="${(y - 5).toFixed(1)}" width="10" height="10" transform="rotate(45 ${x.toFixed(1)} ${y.toFixed(1)})" fill="${color}" stroke="#ffffff" stroke-width="1.5"/><title>${title}</title></g>`);
        break;
      default:
        parts.push(`<g class="marker marker-event"><path d="M${x.toFixed(1)} ${(y - 7).toFixed(1)} L${(x + 6).toFixed(1)} ${y.toFixed(1)} L${x.toFixed(1)} ${(y + 7).toFixed(1)} L${(x - 6).toFixed(1)} ${y.toFixed(1)} Z" fill="${color}" stroke="#ffffff" stroke-width="1.5"/><title>${title}</title></g>`);
    }
  }
  parts.push('</g>');

  // 标尺：一段 step 长的尺 + 数值，世界坐标下 1 格多长一眼可见
  const rulerY = height - 24;
  const rulerX0 = margin.left;
  const rulerX1 = margin.left + step * scale;
  parts.push(
    `<g class="ruler"><line x1="${rulerX0.toFixed(1)}" y1="${rulerY}" x2="${rulerX1.toFixed(1)}" y2="${rulerY}" stroke="#0f172a" stroke-width="2"/><line x1="${rulerX0.toFixed(1)}" y1="${rulerY - 6}" x2="${rulerX0.toFixed(1)}" y2="${rulerY + 6}" stroke="#0f172a" stroke-width="2"/><line x1="${rulerX1.toFixed(1)}" y1="${rulerY - 6}" x2="${rulerX1.toFixed(1)}" y2="${rulerY + 6}" stroke="#0f172a" stroke-width="2"/><text x="${(rulerX1 + 10).toFixed(1)}" y="${rulerY + 4}" font-family="system-ui, sans-serif" font-size="12" fill="#0f172a">标尺 ${escapeXml(stepLabel)} ${escapeXml(space)}（${(step * scale).toFixed(0)} px）</text></g>`,
  );

  // 图例
  const legend = [
    `<line x1="0" y1="0" x2="28" y2="0" stroke="${COLORS.event}" stroke-width="2" stroke-dasharray="8 5"/>`,
    `<line x1="0" y1="0" x2="28" y2="0" stroke="#0f172a" stroke-width="2.4"/>`,
    `<circle cx="14" cy="0" r="6" fill="${COLORS.start}"/>`,
    `<rect x="8" y="-6" width="12" height="12" fill="${COLORS.end}"/>`,
  ];
  const legendLabels = ['planned（计划）', 'actual（实际）', '起点', '终点'];
  const kinds = (Object.keys(MARKER_NAMES) as Array<TrajectoryMarkerKind | 'start' | 'end'>).filter((k) => k !== 'start' && k !== 'end' && markers.some((m) => m.kind === k));
  for (const k of kinds) {
    legend.push(`<rect x="8" y="-5" width="12" height="10" fill="${COLORS[k]}"/>`);
    legendLabels.push(MARKER_NAMES[k]);
  }
  const legendX = width - margin.right - 270;
  const legendY = margin.top + 14;
  parts.push(`<g class="legend"><rect x="${legendX}" y="${legendY - 12}" width="262" height="${legend.length * 18 + 12}" fill="#ffffff" fill-opacity="0.92" stroke="#cbd5e1"/>`);
  legend.forEach((item, i) => {
    parts.push(`<g transform="translate(${legendX + 12} ${legendY + i * 18 + 4})">${item}</g>`);
    parts.push(`<text x="${legendX + 48}" y="${legendY + i * 18 + 8}" font-family="system-ui, sans-serif" font-size="12" fill="#0f172a">${escapeXml(legendLabels[i]!)}</text>`);
  });
  parts.push('</g>');
  parts.push('</svg>');
  return { svg: parts.join('\n'), width, height, space, actualPoints: actual.length, plannedPoints: planned.length, markers: markers.length };
}
