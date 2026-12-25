import type { EconomyProjectionDto } from '../../../shared/protocol';
import type { Game } from '../game';

/** 发出任何异步请求前锁定账号、角色和本页会话，旧响应不得写入新角色。 */
export function beginReceipt(game: Game) {
  const play = game.play;
  const owner = game.account.user?.id;
  const current = () => !!play && game.play === play && play.current && !play.pump.frozen && game.account.user?.id === owner;
  return {
    current,
    async apply(projection: EconomyProjectionDto): Promise<boolean> {
      if (!play || !current()) return false;
      return await play.acceptEconomy(projection) && current();
    },
  };
}
