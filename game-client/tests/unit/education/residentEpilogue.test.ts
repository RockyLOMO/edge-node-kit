import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';
import { showResidentEpilogue, type ResidentStoryScene } from '../../../src/ui/scene/actor/residentEpilogue';
import { SceneScope } from '../../../src/ui/scope';
import * as feedback from '../../../src/ui/feedback';

const memories = [...loadContent().residentMemories.values()];
class StorySvg extends FakeSvgEl {
  isConnected = true;
  getScreenCTM() { return { inverse: () => ({}) }; }
  getBoundingClientRect() { return { x: 13, y: -32, width: 6, height: 5 }; }
  set innerHTML(markup: string) {
    for (const node of [...parseFakeSvg(markup, 'g').children]) this.appendChild(node);
  }
}

function stage(id: string, animated: boolean) {
  vi.spyOn(feedback, 'motionOn').mockReturnValue(animated);
  vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new StorySvg(tag) });
  vi.stubGlobal('DOMPoint', class {
    constructor(readonly x: number, readonly y: number) {}
    matrixTransform() { return this; }
  });
  const actor = new StorySvg('g');
  const hand = new StorySvg('g');
  hand.classes.add('layer-hand');
  hand.setAttribute('data-grip', 'relaxed');
  actor.appendChild(hand);
  const scope = new SceneScope();
  const timers = new Set<(dt: number) => void>();
  const scene: ResidentStoryScene = {
    runtime: { scope, onTick(fn) { timers.add(fn); return () => timers.delete(fn); } },
    renderer: {
      getNode: key => key === id ? actor as unknown as SVGGElement : null,
      getSnapshot: key => ({
        id: key, x: key === id ? 100 : 40, y: 80, sortY: 80, visible: true, assetId: key,
        bounds: { offsetX: -42, offsetY: -95, width: 84, height: 106 },
      }),
    },
  };
  const tick = (ms: number) => timers.forEach(fn => fn(ms));
  const cue = () => actor.querySelector('[data-resident-epilogue]');
  return { scene, actor, hand, scope, tick, timers, cue };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('本人位置的短尾声', () => {
  it.each(memories)('播放 $prop 后回收图元、时钟和生命周期回调', memory => {
    const { scene, actor, scope, tick, timers, cue } = stage(memory.npcId, true);
    expect(showResidentEpilogue(scene, memory.npcId, memory)).toBe(true);
    expect(cue()?.parentNode).toBe(actor);
    expect(cue()?.getAttribute('pointer-events')).toBe('none');
    expect(cue()?.getAttribute('data-memory-anchor')).toBe(memory.prop === 'litWindow' ? 'thought' : 'palm');
    const part = cue()!.querySelector('[data-memory-motion]')!;
    const before = [...part.attrs];
    tick(400);
    expect([...part.attrs]).not.toEqual(before);
    tick(500);
    expect(cue()?.getAttribute('data-memory-ready')).toBe('true');
    expect(timers.size).toBe(1);
    tick(2500);
    expect(timers.size).toBe(0);
    expect(scope.size).toBe(0);
    expect(cue()).toBeNull();
    scope.dispose();
  });

  it('减弱动效直接展示完成态，工作占手时不覆盖真实手持，替换和换图都不留图元', () => {
    const memory = memories.find(m => m.prop === 'apple')!;
    const { scene, actor, hand, scope, timers, cue } = stage(memory.npcId, false);
    hand.setAttribute('data-grip', 'push');
    showResidentEpilogue(scene, memory.npcId, memory);
    expect(cue()?.getAttribute('data-memory-ready')).toBe('true');
    expect(cue()?.getAttribute('data-memory-anchor')).toBe('side');
    showResidentEpilogue(scene, memory.npcId, memory);
    expect(actor.querySelectorAll('[data-resident-epilogue]')).toHaveLength(1);
    expect(timers.size).toBe(1);
    scope.dispose();
    expect(timers.size).toBe(0);
    expect(cue()).toBeNull();
    expect(actor.children).toEqual([hand]);
    expect(hand.getAttribute('data-grip')).toBe('push');
    expect(showResidentEpilogue(scene, memory.npcId, memory)).toBe(false);
  });
});
