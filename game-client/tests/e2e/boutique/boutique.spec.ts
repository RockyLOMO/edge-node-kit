import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { leaveHome, visitFromTown } from '../domains/portals';
import { expect } from '../helpers';

const test = testWithClock('10:07');
test('从小屋步行经小镇进入星光时尚馆', async ({ page }, info) => {
  await openScene(page);
  await leaveHome(page);
  await visitFromTown(page, 'boutique');
  await expect(page.locator('#app')).toHaveAttribute('data-game-scene', 'boutique');
  const room = page.locator('.immersive-scene-root[data-map-id="boutique"]');
  await expect(room).toBeVisible();
  await expect(room.getByLabel('Fashion House areas / 时尚馆分区')).toBeVisible();
  await page.screenshot({ path: info.outputPath('boutique-after.png') });
});
