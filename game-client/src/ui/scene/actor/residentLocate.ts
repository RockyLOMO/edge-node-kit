/**
 * 大地图只读定位镜头（43 号 §14.4 / A4）：星光手机联系人详情的「Where? 在哪儿」动作。
 *
 * - 居民此刻就在当前地图上：只把镜头平滑移到他当前的真实位置（复用四角分区导航那套纯镜头移动），
 *   不传送人物、不加速、不改日程、不领奖；
 * - 居民在另一张地图（星光超市 / 星光银行）：只报告他在哪，不移镜头；
 * - 居民在自己家里（逻辑位置，没有可站立的真实位置）：只报告「在家」；时间线还没编译好：报 offline。
 * 这里不触发编译：手机 / 手册打开联系人时已经显式 prewarm 过。
 */
import type { Game } from '../../../game';
import { resolveHumanNpcId } from '../../../core/actor/humanNpcs';
import { worldClock } from '../../../core/scene/clock/worldClock';
import { isAtHome, residentStatus } from './residentStatus';
import { worldNpcs } from './worldNpcs';

export type LocateResidentResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'offline' | 'elsewhere'; readonly whereEn: string; readonly whereZh: string };

/** 场景登记的镜头移动：只给真实位置，场景自己用公共镜头能力平移过去 */
export type ResidentLocateHandler = (npcId: string, x: number, y: number) => void;

let listener: { readonly mapId: string; readonly handler: ResidentLocateHandler } | null = null;

/**
 * 场景挂载时登记「把镜头移到 (x, y)」；返回注销函数（场景卸载时调用）。
 * 同一时刻只有一张地图的场景在听（小镇是唯一会用到它的场景）。
 */
export function onResidentLocate(mapId: string, handler: ResidentLocateHandler): () => void {
  listener = { mapId, handler };
  return () => {
    if (listener?.handler === handler) listener = null;
  };
}

/** 此刻是哪张地图的场景在听定位请求（没有场景在听时为 null） */
export function locateListenerMapId(): string | null {
  return listener?.mapId ?? null;
}

/**
 * 请求把镜头移到某位居民此刻的真实位置。
 * 成功：已通知当前场景平移镜头，返回 { ok: true }；否则只报告他在哪（不移动任何东西）。
 */
export function requestLocateResident(game: Game, npcId: string, nowMs: number = worldClock.now()): LocateResidentResult {
  const id = resolveHumanNpcId(npcId);
  if (!id || !game.content.npcs.has(id)) return { ok: false, reason: 'offline', whereEn: 'Not in town', whereZh: '不是小镇居民' };
  const presence = worldNpcs.presence(id, nowMs);
  if (presence?.transit?.state === 'riding') {
    const status = residentStatus(id, nowMs)!;
    return { ok: false, reason: 'elsewhere', whereEn: status.whereEn, whereZh: status.whereZh };
  }
  const placement = presence?.placement;
  // 时间线还没编译好：没法说他在哪
  if (!placement) return { ok: false, reason: 'offline', whereEn: 'Not ready yet', whereZh: '还没有准备好' };
  // 在家是逻辑位置，没有可看的真实站位：只报告
  if (isAtHome(placement)) return { ok: false, reason: 'elsewhere', whereEn: 'At home', whereZh: '在家' };
  const mapId = placement.mapId ?? '';
  if (placement.kind !== 'offstage' && listener && listener.mapId === mapId) {
    listener.handler(id, placement.x, placement.y);
    return { ok: true };
  }
  // 在另一张地图（或当前没有场景在听）：只报告位置
  const st = residentStatus(id, nowMs);
  return { ok: false, reason: 'elsewhere', whereEn: st?.whereEn ?? '', whereZh: st?.whereZh ?? '' };
}
