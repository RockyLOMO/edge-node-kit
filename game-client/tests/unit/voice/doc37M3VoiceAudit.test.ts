import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DYNAMIC_SPEECH_FRAGMENTS,
  numberToClipIds,
  numberToEnglishWords,
  planAmountSpeech,
  planExchangeSpeech,
  planQueueCallSpeech,
} from '../../../src/core/voice/dynamicSpeech.mjs';
import { ACTION_SPEECH_GROUPS, HOME_FURNITURE_ACTION_MAP } from '../../../src/core/scene/voice/speechGroups.mjs';
import { functionOfFurniture } from '../../../src/core/home/homeObjects';
import { computeTrimmedAudioBounds, NATURAL_BREATH_PAD_SEC } from '../../../src/ui/voice/voice';
import type { FurnitureDef } from '../../../src/core/types';

describe('Doc 37 M3 — 64 家具动作句全量审计、动态语音拼接与 Web Audio 静音裁剪', () => {
  it('全部 68 件家具均有明确动作映射，且核心老家具不再误映射或只读名词', () => {
    const rawItems = JSON.parse(
      readFileSync(resolve(__dirname, '../../../public/content/items.json'), 'utf8'),
    ) as { furniture: FurnitureDef[] };
    expect(rawItems.furniture.length).toBe(68);

    const byId = new Map(rawItems.furniture.map((f) => [f.id, f]));
    expect(functionOfFurniture(byId.get('dresser')!)).toBe('container');
    expect(functionOfFurniture(byId.get('star_tent')!)).toBe('tent');
    expect(functionOfFurniture(byId.get('flower_stand')!)).toBe('flower_stand');
    expect(functionOfFurniture(byId.get('bouquet_rack')!)).toBe('flower_stand');
    expect(functionOfFurniture(byId.get('teaset')!)).toBe('tea');
    expect(functionOfFurniture(byId.get('bookshelf')!)).toBe('bookshelf');
    expect(functionOfFurniture(byId.get('star_curtain')!)).toBe('curtains');
    expect(functionOfFurniture(byId.get('pet_tub')!)).toBe('pet_tub');

    const map = HOME_FURNITURE_ACTION_MAP as Record<string, { kind: string; actions: readonly string[] }>;
    const groups = ACTION_SPEECH_GROUPS as Record<string, { variants: readonly { en: string; zh: string }[] }>;
    for (const def of rawItems.furniture) {
      const entry = map[def.id];
      expect(entry, `missing map for ${def.id}`).toBeDefined();
      for (const act of entry.actions) {
        if (['inspect', 'place', 'pick', 'more', 'remove_wear', 'tell_time', 'replay', 'tea_time', 'view_photo', 'games'].includes(act)) continue;
        expect(groups[act]?.variants.length, `missing speech group ${act} for ${def.id}`).toBeGreaterThanOrEqual(2);
      }
    }

    const roomEditorSrc = readFileSync(resolve(__dirname, '../../../src/activities/home/roomEditor.ts'), 'utf8');
    expect(roomEditorSrc).not.toContain("'pet_eat'");
    expect(roomEditorSrc).not.toContain('game.speakAction(def.en);\n      this.draw();');
  });

  it('动态数字语法覆盖 1/5/21/100/101/999/1000 及单复数与连字符一致', () => {
    expect(numberToEnglishWords(1)).toBe('one');
    expect(numberToEnglishWords(5)).toBe('five');
    expect(numberToEnglishWords(21)).toBe('twenty-one');
    expect(numberToEnglishWords(100)).toBe('one hundred');
    expect(numberToEnglishWords(101)).toBe('one hundred and one');
    expect(numberToEnglishWords(999)).toBe('nine hundred and ninety-nine');
    expect(numberToEnglishWords(1000)).toBe('one thousand');

    expect(numberToClipIds(1)).toEqual(['num-1']);
    expect(numberToClipIds(21)).toEqual(['num-21']);
    expect(numberToClipIds(100)).toEqual(['num-100']);
    expect(numberToClipIds(101)).toEqual(['num-1', 'dyn-hundred', 'fr-and', 'num-1']);
    expect(numberToClipIds(999)).toEqual(['num-9', 'dyn-hundred', 'fr-and', 'num-99']);
    expect(numberToClipIds(1000)).toEqual(['num-1', 'dyn-thousand']);

    const ex = planExchangeSpeech(5, 'coin_1', 1, 'bill_5', 'exchange');
    expect(ex.en).toBe("I'd like to exchange five one-star coins for one five-star banknote.");
    expect(ex.clips).toEqual([
      'dyn-exchange-intro',
      'num-5',
      'dyn-denom-coin-1-pl',
      'dyn-exchange-for',
      'num-1',
      'dyn-denom-bill-5-sg',
    ]);

    const sgInterest = planAmountSpeech('earned_interest', 1);
    expect(sgInterest.en).toBe("You've earned one star coin in interest.");
    const plInterest = planAmountSpeech('interest', 3);
    expect(plInterest.en).toBe('Your interest is three star coins.');

    const call = planQueueCallSpeech(12, 'please');
    expect(call.en).toBe('Number twelve, please.');
    expect(call.clips).toEqual(['dyn-number-intro', 'num-12', 'fr-wish-please-dot']);

    // 资源增长控制：动态短语块总数保持在极小常量级（不发生笛卡尔积）
    expect(DYNAMIC_SPEECH_FRAGMENTS.length).toBeLessThan(45);
  });

  it('Web Audio 静音裁剪移除首尾长静默并精准保留 ~25ms 自然气口', () => {
    const sr = 22050;
    // 构造 1.0 秒音频：前 200ms 静音 + 中间 300ms 有声 + 后 500ms 静音
    const samples = new Float32Array(sr);
    const startVoice = Math.round(0.2 * sr);
    const endVoice = Math.round(0.5 * sr);
    for (let i = startVoice; i < endVoice; i++) {
      samples[i] = Math.sin(i * 0.1) * 0.4;
    }
    const bounds = computeTrimmedAudioBounds(samples, sr);
    expect(bounds.offsetSec).toBeCloseTo(0.2 - NATURAL_BREATH_PAD_SEC, 2);
    expect(bounds.durationSec).toBeCloseTo(0.3 + NATURAL_BREATH_PAD_SEC * 2, 2);
  });
});
