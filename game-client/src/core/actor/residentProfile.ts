import type { Content } from '../content';
import type { ResidentMemory } from '../../../../shared/education/questCatalog';
import type { NpcDef, ProgressRecord, SaveData } from '../types';
import { storyDone } from '../education/progress';
import type { NpcPlacement } from '../scene/actor/npcRuntime';
import { computeLighting } from '../scene/clock/worldClock';
import { STREET_DIALOGUE } from '../voice/streetDialogue.mjs';
import { scheduleOf, type NpcSchedule } from '../scene/actor/npcSchedules';
import { homeUnitOf, type HomeUnit } from '../scene/town/townHomes';
import { isHumanNpc, isHumanNpcId, type HumanNpcId } from './humanNpcs';

export type StoryPhase = 'intro' | 'habit' | 'after';

/** Only a confirmed final talk unlocks its owner's memory. No second journal or per-frame catalog scan. */
export function residentMemoriesOf(
  content: Pick<Content, 'questCatalog' | 'residentMemories'>,
  progress: Readonly<ProgressRecord> | undefined,
  npcId: string,
): readonly ResidentMemory[] {
  if (!progress) return [];
  const unlocked: ResidentMemory[] = [];
  for (const template of content.questCatalog.byNpc.get(npcId) ?? []) {
    const last = template.steps.at(-1);
    if (last?.type !== 'talk' || !last.beatId || !storyDone(progress, template.id)) continue;
    const memory = content.residentMemories.get(last.beatId);
    if (memory?.npcId === npcId) unlocked.push(memory);
  }
  return unlocked;
}
export interface ResidentStoryBeat {
  readonly beatId: string;
  readonly en: string;
  readonly zh: string;
}

export interface ResidentProfile {
  readonly id: HumanNpcId;
  readonly definition: Readonly<NpcDef>;
  readonly home: HomeUnit;
  readonly schedule: NpcSchedule;
  readonly story: Readonly<Record<StoryPhase, ResidentStoryBeat>>;
}

/** Content owns the face and words. The household and itinerary remain live references to their registries. */
export function resolveResidentProfile(content: Pick<Content, 'npcs'>, id: string): ResidentProfile | null {
  if (!isHumanNpcId(id)) return null;
  const definition = content.npcs.get(id);
  const home = homeUnitOf(id);
  const schedule = scheduleOf(id);
  if (!definition || !isHumanNpc(definition) || !home || !schedule || definition.story?.length !== 3) return null;
  const parts = definition.story;
  const beat = (phase: StoryPhase, index: number): ResidentStoryBeat => ({
    beatId: `resident.${id}.${phase}`, en: parts[index].en, zh: parts[index].zh,
  });
  return {
    id, definition, home, schedule,
    story: { intro: beat('intro', 0), habit: beat('habit', 1), after: beat('after', 2) },
  };
}

export interface ResidentStoryFacts {
  readonly met: boolean;
  readonly completed: boolean;
  readonly evening: boolean;
  readonly present?: { readonly activity: NonNullable<NpcPlacement['activity']>; readonly anchorId: string };
}

/** 同一份即时位置和已确认进度供手机、手册、敲门与当面闲聊使用。 */
export function residentStoryFacts(
  profile: ResidentProfile,
  content: Pick<Content, 'questCatalog' | 'residentMemories'>,
  save: { npcs: SaveData['npcs']; progress: Readonly<ProgressRecord> | undefined },
  placement: NpcPlacement | null | undefined,
  minute: number,
): ResidentStoryFacts {
  const required = profile.definition.story![2].requiresBeatId;
  const phase = computeLighting(minute).phase;
  const leg = placement?.kind === 'act' ? placement.leg : undefined;
  const at = leg?.kind === 'act' || leg?.kind === 'sit' ? leg.at : undefined;
  return {
    met: (save.npcs.friendship[profile.id] ?? 0) > 0,
    completed: !!required && residentMemoriesOf(content, save.progress, profile.id).some(m => m.beatId === required),
    evening: phase === 'dusk' || phase === 'night' || phase === 'late_night',
    ...(at?.anchorId && placement?.activity && at.mapId === placement.mapId
      ? { present: { activity: placement.activity, anchorId: at.anchorId } } : {}),
  };
}

export function residentStoryBeat(profile: ResidentProfile, facts: ResidentStoryFacts): ResidentStoryBeat {
  const [, habit, after] = profile.definition.story!;
  if (!facts.met) return profile.story.intro;
  if (after.requiresBeatId ? facts.completed : facts.evening) return profile.story.after;
  if (facts.present && habit.activities?.includes(facts.present.activity)
      && (!habit.at || habit.at.includes(facts.present.anchorId))) return profile.story.habit;
  // E02 “Hi there!” has no time of day or location dependency.
  const line = STREET_DIALOGUE.afternoon.variants[0].first;
  return { beatId: line.id, en: line.en, zh: line.zh };
}
