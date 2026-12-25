import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sameFile } from './regression-evidence.mjs';
import { dynamicShardUnitsForFile, shardCostKey } from './shards.mjs';
import { taskCategoryOf } from './scheduler-policy.mjs';

/**
 * 没有历史记录时用的默认耗时（秒）。来自 2026-12-08 至 12-09 两台机器上的实测，偏保守；
 * 有报告以后每个阶段改用最近几次通过样本的中位数。
 */
export const defaultSeconds = {
  docs: 10, skills: 15, 'browser-check': 10, tooling: 40, voice: 30,
  'game-typecheck': 45, 'game-build': 150, 'server-typecheck': 12, 'server-build': 8,
  unitBase: 12, unitFile: 3, e2eBase: 30, e2eFile: 45,
  // 60 号：按 case 选中动态视觉用例的 e2e 规格里每个 case 的秒数。2026-12-16 三机实测（修复前）：本机宠物 40 个 case 31.6 分钟
  // （约 47 秒一个）；测试服1 的 288 个服饰 case 分成 8 个分片，单片从 11 分钟越跑越慢到 53 分钟（每个分片 finish 都把已有历史的
  // 全部 case 重派生一遍联系表 PNG，O(n²)），整份约 4.4 小时。2026-12-17 修了报告视图的增量派生（cacheDerived，旧 case 沿用缓存）：
  // 本机持物 28 个 case 7.4 分钟（约 16 秒一个），各分片不再随累计 case 数变慢。仍按 40 秒一个估（慢机器的余量）：估太少时托管
  // 命令的时限（估 ×2 + 10 分钟）会先到点把还在采集的 phase 杀掉；没有它这种文件只按 45 秒估。上限仍按各机的等待倍率放大
  e2eDynamicCase: 40,
};

/**
 * 60 号：按 case 选中动态视觉用例的 e2e 规格文件，各自要多跑的秒数：Map（文件 → 秒）。
 * runners 是 plan.dynamicVisual.runners（impact.mjs）：只有 kind 是 e2e、不是 wholeFile、count > 0 的才占时间。
 * 没有 dynamicVisual 段的计划（老分支、夹具仓库、这次没选中 case）得到空 Map，估算和以前一字不差。
 */
export function dynamicCaseSeconds(runners, table = defaultSeconds) {
  const out = new Map();
  for (const runner of Array.isArray(runners) ? runners : []) {
    if (runner?.kind !== 'e2e' || runner.wholeFile || !(runner.count > 0)) continue;
    out.set(runner.file, (out.get(runner.file) ?? 0) + runner.count * table.e2eDynamicCase);
  }
  return out;
}

/** 一个阶段整个跑一遍的默认秒数；带文件列表的阶段按文件数线性估 */
export function defaultPhaseSeconds(phase, table = defaultSeconds) {
  const files = phase.files?.length ?? 0;
  if (phase.kind === 'unit') return table.unitBase + table.unitFile * files;
  if (phase.kind === 'e2e') return table.e2eBase + table.e2eFile * files;
  return table[phase.id] ?? 30;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length ? (sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2) : 0;
}

/** 每个文件最多留几个样本（45 号 §4.1） */
export const FILE_SAMPLE_LIMIT = 10;
/** 按文件的样本最多回看多少天 */
export const FILE_SAMPLE_MAX_AGE_DAYS = 30;

/**
 * 一份报告能不能读按文件的样本：真跑完了（passed / failed / blocked——blocked 是用例都过了、只差视觉签收）、不是诊断运行。
 * 多机合成的报告也读，但只读这台机器自己的用例（fileSamplesOfReport 的 machine）。
 */
function sampleableReport(report) {
  if (!report || typeof report !== 'object') return false;
  return ['passed', 'failed', 'blocked'].includes(report.status) && !report.diagnostic;
}

/** 这份报告的阶段耗时是不是一台机器的：分发合成的报告不是（两台机器的子报告各自在自己的报告目录里，那才是单机的真实耗时） */
const singleMachineReport = (report) => !(report?.distributed && report.distributed.mode !== 'local');
/** 有意不跑的用例（没有耗时）：不算没过，也不算跑过 */
const NEUTRAL_TEST = new Set(['notApplicable', 'deferred', 'skipped']);

/**
 * 样本的可比签名（45 号 §4.1；WF02 收紧；2026-12-18 V3）：同一模式、同一套 fixture / 依赖、同一类浏览器的样本才互相比较。
 * 取报告里会影响测试行为的那几项：依赖锁文件、E2E_ / PLAYWRIGHT_ 等环境变量、浏览器 canonical channel / binary kind /
 * launch mode / 锁定期望值。bundled 还比完整版本和 revision（锁定身份换了就是另一代浏览器）；系统 Chrome 不比版本
 * （各台机器自动更新有先有后，一次更新不该把这台机器的耗时历史清空）。旧 Chrome 报告（只有 channel+major，没有
 * kind / launchMode）算出的签名和新报告不同，旧耗时不会被误复用。
 */
export function sampleSignature(report) {
  const context = report.context;
  if (!context) return null;
  const browser = context.tools?.browser;
  // 有明确 mode 且不是 bundled 的（系统 Chrome）版本不进签名；bundled 和没有 mode 的旧记录照旧带完整版本
  const versionFree = !!browser && typeof browser.mode === 'string' && browser.mode !== 'bundled';
  const key = JSON.stringify({
    lockfiles: context.lockfiles ?? null,
    environment: context.environment ?? null,
    browser: browser ? {
      channel: browser.channel ?? null,
      ...(versionFree ? {} : { major: browser.major ?? null }),
      ...(versionFree ? {} : { version: browser.version ?? null }),
      ...(versionFree ? {} : { revision: browser.revision ?? null }),
      kind: browser.kind ?? null,
      launchMode: browser.launchMode ?? null,
      expectedRevision: browser.expectedRevision ?? null,
      expectedVersion: browser.expectedVersion ?? null,
    } : null,
  });
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** 一次通过的用例才算进耗时：Playwright 的 expected / vitest 的 passed；重试后才过（flaky）、跳过、没跑的都不算 */
const passedStatus = (status) => status === 'expected' || status === 'passed';

/**
 * 一份报告里按文件的样本（45 号 §4.1）：同一个文件里通过用例的耗时相加。
 *
 * 2026-12-18 起按文件判断能不能算：这个文件的用例都跑完了、都没有没过，它就算一条样本——哪怕整个阶段因为别的文件没过。
 * 以前整个阶段没过就一条都不算，于是「只要有一条用例没过，这台机器的按文件耗时就一直停在很旧的样本上」：
 * 2026-12-18 本机 home.doc58 已经从 2 条加到 4 条用例，分批时还按 12-16 的 56 秒算（实跑 360 秒），一批估 300 秒、实跑 700–930 秒。
 * 没过的阶段可能只跑到第一条失败就停了：没跑的用例（notRun）会让那个文件不算，别的跑完了的文件照常算。
 * 多机合成的报告只取这台机器自己的用例（machine）；单机报告的用例没有机器标记，都算。
 * 返回 [{ machine, phaseId, file, ms, runId, finishedAt, scale, signature }]，同一个 runId + 阶段 + 文件只留一条。
 */
export function fileSamplesOfReport(report, { machine = 'local', now = Date.now() } = {}) {
  if (!sampleableReport(report)) return [];
  const finishedAt = report.finishedAt ? Date.parse(report.finishedAt) : Number.NaN;
  if (Number.isFinite(finishedAt) && now - finishedAt > FILE_SAMPLE_MAX_AGE_DAYS * 86_400_000) return [];
  const signature = sampleSignature(report);
  const scale = report.timeoutPolicy?.scale ?? null;
  const out = [];
  const seen = new Set();
  const singleMachine = singleMachineReport(report);
  for (const phase of report.phases ?? []) {
    // T06：整段复用的阶段不是本轮实测耗时，不作为本轮新样本写入历史（防止同一原始样本重复计入）
    if (phase.reused) continue;
    const reusedMachines = new Set((phase.runs ?? []).filter((run) => run.reused).map((run) => run.machine ?? 'local'));
    const liveRunMachines = new Set((phase.runs ?? []).filter((run) => !run.reused).map((run) => run.machine ?? 'local'));
    const byFile = new Map();
    for (const test of phase.tests ?? []) {
      const testMachine = test.machine ?? 'local';
      if (!singleMachine && testMachine !== machine) continue;
      // R06：混合复用与实跑的阶段中，不能因同机器存在一条 reused run 就丢弃本轮实跑的新样本；
      // 仅当用例明确标 reused / 异 executedRunId，或该机器在本阶段全部 run 均为 reused 时才跳过
      if (test.reused) continue;
      if (test.executedRunId && report.runId && test.executedRunId !== report.runId) continue;
      if (!test.executedRunId && reusedMachines.has(testMachine) && !liveRunMachines.has(testMachine)) continue;
      // T28：分片运行的用例只代表这个文件的一部分，不能当成整个文件的耗时样本
      if (test.shardIndex !== undefined) continue;
      // 新报告在每条用例上记了 file；旧报告只能从 id（「文件 > 标题」）里取
      const file = test.file ?? String(test.id ?? '').split(' > ')[0];
      if (!file) continue;
      const entry = byFile.get(file) ?? { ms: 0, complete: true };
      if (!NEUTRAL_TEST.has(test.status)) entry.complete &&= passedStatus(test.status) && Number.isFinite(test.durationMs);
      if (passedStatus(test.status) && Number.isFinite(test.durationMs)) entry.ms += test.durationMs;
      byFile.set(file, entry);
    }
    for (const [file, { ms, complete }] of byFile) {
      // 用例都是有意不跑的文件没有耗时可言
      if (!complete || !(ms > 0)) continue;
      const key = `${report.runId ?? report.finishedAt ?? ''}|${phase.id}|${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ machine, phaseId: phase.id, file, ms, runId: report.runId ?? null, finishedAt: report.finishedAt ?? null, scale, signature });
    }
  }
  return out;
}

/** 从报告目录里取最近几次运行里通过的阶段耗时：[{ id, seconds, files, finishedAt, fileSeconds }]（45 号起每个样本还带按文件的秒数） */
export function readHistory(reportDir, limit = 10, { machine = 'local', now = Date.now() } = {}) {
  if (!existsSync(reportDir)) return [];
  const directories = readdirSync(reportDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'evidence')
    .map((entry) => join(reportDir, entry.name))
    .filter((dir) => existsSync(join(dir, 'report.json')))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(0, limit);
  const samples = [];
  for (const dir of directories) {
    let report;
    try {
      report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    } catch {
      continue;
    }
    if (!sampleableReport(report)) continue;
    const fileSamples = fileSamplesOfReport(report, { machine, now });
    const signature = sampleSignature(report);
    const scale = report.timeoutPolicy?.scale ?? null;
    // 多机合成的报告：阶段是几台机器拼起来的，阶段总耗时不是一台机器的样本（seconds 记 null，estimatePhases 不拿它估）；
    // 按文件的样本只取了这台机器自己的，照常算
    const singleMachine = singleMachineReport(report);
    for (const phase of report.phases ?? []) {
      const fileSeconds = {};
      for (const sample of fileSamples) {
        if (sample.phaseId === phase.id) fileSeconds[sample.file] = sample.ms / 1000;
      }
      // 失败的阶段可能只跑到第一条失败就停了，耗时不代表全量（部分中止的样本不进阶段耗时）
      const whole = singleMachine && phase.status === 'passed' && Number.isFinite(phase.durationMs)
        && !phase.reused && !(phase.runs ?? []).some((run) => run.reused);
      if (!whole && !Object.keys(fileSeconds).length) continue;
      samples.push({
        id: phase.id,
        seconds: whole ? phase.durationMs / 1000 : null,
        files: Array.isArray(phase.files) ? phase.files.length : null,
        finishedAt: report.finishedAt ?? null,
        fileSeconds,
        runId: report.runId ?? null,
        scale,
        signature,
      });
    }
  }
  return samples;
}

function newestFirst(a, b) {
  const timestamp = (sample) => Date.parse(sample.finishedAt) || 0;
  return timestamp(b) - timestamp(a);
}

/**
 * 每个阶段的耗时模型：seconds(文件数) = base + perFile × 文件数。
 * 有历史用最近 6 次通过样本的中位数；没有就用默认值。返回顺序和入参一致。
 *
 * 60 号：dynamicVisual 是 plan.dynamicVisual（可以不给）。按 case 选中的 e2e 文件没有按文件的耗时样本时，它们的 case
 * 另算（dynamicCaseSeconds），记在返回项的 dynamic 上；这样的文件有过按文件的样本就不再加（样本里已经含它那次跑的 case）。
 */
export function estimatePhases(phases, history = [], table = defaultSeconds, { dynamicVisual = null } = {}) {
  const byId = new Map();
  for (const sample of history) {
    if (!byId.has(sample.id)) byId.set(sample.id, []);
    byId.get(sample.id).push(sample);
  }
  const dynamic = dynamicVisual?.stale ? new Map() : dynamicCaseSeconds(dynamicVisual?.runners, table);
  const samples = dynamic.size ? fileSamples(history) : [];
  const dynamicOf = (phase) => {
    let seconds = 0;
    for (const file of Array.isArray(phase.files) ? phase.files : []) {
      // 这个文件有过按文件的样本（报告里的路径按后缀对，见 planFileOf）：样本里已经含它那次跑的 case，不再加
      if (dynamic.has(file) && !samples.some((sample) => sample.phaseId === phase.id && planFileOf(sample, phase.files, sample.file) === file)) {
        seconds += dynamic.get(file);
      }
    }
    return seconds;
  };
  const withDynamic = (entry, phase) => {
    const extra = phase.kind === 'e2e' ? dynamicOf(phase) : 0;
    // 没有动态视觉 case 时不加这个字段：没有清单的计划，返回的模型和以前一字不差
    return extra > 0 ? { ...entry, dynamic: extra, whole: entry.whole + extra } : entry;
  };
  return phases.map((phase) => {
    // 多机合成的报告没有单机的阶段耗时（seconds 是 null），估阶段总耗时时不用它们
    const files = Array.isArray(phase.files) ? phase.files.length : null;
    const samples = (byId.get(phase.id) ?? [])
      .filter((sample) => Number.isFinite(sample.seconds) && (phase.kind !== 'selftest' || (sample.files > 0) === (files > 0)))
      .sort(newestFirst).slice(0, 6);
    const fallback = defaultPhaseSeconds(phase, table);
    if (!samples.length || (files !== null && !files)) {
      if (files === null || (phase.kind !== 'unit' && phase.kind !== 'e2e')) {
        return withDynamic({ id: phase.id, files, base: fallback, perFile: 0, whole: fallback, source: 'default', samples: 0 }, phase);
      }
      const base = table[phase.kind === 'unit' ? 'unitBase' : 'e2eBase'];
      const perFile = table[phase.kind === 'unit' ? 'unitFile' : 'e2eFile'];
      return withDynamic({ id: phase.id, files, base, perFile, whole: base + perFile * files, source: 'default', samples: 0 }, phase);
    }
    const seconds = median(samples.map((sample) => sample.seconds));
    if (files === null) {
      return withDynamic({ id: phase.id, files: null, base: seconds, perFile: 0, whole: seconds, source: 'history', samples: samples.length }, phase);
    }
    const perFileSamples = samples.filter((sample) => sample.files > 0).map((sample) => sample.seconds / sample.files);
    const perFile = perFileSamples.length ? median(perFileSamples) : fallback / files;
    const typicalFiles = median(samples.map((sample) => sample.files));
    // 固定开销夹在 5 秒和实测总耗时之间，避免样本太少时出现负数或零开销
    const base = Math.min(seconds, Math.max(5, seconds - perFile * typicalFiles));
    return withDynamic({ id: phase.id, files, base, perFile, whole: base + perFile * files, source: 'history', samples: samples.length }, phase);
  });
}

/** 一个阶段只跑其中一部分文件时的估计秒数 */
export function subsetSeconds(estimate, fileCount) {
  if (!estimate) return 0;
  if (!fileCount && fileCount !== 0) return estimate.whole;
  return estimate.base + estimate.perFile * fileCount;
}

/**
 * 阶段样本 → 按文件的样本：[{ machine, phaseId, file, ms, runId, finishedAt, scale, signature }]，新的在前。
 * 同一个 runId + 阶段 + 文件只留一条（去重），每个文件最多留最近的 FILE_SAMPLE_LIMIT 条。
 */
export function fileSamples(history, { machine = 'local' } = {}) {
  const seen = new Set();
  const out = [];
  for (const sample of [...history].sort(newestFirst)) {
    for (const [file, seconds] of Object.entries(sample.fileSeconds ?? {})) {
      const key = `${sample.runId ?? sample.finishedAt ?? ''}|${sample.id}|${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        machine, phaseId: sample.id, file, ms: seconds * 1000,
        runId: sample.runId ?? null, finishedAt: sample.finishedAt ?? null, scale: sample.scale ?? null, signature: sample.signature ?? null,
      });
    }
  }
  const count = new Map();
  return out.filter((sample) => {
    const key = `${sample.phaseId}|${sample.file}`;
    count.set(key, (count.get(key) ?? 0) + 1);
    return count.get(key) <= FILE_SAMPLE_LIMIT;
  });
}

/**
 * 每个文件在某台机器上的参考耗时（秒），键是「阶段::文件」。
 * 最新的一个样本占一半（2026-12-18 起；以前 ≥3 个样本取中位数）：spec 加了用例、页面变重，最新的最接近这一轮要跑的，
 * 旧样本会把变化拖上好几轮才反映出来。另一半是有更多样本时取它们的中位数，只有一个样本时取这台机器这一阶段的默认单文件耗时。
 * 没有样本的文件不出现在结果里。
 */
export function fileCosts(samples, { phaseId, fallbackPerFile, files = null }) {
  const byFile = new Map();
  for (const sample of samples) {
    if (sample.phaseId !== phaseId) continue;
    // 给了计划的文件清单时键用计划里的仓库相对路径（split.mjs 按它查）；对不上、或者对到不止一个的不算
    const file = Array.isArray(files) ? planFileOf(sample, files, null) : sample.file;
    if (!file) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(sample.ms / 1000);
  }
  const out = new Map();
  for (const [file, values] of byFile) {
    const newest = values.slice(0, FILE_SAMPLE_LIMIT);
    const seconds = 0.5 * newest[0] + 0.5 * (newest.length > 1 ? median(newest.slice(1)) : fallbackPerFile);
    out.set(`${phaseId}::${file}`, seconds);
  }
  return out;
}

export { median };

/**
 * 一条按文件的样本对应计划里的哪个文件（2026-12-16 修）：报告里的路径是运行器给的——Playwright 是 testDir 下的相对路径
 * （domains/home.spec.ts），vitest 是机器上的绝对路径（D:/…/game-client/tests/unit/a.test.ts）；计划里是仓库相对路径
 * （game-client/tests/e2e/home/home.spec.ts）。以前两边各用各的原样字符串当键，永远对不上，split 查按文件的耗时时一条也查不到，
 * 分配只能按「文件数 × 平均单文件耗时」。现在按路径后缀对（regression-evidence.mjs 的 sameFile）。
 * 对不上、或者样本的路径同时是几个计划文件的后缀时返回 fallback。
 */
export function planFileOf(sample, files, fallback = null) {
  const hits = (Array.isArray(files) ? files : []).filter((file) => sameFile(sample.file, file));
  return hits.length === 1 ? hits[0] : fallback;
}

/**
 * 一个阶段里每条受管命令的时间上限（毫秒；tools/agent/resources.mjs 的 runManaged 默认 60 分钟，到点按超时结束）。
 * 端到端按「这一段要跑的文件 + 按 case 选中的动态视觉 case」估（estimatePhases，乘这一台机器的等待倍率），再乘 2、加 10 分钟余量；
 * 不到 60 分钟的照旧 60 分钟。
 * 2026-12-16：本机那一分片（服饰矩阵 288 个 case）和测试服1 的端到端都在 60 分钟整被受管命令的上限结束（exit 130），报告里只剩「exceeded its time limit」。
 *
 * 别的阶段（2026-12-18 起）也给上限：按默认耗时（defaultPhaseSeconds）乘等待倍率、再乘 3、加 10 分钟，夹在 20 分钟和 60 分钟之间。
 * 以前这些阶段不给上限、用 60 分钟的默认值。2026-12-18 测试服1 上的工具自测卡死了（一条夹具用例失败以后留着子进程，测试进程不退出），
 * 一小时后受管命令才到点，这台机器排在后面的全部阶段跟着空等。自测平时 2.5–7 分钟，20 分钟足够；卡死时只损失三分之一。
 * 上限是每条命令各算一次（game-build 的类型检查、打包各一条）。
 */
export const MANAGED_COMMAND_DEFAULT_MS = 60 * 60_000;
/** 短阶段受管命令的下限 */
export const SHORT_PHASE_MANAGED_MIN_MS = 20 * 60_000;

export function managedPhaseTimeoutMs(phase, { scale = 1, dynamicVisual = null, table = defaultSeconds } = {}) {
  if (phase?.kind === 'e2e' && Array.isArray(phase.files) && phase.files.length) {
    const estimate = estimatePhases([phase], [], table, { dynamicVisual })[0];
    const seconds = estimate.whole * scale * 2 + 600;
    return Math.max(MANAGED_COMMAND_DEFAULT_MS, Math.round(seconds * 1000));
  }
  const base = defaultPhaseSeconds(phase, table);
  if (!(base > 0)) return undefined;
  return Math.round(Math.min(MANAGED_COMMAND_DEFAULT_MS, Math.max(SHORT_PHASE_MANAGED_MIN_MS, (base * scale * 3 + 600) * 1000)));
}

/**
 * 某台机器按文件的参考成本（45 号 §5）：Map，键是「阶段::文件」、值是秒，给 split.mjs 的 assignPhases / splitAmongMachines。
 * 有这个文件历史的用历史（fileCosts，键是计划里的仓库相对路径）；没有的文件不出现在结果里，由 split 按这台机器该阶段的单文件默认耗时兜底。
 * history 是 readHistory（或测试服上的 history.mjs）给的阶段样本；machine 只是样本上的标签。
 * dynamicVisual（60 号，可以不给）是 plan.dynamicVisual：按 case 选中的 e2e 文件按 case 数占工作量，见 dynamicCaseSeconds。
 */
export function costsFromHistory(phases, history = [], {
  machine = 'local', dynamicVisual = null,
  estimates = estimatePhases(phases, history, defaultSeconds, { dynamicVisual }),
} = {}) {
  const samples = fileSamples(history, { machine });
  const dynamic = dynamicVisual?.stale ? new Map() : dynamicCaseSeconds(dynamicVisual?.runners);
  const costs = new Map();
  phases.forEach((phase, index) => {
    const estimate = estimates[index];
    if (!estimate.perFile) return;
    for (const [key, seconds] of fileCosts(samples, { phaseId: phase.id, fallbackPerFile: estimate.perFile, files: phase.files })) costs.set(key, seconds);
    // 60 号：按 case 选中的动态视觉 e2e 文件没有按文件的样本时，按「这一阶段的单文件耗时 + 它的 case 的时间」算，
    // 不然它只按 45 秒参与分配，最重的一个文件会被当成普通文件
    if (phase.kind !== 'e2e') return;
    for (const file of phase.files ?? []) {
      const key = `${phase.id}::${file}`;
      if (dynamic.has(file) && !costs.has(key)) costs.set(key, estimate.perFile + dynamic.get(file));
      // T28：按分片跑时把文件成本按 case 数摊到每一片，分配器才能按真实 case 量在几台机器间平衡
      const units = dynamicShardUnitsForFile(file, phase, dynamicVisual);
      if (!units) continue;
      const totalCost = costs.get(key) ?? (dynamic.has(file) ? estimate.perFile + dynamic.get(file) : estimate.perFile);
      const totalCases = units.reduce((sum, unit) => sum + unit.caseHashes.length, 0);
      if (!(totalCost > 0) || !totalCases) continue;
      for (const unit of units) {
        costs.set(shardCostKey(phase.id, file, unit.shardIndex), totalCost * unit.caseHashes.length / totalCases);
      }
    }
  });
  return costs;
}

/**
 * 算份额用的那一份参考成本（45 号 §5）：每个键只取一台的样本——本机的优先，没有再依次取排第一的那台、其余各台。
 * 2026-12-21 起其余各台的样本也算数。以前只认本机和排第一那台的：一个文件只在别的机器上跑过时（比如排第一的那台上一轮没赶上），
 * 它实际跑了多久没人看，被当成平均耗时，重活分派时就看不出它重。
 * perMachine 是 { [机器 id 或 local]: costsFromHistory 的结果 }；servers 是本轮的分发顺序，排第一的是主力。
 */
export function referenceCosts(perMachine, servers = []) {
  return new Map([
    ...[...servers].reverse().flatMap((target) => [...(perMachine[target.id] ?? [])]),
    ...(perMachine.local ?? []),
  ]);
}

// ---------------------------------------------------------------------------
// 71 号 T-04（§4.1、§6、A-06）：按任务类别 + 单元结构签名 + 并发档的学习预测与文件估时回退
// 既有导出与 sampleSignature / fileSamplesOfReport 规则保持不变。
// ---------------------------------------------------------------------------

/** E2E / 分片工作单元独立启动 Playwright + 测试服务 + profile 的单批启动开销（秒；§3.1 每单元独立 Playwright 调用）。 */
export const UNIT_STARTUP_OVERHEAD_SECONDS = 15;

/** 文件数分档（跨批次借用同档样本，避免「文件组合一变永远零样本」）：0 -> '0'、1 -> '1'、2–4、5–10、11–25、26+。 */
export function unitFileCountBucket(count) {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (n <= 1) return String(n);
  if (n <= 4) return '2-4';
  if (n <= 10) return '5-10';
  if (n <= 25) return '11-25';
  return '26+';
}

function normalizedRepoPath(file) {
  return String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * 单元签名（§4.1 键中的「单元签名」，纯函数）——用「类别内结构档位」而非逐文件列表，保证同类不同文件组合可互借：
 * - shard（非空分片对象）：case 数取 caseHashes.length（或 caseCount/count/cases.length），四舍五入到 10 的倍数（最小 10，未知则不带尾段）：
 *   `shard:<规范文件路径>:<casesBucket>`（未知 case 数时 `shard:<规范文件路径>`）。同 spec 相近 case 量的分片共享样本。
 * - 普通 e2e 批（category 'e2e'）：`e2e-batch:n=<文件数档>:<dynamic|static>`（文件含 .dynamic-visual 规格标 dynamic）。
 * - 整文件动态视觉批（category 'dynamic-frame'，无 shard）：`dynamic-frame:n=<文件数档>`。
 * - 独占性能（category 'exclusive-performance'）：`exclusive-performance:<phaseId>:n=<文件数档>`。
 * - 其余（tooling / game-unit / server-unit / build-typecheck / other）：`<phaseId 或 category>:n=<文件数档>`。
 */
export function unitSignatureOf({ phaseId = '', kind = '', files = [], shard = null, category = null } = {}) {
  const cat = category ?? taskCategoryOf({ phaseId, kind: kind ?? '', files: Array.isArray(files) ? files : [], shard });
  const list = Array.isArray(files) ? files : [];

  if (shard && (typeof shard === 'object' || typeof shard === 'string')) {
    const shardFile = normalizedRepoPath(typeof shard === 'string' ? shard : (shard.file ?? list[0] ?? ''));
    let caseCount = null;
    if (typeof shard === 'object') {
      if (Array.isArray(shard.caseHashes) && shard.caseHashes.length) caseCount = shard.caseHashes.length;
      else if (Number.isFinite(shard.caseCount)) caseCount = Math.max(0, Math.floor(shard.caseCount));
      else if (Number.isFinite(shard.count)) caseCount = Math.max(0, Math.floor(shard.count));
      else if (Array.isArray(shard.cases)) caseCount = shard.cases.length;
    }
    if (caseCount !== null) {
      const casesBucket = Math.max(10, Math.round(caseCount / 10) * 10);
      return `shard:${shardFile}:${casesBucket}`;
    }
    return `shard:${shardFile}`;
  }

  if (cat === 'e2e') {
    const isDynamic = list.some((file) => /\.dynamic-visual[^/]*\.spec\.ts$/.test(normalizedRepoPath(file)));
    return `e2e-batch:n=${unitFileCountBucket(list.length)}:${isDynamic ? 'dynamic' : 'static'}`;
  }
  if (cat === 'dynamic-frame') {
    return `dynamic-frame:n=${unitFileCountBucket(list.length)}`;
  }
  if (cat === 'exclusive-performance') {
    return `exclusive-performance:${phaseId || 'perf'}:n=${unitFileCountBucket(list.length)}`;
  }
  return `${phaseId || cat}:n=${unitFileCountBucket(list.length)}`;
}

/** unitSignatureOf 的单元命名别名（供派发器 / 工作项使用）。 */
export function taskSignatureOfUnit({ phaseId, kind, files, shard, category = null } = {}) {
  return unitSignatureOf({ phaseId, kind, files, shard, category });
}

/**
 * 给分发器 / 全局派发读取的单元预计执行秒数（纯计算，除 resourceHistory.predict 外不读写盘）。
 *
 * 时长来源优先级（§4.1「时长预测取同档 EMA…时间缺样沿用 estimate.mjs 文件估时和启动开销」）：
 * 1. resourceHistory 提供且 predict 返回 known=true 的秒数（同键 EMA / 同类 EMA）：
 *    返回 { seconds: pred.seconds, source: 'resource-key' | 'resource-key+category' | 'resource-category', startupSeconds }；
 * 2. 否则回退现有文件估时模型：
 *    - shard：优先 costsFromHistory 的 shardCostKey（按 case 占比摊好的真实分片成本）+ 启动开销 15s；
 *    - 普通有文件列表且 perFile > 0 的批：startupSeconds（e2e 批用 UNIT_STARTUP_OVERHEAD_SECONDS=15，unit 批用 estimate.base）+ Σ fileCosts/est.perFile；
 *    - 非按文件估时的阶段（build/docs/tooling 无 perFile 历史等）：modelSeconds = estimatePhases(...).whole（base 已含在 whole 内，startupSeconds 记 0 不重复加）。
 *    返回 { seconds: modelSeconds, source: estimate.source（'history' | 'default'）, startupSeconds }。
 */
export function predictUnitSeconds({
  phaseId,
  kind = null,
  files = [],
  shard = null,
  machineId = 'local',
  resourceHistory = null,
  hardwareKey = null,
  concurrencyTier = 1,
  history = [],
  dynamicVisual = null,
  category = null,
} = {}) {
  const list = Array.isArray(files) ? files : [];
  const cat = category ?? taskCategoryOf({ phaseId: phaseId ?? '', kind: kind ?? '', files: list, shard });
  const resolvedKind = kind ?? (
    cat === 'game-unit' || cat === 'server-unit' ? 'unit'
      : cat === 'e2e' || cat === 'dynamic-frame' ? 'e2e'
        : cat === 'tooling' ? 'selftest'
          : cat === 'build-typecheck' ? 'build' : 'static'
  );
  const shardFile = shard ? normalizedRepoPath(typeof shard === 'string' ? shard : (shard.file ?? list[0] ?? '')) : null;
  const phaseFiles = shard ? (shardFile ? [shardFile] : undefined) : (list.length ? list : undefined);
  const phase = phaseFiles ? { id: phaseId ?? cat, kind: resolvedKind, files: phaseFiles } : { id: phaseId ?? cat, kind: resolvedKind };

  const est = estimatePhases([phase], history, defaultSeconds, { dynamicVisual })[0];
  let modelSeconds;
  let startupSeconds;

  if (shard) {
    const costsMap = costsFromHistory([phase], history, { dynamicVisual });
    const shardCost = shardCostKey(phase.id, shardFile, shard.shardIndex);
    const fileCostsMap = fileCosts(fileSamples(history), { phaseId: phase.id, fallbackPerFile: est.perFile || defaultSeconds.e2eFile, files: phase.files });
    let body = Number.isFinite(costsMap.get(shardCost))
      ? costsMap.get(shardCost)
      : (fileCostsMap.get(`${phase.id}::${shardFile}`) ?? (est.perFile || defaultSeconds.e2eFile));
    if (!Number.isFinite(costsMap.get(shardCost)) && typeof shard === 'object' && Array.isArray(shard.caseHashes) && Number.isFinite(shard.totalCases) && shard.totalCases > 0) {
      body *= shard.caseHashes.length / shard.totalCases;
    }
    startupSeconds = UNIT_STARTUP_OVERHEAD_SECONDS;
    modelSeconds = startupSeconds + body;
  } else if (phase.files && phase.files.length > 0 && est.perFile > 0) {
    const costsMap = costsFromHistory([phase], history, { dynamicVisual });
    const fileSum = phase.files.reduce((sum, file) => sum + (costsMap.get(`${phase.id}::${file}`) ?? est.perFile), 0);
    startupSeconds = (cat === 'e2e' || cat === 'dynamic-frame' || phase.kind === 'e2e') ? UNIT_STARTUP_OVERHEAD_SECONDS : est.base;
    modelSeconds = startupSeconds + fileSum;
  } else {
    startupSeconds = 0;
    modelSeconds = est.whole;
  }

  const unitSignature = unitSignatureOf({ phaseId: phase.id, kind: resolvedKind, files: list, shard, category: cat });
  if (resourceHistory && typeof resourceHistory.predict === 'function') {
    let pred = null;
    try {
      pred = resourceHistory.predict({ hardwareKey, category: cat, unitSignature, concurrencyTier, fallbackSeconds: modelSeconds, machineId });
    } catch {
      pred = null;
    }
    if (pred && pred.known === true && Number.isFinite(pred.seconds) && pred.seconds > 0) {
      const tag = pred.source ? `resource-${pred.source}` : 'resource-history';
      return { seconds: pred.seconds, source: tag, startupSeconds };
    }
  }

  return { seconds: modelSeconds, source: est.source, startupSeconds };
}
