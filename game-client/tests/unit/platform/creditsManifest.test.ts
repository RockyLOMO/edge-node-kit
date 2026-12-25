/**
 * 43 号 H24：素材授权 / 来源的三方互检（CREDITS.md 写着「单元测试会核对」，此前没有这条用例）。
 * 只读：读 `public/assets/CREDITS.md` 与 `public/assets/manifest.json`，不生成、不改任何文件。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface VoiceMeta {
  id: string;
  status: string;
  public?: boolean;
  license?: string;
  source?: string;
}
interface AssetMeta {
  assetId: string;
  type: string;
  voice?: string;
  license?: string;
  source?: string;
  status?: string;
}

const assetsDir = fileURLToPath(new URL('../../../public/assets/', import.meta.url));
const credits = readFileSync(`${assetsDir}CREDITS.md`, 'utf8');
const manifest = JSON.parse(readFileSync(`${assetsDir}manifest.json`, 'utf8')) as { voices: VoiceMeta[]; assets: AssetMeta[] };

/** 某个二级标题下的表格行（去掉表头与分隔行），每行按单元格切开 */
function tableRows(sectionTitle: string): string[][] {
  const start = credits.indexOf(`## ${sectionTitle}`);
  expect(start, `CREDITS.md 缺少「${sectionTitle}」一节`).toBeGreaterThanOrEqual(0);
  const rest = credits.slice(start + 1);
  const end = rest.search(/\n## /);
  const section = end >= 0 ? rest.slice(0, end) : rest;
  return section
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|') && !/^\|\s*-+/.test(line))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

describe('素材授权：清单与 CREDITS.md 一致', () => {
  it('每个素材条目都带授权与来源（15702 条语音 + 393 条内联 SVG 都要有）', () => {
    const missing = manifest.assets.filter((asset) => !asset.license?.trim() || !asset.source?.trim());
    expect(missing.map((asset) => asset.assetId)).toEqual([]);
  });

  it('每套公开声音包在 CREDITS 的语音表里有登记，授权与清单同口径', () => {
    const rows = tableRows('语音').filter((cells) => /^`[a-z0-9-]+`/.test(cells[0] ?? ''));
    const byId = new Map(rows.map((cells) => [cells[0].match(/^`([a-z0-9-]+)`/)?.[1] ?? '', cells]));
    for (const voice of manifest.voices) {
      const row = byId.get(voice.id);
      expect(row, `CREDITS 没有登记声音包 ${voice.id}`).toBeTruthy();
      expect(voice.license?.trim(), `${voice.id} 清单缺授权`).toBeTruthy();
      expect(voice.source?.trim(), `${voice.id} 清单缺来源`).toBeTruthy();
      const cell = row![2] ?? '';
      // 「同上」指上一行；否则 CREDITS 的授权说法必须是清单授权的开头（两边口径一致）
      if (!cell.startsWith('同上')) {
        const phrase = cell.split(/[（，。：]/)[0];
        expect(voice.license!.startsWith(phrase), `${voice.id} 清单授权「${voice.license!.slice(0, 24)}…」与 CREDITS「${phrase}」不一致`).toBe(true);
      }
    }
    // CREDITS 里登记的声音包都是清单里真实存在的
    for (const id of byId.keys()) expect(manifest.voices.some((voice) => voice.id === id), `CREDITS 多登记了 ${id}`).toBe(true);
  });

  it('每段语音都通过 voices.<声音包> 指向清单里的声音包，授权与来源登记在那个声音包上', () => {
    const voices = new Map(manifest.voices.map((voice) => [voice.id, voice]));
    const problems: string[] = [];
    let checked = 0;
    for (const asset of manifest.assets) {
      if (asset.type !== 'audio' || !asset.assetId.startsWith('voice.')) continue;
      checked++;
      // 清单里每段音频的 license 是引用（voices.<声音包>），授权与来源写在 voices[] 那一项上
      if (asset.license !== `voices.${asset.voice ?? ''}`) problems.push(`${asset.assetId}（license 不是 voices.${asset.voice}）`);
      const owner = voices.get(asset.voice ?? '');
      if (!owner) problems.push(`${asset.assetId}（未知声音包）`);
      else if (!owner.license?.trim() || !owner.source?.trim()) problems.push(`${asset.assetId}（声音包缺授权或来源）`);
    }
    expect(checked).toBeGreaterThan(15000);
    expect(problems).toEqual([]);
  });

  it('四个小伙伴叫声：清单里的许可都是 CC0，且 CREDITS 逐条登记了出处与作者', () => {
    const rows = tableRows('音效与背景音乐').filter((cells) => /^`sfx\./.test(cells[0] ?? ''));
    const sfx = manifest.assets.filter((asset) => asset.assetId.startsWith('sfx.'));
    expect(sfx.map((asset) => asset.assetId).sort()).toEqual(['sfx.pet-cat', 'sfx.pet-dog', 'sfx.pet-duck', 'sfx.pet-rabbit']);
    for (const asset of sfx) {
      const row = rows.find((cells) => cells[0] === `\`${asset.assetId}\``);
      expect(row, `CREDITS 没有登记 ${asset.assetId}`).toBeTruthy();
      expect(asset.license).toBe('CC0');
      expect(row![4]).toBe(asset.license);
      expect(row![2], `${asset.assetId} 缺出处`).toBeTruthy();
      expect(row![3], `${asset.assetId} 缺作者`).toBeTruthy();
    }
  });
});
