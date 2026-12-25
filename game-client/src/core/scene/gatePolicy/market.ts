/**
 * 星光超市的通行策略（59 号 F01）：单向入口闸、收银出口小门、员工仓库门的领域条件和文案。
 *
 * 59 号 §3.1「门禁」行：通行条件从领域 adapter 返回，门禁核心（mapRegistry.ts）不知道购物车、放行许可，也不知道店名。
 * 这里只有纯数据和谓词函数：不 import 场景、不碰 DOM，也不依赖 mapRegistry 的运行时（只用它的类型），
 * 所以 mapRegistry 可以在加载时登记这条策略而不会形成循环依赖。
 *
 * 调用方（marketSimulation 与单测）把 hasCart / hasValidExitPermit / hasUnpaidItems 平铺在门禁上下文里；
 * 核心不认识这些字段，原样放进 GateActorContext.state 转交，由这里的谓词读取。
 * 优先沿用登记过的门禁提示与购物动作语音。
 */
import type { ActorPassProfile, DirectedGateDef, GateActorContext, GatePolicy, GateResult, GateRule } from '../mapRegistry';

/**
 * 超市职员的通行身份（npcSchedules.npcProfileFor 在超市地图上给职员的就是它）。
 * 只在超市自己的门下算员工（59 号 §3.1「不能挪用另一店在岗员工」）：银行职员走到超市仓库门是顾客，超市职员走到银行后台通道也是。
 */
export const MARKET_STAFF_PROFILE: ActorPassProfile = 'market_staff';

/** 超市门禁的全部说法：策略数据，核心不内置任何一家店的文案 */
export const MARKET_GATE_TEXT = {
  /** 逆着单向入口闸走回入口 */
  entryReverse: {
    messageEn: 'One-way gate! Please go to the checkout to leave.',
    messageZh: '这里是单向入口闸哦！请从收银台通道离开超市。',
  },
  /** 顾客没推购物车就要进购物区 */
  needCart: {
    messageEn: 'Please take a shopping cart first!',
    messageZh: '请先在入口车架借一辆购物车再进购物区哦！',
  },
  /** 从出口走廊逆行回购物区 */
  exitReverse: {
    messageEn: 'Please use the main entrance to shop again.',
    messageZh: '已结账出口不能逆行返回购物区哦！',
  },
  /** 车里还有未付款的商品，出口小门不放行 */
  payFirst: {
    messageEn: 'Please pay at the checkout first.',
    messageZh: '购物车里还有未付款商品，请先在收银台结账哦！',
  },
  /** 空车也没有放行许可：要找收银台放行 */
  emptyCartPass: {
    messageEn: 'Ask Leo at the checkout for an empty-cart pass!',
    messageZh: '空车离场请找收银台阿阳老板放行哦！',
  },
  parkCart: {
    messageEn: 'I\'ll park my cart here for a moment.',
    messageZh: '我先把购物车停在这里一会儿。',
  },
  returnTrolley: {
    messageEn: 'Restock Trolley. Put it away.',
    messageZh: '请先把补货车放回原处。',
  },
  /** 员工仓库门（门禁定义上没写文案时的说法） */
  staffOnly: {
    messageEn: 'This area is for staff only. Talk to Leo to work here!',
    messageZh: '这里是员工仓库区，先找阿阳老板入职才能进来哦！',
  },
  restroomMenOnly: {
    messageEn: 'This is the Men\'s Room. Girls please use the Women\'s Room on the right!',
    messageZh: '这里是男卫生间，女生请去右边的女卫生间哦！',
  },
  restroomWomenOnly: {
    messageEn: 'This is the Women\'s Room. Boys please use the Men\'s Room on the left!',
    messageZh: '这里是女卫生间，男生请去左边的男卫生间哦！',
  },
} as const;

/** 通行者平铺在门禁上下文里的超市领域状态（43 号起的调用方式） */
export interface MarketGateState {
  readonly hasCart?: boolean;
  readonly hasValidExitPermit?: boolean;
  readonly hasUnpaidItems?: boolean;
  readonly cartParked?: boolean;
  readonly hasRestockTrolley?: boolean;
  readonly companionGatePermit?: string;
  readonly visitCheckoutRequired?: boolean;
  readonly warehouseEvacuating?: boolean;
  /** 玩家外观性别：bodyType 'boy' → 'men'，其余 'women'（由 MarketSimulation 门禁上下文给出） */
  readonly playerGender?: 'men' | 'women';
}

const flag = (ctx: GateActorContext, key: keyof MarketGateState): boolean => ctx.state[key] === true;

/** 是不是推着购物车 */
export const hasCart = (ctx: GateActorContext): boolean => flag(ctx, 'hasCart');

/** 有没有有效的出口放行许可：已付款，或收银台给的空车放行。调用方直接给了通用许可字段（permit）时以它为准 */
export const hasExitPermit = (ctx: GateActorContext): boolean => ctx.permit ?? flag(ctx, 'hasValidExitPermit');

/** 购物车里有没有未付款的商品 */
export const hasUnpaidItems = (ctx: GateActorContext): boolean => flag(ctx, 'hasUnpaidItems');

/**
 * 超市自己的拒绝原因（策略的业务码；核心的 GateResult.code 接受任意字符串，不列举各家的业务码）。
 * 43 号起的值：入口闸要推车 NEED_CART、出口要先结账 PAY_FIRST。
 */
const deny = (code: string, text: { readonly messageEn: string; readonly messageZh: string }): GateResult => ({
  allowed: false,
  code,
  messageEn: text.messageEn,
  messageZh: text.messageZh,
});

/** 单向入口闸：谁都不能逆着走回入口（顾客、员工、NPC 一视同仁；方向先于其它条件判） */
export const marketEntryNoReverse: GateRule = (_gate, ctx) => (ctx.reverse ? deny('NO_REVERSE', MARKET_GATE_TEXT.entryReverse) : null);

/** 单向入口闸：顾客玩家要推着购物车才能进购物区（员工、NPC、宠物不受这条限制） */
export const marketEntryNeedsCart: GateRule = (_gate, ctx) =>
  ctx.actorKind === 'player' && ctx.role !== 'employee' && !hasCart(ctx) ? deny('NEED_CART', MARKET_GATE_TEXT.needCart) : null;

/** 收银出口小门：不能从出口走廊逆行回购物区 */
export const marketExitNoReverse: GateRule = (_gate, ctx) => (ctx.reverse ? deny('NO_REVERSE', MARKET_GATE_TEXT.exitReverse) : null);

/** 收银出口小门：玩家要有放行许可；没有的话按「车里还有没有没付款的商品」给两种说法（员工玩家也要许可） */
export const marketExitNeedsPermit: GateRule = (_gate, ctx) => {
  if (ctx.actorKind === 'npc') {
    return !flag(ctx, 'visitCheckoutRequired') || hasExitPermit(ctx)
      ? null : deny('PAY_FIRST', MARKET_GATE_TEXT.payFirst);
  }
  if (ctx.actorKind !== 'player' || (hasExitPermit(ctx) && !hasUnpaidItems(ctx))
    || (ctx.role === 'employee' && !hasUnpaidItems(ctx))) return null;
  return deny('PAY_FIRST', hasUnpaidItems(ctx) ? MARKET_GATE_TEXT.payFirst : MARKET_GATE_TEXT.emptyCartPass);
};

/** 这条规则只管哪类门禁：超市的两类门禁各有一组规则，按顺序判，第一条命中的拒绝就是结果 */
const companionPermit: GateRule = (gate, ctx) =>
  ctx.actorKind === 'pet' && 'companionGatePermit' in ctx.state && ctx.state.companionGatePermit !== gate.id
    ? { allowed: false, code: 'PET_WAIT_OWNER' } : null;

const staffLink: GateRule = (gate, ctx) =>
  (gate.id === 'gate_staff_link' || gate.id === 'gate_staff_entry') && hasUnpaidItems(ctx) ? deny('PAY_FIRST', MARKET_GATE_TEXT.payFirst) : null;

const restroomCart: GateRule = (gate, ctx) => {
  const inside = gate.inside ?? -1;
  if (ctx.actorKind !== 'player' || ctx.direction !== inside) return null;
  if (flag(ctx, 'hasRestockTrolley')) return deny('RETURN_TROLLEY', MARKET_GATE_TEXT.returnTrolley);
  if (hasCart(ctx) && !flag(ctx, 'cartParked')) return deny('PARK_CART', MARKET_GATE_TEXT.parkCart);
  return null;
};

const restroomGender: GateRule = (gate, ctx) => {
  if (ctx.actorKind !== 'player' || !gate.restroomGender) return null;
  const inside = gate.inside ?? -1;
  if (ctx.direction !== inside) return null;
  const gender = ctx.state.playerGender;
  if (gender !== 'men' && gender !== 'women') return null;
  if (gender === gate.restroomGender) return null;
  return deny('RESTROOM_GENDER', gate.restroomGender === 'men' ? MARKET_GATE_TEXT.restroomMenOnly : MARKET_GATE_TEXT.restroomWomenOnly);
};

const RULES: Readonly<Partial<Record<DirectedGateDef['kind'], readonly GateRule[]>>> = {
  one_way_entry: [marketEntryNoReverse, marketEntryNeedsCart, companionPermit],
  checkout_exit: [marketExitNoReverse, marketExitNeedsPermit, companionPermit],
  staff_only: [staffLink],
  restroom: [restroomGender, restroomCart],
};

/** 星光超市的通行策略：由 mapRegistry 在加载时登记（registerGatePolicy） */
export const MARKET_GATE_POLICY: GatePolicy = {
  mapId: 'supermarket',
  staffProfiles: [MARKET_STAFF_PROFILE],
  staffOnlyMessage: MARKET_GATE_TEXT.staffOnly,
  staffEvacuation: (gate, actor) => gate.id === 'gate_warehouse'
    && actor.actorKind === 'player' && flag(actor, 'warehouseEvacuating'),
  rules: RULES,
};
