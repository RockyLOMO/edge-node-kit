/**
 * 家居生活馆：家具与房间主题预览、购买，以及「帮忙收银」的百以内加法练习。
 * 购买是原子操作：余额不够就整笔拒绝，不会出现扣了钱没拿到东西的情况。
 */
import type { Game } from '../../game';
import { homeCheckoutPractice, homeGoods, type HomeGood as Good } from '../../core/interaction/homeGoods';
import { makeId } from '../../core/rng';
import type { Scene } from '../../ui/shell';
import { h, mount } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn, closeModal, openModal, showSuccessToast, toast } from '../../ui/feedback';
import { SceneScope } from '../../ui/scope';
import { artNode } from '../../ui/rendering/art';
import { coinIcon, hintBubble, priceTag, sceneHint, tabBar } from '../../ui/kit';
import { openStarPhone } from '../../activities/phone/starPhone';
import { Cashier, type CashierCallbacks } from '../../activities/education/cashier';
import { renderRoomSVG } from '../../renderers/home/roomScene';
import { openCheckoutCounter } from '../../activities/supermarket/checkoutCounter';

type Cat = Good['kind'];

export function shopScene(game: Game): Scene {
  const c = () => game.content;
  let root: HTMLElement | null = null;
  let sceneScope = new SceneScope();
  let cat: Cat = 'furniture';
  const off = game.subscribe(() => draw());

  const stock = homeGoods(game.content);
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);

  const owned = (g: Good): boolean => {
    const s = game.s;
    if (g.kind === 'furniture') return s.inventory.furniture.some((f) => f.furnitureId === g.id);
    return s.inventory.ownedThemes.includes(g.id);
  };

  const art = (g: Good, size = 64): Element => {
    if (g.kind === 'furniture') return scaledArt(c(), g.assetId, size);
    return artNode(c(), g.assetId, { size });
  };

  const scaledArt = (content: Game['content'], assetId: string, box: number): HTMLElement => {
    const wrap = h('span', { class: 'furn-art-box', style: { width: `${box}px`, height: `${box}px` } });
    wrap.appendChild(artNode(content, assetId, {}));
    return wrap;
  };

  const tile = (g: Good): HTMLElement =>
    h(
      'button',
      {
        type: 'button',
        class: `shop-tile${owned(g) ? ' owned' : ''}`,
        'aria-label': `${g.en} · ${g.zh}，${owned(g) ? '已拥有' : `${g.unitPrice} 星光币`}`,
        onclick: () => preview(g),
      },
      h('span', { class: 'item-svg-thumb' }, art(g, 64)),
      bilingual(g.en, g.zh, game.s.settings.languageMode),
      owned(g) ? h('span', { class: 'owned-tag' }, '✓ 已拥有') : priceTag(g.unitPrice),
    );

  const previewBody = (g: Good): HTMLElement => {
    const big = h('div', { class: 'shop-preview' });
    if (g.kind === 'furniture') {
      big.appendChild(scaledArt(c(), g.assetId, 150));
    } else {
      big.innerHTML = renderRoomSVG(c(), { roomId: `preview:${g.id}`, characterId: 'preview', themeId: g.id, furniture: [], ambience: { time: 'day', weather: 'sunny' }, petSpot: { kind: 'floor', x: 0.5, y: 0.86 }, layouts: [] });
    }
    return h('div', { class: 'shop-preview-wrap' }, big, h('div', { class: 'unlock-name' }, bilingual(g.en, g.zh, game.s.settings.languageMode)));
  };

  const preview = (g: Good): void => {
    game.audio.click();
    game.speakPrompt(g.en);
    const title = g.kind === 'furniture' ? '家具预览' : '房间主题预览';
    let offSub: (() => void) | undefined;
    const handle = openModal({
      title, titleContent: bilingual('Preview', title, game.s.settings.languageMode),
      closeContent: bilingual('Close', '关闭', game.s.settings.languageMode), kind: 'catalog',
      className: 'modal-unlock',
      content: h('div', { class: 'unlock-body' }, previewBody(g), h('div', { class: 'unlock-price' }, owned(g) ? '你已经拥有它啦。' : `售价 ${g.unitPrice} 星光币（你有 ${game.s.inventory.coins}）`)),
      actions: [],
      onClose: () => { offSub?.(); game.voice.stop(); },
    });
    paintActions(handle, g);
    offSub = game.subscribe(() => {
      if (document.body.contains(handle.el)) paintActions(handle, g);
    });
  };

  const paintActions = (handle: ReturnType<typeof openModal>, g: Good): void => {
    const s = game.s;
    if (owned(g)) {
      const bakeryFurniture = g.kind === 'furniture' && !g.rooms.includes('home');
      handle.setActions([
        {
          label: g.kind === 'furniture' ? (bakeryFurniture ? '🍩 去魔法屋摆出来' : '🛋️ 回家摆出来') : '🏠 应用到我的小屋',
          variant: 'pink',
          onClick: () => {
            if (g.kind === 'theme') void game.do({ type: 'setRoomTheme', room: 'home', themeId: g.id });
            else toast(bakeryFurniture ? '回到甜甜圈魔法屋摆放。' : '回家后打开房间布置来摆放。', 'info');
          },
        },
        { label: '继续逛逛', variant: 'cream' },
      ]);
      return;
    }
    const afford = s.inventory.coins >= g.unitPrice;
    handle.setActions([
      {
        label: afford ? `买下（${g.unitPrice} 星光币）` : `还差 ${g.unitPrice - s.inventory.coins} 个星光币`,
        variant: 'gold',
        keepOpen: true,
        onClick: () => {
          if (!afford) {
            toast('星光币还不够。去接一个心愿或做一份甜品就能赚到啦～', 'gentle');
            return;
          }
          closeModal(handle);
          openCheckoutCounter(game, {
            mode: 'customer', scene: 'shop', orderId: makeId('home-goods'), receiptOnly: true,
            shopNameEn: 'Home & Living', shopNameZh: '家居生活馆', bossNameEn: 'Cashier', bossNameZh: '收银员',
            items: [{ kind: g.kind, id: g.id, en: g.en, zh: g.zh, price: g.unitPrice, qty: 1 }],
            onComplete: () => toast(bilingual('Delivered!', `${g.zh}已送达，可以布置啦！`, game.s.settings.languageMode), 'info'),
          });
        },
      },
      afford
        ? { label: '继续逛逛', variant: 'cream' }
        : { label: '📱 打开手机看心愿', variant: 'pink', onClick: () => { sceneScope.after(150, () => openStarPhone(game, { initialTab: 'messages' })); } },
    ]);
  };

  /** 帮店里的居民算账：两件商品合计（百以内加法），奖励只发一次 */
  const helpCashier = (): void => {
    const generation = game.sessionGeneration;
    const round = game.s.progress.metrics.shopHelp ?? 0;
    const task = homeCheckoutPractice(stock, game.s.profile.characterId, round, game.s.learning.levels['math.add100'] ?? 0);
    if (!task) {
      toast(label('Time for a break!', '暂时没有合适的订单，休息一下吧。'), 'info');
      return;
    }
    const host = h('div');
    let cashierView: Cashier | null = null;
    const handle = openModal({
      title: 'Help at checkout · 帮忙收银', titleContent: label('Help at checkout', '帮忙收银'),
      kind: 'activity', className: 'modal-wide', content: host, actions: [],
      onClose: () => {
        cashierView?.dispose();
        cashierView = null;
        game.voice.stop();
      },
    });
    const active = () => root?.isConnected && handle.el.isConnected && generation === game.sessionGeneration;
    let pending = false;
    const submit: CashierCallbacks['onDone'] = async (outcome, answer) => {
      if (pending || !active()) return;
      if ((game.s.progress.metrics.shopHelp ?? 0) !== round) {
        handle.close();
        toast(label('Ready for a new order!', '这一单已结束，可以接下一单啦。'), 'info');
        return;
      }
      pending = true;
      handle.setActions([]);
      mount(host, h('p', { role: 'status' }, label('Checking your total…', '正在核对总价…')));
      const ok = await game.do({ type: 'shopHelp', round, answer, outcome });
      pending = false;
      if (!active()) return;
      if (ok) {
        handle.close();
        showSuccessToast(label('Thanks for helping!', '收银完成，零花钱已到账。'));
        return;
      }
      mount(host, h('p', { role: 'status' }, label('We could not confirm your total yet.', '暂时没收到确认，保留这次的答案再试试吧。')));
      handle.setActions([
        { label: label('Retry', '重试'), variant: 'pink', keepOpen: true, onClick: () => submit(outcome, answer) },
        { label: label('Later', '稍后再来') },
      ]);
    };
    cashierView = new Cashier(game, task, {
      onDone: submit, onSkip: handle.close, skipLabel: label('Skip', '不算了'), confirmLabel: label('Confirm', '算好了！'),
    });
    cashierView.mount(host);
  };

  const draw = (): void => {
    if (!root) return;
    const cats: Array<{ id: Cat; label: HTMLElement }> = [
      { id: 'furniture', label: label('Furniture', '家具') },
      { id: 'theme', label: label('Room Themes', '房间主题') },
    ];
    mount(
      root,
      h(
        'div',
        { class: 'shop' },
        h('div', { class: 'shop-awning', 'aria-hidden': 'true' }),
        h(
          'div',
          { class: 'sub-header-row' },
          tabBar<Cat>(
            cats,
            cat,
            (id) => {
              cat = id;
              draw();
            },
            game,
          ),
          sceneHint(game, 'shop') ? hintBubble(game, sceneHint(game, 'shop')) : null,
        ),
        h(
          'div',
          { class: 'shop-head glass-card' },
          h('div', null, h('b', { class: 'shop-coins' }, coinIcon(20), ` 我有 ${game.s.inventory.coins} 个星光币`), h('div', { class: 'muted small' }, '买过的东西永远是你的。星光币不够时，去接一个心愿或做一份甜品就能赚到。')),
          candyBtn(label('Help at checkout', '帮忙收银（百以内加法）'), 'purple', helpCashier),
        ),
        h('div', { class: 'items-grid shop-grid' }, ...stock[cat].map(tile)),
      ),
    );
  };

  return {
    mount(view) {
      sceneScope.dispose();
      sceneScope = new SceneScope();
      root = view;
      draw();
    },
    unmount() {
      sceneScope.dispose();
      off();
      root = null;
    },
  };
}
