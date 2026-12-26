import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { TOWN_ACTIVITY_ANCHORS,townProps } from '../../../src/core/scene/town/townProps';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { frameForecourt } from '../domains/portals';
import { playerWorld } from '../domains/townWalk';
import { coinsOf,expect,expectHealthyPage,outfitOf,readSave,waitForSceneCameraSettled } from '../helpers';
import { injectWeather,weatherDto } from '../weatherFixture';

const test=testWithClock('14:10');
const garden=TOWN_ACTIVITY_ANCHORS.find(a=>a.id==='t_garden_view')!;
const props=townProps();
const clear=(page:Page,temperature:number)=>injectWeather(page,weatherDto('clear',0,temperature,'上海'));

async function checkPour(actor:Locator,bed:string) {
  const stream=actor.locator('[data-street="watering"]:visible');
  await expect(stream).toHaveCount(1,{timeout:scaledTimeout('ACTOR_ARRIVED',60_000)});
  const placement=await stream.evaluate((flow:SVGGElement,name)=>{
    const spout=flow.parentElement!.querySelector<SVGEllipseElement>('[data-spout]')!;
    const path=flow.querySelector('path')!;
    const stem=document.querySelector<SVGGElement>('[data-prop="'+name+'"] [data-flower-stems]')!;
    const origin=new DOMPoint(spout.cx.baseVal.value,spout.cy.baseVal.value).matrixTransform(spout.getScreenCTM()!);
    const start=path.getPointAtLength(0).matrixTransform(path.getScreenCTM()!);
    const end=path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM()!)
      .matrixTransform((stem.parentElement as unknown as SVGGElement).getScreenCTM()!.inverse());
    return {error:Math.hypot(origin.x-start.x,origin.y-start.y), within:Math.abs(end.x)<=Number(stem.dataset.flowerStems)+.15,
      soilError:Math.abs(end.y-Number(stem.dataset.soilY)), bent:stem.hasAttribute('transform')};
  },bed);
  expect(placement.error).toBeLessThan(.2);
  expect(placement.within).toBe(true);
  expect(placement.soilError).toBeLessThan(.2);
  expect(placement.bent).toBe(true);
}

test('晴雨雪切换，居民撑伞，花坛接水后复原，主角走近才能浇花 @town',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',160_000));
  const shot=(name:string)=>page.screenshot({scale:'css',path:process.env.PLAN74_WEATHER_SHOTS?
    join(process.env.PLAN74_WEATHER_SHOTS,name+'.png'):info.outputPath(name+'.png')});
  await injectWeather(page,weatherDto('rain',2,18,'上海'));
  await openScene(page,'town');
  const world=page.locator('[data-town-2d]');
  await expect(world).toHaveAttribute('data-weather','rainy');
  await waitForSceneCameraSettled(page,'.town-2d-svg','viewBox');
  const before=(await readSave(page))!;
  const player=page.locator('[data-town-player="true"]');
  const first=await playerWorld(page);
  const gardener=page.locator('.world-npc[data-npc-id="lily"]');
  const canopy=gardener.locator('[data-handheld-id="umbrella_basic"]');
  const outerwear=gardener.locator('.dir-down .layer-outerwear').first();
  await frameForecourt(page,garden);
  await expect(gardener).toBeInViewport();
  await expect(gardener).toHaveAttribute('data-activity','garden_care');
  await expect(gardener.locator('[data-handheld-id="umbrella_basic"]:visible')).toHaveCount(1);
  await expect(outerwear).toHaveAttribute('data-geometry',/^outerwear_(pond|kite)$/);
  await expect(player.locator('[data-handheld-id="umbrella_basic"]')).toHaveCount(0);
  await expect(gardener.locator('[data-gesture-prop="watering_can"]')).toHaveCount(0);
  await shot('01-rain');
  await injectWeather(page,weatherDto('snow',2,-4,'上海'));
  await expect(world).toHaveAttribute('data-weather','snowy',{timeout:15_000});
  await expect(canopy).toHaveCount(0);
  await expect(outerwear).toHaveAttribute('data-geometry',/^outerwear_(stand|shawl)$/);
  await shot('02-snow');
  await clear(page,33);
  await expect(world).toHaveAttribute('data-weather','sunny',{timeout:15_000});
  await checkPour(gardener,garden.owner!);
  await shot('03-garden');
  await expect(outerwear).toHaveAttribute('data-geometry',/^outerwear_(mint_crop|sketch)$/);
  await expect(gardener.locator('[data-gesture-prop="watering_can"]')).toHaveCount(0);
  await expect(page.locator('[data-prop="'+garden.owner+'"] [data-flower-stems]')).not.toHaveAttribute('transform',/.+/);
  expect(await playerWorld(page)).toEqual(first);
  const bed=props.byId('home_bed_e')!;
  await frameForecourt(page,bed);
  await page.locator('[data-prop="'+bed.id+'"] > rect').first().tap();
  await checkPour(player,bed.id);
  const end=await playerWorld(page);
  expect(Math.hypot(end.x-bed.x,end.y-bed.y)).toBeLessThan(85);
  expect(end).not.toEqual(first);
  await shot('04-water');
  await expect(player.locator('[data-gesture-prop="watering_can"]')).toHaveCount(0);
  await injectWeather(page,weatherDto('cloudy',0,23,'上海'));
  await expect(world).toHaveAttribute('data-weather','cloudy',{timeout:15_000});
  await frameForecourt(page,garden);
  await expect(gardener).toBeInViewport();
  await expect(outerwear).toHaveCount(0);
  await expect(canopy).toHaveCount(0);
  await shot('05-restored');
  const after=(await readSave(page))!;
  expect(coinsOf(after)).toBe(coinsOf(before));
  expect(outfitOf(after)).toEqual(outfitOf(before));
  expect(after.inventory?.physical).toEqual(before.inventory?.physical);
  expect(after.npcs?.outfits).toEqual(before.npcs?.outfits);
  await expectHealthyPage(page);
});
