/**
 * 安全游戏舞台区域计算与监听（借鉴自 worldRect 障碍物扣除算法，零外部依赖）。
 *
 * 当顶部 HUD、顶部宠物/主角动作条、底部家具抽屉或底部绘本对话条展开时，
 * 自动从舞台矩形中扣除各边缘浮动控件占用的边带，给出安全可视舞台区域，
 * 让房间/场景内容平滑居中避让，绝不被浮动 UI 遮挡。
 *
 * 纯几何函数（computeSafeStage / fitIntoSafeStage）不依赖 DOM，可在 Node 直接单测。
 */
import type { SceneScope } from './scope';

export interface StageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SafeStageInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface SafeStageResult {
  rect: StageRect;
  insets: SafeStageInsets;
  /** 安全可视区域占总舞台面积的比例（0..1） */
  areaRatio: number;
}

export interface FittedStageBox {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

/** 贴边判定容差（CSS 像素） */
const EDGE_GAP = 16;
const FLUSH = 4;
const DEFAULT_MIN_WORLD_RATIO = 0.28;

type Edge = 'left' | 'top' | 'right' | 'bottom';

function reserveOpposite(first: number, second: number, total: number, minRatio: number): [number, number] {
  const used = first + second;
  const maxAllowed = total * (1 - minRatio);
  if (used <= maxAllowed || used <= 0) return [first, second];
  const k = maxAllowed / used;
  return [first * k, second * k];
}

/**
 * 纯几何：根据总舞台区域和一组浮动 UI 障碍物矩形，计算扣除边带后的安全可视舞台区域。
 *
 * - 完全在舞台外的障碍物忽略；
 * - 既不贴四边也不横贯左右/上下的悬浮物（例如弹窗）不改变舞台，由弹窗机制处理；
 * - 对贴多条边的障碍物（如顶部横条同时贴上、左、右），自动取最窄的那条边带；
 * - 相对两条边带最多合计占用 (1 - minRatio)，始终为舞台保留底线面积。
 */
export function computeSafeStage(
  stage: StageRect,
  obstacles: readonly StageRect[],
  minRatio = DEFAULT_MIN_WORLD_RATIO,
): SafeStageResult {
  if (stage.width <= 0 || stage.height <= 0) {
    return {
      rect: { x: 0, y: 0, width: 0, height: 0 },
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      areaRatio: 0,
    };
  }
  let left = 0;
  let top = 0;
  let right = 0;
  let bottom = 0;

  for (const obs of obstacles) {
    if (obs.width <= 0 || obs.height <= 0) continue;
    const x0 = Math.max(obs.x, stage.x);
    const x1 = Math.min(obs.x + obs.width, stage.x + stage.width);
    const y0 = Math.max(obs.y, stage.y);
    const y1 = Math.min(obs.y + obs.height, stage.y + stage.height);
    if (x1 <= x0 || y1 <= y0) continue;

    const atTop = obs.y <= stage.y + EDGE_GAP;
    const atBottom = obs.y + obs.height >= stage.y + stage.height - EDGE_GAP;
    const atLeft = obs.x <= stage.x + EDGE_GAP;
    const atRight = obs.x + obs.width >= stage.x + stage.width - EDGE_GAP;

    const toTop = y1 - stage.y;
    const toBottom = stage.y + stage.height - y0;
    const toLeft = x1 - stage.x;
    const toRight = stage.x + stage.width - x0;

    const spansWidth = obs.width >= stage.width * 0.55;
    const bands: Array<{ edge: Edge; size: number }> = [];

    if ((atLeft && atRight) || (spansWidth && !atLeft && !atRight)) {
      if (atTop || obs.y <= stage.y + FLUSH) bands.push({ edge: 'top', size: toTop });
      else if (atBottom || obs.y + obs.height >= stage.y + stage.height - FLUSH) bands.push({ edge: 'bottom', size: toBottom });
      else if (y0 + y1 < stage.y * 2 + stage.height) bands.push({ edge: 'top', size: toTop });
      else bands.push({ edge: 'bottom', size: toBottom });
    } else {
      if (atTop) bands.push({ edge: 'top', size: toTop });
      if (atBottom) bands.push({ edge: 'bottom', size: toBottom });
      if (atLeft) bands.push({ edge: 'left', size: toLeft });
      if (atRight) bands.push({ edge: 'right', size: toRight });
    }

    if (!bands.length) continue;
    const narrowest = bands.reduce((best, item) => (item.size < best.size ? item : best));
    switch (narrowest.edge) {
      case 'left':
        left = Math.max(left, narrowest.size);
        break;
      case 'right':
        right = Math.max(right, narrowest.size);
        break;
      case 'top':
        top = Math.max(top, narrowest.size);
        break;
      case 'bottom':
        bottom = Math.max(bottom, narrowest.size);
        break;
    }
  }

  const clampedMin = Math.min(0.6, Math.max(0.15, minRatio));
  [left, right] = reserveOpposite(left, right, stage.width, clampedMin);
  [top, bottom] = reserveOpposite(top, bottom, stage.height, clampedMin);

  const width = Math.max(0, stage.width - left - right);
  const height = Math.max(0, stage.height - top - bottom);
  const totalArea = stage.width * stage.height;
  return {
    rect: { x: left, y: top, width, height },
    insets: { top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom), left: Math.round(left) },
    areaRatio: totalArea > 0 ? (width * height) / totalArea : 0,
  };
}

/**
 * 在安全可视区域内等比居中放置逻辑尺寸为 logicalW × logicalH 的游戏画布。
 */
export function fitIntoSafeStage(
  safe: StageRect,
  logicalW: number,
  logicalH: number,
  padding = 10,
): FittedStageBox {
  const availW = Math.max(0, safe.width - padding * 2);
  const availH = Math.max(0, safe.height - padding * 2);
  if (availW <= 0 || availH <= 0 || logicalW <= 0 || logicalH <= 0) {
    return { x: safe.x, y: safe.y, width: 0, height: 0, scale: 0 };
  }
  const scale = Math.min(availW / logicalW, availH / logicalH);
  const width = logicalW * scale;
  const height = logicalH * scale;
  return {
    x: safe.x + (safe.width - width) / 2,
    y: safe.y + (safe.height - height) / 2,
    width,
    height,
    scale,
  };
}

export interface StageLayoutObserverOptions {
  scope: SceneScope;
  /** 浮动障碍物 CSS 选择器（仅统计可见且宽高 > 0 的元素） */
  obstacleSelectors: readonly string[];
  /** 可选：将安全区写为 CSS 自定义属性（默认 true） */
  applyCssVars?: boolean;
  onChange?: (result: SafeStageResult) => void;
}

export interface StageLayoutHandle {
  measure(): SafeStageResult;
}

/**
 * DOM 监听包装：尺寸或障碍物开关变化时自动重算安全舞台区并同步 CSS 变量。
 */
export function observeStageLayout(
  stageEl: HTMLElement,
  opts: StageLayoutObserverOptions,
): StageLayoutHandle {
  let scheduled = false;
  let lastKey = '';

  const measure = (): SafeStageResult => {
    const box = stageEl.getBoundingClientRect();
    const stage: StageRect = { x: box.left, y: box.top, width: box.width, height: box.height };
    const obstacles: StageRect[] = [];
    for (const sel of opts.obstacleSelectors) {
      for (const el of stageEl.querySelectorAll<HTMLElement>(sel)) {
        if (el.hidden) continue;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (Number(st.opacity) === 0 && !el.classList.contains('is-open') && el.dataset.open !== 'true') continue;
        const r = el.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) {
          obstacles.push({ x: r.left, y: r.top, width: r.width, height: r.height });
        }
      }
    }
    const result = computeSafeStage(stage, obstacles);
    const key = `${result.insets.top},${result.insets.right},${result.insets.bottom},${result.insets.left},${Math.round(stage.width)},${Math.round(stage.height)}`;
    if (key !== lastKey) {
      lastKey = key;
      if (opts.applyCssVars !== false) {
        stageEl.style.setProperty('--stage-safe-top', `${result.insets.top}px`);
        stageEl.style.setProperty('--stage-safe-right', `${result.insets.right}px`);
        stageEl.style.setProperty('--stage-safe-bottom', `${result.insets.bottom}px`);
        stageEl.style.setProperty('--stage-safe-left', `${result.insets.left}px`);
        stageEl.style.setProperty('--stage-safe-w', `${Math.round(result.rect.width)}px`);
        stageEl.style.setProperty('--stage-safe-h', `${Math.round(result.rect.height)}px`);
      }
      opts.onChange?.(result);
    }
    return result;
  };

  const schedule = () => {
    if (scheduled || !opts.scope.active) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (opts.scope.active) measure();
    });
  };

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(schedule);
    ro.observe(stageEl);
    opts.scope.own(() => ro.disconnect());
  }
  if (typeof MutationObserver === 'function') {
    const mo = new MutationObserver(schedule);
    mo.observe(stageEl, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'data-open'] });
    opts.scope.own(() => mo.disconnect());
  }
  opts.scope.listen(window, 'resize', schedule);
  opts.scope.listen(stageEl, 'transitionend', schedule);
  measure();

  return { measure };
}
