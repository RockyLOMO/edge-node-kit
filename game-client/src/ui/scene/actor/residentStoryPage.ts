import type { Game } from '../../../game';
import { localMinuteOfDay } from '../../../../../shared/clock/worldSchedule';
import { residentMemoriesOf, residentStoryBeat, residentStoryFacts, type ResidentProfile } from '../../../core/actor/residentProfile';
import { worldClock } from '../../../core/scene/clock/worldClock';
import { memoryProps } from '../../../renderers/actor/residentMemory';
import { h, svgNode } from '../../dom';
import { bilingual } from '../../education/bilingual';
import { candyBtn } from '../../feedback';
import { worldNpcs } from './worldNpcs';

/** Reading, including a deliberate replay, never submits a talk or opens a travel route. */
export function residentStoryPage(game: Game, profile: ResidentProfile) {
  const { id } = profile;
  const now = worldClock.now();
  const progress = game.play?.confirmedProgress;
  const line = residentStoryBeat(profile, residentStoryFacts(
    profile, game.content, { npcs: game.s.npcs, progress }, worldNpcs.presence(id, now)?.placement, localMinuteOfDay(now),
  ));
  const unlocked = residentMemoriesOf(game.content, progress, id);
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);
  const memories = !unlocked.length ? null : h('div', {
    'data-resident-memories': id, style: { display: 'grid', gap: '8px', margin: '6px 0 8px' },
  },
  h('strong', null, label('Our memories', '我们的回忆')),
  ...unlocked.map(memory => candyBtn([
    svgNode(`<svg viewBox="-30 -24 60 48" width="46" height="38" aria-hidden="true">${memoryProps[memory.prop].draw()}</svg>`),
    label(memory.en, memory.zh),
  ], 'cream', () => game.speakEn(memory.en), {
    class: 'btn-sm', 'data-resident-memory': memory.beatId,
    'aria-label': `Listen · ${memory.en} · 听一听 · ${memory.zh}`,
    style: { justifyContent: 'flex-start', minHeight: '48px', borderRadius: '15px', textAlign: 'left' },
  })));
  return { line, memories };
}
