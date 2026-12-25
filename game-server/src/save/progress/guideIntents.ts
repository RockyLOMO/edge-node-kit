/**
 * 70 号 T1：手机引导短信已读 → 真实任务对话进度（messageRead）的服务端权威规则。
 *
 * - 只接受当前账号/当前角色在 `phone_messages` 中真实存在、归属一致且 `read_at` 非空的短信；
 * - 客户端提交的 guideStepKey 一律不读不信任，只使用 DB 行里的 sender_id / guide_step_key；
 * - 仅镇长克莱尔（claire）的欢迎引导（welcome）在首次处理时记永久消息/引导标记、
 *   以真实 `talk claire` 事件推进任务并由 settle 结算，重复提交幂等不再重复加好感或推进；
 * - 克莱尔银行小贴士（bank_intro）同样是合法可读引导短信，只记自己的幂等 `msg_read:<id>` /
 *   `guide_step:bank_intro` 标记，不触发说话、不推进欢迎/任务、不发奖励、不改经济；
 * - 其余引导短信或未读/非本人消息拒绝，绝不凭客户端字段伪造任务完成或奖励。
 */
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { gameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import type { ProgressIntentContext } from './eventIntents.ts';
import { applyEvent, settle } from './quests.ts';
import { assertSaveShape, type AnyRecord } from './state.ts';

const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WELCOME_SENDER_ID = 'claire';
const WELCOME_GUIDE_STEP_KEY = 'welcome';
const BANK_INTRO_GUIDE_STEP_KEY = 'bank_intro';
const CLAIRE_GUIDE_STEP_KEYS = new Set<string>([WELCOME_GUIDE_STEP_KEY, BANK_INTRO_GUIDE_STEP_KEY]);

function invalid(reason: string): never {
  throw new ProgressIntentError(INVALID_ACTION, reason);
}

export function applyGuideIntent(
  save: AnyRecord,
  action: ProgressIntent,
  _currentMap: string,
  now: number,
  context?: ProgressIntentContext,
): boolean {
  switch (action.type) {
    case 'messageRead': {
      assertSaveShape(save, now);
      if (typeof action.messageId !== 'string' || !MESSAGE_ID_RE.test(action.messageId)) {
        invalid('消息编号不合法');
      }
      const loader = context?.loadReadGuideMessage;
      if (!loader) invalid('当前无法在服务端核实这条短信的已读状态');
      const record = loader(action.messageId);
      if (!record || record.id !== action.messageId) invalid('找不到这条已读短信');
      if (typeof record.readAt !== 'string' || !record.readAt) invalid('请先在手机上点开阅读这条短信');
      if (
        record.senderId !== WELCOME_SENDER_ID ||
        typeof record.guideStepKey !== 'string' ||
        !CLAIRE_GUIDE_STEP_KEYS.has(record.guideStepKey)
      ) {
        invalid('这条短信不是可推进的新手引导');
      }
      const content = gameContent();
      if (!content.npcs.has(record.senderId)) invalid('引导居民不在服务端目录中');

      const readKey = `msg_read:${action.messageId}`;
      if (save.progress.storyFlags[readKey] === true) return true;

      save.progress.storyFlags[readKey] = true;
      save.progress.storyFlags[`guide_step:${record.guideStepKey}`] = true;
      if (record.guideStepKey === WELCOME_GUIDE_STEP_KEY) {
        save.progress.storyFlags['star_phone_welcomed'] = true;
        applyEvent(save, { type: 'talk', npc: record.senderId }, content, now);
        settle(save, content, now);
      }
      return true;
    }

    default:
      return false;
  }
}
