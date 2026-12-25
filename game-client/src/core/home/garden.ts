/**
 * 魔法花园的纯规则与数据：花的种类、花圃的默认值与整理、花束订单的生成。
 * 不碰 DOM 和存储；界面（scenes/garden.ts）和画面（renderers/flowers.ts）都读这里。
 */
import type { Content } from '../content';
import { FLOWER_IDS, type FlowerId, type GardenPlot, type GardenRecord, type PlantStage } from '../types';
import { renderPattern } from '../education/english';
import { makeId, type Rng } from '../rng';

export interface FlowerSpec {
  id: FlowerId;
  zh: string;
  /** 英文单词（单数） */
  en: string;
  /** 英文复数 */
  plural: string;
  /** 花的颜色（英文单词 id，也是 skills.json 里的单词） */
  colorEn: string;
  colorZh: string;
  petal: string;
  deep: string;
  center: string;
}

export const FLOWERS: readonly FlowerSpec[] = [
  { id: 'rose', zh: '红玫瑰', en: 'rose', plural: 'roses', colorEn: 'red', colorZh: '红', petal: '#FB7185', deep: '#E11D48', center: '#FFE4E6' },
  { id: 'tulip', zh: '粉郁金香', en: 'tulip', plural: 'tulips', colorEn: 'pink', colorZh: '粉', petal: '#F472B6', deep: '#DB2777', center: '#FDF2F8' },
  { id: 'sunflower', zh: '黄向日葵', en: 'sunflower', plural: 'sunflowers', colorEn: 'yellow', colorZh: '黄', petal: '#FBBF24', deep: '#D97706', center: '#92400E' },
  { id: 'lily', zh: '白百合', en: 'lily', plural: 'lilies', colorEn: 'white', colorZh: '白', petal: '#FFFFFF', deep: '#C4B5FD', center: '#FDE047' },
  { id: 'daisy', zh: '白雏菊', en: 'daisy', plural: 'daisies', colorEn: 'white', colorZh: '白', petal: '#FFFFFF', deep: '#FCD34D', center: '#F59E0B' },
  { id: 'lavender', zh: '紫薰衣草', en: 'lavender sprig', plural: 'lavender sprigs', colorEn: 'purple', colorZh: '紫', petal: '#A78BFA', deep: '#7C3AED', center: '#DDD6FE' },
  { id: 'carnation', zh: '粉康乃馨', en: 'carnation', plural: 'carnations', colorEn: 'pink', colorZh: '粉', petal: '#FB7185', deep: '#DB2777', center: '#FBCFE8' },
  { id: 'bluebell', zh: '蓝风铃花', en: 'bluebell', plural: 'bluebells', colorEn: 'blue', colorZh: '蓝', petal: '#60A5FA', deep: '#2563EB', center: '#DBEAFE' },
];

/** 每个角色有几块花圃 */
export const PLOT_COUNT = 4;
/** 采一次摘到几朵 */
export const HARVEST_YIELD = 2;
/** 花篮里每种花最多存多少 */
export const MAX_FLOWERS = 999;
/** 花束订单会来找你的真实人类居民（Doc 37 §12.1 严格人类与动物分离） */
export const BOUQUET_NPCS: readonly string[] = ['lily', 'anna', 'princess', 'claire'];

export const flowerOf = (id: string | null | undefined): FlowerSpec | undefined => FLOWERS.find((f) => f.id === id);

/** 「N 朵红玫瑰」这样的中文说法 */
export function flowerZh(spec: FlowerSpec, count: number): string {
  return `${count} 朵${spec.zh}`;
}

/** 「3 red roses」这样的英文说法（数量大于 1 用复数） */
export function flowerEn(spec: FlowerSpec, count: number): string {
  return `${count} ${spec.colorEn} ${count > 1 ? spec.plural : spec.en}`;
}

export function defaultGarden(characterId: string): GardenRecord {
  return {
    characterId,
    plots: Array.from({ length: PLOT_COUNT }, (_, id) => ({ id, flower: null, stage: 0 as PlantStage })),
    flowers: flowerCounts(),
    bouquets: 0,
  };
}

export function flowerCounts(input: Partial<Record<FlowerId, unknown>> = {}): Record<FlowerId, number> {
  return Object.fromEntries(FLOWER_IDS.map((id) => [id, countOr0(input[id])])) as Record<FlowerId, number>;
}

const countOr0 = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(MAX_FLOWERS, Math.trunc(value))) : 0;

/**
 * 整理读出来的花园记录：永远是 4 块花圃，阶段在 0–3，有阶段就必须有花，数量是非负整数。
 * 这个功能上线之前存的档没有花园记录，补成默认值。
 */
export function normalizeGarden(input: Partial<GardenRecord> | null | undefined, characterId: string): GardenRecord {
  const plots = Array.isArray(input?.plots) ? input.plots : [];
  const flowers = (input?.flowers ?? {}) as Partial<Record<FlowerId, unknown>>;
  return {
    characterId,
    plots: Array.from({ length: PLOT_COUNT }, (_, id) => {
      const plot: Partial<GardenPlot> | undefined = plots[id];
      const stage = plot?.stage;
      const flower = flowerOf(plot?.flower)?.id ?? null;
      const grown = !!flower && typeof stage === 'number' && Number.isInteger(stage) && stage >= 1 && stage <= 3;
      return { id, flower: grown ? flower : null, stage: grown ? (stage as PlantStage) : 0 };
    }),
    flowers: flowerCounts(flowers),
    bouquets: typeof input?.bouquets === 'number' && Number.isFinite(input.bouquets) ? Math.max(0, Math.min(1_000_000_000, Math.trunc(input.bouquets))) : 0,
  };
}

export interface BouquetLine {
  flower: FlowerSpec;
  count: number;
}
export interface BouquetOrder {
  id: string;
  npc: string;
  /** 1 单色小花束 / 2 双色大花束 */
  tier: 1 | 2;
  lines: BouquetLine[];
  total: number;
}

/** 某一档花束里一种花最多要几朵 */
const maxCount = (tier: 1 | 2, index: number): number => (tier === 1 ? 4 : index === 0 ? 6 : 5);

/**
 * 生成一个花束订单。花篮里已有的花会被优先点到（数量不超过现有的），这样手头有花的孩子接了单马上能做；
 * 一朵都没有也没关系：订单里的花都能自己种出来，不会卡住。
 */
export function makeBouquetOrder(rng: Rng, tier: 1 | 2, stock: Partial<Record<FlowerId, number>> = {}): BouquetOrder {
  const line = (pool: readonly FlowerSpec[], index: number): BouquetLine => {
    const max = maxCount(tier, index);
    // 先看有没有「现有的数量够」的组合
    const affordable = pool.flatMap((flower) => {
      const have = countOr0(stock[flower.id]);
      return Array.from({ length: Math.max(0, Math.min(max, have) - 1) }, (_, i) => ({ flower, count: i + 2 }));
    });
    const pick = affordable.length ? rng.pick(affordable) : { flower: rng.pick(pool), count: rng.int(2, max) };
    return pick;
  };
  const shuffled = rng.shuffle(FLOWERS);
  const lines = [line(shuffled, 0)];
  if (tier === 2) lines.push(line(shuffled.filter((f) => f.id !== lines[0].flower.id), 1));
  return { id: makeId('gb'), npc: rng.pick(BOUQUET_NPCS), tier, lines, total: lines.reduce((n, l) => n + l.count, 0) };
}

/** 客人的英文心愿：单色花束 "I want 3 red roses, please!"；双色花束用 skills.json 里的 garden_pick 句型 */
export function bouquetSentence(order: BouquetOrder, content: Content): string {
  const parts = order.lines.map((l) => flowerEn(l.flower, l.count));
  if (parts.length < 2) return `I want ${parts[0]}, please!`;
  const pattern = content.pattern('garden_pick');
  return pattern ? renderPattern(pattern, parts).sentence : `I want ${parts[0]} and ${parts[1]}, please!`;
}

/** 中文提示：「3 朵红玫瑰 + 5 朵黄向日葵（共 8 朵）」 */
export function bouquetZh(order: BouquetOrder): string {
  return `${order.lines.map((l) => flowerZh(l.flower, l.count)).join(' + ')}（共 ${order.total} 朵）`;
}

/** 包一束花练到的内容：花名、颜色词和数数 */
export function bouquetSkillIds(order: BouquetOrder): string[] {
  const ids = order.lines.flatMap((l) => [`en.word.${l.flower.id}`, `en.word.${l.flower.colorEn}`]);
  return [...new Set([...ids, 'math.count'])];
}
