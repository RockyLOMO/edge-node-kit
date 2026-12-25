import spokenPhrases from '../../../src/core/voice/spoken-phrases.mjs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { checkManifest, validateContent } from '../../../src/core/content';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { isSafeSvg } from '../../../src/core/save/sanitize';
import { createCatalog, textHash } from '../../../src/core/voice/voice-catalog.mjs';
import { artSvg } from '../../../src/renderers/registry';
import { ICON_KEYS } from '../../../src/renderers/icons';
import { packTasks } from '../../../src/ui/platform/preload-pack';
import { VOICES, voiceGenerations } from '../../../scripts/voices.mjs';
import { fileExistsCaseSensitive, loadContent, PUBLIC, readJson } from '../../helpers';

const content = loadContent();
const VOICE_PENDING = /pending|待定|TODO/i;

describe('静态内容与素材清单', () => {
  it('7 个内容文件 + 清单通过结构与引用校验', () => {
    expect(validateContent(content.raw)).toEqual([]);
    expect(checkManifest(content, fileExistsCaseSensitive)).toEqual([]);
  });

  it('清单里 ready 的文件真实存在（含大小写）；还没入库的只可能是语音，并且都有兜底', () => {
    const pending = content.manifest.assets.filter((a) => a.status === 'pending');
    for (const a of pending) {
      expect(a.type).toBe('audio');
      expect(a.fallback).toBe('speech-synthesis');
      expect(a.path).toMatch(/^assets\/audio\/voice\//);
    }
    for (const a of content.manifest.assets) if (a.type !== 'svg-inline' && a.status === 'ready') {
      expect(fileExistsCaseSensitive(a.path as string)).toBe(true);
    }
  });

  it('内容里的每个素材 ID 都能在清单里找到', () => {
    const ids = [
      ...content.raw.items.items.map((i) => i.assetId),
      ...content.raw.items.furniture.map((f) => f.assetId),
      ...content.raw.items.roomThemes.map((t) => t.assetId),
      ...content.raw.recipes.recipes.map((r) => r.assetId),
      ...content.raw.scenes.photoBackgrounds.map((b) => b.assetId),
      ...content.raw.scenes.stickers.map((s) => `sticker.${s.id}`),
    ];
    for (const id of ids) expect(content.assets.has(id), id).toBe(true);
  });

  it('界面小图标全部登记在清单里：代码里的每个图标都有对应的 ui.* 素材，没有多余的', () => {
    const listed = content.manifest.assets.filter((a) => a.assetId.startsWith('ui.')).map((a) => a.assetId.slice(3)).sort();
    expect(listed).toEqual([...ICON_KEYS].sort());
    // 顶部栏用到的图标都必须真实存在（写错 key 时渲染器会悄悄退回星星图标）
    for (const key of ['coin', 'sparkle', 'house', 'letter', 'book', 'sound', 'mute', 'lock']) expect(ICON_KEYS.includes(key), key).toBe(true);
  });

  it('清单里每个内联 SVG 素材都能渲染出完整、安全的图形（不是占位图），实例之间 id 不重名', () => {
    const look = { appearance: { skin: 'peach' as const, eyes: 'violet' as const }, outfit: DEFAULT_OUTFIT };
    const inline = content.manifest.assets.filter((a) => a.type === 'svg-inline');
    expect(inline.length).toBeGreaterThan(100);
    const idsOf = (svg: string) => [...svg.matchAll(/(^|\s)id="([^"]+)"/g)].map((m) => m[2]);
    for (const a of inline) {
      const opts = a.renderer === 'character' ? { look } : {};
      const svg = artSvg(content, a.assetId, opts);
      expect(svg.startsWith('<svg'), a.assetId).toBe(true);
      expect(svg.trim().endsWith('</svg>'), a.assetId).toBe(true);
      expect(svg).toContain('viewBox=');
      expect(svg).not.toContain('art-missing');
      expect(svg).not.toContain('data-missing');
      expect((svg.match(/<svg[\s>]/g) ?? []).length, a.assetId).toBe((svg.match(/<\/svg>/g) ?? []).length);
      expect(isSafeSvg(svg), a.assetId).toBe(true);
      // 同一页里多次出现：图内部的 id 不重复，两次渲染之间的 id 也不重复
      const ids = idsOf(svg);
      expect(new Set(ids).size, `${a.assetId} 图内部 id 重复`).toBe(ids.length);
      for (const m of svg.matchAll(/url\(#([^)]+)\)/g)) expect(ids.includes(m[1]), `${a.assetId} 引用了不存在的 #${m[1]}`).toBe(true);
      for (const id of idsOf(artSvg(content, a.assetId, opts))) expect(ids.includes(id), `${a.assetId} 两次渲染的 id 重名：${id}`).toBe(false);
    }
  });

  it('P0 内容量达到计划 13.1 的建议数量', () => {
    const items = content.raw.items.items;
    const bySlot = (slot: string) => items.filter((i) => i.slot === slot && !i.none);
    expect(content.raw.npcs.npcs.length).toBeGreaterThanOrEqual(6);
    expect(content.raw.scenes.pets.length).toBeGreaterThanOrEqual(3);
    for (const pet of content.raw.scenes.pets) expect(pet.actions.length).toBeGreaterThanOrEqual(3);
    expect(bySlot('hairStyle').length).toBeGreaterThanOrEqual(6);
    expect(bySlot('hairColor').length).toBeGreaterThanOrEqual(6);
    expect(bySlot('dress').length).toBeGreaterThanOrEqual(12);
    const accessories = ['shoes', 'crown', 'bag', 'wings', 'wand', 'lips', 'blush', 'eyeshadow', 'petAcc'].reduce(
      (n, s) => n + bySlot(s).length,
      0,
    );
    expect(accessories).toBeGreaterThanOrEqual(20);
    expect(content.raw.items.furniture.length).toBeGreaterThanOrEqual(20);
    expect(content.raw.items.roomThemes.length).toBeGreaterThanOrEqual(3);
    expect(content.raw.recipes.recipes.length).toBeGreaterThanOrEqual(8);
    expect(content.raw.recipes.ingredients.length).toBeGreaterThanOrEqual(12);
    expect(content.raw.quests.templates.filter((t) => t.kind === 'wish').length).toBeGreaterThanOrEqual(18);
    expect(content.raw.quests.templates.filter((t) => t.kind === 'story').length).toBeGreaterThanOrEqual(3);
    expect(content.raw.scenes.stickers.length).toBeGreaterThanOrEqual(24);
    expect(content.raw.skills.words.length).toBeGreaterThanOrEqual(30);
    expect(content.raw.skills.patterns.length).toBeGreaterThanOrEqual(12);
  });

  it('场景解锁：不认识的场景（地图上「即将开放」的建筑）永远不算已开放，不能导航过去', () => {
    expect(content.sceneUnlocked('home', [])).toEqual({ ok: true, hint: '' });
    expect(content.sceneUnlocked('shop', [])).toEqual({ ok: false, hint: '完成新手故事后开放' });
    expect(content.sceneUnlocked('shop', ['shop']).ok).toBe(true);
    for (const soon of content.raw.scenes.comingSoon) {
      expect(content.scene(soon.id), soon.id).toBeUndefined();
      expect(content.sceneUnlocked(soon.id, [soon.id]).ok, soon.id).toBe(false);
    }
    expect(content.sceneUnlocked('no_such_scene', []).ok).toBe(false);
  });

  it('任务步骤只使用白名单类型，且没有未解析的 $ 参数', () => {
    // P1 新增 harvest：在魔法花园采摘某种花；43 号 H17 新增 work：在某家店真实完成一次打工
    const whitelist = new Set([
      'talk', 'visit', 'place', 'dress', 'catwalk', 'cook', 'pay', 'serve', 'buy', 'photo', 'pet', 'petPlace', 'find', 'interact', 'harvest', 'work', 'activity',
    ]);
    const declared = new Set<string>();
    for (const t of content.raw.quests.templates) {
      for (const p of t.params ?? []) declared.add(`${t.id}:${p.name}`);
      for (const s of t.steps) expect(whitelist.has(s.type), `${t.id} ${s.type}`).toBe(true);
    }
    expect(declared.size).toBeGreaterThan(0);
    const json = JSON.stringify(readJson('content/quests.json'));
    expect(json).not.toMatch(/\beval\b|\bfunction\b|=>/);
  });

  it('旧原型的物品 ID 在新版里保留（兼容迁移）', () => {
    for (const id of ['dress_pink', 'dress_aurora', 'lips_red', 'crown_pearl', 'wings_sakura', 'wand_rainbow', 'bag_heart', 'eyes_blue', 'blush_pink']) {
      expect(content.item(id), id).toBeTruthy();
    }
    expect(content.item('eyes_blue')?.slot).toBe('eyeshadow');
  });

  it('英语朗读的声音包：素材清单和 scripts/voices.mjs 的配置一致（改了配置要重新生成清单）', () => {
    const voices = content.manifest.voices ?? [];
    expect(voices.map((v) => [v.id, v.label, v.default, v.license, v.source])).toEqual(VOICES.map((v) => [v.id, v.label, !!v.default, v.license, v.source]));
    expect(new Set(voices.map((v) => v.id)).size, '声音包 id 重复').toBe(voices.length);
    expect(voices.filter((v) => v.default).length, '默认声音最多一套').toBeLessThanOrEqual(1);
    const ready = voices.filter((v) => v.status === 'ready');
    expect(content.voices().map((v) => v.id)).toEqual(ready.map((v) => v.id));
    expect(content.defaultVoice()).toBe(ready.find((v) => v.default)?.id ?? ready[0]?.id ?? 'system');
    expect(content.voice('no-such-voice')).toBeUndefined();
    expect(content.voice(ready[0].id)?.label).toBeTruthy();
    // 定位：默认声音是长期主声音；旧声音不再补新片段
    expect(voices.map((v) => [v.id, v.role, v.public])).toEqual(VOICES.map((v) => [v.id, v.role, v.public]));
    expect(VOICES.filter((v) => v.default).map((v) => v.id)).toEqual(['maisie']);
    expect(VOICES.find((v) => v.id === 'maisie')?.public).toBe(true);
    expect(VOICES.find((v) => v.id === 'cori')?.generate).toBe(false);
    expect(content.defaultVoice()).toBe('maisie');
  });

  it('主声音按语音目录做全：目录里每一段都有已入库的音频（新增了会朗读的英文，要记得补音频）', () => {
    const main = content.manifest.voices?.find((v) => v.role === 'main');
    expect(main?.id).toBe('maisie');
    const catalog = createCatalog(content.raw);
    expect(catalog.entries.length).toBeGreaterThan(5000);
    for (const entry of catalog.entries) {
      const asset = content.assets.get(`voice.${main!.id}.${entry.id}`);
      expect(asset?.status, `${main!.id} 没有这一段：${entry.text}`).toBe('ready');
      expect(asset?.bytes, `${main!.id}/${entry.id}`).toBeGreaterThan(0);
    }
  });

  it('小伙伴的真实叫声：四种伙伴各有一个已入库的音频（sfx.pet-*），带来源和许可；不属于任何声音包，也不随声音包预加载', () => {
    const sfx = content.manifest.assets.filter((a) => a.type === 'audio' && a.kind === 'sfx');
    expect(sfx.map((a) => a.assetId)).toEqual(['sfx.pet-cat', 'sfx.pet-dog', 'sfx.pet-duck', 'sfx.pet-rabbit']);
    for (const a of sfx) {
      expect(a, a.assetId).toMatchObject({ status: 'ready', fallback: 'synth-tone' });
      expect(a.voice, a.assetId).toBeUndefined();
      expect(a.category, a.assetId).toBeUndefined();
      expect(a.license, a.assetId).not.toMatch(VOICE_PENDING);
      expect(a.source, a.assetId).not.toMatch(VOICE_PENDING);
      expect(a.bytes, a.assetId).toBeGreaterThan(1000);
      expect(a.path).toBe(`assets/audio/sfx/pet-${a.assetId.slice('sfx.pet-'.length)}.mp3`);
      expect(fileExistsCaseSensitive(a.path as string), a.assetId).toBe(true);
    }
    expect(packTasks(content, 'maisie').some((task) => task.path.startsWith('assets/audio/sfx/'))).toBe(false);
  });

  it('公开构建：三套声音都在菜单里，默认也是 maisie；标了 public: false 的声音包不会出现', async () => {
    vi.resetModules();
    vi.doMock('../../../src/core/platform/release', () => ({ PUBLIC_BUILD: true }));
    const { Content } = await import('../../../src/core/content');
    const publicContent = new Content(content.raw, content.manifest);
    expect(publicContent.voices().map((v) => v.id)).toEqual(content.voices().map((v) => v.id));
    expect(publicContent.voice('maisie')).toBeDefined();
    expect(publicContent.defaultVoice()).toBe('maisie');
    // 机制还在：清单里标了 public: false 的声音包不进公开构建的菜单
    const hidden = JSON.parse(JSON.stringify(content.manifest)) as typeof content.manifest;
    hidden.voices!.find((v) => v.id !== 'maisie')!.public = false;
    const restricted = new Content(content.raw, hidden);
    expect(restricted.voices().map((v) => v.id)).not.toContain('cori-bright');
    expect(restricted.defaultVoice()).toBe('maisie');
    vi.doUnmock('../../../src/core/platform/release');
    vi.resetModules();
  });

  it('单词、衣服饰品、家具的英文名和固定短句在每套声音里都有音频；清单里的语音条目都对应语音目录里的片段，带字节数、哈希和生成签名', () => {
    const voices = content.manifest.voices ?? [];
    expect(voices.length).toBeGreaterThanOrEqual(3);
    const spoken = [
      ...content.raw.skills.words.map((w) => w.en),
      ...content.raw.items.items.map((i) => i.en),
      ...content.raw.items.furniture.map((f) => f.en),
      ...spokenPhrases,
    ];
    expect(spoken.every((text) => content.clipKey(text)), '每个英文片段都应该有文件名').toBe(true);
    const keys = new Set(spoken.map((text) => content.clipKey(text)!));
    expect(keys.size).toBeGreaterThan(120);
    expect([...keys].every((key) => /^[a-z0-9_-]+$/.test(key)), '文件名只能有字母数字和 - _').toBe(true);
    const catalog = createCatalog(content.raw);
    for (const voice of voices) {
      const config = VOICES.find(v => v.id === voice.id)!;
      const prefix = `voice.${voice.id}.`;
      expect(voice.status, `${voice.id} 的试听片段应已入库`).toBe('ready');
      expect(voice.license, voice.id).not.toMatch(VOICE_PENDING);
      expect(keys.has(content.clipKey(voice.sample)!), `${voice.id} 的试听片段 ${voice.sample} 应在片段名单里`).toBe(true);
      const listed = content.manifest.assets.filter((a) => a.assetId.startsWith(prefix));
      const listedKeys = new Set(listed.map((a) => a.assetId.slice(prefix.length)));
      // 活跃声音包（maisie / cori-bright）覆盖全部当前基础片段；旧声音 cori 冻结保留最早的 344 段历史基线
      if (voice.role === 'legacy') {
        expect(listed.length, `${voice.id} 应保留 344 段历史基线`).toBe(344);
      } else {
        for (const key of keys) expect(listedKeys.has(key), `${voice.id}/${key}`).toBe(true);
      }
      for (const a of listed) {
        const id = a.assetId.slice(prefix.length);
        const entry = catalog.byId.get(id);
        expect(entry, `${a.assetId} 不在语音目录里`).toBeDefined();
        expect(a, a.assetId).toMatchObject({ type: 'audio', status: 'ready', voice: voice.id, license: `voices.${voice.id}`, source: 'scripts/gen-voice.mjs', fallback: 'speech-synthesis' });
        // 生成签名是当前一代，或是 retainedGenerations 里保留的旧一代（Edge 时代入库、没重做的原声片段）
        expect(voiceGenerations(config), `${a.assetId} 的生成签名`).toContain(a.gen);
        expect(a.hash, a.assetId).toBe(textHash(entry!.text));
        expect(a.bytes, a.assetId).toBeGreaterThan(0);
        expect(a.path, a.assetId).toBe(`assets/audio/voice/${voice.id}/${id}.mp3`);
        expect(fileExistsCaseSensitive(a.path as string), a.assetId).toBe(true);
      }
    }
  });

  it('一段英文是不是「会朗读的片段」：单个的单词、衣服饰品和家具的英文名是，句子不是', () => {
    expect(content.clipKey('strawberry')).toBe('strawberry');
    expect(content.clipKey('Ice Cream')).toBe('ice-cream');
    expect(content.clipKey("You're welcome!")).toBe('you-re-welcome');
    expect(content.clipKey('Pink Dress')).toBe('pink-dress');
    // 词表里的词条用单词 id 做文件名（"magic wand" 的 id 是 wand），物品和家具用英文名
    expect(content.clipKey('magic wand')).toBe('wand');
    expect(content.clipKey('pink bow')).toBe('pink-bow');
    expect(content.clipKey('I want a blue dress, please!')).toBeUndefined();
    expect(content.clipKey('on the bed')).toBeUndefined();
    expect(content.clipKey('')).toBeUndefined();
  });

  it('界面里的表情在字体很旧的设备上也正常显示：默认是黑白线条的表情后面跟着「彩色」标记，也不用已知缺字形的表情', () => {
    // 老系统（例如 Windows 10 LTSC）自带的字体很旧。下面这类表情默认显示成黑白的线条符号，
    // 后面跟一个「彩色」标记（U+FE0F，变体选择符）才是彩色的；较新的那几个则根本没有字形（显示成方框）。
    // 按钮和提示文案会不断补充，所以用测试守住这条规矩。
    const COLOR_MARK = '️';
    const NO_GLYPH: Record<string, string> = { '\u{1F9CD}': '站立的人', '\u{1FAAE}': '梳子', '\u{1F6CF}': '床', '\u{1F998}': '袋鼠', '\u{1FA99}': '硬币', '\u{1FAE7}': '泡泡' };
    /** 从 ⌚（U+231A）起才是图形类字符（# * © 这类普通符号不算）；默认是文字样式的图形 = 没有「默认表情样式」属性 */
    const needsMark = (ch: string) => ch.codePointAt(0)! >= 0x231a && /\p{Extended_Pictographic}/u.test(ch) && !/\p{Emoji_Presentation}/u.test(ch);
    // 判断规则自检：上箭头 ⬆ 要带标记；星星 ⭐ 和 ✅ 默认就是彩色，# 不是图形
    expect(needsMark('⬆')).toBe(true);
    expect(needsMark('⭐')).toBe(false);
    expect(needsMark('✅')).toBe(false);
    expect(needsMark('#')).toBe(false);

    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => (statSync(`${dir}/${name}`).isDirectory() ? walk(`${dir}/${name}`) : [`${dir}/${name}`]));
    const files = [
      ...['items', 'skills', 'recipes', 'npcs', 'economy', 'scenes', 'quests'].map((name) => `${PUBLIC}content/${name}.json`),
      ...walk(fileURLToPath(new URL('../../../src/', import.meta.url)).replace(/[\\/]+$/, '')).filter((file) => file.endsWith('.ts')),
    ];
    const problems: string[] = [];
    let marked = 0;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const chars = [...text];
      const report = (index: number, what: string) =>
        problems.push(`${file.replace(/\\/g, '/').replace(/^.*\/game-client\//, '')}:${text.slice(0, chars.slice(0, index).join('').length).split('\n').length} ${chars[index]} ${what}`);
      for (let index = 0; index < chars.length; index++) {
        const ch = chars[index];
        if (NO_GLYPH[ch]) report(index, `（旧字体上没有这个字形：${NO_GLYPH[ch]}）`);
        else if (needsMark(ch)) {
          if (chars[index + 1] === COLOR_MARK) marked += 1;
          else report(index, '后面缺少彩色标记 U+FE0F');
        }
      }
    }
    expect(marked, '带彩色标记的表情数量（为 0 说明规则没扫到东西）').toBeGreaterThan(10);
    expect(problems).toEqual([]);
  });

  it('每个时装秀主题用初始衣柜就能凑出足够搭配', () => {
    const owned = content.raw.items.items.filter((i) => i.price === 0);
    for (const theme of content.raw.scenes.fashionThemes) {
      const slots = new Set(owned.filter((i) => !i.none && i.tags.some((t) => theme.tags.includes(t))).map((i) => i.slot));
      expect(slots.size, theme.id).toBeGreaterThanOrEqual(theme.need);
    }
  });
});
