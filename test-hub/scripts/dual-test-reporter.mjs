/**
 * 双框架自定义测试 Reporter（同时实现 Playwright 与 Vitest 扩展点，纯 Node 零依赖）：
 * - 只聚合「每个测试文件」的用例计数 / 成功 / 失败 / 耗时 / 失败摘要（前 3 条失败附用例名，便于 GA 不回传完整 stdout 时定位失败项）；
 * - 结束时把汇总以 XW_RESULT_CHUNK 打到 stdout 日志（TestHub 只读 GitHub 日志回收），并按环境变量输出一份 JSON 文件备查；
 * - 绝不发送任何网络请求，绝不连接 TestHub Hub。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { collectHostInfo, flattenVitestTasks, formatMarkerLines } from '../ci-summary.mjs';

const MAX_ERR = 1200;

const cleanMsg = (s) => String(s ?? '')
  .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, MAX_ERR);

function findRepoRoot() {
  if (process.env.GITHUB_WORKSPACE && existsSync(join(process.env.GITHUB_WORKSPACE, 'game-client'))) {
    return resolve(process.env.GITHUB_WORKSPACE);
  }
  let dir = resolve(process.cwd());
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'game-client')) && existsSync(join(dir, 'game-server'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(process.cwd());
}

function relFile(absOrRel, root) {
  if (!absOrRel) return '';
  const norm = String(absOrRel).replace(/\\/g, '/');
  if (isAbsolute(absOrRel) || /^[A-Za-z]:[\\/]/.test(String(absOrRel))) {
    return relative(root, resolve(absOrRel)).split(sep).join('/');
  }
  // 相对路径：若已含 game-client/ 等顶层前缀直接规范化，否则拼上 cwd 再相对 root
  if (/^(?:game-client|game-server|test-hub|tools)\//.test(norm)) return norm.replace(/^\.\//, '');
  return relative(root, resolve(process.cwd(), norm)).split(sep).join('/');
}

export default class DualTestReporter {
  constructor(options = {}) {
    this.opts = options ?? {};
    this.root = findRepoRoot();
    this.suite = String(process.env.CI_SUITE || this.opts.suite || 'test');
    this.shard = String(process.env.CI_SHARD || this.opts.shard || '');
    this.startedAt = Date.now();
    this.started = false;
    this.emitted = false;
    this.host = null;
    // key = file -> { file, kind, tests: Map(caseKey -> { passed, failed, skipped, durationMs, error }) }
    this.byFile = new Map();
  }

  kindForFile(file) {
    if (this.suite && this.suite !== 'all' && this.suite !== 'test') return this.suite;
    if (file.startsWith('test-hub/') || file.startsWith('tools/')) return 'test-hub';
    if (file.startsWith('game-server/')) return 'server-unit';
    if (file.includes('/e2e/')) return 'game-e2e';
    return 'game-unit';
  }

  ensureStart() {
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();
    try { this.host = collectHostInfo(); } catch { this.host = null; }
    if (this.host) {
      try { process.stdout.write(formatMarkerLines('HOST', this.host) + '\n'); } catch { /* ignore */ }
    }
  }

  bucket(file) {
    let b = this.byFile.get(file);
    if (!b) {
      b = { file, kind: this.kindForFile(file), tests: new Map() };
      this.byFile.set(file, b);
    }
    return b;
  }

  // ---------- Playwright ----------
  onBegin() {
    this.ensureStart();
  }

  onTestEnd(test, result) {
    this.ensureStart();
    const file = relFile(test?.location?.file, this.root);
    if (!file) return;
    const titlePath = typeof test.titlePath === 'function' ? test.titlePath().join(' › ') : String(test?.title ?? '');
    const caseKey = `${titlePath}`;
    const st = String(result?.status ?? '');
    let state = 'skipped';
    if (st === 'passed' || (st === 'failed' && test?.expectedStatus === 'failed')) state = 'passed';
    else if (st === 'failed' || st === 'timedOut' || st === 'interrupted') state = 'failed';
    else if (st === 'skipped') state = 'skipped';
    const err = state === 'failed' ? cleanMsg(result?.error?.message || result?.errors?.[0]?.message || st) : null;
    this.bucket(file).tests.set(caseKey, {
      name: titlePath.split(' › ').filter(Boolean).pop() || caseKey,
      state, durationMs: Number(result?.duration) || 0, error: err,
    });
  }

  onEnd() {
    this.emitSummary();
  }

  // ---------- Vitest 5 ----------
  onInit() {
    this.ensureStart();
  }

  onTestRunEnd(testModules) {
    this.ensureStart();
    for (const mod of Array.isArray(testModules) ? testModules : []) {
      const f = mod?.task ?? mod;
      const rawPath = f?.filepath ?? f?.name ?? mod?.moduleId;
      const file = relFile(rawPath, this.root);
      if (!file) continue;
      const leaves = flattenVitestTasks(f?.tasks ?? []);
      const b = this.bucket(file);
      for (const leaf of leaves) {
        const state = (leaf.state === 'pass' || leaf.state === 'passed') ? 'passed'
          : (leaf.state === 'fail' || leaf.state === 'failed') ? 'failed' : 'skipped';
        b.tests.set(leaf.name, { name: String(leaf.name ?? ''), state, durationMs: leaf.durationMs, error: state === 'failed' ? cleanMsg(leaf.error || 'failed') : null });
      }
    }
    this.emitSummary();
  }

  // 兼容老 Vitest 调用路径（若已被 onTestRunEnd 结算则幂等跳过）
  onFinished(files) {
    if (this.emitted || !Array.isArray(files)) return;
    this.ensureStart();
    for (const f of files) {
      const file = relFile(f?.filepath ?? f?.name, this.root);
      if (!file) continue;
      const leaves = flattenVitestTasks(f?.tasks ?? []);
      const b = this.bucket(file);
      for (const leaf of leaves) {
        const state = (leaf.state === 'pass' || leaf.state === 'passed') ? 'passed'
          : (leaf.state === 'fail' || leaf.state === 'failed') ? 'failed' : 'skipped';
        b.tests.set(leaf.name, { name: String(leaf.name ?? ''), state, durationMs: leaf.durationMs, error: state === 'failed' ? cleanMsg(leaf.error || 'failed') : null });
      }
    }
    this.emitSummary();
  }

  emitSummary() {
    if (this.emitted) return;
    this.emitted = true;
    const items = [];
    for (const b of this.byFile.values()) {
      let passed = 0, failed = 0, skipped = 0, dur = 0;
      const failedSamples = [];
      for (const t of b.tests.values()) {
        dur += t.durationMs || 0;
        if (t.state === 'passed') passed += 1;
        else if (t.state === 'failed') {
          failed += 1;
          // GA 作业只按文件粒度回传 error：把前 3 条失败用例名放进首段，避免调用方只看到一句通用断言错误而不知道哪条挂了
          if (failedSamples.length < 3) {
            const label = String(t.name || '').replace(/@\S+/g, '').trim().slice(0, 90) || '未命名用例';
            const msg = cleanMsg(t.error || 'failed').slice(0, 300);
            failedSamples.push(`${label}: ${msg}`);
          }
        } else skipped += 1;
      }
      const more = failed > failedSamples.length ? `（另有 ${failed - failedSamples.length} 条失败）` : '';
      const firstError = failedSamples.length ? `${failedSamples.join(' | ')}${more}`.slice(0, MAX_ERR) : null;
      const total = passed + failed + skipped;
      items.push({
        file: b.file, kind: b.kind, status: failed > 0 ? 'failed' : 'passed',
        totalCount: total, passedCount: passed, failedCount: failed, skippedCount: skipped,
        durationMs: Math.round(dur), error: firstError,
      });
    }
    items.sort((a, b) => a.file.localeCompare(b.file));
    const summary = {
      v: 1,
      suite: this.suite,
      kind: items[0]?.kind || this.suite,
      shard: this.shard || null,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      host: this.host,
      items,
    };
    let failedFiles = 0, totalTests = 0, failedTests = 0;
    for (const it of items) {
      if (it.status === 'failed') failedFiles += 1;
      totalTests += it.totalCount;
      failedTests += it.failedCount;
    }
    try {
      const outPath = process.env.CI_SUMMARY_OUT || this.opts.outputFile;
      if (outPath) {
        const p = resolve(process.cwd(), outPath);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, JSON.stringify(summary), 'utf8');
      }
    } catch { /* 文件备查失败不影响日志输出 */ }

    try {
      process.stdout.write(`\n[ci-summary] suite=${summary.suite} shard=${summary.shard || '-'} files=${items.length} failedFiles=${failedFiles} tests=${totalTests} failedTests=${failedTests}\n`);
      process.stdout.write(formatMarkerLines('RESULT', summary) + '\n');
    } catch { /* 日志输出失败不阻塞进程退出 */ }
  }
}
