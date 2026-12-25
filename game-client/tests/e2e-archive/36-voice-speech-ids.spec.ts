import {
  closeCelebrations, content, createCharacter, dismissGuide, dismissNotice, expect, expectHealthyPage, gotoScene, lastClipAfter, openApp, saveUntil, test, unlocksOf,
} from '../e2e/helpers';

/**
 * 挂钟和茶会时间按逻辑语音 id 点播（场景-功能-语义-参数），核对「实际开始播放的物理片段」，不只看操作有没有触发。
 * 同一个时刻两种活动的读法不同：挂钟读 It is 1 10.（wall-clock-1-10），茶会读 It is 1:10.（it-is-1-10）。
 * 这两句按文本生成的片段 id 是同一个，所以运行时不按文本查，各按各的逻辑语音 id 取片段。
 */
const voice = () => content.defaultVoice();

test('小屋的挂钟：按点下去那一刻的时间播 wall-clock-时-分（整点、oh 几分、下午、半夜）', async ({ page }, info) => {
  test.setTimeout(600_000);
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  const clock = page.locator('[data-def="clock"]');
  for (const [time, clip] of [
    ['09:05', 'wall-clock-9-05'],
    ['10:00', 'wall-clock-10-00'],
    ['15:07', 'wall-clock-3-07'],
    ['00:30', 'wall-clock-12-30'],
    ['12:00', 'wall-clock-12-00'],
  ]) {
    await page.clock.setFixedTime(new Date(`2026-12-06T${time}:00`));
    const played = await lastClipAfter(page, () => clock.click());
    expect(played, `${time} 点挂钟`).toBe(`voice.${voice()}.${clip}`);
    // 挂钟报时后弹出「🕒 时:分」的提示，先关掉再点下一次
    await dismissNotice(page, new RegExp(time));
  }
  await page.screenshot({ path: info.outputPath('wall-clock-voice.png'), animations: 'disabled' });
  await expectHealthyPage(page);
});

test('茶会时间：题干播 which-clock-shows-时-分，答对播 it-is-时-分，不会串到挂钟的读法', async ({ page }, info) => {
  test.setTimeout(600_000);
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'salon');
  await gotoScene(page, 'bakery');
  await saveUntil(page, (s) => unlocksOf(s).includes('garden'));
  await gotoScene(page, 'garden');
  await page.getByRole('tab', { name: /花束包装台/ }).click();
  await page.getByRole('button', { name: /茶会时间/ }).click();
  const panel = page.getByRole('dialog', { name: /Tea Time/ });
  await expect(panel).toBeVisible();
  const seen = new Set<string>();
  for (let round = 0; round < 8 && seen.size < 4; round++) {
    if (round) await panel.getByRole('button', { name: /Play Again/ }).click();
    const time = (await panel.getByText(/^哪张钟面/).innerText()).match(/\d{1,2}:\d{2}/)![0];
    if (seen.has(time)) continue;
    seen.add(time);
    const [hour, minute] = time.split(':');
    const key = `${Number(hour)}-${minute}`;
    // 先答对：It is … → it-is-…（不是挂钟的 wall-clock-…）。
    // 答句是「操作语音」，题干还在读的时候它会让路（原有的设计），所以先答、再听题干
    const answer = await lastClipAfter(page, () => panel.locator(`button[data-time="${time}"]`).click());
    expect(answer, `${time} 的答句`).toBe(`voice.${voice()}.it-is-${key}`);
    expect(answer).not.toContain('wall-clock-');
    await expect(panel.getByRole('status')).toContainText('到茶会时间');
    await closeCelebrations(page);
    // 再听题干：Which clock shows …? → which-clock-shows-…
    const question = await lastClipAfter(page, () => panel.getByRole('button', { name: /Listen/ }).click());
    expect(question, `${time} 的题干`).toBe(`voice.${voice()}.which-clock-shows-${key}`);
    // 等题干读完，免得下一轮的操作语音给它让路
    await page.waitForTimeout(4000);
  }
  expect([...seen].sort()).toHaveLength(4);
  await page.screenshot({ path: info.outputPath('tea-clock-voice.png'), animations: 'disabled' });
  await expectHealthyPage(page);
});
