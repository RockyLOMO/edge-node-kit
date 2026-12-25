/**
 * 卧室 V3 床具、被子、枕头与睡姿统一控制器（M3）：
 * - 统一处理卧室内置大床（bedroom_bed）与任意已摆放床具（f_bed 等）；
 * - 避免瞬移、串床或残影，起床必定回到该张床旁边的安全落脚点；
 * - 支持单独点击/拖动被子盖上与掀开，以及轻调枕头方向；
 * - 支持拖主角上床睡觉与拖离床起床。
 */
import type { FurnitureDef, PlacedFurniture } from '../../core/types';
import { BUILT_IN_HOME_OBJECT_MAP, bedSleepSpec } from '../../core/home/homeObjects';
import type { SleepBedTarget } from '../../renderers/home/roomScene';

export interface BedTargetDescriptor {
  sleepBed: SleepBedTarget;
  wakePoint: { x: number; y: number };
  labelEn: string;
  labelZh: string;
}

/** 收集房间里全部可用床具（卧室内置大床 + 任意已摆放的 bed 家具） */
export function collectAllBeds(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
): BedTargetDescriptor[] {
  const out: BedTargetDescriptor[] = [];
  const builtinBed = BUILT_IN_HOME_OBJECT_MAP.get('bedroom_bed');
  if (builtinBed) {
    out.push({
      sleepBed: {
        id: builtinBed.id,
        centerX: builtinBed.bedCenterX ?? builtinBed.x,
        bottomY: builtinBed.y,
        pillowY: builtinBed.bedPillowY ?? builtinBed.y - 68,
        width: builtinBed.bedWidth ?? 78,
        quiltColor: builtinBed.quiltColor ?? '#C4B5FD',
        quiltStroke: builtinBed.quiltStroke ?? '#7C3AED',
      },
      wakePoint: { x: builtinBed.standX, y: builtinBed.standY },
      labelEn: 'Bed',
      labelZh: '卧室大床',
    });
  }

  for (const p of placed) {
    const def = defs.get(p.furnitureId);
    if (!def) continue;
    if (def.id !== 'bed' && !def.interactive.includes('sleep')) continue;
    const spec = bedSleepSpec(def, p, '#F472B6', '#DB2777');
    out.push({
      sleepBed: spec,
      wakePoint: { x: spec.centerX, y: Math.min(344, spec.bottomY + 18) },
      labelEn: def.en || 'Bed',
      labelZh: def.name,
    });
  }
  return out;
}

/** 根据释放世界坐标判断是否把主角拖到了某张床上 */
export function findBedAtPoint(
  worldPt: { x: number; y: number },
  beds: readonly BedTargetDescriptor[],
): BedTargetDescriptor | null {
  let best: BedTargetDescriptor | null = null;
  let bestDist = 66;
  for (const b of beds) {
    const bedMidY = (b.sleepBed.pillowY + b.sleepBed.bottomY) * 0.5;
    const d = Math.hypot(worldPt.x - b.sleepBed.centerX, worldPt.y - bedMidY);
    if (d < bestDist) {
      bestDist = d;
      best = b;
    }
  }
  return best;
}

/** 查出当前正在睡的床对应的安全起床停靠点（确保起床不瞬移到另一张床） */
export function wakePointForBed(
  bedId: string | null | undefined,
  beds: readonly BedTargetDescriptor[],
): { x: number; y: number } | null {
  if (!bedId) return null;
  const found = beds.find((b) => b.sleepBed.id === bedId);
  return found ? { ...found.wakePoint } : null;
}
