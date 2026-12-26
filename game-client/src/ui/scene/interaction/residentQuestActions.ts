import type { Game } from '../../../game';
import type { SceneId } from '../../../core/types';
import { residentMemoriesOf } from '../../../core/actor/residentProfile';
import { storyDone } from '../../../core/education/progress';
import { residentQuestOffers } from '../../../core/education/residentOffers';
import { stepText } from '../../../core/education/quests';
import { bilingual } from '../../education/bilingual';
import { toast } from '../../feedback';
import { showResidentEpilogue, type ResidentStoryScene } from '../actor/residentEpilogue';
import type { ObjectMenuAction } from './objectActionMenu';

/** Arriving opens a choice. Only an explicit, still-valid delivery sends a talk event. */
export function residentQuestActions(game: Game, mapId: SceneId, npcId: string, scene: ResidentStoryScene): ObjectMenuAction[] {
  const generation = game.sessionGeneration;
  const play = game.play;
  const current = () => scene.runtime.scope.active && game.hasProfile && generation === game.sessionGeneration &&
    game.play === play && play?.mapId === mapId;
  const active = (id: string) => game.s.quests.find(q => q.status === 'active' && q.templateId === id);
  const explain = (en: string, zh: string) => {
    toast(bilingual(en, zh, game.s.settings.languageMode), 'info', 4100);
    game.speakPrompt(en);
  };
  return residentQuestOffers(game.content, game.s, mapId, npcId).map(({ kind, template, en }) => {
    const record = active(template.id);
    const questId = record?.questId;
    const step = record?.stepIndex;
    let submitted = false;
    const choose = async () => {
      if (submitted || !current()) return;
      const live = active(template.id);
      const fresh = residentQuestOffers(game.content, game.s, mapId, npcId)
        .find(offer => offer.kind === kind && offer.template.id === template.id);
      if (!fresh || live?.questId !== questId || live?.stepIndex !== step) return;
      submitted = true;
      if (kind === 'delivery') {
        if (!play || storyDone(play.confirmedProgress, template.id)) return;
        // emit accepts an intent even while disconnected. A preview cannot unlock or play a memory.
        if (!await game.emit({ type: 'talk', npc: npcId }) || !current() || !play.online) return;
        if (!await play.pump.flush() || !current() || !storyDone(play.confirmedProgress, template.id)) return;
        const memory = residentMemoriesOf(game.content, play.confirmedProgress, npcId)
          .find(m => m.beatId === template.steps.at(-1)?.beatId);
        if (memory && showResidentEpilogue(scene, npcId, memory)) explain(memory.en, memory.zh);
        return;
      }
      if (kind === 'accept' && !(await game.do({ type: 'startQuest', templateId: template.id }))) return;
      if (!current()) return;
      const quest = active(template.id);
      if (!quest) return;
      const [hint, translation] = stepText(quest, game.s, game.content).split(' / ');
      explain(hint || fresh.en, translation || fresh.zh);
    };
    return {
      id: `quest_${kind}_${template.id}`,
      icon: kind === 'delivery' ? '💌' : kind === 'continue' ? '👣' : '📖',
      en: kind === 'delivery' ? 'Tell me!' : kind === 'accept' ? `Start · ${en}` : `Next · ${en}`,
      zh: template.title,
      badge: kind === 'delivery' ? '✓' : undefined,
      kind: 'confirm',
      variant: kind === 'delivery' ? 'gold' : 'mint',
      onClick: choose,
    };
  });
}
