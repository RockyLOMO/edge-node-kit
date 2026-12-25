/**
 * 61 号 §5 / U10：性能诊断 A/B 隔离开关（白名单、仅测试/诊断会话、自动恢复）。
 *
 * 约束：
 * - 正式玩法中所有开关默认全开（正常游戏行为），不向儿童玩家暴露关闭模块入口；
 * - 仅用于隔离测量与诊断对照；任何处于隔离态的会话必须标 `diagnosticOnly`，不可作为正常 PASS 证据；
 * - 与既有 `runtimeSwitches.bus` 保持同源兼容。
 */
import { markIsolated, runtimeSwitches } from '../rendering/renderDiagnostics';

export type IsolationSwitchId =
  | 'bus'
  | 'staticLayers'
  | 'npcRender'
  | 'npcLogic'
  | 'actorPoseRender'
  | 'weatherFx'
  | 'footprints'
  | 'lighting'
  | 'ySort'
  | 'culling';

export const ISOLATION_SWITCH_IDS: readonly IsolationSwitchId[] = [
  'bus',
  'staticLayers',
  'npcRender',
  'npcLogic',
  'actorPoseRender',
  'weatherFx',
  'footprints',
  'lighting',
  'ySort',
  'culling',
];

export interface IsolationState {
  readonly bus: boolean;
  readonly staticLayers: boolean;
  readonly npcRender: boolean;
  readonly npcLogic: boolean;
  readonly actorPoseRender: boolean;
  readonly weatherFx: boolean;
  readonly footprints: boolean;
  readonly lighting: boolean;
  readonly ySort: boolean;
  readonly culling: boolean;
}

const state: Record<IsolationSwitchId, boolean> = {
  bus: true,
  staticLayers: true,
  npcRender: true,
  npcLogic: true,
  actorPoseRender: true,
  weatherFx: true,
  footprints: true,
  lighting: true,
  ySort: true,
  culling: true,
};

let diagnosticSessionAllowed: boolean | null = null;

function isTestOrDevRuntime(): boolean {
  if (diagnosticSessionAllowed !== null) return diagnosticSessionAllowed;
  if (typeof import.meta !== 'undefined' && (import.meta as { env?: { DEV?: boolean } }).env?.DEV) return true;
  if (typeof window !== 'undefined' && (window as { __XIAOWANG_PERF_DIAG_ALLOW__?: boolean }).__XIAOWANG_PERF_DIAG_ALLOW__) {
    return true;
  }
  return false;
}

/** 仅允许合法测试/诊断会话开启隔离开关 */
export function setDiagnosticIsolationAllowed(allowed: boolean): void {
  diagnosticSessionAllowed = allowed;
  if (!allowed) resetPerformanceIsolations();
}

export function isIsolationSwitchEnabled(id: IsolationSwitchId): boolean {
  if (id === 'bus') return runtimeSwitches.bus;
  return state[id];
}

export function getIsolationSnapshot(): IsolationState {
  return {
    ...state,
    bus: runtimeSwitches.bus,
  };
}

export function isAnyIsolationActive(): boolean {
  if (!runtimeSwitches.bus) return true;
  for (const id of ISOLATION_SWITCH_IDS) {
    if (id !== 'bus' && !state[id]) return true;
  }
  return false;
}

export function setIsolationSwitch(id: IsolationSwitchId, enabled: boolean): boolean {
  if (!ISOLATION_SWITCH_IDS.includes(id)) {
    throw new Error(`Unknown performance isolation switch: ${String(id)}`);
  }
  if (!enabled && !isTestOrDevRuntime()) {
    throw new Error(`Performance isolation switch "${id}" is disabled in production gameplay`);
  }
  if (id === 'bus') {
    runtimeSwitches.bus = enabled;
  }
  if (id !== 'bus' && !enabled && state[id]) markIsolated();
  state[id] = enabled;
  return enabled;
}

export function resetPerformanceIsolations(): void {
  runtimeSwitches.bus = true;
  for (const id of ISOLATION_SWITCH_IDS) {
    state[id] = true;
  }
}

/** A/B 单变量隔离执行：无论成功或抛错，finally 必然恢复原状态 */
export async function withPerformanceIsolation<T>(
  patch: Partial<Record<IsolationSwitchId, boolean>>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous: Partial<Record<IsolationSwitchId, boolean>> = {};
  for (const [rawId, val] of Object.entries(patch)) {
    const id = rawId as IsolationSwitchId;
    if (typeof val !== 'boolean') continue;
    previous[id] = isIsolationSwitchEnabled(id);
    setIsolationSwitch(id, val);
  }
  try {
    return await fn();
  } finally {
    for (const [rawId, prevVal] of Object.entries(previous)) {
      const id = rawId as IsolationSwitchId;
      if (typeof prevVal !== 'boolean') continue;
      if (id === 'bus') runtimeSwitches.bus = prevVal;
      state[id] = prevVal;
    }
  }
}
