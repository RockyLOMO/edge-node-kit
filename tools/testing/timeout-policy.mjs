/**
 * 45 号 §3.1：这一轮、这台机器实际用的等待倍率（纯函数，给 runner 和分发工具共用）。
 *
 * 优先级：显式环境变量 E2E_TIMEOUT_SCALE > 历史校准（样本够时；E2E_TIMEOUT_AUTO=0 关闭） > 机器默认值 > 1.0。
 * 一次运行开始时算一次，写进 runEnv 和报告；之后每个等待都用同一个值，不逐次重新估算。
 */
import { readFileSync } from 'node:fs';
import { TIMEOUT_POLICY_VERSION, describeBudgets, parseScale, resolveScale, timeoutFor } from '../playwright/timeouts.mjs';
import { DEFAULT_SCHEDULER_POLICY, SCHEDULER_ERRORS, SchedulerPolicyError } from './scheduler-policy.mjs';
import { fallbackTimeoutScale } from './timeout-history.mjs';

export { fallbackTimeoutScale } from './timeout-history.mjs';

const isGiven = (value) => value !== undefined && value !== null && value !== '';

/** machine.json 里本机的默认倍率（v4 清单已移除 localTimeoutScale，返回 undefined 不抛错）。文件读不到或没这个字段就是 undefined。 */
export function localScaleFromMachineFile(file) {
  try {
    const config = JSON.parse(readFileSync(file, 'utf8'));
    return isGiven(config.localTimeoutScale) ? config.localTimeoutScale : undefined;
  } catch {
    return undefined;
  }
}

const buildTimeoutResult = (id, scale, source, policyVersion) => ({
  machineId: id,
  scale,
  source,
  policyVersion,
  budgets: describeBudgets(scale),
  env: {
    E2E_TIMEOUT_SCALE: String(scale),
    E2E_TIMEOUT_SCALE_SOURCE: source,
    E2E_TIMEOUT_MACHINE: id,
    E2E_TIMEOUT_POLICY: TIMEOUT_POLICY_VERSION,
  },
});

/**
 * @param {{ spec?: { timeout?: { machineId?: string; scale?: number; historyScale?: number; policyVersion?: string } } | null,
 *           env?: Record<string, string | undefined>, machineId?: string, localDefault?: unknown, history?: unknown,
 *           localName?: string, policy?: object, managed?: boolean, schedulerManaged?: boolean,
 *           switchoverBaseline?: unknown, allowExplicitScale?: boolean, calibrationStore?: object | null }} input
 *
 * 行为分层（保证 71 号 §2.2 / §4.1 / A-01 与 45 号旧调用 100% 兼容）：
 * - 旧调用（不传 policy、schedulerManaged、managed）：优先级严格保持「显式 E2E_TIMEOUT_SCALE > history（historyScale）> localDefault > 1」，
 *   source 为 explicit / history / machine-default / default。
 * - 传了 policy（仅启用 v4 无历史兜底，不改显式环境变量优先级）：
 *   无 spec 已定来源、无 history（或 E2E_TIMEOUT_AUTO=0）、无 localDefault 时，按 fallbackTimeoutScale 给本机参考 1 / 切换基线 / 远端未知 1.5。
 * - 传 schedulerManaged: true（或 managed: true，71 调度器内部调用）：
 *   - coordinator 已写进 spec.timeout 的来源（explicit / machine-default / history / local-reference / switchover-baseline / unknown-default）原样遵守；
 *   - 非 spec 分支顺序：允许的历史倍率（E2E_TIMEOUT_AUTO !== '0'）> localDefault（若显式给）> fallbackTimeoutScale；
 *   - E2E_TIMEOUT_SCALE：超范围（非有限、不在 1..4 或 policy.timeouts.scaleMin..scaleMax 内）一律抛 SchedulerPolicyError('POLICY_DENIED')；
 *     在合法范围内但未显式传 allowExplicitScale: true 时不越权覆盖调度器倍率（忽略并走历史/回退）；只有 allowExplicitScale: true 才作为 explicit 生效。
 */
export function timeoutPolicy({
  spec = null,
  env = process.env,
  machineId = 'local',
  localDefault,
  history,
  localName,
  policy,
  managed = false,
  schedulerManaged = false,
  switchoverBaseline,
  allowExplicitScale = false,
  calibrationStore = null,
} = {}) {
  const requested = spec?.timeout ?? null;
  const strictScheduler = schedulerManaged === true || managed === true;
  const useV4Fallback = strictScheduler || policy !== undefined;
  const id = requested?.machineId ?? machineId;

  if (!useV4Fallback) {
    // —— 旧行为原样保留（未传任何 71 新参数时 100% 不变） ——
    // 清单里已经定好来源的（分发时算的）照它的来；没有清单就看本进程的环境变量、历史校准和机器默认值
    const fromSpec = requested?.source === 'explicit' || requested?.source === 'machine-default' || requested?.source === 'history';
    const { scale, source } = resolveScale({
      explicit: fromSpec ? (requested.source === 'explicit' ? requested.scale : undefined) : env.E2E_TIMEOUT_SCALE,
      history: fromSpec ? (requested.source === 'history' ? requested.scale : undefined) : requested?.historyScale ?? history,
      machineDefault: fromSpec ? (requested.source === 'machine-default' ? requested.scale : undefined) : localDefault,
    });
    return buildTimeoutResult(id, scale, source, requested?.policyVersion ?? TIMEOUT_POLICY_VERSION);
  }

  const p = policy ?? DEFAULT_SCHEDULER_POLICY;
  const t = p.timeouts ?? DEFAULT_SCHEDULER_POLICY.timeouts;
  const v4SpecSources = ['explicit', 'machine-default', 'history', 'local-reference', 'switchover-baseline', 'unknown-default'];

  // 清单里已经定好来源的（coordinator 经 timeoutSpecBlock 写入）原样遵守
  if (v4SpecSources.includes(requested?.source) && isGiven(requested.scale)) {
    const scale = parseScale(requested.scale, '清单 timeout 倍率');
    return buildTimeoutResult(id, scale, requested.source, requested.policyVersion ?? TIMEOUT_POLICY_VERSION);
  }

  const assertWithinPolicy = (scale, label) => {
    const min = Number.isFinite(t.scaleMin) ? t.scaleMin : 1;
    const max = Number.isFinite(t.scaleMax) ? t.scaleMax : 4;
    if (scale < min || scale > max) {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `${label} ${scale} outside ${min}..${max}`);
    }
    return scale;
  };

  if (isGiven(env.E2E_TIMEOUT_SCALE)) {
    if (strictScheduler) {
      // 普通请求注入超范围倍率在起进程前失败（A-01），统一用 71 错误码 POLICY_DENIED
      let explicitScale;
      try {
        explicitScale = assertWithinPolicy(parseScale(env.E2E_TIMEOUT_SCALE, 'E2E_TIMEOUT_SCALE '), 'E2E_TIMEOUT_SCALE');
      } catch (error) {
        if (error instanceof SchedulerPolicyError) throw error;
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, error.message);
      }
      if (allowExplicitScale === true) {
        return buildTimeoutResult(id, explicitScale, 'explicit', requested?.policyVersion ?? TIMEOUT_POLICY_VERSION);
      }
      // 合法范围但未放行：不越权覆盖调度器倍率，继续走历史 / 兜底
    } else {
      // 只传 policy 启用 v4 兜底时保留旧的显式环境变量优先
      const explicitScale = parseScale(env.E2E_TIMEOUT_SCALE, 'E2E_TIMEOUT_SCALE ');
      return buildTimeoutResult(id, explicitScale, 'explicit', requested?.policyVersion ?? TIMEOUT_POLICY_VERSION);
    }
  }

  const hist = requested?.historyScale ?? history;
  if (env.E2E_TIMEOUT_AUTO !== '0' && isGiven(hist)) {
    const scale = parseScale(hist, '历史校准倍率');
    return buildTimeoutResult(id, scale, 'history', requested?.policyVersion ?? TIMEOUT_POLICY_VERSION);
  }

  if (isGiven(localDefault)) {
    const scale = parseScale(localDefault, 'machine.json 的 timeoutScale ');
    return buildTimeoutResult(id, scale, 'machine-default', requested?.policyVersion ?? TIMEOUT_POLICY_VERSION);
  }

  const fb = fallbackTimeoutScale({
    machineId: id,
    localName: localName ?? 'youfan-pc',
    store: calibrationStore,
    policy: p,
    switchoverBaseline,
  });
  return buildTimeoutResult(id, fb.scale, fb.source, requested?.policyVersion ?? TIMEOUT_POLICY_VERSION);
}

/** 清单里带的等待配置（分发工具写、runner 读）：倍率、来源、策略版本。extra 给了就原样带上，没有就不写这一段。 */
export function timeoutSpecBlock(policy) {
  if (!policy) return undefined;
  return { machineId: policy.machineId, scale: policy.scale, source: policy.source, policyVersion: policy.policyVersion };
}

/**
 * 单测（vitest）执行 / 钩子的上限：只放大纯测试执行时间，不放大任何性能断言
 * （性能断言在用例里按自己的口径写，见 45 号 §6）。
 */
export function unitTimeoutArgs(scale) {
  return [
    '--testTimeout=' + timeoutFor('UNIT_TOTAL', { scale }),
    '--hookTimeout=' + timeoutFor('UNIT_TOTAL', { scale, base: 10_000 }),
  ];
}

/** 报告里记的那一段：倍率、来源、策略版本和每个类别实际用的上限（不含 env） */
export function timeoutReport(policy) {
  const { machineId, scale, source, policyVersion, budgets } = policy;
  return { machineId, scale, source, policyVersion, budgets };
}

/** 清单里的倍率字段是否合法（不合法就在分发前报清楚是哪一台的哪个字段） */
export function checkScaleField(value, label) {
  if (!isGiven(value)) return null;
  try {
    resolveScale({ machineDefault: value });
    return null;
  } catch (error) {
    return `${label}：${error.message}`;
  }
}
