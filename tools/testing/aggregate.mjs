import { recoverDeadLease } from '../agent/resources.mjs';
import { aggregateVisualInspection, environmentClass, environmentDifferences, isReviewPending } from './evidence.mjs';
import { missingMandatory, sameFile } from './regression-evidence.mjs';
import { expectedPhaseShards, phaseWorkUnits, publicShardDescriptor, shardCaseCoverage } from './shards.mjs';

export { aggregateVisualInspection, isReviewPending };

/** 这一段是「采集全绿、只差视觉签收」（60 号 §8.3）：blocked 但不是坏段——用例都过了，门禁等签收，不能改到别处重跑 */
export function isReviewPendingPart(report) {
  return !!report && report.status === 'blocked' && isReviewPending(report.visualInspection)
    && (report.phases ?? []).length > 0 && report.phases.every((phase) => phase.status === 'passed');
}

/** 报告里一台机器的名字：本机、（只有一台时的）测试机，或者配置里给的名字（测试服1、测试服2） */
export const machineName = (machine) => (machine === 'local' ? '本机' : machine === 'remote' ? '测试机' : String(machine));

const parseReport = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 一段运行的结果写成 judgeRun 认的形式：本机 runner 是 run() 给的 { code, signal, stdout, stderr, failed }，测试服是 rsh() 给的 { exitCode, ... }。 */
export const runOutcome = (result) => (result ? { ...result, exitCode: result.exitCode ?? result.code ?? null } : null);

/**
 * 一段运行的结果能不能直接拿来合成报告。用例真的失败（退出码 1）算结果，不算 broken；
 * 没给出可用的报告（通道断了、没有输出、阻塞、过期、退出码 2 以上）才是 broken，调用方要把这一段改到别处重跑。
 */
export function judgeRun(result, required = true) {
  const report = result?.stdout ? parseReport(result.stdout) : null;
  const broken = (required && !result) || Boolean(result) && (!report || result.failed || (result.exitCode >= 2 || ['blocked', 'stale'].includes(report.status)) && !isReviewPendingPart(report));
  return { report, broken };
}

/** 这一段的结果是不是「用例没过」（而不是工具、环境的毛病）：退出码 1、报告也读得出来、状态是 failed。只有这种才算用例失败。 */
export function hasTestFailures(result) {
  if (!result || result.transportError || result.exitCode !== 1) return false;
  const { report } = judgeRun(result, true);
  return !!report && report.status === 'failed';
}

/** 这一段是不是坏了（工具、环境的毛病：没报告、通道断、退出码 2 以上、被挡、过期）。result 的退出码在 exitCode 或 code 里都认。 */
export function isBrokenRun(result) {
  return judgeRun(runOutcome(result), true).broken;
}

/**
 * 本机 runner 过期、阻塞或未给出可用报告时，返回门禁提前结束的原因。
 * 用例失败照常合成，单台测试服故障由分发器恢复未完成的工作。
 */
export function earlyExitReason(result, side) {
  if (!result) return null;
  const outcome = runOutcome(result);
  if (side !== 'local' || !isBrokenRun(outcome)) return null;
  const { report } = judgeRun(outcome, true);
  const why = report ? `${report.status}${report.error ? '：' + String(report.error).split('\n')[0] : '（报告里没有写原因）'}` : `没有给出报告（退出码 ${outcome.exitCode ?? '没有'}）`;
  return `本机 runner 没有跑完（${why}），这一段提前结束`;
}

/**
 * 本机上一轮被提前结束后留下的重任务租约：并行的 verify 跨机早退时会直接结束本机 runner，它来不及释放；
 * 不收的话下一轮本机 runner 一启动就被挡住，每一轮都报「本机 runner 没有给出报告」（2026-12-10 第一轮多机验证之后
 * 本机连续三轮都是这样）。规则和回收都是 tools/agent/resources.mjs 的 recoverDeadLease（所有入口共用那一条）：
 * 持有者和登记的进程都确认退出才收得回，和测试服那边 remote.ps1 的做法一样。返回一句给调用方转出去的进度说明；没什么可收返回 null。
 */
export async function recoverLocalLease(rules) {
  return recoverDeadLease(rules);
}

/**
 * 本机 runner 这一段用不了时，报告里写一句能照着做的话。
 * - runner 给了报告（被挡住、过期……）：说它的状态和它自己写的原因，不再退回去拿标准错误的最后一行当原因；
 * - 真的没有报告：退出码、信号、标准错误的最后几行，和完整输出的日志路径（log 没给时只给最后一行，和以前一样）。
 */
export function describeBrokenLocal(local, result, { log } = {}) {
  const report = local?.report;
  if (report) {
    if (report.error) return `本机 runner 没有跑起来：${report.error}`;
    return `本机 runner 没有跑完：状态 ${report.status ?? '未知'}，报告里没有写原因` + (report.reportPath ? `（报告：${report.reportPath}）` : '');
  }
  const outcome = runOutcome(result);
  const lines = (outcome?.stderr ?? '').split('\n').filter((line) => line.trim());
  const said = `本机 runner 没有给出报告：${lines.pop() ?? ''}`;
  if (!log) return said;
  const tail = lines.slice(-4).join(' | ');
  return `${said}（退出码 ${outcome?.exitCode ?? '没有'}${outcome?.signal ? `，信号 ${outcome.signal}` : ''}${outcome?.failed && !outcome?.code ? '，进程没能启动' : ''}；标准错误的最后几行：${tail || '没有输出'}；完整输出见 ${log}）`;
}

/** 两边的运行结果（本机 + 一台测试机）。一台一台地看用 judgeRun。 */
export function judgeRuns(localResult, remoteResult) {
  const local = judgeRun(localResult, false);
  const remote = judgeRun(remoteResult, true);
  return { localReport: local.report, remoteReport: remote.report, localBroken: local.broken, remoteBroken: remote.broken };
}

/**
 * 一轮跑完要不要保存证据（保存了，之后同样的内容再跑就会直接复用）。
 * - 诊断运行（--include-quarantined）连隔离清单里的用例一起跑，就算全过也不保存、不被复用：它的结果不能当完成证据。
 * - 只跑清单里一部分的运行（--run，分发时每台机器各跑一段）没有跑完整个计划，也不保存；合成的那一份才保存。
 *   --retry-failed 合成后的那一份是整个计划的结论，照常按这一条保存（只有全绿才存）。
 * - 采基线（--keep-going）不在这里管：它只改「失败之后停不停」，全部通过时跑的是同一批用例、结果相同，照常保存。
 */
export function savesEvidence(code, { includeQuarantined = false, subset = false, reviewPending = false } = {}) {
  if (includeQuarantined || subset) return false;
  if (code === 0) return true;
  // 60 号 §8.3：采集全绿、只差视觉签收的那一轮（blocked，退出码 2）也留证据——但它不是「完整通过证据」：
  // readValidEvidence / readEvidenceDetail 读它时必须重新核对审阅已签全，没签全永远读不出
  return code === 2 && reviewPending;
}

/**
 * 多机可合成等价白名单（44 号 §7.3）：几台机器的环境是不是同一类。不一样就合成不了同一份报告。
 * 返回不一致的字段；一致（或者都没有环境信息，比如老报告）时返回空数组。
 *
 * 必须全机一致的只有这几项：浏览器的渠道和大版本、Playwright 版本、Node 大版本、主平台和架构、锁文件哈希、
 * 会影响测试行为的那些环境变量（名字和值都要一样，值按哈希比）。Chrome 装在哪个目录、文件的修改时间、系统补丁号、
 * 浏览器的补丁号属于机器私有，不比（各台机器的 Chrome 自动更新有先有后，补丁号经常差一两个）。单机的证据键照旧整份都算，不放宽。
 */
export function environmentMismatches(parts) {
  const contexts = parts.map(({ report }) => report?.context ?? null);
  if (parts.length < 2 || contexts.every((context) => !context)) return [];
  const classes = contexts.map((context) => (context ? environmentClass(context) : null));
  const mismatches = ['browser', 'playwright', 'nodeMajor', 'platform', 'arch', 'lockfiles', 'environment']
    .filter((field) => new Set(classes.map((klass) => (klass ? JSON.stringify(klass[field]) : 'unknown'))).size > 1)
    .map((field) => ({ field, values: parts.map(({ machine }, index) => ({ machine, value: classes[index]?.[field] ?? null })) }));
  const variables = environmentDifferences(contexts);
  if (variables.length) mismatches.push({ field: 'environmentValues', variables });
  return mismatches;
}

// 一条用例算「过了、可以复用」的状态：真正通过的、旧构建不在所以不适用的、按冻结设备规则延后的（45 号 / 46 号的口径）。
// 失败、重试后才过（flaky）、意外跳过、没跑的都不算，--retry-failed 时要再跑
const SETTLED = new Set(['passed', 'expected', 'notApplicable', 'deferred']);
// 算「意外跳过」的几种状态，和 regression-evidence.mjs 的 SKIPPED 是同一份
export const UNEXPECTED_SKIP = new Set(['skipped', 'pending', 'todo', 'disabled']);
// 一条用例算「没过」的状态（Playwright 的 unexpected / flaky，vitest 的 failed，被提前结束的 notRun）
export const FAILED_TEST = new Set(['failed', 'unexpected', 'timedOut', 'interrupted', 'flaky', 'notRun']);

/** 一条用例结果属于计划里的哪个文件：按路径后缀比（regression-evidence.mjs 的 sameFile；vitest 给的是机器上的绝对路径，Playwright 给的是 testDir 下的相对路径） */
const fileOf = (test, files) => files.find((file) => sameFile(test.file ?? String(test.id ?? '').split(' > ')[0], file));

/**
 * --retry-failed：对照之前那一轮的合成报告，计划里的每个阶段 / 文件哪些可以复用、哪些要再跑。
 * - 没有文件的阶段（docs、tooling、game-build……）：那一轮至少有一处跑通过、而且没通过的那几处都只是被提前结束的，才算过；
 * - 有文件的阶段（单测、端到端、带逐条结果的 tooling）：一个文件的每条用例都是「过了」的状态才算过；一条结果都没有、
 *   或有失败 / 意外跳过 / 没跑的用例，这个文件就再跑（门禁模式在第一条失败处停下，它后面的文件都没有结果，自然都要再跑）；
 * - 那一轮根本没跑到的阶段整个再跑。
 * 返回 { again: [{ id, files? }], reused: [{ id, files?, machines }] }，都按计划顺序。
 */
export function retryParts(plan, earlier) {
  const again = [];
  const reused = [];
  const machineOf = (test) => test.machine ?? 'local';
  for (const phase of plan.tests) {
    const before = (earlier?.phases ?? []).find((entry) => entry.id === phase.id);
    if (!before) {
      again.push({ id: phase.id, files: phase.files });
      continue;
    }
    const runs = before.runs ?? [{ machine: 'local', status: before.status, durationMs: before.durationMs, log: before.log }];
    const tests = before.tests ?? [];
    if (!Array.isArray(phase.files)) {
      const passed = runs.filter((run) => run.status === 'passed');
      // 没通过的那几处如果都只是「被别处的失败提前结束」，这一阶段在该跑的地方都过了
      const onlyCut = runs.filter((run) => run.status !== 'passed').every((run) => run.earlyExit || run.status === 'aborted');
      if (passed.length && onlyCut) reused.push({ id: phase.id, machines: [...new Set(passed.map(({ machine }) => machine))] });
      else again.push({ id: phase.id });
      continue;
    }
    const expectedShards = expectedPhaseShards(phase, plan.dynamicVisual);
    if (expectedShards.length) {
      // T28：按分片核对——只重跑失效 / 缺失的分片，通过的分片复用；普通文件仍按文件核对
      const { ordinaryFiles } = phaseWorkUnits(phase, plan.dynamicVisual);
      const beforeShards = Array.isArray(before.shards) ? before.shards : [];
      const shardTests = (unit) => tests.filter((test) => test.shardIndex === unit.shardIndex && (test.shardFile === unit.file || fileOf(test, [unit.file]) === unit.file));
      const shardPassed = (unit) => {
        const entries = beforeShards.filter((entry) => entry.file === unit.file && entry.shardIndex === unit.shardIndex);
        if (entries.length !== 1) return false;
        const entry = entries[0];
        if (entry.status !== 'passed' || (entry.code !== undefined && entry.code !== 0)) return false;
        const testsForShard = shardTests(unit);
        return testsForShard.length > 0 && testsForShard.every((test) => SETTLED.has(test.status));
      };
      const redoShards = expectedShards.filter((unit) => !shardPassed(unit));
      const keptShards = expectedShards.filter((unit) => shardPassed(unit));
      const ordinaryResults = new Map(ordinaryFiles.map((file) => [file, []]));
      for (const test of tests) {
        if (test.shardIndex !== undefined) continue;
        const file = fileOf(test, ordinaryFiles);
        if (file) ordinaryResults.get(file).push(test);
      }
      const redoFiles = ordinaryFiles.filter((file) => !ordinaryResults.get(file).length || ordinaryResults.get(file).some((test) => !SETTLED.has(test.status)));
      const keptFiles = ordinaryFiles.filter((file) => !redoFiles.includes(file));
      if (redoFiles.length || redoShards.length) {
        again.push({
          id: phase.id,
          ...(redoFiles.length ? { files: redoFiles } : {}),
          ...(redoShards.length ? { shards: redoShards.map(publicShardDescriptor) } : {}),
        });
      }
      if (keptFiles.length || keptShards.length) {
        const machines = new Set();
        for (const file of keptFiles) for (const test of ordinaryResults.get(file)) machines.add(machineOf(test));
        for (const unit of keptShards) {
          const entries = beforeShards.filter((entry) => entry.file === unit.file && entry.shardIndex === unit.shardIndex);
          for (const entry of entries) if (entry.machine) machines.add(entry.machine);
          for (const test of shardTests(unit)) machines.add(machineOf(test));
        }
        if (!machines.size) machines.add('local');
        reused.push({
          id: phase.id,
          ...(keptFiles.length ? { files: keptFiles } : {}),
          ...(keptShards.length ? { shards: keptShards.map(publicShardDescriptor) } : {}),
          machines: [...machines],
        });
      }
      continue;
    }
    const results = new Map(phase.files.map((file) => [file, []]));
    for (const test of tests) {
      const file = fileOf(test, phase.files);
      if (file) results.get(file).push(test);
    }
    const redo = phase.files.filter((file) => !results.get(file).length || results.get(file).some((test) => !SETTLED.has(test.status)));
    const kept = phase.files.filter((file) => !redo.includes(file));
    if (kept.length) reused.push({ id: phase.id, files: kept, machines: [...new Set(kept.flatMap((file) => results.get(file).map(machineOf)))] });
    if (redo.length) again.push({ id: phase.id, files: redo });
  }
  return { again, reused };
}

/**
 * 重跑用的工作计划：tests 只留要再跑的阶段（有文件的只留要再跑的文件），其余字段和原计划一样。
 * dependencies 是「被依赖的阶段」（split.mjs 的 REQUIRES：跑端到端要先在同一台机器上构建）里这次不用重跑、但只要端到端在
 * 重跑清单里就得跟着跑的那几个：它们留在 tests 里（assignPhases 看到端到端就会给跑端到端的那台加上），不是重跑项。
 */
export function retryWorkPlan(plan, { again }, dependencies) {
  const ids = new Set(again.map(({ id }) => id));
  const tests = plan.tests.flatMap((phase) => {
    if (ids.has(phase.id)) {
      const entry = again.find(({ id }) => id === phase.id);
      if (entry.shards?.length) {
        const copy = { ...phase };
        // 分片的文件也要在 files 里（2026-12-19 收口 T02）：普通文件和分片都有要重跑的时候，以前只留普通文件，
        // 分片的文件不在清单上，分配时这一片的分片就没人跑——既没复用，也没派出去
        if (Array.isArray(entry.files)) {
          const shardFiles = new Set(entry.shards.map((shard) => shard.file));
          copy.files = [...new Set([...entry.files, ...phase.files.filter((file) => shardFiles.has(file))])];
        } else if (Array.isArray(phase.files)) {
          const wanted = new Set(entry.shards.map((shard) => shard.file));
          copy.files = phase.files.filter((file) => wanted.has(file));
        }
        copy.shards = entry.shards.map(publicShardDescriptor);
        return [copy];
      }
      return entry.files ? [{ ...phase, files: entry.files }] : [{ ...phase }];
    }
    return dependencies.includes(phase.id) ? [{ ...phase, dependencyOnly: true }] : [];
  });
  return { ...plan, tests };
}

/**
 * 复用的那几部分写成 mergeReports 认的 parts：按之前那一轮报告里记的机器分组，每台一份「报告」，只含复用的阶段和文件，
 * 状态是通过、带原来的用例结果和日志路径，环境用那一轮报告的 context（合成时照常做环境等价核对）。
 * 每一处都标着 reused: <那一轮的 runId>，合成后的报告据此写明哪些是从哪一轮复用来的。
 */
export function reusedParts(earlier, reused) {
  const grouped = new Map();
  for (const entry of reused) {
    const before = (earlier?.phases ?? []).find((phase) => phase.id === entry.id);
    if (!before) continue;
    const machines = entry.machines?.length ? entry.machines : ['local'];
    for (const machine of machines) {
      // 这一轮报告里这台机器跑这一段的那一条（单机报告没有 runs，整段就是它自己的那一条）
      const run = before.runs ? before.runs.find((item) => item.machine === machine) : { machine, status: before.status, durationMs: before.durationMs, log: before.log };
      if (!run) continue;
      const machineTests = (before.tests ?? [])
        .filter((test) => (test.machine ?? 'local') === machine)
        .map((test) => ({ ...test, reused: earlier.runId, executedRunId: test.executedRunId ?? earlier.runId }));
      const ordinaryTests = entry.files
        ? machineTests.filter((test) => test.shardIndex === undefined && fileOf(test, entry.files))
        : [];
      const beforeShards = Array.isArray(before.shards) ? before.shards : [];
      const reusedShardUnits = [];
      const shardTests = [];
      for (const shard of entry.shards ?? []) {
        const found = beforeShards.filter((item) => item.file === shard.file && item.shardIndex === shard.shardIndex
          && (item.machine === undefined || item.machine === machine));
        if (!found.length) continue;
        reusedShardUnits.push(...found.map((item) => ({
          ...item, status: 'passed', code: 0, reused: earlier.runId, executedRunId: item.executedRunId ?? earlier.runId,
          ...(item.machine === undefined ? { machine: undefined } : {}),
        })));
        for (const test of machineTests) {
          if (test.shardIndex === shard.shardIndex && (test.shardFile === shard.file || fileOf(test, [shard.file]) === shard.file)) shardTests.push(test);
        }
      }
      const hasShardPart = entry.shards?.length > 0;
      const tests = hasShardPart ? [...ordinaryTests, ...shardTests] : (entry.files ? ordinaryTests : machineTests);
      const { error, category, shards: _oldShards, ...rest } = before;
      const touchedFiles = entry.files
        ? entry.files
        : (hasShardPart ? [...new Set(reusedShardUnits.map((shard) => shard.file))] : before.files);
      const phase = {
        ...rest, ...(category === 'cleanup' ? { category } : {}), status: 'passed', code: 0, files: touchedFiles, tests, unexpectedSkips: 0,
        durationMs: run.durationMs ?? null, log: run.log, reused: earlier.runId,
        ...(hasShardPart ? { shards: reusedShardUnits.filter(Boolean).map((shard) => ({ ...shard, machine })) } : {}),
        runs: [{
          machine, status: 'passed', durationMs: run.durationMs ?? null,
          files: entry.files ? entry.files.length : (hasShardPart ? new Set(reusedShardUnits.map((shard) => shard.file)).size : run.files ?? null),
          log: run.log, reused: earlier.runId,
        }],
      };
      if (!grouped.has(machine)) grouped.set(machine, { machine, report: { context: earlier.context, reused: earlier.runId, phases: [] } });
      grouped.get(machine).report.phases.push(phase);
    }
  }
  return [...grouped.values()];
}

/** 一份结果里某个单元的结论：文件看含它的那一批，分片看它自己那一条；没有按单元记的（一次到底的那种）看整段 */
function unitStatusIn(outcome, file, shardIndex) {
  return shardIndex === undefined
    ? (outcome.batches ?? []).find((batch) => (batch.files ?? []).includes(file))?.status ?? outcome.status ?? null
    : (outcome.shards ?? []).find((entry) => entry.file === file && entry.shardIndex === shardIndex)?.status ?? null;
}

/** 真实断言失败与基础设施故障严格区分：只有真正跑出了 failing/unexpected 用例，或批次/分片 code === 1（非 blocked/code 2），才算真实业务断言失败（dedupeParts 与 validateUnitConclusions 共用） */
function isAssertionFailureIn(report, phaseId, file, shardIndex) {
  const phase = (report?.phases ?? []).find((entry) => entry.id === phaseId);
  if (!phase) return false;
  if (shardIndex !== undefined) {
    const shard = (phase.shards ?? []).find((entry) => entry.file === file && entry.shardIndex === shardIndex);
    if (shard && (shard.code === 2 || shard.status === 'blocked')) return false;
    const shardTests = (phase.tests ?? []).filter((test) => test.shardIndex === shardIndex && (test.shardFile === file || fileOf(test, [file]) === file));
    if (shardTests.some((test) => test.status === 'failed' || test.status === 'unexpected' || test.status === 'timedOut' || test.status === 'interrupted')) return true;
    return shard?.code === 1;
  }
  const batch = (phase.batches ?? []).find((entry) => (entry.files ?? []).includes(file));
  if (batch && (batch.code === 2 || batch.status === 'blocked')) return false;
  const fileTests = (phase.tests ?? []).filter((test) => fileOf(test, [file]));
  if (fileTests.some((test) => test.status === 'failed' || test.status === 'unexpected' || test.status === 'timedOut' || test.status === 'interrupted')) return true;
  return batch?.code === 1 || (!batch && phase.code === 1 && fileTests.length === 0);
}

/**
 * 长尾再分配以后去重（2026-12-18 快速收口 V3）：同一个单元可能在两处都有结果——原机器在收到「别跑了」之前就已经开始了它，
 * 接过去的机器也跑了。合成以前每个单元只留一份：所有者（reassignments 里接过它的那台）那一份；没有登记所有者的重复留先出现的那一份。
 * 被去掉的那一份只删这个单元（文件 / 分片 / 它的用例），这一段里别的结果照常保留，结论按剩下的单元重算；删完什么都没有的那一段整个去掉。
 * 去重不改变口径：两处结论不一样时照样以所有者那一份为准，但两边各是什么结论记在 duplicates 里，报告和控制台都会说。
 *
 * reassignments：distribute.mjs 记的 [{ phase, files } | { phase, file, shardIndex }, to }]（to 是 parts 里用的机器名）。
 * 返回 { parts, duplicates: [{ phase, unit, kept: { machine, status }, dropped: { machine, status } }] }。
 */
export function dedupeParts(plan, parts, { reassignments = [] } = {}) {
  const owner = new Map();
  for (const move of reassignments) {
    const keys = Array.isArray(move.files) ? move.files.map((file) => 'file:' + file) : move.file ? ['shard:' + move.file + '#' + move.shardIndex] : [];
    for (const key of keys) owner.set(move.phase + '::' + key, move.to);
  }
  // 每个单元出现在哪几份 part 里（按 parts 的顺序；同一台机器的两段算两份）
  const where = new Map();
  parts.forEach(({ report }, index) => {
    for (const phase of report?.phases ?? []) {
      const shardFiles = new Set((phase.shards ?? []).map((shard) => shard.file));
      for (const file of phase.files ?? []) if (!shardFiles.has(file)) note(where, phase.id + '::file:' + file, index);
      for (const shard of phase.shards ?? []) note(where, phase.id + '::shard:' + shard.file + '#' + shard.shardIndex, index);
    }
  });
  const keeperOf = (key, phaseId, file, shardIndex) => {
    const list = where.get(key) ?? [];
    if (list.length < 2) return { index: -1, preservedAssertionFailure: false };
    const wanted = owner.get(key);
    const chosen = wanted === undefined ? list[0] : (list.find((index) => parts[index].machine === wanted) ?? list[0]);
    // R03：去重绝不掩盖真实业务断言失败——如果被选中的所有者通过了，但另一份真实跑出了断言失败，必须保留失败结果
    if (!isAssertionFailureIn(parts[chosen].report, phaseId, file, shardIndex)) {
      const failing = list.find((index) => index !== chosen && isAssertionFailureIn(parts[index].report, phaseId, file, shardIndex));
      if (failing !== undefined) return { index: failing, preservedAssertionFailure: true };
    }
    return { index: chosen, preservedAssertionFailure: false };
  };
  const duplicates = [];
  const out = [];
  parts.forEach(({ machine, report }, index) => {
    if (!report) { out.push({ machine, report }); return; }
    const phases = [];
    let changed = false;
    for (const phase of report.phases ?? []) {
      const originalShards = phase.shards ?? [];
      const dropFiles = new Set();
      const dropShards = new Set();
      const seenDroppedBatches = new Set();
      // R06：多文件批次若存在「部分文件有精确用例耗时、部分文件无精确耗时」，必须在批次级别统一退回一次 batch.durationMs，
      // 严禁对有耗时文件累加 testDuration 又对无耗时文件再累加完整 batch.durationMs
      const hasExactFileDuration = (file) => {
        const ft = (phase.tests ?? []).filter((test) => fileOf(test, [file]));
        return ft.length > 0 && ft.every((test) => Number.isFinite(test.durationMs)) && ft.reduce((sum, test) => sum + test.durationMs, 0) > 0;
      };
      const willDropFile = (file) => {
        const { index: keeper } = keeperOf(phase.id + '::file:' + file, phase.id, file, undefined);
        return keeper !== -1 && keeper !== index;
      };
      const batchUseWholeDuration = new Map();
      for (const batch of phase.batches ?? []) {
        const batchFiles = batch.files ?? [];
        if (batchFiles.length <= 1 || !Number.isFinite(batch.durationMs)) continue;
        const droppedHere = batchFiles.filter((file) => !originalShards.some((shard) => shard.file === file) && (phase.files ?? []).includes(file) && willDropFile(file));
        if (!droppedHere.length) continue;
        batchUseWholeDuration.set(batch, !droppedHere.every(hasExactFileDuration));
      }
      // 一份结果里某个单元的结论（与 validateUnitConclusions 共用同一函数）
      const statusIn = unitStatusIn;
      const consider = (file, shardIndex) => {
        const key = phase.id + '::' + (shardIndex === undefined ? 'file:' + file : 'shard:' + file + '#' + shardIndex);
        const { index: keeper, preservedAssertionFailure } = keeperOf(key, phase.id, file, shardIndex);
        if (keeper === -1 || keeper === index) return;
        (shardIndex === undefined ? dropFiles : dropShards).add(shardIndex === undefined ? file : file + '#' + shardIndex);
        const keptPhase = (parts[keeper].report?.phases ?? []).find((entry) => entry.id === phase.id) ?? {};
        const keptStatus = statusIn(keptPhase, file, shardIndex);
        const droppedStatus = statusIn(phase, file, shardIndex);
        let droppedDurationMs = 0;
        if (shardIndex === undefined) {
          const perFileTests = (phase.tests ?? []).filter((test) => fileOf(test, [file]));
          const testDuration = perFileTests.reduce((sum, test) => sum + (Number.isFinite(test.durationMs) ? test.durationMs : 0), 0);
          const batch = (phase.batches ?? []).find((entry) => (entry.files ?? []).includes(file));
          // R06：同批次含多个文件时，若存在部分/全部文件缺精确用例耗时，整批只计一次 batch.durationMs；仅全部被丢弃文件均有精确耗时时才逐文件累计
          if (batch && (batch.files ?? []).length === 1 && Number.isFinite(batch.durationMs)) {
            droppedDurationMs = batch.durationMs;
          } else if (batch && Number.isFinite(batch.durationMs)) {
            if (batchUseWholeDuration.get(batch)) {
              if (!seenDroppedBatches.has(batch)) {
                seenDroppedBatches.add(batch);
                droppedDurationMs = batch.durationMs;
              }
            } else {
              droppedDurationMs = testDuration;
            }
          } else if (testDuration > 0 && perFileTests.every((test) => Number.isFinite(test.durationMs))) {
            droppedDurationMs = testDuration;
          }
        } else {
          droppedDurationMs = (originalShards.find((entry) => entry.file === file && entry.shardIndex === shardIndex)?.durationMs)
            ?? (phase.tests ?? []).filter((test) => test.shardIndex === shardIndex && (test.shardFile === file || fileOf(test, [file]) === file)).reduce((sum, test) => sum + (Number.isFinite(test.durationMs) ? test.durationMs : 0), 0);
        }
        duplicates.push({
          phase: phase.id, unit: shardIndex === undefined ? file : `${file}#${shardIndex}`,
          kept: { machine: parts[keeper].machine, status: keptStatus },
          dropped: { machine, status: droppedStatus },
          droppedDurationMs: Number.isFinite(droppedDurationMs) ? droppedDurationMs : 0,
          conflict: keptStatus !== null && droppedStatus !== null && keptStatus !== droppedStatus,
          ...(preservedAssertionFailure ? { preservedAssertionFailure: true } : {}),
        });
      };
      for (const file of phase.files ?? []) if (!originalShards.some((shard) => shard.file === file)) consider(file, undefined);
      for (const shard of originalShards) consider(shard.file, shard.shardIndex);
      if (!dropFiles.size && !dropShards.size) { phases.push(phase); continue; }
      const shards = originalShards.filter((shard) => !dropShards.has(shard.file + '#' + shard.shardIndex));
      const files = (phase.files ?? []).filter((file) => !dropFiles.has(file)
        && (!originalShards.some((shard) => shard.file === file) || shards.some((shard) => shard.file === file)));
      // 这一段里这个阶段的单元全被别的机器的那一份代替了：这一段不再报这个阶段
      if ((phase.files ?? []).length && !files.length && !shards.length) { changed = true; continue; }
      const tests = (phase.tests ?? []).filter((test) => (test.shardIndex !== undefined
        ? !dropShards.has((test.shardFile ?? fileOf(test, phase.files) ?? '') + '#' + test.shardIndex)
        : !dropFiles.has(fileOf(test, phase.files))));
      const batches = (phase.batches ?? []).filter((batch) => !(batch.files ?? []).every((file) => dropFiles.has(file)));
      const units = (phase.units ?? []).filter((unit) => (unit.kind === 'shard'
        ? !dropShards.has(unit.file + '#' + unit.shardIndex)
        : !(unit.files ?? []).every((file) => dropFiles.has(file))));
      const left = [...batches, ...shards, ...(batches.length || shards.length ? [] : units.filter((unit) => unit.kind === 'batch'))];
      // 整段自己出的问题（不是哪一个单元带来的，例如采集合并失败）不因为去掉几个单元而消失
      const carried = phase.code === 2 && !left.some((entry) => entry.code === 2) && !!phase.error && !left.some((entry) => entry.error === phase.error);
      const failing = left.some((entry) => entry.code === 2 || entry.status === 'blocked') ? 2
        : left.some((entry) => (entry.code ?? (entry.status === 'passed' ? 0 : 1)) !== 0) ? 1 : 0;
      // 没有按单元记结论的那一份（一次到底的、复用来的）：按留下来的用例算
      const code = carried || failing === 2 ? 2 : failing === 1 || tests.some((test) => FAILED_TEST.has(test.status)) ? 1 : 0;
      const errors = [...new Set([...left.flatMap((entry) => (entry.error ? [entry.error] : [])), ...(carried ? [phase.error] : [])])];
      changed = true;
      const { category, batches: _batches, shards: _shards, units: _units, ...rest } = phase;
      phases.push({
        ...rest, files, tests, ...(batches.length ? { batches } : {}), ...(shards.length ? { shards } : {}), ...(units.length ? { units } : {}),
        ...(code !== 0 && category !== undefined ? { category } : {}),
        code, status: code === 0 ? 'passed' : 'failed', error: errors.length ? errors.join('；') : undefined,
        unexpectedSkips: tests.filter((test) => UNEXPECTED_SKIP.has(test.status)).length,
        durationMs: left.length ? left.reduce((sum, entry) => sum + (entry.durationMs ?? 0), 0) : phase.durationMs,
      });
    }
    if (phases.length) out.push({ machine, report: changed ? { ...report, phases } : report });
  });
  return { parts: out, duplicates };
}

function note(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}


/**
 * 把几台机器各自跑一部分的报告合成一份完整报告（阶段顺序和计划一致）。
 * parts: [{ machine, report }]，machine 是 'local'、'remote' 或者配置里的名字。任何一段没跑完的阶段都算 blocked（退出码 2）。
 *
 * earlyExit: [{ machine, phases: [{ id, files }], reason }] 是门禁模式下因为本机 runner 无法完成而提前结束的那几段：
 * 它们本来要跑的阶段记成「提前结束、没跑」（notRun，不是 pass 也不是 fail），不算「没覆盖」。采基线和诊断模式不会传这个。
 *
 * 某一段的报告带 reused: <runId>（reusedParts 给的）时，合成后这一阶段的 runs 里照旧带着它：报告能说清哪些结果是复用来的。
 */
export function mergeReports(plan, parts, { earlyExit = [] } = {}) {
  const outcomes = new Map();
  for (const { machine, report } of parts) {
    for (const phase of report?.phases ?? []) {
      if (!outcomes.has(phase.id)) outcomes.set(phase.id, []);
      outcomes.get(phase.id).push({ machine, phase });
    }
  }
  const phases = [];
  let unexpectedSkips = 0;
  let statusCode = 0;
  for (const planned of plan.tests) {
    const runs = outcomes.get(planned.id) ?? [];
    const cut = earlyExit
      .map((entry) => ({ machine: entry.machine, reason: entry.reason, run: entry.phases.find((run) => run.id === planned.id) }))
      .filter((entry) => entry.run);
    if (!runs.length && !cut.length) continue;
    const failed = runs.filter(({ phase }) => phase.status !== 'passed');
    let coverage = 'full';
    if (Array.isArray(planned.files)) {
      const covered = new Set(runs.flatMap(({ phase }) => [
        ...(phase.files ?? []),
        ...(Array.isArray(phase.shards) ? phase.shards.map((shard) => shard.file) : []),
      ]));
      // 提前结束的那一段本来要跑的文件也算「安排过」：它们没跑是因为别处已经失败了，不是漏了
      for (const entry of cut) {
        for (const file of entry.run.files ?? planned.files) covered.add(file);
        for (const shard of entry.run.shards ?? []) covered.add(shard.file);
      }
      coverage = planned.files.every((file) => covered.has(file)) ? 'full' : 'partial';
    }
    // T28：动态视觉分片的并集必须等于计划、没有重复；缺片 / 重复 / case 对不上都不能算全覆盖
    const shardProblems = [];
    const expectedShards = expectedPhaseShards(planned, plan.dynamicVisual);
    if (expectedShards.length) {
      const allShardEntries = runs.flatMap(({ machine, phase }) => (phase.shards ?? []).map((shard) => ({ ...shard, machine })));
      const cutShards = cut.flatMap(({ run }) => run.shards ?? []);
      for (const expected of expectedShards) {
        const matching = allShardEntries.filter((entry) => entry.file === expected.file && entry.shardIndex === expected.shardIndex);
        if (matching.length > 1) shardProblems.push(`shard ${expected.file}#${expected.shardIndex} is reported by ${matching.length} runs (${matching.map((entry) => machineName(entry.machine)).join(', ')})`);
        else if (!matching.length) {
          const arranged = cutShards.some((shard) => shard.file === expected.file && shard.shardIndex === expected.shardIndex);
          if (!arranged) shardProblems.push(`shard ${expected.file}#${expected.shardIndex} was not run`);
        }
      }
      const byFile = new Map();
      for (const entry of allShardEntries) {
        if (!byFile.has(entry.file)) byFile.set(entry.file, []);
        byFile.get(entry.file).push(entry);
      }
      for (const runner of plan.dynamicVisual?.runners ?? []) {
        if (runner.kind !== 'e2e' || runner.wholeFile || !(runner.count > 0) || !Array.isArray(runner.shards)) continue;
        if (!planned.files?.includes(runner.file)) continue;
        const entries = byFile.get(runner.file) ?? [];
        if (entries.length) shardProblems.push(...shardCaseCoverage(runner, entries).map((problem) => `${runner.file}: ${problem}`));
      }
      for (const entry of allShardEntries) {
        const plannedShard = expectedShards.some((unit) => unit.file === entry.file && unit.shardIndex === entry.shardIndex && (unit.selectionKey ?? null) === (entry.selectionKey ?? null));
        if (!plannedShard) shardProblems.push(`shard ${entry.file}#${entry.shardIndex} is not part of this plan's selection`);
      }
      if (shardProblems.some((problem) => !/was not run$/.test(problem))) coverage = 'partial';
      else if (cutShards.length && shardProblems.length) coverage = 'partial';
    }
    if (coverage !== 'full') statusCode ||= 2;
    for (const { phase } of runs) {
      unexpectedSkips += phase.unexpectedSkips ?? 0;
      statusCode ||= phase.code === 2 ? 2 : phase.code ? 1 : 0;
    }
    const { partial: _partial, ...first } = runs.length ? runs[0].phase : { id: planned.id, kind: planned.kind, status: 'failed', code: 1, tests: [], unexpectedSkips: 0 };
    // 提前结束的阶段记为未完成；整轮的阻塞或过期状态由分发器决定。
    if (cut.length && statusCode < 2) statusCode ||= 1;
    const code = (coverage !== 'full' || shardProblems.length) && !failed.length && !cut.length ? 2
      : Math.max(0, ...failed.map(({ phase }) => phase.code ?? 1), cut.length ? 1 : 0, shardProblems.length && !cut.length ? 2 : 0);
    const shardEntries = runs.flatMap(({ machine, phase }) => (phase.shards ?? []).map((shard) => ({ ...shard, machine })));
    const errorLines = [
      ...failed.map(({ machine, phase }) => (machine === 'local' ? '' : machineName(machine) + '：') + (phase.error ?? phase.status)),
      ...cut.map(({ machine, reason }) => machineName(machine) + '：' + reason),
      ...(coverage !== 'full' && !cut.length ? ['各台机器跑过的文件没有覆盖计划里的全部文件'] : []),
      ...shardProblems,
    ].filter(Boolean);
    phases.push({
      ...first,
      id: planned.id,
      files: planned.files,
      status: failed.length || cut.length || coverage !== 'full' || shardProblems.length ? 'failed' : 'passed',
      code,
      error: errorLines.length ? errorLines.join('；') : undefined,
      durationMs: runs.length ? Math.max(...runs.map(({ phase }) => phase.durationMs ?? 0)) : null,
      tests: [
        ...runs.flatMap(({ machine, phase }) => (phase.tests ?? []).map((test) => ({ ...test, machine }))),
        ...cut.map(({ machine, reason }) => ({
          id: `${planned.id}（${machineName(machine)}这一段提前结束，没跑）`, status: 'notRun', durationMs: null, machine, error: reason,
        })),
      ],
      unexpectedSkips: runs.reduce((sum, { phase }) => sum + (phase.unexpectedSkips ?? 0), 0),
      ...(shardEntries.length ? { shards: shardEntries } : {}),
      runs: [
        ...runs.map(({ machine, phase }) => ({
          machine, status: phase.status, durationMs: phase.durationMs ?? null, files: phase.files?.length ?? null, log: phase.log,
          ...(Array.isArray(phase.shards) && phase.shards.length ? { shards: phase.shards.length } : {}),
          ...(phase.reused || phase.runs?.some((run) => run.reused) ? { reused: phase.reused ?? phase.runs.find((run) => run.reused)?.reused } : {}),
        })),
        ...cut.map(({ machine, run }) => ({ machine, status: 'aborted', durationMs: null, files: run.files?.length ?? null, log: undefined, earlyExit: true })),
      ],
    });
  }
  const notExecuted = plan.tests.filter(({ id }) => !outcomes.has(id) && !earlyExit.some((entry) => entry.phases.some((run) => run.id === id))).map(({ id }) => id);
  if (notExecuted.length) statusCode ||= 2;
  // 46 号 §8.3：合成的阶段说通过了，却没有强制回归文件的任何一条结果（某一台漏跑了），这一轮不算完整
  const lacking = missingMandatory(plan, phases);
  if (lacking.length) statusCode ||= 2;
  return { phases, unexpectedSkips, notExecuted, statusCode, missingMandatory: lacking, environmentMismatches: environmentMismatches(parts) };

}

/**
 * 71 号 T-07 收尾断言（A-04 / A-13）：合成前核对「每个单元恰好一个有效结论、覆盖完整、强制项有结果」。纯函数，不改 parts。
 *
 * - 覆盖：mergeReports 算出的 notExecuted、missingMandatory，以及有文件的阶段里没有任何一份 part 报出的文件、没跑 / 报了两次的分片；
 * - 重复：同一文件 / 分片出现在多份 part 里按单元计数（duplicatesCount）。结论相同只进审计（audit.duplicates）；
 * - 冲突：结论不同且没有被解释的 → problems 记 conflicting-conclusions，ok = false。
 *   解释方式有两种：reassignments 登记了所有者（接过去的那台；与 dedupeParts 同键同口径），或 ledgerResults（Map<unitKey, status>，
 *   键为 dedupeParts 的 `phase::file:<file>` / `phase::shard:<file>#<index>`）给了账本已裁决的唯一结论。此时非所有者的额外执行只进审计
 *   （audit.auditOnly），不覆盖所有者；但所有者结论不是失败、而别处真实跑出了断言失败时，仍按 dedupeParts 的保守规则披露为
 *   conflicting-conclusions（preservedAssertionFailure: true），阻止静默通过。
 *
 * 返回 { ok, problems: [{ code, message, phase?, unit?, conclusions?, preservedAssertionFailure? }], duplicatesCount, audit, statusCode }。
 */
export function validateUnitConclusions({ plan, parts = [], reassignments = [], ledgerResults = null } = {}) {
  const list = Array.isArray(parts) ? parts : [];
  const problems = [];
  const audit = { duplicates: [], auditOnly: [], explained: [] };
  const merged = mergeReports(plan, list);
  for (const id of merged.notExecuted) problems.push({ code: 'phase-not-executed', phase: id, message: `phase ${id} has no result in any part` });
  for (const line of merged.missingMandatory) problems.push({ code: 'missing-mandatory', message: line });

  const owner = new Map();
  for (const move of reassignments ?? []) {
    const keys = Array.isArray(move.files) ? move.files.map((file) => 'file:' + file) : move.file ? ['shard:' + move.file + '#' + move.shardIndex] : [];
    for (const key of keys) owner.set(move.phase + '::' + key, move.to);
  }
  // 每个单元出现在哪几份 part 里（按 parts 的顺序；同一台机器的两段算两份）
  const where = new Map();
  list.forEach(({ machine, report }, index) => {
    for (const phase of report?.phases ?? []) {
      const shardFiles = new Set((phase.shards ?? []).map((shard) => shard.file));
      for (const file of phase.files ?? []) if (!shardFiles.has(file)) note(where, phase.id + '::file:' + file, { index, machine, phase, file });
      for (const shard of phase.shards ?? []) note(where, phase.id + '::shard:' + shard.file + '#' + shard.shardIndex, { index, machine, phase, file: shard.file, shardIndex: shard.shardIndex });
    }
  });

  // 覆盖：有文件的阶段，计划里的每个文件至少要在一份 part 里出现（分片文件按它的任一分片有没有出现来算）；分片恰好一次
  for (const planned of plan?.tests ?? []) {
    if (merged.notExecuted.includes(planned.id)) continue;
    const expectedShards = expectedPhaseShards(planned, plan.dynamicVisual);
    const shardFiles = new Set(expectedShards.map((unit) => unit.file));
    const missing = (Array.isArray(planned.files) ? planned.files : []).filter((file) => (shardFiles.has(file)
      ? ![...where.keys()].some((key) => key.startsWith(planned.id + '::shard:' + file + '#'))
      : !where.has(planned.id + '::file:' + file)));
    if (missing.length) problems.push({ code: 'uncovered-files', phase: planned.id, files: missing, message: `phase ${planned.id}: no part reports ${missing.join(', ')}` });
    for (const expected of expectedShards) {
      const entries = where.get(planned.id + '::shard:' + expected.file + '#' + expected.shardIndex) ?? [];
      if (!entries.length) problems.push({ code: 'shard-not-run', phase: planned.id, unit: `${expected.file}#${expected.shardIndex}`, message: `shard ${expected.file}#${expected.shardIndex} was not run` });
      else if (entries.length > 1) problems.push({ code: 'shard-reported-twice', phase: planned.id, unit: `${expected.file}#${expected.shardIndex}`, message: `shard ${expected.file}#${expected.shardIndex} is reported by ${entries.length} runs (${entries.map((entry) => machineName(entry.machine)).join(', ')})` });
    }
  }

  // 重复与冲突
  let duplicatesCount = 0;
  for (const [key, entries] of where) {
    if (entries.length < 2) continue;
    duplicatesCount += 1;
    const separator = key.indexOf('::');
    const phaseId = key.slice(0, separator);
    const unitPart = key.slice(separator + 2);
    const shard = unitPart.startsWith('shard:');
    const file = shard ? unitPart.slice('shard:'.length, unitPart.lastIndexOf('#')) : unitPart.slice('file:'.length);
    const shardIndex = shard ? Number(unitPart.slice(unitPart.lastIndexOf('#') + 1)) : undefined;
    const conclusions = entries.map((entry) => ({ machine: entry.machine, status: unitStatusIn(entry.phase, file, shardIndex) }));
    const distinct = new Set(conclusions.map((entry) => entry.status));
    const ledgerStatus = ledgerResults instanceof Map && ledgerResults.has(key) ? ledgerResults.get(key) : null;
    const wanted = owner.get(key);
    const chosen = wanted === undefined ? entries[0] : (entries.find((entry) => entry.machine === wanted) ?? entries[0]);
    const base = { phase: phaseId, unit: shard ? `${file}#${shardIndex}` : file, conclusions, owner: chosen.machine };
    if (distinct.size === 1 && ledgerStatus === null) { audit.duplicates.push(base); continue; }
    const failingElsewhere = entries.filter((entry) => entry !== chosen && isAssertionFailureIn(list[entry.index].report, phaseId, file, shardIndex));
    if (ledgerStatus !== null) {
      // 账本已裁决：非所有者的额外执行只进审计
      const extras = conclusions.filter((entry) => entry.status !== ledgerStatus);
      const ownerFailing = /^(failed|unexpected|timedOut|interrupted|flaky|blocked)$/.test(String(ledgerStatus));
      if (extras.length) audit.auditOnly.push({ ...base, ledgerStatus, extras });
      if (!ownerFailing && entries.some((entry) => isAssertionFailureIn(list[entry.index].report, phaseId, file, shardIndex))) {
        problems.push({ ...base, code: 'conflicting-conclusions', ledgerStatus, preservedAssertionFailure: true, message: `phase ${phaseId} unit ${base.unit}: ledger concluded ${ledgerStatus} but another execution produced a real assertion failure` });
      }
      continue;
    }
    if (distinct.size === 1) { audit.duplicates.push({ ...base, ledgerStatus }); continue; }
    if (wanted !== undefined && !failingElsewhere.length) { audit.explained.push({ ...base, owner: wanted }); continue; }
    problems.push({
      ...base, code: 'conflicting-conclusions', explained: wanted !== undefined,
      ...(failingElsewhere.length ? { preservedAssertionFailure: true } : {}),
      message: `phase ${phaseId} unit ${base.unit} has ${conclusions.map((entry) => `${machineName(entry.machine)}=${entry.status ?? 'unknown'}`).join(' / ')}${wanted !== undefined ? ` (owner ${machineName(wanted)})` : ''}`,
    });
  }
  return { ok: problems.length === 0, problems, duplicatesCount, audit, statusCode: merged.statusCode };
}
