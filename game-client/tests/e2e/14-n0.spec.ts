import { buildHomeStarterLayout } from '../../src/core/home/homeStarterLayout';
import { ACTION_SPEECH_GROUPS } from '../../src/core/scene/voice/speechGroups.mjs';
import { injectWeather, weatherDto } from './weatherFixture';
import {
  coinsOf, content, closeCelebrations, createCharacter, dismissGuide, expect, lastClipAfter, expectHealthyPage, gotoScene, openApp, openParentCenter, parentTab,
  ownedFurnitureOf, readSave, roomOfSave, saveUntil, test,
} from './helpers';

for (const phone of [false, true]) {
  test(phone ? '手机小屋宠物弹窗布局 @frozen-device' : 'iPad 小镇、英语屋、雨夜、小屋家具收纳与推荐布置和宠物朗读', phone ? {} : { tag: '@q-legacy-ipad-tour' }, async ({ page }, info) => {
    if (phone) await page.setViewportSize({ width: 820, height: 1180 });
    await openApp(page);
    await createCharacter(page);
    await dismissGuide(page);
    const initial = (await readSave(page))!;
    const starter = buildHomeStarterLayout(content, String(initial.pet!.kind), Date.now());
    const keys = (items: {instanceId: string; furnitureId: string}[]) => items.map(i => i.instanceId + ':' + i.furnitureId).sort();
    const owned = ownedFurnitureOf(initial);
    expect(new Set(owned.map(i => i.instanceId)).size).toBe(owned.length);
    expect(keys(owned)).toEqual(keys(starter.inventory));
    expect(keys(roomOfSave(initial, 'home').furniture)).toEqual(keys(starter.placed));
    expect(initial.settings).toMatchObject({ languageMode: 'en-zh', actionVoice: true });
    expect('chineseNarration' in (initial.settings ?? {})).toBe(false);
    const take = async (name: string) => {
      await expectHealthyPage(page);
      await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
    };
    const room = page.locator('.room-editor.is-live-home');
    await page.locator('.orb-env').tap();
    await page.locator('.home-env-popover.is-open').getByRole('button', { name: /Night 夜晚/ }).tap();
    await expect(room).toHaveAttribute('data-time', 'night');
    await page.locator('.orb-env').tap();
    await injectWeather(page, weatherDto('rain', 2, 8, '上海'));
    await expect(room).toHaveAttribute('data-weather', 'rainy', { timeout: 15_000 });
    await expect(room.locator('.window-rain')).toHaveCount(2);
    expect((await room.locator('.room-canvas').boundingBox())!.width).toBeGreaterThan(700);
    await take('ipad-night-rain');

    await page.locator('.orb-arrange').tap();
    await page.locator('[data-arrange-zone="living"]').tap();
    const tv = room.locator('.furn[data-def="tv_console"]');
    await tv.first().tap();
    await page.getByRole('button', { name: '📦 收纳' }).tap();
    await expect(tv).toHaveCount(0);
    const recommend = page.locator('[data-recommend-home="true"]');
    await recommend.tap();
    await expect(page.getByRole('dialog', { name: /Recommended Layout/ })).toBeVisible();
    await take('ipad-furniture');
    await page.getByRole('button', { name: /Cancel/ }).tap();
    await expect(tv).toHaveCount(0);
    expect((await readSave(page))!.inventory).toEqual(initial.inventory);
    await recommend.tap();
    await page.getByRole('button', { name: /Apply/ }).tap();
    await expect(tv.first()).toBeVisible();
    const decorated = await saveUntil(page, s => roomOfSave(s, 'home').furniture.some(f => f.furnitureId === 'tv_console'));
    expect(keys(ownedFurnitureOf(decorated))).toEqual(keys(owned));
    expect(coinsOf(decorated)).toBe(coinsOf(initial));
    await page.locator('.orb-arrange').tap();

    const pet = page.locator('[data-object-menu="true"]');
    const openPet = async () => {
      if (!(await pet.isVisible())) await page.locator('.orb-pet').tap();
      await expect(pet).toBeVisible();
    };
    await openPet();
    await expect(pet.locator('[data-oam-action="pet_brush"]')).toBeDisabled();
    await take('ipad-pet');
    if (phone) {
      await page.setViewportSize({ width: 360, height: 740 });
      await take('phone-pet');
      return;
    }
    const perform = async (id: string, group: string) => {
      await openPet();
      if (id === 'play') await pet.locator('[data-oam-tab="play"]').tap();
      else await pet.locator('[data-oam-tab="actions"]').tap();
      const action = id === 'play' ? 'play_ball' : 'pet_' + id;
      const button = pet.locator('[data-oam-action="' + action + '"]');
      const expected = ACTION_SPEECH_GROUPS[group].variants.map(v => {
        const plan = content.voicePlan(v.en)!;
        return 'voice.' + content.defaultVoice() + '.' + plan[plan.length - 1];
      });
      expect(expected, group).toContain(await lastClipAfter(page, () => button.tap()));
      await closeCelebrations(page);
    };
    await perform('feed', 'pet_feed');
    await perform('pet', 'pet_pat');
    await perform('play', 'pet_play');
    await perform('wash', 'pet_bath');
    await perform('sleep', 'pet_sleep');
    await perform('wake', 'pet_wake');
    await perform('brush', 'pet_brush');
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible();
    await take('ipad-town');
    await gotoScene(page, 'english');
    await expect(page.getByRole('region', { name: '英语练习' })).toBeVisible();
    await take('ipad-english');
  });
}

test('家长可切换双语顺序和关闭英文互动朗读，设置进存档', async ({ page }) => {
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await openParentCenter(page);
  await parentTab(page, /设置/);
  await page.getByRole('button', { name: '中文 + English', exact: true }).click();
  await page.getByRole('checkbox', { name: /英语互动朗读/ }).click();
  await saveUntil(page, (save) => save.settings?.languageMode === 'zh-en' && save.settings?.actionVoice === false);
  await page.getByRole('button', { name: '回到小镇地图' }).tap();
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible();
  await page.locator('.orb-pet').click();
  const petTitle = page.locator('.object-action-menu .oam-title-text .bilingual-label span');
  await expect(petTitle.first()).toHaveAttribute('lang', 'zh-CN');
  await expect(petTitle.last()).toHaveAttribute('lang', 'en');
});
