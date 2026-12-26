/**
 * 上下文语音调度队列（VoiceQueueController，Doc 37 §7 升级）。
 *
 * 复用现有 Game.speak* / VoiceEngine（绝不另建 AudioContext）：
 * - 支持「名词 → 动作完整句 → 完成结果句」及动态语音计划（DynamicSpeechPlan）按真实播放完成回调串联，
 *   不再使用盲目 1350ms 定时器打断长句；
 * - 语音永远不阻塞角色行走或动作执行；
 * - 快速切换目标或取消动作时立即清空旧待播队列，优先最新有效动作；
 * - 重听（replayLast）严格复播同一变体或同一动态计划，绝不消耗轮换游标。
 */
import { inspectionLinesFor, type ObjectInspection } from '../../../core/interaction/voiceBinding';
import type { Game } from '../../../game';
import type { SceneScope } from '../../scope';
import { SpeechVariantRotator, type SpeechVariant } from '../../../core/scene/voice/speechGroups.mjs';
import type { DynamicSpeechPlan } from '../../../core/voice/dynamicSpeech.mjs';
import type { InteractionVoicePort } from '../../../core/interaction/lifecycle';

export interface SpokenOutcome {
  readonly en: string;
  readonly zh: string;
  readonly variantId?: string;
  readonly clips?: readonly string[];
}

interface LinePlayback {
  started(): void;
  ended(): void;
}

export class SceneVoiceQueue {
  readonly rotator: SpeechVariantRotator;
  private readonly inspectCursors = new Map<string, number>();
  private lastSpoken: SpokenOutcome | null = null;
  private queuedTimer: (() => void) | null = null;
  private activeToken = 0;
  private idleOwner: (() => void) | null = null;
  private playingLine?: LinePlayback;
  private stopLine?: () => void;

  constructor(
    private readonly game: Game,
    private readonly scope: SceneScope,
    rng?: () => number,
  ) {
    this.rotator = new SpeechVariantRotator(rng);
    this.scope.own(() => this.clearPending());
  }

  get last(): SpokenOutcome | null {
    return this.lastSpoken;
  }

  /** 清除尚未播出的待播队列（切换目标、取消、离场时调用） */
  clearPending(): void {
    this.cancelIdle();
    const playing = this.playingLine, stop = this.stopLine;
    this.stopLine = undefined;
    this.playingLine = undefined;
    this.activeToken += 1;
    if (this.queuedTimer) {
      this.queuedTimer();
      this.queuedTimer = null;
    }
    stop?.();
    playing?.ended();
  }

  /** Ambient lines may never replace an explicit action, queued prompt or its replay record. */
  speakWhenIdle(line: SpeechVariant, ended: () => void, started?: () => void): boolean {
    if (this.queuedTimer || this.idleOwner || this.game.voice.isSpeaking()) return false;
    const settings = this.game.resolveVoiceSettings();
    if (!settings.actionVoice || !settings.voice ||
        (typeof navigator !== 'undefined' && navigator.userActivation?.hasBeenActive === false)) {
      ended();
      return true;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      this.idleOwner = null;
      ended();
    };
    const stop = this.game.voice.speakWhenIdle(line.en, {
      content: this.game.content,
      playback: { started: () => { if (!done) started?.(); }, ended: finish, failed: finish },
    });
    if (!stop) return false;
    if (!done) this.idleOwner = () => { done = true; stop(); };
    return true;
  }

  cancelIdle(): void {
    this.idleOwner?.();
    this.idleOwner = null;
  }

  speakAlternating(key: string, lines: readonly (readonly [string, string])[]): SpokenOutcome {
    const variants = lines.map(([en, zh], i) => ({ id: `${key}-${i}`, en, zh }));
    const line = this.rotator.nextVariant(`object:${key}`, variants);
    if (!line) throw new Error('An action needs a spoken variant.');
    return this.speakVariant(line);
  }

  /**
   * 57 号 R4 / H-07：把本场景语音队列适配成统一交互生命周期的语音端口。
   * 名词在激活时读一次；动作语句只在到达 + perform 成功提交后读一次；取消 / 不可达不读动作句。
   */
  interactionPort(hooks?: {
    readonly onCancelled?: () => void;
    readonly onUnreachable?: (messageEn: string) => void;
  }): InteractionVoicePort {
    return {
      noun: (refs) => {
        if (refs.noun?.en) this.speakNoun(refs.noun.en, refs.noun.zh ?? '');
      },
      action: (refs) => {
        if (refs.actionGroupId) this.speakActionGroup(refs.actionGroupId);
      },
      ...(hooks?.onCancelled ? { cancelled: hooks.onCancelled } : {}),
      ...(hooks?.onUnreachable ? { unreachable: hooks.onUnreachable } : {}),
    };
  }

  /** 每次实际激活只调用一次。按对象语境列表轮换且不连续重复，点击声与句子各自遵循音量设置，不阻塞接近和提交。 */
  inspect(target: ObjectInspection): SpokenOutcome {
    const lines = inspectionLinesFor(target);
    const key = target.defId ?? target.en.toLowerCase();
    let line: Pick<SpeechVariant, 'en' | 'zh'>;
    if (lines.length <= 1) {
      line = lines[0];
    } else {
      const idx = this.inspectCursors.get(key) ?? 0;
      line = lines[idx % lines.length];
      this.inspectCursors.set(key, (idx + 1) % lines.length);
    }
    this.clearPending();
    this.lastSpoken = line;
    this.game.audio.click();
    this.game.speakAction(line.en, { interrupt: true, replay: true });
    return line;
  }

  /** 分区导航、菜单标题单独重听名词，不消耗动作句轮换游标。 */
  speakNoun(en: string, zh = ''): void {
    this.clearPending();
    this.lastSpoken = { en, zh };
    this.game.speakAction(en);
  }

  /** 按动作语义组轮换并播放一条完整自然英语句，返回实际播出的中英字幕 */
  speakActionGroup(groupId: string, opts?: { delayMs?: number; firstOnly?: boolean }): SpokenOutcome | null {
    const variant = this.rotator.next(groupId, { firstOnly: opts?.firstOnly });
    if (!variant) return null;
    return this.speakVariant(variant, opts?.delayMs ?? 0);
  }

  /** 播放指定完整句变体（可选短延迟以衔接先播出的对象名词，不阻塞动作） */
  speakVariant(variant: SpeechVariant, delayMs = 0): SpokenOutcome {
    const outcome: SpokenOutcome = { en: variant.en, zh: variant.zh, variantId: variant.id };
    this.clearPending();
    const myToken = this.activeToken;
    this.lastSpoken = outcome;

    if (delayMs > 0) {
      this.queuedTimer = this.scope.after(delayMs, () => {
        this.queuedTimer = null;
        if (myToken !== this.activeToken) return;
        this.game.speakAction(variant.en);
      });
    } else {
      this.game.speakAction(variant.en);
    }
    return outcome;
  }

  /** 播放结构化动态语音计划（clips + en + zh 严格同源，Web Audio 无缝串联） */
  speakDynamicPlan(plan: DynamicSpeechPlan, opts?: { onEnded?: () => void }): SpokenOutcome {
    const outcome: SpokenOutcome = { en: plan.en, zh: plan.zh, clips: [...plan.clips] };
    this.clearPending();
    const myToken = this.activeToken;
    this.lastSpoken = outcome;
    this.game.speakClips(plan.en, [...plan.clips], {
      started: () => {},
      failed: () => {
        if (myToken === this.activeToken) opts?.onEnded?.();
      },
      ended: () => {
        if (myToken === this.activeToken) opts?.onEnded?.();
      },
    });
    return outcome;
  }

  /**
   * 顺序播报多条完整句（例如超市顾客多品种订单 / 银行连续引导）：
   * 按上一句真实播放完成回调（playback.ended）自动衔接下一句，不再使用盲目固定延时；
   * 仅保留小间隙 pauseMs 保持自然呼吸，快速取消或离场立即中止剩余片段。
   */
  speakSequence(lines: readonly string[], pauseMs = 120, onLine?: (index: number) => LinePlayback | false | undefined): () => void {
    this.clearPending();
    if (!lines.length) return () => {};
    const myToken = this.activeToken;
    this.lastSpoken = { en: lines.join(' '), zh: '' };
    const interGap = Math.max(40, Math.min(350, pauseMs > 500 ? 140 : pauseMs));
    let idx = 0;

    const advance = () => {
      if (myToken !== this.activeToken) return;
      idx += 1;
      if (idx >= lines.length) return;
      this.queuedTimer = this.scope.after(interGap, playCurrent);
    };

    const playCurrent = () => {
      if (myToken !== this.activeToken || idx >= lines.length) return;
      this.queuedTimer = null;
      // The next speaker may have left the scene or started work during the preceding line.
      const playing = onLine?.(idx);
      if (playing === false || myToken !== this.activeToken) return;
      this.playingLine = playing;
      let settled = false;
      const done = () => {
        if (settled || myToken !== this.activeToken) return;
        settled = true;
        this.stopLine = undefined;
        this.playingLine = undefined;
        playing?.ended();
        advance();
      };
      const stop = this.game.voice.speakOwned(lines[idx], { content: this.game.content, playback: {
        started: () => { if (!settled && myToken === this.activeToken) playing?.started(); },
        failed: done,
        ended: done,
      } });
      if (!settled && myToken === this.activeToken) this.stopLine = stop;
    };

    playCurrent();
    return () => { if (myToken === this.activeToken) this.clearPending(); };
  }

  /** 重听当前实际播出的那一句或同一动态计划（绝不换句、绝不推进轮换游标） */
  replayLast(): SpokenOutcome | null {
    if (!this.lastSpoken) return null;
    if (this.lastSpoken.clips?.length) {
      this.game.speakClips(this.lastSpoken.en, [...this.lastSpoken.clips]);
    } else {
      this.game.speakAction(this.lastSpoken.en);
    }
    return this.lastSpoken;
  }
}
