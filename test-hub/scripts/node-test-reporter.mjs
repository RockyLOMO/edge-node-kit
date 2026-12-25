/**
 * Node 内置 test runner 专用 reporter（`node --test --test-reporter=...` 协议为异步生成器，区别于 Playwright/Vitest 类钩子）。
 * 按文件聚合 test:pass / test:fail 用例计数（文件级汇总事件 details.type === 'file' 与 suite 事件跳过，避免重复计数），
 * 结束时 yield 可读行与 XW_RESULT_CHUNK 分块文本给标准输出，绝不发起任何网络请求。
 */
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { collectHostInfo, formatMarkerLines } from '../ci-summary.mjs';

const cleanMsg = (s) => String(s ?? '')
  .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 1200);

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

function relFile(file, root) {
  if (!file) return '';
  const norm = String(file).replace(/\\/g, '/');
  if (isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(String(file))) return relative(root, resolve(file)).split(sep).join('/');
  if (/^(?:game-client|game-server|test-hub|tools)\//.test(norm)) return norm.replace(/^\.\//, '');
  return relative(root, resolve(process.cwd(), norm)).split(sep).join('/');
}

function failureMessage(details) {
  const err = details?.error;
  if (!err) return 'test failed';
  return cleanMsg(err.message ?? String(err));
}

export default async function* nodeTestReporter(source) {
  const root = findRepoRoot();
  const suite = process.env.CI_SUITE || 'test-hub';
  const shard = process.env.CI_SHARD || '';
  const startedAt = Date.now();
  let host = null;
  try { host = collectHostInfo(); } catch { host = null; }
  if (host) {
    // 通过 yield 输出到运行器标准输出，保证 GitHub 日志中一定可见
    yield formatMarkerLines('HOST', host) + '\n';
  }

  const byFile = new Map();
  for await (const ev of source) {
    if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue;
    const d = ev.data || {};
    if (d.details?.type !== 'test' || !d.file) continue;
    const file = relFile(d.file, root);
    if (!file || file.startsWith('..')) continue;
    let b = byFile.get(file);
    if (!b) { b = new Map(); byFile.set(file, b); }
    const key = `${d.nesting ?? 0}:${d.name}:${d.line ?? 0}:${d.column ?? 0}`;
    const skipped = Boolean(d.skip || d.todo || d.details?.skip || d.details?.todo || d.details?.skipped);
    const state = ev.type === 'test:fail' && !skipped ? 'failed' : skipped ? 'skipped' : 'passed';
    b.set(key, {
      state,
      durationMs: Math.max(0, Math.round(Number(d.details?.duration_ms) || 0)),
      error: state === 'failed' ? failureMessage(d.details) : null,
    });
  }

  const items = [];
  for (const [file, tests] of byFile.entries()) {
    let passed = 0, failed = 0, skipped = 0, dur = 0, firstError = null;
    for (const t of tests.values()) {
      dur += t.durationMs;
      if (t.state === 'passed') passed += 1;
      else if (t.state === 'failed') { failed += 1; if (!firstError) firstError = t.error || 'failed'; }
      else skipped += 1;
    }
    const total = passed + failed + skipped;
    items.push({
      file, kind: 'test-hub', status: failed > 0 ? 'failed' : 'passed',
      totalCount: total, passedCount: passed, failedCount: failed, skippedCount: skipped,
      durationMs: dur, error: firstError,
    });
  }
  items.sort((a, b) => a.file.localeCompare(b.file));

  const summary = {
    v: 1, suite, kind: 'test-hub', shard: shard || null,
    durationMs: Math.max(0, Date.now() - startedAt),
    host, items,
  };
  const failedFiles = items.filter((i) => i.status === 'failed').length;
  const totalTests = items.reduce((acc, i) => acc + i.totalCount, 0);
  const failedTests = items.reduce((acc, i) => acc + i.failedCount, 0);
  yield `\n[ci-summary] suite=${suite} files=${items.length} failedFiles=${failedFiles} tests=${totalTests} failedTests=${failedTests}\n`;
  yield formatMarkerLines('RESULT', summary) + '\n';
}
