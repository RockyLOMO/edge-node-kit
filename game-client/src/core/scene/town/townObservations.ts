import type { NavGrid } from '../../home/roomNav';
import type { LocalAnchor } from '../navigation/entityGeometry';
import { buildApproachCandidates } from '../navigation/spatialAnchors';
import type { TownPropDef, TownPropKind } from './townProps';

interface Observation {
  readonly anchor: 'approach' | 'inspect';
  readonly en?: string;
  readonly zh?: string;
  readonly icon: string;
}
const bed = { anchor: 'inspect', en: 'Bees love these bright flowers!', zh: '蜜蜂最喜欢这些鲜艳的小花啦！', icon: '🌸' } as const;

/** The same policy makes a target interactive and registers its observation stand.
 * Benches and the pond have a dedicated existing approach. Other props use the exposed edge. */
export const TOWN_OBSERVATIONS: Readonly<Partial<Record<TownPropKind, Observation>>> = {
  'town.bench': { anchor: 'approach', icon: '🪑' },
  'town.pond': { anchor: 'approach', en: 'Little ducks swim between the lotus leaves.', zh: '小鸭子在荷叶间游来游去。', icon: '💦' },
  'town.flowerbed.round': bed,
  'town.flowerbed.long': bed,
  'town.store_sign': { anchor: 'inspect', icon: '🪧' },
  'town.fountain': { anchor: 'inspect', en: 'The star fountain sparkles in the plaza.', zh: '星光喷泉在广场上一闪一闪的。', icon: '⛲' },
  'town.bin': { anchor: 'inspect', en: 'Keep our town tidy!', zh: '一起让小镇干干净净！', icon: '♻️' },
  'town.planter': { anchor: 'inspect', en: 'Pretty flowers in a wooden box.', zh: '木花箱里开满了漂亮的花。', icon: '🌷' },
  'town.wayfinding_sign': { anchor: 'inspect', en: 'Every arrow points to a real door.', zh: '每块指示牌都指向真实的门，走过去看看吧～', icon: '🪧' },
  'town.mailbox': { anchor: 'inspect', en: 'Letters for the family go in this little box.', zh: '这户人家的信都投进这个小信箱。', icon: '📮' },
  'town.mailbox_bank': { anchor: 'inspect', en: 'One mailbox for each home.', zh: '每户人家都有自己的信箱。', icon: '📮' },
};

/** The grid filters the candidate list first. The scene manifest checks the actual footprint
 * against all neighbours once their geometry is available, including props registered later. */
export function inspectionAnchors(prop: TownPropDef, grid: NavGrid): LocalAnchor[] {
  if (TOWN_OBSERVATIONS[prop.kind]?.anchor !== 'inspect') return [];
  const { x, y, solid, rx, ry } = prop;
  const front = ry ? ry + 22 : (solid ? solid.y + solid.h : 0) + 38;
  const side = (rx ?? (solid ? solid.w / 2 : 0)) + 25;
  return buildApproachCandidates({ x, y: y + front }, grid, [
    { x: x - side, y }, { x: x + side, y }, { x: x - side, y: y + front }, { x: x + side, y: y + front },
  ]).map(point => ({ id: 'inspect', kind: 'approach', point: { x: point.x - x, y: point.y - y },
    facing: point.y > y ? 'up' : point.x < x ? 'right' : 'left' }));
}
