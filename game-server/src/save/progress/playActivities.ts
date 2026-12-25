/**
 * 小游戏/心愿活动的确定性题目与证据重算（与 game-client/src/core/education/playActivities.ts、
 * mathgen.ts 中实际用到的活动模板保持相同随机序列与判定）。
 * 服务端按实例 id 重新算出题目和答案，核对玩家真实答案，绝不信任客户端自报结果。
 */
import type { ProgressActivityEvidenceInput } from '../../../../shared/save/progressIntents.ts';
import type { GameContent } from './content.ts';
import { EVIDENCE_ACTIVITY_IDS, MATH_TEMPLATE_IDS, contentItem, contentWord } from './content.ts';
import type { ActivityEvidenceRecord } from './learning.ts';
import { Rng } from './rng.ts';
import { ProgressIntentError } from './errors.ts';
import type { AnyRecord } from './state.ts';

export type PlayLevel = 'free' | 1 | 2 | 3;
export type PlayQuestMode = 'sharing' | 'bouquet' | 'sorting' | 'pairs' | 'treasure' | 'puzzle';
export type PlateMathKind = 'compare' | 'sub';

export function plateMathRound(kind: PlateMathKind, level: 1 | 2 | 3, rng: Rng): [number, number] {
  const max = level === 1 ? 10 : level === 2 ? 20 : kind === 'compare' ? 39 : 99;
  const first = rng.int(level === 3 ? 21 : 2, max);
  return [first, kind === 'compare' ? rng.int(1, max) : rng.int(1, first)];
}

export function plateMathAnswer(kind: PlateMathKind, counts: readonly [number, number]): number {
  return kind === 'compare' ? Math.sign(counts[0] - counts[1]) : counts[0] - counts[1];
}

export function sharingTargets(level: PlayLevel, alternate: boolean): readonly number[] {
  if (level === 1) return [2, 2];
  if (level === 3) return alternate ? [4, 2, 3] : [2, 3, 4];
  return [4, 4, 4];
}

export function bouquetSequence(level: 1 | 2 | 3, rng: Rng): { target: string[]; cue: number } {
  const flowers = rng.shuffle(['rose', 'tulip', 'sunflower', 'lily', 'lavender', 'bluebell']);
  const [a, b, c] = flowers;
  if (level === 1) return { target: Array<string>(rng.int(3, 5)).fill(a), cue: 2 };
  if (level === 2) {
    return rng.chance(0.5)
      ? { target: [a, b, a, b, a], cue: 4 }
      : { target: [a, a, b, a, a, b], cue: 4 };
  }
  return { target: [a, b, c, a, b, c], cue: rng.int(3, 5) };
}

export function matchesSequence<T>(actual: readonly (T | null)[], expected: readonly T[]): boolean {
  return actual.length === expected.length && expected.every((item, index) => actual[index] === item);
}

export function routeNeighbors(cell: number): number[] {
  const row = Math.floor(cell / 4);
  const col = cell % 4;
  return [
    row > 0 ? cell - 4 : -1,
    row < 3 ? cell + 4 : -1,
    col > 0 ? cell - 1 : -1,
    col < 3 ? cell + 1 : -1,
  ].filter((value) => value >= 0);
}

export function petRoute(level: 1 | 2 | 3, rng: Rng): Set<number> {
  const candidates = rng.shuffle(Array.from({ length: 14 }, (_, index) => index + 1));
  const blocked = new Set<number>();
  for (const cell of candidates) {
    if (blocked.size >= level + 1) break;
    blocked.add(cell);
    const reached = new Set([0]);
    for (const next of reached) {
      for (const neighbor of routeNeighbors(next)) if (!blocked.has(neighbor)) reached.add(neighbor);
    }
    if (!reached.has(15)) blocked.delete(cell);
  }
  return blocked;
}

export function shuffledPieces(size: number, rng: Rng): number[] {
  const solved = Array.from({ length: size }, (_, index) => index);
  const pieces = rng.shuffle(solved);
  if (matchesSequence(pieces, solved)) [pieces[0], pieces[1]] = [pieces[1], pieces[0]];
  return pieces;
}

export function activityRng(id: string, stepIndex: number): Rng {
  return new Rng(`${id}:${stepIndex}`);
}

export interface SortThing {
  art: string;
  en: string;
  zh: string;
  kind: number;
  tall: boolean;
  color: string;
  shape?: 'round' | 'square' | 'tall';
}

export const SORT_THINGS: readonly SortThing[] = [
  { art: 'furn.teddy', en: 'Teddy Bear', zh: '小熊玩偶', kind: 0, tall: true, color: 'brown' },
  { art: 'furn.toy_phone', en: 'Toy Phone', zh: '小屋电话', kind: 0, tall: false, color: 'purple', shape: 'round' },
  { art: 'furn.toy_kitchen', en: 'Toy Kitchen', zh: '玩具厨房', kind: 0, tall: true, color: 'turquoise', shape: 'tall' },
  { art: 'furn.bookshelf', en: 'Bookshelf', zh: '书架', kind: 1, tall: true, color: 'brown', shape: 'tall' },
  { art: 'furn.wallshelf', en: 'Wall Shelf', zh: '墙面小架', kind: 1, tall: false, color: 'brown' },
  { art: 'furn.rainbow_desk', en: 'Desk', zh: '彩虹书桌', kind: 1, tall: true, color: 'pink' },
  { art: 'furn.flower', en: 'Flower', zh: '花朵', kind: 2, tall: false, color: 'pink' },
  { art: 'furn.plant', en: 'Plant', zh: '盆栽', kind: 2, tall: true, color: 'green' },
  { art: 'furn.bouquet_rack', en: 'Bouquet Rack', zh: '花束展示架', kind: 2, tall: true, color: 'orange' },
];

export function sortTargets(things: readonly SortThing[], tier: PlayLevel): number[] {
  return things.map((thing) => (tier === 2 ? (thing.tall ? 0 : 1) : tier === 3 ? (thing.tall ? (thing.kind === 0 ? 0 : 1) : 2) : thing.kind));
}

const FIND_LAYERS: Record<string, 'wall' | 'table' | 'floor'> = {
  'furn.wallshelf': 'wall',
  'furn.toy_phone': 'table',
  'furn.flower': 'table',
  'furn.bouquet_rack': 'table',
  'furn.teddy': 'floor',
  'furn.plant': 'floor',
  'furn.toy_kitchen': 'floor',
  'furn.bookshelf': 'floor',
  'furn.rainbow_desk': 'floor',
};

export interface FindSpot {
  side: number;
  layer: 'wall' | 'table' | 'floor';
  offset: number;
  front: boolean;
}

export function findSpots(arts: readonly string[]): FindSpot[] {
  const layers = arts.map((art) => FIND_LAYERS[art] ?? 'floor');
  const base = Math.max(0, layers.indexOf('wall')) % 3;
  const floorTaken = [0, 0, 0];
  let table = 0;
  let floor = 0;
  return layers.map((layer) => {
    if (layer === 'wall') return { side: base, layer, offset: 0.25, front: false };
    if (layer === 'table') return { side: (base + 1 + table++) % 3, layer, offset: 0.5, front: false };
    const side = (base + 1 + floor++) % 3;
    const n = floorTaken[side]++;
    return { side, layer, offset: n === 0 ? (side === base ? 0.75 : 0.25) : 0.75, front: n > 0 };
  });
}

export function pairDeck(tier: 1 | 2 | 3, rng: Rng): number[] {
  const cards = rng.shuffle([0, 1, 2, 3, 4, 5]).slice(0, [3, 4, 6][tier - 1]);
  return rng.shuffle([...cards, ...cards]);
}

export function treasureTargets(tier: 1 | 2 | 3, rng: Rng): string[] {
  return rng.shuffle(['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell']).slice(0, tier + 1);
}

export function sortingRound(tier: PlayLevel, rng: Rng, simplify = false): { things: SortThing[]; targets: number[] } {
  let things = rng.shuffle(SORT_THINGS);
  if (simplify) {
    const essentials = SORT_THINGS.filter((thing) => ['furn.teddy', 'furn.bookshelf', 'furn.plant'].includes(thing.art));
    things = rng.shuffle([...essentials, ...things.filter((thing) => !essentials.includes(thing)).slice(0, 2)]);
  }
  return { things, targets: sortTargets(things, tier) };
}

export function validActivityProof(
  mode: PlayQuestMode,
  tier: 1 | 2 | 3,
  questId: string,
  stepIndex: number,
  values: readonly (string | number)[],
  flower?: string,
): boolean {
  const rng = activityRng(questId, stepIndex);
  switch (mode) {
    case 'sharing':
      return matchesSequence(values, sharingTargets(tier, rng.chance(0.5)));
    case 'bouquet':
      return matchesSequence(values, bouquetSequence(tier, rng).target.map((id) => flower ?? id));
    case 'sorting':
      return matchesSequence(values, sortTargets(rng.shuffle(SORT_THINGS), tier));
    case 'treasure':
      return matchesSequence(values, treasureTargets(tier, rng));
    case 'puzzle': {
      const size = [4, 9, 12][tier - 1];
      if (!values.length || values.length % 2 || values.length > 200) return false;
      if (!values.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < size)) return false;
      const swaps = values as number[];
      const pieces = shuffledPieces(size, rng);
      for (let i = 0; i < swaps.length; i += 2) {
        const [from, to] = [swaps[i], swaps[i + 1]];
        [pieces[from], pieces[to]] = [pieces[to], pieces[from]];
      }
      return pieces.every((piece, index) => piece === index);
    }
    case 'pairs': {
      const deck = pairDeck(tier, rng);
      if (values.length !== deck.length || new Set(values).size !== deck.length) return false;
      if (!values.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < deck.length)) return false;
      const pairs = values as number[];
      return pairs.every((index, i) => i % 2 === 1 || deck[index] === deck[pairs[i + 1]]);
    }
  }
  return false;
}

export function validFreeActivityProof(
  mode: PlayQuestMode,
  tier: 1 | 2 | 3,
  instanceId: string,
  values: readonly (string | number)[],
): boolean {
  if (mode === 'sorting') return matchesSequence(values, sortingRound(tier, activityRng(instanceId, 0), tier === 1).targets);
  return validActivityProof(mode, tier, instanceId, 0, values);
}

export function validRoute(tier: 1 | 2 | 3, instanceId: string, cells: readonly number[]): boolean {
  const blocked = petRoute(tier, activityRng(instanceId, 0));
  let cell = 0;
  for (const next of cells) {
    if (!Number.isInteger(next) || !routeNeighbors(cell).includes(next) || blocked.has(next)) return false;
    cell = next;
  }
  return cell === 15;
}

import { outfitMemoryRound } from '../../../../shared/education/outfitMemory.ts';

export type FindShape = 'round' | 'square' | 'tall';
export type FindRelation = 'left' | 'right' | 'next' | 'behind' | 'front';

export interface FindProp {
  art: string;
  id: string;
  en?: string;
  zh?: string;
  color?: string;
  shape?: FindShape;
  toy: boolean;
  plant: boolean;
  spot: FindSpot;
}

export const FIND_CHAIR_ASSET = 'furn.cloud_chair';
export const FIND_EXTRA_PROPS: readonly { art: string; id: string; color: string; shape?: FindShape }[] = [
  { art: FIND_CHAIR_ASSET, id: 'cloud_chair', color: 'blue', shape: 'square' },
  { art: 'item.dress_red', id: 'dress_red', color: 'red' },
];

export type FindQuestion =
  | { kind: 'name'; answer: number }
  | { kind: 'side'; answer: number }
  | { kind: 'plants'; answers: number[] }
  | { kind: 'color'; answer: number; color: string }
  | { kind: 'shape'; answer: number; shape: FindShape }
  | { kind: 'relation'; answer: number; target: number; relation: FindRelation }
  | { kind: 'count'; answer: number }
  | { kind: 'place'; side: 0 | 2; count: number };

export const findDepth = (spot: FindSpot): number => (spot.layer === 'wall' ? 0 : spot.layer === 'table' ? 1 : 2);

function relationHolds(props: readonly FindProp[], index: number, target: number, relation: FindRelation): boolean {
  if (index === target) return false;
  const here = props[index].spot;
  const there = props[target].spot;
  if (relation === 'behind' || relation === 'front') {
    if (here.side !== there.side) return false;
    const step = relation === 'behind' ? -1 : 1;
    const depth = findDepth(there);
    const nearest = [0, 1, 2].find(
      (d) => (step < 0 ? d < depth : d > depth) && props.some((p) => p.spot.side === there.side && findDepth(p.spot) === d),
    );
    return nearest !== undefined && findDepth(here) === nearest;
  }
  if (here.layer !== there.layer) return false;
  if (relation === 'next') return Math.abs(here.side - there.side) === 1;
  const step = relation === 'left' ? -1 : 1;
  let nearest = -1;
  for (let side = there.side + step; side >= 0 && side <= 2; side += step) {
    if (props.some((p) => p.spot.layer === there.layer && p.spot.side === side)) {
      nearest = side;
      break;
    }
  }
  return here.side === nearest;
}

const FIND_KINDS: Record<1 | 2 | 3, readonly FindQuestion['kind'][]> = {
  1: ['name', 'color', 'shape', 'count', 'place'],
  2: ['side', 'relation', 'count', 'color'],
  3: ['plants', 'relation', 'count', 'shape'],
};
const FIND_RELATIONS: Record<1 | 2 | 3, readonly FindRelation[]> = {
  1: ['left', 'right', 'next'],
  2: ['left', 'right', 'next'],
  3: ['left', 'right', 'next', 'behind', 'front'],
};
const COUNT_RANGE: Record<1 | 2 | 3, readonly [number, number]> = { 1: [1, 5], 2: [3, 8], 3: [1, 10] };

export function findRoom(level: PlayLevel, instanceId: string): { things: SortThing[]; props: FindProp[]; question: FindQuestion } {
  const lv: 1 | 2 | 3 = level === 'free' ? 1 : level;
  const rng = activityRng(instanceId, 0);
  const things = rng.shuffle(SORT_THINGS);
  const spots = findSpots(things.map((thing) => thing.art));
  const props: FindProp[] = things.map((thing, i) => ({
    art: thing.art,
    id: thing.art.slice('furn.'.length),
    en: thing.en,
    zh: thing.zh,
    color: thing.color,
    shape: thing.shape,
    toy: thing.kind === 0,
    plant: thing.art === 'furn.plant' || thing.art === 'furn.flower',
    spot: spots[i],
  }));
  const base = things.findIndex((thing) => thing.art === 'furn.wallshelf') % 3;
  const [dress, chair] = FIND_EXTRA_PROPS;
  props.push({ art: dress.art, id: dress.id, color: dress.color, toy: false, plant: false, spot: { side: base, layer: 'floor', offset: 0.25, front: false } });
  props.push({ art: chair.art, id: chair.id, color: chair.color, shape: chair.shape, toy: false, plant: false, spot: { side: base, layer: 'floor', offset: 0.5, front: true } });

  const nameQuestion: FindQuestion = { kind: 'name', answer: rng.int(0, things.length - 1) };
  const uniqueBy = (key: (p: FindProp) => string | undefined): { answer: number; value: string }[] => {
    const groups = new Map<string, number[]>();
    props.forEach((p, i) => {
      const value = key(p);
      if (value) groups.set(value, [...(groups.get(value) ?? []), i]);
    });
    return [...groups].filter(([, list]) => list.length === 1).map(([value, list]) => ({ answer: list[0], value }));
  };
  const relationOptions: { target: number; relation: FindRelation; answer: number }[] = [];
  props.forEach((_, target) => {
    for (const relation of FIND_RELATIONS[lv]) {
      const matches = props.map((_, i) => i).filter((i) => relationHolds(props, i, target, relation));
      if (matches.length === 1) relationOptions.push({ target, relation, answer: matches[0] });
    }
  });

  let question: FindQuestion = nameQuestion;
  switch (rng.pick(FIND_KINDS[lv])) {
    case 'side':
      question = { kind: 'side', answer: rng.int(0, things.length - 1) };
      break;
    case 'plants':
      question = { kind: 'plants', answers: props.map((p, i) => (p.plant ? i : -1)).filter((i) => i >= 0) };
      break;
    case 'color': {
      const options = uniqueBy((p) => p.color);
      const picked = options.length ? rng.pick(options) : null;
      question = picked ? { kind: 'color', answer: picked.answer, color: picked.value } : nameQuestion;
      break;
    }
    case 'shape': {
      const options = uniqueBy((p) => (p.shape === 'round' ? 'round' : undefined));
      const picked = options.length ? rng.pick(options) : null;
      question = picked ? { kind: 'shape', answer: picked.answer, shape: 'round' } : nameQuestion;
      break;
    }
    case 'relation': {
      const picked = relationOptions.length ? rng.pick(relationOptions) : null;
      question = picked ? { kind: 'relation', ...picked } : nameQuestion;
      break;
    }
    case 'count': {
      const [lo, hi] = COUNT_RANGE[lv];
      question = { kind: 'count', answer: rng.int(lo, hi) };
      break;
    }
    case 'place':
      question = { kind: 'place', side: rng.pick([0, 2] as const), count: 2 };
      break;
    default:
      question = nameQuestion;
  }
  return { things, props, question };
}

export function validFindAnswer(level: PlayLevel, instanceId: string, answers: readonly (string | number)[]): boolean {
  const { props, question } = findRoom(level, instanceId);
  switch (question.kind) {
    case 'name':
    case 'side':
    case 'color':
    case 'shape':
    case 'relation':
    case 'count':
      return answers.length === 1 && answers[0] === question.answer;
    case 'plants':
      return matchesSequence(answers, question.answers);
    case 'place':
      return answers.length === question.count && new Set(answers).size === answers.length &&
        answers.every((index) => typeof index === 'number' && props[index]?.toy === true);
  }
  return false;
}

const FIND_RELATION_SKILL: Record<FindRelation, string> = {
  left: 'en.word.left',
  right: 'en.word.right',
  next: 'math.shape',
  behind: 'math.shape',
  front: 'math.shape',
};

function findQuestionInfo(content: GameContent, level: PlayLevel, instanceId: string): { skillId: string; questionIds: string[] } {
  const { props, question: q } = findRoom(level, instanceId);
  const skillOf = (prop: FindProp): string => {
    const words = prop.art.startsWith('furn.')
      ? (content.furniture.get(prop.id)?.words ?? [])
      : (contentItem(content, prop.id)?.words ?? []);
    const word = (Array.isArray(words) ? words : []).find((w: string) => !!contentWord(content, w));
    return word ? `en.word.${word}` : 'math.shape';
  };
  switch (q.kind) {
    case 'name':
    case 'side':
      return { skillId: skillOf(props[q.answer]), questionIds: [props[q.answer].id] };
    case 'plants':
      return { skillId: 'en.word.flower', questionIds: q.answers.map((i) => props[i].id) };
    case 'color':
      return { skillId: `en.word.${q.color}`, questionIds: [q.color] };
    case 'shape':
      return { skillId: 'en.word.circle', questionIds: ['circle'] };
    case 'relation': {
      const word = q.relation === 'left' || q.relation === 'right' ? q.relation : null;
      return {
        skillId: FIND_RELATION_SKILL[q.relation],
        questionIds: word ? [props[q.target].id, word] : [props[q.target].id],
      };
    }
    case 'count':
      return { skillId: 'math.count', questionIds: ['chair'] };
    case 'place': {
      const side = q.side === 0 ? 'left' : 'right';
      return { skillId: `en.word.${side}`, questionIds: [side] };
    }
    default:
      return { skillId: 'math.shape', questionIds: [] };
  }
}

function timeAnswer(rng: Rng, level: number): number {
  const hour = rng.int(1, 12);
  const minute = level === 0 ? 0 : level === 1 ? rng.pick([0, 30]) : rng.pick([5, 10, 15, 20, 25, 35, 40, 45, 50, 55]);
  return (hour % 12) * 60 + minute;
}

function plateAnswer(kind: PlateMathKind, tier: 1 | 2 | 3, rng: Rng): number {
  const counts = plateMathRound(kind, tier, rng);
  const answer = plateMathAnswer(kind, counts);
  return kind === 'compare' ? answer + 1 : answer;
}

function guideNpc(content: GameContent): AnyRecord | undefined {
  return content.npcs.get('mimi') ?? [...content.npcs.values()].find((npc) => npc.role === 'guide') ?? [...content.npcs.values()][0];
}

export function buildActivityEvidence(input: ProgressActivityEvidenceInput, content: GameContent, now: number): ActivityEvidenceRecord {
  if (!input || typeof input !== 'object') throw new ProgressIntentError('EVIDENCE_INPUT');
  const { activityId, instanceId } = input;
  if (typeof instanceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(instanceId)) throw new ProgressIntentError('EVIDENCE_ID');
  if (!(EVIDENCE_ACTIVITY_IDS as readonly string[]).includes(activityId)) throw new ProgressIntentError('EVIDENCE_ACTIVITY');
  if (!Number.isInteger(input.level) || input.level < 0 || input.level > 2) throw new ProgressIntentError('EVIDENCE_LEVEL');
  const answers = input.answers;
  if (!Array.isArray(answers) || answers.length > 200 || answers.some((a) => typeof a !== 'string' && typeof a !== 'number')) {
    throw new ProgressIntentError('EVIDENCE_ANSWERS');
  }
  let skillId = input.skillId;
  let questionIds = [...new Set(Array.isArray(input.questionIds) ? input.questionIds : [])];
  const tier = (input.level + 1) as 1 | 2 | 3;
  const rng = activityRng(instanceId, 0);
  const wrong = new ProgressIntentError('EVIDENCE_ANSWER', '这一局还没有真的完成');
  let units = 1;
  switch (activityId) {
    case 'sorting':
    case 'sharing':
    case 'pairs':
    case 'puzzle':
    case 'treasure':
    case 'bouquet': {
      if (!validFreeActivityProof(activityId, tier, instanceId, answers)) throw wrong;
      units =
        activityId === 'sharing'
          ? answers.reduce<number>((n, a) => n + (typeof a === 'number' ? a : 0), 0)
          : activityId === 'pairs'
            ? answers.length / 2
            : activityId === 'puzzle'
              ? [4, 9, 12][input.level]
              : answers.length;
      break;
    }
    case 'route':
      if (answers.some((a) => typeof a !== 'number') || !validRoute(tier, instanceId, answers as number[])) throw wrong;
      break;
    case 'find': {
      if (!validFindAnswer(tier, instanceId, answers)) throw wrong;
      const line = findQuestionInfo(content, tier, instanceId);
      skillId = line.skillId;
      questionIds = line.questionIds;
      break;
    }
    case 'clock': {
      if (skillId !== 'math.time' || answers.length !== 1 || answers[0] !== timeAnswer(rng, input.level)) throw wrong;
      break;
    }
    case 'plates': {
      const kind: PlateMathKind | null = skillId === 'math.compare' ? 'compare' : skillId === 'math.sub' ? 'sub' : null;
      if (!kind) throw new ProgressIntentError('EVIDENCE_SKILL');
      if (answers.length !== 1 || answers[0] !== plateAnswer(kind, tier, rng)) throw wrong;
      break;
    }
    case 'outfit': {
      const npc = content.npcs.get('princess') ?? guideNpc(content);
      const baseOutfit = (npc?.look?.outfit ?? {}) as Record<string, string>;
      const round = outfitMemoryRound(baseOutfit, content.raw.items.items ?? [], tier, rng);
      if (answers.length !== round.slots.length || round.slots.some((slot, i) => answers[i] !== round.target[slot])) throw wrong;
      units = round.slots.length;
      break;
    }
    case 'english':
      if (questionIds.length < 1 || questionIds.length > 4 || answers.length !== 1 || answers[0] !== 1) throw wrong;
      break;
  }
  const count = (value: unknown): number => Math.max(0, Math.min(99, Math.trunc(Number(value) || 0)));
  const skillOk =
    typeof skillId === 'string' &&
    (skillId.startsWith('en.word.')
      ? !!contentWord(content, skillId.slice('en.word.'.length))
      : skillId.startsWith('math.')
        ? (MATH_TEMPLATE_IDS as readonly string[]).includes(skillId.slice('math.'.length))
        : false);
  if (!skillOk) throw new ProgressIntentError('EVIDENCE_SKILL');
  if (
    questionIds.length > 12 ||
    questionIds.some((q) => typeof q !== 'string' || !(contentWord(content, q) || contentItem(content, q) || content.furniture.has(q) || (MATH_TEMPLATE_IDS as readonly string[]).includes(q)))
  ) {
    throw new ProgressIntentError('EVIDENCE_QUESTION');
  }
  const firstAttempt = count(input.misses) === 0 && count(input.hints) === 0;
  return {
    instanceId,
    at: now,
    activityId,
    skillId,
    questionIds,
    firstAttempt,
    correctCount: Math.max(0, Math.min(12, Math.round(units))),
    assisted: !firstAttempt,
  };
}
