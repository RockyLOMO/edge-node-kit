/**
 * 70 号 T11：可核实的故事 / 走秀事件意图（talk / find / interact / catwalk）服务端权威处理。
 *
 * 与 game-client/src/core/rules.ts::applyEvent 同口径，但只信任服务端内容目录与当前角色存档：
 * - talk 只接受目录内居民，推进好感与任务；
 * - find 只接受目录内发现且地点与当前地图一致，发现奖励由 applyEvent 的 discovered 与永久幂等键去重；
 * - interact 只接受 shared/education/questRules.ts 显式登记白名单里的互动/观察键，且必须匹配登记的地图白名单
 *   （绝不因某模板出现该字符串就放行；睡眠仅限 home，新观察键仅限其登记的地图；
 *   target 为 light 的灯光键不再接受 plain event 提交，只由 actionService 在真实灯光变化时内部产生）；
 * - catwalk 仅限 boutique，主题必须来自 scenes.json 的 fashionThemes，并用当前真实穿搭重新核对主题标签数，
 *   不信任客户端自报结果；完成奖励由 claimedEventIds quest:<questId> 只发一次。
 */
import type { FashionPiece } from '../../../../shared/actor/fashionDesign.ts';
import { interactFactAllowedInMap, interactFactRegistration } from '../../../../shared/education/questRules.ts';
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { contentFashionTheme, gameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { fashionThemeMatchCount } from './fashionAuth.ts';
import { applyEvent, settle } from './quests.ts';
import { assertSaveShape, isRecord, type AnyRecord } from './state.ts';

export interface ProgressIntentContext {
  /** 仅在当前穿搭含 `fashion_*` 作品引用时按需读取本角色权威作品集；无可用连接时返回 null。 */
  readonly loadFashionPieces?: () => readonly FashionPiece[] | null;
  /**
   * 按当前账号与角色只读查询 `phone_messages` 中已读的引导短信（服务端 DB 证据）。
   * 仅用于 messageRead 核验消息归属、已读状态与真实 guide_step_key；无连接时返回 null。
   */
  readonly loadReadGuideMessage?: (messageId: string) => {
    readonly id: string;
    readonly senderId: string;
    readonly guideStepKey: string | null;
    readonly readAt: string | null;
  } | null;
}

function invalid(message: string): never {
  throw new ProgressIntentError(INVALID_ACTION, message);
}

export function applyEventIntent(
  save: AnyRecord,
  action: Extract<ProgressIntent, { type: 'event' }>,
  currentMap: string,
  now: number,
  context?: ProgressIntentContext,
): boolean {
  assertSaveShape(save, now);
  const content = gameContent();
  const event = action.event;
  let normalized: AnyRecord;

  switch (event.type) {
    case 'talk': {
      if (!content.npcs.has(event.npc)) invalid('未知的居民，无法记录对话');
      normalized = { type: 'talk', npc: event.npc };
      break;
    }
    case 'find': {
      const def = content.discoveries.find((item) => item && item.id === event.discovery);
      if (!def) invalid('未知的寻找发现');
      if (typeof def.scene === 'string' && def.scene && def.scene !== currentMap) {
        invalid('只能在实际所在地图记录这个发现');
      }
      normalized = { type: 'find', discovery: event.discovery };
      break;
    }
    case 'interact': {
      const registration = interactFactRegistration(event.key);
      if (!registration) invalid('这个互动还没有登记');
      // 74 号 A13：灯光键（light:on / light:off，共享登记 target === 'light'）只能来自服务端核实的真实灯具开关变化，
      // 防止客户端直接发送 {type:'interact',key:'light:on'/'light:off'} 伪造灯光任务进度。
      if (registration.target === 'light') invalid('灯光互动只能由真实的灯具开关变化产生');
      if (!interactFactAllowedInMap(event.key, currentMap)) {
        const homeOnly = registration.maps !== '*' && registration.maps.length === 1 && registration.maps[0] === 'home';
        invalid(homeOnly ? '灯光和睡眠互动只能在小屋完成' : '只能在对应场景完成这个互动');
      }
      normalized = { type: 'interact', key: event.key };
      break;
    }
    case 'catwalk': {
      if (currentMap !== 'boutique') invalid('时装秀只能在星光时尚馆举行');
      const theme = contentFashionTheme(content, event.theme);
      if (!theme) invalid('未知的时装秀主题');
      const need = Number.isInteger(Number(theme.need)) && Number(theme.need) > 0 ? Number(theme.need) : 2;
      const themeTags = Array.isArray(theme.tags)
        ? theme.tags.filter((tag: unknown): tag is string => typeof tag === 'string' && tag.length > 0)
        : [];
      const profile = isRecord(save.profile) ? save.profile : {};
      const outfit = isRecord(profile.outfit) ? profile.outfit : {};
      const ownerId = typeof profile.characterId === 'string' ? profile.characterId : '';
      const needsPieces = Object.values(outfit).some((value) => typeof value === 'string' && value.startsWith('fashion_'));
      const pieces = needsPieces ? (context?.loadFashionPieces?.() ?? null) : null;
      const count = fashionThemeMatchCount(outfit, themeTags, content, ownerId, pieces);
      if (count < need) invalid(`当前穿搭还没有达到「${String(theme.name ?? event.theme)}」主题要求`);
      normalized = { type: 'catwalk', theme: event.theme };
      break;
    }
    default:
      invalid('未知的事件类型');
  }

  applyEvent(save, normalized, content, now, undefined, currentMap);
  settle(save, content, now, undefined, currentMap);
  return true;
}
