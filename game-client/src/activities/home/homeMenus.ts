/**
 * 秘密小屋统一物品/人物/宠物就近分页菜单构建器（Doc 36 §5 / §9 / §14）。
 *
 * 从 roomEditor.ts 拆出独立模块，防止主编辑器继续膨胀（补充建议 #6）：
 * - 所有配置均输出标准 ObjectMenuConfig，由共享 EntityInteractionPanel 渲染与分页；
 * - 严格按真实库存 / 姿态 / 解锁状态生成按钮，不虚构厨房食材或解锁项；
 * - 卫生间台盆区分 Wash hands / Wash face，马桶统一 Pee / Poop / Flush / Stand Up（Flush 坐立皆可）；
 * - 全部动作通过 SceneVoiceQueue 播放完整自然英语变体句，名词重听不消耗轮换游标。
 */
import { renderFurnitureSVG } from '../../renderers/home/furniture';
import { WARDROBE_MENU_TOOLS } from '../../ui/actor/wardrobeCatalogView';
import type { Game } from '../../game';
import type { FurnitureDef, PetActionId } from '../../core/types';
import type { RoomCharacterAction, SeatTarget } from '../../renderers/home/roomScene';
import { deriveRecipeShoppingList, physicalOfSave } from '../../core/inventory/inventory';
import type { ObjectMenuAction, ObjectMenuConfig } from '../../ui/scene/interaction/objectActionMenu';
import type { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import type { MoveStyle } from '../../core/scene/movement/movementIntent';
import { renderBubblesIconSVG } from '../../renderers/icons';
import { tableFoodStacks } from './mealVisit';

export interface HomeMenuHost {
  readonly game: Game;
  readonly voiceQueue: SceneVoiceQueue;
  readonly activeSeat: SeatTarget | null;
  readonly bathtubWaterOn?: boolean;
  /** 浴缸里现在有没有泡泡（加泡泡后、出浴消散完之前） */
  readonly bathFoamActive?: boolean;
  readonly isSleepingOnBed: boolean;
  readonly charAction: RoomCharacterAction;
  readonly activePetAction?: string;
  readonly petWishActive: boolean;
  speakGroupAndBubble(x: number, y: number, groupId: string, icon: string, tag: string): void;
  speakNounAndBubble(x: number, y: number, en: string, zh: string): void;
  closeMenu(): void;
  // 卫生间回调
  runSinkAction(kind: 'wash_hands' | 'wash_face'): void;
  runBathtubAction(kind: 'toggle_bath' | 'add_bubbles' | 'toggle_water'): void;
  /** 50 号：院子泳池下水 / 上岸 / 泼水，宠物小屋门口看看 */
  runPoolAction?(kind: 'get_in' | 'get_out' | 'splash'): void;
  lookInPetHouse?(): void;
  runSwingAction?(kind: 'sit' | 'push' | 'get_off'): void;
  // 厨房回调
  toggleFridgeDoor(targetId: string, worldX: number, worldY: number): boolean;
  openKitchenModal(entry: 'fridge' | 'stove' | 'dining'): void;
  // 衣柜/梳妆台回调
  toggleWardrobe(targetId: string, worldX: number, worldY: number, openOnly?: boolean): void;
  openFullWardrobe(): void;
  twirlAtMirror(targetId: string, worldX: number, worldY: number): void;
  // 宠物统一子页回调（全部在 EntityInteractionPanel 内切换，不跳回旧顶部 dock）
  readonly petPanelTab?: 'actions' | 'play' | 'dress' | 'wish';
  setPetPanelTab?(tab: 'actions' | 'play' | 'dress' | 'wish'): void;
  runPetPlayMode?(mode: 'ball' | 'chase' | 'hide' | 'give'): void;
  equipPetAccessory?(itemId: string): void;
  startPetWish?(): void;
  // 主角与宠物回调
  runPlayerAction(act: RoomCharacterAction | 'call_pet' | 'stand_up'): void;
  /** 49 号 §3.1：移动风格（人物动作菜单的 Skip 开关，跨场景保留）；两个都给才出现 Skip 按钮 */
  readonly moveStyle?: MoveStyle;
  toggleSkipStyle?(): void;
  runPetQuickAction(id: PetActionId): void;
  openFullPetDock(subMode?: 'actions' | 'play' | 'dress' | 'wish'): void;
}

const PET_MENU_LABELS: Record<PetActionId, readonly [string, string, string]> = {
  feed: ['🍎', 'Feed', '喂食'],
  pet: ['🤚', 'Pat', '摸摸'],
  play: ['🎾', 'Play', '一起玩'],
  brush: ['💇', 'Brush', '梳毛'],
  wash: ['🛁', 'Bath', '洗澡'],
  sleep: ['💤', 'Sleep', '睡觉'],
};

/** 1. 卫生间台盆（Wash hands / Wash face 明确分离） */
export function buildSinkMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  return {
    targetId: 'builtin:bath_sink',
    titleEn: 'Washbasin',
    titleZh: '洗手台盆',
    icon: '🚰',
    languageMode: lang,
    worldX: x,
    worldY: y - 48,
    worldWidth: 68,
    worldHeight: 84,
    onListenNoun: () => host.speakNounAndBubble(x, y - 82, 'Washbasin', '洗手台盆'),
    actions: [
      {
        id: 'wash_hands',
        icon: '🧼',
        en: 'Wash hands',
        zh: '洗手',
        variant: 'mint',
        active: host.activeSeat?.kind === 'sink' && host.activeSeat.fx === 'wash',
        onClick: () => host.runSinkAction('wash_hands'),
      },
      {
        id: 'wash_face',
        icon: '💦',
        en: 'Wash face',
        zh: '洗脸',
        variant: 'pink',
        active: host.activeSeat?.kind === 'sink' && host.activeSeat.fx === 'wash_face',
        onClick: () => host.runSinkAction('wash_face'),
      },
    ],
  };
}

/** 50 号 §4：院子泳池（Take a swim / Get out；在水里时多一个 Splash）。点水面本身也能游过去 */
export function buildPoolMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const inPool = host.activeSeat?.kind === 'pool';
  return {
    targetId: 'builtin:garden_pool',
    titleEn: 'Swimming Pool',
    titleZh: '泳池',
    icon: '🏊',
    languageMode: lang,
    worldX: x,
    worldY: y - 42,
    worldWidth: 118,
    worldHeight: 74,
    onListenNoun: () => host.speakNounAndBubble(x, y - 78, 'Swimming Pool', '泳池'),
    actions: [
      {
        id: inPool ? 'pool_out' : 'pool_in',
        icon: inPool ? '🌞' : '🏊',
        en: inPool ? 'Get out' : 'Take a swim',
        zh: inPool ? '上岸' : '去游泳',
        variant: 'pink',
        active: inPool,
        onClick: () => host.runPoolAction?.(inPool ? 'get_out' : 'get_in'),
      },
      ...(inPool
        ? [
            {
              id: 'splash',
              icon: '💧',
              en: 'Splash!',
              zh: '泼水',
              variant: 'purple',
              onClick: () => host.runPoolAction?.('splash'),
            } satisfies ObjectMenuAction,
          ]
        : []),
    ],
  };
}

/** 50 号 §4：院子宠物小屋（看看里面） */
export function buildPetHouseMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  return {
    targetId: 'builtin:garden_pet_house',
    titleEn: 'Pet House',
    titleZh: '宠物小屋',
    icon: '🏡',
    languageMode: lang,
    worldX: x,
    worldY: y - 42,
    worldWidth: 96,
    worldHeight: 70,
    onListenNoun: () => host.speakNounAndBubble(x, y - 78, 'Pet House', '宠物小屋'),
    actions: [
      {
        id: 'look_inside',
        icon: '👀',
        en: 'Look inside',
        zh: '看看里面',
        variant: 'cream',
        onClick: () => host.lookInPetHouse?.(),
      },
    ],
  };
}

/** 院子秋千菜单（坐上来 / 荡高一点 / 下来） */
export function buildSwingMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const onSwing = host.activeSeat?.id === 'garden_swing';
  return {
    targetId: 'builtin:garden_swing',
    titleEn: 'Swing',
    titleZh: '秋千',
    icon: '🌸',
    languageMode: lang,
    worldX: x,
    worldY: y - 54,
    worldWidth: 80,
    worldHeight: 92,
    onListenNoun: () => host.speakNounAndBubble(x, y - 92, 'Swing', '秋千'),
    actions: onSwing
      ? [
          {
            id: 'swing_push',
            icon: '🌬️',
            en: 'Push Higher!',
            zh: '荡高一点',
            variant: 'pink',
            kind: 'edit',
            onClick: () => host.runSwingAction?.('push'),
          },
          {
            id: 'swing_off',
            icon: '😊',
            en: 'Get Off',
            zh: '下来',
            variant: 'cream',
            onClick: () => host.runSwingAction?.('get_off'),
          },
        ]
      : [
          {
            id: 'swing_sit',
            icon: '🌸',
            en: 'Swing',
            zh: '荡秋千',
            variant: 'pink',
            onClick: () => host.runSwingAction?.('sit'),
          },
        ],
  };
}

/** 3. 卫生间泡泡浴缸（Take a bath / Get out + Turn on/off water + Add bubbles，Doc 38 M2 §5.1） */
export function buildBathtubMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const inBath = host.activeSeat?.kind === 'bathtub';
  const waterOn = Boolean(host.bathtubWaterOn);
  return {
    targetId: 'builtin:bath_tub',
    titleEn: 'Bathtub',
    titleZh: '泡泡浴缸',
    icon: '🛁',
    languageMode: lang,
    worldX: x,
    worldY: y - 42,
    worldWidth: 118,
    worldHeight: 74,
    onListenNoun: () => host.speakNounAndBubble(x, y - 78, 'Bathtub', '泡泡浴缸'),
    actions: [
      {
        id: inBath ? 'bath_end' : 'bath',
        icon: inBath ? '✨' : '🛁',
        en: inBath ? 'Get out' : 'Take a bath',
        zh: inBath ? '洗完出来' : '泡泡泡澡',
        variant: 'pink',
        active: inBath,
        onClick: () => host.runBathtubAction('toggle_bath'),
      },
      {
        id: waterOn ? 'water_off' : 'water_on',
        icon: waterOn ? '🚿' : '🚰',
        en: waterOn ? 'Turn off the water' : 'Turn on the water',
        zh: waterOn ? '关水' : '放水',
        variant: 'mint',
        active: waterOn,
        kind: 'edit',
        onClick: () => host.runBathtubAction('toggle_water'),
      },
      {
        id: 'bubbles',
        icon: { svg: renderBubblesIconSVG(22) },
        en: 'Bubbles',
        zh: '加泡泡',
        variant: 'purple',
        active: Boolean(host.bathFoamActive),
        onClick: () => host.runBathtubAction('add_bubbles'),
      },
    ],
  };
}

/** 4. 厨房冰箱（内建 + 已摆放粉色冰箱共用，真实检测库存） */
export function buildFridgeMenu(
  host: HomeMenuHost,
  targetId: string,
  titleEn: string,
  titleZh: string,
  x: number,
  y: number,
  isOpen: boolean,
): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const physical = physicalOfSave(host.game.s);
  const totalCount = physical.stacks.reduce((count, stack) => stack.itemKind === 'pantry'
    && stack.location.kind === 'home_container' && stack.location.containerId === 'fridge'
    ? count + stack.quantity : count, 0);

  return {
    targetId,
    titleEn,
    titleZh,
    icon: '🧊',
    languageMode: lang,
    worldX: x,
    worldY: y - 58,
    onListenNoun: () => host.speakNounAndBubble(x, y - 94, titleEn, titleZh),
    onMore: () => {
      if (!isOpen) host.toggleFridgeDoor(targetId, x, y);
      host.closeMenu();
      host.openKitchenModal('fridge');
    },
    actions: [
      {
        id: isOpen ? 'close' : 'open',
        icon: isOpen ? '🚪' : '❄️',
        en: isOpen ? 'Close' : 'Open',
        zh: isOpen ? '关门' : '开门',
        variant: 'cream',
        active: isOpen,
        onClick: () => {
          host.toggleFridgeDoor(targetId, x, y);
        },
      },
      {
        id: 'take_food',
        icon: '🥕',
        en: 'Take food',
        zh: '拿食材',
        variant: 'mint',
        badge: totalCount > 0 ? String(totalCount) : undefined,
        onClick: () => {
          if (!isOpen) host.toggleFridgeDoor(targetId, x, y);
          host.speakGroupAndBubble(x, y - 88, totalCount ? 'take_food' : 'empty_fridge', '❄️', 'fridge');
          host.closeMenu();
          host.openKitchenModal('fridge');
        },
      },
    ],
  };
}

/** 5. 厨房灶台 / 烤箱 / 小厨房（真实检测可烹饪菜谱） */
export function buildStoveMenu(
  host: HomeMenuHost,
  targetId: string,
  titleEn: string,
  titleZh: string,
  x: number,
  y: number,
): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const physical = physicalOfSave(host.game.s);
  const session = physical.kitchenV1?.session;
  const recipe = deriveRecipeShoppingList(physical, session?.recipeKey ?? physical.selectedRecipeKey, undefined, host.game.s.profile.characterId);

  return {
    targetId,
    titleEn,
    titleZh,
    icon: '🍳',
    languageMode: lang,
    worldX: x,
    worldY: y - 52,
    onListenNoun: () => host.speakNounAndBubble(x, y - 88, titleEn, titleZh),
    actions: [
      {
        id: 'cook',
        icon: '🔥',
        en: 'Cook',
        zh: '做菜',
        variant: 'pink',
        badge: recipe?.totalMissing ? String(recipe.totalMissing) : undefined,
        onClick: () => {
          host.speakGroupAndBubble(x, y - 86, 'cook', '🍳', 'stove');
          host.closeMenu();
          host.openKitchenModal('stove');
        },
      },
    ],
  };
}

/** 6. 厨房餐桌（真实检测已有菜肴/甜点，绝不空盘假吃） */
export function buildDiningMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const dishCount = tableFoodStacks(host.game).reduce((count, stack) => count + stack.quantity, 0);

  return {
    targetId: 'builtin:dining',
    titleEn: 'Dining Table',
    titleZh: '温馨餐桌',
    icon: '🍽️',
    languageMode: lang,
    worldX: x,
    worldY: y - 48,
    onListenNoun: () => host.speakNounAndBubble(x, y - 84, 'Dining Table', '温馨餐桌'),
    actions: [
      {
        id: 'table_dishes',
        icon: '🍽️',
        en: 'Table dishes',
        zh: '看看餐桌',
        variant: 'pink',
        badge: dishCount > 0 ? String(dishCount) : undefined,
        onClick: () => {
          host.closeMenu();
          host.openKitchenModal('dining');
        },
      },
    ],
  };
}

/** 7. 已摆放衣柜 / 梳妆台就近菜单（区分镜子、试衣抽屉与 More 完整衣橱） */
export function buildWardrobeOrVanityMenu(
  host: HomeMenuHost,
  targetId: string,
  def: FurnitureDef,
  isVanity: boolean,
  isOpen: boolean,
  x: number,
  y: number,
): ObjectMenuConfig {
  const lang = host.game.s.settings.languageMode;
  const actions: ObjectMenuAction[] = [];
  const icon = isVanity ? { svg: renderFurnitureSVG(def) } : '👗';
  if (isVanity) {
    actions.push({
      id: 'mirror',
      icon,
      en: 'Mirror',
      zh: '照镜子',
      variant: 'pink',
      onClick: () => host.twirlAtMirror(targetId, x, y),
    });
  }
  actions.push(
    {
      id: isOpen ? 'close' : 'open',
      icon: isOpen ? '🚪' : '👗',
      en: isOpen ? 'Close' : 'Open',
      zh: isOpen ? '关门' : '打开',
      variant: 'cream',
      active: isOpen,
      onClick: () => host.toggleWardrobe(targetId, x, y, false),
    },
    {
      id: 'try_on',
      icon: '✨',
      en: 'Try on',
      zh: '试穿',
      variant: 'mint',
      kind: 'navigate',
      onClick: () => host.toggleWardrobe(targetId, x, y, true),
    },
  );
  return {
    targetId,
    titleEn: def.en,
    titleZh: def.name,
    icon,
    languageMode: lang,
    worldX: x,
    worldY: y - 52,
    worldWidth: 74,
    worldHeight: 110,
    ...WARDROBE_MENU_TOOLS,
    onListenNoun: () => host.speakNounAndBubble(x, y - 88, def.en, def.name),
    onMore: () => {
      host.closeMenu();
      host.openFullWardrobe();
    },
    actions,
  };
}

/**
 * 主角的原地动作（Dance / Jump / Sing / Wave / Sit Down / Lie Down）和叫宠物：五张地图共用的公共人物动作配置。
 * 49 号 §3.1：Skip 不在这里——它是移动风格开关，不是原地动作（站着不动时切换，画面不变，下一次移动才变）。
 */
export const PLAYER_MENU_ACTIONS: ReadonlyArray<{ id: RoomCharacterAction | 'call_pet'; icon: string; en: string; zh: string; variant?: ObjectMenuAction['variant'] }> = [
  { id: 'dance', icon: '💃', en: 'Dance', zh: '跳舞', variant: 'pink' },
  { id: 'jump', icon: '⭐️', en: 'Jump', zh: '跳跃', variant: 'gold' },
  { id: 'call_pet', icon: '🐾', en: 'Call Pet', zh: '叫宠物', variant: 'purple' },
  { id: 'sing', icon: '🎤', en: 'Sing', zh: '唱歌', variant: 'mint' },
  { id: 'wave', icon: '👋', en: 'Wave', zh: '招手', variant: 'cream' },
  { id: 'sit_floor', icon: '🧘', en: 'Sit Down', zh: '坐地上', variant: 'cream' },
  { id: 'lie_floor', icon: '🌙', en: 'Lie Down', zh: '躺地上', variant: 'cream' },
];

/** 8. 主角就近分页菜单（坐/躺时 Stand Up 置顶，其余按常用动作排序） */
export function buildPlayerMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const s = host.game.s;
  const lang = s.settings.languageMode;
  const needStand = Boolean(
    host.activeSeat ||
      host.isSleepingOnBed ||
      host.charAction === 'sit_floor' ||
      host.charAction === 'lie_floor' ||
      host.charAction === 'sleep',
  );
  const actions: ObjectMenuAction[] = [];
  if (needStand) {
    actions.push({
      id: 'stand_up',
      icon: '😊',
      en: host.isSleepingOnBed ? 'Wake Up' : 'Stand Up',
      zh: host.isSleepingOnBed ? '起床' : '站起来',
      variant: 'pink',
      onClick: () => host.runPlayerAction('stand_up'),
    });
  }
  for (const item of PLAYER_MENU_ACTIONS) {
    actions.push({
      id: item.id,
      icon: item.icon,
      en: item.en,
      zh: item.zh,
      variant: item.variant,
      active: host.charAction === item.id,
      onClick: () => host.runPlayerAction(item.id),
    });
    // 49 号 §3.1：Jump 后面是移动风格开关 Skip——开着时走路都是蹦跳（选中态 = 开着）
    if (item.id === 'jump' && host.toggleSkipStyle) {
      actions.push({
        id: 'skip',
        icon: '🐇',
        en: 'Skip',
        zh: '蹦跳',
        variant: 'cream',
        active: host.moveStyle === 'skip',
        onClick: () => host.toggleSkipStyle!(),
      });
    }
  }
  return {
    targetId: 'actor:player',
    titleEn: s.profile.nickname,
    titleZh: '我的动作',
    icon: '🌟',
    languageMode: lang,
    worldX: x,
    worldY: y - 74,
    onListenNoun: () => host.speakNounAndBubble(x, y - 92, 'Person', s.profile.nickname),
    actions,
  };
}

/** 9. 宠物就近分页菜单（Play / Dress / Wish 统一作为 EntityInteractionPanel 子页，绝不跳回顶部旧 dock） */
export function buildPetMenu(host: HomeMenuHost, x: number, y: number): ObjectMenuConfig {
  const s = host.game.s;
  const pet = s.pet;
  const def = host.game.content.petDef(pet.kind);
  const lang = s.settings.languageMode;
  const petNounEn = host.game.content.raw.skills.words.find((w) => w.id === pet.kind)?.en ?? def?.name ?? 'Pet';
  const activeTab = host.petPanelTab ?? 'actions';

  const tabs = host.setPetPanelTab
    ? [
        { id: 'actions', icon: '🐾', en: 'Care', zh: '照顾' },
        { id: 'play', icon: '🎾', en: 'Play', zh: '玩耍' },
        { id: 'dress', icon: '🎀', en: 'Dress', zh: '饰品' },
        { id: 'wish', icon: '🌟', en: 'Wish', zh: '心愿' },
      ]
    : undefined;

  if (activeTab === 'play' && host.runPetPlayMode) {
    return {
      targetId: 'actor:pet',
      titleEn: pet.name,
      titleZh: `${def?.name ?? '小伙伴'} ❤️${pet.affinity}`,
      icon: '🎾',
      languageMode: lang,
      worldX: x,
      worldY: y - 34,
      worldWidth: 60,
      worldHeight: 62,
      tabs,
      activeTabId: 'play',
      onSelectTab: (id) => host.setPetPanelTab?.(id as 'actions' | 'play' | 'dress' | 'wish'),
      onListenNoun: () => host.speakNounAndBubble(x, y - 64, petNounEn, def?.name ?? pet.name),
      actions: [
        { id: 'play_ball', icon: '🔵', en: 'Fetch', zh: '扔球', variant: 'pink', kind: 'execute', onClick: () => host.runPetPlayMode?.('ball') },
        { id: 'play_chase', icon: '✨', en: 'Chase', zh: '追光点', variant: 'gold', kind: 'execute', onClick: () => host.runPetPlayMode?.('chase') },
        { id: 'play_hide', icon: '🙈', en: 'Hide', zh: '躲猫猫', variant: 'purple', kind: 'execute', onClick: () => host.runPetPlayMode?.('hide') },
        { id: 'play_give', icon: '🧸', en: 'Give Toy', zh: '给玩具', variant: 'mint', kind: 'execute', onClick: () => host.runPetPlayMode?.('give') },
      ],
    };
  }

  if (activeTab === 'dress' && host.equipPetAccessory) {
    const ownedAcc = host.game.content
      .itemsInCategory('pet')
      .filter((it) => it.slot === 'petAcc' && (it.none || s.inventory.ownedItems.includes(it.id)));
    return {
      targetId: 'actor:pet',
      titleEn: pet.name,
      titleZh: '宠物饰品',
      icon: '🎀',
      languageMode: lang,
      worldX: x,
      worldY: y - 34,
      worldWidth: 60,
      worldHeight: 62,
      tabs,
      activeTabId: 'dress',
      onSelectTab: (id) => host.setPetPanelTab?.(id as 'actions' | 'play' | 'dress' | 'wish'),
      onListenNoun: () => host.speakNounAndBubble(x, y - 64, petNounEn, def?.name ?? pet.name),
      items: ownedAcc.map((it) => ({
        id: it.id,
        en: it.en,
        zh: it.zh,
        icon: it.none ? '🚫' : '🎀',
        worn: pet.accessory === it.id,
        active: pet.accessory === it.id,
        kind: 'execute' as const,
        onClick: () => host.equipPetAccessory?.(it.id),
      })),
      actions: [],
    };
  }

  if (activeTab === 'wish' && host.startPetWish) {
    return {
      targetId: 'actor:pet',
      titleEn: pet.name,
      titleZh: '观察小伙伴',
      icon: '🌟',
      languageMode: lang,
      worldX: x,
      worldY: y - 34,
      worldWidth: 60,
      worldHeight: 62,
      tabs,
      activeTabId: 'wish',
      onSelectTab: (id) => host.setPetPanelTab?.(id as 'actions' | 'play' | 'dress' | 'wish'),
      onListenNoun: () => host.speakNounAndBubble(x, y - 64, petNounEn, def?.name ?? pet.name),
      actions: [
        {
          id: 'pet_wish_start',
          icon: '💛',
          en: 'Check Mood',
          zh: '看看需要什么',
          variant: 'purple',
          kind: 'execute',
          onClick: () => host.startPetWish?.(),
        },
      ],
    };
  }

  const unlockedActs: ObjectMenuAction[] = [];
  const lockedActs: ObjectMenuAction[] = [];

  for (const actDef of host.game.content.raw.scenes.petActions) {
    const id = actDef.id;
    // Doc 38 M2 §5.4 / T15：已有独立 Play 页签时，Care 页不再重复出现 Play 按钮
    if (id === 'play' && host.setPetPanelTab) continue;
    const unlocked = pet.unlockedActions.includes(id);
    const isWake = id === 'sleep' && pet.sleeping;
    const [ico, baseEn, baseZh] = PET_MENU_LABELS[id];
    const isPlayTab = id === 'play' && Boolean(host.setPetPanelTab);
    const item: ObjectMenuAction = {
      id: isWake ? 'pet_wake' : `pet_${id}`,
      icon: isWake ? '☀️' : ico,
      en: isWake ? 'Wake Up' : baseEn,
      zh: isWake ? '叫醒' : baseZh,
      variant: isWake ? 'gold' : id === 'play' ? 'pink' : 'cream',
      kind: isPlayTab ? 'navigate' : 'execute',
      active: host.activePetAction === id || isWake,
      locked: !unlocked,
      disabled: !unlocked,
      onClick: () => {
        if (id === 'play') {
          if (host.setPetPanelTab) {
            host.setPetPanelTab('play');
          } else {
            host.closeMenu();
            host.openFullPetDock('play');
          }
          return;
        }
        host.runPetQuickAction(id);
      },
    };
    if (!unlocked) {
      lockedActs.push(item);
    } else if (isWake) {
      unlockedActs.unshift(item);
    } else {
      unlockedActs.push(item);
    }
  }

  if (!host.setPetPanelTab) {
    unlockedActs.push(
      {
        id: 'pet_dress',
        icon: '🎀',
        en: 'Dress',
        zh: '戴饰品',
        variant: 'pink',
        kind: 'navigate',
        onClick: () => {
          host.closeMenu();
          host.openFullPetDock('dress');
        },
      },
      {
        id: 'pet_wish',
        icon: '🌟',
        en: 'Wish',
        zh: '听心愿',
        variant: 'purple',
        kind: 'navigate',
        active: host.petWishActive,
        onClick: () => {
          host.closeMenu();
          host.openFullPetDock('wish');
        },
      },
    );
  }

  return {
    targetId: 'actor:pet',
    titleEn: pet.name,
    titleZh: `${def?.name ?? '小伙伴'} ❤️${pet.affinity}`,
    icon: '🐾',
    languageMode: lang,
    worldX: x,
    worldY: y - 34,
    worldWidth: 60,
    worldHeight: 62,
    tabs,
    activeTabId: 'actions',
    onSelectTab: host.setPetPanelTab
      ? (id) => host.setPetPanelTab?.(id as 'actions' | 'play' | 'dress' | 'wish')
      : undefined,
    onListenNoun: () => host.speakNounAndBubble(x, y - 64, petNounEn, def?.name ?? pet.name),
    actions: [...unlockedActs, ...lockedActs],
  };
}
