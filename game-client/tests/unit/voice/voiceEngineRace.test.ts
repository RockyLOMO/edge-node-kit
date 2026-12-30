import { statSync } from 'node:fs';
import { loadContent, PUBLIC } from '../../helpers';
import { GAIT_LINES } from '../../../src/core/voice/movement.mjs';
import { ResourceLoader } from '../../../src/ui/platform/preload';
import { clipVersion, packTasks } from '../../../src/ui/platform/preload-pack';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '../../../src/core/content';
import { Game } from '../../../src/game';
import { VoiceEngine } from '../../../src/ui/voice/voice';
import { VOICES, voiceSignature } from '../../../scripts/voices.mjs';

interface ControlledAudio {
  src: string;
  pause: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  removeAttribute: ReturnType<typeof vi.fn>;
  addEventListener: (event: string, cb: () => void) => void;
  play: () => Promise<void>;
  resolvePlay: () => void;
  rejectPlay: () => void;
  emitEnded: () => void;
}

function makeContentStub(plans: Record<string, string[]>): Content {
  return {
    voice: () => ({ id: 'maisie', lang: 'en-GB' }),
    voicePlan: (text: string) => plans[text],
    assets: {
      get: (assetId: string) => ({
        assetId,
        type: 'audio',
        status: 'ready',
        path: `/assets/audio/voice/maisie/${assetId.split('.').at(-1)}.mp3`,
        version: 1,
      }),
    },
  } as unknown as Content;
}

function setupControlledAudio() {
  const created: ControlledAudio[] = [];
  class FakeAudio {
    src: string;
    private listeners = new Map<string, Array<() => void>>();
    private playResolve!: () => void;
    private playReject!: (err?: unknown) => void;
    readonly pause = vi.fn();
    readonly load = vi.fn();
    readonly removeAttribute = vi.fn();
    readonly play = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          this.playResolve = resolve;
          this.playReject = reject;
        }),
    );

    constructor(src: string) {
      this.src = src;
      created.push(this.handle());
    }

    addEventListener(event: string, cb: () => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(cb);
      this.listeners.set(event, list);
    }

    private handle(): ControlledAudio {
      return {
        src: this.src,
        pause: this.pause,
        load: this.load,
        removeAttribute: this.removeAttribute,
        addEventListener: (e, cb) => this.addEventListener(e, cb),
        play: () => this.play(),
        resolvePlay: () => this.playResolve?.(),
        rejectPlay: () => this.playReject?.(new Error('play rejected')),
        emitEnded: () => {
          for (const cb of this.listeners.get('ended') ?? []) cb();
        },
      };
    }
  }
  vi.stubGlobal('Audio', FakeAudio);
  return created;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('T02：VoiceEngine revision / 并发竞态 / 多段拼接 / 取消恢复', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('取消句柄只停止所属朗读，空音频失败回调中发起的新句也受保护', async () => {
    const clips = setupControlledAudio();
    const content = makeContentStub({ 'Question': ['question'], 'Reply': ['reply'] });
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });
    const stopQuestion = voice.speakOwned('Question', { content });
    await flushMicrotasks();
    const stopReply = voice.speakOwned('Reply', { content });
    await flushMicrotasks();
    expect(clips[0].pause).toHaveBeenCalledOnce();
    stopQuestion();
    expect(clips[1].pause).not.toHaveBeenCalled();
    stopReply();
    stopReply();
    expect(clips[1].pause).toHaveBeenCalledOnce();
    const stopMissing = voice.speakOwned('Missing', { content, playback: {
      started: vi.fn(), failed: () => voice.speak('Reply', 'en-US', { content }),
    } });
    await flushMicrotasks();
    stopMissing();
    expect(clips[2].pause).not.toHaveBeenCalled();
    voice.stop();
  });

  it('cori-bright 只缺后半句时，整句用 Maisie，下一句仍用家长选的声音', async () => {
    const created = setupControlledAudio();
    const content = makeContentStub({ 'Next stop': ['next', 'stop'], 'Next': ['next'] });
    const assets = new Map<string, ReturnType<typeof content.assets.get>>();
    for (const id of ['maisie.next', 'maisie.stop', 'cori-bright.next']) {
      const assetId = 'voice.' + id;
      assets.set(assetId, { ...content.assets.get(assetId)!, path: id + '.mp3' });
    }
    vi.spyOn(content.assets, 'get').mockImplementation(id => assets.get(id));
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'cori-bright', voiceFallback: false });
    expect(voice.hasClip(content, 'Next stop')).toBe(false);
    expect(voice.canSpeakEnglish(content, 'Next stop')).toBe(true);
    voice.speak('Next stop', 'en-US', { content });
    await flushMicrotasks();
    expect(created[0].src).toContain('maisie.next.mp3');
    voice.speak('Next', 'en-US', { content });
    await flushMicrotasks();
    expect(created[1].src).toContain('cori-bright.next.mp3');
    voice.stop();
    assets.delete('voice.maisie.stop');
    expect(voice.canSpeakEnglish(content, 'Next stop')).toBe(false);
  });

  it('Maisie Walk Run 八句按默认声音读取 Azure 重做的原声：Edge 时代的缓存（Hollie 默认音高版、升调版）都不能命中', async () => {
    const content = loadContent();
    const voiceEn = content.defaultVoice();
    expect(voiceEn).toBe('maisie');
    // 2026-12-13 到 16 起微软 Edge 的免费朗读接口把 Maisie 的请求静默换成了 Hollie：这 8 句经 Azure 官方接口重做，带新的生成签名
    const maisie = VOICES.find((voice) => voice.default)!;
    const azure = voiceSignature(maisie);
    expect(azure).not.toBe('32465a49');
    const base = 'https://example.test/xiaowang/';
    const stale = new Map<string, Response>();
    const match = vi.fn(async (key: string) => stale.get(key));
    const cacheStorage = { open: async () => ({ match }) } as unknown as CacheStorage;
    const loader = new ResourceLoader({ base, cacheStorage });
    const tasks = new Map(packTasks(content, voiceEn).map(task => [task.path, task.version]));
    const audios = setupControlledAudio();
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn });
    voice.setBase(base);
    voice.setClipSource(loader);
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });

    for (const gait of ['walk', 'run'] as const) {
      for (const text of GAIT_LINES[gait]) {
        const plan = content.voicePlan(text)!;
        expect(plan, text).toHaveLength(1);
        const id = `voice.maisie.${plan[0]}`;
        const entry = content.assets.get(id)!;
        const path = `assets/audio/voice/maisie/${plan[0]}.mp3`;
        expect(entry).toMatchObject({ path, status: 'ready', gen: azure, bytes: statSync(PUBLIC + path).size });
        // 只替换生成签名，模拟文本、文件名和版本都不变的旧缓存：Edge 时代的 Hollie 默认音高版，和更早的升调版。
        const oldKeys = ['32465a49', gait === 'walk' ? '36f8d98f' : '72bd2875'].map((gen) => loader.keyOf(path, clipVersion({ ...entry, gen })));
        for (const key of oldKeys) stale.set(key, new Response('old clip from the Edge era'));
        expect(tasks.get(path)).toBe(clipVersion(entry));
        const url = loader.keyOf(path, clipVersion(entry));
        expect(oldKeys).not.toContain(url);
        expect(stale.has(url)).toBe(false);
        voice.speak(text, 'en-US', { content, action: true });
        await flushMicrotasks();
        expect(match).toHaveBeenLastCalledWith(url);
        const audio = audios.at(-1)!;
        expect(audio.src).toBe(url);
        audio.resolvePlay();
        await flushMicrotasks();
        expect(dataset.lastClip).toBe(id);
        audio.emitEnded();
      }
    }
    expect(audios).toHaveLength(8);
  });

  it('单次播放与多段 HTMLAudio 拼接：写入递增 voiceRevision、lastClipRev 与分段进度', async () => {
    vi.useFakeTimers();
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });
    const audios = setupControlledAudio();
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });

    const content = makeContentStub({
      'Boy.': ['boy'],
      'Find two plants.': ['find', 'two', 'plants'],
    });

    const singleEvents: string[] = [];
    voice.speak('Boy.', 'en-US', {
      content,
      playback: {
        started: () => singleEvents.push('started'),
        ended: () => singleEvents.push('ended'),
        failed: () => singleEvents.push('failed'),
      },
    });
    await flushMicrotasks();
    expect(audios).toHaveLength(1);
    const rev1 = Number(dataset.voiceRevision);
    expect(rev1).toBeGreaterThan(0);

    audios[0].resolvePlay();
    await flushMicrotasks();
    expect(dataset.lastClip).toBe('voice.maisie.boy');
    expect(dataset.lastClipRev).toBe(String(rev1));
    expect(dataset.lastClipIndex).toBe('0');
    expect(dataset.lastClipCount).toBe('1');
    expect(singleEvents).toEqual(['started']);
    audios[0].emitEnded();
    expect(singleEvents).toEqual(['started', 'ended']);

    const multiEvents: string[] = [];
    voice.speak('Find two plants.', 'en-US', {
      content,
      playback: {
        started: () => multiEvents.push('started'),
        ended: () => multiEvents.push('ended'),
        failed: () => multiEvents.push('failed'),
      },
    });
    await flushMicrotasks();
    const rev2 = Number(dataset.voiceRevision);
    expect(rev2).toBeGreaterThan(rev1);
    expect(dataset.lastClip).toBeUndefined();

    audios[1].resolvePlay();
    await flushMicrotasks();
    expect(dataset.lastClip).toBe('voice.maisie.find');
    expect(dataset.lastClipIndex).toBe('0');
    expect(dataset.lastClipCount).toBe('3');
    audios[1].emitEnded();
    vi.advanceTimersByTime(35);
    await flushMicrotasks();

    audios[2].resolvePlay();
    await flushMicrotasks();
    expect(dataset.lastClip).toBe('voice.maisie.two');
    expect(dataset.lastClipIndex).toBe('1');
    audios[2].emitEnded();
    vi.advanceTimersByTime(35);
    await flushMicrotasks();

    audios[3].resolvePlay();
    await flushMicrotasks();
    expect(dataset.lastClip).toBe('voice.maisie.plants');
    expect(dataset.lastClipIndex).toBe('2');
    expect(dataset.lastClipCount).toBe('3');
    expect(dataset.lastClipRev).toBe(String(rev2));
    audios[3].emitEnded();
    expect(multiEvents).toEqual(['started', 'ended']);
  });

  it('旧语音尚未解码完成且快速连续切换后，旧 play()/clipUrl/ended 迟到绝不能覆盖最新语音记录', async () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });
    const audios = setupControlledAudio();
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });

    let resolvePendingUrl!: (u: string | null) => void;
    const released: string[] = [];
    voice.setClipSource({
      invalidate: async () => undefined, store: async () => undefined,
      clipBytes: async () => null,
      clipUrl: async (path) => {
        if (path.includes('/slow.mp3')) {
          return new Promise<string | null>((resolve) => {
            resolvePendingUrl = resolve;
          });
        }
        return `blob:${path}`;
      },
      release: (u) => released.push(u),
    });

    const content = makeContentStub({
      'Slow clip': ['slow'],
      'Boy.': ['boy'],
      'Girl.': ['girl'],
    });

    // 1) 上一段仍在等待异步 clipUrl 解码/读取
    voice.speak('Slow clip', 'en-US', { content, interrupt: true });
    // 2) 快速切换为 Boy. 再立刻切换为 Girl.
    voice.speak('Boy.', 'en-US', { content, interrupt: true });
    await flushMicrotasks();
    expect(audios).toHaveLength(1); // Boy. 创建了 Audio[0]
    voice.speak('Girl.', 'en-US', { content, interrupt: true });
    await flushMicrotasks();
    expect(audios).toHaveLength(2); // Girl. 创建了 Audio[1]

    // 3) Girl. 先播放成功
    audios[1].resolvePlay();
    await flushMicrotasks();
    const revGirl = dataset.voiceRevision;
    expect(dataset.lastClip).toBe('voice.maisie.girl');

    // 4) 旧的 Slow clip 异步 URL 与 Boy. 的 play() / ended 迟到：全部作废
    resolvePendingUrl('blob:/slow-late');
    audios[0].resolvePlay();
    audios[0].emitEnded();
    await flushMicrotasks();

    expect(released).toContain('blob:/slow-late');
    expect(dataset.lastClip).toBe('voice.maisie.girl');
    expect(dataset.lastClipRev).toBe(revGirl);
    expect(dataset.voiceRevision).toBe(revGirl);
  });

  it('多段 WebAudio 拼接时按调度延迟写入末段标记；解码期间或播放中被 stop/切图取消时彻底清理', async () => {
    vi.useFakeTimers();
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });

    const stoppedSources: number[] = [];
    const decodeDeferreds: Array<{ resolve: (buf: AudioBuffer) => void }> = [];
    const ctx = {
      state: 'running',
      currentTime: 10,
      destination: {},
      decodeAudioData: vi.fn(
        () =>
          new Promise<AudioBuffer>((resolve) => {
            decodeDeferreds.push({ resolve });
          }),
      ),
      createBufferSource: vi.fn(() => {
        const samples = new Float32Array(2400).fill(0.1);
        return {
          buffer: null as AudioBuffer | null,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(() => stoppedSources.push(1)),
          _samples: samples,
        };
      }),
    };

    const rawBytes = new Uint8Array(16).buffer;
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });
    voice.setAudioContextProvider(() => ctx as unknown as AudioContext);
    voice.setClipSource({
      invalidate: async () => undefined, store: async () => undefined,
      clipUrl: async () => null,
      release: () => undefined,
      clipBytes: async () => rawBytes,
    });

    const content = makeContentStub({
      'Find two plants.': ['find', 'two', 'plants'],
      'I like red.': ['i', 'like', 'red'],
    });

    // A) 解码尚未完成时被取消（如页面导航 calling voice.stop()）
    voice.speak('Find two plants.', 'en-US', { content });
    await flushMicrotasks();
    expect(decodeDeferreds).toHaveLength(3);
    const revBeforeCancel = Number(dataset.voiceRevision);
    voice.stop();
    const revAfterCancel = Number(dataset.voiceRevision);
    expect(revAfterCancel).toBeGreaterThan(revBeforeCancel);
    expect(dataset.lastClip).toBeUndefined();

    // 旧解码结果迟到：不应设置 lastClip 也不应启动 AudioBufferSource
    for (const d of decodeDeferreds) {
      d.resolve({
        sampleRate: 24000,
        getChannelData: () => new Float32Array(2400).fill(0.1),
      } as unknown as AudioBuffer);
    }
    await flushMicrotasks();
    expect(ctx.createBufferSource).not.toHaveBeenCalled();
    expect(dataset.lastClip).toBeUndefined();

    // B) 正常多段 WebAudio 拼接播放并到达末段
    decodeDeferreds.length = 0;
    voice.speak('I like red.', 'en-US', { content });
    await flushMicrotasks();
    expect(decodeDeferreds).toHaveLength(3);
    const revPlay = dataset.voiceRevision;
    for (const d of decodeDeferreds) {
      d.resolve({
        sampleRate: 24000,
        getChannelData: () => new Float32Array(2400).fill(0.1),
      } as unknown as AudioBuffer);
    }
    await vi.waitFor(() => {
      expect(dataset.lastClip).toBe('voice.maisie.i');
    });
    expect(dataset.lastClipIndex).toBe('0');
    expect(dataset.lastClipCount).toBe('3');
    expect(dataset.lastClipRev).toBe(revPlay);

    // 推进定时器到最后一段（每段约 100ms + 25ms gap）
    vi.advanceTimersByTime(400);
    expect(dataset.lastClip).toBe('voice.maisie.red');
    expect(dataset.lastClipIndex).toBe('2');
    expect(dataset.lastClipCount).toBe('3');
    expect(dataset.lastClipRev).toBe(revPlay);

    // 播放期间触发 stop（模拟取消/离场），清空 lastClip 并递增 voiceRevision
    voice.stop();
    expect(Number(dataset.voiceRevision)).toBeGreaterThan(Number(revPlay));
    expect(dataset.lastClip).toBeUndefined();
    expect(dataset.lastClipRev).toBeUndefined();
    expect(stoppedSources.length).toBeGreaterThanOrEqual(3);
  });

  it('clearPriority 解除优先级压制但不中断当前播放', async () => {
    vi.useFakeTimers();
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });
    const created = setupControlledAudio();
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });
    const content = makeContentStub({
      'Prompt sentence.': ['prompt-sentence'],
      'Action sentence.': ['action-sentence'],
    });

    voice.speak('Prompt sentence.', 'en-US', { content, action: false });
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    created[0]!.resolvePlay();
    await flushMicrotasks();
    const revPrompt = dataset.voiceRevision;
    expect(dataset.lastClip).toBe('voice.maisie.prompt-sentence');

    // 压制期间：action 语音被挡住，不打断 prompt
    voice.speak('Action sentence.', 'en-US', { content, action: true });
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    expect(created[0]!.pause).not.toHaveBeenCalled();

    // 清除优先级但不停止播放：revision 与 lastClip 保持不变，音频未 pause
    voice.clearPriority();
    expect(dataset.voiceRevision).toBe(revPrompt);
    expect(dataset.lastClip).toBe('voice.maisie.prompt-sentence');
    expect(created[0]!.pause).not.toHaveBeenCalled();

    // 此时新的 action 语音可以立即播出
    voice.speak('Action sentence.', 'en-US', { content, action: true });
    await flushMicrotasks();
    expect(created).toHaveLength(2);
  });

  it('isSpeaking() 随播放开始/结束/失败/stop 准确切换，且不受 clearPriority 影响', async () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });
    const created = setupControlledAudio();
    const voice = new VoiceEngine();
    voice.configure({ voice: true, voiceEn: 'maisie', voiceFallback: false });
    const content = makeContentStub({
      'Hello.': ['hello'],
      'Bye.': ['bye'],
      'Again.': ['again'],
    });

    expect(voice.isSpeaking()).toBe(false);

    // 1) 加载/播放期间为 true，clearPriority 不影响，自然 ended 后为 false
    voice.speak('Hello.', 'en-US', { content, action: false });
    expect(voice.isSpeaking()).toBe(true);
    await flushMicrotasks();
    created[0]!.resolvePlay();
    await flushMicrotasks();
    expect(voice.isSpeaking()).toBe(true);
    voice.clearPriority();
    expect(voice.isSpeaking()).toBe(true);
    created[0]!.emitEnded();
    expect(voice.isSpeaking()).toBe(false);

    // 2) play 被拒绝（失败）后回到 false
    voice.speak('Bye.', 'en-US', { content });
    await flushMicrotasks();
    expect(voice.isSpeaking()).toBe(true);
    created[1]!.rejectPlay();
    await flushMicrotasks();
    expect(voice.isSpeaking()).toBe(false);

    // 3) 播放中被 stop() 中断后回到 false
    voice.speak('Again.', 'en-US', { content });
    await flushMicrotasks();
    expect(voice.isSpeaking()).toBe(true);
    voice.stop();
    expect(voice.isSpeaking()).toBe(false);
  });

  it('Game.goScene 支持 preserveVoice 跨门户保留当前语音，非门户导航立即停止', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const fakeWindow = {
      location: { hash: '#/home' },
      dispatchEvent: vi.fn(),
    };
    (globalThis as { window?: unknown }).window = fakeWindow;
    try {
      const game = new Game();
      game.content = {
        sceneUnlocked: () => ({ ok: true, hint: '' }),
      } as unknown as Content;
      game.save = { progress: { unlocks: {} } } as unknown as Game['save'];
      const stopSpy = vi.spyOn(game.voice, 'stop').mockImplementation(() => undefined);
      const clearPrioritySpy = vi.spyOn(game.voice, 'clearPriority');
      const stopLoopSpy = vi.spyOn(game.audio, 'stopToolLoop').mockImplementation(() => undefined);

      // 门户切图：不停止语音、清优先级、置位一次性标志
      game.goScene('town', { preserveVoice: true });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(clearPrioritySpy).toHaveBeenCalledTimes(1);
      expect(stopLoopSpy).toHaveBeenCalledTimes(1);
      expect(game.shouldPreserveVoiceOnTransition()).toBe(true);
      expect(game.consumePreserveVoiceOnTransition()).toBe(true);
      expect(game.shouldPreserveVoiceOnTransition()).toBe(false);
      expect(fakeWindow.location.hash).toBe('/town');

      // 普通 goScene（无 preserveVoice）：立即停止语音且清除标志
      game.goScene('home', { preserveVoice: true });
      expect(game.shouldPreserveVoiceOnTransition()).toBe(true);
      game.goScene('town');
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(game.shouldPreserveVoiceOnTransition()).toBe(false);

      // go('/')：立即停止语音且清除标志
      game.goScene('town', { preserveVoice: true });
      expect(game.shouldPreserveVoiceOnTransition()).toBe(true);
      game.go('/');
      expect(stopSpy).toHaveBeenCalledTimes(2);
      expect(game.shouldPreserveVoiceOnTransition()).toBe(false);

      // go('parent')：立即停止语音且清除标志
      game.goScene('home', { preserveVoice: true });
      expect(game.shouldPreserveVoiceOnTransition()).toBe(true);
      game.go('parent');
      expect(stopSpy).toHaveBeenCalledTimes(3);
      expect(game.shouldPreserveVoiceOnTransition()).toBe(false);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
