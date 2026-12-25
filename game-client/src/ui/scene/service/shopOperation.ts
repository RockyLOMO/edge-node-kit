/**
 * 店铺业务记录与营业会话（43 号 §3 / §11.5 / §14.3 + 59 号 §5.2 / F09）：
 * 借车、接工单、取号都要等服务端确认之后才算「开始了一笔业务」。
 *
 * - 断网时禁止发起新的业务：直接返回 offline，由场景温和提示「需要联网办理」，不产生任何本地标记；
 * - 已经在服务端开始、途中断网的事务不猜状态：重连 / 进店时以服务端返回的记录为准（enter / query），
 *   办完或取消都带业务编号，失败时由界面的重试按钮用同一个 commandId 再试；
 * - 这里只记「这位角色在这家店此刻进行中的那笔业务」供各场景取业务编号，不写存档；
 * - 59 号：四个营业地点（ShopId）统一走这里，每家店的会话适配是一张数据表（SHOP_SESSION_ADAPTERS）。
 *   本地缓存只是服务端记录的投影，缓存键 = 账号 | 角色 | 会话实例 | 地点；
 *   切换角色 / 退出登录 / 被接管时结束旧角色的会话（endShopSession）：清掉它的缓存和回调，不取消任何服务端任务，
 *   也不碰新角色的会话；旧会话迟到的答复查不到新会话（isShopSessionCurrent），不会记到新角色头上。
 * - 59 号（补充 1）：场景的服务宿主（ui/scene/serviceRuntime.ts 的 SceneServiceHost）经 bindServiceHost 绑到这次营业会话上：
 *   进店 / 业务登记 / 查询的每一份答复（服务端时刻 + 这位角色未结的工单 activeTasks）都交给它校准墙钟、恢复本店的工单；
 *   会话结束（切换 / 退出 / 被接管）时通知它按 takeover 释放本地的租约与预览，迟到的答复不再交给旧会话的宿主。
 */
import type { Game } from '../../../game';
import type { ShopOperationDto, ShopOperationKind, ShopVisitDto, ShopVisitRequest } from '../../../../../shared/protocol';
import { operationAllowsCommand, type ShopId } from '../../../../../shared/clock/worldSchedule';
import { makeId } from '../../../core/rng';
import { ApiError } from '../../../auth/api';
import { isEconomyOnline } from '../../../storage/economyGateway';

/** 四个营业地点（supermarket / bank / bus_company / hair_salon），与 shared/worldSchedule 的营业目录同一份 */
export type { ShopId };

export const NEED_ONLINE_EN = 'This needs the internet. Please try again when you are back online.';
export const NEED_ONLINE_ZH = '需要联网办理，联网后再来哦';
export const NOT_STARTED_EN = 'This cannot start right now. The shop may be closed.';
export const NOT_STARTED_ZH = '现在不能开始这笔业务：店铺可能已经打烊啦';
/** 这家店的「已开始」记在它自己的任务表里（乘车 / 工作任务、服务工单），由对应的命令直接开始，不在这里登记业务 */
export const NOT_RECORDED_EN = 'This venue starts its business through its own tasks.';
export const NOT_RECORDED_ZH = '这家店的业务由对应的任务直接开始，不需要单独登记';
/** 发起业务的那位角色的会话已经结束（切换角色 / 退出登录 / 被接管）：迟到的答复不再记到任何人头上 */
export const SESSION_ENDED_EN = "This character's session has ended. Please visit the shop again.";
export const SESSION_ENDED_ZH = '这位角色的会话已经结束了，请重新进店办理';

export type StartOperationResult =
  | { readonly ok: true; readonly operation: ShopOperationDto }
  | { readonly ok: false; readonly offline: boolean; readonly code: string; readonly messageEn: string; readonly messageZh: string };

// ───────────────────── 每家店的会话适配（纯数据） ─────────────────────

/**
 * 这家店的「进行中业务」记在哪（59 号 §5.2）：
 * - shop_operations：超市的购物 / 工单、银行的柜台业务记在服务端 shop_operations，从这里开始 / 取消 / 查询；
 * - own_tasks：公交公司和美容院的「已开始」记在各自的业务表里（乘车 / 工作任务、服务工单），由对应的命令直接开始，
 *   这里不替它们登记业务（服务端也会拒绝）。进店 / 出店 / 查询四家都照常登记。
 */
export type ShopOperationRecords = 'shop_operations' | 'own_tasks';

export interface ShopSessionAdapter {
  readonly operationRecords: ShopOperationRecords;
}

export const SHOP_SESSION_ADAPTERS: Readonly<Record<ShopId, ShopSessionAdapter>> = {
  supermarket: { operationRecords: 'shop_operations' },
  bank: { operationRecords: 'shop_operations' },
  bus_company: { operationRecords: 'own_tasks' },
  hair_salon: { operationRecords: 'own_tasks' },
  boutique: { operationRecords: 'shop_operations' },
};

/** 这家店的业务是否记在服务端 shop_operations（只有这类店从 startShopOperation 开始业务） */
export function recordsOperations(shopId: ShopId): boolean {
  return SHOP_SESSION_ADAPTERS[shopId]?.operationRecords === 'shop_operations';
}

/**
 * 来访 / 业务登记的请求体。四个营业地点（含 hair_salon）都在 shared/protocol 的 ShopVisitRequest.mapId 里（59 号 lane A），
 * 这里不需要任何类型断言。
 */
export function shopVisitRequest(shopId: ShopId, action: ShopVisitRequest['action'], operation?: ShopVisitRequest['operation']): ShopVisitRequest {
  return { mapId: shopId, action, ...(operation ? { operation } : {}) };
}

// ───────────────────── 服务宿主（59 号补充 1） ─────────────────────

/** 营业会话交给场景服务宿主的两件事：答复交给它（校准墙钟、恢复本店未结的工单）；会话结束时通知它释放（takeover） */
export interface ShopServiceHost {
  rehydrateFromVisit(visit: ShopVisitDto): unknown;
  close(reason: 'takeover'): void;
}

/** 绑定在营业会话上的服务宿主，键与业务缓存同一份：账号 | 角色 | 会话实例 | 地点 */
const hosts = new Map<string, ShopServiceHost>();

/**
 * 把这家店的服务宿主绑到发起时的营业会话实例上；返回解绑函数（场景的 scope 持有）。
 * 这个会话已经不是当前会话（切换 / 退出 / 被接管之后才绑）就不绑，答复也不会交给它。
 */
export function bindServiceHost(ref: ShopSessionRef, shopId: ShopId, host: ShopServiceHost): () => void {
  if (!isShopSessionCurrent(ref)) return () => undefined;
  const key = shopSessionCacheKey(ref, shopId);
  hosts.set(key, host);
  return () => {
    if (hosts.get(key) === host) hosts.delete(key);
  };
}

/** 这位角色在这家店此刻绑定的服务宿主（没有、或会话已结束返回 null） */
export function serviceHostOf(characterId: string, shopId: ShopId): ShopServiceHost | null {
  const current = activeShopSession(characterId);
  return current ? hosts.get(shopSessionCacheKey(current, shopId)) ?? null : null;
}

/**
 * 来访 / 业务登记 / 查询 / 取消的答复交给这位角色在这家店绑定的服务宿主（59 号补充 1）：校准墙钟、恢复本店未结的工单。
 * 没有绑定宿主的店什么都不发生（超市 / 银行现有的调用方照旧）。宿主是消费者：它抛错也不能改变会话层自己的结果
 * （开始业务的答复照样算开始、查询照样返回记录），错误由宿主自己的事件 / 测试去报。
 */
export function handVisitToServiceHost(characterId: string, shopId: ShopId, dto: ShopVisitDto): void {
  const host = serviceHostOf(characterId, shopId);
  if (!host) return;
  try {
    host.rehydrateFromVisit(dto);
  } catch {
    /* 消费者的错误不影响会话层的答复 */
  }
}

// ───────────────────── 营业会话（账号 | 角色 | 会话实例） ─────────────────────

/** 一位角色在这台设备上的一次营业会话 */
export interface ShopSessionRef {
  /** 没有账号对象（纯单测）时为空串 */
  readonly accountId: string;
  readonly characterId: string;
  /** 会话实例号：同一位角色每次进入（登录 / 切换过来 / 被接管后重新进入）换一个新的 */
  readonly instance: number;
}

export type ShopSessionEndReason = 'switch' | 'logout' | 'revoked' | 'superseded';

interface ShopSessionState {
  readonly ref: ShopSessionRef;
  ended: boolean;
  readonly endCallbacks: Set<(reason: ShopSessionEndReason) => void>;
}

/** 这台设备上每位角色同时只有一个营业会话（按角色索引） */
const sessions = new Map<string, ShopSessionState>();
let sessionSerial = 0;

const accountIdOf = (game: Game): string => game.account?.user?.id ?? '';

/** 缓存键：账号 | 角色 | 会话实例 | 地点（59 号 §5.2） */
export const shopSessionCacheKey = (ref: ShopSessionRef, shopId: string): string => `${ref.accountId}|${ref.characterId}|${ref.instance}|${shopId}`;

/** 这位角色在这家店此刻进行中的业务（服务端确认过的） */
const active = new Map<string, ShopOperationDto>();
/** 还没得到确认的那一笔：连点 / 重试时沿用同一个业务编号，不会多开一笔 */
const pending = new Map<string, { operationId: string; kind: ShopOperationKind; business: string }>();

/** 这台设备上某位角色此刻的营业会话（没有或已结束返回 null） */
export function activeShopSession(characterId: string): ShopSessionRef | null {
  const state = sessions.get(characterId);
  return state && !state.ended ? state.ref : null;
}

/** 这个会话引用是不是那位角色此刻的会话（没被切换 / 退出 / 接管换掉） */
export function isShopSessionCurrent(ref: ShopSessionRef): boolean {
  return activeShopSession(ref.characterId)?.instance === ref.instance;
}

/** 结束一个会话：只清这个会话实例的缓存和回调，不取消服务端任务，不碰别的角色、也不碰同一位角色的新实例 */
function endSessionState(state: ShopSessionState, reason: ShopSessionEndReason): boolean {
  if (state.ended) return false;
  state.ended = true;
  const prefix = `${state.ref.accountId}|${state.ref.characterId}|${state.ref.instance}|`;
  for (const key of [...active.keys()]) if (key.startsWith(prefix)) active.delete(key);
  for (const key of [...pending.keys()]) if (key.startsWith(prefix)) pending.delete(key);
  // 59 号补充 1：这位角色在这家店的服务宿主跟着会话一起结束——本地的租约 / 预览按 takeover 释放，服务端任务不动
  for (const [key, host] of [...hosts]) {
    if (!key.startsWith(prefix)) continue;
    hosts.delete(key);
    host.close('takeover');
  }
  if (sessions.get(state.ref.characterId) === state) sessions.delete(state.ref.characterId);
  for (const callback of [...state.endCallbacks]) callback(reason);
  state.endCallbacks.clear();
  return true;
}

/** 打开（或取回）这位角色当前的营业会话：同一账号的同一位角色复用；换了账号就结束旧会话、开一个新实例 */
function openShopSession(accountId: string, characterId: string): ShopSessionState {
  const existing = sessions.get(characterId);
  if (existing && !existing.ended) {
    if (sameAccount(existing.ref.accountId, accountId)) return existing;
    endSessionState(existing, 'superseded');
  }
  const state: ShopSessionState = {
    ref: { accountId, characterId, instance: ++sessionSerial },
    ended: false,
    endCallbacks: new Set(),
  };
  sessions.set(characterId, state);
  return state;
}

/** 这台设备上 game 当前角色的营业会话（没有就开一个） */
export function shopSessionOf(game: Game): ShopSessionRef {
  return openShopSession(accountIdOf(game), game.s.profile.characterId).ref;
}

/**
 * 结束某位角色的营业会话（切换角色 / 退出登录 / 被接管）：清它的缓存和回调并通知回调，不取消任何服务端任务。
 * 返回是否真的结束了一个会话。
 */
export function endShopSession(characterId: string, reason: ShopSessionEndReason): boolean {
  const state = sessions.get(characterId);
  return state ? endSessionState(state, reason) : false;
}

/** 43 号起的入口（game.ts 在切换角色 / 退出登录时调用）：就是结束这位角色的营业会话 */
export function forgetOperations(characterId: string): void {
  endShopSession(characterId, 'superseded');
}

/** 会话结束时通知一次（旧场景据此撤掉自己的监听）；返回取消通知的函数。会话已经结束时不登记、也不补发 */
export function onShopSessionEnd(ref: ShopSessionRef, callback: (reason: ShopSessionEndReason) => void): () => void {
  const state = sessions.get(ref.characterId);
  if (!state || state.ended || state.ref.instance !== ref.instance) return () => undefined;
  state.endCallbacks.add(callback);
  return () => state.endCallbacks.delete(callback);
}

/** 按角色找缓存键：这位角色有当前会话就用它；清除时不为了删而新开会话（没有会话就没有缓存） */
function cacheKeyFor(characterId: string, shopId: string, openIfMissing: boolean): string | null {
  const current = activeShopSession(characterId);
  if (current) return shopSessionCacheKey(current, shopId);
  // 还没有会话（旧调用方直接记一笔）：账号未知，开一个实例，之后这位角色的调用都落到它
  return openIfMissing ? shopSessionCacheKey(openShopSession('', characterId).ref, shopId) : null;
}

/** 记下 / 清掉这位角色在这家店进行中的业务（服务端确认过的） */
export function rememberOperation(characterId: string, shopId: string, operation: ShopOperationDto | null): void {
  const key = cacheKeyFor(characterId, shopId, operation !== null);
  if (!key) return;
  if (operation && operation.status === 'started') active.set(key, operation);
  else active.delete(key);
}

/** 会话记的账号与现在登录的账号是不是同一个（任一边没有账号对象时算同一个：纯单测 / 本地没有账号） */
function sameAccount(sessionAccountId: string, accountId: string): boolean {
  return !sessionAccountId || !accountId || sessionAccountId === accountId;
}

/** 这位角色在这家店此刻进行中的业务（只读：没有会话、或会话不是这个账号的，就没有缓存，也不为了查而新开会话） */
export function activeOperation(game: Game, shopId: ShopId): ShopOperationDto | null {
  if (!game.hasProfile) return null;
  const current = activeShopSession(game.s.profile.characterId);
  if (!current || !sameAccount(current.accountId, accountIdOf(game))) return null;
  return active.get(shopSessionCacheKey(current, shopId)) ?? null;
}

/** 这条命令该带哪个业务编号：只有类型对得上的进行中业务才带；没有就返回 null（营业时间内按普通命令办理） */
export function operationIdFor(game: Game, shopId: ShopId, command: { kind: string; scene?: string; taskId?: string; jobKind?: string }): string | null {
  const op = activeOperation(game, shopId);
  return op && operationAllowsCommand(op, command) ? op.operationId : null;
}

/** 开始一笔业务：等服务端确认；断网、已打烊或请求失败都如实返回，场景据此决定要不要继续 */
export async function startShopOperation(game: Game, shopId: ShopId, kind: ShopOperationKind, business: string): Promise<StartOperationResult> {
  if (!isEconomyOnline(game)) return { ok: false, offline: true, code: 'OFFLINE', messageEn: NEED_ONLINE_EN, messageZh: NEED_ONLINE_ZH };
  // 业务记在自己任务表里的店不从这里开始：不发请求（服务端也会拒绝），如实告诉调用方
  if (!recordsOperations(shopId)) return { ok: false, offline: false, code: 'NOT_RECORDED', messageEn: NOT_RECORDED_EN, messageZh: NOT_RECORDED_ZH };
  const ref = shopSessionOf(game);
  const key = shopSessionCacheKey(ref, shopId);
  const held = pending.get(key);
  const operation = held && held.kind === kind && held.business === business ? held : { operationId: makeId('op'), kind, business };
  pending.set(key, operation);
  try {
    const dto = await game.account.api.recordShopVisit(ref.characterId, shopVisitRequest(shopId, 'start', operation));
    // 等答复的时候这位角色的会话结束了（切换 / 退出 / 被接管）：这笔不再记到任何人头上
    if (!isShopSessionCurrent(ref)) return { ok: false, offline: false, code: 'SESSION_ENDED', messageEn: SESSION_ENDED_EN, messageZh: SESSION_ENDED_ZH };
    pending.delete(key);
    rememberOperation(ref.characterId, shopId, dto.operation);
    handVisitToServiceHost(ref.characterId, shopId, dto);
    if (!dto.operation) return { ok: false, offline: false, code: 'NOT_STARTED', messageEn: NOT_STARTED_EN, messageZh: NOT_STARTED_ZH };
    return { ok: true, operation: dto.operation };
  } catch (error) {
    // 没收到服务器的答复（断网、超时）：保留待确认的编号，下次点同一笔时沿用它重试，不会多开一笔
    if (!(error instanceof ApiError)) return { ok: false, offline: true, code: 'OFFLINE', messageEn: NEED_ONLINE_EN, messageZh: NEED_ONLINE_ZH };
    // 服务器明确拒绝（4xx）：这笔作废，原因如实带回
    pending.delete(key);
    return { ok: false, offline: false, code: error.code, messageEn: error.message, messageZh: error.message };
  }
}

/** 向服务端查询这家店进行中的业务（重连后先查真实状态）；会话已结束、或这家店的业务记在自己的任务表里，返回 null */
export async function queryShopOperation(game: Game, shopId: ShopId): Promise<ShopOperationDto | null> {
  if (!game.hasProfile || !recordsOperations(shopId)) return null;
  const ref = shopSessionOf(game);
  try {
    const dto = await game.account.api.recordShopVisit(ref.characterId, shopVisitRequest(shopId, 'query'));
    if (!isShopSessionCurrent(ref)) return null;
    rememberOperation(ref.characterId, shopId, dto.operation);
    handVisitToServiceHost(ref.characterId, shopId, dto);
    return dto.operation;
  } catch {
    return null;
  }
}

/** 取消一笔进行中的业务（只改记录，不动资产） */
export async function cancelShopOperation(game: Game, shopId: ShopId, operationId: string): Promise<boolean> {
  if (!game.hasProfile || !recordsOperations(shopId)) return false;
  const ref = shopSessionOf(game);
  try {
    const dto = await game.account.api.recordShopVisit(ref.characterId, shopVisitRequest(shopId, 'cancel', { operationId, kind: 'shopping', business: '' }));
    if (isShopSessionCurrent(ref)) {
      rememberOperation(ref.characterId, shopId, dto.operation);
      handVisitToServiceHost(ref.characterId, shopId, dto);
    }
    return true;
  } catch {
    return false;
  }
}
