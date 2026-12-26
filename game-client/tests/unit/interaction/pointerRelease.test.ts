import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindPointerReleases, isDirectPointer } from '../../../src/ui/scene/interaction/pointerRelease';
import { SceneScope } from '../../../src/ui/scope';

function setup() {
  const scope = new SceneScope();
  const handlers = new Map<string, (event: object) => void>();
  vi.stubGlobal('window', {
    addEventListener: (name: string, fn: (event: object) => void) => handlers.set(name, fn),
    removeEventListener: (name: string) => handlers.delete(name),
  });
  vi.stubGlobal('PointerEvent', class {
    constructor(type: string, init: PointerEventInit) { Object.assign(this, { type, ...init }); }
  });
  const control = () => ({ isConnected: true, dispatchEvent: vi.fn() });
  const facade = control(), display = control(), hud = control();
  const elementFromPoint = vi.fn(() => facade);
  vi.stubGlobal('document', { elementFromPoint });
  const resolve = (hit: Element) => Object.is(hit, hud) ? null : hit;
  let original: Element | null = null;
  let pan = false;
  const cancel = vi.fn(() => { original = null; });
  bindPointerReleases(scope, {
    accepts: event => isDirectPointer(event) && !!resolve(event.target as Element),
    onPress(event) {
      original = event.target as Element;
      pan = false;
    },
    onRelease() {
      if (pan || !original) return 'suppress';
      return { target: original, resolve };
    },
    onCancel: cancel,
  });
  const send = (type: string, pointerId: number, target = facade, pointerType = 'touch') =>
    handlers.get(type)?.({ type, target, pointerId, pointerType, button: 0, clientX: 70, clientY: 40 });
  const click = (pointerId?: number, detail = 1, isTrusted = true) => {
    const event = { pointerId, detail, isTrusted, clientX: 70, clientY: 40, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    handlers.get('click')?.(event);
    expect(event.preventDefault.mock.calls.length).toBe(event.stopImmediatePropagation.mock.calls.length);
    return event.preventDefault.mock.calls.length;
  };
  return { scope, handlers, facade, display, hud, elementFromPoint, send, click, cancel, pan: () => { pan = true; } };
}

describe('shared scene control release', () => {
  let input: ReturnType<typeof setup>;
  afterEach(() => {
    input.scope.dispose();
    vi.unstubAllGlobals();
  });

  it.each(['touch', 'pen'])('activates a %s tap immediately after a swipe with no browser click and ignores a late echo', type => {
    input = setup();
    const { send, click, facade, elementFromPoint } = input;
    send('pointerdown', 10, facade, type);
    input.pan();
    send('pointerup', 10, facade, type);
    expect(facade.dispatchEvent).not.toHaveBeenCalled();
    expect(elementFromPoint).not.toHaveBeenCalled();
    send('pointerdown', 11, facade, type);
    send('pointerup', 11, facade, type);
    send('pointerup', 11, facade, type);
    expect(elementFromPoint).toHaveBeenCalledExactlyOnceWith(70, 40);
    expect(facade.dispatchEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'click', pointerId: 11, pointerType: type, clientX: 70, clientY: 40, bubbles: true, detail: 1,
    }));
    expect(click(10)).toBe(1);
    expect(click(11, 0)).toBe(0); // keyboard
    expect(click(11, 1, false)).toBe(0); // forwarded control activation
    expect(click(11)).toBe(1);
    expect(click(11)).toBe(0);
  });

  it('requires the same connected subcontrol at release, including under implicit pointer capture', () => {
    input = setup();
    const { send, click, facade, display, elementFromPoint } = input;
    send('pointerdown', 1);
    elementFromPoint.mockReturnValue(display);
    send('pointerup', 1);
    expect(click(1)).toBe(1);
    send('pointerdown', 2, display);
    send('pointerup', 2, display);
    expect(display.dispatchEvent).toHaveBeenCalledOnce();
    expect(click()).toBe(1); // older browser without a pointer id
    send('pointerdown', 3, display);
    display.isConnected = false;
    send('pointerup', 3, display);
    expect(display.dispatchEvent).toHaveBeenCalledOnce();
    expect(facade.dispatchEvent).not.toHaveBeenCalled();
  });

  it('cancels multi-touch in either order, preserves unrelated controls and mouse input, and cleans up', () => {
    input = setup();
    const { send, click, facade, hud, scope, handlers } = input;
    for (const [first, second] of [[hud, facade], [facade, hud]]) {
      send('pointerdown', 1, first);
      send('pointerdown', 2, second);
      send('pointerup', 2, second);
      send('pointerup', 1, first);
      expect(click(first === hud ? 1 : 2)).toBe(0);
      expect(click(first === hud ? 2 : 1)).toBe(1);
    }
    send('pointerdown', 3);
    send('pointercancel', 3);
    send('pointerup', 3);
    expect(click(3)).toBe(1);
    send('pointerdown', 4, facade, 'mouse');
    send('pointerup', 4, facade, 'mouse');
    expect(click(4)).toBe(0);
    input.cancel.mockClear();
    handlers.get('blur')?.({});
    expect(input.cancel).toHaveBeenCalledOnce(); // double-tap candidates also expire between presses
    send('pointerdown', 5);
    handlers.get('blur')?.({});
    send('pointerup', 5);
    expect(facade.dispatchEvent).not.toHaveBeenCalled();
    expect(hud.dispatchEvent).not.toHaveBeenCalled();
    send('pointerdown', 6);
    scope.dispose();
    expect(handlers.size).toBe(0);
  });
});
