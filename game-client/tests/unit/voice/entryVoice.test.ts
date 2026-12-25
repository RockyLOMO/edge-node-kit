/**
 * 52 号 M1 / T01 / T02 / T21 / R05：入口英语朗读、未建角有效语音设置、iPad Safari 捕获阶段同步解锁与播放生命周期闪避。
 */
import { describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../../../src/ui/voice/audio';
import { VoiceEngine } from '../../../src/ui/voice/voice';
import { createEntryVoiceScope } from '../../../src/ui/entry/entryVoice';
import type { Game } from '../../../src/game';

describe('52 号 M1 / R05 / T01 / T02 / T21: 入口英语与播放生命周期闪避', () => {
  it('R05：VoiceEngine 通过 playbackObserver 在真实 started/ended/stop 控制 AudioEngine 闪避，禁用或纯中文调用绝不触发闪避', () => {
    const audio = new AudioEngine();
    const voice = new VoiceEngine();
    const transitions: boolean[] = [];
    voice.setPlaybackObserver((active) => {
      transitions.push(active);
      audio.setSpeechDuckActive(active);
    });
    voice.configure({ voice: true, voiceEn: 'system', voiceFallback: true });

    // 纯中文文本直接跳过，绝不闪避
    voice.speak('你好星语小镇', 'en-US');
    expect(transitions).toEqual([]);
    expect(audio.isSpeechDucked).toBe(false);

    // 禁用语音时直接跳过，绝不闪避
    voice.configure({ voice: false, voiceEn: 'system', voiceFallback: true });
    voice.speak('Welcome to Starry Town!', 'en-US');
    expect(transitions).toEqual([]);
    expect(audio.isSpeechDucked).toBe(false);

    // 模拟真实语音播放开始与结束
    let lastUtterance: { onstart?: () => void; onend?: () => void; onerror?: () => void } | null = null;
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      text: string;
      lang = '';
      voice: unknown = null;
      rate = 1;
      pitch = 1;
      onstart?: () => void;
      onend?: () => void;
      onerror?: () => void;
      constructor(t: string) {
        this.text = t;
      }
    });
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [{ lang: 'en-GB', name: 'Samantha', localService: true }],
      cancel: vi.fn(),
      speak: vi.fn((u) => {
        lastUtterance = u;
      }),
    });

    voice.configure({ voice: true, voiceEn: 'system', voiceFallback: true });
    voice.speak('Welcome to Starry Town!', 'en-US');
    expect(lastUtterance).not.toBeNull();
    lastUtterance!.onstart?.();
    expect(audio.isSpeechDucked).toBe(true);
    lastUtterance!.onend?.();
    expect(audio.isSpeechDucked).toBe(false);
    expect(transitions).toEqual([true, false]);

    // 播放中被 stop() 中断，立刻恢复闪避
    voice.speak('Choose your look.', 'en-US');
    lastUtterance!.onstart?.();
    expect(audio.isSpeechDucked).toBe(true);
    voice.stop();
    expect(audio.isSpeechDucked).toBe(false);
    vi.unstubAllGlobals();
  });

  it('R05：默认声包在 downloadingPack 状态时，清单中已 ready 的片段仍可被 hasClip / canSpeakEnglish 识别', () => {
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });
    voice.setDownloadingPack('maisie');
    const fakeContent = {
      voicePlan: (t: string) => (t === 'Sign in.' ? ['sign-in'] : null),
      assets: new Map([
        ['voice.maisie.sign-in', { assetId: 'voice.maisie.sign-in', type: 'audio', status: 'ready', path: 'assets/audio/voice/maisie/sign-in.mp3', version: '1' }],
      ]),
    } as unknown as Parameters<VoiceEngine['canSpeakEnglish']>[0];
    expect(voice.hasClip(fakeContent, 'Sign in.')).toBe(true);
    expect(voice.canSpeakEnglish(fakeContent, 'Sign in.')).toBe(true);
  });

  it('T01/T02 + 补充 #6：capture 阶段 pointerdown 同步解锁音频；500ms 同语义防重；不同语义立即打断；离场取消；不读隐私文本', () => {
    const listeners = new Map<string, Array<{ fn: EventListener; capture: boolean }>>();
    const rootEl = {
      addEventListener: (type: string, fn: EventListener, opts?: { capture?: boolean }) => {
        const list = listeners.get(type) ?? [];
        list.push({ fn, capture: Boolean(opts?.capture) });
        listeners.set(type, list);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.set(type, (listeners.get(type) ?? []).filter((x) => x.fn !== fn));
      },
    } as unknown as HTMLElement;

    let muted = false;
    const unlock = vi.fn();
    const speak = vi.fn();
    const stop = vi.fn();
    const game = {
      content: { speech: () => undefined },
      audio: { unlock },
      voice: { speak, stop },
      resolveVoiceSettings: () => ({ voice: !muted, voiceEn: 'maisie', voiceFallback: true, actionVoice: !muted }),
      isEntryVoiceMuted: () => muted,
      setEntryVoiceMuted: (m: boolean) => { muted = m; if (m) stop(); },
      applySettings: vi.fn(),
    } as unknown as Game;

    const scope = createEntryVoiceScope(game, rootEl);
    // 验证 pointerdown 在 capture 阶段注册（iPad Safari 同步解锁）
    const pd = listeners.get('pointerdown') ?? [];
    expect(pd.some((x) => x.capture)).toBe(true);
    pd[0].fn(new Event('pointerdown'));
    expect(unlock).toHaveBeenCalledTimes(1);

    // 同语义 500ms 内防重
    scope.speak('k1', 'Sign in.');
    scope.speak('k1', 'Sign in.');
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0][2]).toMatchObject({ action: true, interrupt: true });

    // 不同语义立即打断
    scope.speak('k2', 'Create an account.');
    expect(speak).toHaveBeenCalledTimes(2);

    // 显式 replay 绕过防重
    scope.speak('k2', 'Create an account.', { replay: true });
    expect(speak).toHaveBeenCalledTimes(3);

    // 纯中文输入绝不播报
    scope.speak('k3', '我的秘密昵称');
    expect(speak).toHaveBeenCalledTimes(3);

    // 静音后不播报
    muted = true;
    scope.speak('k4', 'Username.');
    expect(speak).toHaveBeenCalledTimes(3);

    // 离场清理停止朗读且之后不再响应
    muted = false;
    scope.dispose();
    expect(stop).toHaveBeenCalled();
    scope.speak('k5', 'Back.');
    expect(speak).toHaveBeenCalledTimes(3);
  });
});
