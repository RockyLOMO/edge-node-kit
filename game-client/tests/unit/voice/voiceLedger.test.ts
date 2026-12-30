/**
 * 真实声包、生成账本、素材清单三者的核对（只读：不生成、不改任何文件）：
 * - 账本记着来源提交和生成参数；每条 legacy-baseline 记录都对应语音目录里的一条片段，文本指纹、清单用的哈希、生成参数签名都对得上；
 * - 磁盘上每个 mp3 的字节数和 SHA-256 都和账本一致；
 * - 主声音 maisie 的目录片段全部 ready；可选第二套 cori-bright（GPU 按需补）已入库片段逐条 ready 且账本/磁盘/清单一致，
 *   尚未生成第二套的片段只允许是 missing 且必须有 maisie ready 兜底（voice.ts speechPack 同句回退 maisie，不退设备语音）；cori 只保留最早的 344 段；没有孤儿、过期、损坏、未验证；
 * - maisie 的片段分两代生成参数，都是原来的声音：Edge 时代的原声（2026-12-12 及以前入库）和经 Azure 官方接口重做的；
 * - 清单里的语音条目和账本一致。
 * 这是「历史音频一个字节都没变」的常驻门禁：以后有人改了音频文件、文本或生成参数却没走生成脚本（没记账本），这里会红。
 * 生成、中断、清理这些流程的演练在 voiceRun.test.ts 和 voiceStore.test.ts（临时目录 + 假合成器）。
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { catalogEntries, textHash } from '../../../src/core/voice/voice-catalog.mjs';
import { GAIT_LINES } from '../../../src/core/voice/movement.mjs';
// @ts-expect-error 脚本没有类型声明
import { assessVoice, expectedOf, loadLedger, RECORD } from '../../../scripts/voice-ledger.mjs';
import { SAMPLE_WORD, VOICES, voiceGenerations, voiceParams, voiceSignature } from '../../../scripts/voices.mjs';
import { readJson } from '../../helpers';

/** Edge 时代那一版生成参数的签名：2026-12-20 之前 maisie 经 edge-tts 走微软 Edge 的免费朗读接口 */
const EDGE_ERA = '32465a49';

interface Ledger { schemaVersion: number; voice: string; baseline?: { commit: string; capturedAt: string }; generations: Record<string, unknown>; clips: Record<string, (string | number)[]> }
const ledgerDir = fileURLToPath(new URL('../../../voice-ledger/', import.meta.url));
const voiceRoot = fileURLToPath(new URL('../../../public/assets/audio/voice/', import.meta.url));
function readRaw() {
  return {
    items: readJson('content/items.json'), skills: readJson('content/skills.json'), recipes: readJson('content/recipes.json'), npcs: readJson('content/npcs.json'),
    economy: readJson('content/economy.json'), scenes: readJson('content/scenes.json'), quests: readJson('content/quests.json'),
  };
}
const catalog = catalogEntries(readRaw());
const manifest = readJson('assets/manifest.json');
const ledgers = new Map(VOICES.map((voice) => [voice.id, loadLedger(`${ledgerDir}${voice.id}.json`, `生成账本 voice-ledger/${voice.id}.json`) as Ledger]));
const assessed = new Map(VOICES.map((voice) => [voice.id, assessVoice({ voice, catalog, ledger: ledgers.get(voice.id), voiceRoot, manifestAssets: manifest.assets })]));

describe('生成账本（voice-ledger/）', () => {
  it('每套声音一份，记着来源提交和生成参数的原文', () => {
    for (const voice of VOICES) {
      const ledger = ledgers.get(voice.id)!;
      expect(ledger.schemaVersion, voice.id).toBe(1);
      expect(ledger.voice, voice.id).toBe(voice.id);
      expect(ledger.baseline?.commit, voice.id).toMatch(/^[0-9a-f]{40}$/);
      expect(ledger.baseline?.capturedAt, voice.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(ledger.generations[voiceSignature(voice)], voice.id).toEqual(voiceParams(voice));
      // 认可几代生成参数，账本里就记着几代的原文：maisie 另外有 Edge 时代那一版，其余声音只有当前这一版
      expect(Object.keys(ledger.generations).sort(), voice.id).toEqual([...voiceGenerations(voice)].sort());
    }
    expect(ledgers.get('maisie')!.generations[EDGE_ERA]).toEqual({
      engine: 'edge', tool: 'edge-tts@7.4.2', model: null, voice: 'en-GB-MaisieNeural', rate: '-10%', lengthScale: null, pitch: null,
      encoder: 'trim-v1/22050-mono/64k/-18dB',
    });
  });

  it('maisie 的片段分两代，都是原来的声音：Edge 时代的原声，和经 Azure 官方接口重做的（Edge 免费接口那段时间给的是 Hollie）', () => {
    const maisie = ledgers.get('maisie')!;
    const current = voiceSignature(VOICES[0]);
    expect(current).not.toBe(EDGE_ERA);
    const byGeneration: Record<string, number> = {};
    for (const record of Object.values(maisie.clips)) byGeneration[record[RECORD.generation]] = (byGeneration[record[RECORD.generation]] ?? 0) + 1;
    expect(Object.keys(byGeneration).sort()).toEqual([EDGE_ERA, current].sort());
    // 换接口之前入库的原声占绝大多数；2026-12-16 起入库的那一批（1,709 段）全部重做过
    expect(byGeneration[EDGE_ERA]).toBeGreaterThan(8000);
    expect(byGeneration[current]).toBeGreaterThanOrEqual(1709);
    expect(byGeneration[EDGE_ERA] + byGeneration[current]).toBe(catalog.length);
    // 走路 / 跑步 8 句在 Edge 上做出来时已经是 Hollie：必须是 Azure 那一代
    const byText = new Map(catalog.map((entry) => [entry.text, entry.id]));
    for (const text of [...GAIT_LINES.walk, ...GAIT_LINES.run]) expect(maisie.clips[byText.get(text)!][RECORD.generation], text).toBe(current);
    // 换接口之前入库的草莓没有重做，还是原来那一段音频、原来的签名
    expect(maisie.clips[SAMPLE_WORD][RECORD.generation]).toBe(EDGE_ERA);
  });

  it('每条记录都对应语音目录里的一条片段，文本指纹、清单用的哈希、生成参数签名对得上', () => {
    const byId = new Map(catalog.map((item) => [item.id, item]));
    const perVoice: Record<string, number> = {};
    for (const voice of VOICES) {
      const ledger = ledgers.get(voice.id)!;
      const generations = voiceGenerations(voice);
      let count = 0;
      for (const [clipId, record] of Object.entries(ledger.clips)) {
        const entry = byId.get(clipId);
        expect(entry, `${voice.id}/${clipId} 不在语音目录里`).toBeDefined();
        expect(record, clipId).toHaveLength(7);
        expect(['legacy-baseline', 'generated'], clipId).toContain(record[RECORD.provenance]);
        expect(record[RECORD.textSha], clipId).toBe(expectedOf(entry!).textSha);
        expect(record[RECORD.textFnv], clipId).toBe(textHash(entry!.text));
        expect(generations, `${voice.id}/${clipId} 的生成参数签名不在认可的两代里`).toContain(record[RECORD.generation]);
        expect(record[RECORD.audioSha], clipId).toMatch(/^[0-9a-f]{64}$/);
        expect(Number(record[RECORD.bytes]), clipId).toBeGreaterThan(1500);
        expect(Number(record[RECORD.duration]), clipId).toBeGreaterThanOrEqual(0.25);
        count += 1;
      }
      perVoice[voice.id] = count;
    }
    // maisie 全目录齐全；cori 固定 344；cori-bright 账本条数必须等于 ready 片段数（不留无文件的账本残条）
    const readyCount = (voiceId: string) => [...assessed.get(voiceId)!.states.values()].filter((s) => s === 'ready').length;
    expect(perVoice.maisie).toBe(catalog.length);
    expect(perVoice.cori).toBe(344);
    expect(perVoice['cori-bright']).toBe(readyCount('cori-bright'));
    expect(Object.values(perVoice).reduce((sum, n) => sum + n, 0)).toBe(catalog.length + readyCount('cori-bright') + 344);
  }, 30_000);

  it('主声音 maisie 全目录 ready；可选第二套 cori-bright 已入库段逐条 ready、缺段均有 maisie 录音兜底', () => {
    // 2026-12-06 入库时是 7677 段；43 号起只增不减。主声音守「目录里的每一段都 ready、文件和账本逐个一致」
    expect(catalog.length).toBeGreaterThanOrEqual(7677);
    const maisie = assessed.get('maisie')!;
    expect(maisie.states.size).toBe(catalog.length);
    expect([...maisie.states.values()].every((state) => state === 'ready')).toBe(true);
    expect(maisie.files.size).toBe(catalog.length);
    expect(maisie.orphans).toEqual([]);
    expect(maisie.renamed).toEqual([]);
    expect(maisie.manifestIssues).toEqual([]);

    const coriBright = assessed.get('cori-bright')!;
    const brightTally: Record<string, number> = {};
    for (const [clipId, state] of coriBright.states) {
      brightTally[state] = (brightTally[state] ?? 0) + 1;
      if (state !== 'ready') {
        expect(state, `cori-bright/${clipId} 只能是 ready 或 missing（不允许过期/损坏/未验证）`).toBe('missing');
        expect(maisie.states.get(clipId), `cori-bright 缺 ${clipId} 时 maisie 必须有 ready 兜底录音`).toBe('ready');
      }
    }
    const brightReady = brightTally.ready ?? 0;
    expect((brightTally.ready ?? 0) + (brightTally.missing ?? 0)).toBe(catalog.length);
    expect(coriBright.files.size, 'cori-bright 磁盘 mp3 数必须等于 ready 数（无未入账/坏文件残留）').toBe(brightReady);
    expect(coriBright.orphans).toEqual([]);
    expect(coriBright.renamed).toEqual([]);
    expect(coriBright.manifestIssues).toEqual([]);
  });

  it('旧声音 cori：只保留最早的 344 段，其余是 missing，没有别的状态', () => {
    const result = assessed.get('cori')!;
    const tally: Record<string, number> = {};
    for (const state of result.states.values()) tally[state] = (tally[state] ?? 0) + 1;
    expect(tally).toEqual({ ready: 344, missing: catalog.length - 344 });
    expect(result.orphans).toEqual([]);
    expect(result.manifestIssues).toEqual([]);
    for (const [clipId, state] of result.states) if (state === 'ready') expect(catalog.find((entry) => entry.id === clipId)?.tier, clipId).toBe(1);
  });

  it('素材清单里的语音条目和账本一致：条条是账本核对过的；核对过的也都在清单里', () => {
    const listed = manifest.assets.filter((asset: { type: string; assetId: string }) => asset.type === 'audio' && asset.assetId.startsWith('voice.'));
    const expectedListed = [...assessed.values()].reduce(
      (sum, result) => sum + [...result.states.values()].filter((state) => state === 'ready').length,
      0,
    );
    expect(listed).toHaveLength(expectedListed);
    for (const voice of VOICES) expect(assessed.get(voice.id)!.manifestIssues, voice.id).toEqual([]);
    const sample = listed.find((asset: { assetId: string }) => asset.assetId === `voice.maisie.${SAMPLE_WORD}`);
    // 清单条目上的 gen 抄自账本：换接口之前入库的片段带着 Edge 时代那一版签名，照样 ready、照样进清单
    expect(sample).toMatchObject({ status: 'ready', voice: 'maisie', path: `assets/audio/voice/maisie/${SAMPLE_WORD}.mp3`, hash: textHash('strawberry'), gen: EDGE_ERA });
    expect(manifest.voices.find((voice: { id: string }) => voice.id === 'maisie')).toMatchObject({ gen: voiceSignature(VOICES[0]) });
  }, 30_000);
});
