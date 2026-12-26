import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { facingDirFromDelta } from '../../../src/core/actor/petAi';
import { walkingDirection } from '../../../src/core/scene/town/townLife';
import { busStopAnchors48, TOWN_ACTIVITY_ANCHORS, townProps } from '../../../src/core/scene/town/townProps';
import { buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { STREET_DIALOGUE } from '../../../src/core/voice/streetDialogue.mjs';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { frameForecourt } from '../domains/portals';
import { playerWorld, walkTownTo } from '../domains/townWalk';
import { expect, expectHealthyPage, readSave, tapWhenClear } from '../helpers';
import { injectWeather, weatherDto } from '../weatherFixture';

const test = testWithClock('10:30');

async function answer(page: Page, npc: Locator, cue: 'directions' | 'route') {
  const id = await npc.getAttribute('data-npc-id');
  const aside = page.locator(`.dialogue-aside[data-open="true"][data-cue="${cue}"][data-resident="${id}"]`);
  await expect(aside).toHaveAttribute('data-speaker', 'player');
  const question = await aside.getAttribute('data-variant');
  const pair = STREET_DIALOGUE[cue].variants.find(p => p.first.id === question)!;
  await expect(aside).toContainText(pair.first.en);
  const manual = aside.locator('.dialogue-aside-reply');
  if (await manual.isVisible()) await manual.tap(); // Parent voice setting off: read each turn at the child's pace.
  const reply = cue === 'route' ? pair.negative! : pair.reply;
  await expect(aside).toHaveAttribute('data-speaker', 'npc', { timeout: scaledTimeout('UI_READY', 10_000) });
  await expect(aside).toHaveAttribute('data-variant', reply.id);
  await expect(aside).toContainText(reply.en);
  await expect(aside).toContainText(reply.zh);
  await expect(npc.locator('[data-gesture="point"]:visible').first()).toBeVisible();
  return { aside, reply };
}

test('74 指路问答：镇长指向真正步道，居民核实 2 路不到公园，两次均可重听和取消 @town', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
  const capture = (name: string) => page.screenshot({ scale: 'css',
    path: process.env.PLAN74_GUIDE_OUT ? join(process.env.PLAN74_GUIDE_OUT, name + '.png') : info.outputPath(name + '.png') });
  await injectWeather(page, weatherDto('clear', 0, 19, '上海'));
  await openScene(page, 'town');
  const before = await readSave(page);
  const mayor = TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_mayor')!;
  const park = TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_park_bench')!;
  const beside = { x: mayor.x - 55, y: mayor.y };
  await frameForecourt(page, beside);
  await walkTownTo(page, beside, { sprint: true, arriveWithin: 38, settleMs: scaledTimeout('ACTOR_ARRIVED', 80_000) });
  const player = await playerWorld(page);
  const turn = walkingDirection(buildTownNavGrid(), player, park);
  if (typeof turn === 'string') throw new Error('No pedestrian path from the mayor to the park');
  const resident = page.locator('.world-npc[data-npc-id="claire"]');
  await tapWhenClear(page, resident);
  await page.locator('[data-oam-action="ask_park"]').tap();
  const walk = await answer(page, resident, 'directions');
  const marker = page.locator('[data-street="direction"]');
  await expect(marker).toBeVisible();
  await expect(resident).toHaveAttribute('data-facing', facingDirFromDelta(turn.x - mayor.x, turn.y - mayor.y));
  await capture('guide-01-walking');
  await walk.aside.locator('.dialogue-aside-line').tap();
  await expect(walk.aside).toHaveAttribute('data-variant', walk.reply.id);
  expect(await playerWorld(page)).toEqual(player);
  const east = busStopAnchors48().find(stop => stop.id === 'bus_home_e')!;
  const sign = townProps().byKind('town.bus_stop').find(p => p.busStopId === east.id)!;
  // 主动取消（Escape）：在 Claire 仍在屏内时关闭旁白，立即同步清除她的指向手势（屏外角色外观按渲染器裁剪契约延迟物化）；
  // 地面箭头按自身 2s 生命周期自然消退，随后拉远镜头离开现场，旁白与方向标保持关闭。
  await page.keyboard.press('Escape');
  await expect(walk.aside).toHaveCount(0);
  await expect(resident.locator('[data-gesture="point"]')).toHaveCount(0);
  await frameForecourt(page, { x: (sign.x + east.wait.x) / 2, y: east.wait.y });
  await expect(marker).toHaveCount(0);
  await expect(walk.aside).toHaveCount(0);
  await walkTownTo(page, east.queue[1], { sprint: true, arriveWithin: 46, settleMs: scaledTimeout('ACTOR_ARRIVED', 140_000) });
  const stopSign = page.locator('[data-prop="' + sign.id + '"]');
  const signBox = (await stopSign.boundingBox())!;
  await tapWhenClear(page, stopSign, { position: { x: signBox.width / 2, y: 60 } });
  const stopPanel = page.locator('[data-bus-stop-panel="destinations"][data-bus-stop="' + east.id + '"]');
  await expect(stopPanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  // 目的站分多页展示时逐页核对：全部目的站动作里没有「公园站」直达，第 2 页最后是「到公园吗？」问车入口
  const page1Dest = await stopPanel.locator('[data-oam-action^="to_"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-oam-action')));
  expect(page1Dest.length).toBeGreaterThan(0);
  expect(page1Dest).not.toContain('to_bus_park');
  await expect(stopPanel.locator('[data-oam-next="true"]')).toBeEnabled();
  await stopPanel.locator('[data-oam-next="true"]').tap();
  await expect(stopPanel.locator('[data-oam-next="true"]')).toBeDisabled();
  const page2Dest = await stopPanel.locator('[data-oam-action^="to_"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-oam-action')));
  expect(page2Dest).not.toContain('to_bus_park');
  expect(new Set([...page1Dest, ...page2Dest]).size).toBe(page1Dest.length + page2Dest.length);
  const atStop = await playerWorld(page);
  await stopPanel.locator('[data-oam-action="ask_park"]').tap();
  const routeAside = page.locator('.dialogue-aside[data-open="true"][data-cue="route"]');
  await expect(routeAside).toHaveAttribute('data-resident', /.+/);
  const neighbourId = (await routeAside.getAttribute('data-resident'))!;
  const neighbour = page.locator('.world-npc[data-npc-id="' + neighbourId + '"]');
  const bus = await answer(page, neighbour, 'route');
  await expect(stopPanel).toHaveCount(0);
  await capture('guide-02-bus');
  await bus.aside.locator('.dialogue-aside-line').tap();
  await expect(bus.aside).toHaveAttribute('data-variant', bus.reply.id);
  expect(await playerWorld(page)).toEqual(atStop);
  await frameForecourt(page, mayor);
  await expect(bus.aside).toHaveCount(0);
  const after = await readSave(page);
  expect(after?.npcs).toEqual(before?.npcs);
  expect(after?.quests).toEqual(before?.quests);
  expect(after?.inventory).toEqual(before?.inventory);
  await expectHealthyPage(page);
});
