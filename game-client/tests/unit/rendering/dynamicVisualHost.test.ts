/**
 * 60 号 §6 浏览器侧的纯 Node 检查（不开浏览器、不构建）：
 * - 静态服务器 static-server.mjs 的 /lab/ 映射：文件能取到、没构建 dist-lab 时 404 且不影响 /、路径穿越被拒、子路径部署照旧；
 * - 正式服务端用的静态根（start-server.mjs staticRootFor）：dist 顶层目录做成链接、文件拷贝、lab → dist-lab，幂等，拆链接不碰目标；
 * - 实验室宿主的 vite 配置：DEV 定成 true、outDir dist-lab、入口 lab/index.html、相对 base；宿主挂的是真实的 mountMotionLab；
 * - game-client/.gitignore 覆盖 dist-lab/；game-build 阶段的最后一步是 game-lab-build；
 * - Playwright 画面通道的纯部分（capture/recording.ts）：截图计划、PNG 签名 + 尺寸核对、连续帧不许第二次截图、
 *   桥的录像 → ClipData、帧时序汇总；
 * - game-client/dist 已存在时：生产包里没有 motionLab / 实验室入口（没有 dist 就跳过，从不因此失败）。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import labConfig from '../../../vite.lab.config.ts';
import { motionLabViewOf } from '../../../src/ui/scene/movement/motionLab';
import { CaptureSinkError } from '../../dynamic-visual/capture/frames.js';
import {
  FrameShotLedger,
  assertPngSize,
  clipDataFromBridgeClip,
  clipIdFor,
  clipTimingSummary,
  planFrameShot,
  slowMotionNote,
} from '../../dynamic-visual/capture/recording.js';
import { defaultLabDist, removeStaticRootLinks, staticRootFor } from '../../e2e/start-server.mjs';
import type { ClipData } from '../../dynamic-visual/core/types.js';

const require = createRequire(import.meta.url);
const gameDir = fileURLToPath(new URL('../../../', import.meta.url));
const repoDir = resolve(gameDir, '..');
const tempRoots: string[] = [];
const children: ChildProcess[] = [];

/** vite.lab.config.ts 里这个测试要读的字段（按结构认，不依赖 vite 的类型） */
interface LabConfig {
  readonly root: string;
  readonly base: string;
  readonly publicDir: unknown;
  readonly define: Record<string, unknown>;
  readonly build: { readonly outDir: string; readonly emptyOutDir?: boolean; readonly rolldownOptions?: { readonly input?: unknown } };
}

afterAll(async () => {
  for (const child of children) {
    child.kill();
    await new Promise<void>((done) => {
      child.once('exit', () => done());
      setTimeout(done, 3000);
    });
  }
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  mkdirSync(resolve(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

/** 头部合法的 PNG（签名 + IHDR）：sink 只认头和宽高 */
function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(49);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.fill(0x22, 33);
  return bytes;
}

function captureError(fn: () => unknown): CaptureSinkError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CaptureSinkError);
    return error as CaptureSinkError;
  }
  throw new Error('expected a CaptureSinkError');
}

// ---------------------------------------------------------------------------
// static-server.mjs 的 /lab/ 映射（真实起一个静态服务器，走 HTTP）
// ---------------------------------------------------------------------------

async function startStaticServer(dist: string, repo: string, lab?: string): Promise<{ origin: string; child: ChildProcess }> {
  const args = ['tests/e2e/static-server.mjs', '0', dist, repo];
  if (lab !== undefined) args.push(lab);
  const child = spawn(process.execPath, args, { cwd: gameDir, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const origin = await new Promise<string>((resolveOrigin, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`static server did not start:\n${out}`)), 15_000);
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      out += d;
    });
    child.stdout!.on('data', (d: string) => {
      out += d;
      const m = /static server on http:\/\/127\.0\.0\.1:(\d+)\//.exec(out);
      if (m) {
        clearTimeout(timer);
        resolveOrigin(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`static server exited with ${code}:\n${out}`));
    });
  });
  return { origin, child };
}

async function get(origin: string, path: string): Promise<{ status: number; body: string; type: string }> {
  const res = await fetch(`${origin}${path}`, { redirect: 'manual' });
  return { status: res.status, body: await res.text(), type: res.headers.get('content-type') ?? '' };
}

/** 不经 URL 规范化的原始请求：把编码过的穿越原样发给服务器 */
function rawGet(origin: string, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const u = new URL(origin);
    const req = httpRequest({ host: u.hostname, port: u.port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        body += d;
      });
      res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function staticTree(root: string): { dist: string; repo: string; lab: string } {
  const dist = join(root, 'dist');
  const repo = join(root, 'repo');
  const lab = join(root, 'dist-lab');
  write(join(dist, 'index.html'), '<html>root index</html>');
  write(join(dist, 'assets', 'app.js'), 'console.log("app")');
  write(join(dist, 'assets', 'manifest.json'), '{"assets":[]}');
  write(join(lab, 'index.html'), '<html>lab index</html>');
  write(join(lab, 'assets', 'lab.js'), 'console.log("lab")');
  write(join(repo, 'package.json'), '{"name":"secret"}');
  return { dist, repo, lab };
}

describe('static-server.mjs：/lab/ → dist-lab（60 号 §6 实验室宿主的静态映射）', () => {
  it('lab 目录在：/lab/ 和 /xiaowang/lab/ 都能取到宿主的文件，根部署和子路径部署照旧', async () => {
    const tree = staticTree(tempDir('xw-lab-static-'));
    const { origin } = await startStaticServer(tree.dist, tree.repo, tree.lab);
    const root = await get(origin, '/');
    expect(root.status).toBe(200);
    expect(root.body).toContain('root index');
    expect(root.type).toContain('text/html');
    const sub = await get(origin, '/xiaowang/');
    expect(sub.status).toBe(200);
    expect(sub.body).toContain('root index');
    expect((await get(origin, '/xiaowang/assets/app.js')).status).toBe(200);
    for (const base of ['/lab/', '/xiaowang/lab/']) {
      const page = await get(origin, `${base}`);
      expect(page.status, base).toBe(200);
      expect(page.body, base).toContain('lab index');
      expect(page.body, base).not.toContain('root index');
      const script = await get(origin, `${base}assets/lab.js`);
      expect(script.status, base).toBe(200);
      expect(script.body).toContain('lab');
      expect(script.type).toContain('text/javascript');
    }
    // 不带斜杠的 /lab 跳到 /lab/（和 /xiaowang 一样），子路径的跳转目标也带子路径
    const redirect = await get(origin, '/xiaowang/lab');
    expect(redirect.status).toBe(301);
    expect((await get(origin, '/lab/nope.js')).status).toBe(404);
  });

  it('lab 目录在：穿越 /lab/ 的路径被拒，拿不到仓库里的文件', async () => {
    const tree = staticTree(tempDir('xw-lab-static-'));
    const { origin } = await startStaticServer(tree.dist, tree.repo, tree.lab);
    for (const path of ['/lab/..%2fpackage.json', '/lab/%2e%2e%5cpackage.json', '/xiaowang/lab/..%2f..%2fpackage.json', '/lab/..%2f..%2frepo%2fpackage.json', '/lab/assets/..%2f..%2findex.html%00']) {
      const res = await rawGet(origin, path);
      expect([403, 400, 404], `${path} 应被拒绝`).toContain(res.status);
      expect(res.body, `${path} 不应带出文件内容`).not.toContain('secret');
    }
    // 原有的 / 穿越保护不变
    expect((await rawGet(origin, '/..%2fpackage.json')).status).toBe(403);
    expect((await rawGet(origin, '/xiaowang/..%2f..%2fpackage.json')).status).toBe(403);
  });

  it('lab 目录不在：/lab/ 回 404（说明没构建），/ 和 /xiaowang/ 不受影响；lab 目录参数不传时默认取 dist 同级的 dist-lab', async () => {
    const tree = staticTree(tempDir('xw-lab-static-'));
    rmSync(tree.lab, { recursive: true });
    const { origin } = await startStaticServer(tree.dist, tree.repo);
    const lab = await get(origin, '/lab/');
    expect(lab.status).toBe(404);
    expect(lab.body).toContain('dist-lab');
    expect((await get(origin, '/xiaowang/lab/index.html')).status).toBe(404);
    expect((await get(origin, '/')).body).toContain('root index');
    expect((await get(origin, '/xiaowang/')).status).toBe(200);
    // 默认 lab 目录 = <dist>/../dist-lab：建回去就能取到
    write(join(tree.lab, 'index.html'), '<html>lab index again</html>');
    const second = await startStaticServer(tree.dist, tree.repo);
    expect((await get(second.origin, '/lab/')).body).toContain('lab index again');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// start-server.mjs：正式服务端用的静态根（dist 的链接 + lab → dist-lab）
// ---------------------------------------------------------------------------

describe('start-server.mjs staticRootFor：把 dist-lab 挂进正式服务端的静态根', () => {
  it('目录做成链接、文件拷贝、lab → dist-lab；透过链接读到的就是 dist 里的内容；幂等', () => {
    const root = tempDir('xw-lab-root-');
    const dist = join(root, 'game-dist');
    const lab = join(root, 'game-dist-lab');
    const run = join(root, 'run');
    write(join(dist, 'index.html'), 'index');
    write(join(dist, 'sw.js'), 'sw');
    write(join(dist, 'assets', 'app.js'), 'app');
    write(join(dist, 'assets', 'audio', 'voice', 'a.mp3'), 'mp3');
    write(join(lab, 'index.html'), 'lab');
    write(join(lab, 'assets', 'lab.js'), 'labjs');
    const staticRoot = staticRootFor(dist, lab, run);
    expect(staticRoot).toBe(join(run, 'static'));
    expect(lstatSync(join(staticRoot, 'assets')).isSymbolicLink(), 'assets 是链接，不拷贝语音').toBe(true);
    expect(lstatSync(join(staticRoot, 'lab')).isSymbolicLink(), 'lab 是链接').toBe(true);
    expect(lstatSync(join(staticRoot, 'index.html')).isSymbolicLink(), 'index.html 是拷贝').toBe(false);
    expect(readFileSync(join(staticRoot, 'index.html'), 'utf8')).toBe('index');
    expect(readFileSync(join(staticRoot, 'sw.js'), 'utf8')).toBe('sw');
    expect(readFileSync(join(staticRoot, 'assets', 'app.js'), 'utf8')).toBe('app');
    expect(readFileSync(join(staticRoot, 'assets', 'audio', 'voice', 'a.mp3'), 'utf8')).toBe('mp3');
    expect(readFileSync(join(staticRoot, 'lab', 'index.html'), 'utf8')).toBe('lab');
    expect(readFileSync(join(staticRoot, 'lab', 'assets', 'lab.js'), 'utf8')).toBe('labjs');
    expect(readdirSync(staticRoot).sort()).toEqual(['assets', 'index.html', 'lab', 'sw.js']);
    // 幂等：再拼一次不抛、不多东西；dist 里的小文件更新了拷贝跟着更新
    write(join(dist, 'index.html'), 'index v2');
    expect(staticRootFor(dist, lab, run)).toBe(staticRoot);
    expect(readFileSync(join(staticRoot, 'index.html'), 'utf8')).toBe('index v2');
    expect(readdirSync(staticRoot).sort()).toEqual(['assets', 'index.html', 'lab', 'sw.js']);
  });

  it('dist-lab 没构建（没有 index.html）：原样返回 dist，运行目录里什么都不建', () => {
    const root = tempDir('xw-lab-root-');
    const dist = join(root, 'game-dist');
    const lab = join(root, 'game-dist-lab');
    const run = join(root, 'run');
    write(join(dist, 'index.html'), 'index');
    mkdirSync(run, { recursive: true });
    expect(staticRootFor(dist, lab, run)).toBe(resolve(dist));
    expect(readdirSync(run)).toEqual([]);
    expect(defaultLabDist).toBe(join(repoDir, 'game-client', 'dist-lab'));
  });

  it('拆链接只删链接本身：removeStaticRootLinks 之后 game-client/dist、game-client/dist-lab 原样在；就算不拆、直接递归删运行目录，目标也不动', () => {
    const root = tempDir('xw-lab-root-');
    const dist = join(root, 'game-dist');
    const lab = join(root, 'game-dist-lab');
    const run = join(root, 'run');
    write(join(dist, 'index.html'), 'index');
    write(join(dist, 'assets', 'app.js'), 'app');
    write(join(lab, 'index.html'), 'lab');
    const staticRoot = staticRootFor(dist, lab, run);
    removeStaticRootLinks(run);
    expect(existsSync(join(staticRoot, 'assets'))).toBe(false);
    expect(existsSync(join(staticRoot, 'lab'))).toBe(false);
    expect(existsSync(join(staticRoot, 'index.html')), '拷贝的小文件留给目录删除').toBe(true);
    expect(readFileSync(join(dist, 'assets', 'app.js'), 'utf8')).toBe('app');
    expect(readFileSync(join(lab, 'index.html'), 'utf8')).toBe('lab');
    // 孤儿扫描那条路：拿着链接直接 rmSync 运行目录，Node 只拆链接
    const run2 = join(root, 'run2');
    staticRootFor(dist, lab, run2);
    rmSync(run2, { recursive: true, force: true });
    expect(existsSync(run2)).toBe(false);
    expect(readFileSync(join(dist, 'assets', 'app.js'), 'utf8')).toBe('app');
    expect(readFileSync(join(lab, 'index.html'), 'utf8')).toBe('lab');
  });
});

// ---------------------------------------------------------------------------
// 实验室宿主：vite 配置、入口、.gitignore、game-build 阶段
// ---------------------------------------------------------------------------

describe('实验室宿主（game-client/tests/e2e/lab + vite.lab.config.ts）', () => {
  it('DEV 定成 true、产物进 dist-lab、入口是 lab/index.html、相对 base、不拷 public', () => {
    const config = labConfig as unknown as LabConfig;
    expect(config.define['import.meta.env.DEV']).toBe('true');
    expect(basename(config.build.outDir)).toBe('dist-lab');
    expect(resolve(config.build.outDir)).toBe(join(gameDir, 'dist-lab'));
    expect(config.build.emptyOutDir, 'outDir 在 root 之外，必须显式清空').toBe(true);
    expect(config.base).toBe('./');
    expect(config.publicDir, 'public/ 里有一万七千段语音，不拷进 lab 包').toBe(false);
    expect(resolve(config.root)).toBe(join(gameDir, 'tests', 'e2e', 'lab'));
    const input = config.build.rolldownOptions?.input;
    expect(typeof input).toBe('string');
    expect(resolve(input as string)).toBe(join(gameDir, 'tests', 'e2e', 'lab', 'index.html'));
    expect(existsSync(input as string)).toBe(true);
  });

  it('宿主挂的是真实的 mountMotionLab，内容按 main.ts 的方式加载；页面用相对路径引入口，带 #app', () => {
    const entry = readFileSync(join(gameDir, 'tests', 'e2e', 'lab', 'entry.ts'), 'utf8');
    expect(entry).toContain("from '../../../src/ui/scene/movement/motionLab'");
    expect(entry).toContain("const initialView = preset ? 'capture' : motionLabViewOf(window.location.search, 'sandbox')");
    expect(entry).toContain('mountMotionLab(app, content, { initialView })');
    expect(entry).toContain("from '../../../src/core/content'");
    expect(entry).toContain('loadContentFromNetwork(');
    expect(entry).toContain("import '../../../src/styles/base.css'");
    expect(entry).toContain("import '../../../src/styles/scenes.css'");
    const html = readFileSync(join(gameDir, 'tests', 'e2e', 'lab', 'index.html'), 'utf8');
    expect(html).toContain('<div id="app"></div>');
    expect(html).toContain('src="./entry.ts"');
    expect(html).not.toMatch(/src="\//);
  });

  it('动作视图允许指定沙盒作为默认值，主入口按 motionLab=1 开启，显式采集优先', () => {
    expect(motionLabViewOf('')).toBe('capture');
    expect(motionLabViewOf('', 'sandbox')).toBe('sandbox');
    expect(motionLabViewOf('?mode=capture', 'sandbox')).toBe('capture');
    expect(motionLabViewOf('?motionLab=1')).toBe('sandbox');
    expect(motionLabViewOf('?motionLab=1&mode=capture')).toBe('capture');
  });

  it('.gitignore 覆盖 dist-lab/（和 dist/ 一样），宿主源码不被忽略', () => {
    const check = (rel: string) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: gameDir }).status;
    expect(check('dist-lab/index.html')).toBe(0);
    expect(check('dist-lab/assets/lab.js')).toBe(0);
    expect(check('dist/index.html')).toBe(0);
    expect(check('tests/e2e/lab/index.html')).toBe(1);
    expect(readFileSync(join(gameDir, '.gitignore'), 'utf8').split(/\r?\n/)).toContain('dist-lab/');
  });

  it('game-build 阶段：第 2 步仍是正式 vite build（额外参数落在它上），最后一步是 game-lab-build；game-lab-build 单独也能跑', () => {
    const { jobCommands } = require('../../../../tools/testing/commands.mjs') as { jobCommands: (root: string, job: string, extras?: string[]) => Array<{ cwd: string; args: string[] }> };
    const steps = jobCommands(repoDir, 'game-build', ['--mode', 'x']);
    expect(steps.map((s) => s.args[0])).toEqual([
      join(gameDir, 'node_modules', 'typescript', 'bin', 'tsc'),
      join(gameDir, 'node_modules', 'vite', 'bin', 'vite.js'),
      join(gameDir, 'scripts', 'build-sw.mjs'),
      join(gameDir, 'node_modules', 'vite', 'bin', 'vite.js'),
    ]);
    expect(steps[1]!.args).toEqual([join(gameDir, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--mode', 'x']);
    expect(steps[2]!.args).toEqual([join(gameDir, 'scripts', 'build-sw.mjs')]);
    expect(steps[3]!.args).toEqual([join(gameDir, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.lab.config.ts']);
    expect(jobCommands(repoDir, 'game-lab-build')).toEqual([steps[3]]);
    const pkg = JSON.parse(readFileSync(join(gameDir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['build:lab']).toBe('node ../tools/testing/command.mjs game-lab-build');
  });
});

// ---------------------------------------------------------------------------
// Playwright 画面通道的纯部分（capture/recording.ts）
// ---------------------------------------------------------------------------

const VIEWPORT = { width: 1180, height: 820 };

describe('截图计划 planFrameShot', () => {
  it('整帧 = 视口 × dpr 的设备像素；没有局部放大', () => {
    const plan = planFrameShot({ frame: 0, continuous: false, dpr: 2, viewport: VIEWPORT });
    expect(plan).toMatchObject({ frame: 0, continuous: false, width: 1180, height: 820, expectedWidth: 2360, expectedHeight: 1640, detail: null });
  });

  it('固定相位帧的局部放大默认对同一提交再截一张（second-screenshot）；裁剪框取整到 CSS 像素；尺寸 = 裁剪 × dpr × 倍率', () => {
    const plan = planFrameShot({ frame: 3, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { rect: { x: 59.6, y: 404.5, width: 246.2, height: 308.1, space: 'css-px' }, scale: 3, label: 'joints' } });
    const d = plan.detail!;
    expect(d.source).toBe('second-screenshot');
    expect(d.label).toBe('joints');
    // 四边各自取整：59.6 → 60、404.5 → 405、305.8 → 306、712.6 → 713（Playwright 的裁剪截图按 CSS 像素取整，实测 81×206.5 出来是 81×206）
    expect(d.rect).toEqual({ x: 60, y: 405, width: 246, height: 308, space: 'css-px' });
    expect(d.shotWidth).toBe(492);
    expect(d.shotHeight).toBe(616);
    expect(d.expectedWidth).toBe(1476);
    expect(d.expectedHeight).toBe(1848);
    expect(d.scale).toBe(3);
  });

  it('连续帧的局部放大只能从同一张图上裁（same-bytes）；要求第二次截图直接拒绝', () => {
    const detail = { rect: { x: 10, y: 10, width: 100, height: 100, space: 'css-px' as const }, scale: 2 as const };
    expect(planFrameShot({ frame: 1, continuous: true, dpr: 2, viewport: VIEWPORT, detail }).detail!.source).toBe('same-bytes');
    expect(planFrameShot({ frame: 1, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { ...detail, source: 'same-bytes' } }).detail!.source).toBe('same-bytes');
    const err = captureError(() => planFrameShot({ frame: 1, continuous: true, dpr: 2, viewport: VIEWPORT, detail: { ...detail, source: 'second-screenshot' } }));
    expect(err.code).toBe('duplicate');
    expect(err.message).toContain('continuous frame');
  });

  it('device-px 的裁剪框按 dpr 换回 CSS px；裁剪框出视口、空间不对、倍率不对、dpr 不对都拒绝', () => {
    const device = planFrameShot({ frame: 0, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { rect: { x: 119, y: 809, width: 493, height: 616, space: 'device-px' }, scale: 2 } });
    expect(device.detail!.rect).toEqual({ x: 60, y: 405, width: 246, height: 308, space: 'css-px' });
    expect(device.detail!.shotWidth).toBe(492);
    expect(device.detail!.shotHeight).toBe(616);
    const rect = { x: 10, y: 10, width: 100, height: 100, space: 'css-px' as const };
    expect(captureError(() => planFrameShot({ frame: 0, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { rect: { ...rect, y: 800 }, scale: 2 } })).code).toBe('out-of-frame');
    expect(captureError(() => planFrameShot({ frame: 0, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { rect: { ...rect, x: -1 }, scale: 2 } })).code).toBe('out-of-frame');
    expect(captureError(() => planFrameShot({ frame: 0, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { rect: { ...rect, space: 'svg' }, scale: 2 } })).code).toBe('out-of-frame');
    expect(captureError(() => planFrameShot({ frame: 0, continuous: false, dpr: 2, viewport: VIEWPORT, detail: { rect, scale: 4 as unknown as 2 } })).code).toBe('size-mismatch');
    expect(captureError(() => planFrameShot({ frame: 0, continuous: false, dpr: 0, viewport: VIEWPORT })).code).toBe('size-mismatch');
    expect(captureError(() => planFrameShot({ frame: -1, continuous: false, dpr: 2, viewport: VIEWPORT })).code).toBe('invalid-id');
  });
});

describe('PNG 签名 + 尺寸核对 assertPngSize', () => {
  it('对得上的通过；宽高不符是 size-mismatch；不是 PNG / 截断是 invalid-png', () => {
    expect(assertPngSize(pngBytes(2360, 1640), 2360, 1640, 'frame 0')).toEqual({ width: 2360, height: 1640 });
    expect(assertPngSize(pngBytes(493, 616), 493, 616, 'detail')).toEqual({ width: 493, height: 616 });
    expect(captureError(() => assertPngSize(pngBytes(1180, 820), 2360, 1640, 'frame 0')).code).toBe('size-mismatch');
    expect(captureError(() => assertPngSize(new Uint8Array([1, 2, 3]), 8, 8, 'x')).code).toBe('invalid-png');
    expect(captureError(() => assertPngSize(pngBytes(8, 8).subarray(0, 20), 8, 8, 'x')).code).toBe('invalid-png');
  });
});

describe('截图账本 FrameShotLedger：同一帧只截一次', () => {
  it('连续帧第二次截图一律拒绝；固定相位帧只有显式 reshoot 才替换', () => {
    const ledger = new FrameShotLedger();
    ledger.claim(0, false);
    expect(() => ledger.claim(0, false)).toThrow(CaptureSinkError);
    ledger.claim(0, false, { reshoot: true });
    ledger.claim(1, true);
    const err = captureError(() => ledger.claim(1, true, { reshoot: true }));
    expect(err.code).toBe('duplicate');
    expect(err.message).toContain('never shot twice');
    expect(() => ledger.claim(1, false, { reshoot: true })).toThrow(CaptureSinkError);
    ledger.claim(2, true);
    ledger.claim(3, false);
  });
});

describe('桥的真实录像 → ClipData', () => {
  const webm = new Uint8Array(64);
  webm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  const frames = [
    { tMs: 19.3, scheduledMs: 0, seq: 0 },
    { tMs: 32.2, scheduledMs: 16.67, seq: 1 },
    { tMs: 48.7, scheduledMs: 33.33, seq: 2 },
  ];

  it('base64 解成字节，容器魔数核对，帧时序保留但不带桥的循环计数 seq（按时刻差估计掉帧才如实）', () => {
    const clip = clipDataFromBridgeClip({ bytesBase64: Buffer.from(webm).toString('base64'), mime: 'video/webm', frames, nominalFps: 60, fps: 56.2, speed: 1, cycles: 3, startedAtMs: 871.5, endedAtMs: 1886.6 });
    expect([...clip.bytes.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
    expect(clip.frames).toEqual([{ tMs: 19.3, scheduledMs: 0 }, { tMs: 32.2, scheduledMs: 16.67 }, { tMs: 48.7, scheduledMs: 33.33 }]);
    expect(clip.nominalFps).toBe(60);
    expect(clip.speed).toBe(1);
    expect(clip.startedAtMs).toBe(871.5);
    expect(clip.endedAtMs).toBe(1886.6);
    const direct = clipDataFromBridgeClip({ bytes: webm, mime: 'video/webm', frames, nominalFps: 60, fps: 56, speed: 1, cycles: 3, startedAtMs: 0, endedAtMs: 1 });
    expect(direct.bytes.byteLength).toBe(64);
  });

  it('没字节、容器和声明不符都拒绝', () => {
    expect(captureError(() => clipDataFromBridgeClip({ bytesBase64: '', mime: 'video/webm', frames, nominalFps: 60, fps: 1, speed: 1, cycles: 1, startedAtMs: 0, endedAtMs: 1 })).code).toBe('invalid-clip');
    expect(captureError(() => clipDataFromBridgeClip({ bytesBase64: Buffer.from(webm).toString('base64'), mime: 'video/mp4', frames, nominalFps: 60, fps: 1, speed: 1, cycles: 1, startedAtMs: 0, endedAtMs: 1 })).code).toBe('invalid-clip');
    expect(captureError(() => clipDataFromBridgeClip({ bytesBase64: Buffer.from('<html>502</html>').toString('base64'), mime: 'video/webm', frames, nominalFps: 60, fps: 1, speed: 1, cycles: 1, startedAtMs: 0, endedAtMs: 1 })).code).toBe('invalid-clip');
  });
});

describe('帧时序汇总 clipTimingSummary：掉帧 / 重复 / 迟到按真实到达时刻算', () => {
  it('一段 60fps 标称、中间掉了 3 帧、有 1 个重复帧的录像', () => {
    const interval = 1000 / 60;
    const clip: ClipData = {
      bytes: webmBytes(),
      mime: 'video/webm',
      nominalFps: 60,
      speed: 1,
      startedAtMs: 0,
      endedAtMs: 200,
      frames: [
        { tMs: 16, scheduledMs: 0 },
        { tMs: 33, scheduledMs: interval },
        { tMs: 50, scheduledMs: 2 * interval },
        { tMs: 133, scheduledMs: 3 * interval },
        { tMs: 133, scheduledMs: 4 * interval },
        { tMs: 150, scheduledMs: 5 * interval },
      ],
    };
    const t = clipTimingSummary(clip);
    expect(t.frames).toBe(6);
    expect(t.nominalFps).toBe(60);
    expect(t.measuredFps).toBe(30);
    expect(t.arrivalFps).toBe(37.31);
    // 第 4 帧比上一帧晚了 83ms ≈ 5 个帧间隔 → 丢了 4 帧（按真实到达间隔估，不看计划时刻）
    expect(t.droppedFrames).toBe(4);
    expect(t.duplicateFrames).toBe(1);
    // 迟到以首帧到达（16ms）为基准：后三帧各晚了 67 / 50 / 67ms，超过半个帧间隔
    expect(t.lateFrames).toBe(3);
    expect(t.maxLateMs).toBe(67);
    expect(t.p95LateMs).toBe(65.37);
    expect(t.interval).toEqual({ min: 17, p50: 17, max: 83 });
    expect(t.durationMs).toBe(200);
  });
});

function webmBytes(): Uint8Array {
  const bytes = new Uint8Array(8);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  return bytes;
}

describe('录像 id 和慢放来源', () => {
  it('clipIdFor 只产出安全路径段；慢放来源写明是第二段真实录像', () => {
    expect(clipIdFor('walk')).toBe('walk');
    expect(clipIdFor('walk fast')).toBe('walk-fast');
    expect(clipIdFor('  hold_hand ')).toBe('hold_hand');
    expect(captureError(() => clipIdFor('---')).code).toBe('invalid-id');
    expect(slowMotionNote(0.25, 'second-recording')).toContain('second real recording');
    expect(slowMotionNote(0.25, 'same-recording')).toContain('same 1x real recording');
  });
});

// ---------------------------------------------------------------------------
// 生产包里没有实验室（有 game-client/dist 才查；没有就跳过，从不因此失败）
// ---------------------------------------------------------------------------

const distDir = join(gameDir, 'dist');
const distExists = existsSync(join(distDir, 'index.html'));

function jsFiles(dir: string, prefix = '', out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== 'audio') jsFiles(join(dir, entry.name), rel, out);
    } else if (/\.(?:js|mjs)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

describe.skipIf(!distExists)('生产包 game-client/dist（存在时；没有 dist 的机器上不跑） @opt-in', () => {
  it('没有任何一段脚本含 mountMotionLab / motionLab，首页不引用实验室', () => {
    const files = jsFiles(distDir);
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const rel of files) {
      const text = readFileSync(join(distDir, rel), 'utf8');
      if (text.includes('mountMotionLab') || text.includes('motionLab')) offenders.push(rel);
    }
    expect(offenders, '生产包里出现了动作实验室').toEqual([]);
    const index = readFileSync(join(distDir, 'index.html'), 'utf8');
    // aria-label 这类正常单词里有 lab，所以只查路径引用：首页不应指向 /lab/ 或 dist-lab
    expect(index).not.toMatch(/["'](?:\.\/|\/)?lab\//);
    expect(index).not.toContain('dist-lab');
    expect(index).not.toContain('motionLab');
  });
});
