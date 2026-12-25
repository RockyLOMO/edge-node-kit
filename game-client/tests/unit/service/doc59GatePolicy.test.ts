import { MARKET_EXTENTS, MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
/**
 * 59 号 F01：门禁核心只做通用判定（几何、关门、宠物、员工权限），领域条件与文案由各地点自己的通行策略登记。
 * 上半张表（BASELINE）里的每一行都先在重构前的代码上跑通过（59 号 §10「写完代码不等于验证」）：重构只搬家，不改结果。
 * 下半部分是新能力：策略登记、没有策略不放行、按地图分开的门禁运行态、核心源码里没有某家店的业务。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BANK_DIRECTED_GATES } from '../../../src/core/scene/bank/bankSceneDef';
import { BUS_COMPANY_DIRECTED_GATES } from '../../../src/core/scene/bus_company/busCompanySceneDef';
import { MARKET_DIRECTED_GATES } from '../../../src/core/scene/supermarket/marketCatalog';
import { BANK_GATE_POLICY } from '../../../src/core/scene/gatePolicy/bank';
import { BANK_STAFF_PROFILE } from '../../../src/core/scene/gatePolicy/bank';
import { BUS_COMPANY_GATE_POLICY } from '../../../src/core/scene/gatePolicy/busCompany';
import { MARKET_GATE_POLICY, MARKET_GATE_TEXT, MARKET_STAFF_PROFILE } from '../../../src/core/scene/gatePolicy/market';
import {
  checkGates,
  currentGateRevision,
  evaluateDirectedGate,
  gatePolicyOf,
  gateStateSnapshot,
  isGateOpen,
  isStaffPassProfile,
  isVenueStaffProfile,
  judgeDirectedGate,
  npcGateContext,
  pointInForbiddenStaffRegion,
  profileMayEnterStaffArea,
  registerGatePolicy,
  registeredGatePolicies,
  resetGateState,
  setGateOpen,
  unregisterGatePolicy,
  type ActorPassProfile,
  type DirectedGateDef,
  type GateActorContext,
  type GateCheckContext,
  type GateCheckResult,
  type GatePolicy,
  type GateRule,
} from '../../../src/core/scene/mapRegistry';

const marketGate = (id: string): DirectedGateDef => MARKET_DIRECTED_GATES.find((g) => g.id === id)!;
const entryGate = marketGate('gate_one_way_entry');
const checkoutGate = marketGate('gate_checkout_exit');
const warehouseGate = marketGate('gate_warehouse');
const restroomMenGate = marketGate('gate_restroom_men');
const restroomWomenGate = marketGate('gate_restroom_women');
const restroomMenOpen = MARKET_GATE_OPENINGS.gate_restroom_men;
const restroomWomenOpen = MARKET_GATE_OPENINGS.gate_restroom_women;
const bankGate = BANK_DIRECTED_GATES[0];
const busGate = BUS_COMPANY_DIRECTED_GATES[0];

const ALLOWED: GateCheckResult = { allowed: true };
type Ctx = GateCheckContext;
type Row = { name: string; gate: DirectedGateDef; from: { x: number; y: number }; to: { x: number; y: number }; ctx: Ctx; result: GateCheckResult };

const BASELINE: readonly Row[] = [
  // ── 超市单向入口闸 ──
  { name: '入口闸：顾客无车正向 → NEED_CART', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.before, to: MARKET_GATE_OPENINGS.gate_one_way_entry.after, ctx: { actorKind: 'player', role: 'customer', hasCart: false },
    result: { allowed: false, code: 'NEED_CART', messageEn: 'Please take a shopping cart first!', messageZh: '请先在入口车架借一辆购物车再进购物区哦！' } },
  { name: '入口闸：顾客有车正向 → 放行', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.before, to: MARKET_GATE_OPENINGS.gate_one_way_entry.after, ctx: { actorKind: 'player', role: 'customer', hasCart: true }, result: ALLOWED },
  { name: '入口闸：有车逆向 → NO_REVERSE', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.after, to: MARKET_GATE_OPENINGS.gate_one_way_entry.before, ctx: { actorKind: 'player', role: 'customer', hasCart: true },
    result: { allowed: false, code: 'NO_REVERSE', messageEn: 'One-way gate! Please go to the checkout to leave.', messageZh: '这里是单向入口闸哦！请从收银台通道离开超市。' } },
  { name: '入口闸：无车逆向也是 NO_REVERSE（方向先判）', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.after, to: MARKET_GATE_OPENINGS.gate_one_way_entry.before, ctx: { actorKind: 'player', hasCart: false }, result: { allowed: false, code: 'NO_REVERSE' } },
  { name: '入口闸：员工不用推车', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.before, to: MARKET_GATE_OPENINGS.gate_one_way_entry.after, ctx: { actorKind: 'player', role: 'employee' }, result: ALLOWED },
  { name: '入口闸：只给了 actorKind（没说角色）也按顾客算 → NEED_CART', gate: entryGate, from: { x: 420, y: 280 }, to: { x: 490, y: 290 }, ctx: { actorKind: 'player' }, result: { allowed: false, code: 'NEED_CART' } },
  { name: '入口闸：交点在门宽外（线段没真的过门）→ 放行', gate: entryGate, from: { x: 420, y: 390 }, to: { x: 490, y: 410 }, ctx: { actorKind: 'player', hasCart: true }, result: ALLOWED },
  { name: '入口闸：NPC 顾客正向放行、逆向 NO_REVERSE', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.before, to: MARKET_GATE_OPENINGS.gate_one_way_entry.after, ctx: npcGateContext('npc_pedestrian'), result: ALLOWED },
  { name: '入口闸：NPC 员工逆向同样 NO_REVERSE', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.after, to: MARKET_GATE_OPENINGS.gate_one_way_entry.before, ctx: npcGateContext('market_staff'), result: { allowed: false, code: 'NO_REVERSE' } },
  { name: '入口闸：宠物（入口闸不拦宠物）放行', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.before, to: MARKET_GATE_OPENINGS.gate_one_way_entry.after, ctx: { actorKind: 'pet' }, result: ALLOWED },
  { name: '入口闸：员工身份逆向仍 NO_REVERSE', gate: entryGate, from: MARKET_GATE_OPENINGS.gate_one_way_entry.after, to: MARKET_GATE_OPENINGS.gate_one_way_entry.before, ctx: { actorKind: 'player', role: 'employee' }, result: { allowed: false, code: 'NO_REVERSE' } },

  // ── 超市收银出口小门 ──
  { name: '出口小门：顾客没有放行许可 → PAY_FIRST（空车说法）', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: { actorKind: 'player', role: 'customer', hasValidExitPermit: false },
    result: { allowed: false, code: 'PAY_FIRST', messageEn: 'Ask Leo at the checkout for an empty-cart pass!', messageZh: '空车离场请找收银台阿阳老板放行哦！' } },
  { name: '出口小门：车里还有未付款商品 → PAY_FIRST（先结账说法）', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: { actorKind: 'player', role: 'customer', hasValidExitPermit: false, hasUnpaidItems: true },
    result: { allowed: false, code: 'PAY_FIRST', messageEn: 'Please pay at the checkout first.', messageZh: '购物车里还有未付款商品，请先在收银台结账哦！' } },
  { name: '出口小门：有放行许可 → 放行', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: { actorKind: 'player', role: 'customer', hasValidExitPermit: true }, result: ALLOWED },
  { name: '出口小门：有许可也 不能逆行 → NO_REVERSE', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.after, to: MARKET_GATE_OPENINGS.gate_checkout_exit.before, ctx: { actorKind: 'player', role: 'customer', hasValidExitPermit: true },
    result: { allowed: false, code: 'NO_REVERSE', messageEn: 'Please use the main entrance to shop again.', messageZh: '已结账出口不能逆行返回购物区哦！' } },
  { name: '出口小门：无未付商品的在岗员工可正向过门', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: { actorKind: 'player', role: 'employee' }, result: ALLOWED },
  { name: '出口小门：带未付商品的在岗员工仍需完成交易', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: { actorKind: 'player', role: 'employee', hasUnpaidItems: true }, result: { allowed: false, code: 'PAY_FIRST' } },
  { name: '出口小门：NPC 正向放行（不查许可）', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: npcGateContext('npc_pedestrian'), result: ALLOWED },
  { name: '出口小门：NPC 逆向 NO_REVERSE', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.after, to: MARKET_GATE_OPENINGS.gate_checkout_exit.before, ctx: npcGateContext('npc_pedestrian'), result: { allowed: false, code: 'NO_REVERSE' } },
  { name: '出口小门：宠物放行', gate: checkoutGate, from: MARKET_GATE_OPENINGS.gate_checkout_exit.before, to: MARKET_GATE_OPENINGS.gate_checkout_exit.after, ctx: { actorKind: 'pet' }, result: ALLOWED },

  // ── 超市员工仓库门 ──
  { name: '仓库门：顾客玩家 → STAFF_ONLY（超市默认说法，门上没写文案）', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: { actorKind: 'player', role: 'customer' },
    result: { allowed: false, code: 'STAFF_ONLY', messageEn: 'This area is for staff only. Talk to Leo to work here!', messageZh: '这里是员工仓库区，先找阿阳老板入职才能进来哦！' } },
  { name: '仓库门：员工玩家放行', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: { actorKind: 'player', role: 'employee' }, result: ALLOWED },
  { name: '仓库门：NPC 顾客 → STAFF_ONLY', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: npcGateContext('npc_pedestrian'),
    result: { allowed: false, code: 'STAFF_ONLY', messageEn: 'This area is for staff only. Talk to Leo to work here!' } },
  { name: '仓库门：超市员工 NPC 放行', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: npcGateContext('market_staff'), result: ALLOWED },
  // 59 号 §3.1（缺陷 6 更正）：员工权限只认这道门所在地图的策略。银行职员身份在超市的仓库门下是顾客——43 号起「任何一家店的员工身份都算员工」的并集判定已撤销
  { name: '仓库门：别家店的员工通行身份（银行职员）在超市不算员工 → STAFF_ONLY', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: npcGateContext('bank_staff'),
    result: { allowed: false, code: 'STAFF_ONLY', messageEn: 'This area is for staff only. Talk to Leo to work here!' } },
  { name: '仓库门：宠物在门外等（带等待锚点）', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: { actorKind: 'pet' },
    result: { allowed: false, code: 'PET_WAIT_OUTSIDE', messageEn: 'Your pet will wait right outside the door.', messageZh: '小宠物会乖乖在门外等你出来哦！', petWaitAnchor: MARKET_GATE_OPENINGS.gate_warehouse.petWait } },
  { name: '仓库门：反向（员工区往外走）规则相同：顾客仍被拦', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.before, to: MARKET_GATE_OPENINGS.gate_warehouse.after, ctx: { actorKind: 'player', role: 'customer' }, result: { allowed: false, code: 'STAFF_ONLY' } },
  { name: '仓库门：NPC 没给 profile（只说 actorKind）→ STAFF_ONLY', gate: warehouseGate, from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before, ctx: { actorKind: 'npc' }, result: { allowed: false, code: 'STAFF_ONLY' } },

  // ── 超市男女分卫双门（性别门禁 + 推车/补货车入门前停靠，离开不拦） ──
  { name: '男卫门：男生玩家放行', gate: restroomMenGate, from: restroomMenOpen.after, to: restroomMenOpen.before, ctx: { actorKind: 'player', playerGender: 'men' }, result: ALLOWED },
  { name: '女卫门：女生玩家放行', gate: restroomWomenGate, from: restroomWomenOpen.after, to: restroomWomenOpen.before, ctx: { actorKind: 'player', playerGender: 'women' }, result: ALLOWED },
  { name: '男卫门：女生玩家拒绝 RESTROOM_GENDER（带双语说法）', gate: restroomMenGate, from: restroomMenOpen.after, to: restroomMenOpen.before, ctx: { actorKind: 'player', playerGender: 'women' },
    result: { allowed: false, code: 'RESTROOM_GENDER', messageEn: MARKET_GATE_TEXT.restroomMenOnly.messageEn, messageZh: MARKET_GATE_TEXT.restroomMenOnly.messageZh } },
  { name: '女卫门：男生玩家拒绝 RESTROOM_GENDER（带双语说法）', gate: restroomWomenGate, from: restroomWomenOpen.after, to: restroomWomenOpen.before, ctx: { actorKind: 'player', playerGender: 'men' },
    result: { allowed: false, code: 'RESTROOM_GENDER', messageEn: MARKET_GATE_TEXT.restroomWomenOnly.messageEn, messageZh: MARKET_GATE_TEXT.restroomWomenOnly.messageZh } },
  { name: '男卫门：错性别在职员工玩家同样拒绝', gate: restroomMenGate, from: restroomMenOpen.after, to: restroomMenOpen.before, ctx: { actorKind: 'player', role: 'employee', playerGender: 'women' },
    result: { allowed: false, code: 'RESTROOM_GENDER' } },
  { name: '女卫门：错性别宠物也按宠物门外等（宠物先看宠物规则）或性别优先不穿透', gate: restroomWomenGate, from: restroomWomenOpen.after, to: restroomWomenOpen.before, ctx: { actorKind: 'pet', playerGender: 'men' },
    result: { allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: restroomWomenOpen.petWait } },
  { name: '男卫门：宠物在男卫门外等（带男卫等待锚点）', gate: restroomMenGate, from: restroomMenOpen.after, to: restroomMenOpen.before, ctx: { actorKind: 'pet' },
    result: { allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: restroomMenOpen.petWait } },
  { name: '女卫门：宠物在女卫门外等（带女卫等待锚点）', gate: restroomWomenGate, from: restroomWomenOpen.after, to: restroomWomenOpen.before, ctx: { actorKind: 'pet' },
    result: { allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: restroomWomenOpen.petWait } },

  { name: '男卫门：北向进入前须停购物车', gate: restroomMenGate, from: restroomMenOpen.after, to: restroomMenOpen.before, ctx: { actorKind: 'player', playerGender: 'men', hasCart: true },
    result: { allowed: false, code: 'PARK_CART' } },
  { name: '女卫门：北向进入前须归还补货车', gate: restroomWomenGate, from: restroomWomenOpen.after, to: restroomWomenOpen.before, ctx: { actorKind: 'player', playerGender: 'women', hasRestockTrolley: true },
    result: { allowed: false, code: 'RETURN_TROLLEY', messageEn: MARKET_GATE_TEXT.returnTrolley.messageEn } },
  { name: '女卫门：向南离开不因补货车或性别状态而阻挡', gate: restroomWomenGate, from: restroomWomenOpen.before, to: restroomWomenOpen.after, ctx: { actorKind: 'player', playerGender: 'men', hasRestockTrolley: true },
    result: ALLOWED },

  // ── 银行柜台后台通道 ──
  { name: '银行后台通道：玩家（场景只给 actorKind）→ STAFF_ONLY（银行说法）', gate: bankGate, from: { x: 800, y: 240 }, to: { x: 800, y: 210 }, ctx: { actorKind: 'player' },
    result: { allowed: false, code: 'STAFF_ONLY', messageEn: 'Only bank staff may go behind the counters.', messageZh: '柜台后面只有银行职员可以进哦！' } },
  { name: '银行后台通道：银行职员 NPC 放行', gate: bankGate, from: { x: 800, y: 240 }, to: { x: 800, y: 210 }, ctx: npcGateContext('bank_staff'), result: ALLOWED },
  { name: '银行后台通道：超市职员身份在银行不算员工 → STAFF_ONLY（银行说法）', gate: bankGate, from: { x: 800, y: 240 }, to: { x: 800, y: 210 }, ctx: npcGateContext('market_staff'),
    result: { allowed: false, code: 'STAFF_ONLY', messageEn: 'Only bank staff may go behind the counters.', messageZh: '柜台后面只有银行职员可以进哦！' } },
  { name: '银行后台通道：来客 NPC → STAFF_ONLY', gate: bankGate, from: { x: 800, y: 240 }, to: { x: 800, y: 210 }, ctx: npcGateContext('npc_pedestrian'),
    result: { allowed: false, code: 'STAFF_ONLY', messageZh: '柜台后面只有银行职员可以进哦！' } },
  { name: '银行后台通道：员工玩家放行', gate: bankGate, from: { x: 800, y: 240 }, to: { x: 800, y: 210 }, ctx: { actorKind: 'player', role: 'employee' }, result: ALLOWED },
  { name: '银行后台通道：员工区里往外走，来客同样被拦（双向门禁）', gate: bankGate, from: { x: 800, y: 210 }, to: { x: 800, y: 240 }, ctx: { actorKind: 'player' }, result: { allowed: false, code: 'STAFF_ONLY' } },
  { name: '银行后台通道：宠物放行（银行门不拦宠物）', gate: bankGate, from: { x: 800, y: 240 }, to: { x: 800, y: 210 }, ctx: { actorKind: 'pet' }, result: ALLOWED },

  // ── 公交公司员工门（这张地图没有登记通行策略：通用员工门规则 + 门上自己写的文案）──
  { name: '公交员工门：顾客玩家 → STAFF_ONLY（门上文案）', gate: busGate, from: { x: 575, y: 300 }, to: { x: 575, y: 270 }, ctx: { actorKind: 'player', role: 'customer' },
    result: { allowed: false, code: 'STAFF_ONLY', messageEn: 'Only bus staff may go through the staff door.', messageZh: '员工通道只有公交员工可以走哦！' } },
  { name: '公交员工门：在岗员工放行', gate: busGate, from: { x: 575, y: 300 }, to: { x: 575, y: 270 }, ctx: { actorKind: 'player', role: 'employee' }, result: ALLOWED },
  { name: '公交员工门：临时人物（普通来客）→ STAFF_ONLY', gate: busGate, from: { x: 575, y: 300 }, to: { x: 575, y: 270 }, ctx: { actorKind: 'npc', profile: 'npc_pedestrian', role: 'customer' },
    result: { allowed: false, code: 'STAFF_ONLY', messageZh: '员工通道只有公交员工可以走哦！' } },
  { name: '公交员工门：宠物在门外等', gate: busGate, from: { x: 575, y: 300 }, to: { x: 575, y: 270 }, ctx: { actorKind: 'pet' },
    result: { allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: { x: 586, y: 330 } } },
];

describe('59 门禁：现有门禁重构前后结果一致（同一输入 → 同样的放行 / 拦截 + 文案）', () => {
  for (const row of BASELINE) {
    it(`59 门禁: ${row.name}`, () => {
      const got = evaluateDirectedGate(row.gate, row.from, row.to, row.ctx);
      // 写全了文案的行按全等比；只写了 code 的行按包含比（文案由别的行钉住）
      expect(got).toMatchObject(row.result);
      if (row.result.allowed) expect(got).toEqual({ allowed: true });
    });
  }

  it('59 门禁: 一组门禁对一条折线逐段判定，返回第一道拦下的门', () => {
    // 入口 → 购物区 → 绕到收银台 → 出口：顾客有车、有许可，一路放行
    const lane = [MARKET_GATE_OPENINGS.gate_one_way_entry.after, { x: 700, y: 520 }, MARKET_GATE_OPENINGS.gate_checkout_exit.before, MARKET_GATE_OPENINGS.gate_checkout_exit.after];
    expect(checkGates(MARKET_DIRECTED_GATES, MARKET_GATE_OPENINGS.gate_one_way_entry.before, lane, { actorKind: 'player', role: 'customer', hasCart: true, hasValidExitPermit: true })).toBeNull();
    // 没有许可：在出口小门被拦
    expect(checkGates(MARKET_DIRECTED_GATES, MARKET_GATE_OPENINGS.gate_one_way_entry.before, lane, { actorKind: 'player', role: 'customer', hasCart: true })).toMatchObject({ allowed: false, code: 'PAY_FIRST' });
    // 没有车：第一道入口闸就被拦
    expect(checkGates(MARKET_DIRECTED_GATES, MARKET_GATE_OPENINGS.gate_one_way_entry.before, lane, { actorKind: 'player', role: 'customer' })).toMatchObject({ allowed: false, code: 'NEED_CART' });
  });
});

// ───────────────────── 新能力：策略登记、没有策略不放行、按地图分开的运行态 ─────────────────────

/** 仅测试用的门禁（59 号 §8 的假地点，不进正式路由） */
const staffGateOn = (mapId: string, over: Partial<DirectedGateDef> = {}): DirectedGateDef => ({
  id: 'fixture_staff_door',
  mapId,
  kind: 'staff_only',
  axis: 'y',
  linePos: 300,
  spanMin: 100,
  spanMax: 300,
  allowedDir: 0,
  ...over,
});
const oneWayOn = (mapId: string): DirectedGateDef => ({ id: 'fixture_entry', mapId, kind: 'one_way_entry', axis: 'y', linePos: 300, spanMin: 100, spanMax: 300, allowedDir: -1 });
const exitGateOn = (mapId: string): DirectedGateDef => ({ id: 'fixture_exit', mapId, kind: 'checkout_exit', axis: 'y', linePos: 300, spanMin: 100, spanMax: 300, allowedDir: 1 });

/** 从下往上穿线（y 340 → 260，x=200 落在门宽 100–300 内） */
const UP = { from: { x: 200, y: 340 }, to: { x: 200, y: 260 } } as const;
/** 从上往下穿线（逆着 allowedDir=-1 的单向闸） */
const DOWN = { from: { x: 200, y: 260 }, to: { x: 200, y: 340 } } as const;

/** 59 号 §8 的假地点 clinic_demo：凭票进出（领域状态 ticket / 通用许可 permit），员工通行身份 clinic_staff */
const CLINIC_STAFF_PROFILE: ActorPassProfile = 'clinic_staff';
const seen: GateActorContext[] = [];
const CLINIC_POLICY: GatePolicy = {
  mapId: 'clinic_demo',
  staffProfiles: [CLINIC_STAFF_PROFILE],
  staffOnlyMessage: { messageEn: 'Only clinic staff may enter.', messageZh: '诊室只有诊所员工可以进哦！' },
  rules: {
    // 单向闸：有票（领域状态 ticket 或通用许可 permit）才能进；逆行照拦
    one_way_entry: [
      (_gate, ctx) => {
        seen.push(ctx);
        return ctx.reverse ? { allowed: false, code: 'NO_REVERSE', messageEn: 'One-way door.', messageZh: '这扇门是单向的哦！' } : null;
      },
      (_gate, ctx) => (ctx.state.ticket === true || ctx.permit === true ? null : { allowed: false, code: 'NEED_TICKET', messageEn: 'Please take a ticket first.', messageZh: '请先取号再进去哦！' }),
    ],
    // 出口小门：这家假地点不设条件，谁都能出
    checkout_exit: [() => null],
  },
};

describe('59 门禁：没有登记通行策略的地图', () => {
  it('59 门禁: 员工门对不是员工的人一律拦下（通用说法，不默默放行）；员工照常放行', () => {
    const gate = staffGateOn('nowhere_demo');
    expect(evaluateDirectedGate(gate, UP.from, UP.to, { actorKind: 'player', role: 'customer' })).toEqual({
      allowed: false,
      code: 'STAFF_ONLY',
      messageEn: 'This area is for staff only.',
      messageZh: '这里是员工区，只有员工可以进哦。',
    });
    expect(evaluateDirectedGate(gate, UP.from, UP.to, { actorKind: 'player' })).toMatchObject({ allowed: false, code: 'STAFF_ONLY' });
    expect(evaluateDirectedGate(gate, UP.from, UP.to, npcGateContext('npc_pedestrian'))).toMatchObject({ allowed: false, code: 'STAFF_ONLY' });
    // 没登记过的通行身份不算员工
    expect(evaluateDirectedGate(gate, UP.from, UP.to, npcGateContext('nobody_staff'))).toMatchObject({ allowed: false, code: 'STAFF_ONLY' });
    expect(evaluateDirectedGate(gate, UP.from, UP.to, { actorKind: 'player', role: 'employee' })).toEqual({ allowed: true });
    expect(evaluateDirectedGate(gate, UP.from, UP.to, { actorKind: 'pet' })).toEqual({ allowed: true });
  });

  it('59 门禁: 单向闸 / 出口小门这类要靠地点领域规则的门，谁都不放行（NO_POLICY）——员工、带齐超市字段的顾客、NPC 都一样', () => {
    for (const gate of [oneWayOn('nowhere_demo'), exitGateOn('nowhere_demo')]) {
      for (const ctx of [
        { actorKind: 'player', role: 'customer', hasCart: true, hasValidExitPermit: true } as GateCheckContext,
        { actorKind: 'player', role: 'employee', permit: true } as GateCheckContext,
        npcGateContext('market_staff'),
        npcGateContext('npc_pedestrian'),
        { actorKind: 'pet' } as GateCheckContext,
      ]) {
        const from = ctx.actorKind === 'pet' ? UP.from : gate.kind === 'one_way_entry' ? UP.from : DOWN.from;
        const to = ctx.actorKind === 'pet' ? UP.to : gate.kind === 'one_way_entry' ? UP.to : DOWN.to;
        expect(judgeDirectedGate(gate, from.y < to.y ? 1 : -1, ctx), `${gate.kind} ${JSON.stringify(ctx)}`).toMatchObject({ allowed: false, code: 'NO_POLICY' });
      }
    }
  });
});

describe('59 门禁：通行策略登记（核心不改一行，新地点的门禁就能按自己的规则判）', () => {
  afterEach(() => {
    unregisterGatePolicy('clinic_demo');
    unregisterGatePolicy('library_demo');
    resetGateState();
  });

  it('59 门禁: 超市 / 银行 / 公交公司的三条策略在核心加载时就登记好了；别家地图没有策略', () => {
    // 重新钉（旧值 → 新值，原因）：['bank','supermarket'] → ['bank','bus_company','supermarket']，
    // 且 gatePolicyOf('bus_company') 从 undefined 变为 BUS_COMPANY_GATE_POLICY——
    // F01 收尾：公交公司登记了自己的通行策略（core/scene/gatePolicy/busCompany.ts，Plan 59 Lane I）。
    expect(registeredGatePolicies().map((p) => p.mapId).sort()).toEqual(['bank', 'bus_company', 'supermarket']);
    expect(gatePolicyOf('supermarket')).toBe(MARKET_GATE_POLICY);
    expect(gatePolicyOf('bank')).toBe(BANK_GATE_POLICY);
    expect(gatePolicyOf('bus_company')).toBe(BUS_COMPANY_GATE_POLICY);
    expect(gatePolicyOf('hair_salon')).toBeUndefined();
  });

  it('59 门禁: 登记一张新地图的策略：单向闸按它的领域规则放行 / 拦截，出口小门放行，员工门按它登记的员工身份和说法判', () => {
    const entry = oneWayOn('clinic_demo');
    const exit = exitGateOn('clinic_demo');
    const staff = staffGateOn('clinic_demo');
    // 登记之前：受管控的门谁都不放行
    expect(judgeDirectedGate(entry, -1, { actorKind: 'player', ticket: true })).toMatchObject({ allowed: false, code: 'NO_POLICY' });
    registerGatePolicy(CLINIC_POLICY);
    // 登记之后：有票进、没票拦（业务码是策略自己的，核心不认识）
    expect(evaluateDirectedGate(entry, UP.from, UP.to, { actorKind: 'player', ticket: true })).toEqual({ allowed: true });
    expect(evaluateDirectedGate(entry, UP.from, UP.to, { actorKind: 'player', permit: true })).toEqual({ allowed: true });
    expect(evaluateDirectedGate(entry, UP.from, UP.to, { actorKind: 'player', ticket: false })).toMatchObject({ allowed: false, code: 'NEED_TICKET', messageZh: '请先取号再进去哦！' });
    expect(evaluateDirectedGate(entry, DOWN.from, DOWN.to, { actorKind: 'player', ticket: true })).toMatchObject({ allowed: false, code: 'NO_REVERSE' });
    expect(evaluateDirectedGate(exit, DOWN.from, DOWN.to, { actorKind: 'player' })).toEqual({ allowed: true });
    // 员工门：策略登记的员工通行身份能过；拦人时用策略登记的说法
    expect(evaluateDirectedGate(staff, UP.from, UP.to, npcGateContext('clinic_staff'))).toEqual({ allowed: true });
    expect(evaluateDirectedGate(staff, UP.from, UP.to, { actorKind: 'player', role: 'customer' })).toEqual({
      allowed: false,
      code: 'STAFF_ONLY',
      messageEn: 'Only clinic staff may enter.',
      messageZh: '诊室只有诊所员工可以进哦！',
    });
    // 门上自己写了文案时优先用门上的
    expect(evaluateDirectedGate(staffGateOn('clinic_demo', { messageEn: 'Door text.', messageZh: '门上的说法。' }), UP.from, UP.to, { actorKind: 'player' })).toMatchObject({ allowed: false, messageEn: 'Door text.' });
    // 策略登记的员工身份进了核心的员工身份表：员工区的掩码也按它算
    expect(isStaffPassProfile('clinic_staff')).toBe(true);
    expect(profileMayEnterStaffArea('clinic_staff')).toBe(true);
    // NPC 的门禁上下文只带通行身份、不预先声明角色：是不是员工由这道门所在地图的策略判（clinic_staff 在 clinic_demo 的员工门下是员工，见上）
    expect(npcGateContext('clinic_staff')).toEqual({ actorKind: 'npc', profile: 'clinic_staff' });
    expect(npcGateContext('npc_pedestrian')).toEqual({ actorKind: 'npc', profile: 'npc_pedestrian' });
    expect(isVenueStaffProfile('clinic_demo', 'clinic_staff')).toBe(true);
    expect(isVenueStaffProfile('supermarket', 'clinic_staff')).toBe(false);
    // 撤销之后：一切回到「没有策略」
    expect(unregisterGatePolicy('clinic_demo')).toBe(true);
    expect(isStaffPassProfile('clinic_staff')).toBe(false);
    expect(isVenueStaffProfile('clinic_demo', 'clinic_staff')).toBe(false);
    expect(profileMayEnterStaffArea('clinic_staff')).toBe(false);
    expect(judgeDirectedGate(entry, -1, { actorKind: 'player', ticket: true })).toMatchObject({ allowed: false, code: 'NO_POLICY' });
    // 显式写了空的规则组 = 这家店声明「这类门谁都能过」；有策略但没为这类门登记规则仍然是 NO_POLICY
    registerGatePolicy({ mapId: 'library_demo', rules: { one_way_entry: [] } });
    expect(evaluateDirectedGate(oneWayOn('library_demo'), UP.from, UP.to, { actorKind: 'player' })).toEqual({ allowed: true });
    expect(evaluateDirectedGate(exitGateOn('library_demo'), DOWN.from, DOWN.to, { actorKind: 'player' })).toMatchObject({ allowed: false, code: 'NO_POLICY' });
  });

  it('59 门禁: 策略看到的通行者上下文带齐 actor / map / 实体 / 角色 / 权限 / 许可 / 门状态 / 方向 / 领域状态', () => {
    registerGatePolicy(CLINIC_POLICY);
    seen.length = 0;
    const entry = oneWayOn('clinic_demo');
    evaluateDirectedGate(entry, UP.from, UP.to, { actorKind: 'player', role: 'employee', permit: false, ticket: true, note: 'x' });
    evaluateDirectedGate(entry, DOWN.from, DOWN.to, npcGateContext('clinic_staff'));
    evaluateDirectedGate(entry, UP.from, UP.to, { actorKind: 'npc', profile: 'nobody_staff' });
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({
      actorKind: 'player',
      map: 'clinic_demo',
      entity: { id: 'fixture_entry', kind: 'one_way_entry' },
      role: 'employee',
      permission: 'employee',
      permit: false,
      state: { ticket: true, note: 'x' },
      gateOpen: true,
      direction: -1,
      reverse: false,
    });
    // 核心的通用字段不会被重复塞进领域状态里
    expect(seen[0]!.state).not.toHaveProperty('role');
    expect(seen[1]).toMatchObject({ actorKind: 'npc', profile: 'clinic_staff', role: 'employee', permission: 'employee', direction: 1, reverse: true });
    expect(seen[2]).toMatchObject({ actorKind: 'npc', profile: 'nobody_staff', role: 'customer', permission: 'customer', reverse: false });
    // 关着的门：核心先判，策略根本看不到
    setGateOpen('fixture_entry', false, 'clinic_demo');
    seen.length = 0;
    expect(evaluateDirectedGate(entry, UP.from, UP.to, { actorKind: 'player', ticket: true })).toMatchObject({ allowed: false, code: 'GATE_CLOSED' });
    expect(seen).toHaveLength(0);
  });

  it('59 门禁: 新调用方直接给通用许可字段 permit 也能过超市的出口小门；显式给了 permit 就以它为准', () => {
    expect(evaluateDirectedGate(checkoutGate, MARKET_GATE_OPENINGS.gate_checkout_exit.before, MARKET_GATE_OPENINGS.gate_checkout_exit.after, { actorKind: 'player', permit: true })).toEqual({ allowed: true });
    expect(evaluateDirectedGate(checkoutGate, MARKET_GATE_OPENINGS.gate_checkout_exit.before, MARKET_GATE_OPENINGS.gate_checkout_exit.after, { actorKind: 'player', permit: false, hasValidExitPermit: true })).toMatchObject({ allowed: false, code: 'PAY_FIRST' });
  });
});

describe('59 门禁：门禁运行态按地图分开（关着的门、版本号）', () => {
  afterEach(() => resetGateState());

  it('59 门禁: 关一张图的门不改变另一张图的版本；同一个门禁 ID 在两张图上互不串（两个地图实例）', () => {
    // 同一道门的定义挂在两张地图上（两个地图实例）
    const gateA = oneWayOn('supermarket');
    const gateB = oneWayOn('bank');
    const revAll = currentGateRevision();
    const revA = currentGateRevision('supermarket');
    const revB = currentGateRevision('bank');
    setGateOpen('fixture_entry', false, 'supermarket');
    expect(currentGateRevision('supermarket')).toBe(revA + 1);
    expect(currentGateRevision('bank')).toBe(revB);
    // 从没碰过的图：版本不动（带地图的开关不外溢）
    const revUntouched = currentGateRevision('nowhere_demo');
    expect(revUntouched).toBe(currentGateRevision('nowhere_demo'));
    expect(currentGateRevision()).toBe(revAll + 1);
    expect(isGateOpen('fixture_entry', 'supermarket')).toBe(false);
    expect(isGateOpen('fixture_entry', 'bank')).toBe(true);
    expect(evaluateDirectedGate(gateA, UP.from, UP.to, { actorKind: 'player', hasCart: true })).toMatchObject({ allowed: false, code: 'GATE_CLOSED' });
    // 银行这张图上：有策略，但策略没有为单向闸登记规则 → NO_POLICY（不是被超市那一侧的开关拦的）
    expect(evaluateDirectedGate(gateB, UP.from, UP.to, { actorKind: 'player', hasCart: true })).toMatchObject({ allowed: false, code: 'NO_POLICY' });
    expect(gateStateSnapshot('supermarket')).toEqual({ closed: ['fixture_entry'], revision: revA + 1 });
    expect(gateStateSnapshot('bank')).toEqual({ closed: [], revision: revB });
    // 已经是想要的状态：不重复加版本
    setGateOpen('fixture_entry', false, 'supermarket');
    expect(currentGateRevision('supermarket')).toBe(revA + 1);
    // 只恢复超市这一张图：银行和全局开关都不动
    setGateOpen('fixture_staff', false, 'bank');
    const revBankClosed = currentGateRevision('bank');
    setGateOpen('fixture_entry', true, 'supermarket');
    expect(currentGateRevision('supermarket')).toBe(revA + 2);
    expect(currentGateRevision('bank')).toBe(revBankClosed);
    expect(isGateOpen('fixture_staff', 'bank')).toBe(false);
  });

  it('59 门禁: 不带地图的开关（43 号的调用方式）对所有地图生效：每张图（包括还没有运行态的图）的版本都变；全开时 reset 不加版本', () => {
    setGateOpen('fixture_entry', false, 'supermarket'); // 先让超市这张图有一格运行态
    const revA = currentGateRevision('supermarket');
    const revNew = currentGateRevision('nowhere_demo');
    const revAll = currentGateRevision();
    setGateOpen('gate_one_way_entry', false);
    expect(isGateOpen('gate_one_way_entry')).toBe(false);
    expect(isGateOpen('gate_one_way_entry', 'supermarket')).toBe(false);
    expect(isGateOpen('gate_one_way_entry', 'bank')).toBe(false);
    expect(isGateOpen('gate_one_way_entry', 'nowhere_demo')).toBe(false);
    // 这种开关对所有地图生效：每张图的有效版本都 +1（连还没有运行态的 nowhere_demo 也一样，按图缓存的路线都会作废）
    expect(currentGateRevision('supermarket')).toBe(revA + 1);
    expect(currentGateRevision('nowhere_demo')).toBe(revNew + 1);
    expect(currentGateRevision()).toBe(revAll + 1);
    // 这道门的两个实例都关着：玩家有车也过不去；NPC 也过不去
    expect(evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, { actorKind: 'player', hasCart: true })).toEqual({
      allowed: false,
      code: 'GATE_CLOSED',
      messageEn: 'This gate is closed right now.',
      messageZh: '这道门现在关着，等一下再过吧。',
    });
    expect(evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, npcGateContext('npc_pedestrian'))).toMatchObject({ allowed: false, code: 'GATE_CLOSED' });
    expect(evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, { actorKind: 'pet' })).toMatchObject({ allowed: false, code: 'GATE_CLOSED' });
    resetGateState();
    expect(isGateOpen('gate_one_way_entry')).toBe(true);
    expect(gateStateSnapshot('supermarket').closed).toEqual([]);
    // 全开时再 reset：不加版本
    const revOpen = currentGateRevision();
    resetGateState();
    expect(currentGateRevision()).toBe(revOpen);
    expect(evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, { actorKind: 'player', hasCart: true })).toEqual({ allowed: true });
  });

  it('59 门禁: 策略登记 / 撤销让这张图的门禁版本 +1（按图缓存的路线和在途路线作废），别的图不变；重复登记同一条不加', () => {
    const revDemo = currentGateRevision('clinic_demo');
    const revOther = currentGateRevision('supermarket');
    registerGatePolicy(CLINIC_POLICY);
    expect(currentGateRevision('clinic_demo')).toBe(revDemo + 1);
    expect(currentGateRevision('supermarket')).toBe(revOther);
    registerGatePolicy(CLINIC_POLICY);
    expect(currentGateRevision('clinic_demo')).toBe(revDemo + 1);
    registerGatePolicy({ ...CLINIC_POLICY, staffOnlyMessage: { messageEn: 'Changed.', messageZh: '改过的说法。' } });
    expect(currentGateRevision('clinic_demo')).toBe(revDemo + 2);
    unregisterGatePolicy('clinic_demo');
    expect(currentGateRevision('clinic_demo')).toBe(revDemo + 3);
    expect(currentGateRevision('supermarket')).toBe(revOther);
  });
});

describe('59 门禁：员工权限按工作地（§3.1「不能挪用另一店在岗员工」，缺陷 6）', () => {
  const bankCorridor: DirectedGateDef = bankGate;
  const BANK_IN = { from: { x: 800, y: 240 }, to: { x: 800, y: 210 } } as const;
  const MARKET_IN = { from: MARKET_GATE_OPENINGS.gate_warehouse.after, to: MARKET_GATE_OPENINGS.gate_warehouse.before } as const;
  const MARKET_BOUNDS = { minX: 0, maxX: MARKET_EXTENTS.width, minY: MARKET_EXTENTS.minY, maxY: MARKET_EXTENTS.height };
  const BANK_BOUNDS = { minX: 64, maxX: 1556, minY: 196, maxY: 342 };
  afterEach(() => {
    unregisterGatePolicy('clinic_demo');
    resetGateState();
  });

  it('59 门禁: 银行后台通道拦超市职员、超市仓库门拦银行职员；各家自己的职员照常放行', () => {
    expect(MARKET_STAFF_PROFILE).toBe('market_staff');
    expect(BANK_STAFF_PROFILE).toBe('bank_staff');
    // 各自的门：自己的职员放行
    expect(evaluateDirectedGate(bankCorridor, BANK_IN.from, BANK_IN.to, npcGateContext(BANK_STAFF_PROFILE))).toEqual({ allowed: true });
    expect(evaluateDirectedGate(warehouseGate, MARKET_IN.from, MARKET_IN.to, npcGateContext(MARKET_STAFF_PROFILE))).toEqual({ allowed: true });
    // 挪到别家店：都是顾客，STAFF_ONLY，用的是那家店自己的说法
    expect(evaluateDirectedGate(bankCorridor, BANK_IN.from, BANK_IN.to, npcGateContext(MARKET_STAFF_PROFILE))).toEqual({
      allowed: false,
      code: 'STAFF_ONLY',
      messageEn: 'Only bank staff may go behind the counters.',
      messageZh: '柜台后面只有银行职员可以进哦！',
    });
    expect(evaluateDirectedGate(warehouseGate, MARKET_IN.from, MARKET_IN.to, npcGateContext(BANK_STAFF_PROFILE))).toEqual({
      allowed: false,
      code: 'STAFF_ONLY',
      messageEn: 'This area is for staff only. Talk to Leo to work here!',
      messageZh: '这里是员工仓库区，先找阿阳老板入职才能进来哦！',
    });
    // 反向（从员工区往外走）同样拦：双向门禁两侧一个规则
    expect(evaluateDirectedGate(bankCorridor, BANK_IN.to, BANK_IN.from, npcGateContext(MARKET_STAFF_PROFILE))).toMatchObject({ allowed: false, code: 'STAFF_ONLY' });
    expect(evaluateDirectedGate(warehouseGate, MARKET_IN.to, MARKET_IN.from, npcGateContext(BANK_STAFF_PROFILE))).toMatchObject({ allowed: false, code: 'STAFF_ONLY' });
  });

  it('59 门禁: isVenueStaffProfile 只看这张图自己的策略；公交公司有了自己的策略后，别家的员工身份在它的员工门下仍是顾客', () => {
    expect(isVenueStaffProfile('supermarket', MARKET_STAFF_PROFILE)).toBe(true);
    expect(isVenueStaffProfile('supermarket', BANK_STAFF_PROFILE)).toBe(false);
    expect(isVenueStaffProfile('bank', BANK_STAFF_PROFILE)).toBe(true);
    expect(isVenueStaffProfile('bank', MARKET_STAFF_PROFILE)).toBe(false);
    expect(isVenueStaffProfile('bank', undefined)).toBe(false);
    expect(isVenueStaffProfile('bus_company', MARKET_STAFF_PROFILE)).toBe(false);
    expect(isVenueStaffProfile('bus_company', BANK_STAFF_PROFILE)).toBe(false);
    // F01 收尾（Plan 59 Lane I）：公交公司登记了自己的策略（staffProfiles 只有 bus_staff）——
    // 别家的员工身份在它的员工门下仍然是顾客（STAFF_ONLY）；本店的 bus_staff 和场景声明的在岗员工能过
    for (const profile of [MARKET_STAFF_PROFILE, BANK_STAFF_PROFILE, 'npc_pedestrian'] as const) {
      expect(evaluateDirectedGate(busGate, { x: 575, y: 300 }, { x: 575, y: 270 }, npcGateContext(profile)), profile).toMatchObject({ allowed: false, code: 'STAFF_ONLY' });
    }
    expect(evaluateDirectedGate(busGate, { x: 575, y: 300 }, { x: 575, y: 270 }, npcGateContext('bus_staff'))).toEqual({ allowed: true });
    expect(evaluateDirectedGate(busGate, { x: 575, y: 300 }, { x: 575, y: 270 }, { actorKind: 'player', role: 'employee' })).toEqual({ allowed: true });
  });

  it('59 门禁: 员工身份的并集只留给通用的员工区掩码：银行职员身份在超市的掩码里仍算「能进员工区」，但门禁不放行', () => {
    expect(isStaffPassProfile(BANK_STAFF_PROFILE)).toBe(true);
    expect(profileMayEnterStaffArea(BANK_STAFF_PROFILE)).toBe(true);
    // 掩码：仓库区（门禁线以北）对 bank_staff 不是禁区（并集）
    expect(pointInForbiddenStaffRegion(MARKET_DIRECTED_GATES, MARKET_GATE_OPENINGS.gate_warehouse.before, MARKET_BOUNDS, BANK_STAFF_PROFILE)).toBe(false);
    expect(pointInForbiddenStaffRegion(MARKET_DIRECTED_GATES, MARKET_GATE_OPENINGS.gate_warehouse.before, MARKET_BOUNDS, 'npc_pedestrian')).toBe(true);
    // 门禁：同一个身份在同一个门下被拦
    expect(evaluateDirectedGate(warehouseGate, MARKET_IN.from, MARKET_IN.to, npcGateContext(BANK_STAFF_PROFILE)).allowed).toBe(false);
    // 银行那一侧对称
    expect(pointInForbiddenStaffRegion(BANK_DIRECTED_GATES, { x: 800, y: 206 }, BANK_BOUNDS, MARKET_STAFF_PROFILE)).toBe(false);
    expect(evaluateDirectedGate(bankCorridor, BANK_IN.from, BANK_IN.to, npcGateContext(MARKET_STAFF_PROFILE)).allowed).toBe(false);
  });

  it('59 门禁: 策略看到的也是「这家店眼里的顾客」：超市职员身份走到别家店的门下，role / permission 都是 customer', () => {
    registerGatePolicy(CLINIC_POLICY);
    seen.length = 0;
    // clinic_demo 的单向闸规则记录通行者上下文：market_staff 不是 clinic_demo 的员工
    evaluateDirectedGate(oneWayOn('clinic_demo'), UP.from, UP.to, npcGateContext(MARKET_STAFF_PROFILE));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ actorKind: 'npc', profile: MARKET_STAFF_PROFILE, map: 'clinic_demo', role: 'customer', permission: 'customer' });
    // 本店的员工身份在本店的门下是 employee
    evaluateDirectedGate(oneWayOn('clinic_demo'), UP.from, UP.to, npcGateContext('clinic_staff'));
    expect(seen[1]).toMatchObject({ profile: 'clinic_staff', role: 'employee', permission: 'employee' });
    // 同一位超市职员回到超市自己的入口闸：员工（不用推车那条规则对 NPC 不适用，这里只看权限字段）
    const marketSeen: GateActorContext[] = [];
    registerGatePolicy({ ...MARKET_GATE_POLICY, rules: { one_way_entry: [marketEntryProbe(marketSeen), ...(MARKET_GATE_POLICY.rules?.one_way_entry ?? [])] } });
    try {
      evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, npcGateContext(MARKET_STAFF_PROFILE));
      expect(marketSeen[0]).toMatchObject({ map: 'supermarket', profile: MARKET_STAFF_PROFILE, role: 'employee', permission: 'employee' });
      evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, npcGateContext(BANK_STAFF_PROFILE));
      expect(marketSeen[1]).toMatchObject({ map: 'supermarket', profile: BANK_STAFF_PROFILE, role: 'customer', permission: 'customer' });
    } finally {
      registerGatePolicy(MARKET_GATE_POLICY);
    }
    expect(gatePolicyOf('supermarket')).toBe(MARKET_GATE_POLICY);
  });
});

/** 记录通行者上下文的探针规则（不拦人） */
function marketEntryProbe(out: GateActorContext[]): GateRule {
  return (_gate, ctx) => {
    out.push(ctx);
    return null;
  };
}

describe('59 门禁：核心不内置任何一家店的门禁业务', () => {
  const core = readFileSync(resolve(__dirname, '../../../src/core/scene/mapRegistry.ts'), 'utf8');
  const market = readFileSync(resolve(__dirname, '../../../src/core/scene/gatePolicy/market.ts'), 'utf8');
  const bank = readFileSync(resolve(__dirname, '../../../src/core/scene/gatePolicy/bank.ts'), 'utf8');

  it('59 门禁: mapRegistry.ts 里没有超市的门禁文案、领域字段名、业务码和员工身份名', () => {
    for (const token of [
      // 领域字段（购物车 / 出口放行许可 / 未付款商品）
      'hasCart',
      'hasValidExitPermit',
      'hasUnpaidItems',
      // 业务码
      'NEED_CART',
      'PAY_FIRST',
      // 写死的员工通行身份
      'market_staff',
      'bank_staff',
      // 超市与店主的文案
      '阿阳',
      'Leo',
      '购物车',
      '收银',
      '购物区',
      ' supermarket',
    ]) {
      expect(core, `核心不应出现「${token}」`).not.toContain(token);
    }
  });

  it('59 门禁: 超市的门禁文案和领域条件在它的策略模块里', () => {
    for (const text of Object.values(MARKET_GATE_TEXT)) {
      const escaped = text.messageEn.replaceAll("'", "\\'");
      expect(market).toContain(`'${escaped}'`);
      expect(market).toContain(`'${text.messageZh}'`);
    }
    expect(market).toContain("'market_staff'");
    expect(bank).toContain("'bank_staff'");
    expect(bank).toContain("'Only bank staff may go behind the counters.'");
    // 策略模块不依赖核心的运行时（只用类型）：核心登记它们不会形成循环加载
    expect(market.replace(/^import type .*$/gm, '')).not.toMatch(/^import /m);
    expect(bank.replace(/^import type .*$/gm, '')).not.toMatch(/^import /m);
  });
});
