import type { ClockObservation } from './gm/gmClock.ts';

/**
 * 账号与存档接口（/api/v1）的线上协议：请求、响应和错误码。
 * 游戏端（game/src/auth、game/src/storage/remote.ts）和服务端（server/src）共用这一份类型。
 * 这里只有类型和常量，没有逻辑。
 */
import type { ActiveTaskProjection, FashionRoleId } from './service/service-contracts.ts';
import type { NormalizedWeatherDto, WeatherCondition, WeatherIntensity } from './weather/weather.ts';
import type { WishPhenomenon } from './weather/weatherWish.ts';
import type { DishLook, KitchenMode, StackLocation } from './inventory/inventory.ts';
import type { FashionPiece } from './actor/fashionDesign.ts';
import type { FashionCommand, FashionDailyQuota, FashionJob, FashionNpcProof } from './service/fashionWork.ts';

/** 70 号 §8：时尚馆工单与制作命令的联合类型只在 shared/service/fashionWork.ts 定义一份，这里再导出。 */
export type { FashionCommand } from './service/fashionWork.ts';

/** 相对部署根目录的接口路径：页面在 / 或 /xiaowang/ 下都解析成同源的 <base>api/v1/ */
export const API_ROOT = 'api/v1/';
/** 角色写入与设备活跃时间窗：超过此时间未心跳/活动，视为非活跃，允许新设备直接进入而不弹接管框 */
export const DEVICE_ACTIVE_WINDOW_MS = 2 * 60 * 1000;
/** 前台在线且可见时发送轻量活跃心跳的间隔（明显小于 DEVICE_ACTIVE_WINDOW_MS） */
export const DEVICE_HEARTBEAT_MS = 45_000;
/** 所有会改动状态的请求都要带这个头（跨站表单和图片标签都带不了自定义头） */
export const CSRF_HEADER = 'x-dreamtown-request';
export const CSRF_VALUE = '1';
/** 会话 Cookie 的名字 */
export const SESSION_COOKIE = 'dt_session';

export type ApiErrorCode =
  | 'AUTH_REQUIRED'        // 没有登录，或会话已过期
  | 'SESSION_REVOKED'      // 会话被设备列表注销 / 退出登录 / 重置密码吊销
  | 'CHARACTER_KICKED'     // 当前角色被另一台设备接管
  | 'INVALID_CREDENTIALS'  // 用户名或密码不对（不区分账号是否存在）
  | 'USERNAME_TAKEN'
  | 'RATE_LIMITED'
  | 'CSRF_FAILED'
  | 'TAKEOVER_INVALID'     // 接管确认已过期、已用过或不存在
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'INVALID_SAVE'
  | 'SAVE_TOO_NEW'         // 存档来自更新的版本，不能悄悄截断
  | 'SAVE_TOO_LARGE'
  | 'SAVE_CONFLICT'        // 版本不一致（CAS 失败）
  | 'SAVE_LIMIT'           // 角色数达到上限
  | 'REQUEST_ID_REUSED'    // 同一个 requestId 带了不同的内容
  | 'INVALID_PHOTO'
  | 'INSUFFICIENT_FUNDS'
  | 'WALLET_CAPACITY_EXCEEDED'
  | 'RECEIPT_NOT_IN_WALLET'
  | 'COMMAND_REJECTED'
  | 'MESSAGE_UNREAD'
  | 'ALREADY_CLAIMED'
  | 'BAG_FULL'
  | 'PLAN_STALE'
  | 'ITEM_ACTION_BLOCKED'
  | 'KITCHEN_STALE'         // 66 号：厨房会话 / 托盘 rev 与当前不一致（409）
  | 'WRONG_PLACE'          // 66 号：厨房访问票据失效，或不属于该角色 / 登录代际 / 地图（409）
  | 'GM_FORBIDDEN'
  | 'GM_CONFLICT'
  | 'CLOCK_CHANGED'
  | 'SETTINGS_CHANGED'
  | 'SHOP_CLOSED'         // 店铺已打烊：没有一笔进行中、类型对得上的业务记录（41 号营业表 + 43 号 §11.5）
  | 'OPERATION_MISMATCH'  // 业务编号与要办的命令 / 业务内容对不上，或这笔业务已办完、已取消
  | 'WEATHER_UNAVAILABLE'
  | 'WEATHER_WISH_LIMIT'  // 50 号 §8：今天的天气祈愿次数已经用完（每天 2 次，小镇日界重置）
  | 'WEATHER_WISH_ACTIVE' // 50 号 §8：上一次祈愿还在生效，要先明确「替换」或先结束
  | 'CHAT_UNAVAILABLE'     // 短信里的居民聊天服务没配置或暂时连不上
  | 'TTS_UNAVAILABLE'      // 在线语音合成暂时连不上（客户端退回设备自带语音）
  // 69 号：服务端唯一存档与按业务意图提交（shared/save/playProtocol.ts）
  | 'PROTOCOL_OUTDATED'    // 旧协议/旧客户端版本，需要更新后再进入
  | 'TAKEOVER_REQUIRED'    // 角色正在另一个标签页/设备写入，需要明确接管
  | 'WRITER_EPOCH_STALE'   // 写入会话失效、被接管或 writerEpoch 不匹配
  | 'DATA_EPOCH_STALE'     // 数据代次已变化（存储升级/恢复），需重新取当前投影
  | 'VERSION_CONFLICT'     // 角色总版本或批次预期版本已变化
  | 'OP_ID_REUSED'         // 同一个 opId 携带了不同业务内容
  | 'BATCH_TOO_LARGE'      // 动作批次超过 32 项或 64 KiB
  | 'INVALID_ACTION'       // 动作类型未知、字段不在白名单或业务参数非法
  | 'TRANSITION_INVALID'   // 切图票据、来源/目的/出口或前置条件不合法
  | 'TRANSITION_CANCELLED' // 切图 ID 已被撤销
  | 'CHARACTER_ALREADY_EXISTS' // 建角 ID 已存在且初始资料不同
  | 'MAP_FORBIDDEN'        // 该地图未向当前角色开放
  | 'MAP_NOT_FOUND'        // 地图注册表中没有这个地图键
  | 'TEMPORARY_UNAVAILABLE';

/** 69 号：游玩协议的全部公开类型与常量也从这里导出，前端只从 shared/protocol.ts 取协议。 */
export * from './save/playProtocol.ts';

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface UserDto {
  id: string;
  username: string;
  createdAt: string;
}

export interface SessionDto {
  user: UserDto;
  deviceId: string;
  expiresAt: string;
  remember: boolean;
}

/** GET /auth/session 的结果：没有登录时 session 为 null（200）；revoked = 曾经登录过，但会话已被注销 / 吊销 */
export interface SessionStateDto {
  session: SessionDto | null;
  revoked: boolean;
  /** 若请求带了 characterId，表示该角色是否已被另一台设备接管 */
  characterKicked?: boolean;
  /** 服务器 UTC epoch 毫秒：客户端用它校准统一现实时钟（登录 / 恢复网络 / 低频轮询都走这里，不另开高频接口） */
  serverTimeMs?: number;
}

export interface CharacterClaimRequest {
  characterId: string;
  takeover?: boolean;
}

export type CharacterClaimResult =
  | { status: 'ok'; characterId: string }
  | {
      status: 'takeover_required';
      characterId: string;
      otherDeviceLabel: string;
      otherDeviceLastSeenAt: string | null;
      sameDevice?: boolean;
    };

export interface CharacterReleaseRequest {
  characterId: string;
}

export interface DeviceSessionDto {
  deviceId: string;
  deviceLabel: string;
  current: boolean;
  /** 最近 DEVICE_ACTIVE_WINDOW_MS 内是否有活动 */
  active: boolean;
  remember: boolean;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  activeCharacters: Array<{ characterId: string; nickname: string }>;
}

export interface DeviceListDto {
  devices: DeviceSessionDto[];
  serverTimeMs: number;
}

export interface RevokeDeviceResult {
  revoked: true;
  isCurrent: boolean;
}

/** 注册是开放的：不需要邀请码，只受每个 IP 的注册限流约束 */
export interface RegisterRequest {
  username: string;
  password: string;
}

export interface LoginRequest {
  username: string;
  password: string;
  remember?: boolean;
}

export type LoginResult =
  | { status: 'ok'; session: SessionDto }
  | { status: 'takeover_required'; takeoverToken: string; otherDeviceLastSeenAt: string | null };

export interface TakeoverRequest {
  takeoverToken: string;
  remember?: boolean;
}

export interface SaveSummaryDto {
  characterId: string;
  nickname: string;
  appearance: { skin: string; eyes: string };
  outfit: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  lastScene: string;
  coins: number;
  /** 服务端版本：只有成功存档才会增长 */
  serverRevision: number;
  savedAt: string;
}

export interface SaveListDto {
  saves: SaveSummaryDto[];
}

/** 存档包里一个角色的摘要（服务端从存档里读出来，不另外存业务表） */
export interface ProfileSummary {
  characterId: string;
  nickname: string;
  appearance: { skin: string; eyes: string };
  outfit: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  lastScene: string;
  coins: number;
}

export interface SaveDto {
  serverRevision: number;
  savedAt: string;
  /** 一个角色的存档包（shared/save/save-schema.ts 的格式） */
  bundle: unknown;
}

export interface PutSaveRequest {
  /** 幂等键：网络超时后重试要用同一个值 */
  requestId: string;
  /** 客户端认为的云端版本；null = 这个角色还没上传过 */
  expectedServerRevision: number | null;
  bundle: unknown;
  /** manual：家长手动保存并留恢复点；overwrite：家长明确选择用本地覆盖云端（服务端先备份云端版本）；auto_merge：客户端静默自动合并（对旧客户端完全可选） */
  reason?: 'manual' | 'overwrite' | 'auto_merge';
}

export interface PutSaveResult {
  serverRevision: number;
  savedAt: string;
  created: boolean;
}

/**
 * 一次上传的提交回执：响应丢了、页面关了之后，客户端凭 requestId 来确认那一次上传到底存上没有。
 * 只含结果版本、正文摘要和时间，不含任何存档内容；只能查自己账号下自己角色的记录。
 */
export interface SaveRequestReceiptDto {
  requestId: string;
  /** 那一次上传存成的云端版本 */
  resultRevision: number;
  /** 那一次上传正文的摘要：sha256(JSON.stringify(bundle)) */
  payloadHash: string;
  createdAt: string;
}

export interface DeleteSaveRequest {
  requestId: string;
  expectedServerRevision: number;
}

export interface DeleteSaveResult {
  serverRevision: number;
  deleted: true;
}

export interface SaveConflictDetails {
  serverRevision: number;
  deleted: boolean;
  savedAt: string | null;
}

export interface BackupDto {
  id: string;
  serverRevision: number;
  createdAt: string;
  reason: 'manual' | 'overwrite' | 'restore' | 'delete' | 'daily' | 'auto_merge';
  sizeBytes: number;
}

export interface BackupListDto {
  backups: BackupDto[];
}

export interface RestoreRequest {
  backupId: string;
  requestId: string;
  expectedServerRevision: number;
}

export interface RestoreResult {
  serverRevision: number;
  savedAt: string;
  bundle: unknown;
}

export interface PhotoUploadResult {
  sha256: string;
  bytes: number;
}

// ───────────────────── Doc 37 V3 权威经济 / 银行 / 手机短信 / 天气协议 ─────────────────────

export type CashBagDto = Record<'coin_1' | 'coin_2' | 'coin_5' | 'bill_5' | 'bill_10' | 'bill_20' | 'bill_50', number>;
export type WalletTierDto = 'starter' | 'medium' | 'large';

export interface BankDepositDto {
  depositId: string;
  receiptId: string;
  principal: number;
  openedAt: number;
  lastAccruedAt: number;
  status: 'active' | 'redeemed';
  redeemedAt: number | null;
}

export interface EconomyProjectionDto {
  serverRevision: number;
  serverTimeMs: number;
  coins: number;
  cashWallet: CashBagDto;
  piggyBank: CashBagDto;
  walletTier: WalletTierDto;
  ownedWallets: WalletTierDto[];
  walletReceipts: string[];
  piggyReceipts: string[];
  bankDeposits: BankDepositDto[];
  fractionalInterestCents: number;
  claimableInterestCoins: number;
  ownedItems: string[];
  ownedThemes: string[];
  furniture?: Array<{ instanceId: string; furnitureId: string }>;
  pantry: Record<string, number>;
  treats: Record<string, number>;
  /** Doc 38 M0b：权威实体背包、手持与容器库存状态 */
  physical?: unknown;
  /** 48 号：公交次数卡；从没买过卡（含所有老存档）为 null。服务端权威，存档包里不存 */
  busCard: BusCardDto | null;
  /** 48 号：进行中的乘车（一角色最多一条：reserved / paid / aboard）；没有为 null */
  busRide: BusRideDto | null;
  /** 48 号：手上还没交回的公交工作任务（最多一张）；没有为 null */
  busWork: BusWorkTaskDto | null;
  /** 52 号：手上还没结清的美容院服务工单（一角色一店最多一张）；没有为 null */
  serviceWork?: ServiceWorkTaskDto | null;
  /** 52 号：服务端权威受保护的玩家美容外观字段（供前端在命令响应后直接同步） */
  beautyAppearance?: {
    hairStyle: string;
    hairColor: string;
    eyes: string;
    lips: string;
    blush: string;
    eyeshadow: string;
    crown: string;
  };
  /** 52 号：服务端权威已结算的实名居民美容外观覆盖 */
  npcBeautyOverrides?: Record<
    string,
    {
      hairStyle?: string;
      hairColor?: string;
      eyes?: string;
      crown?: string;
      lips?: string;
      blush?: string;
      eyeshadow?: string;
      updatedAt: number;
      makeupExpiresAt?: number;
      sourceTaskId?: string;
    }
  >;
  /**
   * 59 号（补充 1）：这位角色此刻在全部营业场所里还没结的工单（五张权威表投影成 59 公共生命周期），
   * 进店 / 重连时据此恢复，不凭本地猜测。只读，不带任何金额。省略 = 这位角色没有未结工单；旧服务端不带这个字段。
   */
  activeTasks?: ActiveTaskProjection[];
  /** 70 号 §6–§7：本角色权威自制成衣作品集（先新后旧，最多 120 件）；不在普通存档 PUT 中接受写入 */
  fashionPieces?: FashionPiece[];
  /** 70 号 §8：本角色此刻未结的时尚馆工单（issued / active / ready）；没有为 null */
  fashionJob?: FashionJob | null;
  /** 70 号 T7：本角色权威设计草稿（仅来自 inventory.fashionDraft，且 revision 与 fashionDraftRevision 一致）；没有或清稿后为显式 null */
  fashionDraft?: import('./save/fashionDraft.ts').FashionDraft | null;
  /** 70 号 T7：设计草稿单调 CAS 版本（inventory.fashionDraftRevision，缺省 0；清稿为 null 时仍同步最新版本） */
  fashionDraftRevision?: number;
  /** 70 号：本角色此刻有效（24 小时内）的时尚馆顾客穿搭证明，供跨场景居民穿搭样式使用 */
  fashionNpcProofs?: FashionNpcProof[];
  /** 70 号 §8：本角色服务器真实时间所属上海自然日的权威时尚馆工资额度（投影只读，供签单前展示预计工资） */
  fashionDailyQuota?: FashionDailyQuota;
}

// ───────────────────── 52 号：美容院顾客服务与三岗位服务型工单（服务端权威） ─────────────────────

export type ServiceWorkStatusDto = 'issued' | 'servicing' | 'ready_checkout' | 'settled' | 'cancelled' | 'expired';

export interface ServiceWorkStepDto {
  readonly index: number;
  readonly serviceId: string;
  readonly zone: 'wash' | 'style' | 'color' | 'makeup';
  readonly actionKind: string;
  readonly price: number;
  readonly done: boolean;
  readonly doneAt?: number;
}

export interface ServiceWorkTaskDto {
  readonly taskId: string;
  readonly shop: 'hair_salon';
  readonly role: 'wash_assistant' | 'hair_stylist' | 'makeup_artist';
  readonly npcId: string;
  readonly level: 1 | 2 | 3;
  readonly status: ServiceWorkStatusDto;
  readonly steps: readonly ServiceWorkStepDto[];
  readonly total: number;
  readonly customerPaidTotal: number;
  readonly customerPaidBag: Partial<CashBagDto>;
  readonly expectedChange: number;
  readonly salary: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly completedAt: string | null;
}

export type BeautyCommandPayload =
  | {
      kind: 'beauty_service_purchase';
      orderId: string;
      serviceIds: string[];
      paid: Partial<CashBagDto>;
      /** 客户端请求的优惠参考，服务端按真实 math_checkout 等级与折后小计独立重算 */
      discount?: number;
    }
  | {
      kind: 'issue_service_work';
      shop: 'hair_salon';
      role: 'wash_assistant' | 'hair_stylist' | 'makeup_artist';
      npcId: string;
      level: 1 | 2 | 3;
      serviceIds: string[];
      mathLevel?: 1 | 2 | 3;
    }
  | {
      kind: 'advance_service_work';
      taskId: string;
      stepIndex: number;
      serviceId: string;
    }
  | {
      kind: 'complete_service_work';
      taskId: string;
      changeGiven: number;
      independent?: boolean;
      hintsUsed?: number;
    }
  | {
      kind: 'cancel_service_work';
      taskId: string;
    };

export type ContainerEndpointDto =
  | { kind: 'bag'; bagId: string }
  | { kind: 'home_container'; containerId: 'fridge' | 'pantry_cabinet' | 'toybox' | 'bookshelf' | 'dining_table' }
  | { kind: 'pickup_counter'; mapId: string; orderId?: string };

export type CheckoutDeliveryTargetDto =
  | { kind: 'bag'; bagId: string }
  | { kind: 'new_shopping_bag'; bagIndex: number }
  | { kind: 'pickup_counter'; mapId: string };

export interface CheckoutPackingDto {
  buyShoppingBags?: number;
  allocations: Array<{
    itemKind: 'pantry' | 'treat' | 'material';
    sku: string;
    qty: number;
    target: CheckoutDeliveryTargetDto;
  }>;
}

// ───────────────────── 48 号：公交票卡、乘车与工作（服务端权威；规则与目录在 shared/bus_company/bus.ts） ─────────────────────

export type BusProductIdDto = 'bus_cash_single' | 'bus_pass_4' | 'bus_pass_10' | 'bus_pass_20';
export type BusPaymentModeDto = 'cash' | 'card';
export type BusRouteIdDto = 'bus_1' | 'bus_2';
export type BusWorkJobDto = 'clerk' | 'driver';

/** 一张次数卡（一角色一张；从没买过为 null，老存档不变） */
export interface BusCardDto {
  cardId: string;
  /** 剩余次数（整数，0 仍保留卡、可以充值） */
  rides: number;
}

export type BusRideStatusDto = 'reserved' | 'paid' | 'aboard' | 'alighted' | 'cancelled';

export interface BusRideDto {
  rideId: string;
  busId: string;
  routeId: BusRouteIdDto;
  fromStop: string;
  toStop: string;
  status: BusRideStatusDto;
  /** 付款方式；还没付款为 null */
  paymentMode: BusPaymentModeDto | null;
  /** 预约时刻（服务器 epoch 毫秒） */
  createdAt: number;
  /** 预约截止：只有 reserved 状态有值 */
  expiresAt: number | null;
  paidAt: number | null;
  aboardAt: number | null;
}

/** 售票任务里顾客的订单：想买什么、递来多少钱、应收多少。找零多少由玩家算，服务端不下发答案 */
export interface BusClerkOrderDto {
  productId: BusProductIdDto | null;
  tender: number;
  price: number;
}

export interface BusWorkTaskDto {
  taskId: string;
  job: BusWorkJobDto;
  /** C01–C05（售票）/ D01、D02（司机） */
  taskKey: string;
  /** 完成后的工资（整数星光币） */
  wage: number;
  /** 司机任务跑的线路；售票任务为 null */
  routeId: BusRouteIdDto | null;
  /** 司机任务绑定的车辆（接单时客户端指定才有） */
  busId: string | null;
  issuedAt: number;
  /** 过了这个时刻还没交回，任务作废、不发工资 */
  expiresAt: number;
  /** 售票任务的订单；司机任务为 null */
  order: BusClerkOrderDto | null;
}

export interface BusPassPurchaseDetail {
  card: BusCardDto;
  productId: Exclude<BusProductIdDto, 'bus_cash_single'>;
  ridesAdded: number;
  price: number;
  /** 比逐次付现金省下的整数金额 */
  savedVsCash: number;
  changeAmount: number;
  changeBag: CashBagDto;
}

export interface BusRideReserveDetail {
  ride: BusRideDto;
  /** true = 沿用了同一编号、同一行程的现有预约（没有新占一个座位） */
  reused: boolean;
}

export interface BusRidePayDetail {
  ride: BusRideDto;
  paymentMode: BusPaymentModeDto;
  /** 现金票价（刷卡为 0，改扣 1 次次数） */
  fare: number;
  changeAmount: number;
  changeBag: CashBagDto;
  /** 刷卡付款后卡里剩下的次数；现金付款为 null */
  cardRides: number | null;
}

export interface BusRideCancelDetail {
  ride: BusRideDto;
  refunded: boolean;
  refundMode: BusPaymentModeDto | null;
  /** 退回的现金金额（卡退款为 0，改退 1 次次数） */
  refundAmount: number;
  refundBag: CashBagDto;
  /** 卡退款后卡里剩下的次数；其余为 null */
  cardRides: number | null;
}

export interface BusWorkIssueDetail {
  task: BusWorkTaskDto;
  /** true = 手上那张还没交回的任务原样返回，没有新开一张 */
  reused: boolean;
}

export interface BusWorkCompleteDetail {
  taskId: string;
  job: BusWorkJobDto;
  taskKey: string;
  routeId: BusRouteIdDto | null;
  /** 应得工资 */
  wage: number;
  /** 实际进钱包的金额（钱包快满时可能少于应得，未到账部分见 guidance） */
  creditedAmount: number;
  uncreditedAmount: number;
  creditedBag: CashBagDto;
  guidanceEn?: string;
  guidanceZh?: string;
}

/** 把手上没办完的任务放回去（下班、离开公司）：任务作废、不发工资；重复放回原样成功 */
export interface BusWorkReleaseDetail {
  taskId: string;
  job: BusWorkJobDto;
  /** 放回去的任务一律作废（和过期是同一个状态） */
  status: 'expired';
  /** true = 这张任务此前已经放回去了，这次什么也没改 */
  reused: boolean;
}

/** 每条公交命令成功时 detail 的形状 */
export interface BusCommandDetailMap {
  purchase_bus_pass: BusPassPurchaseDetail;
  reserve_bus_ride: BusRideReserveDetail;
  pay_bus_ride: BusRidePayDetail;
  board_bus_ride: { ride: BusRideDto };
  finish_bus_ride: { ride: BusRideDto };
  cancel_bus_ride: BusRideCancelDetail;
  issue_bus_work_task: BusWorkIssueDetail;
  complete_bus_work_task: BusWorkCompleteDetail;
  release_bus_work_task: BusWorkReleaseDetail;
}

export type BusCommandKind = keyof BusCommandDetailMap;

/**
 * 48 号的公交命令。所有金额、次数、票价都以服务端 shared/bus_company/bus.ts 的目录为准，客户端不带价格。
 * 字段一律是字符串 / 整数：服务端逐项校验类型与取值，不合法直接 400。
 */
export type BusCommandPayload =
  | { kind: 'purchase_bus_pass'; productId: BusProductIdDto; paid?: Partial<CashBagDto> }
  | {
      kind: 'reserve_bus_ride';
      /** 客户端可以先定好编号（丢包后换 commandId 重试仍是同一笔）；省略由服务端生成 */
      rideId?: string;
      busId: string;
      routeId: BusRouteIdDto;
      fromStop: string;
      toStop: string;
    }
  | { kind: 'pay_bus_ride'; rideId: string; paymentMode: BusPaymentModeDto; paid?: Partial<CashBagDto> }
  | { kind: 'board_bus_ride'; rideId: string }
  | { kind: 'finish_bus_ride'; rideId: string; stopId: string }
  | { kind: 'cancel_bus_ride'; rideId: string }
  | { kind: 'issue_bus_work_task'; job: BusWorkJobDto; routeId?: BusRouteIdDto; busId?: string }
  | {
      kind: 'complete_bus_work_task';
      job: BusWorkJobDto;
      taskId: string;
      /** 售票：递给顾客的找零（总额，或按面额的一袋钱） */
      changeGiven?: number | Partial<CashBagDto>;
      /** 售票：递给顾客的东西 */
      productIdGiven?: string;
      /** 司机：这一圈按顺序停靠的站 */
      stopsServed?: string[];
      busId?: string;
    }
  | { kind: 'release_bus_work_task'; taskId: string };

// ───────────────────── 66 号：手机食谱、全屏双手厨房与食材库存闭环 ─────────────────────

/** 厨房访问票据绑定的地点；进入相应场景就绪后签发，离开时注销。town 仅用于小镇随身赠送 */
export type KitchenAccessMapId = 'home' | 'bakery' | 'town';
export type KitchenMoveTarget = 'hands' | 'fridge' | 'counter';
export type KitchenDeliverDest =
  | { kind: 'home_container'; containerId: 'fridge' | 'dining_table' }
  | { kind: 'bag'; bagId: string };
export interface KitchenSourceLine {
  stackId: string;
  qty: 1 | 2;
}

/**
 * 66 号 §6.3：厨房访问登记。
 * home / bakery 对应小屋厨房与面包房；town 仅授权当前在小镇的随身赠送（无 visitId 的 kitchen_gift）。
 * enter 由服务端签发并替换同一角色旧访问；leave 只注销匹配的 accessId，不影响已替换的新访问。
 */
export type KitchenAccessCommandPayload =
  | { kind: 'kitchen_access'; op: 'enter'; mapId: KitchenAccessMapId }
  | { kind: 'kitchen_access'; op: 'leave'; mapId: KitchenAccessMapId; accessId: string };

/** 从合法 HFPB 来源取一份原料入盘；首件不带 sessionId/rev，之后必须成对且模式一致 */
export type KitchenTakeCommandPayload = {
  kind: 'kitchen_take';
  accessId: string;
  sourceStackId: string;
  mode: KitchenMode;
  /** create 模式可为 null；其余模式为 home:<id> */
  recipeKey: string | null;
  sessionId?: string;
  rev?: number;
};

/** 移动托盘：端起（hands）/ 放回备菜位（fridge）/ 就位（counter）；counter 可在 create 绑定唯一匹配 key */
export type KitchenMoveCommandPayload = {
  kind: 'kitchen_move';
  accessId: string;
  sessionId: string;
  rev: number;
  to: KitchenMoveTarget;
  recipeKey?: string | null;
};

/** 退料：1–6 个互异托盘栈及同序目标位置；服务端重算合法退料计划，一处不符整批不动 */
export type KitchenReturnCommandPayload = {
  kind: 'kitchen_return';
  accessId: string;
  sessionId: string;
  rev: number;
  stackIds: string[];
  targets: StackLocation[];
};

/** 出锅：仅 prepared、同菜、台面就位、依赖顺序合法、每必做节点恰好一次 */
export type CookRecipeCommandPayload = {
  kind: 'cook_recipe';
  accessId: string;
  dishId: string;
  sessionId: string;
  rev: number;
  look: DishLook;
  completedIds: string[];
};

/** 成品交付：仅 cooked，落位到家中容器（冰箱 / 餐桌）或已装备包 */
export type KitchenDeliverCommandPayload = {
  kind: 'kitchen_deliver';
  accessId: string;
  sessionId: string;
  rev: number;
  outputId: string;
  dest: KitchenDeliverDest;
};

/** 旧消费入口保持兼容（不带 accessId），服务端收紧真实位置与喂宠种类校验 */
export type ConsumeItemCommandPayload = {
  kind: 'consume_item';
  stackId: string;
  currentMapId: string;
  feedPet?: boolean;
};

/**
 * 赠餐：仅一份可食用家庭菜（非宠物餐）。
 * 带 visitId 的到家用餐须匹配当前邀请并使用 home 票据；
 * 不带 visitId 的随身赠送可使用 home 或 town 票据，town 票据要求菜实际在本人手中或本人已装备的包中（不含托盘 / 家中容器）。
 */
export type KitchenGiftCommandPayload = {
  kind: 'kitchen_gift';
  accessId: string;
  stackId: string;
  npcId: string;
  visitId?: string;
};

/** 面包房自选甜品个人制作结算：0–8 个目录顶料，0–2 个不同普通面粉来源行 */
export type BakeryPersonalFinishCommandPayload = {
  kind: 'bakery_personal_finish';
  accessId: string;
  recipeId: string;
  toppings: string[];
  sourceLines: KitchenSourceLine[];
};

/** 来客用餐邀请：invite 不传 visitId，其余操作必须带 visitId */
export type KitchenVisitCommandPayload = {
  kind: 'kitchen_visit';
  accessId: string;
  op: 'invite' | 'cancel' | 'arrive' | 'leave';
  npcId: string;
  visitId?: string;
};

export type EconomyCommandPayload =
  | BusCommandPayload
  | BeautyCommandPayload
  | FashionCommand
  | KitchenAccessCommandPayload
  | KitchenTakeCommandPayload
  | KitchenMoveCommandPayload
  | KitchenReturnCommandPayload
  | CookRecipeCommandPayload
  | KitchenDeliverCommandPayload
  | ConsumeItemCommandPayload
  | KitchenGiftCommandPayload
  | BakeryPersonalFinishCommandPayload
  | KitchenVisitCommandPayload
  | { kind: 'piggy_deposit'; cash: Partial<CashBagDto> }
  | { kind: 'piggy_withdraw'; cash: Partial<CashBagDto> }
  | { kind: 'piggy_transfer_receipt'; receiptId: string; direction: 'to_piggy' | 'to_wallet' }
  | { kind: 'bank_exchange'; give: Partial<CashBagDto>; receive: Partial<CashBagDto> }
  | { kind: 'bank_deposit'; cash: Partial<CashBagDto> }
  | { kind: 'bank_withdraw_deposit'; receiptId: string }
  | { kind: 'bank_claim_interest' }
  | { kind: 'equip_wallet'; tier: WalletTierDto }
  | { kind: 'buy_wallet'; tier: WalletTierDto; paid?: Partial<CashBagDto> }
  | {
      kind: 'checkout_purchase';
      orderId: string;
      scene: 'supermarket' | 'bakery' | 'boutique' | 'hair_salon' | 'shop';
      paid: Partial<CashBagDto>;
      goods: Array<{ kind: 'pantry' | 'treat' | 'item' | 'theme' | 'furniture' | 'service' | 'bag' | 'material'; id: string; qty: number }>;
      /** 可选优惠额（如美发店 Lv.3 满减），服务端独立校验上限 */
      discount?: number;
      /** Doc 38 V4/V5：便携商品权威装包/领取台分配方案（扣款前全量校验） */
      packing?: CheckoutPackingDto;
    }
  | {
      kind: 'inventory_transfer';
      source: ContainerEndpointDto;
      target: ContainerEndpointDto;
      expectedRevision?: number;
      items: Array<{ stackId: string; quantity: number }>;
    }
  | {
      kind: 'equip_bag';
      bagId: string;
      slot?: 'left_hand' | 'right_hand' | 'back';
      allowedSourceLocations?: Array<'home_rack' | 'home_storage' | 'world' | 'anchor' | 'locker' | 'cart_personal'>;
    }
  | {
      kind: 'move_bag';
      bagId: string;
      location:
        | { kind: 'home_rack'; mapId: 'home'; rackId: string; hookIndex?: 0 | 1; hungAt?: number }
        | { kind: 'home_storage'; containerId: 'wardrobe' | 'bag_rack' }
        | { kind: 'world'; mapId: string; x: number; y: number }
        | { kind: 'anchor'; mapId: string; ownerId: string; anchorId: string }
        | { kind: 'locker'; mapId: string; lockerId: string }
        | { kind: 'cart_personal'; mapId: 'supermarket'; cartId: string };
    }
  | { kind: 'umbrella'; action: import('./inventory/inventory.js').UmbrellaAction; slot: 'left_hand'|'right_hand' }
  | {
      kind: 'equip_handheld';
      itemId: string;
      slot: 'left_hand' | 'right_hand';
    }
  | {
      kind: 'unequip_handheld';
      slot: 'left_hand' | 'right_hand';
      itemId?: string;
    }
  | {
      kind: 'swap_hand_slot';
      fromSlot: 'left_hand' | 'right_hand';
    }
  | {
      kind: 'buy_bag';
      defId: string;
      skinId?: string;
      paid?: Partial<CashBagDto>;
    }
  | {
      kind: 'issue_market_work_task';
      shiftId: string;
      jobKind: 'shopping_assistant' | 'stock_clerk' | 'cashier';
      difficultyTier: 1 | 2 | 3;
      targets: Array<{ sku: string; qty: number }>;
    }
  | {
      kind: 'complete_market_work';
      taskId: string;
      jobKind: 'shopping_assistant' | 'stock_clerk' | 'cashier';
      completedTargets: Array<{ sku: string; qty: number }>;
      independent: boolean;
      hintsUsed: number;
    }
  | {
      kind: 'claim_reward';
      eventId: string;
      rewardKind: 'work' | 'quest' | 'discovery' | 'pet_first' | 'english_round' | 'garden_bouquet' | 'shop_help' | 'order';
      amount: number;
    };

export interface EconomyCommandRequest {
  commandId: string;
  expectedServerRevision: number | null;
  command: EconomyCommandPayload;
  /** 服务端只信任自身的时间。此字段表明用户确认业务时看到的规则版本。 */
  observedClock?: ClockObservation;
  /** 这条命令办的是哪一笔已开始的店铺业务（43 号 §11.5：打烊后办完手上的事必须指明） */
  operationId?: string | null;
}

/**
 * 店铺业务记录（43 号 §3 / §11.5）：一笔有始有终的营业事务。
 * 服务端确认开始之后才存在；同一笔业务只能按它自己的类型办完或取消，不能拿去办别的事。
 */
export type ShopOperationKind = 'shopping' | 'work_order' | 'bank_business';
export type ShopOperationStatus = 'started' | 'completed' | 'cancelled';

export interface ShopOperationDto {
  operationId: string;
  shopId: 'supermarket' | 'bank' | 'boutique';
  kind: ShopOperationKind;
  /** 业务细分：work_order = 岗位；bank_business = exchange / deposit / withdraw / inquiry；shopping = shopping；时尚馆结账 = boutique_checkout */
  business: string;
  status: ShopOperationStatus;
  startedAt: number;
  endedAt: number | null;
  /** 开始时的云端资产版本 */
  serverRevision: number;
}

/** 进店 / 出店 / 业务登记：服务端据此判断「打烊后还在店里的人」能不能办完手上的业务 */
export interface ShopVisitRequest {
  /**
   * bus_company（48 号）的乘车 / 工作业务由命令自己开始，这家店只登记 enter / exit / query；
   * hair_salon（59 号）的美容院工单同样记在自己的任务表里，只登记 enter / exit / query（供进店恢复与 2 分钟打烊宽限）；
   * boutique（70 号）的收银业务记在 shop_operations（kind = shopping，business = boutique_checkout）。
   */
  mapId: 'supermarket' | 'bank' | 'bus_company' | 'hair_salon' | 'boutique';
  /** enter 进店 / exit 出店 / start 开始一笔业务 / cancel 取消一笔业务 / query 查询这家店进行中的业务 */
  action: 'enter' | 'exit' | 'start' | 'cancel' | 'query';
  observedClock?: ClockObservation;
  /** start、cancel 必填：这一笔业务的编号、类型与细分 */
  operation?: { operationId: string; kind: ShopOperationKind; business: string };
}

export interface ShopVisitDto {
  serverTimeMs: number;
  /** 登记这一刻店铺是否营业 */
  open: boolean;
  /** 这次来访是否算「营业时间内进店」（打烊后进店不算，离店登记后作废） */
  visitValid: boolean;
  /** 这家店里这位角色此刻进行中的业务；没有为 null */
  operation: ShopOperationDto | null;
  /**
   * 59 号（补充 1）：这位角色此刻全部未结的工单（与 EconomyProjectionDto.activeTasks 同一份投影），
   * 场景挂载时顺手恢复本店的工单；旧服务端不带这个字段
   */
  activeTasks?: ActiveTaskProjection[];
}

export interface EconomyCommandResult {
  ok: true;
  commandId: string;
  replayed: boolean;
  serverRevision: number;
  projection: EconomyProjectionDto;
  detail?: Record<string, unknown>;
}

export interface EconomyHistoryEntryDto {
  commandId: string;
  kind: string;
  status: string;
  serverRevision: number;
  createdAt: string;
  detail: Record<string, unknown>;
}

export interface EconomyHistoryDto {
  items: EconomyHistoryEntryDto[];
  nextCursor: string | null;
}

export interface PhoneMessageDto {
  id: string;
  seq: number;
  senderId: string;
  templateId: string;
  templateVersion: number;
  kind: 'welcome' | 'guide' | 'allowance' | 'system';
  guideStepKey: string | null;
  dayKey: string | null;
  params: Record<string, unknown>;
  en: string;
  zh: string;
  claimTotal: CashBagDto | null;
  claimRemaining: CashBagDto | null;
  createdAt: string;
  readAt: string | null;
  claimedAt: string | null;
}

export interface PhoneThreadSummaryDto {
  senderId: string;
  unreadCount: number;
  unclaimedCount: number;
  latestMessage: PhoneMessageDto;
}

export interface PhoneInboxDto {
  serverTimeMs: number;
  latestSeq: number;
  unreadTotal: number;
  unclaimedTotal: number;
  threads: PhoneThreadSummaryDto[];
  nextCursor: string | null;
  /** 70 号 T11：仅第一页返回的只读时尚馆预约/邀请（未结工单与今日有效周末演出）；只作路线与时间提示，不传送、不发消息或奖励 */
  fashionAppointments?: readonly {
    npcId: string;
    venueId: 'boutique';
    startWorldMs: number;
    endWorldMs: number;
    role?: FashionRoleId;
  }[];
}

export interface PhoneThreadPageDto {
  senderId: string;
  messages: PhoneMessageDto[];
  nextCursor: string | null;
}

export interface PhoneSyncResultDto {
  serverTimeMs: number;
  latestSeq: number;
  unreadTotal: number;
  unclaimedTotal: number;
  createdMessageIds: string[];
}

export interface PhoneReadResultDto {
  message: PhoneMessageDto;
  guideReceipt?: {
    messageId: string;
    guideStepKey: string;
    readAt: string;
  };
}

export interface PhoneClaimResultDto {
  message: PhoneMessageDto;
  credited: CashBagDto;
  creditedAmount: number;
  remainingAmount: number;
  fullyClaimed: boolean;
  replayed: boolean;
  projection: EconomyProjectionDto;
  guidanceEn?: string;
  guidanceZh?: string;
}

/** 短信里和居民的一段 AI 聊天记录（内容存在家庭中枢，游戏存档里不存） */
export interface PhoneChatMessageDto {
  /** 会话内稳定的编号（上游没有消息 id，这里按顺序合成） */
  id: string;
  role: 'user' | 'assistant';
  /** 英文正文；对方的消息是英文主句，孩子自己发的消息就是原文 */
  en: string;
  /** 中文译文（没有就空串） */
  zh: string;
  createdAt: string;
}

export interface PhoneChatHistoryDto {
  npcId: string;
  /** 上游会话 ID；还没聊过是 null */
  chatId: string | null;
  /** 服务端是否配置了聊天服务；false 时客户端如实说明「还没开通」，不假装能聊 */
  available: boolean;
  messages: PhoneChatMessageDto[];
}

/** 逐小时预报的一个点 */
export interface WeatherHourDto {
  /** 当天（Asia/Shanghai）的小时数，如 "18"、早晨是 "8"（中枢没有补零） */
  hourLabel: string;
  temperature: number;
  precipProbability: number | null;
  weatherText: string;
  weatherEn: string;
  precip: boolean;
  /** 50 号：这一小时的现象和强度（按天气文字归一化），以及它有效的时刻（UTC 毫秒）；旧服务端不带 */
  normalized?: WeatherCondition;
  validAt?: number | null;
}

/**
 * 50 号：这次的城市是怎么来的。
 * - auto：没传城市名，按访问者的公网 IP 定位。中枢认不出这个地址时会回落到它自己的默认城市，响应里分不出来，
 *   所以界面要写「按网络自动定位，可能不准」，手动选的城市优先；
 * - manual：请求里带了城市名；
 * - fallback：拿不到可信的访问 IP（内网、反代没配可信、没开转发），显示部署配置的默认城市，不能当成「你所在的城市」。
 */
export type WeatherLocationMode = 'auto' | 'manual' | 'fallback';

export interface WeatherForecastDayDto {
  date: string;
  dayOffset: number;
  weatherCode: number;
  weatherText: string;
  weatherEn: string;
  temperatureMin: number;
  temperatureMax: number;
  precipitationProbability: number | null;
}

export interface WeatherDto {
  city: string;
  updatedAt: string;
  source: string;
  stale: boolean;
  current: {
    temperature: number | null;
    weatherText: string;
    weatherEn: string;
    /** 今日最低 / 最高气温 */
    temperatureMin: number;
    temperatureMax: number;
    /** 全天降水概率（%），上游没给是 null */
    precipitationProbability: number | null;
    /** 未来两小时降水摘要，可直接展示 */
    precipitationSummary: string | null;
    pm25: number | null;
    pm25Level: string | null;
  };
  forecast: WeatherForecastDayDto[];
  /** 今天从当前小时到 23 点的逐小时预报 */
  hourly: WeatherHourDto[];
  /** 50 号：给游戏环境用的归一化实况（现象、强度、温度、有效性）；旧服务端不带，客户端按 unknown 处理 */
  normalizedCurrent?: NormalizedWeatherDto;
  locationMode?: WeatherLocationMode;
}

/**
 * 50 号 §7–§8：一个角色的「天气世界」——服务端权威的祈愿状态 + 每座城市一份的环境记录（雪 / 湿 / 积水）。
 * 云存档只投影它；旧客户端的普通存档上传覆盖不了这里（不在存档 JSON 里）。
 */
export interface WeatherWishDto {
  wishId: string;
  phenomenon: WishPhenomenon;
  intensity: WeatherIntensity;
  /** 服务端接受祈愿的时刻（UTC 毫秒）；效果和计时都从这里算 */
  startedAt: number;
  /** 到期时刻（UTC 毫秒）；跨午夜也按它为准 */
  expiresAt: number;
}

export interface WeatherEnvironmentDto {
  /** 城市键；换城市换一份记录 */
  cityKey: string;
  /** 0..100 */
  snow: number;
  wet: number;
  puddle: number;
  /** 这份记录推进到的时刻（UTC 毫秒）；只会往前 */
  updatedAt: number;
  lastCondition: WeatherCondition | null;
  lastTemperatureC: number | null;
}

export interface WeatherWorldStateDto {
  /** 服务器 UTC epoch 毫秒（客户端用它校准时钟） */
  serverTimeMs: number;
  /**
   * 这个角色的真实天气（和手机天气 App 同一份缓存）。上游关着或暂时连不上时是 null、`realUnavailable` 为 true——
   * 这个接口本身永远 200：游戏环境拿不到天气就当「不知道」，不是一次失败的请求
   */
  real: WeatherDto | null;
  realUnavailable: boolean;
  /** 角色的存档还没传到云端（刚创建）：次数和环境都还没有，等传上来再对一次 */
  pending: boolean;
  /** 小镇当地（Asia/Shanghai）今天的日键 */
  dayKey: string;
  usedToday: number;
  perDay: number;
  wishDurationMs: number;
  /** 进行中的祈愿；没有或已到期为 null */
  wish: WeatherWishDto | null;
  environments: WeatherEnvironmentDto[];
}

/** POST …/weather-world/wish */
export interface WeatherWishRequest {
  commandId: string;
  phenomenon: WishPhenomenon;
  intensity: WeatherIntensity;
  /** 上一次祈愿还在生效时，必须明确为 true 才「替换并消耗 1 次」 */
  replace?: boolean;
}

/** POST …/weather-world/wish/end */
export interface WeatherWishEndRequest {
  commandId: string;
}

/** PUT …/weather-world/environment：客户端每 5 分钟报一次；时间不比服务端记的新就不收 */
export interface WeatherEnvironmentRequest {
  cityKey: string;
  snow: number;
  wet: number;
  puddle: number;
  updatedAt: number;
  lastCondition?: WeatherCondition | null;
  lastTemperatureC?: number | null;
}

export interface WeatherEnvironmentResult {
  accepted: boolean;
  /** 服务端现在记着的更新时刻（没收下时就是原值） */
  updatedAt: number;
}
