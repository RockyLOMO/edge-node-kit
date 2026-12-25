#!/usr/bin/env node
/**
 * 60 号 / 57 号 H-09：动态视觉用例计划预览（只读）。
 *
 * 用法：
 *   node tools/visual-plan.mjs --changed game-client/src/renderers/actor/character.ts
 *   node tools/visual-plan.mjs --changed a.ts,b.ts --json
 *   node tools/visual-plan.mjs --base origin/main
 *
 * 读 game-client/tests/dynamic-visual/manifest.json（与 verify 的 planner 同一份），按 selection.mjs 的规则给出
 * 选中哪些 case、是否全量回退、原因与场景依赖命中；不跑测试、不写文件。
 */
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planDynamicRunners, readCaseIndex, resolveDynamicSelection, normalizePath } from '../game-client/tests/dynamic-visual/selection.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const json = argv.includes('--json');
const changed = [];
let base = null;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--changed' && argv[i + 1]) {
    for (const part of String(argv[++i]).split(',')) if (part.trim()) changed.push(normalizePath(part.trim()));
  } else if (arg === '--base' && argv[i + 1]) {
    base = argv[++i];
  } else if (arg === '--help' || arg === '-h') {
    console.log('usage: node tools/visual-plan.mjs [--changed a,b] [--base <git-ref>] [--json]');
    process.exit(0);
  }
}
if (base) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: root, encoding: 'utf8' });
    for (const line of out.split(/\r?\n/)) if (line.trim()) changed.push(normalizePath(line.trim()));
  } catch (error) {
    console.error(`visual-plan: cannot read git diff for base "${base}": ${error.message}`);
    process.exit(2);
  }
}
if (changed.length === 0) {
  console.error('visual-plan: no changed paths (pass --changed a,b or --base <git-ref>)');
  process.exit(2);
}
const index = readCaseIndex(root);
if (!index || index.stale) {
  const result = { ok: false, problems: index?.problems ?? ['manifest.json not found'] };
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.error('visual-plan: manifest is missing or stale:\n- ' + result.problems.join('\n- '));
  process.exit(1);
}
const selection = resolveDynamicSelection(changed, index.manifest);
const runners = planDynamicRunners(selection, index.manifest);
const summary = {
  ok: true,
  changed,
  outcome: selection.outcome,
  reason: selection.reason,
  fullFallback: selection.fullFallback,
  caseCount: selection.caseIds.length,
  caseIds: selection.caseIds,
  matrixSourcesChanged: selection.matrixSourcesChanged ?? [],
  unmatched: selection.unmatched ?? [],
  runners,
};
if (json) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}
console.log(`outcome: ${summary.outcome} (${summary.reason})`);
console.log(`cases: ${summary.caseCount}${summary.fullFallback ? ' [full matrix]' : ''}`);
if (summary.caseIds.length) console.log(summary.caseIds.map((id) => `  - ${id}`).join('\n'));
if (summary.matrixSourcesChanged.length) console.log(`matrix sources changed: ${summary.matrixSourcesChanged.join(', ')}`);
if (summary.unmatched.length) console.log(`unmatched paths: ${summary.unmatched.join(', ')}`);
for (const runner of summary.runners) {
  console.log(`runner ${runner.spec ?? runner.name ?? '?'}: ${Array.isArray(runner.caseIds) ? runner.caseIds.length : 0} case(s)${runner.shards ? `, ${runner.shards.length} shard(s)` : ''}`);
}
