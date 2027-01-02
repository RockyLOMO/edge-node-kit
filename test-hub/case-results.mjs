/**
 * TestHub 单单元逐用例明细（成功与失败同构）的纯函数编码与过滤。
 * 用例解析在 tools/testing/command.mjs 内经 resultDetails（与本地 verify 同源）完成；
 * 本模块只做脱敏、限长、封包与过滤，不依赖任何仓库重型模块，保证 TestAgent 自更新包依赖闭合。
 */
import { createHash } from 'node:crypto';

export const CASE_DETAIL_FILE = 'test-results.json';
export const CASE_RAW_DETAIL_FILE = 'raw-cases.json';
export const MAX_CASE_DETAIL_BYTES = 1_800_000; // 低于证据接口 2 MiB 单文件上限，留出余量
export const MAX_RAW_DETAIL_BYTES = 16 * 1024 * 1024;
export const MAX_CASE_ERROR_CHARS = 1000;

const SKIPPED_STATUSES = new Set(['skipped', 'pending', 'todo', 'deferred', 'disabled']);
const CASE_FILTERS = new Set(['all', 'failed', 'passed', 'skipped']);
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

export const isSkippedCaseStatus = (status) => SKIPPED_STATUSES.has(status);
const isPassStatus = (status) => status === 'passed' || status === 'expected';
export const isFailedCaseStatus = (status) => !isPassStatus(status) && !SKIPPED_STATUSES.has(status);

export function cleanCaseText(value, secrets = [], maxChars = MAX_CASE_ERROR_CHARS) {
  let text = String(value ?? '').replace(ANSI_RE, '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[redacted]');
  }
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

/** 统计一组用例：passed / failed / skipped 之和恒等于 total（notRun 计入 failed，deferred 计入 skipped）。 */
export function summarizeCases(cases, unexpectedSkips = 0) {
  let passed = 0, failed = 0, skipped = 0;
  for (const c of cases) {
    if (isPassStatus(c?.status)) passed += 1;
    else if (SKIPPED_STATUSES.has(c?.status)) skipped += 1;
    else failed += 1;
  }
  return {
    total: cases.length, passed, failed, skipped,
    unexpectedSkips: Number.isSafeInteger(unexpectedSkips) && unexpectedSkips >= 0 ? unexpectedSkips : 0,
  };
}

export function filterCaseItems(cases, filter = 'all') {
  if (!CASE_FILTERS.has(filter)) throw new Error(`invalid cases filter: ${String(filter)}`);
  if (filter === 'all') return cases;
  if (filter === 'failed') return cases.filter((c) => isFailedCaseStatus(c?.status));
  if (filter === 'passed') return cases.filter((c) => isPassStatus(c?.status));
  return cases.filter((c) => SKIPPED_STATUSES.has(c?.status));
}

/**
 * 把 command.mjs 写出的 raw-cases.json 解析对象封装成脱敏、有界（≤ maxBytes）的 test-results.json。
 * 摘要统计始终基于完整用例集；只有超过字节上限时 cases 才截断并置 casesTruncated=true，绝不谎报计数。
 */
export function finalizeCaseDetail({ raw, unitId, sha, secrets = [], maxBytes = MAX_CASE_DETAIL_BYTES }) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tests)) return { ok: false, reason: 'raw-case-detail-invalid' };
  const clean = (c, maxErr) => {
    const error = c?.error ? cleanCaseText(c.error, secrets, maxErr) : '';
    return {
      id: String(c?.id ?? ''),
      file: String(c?.file ?? ''),
      status: String(c?.status ?? 'unknown'),
      ...(Number.isFinite(c?.durationMs) ? { durationMs: Math.max(0, Math.round(c.durationMs)) } : {}),
      ...(error ? { error } : {}),
      ...(c?.category ? { category: String(c.category) } : {}),
      ...(c?.reason ? { reason: cleanCaseText(c.reason, secrets, 200) } : {}),
      ...(c?.fileLevel ? { fileLevel: true } : {}),
    };
  };
  const fullCases = raw.tests.map((c) => clean(c, MAX_CASE_ERROR_CHARS));
  const summary = summarizeCases(fullCases, Number(raw.unexpectedSkips));
  const makeBuf = (cases, truncated) => Buffer.from(JSON.stringify({
    version: 1,
    kind: 'testhub-case-detail',
    unit: String(unitId ?? ''),
    sha: String(sha ?? ''),
    code: Number.isInteger(raw.code) ? raw.code : 0,
    summary,
    casesTruncated: truncated,
    cases,
  }), 'utf8');

  let cases = fullCases, truncated = false, buf = makeBuf(cases, false);
  if (buf.length > maxBytes) {
    cases = fullCases.map((c) => (c.error && c.error.length > 300 ? { ...c, error: c.error.slice(0, 299) + '…' } : c));
    buf = makeBuf(cases, false);
  }
  if (buf.length > maxBytes) {
    const prioritized = [...fullCases.filter((c) => isFailedCaseStatus(c.status)), ...fullCases.filter((c) => !isFailedCaseStatus(c.status))]
      .map((c) => (c.error && c.error.length > 300 ? { ...c, error: c.error.slice(0, 299) + '…' } : c));
    let lo = 0, hi = prioritized.length, bestCount = 0, best = makeBuf([], true);
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = makeBuf(prioritized.slice(0, mid), true);
      if (candidate.length <= maxBytes) { best = candidate; bestCount = mid; lo = mid + 1; } else hi = mid - 1;
    }
    cases = prioritized.slice(0, bestCount);
    truncated = cases.length < fullCases.length;
    buf = best;
  }
  return { ok: true, buf, size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), summary, casesTruncated: truncated };
}
