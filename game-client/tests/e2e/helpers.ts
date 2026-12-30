/**
 * 端到端测试的公共部分：在真实浏览器里走孩子实际会走的操作路径，
 * 并从同源只读接口核对实际确认结果。这里不调用任何游戏内部代码来驱动界面，
 * 只用点击、拖动、键盘和文件选择来操作。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { probeCameraSettledOnce, type CameraProjectionAttr } from './cameraSettledProbe';
import { join } from 'node:path';
import { chromium, expect, test as base, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page, type Response, type TestInfo } from '@playwright/test';
import { resolveChannel, scaledTimeout } from '../../../tools/playwright/shared-config';
import { formatDeferred, registerResource, releaseResource, removeBounded, resourceDir, runIdentity } from '../../../tools/playwright/run-resources.mjs';
import { VIEWPORTS, useOptions } from '../../../tools/playwright/viewports';
import type { Content } from '../../src/core/content';
import { loadContent } from '../helpers';
import { installFastVoicePack } from './fast-voice-pack';
import { startServer, waitForHealth } from './start-server.mjs';
import { claimTestAccount, E2E_PASSWORD } from './test-accounts';

export { expect, E2E_PASSWORD };

/** 子路径部署（站点放在 /xiaowang/ 下）；根路径部署是 ROOT */
export const SUB = '/xiaowang/';
export const ROOT = '/';
export const content: Content = loadContent();

/**
 * 显式创建的多设备测试上下文也采用 iPad 横屏。
 * fastVoicePack：声音包整包放进页面内存（fast-voice-pack.ts），默认开；要验证真实的下载、缓存或断网重开时传 false。
 * 这里不放专用测试账号：多设备用例要自己在界面上登录、接管，账号由用例自己决定。
 */
export function newIpadContext(browser: Browser, options: BrowserContextOptions = {}, { fastVoicePack = process.env.E2E_FAST_VOICE_PACK !== '0' }: { fastVoicePack?: boolean } = {}): Promise<BrowserContext> {
  return browser.newContext({ ...useOptions(VIEWPORTS.ipadLandscape), ...options }).then(async (context) => {
    if (fastVoicePack) await installFastVoicePack(context);
    return context;
  });
}

const activeCharacters = new WeakMap<Page, string>();

// 只在用户点选同一角色并完成接管的窗口内核对一次预期的 409。其它页面和接口仍严格报错。
interface OpenAttempt {
  path: string;
  conflict?: Response;
  consoleError?: string;
}
const opening = new WeakMap<Page, OpenAttempt>();

/** 自己在界面上注册时用的账号名：每个浏览器上下文都是全新的，注册一个没用过的 */
export const freshUsername = (): string => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// ───────────────────── 页面错误收集 ─────────────────────

/** 把页面的脚本错误、失败的网络请求和 4xx/5xx 响应记到 issues 里 */
export function trackInto(issues: string[], page: Page): void {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const attempt = opening.get(page);
    if (attempt && !attempt.consoleError && m.location().url.endsWith(attempt.path)
      && /^Failed to load resource: .*409 \(Conflict\)$/.test(m.text())) {
      attempt.consoleError = m.text();
      return;
    }
    issues.push(`console.error: ${m.text()}`);
  });
  page.on('pageerror', (e) => issues.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => {
    // 页面跳转 / 关闭时被浏览器主动取消的请求不算故障
    if (r.failure()?.errorText !== 'net::ERR_ABORTED') issues.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`);
  });
  page.on('response', (r) => {
    const match = /\/characters\/([^/?#]+)\/(open|close)$/.exec(new URL(r.url()).pathname);
    if (r.ok() && match) {
      if (match[2] === 'open') activeCharacters.set(page, decodeURIComponent(match[1]));
      else if (activeCharacters.get(page) === decodeURIComponent(match[1])) activeCharacters.delete(page);
    }
    const attempt = opening.get(page);
    if (attempt && !attempt.conflict && r.status() === 409 && r.request().method() === 'POST' && r.url().endsWith(attempt.path)) {
      attempt.conflict = r;
      return;
    }
    if (r.status() >= 400) issues.push(`http ${r.status()}: ${r.url()}`);
  });
}

/**
 * 端到端服务不在就把它拉起来。34 号有一条用例会真的把服务停掉再拉起来；它失败后 Playwright 会重启 worker，
 * 用例里拉起来的服务跟着没了，后面的用例就全部连不上端口。整套运行结束时由 globalTeardown 统一收掉。
 */
async function ensureE2EServer(baseURL?: string): Promise<void> {
  // 外部常驻 server 直连：baseURL 就是 E2E_EXTERNAL_BASE_URL 时只走 HTTP /healthz 探活，绝不拉起/停止进程或连控制管道。
  // testWithClock 等私有时钟 server 的 baseURL 不同，照旧走下面原逻辑。
  const externalBaseURL = String(process.env.E2E_EXTERNAL_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (externalBaseURL && String(baseURL ?? '').trim().replace(/\/+$/, '') === externalBaseURL) {
    const origin = new URL(externalBaseURL).origin;
    const deadline = performance.now() + 10_000;
    let lastError = 'unknown';
    for (;;) {
      try {
        const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(8000) });
        if (response.ok) return;
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`External E2E server is not healthy: ${origin}/healthz (${lastError})`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(500, remaining)));
    }
  }
  const port = Number(new URL(baseURL ?? '').port);
  if (!port) return;
  try {
    // 先按探测请求的预算看一眼服务在不在（2 秒 × 倍率）：慢机器上 1.5 秒会把「其实在跑」误判成不在，重复拉起
    await waitForHealth(port, scaledTimeout('PROBE_REQUEST'));
  } catch {
    startServer(port, undefined, undefined, 'ignore');
    await waitForHealth(port);
  }
}

/**
 * 玩法用例的两项默认准备，都只动测试自己这一侧，游戏代码不改：
 * - testAccount：从专用测试账号池里领一个没人用过的账号，把会话 Cookie 放进这条用例全新的上下文（test-accounts.ts）。
 *   页面一打开就是已登录状态，不用再走注册登录界面。要从注册或登录开始的用例写 `test.use({ testAccount: false })`；
 *   整套都关掉：设环境变量 E2E_TEST_ACCOUNT=0。
 * - fastVoicePack：声音包整包放进页面内存（fast-voice-pack.ts），省掉每个角色「把 7677 段声音重新下载一遍」的 20 多秒。
 *   验证下载、缓存、断网重开的用例写 `test.use({ fastVoicePack: false })`；整套都用浏览器真实的缓存：设 E2E_FAST_VOICE_PACK=0。
 */
type FastPack = { fastVoicePack: boolean; testAccount: boolean };
const fastPack: {
  fastVoicePack: [boolean, { option: boolean }];
  testAccount: [boolean, { option: boolean }];
  context: (args: { context: BrowserContext; baseURL?: string; fastVoicePack: boolean; testAccount: boolean }, use: (context: BrowserContext) => Promise<void>) => Promise<void>;
} = {
  fastVoicePack: [process.env.E2E_FAST_VOICE_PACK !== '0', { option: true }],
  testAccount: [process.env.E2E_TEST_ACCOUNT !== '0', { option: true }],
  context: async ({ context, baseURL, fastVoicePack, testAccount }, use) => {
    // 服务不在就先拉起来，而且必须排在领账号前面。34 号有用例会真的把服务停掉再在用例里拉起来；用例失败后 Playwright 会重启 worker，
    // 用例里拉起来的那个服务跟着没了。默认的 test 里「零错误」那一项要等 page 建好才去检查服务（ensureE2EServer），而领账号发生在建 page 之前：
    // 2026-12-09 在测试机上整套跑时，一条用例失败之后剩下的 11 条全部在领账号处 ECONNREFUSED，就是这样来的
    if (baseURL) await ensureE2EServer(baseURL);
    // 先放会话再装快速缓存：两者都要在打开页面之前做完
    if (testAccount && baseURL) await context.addCookies((await claimTestAccount(baseURL)).cookies);
    if (fastVoicePack) await installFastVoicePack(context);
    // 43 号语音覆盖审计（只在设了 E2E_TTS_LOG_DIR 时启用）：记下整套运行里退到设备自带语音的每一句英文。
    // 游戏里「声音包里没有这句话」就交给系统语音；这里把系统语音的入口包起来，逐句写到 E2E_TTS_LOG_DIR/tts-fallback.jsonl，
    // 跑完用语音目录的 plan() 对一遍，剩下的就是「念了但没有音频」的句子。本机没有英文语音时补一个假的，让这条兜底路径照样走到。
    const ttsLog: string[] = [];
    const ttsLogDir = process.env.E2E_TTS_LOG_DIR ?? '';
    if (ttsLogDir) {
      await context.exposeFunction('__e2eTtsFallback', (text: string) => {
        ttsLog.push(text);
      });
      await context.addInitScript(() => {
        const fake = { name: 'E2E capture voice', lang: 'en-GB', localService: true, default: false, voiceURI: 'e2e-capture' };
        const getVoices = SpeechSynthesis.prototype.getVoices;
        SpeechSynthesis.prototype.getVoices = function () {
          const voices = getVoices.call(this);
          return voices.some((voice) => voice.localService && /^en/i.test(voice.lang)) ? voices : [...voices, fake as unknown as SpeechSynthesisVoice];
        };
        const speak = SpeechSynthesis.prototype.speak;
        SpeechSynthesis.prototype.speak = function (utterance: SpeechSynthesisUtterance) {
          try {
            if (utterance && /^en/i.test(utterance.lang || '')) {
              const report = (window as unknown as { __e2eTtsFallback?: (text: string) => Promise<void> }).__e2eTtsFallback;
              if (report) void report(String(utterance.text));
            }
          } catch {
            // 记录失败不影响游戏
          }
          return speak.call(this, utterance);
        };
      });
    }
    await use(context);
    if (ttsLogDir && ttsLog.length) {
      mkdirSync(ttsLogDir, { recursive: true });
      appendFileSync(join(ttsLogDir, 'tts-fallback.jsonl'), `${ttsLog.map((text) => JSON.stringify(text)).join('\n')}\n`);
    }
  },
};

/**
 * 和 @playwright/test 的 test 一样（不带「页面零错误」断言），只多了上面两项默认准备。
 * 用例会让请求失败、但页面还是用默认 context 的，从这里拿 test。
 */
export const fastTest = base.extend<FastPack>(fastPack);

/**
 * 每个用例自带一个 `issues` 数组；用例结束时它必须是空的——
 * 也就是说整个过程中页面没有脚本错误，也没有加载失败的资源。测试里新开的页签用 trackInto 并入同一个数组。
 */
export const test = base.extend<FastPack & { issues: string[] }>({
  ...fastPack,
  issues: [
    async ({ page, baseURL }, use) => {
      await ensureE2EServer(baseURL);
      const issues: string[] = [];
      trackInto(issues, page);
      await use(issues);
      expect(issues, '页面不应有脚本错误、失败的请求或 4xx/5xx 响应').toEqual([]);
    },
    { auto: true },
  ],
});

// ───────────────────── 持久化 profile（45 号 §2.2） ─────────────────────

export interface PersistentProfile {
  /** 这次 attempt 独占的 userDataDir */
  readonly dir: string;
  /** 用同一份 profile 打开浏览器。同一时间只能开一个：上一次打开的要先 close() */
  launch(options?: { offline?: boolean }): Promise<BrowserContext>;
  /** 关掉浏览器并等它完全退出。可以重复调用；不删 profile */
  close(): Promise<void>;
}

/**
 * 同一条用例、同一次 attempt 独占一个持久化 profile（userDataDir），用来验证「关掉整个浏览器、再打开」的旅程：
 * 页面、账号、Service Worker 接管的离线外壳、IndexedDB、Cache Storage 都原样留着（storageState 替代不了）。
 * 设备参数和普通 iPad 用例出自同一张表（tools/playwright/viewports.ts）；不装快速声音包、不放专用测试账号——
 * 这个旅程要走真实的注册 / 登录和浏览器真实的声音缓存。
 *
 * 目录在本次运行的 run root 下（tools/playwright/run-resources.mjs），不放在系统临时目录的公共位置。
 * 用例结束（成功、断言失败、超时都一样）先关浏览器、再删目录；关不掉或删不掉的如实报告
 * （用例 annotations 里一条 E2E_CLEANUP_DEFERRED + 同样的一行日志），不改变用例自己的断言结果。
 *
 * 名字只有 23 个字符左右（p-用例哈希 12 位-第几次-随机 6 位）：Windows 上 Chrome 的 Cache Storage 在 profile 目录下面
 * 还要再占 139 个字符，路径总长到 260 个字符为止——名字取长了，在临时目录根比较长的机器上缓存和 Service Worker 就写不进去
 * （见 run-resources.mjs 的 MAX_PROFILE_DIR_LENGTH）。
 */
export async function withPersistentProfile(testInfo: TestInfo, journey: (profile: PersistentProfile) => Promise<void>): Promise<void> {
  const run = runIdentity();
  const name = `p-${createHash('sha256').update(testInfo.titlePath.join('/') + '\0' + testInfo.testId).digest('hex').slice(0, 12)}-${testInfo.retry}-${randomUUID().slice(0, 6)}`;
  const dir = resourceDir(run, 'profiles', name);
  registerResource(run, 'profile', name);
  let context: BrowserContext | null = null;
  // idle ⇄ open；launch 或 close 中途出错进 disposed：这个目录不再用来开浏览器
  let state: 'idle' | 'launching' | 'open' | 'closing' | 'disposed' = 'idle';
  const profile: PersistentProfile = {
    dir,
    async launch(options = {}) {
      if (state !== 'idle') {
        throw new Error(`持久化 profile 现在是「${state}」，不能再开一个浏览器：同一份 profile 同一时间只能有一个，上一次打开的要先 close()`);
      }
      state = 'launching';
      try {
        context = await chromium.launchPersistentContext(dir, {
          ...useOptions(VIEWPORTS.ipadLandscape),
          channel: resolveChannel(),
          headless: true,
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
          offline: options.offline ?? false,
        });
      } catch (error) {
        state = 'disposed';
        throw error;
      }
      state = 'open';
      return context;
    },
    async close() {
      if (state === 'idle' || state === 'disposed') return;
      if (state !== 'open' || !context) throw new Error('持久化 profile 正在打开浏览器，还没法关');
      state = 'closing';
      const current = context;
      context = null;
      try {
        await current.close();
      } catch (error) {
        state = 'disposed';
        throw error;
      }
      state = 'idle';
    },
  };
  try {
    await journey(profile);
  } finally {
    // 先关浏览器、等它完全退出，再删目录：任何情况下都不先删还在用的 profile
    let closeError: unknown;
    try {
      await profile.close();
    } catch (error) {
      closeError = error;
    }
    const deferred = closeError ? { path: dir, code: 'CLOSE_FAILED', detail: String((closeError as Error)?.message ?? closeError) } : await removeBounded(dir);
    if (!deferred) releaseResource(run, 'profile', name);
    else {
      testInfo.annotations.push({ type: 'E2E_CLEANUP_DEFERRED', description: JSON.stringify(deferred) });
      console.warn(formatDeferred(deferred));
    }
  }
}

// ───────────────────── 读取服务端已确认的投影 ─────────────────────

export type Row = Record<string, unknown>;
export interface PhotoRow {
  photoId: string;
  background: string;
  createdAt: number;
  stickers: unknown[];
  hasPng: boolean;
  pngSize: number;
}
export interface SaveSnapshot {
  profile: Row | null;
  inventory: Row | null;
  settings: Row | null;
  progress: Row | null;
  learning: Row | null;
  pet: Row | null;
  npcs: Row | null;
  /** 魔法花园（P1）：花圃、花篮、包好的花束数 */
  garden: Row | null;
  quests: Row[];
  rooms: Row[];
  album: PhotoRow[];
}

type PlayProtocol = import('../../../shared/save/playProtocol').GetCharacterChangesResult;
export async function readServer<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(new URL('api/v1/' + path, page.url()).href, {
    headers: { 'x-dreamtown-request': '1' }, timeout: scaledTimeout('SAVE_CLOUD'),
  });
  if (!response.ok()) throw new Error('GET ' + path + ' → ' + response.status());
  return await response.json() as T;
}

/** 只读当前可玩投影和相册索引，未加载域不补默认内容。不能在测试中取得写入资格。 */
export async function readSave(page: Page, characterId?: string): Promise<SaveSnapshot | null> {
  const id = characterId ?? await currentCharacterId(page);
  if (!id) return null;
  const path = 'characters/' + encodeURIComponent(id);
  const result = await readServer<PlayProtocol>(page, path + '/changes?knownVersion=0');
  if (result.deleted || result.characterId !== id) return null;
  const view = Object.assign({}, ...result.changed.map(part => part.view)) as Partial<import('../../../shared/save/playProtocol').PlayViewDto>;
  if (!view.profile || view.profile.characterId !== id) return null;
  const index = await readServer<import('../../../shared/save/playProtocol').GetCharacterAlbumResult>(page, path + '/album?limit=50');
  if (index.characterId !== id) throw new Error('Unexpected album owner');
  return {
    profile: { ...view.profile, revision: result.version, lastScene: result.mapId },
    settings: view.settings ?? null, inventory: view.inventory ?? null, progress: view.progress ?? null,
    learning: view.learning ?? null, pet: view.pet ?? null, npcs: view.npcs ?? null, garden: view.garden ?? null,
    quests: view.quests ?? [], rooms: view.rooms ?? [],
    album: index.items.map(p => ({ photoId: p.photoId, background: p.background, createdAt: p.createdAt,
      stickers: p.stickers, hasPng: Boolean(p.pngRef), pngSize: p.pngRef?.bytes ?? 0 })).reverse(),
  };
}

export interface ProfileRow {
  characterId: string;
  nickname: string;
  coins: number;
  lastScene: string;
}

export async function listProfiles(page: Page): Promise<ProfileRow[]> {
  return (await readServer<import('../../../shared/save/playProtocol').ListCharactersResult>(page, 'characters')).characters;
}

export async function currentCharacterId(page: Page): Promise<string | null> {
  const id = activeCharacters.get(page);
  if (id) return id;
  const opened = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name)
    .filter(url => /\/characters\/[^/?#]+\/open$/.test(url)).at(-1));
  if (opened) return decodeURIComponent(new URL(opened).pathname.split('/').at(-2)!);
  const list = await listProfiles(page);
  return list.length === 1 ? list[0].characterId : null;
}

export const coinsOf = (save: SaveSnapshot): number => Number(save.inventory?.coins);
export const starsOf = (save: SaveSnapshot): number => Number(save.inventory?.stars);
export const outfitOf = (save: SaveSnapshot): Record<string, string> => (save.profile?.outfit ?? {}) as Record<string, string>;
export const metricsOf = (save: SaveSnapshot): Record<string, number> => (save.progress?.metrics ?? {}) as Record<string, number>;
export const unlocksOf = (save: SaveSnapshot): string[] => (save.progress?.unlocks ?? []) as string[];
export const stickersOf = (save: SaveSnapshot): string[] => (save.progress?.stickers ?? []) as string[];
export const ownedItemsOf = (save: SaveSnapshot): string[] => (save.inventory?.ownedItems ?? []) as string[];
export const ownedThemesOf = (save: SaveSnapshot): string[] => (save.inventory?.ownedThemes ?? []) as string[];
export const ownedFurnitureOf = (save: SaveSnapshot): Array<{ instanceId: string; furnitureId: string }> =>
  (save.inventory?.furniture ?? []) as Array<{ instanceId: string; furnitureId: string }>;
export type SkillStat = { independent: number; hinted: number; skipped: number };
export const skillsOf = (save: SaveSnapshot): Record<string, SkillStat> => (save.learning?.skills ?? {}) as Record<string, SkillStat>;
export type Placed = { instanceId: string; furnitureId: string; x: number; y: number; rotation: number; state: Record<string, unknown> };
export type RoomRow = Row & { themeId: string; furniture: Placed[]; ambience: { time: string; weather: string }; layouts: Array<{ id: string; name: string }> };
export const roomOfSave = (save: SaveSnapshot, room: 'home' | 'bakery'): RoomRow => save.rooms.find((r) => String(r.roomId).endsWith(`:${room}`)) as RoomRow;
export const placedIn = (save: SaveSnapshot, room: 'home' | 'bakery', instanceId: string): Placed | undefined =>
  roomOfSave(save, room).furniture.find((p) => p.instanceId === instanceId);
export const skillTotal = (save: SaveSnapshot, skillId: string): number => {
  const stat = skillsOf(save)[skillId];
  return stat ? stat.independent + stat.hinted + stat.skipped : 0;
};

// ───────────────────── 等待 ─────────────────────
// 45 号 §3：技术等待按类别给上限（tools/playwright/timeouts.mjs），再乘这一轮机器的倍率；
// 业务上的真实时间（动画、冷却、60 秒定时同步）不套倍率。显式传的 base 是未缩放的值。

/**
 * 轮询到条件成立。默认按 UI_READY 等（10 秒 × 倍率）；要等人走过去、做完动作再落盘的那些传更长的 base。
 * 超时的时候把最后一次观察到的值带上（observe），方便分清是「还没到」还是「到了但条件不对」。
 */
export async function until<T>(
  fn: () => Promise<T | undefined | null | false>,
  message?: string,
  timeoutMs = scaledTimeout('UI_READY'),
  observe?: () => unknown,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (performance.now() > deadline) {
      let seen = '';
      if (observe) {
        try {
          seen = `；最后一次观察：${JSON.stringify(await observe())}`;
        } catch {
          seen = '；最后一次观察取不到';
        }
      }
      throw new Error(`${message ?? '等待超时'}（等了 ${timeoutMs} 毫秒）${seen}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

/** 等到本机存档满足条件（SAVE_LOCAL，30 秒 × 倍率）。替代固定的 sleep */
export async function saveUntil(page: Page, predicate: (save: SaveSnapshot) => boolean, message?: string, timeoutMs = scaledTimeout('SAVE_LOCAL')): Promise<SaveSnapshot> {
  let last: SaveSnapshot | null = null;
  return until(
    async () => {
      const save = await readSave(page);
      last = save;
      return save && predicate(save) ? save : undefined;
    },
    message ?? '存档没有按预期变化',
    timeoutMs,
    () => (last ? { revision: last.profile?.revision ?? null, updatedAt: last.profile?.updatedAt ?? null } : null),
  );
}

/** 做一个会保存的操作，等它真正写进存档（版本号加一）后返回最新的存档 */
export async function act(page: Page, action: () => Promise<void>, message?: string): Promise<SaveSnapshot> {
  const revision = Number((await readSave(page))!.profile?.revision);
  await action();
  return saveUntil(page, (save) => Number(save.profile?.revision) > revision, message ?? '这次操作没有写入存档');
}

/**
 * 等主角真的走到目标旁边、动作做完、就近菜单可交互（ACTOR_ARRIVED，30 秒 × 倍率）。
 * 不能只看目的地高亮圈消失——被新意图取消时它也会消失；这里要求菜单真的打开，而且此刻没有在走、没有待执行的意图。
 */
export async function waitActorArrived(page: Page, targetId: string, message?: string): Promise<void> {
  const menu = page.locator(`[data-object-menu="true"][data-target-id="${targetId}"]`);
  await expect(menu, message ?? `${targetId} 的就近菜单没有出现`).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await expect(page.locator('[data-dest-ring="1"]'), '到了目标旁边却还有目的地高亮圈').toHaveCount(0, { timeout: scaledTimeout('UI_READY') });
  await expect(page.locator('[data-entity="player"].is-walking'), '菜单开了但主角还在走').toHaveCount(0, { timeout: scaledTimeout('UI_READY') });
}

export async function cloudRevisionOf(page: Page, characterId: string): Promise<number> {
  const { characters } = await readServer<import('../../../shared/save/playProtocol').ListCharactersResult>(page, 'characters');
  return characters.find(c => c.characterId === characterId)?.version ?? 0;
}

/** 等明确的服务端版本。操作是否完成须同时断言相应业务字段。 */
export async function waitCloudSaved(
  page: Page,
  expectedRevision = 1,
  { message }: { message?: string; allowPending?: boolean } = {},
): Promise<void> {
  await expect.poll(async () => {
    const id = await currentCharacterId(page);
    return id ? cloudRevisionOf(page, id) : 0;
  }, { timeout: scaledTimeout('SAVE_CLOUD'), message: message ?? '还没有收到服务端确认' }).toBeGreaterThanOrEqual(expectedRevision);
}

/** 等声音包真的就绪（RESOURCE_READY，10 分钟 × 倍率）：页面自己给的显式就绪信号，而不是「下载面板收起来了」 */
export async function waitResourcesReady(page: Page): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-resources', 'ready', { timeout: scaledTimeout('RESOURCE_READY') });
}

type TapProbe = { landed: boolean | null; handler: (e: Event) => void };
type TapProbeHost = Window & { __e2eTapProbe?: TapProbe };

/**
 * 真实点一下目标的中心（可以用 position 指定元素内的偏移），按之前先确认这个点上最上面的是它自己。
 * 场景里的东西（家具、商品、设施、货架）常常被走到前面的小伙伴、居民或飘着的泡泡挡住：`click({ force: true })` 不看点击点上是谁，
 * 挡住的时候那一下就点到别的东西上去了（2026-12-10 测试服1 上：宠物挡住了玩具箱，理货员挡住了货架上的水）。
 * 这里等到点击点空出来再按，最多等 options.timeoutMs ?? 15 秒 × 机器倍率。
 * 未显式指定 position 时，若 bbox 中心落在视口外或被浮层（如顶部 HUD）盖住、但目标仍有一部分在屏幕内露出，
 * 会在目标的可见区域内另选同样「最上层是目标自己」的点（如高大公交车停靠时 bbox 中心在屏幕顶边上方 20px、车身门窗仍完整露出的情况），
 * 绝不点被别的东西挡住的点；目标完全在屏幕外时先等它进到屏幕里。指定 position 时严格只用该偏移点。
 *
 * 点完还要确认这一下确实落在目标身上：「检查」和「按下去」之间隔着一个来回，这几十毫秒里刚冒出来的东西
 * （主角走到设施跟前后才出现的可点气泡、正在做入场动画的浮层）可能正好盖住这个点，把这一下接走
 * （2026-12-11 测试服1 上：关上衣柜后「重播」气泡接走了紧接着的那一下，衣柜没有重新打开）。
 * 确认落在别的东西上就不算点过，等它让开再点；页面没有派发 click（拖动、被浏览器接管的触摸）时按原来的一次算数。
 */
export async function tapWhenClear(page: Page, target: Locator, options: { position?: { x: number; y: number }; message?: string; timeoutMs?: number } = {}): Promise<void> {
  const budget = options.timeoutMs ?? scaledTimeout('UI_READY', 15_000);
  const deadline = performance.now() + budget;
  const size = page.viewportSize();
  let noBox = 0, outOfView = 0, covered = 0, missed = 0, lastPoint = '';
  let lastInfo = '（尚未拿到 boundingBox 或点位）';
  for (;;) {
    // 目标暂时不存在 / 刚离开屏幕（如公交靠站窗口结束）时短超时返回 null 继续预算内轮询，
    // 不能用默认 22.5s+ 的 boundingBox 超时直接把整轮抛成 TimeoutError（helpers 契约是预算内轮询）。
    const remaining = Math.max(100, deadline - performance.now());
    const box = await target.boundingBox({ timeout: Math.min(1500, remaining) }).catch(() => null);
    if (box && size) {
      const candidates: { x: number; y: number }[] = [];
      if (options.position) {
        candidates.push({ x: box.x + options.position.x, y: box.y + options.position.y });
      } else {
        const ix0 = Math.max(0, box.x), iy0 = Math.max(0, box.y);
        const ix1 = Math.min(size.width, box.x + box.width), iy1 = Math.min(size.height, box.y + box.height);
        if (ix1 > ix0 && iy1 > iy0) {
          candidates.push({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
          candidates.push({ x: (ix0 + ix1) / 2, y: (iy0 + iy1) / 2 });
          for (const fy of [0.5, 0.35, 0.65, 0.25, 0.75]) {
            for (const fx of [0.5, 0.35, 0.65, 0.25, 0.75]) {
              candidates.push({ x: ix0 + (ix1 - ix0) * fx, y: iy0 + (iy1 - iy0) * fy });
            }
          }
        }
      }
      const first = candidates[0];
      lastPoint = `point=(${first ? `${first.x.toFixed(1)},${first.y.toFixed(1)}` : 'n/a'}) box=${JSON.stringify(box)}`;
      const usable = candidates.filter((p) => p.x >= 0 && p.y >= 0 && p.x < size.width && p.y < size.height)
        .filter((p, i, arr) => arr.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) < 1) === i);
      if (usable.length) {
        // 在目标的上下文里比较：窗口捕获阶段记下 click 的目标是不是目标自己（或它的子孙）
        const probeRes = await target.evaluate((node, arg) => {
          const fmt = (el: Element | null): string => {
            if (!el) return 'null';
            const cls = typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '';
            const bus = el.closest?.('.town-bus') as SVGGElement | null;
            const busInfo = bus ? ` bus[route=${bus.getAttribute('data-bus-route')},stop=${bus.getAttribute('data-bus-stop')},phase=${bus.getAttribute('data-bus-phase')},door=${bus.getAttribute('data-door-open')},tap=${bus.getAttribute('data-tappable')},tf=${bus.getAttribute('transform')}]` : '';
            const r = el.getBoundingClientRect();
            return `${el.tagName}${cls ? '.' + cls.trim().replace(/\s+/g, '.') : ''}[rect=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}x${Math.round(r.height)}]${busInfo}`;
          };
          for (const point of arg.points) {
            const top = document.elementFromPoint(point.x, point.y);
            if (!top || (top !== node && !node.contains(top))) continue;
            const host = window as TapProbeHost;
            if (host.__e2eTapProbe) window.removeEventListener('click', host.__e2eTapProbe.handler, true);
            const probe: TapProbe = { landed: null, handler: () => undefined };
            probe.handler = (e: Event) => {
              probe.landed = e.target instanceof Node && (e.target === node || node.contains(e.target));
            };
            host.__e2eTapProbe = probe;
            window.addEventListener('click', probe.handler, true);
            return { clear: true as const, x: point.x, y: point.y, info: fmt(top) };
          }
          const p0 = arg.points[0]!;
          const stack = document.elementsFromPoint(p0.x, p0.y).slice(0, 4).map(fmt).join(' <- ');
          const buses = [...document.querySelectorAll('.town-bus')].slice(0, 6).map((b) => {
            const r = b.getBoundingClientRect();
            return `bus(route=${b.getAttribute('data-bus-route')},stop=${b.getAttribute('data-bus-stop')},phase=${b.getAttribute('data-bus-phase')},door=${b.getAttribute('data-door-open')},tap=${b.getAttribute('data-tappable')},rect=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}x${Math.round(r.height)})`;
          }).join(' | ');
          return { clear: false as const, info: `checked=${arg.points.length} stack=[${stack}] targetPts=${node.getAttribute('points')} allBuses=[${buses}]` };
        }, { points: usable }, { timeout: Math.min(2000, Math.max(100, deadline - performance.now())) })
          .catch(() => ({ clear: false as const, x: usable[0]!.x, y: usable[0]!.y, info: 'evaluate 超时或目标脱离文档' }));
        if (probeRes.clear) {
          lastPoint = `point=(${probeRes.x.toFixed(1)},${probeRes.y.toFixed(1)}) box=${JSON.stringify(box)}`;
          await page.mouse.click(probeRes.x, probeRes.y);
          // click 派发完才有结果；等几拍是给输入事件排队留的余量
          const landed = await page.evaluate(async () => {
            const probe = (window as TapProbeHost).__e2eTapProbe;
            if (!probe) return true;
            try {
              for (let i = 0; i < 5 && probe.landed === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 40));
              return probe.landed !== false;
            } finally {
              window.removeEventListener('click', probe.handler, true);
              (window as TapProbeHost).__e2eTapProbe = undefined;
            }
          });
          if (landed) return;
          missed += 1;
        } else {
          covered += 1;
          lastInfo = probeRes.info;
        }
      } else {
        outOfView += 1;
        lastInfo = `box 在视口(${size.width}x${size.height})外`;
      }
    } else {
      noBox += 1;
    }
    if (performance.now() > deadline) {
      throw new Error(`${options.message ?? '点不到目标'}：点击点一直被别的东西挡着，或者目标不在屏幕里（等了 ${budget} 毫秒；统计 noBox=${noBox} outOfView=${outOfView} covered=${covered} missed=${missed}；最后 ${lastPoint}：${lastInfo}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * 真实点一下小屋设施的中心。飘着的彩虹泡泡（冲水 / 洗脸 / 加泡泡后 3.6–4.7 秒）和晃到前面的小伙伴会挡住这一下：
 * 等它们让开再按（见 tapWhenClear）。泡泡是自己飘走的，这里不替孩子戳破它。
 * 2026-12-10 M6 失败过：冲水后的泡泡正好飘到洗手台中心，点到的是泡泡（泡泡戳破后这一下不算点到设施）。
 */
export async function tapHomeProp(page: Page, propId: string): Promise<void> {
  await tapWhenClear(page, page.locator(`[data-home-prop="${propId}"]`), { message: `${propId} 的中心一直被别的东西挡着` });
}

// ───────────────────── 打开与建号 ─────────────────────

/**
 * 保证页面停在已登录的角色选择页。默认情况下上下文里已经放了专用测试账号的会话（test-accounts.ts），这里什么都不用做，
 * 返回的就是页面上登录着的那个账号；要验证注册界面本身的用例写 `test.use({ testAccount: false })`，才会真的在登录页上注册。
 */
export async function registerAccount(
  page: Page,
  opts: { username?: string; password?: string } = {},
): Promise<{ username: string; password: string }> {
  const username = opts.username ?? freshUsername();
  const password = opts.password ?? E2E_PASSWORD;
  // 启动完成后的第一个界面：登录页（全新浏览器）或角色选择页（已经登录）
  await expect(page.locator('.auth, .profiles').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 30_000) });
  const auth = page.locator('.auth');
  if (!(await auth.count())) {
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const signedIn = (await readServer<{ session: { user: { username: string } } }>(page, 'auth/session')).session.user.username;
    return { username: opts.username ?? String(signedIn ?? ''), password };
  }
  await auth.getByRole('tab', { name: '注册' }).click();
  await page.locator('#auth-username').fill(username);
  await page.locator('#auth-password').fill(password);
  await page.locator('#auth-password-again').fill(password);
  await auth.getByRole('button', { name: '注册并登录' }).click();
  await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  return { username, password };
}

/** 在登录页用账号密码登录 */
export async function loginAccount(page: Page, username: string, password = E2E_PASSWORD, remember = false): Promise<void> {
  // 登录失效的设备停在角色选择页（账号条上是「重新登录」），先点它才会到登录页
  const auth = page.locator('.auth');
  const relogin = page.getByRole('button', { name: '重新登录' });
  await expect(auth.or(relogin).first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  if (!(await auth.count()) && (await relogin.count())) await relogin.click();
  await expect(auth).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  await auth.getByRole('tab', { name: '登录' }).click();
  await page.locator('#auth-username').fill(username);
  await page.locator('#auth-password').fill(password);
  if (remember !== (await page.locator('#auth-remember').isChecked())) await page.locator('#auth-remember').click();
  await auth.getByRole('button', { name: '登录', exact: true }).click();
}

/** 打开游戏并登录（不带地址时进入角色选择页）。默认带着专用测试账号的会话，一打开就是登录状态（test-accounts.ts）；没有会话时在登录页注册 */
export async function openApp(page: Page, base = SUB): Promise<void> {
  await page.goto(base);
  await test.step('E2E account setup', () => registerAccount(page));
}

/**
 * 进入游戏前的那道门。现在的游戏启动后自动放行、不再要求点「开始游戏」，加载界面只在页面启动那一下出现
 * （`#loading-root` 是 index.html 里的静态骨架）；更早的版本要先下载完声音、再点一下按钮，这里对两种都成立。
 * 以前这里先等加载界面出现、等满 10 秒才往下走：界面根本不出现，每建一个角色、每次点「继续」都白等这 10 秒。
 */
export async function passStartGate(page: Page): Promise<void> {
  const root = page.locator('#loading-root');
  const entered = page.locator('#app[data-game-scene]');
  // 点完「继续 / 拿到钥匙」：进场景，或者弹出加载界面（还要等下载、点按钮）。还有一种结局这里不管——另一个会话还占着这个角色时，
  // 弹的是「这个角色正在另一台设备上玩」，等多久都不会进场景，要先确认接管（31-cloud-save.spec.ts 的 openCharacterWithOptionalTakeover）。
  // 选角后必须先获得线上写入资格，首次进场还会准备静态资源。
  await expect.poll(async () => (await entered.count()) > 0 || (await root.isVisible()), { timeout: scaledTimeout('NAVIGATION'), message: '加载界面和场景都没有出现' }).toBe(true);
  if (!(await root.isVisible())) return;
  const button = page.locator('#loading-root:not([hidden]) button');
  // 加载界面在：等它给出「继续」按钮，或者自己收起（START_GATE：7 分钟 × 倍率）。
  // 以前还要求「进度条上没内容」才算结束；进度元素换阶段时会被替换掉，那个判断反而会误判成「还没开始下载」，白等到超时。
  await expect.poll(async () => (await button.count()) > 0 || (await root.isHidden()), { timeout: scaledTimeout('START_GATE'), message: '加载界面一直没有结束' }).toBe(true);
  if (await button.count()) {
    await button.click();
    await expect(root).toBeHidden({ timeout: scaledTimeout('UI_READY') });
  }
}

/** 走完创建向导并准备好语音，供后续玩法测试使用。alreadyOpen = true 表示向导已经打开了。 */
export async function createCharacter(
  page: Page,
  opts: { bodyType?: 'boy' | 'girl'; nickname?: string; theme?: RegExp; pet?: RegExp; petName?: string } = {},
  alreadyOpen = false,
): Promise<void> {
  if (!alreadyOpen) await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
  await expect(page.locator('.create-layout')).toBeVisible();
  const next = page.getByRole('button', { name: '下一步 →' });
  // 55 号七步创建：第 0 步先选男孩/女孩，再进入第 1 步昵称
  const genderRadio = page.getByRole('radio', { name: opts.bodyType === 'boy' ? /男孩/ : /女孩/ });
  if (await genderRadio.isVisible().catch(() => false)) {
    await genderRadio.click();
    await next.click(); // 我是谁 / 昵称
  }
  if (opts.nickname !== undefined) await page.locator('#nickname').fill(opts.nickname);
  await next.click(); // 我的样子
  await next.click(); // 我的穿搭
  await next.click(); // 我的小屋
  if (opts.theme) await page.getByRole('radio', { name: opts.theme }).click();
  await next.click(); // 第一位伙伴
  if (opts.pet) await page.getByRole('radio', { name: opts.pet }).click();
  if (opts.petName !== undefined) await page.locator('#petname').fill(opts.petName);
  await next.click(); // 我的小镇
  await page.getByRole('button', { name: /拿到钥匙/ }).click();
  await test.step('E2E character preload', async () => {
    await passStartGate(page);
    await expect(page.locator('.room-editor')).toBeVisible({ timeout: scaledTimeout('UI_READY', 30_000) });
    await waitResourcesReady(page);
  });
}

/** 关掉向导弹窗（若存在；重构后首次进屋改为星光手机非阻塞响铃，无阻塞向导弹窗时直接放行） */
export async function dismissGuide(page: Page): Promise<void> {
  const guide = page.locator('.modal-guide');
  // 向导弹窗是随进屋一起挂上来的：走到这一步它要么已经在、要么不会有。
  // （原来写的 isVisible({ timeout: 600 }) 在 Playwright 1.65 起已废弃且被忽略，实际并不等。）
  if (await guide.isVisible()) {
    await page.keyboard.press('Escape');
    await expect(guide).toBeHidden();
  }
}

/** 关掉庆祝弹窗（完成心愿 / 新贴纸 / 居民手册升级）。它们随时可能因为之前的操作弹出来。 */
export async function closeCelebrations(page: Page): Promise<void> {
  for (let guard = 0; guard < 5; guard++) {
    const reward = page.locator('.modal-reward .modal-actions button').last();
    if (!(await reward.count())) return;
    await reward.click();
  }
}

/** 从最上面一层开始，把所有打开的弹窗都关掉（有可见关闭按钮则点关闭，如无外置关闭键的手机壳则按 Escape） */
export async function closeAllDialogs(page: Page): Promise<void> {
  for (let guard = 0; guard < 6; guard++) {
    const top = page.locator('.modal-backdrop.open').last();
    const before = await page.locator('.modal-backdrop.open').count();
    if (!before) return;
    // 关闭按钮的无障碍名称现在是「Close 关闭」（ui/feedback.ts），不再是只有「关闭」：按包含关系匹配
    const closeBtn = top.getByRole('button', { name: '关闭' }).first();
    if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible())) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    // 等这一层真的收起（关掉是同步摘节点）再找下一层：按 Esc 之后原来固定等 150 毫秒。
    // 关不掉的弹窗（不可关闭）和原来一样不在这里报错，留给用例自己处理
    await expect
      .poll(() => page.locator('.modal-backdrop.open').count(), { timeout: scaledTimeout('UI_READY', 800) })
      .toBeLessThan(before)
      .catch(() => undefined);
  }
}

export async function dismissNotice(page: Page, message: string | RegExp): Promise<void> {
  const notice = page.getByRole('dialog', { name: '提示', exact: true });
  await expect(notice).toContainText(message);
  await notice.getByRole('button', { name: '知道啦' }).click();
}

/** 顶部的星星币数字 */
export const hudCoins = (page: Page): Promise<number> => page.locator('[data-hud="coins"]').innerText().then((t) => Number(t.trim()));

/**
 * 触发一次操作，返回它播放的语音片段（清单里的 assetId）。
 * 预加载之后音频从缓存播放，没有网络请求可看；VoiceEngine 会把最后开始播放的片段记在 <html data-last-clip> 上。
 */
export async function lastClipAfter(page: Page, trigger: () => Promise<void>, waitMs = scaledTimeout('UI_READY', 12_000)): Promise<string> {
  // 通过 VoiceEngine 单调递增的 voiceRevision + lastClipRev / lastClipIndex / lastClipCount 关联本次操作：
  // 1) 记录触发前的基线序号，慢机器 Waitability 期间上一轮解码落盘的旧片段（lastClipRev <= minRev）绝不会被误认；
  // 2) 不在 keyup 捕获阶段盲删 lastClip，避免键盘 keydown 激活朗读后被同一按键的 keyup 误抹掉；
  // 3) 遇到 cancel / stop() / 切图导航时，stop() 会递增 voiceRevision 并清空 lastClip*，返回 ''；
  // 4) 多段拼接语音等待最后一段开始播放（lastClipIndex + 1 >= lastClipCount），确保 expectClip 拿到末段。
  const baselineRev = await page.evaluate(() => {
    const ds = document.documentElement.dataset;
    const rev = Math.max(Number(ds.voiceRevision ?? '0') || 0, Number(ds.lastClipRev ?? '0') || 0);
    delete ds.lastClip;
    delete ds.lastClipRev;
    delete ds.lastClipIndex;
    delete ds.lastClipCount;
    return rev;
  });
  await trigger();
  return page.evaluate(async ({ limit, minRev }) => {
    const deadline = Date.now() + limit;
    while (true) {
      const ds = document.documentElement.dataset;
      const clip = ds.lastClip ?? '';
      const clipRev = Number(ds.lastClipRev ?? '0') || 0;
      const voiceRev = Number(ds.voiceRevision ?? '0') || 0;
      const clipIndex = Number(ds.lastClipIndex ?? '0') || 0;
      const clipCount = Number(ds.lastClipCount ?? '1') || 1;
      if (clip && clipRev > minRev && clipRev >= voiceRev && clipIndex + 1 >= clipCount) {
        return clip;
      }
      if (Date.now() >= deadline) return '';
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }, { limit: waitMs, minRev: baselineRev });
}

/** 触发一次操作，核对它读的是这段英文在当前声音包里的片段（多段拼接时看最后一段） */
export async function expectClip(page: Page, text: string, trigger: () => Promise<void>, voiceId = content.defaultVoice()): Promise<void> {
  const parts = content.voicePlan(text);
  expect(parts, `语音目录里没有「${text}」`).toBeTruthy();
  const expected = `voice.${voiceId}.${parts![parts!.length - 1]}`;
  expect(await lastClipAfter(page, trigger), `应该播放「${text}」`).toBe(expected);
}

/**
 * 只改地址栏的 #/scene 就返回（不经 `navigate` 的显式路由意图），不等待也不保证场景切过去。
 * 专门留给测试「手改地址栏 / 非法跨图导航被拒绝并恢复地址」的原语；要真实到达场景用 gotoScene。
 */
export async function setSceneHash(page: Page, scene: string): Promise<void> {
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `/${scene}`);
}

let sceneNavModule: Promise<typeof import('./domains/sceneNavigation')> | undefined;

/**
 * 通过公开 UI 门户与出口合法跨图到 `scene`，确认 `#app[data-game-scene]` 与地址栏 hash 都已切到目标再返回。
 *
 * main.ts 只放行显式路由意图的跨图切换，直接改 `window.location.hash` 会被当作非显式跨图恢复旧地址，
 * 因此这里不再改 hash，而是走玩家真实路径（实现收口在 `domains/sceneNavigation.ts`）：
 * - 同地图幂等，跨图保留当前账号与角色，不新建角色、不改存档、不强制解锁、不传送；
 * - 室内先经真实出口回小镇（home 走 goHomeZone('entryway') + leaveHome，超市/银行/各室内走已有 exit），
 *   小镇复用 visitFromTown 走近正门进楼，Boutique/公交/plainMap 回镇走公共 HUD 出口拦截；
 * - 锁定、未营业、建设中、已退役（如 salon）或不可达时带现场状态明确抛错，不静默提前返回；
 * - 测试非法/锁定地址导航请显式用 setSceneHash。
 * 动态导入避免 helpers 与 portals / shopping 之间产生静态循环依赖。
 */
export async function gotoScene(page: Page, scene: string): Promise<void> {
  sceneNavModule ??= import('./domains/sceneNavigation');
  const { gotoSceneByUi } = await sceneNavModule;
  await gotoSceneByUi(page, scene);
}

/** Send a genuine browser touch swipe, with interpolated moves and guaranteed release. */
export async function swipeTouch(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 8,
  options: {
    afterPress?: () => Promise<void>;
    beforeRelease?: () => Promise<void>;
    cancel?: boolean;
    /** Bend the same captured touch through each point, interpolating steps per segment. */
    via?: readonly { x: number; y: number }[];
  } = {},
): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...from, id: 1 }] });
    try {
      await options.afterPress?.();
      let last = from;
      for (const point of [...(options.via ?? []), to]) {
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const x = last.x + (point.x - last.x) * t;
          const y = last.y + (point.y - last.y) * t;
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
        }
        last = point;
      }
      await options.beforeRelease?.();
    } finally {
      await cdp.send('Input.dispatchTouchEvent', { type: options.cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
    }
  } finally {
    await cdp.detach();
  }
}

/**
 * 改视口后等布局真的生效：窗口尺寸到位后再过两帧（给 ResizeObserver 和场景自己的重排留出时间）。
 * 替代「setViewportSize 之后固定等 200–400 毫秒」——慢机器上不够，快机器上白等。
 */
export async function waitForViewport(page: Page, width: number, height: number): Promise<void> {
  await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height]);
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

/**
 * 等某个场景的镜头停稳，也用来等场景把第一帧画出来。分区导航只是把镜头缓动过去，页面没有「缓动结束」的信号：
 * 镜头写进 DOM 的那个值连续 3 帧不变（同一个节点）才算停稳。整图重绘会换掉节点，所以每帧重新找。
 * 节点一直不出现时不假装停稳，到 UI_READY × 15 秒的上限如实报错。
 *
 * 各场景镜头写在哪里：小屋、超市是 svg.room-svg 的 viewBox；小镇是 svg.town-2d-svg 的 viewBox；
 * 银行是 [data-bank-stage] .bank-world 的 transform。
 */
export async function waitForSceneCameraSettled(
  page: Page,
  selector: string,
  attribute: CameraProjectionAttr,
  options?: { timeoutMs?: number; windowFrames?: number; minStableFrames?: number },
): Promise<void> {
  const effectiveTimeoutMs = scaledTimeout('UI_READY', options?.timeoutMs ?? 15_000);
  const deadline = Date.now() + effectiveTimeoutMs;
  const windowFrames = options?.windowFrames ?? 120;
  const minStableFrames = options?.minStableFrames ?? 3;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`waitForSceneCameraSettled timed out after ${effectiveTimeoutMs}ms for ${selector} (${attribute})`);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = await Promise.race([
        page.evaluate(probeCameraSettledOnce, {
          sel: selector,
          attr: attribute,
          minStableFrames,
          windowFrames,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`waitForSceneCameraSettled timed out after ${effectiveTimeoutMs}ms for ${selector} (${attribute})`));
          }, remaining);
        }),
      ]);
      if (settled === true) return;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/**
 * 等小屋镜头停稳。切区后镜头是缓动过去的，途中点设施会点到别处或点空
 * （2026-12-10 M6b 复现：切到卫生间后 160 毫秒就点马桶，这一下没落到马桶上）。
 */
export async function waitForHomeCameraSettled(page: Page): Promise<void> {
  await waitForSceneCameraSettled(page, 'svg.room-svg', 'viewBox');
}

export async function goHomeZone(page: Page, zone: 'bathroom' | 'bedroom' | 'living' | 'entryway' | 'kitchen' | 'garden'): Promise<void> {
  const zones = ['bathroom', 'bedroom', 'living', 'entryway', 'kitchen', 'garden'];
  const title = page.locator('.top-hud [data-active-zone-title]');
  await expect(title).toHaveAttribute('data-active-zone-title', /^(bathroom|bedroom|living|entryway|kitchen|garden)$/);
  const target = zones.indexOf(zone);
  let current = zones.indexOf((await title.getAttribute('data-active-zone-title'))!);
  while (current !== target) {
    current += Math.sign(target - current);
    const next = zones[current];
    await page.locator(`[data-zone-nav-target="${next}"]`).tap();
    await expect(title).toHaveAttribute('data-active-zone-title', next);
  }
  await waitForHomeCameraSettled(page);
}

/** 一次连接层面的瞬时错误：复用的长连接正好被对端按空闲超时关掉。还在等待窗口里就接着读，不当成结论。 */
const transientConnectionError = /ECONNRESET|socket hang up|ERR_STREAM_PREMATURE_CLOSE|other side closed/i;

/** 在只读断言外仍用正式接口取得当前角色的权威资产。 */
export async function readEconomy(page: Page) {
  const characterId = await currentCharacterId(page);
  expect(characterId).toBeTruthy();
  const url = new URL(`api/v1/saves/${characterId}/economy`, page.url());
  let projection: import('../../../shared/protocol').EconomyProjectionDto | undefined;
  await expect.poll(async () => {
    const response = await page.request.get(url.href, { headers: { 'x-dreamtown-request': '1' } }).catch((error: unknown) => {
      // 界面步骤让连接闲置了一会儿，机器负载高时更容易撞上服务端关闭空闲连接的那一刻：
      // 轮询的回调一抛错就整条用例失败，所以瞬时错误按「还没拿到」处理，等待窗口不变
      if (transientConnectionError.test(String((error as Error)?.message ?? error))) return null;
      throw error;
    });
    if (!response) return 0;
    if (response.ok()) {
      projection = (await response.json()) as import('../../../shared/protocol').EconomyProjectionDto;
    }
    return response.status();
  }, { timeout: scaledTimeout('SAVE_CLOUD', 20_000), message: '读取当前角色的权威经济状态' }).toBe(200);
  return projection!;
}

export async function selectCharacter(page: Page, id: string): Promise<void> {
  const card = page.locator('[data-profile="' + id + '"]');
  const attempt: OpenAttempt = { path: '/api/v1/characters/' + encodeURIComponent(id) + '/open' };
  opening.set(page, attempt);
  try {
    await card.getByRole('button', { name: /继续扮演/ }).tap();
    const confirm = page.getByRole('button', { name: '切换到这台设备' });
    await expect.poll(async () => await confirm.isVisible() || !await card.isVisible(), { timeout: scaledTimeout('NAVIGATION') }).toBe(true);
    if (await confirm.isVisible()) {
      if (attempt.conflict) expect((await attempt.conflict.json()).error.code).toBe('TAKEOVER_REQUIRED');
      const accepted = page.waitForResponse(r => r.url().endsWith(attempt.path)
        && r.request().method() === 'POST' && r.request().postDataJSON()?.takeover === true);
      await confirm.tap();
      expect((await accepted).status()).toBe(200);
    } else {
      expect(attempt.conflict?.status(), '选角出现未处理的写入冲突').toBeUndefined();
      expect(attempt.consoleError).toBeUndefined();
    }
  } finally {
    opening.delete(page);
  }
}

/** 刷新后重新在线选角；保留的旧页写资格须通过正式接管弹层处理。 */
export async function reloadAndContinue(page: Page, selector: string): Promise<void> {
  const id = await currentCharacterId(page);
  if (!id) throw new Error('No active character');
  await page.reload();
  await selectCharacter(page, id);
  await passStartGate(page);
  await expect(page.locator(selector)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 20_000) });
}

/**
 * 房间里几个逻辑坐标（400×360 的坐标系）在页面上的位置，一次算完，保证它们用的是同一个滚动位置。
 * 房间可能比一屏还高：这些点不在视口里时先把它们滚到视口中部，否则鼠标事件会落在视口之外。
 */
export async function roomPoints(page: Page, ...points: Array<[x: number, y: number]>): Promise<Array<{ x: number; y: number }>> {
  const canvas = page.locator('.room-canvas');
  await canvas.scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  let box = (await canvas.boundingBox())!;
  const screenY = (y: number) => box.y + (box.height * y) / 360;
  const lowest = Math.max(...points.map(([, y]) => y).map(screenY));
  const highest = Math.min(...points.map(([, y]) => y).map(screenY));
  if (lowest > viewport.height - 80 || highest < 80) {
    await page.evaluate((dy) => window.scrollBy(0, dy), (lowest + highest) / 2 - viewport.height / 2);
    box = (await canvas.boundingBox())!;
  }
  const cell = box.width / 400;
  return points.map(([x, y]) => {
    const px = box.x + cell * x;
    const py = box.y + cell * y;
    expect(py >= 0 && py <= viewport.height && px >= 0 && px <= viewport.width, `(${x}, ${y}) 应该在视口内`).toBe(true);
    return { x: px, y: py };
  });
}

// ───────────────────── 新手故事 ─────────────────────

/** 把小床从左下角拖到右上方（逻辑格 0,2 → 3,1）。拖动过程中只是预览，松手之后才写进存档。 */
export async function dragBedAcross(page: Page): Promise<void> {
  const before = placedIn((await readSave(page))!, 'home', 'f_bed')!;
  const [start, end] = await roomPoints(page, [40, 290], [160, 250]);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 24, start.y, { steps: 4 });
  await page.mouse.move(end.x, end.y, { steps: 12 });
  await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#059669');
  expect(placedIn((await readSave(page))!, 'home', 'f_bed')).toMatchObject({ x: before.x, y: before.y });
  await page.mouse.up();
  const moved = await saveUntil(
    page,
    (save) => {
      const bed = placedIn(save, 'home', 'f_bed');
      return !!bed && (bed.x !== before.x || bed.y !== before.y);
    },
    '小床没有保存到新位置',
  );
  expect(placedIn(moved, 'home', 'f_bed')).toMatchObject({ x: before.x + 3, y: before.y - 1 });
}

/**
 * 新手故事前三步：和向导打招呼 → 拖动小床 → 摸摸小伙伴，
 * 然后在「完成：新家的钥匙」里选一个分支，自动去对应的店。
 */
export async function playIntroStory(page: Page, branch: 'cook' | 'dress'): Promise<void> {
  const guide = page.getByRole('dialog', { name: '新家的钥匙' });
  await expect(guide).toBeVisible({ timeout: scaledTimeout('UI_READY', 8000) });
  await expect(guide).toContainText('你好呀！我是米米兔');
  await guide.getByRole('button', { name: /你好呀/ }).click();
  await expect(guide).toContainText('先把小床');
  await guide.getByRole('button', { name: /去我的秘密小屋/ }).click();
  await expect(guide).toBeHidden();

  await page.getByRole('button', { name: '摆家具' }).click();
  await dragBedAcross(page);

  await page.getByRole('button', { name: /完成布置/ }).click();
  // M1 小屋：点击小伙伴圆徽弹出顶部非遮挡宠物动作条（原地摸摸）
  await page.locator('.orb-pet').click();
  const pet = page.locator('.action-dock.is-open[data-dock-id="pet"]');
  await expect(pet).toBeVisible();
  await pet.locator('[data-dock-action="pet"]').click();
  const reward = page.getByRole('dialog', { name: /完成：新家的钥匙/ });
  await expect(reward).toBeVisible();
  await reward.getByRole('button', { name: branch === 'cook' ? /去做第一份甜品/ : /去帮客人换装/ }).click();
  await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);
}

// ───────────────────── 厨房与收银 ─────────────────────

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 当前这份甜品的配方进度（「面粉 0/2」这样的行） */
export async function recipeNeeds(page: Page): Promise<Array<{ zh: string; have: number; count: number }>> {
  return page.locator('.kitchen .recipe-ingredients li').evaluateAll((lis) =>
    lis.map((li) => {
      const b = li.querySelector('b');
      const [have, count] = (b?.textContent ?? '0/0').split('/').map(Number);
      const name = li.querySelector('.ingredient-name')!;
      return { zh: name.getAttribute('data-zh') ?? name.textContent!.trim(), have, count };
    }),
  );
}

/** 拿盘子（厨房的第一步） */
export async function takePlate(page: Page): Promise<void> {
  await page.locator('.kitchen').getByRole('button', { name: /拿一个/ }).click();
}

/** 盘子已经拿好之后：加材料 → 搅拌 / 烘烤 → 装饰 → 端出去 */
export async function finishDish(page: Page): Promise<void> {
  const kitchen = page.locator('.kitchen');
  for (let guard = 0; guard < 60; guard++) {
    const need = (await recipeNeeds(page)).find((x) => x.have < x.count);
    if (!need) break;
    await kitchen.getByRole('button', { name: new RegExp(`^加入${escapeRe(need.zh)}（`) }).click();
  }
  expect((await recipeNeeds(page)).every((x) => x.have === x.count), '配方里的材料都加够了').toBe(true);
  const stir = kitchen.getByRole('button', { name: /搅拌均匀/ });
  if (await stir.count()) {
    await stir.click();
    // 搅拌 / 烘烤是产品里按真实时间播的动画：等它播完（上限跟着机器倍率走，动画本身的长短不变）
    await expect(kitchen.locator('.kitchen-stage.busy-stir')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8000) });
  }
  const bake = kitchen.getByRole('button', { name: /放进烤箱/ });
  if (await bake.count()) {
    await bake.click();
    await expect(kitchen.locator('.kitchen-stage.busy-bake')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8000) });
  }
  // 客人指定的顶料（散客没有要求）
  for (let guard = 0; guard < 12; guard++) {
    const missing = kitchen.locator('.toppings-grid .ing-tile.is-required:not(.selected)').first();
    if (!(await missing.count())) break;
    await missing.click();
  }
  await kitchen.getByRole('button', { name: /做好啦，端出去/ }).click();
}

/** 按配方做完当前这份甜品：拿盘子 → 加材料 → 搅拌 / 烘烤 → 装饰 → 端出去 */
export async function cookDish(page: Page): Promise<void> {
  await takePlate(page);
  await finishDish(page);
}

/** 把当前订单里的甜品全部做完，直到出现「直接端给客人 / 算一算账」的选择 */
export async function cookWholeOrder(page: Page): Promise<void> {
  for (let dish = 0; dish < 4 && (await page.locator('.kitchen').count()); dish++) {
    await cookDish(page);
    await expect(page.locator('.kitchen, .serve-choice')).toHaveCount(1);
  }
  await expect(page.locator('.serve-choice')).toBeVisible();
}

/** 从题目文字算出正确答案（题目里的数字和真实订单一致） */
export function mathAnswer(question: string): number {
  const nums = (text: string) => (text.match(/\d+/g) ?? []).map(Number);
  if (question.includes('客人付了')) {
    const [items, paidText] = question.split('客人付了');
    const prices = (items.match(/(\d+)\s*元/g) ?? []).map((m) => Number(m.replace(/\D/g, '')));
    return nums(paidText)[0] - prices.reduce((a, b) => a + b, 0);
  }
  const n = nums(question);
  if (question.includes('每份')) return n[0] * n[1];
  if (question.includes('平均分给')) return n[0] / n[1];
  if (question.includes('已经有')) return n[1] - n[0];
  return n.reduce((a, b) => a + b, 0);
}

/** 新的两种题（P1）的答案直接从画面上读：图形题数要数的那种图形有几个，测量题看丝带从哪个刻度到哪个刻度 */
async function pictureAnswer(page: Page): Promise<{ answer: number; ruler?: { start: number; end: number } } | null> {
  const tray = page.locator('.cashier .shape-tray');
  if (await tray.count()) {
    const ask = ((await tray.getAttribute('data-ask')) ?? '').split(',');
    const answer = await tray.locator('.shape-gem').evaluateAll((gems, wanted) => gems.filter((gem) => wanted.includes(gem.getAttribute('data-shape') ?? '')).length, ask);
    return { answer };
  }
  const ruler = page.locator('.cashier .ruler');
  if (await ruler.count()) {
    const start = Number(await ruler.getAttribute('data-start'));
    const end = Number(await ruler.getAttribute('data-end'));
    return { answer: end - start, ruler: { start, end } };
  }
  return null;
}

export type CashierInput = 'keypad' | 'money' | 'objects' | 'shapes' | 'ruler';

/**
 * 在收银台作答。各种输入方式（玩具纸币 / 数字键盘 / 实物教具 / 点图形 / 用直尺）里挑题目支持的一种；
 * wrongFirst = true 时先故意答错一次，验证温柔提示和自动展开的魔法提示，再答对。
 */
export async function answerCashier(
  page: Page,
  opts: { wrongFirst?: boolean; input?: CashierInput } = {},
): Promise<{ question: string; answer: number; input: CashierInput }> {
  const cashier = page.locator('.cashier');
  const question = (await cashier.locator('.math-eq').innerText()).trim();
  const pictured = await pictureAnswer(page);
  const answer = pictured ? pictured.answer : mathAnswer(question);
  expect(Number.isInteger(answer) && answer >= 0 && answer <= 99, `答案应是 0–99 的整数：${question}`).toBe(true);

  const modeButton = (input: CashierInput) =>
    cashier.locator('.input-mode-btn', { hasText: { keypad: '数字键盘', money: '纸币硬币', objects: '草莓', shapes: '点图形', ruler: '用直尺' }[input] });
  const active = async (): Promise<CashierInput> =>
    (await cashier.locator('.keypad').count()) ? 'keypad'
      : (await cashier.locator('.ten-frames').count()) ? 'objects'
        : (await cashier.locator('.shape-tray').count()) ? 'shapes'
          : (await cashier.locator('.ruler').count()) ? 'ruler'
            : 'money';
  const switchTo = async (input: CashierInput) => {
    if ((await modeButton(input).count()) > 0) await modeButton(input).click();
    expect(await active(), `题目不支持 ${input} 输入方式`).toBe(input);
  };
  const confirm = async (value: number) => {
    await expect(cashier.locator('.answer-value')).toHaveText(String(value));
    await cashier.locator('.cashier-confirm').click();
  };
  const typeKeypad = async (value: number) => {
    await switchTo('keypad');
    await cashier.locator('.keypad .key-btn', { hasText: /清空/ }).click();
    for (const digit of String(value)) await cashier.locator('.keypad .key-btn', { hasText: new RegExp(`^${digit}$`) }).click();
    await confirm(value);
  };

  if (opts.wrongFirst) {
    await typeKeypad(answer === 1 ? 2 : 1);
    await expect(cashier.locator('.friendly-feedback.gentle')).toContainText('差一点点就对啦');
    await expect(cashier.locator('.magic-hint-panel')).toBeVisible();
    // 答错后输入被清空，可以接着再试；没有红叉、不能继续时也没有锁定
    await expect(cashier.locator('.answer-value')).toHaveText('?');
  }

  const single = (await cashier.locator('.input-modes').count()) === 0;
  const input: CashierInput = single ? await active() : opts.input ?? ((await modeButton('money').count()) ? 'money' : 'keypad');
  if (input === 'money') {
    await switchTo('money');
    let left = answer;
    for (const denomination of [50, 20, 10, 5, 1]) {
      for (let guard = 0; guard < 8 && left >= denomination; guard++) {
        await cashier.locator(`.money-btn[aria-label="放入 ${denomination} 元"]`).click();
        left -= denomination;
      }
    }
    expect(left).toBe(0);
    await confirm(answer);
  } else if (input === 'objects') {
    await switchTo('objects');
    for (let i = 0; i < answer; i++) await cashier.locator('.frame-cell:not(.prefilled):not(.added)').first().click();
    await confirm(answer);
  } else if (input === 'shapes') {
    // 把要数的那种图形一个一个点出来（每点一下画面会重画，所以每次重新找）
    await switchTo('shapes');
    const tray = cashier.locator('.shape-tray');
    const ask = ((await tray.getAttribute('data-ask')) ?? '').split(',');
    const count = await tray.locator('.shape-gem').count();
    expect(count, '画面上的图形总数应不少于要数的数量').toBeGreaterThanOrEqual(answer);
    for (let index = 0; index < count; index++) {
      const gem = tray.locator('.shape-gem').nth(index);
      if (ask.includes((await gem.getAttribute('data-shape')) ?? '')) await gem.click();
    }
    await expect(cashier.locator('.shape-gem.picked')).toHaveCount(answer);
    await confirm(answer);
  } else if (input === 'ruler') {
    // 用键盘移动直尺上的放大镜（指针）：先按到最左边的 0 刻度，再一格一格按到丝带的另一头
    await switchTo('ruler');
    const { end } = pictured!.ruler!;
    const pointer = cashier.locator('.ruler-pointer');
    await pointer.focus();
    await page.keyboard.press('Home');
    for (let step = 0; step < end; step++) await page.keyboard.press('ArrowRight');
    expect(await pointer.evaluate((el: HTMLInputElement) => el.value), '按方向键时焦点应一直留在放大镜上').toBe(String(end));
    await confirm(answer);
  } else {
    await typeKeypad(answer);
  }
  await expect(cashier.locator('.friendly-feedback.success')).toContainText('答对啦');
  return { question, answer, input };
}

// ───────────────────── 家长中心 ─────────────────────

/** 点击「设置/家长」齿轮按钮，等待设置弹框或家长验证窗口出现 */
export async function holdParentButton(page: Page): Promise<void> {
  // 之前操作攒下的庆祝弹窗（获得贴纸等）会挡住顶部栏，先关掉
  await closeCelebrations(page);
  const button = page.locator('.parent-btn');
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(
    page.locator('.modal-settings').or(page.getByRole('dialog', { name: '家长验证' })).first(),
    '点击齿轮后应出现设置弹框或家长验证',
  ).toBeVisible({ timeout: scaledTimeout('UI_READY') });
}

/** 家长验证里的乘法题 */
export async function gateQuestion(page: Page): Promise<{ text: string; product: number }> {
  const text = (await page.getByRole('dialog', { name: '家长验证' }).locator('.gate-question').innerText()).trim();
  const match = text.match(/(\d+)\s*×\s*(\d+)/);
  expect(match, `看不懂的验证题：${text}`).not.toBeNull();
  return { text, product: Number(match![1]) * Number(match![2]) };
}

/** 在乘法题的键盘上输入答案并按「确定」 */
export async function typeGateAnswer(page: Page, value: number): Promise<void> {
  const gate = page.getByRole('dialog', { name: '家长验证' });
  for (const digit of String(value)) await gate.locator('.key-btn', { hasText: new RegExp(`^${digit}$`) }).click();
  await gate.locator('.key-btn', { hasText: /^确定$/ }).click();
}

/** 回答已经打开的家长验证（乘法题，或设置了 PIN 时的 PIN） */
export async function passGate(page: Page, pin?: string): Promise<void> {
  const gate = page.getByRole('dialog', { name: '家长验证' });
  await expect(gate).toBeVisible();
  if (await gate.locator('.pin-dots').count()) {
    expect(pin, '已设置 PIN 时需要提供 PIN').toBeTruthy();
    await typePin(page, pin!);
  } else {
    await typeGateAnswer(page, (await gateQuestion(page)).product);
  }
}

/** 打开设置弹框 → 切换「家长中心」页签并通过验证 */
export async function openParentCenter(page: Page, pin?: string): Promise<void> {
  await holdParentButton(page);
  const settingsDialog = page.locator('.modal-settings');
  if (await settingsDialog.isVisible({ timeout: 2500 }).catch(() => false)) {
    const parentTabBtn = settingsDialog.locator('[data-settings-tab="parent"]');
    if (await parentTabBtn.isVisible().catch(() => false)) {
      await parentTabBtn.click();
    }
  }
  await passGate(page, pin);
  await expect(page.locator('.parent .parent-body .parent-tab, .settings-parent-pane').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 8000) });
}

/** 在家长验证的键盘上输入 PIN（输满后应用会自动提交） */
export async function typePin(page: Page, pin: string): Promise<void> {
  const gate = page.getByRole('dialog', { name: '家长验证' });
  await expect(gate.locator('.pin-dots')).toBeVisible();
  for (const digit of pin) await gate.locator('.key-btn', { hasText: new RegExp(`^${digit}$`) }).click();
}

/** 在家长中心里切换页签 */
export async function parentTab(page: Page, name: RegExp): Promise<void> {
  await page.locator('.parent').getByRole('tab', { name }).click();
  await expect(page.locator('.parent .parent-body .parent-tab').last()).toBeVisible();
}

// ───────────────────── 文件 ─────────────────────

export type FilePayload = string | { name: string; mimeType: string; buffer: Buffer };

/** 点击一个会弹出文件选择框的按钮，并替用户选好文件 */
export async function chooseFile(page: Page, button: RegExp, file: FilePayload): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: button }).first().click();
  await (await chooser).setFiles(file);
}

/** 点击一个会触发下载的按钮，拿到下载的文件名和内容 */
export async function downloadFile(page: Page, button: RegExp): Promise<{ name: string; bytes: Buffer }> {
  const waiting = page.waitForEvent('download');
  await page.getByRole('button', { name: button }).first().click();
  const download = await waiting;
  const path = await download.path();
  expect(path, '下载应该产生一个文件').not.toBeNull();
  return { name: download.suggestedFilename(), bytes: readFileSync(path!) };
}

/** 点击一个会触发下载的按钮，把下载的文件读成文本 */
export async function downloadText(page: Page, button: RegExp): Promise<{ name: string; text: string }> {
  const file = await downloadFile(page, button);
  return { name: file.name, text: file.bytes.toString('utf8') };
}

// ───────────────────── 页面健康检查 ─────────────────────

/** 页面文字里不应出现 SVG 源码（渲染器的输出被当成文字显示时会出现） */
export async function expectNoRawSvgText(page: Page): Promise<void> {
  const offenders = await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const found: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue ?? '';
      if (/<\/?(svg|g|path|defs|rect|linearGradient)\b|xmlns:?\s*=|viewBox=/.test(value)) found.push(value.trim().slice(0, 60));
    }
    return found;
  });
  expect(offenders, '页面上出现了 SVG 源码文字').toEqual([]);
}

/** 一页之内不应有重复的元素 id（每个 SVG 实例的渐变、图案 id 都要不同） */
export async function expectUniqueIds(page: Page): Promise<void> {
  const duplicates = await page.evaluate(() => {
    const seen = new Map<string, number>();
    for (const el of document.querySelectorAll('[id]')) seen.set(el.id, (seen.get(el.id) ?? 0) + 1);
    return [...seen].filter(([, count]) => count > 1).map(([id, count]) => `${id}×${count}`);
  });
  expect(duplicates, '页面里有重复的元素 id').toEqual([]);
}

/** 不应出现横向滚动条（手机竖屏最容易被宽元素撑破） */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const sizes = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(sizes.scroll, `页面宽度 ${sizes.scroll} 超过了视口 ${sizes.inner}`).toBeLessThanOrEqual(sizes.inner + 1);
}

/**
 * 所有可点击的控件热区不小于 min CSS 像素（计划要求 48px）。
 * SVG 内部的图形（例如地图上整栋建筑）不按矩形热区算。
 * `except` 给某一类控件单独设下限（例如小屋悬浮 HUD 的图标按钮按 44px 设计），
 * `except.ignore` 里的控件不参与门禁（例如按文字行高排版的菜单标题）。
 */
export async function expectTouchTargets(page: Page, min = 48, where = '', except?: { selector: string; min: number; ignore?: string }): Promise<void> {
  const measure = () =>
    page.evaluate(({ minArg, exceptArg }) => {
      const out: string[] = [];
      const selector = 'button, [role="button"], [role="tab"], [role="radio"], [role="checkbox"], input:not([type="hidden"]), select, a[href]';
      for (const el of document.querySelectorAll<HTMLElement>(selector)) {
        if (el.closest('svg') || el.closest('[aria-hidden="true"]')) continue;
        if (exceptArg?.ignore && el.closest(exceptArg.ignore)) continue;
        // 勾选框本身很小，但包裹它的整行文字（label）都可以点：这种按 label 的尺寸算；输入框仍按自己算
        const isToggle = el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio');
        const target = isToggle && el.labels?.length ? el.labels[0] : el;
        const rect = target.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0 || getComputedStyle(target).visibility === 'hidden') continue;
        const floor = exceptArg && el.closest(exceptArg.selector) ? exceptArg.min : minArg;
        if (rect.width < floor || rect.height < floor) {
          const label = (target.getAttribute('aria-label') || target.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 20);
          out.push(`${target.tagName.toLowerCase()}.${String(target.className).split(' ').join('.')} ${Math.round(rect.width)}×${Math.round(rect.height)} "${label}"`);
        }
      }
      return out;
    }, { minArg: min, exceptArg: except ?? null });
  // 弹窗刚打开的那一瞬间还在做放大动画，量出来的尺寸偏小：多量几次，等它稳定
  await expect.poll(measure, { message: `${where ? `${where}：` : ''}可点击控件的热区应不小于 ${min}px`, timeout: scaledTimeout('UI_READY', 5000) }).toEqual([]);
}

/**
 * 打开着的弹窗：标题栏（里面有关闭按钮）和底部的操作按钮必须让孩子看得到、点得到——没被挤出屏幕，也没被弹窗的边缘裁掉或别的元素盖住。
 * 内容一长，按钮就容易被挤到看不见的地方。自动点击会自己把按钮滚进屏幕，发现不了这个问题，所以要按位置量。
 */
export async function expectModalsFit(page: Page, where = ''): Promise<void> {
  const measure = () =>
    page.evaluate(() => {
      const problems: string[] = [];
      // 只看最上面一层弹窗（叠在下面的本来就该被盖住）
      const box = [...document.querySelectorAll<HTMLElement>('.modal-backdrop.open .modal-box')].pop();
      if (!box) return problems;
      const name = box.querySelector('.modal-title')?.textContent?.trim() || '弹窗';
      const width = window.innerWidth;
      const height = window.innerHeight;
      const whole = box.getBoundingClientRect();
      if (whole.left < -0.5 || whole.right > width + 0.5 || whole.top < -0.5 || whole.bottom > height + 0.5) {
        problems.push(`「${name}」超出屏幕：上下 ${Math.round(whole.top)}–${Math.round(whole.bottom)}，左右 ${Math.round(whole.left)}–${Math.round(whole.right)}，屏幕 ${width}×${height}`);
      }
      /** 在元素的中心和四个角各取一点：这个点上「看到」的必须是它自己或它里面的东西，说明它没有被裁掉，也没有被盖住 */
      const shown = (el: Element | null, label: string) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        const points: Array<[number, number]> = [
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + 2, r.top + 2],
          [r.right - 2, r.top + 2],
          [r.left + 2, r.bottom - 2],
          [r.right - 2, r.bottom - 2],
        ];
        const blocked = points.filter(([x, y]) => !el.contains(document.elementFromPoint(x, y))).length;
        if (blocked) {
          problems.push(`「${name}」的${label}没有完整显示（5 个采样点里有 ${blocked} 个被挡住或落在屏幕外）：上下 ${Math.round(r.top)}–${Math.round(r.bottom)}，屏幕 ${width}×${height}`);
        }
      };
      shown(box.querySelector('.modal-header'), '标题栏');
      shown(box.querySelector('.modal-actions'), '底部按钮');
      return problems;
    });
  // 弹窗刚打开的那一瞬间还在做放大动画：多量几次，等它稳定
  await expect.poll(measure, { message: `${where ? `${where}：` : ''}弹窗的标题栏和底部按钮应完整地留在屏幕里`, timeout: scaledTimeout('UI_READY', 5000) }).toEqual([]);
}

export async function expectHealthyPage(page: Page): Promise<void> {
  await expectNoRawSvgText(page);
  await expectUniqueIds(page);
  await expectModalsFit(page);
}

/**
 * 等待浏览器真实完成 count 帧 requestAnimationFrame 渲染提交（含可选最短真实观察毫秒数），
 * 用于动画采样、截图前落帧与性能窗口采样等真实帧语义，替代固定 waitForTimeout。
 */
export async function waitAnimationFrames(page: Page, count = 2, minElapsedMs = 0): Promise<void> {
  await page.evaluate(
    ({ frames, minMs }) =>
      new Promise<void>((resolve) => {
        const start = performance.now();
        let remaining = Math.max(1, frames);
        const step = () => {
          remaining -= 1;
          if (remaining <= 0 && performance.now() - start >= minMs) {
            resolve();
            return;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    { frames: count, minMs: minElapsedMs },
  );
}

/**
 * 负向/稳态观察窗口：在真实浏览器帧推进期间重复执行断言 check，
 * 确保在 durationMs（至少 minFrames 帧）内不变量始终成立，捕获瞬时回归而非盲睡。
 */
export async function expectInvariant(
  page: Page,
  check: () => Promise<void> | void,
  opts: { durationMs?: number; minFrames?: number; stepFrames?: number } = {},
): Promise<void> {
  const durationMs = opts.durationMs ?? 250;
  const minFrames = opts.minFrames ?? 3;
  const stepFrames = opts.stepFrames ?? 3;
  const start = Date.now();
  let frames = 0;
  await check();
  while (Date.now() - start < durationMs || frames < minFrames) {
    await waitAnimationFrames(page, stepFrames);
    frames += stepFrames;
    await check();
  }
}
