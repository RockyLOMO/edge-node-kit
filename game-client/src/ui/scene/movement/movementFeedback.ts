/**
 * 49 号 §4：体力小条 + 移动英语（Walk / Run / Skip / Out of breath / Let's walk a little.）。
 *
 * - 小条挂在统一的顶部 SceneHUD 左上胶囊的下方：不占 HUD 行内宽度，不遮钱包 / 手机 / 背包，也没有自己的 RAF 或定时器。
 *   SceneRuntime 每帧调一次 tickMovementFeedback；要不要动 DOM 由 stepBarGate（纯函数）决定：
 *   只在整数显示值或状态变化时改，满值 1 秒后淡出。
 * - 英语只在三种时刻读：点地后开始走 / 跑 / 蹦跳、双击想跑但体力不够、体力见底；同组 6 秒内不重复。
 *   声音由外壳在挂场景时交给 setMovementSpeaker（走 game.speakAction，受「操作语音」开关控制）。
 */
import { bilingual } from '../../education/bilingual';
import { h, mount } from '../../dom';
import type { GaitKind } from '../../../core/scene/movement/gait';
import { DOUBLE_TAP_MS, moveSession, type StaminaTone } from '../../../core/scene/movement/movementIntent';

/** 满值后多久淡出 */
export const FADE_AFTER_MS = 1000;
export const GAIT_GAP_MS = 6000;
export const BREATH_GAP_MS = 15_000;
import { GAIT_LINES, WALK_A_LITTLE, OUT_OF_BREATH } from '../../../core/voice/movement.mjs';
export { GAIT_LINES, WALK_A_LITTLE, OUT_OF_BREATH };
/** 小条旁边的词（只显示、不朗读）：跑步 / 有点累 / 休息一下；平时只留一条小条 */
const WORDS: Record<StaminaTone, readonly [string, string] | null> = {
  run: ['Run', '跑步'],
  low: ['Tired', '有点累'],
  empty: ['Resting…', '休息一下'],
  ok: null,
};

interface Bar {
  readonly el: HTMLElement;
  readonly fill: HTMLElement;
  readonly word: HTMLElement;
  readonly lang: Parameters<typeof bilingual>[2];
  readonly gate: BarGate;
}

/** 小条的显示记忆：上一次写到 DOM 的「状态|整数显示值」、满值的时刻、现在是否可见 */
export interface BarGate {
  lastKey: string;
  fullAt: number | null;
  visible: boolean;
}

interface StaminaViewLike {
  readonly value: number;
  readonly shown: boolean;
  readonly tone: StaminaTone;
}

let bar: Bar | null = null;
let speaker: ((text: string) => void) | null = null;
let wasExhausted = false;
const saidAt = new Map<string, number>();
const lastGaitLine = new Map<GaitKind, string>();
let lastGaitSpoken: GaitKind | null = null;
let lastGaitRefused = false;

/** 随机挑一句步态英语；候选多于 1 句时不连续重复上一句 */
export function pickGaitLine(gait: GaitKind, rng: () => number = Math.random): string {
  const pool = GAIT_LINES[gait];
  if (pool.length <= 1) {
    const only = pool[0];
    lastGaitLine.set(gait, only);
    return only;
  }
  const prev = lastGaitLine.get(gait);
  const candidates = prev !== undefined ? pool.filter((line) => line !== prev) : pool;
  const list = candidates.length ? candidates : pool;
  const idx = Math.max(0, Math.min(list.length - 1, Math.floor(rng() * list.length)));
  const chosen = list[idx]!;
  lastGaitLine.set(gait, chosen);
  return chosen;
}

/** 仅用于测试重置 */
export function resetMovementFeedbackState(): void {
  lastGaitLine.clear();
  lastGaitSpoken = null;
  lastGaitRefused = false;
}

/**
 * 这一帧要不要动小条（纯函数）：show / hide 各至多发生一次，write = 整数显示值或状态变了才要改内容。
 * 满值（不再显示）后先等 FADE_AFTER_MS 再淡出；重复的帧什么都不做。
 */
export function stepBarGate(gate: BarGate, view: StaminaViewLike, now: number): { show: boolean; hide: boolean; write: boolean } {
  const none = { show: false, hide: false, write: false } as const;
  if (!view.shown) {
    if (!gate.visible) return none;
    if (gate.fullAt === null) {
      gate.fullAt = now;
      return none;
    }
    if (now - gate.fullAt < FADE_AFTER_MS) return none;
    gate.visible = false;
    gate.fullAt = null;
    gate.lastKey = '';
    return { show: false, hide: true, write: false };
  }
  gate.fullAt = null;
  const show = !gate.visible;
  gate.visible = true;
  const key = `${view.tone}|${view.value}`;
  const write = key !== gate.lastKey;
  gate.lastKey = key;
  return { show, hide: false, write };
}

/** 外壳挂场景时调用：体力小条的节点（挂进顶部 HUD），下一次 tick 从头画 */
export function mountStaminaBar(lang: Parameters<typeof bilingual>[2]): HTMLElement {
  const fill = h('span', { class: 'hud-stamina-fill' });
  const word = h('span', { class: 'hud-stamina-word' });
  const el = h(
    'div',
    {
      class: 'hud-stamina is-hidden',
      'data-hud-stamina': 'ok',
      role: 'meter',
      'aria-label': 'Stamina 体力',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '100',
    },
    h('span', { class: 'hud-stamina-track', 'aria-hidden': 'true' }, h('span', { class: 'hud-stamina-unlock' }), fill),
    word,
  );
  bar = { el, fill, word, lang, gate: { lastKey: '', fullAt: null, visible: false } };
  return el;
}

/** 读一句英语的入口（外壳在挂场景时给：game.speakAction） */
export function setMovementSpeaker(speak: ((text: string) => void) | null): void {
  speaker = speak;
}

function say(text: string, now: number, gapMs: number, group: string): void {
  if (!speaker) return;
  const last = saidAt.get(group);
  if (last !== undefined && now - last < gapMs) return;
  saidAt.set(group, now);
  speaker(text);
}

/** 点地后这次移动真的开始了：读这一程的步态随机完整句；双击想跑但体力不够，改说「走一会儿」 */
export function speakGait(gait: GaitKind, refused: boolean, now: number = moveSession.now(), rng?: () => number): void {
  if (!speaker) return;
  const last = saidAt.get('gait');
  const isDoubleTapUpgrade =
    last !== undefined &&
    now - last >= 0 &&
    now - last <= DOUBLE_TAP_MS &&
    lastGaitSpoken === 'walk' &&
    !lastGaitRefused &&
    (gait === 'run' || refused);
  if (last !== undefined && now - last < GAIT_GAP_MS && !isDoubleTapUpgrade) return;
  saidAt.set('gait', now);
  lastGaitSpoken = gait;
  lastGaitRefused = refused;
  speaker(refused ? WALK_A_LITTLE : pickGaitLine(gait, rng));
}

/** 每帧（SceneRuntime 主循环里）：结算并画体力小条；体力见底的那一刻读一次 Out of breath */
export function tickMovementFeedback(now: number): void {
  const view = moveSession.view(now);
  if (view.exhausted && !wasExhausted) say(OUT_OF_BREATH, now, BREATH_GAP_MS, 'breath');
  wasExhausted = view.exhausted;
  const current = bar;
  if (!current) return;
  const step = stepBarGate(current.gate, view, now);
  if (step.show) current.el.classList.remove('is-hidden');
  if (step.hide) {
    // 淡出时读数留在「满」：藏起来的小条不给辅助技术留一个过期的数字
    current.el.classList.add('is-hidden');
    current.el.setAttribute('aria-valuenow', String(view.value));
  }
  if (!step.write) return;
  const { el, fill, word, lang } = current;
  fill.style.transform = `scaleX(${(view.value / 100).toFixed(3)})`;
  el.dataset.hudStamina = view.tone;
  el.setAttribute('aria-valuenow', String(view.value));
  const pair = WORDS[view.tone];
  el.setAttribute('aria-valuetext', pair ? `${pair[0]} ${pair[1]}` : String(view.value));
  mount(word, pair ? bilingual(pair[0], pair[1], lang) : null);
}
