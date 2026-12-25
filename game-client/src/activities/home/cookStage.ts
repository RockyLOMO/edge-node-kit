import type { Game } from '../../game';
import { HOME_DISH_MAP, resolveSupermarketSku, type DishLook, type KitchenSession } from '../../../../shared/inventory/inventory';
import { kitchenSteps, type KitchenStep } from '../../../../shared/kitchen/kitchenRecipes';
import { advanceWorkbench, createWorkbench, type WorkbenchInput, type WorkbenchState } from '../../core/interaction/workbench';
import { createKitchenPresentation, kitchenControls, splitTransfer, type VisualBatch } from '../../core/interaction/kitchenPresentation';
import { safeKnifeSupport, surfaceContact, toolGripPoint } from '../../core/interaction/handGeometry';
import { crackedShell, drawMaterial, eggPlane, eggShellGrip, pourStream, sideBoard, sidePlate, soupPlane, transferArt } from '../../renderers/kitchen/materials';
import { defaultArrangement as basePoints, dishFrame, dishPiecePosition, renderDishSVG, renderKitchenFood } from '../../renderers/kitchen/foodStages';
import { kitchenBackground, kitchenCenter, lidGrip, potLid, renderKitchenStation, renderKitchenTray, stationSupport, stoveKnob } from '../../renderers/kitchen/stations';
import { jugLiquid, kitchenUtensil, type ToolGrip } from '../../renderers/kitchen/utensils';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { motionOn, toast } from '../../ui/feedback';
import { createFirstPersonHands, type HandContact } from '../../ui/interaction/firstPersonHands';
import { bindWorkbenchPointer, type WorkbenchPoint, type WorkbenchPointerSample } from '../../ui/interaction/workbenchPointer';
import { createKitchenCelebration, preloadKitchenCelebration } from '../../ui/motion/celebration';
import { createKeyframeSampler, createWorkbenchMotion, preloadWorkbenchMotion } from '../../ui/motion/workbenchMotion';
import { ORIENTATION_PAUSE_EVENT } from '../../ui/platform/orientationGuard';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import { setAttrIfChanged } from '../../ui/scene/rendering/sceneRenderer';
import { SceneScope } from '../../ui/scope';
import '../../styles/kitchen/kitchen66.css';

export interface CookStageProgress {
  readonly completedIds: readonly string[];
  readonly look: DishLook;
}
export type CookStageDestination = 'table' | 'fridge' | 'bag';
export interface CookStageSubmission extends CookStageProgress {
  readonly dest: CookStageDestination;
}
export type CookStageReceipt =
  | { readonly ok: true; readonly eventId?: string; readonly firstTime: boolean; readonly replayed: boolean }
  | { readonly ok: false; readonly messageEn: string; readonly messageZh: string; readonly checkResult?: boolean };

export interface CookStageOptions {
  readonly game: Game;
  readonly parent: HTMLElement;
  readonly scope: SceneScope;
  readonly runtime: Pick<SceneRuntime, 'onTick' | 'onCommit'>;
  readonly session: KitchenSession;
  readonly ingredientIds: readonly string[];
  readonly night?: boolean;
  readonly leftHanded?: boolean;
  readonly onHandChange?: (left: boolean) => void;
  readonly progress?: CookStageProgress;
  readonly onProgress?: (progress: CookStageProgress) => void;
  readonly onCook: (input: CookStageSubmission) => Promise<CookStageReceipt>;
  readonly onExit: (mode: 'later' | 'return' | 'served', dest?: CookStageDestination) => void | Promise<void>;
}

const center = kitchenCenter;
const ns = 'http://www.w3.org/2000/svg';
const group = () => document.createElementNS(ns, 'g');
function validatedLook(value?: DishLook): DishLook {
  const plate = value?.plate;
  const clamp = (n: number) => Math.round(Math.max(0, Math.min(100, n)));
  return {
    plate: plate === 1 || plate === 2 ? plate : 0,
    pieces: value?.pieces === 6 ? 6 : 4,
    mix: value?.mix === 1 ? 1 : 0,
    browning: value?.browning === 1 ? 1 : 0,
    water: value?.water === 1 ? 1 : 0,
    points: Array.isArray(value?.points)
      ? value.points.slice(0, 6).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)).map(p => ({ x: clamp(p.x), y: clamp(p.y) }))
      : [],
  };
}
const servingBox = { width: 455, height: 400, x: 363, y: 210 };
const servingScale = Math.min(servingBox.width / dishFrame.width, servingBox.height / dishFrame.height);
const servingOrigin = {
  x: servingBox.x + (servingBox.width - dishFrame.width * servingScale) / 2,
  y: servingBox.y + (servingBox.height - dishFrame.height * servingScale) / 2,
};
const directions: Record<string, readonly [string, string, string]> = {
  take: ['Pick up / place', '拿起 / 放下', 'M150 383Q318 287 515 412m-44-8 44 8-17-34'],
  wash: ['Wash a spot', '洗一处', 'M540 380q51-35 106 1q-43 42-105 18'],
  cut: ['Cut one line', '切一刀', 'M540 350v143M590 350v143M640 350v143'],
  crack: ['Tap / open / set aside', '碰 / 掰 / 放', 'M520 391Q590 353 659 391M647 407h79'],
  stir: ['Turn one quarter', '转四分之一圈', 'M693 416a103 88 0 1 1-26-59m-24 0 25 1-3-26'],
  pour: ['Pour a little', '倒一点', 'M513 313Q611 267 698 355m-29-9 29 9-8-31'],
  peel: ['Peel one strip', '削下一条', 'M553 333l-8 136m46-136v136m38-136 8 136'],
  spread: ['Spread one area', '抹一块', 'M512 354H670V419H512V485H669'],
  rotate: ['Turn it', '扭一下', 'M660 431a72 72 0 0 1-139 4'],
  squeeze: ['Press once', '压一次', 'M478 418h64m95 0h67m-64-13-13 13 13 13m-100-26 13 13-13 13'],
  knead: ['Push / pull', '推 / 拉', 'M557 470V350m34 0v120m-48-104 14-16 14 16m7 89 13 15 13-15'],
  flip: ['Slide / lift', '铲 / 翻', 'M650 477Q564 473 582 350m-18 26 18-26 12 26'],
  place: ['Pick up / place', '拿起 / 放下', 'M148 382Q294 280 532 408m-43-7 43 7-18-28'],
  heat: ['Cook the next part', '继续料理', 'M491 419h197m-28-15 28 15-28 15'],
  blend: ['Blend a little', '搅打一会儿', 'M567 564h46m-23-23v46'],
  scoop: ['Scoop / place', '舀起 / 放下', 'M552 416Q717 290 982 442m-45-8 45 8-17-30'],
};
const defaultDirection = ['Try it', '试一下', ''] as const;

const destinations: ReadonlyArray<readonly [CookStageDestination, string, string]> = [
  ['table', 'Serve at the table', '端上餐桌'],
  ['fridge', 'Chill in the fridge', '存进冰箱'],
  ['bag', 'Pack a lunch', '装便当'],
];

function trayPoint(index: number): WorkbenchPoint {
  return { x: 116 + (index % 2) * 104, y: 337 + Math.floor(index / 2) * 88 };
}

function dishPoint(point: WorkbenchPoint): { x: number; y: number } {
  const x = ((point.x - servingOrigin.x) / servingScale - dishFrame.x) / dishFrame.rx;
  const y = ((point.y - servingOrigin.y) / servingScale - dishFrame.y) / dishFrame.ry;
  const factor = Math.max(1, Math.hypot(x, y) / .86);
  return { x: Math.round(50 + x * 50 / factor), y: Math.round(50 + y * 50 / factor) };
}

export function preloadCookStageEffects(): void {
  void preloadWorkbenchMotion();
  void preloadKitchenCelebration();
}

export interface CookStageHandle { readonly root: HTMLElement; dispose(): void }

export function mountCookStage(opts: CookStageOptions): CookStageHandle {
  const { game, parent, session } = opts;
  const scope = new SceneScope();
  const characterId = game.s.profile.characterId;
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const siblings = new Map<HTMLElement, boolean>();
  const dispose = opts.scope.own(() => scope.dispose());
  const id = session.recipeKey?.replace(/^home:/, '') ?? '';
  const recipe = HOME_DISH_MAP.get(id);
  const steps = kitchenSteps(id);
  const model = createKitchenPresentation(session, opts.ingredientIds);
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);
  const root = h('section', {
    class: 'k66-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Cooking workbench 双手料理台',
    'data-home-kitchen': 'true', 'data-kitchen-view': 'cook', 'data-k66-session': session.id,
  });
  const frame = h('div', { class: 'k66-canvas' });
  const world = svgNode(`<svg xmlns="${ns}" viewBox="0 0 1180 820" class="k66-art" aria-hidden="true">
    ${kitchenBackground(Boolean(opts.night))}

  </svg>`);
  const leftTray = group();
  const rightTray = group();
  const stationGround = group();
  const stationBack = group();
  const mainFood = group();
  const presentation = group();
  presentation.dataset.k66Presentation = 'true';
  const toolArt = group();
  const workEnd = group();
  const liquidFront = group();
  const foreTool = group();
  const heldFood = group();
  const toolLayer = group();
  const stationFront = group();
  const lidGlass = group();
  const lidHandle = group();
  const lid = potLid();
  lidGlass.innerHTML = lid.glass;
  lidHandle.innerHTML = lid.knob;
  lidGlass.setAttribute('pointer-events', 'none');
  lidHandle.setAttribute('pointer-events', 'none');
  const guide = group();
  const hitLayer = group();
  const hands = createFirstPersonHands(world, { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit }, game.content);
  toolArt.dataset.k66Tool = 'true';
  heldFood.setAttribute('pointer-events', 'none');
  heldFood.dataset.k66HeldFood = 'true';
  toolLayer.append(heldFood, toolArt);
  workEnd.append(foreTool);
  guide.setAttribute('pointer-events', 'none');
  world.append(leftTray, rightTray, stationGround, stationBack, mainFood, presentation, workEnd, liquidFront, stationFront,
    lidGlass, hands.backLayer, lidHandle, toolLayer, hands.frontLayer, guide, hitLayer);

  const top = h('header', { class: 'k66-top' });
  const button = (text: Node | string, onClick: () => void, extra: Record<string, unknown> = {}) =>
    h('button', { type: 'button', class: 'k66-control', ...extra, onclick: onClick }, text) as HTMLButtonElement;
  const back = button('‹', () => setSheet('exit'), { class: 'k66-control k66-back', 'aria-label': 'Back 返回', 'data-k66-back': 'true' });
  const recipeButton = button(svgNode(renderDishSVG(id)), () => setSheet('recipe'), {
    class: 'k66-control k66-recipe-button', 'aria-label': 'Recipe 食谱', 'data-k66-recipe': 'true',
  });
  const speakButton = button('', () => speak(true), { class: 'k66-control k66-speech', 'data-k66-speech': 'true' });
  const progressBar = h('div', { class: 'k67-stamps', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': steps.length, 'aria-label': 'Step progress 工序进度' });
  const progressCount = h('span', { 'aria-live': 'polite' });
  const choices = h('div', { class: 'k66-options' });
  const hint = h('p', { class: 'k66-hint', role: 'status' });
  const help = button(label('Show me', '看示范'), () => demonstrate(), { class: 'k66-control k66-help', 'data-k66-help': 'true' });
  const assist = button('', () => assistNext(), { class: 'k66-control k66-assist', 'data-k66-assist': 'true' });
  const stove = button('', toggleStove, { class: 'k66-control kitchen-stove', 'data-kitchen-stove': '', hidden: true });
  stove.style.left = `${100 * stoveKnob.x / 1180}%`;
  stove.style.top = `${100 * stoveKnob.y / 820}%`;
  const finishCut = button(label('Done cutting', '切好了'), () => {
    if (pointer.active || !workbench?.canFinish || workbench.action !== 'cut') return;
    applyInput({ type: 'tap', at: clock, x: 0, y: 0 });
    if (workbench.done) completeStep();
  }, { class: 'k66-control k66-finish-cut', 'data-k66-finish-cut': 'true', hidden: true });
  const handToggle = button('', () => {
    if (pointer.active || pending) return;
    leftHanded = !leftHanded;
    opts.onHandChange?.(leftHanded);
    paintHandToggle();
    paintStation();
    idleHands();
  }, {
    class: 'k66-control k66-hand-toggle', 'data-k66-toggle-hand': 'true',
  });
  const sheet = h('div', { class: 'k66-sheet' });
  const card = h('div', { class: 'k66-sheet-card' });
  sheet.append(card);
  top.append(back, recipeButton, speakButton, h('div', { class: 'k66-progress' }, progressCount, progressBar), choices);
  frame.append(world, top, hint, help, stove, assist, finishCut);
  root.append(frame);

  let completedIds = [...(opts.progress?.completedIds ?? [])];
  if (completedIds.some((key, n) => completedIds.indexOf(key) !== n || !steps.some((node) =>
    node.id === key && node.requires.every((r) => completedIds.indexOf(r) >= 0 && completedIds.indexOf(r) < n)
  ))) completedIds = [];
  let look = validatedLook(completedIds.length ? opts.progress?.look : undefined);
  let step: KitchenStep | undefined;
  let workbench: WorkbenchState | undefined;
  let checkpoint: WorkbenchState | undefined;
  let clock = 0;
  let idleSince = 0;
  let demoSince: number | undefined;
  let demonstrated = false;
  let lastVoice = '';
  let voiceVariant: 'a' | 'b' = 'a';
  const announced = new Map<KitchenStep['action'], 'a' | 'b'>();
  let leftHanded = opts.leftHanded ?? false;
  let previousTrigger: HTMLElement | undefined;
  let activeSheet: 'recipe' | 'exit' | 'serve' | null = null;
  let paused = false;
  let pending = false;
  let resultUnknown = false;
  let result: CookStageReceipt & { ok: true } | undefined;
  let submitted: CookStageSubmission | undefined;
  let saveAt = 0;
  let assistCount = 0;
  let selectedMaterial = false;
  let shownHelp = false;
  let grasp: WorkbenchPointerSample | undefined;
  let paintedGrasp: WorkbenchPointerSample | undefined;
  let scene = model.replay(completedIds, look.pieces);
  let controls: ReturnType<typeof kitchenControls> | undefined;
  let suspended = scene.heated;
  let flame: SVGElement | null = null;
  let dial: SVGElement | null = null;
  let jugFill: SVGElement | null = null;
  const liftDuration = 480;
  const slide = createKeyframeSampler(liftDuration, [
    { phase: 0, value: 0 }, { phase: .2, value: 0 }, { phase: .82, value: .91 }, { phase: 1, value: 1 },
  ]);
  const raise = createKeyframeSampler(liftDuration, [
    { phase: 0, value: 0 }, { phase: .33, value: -105 }, { phase: .7, value: -143 }, { phase: 1, value: -124 },
  ]);
  const flicker = createKeyframeSampler(630, [
    { phase: 0, value: 1 }, { phase: .23, value: .88 }, { phase: .55, value: 1.07 },
    { phase: .77, value: .92 }, { phase: 1, value: 1 },
  ]);
  scope.own(() => { slide.dispose(); raise.dispose(); flicker.dispose(); });
  let lidMotion: { start: number; opening: boolean } | undefined;
  let liftMs = 0;
  let lidContact: HandContact | undefined;
  let dirtyFood = false;
  const foodMarkup = new Map<Element,string>();
  function updateArt(node: Element, markup: string) {
    if (foodMarkup.get(node) === markup) return;
    foodMarkup.set(node, markup);
    node.innerHTML = markup;
  }
  let placementIndex = -1;
  let pointPreview: { x: number; y: number } | undefined;
  const motion = createWorkbenchMotion(root, scope, () => clock);
  const celebration = createKitchenCelebration(root, scope);

  function setHint(en = '', zh = ''): void { mount(hint, en ? label(en, zh) : null); }

  function emitProgress(): void { opts.onProgress?.({ completedIds: [...completedIds], look: structuredClone(look) }); }

  function paintHandToggle(): void {
    mount(handToggle, leftHanded ? label('Left hand', '左手操作') : label('Right hand', '右手操作'));
    root.dataset.kitchenHandedness = leftHanded ? 'left' : 'right';
    handToggle.setAttribute('aria-pressed', leftHanded ? 'true' : 'false');
  }

  function speak(force = false): void {
    if (!step || !game.resolveVoiceSettings().actionVoice || !force && (lastVoice === step.id || session.mode !== 'guide')) return;
    game.voice.stop();
    const index = steps.indexOf(step);

    const key = `k66.${id}.${index}.${voiceVariant}`;
    if (game.content.speech(key)) game.speakSpeech(key);
    else game.speakAction(voiceVariant === 'b' ? step.enAlt ?? step.en : step.en, { interrupt: true, replay: force });
    lastVoice = step.id;
  }

  function demonstrate(): void {
    if (!step || paused) return;
    pointer.cancel();
    demoSince = clock;
    paintGuide();
    const line = guide.querySelector<SVGPathElement>('[data-k66-guideline]');
    if (motionOn() && line) {
      const p = line.getPointAtLength(0);
      const marker = document.createElementNS(ns, 'circle');
      marker.setAttribute('data-k66-demo', 'true');
      marker.setAttribute('r', '18');
      marker.setAttribute('cx', String(p.x));
      marker.setAttribute('cy', String(p.y));
      marker.setAttribute('fill', '#fff9dbaa');
      marker.setAttribute('stroke', '#996645');
      marker.setAttribute('stroke-width', '3');
      guide.append(marker);
      motion.followGuide(line, marker);
    }
    speak(true);
  }

  function setSheet(next: typeof activeSheet): void {
    if (pending || resultUnknown || result) return;
    pointer.cancel();
    motion.stop();
    if (!next) {
      dismissSheet();
      (previousTrigger?.isConnected ? previousTrigger : back).focus({ preventScroll: true });
      previousTrigger = undefined;
      return;
    }
    if (!activeSheet) previousTrigger = next === 'exit' ? back : next === 'serve' ? assist : recipeButton;
    if (next === 'exit') {
      mount(card, h('h2', null, label('Pause cooking', '暂停做菜')),
        h('div', { class: 'k66-sheet-actions' },
          button(label('Resume', '继续'), () => setSheet(null)),
          button(label('Save for later', '留在台面'), () => void closeStage('later')),
          button(label('Put back', '放回食材'), () => void closeStage('return')),
        ));
    } else if (next === 'serve') {
      mount(card, h('h2', null, label('Where shall it go?', '想把这盘菜放在哪里？')),
        h('div', { class: 'k66-sheet-actions' },
          destinations.map(([dest, en, zh]) => button(h('span', null, svgNode(destinationIcon(dest)), label(en, zh)), () => void submit(dest), { 'data-k66-serve': dest })),
          button(label('Keep plating', '继续摆盘'), () => setSheet(null))));
    } else {
      mount(card, h('h2', null, label(recipe?.en ?? 'Recipe', recipe?.zh ?? '食谱')),
        h('div', { class: 'k66-tiny-list' },
          Object.entries(recipe?.ingredients ?? {}).map(([sku, quantity]) => {
            const item = resolveSupermarketSku(sku);
            return h('span', null, svgNode(renderKitchenFood(sku, 'whole', 46)), label(item?.en ?? sku, item?.zh ?? sku), `×${quantity}`);
          })),
        h('div', { class: 'k66-sheet-actions' },
          handToggle,
          step ? button(label('Hear the step', '听当前步骤'), () => speak(true)) : null,
          button(label('Back to cooking', '回料理台'), () => setSheet(null)),
          completedIds.length ? button(label('Undo last step', '撤回上一步'), undoLast) : null,
        ));
    }
    showSheet(next);
  }

  function showSheet(next: Exclude<typeof activeSheet, null>): void {
    activeSheet = next;
    if (!sheet.isConnected) frame.append(sheet);
    card.querySelector('button')?.focus({ preventScroll: true });
  }

  function dismissSheet(): void {
    activeSheet = null;
    sheet.remove();
    card.replaceChildren();
  }

  async function closeStage(mode: 'later' | 'return' | 'served', dest?: CookStageDestination): Promise<void> {
    if (pending || resultUnknown) return;
    pointer.cancel();
    extinguish();
    game.voice.stop();
    await opts.onExit(mode, dest);
  }

  function undoLast(): void {
    if (!completedIds.length || pending || result) return;
    completedIds = completedIds.slice(0, -1);
    const actions = new Set(steps.filter(s => completedIds.includes(s.id)).map(s => s.action));
    look = { ...look, pieces: actions.has('cut') ? look.pieces : 4, mix: actions.has('stir') ? look.mix : 0,
      browning: actions.has('heat') ? look.browning : 0, water: actions.has('pour') ? look.water : 0, points: [] };
    emitProgress();
    setSheet(null);
    chooseStep();
  }

  function available(): KitchenStep[] {
    return steps.filter((node) => !completedIds.includes(node.id) && node.requires.every((r) => completedIds.includes(r)));
  }

  function chooseStep(preferred?: string): void {
    const unlocked = available();
    step = (preferred ? unlocked.find((node) => node.id === preferred) : undefined) ?? unlocked[0];
    workbench = step ? createWorkbench(step) : undefined;
    checkpoint = undefined;
    assistCount = 0;
    selectedMaterial = false;
    finishCut.hidden = true;
    shownHelp = false;
    idleSince = clock;
    demoSince = undefined;
    demonstrated = false;
    root.dataset.k66StepId = step?.id ?? '';
    root.dataset.k66Action = step?.action ?? 'plate';
    root.dataset.k66Station = step?.station ?? 'plate';
    root.dataset.k66Done = String(completedIds.length);
    progressCount.textContent = `${completedIds.length} / ${steps.length}`;
    scene = model.replay(completedIds, look.pieces, step?.station);
    controls = step && kitchenControls(step, scene.heated, scene.lidClosed);
    lidMotion = undefined;
    liftMs = scene.lidClosed ? 0 : liftDuration;
    paintStamps();
    showPlan();
    paintStation();
    paintGuide();
    idleHands();
    setHint();
    if (step) {
      const [en, zh] = directions[step.action] ?? defaultDirection;
      mount(assist, label(en, zh));
      voiceVariant = announced.get(step.action) === 'a' && step.enAlt ? 'b' : 'a';
      announced.set(step.action, voiceVariant);
      mount(speakButton, h('span', { class: 'k66-hear', 'aria-hidden': 'true' }, '♪'),
        voiceVariant === 'b' ? label(step.enAlt ?? step.en, step.zhAlt ?? step.zh) : label(step.en, step.zh));
      help.hidden = session.mode === 'guide';
      motion.transition(stationBack);
      speak();
    } else {
      mount(speakButton, label('Plate your dish', '摆盘出餐'));
      help.hidden = true;
      assist.disabled = !steps.length;
      mount(assist, label('Choose where to serve', '选择出餐去向'));
    }
  }

  function showPlan(): void {
    if (!step) {
      const plates = [['Classic plate', '原味餐盘'], ['Flower plate', '花边餐盘'], ['Star plate', '星星餐盘']] as const;
      mount(choices, plates.map(([en, zh], idx) => button(h('span', null, svgNode(renderDishSVG(id, { ...look, plate: idx as DishLook['plate'] })), label(en, zh)), () => {
        look = { ...look, plate: idx as DishLook['plate'] };
        emitProgress();
        paintFood();
        for (const child of choices.children) {
          child.setAttribute('aria-pressed', String(child.getAttribute('data-k66-plate') === String(idx)));
        }
      }, { 'aria-pressed': String(idx === look.plate), 'data-k66-plate': String(idx) })));
      return;
    }
    const unlocked = available();
    mount(choices, unlocked.length > 1 ? unlocked.map((node) => {
      const binding = model.bindings.get(node.id)!;
      const illustration = binding.skus.map(sku => {
        const batch = scene.batches.find(b => b.sku === sku);
        return batch ? svgNode(`<svg viewBox="-170 -126 340 252" aria-hidden="true" data-kitchen-illustration="">${drawMaterial(batch, look.pieces, 'illustration')}</svg>`)
          : svgNode(renderKitchenFood(sku, 'whole', 58));
      });
      return button(h('span', null, ...illustration, label(node.en, node.zh)), () => {
        if (pointer.active || step?.id === node.id) return;
        chooseStep(node.id);
        [...choices.querySelectorAll<HTMLElement>('[data-k66-step]')].find(b => b.dataset.k66Step === node.id)?.focus();
      }, { 'data-k66-step': node.id, 'aria-pressed': String(node.id === step?.id) });
    }) : []);
  }

  function paintGuide(): void {
    const trace = controls?.ignition ? `M${stoveKnob.x-40} ${stoveKnob.y-15}a46 46 0 0 1 78-12`
      : step && (directions[step.action] ?? defaultDirection)[2];
    guide.innerHTML = trace && (shownHelp || demoSince !== undefined)
      ? `<path d="${trace}" stroke="#674a37" stroke-dasharray="6 13" stroke-opacity=".24" stroke-width="11" fill="none" stroke-linecap="round"/>
        <path d="${trace}" data-k66-guideline stroke="#fff8cf" stroke-dasharray="6 13" stroke-width="6" fill="none" stroke-linecap="round"/>` : '';
  }

  function zoom(): number { return step?.tool === 'whisk' && step.station === 'bowl' ? 1.3 : 1; }

  function toggleStove() {
    if (paused || activeSheet || pending || pointer.active || !controls?.hob || stove.disabled) return;
    if (controls.ignition) {
      applyInput({ type: 'tap', at: clock, x: 0, y: 0 });
      completeStep();
    } else if (controls.needsFire) {
      suspended = !suspended;
      game.audio.click();
      setHint();
      paintStation();
      idleHands();
    }
  }

  function extinguish() {
    if (!controls?.hob || !scene.heated || suspended) return;
    suspended = true;
    paintStation();
    idleHands();
  }

  function awaitingFire() {
    if (!controls?.needsFire || !suspended) return false;
    setHint('Turn on the stove.', '先打开灶火。');
    return true;
  }

  function paintLid(ms: number): HandContact {
    liftMs = Math.min(liftDuration, Math.max(0, ms));
    const enabled = motionOn();
    const direction = leftHanded ? 1 : -1;
    const fraction = slide.sample(liftMs, enabled);
    const x = center.x + direction * fraction * 422;
    const y = center.y + raise.sample(liftMs, enabled);
    const angle = -direction * fraction * 23;
    const size = 1 - fraction * .23;
    const transform = `translate(${x} ${y}) rotate(${angle}) scale(${size})`;
    setAttrIfChanged(lidGlass, 'transform', transform);
    setAttrIfChanged(lidHandle, 'transform', transform);
    setAttrIfChanged(root, 'data-kitchen-lid', liftMs === 0 ? 'closed' : liftMs === liftDuration ? 'clear' : 'moving');
    lidContact = { ...toolGripPoint({ x, y }, [0, lidGrip[1] * size], false, angle), pose: 'handle', turn: angle * .008 };
    return lidContact;
  }

  function restLid() {
    lidMotion = undefined;
    const visible = step?.station === 'pot' && (scene.lidClosed || controls?.lid);
    for (const layer of [lidGlass, lidHandle]) setAttrIfChanged(layer, 'display', visible ? 'inline' : 'none');
    if (visible) paintLid(scene.lidClosed ? 0 : liftDuration);
    else { lidContact = undefined; delete root.dataset.kitchenLid; }
  }

  function showTool(visible: boolean) {
    for (const layer of [workEnd, toolLayer]) setAttrIfChanged(layer, 'display', visible ? 'inline' : 'none');
  }

  function supportDepth(lifting = false) {
    // Only the ear or bowl rim occludes the supporting palm. Above the lid,
    // the wrist stays visible and only the knob lies between palm and pads.
    const twoHanded = step?.action === 'crack' || step?.action === 'pour' && step.tool === 'hand';
    if (!lifting && !twoHanded && (step?.station === 'bowl' || controls?.hob) && !controls?.covered && !controls?.lid) {
      world.insertBefore(hands.supportLayer, stationBack);
    } else hands.backLayer.prepend(hands.supportLayer);
  }

  function paintStation() {
    const kind = step?.station ?? 'plate';
    const on = kind === 'sink' ? !!workbench?.waterOn : controls?.hob ? scene.heated && !suspended : scene.heated || step?.action === 'heat';
    const art = renderKitchenStation(kind, on, zoom(), leftHanded, scene.lidClosed);
    world.insertBefore(liquidFront, step?.action === 'pour' ? hands.frontLayer : stationFront);
    stationBack.innerHTML = step ? art.back : '';
    stationFront.innerHTML = step ? art.front : '';
    heldFood.removeAttribute('transform');
    stationGround.replaceChildren();
    const ground = stationBack.querySelector('[data-k67-ground]');
    if (ground) stationGround.append(ground);
    supportDepth();
    const tool = step ? kitchenUtensil(step.tool, step.action) : undefined;
    toolArt.innerHTML = tool?.handle ?? '';
    foreTool.innerHTML = tool?.tip ?? '';
    jugFill = toolArt.querySelector('[data-kitchen-fill]');
    dial = stationGround.querySelector('[data-kitchen-dial]');
    flame = stationGround.querySelector('[data-kitchen-flames]');
    stove.hidden = !controls?.hob;
    stove.disabled = !controls?.ignition && !controls?.needsFire;
    if (!stove.hidden) {
      const off = scene.heated && (controls?.ignition || on);
      stove.setAttribute('aria-pressed', String(on));
      stove.setAttribute('aria-label', off ? 'Turn off the stove 关火' : 'Turn on the stove 开火');
      mount(stove, label(on ? 'ON' : 'OFF', on ? '火已开' : '火已关'), label(off ? 'Turn off' : 'Turn on', off ? '关火' : '开火'));
    }
  }

  function paintStamps() {
    const icons = {
      prep: renderKitchenFood('tomato', 'whole', 48),
      mix: '<svg viewBox="-38 -26 76 52"><path d="M-30-4Q-25 26 0 20Q25 26 30-4" fill="#ffd678" stroke="#956532" stroke-width="3"/><ellipse cy="-4" rx="30" ry="10" fill="#fff5bf" stroke="#95b571" stroke-width="3"/><path d="M0-4L18-24" stroke="#6f9f86" stroke-width="6"/></svg>',
      heat: '<svg viewBox="-36 -29 72 58"><path d="M12 0L32-17" stroke="#965933" stroke-width="8" stroke-linecap="round"/><ellipse cx="-6" cy="5" rx="24" ry="15" fill="#62544a" stroke="#3e3430" stroke-width="4"/><path d="M-18-11Q-23-15-17-22M-7-11Q-13-15-6-22" stroke="#be8161" stroke-width="3" fill="none"/></svg>',
      plate: renderDishSVG(id, look),
    };
    mount(progressBar, (['prep','mix','heat','plate'] as const).flatMap(phase => {
      const group = steps.filter(node => node.phase === phase);
      if (!group.length) return [];
      const finished = group.every(node => completedIds.includes(node.id));
      return [h('span', { class: 'k67-stamp', 'data-phase': phase, 'data-checked': String(finished),
        'aria-current': step?.phase === phase ? 'step' : null }, svgNode(icons[phase]), finished ? h('b', null, '✓') : null)];
    }));
    paintProgress();
  }

  function paintProgress() {
    const fraction = workbench?.progress ?? 1;
    root.dataset.k66Progress = String(fraction);
    root.dataset.k67Angle = String(workbench?.angle ?? 0);
    root.dataset.k67Mix = String(look.mix);
    root.dataset.k67Pieces = String(look.pieces);
    progressBar.setAttribute('aria-valuenow', String(completedIds.length + (step ? fraction : 0)));
    progressBar.setAttribute('aria-valuetext', `${recipe?.en} · ${step?.en ?? 'Serve'} · ${completedIds.length} / ${steps.length}`);
  }

  function destinationIcon(dest: CookStageDestination) {
    const shape = {
      bag: '<path d="M33 22Q34 0 52 5Q67 5 67 22" stroke-width="7" fill="none"/><rect x="15" y="20" width="70" height="48" rx="10" fill="#ec9c71"/><path d="M20 33H80M29 40H71V58H29Z" fill="#ffdfa5"/>',
      fridge: '<rect x="23" y="5" width="55" height="65" rx="8" fill="#a8d9c3"/><path d="M23 30H78M34 15V23M34 39V53"/>',
      table: '<path d="M23 33L18 68M77 33L82 68" stroke-width="8"/><ellipse cx="50" cy="34" rx="46" ry="16" fill="#e6a25f"/><ellipse cx="50" cy="26" rx="26" ry="10" fill="#ffefc3"/><path d="M31 24Q47 3 69 24Z" fill="#9bcbb6"/>',
    };
    return `<svg viewBox="0 0 100 76" stroke="#794530" stroke-width="3" stroke-linecap="round" aria-hidden="true">${shape[dest]}</svg>`;
  }

  function activeSkus() { return step ? model.bindings.get(step.id)!.skus : []; }

  function foodLocation(batch: VisualBatch, index: number) {
    if (batch.surface === 'source') {
      const hasPrepared = scene.batches.some(b => b.surface !== 'source' && b.surface !== step?.station);
      const slot = scene.batches.slice(0, index).filter(b => b.surface === 'source').length;
      return hasPrepared ? { x: 115 + slot * 103, y: 249 } : trayPoint(slot);
    }
    if (batch.surface === 'aside' || batch.surface === 'bowl' || batch.surface === 'riceCooker') return { x: 1009, y: 421 };
    return { x: 159, y: 407 };
  }

  function foodLayout(step: KitchenStep) {
    const selected = activeSkus();
    const action = step.action;
    const input = (batch: VisualBatch) => batch.sku === 'water'
      ? selected.includes('drain') && batch.surface === 'riceCooker' : selected.includes(batch.sku);
    const central = (batch: VisualBatch) => batch.surface === step.station && !input(batch)
      || input(batch) && !['take', 'place', 'pour'].includes(action) || input(batch) && !step.introduces && action === 'take'
      || input(batch) && batch.surface === step.station && action === 'place';
    const components = scene.batches.filter(b => central(b) && b.sku !== 'water');
    const sideItems = scene.batches.filter(b => !central(b) && b.surface !== 'source' && b.sku !== 'water');
    function sidePoint(batch: VisualBatch, i: number) {
      const tray = foodLocation(batch, i);
      const group = sideItems.filter(b => foodLocation(b, 0).x === tray.x);
      const index = group.indexOf(batch);
      const spread = index >= 0 && group.length > 1;
      const offset = spread ? (index - (group.length - 1)/2) * Math.min(85, 190 / group.length) : 0;
      return { x: tray.x + offset, y: tray.y, tray, spread };
    }
    return { input, central, components, sidePoint };
  }

  function pourPosition(point: WorkbenchPoint) {
    // Both the stream origin and vessel transform use the same front lip.
    return { x: point.x, y: point.y - (step?.tool === 'hand' ? 177 : 165) };
  }

  function liquidContact(point: WorkbenchPoint) {
    const tool = step && kitchenUtensil(step.tool, step.action);
    if (!tool?.head) return point;
    const whisk = step?.tool === 'whisk';
    const contact = surfaceContact(point, whisk ? eggPlane : soupPlane, tool.head, whisk ? 144 : 120);
    return { x: contact.x * zoom(), y: contact.y * zoom() };
  }

  function paintFood(): void {
    dirtyFood = false;
    if (!step || !workbench) {
      for (const layer of [leftTray, rightTray, mainFood, heldFood, liquidFront]) updateArt(layer, '');
      const points = look.points.length ? look.points : basePoints.slice(0, look.pieces);
      const selectedLook = pointPreview && placementIndex >= 0
        ? { ...look, points: points.map((point, i) => i === placementIndex ? pointPreview! : point) } : look;
      presentation.replaceChildren(svgNode(renderDishSVG(id, selectedLook), servingBox));
      return;
    }
    if (presentation.childElementCount) presentation.replaceChildren();
    const selected = activeSkus();
    const action = step.action;
    const visual = model.bindings.get(step.id)!;
    const moving = !!grasp?.dragging && (action === 'place' || action === 'take' || action === 'scoop' && !!workbench.data.aux);
    const transfer = action === 'pour';
    const left: string[] = [], right: string[] = [], work: string[] = [], held: string[] = [];
    const trays = new Set<string>();
    let streamColor = '#b5effe';
    const { input, central, components, sidePoint } = foodLayout(step);
    const sourceSlots = scene.batches.filter(b => b.surface === 'source');
    if (sourceSlots.length) {
      const first = foodLocation(sourceSlots[0], 0);
      left.push(renderKitchenTray(first.x - 64, first.y - 56, sourceSlots.length > 1 ? 231 : 128, sourceSlots.length > 2 ? 194 : 105));
    }
    for (const [i, batch] of scene.batches.entries()) {
      if (batch.sku === 'water' && !central(batch) && !input(batch)) continue;
      const active = input(batch);
      const attr = `data-k67-sku="${batch.sku}" data-k67-form="${batch.form}" data-k67-surface="${batch.surface}"`;
      if (moving && active) {
        const n = selected.indexOf(batch.sku);
        const scale = selected.length > 1 ? .35 : batch.parts.length > 1 ? .49 : .78;
        held.push(`<g ${attr} transform="translate(${(n-(selected.length-1)/2)*49} 0) scale(${scale})">${drawMaterial(batch, look.pieces)}</g>`);
        continue;
      }
      if (transfer && active) {
        const fraction = splitTransfer(batch, visual.to, workbench.amount, false);
        const amount = workbench.amount;
        const source = 1 - amount;
        const art = transferArt(batch, look.pieces, step.tool, amount, workbench.active ? workbench.data.moved : 0);
        streamColor = art.color;
        if (art.held) held.push(`<g ${attr} data-k67-fraction="${source}">${art.held}</g>`);
        if (amount > 0) work.push(`<g ${attr} data-k67-fraction="${fraction.at(-1)!.fraction}">${art.target}</g>`);
        continue;
      }
      if (central(batch)) {
        const n = components.indexOf(batch);
        const separated = components.length > 1 && n >= 0;
        const mixed = separated && step?.station === 'pan' && (action === 'heat' || visual.effect === 'control');
        const shift = separated ? (n - (components.length - 1)/2) * (mixed ? 54 : components.length > 2 ? 78 : 113) : 0;
        const scale = (mixed ? .88 : separated ? .64 : 1) * (step.station === 'blender' ? .58 : 1);
        const fragment = `<g ${attr} transform="translate(${shift} 0) scale(${scale})">${drawMaterial(batch, look.pieces, active ? workbench : undefined)}</g>`;
        if (active && grasp && (action === 'crack' || action === 'wash' && grasp.source !== 'tap-water')) held.push(fragment);
        else if (batch.sku === 'water' || mixed && batch.sku === 'tomato') work.unshift(fragment);
        else work.push(fragment);
        continue;
      }
      const { x, y, tray: pos, spread } = sidePoint(batch, i);
      const tray = pos.x < center.x ? left : right;
      const fromTray = batch.surface === 'source';
      if (!trays.has(String(pos.x)) && !fromTray) {
        trays.add(String(pos.x));
        tray.push(`<g transform="translate(${pos.x} ${pos.y})">${batch.surface === 'board' ? sideBoard() : sidePlate()}</g>`);
      }
      const scale = fromTray ? .52 : spread ? .37 : .7;
      tray.push(`<g ${attr} data-k66-food-index="${i}" transform="translate(${x} ${y})">
        ${fromTray ? `<ellipse cy="31" rx="49" ry="12" fill="#965832" opacity=".2"/>` : ''}
        ${active ? '<ellipse rx="54" ry="51" stroke="#fffbce" stroke-width="5" fill="#ffea913f" stroke-dasharray="12 6"/>' : ''}
        <g transform="scale(${scale})">${drawMaterial(batch,look.pieces)}</g></g>`);
    }
    if (scene.batches.some(b => b.sku === 'egg' && b.form !== 'whole' && b.surface !== 'source')) {
      left.push(`<g transform="translate(151 578) scale(.74)">${sidePlate()}${crackedShell(32,true)}</g>`);
    }
    if (action === 'scoop' && !right.length) right.push(`<g transform="translate(1009 425)">${sidePlate()}</g>`);
    if (action === 'pour' && selected.includes('water') && workbench.amount > 0) {
      work.push(`<ellipse rx="${152*Math.sqrt(workbench.amount)}" ry="${84*Math.sqrt(workbench.amount)}" fill="#a7e3ed" opacity=".44"/>`);
    }
    const whisk = step.tool === 'whisk';
    if (jugFill) setAttrIfChanged(jugFill, 'd', jugLiquid(workbench.active ? workbench.data.moved * .66 : 0, workbench.amount));
    const contact = whisk ? liquidContact(workbench) : workbench;
    const pouring = action === 'pour' && workbench.data.rate > 0 && workbench.amount < 1;
    const lip = pourPosition(workbench);
    updateArt(liquidFront, whisk ? `<g transform="translate(${contact.x} ${contact.y}) scale(${leftHanded ? -1 : 1} 1)">
      <path d="M-25-9Q-15-3 5-7L31-9Q17 13-11 14Q-24 12-25-9Z" fill="#ffc343" opacity=".86"/>
      <path d="M-26-6Q-13 4 16-7M-14 11Q0 18 24 4" stroke="#fff3bd" stroke-width="5" opacity=".88" fill="none" stroke-linecap="round"/>
      <circle cx="-26" cy="9" r="5" fill="#ffdb69" stroke="#fff9d1" stroke-width="2"/></g>`
      : pouring ? pourStream(lip, streamColor, workbench.data.rate, workbench.amount, leftHanded, !!jugFill) : '');
    liquidFront.setAttribute('transform', 'translate(590 416)');
    updateArt(leftTray, left.join(''));
    updateArt(rightTray, right.join(''));
    updateArt(heldFood, held.join(''));
    updateArt(mainFood, `<g transform="translate(590 416) scale(${zoom()})">${work.join('')}</g>`);
  }

  function paintTargets(): void {
    const layout = step && foodLayout(step);
    const tray = layout ? scene.batches.map((batch, i) => {
      if (batch.surface !== 'source' && !(step?.action === 'place' && activeSkus().includes(batch.sku) && batch.surface !== step.station)) return '';
      const p = layout.sidePoint(batch, i);
      return `<circle data-k66-input="food-${i}" cx="${p.x}" cy="${p.y}" r="${batch.surface === 'source' ? 48 : p.spread ? 33 : 92}" fill="transparent"/>`;
    }).join('') : '';
    const points = look.points.length ? look.points : basePoints.slice(0, look.pieces);
    const plateParts = points.map((p, i) => {
      const piece = dishPiecePosition(p);
      const x = servingOrigin.x + piece.x * servingScale;
      const y = servingOrigin.y + piece.y * servingScale;
      return `<circle data-k66-input="plate-${i}" cx="${x}" cy="${y}" r="28" fill="transparent"/>`;
    }).join('');
    hitLayer.innerHTML = step ? `<ellipse data-k66-input="work" cx="${center.x}" cy="${center.y}" rx="${Math.min(275,259*zoom())}" ry="${188*zoom()}" fill="transparent"/>
      ${step.action === 'wash' ? '<rect data-k66-input="tap-water" x="517" y="233" width="102" height="56" rx="17" fill="transparent"/>' : ''}
      ${controls?.lid && lidContact ? `<ellipse data-k66-input="lid" cx="${lidContact.x}" cy="${lidContact.y}" rx="64" ry="46" fill="transparent"/>` : ''}
      ${step.action === 'scoop' ? '<ellipse data-k66-input="destination" cx="1009" cy="425" rx="110" ry="125" fill="transparent"/>' : ''}
      ${tray}${controls?.hob ? '' : '<rect data-k66-input="tool" x="470" y="682" rx="18" width="248" height="114" fill="transparent"/>'}`
      : !result ? `<ellipse data-k66-input="plate-auto" cx="${center.x}" cy="${center.y}" rx="236" ry="163" fill="transparent"/>${plateParts}` : '';
    root.dataset.k66Ingredient = activeSkus().join('+');
  }

  function transformTool(point: WorkbenchPoint, tilt = 0): WorkbenchPoint {
    if (!step) return point;
    const utensil = kitchenUtensil(step.tool, step.action);
    const transform = `translate(${point.x} ${point.y}) rotate(${tilt}) scale(${leftHanded ? -1 : 1} 1)`;
    toolLayer.setAttribute('transform', transform);
    workEnd.setAttribute('transform', transform);
    toolLayer.dataset.k66TipX = String(point.x);
    toolLayer.dataset.k66TipY = String(point.y);
    const grip = toolGripPoint(point, utensil.gripOffset, leftHanded, tilt);
    toolLayer.dataset.k66GripX = String(grip.x);
    toolLayer.dataset.k66GripY = String(grip.y);
    return grip;
  }

  function idleHands(): void {
    paintedGrasp = undefined;
    finishCut.hidden = !workbench?.canFinish || workbench.action !== 'cut' || workbench.done;
    hands.release();
    restLid();
    showTool(!controls?.covered);
    dial?.setAttribute('transform', `rotate(${scene.heated && !suspended ? 55 : 0})`);
    if (step && workbench) {
      if (step.action === 'stir' && step.tool === 'whisk') {
        const contact = liquidContact(workbench);
        positionHands({ x: center.x + contact.x, y: center.y + contact.y }, 0);
      } else if (step.action === 'pour') {
        positionHands(pourPosition(center), 0);
      } else if (controls?.hob) {
        // Park flat between the side plates and the lower touch controls.
        const side = leftHanded ? -1 : 1;
        transformTool({ x: center.x + side * 365, y: 674 }, -side * 22);
      } else {
        transformTool({ x: leftHanded ? 642 : 538, y: 711 });
      }
    }
    paintFood();
    paintTargets();
  }

  function positionHands(tip: WorkbenchPoint, tilt: number, lifting?: HandContact) {
    if (!step) return;
    const utensil = kitchenUtensil(step.tool, step.action);
    const grip = transformTool(tip, tilt);
    const handPose: ToolGrip = controls?.ignition ? 'handle' : utensil.grip;
    const [dx, dy] = stationSupport[step.station];
    const mirror = leftHanded ? -1 : 1;
    let support = { x: center.x + dx * zoom() * mirror, y: center.y + dy * zoom() };
    if (step.tool === 'knife') support = safeKnifeSupport(support, tip, leftHanded);
    if (step.tool === 'rollingPin') support = toolGripPoint(tip, utensil.gripOffset, !leftHanded, tilt);
    if (step.action === 'crack') support = { x: 2 * center.x - tip.x, y: tip.y };
    if (step.action === 'pour' && step.tool === 'hand') support = toolGripPoint(tip, [-122, -38], leftHanded, tilt);
    const supporting: ToolGrip = step.tool === 'mitts' ? 'mitt' : step.action === 'crack' ? 'pinch' : step.action === 'pour' && step.tool === 'hand' ? 'cup'
      : step.tool === 'rollingPin' || controls?.hob ? 'handle'
      : step.station === 'board' || step.station === 'sink' ? 'open' : 'support';
    const crossing = (tip.x - support.x) * mirror < 80 && (step.action === 'take' || step.action === 'place');
    const single = crossing || step.action === 'crack' && !workbench?.data.stage;
    const secondary = lifting ?? (single ? undefined : { ...support, pose: supporting });
    const turn = tilt * .004 + mirror * (handPose === 'pinch' ? -.15 : step.tool === 'whisk' ? .15 : 0);
    hands.pose({ ...grip, pose: handPose, turn }, secondary, leftHanded);
  }

  function drawGesture(sample: WorkbenchPointerSample): void {
    if (!step || !workbench) return;
    let tip = sample.point;
    let tilt = 0;
    let lifting: HandContact | undefined;
    if (controls?.covered) {
      // Steaming stays covered. For a stir, first carry the glass fully out
      // of the ladle's swept volume. Never hide a spoon under a transparent lid.
      if (!controls.lift) return;
      const elapsed = lidMotion && motionOn() ? clock - lidMotion.start : liftDuration;
      lifting = paintLid(elapsed);
      if (liftMs < liftDuration) {
        hands.pose(undefined, lifting, leftHanded);
        showTool(false);
        return;
      }
      lidMotion = undefined;
      showTool(true);
    }
    if (controls?.lid) {
      const p = scene.lidClosed ? workbench.progress : 1 - workbench.progress;
      hands.pose(undefined, paintLid(p * liftDuration), leftHanded);
      return;
    }
    if (step.action === 'pour') {
      tilt = (leftHanded ? 1 : -1) * workbench.data.moved * (step.tool === 'hand' ? .1 : jugFill ? .66 : 1);
      tip = pourPosition(sample.point);
    } else if (step.action === 'crack') {
      const shell = eggShellGrip(workbench);
      tip = { x: center.x + (leftHanded ? -shell.x : shell.x), y: center.y + shell.y };
      heldFood.setAttribute('transform', `translate(${-shell.x} ${-shell.y})`);
    } else if (step.action === 'wash') {
      tip = sample.source === 'tap-water' ? { x: 556, y: 260 } : center;
      if (sample.source === 'tap-water') {
        hands.pose({ ...tip, pose: 'press' }, undefined, leftHanded);
        return;
      }
      tip = { x: center.x + workbench.x * .38, y: center.y + workbench.y * .38 };
    } else if (controls?.ignition) {
      tip = stoveKnob;
      const angle = 55 * (scene.heated ? 1 - workbench.progress : workbench.progress);
      dial?.setAttribute('transform', `rotate(${angle})`);
      tilt = angle;
    } else if (step.tool === 'whisk' || step.station === 'pot' && ['heat', 'stir', 'squeeze'].includes(step.action)) {
      const contact = liquidContact(workbench);
      tip = { x: center.x + contact.x, y: center.y + contact.y };
    } else if (step.tool === 'blender' || step.tool === 'riceCooker' || step.tool === 'oven') {
      tip = step.tool === 'oven' ? { x: center.x + 145, y: center.y - 137 } : { x: center.x, y: center.y + 140 };
    } else if (step.action === 'flip') tilt = Math.min(55, Math.max(-40, (sample.point.y - sample.origin.y) / 4));
    positionHands(tip, tilt, lifting);
    root.dataset.grab = 'true';
  }

  function completeStep(): void {
    if (!step || !workbench?.done) return;
    const returnLid = controls?.lift && liftMs > 0 ? liftMs : 0;
    if (controls?.ignition) suspended = false;
    if (!completedIds.includes(step.id)) {
      completedIds = [...completedIds, step.id];
      if (step.action === 'cut' && workbench.pieces >= 4) look.pieces = workbench.pieces >= 6 ? 6 : 4;
      if (step.action === 'stir' && workbench.angle >= 900 - 1e-6) look.mix = 1;
      if (step.action === 'heat' && step.variant?.includes('deep')) look.browning = 1;
      if (step.action === 'pour' && step.variant?.includes('line-80-100')) look.water = workbench.amount >= .9 ? 1 : 0;
      emitProgress();
      if (controls?.ignition) game.audio.click();
      else game.audio.pop();
    }
    grasp = undefined;
    delete root.dataset.grab;
    chooseStep();
    if (returnLid && step?.station === 'pot' && scene.lidClosed && motionOn()) {
      lidMotion = { start: clock - (liftDuration - returnLid), opening: false };
      supportDepth(true);
      hands.pose(undefined, paintLid(returnLid), leftHanded);
    }
  }

  function applyInput(input: WorkbenchInput): void {
    if (!workbench || workbench.done) return;
    const previous = workbench;
    workbench = advanceWorkbench(workbench, input);
    if (previous.waterOn !== workbench.waterOn) paintStation();
    finishCut.hidden = workbench.action !== 'cut' || workbench.active || !workbench.canFinish || workbench.done;
    const current = workbench.progress;
    dirtyFood ||= previous.progress !== current || previous.angle !== workbench.angle || previous.data.rate !== workbench.data.rate
      || previous.data.mask !== workbench.data.mask || previous.active !== workbench.active || input.type === 'move' || input.type === 'assist';
    if (previous.progress !== current || previous.angle !== workbench.angle) paintProgress();
    if (step?.action === 'cut' && previous.cuts < workbench.cuts
      || step?.action === 'crack' && (previous.data.stage < workbench.data.stage || previous.data.count < workbench.data.count)) {
      motion.cut(mainFood);
    }
    if (step?.action === 'flip' && !previous.canFinish && workbench.canFinish) motion.flip(mainFood);
  }

  function handlePlate(sample: WorkbenchPointerSample): void {
    if (sample.phase === 'down') {
      const exact = /^plate-(\d+)$/.exec(sample.source);
      const points = look.points.length ? look.points : basePoints.slice(0, look.pieces);
      const target = dishPoint(sample.point);
      placementIndex = exact ? Number(exact[1]) : points.reduce((nearest, p, i) => {
        const other = points[nearest];
        return Math.hypot(other.x - target.x, other.y - target.y) > Math.hypot(p.x - target.x, p.y - target.y) ? i : nearest;
      }, 0);
      return;
    }
    if (sample.phase === 'move' && placementIndex >= 0) {
      pointPreview = dishPoint(sample.point);
      paintFood();
      return;
    }
    if (sample.phase === 'up' && placementIndex >= 0 && pointPreview) {
      const points = look.points.length ? look.points : basePoints.slice(0, look.pieces);
      look.points = points.map((point, i) => i === placementIndex ? pointPreview! : { ...point });
      emitProgress();
    }
    if (sample.phase === 'cancel' || sample.phase === 'up' || sample.phase === 'tap') {
      placementIndex = -1;
      pointPreview = undefined;
      paintFood();
      paintTargets();
    }
  }

  function handleSample(sample: WorkbenchPointerSample): void {
    if (!step && !result) { handlePlate(sample); return; }
    if (!step || !workbench) return;
    if (sample.phase === 'cancel') {
      applyInput({ type: 'cancel', at: clock });
      if (checkpoint && workbench !== checkpoint) workbench = checkpoint;
      if (step.action === 'wash') stationBack.innerHTML = renderKitchenStation('sink', workbench.waterOn).back;
      checkpoint = undefined;
      grasp = undefined;
      paintProgress();
      delete root.dataset.grab;
      idleHands();
      return;
    }
    idleSince = clock;
    if (sample.phase === 'down') {
      if (awaitingFire()) return;
      if (controls?.ignition && sample.source !== 'stove') {
        setHint('Use the stove knob.', '转动下方的灶台旋钮。');
        return;
      }
      const index = sample.source.startsWith('food-') ? Number(sample.source.slice(5)) : -1;
      const needsSource = step.introduces || step.action === 'place' &&
        scene.batches.some(batch => activeSkus().includes(batch.sku) && batch.surface !== step?.station);
      if (index >= 0 && !activeSkus().includes(scene.batches[index]?.sku) || needsSource && index < 0 && !selectedMaterial
        || sample.source === 'destination' && !selectedMaterial) {
        setHint('Find the ingredient for this step.', '找本步骤需要的食材。');
        return;
      }
      demoSince = undefined;
      shownHelp = false;
      demonstrated = false;
      guide.replaceChildren();
      if (session.mode === 'guide') help.hidden = true;
      setHint();
      if (lidMotion) { restLid(); supportDepth(); hands.release(); }
      if (controls?.lift) lidMotion = { start: clock, opening: true };
      checkpoint = workbench;
      grasp = sample;
      paintedGrasp = undefined;
      motion.bindGrip(toolArt);
      applyInput(sampleInput(sample, step.action, zoom()));
      return;
    }
    if (!grasp) return;
    if (sample.phase === 'move' || sample.phase === 'hold') {
      if (sample.phase === 'move') grasp = sample;
      applyInput(sampleInput(sample, step.action, zoom()));
      return;
    }
    if (sample.phase === 'tap' && ['take', 'place', 'scoop'].includes(step.action) && !step.variant?.includes('2x')) {
      applyInput({ type: 'cancel', at: clock });
      const onSource = sample.source.startsWith('food-') || !selectedMaterial && sample.source === 'work';
      const onTarget = step.action === 'scoop' ? sample.source === 'destination' : sample.source === 'work';
      if (!selectedMaterial && onSource) {
        selectedMaterial = true;
        applyInput(assistInput(++assistCount, clock));
        setHint('Tap the work area to put it down.', '点工位，把食材放下。');
      } else if (selectedMaterial && onTarget) {
        selectedMaterial = false;
        applyInput(assistInput(++assistCount, clock));
      }
    } else {
      const input = sampleInput(sample, step.action, zoom());
      if (sample.phase === 'up' && step.action === 'scoop' && !atServingPlate(sample.point)) {
        workbench = checkpoint ?? workbench;
        paintProgress();
        setHint('Place it on the side plate.', '放到旁边的小盘里。');
      } else if (step.action === 'wash' && input.type === 'tap' && sample.source !== 'tap-water') {
        // The faucet, not the basin, owns the on/off tap.
        applyInput({ ...input, type: 'up' });
      } else {
        applyInput(input);
      }
    }
    checkpoint = undefined;
    grasp = undefined;
    delete root.dataset.grab;
    if (workbench.done) completeStep();
    else idleHands();
  }

  function assistNext(): void {
    if (paused || pending || resultUnknown || pointer.active) return;
    if (result) { void closeStage('served', submitted?.dest); return; }
    if (!step) { if (steps.length) setSheet('serve'); return; }
    if (awaitingFire()) return;
    idleSince = clock;
    assistCount += 1;
    applyInput(assistInput(assistCount, clock));
    if (workbench?.done) completeStep();
    else idleHands();
  }

  async function submit(dest: CookStageDestination): Promise<void> {
    if (pending || result || step || !steps.length || completedIds.length !== steps.length) return;
    submitted ??= { completedIds: [...completedIds], look: structuredClone(look), dest };
    pending = true;
    resultUnknown = false;
    saveAt = clock;
    root.dataset.k66Pending = 'true';
    card.querySelectorAll('button').forEach((item) => { item.disabled = true; });
    let response: CookStageReceipt;
    try {
      response = await opts.onCook(submitted);
    } catch {
      response = { ok: false, messageEn: 'Check the cooking result', messageZh: '请核对烹饪结果', checkResult: true };
    }
    if (!scope.active) return;
    pending = false;
    delete root.dataset.k66Pending;
    setHint();
    if (!response.ok) {
      resultUnknown = !!response.checkResult;
      mount(card, h('h2', null, label(response.messageEn, response.messageZh)), h('div', { class: 'k66-sheet-actions' },
        resultUnknown ? button(label('Check result', '核对结果'), () => void submit(dest)) : button(label('Back to plating', '返回摆盘'), () => setSheet(null))));
      if (!resultUnknown) submitted = undefined;
      showSheet('serve');
      return;
    }
    result = response;
    dismissSheet();
    mount(speakButton, label('Ready to serve!', '出锅啦！'));
    choices.replaceChildren();
    paintTargets();
    back.hidden = true;
    recipeButton.hidden = true;
    mount(assist, label('Carry your dish', '端起这盘菜'));
    if (!response.replayed) {
      game.audio.fanfare();
      motion.serve(presentation);
    }
    void celebration.show(response, presentation);
    toast(label('Ready to serve!', '出锅啦！'), 'success', 1850, { suppressCelebration: true });
    assist.focus({ preventScroll: true });
  }

  let control: HTMLButtonElement | undefined;
  const pointer = bindWorkbenchPointer(world, scope, {
    inputRoot: frame,
    resolveSource(target) {
      control = target?.closest<HTMLButtonElement>('button.k66-control:not(:disabled)') ?? undefined;
      if (control === stove && controls?.ignition) return 'stove';
      return control ? 'control' : target?.closest<SVGElement>('[data-k66-input]')?.dataset.k66Input;
    },
    clock: () => clock,
    enabled: () => !paused,
    onSample(sample) {
      if (sample.source === 'control') {
        if (sample.phase === 'tap' && control?.isConnected) control.click();
        if (sample.phase === 'tap' || sample.phase === 'up' || sample.phase === 'cancel') control = undefined;
        return;
      }
      if (!activeSheet && !pending && !result) handleSample(sample);
    },
    allowLongPress: (source) => source.startsWith('food-') || source === 'tool' && step?.action !== 'blend' && step?.action !== 'squeeze' && step?.action !== 'heat',
    onLongPress: (source) => {
      const index = /^food-(\d+)$/.exec(source);
      const sku = index ? opts.ingredientIds[Number(index[1])] : '';
      const en = sku ? resolveSupermarketSku(sku)?.en : step ? kitchenUtensil(step.tool, step.action).en : undefined;
      if (en) game.speakAction(en, { replay: true });
    },
  });

  scope.own(opts.runtime.onTick((dt) => {
    if (paused || document.hidden) return;
    clock += dt;
    if (pending) {
      if (clock - saveAt >= 300 && !hint.firstChild) setHint('Saving…', '正在保存…');
      return;
    }
    if (activeSheet || resultUnknown || result || !step) return;
    pointer.tick();
    const inactive = clock - idleSince;
    if (session.mode === 'guide' && !grasp) {
      if (!shownHelp && inactive >= 4000) { shownHelp = true; paintGuide(); }
      if (inactive >= 8000 && !demonstrated) { demonstrated = true; demonstrate(); }
      if (inactive >= 12000) help.hidden = false;
    }
  }));
  scope.own(opts.runtime.onCommit(() => {
    if (dirtyFood) paintFood();
    if (grasp && (paintedGrasp !== grasp || lidMotion?.opening)) {
      drawGesture(grasp);
      paintedGrasp = grasp;
    }
    if (lidMotion && !lidMotion.opening) {
      const remaining = motionOn() ? liftDuration - (clock - lidMotion.start) : 0;
      if (remaining > 0) hands.pose(undefined, paintLid(remaining), leftHanded);
      else { restLid(); supportDepth(); hands.release(); }
    }
    if (flame) {
      const size = motionOn() ? flicker.sample(clock % 630, true) : 1;
      setAttrIfChanged(flame, 'transform', `translate(0 199) scale(1 ${size})`);
    }
    motion.seek();
    if (demoSince === undefined) return;
    const demo = clock - demoSince;
    if (!motionOn() || demo >= 1300) {
      demoSince = undefined;
      paintGuide();
    }
  }));
  const interruptEffects = () => {
    extinguish();
    if (lidMotion) { restLid(); hands.release(); }
    motion.stop();
    celebration.reset();
    demoSince = undefined;
  };
  scope.listen(window, ORIENTATION_PAUSE_EVENT, (event) => {
    paused = (event as CustomEvent<{ paused?: boolean }>).detail?.paused === true;
    pointer.cancel();
    interruptEffects();
    if (paused) game.voice.stop();
  });
  scope.listen(window, 'blur', interruptEffects);
  scope.listen(document, 'visibilitychange', () => {
    if (document.hidden) { interruptEffects(); game.voice.stop(); }
  });
  scope.own(game.subscribe(() => { if (game.s.profile.characterId !== characterId) dispose(); }));
  scope.listen(root, 'keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setSheet(activeSheet ? null : 'exit');
    } else if (event.key === 'Tab') {
      const region = activeSheet ? card : root;
      const buttons = [...region.querySelectorAll<HTMLButtonElement>('button:not([disabled])')].filter(b => b.getClientRects().length);
      const first = buttons[0];
      const last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first && last) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last && first) { event.preventDefault(); first.focus(); }
    } else if (!activeSheet && step && !event.repeat && event.key.startsWith('Arrow') && document.activeElement === assist) {
      assistNext();
      event.preventDefault();
    } else if (!activeSheet && !step && !result && event.key.startsWith('Arrow')) {
      const axis = event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 'x' : 'y';
      const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -4 : 4;
      const [first, ...rest] = look.points.length ? look.points : basePoints.slice(0, look.pieces);
      if (!first) return;
      const adjusted = { ...first, [axis]: Math.min(86, Math.max(14, first[axis] + delta)) };
      look.points = [adjusted, ...rest];
      emitProgress();
      paintFood();
      paintTargets();
      event.preventDefault();
    }
  });

  scope.own(() => {
    game.voice.stop();
    flame?.remove();
    hands.dispose();
    root.remove();
    for (const [sibling, previous] of siblings) sibling.inert = previous;
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  });
  if (scope.active) {
    for (const sibling of parent.children) {
      if (!(sibling instanceof HTMLElement)) continue;
      siblings.set(sibling, sibling.inert);
      sibling.inert = true;
    }
    parent.append(root);
    paintHandToggle();
    chooseStep();
    if (steps.length) root.dataset.k66Ready = 'true';
    back.focus({ preventScroll: true });
  }
  return { root, dispose };
}

function atServingPlate(point: WorkbenchPoint): boolean {
  return Math.hypot((point.x - 1009) / 129, (point.y - 425) / 83) <= 1;
}

function sampleInput(sample: WorkbenchPointerSample, action: KitchenStep['action'], zoom: number): WorkbenchInput {
  if (sample.source === 'lid') return { type: sample.phase, at: sample.at,
    x: (sample.point.x - sample.origin.x) * .42, y: sample.point.y - sample.origin.y };
  if (sample.source === 'stove') return { type: sample.phase, at: sample.at,
    x: sample.point.x - stoveKnob.x, y: sample.point.y - stoveKnob.y };
  let x = (sample.point.x - center.x) / zoom;
  let y = (sample.point.y - center.y) / zoom;
  const traySource = sample.source.startsWith('food-') || sample.source === 'tool';
  if (sample.phase === 'down' && traySource) {
    // Normalize the pickup slot to the edge of the active work region.
    // All subsequent contacts use the physical cursor position.
    x = Math.max(-228, Math.min(228, x));
    y = Math.max(-188, Math.min(188, y));
  }
  if (action === 'scoop' && atServingPlate(sample.point)) x = 222;
  return { type: sample.phase, at: sample.at, x, y };
}

function assistInput(index: number, at: number): WorkbenchInput {
  return { type: 'assist', index, at };
}
