import { resolveVisibleOutfit } from '../../../../../shared/actor/clothing';
import { localDateTime } from '../../../../../shared/clock/worldSchedule';
import type { GameSettings } from '../../../../../shared/gm/gameSettings';
import { fashionStageProgramme } from '../../../../../shared/service/fashionWork';
export { fashionShowWindow as showWindow } from '../../../../../shared/service/fashionWork';
import type { Content } from '../../content';
import type { ItemDef, Look, SaveData } from '../../types';
import { draftOf } from '../../education/quests';
import { fashionMatch } from '../../education/progress';

interface Recommendation {
  en: string;
  zh: string;
  hint: string;
  matches?: (item: ItemDef) => boolean;
}
const tagged = (item: ItemDef, ...tags: string[]) =>
  tags.some(tag => item.tags.includes(tag) || item.outfitTags?.includes(tag));

export const PROGRAMMES: Record<string, Recommendation> = {
  school: { en: 'School day', zh: '校园时光', hint: 'Blue, white or a skirt · 蓝色、白色或下装',
    matches: item => tagged(item,'white','blue') || item.slot === 'bottom' },
  sport: { en: 'Sports day', zh: '运动日', hint: 'Sneakers and sportswear · 运动鞋与运动装',
    matches: item => tagged(item,'sport') },
  pajama: { en: 'Pajama party', zh: '睡衣派对', hint: 'Pajamas, moons or stars · 睡衣、月亮或星星',
    matches: item => tagged(item,'pajama','moon','night','star') },
  ball: { en: 'Royal ball', zh: '星光舞会', hint: 'Gowns, gold or a crown · 礼服、金色或皇冠',
    matches: item => tagged(item,'ball','gold','gown') || item.slot === 'crown' },
  free: { en: 'Free style', zh: '自由创意', hint: 'Anything you love · 穿你最喜欢的一套' },
};

/** Original challenge progress always uses the owned look and its original matching rules. */
export function programmeScore(look: Look, id: string, content: Content) {
  const theme = content.fashionTheme(id);
  if (theme) return { count: fashionMatch(look, theme, content).count, need: theme.need, hint: theme.hint };
  const programme = PROGRAMMES[id];
  const count = Object.values(resolveVisibleOutfit(look.outfit)).filter(key => {
    const item = content.item(key);
    return item && !item.none && programme?.matches?.(item);
  }).length;
  return { count, need: programme?.matches ? 2 : 0, hint: programme?.hint ?? '' };
}

/** Replaying a completed theme can still be the next step of a different story. */
export function runwayGoal(save:SaveData, theme:string, content:Content) {
  const challenge = content.raw.quests.templates.find(q =>
    q.kind === 'challenge' && q.steps[0]?.type === 'catwalk' && q.steps[0].theme === theme);
  const active = save.quests.some(q => {
    if (q.status!=='active') return false;
    const step = draftOf(q,save,content)?.steps[q.stepIndex];
    return step?.type==='catwalk' && step.theme===theme;
  });
  const done = !!challenge && !!save.progress.storyFlags['done:'+challenge.id];
  const start = challenge && !done && !save.quests.some(q=>q.templateId===challenge.id) ? challenge.id : undefined;
  return { active, start, done, challengeId:challenge?.id };
}

export function stageSchedule(now: number, settings: GameSettings) {
  const schedule = fashionStageProgramme(now, settings);
  const { minuteOfDay } = localDateTime(now);
  return {
    ...schedule,
    seats: Math.max(0, Math.min(6, 2 * (1 + Math.floor((minuteOfDay - schedule.startMinute + 10) / 3)))),
  };
}
