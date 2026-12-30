import { photoPreview } from '../../ui/scene/save/photoPreview';
import { beginReceipt } from '../../storage/economyReceipt';
/**
 * 星光手机（Star Phone AppShell — Doc 37 `13 & `16.3 + 用户批准补充项 #2 / #4）。
 *
 * 严格约束：
 * - 真实手机壳与可扩展桌面应用容器（状态栏、AppRegistry、桌面网格、返回/回桌面导航）；
 * - 严禁任何一键传送 / 自动移动角色 / 跨场景路由（绝不调用 game.go / game.goScene）；
 * - 联系人 100% 均为真实人类（克莱尔镇长、阿阳哥哥、小枫哥哥、安娜姐姐、莉莉姐姐、白雪小公主）；
 * - 心愿板唯一入口收归星光手机内「Wishes / 心愿板」App，只接取/管理与文字步行指引；
 * - 短信 App 接入服务端键集分页收件箱/会话、镇长克莱尔新手引导（阅读回执）、每日零花钱（已读后领取、满钱包留余、离线横幅与同 commandId 重试）；
 *   发消息 = 和居民聊天：每位居民一个上游会话，服务端流式转发，回答逐字出现并逐句朗读（微软在线语音，失败退回设备语音）；
 * - 天气 App 调用同源服务端代理 `/api/v1/weather` 展示真实城市当前天气 + 逐小时 + 3 天预报（做法同 xiaofan-home-android：自己的城市列表，可添加 / 切换 / 删除；绝不修改小屋模拟天气，失败诚实报错可重试）；
 * - 相机 / 相册 / 浏览器 / 儿童频道（Kids TV）为产品明确授权的诚实占位 App（不请求系统权限、不伪造功能、不跳转）；
 * - 顶部是 App 级别的导航栏（返回图标 + 标题 + 操作图标，只在 App 里出现），底部是手机系统级别的后退 / 桌面；外框固定，内容在手机内部滚动；
 * - 新消息提醒仅在收到新 seq 时触发一次（手机图标轻抖 + 未读角标 + 轻提示音 + 温和可选震动），60s 仅前台轮询。
 */
import { worldClock } from '../../core/scene/clock/worldClock';
import { formatMinuteOfDay, localMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import type { Game } from '../../game';
import type { AlbumRecord, QuestTemplate, StickerDef, StickerUnlock } from '../../core/types';
import type {
  PhoneChatMessageDto,
  PhoneInboxDto,
  PhoneMessageDto,
  PhoneThreadPageDto,
  WeatherDto,
} from '../../../../shared/protocol';
import { kitchenCategory, kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { SpeechChunker, englishPrefixOf, splitBilingualReply } from '../../../../shared/phone/phoneChat';
import { sumCash } from '../../core/economy/currency';
import { cleanText } from '../../core/save/default';
import { resolveResidentProfile } from '../../core/actor/residentProfile';
import { residentStoryPage } from '../../ui/scene/actor/residentStoryPage';
import { HUMAN_NPC_IDS, resolveHumanNpcId, type HumanNpcId } from '../../core/actor/humanNpcs';
import { physicalOfSave } from '../../core/inventory/inventory';
import { stickerUnlockHint as stickerUnlockHintText } from '../../core/education/progress';
import { canStart, draftOf, offerWishes, offeredStories, questStepScene, stepText } from '../../core/education/quests';
import { hashSeed, makeId } from '../../core/rng';
import { HOME_DISHES } from '../../core/inventory/shopCatalog';
import { recipeCards, recipeFilters, filterRecipes, type RecipeFilter } from '../../ui/kitchen/recipeBook';
import { homeRecipeChoices, recipeShoppingList, renderRecipeShoppingRows } from '../kitchen/recipeShoppingView';
import { cancelMealInvitation, inviteMeal, mealInvitationStatus } from '../home/mealVisit';
import { tierLabel, tierOf } from '../../core/education/tiers';
import { ApiError, NetworkError } from '../../auth/api';
import { renderFoodSVG, renderIngredientSVG } from '../../renderers/kitchen/food';
import { renderDishSVG } from '../../renderers/kitchen/foodStages';
import { kitchenUtensil, type KitchenUtensil } from '../../renderers/kitchen/utensils';
import { renderPhoneGlyphSVG, renderPhoneWallpaperSVG, renderWeatherIconSVG, type WeatherArtKind } from '../../renderers/phone/phoneArt';
import {
  ECONOMY_REQUEST_TIMEOUT_MS,
  isEconomyOnline,
  renderOfflineEconomyBanner,
  shouldUseServerEconomy,
} from '../../storage/economyGateway';
import { bilingual } from '../../ui/education/bilingual';
import { presentAppointments } from '../../core/scene/boutique/appointments';
import { cardFor, exportPhoto, photoActions } from './photoActions';
import { createPhoneCameraBooth, type CameraBoothHandle } from './cameraBooth';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, flyCoinsFrom, motionOn, openModal, showSuccessToast, toast, type ModalHandle } from '../../ui/feedback';
import { triggerCelebration } from '../../ui/motion/celebration';
import { SceneScope, type Disposer } from '../../ui/scope';
import { npcAvatar, pendingStoryChoice, residentName, sceneName, stickerNode } from '../../ui/kit';
import { residentMeetingHint, residentStatus, residentStatusLines } from '../../ui/scene/actor/residentStatus';
import { worldNpcs } from '../../ui/scene/actor/worldNpcs';
import { requestLocateResident } from '../../ui/scene/actor/residentLocate';
import { setHudPhoneUnreadCount } from '../../ui/shell';
import { phoneNotificationStore } from '../../ui/phone/phoneNotificationStore';
import { PhoneSpeech } from '../../ui/phone/phoneSpeech';
import { parseHash } from '../../ui/router';

export type StarPhoneAppId =
  | 'home'
  | 'messages'
  | 'contacts'
  | 'wishes'
  | 'weather'
  | 'stickers'
  | 'photos'
  | 'recipes'
  | 'camera'
  | 'browser'
  | 'kidsTv';

/** 兼容旧调用方的 Tab 名称 */
export type StarPhoneTab = StarPhoneAppId | 'call' | 'apps';

export interface PhoneAppDef {
  readonly id: Exclude<StarPhoneAppId, 'home'>;
  readonly icon: string;
  readonly en: string;
  readonly zh: string;
  readonly accent: string;
  readonly placeholder?: boolean;
}

/** 手机桌面可扩展的 App 注册表（Doc 38 M7b `16.1：贴纸/相册/食谱全部真可用；相机、浏览器、儿童频道为诚实占位） */
export const PHONE_APPS: readonly PhoneAppDef[] = [
  { id: 'messages', icon: '💬', en: 'Messages', zh: '短信', accent: '#10B981' },
  { id: 'contacts', icon: '👥', en: 'Contacts', zh: '联系人', accent: '#3B82F6' },
  { id: 'wishes', icon: '💌', en: 'Wishes', zh: '心愿板', accent: '#EC4899' },
  { id: 'weather', icon: '⛅', en: 'Weather', zh: '天气', accent: '#0EA5E9' },
  { id: 'stickers', icon: '⭐', en: 'Stickers', zh: '贴纸', accent: '#F59E0B' },
  { id: 'photos', icon: '🖼️', en: 'Photos', zh: '相册', accent: '#F43F5E' },
  { id: 'recipes', icon: '📖', en: 'Recipes', zh: '食谱', accent: '#14B8A6' },
  { id: 'kidsTv', icon: '📺', en: 'Kids TV', zh: '儿童频道', accent: '#F97316', placeholder: true },
  { id: 'camera', icon: '📷', en: 'Camera', zh: '相机', accent: '#8B5CF6' },
  { id: 'browser', icon: '🌐', en: 'Browser', zh: '浏览器', accent: '#64748B', placeholder: true },
];

/**
 * 手机壁纸（程序化 SVG，无外部素材）：铺在所有 App 界面最底层，不参与点击；每次 render() 重新挂载。
 */
function renderWallpaper(): HTMLElement {
  return h('div', { class: 'sp-wallpaper', 'aria-hidden': 'true' }, svgNode(renderPhoneWallpaperSVG()));
}

export interface StarPhoneContact {
  readonly npcId: HumanNpcId;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly roleEn: string;
  readonly roleZh: string;
  readonly greetingEn: string;
  readonly greetingZh: string;
  readonly whereEn: string;
  readonly whereZh: string;
  readonly accent: string;
}

/** 联系人列表：100% 真实人类居民（Doc 37 `12.1 & `13.2） */
export const STAR_PHONE_CONTACTS: readonly StarPhoneContact[] = [
  {
    npcId: 'claire',
    nameEn: 'Mayor Claire',
    nameZh: '克莱尔镇长',
    roleEn: 'Starry Town Mayor',
    roleZh: '小镇镇长 · 新手向导',
    greetingEn: 'Hello! I am Mayor Claire. Welcome to Starry Town!',
    greetingZh: '你好呀！我是克莱尔镇长，欢迎搬进星语小镇！',
    whereEn: 'Find me near the Town Plaza fountain!',
    whereZh: '我在星语小镇中央喷泉广场等你哦。',
    accent: '#F472B6',
  },
  {
    npcId: 'leo',
    nameEn: 'Leo',
    nameZh: '阿阳哥哥',
    roleEn: 'Star Supermarket',
    roleZh: '星光超市老板',
    greetingEn: 'Welcome to Star Supermarket! Push a cart and pick fresh food.',
    greetingZh: '欢迎来星光超市！推上小推车，挑新鲜蔬果和海鲜回家做饭吧。',
    whereEn: 'Walk to Market Square (NE) → Star Supermarket.',
    whereZh: '去小镇东北角「超市与甜品街」的星光超市找我吧。',
    accent: '#10B981',
  },
  {
    npcId: 'ethan',
    nameEn: 'Ethan',
    nameZh: '小枫哥哥',
    roleEn: 'Magic Bakery',
    roleZh: '魔法面包房老板',
    greetingEn: 'Welcome to Magic Bakery! What sweet treat would you like?',
    greetingZh: '欢迎来魔法面包房！甜甜圈、蛋糕和奶茶刚刚烤好哦。',
    whereEn: 'Walk to Market Square (NE) → Magic Bakery.',
    whereZh: '去小镇东北角「超市与甜品街」的魔法面包房找我吧。',
    accent: '#F59E0B',
  },
  {
    npcId: 'anna',
    nameEn: 'Anna',
    nameZh: '安娜姐姐',
    roleEn: 'Starlight Beauty Salon',
    roleZh: '星光美容院发型师',
    greetingEn: 'Welcome to Starlight Beauty Salon! Ready for bubbles and a new hairstyle?',
    greetingZh: '欢迎来星光美容院！泡泡洗头和星光编发都准备好啦。',
    whereEn: 'Walk to Home & Magic Lane (NW) → Starlight Beauty Salon.',
    whereZh: '去小镇西北角「小屋与魔法街」的星光美容院找我吧。',
    accent: '#A855F7',
  },
  {
    npcId: 'lily',
    nameEn: 'Miss Lily',
    nameZh: '莉莉姐姐',
    roleEn: 'Fashion Designer',
    roleZh: '星光时尚馆设计师',
    greetingEn: 'Welcome to Starry Fashion House! Try any dress at the Magic Mirror.',
    greetingZh: '欢迎来星光时尚馆！在魔镜前可以免费试穿所有漂亮衣服哦。',
    whereEn: 'Look for me in the garden. You can try clothes at Starry Fashion House.',
    whereZh: '平时可以到花园找我，试穿请去星光时尚馆。',
    accent: '#EC4899',
  },
  {
    npcId: 'iris',
    nameEn: 'Iris',
    nameZh: '艾莉',
    roleEn: 'Fashion House Manager',
    roleZh: '时尚馆经理',
    greetingEn: 'Welcome! Would you like to try something on?',
    greetingZh: '欢迎光临，想试试哪一件？',
    whereEn: 'Walk to Starry Fashion House in Market Square. Look for me by the counter.',
    whereZh: '步行去小镇东北角的星光时尚馆，来收银台旁找我吧。',
    accent: '#209A86',
  },
  {
    npcId: 'zoe',
    nameEn: 'Zoe',
    nameZh: '佐伊',
    roleEn: 'Tailor',
    roleZh: '裁缝',
    greetingEn: 'Come and choose a fabric!',
    greetingZh: '来选一块布吧！',
    whereEn: 'Walk to Starry Fashion House in Market Square. I work in the studio.',
    whereZh: '步行去小镇东北角的星光时尚馆，在设计工坊找我吧。',
    accent: '#D65070',
  },
  {
    npcId: 'princess',
    nameEn: 'Princess Snow',
    nameZh: '白雪小公主',
    roleEn: 'Starry Town Friend',
    roleZh: '小镇好朋友',
    greetingEn: 'Starlight Bank is open in Town Plaza! Let us save coins together.',
    greetingZh: '小镇广场的星光银行开张啦！一起去换币和存钱吧。',
    whereEn: 'Find me near Starlight Bank Plaza (SE)!',
    whereZh: '去小镇东南角「银行与小镇广场」找我吧。',
    accent: '#6366F1',
  },
];

// 确保联系人列表严格只包含真实人类 ID
for (const c of STAR_PHONE_CONTACTS) {
  if (!(HUMAN_NPC_IDS as readonly string[]).includes(c.npcId)) {
    throw new Error(`Non-human contact forbidden: ${c.npcId}`);
  }
}

// Only these existing contacts have a messaging/calling persona. Knowing a resident does not grant SMS access.
export function residentContacts(content: Game['content']): readonly StarPhoneContact[] {
  const contacts = [...STAR_PHONE_CONTACTS];
  for (const id of HUMAN_NPC_IDS) {
    if (STAR_PHONE_CONTACTS.some((c) => c.npcId === id)) continue;
    const profile = resolveResidentProfile(content, id);
    if (!profile) continue;
    const { definition, home, story } = profile;
    contacts.push({
      npcId: id, nameEn: definition.en, nameZh: definition.name,
      roleEn: definition.titleEn ?? 'Neighbour', roleZh: definition.titleZh ?? '邻居',
      greetingEn: story.intro.en, greetingZh: story.intro.zh,
      whereEn: home.unitNo ? `Apartment ${home.unitNo}` : home.doorLabelEn,
      whereZh: home.unitNo ? `星光公寓 ${home.unitNo} 室` : home.doorLabelZh,
      accent: '#0F766E',
    });
  }
  return contacts;
}

export function isStarPhoneRinging(game: Game): boolean {
  if (!game.hasProfile) return false;
  return !game.s.progress.storyFlags['star_phone_welcomed'];
}

export function renderStarPhoneIconSVG(size = 26, ringing = false): string {
  const rings = ringing
    ? `<path d="M5 12 Q2 18 5 24 M35 12 Q38 18 35 24" fill="none" stroke="#F43F5E" stroke-width="2.4" stroke-linecap="round"/>`
    : '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg" class="star-phone-svg${ringing ? ' is-ringing' : ''}" aria-hidden="true">
    ${rings}
    <rect x="10" y="4" width="20" height="32" rx="6" fill="#F472B6" stroke="#BE185D" stroke-width="2.2"/>
    <rect x="13" y="9" width="14" height="19" rx="3" fill="#FFF7FB" stroke="#FBCFE8" stroke-width="1.2"/>
    <path d="M20 13 L21.4 16.2 L25 16.5 L22.2 18.8 L23 22.2 L20 20.3 L17 22.2 L17.8 18.8 L15 16.5 L18.6 16.2 Z" fill="#FBBF24"/>
    <circle cx="20" cy="32" r="2" fill="#FEF08A"/>
  </svg>`;
}

/** 步行前往提示文案（绝不提供传送） */
function walkingRouteHint(sceneId: string, sceneLabelZh: string): { en: string; zh: string } {
  const routes: Record<string, { en: string; zh: string }> = {
    home: { en: 'Walk to Home & Magic Lane (NW) → My Secret House.', zh: '步行去小镇西北角 → 我的秘密小屋。' },
    supermarket: { en: 'Walk to Market Square (NE) → Star Supermarket.', zh: '步行去小镇东北角 → 星光超市。' },
    bakery: { en: 'Walk to Market Square (NE) → Magic Bakery.', zh: '步行去小镇东北角 → 魔法面包房。' },
    boutique: { en: 'Walk to Market Square (NE) → Starry Fashion House.', zh: '步行去小镇东北角 → 星光时尚馆。' },
    shop: { en: 'Walk to Market Square (NE) → Home & Living.', zh: '步行去小镇东北角 → 家居生活馆。' },
    hair_salon: { en: 'Walk to Home & Magic Lane (NW) → Starlight Beauty Salon.', zh: '步行去小镇西北角 → 星光美容院。' },
    garden: { en: 'Walk to Garden & Park (SW) → Magic Garden.', zh: '步行去小镇西南角 → 魔法花园。' },
    bank: { en: 'Walk to Starlight Bank Plaza (SE) → Starlight Bank.', zh: '步行去小镇东南角 → 星光银行。' },
    town: { en: 'Walk out into Starry Town Plaza!', zh: '走出家门到星语小镇里逛逛吧！' },
  };
  return routes[sceneId] ?? { en: `Walk to ${sceneLabelZh} in Starry Town.`, zh: `走出家门，沿小镇街道步行前往「${sceneLabelZh}」哦。` };
}

/**
 * 星光手机前台消息轮询与单次新消息提醒器（Doc 37 `13.3）：
 * - 每 60s 仅在前台且在线时同步 `/phone/sync`；后台自动暂停；
 * - 同一批新消息（同一 latestSeq）只提醒一次（未读角标 + 手机图标轻抖 + 轻提示音 + 可选温和震动）。
 */
export class StarPhonePoller {
  private scope: SceneScope | null = null;
  private lastNotifiedSeq = new Map<string, number>();

  constructor(private readonly game: Game) {}

  ensure(): void {
    if (this.scope !== null) return;
    const scope = new SceneScope();
    this.scope = scope;
    void this.pollOnce(false);
    scope.every(60_000, () => {
      if (document.visibilityState === 'visible') {
        void this.pollOnce(true);
      }
    });
    scope.listen(document, 'visibilitychange', this.onVis);
  }

  stop(): void {
    this.scope?.dispose();
    this.scope = null;
  }

  private onVis = (): void => {
    if (document.visibilityState === 'visible') void this.pollOnce(true);
  };

  async pollOnce(notifyIfNew: boolean): Promise<void> {
    if (!this.game.hasProfile || !isEconomyOnline(this.game)) return;
    const charId = this.game.s.profile.characterId;
    try {
      if (!this.game.play?.online) return;
      const res = await this.game.account.api.syncPhone(charId);
      setHudPhoneUnreadCount(res.unreadTotal, charId, res.latestSeq);
      const prevSeq = this.lastNotifiedSeq.get(charId) ?? 0;
      if (res.latestSeq > prevSeq) {
        this.lastNotifiedSeq.set(charId, res.latestSeq);
        if ((notifyIfNew || res.createdMessageIds.length > 0) && res.unreadTotal > 0) {
          this.triggerNewMessageAlert();
        }
      }
    } catch {
      /* 离线或网络抖动静默忽略，下轮再查 */
    }
  }

  private triggerNewMessageAlert(): void {
    if (this.game.s.settings.sound) this.game.audio.sparkle();
    if (motionOn() && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate([80, 50, 80]);
      } catch {
        /* iPad / 桌面不支持震动，已降级为图标角标与轻抖动 */
      }
    }
  }
}

function mapLegacyInitialTab(tab?: StarPhoneTab): StarPhoneAppId {
  if (!tab || tab === 'apps') return 'home';
  if (tab === 'call') return 'messages';
  return tab;
}

/** 天气 App 的快捷城市（中枢内置的 10 城，精确匹配）；玩家也可以自己输入别的城市名，和 xiaofan-home-android 一样 */
export const WEATHER_CITIES: readonly string[] = ['上海', '苏州', '北京', '杭州', '南京', '广州', '深圳', '成都', '武汉', '西安'];
const WEATHER_CITY_MAX_CHARS = 24;
const WEATHER_CITIES_KEY = 'xw:weather-cities';

/** 玩家加过的城市（记在本机）：随时切换，可以删除 */
function readStoredWeatherCities(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(WEATHER_CITIES_KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      const city = typeof item === 'string' ? item.trim() : '';
      if (city && city.length <= WEATHER_CITY_MAX_CHARS && !out.includes(city)) out.push(city);
    }
    return out.slice(0, 12);
  } catch {
    return [];
  }
}

function storeWeatherCities(cities: string[]): void {
  try {
    window.localStorage.setItem(WEATHER_CITIES_KEY, JSON.stringify(cities));
  } catch {
    /* 记不住也没关系，下次再选一次 */
  }
}

/** 天气文字 → 插画（和英文 weatherEn 用同一套关键词） */
function weatherArtKind(text: string): WeatherArtKind {
  if (text.includes('雷')) return 'thunder';
  if (text.includes('雪')) return 'snow';
  if (text.includes('雨')) return 'rain';
  if (text.includes('雾') || text.includes('霾')) return 'fog';
  if (text.includes('多云')) return 'partly';
  if (text.includes('阴')) return 'cloudy';
  if (text.includes('晴')) return 'sunny';
  return 'partly';
}

function clockText(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function openStarPhone(
  game: Game,
  opts: { initialTab?: StarPhoneTab; initialSenderId?: string } = {},
): ModalHandle {
  const lang = () => game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, lang());

  let currentApp: StarPhoneAppId = mapLegacyInitialTab(opts.initialTab);
  let activeThreadSender: string | null = opts.initialSenderId ?? null;
  let selectedContactId: HumanNpcId | null = null;
  /** 「在哪儿」的只读提示（居民在别处 / 在家 / 还没准备好时显示一句话，不移镜头） */
  let locateHint: HTMLElement | null = null;
  let stickersCollectedOnly = false;
  let selectedStickerId: string | null = null;
  let selectedPhotoId: string | null = null;
  let confirmDeletePhotoId: string | null = null;
  let recipesSubTab: 'home' | 'bakery' | 'custom' = 'home';
  let selectedRecipeEntry: string | null = null;
  let recipesFilter: RecipeFilter = 'all';
  let recipeReplacement: string | null = null;
  let recipeMutationPending = false;
  let workDraft: string | null = null;
  let workMessage: HTMLElement | null = null;
  let invitePending = false;
  const contacts = residentContacts(game.content);
  const recipeScroll = new Map<string, number>();
  const photoUrls: string[] = [];
  let dialingContact: StarPhoneContact | null = null;
  let dialState: 'idle' | 'dialing' | 'failed' = 'idle';
  const phoneScope = new SceneScope();
  let cancelDialTimer: Disposer | null = null;
  let cameraBooth: CameraBoothHandle | null = null;
  const disposeCameraBooth = () => {
    cameraBooth?.dispose();
    cameraBooth = null;
  };
  // M3 `6.2 / T19：短信会话滚动锚点稳定状态
  let threadScrollInitializedFor: string | null = null;
  let lastRenderedThreadKey = '';
  let lastRenderedMsgCount = 0;
  let pendingNewMsgJump = false;

  // 短信数据（受限分页缓存，绝不塞进存档快照）
  let inbox: PhoneInboxDto | null = null;
  let threadPage: PhoneThreadPageDto | null = null;
  let smsLoading = false;
  let smsError = '';
  let claimError: { msgId: string; commandId: string; en: string; zh: string; retryable: boolean } | null = null;
  let claimingMsgId: string | null = null;
  let composeNotice = '';
  let composeDraft = '';
  let composeFocused = false;

  // 居民聊天（AI）：只留当前会话的有限缓存，聊天内容不进存档；朗读队列和流式回答的状态也在这里
  const speech = new PhoneSpeech(game);
  let chatNpcId: string | null = null;
  let chatMessages: PhoneChatMessageDto[] = [];
  let chatAvailable = true;
  let chatLoading = false;
  let chatError = '';
  /** 正在流式回答的一条：孩子刚发的消息 + 已经收到的回答（revealed 是打字机已经显示到第几个字） */
  let streaming: { npcId: string; userId: string; userText: string; reply: string; revealed: number; error: string | null } | null = null;
  let streamAbort: AbortController | null = null;
  let cancelTypingTimer: Disposer | null = null;
  /** 流式气泡里的文字节点：逐字出现时只改这两个节点，不整页重绘 */
  let streamNodes: { en: HTMLElement; zh: HTMLElement; dots: HTMLElement } | null = null;
  let chunker: SpeechChunker | null = null;
  let spokenChars = 0;

  // 真实天气数据（城市由玩家自己加；没加过就显示默认城市）
  let weatherData: WeatherDto | null = null;
  let weatherLoading = false;
  let weatherError = '';
  let weatherCities: string[] = readStoredWeatherCities();
  /** 当前看哪座城市；null = 还没选过，用默认城市 */
  let weatherCity: string | null = weatherCities[0] ?? null;

  // 本地无账号服务降级短信（仅无账号单测使用）
  const localFallbackMessages = (): PhoneMessageDto[] => [
    {
      id: 'local_welcome',
      seq: 1,
      senderId: 'claire',
      templateId: 'claire_welcome_v1',
      templateVersion: 1,
      kind: 'welcome',
      guideStepKey: 'welcome',
      dayKey: null,
      params: {},
      en: `Hello ${game.s.profile.nickname}! I am Mayor Claire. Welcome to Starry Town!`,
      zh: `你好呀，${game.s.profile.nickname}！我是克莱尔镇长，欢迎搬进星语小镇！`,
      claimTotal: null,
      claimRemaining: null,
      createdAt: new Date().toISOString(),
      readAt: game.s.progress.storyFlags['star_phone_welcomed'] ? new Date().toISOString() : null,
      claimedAt: null,
    },
  ];

  const root = h('div', { class: 'star-phone-device', 'data-star-phone-modal': 'true' });

  const dispatchOverlay = (open: boolean) => {
    window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open, source: 'phone' } }));
  };
  dispatchOverlay(true);

  const loadInbox = async () => {
    if (!shouldUseServerEconomy(game) || !isEconomyOnline(game)) {
      if (!shouldUseServerEconomy(game)) {
        const list = localFallbackMessages();
        inbox = {
          serverTimeMs: Date.now(),
          latestSeq: 1,
          unreadTotal: list.filter((m) => !m.readAt).length,
          unclaimedTotal: 0,
          threads: [{ senderId: 'claire', unreadCount: list.filter((m) => !m.readAt).length, unclaimedCount: 0, latestMessage: list[0] }],
          nextCursor: null,
        };
      }
      render();
      return;
    }
    smsLoading = true;
    smsError = '';
    render();
    try {
      const charId = game.s.profile.characterId;
      if (!game.play?.online) {
        smsError = 'Connect to read new messages / 联网后查看新短信';
        return;
      }
      await game.account.api.syncPhone(charId);
      inbox = await game.account.api.getPhoneInbox(charId, undefined, 20);
      setHudPhoneUnreadCount(inbox.unreadTotal, charId, inbox.latestSeq);
      if (activeThreadSender) {
        await loadThread(activeThreadSender, false);
        return;
      }
    } catch {
      smsError = '暂时连不上短信服务器，请稍后重试。';
    } finally {
      smsLoading = false;
      render();
    }
  };

  const loadThread = async (senderId: string, appendOlder = false) => {
    activeThreadSender = senderId;
    composeNotice = '';
    if (!appendOlder && chatNpcId !== senderId) void loadChat(senderId);
    if (!shouldUseServerEconomy(game)) {
      threadPage = { senderId, messages: localFallbackMessages().filter((m) => m.senderId === senderId), nextCursor: null };
      render();
      return;
    }
    if (!isEconomyOnline(game)) {
      render();
      return;
    }
    smsLoading = true;
    smsError = '';
    render();
    try {
      const charId = game.s.profile.characterId;
      const cursor = appendOlder ? threadPage?.nextCursor ?? undefined : undefined;
      const page = await game.account.api.getPhoneThread(charId, senderId, cursor, 20);
      if (appendOlder && threadPage && threadPage.senderId === senderId) {
        threadPage = {
          senderId,
          messages: [...threadPage.messages, ...page.messages],
          nextCursor: page.nextCursor,
        };
      } else {
        threadPage = page;
      }
    } catch {
      smsError = '加载会话失败，请点重试。';
    } finally {
      smsLoading = false;
      render();
    }
  };

  const handleReadMessage = async (msg: PhoneMessageDto) => {
    game.audio.click();
    game.speakEn(msg.en);
    if (!shouldUseServerEconomy(game)) {
      if (msg.guideStepKey) {
        await game.do({ type: 'messageRead', messageId: msg.id, guideStepKey: msg.guideStepKey });
      }
      if (threadPage) {
        threadPage = {
          ...threadPage,
          messages: threadPage.messages.map((m) => (m.id === msg.id ? { ...m, readAt: new Date().toISOString() } : m)),
        };
      }
      const unreadLocal = threadPage ? threadPage.messages.filter((m) => !m.readAt).length : 0;
      phoneNotificationStore.updateInbox(game.s.profile.characterId, unreadLocal, 1, {
        welcomeUnread: isStarPhoneRinging(game),
        allowVibrate: false,
      });
      render();
      return;
    }
    if (!isEconomyOnline(game)) return;
    try {
      const charId = game.s.profile.characterId;
      const res = await game.account.api.markPhoneMessageRead(charId, msg.id);
      if (res.guideReceipt) {
        await game.do({
          type: 'messageRead',
          messageId: res.guideReceipt.messageId,
          guideStepKey: res.guideReceipt.guideStepKey,
        });
      }
      if (threadPage) {
        threadPage = {
          ...threadPage,
          messages: threadPage.messages.map((m) => (m.id === msg.id ? res.message : m)),
        };
      }
      if (inbox) {
        inbox = await game.account.api.getPhoneInbox(charId, undefined, 20);
        phoneNotificationStore.updateInbox(charId, inbox.unreadTotal, inbox.latestSeq, {
          welcomeUnread: isStarPhoneRinging(game),
          allowVibrate: false,
        });
      }
      render();
    } catch {
      /* 忽略偶发已读回执抖动 */
    }
  };

  const handleClaimMessage = async (msg: PhoneMessageDto, reuseCmdId?: string) => {
    if (claimingMsgId) return;
    if (!shouldUseServerEconomy(game) || !isEconomyOnline(game)) {
      claimError = {
        msgId: msg.id,
        commandId: reuseCmdId ?? makeId('cmd'),
        en: 'Offline: Claiming pocket money needs internet.',
        zh: '离线中，领取每日零花钱需要联网确认哦。',
        retryable: true,
      };
      render();
      return;
    }

    const cmdId = reuseCmdId ?? makeId('cmd');
    claimingMsgId = msg.id;
    claimError = null;
    render();
    try {
      const charId = game.s.profile.characterId;
      const play = game.play;
      if (!play?.online) throw new NetworkError();
      const receipt = beginReceipt(game);
      // 先确保已读
      if (!msg.readAt) {
        const readRes = await game.account.api.markPhoneMessageRead(charId, msg.id);
        msg = readRes.message;
      }
      const res = await play.transaction(cmdId, async () => {
        if (!receipt.current()) throw new NetworkError();
        const claimed = await game.account.api.claimPhoneMessage(charId, msg.id, cmdId, ECONOMY_REQUEST_TIMEOUT_MS);
        if (!await receipt.apply(claimed.projection)) throw new NetworkError();
        return claimed;
      });
      if (threadPage) {
        threadPage = {
          ...threadPage,
          messages: threadPage.messages.map((m) => (m.id === msg.id ? res.message : m)),
        };
      }
      inbox = await game.account.api.getPhoneInbox(charId, undefined, 20);
      phoneNotificationStore.updateInbox(charId, inbox.unreadTotal, inbox.latestSeq, {
        welcomeUnread: isStarPhoneRinging(game),
        allowVibrate: false,
      });
      game.audio.fanfare();
      triggerCelebration();
      flyCoinsFrom(root, 6);
      if (res.fullyClaimed) {
        toast(`🎉 领取每日零花钱 +${res.creditedAmount} 星光币！`, 'success');
      } else {
        toast(
          `★ 已先领入 ${res.creditedAmount} 币，还有 ${res.remainingAmount} 币保留在短信里，整理钱包后再来领！`,
          'info',
          3600,
        );
      }
    } catch (e) {
      if (e instanceof NetworkError) {
        claimError = {
          msgId: msg.id,
          commandId: cmdId,
          en: 'Connection timed out. Tap Retry safely.',
          zh: '网络超时，点「重试」可安全重试，绝不重复领取。',
          retryable: true,
        };
      } else if (e instanceof ApiError) {
        claimError = {
          msgId: msg.id,
          commandId: cmdId,
          en: typeof e.details?.guidanceEn === 'string' ? e.details.guidanceEn : e.message,
          zh: e.message,
          retryable: e.code === 'TEMPORARY_UNAVAILABLE' || e.code === 'SAVE_CONFLICT',
        };
      } else {
        claimError = {
          msgId: msg.id,
          commandId: cmdId,
          en: 'Could not claim right now. Please try again.',
          zh: '暂时没能领取，请重试一下吧。',
          retryable: true,
        };
      }
      game.audio.gentle();
    } finally {
      claimingMsgId = null;
      render();
    }
  };

  const loadWeather = async (city: string | null = weatherCity) => {
    if (!shouldUseServerEconomy(game) || !isEconomyOnline(game)) {
      weatherError = '当前离线，无法获取实时天气。连上网后再点刷新吧！';
      render();
      return;
    }
    weatherLoading = true;
    weatherError = '';
    render();
    try {
      weatherData = await game.account.api.getWeather(city ?? undefined, 12_000);
    } catch (e) {
      weatherError = e instanceof ApiError ? e.message : '暂时无法获取真实天气，请稍后重试。';
    } finally {
      weatherLoading = false;
      render();
    }
  };

  const chooseWeatherCity = (city: string | null) => {
    weatherCity = city;
    game.audio.click();
    void loadWeather(city);
  };

  const addWeatherCity = (raw: string) => {
    const city = raw.trim().replace(/\s+/g, ' ');
    if (!city || city.length > WEATHER_CITY_MAX_CHARS) {
      toast('城市名最多 24 个字哦', 'gentle');
      return;
    }
    if (!weatherCities.includes(city)) {
      weatherCities = [...weatherCities, city].slice(-12);
      storeWeatherCities(weatherCities);
    }
    chooseWeatherCity(city);
  };

  const removeWeatherCity = (city: string) => {
    weatherCities = weatherCities.filter((c) => c !== city);
    storeWeatherCities(weatherCities);
    chooseWeatherCity(weatherCity === city ? (weatherCities[0] ?? null) : weatherCity);
  };

  /** 联系人详情里的「打电话」：没有真实电话功能，如实演示拨号后接不通 */
  const startSimulatedCall = (contact: StarPhoneContact) => {
    cancelDialTimer?.();
    dialingContact = contact;
    dialState = 'dialing';
    game.audio.click();
    render();
    cancelDialTimer = phoneScope.after(1100, () => {
      cancelDialTimer = null;
      dialState = 'failed';
      game.audio.gentle();
      game.speakAction('The call could not be connected.');
      render();
    });
  };

  // ───────── 导航：顶部是 App 级别的返回，底部是系统级别的后退 / 桌面，两者都回到上一个界面 ─────────
  type PhoneView = {
    app: StarPhoneAppId;
    sender: string | null;
    contact: HumanNpcId | null;
    sticker: string | null;
    photo: string | null;
    dish: string | null;
  };
  const history: PhoneView[] = [];
  const snapshot = (): PhoneView => ({
    app: currentApp,
    sender: activeThreadSender,
    contact: selectedContactId,
    sticker: selectedStickerId,
    photo: selectedPhotoId,
    dish: selectedRecipeEntry,
  });
  const applyView = (v: PhoneView): void => {
    currentApp = v.app;
    activeThreadSender = v.sender;
    selectedContactId = v.contact;
    selectedStickerId = v.sticker;
    selectedPhotoId = v.photo;
    selectedRecipeEntry = v.dish;
  };
  const leaveThreadIfNeeded = (from: PhoneView, to: PhoneView): void => {
    if (from.app !== 'messages' || !from.sender || to.sender === from.sender) return;
    // 换会话 / 离开会话：停掉朗读、清掉草稿，下次进会话重新滚到底
    speech.stop();
    composeDraft = '';
    composeNotice = '';
    composeFocused = false;
    threadScrollInitializedFor = null;
    pendingNewMsgJump = false;
  };
  /** 前进到下一个界面（压栈），返回键回到上一个界面 */
  const navigate = (next: Partial<PhoneView>): void => {
    const from = snapshot();
    const to = { ...from, ...next };
    if ((Object.keys(to) as Array<keyof PhoneView>).every((k) => to[k] === from[k])) return;
    history.push(from);
    if (history.length > 24) history.shift();
    applyView(to);
    if (to.app !== 'camera') disposeCameraBooth();
    leaveThreadIfNeeded(from, to);
    render();
  };
  const goHome = (): void => {
    const from = snapshot();
    history.length = 0;
    dialingContact = null;
    dialState = 'idle';
    const to: PhoneView = { app: 'home', sender: null, contact: null, sticker: null, photo: null, dish: null };
    applyView(to);
    disposeCameraBooth();
    leaveThreadIfNeeded(from, to);
    render();
  };
  const goBack = (): void => {
    game.audio.click();
    if (dialingContact) {
      dialingContact = null;
      dialState = 'idle';
      render();
      return;
    }
    const from = snapshot();
    if (history.length) {
      const to = history.pop()!;
      applyView(to);
      if (to.app !== 'camera') disposeCameraBooth();
      leaveThreadIfNeeded(from, to);
      render();
      return;
    }
    if (currentApp !== 'home') {
      goHome();
      return;
    }
    handle.close();
  };

  // ───────── 居民聊天：发消息、流式回答、打字机、逐句朗读 ─────────
  const ensureServerRevision = async (): Promise<boolean> => {
    return Boolean(game.play?.online);
  };

  const loadChat = async (npcId: string) => {
    chatNpcId = npcId;
    chatMessages = [];
    chatError = '';
    if (!shouldUseServerEconomy(game) || !isEconomyOnline(game)) {
      chatAvailable = false;
      return;
    }
    chatLoading = true;
    render();
    try {
      if (!(await ensureServerRevision())) {
        chatError = '存档同步中，请稍后重试。';
        return;
      }
      const res = await game.account.api.getPhoneChatHistory(game.s.profile.characterId, npcId);
      if (chatNpcId !== npcId) return; // 已经切到别的会话
      chatMessages = res.messages;
      chatAvailable = res.available;
    } catch {
      if (chatNpcId === npcId) chatError = '聊天记录暂时取不回来，请稍后重试。';
    } finally {
      if (chatNpcId === npcId) {
        chatLoading = false;
        render();
      }
    }
  };

  const scrollThreadToBottom = (): void => {
    const list = root.querySelector<HTMLElement>('.sp-bubble-list');
    if (!list) return;
    list.scrollTop = list.scrollHeight;
    pendingNewMsgJump = false;
    root.querySelector('[data-sp-new-msg-jump]')?.remove();
  };

  /** 把已经显示出来的那部分回答写进流式气泡（英文一行、中文一行） */
  const paintStreaming = (): void => {
    const s = streaming;
    const nodes = streamNodes;
    if (!s || !nodes) return;
    const shown = splitBilingualReply(s.reply.slice(0, s.revealed));
    nodes.en.textContent = shown.en;
    nodes.zh.textContent = shown.zh;
    nodes.dots.style.display = s.revealed === 0 && !s.error ? '' : 'none';
  };

  /** 新到的英文交给断句器，说完一句就送去朗读 */
  const feedSpeech = (final: boolean): void => {
    const s = streaming;
    if (!s || !chunker) return;
    const en = englishPrefixOf(s.reply);
    const fresh = en.length >= spokenChars ? en.slice(spokenChars) : '';
    spokenChars = en.length;
    const sentences = [...chunker.feed(fresh), ...(final ? chunker.flush() : [])];
    for (const sentence of sentences) speech.enqueue(s.npcId, sentence);
  };

  const stopTyping = (): void => {
    cancelTypingTimer?.();
    cancelTypingTimer = null;
  };

  const startTyping = (): void => {
    stopTyping();
    cancelTypingTimer = phoneScope.every(24, () => {
      const s = streaming;
      if (!s) {
        stopTyping();
        return;
      }
      if (s.revealed >= s.reply.length) return;
      s.revealed = Math.min(s.reply.length, s.revealed + 1);
      paintStreaming();
      const list = root.querySelector<HTMLElement>('.sp-bubble-list');
      if (list && list.scrollHeight - list.scrollTop - list.clientHeight < 72) list.scrollTop = list.scrollHeight;
    });
  };

  const endStream = (): void => {
    stopTyping();
    streamAbort = null;
    streamNodes = null;
    chunker = null;
    streaming = null;
  };

  const finishStream = (reply: string): void => {
    const s = streaming;
    if (!s) return;
    if (reply) s.reply = reply;
    s.revealed = s.reply.length;
    feedSpeech(true);
    if (s.reply.trim()) {
      const { en, zh } = splitBilingualReply(s.reply);
      chatMessages = [...chatMessages, { id: `a-${Date.now()}`, role: 'assistant', en, zh, createdAt: new Date().toISOString() }];
    }
    endStream();
    render();
  };

  const failStream = (msg: string): void => {
    const s = streaming;
    if (!s) return;
    speech.stop();
    s.error = msg;
    s.revealed = s.reply.length;
    stopTyping();
    streamAbort = null;
    render();
  };

  const cancelStream = (): void => {
    const s = streaming;
    if (!s) return;
    // 这一轮上游没有入库：孩子刚发的消息和半截回答都撤掉，文字放回输入框
    speech.stop();
    chatMessages = chatMessages.filter((m) => m.id !== s.userId);
    composeDraft = s.userText;
    endStream();
    render();
  };

  const sendChat = async (rawText: string, reuseUserId?: string): Promise<void> => {
    const text = rawText.trim();
    if (!text || streaming || !activeThreadSender) return;
    if (!shouldUseServerEconomy(game) || !isEconomyOnline(game)) {
      composeNotice = '离线中，发消息需要联网哦。/ Offline: sending needs internet.';
      game.audio.gentle();
      render();
      return;
    }
    const npcId = activeThreadSender;
    const userId = reuseUserId ?? `u-${Date.now()}`;
    if (!reuseUserId) {
      chatMessages = [...chatMessages, { id: userId, role: 'user', en: text, zh: '', createdAt: new Date().toISOString() }];
    }
    composeNotice = '';
    composeDraft = '';
    speech.stop();
    streaming = { npcId, userId, userText: text, reply: '', revealed: 0, error: null };
    chunker = new SpeechChunker();
    spokenChars = 0;
    const controller = new AbortController();
    streamAbort = controller;
    render();
    scrollThreadToBottom();
    startTyping();
    try {
      await game.account.api.streamPhoneChat(
        game.s.profile.characterId,
        npcId,
        text,
        (event, data) => {
          if (event === 'meta') {
            chatAvailable = true;
            return;
          }
          if (!streaming) return;
          if (event === 'delta') {
            streaming.reply += typeof data.text === 'string' ? data.text : '';
            feedSpeech(false);
          } else if (event === 'done') {
            finishStream(typeof data.reply === 'string' ? data.reply : '');
          } else if (event === 'error') {
            failStream(typeof data.msg === 'string' ? data.msg : '聊天服务暂时连不上，请稍后再试');
          }
        },
        controller.signal,
      );
    } catch (e) {
      if (controller.signal.aborted) cancelStream();
      else failStream(e instanceof ApiError ? e.message : '连不上聊天服务，请稍后再试');
    }
  };

  const openApp = (appId: StarPhoneAppId) => {
    game.audio.click();
    dialingContact = null;
    dialState = 'idle';
    confirmDeletePhotoId = null;
    navigate({ app: appId, sender: null, contact: null, sticker: null, photo: null, dish: null });
    if ((appId === 'messages' || appId === 'wishes') && !smsLoading) void loadInbox();
    else if (appId === 'weather' && !weatherData && !weatherLoading) void loadWeather();
  };

  const updateMeeting = (line: HTMLElement, now = worldClock.now()) => {
    const { spStoryMeeting: id, spMeetingMap: map } = line.dataset;
    if (!id || !map) return;
    const person = game.content.npcs.get(id);
    const hint = residentMeetingHint(id, map, now);
    if (person && hint) line.replaceChildren(label(`${person.en} · ${hint.en}`, `${person.name} · ${hint.zh}`));
  };
  const phoneTime = (): string => formatMinuteOfDay(localMinuteOfDay(worldClock.now()));
  const refreshPhoneTime = () => {
    const clock = root.querySelector('.sp-clock');
    const time = phoneTime();
    if (clock && clock.textContent !== time) clock.textContent = time;
    const now = worldClock.now();
    for (const line of root.querySelectorAll<HTMLElement>('[data-sp-story-meeting]')) updateMeeting(line, now);
    const live = root.querySelector<HTMLElement>('[data-sp-live-presence]');
    if (live && selectedContactId) {
      const current = residentStatus(selectedContactId, now);
      if (current) live.replaceChildren(...residentStatusLines(current, lang()));
    }
    const status = root.querySelector<HTMLElement>('[data-sp-meal-state]');
    if (status && selectedContactId && currentApp === 'contacts' && !invitePending) {
      const meal = mealInvitationStatus(game, selectedContactId);
      if (status.dataset.spMealState !== meal.state) {
        const scroll = status.closest('.sp-app-body')?.scrollTop ?? 0;
        render();
        const body = root.querySelector<HTMLElement>('.sp-contact-detail-view');
        if (body) body.scrollTop = scroll;
      } else if (meal.state === 'coming') status.replaceChildren(label(meal.en, meal.zh));
    }
    for (const row of root.querySelectorAll<HTMLElement>('[data-sp-appointment-until]')) {
      if (now >= Number(row.dataset.spAppointmentUntil)) row.remove();
    }
  };
  const renderStatusBar = (): HTMLElement => {
    const online = !shouldUseServerEconomy(game) || isEconomyOnline(game);
    return h(
      'div',
      { class: 'sp-status-bar' },
      h('span', { class: 'sp-clock' }, phoneTime()),
      h('span', { class: 'sp-carrier' }, '★ StarNet'),
      h(
        'span',
        { class: 'sp-indicators', 'aria-label': online ? 'Online' : 'Offline' },
        svgNode(renderPhoneGlyphSVG('signal', online ? '' : 'is-offline')),
        svgNode(renderPhoneGlyphSVG('battery')),
        h('span', { class: 'sp-battery-text' }, '92%'),
      ),
    );
  };

  const renderHomeDesktop = (): HTMLElement => {
    const unread = inbox?.unreadTotal ?? (isStarPhoneRinging(game) ? 1 : 0);
    return h(
      'div',
      { class: 'sp-desktop', 'data-sp-screen': 'home' },
      h(
        'div',
        { class: 'sp-desktop-grid' },
        ...PHONE_APPS.map((app) =>
          h(
            'button',
            {
              type: 'button',
              class: `sp-app-tile${app.placeholder ? ' is-placeholder' : ''}`,
              'data-sp-app': app.id,
              onclick: () => openApp(app.id),
            },
            h(
              'span',
              { class: 'sp-app-icon', style: `--sp-accent:${app.accent};background:${app.accent}` },
              h('span', { class: 'sp-app-glyph' }, app.icon),
              app.id === 'messages' && unread > 0
                ? h('span', { class: 'sp-app-badge', 'data-sp-unread': String(unread) }, unread > 9 ? '9+' : String(unread))
                : null,
            ),
            h('span', { class: 'sp-app-label' }, label(app.en, app.zh)),
          ),
        ),
      ),
      h(
        'div',
        { class: 'sp-desktop-note' },
        h('span', { class: 'sp-desktop-note-ico' }, svgNode(renderPhoneGlyphSVG('sparkle'))),
        label('Tap any app to open. Walk outside to visit places in Town!', '点桌面图标打开应用；想去小镇建筑需要自己走出门步行过去哦～'),
      ),
    );
  };

  const renderContactsApp = (): HTMLElement => {
    if (dialingContact) {
      const c = dialingContact;
      return h(
        'div',
        { class: 'sp-dial-screen', 'data-sp-dial': dialState },
        npcAvatar(game, c.npcId, 86, true),
        h('h3', null, label(c.nameEn, c.nameZh)),
        h(
          'p',
          { class: 'sp-dial-status', role: 'status' },
          dialState === 'dialing'
            ? label('Calling…', '正在拨号…')
            : label('The call could not be connected.', '电话暂时无法接通，请发短信联系吧。'),
        ),
        dialState === 'failed'
          ? h(
              'div',
              { class: 'sp-dial-actions' },
              candyBtn(label('Open Messages', '去看看短信'), 'mint', () => {
                dialingContact = null;
                dialState = 'idle';
                navigate({ app: 'messages', sender: c.npcId, contact: null });
                void loadThread(c.npcId, false);
              }, { class: 'btn-sm' }),
              candyBtn(label('Back', '返回联系人'), 'cream', () => {
                dialingContact = null;
                dialState = 'idle';
                render();
              }, { class: 'btn-sm' }),
            )
          : null,
      );
    }

    // M3 `6.3 / T20 + `16.2：联系人详情页（整合原朋友好感度与喜好信息，清晰无重叠，严禁传送）
    if (selectedContactId) {
      const c = contacts.find((x) => x.npcId === selectedContactId) ?? contacts[0];
      const canCall = STAR_PHONE_CONTACTS.some((x) => x.npcId === c.npcId);
      const meal = parseHash().parts[0] === 'home' ? mealInvitationStatus(game, c.npcId) : null;
      const npcDef = game.content.npcs.get(c.npcId);
      worldNpcs.prewarm([c.npcId]);
      const profile = resolveResidentProfile(game.content, c.npcId);
      const story = profile && residentStoryPage(game, profile);
      const card = cardFor(game, c.npcId);
      const affinity = game.s.npcs.friendship[c.npcId] ?? 0;
      const hearts = Math.min(5, Math.max(1, Math.ceil(affinity / 2)));
      return h(
        'div',
        { class: 'sp-app-body sp-contact-detail-view', 'data-sp-screen': 'contact-detail', 'data-sp-contact-detail': c.npcId },
        h(
          'div',
          { class: 'sp-detail-hero' },
          npcAvatar(game, c.npcId, 58, true),
          h('h3', { class: 'sp-detail-name' }, label(c.nameEn, c.nameZh)),
          h('p', { class: 'sp-detail-role' }, label(c.roleEn, c.roleZh)),
          h('div', { class: 'sp-detail-hearts', 'aria-label': `Friendship ${affinity}` }, '❤️'.repeat(hearts), ` ${affinity}`),
        ),
        h(
          'div',
          { class: 'sp-detail-actions sp-contact-quick-actions' },
          canCall ? candyBtn(['💬 ', label('Message', '发短信')], 'mint', () => {
            navigate({ app: 'messages', sender: c.npcId, contact: null });
            void loadThread(c.npcId, false);
          }, { class: 'btn-sm', 'data-sp-msg': c.npcId }) : null,
          canCall ? candyBtn(['📞 ', label('Call', '打电话')], 'cream', () => startSimulatedCall(c), {
            class: 'btn-sm',
            'data-sp-call': c.npcId,
          }) : null,
        ),
        card ? candyBtn(label('A memory for you ♡','给你的一张纪念卡'),'cream',
          () => navigate({ app:'photos', photo:card, contact:null }), { 'data-sp-contact-card':c.npcId }) : null,
        (() => {
          // 此刻在哪、在做什么、下一时段（只读：不能从这里传送或领奖）；显式预热这一位的时间线
          const status = residentStatus(c.npcId);
          if (!status) return null;
          return h(
            'div',
            { class: 'sp-detail-card', 'data-sp-contact-now': c.npcId },
            h('strong', null, label('Right Now', '此刻')),
            h('div', { 'data-sp-live-presence': c.npcId }, ...residentStatusLines(status, lang())),
            // 43 号 `14.4：「在哪儿」只把镜头平滑移到这位居民此刻的真实位置，不传送、不加速、不改日程；
            // 居民在另一张地图或在自己家里时只提示一句话，不移镜头
            candyBtn(label('📍 Where?', '📍 在哪儿'), 'cream', () => {
              const found = requestLocateResident(game, c.npcId);
              if (found.ok) {
                locateHint = null;
                handle.close();
                return;
              }
              game.audio.gentle();
              locateHint =
                found.whereEn === 'At home'
                  ? label(`${c.nameEn} is at home.`, `${c.nameZh}现在在家。`)
                  : found.reason === 'elsewhere' && found.whereEn
                    ? label(`${c.nameEn} is at ${found.whereEn} now.`, `${c.nameZh}现在在${found.whereZh}。`)
                    : label(found.whereEn, found.whereZh);
              render();
            }, { class: 'btn-sm', 'data-sp-locate': c.npcId }),
            locateHint ? h('p', { class: 'sp-where-hint', 'data-sp-locate-hint': c.npcId }, locateHint) : null,
          );
        })(),
        h(
          'div',
          { class: 'sp-detail-card' },
          h('strong', null, label('Greeting', '问候语')),
          h('p', { class: 'sp-sms-en', lang: 'en' }, c.greetingEn),
          h('p', { class: 'sp-sms-zh' }, c.greetingZh),
        ),
        h(
          'div',
          { class: 'sp-detail-card' },
          h('strong', null, label('Where to Meet', '去哪里找TA（步行前往）')),
          h('p', { class: 'sp-where-hint' }, '🚶 ', label(c.whereEn, c.whereZh)),
        ),
        // 43 号 H17 / H18：偏好、自我介绍来自内容里的字段；喜欢的东西按词表 / 物品表显示中文名，不再直接显示 id
        npcDef?.preference
          ? h(
              'div',
              { class: 'sp-detail-card', 'data-sp-contact-preference': c.npcId },
              h('strong', null, label('Likes', 'TA 喜欢什么')),
              h('p', { class: 'sp-sms-en', lang: 'en' }, npcDef.preference.en),
              h('p', { class: 'sp-sms-zh' }, npcDef.preference.zh),
              npcDef.likes.length
                ? h('p', { class: 'sp-sms-zh' }, npcDef.likes.map((liked) => game.content.word(liked)?.zh ?? game.content.item(liked)?.zh ?? liked).join(' · '))
                : null,
            )
          : npcDef?.likes?.length
            ? h(
                'div',
                { class: 'sp-detail-card' },
                h('strong', null, label('Likes', 'TA 喜欢的物品')),
                h('p', { class: 'sp-sms-zh' }, npcDef.likes.map((liked) => game.content.word(liked)?.zh ?? game.content.item(liked)?.zh ?? liked).join(' · ')),
              )
            : null,
        story
          ? h(
              'div',
              { class: 'sp-detail-card', 'data-sp-contact-story': c.npcId },
              h('strong', null, label('About', 'TA 的自我介绍')),
              h('p', { class: 'sp-story-line', 'data-beat-id': story.line.beatId },
                h('span', { class: 'sp-sms-en', lang: 'en' }, story.line.en), h('span', { class: 'sp-sms-zh' }, story.line.zh)),
              story.memories,
            )
          : null,
        meal ? h('p', { class: 'sp-detail-card', role: 'status', 'data-sp-meal-state': meal.state }, label(meal.en, meal.zh)) : null,
        h(
          'div',
          { class: 'sp-detail-actions' },
          meal && meal.state !== 'seated' && meal.state !== 'served'
            ? candyBtn(meal.state === 'coming' ? label('Cancel invitation', '取消邀请') : label('Invite for a meal', '邀请来吃饭'), 'cream', async () => {
              if (invitePending) return;
              invitePending = true;
              render();
              try {
                if (meal.state === 'coming') {
                  if (await cancelMealInvitation(game, c.npcId)) toast(label('Invitation cancelled', '已取消邀请'), 'info');
                } else if (await inviteMeal(game, c.npcId)) {
                  const status = mealInvitationStatus(game, c.npcId);
                  toast(label(status.en, status.zh), 'info');
                }
              } finally {
                invitePending = false;
                render();
              }
            }, {
              disabled: invitePending || (meal.state !== 'ready' && meal.state !== 'coming'),
              [meal.state === 'coming' ? 'data-sp-meal-cancel' : 'data-sp-meal-invite']: c.npcId,
            })
            : null,
        ),
      );
    }

    // 单行清爽联系人列表（头像 + 双语姓名 + 单行身份 + 箭头，点开详情页，杜绝 3 行挤压）
    return h(
      'div',
      { class: 'sp-app-body sp-contacts-list', 'data-sp-screen': 'contacts' },
      ...contacts.map((c) => {
        const transit = worldNpcs.presence(c.npcId)?.transit;
        const activeMeal = game.save?.inventory.physical?.kitchenV1?.visit;
        const role = activeMeal?.npcId === c.npcId
          ? mealInvitationStatus(game, c.npcId)
          : transit?.state === 'riding' ? { en: 'On the bus', zh: '正在坐公交' }
          : transit?.state === 'waiting' ? { en: 'Waiting for the bus', zh: '正在等公交' } : null;
        return h(
          'button',
          {
            type: 'button',
            class: 'sp-contact-row',
            'data-sp-contact': c.npcId,
            onclick: () => {
              game.audio.click();
              navigate({ contact: c.npcId });
            },
          },
          npcAvatar(game, c.npcId, 46, true),
          h(
            'div',
            { class: 'sp-contact-info' },
            h('strong', { class: 'sp-contact-name' }, label(c.nameEn, c.nameZh)),
            h('span', { class: 'sp-contact-role' }, label(role?.en ?? c.roleEn, role?.zh ?? c.roleZh)),
          ),
          h('span', { class: 'sp-row-chevron', 'aria-hidden': 'true' }, '›'),
        );
      }),
    );
  };

  const card = (
    npcId: string,
    title: string | HTMLElement,
    desc: string | HTMLElement,
    destScene: string,
    actions: HTMLElement[],
    tier?: 1 | 2 | 3,
  ) => {
    const humanId = resolveHumanNpcId(npcId) ?? npcId;
    const route = walkingRouteHint(destScene, sceneName(game, destScene));
    return h(
      'div',
      { class: 'sp-wish-card' },
      npcAvatar(game, humanId, 44, true),
      h(
        'div',
        { class: 'sp-wish-info' },
        h('strong', null, title, tier ? h('span', { class: `tier-badge tier-${tier}` }, tierLabel(tier)) : null),
        h('span', { class: 'sp-wish-desc' }, desc),
        h('span', { class: 'sp-where-hint' }, '🚶 ', label(route.en, route.zh)),
      ),
      h('div', { class: 'sp-wish-actions' }, ...actions),
    );
  };

  // A phone invitation is a server-projected route and time, never a job issue or a portal.
  const appointmentCards = () => presentAppointments(inbox?.fashionAppointments,worldClock.now()).flatMap(entry=>{
    const npc=game.content.npcs.get(entry.npcId);
    if (!npc) return [];
    const where = candyBtn(label('Where?', '查路线'), 'cream', () => {
      route.hidden = !route.hidden;
      where.setAttribute('aria-expanded', String(!route.hidden));
    }, { 'aria-expanded':'false', 'data-sp-walking-route':entry.venueId });
    const detail = h('span', null, entry.when, h('br'), label('Starry Fashion House',sceneName(game,entry.venueId)));
    const row = card(entry.npcId,label(npc.en + ' · ' + entry.en,npc.name + ' · ' + entry.zh),detail,entry.venueId,[where]);
    const route = row.querySelector<HTMLElement>('.sp-where-hint')!;
    route.hidden = true;
    row.dataset.spAppointmentUntil=String(entry.endWorldMs);
    row.dataset.spAppointment=entry.npcId;
    return [row];
  });

  const contactOf = (npcId: string): StarPhoneContact => STAR_PHONE_CONTACTS.find((c) => c.npcId === npcId) ?? STAR_PHONE_CONTACTS[0];

  /** 系统短信气泡（镇长引导、每日零花钱）：点一下阅读并朗读，已读的可以领零花钱 */
  const renderSystemBubble = (m: PhoneMessageDto, offline: boolean): HTMLElement => {
    const remCoins = sumCash(m.claimRemaining);
    const isClaiming = claimingMsgId === m.id;
    const thisErr = claimError && claimError.msgId === m.id ? claimError : null;
    return h(
      'div',
      {
        class: `sp-sms-bubble${m.readAt ? ' is-read' : ' is-unread'}`,
        'data-sp-msg-id': m.id,
        onclick: () => void handleReadMessage(m),
      },
      h('p', { class: 'sp-sms-en', lang: 'en' }, m.en),
      h('p', { class: 'sp-sms-zh' }, m.zh),
      h(
        'div',
        { class: 'sp-sms-foot' },
        h('span', { class: 'muted small' }, m.readAt ? '✓ Read 已读' : '● Unread 点此阅读并听英文'),
        remCoins > 0
          ? candyBtn(
              isClaiming
                ? label('Claiming…', '领取中…')
                : label(`Claim ${remCoins} ★`, `领取 ${remCoins} 星光币`),
              'gold',
              (e) => {
                e.stopPropagation();
                void handleClaimMessage(m);
              },
              { class: 'btn-sm', 'data-sp-claim': m.id, disabled: isClaiming || offline },
            )
          : m.claimTotal
            ? h('span', { class: 'chip chip-ok' }, label('Claimed', '已领完'))
            : null,
      ),
      thisErr
        ? h(
            'div',
            { class: 'economy-retry-bar', role: 'alert' },
            h('span', { class: 'erb-text' }, label(thisErr.en, thisErr.zh)),
            thisErr.retryable
              ? candyBtn(label('Retry', '重试'), 'pink', (e) => {
                  e.stopPropagation();
                  void handleClaimMessage(m, thisErr.commandId);
                }, { class: 'btn-sm', 'data-economy-retry': 'true' })
              : null,
          )
        : null,
    );
  };

  /** 聊天气泡：孩子自己发的靠右；居民的回答英文一行、中文一行，点一下再听一遍 */
  const renderChatBubble = (m: PhoneChatMessageDto, npcId: string): HTMLElement => {
    if (m.role === 'user') {
      return h('div', { class: 'sp-sms-bubble is-out', 'data-sp-msg-id': m.id, 'data-sp-chat-role': 'user' }, h('p', { class: 'sp-sms-text' }, m.en));
    }
    return h(
      'div',
      {
        class: 'sp-sms-bubble is-chat',
        'data-sp-msg-id': m.id,
        'data-sp-chat-role': 'assistant',
        onclick: () => {
          game.audio.click();
          speech.stop();
          speech.enqueue(npcId, m.en);
        },
      },
      h('p', { class: 'sp-sms-en', lang: 'en' }, m.en),
      m.zh ? h('p', { class: 'sp-sms-zh' }, m.zh) : null,
      h('div', { class: 'sp-sms-foot' }, h('span', { class: 'muted small' }, label('🔊 Tap to listen again', '🔊 点此再听一遍'))),
    );
  };

  /** 正在流式回答的气泡：文字逐字出现；失败时在这里重试（这一轮上游没有入库） */
  const renderStreamingBubble = (): HTMLElement => {
    const s = streaming!;
    const en = h('p', { class: 'sp-sms-en', lang: 'en' });
    const zh = h('p', { class: 'sp-sms-zh' });
    const dots = h('span', { class: 'sp-typing', role: 'status', 'aria-label': 'Typing' }, '●', '●', '●');
    streamNodes = { en, zh, dots };
    const bubble = h(
      'div',
      { class: 'sp-sms-bubble is-chat is-streaming', 'data-sp-msg-id': 'chat-stream', 'data-sp-streaming': 'true' },
      dots,
      en,
      zh,
      s.error
        ? h(
            'div',
            { class: 'economy-retry-bar', role: 'alert' },
            h('span', { class: 'erb-text' }, s.error),
            candyBtn(label('Retry', '重试'), 'pink', () => {
              const cur = streaming;
              if (!cur) return;
              endStream();
              void sendChat(cur.userText, cur.userId);
            }, { class: 'btn-sm', 'data-sp-chat-retry': 'true' }),
          )
        : null,
    );
    paintStreaming();
    return bubble;
  };

  const renderMessagesApp = (): HTMLElement => {
    const offline = shouldUseServerEconomy(game) && !isEconomyOnline(game);

    if (activeThreadSender) {
      const contact = contactOf(activeThreadSender);
      const msgs = threadPage?.senderId === activeThreadSender ? [...threadPage.messages].reverse() : [];
      const chat = chatNpcId === activeThreadSender ? chatMessages : [];
      const canChat = chatAvailable && !offline;
      const inputEl = h('input', {
        type: 'text',
        class: 'sp-compose-input',
        value: composeDraft,
        placeholder: canChat ? 'Write a message… / 输入想说的话' : 'Chat is not available yet / 聊天还没开通',
        'aria-label': 'Compose message',
        disabled: !canChat,
        oninput: () => {
          composeDraft = inputEl.value;
        },
        onfocus: () => {
          composeFocused = true;
        },
        onblur: () => {
          composeFocused = false;
        },
        // 点输入框就是要回最新那条：把列表滚到底，最新的气泡不被输入框挡住
        onpointerdown: () => scrollThreadToBottom(),
      }) as HTMLInputElement;

      // 系统短信和聊天记录按时间排在一起
      const bubbles = [
        ...msgs.map((m) => ({ at: Date.parse(m.createdAt) || 0, node: renderSystemBubble(m, offline) })),
        ...chat.map((m) => ({ at: Date.parse(m.createdAt) || 0, node: renderChatBubble(m, contact.npcId) })),
      ].sort((a, b) => a.at - b.at);

      return h(
        'div',
        { class: 'sp-app-body sp-thread-view', 'data-sp-screen': 'thread' },
        offline ? renderOfflineEconomyBanner(lang()) : null,
        threadPage?.nextCursor
          ? candyBtn(label('Load Earlier', '加载更早短信'), 'cream', () => void loadThread(activeThreadSender!, true), {
              class: 'btn-sm',
              disabled: smsLoading,
            })
          : null,
        h(
          'div',
          { class: 'sp-bubble-list', 'data-sp-bubble-list': activeThreadSender },
          ...(bubbles.length
            ? bubbles.map((b) => b.node)
            : [h('p', { class: 'muted small' }, smsLoading ? label('Loading messages…', '正在加载短信…') : label('No messages from this contact yet.', '还没有来自这位联系人的短信哦。'))]),
          chatLoading ? h('p', { class: 'muted small' }, label('Loading chat…', '正在加载聊天记录…')) : null,
          chatError
            ? h(
                'div',
                { class: 'economy-retry-bar' },
                h('span', null, chatError),
                candyBtn(label('Retry', '重试'), 'pink', () => void loadChat(activeThreadSender!), { class: 'btn-sm' }),
              )
            : null,
          streaming && streaming.npcId === activeThreadSender ? renderStreamingBubble() : null,
        ),
        pendingNewMsgJump
          ? candyBtn(label('New message ↓', '新消息 ↓'), 'pink', () => {
              pendingNewMsgJump = false;
              const list = root.querySelector<HTMLElement>('.sp-bubble-list');
              if (list) list.scrollTo?.({ top: list.scrollHeight, behavior: motionOn() ? 'smooth' : 'auto' });
              render();
            }, { class: 'btn-sm sp-new-msg-pill', 'data-sp-new-msg-jump': 'true' })
          : null,
        composeNotice ? h('p', { class: 'sp-compose-notice', role: 'status' }, composeNotice) : null,
        !chatAvailable && !offline
          ? h('p', { class: 'sp-compose-notice' }, label('Chat is not set up on the server yet.', '聊天服务还没有配置，配置好就能给居民发消息啦。'))
          : null,
        h(
          'form',
          {
            class: 'sp-compose-row',
            onsubmit: (e: Event) => {
              e.preventDefault();
              void sendChat(inputEl.value);
            },
          },
          inputEl,
          streaming && !streaming.error
            ? candyBtn(label('Stop', '停止'), 'cream', () => streamAbort?.abort(), { class: 'btn-sm', 'data-sp-stop': 'true' })
            : candyBtn(label('Send', '发送'), 'pink', undefined, {
                type: 'submit',
                class: 'btn-sm',
                'data-sp-send': 'true',
                disabled: !canChat,
              }),
        ),
      );
    }

    // 收件箱列表
    const threads = inbox?.threads ?? [];
    const appointments = appointmentCards();
    return h(
      'div',
      { class: 'sp-app-body sp-inbox-view', 'data-sp-screen': 'inbox' },
      offline ? renderOfflineEconomyBanner(lang()) : null,
      smsError
        ? h(
            'div',
            { class: 'economy-retry-bar' },
            h('span', null, smsError),
            candyBtn(label('Retry', '重试'), 'pink', () => void loadInbox(), { class: 'btn-sm' }),
          )
        : null,
      ...appointments,
      ...(threads.length
        ? threads.map((t) => {
            const c = contactOf(t.senderId);
            return h(
              'button',
              {
                type: 'button',
                class: `sp-thread-row${t.unreadCount > 0 ? ' is-unread' : ''}`,
                'data-sp-thread': t.senderId,
                onclick: () => {
                  game.audio.click();
                  navigate({ sender: t.senderId });
                  void loadThread(t.senderId, false);
                },
              },
              npcAvatar(game, c.npcId, 46, true),
              h(
                'div',
                { class: 'sp-thread-meta' },
                h('strong', null, label(c.nameEn, c.nameZh)),
                h('span', { class: 'sp-thread-preview' }, t.latestMessage.zh),
              ),
              h(
                'div',
                { class: 'sp-thread-badges' },
                t.unreadCount > 0 ? h('span', { class: 'sp-app-badge-inline' }, String(t.unreadCount)) : null,
                t.unclaimedCount > 0 ? h('span', { class: 'chip' }, '★') : null,
              ),
            );
          })
        : appointments.length ? [] : [
        h(
          'div',
          { class: 'sp-empty-hint', 'data-sp-screen': 'messages-empty' },
          h(
            'p',
            { class: 'muted small' },
            smsLoading
              ? label('Syncing messages…', '正在同步短信…')
              : label('No messages yet. Tap refresh above!', '暂无短信，点右上角刷新查看来信。'),
          ),
        ),
          ]),
    );
  };

  let acceptingStory = false;
  /** 星光手机内置心愿板（唯一入口，严禁任何传送，仅查看/接取/放弃与步行指引！） */
  const renderWishesApp = (): HTMLElement => {
    const s = game.s;
    const content = game.content;
    const max = content.raw.economy.maxActiveWishes;
    const activeWishes = s.quests.filter((q) => q.kind === 'wish' && q.status === 'active');
    const activeStories = s.quests.filter((q) => q.kind === 'story' && q.status === 'active');
    const offers = offerWishes(s, content, max - activeWishes.length, s.settings.subjectRatio);
    const storiesOffered = offeredStories(content, s);
    const parent = pendingStoryChoice(content, s);
    const branches = (parent?.choiceOf ?? []).flatMap(choice => {
      const next = content.templates.get(choice.template);
      return next && canStart(next, s, content).ok ? [next] : [];
    });
    const storyCard = (t: QuestTemplate, prefix?: QuestTemplate) =>
      card(t.npc ?? content.guide().id, t.title, t.summary ?? '', t.scene, [
        candyBtn(label('Start Story', '开始故事'), 'pink', async () => {
          if (acceptingStory || !canStart(t, game.s, content).ok) return;
          if (prefix && pendingStoryChoice(content, game.s)?.id !== prefix.id) return;
          acceptingStory = true;
          try {
            const ok = await game.do({
              type: 'startQuest', templateId: t.id,
            });
            if (ok && root.isConnected) {
              const route = walkingRouteHint(t.scene, sceneName(game, t.scene));
              showSuccessToast(label(route.en, route.zh));
            }
          } finally {
            acceptingStory = false;
          }
        }, { class: 'btn-sm', 'data-sp-story': t.id }),
      ]);
    const challenges = content.raw.quests.templates.filter(
      (t) => t.kind === 'challenge' && t.steps.some((st) => st.type === 'activity') && canStart(t, s, content).ok,
    );


    return h(
      'div',
      { class: 'sp-app-body sp-wishes-view', 'data-sp-screen': 'wishes' },
      h(
        'div',
        { class: 'sp-section-note' },
        label('Choose a wish, then walk through Starry Town.', '选好心愿，再步行去小镇对应地点。'),
      ),
      ...appointmentCards(),
      branches.length ? h('div', { class: 'sp-wish-sec', 'data-sp-story-choice': parent?.id },
        h('h4', null, label('Choose Your Next Story', '选一个接下来的故事')),
        ...branches.map(t => storyCard(t, parent)),
      ) : null,
      activeStories.length
        ? h(
            'div',
            { class: 'sp-wish-sec' },
            h('h4', null, label('Active Stories', '📖 进行中的故事')),
            ...activeStories.map((q) => {
              const scene = questStepScene(q, s, content);
              const talk = draftOf(q, s, content)?.steps.slice(q.stepIndex)
                .find(step => step.type === 'talk' && step.mapId === scene);
              const who = talk?.type === 'talk' ? resolveHumanNpcId(talk.npc) : null;
              const description = h('span', null, stepText(q, s, content));
              if (who) {
                worldNpcs.prewarm([who]);
                const meeting = h('span', { class: 'sp-where-hint', 'data-sp-story-meeting': who, 'data-sp-meeting-map': scene });
                updateMeeting(meeting);
                description.append(h('br'), meeting);
              }
              return card(who ?? (q.npc || content.guide().id), q.title, description, scene, [], tierOf(content, q.templateId));
            }),
          )
        : null,
      h(
        'div',
        { class: 'sp-wish-sec' },
        h('h4', null, label(`My Wishes (${activeWishes.length}/${max})`, `💌 进行中的心愿（${activeWishes.length}/${max}）`)),
        ...(activeWishes.length
          ? activeWishes.map((q) =>
              card(
                q.npc,
                q.title,
                stepText(q, s, content),
                questStepScene(q, s, content),
                [
                  candyBtn('✕', 'cream', () => void game.do({ type: 'skipQuest', questId: q.questId }), {
                    class: 'btn-sm',
                    'aria-label': '放弃心愿',
                  }),
                ],
                tierOf(content, q.templateId),
              ),
            )
          : [h('p', { class: 'muted small' }, label('No active wishes yet.', '还没有接心愿，在下面挑一个吧！'))]),
      ),
      h(
        'div',
        { class: 'sp-wish-sec' },
        h('h4', null, label('Town Wishes', '🌟 居民新心愿')),
        ...(offers.length
          ? offers.map((o) =>
              card(
                o.npc,
                o.title,
                `${residentName(content, o.npc)} · ${sceneName(game, o.scene)}`,
                o.scene,
                [
                  candyBtn(label('Accept', '接下'), 'mint', () => {
                    void game.do({ type: 'startQuest', templateId: o.templateId, seed: o.seed }).then((ok) => {
                      if (ok) toast(`已接下心愿！步行去「${sceneName(game, o.scene)}」完成吧～`, 'success');
                    });
                  }, { class: 'btn-sm' }),
                ],
                tierOf(content, o.templateId),
              ),
            )
          : [h('p', { class: 'muted small' }, label('Complete a wish first or refresh.', '先完成一个心愿，或点下面换一批～'))]),
        ...storiesOffered.map(t => storyCard(t)),
        ...challenges.slice(0, 2).map((t) =>
          card(t.npc ?? 'claire', t.title, t.stepTexts?.[0] ?? '', t.scene, [
            candyBtn(label('Accept', '接下挑战'), 'gold', () => {
              void game.do({ type: 'startQuest', templateId: t.id }).then((ok) => {
                if (ok) toast(`挑战已开始！步行前往「${sceneName(game, t.scene)}」吧～`, 'success');
              });
            }, { class: 'btn-sm' }),
          ], t.tier),
        ),
        candyBtn(label('Refresh Wishes', '🔄 换一批'), 'cream', () => void game.do({ type: 'rotateWishes' }), {
          class: 'btn-sm',
        }),
      ),
    );
  };

  const renderWeatherApp = (): HTMLElement => {
    const w = weatherData;
    const kind = w ? weatherArtKind(w.current.weatherText) : 'partly';
    const cityInput = h('input', {
      type: 'text',
      class: 'sp-city-input',
      maxlength: String(WEATHER_CITY_MAX_CHARS),
      placeholder: '输入城市名 / City name',
      'aria-label': 'City name 城市名',
    }) as HTMLInputElement;
    const cityManager = h(
      'div',
      { class: 'sp-weather-cities', 'data-sp-weather-cities': 'true' },
      h('strong', { class: 'sp-w-card-title' }, label('My Cities', '我的城市')),
      weatherCities.length
        ? h(
            'div',
            { class: 'sp-city-grid' },
            ...weatherCities.map((city) =>
              candyBtn(city, city === weatherCity ? 'pink' : 'cream', () => chooseWeatherCity(city), {
                class: 'btn-xs',
                'data-sp-city': city,
                'aria-pressed': city === weatherCity ? 'true' : 'false',
              }),
            ),
          )
        : h('p', { class: 'muted small' }, '还没有加城市，现在显示的是默认城市。点下面的快捷城市，或输入城市名添加。'),
      h(
        'form',
        {
          class: 'sp-city-add',
          onsubmit: (e: Event) => {
            e.preventDefault();
            addWeatherCity(cityInput.value);
          },
        },
        cityInput,
        candyBtn(label('Add', '添加'), 'cream', undefined, { type: 'submit', class: 'btn-sm', 'data-sp-city-add': 'true' }),
      ),
      h(
        'div',
        { class: 'sp-city-suggest' },
        ...WEATHER_CITIES.filter((city) => !weatherCities.includes(city)).map((city) =>
          h('button', { type: 'button', class: 'sp-city-chip', 'data-sp-city-quick': city, onclick: () => addWeatherCity(city) }, `+ ${city}`),
        ),
      ),
      weatherCity && weatherCities.includes(weatherCity)
        ? candyBtn(label('Remove this city', '删除这个城市'), 'cream', () => removeWeatherCity(weatherCity!), { class: 'btn-xs', 'data-sp-city-remove': 'true' })
        : null,
    );
    const chip = (text: string): HTMLElement => h('span', { class: 'sp-w-chip' }, text);

    return h(
      'div',
      { class: 'sp-app-body sp-weather-view', 'data-sp-screen': 'weather' },
      weatherLoading && !w ? h('p', { class: 'muted small' }, '正在向服务器查询实时天气…') : null,
      weatherError
        ? h(
            'div',
            { class: 'economy-retry-bar', role: 'alert' },
            h('span', null, weatherError),
            candyBtn(label('Retry', '重试'), 'pink', () => void loadWeather(), { class: 'btn-sm' }),
          )
        : null,
      w
        ? h(
            'div',
            { class: `sp-w-hero is-${kind}`, 'data-sp-weather-city': w.city },
            h(
              'div',
              { class: 'sp-w-hero-top' },
              h('span', { class: 'sp-w-city' }, `📍 ${w.city}${w.stale ? ' · 缓存' : ''}`),
              h('span', { class: 'sp-w-date' }, clockText(w.updatedAt) ? `${clockText(w.updatedAt)} 更新` : ''),
            ),
            h(
              'div',
              { class: 'sp-w-hero-main' },
              svgNode(renderWeatherIconSVG(kind, 76)),
              h(
                'div',
                { class: 'sp-w-hero-text' },
                h('div', { class: 'sp-w-temp' }, w.current.temperature !== null ? `${Math.round(w.current.temperature)}°` : '--°'),
                h('div', { class: 'sp-w-desc' }, label(w.current.weatherEn, w.current.weatherText)),
              ),
            ),
            h(
              'div',
              { class: 'sp-w-chips' },
              chip(`最高 ${Math.round(w.current.temperatureMax)}° · 最低 ${Math.round(w.current.temperatureMin)}°`),
              w.current.precipitationProbability !== null ? chip(`💧 ${w.current.precipitationProbability}%`) : null,
              w.current.pm25 !== null ? chip(`空气 ${w.current.pm25Level ?? ''} · PM2.5 ${Math.round(w.current.pm25)}`) : null,
            ),
            w.current.precipitationSummary ? h('p', { class: 'sp-w-summary' }, w.current.precipitationSummary) : null,
          )
        : null,
      w && w.hourly.length
        ? h(
            'div',
            { class: 'sp-w-card' },
            h('strong', { class: 'sp-w-card-title' }, label('Next Hours', '接下来几小时')),
            h(
              'div',
              { class: 'sp-w-hourly' },
              ...w.hourly.map((hr) =>
                h(
                  'div',
                  { class: 'sp-w-hour' },
                  h('span', { class: 'sp-w-hour-label' }, `${hr.hourLabel}:00`),
                  svgNode(renderWeatherIconSVG(weatherArtKind(hr.weatherText), 30)),
                  h('strong', null, `${Math.round(hr.temperature)}°`),
                  h('span', { class: 'sp-w-hour-rain' }, hr.precipProbability !== null ? `💧${hr.precipProbability}%` : ''),
                ),
              ),
            ),
          )
        : null,
      w
        ? h(
            'div',
            { class: 'sp-w-card' },
            h('strong', { class: 'sp-w-card-title' }, label('Next 3 Days', '未来三天')),
            h(
              'div',
              { class: 'sp-forecast-list' },
              ...w.forecast.map((d) =>
                h(
                  'div',
                  { class: 'sp-forecast-row' },
                  h('span', { class: 'sp-f-day' }, d.dayOffset === 0 ? '今天 Today' : d.date.slice(5)),
                  svgNode(renderWeatherIconSVG(weatherArtKind(d.weatherText), 30)),
                  h('span', { class: 'sp-f-desc' }, label(d.weatherEn, d.weatherText)),
                  h('strong', { class: 'sp-f-temp' }, `${Math.round(d.temperatureMin)}° / ${Math.round(d.temperatureMax)}°`),
                ),
              ),
            ),
          )
        : null,
      w ? h('p', { class: 'muted small sp-w-source' }, `数据来源：${w.source} · 这是真实城市的天气，不改变小屋内模拟天气`) : null,
      !w && !weatherLoading && !weatherError ? h('p', { class: 'muted small' }, '点右上角的刷新图标查询天气。') : null,
      cityManager,
    );
  };

  const revokePhotoUrls = () => {
    photoUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  };

  const makePhotoUrl = (photo: AlbumRecord): string | null => {
    if (!photo.png) {
      if (!game.play || photo.characterId !== game.play.id || !photo.pngRef) return null;
      return game.account.api.photoUrl(photo.characterId, photo.pngRef.sha256);
    }
    const u = URL.createObjectURL(photo.png);
    photoUrls.push(u);
    return u;
  };

  /** 贴纸怎么得到：和旧图鉴共用规则核心里那一份 */
  const stickerUnlockHint = (u: StickerUnlock): string => stickerUnlockHintText(game.content, u);

  /** 星光手机内置「贴纸 App」（Doc 38 M7b `16.1 / T53，零传送） */
  const renderStickersApp = (): HTMLElement => {
    const s = game.s;
    const all = game.content.raw.scenes.stickers;
    if (selectedStickerId) {
      const st = all.find((x) => x.id === selectedStickerId);
      if (st) {
        return h(
          'div',
          { class: 'sp-app-body sp-sticker-detail', 'data-sp-screen': 'sticker-detail' },
          h('div', { class: 'sp-detail-hero' }, stickerNode(game, st.id, 136, false), h('h3', null, st.name)),
          h('p', { class: 'muted small' }, label('Earned by playing in Starry Town!', '这是你在星语小镇游玩时收集的贴纸！')),
          candyBtn(label('Back to Stickers', '返回贴纸墙'), 'cream', () => navigate({ sticker: null }), { class: 'btn-sm' }),
        );
      }
    }
    const got = all.filter((x) => s.progress.stickers.includes(x.id)).length;
    const shown = stickersCollectedOnly ? all.filter((x) => s.progress.stickers.includes(x.id)) : all;
    const pct = all.length > 0 ? Math.round((got / all.length) * 100) : 0;
    return h(
      'div',
      { class: 'sp-app-body sp-stickers-view', 'data-sp-screen': 'stickers' },
      h(
        'div',
        { class: 'sp-sub-card' },
        h('strong', null, label(`Collected ${got} / ${all.length}`, `⭐ 已收集 ${got} / ${all.length} 枚贴纸`)),
        h('div', { class: 'progress-track' }, h('div', { class: 'progress-fill', style: { width: `${pct}%` } })),
      ),
      h(
        'div',
        { class: 'sp-seg-row' },
        candyBtn(label('All', '全部'), !stickersCollectedOnly ? 'pink' : 'cream', () => {
          stickersCollectedOnly = false;
          render();
        }, { class: 'btn-xs' }),
        candyBtn(label('Collected', '已收集'), stickersCollectedOnly ? 'pink' : 'cream', () => {
          stickersCollectedOnly = true;
          render();
        }, { class: 'btn-xs' }),
      ),
      shown.length
        ? h(
            'div',
            { class: 'sp-sticker-grid' },
            ...shown.map((st: StickerDef) => {
              const has = s.progress.stickers.includes(st.id);
              return h(
                'button',
                {
                  type: 'button',
                  class: `sp-sticker-cell${has ? '' : ' is-locked'}`,
                  'data-sp-sticker': st.id,
                  onclick: () => {
                    if (!has) {
                      game.audio.gentle();
                      toast(`还没获得哦：${stickerUnlockHint(st.unlock)}`, 'gentle');
                      return;
                    }
                    game.audio.sparkle();
                    selectedStickerId = st.id;
                    render();
                  },
                },
                stickerNode(game, st.id, 54, !has),
                h('span', { class: 'sp-sticker-name' }, has ? st.name : '？？？'),
              );
            }),
          )
        : h('p', { class: 'muted small' }, label('Play around Starry Town to collect stickers!', '去星语小镇里玩一玩，就能收集到贴纸啦！')),
    );
  };

  /** 星光手机内置「相册 App」（Doc 38 M7b `16.1 / T54，严禁传送与对象 URL 泄漏） */
  const renderPhotosApp = (): HTMLElement => {
    const play = game.play;
    if (play?.albumState === 'notLoaded') void play.loadAlbum().then(() => { if (game.play === play) render(); });
    const photos = [...game.s.album].reverse();
    if (!photos.length && play?.albumState !== 'ready') return h('div', { class: 'sp-app-body', 'data-sp-screen': 'photos' },
      h('p', { role: 'status' }, play?.albumState === 'failed' ? 'Connect to see your photos / 联网后查看照片' : 'Loading… / 正在打开相册…'),
      play?.albumState === 'failed' ? candyBtn(label('Retry', '重试'), 'cream', () => void play.loadAlbum().then(render)) : null);
    if (selectedPhotoId) {
      const p = photos.find((x) => x.photoId === selectedPhotoId);
      if (p) {
        const big = h('div', { class: 'sp-photo-preview' });
        const url = makePhotoUrl(p);
        if (url) big.appendChild(h('img', { src: url, alt: 'My Photo 我的照片' }));
        else big.innerHTML = photoPreview(game, p);
        const confirming = confirmDeletePhotoId === p.photoId;
        return h(
          'div',
          { class: 'sp-app-body sp-photo-detail', 'data-sp-screen': 'photo-detail' },
          big,
          !confirming ? photoActions(game, p, STAR_PHONE_CONTACTS) : null,
          confirming
            ? h(
                'div',
                { class: 'sp-sub-card sp-photo-confirm' },
                h('p', null, label('Delete this photo?', '确定要删除这张照片吗？删掉就找不回来了哦。')),
                h(
                  'div',
                  { class: 'sp-detail-actions' },
                  candyBtn(label('Delete', '确认删除'), 'pink', () => {
                    confirmDeletePhotoId = null;
                    selectedPhotoId = null;
                    void game.do({ type: 'deletePhoto', photoId: p.photoId });
                  }, { class: 'btn-sm', 'data-sp-photo-delete-confirm': 'true' }),
                  candyBtn(label('Cancel', '保留照片'), 'cream', () => {
                    confirmDeletePhotoId = null;
                    render();
                  }, { class: 'btn-sm' }),
                ),
              )
            : h(
                'div',
                { class: 'sp-detail-actions' },
                candyBtn(label('Download', '下载'), 'gold', async () => {
                  if (!await exportPhoto(game, p, url)) toast(label('Try exporting again.', '请重试导出。'),'gentle');
                }, { class:'btn-sm' }),
                candyBtn(['🗑️ ', label('Delete', '删除')], 'cream', () => {
                  confirmDeletePhotoId = p.photoId;
                  render();
                }, { class: 'btn-sm', 'data-sp-photo-delete': 'true' }),
              ),
        );
      }
      selectedPhotoId = null;
    }

    if (!photos.length) {
      return h(
        'div',
        { class: 'sp-app-body sp-placeholder-view', 'data-sp-screen': 'photos' },
        h('div', { class: 'sp-ph-ico' }, '🖼️'),
        h('p', null, label('Your photo album is empty.', '相册还是空的哦～')),
        h(
          'p',
          { class: 'sp-where-hint' },
          '🚶 ',
          label(
            'Take a selfie in Star Phone Camera or visit Starry Fashion House!',
            '用星光手机「相机」拍一张创意头像，或步行去「星光时尚馆」拍照，就能存进相册啦！',
          ),
        ),
      );
    }

    return h(
      'div',
      { class: 'sp-app-body sp-photos-view', 'data-sp-screen': 'photos' },
      h('p', { class: 'muted small' }, label(`${photos.length} ${photos.length === 1 ? 'photo' : 'photos'}`, `共 ${photos.length} 张照片`)),
      play?.albumCursor ? candyBtn(label('More photos', '更多照片'), 'cream', () => void play.loadAlbum(true).then(render)) : null,
      h(
        'div',
        { class: 'sp-photo-grid' },
        ...photos.map((p) => {
          const cell = h('button', {
            type: 'button',
            class: 'sp-photo-cell',
            'data-sp-photo': p.photoId,
            'aria-label': 'View photo 查看照片',
          });
          const url = makePhotoUrl(p);
          if (url) cell.appendChild(h('img', { src: url, alt: 'My Photo', decoding: 'async' }));
          else {
            const snap = h('div', { class: 'sp-photo-snap' });
            snap.innerHTML = photoPreview(game, p);
            cell.appendChild(snap);
          }
          cell.addEventListener('click', () => {
            game.audio.click();
            confirmDeletePhotoId = null;
            navigate({ photo: p.photoId });
          });
          return cell;
        }),
      ),
    );
  };

  /** 星光手机内置「食谱 App」（Doc 38 M7b `16.4 / T55–T58 & T86–T87：共享菜谱 + 实时购物清单 + 待做置顶，绝不远程做菜或传送） */
  const renderRecipesApp = (): HTMLElement => {
    const s = game.s;
    const phys = physicalOfSave(s);
    const dishes = homeRecipeChoices(game, phys);
    const dish = dishes.find(({ item }) => item.key === selectedRecipeEntry)?.item;
    const dessert = selectedRecipeEntry?.startsWith('bakery:')
      ? game.content.recipes.get(selectedRecipeEntry.slice('bakery:'.length)) : undefined;
    const entryList = dish && recipeShoppingList(game, dish.key, phys);
    const works = (phys.kitchenV1?.works ?? [])
      .filter((work) => !s.inventory.kitchenWorkPrefs?.[work.workId]?.hidden)
      .sort((a, b) => b.at - a.at);
    const selectedWork = selectedRecipeEntry?.startsWith('work:')
      ? works.find((work) => work.workId === selectedRecipeEntry?.slice('work:'.length)) : undefined;
    const workDish = selectedWork && HOME_DISHES.find((item) => item.key === selectedWork.recipeKey);
    const countOf = (key: string): number => phys.kitchenV1?.counts[key] ?? Number(phys.completedHomeRecipes.includes(key));
    const showRecipe = (key: string): void => {
      recipeReplacement = null;
      workDraft = null;
      workMessage = null;
      game.audio.click();
      navigate({ dish: key });
    };
    const article = (screen: 'recipes' | 'recipe-detail', scrollKey: string, ...content: Array<Node | null>) =>
      h('div', {
        class: `sp-app-body recipe-book recipe-book-${screen}`,
        'data-sp-screen': screen,
        'data-recipe-scroll': scrollKey,
        'data-sp-recipe-key': screen === 'recipe-detail' ? selectedRecipeEntry : undefined,
      }, ...content);
    const dishArt = (id: string) => svgNode(renderDishSVG(id), { 'aria-hidden': 'true' });
    const readyText = (list: NonNullable<typeof entryList>) => list.readyToCook
      ? label('Ready to prep', '食材齐啦')
      : label(`${list.totalMissing} to get`, `还需 ${list.totalMissing} 份`);
    const mastery = (count: number): Node | null => count
      ? label(
        count >= 10 ? `Signature dish · ${count} made` : count >= 3 ? `Practiced · ${count} made` : `${count} made`,
        count >= 10 ? `拿手菜 · 做过 ${count} 次` : count >= 3 ? `熟手 · 做过 ${count} 次` : `做过 ${count} 次`,
      ) : null;
    const pin = async (key: string | null): Promise<void> => {
      if (recipeMutationPending) return;
      const pinKey = selectedRecipeEntry;
      recipeMutationPending = true;
      render();
      try {
        const saved = await game.do({ type: 'setSelectedRecipeKey', recipeKey: key });
        if (saved) recipeReplacement = null;
      } finally {
        recipeMutationPending = false;
        render();
        if (currentApp === 'recipes' && selectedRecipeEntry === pinKey && document.activeElement === document.body) {
          root.querySelector<HTMLElement>('[data-sp-pin-recipe]')?.focus({ preventScroll: true });
        }
      }
    };
    const pinControls = (key: string, pinned: boolean) => {
      const previous = HOME_DISHES.find((item) => item.key === phys.selectedRecipeKey);
      if (recipeReplacement === key && previous) {
        return h('div', { class: 'recipe-book-replace', role: 'group', 'aria-label': 'Replace pinned recipe / 更换今日菜谱' },
          h('p', null, label(`Replace ${previous.en}?`, `换掉「${previous.zh}」吗？`)),
          candyBtn(label('Replace', '更换'), 'pink', () => void pin(key), { disabled: recipeMutationPending }),
          candyBtn(label('Keep it', '保留'), 'cream', () => { recipeReplacement = null; render(); }),
        );
      }
      return candyBtn(
        pinned ? label('Unpin', '取消置顶') : label('Pin for kitchen', '今天做这个'),
        pinned ? 'cream' : 'pink',
        () => {
          if (!pinned && previous) {
            recipeReplacement = key;
            render();
          } else {
            void pin(pinned ? null : key);
          }
        },
        { 'data-sp-pin-recipe': key, disabled: recipeMutationPending },
      );
    };

    if (selectedWork && workDish) {
      const id = selectedWork.workId;
      const name = s.inventory.kitchenWorkPrefs?.[id]?.name ?? '';
      const photoId = `kitchen-${id.slice(0, 55)}-${hashSeed(id)}`;
      const alreadyInAlbum = s.album.some((photo) => photo.photoId === photoId);
      const input = h('input', {
        type: 'text', name: 'work-name', value: workDraft ?? name,
        autocomplete: 'off', placeholder: workDish.zh, maxlength: 48,
        'aria-label': 'Name your dish / 给料理起名',
        oninput: (event: InputEvent) => {
          workDraft = (event.currentTarget as HTMLInputElement).value;
          workMessage = null;
        },
      }) as HTMLInputElement;
      const message = h('p', { role: 'status', class: 'recipe-book-note' }, workMessage);
      const form = h('form', {
        class: 'recipe-book-section recipe-work-rename',
        onsubmit: async (event: SubmitEvent) => {
          event.preventDefault();
          if (recipeMutationPending) return;
          if (cleanText(input.value, 13).length > 12) {
            message.replaceChildren(label('Use up to 12 characters.', '名字最多 12 个字。'));
            input.focus();
            return;
          }
          recipeMutationPending = true;
          const saved = await game.do({ type: 'kitchenWorkPreference', workId: id, name: cleanText(input.value, 12) });
          recipeMutationPending = false;
          if (saved) {
            workDraft = null;
            workMessage = label('Name saved', '名字已保存');
          }
          render();
        },
      },
      h('label', null, label('Name your dish', '给料理起名字'), input),
      h('button', { type: 'submit', class: 'candy-btn btn-pink', disabled: recipeMutationPending }, label('Save name', '保存名字')),
      message,
      );
      return article('recipe-detail', `work:${id}`,
        h('section', { class: 'recipe-book-hero', 'data-recipe-category': kitchenCategory(workDish.id) },
          h('div', { class: 'recipe-book-hero-art' }, svgNode(renderDishSVG(workDish.id, selectedWork.look))),
          h('h2', { tabindex: -1 }, name || label(workDish.en, workDish.zh)),
          h('p', { class: 'recipe-book-state is-ready' }, mastery(countOf(workDish.key))),
        ),
        form,
        h('div', { class: 'recipe-book-actions' },
          candyBtn(label('Make again', '再做一次'), 'pink', () => showRecipe(workDish.key)),
          candyBtn(alreadyInAlbum ? label('Saved to album', '相册里已有') : label('Save to album', '存进相册'), 'cream', async () => {
            if (recipeMutationPending || alreadyInAlbum) return;
            recipeMutationPending = true;
            const ok = await game.do({
              type: 'savePhoto',
              photo: {
                photoId, sceneId: 'home', createdAt: Date.now(),
                background: 'starry', expression: 'happy', pose: 'stand',
                look: { appearance: s.profile.appearance, outfit: s.profile.outfit },
                subjectName: name || workDish.zh, stickers: [],
                svg: renderDishSVG(workDish.id, selectedWork.look),
              },
            });
            recipeMutationPending = false;
            if (ok) game.audio.camera();
            render();
          }, { disabled: alreadyInAlbum || recipeMutationPending, 'data-sp-save-work-photo': id }),
          candyBtn(label('Remove work', '删除作品'), 'cream', () => {
            openModal({
              titleContent: label('Remove this work?', '要删除这份作品吗？'),
              content: label('It will be removed from your recipe book.', '这份作品会从食谱册中移除。'),
              actions: [{
                label: label('Remove', '删除'), variant: 'pink',
                onClick: async () => {
                  if (await game.do({ type: 'kitchenWorkPreference', workId: id, hidden: true })) goBack();
                },
              }],
            });
          }, { 'data-sp-delete-work': id }),
        ),
      );
    }

    if (dish && entryList) {
      const steps = kitchenSteps(dish.id);
      const tools = new Map<string, KitchenUtensil>(steps.flatMap((step) => {
        if (!step.tool || step.tool === 'hand') return [];
        const tool = kitchenUtensil(step.tool, step.action);
        return tool.svg ? [[tool.en, tool] as const] : [];
      }));
      const pinned = phys.selectedRecipeKey === dish.key;
      const shopping = h('section', { class: 'recipe-book-section', tabindex: -1, 'data-recipe-shopping': 'true' },
        h('h3', null, label('Shopping list', '备菜与购物清单')),
        renderRecipeShoppingRows(game, entryList),
      );
      return article('recipe-detail', dish.key,
        h('section', { class: 'recipe-book-hero', 'data-recipe-category': kitchenCategory(dish.id) },
          h('div', { class: 'recipe-book-hero-art' }, dishArt(dish.id)),
          h('h2', { tabindex: -1 }, label(dish.en, dish.zh)),
          h('p', { class: `recipe-book-state${entryList.readyToCook ? ' is-ready' : ''}` }, readyText(entryList)),
        ),
        h('div', { class: 'recipe-book-actions' },
          pinControls(dish.key, pinned),
          candyBtn(label('Shopping list', '查购物清单'), 'cream', () => {
            shopping.focus({ preventScroll: true });
            shopping.scrollIntoView({ block: 'nearest' });
          }),
        ),
        entryList.readyToCook
          ? h('p', { class: 'recipe-book-note is-ready' }, label('Head to your kitchen to prep the ingredients.', '去小屋厨房取料开做吧！'))
          : null,
        shopping,
        tools.size ? h('section', { class: 'recipe-book-section' },
          h('h3', null, label('Kitchen tools', '要用的厨具')),
          h('ul', { class: 'recipe-book-tools' }, ...[...tools.values()].map((tool) => h('li', null,
            svgNode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-32 -42 174 126" aria-hidden="true">${tool.svg}</svg>`),
            label(tool.en, tool.zh),
          ))),
        ) : null,
        h('section', { class: 'recipe-book-section' },
          h('h3', null, label('How to make it', '制作步骤')),
          h('ol', { class: 'recipe-book-steps' }, ...steps.map((step) => h('li', null,
            candyBtn(label(step.en, step.zh), 'cream', () => game.speakPrompt(step.en), {
              'aria-label': `Listen: ${step.en} / ${step.zh}`,
            }),
          ))),
        ),
      );
    }

    if (dessert) {
      return article('recipe-detail', `bakery:${dessert.id}`,
        h('section', { class: 'recipe-book-hero', 'data-recipe-category': 'bakery' },
          h('div', { class: 'recipe-book-hero-art' }, svgNode(renderFoodSVG(dessert, [], 144))),
          h('h2', { tabindex: -1 }, label(dessert.en, dessert.name)),
          h('p', null, label('Magic Bakery', '魔法面包房')),
        ),
        h('section', { class: 'recipe-book-section' },
          h('h3', null, label('Ingredients', '食材')),
          h('ul', { class: 'recipe-shopping-rows' }, ...dessert.ingredients.map(({ id, count }) => {
            const ingredient = game.content.ingredients.get(id);
            if (!ingredient) return null;
            return h('li', { class: 'recipe-shopping-item' },
              svgNode(renderIngredientSVG(id, ingredient.en, ingredient.zh, 42)),
              h('div', { class: 'recipe-shopping-name' }, h('strong', null, label(ingredient.en, ingredient.zh)),
                h('small', null, id === 'flour'
                  ? label('Free Kitchen · Bring your own', '自由厨房 · 随身自备')
                  : label('Bakery supplies', '店铺备货'))),
              h('b', null, `×${count}`),
            );
          })),
          h('p', { class: 'recipe-book-note' }, label('Guest orders use the bakery’s supplies.', '营业订单由面包房备货。')),
        ),
      );
    }

    const tabs = h('nav', { class: 'recipe-book-tabs', 'aria-label': 'Recipe collections / 食谱分类' },
      ...([
        ['home', 'Home', '家常菜'],
        ['bakery', 'Bakery', '甜品'],
        ['custom', 'Mine', '我的作品'],
      ] as const).map(([tab, en, zh]) => candyBtn(label(en, zh), recipesSubTab === tab ? 'pink' : 'cream', () => {
        recipesSubTab = tab;
        recipeReplacement = null;
        render();
      }, {
        'aria-pressed': String(recipesSubTab === tab),
        'data-sp-recipes-tab': tab,
      })),
    );

    if (recipesSubTab === 'home') {
      const pinned = dishes.find(({ item }) => item.key === phys.selectedRecipeKey);
      const filtered = filterRecipes(dishes, recipesFilter);
      return article('recipes', `home:${recipesFilter}`,
        tabs,
        pinned ? h('button', {
          type: 'button', class: 'recipe-book-pin', onclick: () => showRecipe(pinned.item.key),
          'data-recipe-pinned-card': pinned.item.key,
        },
        h('span', { class: 'recipe-book-pin-art' }, dishArt(pinned.item.id)),
        h('span', { class: 'recipe-book-pin-text' },
          h('small', null, label('Today’s recipe', '今日菜谱')),
          h('strong', null, label(pinned.item.en, pinned.item.zh)),
          h('span', { class: `recipe-book-state${pinned.list.readyToCook ? ' is-ready' : ''}` }, readyText(pinned.list)),
        )) : null,
        recipeFilters(label, recipesFilter, filter => { recipesFilter = filter; render(); }),
        recipeCards({
          choices: filtered, label, pick: showRecipe, showAll: () => { recipesFilter = 'all'; render(); },
          mastery: key => mastery(countOf(key)),
        }),
      );
    }

    if (recipesSubTab === 'bakery') {
      return article('recipes', 'bakery', tabs,
        h('p', { class: 'recipe-book-note' }, label('Make these at the Magic Bakery.', '到魔法面包房制作这些甜品。')),
        h('div', { class: 'recipe-book-grid' }, ...game.content.raw.recipes.recipes.map((item) => h('button', {
          type: 'button', class: 'recipe-book-card', 'data-recipe-category': 'bakery',
          'data-recipe-bakery': item.id, onclick: () => showRecipe(`bakery:${item.id}`),
        },
        h('span', { class: 'recipe-book-card-art' }, svgNode(renderFoodSVG(item, [], 72))),
        h('strong', null, label(item.en, item.name)),
        h('span', { class: 'recipe-book-state is-ready' }, s.inventory.recipes.includes(item.id)
          ? label('Learned', '已学会') : label('Try it', '等你试做')),
        ))),
      );
    }

    return article('recipes', 'mine', tabs,
      works.length ? h('section', { class: 'recipe-book-section' },
        h('h3', null, label('Home dishes', '家常料理')),
        h('div', { class: 'recipe-book-grid' }, ...works.map((work) => {
          const item = HOME_DISHES.find((entry) => entry.key === work.recipeKey);
          return item ? h('button', {
            type: 'button', class: 'recipe-book-card', onclick: () => showRecipe(`work:${work.workId}`),
            'data-recipe-work': work.workId, 'data-recipe-category': kitchenCategory(item.id),
          },
          h('span', { class: 'recipe-book-card-art' }, svgNode(renderDishSVG(item.id, work.look))),
          h('strong', null, s.inventory.kitchenWorkPrefs?.[work.workId]?.name || label(item.en, item.zh)),
          ) : null;
        })),
      ) : null,
      s.inventory.customRecipes.length ? h('div', { class: 'recipe-book-grid' },
        ...s.inventory.customRecipes.map((item) => {
          const def = game.content.recipes.get(item.recipe);
          return def ? h('div', { class: 'recipe-book-card', 'data-recipe-category': 'bakery' },
            h('span', { class: 'recipe-book-card-art' }, svgNode(renderFoodSVG(def, item.toppings, 72))),
            h('strong', null, item.name),
            candyBtn(label('Remove', '删除'), 'cream', () => void game.do({ type: 'deleteCustomRecipe', id: item.id }), {
              'aria-label': `Remove recipe ${item.name} / 删除作品 ${item.name}`,
            }),
          ) : null;
        }))
        : works.length ? null : h('p', { class: 'recipe-book-note' }, label('Your saved dishes will appear here.', '收藏的料理会出现在这里。')),
    );
  };
  const renderPlaceholderApp = (appId: 'browser' | 'kidsTv'): HTMLElement => {
    const info =
      appId === 'kidsTv'
        ? {
            icon: '📺',
            en: 'Kids TV is coming soon!',
            zh: '儿童频道正在筹备中：先占个位置，以后这里会放适合小朋友看的内容。',
          }
        : {
            icon: '🌐',
            en: 'Browser is not available yet.',
            zh: '星光浏览器暂未开放（为保护小朋友安全，不打开外部网页）。',
          };
    return h(
      'div',
      { class: 'sp-app-body sp-placeholder-view', 'data-sp-screen': appId, 'data-sp-placeholder': 'true' },
      h('div', { class: 'sp-ph-ico' }, info.icon),
      h('p', null, label(info.en, info.zh)),
    );
  };

  /**
   * 顶部导航栏（App 级别，只在 App 里出现）：左边返回上一级；中间是标题，会话里是居民本人（点开看联系人信息）；右边是当前 App 的操作图标。
   * 底部的后退 / 桌面是手机系统级别，任何界面都在（见 renderSystemNav）。
   */
  const renderTopBar = (): HTMLElement | null => {
    if (currentApp === 'home') return null;
    let title: HTMLElement;
    let action: HTMLElement | null = null;
    if (dialingContact) {
      title = h('div', { class: 'sp-topbar-title' }, label('Calling…', '正在拨号'));
    } else if (currentApp === 'messages' && activeThreadSender) {
      const c = contactOf(activeThreadSender);
      title = h(
        'button',
        {
          type: 'button',
          class: 'sp-topbar-title is-person',
          'data-sp-thread-contact': c.npcId,
          'aria-label': `${c.nameEn} ${c.nameZh}`,
          onclick: () => {
            game.audio.click();
            navigate({ app: 'contacts', sender: null, contact: c.npcId });
          },
        },
        npcAvatar(game, c.npcId, 34, true),
        h('span', { class: 'sp-topbar-name' }, label(c.nameEn, c.nameZh)),
      );
    } else if (currentApp === 'contacts' && selectedContactId) {
      const c = contacts.find((x) => x.npcId === selectedContactId) ?? contacts[0];
      title = h('div', { class: 'sp-topbar-title' }, label(c.nameEn, c.nameZh));
    } else {
      const app = PHONE_APPS.find((a) => a.id === currentApp);
      title = h(
        'div',
        { class: 'sp-topbar-title' },
        h('span', { class: 'sp-topbar-icon', 'aria-hidden': 'true' }, app?.icon ?? ''),
        label(app?.en ?? '', app?.zh ?? ''),
      );
    }
    if (currentApp === 'weather') {
      action = candyBtn(svgNode(renderPhoneGlyphSVG('refresh')), 'cream', () => void loadWeather(), {
        class: 'btn-sm sp-topbar-action',
        'data-sp-refresh': 'true',
        'aria-label': 'Refresh 刷新',
        disabled: weatherLoading,
      });
    } else if (currentApp === 'messages' && !activeThreadSender) {
      action = candyBtn(svgNode(renderPhoneGlyphSVG('refresh')), 'cream', () => void loadInbox(), {
        class: 'btn-sm sp-topbar-action',
        'data-sp-refresh': 'true',
        'aria-label': 'Refresh 刷新短信',
        disabled: smsLoading,
      });
    }
    return h(
      'div',
      { class: 'sp-topbar', role: 'navigation', 'aria-label': 'Phone navigation 手机导航' },
      candyBtn(svgNode(renderPhoneGlyphSVG('back')), 'cream', goBack, {
        class: 'btn-sm sp-topbar-back',
        'data-sp-app-back': 'true',
        'aria-label': 'Back 返回',
      }),
      title,
      action ?? h('span', { class: 'sp-topbar-spacer', 'aria-hidden': 'true' }),
    );
  };

  /** 底部系统导航（手机系统级别）：后退 / 桌面，任何界面都在；桌面上按后退就是收起手机 */
  const renderSystemNav = (): HTMLElement =>
    h(
      'div',
      { class: 'sp-bottom-nav', role: 'group', 'aria-label': 'Phone system navigation 手机系统导航' },
      candyBtn([svgNode(renderPhoneGlyphSVG('back')), label('Back', '返回')], 'cream', goBack, {
        class: 'btn-sm',
        'data-sp-back': 'true',
        'aria-label': 'Back 返回',
      }),
      candyBtn([svgNode(renderPhoneGlyphSVG('home')), label('Home', '桌面')], 'pink', goHome, {
        class: 'btn-sm',
        'data-sp-home': 'true',
        'aria-label': 'Home 桌面',
      }),
    );

  const render = () => {
    if (!game.hasProfile || !document.body.contains(root)) return;
    const previousBook = root.querySelector<HTMLElement>('[data-recipe-scroll]');
    const previousRecipeKey = previousBook?.dataset.recipeScroll;
    if (previousBook && previousRecipeKey) recipeScroll.set(previousRecipeKey, previousBook.scrollTop);
    const active = document.activeElement;
    const recipeControl = active instanceof HTMLElement && previousBook?.contains(active) ? active : null;
    // M3 `6.2 / T19：重绘前采集短信列表滚动锚点（防止已读/领币/重播/发送提示把滚动条拉回顶部）
    const prevList = root.querySelector<HTMLElement>('.sp-bubble-list');
    const currentThreadKey = currentApp === 'messages' && activeThreadSender ? activeThreadSender : '';
    let savedScroll: {
      scrollTop: number;
      wasNearBottom: boolean;
      anchorMsgId: string | null;
      anchorOffset: number;
    } | null = null;
    if (prevList && currentThreadKey && currentThreadKey === lastRenderedThreadKey) {
      const distFromBottom = prevList.scrollHeight - prevList.scrollTop - prevList.clientHeight;
      let anchorMsgId: string | null = null;
      let anchorOffset = 0;
      const bubbles = prevList.querySelectorAll<HTMLElement>('[data-sp-msg-id]');
      for (const b of bubbles) {
        if (b.offsetTop + b.offsetHeight >= prevList.scrollTop) {
          anchorMsgId = b.dataset.spMsgId ?? null;
          anchorOffset = b.offsetTop - prevList.scrollTop;
          break;
        }
      }
      savedScroll = {
        scrollTop: prevList.scrollTop,
        wasNearBottom: distFromBottom <= 28,
        anchorMsgId,
        anchorOffset,
      };
    }

    revokePhotoUrls();
    let bodyNode: HTMLElement;
    if (currentApp === 'home') bodyNode = renderHomeDesktop();
    else if (currentApp === 'messages') bodyNode = renderMessagesApp();
    else if (currentApp === 'contacts') bodyNode = renderContactsApp();
    else if (currentApp === 'wishes') bodyNode = renderWishesApp();
    else if (currentApp === 'weather') bodyNode = renderWeatherApp();
    else if (currentApp === 'stickers') bodyNode = renderStickersApp();
    else if (currentApp === 'photos') bodyNode = renderPhotosApp();
    else if (currentApp === 'recipes') bodyNode = renderRecipesApp();
    else if (currentApp === 'camera') {
      if (!cameraBooth) {
        cameraBooth = createPhoneCameraBooth(game, {
          onSaved: () => {
            if (game.play) void game.play.loadAlbum();
          },
          onOpenAlbum: () => navigate({ app: 'photos', photo: null }),
        });
      }
      bodyNode = cameraBooth.el;
    } else bodyNode = renderPlaceholderApp(currentApp);

    mount(root, renderWallpaper(), renderStatusBar(), renderTopBar(), bodyNode, renderSystemNav());
    const scrollKey = bodyNode.dataset.recipeScroll;
    if (scrollKey) {
      bodyNode.scrollTop = recipeScroll.get(scrollKey) ?? 0;
      if (bodyNode.dataset.spScreen === 'recipe-detail' && scrollKey !== previousRecipeKey) {
        bodyNode.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
      } else if (recipeControl && document.activeElement === document.body) {
        const changingFilter = recipeControl.matches('[data-recipe-filter],[data-sp-recipes-tab]');
        if (scrollKey === previousRecipeKey || changingFilter) {
          const name = (node: HTMLElement) => node.getAttribute('aria-label') || node.textContent?.trim();
          const previousName = name(recipeControl);
          if (previousName) {
            [...bodyNode.querySelectorAll<HTMLElement>('button:enabled,input:enabled')]
              .find((node) => name(node) === previousName)
              ?.focus({ preventScroll: true });
          }
        }
      }
    }

    // M3 `6.2 / T19：重绘后精确恢复短信滚动位置（仅首次打开会话时自动滚到底一次）
    const nextList = root.querySelector<HTMLElement>('.sp-bubble-list');
    const nextMsgCount = nextList ? nextList.querySelectorAll('[data-sp-msg-id]').length : 0;
    if (nextList && currentThreadKey) {
      if (threadScrollInitializedFor !== currentThreadKey && nextMsgCount > 0) {
        nextList.scrollTop = nextList.scrollHeight;
        threadScrollInitializedFor = currentThreadKey;
        pendingNewMsgJump = false;
      } else if (savedScroll) {
        const hasNewArrival = nextMsgCount > lastRenderedMsgCount && lastRenderedMsgCount > 0;
        if (savedScroll.wasNearBottom) {
          nextList.scrollTop = nextList.scrollHeight;
          pendingNewMsgJump = false;
        } else {
          let restored = false;
          if (savedScroll.anchorMsgId) {
            const escId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(savedScroll.anchorMsgId) : savedScroll.anchorMsgId;
            const anchorEl = nextList.querySelector<HTMLElement>(`[data-sp-msg-id="${escId}"]`);
            if (anchorEl) {
              nextList.scrollTop = Math.max(0, anchorEl.offsetTop - savedScroll.anchorOffset);
              restored = true;
            }
          }
          if (!restored) nextList.scrollTop = savedScroll.scrollTop;
          if (hasNewArrival && !pendingNewMsgJump) {
            pendingNewMsgJump = true;
            const pill = candyBtn(label('New message ↓', '新消息 ↓'), 'pink', () => {
              pendingNewMsgJump = false;
              nextList.scrollTo?.({ top: nextList.scrollHeight, behavior: motionOn() ? 'smooth' : 'auto' });
              pill.remove();
            }, { class: 'btn-sm sp-new-msg-pill', 'data-sp-new-msg-jump': 'true' });
            nextList.after(pill);
          }
        }
      }
    }
    lastRenderedThreadKey = currentThreadKey;
    lastRenderedMsgCount = nextMsgCount;

    // 输入框里有草稿时，重绘不能丢焦点（否则后台一同步就把正在打的字打断）
    if (composeFocused && currentThreadKey) {
      const input = root.querySelector<HTMLInputElement>('.sp-compose-input');
      if (input && !input.disabled && document.activeElement !== input) {
        input.focus({ preventScroll: true });
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
    }
  };

  const handle = openModal({
    title: 'Star Phone / 星光手机',
    titleContent: label('Star Phone', '星光手机'),
    closeContent: label('Put Away', '收起手机'),
    kind: 'activity',
    className: 'modal-star-phone',
    content: root,
    actions: [],
    onClose: () => {
      cancelDialTimer?.();
      cancelDialTimer = null;
      // 收起手机时还在回答的那一轮直接取消（上游不入会话），并停掉朗读
      streamAbort?.abort();
      stopTyping();
      speech.stop();
      disposeCameraBooth();
      revokePhotoUrls();
      offSub();
      offClock();
      phoneScope.dispose();
      dispatchOverlay(false);
      game.voice.stop();
    },
  });

  const offSub = game.subscribe(() => {
    if (document.body.contains(root)) render();
  });

  const offClock = worldClock.onClockChange(()=>{
    refreshPhoneTime();
    if (!smsLoading && (currentApp==='wishes' || currentApp==='messages' && !activeThreadSender)) void loadInbox();
  });
  phoneScope.every(5_000, refreshPhoneTime);
  render();
  if (currentApp === 'messages') void loadInbox();
  else if (currentApp === 'weather') void loadWeather();
  else if (isEconomyOnline(game)) void loadInbox();

  return handle;
}
