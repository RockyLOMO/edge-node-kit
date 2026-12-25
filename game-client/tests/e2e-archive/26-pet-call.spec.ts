import { createCharacter, dismissGuide, expect, expectHealthyPage, openApp, test } from '../e2e/helpers';

/**
 * 小伙伴的真实叫声（素材清单里的 sfx.pet-*）。原来全是几段正弦波合成的提示音，现在第一次叫的时候在后台下载
 * 真实叫声，下载并解码成功后再叫就播放它；失败或清单里没有时继续用合成提示音。
 * 端到端看不见也听不见声音，所以记下每个 AudioBufferSourceNode 实际开始播放的音频时长来核对（合成音是振荡器，不经过它）。
 */
test('小伙伴叫：真实叫声只下载一次，下载好之后播放的是那段音频', async ({ page }) => {
  await page.addInitScript(() => {
    const started: number[] = [];
    (window as unknown as { __bufferSources: number[] }).__bufferSources = started;
    const proto = AudioBufferSourceNode.prototype as unknown as { start: () => void };
    const original = proto.start;
    proto.start = function (this: AudioBufferSourceNode) {
      if (this.buffer) started.push(this.buffer.duration);
      original.call(this);
    };
  });
  const sfxRequests: string[] = [];
  // 地址带版本号（?v=…），文件变了地址也变
  page.on('request', (request) => {
    if (/\/assets\/audio\/sfx\/[^/?]+(\?.*)?$/.test(request.url())) sfxRequests.push(request.url());
  });

  await openApp(page);
  await createCharacter(page, { pet: /小猫咪/, petName: '咪咪' });
  await dismissGuide(page);
  await expect(page.locator('.resource-download')).toBeHidden({ timeout: 180_000 });
  const played = () => page.evaluate(() => (window as unknown as { __bufferSources: number[] }).__bufferSources);
  const open = page.getByRole('button', { name: /^照顾小伙伴/ });
  const dialog = page.getByRole('dialog', { name: '我的小伙伴' });
  const hello = dialog.getByRole('button', { name: '和咪咪打招呼' });

  await open.click();
  // 叫一声：音频还没下载好，这一声是合成提示音，真实叫声在后台下载
  await hello.click();
  await expect(dialog.getByRole('status')).toHaveText('喵～');
  await expect.poll(() => sfxRequests.length).toBe(1);
  expect(sfxRequests[0]).toMatch(/\/assets\/audio\/sfx\/pet-cat\.mp3\?v=[0-9a-f]+$/);
  // 下载并解码可能还没完成：再点几下，直到播放的是下载好的那段（猫的叫声约 0.9 秒）
  await expect.poll(async () => { await hello.click(); return (await played()).length; }, { timeout: 30_000, intervals: [400] }).toBeGreaterThan(0);
  const durations = await played();
  for (const duration of durations) {
    expect(duration).toBeGreaterThan(0.5);
    expect(duration).toBeLessThan(2);
  }
  // 之后的每一声都读内存里已经解码好的音频，不再联网
  expect(sfxRequests).toHaveLength(1);
  await hello.click();
  expect((await played()).length).toBeGreaterThan(durations.length);
  expect(sfxRequests).toHaveLength(1);
  await expectHealthyPage(page);
});
