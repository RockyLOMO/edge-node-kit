import { FASHION_CUSTOMERS } from '../../../../shared/service/service-contracts';
import { isHumanNpc } from '../../core/actor/humanNpcs';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { listeningChoices, makeEnglishWish } from '../../core/education/english';
import { draftOf, offerWishes, subjectLook, subjectOf, type WishOffer } from '../../core/education/quests';
import { tierOf } from '../../core/education/tiers';
import { trialLook } from '../../core/interaction/tryOn';
import { hashSeed, makeId, Rng } from '../../core/rng';
import type { ItemDef } from '../../core/types';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, toast } from '../../ui/feedback';
import { stageSession } from './stageSession';

/** A story wish is a normal quest. Unpaid listening practice never issues a service order or wage. */
export async function openWish(ctx: BoutiqueContext): Promise<void> {
  if (!ctx.active()) return;
  const { game } = ctx;
  const { content, play } = game;
  if (!play) return;
  const { root, body, label, active, scope, close } = stageSession(ctx, 'wish', 'Listen and dress', '听心愿，选衣服');
  const status = (en: string, zh: string) => {
    root.classList.add('is-wish-notice');
    mount(body, h('div', { class: 'runway-book', role: 'status' }, label(en, zh)));
  };
  const waiting = () => status('Your guest is busy. Try again later.', '客人正在忙，过一会儿再来吧。');
  if (ctx.guestPending()) { waiting(); return; }
  // Both actions are queued. Their local previews can have a different quest id
  // and never prove that the resident actually received this outfit.
  const confirmed = async () => {
    const ok = await play.pump.flush();
    if (!active() || play !== game.play) return false;
    if (ok && play.writable && !play.pending) return true;
    status('Wait for your wish to sync. Then try again.', '心愿正在同步，请联网后重新查看。');
    return false;
  };
  if (play.pending && !await confirmed()) return;
  const difficulty = adaptiveLevelOf(game.s.progress.mastery, 'english_listen');
  const questNow = (offer?: WishOffer, id?: string) => game.s.quests.find(q => {
    if (q.characterId !== play.id || q.scene !== 'boutique' || q.status !== 'active') return false;
    if (id && q.questId !== id) return false;
    if (offer && (q.templateId !== offer.templateId || q.npc !== offer.npc || q.seed !== hashSeed(offer.seed))) return false;
    const step = draftOf(q, game.s, content)?.steps[q.stepIndex];
    return step?.type === 'dress' && subjectOf(step, q) === q.npc && isHumanNpc(content.npcs.get(q.npc));
  });
  let quest = questNow();
  if (!quest) {
    const pool = offerWishes(game.s, content, 24, 'english').filter(o => o.scene === 'boutique' && isHumanNpc(content.npcs.get(o.npc)));
    const offer = pool.find(o => tierOf(content, o.templateId) === difficulty) ?? pool[0];
    if (offer) {
      status('Opening the wish…', '正在打开心愿…');
      const accepted = await game.do({ type: 'startQuest', templateId: offer.templateId, seed: offer.seed });
      if (!active() || game.play !== play || !await confirmed()) return;
      quest = questNow(offer);
      if (!accepted || !quest) { status('Check the Wish Board on your phone.', '请到手机心愿板查看当前心愿。'); return; }
    }
  }
  const rng = new Rng(quest?.questId ?? makeId('listen'));
  const guest = quest?.npc ?? rng.pick(FASHION_CUSTOMERS);
  const npc = content.npcs.get(guest);
  if (!npc || !isHumanNpc(npc)) { waiting(); return; }
  const step = quest && draftOf(quest, game.s, content)?.steps[quest.stepIndex];
  const owned = new Set(game.s.inventory.ownedItems);
  let look = subjectLook(game.s, guest, content);
  const available = content.raw.items.items.filter(i => owned.has(i.id) && !i.none && i.slot !== 'petAcc');
  const items: ItemDef[] = [];
  if (step?.type === 'dress') {
    for (const key of step.items ?? []) {
      const item = content.item(key);
      if (!item || !owned.has(key) || item.slot === 'petAcc') {
        status('Find the missing item first.', '先找到客人想要的衣物。');
        return;
      }
      items.push(item);
    }
  } else {
    // One of each keeps the sample compatible. Practice uses the same real rack and spoken pattern.
    for (const slot of ['dress','shoes','crown'] as const) {
      const choices = available.filter(i => i.slot === slot && look.outfit[slot] !== i.id);
      if (choices.length) items.push(rng.pick(choices));
      if (items.length === difficulty) break;
    }
  }
  if (!items.length) { status('Pick some clothes first.', '先挑几件衣物。'); return; }
  const wish = makeEnglishWish(items.map(i => ({ slot: i.slot, itemId: i.id, en: i.en, zh: i.zh })), rng, content);
  const choices = listeningChoices(items, available, rng);
  let misses = 0;
  let hinted = false;
  let busy = false;
  const missing = () => items.filter(i => i.slot !== 'petAcc' && look.outfit[i.slot] !== i.id);
  const say = () => game.speakEn(wish.sentence);
  status('Waiting for ' + npc.en + '…', '等' + npc.name + '走来…');
  scope.own(() => { if (!ctx.guestId() || ctx.guestId() === guest) ctx.releaseGuest(); });
  if (!await ctx.requestGuest(guest) || !active()) { if (active()) waiting(); return; }
  const pick = async (item: ItemDef) => {
    if (busy || !active()) return;
    if (!items.includes(item)) {
      misses++;
      hinted = true;
      game.audio.gentle();
      say();
      draw();
      return;
    }
    const preview = trialLook(look, item);
    if (!items.every(i => i.slot !== 'petAcc' && preview.outfit[i.slot] === i.id)) {
      look = preview;
      game.speakEn(item.en);
      draw();
      return;
    }
    busy = true;
    if (quest) {
      if (play.pending && !await confirmed()) return;
      const current = questNow(undefined, quest.questId);
      if (!current || ctx.guestId() !== guest || current.npc !== guest || current.stepIndex !== quest.stepIndex ||
          current.templateId !== quest.templateId || current.seed !== quest.seed) {
        status('This wish has changed.', '心愿更新了，请重新查看。');
        return;
      }
      const ok = await game.do({ type: 'setOutfit', subject: guest, outfit: preview.outfit });
      if (!active() || game.play !== play || !await confirmed()) return;
      const remaining = game.s.quests.find(q => q.questId === current.questId);
      const received = game.s.npcs.outfits[guest];
      if (!ok || (remaining && remaining.stepIndex <= current.stepIndex) ||
          !items.every(i => i.slot !== 'petAcc' && received?.[i.slot] === i.id)) {
        toast(label('Try the outfit again.', '再试试这套搭配。'), 'gentle');
        busy = false;
        return;
      }
      void game.do({ type: 'learning', skillIds: wish.skillIds, outcome: hinted ? 'hinted' : 'independent', label: '客人的愿望' });
    }
    look = preview;
    game.audio.fanfare();
    game.speakEn('Thank you! I love it!');
    draw(true);
  };
  function draw(done = false) {
    root.classList.remove('is-wish-notice');
    const narrowed = misses >= 2 ? missing()[0]?.slot : undefined;
    mount(body, h('div', { class: 'wish-rail' },
      h('div', { class: 'wish-model' }, svgNode(renderCharacterSVG(look, content, { still: true, pose: done ? 'wave' : 'stand' }))),
      h('div', { class: 'wish-paper' }, h('strong', null, npc!.en, ' · ', npc!.name),
        done ? [h('p', null, label('Thank you! I love it!', '谢谢，太喜欢啦！')),
          candyBtn(label('Finish', '完成'), 'gold', close)] : [
          h('p', { role: 'status' }, wish.sentence),
          misses >= 3 ? h('p', null, wish.zh) : null,
          misses ? h('p', null, label('Listen again. Take your time.', '听一听，慢慢选。')) : null,
          h('div', { class: 'row wrap' }, candyBtn(label('Listen', '再听一次'), 'cream', say),
            candyBtn(label('Chinese hint', '中文提示'), 'cream', () => { hinted = true; misses = 3; draw(); })),
          h('div', { class: 'memory-hangers row wrap' }, ...choices.filter(i => !narrowed || i.slot === narrowed).map(i =>
            candyBtn([svgNode(renderItemIconSVG(i, 60)), label(i.en, i.zh)], 'cream', () => void pick(i),
              { 'data-wish-item': i.id, 'aria-pressed': String(i.slot !== 'petAcc' && look.outfit[i.slot] === i.id) }))),
        ])));
  }
  draw();
  say();
}
