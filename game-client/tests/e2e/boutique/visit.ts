import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { leaveHome, visitFromTown } from '../domains/portals';
import { expect } from '../helpers';
import { viewFashionArea } from './fixture';

/** The cached-asset tests start on a freshly created or a resumed character. */
export async function visitFashionHouse(page:Page) {
  const scene=page.locator('#app[data-game-scene]');
  await expect(scene).toHaveAttribute('data-game-scene',/^(home|town|boutique)$/);
  const map=await scene.getAttribute('data-game-scene');
  if (map==='home') await leaveHome(page);
  if (map!=='boutique') await visitFromTown(page,'boutique');
  await expect(page.locator('.btq-world')).toBeVisible();
}

/** Selecting this hanger plays the same packaged blue-dress clip without buying anything. */
export async function blueDressHanger(page:Page) {
  await visitFashionHouse(page);
  const room=await viewFashionArea(page,['clothes','gowns'],'gown1');
  await room.locator('[data-boutique-station="gown1"]').tap();
  const rack=room.locator('[data-boutique-view="rack"]');
  await expect(rack).toBeVisible({timeout:scaledTimeout('ACTOR_ARRIVED',75_000)});
  const dress=rack.locator('[data-boutique-item="dress_blue"]');
  await expect(dress).toBeVisible();
  return {rack,dress};
}
