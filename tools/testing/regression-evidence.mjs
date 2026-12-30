/**
 * 回归证据（46 号 §8）：RED / GREEN 记录的读写，以及三套运行器（node:test、vitest、Playwright）逐条用例结果的解析。
 * runner.mjs 的报告和 `npm run regression` 都从这里取「每条用例跑成什么样」，格式细节只维护这一份；
 * 门禁本身的判断在 regression-gate.mjs，那里不认识报告格式。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeReport } from './evidence.mjs';
import { repoRuntimeForGitDir } from '../agent/state.mjs';
import { git } from './git.mjs';

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

// 失败原因取第一条报错的开头：够看出是哪一类失败，又不把整段堆栈塞进报告（完整内容在日志里）
function failureText(messages) {
  const first = (messages ?? []).find((message) => message && String(message).trim());
  const text = first ? String(first).replace(ANSI, '').trim() : '';
  return text ? text.slice(0, 600) : undefined;
}

/**
 * 失败分类（45 号 §5.2）。按报错文本做的启发式，只用来分清「该谁去看」，不改变通过 / 失败：
 * - product：页面上出现脚本错误、接口 5xx 或业务代码抛的错；
 * - wait：我们的等待助手等到上限也没等到正确的业务状态（报错里带着「没有…」这类条件和超时）；
 * - timeout：Playwright 自己的 locator / 动作超时；
 * - assertion：其它断言不成立。
 * infra（工具、传输、租约）、environment（环境不是一类）、cleanup（运行资源没收干净）、evidence（读不到测试结果）、
 * notApplicable / deferred 由阶段级和汇总级单独标，见 phaseCategory。
 */
export function classifyFailure(text) {
  const value = String(text ?? '');
  if (/pageerror:|console\.error:|http 5\d\d|TypeError|ReferenceError|RangeError/.test(value)) return 'product';
  if (/没有|没出现|未出现|一直没有|没到|没挂载|没写进|没有记下|没同步/.test(value)) return 'wait';
  if (/Timeout|exceeded|超时/i.test(value)) return 'timeout';
  return 'assertion';
}

/** 阶段没过时它属于哪一类：工具 / 环境 / 证据问题，还是用例本身 */
export function phaseCategory({ status, code, error, cleanupDeferred }) {
  if (cleanupDeferred?.length) return 'cleanup';
  if (status !== 'failed') return undefined;
  if (code === 2) return /evidence|test results/i.test(error ?? '') ? 'evidence' : 'infra';
  if (/No test results|undeclared skip|flaky outcome|Cannot read test evidence/.test(error ?? '')) return 'evidence';
  return 'test';
}

const PASSING = new Set(['passed', 'expected']);
const SKIPPED = new Set(['skipped', 'pending', 'todo', 'disabled']);
export const isPass = (status) => PASSING.has(status);

/**
 * 按需执行的用例：标题里带 `@opt-in`，平时靠环境变量或产物存在才跑（重录夹具、重生成清单、读生产包），
 * 门关着时运行器把它报成 skipped / pending。它不是验收用例，也不是漏跑：记成 deferred（和 `@frozen-device`
 * 同一待遇——不算通过，也不算意外跳过）。没有这个标记的 skip / todo 照旧按「未声明的跳过」让阶段失败。
 * 标记可以写在用例标题或所在的 describe 标题上（describe.skipIf 时每条子用例的 fullName 都带着它）。
 * 只给维护用例用：验收用例不许标——回归清单里登记一条 @opt-in 的强制用例会被 validateRegressionManifest 拒绝。
 */
export const OPT_IN = /@opt-in(?![\w-])/;
const deferredReason = (fullName) => (OPT_IN.test(fullName ?? '') ? 'On demand (@opt-in): not selected by default' : undefined);

const show = (value) => {
  if (value === undefined) return undefined;
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value); } catch { text = String(value); }
  return text.length > 300 ? text.slice(0, 300) + '…' : text;
};

/** node:test 的失败原因写成一行人能读、机器也能重新分类的文字（前缀就是类别，见 redCategory） */
function describeError(error) {
  if (!error) return { text: 'test failed' };
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  const message = String(error.message ?? '').trim();
  if (error.failureType === 'testTimeoutFailure') return { text: 'TimeoutError: ' + (message || 'test timed out') };
  // 整个文件没能跑起来（语法错误、顶层抛错）：子进程自己退出了
  if (error.exitCode !== undefined || error.signal !== undefined) {
    return { text: 'LoadError: the test file failed to load or exited early (' + (error.signal ? 'signal ' + error.signal : 'exit ' + error.exitCode) + ')' };
  }
  if (error.failureType !== 'testCodeFailure') return { text: 'SetupError: ' + (cause?.message ?? message) + ' (' + error.failureType + ')' };
  if (cause?.code === 'ERR_ASSERTION') return { text: 'AssertionError: ' + (cause.message ?? message), expected: show(cause.expected), actual: show(cause.actual) };
  if (cause?.code && cause.code !== 'ERR_TEST_FAILURE') return { text: 'ImportError: ' + (cause.message ?? message) + ' [' + cause.code + ']' };
  return { text: (cause?.name ?? 'Error') + ': ' + (cause?.message ?? message) };
}

const relativeFile = (file) => relative(process.cwd(), file).replaceAll('\\', '/') || file.replaceAll('\\', '/');

/**
 * node:test 的自定义 reporter（`--test-reporter=<本文件的 file URL>`）：每条用例写一行 JSON 到 --test-reporter-destination。
 * 只能是默认导出；regression-evidence.mjs 因此既是记录模块也是 reporter，不另加文件。
 */
export default async function* selftestReporter(source) {
  for await (const event of source) {
    if (!['test:pass', 'test:fail', 'test:todo'].includes(event.type)) continue;
    const data = event.data;
    if (!data?.file || typeof data.name !== 'string') continue;
    const error = event.type === 'test:pass' ? undefined : describeError(data.details?.error);
    const status = event.type === 'test:todo' || data.todo ? 'todo' : event.type === 'test:pass' ? (data.skip ? 'skipped' : 'passed') : 'failed';
    // 整个文件没跑起来时 node 把文件本身当成一条用例报出来：标一下，好和真正的用例区分
    const file = relativeFile(data.file);
    const fileLevel = file === String(data.name).replaceAll('\\', '/');
    yield JSON.stringify({ file, name: data.name, nesting: data.nesting, status, durationMs: data.details?.duration_ms ?? null, error, ...(fileLevel ? { fileLevel: true } : {}) }) + '\n';
  }
}

export const selftestReporterUrl = pathToFileURL(fileURLToPath(import.meta.url)).href;

/**
 * 给 `node --test` 加上上面的 reporter：控制台照旧看 spec，逐条结果另写进 dataFile。
 * node 把第一个文件路径之后的参数都当作脚本参数，所以这些选项必须紧跟在 --test 后面、排在文件（glob）前面。
 */
export function selftestReporterArgs(dataFile) {
  return ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=' + selftestReporterUrl, '--test-reporter-destination=' + dataFile];
}

function selftestDetails(file) {
  const tests = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).map((entry) => ({
    id: entry.file + ' > ' + entry.name,
    file: entry.file,
    status: entry.status,
    durationMs: entry.durationMs,
    error: entry.status === 'failed' ? failureText([entry.error?.text]) : undefined,
    category: entry.status === 'failed' ? classifyFailure(entry.error?.text) : undefined,
    ...(entry.fileLevel ? { fileLevel: true } : {}),
    ...(entry.error?.expected === undefined ? {} : { expected: entry.error.expected, actual: entry.error.actual }),
  }));
  return { tests, unexpectedSkips: tests.filter(({ status }) => SKIPPED.has(status)).length };
}

/** 从运行器的 JSON 输出里取逐条用例：unit 是 vitest 的 reporter，e2e 是 Playwright 的，selftest 是本模块 reporter 的逐行 JSON */
export function resultDetails(phase, file) {
  if (phase.kind === 'selftest') return selftestDetails(file);
  const reporter = JSON.parse(readFileSync(file, 'utf8'));
  const categoryOf = (status, error) => (['passed', 'expected', ...SKIPPED].includes(status) ? undefined : classifyFailure(error));
  if (phase.kind === 'unit') {
    const tests = reporter.testResults.flatMap((suite) => suite.assertionResults.map((test) => {
      const skipped = ['skipped', 'pending'].includes(test.status);
      const deferred = skipped && (/ @frozen-device$/.test(test.fullName) || OPT_IN.test(test.fullName));
      return {
        id: suite.name + ' > ' + test.fullName,
        file: suite.name,
        status: deferred ? 'deferred' : test.status,
        durationMs: test.duration ?? null,
        ...(deferred ? { reason: deferredReason(test.fullName) } : {}),
        error: test.status === 'failed' ? failureText(test.failureMessages) : undefined,
        category: test.status === 'failed' ? categoryOf(test.status, failureText(test.failureMessages)) : undefined,
      };
    }));
    return {
      tests,
      unexpectedSkips: tests.filter((test) => SKIPPED.has(test.status)).length,
    };
  }
  const tests = [];
  const cleanupDeferred = [];
  const visit = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        // 按需没选上的用例：Playwright 记成 skipped，并且带一条 skipped 的 result。一条 result 都没有的不是「按需没选」，
        // 而是门禁 fail-fast 之后没轮到：不管标题带不带标记，都照实记 notRun
        const onDemand = test.status === 'skipped' && test.results.length > 0 && OPT_IN.test(spec.title);
        // 用例结束时没能关掉 / 删掉的运行资源（helpers.ts 的 withPersistentProfile 记在 annotations 里）
        for (const result of test.results) {
          for (const annotation of result.annotations ?? []) {
            if (annotation.type !== 'E2E_CLEANUP_DEFERRED') continue;
            try {
              cleanupDeferred.push(JSON.parse(annotation.description));
            } catch {
              cleanupDeferred.push({ path: '', code: 'UNKNOWN' });
            }
          }
        }
        tests.push({
          id: spec.file + ' > ' + spec.title,
          // 45 号 §4.1：每条用例记下它所在的文件（仓库相对路径），历史按「机器 × 文件」攒
          file: spec.file,
          status: onDemand ? 'deferred' : test.results.length ? test.status : 'notRun',
          reason: onDemand ? deferredReason(spec.title) : undefined,
          durationMs: test.results.reduce((total, result) => total + result.duration, 0),
          // Playwright 的 JSON 里一次失败可能有几条报错（errors），旧版本只有一条（error）；重试后通过的也算意外结果，照实留下
          error: ['passed', 'expected', 'skipped', 'notApplicable'].includes(test.status) ? undefined
            : failureText(test.results.flatMap((result) => [...(result.errors ?? []), result.error]).map((item) => item?.message)),
          category: categoryOf(test.status, failureText(test.results.flatMap((result) => [...(result.errors ?? []), result.error]).map((item) => item?.message))),
          steps: test.results.flatMap((result) => (result.steps ?? [])
            .filter(({ title }) => title.startsWith('E2E '))
            .map(({ title, duration }) => ({ title, durationMs: duration }))),
          artifacts: test.results.flatMap((result) => result.attachments?.map(({ name, path }) => ({ name, path })) ?? []),
        });
      }
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of reporter.suites) visit(suite);
  return { tests, cleanupDeferred, unexpectedSkips: tests.filter(({ status }) => status === 'skipped' || status === 'flaky' || status === 'notRun').length };
}

// ── 回归记录（46 号 §8.1）：RED / GREEN 的有效性、读写、和报告对得上 ──

const INFRA = /ERR_MODULE_NOT_FOUND|Cannot find module|Failed to resolve import|does not provide an export named|Unknown file extension|ERR_UNKNOWN_(?:FILE|BUILTIN)_MODULE|SyntaxError|Unexpected token|Transform failed|error TS\d{4}|Cannot use import statement|LoadError|ImportError|SetupError|hookFailed|Failed to load (?:the )?(?:test|suite)|No test (?:suites|files|s) found|did not become healthy|is still running on port|browserType\.launch|Executable doesn't exist|Failed to launch|ECONNREFUSED|ECONNRESET|EPIPE|fetch failed/i;
const TIMEOUT = /^Test timeout of|timed out after|Timeout \d+ ?ms exceeded|TimeoutError|exceeded the timeout|Target page, context or browser has been closed|hook timed out/;

/**
 * 一条失败的用例算不算「业务断言失败」（46 号 §8.1 第 2 条）。只有 assertion 是有效的 RED：
 * 超时、编译 / 类型错误、找不到模块、导入失败、环境问题和用例缺失都不是，不能拿它们冒充 RED。
 */
export function redCategory(status, error) {
  if (!['failed', 'fail', 'unexpected', 'timedOut', 'interrupted'].includes(status)) return undefined;
  const text = String(error ?? '');
  if (INFRA.test(text)) return 'infra';
  if (/\bexpect\(|AssertionError/.test(text)) return 'assertion';
  if (TIMEOUT.test(text)) return 'timeout';
  return classifyFailure(text);
}

const segments = (value) => String(value ?? '').replaceAll('\\', '/').split('/').filter(Boolean);

/** 报告里的文件和清单里的仓库相对路径是不是同一个文件：按路径后缀比（Playwright 给的是 testDir 下的相对路径，vitest 给的是绝对路径） */
export function sameFile(reported, expected) {
  const left = segments(reported);
  const right = segments(expected);
  if (!left.length || !right.length) return false;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  return short.every((part, index) => part === long[long.length - short.length + index]);
}

/** 报告里的一条用例是不是清单里的这一条：文件相同，标题全等或是 describe / 父用例标题后面的那一段 */
export function isCase(test, mandatory) {
  const id = String(test.id ?? '');
  const cut = test.file && id.startsWith(test.file + ' > ') ? test.file.length + 3 : id.indexOf(' > ') + 3;
  if (!sameFile(test.file ?? id.slice(0, cut - 3), mandatory.file)) return false;
  const title = id.slice(cut);
  return title === mandatory.case || title.endsWith(' ' + mandatory.case);
}

export const regressionDir = (root, taskId) => join(repoRuntimeForGitDir(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()), 'regressions', taskId);

/** 读一个任务某一相的记录：{ taskId, phase, records: { [bugId]: 记录 } }；没有就 null */
export function readRegressionRecords(root, taskId, phase) {
  try {
    const document = JSON.parse(readFileSync(join(regressionDir(root, taskId), phase + '.json'), 'utf8'));
    return document && document.records && typeof document.records === 'object' ? document : null;
  } catch {
    return null;
  }
}

/** 写一条记录：同一个 Bug 的旧记录被替换，别的 Bug 的记录原样保留（原子写） */
export function writeRegressionRecord(root, record) {
  const path = join(regressionDir(root, record.taskId), record.phase + '.json');
  const previous = readRegressionRecords(root, record.taskId, record.phase);
  writeReport(path, { schemaVersion: 1, taskId: record.taskId, phase: record.phase, records: { ...previous?.records, [record.bugId]: record } });
  return path;
}

/** 测试路径（46 号 §8.1 第 5 条）：只有这些路径上的改动可以带进 RED 基线；其余都算产品 / 工具代码 */
export const isTestPath = (path) => /^(?:game-client\/tests\/|game-server\/tests\/|tools\/(?:[^/]+\/)*tests\/|tools\/testing\/regressions\/)/.test(path) || path === 'tools/testing/quarantine.json';

/** 一个文件在某个提交里的 blob id；那个提交里没有这个文件就是 undefined */
export function blobAt(root, revision, file) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', revision + ':' + file], 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 工作区里这个文件提交后会成为的 blob id（走和 git add 一样的换行 / 过滤规则，所以和提交后的 blob 相同） */
export const blobOf = (root, file) => git(root, ['hash-object', '--', file]).trim();

/**
 * 跑过的阶段里，强制回归的每个文件有没有逐条结果：阶段说自己通过了、报告里却没有这个文件的任何一条用例，
 * 这份报告就不完整（46 号 §8.3「报告缺该 case」）。没跑或没过的阶段不在这里判，由阶段自己的结果说话。
 * 分布式分片（subset: true）只校验确实分给当前这一片的文件；整份报告合并后由 aggregate.mjs 再做全量校验。
 */
export function missingMandatory(plan, outcomes, { subset = false } = {}) {
  const mandatory = plan.regression?.mandatory ?? [];
  const missing = [];
  for (const entry of mandatory) {
    const passed = outcomes.filter((phase) => phase.id === entry.phase && phase.status === 'passed'
      && (!subset || !phase.files || phase.files.some((file) => sameFile(file, entry.file))));
    if (passed.length && !passed.some((phase) => (phase.tests ?? []).some((test) => sameFile(test.file ?? String(test.id).split(' > ')[0], entry.file)))) {
      missing.push(`${entry.phase} has no test results for ${entry.file} :: ${entry.case}`);
    }
  }
  return missing;
}

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
/** 文件在仓库里存不存在；revision 给了就问那个提交（--head 的历史计划不看工作区现在的文件） */
export function fileExists(root, file, revision = null) {
  if (!revision) return existsSync(join(root, file));
  try {
    git(root, ['cat-file', '-e', revision + ':' + file]);
    return true;
  } catch {
    return false;
  }
}
