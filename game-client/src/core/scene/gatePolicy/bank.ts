/**
 * 星光银行的通行策略（59 号 F01）：柜台后台通道是员工门，能过的是银行职员。
 *
 * 银行没有购物车 / 放行许可之类的领域条件，这条策略登记的是银行的员工通行身份和员工区的说法
 * （门禁定义上自己写了文案时优先用门上的）。核心（mapRegistry.ts）不知道「银行」，只知道这张图有一条策略。
 * 只有纯数据：不 import 场景、不碰 DOM，也不依赖 mapRegistry 的运行时（只用它的类型）。
 */
import type { ActorPassProfile, GatePolicy } from '../mapRegistry';

/**
 * 银行职员的通行身份（npcSchedules.npcProfileFor 在银行地图上给职员的就是它）。
 * 只在银行自己的门下算员工（59 号 §3.1）：超市职员的 market_staff 走到柜台后台通道是顾客，进不去。
 */
export const BANK_STAFF_PROFILE: ActorPassProfile = 'bank_staff';

/** 银行员工区的说法（与 bankSceneDef 的门禁定义同一句；门禁定义上没写文案时用） */
export const BANK_GATE_TEXT = {
  staffOnly: {
    messageEn: 'Only bank staff may go behind the counters.',
    messageZh: '柜台后面只有银行职员可以进哦！',
  },
} as const;

/** 星光银行的通行策略：由 mapRegistry 在加载时登记（registerGatePolicy） */
export const BANK_GATE_POLICY: GatePolicy = {
  mapId: 'bank',
  staffProfiles: [BANK_STAFF_PROFILE],
  staffOnlyMessage: BANK_GATE_TEXT.staffOnly,
};
