/**
 * 语音注册表（src/core/voice/registry.mjs）的规则：
 * 1. 登记顺序无关：场景模块按任何顺序登记，片段、逻辑语音、拼句结果都一样；
 * 2. 冲突检测：两个内容抢同一个片段 id、改历史片段的 id、同一句英文两种写法、同一个逻辑语音 id 两种意思……都在建目录时报错，不给谁改名；
 * 3. 逻辑语音：别名、拼接、按 id 解析；挂钟 / 茶会的读法和 id（src/core/voice/clock.mjs）与目录一致；
 * 4. 历史冻结决定（src/core/voice/legacy-ids.mjs）没有过期。
 * 内部模块没有类型声明（运行时和脚本只从 voice-catalog.mjs 进出），这里按它们实际的结构标注。
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error 内部模块没有类型声明
import { LEGACY_IDS, LEGACY_TEXT } from '../../../src/core/voice/legacy-ids.mjs';
// @ts-expect-error 内部模块没有类型声明
import { createPlanner } from '../../../src/core/voice/planner.mjs';
// @ts-expect-error 内部模块没有类型声明
import { createRegistry } from '../../../src/core/voice/registry.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerAlbum } from '../../../src/core/voice/album.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerBakery } from '../../../src/core/voice/bakery.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerCommon } from '../../../src/core/voice/common.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerEnglish } from '../../../src/core/voice/english.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerGarden } from '../../../src/core/voice/garden.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerHome } from '../../../src/core/voice/home.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerQuest } from '../../../src/core/voice/quest.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerSalon } from '../../../src/core/voice/salon.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerShop } from '../../../src/core/voice/shop.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerTown } from '../../../src/core/voice/town.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerTownShops } from '../../../src/core/voice/townShops.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerBankAndDoc37 } from '../../../src/core/voice/bankAndDoc37.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerDoc43 } from '../../../src/core/voice/doc43.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerBus } from '../../../src/core/voice/bus.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerMovement } from '../../../src/core/voice/movement.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerWeather } from '../../../src/core/voice/weather.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerEntry } from '../../../src/core/voice/entry.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerAppearance } from '../../../src/core/voice/appearance.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerBoutique } from '../../../src/core/voice/boutique.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerBeauty } from '../../../src/core/voice/beauty.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerLegacyGaps } from '../../../src/core/voice/legacyGaps.mjs';
// @ts-expect-error 内部模块没有类型声明
import { registerKitchen } from '../../../src/core/voice/kitchen.mjs';
import {
  clockFaceText, teaClockAnswer, teaClockKey, teaClockQuestion, teaClockSpeechId, wallClockClipId, wallClockKey, wallClockSpeechId, wallClockText,
} from '../../../src/core/voice/clock.mjs';
import { catalogEntries, clipId, createCatalog, textHash } from '../../../src/core/voice/voice-catalog.mjs';
import { loadContent, readJson } from '../../helpers';

const raw = {
  items: readJson('content/items.json'), skills: readJson('content/skills.json'), recipes: readJson('content/recipes.json'), npcs: readJson('content/npcs.json'),
  economy: readJson('content/economy.json'), scenes: readJson('content/scenes.json'), quests: readJson('content/quests.json'),
};
/** voice-catalog.mjs 里登记的场景模块（顺序和它一样） */
const MODULES: Register[] = [registerCommon, registerQuest, registerEnglish, registerHome, registerTown, registerSalon, registerBakery, registerGarden, registerShop, registerAlbum, registerTownShops, registerBankAndDoc37, registerDoc43, registerBus, registerMovement, registerWeather, registerEntry, registerAppearance, registerBeauty, registerBoutique, registerLegacyGaps, registerKitchen];

type Register = (registry: Registry, raw: unknown) => void;
interface Entry { id: string; text: string; speak?: string; category: string; tier: number; kind: string }
interface SpeechInfo { speechId: string; scene: string; feature: string; text: string; speak?: string; clips: string[]; aliasOf?: string }
interface Scope {
  say(key: string, text: string, opts?: Record<string, unknown>): SpeechInfo | null;
  name(key: string, text: string, opts?: Record<string, unknown>): SpeechInfo | null;
  piece(key: string, id: string, text: string, opts?: Record<string, unknown>): SpeechInfo | null;
  sequence(key: string, text: string, clips: string[], opts?: Record<string, unknown>): SpeechInfo | null;
  line(text: string, opts?: Record<string, unknown>): SpeechInfo | null;
  alias(key: string, target: string): SpeechInfo;
}
interface Registry { scope(scene: string, feature: string): Scope; freeze(): Frozen }
interface Frozen { entries: Entry[]; speeches: SpeechInfo[]; speechById: Map<string, SpeechInfo> }
interface Built { entries: Entry[]; speeches: SpeechInfo[]; speechById: Map<string, SpeechInfo>; plan: (text: string) => string[] | null }

/** 按给定顺序登记场景模块，再（可选）登记几条额外的，然后冻结、建拼句规则 */
function build(order: Register[], extra?: (registry: Registry) => void): Built {
  const registry = createRegistry() as Registry;
  for (const register of order) register(registry, raw);
  extra?.(registry);
  const frozen = registry.freeze();
  return { entries: frozen.entries, speeches: frozen.speeches, speechById: frozen.speechById, plan: createPlanner(frozen) };
}
/** 建目录应该失败：返回报错原文 */
function failure(extra: (registry: Registry) => void): string {
  try {
    build([], extra);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('建目录应该失败，却成功了');
}
/** 固定种子的洗牌（Fisher–Yates），结果可复现 */
function shuffled<T>(list: T[], seed: number): T[] {
  const out = [...list];
  let state = (seed * 2654435761) >>> 0;
  const random = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
function corpus(): string[] {
  const texts = catalogEntries(raw).map((entry) => entry.text);
  for (let hour = 1; hour <= 12; hour++) {
    for (const minute of [0, 7, 10, 30]) texts.push(`It is ${hour} ${minute < 10 ? `oh ${minute}` : minute}.`, `It is ${hour}:${String(minute).padStart(2, '0')}.`);
  }
  return [...texts, 'What is 12 plus 3?', 'Task complete! You earned 6 coins.', 'Please give me a pink dress and a gold crown!', 'Can I have 2 servings of strawberry cake with cream and a candle and 1 serving of cupcake, please?', 'Hello, 棉花糖!', ''];
}

describe('登记顺序无关', () => {
  const canonical = build(MODULES);

  it('测试用的模块清单和 voice-catalog.mjs 的一致', () => {
    expect(canonical.entries).toEqual(catalogEntries(raw));
    expect(canonical.speeches).toEqual(createCatalog(raw).speeches);
  });

  it('倒着登记、错开登记、随机打乱 20 次：片段（id、文本、kind、tier、category）、逻辑语音、拼句结果都不变', () => {
    const texts = corpus();
    const orders = [
      MODULES.slice().reverse(),
      MODULES.slice(5).concat(MODULES.slice(0, 5)),
      MODULES.filter((_, index) => index % 2).concat(MODULES.filter((_, index) => !(index % 2))),
    ];
    for (let seed = 1; seed <= 20; seed++) orders.push(shuffled(MODULES, seed));
    // 这 23 种顺序确实各不相同
    expect(new Set(orders.map((order) => MODULES.map((register) => order.indexOf(register)).join(','))).size).toBe(orders.length);
    for (const order of orders) {
      const other = build(order);
      expect(other.entries).toEqual(canonical.entries);
      expect(other.speeches).toEqual(canonical.speeches);
      for (const text of texts) expect(other.plan(text), `「${text}」`).toEqual(canonical.plan(text));
    }
  }, 30_000);

  it('基线那 6725 段与后续新增片段的 id、文本都还在（抽查几个靠规则定下来的）', () => {
    const byId = new Map(canonical.entries.map((entry) => [entry.id, entry]));
    // 已入库的 7677 段一段不少；43 号起新增的片段只增不减（新增的由 voiceLedger / content 的「主声音按语音目录做全」把关）
    expect(canonical.entries.length).toBeGreaterThanOrEqual(7677);
    expect(byId.get('wand')?.text).toBe('magic wand');
    expect(byId.get('ice-cream')?.text).toBe('ice cream');
    expect(byId.get('it-is-1-10')?.text).toBe('It is 1:10.');
    expect(byId.get('wall-clock-1-10')?.text).toBe('It is 1 10.');
    expect(byId.get('0-left-plain')?.text).toBe('0 left');
    expect(byId.get('0-left')?.text).toBe('0 left.');
    expect(byId.get('well-done')?.text).toBe('Well Done!');
    expect(byId.get('feed')?.category).toBe('pet-action');
    expect(byId.get('sleep')?.category).toBe('word');
    expect(byId.get('teddy-bear')?.category).toBe('furniture');
  });
});

describe('冲突检测：在生成任何东西之前就失败，不改任何一方的名字', () => {
  it('新的一句话按文本生成的 id 撞上已有片段：报错、列出两边的文本和出处，谁先谁后都一样', () => {
    const first = failure((registry) => {
      registry.scope('a', 'x').say('k', 'It is 1:10.', { category: 'clock' });
      registry.scope('b', 'y').say('k', 'It is 1 10.', { category: 'clock' });
    });
    expect(first).toBe('voice-catalog: 两个不同的内容要用同一个片段 id：it-is-1-10\n  已有："It is 1:10."（sentence / clock；a-x-k）\n  新的："It is 1 10."（b/y）\n文件名是已经入库的音频，不能改名。给新的这一段显式指定一个语义化的 id，或者把英文改成不同的句子。');
    const second = failure((registry) => {
      registry.scope('b', 'y').say('k', 'It is 1 10.', { category: 'clock' });
      registry.scope('a', 'x').say('k', 'It is 1:10.', { category: 'clock' });
    });
    expect(second).toContain('已有："It is 1 10."（sentence / clock；b-y-k）\n  新的："It is 1:10."（a/x）');
    // 显式 id 撞上别的片段：同样报错
    expect(failure((registry) => {
      registry.scope('a', 'x').say('k', 'It is 1:10.');
      registry.scope('a', 'x').say('j', 'Something else.', { id: 'it-is-1-10' });
    })).toContain('两个不同的内容要用同一个片段 id：it-is-1-10');
    // 在真正的目录后面再加一句按文本生成会撞车的英文（Well done. → well-done，和 Well Done! 同名）：
    // 报错，列出已经在用这个片段的两条语音；已有的 6725 段一个都没动
    const late = failure((registry) => {
      for (const register of MODULES) register(registry, raw);
      registry.scope('home', 'pet').say('oops', 'Well done.', { category: 'feedback' });
    });
    expect(late).toContain('两个不同的内容要用同一个片段 id：well-done');
    expect(late).toContain('已有："Well Done!"（sentence / feedback；home-pet-play-well-done、home-toy-sorting-well-done）');
    expect(late).toContain('新的："Well done."（home/pet）');
    // 事故当时的写法：新句子带着别的片段已经在用的显式 id（挂钟的 It is 1 10. 用了茶会 It is 1:10. 的 it-is-1-10）
    expect(failure((registry) => {
      for (const register of MODULES) register(registry, raw);
      registry.scope('home', 'pet').say('oops', 'It is 1 10.', { id: 'it-is-1-10', category: 'clock' });
    })).toBe('voice-catalog: 同一段英文有两个 id：It is 1 10.（wall-clock-1-10 / it-is-1-10）');
  });

  it('历史冻结的 id 不能改；同一句英文在几处的写法以冻结的为准，没冻结过的有两种写法就报错', () => {
    expect(failure((registry) => registry.scope('a', 'x').say('k', '0 left', { id: 'zero-left' }))).toContain('历史片段的 id 不能改："0 left" 已经是 0-left-plain，现在要登记成 zero-left');
    expect(failure((registry) => {
      registry.scope('a', 'x').line('Wake up!', { category: 'room' });
      registry.scope('b', 'y').line('WaKE UP!', { category: 'room' });
    })).toBe('voice-catalog: 同一段英文有两种写法（只差大小写）："Wake up!"（room） / "WaKE UP!"（room）。合成以哪一条为准必须明确：统一写法，或在 voice/legacy-ids.mjs 的 LEGACY_TEXT 里登记。');
    // 冻结过的（bear / Bear / BEAR）：以冻结的写法 bear 为准，三种大小写都是同一条片段
    const frozen = build([], (registry) => {
      const s = registry.scope('a', 'x');
      s.name('one', 'bear');
      s.name('two', 'Bear');
      s.say('three', 'BEAR');
    });
    expect(frozen.entries).toEqual([{ id: 'bear', text: 'bear', category: '', tier: 1, kind: 'sentence' }]);
    expect(frozen.speeches.map((speech) => speech.speechId)).toEqual(['a-x-one', 'a-x-three', 'a-x-two']);
    for (const speech of frozen.speeches) expect(speech.clips).toEqual(['bear']);
  });

  it('id 不合法、占位符、同一段英文两个显式 id：都报错', () => {
    const cases: Array<[(registry: Registry) => void, RegExp]> = [
      [(registry) => registry.scope('a', 'x').say('k', 'Hi.', { id: 'aux' }), /Windows 的保留设备名，不能当文件名：aux/],
      [(registry) => registry.scope('a', 'x').say('k', 'Hi.', { id: 'x'.repeat(101) }), /片段 id 太长（超过 100 个字符，Windows 路径放不下）/],
      [(registry) => registry.scope('a', 'x').say('k', 'Hi.', { id: 'Bad Id!' }), /片段 id 不合法：Bad Id!/],
      [(registry) => registry.scope('a', 'x').say('k', 'Hi {petName}!'), /占位符不能进目录：Hi \{petName\}!/],
      [(registry) => registry.scope('a', 'x').say('k', 'I want $dress!'), /占位符不能进目录/],
      [(registry) => {
        registry.scope('a', 'x').say('k', 'Hello.', { id: 'hello' });
        registry.scope('a', 'x').say('j', 'Hello.', { id: 'hello-again' });
      }, /同一段英文有两个 id：Hello\.（hello \/ hello-again）/],
    ];
    for (const [extra, pattern] of cases) expect(failure(extra)).toMatch(pattern);
    // 不 strict 的登记（内容里的名字）遇到同一个英文已经有了别的显式 id：共用已有的那条，不报错
    const shared = build([], (registry) => {
      registry.scope('a', 'x').say('k', 'Hello.', { id: 'hello' });
      registry.scope('b', 'y').name('n', 'Hello.', { id: 'hello-again' });
    });
    expect(shared.entries).toHaveLength(1);
    expect(shared.speechById.get('b-y-n')?.clips).toEqual(['hello']);
  });

  it('同一段英文先按文本生成、后来又带着显式 id 来登记：以显式的为准（词表的 lavender 不会因为花园先登记而变成 lavender-sprig）', () => {
    // 花园的花 lavender sprig 按文本生成是 lavender-sprig；词表里同一个词的 id 是 lavender（最早入库的 344 段之一）
    const gardenFirst = build([], (registry) => {
      registry.scope('garden', 'flower').name('lavender', 'lavender sprig', { category: 'garden' });
      registry.scope('common', 'word').name('lavender', 'lavender sprig', { category: 'word', id: 'lavender' });
    });
    const wordFirst = build([], (registry) => {
      registry.scope('common', 'word').name('lavender', 'lavender sprig', { category: 'word', id: 'lavender' });
      registry.scope('garden', 'flower').name('lavender', 'lavender sprig', { category: 'garden' });
    });
    for (const made of [gardenFirst, wordFirst]) {
      expect(made.entries).toEqual([{ id: 'lavender', text: 'lavender sprig', category: 'word', tier: 1, kind: 'sentence' }]);
      expect(made.speechById.get('common-word-lavender')?.clips).toEqual(['lavender']);
      expect(made.speechById.get('garden-flower-lavender')?.clips).toEqual(['lavender']);
      expect(made.plan('Lavender Sprig')).toEqual(['lavender']);
    }
    // 显式 id 已经被别的内容占了：改不过去，报冲突
    expect(failure((registry) => {
      registry.scope('a', 'x').say('k', 'Something else.', { id: 'taken' });
      registry.scope('b', 'y').name('n', 'Hello.', { id: 'taken' });
    })).toContain('两个不同的内容要用同一个片段 id：taken');
  });
});

describe('逻辑语音：别名、拼接、按 id 解析', () => {
  const catalog = createCatalog(raw);

  it('每条逻辑语音的 id 合法、唯一，片段都在目录里；同一个片段被多条语音共用时音频只有一份', () => {
    expect(new Set(catalog.speeches.map((speech) => speech.speechId)).size).toBe(catalog.speeches.length);
    const users = new Map<string, number>();
    for (const speech of catalog.speeches) {
      expect(speech.speechId).toMatch(/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+$/);
      expect(speech.speechId.split('-').length, speech.speechId).toBeGreaterThanOrEqual(3);
      // 48 号起有拼接句（公交报站 = 短语 + 站名），一条逻辑语音可以由多段片段按顺序拼成；每一段都得在目录里
      expect(speech.clips.length, speech.speechId).toBeGreaterThanOrEqual(1);
      for (const clipId of speech.clips) {
        expect(catalog.byId.has(clipId), `${speech.speechId} → ${clipId}`).toBe(true);
        users.set(clipId, (users.get(clipId) ?? 0) + 1);
      }
    }
    // 「片段引用」总数 = 片段数 + 被多条语音共用而多出来的引用数；逻辑语音条数再减去拼接句内部多出来的段数
    expect(users.size).toBe(catalog.entries.length);
    const extraRefs = [...users.values()].reduce((sum, count) => sum + count - 1, 0);
    const clipRefs = catalog.speeches.reduce((sum, speech) => sum + speech.clips.length, 0);
    expect(clipRefs).toBe(catalog.entries.length + extraRefs);
    expect(catalog.speeches.length).toBe(clipRefs - catalog.speeches.reduce((sum, speech) => sum + speech.clips.length - 1, 0));
    expect([...users.values()].filter((count) => count > 1).length).toBeGreaterThan(100);
    // 举例：同一句鼓励语在两个功能里各有一条逻辑语音，播的是同一个片段
    for (const [speechId, clipId] of [
      ['home-toy-sorting-well-done', 'well-done'],
      ['home-pet-play-well-done', 'well-done'],
      ['common-ui-listen', 'listen'],
      ['garden-tea-clock-question-01-10', 'which-clock-shows-1-10'],
      ['bakery-kitchen-stir-mixture', 'stir-the-mixture'],
      ['common-word-wand', 'wand'],
      ['english-card-food-cake', 'can-i-have-some-cake-please'],
      ['quest-step-make-a-fruit-salad', 'make-a-fruit-salad'],
    ]) {
      expect(catalog.planById(speechId), speechId).toEqual([clipId]);
    }
  });

  it('挂钟和茶会：同一个时刻两种读法、两套逻辑 id、两个物理片段，互不串音', () => {
    for (let hour = 1; hour <= 12; hour++) {
      for (let minute = 0; minute <= 59; minute++) {
        const id = wallClockSpeechId(hour, minute);
        const text = minute === 0 ? `It is ${hour} o'clock!` : `It is ${hour} ${minute < 10 ? `oh ${minute}` : minute}.`;
        expect(id).toBe(`home-wall-clock-answer-${String(hour).padStart(2, '0')}-${String(minute).padStart(2, '0')}`);
        expect(wallClockKey(hour, minute)).toBe(id.slice('home-wall-clock-'.length));
        expect(wallClockText(hour, minute)).toBe(text);
        expect(wallClockClipId(hour, minute)).toBe(`wall-clock-${hour}-${String(minute).padStart(2, '0')}`);
        expect(catalog.speech(id)).toMatchObject({ scene: 'home', feature: 'wall-clock', text, clips: [`wall-clock-${hour}-${String(minute).padStart(2, '0')}`] });
        expect(catalog.planById(id)).toEqual([wallClockClipId(hour, minute)]);
        // 按文本查也能查到它自己（两种读法的文本不一样，不会查串）
        expect(catalog.plan(text)).toEqual([wallClockClipId(hour, minute)]);
      }
    }
    for (let minutes = 0; minutes < 720; minutes += 5) {
      const time = `${Math.floor(minutes / 60) || 12}:${String(minutes % 60).padStart(2, '0')}`;
      expect(clockFaceText(minutes)).toBe(time);
      expect(teaClockQuestion(minutes)).toBe(`Which clock shows ${time}?`);
      expect(teaClockAnswer(minutes)).toBe(`It is ${time}.`);
      expect(teaClockSpeechId('question', minutes)).toBe(`garden-tea-clock-question-${String(Math.floor(minutes / 60) || 12).padStart(2, '0')}-${String(minutes % 60).padStart(2, '0')}`);
      expect(teaClockKey('answer', minutes)).toBe(`answer-${String(Math.floor(minutes / 60) || 12).padStart(2, '0')}-${String(minutes % 60).padStart(2, '0')}`);
      expect(catalog.speech(teaClockSpeechId('question', minutes))).toMatchObject({ scene: 'garden', feature: 'tea-clock', text: `Which clock shows ${time}?`, clips: [clipId(`Which clock shows ${time}?`)] });
      expect(catalog.speech(teaClockSpeechId('answer', minutes))).toMatchObject({ text: `It is ${time}.`, clips: [clipId(`It is ${time}.`)] });
      expect(catalog.planById(teaClockSpeechId('answer', minutes))?.[0]).not.toMatch(/^wall-clock-/);
    }
    expect(catalog.planById('garden-tea-clock-answer-01-10')).toEqual(['it-is-1-10']);
    expect(catalog.planById('home-wall-clock-answer-01-10')).toEqual(['wall-clock-1-10']);
    expect(teaClockKey('answer', 70)).toBe('answer-01-10');
    expect(catalog.planById('no-such-speech')).toBeNull();
    expect(catalog.speech('no-such-speech')).toBeUndefined();
  });

  it('按场景 + 功能取范围：语音去重后的物理片段；指定了不存在的场景 / 功能报错', () => {
    const wall = catalog.scope({ scene: 'home', feature: 'wall-clock' });
    expect(wall.clips).toHaveLength(720);
    expect(new Set(wall.clips).size).toBe(720);
    expect(wall.speechIds).toHaveLength(720);
    const home = catalog.scope({ scene: 'home' });
    expect(new Set(home.clips).size).toBe(home.clips.length);
    // home 里「Well done!」被整理玩具和陪小伙伴玩两条语音共用：片段比语音少
    expect(home.clips.length).toBeLessThan(home.speechIds.length);
    expect(home.clips).toContain('well-done');
    const whole = catalog.scope();
    expect(whole.clips).toHaveLength(catalog.entries.length);
    expect(whole.speechIds).toHaveLength(catalog.speeches.length);
    expect(() => catalog.scope({ scene: 'nope' })).toThrow(RangeError);
    expect(() => catalog.scope({ scene: 'home', feature: 'nope' })).toThrow(/没有这样的场景 \/ 功能：home\/nope/);
    expect(() => catalog.scope({ feature: 'wall-clock' })).toThrow(/按功能取范围时要同时给场景/);
    expect(catalog.scenes.map((entry) => entry.scene)).toEqual(['album', 'appearance', 'bakery', 'bank', 'beauty', 'boutique', 'common', 'english', 'entry', 'garden', 'home', 'movement', 'quest', 'salon', 'shop', 'town', 'town74', 'weather']);
    // 74 号：小镇街头居民对话与四故事系列单列 town74 场景
    expect(catalog.scenes.find((entry) => entry.scene === 'town74')?.features).toEqual(['apple', 'e01', 'e02', 'e03', 'e04', 'e05', 'e06', 'e07', 'e08', 'e09', 'e10', 'e11', 'e12', 'flowers', 'fountain', 'kite', 'mailbox', 'noun', 'pond', 'puddle', 'resident', 'ribbon']);
    // 49 号：五张地图共用的移动英语单列一个场景
    expect(catalog.scenes.find((entry) => entry.scene === 'movement')?.features).toEqual(['gait', 'stamina']);
    // 50 号：各张地图共用的天气英语单列一个场景
    expect(catalog.scenes.find((entry) => entry.scene === 'weather')?.features).toEqual(['fairy', 'now', 'option']);
    expect(catalog.scenes.find((entry) => entry.scene === 'bakery')?.features).toEqual(['cashier', 'kitchen', 'math-result', 'order', 'plate-math', 'serve', 'sharing', 'tab']);
  });

  it('Content.speech()：运行时按逻辑语音 id 取', () => {
    const content = loadContent();
    expect(content.speech('home-wall-clock-answer-01-10')?.text).toBe('It is 1 10.');
    expect(content.speech('common-word-wand')?.text).toBe('magic wand');
    expect(content.speech('no-such-speech')).toBeUndefined();
  });
});

describe('注册表的规则（在空注册表上演练）', () => {
  it('重复登记是同一条；别名可以指向前面的，也可以指向后面的；拼接按顺序引用片段', () => {
    const made = build([], (registry) => {
      const s = registry.scope('a', 'x');
      s.say('k', 'Hello there.');
      s.say('k', 'Hello there.');
      s.alias('later', 'a-x-k');
      s.piece('p1', 'fr-a', 'Good', { category: 'fragment' });
      s.piece('p2', 'fr-b', 'morning', { category: 'fragment' });
      s.sequence('seq', 'Good morning', ['fr-b', 'fr-a'], { category: 'fragment' });
      s.line('Listen');
      s.alias('to-seq', 'a-x-seq');
    });
    expect(made.speeches.map((speech) => speech.speechId)).toEqual(['a-x-k', 'a-x-later', 'a-x-listen', 'a-x-p1', 'a-x-p2', 'a-x-seq', 'a-x-to-seq']);
    expect(made.entries.map((entry) => entry.id)).toEqual(['fr-a', 'fr-b', 'hello-there', 'listen']);
    expect(made.speechById.get('a-x-later')).toMatchObject({ aliasOf: 'a-x-k', text: 'Hello there.', clips: ['hello-there'] });
    expect(made.speechById.get('a-x-seq')).toMatchObject({ text: 'Good morning', clips: ['fr-b', 'fr-a'] });
    expect(made.speechById.get('a-x-to-seq')?.clips).toEqual(['fr-b', 'fr-a']);
    expect(made.plan('Hello there.')).toEqual(['hello-there']);
    expect(made.plan('Good morning')).toBeNull();
  });

  it('同一个逻辑语音 id 两种意思、别名指向不存在 / 成环、拼接引用了不存在的片段、id 不合法：都报错', () => {
    const cases: Array<[string, (registry: Registry) => void, RegExp]> = [
      ['重复的语音 id', (registry) => {
        const s = registry.scope('a', 'x');
        s.say('k', 'One thing.');
        s.say('k', 'Another thing.');
      }, /逻辑语音 id 重复，但内容不一样：a-x-k（"One thing." \/ "Another thing."）/],
      ['别名不存在', (registry) => registry.scope('a', 'x').alias('k', 'no-such-speech'), /别名指向不存在的语音：a-x-k → no-such-speech/],
      ['别名成环', (registry) => {
        const s = registry.scope('a', 'x');
        s.alias('one', 'a-x-two');
        s.alias('two', 'a-x-one');
      }, /别名成了环：a-x-one → a-x-two → a-x-one/],
      ['别名指到自己', (registry) => registry.scope('a', 'x').alias('k', 'a-x-k'), /别名成了环：a-x-k → a-x-k/],
      ['拼接的片段不存在', (registry) => registry.scope('a', 'x').sequence('k', 'Good morning', ['fr-not-there'], {}), /语音 a-x-k 引用了不存在的片段：fr-not-there/],
      ['语义里有大写和符号', (registry) => registry.scope('a', 'x').say('Bad Key!', 'Hi.'), /逻辑语音的语义 \/ 参数不合法：a-x-Bad Key!/],
      ['场景名不合法', (registry) => registry.scope('Home', 'x'), /场景名不合法：Home/],
      ['功能名不合法', (registry) => registry.scope('home', 'Wall Clock'), /功能名不合法：Wall Clock/],
      ['逻辑语音 id 太长', (registry) => registry.scope('home', 'x').say('a'.repeat(120), 'Hi.'), /逻辑语音 id 太长（超过 120 个字符）/],
    ];
    for (const [label, extra, pattern] of cases) expect(failure(extra), label).toMatch(pattern);
  });

  it('speakText：展示文本和实际合成的文本可以不同，目录里带着 speak，清单用的哈希按展示文本算', () => {
    const made = build([], (registry) => registry.scope('a', 'x').say('k', 'It is 1:10.', { speak: 'It is one ten.' }));
    expect(made.entries).toEqual([{ id: 'it-is-1-10', text: 'It is 1:10.', speak: 'It is one ten.', category: '', tier: 1, kind: 'sentence' }]);
    expect(made.speeches[0]).toMatchObject({ text: 'It is 1:10.', speak: 'It is one ten.', clips: ['it-is-1-10'] });
    expect(textHash('It is 1 10.') === textHash('It is 1:10.')).toBe(false);
  });

  it('历史冻结决定（legacy-ids.mjs）没有过期：每一条都对应目录里现在的那条片段', () => {
    const entries = catalogEntries(raw);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const byText = new Map(entries.map((entry) => [entry.text.toLowerCase(), entry]));
    const frozenIds = LEGACY_IDS as Record<string, string>;
    const frozenTexts = LEGACY_TEXT as Record<string, string>;
    expect(Object.keys(frozenIds)).toHaveLength(22);
    expect(Object.keys(frozenTexts)).toHaveLength(22);
    for (const [key, id] of Object.entries(frozenIds)) {
      expect(id).toMatch(/-(dot|bang|ask|comma|colon|semi|plain)$/);
      expect(byId.get(id)?.text.toLowerCase(), key).toBe(key.slice('sentence|'.length));
    }
    for (const [key, text] of Object.entries(frozenTexts)) {
      expect(text.toLowerCase(), key).toBe(key.slice('sentence|'.length));
      expect(byText.get(text.toLowerCase())?.text, key).toBe(text);
    }
  });
});
