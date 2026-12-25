/**
 * 66 号 §2 / §6 服务端专项：手机食谱、全屏双手厨房与食材库存闭环。
 *
 * 覆盖真实 HTTP 接口（Fastify app.inject + 独立 SQLite 目录）的权威行为：
 * - kitchen_take / kitchen_move / kitchen_return / cook_recipe / kitchen_deliver 的完整备菜、就位、
 *   成菜与交付事务，以及会话 rev、重复 commandId 幂等重放与重复提交只扣一次料；
 * - kitchen_access 票据签发 / 替换 / 离场 / 12 小时过期 / 地图与登录会话绑定，跨角色与跨账号隔离；
 * - 旧版裸 cook_recipe（只带 dishId）关闭并返回 UPDATE_REQUIRED；
 * - 非法字段 / 外观 / 步骤顺序 / 过旧会话 / 失效票据全部零部分写入，修正后合法请求仍能成功；
 * - 面粉必须真实购买（3 星光币）、新角色没有免费面粉、第二份再次缺粉；
 * - 甜品个人制作的普通面粉边界（手持/已装备包才可扣，冰箱远程拒绝）；
 * - 拒绝远程赠送：冰箱/餐桌未经匹配邀请不能赠餐；未入座、宠物餐也不能赠。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  STARTER_BACKPACK_ID,
  type PhysicalInventoryState,
  type StackLocation,
} from '../../../shared/inventory/inventory.ts';
import { kitchenSteps } from '../../../shared/kitchen/kitchenRecipes.ts';
import type {
  EconomyCommandResult,
  EconomyProjectionDto,
  KitchenAccessMapId,
} from '../../../shared/protocol.ts';
import {
  createTestApp,
  errorOf,
  sendWithObservedClock as send,
  sessionCookieOf,
  type InjectResult,
  type TestApp,
} from '../helpers.ts';
import {
  createSeededPlaySession,
  playHeadersOf,
  registerAccount,
  type PlaySession,
} from '../playCharacterFixture.ts';

const PASSWORD = 'correct horse battery';
/** 小镇当地 2026-12-21 12:00（Asia/Shanghai）：超市营业时段内，固定时钟保证结果不随跑测时间变化 */
const NOW = Date.UTC(2026, 11, 21, 4, 0, 0);

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
const rid = (prefix = 'k66'): string => `${prefix}_${(++seq).toString(36).padStart(8, '0')}`;

async function loginUser(app: TestApp['app'], username: string): Promise<string> {
  const res = await send(app, 'POST', '/api/v1/auth/login', { username, password: PASSWORD });
  expect(res.statusCode, res.body).toBe(200);
  return sessionCookieOf(res.headers['set-cookie']);
}

interface SeedStack {
  readonly stackId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly location: StackLocation;
  readonly itemKind?: 'pantry' | 'treat';
}

function physicalSeed(
  characterId: string,
  stacks: readonly SeedStack[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    revision: 1,
    bags: [],
    stacks: stacks.map((s) => ({
      stackId: s.stackId,
      itemKind: s.itemKind ?? 'pantry',
      sku: s.sku,
      quantity: s.quantity,
      ownerId: characterId,
      location: s.location,
    })),
    hands: { left_hand: null, right_hand: null, twoHandTool: null },
    backBagId: null,
    completedHomeRecipes: [],
    selectedRecipeKey: null,
    firstUseGuidesDone: [],
    deliveries: [],
    ...extra,
  };
}

interface Driver {
  readonly cookie: string;
  readonly headers: Record<string, string>;
  readonly characterId: string;
  rev(): number;
  accessId(): string | null;
  setAccessId(value: string | null): void;
  post(
    command: Record<string, unknown>,
    opts?: { commandId?: string; expectedServerRevision?: number | null },
  ): Promise<InjectResult>;
  ok(command: Record<string, unknown>, commandId?: string): Promise<EconomyCommandResult>;
}

function makeDriver(app: TestApp['app'], session: PlaySession): Driver {
  let rev = session.version;
  let accessId: string | null = null;
  const post: Driver['post'] = (command, opts = {}) => {
    const commandId = opts.commandId ?? rid('cmd');
    const expected = opts.expectedServerRevision === undefined ? rev : opts.expectedServerRevision;
    return send(
      app,
      'POST',
      `/api/v1/saves/${session.characterId}/economy/commands`,
      { commandId, expectedServerRevision: expected, command },
      { cookie: session.cookie, headers: session.headers },
    );
  };
  const ok: Driver['ok'] = async (command, commandId) => {
    const res = await post(command, commandId ? { commandId } : {});
    expect(res.statusCode, `command ${String(command.kind)} -> ${res.body}`).toBe(200);
    const body = res.json<EconomyCommandResult>();
    expect(body.ok).toBe(true);
    rev = body.serverRevision;
    return body;
  };
  return {
    cookie: session.cookie,
    headers: session.headers,
    characterId: session.characterId,
    rev: () => rev,
    accessId: () => accessId,
    setAccessId: (value) => {
      accessId = value;
    },
    post,
    ok,
  };
}

async function enterAccess(
  driver: Driver,
  mapId: KitchenAccessMapId = 'home',
): Promise<{ accessId: string; body: EconomyCommandResult }> {
  const body = await driver.ok({ kind: 'kitchen_access', op: 'enter', mapId });
  const detail = (body.detail ?? {}) as Record<string, unknown>;
  const accessId = String(detail.accessId);
  expect(accessId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  driver.setAccessId(accessId);
  return { accessId, body };
}

async function getEconomy(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
): Promise<EconomyProjectionDto> {
  const res = await send(app, 'GET', `/api/v1/saves/${characterId}/economy`, undefined, { cookie });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<EconomyProjectionDto>();
}

function physicalOf(proj: EconomyProjectionDto): PhysicalInventoryState {
  return proj.physical as PhysicalInventoryState;
}

function stackOf(phys: PhysicalInventoryState, stackId: string) {
  return phys.stacks.find((s) => s.stackId === stackId);
}

function totalOf(phys: PhysicalInventoryState, sku: string): number {
  return phys.stacks.filter((s) => s.sku === sku).reduce((sum, s) => sum + s.quantity, 0);
}

function expectError(
  res: InjectResult,
  status: number,
  code: string,
  details?: Record<string, unknown>,
  label = '',
): void {
  expect(
    res.statusCode,
    `${label ? `${label} — ` : ''}expected ${status} ${code}, got ${res.statusCode}: ${res.body}`,
  ).toBe(status);
  const err = errorOf(res.body);
  expect(err.code, res.body).toBe(code);
  if (details) expect(err.details ?? {}, res.body).toMatchObject(details);
}

function makeLook(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    plate: 1,
    pieces: 4,
    mix: 0,
    browning: 1,
    water: 0,
    points: [
      { x: 40, y: 45 },
      { x: 62, y: 50 },
      { x: 50, y: 65 },
      { x: 72, y: 60 },
    ],
    ...overrides,
  };
}

interface TrayProgress {
  readonly sessionId: string;
  readonly rev: number;
  readonly trayStackIds: string[];
  readonly details: Array<Record<string, any>>;
}

async function takeTray(
  driver: Driver,
  mode: 'guide' | 'solo' | 'create',
  recipeKey: string | null,
  sourceStackIds: readonly string[],
): Promise<TrayProgress> {
  let sessionId = '';
  let rev = 0;
  const trayStackIds: string[] = [];
  const details: Array<Record<string, any>> = [];
  for (const [i, sourceStackId] of sourceStackIds.entries()) {
    const cmd: Record<string, unknown> = {
      kind: 'kitchen_take',
      accessId: driver.accessId(),
      sourceStackId,
      mode,
      recipeKey,
    };
    if (i > 0) {
      cmd.sessionId = sessionId;
      cmd.rev = rev;
    }
    const body = await driver.ok(cmd);
    const detail = (body.detail ?? {}) as Record<string, any>;
    sessionId = String(detail.sessionId);
    rev = Number(detail.rev);
    trayStackIds.push(String(detail.trayStackId));
    details.push(detail);
  }
  return { sessionId, rev, trayStackIds, details };
}

async function moveTray(
  driver: Driver,
  sessionId: string,
  rev: number,
  to: 'hands' | 'fridge' | 'counter',
  recipeKey?: string,
): Promise<Record<string, any>> {
  const cmd: Record<string, unknown> = {
    kind: 'kitchen_move',
    accessId: driver.accessId(),
    sessionId,
    rev,
    to,
  };
  if (recipeKey !== undefined) cmd.recipeKey = recipeKey;
  const body = await driver.ok(cmd);
  return (body.detail ?? {}) as Record<string, any>;
}

// ───────────────────── 测试用例 ─────────────────────

describe('66 号：手机食谱与全屏双手厨房服务端事务', () => {
  it('成功主链：真实购入面粉→取料入盘→就位→成菜→交付餐桌；重复提交只扣一次料、只记一次作品；第二份再缺面粉', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => NOW });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_flow', PASSWORD);
    const cookie = account.cookie;
    // 69 号真实建角初始钱包 60 币（含 bill_10×2），无需预置；open 取得标签页写入会话。
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: rid('sess'),
    });
    expect(session.version).toBe(1);
    const d = makeDriver(app, session);

    // 背好初始双肩包（16 格）并真实结账：香肠×2(5×2) + 鸡蛋×2(2×2) + 面粉×1(3) = 17 星光币
    await d.ok({ kind: 'equip_bag', bagId: STARTER_BACKPACK_ID, slot: 'back' });
    const checkout = await d.ok({
      kind: 'checkout_purchase',
      orderId: 'ord_sp_batch',
      scene: 'supermarket',
      paid: { bill_10: 2 },
      goods: [
        { kind: 'pantry', id: 'sausage', qty: 2 },
        { kind: 'pantry', id: 'egg', qty: 2 },
        { kind: 'pantry', id: 'flour', qty: 1 },
      ],
      packing: {
        buyShoppingBags: 0,
        allocations: [
          { itemKind: 'pantry', sku: 'sausage', qty: 2, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'egg', qty: 2, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'flour', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
        ],
      },
    });
    const checkoutDetail = checkout.detail as Record<string, any>;
    expect(checkoutDetail.total).toBe(17);
    expect(checkoutDetail.changeAmount).toBe(3);
    // 建角初始 60 币：用 2 张 10 币纸币付 20，找零 3 → 钱包 60 - 17 = 43
    expect(checkout.projection.coins).toBe(43);
    expect(checkout.projection.pantry).toEqual({});
    const afterBuy = physicalOf(checkout.projection);
    expect(totalOf(afterBuy, 'sausage')).toBe(2);
    expect(totalOf(afterBuy, 'egg')).toBe(2);
    expect(totalOf(afterBuy, 'flour')).toBe(1);
    const bagStacks = afterBuy.stacks.filter(
      (s) => s.location.kind === 'bag' && s.location.bagId === STARTER_BACKPACK_ID,
    );
    expect(bagStacks.map((s) => s.sku).sort()).toEqual(['egg', 'flour', 'sausage']);
    const flourBagId = bagStacks.find((s) => s.sku === 'flour')!.stackId;
    const sausageBagId = bagStacks.find((s) => s.sku === 'sausage')!.stackId;
    const eggBagId = bagStacks.find((s) => s.sku === 'egg')!.stackId;

    // 香肠、鸡蛋放入冰箱（真实原子转移），面粉留在已装备双肩包里；覆盖 F / B 两种合法来源
    const moveToFridge = await d.ok({
      kind: 'inventory_transfer',
      source: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      target: { kind: 'home_container', containerId: 'fridge' },
      expectedRevision: afterBuy.revision,
      items: [
        { stackId: sausageBagId, quantity: 2 },
        { stackId: eggBagId, quantity: 2 },
      ],
    });
    expect(moveToFridge.projection.pantry).toEqual({ egg: 2, sausage: 2 });
    const stored = physicalOf(moveToFridge.projection);
    const fridgeSausage = stored.stacks.find(
      (s) => s.sku === 'sausage' && s.location.kind === 'home_container' && s.location.containerId === 'fridge',
    )!;
    const fridgeEgg = stored.stacks.find(
      (s) => s.sku === 'egg' && s.location.kind === 'home_container' && s.location.containerId === 'fridge',
    )!;
    expect(fridgeSausage.quantity).toBe(2);
    expect(fridgeEgg.quantity).toBe(2);
    expect(stackOf(stored, flourBagId)?.location).toEqual({ kind: 'bag', bagId: STARTER_BACKPACK_ID });

    const { accessId } = await enterAccess(d, 'home');

    // 1) 取面粉（已装备包 B）：首件建会话 rev=1
    const firstTake = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: flourBagId,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
    });
    const firstDetail = firstTake.detail as Record<string, any>;
    const sessionId = String(firstDetail.sessionId);
    expect(firstDetail.rev).toBe(1);
    expect(firstDetail.trayStackId).toBe(flourBagId);
    expect(firstDetail.sourceRemaining).toBe(0);
    expect(firstDetail.mode).toBe('guide');
    expect(firstDetail.recipeKey).toBe('home:sausage_pancake');
    expect(firstDetail.phase).toBe('collect');
    expect(firstDetail.anchor).toBe('fridge');
    let phys = physicalOf(firstTake.projection);
    expect(phys.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 1,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
      phase: 'collect',
      anchor: 'fridge',
    });
    expect(phys.kitchenV1?.session?.lines).toEqual([
      { stackId: flourBagId, origin: { kind: 'bag', bagId: STARTER_BACKPACK_ID }, originalStackId: flourBagId },
    ]);
    expect(stackOf(phys, flourBagId)?.location).toEqual({ kind: 'kitchen_tray', sessionId });

    // 2) 取香肠（冰箱 F，拆一份，留下 1 份）
    const sausageTake = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: fridgeSausage.stackId,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
      sessionId,
      rev: 1,
    });
    const sausageDetail = sausageTake.detail as Record<string, any>;
    const traySausageId = String(sausageDetail.trayStackId);
    expect(sausageDetail.rev).toBe(2);
    expect(traySausageId).not.toBe(fridgeSausage.stackId);
    expect(sausageDetail.sourceRemaining).toBe(1);
    phys = physicalOf(sausageTake.projection);
    expect(stackOf(phys, fridgeSausage.stackId)?.quantity).toBe(1);
    expect(stackOf(phys, traySausageId)).toMatchObject({
      sku: 'sausage',
      quantity: 1,
      location: { kind: 'kitchen_tray', sessionId },
    });
    expect(phys.kitchenV1?.session?.lines[1]).toEqual({
      stackId: traySausageId,
      origin: { kind: 'home_container', containerId: 'fridge' },
      originalStackId: fridgeSausage.stackId,
    });

    // 3) 取鸡蛋（冰箱 F，拆一份，留下 1 份）→ 三样齐全
    const eggTake = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: fridgeEgg.stackId,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
      sessionId,
      rev: 2,
    });
    const eggDetail = eggTake.detail as Record<string, any>;
    const trayEggId = String(eggDetail.trayStackId);
    expect(eggDetail.rev).toBe(3);
    expect(eggDetail.sourceRemaining).toBe(1);
    phys = physicalOf(eggTake.projection);
    expect(stackOf(phys, fridgeEgg.stackId)?.quantity).toBe(1);
    expect(phys.kitchenV1?.session?.lines).toHaveLength(3);
    expect(phys.kitchenV1?.counts).toEqual({});
    expect(phys.kitchenV1?.works).toEqual([]);

    // 端起托盘 → 放到操作台就位（prepared）
    const toHands = await d.ok({
      kind: 'kitchen_move',
      accessId,
      sessionId,
      rev: 3,
      to: 'hands',
      recipeKey: 'home:sausage_pancake',
    });
    expect(toHands.detail).toMatchObject({ sessionId, rev: 4, anchor: 'hands', phase: 'collect' });
    phys = physicalOf(toHands.projection);
    expect(phys.hands.twoHandTool).toEqual({ kind: 'tray', refId: sessionId, mapId: 'home' });
    expect(phys.hands.left_hand).toBeNull();
    expect(phys.hands.right_hand).toBeNull();

    const toCounter = await d.ok({ kind: 'kitchen_move', accessId, sessionId, rev: 4, to: 'counter' });
    expect(toCounter.detail).toMatchObject({ sessionId, rev: 5, anchor: 'counter', phase: 'prepared' });
    phys = physicalOf(toCounter.projection);
    expect(phys.hands.twoHandTool).toBeNull();
    expect(phys.kitchenV1?.session?.lines).toHaveLength(3);
    expect(phys.kitchenV1?.counts).toEqual({});
    expect(phys.kitchenV1?.works).toEqual([]);
    expect(totalOf(phys, 'flour')).toBe(1);
    expect(totalOf(phys, 'sausage')).toBe(2);
    expect(totalOf(phys, 'egg')).toBe(2);

    // 旧版裸 dishId 做菜请求关闭：即便台面已就位也拒绝，且不扣任何材料/不写完成记录
    const legacyCook = await d.post({ kind: 'cook_recipe', dishId: 'sausage_pancake' });
    expectError(legacyCook, 400, 'ITEM_ACTION_BLOCKED', { code: 'UPDATE_REQUIRED' });
    const afterLegacy = await getEconomy(app, cookie, 'c1');
    expect(afterLegacy.serverRevision).toBe(d.rev());
    phys = physicalOf(afterLegacy);
    expect(phys.kitchenV1?.session).toMatchObject({ id: sessionId, rev: 5, phase: 'prepared', anchor: 'counter' });
    expect(phys.kitchenV1?.counts).toEqual({});
    expect(phys.kitchenV1?.works).toEqual([]);
    expect(totalOf(phys, 'flour')).toBe(1);

    // 合法新式成菜：按真实步骤依赖序列提交，产出唯一作品
    const cookCommandId = rid('cook');
    const look = makeLook();
    const completedIds = kitchenSteps('sausage_pancake').map((s) => s.id);
    const cookCommand: Record<string, unknown> = {
      kind: 'cook_recipe',
      accessId,
      dishId: 'sausage_pancake',
      sessionId,
      rev: 5,
      look,
      completedIds,
    };
    const expectedRevBeforeCook = d.rev();
    const cook = await d.ok(cookCommand, cookCommandId);
    const cookDetail = cook.detail as Record<string, any>;
    const outputId = String(cookDetail.outputId);
    expect(cookDetail).toMatchObject({
      dishId: 'sausage_pancake',
      dishKey: 'home:sausage_pancake',
      recipeKey: 'home:sausage_pancake',
      firstTime: true,
      outputId,
      workId: cookCommandId,
      actualLocation: { kind: 'kitchen_tray', sessionId },
      rev: 6,
    });
    expect(cookDetail.domainEvent).toMatchObject({
      eventId: `ev:${cookCommandId}:cook`,
      type: 'RecipeCompleted',
      recipeKey: 'home:sausage_pancake',
      dishKey: 'home:sausage_pancake',
      dishId: 'sausage_pancake',
      firstTime: true,
      workId: cookCommandId,
      look,
    });
    phys = physicalOf(cook.projection);
    expect(phys.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 6,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
      phase: 'cooked',
      anchor: 'counter',
      lines: [],
      outputId,
    });
    expect(phys.kitchenV1?.counts).toEqual({ 'home:sausage_pancake': 1 });
    expect(phys.kitchenV1?.works).toEqual([
      { workId: cookCommandId, recipeKey: 'home:sausage_pancake', at: NOW, look },
    ]);
    expect(phys.completedHomeRecipes).toEqual(['home:sausage_pancake']);
    expect(stackOf(phys, outputId)).toMatchObject({
      itemKind: 'treat',
      sku: 'sausage_pancake',
      quantity: 1,
      location: { kind: 'kitchen_tray', sessionId },
      dishLook: { workId: cookCommandId, look },
    });
    expect(stackOf(phys, flourBagId)).toBeUndefined();
    expect(stackOf(phys, traySausageId)).toBeUndefined();
    expect(stackOf(phys, trayEggId)).toBeUndefined();
    expect(stackOf(phys, fridgeSausage.stackId)?.quantity).toBe(1);
    expect(stackOf(phys, fridgeEgg.stackId)?.quantity).toBe(1);
    expect(phys.stacks.filter((s) => s.location.kind === 'kitchen_tray')).toHaveLength(1);
    expect(cook.projection.pantry).toEqual({ egg: 1, sausage: 1 });
    expect(cook.projection.treats).toEqual({});
    expect(totalOf(phys, 'flour')).toBe(0);

    // 重复提交同一 commandId + 同 payload：幂等重放，只扣一次料、只记一份作品，剩余肠/蛋不被二次消耗
    const replayCook = await d.post(cookCommand, {
      commandId: cookCommandId,
      expectedServerRevision: expectedRevBeforeCook,
    });
    expect(replayCook.statusCode, replayCook.body).toBe(200);
    const replayCookBody = replayCook.json<EconomyCommandResult>();
    expect(replayCookBody.replayed).toBe(true);
    expect(replayCookBody.serverRevision).toBe(cook.serverRevision);
    expect(replayCookBody.detail).toMatchObject({ outputId, workId: cookCommandId, firstTime: true, rev: 6 });
    let fresh = await getEconomy(app, cookie, 'c1');
    expect(fresh.serverRevision).toBe(cook.serverRevision);
    phys = physicalOf(fresh);
    expect(phys.kitchenV1?.counts).toEqual({ 'home:sausage_pancake': 1 });
    expect(phys.kitchenV1?.works).toHaveLength(1);
    expect(phys.stacks.filter((s) => s.itemKind === 'treat')).toHaveLength(1);
    expect(stackOf(phys, fridgeSausage.stackId)?.quantity).toBe(1);
    expect(stackOf(phys, fridgeEgg.stackId)?.quantity).toBe(1);

    // 同 commandId 异载荷 → 409 REQUEST_ID_REUSED；旧 CAS → SAVE_CONFLICT；旧 rev → KITCHEN_STALE；已熟再成菜 → WRONG_PLACE
    const reusedCook = await d.post({ ...cookCommand, look: makeLook({ plate: 2 }) }, { commandId: cookCommandId });
    expectError(reusedCook, 409, 'REQUEST_ID_REUSED');
    const staleCasCook = await d.post(cookCommand, {
      commandId: rid('cook_stale'),
      expectedServerRevision: expectedRevBeforeCook,
    });
    expectError(staleCasCook, 409, 'SAVE_CONFLICT');
    const staleSessionCook = await d.post(cookCommand, { commandId: rid('cook_again') });
    expectError(staleSessionCook, 409, 'KITCHEN_STALE', { code: 'KITCHEN_STALE' });
    const cookedAgain = await d.post({ ...cookCommand, rev: 6 }, { commandId: rid('cook_again2') });
    expectError(cookedAgain, 400, 'ITEM_ACTION_BLOCKED', { code: 'WRONG_PLACE' });
    fresh = await getEconomy(app, cookie, 'c1');
    expect(fresh.serverRevision).toBe(cook.serverRevision);
    expect(physicalOf(fresh).kitchenV1?.counts).toEqual({ 'home:sausage_pancake': 1 });

    // 交付成品：先覆盖错误 outputId / 非法目标 / 未装备包 / 旧 rev，均零写入
    const deliverBase: Record<string, unknown> = {
      kind: 'kitchen_deliver',
      accessId,
      sessionId,
      rev: 6,
      outputId,
      dest: { kind: 'home_container', containerId: 'dining_table' },
    };
    expectError(
      await d.post({ ...deliverBase, outputId: 'stk_wrong_out' }, { commandId: rid('del_wrong_out') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post(
        { ...deliverBase, dest: { kind: 'home_container', containerId: 'pantry_cabinet' } },
        { commandId: rid('del_bad_dest') },
      ),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post({ ...deliverBase, dest: { kind: 'bag', bagId: 'bag_not_here' } }, { commandId: rid('del_bad_bag') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post({ ...deliverBase, rev: 5 }, { commandId: rid('del_stale_rev') }),
      409,
      'KITCHEN_STALE',
      { code: 'KITCHEN_STALE' },
    );
    fresh = await getEconomy(app, cookie, 'c1');
    expect(physicalOf(fresh).kitchenV1?.session).toMatchObject({ phase: 'cooked', rev: 6, outputId });

    const deliverCommandId = rid('deliver');
    const deliverExpectedRev = d.rev();
    const deliver = await d.ok(deliverBase, deliverCommandId);
    expect(deliver.detail).toMatchObject({
      outputId,
      actualLocation: { kind: 'home_container', containerId: 'dining_table' },
      remainingCapacity: 11,
      freeUnits: 11,
      remainingFreeUnits: 11,
      session: null,
    });
    expect(deliver.projection.treats).toEqual({ sausage_pancake: 1 });
    phys = physicalOf(deliver.projection);
    expect(phys.kitchenV1?.session).toBeNull();
    expect(phys.kitchenV1?.counts).toEqual({ 'home:sausage_pancake': 1 });
    expect(phys.kitchenV1?.works).toHaveLength(1);
    expect(stackOf(phys, outputId)).toMatchObject({
      itemKind: 'treat',
      sku: 'sausage_pancake',
      quantity: 1,
      location: { kind: 'home_container', containerId: 'dining_table' },
      dishLook: { workId: cookCommandId, look },
    });
    expect(phys.hands.twoHandTool).toBeNull();

    // 交付重复提交：同 commandId 重放不回滚/不重复；新 commandId 再交付 → KITCHEN_STALE
    const replayDeliver = await d.post(deliverBase, {
      commandId: deliverCommandId,
      expectedServerRevision: deliverExpectedRev,
    });
    expect(replayDeliver.statusCode, replayDeliver.body).toBe(200);
    expect(replayDeliver.json<EconomyCommandResult>().replayed).toBe(true);
    expectError(
      await d.post(deliverBase, { commandId: rid('deliver_again') }),
      409,
      'KITCHEN_STALE',
      { code: 'KITCHEN_STALE' },
    );
    fresh = await getEconomy(app, cookie, 'c1');
    expect(fresh.serverRevision).toBe(deliver.serverRevision);
    expect(fresh.treats).toEqual({ sausage_pancake: 1 });
    expect(physicalOf(fresh).stacks.filter((s) => s.itemKind === 'treat')).toHaveLength(1);

    // 第二份：只剩 1 香肠 + 1 鸡蛋，没有面粉 → 可入盘但无法端起/开火；再次取面粉失败，完成计数仍为 1
    const round2S = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: fridgeSausage.stackId,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
    });
    const session2 = String((round2S.detail as Record<string, any>).sessionId);
    expect((round2S.detail as Record<string, any>).rev).toBe(1);
    const round2E = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: fridgeEgg.stackId,
      mode: 'guide',
      recipeKey: 'home:sausage_pancake',
      sessionId: session2,
      rev: 1,
    });
    expect((round2E.detail as Record<string, any>).rev).toBe(2);
    expect(physicalOf(round2E.projection).stacks.some((s) => s.sku === 'flour')).toBe(false);
    expectError(
      await d.post(
        { kind: 'kitchen_move', accessId, sessionId: session2, rev: 2, to: 'hands' },
        { commandId: rid('move_no_flour') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'NOT_ENOUGH_INGREDIENTS' },
    );
    expectError(
      await d.post(
        {
          kind: 'kitchen_take',
          accessId,
          sourceStackId: 'stk_missing_flour',
          mode: 'guide',
          recipeKey: 'home:sausage_pancake',
          sessionId: session2,
          rev: 2,
        },
        { commandId: rid('take_no_flour') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    fresh = await getEconomy(app, cookie, 'c1');
    const physEnd = physicalOf(fresh);
    expect(physEnd.kitchenV1?.session).toMatchObject({
      id: session2,
      rev: 2,
      phase: 'collect',
      anchor: 'fridge',
    });
    expect(physEnd.kitchenV1?.counts).toEqual({ 'home:sausage_pancake': 1 });
    expect(physEnd.kitchenV1?.works).toHaveLength(1);
    expect(totalOf(physEnd, 'sausage')).toBe(1);
    expect(totalOf(physEnd, 'egg')).toBe(1);
    expect(totalOf(physEnd, 'flour')).toBe(0);
  });

  it('移入与取消库存：手/冰箱拆分入盘、重复取料幂等、缺料不能端起、托盘锁定与退料/撤销整盘守恒', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => NOW });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_inventory', PASSWORD);
    const cookie = account.cookie;
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_hand_tomato', sku: 'tomato', quantity: 1, location: { kind: 'hand', slot: 'left_hand' } },
          { stackId: 'stk_fridge_egg', sku: 'egg', quantity: 2, location: { kind: 'home_container', containerId: 'fridge' } },
        ]);
      },
    });
    const d = makeDriver(app, session);
    const { accessId } = await enterAccess(d, 'home');
    let phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys.hands.left_hand).toEqual({ kind: 'stack', stackId: 'stk_hand_tomato' });
    expect(stackOf(phys, 'stk_fridge_egg')?.quantity).toBe(2);

    // 从手槽取番茄（首件建会话）：手槽清空，托盘记录 H 来源
    const takeTomatoId = rid('take');
    const takeTomatoCmd: Record<string, unknown> = {
      kind: 'kitchen_take',
      accessId,
      sourceStackId: 'stk_hand_tomato',
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
    };
    const takeTomato = await d.ok(takeTomatoCmd, takeTomatoId);
    const tomatoDetail = takeTomato.detail as Record<string, any>;
    const sessionId = String(tomatoDetail.sessionId);
    expect(tomatoDetail).toMatchObject({
      rev: 1,
      trayStackId: 'stk_hand_tomato',
      sourceRemaining: 0,
      phase: 'collect',
      anchor: 'fridge',
    });
    phys = physicalOf(takeTomato.projection);
    expect(phys.hands.left_hand).toBeNull();
    expect(stackOf(phys, 'stk_hand_tomato')?.location).toEqual({ kind: 'kitchen_tray', sessionId });
    expect(phys.kitchenV1?.session?.lines).toEqual([
      { stackId: 'stk_hand_tomato', origin: { kind: 'hand', slot: 'left_hand' }, originalStackId: 'stk_hand_tomato' },
    ]);

    // 未配齐不能端起；未知来源不能取；托盘不能被普通转移写入
    expectError(
      await d.post(
        { kind: 'kitchen_move', accessId, sessionId, rev: 1, to: 'hands' },
        { commandId: rid('move_incomplete') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'NOT_ENOUGH_INGREDIENTS' },
    );
    expectError(
      await d.post(
        {
          kind: 'kitchen_take',
          accessId,
          sourceStackId: 'stk_pickup_remote',
          mode: 'guide',
          recipeKey: 'home:tomato_egg',
          sessionId,
          rev: 1,
        },
        { commandId: rid('take_missing') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    const trayTransfer = await d.post(
      {
        kind: 'inventory_transfer',
        source: { kind: 'home_container', containerId: 'fridge' },
        target: { kind: 'kitchen_tray', sessionId },
        expectedRevision: physicalOf(await getEconomy(app, cookie, 'c1')).revision,
        items: [{ stackId: 'stk_fridge_egg', quantity: 1 }],
      },
      { commandId: rid('transfer_tray') },
    );
    expectError(trayTransfer, 400, 'VALIDATION_FAILED');
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys.kitchenV1?.session).toMatchObject({ id: sessionId, rev: 1 });
    expect(stackOf(phys, 'stk_fridge_egg')?.quantity).toBe(2);

    // 从冰箱取鸡蛋（数量 2 拆 1）：原栈留 1，托盘新栈 1
    const takeEggId = rid('take');
    const takeEggCmd: Record<string, unknown> = {
      kind: 'kitchen_take',
      accessId,
      sourceStackId: 'stk_fridge_egg',
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
      sessionId,
      rev: 1,
    };
    const takeEggExpectedRev = d.rev();
    const takeEgg = await d.ok(takeEggCmd, takeEggId);
    const eggDetail = takeEgg.detail as Record<string, any>;
    const trayEggId = String(eggDetail.trayStackId);
    expect(eggDetail).toMatchObject({ sessionId, rev: 2, sourceRemaining: 1 });
    expect(trayEggId).not.toBe('stk_fridge_egg');
    expect(physicalOf(takeEgg.projection).stacks.find((s) => s.stackId === 'stk_fridge_egg')?.quantity).toBe(1);

    // 重复提交同一取料 commandId：不重复拆分/扣料，回放原回执
    const replayEgg = await d.post(takeEggCmd, { commandId: takeEggId, expectedServerRevision: takeEggExpectedRev });
    expect(replayEgg.statusCode, replayEgg.body).toBe(200);
    const replayEggBody = replayEgg.json<EconomyCommandResult>();
    expect(replayEggBody.replayed).toBe(true);
    expect(replayEggBody.detail).toMatchObject({ sessionId, rev: 2, trayStackId: trayEggId, sourceRemaining: 1 });
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys.stacks.filter((s) => s.sku === 'egg')).toHaveLength(2);
    expect(totalOf(phys, 'egg')).toBe(2);
    expect(stackOf(phys, 'stk_fridge_egg')?.quantity).toBe(1);
    expect(stackOf(phys, trayEggId)?.quantity).toBe(1);
    expect(phys.kitchenV1?.session?.lines).toHaveLength(2);
    expect(phys.kitchenV1?.session?.rev).toBe(2);

    // 端起托盘：两手空闲被占用为双手托盘；此时退料被拒 NEED_BOTH_HANDS
    const hands = await moveTray(d, sessionId, 2, 'hands', 'home:tomato_egg');
    expect(hands).toMatchObject({ sessionId, rev: 3, anchor: 'hands', phase: 'collect' });
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys.hands.twoHandTool).toEqual({ kind: 'tray', refId: sessionId, mapId: 'home' });
    expectError(
      await d.post(
        {
          kind: 'kitchen_return',
          accessId,
          sessionId,
          rev: 3,
          stackIds: [trayEggId],
          targets: [{ kind: 'home_container', containerId: 'fridge' }],
        },
        { commandId: rid('return_while_holding') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'NEED_BOTH_HANDS' },
    );

    // 就位 prepared → 放回备菜位撤销加工预览（prepared → collect）
    const counter = await moveTray(d, sessionId, 3, 'counter');
    expect(counter).toMatchObject({ sessionId, rev: 4, anchor: 'counter', phase: 'prepared' });
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys.hands.twoHandTool).toBeNull();
    expect(phys.kitchenV1?.session?.lines).toHaveLength(2);
    const backToFridge = await moveTray(d, sessionId, 4, 'fridge');
    expect(backToFridge).toMatchObject({ sessionId, rev: 5, anchor: 'fridge', phase: 'collect' });

    // 退料目标与合法去向不符：整批不写
    expectError(
      await d.post(
        {
          kind: 'kitchen_return',
          accessId,
          sessionId,
          rev: 5,
          stackIds: [trayEggId],
          targets: [{ kind: 'home_container', containerId: 'pantry_cabinet' }],
        },
        { commandId: rid('return_wrong_target') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys.kitchenV1?.session).toMatchObject({ id: sessionId, rev: 5, phase: 'collect', anchor: 'fridge' });
    expect(phys.kitchenV1?.session?.lines).toHaveLength(2);

    // 先退番茄回左手（部分退料，会话保留，rev+1）
    const returnTomato = await d.ok({
      kind: 'kitchen_return',
      accessId,
      sessionId,
      rev: 5,
      stackIds: ['stk_hand_tomato'],
      targets: [{ kind: 'hand', slot: 'left_hand' }],
    });
    expect(returnTomato.detail).toMatchObject({
      stackIds: ['stk_hand_tomato'],
      targets: [{ kind: 'hand', slot: 'left_hand' }],
      locations: [{ kind: 'hand', slot: 'left_hand' }],
      rev: 6,
    });
    const returnTomatoDetail = returnTomato.detail as Record<string, any>;
    expect(returnTomatoDetail.session).toMatchObject({
      id: sessionId,
      rev: 6,
      phase: 'collect',
      anchor: 'fridge',
    });
    expect(returnTomatoDetail.session.lines).toEqual([
      {
        stackId: trayEggId,
        origin: { kind: 'home_container', containerId: 'fridge' },
        originalStackId: 'stk_fridge_egg',
      },
    ]);
    phys = physicalOf(returnTomato.projection);
    expect(phys.hands.left_hand).toEqual({ kind: 'stack', stackId: 'stk_hand_tomato' });
    expect(stackOf(phys, 'stk_hand_tomato')).toMatchObject({
      quantity: 1,
      location: { kind: 'hand', slot: 'left_hand' },
    });
    expect(stackOf(phys, trayEggId)?.location).toEqual({ kind: 'kitchen_tray', sessionId });
    expect(stackOf(phys, 'stk_fridge_egg')?.quantity).toBe(1);

    // 再退鸡蛋回冰箱：并回原栈，会话清空，库存数量守恒
    const returnEgg = await d.ok({
      kind: 'kitchen_return',
      accessId,
      sessionId,
      rev: 6,
      stackIds: [trayEggId],
      targets: [{ kind: 'home_container', containerId: 'fridge' }],
    });
    expect(returnEgg.detail).toMatchObject({
      stackIds: [trayEggId],
      targets: [{ kind: 'home_container', containerId: 'fridge' }],
      locations: [{ kind: 'home_container', containerId: 'fridge' }],
      session: null,
      rev: null,
    });
    phys = physicalOf(returnEgg.projection);
    expect(phys.kitchenV1?.session).toBeNull();
    expect(phys.kitchenV1?.counts).toEqual({});
    expect(phys.kitchenV1?.works).toEqual([]);
    expect(phys.hands.twoHandTool).toBeNull();
    expect(phys.hands.left_hand).toEqual({ kind: 'stack', stackId: 'stk_hand_tomato' });
    expect(phys.stacks.some((s) => s.location.kind === 'kitchen_tray')).toBe(false);
    expect(stackOf(phys, 'stk_hand_tomato')).toMatchObject({
      quantity: 1,
      location: { kind: 'hand', slot: 'left_hand' },
    });
    expect(stackOf(phys, 'stk_fridge_egg')?.quantity).toBe(2);
    expect(stackOf(phys, trayEggId)).toBeUndefined();
    expect(totalOf(phys, 'tomato')).toBe(1);
    expect(totalOf(phys, 'egg')).toBe(2);

    // 会话已结束，再退回（旧 session/rev）→ KITCHEN_STALE
    expectError(
      await d.post(
        {
          kind: 'kitchen_return',
          accessId,
          sessionId,
          rev: 6,
          stackIds: [trayEggId],
          targets: [{ kind: 'home_container', containerId: 'fridge' }],
        },
        { commandId: rid('return_closed') },
      ),
      409,
      'KITCHEN_STALE',
      { code: 'KITCHEN_STALE' },
    );
  });

  it('双手持物时不能端起托盘、冰箱位不能直接成菜；双手空闲后才可继续', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => NOW });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_hands', PASSWORD);
    const cookie = account.cookie;
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_fridge_tomato', sku: 'tomato', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } },
          { stackId: 'stk_fridge_egg', sku: 'egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } },
          { stackId: 'stk_hand_cheese', sku: 'cheese', quantity: 1, location: { kind: 'hand', slot: 'right_hand' } },
        ]);
      },
    });
    const d = makeDriver(app, session);
    const { accessId } = await enterAccess(d, 'home');
    const tray = await takeTray(d, 'guide', 'home:tomato_egg', ['stk_fridge_tomato', 'stk_fridge_egg']);
    expect(tray.rev).toBe(2);
    const before = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(before.hands.right_hand).toEqual({ kind: 'stack', stackId: 'stk_hand_cheese' });

    expectError(
      await d.post(
        { kind: 'kitchen_move', accessId, sessionId: tray.sessionId, rev: 2, to: 'hands' },
        { commandId: rid('move_busy_hands') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'NEED_BOTH_HANDS' },
    );
    expectError(
      await d.post(
        { kind: 'kitchen_move', accessId, sessionId: tray.sessionId, rev: 2, to: 'counter' },
        { commandId: rid('move_counter_early') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    const after = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(after.kitchenV1?.session).toMatchObject({
      id: tray.sessionId,
      rev: 2,
      phase: 'collect',
      anchor: 'fridge',
    });
    expect(after.hands.twoHandTool).toBeNull();
    expect(after.hands.right_hand).toEqual({ kind: 'stack', stackId: 'stk_hand_cheese' });
    expect(after.stacks.filter((s) => s.location.kind === 'kitchen_tray')).toHaveLength(2);
  });

  it('kitchen_access：票据签发/替换/离场/过期/地图与登录会话绑定、跨角色与跨账号隔离、普通存档不泄露票据', async () => {
    let clockMs = NOW;
    ctx = await createTestApp(
      { maxCharacters: 5, registerPerHour: 1000, loginPerQuarterHour: 1000 },
      { nowMs: () => clockMs },
    );
    const app = ctx.app;
    const aliceAccount = await registerAccount(app, 'k66_access_a', PASSWORD);
    const alice = aliceAccount.cookie;
    const aliceSession = await createSeededPlaySession(app, ctx.config.dbFile, aliceAccount, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_a_tomato', sku: 'tomato', quantity: 2, location: { kind: 'home_container', containerId: 'fridge' } },
          { stackId: 'stk_a_egg', sku: 'egg', quantity: 2, location: { kind: 'home_container', containerId: 'fridge' } },
        ]);
      },
    });
    // 服务端真实建角（v1）+ 预置实体库存（v2）
    expect(aliceSession.version).toBe(2);
    const a = makeDriver(app, aliceSession);

    // 非空 expectedServerRevision 与 CAS
    expectError(
      await a.post({ kind: 'kitchen_access', op: 'enter', mapId: 'home' }, { expectedServerRevision: null }),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await a.post({ kind: 'kitchen_access', op: 'enter', mapId: 'home' }, { expectedServerRevision: 0 }),
      409,
      'SAVE_CONFLICT',
    );

    const first = await a.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    const firstDetail = first.detail as Record<string, any>;
    const access1 = String(firstDetail.accessId);
    expect(firstDetail).toMatchObject({
      op: 'enter',
      mapId: 'home',
      issuedAt: clockMs,
      expiresAt: clockMs + 12 * 3600_000,
    });
    expect(access1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    a.setAccessId(access1);
    // 票据只在进程内，不写入普通存档正文：69 号按地图投影与按域差量读取都不包含访问票据
    const homeView = await send(app, 'GET', '/api/v1/characters/c1/maps/home', undefined, { cookie: alice });
    expect(homeView.statusCode, homeView.body).toBe(200);
    expect(homeView.body).not.toContain(access1);
    const changesView = await send(app, 'GET', '/api/v1/characters/c1/changes?knownVersion=0', undefined, { cookie: alice });
    expect(changesView.statusCode, changesView.body).toBe(200);
    expect(changesView.body).not.toContain(access1);

    // 缺/错票据
    expectError(
      await a.post({ kind: 'kitchen_take', sourceStackId: 'stk_a_tomato', mode: 'guide', recipeKey: 'home:tomato_egg' }),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await a.post({
        kind: 'kitchen_take',
        accessId: 'ticket_not_real_0001',
        sourceStackId: 'stk_a_tomato',
        mode: 'guide',
        recipeKey: 'home:tomato_egg',
      }),
      409,
      'WRONG_PLACE',
      { code: 'WRONG_PLACE', mapId: 'home' },
    );
    expectError(
      await a.post(
        {
          kind: 'kitchen_take',
          accessId: access1,
          sourceStackId: 'stk_a_tomato',
          mode: 'guide',
          recipeKey: 'home:tomato_egg',
        },
        { expectedServerRevision: 1 },
      ),
      409,
      'SAVE_CONFLICT',
    );
    const takeTomato = await a.ok({
      kind: 'kitchen_take',
      accessId: access1,
      sourceStackId: 'stk_a_tomato',
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
    });
    const sessionId = String((takeTomato.detail as Record<string, any>).sessionId);
    expect((takeTomato.detail as Record<string, any>).rev).toBe(1);

    // 重新进入替换旧票据；旧票据随即失效
    const second = await a.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    const access2 = String((second.detail as Record<string, any>).accessId);
    expect(access2).not.toBe(access1);
    expect((second.detail as Record<string, any>).issuedAt).toBe(clockMs);
    a.setAccessId(access2);
    expectError(
      await a.post({
        kind: 'kitchen_take',
        accessId: access1,
        sourceStackId: 'stk_a_egg',
        mode: 'guide',
        recipeKey: 'home:tomato_egg',
        sessionId,
        rev: 1,
      }),
      409,
      'WRONG_PLACE',
    );
    let phys = physicalOf(await getEconomy(app, alice, 'c1'));
    expect(phys.kitchenV1?.session?.lines).toHaveLength(1);
    expect(stackOf(phys, 'stk_a_egg')?.quantity).toBe(2);

    // 旧页面迟到的 leave 不能注销新票据
    const leaveOld = await a.ok({ kind: 'kitchen_access', op: 'leave', mapId: 'home', accessId: access1 });
    expect(leaveOld.detail).toMatchObject({ op: 'leave', mapId: 'home', released: false });
    const takeEgg = await a.ok({
      kind: 'kitchen_take',
      accessId: access2,
      sourceStackId: 'stk_a_egg',
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
      sessionId,
      rev: 1,
    });
    expect((takeEgg.detail as Record<string, any>).rev).toBe(2);

    // 地图不匹配的 leave 不注销 home 票据
    const leaveWrongMap = await a.ok({ kind: 'kitchen_access', op: 'leave', mapId: 'bakery', accessId: access2 });
    expect(leaveWrongMap.detail).toMatchObject({ op: 'leave', mapId: 'bakery', released: false });
    const moveHands = await a.ok({ kind: 'kitchen_move', accessId: access2, sessionId, rev: 2, to: 'hands' });
    expect(moveHands.detail).toMatchObject({ rev: 3, anchor: 'hands' });

    // 匹配 leave 注销；随后票据失效，重复 leave released=false
    const leaveReal = await a.ok({ kind: 'kitchen_access', op: 'leave', mapId: 'home', accessId: access2 });
    expect(leaveReal.detail).toMatchObject({ op: 'leave', mapId: 'home', released: true });
    expectError(
      await a.post({ kind: 'kitchen_move', accessId: access2, sessionId, rev: 3, to: 'fridge' }),
      409,
      'WRONG_PLACE',
    );
    const leaveAgain = await a.ok({ kind: 'kitchen_access', op: 'leave', mapId: 'home', accessId: access2 });
    expect(leaveAgain.detail).toMatchObject({ released: false });

    // 重新进入后恢复可用；时钟推进超过 12 小时票据过期
    const third = await a.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    const access3 = String((third.detail as Record<string, any>).accessId);
    expect(access3).not.toBe(access2);
    a.setAccessId(access3);
    const moveFridge = await a.ok({ kind: 'kitchen_move', accessId: access3, sessionId, rev: 3, to: 'fridge' });
    expect(moveFridge.detail).toMatchObject({ rev: 4, anchor: 'fridge' });
    clockMs += 12 * 3600_000 + 1;
    expectError(
      await a.post({ kind: 'kitchen_move', accessId: access3, sessionId, rev: 4, to: 'hands' }),
      409,
      'WRONG_PLACE',
      { code: 'WRONG_PLACE', mapId: 'home' },
    );
    phys = physicalOf(await getEconomy(app, alice, 'c1'));
    expect(phys.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 4,
      anchor: 'fridge',
      phase: 'collect',
    });

    const fourth = await a.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    const fourthDetail = fourth.detail as Record<string, any>;
    const access4 = String(fourthDetail.accessId);
    expect(fourthDetail.issuedAt).toBe(clockMs);
    expect(fourthDetail.expiresAt).toBe(clockMs + 12 * 3600_000);
    a.setAccessId(access4);
    const moveHands2 = await a.ok({ kind: 'kitchen_move', accessId: access4, sessionId, rev: 4, to: 'hands' });
    expect(moveHands2.detail).toMatchObject({ rev: 5, anchor: 'hands' });

    // bakery 票据不能操作 home 厨房命令
    const enterBakery = await a.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'bakery' });
    const bakeryAccess = String((enterBakery.detail as Record<string, any>).accessId);
    expectError(
      await a.post({ kind: 'kitchen_move', accessId: bakeryAccess, sessionId, rev: 5, to: 'fridge' }),
      409,
      'WRONG_PLACE',
      { code: 'WRONG_PLACE', mapId: 'home' },
    );
    phys = physicalOf(await getEconomy(app, alice, 'c1'));
    expect(phys.kitchenV1?.session).toMatchObject({ rev: 5, anchor: 'hands' });

    const fifth = await a.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    const access5 = String((fifth.detail as Record<string, any>).accessId);
    a.setAccessId(access5);

    // 同账号另一角色不能用 c1 票据，且 c2 的票据不影响 c1
    const c2Session = await createSeededPlaySession(app, ctx.config.dbFile, aliceAccount, 'c2', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c2', [
          { stackId: 'stk_c2_egg', sku: 'egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } },
        ]);
      },
    });
    const a2 = makeDriver(app, c2Session);
    expectError(
      await a2.post(
        {
          kind: 'kitchen_take',
          accessId: access5,
          sourceStackId: 'stk_c2_egg',
          mode: 'guide',
          recipeKey: 'home:tomato_egg',
        },
        { expectedServerRevision: c2Session.version },
      ),
      409,
      'WRONG_PLACE',
    );
    expect(stackOf(physicalOf(await getEconomy(app, alice, 'c2')), 'stk_c2_egg')?.quantity).toBe(1);
    const c2Enter = await a2.ok({ kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    const c2Access = String((c2Enter.detail as Record<string, any>).accessId);
    expect(c2Access).not.toBe(access5);
    expectError(
      await a.post({ kind: 'kitchen_move', accessId: c2Access, sessionId, rev: 5, to: 'fridge' }),
      409,
      'WRONG_PLACE',
    );
    const c1Move = await a.ok({ kind: 'kitchen_move', accessId: access5, sessionId, rev: 5, to: 'fridge' });
    expect(c1Move.detail).toMatchObject({ rev: 6, anchor: 'fridge' });

    // 跨账号：别的账号用同一角色 ID 读不到/也不能复用 A 的票据
    const bobAccount = await registerAccount(app, 'k66_access_b', PASSWORD);
    const bob = bobAccount.cookie;
    const bobNoSave = await send(
      app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      {
        commandId: rid('bob_cmd'),
        expectedServerRevision: 1,
        command: {
          kind: 'kitchen_take',
          accessId: access5,
          sourceStackId: 'stk_a_tomato',
          mode: 'guide',
          recipeKey: 'home:tomato_egg',
        },
      },
      { cookie: bob, headers: playHeadersOf(rid('sess_bob'), 1, 1) },
    );
    expectError(bobNoSave, 404, 'NOT_FOUND');
    const bobSession = await createSeededPlaySession(app, ctx.config.dbFile, bobAccount, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_bob_egg', sku: 'egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } },
        ]);
      },
    });
    const b = makeDriver(app, bobSession);
    expectError(
      await b.post(
        {
          kind: 'kitchen_take',
          accessId: access5,
          sourceStackId: 'stk_bob_egg',
          mode: 'guide',
          recipeKey: 'home:tomato_egg',
        },
        { expectedServerRevision: bobSession.version },
      ),
      409,
      'WRONG_PLACE',
    );
    expect(stackOf(physicalOf(await getEconomy(app, bob, 'c1')), 'stk_bob_egg')?.quantity).toBe(1);

    // 同账号另一登录会话：旧会话签发的票据属于旧会话，不能在新会话使用
    const alice2 = await loginUser(app, 'k66_access_a');
    const currentC1 = await getEconomy(app, alice, 'c1');
    const crossSession = await send(
      app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      {
        commandId: rid('cross_session'),
        expectedServerRevision: currentC1.serverRevision,
        command: { kind: 'kitchen_move', accessId: access5, sessionId, rev: 6, to: 'hands' },
      },
      // 同一角色写入会话请求头仍匹配，但登录会话 Cookie 已换：票据绑定旧登录会话，必须拒绝
      { cookie: alice2, headers: aliceSession.headers },
    );
    expectError(crossSession, 409, 'WRONG_PLACE');
    expect(physicalOf(await getEconomy(app, alice, 'c1')).kitchenV1?.session).toMatchObject({
      rev: 6,
      anchor: 'fridge',
    });
    // 原会话与票据仍有效
    const afterCross = await a.ok({ kind: 'kitchen_move', accessId: access5, sessionId, rev: 6, to: 'hands' });
    expect(afterCross.detail).toMatchObject({ rev: 7, anchor: 'hands' });
  });

  it('非法厨房命令：旧 cook_recipe 关闭、错误步骤/外观/字段/会话/位置全部拒绝且零部分写入，修正后合法成菜仍成功', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => NOW });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_invalid', PASSWORD);
    const cookie = account.cookie;
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_fridge_tomato', sku: 'tomato', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } },
          { stackId: 'stk_fridge_egg', sku: 'egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } },
          {
            stackId: 'stk_pickup_egg',
            sku: 'egg',
            quantity: 1,
            location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_remote' },
          },
        ]);
      },
    });
    const d = makeDriver(app, session);
    const { accessId } = await enterAccess(d, 'home');

    const firstTake = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: 'stk_fridge_tomato',
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
    });
    const sessionId = String((firstTake.detail as Record<string, any>).sessionId);

    // 取料字段/会话契约错误
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_fridge_egg',
        mode: 'guide',
        recipeKey: null,
        sessionId,
        rev: 1,
      }),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_fridge_egg',
        mode: 'guide',
        recipeKey: 'home:tomato_egg',
        sessionId,
      }),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_fridge_egg',
        mode: 'solo',
        recipeKey: 'home:tomato_egg',
        sessionId,
        rev: 1,
      }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_STEP' },
    );
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_fridge_egg',
        mode: 'guide',
        recipeKey: 'home:fruit_salad',
        sessionId,
        rev: 1,
      }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_STEP' },
    );
    // 领取台里的已付鸡蛋是远程来源，不能直接下锅；额外字段拒绝
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_pickup_egg',
        mode: 'guide',
        recipeKey: 'home:tomato_egg',
        sessionId,
        rev: 1,
      }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_fridge_egg',
        mode: 'guide',
        recipeKey: 'home:tomato_egg',
        sessionId,
        rev: 1,
        sneaky: true,
      }),
      400,
      'VALIDATION_FAILED',
    );
    let fresh = await getEconomy(app, cookie, 'c1');
    expect(physicalOf(fresh).kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 1,
      phase: 'collect',
      anchor: 'fridge',
    });
    expect(physicalOf(fresh).kitchenV1?.session?.lines).toHaveLength(1);
    expect(totalOf(physicalOf(fresh), 'egg')).toBe(2);

    // 取冰箱鸡蛋补齐（rev 1 → 2）
    const secondTake = await d.ok({
      kind: 'kitchen_take',
      accessId,
      sourceStackId: 'stk_fridge_egg',
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
      sessionId,
      rev: 1,
    });
    expect((secondTake.detail as Record<string, any>).rev).toBe(2);

    // 尚未端起/就位时成菜：WRONG_PLACE
    const legalSteps = kitchenSteps('tomato_egg').map((s) => s.id);
    const cookBase: Record<string, unknown> = {
      kind: 'cook_recipe',
      accessId,
      dishId: 'tomato_egg',
      sessionId,
      rev: 2,
      look: makeLook(),
      completedIds: legalSteps,
    };
    expectError(
      await d.post(cookBase, { commandId: rid('cook_collect') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );

    const hands = await moveTray(d, sessionId, 2, 'hands');
    expect(hands).toMatchObject({ rev: 3, anchor: 'hands', phase: 'collect' });
    expectError(
      await d.post({ ...cookBase, rev: 3 }, { commandId: rid('cook_hands') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    const counter = await moveTray(d, sessionId, 3, 'counter');
    expect(counter).toMatchObject({ rev: 4, anchor: 'counter', phase: 'prepared' });
    const preparedCook: Record<string, unknown> = { ...cookBase, rev: 4 };

    // 旧版裸 dishId（含 home: 前缀）都关闭
    expectError(
      await d.post({ kind: 'cook_recipe', dishId: 'tomato_egg' }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'UPDATE_REQUIRED' },
    );
    expectError(
      await d.post({ kind: 'cook_recipe', dishId: 'home:tomato_egg' }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'UPDATE_REQUIRED' },
    );

    // 形状/外观非法
    expectError(
      await d.post(
        { kind: 'cook_recipe', accessId, dishId: 'tomato_egg', sessionId, rev: 4 },
        { commandId: rid('cook_missing') },
      ),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post({ ...preparedCook, extra: 1 }, { commandId: rid('cook_extra') }),
      400,
      'VALIDATION_FAILED',
    );
    const lookNoWater: Record<string, unknown> = { plate: 1, pieces: 4, mix: 0, browning: 1, points: [] };
    expectError(
      await d.post({ ...preparedCook, look: lookNoWater }, { commandId: rid('cook_look_missing') }),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post(
        { ...preparedCook, look: makeLook({ points: [{ x: 101, y: 0 }] }) },
        { commandId: rid('cook_look_bounds') },
      ),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post({ ...preparedCook, look: makeLook({ pieces: 5 }) }, { commandId: rid('cook_look_pieces') }),
      400,
      'VALIDATION_FAILED',
    );

    // 步骤非法：缺步、重复、逆序、未知步、别道菜步骤、错菜
    const illegalStepCases: Array<[string, string[]]> = [
      ['缺最后一步', legalSteps.slice(0, -1)],
      ['重复首步', [legalSteps[0], ...legalSteps]],
      ['逆序', [...legalSteps].reverse()],
      ['未知步骤', [...legalSteps.slice(0, -1), 'tomato_egg/99/0']],
      ['别道菜的步骤', kitchenSteps('fruit_salad').map((s) => s.id)],
    ];
    for (const [label, ids] of illegalStepCases) {
      const res = await d.post({ ...preparedCook, completedIds: ids }, { commandId: rid('cook_bad_step') });
      expectError(res, 400, 'ITEM_ACTION_BLOCKED', { code: 'WRONG_STEP' }, label);
    }
    expectError(
      await d.post({ ...preparedCook, dishId: 'fruit_salad' }, { commandId: rid('cook_wrong_dish') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_STEP' },
      '错菜',
    );

    // 旧会话 rev / 错 sessionId / 旧 CAS / 缺 revision / 错票据
    expectError(
      await d.post({ ...preparedCook, rev: 3 }, { commandId: rid('cook_stale_sess') }),
      409,
      'KITCHEN_STALE',
      { code: 'KITCHEN_STALE' },
    );
    expectError(
      await d.post({ ...preparedCook, sessionId: 'ks_wrong_session' }, { commandId: rid('cook_wrong_sess') }),
      409,
      'KITCHEN_STALE',
      { code: 'KITCHEN_STALE' },
    );
    expectError(
      await d.post(preparedCook, { commandId: rid('cook_stale_cas'), expectedServerRevision: d.rev() - 1 }),
      409,
      'SAVE_CONFLICT',
    );
    expectError(
      await d.post(preparedCook, { commandId: rid('cook_null_cas'), expectedServerRevision: null }),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post({ ...preparedCook, accessId: 'ticket_bad_01' }, { commandId: rid('cook_bad_ticket') }),
      409,
      'WRONG_PLACE',
      { code: 'WRONG_PLACE', mapId: 'home' },
    );

    // 所有失败零写入
    fresh = await getEconomy(app, cookie, 'c1');
    expect(fresh.serverRevision).toBe(d.rev());
    let phys = physicalOf(fresh);
    expect(phys.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 4,
      phase: 'prepared',
      anchor: 'counter',
    });
    expect(phys.kitchenV1?.counts).toEqual({});
    expect(phys.kitchenV1?.works).toEqual([]);
    expect(phys.completedHomeRecipes).toEqual([]);
    expect(phys.stacks.filter((s) => s.location.kind === 'kitchen_tray')).toHaveLength(2);
    expect(phys.stacks.some((s) => s.itemKind === 'treat')).toBe(false);

    // 修正后同一 prepared 状态合法成菜，且只产出 1 份作品
    const okCookId = rid('cook_ok');
    const okCook = await d.ok(preparedCook, okCookId);
    expect(okCook.detail).toMatchObject({ dishId: 'tomato_egg', firstTime: true, rev: 5, workId: okCookId });
    phys = physicalOf(okCook.projection);
    expect(phys.kitchenV1?.counts).toEqual({ 'home:tomato_egg': 1 });
    expect(phys.kitchenV1?.works).toHaveLength(1);
    expect(phys.completedHomeRecipes).toEqual(['home:tomato_egg']);
    expect(phys.stacks.filter((s) => s.itemKind === 'treat')).toHaveLength(1);
    expect(phys.stacks.some((s) => s.sku === 'tomato')).toBe(false);
    expect(
      phys.stacks.some((s) => s.sku === 'egg' && s.location.kind === 'home_container'),
    ).toBe(false);
    // 领取台那枚蛋仍原样保留（未参与厨房）
    expect(stackOf(phys, 'stk_pickup_egg')).toMatchObject({
      quantity: 1,
      location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_remote' },
    });
  });

  it('面粉不免费：新角色厨房为空且不能凭空取出面粉', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => NOW });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_flour_fresh', PASSWORD);
    const cookie = account.cookie;
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', { sessionId: rid('sess') });
    const proj = await getEconomy(app, cookie, 'c1');
    expect(proj.pantry).toEqual({});
    const phys = physicalOf(proj);
    expect(phys.stacks.some((s) => s.sku === 'flour')).toBe(false);
    expect(phys.kitchenV1).toEqual({ v: 1, session: null, counts: {}, works: [], visit: null });

    const d = makeDriver(app, session);
    await enterAccess(d, 'home');
    expectError(
      await d.post({
        kind: 'kitchen_take',
        accessId: d.accessId(),
        sourceStackId: 'stk_flour_free',
        mode: 'guide',
        recipeKey: 'home:sausage_pancake',
      }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );

    const after = await getEconomy(app, cookie, 'c1');
    expect(after.pantry).toEqual({});
    expect(physicalOf(after).stacks).toEqual(phys.stacks);
    expect(physicalOf(after).kitchenV1).toEqual(phys.kitchenV1);
  });

  it('甜品个人制作的面粉边界：烘焙票据、手持普通面粉按配方精确扣一次，远程冰箱/数量或顶料不符拒绝', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => NOW });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_bakery', PASSWORD);
    const cookie = account.cookie;
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_hand_flour', sku: 'flour', quantity: 2, location: { kind: 'hand', slot: 'right_hand' } },
          { stackId: 'stk_fridge_flour', sku: 'flour', quantity: 2, location: { kind: 'home_container', containerId: 'fridge' } },
        ]);
      },
    });
    const d = makeDriver(app, session);
    const { accessId } = await enterAccess(d, 'bakery');
    const phys0 = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(phys0.hands.right_hand).toEqual({ kind: 'stack', stackId: 'stk_hand_flour' });

    const finishId = rid('bakery_finish');
    const finishCmd: Record<string, unknown> = {
      kind: 'bakery_personal_finish',
      accessId,
      recipeId: 'cake',
      toppings: ['strawberry', 'sprinkle'],
      sourceLines: [{ stackId: 'stk_hand_flour', qty: 2 }],
    };
    const finishExpectedRev = d.rev();
    const finish = await d.ok(finishCmd, finishId);
    expect(finish.detail).toMatchObject({
      recipeId: 'cake',
      toppings: ['strawberry', 'sprinkle'],
      consumed: [{ stackId: 'stk_hand_flour', sku: 'flour', qty: 2 }],
      sourceLines: [{ stackId: 'stk_hand_flour', qty: 2 }],
    });
    expect((finish.detail as Record<string, any>).domainEvent).toMatchObject({
      eventId: `ev:${finishId}:bakery_personal`,
      type: 'RecipeCompleted',
      recipeKey: 'bakery:cake',
      recipeId: 'cake',
      toppings: ['strawberry', 'sprinkle'],
      firstTime: false,
      source: 'bakery_personal',
    });
    let phys = physicalOf(finish.projection);
    expect(phys.hands.right_hand).toBeNull();
    expect(phys.hands.left_hand).toBeNull();
    expect(stackOf(phys, 'stk_hand_flour')).toBeUndefined();
    expect(stackOf(phys, 'stk_fridge_flour')?.quantity).toBe(2);
    expect(phys.kitchenV1?.counts).toEqual({});
    expect(phys.kitchenV1?.works).toEqual([]);
    expect(phys.completedHomeRecipes).toEqual([]);
    expect(phys.stacks.some((s) => s.itemKind === 'treat')).toBe(false);
    // 69 号建角初始 60 币：个人烘焙不扣钱也不发钱，钱包保持 60
    expect(finish.projection.coins).toBe(60);

    // 重复提交同一 commandId：只扣一次，重放原回执；同 ID 异载荷 409
    const replay = await d.post(finishCmd, { commandId: finishId, expectedServerRevision: finishExpectedRev });
    expect(replay.statusCode, replay.body).toBe(200);
    const replayBody = replay.json<EconomyCommandResult>();
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.detail).toMatchObject({
      recipeId: 'cake',
      consumed: [{ stackId: 'stk_hand_flour', sku: 'flour', qty: 2 }],
    });
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(stackOf(phys, 'stk_fridge_flour')?.quantity).toBe(2);
    expect(stackOf(phys, 'stk_hand_flour')).toBeUndefined();
    expectError(await d.post({ ...finishCmd, toppings: ['honey'] }, { commandId: finishId }), 409, 'REQUEST_ID_REUSED');

    // 冰箱面粉不是随身来源、数量不符、未知配方/顶料/非法形状一律拒绝且零写入
    const baseFinish: Record<string, unknown> = {
      kind: 'bakery_personal_finish',
      accessId,
      recipeId: 'cake',
      toppings: [],
      sourceLines: [],
    };
    expectError(
      await d.post(
        { ...baseFinish, sourceLines: [{ stackId: 'stk_fridge_flour', qty: 2 }] },
        { commandId: rid('bf_fridge') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post({ ...baseFinish, sourceLines: [] }, { commandId: rid('bf_empty') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'NOT_ENOUGH_INGREDIENTS' },
    );
    expectError(
      await d.post(
        { ...baseFinish, sourceLines: [{ stackId: 'stk_hand_flour', qty: 2 }] },
        { commandId: rid('bf_consumed') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post({ ...baseFinish, recipeId: 'unknown_cake', sourceLines: [] }, { commandId: rid('bf_unknown_recipe') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post(
        { ...baseFinish, recipeId: 'apple_juice', sourceLines: [{ stackId: 'stk_fridge_flour', qty: 1 }] },
        { commandId: rid('bf_no_flour_recipe') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post(
        { ...baseFinish, recipeId: 'cupcake', toppings: ['not_a_topping'], sourceLines: [] },
        { commandId: rid('bf_bad_topping') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post({ ...baseFinish, recipeId: 'cupcake', toppings: [], sourceLines: [] }, { commandId: rid('bf_cupcake_empty') }),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'NOT_ENOUGH_INGREDIENTS' },
    );
    expectError(
      await d.post(
        { ...baseFinish, recipeId: 'cupcake', sourceLines: [{ stackId: 'stk_fridge_flour', qty: 2 }] },
        { commandId: rid('bf_cupcake_over') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post(
        { ...baseFinish, sourceLines: [{ stackId: 'stk_fridge_flour', qty: 3 }] },
        { commandId: rid('bf_bad_qty') },
      ),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post(
        {
          ...baseFinish,
          sourceLines: [
            { stackId: 'stk_fridge_flour', qty: 1 },
            { stackId: 'stk_fridge_flour', qty: 1 },
          ],
        },
        { commandId: rid('bf_dup_line') },
      ),
      400,
      'VALIDATION_FAILED',
    );
    expectError(
      await d.post(
        { ...baseFinish, toppings: Array.from({ length: 9 }, () => 'honey'), sourceLines: [] },
        { commandId: rid('bf_too_many_toppings') },
      ),
      400,
      'VALIDATION_FAILED',
    );
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(stackOf(phys, 'stk_fridge_flour')?.quantity).toBe(2);
    expect(phys.kitchenV1?.counts).toEqual({});
  });

  it('拒绝远程赠送与来客：已装备包随身赠一份，餐桌赠餐须匹配已入座邀请；冰箱远程、未入座、宠物餐一律拒绝；邀请取消/过期边界', async () => {
    let clockMs = NOW;
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => clockMs });
    const app = ctx.app;
    const account = await registerAccount(app, 'k66_gift', PASSWORD);
    const cookie = account.cookie;
    const session = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: rid('sess'),
      mutate: (p) => {
        p.inventory.physical = physicalSeed('c1', [
          { stackId: 'stk_g_tomato', sku: 'tomato', quantity: 3, location: { kind: 'home_container', containerId: 'fridge' } },
          { stackId: 'stk_g_egg', sku: 'egg', quantity: 3, location: { kind: 'home_container', containerId: 'fridge' } },
          {
            stackId: 'stk_g_dried_fish',
            sku: 'dried_fish',
            quantity: 1,
            location: { kind: 'home_container', containerId: 'pantry_cabinet' },
          },
        ]);
      },
    });
    const d = makeDriver(app, session);
    await d.ok({ kind: 'equip_bag', bagId: STARTER_BACKPACK_ID, slot: 'back' });
    const { accessId } = await enterAccess(d, 'home');

    const cookAndDeliver = async (
      recipeId: string,
      sourceStackIds: string[],
      dest: Record<string, unknown>,
    ) => {
      const tray = await takeTray(d, 'guide', `home:${recipeId}`, sourceStackIds);
      const onHands = await moveTray(d, tray.sessionId, tray.rev, 'hands');
      const onCounter = await moveTray(d, tray.sessionId, Number(onHands.rev), 'counter');
      const cook = await d.ok({
        kind: 'cook_recipe',
        accessId: d.accessId(),
        dishId: recipeId,
        sessionId: tray.sessionId,
        rev: Number(onCounter.rev),
        look: makeLook(),
        completedIds: kitchenSteps(recipeId).map((s) => s.id),
      });
      const cookDetail = cook.detail as Record<string, any>;
      const dishStackId = String(cookDetail.outputId);
      const deliver = await d.ok({
        kind: 'kitchen_deliver',
        accessId: d.accessId(),
        sessionId: tray.sessionId,
        rev: Number(cookDetail.rev),
        outputId: dishStackId,
        dest,
      });
      return { dishStackId, deliver };
    };

    // 轮 1：交付到已装备双肩包 → 普通随身赠送读当前实体，一次只扣一份
    const round1 = await cookAndDeliver(
      'tomato_egg',
      ['stk_g_tomato', 'stk_g_egg'],
      { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    );
    let phys = physicalOf(round1.deliver.projection);
    expect(stackOf(phys, round1.dishStackId)).toMatchObject({
      itemKind: 'treat',
      sku: 'tomato_egg',
      quantity: 1,
      location: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    });
    const bagGiftId = rid('gift_bag');
    const bagGiftCmd: Record<string, unknown> = {
      kind: 'kitchen_gift',
      accessId,
      stackId: round1.dishStackId,
      npcId: 'claire',
    };
    const bagGiftExpectedRev = d.rev();
    const bagGift = await d.ok(bagGiftCmd, bagGiftId);
    expect(bagGift.detail).toMatchObject({
      consumed: 1,
      npcId: 'claire',
      stackId: round1.dishStackId,
      sku: 'tomato_egg',
      visitId: null,
      visit: null,
    });
    expect((bagGift.detail as Record<string, any>).domainEvent).toMatchObject({
      eventId: `ev:${bagGiftId}:gift`,
      type: 'ItemGifted',
      npcId: 'claire',
      stackId: round1.dishStackId,
      sku: 'tomato_egg',
      visitId: null,
    });
    phys = physicalOf(bagGift.projection);
    expect(stackOf(phys, round1.dishStackId)).toBeUndefined();
    expect(phys.kitchenV1?.counts).toEqual({ 'home:tomato_egg': 1 });
    expect(phys.kitchenV1?.works).toHaveLength(1);
    // 重放同一赠送 commandId：不再扣减/不报错
    const bagGiftReplay = await d.post(bagGiftCmd, {
      commandId: bagGiftId,
      expectedServerRevision: bagGiftExpectedRev,
    });
    expect(bagGiftReplay.statusCode, bagGiftReplay.body).toBe(200);
    expect(bagGiftReplay.json<EconomyCommandResult>().replayed).toBe(true);
    expect(physicalOf(await getEconomy(app, cookie, 'c1')).kitchenV1?.counts).toEqual({
      'home:tomato_egg': 1,
    });

    // 轮 2：交付餐桌；无邀请/伪邀请/未入座都不能赠；邀请→入座→凭 visitId 赠餐后同事务标 served
    const round2 = await cookAndDeliver(
      'tomato_egg',
      ['stk_g_tomato', 'stk_g_egg'],
      { kind: 'home_container', containerId: 'dining_table' },
    );
    phys = physicalOf(round2.deliver.projection);
    expect(stackOf(phys, round2.dishStackId)).toMatchObject({
      location: { kind: 'home_container', containerId: 'dining_table' },
      quantity: 1,
    });
    expectError(
      await d.post(
        { kind: 'kitchen_gift', accessId, stackId: round2.dishStackId, npcId: 'claire' },
        { commandId: rid('gift_remote_table') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    expectError(
      await d.post(
        { kind: 'kitchen_gift', accessId, stackId: round2.dishStackId, npcId: 'claire', visitId: 'visit_fake_01' },
        { commandId: rid('gift_fake_visit') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    const invite2 = await d.ok({ kind: 'kitchen_visit', accessId, op: 'invite', npcId: 'claire' });
    const invite2Detail = invite2.detail as Record<string, any>;
    const visitB = String(invite2Detail.visitId);
    expect(invite2Detail).toMatchObject({
      npcId: 'claire',
      status: 'invited',
      expiresAt: clockMs + 10 * 60_000,
    });
    expect(invite2Detail.visit).toMatchObject({
      id: visitB,
      npcId: 'claire',
      status: 'invited',
      expiresAt: clockMs + 10 * 60_000,
    });
    // 同一角色同时只保留一位来客
    expectError(
      await d.post(
        { kind: 'kitchen_visit', accessId, op: 'invite', npcId: 'ethan' },
        { commandId: rid('invite_busy') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    // 还没入座不能凭邀请赠餐桌菜
    expectError(
      await d.post(
        { kind: 'kitchen_gift', accessId, stackId: round2.dishStackId, npcId: 'claire', visitId: visitB },
        { commandId: rid('gift_not_seated') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    // 错角色入座拒绝
    expectError(
      await d.post(
        { kind: 'kitchen_visit', accessId, op: 'arrive', npcId: 'ethan', visitId: visitB },
        { commandId: rid('arrive_wrong_npc') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    const arrive2 = await d.ok({ kind: 'kitchen_visit', accessId, op: 'arrive', npcId: 'claire', visitId: visitB });
    expect(arrive2.detail).toMatchObject({ visitId: visitB, npcId: 'claire', status: 'seated' });
    const tableGiftId = rid('gift_table');
    const tableGiftCmd: Record<string, unknown> = {
      kind: 'kitchen_gift',
      accessId,
      stackId: round2.dishStackId,
      npcId: 'claire',
      visitId: visitB,
    };
    const tableGiftExpectedRev = d.rev();
    const tableGift = await d.ok(tableGiftCmd, tableGiftId);
    expect(tableGift.detail).toMatchObject({
      consumed: 1,
      npcId: 'claire',
      stackId: round2.dishStackId,
      sku: 'tomato_egg',
      visitId: visitB,
    });
    expect((tableGift.detail as Record<string, any>).visit).toMatchObject({
      id: visitB,
      npcId: 'claire',
      status: 'served',
    });
    phys = physicalOf(tableGift.projection);
    expect(phys.kitchenV1?.visit).toMatchObject({ id: visitB, npcId: 'claire', status: 'served' });
    expect(phys.kitchenV1?.counts).toEqual({ 'home:tomato_egg': 2 });
    expect(phys.kitchenV1?.works).toHaveLength(2);
    expect(stackOf(phys, round2.dishStackId)).toBeUndefined();
    expect(tableGift.projection.treats).toEqual({});
    // 重放同一赠送命令不回滚状态
    const tableGiftReplay = await d.post(tableGiftCmd, {
      commandId: tableGiftId,
      expectedServerRevision: tableGiftExpectedRev,
    });
    expect(tableGiftReplay.statusCode, tableGiftReplay.body).toBe(200);
    expect(tableGiftReplay.json<EconomyCommandResult>().replayed).toBe(true);
    expect(physicalOf(await getEconomy(app, cookie, 'c1')).kitchenV1?.visit).toMatchObject({
      id: visitB,
      status: 'served',
    });
    const leave2 = await d.ok({ kind: 'kitchen_visit', accessId, op: 'leave', npcId: 'claire', visitId: visitB });
    expect(leave2.detail).toMatchObject({ visitId: visitB, npcId: 'claire', status: 'left', visit: null });
    expect(physicalOf(await getEconomy(app, cookie, 'c1')).kitchenV1?.visit).toBeNull();

    // 轮 3：交付冰箱 → 无邀请不能手交；有入座邀请也不允许用冰箱里的菜远程赠餐
    const round3 = await cookAndDeliver(
      'tomato_egg',
      ['stk_g_tomato', 'stk_g_egg'],
      { kind: 'home_container', containerId: 'fridge' },
    );
    phys = physicalOf(round3.deliver.projection);
    expect(stackOf(phys, round3.dishStackId)).toMatchObject({
      location: { kind: 'home_container', containerId: 'fridge' },
      quantity: 1,
    });
    expectError(
      await d.post(
        { kind: 'kitchen_gift', accessId, stackId: round3.dishStackId, npcId: 'claire' },
        { commandId: rid('gift_remote_fridge') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    const invite3 = await d.ok({ kind: 'kitchen_visit', accessId, op: 'invite', npcId: 'claire' });
    const visitC = String((invite3.detail as Record<string, any>).visitId);
    await d.ok({ kind: 'kitchen_visit', accessId, op: 'arrive', npcId: 'claire', visitId: visitC });
    expectError(
      await d.post(
        { kind: 'kitchen_gift', accessId, stackId: round3.dishStackId, npcId: 'claire', visitId: visitC },
        { commandId: rid('gift_fridge_visit') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(stackOf(phys, round3.dishStackId)).toMatchObject({
      quantity: 1,
      location: { kind: 'home_container', containerId: 'fridge' },
    });
    expect(phys.kitchenV1?.visit).toMatchObject({ id: visitC, status: 'seated' });
    const leave3 = await d.ok({ kind: 'kitchen_visit', accessId, op: 'leave', npcId: 'claire', visitId: visitC });
    expect(leave3.detail).toMatchObject({ status: 'left', visit: null });

    // 宠物餐不能赠给人：即使端上桌也拒绝
    const petRound = await cookAndDeliver(
      'pet_fish_feast',
      ['stk_g_dried_fish'],
      { kind: 'home_container', containerId: 'dining_table' },
    );
    expectError(
      await d.post(
        { kind: 'kitchen_gift', accessId, stackId: petRound.dishStackId, npcId: 'claire' },
        { commandId: rid('gift_pet_dish') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_SOURCE' },
    );
    phys = physicalOf(await getEconomy(app, cookie, 'c1'));
    expect(stackOf(phys, petRound.dishStackId)).toMatchObject({
      itemKind: 'treat',
      sku: 'pet_fish_feast',
      quantity: 1,
      location: { kind: 'home_container', containerId: 'dining_table' },
    });
    expect(phys.kitchenV1?.counts).toMatchObject({
      'home:tomato_egg': 3,
      'home:pet_fish_feast': 1,
    });

    // 邀请取消与 10 分钟过期
    const inviteD = await d.ok({ kind: 'kitchen_visit', accessId, op: 'invite', npcId: 'claire' });
    const visitD = String((inviteD.detail as Record<string, any>).visitId);
    const cancelD = await d.ok({ kind: 'kitchen_visit', accessId, op: 'cancel', npcId: 'claire', visitId: visitD });
    expect(cancelD.detail).toMatchObject({ visitId: visitD, npcId: 'claire', status: 'cancelled', visit: null });
    expect(physicalOf(await getEconomy(app, cookie, 'c1')).kitchenV1?.visit).toBeNull();
    const inviteE = await d.ok({ kind: 'kitchen_visit', accessId, op: 'invite', npcId: 'claire' });
    const visitE = String((inviteE.detail as Record<string, any>).visitId);
    clockMs += 10 * 60_000 + 1;
    expectError(
      await d.post(
        { kind: 'kitchen_visit', accessId, op: 'arrive', npcId: 'claire', visitId: visitE },
        { commandId: rid('arrive_expired') },
      ),
      400,
      'ITEM_ACTION_BLOCKED',
      { code: 'WRONG_PLACE' },
    );
    const inviteF = await d.ok({ kind: 'kitchen_visit', accessId, op: 'invite', npcId: 'claire' });
    const visitF = String((inviteF.detail as Record<string, any>).visitId);
    expect(visitF).not.toBe(visitE);
    expect(inviteF.detail).toMatchObject({ expiresAt: clockMs + 10 * 60_000 });
    const cancelF = await d.ok({ kind: 'kitchen_visit', accessId, op: 'cancel', npcId: 'claire', visitId: visitF });
    expect(cancelF.detail).toMatchObject({ status: 'cancelled', visit: null });
  });
});
