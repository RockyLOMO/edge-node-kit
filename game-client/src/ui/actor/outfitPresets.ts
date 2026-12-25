/**
 * 55 号 §7：搭配方案（Outfit Presets）共享弹窗。
 *
 * 衣柜完整面板、美容院自由装扮共用同一套保存 / 缩略图列表 / 应用 / 删除界面：
 * - 保存与应用的拥有权校验在规则核心（savePreset / setOutfit）统一执行，覆盖全部 16 槽（含隐藏槽）；
 * - 同名同搭配重复保存不会增加条数（规则核心去重，按钮在提交期间也禁用）；
 * - 应用走调用方传入的 game.do(setOutfit)，不直接改写存档，云同步 / 合并仍由唯一存档 owner 处理。
 */
import type { Game } from '../../game';
import type { Outfit, WardrobePreset } from '../../core/types';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { bilingual } from '../education/bilingual';
import { h, mount } from '../dom';
import { candyBtn, openModal, type ModalHandle } from '../feedback';

export interface OutfitPresetsModalOptions {
  /** 当前界面上展示的造型（保存时读取） */
  getOutfit: () => Outfit;
  /** 应用一套已有方案（调用方通过 game.do setOutfit 落盘） */
  applyOutfit: (outfit: Outfit) => Promise<unknown> | unknown;
  /** 应用方案后的界面刷新回调 */
  onApplied?: () => void;
}

export function openOutfitPresetsModal(game: Game, opts: OutfitPresetsModalOptions): ModalHandle {
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);
  const input = h('input', {
    class: 'text-input',
    type: 'text',
    maxlength: 8,
    placeholder: 'Name this outfit 给这套搭配起个名字',
    'aria-label': 'Outfit name 搭配方案名称',
  }) as HTMLInputElement;
  const list = h('div', { class: 'preset-list' });
  let saving = false;

  const thumb = (outfit: Outfit): HTMLElement => {
    const el = h('span', { class: 'preset-bust' });
    el.innerHTML = renderCharacterSVG({ appearance: game.s.profile.appearance, outfit }, game.content, { still: true, shadow: false }).replace('viewBox="0 0 320 400"', 'viewBox="58 6 204 204"');
    return el;
  };

  const apply = async (preset: WardrobePreset): Promise<void> => {
    await opts.applyOutfit(preset.outfit);
    opts.onApplied?.();
  };

  const paint = (): void => {
    const presets = game.s.inventory.presets;
    mount(
      list,
      presets.length
        ? h(
            'ul',
            null,
            ...presets.map((p) =>
              h(
                'li',
                { class: 'preset-row', 'data-preset-id': p.id },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'preset-thumb',
                    title: `穿上「${p.name}」`,
                    'aria-label': `Apply outfit ${p.name}`,
                    onclick: () => void apply(p),
                  },
                  thumb(p.outfit),
                ),
                h('span', { class: 'preset-name' }, p.name),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'icon-pill-btn',
                    'aria-label': `Delete outfit 删除搭配${p.name}`,
                    onclick: () => void game.do({ type: 'deletePreset', presetId: p.id }),
                  },
                  '✕',
                ),
              ),
            ),
          )
        : h('p', { class: 'muted' }, label('No saved outfits yet. You can keep up to 20.', '还没有保存的搭配。最多可以存 20 套。')),
    );
  };

  let saveBtn: HTMLButtonElement;
  async function save(): Promise<void> {
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    try {
      const ok = await game.do({ type: 'savePreset', name: input.value, outfit: opts.getOutfit() });
      if (ok) {
        game.audio.sparkle();
        game.speakAction('Outfit saved.');
        paint();
      }
    } finally {
      saving = false;
      if (saveBtn.isConnected) saveBtn.disabled = false;
    }
  }

  saveBtn = candyBtn(['💾 ', label('Save This Outfit', '保存现在的搭配')], 'purple', () => void save(), {
    'data-outfit-preset-save': 'true',
  });
  paint();

  const handle: ModalHandle = openModal({
    title: 'Outfit Presets 搭配方案',
    titleContent: ['💾 ', label('Outfit Presets', '搭配方案')],
    className: 'modal-wide',
    content: h(
      'div',
      { 'data-outfit-presets-modal': 'true' },
      h('div', { class: 'row' }, input, saveBtn),
      list,
    ),
    actions: [{ label: label('Got It', '知道啦'), variant: 'pink' }],
  });
  const offSub = game.subscribe(paint);
  const originalClose = handle.close;
  handle.close = () => {
    offSub();
    originalClose();
  };
  return handle;
}
