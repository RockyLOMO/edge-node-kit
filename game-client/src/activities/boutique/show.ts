import { FASHION_CUSTOMERS } from '../../../../shared/service/service-contracts';
import { programmeScore, PROGRAMMES, runwayGoal, stageSchedule } from '../../core/scene/boutique/programme';
import { BOUTIQUE_BY_ID } from '../../core/scene/boutique/boutiqueMap';
import { fashionSession } from '../../core/service/venues/boutique';
import { worldClock } from '../../core/scene/clock/worldClock';
import { subjectLook } from '../../core/education/quests';
import { makeId } from '../../core/rng';
import type { Pose } from '../../core/types';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, motionOn } from '../../ui/feedback';
import { createKeyframeSampler } from '../../ui/motion/motionTimeline';
import { createKitchenCelebration } from '../../ui/motion/celebration';
import { sharedScreenFx } from '../../ui/scene/rendering/pixiScreenFx';
import { matrixRelativeTo } from '../../ui/scene/rendering/svgRasterSerializer';
import { bindWorkbenchPointer } from '../../ui/interaction/workbenchPointer';
import { openOutfitMemory } from '../education/outfitMemory';
import { pausePublicShow, stageSession } from './stageSession';
import { openPhoto } from './photo';

export { openWish } from './guestWish';

export function openMemory(ctx: BoutiqueContext): void {
  openOutfitMemory(ctx.game, ctx.scope);
}

const schedule = () => stageSchedule(worldClock.now(), worldClock.settings);
const running = new WeakSet<BoutiqueContext>();
const shown = new Set<string>();
const anchors = ['backstage', 'opening', 'turn', 'finale', 'turn', 'opening', 'backstage'] as const;
type Mark = typeof anchors[number];

/** Sightline is local to the runway art. Only the public actor controller moves people. */
function spot(ctx: BoutiqueContext) {
  const node = ctx.stage.querySelector<SVGGElement>('[data-boutique-spotlight]');
  const marks = BOUTIQUE_BY_ID.get('runway')!.anchors;
  const sampler = createKeyframeSampler(320);
  let origin = marks.backstage;
  let current = origin;
  let to = origin;
  let elapsed = 320;
  const draw = () => {
    const p = motionOn() ? sampler.sample(elapsed, true) : 1;
    current = { x: origin.x + (to.x - origin.x) * p, y: origin.y + (to.y - origin.y) * p };
    node?.setAttribute('transform', `translate(${current.x} ${current.y})`);
    const pw = ctx.getPixiWorld?.();
    const ownerSvg = node?.ownerSVGElement;
    if (pw && node && ownerSvg) {
      const m = matrixRelativeTo(node, ownerSvg);
      const wx = m.e, wy = m.f;
      pw.setRunwaySpotlights(true, [
        { x: wx, y: wy + 12, color: 0xffe8b8, alpha: 0.42, scaleX: 330, scaleY: 240 },
        { x: wx - 110, y: wy + 4, color: 0xffd2e6, alpha: 0.26, scaleX: 240, scaleY: 200 },
        { x: wx + 110, y: wy + 4, color: 0xd8f6ff, alpha: 0.26, scaleX: 240, scaleY: 200 },
      ]);
    }
  };
  const off = ctx.runtime.onTick(dt => {
    if (elapsed >= 320) return;
    elapsed = Math.min(320, elapsed + dt);
    draw();
  });
  return {
    at(mark: Mark) {
      node?.setAttribute('opacity', '1');
      origin = current;
      to = marks[mark];
      elapsed = 0;
      draw();
    },
    stop() {
      off();
      sampler.dispose();
      node?.setAttribute('opacity', '0');
      ctx.getPixiWorld?.()?.setRunwaySpotlights(false, []);
    },
  };
}

/** Only a scheduled, actually present resident walks this run. It carries no player evidence. */
export function mountShow(ctx: BoutiqueContext): void {
  const work = fashionSession(ctx.host);
  let tick = 0;
  let automatic = '';
  let occupied = 0;
  let light: ReturnType<typeof spot> | undefined;
  let model: string | undefined;
  let generation = 0;
  const end = () => {
    generation++;
    light?.stop();
    light = undefined;
    if (model && (!ctx.guestId() || ctx.guestId() === model)) ctx.releaseGuest();
    model = undefined;
    if (occupied) ctx.releaseAudience();
    occupied = 0;
    automatic = '';
  };
  const perform = async (id: string, guest: string) => {
    const token = ++generation;
    const current = () => token === generation && ctx.active() && automatic === id && !running.has(ctx) && schedule().performing;
    try {
      if (!await ctx.requestGuest(guest) || !current()) return;
      if (!await ctx.guestWalk('backstage') || !current()) return;
      shown.add(id);
      if (shown.size > 64) shown.delete(shown.values().next().value!);
      light = spot(ctx);
      light.at('backstage');
      for (const mark of anchors.slice(1)) {
        if (!current() || !await ctx.guestWalk(mark) || !current()) return;
        light.at(mark);
        ctx.cheerAudience(mark === 'finale');
      }
    } finally {
      if (token === generation) {
        light?.stop();
        light = undefined;
        if (!ctx.guestId() || ctx.guestId() === guest) ctx.releaseGuest();
        model = undefined;
      }
    }
  };
  function refresh() {
    if (!ctx.active() || work.job || work.busy || running.has(ctx) || ctx.stage.querySelector('[data-look-session], [data-boutique-view]')) {
      if (automatic) end();
      return;
    }
    const time = schedule();
    const id = ctx.game.s.profile.characterId + '/' + time.session;
    if (automatic && (automatic !== id || !time.audience)) end();
    if (!time.audience) return;
    const candidates = FASHION_CUSTOMERS.filter(npc => ctx.game.content.npcs.has(npc));
    const target = Math.min(candidates.length - 1, time.seats);
    if (target > occupied) {
      automatic = id;
      ctx.reserveAudience(candidates.slice(1, 1 + target));
      occupied = target;
    }
    if (!time.performing || shown.has(id) || model || ctx.guestPending() || !candidates.length) return;
    model = candidates[0];
    void perform(id, model);
  }
  pausePublicShow.set(ctx, end);
  ctx.scope.own(() => { pausePublicShow.delete(ctx); end(); });
  ctx.scope.own(ctx.runtime.onTick(dt => {
    tick += dt;
    if (tick >= 1000) { tick = 0; refresh(); }
  }));
  refresh();
}

export function openShow(ctx: BoutiqueContext): void {
  if (running.has(ctx) || !ctx.active()) return;
  const { game } = ctx;
  const session = stageSession(ctx, 'show', 'Star runway', '星光秀场');
  const { body, label, scope, active, close } = session;
  const light = spot(ctx);
  const effect = createKitchenCelebration(session.root, scope);
  let cheerPulseMs = 0;
  scope.own(ctx.runtime.onTick(dt => {
    if (!active() || !started) return;
    cheerPulseMs += dt;
    if (cheerPulseMs >= 520) {
      cheerPulseMs = 0;
      // 走秀期间观众持续节拍微跳 + 轻爱心（复用 cheerAudience 会重置暂停计时与移除旧心，改用轻量微跳循环）
      const pw = ctx.getPixiWorld?.();
      if (!pw) return;
      const holders = ctx.stage.querySelectorAll('[data-boutique-cheer]');
      for (const n of Array.from(holders).slice(0, 8)) {
        const juice = pw.getEntityJuiceNodeByDomRoot(n);
        if (juice) pw.motion.hop(juice, 10, 340);
      }
    }
  }));
  const eventId = makeId('runway');
  const card = h('div', { class: 'runway-book' });
  body.append(card);
  const today = schedule();
  let theme = today.theme;
  let pet = !game.s.pet.sleeping;
  let busy = false;
  let started = false;
  running.add(ctx);
  scope.own(() => {
    light.stop();
    if (started) ctx.releaseAudience();
    running.delete(ctx);
  });
  const note = (en: string, zh: string) => h('p', { role: 'status' }, label(en, zh));
  const progress = (en: string, zh: string) => mount(card, note(en, zh));
  const move = async (mark: Mark) => {
    if (!active()) return false;
    const arrived = await ctx.walk(mark);
    if (!active()) return false;
    if (!arrived) {
      progress('The runway is busy. Try again soon.', '路上有人，稍后再来试试。');
      return false;
    }
    ctx.pose('stand');
    light.at(mark);
    const rw = BOUTIQUE_BY_ID.get('runway')!;
    const mk = rw.anchors[mark];
    if (mk) ctx.runtime.focusCameraOn2D(rw.x + mk.x, rw.y + mk.y - 34, !motionOn());
    return true;
  };
  const finish = async () => {
    // The challenge is about clothes actually owned. A loan is always welcome on the free runway.
    const score = programmeScore(subjectLook(game.s, 'self', game.content), theme, game.content);
    const goal = runwayGoal(game.s, theme, game.content);
    const complete = score.count >= score.need;
    let credited = false;
    if (complete && (goal.start || goal.active)) {
      const began = goal.start && await game.do({ type: 'startQuest', templateId: goal.start });
      if (active() && (goal.active || began)) credited = await game.emit({ type: 'catwalk', theme });
    }
    if (!active()) return;
    game.audio.fanfare();
    const title = note('Bravo! Take a bow!', '掌声送给你！');
    mount(card, title, !complete ? h('p', null, score.hint, ' · ', score.count, ' / ', score.need) : null,
      candyBtn(label('Photo keepsake', '纪念照'), 'pink', () => { close(); openPhoto(ctx); }),
      candyBtn(label('Finish', '谢幕'), 'cream', close));
    if (credited && !goal.done && goal.challengeId && game.s.progress.storyFlags['done:' + goal.challengeId]) {
      void effect.show({ eventId, firstTime: true, replayed: false }, title);
    }
  };
  const finale = async (pose: Pose) => {
    if (busy || !active()) return;
    busy = true;
    progress('Take a bow!', '向观众谢幕！');
    ctx.cheerAudience(true);
    ctx.pose(pose);
    game.audio.sparkle();
    const pw = ctx.getPixiWorld?.();
    const wp = ctx.getPixiWorld?.() ? (() => {
      const n = ctx.stage.querySelector<SVGGElement>('svg [data-entity="player"]');
      if (!n || !n.ownerSVGElement) return null;
      const m = matrixRelativeTo(n, n.ownerSVGElement);
      return { x: m.e, y: m.f };
    })() : null;
    const r = session.root.getBoundingClientRect();
    sharedScreenFx.burstAtClient(r.left + r.width * 0.5, r.top + r.height * 0.36, { count: 20, kinds: ['star', 'heart', 'glow'] });
    if (pw) {
      pw.playFlash(0xfff6dc, 0.72, 260);
      if (wp) pw.worldFx.emitBurst({ x: wp.x, y: wp.y - 50 }, { count: 16, kinds: ['star', 'heart'], speed: 150 });
      pw.worldFx.emitConfetti(wp ? { x: wp.x, y: wp.y - 70 } : { x: 2500, y: 300 }, { tag: 'runway-finale' });
    }
    sharedScreenFx.confettiAtClient(r.left + r.width * 0.5, r.top + r.height * 0.26, { tag: 'runway-show', eventId: `show-finale-${Date.now()}` });
    if (!await session.wait(1100)) return;
    ctx.cheerAudience(false);
    ctx.pose('stand');
    for (const mark of anchors.slice(4)) if (!await move(mark)) return;
    await finish();
  };
  const turn = async () => {
    if (busy || !active()) return;
    busy = true;
    progress('Turn around.', '转一圈。');
    game.speakActionSpeech('boutique-actions-turn-1');
    ctx.pose('twirl');
    if (!await session.wait(950)) return;
    ctx.pose('stand');
    if (!await move('finale')) return;
    busy = false;
    game.speakActionSpeech('boutique-actions-pose-1');
    mount(card, note('Choose a pose.', '选一个谢幕动作。'),
      ...([['wave','Wave','挥手'],['jump','Jump','跳跃'],['stand','Freeze','定格']] as const)
        .map(([pose,en,zh]) => candyBtn(label(en, zh), 'pink', () => void finale(pose), { 'data-stage-pose': pose })));
  };
  const enter = async () => {
    if (busy || !active()) return;
    busy = true;
    progress('Follow the stars.', '跟着星星走。');
    if (!await move('opening')) return;
    ctx.pose('wave');
    if (!await session.wait(760)) return;
    ctx.pose('stand');
    if (!await move('turn')) return;
    busy = false;
    mount(card, candyBtn(label('Turn around', '转一圈'), 'gold', () => void turn(), { 'data-stage-turn': '' }));
  };
  const begin = async () => {
    if (started || !active()) return;
    started = true;
    ctx.parkPet(!pet);
    ctx.reserveAudience([...FASHION_CUSTOMERS]);
    ctx.pose('stand');
    progress('Backstage…', '前往后台…');
    if (!await move('backstage')) return;
    const curtain = svgNode(`<svg viewBox="0 0 300 144" xmlns="http://www.w3.org/2000/svg">
      <rect x="4" y="5" width="292" height="134" rx="18" fill="#673964"/>
      <path d="M9 48L290 48 M9 106L290 106" stroke="#ebcc96" stroke-width="2" stroke-dasharray="4 9"/>
      <g fill="#df507e" stroke="#9b316a" stroke-width="3">
      <path data-panel="left" d="M6 10H150V116Q129 143 111 120Q90 144 71 120Q51 140 31 123L6 127Z"/>
      <path data-panel="right" d="M294 10H150V116Q171 143 189 120Q210 144 229 120Q249 140 269 123L294 127Z"/></g>
      <path d="M6 12Q75 101 150 23Q225 101 294 12" fill="#ff9ab1" stroke="#f4c36e" stroke-width="5"/>
      <g data-pull="" transform="translate(150 84)"><circle r="28" fill="#fff0ba" stroke="#cc773c" stroke-width="5"/>
        <path d="M-18 0h36m-8 -8 8 8 -8 8m-20 0 -8 -8 8 -8" fill="none" stroke="#a5533e" stroke-width="4"/></g>
    </svg>`, { role: 'button', tabindex: 0, 'aria-label': 'Pull to open · 向外拉开幕布', 'data-stage-curtain': '' });
    const ring = curtain.querySelector('[data-pull]')!;
    const left = curtain.querySelector('[data-panel="left"]')!;
    const right = curtain.querySelector('[data-panel="right"]')!;
    bindWorkbenchPointer(curtain, scope, {
      clock: session.clock, enabled: () => active() && !busy,
      resolveSource: target => target?.closest('[data-pull]') ? 'pull' : undefined,
      onSample: sample => {
        const dx = sample.phase === 'cancel' || sample.phase === 'tap' ? 0 : sample.point.x - sample.origin.x;
        if (sample.phase === 'up' && Math.abs(dx) >= 80) { void enter(); return; }
        const x = sample.phase === 'move' ? Math.max(-100, Math.min(100, dx)) : 0;
        ring.setAttribute('transform', `translate(${150+x} 84)`);
        left.setAttribute('transform', `translate(${-Math.abs(x)} 0)`);
        right.setAttribute('transform', `translate(${Math.abs(x)} 0)`);
      },
    });
    curtain.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') void enter(); });
    mount(card, note('Pull the gold ring out.', '向外拉动金环开幕。'), curtain);
  };

  function draw() {
    const score = programmeScore(ctx.preview(), theme, game.content);
    const worn = game.content.fashionTheme(theme) && programmeScore(subjectLook(game.s, 'self', game.content), theme, game.content);
    const programmes = [...new Set([today.theme, 'free', ...game.content.raw.scenes.fashionThemes.map(t => t.id), ...Object.keys(PROGRAMMES)])];
    mount(card, note('Pick a look for the runway.', '翻开样片，选一场秀。'),
      today.cancelled ? note('No weekend show today.', '今日周末演出停演。') : null,
      h('div', { class: 'runway-programmes' }, ...programmes.map(id => {
        const original = game.content.fashionTheme(id);
        const title = PROGRAMMES[id];
        const en = title?.en ?? id.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
        return candyBtn([id === today.theme ? '★ ' : original?.icon ?? '', label(en, title?.zh ?? original!.name),
          game.s.progress.storyFlags['done:challenge_' + id] ? ' ✓' : ''], id === theme ? 'pink' : 'cream',
          () => { theme = id; draw(); }, { 'data-stage-theme': id, 'aria-pressed': String(id === theme) });
      })),
      h('p', null, score.hint, score.need ? ' · ' + score.count + ' / ' + score.need : ''),
      worn && worn.count < worn.need && score.count >= score.need
        ? note('Wear your own pieces to complete this challenge.', '换上自己拥有的衣服，才能完成主题挑战。') : null,
      game.s.pet.sleeping ? null : candyBtn(label(pet ? 'With pet' : 'Pet can rest', pet ? '带上宠物' : '宠物休息'), 'cream',
        () => { pet = !pet; draw(); }, { 'aria-pressed': String(pet) }),
      candyBtn(label('Backstage', '去后台'), 'gold', () => void begin(), { 'data-stage-start': '' }));
  }
  draw();
}
