/**
 * 闪耀美妆衣帽间与魔法贴纸图鉴：自由装扮、接待客人（英语听选）、时装秀、真实照片入册。
 */
import { Buffer } from 'node:buffer';
import {
  act,
  closeCelebrations,
  coinsOf,
  content,
  createCharacter,
  dismissGuide,
  downloadFile,
  expect,
  expectHealthyPage,
  gotoScene,
  metricsOf,
  openApp,
  outfitOf,
  ownedItemsOf,
  readSave,
  reloadAndContinue,
  saveUntil,
  skillsOf,
  stickersOf,
  test,
  dismissNotice,
} from '../e2e/helpers';

const tile = (page: import('@playwright/test').Page, en: string, zh: string) =>
  page.getByRole('button', { name: new RegExp(`^${en}，${zh}`) });

test.describe('美妆间与图鉴（平板竖屏）', () => {
  test.use({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('自由装扮：没有任务也没有对错；试穿没买的衣服不写存档、离开即恢复；随机穿搭和卸妆只动已拥有的物品', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    // 换装次数攒够了会随时弹出「获得新贴纸」：每次点按钮之前先把庆祝弹窗关掉
    const press = async (name: RegExp | string) => {
      await closeCelebrations(page);
      await page.getByRole('button', { name }).click();
    };
    const pick = async (en: string, zh: string) => {
      await closeCelebrations(page);
      await tile(page, en, zh).click();
    };

    // 从小镇地图点建筑进入美妆间
    await press('回到小镇地图');
    await expect(page.locator('.town-canvas')).toBeVisible();
    await page.locator('.town-canvas [data-scene="salon"]').click();
    await expect(page.locator('.salon')).toBeVisible();
    await expectHealthyPage(page);

    // 换一条裙子：舞台和存档同时变化
    await pick('blue dress', '蓝色星河裙');
    await expect(tile(page, 'blue dress', '蓝色星河裙')).toHaveClass(/selected/);
    const dressed = await saveUntil(page, (save) => outfitOf(save).dress === 'dress_blue');
    await expect(page.locator('.last-word')).toContainText('blue dress');
    // 自由装扮不发奖励，星星币不变
    expect(coinsOf(dressed)).toBe(25);
    expect(metricsOf(dressed).dressChanges).toBe(1);

    await page.locator('.cat-tabs').getByRole('button', { name: /Makeup 美妆/ }).click();
    await pick('red lips', '草莓红口红');
    expect(outfitOf(await saveUntil(page, (save) => outfitOf(save).lips === 'lips_red')).lips).toBe('lips_red');

    // 还没买的衣服：提示价格，可以试穿，但不写进存档；离开试衣间恢复原样
    await page.locator('.cat-tabs').getByRole('button', { name: /Dresses 裙子/ }).click();
    await pick('purple dress', '紫色薰衣草裙');
    const unlock = page.getByRole('dialog', { name: '还没拥有这一件' });
    await expect(unlock).toContainText('精品店售价 15 星星币');
    await unlock.getByRole('button', { name: /先试试看/ }).click();
    await expect(page.getByRole('button', { name: /离开试衣间/ })).toBeVisible();
    const revision = Number((await readSave(page))!.profile?.revision);
    expect(outfitOf((await readSave(page))!).dress).toBe('dress_blue');
    await press(/离开试衣间/);
    await expect(page.getByRole('button', { name: /试衣间/ })).toBeVisible();
    expect(Number((await readSave(page))!.profile?.revision)).toBe(revision);

    // 随机穿搭：只从已拥有的里挑（试过几次，排除恰好随机到同一套）
    const beforeRandom = outfitOf((await readSave(page))!);
    let randomized = (await readSave(page))!;
    for (let attempt = 0; attempt < 6 && JSON.stringify(outfitOf(randomized)) === JSON.stringify(beforeRandom); attempt++) {
      await closeCelebrations(page);
      randomized = await act(page, () => page.getByRole('button', { name: /随机穿搭/ }).click());
    }
    expect(JSON.stringify(outfitOf(randomized))).not.toBe(JSON.stringify(beforeRandom));
    for (const [slot, id] of Object.entries(outfitOf(randomized))) expect(ownedItemsOf(randomized), `${slot}=${id}`).toContain(id);

    // 一键卸妆
    await closeCelebrations(page);
    const cleaned = await act(page, () => page.getByRole('button', { name: /一键卸妆/ }).click());
    expect(outfitOf(cleaned)).toMatchObject({ lips: 'lips_natural', blush: 'blush_none', eyeshadow: 'eyes_none' });
    await closeCelebrations(page);

    // 搭配方案：存一套，换掉，再一键穿回
    await press(/搭配方案/);
    const presets = page.getByRole('dialog', { name: /搭配方案/ });
    await presets.getByLabel('搭配方案名称').fill('小蓝裙');
    await act(page, () => presets.getByRole('button', { name: /保存现在的搭配/ }).click());
    const withPreset = (await readSave(page))!;
    const stored = (withPreset.inventory?.presets as Array<{ name: string; outfit: Record<string, string> }>)[0];
    expect(stored.name).toBe('小蓝裙');
    expect(stored.outfit).toEqual(outfitOf(withPreset));
    // 换装次数攒够了会弹出「获得新贴纸」，叠在搭配方案上面：先关掉它
    await closeCelebrations(page);
    await presets.getByRole('button', { name: '知道啦' }).click();
    await page.locator('.cat-tabs').getByRole('button', { name: /Dresses 裙子/ }).click();
    await pick('yellow dress', '鹅黄向日葵裙');
    expect(outfitOf(await saveUntil(page, (save) => outfitOf(save).dress === 'dress_yellow')).dress).toBe('dress_yellow');
    await press(/搭配方案/);
    await act(page, () => page.locator('.preset-thumb').click());
    expect(outfitOf((await readSave(page))!)).toEqual(stored.outfit);
    await closeCelebrations(page);
    await page.getByRole('dialog', { name: /搭配方案/ }).getByRole('button', { name: '知道啦' }).click();

    // 给小伙伴戴饰品
    await closeCelebrations(page);
    await page.locator('.subject-chip', { hasText: '宠物' }).click();
    await pick('pet bow', '宠物蝴蝶结');
    expect((await saveUntil(page, (save) => save.pet?.accessory === 'petacc_bow')).pet?.accessory).toBe('petacc_bow');

    // 顶部的声音开关：能关也能再打开
    await closeCelebrations(page);
    const soundOn = page.getByRole('button', { name: '声音：开（点一下关掉）' });
    const soundOff = page.getByRole('button', { name: '声音：关（点一下打开）' });
    await soundOn.click();
    await expect(soundOff).toBeVisible();
    expect((await saveUntil(page, (save) => save.settings?.sound === false)).settings?.sound).toBe(false);
    await soundOff.click();
    await expect(soundOn).toBeVisible();
    expect((await saveUntil(page, (save) => save.settings?.sound === true)).settings?.sound).toBe(true);
    await expectHealthyPage(page);
  });

  test('接待客人：听英文心愿帮她换上；听错只有温柔提示、不扣奖励；中文提示随时可看', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'salon');
    await page.getByRole('tab', { name: /接待客人/ }).click();

    const speech = page.locator('.serve-speech');
    await expect(speech.locator('.serve-en')).toHaveCount(0);
    await expect(page.locator('.items-grid .is-target')).toHaveCount(0);
    await speech.getByRole('button', { name: '看英文' }).click();
    await expect(speech.locator('.serve-en')).toBeVisible();
    const sentence = (await speech.locator('.serve-en').innerText()).trim();
    expect(sentence).toMatch(/[A-Za-z]/);
    const quest = (await saveUntil(page, (save) => save.quests.some((q) => q.kind === 'wish'))).quests.find((q) => q.kind === 'wish')!;
    expect(quest).toMatchObject({ scene: 'salon', status: 'active' });
    const params = quest.params as Record<string, string>;
    const targets = Object.entries(params).filter(([key]) => key !== 'npc').map(([, id]) => id);
    expect(targets.length).toBeGreaterThan(0);
    const coinsBefore = coinsOf((await readSave(page))!);
    expect(coinsBefore).toBe(25);

    // 再听一遍、看中文提示：不会改变任何状态
    await speech.getByRole('button', { name: /再听一遍/ }).click();
    await speech.getByRole('button', { name: /中文提示/ }).click();
    const hint = page.locator('.zh-hint-box');
    await expect(hint).toBeVisible();
    for (const id of targets) expect(await hint.innerText()).toContain(content.item(id)!.zh);
    expect(coinsOf((await readSave(page))!)).toBe(coinsBefore);

    // 先拿一件她没要的：只提示，不扣奖励
    const wrong = page.locator('.items-grid .item-tile:not(.locked):not(.is-target)').first();
    if (await wrong.count()) {
      const beforeWrong = (await readSave(page))!.npcs?.outfits;
      await wrong.click();
      await dismissNotice(page, /别着急|好像不是这一件|中文小提示/);
      expect(coinsOf((await readSave(page))!)).toBe(coinsBefore);
      expect((await readSave(page))!.npcs?.outfits).toEqual(beforeWrong);
      await closeCelebrations(page);
    }

    // 把她要的每一件都换上（可能在不同分类里）；每换一件等界面和存档都跟上
    const tabs = page.locator('.cat-tab');
    for (let round = 0; round < 8; round++) {
      if ((await page.locator('.serve-speech.done').count()) || (await page.locator('.check-chip:not(.done)').count()) === 0) break;
      const doneBefore = await page.locator('.check-chip.done').count();
      let clicked = false;
      for (let index = 0; index < (await tabs.count()) && !clicked; index++) {
        await tabs.nth(index).click();
        const target = page.locator('.items-grid .item-tile.is-target:not(.selected)').first();
        if (await target.count()) {
          await target.click();
          clicked = true;
        }
      }
      expect(clicked, '心愿里的东西应该都在衣橱里找得到').toBe(true);
      await expect
        .poll(async () => ((await page.locator('.serve-speech.done').count()) || (await page.locator('.check-chip.done').count()) > doneBefore ? 1 : 0), {
          message: '换上心愿里的东西后，清单应该多打一个勾',
        })
        .toBe(1);
    }
    await expect(page.locator('.check-chip:not(.done)')).toHaveCount(0);
    await expect(page.locator('.serve-speech.done')).toContainText('Thank you! I love it!');
    const reward = page.locator('.modal-reward');
    await expect(reward).toContainText('完成：');
    await closeCelebrations(page);
    await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);

    const served = (await readSave(page))!;
    expect(metricsOf(served).wishes).toBe(1);
    expect(metricsOf(served).customersServed).toBe(1);
    const gained = coinsOf(served) - coinsBefore;
    expect(gained).toBeGreaterThanOrEqual(5);
    expect(gained).toBeLessThanOrEqual(12);
    expect(served.quests.filter((q) => q.kind === 'wish')).toEqual([]);
    // 她身上穿的正是心愿里的东西
    const npcOutfit = (served.npcs?.outfits as Record<string, Record<string, string>>)[String(quest.npc)];
    for (const id of targets) expect(npcOutfit[content.item(id)!.slot]).toBe(id);
    // 英语练习记录：独立完成 / 听错后完成 分开记
    const english = Object.entries(skillsOf(served)).filter(([id]) => id.startsWith('en.'));
    expect(english.length).toBeGreaterThan(0);
    for (const [, stat] of english) {
      expect(stat).toEqual({ independent: 0, hinted: 1, skipped: 0 });
    }
    // 顶部栏的星星币跟着更新
    await expect(page.locator('[data-hud="coins"]')).toHaveText(String(coinsOf(served)));
    await expectHealthyPage(page);
  });

  test('时装秀按身上的主题单品判定；拍的照片（带 PNG 图片和贴纸）真的进了相册，能下载，刷新后还在', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'salon');

    // 时装秀：默认造型主题单品不够，只会温柔提示
    await page.getByRole('tab', { name: /时装秀/ }).click();
    await page.locator('.theme-tab', { hasText: '星空' }).click();
    const countText = async () => Number(((await page.locator('.salon-side').innerText()).match(/身上已有 (\d+) 件/) ?? [])[1]);
    const before = await countText();
    expect(before).toBeLessThan(2);
    await page.getByRole('button', { name: /走秀/ }).click();
    await dismissNotice(page, '再搭配一件主题单品');
    expect(metricsOf((await readSave(page))!).catwalks ?? 0).toBe(0);

    // 蓝色星河裙（蓝色 + 星星）算主题单品：够了就走秀
    await tile(page, 'blue dress', '蓝色星河裙').click();
    await expect.poll(countText).toBeGreaterThanOrEqual(2);
    await page.getByRole('button', { name: /走秀/ }).click();
    const walked = await saveUntil(page, (save) => Boolean((save.progress?.storyFlags as Record<string, boolean>)['done:challenge_starry']));
    expect(metricsOf(walked).catwalks).toBe(1);
    const reward = page.locator('.modal-reward');
    if (await reward.count()) await reward.getByRole('button', { name: /太棒啦|等会儿再去|知道啦/ }).first().click();

    // 拍照：选背景、表情、动作
    await page.getByRole('tab', { name: /拍照/ }).click();
    await page.locator('.mini-chip', { hasText: '星空舞会' }).click();
    await page.locator('.mini-chip', { hasText: '大笑' }).click();
    await page.locator('.mini-chip', { hasText: '打招呼' }).click();
    const shot = await act(page, () => page.getByRole('button', { name: /咔嚓！保存到相册/ }).click());
    const snap = page.getByRole('dialog', { name: /咔嚓/ });
    await expect(snap).toContainText('照片已经存进魔法贴纸图鉴的相册');
    expect(shot.album).toHaveLength(1);
    expect(shot.album[0]).toMatchObject({ background: 'starry', hasPng: true });
    expect(shot.album[0].pngSize).toBeGreaterThan(2000);
    expect(shot.album[0].stickers).toEqual([]);

    // 下载 PNG：是 640×800 的真实图片
    await expect(snap.getByRole('button', { name: /下载图片/ })).toBeVisible();
    const png = await downloadFile(page, /下载图片/);
    expect(png.name).toMatch(/\.png$/);
    expect(png.bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.bytes.readUInt32BE(16)).toBe(640);
    expect(png.bytes.readUInt32BE(20)).toBe(800);
    expect(png.bytes.length).toBeGreaterThan(5000);

    // 第一张照片换来一枚贴纸；第二张照片把贴纸贴上去
    await snap.getByRole('button', { name: /再拍一张/ }).click();
    const stickerModal = page.locator('.modal-reward');
    if (await stickerModal.count()) await stickerModal.getByRole('button', { name: /真好看|太棒啦/ }).first().click();
    await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);
    expect(stickersOf((await readSave(page))!)).toContain('st_first_photo');
    const picker = page.locator('.sticker-pick');
    expect(await picker.count()).toBeGreaterThan(0);
    await picker.first().click();
    await page.locator('.photo-canvas').click({ position: { x: 60, y: 80 } });
    const second = await act(page, () => page.getByRole('button', { name: /咔嚓！保存到相册/ }).click());
    expect(second.album).toHaveLength(2);
    expect(second.album[1].stickers).toHaveLength(1);
    expect(metricsOf(second).photos).toBe(2);

    // 去相册看看：照片按最新在前排列，图片真的能显示
    await page.getByRole('dialog', { name: /咔嚓/ }).getByRole('button', { name: /去相册看看/ }).click();
    await expect(page.locator('.album')).toBeVisible();
    await expect(page.locator('.album-progress')).toContainText('已收集');
    await page.getByRole('tab', { name: /照片/ }).click();
    await expect(page.locator('.photo-cell')).toHaveCount(2);
    const image = page.locator('.photo-cell img').first();
    await expect(image).toBeVisible();
    expect(await image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(640);
    await expectHealthyPage(page);
    // 点开可以再下载一次
    await page.locator('.photo-cell').first().click();
    const big = page.getByRole('dialog', { name: '我的照片' });
    await expect(big.locator('img')).toBeVisible();
    const again = await downloadFile(page, /下载图片/);
    expect(again.bytes.readUInt32BE(16)).toBe(640);
    await big.locator('.modal-actions').getByRole('button', { name: '关闭' }).click();

    // 刷新后照片还在
    await reloadAndContinue(page, '.album');
    await page.getByRole('tab', { name: /照片/ }).click();
    await expect(page.locator('.photo-cell')).toHaveCount(2);
    expect((await readSave(page))!.album).toHaveLength(2);

    // 删除一张要二次确认
    await page.locator('.photo-cell').first().click();
    await page.getByRole('dialog', { name: '我的照片' }).getByRole('button', { name: /删除这张/ }).click();
    await page.getByRole('dialog', { name: '确定要删除这张照片吗？' }).getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.locator('.photo-cell')).toHaveCount(1);
    expect((await readSave(page))!.album).toHaveLength(1);

    // 居民手册、食谱、朋友页签都能打开
    for (const name of [/居民手册/, /食谱/, /朋友/, /贴纸/]) {
      await page.getByRole('tab', { name }).click();
      await expect(page.locator('.album-tab')).toBeVisible();
      await expectHealthyPage(page);
    }
  });
});
