/** 45 号 §3：技术等待的分类预算与机器倍率（纯函数）。实现见 timeouts.mjs。 */
export const TIMEOUT_POLICY_VERSION: string;
export const SCALE_MIN: number;
export const SCALE_MAX: number;
export const TIMEOUT_KINDS: Readonly<Record<string, { base: number; cap: number }>>;
export const SCALE_SOURCES: readonly string[];

export type TimeoutScaleSource = 'default' | 'explicit' | 'machine-default' | 'history';

export interface CalibrationFile {
  file: string;
  referenceMs: number;
  targetMs: number;
  ratio: number;
}
export interface CalibrationResult {
  /** 给不出倍率时是 null（原因见 reason），调用方沿机器固定值 */
  scale: number | null;
  reason?: string;
  raw?: number;
  medianRatio?: number;
  previous?: number | null;
  /** range：夹到 [1, 4]；step：一轮最多变 0.5 */
  limitedBy?: 'range' | 'step' | null;
  files?: CalibrationFile[];
  referenceSamples?: number;
  targetSamples?: number;
}
export const CALIBRATION: Readonly<{ minSamples: number; minFiles: number; minFileMs: number; margin: number; step: number; maxChange: number }>;

/** 校验一个倍率：必须是 [1, 4] 里的有限数字，否则抛配置错误 */
export function parseScale(value: unknown, label?: string): number;
export function readTimeoutScale(env?: Record<string, string | undefined>): { scale: number; source: TimeoutScaleSource };
/** 分发工具用：显式环境变量 > 历史校准 > 机器清单里的默认值 > 1.0 */
export function resolveScale(input?: {
  explicit?: unknown;
  history?: unknown;
  machineDefault?: unknown;
}): { scale: number; source: TimeoutScaleSource };
/** 用参考机和目标机各自的同文件历史样本估倍率（45 号 §4.2）；样本不够时 scale 为 null */
export function calibrateScale(input?: {
  reference?: Array<{ file: string; ms: number }>;
  target?: Array<{ file: string; ms: number }>;
  previous?: unknown;
  limits?: Partial<{ minSamples: number; minFiles: number; minFileMs: number; margin: number; step: number; maxChange: number }>;
}): CalibrationResult;
/** 某个类别的实际等待上限（毫秒）：min(cap, ceil(base × scale))；base 是未缩放的值 */
export function timeoutFor(kind: string, options?: { scale?: number; base?: number }): number;
export function describeBudgets(scale?: number): Array<{ kind: string; base: number; cap: number; actual: number }>;
