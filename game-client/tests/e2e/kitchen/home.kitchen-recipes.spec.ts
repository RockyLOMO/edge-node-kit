import { HOME_DISH_CATALOG } from '../../../../shared/inventory/inventory';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, test } from '../helpers';
import { openStageForDish, readKitchenEconomy, tapKitchenControl } from '../domains/kitchen66Fixture';
import { freeHands } from './workbenchGestures';

// The two tomato-and-egg routes have their own contact, cancellation and serving assertions.
for (const dish of HOME_DISH_CATALOG.filter(entry => entry.id !== 'tomato_egg')) {
  test(`料理台逐菜真实手势 · ${dish.id}`, async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    const before = await openStageForDish(page, dish.key, Object.entries(dish.ingredients));
    const { stage, at, material, tap, path, drag, point, fry, turn, wait, stove, turnStove } = await freeHands(page, dish.id);
    const steps = kitchenSteps(dish.id);
    for (const [i, step] of steps.entries()) {
      await at(i + 1);
      const capture = async (phase: string) => {
        await page.screenshot({ path: info.outputPath(`${String(i + 1).padStart(2, '0')}-${step.action}-${phase}.png`), scale: 'css' });
      };
      await capture('before');
      const variant = step.variant ?? '';
      if (step.station !== 'pan' && step.station !== 'pot') await expect(stove).toBeHidden();
      const hold = (x: number, y: number) => path([point(x,y)], async () => {
        await wait(.35);
        await capture('contact');
        await wait(1);
      });
      switch (step.action) {
        case 'take':
          if (step.introduces) await material(step.introduces, async () => {
            await expect(stage.locator('[data-k66-held-food] [data-k67-sku]')).toBeVisible();
            await expect(stage.locator('[data-kitchen-elbow="right"]')).toBeVisible();
            await capture('contact');
          });
          else for (let n = 0; n < (variant.includes('2x') ? 2 : 1); n++) await drag(520,416,635,416);
          break;
        case 'wash':
          await tap(555,258);
          await path([point(530,416), point(590,416), point(656,416)], async n => {
            if (n === 2) { await wait(.4); await capture('contact'); await wait(1); }
          });
          break;
        case 'cut':
          for (const x of variant.includes('single-cut') ? [590] : [530,590,650]) {
            await drag(x,356,x,460);
            if (x === 530) await capture('contact');
          }
          if (await stage.locator('[data-k66-finish-cut]').isVisible()) await stage.locator('[data-k66-finish-cut]').tap();
          break;
        case 'crack':
          await tap(590,313);
          await tap(590,313);
          await drag(590,380,680,325);
          await capture('contact');
          await tap(590,380);
          break;
        case 'stir':
          await path(turn(variant.includes('270') ? 285 : 555, step.tool === 'whisk' ? 1.3 : 1), async n => {
            if (n !== 9) return;
            if (step.station === 'pot') {
              const maxRadius = await stage.evaluate(root => {
                const plane = root.querySelector<SVGEllipseElement>('[data-kitchen-liquid-plane]')!;
                const head = root.querySelector<SVGEllipseElement>('[data-kitchen-spoon-head]')!;
                const toPlane = plane.getScreenCTM()!.inverse().multiply(head.getScreenCTM()!);
                const length = head.getTotalLength();
                return Math.max(...Array.from({ length: 36 }, (_, i) => {
                  const p = head.getPointAtLength(i * length / 36).matrixTransform(toPlane);
                  return Math.hypot(p.x / plane.rx.baseVal.value, p.y / plane.ry.baseVal.value);
                }));
              });
              expect(maxRadius).toBeLessThan(1);
            }
            await capture('contact');
          });
          break;
        case 'pour':
          await path([point(590,416), point(590,496)], async n => {
            if (n === 1) {
              await wait(.35);
              if (step.tool === 'measuringCup') {
                await expect(stage.locator('[data-kitchen-jug-handle]')).toBeVisible();
                await expect(stage.locator('[data-k67-stream]')).toBeVisible();
              }
              await capture('contact');
              await wait(1);
            }
          });
          break;
        case 'peel':
          for (let n = 0; n < (variant.includes('3strips') ? 3 : 1); n++) await drag(555 + n * 35,360,555 + n * 35,470);
          break;
        case 'spread':
          await path([[510,350],[590,350],[650,350],[650,416],[590,416],[510,416],[510,480],[590,480],[650,480]].map(([x,y]) => point(x,y)),
            async n => { if (n === 3) await capture('contact'); });
          break;
        case 'rotate':
          if (variant.startsWith('rotate:stove-')) {
            await tap(590,416);
            await expect(stage).toHaveAttribute('data-k66-step-id', step.id);
            await turnStove(variant.includes('-on-'), true);
          } else if (step.station === 'pot' && variant.startsWith('rotate:lid-')) {
            const handle = stage.locator('[data-k66-input="lid"]');
            const from = await handle.evaluate((el: SVGEllipseElement) => ({ x: el.cx.baseVal.value, y: el.cy.baseVal.value }));
            const close = variant.includes('-close-');
            await drag(from.x, from.y, close ? 590 : 166, close ? 372 : 260);
          } else await drag(590,416,590,variant.includes('-off-') || variant.includes('-close-') ? 500 : 330);
          break;
        case 'squeeze': await hold(590,416); break;
        case 'knead':
          await path([460,...Array.from({ length: variant.includes('3rounds') ? 3 : 1 }, () => [350,460]).flat()].map(y => point(590,y)),
            async n => { if (n === 1) await capture('contact'); });
          break;
        case 'flip': await drag(590,478,590,355); break;
        case 'place': {
          const target = stage.locator('[data-k66-input^="food-"]').first();
          const sku = (await stage.getAttribute('data-k66-ingredient'))?.split('+').find(Boolean);
          if (sku && await target.count() && await stage.locator(`[data-k67-sku="${sku}"][data-k66-food-index]`).count()) await material(sku);
          else await drag(485,416,600,416);
          break;
        }
        case 'heat':
          if (variant.includes('fry-')) await fry();
          else if (step.station === 'pot' && !variant.startsWith('heat:steam-')) {
            const spoon = stage.locator('[data-k66-tool]');
            await expect(stage).toHaveAttribute('data-kitchen-lid', 'closed');
            await expect(spoon).toBeHidden();
            await turnStove(false, true);
            await tap(590,416);
            await expect(stage).toHaveAttribute('data-k66-progress', '0');
            await stove.focus();
            await page.keyboard.press('Enter');
            await expect(stage.locator('[data-kitchen-flames]')).toHaveCount(1);
            await path([point(590,416)], async () => {
              await expect(stage).toHaveAttribute('data-kitchen-lid', 'clear');
              await expect(spoon).toBeVisible();
              const lid = await stage.locator('[data-k67-lid]').boundingBox();
              const handle = await spoon.boundingBox();
              expect(lid!.x + lid!.width).toBeLessThan(handle!.x);
              await capture('lifted');
            }, true);
            await expect(stage).toHaveAttribute('data-kitchen-lid', 'closed');
            await expect(stage).toHaveAttribute('data-k66-progress', '0');
            await expect(spoon).toBeHidden();
            await hold(590,416);
            await expect(stage).toHaveAttribute('data-kitchen-lid', 'closed');
          }
          else await hold(590,416);
          break;
        case 'blend': await hold(590,556); break;
        case 'scoop': await drag(590,416,1009,425); break;
      }
      await expect(stage).toHaveAttribute('data-k66-done', String(i+1));
      await capture('after');
    }
    await stage.getByRole('button', { name: /Choose where to serve/ }).tap();
    await tapKitchenControl(page, '[data-k66-serve="table"]');
    await expect(stage.getByRole('button', { name: /Carry your dish/ })).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD') });
    const cooked = await readKitchenEconomy(page);
    expect(cooked.coins).toBe(before.coins);
    const session = cooked.physical.kitchenV1?.session;
    expect(session?.phase).toBe('cooked');
    expect(cooked.physical.kitchenV1?.counts[dish.key]).toBe(1);
    expect(cooked.physical.stacks.filter(s => s.stackId === session?.outputId && s.sku === dish.id && s.quantity === 1)).toHaveLength(1);
  });
}

