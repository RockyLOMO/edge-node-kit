import { describe, expect, it } from 'vitest';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { pixiHumanArtEligible, pixiArmSwingScaleOf, pixiHeadingDegOfFacing, resolvePixiWalkersDefault } from '../../../src/ui/scene/actor/pixiWalkerPolicy';
import type { HumanActorArt } from '../../../src/ui/scene/actor/worldActorNode';
import type { ActorGaitState } from '../../../src/core/scene/movement/actorMotion';

const baseArt: HumanActorArt = {
  look: { appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit: { ...DEFAULT_OUTFIT } },
};

const walkGait: ActorGaitState = { kind: 'walk', phase: 0.25, blend: 1 };

describe('实景 Pixi 2.5D 人物行走策略', () => {
  it('默认开启规则：真人浏览器开、自动化与单测关，URL 显式参数优先', () => {
    const base = { isVitest: false, hasBrowserDom: true, hasWebGL: true, webdriver: false, search: '' };
    expect(resolvePixiWalkersDefault(base)).toBe(true);
    expect(resolvePixiWalkersDefault({ ...base, webdriver: true })).toBe(false);
    expect(resolvePixiWalkersDefault({ ...base, webdriver: true, search: '?pixiWalk=1' })).toBe(true);
    expect(resolvePixiWalkersDefault({ ...base, search: '?pixiWalk=0' })).toBe(false);
    expect(resolvePixiWalkersDefault({ ...base, isVitest: true })).toBe(false);
    expect(resolvePixiWalkersDefault({ ...base, hasWebGL: false })).toBe(false);
    expect(resolvePixiWalkersDefault({ ...base, explicit: false })).toBe(false);
    expect(resolvePixiWalkersDefault({ ...base, webdriver: true, explicit: true })).toBe(true);
  });

  it('四向朝向角与 Lab 同源：down=0、right=90、up=180、left=-90', () => {
    expect(pixiHeadingDegOfFacing('down')).toBe(0);
    expect(pixiHeadingDegOfFacing('right')).toBe(90);
    expect(pixiHeadingDegOfFacing('up')).toBe(180);
    expect(pixiHeadingDegOfFacing('left')).toBe(-90);
  });

  it('普通站立走跑跳与制服/背包含手提包启用 Pixi；坐姿、手势、推车道具、手持特殊物、货筐、徽章与动作动画回退 SVG', () => {
    expect(pixiHumanArtEligible(baseArt, walkGait)).toBe(true);
    expect(pixiHumanArtEligible({ ...baseArt, uniform: 'supermarket' }, { kind: 'run', phase: 0.1, blend: 1 })).toBe(true);
    expect(pixiHumanArtEligible(baseArt, { kind: 'skip', phase: 0.6, blend: 1 })).toBe(true);

    expect(pixiHumanArtEligible(null, walkGait)).toBe(false);
    expect(pixiHumanArtEligible(baseArt, null)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, seated: true }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, gesture: 'wave' }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, prop: 'trolley' }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, prop: 'box' }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, handItems: { left: 'umbrella_basic' } }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, cargoSkus: ['item_a'] }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible({ ...baseArt, badge: 'bag-in-cart' }, walkGait)).toBe(false);
    expect(pixiHumanArtEligible(baseArt, { ...walkGait, swimming: true })).toBe(false);
    expect(pixiHumanArtEligible(baseArt, { ...walkGait, actionAnim: 'water' })).toBe(false);
  });

  it('包具手臂摆幅与 Lab 一致：手提包侧 0.32、手持侧 0.2、空手侧 1', () => {
    expect(pixiArmSwingScaleOf(baseArt)).toEqual({ left: 1, right: 1 });
    const withBags: HumanActorArt = {
      ...baseArt,
      equippedBags: { rightHandBag: { instanceId: 'b1', defId: 'carry.handbag.small', skinId: 'pink' } },
    };
    expect(pixiArmSwingScaleOf(withBags)).toEqual({ left: 1, right: 0.32 });
  });
});
