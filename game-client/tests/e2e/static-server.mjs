// 端到端测试用的静态服务器：模拟真实静态托管。
//   /            → game-client/dist（站点根目录部署）
//   /xiaowang/   → game-client/dist（子路径部署，验证相对路径 base）
//   /lab/        → game-client/dist-lab（60 号动作实验室测试宿主；目录不存在时 404，不影响上面两个）
//   /old/        → 仓库根目录下的旧原型（验证旧存档迁移）
// 用法：node tests/e2e/static-server.mjs <port> [distDir] [repoRoot] [labDir]
//   端口给 0：由系统挑一个空闲端口，启动后在 stdout 的一行里报出来（单测用）。
//   labDir 不传 = distDir 同级的 dist-lab。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

const PORT = Number(process.argv[2] ?? 4173);
const DIST = resolve(process.argv[3] ?? 'dist');
const REPO = resolve(process.argv[4] ?? '..');
const LAB = resolve(process.argv[5] ?? resolve(DIST, '..', 'dist-lab'));
const OLD_FILE = resolve(REPO, 'starlight_princess_dreamhouse.html');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
};

async function serveFile(res, file, status = 200) {
  try {
    const body = await readFile(file);
    res.writeHead(status, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

/** 路径穿越：解析后必须还在 root 之内（分隔符、编码过的 ..、反斜杠都挡在这里） */
function inside(root, rel) {
  const target = resolve(root, '.' + rel);
  return target !== root && !target.startsWith(root + sep) ? null : target;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }
  if (pathname === '/old/' || pathname === '/old/starlight_princess_dreamhouse.html') {
    if (!(await serveFile(res, OLD_FILE))) res.writeHead(404).end('old prototype not found');
    return;
  }
  let rel = pathname;
  let base = '/';
  if (rel === '/xiaowang' || rel.startsWith('/xiaowang/')) {
    rel = rel.slice('/xiaowang'.length) || '/';
    base = '/xiaowang/';
  }
  // 60 号的实验室宿主：<base>lab/ → dist-lab/。目录不存在（没跑 build:lab）就如实 404，首页等其它路径不受影响
  if (rel === '/lab' || rel === '/lab/' || rel.startsWith('/lab/')) {
    if (!existsSync(resolve(LAB, 'index.html'))) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`404 ${base}lab/ (dist-lab is not built)`);
      return;
    }
    if (rel === '/lab') {
      res.writeHead(301, { location: `${base}lab/` }).end();
      return;
    }
    const labRel = rel.slice('/lab'.length);
    const target = inside(LAB, labRel);
    if (!target) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (labRel === '/') {
      if (!(await serveFile(res, resolve(LAB, 'index.html')))) res.writeHead(404).end('lab index.html not found');
      return;
    }
    if (await serveFile(res, target)) return;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`404 ${base}${rel}`);
    return;
  }
  // 不允许路径穿越
  const target = inside(DIST, rel);
  if (!target) {
    res.writeHead(403).end('forbidden');
    return;
  }
  if (rel === '/' || rel === '') {
    // 找不到首页就明确回 404：不能让请求一直挂着（健康检查会等到超时才报错，看不出原因）
    if (!(await serveFile(res, resolve(DIST, 'index.html')))) res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`404 ${base}index.html`);
    return;
  }
  if (await serveFile(res, target)) return;
  // 没有扩展名的路径回退到首页（Hash 路由下刷新任何场景地址都不应 404）
  if (!extname(rel)) {
    if (await serveFile(res, resolve(DIST, 'index.html'))) return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`404 ${base}${rel}`);
});

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  console.log(`static server on http://127.0.0.1:${port}/ and http://127.0.0.1:${port}/xiaowang/ (lab: http://127.0.0.1:${port}/lab/ ${existsSync(resolve(LAB, 'index.html')) ? 'mounted' : 'not built'})`);
});
