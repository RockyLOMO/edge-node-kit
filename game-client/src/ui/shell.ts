/**
 * 应用外壳：全游戏统一 SceneHUD、角色随身物品快捷栏（ActorCarryBar）、唯一家长中心齿轮、家长验证、休息提醒。
 *
 * Doc 37 §11 & §12.2 硬约定：
 * - 所有正常玩法场景共用同一 SceneHUD；
 * - 顶部右上方为角色随身装备快捷栏（钱包仅显示图标、点击展开随身钱包浮层，星光手机带未读角标与来信抖动）；
 * - 未拥有或未实现的装备（如未来背包）不展示空槽位；
 * - 去掉常驻星星数值、去掉顶部独立心愿板入口（心愿板唯一入口在星光手机内）；
 * - 齿轮 ⚙️ 是全场景唯一家长中心入口（长按 3 秒 + 家长验证），不得出现两个齿轮或重复旧锁入口；
 * - 保留声音开关与魔法相册/贴纸图鉴等儿童可触达功能。
 */
import type { Game } from '../game';
import type { SceneId } from '../core/types';
import { resolveCarrySlots } from '../core/inventory/carrySlots';
import { WALLET_TIERS, sumCash, type WalletTierId } from '../core/economy/currency';
import { deriveCarriedItemCounts, getEquippedBags, normalizePhysicalInventory } from '../core/inventory/inventory';
import { h, longPress, mount, svgNode, type Child } from './dom';
import { bilingual } from './education/bilingual';
import { bumpCoinHud, coinsLanding, openModal, toast, type ModalHandle } from './feedback';
import { npcAvatar, sceneName } from './kit';
import { openWalletSidePanel } from '../activities/economy/walletPanel';
import { openMyBagsPanel } from '../activities/inventory/bagsPanel';
import { isStarPhoneRinging, openStarPhone, renderStarPhoneIconSVG } from '../activities/phone/starPhone';
import { renderHudBagsIconSVG } from '../renderers/inventory/bagArt';
import { renderWalletIconSVG } from '../renderers/economy/currency';
import { renderCharacterSVG } from '../renderers/actor/character';
import { renderFurnitureSVG } from '../renderers/home/furniture';
import { renderIconSVG } from '../renderers/icons';
import { bindDesignViewportVars, fullscreenController } from './interaction/designViewport';
import { phoneNotificationStore } from './phone/phoneNotificationStore';
import { hasActiveMapOverview, openMapOverviewModal } from './scene/navigation/mapOverview';
import { renderSceneStatusSlot } from './scene/sceneStatusSlot';
import { mountGameFps } from './scene/platform/gameFps';
import { mountStaminaBar, setMovementSpeaker } from './scene/movement/movementFeedback';
import { SceneScope } from './scope';

export interface Scene {
  mount(root: HTMLElement): void;
  unmount(): void;
}

export type ShellScene = SceneId | 'parent' | 'english';
const TITLE_EN: Partial<Record<ShellScene, string>> = {
  town: 'Starry Town',
  home: 'My Secret House',
  bakery: 'Magic Bakery',
  garden: 'Magic Garden',
  shop: 'Home & Living',
  album: 'My Album',
  english: 'English Room',
  supermarket: 'Star Supermarket',
  hair_salon: 'Starlight Beauty Salon',
  boutique: 'Starry Fashion House',
  bank: 'Starlight Bank',
  bus_company: 'Starlight Bus Company',
};

/** 顶部栏的图标按钮：手机上只显示图标（48px 热区），宽屏上带文字 */
function hudButton(icon: string, label: string, text: Child, onClick: () => void): HTMLButtonElement {
  return h(
    'button',
    { type: 'button', class: 'icon-pill-btn hud-btn', title: label, 'aria-label': label, onclick: onClick },
    svgNode(renderIconSVG(icon, 24), { class: 'hud-ico', 'aria-hidden': 'true' }),
    text ? h('span', { class: 'hud-btn-text' }, text) : null,
  ) as HTMLButtonElement;
}

const soundLabel = (on: boolean): string => (on ? '声音：开（点一下关掉）' : '声音：关（点一下打开）');

let lastPaintedCoins: number | null = null;
let hudExitInterceptor: (() => boolean | void) | null = null;

/** 供沉浸场景（如星光超市单向动线）注册顶部回镇拦截器，禁止绕过门禁直接瞬移回小镇 */
export function registerHudExitInterceptor(handler: () => boolean | void): () => void {
  hudExitInterceptor = handler;
  return () => {
    if (hudExitInterceptor === handler) hudExitInterceptor = null;
  };
}

/** 供星光手机前台轮询/消息收件箱同步更新统一未读状态库（同步驱动 HUD 与小屋实体电话） */
export function setHudPhoneUnreadCount(count: number, characterId?: string, latestSeq = 0): void {
  const charId = characterId ?? phoneNotificationStore.current.characterId ?? 'active';
  phoneNotificationStore.updateInbox(charId, count, latestSeq);
}

function renderMapIconSVG(size = 24): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
    <path d="M5 10 L14 7 L22 11 L31 8 L31 26 L22 29 L14 25 L5 28 Z" fill="#DBEAFE" stroke="#1D4ED8" stroke-width="2" stroke-linejoin="round"/>
    <line x1="14" y1="7" x2="14" y2="25" stroke="#3B82F6" stroke-width="1.6"/>
    <line x1="22" y1="11" x2="22" y2="29" stroke="#3B82F6" stroke-width="1.6"/>
    <circle cx="18" cy="18" r="3.4" fill="#EC4899" stroke="#FFFFFF" stroke-width="1.4"/>
  </svg>`;
}

/** 顶部栏里会随存档变化的图标和状态：每次保存后同步一次（按钮本身不重建，长按计时不受影响） */
function paintHud(game: Game, hud: HTMLElement): void {
  if (!game.hasProfile) return;
  const s = game.s;

  // 随身钱包图标（档位变化时同步配色；金额变化时轻弹钱包图标，不在 HUD 上常驻显示数字）
  const walletBtn = hud.querySelector<HTMLButtonElement>('[data-open-wallet="true"]');
  if (walletBtn) {
    const tier: WalletTierId = s.inventory.walletTier && s.inventory.walletTier in WALLET_TIERS ? s.inventory.walletTier : 'starter';
    const balance = s.inventory.cashWallet ? sumCash(s.inventory.cashWallet) : s.inventory.coins;
    walletBtn.setAttribute('aria-label', `My Wallet 随身钱包：${balance} 星光币`);
    if (walletBtn.dataset.walletTier !== tier) {
      walletBtn.dataset.walletTier = tier;
      walletBtn.querySelector('.hud-ico')?.replaceWith(svgNode(renderWalletIconSVG(tier, 24), { class: 'hud-ico', 'aria-hidden': 'true' }));
    }
    if (lastPaintedCoins !== null && lastPaintedCoins !== balance && !coinsLanding()) {
      bumpCoinHud();
    }
    lastPaintedCoins = balance;
  }

  // 随身背包图标（始终可见，同步展示装备包数与随身携带物品角标，绝不显示家庭冰箱总数）
  const bagsBtn = hud.querySelector<HTMLButtonElement>('[data-open-bags="true"]');
  if (bagsBtn) {
    const phys = normalizePhysicalInventory(s.inventory.physical, s.profile.characterId, s.inventory.pantry, s.inventory.treats, s.inventory.ownedItems);
    const equippedCount = getEquippedBags(phys).length;
    const carriedCount = Object.values(deriveCarriedItemCounts(phys)).reduce((a, b) => a + b, 0);
    bagsBtn.dataset.equippedBags = String(equippedCount);
    bagsBtn.setAttribute('aria-label', `My Bags 随身背包：${equippedCount} 个包，随身 ${carriedCount} 件`);
    bagsBtn.querySelector('.hud-ico')?.replaceWith(svgNode(renderHudBagsIconSVG(equippedCount, 24), { class: 'hud-ico', 'aria-hidden': 'true' }));
    const badge = bagsBtn.querySelector<HTMLElement>('[data-bags-count-badge]');
    if (badge) {
      badge.textContent = carriedCount > 99 ? '99+' : String(carriedCount);
      badge.hidden = carriedCount <= 0;
    }
  }

  const sound = hud.querySelector<HTMLButtonElement>('[data-hud="sound"]');
  if (sound) {
    const on = s.settings.sound;
    const label = soundLabel(on);
    if (sound.getAttribute('aria-label') !== label) {
      sound.setAttribute('aria-label', label);
      sound.title = label;
      sound.querySelector('.hud-ico')?.replaceWith(svgNode(renderIconSVG(on ? 'sound' : 'mute', 24), { class: 'hud-ico', 'aria-hidden': 'true' }));
    }
  }

  const phone = hud.querySelector<HTMLButtonElement>('[data-open-phone="true"]');
  if (phone) {
    const welcomeUnread = isStarPhoneRinging(game);
    phoneNotificationStore.setWelcomeUnread(s.profile.characterId, welcomeUnread);
    const displayCount = phoneNotificationStore.effectiveUnreadCount();
    const ringing = displayCount > 0;
    phone.classList.toggle('is-ringing', ringing);
    const badge = phone.querySelector<HTMLElement>('[data-phone-unread-badge]');
    if (badge) {
      badge.textContent = displayCount > 9 ? '9+' : String(displayCount);
      badge.hidden = displayCount <= 0;
    }
  }

  const fsBtn = hud.querySelector<HTMLButtonElement>('[data-hud="fullscreen"]');
  if (fsBtn) {
    const active = fullscreenController.isActive();
    fsBtn.dataset.fullscreenActive = active ? 'true' : 'false';
    fsBtn.setAttribute('aria-label', active ? 'Exit Fullscreen 退出全屏' : 'Fullscreen 全屏');
    fsBtn.textContent = active ? '🗗' : '⛶';
  }
}

/** 角色随身物品快捷栏（Doc 38 V5 固定顺序：Wallet → Phone → Bags → Map） */
function renderActorCarryBar(game: Game, sceneId: ShellScene): HTMLElement {
  const slots = resolveCarrySlots(game.s);
  const children: HTMLElement[] = [];

  for (const slot of slots) {
    if (slot.id === 'wallet') {
      const tier = slot.walletTier ?? 'starter';
      const balance = game.s.inventory.cashWallet ? sumCash(game.s.inventory.cashWallet) : game.s.inventory.coins;
      children.push(
        h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn hud-btn hud-wallet-btn',
            'data-open-wallet': 'true',
            'data-hud': 'wallet',
            'data-wallet-tier': tier,
            title: `${slot.en} ${slot.zh}`,
            'aria-label': `My Wallet 随身钱包：${balance} 星光币`,
            onclick: () => {
              game.audio.coin();
              openWalletSidePanel(game);
            },
          },
          svgNode(renderWalletIconSVG(tier, 24), { class: 'hud-ico', 'aria-hidden': 'true' }),
        ) as HTMLButtonElement,
      );
    } else if (slot.id === 'phone') {
      children.push(renderStarPhoneButton(game));
    } else if (slot.id === 'backpack') {
      const equippedCount = slot.equippedBagCount ?? 0;
      const carriedCount = slot.carriedItemCount ?? 0;
      children.push(
        h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn hud-btn hud-bags-btn',
            'data-open-bags': 'true',
            'data-hud': 'bags',
            'data-equipped-bags': String(equippedCount),
            title: 'My Bags 随身物品与背包',
            'aria-label': `My Bags 随身背包：${equippedCount} 个包，随身 ${carriedCount} 件`,
            onclick: () => {
              game.audio.click();
              openMyBagsPanel(game, sceneId);
            },
          },
          svgNode(renderHudBagsIconSVG(equippedCount, 24), { class: 'hud-ico', 'aria-hidden': 'true' }),
          h(
            'span',
            {
              class: 'hud-bags-badge',
              'data-bags-count-badge': 'true',
              hidden: carriedCount <= 0,
            },
            carriedCount > 99 ? '99+' : String(carriedCount),
          ),
        ) as HTMLButtonElement,
      );
    }
  }

  // Map 按钮紧邻 Bags 右边（§3.3 / §18.1），物理地图上打开全局只读地图总览
  const isPhysicalMap =
    sceneId === 'home' || sceneId === 'town' || sceneId === 'supermarket' || sceneId === 'bank' || sceneId === 'bus_company';
  if (isPhysicalMap) {
    children.push(
      h(
        'button',
        {
          type: 'button',
          class: 'icon-pill-btn hud-btn hud-map-btn',
          'data-open-map': 'true',
          'data-hud': 'map',
          title: 'Map 地图总览（只读）',
          'aria-label': 'Map 只读地图总览',
          onclick: () => {
            game.audio.click();
            if (hasActiveMapOverview()) {
              openMapOverviewModal(game);
            } else {
              toast('当前地图总览准备中 (Map overview loading...)', 'info', 1600);
            }
          },
        },
        svgNode(renderMapIconSVG(24), { class: 'hud-ico', 'aria-hidden': 'true' }),
      ) as HTMLButtonElement,
    );
  }

  return h('div', { class: 'hud-carry-bar', 'data-carry-bar': 'true' }, ...children);
}

export function renderHud(game: Game, sceneId: ShellScene, statusEl?: HTMLElement): HTMLElement {
  const s = game.s;
  const isImmersive =
    sceneId === 'home' || sceneId === 'supermarket' || sceneId === 'bank' || sceneId === 'town' || sceneId === 'bus_company' || sceneId === 'boutique';

  const soundOn = (): boolean => game.s.settings.sound;
  const sound = hudButton(soundOn() ? 'sound' : 'mute', soundLabel(soundOn()), '', () =>
    void game.do({ type: 'setSettings', patch: { sound: !soundOn() } }),
  );
  sound.setAttribute('data-hud', 'sound');

  // 全屏切换图标（§2.2：由用户激活触发，支持退出/降级提示）
  const fsBtn = h(
    'button',
    {
      type: 'button',
      class: 'icon-pill-btn hud-btn hud-fs-btn',
      'data-hud': 'fullscreen',
      'data-fullscreen-active': fullscreenController.isActive() ? 'true' : 'false',
      title: 'Fullscreen 全屏切换',
      'aria-label': fullscreenController.isActive() ? 'Exit Fullscreen 退出全屏' : 'Fullscreen 全屏',
      onclick: async () => {
        game.audio.click();
        const res = await fullscreenController.toggle();
        if (!res.ok && res.messageZh) toast(res.messageZh, 'info', 2600);
      },
    },
    fullscreenController.isActive() ? '🗗' : '⛶',
  ) as HTMLButtonElement;

  // 唯一家长中心入口：齿轮 ⚙️ 长按 3 秒，外圈有进度环；短按温和提示，不出现第二个齿轮或旧锁图标
  let heldTriggered = false;
  const parentGear = h(
    'button',
    {
      type: 'button',
      class: 'icon-pill-btn hud-btn parent-btn hud-parent-gear',
      'data-hud': 'parent',
      'data-parent-gear': 'true',
      title: 'Parent Center 家长中心（按住 3 秒进入）',
      'aria-label': '家长中心（按住 3 秒）',
      onclick: () => {
        if (heldTriggered) {
          heldTriggered = false;
          return;
        }
        toast('按住齿轮 3 秒进入家长中心（Hold 3s for Parent Center）', 'info', 1800);
      },
    },
    h('span', { class: 'hud-gear-ico', 'aria-hidden': 'true' }, '⚙️'),
  ) as HTMLButtonElement;

  longPress(
    parentGear,
    3000,
    () => {
      heldTriggered = true;
      void game.go('parent');
    },
    (ratio) => parentGear.style.setProperty('--hold', String(ratio)),
  );

  // 49 号 §4：体力小条贴在左上角胶囊下方，不占 HUD 行内宽度
  const staminaBar = isImmersive ? mountStaminaBar(s.settings.languageMode) : null;

  const titleEn = TITLE_EN[sceneId];
  const titleNode = titleEn
    ? h(
        'button',
        {
          type: 'button',
          class: 'hud-title hud-title-btn',
          title: `${titleEn}（点一下朗读英文）`,
          'aria-label': `${titleEn} ${sceneName(game, sceneId)}`,
          onclick: () => {
            game.audio.click();
            game.speakAction(titleEn);
          },
        },
        sceneId === 'town' ? svgNode(renderIconSVG('house', 26), { class: 'hud-ico', 'aria-hidden': 'true' }) : null,
        bilingual(titleEn, sceneName(game, sceneId), s.settings.languageMode),
      )
    : h('span', { class: 'hud-title' }, sceneName(game, sceneId));

  return h(
    'header',
    { class: `top-hud${isImmersive ? ' is-home-hud is-immersive-hud' : ''}`, 'data-scene-hud': sceneId },
    h(
      'div',
      { class: 'hud-left' },
      sceneId === 'town'
        ? null
        : hudButton(
            'house',
            '回到小镇地图',
            isImmersive ? '' : bilingual('Town', '小镇', s.settings.languageMode),
            () => {
              if (hudExitInterceptor) {
                const handled = hudExitInterceptor();
                if (handled) return;
              }
              if (sceneId === 'parent') game.go(game.s.profile.lastScene);
              else game.goScene('town');
            },
          ),
      titleNode,
      fsBtn,
      staminaBar,
    ),
    statusEl ?? null,
    h(
      'div',
      { class: 'hud-right-group' },
      renderActorCarryBar(game, sceneId),
      h(
        'div',
        { class: 'hud-actions' },
        sound,
        parentGear,
      ),
    ),
  );
}

/** HUD 星光手机按钮（带未读短信角标与来信抖动，与小屋实体电话订阅同一 PhoneNotificationStore） */
export function renderStarPhoneButton(game: Game): HTMLElement {
  const welcomeUnread = isStarPhoneRinging(game);
  if (game.hasProfile) phoneNotificationStore.setWelcomeUnread(game.s.profile.characterId, welcomeUnread);
  const displayCount = phoneNotificationStore.effectiveUnreadCount();
  const ringing = displayCount > 0;
  return h(
    'button',
    {
      type: 'button',
      class: `icon-pill-btn hud-btn phone-button${ringing ? ' is-ringing' : ''}`,
      'data-open-phone': 'true',
      'data-hud': 'phone',
      title: 'Star Phone 星光手机（短信、心愿板、天气、贴纸、相册、食谱与联系人）',
      'aria-label': 'Star Phone 星光手机',
      onclick: () => {
        game.audio.sparkle();
        openStarPhone(game);
      },
    },
    svgNode(renderStarPhoneIconSVG(24, ringing), { class: 'hud-ico', 'aria-hidden': 'true' }),
    h(
      'span',
      {
        class: 'hud-phone-badge',
        'data-phone-unread-badge': 'true',
        hidden: displayCount <= 0,
      },
      displayCount > 9 ? '9+' : String(displayCount),
    ),
  );
}

/** 兼容导出：现在新手引导统一收归星光手机内镇长克莱尔短信线程 */
export function renderGuideButton(game: Game): HTMLElement {
  const guide = game.content.guide();
  const btn = h('button', {
    type: 'button',
    class: 'icon-pill-btn hud-btn guide-button',
    title: `${guide.name}：在星光手机查看短信引导`,
    'aria-label': '克莱尔镇长短信引导',
  });
  btn.appendChild(npcAvatar(game, guide.id, 26, true));
  btn.addEventListener('click', () => {
    game.audio.click();
    openStarPhone(game, { initialTab: 'messages' });
  });
  return btn;
}

// ───────────────────── 家长验证 ─────────────────────
/** 长按 3 秒之后的一道门：家长自设 PIN，或一道高年级乘法题。只是防孩子误触，不是安全认证。 */
export function requireParent(game: Game): Promise<boolean> {
  const pin = game.s.settings.parentPin;
  return pin ? pinGate(pin) : mathGate();
}

function keypad(onKey: (k: string) => void, extra: Array<[string, string]>): HTMLElement {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'];
  return h(
    'div',
    { class: 'keypad' },
    keys.map((k) =>
      k ? h('button', { type: 'button', class: 'key-btn', onclick: () => onKey(k) }, k) : h('span', { class: 'key-gap' }),
    ),
    extra.map(([label, value]) => h('button', { type: 'button', class: 'key-btn key-wide', onclick: () => onKey(value) }, label)),
  );
}

function mathGate(): Promise<boolean> {
  return new Promise((resolve) => {
    const a = 13 + Math.floor(Math.random() * 7);
    const b = 6 + Math.floor(Math.random() * 4);
    let input = '';
    const display = h('div', { class: 'gate-display', 'aria-live': 'polite' }, '?');
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      handle.close();
      resolve(ok);
    };
    const handle: ModalHandle = openModal({
      title: '家长验证',
      className: 'modal-gate',
      closable: true,
      content: h(
        'div',
        { class: 'gate-body' },
        h('p', { class: 'muted' }, '请家长算一算这道题（孩子一般还不会）：'),
        h('div', { class: 'gate-question' }, `${a} × ${b} = ?`),
        display,
        keypad(
          (k) => {
            if (k === 'clear') input = '';
            else if (k === 'ok') {
              if (Number(input) === a * b) finish(true);
              else {
                input = '';
                display.textContent = '再试一次';
                display.classList.add('shake');
                window.setTimeout(() => display.classList.remove('shake'), 500);
              }
            } else if (k === '⌫') input = input.slice(0, -1);
            else if (input.length < 4) input += k;
            if (k !== 'ok') display.textContent = input || '?';
          },
          [
            ['清空', 'clear'],
            ['确定', 'ok'],
          ],
        ),
      ),
      onClose: () => finish(false),
    });
  });
}

function pinGate(pin: string): Promise<boolean> {
  return new Promise((resolve) => {
    let input = '';
    let settled = false;
    const dots = h(
      'div',
      { class: 'pin-dots', 'aria-label': '请输入 4 位数字' },
      ...[0, 1, 2, 3].map(() => h('span', { class: 'pin-dot' })),
    );
    const paint = () => dots.querySelectorAll('.pin-dot').forEach((d, i) => d.classList.toggle('filled', i < input.length));
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      handle.close();
      resolve(ok);
    };
    const submit = () => {
      if (input.length < pin.length) return;
      if (input === pin) finish(true);
      else {
        input = '';
        paint();
        dots.classList.add('shake');
        window.setTimeout(() => dots.classList.remove('shake'), 500);
      }
    };
    const handle: ModalHandle = openModal({
      title: '家长验证',
      className: 'modal-gate',
      closable: true,
      content: h(
        'div',
        { class: 'gate-body' },
        h('p', { class: 'muted' }, '请输入家长 PIN'),
        dots,
        keypad(
          (k) => {
            if (k === 'clear') input = '';
            else if (k === 'forgot') {
              settled = true;
              handle.close();
              void mathGate().then(resolve);
              return;
            } else if (k === '⌫') input = input.slice(0, -1);
            else if (input.length < pin.length) input += k;
            paint();
            if (input.length === pin.length) window.setTimeout(submit, 120);
          },
          [['用乘法题进入', 'forgot']],
        ),
      ),
      onClose: () => finish(false),
    });
  });
}

// ───────────────────── 休息提醒 ─────────────────────
export class RestTimer {
  private activeMs = 0;
  private lastTick = 0;
  private timer: number | null = null;
  private fired = false;

  constructor(private game: Game) {}

  start(): void {
    this.stop();
    this.activeMs = 0;
    this.fired = false;
    this.lastTick = performance.now();
    this.timer = window.setInterval(() => this.tick(), 10000);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  ensure(): void {
    if (this.timer === null) this.start();
  }

  stop(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  reset(): void {
    this.activeMs = 0;
    this.fired = false;
    this.lastTick = performance.now();
  }

  private onVisibility = (): void => {
    this.lastTick = performance.now();
  };

  private tick(): void {
    if (document.visibilityState !== 'visible' || !this.game.hasProfile) {
      this.lastTick = performance.now();
      return;
    }
    const now = performance.now();
    this.activeMs += now - this.lastTick;
    this.lastTick = now;
    const limit = this.game.s.settings.restMinutes;
    if (!this.fired && limit > 0 && this.activeMs >= limit * 60000) {
      this.fired = true;
      this.show();
    }
  }

  private show(): void {
    const game = this.game;
    game.audio.yawn();
    game.voice.stop();
    const s = game.s;
    const look = { appearance: s.profile.appearance, outfit: s.profile.outfit };
    const scene = h('div', { class: 'goodnight-art' });
    scene.innerHTML = `${renderFurnitureSVG(game.content.furniture.get('bed')!, { accent: game.content.roomThemes.get(s.profile.themeId)?.accent }).replace('<svg ', '<svg class="goodnight-bed" ')}${renderCharacterSVG(look, game.content, { expression: 'sleepy', pose: 'sit', still: true, shadow: false }).replace('<svg ', '<svg class="goodnight-kid" ')}`;
    const handle = openModal({
      title: '晚安模式',
      className: 'modal-goodnight',
      closable: false,
      content: h(
        'div',
        { class: 'goodnight-body' },
        scene,
        h('p', { class: 'goodnight-text' }, `${s.profile.nickname}打了个小哈欠，想去睡觉觉啦。`),
        h('p', { class: 'muted' }, '我们已经休息一下，让眼睛看看远处吧。进度都保存好了，下次回来接着玩～'),
      ),
      actions: [
        {
          label: '🌙 我去休息啦',
          variant: 'purple',
          onClick: () => {
            toast('晚安，做个好梦～ 🌙', 'info');
            game.go('/');
          },
        },
        {
          label: '休息好了，家长带我继续',
          variant: 'cream',
          onClick: () => {
            void requireParent(game).then((ok) => {
              if (ok) this.reset();
              else this.show();
            });
          },
        },
      ],
    });
    void handle;
  }
}

/** 挂载一个场景：统一 SceneHUD + SceneStatusSlot + DesignViewport + 场景内容。返回的函数用来在换场景时取消订阅 */
export function mountScene(
  root: HTMLElement,
  game: Game,
  sceneId: ShellScene,
  scene: Scene,
  opts?: { preserveVoice?: boolean },
): () => void {
  root.dataset.gameScene = sceneId;
  lastPaintedCoins = game.hasProfile
    ? game.s.inventory.cashWallet
      ? sumCash(game.s.inventory.cashWallet)
      : game.s.inventory.coins
    : null;
  if (game.hasProfile) {
    phoneNotificationStore.setActiveCharacter(game.s.profile.characterId, isStarPhoneRinging(game));
  }
  const hudScope = new SceneScope();
  bindDesignViewportVars(hudScope);
  mountGameFps(hudScope, game, sceneId);
  const statusSlot = renderSceneStatusSlot(() => (game.hasProfile ? game.s.settings.languageMode : 'en-zh'));
  const main = h('main', { class: 'scene' });
  const view = h('div', { class: 'view game-stage' });
  const hud = renderHud(game, sceneId, statusSlot.el);
  // 49 号 §4：走 / 跑 / 蹦跳、体力见底的英语走操作语音（受「操作语音」开关控制）
  setMovementSpeaker((text) => game.speakAction(text));
  mount(root, hud, main);
  main.appendChild(view);
  scene.mount(view);
  if (sceneId !== 'english' && sceneId !== 'parent' && TITLE_EN[sceneId] && !(opts?.preserveVoice && game.voice.isSpeaking())) {
    game.speakAction(TITLE_EN[sceneId]);
  }
  const offGame = game.subscribe(() => paintHud(game, hud));
  const offPhone = phoneNotificationStore.subscribe(() => paintHud(game, hud));
  const offFs = fullscreenController.subscribe(() => paintHud(game, hud));
  return () => {
    offGame();
    offPhone();
    offFs();
    statusSlot.dispose();
    hudScope.dispose();
  };
}
