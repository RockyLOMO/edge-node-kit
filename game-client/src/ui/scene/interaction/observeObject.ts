import type { Game } from '../../../game';
import { hasObservation } from '../../../core/education/residentOffers';
import type { SceneId } from '../../../core/types';
import { INTERACT_FACT_REGISTRY } from '../../../../../shared/education/questRules';
import { STREET_OBJECTS, type StreetObject } from '../../../core/voice/streetDialogue.mjs';
import type { SceneVoiceQueue } from '../voice/voiceQueue';

/** Called from the existing successful arrival transaction, never from menu creation or re-layout.
 * A voluntary inspection is still useful without a quest. Only an active matching step emits a fact. */
export function observeObject(
  game: Game, voice: SceneVoiceQueue, object: string,
  feedback: (en: string, zh: string) => void,
  map: SceneId, activeStepOnly = false,
): void {
  if (!Object.hasOwn(STREET_OBJECTS, object)) return;
  const fact = INTERACT_FACT_REGISTRY.find(entry => entry.target === object && entry.key.endsWith(':observe')
    && entry.maps !== '*' && entry.maps.includes(map));
  const current = fact && hasObservation(game.content, game.s, map, fact.key);
  if (activeStepOnly && !current) return;
  const line = voice.speakAlternating(object, STREET_OBJECTS[object as StreetObject]);
  feedback(line.en, line.zh);
  if (fact && current) {
    void game.emit({ type: 'interact', key: fact.key });
  }
}
