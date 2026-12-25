/**
 * 星光公交公司的通行策略（59 号 F01 收尾）：员工通道（售票柜台后面 / 车库一侧的后台）是员工门，能过的是公交员工。
 *
 * 公交公司没有购物车 / 放行许可之类的领域条件，这条策略登记的是公交自己的员工通行身份和员工门的说法
 * （员工门定义上自己写了文案时优先用门上的——文案只有一份，在 busCompanySceneDef 的门禁定义里，这里读同一份，不手抄第二份）。
 * 核心（mapRegistry.ts）不知道「公交公司」，只知道这张图有一条策略。
 * 只有纯数据：不 import 场景、不碰 DOM，也不依赖 mapRegistry 的运行时（只用它的类型），所以核心加载时登记它不会形成循环依赖。
 *
 * 59 号 §3.1「员工权限按工作地……不能挪用另一店在岗员工」：超市职员（market_staff）/ 银行职员（bank_staff）
 * 走到公交公司的员工门下是顾客，进不去；反过来公交的员工身份在别家店的门下同样不算数。
 */
import type { ActorPassProfile, GatePolicy } from '../mapRegistry';
import { BUS_COMPANY_DIRECTED_GATES } from '../bus_company/busCompanySceneDef';

/**
 * 公交员工的通行身份。公交公司今天没有实名居民职员（值班售票员是场景级的匿名人物，司机 / 售票员是玩家自己上岗），
 * 所以 npcSchedules.npcProfileFor 现在不会给出这个身份；登记它是为了「这家店自己的员工身份」有一个明确的名字——
 * 玩家经场景声明 role: 'employee' 过门照旧不受影响（那是调用方声明，不走通行身份）。
 */
export const BUS_STAFF_PROFILE: ActorPassProfile = 'bus_staff';

/** 员工门定义自己的文案（单一来源：busCompanySceneDef 的门禁表；策略只引用，不复制） */
const staffDoor = BUS_COMPANY_DIRECTED_GATES[0];

/** 星光公交公司的通行策略：由 mapRegistry 在加载时登记（registerGatePolicy） */
export const BUS_COMPANY_GATE_POLICY: GatePolicy = {
  mapId: 'bus_company',
  staffProfiles: [BUS_STAFF_PROFILE],
  // 员工门定义上没写文案时才用到的说法；今天那道门自己写了文案，这一句只是兜底（与门上同一句）
  staffOnlyMessage: {
    messageEn: staffDoor.messageEn ?? 'Only bus staff may go through the staff door.',
    messageZh: staffDoor.messageZh ?? '员工通道只有公交员工可以走哦！',
  },
};
