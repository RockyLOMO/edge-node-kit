/**
 * Phase 1 专项单测：
 * - 拟真虚拟货币与存钱罐钱包守恒、换零钱、合并整钱、自主找零、旧档无损迁移；
 * - 自适应动态难度引擎（连胜 5 关且耗时达标升级、静默防挫败保护、家长上限与重置）；
 * - 纯英文语音硬规则（绝不触发中文 TTS，设置中无中文朗读开关）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  STARTER_COINS,
  applyMergeRule,
  breakDenom,
  consolidateWallet,
  creditCoinsToWallet,
  debitCoinsFromWallet,
  decomposeCoinsToWallet,
  normalizeWallet,
  payFromWallet,
  starterWallet,
  sumWallet,
} from '../../../src/core/economy/currency';
import {
  adaptiveLevelOf,
  defaultMastery,
  recordAdaptiveAttempt,
  resetMastery,
  salaryRangeForLevel,
  setMasteryMaxLevel,
} from '../../../src/core/education/difficulty';
import { applyAction, createNewSave } from '../../../src/core/rules';
import { shouldShowOrientationGuard } from '../../../src/ui/platform/orientationGuard';
import { VoiceEngine } from '../../../src/ui/voice/voice';
import { loadContent } from '../../helpers';

const content = loadContent();

describe('Phase 1 · 拟真货币与存钱罐钱包守恒', () => {
  it('新角色开局存钱罐 60 币（20×1 + 10×2 + 5×2 + 2×2 + 1×6）且总和严格一致', () => {
    const w = starterWallet();
    expect(w).toEqual({ 1: 6, 2: 2, 5: 2, 10: 2, 20: 1, 50: 0 });
    expect(sumWallet(w)).toBe(STARTER_COINS);
    expect(sumWallet(w)).toBe(60);

    const save = createNewSave(
      { characterId: 'p1_c1', nickname: '小星', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, themeId: 'strawberry', petKind: 'cat', petName: '咪咪' },
      content,
    );
    expect(save.inventory.coins).toBe(60);
    expect(save.inventory.wallet).toEqual(w);
  });


  it('换零钱（10→5+5 / 10→5+2+2+1 / 20→10+10 / 50→20+20+10）与合并整钱严格守恒总额', () => {
    let w = starterWallet(); // 60
    const b1 = breakDenom(w, 10, 'default')!;
    expect(sumWallet(b1)).toBe(60);
    expect(b1[10]).toBe(1);
    expect(b1[5]).toBe(4);

    const b2 = breakDenom(b1, 10, 'coins')!;
    expect(sumWallet(b2)).toBe(60);
    expect(b2[10]).toBe(0);
    expect(b2[5]).toBe(5);
    expect(b2[2]).toBe(4);
    expect(b2[1]).toBe(7);

    const merged = applyMergeRule(b2, '5_to_10')!;
    expect(sumWallet(merged.next)).toBe(60);
    expect(merged.next[10]).toBe(1);

    const tidy = consolidateWallet(merged.next);
    expect(sumWallet(tidy)).toBe(60);
    expect(tidy[50]).toBe(1);
    expect(tidy[10]).toBe(1);
  });

  it('自主收银付款找零严格守恒，超额/不足/无该面额时正确拒绝', () => {
    const w = starterWallet(); // 20×1, 10×2, 5×2, 2×2, 1×6 = 60
    const settled = payFromWallet(w, { 20: 1 }, 13)!;
    expect(settled.paidAmount).toBe(20);
    expect(settled.change).toBe(7);
    expect(sumWallet(settled.changeWallet)).toBe(7);
    expect(sumWallet(settled.nextWallet)).toBe(47);

    // 手里没有 50 纸币时拒绝
    expect(payFromWallet(w, { 50: 1 }, 10)).toBeNull();
    // 付的钱不够总价时拒绝
    expect(payFromWallet(w, { 5: 1 }, 10)).toBeNull();

    // debit / credit 始终守恒
    const debited = debitCoinsFromWallet(w, 19)!;
    expect(sumWallet(debited)).toBe(41);
    const credited = creditCoinsToWallet(debited, 15);
    expect(sumWallet(credited)).toBe(56);
    expect(sumWallet(decomposeCoinsToWallet(99))).toBe(99);
    expect(sumWallet(normalizeWallet(null, 83))).toBe(83);
  });

  it('通过 Game rules 原子提交 exchangeWallet / checkoutPurchase / checkoutWork', () => {
    const save = createNewSave(
      { characterId: 'p1_act', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, themeId: 'strawberry', petKind: 'cat', petName: '咪咪' },
      content,
    );
    const ctx = { now: 1_700_000_000_000, journal: [] as never[] };
    applyAction(save, { type: 'exchangeWallet', op: 'break', denom: 10, variant: 'coins' }, content, ctx);
    expect(save.inventory.coins).toBe(60);
    expect(sumWallet(save.inventory.wallet)).toBe(60);

    applyAction(
      save,
      {
        type: 'checkoutPurchase',
        orderId: 'order-1',
        total: 12,
        paid: { 20: 1 },
        goods: [
          { kind: 'pantry', id: 'apple', qty: 2 },
          { kind: 'pantry', id: 'milk', qty: 1 },
        ],
        attempt: { independent: true, hintsUsed: 0, elapsedSec: 12 },
      },
      content,
      ctx,
    );
    expect(save.inventory.coins).toBe(48);
    expect(sumWallet(save.inventory.wallet)).toBe(48);
    expect(save.inventory.pantry?.apple).toBe(2);
    expect(save.inventory.pantry?.milk).toBe(1);

    const beforeWork = save.inventory.coins;
    applyAction(
      save,
      {
        type: 'checkoutWork',
        orderId: 'work-1',
        shop: 'supermarket',
        dimension: 'math_checkout',
        attempt: { independent: true, hintsUsed: 0, elapsedSec: 14 },
      },
      content,
      ctx,
    );
    expect(save.inventory.coins - beforeWork).toBeGreaterThanOrEqual(6);
    expect(save.inventory.coins - beforeWork).toBeLessThanOrEqual(8);
    expect(sumWallet(save.inventory.wallet)).toBe(save.inventory.coins);
  });
});

describe('Phase 1 · 自适应动态难度引擎', () => {
  it('默认 Lv.1；连续 5 关独立且 ≤25s 晋级 Lv.2；连续 5 关独立且 ≤35s 晋级 Lv.3', () => {
    let m = defaultMastery();
    expect(adaptiveLevelOf(m, 'math_checkout')).toBe(1);

    for (let i = 0; i < 4; i++) {
      const r = recordAdaptiveAttempt(m, 'math_checkout', { independent: true, hintsUsed: 0, elapsedSec: 20 });
      m = r.next;
      expect(r.leveledUp).toBe(false);
      expect(r.newLevel).toBe(1);
    }
    const up2 = recordAdaptiveAttempt(m, 'math_checkout', { independent: true, hintsUsed: 0, elapsedSec: 25 });
    m = up2.next;
    expect(up2.leveledUp).toBe(true);
    expect(up2.newLevel).toBe(2);

    // 耗时超过 35s 打断连胜
    const slow = recordAdaptiveAttempt(m, 'math_checkout', { independent: true, hintsUsed: 0, elapsedSec: 40 });
    m = slow.next;
    expect(m.math_checkout.streak).toBe(0);

    for (let i = 0; i < 5; i++) {
      const r = recordAdaptiveAttempt(m, 'math_checkout', { independent: true, hintsUsed: 0, elapsedSec: 32 });
      m = r.next;
      if (i === 4) {
        expect(r.leveledUp).toBe(true);
        expect(r.newLevel).toBe(3);
      }
    }
  });

  it('静默防挫败保护：Lv.2/3 下连续 2 关多次提示或 >60s 静默回落一档', () => {
    let m = defaultMastery();
    m.math_shop.level = 3;

    const s1 = recordAdaptiveAttempt(m, 'math_shop', { independent: false, hintsUsed: 2, elapsedSec: 30 });
    m = s1.next;
    expect(s1.silentlyDropped).toBe(false);
    expect(m.math_shop.level).toBe(3);

    const s2 = recordAdaptiveAttempt(m, 'math_shop', { independent: true, hintsUsed: 0, elapsedSec: 65 });
    m = s2.next;
    expect(s2.silentlyDropped).toBe(true);
    expect(m.math_shop.level).toBe(2);
    expect(m.math_shop.struggleStreak).toBe(0);
  });

  it('家长锁定上限与重置生效，且打工薪资随等级提升', () => {
    let m = defaultMastery();
    m.english_listen.level = 3;
    m = setMasteryMaxLevel(m, 'english_listen', 2);
    expect(adaptiveLevelOf(m, 'english_listen')).toBe(2);

    m = resetMastery(m, 'english_listen');
    expect(adaptiveLevelOf(m, 'english_listen')).toBe(1);
    expect(m.english_listen.maxLevel).toBe(2);

    expect(salaryRangeForLevel(1)).toEqual([6, 8]);
    expect(salaryRangeForLevel(2)).toEqual([12, 15]);
    expect(salaryRangeForLevel(3)).toEqual([18, 22]);
  });
});

describe('Phase 1 · 纯英文语音回归与竖屏守卫', () => {
  it('纯中文文本绝不触发任何 speechSynthesis 朗读', () => {
    const speakSpy = vi.fn();
    const cancelSpy = vi.fn();
    vi.stubGlobal('speechSynthesis', {
      speak: speakSpy,
      cancel: cancelSpy,
      getVoices: () => [
        { name: 'Ting-Ting', lang: 'zh-CN', localService: true },
        { name: 'Samantha', lang: 'en-US', localService: true },
      ],
    });
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      text: string;
      lang = '';
      voice: unknown = null;
      rate = 1;
      pitch = 1;
      constructor(t: string) { this.text = t; }
    });

    const engine = new VoiceEngine();
    const failed = vi.fn();
    engine.speak('你好，欢迎来到梦幻小镇！', 'en-US', { playback: { started: vi.fn(), failed } });
    expect(speakSpy).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);

    // 英文文本可正常走本地英文语音
    engine.speak('Welcome to your new home!', 'en-US');
    expect(speakSpy).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('设备只有中文语音或非 en-US 语言请求时都绝不发声（无中文 TTS 兜底路径）', () => {
    const speakSpy = vi.fn();
    vi.stubGlobal('speechSynthesis', {
      speak: speakSpy,
      cancel: vi.fn(),
      getVoices: () => [
        { name: 'Ting-Ting', lang: 'zh-CN', localService: true },
        { name: 'Mei-Jia', lang: 'zh-TW', localService: true },
      ],
    });
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      text: string;
      lang = '';
      voice: unknown = null;
      constructor(t: string) { this.text = t; }
    });
    try {
      const engine = new VoiceEngine();
      const failed = vi.fn();
      // 设备只有中文语音：英文文本也找不到合法英文 voice，必须失败返回而非用中文 voice 念
      engine.speak('Hello, friend!', 'en-US', { playback: { started: vi.fn(), failed } });
      expect(failed).toHaveBeenCalledTimes(1);
      // 运行时强传非英语 lang：直接拒读
      engine.speak('Hello, friend!', 'zh-CN' as never, { playback: { started: vi.fn(), failed } });
      expect(failed).toHaveBeenCalledTimes(2);
      const sysFailed = vi.fn();
      engine.speakSystemText('Hello again!', { started: vi.fn(), failed: sysFailed, ended: vi.fn() });
      expect(sysFailed).toHaveBeenCalledTimes(1);
      expect(speakSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('iPad Air 横屏 1180×820 放行，竖屏 820×1180 在非小屋游戏场景弹出旋转提示（#/home 走自动逻辑横屏）', () => {
    expect(shouldShowOrientationGuard(1180, 820, 'home')).toBe(false);
    expect(shouldShowOrientationGuard(820, 1180, 'home')).toBe(false);
    expect(shouldShowOrientationGuard(820, 1180, 'bakery')).toBe(true);
    expect(shouldShowOrientationGuard(820, 1180, 'parent')).toBe(false);
  });
  it('朗读被打断时先中止这一段的加载，再回收它的 object URL（不留下「资源找不到」的报错）', async () => {
    // 2026-12-10 三机门禁里 43 号用例失败在这里：这一段还在加载就被新的朗读打断，
    // 引擎直接回收 object URL，浏览器还在取这个地址 → 控制台报「Failed to load resource」。
    const events: string[] = [];
    class FakeAudio {
      src: string;
      private readonly listeners = new Map<string, Array<() => void>>();
      constructor(src: string) { this.src = src; events.push(`new ${src}`); }
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      play() { events.push(`play ${this.src}`); return new Promise<void>(() => { /* 一直在加载 / 播放 */ }); }
      pause() { events.push(`pause ${this.src}`); }
      removeAttribute(name: string) {
        if (name !== 'src') return;
        events.push(`remove src ${this.src}`);
        this.src = '';
      }
      load() { events.push(`load ${this.src}`); }
    }
    vi.stubGlobal('Audio', FakeAudio);
    const released: string[] = [];
    const engine = new VoiceEngine();
    engine.configure({ voice: true, voiceEn: 'maisie' });
    engine.setClipSource({
      invalidate: async () => undefined, store: async () => undefined, clipBytes: async () => null, clipUrl: async () => 'blob:clip-1', release: (url: string) => { released.push(url); } });
    const entry = { assetId: 'voice.maisie.hello', type: 'audio', status: 'ready', path: 'assets/audio/voice/maisie/hello.mp3', version: 'v1' };
    const fakeContent = { voicePlan: () => ['hello'], assets: new Map([['voice.maisie.hello', entry]]) } as unknown as typeof content;
    try {
      engine.speak('Hello there!', 'en-US', { content: fakeContent });
      await vi.waitFor(() => expect(events).toContain('play blob:clip-1'));
      engine.stop();
      // 顺序：暂停 → 清掉 src → load()（中止没完成的加载）→ 最后才回收 object URL
      expect(events).toEqual(['new blob:clip-1', 'play blob:clip-1', 'pause blob:clip-1', 'remove src blob:clip-1', 'load ']);
      expect(released).toEqual(['blob:clip-1']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

});
