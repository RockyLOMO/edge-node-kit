/**
 * 秘密小屋统一交互状态机（纯状态迁移，零 DOM 依赖）。
 *
 * 状态分离原则：
 * - 手势周期（phase + interactionId + activePointerId）独立于附加姿态与容器开合；
 * - 每次新交互分配递增 interactionId，旧走近/异步回调在执行前核对令牌即可安全取消；
 * - 方向变化、pointercancel、切房或失焦统一走 cancelGesture 回滚预览而不破坏已保存状态。
 */
export type GesturePhase = 'idle' | 'pressed' | 'dragging' | 'approaching';

export interface InteractionState {
  phase: GesturePhase;
  interactionId: number;
  activePointerId: number | null;
  /** 点击拿起后再点目标（与拖拽等价的触控/键盘模式） */
  pickedItemId: string | null;
  /** 卧室衣柜门开合 */
  wardrobeOpen: boolean;
  /** 卧室玩具箱盖开合 */
  toyboxOpen: boolean;
  /** 卧室床被子盖上/掀开 */
  bedBlanketOn: boolean;
  /** 卧室床枕头左右轻调 */
  bedPillowSide: 'left' | 'right';
  /** 故事书当前翻到的页码（null = 未展开） */
  storyBookPage: number | null;
  /** 八音盒播放状态 */
  musicBoxPlaying: boolean;
}

export function createInteractionState(): InteractionState {
  return {
    phase: 'idle',
    interactionId: 0,
    activePointerId: null,
    pickedItemId: null,
    wardrobeOpen: false,
    toyboxOpen: false,
    bedBlanketOn: true,
    bedPillowSide: 'left',
    storyBookPage: null,
    musicBoxPlaying: false,
  };
}

/** 开启一次新交互并生成取消令牌（旧的未完成回调自动失效） */
export function beginInteraction(state: InteractionState, phase: GesturePhase = 'approaching'): {
  state: InteractionState;
  token: number;
} {
  const token = state.interactionId + 1;
  return {
    token,
    state: {
      ...state,
      phase,
      interactionId: token,
    },
  };
}

export function isTokenCurrent(state: InteractionState, token: number): boolean {
  return state.interactionId === token;
}

/** 取消进行中的手势/预览（如旋转、pointercancel、失焦），保留已提交容器与姿态状态 */
export function cancelActiveGesture(state: InteractionState): InteractionState {
  return {
    ...state,
    phase: 'idle',
    interactionId: state.interactionId + 1,
    activePointerId: null,
  };
}

/** 离开卧室/切换房间时清理所有临时开合与预览态 */
export function resetTransientOverlays(state: InteractionState): InteractionState {
  return {
    ...state,
    phase: 'idle',
    interactionId: state.interactionId + 1,
    activePointerId: null,
    pickedItemId: null,
    wardrobeOpen: false,
    toyboxOpen: false,
    storyBookPage: null,
  };
}

export function setPickedItem(state: InteractionState, instanceId: string | null): InteractionState {
  return { ...state, pickedItemId: instanceId };
}

export function toggleWardrobeOpen(state: InteractionState, next?: boolean): InteractionState {
  const wardrobeOpen = next !== undefined ? next : !state.wardrobeOpen;
  return {
    ...state,
    wardrobeOpen,
    storyBookPage: wardrobeOpen ? null : state.storyBookPage,
  };
}

export function toggleToyboxOpen(state: InteractionState, next?: boolean): InteractionState {
  return { ...state, toyboxOpen: next !== undefined ? next : !state.toyboxOpen };
}

export function toggleBedBlanket(state: InteractionState, next?: boolean): InteractionState {
  return { ...state, bedBlanketOn: next !== undefined ? next : !state.bedBlanketOn };
}

export function toggleBedPillowSide(state: InteractionState): InteractionState {
  return { ...state, bedPillowSide: state.bedPillowSide === 'left' ? 'right' : 'left' };
}
