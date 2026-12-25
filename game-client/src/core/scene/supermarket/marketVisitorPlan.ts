import { worldClock } from '../clock/worldClock';
import { Rng } from '../../rng';
import { stop, type ScheduleStop } from '../actor/npcSchedules';

const ROUTES = [
  { id: 'V1', row: 'front', weight: 30, anchors: ['m_produce', 'm_grocery', 'm_dairy'] },
  { id: 'V2', row: 'cold', weight: 30, anchors: ['m_meat', 'm_seafood', 'm_produce'] },
  { id: 'V3', row: 'front', weight: 20, anchors: ['m_decor', 'm_dairy', 'm_grocery'] },
  { id: 'V4', row: 'front', weight: 20, anchors: ['m_grocery', 'm_produce'] },
] as const;

export interface MarketVisitor {
  readonly slot: number;
  readonly presetId: string;
  readonly routeId: string;
  readonly stops: readonly ScheduleStop[];
  readonly firstShelf: string;
  readonly queueSeconds: number;
}

export interface MarketVisitPlan {
  readonly visitors: readonly MarketVisitor[];
  readonly signature: string;
}

export function planMarketVisit(input: {
  dayKey: string;
  seconds: number;
  visitSeq: number;
  salt: number;
  presets: readonly string[];
  previous?: MarketVisitPlan;
}): MarketVisitPlan {
  const { dayKey, seconds, visitSeq, salt, presets, previous } = input;
  if (seconds < worldClock.settings.hours.supermarket.openMinute * 60 || seconds >= worldClock.settings.hours.supermarket.closeMinute * 60 - 60) return { visitors: [], signature: '' };
  const rng = new Rng(`market-visit/v2|${dayKey}|supermarket|${visitSeq}|${salt}`);
  const short = seconds >= worldClock.settings.hours.supermarket.closeMinute * 60 - 300;
  const draw = rng.next();
  const size = short ? 1 : draw < 0.25 ? 1 : draw < 0.80 ? 2 : 3;
  const available = rng.shuffle([...new Set(presets)]);
  const prior = new Set(previous?.visitors.map((v) => v.presetId));
  const firstUnused = available.findIndex((preset) => !prior.has(preset));
  if (firstUnused > 0) [available[0], available[firstUnused]] = [available[firstUnused], available[0]];
  const visitors: MarketVisitor[] = [];
  let firstRow: 'front' | 'cold' | undefined;
  for (const presetId of available.slice(0, size)) {
    const slot = visitors.length;
    const options = ROUTES.filter((route) => slot === 0
      ? route.id !== previous?.visitors[0]?.routeId
      : slot !== 1 || route.row !== firstRow);
    const weight = options.reduce((sum, route) => sum + route.weight, 0);
    let remaining = rng.next() * weight;
    const drawn = options.find((route) => (remaining -= route.weight) < 0) ?? options[0];
    const route = short ? ROUTES[previous?.visitors[0]?.routeId === 'V4' ? 0 : 3] : drawn;
    if (slot === 0) firstRow = route.row;
    const anchors: readonly string[] = short ? route.anchors.slice(0, 1) : route.anchors;
    visitors.push({
      slot, presetId, routeId: route.id, firstShelf: anchors[0],
      stops: anchors.map((at) => stop(at, 'browse', { dwell: rng.int(5, 10), facing: 'up' })),
      queueSeconds: rng.int(4, 8),
    });
  }
  return { visitors, signature: visitors.map(({ presetId, routeId }) => `${presetId}/${routeId}`).join('|') };
}

export function marketVisitorStops(visitor: MarketVisitor, queue = 'm_queue_1'): readonly ScheduleStop[] {
  return [
    stop('m_entry_in', 'leave', { map: 'supermarket', facing: 'right' }),
    stop('m_cart_rack', 'browse', { dwell: 3, facing: 'right' }),
    stop('m_gate', 'leave', { facing: 'right' }),
    ...visitor.stops,
    stop(queue, 'queue', { dwell: visitor.queueSeconds, facing: 'right' }),
    stop('m_pickup', 'queue', { dwell: 3, facing: 'up' }),
    stop('m_cart_return', 'leave', { dwell: 2, facing: 'up' }),
    stop('m_exit_out', 'leave', { facing: 'up' }),
  ];
}

export function marketVisitorTalk(id: string, activity?: string, anchorId?: string): { en: string; zh: string } | null {
  if (!id.startsWith('visitor:supermarket:')) return null;
  if (activity === 'queue') return { en: 'I’m in line.', zh: '我在排队。' };
  if (anchorId === 'm_produce') return { en: 'I’m picking fruit.', zh: '我在选水果。' };
  return { en: 'I’m shopping.', zh: '我在逛超市。' };
}
