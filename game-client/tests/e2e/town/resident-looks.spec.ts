/** 角色画稿验收及真实银行门前的体型、饰品与站位核对。 */
import { join } from 'node:path';
import { content, expect, expectHealthyPage, test } from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { leaveBank, visitFromTown } from '../domains/portals';
import { playerWorld } from '../domains/townWalk';
import { isHumanNpc } from '../../../src/core/actor/humanNpcs';
import { resolveEffectiveNpcLook, type HumanPresetLook } from '../../../src/core/actor/humanLooks';
import { TOWN_CAMERA_VIEW_H } from '../../../src/core/scene/town/townLayout';
import { TOWN_ACTIVITY_ANCHORS, townBenchLayout } from '../../../src/core/scene/town/townProps';
import type { FacingDir } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { residentOutfit } from '../../../src/renderers/actor/humanPresets';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { HUMAN_ART, WORLD_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';

const artwork = test.extend({ testAccount: false, fastVoicePack: false });

artwork('74 号居民去名牌合照、定妆表、制服和衣架缩略图 @town', async ({ page }, info) => {
  const residents = [...content.npcs.values()].filter(isHumanNpc)
    .map(n => resolveEffectiveNpcLook(content, n.id, null, 0)!);
  expect(residents).toHaveLength(25);
  const actor = (p: HumanPresetLook, facing: FacingDir = 'down', duty = false) =>
    renderCharacterSVG(p.look, content, {
      facing, bodyProfile: p.bodyProfile, uniform: residentOutfit(p, duty), still: true, expression: 'smile',
    });
  const sheet = async (name: string, groups: string[], columns: number, height: number, poses = 1) => {
    await page.setContent(`<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>
        body { margin: 0; background: #fffaf4 }
        main { display: grid; grid-template-columns: repeat(${columns}, 1fr); padding: 10px }
        section { display: flex; align-items: center; justify-content: center; padding: 6px 0;
          box-shadow: inset 0 0 0 1px #f3e1de; border-radius: 14px; background: #fff }
        section > svg { flex: none; height: ${height}px; width: ${height}px }
        section > .character-svg { overflow: visible; width: auto }
      </style><main>${groups.map(g => '<section>' + g + '</section>').join('')}</main>`);
    await expect(page.locator('section > svg')).toHaveCount(groups.length * poses);
    const valid = await page.locator('section > svg').evaluateAll(nodes => nodes.every(svg => {
      const box = svg.getBoundingClientRect();
      return box.width > 0 && box.right <= window.innerWidth && box.left >= 0 &&
        (svg.classList.contains('character-svg') || getComputedStyle(svg).overflow !== 'visible') &&
        !/NaN|undefined|Infinity/.test(svg.outerHTML) && svg.querySelectorAll('path').length > 0;
    }));
    expect(valid, name).toBe(true);
    const path = process.env.PLAN74_SHOTS ? join(process.env.PLAN74_SHOTS, name + '.png') : info.outputPath(name + '.png');
    await page.locator('main').screenshot({ path, scale: 'css' });
    await info.attach(name, { path, contentType: 'image/png' });
  };
  const playSize = HUMAN_ART.height * WORLD_ACTOR_SCALE * page.viewportSize()!.height / TOWN_CAMERA_VIEW_H;
  await sheet('residents-at-town-scale', residents.map(p => actor(p)), 5, playSize);
  await sheet('residents-turnaround', residents.map(p => actor(p) + actor(p, 'right') + actor(p, 'up')), 3, 152, 3);
  // Inspect actual filled hair at the bottom centre of the crown, not just overlapping boxes.
  // 分层契约：后颈发主体是紧邻 .layer-back-hair 的裸 path（hairNapeArt 直接输出 <path> 序列，非 <ellipse>）；
  // 侧视刘海由 fitHair 包在 <g> 内（非 .rig-head 直接子 path）；排除皮肤/腮红渐变填充，只认发片填充。
  const contacts = await page.locator('[data-headwear="crown_gold"]').evaluateAll(groups => groups.map(group => {
    const view = group.getAttribute('data-view');
    const svg = group.closest('svg')!;
    const hair = view === 'front'
      ? '.layer-front-hair path'
      : view === 'back'
        ? '.layer-back-hair + path'
        : '.rig-head path, .rig-head ellipse';
    const layers = [...svg.querySelectorAll<SVGGeometryElement>(hair)].filter(el => {
      const fill = el.getAttribute('fill') ?? '';
      return fill !== 'none' && !fill.includes('skinGrad') && !fill.includes('blushGrad');
    });
    const band = group.querySelector('path')!;
    const { x, width, y, height } = band.getBBox();
    const base = new DOMPoint(x + width / 2, y + height - 1).matrixTransform(band.getScreenCTM()!);
    return { view, attached: layers.some(layer => layer.isPointInFill(base.matrixTransform(layer.getScreenCTM()!.inverse()))) };
  }));
  expect(contacts).toEqual(['front', 'side', 'back'].map(view => ({ view, attached: true })));
  const workers = residents.filter(p => p.uniform);
  expect(workers.length).toBeGreaterThan(0);
  await sheet('residents-on-duty', workers.map(p => actor(p) + actor(p, 'down', true)), 3, 224, 2);
  const newStyles = new Set(content.raw.items.items.filter(i => i.paletteId === 'P13').map(i => i.geometryId));
  const free = content.raw.items.items.filter(i => i.geometryId && newStyles.has(i.geometryId) && i.price === 0);
  expect(free).toHaveLength(24);
  await sheet('resident-garments', free.map(i => renderItemIconSVG(i, 104)), 6, 150);
});

const day = testWithClock('10:30');
day('银行离场时迎宾员让出门口，长椅上的居民坐在座面 @town', async ({ page }, info) => {
  day.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  await openScene(page, 'town');
  await visitFromTown(page, 'bank');
  await leaveBank(page);
  const greeter = page.locator('.world-npc[data-npc-id="princess"]');
  const seated = page.locator('.world-npc[data-npc-id="brown"].is-seated');
  await expect(greeter).toBeInViewport({ timeout: scaledTimeout('UI_READY', 20_000) });
  await expect(seated).toBeInViewport({ timeout: scaledTimeout('UI_READY', 20_000) });
  await expect(greeter.locator('.dir-down [data-headwear="crown_gold"]')).toBeVisible();
  await expect(seated.locator('.is-seated-front')).toBeVisible();
  await expect(seated.locator('.is-seated-back')).toBeHidden();
  const at = await greeter.evaluate(el => {
    const world = el.closest<SVGSVGElement>('.town-2d-svg')!;
    const p = new DOMPoint(0, 0).matrixTransform((el as SVGGElement).getScreenCTM()!)
      .matrixTransform(world.getScreenCTM()!.inverse());
    return { x: p.x, y: p.y };
  });
  const welcome = TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_bank_welcome')!;
  expect(Math.hypot(at.x - welcome.x, at.y - welcome.y)).toBeLessThan(2);
  const player = await playerWorld(page);
  expect(Math.abs(at.x - player.x)).toBeGreaterThanOrEqual(44);
  const onBench = await seated.locator('.layer-body-profile').evaluate(el => {
    const bench = document.querySelector<SVGGElement>('[data-prop="bank_bench_w"]')!;
    const pos = new DOMPoint(160, 300).matrixTransform((el as SVGGElement).getScreenCTM()!)
      .matrixTransform(bench.getScreenCTM()!.inverse());
    return { x: pos.x, y: pos.y };
  });
  const layout = townBenchLayout(false);
  expect(Math.abs(onBench.x - layout.seats[0])).toBeLessThanOrEqual(.5);
  expect(Math.abs(onBench.y - layout.surfaceY)).toBeLessThanOrEqual(.5);
  const path = info.outputPath('bank-greeter-and-bench.png');
  await page.screenshot({ path, scale: 'css' });
  await info.attach('bank-greeter-and-bench', { path, contentType: 'image/png' });
  await expectHealthyPage(page);
});
