/**
 * 66 号语音与文本一致性永久回归：
 * - 超市每个设施 `en` 经 `plan(en)` 播出来的物理片段文本拼起来必须就是 `en` 本身（禁止用半截词冒充整名）；
 * - 不存在的男女分卫/禁推车假拼句 sequence 不得挂羊头卖狗肉（如文字写 Men's Room 却播 "Boy. Room left"）；
 * - 展板气泡文字与实际朗读整句一致（声画同步），员工禁推车与错性别提示直接 `speakPrompt(messageEn)` 播同一句话（无整句录音时走官方 TTS 兜底）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createCatalog, normalizeText } from '../../../src/core/voice/voice-catalog.mjs';
import { MARKET_STATIONS } from '../../../src/core/scene/supermarket/marketCatalog';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../public/${rel}`, import.meta.url)), 'utf8'));

const sourceOf = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');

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

describe('66 号语音朗读内容与界面文字逐词一致', () => {
  it('全部超市设施 en 的规划片段朗读文本与 en 完全一致（男女分卫设施名也不例外）', () => {
    expect(MARKET_STATIONS.length).toBe(36);
    for (const st of MARKET_STATIONS) {
      const ids = catalog.plan(st.en) as string[] | null;
      expect(ids, `${st.id} (${st.en}) 应有语音计划`).toBeTruthy();
      const spoken = ids!.map((id) => (catalog.byId.get(id) as { text: string }).text).join(' ');
      expect(normalizeText(spoken), `${st.id} 播的是「${spoken}」，标签是「${st.en}」`).toBe(normalizeText(st.en));
    }
  });

  it('男女分卫提示、员工禁推车、展板推荐不得再用名不副实的 sequence / 半截片段规则', () => {
    // 已正式录音的 3 条门禁逻辑语音必须指向「唯一一条文本逐字相同的整句片段」，绝不允许是拼接多片段的 sequence
    const byId = new Map(catalog.entries.map((e: { id: string; text: string }) => [e.id, e]));
    const recordedSpeechTexts: Record<string, string> = {
      'shop-gates-restroom-men-only': "This is the Men's Room. Girls please use the Women's Room on the right!",
      'shop-gates-restroom-women-only': "This is the Women's Room. Boys please use the Men's Room on the left!",
      'shop-gates-employee-no-cart': "Staff on shift don't push shopping carts! Finish your shift first.",
    };
    for (const [sid, text] of Object.entries(recordedSpeechTexts)) {
      const s = catalog.speech(sid);
      expect(s, `${sid} 应有已登记的整句语音`).toBeTruthy();
      expect(s!.text).toBe(text);
      expect(s!.clips, `${sid} 必须只指向一条整句录音而非拼接 sequence`).toHaveLength(1);
      expect((byId.get(s!.clips[0]) as { text: string } | undefined)?.text).toBe(text);
    }
    // 展板误拼 id 仍严禁存在于目录
    expect(catalog.speech('shop-stations-promo-specials'), 'shop-stations-promo-specials 不应存在').toBeUndefined();
    const planner = sourceOf('src/core/voice/planner.mjs');
    expect(planner).not.toContain("men'?s|women'?s");
    // 展板整句本身是真实存在的完整录音片段
    expect(catalog.plan('Everything looks so fresh today.')).toEqual(['everything-looks-so-fresh-today']);
  });

  it('supermarket.ts 气泡文字与实际调用朗读的文本同源', () => {
    const src = sourceOf('src/scenes/supermarket/supermarket.ts');
    expect(src).not.toContain('Fresh apples and milk today!');
    expect(src).not.toContain('shop-gates-restroom-men-only');
    expect(src).not.toContain('shop-gates-restroom-women-only');
    expect(src).not.toContain('shop-gates-employee-no-cart');
    expect(src).not.toContain('shop-stations-promo-specials');

    const promoBlock = src.match(/if \(stationId === 'promo_board'\) \{[\s\S]*?\n        \}/)?.[0] ?? '';
    expect(promoBlock).toContain("game.speakPrompt('Everything looks so fresh today.')");
    expect(promoBlock).toContain("'Everything looks so fresh today.'");

    const cartRuleBlock = src.match(/function reportCartRuleDenied\([^)]*\): void \{[\s\S]*?\n  \}/)?.[0] ?? '';
    expect(cartRuleBlock).toContain('game.speakPrompt(messageEn)');

    const halfBlock = src.match(/const restroomHalfAllowed = [\s\S]*?\n  \};/)?.[0] ?? '';
    expect(halfBlock).toContain('game.speakPrompt(text.messageEn)');

    // 补货车资格提示同样只播气泡这一句（已录整句 mp3 时播整句录音），不得错播门禁 RETURN_TROLLEY 的片段
    const trolleyRuleBlock = src.match(/const trolleyRule = canPlayerUseRestockTrolley[\s\S]*?return true;/)?.[0] ?? '';
    expect(trolleyRuleBlock).toContain("trolleyRule.messageEn");
    expect(trolleyRuleBlock).toContain('game.speakPrompt(trolleyRule.messageEn)');
    expect(trolleyRuleBlock).not.toContain("speakActionSpeech('shop-gates-return-trolley')");

    // 4 句规则提示已按用户规则登记进语音目录并合成入库（maisie Azure API、cori-bright 本地 GPU）：
    // plan(text) 命中真实录音片段，且拼出的文本逐字等于气泡英文；两套声音对应 mp3 都在磁盘上存在。
    const recordedRules = [
      'Only a Stock Clerk uses the restock trolley. Pick Stock Clerk at Leo first!',
      "Staff on shift don't push shopping carts! Finish your shift first.",
      "This is the Men's Room. Girls please use the Women's Room on the right!",
      "This is the Women's Room. Boys please use the Men's Room on the left!",
    ];
    const byId = new Map(catalog.entries.map((e: { id: string; text: string }) => [e.id, e]));
    for (const text of recordedRules) {
      const ids = catalog.plan(text) as string[] | null;
      expect(ids, `${text} 应有整句录音计划`).not.toBeNull();
      const joined = (ids ?? []).map((id) => (byId.get(id) as { text: string } | undefined)?.text ?? '').join(' ');
      expect(normalizeText(joined), `${text} 播放片段文本必须与气泡逐字一致`).toBe(normalizeText(text));
      for (const id of ids ?? []) {
        for (const voice of ['maisie', 'cori-bright']) {
          expect(existsSync(fileURLToPath(new URL(`../../../public/assets/audio/voice/${voice}/${id}.mp3`, import.meta.url))), `${voice}/${id}.mp3 必须存在`).toBe(true);
        }
      }
    }
    expect(catalog.plan("I'll park my cart here for a moment.")).not.toBeNull();
  });
});
