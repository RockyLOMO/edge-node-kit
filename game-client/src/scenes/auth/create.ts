/**
 * 角色创建向导（51 号入口外壳 + 55 号七步创建 + 只读 CharacterPreview + 7 步进度条 + 右侧局内滚动）。
 * 保持所有现有步骤、选项、默认值、草稿仅活在本页与正式建号校验。
 */
import type { Game } from '../../game';
import type { Appearance, BodyType, ItemDef, Outfit, PetKind, Slot } from '../../core/types';
import { EYE_IDS, FAIRY_NAMES, PET_COLORS, SKIN_IDS, STARTER_DRESS_IDS, STARTER_SHOE_IDS, petColorOption, themeOf } from '../../core/save/default';
import { EYE_COLOR_CATALOG, SKIN_CATALOG, appearanceEntry } from '../../../../shared/actor/appearance';
import { makeId } from '../../core/rng';
import { OUTFIT_TEMPLATES, pickOutfitWithSeed, type OutfitPickResult } from '../../core/actor/outfitTemplates';
import { h, mount, withKeptFocus } from '../../ui/dom';
import { candyBtn, toast } from '../../ui/feedback';
import { artNode } from '../../ui/rendering/art';
import { createEntryShell, type EntryShellHandle } from '../../ui/entry/entryShell';
import { createCharacterPreview, type CharacterPreviewHandle, type CharacterPreviewState } from '../../ui/entry/characterPreview';
import { createEntryVoiceScope, type EntryVoiceScope } from '../../ui/entry/entryVoice';
import type { Scene } from '../../ui/shell';
import { renderPetSVG } from '../../renderers/actor/pets';


export const CREATE_STEP_KEYS = [
  'gender',
  'name',
  'look',
  'outfit',
  'room',
  'pet',
  'town',
] as const;

export type CreateStepKey = (typeof CREATE_STEP_KEYS)[number];

export interface CreateDraft {
  step: number;
  stepKey: CreateStepKey;
  bodyType: BodyType | null;
  nickname: string;
  skin: string;
  eyes: string;
  hairStyle: string;
  hairColor: string;
  dress: string;
  top: string;
  bottom: string;
  outerwear: string;
  shoes: string;
  socks: string;
  crown: string;
  bag: string;
  wings: string;
  wand: string;
  themeId: string;
  petKind: PetKind;
  petColor: string;
  petName: string;
  /** 55 号 §6：随机穿搭的可复现种子；每次点随机 +1，同一份草稿重复进入得到同一序列 */
  outfitSeed?: number;
}

type Draft = CreateDraft;

const STEPS = [
  { key: 'gender' as CreateStepKey, zh: '选择角色', short: '角色', en: 'Choose Character', promptEn: 'Choose your character.' },
  { key: 'name' as CreateStepKey, zh: '我是谁', short: '名字', en: 'Who Am I', promptEn: 'What is your name?' },
  { key: 'look' as CreateStepKey, zh: '我的样子', short: '外貌', en: 'My Look', promptEn: 'Choose your look.' },
  { key: 'outfit' as CreateStepKey, zh: '我的穿搭', short: '穿搭', en: 'My Outfit', promptEn: 'Choose your outfit.' },
  { key: 'room' as CreateStepKey, zh: '我的小屋', short: '小屋', en: 'My Room', promptEn: 'Choose your room.' },
  { key: 'pet' as CreateStepKey, zh: '第一位伙伴', short: '宠物', en: 'First Pet', promptEn: 'Choose your first pet.' },
  { key: 'town' as CreateStepKey, zh: '我的小镇', short: '小镇', en: 'My Town', promptEn: 'Welcome to Starry Town!' },
] as const;

const ROOM_THEME_VOICE: Readonly<Record<string, { labelEn: string; voiceEn: string }>> = {
  strawberry: { labelEn: 'Strawberry', voiceEn: 'Strawberry room.' },
  starry: { labelEn: 'Starry', voiceEn: 'Starry room.' },
  garden: { labelEn: 'Garden', voiceEn: 'Garden room.' },
};

/** 这些步骤可以直接跳过，保留默认选择（穿搭、小屋、宠物） */
const SKIPPABLE = new Set([3, 4, 5]);

export const BOY_DEFAULT_FIELDS = {
  nickname: '小星辰',
  skin: 'peach',
  eyes: 'brown',
  hairStyle: 'hair_boy_short',
  hairColor: 'hairc_brown',
  dress: 'dress_none',
  top: 'top_plain_star',
  bottom: 'bottom_denim_shorts',
  outerwear: 'outerwear_none',
  shoes: 'shoes_low_runner',
  socks: 'socks_crew_stripes',
  crown: 'crown_none',
} as const;

export const GIRL_DEFAULT_FIELDS = {
  nickname: '苏小莓',
  skin: 'peach',
  eyes: 'violet',
  hairStyle: 'hair_long',
  hairColor: 'hairc_yellow',
  dress: 'dress_pink',
  top: 'top_none',
  bottom: 'bottom_none',
  outerwear: 'outerwear_none',
  shoes: 'shoes_pink',
  socks: 'socks_none',
  crown: 'crown_gold',
} as const;

/**
 * 切换男孩/女孩身形时应用推荐默认值；若用户已手动编辑某字段（editedFields），则保留用户编辑值。
 */
export function applyBodyTypeDefaults(
  draft: CreateDraft,
  bodyType: BodyType,
  editedFields?: ReadonlySet<string>,
): CreateDraft {
  const defaults = bodyType === 'boy' ? BOY_DEFAULT_FIELDS : GIRL_DEFAULT_FIELDS;
  const next: CreateDraft = { ...draft, bodyType };
  for (const key of Object.keys(defaults) as Array<keyof typeof BOY_DEFAULT_FIELDS>) {
    if (!editedFields?.has(key)) {
      (next as unknown as Record<string, unknown>)[key] = defaults[key];
    }
  }
  return next;
}

function loadDraft(game: Game): Draft {
  const base: Draft = {
    step: 0,
    stepKey: 'gender',
    bodyType: null,
    nickname: GIRL_DEFAULT_FIELDS.nickname,
    skin: GIRL_DEFAULT_FIELDS.skin,
    eyes: GIRL_DEFAULT_FIELDS.eyes,
    hairStyle: GIRL_DEFAULT_FIELDS.hairStyle,
    hairColor: GIRL_DEFAULT_FIELDS.hairColor,
    dress: GIRL_DEFAULT_FIELDS.dress,
    top: GIRL_DEFAULT_FIELDS.top,
    bottom: GIRL_DEFAULT_FIELDS.bottom,
    outerwear: GIRL_DEFAULT_FIELDS.outerwear,
    shoes: GIRL_DEFAULT_FIELDS.shoes,
    socks: GIRL_DEFAULT_FIELDS.socks,
    crown: GIRL_DEFAULT_FIELDS.crown,
    bag: 'bag_none',
    wings: 'wings_none',
    wand: 'wand_none',
    themeId: 'strawberry',
    petKind: 'rabbit',
    petColor: 'white',
    petName: game.content.petDef('rabbit')?.defaultName ?? '棉花糖',
    outfitSeed: 1,
  };
  return base;
}

function outfitOf(d: Draft): Outfit {
  return {
    hairStyle: d.hairStyle,
    hairColor: d.hairColor,
    dress: d.dress,
    top: d.top,
    bottom: d.bottom,
    outerwear: d.outerwear,
    shoes: d.shoes,
    socks: d.socks,
    gloves: 'gloves_none',
    crown: d.crown,
    bag: d.bag,
    wings: d.wings,
    wand: d.wand,
    lips: 'lips_natural',
    blush: 'blush_pink',
    eyeshadow: 'eyes_none',
  };
}

export function createScene(game: Game): Scene {
  const c = game.content;
  const draft = loadDraft(game);
  // 最终确认的同一次建角在网络重试时保持角色 ID。
  const characterId = makeId('c');
  const editedFields = new Set<string>();
  let shell: EntryShellHandle | null = null;
  let preview: CharacterPreviewHandle | null = null;
  let entryVoice: EntryVoiceScope | null = null;
  let stepDotsHost: HTMLElement | null = null;
  let stepTitleHost: HTMLElement | null = null;
  let stepScrollHost: HTMLElement | null = null;
  let navHost: HTMLElement | null = null;
  let busy = false;
  /** 55 号创建页穿搭浏览方式：推荐模板 / 全部单品（只影响界面，不写存档） */
  let outfitBrowse: 'templates' | 'all' = 'all';

  const save = () => {
    draft.stepKey = STEPS[draft.step]?.key ?? 'gender';
  };
  const previewState = (): CharacterPreviewState => ({
    look: { appearance: { skin: draft.skin, eyes: draft.eyes, bodyType: draft.bodyType ?? 'girl' }, outfit: outfitOf(draft) },
    themeId: draft.themeId,
    petKind: draft.petKind,
    petColor: draft.petColor,
    nickname: draft.nickname,
    step: draft.step,
  });

  const paintPreview = () => {
    preview?.update(previewState());
  };

  const optionGrid = <T extends string>(
    label: string,
    options: Array<{ id: T; node: Element; name: string; hint?: string; voiceEn?: string }>,
    current: T,
    onPick: (id: T) => void,
  ): HTMLElement =>
    h(
      'div',
      { class: 'opt-group' },
      h('h4', { class: 'opt-title' }, label),
      h(
        'div',
        { class: 'opt-grid', role: 'radiogroup', 'aria-label': label },
        options.map((o) =>
          h(
            'button',
            {
              type: 'button',
              role: 'radio',
              'aria-checked': o.id === current ? 'true' : 'false',
              class: `opt-tile${o.id === current ? ' selected' : ''}`,
              title: o.hint ? `${o.hint} · ${o.name}` : o.name,
              'data-opt-id': o.id,
              onclick: () => {
                game.audio.click();
                onPick(o.id);
                const spoken = o.voiceEn ?? o.hint;
                if (spoken) entryVoice?.speak(`create.opt.${o.id}`, spoken, { replay: true });
              },
            },
            h('span', { class: 'opt-art' }, o.node),
            h('span', { class: 'opt-name' }, o.name),
            o.hint ? h('span', { class: 'opt-hint' }, o.hint) : null,
          ),
        ),
      ),
    );

  const itemOptions = (ids: string[], size = 48) =>
    ids
      .filter((id) => c.item(id))
      .map((id) => {
        const item = c.item(id) as ItemDef;
        const canonical = appearanceEntry(id);
        const en = canonical?.en ?? item.en;
        return { id, node: artNode(c, item.assetId, { size }), name: item.zh, hint: en, voiceEn: en };
      });

  const markEdited = (field: string) => {
    editedFields.add(field);
  };

  const randomLook = () => {
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(Math.random() * a.length)];
    draft.skin = pick(SKIN_IDS);
    draft.eyes = pick(EYE_IDS);
    draft.hairStyle = pick(c.itemsInCategory('hair').filter((i) => i.slot === 'hairStyle' && i.price === 0)).id;
    draft.hairColor = pick(c.itemsInCategory('hair').filter((i) => i.slot === 'hairColor' && i.price === 0)).id;
    markEdited('skin');
    markEdited('eyes');
    markEdited('hairStyle');
    markEdited('hairColor');
  };

  /**
   * 55 号 §6：随机穿搭 = 可复现 seed + 推荐模板（先抽模板与配色，再取合法的免费单品，主色最多 2 个）。
   * 只动穿搭槽位，不碰名字、小屋主题与宠物；每次点击把种子 +1，同一份草稿里的序列可复现。
   */
  const randomOutfit = () => {
    const seed = ((draft.outfitSeed ?? 0) + 1) >>> 0;
    draft.outfitSeed = seed;
    const picked = pickOutfitWithSeed(seed, draft.bodyType ?? 'girl', c.raw.items.items, { freeOnly: true });
    const s = picked.slots;
    if (s.dress !== undefined) draft.dress = s.dress;
    if (s.top !== undefined) draft.top = s.top;
    if (s.bottom !== undefined) draft.bottom = s.bottom;
    if (s.outerwear !== undefined) draft.outerwear = s.outerwear;
    if (s.shoes !== undefined) draft.shoes = s.shoes;
    if (s.socks !== undefined) draft.socks = s.socks;
    if (s.crown !== undefined) draft.crown = s.crown;
    if (s.bag !== undefined) draft.bag = s.bag;
    if (s.wings !== undefined) draft.wings = s.wings;
    if (s.wand !== undefined) draft.wand = s.wand;
    for (const field of ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks', 'crown', 'bag', 'wings', 'wand']) {
      markEdited(field);
    }
  };

  /** 把 pickOutfitWithSeed 的槽位写回草稿（随机与模板共用） */
  const assignOutfitSlots = (picked: OutfitPickResult): void => {
    const s = picked.slots;
    if (s.dress !== undefined) draft.dress = s.dress;
    if (s.top !== undefined) draft.top = s.top;
    if (s.bottom !== undefined) draft.bottom = s.bottom;
    if (s.outerwear !== undefined) draft.outerwear = s.outerwear;
    if (s.shoes !== undefined) draft.shoes = s.shoes;
    if (s.socks !== undefined) draft.socks = s.socks;
    if (s.crown !== undefined) draft.crown = s.crown;
    if (s.bag !== undefined) draft.bag = s.bag;
    if (s.wings !== undefined) draft.wings = s.wings;
    if (s.wand !== undefined) draft.wand = s.wand;
    for (const field of ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks', 'crown', 'bag', 'wings', 'wand']) markEdited(field);
  };

  /** 55 号 U07：点选一套推荐模板，按当前种子取一套合法的免费单品（同一模板多套可选） */
  const applyOutfitTemplate = (templateId: string): void => {
    const seed = ((draft.outfitSeed ?? 0) + 1) >>> 0;
    draft.outfitSeed = seed;
    const picked = pickOutfitWithSeed(seed, draft.bodyType ?? 'girl', c.raw.items.items, { freeOnly: true, templateId });
    if (picked.templateId !== templateId) {
      toast('这套模板有付费单品，先在「全部单品」看看免费款吧～', 'info', 2600);
      return;
    }
    assignOutfitSlots(picked);
    save();
    drawStepBody();
    paintPreview();
  };

  /** 55 号 §6：第 0 步必须明确选择身形；切换时仅在用户未编辑相应字段时换默认，否则保留 */
  const pickBodyType = (bodyType: BodyType) => {
    Object.assign(draft, applyBodyTypeDefaults(draft, bodyType, editedFields));
  };

  const steps: Array<() => HTMLElement> = [
    // 0 选择角色 Choose Character（55 号：新增性别步，新档无默认已选）
    () =>
      h(
        'div',
        { class: 'step-body' },
        h('p', { class: 'muted small' }, '你想扮演男孩还是女孩？· Boy or Girl? Choose your character.'),
        optionGrid(
          '角色 · Character',
          (['boy', 'girl'] as const).map((id) => {
            const label = id === 'boy' ? { zh: '男孩', en: 'Boy' } : { zh: '女孩', en: 'Girl' };
            return {
              id,
              name: label.zh,
              hint: label.en,
              voiceEn: `${label.en}.`,
              node: h('span', { class: 'gender-chip', 'data-gender': id }, id === 'boy' ? '👦' : '👧'),
            };
          }),
          (draft.bodyType ?? ('' as BodyType)),
          (id) => {
            pickBodyType(id);
            save();
            drawHeaderAndNav();
            drawStepBody();
            paintPreview();
          },
        ),
      ),
    // 1 我是谁 Who Am I
    () => {
      const nickInput = h('input', {
        id: 'nickname',
        class: 'text-input',
        type: 'text',
        maxlength: 12,
        value: draft.nickname,
        autocomplete: 'off',
        'aria-label': '昵称',
        oninput: (e: Event) => {
          draft.nickname = (e.target as HTMLInputElement).value;
          markEdited('nickname');
          save();
          paintPreview();
        },
      });
      entryVoice?.bindFieldFocus(nickInput, 'create.field.name', 'Name.');
      return h(
        'div',
        { class: 'step-body' },
        h('label', { class: 'field-label', for: 'nickname' }, '你想叫什么名字？ · What is your name?'),
        h(
          'div',
          { class: 'row' },
          nickInput,
          candyBtn('🎲 随机童话名 · Random', 'cream', () => {
            draft.nickname = FAIRY_NAMES[Math.floor(Math.random() * FAIRY_NAMES.length)];
            const input = stepScrollHost?.querySelector<HTMLInputElement>('#nickname');
            if (input) input.value = draft.nickname;
            save();
            paintPreview();
            // 仅读固定语义 Random name，绝不朗读自定义姓名
            entryVoice?.speak('create.random.name', 'Random name.', { replay: true });
          }),
        ),
        h('p', { class: 'muted small' }, '随便取一个可爱的童话名字吧！Pick a lovely fairy-tale name.'),
      );
    },
    // 2 我的样子 My Look
    () =>
      h(
        'div',
        { class: 'step-body step-grid-2x2' },
        h(
          'div',
          { class: 'step-toolbar' },
          candyBtn('🎲 随机一下 · Random', 'cream', () => {
            randomLook();
            save();
            drawStepBody();
            paintPreview();
            entryVoice?.speak('create.random.look', 'Random look.', { replay: true });
          }),
        ),
        optionGrid(
          '肤色 · Skin Tone',
          SKIN_CATALOG.map((entry) => ({
            id: entry.id,
            name: entry.zh.replace('肤色', ''),
            hint: entry.en,
            voiceEn: `${entry.en}.`,
            node: h('span', { class: 'skin-dot', style: { background: entry.swatch ?? '#FFE2CE' } }),
          })),
          draft.skin,
          (id) => {
            draft.skin = id;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
        optionGrid(
          '眼睛 · Eye Color',
          EYE_COLOR_CATALOG.map((entry) => ({
            id: entry.id,
            name: entry.zh.replace('瞳孔', ''),
            hint: entry.en,
            voiceEn: `${entry.en}.`,
            node: h('span', { class: 'skin-dot', style: { background: entry.swatch ?? '#9333EA' } }),
          })),
          draft.eyes,
          (id) => {
            draft.eyes = id;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
        optionGrid(
          '发型 · Hairstyle',
          itemOptions(c.itemsInCategory('hair').filter((i) => i.slot === 'hairStyle' && i.price === 0).map((i) => i.id), 36),
          draft.hairStyle,
          (id) => {
            draft.hairStyle = id;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
        optionGrid(
          '发色 · Hair Color',
          itemOptions(c.itemsInCategory('hair').filter((i) => i.slot === 'hairColor' && i.price === 0).map((i) => i.id), 36),
          draft.hairColor,
          (id) => {
            draft.hairColor = id;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
      ),
    // 3 我的穿搭 My Outfit
    () =>
      h(
        'div',
        { class: 'step-body step-grid-2x3', 'data-outfit-browse': outfitBrowse },
        h(
          'div',
          { class: 'step-toolbar row-between' },
          h(
            'div',
            { class: 'row', 'data-outfit-browse-tabs': 'true' },
            candyBtn('✨ 推荐模板 · Templates', outfitBrowse === 'templates' ? 'pink' : 'cream', () => {
              outfitBrowse = 'templates';
              drawStepBody();
            }, { class: 'btn-sm', 'data-outfit-browse-tab': 'templates' }),
            candyBtn('👗 全部单品 · All', outfitBrowse === 'all' ? 'pink' : 'cream', () => {
              outfitBrowse = 'all';
              drawStepBody();
            }, { class: 'btn-sm', 'data-outfit-browse-tab': 'all' }),
          ),
          candyBtn('🎲 随机穿搭 · Random', 'cream', () => {
            randomOutfit();
            save();
            drawStepBody();
            paintPreview();
            entryVoice?.speak('create.random.outfit', 'Random outfit.', { replay: true });
          }),
        ),
        h(
          'div',
          { class: 'outfit-template-panel', 'data-outfit-template-panel': 'true' },
          h('p', { class: 'muted small' }, '选一套喜欢的风格，再点一下可以换同风格的另一套搭配。Pick a style — tap again for another mix.'),
          h(
            'div',
            { class: 'outfit-template-grid', role: 'group', 'aria-label': '推荐穿搭模板' },
            ...OUTFIT_TEMPLATES.map((tpl) => {
              const eligible = pickOutfitWithSeed(1, draft.bodyType ?? 'girl', c.raw.items.items, { freeOnly: true, templateId: tpl.id }).templateId === tpl.id;
              return h(
                'button',
                {
                  type: 'button',
                  class: 'outfit-template-card',
                  'data-outfit-template': tpl.id,
                  'data-template-eligible': eligible ? 'true' : 'false',
                  disabled: !eligible,
                  title: eligible ? `${tpl.nameEn} · ${tpl.nameZh}` : `${tpl.nameEn} · ${tpl.nameZh}（需拥有付费单品）`,
                  onclick: () => {
                    game.audio.click();
                    applyOutfitTemplate(tpl.id);
                  },
                },
                h('strong', null, tpl.nameEn),
                h('span', null, tpl.nameZh),
                !eligible ? h('em', { class: 'outfit-template-lock' }, '需拥有 · Locked') : null,
              );
            }),
          ),
        ),
        optionGrid('裙子 · Dress', itemOptions(['dress_none', ...STARTER_DRESS_IDS, 'dress_galaxy_ball'], 32), draft.dress, (id) => {
          draft.dress = id;
          if (id !== 'dress_none') {
            draft.top = 'top_none';
            draft.bottom = 'bottom_none';
          }
          markEdited('dress');
          save();
          drawStepBody();
          paintPreview();
        }),
        ...(() => {
          const freeIds = (slot: Slot) =>
            c.raw.items.items.filter((i) => i.slot === slot && i.price === 0).map((i) => i.id);
          const extra: HTMLElement[] = [];
          const topIds = freeIds('top');
          if (topIds.length > 0) {
            extra.push(
              optionGrid('上衣 · Top', itemOptions(topIds, 32), draft.top, (id) => {
                draft.top = id;
                if (id !== 'top_none') draft.dress = 'dress_none';
                markEdited('top');
                save();
                drawStepBody();
                paintPreview();
              }),
            );
          }
          const bottomIds = freeIds('bottom');
          if (bottomIds.length > 0) {
            extra.push(
              optionGrid('下装 · Bottom', itemOptions(bottomIds, 32), draft.bottom, (id) => {
                draft.bottom = id;
                if (id !== 'bottom_none') draft.dress = 'dress_none';
                markEdited('bottom');
                save();
                drawStepBody();
                paintPreview();
              }),
            );
          }
          const outerIds = freeIds('outerwear');
          if (outerIds.length > 0) {
            extra.push(
              optionGrid('外套 · Outerwear', itemOptions(outerIds, 32), draft.outerwear, (id) => {
                draft.outerwear = id;
                markEdited('outerwear');
                save();
                drawStepBody();
                paintPreview();
              }),
            );
          }
          const sockIds = freeIds('socks');
          if (sockIds.length > 0) {
            extra.push(
              optionGrid('袜子 · Socks', itemOptions(sockIds, 32), draft.socks, (id) => {
                draft.socks = id;
                markEdited('socks');
                save();
                drawStepBody();
                paintPreview();
              }),
            );
          }
          return extra;
        })(),
        optionGrid('鞋子 · Shoes', itemOptions([...STARTER_SHOE_IDS, 'shoes_low_runner', 'shoes_high_canvas'], 32), draft.shoes, (id) => {
          draft.shoes = id;
          markEdited('shoes');
          save();
          drawStepBody();
          paintPreview();
        }),
        optionGrid('头饰 · Crown', itemOptions(['crown_none', 'crown_gold', 'crown_bow', 'crown_crystal_tiara', 'crown_bunny_ears'], 32), draft.crown, (id) => {
          draft.crown = id;
          save();
          drawStepBody();
          paintPreview();
        }),
        optionGrid('包包 · Bag', itemOptions(['bag_none', 'bag_heart', 'bag_bunny', 'bag_ribbon'], 32), draft.bag, (id) => {
          draft.bag = id;
          save();
          drawStepBody();
          paintPreview();
        }),
        optionGrid('翅膀 · Wings', itemOptions(['wings_none', 'wings_pink'], 32), draft.wings, (id) => {
          draft.wings = id;
          save();
          drawStepBody();
          paintPreview();
        }),
        optionGrid('魔杖 · Wand', itemOptions(['wand_none', 'wand_star'], 32), draft.wand, (id) => {
          draft.wand = id;
          save();
          drawStepBody();
          paintPreview();
        }),
      ),
    // 4 我的小屋 My Room
    () =>
      h(
        'div',
        { class: 'step-body' },
        h('p', { class: 'muted small' }, 'Your home is ready! 你的小屋已经布置好了'),
        optionGrid(
          '小屋主题 · Room Theme',
          c.starterThemes().map((t) => {
            const meta = ROOM_THEME_VOICE[t.id] ?? { labelEn: t.id, voiceEn: `${t.id} room.` };
            return {
              id: t.id,
              name: t.name,
              hint: meta.labelEn,
              voiceEn: meta.voiceEn,
              node: h('span', { class: 'theme-chip', style: { background: t.wall, borderColor: t.accent } }, h('span', { class: 'theme-floor', style: { background: t.floor } })),
            };
          }),
          draft.themeId,
          (id) => {
            draft.themeId = id;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
      ),
    // 5 第一位伙伴 First Pet
    () => {
      const petDef = c.petDef(draft.petKind);
      const petEn = petDef?.en ?? draft.petKind;
      const petNameInput = h('input', {
        id: 'petname',
        class: 'text-input',
        type: 'text',
        maxlength: 8,
        value: draft.petName,
        'aria-label': '伙伴的名字',
        oninput: (e: Event) => {
          draft.petName = (e.target as HTMLInputElement).value;
          save();
        },
      });
      entryVoice?.bindFieldFocus(petNameInput, 'create.field.pet-name', 'Pet name.');
      return h(
        'div',
        { class: 'step-body step-pet-body' },
        h('p', { class: 'muted small' }, '选一位小伙伴和它的毛色吧！Choose your pet & color!'),
        optionGrid(
          '选小伙伴 · Choose Pet',
          c.raw.scenes.pets.map((p) => {
            const col = p.id === draft.petKind ? draft.petColor : PET_COLORS[p.id][0].id;
            return {
              id: p.id,
              name: p.name,
              hint: p.en,
              voiceEn: p.en,
              node: h('span', { html: renderPetSVG(p.id, p, { size: 54, color: col, happy: true }) }),
            };
          }),
          draft.petKind,
          (id) => {
            draft.petKind = id;
            draft.petColor = PET_COLORS[id][0].id;
            draft.petName = c.petDef(id)?.defaultName ?? draft.petName;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
        optionGrid(
          '毛色 · Pet Color',
          PET_COLORS[draft.petKind].map((col) => ({
            id: col.id,
            name: col.zh,
            hint: col.en,
            voiceEn: `${col.en} ${petEn}.`,
            node: h('span', { class: 'skin-dot', style: { background: col.color, boxShadow: `0 0 0 2px ${col.stroke}` } }),
          })),
          draft.petColor,
          (id) => {
            draft.petColor = id;
            save();
            drawStepBody();
            paintPreview();
          },
        ),
        h('div', { class: 'pet-name-row' }, h('label', { class: 'field-label', for: 'petname' }, '伙伴名字 · Pet Name'), petNameInput),
      );
    },
    // 6 我的小镇 My Town
    () =>
      h(
        'div',
        { class: 'step-body final' },
        h(
          'div',
          { class: 'glass-card summary' },
          h(
            'p',
            null,
            h('b', null, draft.nickname),
            ' 和 ',
            h('b', null, `${petColorOption(draft.petKind, draft.petColor).zh}${draft.petName}`),
            ' 即将搬进「',
            themeOf(c, draft.themeId).name,
            '」。',
          ),
          h('p', { class: 'muted' }, `Welcome to Starry Town! 你会得到 ${c.raw.economy.startCoins} 星星币与新家钥匙。`),
        ),
        h('p', { class: 'muted small' }, '确认之后才会生成正式角色。Confirm to start your adventure!'),
      ),
  ];

  const drawHeaderAndNav = (): void => {
    if (stepDotsHost) {
      mount(
        stepDotsHost,
        STEPS.map((st, i) =>
          h(
            'li',
            { class: `step-dot${i === draft.step ? ' active' : ''}${i < draft.step ? ' done' : ''}`, 'aria-current': i === draft.step ? 'step' : undefined },
            h('span', { class: 'step-dot-n' }, i < draft.step ? '✓' : String(i + 1)),
            h('span', { class: 'step-dot-t' }, `${st.short}`),
          ),
        ),
      );
    }
    if (stepTitleHost) {
      const curStep = STEPS[draft.step];
      mount(
        stepTitleHost,
        h(
          'button',
          {
            type: 'button',
            class: 'step-title-replay-btn',
            'aria-label': `重听当前步骤提示：${curStep.promptEn}`,
            onclick: () => entryVoice?.speak(`create.step.${draft.step}`, curStep.promptEn, { replay: true }),
          },
          h('h2', { class: 'step-title' }, `${draft.step + 1}. ${curStep.zh}`),
          h('span', { class: 'step-title-en' }, `${curStep.en} 🔊`),
        ),
      );
    }
    if (navHost) {
      const last = draft.step === STEPS.length - 1;
      const moveStep = (nextIdx: number) => {
        draft.step = Math.max(0, Math.min(STEPS.length - 1, nextIdx));
        save();
        drawStepAll();
        // 切步合并为目标步自然引导句（只播一句，不叠读 Next + 标题）
        entryVoice?.speak(`create.step.${draft.step}`, STEPS[draft.step].promptEn, { replay: true });
      };
      mount(
        navHost,
        draft.step > 0
          ? candyBtn('← 上一步 Back', 'cream', () => moveStep(draft.step - 1))
          : candyBtn('← 返回 Back', 'cream', () => {
              entryVoice?.speak('common.ui.back', 'Back.');
              game.go('/');
            }),
        h(
          'div',
          { class: 'entry-create-nav-center' },
          h('span', { class: 'entry-create-autosave' }, `${draft.step + 1} / ${STEPS.length}`),
          SKIPPABLE.has(draft.step)
            ? candyBtn('跳过这一步 →', 'cream', () => moveStep(draft.step + 1))
            : null,
        ),
        last
          ? candyBtn('🗝️ 拿到钥匙，开始！Start', 'gold', () => void finish(), { disabled: busy })
          : candyBtn('下一步 →', 'pink', () => moveStep(draft.step + 1), {
              class: 'btn-next',
              disabled: draft.step === 0 && draft.bodyType === null,
            }),
      );
    }
  };

  const drawStepBody = (): void => {
    if (!stepScrollHost) return;
    const prevTop = stepScrollHost.scrollTop;
    const active = document.activeElement as HTMLElement | null;
    const activeOpt = active?.dataset?.optId ?? null;
    withKeptFocus(() => {
      mount(stepScrollHost!, steps[draft.step]());
    });
    stepScrollHost.scrollTop = prevTop;
    if (activeOpt) {
      stepScrollHost.querySelector<HTMLElement>(`[data-opt-id="${CSS.escape(activeOpt)}"]`)?.focus({ preventScroll: true });
    }
  };

  const drawStepAll = (): void => {
    draft.step = Math.max(0, Math.min(STEPS.length - 1, draft.step));
    drawHeaderAndNav();
    drawStepBody();
    paintPreview();
  };

  const finish = async (): Promise<void> => {
    if (busy) return;
    entryVoice?.speak('create.finish', 'Start your new life!');
    busy = true;
    drawHeaderAndNav();
    const res = await game.createProfile({
      characterId,
      nickname: draft.nickname,
      appearance: { skin: draft.skin, eyes: draft.eyes, bodyType: draft.bodyType ?? 'girl' } as Appearance,
      outfit: outfitOf(draft),
      themeId: draft.themeId,
      petKind: draft.petKind,
      petColor: draft.petColor,
      petName: draft.petName,
    });
    busy = false;
    if (res?.ok) {
      game.audio.fanfare();
      game.go('home');
      return;
    }
    drawHeaderAndNav();
    if (res === null) {
      entryVoice?.speak('entry.auth.try-again', 'Please try again.');
      toast('Connect to enter town / 连上网络后再进小镇', 'gentle');
    }
  };

  return {
    mount(view) {
      shell = createEntryShell({ page: 'create' });
      entryVoice = createEntryVoiceScope(game, shell.root);
      preview = createCharacterPreview(c, previewState(), {
        onRotate: (_facing, voiceEn) => entryVoice?.speak(`create.rotate.${_facing}`, voiceEn, { replay: true }),
      });
      stepDotsHost = h('ol', { class: 'step-dots', 'aria-label': '创建进度' });
      stepTitleHost = h('div', { class: 'step-head' });
      stepScrollHost = h('div', { class: 'create-step-scroll' });
      navHost = h('div', { class: 'entry-create-nav' });

      const header = h(
        'header',
        { class: 'entry-create-header' },
        h(
          'div',
          { class: 'entry-create-title-row' },
          h('h1', { class: 'entry-create-title' }, 'Create Your Character · 创建你的角色'),
          entryVoice.createMuteButton(),
        ),
        stepDotsHost,
      );
      const stepsCard = h('section', { class: 'create-steps' }, stepTitleHost, stepScrollHost);
      const layout = h('div', { class: 'create-layout' }, preview.root, stepsCard);

      mount(shell.contentHost, h('div', { class: 'entry-create-shell' }, header, layout, navHost));
      mount(view, shell.root);
      drawStepAll();
    },
    unmount() {
      entryVoice?.dispose();
      entryVoice = null;
      preview?.dispose();
      preview = null;
      shell?.dispose();
      shell = null;
      stepDotsHost = null;
      stepTitleHost = null;
      stepScrollHost = null;
      navHost = null;
    },
  };
}
