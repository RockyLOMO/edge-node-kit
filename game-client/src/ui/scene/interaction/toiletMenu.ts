import { TOILET, type ToiletUse } from '../../../core/interaction/toilet';
import type { Game } from '../../../game';
import type { ObjectMenuConfig } from './objectActionMenu';

interface ToiletHost {
  targetId: string;
  x: number;
  y: number;
  languageMode: ObjectMenuConfig['languageMode'];
  audio: Pick<Game['audio'], 'pop' | 'toiletFlush' | 'click'>;
  seated: boolean;
  activity?: ToiletUse;
  listen(): void;
  /** Call done only after the local seat/occupancy transaction succeeds. */
  sit(activity: ToiletUse, done: () => void, actionId: 'pee' | 'poop'): void;
  flush(durationMs: number): void;
  stand(): void;
  speak(group: string, icon: string): void;
}

const choices = [
  { id: 'pee', icon: '💧', en: 'Pee', zh: '嘘嘘', variant: 'cream', activity: 'pee' },
  { id: 'poop', icon: '✨', en: 'Poop', zh: '便便', variant: 'cream', activity: 'pupu' },
  { id: 'flush', icon: '🌀', en: 'Flush', zh: '冲水', variant: 'purple' },
  { id: 'stand', icon: '😊', en: 'Stand Up', zh: '站起来', variant: 'pink' },
] as const;

/** Both rooms share the same action group IDs, labels, sound, timing and success boundary. */
export function buildToiletMenu(host: ToiletHost): ObjectMenuConfig {
  return {
    targetId: host.targetId, titleEn: TOILET.noun.en, titleZh: TOILET.noun.zh, icon: '🚽',
    languageMode: host.languageMode, worldX: host.x, worldY: host.y - TOILET.height / 2,
    worldWidth: TOILET.width, worldHeight: TOILET.height, onListenNoun: host.listen,
    actions: choices.filter(choice => choice.id !== 'stand' || host.seated).map(choice => ({
      ...choice,
      active: 'activity' in choice && host.seated && choice.activity === host.activity,
      onClick: () => {
        const announce = () => host.speak(choice.id, choice.icon);
        if ('activity' in choice) {
          host.sit(choice.activity, () => { host.audio.pop(); announce(); }, choice.id);
          return;
        }
        if (choice.id === 'flush') {
          host.flush(TOILET.flushMs);
          host.audio.toiletFlush();
        } else {
          host.stand();
          host.audio.click();
        }
        announce();
      },
    })),
  };
}
