import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { BOUTIQUE_ANCHORS } from '../../../src/core/scene/boutique/boutiqueMap';
import { MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { TOWN_ACTIVITY_ANCHORS } from '../../../src/core/scene/town/townProps';
import type { CaseDef, ClipData, ClipFrameTiming, FrameSample, RunContext, ScenarioAdapter } from '../core/types.js';
import { PLAN74_ACTION_IDS, PLAN74_ACTIONS_ADAPTER, type Plan74ActionId } from '../scenarios/doc74Actions.js';
import { expect, goHomeZone, tapWhenClear } from '../../e2e/helpers';
import { openScene, whenSettled } from '../../e2e/domains/fixture';
import { frameForecourt, leaveHome } from '../../e2e/domains/portals';
import { walkToMagicStreetStop, walkTownTo, waitPlayerStill } from '../../e2e/domains/townWalk';
import {
  borrowRestockTrolley, dismissRouteSticker, expectMarketStations, focusMarketSku, focusMarketStation,
  panMarketTo, tapMarketGround, tapMarketStation,
} from '../../e2e/domains/shopping';
import { viewFashionArea } from '../../e2e/boutique/fixture';
import { visitFashionHouse } from '../../e2e/boutique/visit';

interface Pt {
  x: number;
  y: number;
}

interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PrepState {
  skuId?: string;
  beforeStock?: number;
  busId?: string;
  startPos?: Pt;
  walkTarget?: Pt;
  runTarget?: Pt;
  ptA?: Pt;
  ptB?: Pt;
  approach?: Pt;
  afterPt?: Pt;
  menuSeen?: boolean;
  runTapDone?: boolean;
  seatWalkDone?: boolean;
  seatTapDone?: boolean;
  closeTapDone?: boolean;
  placeTapDone?: boolean;
  turnTapBDone?: boolean;
  prevX?: number;
  prevY?: number;
  maxShift?: number;
  movedMax?: number;
}

interface DomState {
  playerClass: string;
  hasWaveClass: boolean;
  facing: string | null;
  px: number;
  py: number;
  isWalking: boolean;
  isJogging: boolean;
  stepDist: number;
  seatKind: string | null;
  umbrellaOpen: boolean;
  umbrellaFolded: boolean;
  headShift: number;
  stockNow: number;
  boxCount: number;
  placeBtn: boolean;
  fittingStep: string | null;
  fittingLight: string | null;
  doorOpenPct: number;
  leafTransform: string;
  seated: string;
  rideState: string | null;
  rideStates: string[];
  busStop: string;
  busDoor: string;
  cabinCount: number;
  streetPlayerVisible: boolean;
}

async function pauseClockNow(page: Page): Promise<void> {
  // Playwright Clock API 用 pauseAt 暂停；宿主 setTimeout 不依赖页面时钟，确保页面走到 pauseAt 后再开始采样。
  const pauseAt = await page.evaluate(() => Date.now() + 30);
  await page.clock.pauseAt(pauseAt);
  await new Promise((resolve) => setTimeout(resolve, 90));
}

async function elementBox(page: Page, selector: string): Promise<BoxRect | null> {
  return page.evaluate((sel) => {
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const r = (el as Element).getBoundingClientRect();
      const st = getComputedStyle(el);
      if (r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden') {
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
    }
    return null;
  }, selector);
}

async function tapBoxCenter(page: Page, box: BoxRect): Promise<void> {
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

/** Short-RAF-pumped poll purely for opening menus under a paused clock; returns true once tapped. */
async function tapSelectorWhenPresent(page: Page, selector: string, maxMs = 6000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const box = await elementBox(page, selector);
    if (box) {
      await tapBoxCenter(page, box);
      return true;
    }
    await page.clock.runFor(40);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return false;
}

async function tapButtonMatchingText(page: Page, patternSource: string, flags: string, maxMs = 6000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  const re = new RegExp(patternSource, flags);
  while (Date.now() < deadline) {
    const box = await page.evaluate(({ src, fl }) => {
      const r = new RegExp(src, fl);
      for (const el of Array.from(document.querySelectorAll('button,[role="button"]'))) {
        const b = el.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) continue;
        if (r.test(el.textContent ?? '')) return { x: b.x, y: b.y, width: b.width, height: b.height };
      }
      return null;
    }, { src: patternSource, fl: flags });
    if (box && re) {
      await tapBoxCenter(page, box);
      return true;
    }
    await page.clock.runFor(40);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return false;
}

async function worldToClient(page: Page, svgSelector: string, x: number, y: number): Promise<Pt | null> {
  return page.evaluate(({ sel, wx, wy }) => {
    const svg = document.querySelector<SVGSVGElement>(sel);
    const ctm = svg?.getScreenCTM();
    if (!svg || !ctm) return null;
    const p = svg.createSVGPoint();
    p.x = wx;
    p.y = wy;
    const s = p.matrixTransform(ctm);
    return { x: s.x, y: s.y };
  }, { sel: svgSelector, wx: x, wy: y });
}

async function townPlayerWorld(page: Page): Promise<Pt> {
  const p = await page.evaluate(() => {
    const el = document.querySelector('[data-town-player="true"]');
    const m = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(el?.getAttribute('transform') ?? '');
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  });
  if (!p) throw new Error('town player transform missing');
  return p;
}

async function marketPlayerWorld(page: Page): Promise<Pt> {
  return page.locator('.market-player').first().evaluate((node) => {
    const svgNode = node as SVGGElement;
    const m = svgNode.transform?.baseVal?.length ? svgNode.transform.baseVal.getItem(0).matrix : null;
    if (m) return { x: m.e, y: m.f };
    const tf = svgNode.getAttribute('transform') ?? '';
    const r = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(tf);
    return r ? { x: Number(r[1]), y: Number(r[2]) } : { x: 0, y: 0 };
  });
}

/** Pick a world point near (wx, wy) whose screen pixel is clean, clickable town ground (same exclusion set as townWalk.isGround). */
async function cleanTownGroundNear(page: Page, wx: number, wy: number, radius = 45): Promise<Pt | null> {
  return page.evaluate(({ x0, y0, rad }) => {
    const svg = document.querySelector<SVGSVGElement>('.town-2d-svg');
    const ctm = svg?.getScreenCTM();
    if (!svg || !ctm) return null;
    const inv = ctm.inverse();
    const excl = '[data-town-building], [data-npc-id], .is-interactive, .town-2d-star, .town-animal, .town-bus, [data-prop]';
    const offsets: [number, number][] = [[0, 0]];
    for (const r of [15, 25, 35, rad]) {
      for (let a = 0; a < 8; a += 1) {
        const ang = (a * Math.PI) / 4;
        offsets.push([Math.cos(ang) * r, Math.sin(ang) * r]);
      }
    }
    for (const [dx, dy] of offsets) {
      const ox = x0 + dx, oy = y0 + dy;
      const s = new DOMPoint(ox, oy).matrixTransform(ctm);
      if (s.x < 60 || s.y < 120 || s.x > window.innerWidth - 60 || s.y > window.innerHeight - 60) continue;
      const hit = document.elementFromPoint(s.x, s.y);
      if (!hit || !hit.closest('.town-2d-svg') || hit.closest(excl)) continue;
      const local = s.matrixTransform(inv);
      return { x: local.x, y: local.y };
    }
    return null;
  }, { x0: wx, y0: wy, rad: radius });
}

/** Clean point on a SKU or prop rect, computed synchronously from real elementFromPoint (no RAF wait). */
async function cleanSelectorPoint(page: Page, selector: string): Promise<Pt | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    for (const fx of [0.5, 0.35, 0.65, 0.2, 0.8]) {
      for (const fy of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const x = r.x + r.width * fx, y = r.y + r.height * fy;
        const top = document.elementFromPoint(x, y);
        if (top && (el.contains(top) || top === el || top.closest(sel) === el || top.closest(sel)?.isSameNode(el))) {
          return { x, y };
        }
      }
    }
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
}

export class Plan74SceneAdapter implements ScenarioAdapter {
  readonly id = PLAN74_ACTIONS_ADAPTER;
  readonly version = '1.0.0';
  readonly mode = 'scene' as const;
  readonly capabilities = {
    supportedKinds: ['human'],
    supportedActions: [...PLAN74_ACTION_IDS],
    supportedFacings: ['up', 'down', 'left', 'right'],
    supportedTimelines: ['transition'],
    probes: ['state'],
  } as const;

  private ctx!: RunContext;
  private caseDef?: CaseDef;
  private action: Plan74ActionId = 'wave';
  private prep: PrepState = {};
  private readonly keyFrames = new Set<number>([0]);
  private cursor = 0;
  private expected: readonly string[] = [];

  constructor(
    private readonly page: Page,
    private readonly baseURL?: string,
  ) {}

  async setup(testCase: CaseDef, _signal: AbortSignal, ctx?: RunContext): Promise<void> {
    if (!ctx?.capture) throw new Error('Plan74 capture sink is required');
    this.ctx = ctx;
    this.caseDef = testCase;
    this.action = testCase.actionId as Plan74ActionId;
    this.expected = (testCase.parameters.expectedEvents as readonly string[]) ?? [];
    this.cursor = 0;
    this.keyFrames.clear();
    this.keyFrames.add(0);
    this.prep = {};

    // Record both real-time encoded clips first (isolated contexts, MediaRecorder — no ffmpeg / recordVideo dependency).
    if (ctx) await this.recordClips(testCase, ctx);

    // Pre-stage on main page in native wall time FIRST (walkers / NPC schedules / RAF run naturally under real clock),
    // then install & pause page clock right before action start for deterministic continuous sampling.
    this.prep = await this.prepareBase(this.page, this.action);
    await this.page.clock.install();
    await pauseClockNow(this.page);
  }

  async start(_actionId: string): Promise<void> {
    await this.doStart(this.page, this.action, this.prep);
  }

  async step(dtMs: number): Promise<void> {
    // runner advances ctx.clock before calling step, so ctx.clock.tMs is the current simulated time.
    const simMs = this.ctx.clock.tMs;
    await this.doMidStep(this.page, this.action, this.prep, simMs);
    await this.page.clock.runFor(dtMs);
  }

  async observe(): Promise<FrameSample> {
    const { clock, capture } = this.ctx;
    const prev = this.prep.prevX !== undefined && this.prep.prevY !== undefined
      ? { x: this.prep.prevX, y: this.prep.prevY }
      : undefined;
    const raw = await pageEvaluateDom(this.page, this.prep.skuId, this.prep.busId);
    const s: DomState = {
      ...raw,
      px: raw.px || 0,
      py: raw.py || 0,
      stepDist: prev ? Math.hypot(raw.px - prev.x, raw.py - prev.y) : 0,
    };
    this.prep.prevX = s.px;
    this.prep.prevY = s.py;
    if (s.px || s.py) {
      const sx = this.prep.startPos?.x ?? s.px;
      const sy = this.prep.startPos?.y ?? s.py;
      if (this.prep.startPos === undefined && (s.px || s.py)) this.prep.startPos = { x: s.px, y: s.py };
      this.prep.movedMax = Math.max(this.prep.movedMax ?? 0, Math.hypot(s.px - sx, s.py - sy));
    }
    this.prep.maxShift = Math.max(this.prep.maxShift ?? 0, s.headShift);

    // Ordered cursor over expectedEvents: emits each expected event at most once and strictly in order.
    const events: string[] = [];
    while (this.cursor < this.expected.length && this.milestoneMet(this.action, this.expected[this.cursor], s, this.prep)) {
      const ev = this.expected[this.cursor]!;
      events.push(ev);
      this.cursor += 1;
    }
    if (events.length) this.keyFrames.add(clock.tick);

    const vp = this.page.viewportSize() ?? { width: 1180, height: 820 };
    const png = await this.page.screenshot({ scale: 'device', timeout: scaledTimeout('UI_READY') });
    const frameNum = clock.tick;
    const saved = capture!.saveFrame({ frame: frameNum, tMs: clock.tMs, png, width: vp.width, height: vp.height });
    return {
      frame: frameNum,
      tMs: clock.tMs,
      events,
      anchors: [],
      artifactId: saved.id,
      state: {
        actionId: this.action,
        phaseCursor: this.cursor,
        expectedCount: this.expected.length,
        moving: s.isWalking,
        jogging: s.isJogging,
        facing: s.facing,
        pos: { x: Number(s.px.toFixed(2)), y: Number(s.py.toFixed(2)) },
        stepDist: Number(s.stepDist.toFixed(3)),
        speedU: Number((s.stepDist / ((Number(this.caseDef?.parameters.stepDtMs) || 33.33) / 1000)).toFixed(1)),
        headShiftPx: Number(s.headShift.toFixed(2)),
        umbrellaOpen: s.umbrellaOpen,
        umbrellaFolded: s.umbrellaFolded,
        seatedKind: s.seatKind,
        stockNow: s.stockNow,
        boxCount: s.boxCount,
        fittingStep: s.fittingStep,
        fittingLight: s.fittingLight,
        doorOpenPct: s.doorOpenPct,
        leafTransform: s.leafTransform,
        transitSeated: s.seated,
        rideState: s.rideState,
        rideStates: s.rideStates.slice(-6),
        busStop: s.busStop,
        busDoor: s.busDoor,
        streetPlayerVisible: s.streetPlayerVisible,
        keyFrames: [...this.keyFrames].sort((a, b) => a - b),
      },
    };
  }

  async reset(): Promise<void> {
    await this.page.clock.resume();
  }

  async dispose(): Promise<void> {
    try {
      await this.page.clock.resume();
    } catch {
      // clock already uninstalled / page closed by Playwright teardown
    }
  }

  private milestoneMet(_action: Plan74ActionId, ev: string, s: DomState, prep: PrepState): boolean {
    switch (ev) {
      case 'wave_menu_opened': return Boolean(prep.menuSeen);
      case 'wave_pose_shown': return s.hasWaveClass;
      case 'nod_peak_shift': return s.headShift >= 4;
      case 'nod_recovered_to_rest': return s.headShift < 0.5 && (prep.maxShift ?? 0) >= 4;
      case 'walk_phase_walking': return s.isWalking && !s.isJogging;
      case 'walk_to_run_jogging': return s.isJogging;
      case 'walk_run_stopped': return !s.isWalking && !s.isJogging;
      case 'sit_walking_to_sofa': return s.isWalking || (prep.movedMax ?? 0) > 3;
      case 'sit_seated_on_sofa': return s.seatKind !== null;
      case 'stock_target_menu_or_direct': return s.placeBtn || s.stockNow > (prep.beforeStock ?? 0);
      case 'stock_count_increased': return s.stockNow > (prep.beforeStock ?? 0);
      case 'stock_box_stowed': return s.boxCount === 0;
      case 'fit_change_curtain': return s.fittingStep === 'change';
      case 'fit_mirror_pose': return s.fittingStep === 'mirror';
      case 'fit_show_pose': return s.fittingStep === 'show';
      // residentFitting.ts：next==='restore' 分支执行 trials.delete(id) 恢复原装，visit 结束后 visits.delete 同时清 trials（data-fitting-step 变 null）；
      // 不强制要求顾客已走出试衣间（灯变 free 在 ready 离房之后，属于离房过程而非换回原装的判定点）。
      case 'fit_restored_original': return s.fittingStep === 'restore' || s.fittingStep === 'ready' || (s.fittingStep === null && s.fittingLight !== 'busy');
      case 'umbrella_open_canopy': return s.umbrellaOpen;
      case 'umbrella_closed_canopy': return s.umbrellaFolded;
      case 'turn_horizontal_leg':
        return s.isWalking && (s.facing === 'left' || s.facing === 'right') && Math.abs(s.px - (prep.startPos?.x ?? s.px)) > 20;
      case 'turn_vertical_leg':
        return Boolean(prep.turnTapBDone) && s.isWalking && (s.facing === 'up' || s.facing === 'down');
      case 'turn_corner_stopped': return !s.isWalking;
      case 'brake_sprint_running': return s.isJogging;
      case 'brake_ramp_down_motion': return !s.isJogging && (s.isWalking || s.stepDist > 0.2);
      case 'brake_full_rest': return !s.isWalking && !s.isJogging;
      case 'door_opening': return s.doorOpenPct > 5;
      case 'door_opened': return s.doorOpenPct >= 85;
      case 'door_closed': return s.doorOpenPct < 10;
      case 'cabin_seated': return s.seated.length > 0;
      case 'bus_at_market_open': return s.busStop === 'bus_market' && s.busDoor === 'true';
      case 'alighted_ride_state_none': return s.rideState === 'none';
      case 'player_back_on_street': return s.streetPlayerVisible && s.cabinCount === 0;
      default: return false;
    }
  }

  private async recordClips(testCase: CaseDef, ctx: RunContext): Promise<void> {
    const browser = this.page.context().browser();
    if (!browser) throw new Error('Plan74 video recording requires a real Chromium browser');
    const origin = this.baseURL
      ? new URL(this.baseURL).origin
      : new URL(this.page.url()).origin;
    const vp = this.page.viewportSize() ?? { width: 1180, height: 820 };
    const speeds = testCase.timeline.speeds ?? [1];
    const clipSim = Number(testCase.parameters.clipSimMs) || 5000;
    const nominalFps = 20;
    // Lead-in simulated time before recording so slow-motion clips center on the motion rather than long pre-walk:
    const leadInSimMs = this.action === 'fitting_cycle' ? 3000 : this.action === 'bus_board' ? 1500 : 0;

    for (const speed of speeds) {
      const isBaseSpeed = speed === 1;
      const clipId = isBaseSpeed ? `p74-${this.action}` : `p74-${this.action}-${String(speed).replace('0.', '')}`;
      // Real simulated duration covered by this second recording; wall duration ≈ simSpan / speed (true speed pacing via real wall delta).
      const simSpanMs = isBaseSpeed ? Math.min(clipSim, 10_000) : Math.min(clipSim, 5_000);
      const expectedWallMs = simSpanMs / speed;
      const hardWallLimitMs = expectedWallMs + 35_000;

      const recCtx = await browser.newContext({
        baseURL: origin,
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: 1,
        isMobile: true,
        hasTouch: true,
      });
      // Separate unpaused encoder context: MediaRecorder uses real wall timestamps and its timers must never freeze with recPage.clock.
      const encCtx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: 1,
      });
      try {
        const recPage = await recCtx.newPage();
        const encPage = await encCtx.newPage();
        await encPage.setContent('<html><body style="margin:0;background:#fff"><canvas id="c"></canvas></body></html>');
        const mimeUsed = await encPage.evaluate(({ w, h }) => {
          const c = document.getElementById('c') as HTMLCanvasElement;
          c.width = w;
          c.height = h;
          const ctx2d = c.getContext('2d');
          if (!ctx2d) throw new Error('2d canvas context unavailable for clip encoder');
          ctx2d.fillStyle = '#ffffff';
          ctx2d.fillRect(0, 0, w, h);
          const stream = c.captureStream(0);
          const rawTrack = stream.getVideoTracks()[0];
          if (!rawTrack) throw new Error('canvas.captureStream produced no video track');
          const track = rawTrack as MediaStreamTrack & { requestFrame?: () => void };
          // vp8 优先：Playwright 自带的最小 ffmpeg（TestAgent 常见的 ffmpeg-1011）只编解码 vp8 WebM，便于离线逐帧审片；浏览器端 vp8 也通用。
          const candidates = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
          const mime = candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
          const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
          const parts: Blob[] = [];
          rec.ondataavailable = (e: BlobEvent) => { if (e.data && e.data.size) parts.push(e.data); };
          const win = window as unknown as {
            __rec?: MediaRecorder;
            __track?: MediaStreamTrack & { requestFrame?: () => void };
            __parts?: Blob[];
            __push?: (b64: string) => Promise<void>;
            __stop?: () => Promise<{ b64: string; mime: string }>;
          };
          win.__rec = rec;
          win.__track = track;
          win.__parts = parts;
          win.__push = (b64: string) => new Promise<void>((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
              ctx2d.drawImage(img, 0, 0, c.width, c.height);
              track.requestFrame?.();
              resolve();
            };
            img.onerror = () => reject(new Error('clip frame image decode failed'));
            img.src = 'data:image/jpeg;base64,' + b64;
          });
          win.__stop = () => new Promise<{ b64: string; mime: string }>((resolve, reject) => {
            rec.onstop = () => {
              const blob = new Blob(parts, { type: mime || 'video/webm' });
              const fr = new FileReader();
              fr.onload = () => {
                const s = String(fr.result || '');
                resolve({ b64: s.includes(',') ? s.slice(s.indexOf(',') + 1) : s, mime: rec.mimeType || blob.type });
              };
              fr.onerror = () => reject(new Error('clip blob read failed'));
              fr.readAsDataURL(blob);
            };
            rec.stop();
          });
          rec.start(1000);
          return rec.mimeType || mime || 'video/webm';
        }, { w: vp.width, h: vp.height });

        // Pre-stage on native wall time first, then freeze clock and start action deterministically.
        const prep = await this.prepareBase(recPage, this.action);
        await recPage.clock.install();
        await pauseClockNow(recPage);
        await this.doStart(recPage, this.action, prep);
        if (leadInSimMs > 0) {
          await recPage.clock.runFor(leadInSimMs);
          await this.doMidStep(recPage, this.action, prep, leadInSimMs);
        }

        const wallStart = performance.now();
        const frames: ClipFrameTiming[] = [];
        let prevWall = wallStart;
        let simDone = 0;
        while (simDone < simSpanMs - 1e-6) {
          const loopWall = performance.now();
          const wallDelta = Math.max(1, loopWall - prevWall);
          prevWall = loopWall;
          if (loopWall - wallStart > hardWallLimitMs) break;
          const simDelta = Math.max(1, Math.min(wallDelta * speed, (1000 / nominalFps) * speed * 3));
          await this.doMidStep(recPage, this.action, prep, simDone + leadInSimMs);
          await recPage.clock.runFor(Math.round(simDelta));
          simDone += Math.round(simDelta);

          const shot = await recPage.screenshot({ type: 'jpeg', quality: 82 });
          await encPage.evaluate((b64) => {
            const w = window as unknown as { __push?: (s: string) => Promise<void> };
            return w.__push ? w.__push(b64) : Promise.reject(new Error('clip encoder push missing'));
          }, shot.toString('base64'));
          frames.push({
            tMs: Math.max(0, performance.now() - wallStart),
            scheduledMs: frames.length * (1000 / nominalFps),
          });
        }
        // Tail margin so MediaRecorder flushes the final pushed frame into dataavailable before stop.
        await new Promise((resolve) => setTimeout(resolve, 200));
        const out = await encPage.evaluate(async () => {
          const w = window as unknown as { __stop?: () => Promise<{ b64: string; mime: string }> };
          if (!w.__stop) throw new Error('clip encoder stop missing');
          return w.__stop();
        });

        const bytes = new Uint8Array(Buffer.from(out.b64, 'base64'));
        if (bytes.byteLength < 512 || frames.length < 2) {
          throw new Error(`MediaRecorder clip ${clipId} invalid output: bytes=${bytes.byteLength}, frames=${frames.length}`);
        }
        const endedAtMs = Math.max(1, Math.round(performance.now() - wallStart));
        const data: ClipData = {
          bytes,
          mime: 'video/webm',
          frames,
          nominalFps,
          speed,
          startedAtMs: 0,
          endedAtMs,
        };
        ctx.capture!.beginClip(clipId, {
          speed,
          simDurationMs: simDone,
          wallDurationMs: endedAtMs,
          frameArrivals: frames.length,
          nominalFps,
          leadInSimMs,
          encoderMime: out.mime || mimeUsed,
          source: isBaseSpeed
            ? 'second real-time recording at 1x simulation speed via Chromium native MediaRecorder (canvas.captureStream(0)+requestFrame, page.clock stepped by measured wall delta, no ffmpeg)'
            : `second real-time slow-motion recording at ${speed}x simulation speed via Chromium native MediaRecorder (separate unpaused encoder page, page.clock stepped by wallDelta*${speed}, no ffmpeg)`,
        });
        ctx.capture!.endClip(clipId, data);
        ctx.note(`clip ${clipId}: ${frames.length} real frame arrivals, wall ${endedAtMs}ms, sim ${simDone}ms, speed ${speed}x (Chromium MediaRecorder ${out.mime || mimeUsed})`);
      } finally {
        try {
          await recCtx.close();
        } catch {
          // already closed
        }
        try {
          await encCtx.close();
        } catch {
          // already closed
        }
      }
    }
  }

  private async prepareBase(page: Page, action: Plan74ActionId): Promise<PrepState> {
    switch (action) {
      case 'wave': {
        await openScene(page, 'home');
        await expect(page.locator('[data-entity="player"]').first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
        await page.waitForTimeout(300);
        return {};
      }
      case 'nod_holding': {
        await openScene(page, 'home');
        await goHomeZone(page, 'entryway');
        const rack = page.locator('[data-home-prop="entryway_umbrella_rack"]');
        await whenSettled(rack);
        await rack.tap();
        await page.getByRole('button', { name: /Take with right hand/i }).tap();
        await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first())
          .toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
        await leaveHome(page);
        await expect(page.locator('[data-town-2d="true"]')).toBeVisible();

        const mayor = TOWN_ACTIVITY_ANCHORS.find((a) => a.id === 't_mayor')!;
        await frameForecourt(page, { x: mayor.x - 64, y: mayor.y });
        await walkTownTo(page, { x: mayor.x - 150, y: mayor.y - 68 },
          { sprint: true, arriveWithin: 48, settleMs: scaledTimeout('ACTOR_ARRIVED', 80_000) });

        const bubble = page.locator('.dialogue-aside[data-open="true"]');
        const wanted = new Set(['afternoon', 'morning']);
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const visible = await bubble.isVisible().catch(() => false);
          if (visible) {
            const cue = await bubble.getAttribute('data-cue');
            const speaker = await bubble.getAttribute('data-speaker');
            if (cue && wanted.has(cue) && speaker === 'npc' && await bubble.locator('.dialogue-aside-reply').count()) {
              return {};
            }
            await page.keyboard.press('Escape').catch(() => undefined);
          }
          // Small real step on the ground near the mayor path to trigger another resident encounter.
          const spot = await cleanTownGroundNear(page, mayor.x - 150 + (attempt % 2 === 0 ? 18 : -14), mayor.y - 68 + attempt * 6);
          if (spot) {
            const c = await worldToClient(page, '.town-2d-svg', spot.x, spot.y);
            if (c) await page.touchscreen.tap(c.x, c.y);
          }
          await page.waitForTimeout(2600);
          await expect(bubble).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) }).catch(() => undefined);
        }
        if (!(await bubble.isVisible()) || !wanted.has((await bubble.getAttribute('data-cue')) ?? '')) {
          throw new Error('nod_holding: did not reach an afternoon/morning NPC aside while player holds umbrella');
        }
        return {};
      }
      case 'walk_run':
      case 'brake_stop':
      case 'turn_corner': {
        await openScene(page, 'town');
        const mayor = TOWN_ACTIVITY_ANCHORS.find((a) => a.id === 't_mayor')!;
        await walkTownTo(page, { x: mayor.x - 150, y: mayor.y - 68 },
          { sprint: true, arriveWithin: 48, settleMs: scaledTimeout('ACTOR_ARRIVED', 80_000) });
        const here = await townPlayerWorld(page);
        await frameForecourt(page, { x: here.x + 120, y: here.y });
        await waitPlayerStill(page);

        if (action === 'walk_run') {
          const w = await cleanTownGroundNear(page, here.x + 110, here.y) ?? { x: here.x + 110, y: here.y };
          const r = await cleanTownGroundNear(page, here.x + 380, here.y, 90) ?? { x: here.x + 360, y: here.y };
          // Reframe midpoint so run target stays reachable by real ground tap at start / mid-step.
          await frameForecourt(page, { x: (here.x + r.x) / 2, y: here.y });
          await expect(page.locator('.town-2d-svg')).toBeVisible();
          return { startPos: here, walkTarget: w, runTarget: r };
        }
        if (action === 'brake_stop') {
          const r = await cleanTownGroundNear(page, here.x + 400, here.y, 110) ?? { x: here.x + 360, y: here.y };
          await frameForecourt(page, { x: (here.x + r.x) / 2, y: here.y });
          return { startPos: here, runTarget: r };
        }
        // turn_corner: two clean perpendicular ground legs from current spot.
        const a = await cleanTownGroundNear(page, here.x + 125, here.y, 35) ?? { x: here.x + 120, y: here.y };
        const b = await cleanTownGroundNear(page, a.x, a.y - 110, 45)
          ?? await cleanTownGroundNear(page, a.x, a.y + 110, 45)
          ?? { x: a.x, y: a.y - 100 };
        await frameForecourt(page, { x: (here.x + a.x) / 2, y: (here.y + b.y) / 2 });
        const stillHere = await townPlayerWorld(page);
        return { startPos: stillHere, ptA: a, ptB: b };
      }
      case 'sit_chair': {
        await openScene(page, 'home');
        const sofa = page.locator('.furn[data-id="welcome_sofa"]');
        await expect(sofa).toHaveCount(1, { timeout: scaledTimeout('UI_READY', 15_000) });
        await page.waitForTimeout(300);
        return {};
      }
      case 'stock_place': {
        await openScene(page, 'supermarket');
        await dismissRouteSticker(page);
        await expectMarketStations(page);
        const arrived = scaledTimeout('ACTOR_ARRIVED', 60_000);
        await focusMarketStation(page, 'checkout_counter', 228);
        const leo = page.locator('[data-npc-id="leo"]');
        await tapWhenClear(page, leo);
        await page.locator('[data-oam-action="leo_hire"]').tap({ timeout: arrived });
        await expect(page.locator('[data-scene-status-slot]')).toContainText(/Employee|员工/, { timeout: arrived });
        const job = page.locator('[data-oam-action="job_stock_clerk"]');
        if (!(await job.isVisible())) await tapWhenClear(page, leo);
        await job.tap({ timeout: arrived });
        const targets = page.locator('[data-market-sku].is-task-target');
        await expect(targets.first()).toBeAttached({ timeout: arrived });
        const door = page.locator('[data-market-door="gate_warehouse"]');
        await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
        await door.tap();
        await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'warehouse', { timeout: arrived });
        await borrowRestockTrolley(page);
        await tapMarketStation(page, 'warehouse_trolley');
        await expect(page.locator('.market-player .prop-trolley')).toHaveCount(0, { timeout: arrived });
        await tapMarketStation(page, 'warehouse_rack');
        const load = page.locator('[data-oam-action^="load_"]:enabled').first();
        const box = page.locator('.market-player .prop-box:visible');
        await expect(load.or(box).first()).toBeVisible({ timeout: arrived });
        let id: string;
        if (await load.isVisible()) {
          id = (await load.getAttribute('data-oam-action'))!.slice('load_'.length);
          await load.tap();
        } else {
          id = (await targets.first().getAttribute('data-market-sku'))!;
        }
        await expect(box.first()).toBeVisible({ timeout: arrived });
        await page.keyboard.press('Escape');
        await door.tap();
        await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'main', { timeout: arrived });
        const item = page.locator(`[data-market-sku="${id}"]`);
        await focusMarketSku(page, item);
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        const beforeStock = Number(await item.getAttribute('data-stock'));
        return { skuId: id, beforeStock };
      }
      case 'fitting_cycle': {
        await openScene(page);
        await visitFashionHouse(page);
        await page.waitForTimeout(400);
        const player = page.locator('.btq-world .boutique-player');
        const stand = BOUTIQUE_ANCHORS.bagStand;
        const tap = await page.locator('.btq-world').evaluate((svg, p) => {
          const screen = new DOMPoint(p.x, p.y).matrixTransform((svg as SVGSVGElement).getScreenCTM()!);
          return { x: screen.x, y: screen.y };
        }, stand);
        await page.touchscreen.tap(tap.x, tap.y);
        await expect.poll(async () => {
          const pos = await player.evaluate((el) => {
            const e = el as SVGGElement;
            const point = new DOMPoint().matrixTransform(e.getScreenCTM()!).matrixTransform(e.ownerSVGElement!.getScreenCTM()!.inverse());
            return { x: point.x, y: point.y };
          });
          return Math.hypot(pos.x - stand.x, pos.y - stand.y);
        }, { timeout: scaledTimeout('ACTOR_ARRIVED', 40_000) }).toBeLessThan(3);
        const room = await viewFashionArea(page, ['clothes', 'gowns'], 'gown2');
        const actor = room.locator('.world-npc[data-npc-id="chloe"]');
        await expect(actor).toHaveAttribute('data-fitting-step', 'carry', { timeout: scaledTimeout('ACTOR_ARRIVED', 115_000) });
        return {};
      }
      case 'umbrella_open': {
        await openScene(page, 'home');
        await goHomeZone(page, 'entryway');
        const rack = page.locator('[data-home-prop="entryway_umbrella_rack"]');
        await whenSettled(rack);
        await rack.tap();
        await page.getByRole('button', { name: /Take with right hand/i }).tap();
        await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first())
          .toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
        // Fold it back first so the sampled action is the real opening of the canopy from folded state.
        await rack.tap();
        await page.getByRole('button', { name: /Close umbrella/i }).tap();
        await expect(page.locator('[data-handheld-id="umbrella_folded"][data-hand="right"]:visible').first())
          .toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
        return {};
      }
      case 'auto_door': {
        await openScene(page, 'supermarket');
        await dismissRouteSticker(page);
        await expectMarketStations(page);
        const g = MARKET_GATE_OPENINGS.gate_one_way_entry;
        const approach = { x: g.before.x - 28, y: g.before.y };
        await panMarketTo(page, 446, 284);
        await tapMarketGround(page, approach.x, approach.y);
        await expect.poll(async () => {
          const p = await marketPlayerWorld(page);
          return Math.hypot(p.x - approach.x, p.y - approach.y);
        }, { timeout: scaledTimeout('ACTOR_ARRIVED', 40_000) }).toBeLessThan(18);
        // Ensure player settled and door back to closed before sampling approach.
        const door = page.locator('[data-sliding-door="gate_one_way_entry"]').first();
        await expect.poll(async () => Number(await door.getAttribute('data-door-open').catch(() => '0')),
          { timeout: scaledTimeout('UI_READY', 10_000) }).toBeLessThan(5).catch(() => undefined);
        return { approach, afterPt: { x: g.after.x, y: g.after.y } };
      }
      case 'bus_board': {
        await openScene(page, 'town');
        await walkToMagicStreetStop(page);
        const bus = page.locator('.town-bus[data-bus-route="bus_1"][data-bus-stop="bus_magic"][data-door-open="true"][data-tappable="true"]');
        await expect(bus).toBeVisible({ timeout: scaledTimeout('START_GATE', 240_000) });
        const busId = (await bus.first().getAttribute('data-bus-id')) ?? '';
        const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_magic"]');
        await tapWhenClear(page, bus.locator('.town-bus-hit').first(), { timeoutMs: scaledTimeout('START_GATE', 240_000), message: '点公交车门上车' });
        await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
        await panel.locator('[data-oam-action="to_bus_market"]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 20_000) });
        await expect(panel.locator('[data-oam-action="pay_cash"]')).toBeEnabled({ timeout: scaledTimeout('ACTOR_ARRIVED', 20_000) });
        await panel.locator('[data-oam-action="pay_cash"]').tap();
        const hud = page.locator('[data-bus-ride-hud]');
        await expect(hud).toHaveAttribute('data-ride-state', 'aboard', { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
        await hud.evaluate((el) => {
          const node = el as HTMLElement & { __rideStates?: string[] };
          const log: string[] = [];
          new MutationObserver(() => log.push(node.dataset.rideState ?? '')).observe(node, { attributes: true, attributeFilter: ['data-ride-state'] });
          node.__rideStates = log;
        });
        return { busId };
      }
    }
  }

  private async doStart(page: Page, action: Plan74ActionId, prep: PrepState): Promise<void> {
    switch (action) {
      case 'wave': {
        const pbox = await elementBox(page, '.room-character[data-entity="player"]') ?? await elementBox(page, '[data-entity="player"]');
        if (pbox) await tapBoxCenter(page, pbox);
        // Menu mount runs synchronously on click; pump tiny RAF windows via page clock just in case.
        for (let i = 0; i < 20; i += 1) {
          const wbox = await elementBox(page, '[data-oam-action="wave"]');
          if (wbox) {
            prep.menuSeen = true;
            await tapBoxCenter(page, wbox);
            break;
          }
          await page.clock.runFor(30);
        }
        if (!prep.menuSeen) throw new Error('wave: player menu Wave action not found after tapping player');
        await page.clock.runFor(60);
        return;
      }
      case 'nod_holding': {
        await tapSelectorWhenPresent(page, '.dialogue-aside[data-open="true"] .dialogue-aside-reply', 4000);
        await page.clock.runFor(60);
        return;
      }
      case 'walk_run': {
        const target = prep.walkTarget!;
        const c = await worldToClient(page, '.town-2d-svg', target.x, target.y);
        if (!c) throw new Error('walk_run: walk target off-screen');
        await page.mouse.click(c.x, c.y);
        return;
      }
      case 'brake_stop': {
        const target = prep.runTarget!;
        const c = await worldToClient(page, '.town-2d-svg', target.x, target.y);
        if (!c) throw new Error('brake_stop: run target off-screen');
        await page.mouse.dblclick(c.x, c.y, { delay: 50 });
        return;
      }
      case 'turn_corner': {
        const a = prep.ptA!;
        const c = await worldToClient(page, '.town-2d-svg', a.x, a.y);
        if (!c) throw new Error('turn_corner: leg A off-screen');
        await page.touchscreen.tap(c.x, c.y);
        return;
      }
      case 'sit_chair': {
        await page.evaluate(() => {
          const sofa = document.querySelector('.furn[data-id="welcome_sofa"]');
          sofa?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        return;
      }
      case 'stock_place': {
        const pt = await cleanSelectorPoint(page, `[data-market-sku="${prep.skuId}"]`);
        if (!pt) throw new Error('stock_place: SKU not found for tap');
        await page.touchscreen.tap(pt.x, pt.y);
        await page.clock.runFor(60);
        return;
      }
      case 'fitting_cycle':
      case 'bus_board':
        // Both pre-staged right at the start of the physical sequence (carry / aboard) in prepareBase.
        return;
      case 'umbrella_open': {
        await tapSelectorWhenPresent(page, '[data-home-prop="entryway_umbrella_rack"]', 5000);
        await tapButtonMatchingText(page, 'Open umbrella', 'i', 6000);
        await page.clock.runFor(60);
        return;
      }
      case 'auto_door': {
        const after = prep.afterPt!;
        const c = await worldToClient(page, '.market-2d-svg', after.x, after.y);
        if (!c) throw new Error('auto_door: after point off-screen');
        await page.touchscreen.tap(c.x, c.y);
        return;
      }
    }
  }

  private async doMidStep(page: Page, action: Plan74ActionId, prep: PrepState, simMs: number): Promise<void> {
    switch (action) {
      case 'walk_run': {
        if (!prep.runTapDone && simMs >= 1500 && prep.runTarget) {
          const c = await worldToClient(page, '.town-2d-svg', prep.runTarget.x, prep.runTarget.y);
          if (c) {
            await page.mouse.dblclick(c.x, c.y, { delay: 40 });
            prep.runTapDone = true;
          }
        }
        return;
      }
      case 'turn_corner': {
        if (!prep.turnTapBDone && prep.ptB) {
          const p = await townPlayerWorld(page).catch(() => prep.startPos ?? { x: 0, y: 0 });
          const closeToA = prep.ptA && Math.hypot(p.x - prep.ptA.x, p.y - prep.ptA.y) < 28;
          if (simMs >= 3000 || closeToA) {
            const c = await worldToClient(page, '.town-2d-svg', prep.ptB.x, prep.ptB.y);
            if (c) {
              await page.touchscreen.tap(c.x, c.y);
              prep.turnTapBDone = true;
            }
          }
        }
        return;
      }
      case 'umbrella_open': {
        if (!prep.closeTapDone && simMs >= 3500) {
          const openStill = await page.evaluate(() => {
            const els = Array.from(document.querySelectorAll('[data-handheld-id="umbrella_basic"][data-hand="right"]'));
            return els.some((e) => e.getBoundingClientRect().width > 0);
          });
          if (openStill) {
            await tapSelectorWhenPresent(page, '[data-home-prop="entryway_umbrella_rack"]', 3000);
            await tapButtonMatchingText(page, 'Close umbrella', 'i', 3000);
          }
          prep.closeTapDone = true;
        }
        return;
      }
      case 'stock_place': {
        if (!prep.placeTapDone && simMs >= 700) {
          const done = await page.evaluate((sku) => {
            const item = document.querySelector(`[data-market-sku="${sku}"]`);
            const stockVal = Number(item?.getAttribute('data-stock') ?? 0);
            const place = document.querySelector('[data-oam-action="restock_place"]');
            const placeRect = place?.getBoundingClientRect();
            const placeVis = Boolean(place && placeRect && placeRect.width > 0);
            const boxVis = Array.from(document.querySelectorAll('.market-player .prop-box')).some((e) => e.getBoundingClientRect().width > 0);
            return { placeVis, stockVal, px: placeRect ? placeRect.x + placeRect.width / 2 : 0, py: placeRect ? placeRect.y + placeRect.height / 2 : 0, boxVis };
          }, prep.skuId);
          if (done.stockVal > (prep.beforeStock ?? 0)) {
            prep.placeTapDone = true;
          } else if (done.placeVis && done.boxVis) {
            await page.touchscreen.tap(done.px, done.py);
            prep.placeTapDone = true;
          }
        }
        return;
      }
      case 'bus_board': {
        if (!prep.seatWalkDone && simMs >= 1000) {
          const r = await elementBox(page, '[data-transit-map]');
          if (r) {
            await page.touchscreen.tap(r.x + (r.width * 338) / 560, r.y + (r.height * 186) / 300);
            prep.seatWalkDone = true;
          }
        }
        if (!prep.seatTapDone && simMs >= 2800) {
          const r = await elementBox(page, '[data-transit-seat="A4"]');
          if (r) {
            await page.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2);
            prep.seatTapDone = true;
          }
        }
        return;
      }
      default:
        return;
    }
  }
}

async function pageEvaluateDom(page: Page, skuId: string | undefined, busId: string | undefined): Promise<Omit<DomState, 'stepDist'>> {
  return page.evaluate(({ sku, bus }) => {
    const tp = document.querySelector('[data-town-player="true"]') as SVGGElement | null;
    const homeP = document.querySelector('.room-character[data-entity="player"], [data-entity="player"]') as SVGGElement | null;
    const p = tp ?? homeP;
    const pClass = p?.getAttribute('class') ?? '';
    const m = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(p?.getAttribute('transform') ?? '');
    const px = m ? Number(m[1]) : 0, py = m ? Number(m[2]) : 0;

    const heldVis = (id: string, hand?: string) => {
      const sel = `[data-handheld-id="${id}"]${hand ? `[data-hand="${hand}"]` : ''}`;
      return Array.from(document.querySelectorAll(sel)).some((e) => e.getBoundingClientRect().width > 0 && getComputedStyle(e).display !== 'none');
    };

    const headParts = '.rig-head, .rig-hair, .dir-down :is(.layer-face,.layer-front-hair,.layer-back-hair,.layer-ears,.layer-crown,.resident-head-detail,.layer-garment-head)';
    let headShift = 0;
    if (tp) {
      for (const el of Array.from(tp.querySelectorAll(headParts)) as SVGElement[]) {
        const tr = el.style.translate || '';
        const parts = tr.split(/\s+/);
        const val = Number.parseFloat(parts[1] ?? '0');
        if (Number.isFinite(val) && val > headShift) headShift = val;
      }
    }

    let stockNow = 0;
    if (sku) {
      const skuNode = document.querySelector(`[data-market-sku="${sku}"]`);
      stockNow = Number(skuNode?.getAttribute('data-stock') ?? 0);
    }

    const fitActor = document.querySelector('.world-npc[data-npc-id="chloe"]') as SVGGElement | null;
    const allFitLights = Array.from(document.querySelectorAll('[data-fitting-light]'));
    const busyFitLight = allFitLights.find((el) => el.getAttribute('data-fitting-light') === 'busy');
    const fitLight = busyFitLight ?? allFitLights[0] ?? null;

    const door = document.querySelector('[data-sliding-door="gate_one_way_entry"]') as SVGGElement | null;
    const leaf = door?.querySelector('[data-sliding-leaf="start"]');

    const hud = document.querySelector('[data-bus-ride-hud]') as (HTMLElement & { __rideStates?: string[] }) | null;
    const cabin = document.querySelector('[data-transit-map]') as SVGGElement | null;
    const busEl = bus ? (document.querySelector(`.town-bus[data-bus-id="${bus}"]`) as SVGGElement | null) : null;

    const streetVis = Boolean(tp && tp.getBoundingClientRect().width > 0 && getComputedStyle(tp).display !== 'none');

    return {
      playerClass: pClass,
      hasWaveClass: Boolean(p?.classList.contains('char-action-wave') || p?.querySelector('.char-action-wave')),
      facing: p?.getAttribute('data-facing') ?? null,
      px,
      py,
      isWalking: pClass.includes('is-walking'),
      isJogging: pClass.includes('is-jogging'),
      seatKind: (p?.getAttribute('data-seat-kind') ?? document.querySelector('[data-entity="player"]')?.getAttribute('data-seat-kind')) ?? null,
      umbrellaOpen: heldVis('umbrella_basic', 'right'),
      umbrellaFolded: heldVis('umbrella_folded', 'right'),
      headShift,
      stockNow,
      boxCount: Array.from(document.querySelectorAll('.market-player .prop-box')).filter((e) => e.getBoundingClientRect().width > 0).length,
      placeBtn: Array.from(document.querySelectorAll('[data-oam-action="restock_place"]')).some((e) => e.getBoundingClientRect().width > 0),
      fittingStep: fitActor?.getAttribute('data-fitting-step') ?? null,
      fittingLight: fitLight?.getAttribute('data-fitting-light') ?? null,
      doorOpenPct: Number(door?.getAttribute('data-door-open') ?? 0),
      leafTransform: leaf?.getAttribute('transform') ?? '',
      seated: cabin?.getAttribute('data-seated') ?? '',
      rideState: hud?.getAttribute('data-ride-state') ?? null,
      rideStates: hud?.__rideStates ? [...hud.__rideStates] : [],
      busStop: busEl?.getAttribute('data-bus-stop') ?? '',
      busDoor: busEl?.getAttribute('data-door-open') ?? '',
      cabinCount: document.querySelectorAll('[data-transit-map]').length,
      streetPlayerVisible: streetVis,
    };
  }, { sku: skuId, bus: busId });
}
