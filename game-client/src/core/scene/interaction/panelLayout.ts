/**
 * 统一交互面板四向自适应避让布局求解器（纯计算，零 DOM 依赖，可直接单测）。
 *
 * 遵循 Doc 37 §2.1 & 用户批准补充项 #4：
 * - 以目标实体真实逻辑矩形（targetRect）为约束，绝不用单点 anchor 覆盖本体；
 * - 按 right / left / below / above 顺序评分：优先目标反侧与左右侧（保留动作视线），
 *   严格排除覆盖 targetRect 的候选；
 * - 支持上一帧放置方向滞回（hysteresis），镜头微移或动画波动时不来回抖动；
 * - 空间不足时依次降级：缩减每页项数 / 切换单双列 / 隐藏次要中文 → 兜底完整面板（full）；
 * - 计算被面板遮挡的边缘导航槽位（occludedSides），供 S10 矮屏临时隐藏对应侧边缘导航，
 *   关闭面板后立刻恢复。
 */

export interface LogicalRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SafeInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export type PanelPlacement = 'right' | 'left' | 'below' | 'above' | 'full';

export type OccludedSide = 'left' | 'right' | 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';

export interface PanelLayoutInput {
  readonly stageW: number;
  readonly stageH: number;
  readonly safeInsets?: SafeInsets;
  /** 顶部全局 HUD 底部边界（逻辑 px），保证面板不压住 HUD */
  readonly hudBottom?: number;
  /** 目标实体在逻辑视口内的实际可见矩形 */
  readonly targetRect: LogicalRect;
  /** 可选：执行者（主角/宠物/NPC）与动作保护区，尽量不遮挡动作过程 */
  readonly actorRect?: LogicalRect;
  /** 可选：其他需要尽量避开的区域（工具按钮等） */
  readonly avoidRects?: readonly LogicalRect[];
  /** Optional speech cannot cover the listener or nearby faces. Other menus keep soft scoring. */
  readonly strictAvoidance?: boolean;
  /** 面板期望内容尺寸 */
  readonly preferredWidth: number;
  readonly preferredHeight: number;
  /** 可选：复杂面板在空白充足时主动扩张到的理想宽高上限（Doc 38 M2 §4.1） */
  readonly expandWidth?: number;
  readonly expandHeight?: number;
  /** 面板最小可读尺寸（保持触控热区 >= 44px） */
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly compact: boolean;
  /** 上一次选中的方位，用于防抖滞回 */
  readonly previousPlacement?: PanelPlacement;
  /** 若调用方显式要求完整面板模式 */
  readonly forceFull?: boolean;
}

export interface PanelLayoutResult {
  readonly placement: PanelPlacement;
  readonly rect: LogicalRect;
  readonly layoutMode: 'side' | 'row' | 'full';
  readonly columns: 1 | 2 | 3 | 4;
  readonly hideSecondaryZh: boolean;
  readonly maxPageItems: number;
  readonly overlapsTarget: boolean;
  readonly occludedSides: readonly OccludedSide[];
}

export function rectIntersectionArea(a: LogicalRect, b: LogicalRect): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

export function clampRectToBounds(rect: LogicalRect, bounds: LogicalRect): LogicalRect {
  const width = Math.min(rect.width, Math.max(0, bounds.width));
  const height = Math.min(rect.height, Math.max(0, bounds.height));
  const x = Math.max(bounds.x, Math.min(bounds.x + bounds.width - width, rect.x));
  const y = Math.max(bounds.y, Math.min(bounds.y + bounds.height - height, rect.y));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

export function computeSafeRect(
  stageW: number,
  stageH: number,
  safeInsets?: SafeInsets,
  hudBottom?: number,
): LogicalRect {
  const safe = safeInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const padX = 8;
  const left = safe.left + padX;
  const right = stageW - safe.right - padX;
  const top = Math.max(safe.top + 8, (hudBottom ?? 46) + 8);
  const bottom = stageH - safe.bottom - 8;
  return {
    x: left,
    y: top,
    width: Math.max(120, right - left),
    height: Math.max(100, bottom - top),
  };
}

function navigationZones(
  stageW: number,
  stageH: number,
  safeInsets?: SafeInsets,
  hudBottom?: number,
): ReadonlyArray<{ side: OccludedSide; rect: LogicalRect }> {
  const safe = safeInsets ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const topBase = Math.max(safe.top + 8, (hudBottom ?? 46) + 8);
  const edgeW = Math.min(116, Math.max(76, stageW * 0.16));
  const cornerH = Math.min(82, Math.max(58, (stageH - topBase - safe.bottom) * 0.34));
  const midY = topBase + (stageH - topBase - safe.bottom) * 0.5;

  return [
    { side: 'left', rect: { x: safe.left, y: midY - 46, width: edgeW, height: 92 } },
    { side: 'right', rect: { x: stageW - safe.right - edgeW, y: midY - 46, width: edgeW, height: 92 } },
    { side: 'topLeft', rect: { x: safe.left, y: topBase, width: edgeW, height: cornerH } },
    { side: 'topRight', rect: { x: stageW - safe.right - edgeW, y: topBase, width: edgeW, height: cornerH } },
    { side: 'bottomLeft', rect: { x: safe.left, y: stageH - safe.bottom - cornerH, width: edgeW, height: cornerH } },
    {
      side: 'bottomRight',
      rect: { x: stageW - safe.right - edgeW, y: stageH - safe.bottom - cornerH, width: edgeW, height: cornerH },
    },
  ];

}

function navigationGap(rect: LogicalRect): LogicalRect {
  return { x: rect.x - 6, y: rect.y - 6, width: rect.width + 12, height: rect.height + 12 };
}

/** 根据面板最终矩形推断可能被遮挡的边缘/四角导航区域，供 S10 临时隐藏恢复 */
export function detectOccludedEdgeSides(
  panelRect: LogicalRect,
  stageW: number,
  stageH: number,
  safeInsets?: SafeInsets,
  hudBottom?: number,
): OccludedSide[] {
  const zones = navigationZones(stageW, stageH, safeInsets, hudBottom);
  const expandedPanel = navigationGap(panelRect);
  const out: OccludedSide[] = [];
  for (const z of zones) {
    if (rectIntersectionArea(expandedPanel, z.rect) > 0) {
      out.push(z.side);
    }
  }
  return out;
}

/** A reply can switch speakers while a pet walks past. A row may slide along the
 * speaker but must still span their centre. Each obstacle on that row trims one
 * end of the feasible interval. If it covers the centre, this row is unavailable. */
function fitAsideRow(rect: LogicalRect, centre: number, safe: LogicalRect, avoid: readonly LogicalRect[]): LogicalRect | null {
  let left = Math.ceil(Math.max(safe.x, centre - rect.width));
  let right = Math.floor(Math.min(safe.x + safe.width - rect.width, centre));
  for (const other of avoid) {
    if (other.y + other.height <= rect.y || other.y >= rect.y + rect.height) continue;
    if (other.x + other.width <= centre) left = Math.max(left, Math.ceil(other.x + other.width));
    else if (other.x >= centre) right = Math.min(right, Math.floor(other.x - rect.width));
    else return null;
  }
  return left > right ? null : { ...rect, x: Math.max(left, Math.min(right, rect.x)) };
}

interface CandidateEval {
  readonly placement: Exclude<PanelPlacement, 'full'>;
  readonly rect: LogicalRect;
  readonly score: number;
  readonly layoutMode: 'side' | 'row';
  readonly columns: 1 | 2 | 3 | 4;
  readonly hideSecondaryZh: boolean;
  readonly maxPageItems: number;
}

function evaluateCandidates(
  input: PanelLayoutInput,
  safeRect: LogicalRect,
  desiredW: number,
  desiredH: number,
  minW: number,
  minH: number,
  hideSecondaryZh: boolean,
  maxPageItems: number,
): CandidateEval | null {
  const gap = input.compact ? 8 : 10;
  const target = input.targetRect;
  const targetCx = target.x + target.width * 0.5;
  const targetCy = target.y + target.height * 0.5;
  const safeRight = safeRect.x + safeRect.width;
  const safeBottom = safeRect.y + safeRect.height;

  // 反侧优先级：若目标在左半屏或执行者在目标左侧，则右侧为首选反侧
  const actorOnLeft = input.actorRect
    ? input.actorRect.x + input.actorRect.width * 0.5 <= targetCx
    : targetCx <= safeRect.x + safeRect.width * 0.5;
  const preferredAntiSide: 'right' | 'left' = actorOnLeft ? 'right' : 'left';
  // 横向铺满安全区的目标（近看小镇整栋临街立面）：左右两侧本就无处安放，
  // 上 / 下方向的行式面板按完整内容高度排、贴住安全区，宁可压到目标边缘也不裁掉动作按钮
  const targetSpansStageW = target.width >= safeRect.width;
  const protectedAreas = input.strictAvoidance ? [
    ...(input.actorRect ? [input.actorRect] : []),
    ...(input.avoidRects ?? []),
    ...navigationZones(input.stageW, input.stageH, input.safeInsets, input.hudBottom).map(z => navigationGap(z.rect)),
  ] : undefined;

  const specs: Array<{ placement: Exclude<PanelPlacement, 'full'>; availW: number; availH: number }> = [
    { placement: 'right', availW: safeRight - (target.x + target.width + gap), availH: safeRect.height },
    { placement: 'left', availW: target.x - gap - safeRect.x, availH: safeRect.height },
    { placement: 'below', availW: safeRect.width, availH: safeBottom - (target.y + target.height + gap) },
    { placement: 'above', availW: safeRect.width, availH: target.y - gap - safeRect.y },
  ];

  let best: CandidateEval | null = null;

  for (const spec of specs) {
    const isSide = spec.placement === 'right' || spec.placement === 'left';
    const effMinW = isSide ? minW : Math.max(minW, 156);
    const effMinH = isSide ? minH : Math.max(88, Math.min(minH, 108));
    if (spec.availW < effMinW || spec.availH < effMinH) continue;

    const capW = input.expandWidth ? Math.max(desiredW, input.expandWidth) : desiredW;
    const capH = input.expandHeight ? Math.max(desiredH, input.expandHeight) : desiredH;
    const w = Math.min(capW, spec.availW);
    const fullRow = !isSide && targetSpansStageW;
    const h = fullRow ? Math.min(capH, Math.max(desiredH, spec.availH)) : Math.min(capH, spec.availH);

    let x = safeRect.x;
    let y = safeRect.y;
    if (spec.placement === 'right') {
      x = target.x + target.width + gap;
      y = targetCy - h * 0.5;
    } else if (spec.placement === 'left') {
      x = target.x - gap - w;
      y = targetCy - h * 0.5;
    } else if (spec.placement === 'below') {
      x = targetCx - w * 0.5;
      y = target.y + target.height + gap;
    } else {
      x = targetCx - w * 0.5;
      y = target.y - gap - h;
    }

    let rect = clampRectToBounds({ x, y, width: w, height: h }, safeRect);

    // 严格约束：绝不覆盖目标实体本体（铺满舞台宽度的目标按完整高度排时允许压到边缘，见 fullRow）
    if (!fullRow && rectIntersectionArea(rect, target) > 0) continue;
    if (protectedAreas?.some(area => rectIntersectionArea(rect, area) > 0)) {
      if (isSide) continue;
      const adjusted = fitAsideRow(rect, targetCx, safeRect, protectedAreas);
      if (!adjusted || rectIntersectionArea(adjusted, target) > 0) continue;
      rect = adjusted;
    }

    // 评分：左右反侧 > 同侧 > 上下，面积充足度，避让执行者与保护区，外加滞回防抖
    let score = 0;
    if (isSide) score += 60;
    else score += 20;

    if (spec.placement === preferredAntiSide) score += 38;
    if (input.previousPlacement === spec.placement) score += 44;

    const fitW = Math.min(1, rect.width / Math.max(1, desiredW));
    const fitH = Math.min(1, rect.height / Math.max(1, desiredH));
    score += fitW * 35 + fitH * 30;

    // 避免遮挡主角/动作区
    if (input.actorRect) {
      const actorOverlap = rectIntersectionArea(rect, input.actorRect);
      if (actorOverlap > 0) {
        const actorArea = Math.max(1, input.actorRect.width * input.actorRect.height);
        score -= 70 * (actorOverlap / actorArea);
      }
    }

    // 轻惩罚遮挡其他工具区
    if (input.avoidRects) {
      for (const avoid of input.avoidRects) {
        const ov = rectIntersectionArea(rect, avoid);
        if (ov > 0) {
          const area = Math.max(1, avoid.width * avoid.height);
          score -= 18 * Math.min(1, ov / area);
        }
      }
    }

    // 距离目标中心适度越近越顺手
    const panelCx = rect.x + rect.width * 0.5;
    const panelCy = rect.y + rect.height * 0.5;
    const dist = Math.hypot(panelCx - targetCx, panelCy - targetCy);
    score -= dist * 0.03;

    const columns: 1 | 2 | 3 | 4 = input.compact
      ? rect.width >= 260
        ? 3
        : rect.width >= 176
          ? 2
          : 1
      : rect.width >= 390
        ? 4
        : rect.width >= 304
          ? 3
          : rect.width >= 200
            ? 2
            : 1;
    const dynPageItems = input.compact
      ? maxPageItems
      : Math.max(maxPageItems, columns * (rect.height >= 360 ? 3 : 2));
    const candidate: CandidateEval = {
      placement: spec.placement,
      rect,
      score,
      layoutMode: isSide ? 'side' : 'row',
      columns,
      hideSecondaryZh,
      maxPageItems: dynPageItems,
    };

    if (!best || candidate.score > best.score) {
      best = candidate;
    }
  }

  return best;
}

export function solvePanelLayout(input: PanelLayoutInput): PanelLayoutResult {
  const safeRect = computeSafeRect(input.stageW, input.stageH, input.safeInsets, input.hudBottom);
  const minW = input.minWidth ?? (input.compact ? 136 : 156);
  const minH = input.minHeight ?? (input.compact ? 94 : 108);

  if (!input.forceFull) {
    // 第一档：期望完整尺寸 + 保留双语
    const pass1 = evaluateCandidates(
      input,
      safeRect,
      input.preferredWidth,
      input.preferredHeight,
      minW,
      minH,
      false,
      input.compact ? 4 : 6,
    );
    if (pass1) {
      return {
        placement: pass1.placement,
        rect: pass1.rect,
        layoutMode: pass1.layoutMode,
        columns: pass1.columns,
        hideSecondaryZh: pass1.hideSecondaryZh,
        maxPageItems: pass1.maxPageItems,
        overlapsTarget: rectIntersectionArea(pass1.rect, input.targetRect) > 0,
        occludedSides: detectOccludedEdgeSides(
          pass1.rect,
          input.stageW,
          input.stageH,
          input.safeInsets,
          input.hudBottom,
        ),
      };
    }

    // 第二档：缩小每页容量并允许隐藏次要中文（保留无障碍标签与英文主文案），绝不缩小触控热区
    const compactW = Math.max(128, Math.min(input.preferredWidth, input.compact ? 164 : 196));
    const compactH = Math.max(88, Math.min(input.preferredHeight, input.compact ? 128 : 160));
    const pass2 = evaluateCandidates(
      input,
      safeRect,
      compactW,
      compactH,
      Math.min(minW, 128),
      Math.min(minH, 86),
      true,
      input.compact ? 2 : 3,
    );
    if (pass2) {
      return {
        placement: pass2.placement,
        rect: pass2.rect,
        layoutMode: pass2.layoutMode,
        columns: pass2.columns,
        hideSecondaryZh: true,
        maxPageItems: pass2.maxPageItems,
        overlapsTarget: rectIntersectionArea(pass2.rect, input.targetRect) > 0,
        occludedSides: detectOccludedEdgeSides(
          pass2.rect,
          input.stageW,
          input.stageH,
          input.safeInsets,
          input.hudBottom,
        ),
      };
    }
  }

  // 第三档：目标实在过大或四向皆放不下 → 明确打开居中完整面板（执行动作后自动关闭）
  const fullW = Math.min(safeRect.width, Math.max(240, Math.min((input.expandWidth ?? input.preferredWidth) + 40, 480)));
  const fullH = Math.min(safeRect.height, Math.max(160, Math.min((input.expandHeight ?? input.preferredHeight) + 28, 480)));
  const fullRect = clampRectToBounds(
    {
      x: safeRect.x + (safeRect.width - fullW) * 0.5,
      y: safeRect.y + (safeRect.height - fullH) * 0.5,
      width: fullW,
      height: fullH,
    },
    safeRect,
  );
  const fullCols: 1 | 2 | 3 | 4 =
    fullRect.width >= 390 ? 4 : fullRect.width >= 304 ? 3 : fullRect.width >= 210 ? 2 : 1;

  return {
    placement: 'full',
    rect: fullRect,
    layoutMode: 'full',
    columns: fullCols,
    hideSecondaryZh: input.compact && fullRect.height < 180,
    maxPageItems: input.compact ? 4 : fullCols * 3,
    overlapsTarget: rectIntersectionArea(fullRect, input.targetRect) > 0,
    occludedSides: ['left', 'right', 'topLeft', 'topRight', 'bottomLeft', 'bottomRight'],
  };
}
