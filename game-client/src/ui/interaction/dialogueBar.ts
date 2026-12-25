/**
 * 底部绘本对话条（Layer 3 · Bottom Visual-Novel Dialogue Bar）。
 *
 * 替代传统居中白底大弹窗的轻量化游戏对话栏：
 * - 左侧大立绘/头像微凸出于画框上方；
 * - 中间角色双语名牌 + 双语台词 + 朗读重播大按钮；
 * - 右侧 1–2 个大号糖果行动按钮与收起键；
 * - 全程不滚屏，不遮挡舞台上半部分。
 */
import type { SettingsRecord } from '../../core/types';
import { bilingual } from '../education/bilingual';
import { h, mount, type Child } from '../dom';
import { candyBtn, type ButtonVariant } from '../feedback';
import type { SceneScope } from '../scope';

export interface DialogueBarAction {
  id?: string;
  en: string;
  zh: string;
  variant?: ButtonVariant;
  keepOpen?: boolean;
  onClick: () => void;
}

export interface DialogueBarOptions {
  speakerEn: string;
  speakerZh: string;
  portrait?: Child;
  textEn: string;
  textZh: string;
  languageMode: SettingsRecord['languageMode'];
  onSpeak?: () => void;
  actions?: DialogueBarAction[];
  onClose?: () => void;
}

export class DialogueBar {
  readonly el: HTMLElement;
  private opened = false;
  private onCloseCb: (() => void) | undefined;

  constructor(private readonly scope: SceneScope) {
    this.el = h('section', {
      class: 'dialogue-bar',
      role: 'region',
      'aria-label': '绘本对话条',
      hidden: true,
      dataset: { open: 'false' },
    });

    this.scope.listen(document, 'keydown', (e) => {
      if (e.key === 'Escape' && this.opened) {
        e.preventDefault();
        this.hide();
      }
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  show(opts: DialogueBarOptions): void {
    this.onCloseCb = opts.onClose;
    this.opened = true;
    this.el.hidden = false;
    this.el.dataset.open = 'true';

    const portrait = opts.portrait ? h('div', { class: 'dialogue-bar-portrait', 'aria-hidden': 'true' }, opts.portrait) : null;

    const speakBtn = opts.onSpeak
      ? h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn dialogue-speak-btn',
            'aria-label': '再听一遍英文',
            title: 'Listen Again / 再听一遍',
            onclick: opts.onSpeak,
          },
          '🔊',
        )
      : null;

    const textBlock = h(
      'div',
      { class: 'dialogue-bar-copy', 'aria-live': 'polite' },
      h(
        'div',
        { class: 'dialogue-bar-head' },
        h('span', { class: 'dialogue-speaker-pill' }, bilingual(opts.speakerEn, opts.speakerZh, opts.languageMode)),
        speakBtn,
      ),
      h('p', { class: 'dialogue-bar-text' }, bilingual(opts.textEn, opts.textZh, opts.languageMode)),
    );

    const actionNodes = (opts.actions ?? []).map((act) =>
      candyBtn(
        bilingual(act.en, act.zh, opts.languageMode),
        act.variant ?? 'pink',
        () => {
          act.onClick();
          if (!act.keepOpen) this.hide();
        },
        act.id ? { dataset: { dialogueAction: act.id } } : {},
      ),
    );

    const closeBtn = h(
      'button',
      {
        type: 'button',
        class: 'icon-pill-btn dialogue-close-btn',
        'aria-label': '关闭对话',
        onclick: () => this.hide(),
      },
      '✕',
    );

    const controls = h('div', { class: 'dialogue-bar-actions' }, ...actionNodes, closeBtn);

    mount(this.el, h('div', { class: 'dialogue-bar-inner' }, portrait, textBlock, controls));
    requestAnimationFrame(() => {
      if (this.opened) this.el.classList.add('is-open');
    });
  }

  hide(silent = false): void {
    if (!this.opened) return;
    const cb = this.onCloseCb;
    this.onCloseCb = undefined;
    this.opened = false;
    this.el.classList.remove('is-open');
    this.el.dataset.open = 'false';
    this.el.hidden = true;
    mount(this.el);
    if (!silent) cb?.();
  }
}
