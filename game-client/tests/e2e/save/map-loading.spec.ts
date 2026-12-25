import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { PLAY_MAP_IDS, type GetCharacterMapResult, type OpenCharacterResult } from '../../../../shared/save/playProtocol';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, goHomeZone, openApp, readSave, readServer } from '../helpers';

test('打开只含小屋，切分区和相册查询不切图，逐图准备不改变所在地图', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const mapRequests: string[] = [];
  page.on('request', req => {
    if (/\/characters\/[^/]+\/(?:maps\/|transition)/.test(req.url())) mapRequests.push(req.url());
  });
  await openApp(page);
  const open = page.waitForResponse(res => res.url().endsWith('/open') && res.ok());
  await createCharacter(page);
  await dismissGuide(page);
  await closeAllDialogs(page);
  const response = await open;
  expect(response.headers()['cache-control']).toContain('no-store');
  const opened: OpenCharacterResult = await response.json();
  expect(gzipSync(JSON.stringify(opened)).byteLength).toBeLessThanOrEqual(256 * 1024);
  const id = opened.view.characterId;
  expect(opened.mapId).toBe('home');
  expect(opened.view.rooms?.map(r => r.roomId)).toEqual([id + ':home']);
  expect(opened.view.album).toBeUndefined();
  expect(opened.view.garden).toBeUndefined();
  await goHomeZone(page, 'kitchen');
  await goHomeZone(page, 'garden');
  await goHomeZone(page, 'entryway');
  expect(mapRequests).toEqual([]);
  // 当前协议已退役 salon，保留 hair_salon，重复或漏注册都应报错。
  expect(PLAY_MAP_IDS).toHaveLength(12);
  expect(new Set(PLAY_MAP_IDS).size).toBe(12);
  expect(PLAY_MAP_IDS).toContain('hair_salon');
  expect(PLAY_MAP_IDS).not.toContain('salon');
  for (const map of PLAY_MAP_IDS) {
    const prep = await readServer<GetCharacterMapResult>(page, 'characters/' + id + '/maps/' + map);
    expect(prep).toMatchObject({ characterId: id, mapId: map, dataEpoch: opened.dataEpoch, deleted: false });
    expect(prep.prepTicket).toBeTruthy();
    expect(prep.view.mapId).toBe(map);
    expect(gzipSync(JSON.stringify(prep)).byteLength).toBeLessThanOrEqual(128 * 1024);
    expect(JSON.stringify(prep.view)).not.toMatch(/"pngDataUrl"|"svg"|"audio"/);
    if (map !== 'album') expect(prep.view.album).toBeUndefined();
    if (map !== 'garden') expect(prep.view.garden).toBeUndefined();
    for (const room of prep.view.rooms ?? []) expect(room.roomId).toBe(id + ':' + map);
  }
  expect((await readSave(page))!.profile?.lastScene).toBe('home');
  await expect(page.locator('.room-editor')).toBeVisible();
  await page.evaluate(() => { location.hash = '/bank'; });
  await expect(page).toHaveURL(/#\/home$/);
  expect(mapRequests).toEqual([]);
});
