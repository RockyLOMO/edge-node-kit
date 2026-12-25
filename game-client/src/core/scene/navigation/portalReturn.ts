/**
 * 建筑入口与室内出口成对门户返回记录（Doc 37 §9.3 & §10.2）。
 *
 * 玩家在二维小镇走向某栋建筑门口进入室内后，从室内出口离开回到小镇时，
 * 必须回到该建筑门前的合法门口锚点，而非每次重置到地图原点。
 */
export interface PortalReturnTarget {
  readonly returnScene: string;
  readonly buildingId: string;
  readonly x: number;
  readonly y: number;
  readonly zoneId?: string;
}

let pendingReturn: PortalReturnTarget | null = null;

/** 记录进入室内前在室外地图（如小镇）门口的成对返回锚点 */
export function setPortalReturnTarget(target: PortalReturnTarget): void {
  pendingReturn = { ...target };
}

/** 查看当前待消费的返回锚点（不消费） */
export function peekPortalReturnTarget(sceneId: string): PortalReturnTarget | null {
  if (!pendingReturn || pendingReturn.returnScene !== sceneId) return null;
  return pendingReturn;
}

/** 消费并返回对应场景的成对门口锚点 */
export function consumePortalReturnTarget(sceneId: string): PortalReturnTarget | null {
  if (!pendingReturn || pendingReturn.returnScene !== sceneId) return null;
  const out = pendingReturn;
  pendingReturn = null;
  return out;
}

/** 仅用于测试重置 */
export function clearPortalReturnTarget(): void {
  pendingReturn = null;
}
