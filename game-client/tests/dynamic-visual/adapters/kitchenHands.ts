import type { PlaywrightCaptureSink } from '../capture/playwrightSink';
import type { CDPSession, Page } from '@playwright/test';
import { HOME_DISH_MAP } from '../../../../shared/inventory/inventory';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { CaseDef, FrameSample, RunContext, ScenarioAdapter } from '../core/types';
import { KITCHEN_HANDS_ADAPTER } from '../scenarios/doc66KitchenHands';
import { expect, goHomeZone, gotoScene, saveUntil, tapHomeProp } from '../../e2e/helpers';
import { purchaseFashionItems } from '../../e2e/boutique/purchase';
import { pickCompactPanelItem } from '../../e2e/domains/homeWardrobe';
import { openFridgeForDish, openStageForDish } from '../../e2e/domains/kitchen66Fixture';

async function wearSampleClothing(page: Page, costume: unknown): Promise<void> {
  const sweaterId = costume === 'short' ? 'top_plain_star' : 'top_sweater_cable';
  const gloves = costume === 'gloved';
  const glovesId = 'gloves_white';
  if (costume !== 'short') {
    await gotoScene(page, 'boutique');
    const paid = await purchaseFashionItems(page, gloves ? [sweaterId, glovesId] : [sweaterId]);
    expect(paid).toBe(gloves ? 18 : 14);
    await gotoScene(page, 'home');
  }
  await goHomeZone(page, 'bedroom');
  await tapHomeProp(page, 'wardrobe');
  const wardrobe = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await expect(wardrobe).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await pickCompactPanelItem(wardrobe, 'top', sweaterId, /Wear/);
  if (gloves) {
    if (!(await wardrobe.isVisible())) await tapHomeProp(page, 'wardrobe');
    await pickCompactPanelItem(wardrobe, 'gloves', glovesId, /Wear/);
  }
  await saveUntil(page, (s) => {
    const outfit = s.profile?.outfit as Record<string, unknown> | undefined;
    return outfit?.top === sweaterId && (!gloves || outfit.gloves === glovesId);
  },
    'Kitchen trace captured after wearing the requested sleeves and gloves');
}

type XY = { x: number; y: number };
type Touch = { at: number; type: 'touchStart' | 'touchMove' | 'touchEnd'; point: XY };
function gesture(testCase: CaseDef, egg?: [XY, XY]): Touch[] {
  const events: Touch[] = [];
  const center = { x: 590, y: 416 };
  const stroke = (at: number, duration: number, a: XY, b: XY, count: number, hold = 0) => {
    events.push({ at, type: 'touchStart', point: a });
    for (let i = 1; i <= count; i++) events.push({ at: at + duration*i/count, type: 'touchMove',
      point: { x: a.x + (b.x-a.x)*i/count, y: a.y + (b.y-a.y)*i/count } });
    events.push({ at: at + duration + hold + 35, type: 'touchEnd', point: b });
  };
  const tap = (at: number, x: number, y: number) => stroke(at, 70, { x, y }, { x, y }, 0);
  switch (testCase.actionId) {
    case 'fridge':
      if (!egg) throw new Error('Missing projected egg source and tray');
      stroke(140, 320, egg[0], egg[1], 12);
      break;
    case 'crack':
      tap(140, 590, 313);
      tap(375, 590, 313);
      stroke(620, 360, { x: 590, y: 380 }, { x: 680, y: 325 }, 10);
      tap(1150, 590, 380);
      break;
    case 'cut':
      [530,590,650].forEach((x,i) => stroke(140 + 365*i, 250, { x, y: 356 }, { x, y: 460 }, 7));
      break;
    case 'scoop': stroke(140, 670, center, { x: 1009, y: 425 }, 20); break;
    case 'pour': stroke(140, 210, center, { x: 590, y: 496 }, 6, 1350); break;
    case 'stir': {
      // 与 cookStage.zoom() 同一规则：whisk 在 bowl 上工位按 1.3 缩放坐标，屏幕半径乘回 1.3 才落在工位有效半径 36..152 中段。
      const dishId = String(testCase.parameters.dish);
      const step = kitchenSteps(dishId).find(s => s.id === String(testCase.parameters.stepId));
      const zoom = step?.tool === 'whisk' && step?.station === 'bowl' ? 1.3 : 1;
      const radius = 96 * zoom;
      const direction = testCase.parameters.side === 'left' ? -1 : 1;
      const degrees = Number(testCase.parameters.degrees);
      // 屏幕指针按 1/64 CSS px 量化，高负载机合并 touchMove 时若连续点角差 >75° 会被规则丢弃且 prevAngle 不更新而连锁失步；
      // 每步 8°（合并 8 个点仍 <75°）并多转 30° 余量，规则上限 maxAngle 自行封顶，touchEnd 保持在片长预算内。
      const targetDegrees = Math.ceil((degrees + 30) / 8) * 8;
      const steps = targetDegrees / 8;
      for (let i = 0; i <= steps; i++) {
        const angle = i * 8;
        const rad = direction * angle * Math.PI / 180;
        events.push({ at: 140 + i * 20, type: angle === 0 ? 'touchStart' : 'touchMove',
          point: { x: center.x + radius * Math.cos(rad), y: center.y + radius * Math.sin(rad) } });
      }
      events.push({ at: 140 + steps * 20 + 40, type: 'touchEnd', point: events.at(-1)!.point });
      break;
    }
    default: throw new Error('Missing real gesture for ' + testCase.id);
  }
  return events;
}

export class LiveKitchenHands implements ScenarioAdapter {
  readonly id = KITCHEN_HANDS_ADAPTER;
  readonly version = '2.0.0';
  readonly mode = 'scene';
  readonly capabilities = {
    supportedKinds: ['human'], supportedActions: ['cut', 'pour', 'stir', 'crack', 'fridge', 'scoop'],
    supportedTimelines: ['transition'], probes: ['state'],
  } as const;
  private ctx!: RunContext;
  private sink!: PlaywrightCaptureSink;
  attachSink(sink: PlaywrightCaptureSink) { this.sink = sink; }
  private input?: CDPSession;
  private previousMs = 0;
  private actions: Touch[] = [];
  private next = 0;
  private lastPoint?: XY;
  private sample!: CaseDef;
  private lastCutTapMs = -1;
  private paused = false;
  private readonly observed = new Set<string>();
  constructor(private readonly page: Page) {}

  async setup(testCase: CaseDef, _signal: AbortSignal, ctx?: RunContext): Promise<void> {
    if (!ctx?.capture) throw new Error('Kitchen capture sink is required');
    this.ctx = ctx;
    this.sample = testCase;
    const { side, costume, stepId, motion } = testCase.parameters;
    const dish = HOME_DISH_MAP.get(String(testCase.parameters.dish));
    if (!dish) throw new Error('Unknown recipe in kitchen visual matrix');
    await this.page.emulateMedia({ reducedMotion: motion === 'reduced' ? 'reduce' : 'no-preference' });
    await this.page.clock.install();
    const beforeShopping = (page: Page) => wearSampleClothing(page, costume);
    if (testCase.actionId === 'fridge') {
      await openFridgeForDish(this.page, dish.key, Object.entries(dish.ingredients), { beforeShopping, storeInFridge: true });
      if (side === 'left') await this.page.locator('[data-kitchen-handedness]').tap();
      await expect(this.page.locator('[data-kitchen-handedness]')).toHaveAttribute('data-kitchen-handedness', String(side));
      const centerOf = (selector: string) => this.page.locator(selector).first().evaluate(node => {
        const r = node.getBoundingClientRect();
        if (!r.width || !r.height) throw new Error('Invisible egg endpoint');
        return { x: r.x + r.width/2, y: r.y + r.height/2 };
      });
      this.actions = gesture(testCase, [await centerOf('[data-source-stack][data-sku="egg"]:enabled'), await centerOf('[data-tray-slot="egg"]')]);
    } else {
      await openStageForDish(this.page, dish.key, Object.entries(dish.ingredients), { beforeShopping });
      const stage = this.page.locator('.k66-overlay');
      if (side === 'left') {
        await stage.locator('[data-k66-recipe]').tap();
        await stage.locator('[data-k66-toggle-hand]').tap();
        await stage.getByRole('button', { name: /Back to cooking/ }).tap();
      }
      await expect(stage).toHaveAttribute('data-kitchen-handedness', String(side));
      // Assistance only prepares the exact recorded step. No assist inside the timeline.
      for (let i = 0; await stage.getAttribute('data-k66-step-id') !== stepId; i++) {
        if (i >= 125 || await stage.getAttribute('data-k66-action') === 'plate') throw new Error('Cannot reach ' + stepId);
        await stage.locator('[data-k66-assist]').tap();
      }
      await expect(stage).toHaveAttribute('data-k66-action', testCase.actionId);
      this.actions = await stage.locator('.k66-art').evaluate((world: SVGSVGElement, events) => {
        const m = world.getScreenCTM();
        if (!m) throw new Error('Kitchen SVG lacks a transform');
        return events.map(e => {
          const p = new DOMPoint(e.point.x, e.point.y).matrixTransform(m);
          return { ...e, point: { x: p.x, y: p.y } };
        });
      }, gesture(testCase));
    }
    this.input = await this.page.context().newCDPSession(this.page);
    await this.page.clock.pauseAt(await this.page.evaluate(() => Date.now() + 140));
    this.paused = true;
  }

  async start(): Promise<void> {}

  async step(): Promise<void> {
    const now = Math.round(this.ctx.clock.tMs);
    const advanceTo = async (ms: number) => {
      if (ms > this.previousMs) await this.page.clock.runFor(ms - this.previousMs);
      this.previousMs = ms;
    };
    while (this.next < this.actions.length && this.actions[this.next].at <= now) {
      const { at, type, point } = this.actions[this.next++];
      await advanceTo(Math.round(at));
      this.lastPoint = point;
      await this.input!.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ ...point, id: 1 }] });
    }
    if (this.sample.actionId === 'cut' && now >= 1280 && now - this.lastCutTapMs >= 120) {
      const finish = this.page.locator('[data-k66-finish-cut]');
      // 按钮在收刀完成（done）后自动隐藏；若上一次点击因输入队列未结算（pointer.active）被忽略，按钮仍可见则按间隔安全补点。
      if (await finish.isVisible()) {
        this.lastCutTapMs = now;
        const r = (await finish.boundingBox())!;
        await this.page.touchscreen.tap(r.x + r.width/2, r.y + r.height/2);
      }
    }
    await advanceTo(now);
  }

  async observe(): Promise<FrameSample> {
    const { clock, capture } = this.ctx;
    const fridge = this.sample.actionId === 'fridge';
    const stageRoot = this.page.locator(fridge ? '.fridge66' : '.k66-overlay');
    const state = await stageRoot.evaluate((stage, { side, fridge, stepId }) => {
      const world = stage.querySelector<SVGSVGElement>(fridge ? '.fridge66-gesture' : '.k66-art');
      const inverse = world?.getScreenCTM()?.inverse();
      if (!inverse) throw new Error('Missing visible workbench transform');
      const local = (marker: SVGCircleElement) => {
        const matrix = marker.getScreenCTM();
        if (!matrix) throw new Error('Detached hand probe');
        const p = new DOMPoint(marker.cx.baseVal.value, marker.cy.baseVal.value).matrixTransform(matrix).matrixTransform(inverse);
        return { x: p.x, y: p.y };
      };
      const anchors = [...stage.querySelectorAll<SVGCircleElement>('[data-k67-grip]')]
        .filter(marker => marker.closest('[display="none"]') === null)
        .map(marker => ({ id: marker.dataset.k67Grip!, ...local(marker) }));
      const primary = anchors.find(p => p.id === side);
      const held = stage.getAttribute('data-grab') === 'true';
      const handle = stage.querySelector<SVGCircleElement>(fridge ? '[data-k67-held-anchor]' : '[data-k66-tool] [data-k67-handle]');
      const grip = handle ? local(handle) : null;
      const gap = primary && grip ? Math.hypot(primary.x - grip.x, primary.y - grip.y) : null;
      const sleeve = stage.querySelector<SVGElement>('[data-k66-arms]');
      const front = stage.querySelector<SVGElement>('[data-k66-fingers]');
      const covers = Boolean(handle && sleeve && front && (sleeve.compareDocumentPosition(handle) & Node.DOCUMENT_POSITION_FOLLOWING)
        && (handle.compareDocumentPosition(front) & Node.DOCUMENT_POSITION_FOLLOWING));
      const armMetrics = anchors.map(({ id }) => {
        const points = (key: string) => {
          const d = stage.querySelector(`[data-k67-${key}="${id}"]`)?.getAttribute('d');
          if (!d || !d.startsWith('M') || !d.endsWith('Z')) throw new Error('Missing linear arm outline ' + key);
          const values = d.slice(1,-1).split('L').map(pair => pair.trim().split(/[ ,]+/).map(Number));
          if (values.length !== 6 || values.some(v => v.length !== 2 || !v.every(Number.isFinite))) throw new Error('Invalid outline');
          return values.map(([x,y]) => ({ x,y }));
        };
        // Both exported paths are six straight segments. Test the projected directed
        // widths, not the marker distance between a short sleeve and the wrist.
        const arm = points('arm');
        const cloth = points('cloth');
        const mid = (p: XY, q: XY) => ({ x: (p.x+q.x)/2, y: (p.y+q.y)/2 });
        const elbow = mid(arm[0],arm[5]), wrist = mid(arm[2],arm[3]);
        const length = Math.hypot(wrist.x-elbow.x,wrist.y-elbow.y);
        const tangent = { x: (wrist.x-elbow.x)/length, y: (wrist.y-elbow.y)/length };
        const normal = { x: -tangent.y, y: tangent.x };
        const project = (p: XY, axis: XY) => (p.x-elbow.x)*axis.x+(p.y-elbow.y)*axis.y;
        const widths = (p: XY[]) => [0,1,2].map(i => project(p[i],normal)-project(p[5-i],normal));
        const seam = mid(cloth[2],cloth[3]);
        const samples = Array.from({ length: 9 }, (_, i) => {
          const alpha = (i+1)/10;
          const f = alpha < .55 ? alpha/.55 : (alpha-.55)/.45;
          const a = alpha < .55 ? 0 : 1;
          const w = widths(arm);
          return (w[a]*(1-f)+w[a+1]*f) / (a ? 80-26*f : 104-24*f);
        });
        const legal = [arm,cloth].every(p => widths(p).every(w => w > 0) &&
          [0,1].every(i => project(p[i+1],tangent)>project(p[i],tangent)
            && project(p[4-i],tangent)>project(p[5-i],tangent)));
        return { id, legal, minWidthRatio: Math.min(...samples),
          gap: Math.max(0, project(seam,tangent) - length - 2) };
      });
      const step = stage.getAttribute('data-k66-step-id');
      const complete = fridge ? !!stage.querySelector('[data-tray-stack][data-sku="egg"]') : !!step && step !== stepId;
      const box = handle?.getBoundingClientRect();
      const contact = box ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : null;
      const material = [...stage.querySelectorAll('[data-k67-surface],[data-k67-liquid],[data-tray-stack]')].map(node =>
        ['data-k67-sku','data-k67-surface','data-k67-form','data-k67-liquid','data-k67-fraction','data-sku']
          .map(key => node.getAttribute(key)).filter(Boolean).join('/'));
      return { anchors, held, gap, grip, covers, contact, material, visible: anchors.length, armMetrics, complete, step,
        glove: sleeve?.dataset.k66Gloves ?? null, sleeve: sleeve?.dataset.k66SleeveLength ?? null,
        progress: Number(stage.getAttribute('data-k66-progress')) };
    }, { side: this.sample.parameters.side, fridge, stepId: this.sample.parameters.stepId });
    const events: string[] = [];
    const record = (name: string) => {
      if (!this.observed.has(name)) { this.observed.add(name); events.push(name); }
    };
    if (state.held) record('grabbed');
    if (state.held && state.gap !== null && state.gap <= 3 && state.covers) record('grip_contact');
    if (!state.held && this.next === this.actions.length && this.observed.has('grabbed')) record('released');
    if (state.complete) record('step_complete');
    const viewport = this.sink.cssViewport;
    const detail = state.held && state.contact && clock.tick % 4 === 0 ? {
      rect: { x: Math.max(0, Math.min(viewport.width - 360, state.contact.x - 180)),
        y: Math.max(0, Math.min(viewport.height - 280, state.contact.y - 140)),
        width: 360, height: 280, space: 'css-px' as const },
      label: 'grip', scale: 2 as const,
    } : undefined;
    const shot = await this.sink.shootFrame({ frame: clock.tick, continuous: true, detail });
    const frame = capture!.saveFrame(this.sink.frameRequest(shot, { frame: clock.tick, tMs: clock.tMs }));
    return {
      frame: clock.tick, tMs: clock.tMs, events,
      anchors: state.anchors.map(p => ({ id: p.id, ownerId: p.id, p: { x: p.x, y: p.y, space: 'svg' }, visible: true })),
      state: { ...state, input: this.lastPoint ?? null, target: this.sample.parameters.stepId }, artifactId: frame.id,
    };
  }

  async reset(): Promise<void> { if (this.paused) await this.page.clock.resume(); }
  async dispose(): Promise<void> { await this.input?.detach(); }
}
