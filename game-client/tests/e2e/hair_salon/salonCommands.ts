import type { Page } from '@playwright/test';
import { observeClock, type WorldClockSnapshot } from '../../../../shared/gm/gmClock';
import type { BeautyCommandPayload } from '../../../../shared/protocol';
import type { OpenCharacterResult } from '../../../../shared/save/playProtocol';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { readServer, until } from '../helpers';

type LiveWriterContext = Pick<OpenCharacterResult, 'sessionId' | 'writerEpoch' | 'dataEpoch'>;
const liveWriters = new WeakMap<Page, Map<string, LiveWriterContext>>();

/** 只观察页面真实 open 回执，不自行取得写资格。新文档、关闭或再次选角均使前一份回执失效。 */
export function trackLiveWriterSessions(page: Page): void {
  if (liveWriters.has(page)) return;
  const writers = new Map<string, LiveWriterContext>();
  liveWriters.set(page, writers);
  let generation = 0;
  page.on('request', req => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
      generation++;
      writers.clear();
    }
  });
  page.on('response', async res => {
    if (!res.ok() || res.request().method() !== 'POST') return;
    const match = /\/api\/v1\/characters\/([^/?#]+)\/(open|close)$/.exec(res.url());
    if (!match) return;
    const serial = ++generation;
    writers.clear();
    if (match[2] === 'close') return;
    const body = await res.json().catch(() => null) as LiveWriterContext | null;
    if (serial === generation && body && typeof body.sessionId === 'string'
      && Number.isSafeInteger(body.writerEpoch) && Number.isSafeInteger(body.dataEpoch)) {
      writers.set(decodeURIComponent(match[1]), { sessionId: body.sessionId, writerEpoch: body.writerEpoch, dataEpoch: body.dataEpoch });
    }
  });
}

export async function liveWriterOf(page: Page, characterId: string): Promise<LiveWriterContext> {
  trackLiveWriterSessions(page);
  return until(
    async () => liveWriters.get(page)?.get(characterId) ?? null,
    '取得当前页面标签页写入会话上下文',
    scaledTimeout('SAVE_CLOUD'),
  );
}

/** 以当前页面写入会话调现行美容院经济命令接口（带 CSRF、写入资格三头与当前时钟观察）。 */
export async function postBeautyCommandAsPage(page: Page, characterId: string, commandId: string, command: BeautyCommandPayload) {
  const writer = await liveWriterOf(page, characterId);
  const snap = await readServer<WorldClockSnapshot>(page, 'world-clock');
  const url = new URL(`api/v1/saves/${encodeURIComponent(characterId)}/economy/commands`, page.url().split('#')[0]!).href;
  return page.request.post(url, {
    headers: {
      'x-dreamtown-request': '1',
      'x-play-session': writer.sessionId,
      'x-writer-epoch': String(writer.writerEpoch),
      'x-data-epoch': String(writer.dataEpoch),
    },
    data: { commandId, expectedServerRevision: null, observedClock: observeClock(snap), command },
  });
}
