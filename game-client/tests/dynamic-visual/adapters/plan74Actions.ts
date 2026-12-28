import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { BOUTIQUE_ANCHORS } from '../../../src/core/scene/boutique/boutiqueMap';
import { MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { TOWN_ACTIVITY_ANCHORS } from '../../../src/core/scene/town/townProps';
import type { CaseDef, ClipData, ClipFrameTiming, FrameSample, RunContext, ScenarioAdapter } from '../core/types.js';
import { PLAN74_ACTION_IDS, PLAN74_ACTIONS_ADAPTER, type Plan74ActionId } from '../scenarios/doc74Actions.js';
import { createCharacter, closeAllDialogs, dismissGuide, expect, goHomeZone, gotoScene, openApp, SUB, tapWhenClear } from '../../e2e/helpers';
import { openScene, wearStarterBackpack, whenSettled } from '../../e2e/domains/fixture';
import { killServer, startServer, waitForServerPort } from '../../e2e/start-server.mjs';
import { frameForecourt, leaveHome } from '../../e2e/domains/portals';
import { walkToMagicStreetStop, walkTownTo, waitPlayerStill } from '../../e2e/domains/townWalk';
import {
  borrowRestockTrolley, buyAppleAndWater, buyMarketItems, clearMarketGround, dismissRouteSticker, expectMarketStations,
  focusMarketSku, focusMarketStation, openMarketCounterMenu, panMarketTo, tapMarketGround, tapMarketStation,
} from '../../e2e/domains/shopping';
import { viewFashionArea } from '../../e2e/boutique/fixture';
import { visitFashionHouse } from '../../e2e/boutique/visit';

interface Pt {
  x: number;
  y: number;
}

/** T09 auto_door 使用的超市真实公共自动滑门（顾客可自由穿行、过门后自动关回 0%，见 supermarket.doc65-doors.spec.ts）。 */
const AUTO_DOOR_GATE_ID = 'gate_restroom_women' as const;

/** 只在墙钟菜单已打开时调用：先退回第一页再顺序向后翻（[data-oam-prev]/[data-oam-next]），找到目标动作点按。 */
async function tapPaginatedMenuButton(page: Page, id: string): Promise<void> {
  const button = page.locator(`[data-oam-action="${id}"]:visible`).first();
  const next = page.locator('[data-oam-next="true"]:visible').first();
  const prev = page.locator('[data-oam-prev="true"]:visible').first();
  for (let p = 0; p < 8 && (await prev.isVisible().catch(() => false)); p += 1) {
    await prev.tap().catch(() => undefined);
    await page.waitForTimeout(60);
  }
  for (let p = 0; p < 8 && !(await button.isVisible().catch(() => false)); p += 1) {
    if (!(await next.isVisible().catch(() => false))) break;
    await next.tap();
    await page.waitForTimeout(60);
  }
  await expect(button).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await button.tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
}

/** 独立未暂停的编码页：canvas.captureStream(0) + requestFrame 推真实截图给 Chromium 原生 MediaRecorder（vp8 优先）。 */
async function initCanvasRecorder(encPage: Page, vp: { width: number; height: number }): Promise<string> {
  await encPage.setContent('<html><body style="margin:0;background:#fff"><canvas id="c"></canvas></body></html>');
  return encPage.evaluate(({ w, h }) => {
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
}

async function pushCanvasFrame(encPage: Page, shot: Buffer): Promise<void> {
  await encPage.evaluate((b64) => {
    const w = window as unknown as { __push?: (s: string) => Promise<void> };
    return w.__push ? w.__push(b64) : Promise.reject(new Error('clip encoder push missing'));
  }, shot.toString('base64'));
}

async function finishCanvasRecorder(encPage: Page): Promise<{ b64: string; mime: string }> {
  return encPage.evaluate(async () => {
    const w = window as unknown as { __stop?: () => Promise<{ b64: string; mime: string }> };
    if (!w.__stop) throw new Error('clip encoder stop missing');
    return w.__stop();
  });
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
  lastPlaceClickMs?: number;
  lastSkuClickMs?: number;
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
  // Playwright Clock API 只有 pauseAt(time)：fake clock 安装后在跑，先取 now+30 再跨 IPC 调 pauseAt 时，
  // 多视觉分片同机并发下 RTT >30ms 会让目标时刻落在过去，抛 "Cannot fast-forward to the past"（74 T09 在 xsy-pc 实测复现）。
  // 用 500ms 余量并在竞争失败时重读当前时钟重试；此时在动作 start 之前的预置收尾，微量推进不改变静止预置。
  for (let attempt = 0; ; attempt += 1) {
    const pauseAt = await page.evaluate(() => Date.now() + 500);
    try {
      await page.clock.pauseAt(pauseAt);
      break;
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err);
      if (attempt >= 7 || !msg.includes('Cannot fast-forward to the past')) throw err;
    }
  }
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

/** 实时读取小镇内已挂载的居民（resident）世界落点与 activity，坐标系与 .town-2d-svg 根 viewBox 一致。 */
async function residentWorldPoints(page: Page): Promise<Array<{ id: string; x: number; y: number; activity: string }>> {
  return page.evaluate(() => {
    const svg = document.querySelector<SVGSVGElement>('.town-2d-svg');
    const inv = svg?.getScreenCTM()?.inverse();
    if (!svg || !inv) return [];
    const out: Array<{ id: string; x: number; y: number; activity: string }> = [];
    for (const el of Array.from(svg.querySelectorAll<SVGGElement>('[data-npc-id][data-npc-kind="resident"]'))) {
      const id = el.dataset.npcId ?? '';
      if (!id || !el.getScreenCTM() || (el.style.opacity && Number(el.style.opacity) < 0.5)) continue;
      const origin = new DOMPoint(0, 0).matrixTransform(el.getScreenCTM()!).matrixTransform(inv);
      out.push({ id, x: origin.x, y: origin.y, activity: el.dataset.activity ?? '' });
    }
    return out;
  });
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

/** 同步查找货格触控面（[data-market-sku-hit]）上未被主角/顾客/菜单遮挡的真实点击点（与 shopping.waitClearMarketPoint 同一 5 点净空判定，不用计时器，可在暂停时钟下调用）。 */
async function cleanSkuHitPoint(page: Page, skuId: string): Promise<Pt | null> {
  return page.evaluate((sku) => {
    const owner = document.querySelector(`[data-market-sku="${sku}"]`);
    const surface = owner?.querySelector('[data-market-sku-hit]') ?? owner;
    if (!owner || !surface) return null;
    const box = surface.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    const offsets = (len: number) => {
      const reach = Math.max(0, len / 2 - 14);
      return reach ? [0, -reach / 2, reach / 2, -reach, reach] : [0];
    };
    const ownerSel = `[data-market-sku="${sku}"]`;
    for (const oy of offsets(box.height)) {
      for (const ox of offsets(box.width)) {
        const x = box.x + box.width / 2 + ox, y = box.y + box.height / 2 + oy;
        if (x < 6 || y < 76 || x > window.innerWidth - 6 || y > window.innerHeight - 10) continue;
        if ([[0, 0], [13, 0], [-13, 0], [0, 13], [0, -13]].every(([dx, dy]) => {
          const hit = document.elementFromPoint(x + dx, y + dy);
          return Boolean(hit && (hit.closest('[data-market-sku]')?.getAttribute('data-market-sku') === sku || hit.closest(ownerSel) === owner));
        })) return { x, y };
      }
    }
    return null;
  }, skuId);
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
  private clockPaused = false;
  private expected: readonly string[] = [];
  private readonly ownedServers: Array<{ child: { kill: () => void }; port?: number }> = [];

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
    this.clockPaused = false;

    // Record clips first (isolated contexts, MediaRecorder — no ffmpeg / recordVideo dependency).
    try {
      try {
        await this.recordClips(testCase, ctx);
      } catch (err) {
        throw new Error(`recordClips(${this.action}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Pre-stage on main page in native wall time FIRST (walkers / NPC schedules / RAF run naturally under real clock).
      let prep: PrepState;
      try {
        prep = await this.prepareBase(this.page, this.action);
      } catch (err) {
        throw new Error(`main prepareBase(${this.action}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.prep = prep;
      if (this.action === 'fitting_cycle') {
        // 试衣预约与接触相位由服务端校准的 worldClock 驱动：保持浏览器自然墙钟，避免 fake page.clock 与服务端回拨冲突取消行程。
        this.clockPaused = false;
      } else {
        // Other actions: install & pause page clock right before start for deterministic continuous sampling.
        await this.page.clock.install();
        await pauseClockNow(this.page);
        this.clockPaused = true;
      }
    } catch (err) {
      await this.leaveOwnedOrigin();
      await this.closeOwnedServers();
      throw err;
    }
  }

  private async freshOrigin(time: string): Promise<string> {
    const child = startServer(0, undefined, { E2E_CLOCK: time });
    const entry: { child: { kill: () => void }; port?: number } = { child };
    this.ownedServers.push(entry);
    try {
      const port = await waitForServerPort(child);
      entry.port = port;
      return 'http://127.0.0.1:' + port;
    } catch (err) {
      try { child.kill(); } catch { /* already exited */ }
      throw err;
    }
  }

  private async closeServersFrom(index: number): Promise<void> {
    const list = this.ownedServers.splice(index).reverse();
    for (const entry of list) {
      try {
        if (entry.port === undefined) entry.child.kill();
        else await killServer(entry.port);
      } catch {
        try { entry.child.kill(); } catch { /* ignore */ }
      }
    }
  }

  private async closeOwnedServers(): Promise<void> {
    await this.closeServersFrom(0);
  }

  /** 采样结束后先把主页面导航回常驻 fixture server（终止页内轮询），再关自建 server，避免 ERR_CONNECTION_REFUSED 被页面健康检查记为失败。 */
  private async leaveOwnedOrigin(): Promise<void> {
    if (!this.ownedServers.length || !this.baseURL) return;
    const live = new URL(this.baseURL).origin + SUB;
    await this.page.goto(live, { timeout: 30_000, waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await this.page.waitForTimeout(250).catch(() => undefined);
  }

  async start(_actionId: string): Promise<void> {
    await this.doStart(this.page, this.action, this.prep);
  }

  async step(dtMs: number): Promise<void> {
    if (!this.clockPaused) {
      // fitting_cycle 自然墙钟：宿主按 stepDtMs 扣除截图/DOM读取开销后等待，让 200 帧连续覆盖试衣全周期且与服务端时钟 1:1 对齐。
      await new Promise((resolve) => setTimeout(resolve, Math.max(20, dtMs - 110)));
      return;
    }
    // runner advances ctx.clock before calling step, so ctx.clock.tMs is the current simulated time.
    const simMs = this.ctx.clock.tMs;
    await this.doMidStep(this.page, this.action, this.prep, simMs);
    await this.page.clock.runFor(Math.max(1, Math.round(dtMs)));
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
    if (this.clockPaused) await this.page.clock.resume().catch(() => undefined);
    this.clockPaused = false;
  }

  async dispose(): Promise<void> {
    if (this.clockPaused) {
      try {
        await this.page.clock.resume();
      } catch {
        // clock already uninstalled / page closed by Playwright teardown
      }
      this.clockPaused = false;
    }
    await this.leaveOwnedOrigin();
    await this.closeOwnedServers();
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
    if (this.action === 'fitting_cycle') return this.recordFittingWallClips(testCase, ctx);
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
    const leadInSimMs = this.action === 'bus_board' ? 1500 : 0;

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

        // Pre-stage on native wall time first, then freeze clock and start action deterministically.
        const prep = await this.prepareBase(recPage, this.action);
        await recPage.clock.install();
        await pauseClockNow(recPage);
        await this.doStart(recPage, this.action, prep);
        if (leadInSimMs > 0) {
          await recPage.clock.runFor(leadInSimMs);
          await this.doMidStep(recPage, this.action, prep, leadInSimMs);
        }

        // 预置与动作就位之后才启动编码器：WebM t=0 即动作起点，前段不再录进 prepareBase 期间的白画布。
        const mimeUsed = await initCanvasRecorder(encPage, vp);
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
          await recPage.clock.runFor(Math.max(1, Math.round(simDelta)));
          simDone += Math.max(1, Math.round(simDelta));

          const shot = await recPage.screenshot({ type: 'jpeg', quality: 82 });
          await pushCanvasFrame(encPage, shot);
          frames.push({
            tMs: Math.max(0, performance.now() - wallStart),
            scheduledMs: frames.length * (1000 / nominalFps),
          });
        }
        // Tail margin so MediaRecorder flushes the final pushed frame into dataavailable before stop.
        await new Promise((resolve) => setTimeout(resolve, 200));
        const out = await finishCanvasRecorder(encPage);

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

  /**
   * fitting_cycle 录像与主采样一样依赖服务端校准的 worldClock（试衣接触相位只在真实行程 act 内推进，且受排班窗口约束）：
   * 1× 段用全新 09:59 服务端 + 浏览器自然墙钟实时录制完整试穿片段（carry→change→mirror→show→restore/ready，不装 page.clock）；
   * 0.25× 段把这段真实 1× WebM 用 <video playbackRate=0.25> 在真实墙钟里逐帧 drawImage 到独立编码 canvas，重新用 MediaRecorder
   * 编码成真实时长的慢放 WebM（不是改元数据倍率），覆盖 mirror 拉帘换裙 + show 转身展示 + restore 换回原装的精彩区间。
   */
  private async recordFittingWallClips(_testCase: CaseDef, ctx: RunContext): Promise<void> {
    const browser = this.page.context().browser();
    if (!browser) throw new Error('Plan74 video recording requires a real Chromium browser');
    const origin = this.baseURL ? new URL(this.baseURL).origin : new URL(this.page.url()).origin;
    const vp = this.page.viewportSize() ?? { width: 1180, height: 820 };
    const nominalFps = 20;
    const baseClipId = 'p74-fitting_cycle';
    const slowClipId = 'p74-fitting_cycle-25';

    // ── 1× 自然墙钟实时录制 ──
    let clip1Bytes = new Uint8Array(0);
    let sourceDurSec = 0;
    let firstMirrorWallMs: number | undefined;
    const s1 = this.ownedServers.length;
    const recCtx = await browser.newContext({
      baseURL: origin,
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
    });
    const encCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 });
    try {
      const recPage = await recCtx.newPage();
      const encPage = await encCtx.newPage();
      await this.prepareBase(recPage, 'fitting_cycle');
      // 先完成 carry 就位再启动编码器：1× WebM 时间轴从动作起点 t=0 开始，0.25× 源窗口 [mirrorSec-1.5, ...] 与 WebM 时间戳 1:1 对齐。
      const mimeUsed = await initCanvasRecorder(encPage, vp);

      const wallStart = performance.now();
      const frames: ClipFrameTiming[] = [];
      let sawRestore = false;
      let sawReadyOrExit = false;
      while (performance.now() - wallStart < 42_000) {
        const loopMs = performance.now() - wallStart;
        const step = await recPage.locator('.world-npc[data-npc-id="chloe"]').getAttribute('data-fitting-step').catch(() => null);
        if (step === 'mirror' && firstMirrorWallMs === undefined) firstMirrorWallMs = loopMs;
        if (step === 'restore') sawRestore = true;
        if (sawRestore && (step === 'ready' || step === null)) sawReadyOrExit = true;
        const shot = await recPage.screenshot({ type: 'jpeg', quality: 82 });
        await pushCanvasFrame(encPage, shot);
        frames.push({ tMs: Math.max(0, performance.now() - wallStart), scheduledMs: frames.length * (1000 / nominalFps) });
        // 至少录满 22s 且试衣恢复到 ready/离店后收尾；若已 restore 满 26s 或上限 42s 亦收尾。
        if ((sawReadyOrExit && loopMs >= 22_000) || (loopMs >= 26_000 && sawRestore)) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      const out = await finishCanvasRecorder(encPage);
      clip1Bytes = new Uint8Array(Buffer.from(out.b64, 'base64'));
      const endedAtMs = Math.max(1, Math.round(performance.now() - wallStart));
      sourceDurSec = endedAtMs / 1000;
      if (clip1Bytes.byteLength < 512 || frames.length < 2 || firstMirrorWallMs === undefined) {
        throw new Error(`MediaRecorder clip ${baseClipId} invalid output: bytes=${clip1Bytes.byteLength}, frames=${frames.length}, firstMirrorMs=${firstMirrorWallMs ?? -1}`);
      }
      ctx.capture!.beginClip(baseClipId, {
        speed: 1,
        simDurationMs: endedAtMs,
        wallDurationMs: endedAtMs,
        frameArrivals: frames.length,
        nominalFps,
        leadInSimMs: 0,
        encoderMime: out.mime || mimeUsed,
        source: 'natural wall-clock 1x real-time recording on a fresh 09:59 server clock (no fake page.clock, server-calibrated worldClock stays 1:1 with real wall) via Chromium native MediaRecorder (canvas.captureStream(0)+requestFrame)',
      });
      ctx.capture!.endClip(baseClipId, {
        bytes: clip1Bytes, mime: 'video/webm', frames, nominalFps, speed: 1, startedAtMs: 0, endedAtMs,
      });
      ctx.note(`clip ${baseClipId}: ${frames.length} real frame arrivals, wall ${endedAtMs}ms, speed 1x natural wall-clock (first mirror at ${firstMirrorWallMs ?? -1}ms)`);
    } finally {
      await recCtx.close().catch(() => undefined);
      await encCtx.close().catch(() => undefined);
      await this.closeServersFrom(s1);
    }

    // ── 0.25× 真慢放：同一份 1× WebM 以 playbackRate=0.25 播放并逐帧采集进新 MediaRecorder ──
    const mirrorSec = firstMirrorWallMs / 1000;
    const startSec = Math.max(0, Math.min(mirrorSec - 1.5, Math.max(0, sourceDurSec - 8)));
    const endSec = Math.min(startSec + 6.5, Math.max(startSec + 2, sourceDurSec - 0.4));
    const maxWallMs = ((endSec - startSec) / 0.25) * 1000 + 25_000;
    const enc2Ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 });
    try {
      const enc2Page = await enc2Ctx.newPage();
      await enc2Page.setContent('<html><body style="margin:0;background:#fff"></body></html>');
      await enc2Page.evaluate(({ b64, w, h, startS, endS }) => {
        return new Promise<void>((resolve, reject) => {
          const video = document.createElement('video');
          video.muted = true;
          video.playsInline = true;
          video.preload = 'auto';
          video.src = 'data:video/webm;base64,' + b64;
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          document.body.appendChild(canvas);
          document.body.appendChild(video);
          video.style.cssText = `position:fixed;left:0;top:0;width:${w}px;height:${h}px;opacity:0.001;pointer-events:none`;
          const ctx2d = canvas.getContext('2d')!;

          const beginCapture = () => {
            const stream = canvas.captureStream(0);
            const rawTrack = stream.getVideoTracks()[0];
            const track = rawTrack as MediaStreamTrack & { requestFrame?: () => void };
            const candidates = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
            const mime = candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
            const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
            const parts: Blob[] = [];
            rec.ondataavailable = (e: BlobEvent) => { if (e.data && e.data.size) parts.push(e.data); };
            const t0 = performance.now();
            const times: number[] = [];
            const draw = () => {
              // 只采集 seek 目标窗口内的真实帧（captureStream(0) 仅在 requestFrame 时出帧），杜绝未就位前帧混入慢放片头。
              if (video.readyState >= 2 && video.currentTime >= startS - 0.05) {
                ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
                track.requestFrame?.();
                times.push(performance.now() - t0);
              }
            };
            draw();
            const timer = window.setInterval(draw, 50);
            const win = window as unknown as {
              __smDone?: () => boolean;
              __smStop?: () => Promise<{ b64: string; mime: string; wallMs: number; times: number[] }>;
            };
            win.__smDone = () => video.currentTime >= endS - 0.05 || video.ended;
            win.__smStop = () => new Promise((res, rej) => {
              clearInterval(timer);
              draw();
              rec.onstop = () => {
                const blob = new Blob(parts, { type: mime || 'video/webm' });
                const fr = new FileReader();
                fr.onload = () => {
                  const s = String(fr.result || '');
                  res({
                    b64: s.includes(',') ? s.slice(s.indexOf(',') + 1) : s,
                    mime: rec.mimeType || blob.type,
                    wallMs: performance.now() - t0,
                    times,
                  });
                };
                fr.onerror = () => rej(new Error('slow-motion blob read failed'));
                fr.readAsDataURL(blob);
              };
              rec.stop();
            });
            video.playbackRate = 0.25;
            rec.start(1000);
            void video.play().catch(reject);
            resolve();
          };

          video.addEventListener('loadeddata', () => {
            const seekAndStart = () => {
              video.removeEventListener('seeked', seekAndStart);
              seekAndStartSafe();
            };
            const seekAndStartSafe = () => {
              if ((window as unknown as { __smStarted?: boolean }).__smStarted) return;
              (window as unknown as { __smStarted?: boolean }).__smStarted = true;
              beginCapture();
            };
            const dur = video.duration;
            if (!Number.isFinite(dur)) {
              // MediaRecorder WebM 常见 duration=Infinity：先 seek 到极大时间触发 durationchange 归一化，再回 startS。
              const onDur = () => {
                if (!Number.isFinite(video.duration)) return;
                video.removeEventListener('durationchange', onDur);
                video.addEventListener('seeked', seekAndStart, { once: true });
                video.currentTime = startS;
              };
              video.addEventListener('durationchange', onDur);
              video.currentTime = 1e7;
              window.setTimeout(() => {
                video.removeEventListener('durationchange', onDur);
                video.addEventListener('seeked', seekAndStart, { once: true });
                video.currentTime = startS;
                window.setTimeout(seekAndStartSafe, 2500);
              }, 3000);
            } else {
              video.addEventListener('seeked', seekAndStart, { once: true });
              video.currentTime = startS;
              window.setTimeout(seekAndStartSafe, 3000);
            }
          }, { once: true });
          video.addEventListener('error', () => reject(new Error('1x clip video decode failed for slow-motion')), { once: true });
        });
      }, { b64: Buffer.from(clip1Bytes).toString('base64'), w: vp.width, h: vp.height, startS: startSec, endS: endSec });

      const wallStart = performance.now();
      while (performance.now() - wallStart < maxWallMs) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const done = await enc2Page.evaluate(() => {
          const w = window as unknown as { __smDone?: () => boolean };
          return w.__smDone ? w.__smDone() : false;
        }).catch(() => false);
        if (done) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const out = await enc2Page.evaluate(async () => {
        const w = window as unknown as { __smStop?: () => Promise<{ b64: string; mime: string; wallMs: number; times: number[] }> };
        if (!w.__smStop) throw new Error('slow-motion stop missing');
        return w.__smStop();
      });
      const bytes = new Uint8Array(Buffer.from(out.b64, 'base64'));
      const smFrames: ClipFrameTiming[] = out.times.map((t, i) => ({
        tMs: Math.max(0, t),
        scheduledMs: i * (1000 / nominalFps),
      }));
      if (bytes.byteLength < 512 || smFrames.length < 2) {
        throw new Error(`MediaRecorder slow-motion clip ${slowClipId} invalid output: bytes=${bytes.byteLength}, frames=${smFrames.length}`);
      }
      const wallMs = Math.max(1, Math.round(out.wallMs));
      ctx.capture!.beginClip(slowClipId, {
        speed: 0.25,
        simDurationMs: Math.round((endSec - startSec) * 1000),
        wallDurationMs: wallMs,
        frameArrivals: smFrames.length,
        nominalFps,
        leadInSimMs: Math.round(startSec * 1000),
        encoderMime: out.mime,
        source: 'true 0.25x slow-motion of the same real 1x WebM re-encoded in real wall time: <video playbackRate=0.25> drawn via drawImage into canvas.captureStream(0)+requestFrame into a fresh Chromium MediaRecorder (not metadata stretch)',
      });
      ctx.capture!.endClip(slowClipId, {
        bytes, mime: 'video/webm', frames: smFrames, nominalFps, speed: 0.25, startedAtMs: 0, endedAtMs: wallMs,
      });
      ctx.note(`clip ${slowClipId}: ${smFrames.length} real frame arrivals over ${wallMs}ms real wall covering source [${startSec.toFixed(2)}s, ${endSec.toFixed(2)}s] at 0.25x playbackRate`);
    } finally {
      await enc2Ctx.close().catch(() => undefined);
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
        await page.waitForTimeout(600);

        const bubble = page.locator('.dialogue-aside[data-open="true"]');
        // 持伞右手被占用（handsBusy('player')）：afternoon 本身 action='nod'，morning/evening/farewell/duck 的 wave/point 在 handsBusy 下也自动降级为 nod。
        const nodCues = new Set(['afternoon', 'morning', 'evening', 'farewell', 'duck']);
        const idleActivities = new Set(['walk', 'observe', 'rest', 'sit', 'greet', 'leave']);
        // timmy/brown/lucas 跟随的宠物贴近时优先说 pet（look 非点头），优先找其他居民避免非点头气泡触发 45s 全局问候冷却。
        const petCueIds = new Set(['timmy', 'brown', 'lucas']);
        let lastSeen = 'none';
        let lastSpokenWallMs = 0;
        const deadline = Date.now() + 360_000;
        const tapTownGround = async (wx: number, wy: number): Promise<boolean> => {
          const spot = await cleanTownGroundNear(page, wx, wy, 40);
          if (!spot) return false;
          const c = await worldToClient(page, '.town-2d-svg', spot.x, spot.y);
          if (!c) return false;
          await page.mouse.click(c.x, c.y);
          return true;
        };

        for (let attempt = 0; attempt < 16 && Date.now() < deadline; attempt += 1) {
          const me = await townPlayerWorld(page);
          const all = (await residentWorldPoints(page)).filter((n) => idleActivities.has(n.activity));
          const nonPet = all.filter((n) => !petCueIds.has(n.id));
          const pool = (nonPet.length ? nonPet : all).sort((a, b) =>
            Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
          if (!pool.length) {
            await page.waitForTimeout(1500);
            continue;
          }
          // 尊重全局问候 45s 冷却（session.elapsed 为可见时钟，留足余量）。
          const sinceSpoken = Date.now() - lastSpokenWallMs;
          if (lastSpokenWallMs > 0 && sinceSpoken < 50_000) {
            await page.waitForTimeout(Math.min(10_000, 50_000 - sinceSpoken));
          }

          const cand = pool[attempt % Math.min(pool.length, 8)]!;
          await frameForecourt(page, { x: cand.x, y: cand.y }).catch(() => undefined);
          const fresh = (await residentWorldPoints(page)).find((n) => n.id === cand.id) ?? cand;
          const offsets: ReadonlyArray<readonly [number, number]> = [[-46, 8], [46, 8], [0, 52], [-38, 36], [38, 36], [0, -50]];
          let approachSpot: Pt | null = null;
          for (const [dx, dy] of offsets) {
            const spot = await cleanTownGroundNear(page, fresh.x + dx, fresh.y + dy, 22);
            if (!spot) continue;
            const d = Math.hypot(spot.x - fresh.x, spot.y - fresh.y);
            if (d >= 26 && d <= 70) { approachSpot = spot; break; }
          }
          if (!approachSpot) continue;
          const c = await worldToClient(page, '.town-2d-svg', approachSpot.x, approachSpot.y);
          if (!c) continue;
          await page.mouse.click(c.x, c.y);

          let openedNonNod = false;
          let reclickAt = Date.now() + 2600;
          const innerDeadline = Date.now() + 10_000;
          while (Date.now() < innerDeadline) {
            const visible = await bubble.isVisible().catch(() => false);
            if (visible) {
              const cue = (await bubble.getAttribute('data-cue')) ?? '';
              const speaker = await bubble.getAttribute('data-speaker');
              const replies = await bubble.locator('.dialogue-aside-reply').count();
              lastSeen = `id=${cand.id} cue=${cue} speaker=${speaker} replies=${replies}`;
              if (nodCues.has(cue) && speaker === 'npc' && replies > 0) return {};
              openedNonNod = true;
              lastSpokenWallMs = Date.now();
              break;
            }
            if (Date.now() >= reclickAt) {
              reclickAt = Date.now() + 2600;
              await tapTownGround(approachSpot.x, approachSpot.y);
            }
            await page.waitForTimeout(320);
          }

          // 非点头气泡或超时未开：走开 >112 世界单位关闭气泡、脱离 AmbientGreetings near 范围重置接触记录，换下一个居民。
          await tapTownGround(fresh.x - 180, fresh.y + 110) || await tapTownGround(fresh.x + 180, fresh.y - 110);
          await page.waitForTimeout(openedNonNod ? 1200 : 900);
        }
        throw new Error(`nod_holding: did not reach a nod-yielding NPC aside while player holds umbrella (last=${lastSeen})`);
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
        // 与 supermarket.doc64.spec.ts「入职后取箱补货」同一真实前置：11:43 是 Sam 休息（11:40–12:00）时段，
        // 先真实买走 2 个番茄在货架留下没人补的缺口；货架全满时按 66 号规则拒发空单（NO_RESTOCK_NEEDED）。
        await openApp(page);
        await createCharacter(page);
        await dismissGuide(page);
        await goHomeZone(page, 'entryway');
        await wearStarterBackpack(page);
        await gotoScene(page, 'supermarket');
        await dismissRouteSticker(page);
        await expectMarketStations(page);
        const arrived = scaledTimeout('ACTOR_ARRIVED', 60_000);
        await buyMarketItems(page, [['tomato', 2]]);
        await closeAllDialogs(page);
        const tomatoStock = Number(await page.locator('[data-market-sku="tomato"]').getAttribute('data-stock'));
        expect(tomatoStock, 'stock_place: 购入 2 个番茄后货架应存在真实缺口').toBeLessThan(10);
        await openMarketCounterMenu(page);
        await tapPaginatedMenuButton(page, 'leo_hire');
        await expect(page.locator('[data-scene-status-slot]')).toContainText(/Employee|员工/, { timeout: arrived });
        // 入职释放顾客购物车并在 120ms 后重开阿阳菜单；若尚未重开则再开一次。
        await page.waitForTimeout(200);
        for (let hireTry = 0; hireTry < 3; hireTry += 1) {
          await openMarketCounterMenu(page);
          try {
            await tapPaginatedMenuButton(page, 'job_stock_clerk');
            break;
          } catch (err) {
            if (hireTry === 2) throw err;
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
          }
        }
        const targets = page.locator('[data-market-sku].is-task-target');
        await expect(targets.first()).toBeAttached({ timeout: arrived });
        const door = page.locator('[data-market-door="gate_warehouse"]');
        await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
        await door.tap({ timeout: arrived });
        await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'warehouse', { timeout: arrived });
        await borrowRestockTrolley(page);
        await expect(page.locator('.market-player .prop-trolley').first()).toBeAttached({ timeout: arrived });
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
          await expect(targets).toHaveCount(1, { timeout: arrived });
          id = (await targets.first().getAttribute('data-market-sku'))!;
        }
        await expect(box.first()).toBeVisible({ timeout: arrived });
        await page.keyboard.press('Escape');
        await door.tap({ timeout: arrived });
        await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'main', { timeout: arrived });
        const item = page.locator(`[data-market-sku="${id}"]`);
        await focusMarketSku(page, item);
        // 关键：不在 prepareBase 里点商品本体！ObjectMenu 单动作会走 direct 直接执行 restock_place（不弹 data-object-menu），
        // 导致上架在录像前就被消费完。只点货格附近的干净地面走近站位，且保证站位后 SKU 触控面仍有未被主角身体挡住的点击点。
        const pos = await item.evaluate((node: SVGGElement) => {
          const m = node.transform.baseVal.getItem(0).matrix;
          return { x: m.e, y: m.f };
        });
        let staged = false;
        for (const [dx, dy] of [[0, 92], [-56, 88], [56, 88], [0, -92], [-80, 64], [80, 64]] as const) {
          const wx = pos.x + dx, wy = pos.y + dy;
          if (!(await clearMarketGround(page, wx, wy))) continue;
          await tapMarketGround(page, wx, wy);
          const ok = await expect.poll(async () => {
            const p = await marketPlayerWorld(page);
            return Math.hypot(p.x - wx, p.y - wy);
          }, { timeout: scaledTimeout('ACTOR_ARRIVED', 35_000) }).toBeLessThan(32).then(() => true).catch(() => false);
          if (!ok) continue;
          await page.waitForTimeout(250);
          const here = await marketPlayerWorld(page);
          await panMarketTo(page, (pos.x + here.x) / 2, (pos.y + here.y) / 2);
          await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
          if (!(await cleanSkuHitPoint(page, id))) continue;
          const playerInFrame = await page.locator('.market-player').first().evaluate((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.left >= 20 && r.right <= window.innerWidth - 20 && r.top >= 64 && r.bottom <= window.innerHeight - 12;
          });
          if (playerInFrame) { staged = true; break; }
        }
        if (!staged) throw new Error(`stock_place: 未能把主角停在既能看到又能点击 SKU ${id} 的预备站位`);
        await expect(item).toBeInViewport();
        const beforeStock = Number(await item.getAttribute('data-stock'));
        await expect(box.first(), 'stock_place: 采样开始前主角仍应背着补货箱（上架须在采样中发生）').toBeVisible();
        return { skuId: id, beforeStock, menuSeen: false };
      }
      case 'fitting_cycle': {
        // 10:00 试衣预约窗口按服务端墙钟推进：每份录像与主采样各自用独立全新 09:59 服务端时钟，
        // 避免前一次预置+录像耗时把后一次的 10:00 预约窗口耗掉（否则 chloe 已离店、DOM 中无该节点）。
        const origin = await this.freshOrigin('09:59');
        await openApp(page, origin + SUB);
        await createCharacter(page);
        await dismissGuide(page);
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
        // 与 supermarket.doc65-doors 完全一致的已验证链路：买苹果和水并付款拿到 exitPermit（未付款顾客过不了 x=1792 的
        // gate_checkout_exit 到达 x=1834 的 cart_return 站位，这是上一轮 cart_return 90s 未还车的根因），再还车去女卫门。
        await openApp(page);
        await createCharacter(page, { bodyType: 'girl' });
        await dismissGuide(page);
        await goHomeZone(page, 'entryway');
        await wearStarterBackpack(page);
        await gotoScene(page, 'supermarket');
        await dismissRouteSticker(page);
        await expectMarketStations(page);
        const arrived = scaledTimeout('ACTOR_ARRIVED', 60_000);
        await buyAppleAndWater(page);
        await closeAllDialogs(page);
        await focusMarketStation(page, 'cart_return', 360);
        await tapMarketStation(page, 'cart_return');
        await expect(page.locator('.market-player .prop-cart-side, .market-player .prop-cart-up, .market-player .prop-cart-down'))
          .toHaveCount(0, { timeout: arrived });
        const threshold = MARKET_GATE_OPENINGS[AUTO_DOOR_GATE_ID];
        const room = page.locator('.market-scene-root');
        const doorGroup = page.locator(`[data-market-door="${AUTO_DOOR_GATE_ID}"]`);
        const panel = doorGroup.locator(`[data-sliding-door="${AUTO_DOOR_GATE_ID}"]`).first();
        // 不裸点远处地面（跨走廊落点可能不走）：完全按 doc65-doors 先点门进一次卫生间、再点门回到主厅，
        // 由 walkPlayerThroughDoor 的 routeMask 精确落在公共侧 after (2300,156) 站位（离门线 40u > releaseDistance 36，门会自然关闭）。
        await panMarketTo(page, threshold.before.x, 180);
        await doorGroup.tap({ timeout: arrived });
        await expect(room).toHaveAttribute('data-market-room', 'restroom_women', { timeout: arrived });
        await expect.poll(async () => (await marketPlayerWorld(page)).y, { timeout: arrived }).toBeLessThan(threshold.linePos);
        await doorGroup.tap({ timeout: arrived });
        await expect(room).toHaveAttribute('data-market-room', 'main', { timeout: arrived });
        await expect.poll(async () => (await marketPlayerWorld(page)).y, { timeout: arrived }).toBeGreaterThan(threshold.linePos);
        await expect.poll(async () => (await marketPlayerWorld(page)).y - threshold.linePos, { timeout: arrived }).toBeGreaterThan(38);
        await expect.poll(async () => Number(await panel.getAttribute('data-door-open').catch(() => '0')),
          { timeout: arrived }).toBeLessThan(5);
        await panMarketTo(page, threshold.after.x, 150);
        await page.waitForTimeout(200);
        expect(await cleanSelectorPoint(page, `[data-market-door="${AUTO_DOOR_GATE_ID}"]`), 'auto_door: 滑门在预备站位处应可干净点中').not.toBeNull();
        return { afterPt: { x: threshold.after.x, y: threshold.after.y } };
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
        // 真实鼠标 click 落在主角 [data-entity="player"] 内（roomEditor 点主角监听 click 打开玩家动作菜单）；
        // 玩家菜单 pageSize=3..4，Wave 在 PLAYER_MENU_ACTIONS 第 6 项（第 2 页），必须翻页查找。
        const playerPt = await cleanSelectorPoint(page, '.room-character[data-entity="player"]')
          ?? await cleanSelectorPoint(page, '[data-entity="player"]');
        if (!playerPt) throw new Error('wave: player element not found');
        let menuVisible = Boolean(await elementBox(page, '[data-oam-action]'));
        for (let tapTry = 0; tapTry < 3 && !menuVisible; tapTry += 1) {
          await page.mouse.click(playerPt.x, playerPt.y);
          for (let k = 0; k < 15 && !menuVisible; k += 1) {
            await page.clock.runFor(20);
            menuVisible = Boolean(await elementBox(page, '[data-oam-action]'));
          }
        }
        if (!menuVisible) throw new Error('wave: tapping player did not open player action menu');
        for (let p = 0; p < 6; p += 1) {
          const wbox = await elementBox(page, '[data-oam-action="wave"]');
          if (wbox) {
            prep.menuSeen = true;
            await page.mouse.click(wbox.x + wbox.width / 2, wbox.y + wbox.height / 2);
            break;
          }
          const nextBox = await elementBox(page, '[data-oam-next="true"]');
          if (!nextBox) break;
          await page.mouse.click(nextBox.x + nextBox.width / 2, nextBox.y + nextBox.height / 2);
          await page.clock.runFor(30);
        }
        if (!prep.menuSeen) throw new Error('wave: Wave action not found across pages of player menu');
        await page.clock.runFor(60);
        return;
      }
      case 'nod_holding': {
        const sel = '.dialogue-aside[data-open="true"] .dialogue-aside-reply';
        for (let i = 0; i < 60; i += 1) {
          const b = await elementBox(page, sel);
          if (b) {
            await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
            await page.clock.runFor(40);
            return;
          }
          await page.clock.runFor(50);
        }
        throw new Error('nod_holding: reply button not present at start');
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
        await page.mouse.click(c.x, c.y);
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
        // 采样开始后点经 elementFromPoint 验证干净的 SKU 触控面：单动作 direct 直达时主角走近后当场放箱；弹菜单则由 doMidStep 点 restock_place。
        const skuId = prep.skuId!;
        const pt = await cleanSkuHitPoint(page, skuId);
        prep.lastSkuClickMs = this.ctx.clock.tMs;
        if (pt) await page.mouse.click(pt.x, pt.y);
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
        // 与 supermarket.doc65-doors 同一真实触发：点车门本体让主角按门控规则走近穿门，门自动感应开合并回落关闭。
        const pt = await cleanSelectorPoint(page, `[data-market-door="${AUTO_DOOR_GATE_ID}"]`);
        if (pt) await page.mouse.click(pt.x, pt.y);
        else {
          const after = prep.afterPt!;
          const c = await worldToClient(page, '.market-2d-svg', after.x, after.y);
          if (!c) throw new Error('auto_door: neither door nor after point clickable');
          await page.mouse.click(c.x, c.y);
        }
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
              await page.mouse.click(c.x, c.y);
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
        // 未上架成功前：菜单开着就点 restock_place；菜单未开则每 1.5s 模拟时间重试点干净 SKU 触点（兼容 direct 直达与菜单两种路径）。
        if (!prep.placeTapDone) {
          const done = await page.evaluate((sku) => {
            const item = document.querySelector(`[data-market-sku="${sku}"]`);
            const stockVal = Number(item?.getAttribute('data-stock') ?? 0);
            const place = document.querySelector('[data-oam-action="restock_place"]');
            const placeRect = place?.getBoundingClientRect();
            const placeVis = Boolean(place && placeRect && placeRect.width > 0 && !place.hasAttribute('disabled'));
            const boxVis = Array.from(document.querySelectorAll('.market-player .prop-box')).some((e) => e.getBoundingClientRect().width > 0);
            return { placeVis, stockVal, px: placeRect ? placeRect.x + placeRect.width / 2 : 0, py: placeRect ? placeRect.y + placeRect.height / 2 : 0, boxVis };
          }, prep.skuId);
          if (done.stockVal > (prep.beforeStock ?? 0)) {
            prep.placeTapDone = true;
          } else if (done.placeVis && done.boxVis && simMs - (prep.lastPlaceClickMs ?? -10000) >= 400) {
            await page.mouse.click(done.px, done.py);
            prep.lastPlaceClickMs = simMs;
          } else if (!done.placeVis && simMs - (prep.lastSkuClickMs ?? 0) >= 1500) {
            prep.lastSkuClickMs = simMs;
            const pt = await cleanSkuHitPoint(page, prep.skuId!);
            if (pt) await page.mouse.click(pt.x, pt.y);
          }
        }
        return;
      }
      case 'bus_board': {
        // 直接点一个空座位（与 town.doc48 的 [data-transit-seat="A4"] 换座真实点击同一机制），不再先点地面过道以免停在走道上不坐下。
        if (!prep.seatTapDone && simMs >= 400) {
          const pt = await page.evaluate(() => {
            for (const id of ['A4', 'B4', 'A3', 'B3', 'A2', 'B2', 'A1', 'B1']) {
              const el = document.querySelector(`[data-transit-seat="${id}"]`);
              if (!el) continue;
              const occ = el.getAttribute('data-occupant');
              if (occ && occ !== '') continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
            return null;
          });
          if (pt) {
            await page.mouse.click(pt.x, pt.y);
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
  return page.evaluate(({ sku, bus, doorId }) => {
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

    const door = document.querySelector(`[data-market-door="${doorId}"] [data-sliding-door="${doorId}"]`) as SVGGElement | null;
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
  }, { sku: skuId, bus: busId, doorId: AUTO_DOOR_GATE_ID });
}
