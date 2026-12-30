/**
 * 强制回归门禁：校验清单与 diff，核对当前验证报告中的用例。高风险改动另要求基线 RED。
 *
 * 调用方使用当前工作区的专项计划读取证据：
 *   const plan = await createPlan({ root, base: baseSha, taskId, regressionTaskId: taskId });
 *   const gate = assertRegressionGate({
 *     root, taskId, kind, baseSha, headSha,
 *     changedPaths: plan.changedFiles,            // 带 status 的改动列表（或纯路径字符串）
 *     evidence: await readValidEvidence(root, plan),  // 现在仍然有效的整份验证证据
 *   });
 *   if (!gate.ok) throw new Error(gate.reasons.join('；'));   // 退出码 2；证据过期的情形见 reasons
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OPT_IN, blobAt, fileExists, isCase, isPass, isTestPath, readRegressionRecords, redCategory, sha256 } from './regression-evidence.mjs';
import { git } from './git.mjs';
import { frozenSpecs, quarantine } from './registry.mjs';

const RUNNERS = ['playwright', 'vitest', 'selftest'];
const KINDS = ['added', 'strengthened'];
const TASK_ID = /^(?:bug-\d{8}-[0-9a-f]{8,12}|feat-\d{6}-(?:[1-9]\d*|(?!\d+$)[a-z0-9][a-z0-9-]{1,40}))$/;
const BUG_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MACHINE_PATH = /(?:^|[\s("'=:])(?:[a-zA-Z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|private|mnt|media)\/)/;
const CODE_ROOTS = /^(?:game-client\/(?:src|tests)\/|game-server\/(?:src|tests)\/|shared\/|tools\/|scripts\/)/;
/** Source of truth for currency, inventory, saving, accounts and permission enforcement. */
const RED_REQUIRED_PATHS = [
  /^game-server\/src\/(?:[^/]+\/)*(?:admin|app|auth|bus|config|db|economy|kitchenAccess|saves|security)\.[cm]?[jt]s$/,
  /^shared\/(?:[^/]+\/)*(?:bus|economy|inventory|kitchen|protocol|save-(?:authority|merge|schema))\.[cm]?[jt]s$/,
  /^game-client\/src\/(?:auth|storage)\//,
  /^game-client\/src\/core\/(?:[^/]+\/)*(?:currency|inventory|save\w*|sync\w*)\.[cm]?[jt]s$/,
  /^game-client\/src\/(?:activities\/(?:[^/]+\/)*(?:parent|walletPanel)|scenes\/(?:[^/]+\/)*(?:auth|create|parent|profiles))\.[cm]?[jt]s$/,
];
const RED_REQUIRED_DOMAIN = /\b(?:accounts?|auth(?:entication|orization|ority)?|economy|permissions?|security|saves?|storage|wallet)\b|经济|账户|账号|权限|鉴权|存档|权威/i;
/** 每套运行器真正会执行的测试文件（game-client/vite.config.ts、game-server/vitest.config.ts、game-client/playwright.config.ts 的收集范围；selftest 与 commands.mjs 里 tooling 的两个 glob 一致） */
const runnerFiles = {
  playwright: /^game-client\/tests\/e2e\/.*\.spec\.ts$/,
  vitest: /^(?:game-client\/tests\/unit\/.*\.test\.ts|game-server\/tests\/.*\.test\.ts)$/,
  selftest: /^tools\/(?:testing|agent)\/tests\/[^/]+\.test\.mjs$/,
};

export const regressionManifestPath = (taskId) => 'tools/testing/regressions/' + taskId + '.json';

/** 清单的摘要：只算有语义的字段，键的顺序固定，所以和换行、缩进、BOM 无关 */
export function manifestDigest(manifest) {
  return sha256(JSON.stringify({
    schemaVersion: manifest?.schemaVersion, taskId: manifest?.taskId,
    bugs: Array.isArray(manifest?.bugs) ? manifest.bugs.map((bug) => [bug?.id, bug?.domain, bug?.trigger, bug?.expected, bug?.rootCause,
      Array.isArray(bug?.tests) ? bug.tests.map((entry) => [entry?.runner, entry?.file, entry?.case, entry?.kind]) : bug?.tests]) : manifest?.bugs,
  }));
}

/** 强制回归集合：清单里每条 Bug 的每一条用例（纯函数，别的模块也能调） */
export function mandatoryRegressionTests(manifest) {
  return (manifest?.bugs ?? []).flatMap((bug) => (bug.tests ?? []).map((entry) => ({
    runner: entry.runner, file: entry.file, case: entry.case, bugId: bug.id, kind: entry.kind,
  })));
}

export const registeredTest = (runner, file) => runnerFiles[runner]?.test(file) === true && !frozenSpecs.test(file);

/** 一条强制用例落在计划的哪个阶段 */
export function phaseFor(runner, file) {
  if (runner === 'playwright') return 'game-e2e';
  if (runner === 'selftest') return 'tooling';
  return file.startsWith('game-server/') ? 'server-unit' : 'game-unit';
}

/** 登记的任务自己带不带强制回归：Bug / Feat 任务带（清单还没写就当没有）；legacy 任务沿用 46 号以前的流程 */
export function regressionTaskFor(task) {
  return task && (task.kind === 'bug' || task.kind === 'feat') ? task.taskId : null;
}

function textProblem(value, field, max = 600) {
  if (typeof value !== 'string' || !value.trim()) return `${field} must be a non-empty string`;
  if (/[\r\n\t]/.test(value) || value.length > max) return `${field} must be a single short line; logs and long text do not belong in a manifest`;
  if (MACHINE_PATH.test(value)) return `${field} must not contain a machine path`;
  return null;
}

const repoFile = (file) => typeof file === 'string' && !/^[\\/]/.test(file) && !file.includes('\\') && !/^\/|\/$|\/\//.test(file)
  && !file.split('/').some((part) => !part || part === '.' || part === '..') && !/[\u0000-\u001f]/.test(file);

/**
 * 校验一份回归清单，返回问题列表（空数组 = 合格）。给了 root 就同时核对测试文件在仓库里存在、运行器会执行它；
 * 给了 taskId 就核对清单里的 taskId 和文件名一致。revision 给了就按那个提交里的内容核对（--head 的历史计划）。
 */
export function validateRegressionManifest(manifest, { root = null, taskId = null, revision = null } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['manifest must be a JSON object'];
  const problems = [];
  if (manifest.schemaVersion !== 1) problems.push(`schemaVersion must be 1 (got ${JSON.stringify(manifest.schemaVersion)})`);
  if (typeof manifest.taskId !== 'string' || !TASK_ID.test(manifest.taskId)) problems.push('taskId must be a task id (bug-yyyyMMdd-<hex>, feat-yyyyMM-<planNo> or feat-yyyyMM-<slug>)');
  else if (taskId && manifest.taskId !== taskId) problems.push(`taskId ${manifest.taskId} does not match the file name ${taskId}.json`);
  const unknown = Object.keys(manifest).filter((key) => !['schemaVersion', 'taskId', 'bugs'].includes(key));
  if (unknown.length) problems.push('unknown fields: ' + unknown.join(', '));
  if (!Array.isArray(manifest.bugs) || !manifest.bugs.length) return [...problems, 'bugs must be a non-empty array'];
  const seen = new Set();
  manifest.bugs.forEach((bug, index) => {
    const at = `bugs[${index}]`;
    if (!bug || typeof bug !== 'object' || Array.isArray(bug)) { problems.push(`${at} must be an object`); return; }
    if (typeof bug.id !== 'string' || !BUG_ID.test(bug.id)) problems.push(`${at}.id must be 1–64 lowercase letters, numbers or hyphens`);
    else if (seen.has(bug.id)) problems.push(`${at}.id duplicates bug ${bug.id}`);
    else seen.add(bug.id);
    for (const field of ['domain', 'trigger', 'expected', 'rootCause']) {
      const problem = textProblem(bug[field], `${at}.${field}`);
      if (problem) problems.push(problem);
    }
    const extra = Object.keys(bug).filter((key) => !['id', 'domain', 'trigger', 'expected', 'rootCause', 'tests'].includes(key));
    if (extra.length) problems.push(`${at} has unknown fields: ${extra.join(', ')}`);
    if (!Array.isArray(bug.tests) || !bug.tests.length) { problems.push(`${at}.tests needs at least one added or strengthened test`); return; }
    const cases = new Set();
    bug.tests.forEach((entry, position) => {
      const where = `${at}.tests[${position}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { problems.push(`${where} must be an object`); return; }
      const stray = Object.keys(entry).filter((key) => !['runner', 'file', 'case', 'kind'].includes(key));
      if (stray.length) problems.push(`${where} has unknown fields: ${stray.join(', ')}`);
      if (!RUNNERS.includes(entry.runner)) problems.push(`${where}.runner must be one of ${RUNNERS.join(', ')}`);
      if (!KINDS.includes(entry.kind)) problems.push(`${where}.kind must be added or strengthened`);
      if (!repoFile(entry.file)) problems.push(`${where}.file must be a repository-relative path`);
      else if (RUNNERS.includes(entry.runner)) {
        if (!registeredTest(entry.runner, entry.file)) problems.push(`${where}: the ${entry.runner} runner does not execute ${entry.file}`);
        if (root && !fileExists(root, entry.file, revision)) problems.push(`${where}: ${entry.file} does not exist in the repository`);
        if (quarantine.tests.some((item) => item.file === entry.file
          && (item.title === entry.case || String(entry.case).split(/\s+/).includes(item.tag)))) {
          problems.push(`${where}: ${entry.file} :: ${entry.case} is quarantined in tools/testing/quarantine.json`);
        }
      }
      const title = textProblem(entry.case, `${where}.case`, 300);
      if (title) problems.push(title);
      else if (/@frozen-device\b/.test(entry.case)) problems.push(`${where}.case is a frozen-device case`);
      else if (OPT_IN.test(entry.case)) problems.push(`${where}.case is an on-demand (@opt-in) case that is skipped by default`);
      else if (cases.has(entry.file + ' :: ' + entry.case)) problems.push(`${where} repeats ${entry.file} :: ${entry.case}`);
      else cases.add(entry.file + ' :: ' + entry.case);
    });
  });
  return problems;
}

/**
 * 读一个任务的清单：{ path, manifest, digest, problems }。文件不存在或读不懂时 manifest 为 null，problems 说明原因。
 * revision 给了就读那个提交里的清单（--head 的历史计划），不读工作区现在的。
 */
export function readRegressionManifest(root, taskId, { revision = null } = {}) {
  const path = regressionManifestPath(taskId);
  const notFound = { path, manifest: null, digest: null, problems: [`Regression manifest not found for task ${taskId}: ${path}${revision ? ' at ' + revision.slice(0, 12) : ''}`] };
  // 先安静地问一句在不在：git show 对提交里没有的路径会把 fatal 写到标准错误
  if (revision && !fileExists(root, path, revision)) return notFound;
  let manifest;
  try {
    manifest = JSON.parse(revision ? git(root, ['show', revision + ':' + path]) : readFileSync(join(root, path), 'utf8'));
  } catch (error) {
    return error.code === 'ENOENT' ? notFound : { path, manifest: null, digest: null, problems: [`${path} is not valid JSON: ${error.message}`] };
  }
  return { path, manifest, digest: manifestDigest(manifest), problems: validateRegressionManifest(manifest, { root, taskId, revision }).map((problem) => path + ': ' + problem) };
}

const firstLine = (text) => String(text ?? '').split('\n')[0].slice(0, 200);
const short = (sha) => String(sha ?? '').slice(0, 12);
/** 这个提交还在不在对象库里（git cat-file -e 找不到时不往标准错误写东西） */
function hasCommit(root, sha) {
  try {
    git(root, ['cat-file', '-e', sha + '^{commit}']);
    return true;
  } catch {
    return false;
  }
}
/** 「证据过期」类的原因：记录或验收对不上现在的提交 / 证据（其余原因算阻塞） */
const STALE = /changed after RED|RED baseline is stale/;

/**
 * 强制回归门禁。input：
 *   root          被门禁的工作区（它的 HEAD 就是 headSha）
 *   taskId, kind  'feat' | 'bug' | 'legacy'（legacy 免检）
 *   changedPaths  这次改动的路径：plan.changedFiles（带 status）或纯路径字符串
 *   baseSha, headSha, sourceSha（候选对应的任务源提交；不填就是 headSha）
 *   evidence      readValidEvidence(root, createPlan({ …, regressionTaskId })) 的结果：{ key, phases, … }，没有就 null
 * 返回 { ok: true, code: 0, mandatory, manifestDigest, bugs, redRequired } 或 { ok: false, code, reasons, mandatory }；
 * code 是给调用方的退出码：原因全是「证据过期」类的是 3，其余是 2（阻塞）。
 */
export function assertRegressionGate({ root, taskId, kind, changedPaths = [], baseSha, headSha, evidence = null, sourceSha = headSha } = {}) {
  if (typeof root !== 'string' || !root) throw new TypeError('assertRegressionGate needs the repository root of the worktree being gated');
  if (!['feat', 'bug', 'legacy'].includes(kind)) throw new TypeError('kind must be feat, bug or legacy');
  if (typeof taskId !== 'string' || !taskId || typeof headSha !== 'string' || !headSha || typeof sourceSha !== 'string' || !sourceSha) {
    throw new TypeError('taskId, headSha and sourceSha are required');
  }
  const result = (extra) => ({ taskId, kind, ...extra });
  if (kind === 'legacy') return result({ ok: true, code: 0, mandatory: [], exempt: 'legacy tasks keep the workflow from before plan 46' });
  const changed = changedPaths.map((entry) => {
    const change = typeof entry === 'string' ? { path: entry } : entry;
    if (!change || typeof change.path !== 'string' || !change.path) throw new TypeError('changedPaths entries must be paths or plan.changedFiles records');
    return { status: typeof change.status === 'string' ? change.status : null, path: change.path.replaceAll('\\', '/'), oldPath: change.oldPath?.replaceAll('\\', '/') };
  });
  // 只改文档、素材这类非代码路径：门禁不管
  if (!changed.some(({ path, oldPath }) => CODE_ROOTS.test(path) || (oldPath && CODE_ROOTS.test(oldPath)))) {
    return result({ ok: true, code: 0, mandatory: [], noCodePaths: true });
  }

  const { path: manifestPath, manifest, digest, problems } = readRegressionManifest(root, taskId);
  if (!manifest) {
    return kind === 'bug'
      ? result({ ok: false, code: 2, mandatory: [], reasons: [`Bug task ${taskId} changes code but has no usable regression manifest (${manifestPath}): ${problems[0]}`] })
      : result({ ok: true, code: 0, mandatory: [], note: 'Feat task without a regression manifest: no in-plan regression bug was recorded' });
  }
  if (problems.length) return result({ ok: false, code: 2, mandatory: [], reasons: problems });
  const mandatory = mandatoryRegressionTests(manifest);
  const reasons = [];
  const phases = Array.isArray(evidence?.phases) ? evidence.phases : null;
  const passedPhase = (id) => phases?.find((candidate) => candidate.id === id && candidate.status === 'passed') ?? null;

  // 1) 清单和这次改动对不对得上：每条强制用例的测试文件都得是这次新增或强化的
  for (const entry of mandatory) {
    const change = changed.find(({ path }) => path === entry.file);
    const label = `bug ${entry.bugId}: ${entry.file} :: ${entry.case}`;
    if (!change) reasons.push(`${label} is not part of this change; a test file that was neither added nor strengthened here does not prove the fix`);
    else if (entry.kind === 'added' && change.status && !['A', '?'].includes(change.status)) {
      reasons.push(`${label} is declared added but the file already existed (status ${change.status}); declare it strengthened`);
    }
  }

  // 2) 证据里必须有每一条强制用例，而且是通过的（skip / todo / 隔离 / 没跑都不算）
  if (mandatory.length) {
    if (!phases || typeof evidence.key !== 'string') {
      reasons.push('the regression plan needs a current passing focused verification report; run npm run verify in the task worktree');
    } else {
      for (const entry of mandatory) {
        const id = phaseFor(entry.runner, entry.file);
        const label = `${entry.file} :: ${entry.case}`;
        const run = passedPhase(id);
        if (!run) { reasons.push(`mandatory ${label} was not run: the evidence has no passed ${id} phase (a diagnostic or narrowed scope is not acceptance evidence)`); continue; }
        const found = (run.tests ?? []).filter((test) => isCase(test, entry));
        if (!found.length) reasons.push(`the report is missing mandatory case ${label} (${id})`);
        for (const test of found) {
          if (!isPass(test.status)) reasons.push(`mandatory ${label} is ${test.status} in the report; a skipped, todo, quarantined or failed case never counts as a pass`);
        }
      }
    }
  }

  // 3) 高风险的权威规则还需要在修复前因业务断言失败。
  const redRequired = changed.some(({ path, oldPath }) => RED_REQUIRED_PATHS.some((pattern) => pattern.test(path) || (oldPath && pattern.test(oldPath))));
  const redBugs = redRequired ? manifest.bugs : manifest.bugs.filter((bug) => RED_REQUIRED_DOMAIN.test(bug.domain));
  const red = redBugs.length ? readRegressionRecords(root, taskId, 'red')?.records ?? {} : {};
  const recorded = (record, entry) => record.tests?.find((test) => test.file === entry.file && test.case === entry.case);
  for (const bug of redBugs) {
    const tests = mandatory.filter((entry) => entry.bugId === bug.id);
    const own = (record) => record && record.taskId === taskId && record.bugId === bug.id;
    const r = red[bug.id];
    if (!own(r) || r.phase !== 'red') {
      reasons.push(`bug ${bug.id}: no RED record; run npm run regression -- --task ${taskId} --bug ${bug.id} in a worktree that holds only the baseline and the test patch`);
      continue;
    }
    if (r.status === 'blocked') {
      reasons.push(`bug ${bug.id}: RED is blocked (${r.blockedReason ?? 'no reason recorded'}); the high-risk change needs a baseline assertion failure`);
      continue;
    }
    if (r.status !== 'red') { reasons.push(`bug ${bug.id}: the RED record has status ${r.status}`); continue; }
    if (!r.baselineSha || r.baselineSha === sourceSha || (baseSha && r.baseSha !== baseSha)) {
      reasons.push(`bug ${bug.id}: RED baseline is stale; record it against the task base with only the test patch`);
    }
    for (const entry of tests) {
      const test = recorded(r, entry);
      if (!test) { reasons.push(`bug ${bug.id}: the RED record has no result for ${entry.file} :: ${entry.case}`); continue; }
      const category = redCategory(test.status, test.error);
      if (test.status !== 'failed' || category !== 'assertion') {
        reasons.push(`bug ${bug.id}: ${entry.file} :: ${entry.case} did not fail by an assertion on the baseline (${test.status}${test.category ? ', ' + test.category : ''}${test.error ? ': ' + firstLine(test.error) : ''}); a timeout, compile or import error is not a RED`);
      }
      if (!test.fileBlob || blobAt(root, headSha, entry.file) !== test.fileBlob) {
        reasons.push(`bug ${bug.id}: ${entry.file} changed after RED was recorded; record RED again with the final test`);
      }
    }
    // RED 基线提交还在对象库里时再核一遍：基线里除测试外没有别的改动，测试就是记录的那一份。
    // 提交对象被 Git 回收以后（默认两周）核对不了，以记录时的检查为准，也不拿一条 fatal 刷屏
    if (r.baselineSha && r.baseSha && hasCommit(root, r.baselineSha) && hasCommit(root, r.baseSha)) {
      try {
        const smuggled = git(root, ['diff', '--no-renames', '--name-only', '-z', r.baseSha, r.baselineSha, '--']).split('\0').filter((path) => path && !isTestPath(path));
        if (smuggled.length) reasons.push(`bug ${bug.id}: the RED baseline carries non-test changes (${smuggled.slice(0, 3).join(', ')}); it is not a RED`);
        for (const entry of tests) {
          const test = recorded(r, entry);
          if (test && blobAt(root, r.baselineSha, entry.file) !== test.fileBlob) reasons.push(`bug ${bug.id}: the RED baseline does not hold the recorded ${entry.file}`);
        }
      } catch {
        // 基线提交已经被 Git 回收：核对不了，不据此拒绝
      }
    }
  }

  // 全是「证据过期」类的原因才是 3（过期证据），否则是 2（阻塞）：对应 46 号 §4.2 的退出码
  return reasons.length
    ? result({ ok: false, reasons, mandatory, manifestDigest: digest, code: reasons.every((reason) => STALE.test(reason)) ? 3 : 2 })
    : result({ ok: true, mandatory, manifestDigest: digest, code: 0, bugs: manifest.bugs.map((bug) => bug.id), redRequired: redBugs.length > 0 });
}
