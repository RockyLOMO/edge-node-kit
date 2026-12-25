/**
 * H-12 遗留修复（53 号 · 54 号大宅之后）：
 * - 创建预览 / 推荐布局预览不再按 54 号前的 10 列过滤初始布局，直接渲染完整初始布局 + 真实五区大宅；
 * - 点击毛巾（bath_towel）与其它内置设施一致，先用完整句介绍毛巾；擦脸动作句进入统一语音目录
 *   （两套语音包都生成对应片段，气泡重听读同一句全句）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildHomeStarterLayout } from '../../../src/core/home/homeStarterLayout';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { loadContent } from '../../helpers';

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');
const content = loadContent();

describe('H-12 · 创建预览与推荐布局预览跟随 54 号五区大宅', () => {
  it('两处预览都不再有 54 号前的 10 列过滤，走大宅完整渲染', () => {
    for (const file of ['src/ui/entry/characterPreview.ts', 'src/activities/home/roomEditor.ts']) {
      expect(source(file), file).not.toMatch(/p\.x\s*>=\s*0\s*&&\s*p\.x\s*<\s*10/);
    }
    const preview = source('src/ui/entry/characterPreview.ts');
    expect(preview).toContain("roomId: 'preview:home'");
    expect(preview).toContain('liveSim: true');
    const editor = source('src/activities/home/roomEditor.ts');
    const previewRecommended = editor.slice(editor.indexOf('private previewRecommended(): void'));
    expect(previewRecommended.slice(0, 1400)).toContain("roomId: 'preview:home'");
    expect(previewRecommended.slice(0, 1400)).toContain('viewW: HOME_WORLD_W');
  });

  it('完整初始布局里的卧室与 10 列外宠物设施都进入大宅预览 SVG', () => {
    const { placed } = buildHomeStarterLayout(content, 'cat', 0);
    // 54 号后初始布局有负列（卧室）与 10 列外（书架 / 宠物设施）；旧过滤会丢掉它们
    expect(placed.some((p) => p.x < 0), '有负列初始家具').toBe(true);
    expect(placed.some((p) => p.x >= 10), '有 10 列外初始家具').toBe(true);
    const svg = renderRoomSVG(
      content,
      {
        roomId: 'preview:home',
        characterId: 'preview',
        themeId: 'strawberry',
        furniture: placed,
        ambience: { time: 'day', weather: 'sunny' },
        petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
        layouts: [],
      },
      { mode: 'play', liveSim: true },
    );
    expect(svg).toContain('is-panoramic-home');
    for (const p of placed) expect(svg, p.instanceId).toContain(`data-id="${p.instanceId}"`);
    expect(svg).toContain('data-home-prop="bath_towel"');
  });
});

describe('H-12 · 可点击毛巾读名词 "Towel"', () => {
  it('语音目录收录 Towel 与 "Wipe my face with a towel!"（两套正式声音都可生成）', () => {
    expect(content.voicePlan('Towel')).toEqual(['ext-obj-towel']);
    expect(content.voicePlan('Wipe my face with a towel!')).toEqual(['ext-act-wipe-face']);
    expect(content.voicePlan('Towel')?.every((id) => content.assets.get(`voice.maisie.${id}`)?.status === 'ready')).toBe(true);
    expect(content.voicePlan('Towel')?.every((id) => content.assets.get(`voice.cori-bright.${id}`)?.status === 'ready')).toBe(true);
    expect(content.voicePlan('Wipe my face with a towel!')?.every((id) => content.assets.get(`voice.maisie.${id}`)?.status === 'ready')).toBe(true);
    expect(content.voicePlan('Wipe my face with a towel!')?.every((id) => content.assets.get(`voice.cori-bright.${id}`)?.status === 'ready')).toBe(true);
  });

  it('毛巾点击句有录音，接触后朗读与气泡、重听一致的动作句', () => {
    const editor = source('src/activities/home/roomEditor.ts');
    const start = editor.indexOf('private executeTowelWipeFace(): void');
    const body = editor.slice(start, editor.indexOf('private executeToiletAction', start));
    expect(content.voicePlan('Look at my towel!')).toEqual(['fr-wish-look-at-my', 'ext-obj-towel']);
    expect(body).toContain("this.game.speakAction('Wipe my face with a towel!')");
    expect(body).not.toContain('this.voiceQueue?.speakNoun(obj.wordEn, obj.wordZh)');
    expect(body).toContain("'Wipe my face with a towel!'");
    expect(body).toContain("'拿毛巾擦擦脸，真清爽！'");
    expect(body).not.toContain("'Wipe my face.'");
  });
});
