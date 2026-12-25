import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { createCharacter, dismissGuide, expect, goHomeZone, openApp, swipeTouch, test, waitForHomeCameraSettled } from '../helpers';
import { whenIdle } from '../domains/fixture';

async function tapWorld(page: Page, x: number, y: number): Promise<void> {
  const screen = await page.locator('svg.live-room-canvas').evaluate((element, point) => {
    const canvas = element as unknown as SVGSVGElement;
    const projected = new DOMPoint(point.x, point.y).matrixTransform(canvas.getScreenCTM()!);
    return { x: projected.x, y: projected.y };
  }, { x, y });
  await page.touchscreen.tap(screen.x, screen.y);
}

async function actorX(page: Page): Promise<number> {
  return page.locator('svg.live-room-canvas [data-entity="player"]').evaluate((element) => {
    const actor = element as unknown as SVGGElement;
    return actor.transform.baseVal.getItem(0).matrix.e;
  });
}

async function captureCrossing(page: Page, path: string) {
  const sampleHandle = await page.waitForFunction(() => {
    const world = document.querySelector('svg.live-room-canvas [data-layer="y-sorted"]');
    const player = world?.querySelector<SVGGElement>(':scope > [data-entity="player"]');
    const rear = world?.querySelector(':scope > [data-garden-door-rear-jamb]');
    const near = world?.querySelector(':scope > [data-garden-wall-segment="0"]');
    const farGlass = world?.querySelector(':scope > [data-home-prop="garden_auto_door"]');
    const nearGlass = world?.querySelector(':scope > [data-home-part-of="garden_auto_door"]');
    const body = player?.querySelector('.char-flip');
    const face = near?.querySelector('[data-garden-wall-face]');
    if (!world || !player || !rear || !near || !farGlass || !nearGlass || !body || !face) return null;
    const { e: x, f: y } = player.transform.baseVal.getItem(0).matrix;
    if (x < 1238 || x > 1253 || y < 185 || y > 215) return null;
    const actorBox = body.getBoundingClientRect();
    const wallBox = face.getBoundingClientRect();
    const overlapX = Math.min(actorBox.right, wallBox.right) - Math.max(actorBox.left, wallBox.left);
    const overlapY = Math.min(actorBox.bottom, wallBox.bottom) - Math.max(actorBox.top, wallBox.top);
    if (overlapX <= 0 || overlapY <= 0) return null;
    const children = Array.from(world.children);
    return {
      x, y, overlapX, overlapY,
      rear: children.indexOf(rear), player: children.indexOf(player), near: children.indexOf(near),
      farGlass: children.indexOf(farGlass), nearGlass: children.indexOf(nearGlass),
      rearHit: getComputedStyle(rear).pointerEvents,
      nearHit: getComputedStyle(near).pointerEvents,
    };
  }, undefined, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  await page.screenshot({ path, scale: 'css' });
  const sample = (await sampleHandle.jsonValue())!;
  await sampleHandle.dispose();
  expect(sample.x).toBeGreaterThanOrEqual(1238);
  expect(sample.x).toBeLessThanOrEqual(1253);
  expect(sample.y).toBeGreaterThan(140);
  expect(sample.y).toBeLessThan(260);
  expect(sample.overlapX * sample.overlapY).toBeGreaterThan(0);
  expect(sample.rear).toBeLessThan(sample.player);
  expect(sample.near).toBeGreaterThan(sample.player);
  expect(sample.farGlass).toBeGreaterThanOrEqual(0);
  expect(sample.farGlass).toBeLessThan(sample.player);
  expect(sample.nearGlass).toBeGreaterThan(sample.player);
  expect([sample.rearHit, sample.nearHit]).toEqual(['none', 'none']);
  return sample;
}

test('厨房院门从两侧行走感应，门扇重复使用，实体墙参加世界遮挡', async ({ page }, testInfo) => {
  await openApp(page);
  await createCharacter(page, { pet: /小黄鸭/ });
  await dismissGuide(page);
  await goHomeZone(page, 'kitchen');
  // Keep the doorway and a patch of clear garden ground away from floating controls.
  await swipeTouch(page, { x: 850, y: 660 }, { x: 575, y: 660 });
  await waitForHomeCameraSettled(page);
  const door = page.locator('[data-home-prop="garden_auto_door"]');
  const doorHandle = await door.elementHandle();
  expect(doorHandle).toBeTruthy();
  const leaves = page.locator('[data-sliding-door="garden_auto_door"] [data-sliding-leaf]');
  await expect(leaves).toHaveCount(2);
  const startLeaf = await leaves.first().elementHandle();
  const endLeaf = await leaves.last().elementHandle();
  const playerHandle = await page.locator('svg.live-room-canvas [data-entity="player"]').elementHandle();

  const treeHits = await page.locator('svg.live-room-canvas').evaluate(element => {
    const svg = element as unknown as SVGSVGElement;
    const transform = svg.getScreenCTM()!;
    return [1225, 1250].map(x => {
      const point = new DOMPoint(x, 90).matrixTransform(transform);
      return document.elementsFromPoint(point.x, point.y).some(node =>
        node.closest('[data-home-prop="garden_tree_shade_01"]') !== null);
    });
  });
  expect(treeHits).toEqual([false, true]);

  await tapWorld(page, 1180, 197);
  await whenIdle(page);
  await expect.poll(() => actorX(page), { timeout: scaledTimeout('ACTOR_ARRIVED') }).toBeCloseTo(1180, -1);
  await expect(door).toHaveAttribute('data-door-open', '0');
  await page.screenshot({ path: testInfo.outputPath('kitchen-door-closed.png'), scale: 'css' });

  await tapWorld(page, 1219, 197);
  await whenIdle(page);
  await expect(door).toHaveAttribute('data-door-open', '100', { timeout: scaledTimeout('ACTION') });
  await page.screenshot({ path: testInfo.outputPath('kitchen-door-near.png'), scale: 'css' });
  await tapWorld(page, 1180, 197);
  await whenIdle(page);
  await expect(door).toHaveAttribute('data-door-open', '0', { timeout: scaledTimeout('ACTION') });

  await tapWorld(page, 1372, 201);
  const outbound = await captureCrossing(page, testInfo.outputPath('crossing-doorway.png'));
  await expect(door).toHaveAttribute('data-door-open', '100', { timeout: scaledTimeout('ACTION') });
  await expect(door).toHaveAttribute('data-door-gsap', 'true');
  const offsets = await leaves.evaluateAll(nodes => nodes.map(node => {
    const leaf = node as unknown as SVGGElement;
    const { e, f } = leaf.transform.baseVal.getItem(0).matrix;
    return [e, f];
  }));
  expect(offsets[0]![0]).toBeLessThan(0);
  expect(offsets[0]![1]).toBeLessThan(0);
  expect(offsets[1]![0]).toBe(-offsets[0]![0]!);
  expect(offsets[1]![1]).toBe(-offsets[0]![1]!);
  await page.screenshot({ path: testInfo.outputPath('kitchen-door-open.png'), scale: 'css' });
  await expect.poll(() => actorX(page), { timeout: scaledTimeout('ACTOR_ARRIVED') }).toBeGreaterThan(1350);
  await expect(door).toHaveAttribute('data-door-open', '0', { timeout: scaledTimeout('ACTION') });
  await page.screenshot({ path: testInfo.outputPath('yard-after-passage.png'), scale: 'css' });

  await tapWorld(page, 1180, 194);
  const inbound = await captureCrossing(page, testInfo.outputPath('crossing-doorway-return.png'));
  await expect(door).toHaveAttribute('data-door-open', '100', { timeout: scaledTimeout('ACTION') });
  await expect.poll(() => actorX(page), { timeout: scaledTimeout('ACTOR_ARRIVED') }).toBeLessThan(1200);
  await expect(door).toHaveAttribute('data-door-open', '0', { timeout: scaledTimeout('ACTION') });
  expect(await doorHandle!.evaluate(element => element === document.querySelector('[data-home-prop="garden_auto_door"]'))).toBe(true);
  expect(await startLeaf!.evaluate(element => element === document.querySelector('[data-sliding-door="garden_auto_door"] [data-sliding-leaf="start"]'))).toBe(true);
  expect(await endLeaf!.evaluate(element => element === document.querySelector('[data-sliding-door="garden_auto_door"] [data-sliding-leaf="end"]'))).toBe(true);
  const layer = page.locator('svg.live-room-canvas [data-layer="y-sorted"]');
  await expect(layer.locator(':scope > [data-home-prop="garden_auto_door"]')).toHaveCount(1);
  await expect(layer.locator(':scope > [data-home-wall="garden_door_wall"]')).toHaveCount(2);

  await tapWorld(page, 1236, 304);
  await whenIdle(page);
  const below = await layer.evaluate(element => {
    const order = Array.from(element.children);
    const player = element.querySelector<SVGGElement>(':scope > [data-entity="player"]')!;
    const near = element.querySelector(':scope > [data-garden-wall-segment="0"]')!;
    const tail = element.querySelector(':scope > [data-garden-wall-segment="1"]')!;
    const { e: x, f: y } = player.transform.baseVal.getItem(0).matrix;
    return { x, y, player: order.indexOf(player), near: order.indexOf(near), tail: order.indexOf(tail) };
  });
  expect(below.x).toBeCloseTo(1236, -1);
  expect(below.y).toBeCloseTo(304, -1);
  expect(below.near).toBeLessThan(below.player);
  expect(below.player).toBeLessThan(below.tail);
  await page.screenshot({ path: testInfo.outputPath('in-front-of-wall.png'), scale: 'css' });
  await testInfo.attach('crossing-geometry', { body: JSON.stringify({ outbound, inbound, below }), contentType: 'application/json' });
  expect(await playerHandle!.evaluate(element => element === document.querySelector('svg.live-room-canvas [data-entity="player"]'))).toBe(true);
});
