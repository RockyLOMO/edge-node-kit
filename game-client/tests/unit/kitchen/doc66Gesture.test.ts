import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceWorkbench, createWorkbench, type WorkbenchInput, type WorkbenchState } from '../../../src/core/interaction/workbench';
import { bindWorkbenchPointer } from '../../../src/ui/interaction/workbenchPointer';
import { bindIndoorControls } from '../../../src/ui/scene/interaction/indoorControls';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { HOME_DISH_CATALOG } from '../../../../shared/inventory/inventory';
import { KITCHEN_ACTIONS, kitchenSteps, type KitchenAction, type KitchenStep } from '../../../../shared/kitchen/kitchenRecipes';

const representative = new Map<KitchenAction, KitchenStep>();
for (const dish of HOME_DISH_CATALOG) {
  for (const step of kitchenSteps(dish.id)) if (!representative.has(step.action)) representative.set(step.action, step);
}

const of = (action: KitchenAction): WorkbenchState => {
  const step = representative.get(action);
  if (!step) throw new Error(`Recipe graph has no example of ${action}`);
  return createWorkbench(step);
};

function feed(initial: WorkbenchState, samples: readonly WorkbenchInput[]): WorkbenchState {
  return samples.reduce((state, input) => advanceWorkbench(state, input), initial);
}

describe('66 号料理工序手势', () => {
  it.each(KITCHEN_ACTIONS)('%s 的点按辅助按本工序推进，并停在已完成的工序', (action) => {
    const initial = of(action);
    let state = initial;
    let index = 0;
    expect(state.progress).toBe(0);
    expect(state.done).toBe(false);
    while (!state.done && index < 32) {
      index += 1;
      state = advanceWorkbench(state, { type: 'assist', index, at: index * 250 });
      expect(state.progress).toBeGreaterThanOrEqual(0);
      expect(state.progress).toBeLessThanOrEqual(1);
      expect(state.step.id).toBe(initial.step.id);
      if (index === 1 && ['cut','stir','crack','squeeze','knead','blend','spread'].includes(action)) {
        expect(state.done).toBe(false);
      }
    }
    expect(state.done, `${action} 的辅助动作应有完成路径`).toBe(true);
    expect(state.progress).toBe(1);
    expect(initial.progress).toBe(0);
    const after = advanceWorkbench(state, { type: 'assist', index: index + 1, at: (index + 1) * 250 });
    expect(after.step.id).toBe(state.step.id);
    expect(after.done).toBe(true);
  });

  it('拒绝无效起点、孤立松手，短划中断不保留局部进度', () => {
    const start = of('cut');
    expect(advanceWorkbench(start, { type: 'down', x: NaN, y: 0, at: 10 })).toBe(start);
    expect(advanceWorkbench(start, { type: 'up', x: 12, y: 0, at: 20 })).toBe(start);
    const drag = feed(start, [
      { type: 'down', x: 0, y: -24, at: 30 },
      { type: 'move', x: 1, y: -19, at: 40 },
    ]);
    expect(drag.active).toBe(true);
    expect(advanceWorkbench(drag, { type: 'down', x: 10, y: 8, at: 50 })).toBe(drag);
    const stopped = advanceWorkbench(drag, { type: 'cancel', x: NaN, at: 60 });
    expect(stopped.active).toBe(false);
    expect(stopped.data).toEqual(start.data);
    expect(stopped.done).toBe(false);
  });

  it('从工作区范围外松手与取消未确认的拿取不完成工序', () => {
    const initial = of('take');
    const wrong = feed(initial, [
      { type: 'down', x: -220, y: 0, at: 1 },
      { type: 'move', x: 130, y: 0, at: 101 },
      { type: 'up', x: 420, y: 240, at: 201 },
    ]);
    expect(wrong.done).toBe(false);
    const cancelled = feed(initial, [
      { type: 'down', x: -220, y: 0, at: 1 },
      { type: 'move', x: 0, y: 0, at: 100 },
      { type: 'cancel', x: 0, y: 0, at: 101 },
    ]);
    expect(cancelled.done).toBe(false);
    expect(cancelled.progress).toBe(initial.progress);
  });

  it('短划和横划不能算作完成切菜，取消仍回到开始时的进度', () => {
    const initial = of('cut');
    let state = initial;
    for (let i = 0; i < 5; i += 1) {
      const t = i * 500;
      state = feed(state, [
        { type: 'down', x: -65, y: -50, at: t },
        { type: 'move', x: 55, y: -52, at: t + 150 },
        { type: 'up', x: 70, y: -50, at: t + 250 },
      ]);
    }
    expect(state.done).toBe(false);
    expect(state.progress).toBe(initial.progress);
    const cancelled = feed(state, [
      { type: 'down', x: 0, y: -64, at: 2510 },
      { type: 'move', x: 4, y: -24, at: 2710 },
      { type: 'cancel', x: 4, y: -24, at: 2790 },
    ]);
    expect(cancelled.progress).toBe(initial.progress);
  });

  it('持续抖动和单次跳角不能虚增搅拌完成', () => {
    const initial = of('stir');
    let state = advanceWorkbench(initial, { type: 'down', x: 100, y: 0, at: 0 });
    for (let i = 1; i < 42; i += 1) {
      state = advanceWorkbench(state, { type: 'move', x: i % 4 === 0 ? -100 : 100, y: i % 2 ? -3 : 3, at: i * 35 });
    }
    state = advanceWorkbench(state, { type: 'up', x: 100, y: 0, at: 1500 });
    expect(state.done).toBe(false);
    expect(state.progress).toBeLessThan(.35);
  });

  it('拿取从托盘到工位完成，切菜达到三刀后支持继续或确认', () => {
    const take = feed(of('take'), [
      { type: 'down', x: -220, y: 4, at: 10 },
      { type: 'move', x: -99, y: 0, at: 100 },
      { type: 'up', x: 0, y: 0, at: 220 },
    ]);
    expect(take.done).toBe(true);

    let cut = of('cut');
    for (let i = 0; i < 3; i += 1) {
      const t = 400 * i;
      cut = feed(cut, [
        { type: 'down', x: 0, y: -74, at: t },
        { type: 'move', x: 4, y: -13, at: t + 92 },
        { type: 'up', x: 9, y: 51, at: t + 180 },
      ]);
    }
    expect(cut.canFinish).toBe(true);
    expect(cut.pieces).toBe(4);
    const confirmed = advanceWorkbench(cut, { type: 'tap', x: 0, y: 1, at: 1330 });
    expect(confirmed.done).toBe(true);
  });

  it('真实圆弧的连续净转角生效，松手前可以取消', () => {
    const initial = of('stir');
    let state = advanceWorkbench(initial, { type: 'down', x: 100, y: 0, at: 0 });
    for (let i = 1; i <= 20; i += 1) {
      const angle = i * Math.PI / 6;
      state = advanceWorkbench(state, { type: 'move', x: 100 * Math.cos(angle), y: 100 * Math.sin(angle), at: i * 42 });
    }
    expect(state.angle).toBeGreaterThanOrEqual(540);
    expect(state.done).toBe(false);
    expect(advanceWorkbench(state, { type: 'cancel', at: 861 }).progress).toBe(0);
    expect(advanceWorkbench(state, { type: 'up', x: -50, y: -86.6, at: 861 }).done).toBe(true);
  });

  it('连续持握才推进有时长的搅打，取消不保留本次半段', () => {
    let state = feed(of('blend'), [
      { type: 'down', x: 0, y: 125, at: 10 },
      { type: 'hold', x: 0, y: 125, at: 760 },
    ]);
    expect(state.progress).toBeGreaterThan(0);
    expect(state.done).toBe(false);
    expect(advanceWorkbench(state, { type: 'cancel', at: 770 }).progress).toBe(0);
    state = feed(state, [
      { type: 'hold', x: 0, y: 125, at: 1510 },
      { type: 'up', x: 0, y: 125, at: 1520 },
    ]);
    expect(state.done).toBe(true);
  });

  it('几何与可见时钟保持有界，即使输入相同时间戳或失效位置', () => {
    for (const action of KITCHEN_ACTIONS) {
      const state = feed(of(action), [
        { type: 'down', x: Number.NaN, y: 0, at: 30 },
        { type: 'hold', x: 0, y: Number.POSITIVE_INFINITY, at: 30 },
        { type: 'up', x: 0, y: 0, at: 20 },
      ]);
      expect(state.done).toBe(false);
      expect(Number.isFinite(state.progress)).toBe(true);
    }
  });
});

describe('公共室内舞台和分区导航手势', () => {
  let scope: SceneScope | undefined;
  afterEach(() => {
    scope?.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function workbench(closeOnTap = false) {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    const root = Object.assign(new EventTarget(), {
      setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
    });
    const svg = { getScreenCTM: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }) };
    const tap = vi.fn();
    scope = new SceneScope();
    bindWorkbenchPointer(svg as unknown as SVGSVGElement, scope, {
      inputRoot: root as unknown as HTMLElement, clock: () => 0, enabled: () => true, resolveSource: () => 'control',
      onSample: sample => {
        if (sample.phase !== 'tap') return;
        tap();
        if (closeOnTap) scope?.dispose();
      },
    });
    const pointer = (type: string, pointerType = 'touch') => root.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 7, pointerType, clientX: 48, clientY: 52, button: 0,
    }));
    const touchStart = () => root.dispatchEvent(Object.assign(new Event('touchstart', { cancelable: true }), { touches: [{}] }));
    const click = (detail: number) => root.dispatchEvent(Object.assign(new Event('click', { cancelable: true }), { detail }));
    return { pointer, touchStart, click, tap, root };
  }

  it('工作台只阻止已接管触摸的兼容点击，即时关闭后不影响新操作', () => {
    const input = workbench(true);
    expect(input.touchStart()).toBe(true);
    input.pointer('pointerdown');
    expect(input.touchStart()).toBe(false);
    input.pointer('pointerup');
    expect(input.tap).toHaveBeenCalledOnce();
    expect(input.root.releasePointerCapture).toHaveBeenCalledWith(7);
    expect(scope?.active).toBe(false);
    expect(input.touchStart()).toBe(true);
    expect(input.click(1)).toBe(true);
    input.pointer('pointerdown');
    input.pointer('pointerup');
    expect(input.tap).toHaveBeenCalledOnce();
  });

  it('工作台取消触摸不激活，鼠标点按一次并保留键盘和程序化点击', () => {
    const input = workbench();
    input.pointer('pointerdown');
    input.pointer('pointercancel');
    expect(input.tap).not.toHaveBeenCalled();
    input.pointer('pointerdown', 'mouse');
    expect(input.touchStart()).toBe(true);
    input.pointer('pointerup', 'mouse');
    expect(input.tap).toHaveBeenCalledOnce();
    expect(input.click(0)).toBe(true);
    expect(input.click(1)).toBe(true);
  });

  function setup(rotation: 0 | 90 = 0, heldItem = false, initialCamX = 160) {
    class ElementStub {
      isConnected = true;
      readonly children = new Set<ElementStub>();
      readonly click = vi.fn();
      readonly dispatchEvent = vi.fn();
      readonly captures = new Set<number>();
      contains(target: ElementStub) { return target === this || this.children.has(target); }
      hasPointerCapture(id: number) { return this.captures.has(id); }
      setPointerCapture(id: number) { this.captures.add(id); }
      releasePointerCapture(id: number) { this.captures.delete(id); }
    }
    const listeners = new Map<string, (event: object) => void>();
    vi.stubGlobal('window', {
      addEventListener: (name: string, listener: (event: object) => void) => listeners.set(name, listener),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    vi.stubGlobal('Element', ElementStub);
    vi.stubGlobal('PointerEvent', class {
      constructor(type: string, init: PointerEventInit) { Object.assign(this, { type, ...init }); }
    });
    const stage = new ElementStub();
    const item = new ElementStub();
    const player = new ElementStub();
    const nav = new ElementStub();
    stage.children.add(item);
    stage.children.add(player);
    let hit: ElementStub | null = null;
    let stageVisible = true;
    let navVisible = true;
    vi.stubGlobal('document', { elementFromPoint: () => hit });
    const drag = vi.fn();
    const cancel = vi.fn();
    const lift = vi.fn(() => true);
    const drop = vi.fn();
    let frame: ((now: number) => void) | undefined;
    scope = new SceneScope();
    const camera = new SceneRuntime({
      scope, sceneId: 'supermarket', sessionId: 'pan-gesture', initialCamX,
      cameraBounds: { worldMinX: 0, worldMaxX: 1200, worldMinY: -100, worldMaxY: 600, cameraAxes: 'xy', viewH: 360 },
    });
    camera.setCameraTarget2D(initialCamX, 0, true);
    drag.mockImplementation((_event, _stage, claim, _started, delta) => {
      if (claim === 'camera_pan') camera.panCameraByLogical(delta.x, delta.y, 0);
    });
    const controls = bindIndoorControls({
      scope,
      stage: () => stageVisible ? stage as unknown as SVGSVGElement : null,
      rotation: () => rotation,
      allowYPan: true,
      stageHit: (element) => {
        if (element === item as unknown as Element) return heldItem ? 'hold' : 'object';
        return element === player as unknown as Element ? 'player' : 'ground';
      },
      stageTapTarget: (element) => element,
      navigationTarget: (element) => navVisible && element === nav as unknown as HTMLButtonElement ? element as HTMLButtonElement : null,
      onStageDrag: drag,
      onItemLift: lift,
      onItemDrop: drop,
      minCameraY: 0,
      runtime: heldItem ? {
        boundedLogicalPan: camera.boundedLogicalPan.bind(camera),
        onInput: fn => { frame = fn; return () => { frame = undefined; }; },
        diagnostics: { recordPointer: vi.fn(), discardPointerSamples: vi.fn() } as never,
      } : undefined,
      onCancel: cancel,
    });
    const pointer = (type: string, target: ElementStub, pointerId = 11, clientX = 20, clientY = 30, pointerType = 'touch') => {
      listeners.get(type)?.({ type, target, pointerId, clientX, clientY, pointerType, button: 0, timeStamp: 0 });
    };
    const click = (pointerId?: number, detail = 1, isTrusted = true, clientX = 20, clientY = 30) => {
      const event = { pointerId, detail, isTrusted, clientX, clientY, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
      listeners.get('click')?.(event);
      return event.preventDefault;
    };
    return { controls, stage, item, player, nav, drag, cancel, pointer, click, listeners, lift, drop, camera, frame: (now: number) => frame?.(now),
      hit: (target: ElementStub | null) => { hit = target; },
      hideStage: () => { stageVisible = false; },
      hideNav: () => { navVisible = false; },
    };
  }

  it('确认触摸松手只分发一次，匹配的原生点击消重并保留键盘与新鼠标点击', () => {
    const input = setup();
    input.hit(input.item);
    input.pointer('pointerdown', input.item);
    input.pointer('pointerup', input.item);
    expect(input.item.dispatchEvent).toHaveBeenCalledOnce();
    expect(input.item.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'click', pointerId: 11, pointerType: 'touch', detail: 1,
    }));
    expect(input.click(11, 0)).not.toHaveBeenCalled();
    expect(input.click(11, 1, false)).not.toHaveBeenCalled();
    expect(input.click(12)).not.toHaveBeenCalled();
    expect(input.click(11)).toHaveBeenCalledOnce();
    expect(input.click(11)).not.toHaveBeenCalled();

    input.pointer('pointerdown', input.item);
    input.pointer('pointerup', input.item);
    expect(input.click(undefined, 1, true, 30)).not.toHaveBeenCalled();
    expect(input.click()).toHaveBeenCalledOnce();

    input.pointer('pointerdown', input.item);
    input.pointer('pointerup', input.item);
    input.pointer('pointerdown', input.item, 1, 20, 30, 'mouse');
    input.pointer('pointerup', input.item, 1, 20, 30, 'mouse');
    expect(input.click()).not.toHaveBeenCalled();
    expect(input.item.dispatchEvent).toHaveBeenCalledTimes(3);
  });

  it('旋转下共享平移和牵手仲裁，转交隐式捕获不取消，丢失显式捕获不触发点击', () => {
    const input = setup(90);
    input.hit(input.stage);
    input.pointer('pointerdown', input.stage);
    input.pointer('pointermove', input.stage, 11, 20, 47);
    expect(input.drag).toHaveBeenCalledWith(expect.anything(), input.stage, 'camera_pan', true, { x: 17, y: 0 });
    expect(input.stage.captures.has(11)).toBe(true);
    input.pointer('pointerup', input.stage, 11, 20, 47);
    expect(input.stage.captures.has(11)).toBe(false);
    expect(input.stage.dispatchEvent).not.toHaveBeenCalled();

    input.pointer('pointerdown', input.player);
    input.pointer('pointermove', input.player, 11, 20, 49);
    input.cancel.mockClear();
    input.pointer('lostpointercapture', input.player);
    expect(input.cancel).not.toHaveBeenCalled();
    expect(input.drag).toHaveBeenLastCalledWith(expect.anything(), input.stage, 'hand_hold', true, { x: 19, y: 0 });
    input.pointer('lostpointercapture', input.stage);
    expect(input.cancel).toHaveBeenCalledOnce();
    input.pointer('pointerup', input.stage);
    expect(input.click(11)).toHaveBeenCalledOnce();
    expect(input.player.dispatchEvent).not.toHaveBeenCalled();
  });

  it('导航与舞台共享多指取消，下一次单指仍能通过原按钮导航', () => {
    const input = setup();
    input.hit(input.nav);
    input.pointer('pointerdown', input.nav, 11);
    input.pointer('pointerdown', input.item, 12);
    input.pointer('pointerup', input.item, 12);
    input.pointer('pointerup', input.nav, 11);
    expect(input.nav.click).not.toHaveBeenCalled();
    expect(input.item.dispatchEvent).not.toHaveBeenCalled();
    expect(input.click(11)).toHaveBeenCalledOnce();
    expect(input.click(12)).toHaveBeenCalledOnce();

    input.pointer('pointerdown', input.nav, 13);
    input.pointer('pointerup', input.nav, 13);
    expect(input.nav.click).toHaveBeenCalledOnce();
    expect(input.click(13)).toHaveBeenCalledOnce();
    input.pointer('pointerdown', input.nav, 14);
    input.hideNav();
    input.pointer('pointerup', input.nav, 14);
    expect(input.nav.click).toHaveBeenCalledOnce();
    expect(input.click(14)).toHaveBeenCalledOnce();
  });

  it.each([120, 240])('%i Hz 输入、60 Hz 消费时仍保留每次增量，不重放已提交或取消的样本', (rate) => {
    const input = setup(0, true);
    input.pointer('pointerdown', input.item);
    const samples = rate / 60;
    for (let frame = 0; frame < 6; frame++) {
      const calls = input.drag.mock.calls.length;
      for (let j = 1; j <= samples; j++) {
        const dx = frame * 20 + j * 20 / samples;
        input.pointer('pointermove', input.item, 11, 20 + dx);
      }
      expect(input.drag).toHaveBeenCalledTimes(calls);
      input.frame((frame + 1) * 1000 / 60);
      expect(input.drag).toHaveBeenCalledTimes(frame + 1);
      expect(input.drag.mock.calls.reduce((total, args) => total + args[4].x, 0)).toBe((frame + 1) * 20);
    }
    const count = input.drag.mock.calls.length;
    input.pointer('pointerup', input.stage, 11, 140);
    input.frame(300);
    expect(input.drag).toHaveBeenCalledTimes(count);
    expect(input.drop).not.toHaveBeenCalled();
    expect(input.lift).not.toHaveBeenCalled();
  });

  it('同一帧保留越界后反向平移和松手尾位移，取消则丢弃未消费意图', () => {
    const i = setup(0, true, 0);
    i.pointer('pointerdown', i.item);
    i.pointer('pointermove', i.item, 11, 41, 57);
    i.pointer('pointermove', i.stage, 11, 30, 30);
    expect(i.drag).not.toHaveBeenCalled();
    i.frame(16);
    i.pointer('pointerup', i.stage, 11, 28);
    expect(i.drag.mock.calls.map(args => args[4])).toEqual([{ x: -11, y: -27 }, { x: -2, y: 0 }]);
    expect(i.camera.camera).toMatchObject({ x: 13, y: 27 });
    expect(i.drop).not.toHaveBeenCalled();
    i.pointer('pointerdown', i.item);
    i.pointer('pointermove', i.item, 11, 48);
    i.pointer('pointercancel', i.stage);
    i.frame(800);
    expect(i.drag).toHaveBeenCalledTimes(2);
    expect(i.lift).not.toHaveBeenCalled();
    i.pointer('pointerdown', i.item);
    i.pointer('pointerup', i.item, 11, 52);
    expect(i.drag).toHaveBeenLastCalledWith(expect.anything(), i.stage, 'camera_pan', true, { x: 32, y: 0 });
  });

  it('长按提示一次，拖影每帧只取末位置，松手只交一次；双指和失焦取消', () => {
    const i = setup(0, true);
    i.pointer('pointerdown', i.item);
    i.frame(249);
    expect(i.lift).not.toHaveBeenCalled();
    i.frame(250);
    i.frame(251);
    expect(i.lift).toHaveBeenCalledOnce();
    i.pointer('pointermove', i.item, 11, 34);
    i.pointer('pointermove', i.stage, 11, 56);
    i.frame(270);
    expect(i.drag).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientX: 56 }), i.stage, 'item_drag', true, expect.anything());
    i.pointer('pointerup', i.stage, 11, 61);
    i.pointer('pointerup', i.stage, 11, 61);
    expect(i.drop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientX: 61 }), i.stage);
    for (const abort of ['pointerdown', 'blur']) {
      i.pointer('pointerdown', i.item);
      i.frame(275);
      i.pointer('pointermove', i.item, 11, 45);
      i.pointer(abort, i.stage, 12);
      i.pointer('pointerup', i.item);
      i.pointer('pointerup', i.stage, 12);
      expect(i.drop).toHaveBeenCalledOnce();
      expect(i.stage.captures.size).toBe(0);
    }
  });

  it('物品跨目标松手、取消和舞台切换都不会激活，销毁释放捕获与监听', () => {
    const input = setup();
    input.pointer('pointerdown', input.item);
    input.hit(input.stage);
    input.pointer('pointerup', input.item);
    expect(input.item.dispatchEvent).not.toHaveBeenCalled();
    expect(input.click(11)).toHaveBeenCalledOnce();
    input.pointer('pointerdown', input.item);
    input.pointer('pointercancel', input.item);
    expect(input.click(11)).toHaveBeenCalledOnce();
    input.pointer('pointerdown', input.item);
    input.controls.cancel();
    input.pointer('pointerup', input.item);
    expect(input.click(11)).toHaveBeenCalledOnce();
    input.pointer('pointerdown', input.item);
    input.hideStage();
    input.hit(input.item);
    input.pointer('pointerup', input.item);
    expect(input.item.dispatchEvent).not.toHaveBeenCalled();
    expect(input.click(11)).toHaveBeenCalledOnce();

    scope?.dispose();
    const other = setup();
    other.pointer('pointerdown', other.stage);
    other.pointer('pointermove', other.stage, 11, 55, 30);
    expect(other.stage.captures.has(11)).toBe(true);
    scope?.dispose();
    expect(other.stage.captures.has(11)).toBe(false);
    expect(other.listeners.size).toBe(0);
  });
});
