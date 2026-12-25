/**
 * 端到端测试专用的「声音包快速缓存」。
 *
 * 游戏一打开登录页就开始下载默认声音包（7677 段，约 167 MB），下完之前右下角的下载面板不收起。每条用例的浏览器上下文都是
 * 全新的，所以每建一个角色都要把这 7677 段重新下载一遍。测试机上实测（2026-12-09）：服务端对每个片段都要重新读一次盘，
 * 一秒只能给出四百多段，整套要 17 秒以上；再加浏览器逐段写 Cache Storage、Playwright 逐个响应抓正文，进游戏前的这一步
 * 每个角色 22–26 秒，一轮里合计 400 多秒，是端到端里最大的一块固定开销。
 *
 * 这里让玩法用例不再逐段下载，是 44 号 §0.3 说的「高收益的不可变资源缓存」，每条用例仍然用自己的全新上下文：
 * 1. 测试进程把 dist 里整套声音的文件首尾相接打成一个包（每个 worker 进程、每套声音只打一次，放在本次运行的临时目录里）；
 * 2. 页面启动前把 `caches` 换成一层薄包装，再放一个隐藏的文件框；
 * 3. 游戏第一次来要某套声音的片段时，页面通过绑定告诉测试进程，测试进程把那个包放进文件框——浏览器自己读本地文件，
 *    不走网络、不占端口，Playwright 的 trace 也不会去抓一个 167 MB 的响应正文；
 * 4. 之后这套声音的 `match` 全部从内存里答，返回的是 dist 里真实的音频。
 *
 * 游戏代码不改。它看到的是「声音包已经在缓存里」，和第二次打开游戏的老用户一样；「第一次下载」那一套（进度、重试、失败提示）
 * 在用了快速缓存的用例里不执行，由 23、24、33、34 号用浏览器真实的缓存验证。其余文件（图片、离线外壳）照旧走浏览器自己的缓存。
 *
 * 代价要说清楚：
 * - 用了它的用例里，页面不会逐个请求声音片段。要核对「片段确实走了网络、没有 404」的用例必须关掉它（38 号的 H05–H13）。
 * - 包里的片段只在内存里，跟着页面走：页面刷新后会再读一次包（零点几秒）；断网时读不到。所以「断网后重新打开页面」的用例
 *   必须关掉它（`test.use({ fastVoicePack: false })`，或者 `newIpadContext(browser, options, { fastVoicePack: false })`）。
 * - 包里的片段不是浏览器真正的 Cache Storage。包的版本和 dist 清单对不上时一律不认，交给游戏照常下载，用例不会因此出错，只是变慢。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BrowserContext } from '@playwright/test';
import { readFilesBounded } from '../../../tools/testing/bounded-read.mjs';
import { defaultDist, runRoot } from './start-server.mjs';

type Manifest = { assets: Array<{ type?: string; path?: string | null; voice?: string; status?: string; version: string; hash?: string; gen?: string }> };

/**
 * 一套声音的全部片段打成一个包：4 字节（索引的字节数）+ JSON 索引 + 所有文件的内容首尾相接。
 * 索引里每项是 [路径, 版本, 起点, 字节数]。版本和游戏算缓存键用的一样（src/ui/preload-pack.ts 的 packTasks）。
 * 片段文件分批读：Windows 上一个进程最多同时打开 8192 个文件，主声音已经有八千多段，一次性全部 readFile 会 EMFILE。
 */
async function buildPack(dist: string, voice: string): Promise<Buffer> {
  const manifest = JSON.parse(await readFile(join(dist, 'assets', 'manifest.json'), 'utf8')) as Manifest;
  const assets = manifest.assets.filter((asset) => asset.type === 'audio' && asset.voice === voice && asset.status === 'ready' && asset.path);
  const bodies = await readFilesBounded(assets.map((asset) => join(dist, asset.path!)));
  const files: Array<[string, string, number, number]> = [];
  let offset = 0;
  for (const [index, asset] of assets.entries()) {
    files.push([asset.path!, `${asset.hash ?? ''}${asset.gen ?? ''}${asset.version}`, offset, bodies[index].length]);
    offset += bodies[index].length;
  }
  const index = Buffer.from(JSON.stringify({ voice, files }));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(index.length);
  return Buffer.concat([head, index, ...bodies]);
}

/** 每个声音包的文件：worker 进程里只打一次。文件名带进程号，几个 worker 同时跑也不会写同一个文件 */
const packFiles = new Map<string, Promise<string>>();

export function voicePackFile(voice: string): Promise<string> {
  let pending = packFiles.get(voice);
  if (!pending) {
    pending = (async () => {
      const body = await buildPack(defaultDist, voice);
      // runRoot() 会建好本次运行的目录（带归属）；声音包放在它的 voice-packs 下，整套结束由 globalTeardown 统一删
      const file = join(runRoot(), 'voice-packs', `${voice}.${process.pid}.pack`);
      await mkdir(dirname(file), { recursive: true });
      // 先写临时文件再改名：不会留下写了一半的包
      const partial = `${file}.tmp`;
      await writeFile(partial, body);
      await rename(partial, file);
      return file;
    })();
    packFiles.set(voice, pending);
    // 打包失败（比如 dist 里没有这套声音）不留着，下次再试
    pending.catch(() => packFiles.delete(voice));
  }
  return pending;
}

/** 页面里那个隐藏的文件框 */
const PACK_INPUT = '#__e2e-voice-pack';

/**
 * 页面里先于游戏执行的那一段：只接管地址在 assets/audio/voice/ 下的条目。
 * 测试进程通过绑定 window.__e2eVoicePack(声音 id) 把包放进文件框，返回是否放上了。
 */
const PAGE_SCRIPT = `(() => {
  if (!window.caches || typeof window.__e2eVoicePack !== 'function') return;
  const real = window.caches;
  const INPUT_ID = '__e2e-voice-pack';
  // 隐藏的文件框：等页面解析完再放进 body，不抢在 <head>、<body> 之前改文档
  const addInput = () => {
    if (document.getElementById(INPUT_ID) || !document.body) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.id = INPUT_ID;
    input.hidden = true;
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    document.body.appendChild(input);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addInput, { once: true });
  else addInput();

  const FOLDER = 'assets/audio/voice/';
  const MARK = '/' + FOLDER;
  const urlOf = (key) => (typeof key === 'string' ? key : key.url);
  // 一个缓存键对应的片段：{ url, voice: 哪套声音, path: dist 里的相对路径 }；不是声音片段就返回 null
  const clipOf = (key) => {
    const url = urlOf(key);
    const at = url.indexOf(MARK);
    if (at < 0) return null;
    const rest = url.slice(at + MARK.length).split('?')[0];
    const slash = rest.indexOf('/');
    return slash < 0 ? null : { url, voice: rest.slice(0, slash), path: FOLDER + rest };
  };
  // 取回来的声音包：声音 id → { data: 全部内容, files: 路径 → { version, start, length }, prefix: 页面里这套声音的地址前缀, removed: 被删掉的路径 }
  const packs = new Map();
  const loading = new Map();
  // 包里没有、由游戏自己下载进来的片段：地址 → 响应（状态行、响应头和完整的正文）
  const clips = new Map();
  // 计数，给排查用：取过几次包、读包一共花了多少毫秒，多少次从包里答、多少次从内存里答、多少次没答上
  const stats = { packs: 0, readMs: 0, fromPack: 0, fromMemory: 0, misses: 0 };
  window.__e2eVoicePackStats = stats;
  let turn = Promise.resolve();
  const loadPack = (voice) => {
    let pending = loading.get(voice);
    if (!pending) {
      // 文件框只有一个：一次只取一个包，排着队来
      pending = turn.then(async () => {
        const input = document.getElementById(INPUT_ID);
        if (!input) throw new Error('the voice pack input is not in the page');
        const chosen = new Promise((resolve) => input.addEventListener('change', () => resolve(input.files[0]), { once: true }));
        const started = performance.now();
        if (!(await window.__e2eVoicePack(voice))) throw new Error('voice pack ' + voice + ' is not available');
        const file = await chosen;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const head = new DataView(bytes.buffer).getUint32(0);
        const index = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + head)));
        const pack = { data: bytes.subarray(4 + head), files: new Map(), prefix: '', removed: new Set() };
        for (const [path, version, start, length] of index.files) pack.files.set(path, { version, start, length });
        stats.packs += 1;
        stats.readMs += Math.round(performance.now() - started);
        packs.set(voice, pack);
        return pack;
      });
      turn = pending.catch(() => undefined);
      pending.catch(() => loading.delete(voice));
      loading.set(voice, pending);
    }
    return pending;
  };
  const inPack = async (clip, version) => {
    let pack = packs.get(clip.voice);
    if (!pack) {
      try { pack = await loadPack(clip.voice); } catch { return undefined; }
    }
    const file = pack.files.get(clip.path);
    // 版本对不上（包是按别的内容打的）、或者这一段被删过：不认，交给游戏自己下载
    if (!file || file.version !== version || pack.removed.has(clip.path)) return undefined;
    if (!pack.prefix) pack.prefix = clip.url.slice(0, clip.url.indexOf(MARK));
    return { pack, file };
  };
  const respond = (body, status, statusText, headers) => new Response(body, { status, statusText, headers });
  const wrapped = new WeakMap();
  const wrap = (cache) => {
    let fast = wrapped.get(cache);
    if (!fast) {
      const lookup = async (key) => {
        const clip = clipOf(key);
        if (!clip) return cache.match(key);
        const kept = clips.get(clip.url);
        if (kept) {
          stats.fromMemory += 1;
          return respond(kept.body, kept.status, kept.statusText, kept.headers);
        }
        const found = await inPack(clip, new URL(clip.url).searchParams.get('v') ?? '');
        if (!found) {
          stats.misses += 1;
          return undefined;
        }
        stats.fromPack += 1;
        return respond(found.pack.data.subarray(found.file.start, found.file.start + found.file.length), 200, 'OK', { 'content-type': 'audio/mpeg' });
      };
      // 包里的片段也要能被 keys() 列出来（游戏清理旧缓存时靠它）；还没答过一次的包不知道页面里的地址前缀，列不出来
      const packKeys = () => [...packs.values()].filter((pack) => pack.prefix).flatMap((pack) =>
        [...pack.files].filter(([path]) => !pack.removed.has(path)).map(([path, file]) => pack.prefix + path + '?v=' + encodeURIComponent(file.version)));
      fast = {
        match: async (key, options) => (clipOf(key) ? lookup(key) : cache.match(key, options)),
        matchAll: async (request, options) => {
          const strip = options?.ignoreSearch ? (url) => url.split('?')[0] : (url) => url;
          const wanted = request === undefined ? undefined : strip(urlOf(request));
          const urls = (await fast.keys()).map((entry) => entry.url).filter((url) => wanted === undefined || strip(url) === wanted);
          return Promise.all(urls.map((url) => fast.match(url, options)));
        },
        add: async (key) => fast.put(key, await fetch(key)),
        addAll: async (keys) => { await Promise.all(keys.map((key) => fast.add(key))); },
        put: async (key, response) => {
          const clip = clipOf(key);
          if (!clip) return cache.put(key, response);
          clips.set(clip.url, { status: response.status, statusText: response.statusText, headers: [...response.headers], body: await response.arrayBuffer() });
        },
        delete: async (key) => {
          const clip = clipOf(key);
          let gone = false;
          if (clip) {
            gone = clips.delete(clip.url);
            const pack = packs.get(clip.voice);
            if (pack?.files.has(clip.path) && !pack.removed.has(clip.path)) {
              pack.removed.add(clip.path);
              gone = true;
            }
          }
          return (await cache.delete(key)) || gone;
        },
        keys: async () => {
          const urls = new Set([...(await cache.keys()).map((request) => request.url), ...packKeys(), ...clips.keys()]);
          return [...urls].map((url) => new Request(url));
        },
      };
      wrapped.set(cache, fast);
    }
    return fast;
  };
  Object.defineProperty(window, 'caches', {
    value: {
      open: (name) => real.open(name).then(wrap),
      has: (name) => real.has(name),
      keys: () => real.keys(),
      delete: (name) => real.delete(name),
      match: (...args) => real.match(...args),
    },
    configurable: true,
  });
})();`;

/** 给一个浏览器上下文里的每个页面装上快速缓存。要在打开页面之前调用 */
export async function installFastVoicePack(context: BrowserContext): Promise<void> {
  await context.exposeBinding('__e2eVoicePack', async ({ page }, voice: unknown) => {
    // 路径只认声音的 id（字母、数字、下划线、横线）：别的名字一律当作没有这个包
    if (typeof voice !== 'string' || !/^[\w-]+$/.test(voice)) return false;
    try {
      await page.locator(PACK_INPUT).setInputFiles(await voicePackFile(voice));
      return true;
    } catch {
      return false;
    }
  });
  await context.addInitScript({ content: PAGE_SCRIPT });
}
