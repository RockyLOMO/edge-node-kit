import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { leaveHome, visitFromTown } from '../domains/portals';
import { expect, expectHealthyPage, readEconomy } from '../helpers';
import { viewFashionArea } from './fixture';

const test=testWithClock('10:07');
test('理货员接车、按图挂衣、还车后只领一次工资',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',180_000));
  await openScene(page);
  await leaveHome(page);
  await visitFromTown(page,'boutique');
  const arrival=scaledTimeout('ACTOR_ARRIVED',75_000);
  const room=await viewFashionArea(page,['checkout'],'checkout');
  const station=(id:string)=>room.locator('[data-boutique-station="'+id+'"]');
  const manager=async()=>{
    await station('checkout').tap();
    await page.locator('[data-oam-action]').filter({hasText:'Work'}).tap();
  };
  const before=await readEconomy(page);
  await manager();
  await expect(room.locator('[data-work-role]')).toHaveCount(7,{timeout:arrival});
  await page.screenshot({path:info.outputPath('seven-posts.png')});
  await room.locator('[data-work-role="boutique_stock"]').tap();
  await expect.poll(async()=>(await readEconomy(page)).fashionJob?.role).toBe('boutique_stock');
  const job=(await readEconomy(page)).fashionJob!;
  const bench=room.locator('[data-boutique-view="job"]');
  const step=async(sequence:number)=>{
    await expect.poll(async()=>(await readEconomy(page)).fashionJob?.sequence,{timeout:arrival}).toBe(sequence);
    await expect(bench).toBeHidden();
  };
  // The loaded rail sits in front of the stockroom. Touch the actual trolley.
  await station('cart').tap();
  await room.locator('[data-work-action="receive_cart"]').tap({timeout:arrival});
  await step(1);
  await station('stockHooks').tap();
  const hooks=bench.locator('[data-work-hook]');
  await expect(hooks).toHaveCount(3,{timeout:arrival});
  await page.screenshot({path:info.outputPath('stock-hooks.png')});
  for (let i=0;i<3;i++) {
    const id=await hooks.nth(i).getAttribute('data-work-hook');
    await bench.locator('[data-work-item="'+id+'"]:enabled').first().tap();
    await hooks.nth(i).tap();
  }
  await bench.locator('[data-work-deliver]').tap();
  await step(2);
  await station('stock').tap();
  await room.locator('[data-work-action="return_cart"]').tap({timeout:arrival});
  await step(3);
  expect((await readEconomy(page)).coins).toBe(before.coins);
  await manager();
  await expect(room.locator('[data-work-step="ready"]')).toBeVisible({timeout:arrival});
  await room.locator('[data-work-continue]').tap();
  await expect.poll(async()=>(await readEconomy(page)).fashionJob ?? null,{timeout:scaledTimeout('SAVE_CLOUD')}).toBeNull();
  const after=await readEconomy(page);
  expect(after.coins).toBe(before.coins+job.wage);
  expect(after.physical).toEqual(before.physical);
  await expectHealthyPage(page);
});
