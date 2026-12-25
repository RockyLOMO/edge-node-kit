import {
  advanceMakeup, beginMakeup, MAKEUP_PORTRAIT, MAKEUP_SLOTS, MAKEUP_TARGETS,
  makeupZones, ownedMakeupOutfit, type MakeupLook, type MakeupSlot, type MakeupStep, type MakeupTool, type MakeupZone,
} from '../../core/interaction/makeup';
import { toolGripPoint } from '../../core/interaction/handGeometry';
import { createContact, type WorkbenchInput } from '../../core/interaction/workbenchContact';
import { makeId, Rng } from '../../core/rng';
import { worldClock } from '../../core/scene/clock/worldClock';
import { formatMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import type { ItemDef, Look, Outfit } from '../../core/types';
import { isPlayerGrantable, isPurchasable } from '../../../../shared/actor/clothing';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { isHairClip } from '../../renderers/actor/headwearArt';
import { makeupArt, makeupDecor, makeupGuide, makeupProp, makeupToolIcon, makeupVanity } from '../../renderers/boutique/makeupArt';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { scopeIds, svgUid } from '../../renderers/uid';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgGroup, svgNode, withKeptFocus } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn, hasOpenModal, onModalChange } from '../../ui/feedback';
import { createFirstPersonHands } from '../../ui/interaction/firstPersonHands';
import { bindWorkbenchPointer } from '../../ui/interaction/workbenchPointer';
import { ORIENTATION_PAUSE_EVENT } from '../../ui/platform/orientationGuard';
import { createWorkbenchMotion, preloadWorkbenchMotion } from '../../ui/motion/workbenchMotion';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import { SceneScope } from '../../ui/scope';
import './makeupMirror.css';

const tools: [MakeupTool, string, string][] = [
  ['blush', 'Blush', '腮红刷'], ['lips', 'Lip gloss', '唇彩'], ['eyeshadow', 'Eye shadow', '眼影'],
  ['powder', 'Powder', '粉扑'], ['stars', 'Stars', '星星贴'], ['crown', 'Hair clips', '发夹'], ['wipe', 'Wipe', '卸妆棉'],
];
const names: Record<MakeupZone, [string, string]> = {
  left: ['Left cheek', '左脸颊'], right: ['Right cheek', '右脸颊'], eyeLeft: ['Left eyelid', '左眼睑'],
  eyeRight: ['Right eyelid', '右眼睑'], mouth: ['Lips', '嘴唇'], hair: ['Hair', '头发'],
  cap: ['Twist the cap', '旋开盖子'], sheet: ['Peel off a star', '揭开星星贴'],
};
const tips: Record<MakeupTool | 'sheet' | 'cap', [string, string]> = {
  blush: ['Brush or tap each cheek.', '在两颊轻轻刷过，或点按圈圈。'],
  lips: ['Swipe or tap the lips.', '沿唇线轻滑，或点一下嘴唇。'],
  eyeshadow: ['Brush or tap each eyelid.', '闭眼后轻刷，或点按两侧眼睑。'],
  powder: ['Tap once on each side.', '用粉扑在两边各拍一下。'],
  stars: ['Tap a cheek.', '点脸颊贴上星星。'],
  crown: ['Drag a clip or tap the circle.', '拖来发夹，或点一下发际的圆圈。'],
  wipe: ['Swipe or tap one area.', '一次滑过或点按一个部位。'],
  sheet: ['Slide up or tap a star.', '向上揭开，或点一下星星。'],
  cap: ['Turn or tap the cap.', '沿箭头旋开，或点盖子。'],
};
const actions: Record<MakeupTool, string> = {
  lips: 'beauty-actions-lips', eyeshadow: 'beauty-actions-shadow', blush: 'beauty-actions-blush',
  crown: 'beauty-actions-clip', wipe: 'beauty-actions-remove', stars: 'boutique-actions-stars', powder: 'boutique-actions-powder',
};
const copy: Record<string, [string, string]> = {
  blush: ['刷上腮红。', '给脸颊加一点腮红。'], lips: ['涂上唇彩。', '给嘴唇加点颜色。'],
  eyeshadow: ['刷上眼影。', '给眼睑加点颜色。'], crown: ['戴上发夹。', '再加个发夹吧。'],
  wipe: ['擦掉妆容。', '擦干净脸蛋吧。'], stars: ['往脸上贴颗星星。', '为照片加颗星星吧。'],
  powder: ['轻拍两边脸颊。', '用粉扑轻拍两边脸颊。'], dip: ['选个颜色蘸一蘸。', '给刷子选个颜色。'],
  peel: ['揭下一颗星星。', '从贴纸上揭下一颗星星。'], twist: ['旋开盖子。', '转动盖子打开唇彩。'],
};
const pageSize = 8;

export function openMakeupMirror(ctx: BoutiqueContext): void {
  const { game } = ctx;
  const scope = new SceneScope();
  const voice = new SceneVoiceQueue(game, scope);
  const random = new Rng(makeId('color'));
  const leave = ctx.closeup();
  const trial = ctx.preview();
  const { hairStyle, hairColor } = game.s.profile.outfit;
  const initial: Look = { ...trial, outfit: { ...trial.outfit, hairStyle, hairColor } };
  let applied = initial.outfit;
  const original: MakeupLook = { outfit: initial.outfit, powder: 0,
    stars: (ctx.stars.has('left') ? 1 : 0) | (ctx.stars.has('right') ? 2 : 0) };
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);
  const owned = (id: string, slot: MakeupSlot) => {
    const item = game.content.item(id);
    return !!item && item.slot === slot && (!!item.none || game.s.inventory.ownedItems.includes(id));
  };
  const palettes = new Map<MakeupTool, ItemDef[]>();
  const selected = new Map<MakeupTool, ItemDef>();
  for (const slot of MAKEUP_SLOTS) {
    const items = game.content.itemsInCategory(game.content.categoryOf(slot)).filter(item =>
      item.slot === slot && isPlayerGrantable(item)
      && (slot !== 'crown' || isHairClip(item.geometryId ?? item.id)));
    palettes.set(slot, items);
    const first = items.find(i => i.id === initial.outfit[slot]) ?? items[0];
    if (first) selected.set(slot, first);
  }
  let state = beginMakeup(original, 'blush', selected.get('blush'));
  const undo: MakeupStep[] = [];
  let findTarget: ItemDef | undefined;
  let guesses = 0;
  const seen = new Set<string>();
  let clock = 0, page = 0, comparing = false, saving = false, speechId = '', speechZh = '';
  let replayId = '';
  let lastPortrait = '', lastArt = '';
  let brush: ReturnType<typeof makeupArt> | undefined;
  let turnable: SVGGElement | null = null;
  let stroke: SVGPathElement | null = null;
  let strokeZone: MakeupZone | undefined;
  let restingAt = 0;
  const previous = document.activeElement;
  const root = h('section', { class: 'makeup-mirror', role: 'dialog', 'aria-label': 'Makeup mirror 美妆镜', 'aria-modal': 'true' });
  const world = svgNode(makeupVanity(), { class: 'makeup-world' });
  const portrait = world.querySelector<SVGGElement>('[data-makeup-portrait]')!;
  const decor = world.querySelector<SVGGElement>('[data-makeup-decor]')!;
  const foreground = svgNode('<svg viewBox="0 0 1180 820" aria-hidden="true"></svg>', { class: 'makeup-world' });
  const guides = svgGroup('', { 'data-makeup-guides': '' });
  const prop = svgGroup('', { 'data-makeup-prop': '' });
  foreground.append(prop, guides);
  const board = h('div', { class: 'makeup-board', 'data-makeup-zone': 'mirror' });
  const tray = h('div', { class: 'makeup-tools', role: 'group', 'aria-label': 'Tools 工具' });
  const palette = h('div', { class: 'makeup-palette', role: 'group', 'aria-label': 'Palette 调色盘' });
  const targets = h('div', { class: 'makeup-targets' });
  const status = h('div', { class: 'makeup-status', role: 'status', 'aria-live': 'polite' });
  const note = h('div', { class: 'makeup-note' });
  const close = ctx.scope.own(() => {
    scope.dispose();
    root.remove();
    game.voice.stop();
    leave();
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  });
  const back = candyBtn(label('Back', '返回'), 'cream', close, { 'data-makeup-action': 'back' });
  const revert = candyBtn(label('Undo', '撤销'), 'cream', () => {
    const step = undo.pop();
    if (!step) return;
    resetHand();
    state = step.tool === state.data.tool && step.item === state.data.item
      ? createContact(step) : beginMakeup(step.look, state.data.tool, state.data.item);
    update();
  }, { 'data-makeup-action': 'undo' });
  const compare = candyBtn(label('Before', '对比原样'), 'cream', () => {
    resetHand();
    comparing = !comparing;
    update();
  }, { 'data-makeup-action': 'compare' });
  const help = candyBtn(label('Help', '帮一下'), 'purple', () => input({ type: 'assist', at: clock }), { 'data-makeup-action': 'assist' });
  const replay = candyBtn(label('Listen', '重听'), 'purple', () => {
    voice.clearPending();
    if (findTarget) { game.speakEn(findTarget.en); return; }
    if (replayId) game.speakActionSpeech(replayId, { interrupt: true, replay: true });
  }, { 'data-makeup-action': 'listen' });
  const find = candyBtn(label('Find it', '听音找色'), 'purple', () => {
    const items = palettes.get(state.data.tool)?.slice(page * pageSize, (page + 1) * pageSize);
    if (!items?.length) return;
    resetHand();
    voice.clearPending();
    comparing = false;
    guesses = 0;
    findTarget = findTarget ? undefined : random.pick(items);
    update(!findTarget);
    if (findTarget) game.speakEn(findTarget.en);
  }, { 'data-makeup-action': 'find' });
  const tryLook = candyBtn(label('Try look', '保留试妆'), 'pink', () => {
    const { look } = state.data;
    ctx.setPreview({ ...initial, outfit: look.outfit });
    ctx.stars.clear();
    if (look.stars & 1) ctx.stars.add('left');
    if (look.stars & 2) ctx.stars.add('right');
    close();
  }, { 'data-makeup-action': 'try' });
  const wearable = () => ownedMakeupOutfit(game.s.profile.outfit, applied, state.data.look.outfit, owned);
  const wear = candyBtn(label('Wear owned', '戴上已有款'), 'mint', () => {
    const outfit = wearable();
    if (saving || outfit === game.s.profile.outfit) return;
    saving = true;
    update();
    void game.do({ type: 'setOutfit', subject: 'self', outfit }).then(ok => {
      if (!scope.active || !ctx.active()) return;
      saving = false;
      if (ok) {
        applied = { ...applied };
        for (const slot of MAKEUP_SLOTS) {
          if (outfit[slot] === state.data.look.outfit[slot] && owned(outfit[slot], slot)) applied[slot] = outfit[slot];
        }
        ctx.setPreview({ ...initial, outfit: applied });
        game.audio.sparkle();
      }
      update();
      if (ok) mount(status, label('Your own colors are on!', '已有的妆容已戴好，其他仅供试用。'));
    });
  }, { 'data-makeup-action': 'wear' });
  const heading = h('div', { class: 'makeup-title' }, label('Makeup mirror', '美妆镜'));
  const foot = h('div', { class: 'makeup-foot' }, back, revert, replay, h('div', { class: 'makeup-text' }, status, note), help, wear, tryLook);
  root.append(world, heading, board, tray, palette, foreground, targets, compare, find, foot);
  ctx.stage.append(root);
  const motion = createWorkbenchMotion(root, scope, () => clock);
  void preloadWorkbenchMotion().then(() => {
    if (scope.active && ctx.active() && !document.hidden && !hasOpenModal()) {
      motion.transition(world.querySelector('[data-makeup-lights]')!);
    }
  });
  const hands = createFirstPersonHands(foreground, initial, game.content);
  const propTool = svgGroup('', { 'pointer-events': 'none', 'data-makeup-brush': '' });
  foreground.insertBefore(propTool, hands.frontLayer);
  hands.release();
  scope.own(() => hands.dispose());

  const toolButtons = tools.map(([tool, en, zh]) => {
    const btn = candyBtn([svgNode(makeupToolIcon(tool, selected.get(tool))), label(en, zh)], 'cream',
      () => choose(tool), { 'data-makeup-tool': tool });
    tray.append(btn);
    return btn;
  });
  const hair = game.content.item(hairStyle);
  if (hair) {
    tray.append(candyBtn([svgNode(renderItemIconSVG(hair, 48)), label('Hair', '发型指引')], 'cream', () => {
      const hours = worldClock.settings.hours.hair_salon;
      const time = formatMinuteOfDay(hours.openMinute) + '–' + formatMinuteOfDay(hours.closeMinute);
      if (findTarget || comparing) {
        findTarget = undefined;
        comparing = false;
        update();
      }
      voice.clearPending();
      replayId = 'beauty-zones-salon-name';
      game.speakActionSpeech(replayId, { interrupt: true, replay: true });
      mount(status, label('Starlight Beauty Salon · ' + time, '星光美容院 · 营业时间'));
      mount(note, label('Home & Magic Lane · NW', '到小镇西北角找安娜姐姐。'));
    }, { 'data-makeup-action': 'hair', 'aria-label': hair.en + ' · ' + hair.zh + ' · Hair salon 美容院指引' }));
  }

  function selectShade(tool: MakeupTool, item: ItemDef): void {
    if (selected.get(tool) === item) return;
    selected.set(tool, item);
    const icon = toolButtons[tools.findIndex(([id]) => id === tool)].querySelector('svg');
    icon?.replaceWith(svgNode(makeupToolIcon(tool, item)));
  }

  function choose(tool: MakeupTool, item?: ItemDef): void {
    resetHand();
    comparing = false;
    if (findTarget && item && item !== findTarget) {
      guesses++;
      game.audio.gentle();
      update();
      game.speakEn(findTarget.en);
      return;
    }
    const found = !!findTarget && !!item;
    findTarget = undefined;
    if (item) selectShade(tool, item);
    const value = selected.get(tool);
    const look = state.data.look;
    state = beginMakeup(look, tool, value, !!item);
    const items = palettes.get(tool);
    page = value && items ? Math.floor(items.indexOf(value) / pageSize) : 0;
    if (found) game.audio.sparkle(); else game.audio.click();
    update(true, item?.en ?? game.content.speech('boutique-tools-' + tool)?.text);
    if (item) {
      motion.bindGrip(palette);
      if (found) mount(note, label('You found it!', '找到啦！试着画一画。'));
    } else motion.bindGrip(tray);
  }

  function renderPalette(): void {
    const s = state.data;
    const items = palettes.get(s.tool);
    const { tool, item } = s;
    const list = h('div', { class: 'makeup-pans' });
    if (!items || !item) {
      const stars = tool === 'stars';
      const clean = tool === 'wipe';
      const ready = stars && s.prepared;
      const art = stars && !ready ? h('div', { class: 'makeup-sheet-space' }) : svgNode(makeupToolIcon(tool));
      const intro = stars ? label('Photo stars', '拍照星贴') : clean ? label('Cotton pad', '柔软卸妆棉') : label('Powder puff', '软绵绵粉扑');
      const hint = stars ? label('For photos only', '只出现在照片中') : clean
        ? label('Wipe one area at a time.', '一次擦一个部位。') : label('One tap on each side.', '两边各拍一下。');
      mount(palette, h('div', { class: 'makeup-no-color' }, intro, art, hint));
      return;
    }
    const slot = item.slot as MakeupSlot;
    const rows = items.slice(page * pageSize, (page + 1) * pageSize);
    for (const product of rows) {
      const isOwned = owned(product.id, slot);
      const swatch = slot === 'crown' ? svgNode(renderItemIconSVG(product, 51))
        : h('span', { class: 'makeup-color', style: { backgroundColor: product.color } },
          product.accent ? h('span', { class: 'makeup-fleck', 'aria-hidden': 'true', style: { color: product.accent } }, '✦') : null);
      const caption = product.en + ' ' + product.zh + (isOwned ? ' · Owned 已有' : ' · ' + product.price + ' coins');
      const button = h('button', { type: 'button', 'aria-label': caption, title: caption,
        'data-makeup-item': product.id, 'aria-pressed': String(item === product && (tool !== 'blush' || s.prepared)),
        onclick: () => choose(tool, product),
      }, swatch, h('span', { class: 'makeup-badge' }, isOwned ? '✓' : String(product.price)));
      list.append(button);
    }
    const pageControls = items.length > pageSize ? h('div', { class: 'makeup-pages' },
      candyBtn('‹', 'cream', () => { page--; renderPalette(); }, { disabled: !page, 'aria-label': 'Previous 上一页' }),
      h('span', null, String(page + 1), ' / ', Math.ceil(items.length / pageSize)),
      candyBtn('›', 'cream', () => { page++; renderPalette(); }, { disabled: (page + 1) * pageSize >= items.length, 'aria-label': 'Next 下一页' })) : null;
    const canBuy = isPurchasable(item) && !owned(item.id, slot);
    const action = findTarget ? h('div', { class: 'makeup-owned' }, label('Free to try', '试用免费'))
      : canBuy ? candyBtn(label('Bag · ' + item.price, '加入购物袋'), 'gold', () => {
      if (ctx.addItem(item)) {
        game.audio.pop();
        mount(status, label('In your bag', '已放入购物袋，去收银台付款。'));
      }
    }, { 'data-makeup-action': 'bag' }) : h('div', { class: 'makeup-owned' }, label('Owned', '已经拥有'));
    const title = findTarget ? label('Which one?', '找找是哪一款') : tool === 'blush' && !s.prepared ? label('Dip here', '点选颜色') : label(item.en, item.zh);
    mount(palette, h('div', { class: 'makeup-shade' }, title), list, pageControls, action);
    if (findTarget && pageControls) pageControls.inert = true;
    const show = findTarget ? guesses >= 3 && findTarget : !s.prepared && s.misses >= 2 && tool === 'blush' && item;
    if (show) {
      const exemplar = list.querySelector<HTMLButtonElement>('[data-makeup-item="' + show.id + '"]');
      if (exemplar) { exemplar.dataset.makeupHint = 'true'; motion.bindGrip(exemplar); }
    }
  }

  function drawFace(): void {
    const s = state.data;
    const look = comparing ? original : s.look;
    const partial = !comparing && !s.completed && s.sides && (s.tool === 'blush' || s.tool === 'eyeshadow') && s.item;
    const closed = !comparing && s.tool === 'eyeshadow' && !s.completed;
    const key = [...MAKEUP_SLOTS.map(slot => look.outfit[slot]), closed, partial && partial.id, partial && s.sides].join('/');
    if (key !== lastPortrait) {
      const p = MAKEUP_PORTRAIT;
      const figure = (outfit: Outfit) => {
        const actor = svgNode(renderCharacterSVG({ ...initial, outfit }, game.content,
          { still: true, shadow: false, expression: closed ? 'happy' : 'smile', label: 'Mirror portrait' }),
        { width: '320', height: '400', 'aria-hidden': 'true' });
        const group = svgGroup('', { transform: `translate(${p.x} ${p.y}) scale(${p.scale}) translate(${-p.cx} ${-p.cy})` });
        group.append(actor);
        return group;
      };
      portrait.replaceChildren(figure(look.outfit));
      if (partial) {
        const layer = svgGroup(scopeIds(`<clipPath id="painted"><rect x="${s.sides === 1 ? 0 : p.x}" width="${p.x}" height="820"/></clipPath>
          <g clip-path="url(#painted)"></g>`, svgUid()));
        layer.lastElementChild!.append(figure({ ...look.outfit, [s.tool]: partial.id }));
        portrait.append(layer);
      }
      lastPortrait = key;
      portrait.dataset.eyesClosed = String(closed);
    }
    decor.innerHTML = makeupDecor(look.stars, look.powder);
  }

  function speak(replayAction = false, noun?: string) {
    const s = state.data;
    const prep = s.prepared ? '' : s.tool === 'blush' ? 'dip' : s.tool === 'lips' ? 'twist' : 'peel';
    const source = prep ? 'boutique-actions-' + prep : actions[s.tool];
    if (replayAction || !speechId.startsWith(source + '-')) {
      const second = seen.has(source);
      if (second) seen.delete(source); else seen.add(source);
      speechId = source + (second ? '-2' : '-1');
      speechZh = copy[prep || s.tool][second ? 1 : 0];
    }
    replayId = speechId;
    if (!replayAction) return;
    voice.clearPending();
    const instruction = game.content.speech(speechId)?.text;
    if (noun && instruction && game.resolveVoiceSettings().actionVoice) voice.speakSequence([noun, instruction]);
    else game.speakActionSpeech(speechId, { interrupt: true });
  }

  function update(announce = false, noun?: string) {
    const s = state.data;
    root.dataset.tool = s.tool;
    root.dataset.ready = String(s.prepared);
    root.dataset.complete = String(s.completed);
    root.dataset.hint = String(s.hint);
    root.dataset.preview = String(!comparing);
    const zones = comparing || saving || findTarget ? [] : makeupZones(s);
    drawFace();
    speak(announce, noun);
    const text = game.content.speech(speechId)?.text ?? '';
    const empty = s.tool === 'wipe' && !zones.length;
    const tip = tips[zones[0] === 'sheet' || zones[0] === 'cap' ? zones[0] : s.tool];
    mount(status, comparing ? label('Your first look', '原来的模样') : saving ? label('Saving…', '正在保存')
      : s.completed ? label('All set!', '完成了，再试一种吧！') : empty ? label('All clear!', '已经擦干净了！') : label(text, speechZh));
    const hint = s.misses && !zones.length && s.tool === 'blush' ? label('Tap a color first.', '先蘸颜色。')
      : s.completed || comparing || empty ? label('Try any color for free.', '所有颜色都能免费试用。')
      : zones.length ? label(...tip)
        : label('Choose a color on the right.', '点右边的颜色。');
    mount(note, hint);
    if (findTarget) {
      const reveal = game.resolveVoiceSettings().voice ? guesses : 2;
      mount(status, reveal === 0 ? label('Listen and find it!', '听一听，找一找！')
        : reveal === 1 ? h('span', { lang: 'en' }, findTarget.en) : label(findTarget.en, findTarget.zh));
      mount(note, label('Tap a shade. You can try again.', '点选颜色，随时可以再试。'));
    }
    compare.setAttribute('aria-pressed', String(comparing));
    mount(compare, comparing ? label('After', '查看试妆') : label('Before', '对比原样'));
    find.hidden = s.tool === 'crown' || !palettes.has(s.tool);
    find.disabled = saving || comparing;
    find.setAttribute('aria-pressed', String(!!findTarget));
    mount(find, findTarget ? label('Free play', '自由试色') : label('Find it', '听音找色'));
    revert.disabled = saving || comparing || !!findTarget || !undo.length;
    help.hidden = saving || comparing || !!findTarget || s.misses < 3 || (!zones.length && (s.tool !== 'blush' || s.prepared));
    wear.disabled = saving || comparing || !!findTarget || wearable() === game.s.profile.outfit;
    tryLook.disabled = saving || comparing || !!findTarget;
    back.disabled = saving;
    compare.disabled = saving || !!findTarget;
    tray.inert = saving;
    palette.inert = saving;
    for (const btn of toolButtons) btn.setAttribute('aria-pressed', String(btn.dataset.makeupTool === s.tool));
    withKeptFocus(renderPalette);
    const focused = targets.contains(document.activeElement) || help === document.activeElement && help.hidden;
    targets.replaceChildren();
    for (const zone of zones) {
      const t = MAKEUP_TARGETS[zone];
      const el = h('button', { type: 'button', 'data-makeup-zone': zone, 'aria-label': names[zone].join(' '),
        style: { left: (t.x - t.width / 2) + 'px', top: (t.y - t.height / 2) + 'px',
          width: t.width + 'px', height: t.height + 'px' },
        onclick: () => input({ type: 'tap', x: t.x, y: t.y, at: clock }),
      });
      targets.append(el);
    }
    if (focused) (targets.querySelector('button') ?? toolButtons[tools.findIndex(([id]) => id === s.tool)]).focus({ preventScroll: true });
    prop.innerHTML = zones.includes('sheet') ? makeupProp('sheet', '')
      : zones.includes('cap') ? makeupProp('cap', s.item?.color ?? '#ee8496') : '';
    turnable = prop.querySelector<SVGGElement>('[data-makeup-cap],[data-makeup-sticker]');
    stroke = null;
    strokeZone = undefined;
    guides.innerHTML = zones.map((z, i) => makeupGuide(z, i === 0 && s.misses >= 2)).join('');
    const path = guides.querySelector<SVGPathElement>('[data-makeup-demo]');
    const marker = guides.querySelector<SVGCircleElement>('[data-makeup-demo-tip]');
    if (path && marker) motion.followGuide(path, marker);
  }

  function workingHand() {
    const s = state.data;
    restingAt = 0;
    const key = s.tool + (s.item?.id ?? '');
    if (!brush || lastArt !== key) {
      brush = makeupArt(s.tool, s.item);
      propTool.innerHTML = brush.svg;
      lastArt = key;
    }
    const p = state.point;
    const left = state.origin.x < MAKEUP_PORTRAIT.x;
    if (s.zone === 'cap' || s.zone === 'sheet' && s.progress < 1) {
      propTool.setAttribute('display', 'none');
      const anchor = MAKEUP_TARGETS[s.zone];
      const support = s.zone === 'cap' ? { x: anchor.x + (left ? 28 : -28), y: anchor.y + 38, pose: 'grip' as const } : undefined;
      hands.pose({ ...p, pose: 'pinch' }, support, left);
    } else {
      propTool.removeAttribute('display');
      propTool.setAttribute('transform', `translate(${p.x} ${p.y}) scale(${left ? -1 : 1} 1)`);
      const grip = toolGripPoint(p, brush.offset, left, 0);
      hands.pose({ ...grip, pose: brush.grip }, undefined, left);
    }
    if (s.zone === 'cap') turnable?.setAttribute('transform', `rotate(${s.angle})`);
    if (s.zone === 'sheet' && turnable) {
      turnable.setAttribute('transform', `translate(0 ${-24 * s.progress}) rotate(${12 * s.progress})`);
      turnable.setAttribute('opacity', s.progress < 1 ? '1' : '0');
    }
    if (strokeZone !== s.zone) {
      stroke?.setAttribute('stroke-dashoffset', '1');
      strokeZone = s.zone;
      stroke = s.zone ? guides.querySelector(`[data-makeup-guide="${s.zone}"] [data-makeup-stroke]`) : null;
      if (stroke && s.prepared) {
        stroke.setAttribute('stroke', s.tool === 'wipe' ? '#fffdfa' : s.item?.color ?? '#ffca5b');
        stroke.setAttribute('stroke-width', s.tool === 'blush' ? '25' : s.tool === 'wipe' ? '34' : '12');
        stroke.setAttribute('opacity', s.tool === 'wipe' ? '.75' : '.48');
      }
    }
    if (stroke && s.zone && s.prepared && s.maxX > s.minX) {
      const center = MAKEUP_TARGETS[s.zone].x;
      stroke.setAttribute('d', `M${s.minX-center} 0Q${(s.minX+s.maxX)/2-center} -9 ${s.maxX-center} 0`);
      stroke.setAttribute('stroke-dashoffset', '0');
    } else stroke?.setAttribute('stroke-dashoffset', String(1 - s.progress));
  }

  function resetHand() {
    restingAt = 0;
    hands.release();
    propTool.setAttribute('display', 'none');
  }

  function input(sample: WorkbenchInput) {
    if (saving || comparing || findTarget || !scope.active || !ctx.active() || sample.type === 'hold') return;
    const prev = state;
    state = advanceMakeup(state, sample);
    if (state.active) {
      if (state.data.completed || state.data.tool === 'blush' && !state.data.prepared) return;
      workingHand();
      return;
    }
    if (sample.type === 'cancel') { resetHand(); update(); return; }
    const changed = state.data.look !== prev.data.look;
    const progress = changed || state.data.sides !== prev.data.sides || state.data.prepared !== prev.data.prepared;
    if (progress) {
      undo.push(prev.checkpoint ?? prev.data);
      if (undo.length > 24) undo.shift();
    }
    if (progress && sample.type === 'tap' && prev.active) {
      // Keep a fingertip visible across a short tap even when down and up
      // arrive within one render. No game state depends on this pose.
      restingAt = clock + 155;
      motion.bindGrip(hands.frontLayer);
    } else resetHand();
    if (progress) voice.clearPending();
    update(progress && !state.data.completed && !state.data.sides);
    if (progress) {
      if (state.data.completed) game.audio.sparkle(); else game.audio.pop();
      motion.bindGrip(changed ? decor : guides);
    } else if (state.data.misses) game.audio.gentle();
  }

  let draggedClip: { before: typeof state; pick: ItemDef } | undefined;
  const pointer = bindWorkbenchPointer(world, scope, {
    inputRoot: root, clock: () => clock,
    enabled: () => !saving && !comparing && !findTarget && !hasOpenModal() && ctx.active() && scope.active,
    resolveSource: target => {
      const id = state.data.tool === 'crown' && target?.closest('[data-makeup-item]')?.getAttribute('data-makeup-item');
      return id ? 'clip:' + id : target?.closest('[data-makeup-zone]')?.getAttribute('data-makeup-zone') ?? undefined;
    },
    onSample: ({ point, phase, at, source }) => {
      if (source.startsWith('clip:')) {
        if (phase === 'down') {
          const pick = palettes.get('crown')?.find(item => item.id === source.slice(5));
          if (!pick) return;
          draggedClip = { before: state, pick };
          state = beginMakeup(state.data.look, 'crown', pick);
        }
        if (!draggedClip) return;
        const { pick, before } = draggedClip;
        if (phase === 'cancel' || phase === 'tap') {
          state = before;
          draggedClip = undefined;
          resetHand();
          if (phase === 'tap') choose('crown', pick); else update();
          return;
        }
        if (phase === 'up') {
          selectShade('crown', pick);
          draggedClip = undefined;
        }
      }
      input({ ...point, at, type: phase });
    },
  });
  scope.own(ctx.runtime.onTick(dt => {
    clock += dt;
    if (restingAt && clock >= restingAt) resetHand();
    motion.seek();
  }));
  const pause = () => { pointer.cancel(); resetHand(); motion.stop(); voice.clearPending(); game.voice.stop(); };
  scope.listen(window, 'blur', pause);
  scope.listen(window, ORIENTATION_PAUSE_EVENT, pause);
  scope.own(onModalChange(() => { if (hasOpenModal()) pause(); }));
  scope.listen(document, 'visibilitychange', () => { if (document.hidden) pause(); });
  scope.listen(root, 'keydown', ev => {
    if (hasOpenModal()) return;
    if (ev.key === 'Escape') { ev.preventDefault(); pointer.cancel(); if (!saving) close(); return; }
    const controls = [...root.querySelectorAll<HTMLButtonElement>('button:not([disabled]):not([hidden])')].filter(el => !el.closest('[inert]'));
    if (!controls.length) return;
    if (ev.key !== 'Tab' && !ev.key.startsWith('Arrow')) return;
    ev.preventDefault();
    const index = controls.indexOf(document.activeElement as HTMLButtonElement);
    const prev = ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' || ev.key === 'Tab' && ev.shiftKey;
    controls[(index + (prev ? -1 : 1) + controls.length) % controls.length].focus({ preventScroll: true });
  });
  update(true);
  toolButtons[0].focus({ preventScroll: true });
}
