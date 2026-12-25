/**
 * 共享人类角色渲染入口：把外观（core/humanLooks.ts 的唯一来源）交给纸娃娃管线
 * renderCharacter4DirInner / renderCharacterSVG 画出来，保持与小屋一致的世界尺度和四向动画。
 *
 * - 实名居民：`npc:<居民 ID>`（或历史职员预设别名，如 bank_guard → owen），外观来自 npcs.json；
 * - 匿名来客：citizen_* 预设，覆盖全部 6 种人体体型；
 * - 这个文件只负责「外观 → SVG」，不再自己维护一份造型表。
 */
import type { Content } from '../../core/content';
import type { FacingDir, HumanBodyProfileId, Look, NpcUniform } from '../../core/types';
import {
  renderCharacter4DirInner,
  renderCharacterSVG,
  type ActorGesture,
  type CharacterProp,
  type CharacterRenderOptions,
} from './character';
import type { CharacterEquippedBagsView } from '../inventory/bagArt';
import { CITIZEN_PRESETS, humanPresetLook, type HumanPresetLook } from '../../core/actor/humanLooks';

export type { HumanPresetLook } from '../../core/actor/humanLooks';
export { ALL_HUMAN_BODY_PROFILES, SIX_CITIZEN_PRESET_IDS, humanPresetLook, residentLook } from '../../core/actor/humanLooks';

/** 匿名来客预设（实名居民不在里面：它们的外观在 npcs.json） */
export const HUMAN_PRESETS: Readonly<Record<string, HumanPresetLook>> = CITIZEN_PRESETS;

export interface HumanPresetRenderOptions {
  pose?: CharacterRenderOptions['pose'];
  expression?: CharacterRenderOptions['expression'];
  facing?: FacingDir;
  prop?: CharacterProp;
  gesture?: ActorGesture;
  equippedBags?: CharacterEquippedBagsView;
  uniformOverride?: NpcUniform;
  still?: boolean;
}

/** 取外观：未知预设返回 null，调用方不得悄悄换一个人顶上 */
export function getHumanPreset(content: Content, presetId: string): HumanPresetLook | null {
  return humanPresetLook(content, presetId);
}

/** 渲染四向人物内嵌 SVG（用于与小屋同尺度的实时沉浸地图） */
export function renderHumanPreset4Dir(content: Content, presetId: string, opts: HumanPresetRenderOptions = {}): string {
  const preset = humanPresetLook(content, presetId);
  if (!preset) return '';
  return renderCharacter4DirInner(preset.look, content, {
    pose: opts.pose ?? 'stand',
    expression: opts.expression ?? 'smile',
    bodyProfile: preset.bodyProfile as HumanBodyProfileId,
    uniform: opts.uniformOverride ?? preset.uniform,
    prop: opts.prop,
    gesture: opts.gesture,
    equippedBags: opts.equippedBags,
  });
}

/** 渲染独立单向人物 SVG（用于目录、对话、预览） */
export function renderHumanPresetSVG(
  content: Content,
  presetId: string,
  opts: HumanPresetRenderOptions = {},
): string {
  const preset = humanPresetLook(content, presetId);
  if (!preset) return '';
  return renderCharacterSVG(preset.look, content, {
    facing: opts.facing ?? 'down',
    pose: opts.pose ?? 'stand',
    expression: opts.expression ?? 'smile',
    bodyProfile: preset.bodyProfile as HumanBodyProfileId,
    uniform: opts.uniformOverride ?? preset.uniform,
    prop: opts.prop,
    gesture: opts.gesture,
    still: opts.still,
  });
}

/** 实名居民在某个时刻的造型（在班时穿制服，下班恢复自己的衣服） */
export function residentOutfit(preset: HumanPresetLook, onDuty: boolean): NpcUniform | undefined {
  return onDuty ? preset.uniform : undefined;
}

export type { Look };
