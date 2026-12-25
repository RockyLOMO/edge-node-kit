/**
 * 顶部非遮挡上下文动作条（Layer 3 · Top Action Dock）。
 *
 * 用于点击宠物/主角/场景物件后在舞台上方平滑滑出的轻量动作条：
 * - 不使用黑色遮罩，房间全程可见可交互；
 * - 支持左侧身份徽章 + 中间大热区双语动作按钮 + 可原地切换的子选项条（如戴饰品）+ 右侧收起按钮；
 * - 选中态严格使用粉红渐变 + 发光描边 + aria-pressed="true"，严禁用 disabled 表达选中。
 */
import type { SettingsRecord } from '../../core/types';
import { bilingual } from '../education/bilingual';
import { h, mount, type Child } from '../dom';
import type { SceneScope } from '../scope';

export interface ActionDockItem {
  id: string;
  icon: Child;
  en: string;
  zh: string;
  active?: boolean;
  disabled?: boolean;
  badge?: string;
  ariaLabel?: string;
  variant?: 'default' | 'pink' | 'purple' | 'gold' | 'mint';
  onClick: () => void;
}

export interface ActionDockSubStrip {
  backEn: string;
  backZh: string;
  onBack: () => void;
  content: Child;
}

export interface ActionDockConfig {
  id: string;
  titleEn: string;
  titleZh: string;
  avatar?: Child;
  meta?: Child;
  items: ActionDockItem[];
  subStrip?: ActionDockSubStrip | null;
  closeEn?: string;
  closeZh?: string;
  languageMode: SettingsRecord['languageMode'];
  onClose: () => void;
}

export class ActionDock {
  readonly el: HTMLElement;
  private config: ActionDockConfig | null = null;
  private opened = false;

  constructor(private readonly scope: SceneScope) {
    this.el = h('div', {
      class: 'action-dock',
      role: 'toolbar',
      'aria-label': 'Quick actions 快捷动作条',
      hidden: true,
      dataset: { open: 'false' },
    });

    this.scope.listen(document, 'keydown', (e) => {
      if (e.key === 'Escape' && this.opened) {
        e.preventDefault();
        this.close();
      }
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  get currentId(): string | null {
    return this.opened ? (this.config?.id ?? null) : null;
  }

  open(config: ActionDockConfig): void {
    this.config = config;
    this.opened = true;
    this.el.hidden = false;
    this.el.dataset.open = 'true';
    this.el.dataset.dockId = config.id;
    this.el.setAttribute('aria-label', `${config.titleEn} ${config.titleZh}`);
    this.render();
    // 下一帧触发滑入过渡
    requestAnimationFrame(() => {
      if (this.opened) this.el.classList.add('is-open');
    });
  }

  update(config: ActionDockConfig): void {
    if (!this.opened) {
      this.open(config);
      return;
    }
    this.config = config;
    this.el.dataset.dockId = config.id;
    this.render();
  }

  close(silent = false): void {
    if (!this.opened) return;
    const onClose = this.config?.onClose;
    this.opened = false;
    this.el.classList.remove('is-open');
    this.el.dataset.open = 'false';
    this.el.hidden = true;
    this.config = null;
    mount(this.el);
    if (!silent) onClose?.();
  }

  private render(): void {
    const cfg = this.config;
    if (!cfg) return;

    const head = h(
      'div',
      { class: 'action-dock-head' },
      cfg.avatar ? h('span', { class: 'action-dock-avatar', 'aria-hidden': 'true' }, cfg.avatar) : null,
      h(
        'div',
        { class: 'action-dock-id' },
        h('div', { class: 'action-dock-title' }, bilingual(cfg.titleEn, cfg.titleZh, cfg.languageMode)),
        cfg.meta ? h('div', { class: 'action-dock-meta' }, cfg.meta) : null,
      ),
    );

    let center: HTMLElement;
    if (cfg.subStrip) {
      const sub = cfg.subStrip;
      center = h(
        'div',
        { class: 'action-dock-substrip' },
        h(
          'button',
          {
            type: 'button',
            class: 'dock-btn dock-btn-back',
            'aria-label': `${sub.backEn} ${sub.backZh}`,
            onclick: sub.onBack,
          },
          h('span', { class: 'dock-btn-ico', 'aria-hidden': 'true' }, '←'),
          bilingual(sub.backEn, sub.backZh, cfg.languageMode),
        ),
        h('div', { class: 'action-dock-subcontent' }, sub.content),
      );
    } else {
      center = h(
        'div',
        { class: 'action-dock-items' },
        cfg.items.map((item) => {
          const classes = [
            'dock-btn',
            item.variant && item.variant !== 'default' ? `dock-btn-${item.variant}` : '',
            item.active ? 'is-active' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return h(
            'button',
            {
              type: 'button',
              class: classes,
              disabled: item.disabled,
              'aria-pressed': item.active !== undefined ? (item.active ? 'true' : 'false') : undefined,
              'aria-label': item.ariaLabel ?? `${item.en} ${item.zh}`,
              dataset: { dockAction: item.id },
              onclick: item.onClick,
            },
            h('span', { class: 'dock-btn-ico', 'aria-hidden': 'true' }, item.icon),
            bilingual(item.en, item.zh, cfg.languageMode),
            item.badge ? h('span', { class: 'dock-btn-badge' }, item.badge) : null,
          );
        }),
      );
    }

    const closeBtn = h(
      'button',
      {
        type: 'button',
        class: 'dock-btn dock-btn-done',
        'aria-label': `${cfg.closeEn ?? 'Done'} ${cfg.closeZh ?? '收起'}`,
        onclick: () => this.close(),
      },
      bilingual(cfg.closeEn ?? 'Done', cfg.closeZh ?? '收起', cfg.languageMode),
    );

    mount(this.el, head, center, closeBtn);
  }
}
