/**
 * 逻辑横屏下的四方手势严格仲裁器（纯计算逻辑，可直接单测）。
 *
 * 采纳并固化补充建议 #2（S10 竖屏 90° 旋转下的四方手势冲突防线）：
 *   优先级：
 *   1. 就近菜单内点击 / 横滑翻页（绝对拦截冒泡，永不拖跑镜头）
 *   2. 命中可拖动物品 / 窗帘 / 被子且逻辑位移超死区（默认 9 CSS px）
 *   3. 牵手拖人物（命中主角或已开启牵手，且超牵手死区）
 *   4. 空白区域水平拖动世界镜头
 *
 * 所有方向和距离判断严格使用 landscapeViewport.clientDeltaToLogical 转换后的逻辑坐标差值，
 * 杜绝 S10 竖屏 90° CSS 旋转下把“滑菜单”当成“拖镜头”或把“拖物品”变成“切页”。
 */
import { clientDeltaToLogical } from '../../interaction/landscapeViewport';

export type GestureClaimKind = 'menu' | 'item_drag' | 'hand_hold' | 'camera_pan' | 'tap';

export interface GestureArbitrationInput {
  /** 指针起始时是否命中就近菜单 / 弹层按钮 */
  readonly insideMenu: boolean;
  /** 指针起始时是否命中可拖动物品（小物品 / 窗帘 / 被子 / 超市商品 / 布置模式家具） */
  readonly hitDraggableItem: boolean;
  /** 指针起始时是否命中主角（可牵手拖走） */
  readonly hitPlayerActor: boolean;
  /** 是否允许镜头平移（如全景小屋、全景超市、银行、二维小镇） */
  readonly allowCameraPan: boolean;
  /** 是否允许二维纵轴平移（如二维小镇，默认 false 保持水平主导判断） */
  readonly allowYPan?: boolean;
  /** 物理客户端位移 */
  readonly dxClient: number;
  readonly dyClient: number;
  /** 当前逻辑横屏旋转角（0 或 90） */
  readonly rotationDeg: 0 | 90;
  /** 物品拖拽死区（逻辑 CSS px，默认 9） */
  readonly itemDeadzonePx?: number;
  /** 镜头平移死区（逻辑 CSS px，默认 10） */
  readonly panDeadzonePx?: number;
}

export interface GestureArbitrationResult {
  readonly claim: GestureClaimKind;
  readonly logicalDx: number;
  readonly logicalDy: number;
  readonly distance: number;
  /** 菜单横滑翻页方向：-1 上一页（向右滑），+1 下一页（向左滑），0 未达切页阈值 */
  readonly menuSwipeDir: -1 | 0 | 1;
  /** 是否必须阻止事件冒泡到舞台/镜头层 */
  readonly stopPropagation: boolean;
}

/** Long-press pickup must remain deliberate, even after a drift and return. */
export const ITEM_HOLD_MS = 250;
export const ITEM_HOLD_SLOP = 6;
export const DEFAULT_ITEM_DRAG_DEADZONE = 9;
export const DEFAULT_CAMERA_PAN_DEADZONE = 10;
export const DEFAULT_MENU_SWIPE_THRESHOLD = 30;

export function arbitratePointerGesture(input: GestureArbitrationInput): GestureArbitrationResult {
  const { dx: logicalDx, dy: logicalDy } = clientDeltaToLogical(
    input.dxClient,
    input.dyClient,
    input.rotationDeg,
  );
  const distance = Math.hypot(logicalDx, logicalDy);
  const itemDeadzone = input.itemDeadzonePx ?? DEFAULT_ITEM_DRAG_DEADZONE;
  const panDeadzone = input.panDeadzonePx ?? DEFAULT_CAMERA_PAN_DEADZONE;

  // 优先级 1：菜单内点击 / 横滑翻页（绝对拦截，永不冒泡给镜头）
  if (input.insideMenu) {
    let menuSwipeDir: -1 | 0 | 1 = 0;
    if (Math.abs(logicalDx) >= DEFAULT_MENU_SWIPE_THRESHOLD && Math.abs(logicalDx) > Math.abs(logicalDy) * 1.25) {
      menuSwipeDir = logicalDx < 0 ? 1 : -1;
    }
    return {
      claim: 'menu',
      logicalDx,
      logicalDy,
      distance,
      menuSwipeDir,
      stopPropagation: true,
    };
  }

  // 优先级 2：命中可拖物品且超 8-10px 逻辑死区
  if (input.hitDraggableItem && distance >= itemDeadzone) {
    return {
      claim: 'item_drag',
      logicalDx,
      logicalDy,
      distance,
      menuSwipeDir: 0,
      stopPropagation: true,
    };
  }

  // 优先级 3：命中主角（牵手拖走）
  if (input.hitPlayerActor && distance >= itemDeadzone) {
    return {
      claim: 'hand_hold',
      logicalDx,
      logicalDy,
      distance,
      menuSwipeDir: 0,
      stopPropagation: true,
    };
  }

  // 优先级 4：空白区域平移世界镜头（线性场景水平主导，二维场景全向平移）
  if (
    input.allowCameraPan &&
    distance >= panDeadzone &&
    (input.allowYPan || Math.abs(logicalDx) >= Math.abs(logicalDy) * 0.7)
  ) {
    return {
      claim: 'camera_pan',
      logicalDx,
      logicalDy,
      distance,
      menuSwipeDir: 0,
      stopPropagation: false,
    };
  }

  return {
    claim: 'tap',
    logicalDx,
    logicalDy,
    distance,
    menuSwipeDir: 0,
    stopPropagation: false,
  };
}
