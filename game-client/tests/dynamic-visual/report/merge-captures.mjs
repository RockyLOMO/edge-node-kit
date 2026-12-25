/**
 * T28 / WF05：把多份动态视觉采集（同一 spec 的分片，或在多台机器上采的同一份报告）合成一个标准 run 目录。
 *
 * 目录与 review-store 相同：manifest.json / metrics.json / summary.json / reviews.json + <caseDir>/...
 * 只在内存里合并后逐文件原子写入；已有有效 case 目录不重写、不复制整个历史。合并前后的每个 case 都重新核对
 * 产物路径 / 大小 / SHA-256，并拒绝重复 caseHash、元数据绑定不一致、符号链接和路径越界。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import {
  REVIEW_STORE_FILE,
  REVIEW_STORE_VERSION,
  caseDirName,
  classifyCase,
  computeReviewStatus,
  deepEqual,
  isSafeRelativePath,
  loadReviewRun,
  readReviewStore,
  sha256Hex,
  verifyCaseArtifacts,
} from './review-store.mjs';

const META_KEYS = ['head', 'workspaceFingerprint', 'inputFingerprint', 'protocolVersion', 'policyVersion'];
const STAGE_NAMES = ['capture', 'geometry', 'pixelLayers', 'visualReview', 'final'];

function safeSegment(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 64
    && !/[\\/:*?"<>|\u0000-\u001f]/.test(name) && name !== '.' && name !== '..' && !/[. ]$/.test(name);
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}-${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function assertNoSymlink(path, label) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} must not be a symbolic link: ${path}`);
}

/**
 * 只读检查一份采集目录，返回合并要用的结构；不写任何文件。
 * 任何结构 / 产物 / 路径 / 审阅绑定问题直接抛错（调用方不会把损坏或伪造的采集合进正式证据）。
 */
export function inspectCapture(rootDir) {
  const root = resolve(rootDir);
  assertNoSymlink(root, 'capture directory');
  let run;
  try {
    run = loadReviewRun(root);
  } catch (error) {
    throw new Error(`cannot load capture ${root}: ${error.message}`);
  }
  const { manifest, summary, metrics } = run;
  if (!Array.isArray(manifest.cases) || !Array.isArray(summary.cases) || !Array.isArray(metrics.cases)) throw new Error(`capture ${root}: manifest/summary/metrics need cases arrays`);
  if (summary.cases.length !== manifest.cases.length || metrics.cases.length !== manifest.cases.length) {
    throw new Error(`capture ${root}: manifest/summary/metrics case counts differ`);
  }
  const store = readReviewStore(root);
  const cases = [];
  const seen = new Set();
  manifest.cases.forEach((caseReport, index) => {
    const hash = caseReport?.caseHash;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`capture ${root}: case[${index}] has an invalid caseHash`);
    if (seen.has(hash)) throw new Error(`capture ${root}: duplicate caseHash ${hash}`);
    seen.add(hash);
    if (summary.cases[index]?.caseHash !== hash) throw new Error(`capture ${root}: summary case ${index} does not match manifest case ${hash}`);
    if (metrics.cases[index]?.caseHash !== hash) throw new Error(`capture ${root}: metrics case ${index} does not match manifest case ${hash}`);
    const dir = caseDirName(caseReport, summary);
    if (!safeSegment(dir) || !isSafeRelativePath(dir)) throw new Error(`capture ${root}: case ${hash} has an unsafe directory name "${dir}"`);
    const caseDirPath = join(root, dir);
    assertNoSymlink(caseDirPath, `case directory for ${hash}`);
    if (!existsSync(caseDirPath)) throw new Error(`capture ${root}: case directory is missing for ${hash}: ${dir}`);
    const evidence = verifyCaseArtifacts(root, dir, caseReport);
    if (!evidence.ok) throw new Error(`capture ${root}: ${evidence.problems.join('; ')}`);
    for (const artifact of caseReport.artifacts ?? []) {
      if (!isSafeRelativePath(artifact.path)) throw new Error(`capture ${root}: case ${hash} artifact path is unsafe: ${artifact.path}`);
      const parts = artifact.path.split('/');
      if (parts.length < 2 || parts[0] !== dir || parts.slice(1).some((part) => part === '..')) throw new Error(`capture ${root}: case ${hash} artifact path escapes its directory: ${artifact.path}`);
      assertNoSymlink(join(root, artifact.path), `artifact for ${hash}`);
    }
    cases.push({
      caseHash: hash,
      caseReport,
      dir,
      summaryCase: summary.cases[index],
      metricsCase: metrics.cases[index],
      sourceRoot: root,
    });
  });
  for (const hash of Object.keys(store.records)) {
    if (!seen.has(hash)) throw new Error(`capture ${root}: ${REVIEW_STORE_FILE} has a record for case ${hash} that is not in the manifest`);
    const record = store.records[hash];
    for (const key of META_KEYS) {
      if ((record.binding?.[key] ?? null) !== (manifest[key] ?? null)) {
        throw new Error(`capture ${root}: review for ${hash} is bound to ${key} "${record.binding?.[key] ?? '<none>'}" but the manifest says "${manifest[key] ?? '<none>'}"`);
      }
    }
  }
  return { root, manifest, summary, metrics, store, cases, byHash: new Map(cases.map((entry) => [entry.caseHash, entry])) };
}

function copyTreeNoSymlinks(src, dst) {
  const stat = lstatSync(src);
  if (stat.isSymbolicLink()) throw new Error(`refusing to copy symbolic link: ${src}`);
  if (stat.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`refusing to copy symbolic link: ${join(src, entry.name)}`);
      copyTreeNoSymlinks(join(src, entry.name), join(dst, entry.name));
    }
    return;
  }
  if (!stat.isFile()) throw new Error(`refusing to copy non-regular file: ${src}`);
  copyFileSync(src, dst);
}

function caseSignature(caseReport) {
  return sha256Hex(JSON.stringify(caseReport));
}

function mergeMeta(parts) {
  const out = {};
  for (const key of META_KEYS) {
    const values = new Set();
    for (const part of parts) {
      const value = part.manifest?.[key];
      if (value !== undefined && value !== null) values.add(value);
    }
    if (values.size > 1) throw new Error(`cannot merge captures: ${key} differs (${[...values].join(', ')})`);
    if (values.size === 1) out[key] = [...values][0];
  }
  for (const key of ['protocolVersion', 'policyVersion']) if (!out[key]) throw new Error(`cannot merge captures: ${key} is missing`);
  return out;
}

function unionSorted(lists) {
  const all = new Set();
  for (const list of lists) for (const item of list ?? []) all.add(item);
  return [...all].sort();
}

function buildSummary({ manifest, cases, baseManifest }) {
  const byVerdict = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
  const byClassification = { pass: 0, 'product-fail': 0, 'tool-blocked': 0, 'review-pending': 0, na: 0, 'not-run': 0 };
  const byStage = Object.fromEntries(STAGE_NAMES.map((stage) => [stage, { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 }]));
  let frames = 0;
  let artifacts = 0;
  let artifactBytes = 0;
  let stagesComplete = true;
  const summaryCases = cases.map((entry) => {
    const caseReport = entry.caseReport;
    const metricsCase = entry.metricsCase ?? {};
    const summaryCase = entry.summaryCase ?? {};
    const classification = metricsCase.classification ?? summaryCase.classification ?? classifyCase(caseReport);
    const stages = summaryCase.stages ?? metricsCase.stages;
    const frameCount = summaryCase.frameCount ?? metricsCase.frameCount ?? caseReport.frames?.length ?? 0;
    byVerdict[caseReport.finalVerdict] = (byVerdict[caseReport.finalVerdict] ?? 0) + 1;
    byClassification[classification] = (byClassification[classification] ?? 0) + 1;
    frames += frameCount;
    artifacts += metricsCase.artifactCount ?? caseReport.artifacts?.length ?? 0;
    artifactBytes += metricsCase.artifactBytes ?? (caseReport.artifacts ?? []).reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
    if (stages && STAGE_NAMES.every((stage) => stages[stage]?.verdict)) {
      for (const stage of STAGE_NAMES) byStage[stage][stages[stage].verdict] += 1;
    } else {
      stagesComplete = false;
    }
    return {
      caseKey: caseReport.caseKey,
      caseHash: caseReport.caseHash,
      dir: entry.dir,
      finalVerdict: caseReport.finalVerdict,
      autoVerdict: caseReport.autoVerdict,
      classification,
      stages,
      frameCount,
    };
  });
  const coverage = {
    kinds: unionSorted(cases.map((entry) => entry.caseReport.caseDef?.subject?.kind)),
    subjects: unionSorted(cases.map((entry) => entry.caseReport.caseDef?.subject?.id)),
    actions: unionSorted(cases.map((entry) => entry.caseReport.caseDef?.actionId)),
    facings: unionSorted(cases.map((entry) => entry.caseReport.caseDef?.view?.facing ?? 'none')),
    adapters: unionSorted(cases.map((entry) => entry.caseReport.adapterId)),
    modes: unionSorted(cases.map((entry) => entry.caseReport.sampleMode ?? 'unspecified')),
  };
  const totals = {
    cases: cases.length,
    frames,
    artifacts,
    artifactBytes,
    byVerdict,
    byClassification,
    ...(stagesComplete ? { byStage } : {}),
  };
  return {
    runId: manifest.runId,
    protocolVersion: manifest.protocolVersion,
    policyVersion: manifest.policyVersion,
    generatedAt: manifest.generatedAt,
    reviewStatus: manifest.reviewStatus,
    totals,
    coverage,
    cases: summaryCases,
  };
}

/**
 * 合并若干采集目录到 targetDir：
 * - targetDir 已有同 caseHash 且内容相同 -> 幂等跳过；内容不同 / 新采集与已有采集重复 caseHash -> 拒绝；
 * - 只复制 target 里还没有的 case 目录（先写临时目录再 rename），不重写已有有效文件；
 * - 根 manifest / metrics / summary / reviews 原子写入；
 * - 全部来源先检查（产物哈希、路径安全、绑定、caseHash 去重）再落盘，失败不破坏 target。
 * 返回合并后的 { rootDir, manifest, metrics, summary, reviewStatus, caseCount, added }。
 */
export function mergeCaptures(targetDir, sourceDirs, { generatedAt = new Date().toISOString() } = {}) {
  if (typeof targetDir !== 'string' || !targetDir) throw new Error('mergeCaptures needs a target directory');
  const target = resolve(targetDir);
  assertNoSymlink(target, 'target capture directory');
  if (existsSync(target) && !lstatSync(target).isDirectory()) throw new Error(`target capture path is not a directory: ${target}`);
  const sources = [...new Set((sourceDirs ?? []).filter(Boolean).map((dir) => resolve(dir)))].filter((dir) => dir !== target);
  const existing = existsSync(target) && existsSync(join(target, 'manifest.json')) ? inspectCapture(target) : null;
  const inspected = [];
  for (const source of sources) {
    if (!existsSync(source)) continue; // 失败分片可能还没写出采集目录：按缺 case 处理，由证据检查点名
    inspected.push(inspectCapture(source));
  }
  const baseManifest = existing?.manifest ?? inspected[0]?.manifest ?? null;
  if (!baseManifest) {
    mkdirSync(target, { recursive: true });
    return { rootDir: target, manifest: null, metrics: null, summary: null, reviewStatus: 'reviewPending', caseCount: 0, added: 0 };
  }
  const meta = mergeMeta([...(existing ? [existing] : []), ...inspected]);
  const runId = baseManifest.runId ?? existing?.manifest?.runId ?? inspected[0]?.manifest?.runId;
  const mergedCases = new Map();
  const order = [];
  const addCase = (entry) => {
    const previous = mergedCases.get(entry.caseHash);
    if (previous) {
      throw new Error(deepEqual(previous.caseReport, entry.caseReport)
        ? `cannot merge captures: case ${entry.caseHash} appears in more than one capture`
        : `cannot merge captures: case ${entry.caseHash} appears in more than one capture with different content`);
    }
    mergedCases.set(entry.caseHash, entry);
    order.push(entry.caseHash);
    return true;
  };
  if (existing) for (const entry of existing.cases) addCase(entry);
  const toCopy = [];
  for (const source of inspected) {
    for (const entry of source.cases) {
      const added = addCase(entry);
      if (added) toCopy.push(entry);
    }
  }
  // 合并 reviews.json
  const records = {};
  let hadStore = false;
  const addStore = (store) => {
    if (existsSync(join(store.root, REVIEW_STORE_FILE))) hadStore = true;
    for (const [hash, record] of Object.entries(store.store.records ?? {})) {
      if (!mergedCases.has(hash)) throw new Error(`cannot merge captures: ${REVIEW_STORE_FILE} record for ${hash} is not a merged case`);
      const previous = records[hash];
      if (previous) {
        if (!deepEqual(previous, record)) throw new Error(`cannot merge captures: conflicting review records for case ${hash}`);
      } else {
        records[hash] = record;
      }
    }
  };
  if (existing) addStore(existing);
  for (const source of inspected) addStore(source);
  for (const [hash, record] of Object.entries(records)) {
    for (const key of META_KEYS) {
      if ((record.binding?.[key] ?? null) !== (meta[key] ?? null)) throw new Error(`cannot merge captures: review for ${hash} is bound to ${key} "${record.binding?.[key] ?? '<none>'}" but merged capture has "${meta[key] ?? '<none>'}"`);
    }
  }

  const cases = order.map((hash) => mergedCases.get(hash));
  const manifest = {
    protocolVersion: meta.protocolVersion,
    policyVersion: meta.policyVersion,
    runId,
    ...(baseManifest.owner !== undefined ? { owner: baseManifest.owner } : {}),
    ...(baseManifest.machine !== undefined ? { machine: baseManifest.machine } : {}),
    ...(baseManifest.baseline !== undefined ? { baseline: baseManifest.baseline } : {}),
    ...(meta.head !== undefined ? { head: meta.head } : {}),
    ...(meta.workspaceFingerprint !== undefined ? { workspaceFingerprint: meta.workspaceFingerprint } : {}),
    ...(meta.inputFingerprint !== undefined ? { inputFingerprint: meta.inputFingerprint } : {}),
    ...(baseManifest.environmentClass !== undefined ? { environmentClass: baseManifest.environmentClass } : {}),
    generatedAt,
    cases: cases.map((entry) => entry.caseReport),
    reviewStatus: computeReviewStatus(cases.map((entry) => entry.caseReport)),
  };
  const metrics = {
    runId,
    generatedAt,
    protocolVersion: meta.protocolVersion,
    policyVersion: meta.policyVersion,
    cases: cases.map((entry) => ({ ...entry.metricsCase, caseHash: entry.caseHash })),
  };
  const summary = buildSummary({ manifest, cases, baseManifest });

  // 落盘：先复制新 case 目录（临时目录 + rename），失败回滚本次新建目录，不动已有有效文件
  mkdirSync(target, { recursive: true });
  const createdDirs = [];
  const rollback = () => {
    for (const dir of createdDirs.reverse()) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };
  try {
    for (const entry of toCopy) {
      const dst = join(target, entry.dir);
      if (existsSync(dst)) {
        const existingCase = existing?.byHash?.get(entry.caseHash);
        if (existingCase && caseSignature(existingCase.caseReport) === caseSignature(entry.caseReport)) continue;
        throw new Error(`cannot merge captures: target already has a directory ${entry.dir} for another case`);
      }
      const tmp = join(target, `.${entry.dir}.${randomUUID()}.tmp`);
      copyTreeNoSymlinks(join(entry.sourceRoot, entry.dir), tmp);
      renameSync(tmp, dst);
      createdDirs.push(dst);
    }
    writeJsonAtomic(join(target, 'manifest.json'), manifest);
    writeJsonAtomic(join(target, 'metrics.json'), metrics);
    writeJsonAtomic(join(target, 'summary.json'), summary);
    if (hadStore || Object.keys(records).length > 0) {
      const sorted = Object.fromEntries(Object.keys(records).sort().map((hash) => [hash, records[hash]]));
      writeJsonAtomic(join(target, REVIEW_STORE_FILE), { schemaVersion: REVIEW_STORE_VERSION, runId, records: sorted });
    }
    inspectCapture(target);
  } catch (error) {
    rollback();
    throw error;
  }
  return { rootDir: target, manifest, metrics, summary, reviewStatus: manifest.reviewStatus, caseCount: cases.length, added: toCopy.length };
}
