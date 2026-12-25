/**
 * 57 号 §4.1「动作兼容公共表」（M2-4.1.d / C13 / S8-rules）：角色此刻在做什么 → 能用哪些步态，只有这一张表。
 *
 * 规则（57 号 §4.1 原文 + 用户已批准）：
 * - 自由移动（free）：walk / run / skip 都行；
 * - 固定双手的购物车 / 补货车（cart / trolley）：两只手都握着车把，蹦跳的摆臂做不出来 → 禁 skip；开着 Skip 偏好时这一程
 *   的有效步态降到合法的 walk（想跑照跑 run）。全局 MoveSession.style 的偏好不动——车还回去（setAction('free')）就恢复；
 * - 乘车 / 坐姿 / 卧床（ride / seat / lie）：锁自由移动（姿态锁由场景 setLocked 做，表里把「不能走」写明，不让约束散落在场景里）；
 * - 方向盘 / 托盘 / 持伞（wheel / tray / umbrella）：按既有动作的合法范围——目前没有握点约束步态的证据，三种步态照旧，
 *   不一律禁（要限制必须有实际握点约束证据）；
 * - 宠物游泳 / 表面附着走物种策略（core/scene/petSpecies.ts），不在这张表的步态里。
 *
 * 消费方：PlayerWalker.setMoveAction 按这张表约束（地图 lane 在拿车 / 还车时调）；渲染侧（55 号）只读有效步态（walker.gait）
 * 和真实 trace——禁止在渲染器里偷偷切动画而世界相位仍是 skip。
 */
import type { GaitKind } from './gait';

export type MoveAction = 'free' | 'cart' | 'trolley' | 'ride' | 'seat' | 'lie' | 'wheel' | 'tray' | 'umbrella';

/** PlayerWalker 的步态约束：free = 不限；no_skip = 禁蹦跳（偏好保留，解除后恢复） */
export type GaitConstraint = 'free' | 'no_skip';

export interface ActionGaitRule {
  /** 这个动作下允许的步态（空数组 = 不能自由移动） */
  readonly allowed: readonly GaitKind[];
  /** 想要的步态不被允许时换成什么（null = 换不了：要么本来全允许，要么根本不能走） */
  readonly degradeTo: GaitKind | null;
  /** 自由移动被锁（乘车 / 坐 / 卧）：场景用姿态锁落实，这里只是把事实写进表 */
  readonly locksLocomotion: boolean;
  /** 为什么（审计和调试图层直接引用） */
  readonly reason: string;
}

const ALL_GAITS: readonly GaitKind[] = ['walk', 'run', 'skip'];
const FIXED_HANDS: ActionGaitRule = {
  allowed: ['walk', 'run'],
  degradeTo: 'walk',
  locksLocomotion: false,
  reason: '双手握车把：摆臂的蹦跳做不出来，想蹦跳的这一程改走路，偏好保留',
};
const LOCKED: ActionGaitRule = { allowed: [], degradeTo: null, locksLocomotion: true, reason: '锁自由移动：乘车 / 坐 / 卧期间不迈步' };
const UNRESTRICTED: ActionGaitRule = { allowed: ALL_GAITS, degradeTo: null, locksLocomotion: false, reason: '握点不约束步态：没有证据不一律禁' };

export const GAIT_COMPAT: Readonly<Record<MoveAction, ActionGaitRule>> = Object.freeze({
  free: { allowed: ALL_GAITS, degradeTo: null, locksLocomotion: false, reason: '自由移动：走 / 跑 / 蹦跳都行' },
  cart: FIXED_HANDS,
  trolley: FIXED_HANDS,
  ride: LOCKED,
  seat: LOCKED,
  lie: LOCKED,
  wheel: UNRESTRICTED,
  tray: UNRESTRICTED,
  umbrella: UNRESTRICTED,
});

/** 这个动作下某一种步态允不允许 */
export function gaitAllowed(action: MoveAction, gait: GaitKind): boolean {
  return GAIT_COMPAT[action].allowed.includes(gait);
}

/** 这个动作下实际能用的步态：想要的那个被禁就换成 degradeTo（没有可换的原样返回） */
export function effectiveGait(action: MoveAction, wanted: GaitKind): GaitKind {
  const rule = GAIT_COMPAT[action];
  if (rule.allowed.includes(wanted)) return wanted;
  return rule.degradeTo ?? wanted;
}

/** 动作 → PlayerWalker 的约束（固定双手 = no_skip，其余 free） */
export function gaitConstraintOf(action: MoveAction): GaitConstraint {
  return gaitAllowed(action, 'skip') ? 'free' : 'no_skip';
}

/** 固定双手的动作（推车 / 补货车）：手被占，不能蹦跳 */
export function isFixedHandsAction(action: MoveAction): boolean {
  return action === 'cart' || action === 'trolley';
}
