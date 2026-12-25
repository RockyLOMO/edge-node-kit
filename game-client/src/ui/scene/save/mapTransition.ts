import type { Game } from '../../../game';
import type { SceneId } from '../../../core/types';
import { clearPortalTransition, portalForDeparture } from '../../../core/scene/mapRegistry';
import { ApiError, NetworkError } from '../../../auth/api';
import type { PlaySession } from '../../../storage/save/playSession';
import type { TransitionRequest, TransitionResult } from '../../../../../shared/save/playProtocol';
import { openModal, toast } from '../../feedback';

interface Attempt { play: PlaySession; target: SceneId; controller: AbortController; sent?: TransitionRequest; unknown?: boolean; checking?: boolean }
const attempts = new WeakMap<Game, Attempt>();
const confirmed = new WeakMap<Game, { session: PlaySession; result: TransitionResult }>();
const failed = new WeakMap<Game, number>();

/** 在用户明确请求出门时显示一次。断网恢复仅恢复会话，不替用户选择目的地。 */
function offerRetry(game: Game, play: PlaySession, target: SceneId, message?: string): void {
  if (Date.now() - (failed.get(game) ?? 0) < 5000) return;
  failed.set(game, Date.now());
  openModal({
    title: 'Stay here / 先留在这里',
    content: message ?? (play.pump.frozen ? '角色需要重新登录，或已在其他页面打开。' : "Stay here until you're back online / 网络断开了，先在这里玩吧"),
    actions: [
      { label: 'Stay / 继续玩', variant: 'pink', onClick: () => clearPortalTransition() },
      ...(play.pump.frozen ? [] : [{ label: 'Retry / 重试', variant: 'cream' as const, onClick: () => {
        if (!play.current || game.play !== play) return;
        failed.delete(game);
        void play.pump.flush(true).then(() => { if (game.play === play) game.go(target); });
      } }]),
    ],
  });
}

function offerContinue(game: Game, attempt: Attempt, result: TransitionResult): void {
  if (!attempt.play.current || game.play !== attempt.play) return;
  confirmed.set(game, { session: attempt.play, result });
  openModal({
    title: 'Ready / 可以出发了',
    content: 'The next place is ready. / 已确认出门，点继续前往。',
    closable: false,
    actions: [{ label: 'Continue / 继续前往', variant: 'pink', onClick: () => {
      if (game.play === attempt.play) game.go(attempt.target);
    } }],
  });
}

async function resolveUnknown(game: Game, attempt: Attempt): Promise<void> {
  const { play, sent } = attempt;
  if (!sent || !play.current || !attempt.unknown || attempt.checking) return;
  attempt.checking = true;
  const api = game.account.api;
  const { transitionId: id, sessionId, writerEpoch } = sent;
  try {
    const found = await api.queryReceipts(play.id, [id]);
    if (!play.current || found.dataEpoch !== play.dataEpoch) return;
    const receipt = found.receipts.find(item => item.id === id);
    if (!receipt || receipt.status === 'pending') throw new NetworkError();
    if (receipt.status === 'not_found') {
      const cancelled = await api.cancelReceipt(play.id, { id, sessionId, writerEpoch });
      if (!play.current) return;
      if (cancelled.cancelled && !cancelled.alreadyExecuted) {
        play.lockTransition(false);
        attempts.delete(game);
        clearPortalTransition();
        return;
      }
      if (!cancelled.alreadyExecuted) throw new NetworkError();
    } else if (receipt.status !== 'applied') {
      play.lockTransition(false);
      attempts.delete(game);
      clearPortalTransition();
      return;
    }
    // 已查明执行成功，按原 ID 取同一回执及到达投影。只有用户点继续才交换场景。
    const result = await api.transition(play.id, sent);
    if (result.transitionId !== id || result.mapId !== attempt.target) throw new NetworkError();
    if (game.play === play) {
      attempts.delete(game);
      offerContinue(game, attempt, result);
    }
  } catch {
    if (!play.current || game.play !== play) return;
    openModal({
      title: 'Check the door / 确认出门结果',
      content: '还没有收到出门结果。可以先在这里练习，联网后再确认。',
      actions: [{ label: 'Stay / 留下', variant: 'cream' }, {
        label: 'Check / 再确认', variant: 'pink', onClick: () => { void resolveUnknown(game, attempt); },
      }],
    });
  } finally { attempt.checking = false; }
}

/** 路由、公共 Portal 和公交共用同一次预备与提交。只读预备期间原图仍然可用。 */
export async function changeMap(game: Game, to: SceneId, resources: () => Promise<void>, valid: () => boolean): Promise<boolean> {
  const play = game.play;
  if (!play) return false;
  if (play.mapId === to) { await resources(); return true; }
  const ready = confirmed.get(game);
  if (ready?.session === play) {
    if (to !== ready.result.mapId) return false;
    await resources();
    if (!valid() || game.play !== play) return false;
    play.enter(ready.result);
    game.save = play.model;
    confirmed.delete(game);
    return true;
  }
  const current = attempts.get(game);
  if (current?.play === play) {
    if (current.unknown) void resolveUnknown(game, current);
    return false;
  }
  const portalId = portalForDeparture(play.id, play.mapId, to);
  if (!portalId) { toast('Please go to the door. / 请先走到相应的门口。', 'gentle'); return false; }
  if (!play.online || !navigator.onLine) { offerRetry(game, play, to); return false; }
  const controller = new AbortController();
  const attempt: Attempt = { play, target: to, controller };
  attempts.set(game, attempt);
  const aborted = () => controller.signal.aborted || game.play !== play || !play.current || !valid();
  const dismiss = () => { if (!attempt.sent) controller.abort(); };
  const moveAway = (e: Event) => {
    if (e.target instanceof Element && e.target.closest('.game-stage')) dismiss();
  };
  const notice = window.setTimeout(() => {
    if (!aborted()) toast('Getting ready… / 正在准备…', 'info', 1600);
  }, 800);
  const longWait = window.setTimeout(() => {
    if (!aborted()) waiting = openModal({ title: 'Getting ready / 正在准备', content: '可以先留在这里继续玩。',
      actions: [{ label: 'Stay / 留下', variant: 'cream', onClick: dismiss }] });
  }, 3000);
  const timeout = window.setTimeout(dismiss, 8000);
  let waiting: ReturnType<typeof openModal> | undefined;
  window.addEventListener('pointerdown', moveAway, true);
  const endPreparation = () => {
    clearTimeout(notice); clearTimeout(longWait); clearTimeout(timeout);
    window.removeEventListener('pointerdown', moveAway, true);
    waiting?.close();
    waiting = undefined;
  };
  try {
    const api = game.account.api;
    const prepared = await Promise.race([
      Promise.all([api.prepareMap(play.id, to), play.pump.flush(), resources()]),
      new Promise<null>(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true })),
    ]);
    if (!prepared || aborted()) { clearPortalTransition(); return false; }
    const [target, drained] = prepared;
    if (!drained || target.characterId !== play.id || target.mapId !== to || target.dataEpoch !== play.dataEpoch || !target.prepTicket)
      throw new NetworkError();
    endPreparation();
    play.lockTransition(true);
    const result = await play.pump.exclusive(async () => {
      if (aborted() || play.queue.size) throw new NetworkError();
      attempt.sent = { ...play.authority(), transitionId: crypto.randomUUID(), fromMapId: play.mapId,
        toMapId: to, portalId, prepTicket: target.prepTicket };
      return api.transition(play.id, attempt.sent);
    });
    if (result.mapId !== to || result.transitionId !== attempt.sent?.transitionId) throw new NetworkError();
    if (aborted()) { attempts.delete(game); offerContinue(game, attempt, result); return false; }
    play.enter(result);
    game.save = play.model;
    return true;
  } catch (error) {
    if (!play.current || game.play !== play) return false;
    if (attempt.sent && (!(error instanceof ApiError) || error.status >= 500 || error.status === 429)) {
      attempt.unknown = true;
      await resolveUnknown(game, attempt);
      return false;
    }
    play.lockTransition(false);
    if (!aborted()) offerRetry(game, play, to, error instanceof ApiError ? error.message : undefined);
    return false;
  } finally {
    endPreparation();
    if (attempts.get(game) === attempt && (!attempt.sent || play.writable || !play.current)) attempts.delete(game);
  }
}
