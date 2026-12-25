/**
 * 57 号 R4：把「名词 / 动作语句 / 音效」绑定到 definition 或 action 能力上（纯逻辑，零 DOM）。
 *
 * 以前这三份数据各活各的：`speechGroups.mjs` 的动作语句组与家具动作表、`object.ts` 的
 * `SceneItemDef`（名词 + capabilities）、各场景自己写的 `speakActionGroup(...)` 调用没有任何绑定关系——
 * 结果是点一下就可能先读动作句（走不到 / 取消也误报），或者给一件根本没声明这个动作的物件读动作句。
 *
 * 这里的规则只有一条：**动作语句组必须同时满足「语音目录里有这个组」和「definition 声明了这个动作」**，
 * 否则不绑定（调用方拿不到 actionGroupId，生命周期就不会读动作句）。名词优先用 definition 自己的
 * 中英文名，没有 definition 时才退到附加热点名词表。
 */
import { ACTION_SPEECH_GROUPS, EXTRA_OBJECT_NOUNS, HOME_FURNITURE_ACTION_MAP } from '../scene/voice/speechGroups.mjs';
import type { SpeechVariant } from '../scene/voice/speechGroups.mjs';
import type { InteractionVoiceRefs } from './lifecycle';

export interface ObjectInspection {
  readonly en: string;
  readonly zh: string;
  /** 只描述当前所见或意图，不能在按下时宣告交易或动作成功。 */
  readonly line?: Pick<SpeechVariant, 'en' | 'zh'>;
  readonly ownership?: 'personal' | 'public';
}

export function inspectionLine(target: ObjectInspection): Pick<SpeechVariant, 'en' | 'zh'> {
  if (target.line) return target.line;
  return target.ownership === 'public'
    ? { en: `You found it! ${target.en}.`, zh: `找到了！这是${target.zh}。` }
    : { en: `Look at my ${target.en.toLowerCase()}!`, zh: `看，这是我的${target.zh}！` };
}

export interface InteractionVoiceSource {
  /** definition id：家具种类 id / 内置设施 id / 小物品 defId；没有 definition 传 null */
  readonly defId?: string | null;
  /** definition 自己的名词（优先于附加热点名词表） */
  readonly noun?: { readonly en: string; readonly zh?: string } | null;
  /** 这次真正要执行的动作 id（= 语音组 id） */
  readonly actionId: string;
  /**
   * definition 显式声明的动作 id 列表。家具种类走 HOME_FURNITURE_ACTION_MAP，不用传；
   * 小物品 / 内置设施 / 场景专属对象没有登记在家具表里，必须由调用方显式声明，否则不绑定动作句。
   */
  readonly declaredActions?: readonly string[];
  /** 绑定在 definition / action 上的音效 id */
  readonly soundId?: string;
}

/** 语音目录里是否真的登记了这个动作语句组 */
export function hasActionSpeechGroup(groupId: string): boolean {
  return Object.prototype.hasOwnProperty.call(ACTION_SPEECH_GROUPS, groupId);
}

/** 家具动作表里这个 definition 声明了哪些动作；没登记返回 null（表示「这张表管不着它」） */
export function declaredActionsOf(defId: string): readonly string[] | null {
  const row = (HOME_FURNITURE_ACTION_MAP as Record<string, { readonly actions: readonly string[] } | undefined>)[defId];
  return row ? row.actions : null;
}

function nounOf(source: InteractionVoiceSource): { readonly en: string; readonly zh?: string } | undefined {
  if (source.noun?.en) return source.noun.zh ? { en: source.noun.en, zh: source.noun.zh } : { en: source.noun.en };
  if (!source.defId) return undefined;
  const extra = EXTRA_OBJECT_NOUNS.find((row) => row.key === source.defId);
  return extra ? { en: extra.en, zh: extra.zh } : undefined;
}

export function bindInteractionVoice(source: InteractionVoiceSource): InteractionVoiceRefs {
  const noun = nounOf(source);
  const tableActions = source.defId ? declaredActionsOf(source.defId) : null;
  const declared = tableActions ?? source.declaredActions ?? null;
  const allowed = declared !== null && declared.includes(source.actionId) && hasActionSpeechGroup(source.actionId);
  return {
    ...(noun ? { noun } : {}),
    ...(allowed ? { actionGroupId: source.actionId } : {}),
    ...(source.soundId ? { soundId: source.soundId } : {}),
  };
}
