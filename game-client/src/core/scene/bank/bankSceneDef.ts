/**
 * 星光银行（Starlight Bank）纯领域定义与取号排队状态机（src/core/ 零 DOM 依赖）。
 *
 * 严格遵循 Doc 37 §6 / §9 / §10 + 用户批准补充项 #1 / #5：
 * - 线性 5 分区室内世界（2600×820）：entrance(入口区) → ticket(取号区) → waiting(等候区) → counters(柜台区) → exit(出口区)；
 * - 全部 NPC 均为真实人类（保安大叔、1/2 号柜台人类柜员、1–2 名随机人类顾客），绝无拟人说话动物；
 * - 补充项 #5 取号前置存单检查：点「Withdraw / 取款」时立即校验随身钱包是否带有有效存单；
 *   若存单都在家里存钱罐，立刻温柔提示回家拿（同时仍允许直接查账与领取整数利息），避免白排队；
 * - 真实但轻量的排队叫号体验：取号后前面仅有 1 位顾客（~2.2s 短等候），过号可一键重叫，离场自动释放号票。
 */
import type { DenomId } from '../../economy/currency';
import type { FacingDir } from '../../types';
import { build2DNavGrid, type NavGrid, type NavRect2D, type Vec2 } from '../../home/roomNav';
import type { SceneZoneDef } from '../contracts';
import type { DirectedGateDef } from '../mapRegistry';
import type { EntityAuditInstance, EntityBuildManifest } from '../entityAudit';
import { registryFromManifest } from '../entityAudit';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { ColliderPart, GeometryDef, GeometryShape, LocalAnchor, LocalAnchorKind } from '../navigation/entityGeometry';
import { PLAYER_FOOTPRINT } from '../movement/actorFootprints';
import type { ActorFootprint } from '../navigation/collision';
import { buildEntityNavGrid, type EntityNavGrid } from '../navigation/entityNav';
import { BANK_BENCH_SEATS, BANK_NPC_ANCHORS } from '../navigation/worldAnchors';

export const BANK_WORLD_W = 1620;
export const BANK_WORLD_H = 360;
export const BANK_FLOOR_MIN_X = 64;
export const BANK_FLOOR_MAX_X = 1556;
/** 地面可走的上沿：柜员后台通道在等候长椅与柜台之后（墙面与地面分界线 y=186） */
export const BANK_FLOOR_MIN_Y = 196;
/** 柜员后台通道与营业大厅之间的分界线（仅职员可越过，玩家与宠物止步） */
export const BANK_STAFF_CORRIDOR_LINE = 224;
export const BANK_FLOOR_MAX_Y = 342;

/**
 * 银行有向门禁（玩家、宠物、NPC 共用同一份）：职员的后台通道，柜员在柜台后面走动，
 * 玩家、宠物与普通来客止步于营业大厅。NPC 规划路线时也按这一份判定（43 号 R04）。
 */
export const BANK_DIRECTED_GATES: readonly DirectedGateDef[] = [
  {
    id: 'bank_staff_corridor',
    mapId: 'bank',
    kind: 'staff_only',
    axis: 'y',
    linePos: BANK_STAFF_CORRIDOR_LINE,
    spanMin: 240,
    spanMax: 1520,
    allowedDir: 0,
    inside: -1,
    messageEn: 'Only bank staff may go behind the counters.',
    messageZh: '柜台后面只有银行职员可以进哦！',
  },
];

export type BankZoneId = 'entrance' | 'ticket' | 'waiting' | 'counters' | 'exit';

export const BANK_ZONES: readonly SceneZoneDef[] = [
  {
    id: 'entrance',
    en: 'Entrance',
    zh: '入口区',
    icon: '🚪',
    minX: 0,
    maxX: 310,
    centerX: 155,
    speechId: 'bank-hall-bk-zone-entrance',
  },
  {
    id: 'ticket',
    en: 'Ticket Machine',
    zh: '取号区',
    icon: '🎫',
    minX: 310,
    maxX: 620,
    centerX: 465,
    speechId: 'bank-hall-bk-zone-ticket',
  },
  {
    id: 'waiting',
    en: 'Waiting Area',
    zh: '等候区',
    icon: '🪑',
    minX: 620,
    maxX: 980,
    centerX: 800,
    speechId: 'bank-hall-bk-zone-waiting',
  },
  {
    id: 'counters',
    en: 'Counters',
    zh: '柜台区',
    icon: '🏦',
    minX: 980,
    maxX: 1360,
    centerX: 1170,
    speechId: 'bank-hall-bk-zone-counters',
  },
  {
    id: 'exit',
    en: 'Exit',
    zh: '出口区',
    icon: '🚪',
    minX: 1360,
    maxX: 1620,
    centerX: 1490,
    speechId: 'bank-hall-bk-zone-exit',
  },
];

export interface BankAnchor {
  readonly id: string;
  readonly zone: BankZoneId;
  readonly x: number;
  readonly y: number;
  readonly approachX: number;
  readonly approachY: number;
  readonly en: string;
  readonly zh: string;
}

export const BANK_ANCHORS = {
  entranceDoor: { id: 'entrance_door', zone: 'entrance', x: 112, y: 186, approachX: 180, approachY: 274, en: 'Entrance', zh: '入口大门' },
  guard: { id: 'bank_guard', zone: 'entrance', x: 244, y: 238, approachX: 244, approachY: 276, en: 'Security Guard', zh: '保安大叔' },
  ticketKiosk: { id: 'ticket_kiosk', zone: 'ticket', x: 478, y: 236, approachX: 478, approachY: 280, en: 'Ticket Machine', zh: '取号机' },
  bench1: { id: 'bench_1', zone: 'waiting', x: 695, y: 248, approachX: 695, approachY: 292, en: 'Waiting Bench', zh: '等候长椅 1' },
  bench2: { id: 'bench_2', zone: 'waiting', x: 805, y: 248, approachX: 805, approachY: 292, en: 'Waiting Bench', zh: '等候长椅 2' },
  bench3: { id: 'bench_3', zone: 'waiting', x: 915, y: 248, approachX: 915, approachY: 292, en: 'Waiting Bench', zh: '等候长椅 3' },
  callScreen: { id: 'call_screen', zone: 'waiting', x: 805, y: 112, approachX: 805, approachY: 288, en: 'Call Screen', zh: '叫号大屏' },
  counter1: { id: 'counter_1', zone: 'counters', x: 1090, y: 228, approachX: 1090, approachY: 272, en: 'Counter 1', zh: '1 号柜台' },
  counter2: { id: 'counter_2', zone: 'counters', x: 1255, y: 228, approachX: 1255, approachY: 272, en: 'Counter 2', zh: '2 号柜台' },
  exitDoor: { id: 'exit_door', zone: 'exit', x: 1516, y: 186, approachX: 1510, approachY: 274, en: 'Exit to Town', zh: '返回小镇出口' },
} as const satisfies Record<string, BankAnchor>;

/** 星光银行室内静态障碍矩形（取号机、等候长椅、柜台） */
export const BANK_SOLID_RECTS = [
  { id: 'ticket_kiosk', x: 450, y: 226, width: 56, height: 20 },
  { id: 'waiting_benches', x: 646, y: 236, width: 318, height: 12 },
  { id: 'bank_counters', x: 1018, y: 232, width: 314, height: 6 },
] as const;

/** 银行布局粗格（18 单位）：只当地板外框和细格的 bounds；主角 / 宠物寻路用的是 buildBankEntityNav 按注册表派生的细格 */
let coarseGridCache: NavGrid | null = null;

/** 构建星光银行室内布局粗格（复用 core/roomNav.ts build2DNavGrid，与小屋 360 高度同尺度）；进程内只建一次 */
export function buildBankNavGrid(): NavGrid {
  if (coarseGridCache) return coarseGridCache;
  const cellSize = 18;
  const cols = Math.ceil((BANK_FLOOR_MAX_X - BANK_FLOOR_MIN_X) / cellSize);
  const rows = Math.ceil((BANK_FLOOR_MAX_Y - BANK_FLOOR_MIN_Y) / cellSize);
  coarseGridCache = build2DNavGrid({
    originX: BANK_FLOOR_MIN_X,
    originY: BANK_FLOOR_MIN_Y,
    cols,
    rows,
    cellSize,
    defaultWalkable: true,
    // 柜员后台通道：取号机、等候长椅、柜台只阻挡各自的本体，椅背 / 台后留给职员通行
    blockedRects: [...BANK_SOLID_RECTS],
  });
  return coarseGridCache;
}

// ───────────────────── 57 号 M3：银行实体几何注册表 ─────────────────────

/** 银行在实体几何注册表里的地图 id */
export const BANK_MAP_ID = 'bank';

/**
 * 57 号 M2-1：银行主角 / 跟随宠物寻路用的导航细格——从实体注册表派生（取号机 / 长椅 / 柜台的精确占地，按身位膨胀），
 * 地板外框抄布局粗格。布局粗格 18 → 细格 10（resolveNavCellSize('indoor')）。按注册表身份 + 几何版本缓存：
 * 场景在 onCommit 里发现 geometryRevision 变了再调一次，没变就还是同一份。
 */
export function buildBankEntityNav(registry: EntityGeometryRegistry, footprint: ActorFootprint = PLAYER_FOOTPRINT): EntityNavGrid {
  return buildEntityNavGrid({ registry, mapId: BANK_MAP_ID, bounds: buildBankNavGrid(), footprint });
}

/** 银行设施阻挡的全部碰撞层（和导航网格一样：玩家、NPC、宠物都不能穿过） */
const BANK_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

/** 从 from 看向 to 的四向朝向（取分量大的那个轴）：站位面朝设施、座席面朝站位，都由几何推出，不另写数据 */
function facingToward(from: Vec2, to: Vec2): FacingDir {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up';
}

/** 世界矩形 → 以 origin 为原点的局部矩形 */
function rectLocal(r: { x: number; y: number; width: number; height: number }, origin: Vec2): GeometryShape {
  return { kind: 'rect', cx: r.x + r.width / 2 - origin.x, cy: r.y + r.height / 2 - origin.y, w: r.width, h: r.height };
}

function solidPart(id: string, shape: GeometryShape, group: string): ColliderPart {
  return { id, mode: 'solid', shape, group, blocks: BANK_BLOCKS };
}

/** 世界点 → 以 origin 为原点的局部锚点 */
function anchorLocal(id: string, kind: LocalAnchorKind, world: Vec2, origin: Vec2, facing?: FacingDir): LocalAnchor {
  return { id, kind, point: { x: world.x - origin.x, y: world.y - origin.y }, ...(facing ? { facing } : {}) };
}

function bankDef(defId: string, assetId: string, colliders: readonly ColliderPart[], anchors: readonly LocalAnchor[], nonSolidReason?: string): GeometryDef {
  return {
    defId,
    assetId,
    origin: 'ground-anchor',
    colliders,
    placement: colliders.filter((c) => c.mode === 'solid' && c.shape).map((c) => c.shape as GeometryShape),
    anchors,
    depthOffset: 0,
    ...(nonSolidReason ? { nonSolidReason } : {}),
  };
}

function bankInstance(instanceId: string, defId: string, at: Vec2, source: string, note?: string): EntityAuditInstance {
  return {
    instanceId,
    defId,
    mapId: BANK_MAP_ID,
    transform: { x: at.x, y: at.y, rotation: 0, scaleX: 1, scaleY: 1 },
    source,
    ...(note ? { note } : {}),
  };
}

/** 三张等候长椅在 BANK_ANCHORS 里的锚点，按 1 / 2 / 3 号的顺序 */
const BANK_BENCHES = [BANK_ANCHORS.bench1, BANK_ANCHORS.bench2, BANK_ANCHORS.bench3].map(anchor => ({
  anchor, benchId: `b_${anchor.id}`, instanceId: `bank:${anchor.id}`,
}));

/** 日程座位和实体接近点共用同一份长椅登记。 */
export function bankBenchInstanceOf({ benchId }: { readonly benchId: string }): string | undefined {
  return BANK_BENCHES.find(bench => bench.benchId === benchId)?.instanceId;
}
/** 两个柜台在 BANK_ANCHORS 里的锚点，按 1 / 2 号的顺序 */
const BANK_COUNTER_ANCHORS = [BANK_ANCHORS.counter1, BANK_ANCHORS.counter2] as const;
/** 柜员在柜台后面的工位（worldAnchors 的 BANK_NPC_ANCHORS，按 1 / 2 号柜台） */
const BANK_TELLER_WORK = [BANK_NPC_ANCHORS.b_teller_work_1, BANK_NPC_ANCHORS.b_teller_work_2] as const;

/**
 * 三张等候长椅的占地：BANK_SOLID_RECTS 里那一条 318 宽的 waiting_benches 沿 x 三等分，每张椅子一条，
 * 三条的并集和旧矩形一模一样——导航网格（buildBankNavGrid）继续用旧矩形，所以哪里能走不变；
 * 实体几何里它们是三个独立实例，各有自己的两个座位（worldAnchors 的 BANK_BENCH_SEATS）和一个接近点。
 */
export function bankBenchSolidRects(): readonly NavRect2D[] {
  const benches = BANK_SOLID_RECTS[1];
  const width = benches.width / BANK_BENCHES.length;
  return BANK_BENCHES.map(({ anchor }, i) => ({ id: anchor.id, x: benches.x + i * width, y: benches.y, width, height: benches.height }));
}

/**
 * 两个柜台的占地：bank_counters 那一条 314 宽的矩形在两个柜台锚点的 x 中点处一分为二，并集和旧矩形完全一样。
 */
export function bankCounterSolidRects(): readonly NavRect2D[] {
  const counters = BANK_SOLID_RECTS[2];
  const split = Math.floor((BANK_COUNTER_ANCHORS[0].x + BANK_COUNTER_ANCHORS[1].x) / 2);
  return [
    { id: 'counter_1', x: counters.x, y: counters.y, width: split - counters.x, height: counters.height },
    { id: 'counter_2', x: split, y: counters.y, width: counters.x + counters.width - split, height: counters.height },
  ];
}

/**
 * 银行的实体装配清单：取号机、三张等候长椅、两个柜台（solid，占地取自 BANK_SOLID_RECTS，并集不变），
 * 入口 / 出口大门（门洞，在墙面带里，不阻挡）和悬空叫号屏（墙挂，不阻挡）。
 * 站位全部取自现有锚点表：玩家接近点是 BANK_ANCHORS 的 approachX / approachY，座位是 worldAnchors 的 BANK_BENCH_SEATS，
 * 柜员站位是 BANK_NPC_ANCHORS 的 b_teller_work_*。这里不发明任何坐标。
 * 清单是静态数据的派生，进程内只算一次；每次挂载整批登记进 SceneRuntime.geometry（scenes/bank.ts），卸载随运行时清空。
 */
let manifestCache: EntityBuildManifest | null = null;

export function bankEntityBuild(): EntityBuildManifest {
  if (!manifestCache) manifestCache = buildBankManifest();
  return manifestCache;
}

function buildBankManifest(): EntityBuildManifest {
  const defs: GeometryDef[] = [];
  const instances: EntityAuditInstance[] = [];
  const [kioskRect] = BANK_SOLID_RECTS;

  // 取号机：实例原点 = BANK_ANCHORS.ticketKiosk（也是占地矩形的中心）
  const kiosk = BANK_ANCHORS.ticketKiosk;
  const kioskApproach = { x: kiosk.approachX, y: kiosk.approachY };
  defs.push(bankDef('bank_ticket_kiosk', 'bank.fixture.ticket_kiosk', [solidPart('body', rectLocal(kioskRect, kiosk), 'fixture')], [
    anchorLocal('approach', 'approach', kioskApproach, kiosk, facingToward(kioskApproach, kiosk)),
  ]));
  instances.push(bankInstance('bank:ticket_kiosk', 'bank_ticket_kiosk', kiosk, 'BANK_SOLID_RECTS.ticket_kiosk + BANK_ANCHORS.ticketKiosk'));

  // 三张等候长椅：实例原点 = BANK_ANCHORS.benchN（渲染 translate 的那一点）
  bankBenchSolidRects().forEach((rect, i) => {
    const { anchor: b, benchId, instanceId } = BANK_BENCHES[i];
    const approach = { x: b.approachX, y: b.approachY };
    const seats = [1, 2].map((k) => BANK_BENCH_SEATS[`${benchId}_seat_${k}`].seat);
    defs.push(
      bankDef(
        `bank_waiting_bench_${i + 1}`,
        'bank.fixture.waiting_bench',
        [solidPart('body', rectLocal(rect, b), 'fixture')],
        [
          anchorLocal('approach', 'approach', approach, b, facingToward(approach, b)),
          ...seats.map((s, k) => anchorLocal(`seat_${k + 1}`, 'seat', s, b, s.facing)),
        ],
      ),
    );
    instances.push(bankInstance(instanceId, `bank_waiting_bench_${i + 1}`, b, 'BANK_SOLID_RECTS.waiting_benches（三等分）+ BANK_ANCHORS.benchN + BANK_BENCH_SEATS'));
  });

  // 两个柜台：实例原点 = BANK_ANCHORS.counterN；顾客站台前，柜员站台后的后台通道里
  bankCounterSolidRects().forEach((rect, i) => {
    const c = BANK_COUNTER_ANCHORS[i];
    const approach = { x: c.approachX, y: c.approachY };
    const staff = BANK_TELLER_WORK[i];
    defs.push(
      bankDef(
        `bank_teller_counter_${i + 1}`,
        'bank.fixture.teller_counter',
        [solidPart('body', rectLocal(rect, c), 'fixture')],
        [
          anchorLocal('approach', 'approach', approach, c, facingToward(approach, c)),
          anchorLocal('staff', 'approach', staff, c, staff.facing),
        ],
      ),
    );
    instances.push(bankInstance(`bank:counter_${i + 1}`, `bank_teller_counter_${i + 1}`, c, 'BANK_SOLID_RECTS.bank_counters（二等分）+ BANK_ANCHORS.counterN + BANK_NPC_ANCHORS.b_teller_work_N'));
  });

  // 入口 / 出口大门：门洞在墙面带里（y = 186，地面从 196 起），进出由成对门户处理，不设地面阻挡
  for (const door of [BANK_ANCHORS.entranceDoor, BANK_ANCHORS.exitDoor]) {
    const approach = { x: door.approachX, y: door.approachY };
    defs.push(
      bankDef(
        `bank_door_${door.id}`,
        'bank.fixture.door',
        [{ id: 'opening', mode: 'none', group: 'door', blocks: [] }],
        [
          anchorLocal('portal', 'portal', door, door),
          anchorLocal('approach', 'approach', approach, door, facingToward(approach, door)),
        ],
        'door-opening: 门洞在墙面带里（y=186，地面从 196 起），进出由成对门户（mapRegistry）处理，不设地面阻挡',
      ),
    );
    instances.push(bankInstance(`bank:${door.id}`, `bank_door_${door.id}`, door, 'BANK_ANCHORS.entranceDoor / exitDoor', 'door-opening: 通行由成对门户控制，无几何阻挡'));
  }

  // 悬空叫号屏：挂在墙上（y = 112），只有一个门下的观看站位
  const screen = BANK_ANCHORS.callScreen;
  const screenApproach = { x: screen.approachX, y: screen.approachY };
  defs.push(
    bankDef(
      'bank_call_screen',
      'bank.fixture.led_display',
      [{ id: 'panel', mode: 'none', group: 'wall-mounted', blocks: [] }],
      [anchorLocal('approach', 'approach', screenApproach, screen, facingToward(screenApproach, screen))],
      'wall-mounted: 悬空 LED 叫号屏挂在墙面（y=112），不在行走面上',
    ),
  );
  instances.push(bankInstance('bank:call_screen', 'bank_call_screen', screen, 'BANK_ANCHORS.callScreen', 'wall-mounted: 墙挂设备，不阻挡'));

  return { defs, instances };
}

/** 银行的实体几何注册表：scenes/bank.ts 的碰撞上下文用这一份，不再在场景闭包里手写矩形 */
export function buildBankEntityRegistry(): EntityGeometryRegistry {
  return registryFromManifest(bankEntityBuild());
}

// ───────────────────── 排队取号与补充项 #5 前置检查 ─────────────────────

export type BankServiceType = 'exchange' | 'deposit' | 'withdraw' | 'inquiry';

export interface BankServiceMeta {
  readonly id: BankServiceType;
  readonly prefix: 'A' | 'B';
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
}

export const BANK_SERVICES: readonly BankServiceMeta[] = [
  { id: 'exchange', prefix: 'A', en: 'Exchange Money', zh: '换零钱 / 合整钱', icon: '💱' },
  { id: 'deposit', prefix: 'B', en: 'Save Money', zh: '存钱生息', icon: '🏦' },
  { id: 'withdraw', prefix: 'B', en: 'Withdraw Deposit', zh: '凭存单取款', icon: '🧾' },
  { id: 'inquiry', prefix: 'A', en: 'Balance & Interest', zh: '查账与领息', icon: '✨' },
];

export type WithdrawPrecheckResult =
  | { readonly status: 'ok'; readonly walletReceiptCount: number }
  | {
      readonly status: 'receipts_at_home' | 'no_receipts';
      readonly messageEn: string;
      readonly messageZh: string;
      readonly canCheckBalanceOrInterest: true;
    };

/**
 * 补充项 #5：银行取号机选「取款」前立即校验随身钱包是否带有有效银行存单。
 * 若存单全部放在家里存钱罐，立刻温柔提醒回家拿，同时仍允许直接取号查账/领利息，不白排队！
 */
export function precheckBankWithdraw(
  walletReceipts: readonly string[],
  piggyReceipts: readonly string[],
): WithdrawPrecheckResult {
  if (walletReceipts.length > 0) {
    return { status: 'ok', walletReceiptCount: walletReceipts.length };
  }
  if (piggyReceipts.length > 0) {
    return {
      status: 'receipts_at_home',
      messageEn: 'Your savings receipts are in your piggy bank at home! Walk home to bring them, or check your balance and claim interest.',
      messageZh: '你的银行存单留在家里存钱罐里哦！回家把存单装进随身钱包再来取款吧，也可以先查账和领零散利息。',
      canCheckBalanceOrInterest: true,
    };
  }
  return {
    status: 'no_receipts',
    messageEn: 'You have no savings receipts yet. Try making a savings deposit first!',
    messageZh: '你还没有银行储蓄存单哦，可以先办一笔「存钱生息」拿到存单！',
    canCheckBalanceOrInterest: true,
  };
}

export type BankTicketStatus = 'idle' | 'waiting' | 'called' | 'serving' | 'missed';

export interface BankQueueState {
  readonly status: BankTicketStatus;
  readonly ticketNumber: number;
  readonly ticketCode: string;
  readonly service: BankServiceType | null;
  readonly counterNo: 1 | 2;
  readonly aheadCount: number;
  readonly nowServingCode: string;
  readonly issuedAtMs: number;
}

export function initialBankQueueState(): BankQueueState {
  return {
    status: 'idle',
    ticketNumber: 0,
    ticketCode: '',
    service: null,
    counterNo: 1,
    aheadCount: 0,
    nowServingCode: 'A01',
    issuedAtMs: 0,
  };
}

export function issueBankTicket(
  prev: BankQueueState,
  service: BankServiceType,
  nowMs: number,
  counterNo?: 1 | 2,
): BankQueueState {
  const nextNum = Math.max(2, prev.ticketNumber + 1);
  const meta = BANK_SERVICES.find((s) => s.id === service) ?? BANK_SERVICES[0];
  const code = `${meta.prefix}${String(nextNum).padStart(2, '0')}`;
  const prevCode = `${meta.prefix}${String(nextNum - 1).padStart(2, '0')}`;
  const chosenCounter: 1 | 2 = counterNo ?? (service === 'deposit' || service === 'withdraw' ? 2 : 1);
  return {
    status: 'waiting',
    ticketNumber: nextNum,
    ticketCode: code,
    service,
    counterNo: chosenCounter,
    aheadCount: 1,
    nowServingCode: prevCode,
    issuedAtMs: nowMs,
  };
}

export function advanceBankQueueToCall(state: BankQueueState): BankQueueState {
  if (state.status !== 'waiting' && state.status !== 'missed') return state;
  return {
    ...state,
    status: 'called',
    aheadCount: 0,
    nowServingCode: state.ticketCode,
  };
}

export function markBankTicketServing(state: BankQueueState): BankQueueState {
  if (state.status !== 'called') return state;
  return { ...state, status: 'serving' };
}

export function markBankTicketMissed(state: BankQueueState): BankQueueState {
  if (state.status !== 'called') return state;
  return { ...state, status: 'missed' };
}

export function recallMissedBankTicket(state: BankQueueState): BankQueueState {
  if (state.status !== 'missed') return state;
  return {
    ...state,
    status: 'called',
    aheadCount: 0,
    nowServingCode: state.ticketCode,
  };
}

export function releaseBankTicket(prev: BankQueueState): BankQueueState {
  return {
    ...initialBankQueueState(),
    ticketNumber: prev.ticketNumber,
    nowServingCode: prev.nowServingCode || 'A01',
  };
}

// ───────────────────── 儿童高频等额兑换快捷配方 ─────────────────────

export interface BankExchangePreset {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly give: Partial<Record<DenomId, number>>;
  readonly receive: Partial<Record<DenomId, number>>;
}

export const BANK_EXCHANGE_PRESETS: readonly BankExchangePreset[] = [
  {
    id: 'c1x5_to_b5',
    en: '5 × 1-Coin → 5-Banknote',
    zh: '5 枚 1 币换 1 张 5 元纸币',
    give: { coin_1: 5 },
    receive: { bill_5: 1 },
  },
  {
    id: 'c1x5_to_c5',
    en: '5 × 1-Coin → 5-Coin',
    zh: '5 枚 1 币换 1 枚 5 元硬币',
    give: { coin_1: 5 },
    receive: { coin_5: 1 },
  },
  {
    id: 'c5_to_b5',
    en: '5-Coin → 5-Banknote',
    zh: '5 元硬币换 5 元纸币',
    give: { coin_5: 1 },
    receive: { bill_5: 1 },
  },
  {
    id: 'b5_to_c5',
    en: '5-Banknote → 5-Coin',
    zh: '5 元纸币换 5 元硬币',
    give: { bill_5: 1 },
    receive: { coin_5: 1 },
  },
  {
    id: 'c5x2_to_b10',
    en: '2 × 5-Coin → 10-Banknote',
    zh: '2 枚 5 币换 1 张 10 元纸币',
    give: { coin_5: 2 },
    receive: { bill_10: 1 },
  },
  {
    id: 'b5x2_to_b10',
    en: '2 × 5-Banknote → 10-Banknote',
    zh: '2 张 5 元纸币换 10 元纸币',
    give: { bill_5: 2 },
    receive: { bill_10: 1 },
  },
  {
    id: 'b10_to_b5x2',
    en: '10-Banknote → 2 × 5-Banknote',
    zh: '10 元纸币换 2 张 5 元纸币',
    give: { bill_10: 1 },
    receive: { bill_5: 2 },
  },
  {
    id: 'b10_to_c5x2',
    en: '10-Banknote → 2 × 5-Coin',
    zh: '10 元纸币换 2 枚 5 元硬币',
    give: { bill_10: 1 },
    receive: { coin_5: 2 },
  },
  {
    id: 'b10x2_to_b20',
    en: '2 × 10-Banknote → 20-Banknote',
    zh: '2 张 10 元纸币换 20 元纸币',
    give: { bill_10: 2 },
    receive: { bill_20: 1 },
  },
  {
    id: 'b20_to_b10x2',
    en: '20-Banknote → 2 × 10-Banknote',
    zh: '20 元纸币换 2 张 10 元纸币',
    give: { bill_20: 1 },
    receive: { bill_10: 2 },
  },
  {
    id: 'b50_to_20_20_10',
    en: '50-Banknote → 20 + 20 + 10',
    zh: '50 元纸币换 20+20+10 纸币',
    give: { bill_50: 1 },
    receive: { bill_20: 2, bill_10: 1 },
  },
  {
    id: 'b5_to_c2c2c1',
    en: '5-Banknote → 2 + 2 + 1 Coins',
    zh: '5 元纸币拆 2+2+1 硬币',
    give: { bill_5: 1 },
    receive: { coin_2: 2, coin_1: 1 },
  },
];
