/** 步态候选和语音包使用同一个目录，跳步保留单词。 */
export const GAIT_LINES = {
  walk: [
    "Let's walk over there.",
    "I'm going to walk over.",
    "Let's take a little walk.",
    "I'm walking over now.",
  ],
  run: [
    "Let's run over there!",
    "I'm going to run fast!",
    'Watch me run!',
    "I'm running over now!",
  ],
  skip: ['Skip'],
};
export const WALK_A_LITTLE = "Let's walk a little.";
export const OUT_OF_BREATH = 'Out of breath';

export function registerMovement(r) {
  const gait = r.scope('movement', 'gait');
  for (const [name, lines] of Object.entries(GAIT_LINES)) {
    lines.forEach((line, i) => gait.say(lines.length === 1 ? name : name + '-' + (i + 1), line, { category: 'movement' }));
  }
  const stamina = r.scope('movement', 'stamina');
  stamina.say('out-of-breath', OUT_OF_BREATH, { category: 'movement' });
  stamina.say('walk-a-little', WALK_A_LITTLE, { category: 'movement' });
}
