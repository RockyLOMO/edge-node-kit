/**
 * npm run regression -- --task <taskId> --bug <bugId> [--base <sha>]
 * 在任务基线仅应用回归测试和清单后运行。业务断言失败才记为基线 RED。
 * 输出 JSON。退出码 0 表示已记录 RED，2 表示复现阻塞。
 */
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { basename, join } from 'node:path';
import { arch, platform } from 'node:os';
import { parseArgs } from 'node:util';
import { runManaged, withHeavyLease } from '../agent/resources.mjs';
import { jobCommands, selectorArgs } from './commands.mjs';
import { fingerprint, git, worktreeChanges } from './git.mjs';
import { ipadViewport } from './registry.mjs';
import { blobAt, blobOf, isCase, isTestPath, redCategory, regressionDir, resultDetails, sameFile, selftestReporterArgs, sha256, writeRegressionRecord } from './regression-evidence.mjs';
import { mandatoryRegressionTests, phaseFor, readRegressionManifest } from './regression-gate.mjs';
import { snapshotCommit } from './snapshot.mjs';

const say = (message) => console.error(message);
const short = (sha) => String(sha ?? '').slice(0, 12);

/** 这个 Bug 的强制用例各由哪条命令跑：selftest 走 node --test，vitest / Playwright 走和 runner.mjs 相同的入口与 JSON reporter */
function mandatoryJobs(root, tests, runDir) {
  const filesOf = (runner) => [...new Set(tests.filter((entry) => entry.runner === runner).map((entry) => entry.file))];
  const data = (name) => join(runDir, name + '.json');
  const jobs = [];
  const selftest = filesOf('selftest');
  if (selftest.length) {
    jobs.push({ runner: 'selftest', phase: { id: 'tooling', kind: 'selftest' }, cwd: root, data: data('selftest'), args: ['--test', ...selftestReporterArgs(data('selftest')), ...selftest] });
  }
  for (const [id, prefix] of [['game-unit', 'game-client/'], ['server-unit', 'game-server/']]) {
    const files = filesOf('vitest').filter((file) => file.startsWith(prefix));
    if (!files.length) continue;
    const phase = { id, kind: 'unit', files };
    jobs.push({ runner: 'vitest', phase, ...jobCommands(root, id, [...selectorArgs(phase), '--reporter=default', '--reporter=json', '--outputFile.json=' + data(id)])[0], data: data(id) });
  }
  const specs = filesOf('playwright');
  if (specs.length) {
    // 端到端要用本次运行构建出来的产物：先 game-build，再只跑这几个 spec（选择器、reporter 和 runner.mjs 一致）
    const phase = { id: 'game-e2e', kind: 'e2e', viewport: ipadViewport, files: specs };
    const [build, run] = [...jobCommands(root, 'game-build'), ...jobCommands(root, 'game-e2e', [...selectorArgs(phase), '--reporter=list,json', '--output', join(runDir, 'playwright')])];
    jobs.push({ runner: 'playwright', phase: { id: 'game-build', kind: 'build' }, ...build }, { runner: 'playwright', phase, ...run, data: data('game-e2e'), browser: true });
  }
  return jobs;
}

async function runJobs(jobs, { env, signal }, runDir) {
  const ran = [];
  let broken = null;
  for (const job of jobs) {
    // 端到端要的运行身份：服务、运行目录和孤儿扫描都按它归属；端口由工程的 Playwright 配置自己定
    const jobEnv = job.browser ? { ...env, E2E_RUN_ID: basename(runDir), PLAYWRIGHT_JSON_OUTPUT_FILE: job.data, E2E_METRICS_FILE: join(runDir, 'browser-timing.ndjson') } : env;
    // 构建没过，同一套运行器后面的步骤就不跑了（没有本次的产物）
    if (broken && job.runner === broken.runner) {
      ran.push({ ...job, code: broken.code, tests: null, log: null });
      continue;
    }
    const log = join(runDir, job.phase.id + '.log');
    const fd = openSync(log, 'wx');
    let code;
    try {
      say('Running ' + job.phase.id + ' (' + job.runner + ')');
      code = await runManaged(process.execPath, job.args, { cwd: job.cwd, env: jobEnv, signal, stdio: ['ignore', fd, fd] });
    } finally {
      closeSync(fd);
    }
    if (job.phase.kind === 'build' && code) broken = job;
    let tests = null;
    // 用例失败（退出码 1）正是要看的结果；读不出逐条结果才算工具问题，由下面的 category = infra 体现
    if (job.data) {
      try {
        tests = resultDetails(job.phase, job.data, jobEnv).tests;
      } catch {
        tests = null;
      }
    }
    ran.push({ ...job, code, tests, log });
  }
  return ran;
}

const outcome = (test) => `${test.case}: ${test.status}${test.category && test.category !== 'assertion' ? ' (' + test.category + ')' : ''}${test.error ? ' — ' + String(test.error).split('\n')[0].slice(0, 160) : ''}`;

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' }, bug: { type: 'string' }, base: { type: 'string' },
    },
  });
  const { task: taskId, bug: bugId } = values;
  if (!taskId || !bugId) {
    return console.log(JSON.stringify({ status: 'blocked', problems: ['Usage: npm run regression -- --task <taskId> --bug <bugId> [--base <sha>]'] })), 2;
  }
  const done = (exitCode, payload) => {
    console.log(JSON.stringify({ taskId, bugId, phase: 'red', ...payload }, null, 2));
    return exitCode;
  };
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const { path: manifestPath, manifest, digest, problems: found } = readRegressionManifest(root, taskId);
  if (!manifest || found.length) return done(2, { ok: false, status: 'blocked', problems: found });
  const bug = manifest.bugs.find((entry) => entry.id === bugId);
  if (!bug) return done(2, { ok: false, status: 'blocked', problems: [`${manifestPath}: no bug "${bugId}"`] });
  const tests = mandatoryRegressionTests(manifest).filter((entry) => entry.bugId === bugId);
  let base = values.base;
  if (!base) {
    // 没给 --base 才读任务登记：登记里存着这个任务固定的基线
    const { readTask } = await import('../agent/tasks.mjs');
    base = (await readTask(root, taskId)).baseSha;
  }
  base = git(root, ['rev-parse', '--verify', base + '^{commit}']).trim();
  const environment = { node: process.version, platform: platform(), arch: arch() };

  // 基线只能带测试：和任务基线比，提交的、暂存的、未暂存的、未跟踪的非测试改动都不许有（被忽略的文件不算）
  const changes = worktreeChanges(root, base);
  const smuggled = changes.filter(({ path: changed, oldPath }) => !isTestPath(changed) || (oldPath && !isTestPath(oldPath)));
  if (smuggled.length) {
    return done(2, { ok: false, status: 'blocked', problems: [`not a RED baseline: changes against ${short(base)} that are not tests: ${smuggled.slice(0, 8).map(({ status, path: changed }) => `${changed} (${status})`).join(', ')}`] });
  }
  const testFiles = [...new Set(changes.map(({ path: changed }) => changed).filter(isTestPath))];
  const missingPatch = tests.filter(({ file }) => !testFiles.includes(file));
  if (missingPatch.length) return done(2, { ok: false, status: 'blocked', problems: missingPatch.map(({ file }) => `RED needs the final test patch for ${file}`) });
  const untracked = changes.filter(({ status }) => status === '?').map(({ path: changed }) => changed);
  // git diff 不显示未跟踪的文件：新写、还没提交的测试按 blob id（和提交后一样）一起算进摘要
  const testPatchDigest = sha256([git(root, ['diff', base, '--', ...testFiles]), ...untracked.map((file) => `blob ${blobOf(root, file)} ${file}\n`)].join('\n'));
  const runId = randomUUID();
  // 基线 = 任务基线 + 测试补丁，做成一个不挂分支的提交（和分发的快照一样，打完就放掉引用），RED 绑定它
  const snap = snapshotCommit(root, 'regression-' + runId);
  const baselineSha = snap.sha;
  snap.release();
  const headSha = git(root, ['rev-parse', 'HEAD']).trim();
  const workspaceFingerprint = snap.workspaceFingerprint;
  const runDir = join(regressionDir(root, taskId), 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const jobs = mandatoryJobs(root, tests, runDir);
  const ran = await withHeavyLease((lease) => runJobs(jobs, lease, runDir), { taskId: 'regression/' + taskId, onQueued: () => say('Queued for the machine test slot') });
  if (fingerprint(root) !== workspaceFingerprint) return done(2, { ok: false, status: 'blocked', problems: ['Workspace contents changed during baseline RED'] });
  const results = tests.map((entry) => {
    const job = ran.find((item) => item.runner === entry.runner && item.phase.id === phaseFor(entry.runner, entry.file));
    const test = job?.tests?.find((candidate) => isCase(candidate, entry));
    // 整个文件没跑起来（语法错误、顶层抛错）：没有这条用例自己的结果，把文件级的报错带给它
    const loadError = job?.tests?.find((candidate) => candidate.fileLevel && sameFile(candidate.file, entry.file))?.error;
    return {
      runner: entry.runner, file: entry.file, case: entry.case, status: test?.status ?? 'missing',
      error: test?.error ?? loadError ?? (job?.code > 1 ? `${job.phase.id} exited with ${job.code}` : undefined),
      category: test ? redCategory(test.status, test.error) : 'infra',
      fileBlob: blobAt(root, baselineSha, entry.file),
      ...(test?.expected === undefined ? {} : { expected: test.expected, actual: test.actual }),
    };
  });
  const valid = results.every((test) => test.status === 'failed' && test.category === 'assertion');
  const first = results.find((test) => test.category === 'assertion');
  const record = {
    schemaVersion: 1, taskId, bugId, phase: 'red', tests: results,
    status: valid ? 'red' : 'blocked',
    ...(valid ? {} : { blockedReason: 'the case(s) did not fail by an assertion on the baseline: ' + results.map(outcome).join('; ') }),
    assertion: first ? { case: first.case, expected: first.expected ?? null, actual: first.actual ?? null, error: String(first.error ?? '').split('\n')[0].slice(0, 200) } : null,
    baselineSha, baseSha: base, headSha, testPatchDigest, workspaceFingerprint, manifestDigest: digest,
    runner: [...new Set(results.map((test) => test.runner))], environment, reportId: runId, artifacts: 'runs/' + runId,
    finishedAt: new Date().toISOString(),
  };
  const recordPath = writeRegressionRecord(root, record);
  say(`RED ${record.status} for ${bugId}${valid ? '' : ' — ' + record.blockedReason}`);
  return done(valid ? 0 : 2, { ok: valid, status: record.status, recordPath, record });
}

try {
  process.exitCode = await main();
} catch (error) {
  console.log(JSON.stringify({ status: 'blocked', error: error.message }));
  process.exitCode = 2;
}
