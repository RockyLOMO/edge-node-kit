import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { BOUTIQUE_ANCHORS } from '../../../src/core/scene/boutique/boutiqueMap';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { coinsOf,content,expect,expectHealthyPage,outfitOf,ownedItemsOf,readSave,waitForSceneCameraSettled } from '../helpers';
import { viewFashionArea } from './fixture';
import { visitFashionHouse } from './visit';

// Start before the public 10:00 appointment. World time advances at its ordinary rate throughout.
const test=testWithClock('09:59');

/** The dress root also owns articulated arms. Compare both garment panels without their neighbouring limbs. */
async function dressArt(actor:Locator) {
  return actor.locator('.dir-down .layer-dress').first().evaluate(el=>
    Array.from(el.querySelectorAll(':scope > .layer-skirt,:scope > .layer-dress-body'),panel=>({
      sku:panel.getAttribute('data-garment'),geometry:panel.getAttribute('data-geometry'),
      drawing:Array.from(panel.querySelectorAll('path,rect,circle,ellipse,polygon'),p=>
        [p.tagName,p.getAttribute('d'),p.getAttribute('fill')?.replace(/url\(#[^)]+\)/g,'paint')]),
    })));
}
async function feet(actor:Locator) {
  return actor.evaluate((el:SVGGElement)=>{
    const point=new DOMPoint().matrixTransform(el.getScreenCTM()!).matrixTransform(el.ownerSVGElement!.getScreenCTM()!.inverse());
    return {x:Math.round(point.x),y:Math.round(point.y)};
  });
}

async function expectClearDisplay(room:Locator,actor:Locator,mirror:Locator) {
  const rail=room.locator('[data-fitting-header]');
  await expect(rail).toBeInViewport();
  const bounds=(await rail.boundingBox())!;
  for (const subject of [actor,mirror]) {
    const bodice=subject.locator('.dir-view .layer-dress-body:visible');
    await expect(bodice).toHaveCount(1);
    const dress=(await bodice.boundingBox())!;
    expect(bounds.y+bounds.height).toBeLessThan(dress.y);
  }
}

test('可可从衣架带走样衣，在镜前试穿、转身展示并换回原装 @boutique', async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',200_000));
  const shot=(name:string)=>page.screenshot({scale:'css',path:process.env.PLAN74_FASHION_SHOTS
    ?join(process.env.PLAN74_FASHION_SHOTS,name+'.png'):info.outputPath(name+'.png')});
  await openScene(page);
  await visitFashionHouse(page);
  // The shared indoor landing stays blocked while the player is standing on it. Camera navigation
  // does not move them. Walk to the shopping bag stand before looking towards the dress racks.
  await waitForSceneCameraSettled(page,'.btq-world','viewBox');
  const player=page.locator('.btq-world .boutique-player');
  expect(await feet(player)).toEqual(BOUTIQUE_ANCHORS.door);
  const stand=BOUTIQUE_ANCHORS.bagStand;
  const tap=await page.locator('.btq-world').evaluate((svg:SVGSVGElement,p)=>{
    const screen=new DOMPoint(p.x,p.y).matrixTransform(svg.getScreenCTM()!);
    return {x:screen.x,y:screen.y};
  },stand);
  await page.touchscreen.tap(tap.x,tap.y);
  await expect.poll(async()=>{
    const position=await feet(player);
    return Math.hypot(position.x-stand.x,position.y-stand.y);
  }).toBeLessThan(3);
  const before=(await readSave(page))!;
  const room=await viewFashionArea(page,['clothes','gowns'],'gown2');
  const actor=room.locator('.world-npc[data-npc-id="chloe"]');
  const fitting=room.locator('[data-boutique-part="fitting1"]');
  const door=fitting.locator('[data-sliding-door="fitting1"]');
  const mirror=room.locator('[data-boutique-station="fitting1"] [data-mirror-resident="chloe"]');
  const wait=(step:string,time:number)=>expect(actor).toHaveAttribute('data-fitting-step',step,
    {timeout:scaledTimeout('ACTOR_ARRIVED',time)});
  await wait('carry',115_000);
  await expect(actor).toHaveCount(1);
  await expect(actor).toBeInViewport();
  expect(await feet(actor)).toEqual(BOUTIQUE_ANCHORS.gown2);
  const sample=(await actor.getAttribute('data-fitting-sample'))!;
  const garment=content.item(sample)!;
  expect(garment.slot).toBe('dress');
  expect(garment.words).toContain('bow');
  expect(garment.words.some(w=>w==='pink'||w==='blue')).toBe(true);
  await expect(actor.locator('[data-slot-item="'+sample+'"] > g').first()).toBeAttached();
  const original=await dressArt(actor);
  expect(original).toHaveLength(2);
  expect(original.every(p=>p.drawing.length>0 && p.sku===content.npcs.get('chloe')!.look.outfit.dress)).toBe(true);
  await shot('01-rail');
  await expect(actor).toHaveClass(/is-walking/,{timeout:scaledTimeout('ACTOR_ARRIVED',30_000)});
  await wait('change',12_000);
  expect(await feet(actor)).toEqual(BOUTIQUE_ANCHORS.inside1);
  await expect(actor.locator('[data-slot-item]')).toHaveCount(0);
  await expect(fitting.locator('[data-fitting-light]')).toHaveAttribute('data-fitting-light','busy');
  await expect(door).toHaveAttribute('data-door-open','0');
  await shot('02-curtain');
  await wait('mirror',6_000);
  await expect(actor).toHaveAttribute('data-facing','up');
  await expect(door).toHaveAttribute('data-door-open','100');
  await expect(mirror).toBeInViewport();
  await expect(mirror.locator('.mirror-player-reflection')).toHaveAttribute('data-facing','down');
  const shown=await dressArt(actor);
  expect(shown).toHaveLength(2);
  expect(shown.every(p=>p.drawing.length>0 && p.sku===sample && p.geometry===garment.geometryId)).toBe(true);
  expect(shown.map(p=>p.drawing)).not.toEqual(original.map(p=>p.drawing));
  expect(shown).not.toEqual(original);
  expect(await dressArt(mirror)).toEqual(shown);
  await expectClearDisplay(fitting,actor,mirror);
  await shot('03-mirror');
  await wait('show',6_000);
  await expect(actor).toHaveAttribute('data-facing','down');
  await expect(mirror.locator('.mirror-player-reflection')).toHaveAttribute('data-facing','up');
  expect(await feet(actor)).toEqual(BOUTIQUE_ANCHORS.inside1);
  expect(await dressArt(actor)).toEqual(shown);
  await expectClearDisplay(fitting,actor,mirror);
  await shot('04-show');
  await wait('restore',6_000);
  await expect(door).toHaveAttribute('data-door-open','0');
  await wait('ready',6_000);
  await expect(door).toHaveAttribute('data-door-open','100');
  await expect(actor.locator('[data-slot-item]')).toHaveCount(0);
  expect(await dressArt(actor)).toEqual(original);
  await shot('05-restored');
  await expect(fitting.locator('[data-fitting-light]')).toHaveAttribute('data-fitting-light','free',
    {timeout:scaledTimeout('ACTOR_ARRIVED',20_000)});
  await expect(mirror).toHaveCount(0);
  await expect(actor).not.toHaveAttribute('data-fitting-step',/.+/);
  const after=(await readSave(page))!;
  expect(ownedItemsOf(after)).toEqual(ownedItemsOf(before));
  expect(coinsOf(after)).toBe(coinsOf(before));
  expect(outfitOf(after)).toEqual(outfitOf(before));
  expect(after.inventory?.physical).toEqual(before.inventory?.physical);
  expect(after.npcs?.outfits).toEqual(before.npcs?.outfits);
  await expectHealthyPage(page);
});
