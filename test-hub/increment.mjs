/**
 * TestHub 增量选测：只按已确认的 base..head 提交计算受影响用例，不执行候选代码、不写仓库。
 * review 非 null 时 tests 恒为空，调用方必须按阻塞处理，不能自动放大或当作通过。
 */
import { git, nul } from '../tools/testing/git.mjs';
import { createPlan } from '../tools/testing/impact.mjs';
import { classify } from '../tools/testing/registry.mjs';
import { PATH_PATTERNS } from './domain.mjs';
import { matchesSelectorDomains, validateDomains } from './scope.mjs';

const PROFILES = new Set(['xiaowang', 'node', 'maven', 'gradle']);
const SHA_RE = /^[0-9a-f]{40}$/i;
const SELECTOR_RE = /^[A-Za-z0-9_@./+-]{1,500}$/;
const MAX_TESTS = 512;
const FIXED_TOKENS = new Map([
  ['docs', '@docs'], ['browser-check', '@browser-check'], ['voice', '@voice'],
  ['server-typecheck', '@server-typecheck'], ['game-build', '@game-build'],
]);

const validSelector = (value) => typeof value === 'string' && SELECTOR_RE.test(value)
  && !/^[/-]/.test(value) && value.split('/').every((part) => part && part !== '.' && part !== '..');

function blocked(changed, reason) {
  return { tests: [], changed, review: String(reason).slice(0, 1000) };
}

function finished(changed, tests, review) {
  if (review) return blocked(changed, review);
  const unique = [...new Set(tests)];
  if (unique.length > MAX_TESTS) return blocked(changed, `Incremental selection has ${unique.length} tests, exceeding ${MAX_TESTS}`);
  if (unique.some((test) => !validSelector(test))) return blocked(changed, 'Incremental selection contains an unsupported test selector');
  return { tests: unique, changed, review: null };
}

const DOC_TEXT = /\.(?:md|markdown|txt|rst|adoc)$/i;
const isDocumentation = (file) => classify(file, { coverage: 'focused' })?.docs === true
  || (/^(?:docs?|documentation)\//i.test(file) && DOC_TEXT.test(file));

function changedSelector(file, profile, selected) {
  if (profile === 'node') return selected.has(file) ? file : null;
  const match = /(?:^|\/)src\/test\/java\/(.+)\.java$/.exec(file);
  if (!match) return null;
  const selector = match[1].replaceAll('/', '.');
  return selected.has(selector) ? selector : null;
}

async function selectXiaowang(path, base, head) {
  const plan = await createPlan({ root: path, base, head, coverage: 'focused' });
  const entries = plan.changedFiles ?? [];
  const changed = new Set(entries.flatMap((entry) => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path])).size;
  const problems = [];
  if (plan.level === 'T4') problems.push('T4 full verification requires review');
  for (const item of plan.blocked ?? []) problems.push(String(item));
  if (plan.unmapped?.length) problems.push(`Unmapped verification inputs: ${plan.unmapped.join(', ')}`);
  if (plan.deferred?.some((entry) => entry?.phase === 'tooling')) problems.push('Tooling change has no mapped targeted test');

  const tests = [];
  const unsupported = new Set();
  for (const entry of plan.tests ?? []) {
    if (FIXED_TOKENS.has(entry?.id)) { tests.push(FIXED_TOKENS.get(entry.id)); continue; }
    const pattern = PATH_PATTERNS[entry?.id];
    if (!pattern || !Array.isArray(entry.files) || !entry.files.length) { unsupported.add(String(entry?.id ?? 'unknown')); continue; }
    for (const file of entry.files) {
      if (pattern.test(file) && validSelector(file)) tests.push(file);
      else unsupported.add(`${entry.id}:${String(file).slice(0, 80)}`);
    }
  }
  if (unsupported.size) problems.push(`Unsupported plan stages: ${[...unsupported].slice(0, 5).join(', ')}`);
  return finished(changed, tests, problems.length ? [...new Set(problems)].join('; ') : null);
}

function selectOther(path, profile, base, head, originalTests) {
  const files = nul(git(path, ['diff', '--name-only', '-z', '--no-renames', base, head]));
  const selected = new Set(originalTests);
  const found = [];
  const unmatched = [];
  for (const file of files) {
    const selector = changedSelector(file, profile, selected);
    if (selector) found.push(selector);
    else if (!isDocumentation(file)) unmatched.push(file);
  }
  if (unmatched.length) {
    const shown = unmatched.slice(0, 5).map((file) => String(file).slice(0, 120)).join(', ');
    return blocked(files.length, `Changed files outside selected tests: ${shown}${unmatched.length > 5 ? ` (+${unmatched.length - 5})` : ''}`);
  }
  return finished(files.length, found, null);
}

export async function selectIncrement({ path, profile, base, head, tests, domains } = {}) {
  const wantedDomains = domains === undefined || domains === null ? null : validateDomains(domains);
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new TypeError('path must be a trusted repository path');
  if (!PROFILES.has(profile)) throw new TypeError('unsupported profile');
  if (typeof base !== 'string' || !SHA_RE.test(base) || typeof head !== 'string' || !SHA_RE.test(head)) {
    throw new TypeError('base and head must be exact 40-character commit SHAs');
  }
  if (!Array.isArray(tests) || tests.some((test) => typeof test !== 'string')) throw new TypeError('tests must be an array of selectors');
  const start = base.toLowerCase();
  const end = head.toLowerCase();
  if (start === end) return { tests: [], changed: 0, review: null };
  // 域过滤只收缩最终选择器列表，不改变 review（T4/阻塞仍如实报告）；review 非空时 tests 本就为空。
  const result = profile === 'xiaowang' ? await selectXiaowang(path, start, end) : selectOther(path, profile, start, end, tests);
  if (!wantedDomains || result.review || !result.tests.length) return result;
  return { ...result, tests: result.tests.filter((test) => matchesSelectorDomains(test, wantedDomains)) };
}
