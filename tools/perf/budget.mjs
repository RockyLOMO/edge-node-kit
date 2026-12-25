/**
 * 61 号 §7.1 / §7.3：公共性能回归预算判定与 P01–P19 影响选择矩阵。
 * 供自动化门禁、对比脚本及 U11–U13 单测共用。
 */

export const PERF_POLICY_VERSION = '61-perf-v1';

export const MIN_PERF_ROUNDS = 3;

export const REQUIRED_PERF_METRICS = Object.freeze([
  'low1Fps',
  'rawP95Ms',
  'rawP99Ms',
  'scriptP95Ms',
  'flushP95Ms',
  'slow50Pct',
  'slow100Pct',
  'slow250Count',
]);

export const ABSOLUTE_BUDGET_60HZ = Object.freeze({
  minAvgFps: 58,
  minLow1Fps: 45,
  maxRawP95Ms: 18,
  maxRawP99Ms: 25,
  maxScriptP95Ms: 8,
  maxFlushP95Ms: 4,
  maxSlow50Pct: 1.0,
  maxSlow100Pct: 0.2,
  maxSlow250Count: 0,
  maxColdEnterMs: 2000,
  maxWarmEnterMs: 1000,
});

export const PERF_CASE_IDS = Object.freeze([
  'P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08', 'P09', 'P10',
  'P11', 'P12', 'P13', 'P14', 'P15', 'P16', 'P17', 'P18', 'P19',
]);

export const SMOKE_CASES = Object.freeze(['P01', 'P02', 'P03', 'P04', 'P05', 'P06']);

/**
 * 61 号 §7.1：按改动路径自动选择必须执行的性能用例组。
 */
export function selectPerfCasesForPaths(paths) {
  const clean = (Array.isArray(paths) ? paths : []).map((p) => String(p).replace(/\\/g, '/'));
  const selected = new Set();
  const reasons = [];

  let anyInput = false;
  for (const p of clean) {
    if (/^docs\//.test(p) || /\.md$/i.test(p)) continue;
    if (/^(?:\.workbuddy|\.cursor|\.codex|\.vscode|\.idea|test-results|playwright-report)(?:\/|$)/.test(p)) continue;
    anyInput = true;

    if (/^game-client\/src\/ui\/(?:scope|scene\/(?:[^/]+\/)?(?:sceneRuntime|sceneRenderer|renderDiagnostics|performanceOverlay|performanceRecorder|performanceIsolation|spatialGrid))\.ts$/.test(p)) {
      for (const id of [...SMOKE_CASES, 'P07', 'P10', 'P16', 'P17', 'P18']) selected.add(id);
      reasons.push(`core-runtime:${p}`);
    } else if (/^game-client\/src\/(?:renderers\/(?:[^/]+\/)?(?:character|clothing|clothingArt|bagArt|pet)|core\/(?:[^/]+\/)?clothing|ui\/scene\/(?:[^/]+\/)?actorGaitRig)/.test(p) || /game-client\/content\/items\.json$/.test(p)) {
      for (const id of [...SMOKE_CASES, 'P12', 'P19']) selected.add(id);
      reasons.push(`actor-garment:${p}`);
    } else if (/^game-client\/src\/core\/(?:(?:[^/]+\/)?roomNav\.ts|scene\/(?:[^/]+\/)?(?:collision|entityGeometry|entityRegistry|npcRuntime|routeGraph)\.ts)$/.test(p)) {
      for (const id of [...SMOKE_CASES, 'P08', 'P09', 'P16']) selected.add(id);
      reasons.push(`collision-nav:${p}`);
    } else if (/^game-client\/src\/(?:scenes\/(?:town\/)?town|renderers\/(?:[^/]+\/)?(?:townGround|townProps|townFacades|townScene|busArt)|core\/scene\/(?:[^/]+\/)?(?:townLayout|townRoadNetwork|townProps|busSim|busRoutes|busContracts)|ui\/scene\/(?:[^/]+\/)?(?:worldNpcs|townBusController))\.ts$/.test(p)) {
      for (const id of ['P03', 'P04', 'P07', 'P08', 'P09', 'P10', 'P19']) selected.add(id);
      reasons.push(`town:${p}`);
    } else if (/^game-client\/src\/(?:core\/scene\/(?:[^/]+\/)?(?:worldEnvironment|weatherFx|worldClock|outdoorVisual)|ui\/scene\/(?:[^/]+\/)?(?:weatherLayer|footprintLayer|outdoorEnvironmentView)|renderers\/(?:[^/]+\/)?gardenScene)\.ts$/.test(p)) {
      for (const id of ['P01', 'P02', 'P03', 'P04', 'P11', 'P13']) selected.add(id);
      reasons.push(`weather-env:${p}`);
    } else if (/^game-client\/src\/(?:scenes\/(?:supermarket\/)?supermarket\.ts|core\/scene\/(?:supermarket\/)?market|renderers\/(?:supermarket\/)?marketScene\.ts|activities\/(?:supermarket\/)?marketSimulation\.ts)/.test(p)) {
      for (const id of ['P05', 'P14']) selected.add(id);
      reasons.push(`supermarket:${p}`);
    } else if (/^game-client\/src\/(?:scenes\/(?:bank\/)?bank\.ts|core\/scene\/(?:bank\/)?bank|renderers\/(?:bank\/)?bankScene\.ts)/.test(p)) {
      for (const id of ['P06', 'P15']) selected.add(id);
      reasons.push(`bank:${p}`);
    } else if (/^game-client\/src\/(?:activities\/(?:home|room|bedroom)|core\/(?:room|home)|renderers\/(?:home\/)?roomScene\.ts)/.test(p)) {
      for (const id of ['P01', 'P02', 'P13']) selected.add(id);
      reasons.push(`home:${p}`);
    } else if (/game-client\/src\/styles\/(?:base|scenes)\.css$/.test(p)) {
      for (const id of [...SMOKE_CASES, 'P10', 'P18']) selected.add(id);
      reasons.push(`shared-styles:${p}`);
    } else if (/^game-client\/src\//.test(p)) {
      // 未知生产路径保守全选四域 smoke + 扩展压力
      for (const id of [...SMOKE_CASES, 'P07', 'P08', 'P16']) selected.add(id);
      reasons.push(`unknown-src:${p}`);
    }
  }

  return {
    triggered: anyInput && selected.size > 0,
    cases: PERF_CASE_IDS.filter((id) => selected.has(id)),
    reasons,
  };
}

function median(values) {
  const s = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Number(((s[m - 1] + s[m]) / 2).toFixed(3));
}

function coeffOfVar(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (nums.length < 2) return 0;
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  if (mean === 0) return 0;
  const variance = nums.reduce((a, b) => a + (b - mean) ** 2, 0) / nums.length;
  return Math.sqrt(variance) / Math.abs(mean);
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateReportSample(sample, label, problems) {
  if (!sample || typeof sample !== 'object') {
    problems.push(`missing ${label} report`);
    return;
  }
  if (!isNonEmptyString(sample.head)) {
    problems.push(`missing ${label} head`);
  }
  if (!sample.env || typeof sample.env !== 'object') {
    problems.push(`missing ${label} env`);
  } else {
    for (const key of ['machine', 'browserVersion', 'viewport']) {
      if (!isNonEmptyString(sample.env[key])) {
        problems.push(`missing ${label} env.${key}`);
      }
    }
  }
  if (!isNonEmptyString(sample.inputHash)) {
    problems.push(`missing ${label} inputHash`);
  }
  if (sample.samplesValid !== true) {
    problems.push(`${label} samplesValid must be true`);
  }
  if (sample.truncated) {
    problems.push(`${label} truncated recording cannot pass`);
  }
  if (sample.diagnosticOnly) {
    problems.push(`${label} diagnosticOnly isolation run cannot be used as normal pass evidence`);
  }
  if (!Array.isArray(sample.avgFpsRounds)) {
    problems.push(`${label} missing required avgFpsRounds (>= ${MIN_PERF_ROUNDS} rounds)`);
  } else if (sample.avgFpsRounds.length < MIN_PERF_ROUNDS) {
    problems.push(`${label} insufficient avgFpsRounds: got ${sample.avgFpsRounds.length}, need >= ${MIN_PERF_ROUNDS}`);
  } else if (sample.avgFpsRounds.some((v) => !isFiniteNum(v) || v <= 0)) {
    problems.push(`${label} avgFpsRounds contains invalid or non-positive values`);
  }
  if (sample.avgFps !== undefined && (!isFiniteNum(sample.avgFps) || sample.avgFps <= 0)) {
    problems.push(`${label} invalid avgFps: ${String(sample.avgFps)}`);
  }
  for (const key of REQUIRED_PERF_METRICS) {
    const val = sample[key];
    if (!isFiniteNum(val)) {
      problems.push(`missing or invalid required ${label} metric ${key}`);
      continue;
    }
    if (key === 'low1Fps' && val <= 0) {
      problems.push(`${label} invalid ${key}: ${String(val)}`);
    } else if (key === 'slow250Count' && (val < 0 || !Number.isInteger(val))) {
      problems.push(`${label} invalid ${key}: ${String(val)}`);
    } else if (val < 0) {
      problems.push(`${label} invalid ${key}: ${String(val)}`);
    }
  }
  for (const key of ['mountMs', 'coldEnterMs', 'warmEnterMs']) {
    if (sample[key] !== undefined && (!isFiniteNum(sample[key]) || sample[key] < 0)) {
      problems.push(`${label} invalid ${key}: ${String(sample[key])}`);
    }
  }
  if (sample.cases !== undefined && (typeof sample.cases !== 'object' || sample.cases === null || Array.isArray(sample.cases))) {
    problems.push(`${label} cases must be an object`);
  }
}

/**
 * 61 号 §7.2：绝对 60Hz 预算校验（可单独调用，也可由 comparePerfPair 启用 enforceAbsoluteBudget）。
 */
export function evaluateAbsoluteBudget(sample, budget = ABSOLUTE_BUDGET_60HZ) {
  const problems = [];
  const checks = [];
  if (!sample || typeof sample !== 'object') {
    return { status: 'blocked', problems: ['missing sample report'], checks: [] };
  }
  validateReportSample(sample, 'candidate', problems);
  if (problems.length > 0) {
    return { status: 'blocked', problems, checks: [] };
  }

  const avgFps = median(sample.avgFpsRounds);
  if (avgFps === null || !isFiniteNum(avgFps)) {
    return { status: 'blocked', problems: ['insufficient FPS samples'], checks: [] };
  }

  const addMin = (metric, actual, min) => {
    const ok = actual >= min;
    checks.push({ metric, actual, limit: min, ok, rule: `>= ${min}` });
    if (!ok) problems.push(`${metric} below budget: ${actual} < ${min}`);
  };
  const addMax = (metric, actual, max) => {
    const ok = actual <= max;
    checks.push({ metric, actual, limit: max, ok, rule: `<= ${max}` });
    if (!ok) problems.push(`${metric} above budget: ${actual} > ${max}`);
  };

  addMin('avgFps', avgFps, budget.minAvgFps);
  addMin('low1Fps', sample.low1Fps, budget.minLow1Fps);
  addMax('rawP95Ms', sample.rawP95Ms, budget.maxRawP95Ms);
  addMax('rawP99Ms', sample.rawP99Ms, budget.maxRawP99Ms);
  addMax('scriptP95Ms', sample.scriptP95Ms, budget.maxScriptP95Ms);
  addMax('flushP95Ms', sample.flushP95Ms, budget.maxFlushP95Ms);
  addMax('slow50Pct', sample.slow50Pct, budget.maxSlow50Pct);
  addMax('slow100Pct', sample.slow100Pct, budget.maxSlow100Pct);
  addMax('slow250Count', sample.slow250Count, budget.maxSlow250Count);
  if (isFiniteNum(sample.coldEnterMs)) addMax('coldEnterMs', sample.coldEnterMs, budget.maxColdEnterMs);
  if (isFiniteNum(sample.warmEnterMs)) addMax('warmEnterMs', sample.warmEnterMs, budget.maxWarmEnterMs);

  return {
    status: problems.length === 0 ? 'passed' : 'failed',
    problems,
    checks,
  };
}

/**
 * 61 号 §7.3：同机配对相对回归判定（拒绝异机、样本不足、高噪声 CV>10%、缺证据/哈希、过期 HEAD、及可选绝对预算）。
 */
export function comparePerfPair({ baseline, candidate, expectedHead = null, requiredCases = [], enforceAbsoluteBudget = false, budget = ABSOLUTE_BUDGET_60HZ }) {
  const problems = [];
  if (!baseline || !candidate) {
    return { status: 'blocked', problems: ['missing baseline or candidate report'], checks: [] };
  }
  validateReportSample(baseline, 'baseline', problems);
  validateReportSample(candidate, 'candidate', problems);
  if (baseline.env?.machine && candidate.env?.machine && baseline.env.machine !== candidate.env.machine) {
    problems.push(`machine mismatch: ${baseline.env.machine} vs ${candidate.env.machine}`);
  }
  if (baseline.env?.browserVersion && candidate.env?.browserVersion && baseline.env.browserVersion !== candidate.env.browserVersion) {
    problems.push(`browser version mismatch: ${baseline.env.browserVersion} vs ${candidate.env.browserVersion}`);
  }
  if (baseline.env?.viewport && candidate.env?.viewport && baseline.env.viewport !== candidate.env.viewport) {
    problems.push(`viewport mismatch: ${baseline.env.viewport} vs ${candidate.env.viewport}`);
  }
  if (expectedHead && candidate.head !== expectedHead) {
    problems.push(`stale candidate head: expected ${expectedHead}, got ${candidate.head}`);
  }
  for (const cid of requiredCases) {
    if (candidate.cases?.[cid] !== true) problems.push(`missing or failed required case: ${cid}`);
  }
  if (problems.length > 0) {
    return { status: 'blocked', problems, checks: [] };
  }

  const checks = [];
  const baseFpsVals = baseline.avgFpsRounds;
  const candFpsVals = candidate.avgFpsRounds;
  const baseFps = median(baseFpsVals);
  const candFps = median(candFpsVals);
  if (baseFps === null || candFps === null) {
    return { status: 'blocked', problems: ['insufficient FPS samples'], checks: [] };
  }
  const cv = Math.max(coeffOfVar(baseFpsVals), coeffOfVar(candFpsVals));
  if (cv > 0.1) {
    return { status: 'inconclusive', problems: [`high noise CV=${(cv * 100).toFixed(1)}% (>10%)`], checks: [] };
  }

  const fpsDrop = baseFps - candFps;
  const fpsDropPct = baseFps > 0 ? fpsDrop / baseFps : 0;
  checks.push({
    metric: 'avgFps',
    baseline: baseFps,
    candidate: candFps,
    ok: !(fpsDropPct >= 0.05 && fpsDrop >= 3),
    rule: 'drop >=5% and >=3fps blocks',
  });

  if (typeof baseline.low1Fps === 'number' && typeof candidate.low1Fps === 'number') {
    const lowDrop = baseline.low1Fps - candidate.low1Fps;
    const lowDropPct = baseline.low1Fps > 0 ? lowDrop / baseline.low1Fps : 0;
    checks.push({
      metric: 'low1Fps',
      baseline: baseline.low1Fps,
      candidate: candidate.low1Fps,
      ok: !(lowDropPct >= 0.1 && lowDrop >= 3),
      rule: 'drop >=10% and >=3fps blocks',
    });
  }

  for (const key of ['rawP95Ms', 'rawP99Ms', 'scriptP95Ms', 'flushP95Ms']) {
    if (typeof baseline[key] === 'number' && typeof candidate[key] === 'number') {
      const inc = candidate[key] - baseline[key];
      const incPct = baseline[key] > 0 ? inc / baseline[key] : 0;
      checks.push({
        metric: key,
        baseline: baseline[key],
        candidate: candidate[key],
        ok: !(incPct >= 0.15 && inc >= 1),
        rule: 'increase >=15% and >=1ms blocks',
      });
    }
  }

  if (typeof baseline.mountMs === 'number' && typeof candidate.mountMs === 'number') {
    const inc = candidate.mountMs - baseline.mountMs;
    const incPct = baseline.mountMs > 0 ? inc / baseline.mountMs : 0;
    checks.push({
      metric: 'mountMs',
      baseline: baseline.mountMs,
      candidate: candidate.mountMs,
      ok: !(incPct >= 0.15 && inc >= 100),
      rule: 'increase >=15% and >=100ms blocks',
    });
  }

  if (typeof baseline.slow50Pct === 'number' && typeof candidate.slow50Pct === 'number') {
    checks.push({
      metric: 'slow50Pct',
      baseline: baseline.slow50Pct,
      candidate: candidate.slow50Pct,
      ok: candidate.slow50Pct - baseline.slow50Pct < 1.0,
      rule: 'increase >=1pp blocks',
    });
  }

  const failed = checks.filter((c) => !c.ok);
  const failedProblems = failed.map((c) => `${c.metric} regressed: ${c.baseline} -> ${c.candidate} (${c.rule})`);
  if (enforceAbsoluteBudget) {
    const abs = evaluateAbsoluteBudget(candidate, budget);
    if (abs.status !== 'passed') {
      return {
        status: abs.status === 'blocked' ? 'blocked' : 'failed',
        problems: [...failedProblems, ...abs.problems],
        checks,
        absoluteChecks: abs.checks,
      };
    }
    return {
      status: failed.length === 0 ? 'passed' : 'failed',
      problems: failedProblems,
      checks,
      absoluteChecks: abs.checks,
    };
  }
  return {
    status: failed.length === 0 ? 'passed' : 'failed',
    problems: failedProblems,
    checks,
  };
}
