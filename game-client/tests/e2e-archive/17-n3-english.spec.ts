import { content, createCharacter, dismissGuide, expect, expectHealthyPage, expectNoHorizontalScroll, gotoScene, lastClipAfter, openApp, openParentCenter, parentTab, readSave, saveUntil, skillsOf, test } from '../e2e/helpers';

test('N3 六个主题以真实 SVG 听选，写学习记录；无英语语音时显示英文', async ({ page }, info) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  // 这台「设备」没有任何系统语音：声音包里的片段照常播放，选「设备自带」时就没有声音
  await page.addInitScript(() => { speechSynthesis.getVoices = () => []; });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'english');
  const board = page.getByRole('region', { name: '英语练习' });
  const topics = page.getByRole('group', { name: '英语主题' });
  await expect(topics.getByRole('button')).toHaveCount(14);
  for (const [en, zh] of [
    ['Fruit Basket', '水果篮'], ['Kitchen Tools', '厨房工具'], ['Pet Actions', '照顾小伙伴'],
    ['Where Is the Ball?', '球在哪里'], ['Town Weather', '小镇天气'], ['Count the Stars', '数星星'],
  ]) {
    await topics.getByRole('button', { name: new RegExp(zh) }).click();
    await expect(board.locator('.section-title [lang="en"]')).toHaveText(en);
    await expect(board.locator('.english-option svg')).toHaveCount(3);
    const listen = board.getByRole('button', { name: /听题目/ });
    await expect(listen).toBeVisible();
    expect(await lastClipAfter(page, () => listen.click())).toMatch(/^voice\./);
    await board.getByRole('button', { name: '看英文' }).click();
    const shown = await board.locator('.english-question [lang="en"]').innerText();
    const word = content.raw.skills.words.find((entry) => entry.en === shown)!;
    const previous = skillsOf((await readSave(page))!)[`en.word.${word.id}`]?.hinted ?? 0;
    await board.getByRole('button', { name: word.zh, exact: true }).click();
    await saveUntil(page, (save) => skillsOf(save)[`en.word.${word.id}`]?.hinted === previous + 1);
  }
  await expectNoHorizontalScroll(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath('ipad-english-topics.png'), animations: 'disabled' });
  // 选「设备自带」而这台设备没有英语语音：题目直接以文字显示，没有「听题目」
  await openParentCenter(page);
  await parentTab(page, /设置/);
  await page.getByRole('button', { name: '设备自带', exact: true }).click();
  await page.getByRole('button', { name: '回到小镇地图' }).click();
  await gotoScene(page, 'english');
  await topics.getByRole('button', { name: /数星星/ }).click();
  await board.getByRole('button', { name: '短句' }).click();
  await expect(board.locator('.english-question [lang="en"]')).toHaveText(/I see (one|two|three|four) stars?\./);
  await expect(board.getByRole('button', { name: '听题目' })).toHaveCount(0);
  await expectHealthyPage(page);
});
