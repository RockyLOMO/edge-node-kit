/**
 * 48 号公交语音：busSpeech.ts 里的每个 key 都在语音目录里有登记（town-bus-<key>），每一段片段两套声音都有音频；
 * 动态拼句（下一站 / 到站 / 这一站是 / 几路车 / 卡里还剩几次）按 8 个站和 1–20 逐条核对。
 * 公交不接在线 TTS：这里核对的就是本地语音包。
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createCatalog } from '../../../src/core/voice/voice-catalog.mjs';
import {
  BUS_LINE_KEYS,
  BUS_STOP_KEYS,
  BUS_STOP_ZH,
  busArrivingSpeech,
  busLineHereSpeech,
  busNextStopSpeech,
  busRidesLeftSpeech,
  busSpeechId,
  busSpeechZh,
  busStopSpeech,
  busThisStopSpeech,
} from '../../../src/core/scene/bus_company/busSpeech';
import { BUS_STOP_SEEDS } from '../../../src/core/scene/bus_company/busContracts';
import { PUBLIC, readJson } from '../../helpers';

const raw = {
  items: readJson('content/items.json'),
  skills: readJson('content/skills.json'),
  recipes: readJson('content/recipes.json'),
  npcs: readJson('content/npcs.json'),
  economy: readJson('content/economy.json'),
  scenes: readJson('content/scenes.json'),
  quests: readJson('content/quests.json'),
};
const catalog = createCatalog(raw);

const clipIdsOf = (speechId: string): string[] => {
  const speech = catalog.speech(speechId) as { clips: string[] } | undefined;
  if (!speech) throw new Error(`语音目录里没有 ${speechId}`);
  expect(speech.clips.length, `${speechId} 没有片段`).toBeGreaterThan(0);
  return speech.clips;
};

describe('48 号公交语音：目录、音频与中文提示', () => {
  it('每句固定对白和名词都登记在 town-bus 下，两套声音都有 mp3，中文提示语不为空', () => {
    expect(BUS_LINE_KEYS.length).toBeGreaterThan(50);
    for (const key of BUS_LINE_KEYS) {
      expect(busSpeechZh(key), `${key} 没有中文提示`).not.toBe('');
      for (const clip of clipIdsOf(busSpeechId(key))) {
        for (const voice of ['maisie', 'cori-bright']) {
          expect(existsSync(`${PUBLIC}assets/audio/voice/${voice}/${clip}.mp3`), `${voice} 缺 ${clip}`).toBe(true);
        }
      }
    }
  });

  it('8 个站的站名、下一站、到站、这一站是都有整句，站名和种子数据一致', () => {
    expect(BUS_STOP_SEEDS).toHaveLength(8);
    for (const seed of BUS_STOP_SEEDS) {
      expect(BUS_STOP_KEYS[seed.id]).toBeTruthy();
      expect(busStopSpeech(seed.id).zh).toBe(seed.zh);
      const next = busNextStopSpeech(seed.id);
      expect(catalog.speech(next.speechId)?.text).toBe(`Next stop, ${seed.en}.`);
      expect(next.zh).toBe(`下一站，${seed.zh}。`);
      expect(catalog.speech(busArrivingSpeech(seed.id).speechId)?.text).toBe(`Now arriving at ${seed.en}.`);
      expect(catalog.speech(busThisStopSpeech(seed.id).speechId)?.text).toBe(`This stop is ${seed.en}.`);
      expect(Object.values(BUS_STOP_ZH)).toContain(seed.zh);
    }
  });

  it('两条线路在这里停靠、几路车、卡里剩 1–20 次都是拼出来的整句', () => {
    expect(catalog.speech(busLineHereSpeech('1').speechId)?.text).toBe('The Town Loop stops here.');
    expect(catalog.speech(busLineHereSpeech('2').speechId)?.text).toBe('The Home Loop stops here.');
    expect(catalog.speech(busSpeechId('bus-number-1'))?.text).toBe('Bus number 1.');
    expect(catalog.speech(busRidesLeftSpeech(1).speechId)?.text).toBe('You have one ride left on your card.');
    for (let n = 1; n <= 20; n += 1) {
      const line = busRidesLeftSpeech(n);
      expect(catalog.speech(line.speechId)?.clips.length, `${n} 次`).toBe(2);
      expect(line.zh).toBe(`公交卡里还剩 ${n} 次。`);
    }
    expect(busRidesLeftSpeech(0).speechId).toBe(busSpeechId('card-empty'));
    expect(busRidesLeftSpeech(21).speechId).toBe(busSpeechId('card-lots'));
    expect(busRidesLeftSpeech(100).speechId).toBe(busSpeechId('card-lots'));
  });
});
