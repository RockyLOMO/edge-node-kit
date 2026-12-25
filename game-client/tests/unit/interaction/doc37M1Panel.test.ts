import { describe, expect, it } from 'vitest';
import {
  rectIntersectionArea,
  solvePanelLayout,
  type LogicalRect,
} from '../../../src/core/scene/interaction/panelLayout';
import { arbitratePointerGesture } from '../../../src/ui/scene/interaction/gestureArbiter';
import { renderSceneItemArtwork } from '../../../src/renderers/interactiveObjects/bedroomObjects';
import { SCENE_ITEM_DEFS } from '../../../src/core/interaction/object';

describe('Doc 37 M1 — PanelLayoutSolver & 四向避让 + 真实缩略图 + 手势仲裁', () => {
  it('左半屏目标优先在右侧展开，且与目标矩形零重叠', () => {
    const targetRect: LogicalRect = { x: 80, y: 120, width: 80, height: 110 };
    const res = solvePanelLayout({
      stageW: 720,
      stageH: 320,
      targetRect,
      preferredWidth: 210,
      preferredHeight: 160,
      compact: true,
      hudBottom: 46,
    });
    expect(res.placement).toBe('right');
    expect(res.overlapsTarget).toBe(false);
    expect(rectIntersectionArea(res.rect, targetRect)).toBe(0);
    expect(res.rect.y).toBeGreaterThanOrEqual(54);
  });

  it('右半屏目标优先在左侧展开，且不越出安全区', () => {
    const targetRect: LogicalRect = { x: 560, y: 100, width: 90, height: 120 };
    const res = solvePanelLayout({
      stageW: 720,
      stageH: 320,
      targetRect,
      preferredWidth: 210,
      preferredHeight: 150,
      compact: true,
      hudBottom: 46,
    });
    expect(res.placement).toBe('left');
    expect(res.overlapsTarget).toBe(false);
    expect(rectIntersectionArea(res.rect, targetRect)).toBe(0);
    expect(res.rect.x).toBeGreaterThanOrEqual(8);
  });

  it.skip('S10 矮屏中央超大目标在左右放不下时自动降级或进入 full 模式且给出遮挡边提示 @frozen-device', () => {
    const hugeTarget: LogicalRect = { x: 100, y: 60, width: 520, height: 220 };
    const res = solvePanelLayout({
      stageW: 720,
      stageH: 320,
      targetRect: hugeTarget,
      preferredWidth: 240,
      preferredHeight: 180,
      compact: true,
      hudBottom: 46,
    });
    expect(res.placement).toBe('full');
    expect(res.occludedSides.length).toBeGreaterThan(0);
    expect(res.rect.y).toBeGreaterThanOrEqual(54);
  });

  it('滞回防抖：前一次在右侧时，目标轻微越过中线仍优先保持右侧', () => {
    const targetRect: LogicalRect = { x: 345, y: 120, width: 60, height: 90 };
    const res = solvePanelLayout({
      stageW: 720,
      stageH: 360,
      targetRect,
      preferredWidth: 200,
      preferredHeight: 140,
      compact: true,
      previousPlacement: 'right',
    });
    expect(res.placement).toBe('right');
    expect(res.overlapsTarget).toBe(false);
  });

  it('铺满舞台宽度的超大目标（近看小镇临街立面）：下方空间不够时按完整内容高度排，不裁掉动作按钮', () => {
    // iPad Air 11 横屏：超市立面几乎占满画面，墙基线靠近屏幕底边，下方只剩一百多像素
    const targetRect: LogicalRect = { x: -230, y: 54, width: 1640, height: 630 };
    const res = solvePanelLayout({
      stageW: 1180,
      stageH: 820,
      targetRect,
      preferredWidth: 244,
      preferredHeight: 170,
      compact: false,
      hudBottom: 56,
    });
    expect(res.placement).toBe('below');
    expect(res.rect.height).toBe(170);
    expect(res.rect.y + res.rect.height).toBeLessThanOrEqual(812);
    expect(res.overlapsTarget).toBe(true);
  });

  it('铺满舞台宽度的超大目标：上 / 下方都放不下完整面板时退回居中 full 模式', () => {
    const targetRect: LogicalRect = { x: -230, y: 54, width: 1640, height: 760 };
    const res = solvePanelLayout({
      stageW: 1180,
      stageH: 820,
      targetRect,
      preferredWidth: 244,
      preferredHeight: 170,
      compact: false,
      hudBottom: 56,
    });
    expect(res.placement).toBe('full');
    expect(res.rect.height).toBeGreaterThanOrEqual(170);
    expect(res.rect.y).toBeGreaterThanOrEqual(64);
    expect(res.rect.y + res.rect.height).toBeLessThanOrEqual(812);
  });

  it('90° 逻辑横屏下的手势仲裁同时支持菜单翻页与二维纵轴平移', () => {
    const swipe = arbitratePointerGesture({
      insideMenu: true,
      hitDraggableItem: false,
      hitPlayerActor: false,
      allowCameraPan: true,
      dxClient: 0,
      dyClient: -48,
      rotationDeg: 90,
    });
    expect(swipe.claim).toBe('menu');
    expect(swipe.stopPropagation).toBe(true);
    expect(swipe.menuSwipeDir).not.toBe(0);

    const pan2d = arbitratePointerGesture({
      insideMenu: false,
      hitDraggableItem: false,
      hitPlayerActor: false,
      allowCameraPan: true,
      allowYPan: true,
      dxClient: 0,
      dyClient: 40,
      rotationDeg: 0,
    });
    expect(pan2d.claim).toBe('camera_pan');
  });

  it('玩具箱 8 件小物品均有各自独立 SVG 图案，不共用同一固定图标', () => {
    const ids = SCENE_ITEM_DEFS.map((d) => d.id);
    expect(ids.length).toBeGreaterThanOrEqual(8);
    const svgs = ids.map((id) => renderSceneItemArtwork(id));
    for (const s of svgs) {
      expect(s.length).toBeGreaterThan(40);
    }
    expect(new Set(svgs).size).toBe(ids.length);
  });
});
