/**
 * 62 号 §5：公共室外昼夜与天气视觉 DOM 应用层（UI 共享渲染层）。
 * 从纯计算模块 core/scene/outdoorVisual.ts 消费 OutdoorVisualState 与 outdoorStyleVars，
 * 仅在 visualKey 变化时向目标 HTMLElement / SVGElement 写入 CSS 自定义变量。
 */
import { outdoorStyleVars, type OutdoorVisualState } from '../../../core/scene/weather/outdoorVisual';

/** 仅当 visualKey 变化时写入 CSS 变量（零重复 DOM 写入，不触发整图 draw） */
export function applyOutdoorStyleVars(
  el: HTMLElement | SVGElement,
  state: OutdoorVisualState,
  prevKey: string,
): string {
  if (state.visualKey === prevKey) return prevKey;
  const vars = outdoorStyleVars(state);
  for (const [k, v] of Object.entries(vars)) {
    el.style.setProperty(k, v);
  }
  return state.visualKey;
}
