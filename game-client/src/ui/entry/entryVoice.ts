/**
 * 52 号 M1：入口英语朗读作用域与 iPad Safari 首次触控同步解锁。
 *
 * - 复用 Game 唯一的 VoiceEngine 与 AudioEngine，不创建第二套音频上下文；
 * - 补充 #6：在入口容器的 capture 阶段同步监听 pointerdown，立刻解锁 AudioContext，
 *   确保真机 iPad Safari 首次点击输入框 / 按钮时就能出声，不因异步 focus 延迟被静音策略拦截；
 * - 500ms 同语义防重；不同语义立即打断上一条（interrupt: true）；显式重听（replay: true）不受防重阻拦；
 * - 仅朗读固定英文语义或目录 canonical English，绝不朗读密码、账号、自定义昵称、宠物自定义名或服务端报错原文；
 * - 离场 / 账号切换 / 路由销毁时立刻取消作用域内全部待播与当前朗读。
 */
import type { Game } from '../../game';
import { h } from '../dom';

export interface EntryVoiceScope {
  readonly alive: boolean;
  /** 立即朗读固定英文语义（不同语义自动打断上一条；同语义 500ms 防重，replay=true 强制重听） */
  speak(semanticKey: string, englishText: string, opts?: { replay?: boolean }): void;
  /** 按逻辑语音 ID 朗读 */
  speakSpeech(semanticKey: string, speechId: string, opts?: { replay?: boolean }): void;
  /** 绑定输入框首次用户主动聚焦朗读（程序聚焦或已聚焦不重复读） */
  bindFieldFocus(input: HTMLElement, semanticKey: string, englishText: string): void;
  /** 入口设备级静音按钮（触控 ≥ 48×48px） */
  createMuteButton(): HTMLButtonElement;
  /** 离场清理：取消监听并停止当前朗读 */
  dispose(): void;
}

/** 入口高频固定片段（后台低并发预取用，不阻塞首屏） */
export const ENTRY_PREFETCH_PHRASES: readonly string[] = [
  'Sign in.',
  'Create an account.',
  'Username.',
  'Password.',
  'Confirm password.',
  'Remember me.',
  'Welcome back!',
  'Welcome to Starry Town!',
  'Create your character.',
  'Continue playing.',
  'What is your name?',
  'Choose your look.',
  'Choose your outfit.',
  'Choose your room.',
  'Choose your first pet.',
  'Start your new life!',
];

export function createEntryVoiceScope(game: Game, rootEl: HTMLElement): EntryVoiceScope {
  let alive = true;
  let lastKey = '';
  let lastAt = 0;
  const mutedButtons = new Set<HTMLButtonElement>();

  // 52 号补充 #6：在捕获阶段同步解锁音频（iPad Safari 要求 AudioContext.resume() 发生在同步用户手势内）
  const onFirstPointerDown = (): void => {
    if (!alive) return;
    game.audio.unlock();
  };
  const onFirstKeyDown = (): void => {
    if (!alive) return;
    game.audio.unlock();
  };
  rootEl.addEventListener('pointerdown', onFirstPointerDown, { capture: true, passive: true });
  rootEl.addEventListener('keydown', onFirstKeyDown, { capture: true, passive: true });

  const syncMuteButtons = (): void => {
    const muted = game.isEntryVoiceMuted();
    for (const btn of mutedButtons) {
      btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
      btn.setAttribute('aria-label', muted ? '开启入口英语朗读' : '关闭入口英语朗读');
      btn.dataset.muted = muted ? 'true' : 'false';
      btn.textContent = muted ? '🔇 语音关' : '🔊 语音开';
    }
  };

  const canSpeak = (semanticKey: string, replay: boolean): boolean => {
    if (!alive) return false;
    const eff = game.resolveVoiceSettings();
    if (!eff.voice || !eff.actionVoice) return false;
    const now = Date.now();
    if (!replay && semanticKey === lastKey && now - lastAt < 500) return false;
    lastKey = semanticKey;
    lastAt = now;
    return true;
  };

  const speak = (semanticKey: string, englishText: string, opts?: { replay?: boolean }): void => {
    const text = englishText.trim();
    if (!text || !/[A-Za-z]/.test(text)) return;
    if (!canSpeak(semanticKey, opts?.replay === true)) return;
    game.applySettings();
    game.audio.unlock();
    game.voice.speak(text, 'en-US', { content: game.content, action: true, interrupt: true });
  };

  const speakSpeech = (semanticKey: string, speechId: string, opts?: { replay?: boolean }): void => {
    const speech = game.content.speech(speechId);
    if (!speech) return;
    if (!canSpeak(semanticKey, opts?.replay === true)) return;
    game.applySettings();
    game.audio.unlock();
    game.voice.speak(speech.text, 'en-US', { content: game.content, action: true, interrupt: true, clips: speech.clips });
  };

  const bindFieldFocus = (input: HTMLElement, semanticKey: string, englishText: string): void => {
    let spokenOnce = false;
    const onPointer = (): void => {
      if (!spokenOnce) {
        spokenOnce = true;
        speak(semanticKey, englishText);
      }
    };
    const onFocus = (): void => {
      if (!spokenOnce) {
        spokenOnce = true;
        speak(semanticKey, englishText);
      }
    };
    input.addEventListener('pointerdown', onPointer, { passive: true });
    input.addEventListener('focus', onFocus);
  };

  const createMuteButton = (): HTMLButtonElement => {
    const btn = h('button', {
      type: 'button',
      class: 'entry-voice-toggle',
      'data-entry-voice-toggle': 'true',
      onclick: () => {
        const nextMuted = !game.isEntryVoiceMuted();
        game.setEntryVoiceMuted(nextMuted);
        syncMuteButtons();
        if (!nextMuted) {
          game.audio.unlock();
          speak('entry.voice.on', 'Listen', { replay: true });
        }
      },
    }) as HTMLButtonElement;
    mutedButtons.add(btn);
    syncMuteButtons();
    return btn;
  };

  const dispose = (): void => {
    if (!alive) return;
    alive = false;
    rootEl.removeEventListener('pointerdown', onFirstPointerDown, { capture: true });
    rootEl.removeEventListener('keydown', onFirstKeyDown, { capture: true });
    mutedButtons.clear();
    game.voice.stop();
  };

  return {
    get alive() {
      return alive;
    },
    speak,
    speakSpeech,
    bindFieldFocus,
    createMuteButton,
    dispose,
  };
}
