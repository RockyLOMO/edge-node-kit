import { kitchenAccessId } from './save/kitchenPlan';
/**
 * 66 号 §6.3–6.4：手机食谱 / 全屏厨房 / 食材库存闭环的客户端权威网关。
 *
 * 职责：
 * - 访问票据：进入小屋 / 面包房 / 小镇随身赠送就绪后 `enterKitchen` 调 `kitchen_access enter` 签发 accessId；
 *   重复并发 enter 合并成一笔；离场 `leaveKitchen` 只注销匹配当前 id 的票据；
 * - 权威提交：`submitKitchen(game, command不含accessId)` 自动注入当前票据、写前按账号+角色
 *   会话在内存记录唯一一条 pending（同一 commandId + 完整请求 JSON 快照 + sessionId），
 *   再复用经济网关（先 flush、7.5s 超时、幂等、回执投影）提交；未决期间阻断新的厨房写；
 * - 重试/恢复：`retryKitchen` 用原 commandId 与原请求快照核对（一次在途只发一次），
 *   旧重放结果版本不回退本地；409 先刷新权威投影再清待确认，网络未知保留 pending；
 * - 内存按账号 userId + characterId 隔离，角色切换不向新角色补播或串用访问。
 */
import type { Game } from '../game';
import type { EconomyCommandPayload, KitchenAccessMapId } from '../../../shared/protocol';
import { makeId } from '../core/rng';
import {
  ECONOMY_REQUEST_TIMEOUT_MS,
  OFFLINE_BANNER_EN,
  OFFLINE_BANNER_ZH,
  economyGateway,
  isEconomyOnline,
  type EconomyGatewayResult,
} from './economyGateway';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** 所有需要 accessId 的厨房新命令（协议里不带 kitchen_access） */
export type KitchenAccessBearingCommand = Exclude<
  Extract<EconomyCommandPayload, { accessId: string }>,
  { kind: 'kitchen_access' }
>;
/** `submitKitchen` 的入参：新厨房命令去掉 accessId，由网关注入当前票据 */
export type KitchenSubmitCommand = DistributiveOmit<KitchenAccessBearingCommand, 'accessId'>;

type GatewayFailure = Extract<EconomyGatewayResult, { ok: false }>;

const KITCHEN_COMMAND_KINDS: ReadonlySet<string> = new Set([
  'kitchen_take',
  'kitchen_move',
  'kitchen_return',
  'cook_recipe',
  'kitchen_deliver',
  'kitchen_gift',
  'bakery_personal_finish',
  'kitchen_visit',
]);
/** 结果未知 / 可重试 / 会话暂不可用：保留同一 commandId 待核对，不清 pending */
const RETAIN_PENDING_CODES: ReadonlySet<string> = new Set([
  'OFFLINE',
  'NETWORK_TIMEOUT',
  'UNKNOWN',
  'IN_FLIGHT',
  'TEMPORARY_UNAVAILABLE',
  'AUTH_REQUIRED',
  'SESSION_REVOKED',
  'CHARACTER_KICKED',
  'FORBIDDEN',
]);

/** 本页唯一待确认厨房写（单角色最多 1 条） */
interface PendingKitchenWrite {
  readonly accountId: string;
  readonly characterId: string;
  readonly commandId: string;
  /** 带 accessId 的完整请求命令精确 JSON 快照：重试字节一致才能命中服务端幂等重放 */
  readonly commandJson: string;
  readonly sessionId: string | null;
  readonly kind: string;
  readonly createdAt: number;
}

interface KitchenOwner {
  readonly accountId: string;
  readonly characterId: string;
  /** 账号 + 角色的稳定隔离键 */
  readonly key: string;
}

interface KitchenAccessEntry {
  readonly accessId: string;
  readonly mapId: KitchenAccessMapId;
  readonly generation: number;
}

// 按 Game 实例隔离内存镜像：页面内切换账号/角色用 owner.key 再隔离；刷新后由服务端恢复已确认业务
const pendingMemory = new WeakMap<Game, Map<string, PendingKitchenWrite>>();
const submissionInFlight = new WeakMap<Game, Map<string, Promise<EconomyGatewayResult>>>();
const accessMemory = new WeakMap<Game, Map<string, KitchenAccessEntry>>();
const accessEpoch = new WeakMap<Game, Map<string, number>>();
const enterInFlight = new WeakMap<Game, Map<string, Promise<EconomyGatewayResult>>>();

function nestedMap<K, V>(store: WeakMap<Game, Map<K, V>>, game: Game): Map<K, V> {
  let map = store.get(game);
  if (!map) {
    map = new Map<K, V>();
    store.set(game, map);
  }
  return map;
}

function ownerOf(game: Game): KitchenOwner | null {
  if (!game || !game.hasProfile) return null;
  const save = game.save;
  if (!save) return null;
  const accountId = game.account?.user?.id;
  const characterId = save.profile?.characterId;
  if (typeof accountId !== 'string' || !accountId || typeof characterId !== 'string' || !characterId) return null;
  return { accountId, characterId, key: `${accountId}\u0000${characterId}\u0000${game.sessionGeneration}` };
}

function failure(
  commandId: string,
  code: string,
  messageEn: string,
  messageZh: string,
  opts?: { retryable?: boolean; offline?: boolean; status?: number },
): GatewayFailure {
  return {
    ok: false,
    commandId,
    retryable: opts?.retryable ?? false,
    offline: opts?.offline ?? false,
    code,
    ...(opts?.status !== undefined ? { status: opts.status } : {}),
    messageEn,
    messageZh,
  };
}

function offlineFailure(commandId: string): GatewayFailure {
  return failure(commandId, 'OFFLINE', OFFLINE_BANNER_EN, OFFLINE_BANNER_ZH, { retryable: true, offline: true });
}

function readPendingFor(game: Game, owner: KitchenOwner): PendingKitchenWrite | null {
  return pendingMemory.get(game)?.get(owner.key) ?? null;
}

function storePendingFor(game: Game, owner: KitchenOwner, pending: PendingKitchenWrite): void {
  nestedMap(pendingMemory, game).set(owner.key, pending);
}

function clearPendingFor(game: Game, owner: KitchenOwner, commandId?: string): void {
  if (commandId && readPendingFor(game, owner)?.commandId !== commandId) return;
  pendingMemory.get(game)?.delete(owner.key);
}

export function clearKitchenSession(game: Game): void {
  for (const state of [pendingMemory, submissionInFlight, accessMemory, accessEpoch, enterInFlight]) state.delete(game);
}

function hasPendingFor(game: Game, owner: KitchenOwner): boolean {
  return readPendingFor(game, owner) !== null;
}

/** 是否有待核对的厨房权威写入（同步只读，用于按钮锁定 / Check result 状态） */
export function hasPendingKitchen(game: Game): boolean {
  const owner = ownerOf(game);
  if (!owner) return false;
  return hasPendingFor(game, owner) || Boolean(game.play?.waitingCook);
}

/** 当前待核对的厨房命令（调用方提交的形状，不含网关注入的 accessId）；没有则 null。面包房自由制作据此恢复待确认配方 */
export function pendingKitchenCommand(game: Game): KitchenSubmitCommand | null {
  const owner = ownerOf(game);
  if (!owner) return null;
  const pending = readPendingFor(game, owner);
  if (!pending) return null;
  try {
    const parsed = JSON.parse(pending.commandJson) as Record<string, unknown>;
    const copy = { ...parsed };
    delete copy.accessId;
    return copy as unknown as KitchenSubmitCommand;
  } catch {
    return null;
  }
}

function currentAccess(game: Game, owner: KitchenOwner): KitchenAccessEntry | null {
  const entry = accessMemory.get(game)?.get(owner.key);
  if (!entry) return null;
  return entry.generation === game.sessionGeneration ? entry : null;
}

function enterKey(game: Game, owner: KitchenOwner, mapId: KitchenAccessMapId): string {
  return `${owner.key}\u0000${mapId}\u0000${String(game.sessionGeneration)}`;
}

function dropAccessFor(game: Game, owner: KitchenOwner): void {
  accessMemory.get(game)?.delete(owner.key);
}

/** 取消 / 替换当前访问：递增 epoch，使仍在途的旧 enter 响应不会回写到本地 */
function bumpAccessEpoch(game: Game, owner: KitchenOwner): number {
  const epochs = nestedMap(accessEpoch, game);
  const next = (epochs.get(owner.key) ?? 0) + 1;
  epochs.set(owner.key, next);
  return next;
}

/**
 * 进入厨房 / 面包房 / 小镇随身赠送就绪后签发访问票据。
 * 同一角色同一地图的并发重复 enter 合并成一笔；新的 enter 会替换本地旧票据（服务端也会替换旧访问）。
 */
export async function enterKitchen(game: Game, mapId: KitchenAccessMapId): Promise<EconomyGatewayResult> {
  const commandId = makeId('kacc');
  const owner = ownerOf(game);
  if (!owner) return failure(commandId, 'NO_PROFILE', 'Open a character first.', '请先打开一个角色。');
  if (mapId !== 'home' && mapId !== 'bakery' && mapId !== 'town') {
    return failure(commandId, 'VALIDATION_FAILED', 'Invalid kitchen location.', '厨房地点不正确。');
  }
  if (!isEconomyOnline(game)) return offlineFailure(commandId);

  const enters = nestedMap(enterInFlight, game);
  const dedupeKey = enterKey(game, owner, mapId);
  const existing = enters.get(dedupeKey);
  if (existing) return existing;

  const generation = game.sessionGeneration;
  const epoch = bumpAccessEpoch(game, owner);
  dropAccessFor(game, owner);
  const command: EconomyCommandPayload = { kind: 'kitchen_access', op: 'enter', mapId };

  const promise = (async (): Promise<EconomyGatewayResult> => {
    const res = await economyGateway.submit(game, command, { commandId });
    if (!res.ok) return res;
    const accessId = kitchenAccessId(res.detail);
    if (!accessId) {
      return failure(commandId, 'UNKNOWN', 'The kitchen access was not issued. Please try again.', '厨房访问没有签发成功，请再试一次。', { retryable: true });
    }
    const nowOwner = ownerOf(game);
    if (
      nowOwner &&
      nowOwner.key === owner.key &&
      game.sessionGeneration === generation &&
      (accessEpoch.get(game)?.get(owner.key) ?? 0) === epoch
    ) {
      nestedMap(accessMemory, game).set(owner.key, { accessId, mapId, generation });
      if (mapId === 'home' && game.play) game.play.kitchen.accessId = accessId;
    }
    return res;
  })();
  enters.set(dedupeKey, promise);
  try {
    return await promise;
  } finally {
    if (enters.get(dedupeKey) === promise) enters.delete(dedupeKey);
  }
}

async function sendLeave(
  game: Game,
  owner: KitchenOwner,
  mapId: KitchenAccessMapId,
  accessId: string,
): Promise<void> {
  if (!isEconomyOnline(game)) return;
  const nowOwner = ownerOf(game);
  if (!nowOwner || nowOwner.key !== owner.key) return;
  const command: EconomyCommandPayload = { kind: 'kitchen_access', op: 'leave', mapId, accessId };
  try {
    await economyGateway.submit(game, command, { commandId: makeId('kacc') });
  } catch {
    /* 离场注销尽力而为：失败不阻塞离开场景，旧票据会过期或被下一次 enter 替换 */
  }
}

/**
 * 离开厨房 / 面包房 / 小镇随身赠送：只注销本地当前匹配该地图的 accessId；服务端也只注销完全匹配的票据，
 * 不会误伤已被新 enter 替换的访问。票据不匹配或本就不存在时静默完成。
 */
export async function leaveKitchen(game: Game, mapId: KitchenAccessMapId): Promise<void> {
  const owner = ownerOf(game);
  if (!owner || (mapId !== 'home' && mapId !== 'bakery' && mapId !== 'town')) return;
  const access = currentAccess(game, owner);
  if (!access || access.mapId !== mapId) {
    // 进入请求还在途时离开：等它返回拿到签发的 accessId 再注销，并阻止它写回本地
    const pendingEnter = nestedMap(enterInFlight, game).get(enterKey(game, owner, mapId));
    if (!pendingEnter) return;
    bumpAccessEpoch(game, owner);
    const res = await pendingEnter.catch(() => null);
    if (!res?.ok) return;
    const accessId = kitchenAccessId(res.detail);
    if (!accessId) return;
    await sendLeave(game, owner, mapId, accessId);
    return;
  }
  bumpAccessEpoch(game, owner);
  const entries = accessMemory.get(game);
  if (entries?.get(owner.key)?.accessId === access.accessId) entries.delete(owner.key);
  await sendLeave(game, owner, mapId, access.accessId);
}

function commandSessionId(command: unknown): string | null {
  if (!command || typeof command !== 'object') return null;
  const sessionId = (command as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

function shouldRetainPending(res: GatewayFailure): boolean {
  // SAVE_CONFLICT 是服务端明确未执行的 409（网关标了 retryable，但需要先刷新再放行新意图）
  if (res.code === 'SAVE_CONFLICT') return false;
  if (res.offline) return true;
  if (RETAIN_PENDING_CODES.has(res.code)) return true;
  return res.retryable;
}

async function refreshAfterConflict(game: Game, owner: KitchenOwner): Promise<boolean> {
  const nowOwner = ownerOf(game);
  if (!nowOwner || nowOwner.key !== owner.key || !isEconomyOnline(game)) return false;
  try {
    const latest = await economyGateway.refreshProjection(game);
    return Boolean(latest);
  } catch {
    return false;
  }
}

/** 按当前实际活动票据的地点判断能否提交该命令：town 只授权无 visitId 的随身赠送，bakery 只做店内自选甜品，其余只在小屋 */
function kitchenAccessAllowsCommand(command: KitchenSubmitCommand, mapId: KitchenAccessMapId): boolean {
  if (command.kind === 'bakery_personal_finish') return mapId === 'bakery';
  if (command.kind === 'kitchen_gift') {
    if (command.visitId !== undefined) return mapId === 'home';
    return mapId === 'home' || mapId === 'town';
  }
  return mapId === 'home';
}

/**
 * 提交一条厨房新命令（不含 accessId）：写前持久化唯一 pending，再复用经济网关提交。
 * 未决 / 在途 / 离线 / 无匹配访问票据 / 另一条经济命令正在提交时都不发新请求。
 */
export async function submitKitchen(game: Game, command: KitchenSubmitCommand): Promise<EconomyGatewayResult> {
  const commandId = makeId('kcmd');
  if (
    !command ||
    typeof command !== 'object' ||
    typeof (command as { kind?: unknown }).kind !== 'string' ||
    !KITCHEN_COMMAND_KINDS.has((command as { kind: string }).kind)
  ) {
    return failure(commandId, 'VALIDATION_FAILED', 'Invalid kitchen action.', '厨房操作不完整。');
  }
  const owner = ownerOf(game);
  if (!owner) return failure(commandId, 'NO_PROFILE', 'Open a character first.', '请先打开一个角色。');

  // 未决阻新：上一笔回执不确定时不允许另起厨房写入
  if (hasPendingFor(game, owner)) {
    return failure(commandId, 'KITCHEN_PENDING', 'Check the last kitchen result before continuing.', '上一笔厨房操作还没确认，请先核对结果。');
  }
  if (nestedMap(submissionInFlight, game).get(owner.key)) {
    return failure(commandId, 'KITCHEN_PENDING', 'Check the last kitchen result before continuing.', '上一笔厨房操作还没确认，请先核对结果。');
  }
  if (!isEconomyOnline(game)) return offlineFailure(commandId);
  if (economyGateway.isBusy(owner.characterId)) {
    return failure(commandId, 'IN_FLIGHT', 'Please wait a moment, finishing the last step…', '正在处理上一笔确认，请稍等一下哦…', { retryable: true });
  }

  const access = currentAccess(game, owner);
  if (!access || !kitchenAccessAllowsCommand(command, access.mapId)) {
    return failure(commandId, 'WRONG_PLACE', 'Kitchen access has expired. Enter the kitchen again.', '厨房访问已失效，请重新进入厨房。');
  }

  // 写前先固化请求快照（含 accessId）：重试复用同一 commandId 与同一 JSON 才能命中服务端幂等
  const fullCommand = {
    ...(command as Record<string, unknown>),
    accessId: access.accessId,
  } as unknown as KitchenAccessBearingCommand;
  const commandJson = JSON.stringify(fullCommand);
  const pending: PendingKitchenWrite = {
    accountId: owner.accountId,
    characterId: owner.characterId,
    commandId,
    commandJson,
    sessionId: commandSessionId(command),
    kind: command.kind,
    createdAt: Date.now(),
  };
  storePendingFor(game, owner, pending);
  return startSubmission(game, owner, pending);
}

/** 核对 / 重试唯一待确认厨房写入：沿用原 commandId 与原请求快照；同一角色一次在途只发一次 */
export async function retryKitchen(game: Game): Promise<EconomyGatewayResult> {
  const fallbackId = makeId('kcmd');
  const owner = ownerOf(game);
  if (!owner) return failure(fallbackId, 'NO_PROFILE', 'Open a character first.', '请先打开一个角色。');
  const pending = readPendingFor(game, owner);
  if (!pending) {
    return failure(fallbackId, 'NO_PENDING_KITCHEN', 'There is no kitchen result to check.', '没有需要核对的厨房操作。');
  }
  const existing = nestedMap(submissionInFlight, game).get(owner.key);
  if (existing) return existing;
  if (!isEconomyOnline(game)) return offlineFailure(pending.commandId);
  return startSubmission(game, owner, pending);
}

function startSubmission(
  game: Game,
  owner: KitchenOwner,
  pending: PendingKitchenWrite,
): Promise<EconomyGatewayResult> {
  const inFlight = nestedMap(submissionInFlight, game);
  const existing = inFlight.get(owner.key);
  if (existing) return existing;

  let storedCommand: KitchenAccessBearingCommand;
  try {
    storedCommand = JSON.parse(pending.commandJson) as KitchenAccessBearingCommand;
  } catch {
    clearPendingFor(game, owner, pending.commandId);
    return Promise.resolve(
      failure(pending.commandId, 'INVALID_PENDING', 'The saved kitchen action could not be read. Please try again.', '保存的厨房操作无法读取，请重新操作。'),
    );
  }

  const run = (async (): Promise<EconomyGatewayResult> => {
    let res: EconomyGatewayResult;
    try {
      res = await economyGateway.submit(game, storedCommand, {
        commandId: pending.commandId,
        timeoutMs: ECONOMY_REQUEST_TIMEOUT_MS,
      });
    } catch {
      res = failure(
        pending.commandId,
        'NETWORK_TIMEOUT',
        'Connection timed out. Tap Retry to safely check your transaction.',
        '网络有点慢，未收到服务器确认。点「重试」可安全核对，不会重复操作哦。',
        { retryable: true, offline: typeof navigator !== 'undefined' && navigator.onLine === false },
      );
    }
    if (res.ok) {
      // 个人烘焙的学习与任务由受信任的结算回执派生，客户端不重复提交 cook 事件。
      clearPendingFor(game, owner, pending.commandId);
      return res;
    }
    if (shouldRetainPending(res)) return res;

    // 服务端明确拒绝（零部分写入）：SAVE_CONFLICT 先刷新权威投影，再决定是否放行新意图
    if (res.code === 'SAVE_CONFLICT') {
      const refreshed = await refreshAfterConflict(game, owner);
      if (!refreshed) return res;
    } else if (res.status === 409 || res.code === 'WRONG_PLACE' || res.code === 'KITCHEN_STALE') {
      await refreshAfterConflict(game, owner);
    }
    clearPendingFor(game, owner, pending.commandId);
    return res;
  })();

  let wrapped: Promise<EconomyGatewayResult>;
  wrapped = run.finally(() => {
    const map = submissionInFlight.get(game);
    if (map?.get(owner.key) === wrapped) map.delete(owner.key);
  });
  inFlight.set(owner.key, wrapped);
  return wrapped;
}

