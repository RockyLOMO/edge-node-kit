/**
 * Web Audio 合成音效与八音盒背景乐。除了小伙伴的叫声（预先生成的音频文件，素材清单里的 sfx.pet-*）之外没有音频文件。
 * 浏览器要求先有用户操作才能出声：第一次 pointerdown 时调用 unlock()。
 */

import type { PetKind } from '../../core/types';
import type { WeatherFxPlan } from '../../core/scene/weather/weatherFx';

/** 50 号补充 #5：雨雪 / 晨雾低音量环境白噪音模式 */
export type WeatherAmbientMode = 'off' | 'rain1' | 'rain2' | 'rain3' | 'snow' | 'fog';

export const WEATHER_AMBIENT_STORAGE_KEY = 'xw:weather-ambient-sound';

export function weatherAmbientModeOf(plan: Pick<WeatherFxPlan, 'rain' | 'snow' | 'fog' | 'morningFog'>): WeatherAmbientMode {
  if (plan.rain) return plan.rain.count > 88 ? 'rain3' : plan.rain.count > 44 ? 'rain2' : 'rain1';
  if (plan.snow) return 'snow';
  if (plan.fog > 0 || plan.morningFog > 0) return 'fog';
  return 'off';
}

const WEATHER_AMBIENT_PROFILE: Readonly<Record<Exclude<WeatherAmbientMode, 'off'>, { filter: BiquadFilterType; freq: number; q: number; gain: number }>> = {
  rain1: { filter: 'bandpass', freq: 1450, q: 0.55, gain: 0.022 },
  rain2: { filter: 'bandpass', freq: 1200, q: 0.5, gain: 0.036 },
  rain3: { filter: 'bandpass', freq: 1050, q: 0.45, gain: 0.05 },
  snow: { filter: 'lowpass', freq: 480, q: 0.7, gain: 0.02 },
  fog: { filter: 'lowpass', freq: 360, q: 0.7, gain: 0.015 },
};

function readWeatherAmbientPref(): boolean {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(WEATHER_AMBIENT_STORAGE_KEY) !== 'off' : true;
  } catch {
    return true;
  }
}

const NOTE: Record<string, number> = {};
const NAMES = ['C', 'Cs', 'D', 'Ds', 'E', 'F', 'Fs', 'G', 'Gs', 'A', 'As', 'B'];
for (let octave = 2; octave <= 6; octave++) {
  NAMES.forEach((name, i) => {
    NOTE[`${name}${octave}`] = 440 * Math.pow(2, (octave - 4) + (i - 9) / 12);
  });
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private soundOn = true;
  private bgmOn = true;
  private bgmTimer: number | null = null;
  private songTimer: number | null = null;
  private songStopAt = 0;
  private lastSongIdx = -1;
  private nextNoteAt = 0;
  private step = 0;
  private unlocked = false;
  /** 每种小伙伴的叫声地址（带版本号） */
  private petCallUrls = new Map<PetKind, string>();
  /** 已经解码好的叫声；null = 下载过但没成功，之后一直用合成提示音 */
  private petCallBuffers = new Map<PetKind, AudioBuffer | null>();
  /** 持续水流声实例表（按源键去重，切场景/静音自动释放） */
  private waterLoops = new Map<string, { src: AudioBufferSourceNode; gain: GainNode }>();
  /** 50 号补充 #5：雨雪 / 晨雾环境白噪音循环（复用同一 AudioContext，朗读时自动闪避） */
  private weatherAmbientOn = readWeatherAmbientPref();
  private weatherAmbientMode: WeatherAmbientMode = 'off';
  private weatherAmbientDucked = false;
  private speechDuckActive = false;
  private weatherDuckTimer: number | null = null;
  private weatherLoop: { src: AudioBufferSourceNode; filter: BiquadFilterNode; gain: GainNode } | null = null;
  /** 52 号：美容院洗头/吹风工具柔和环境声（低于英语朗读，离场或静音时清理） */
  private toolLoops = new Map<string, { src: AudioBufferSourceNode; gain: GainNode; baseGain: number }>();

  configure(options: { sound: boolean; bgm: boolean }): void {
    this.soundOn = options.sound;
    this.bgmOn = options.bgm;
    if (!options.sound) {
      this.stopWaterLoop();
      this.stopToolLoop();
      this.stopWeatherAmbientLoop();
    } else if (this.unlocked && this.weatherAmbientOn && this.weatherAmbientMode !== 'off') {
      this.syncWeatherAmbientLoop();
    }
    if (!options.sound || !options.bgm) this.stopBgm();
    else if (this.unlocked && this.bgmOn) this.startBgm();
  }

  /** 供 VoiceEngine 复用的单一 AudioContext（绝不创建第二个 AudioContext） */
  getContext(): AudioContext | null {
    return this.getCtx();
  }

  private getCtx(): AudioContext | null {
    if (!this.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.ctx = new Ctor();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.9;
        this.master.connect(this.ctx.destination);
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => undefined);
    return this.ctx;
  }

  /** 在第一次用户操作（尤其是启动页 Start Game）时调用；播放 1 帧静音预热 iPad Safari 音频并允许背景乐 */
  unlock(): void {
    const c = this.getCtx();
    if (c && !this.unlocked) {
      try {
        const silent = c.createBuffer(1, 1, 22050);
        const src = c.createBufferSource();
        src.buffer = silent;
        src.connect(c.destination);
        src.start(0);
      } catch {
        /* 静音预热失败不影响后续播放 */
      }
    }
    if (this.unlocked) return;
    this.unlocked = true;
    if (this.soundOn && this.bgmOn) this.startBgm();
    if (this.soundOn && this.weatherAmbientOn && this.weatherAmbientMode !== 'off') this.syncWeatherAmbientLoop();
  }

  private tone(freq: number, at: number, duration: number, type: OscillatorType, gainVal: number): void {
    if (!this.soundOn) return;
    const c = this.getCtx();
    if (!c || !this.master) return;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, at);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(gainVal, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(at);
    osc.stop(at + duration + 0.03);
  }

  /** 换装 / 化妆：竖琴星光琶音 */
  sparkle(): void {
    const c = this.getCtx();
    if (!c) return;
    const now = c.currentTime;
    [NOTE.C5, NOTE.E5, NOTE.G5, NOTE.B5, NOTE.C6].forEach((f, i) => this.tone(f, now + i * 0.055, 0.28, 'triangle', 0.1));
  }

  /** 每种小伙伴的叫声地址（带版本号：文件变了地址也变，不会读到旧缓存）。清单里没有的伙伴不设，一直用合成提示音 */
  setPetCallUrl(kind: PetKind, url: string): void {
    this.petCallUrls.set(kind, url);
  }

  /**
   * 小伙伴叫：优先播放真实叫声（素材清单里的 sfx.pet-*，第一次用到时才下载并解码）；
   * 还没准备好、下载或解码失败、清单里没有这一种时，用原来的合成提示音。
   */
  petCall(kind: PetKind): void {
    if (!this.soundOn || !this.unlocked) return;
    const c = this.getCtx();
    if (!c || !this.master) return;
    const buffer = this.petCallBuffers.get(kind);
    if (buffer) {
      // 接在总音量上：跟着「音效」开关和暂停一起走
      const source = c.createBufferSource();
      source.buffer = buffer;
      source.connect(this.master);
      source.start();
      return;
    }
    this.petCallTone(kind);
    const url = this.petCallUrls.get(kind);
    // 只下载一次：成功或失败都记下来，断网时不会每次叫都去请求
    if (url && !this.petCallBuffers.has(kind)) {
      this.petCallBuffers.set(kind, null);
      void this.loadPetCall(c, kind, url);
    }
  }

  /** 原来的合成提示音（几段正弦 / 三角波） */
  private petCallTone(kind: PetKind): void {
    const c = this.getCtx();
    if (!c) return;
    const notes = { cat: [570, 710, 510], dog: [230, 310, 230], rabbit: [740, 920], duck: [370, 290, 340, 270] }[kind];
    const tone = kind === 'duck' || kind === 'dog' ? 'triangle' : 'sine';
    notes.forEach((frequency, i) => this.tone(frequency, c.currentTime + i * 0.095, 0.12, tone, 0.085));
  }

  /** 下载并解码一段叫声；成功后才替换合成提示音，失败就保持 null */
  private async loadPetCall(ctx: AudioContext, kind: PetKind, url: string): Promise<void> {
    try {
      const response = await fetch(url);
      if (!response.ok) return;
      const bytes = await response.arrayBuffer();
      const decoded = await new Promise<AudioBuffer | null>((resolve) => ctx.decodeAudioData(bytes, resolve, () => resolve(null)));
      if (decoded) this.petCallBuffers.set(kind, decoded);
    } catch {
      // 断网或文件损坏：保持 null，继续用合成提示音
    }
  }

  /** Q 弹泡泡音 */
  pop(): void {
    const c = this.getCtx();
    if (!c || !this.soundOn || !this.master) return;
    const now = c.currentTime;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(380, now);
    osc.frequency.exponentialRampToValueAtTime(760, now + 0.11);
    gain.gain.setValueAtTime(0.15, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.14);
  }

  /** 收银叮咚 */
  coin(): void {
    const c = this.getCtx();
    if (!c) return;
    const now = c.currentTime;
    this.tone(NOTE.E6, now, 0.14, 'sine', 0.13);
    this.tone(NOTE.B6, now + 0.09, 0.34, 'sine', 0.14);
  }

  /** 任务完成：欢快的小号角 */
  fanfare(): void {
    const c = this.getCtx();
    if (!c) return;
    const now = c.currentTime;
    [
      [NOTE.C5, 0, 0.14],
      [NOTE.E5, 0.11, 0.14],
      [NOTE.G5, 0.22, 0.16],
      [NOTE.C6, 0.35, 0.45],
    ].forEach(([f, t, d]) => this.tone(f, now + t, d, 'triangle', 0.14));
  }

  /** 温柔的木鱼低音：答错时用，绝不刺耳 */
  gentle(): void {
    const c = this.getCtx();
    if (!c) return;
    const now = c.currentTime;
    this.tone(320, now, 0.15, 'sine', 0.11);
    this.tone(270, now + 0.11, 0.2, 'sine', 0.1);
  }

  click(): void {
    const c = this.getCtx();
    if (!c) return;
    this.tone(620, c.currentTime, 0.06, 'sine', 0.06);
  }

  page(): void {
    const c = this.getCtx();
    if (!c) return;
    const now = c.currentTime;
    this.tone(NOTE.G5, now, 0.09, 'triangle', 0.06);
    this.tone(NOTE.C6, now + 0.07, 0.14, 'triangle', 0.06);
  }

  camera(): void {
    const c = this.getCtx();
    if (!c || !this.soundOn || !this.master) return;
    const now = c.currentTime;
    const len = Math.floor(c.sampleRate * 0.06);
    const buffer = c.createBuffer(1, len, c.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = c.createBufferSource();
    const gain = c.createGain();
    gain.gain.value = 0.12;
    src.buffer = buffer;
    src.connect(gain);
    gain.connect(this.master);
    src.start(now);
    this.tone(NOTE.C6, now + 0.1, 0.2, 'triangle', 0.09);
  }

  /** 小哈欠：休息提醒 */
  yawn(): void {
    const c = this.getCtx();
    if (!c) return;
    const now = c.currentTime;
    [NOTE.E5, NOTE.D5, NOTE.C5, NOTE.G4].forEach((f, i) => this.tone(f, now + i * 0.22, 0.36, 'sine', 0.09));
  }

  private sfxVolume = 0.85;
  private bgmVolume = 0.55;

  setSfxVolume(v: number): void {
    this.sfxVolume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.soundOn ? 0.55 * this.sfxVolume : 0, this.ctx.currentTime, 0.02);
    }
  }

  setBgmVolume(v: number): void {
    this.bgmVolume = Math.max(0, Math.min(1, v));
  }

  getBgmVolume(): number {
    return this.bgmVolume;
  }

  getSfxVolume(): number {
    return this.sfxVolume;
  }

  /** 马桶冲水拟真水流漩涡音效（Doc 38 M2 §5.1 / T10，Web Audio 过滤白噪+低频漩涡+把手轻响，约 1.35s） */
  toiletFlush(): void {
    if (!this.soundOn) return;
    const c = this.getCtx();
    if (!c || !this.master) return;
    if (c.state === 'suspended') void c.resume().catch(() => {});
    const now = c.currentTime;
    const dur = 1.35;
    // 把手按下轻响
    this.tone(420, now, 0.045, 'triangle', 0.14);
    const len = Math.floor(c.sampleRate * dur);
    const buffer = c.createBuffer(1, len, c.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.sin(Math.min(1, t * 4.5) * Math.PI * 0.5) * Math.pow(1 - t, 0.75);
      data[i] = (Math.random() * 2 - 1) * env;
    }
    const src = c.createBufferSource();
    src.buffer = buffer;
    const filter = c.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1250, now);
    filter.frequency.exponentialRampToValueAtTime(320, now + dur * 0.88);
    filter.Q.value = 0.85;
    const gain = c.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.46, now + 0.12);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.master);
    src.start(now);
    src.stop(now + dur + 0.04);

    // 低频水流漩涡共鸣
    const swirl = c.createOscillator();
    swirl.type = 'sine';
    swirl.frequency.setValueAtTime(210, now + 0.06);
    swirl.frequency.exponentialRampToValueAtTime(88, now + dur * 0.9);
    const swirlGain = c.createGain();
    swirlGain.gain.setValueAtTime(0.001, now + 0.06);
    swirlGain.gain.linearRampToValueAtTime(0.16, now + 0.22);
    swirlGain.gain.exponentialRampToValueAtTime(0.001, now + dur * 0.95);
    swirl.connect(swirlGain);
    swirlGain.connect(this.master);
    swirl.start(now + 0.06);
    swirl.stop(now + dur);
  }

  /** 开启柔和循环流水声（浴缸放水/台盆流水，同一 key 自动防叠音；静音/离场务必 stopWaterLoop） */
  startWaterLoop(key = 'bathtub'): void {
    if (!this.soundOn) return;
    if (this.waterLoops.has(key)) return;
    const c = this.getCtx();
    if (!c || !this.master) return;
    const dur = 1.6;
    const len = Math.floor(c.sampleRate * dur);
    const buffer = c.createBuffer(1, len, c.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * 0.55;
    }
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const filter = c.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 820;
    filter.Q.value = 0.9;
    const gain = c.createGain();
    const now = c.currentTime;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.09, now + 0.2);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.master);
    src.start(now);
    this.waterLoops.set(key, { src, gain });
  }

  /** 停止指定或全部持续流水声（切场景/关水/满水/静音自动清理，不泄漏 Web Audio 节点） */
  stopWaterLoop(key?: string): void {
    const targets = key ? (this.waterLoops.has(key) ? [[key, this.waterLoops.get(key)!] as const] : []) : [...this.waterLoops.entries()];
    for (const [k, entry] of targets) {
      this.waterLoops.delete(k);
      try {
        const c = this.ctx;
        if (c) {
          const now = c.currentTime;
          entry.gain.gain.cancelScheduledValues(now);
          entry.gain.gain.setValueAtTime(Math.max(0.001, entry.gain.gain.value), now);
          entry.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
          entry.src.stop(now + 0.14);
        } else {
          entry.src.stop();
        }
      } catch {
        /* ignore already stopped */
      }
    }
  }

  /** 设备级雨雪 / 晨雾环境白噪音开关（存 localStorage，不进角色存档） */
  getWeatherAmbientEnabled(): boolean {
    return this.weatherAmbientOn;
  }

  setWeatherAmbientEnabled(enabled: boolean): void {
    this.weatherAmbientOn = enabled;
    try {
      window.localStorage.setItem(WEATHER_AMBIENT_STORAGE_KEY, enabled ? 'on' : 'off');
    } catch {
      /* 隐私窗口存不了也按当次会话生效 */
    }
    if (!enabled) this.stopWeatherAmbientLoop();
    else if (this.unlocked && this.soundOn && this.weatherAmbientMode !== 'off') this.syncWeatherAmbientLoop();
  }

  /** 当前场景需要的雨雪 / 晨雾背景白噪音模式（切场景或天气放晴传 'off'） */
  setWeatherAmbient(mode: WeatherAmbientMode): void {
    if (mode === this.weatherAmbientMode) return;
    this.weatherAmbientMode = mode;
    if (mode === 'off' || !this.soundOn || !this.weatherAmbientOn || !this.unlocked) {
      this.stopWeatherAmbientLoop();
      return;
    }
    this.syncWeatherAmbientLoop();
  }

  /** 52 号 R05：按真实语音播放生命周期控制环境音与工具声闪避（不再靠固定 2.6s 定时器） */
  setSpeechDuckActive(active: boolean): void {
    if (this.speechDuckActive === active) return;
    this.speechDuckActive = active;
    if (this.weatherDuckTimer !== null) {
      window.clearTimeout(this.weatherDuckTimer);
      this.weatherDuckTimer = null;
    }
    this.weatherAmbientDucked = active;
    this.applyWeatherAmbientGain();
    this.applyToolLoopGains();
  }

  /** 是否正处于语音闪避状态（供测试与诊断核对） */
  get isSpeechDucked(): boolean {
    return this.speechDuckActive || this.weatherAmbientDucked;
  }

  /** 开启美容院工具循环声（洗头水流 / 吹风机微风，复用同一 AudioContext，朗读时自动压低） */
  startToolLoop(key: string, kind: 'wash' | 'dryer' = 'wash'): void {
    if (!this.soundOn) return;
    if (this.toolLoops.has(key)) return;
    const c = this.getCtx();
    if (!c || !this.master) return;
    const dur = 1.6;
    const len = Math.floor(c.sampleRate * dur);
    const buffer = c.createBuffer(1, len, c.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * 0.4;
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const filter = c.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = kind === 'dryer' ? 620 : 940;
    filter.Q.value = kind === 'dryer' ? 1.1 : 0.85;
    const baseGain = kind === 'dryer' ? 0.045 : 0.055;
    const gain = c.createGain();
    const now = c.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(this.isSpeechDucked ? baseGain * 0.22 : baseGain, now + 0.16);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.master);
    src.start(now);
    this.toolLoops.set(key, { src, gain, baseGain });
  }

  stopToolLoop(key?: string): void {
    const targets = key ? (this.toolLoops.has(key) ? [[key, this.toolLoops.get(key)!] as const] : []) : [...this.toolLoops.entries()];
    for (const [k, entry] of targets) {
      this.toolLoops.delete(k);
      try {
        const c = this.ctx;
        if (c) {
          const now = c.currentTime;
          entry.gain.gain.cancelScheduledValues(now);
          entry.gain.gain.setValueAtTime(Math.max(0.0001, entry.gain.gain.value), now);
          entry.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
          entry.src.stop(now + 0.14);
        } else {
          entry.src.stop();
        }
      } catch {
        /* ignore already stopped */
      }
    }
  }

  private applyToolLoopGains(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const mul = this.isSpeechDucked ? 0.22 : 1;
    for (const entry of this.toolLoops.values()) {
      entry.gain.gain.cancelScheduledValues(now);
      entry.gain.gain.setTargetAtTime(entry.baseGain * mul, now, 0.15);
    }
  }

  /** 儿童英语朗读期间短暂压低环境白噪音，避免干扰听清发音（兼容保留） */
  duckWeatherAmbient(ms = 2600): void {
    if (!this.weatherLoop || !this.ctx) return;
    this.weatherAmbientDucked = true;
    this.applyWeatherAmbientGain();
    if (this.weatherDuckTimer !== null) window.clearTimeout(this.weatherDuckTimer);
    this.weatherDuckTimer = window.setTimeout(() => {
      this.weatherDuckTimer = null;
      this.weatherAmbientDucked = this.speechDuckActive;
      this.applyWeatherAmbientGain();
    }, ms);
  }

  private applyWeatherAmbientGain(): void {
    if (!this.weatherLoop || !this.ctx || this.weatherAmbientMode === 'off') return;
    const target = WEATHER_AMBIENT_PROFILE[this.weatherAmbientMode].gain * (this.isSpeechDucked ? 0.22 : 1);
    const now = this.ctx.currentTime;
    this.weatherLoop.gain.gain.cancelScheduledValues(now);
    this.weatherLoop.gain.gain.setTargetAtTime(target, now, 0.25);
  }

  private syncWeatherAmbientLoop(): void {
    if (this.weatherAmbientMode === 'off' || !this.soundOn || !this.weatherAmbientOn || !this.unlocked) {
      this.stopWeatherAmbientLoop();
      return;
    }
    const c = this.getCtx();
    if (!c || !this.master) return;
    const profile = WEATHER_AMBIENT_PROFILE[this.weatherAmbientMode];
    if (!this.weatherLoop) {
      // 3 秒粉红滤波白噪循环（复用同一 AudioContext，不新开音频通道）
      const dur = 3;
      const len = Math.floor(c.sampleRate * dur);
      const buffer = c.createBuffer(1, len, c.sampleRate);
      const data = buffer.getChannelData(0);
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.95 * b2 + white * 0.048;
        data[i] = (b0 + b1 + b2 + white * 0.14) * 0.35;
      }
      const src = c.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      const filter = c.createBiquadFilter();
      const gain = c.createGain();
      gain.gain.setValueAtTime(0.0001, c.currentTime);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.master);
      src.start(c.currentTime);
      this.weatherLoop = { src, filter, gain };
    }
    const now = c.currentTime;
    this.weatherLoop.filter.type = profile.filter;
    this.weatherLoop.filter.frequency.setTargetAtTime(profile.freq, now, 0.25);
    this.weatherLoop.filter.Q.setTargetAtTime(profile.q, now, 0.25);
    this.applyWeatherAmbientGain();
  }

  private stopWeatherAmbientLoop(): void {
    if (this.weatherDuckTimer !== null) {
      window.clearTimeout(this.weatherDuckTimer);
      this.weatherDuckTimer = null;
    }
    this.weatherAmbientDucked = false;
    const loop = this.weatherLoop;
    this.weatherLoop = null;
    if (!loop) return;
    try {
      if (this.ctx) {
        const now = this.ctx.currentTime;
        loop.gain.gain.cancelScheduledValues(now);
        loop.gain.gain.setValueAtTime(Math.max(0.0001, loop.gain.gain.value), now);
        loop.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
        loop.src.stop(now + 0.32);
      } else {
        loop.src.stop();
      }
    } catch {
      /* ignore already stopped */
    }
  }

  // ───────────── 八音盒背景乐：一段 16 拍的原创摇篮曲循环 ─────────────
  private static MELODY: Array<[string | null, number]> = [
    ['E5', 1], ['G5', 1], ['C6', 2], ['B5', 1], ['G5', 1], ['E5', 2],
    ['F5', 1], ['A5', 1], ['C6', 2], ['A5', 1], ['G5', 1], ['E5', 2],
    ['D5', 1], ['E5', 1], ['G5', 2], ['E5', 1], ['G5', 1], ['C6', 4],
    [null, 4],
  ];
  private static BASS = ['C3', 'C3', 'F3', 'C3', 'G3', 'C3'];

  startBgm(): void {
    if (this.bgmTimer !== null || !this.soundOn || !this.bgmOn || !this.unlocked) return;
    const c = this.getCtx();
    if (!c) return;
    this.nextNoteAt = c.currentTime + 0.2;
    this.step = 0;
    this.bgmTimer = window.setInterval(() => this.schedule(), 300);
    this.schedule();
  }

  stopBgm(): void {
    if (this.bgmTimer !== null) window.clearInterval(this.bgmTimer);
    this.bgmTimer = null;
  }

  private schedule(): void {
    const c = this.ctx;
    if (!c || !this.master || !this.soundOn || !this.bgmOn) return;
    const beat = 0.5;
    const now = c.currentTime;
    this.nextNoteAt = Math.max(this.nextNoteAt, now);
    while (this.nextNoteAt < now + 0.6) {
      const note = AudioEngine.MELODY[this.step % AudioEngine.MELODY.length];
      const [name, beats] = note;
      if (name) this.musicBox(NOTE[name], this.nextNoteAt, beats * beat);
      if (this.step % 8 === 0) {
        const bass = NOTE[AudioEngine.BASS[Math.floor(this.step / 8) % AudioEngine.BASS.length]];
        this.tone(bass, this.nextNoteAt, beat * 3.4, 'sine', 0.05);
        this.musicBox(bass * 2, this.nextNoteAt + beat * 2, beat * 2);
      }
      this.nextNoteAt += beats * beat;
      this.step += 1;
    }
  }

  private musicBox(freq: number, at: number, duration: number): void {
    const c = this.ctx;
    if (!c || !this.master) return;
    // 八音盒音色：基音 + 明亮的二次泛音，快速衰减
    const osc = c.createOscillator();
    const overtone = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'sine';
    overtone.type = 'sine';
    osc.frequency.value = freq;
    overtone.frequency.value = freq * 4;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.045, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + Math.min(duration * 1.6, 1.6));
    const overtoneGain = c.createGain();
    overtoneGain.gain.value = 0.12;
    osc.connect(gain);
    overtone.connect(overtoneGain);
    overtoneGain.connect(gain);
    gain.connect(this.master);
    osc.start(at);
    overtone.start(at);
    osc.stop(at + duration * 1.7);
    overtone.stop(at + duration * 1.7);
  }

  /** 英文常见儿歌片段（每首约 24–28 秒，播完一次自动结束） */
  private static readonly NURSERY_SONGS: Array<{ title: string; beatSec: number; notes: Array<[string | null, number]> }> = [
    {
      title: 'Castle in the Sky',
      beatSec: 0.42,
      notes: [
        ['A4', 0.5], ['B4', 0.5],
        ['C5', 1.5], ['B4', 0.5], ['C5', 1], ['E5', 1],
        ['B4', 3], ['E4', 1],
        ['A4', 1.5], ['G4', 0.5], ['A4', 1], ['C5', 1],
        ['G4', 3], ['E4', 0.5], ['E4', 0.5],
        ['F4', 1.5], ['E4', 0.5], ['F4', 0.5], ['C5', 1.5],
        ['E4', 2.5], ['C5', 0.5], ['C5', 0.5], ['C5', 0.5],
        ['B4', 1.5], ['F4', 0.5], ['F4', 1], ['B4', 1],
        ['B4', 3], ['A4', 0.5], ['B4', 0.5],
        ['C5', 1.5], ['B4', 0.5], ['C5', 1], ['E5', 1],
        ['B4', 3], ['E4', 0.5], ['E4', 0.5],
        ['A4', 1.5], ['G4', 0.5], ['A4', 1], ['C5', 1],
        ['G4', 3], ['E4', 1],
        ['F4', 1], ['C5', 0.5], ['B4', 1.5], ['C5', 1],
        ['D5', 1], ['E5', 0.5], ['C5', 2.5],
        ['C5', 0.5], ['B4', 0.5], ['A4', 1], ['B4', 1], ['G4', 1],
        ['A4', 3],
      ],
    },
    {
      title: 'Twinkle, Twinkle, Little Star',
      beatSec: 0.48,
      notes: [
        ['C5', 1], ['C5', 1], ['G5', 1], ['G5', 1], ['A5', 1], ['A5', 1], ['G5', 2],
        ['F5', 1], ['F5', 1], ['E5', 1], ['E5', 1], ['D5', 1], ['D5', 1], ['C5', 2],
        ['G5', 1], ['G5', 1], ['F5', 1], ['F5', 1], ['E5', 1], ['E5', 1], ['D5', 2],
        ['G5', 1], ['G5', 1], ['F5', 1], ['F5', 1], ['E5', 1], ['E5', 1], ['D5', 2],
        ['C5', 1], ['C5', 1], ['G5', 1], ['G5', 1], ['A5', 1], ['A5', 1], ['G5', 2],
        ['F5', 1], ['F5', 1], ['E5', 1], ['E5', 1], ['D5', 1], ['D5', 1], ['C5', 3],
      ],
    },
    {
      title: 'ABC Song',
      beatSec: 0.46,
      notes: [
        ['C5', 1], ['C5', 1], ['G5', 1], ['G5', 1], ['A5', 1], ['A5', 1], ['G5', 2],
        ['F5', 1], ['F5', 1], ['E5', 1], ['E5', 1], ['D5', 0.5], ['D5', 0.5], ['D5', 0.5], ['D5', 0.5], ['C5', 2],
        ['G5', 1], ['G5', 1], ['F5', 2], ['E5', 1], ['E5', 1], ['D5', 2],
        ['G5', 1], ['G5', 0.5], ['G5', 0.5], ['F5', 2], ['E5', 1], ['E5', 1], ['D5', 2],
        ['C5', 1], ['C5', 1], ['G5', 1], ['G5', 1], ['A5', 1], ['A5', 1], ['G5', 2],
        ['F5', 1], ['F5', 1], ['E5', 1], ['E5', 1], ['D5', 1], ['D5', 1], ['C5', 3],
      ],
    },
    {
      title: 'Mary Had a Little Lamb',
      beatSec: 0.44,
      notes: [
        ['E5', 1], ['D5', 1], ['C5', 1], ['D5', 1], ['E5', 1], ['E5', 1], ['E5', 2],
        ['D5', 1], ['D5', 1], ['D5', 2], ['E5', 1], ['G5', 1], ['G5', 2],
        ['E5', 1], ['D5', 1], ['C5', 1], ['D5', 1], ['E5', 1], ['E5', 1], ['E5', 1], ['E5', 1],
        ['D5', 1], ['D5', 1], ['E5', 1], ['D5', 1], ['C5', 4],
        ['E5', 1], ['D5', 1], ['C5', 1], ['D5', 1], ['E5', 1], ['E5', 1], ['E5', 2],
        ['D5', 1], ['D5', 1], ['E5', 1], ['D5', 1], ['C5', 4],
      ],
    },
    {
      title: 'Row, Row, Row Your Boat',
      beatSec: 0.45,
      notes: [
        ['C5', 1.5], ['C5', 1.5], ['C5', 1], ['D5', 0.5], ['E5', 1.5],
        ['E5', 1], ['D5', 0.5], ['E5', 1], ['F5', 0.5], ['G5', 3],
        ['C6', 0.5], ['C6', 0.5], ['C6', 0.5], ['G5', 0.5], ['G5', 0.5], ['G5', 0.5],
        ['E5', 0.5], ['E5', 0.5], ['E5', 0.5], ['C5', 0.5], ['C5', 0.5], ['C5', 0.5],
        ['G5', 1], ['F5', 0.5], ['E5', 1], ['D5', 0.5], ['C5', 3],
        ['C5', 1.5], ['C5', 1.5], ['C5', 1], ['D5', 0.5], ['E5', 1.5],
        ['E5', 1], ['D5', 0.5], ['E5', 1], ['F5', 0.5], ['G5', 3],
        ['G5', 1], ['F5', 0.5], ['E5', 1], ['D5', 0.5], ['C5', 3],
      ],
    },
    {
      title: 'Old MacDonald Had a Farm',
      beatSec: 0.43,
      notes: [
        ['G5', 1], ['G5', 1], ['G5', 1], ['D5', 1], ['E5', 1], ['E5', 1], ['D5', 2],
        ['B5', 1], ['B5', 1], ['A5', 1], ['A5', 1], ['G5', 3], [null, 1],
        ['D5', 1], ['G5', 1], ['G5', 1], ['G5', 1], ['D5', 1], ['E5', 1], ['E5', 1], ['D5', 2],
        ['B5', 1], ['B5', 1], ['A5', 1], ['A5', 1], ['G5', 3], [null, 1],
        ['D5', 0.5], ['D5', 0.5], ['G5', 1], ['G5', 1], ['G5', 1], ['D5', 0.5], ['D5', 0.5], ['G5', 1], ['G5', 1], ['G5', 2],
        ['G5', 0.5], ['G5', 0.5], ['G5', 1], ['G5', 0.5], ['G5', 0.5], ['G5', 1], ['G5', 0.5], ['G5', 0.5], ['G5', 0.5], ['G5', 0.5], ['G5', 1], ['G5', 1],
        ['G5', 1], ['G5', 1], ['G5', 1], ['D5', 1], ['E5', 1], ['E5', 1], ['D5', 2],
        ['B5', 1], ['B5', 1], ['A5', 1], ['A5', 1], ['G5', 4],
      ],
    },
  ];

  /** 随机播放一首英文儿歌（约 25–30 秒，播完一次自动停止） */
  playRandomNurserySong(onEnd?: () => void): string {
    const songs = AudioEngine.NURSERY_SONGS;
    let idx = this.lastSongIdx < 0 ? 0 : Math.floor(Math.random() * songs.length);
    if (songs.length > 1 && idx === this.lastSongIdx) idx = (idx + 1) % songs.length;
    this.lastSongIdx = idx;
    const song = songs[idx];
    this.stopSong();
    if (!this.soundOn) return song.title;
    const c = this.getCtx();
    if (!c) return song.title;
    if (c.state === 'suspended') void c.resume().catch(() => {});

    this.stopBgm();
    let idxNote = 0;
    let at = c.currentTime + 0.08;
    const totalBeats = song.notes.reduce((s, [, b]) => s + b, 0);
    this.songStopAt = at + totalBeats * song.beatSec;

    const pump = () => {
      if (!this.soundOn || !this.ctx) { this.stopSong(); return; }
      const now = this.ctx.currentTime;
      while (idxNote < song.notes.length && at < now + 0.8) {
        const [name, beats] = song.notes[idxNote++];
        if (name && NOTE[name]) {
          this.tone(NOTE[name], at, beats * song.beatSec * 0.9, 'triangle', 0.11);
          this.musicBox(NOTE[name], at, beats * song.beatSec);
        }
        at += beats * song.beatSec;
      }
      if (idxNote >= song.notes.length && now >= this.songStopAt) {
        this.stopSong();
        if (this.unlocked && this.bgmOn) this.startBgm();
        onEnd?.();
      }
    };
    pump();
    this.songTimer = window.setInterval(pump, 180);
    return song.title;
  }

  stopSong(): void {
    if (this.songTimer !== null) {
      window.clearInterval(this.songTimer);
      this.songTimer = null;
    }
    this.songStopAt = 0;
  }

  /** 页面隐藏时暂停背景乐，回来再继续 */
  pause(): void {
    this.stopBgm();
    this.stopSong();
    this.ctx?.suspend().catch(() => undefined);
  }

  resume(): void {
    if (!this.unlocked) return;
    this.ctx?.resume().catch(() => undefined);
    if (this.soundOn && this.bgmOn) this.startBgm();
  }
}
