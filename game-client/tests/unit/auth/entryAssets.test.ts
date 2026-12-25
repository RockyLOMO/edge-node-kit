/**
 * 51 号 T01 & T09：入口 6 张概念宣传图尺寸/体积/hash/许可与缓存隔离校验。
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ENTRY_SHOWCASE_ITEMS } from '../../../src/core/platform/entryShowcase.mjs';
import { resolveShowcaseItems } from '../../../src/ui/entry/showcaseConfig';
import { keepKeys, packFingerprint, packTasks } from '../../../src/ui/platform/preload-pack';
import { ResourceLoader } from '../../../src/ui/platform/preload';
import { loadContent, PUBLIC } from '../../helpers';

function readWebpDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(buf.subarray(8, 12).toString('ascii')).toBe('WEBP');
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X') {
    const w = 1 + buf.readUIntLE(24, 3);
    const h = 1 + buf.readUIntLE(27, 3);
    return { width: w, height: h };
  }
  if (chunk === 'VP8 ') {
    // lossy VP8 frame header at offset 20 (chunk payload) + 6 bytes
    const start = 20;
    expect(buf[start + 3]).toBe(0x9d);
    expect(buf[start + 4]).toBe(0x01);
    expect(buf[start + 5]).toBe(0x2a);
    const width = buf.readUInt16LE(start + 6) & 0x3fff;
    const height = buf.readUInt16LE(start + 8) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw new Error(`Unsupported WEBP chunk: ${chunk}`);
}

describe('51 号：入口概念宣传图与缓存隔离', () => {
  const content = loadContent();

  it('T01: 6 个概念宣传图条目齐全，尺寸 1200×750、单张 ≤250KiB、合计 ≤1.5MiB、版本与文件内容一致', () => {
    expect(ENTRY_SHOWCASE_ITEMS).toHaveLength(6);
    expect(new Set(ENTRY_SHOWCASE_ITEMS.map((i) => i.id)).size).toBe(6);
    expect(new Set(ENTRY_SHOWCASE_ITEMS.map((i) => i.assetId)).size).toBe(6);
    expect(ENTRY_SHOWCASE_ITEMS.map((i) => i.sort)).toEqual([1, 2, 3, 4, 5, 6]);

    let totalBytes = 0;
    for (const item of ENTRY_SHOWCASE_ITEMS) {
      expect(item.kind).toBe('concept');
      expect(item.enTitle.trim()).toBeTruthy();
      expect(item.zhTitle.trim()).toBeTruthy();
      expect(item.enDescription.trim()).toBeTruthy();
      expect(item.zhDescription.trim()).toBeTruthy();
      expect(item.altEn.trim()).toBeTruthy();
      expect(item.altZh.trim()).toBeTruthy();

      const asset = content.assets.get(item.assetId);
      expect(asset, `manifest 缺少 ${item.assetId}`).toBeDefined();
      expect(asset).toMatchObject({
        type: 'image',
        path: item.path,
        width: 1200,
        height: 750,
        status: 'ready',
        license: 'original',
      });

      const fullPath = `${PUBLIC}${item.path}`;
      const size = statSync(fullPath).size;
      expect(size, `${item.path} 超出 250 KiB`).toBeLessThanOrEqual(250 * 1024);
      totalBytes += size;

      const buf = readFileSync(fullPath);
      expect(readWebpDimensions(buf)).toEqual({ width: 1200, height: 750 });
      const hash12 = createHash('sha256').update(buf).digest('hex').slice(0, 12);
      expect(asset!.version).toBe(hash12);
    }
    expect(totalBytes).toBeLessThanOrEqual(1536 * 1024);
  });

  it('T01: 子路径 /xiaowang/ 与根路径 / 均可正确解析概念图 URL，不硬编码绝对路径', () => {
    const sub = resolveShowcaseItems(content, 'http://127.0.0.1:4179/xiaowang/');
    expect(sub[0].url).toMatch(/^http:\/\/127\.0\.0\.1:4179\/xiaowang\/assets\/entry\/showcase\/01-home\.webp\?v=[a-f0-9]+$/);
    const root = resolveShowcaseItems(content, 'http://127.0.0.1:4179/');
    expect(root[0].url).toMatch(/^http:\/\/127\.0\.0\.1:4179\/assets\/entry\/showcase\/01-home\.webp\?v=[a-f0-9]+$/);
  });

  it('T10: 入口增量代码 gzip ≤ 25 KiB，6 张概念图合计 ≤ 1.5 MiB', () => {
    // 51 号 T10 的增量入口模块清单（52 号加入口语音模块）；Vite 生产构建把入口并进主包，这里按同一批源码做可复现的字节审计
    const entryModules = [
      'src/styles/platform/entry.css',
      'src/core/platform/entryShowcase.mjs',
      'src/ui/entry/showcaseConfig.ts',
      'src/ui/entry/entryBackground.ts',
      'src/ui/entry/entryShell.ts',
      'src/ui/entry/gameShowcase.ts',
      'src/ui/entry/characterPreview.ts',
      'src/ui/entry/entryVoice.ts',
    ];
    const raw = Buffer.concat(entryModules.map((rel) => readFileSync(new URL(`../../../${rel}`, import.meta.url))));
    const gzip = gzipSync(raw, { level: 9 }).length;
    expect(gzip, `入口增量代码 gzip ${gzip} B 超过 25 KiB`).toBeLessThanOrEqual(25 * 1024);
    const totalBytes = ENTRY_SHOWCASE_ITEMS.reduce((sum, item) => sum + statSync(`${PUBLIC}${item.path}`).size, 0);
    expect(totalBytes, `6 张概念宣传图合计 ${totalBytes} B 超过 1.5 MiB`).toBeLessThanOrEqual(1536 * 1024);
  });

  it('T09: packTasks 不包含 6 张入口概念图；更换概念图版本不改变语音包指纹，keepKeys 仍保留合法缓存键', async () => {
    const tasks = packTasks(content, 'maisie');
    expect(tasks.some((t) => t.path.includes('assets/entry/showcase/'))).toBe(false);
    const baseFingerprint = packFingerprint(tasks);

    // 模拟概念图更新版本：语音包任务与指纹完全不变，keepKeys 同步更新为新键
    const mutatedManifest = JSON.parse(JSON.stringify(content.manifest)) as typeof content.manifest;
    const target = mutatedManifest.assets.find((a) => a.assetId === 'entry.showcase.home')!;
    target.version = 'deadbeef9999';
    const { Content } = await import('../../../src/core/content');
    const nextContent = new Content(content.raw, mutatedManifest);
    const nextTasks = packTasks(nextContent, 'maisie');
    expect(packFingerprint(nextTasks)).toBe(baseFingerprint);

    const loader = new ResourceLoader({ base: 'http://127.0.0.1:4179/xiaowang/', cacheStorage: null });
    const kept = keepKeys(nextContent, loader);
    expect(kept.has(loader.keyOf('assets/entry/showcase/01-home.webp', 'deadbeef9999'))).toBe(true);
    expect(kept.has(loader.keyOf('assets/entry/showcase/01-home.webp', 'oldversion'))).toBe(false);
  });
});
