import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { expect, swipeTouch } from '../helpers';

type Point = { x: number; y: number };

export async function freeHands(page: Page, dish = 'tomato_egg') {
  const stage = page.locator('[data-k66-ready="true"]');
  const matrix = await stage.locator('.k66-art').evaluate((svg: SVGSVGElement) => {
    const m = svg.getScreenCTM();
    if (!m) throw new Error('Missing workbench projection');
    return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
  });
  const point = (x: number, y: number) => ({ x: matrix.a*x + matrix.c*y + matrix.e, y: matrix.b*x + matrix.d*y + matrix.f });
  const tap = async (x: number, y: number) => {
    const p = point(x, y);
    await page.touchscreen.tap(p.x, p.y);
  };
  const drag = (x: number, y: number, u: number, v: number) => swipeTouch(page, point(x,y), point(u,v));
  const path = async (points: Point[], mid?: (i: number) => Promise<void>, cancel = false) => {
    const input = await page.context().newCDPSession(page);
    try {
      for (const [i, p] of points.entries()) {
        await input.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart', touchPoints: [{ ...p, id: 1 }] });
        await mid?.(i);
      }
    } finally {
      await input.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
      await input.detach();
    }
  };
  const wait = (p: number) => page.waitForFunction(n => Number(document.querySelector('.k66-overlay')?.getAttribute('data-k66-progress')) >= n, p, { timeout: scaledTimeout('ACTION') });
  const at = async (n: number) => {
    const id = kitchenSteps(dish)[n - 1].id;
    if (await stage.getAttribute('data-k66-step-id') !== id && await stage.locator(`[data-k66-step="${id}"]`).count()) {
      await stage.locator(`[data-k66-step="${id}"]`).tap();
    }
    await expect(stage).toHaveAttribute('data-k66-step-id', id);
    await expect(stage.locator('meter,select,option,progress')).toHaveCount(0);
  };
  const material = async (sku: string, during?: () => Promise<void>) => {
    const index = await stage.locator(`[data-k67-sku="${sku}"][data-k66-food-index]`).getAttribute('data-k66-food-index');
    const target = stage.locator(`[data-k66-input="food-${index}"]`);
    const { x, y } = await target.evaluate((circle: SVGCircleElement) => ({ x: circle.cx.baseVal.value, y: circle.cy.baseVal.value }));
    if (!during) await drag(x,y,590,416);
    else await path([point(x,y), point((x+590)/2,(y+416)/2), point(590,416)], async i => { if (i === 2) await during(); });
  };
  const stove = stage.locator('[data-kitchen-stove]');
  const turnStove = async (on: boolean, tap = false) => {
    await expect(stove).toBeEnabled();
    await expect(stove).toHaveAttribute('aria-pressed', String(!on));
    if (tap) await stove.tap();
    else {
      const box = await stove.boundingBox();
      if (!box) throw new Error('Missing stove control');
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await swipeTouch(page, {x,y}, {x, y: y + (on ? -70 : 70)});
    }
    await expect(stage.locator('[data-kitchen-flames]')).toHaveCount(on ? 1 : 0);
  };
  const turn = (degrees: number, zoom = 1.3) => Array.from({ length: degrees / 15 + 1 }, (_, i) =>
    point(590 + 96 * zoom * Math.cos(i * Math.PI / 12), 416 + 96 * zoom * Math.sin(i * Math.PI / 12)));
  const fry = () => path([500, 555, 645, 680, 605, 535, 505, 591, 662].map(x => point(x,416)));
  return { stage, point, tap, drag, path, wait, at, material, turn, fry, stove, turnStove };
}

