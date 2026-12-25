import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { viewFashionArea, viewFashionStage } from './fixture';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { leaveHome, visitFromTown } from '../domains/portals';
import { expect, expectHealthyPage, readEconomy, swipeTouch } from '../helpers';
import type { Page } from '@playwright/test';

const test = testWithClock('10:07');
const arrival=scaledTimeout('ACTOR_ARRIVED',75_000);
test.beforeEach(()=>test.setTimeout(scaledTimeout('TEST_TOTAL',180_000)));
async function enterStage(page:Page) {
  await openScene(page);
  await leaveHome(page);
  await visitFromTown(page,'boutique');
  return viewFashionStage(page);
}

test('舞台试穿不入库，拉幕走到台前后谢幕',async ({page},info)=>{
  const room=await enterStage(page);
  const before=await readEconomy(page);
  const stage=room.locator('[data-boutique-station="runway"]');
  await stage.tap();
  await room.locator('[data-stage-theme="free"]').tap({timeout:arrival});
  await room.locator('[data-stage-start]').tap();
  const curtain=room.locator('[data-stage-curtain]');
  await expect(curtain).toBeVisible({timeout:arrival});
  const box=(await curtain.boundingBox())!;
  const from={x:box.x+box.width/2,y:box.y+box.height*.58};
  await swipeTouch(page,from,{x:from.x+box.width*.36,y:from.y},8,{cancel:true});
  await expect(curtain).toBeVisible();
  await swipeTouch(page,from,{x:from.x+box.width*.36,y:from.y});
  await room.locator('[data-stage-turn]').tap({timeout:arrival});
  // The player's camera stays manual during the performance. Follow the final marker with the corner button.
  await viewFashionArea(page,['audience']);
  const wave=room.locator('[data-stage-pose="wave"]');
  await expect(wave).toBeVisible({timeout:arrival});
  await expect(room.locator('[data-entity="player"]')).toBeInViewport();
  await page.screenshot({path:info.outputPath('runway-finale.png'),scale:'css'});
  await wave.tap();
  await viewFashionArea(page,['stage']);
  await expect(room.getByText('Bravo!',{exact:false})).toBeVisible({timeout:arrival});
  await page.screenshot({path:info.outputPath('runway.png'),scale:'css'});
  const after=await readEconomy(page);
  expect(after.coins).toBe(before.coins);
  expect(after.ownedItems).toEqual(before.ownedItems);
  await expectHealthyPage(page);
});
test('摄影棚取消快门后重拍，照片只保存一次', async ({page},info)=>{
  const room=await enterStage(page);
  const station=room.locator('[data-boutique-station="photo"]');
  await station.tap();
  await room.locator('[data-photo-shutter]').tap({timeout:arrival});
  await room.locator('[data-stage-close="photo"]').tap();
  await expect(room.locator('[data-photo-save]')).toHaveCount(0);
  await station.tap();
  await room.locator('[data-photo-background]').tap();
  await room.locator('button[data-photo-drag="balloons"]').tap();
  await expect(room.locator('g[data-photo-drag="balloons"]')).toBeVisible();
  await page.screenshot({path:info.outputPath('photo-studio.png'),scale:'css'});
  await room.locator('[data-photo-shutter]').tap({timeout:arrival});
  await room.locator('[data-photo-save]').tap();
  await room.getByText('Open Photos',{exact:true}).tap();
  await expect(page.locator('[data-sp-photo]')).toHaveCount(1);
  await page.locator('[data-sp-photo]').first().tap();
  await expect(page.locator('[data-photo-wall]')).toBeVisible();
  await expectHealthyPage(page);
});
