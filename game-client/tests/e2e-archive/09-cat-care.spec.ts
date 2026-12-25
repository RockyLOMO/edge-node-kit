import { test, expect, openApp, createCharacter, dismissGuide, closeCelebrations, lastClipAfter, readSave } from '../e2e/helpers';

test('小黄鸭能保存、打招呼，床上位置使用完整录音', async ({ page }, testInfo) => {
  await openApp(page);
  await createCharacter(page, { pet: /小黄鸭/, petName: '黄豆' });
  await dismissGuide(page);
  expect((await readSave(page))?.pet?.kind).toBe('duck');
  await page.getByRole('button', { name: /^照顾小伙伴黄豆$/ }).click();
  const dialog = page.getByRole('dialog', { name: '我的小伙伴' });
  await dialog.getByRole('button', { name: '和黄豆打招呼' }).click();
  await expect(dialog.getByRole('status')).toHaveText('嘎嘎！');
  await dialog.getByRole('tab', { name: /待在哪里/ }).click();
  const clip = await lastClipAfter(page, () => dialog.getByRole('button', { name: /on the bed/i }).first().click());
  expect(clip).toMatch(/\.put-your-pet-on-the-bed$/);
  await page.screenshot({ path: testInfo.outputPath('duck.png'), animations: 'disabled' });
});

test('米米兔用设备里的普通话语音重读中文指引', async ({ page }) => {
  await page.addInitScript(() => {
    const voices = [
      { name: 'Remote Mandarin', lang: 'zh-CN', localService: false },
      { name: 'Local Mandarin', lang: 'zh', localService: true },
    ];
    Object.defineProperty(speechSynthesis, 'getVoices', { value: () => voices });
    Object.defineProperty(SpeechSynthesisUtterance.prototype, 'voice', {
      set: (voice: SpeechSynthesisVoice) => { document.documentElement.dataset.testGuideVoice = voice.name; },
    });
    Object.defineProperty(speechSynthesis, 'speak', { value: (utterance: SpeechSynthesisUtterance) => {
      document.documentElement.dataset.testGuideText = utterance.text;
      utterance.dispatchEvent(new Event('start'));
      utterance.dispatchEvent(new Event('end'));
    } });
  });
  await openApp(page);
  await createCharacter(page);
  const guide = page.getByRole('dialog', { name: '新家的钥匙' });
  await guide.getByRole('button', { name: /你好呀/ }).click();
  await expect(guide).toContainText('先把小床');
  await guide.getByRole('button', { name: /再说一遍/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-test-guide-voice', 'Local Mandarin');
  await expect(page.locator('html')).toHaveAttribute('data-test-guide-text', /先把小床/);
});

test('照顾猫咪：听懂心愿才执行动作，重复打开后释放菜单', async ({ page }) => {
  await openApp(page);
  await createCharacter(page, { pet: /小猫咪/ });
  await dismissGuide(page);
  const open = page.getByRole('button', { name: /^照顾小伙伴/ });
  const dialog = page.getByRole('dialog', { name: '我的小伙伴' });
  const client = await page.context().newCDPSession(page);
  const heap = async () => {
    await client.send('HeapProfiler.collectGarbage');
    return (await client.send('Runtime.getHeapUsage')).usedSize;
  };
  const baseline = await heap();
  for (let i = 0; i < 30; i++) {
    await open.click();
    await dialog.getByRole('button', { name: '听英语照顾它' }).click();
    await dialog.getByRole('button', { name: /摸摸/ }).click();
    await expect(dialog).toContainText('再听听');
    await dialog.getByRole('button', { name: /喂食/ }).click();
    await expect(dialog).toContainText('做对啦');
    // 第 5 次照顾小伙伴正好攒够「宠物之友」贴纸：庆祝弹窗会叠在这个菜单上面，而且是在保存完成后才弹出来，
    // 所以要等菜单更新之后再关它，否则它会挡住下面的「好了」
    await closeCelebrations(page);
    await expect(page.locator('.modal-backdrop.open')).toHaveCount(1);
    await dialog.getByRole('button', { name: /好了/ }).click();
    await expect(dialog).toHaveCount(0);
  }
  const delta = await heap() - baseline;
  console.log('Cat care retained JS heap delta (bytes):', delta);
  expect(delta).toBeLessThan(8 * 1024 * 1024);
});
