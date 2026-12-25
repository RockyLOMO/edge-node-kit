import type { Content } from '../content';
import type { FlowerId, Outfit, PlayQuestMode, Slot, Tier } from '../types';
import { FLOWER_IDS } from '../types';
import { Rng } from '../rng';
import { renderPattern } from './english';

export type PlayLevel = 'free' | Tier;

export type PlateMathKind = 'compare' | 'sub';

/** Counts are frozen for the round. Each group represents ten portions. */
export function plateMathRound(kind: PlateMathKind, level: Tier, rng: Rng): [number, number] {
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

export function givePortion(plates: readonly number[], total: number, plate: number, delta: 1 | -1): number[] {
  const current = plates[plate];
  if (current === undefined || current + delta < 0 || plates.reduce((sum, value) => sum + value, 0) + delta > total) return [...plates];
  return plates.map((value, index) => index === plate ? value + delta : value);
}

export function sharingComplete(plates: readonly number[], targets: readonly number[]): boolean {
  return plates.length === targets.length && targets.every((value, index) => plates[index] === value);
}

export function outfitMatches(actual: Outfit, expected: Outfit, slots: readonly Slot[]): boolean {
  return slots.every((slot) => actual[slot] === expected[slot]);
}

export function sortingComplete(positions: readonly number[], targets: readonly number[]): boolean {
  return positions.length === targets.length && targets.every((target, index) => positions[index] === target);
}

export function bouquetSequence(level: Tier, rng: Rng): { target: FlowerId[]; cue: number } {
  const flowers = rng.shuffle<FlowerId>(['rose', 'tulip', 'sunflower', 'lily', 'lavender', 'bluebell']);
  const [a, b, c] = flowers;
  if (level === 1) return { target: Array<FlowerId>(rng.int(3, 5)).fill(a), cue: 2 };
  if (level === 2) return rng.chance(0.5) ? { target: [a, b, a, b, a], cue: 4 } : { target: [a, a, b, a, a, b], cue: 4 };
  return { target: [a, b, c, a, b, c], cue: rng.int(3, 5) };
}

export function matchesSequence<T>(actual: readonly (T | null)[], expected: readonly T[]): boolean {
  return actual.length === expected.length && expected.every((item, index) => actual[index] === item);
}

export function routeNeighbors(cell: number): number[] {
  const row = Math.floor(cell / 4);
  const col = cell % 4;
  return [row > 0 ? cell - 4 : -1, row < 3 ? cell + 4 : -1, col > 0 ? cell - 1 : -1, col < 3 ? cell + 1 : -1].filter((value) => value >= 0);
}

export function petRoute(level: Tier, rng: Rng): Set<number> {
  const candidates = rng.shuffle(Array.from({ length: 14 }, (_, index) => index + 1));
  const blocked = new Set<number>();
  for (const cell of candidates) {
    if (blocked.size >= level + 1) break;
    blocked.add(cell);
    const reached = new Set([0]);
    for (const next of reached) for (const neighbor of routeNeighbors(next)) if (!blocked.has(neighbor)) reached.add(neighbor);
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

export function activityRng(questId: string, stepIndex: number): Rng {
  return new Rng(`${questId}:${stepIndex}`);
}

/**
 * 找物房间里的 9 件东西。43 号 H13 / H22：每件东西带上「画面里真实看得见」的颜色和形状标签——
 * 颜色取主体填充色（小熊 #E5AE78 棕色、玩具厨房 #2DD4BF 青绿、盆栽叶子绿色……），
 * 形状只标一眼能认出的：circle / ellipse 画的记 round，方盒子记 square，竖长的家具记 tall。
 */
export const SORT_THINGS = [
  { art: 'furn.teddy', en: 'Teddy Bear', zh: '小熊玩偶', kind: 0, tall: true, color: 'brown' },
  { art: 'furn.toy_phone', en: 'Toy Phone', zh: '小屋电话', kind: 0, tall: false, color: 'purple', shape: 'round' },
  { art: 'furn.toy_kitchen', en: 'Toy Kitchen', zh: '玩具厨房', kind: 0, tall: true, color: 'turquoise', shape: 'tall' },
  { art: 'furn.bookshelf', en: 'Bookshelf', zh: '书架', kind: 1, tall: true, color: 'brown', shape: 'tall' },
  { art: 'furn.wallshelf', en: 'Wall Shelf', zh: '墙面小架', kind: 1, tall: false, color: 'brown' },
  { art: 'furn.rainbow_desk', en: 'Desk', zh: '彩虹书桌', kind: 1, tall: true, color: 'pink' },
  { art: 'furn.flower', en: 'Flower', zh: '花朵', kind: 2, tall: false, color: 'pink' },
  { art: 'furn.plant', en: 'Plant', zh: '盆栽', kind: 2, tall: true, color: 'green' },
  { art: 'furn.bouquet_rack', en: 'Bouquet Rack', zh: '花束展示架', kind: 2, tall: true, color: 'orange' },
] as const;

export function sortTargets(things: readonly (typeof SORT_THINGS)[number][], tier: PlayLevel): number[] {
  return things.map((thing) => tier === 2 ? (thing.tall ? 0 : 1) : tier === 3 ? (thing.tall ? (thing.kind === 0 ? 0 : 1) : 2) : thing.kind);
}

/** 找物房间里每件东西落在哪一层：墙上的挂架、桌上的小东西、地上的家具 */
const FIND_LAYERS: Record<string, 'wall' | 'table' | 'floor'> = {
  'furn.wallshelf': 'wall', 'furn.toy_phone': 'table', 'furn.flower': 'table', 'furn.bouquet_rack': 'table',
  'furn.teddy': 'floor', 'furn.plant': 'floor', 'furn.toy_kitchen': 'floor', 'furn.bookshelf': 'floor', 'furn.rainbow_desk': 'floor',
};

export interface FindSpot {
  /** 落在左 / 中 / 右哪一侧（0、1、2）：二星题的英文提示（on the left / in the middle / on the right）说的就是这个 */
  side: number;
  layer: 'wall' | 'table' | 'floor';
  /** 在这一侧里的横向落点：0.25 偏左、0.5 正中、0.75 偏右 */
  offset: number;
  /** 同一侧第二件地上的东西：窄屏（每侧只放得下一列）时放到靠前的一排 */
  front: boolean;
}

/**
 * 找物房间里 9 件东西的落点。墙上那件先占一侧，三件桌上的东西每侧一件，
 * 地上的东西从它右边那一侧起轮流放、每侧最多两件。
 * 这样每个格子里最多一件东西：宽屏三层、每层每侧两个落点；窄屏四层、每层每侧一个落点——两种排法都不会互相压住。
 */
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

export function pairDeck(tier: Tier, rng: Rng): number[] {
  const cards = rng.shuffle([0, 1, 2, 3, 4, 5]).slice(0, [3, 4, 6][tier - 1]);
  return rng.shuffle([...cards, ...cards]);
}

export function treasureTargets(tier: Tier, rng: Rng): FlowerId[] {
  return rng.shuffle(FLOWER_IDS).slice(0, tier + 1);
}

export function validActivityProof(mode: PlayQuestMode, tier: Tier, questId: string, stepIndex: number, values: (string | number)[], flower?: FlowerId): boolean {
  const rng = activityRng(questId, stepIndex);
  switch (mode) {
    case 'sharing': return matchesSequence(values, sharingTargets(tier, rng.chance(0.5)));
    case 'bouquet': return matchesSequence(values, bouquetSequence(tier, rng).target.map((id) => flower ?? id));
    case 'sorting': return matchesSequence(values, sortTargets(rng.shuffle(SORT_THINGS), tier));
    case 'treasure': return matchesSequence(values, treasureTargets(tier, rng));
    case 'puzzle': {
      const size = [4, 9, 12][tier - 1];
      if (!values.length || values.length % 2 || values.length > 200) return false;
      if (!Array.from(values).every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < size)) return false;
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
      if (!Array.from(values).every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < deck.length)) return false;
      const pairs = values as number[];
      return pairs.every((index, i) => i % 2 === 1 || deck[index] === deck[pairs[i + 1]]);
    }
  }
}

/**
 * 43 号 H16：自由玩的一局也按「实例 id」固定随机数，这样规则核心可以重新算出同一局的题目、核对玩家的真实操作。
 * 整理玩具一星自由玩时房间里的东西是简化过的一组（见 sortingRound 的 simplify）。
 */
export function validFreeActivityProof(mode: PlayQuestMode, tier: Tier, instanceId: string, values: readonly (string | number)[]): boolean {
  if (mode === 'sorting') return matchesSequence(values, sortingRound(tier, activityRng(instanceId, 0), tier === 1).targets);
  return validActivityProof(mode, tier, instanceId, 0, [...values]);
}

/** 整理玩具这一局：房间里摆哪几件东西、各自该进哪个盒子。simplify = 一星自由玩时的简化组（三件必放的再加两件） */
export function sortingRound(tier: PlayLevel, rng: Rng, simplify = false): { things: (typeof SORT_THINGS)[number][]; targets: number[] } {
  let things = rng.shuffle(SORT_THINGS);
  if (simplify) {
    const essentials = SORT_THINGS.filter((thing) => ['furn.teddy', 'furn.bookshelf', 'furn.plant'].includes(thing.art));
    things = rng.shuffle([...essentials, ...things.filter((thing) => !essentials.includes(thing)).slice(0, 2)]);
  }
  return { things, targets: sortTargets(things, tier) };
}

/** 43 号 H16：走路线的一局——每一步都相邻、没踩到障碍物、最后真的走到终点（15 号格） */
export function validRoute(tier: Tier, instanceId: string, cells: readonly number[]): boolean {
  const blocked = petRoute(tier, activityRng(instanceId, 0));
  let cell = 0;
  for (const next of cells) {
    if (!Number.isInteger(next) || !routeNeighbors(cell).includes(next) || blocked.has(next)) return false;
    cell = next;
  }
  return cell === 15;
}

// ───────────────────── 搭配记忆（43 号 H16：题目和答案都从同一局随机数重新算出） ─────────────────────
export { outfitMemoryRound } from '../../../../shared/education/outfitMemory';

// ───────────────────── 找物房间的题目（43 号 H13 / H22） ─────────────────────
/**
 * 题目、方位几何和答案核对。界面和规则核心共用这一套：题目、答案、考点（skillId / questionIds）
 * 都按 (难度, 实例 id) 算出来，规则核心不听界面自报考点，只核对「这一局的真实答案」。
 */

export type FindShape = 'round' | 'square' | 'tall';
/** 方位关系：左边 / 右边 / 紧挨着 / 在……后面 / 在……前面 */
export type FindRelation = 'left' | 'right' | 'next' | 'behind' | 'front';

export interface FindProp {
  art: string;
  /** 家具 / 衣物在内容里的 id（证据的 questionIds 用） */
  id: string;
  /** 九件整理玩具自己的英文 / 中文名；椅子和红裙子没有这两项，按 id 从内容里取 */
  en?: string;
  zh?: string;
  /** 画面主体颜色对应的单词 id（skills.json 里真实存在的颜色词） */
  color?: string;
  shape?: FindShape;
  /** 是不是玩具（整理题「把两个玩具放到左边」用） */
  toy: boolean;
  /** 是不是花草（保留原来的「找出两件花草」题） */
  plant: boolean;
  spot: FindSpot;
}

export const FIND_CHAIR_ASSET = 'furn.cloud_chair';
/**
 * 房间里固定多放的两件：云朵椅和红裙子。H13 的「Find the object behind the chair」「Find the red item」
 * 要有真实看得见、全屋唯一的答案，所以这两件每局都在。颜色和形状同样取自真实画面。
 */
export const FIND_EXTRA_PROPS: readonly { art: string; id: string; color: string; shape?: FindShape }[] = [
  { art: FIND_CHAIR_ASSET, id: 'cloud_chair', color: 'blue', shape: 'square' },
  { art: 'item.dress_red', id: 'dress_red', color: 'red' },
];

export type FindQuestion =
  | { kind: 'name'; answer: number }
  /** 二星原题：找某件东西，并说出它在哪一侧（on the left / in the middle / on the right） */
  | { kind: 'side'; answer: number }
  /** 三星原题：找出两件花草 */
  | { kind: 'plants'; answers: number[] }
  /** 颜色：整间屋子里只有一件是这个颜色（Find the red item.） */
  | { kind: 'color'; answer: number; color: string }
  /** 形状：整间屋子里只有一件是圆的（Find the round object.） */
  | { kind: 'shape'; answer: number; shape: FindShape }
  /** 方位：相对 target 满足 relation 的只有一件（答案唯一） */
  | { kind: 'relation'; answer: number; target: number; relation: FindRelation }
  /** 数一数：图里有几把椅子（1–10） */
  | { kind: 'count'; answer: number }
  /** 摆一摆：把 count 个玩具放到 side 一侧（0 左边 / 2 右边） */
  | { kind: 'place'; side: 0 | 2; count: number };

/** 落点的深度（墙上 0、桌上 1、地上 2）：界面和题目用同一套几何 */
export const findDepth = (spot: FindSpot): number => (spot.layer === 'wall' ? 0 : spot.layer === 'table' ? 1 : 2);

/**
 * 方位关系按「哪一侧 × 哪一层」的格子算：宽屏时一侧是房间的三分之一，窄屏时一侧是一列——
 * 两种排法下同一个格子里的东西都在一起，所以左 / 右 / 紧挨着看的是侧，后面 / 前面看的是层。
 * 这里只判断「是不是在紧邻的那个格子里」，那一格里只有一件东西时才是唯一答案（findRoom 里再筛一遍）。
 */
function relationHolds(props: readonly FindProp[], index: number, target: number, relation: FindRelation): boolean {
  if (index === target) return false;
  const here = props[index].spot;
  const there = props[target].spot;
  if (relation === 'behind' || relation === 'front') {
    if (here.side !== there.side) return false;
    const step = relation === 'behind' ? -1 : 1;
    const depth = findDepth(there);
    const nearest = [0, 1, 2].find((d) => (step < 0 ? d < depth : d > depth) && props.some((p) => p.spot.side === there.side && findDepth(p.spot) === d));
    return nearest !== undefined && findDepth(here) === nearest;
  }
  if (here.layer !== there.layer) return false;
  if (relation === 'next') return Math.abs(here.side - there.side) === 1;
  const step = relation === 'left' ? -1 : 1;
  let nearest = -1;
  for (let side = there.side + step; side >= 0 && side <= 2; side += step) {
    if (props.some((p) => p.spot.layer === there.layer && p.spot.side === side)) { nearest = side; break; }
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
/** 数椅子：三星覆盖计划的 1–10，低星从少到多 */
const COUNT_RANGE: Record<1 | 2 | 3, readonly [number, number]> = { 1: [1, 5], 2: [3, 8], 3: [1, 10] };

/**
 * 找物房间的一局：摆哪些东西、椅子和红裙子落在哪、这一局问什么，全部由 (难度, 实例 id) 决定。
 * 方位题只从「答案唯一」的组合里出，不会要求看不见或够不着的东西。
 */
export function findRoom(level: PlayLevel, instanceId: string): { things: (typeof SORT_THINGS)[number][]; props: FindProp[]; question: FindQuestion } {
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
    shape: 'shape' in thing ? thing.shape : undefined,
    toy: thing.kind === 0,
    // 「找出两件花草」沿用原来的两件：盆栽和花瓶
    plant: thing.art === 'furn.plant' || thing.art === 'furn.flower',
    spot: spots[i],
  }));
  // 墙上那件在哪一侧，椅子和红裙子就放到哪一侧：那一侧地上只有一件东西（靠右），是全屋唯一还放得下的地方
  const base = things.findIndex((thing) => thing.art === 'furn.wallshelf') % 3;
  const [dress, chair] = FIND_EXTRA_PROPS;
  // 红裙子放在地上靠左的空位；椅子放在靠前的一排、对着桌上的东西——「椅子后面的东西」说的就是它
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
      // 形状题只问「圆圆的」（计划的句型是 Find the round object.），而且整间屋子里只有一件是圆的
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

/** H16 / H22：这一局的作答是否真的做对了（按实例 id 重新算出题目再核对） */
export function validFindAnswer(level: PlayLevel, instanceId: string, answers: readonly (string | number)[]): boolean {
  const { props, question } = findRoom(level, instanceId);
  switch (question.kind) {
    case 'name':
    case 'side':
    case 'color':
    case 'shape':
    case 'relation':
      return answers.length === 1 && answers[0] === question.answer;
    case 'plants':
      return matchesSequence(answers, question.answers);
    case 'count':
      return answers.length === 1 && answers[0] === question.answer;
    case 'place':
      return answers.length === question.count && new Set(answers).size === answers.length &&
        answers.every((index) => typeof index === 'number' && props[index]?.toy === true);
  }
}

/** 数椅子题的三个选项：正确答案和它相邻的两个数，位置按这一局固定（不会总是排在第一个） */
export function findCountOptions(level: PlayLevel, instanceId: string): number[] {
  const { question } = findRoom(level, instanceId);
  if (question.kind !== 'count') return [];
  const right = question.answer;
  const options = [right, Math.max(1, right - 1), Math.min(10, right + 1)].filter((value, i, list) => list.indexOf(value) === i);
  return new Rng(`${instanceId}:options`).shuffle(options);
}

const FIND_SIDE_EN = ['on the left', 'in the middle', 'on the right'];
const FIND_SIDE_ZH = ['左边', '中间', '右边'];
const FIND_RELATION_EN: Record<FindRelation, string> = { left: 'to the left of', right: 'to the right of', next: 'next to', behind: 'behind', front: 'in front of' };
const FIND_RELATION_ZH: Record<FindRelation, string> = { left: '左边', right: '右边', next: '旁边', behind: '后面', front: '前面' };
/** 词表里只有 left / right 两个方位词；旁边、后面、前面先记在空间分类（math.shape）名下 */
const FIND_RELATION_SKILL: Record<FindRelation, string> = { left: 'en.word.left', right: 'en.word.right', next: 'math.shape', behind: 'math.shape', front: 'math.shape' };
/** 找物题目实际用到的句型（skills.json 的 patterns）；分餐的「One for you and one for me.」同理。内容审计按它统计句型是不是真的被用到 */
export const FIND_PATTERN_IDS: readonly string[] = ['find_the', 'find_color', 'find_round', 'how_many', 'put_on_left', 'put_on_right'];
export const SHARING_PATTERN_ID = 'one_for_you_and_me';

export interface FindQuestionLine {
  en: string;
  zh: string;
  /** 这一局在练什么（证据的 skillId） */
  skillId: string;
  /** 题目涉及的内容 id（证据的 questionIds） */
  questionIds: string[];
  /** 摆一摆题：先示范摆上去的那件玩具（真实摆一次，也读一句），之后才轮到孩子自己摆 */
  demo?: { index: number; en: string; zh: string };
}

/** 这件东西的英文 / 中文名：九件整理玩具用 SORT_THINGS 自己的名字，椅子和红裙子按 id 从内容里取 */
export function findPropName(content: Content, prop: FindProp): { en: string; zh: string } {
  if (prop.en && prop.zh) return { en: prop.en, zh: prop.zh };
  const def = prop.art.startsWith('furn.') ? content.furniture.get(prop.id) : content.item(prop.id);
  return { en: def?.en ?? prop.id, zh: def?.zh ?? prop.id };
}

/**
 * 这一局题目怎么说（中英两行）、考点是什么。句型取自 skills.json 的 patterns，
 * 词表里没有的名词（电话、厨房、书架……）用整理玩具自己的名字，不另起第二张词表。
 */
export function findQuestionLine(content: Content, level: PlayLevel, instanceId: string): FindQuestionLine {
  const { props, question: q } = findRoom(level, instanceId);
  const name = (prop: FindProp): { en: string; zh: string } => {
    const text = findPropName(content, prop);
    return { en: text.en.toLowerCase(), zh: text.zh };
  };
  const say = (patternId: string, phrases: string[], fallback: string): string => {
    const pattern = content.pattern(patternId);
    return pattern ? renderPattern(pattern, phrases).sentence : fallback;
  };
  /** 这件东西对应要练的词：内容里挂了词就练那个词，没挂词的先记在分类名下 */
  const skillOf = (prop: FindProp): string => {
    const words = prop.art.startsWith('furn.') ? content.furniture.get(prop.id)?.words ?? [] : content.item(prop.id)?.words ?? [];
    const word = words.find((w) => !!content.word(w));
    return word ? `en.word.${word}` : 'math.shape';
  };
  switch (q.kind) {
    case 'name': {
      const text = name(props[q.answer]);
      return { en: say('find_the', [text.en], `Find the ${text.en}.`), zh: `找一找${text.zh}。`, skillId: skillOf(props[q.answer]), questionIds: [props[q.answer].id] };
    }
    case 'side': {
      const text = name(props[q.answer]);
      const side = props[q.answer].spot.side;
      // 中间的方位词词表里还没有（只有 left / right / under），题目先记在找到的那件东西的词名下
      return { en: `Find the ${text.en} ${FIND_SIDE_EN[side]}.`, zh: `找一找${FIND_SIDE_ZH[side]}的${text.zh}。`, skillId: skillOf(props[q.answer]), questionIds: [props[q.answer].id] };
    }
    case 'plants':
      return { en: 'Find two plants.', zh: '找出两件花草物品。', skillId: 'en.word.flower', questionIds: q.answers.map((i) => props[i].id) };
    case 'color': {
      const word = content.word(q.color);
      return { en: say('find_color', [q.color], `Find the ${q.color} item.`), zh: `找到${word?.zh ?? q.color}的物品。`, skillId: `en.word.${q.color}`, questionIds: [q.color] };
    }
    case 'shape':
      return { en: say('find_round', [], 'Find the round object.'), zh: '找到圆圆的物品。', skillId: 'en.word.circle', questionIds: ['circle'] };
    case 'relation': {
      const text = name(props[q.target]);
      const word = q.relation === 'left' || q.relation === 'right' ? q.relation : null;
      return {
        en: `Find the object ${FIND_RELATION_EN[q.relation]} the ${text.en}.`,
        zh: `找一找${text.zh}${FIND_RELATION_ZH[q.relation]}的东西。`,
        skillId: FIND_RELATION_SKILL[q.relation],
        questionIds: word ? [props[q.target].id, word] : [props[q.target].id],
      };
    }
    case 'count':
      return { en: say('how_many', ['chairs'], 'How many chairs are there?'), zh: '有几把椅子？', skillId: 'math.count', questionIds: ['chair'] };
    case 'place': {
      const side = q.side === 0 ? 'left' : 'right';
      const patternId = q.side === 0 ? 'put_on_left' : 'put_on_right';
      const toy = props.findIndex((prop) => prop.toy);
      const demoName = toy >= 0 ? name(props[toy]) : null;
      return {
        en: say(patternId, ['two toys'], `Put two toys on the ${side}.`),
        zh: `把两个玩具放到${q.side === 0 ? '左边' : '右边'}。`,
        skillId: `en.word.${side}`,
        questionIds: [side],
        demo: demoName ? {
          index: toy,
          en: say(patternId, [`the ${demoName.en}`], `Put the ${demoName.en} on the ${side}.`),
          zh: `看：先把${demoName.zh}放到${q.side === 0 ? '左边' : '右边'}。`,
        } : undefined,
      };
    }
  }
}
