// P1 6.2：测试产物 / 临时目录只读审计（不删除任何文件，不改安全删除守卫与阈值）。
//
// 统一口径（详见 docs/game/reports/PLAN-57-ARTIFACTS.md）：
// - 一次 E2E 运行独占 <scratch>/dreamtown-e2e-<hash>/（owner / holder.json 归属、有界清理、孤儿扫描只回收超过 24h 且进程确认退出的）；
// - 人类本机 verify 的 Playwright 失败产物与日志写在机器运行时 repos/<hash>/reports/<runId>/（runner 启动时自动回收超过 24h 且超额的旧目录）；
// - game-client/dist、game-client/dist-lab 是构建产物不是临时目录，只能走官方构建入口更新；
// - 工作区里的 .tmp-moved / game-client/.tmp-logs / test-results 等手工兜底目录不由工具删除，列出来交给人工确认。
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ownerStatus, repoRuntimeForGitDir } from '../agent/state.mjs';
import { DEFAULT_ORPHAN_AGE_MS, RUN_PREFIX, scratchRoot } from '../playwright/run-resources.mjs';

/** 目录体积 / 文件数（不跟随符号链接 / junction；有上限，避免扫到超大目录卡住） */
export function measureDir(dir, { maxEntries = 200_000 } = {}) {
  let bytes = 0;
  let files = 0;
  let entries = 0;
  let truncated = false;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let list;
    try {
      list = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of list) {
      if (++entries > maxEntries) {
        truncated = true;
        continue;
      }
      const path = join(current, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        stack.push(path);
      } else if (item.isFile()) {
        files++;
        try {
          bytes += lstatSync(path).size;
        } catch {
          /* 文件刚被清理掉 */
        }
      }
    }
  }
  return { bytes, files, truncated };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function ageOf(path, now) {
  try {
    return Math.max(0, now - lstatSync(path).mtimeMs);
  } catch {
    return 0;
  }
}

/**
 * 扫描一次运行目录并分类。只读。
 * active = 持有者进程还活着或确认不了；orphan-ready = 超过 24h 且确认已退出（下一次 verify 的孤儿扫描会收）；
 * recent-dead = 持有者已退出但未满 24h，先留着；unmanaged = 没有持有者记录（旧版本遗留，归属令牌对得上才由孤儿扫描处理）。
 */
export function inspectRunRoot(dir, { now = Date.now(), olderThanMs = DEFAULT_ORPHAN_AGE_MS } = {}) {
  const holder = readJson(join(dir, 'holder.json'));
  const owner = existsSync(join(dir, 'owner'));
  const size = measureDir(dir);
  const ageMs = ageOf(dir, now);
  let state = 'unmanaged';
  let holderStatus = null;
  if (holder && Number.isInteger(holder.pid) && holder.host === hostname()) {
    holderStatus = ownerStatus(holder);
    if (holderStatus === 'dead') state = ageMs >= olderThanMs ? 'orphan-ready' : 'recent-dead';
    else state = 'active';
  } else if (holder) {
    holderStatus = 'unknown';
    state = 'unconfirmed';
  }
  return {
    path: dir,
    name: dir.split(/[\\/]/).pop(),
    ownerFile: owner,
    state,
    holderStatus,
    ageHours: Math.round((ageMs / 3_600_000) * 10) / 10,
    ...size,
  };
}

const WORKTREE_DIRS = [
  { path: '.tmp', kind: 'fallback-temp', note: '官方测试入口在系统临时目录不可写时的兜底临时目录（已 gitignore）；删除前确认没有运行中的 verify' },
  { path: '.tmp-moved', kind: 'ad-hoc-moved', note: '手工挪开的旧 dist / test-results，非工具管理；需人工确认后清理' },
  { path: 'game-client/.tmp-logs', kind: 'ad-hoc-logs', note: '手工收集的旧日志，非工具管理；需人工确认后清理' },
  { path: 'game-client/test-results', kind: 'playwright-default', note: '直接跑 Playwright 的默认失败产物；官方 verify 写到 reports/<runId>/playwright；需人工确认后清理' },
  { path: 'test-results', kind: 'playwright-default', note: '仓库根 Playwright / browser-check 的输出；需人工确认后清理' },
  { path: 'game-client/playwright-report', kind: 'playwright-default', note: 'Playwright HTML 报告（若生成）；需人工确认后清理' },
  { path: 'game-client/dist', kind: 'build-output', note: '构建产物，不是临时目录；只能走官方构建入口更新，不手工删除' },
  { path: 'game-client/dist-lab', kind: 'build-output', note: 'Motion Lab 测试宿主构建产物，不是临时目录' },
];

function inspectRepoDirs(root, now) {
  return WORKTREE_DIRS.flatMap(({ path, kind, note }) => {
    const full = join(root, path);
    if (!existsSync(full)) return [];
    return [{ path: relative(root, full).replaceAll('\\', '/'), kind, note, ageHours: Math.round((ageOf(full, now) / 3_600_000) * 10) / 10, ...measureDir(full) }];
  });
}

function gitCommonDir(root) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** 本机 verify 证据区：由 runner 启动时按保留策略自动清理，审计只统计体量供人工查看 */
function inspectEvidence(reports, now) {
  if (!reports) return null;
  if (!existsSync(reports)) return { path: reports, runs: 0, evidenceIndex: 0, ...measureDir(reports) };
  const entries = readdirSync(reports, { withFileTypes: true });
  const runs = entries.filter((e) => e.isDirectory() && e.name !== 'evidence').length;
  const evidenceDir = join(reports, 'evidence');
  const evidenceIndex = existsSync(evidenceDir) ? readdirSync(evidenceDir).filter((name) => name.endsWith('.json')).length : 0;
  return { path: reports, runs, evidenceIndex, ageHours: Math.round((ageOf(reports, now) / 3_600_000) * 10) / 10, ...measureDir(reports) };
}

export function auditArtifacts({
  root = process.cwd(),
  scratch = scratchRoot(),
  gitDir = gitCommonDir(root),
  reportsDir = gitDir ? join(repoRuntimeForGitDir(gitDir), 'reports') : null,
  now = Date.now(),
  olderThanMs = DEFAULT_ORPHAN_AGE_MS,
} = {}) {
  let runRoots = [];
  try {
    runRoots = readdirSync(scratch, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(RUN_PREFIX))
      .map((entry) => inspectRunRoot(join(scratch, entry.name), { now, olderThanMs }));
  } catch {
    /* scratch 目录还不存在 */
  }
  const repoDirs = inspectRepoDirs(root, now);
  const evidence = inspectEvidence(reportsDir, now);
  const needsConfirmation = repoDirs.filter((entry) => entry.kind === 'ad-hoc-moved' || entry.kind === 'ad-hoc-logs' || entry.kind === 'playwright-default');
  return {
    schemaVersion: 1,
    readOnly: true,
    root,
    scratch,
    runRoots,
    runSummary: {
      total: runRoots.length,
      active: runRoots.filter((r) => r.state === 'active').length,
      orphanReady: runRoots.filter((r) => r.state === 'orphan-ready').length,
      recentDead: runRoots.filter((r) => r.state === 'recent-dead').length,
      unconfirmed: runRoots.filter((r) => r.state === 'unconfirmed' || r.state === 'unmanaged').length,
    },
    repoDirs,
    evidence,
    needsConfirmation,
    policy: {
      liveRuns: '<scratch>/dreamtown-e2e-<hash>/，owner + holder.json 归属；官方 verify 拿重任务租约后扫描并只回收超过 24h 且进程确认退出的目录',
      evidence: '<machine-runtime>/repos/<hash>/reports/<runId>/（report.json、各阶段日志/JSON、playwright 失败产物、dynamic 采集）由 runner 启动时保留最近 30 次且清理超 24h 的旧目录',
      humanOnly: needsConfirmation.map((entry) => entry.path),
    },
  };
}

function formatBytes(bytes) {
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(1)} GB`;
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  if (bytes >= 1 << 10) return `${(bytes / (1 << 10)).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatReport(report) {
  const lines = [];
  lines.push(`测试产物只读审计（不删除任何文件）`);
  lines.push(`仓库：${report.root}`);
  lines.push(`E2E scratch：${report.scratch}`);
  lines.push(`运行目录：共 ${report.runSummary.total}，active ${report.runSummary.active}，孤儿可回收 ${report.runSummary.orphanReady}，刚退出的 ${report.runSummary.recentDead}，确认不了/旧遗留 ${report.runSummary.unconfirmed}`);
  for (const run of report.runRoots) {
    const flag = run.truncated ? '（统计截断）' : '';
    lines.push(`  - [${run.state}] ${run.name} ${formatBytes(run.bytes)} / ${run.files} 文件 / ${run.ageHours}h${flag}`);
  }
  lines.push('工作区目录：');
  for (const dir of report.repoDirs) {
    lines.push(`  - ${dir.path} [${dir.kind}] ${formatBytes(dir.bytes)} / ${dir.files} 文件 / ${dir.ageHours}h — ${dir.note}`);
  }
  if (report.evidence) {
    lines.push(`证据保留区：${report.evidence.path}（${report.evidence.runs} 次运行、${report.evidence.evidenceIndex} 条证据索引，${formatBytes(report.evidence.bytes)}，不自动清理）`);
  }
  lines.push(report.needsConfirmation.length ? `需要人工确认后清理：${report.needsConfirmation.map((d) => d.path).join('、')}` : '没有需要人工确认清理的目录');
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const report = auditArtifacts();
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else console.log(formatReport(report));
}
