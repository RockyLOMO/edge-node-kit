import { fashionSession } from '../../core/service/venues/boutique';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn } from '../../ui/feedback';
import { ORIENTATION_PAUSE_EVENT } from '../../ui/platform/orientationGuard';
import { SceneScope } from '../../ui/scope';
import './stage.css';

export const pausePublicShow = new WeakMap<BoutiqueContext, () => void>();

/** World input belongs to this close-up, but the actor runtime and visible clock keep running. */
export function stageSession(ctx: BoutiqueContext, name: 'show' | 'photo' | 'wish', en: string, zh: string) {
  pausePublicShow.get(ctx)?.();
  const { game } = ctx;
  const scope = new SceneScope();
  const label = (english: string, chinese: string) => bilingual(english, chinese, game.s.settings.languageMode);
  const exit = ctx.closeup({allowCamera:name==='show'});
  const close = ctx.scope.own(() => scope.dispose());
  const active = () => scope.active && ctx.active();
  const body = h('div', { class: 'look-session-content' });
  const heading = h('strong', null, label(en, zh));
  const cancel = candyBtn(label('Close', '关闭'), 'cream', close, { 'data-stage-close': name });
  const root = h('section', { class: 'look-session', role: 'dialog', 'aria-label': en, 'data-look-session': name },
    h('div', { class: 'look-session-heading' }, heading, cancel), body);
  ctx.stage.append(root);
  scope.own(() => {
    root.remove();
    game.voice.stop();
    ctx.pose();
    ctx.parkPet(ctx.active() && !!fashionSession(ctx.host).job);
    exit();
    if (ctx.active()) ctx.refresh();
  });
  scope.listen(window, 'blur', close);
  scope.listen(window, ORIENTATION_PAUSE_EVENT, close);
  scope.listen(document, 'visibilitychange', () => { if (document.hidden) close(); });
  scope.listen(window, 'keydown', ev => { if (ev.key === 'Escape') close(); });
  let elapsed = 0;
  scope.own(ctx.runtime.onTick(dt => { elapsed += dt; }));
  const wait = (duration: number) => new Promise<boolean>(resolve => {
    const until = elapsed + duration;
    const abandon = scope.own(() => resolve(false));
    const end = scope.own(ctx.runtime.onTick(() => {
      if (elapsed < until) return;
      resolve(active());
      end();
      abandon();
    }));
  });
  return { root, body, heading, scope, close, active, label, wait, clock: () => elapsed };
}
