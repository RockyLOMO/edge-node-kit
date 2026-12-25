import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { payFashionBasket, viewFashionArea } from './fixture';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { visitFashionHouse } from './visit';
import {
  coinsOf, expect, expectHealthyPage, outfitOf, ownedItemsOf, readSave, saveUntil, swipeTouch, waitForSceneCameraSettled,
} from '../helpers';

const test=testWithClock('10:07');
const arrival=scaledTimeout('ACTOR_ARRIVED',75_000);
const station=(page:Page,id:string)=>page.locator(`[data-boutique-station="${id}"]`);
const view=(page:Page,id:string)=>page.locator(`[data-boutique-view="${id}"]`);
async function enter(page:Page) {
  await openScene(page);await visitFashionHouse(page);
  await waitForSceneCameraSettled(page,'.btq-world','viewBox');
  await expect(page.locator('[data-scene-hud="boutique"]')).toHaveClass(/is-immersive-hud/);
  // The scaled canvas is centred on Chromium's 1/64 CSS-pixel layout grid.
  const bounds=await page.locator('.btq-world').boundingBox();
  expect(bounds).not.toBeNull();
  for (const [edge,expected] of Object.entries({x:0,y:0,width:1180,height:820})) {
    expect(Math.abs(bounds![edge as keyof NonNullable<typeof bounds>]-expected),edge).toBeLessThanOrEqual(1/32);
  }
}
const zones=(page:Page,...ids:string[])=>viewFashionArea(page,ids);
async function center(button:Locator) {
  const b=await button.boundingBox();
  if (!b) throw new Error('Missing touch target');
  return {x:b.x+b.width/2,y:b.y+b.height/2};
}
async function exit(page:Page) {
  await station(page,'door').tap();
  await expect(page.locator('.town-2d-svg')).toBeVisible({timeout:arrival});
  await expect(page.locator('.boutique-scene')).toHaveCount(0);
}
test('购物试穿与镜头独立，实物吊牌、三间帘门、夹照和归还不改钱包',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',240_000));
  await enter(page);
  await page.screenshot({path:info.outputPath('window.png')});
  const before=(await readSave(page))!;
  const player=page.locator('.btq-world [data-entity="player"]');
  const pose=await player.getAttribute('transform');
  await zones(page,'clothes','gowns');
  expect(await player.getAttribute('transform')).toBe(pose);
  await station(page,'gown1').tap();
  const rack=view(page,'rack');
  await expect(rack).toBeVisible({timeout:arrival});
  await expect(rack.locator('[data-boutique-item]').first()).toBeVisible();
  const initial=await rack.locator('[data-boutique-item]').first().getAttribute('data-boutique-item');
  const p=await center(rack.locator('[data-boutique-item]').nth(1));
  await swipeTouch(page,p,{x:p.x-58,y:p.y});
  await expect(rack.locator('[data-boutique-item]').first()).not.toHaveAttribute('data-boutique-item',initial!);
  await page.screenshot({path:info.outputPath('rack.png')});
  const sample=rack.locator('[data-boutique-rail]');
  const id=await sample.getAttribute('data-boutique-rail');
  await sample.tap();
  await rack.locator('[data-boutique-close]').tap();
  await expect(player.locator('[data-slot-item="'+id+'"] > g').first()).toBeAttached();
  await zones(page,'fitting');
  const accessories=page.locator('[data-zone-nav-target="accessories"][aria-hidden="false"] .szn-en');
  await expect(accessories).toHaveText('Accessories');
  expect(await accessories.evaluate(el=>el.clientHeight<=parseFloat(getComputedStyle(el).lineHeight)+1)).toBe(true);
  await station(page,'fitting2').tap();
  const mirror=view(page,'fitting'), curtain=mirror.locator('[data-grab="curtain"]');
  await expect(curtain).toBeVisible({timeout:arrival});
  const edge=await center(curtain);
  await swipeTouch(page,{x:edge.x-175,y:edge.y},{x:edge.x+190,y:edge.y},8,{cancel:true});
  await expect(curtain).toBeVisible();
  await swipeTouch(page,{x:edge.x-175,y:edge.y},{x:edge.x+190,y:edge.y});
  await expect(curtain).toHaveCount(0);
  const garment=mirror.locator(`[data-boutique-sample="${id}"]`);
  const glass=mirror.locator('[data-grab="mirror"]');
  await swipeTouch(page,await center(garment),await center(glass));
  await expect(garment).toHaveAttribute('aria-pressed','true');
  const clip=mirror.locator('[data-grab="clip:A"]');
  await clip.tap();await expect(clip).toHaveAttribute('aria-pressed','true');
  const from=await center(glass);
  await swipeTouch(page,from,{x:from.x+78,y:from.y});
  await expect(glass.locator('svg.character-svg')).toHaveAttribute('data-facing','right');
  await page.screenshot({path:info.outputPath('mirror-and-clip.png')});
  await mirror.locator('[data-boutique-close]').tap();
  await expect(mirror).toHaveCount(0);
  await zones(page,'gowns','clothes','window');
  await exit(page);
  const after=(await readSave(page))!;
  expect(coinsOf(after)).toBe(coinsOf(before));
  expect(ownedItemsOf(after)).toEqual(ownedItemsOf(before));
  expect(outfitOf(after)).toEqual(outfitOf(before));
  await expectHealthyPage(page);
});

test('上下两排按相邻区域切换，试鞋左右脚均穿好才显示成套造型',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',240_000));
  await enter(page);
  await zones(page,'checkout','separates','shoes');
  await station(page,'shoes').tap();
  const rack=view(page,'rack');
  await expect(rack).toBeVisible({timeout:arrival});
  await rack.locator('[data-boutique-item^="shoes_"]').first().tap();
  await rack.locator('[data-boutique-try]').tap();
  const mirror=view(page,'fitting');
  const step=(id:string)=>mirror.locator(`[data-boutique-step="${id}"]`);
  await expect(step('lid')).toBeVisible({timeout:arrival});
  for(const id of ['lid','paper']) {
    const p=await center(step(id).locator('[data-grab="place:one"]'));
    await swipeTouch(page,p,{x:p.x,y:p.y-96});
  }
  await expect(step('shoes')).toBeVisible();
  const left=step('shoes').locator('.btq-place.left .btq-piece');
  const wrong=step('shoes').locator('[data-boutique-limb="right"]');
  await swipeTouch(page,await center(left),await center(wrong));
  await expect(left).toBeVisible();
  await left.tap();
  await expect(mirror.locator('[data-grab="mirror"]')).toHaveCount(0);
  await page.screenshot({path:info.outputPath('shoe-bench.png')});
  await step('shoes').locator('.btq-place.right .btq-piece').tap();
  if (await step('laces').count()) {
    await step('laces').locator('.btq-place.left .btq-piece').tap();
    await step('laces').locator('.btq-place.right .btq-piece').tap();
  }
  if (await step('strap').count()) await step('strap').locator('[data-grab]').tap();
  await expect(mirror.locator('[data-grab="mirror"]')).toBeVisible();
  await mirror.locator('[data-boutique-close]').tap();
  await zones(page,'accessories','studio','audience','stage','beauty','fitting','gowns','clothes','window');
  await exit(page);
});
test('选择、移除后重加，按小票算账并实际交现金，衣物只解锁一次',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',240_000));
  await enter(page);
  const before=(await readSave(page))!;
  await zones(page,'clothes');
  await station(page,'tops').tap();
  const rack=view(page,'rack');
  await expect(rack).toBeVisible({timeout:arrival});
  const buy=rack.locator('[data-boutique-add]');
  await rack.locator('[data-boutique-filter="top"]').tap();
  await rack.locator('[data-boutique-item="top_plain_star"]').tap();
  await rack.locator('[data-boutique-color="top_plain_star_p02"]').tap();
  const id=await buy.getAttribute('data-boutique-add');
  await buy.tap();await expect(buy).toBeDisabled();
  await rack.locator('[data-boutique-try]').tap();
  const mirror=view(page,'fitting');
  await expect(mirror.locator('[data-boutique-unpaid]')).toBeVisible();
  await mirror.locator('[data-boutique-close]').tap();
  await zones(page,'window','checkout');
  await station(page,'checkout').tap();
  await page.locator('[data-oam-action="checkout-0"]').tap();
  const receipt=page.locator('.modal-box').filter({has:page.locator('[data-boutique-order]')});
  await expect(receipt).toBeVisible({timeout:arrival});
  await receipt.locator('[data-boutique-line] button').tap();
  await expect(receipt.locator('[data-boutique-line]')).toHaveCount(0);
  await receipt.getByRole('button',{name:/Add this look/}).tap();
  await expect(receipt.locator('[data-boutique-line]')).toHaveCount(1);
  await page.screenshot({path:info.outputPath('basket-review.png')});
  const amount=await payFashionBasket(page,receipt);
  await page.getByRole('button',{name:/Wear now/}).tap();
  await saveUntil(page,s=>ownedItemsOf(s).includes(id!) && coinsOf(s)===coinsOf(before)-amount && outfitOf(s).top===id);
  await zones(page,'window');await exit(page);
  expect(ownedItemsOf((await readSave(page))!).filter(v=>v===id)).toHaveLength(1);
});
