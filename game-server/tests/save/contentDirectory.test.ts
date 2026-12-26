/**
 * 服务端内容目录解析回归：
 * 线上发布包只有 game-client/dist/content（无 public/content），且 cwd 为 <release>/game-server；
 * 切场景 transition 与权威经济价格表都必须能从 dist/content 加载，而不是只认仓库 public/content。
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  gameContent,
  loadGameContentFrom,
  resolveContentDirectory,
} from '../../src/save/progress/content.ts';
import { loadAuthoritativeCatalog } from '../../src/economy/economy.ts';

const CONTENT_JSONS = ['items', 'skills', 'recipes', 'npcs', 'economy', 'scenes', 'quests'] as const;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xw-content-dir-'));
  tempDirs.push(dir);
  return dir;
}

function copyContentDir(targetDir: string, omit?: string): void {
  const sourceDir = resolveContentDirectory();
  mkdirSync(targetDir, { recursive: true });
  for (const name of CONTENT_JSONS) {
    if (name === omit) continue;
    cpSync(join(sourceDir, `${name}.json`), join(targetDir, `${name}.json`));
  }
}

describe('服务端只读内容目录解析（兼容源码 public 与发布包 dist/content）', () => {
  it('仓库源码布局：public/content 优先于 dist/content，且 gameContent() 缓存不变', () => {
    const root = makeTempRoot();
    const serverRoot = join(root, 'game-server');
    mkdirSync(serverRoot, { recursive: true });
    copyContentDir(join(root, 'game-client/public/content'));

    const opts = { serverRoot, cwd: serverRoot, env: {} as NodeJS.ProcessEnv };
    expect(resolveContentDirectory(opts)).toBe(resolve(root, 'game-client/public/content'));

    // 仓库默认解析与 gameContent() 正常工作且缓存同引用
    expect(gameContent().items.size).toBeGreaterThan(0);
    expect(gameContent()).toBe(gameContent());
  });

  it('线上发布包布局（无 public，仅 game-client/dist/content，cwd=<release>/game-server）：transition 与价格表都能加载', () => {
    const release = makeTempRoot();
    const serverRoot = join(release, 'game-server');
    const cwd = serverRoot;
    mkdirSync(serverRoot, { recursive: true });
    const distContent = join(release, 'game-client/dist/content');
    copyContentDir(distContent);

    const opts = { serverRoot, cwd, env: {} as NodeJS.ProcessEnv };
    expect(resolveContentDirectory(opts)).toBe(resolve(distContent));

    // 切场景 gameContent 同源加载
    const content = loadGameContentFrom(resolveContentDirectory(opts));
    expect(content.items.size).toBeGreaterThan(100);
    expect(content.scenes.length).toBeGreaterThan(0);
    expect(content.npcs.size).toBeGreaterThan(0);
    expect(content.economy).toBeTypeOf('object');

    // 权威经济价格表不再为空（线上此前静默为空导致购物/主题/家具全部报未知商品、穿搭目录校验被跳过）
    const catalog = loadAuthoritativeCatalog(opts);
    expect(catalog.items.size).toBeGreaterThan(100);
    expect(catalog.itemGrants.size).toBeGreaterThan(100);
    expect(catalog.themes.size).toBeGreaterThan(0);
    expect(catalog.furniture.size).toBeGreaterThan(0);

    const rawItems = JSON.parse(readFileSync(join(distContent, 'items.json'), 'utf8')) as {
      items: Array<{ id: string; price?: number }>;
    };
    const paid = rawItems.items.find((it) => Number(it.price) > 0)!;
    expect(catalog.items.get(paid.id)).toBe(paid.price);
  });

  it('显式 STATIC_DIR 优先其 content/；STATIC_DIR=0 或目录不完整时安全回落', () => {
    const root = makeTempRoot();
    const serverRoot = join(root, 'game-server');
    mkdirSync(serverRoot, { recursive: true });
    const distContent = join(root, 'game-client/dist/content');
    copyContentDir(distContent);

    const customStatic = join(root, 'custom-static');
    copyContentDir(join(customStatic, 'content'));

    // 绝对 STATIC_DIR
    expect(resolveContentDirectory({ serverRoot, cwd: serverRoot, env: { STATIC_DIR: customStatic } })).toBe(resolve(customStatic, 'content'));
    // 相对 STATIC_DIR（相对 cwd 解析，与 config.ts 一致）
    mkdirSync(join(root, 'rel-static'), { recursive: true });
    const relStaticDir = relative(serverRoot, join(root, 'rel-static'));
    copyContentDir(join(root, 'rel-static/content'));
    expect(resolveContentDirectory({ serverRoot, cwd: serverRoot, env: { STATIC_DIR: relStaticDir } })).toBe(resolve(root, 'rel-static/content'));

    // STATIC_DIR 目录不完整 → 跳过回落 dist/content
    expect(resolveContentDirectory({ serverRoot, cwd: serverRoot, env: { STATIC_DIR: join(root, 'incomplete-static') } })).toBe(resolve(distContent));

    // STATIC_DIR = '0'（关闭静态托管）不影响服务端内容加载
    expect(resolveContentDirectory({ serverRoot, cwd: serverRoot, env: { STATIC_DIR: '0' } })).toBe(resolve(distContent));
  });

  it('cwd 兜底：从发布根目录启动（cwd=<release>）或服务目录启动都能命中 dist/content', () => {
    const release = makeTempRoot();
    const distContent = join(release, 'game-client/dist/content');
    copyContentDir(distContent);

    const fromReleaseRoot = { serverRoot: join(release, 'empty-server'), cwd: release, env: {} as NodeJS.ProcessEnv };
    expect(resolveContentDirectory(fromReleaseRoot)).toBe(resolve(distContent));

    const fromServerCwd = { serverRoot: join(release, 'empty-server'), cwd: join(release, 'game-server'), env: {} as NodeJS.ProcessEnv };
    expect(resolveContentDirectory(fromServerCwd)).toBe(resolve(distContent));
  });

  it('全部候选都缺少必需 JSON 时明确报错并列出候选路径，不返回假目录', () => {
    const root = makeTempRoot();
    const serverRoot = join(root, 'game-server');
    const cwd = serverRoot;
    mkdirSync(serverRoot, { recursive: true });
    copyContentDir(join(root, 'game-client/dist/content'), 'quests'); // 缺 quests.json 不完整

    const opts = { serverRoot, cwd, env: {} as NodeJS.ProcessEnv };
    expect(() => resolveContentDirectory(opts)).toThrow(/无法定位游戏内容目录/);
  });
});
