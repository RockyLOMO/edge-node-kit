/** 游戏会话。画面由服务端当前地图投影与本页尚待确认的业务意图组成。 */
import { resolveSpeechPreferences } from './core/save/default';
import { loadContentFromNetwork, type Content } from './core/content';
import type { NewProfileInput } from './core/rules';
import type { Action, GameEvent, JournalEntry, SaveData, SceneId } from './core/types';
import { RuleError } from './core/types';
import { ApiError, NetworkError } from './auth/api';
import { AccountManager } from './auth/account';
import { clearKitchenSession } from './storage/kitchenGateway';
import { PlaySession } from './storage/save/playSession';
import type { CharacterSummaryDto, CreateCharacterRequest } from '../../shared/save/playProtocol';
import { navigate, parseHash, reroute } from './ui/router';
import { openModal, toast } from './ui/feedback';
import { AudioEngine } from './ui/voice/audio';
import { VoiceEngine } from './ui/voice/voice';
import { clearPortalTransition, resetGateState } from './core/scene/mapRegistry';
import { parseDevClockParam, worldClock } from './core/scene/clock/worldClock';
import { WorldClockSync } from './core/gm/gmClock';
import { worldNpcs } from './ui/scene/actor/worldNpcs';
import { forgetOperations } from './ui/scene/service/shopOperation';
import { phoneNotificationStore } from './ui/phone/phoneNotificationStore';
import { moveSession } from './core/scene/movement/movementIntent';
import { recordClientErrorLog } from './ui/scene/platform/clientErrors';
import { WeatherEnvironmentRuntime } from './weatherEnvironment';

export interface GameHooks {
  /** 一次提交里新增的奖励 / 贴纸 / 里程碑，由界面统一展示 */
  journal: (entries: JournalEntry[]) => void;
  storageError: (error: Error) => void;
  /** 家长在家长中心换声音：先把新声音包下载好再切换；返回 false 表示没下载成功，保留原来的声音 */
  prepareVoice?: (voiceId: string) => Promise<boolean>;
}

export type OpenResult =
  | { ok: true }
  | { ok: false; reason: 'busy' | 'missing' | 'unavailable' }
  | { ok: false; reason: 'takeover'; otherDeviceLabel: string; otherDeviceLastSeenAt: string | null; sameDevice?: boolean };

export interface EffectiveVoiceSettings {
  readonly voice: boolean;
  readonly voiceEn: string;
  readonly voiceFallback: boolean;
  readonly actionVoice: boolean;
}

const ENTRY_VOICE_PREF_KEY = 'xw:entry-voice-pref';

export class Game {
  content!: Content;
  account!: AccountManager;
  play: PlaySession | null = null;
  /** 50 号：这个角色的真实天气、魔法天气和户外环境（雪 / 湿 / 积水）；进角色时打开 */
  weather!: WeatherEnvironmentRuntime;
  save: SaveData | null = null;
  audio = new AudioEngine();
  voice = new VoiceEngine();
  base = '';
  hooks: GameHooks = { journal: () => undefined, storageError: () => undefined };
  private listeners = new Set<(action?: Action['type']) => void>();
  private profileGeneration = 0;
  get sessionGeneration(): number { return this.profileGeneration; }
  private opening = false;
  private firstHomeId?: string;
  private readonly syncHolds = new Set<symbol>();
  private readonly pointers = new Set<number>();
  private deferred = false;
  private preserveVoiceOnNextMount = false;

  async init(onProgress?: (done: number, total: number) => void): Promise<void> {
    // 站点根目录或子路径（如 /xiaowang/）都从这里解析，不写死域名
    this.base = new URL('.', window.location.href).href;
    // 开发预览只改变本地展示。
    if (import.meta.env.DEV) {
      const devClock = parseDevClockParam(new URL(window.location.href).searchParams.get('devClock'));
      if (devClock !== null) worldClock.setDevClock(devClock);
    }
    this.content = await loadContentFromNetwork(this.base, onProgress);
    this.content.bindFashionPieces(() => this.save?.inventory);
    this.voice.setBase(this.base);
    this.voice.setAudioContextProvider(() => this.audio.getContext());
    this.voice.setPlaybackObserver((active) => this.audio.setSpeechDuckActive(active));
    this.applySettings();
    const release = (event: PointerEvent) => { this.pointers.delete(event.pointerId); this.displayPending(); };
    document.addEventListener('pointerdown', event => this.pointers.add(event.pointerId), true);
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', () => { this.pointers.clear(); this.displayPending(); });
    this.account = new AccountManager(this);
    const clockSync = new WorldClockSync(worldClock, () => this.account.api.worldClock(), (syncing) => {
      document.documentElement.toggleAttribute('data-world-clock-syncing', syncing);
    });
    const updateClockSync = (immediate = false) => clockSync.update(this.account.user?.id ?? null,
      this.account.canSync && document.visibilityState === 'visible', immediate);
    this.account.api.onServerTime = (serverTimeMs) => worldClock.calibrate(serverTimeMs);
    this.account.api.clockOwner = () => clockSync.ownerKey;
    this.account.api.clockObservation = () => clockSync.observation();
    this.account.api.refreshWorldClock = () => { void clockSync.refresh(); };
    this.account.subscribe(() => { void updateClockSync(); });
    document.addEventListener('visibilitychange', () => { void updateClockSync(); });
    window.addEventListener('online', () => { void updateClockSync(true); });
    this.weather = new WeatherEnvironmentRuntime(this);
    await this.account.restore();
    await updateClockSync();
  }

  get s(): SaveData {
    if (!this.save) throw new Error('NO_PROFILE');
    return this.save;
  }

  get hasProfile(): boolean {
    return this.save !== null;
  }

  subscribe(fn: (action?: Action['type']) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(action?: Action['type']): void {
    for (const fn of [...this.listeners]) {
      if (this.listeners.has(fn)) fn(action);
    }
  }

  holdSyncApply(reason: string): () => void {
    const token = Symbol(reason);
    this.syncHolds.add(token);
    return () => { this.syncHolds.delete(token); this.displayPending(); };
  }

  private displayPending(): void {
    if (!this.deferred || this.syncHolds.size || this.pointers.size || !this.play) return;
    this.deferred = false;
    this.save = this.play.model;
    this.applySettings();
    this.notify();
  }

  async listProfiles(): Promise<Array<CharacterSummaryDto & { outfit: SaveData['profile']['outfit'] }>> {
    const owner = this.account.user?.id;
    if (!owner || !this.account.ready) throw new NetworkError();
    const { characters } = await this.account.api.listCharacters();
    if (this.account.user?.id !== owner || !Array.isArray(characters)) throw new NetworkError();
    return characters.map(profile => ({ ...profile, outfit: profile.outfit as SaveData['profile']['outfit'] }));
  }

  consumeFirstHome(): boolean {
    if (!this.firstHomeId || this.firstHomeId !== this.s.profile.characterId) return false;
    this.firstHomeId = undefined;
    return true;
  }

  async openProfile(characterId: string, opts?: { takeover?: boolean }): Promise<OpenResult> {
    if (this.opening || !this.account.ready) return { ok: false, reason: 'unavailable' };
    this.opening = true;
    const owner = this.account.user?.id;
    const previous = this.play;
    const sessionId = crypto.randomUUID();
    try {
      if (previous && (!await previous.pump.flush() || previous.pending)) {
        toast('请先联网，确认当前角色的操作。', 'info');
        return { ok: false, reason: 'unavailable' };
      }
      const opened = await this.account.api.openCharacter(characterId, { sessionId, takeover: opts?.takeover });
      if (this.account.user?.id !== owner || !this.account.ready || this.play !== previous || opened.sessionId !== sessionId)
        return { ok: false, reason: 'unavailable' };
      const play = new PlaySession(characterId, opened, this.account.api, this.content, {
        verify: () => this.account.checkSession(),
        status: state => {
          if (this.play !== play) return;
          if (state === 'offline') this.account.noteOffline();
          if (state === 'expired') void this.account.checkSession();
        },
        changed: (model, action) => {
          if (this.play !== play) return;
          if (!action && (this.pointers.size || this.syncHolds.size)) { this.deferred = true; return; }
          this.deferred = false;
          this.save = model;
          if (!action || action === 'setSettings') this.applySettings();
          this.notify(action);
        },
        rejected: reason => {
          if (this.play !== play) return;
          if (reason === 'requires_network') {
            recordClientErrorLog({ kind: 'action', group: 'save', reason, message: '联网后再完成这一步' });
            toast('Connect to finish / 联网后再完成这一步。', 'info');
          } else if (reason === 'limit_exceeded') {
            recordClientErrorLog({ kind: 'action', group: 'save', reason, message: '操作队列暂满，联网后保存' });
            toast('可以继续玩，联网后再保存。', 'info');
          } else {
            recordClientErrorLog({ kind: 'action', group: 'save', reason: reason ?? 'rejected', message: '这一步没有完成，请查看当前物品后再试' });
            toast('这一步没有完成，请查看当前物品后再试。', 'info');
          }
        },
      });
      if (previous) {
        if (previous.pending) {
          play.dispose();
          void this.account.api.closeCharacter(characterId, { sessionId, writerEpoch: opened.writerEpoch }).catch(() => undefined);
          return { ok: false, reason: 'unavailable' };
        }
        void this.account.api.closeCharacter(previous.id, { sessionId: previous.sessionId, writerEpoch: previous.writerEpoch }).catch(() => undefined);
        this.discardProfile();
      }
      this.profileGeneration++;
      this.play = play;
      this.save = play.model;
      this.firstHomeId = undefined;
      phoneNotificationStore.setActiveCharacter(characterId);
      void this.weather.open(characterId);
      this.applySettings();
      this.notify();
      return { ok: true };
    } catch (e) {
      if (e instanceof ApiError && e.code === 'TAKEOVER_REQUIRED') {
        const sameDevice = Boolean(e.details?.sameDevice);
        return {
          ok: false,
          reason: 'takeover',
          sameDevice,
          otherDeviceLabel: String(e.details?.otherDeviceLabel ?? (sameDevice ? '当前设备的另一个标签页' : '另一台设备')),
          otherDeviceLastSeenAt: typeof e.details?.otherDeviceLastSeenAt === 'string' ? e.details.otherDeviceLastSeenAt : null,
        };
      }
      if (e instanceof ApiError && e.status === 404) return { ok: false, reason: 'missing' };
      if (e instanceof ApiError && e.isAuth) void this.account.checkSession();
      toast(e instanceof ApiError ? e.message : 'Connect to enter town / 连上网络后再进小镇', 'info');
      return { ok: false, reason: 'unavailable' };
    } finally { this.opening = false; }
  }

  /** 用于已确认的离场、角色已删除或身份变更。绝不把旧操作移交给下一个角色。 */
  discardProfile(): void {
    this.profileGeneration++;
    this.preserveVoiceOnNextMount = false;
    if (this.play) forgetOperations(this.play.id);
    this.weather?.close();
    clearKitchenSession(this);
    this.play?.dispose();
    this.play = null;
    this.save = null;
    this.deferred = false;
    this.syncHolds.clear();
    this.pointers.clear();
    clearPortalTransition();
    worldNpcs.reset();
    resetGateState();
    moveSession.reset();
    phoneNotificationStore.setActiveCharacter(null);
  }

  async closeProfile(): Promise<boolean> {
    const play = this.play;
    if (!play) return true;
    if (!await play.pump.flush() || play.pending || !this.account.canSync) {
      const leave = await new Promise<boolean>(resolve => {
        openModal({
          title: 'Leave town? / 要离开吗？',
          content: play.pump.frozen ? '这个角色已在别处打开或需要重新登录。重新进入后会使用最新进度。'
            : '未送达的进度将丢失。已发出的操作可能已生效。离开角色不会退出账号。',
          closable: false,
          actions: [
            { label: 'Stay / 留在这里', variant: 'pink', onClick: () => resolve(false) },
            { label: 'Leave anyway / 放弃未发送的进度并退出', variant: 'cream', onClick: () => resolve(true) },
          ],
        });
      });
      if (!leave || play !== this.play) return false;
    }
    if (play !== this.play) return false;
    this.discardProfile();
    if (this.account.canSync) {
      await this.account.api.closeCharacter(play.id, { sessionId: play.sessionId, writerEpoch: play.writerEpoch }).catch(() => undefined);
    }
    return true;
  }

  async createProfile(input: NewProfileInput): Promise<OpenResult | null> {
    if (!this.account.ready || this.hasProfile) return null;
    const owner = this.account.user?.id;
    try {
      const { characterId, nickname, appearance, outfit, themeId, petKind, petName, petColor } = input;
      const result = await this.account.api.createCharacter({
        characterId, nickname, appearance: appearance as CreateCharacterRequest['appearance'], outfit, themeId,
        pet: { kind: petKind, name: petName, color: petColor },
      });
      if (this.account.user?.id !== owner || result.characterId !== characterId) return null;
      const opened = await this.openProfile(characterId);
      if (opened.ok) this.firstHomeId = characterId;
      return opened;
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Connect to enter town / 连上网络后再进小镇', 'info');
      return null;
    }
  }

  async do(action: Action): Promise<boolean> {
    if (!this.play) return false;
    try { return await this.play.submit(action); }
    catch (e) {
      if (e instanceof RuleError) { toast(e.message, 'gentle'); this.audio.gentle(); }
      else if (e instanceof ApiError) toast(e.message, 'info');
      else if (!(e instanceof NetworkError)) this.hooks.storageError(e instanceof Error ? e : new Error(String(e)));
      return false;
    }
  }

  async emit(event: GameEvent): Promise<boolean> {
    return this.do({ type: 'event', event });
  }

  /**
   * 52 号 §3.1：统一解析当前有效的语音设置。
   * - 已打开角色：严格读取该角色的家长设置（绝不被入口设备偏好覆盖）；
   * - 未打开角色（登录/注册/选角/建角）：读取设备级入口偏好（无账号/角色隐私），校验未知声包，默认开启。
   */
  resolveVoiceSettings(): EffectiveVoiceSettings {
    if (this.save) {
      const st = this.save.settings;
      return {
        voice: st.voice,
        ...resolveSpeechPreferences(this.content, st),
        actionVoice: st.actionVoice !== false,
      };
    }
    try {
      const raw = window.localStorage.getItem(ENTRY_VOICE_PREF_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<EffectiveVoiceSettings>;
        const voiceOn = parsed.voice !== false;
        return {
          voice: voiceOn,
          ...resolveSpeechPreferences(this.content, parsed),
          actionVoice: voiceOn && parsed.actionVoice !== false,
        };
      }
    } catch {
      /* 忽略损坏或隐私窗口不可读的本地偏好 */
    }
    return { voice: true, ...resolveSpeechPreferences(this.content, {}), actionVoice: true };
  }

  /** 入口页面设备级静音开关（仅影响未激活角色时的入口朗读，绝不改动任何已建角色的家长设置） */
  setEntryVoiceMuted(muted: boolean): void {
    const cur = this.resolveVoiceSettings();
    const next = { voice: !muted, voiceEn: cur.voiceEn, voiceFallback: cur.voiceFallback, actionVoice: !muted };
    try {
      window.localStorage.setItem(ENTRY_VOICE_PREF_KEY, JSON.stringify(next));
    } catch {
      /* 隐私窗口存储失败时本会话仍然立即生效 */
    }
    if (muted) this.voice.stop();
    this.applySettings();
  }

  isEntryVoiceMuted(): boolean {
    return !this.resolveVoiceSettings().voice;
  }

  applySettings(): void {
    const effectiveVoice = this.resolveVoiceSettings();
    this.voice.configure({
      voice: effectiveVoice.voice,
      voiceEn: effectiveVoice.voiceEn,
      voiceFallback: effectiveVoice.voiceFallback,
    });
    if (!this.save) return;
    const st = this.save.settings;
    this.audio.configure({ sound: st.sound, bgm: st.bgm });
    document.documentElement.dataset.motion = st.motion ? 'on' : 'off';
    document.documentElement.dataset.sound = st.sound ? 'on' : 'off';
  }

  isUnlocked(scene: SceneId): boolean {
    return this.content.sceneUnlocked(scene, this.s.progress.unlocks).ok;
  }

  shouldPreserveVoiceOnTransition(): boolean {
    return this.preserveVoiceOnNextMount;
  }

  consumePreserveVoiceOnTransition(): boolean {
    const keep = this.preserveVoiceOnNextMount;
    this.preserveVoiceOnNextMount = false;
    return keep;
  }

  go(path: string): void {
    this.preserveVoiceOnNextMount = false;
    this.voice.stop();
    this.audio.stopToolLoop();
    navigate(path);
  }

  /** 重新走一遍当前地址的路由（例如另一个窗口关掉之后重试） */
  reroute(): void {
    this.preserveVoiceOnNextMount = false;
    this.voice.stop();
    this.audio.stopToolLoop();
    reroute();
  }

  /**
   * 回到角色选择页。登录、退出之后用：登录页和角色选择页是同一个地址（#/），
   * 而路由「已经在该地址上时什么都不做」，所以停在根地址时要主动重新走一遍（先停止旧作用域语音）。
   */
  goHome(): void {
    this.preserveVoiceOnNextMount = false;
    this.voice.stop();
    this.audio.stopToolLoop();
    this.applySettings();
    if (parseHash().path === '/') this.reroute();
    else this.go('/');
  }

  goScene(scene: SceneId, opts?: { preserveVoice?: boolean }): void {
    if (!this.isUnlocked(scene)) {
      toast(this.content.sceneUnlocked(scene, this.s.progress.unlocks).hint, 'gentle');
      return;
    }
    if (opts?.preserveVoice) {
      this.preserveVoiceOnNextMount = true;
      this.voice.clearPriority();
    } else {
      this.preserveVoiceOnNextMount = false;
      this.voice.stop();
    }
    this.audio.stopToolLoop();
    navigate(scene);
  }

  /**
   * 朗读一段英文：家长选的声音包里有这一段（单词、物品名、句子，或能拼出来的动态句子）就用它，
   * 否则按设置退回设备自带的语音。voiceId 用来临时换一套声音（家长中心的「试听」），不传 = 设置里选的。
   * 52 号 R05：天气与工具环境音闪避完全由 VoiceEngine 真实播放生命周期触发，这里不再用固定定时器。
   */
  speakEn(text: string, voiceId?: string): void {
    this.voice.speak(text, 'en-US', { content: this.content, voiceId });
  }

  speakPrompt(text: string, playback?: { started: () => void; failed: () => void; ended?: () => void }): void {
    if (!playback && !this.resolveVoiceSettings().actionVoice) return;
    this.voice.speak(text, 'en-US', { content: this.content, playback });
  }

  /** 播放由动态语音计划生成的片段列表（复用共享 Web Audio 静音裁剪串播） */
  speakClips(
    text: string,
    clips: string[],
    playback?: { started: () => void; failed: () => void; ended?: () => void },
  ): void {
    if (!this.resolveVoiceSettings().actionVoice) {
      playback?.ended?.();
      return;
    }
    this.voice.speak(text, 'en-US', { content: this.content, action: true, clips, playback });
  }

  /** 家长中心「试听」：用指定的声音读一个示例单词（'system' = 设备自带语音） */
  previewVoice(voiceId: string): void {
    this.voice.stop();
    const sample = this.content.voice(voiceId)?.sample ?? this.content.raw.skills.words[0]?.en ?? 'hello';
    this.speakEn(sample, voiceId);
  }

  private lastActionVoice = { key: '', at: 0 };

  speakAction(text: string, opts?: { interrupt?: boolean; replay?: boolean }): void {
    this.actionVoice(
      text,
      () => this.voice.speak(text, 'en-US', { content: this.content, action: true, interrupt: opts?.interrupt === true }),
      opts?.replay === true,
    );
  }

  /**
   * 按逻辑语音 id 朗读（场景-功能-语义-参数）：不经过「按文本查片段」，同一句英文在两个功能里读法不同时（挂钟 / 茶会）各播各的。
   * 目录里没有这个 id 时什么都不读；声音包里缺片段时和按文本朗读一样退回设备语音。
   */
  speakSpeech(speechId: string, voiceId?: string): void {
    const speech = this.content.speech(speechId);
    if (speech) this.voice.speak(speech.text, 'en-US', { content: this.content, voiceId, clips: speech.clips });
  }

  speakActionSpeech(speechId: string, opts?: { interrupt?: boolean; replay?: boolean }): void {
    const speech = this.content.speech(speechId);
    if (speech) {
      this.actionVoice(
        speechId,
        () => this.voice.speak(speech.text, 'en-US', { content: this.content, action: true, interrupt: opts?.interrupt === true, clips: speech.clips }),
        opts?.replay === true,
      );
    }
  }

  /** 操作触发的朗读：受当前有效「操作语音」开关控制；500 毫秒内同一句不重复读（显式重听除外） */
  private actionVoice(key: string, speak: () => void, replay = false): void {
    const eff = this.resolveVoiceSettings();
    if (!eff.voice || !eff.actionVoice) return;
    const now = Date.now();
    if (!replay && key === this.lastActionVoice.key && now - this.lastActionVoice.at < 500) return;
    this.lastActionVoice = { key, at: now };
    speak();
  }
}
