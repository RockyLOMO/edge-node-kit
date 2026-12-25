/**
 * 共享只读顶部中央地图状态槽（SceneStatusSlot，Doc 38 §15.2）。
 *
 * 原则：
 * - 所有物理地图共用顶部中央单一只读槽位（与左右 HUD 同行，绝不增加第二行菜单）；
 * - 严禁作为模式切换按钮（无 onClick / switchMode 回调）；
 * - 超市显示顾客/雇员·工种及短任务进度，银行显示取号/叫号状态，小屋与小镇默认留空。
 */
import type { LanguageMode } from './interaction/objectActionMenu';
import { bilingual } from '../education/bilingual';
import { h, mount } from '../dom';

export interface SceneStatus {
  readonly icon: string;
  readonly en: string;
  readonly zh: string;
  readonly detailEn?: string;
  readonly detailZh?: string;
  readonly progress?: { readonly done: number; readonly total: number };
}

export interface SceneStatusSource {
  getStatus(): SceneStatus | null;
  subscribe(onChange: () => void): () => void;
}

let activeSource: SceneStatusSource | null = null;
const slotListeners = new Set<() => void>();

/** 当前挂载的场景向全局 SceneHUD 注册只读状态源；卸载时调用返回函数清理 */
export function registerSceneStatusSource(source: SceneStatusSource): () => void {
  activeSource = source;
  const offSource = source.subscribe(() => emitSlot());
  emitSlot();
  return () => {
    offSource();
    if (activeSource === source) {
      activeSource = null;
      emitSlot();
    }
  };
}

export function getActiveSceneStatus(): SceneStatus | null {
  return activeSource?.getStatus() ?? null;
}

function emitSlot(): void {
  for (const fn of [...slotListeners]) fn();
}

export function renderSceneStatusSlot(getLang: () => LanguageMode): { el: HTMLElement; dispose: () => void } {
  const el = h('div', {
    class: 'hud-status-slot',
    'data-scene-status-slot': 'true',
    role: 'status',
    'aria-live': 'polite',
  });

  const paint = () => {
    const st = getActiveSceneStatus();
    if (!st) {
      el.hidden = true;
      mount(el);
      return;
    }
    el.hidden = false;
    const lang = getLang();
    const prog = st.progress ? ` ${st.progress.done}/${st.progress.total}` : '';
    const fullAria = `${st.en}${st.detailEn ? ` - ${st.detailEn}` : ''}${prog} (${st.zh})`;
    el.setAttribute('aria-label', fullAria);
    mount(
      el,
      h('span', { class: 'hss-ico', 'aria-hidden': 'true' }, st.icon),
      h('span', { class: 'hss-label' }, bilingual(st.en, st.zh, lang)),
      st.progress
        ? h('span', { class: 'hss-prog', 'data-status-progress': `${st.progress.done}/${st.progress.total}` }, `${st.progress.done}/${st.progress.total}`)
        : null,
    );
  };

  slotListeners.add(paint);
  paint();

  return {
    el,
    dispose: () => {
      slotListeners.delete(paint);
    },
  };
}
