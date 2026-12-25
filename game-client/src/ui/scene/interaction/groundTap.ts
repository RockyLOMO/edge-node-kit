/**
 * 49 号 §3：五张地图的地面入口共用的一步——单击照常走，双击把这次移动升级为跑。
 *
 * 每个场景自己 new 一个 GroundTapRecognizer（换场景自然断开）。拖拽、多指、滚轮、镜头移动、pointercancel、
 * 点到人物 / 物件 / 菜单 / 建筑时场景调它的 clear()：这些时候的「下一击」不能算双击。
 * 第一击立刻分派、不等第二击；第二击只升级意图，不会二次执行物件、二次进门、二次收费。
 */
import type { GaitKind } from '../../../core/scene/movement/gait';
import { GroundTapRecognizer, type GroundTap } from '../../../core/scene/movement/movementIntent';
import type { PlayerWalker, WalkDispatchStatus, WalkRequest } from '../../../core/scene/movement/actorMovement';
import { clientPointToLogical } from '../../interaction/landscapeViewport';

export type { GroundTap };
export { GroundTapRecognizer };

/** 指针类别：个别内核里 click 不是 PointerEvent，没有 pointerType，按鼠标算 */
export function pointerKind(e: MouseEvent | { pointerType?: string }): string {
  return (e as { pointerType?: string }).pointerType || 'mouse';
}

/**
 * 点击位置的视口逻辑像素（双击距离按它量）：舞台没旋转就是 client 坐标；竖屏旋转时 x = clientY、y = viewportW − clientX。
 * town / bank / 公交公司自己算舞台内的逻辑坐标，不走这里。
 */
export function logicalTapPoint(
  e: { clientX: number; clientY: number },
  viewport?: { rotationDeg: 0 | 90; viewportW: number } | null,
): { x: number; y: number } {
  if (!viewport || viewport.rotationDeg !== 90) return { x: e.clientX, y: e.clientY };
  return clientPointToLogical(e.clientX, e.clientY, { rotationDeg: 90, viewportW: viewport.viewportW, viewportH: 0, logicalW: 0, logicalH: 0 });
}

/**
 * 一次有效空地点按。dispatch 是这个场景单击地面的分派入口（第一击已经走完、需要重新分派时用的是同一个）。
 * speak：这次移动真的开始了才回调（步态、是不是双击想跑但体力不够），场景据此读一句英语。
 */
export function groundTap(
  walker: PlayerWalker,
  taps: GroundTapRecognizer,
  tap: GroundTap,
  dispatch: (req: WalkRequest) => WalkDispatchStatus,
  speak?: (gait: GaitKind, refused: boolean) => void,
): 'single' | 'double' {
  const kind = taps.tap(tap);
  if (kind === 'double') walker.runNow(dispatch);
  else dispatch({});
  if (walker.walking) speak?.(walker.gait, kind === 'double' && walker.runRefused);
  return kind;
}
