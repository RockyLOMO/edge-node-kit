// 构建后生成 dist/sw.js（离线外壳）：把 app shell 写进预缓存清单——index.html、全部 JS / CSS 分包（含动态 import 的）、
// 内容 JSON 和素材清单。语音片段不在这里预缓存：它们由页面里的资源加载器按当前角色选中的声音包下载到 dreamtown-assets-v1。
// 用法：node scripts/build-sw.mjs   （npm run build 会接着做这一步；npm run build:public 在处理完产物之后也会做）
// 版本号是全部外壳文件内容的哈希：任何一个文件变了就是一个新版本，新版本整套装好之后才接管。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
if (!existsSync(join(dist, 'index.html'))) {
  console.error('找不到 dist/index.html：先运行 vite build。');
  process.exit(1);
}

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
const isShell = (file) => {
  const rel = relative(dist, file).split(sep).join('/');
  if (rel.startsWith('assets/gm-')) return false;
  return rel === 'index.html' || /^assets\/[^/]+\.(js|css)$/.test(rel) || /^content\/[^/]+\.json$/.test(rel) || rel === 'assets/manifest.json';
};
const files = walk(dist).filter(isShell).map((file) => relative(dist, file).split(sep).join('/')).sort();
const manifestPath = join(dist, 'assets/manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const audioDigest = createHash('sha256');
for (const asset of manifest.assets.filter(({ type, path }) => type === 'audio' && path).sort((a, b) => a.path.localeCompare(b.path))) {
  const bytes = readFileSync(join(dist, asset.path));
  asset.version = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  audioDigest.update(asset.path).update(asset.version);
}
writeFileSync(manifestPath, JSON.stringify(manifest) + '\n', 'utf8');
const appDigest = createHash('sha256');
const { assets, voices, ...shellManifest } = manifest;
appDigest.update(JSON.stringify({ ...shellManifest, assets: assets.filter(({ type }) => type !== 'audio') }));
for (const file of files) if (file !== 'assets/manifest.json') appDigest.update(file).update(readFileSync(join(dist, file)));
const appVersion = appDigest.digest('hex').slice(0, 12);
const audioVersion = audioDigest.digest('hex').slice(0, 12);
const version = createHash('sha256').update(appVersion).update(audioVersion).update(JSON.stringify(manifest)).digest('hex').slice(0, 12);
writeFileSync(join(dist, 'versions.json'), JSON.stringify({ appVersion, audioVersion }) + '\n', 'utf8');

const source = `/* 梦幻小镇的离线外壳（由 scripts/build-sw.mjs 生成，版本 ${version}）。
 * app shell 预缓存 + 版本化静态资源缓存优先；账号、会话、存档接口（/api/）永远走网络，不缓存。
 * 更新：新版本整套装好之后进入等待；页面一发现就盖上遮罩层，倒计时 3 秒后让它接管并重新加载。 */
const VERSION = ${JSON.stringify(version)};
const SHELL = 'dreamtown-shell-' + VERSION;
/* 页面里的资源加载器（src/ui/platform/preload.ts）下载语音片段用的缓存名 */
const ASSETS = 'dreamtown-assets-v1';
const PRECACHE = ${JSON.stringify(['./', ...files.map((file) => `./${file}`)])};

self.addEventListener('install', (event) => {
  // 不 skipWaiting：正在游玩的页面继续用旧版本（旧版本的分包还在旧缓存里），新版本等页面切换时才接管
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(PRECACHE)));
});

// 页面的「有新版本」遮罩层倒计时结束时发来：这时才让新版本立刻接管，然后页面重新加载
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // 保留当前和上一个版本：被新 SW 接管、但还没刷新的旧页面可能还在请求旧版本的分包
    const keys = (await caches.keys()).filter((key) => key.startsWith('dreamtown-shell-')).sort();
    const stale = keys.filter((key) => key !== SHELL).slice(0, Math.max(0, keys.length - 2));
    await Promise.all(stale.map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 根作用域的游戏 worker 也可能控制同站子路径的首次访问。
  if (/^\\/(?:[^/]+\\/)?gm(?:\\/|$)/.test(url.pathname) || url.pathname.includes('/assets/gm-')) return;
  // 同域部署的 TestHub 看板有自己的服务端与登录凭据：导航和子资源都直接交给网络，绝不回退成游戏外壳。
  if (/^\\/testhub(?:\\/|$)/.test(url.pathname)) return;
  // GM 专属 Motion Lab（/lab/ 与子路径下的 lab/）：由服务端按 GM 角色鉴权，导航与分包一律直连网络，绝不回退游戏外壳。
  if (/^\\/(?:[^/]+\\/)?lab(?:\\/|$)/.test(url.pathname)) return;
  if (url.pathname.includes('/api/') || /\\/(?:release|versions)\\.json$/.test(url.pathname)) return;
  if (url.pathname.includes('/assets/audio/') && request.cache === 'reload') return;
  if (request.mode === 'navigate') {
    // 任何页面地址（刷新、深链）都回到完整的 app shell
    event.respondWith((async () => (await caches.open(SHELL)).match('./index.html') ?? fetch(request))());
    return;
  }
  event.respondWith(cacheFirst(request));
});

/** 先找当前版本，再找上一个版本（旧页面被新 SW 接管后请求的旧分包），再找资源加载器存的音频 */
async function cacheFirst(request) {
  const shell = await caches.open(SHELL);
  const others = (await caches.keys()).filter((key) => key.startsWith('dreamtown-shell-') && key !== SHELL);
  let hit = await shell.match(request, { ignoreSearch: true });
  for (const name of others) {
    if (hit) break;
    hit = await (await caches.open(name)).match(request, { ignoreSearch: true });
  }
  if (!hit) {
    hit = await caches.open(ASSETS).then((cache) => cache.match(request)).catch(() => undefined);
  }
  if (!hit) return fetch(request);
  const range = request.headers.get('range');
  if (!range) return hit;
  // 音频播放会带 Range：按范围从缓存里切一段返回
  const buffer = await hit.arrayBuffer();
  const total = buffer.byteLength;
  const match = /^bytes=(\\d*)-(\\d*)$/.exec(range.trim());
  if (!match) return hit;
  const suffix = match[1] === '';
  const start = suffix ? Math.max(0, total - Number(match[2])) : Number(match[1]);
  const end = !suffix && match[2] !== '' ? Math.min(Number(match[2]), total - 1) : total - 1;
  if (start > end || start >= total) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
  }
  const chunk = buffer.slice(start, end + 1);
  return new Response(chunk, {
    status: 206,
    headers: {
      'Content-Type': hit.headers.get('Content-Type') ?? 'application/octet-stream',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(chunk.byteLength),
    },
  });
}
`;

writeFileSync(join(dist, 'sw.js'), source, 'utf8');
console.log(`sw.js：版本 ${version}，预缓存 ${files.length + 1} 个外壳文件`);
