import { clipVersion } from '../platform/preload-pack';
/**
 * 纯英文语音朗读引擎（全镇统一「英主中辅双语展示 + 纯英文语音朗读」，彻底移除中文 TTS）。
 * 1. 优先播放声音包（默认 maisie）里预先生成的离线英文音频——整句一句一段，动态句子由几段拼起来；
 * 2. 多段动态拼接语音（如银行兑换/金额/叫号）优先复用共享 AudioContext + Web Audio Buffer 静音裁剪
 *    （裁剪 MP3 首尾静默并保留 ~25ms 自然气口，精确背靠背调度），彻底消除机械停顿；
 *    无 Web Audio 环境自动优雅回退 HTMLAudioElement；
 * 3. cori-bright 缺片段时整句优先用 Maisie。仍缺失、播放失败或选「设备自带」才按家长设置使用本机英文语音。
 *    家长关掉「系统语音兜底」后，选了声音包而没有这一段时就不读；
 * 4. 绝不触发任何中文语音朗读；不含英文字符的纯中文文本直接跳过。
 * 无论有没有声音，界面始终显示双语文字与图标，不阻塞游戏。
 */
import { SYSTEM_VOICE, type Content, type ManifestEntry } from '../../core/content';

let nextVoiceDocRevision = 0;

export interface Playback {
  started: () => void;
  failed: () => void;
  ended?: () => void;
}

export interface SpeakOptions {
  content?: Content;
  /** 临时换一套声音（家长中心的「试听」）；不传 = 设置里选的 */
  voiceId?: string;
  /** true = 普通操作触发的朗读，题干朗读期间让路 */
  action?: boolean;
  /** true = 立即打断当前朗读，优先播放本次最新选择（用于入口选项与点击切换） */
  interrupt?: boolean;
  playback?: Playback;
  /**
   * 按逻辑语音 id 或动态拼接计划点播时，这里是要播的物理片段列表，不再按文本查；
   * 同一句英文在两个功能里读法不同时（挂钟 / 茶会）各播各的。不传 = 按文本查语音目录。
   */
  clips?: string[];
}

/** 预加载器提供的「从缓存播放」接口 */
export interface ClipSource {
  clipUrl(path: string, version: string): Promise<string | null>;
  clipBytes(path: string, version: string, expectedBytes?: number): Promise<ArrayBuffer | null>;
  invalidate(path: string, version: string): Promise<void>;
  store(path: string, version: string, bytes: ArrayBuffer): Promise<void>;
  release(url: string): void;
}

/** 回退 HTMLAudioElement 拼句时的间隔（毫秒） */
const FALLBACK_GAP_MS = 32;
/** Web Audio 静音裁剪后保留的自然气口与段间微间隙（秒） */
export const NATURAL_BREATH_PAD_SEC = 0.025;
const SEAM_GAP_SEC = 0.02;
const SILENCE_THRESHOLD = 0.008; // ≈ -42 dB
const MAX_DECODED_CACHE = 120;
/** 设备语音迟迟不出声（被系统策略拦住、语音列表是空的）时，多久算失败 */
const SYSTEM_START_TIMEOUT_MS = 4000;

/**
 * 纯函数：计算音频采样首尾有效区间，裁剪首尾静默并保留约 25ms 自然气口（供单测与 Web Audio 串播共用）。
 */
export function computeTrimmedAudioBounds(
  samples: Float32Array,
  sampleRate: number,
  opts?: { threshold?: number; padSec?: number },
): { offsetSec: number; durationSec: number } {
  const totalLen = samples.length;
  const totalSec = sampleRate > 0 ? totalLen / sampleRate : 0;
  if (totalLen === 0 || sampleRate <= 0 || totalSec <= 0.08) {
    return { offsetSec: 0, durationSec: totalSec };
  }
  const threshold = opts?.threshold ?? SILENCE_THRESHOLD;
  const padSamples = Math.round((opts?.padSec ?? NATURAL_BREATH_PAD_SEC) * sampleRate);

  let first = -1;
  for (let i = 0; i < totalLen; i++) {
    if (Math.abs(samples[i]) >= threshold) {
      first = i;
      break;
    }
  }
  if (first < 0) {
    return { offsetSec: 0, durationSec: totalSec };
  }

  let last = totalLen - 1;
  for (let i = totalLen - 1; i >= first; i--) {
    if (Math.abs(samples[i]) >= threshold) {
      last = i;
      break;
    }
  }

  const startSample = Math.max(0, first - padSamples);
  const endSample = Math.min(totalLen, last + 1 + padSamples);
  const offsetSec = startSample / sampleRate;
  const durationSec = Math.max(0.04, (endSample - startSample) / sampleRate);
  return { offsetSec, durationSec: Math.min(totalSec - offsetSec, durationSec) };
}

export class VoiceEngine {
  private enabled = true;
  private voiceEn: string = SYSTEM_VOICE;
  private fallback = true;
  private base = '';
  private priorityUntil = 0;
  private revision = 0;
  private docRevision = 0;
  private stopCurrent: (() => void) | null = null;
  private clips: ClipSource | null = null;
  private downloadingPack: string | null = null;
  private systemVoices: SpeechSynthesisVoice[] = [];
  private audioCtxProvider: (() => AudioContext | null) | null = null;
  private decodedCache = new Map<string, AudioBuffer>();
  /** 52 号 R05：真实播放开始/结束/取消的全局观察者（驱动天气/工具声闪避） */
  private playbackObserver: ((active: boolean) => void) | null = null;
  private speakingActive = false;

  constructor() {
    if (typeof speechSynthesis === 'undefined') return;
    const load = () => { this.systemVoices = speechSynthesis.getVoices(); };
    load();
    if (typeof speechSynthesis.addEventListener === 'function') speechSynthesis.addEventListener('voiceschanged', load);
  }

  configure(options: { voice: boolean; voiceEn: string; voiceFallback?: boolean }): void {
    this.enabled = options.voice;
    this.voiceEn = options.voiceEn;
    this.fallback = options.voiceFallback !== false;
    if (!options.voice) this.stop();
  }

  setBase(base: string): void {
    this.base = base;
  }

  /** 注入共享 AudioEngine 的 AudioContext（绝不创建第二个 AudioContext） */
  setAudioContextProvider(provider: (() => AudioContext | null) | null): void {
    this.audioCtxProvider = provider;
  }

  /** 注册真实朗读播放态变化监听（started → true；ended / failed / stop → false） */
  setPlaybackObserver(observer: ((active: boolean) => void) | null): void {
    this.playbackObserver = observer;
  }

  private setSpeakingActive(active: boolean): void {
    if (this.speakingActive === active) return;
    this.speakingActive = active;
    this.playbackObserver?.(active);
  }

  /** 预加载器接进来之后，播放优先读缓存里的音频（不再联网） */
  setClipSource(source: ClipSource | null): void {
    this.clips = source;
  }

  setDownloadingPack(voiceId: string | null): void {
    this.downloadingPack = voiceId;
  }

  getDownloadingPack(): string | null {
    return this.downloadingPack;
  }

  /** 朗读声音来自哪里：file = 至少有一套声音包可用；system = 设备自带语音；none = 都没有 */
  available(content: Content): 'file' | 'system' | 'none' {
    if (content.voices().length) return 'file';
    if (typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined') return 'system';
    return 'none';
  }

  private nextDocRevision(): number {
    const domRev = typeof document !== 'undefined'
      ? Number(document.documentElement?.dataset?.voiceRevision ?? '0') || 0
      : 0;
    nextVoiceDocRevision = Math.max(nextVoiceDocRevision, domRev) + 1;
    return nextVoiceDocRevision;
  }

  private syncDocRevision(docRev: number): void {
    if (typeof document === 'undefined' || !document.documentElement?.dataset) return;
    const ds = document.documentElement.dataset;
    ds.voiceRevision = String(docRev);
    delete ds.lastClip;
    delete ds.lastClipRev;
    delete ds.lastClipIndex;
    delete ds.lastClipCount;
  }

  private markClipPlayed(token: number, docRev: number, assetId: string, index: number, total: number): void {
    if (this.revision !== token) return;
    if (typeof document === 'undefined' || !document.documentElement?.dataset) return;
    const ds = document.documentElement.dataset;
    const activeDocRev = Number(ds.voiceRevision ?? '0') || 0;
    if (activeDocRev > docRev) return;
    ds.voiceRevision = String(docRev);
    ds.lastClip = assetId;
    ds.lastClipRev = String(docRev);
    ds.lastClipIndex = String(index);
    ds.lastClipCount = String(total);
  }

  /** 跨门户切场景保留当前播放中的语音时调用：仅清除题干优先级压制，不打断正在播放的音频 */
  clearPriority(): void {
    this.priorityUntil = 0;
  }

  /** 当前是否正在加载或播放朗读音频 */
  isSpeaking(): boolean {
    return this.speakingActive || this.stopCurrent !== null;
  }

  /** The caller may cancel its own utterance only. A later instruction takes priority. */
  speakWhenIdle(text: string, options: SpeakOptions): (() => void) | null {
    if (!this.enabled || this.isSpeaking() || Date.now() < this.priorityUntil) return null;
    return this.speakOwned(text, { ...options, action: true, interrupt: false });
  }

  /** Cancel only the utterance started by this call, never one started by a nested or later callback. */
  speakOwned(text: string, options: SpeakOptions): () => void {
    const before = this.revision;
    this.speak(text, 'en-US', options);
    const owner = this.revision;
    return () => {
      if (owner === before + 1 && owner === this.revision) this.stop();
    };
  }

  stop(): void {
    this.priorityUntil = 0;
    this.revision++;
    this.docRevision = this.nextDocRevision();
    this.syncDocRevision(this.docRevision);
    this.stopCurrent?.();
    this.stopCurrent = null;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    this.setSpeakingActive(false);
  }

  /** 这段英文能不能读出来：当前声音包里有它的全部片段，或者开着兜底且设备有英语语音 */
  canSpeakEnglish(content: Content, text: string, clips?: string[]): boolean {
    if (!this.enabled) return false;
    if (this.speechPack(content, text, this.voiceEn, clips)) return true;
    return this.fallback && this.pickEnglishVoice(content, this.voiceEn) !== null;
  }

  /** 同一句话只用一套离线录音。设备兜底设置独立，家长选择本身保持不变。 */
  private speechPack(content: Content, text: string, chosen: string, clips?: string[]): string | null {
    if (this.hasClip(content, text, chosen, clips)) return chosen;
    if (chosen === 'cori-bright' && this.hasClip(content, text, 'maisie', clips)) return 'maisie';
    return null;
  }

  /** 这段英文在指定声音包里是否每一段都已入库；给了 clips（按逻辑语音 id 点播）就不按文本查 */
  hasClip(content: Content, text: string, voiceId = this.voiceEn, clips?: string[]): boolean {
    if (voiceId === SYSTEM_VOICE) return false;
    const parts = clips ?? content.voicePlan(text);
    if (!parts?.length) return false;
    return parts.every((id) => {
      const entry = content.assets.get(`voice.${voiceId}.${id}`);
      return entry?.type === 'audio' && entry.status === 'ready' && Boolean(entry.path);
    });
  }

  /**
   * 朗读一段英文。优先用声音包里的离线音频（整句或片段拼接），没有或失败时按设置退回设备自带英语语音。
   * 同一时刻只有一段在读：新的朗读会打断旧的；被新朗读打断的回调不会触发。
   * 强制纯英文朗读：若文本不含英文字母或非英语请求，直接跳过且绝不触发中文 TTS。
   */
  speak(text: string, lang: 'en-US' = 'en-US', options: SpeakOptions = {}): void {
    const { content, voiceId, action = false, interrupt = false, playback, clips } = options;
    if (!this.enabled || !text || lang !== 'en-US' || !/[A-Za-z0-9]/.test(text) || (action && !interrupt && Date.now() < this.priorityUntil)) {
      if (text && (!/[A-Za-z0-9]/.test(text) || lang !== 'en-US')) playback?.failed();
      else playback?.ended?.();
      return;
    }
    this.stop();
    const token = this.revision;
    const docRev = this.docRevision;
    if (!action) this.priorityUntil = Date.now() + Math.max(2500, Math.min(15000, text.length * 120));
    const finish = () => {
      if (this.revision === token) {
        this.priorityUntil = 0;
        this.stopCurrent = null;
        this.setSpeakingActive(false);
        playback?.ended?.();
      }
    };
    const started = () => {
      if (this.revision === token) {
        this.setSpeakingActive(true);
        playback?.started();
      }
    };
    const failed = () => {
      if (this.revision === token) {
        this.priorityUntil = 0;
        this.stopCurrent = null;
        this.setSpeakingActive(false);
        playback?.failed();
      }
    };
    const chosen = voiceId ?? this.voiceEn;
    const useSystem = () => {
      if (chosen !== SYSTEM_VOICE && !this.fallback) { failed(); return; }
      this.systemSpeak(text, content, chosen, finish, started, failed);
    };
    // 52 号 R05：即使默认声包仍在后台预取整包，只要目标片段在清单里已 ready 仍可按需读取/缓存播放，不整包门禁跳过
    if (chosen !== SYSTEM_VOICE && content) {
      const parts = clips ?? content.voicePlan(text);
      const pack = parts && this.speechPack(content, text, chosen, parts);
      if (pack && parts) {
        const entries = parts.map(id => content.assets.get(`voice.${pack}.${id}`)!);
        this.playSequence(entries, token, docRev, finish, started, useSystem);
        return;
      }
    }
    useSystem();
  }

  /**
   * 依次播放一段或多段离线音频：
   * - 多段动态拼句在支持 Web Audio 时使用共享 AudioContext 解码、静音裁剪（保留 ~25ms 气口）并背靠背无缝调度；
   * - 单段或不支持 Web Audio 时使用 HTMLAudioElement，并按真实 ended 事件触发结束回调。
   */
  private playSequence(entries: ManifestEntry[], token: number, docRev: number, finish: () => void, started: () => void, onFail: () => void): void {
    const ctx = entries.length > 1 ? this.audioCtxProvider?.() ?? null : null;
    if (ctx && typeof ctx.decodeAudioData === 'function' && ctx.state === 'running') {
      void this.playGaplessWebAudio(ctx, entries, token, docRev, finish, started, () => {
        if (this.revision === token) {
          this.playHtmlAudioSequence(entries, token, docRev, finish, started, onFail);
        }
      });
      return;
    }
    this.playHtmlAudioSequence(entries, token, docRev, finish, started, onFail);
  }

  private async decodeEntry(ctx: AudioContext, entry: ManifestEntry): Promise<AudioBuffer | null> {
    if (!entry.path) return null;
    const version = clipVersion(entry);
    const cacheKey = `${entry.assetId}:${version}`;
    const cached = this.decodedCache.get(cacheKey);
    if (cached) return cached;

    let rawBytes: ArrayBuffer | null = null;
    let fromNetwork = false;
    if (this.clips) {
      rawBytes = await this.clips.clipBytes(entry.path, version, entry.bytes ?? 0);
    }
    if (!rawBytes && typeof fetch === 'function') {
      const res = await fetch(`${this.base}${entry.path}?v=${encodeURIComponent(version)}`);
      if (!res.ok) return null;
      rawBytes = await res.arrayBuffer();
      if (entry.bytes && rawBytes.byteLength !== entry.bytes) return null;
      fromNetwork = true;
    }
    if (!rawBytes) return null;
    let buf: AudioBuffer;
    try {
      buf = await ctx.decodeAudioData(rawBytes.slice(0));
    } catch {
      // 缓存里的这一段坏了：作废它，下次用到时只重取这一段（43 号 H03 定向恢复）
      await this.clips?.invalidate(entry.path, version);
      return null;
    }
    if (fromNetwork) await this.clips?.store(entry.path, version, rawBytes);
    if (this.decodedCache.size >= MAX_DECODED_CACHE) {
      const firstKey = this.decodedCache.keys().next().value;
      if (firstKey) this.decodedCache.delete(firstKey);
    }
    this.decodedCache.set(cacheKey, buf);
    return buf;
  }

  private async playGaplessWebAudio(
    ctx: AudioContext,
    entries: ManifestEntry[],
    token: number,
    docRev: number,
    finish: () => void,
    started: () => void,
    onFallbackHtml: () => void,
  ): Promise<void> {
    const activeNodes: AudioBufferSourceNode[] = [];
    const timers: number[] = [];
    let halted = false;
    const halt = () => {
      halted = true;
      for (const t of timers) globalThis.clearTimeout(t);
      timers.length = 0;
      for (const n of activeNodes) {
        try {
          n.onended = null;
          n.stop();
          n.disconnect();
        } catch {
          /* already stopped */
        }
      }
      activeNodes.length = 0;
    };
    this.stopCurrent = halt;

    try {
      const buffers = await Promise.all(entries.map((e) => this.decodeEntry(ctx, e)));
      if (halted || this.revision !== token) return;
      if (buffers.some((b) => !b)) {
        halt();
        onFallbackHtml();
        return;
      }

      let cursor = ctx.currentTime + 0.015;
      const startBase = cursor;
      for (let i = 0; i < entries.length; i++) {
        const buf = buffers[i]!;
        const entry = entries[i];
        const ch0 = buf.getChannelData(0);
        const { offsetSec, durationSec } = computeTrimmedAudioBounds(ch0, buf.sampleRate);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        const scheduledAt = cursor;
        src.start(scheduledAt, offsetSec, durationSec);
        activeNodes.push(src);

        const delayMs = Math.max(0, Math.round((scheduledAt - startBase) * 1000));
        if (i > 0) {
          timers.push(
            globalThis.setTimeout(() => {
              if (halted || this.revision !== token) return;
              this.markClipPlayed(token, docRev, entry.assetId, i, entries.length);
            }, delayMs) as unknown as number,
          );
        }

        if (i === entries.length - 1) {
          src.onended = () => {
            if (halted || this.revision !== token) return;
            halt();
            finish();
          };
        }
        cursor += durationSec + SEAM_GAP_SEC;
      }
      this.markClipPlayed(token, docRev, entries[0].assetId, 0, entries.length);
      started();
    } catch {
      if (!halted && this.revision === token) {
        halt();
        onFallbackHtml();
      }
    }
  }

  private playHtmlAudioSequence(entries: ManifestEntry[], token: number, docRev: number, finish: () => void, started: () => void, onFail: () => void): void {
    let index = 0;
    let current: HTMLAudioElement | null = null;
    let objectUrl: string | null = null;
    let timer = 0;
    let ended = false;
    const release = () => {
      if (!objectUrl) return;
      this.clips?.release(objectUrl);
      objectUrl = null;
    };
    const halt = () => {
      ended = true;
      globalThis.clearTimeout(timer);
      const clip = current;
      current = null;
      if (clip) {
        clip.pause();
        // 这一段还没加载完就被打断（新的朗读、切场景、关弹窗）：先把它正在进行的加载中止掉，再回收它的 object URL。
        // 不中止就回收，浏览器还在取这个地址，控制台会报「Failed to load resource: net::ERR_FILE_NOT_FOUND」。
        clip.removeAttribute('src');
        clip.load();
      }
      release();
    };
    const fail = () => {
      if (ended || this.revision !== token) return;
      halt();
      onFail();
    };
    const next = () => {
      if (ended || this.revision !== token) return;
      if (index >= entries.length) { halt(); finish(); return; }
      const entryIndex = index;
      const entry = entries[index++];
      const version = clipVersion(entry);
      const url = entry.path ? this.clips?.clipUrl(entry.path, version) : null;
      void Promise.resolve(url).then((cached) => {
        if (ended || this.revision !== token) { if (cached) this.clips?.release(cached); return; }
        const clip = new Audio(cached ?? `${this.base}${entry.path}?v=${encodeURIComponent(version)}`);
        if (cached) objectUrl = cached;
        current = clip;
        clip.addEventListener('ended', () => {
          if (ended || this.revision !== token || current !== clip) return;
          release();
          if (index >= entries.length) {
            halt();
            finish();
          } else {
            timer = globalThis.setTimeout(next, FALLBACK_GAP_MS) as unknown as number;
          }
        }, { once: true });
        clip.addEventListener('error', () => {
          if (ended || this.revision !== token || current !== clip) return;
          if (cached && entry.path) void this.clips?.invalidate(entry.path, version);
          fail();
        }, { once: true });
        clip.play().then(() => {
          if (ended || this.revision !== token || current !== clip) return;
          this.markClipPlayed(token, docRev, entry.assetId, entryIndex, entries.length);
          if (entryIndex === 0) started();
        }, fail);
      }, fail);
    };
    this.stopCurrent = halt;
    next();
  }

  /**
   * 只用设备自带语音读一段英文（不查声音包）：给「在线语音连不上时的兜底」用。
   * 家长关掉语音，或关掉「系统语音兜底」时不读；文本里没有英文字母也不读。
   */
  speakSystemText(text: string, playback?: Playback): void {
    if (!this.enabled || !this.fallback || !text || !/[A-Za-z0-9]/.test(text)) {
      playback?.failed();
      return;
    }
    this.stop();
    const token = this.revision;
    this.systemSpeak(
      text,
      undefined,
      SYSTEM_VOICE,
      () => { if (this.revision === token) { this.stopCurrent = null; playback?.ended?.(); } },
      () => { if (this.revision === token) playback?.started(); },
      () => { if (this.revision === token) { this.stopCurrent = null; playback?.failed(); } },
    );
  }

  private systemSpeak(text: string, content: Content | undefined, chosen: string, finish: () => void, started: () => void, failed: () => void): void {
    this.stopCurrent?.();
    this.stopCurrent = null;
    if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') { failed(); return; }
    const voice = this.pickEnglishVoice(content, chosen);
    if (!voice) { failed(); return; }
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = voice.lang;
      u.voice = voice;
      u.rate = 0.86;
      u.pitch = 1;
      let watchdog = globalThis.setTimeout(failed, SYSTEM_START_TIMEOUT_MS);
      const clear = () => globalThis.clearTimeout(watchdog);
      u.onstart = () => { clear(); started(); };
      u.onend = () => { clear(); finish(); };
      u.onerror = () => { clear(); failed(); };
      speechSynthesis.speak(u);
      this.stopCurrent = () => { clear(); speechSynthesis.cancel(); };
    } catch {
      failed();
    }
  }

  /** 英语的设备语音：先和声音包同地区（en-GB），再 en-US，最后任意英语；都听同一个地区的声音更一致 */
  private pickEnglishVoice(content: Content | undefined, chosen: string): SpeechSynthesisVoice | null {
    const preferred = content?.voice(chosen)?.lang ?? 'en-GB';
    return this.pickVoice(preferred) ?? (preferred !== 'en-US' ? this.pickVoice('en-US') : null) ?? this.pickVoice('en');
  }

  private pickVoice(lang: string): SpeechSynthesisVoice | null {
    const wanted = lang.toLowerCase();
    const short = wanted.split('-')[0];
    if (short !== 'en') return null;
    const available = typeof speechSynthesis === 'undefined' ? this.systemVoices : speechSynthesis.getVoices();
    const local = (available.length ? available : this.systemVoices).filter((voice) => voice.localService);
    const same = local.filter((voice) => voice.lang.toLowerCase() === wanted);
    const family = local.filter((voice) => voice.lang.toLowerCase().startsWith('en'));
    const pool = same.length ? same : family;
    return pool.find((voice) => /samantha|zira|aria|karen|serena/i.test(voice.name)) ?? pool[0] ?? null;
  }
}
