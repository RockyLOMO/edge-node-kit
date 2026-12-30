/**
 * 实景 Pixi 2.5D 人物行走策略（纯函数，零 Pixi/DOM 依赖，供 SceneRenderer、worldActorNode 与单测共用单一规则源）。
 *
 * 范围与回退（不丢造型、不丢手势）：
 * - 启用 Pixi：四向站立的普通行走 / 跑步 / 蹦跳（`gait` 非空、无坐姿/推车抱箱道具/手势/货筐/胸标/手持特殊物/游泳/动作动画），
 *   外观覆盖玩家与居民的体型预设、制服、背包含提手包；包具手臂摆幅沿用 Lab 的同一比例（手提包 0.32、手持 0.2）。
 * - 自动回退 SVG：坐姿、真实手势（wave/steer/tap_card 等）、推车/纸箱/托盘道具、特殊手持物、洗澡/游泳等，
 *   保留原 `renderCharacterSVG` / `renderCharacter4DirInner` 与 `ActorGaitRig` 画面，绝不丢道具或画错姿势。
 * - 默认开关：单测（VITEST）与 Playwright 自动化（navigator.webdriver）默认关闭保持确定性 SVG；
 *   真人浏览器默认开启；URL `?pixiWalk=1` 或 `?pixiWalk=0` 可显式强制开/关。
 */
import { REDUCED_MOTION_GAIT_SCALE } from '../../../core/scene/movement/gait';
import { HUMAN_BODY_PROFILES, type CharacterRenderOptions, type CharacterRigPartSources } from '../../../renderers/actor/character';
import type { BodyType, FacingDir } from '../../../core/types';
import type { ActorGaitState } from '../../../core/scene/movement/actorMotion';
import { humanActorArtKey, type HumanActorArt } from './worldActorNode';

/** 离屏网格单角色槽像素尺寸与脚底落点（留出头顶与脚下余量，不裁头发/包具/鞋） */
export const PIXI_WALKER_CELL_W = 256;
export const PIXI_WALKER_CELL_H = 360;
export const PIXI_WALKER_FOOT_Y = 336;

/** 与 Lab `motionLab.ts` 的 `headingDegOfDir` 完全一致的四向三维朝向角（度） */
export function pixiHeadingDegOfFacing(facing: FacingDir): number {
  return facing === 'down' ? 0 : facing === 'right' ? 90 : facing === 'up' ? 180 : -90;
}

/** 判断一个人类角色的当前外观与步态是否可用 Pixi 2.5D 渲染（不满足则调用方走原 SVG） */
export function pixiHumanArtEligible(art: HumanActorArt | null | undefined, gait: ActorGaitState | null | undefined): boolean {
  if (!art || !gait) return false;
  if (gait.swimming || gait.actionAnim) return false;
  if (art.seated) return false;
  if (art.prop && art.prop !== 'none') return false;
  if (art.gesture) return false;
  if ((art.cargoSkus && art.cargoSkus.length > 0) || art.badge) return false;
  if (art.handItems?.left || art.handItems?.right) return false;
  return true;
}

/** 手提包 / 手持物那只手臂摆幅减半（与 Lab motionLab 同一公式） */
export function pixiArmSwingScaleOf(art: HumanActorArt): { readonly left: number; readonly right: number } {
  const bags = art.equippedBags;
  return {
    left: bags?.leftHandBag ? 0.32 : bags?.leftHandheldId ? 0.2 : 1,
    right: bags?.rightHandBag ? 0.32 : bags?.rightHandheldId ? 0.2 : 1,
  };
}

export interface PixiRigRenderSpec {
  readonly bundleKey: string;
  readonly bundle: CharacterRigPartSources;
  readonly bodyType: BodyType;
  readonly armSwingScale: { readonly left: number; readonly right: number };
}

/** 按唯一外观键缓存的部件源构造器（纯计算；由 `ScenePixiWalkerRenderer` 持有有界 LRU Map 使用） */
export function buildPixiRigRenderSpec(art: HumanActorArt, buildBundle: (look: HumanActorArt['look'], opts: Omit<CharacterRenderOptions, 'facing' | 'pose' | 'floorSit' | 'still'>) => CharacterRigPartSources): PixiRigRenderSpec {
  const opts: Omit<CharacterRenderOptions, 'facing' | 'pose' | 'floorSit' | 'still'> = { expression: 'smile' };
  if (art.bodyProfile && HUMAN_BODY_PROFILES[art.bodyProfile]) opts.bodyProfile = art.bodyProfile;
  if (art.uniform) opts.uniform = art.uniform;
  if (art.equippedBags) opts.equippedBags = art.equippedBags;
  const bundle = buildBundle(art.look, opts);
  const bodyType: BodyType = art.look?.appearance?.bodyType
    ?? (opts.bodyProfile ? HUMAN_BODY_PROFILES[opts.bodyProfile]?.defaultBodyType : undefined)
    ?? 'girl';
  return {
    bundleKey: humanActorArtKey(art),
    bundle,
    bodyType,
    armSwingScale: pixiArmSwingScaleOf(art),
  };
}

/** 解析 SceneRenderer 的 Pixi 实景默认开关（纯参数注入便于单测） */
export function resolvePixiWalkersDefault(opts: {
  explicit?: boolean;
  isVitest: boolean;
  hasBrowserDom: boolean;
  hasWebGL: boolean;
  webdriver: boolean;
  search: string;
}): boolean {
  if (typeof opts.explicit === 'boolean') return opts.explicit;
  if (opts.isVitest || !opts.hasBrowserDom || !opts.hasWebGL) return false;
  const q = new URLSearchParams(opts.search).get('pixiWalk');
  if (q === '1' || q === 'true' || q === 'on') return true;
  if (q === '0' || q === 'false' || q === 'off') return false;
  return !opts.webdriver;
}

export const PIXI_WALKER_MOTION_SCALE_REDUCED = REDUCED_MOTION_GAIT_SCALE;
