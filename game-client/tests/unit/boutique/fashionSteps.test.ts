import { describe, expect, it } from 'vitest';
import { DEFAULT_FASHION_DESIGN as FIRST_DESIGN, FASHION_CUTS } from '../../../../shared/actor/fashionDesign';
import { advanceFashionStep, fashionSteps, gridCell, nextContact, PEDAL, REMNANT_STEPS,
  SEWING_PANELS, sewingFeed, startFashionStep, type FashionCut, type StudioStep } from '../../../src/core/interaction/fashionSteps';
import type { ContactPoint, WorkbenchInputType } from '../../../src/core/interaction/workbenchContact';

function play(step: StudioStep) {
  let contact = startFashionStep();
  const send = (type: WorkbenchInputType, p: ContactPoint, at = 0) => {
    contact = advanceFashionStep(step, contact, { type, ...p, at });
    return contact.data;
  };
  return { send, get progress() { return contact.data; } };
}
const steps = fashionSteps({ ...FIRST_DESIGN, ornament: 1, pattern: 9, edge: 2 });
const byAction = (name: StudioStep['action']) => steps.find(s => s.action === name)!;

describe('Paper patterns and sewing', () => {
  it.each(Object.keys(FASHION_CUTS) as FashionCut[])('%s has a traceable loop for each piece and joins every seam', cutId => {
    const sequence = fashionSteps({ ...FIRST_DESIGN, cutId });
    expect(sequence.filter(s => s.action === 'sew')).toHaveLength(FASHION_CUTS[cutId].pieces.length - 1);
    expect(sequence.filter(s => s.action === 'cut').map(s => s.panel)).toEqual(FASHION_CUTS[cutId].pieces);
    expect(sequence.some(s => s.action === 'pin' || s.action === 'print')).toBe(false);
    for (const step of [...sequence, ...REMNANT_STEPS]) {
      if (step.action === 'cut') {
        expect(step.path).toHaveLength(32);
        const drag = play(step);
        drag.send('down', step.path[0]);
        for (const point of step.path.slice(1)) drag.send('move', point);
        expect(drag.send('up', step.path[0]).done).toBe(true);
      }
      const test = play(step);
      for (let i = 0; i < 40 && !test.progress.done; i++) test.send('tap', nextContact(step, test.progress));
      expect(test.progress.done, step.action).toBe(true);
      expect(test.progress.assisted).toBe(false);
    }
  });

  it.each([['print', 20], ['iron', 18]] as const)('covers distinct cells for %s, including skipped pointer samples', (name, n) => {
    const step = byAction(name), grid = step.grid!, test = play(step);
    const a = gridCell(grid, 0), b = gridCell(grid, grid.cols - 1);
    test.send('down', a);
    expect(test.send('move', b).count).toBe(grid.cols);
    expect(test.send('cancel', a).count).toBe(0);
    for (let i = 0; i < n - 1; i++) test.send('tap', gridCell(grid, i));
    expect(test.send('tap', a)).toMatchObject({ count: n - 1, done: false });
    expect(test.send('tap', gridCell(grid, n - 1))).toMatchObject({ count: n, done: true });
    const stroke = play(step);
    stroke.send('down', a);
    for (let row=0; row<grid.rows; row++) {
      const left = gridCell(grid,row*grid.cols), right = gridCell(grid,(row+1)*grid.cols-1);
      stroke.send('move',row%2 ? right : left);
      stroke.send('move',row%2 ? left : right);
    }
    expect(stroke.progress).toMatchObject({ count: grid.rows*grid.cols, done: true });
    expect(stroke.send('cancel', a)).toMatchObject({ count:0, mask:0, done:false });
  });

  it('stops at gaps, rejects reverse strokes and requires a return to the first mark', () => {
    const step = byAction('cut'), { path } = step, test = play(step);
    expect(test.send('tap', path[18]).count).toBe(0);
    test.send('down', path[0]);
    for (const p of path.slice(1).reverse()) test.send('move', p);
    expect(test.progress.done).toBe(false);
    test.send('cancel', path[0]);
    expect(test.progress.count).toBe(0);
    for (const p of path.slice(0,29)) test.send('tap', p);
    expect(test.send('tap', path[0])).toMatchObject({ count: 29, done: false });
    expect(test.send('tap', path[29])).toMatchObject({ count: 30, done: false });
    expect(test.send('tap', path[0]).done).toBe(true);
  });

  it('counts 100ms per stitch and pauses beyond 18px, on release and on cancellation', () => {
    const step = byAction('sew'), test = play(step);
    const justInside = { ...PEDAL, x: PEDAL.x + 18 }, justOutside = { ...PEDAL, x: PEDAL.x + 19 };
    test.send('down', justInside);
    expect(test.send('hold', justInside, 99).count).toBe(0);
    expect(test.send('hold', justInside, 100).count).toBe(1);
    test.send('move', justOutside, 101);
    expect(test.send('hold', justOutside, 2300).count).toBe(1);
    expect(test.send('up', justOutside, 2310).count).toBe(1);
    expect(test.send('hold', PEDAL, 2600).count).toBe(1);
    test.send('down', PEDAL, 2700);
    expect(test.send('hold', PEDAL, 3800).done).toBe(true);
    expect(test.send('cancel', PEDAL, 3800)).toMatchObject({ count: 1, done: false });
  });

  it('keeps each guide hand on its own piece through all twelve feed positions', () => {
    const needle = byAction('sew').path[0];
    const initial = sewingFeed(0);
    for (let count = 0; count <= 12; ++count) {
      const feed = sewingFeed(count);
      expect(feed.shift).toBe(12 * Math.max(0, count - 1));
      for (const [side, panel] of [['left', SEWING_PANELS[0]], ['right', SEWING_PANELS[1]]] as const) {
        const hand = feed[side];
        expect(hand.y + feed.shift).toBeCloseTo(initial[side].y);
        expect(Math.abs(hand.x - panel.x)).toBeLessThan(panel.width / 2 - 24);
        expect(Math.abs(hand.y + feed.shift - panel.y)).toBeLessThan(panel.height / 2 - 24);
        expect(Math.abs(hand.x - needle.x)).toBeGreaterThan(70);
      }
    }
  });

  it('offers assistance only after three misses and cannot finish twice', () => {
    const step = byAction('pin'), { send } = play(step), p = { x: 0, y: 0 };
    send('tap', p); send('tap', p);
    expect(send('assist', p).done).toBe(false);
    send('tap', p);
    const finished = send('assist', p);
    expect(finished).toMatchObject({ count: 1, done: true, assisted: true });
    expect(send('tap', step.path[0])).toBe(finished);
  });
});

