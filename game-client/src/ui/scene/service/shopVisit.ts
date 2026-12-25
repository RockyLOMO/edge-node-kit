/**
 * 进店 / 出店登记（41 号 §5.2「打烊不可仅靠 UI 隐藏入口」+ 43 号 §11.5 业务记录 + 59 号 §5.2）：
 * 场景挂载时向服务端登记一次来访，离开时注销；服务端只在营业时间内登记有效来访，
 * 打烊后的新经济业务没有有效来访就会被拒绝。响应带服务器时间和这家店进行中的业务，
 * 客户端以服务端返回的记录为准（顺带校准统一现实时钟）。
 * 断网时登记失败不阻塞非经济互动；恢复联网后自动补登记并取回真实状态。
 *
 * 59 号：四个营业地点（ShopId）都从这里登记。每次登记都绑定发起时的营业会话（账号 | 角色 | 会话实例）：
 * 切换角色 / 退出登录 / 被接管结束了那次会话，它的回调和监听立刻撤掉，迟到的答复不会再回调到场景里；
 * 旧场景卸载时的离店登记不会注销同一位角色新会话的来访，也不碰新角色的任何记录。
 * 59 号（补充 1）：场景把它的服务宿主（SceneServiceHost）随登记一起交进来（serviceHost），每一份登记答复都由营业会话
 * 层交给宿主——校准服务端墙钟、恢复本店未结的工单（activeTasks）；宿主随这次登记绑定到会话上，会话结束时由会话层
 * 通知它按 takeover 释放。
 * 这里不做一键传送，也不让人物自动走路：只做登记。
 */
import type { Game } from '../../../game';
import type { SceneScope } from '../../scope';
import type { ShopOperationDto } from '../../../../../shared/protocol';
import type { ShopId } from '../../../../../shared/clock/worldSchedule';
import {
  activeShopSession,
  bindServiceHost,
  endShopSession,
  handVisitToServiceHost,
  isShopSessionCurrent,
  onShopSessionEnd,
  rememberOperation,
  shopSessionOf,
  shopVisitRequest,
  type ShopServiceHost,
} from './shopOperation';

export interface ShopVisitHooks {
  /** 进店登记的答复回来时（以及重连补登记后）通知这家店进行中的业务；这次登记的会话结束后不再回调 */
  onOperation?: (op: ShopOperationDto | null) => void;
  /** 每次真实入场只通知一次，重连及恢复工单沿用当次会话。 */
  onRegistered?: (sessionInstance: number) => (() => void) | void;
  /**
   * 这家店的服务宿主（59 号补充 1）：每份登记答复交给它校准服务端墙钟、恢复本店未结的工单；
   * 这次登记的会话结束（切换 / 退出 / 被接管）时它收到 close('takeover')。省略 = 这家店还没有接到运行层上。
   */
  serviceHost?: ShopServiceHost;
}

export function registerShopVisit(
  game: Game,
  scope: SceneScope,
  shopId: ShopId,
  opts?: ShopVisitHooks,
): void {
  if (!game.hasProfile) return;
  const play = game.play;
  // 这次登记属于发起时的那个会话实例：之后换人（切换 / 退出 / 接管）就作废
  const ref = shopSessionOf(game);
  const characterId = ref.characterId;
  let left = false;
  let wasOnline = true;
  let registered = false;
  let leaveRegistration: (() => void) | void;
  /** 场景还在、这位角色的会话也没换人，答复才算数 */
  const live = (): boolean => !left && isShopSessionCurrent(ref);
  // 服务宿主绑到这次会话上（业务登记 / 查询的答复也经会话层交给它）；场景卸载时解绑
  if (opts?.serviceHost) scope.own(bindServiceHost(ref, shopId, opts.serviceHost));
  const register = (): void => {
    void game.account.api
      .recordShopVisit(characterId, shopVisitRequest(shopId, 'enter'))
      .then((dto) => {
        if (!live()) return;
        rememberOperation(characterId, shopId, dto.operation);
        // 59 号补充 1：答复里的服务端时刻与这位角色未结的工单交给这家店的宿主（没有绑定就不做任何事）
        handVisitToServiceHost(characterId, shopId, dto);
        opts?.onOperation?.(dto.operation ?? null);
        if (!registered && dto.visitValid) {
          registered = true;
          leaveRegistration = opts?.onRegistered?.(ref.instance);
        }
      })
      .catch(() => undefined);
  };
  register();
  // 重连后先向服务端取真实状态，不凭本地标记补发
  const unsubscribe = play?.subscribe(() => {
    const state = play.pump.connection;
    if (state === 'revoked') {
      // 被接管：这位角色的营业会话到此为止（缓存、回调都清掉），不再补登记
      wasOnline = false;
      if (live()) endShopSession(characterId, 'revoked');
      return;
    }
    const online = state === 'online';
    if (online && !wasOnline && live()) register();
    wasOnline = online;
  });
  const detach = (): void => {
    unsubscribe?.();
    leaveRegistration?.();
    leaveRegistration = undefined;
  };
  // 会话结束（切换角色 / 退出 / 被接管）：立刻撤掉这次登记留着的监听，不等场景卸载
  const offEnd = onShopSessionEnd(ref, detach);
  scope.own(() => {
    if (left) return;
    left = true;
    detach();
    offEnd();
    const current = isShopSessionCurrent(ref);
    if (current) rememberOperation(characterId, shopId, null);
    // 会话已经结束、且这位角色没有更新的会话：照旧替这位角色向服务端注销来访。
    // 这位角色已经重新进了店（新会话）：旧场景的离店不能注销新会话的来访
    if (current || activeShopSession(characterId) === null) {
      void game.account.api.recordShopVisit(characterId, shopVisitRequest(shopId, 'exit')).catch(() => undefined);
    }
  });
}
