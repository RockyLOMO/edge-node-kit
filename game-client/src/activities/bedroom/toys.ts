/**
 * 卧室 V3 玩具、玩具箱容器与故事书卡片控制器（Doc 37 M1 升级）：
 * - 故事书轻浮卡片：非模态、翻页朗读短句、不强制答题；
 * - 玩具箱真实缩略图：每个玩具（小熊、蓝球、绘本、各色积木、八音盒）均由共用渲染器
 *   renderSceneItemArtwork 绘制实际图形，绝不用统一 emoji 代替；
 * - 同时提供 buildToyboxPanelConfig 接入公共 EntityInteractionPanel，支持点击与拖出；
 * - 积木自然英语数数文案（One block! .. Four blocks!）。
 */
import type { Game } from '../../game';
import {
  BEDROOM_STORY_PAGES,
  SCENE_ITEM_DEF_MAP,
  type SceneItemInstance,
} from '../../core/interaction/object';
import { itemsInContainer, TOYBOX_MAX_CAPACITY, TOYBOX_OWNER } from '../../core/interaction/location';
import { renderSceneItemArtwork } from '../../renderers/interactiveObjects/bedroomObjects';
import { svgSpan } from '../../ui/rendering/art';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount } from '../../ui/dom';
import type { EntityPanelItem, ObjectMenuAction, ObjectMenuConfig } from '../../ui/scene/interaction/objectActionMenu';

export function blockCountPhrase(count: number): { en: string; zh: string } {
  if (count <= 1) return { en: 'One block!', zh: '1 块积木！' };
  if (count === 2) return { en: 'Two blocks!', zh: '2 块积木！' };
  if (count === 3) return { en: 'Three blocks!', zh: '3 块积木！' };
  return { en: 'Four blocks!', zh: '4 块积木！' };
}

/** 渲染单个卧室小物品的真实 SVG 缩略图节点（按 defId 区分小熊/球/书/各色积木/八音盒） */
export function renderSceneItemThumb(defId: string, size = 30): HTMLElement {
  const art = renderSceneItemArtwork(defId, false);
  const svg = `<svg viewBox="-16 -28 32 32" width="${size}" height="${size}" aria-hidden="true">${art}</svg>`;
  return svgSpan(svg, 'toybox-real-thumb');
}

export interface BedroomOverlayCallbacks {
  onTakeOutItem: (instanceId: string) => void;
  onStartItemDrag?: (instanceId: string, e: PointerEvent) => void;
  onPutPickedInBox: () => void;
  onCloseToybox: () => void;
  onStoryPageChange: (page: number | null) => void;
  onSpeakLine: (en: string) => void;
}

/** 构建玩具箱统一 EntityInteractionPanel 配置（真实 SVG 缩略图 + 数量 + 点取/拖出 + 放回） */
export function buildToyboxPanelConfig(opts: {
  game: Game;
  items: readonly SceneItemInstance[];
  pickedItemId: string | null;
  worldX: number;
  worldY: number;
  onListenNoun: () => void;
  onTakeOutItem: (instanceId: string) => void;
  onStartItemDrag?: (instanceId: string, e: PointerEvent) => void;
  onPutPickedInBox: () => void;
  onToggleLid: () => void;
  onOpenGames?: () => void;
  onClose?: () => void;
}): ObjectMenuConfig {
  const inside = itemsInContainer(opts.items, TOYBOX_OWNER);
  const isFull = inside.length >= TOYBOX_MAX_CAPACITY;
  const lang = opts.game.s.settings.languageMode;

  const panelItems: EntityPanelItem[] = inside.map((it) => {
    const def = SCENE_ITEM_DEF_MAP.get(it.defId);
    return {
      id: it.instanceId,
      en: def?.en ?? it.defId,
      zh: def?.zh ?? it.defId,
      icon: renderSceneItemThumb(it.defId, 32),
      kind: 'execute',
      draggable: Boolean(opts.onStartItemDrag),
      dataAttrs: {
        'data-toybox-take': it.instanceId,
        'data-item-def': it.defId,
      },
      onClick: () => opts.onTakeOutItem(it.instanceId),
      onDragStart: opts.onStartItemDrag ? (e) => opts.onStartItemDrag?.(it.instanceId, e) : undefined,
    };
  });

  const actions: ObjectMenuAction[] = [];
  if (opts.pickedItemId) {
    actions.push({
      id: 'put_in',
      icon: '📥',
      en: isFull ? 'Box Full' : 'Put In',
      zh: isFull ? '装满啦' : '放进去',
      variant: 'pink',
      disabled: isFull,
      kind: 'execute',
      onClick: () => opts.onPutPickedInBox(),
    });
  }
  if (opts.onOpenGames) {
    actions.push({
      id: 'games',
      icon: '🎮',
      en: 'Games',
      zh: '小游戏',
      variant: 'purple',
      kind: 'execute',
      onClick: () => opts.onOpenGames?.(),
    });
  }
  actions.push({
    id: 'close_lid',
    icon: '🎁',
    en: 'Close Box',
    zh: '合上箱盖',
    variant: 'cream',
    kind: 'execute',
    onClick: () => opts.onToggleLid(),
  });

  return {
    targetId: 'builtin:bedroom_toybox',
    titleEn: `Toy Box (${inside.length}/${TOYBOX_MAX_CAPACITY})`,
    titleZh: '玩具箱',
    icon: '🎁',
    languageMode: lang,
    worldX: opts.worldX,
    worldY: opts.worldY,
    worldWidth: 68,
    worldHeight: 62,
    preferredWidth: 248,
    items: panelItems,
    itemsEmptyEn: 'Empty — drag toys in!',
    itemsEmptyZh: '空空的，拖玩具进来吧',
    actions,
    onListenNoun: opts.onListenNoun,
    onClose: opts.onClose,
  };
}

/** 卧室故事书轻浮卡片（无黑色遮罩，点击空白或关闭即收起） */
export class BedroomStoryCard {
  readonly el: HTMLElement;
  private pageIndex: number | null = null;

  constructor(
    private readonly game: Game,
    private readonly cb: BedroomOverlayCallbacks,
  ) {
    this.el = h('section', {
      class: 'bedroom-story-card',
      'data-bedroom-story-card': 'true',
      role: 'region',
      'aria-label': '卧室故事书',
      hidden: true,
    });
  }

  get currentPage(): number | null {
    return this.pageIndex;
  }

  open(page = 0): void {
    this.pageIndex = Math.max(0, Math.min(BEDROOM_STORY_PAGES.length - 1, page));
    this.el.hidden = false;
    this.render();
    this.cb.onSpeakLine(BEDROOM_STORY_PAGES[this.pageIndex].en);
  }

  close(): void {
    if (this.pageIndex === null) return;
    this.pageIndex = null;
    this.el.hidden = true;
    mount(this.el);
    this.cb.onStoryPageChange(null);
  }

  private render(): void {
    if (this.pageIndex === null) return;
    const page = BEDROOM_STORY_PAGES[this.pageIndex];
    const lang = this.game.s.settings.languageMode;
    const total = BEDROOM_STORY_PAGES.length;

    mount(
      this.el,
      h(
        'div',
        { class: 'story-card-head' },
        h('span', { class: 'story-card-ico', 'aria-hidden': 'true' }, page.icon),
        h('span', { class: 'story-card-num' }, `${this.pageIndex + 1} / ${total}`),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn story-card-btn',
            'data-story-speak': 'true',
            'aria-label': 'Listen 朗读这一页',
            onclick: () => {
              this.game.audio.click();
              this.cb.onSpeakLine(page.en);
            },
          },
          '🔊',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn story-card-btn',
            'data-story-close': 'true',
            'aria-label': 'Close storybook 合上故事书',
            onclick: () => {
              this.game.audio.page();
              this.close();
            },
          },
          '✕',
        ),
      ),
      h('div', { class: 'story-card-text' }, bilingual(page.en, page.zh, lang)),
      h(
        'div',
        { class: 'story-card-nav' },
        h(
          'button',
          {
            type: 'button',
            class: 'candy-btn btn-cream story-nav-btn',
            'data-story-prev': 'true',
            disabled: this.pageIndex <= 0,
            onclick: () => {
              this.game.audio.page();
              const next = Math.max(0, (this.pageIndex ?? 0) - 1);
              this.pageIndex = next;
              this.cb.onStoryPageChange(next);
              this.render();
              this.cb.onSpeakLine(BEDROOM_STORY_PAGES[next].en);
            },
          },
          '‹ Prev',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'candy-btn btn-pink story-nav-btn',
            'data-story-next': 'true',
            onclick: () => {
              this.game.audio.page();
              if ((this.pageIndex ?? 0) >= total - 1) {
                this.close();
              } else {
                const next = (this.pageIndex ?? 0) + 1;
                this.pageIndex = next;
                this.cb.onStoryPageChange(next);
                this.render();
                this.cb.onSpeakLine(BEDROOM_STORY_PAGES[next].en);
              }
            },
          },
          this.pageIndex >= total - 1 ? 'Done ✓' : 'Next ›',
        ),
      ),
    );
  }
}

/** 卧室玩具箱兼容条（现优先由 EntityInteractionPanel 统一承接；保留此类以兼容旧引用并使用真实 SVG 缩略图） */
export class BedroomToyboxStrip {
  readonly el: HTMLElement;

  constructor(
    private readonly game: Game,
    private readonly cb: BedroomOverlayCallbacks,
  ) {
    this.el = h('div', {
      class: 'bedroom-toybox-strip',
      'data-bedroom-toybox-strip': 'true',
      role: 'region',
      'aria-label': '卧室玩具箱内容',
      hidden: true,
    });
  }

  sync(open: boolean, items: readonly SceneItemInstance[], pickedItemId: string | null): void {
    this.el.hidden = !open;
    if (!open) {
      mount(this.el);
      return;
    }
    const inside = itemsInContainer(items, TOYBOX_OWNER);
    const lang = this.game.s.settings.languageMode;
    const isFull = inside.length >= TOYBOX_MAX_CAPACITY;

    const chips = inside.map((it) => {
      const def = SCENE_ITEM_DEF_MAP.get(it.defId);
      return h(
        'button',
        {
          type: 'button',
          class: 'toybox-item-chip',
          'data-toybox-take': it.instanceId,
          'data-item-def': it.defId,
          'aria-label': `Take out ${def?.en ?? it.defId}`,
          onclick: () => this.cb.onTakeOutItem(it.instanceId),
        },
        renderSceneItemThumb(it.defId, 26),
        h('span', { class: 'toybox-item-name' }, def?.en ?? it.defId),
      );
    });

    const putBtn = pickedItemId
      ? h(
          'button',
          {
            type: 'button',
            class: 'candy-btn btn-pink toybox-put-btn',
            'data-toybox-put-picked': 'true',
            disabled: isFull,
            onclick: () => this.cb.onPutPickedInBox(),
          },
          bilingual(isFull ? 'Box Full' : 'Put In Box', isFull ? '装满啦' : '放进箱里', lang),
        )
      : null;

    mount(
      this.el,
      h(
        'div',
        { class: 'toybox-strip-head' },
        h('span', { class: 'toybox-strip-title' }, `🎁 Toy Box (${inside.length}/${TOYBOX_MAX_CAPACITY})`),
        putBtn,
        h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn toybox-close-btn',
            'data-close-toybox-strip': 'true',
            'aria-label': 'Close toy box 合上玩具箱',
            onclick: () => this.cb.onCloseToybox(),
          },
          '✕',
        ),
      ),
      h(
        'div',
        { class: 'toybox-strip-items' },
        chips.length > 0 ? chips : h('span', { class: 'toybox-empty-tip' }, 'Empty · 拖玩具进来吧'),
      ),
    );
  }
}
