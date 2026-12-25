import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, test } from '../helpers';
import { openStageForDish, readKitchenEconomy, tapKitchenControl } from '../domains/kitchen66Fixture';

import { freeHands } from './workbenchGestures';

for (const eggFirst of [false, true]) {
  test(`67 号真实手势 · 番茄炒蛋 · ${eggFirst ? '先敲蛋、左手、六块和花边盘' : '先切番茄、取消复位和餐桌交付'}`, async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    const afterPurchase = await openStageForDish(page, 'home:tomato_egg', [['tomato', 1], ['egg', 1]], { storeInFridge: true });
    const { stage, point, tap, drag, path, wait, at, material, turn, fry, turnStove } = await freeHands(page);
    const shot = (name: string) => page.screenshot({ path: info.outputPath(name + '.png'), scale: 'css' });
    if (eggFirst) {
      await stage.locator('[data-k66-recipe]').tap();
      await stage.locator('[data-k66-toggle-hand]').tap();
      await stage.getByRole('button', { name: /Back to cooking/ }).tap();
      await expect(stage).toHaveAttribute('data-kitchen-handedness', 'left');
    }
    const tomato = async () => {
      await at(1);
      await material('tomato');
      await at(2);
      await tap(555,258);
      await path([point(540,416), point(585,414), point(648,416)], async i => { if (i === 2) await wait(1); });
      await at(3);
      for (const x of eggFirst ? [510,550,590,630,670] : [530,590,650]) await drag(x,356,x,460);
      if (!eggFirst) await stage.locator('[data-k66-finish-cut]').tap();
    };
    const egg = async () => {
      await at(4);
      await material('egg');
      await at(5);
      await tap(590,313);
      await tap(590,313);
      await path([point(590,380), point(637,351), point(680,325)], async i => {
        if (i !== 2) return;
        await expect(stage.locator('[data-k66-held-food] [data-k67-shell="split"]')).toBeVisible();
        await expect(stage.locator('[data-kitchen-pads="pinch"]:visible')).toHaveCount(2);
        await shot('open-the-shell');
      });
      await shot('crack');
      await tap(590,380);
      await at(6);
      const bowl = stage.locator('.k66-art [data-k67-surface="bowl"][data-k67-sku="egg"]');
      await expect(bowl).toHaveCount(1);
      await expect(stage.locator('[data-k67-liquid]')).toHaveCount(1);
      await expect(stage.locator('[data-k66-step] [data-k67-liquid]')).toHaveCount(0);
      await expect(bowl.locator('[data-k67-liquid="yolk"]')).toBeVisible();
      await shot('yolk');
      await path(turn(90), undefined, true);
      await expect(stage).toHaveAttribute('data-k66-progress', '0');
      await path(turn(eggFirst ? 915 : 555), async i => {
        if (i !== 18) return;
        await expect(stage.locator('[data-k67-liquid]')).toHaveCount(1);
        await expect(bowl.locator('[data-k67-liquid="ribbons"]')).toBeVisible();
        await shot('whisk-270');
      });
    };
    if (eggFirst) { await egg(); await tomato(); } else { await tomato(); await egg(); }
    await at(7);
    await turnStove(true);
    await at(8);
    await path([point(590,416), point(590,496)], async i => {
      if (!i) return;
      await wait(.45);
      await expect(stage.locator('[data-k66-arms] [data-k67-cup="palm"]:visible')).toHaveCount(2);
      await shot('pour');
      await wait(1);
    });
    await at(9);
    await fry();
    await at(10);
    await drag(590,416,710,418);
    await at(10);
    await drag(590,416,1009,425);
    await at(11);
    await expect(stage.locator('[data-k67-surface="aside"][data-k67-sku="egg"]')).toHaveCount(1);
    await shot('set-aside');
    await material('tomato');
    await at(12);
    await fry();
    await at(13);
    await material('egg');
    await at(14);
    await expect(stage.locator('[data-k67-surface="pan"]')).toHaveCount(2);
    await shot('return');
    await fry();
    await at(15);
    await turnStove(false);
    await at(16);
    await material('tomato');
    await expect(stage).toHaveAttribute('data-k66-done', '16');
    await stage.locator(`[data-k66-plate="${eggFirst ? 1 : 0}"]`).tap();
    await shot('plating');
    await stage.getByRole('button', { name: /Choose where to serve/ }).tap();
    await tapKitchenControl(page, '[data-k66-serve="table"]');
    await stage.getByRole('button', { name: /Carry your dish/ }).tap();
    await expect(stage).toHaveCount(0, { timeout: scaledTimeout('SAVE_CLOUD') });
    await tapKitchenControl(page, '[data-home-prop="dining"]');
    const tableMenu = page.locator('[data-oam-action="table_dishes"]');
    if (await tableMenu.count()) await tableMenu.first().tap();
    await expect.poll(async () => (await readKitchenEconomy(page)).physical.stacks.filter(stack =>
      stack.sku === 'tomato_egg' && stack.location.kind === 'home_container' && stack.location.containerId === 'dining_table').length,
      { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(1);
    const served = await readKitchenEconomy(page);
    expect(served.coins).toBe(afterPurchase.coins);
    expect(served.physical.kitchenV1?.counts['home:tomato_egg']).toBe(1);
    expect(served.physical.stacks.find(s => s.sku === 'tomato_egg')?.dishLook?.look).toMatchObject({ pieces: eggFirst ? 6 : 4, mix: eggFirst ? 1 : 0, plate: eggFirst ? 1 : 0 });
    await shot('served');
  });
}

