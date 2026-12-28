import type { CDPSession, Page } from '@playwright/test';

type Counters = Record<string, number>;
const metricValues = async (session: CDPSession): Promise<Counters> =>
  Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));

interface TimeRange { start: number; end: number }
interface TraceEvent {
  pid: number;
  tid: number;
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  args?: {
    name?: string;
    beginData?: { dirtyObjects?: number; totalObjects?: number };
    endData?: { layoutRoots?: { nodeId: number }[] };
  };
}

interface TraceSpan {
  stage: string;
  start: number;
  dirty?: number;
  total?: number;
  roots?: number[];
}

const layoutRoots = (e: TraceEvent) => e.args?.endData?.layoutRoots?.map(r => r.nodeId).filter(id => id > 0);
const span = (e: TraceEvent): TraceSpan => e.name === 'Layout'
  ? { start: e.ts, stage: e.name, dirty: e.args?.beginData?.dirtyObjects, total: e.args?.beginData?.totalObjects, roots: layoutRoots(e) }
  : { start: e.ts, stage: e.name };

/** Counts only, read after the trace is stopped. Do not collect text, ids or markup. */
async function townTreeCounts(page: Page) {
  return page.locator('[data-town-stage]').evaluate(stage => {
    const count = (el: Element | null) => el ? el.querySelectorAll('*').length + 1 : 0;
    const label = (el: Element) => [el.localName, el.getAttribute('data-layer'), el.getAttribute('data-buffered-layer'),
      ...el.classList].filter(v => !!v && /^[\w-]{1,48}$/.test(v)).join('.');
    const total = document.querySelectorAll('*').length;
    const inStage = count(stage);
    return {
      total, inStage, outsideStage: total - inStage,
      svgCount: document.querySelectorAll('svg').length,
      world: count(stage.querySelector('svg.town-2d-svg')), hud: count(document.querySelector('.top-hud')),
      navigation: count(stage.querySelector('.scene-zone-nav')),
      stageChildren: [...stage.children].map(el => ({ label: label(el), elements: count(el) })),
    };
  });
}

async function describeLayoutRoot(session: CDPSession, backendNodeId: number) {
  try {
    const { node } = await session.send('DOM.describeNode', { backendNodeId, depth: 0 });
    const label = [/^[a-z0-9#-]+$/i.test(node.nodeName) ? node.nodeName.toLowerCase() : 'unknown'];
    const attrs = node.attributes ?? [];
    for (let i = 0; i < attrs.length; i += 2) {
      if (attrs[i] !== 'class' && attrs[i] !== 'data-layer') continue;
      label.push(...attrs[i + 1].split(/\s+/).filter(s => /^[a-z][\w-]{0,47}$/i.test(s)));
    }
    return label.join('.');
  } catch {
    return 'detached';
  }
}

const stages = new Set([
  'Layout', 'UpdateLayoutTree', 'PrePaint', 'Paint', 'Layerize', 'Commit', 'RasterTask',
  'CompositeLayers', 'UpdateLayerTree', 'FireAnimationFrame', 'DrawFrame',
]);
interface StageCost { count: number; ms: number }
type Costs = Record<string, StageCost>;

/** Same monotonic timebase as Performance.Timestamp (seconds vs microseconds).
 * Inclusive stage times can overlap on the main thread and across raster workers.
 * Retain only stage names and timings, never trace arguments, URLs or screenshots. */
async function traceTimeline(session: CDPSession) {
  const events: (TraceSpan & { thread: string; end: number })[] = [];
  const stacks = new Map<string, TraceSpan[]>();
  const names = new Map<string, string>();
  session.on('Tracing.dataCollected', packet => {
    for (const e of packet.value as unknown as TraceEvent[]) {
      const thread = e.pid + '/' + e.tid;
      if (e.ph === 'M' && e.name === 'thread_name' && e.args?.name) {
        names.set(thread, e.args.name);
      } else if (e.ph === 'B') {
        let stack = stacks.get(thread);
        if (!stack) stacks.set(thread, stack = []);
        stack.push(span(e));
      } else if (e.ph === 'E') {
        const start = stacks.get(thread)?.pop();
        if (start?.stage === 'Layout') start.roots ??= layoutRoots(e);
        if (start) events.push({ thread, ...start, end: e.ts });
      } else if (e.ph === 'X' || (stages.has(e.name) && (e.ph === 'I' || e.ph === 'i'))) {
        events.push({ thread, ...span(e), end: e.ts + (e.dur ?? 0) });
      }
    }
  });
  await session.send('Tracing.start', {
    categories: '-*,devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame',
    transferMode: 'ReportEvents',
  });
  return async (ranges: TimeRange[]) => {
    const complete = new Promise<boolean>(resolve => session.once('Tracing.tracingComplete', e => resolve(e.dataLossOccurred)));
    await session.send('Tracing.end');
    const dataLoss = await complete;
    const totals: Costs = Object.fromEntries([...stages].map(name => [name, { count: 0, ms: 0 }]));
    const threads: Record<string, { name?: string; stages: Costs }> = {};
    const main = new Map<string, StageCost>();
    const dirty: number[] = [], total: number[] = [];
    const roots = new Map<number, number>();
    for (const event of events) {
      let micros = 0, included = false;
      for (const r of ranges) {
        if (event.start >= r.end || event.end < r.start) continue;
        included = true;
        micros += Math.max(0, Math.min(r.end, event.end) - Math.max(r.start, event.start));
      }
      if (!included) continue;
      if (event.stage === 'Layout' && names.get(event.thread) === 'CrRendererMain') {
        if (event.dirty !== undefined) dirty.push(event.dirty);
        if (event.total !== undefined) total.push(event.total);
        for (const id of event.roots ?? []) roots.set(id, (roots.get(id) ?? 0) + 1);
      }
      // DevTools event names only. Exclude dynamically labelled events, filenames and URLs.
      if (names.get(event.thread) === 'CrRendererMain' && micros > 0 && /^[A-Za-z][\w.:() -]{0,83}$/.test(event.stage)) {
        const stage = main.get(event.stage) ?? { count: 0, ms: 0 };
        stage.count++;
        stage.ms += micros / 1000;
        main.set(event.stage, stage);
      }
      if (!stages.has(event.stage)) continue;
      const thread: { name?: string; stages: Costs } = threads[event.thread] ??= { name: names.get(event.thread), stages: {} };
      for (const costs of [totals, thread.stages]) {
        const stage = costs[event.stage] ??= { count: 0, ms: 0 };
        stage.count++;
        stage.ms += micros / 1000;
      }
    }
    for (const costs of [totals, ...Object.values(threads).map(t => t.stages)]) {
      for (const stage of Object.values(costs)) stage.ms = Number(stage.ms.toFixed(3));
    }
    const rendererMainTop = [...main].sort((a, b) => b[1].ms - a[1].ms).slice(0, 10)
      .map(([name, cost]) => ({ name, count: cost.count, ms: Number(cost.ms.toFixed(3)) }));
    const describe = (values: number[]) => values.length ? {
      count: values.length, avg: Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(2)),
      max: Math.max(...values),
    } : null;
    const layout = { dirtyObjects: describe(dirty), totalObjects: describe(total), rootCount: roots.size,
      topRoots: await Promise.all([...roots].sort((a, b) => b[1] - a[1]).slice(0, 10).map(async ([id, count]) =>
        ({ label: await describeLayoutRoot(session, id), count }))) };
    return { dataLoss, totals, threads, rendererMainTop, layout };
  };
}

// Each swipe reuses the same page. Arm once and read after the complete set of
// strokes, never during a frame sample or a time-sensitive passenger journey.
const layerRequests = new WeakSet<Page>();
interface LayerDimensions { drawsContent: boolean; width: number; height: number }

async function sampleLayerTree(session: CDPSession) {
  let finish!: (layers: LayerDimensions[] | null) => void;
  const first = new Promise<LayerDimensions[] | null>(resolve => { finish = resolve; });
  const change = ({ layers }: { layers?: LayerDimensions[] }) => {
    finish((layers ?? []).map(({ drawsContent, width, height }) => ({ drawsContent, width, height })));
  };
  const timeout = setTimeout(() => finish(null), 1500);
  session.once('LayerTree.layerTreeDidChange', change);
  try {
    await session.send('LayerTree.enable', {}, { timeout: 1500 });
    const layers = await first;
    if (!layers) return { status: 'timeout' };
    const area = ({ width, height }: LayerDimensions) => width * height;
    const painted = layers.filter(layer => layer.drawsContent);
    return {
      status: layers.length ? 'ok' : 'unavailable', count: layers.length, drawing: painted.length,
      maxAreaPx: Math.max(0, ...layers.map(area)), maxDrawingAreaPx: Math.max(0, ...painted.map(area)),
      largest: layers.sort((a, b) => area(b) - area(a)).slice(0, 12),
    };
  } catch {
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timeout);
    session.off('LayerTree.layerTreeDidChange', change);
    await session.send('LayerTree.disable', {}, { timeout: 500 }).catch(() => {});
  }
}

/** One session per measured journey. Read deltas only while the touch moves or the bus is being followed. */
export async function townDiagnostics(page: Page) {
  const session = await page.context().newCDPSession(page);
  const ranges: TimeRange[] = [];
  const totals: Counters = {};
  let before: Counters;
  let finishTrace: Awaited<ReturnType<typeof traceTimeline>> | undefined;
  try {
    await session.send('Performance.enable', { timeDomain: 'timeTicks' });
    if (process.env.PLAN48_CDP_TRACE === '1') finishTrace = await traceTimeline(session);
  } catch (error) {
    await session.detach();
    throw error;
  }
  return {
    async begin() {
      before = await metricValues(session);
    },
    async end() {
      const after = await metricValues(session);
      ranges.push({ start: before.Timestamp * 1e6, end: after.Timestamp * 1e6 });
      for (const name of ['LayoutCount', 'RecalcStyleCount', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration',
        'TaskDuration', 'TaskOtherDuration', 'ThreadTime']) {
        if (!(name in before && name in after)) continue;
        const count = name.endsWith('Count');
        const key = count ? name : name + 'Ms';
        totals[key] = (totals[key] ?? 0) + (after[name] - before[name]) * (count ? 1 : 1000);
      }
    },
    async finish() {
      try {
        return { metrics: totals, activeMs: ranges.reduce((sum, r) => sum + (r.end - r.start) / 1000, 0),
          traced: !!finishTrace, timeline: await finishTrace?.(ranges), dom: finishTrace ? await townTreeCounts(page) : undefined,
          layerTree: layerRequests.delete(page) ? await sampleLayerTree(session) : undefined };
      } finally {
        await session.detach();
      }
    },
  };
}

export async function townGraphics(page: Page) {
  const browser = page.context().browser();
  if (browser?.browserType().name() !== 'chromium') return null;
  const session = await browser.newBrowserCDPSession().catch(() => null);
  if (!session) return null;
  try {
    const info = await session.send('SystemInfo.getInfo');
    const features = info.gpu.featureStatus;
    return { rasterization: features?.rasterization, gpu_compositing: features?.gpu_compositing,
      glRenderer: info.gpu.auxAttributes?.glRenderer };
  } catch {
    return null;
  } finally {
    await session.detach();
  }
}

/** Geometry reads can force a layout. Call only outside the measured intervals.
 * A translated SVG's box moves, so the independent reference is the fixed stage. */
export async function checkTownCamera(page: Page, road: { x: number; y: number }, settled = false) {
  return page.evaluate(({ road, settled }) => {
    const stage = document.querySelector<HTMLElement>('[data-town-stage]')!;
    const world = stage.querySelector<SVGSVGElement>('svg.town-2d-svg')!;
    const ground = world.querySelector<SVGGElement>(':scope > [data-layer="environment"]');
    const ctm = world.getScreenCTM();
    const groundCtm = ground?.getScreenCTM();
    if (!ctm || !groundCtm || !ground?.querySelector('[data-town-ground]') || getComputedStyle(ground).pointerEvents !== 'none') {
      throw new Error('地面与可交互主图必须保持挂载、投影一致，地面不能遮住触控');
    }
    const box = stage.getBoundingClientRect();
    const camera = world.getAttribute('data-camera-rect')!;
    const [x, y, width, height] = camera.split(/\s+/).map(Number);
    const scale = Math.min(box.width / width, box.height / height);
    const projectedError = (wx: number, wy: number, matrix: DOMMatrix) => {
      const a = new DOMPoint(wx, wy).matrixTransform(matrix);
      return Math.hypot(a.x - box.left - box.width / 2 - (wx - x - width / 2) * scale,
        a.y - box.top - box.height / 2 - (wy - y - height / 2) * scale);
    };
    const errorPx = Math.max(projectedError(x, y, ctm), projectedError(x + width, y + height, ctm),
      projectedError(road.x, road.y, ctm), projectedError(road.x, road.y, groundCtm));
    const css = getComputedStyle(world);
    const shift = css.transform === 'none' ? new DOMMatrix() : new DOMMatrix(css.transform);
    const paint = world.getBoundingClientRect();
    const inset = /^inset\((-?[\d.]+)(%|px)\)/.exec(css.clipPath);
    const reserve = (overflow: string, size: number) => overflow !== 'visible' ? 0 : css.clipPath === 'none'
      ? Infinity : inset ? -Number(inset[1]) * (inset[2] === '%' ? size / 100 : 1) : 0;
    const edgeX = reserve(css.overflowX, paint.width) + Math.min(box.left - paint.left, paint.right - box.right);
    const edgeY = reserve(css.overflowY, paint.height) + Math.min(box.top - paint.top, paint.bottom - box.bottom);
    const clips = Math.min(edgeX, edgeY) < -.5;
    const base = world.getAttribute('viewBox');
    const weather = stage.querySelector(':scope > .weather-layer')!.getAttribute('viewBox')!.split(/\s+/).map(Number);
    const skyDelta = Math.max(...[x, y, width, height].map((v, i) => Math.abs(v - weather[i])));
    if (!(errorPx < .5 && skyDelta < .15) || clips || (settled && (base !== camera || !shift.isIdentity))) {
      throw new Error(`镜头与舞台投影不一致，偏差 ${errorPx}px，裁边 ${clips}，天气 ${skyDelta}，视口 ${camera}，基准 ${base}，变换 ${css.transform}`);
    }
    return { errorPx, skyDelta, x, y, shiftX: shift.e, shiftY: shift.f, marginPx: Math.min(edgeX, edgeY), settled };
  }, { road: { x: road.x, y: road.y }, settled });
}

interface RideMeasurement {
  timestamps: number[];
  handle: number;
  movingFrames: number;
  cameraChanges: number;
  projectionChanges: number;
  staleFrames: number;
  weatherChanges: number;
  enabled: boolean;
  firstCamera: string;
  idle?: { observer: MutationObserver; domMutations: number; cameraWrites: number };
}

/** Test-only timing. No CPU or GPU overrides. Include long frames, loading and genuine stops. */
export async function startTownFrames(page: Page, phase: 'walk' | 'idle' | 'cabin' | 'outside' | 'pan', busId?: string) {
  if (phase === 'pan' && process.env.TOWN_LAYER_SAMPLE === '1' && !process.env.TOWN_PAN_ISOLATE) layerRequests.add(page);
  await page.evaluate(({ id, idle, pan }) => {
    const api = pan ? undefined : window.__xiaowangRenderDebug;
    const row: RideMeasurement = { timestamps: [], firstCamera: '', handle: 0, movingFrames: 0, cameraChanges: 0, projectionChanges: 0, staleFrames: 0, weatherChanges: 0, enabled: !!api?.isEnabled() };
    (window as Window & { __rideSample?: RideMeasurement }).__rideSample = row;
    if (!row.enabled) api?.enable();
    api?.reset('town');
    const town = document.querySelector<SVGSVGElement>('svg.town-2d-svg')!;
    const sky = document.querySelector('.town-2d-stage .weather-layer')!;
    const node = town.querySelector(id ? `.town-bus[data-bus-id="${id}"]` : '[data-town-player]')!;
    const coordinate = () => id ? node.getAttribute('data-bus-x') + '/' + node.getAttribute('data-bus-y') : node.getAttribute('transform');
    const camera = () => town.getAttribute('data-camera-rect')!;
    let shift = town.style.transform, base = town.getAttribute('viewBox');
    row.firstCamera = camera();
    let last = pan ? row.firstCamera : coordinate();
    let cam = row.firstCamera, weather = sky.getAttribute('viewBox');
    if (idle) {
      // Count every document mutation record, including writes of an unchanged viewport.
      const observer = new MutationObserver(records => {
        row.idle!.domMutations += records.length;
        for (const record of records) {
          if (record.target === town && (record.attributeName === 'viewBox' || record.attributeName === 'data-camera-rect')) row.idle!.cameraWrites++;
        }
      });
      row.idle = { observer, domMutations: 0, cameraWrites: 0 };
      observer.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
    }
    const frame = (t: number) => {
      const nextCam = camera(), nextWeather = sky.getAttribute('viewBox');
      const current = pan ? nextCam : coordinate();
      const nextShift = town.style.transform, nextBase = town.getAttribute('viewBox');
      if (shift !== nextShift || base !== nextBase) row.projectionChanges++;
      else if (cam !== nextCam) row.staleFrames++;
      if (cam !== nextCam) row.cameraChanges++;
      shift = nextShift;
      base = nextBase;
      if (weather !== nextWeather) row.weatherChanges++;
      cam = nextCam;
      weather = nextWeather;
      if (row.timestamps.length && current !== last) row.movingFrames++;
      last = current;
      row.timestamps.push(t);
      row.handle = requestAnimationFrame(frame);
    };
    row.handle = requestAnimationFrame(frame);
  }, { id: busId, idle: phase === 'idle', pan: phase === 'pan' });
}

export async function stopTownFrames(page: Page, pan = false) {
  return page.evaluate(isPan => {
    const row = (window as Window & { __rideSample?: RideMeasurement }).__rideSample!;
    cancelAnimationFrame(row.handle);
    row.idle?.observer.disconnect();
    delete (window as Window & { __rideSample?: RideMeasurement }).__rideSample;
    const api = isPan ? undefined : window.__xiaowangRenderDebug;
    const snap = api?.snapshot('town');
    if (!row.enabled) api?.disable();
    const town = snap?.scenes.find(s => s.sceneId === 'town');
    const t = row.timestamps, dt = t.slice(1).map((v, i) => v - t[i]).sort((a, b) => a - b);
    const elapsedMs = t[t.length - 1] - t[0];
    const start = row.firstCamera.split(/\s+/).map(Number);
    const end = document.querySelector('svg.town-2d-svg')!.getAttribute('data-camera-rect')!.split(/\s+/).map(Number);
    return {
      elapsedMs, frames: dt.length, movingFrames: row.movingFrames, fps: 1000 * dt.length / elapsedMs,
      busCount: document.querySelectorAll('.town-bus').length,
      intervals: isPan ? dt : undefined, dx: end[0] - start[0], dy: end[1] - start[1],
      cameraChanges: row.cameraChanges, projectionChanges: row.projectionChanges, staleFrames: row.staleFrames,
      weatherChanges: row.weatherChanges,
      domMutations: row.idle?.domMutations, cameraWrites: row.idle?.cameraWrites,
      frameMs: { p50: dt[Math.ceil(dt.length * .5) - 1], p95: dt[Math.ceil(dt.length * .95) - 1] },
      scriptMs: town?.scriptDurationMs, flushMs: town?.flushDurationMs, runtimeFrameMs: town?.rawFrameIntervalMs,
      runtimeFps: town?.avgFps, writes: town?.attrWriteCount, dirtyEntities: town?.dirtyEntityFlushCount,
      worldRaf: snap?.activeWorldRafCount, size: [innerWidth, innerHeight], dpr: devicePixelRatio,
    };
  }, pan);
}
