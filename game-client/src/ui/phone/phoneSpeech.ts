/**
 * 短信里居民回复的朗读队列：一句一条，按顺序播。
 *
 * 1. 排队时就向游戏服务端要微软在线语音（服务端实时合成，内容不固定也没关系），
 *    所以前一句还在播时后一句已经合成好，句与句之间不留空；
 * 2. 在线语音连不上、失败或超时：这一句退回设备自带的英文语音（家长关掉语音或系统语音兜底时不读）；
 * 3. 任何时候 stop()：正在播的停掉、排队的不再播、已经取回来的音频地址全部回收（离开会话、收起手机、开始新一轮回答）。
 *
 * 只读游戏对象上的设置和接口，不写存档、不碰界面。
 */
import type { Game } from '../../game';

interface QueueItem {
  readonly npcId: string;
  readonly text: string;
  /** 排队时就开始取音频；null = 在线语音没取到 */
  readonly source: Promise<string | null>;
}

/** 在线语音一句最多等这么久；到点还没取到就退回设备语音，免得后面的句子一直排队 */
const ONLINE_WATCHDOG_MS = 20_000;
/** 设备语音迟迟不结束时的保险 */
const SYSTEM_WATCHDOG_MS = 45_000;

export class PhoneSpeech {
  private readonly queue: QueueItem[] = [];
  /** 每次 stop() 加一：异步回来的结果发现代数变了就作废 */
  private generation = 0;
  private current: HTMLAudioElement | null = null;
  private currentUrl: string | null = null;
  private cancelCurrent: (() => void) | null = null;
  private pumping = false;

  constructor(private readonly game: Game) {}

  /** 排一句进队列（英文；空串直接忽略） */
  enqueue(npcId: string, text: string): void {
    const t = text.trim();
    if (!t || !this.game.s.settings.voice) return;
    this.queue.push({ npcId, text: t, source: this.fetchAudio(npcId, t) });
    void this.pump();
  }

  /** 停掉正在播的，清空队列，回收音频地址 */
  stop(): void {
    this.generation += 1;
    this.queue.length = 0;
    const cancel = this.cancelCurrent;
    this.cancelCurrent = null;
    if (cancel) cancel();
    const audio = this.current;
    this.current = null;
    if (audio) {
      // 先中止加载再回收地址，免得浏览器还在取它
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    this.release(this.currentUrl);
    this.currentUrl = null;
    this.game.voice.stop();
  }

  private release(url: string | null): void {
    if (url) URL.revokeObjectURL(url);
  }

  private async fetchAudio(npcId: string, text: string): Promise<string | null> {
    try {
      const res = await fetch(this.game.account.api.ttsUrl(npcId, text), {
        credentials: 'same-origin',
        signal: AbortSignal.timeout(ONLINE_WATCHDOG_MS),
      });
      if (!res.ok) return null;
      return URL.createObjectURL(await res.blob());
    } catch {
      return null;
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const gen = this.generation;
        while (this.queue.length && gen === this.generation) {
          const item = this.queue.shift()!;
          const online = await this.playOnline(item, gen);
          if (!online && gen === this.generation) await this.playSystem(item.text, gen);
        }
        // 正在播的时候被 stop() 叫停，随后又排进了新的句子（点「再听一遍」、开始新一轮回答）：接着播
        if (!this.queue.length || this.generation === gen) return;
      }
    } finally {
      this.pumping = false;
    }
  }

  /** 播这一句的在线语音；返回 false 表示没播成（应该退回设备语音） */
  private async playOnline(item: QueueItem, gen: number): Promise<boolean> {
    // 等音频时也要能被 stop() 立刻叫醒
    let wake: (() => void) | null = null;
    const cancelled = new Promise<'cancelled'>((resolve) => {
      wake = () => resolve('cancelled');
    });
    this.cancelCurrent = wake;
    const source = await Promise.race([item.source, cancelled]);
    if (gen !== this.generation || source === 'cancelled') {
      this.release(typeof source === 'string' && source !== 'cancelled' ? source : null);
      return true;
    }
    if (!source || typeof Audio === 'undefined') return false;
    return await new Promise<boolean>((resolve) => {
      const audio = new Audio(source);
      audio.volume = 1;
      this.current = audio;
      this.currentUrl = source;
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        window.clearTimeout(watchdog);
        audio.removeEventListener('ended', onEnded);
        audio.removeEventListener('error', onError);
        if (this.cancelCurrent === cancel) this.cancelCurrent = null;
        if (this.current === audio) this.current = null;
        if (this.currentUrl === source) this.currentUrl = null;
        this.release(source);
        resolve(ok);
      };
      const onEnded = (): void => finish(true);
      const onError = (): void => finish(false);
      const cancel = (): void => finish(true);
      const watchdog = window.setTimeout(() => finish(false), ONLINE_WATCHDOG_MS);
      this.cancelCurrent = cancel;
      audio.addEventListener('ended', onEnded);
      audio.addEventListener('error', onError);
      audio.play().catch(() => finish(false));
    });
  }

  private playSystem(text: string, gen: number): Promise<void> {
    return new Promise((resolve) => {
      if (gen !== this.generation) {
        resolve();
        return;
      }
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        window.clearTimeout(watchdog);
        if (this.cancelCurrent === finish) this.cancelCurrent = null;
        resolve();
      };
      const watchdog = window.setTimeout(finish, SYSTEM_WATCHDOG_MS);
      this.cancelCurrent = finish;
      this.game.voice.speakSystemText(text, { started: () => {}, failed: finish, ended: finish });
    });
  }
}
