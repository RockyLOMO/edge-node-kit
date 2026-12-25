/**
 * 60 号 §7 / §8.3 的视觉审阅记录：逻辑只在这里写一份（纯 Node），`tools/visual-review.mjs` 命令和 TypeScript 侧
 * （report/review.ts，runner / 证据代码用）都调用它——仓库的工具链不能 import .ts。
 *
 * 它只记录审阅者声明的事实，从不采集，也不碰自动结果（D01–D11 / Runner_EventCoverage 的数值原样不动）、
 * 测量值和图像哈希。签收写进四处，全是审阅派生的字段：
 *   reviews.json（run 根）  签收记录 + 绑定（head / workspaceFingerprint / inputFingerprint / 协议 / 策略版本）+ 被替换的历史
 *   manifest.json           cases[i].review、D12 条目、finalVerdict / blockedReason（按 runner 同一条结论规则重算）、reviewStatus
 *   summary.json            reviewStatus、每个 case 的 finalVerdict / 归类、计数
 *   metrics.json            只同步 verdicts / classification / review 摘要和 D12 条目，测量值一个字节不动
 *
 * 拒绝的情形（每条都有稳定文案，tests 逐条钉住）：未知 case；不在本案的帧；PASS 没看全（固定相位 = 全部帧，
 * 连续 = state.keyFrames 列出的关键帧）；倍率不是时间轴声明的、或连续 case 没把每一档都看了；已有不同结论的签收却没给
 * --replace + 理由；自动结论不是 PASS 却签 PASS；审阅者为空；产物和 manifest 里的哈希 / 大小对不上（点名文件和两个哈希）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const REVIEW_STORE_VERSION = 1;
export const REVIEW_STORE_FILE = 'reviews.json';
export const VISUAL_REVIEW_ID = 'D12_VisualReviewCheck';
export const REVIEW_KINDS = Object.freeze(['human', 'vision-agent']);
export const REVIEW_VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED']);
export const REVIEW_STATUSES = Object.freeze(['reviewPending', 'partial', 'complete', 'failed']);
export const VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'NA']);
export const CLASSIFICATIONS = Object.freeze(['pass', 'product-fail', 'tool-blocked', 'review-pending', 'na', 'not-run']);

export const REVIEW_USAGE = `npm run visual:review -- --report <dir> --case <caseHash> --verdict PASS|FAIL|BLOCKED --reviewer <name> --kind human|vision-agent
                 [--frames all|<list>] [--speeds 1,0.25] [--defect-frames <list>] [--notes <text>] [--replace "<reason>"]
npm run visual:review -- --report <dir> --verify

  --report <dir>      run 根目录（含 manifest.json / summary.json / metrics.json）
  --case <caseHash>   要签收的 case（manifest 里的完整 caseHash）
  --verdict           实际看后的结论：PASS / FAIL / BLOCKED（看不了 = BLOCKED，不能不签）
  --reviewer <name>   审阅者标识（人或 Agent 的名字），不能为空
  --kind              human | vision-agent
  --frames            all 或逗号分隔的帧号：PASS 必须覆盖全案（固定相位 = 全部帧；连续 = state.keyFrames）
  --speeds            实际看过的录像倍率：连续 case 的时间轴声明的每一档都要看（默认 1；60 号 §4 要求 1 与 0.25）
  --defect-frames     缺陷帧（FAIL 必须给缺陷帧或 --notes）
  --notes             说明
  --replace "<why>"   覆盖已有的签收必须写明理由；旧记录保留在 reviews.json 的 history 里
  --verify            重新核对每条记录和全部产物哈希，重算 reviewStatus 写进 summary.json（不改测量值）

退出码：0 = 完成；1 = --verify 校验发现问题；2 = 拒绝（签收没写入）。`;

export const reviewUsage = () => REVIEW_USAGE;

export class ReviewRefusal extends Error {
  /** 稳定的类别码（tests 用它断言），message 是给人看的完整文案 */
  constructor(code, message) {
    super(message);
    this.name = 'ReviewRefusal';
    this.code = code;
  }
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const isVerdict = (v) => VERDICTS.includes(v);

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function parseFrameList(text, flag) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new ReviewRefusal('usage', `${flag} must be "all" or a comma-separated list of non-negative frame numbers, got "${String(text)}"`);
  }
  const out = [];
  for (const part of text.split(',')) {
    const s = part.trim();
    if (!/^\d+$/.test(s)) throw new ReviewRefusal('usage', `${flag} must be "all" or a comma-separated list of non-negative frame numbers, got "${text}"`);
    out.push(Number(s));
  }
  return out;
}

function parseSpeedList(text, flag) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new ReviewRefusal('usage', `${flag} must be a comma-separated list of positive playback rates such as 1,0.25, got "${String(text)}"`);
  }
  const out = [];
  for (const part of text.split(',')) {
    const s = part.trim();
    const n = Number(s);
    if (!/^\d+(\.\d+)?$/.test(s) || !(n > 0) || !Number.isFinite(n)) {
      throw new ReviewRefusal('usage', `${flag} must be a comma-separated list of positive playback rates such as 1,0.25, got "${text}"`);
    }
    out.push(n);
  }
  return out;
}

const KNOWN_OPTIONS = new Set(['report', 'case', 'verdict', 'reviewer', 'kind', 'frames', 'speeds', 'defect-frames', 'notes', 'replace', 'verify', 'help']);

/**
 * 解析命令行。返回 { mode: 'help' | 'verify' | 'sign', ... }；参数不对抛 ReviewRefusal('usage')。
 * `--` 之后 npm 会原样传入，所以这里也接受并跳过一个开头的 `--`。
 */
export function parseReviewArgs(argv) {
  const values = new Map();
  const flags = new Set();
  let verify = false;
  let help = false;
  const list = [...argv];
  if (list[0] === '--') list.shift();
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (arg === '--verify') {
      verify = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new ReviewRefusal('usage', `unexpected argument "${arg}": options start with --`);
    const name = arg.slice(2);
    if (!/^[a-z-]+$/.test(name)) throw new ReviewRefusal('usage', `unknown option "${arg}"`);
    if (flags.has(name)) throw new ReviewRefusal('usage', `option --${name} was given twice`);
    flags.add(name);
    const value = list[i + 1];
    // 值缺失（下一个就是别的选项）要点名；`--notes "-- 这样开头的文字"` 仍然接受
    if (value === undefined || (value.startsWith('--') && KNOWN_OPTIONS.has(value.slice(2)))) {
      throw new ReviewRefusal('usage', `option --${name} needs a value`);
    }
    i += 1;
    values.set(name, value);
  }
  const known = ['report', 'case', 'verdict', 'reviewer', 'kind', 'frames', 'speeds', 'defect-frames', 'notes', 'replace'];
  for (const name of flags) {
    if (!known.includes(name)) throw new ReviewRefusal('usage', `unknown option "--${name}"`);
  }
  if (help) return { mode: 'help' };
  const report = values.get('report');
  if (report === undefined) throw new ReviewRefusal('usage', '--report <dir> is required');
  const signOptions = ['case', 'verdict', 'reviewer', 'kind', 'frames', 'speeds', 'defect-frames', 'notes', 'replace'];
  if (verify) {
    const extra = signOptions.filter((o) => flags.has(o));
    if (extra.length > 0) throw new ReviewRefusal('usage', `--verify re-validates the whole report and takes no sign-off options (got ${extra.map((o) => `--${o}`).join(', ')})`);
    return { mode: 'verify', report };
  }
  const missing = ['case', 'verdict', 'reviewer', 'kind'].filter((o) => !flags.has(o));
  if (missing.length > 0) throw new ReviewRefusal('usage', `a sign-off needs ${missing.map((o) => `--${o}`).join(', ')} (or use --verify)`);
  const verdict = values.get('verdict');
  if (!REVIEW_VERDICTS.includes(verdict)) throw new ReviewRefusal('usage', `--verdict must be PASS, FAIL or BLOCKED, got "${verdict}"`);
  const kind = values.get('kind');
  if (!REVIEW_KINDS.includes(kind)) throw new ReviewRefusal('usage', `--kind must be human or vision-agent, got "${kind}"`);
  const reviewer = values.get('reviewer');
  if (!nonEmpty(reviewer)) throw new ReviewRefusal('reviewer', '--reviewer must be a non-empty name');
  const framesText = values.get('frames');
  const frames = framesText === undefined ? undefined : framesText.trim() === 'all' ? 'all' : parseFrameList(framesText, '--frames');
  const speedsText = values.get('speeds');
  return {
    mode: 'sign',
    report,
    caseHash: values.get('case'),
    verdict,
    reviewer: reviewer.trim(),
    kind,
    frames,
    speeds: speedsText === undefined ? undefined : parseSpeedList(speedsText, '--speeds'),
    defectFrames: flags.has('defect-frames') ? parseFrameList(values.get('defect-frames'), '--defect-frames') : [],
    notes: flags.has('notes') ? values.get('notes').trim() : undefined,
    replace: flags.has('replace') ? values.get('replace').trim() : undefined,
  };
}

/** 建议的签收命令（报告里的待审阅队列用它；参数名和 parseReviewArgs 一致） */
export function formatReviewCommand(request) {
  const parts = ['npm run visual:review --', `--report "${request.report}"`, `--case ${request.caseHash}`, `--verdict ${request.verdict}`, `--reviewer "${request.reviewer}"`, `--kind ${request.kind}`];
  if (request.frames !== undefined) parts.push(`--frames ${request.frames === 'all' ? 'all' : request.frames.join(',')}`);
  if (request.speeds && request.speeds.length > 0) parts.push(`--speeds ${request.speeds.join(',')}`);
  if (request.defectFrames && request.defectFrames.length > 0) parts.push(`--defect-frames ${request.defectFrames.join(',')}`);
  if (request.notes) parts.push(`--notes "${request.notes.replace(/"/g, '\\"')}"`);
  if (request.replace) parts.push(`--replace "${request.replace.replace(/"/g, '\\"')}"`);
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// 读 run 目录（结构校验只覆盖这里用到的字段；完整的白名单校验在 manifest.ts 的 readRunManifest）
// ---------------------------------------------------------------------------

function shapeProblems(manifest) {
  const problems = [];
  if (!isObject(manifest)) return ['manifest.json must be a JSON object'];
  for (const key of ['protocolVersion', 'policyVersion', 'runId']) {
    if (!nonEmpty(manifest[key])) problems.push(`${key} must be a non-empty string`);
  }
  for (const key of ['head', 'workspaceFingerprint', 'inputFingerprint', 'owner', 'machine', 'baseline', 'environmentClass']) {
    if (manifest[key] !== undefined && typeof manifest[key] !== 'string') problems.push(`${key} must be a string when present`);
  }
  if (manifest.reviewStatus !== undefined && !REVIEW_STATUSES.includes(manifest.reviewStatus)) problems.push(`reviewStatus "${String(manifest.reviewStatus)}" is not one of ${REVIEW_STATUSES.join(' | ')}`);
  if (!Array.isArray(manifest.cases)) {
    problems.push('cases must be an array');
    return problems;
  }
  const seen = new Set();
  manifest.cases.forEach((c, i) => {
    const at = `cases[${i}]`;
    if (!isObject(c)) {
      problems.push(`${at} must be an object`);
      return;
    }
    if (typeof c.caseKey !== 'string') problems.push(`${at}.caseKey must be a string`);
    if (typeof c.caseHash !== 'string' || !/^[0-9a-f]{64}$/.test(c.caseHash)) problems.push(`${at}.caseHash must be a 64-hex SHA-256`);
    else {
      if (seen.has(c.caseHash)) problems.push(`${at}: duplicate caseHash ${c.caseHash}`);
      seen.add(c.caseHash);
      if (typeof c.caseKey === 'string' && sha256Hex(c.caseKey) !== c.caseHash) problems.push(`${at}: caseHash is not the SHA-256 of caseKey`);
    }
    if (!isObject(c.caseDef)) problems.push(`${at}.caseDef must be an object`);
    else if (!isObject(c.caseDef.timeline)) problems.push(`${at}.caseDef.timeline must be an object`);
    else if (c.caseDef.timeline.speeds !== undefined && !(Array.isArray(c.caseDef.timeline.speeds) && c.caseDef.timeline.speeds.every((s) => typeof s === 'number' && s > 0))) {
      problems.push(`${at}.caseDef.timeline.speeds must be an array of positive numbers`);
    }
    if (!Array.isArray(c.frames)) problems.push(`${at}.frames must be an array`);
    else {
      c.frames.forEach((f, j) => {
        if (!isObject(f) || !Number.isInteger(f.frame) || f.frame < 0 || typeof f.tMs !== 'number') problems.push(`${at}.frames[${j}] needs an integer frame and a numeric tMs`);
        else if (f.state !== undefined && !isObject(f.state)) problems.push(`${at}.frames[${j}].state must be an object`);
      });
    }
    if (!Array.isArray(c.artifacts)) problems.push(`${at}.artifacts must be an array`);
    else {
      c.artifacts.forEach((a, j) => {
        if (!isObject(a) || typeof a.id !== 'string' || typeof a.kind !== 'string' || typeof a.path !== 'string') problems.push(`${at}.artifacts[${j}] needs id / kind / path`);
        else if (typeof a.sizeBytes !== 'number' || !/^[0-9a-f]{64}$/.test(String(a.sha256))) problems.push(`${at}.artifacts[${j}] needs sizeBytes and a 64-hex sha256`);
      });
    }
    if (!Array.isArray(c.assertions)) problems.push(`${at}.assertions must be an array`);
    else c.assertions.forEach((a, j) => {
      if (!isObject(a) || typeof a.id !== 'string' || !isVerdict(a.verdict) || !Array.isArray(a.frameIds)) problems.push(`${at}.assertions[${j}] needs id / verdict / frameIds`);
    });
    if (!isVerdict(c.autoVerdict)) problems.push(`${at}.autoVerdict must be PASS | FAIL | BLOCKED | NA`);
    if (!isVerdict(c.finalVerdict)) problems.push(`${at}.finalVerdict must be PASS | FAIL | BLOCKED | NA`);
    if (c.blockedReason !== undefined && typeof c.blockedReason !== 'string') problems.push(`${at}.blockedReason must be a string when present`);
    if (c.sampleMode !== undefined && c.sampleMode !== 'fixed-phase' && c.sampleMode !== 'continuous') problems.push(`${at}.sampleMode must be fixed-phase | continuous`);
    if (c.review !== undefined && !isObject(c.review)) problems.push(`${at}.review must be an object when present`);
  });
  return problems;
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function readJsonFile(path, what) {
  if (!existsSync(path)) throw new ReviewRefusal('manifest', `${what} is missing: ${path}`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ReviewRefusal('manifest', `${what} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 读 run 根的三份 JSON 并做最小结构校验；任何问题都是拒绝（不猜） */
export function loadReviewRun(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') throw new ReviewRefusal('manifest', '--report must be a directory path');
  const root = resolve(rootDir);
  const paths = { root, manifest: join(root, 'manifest.json'), summary: join(root, 'summary.json'), metrics: join(root, 'metrics.json'), store: join(root, REVIEW_STORE_FILE) };
  const manifest = readJsonFile(paths.manifest, 'manifest.json');
  const problems = shapeProblems(manifest);
  // 签收要同步 summary.json / metrics.json 里的审阅派生字段：缺了任何一份，这个 run 目录就不完整，不猜
  const summary = readJsonFile(paths.summary, 'summary.json');
  const metrics = readJsonFile(paths.metrics, 'metrics.json');
  if (!isObject(summary) || !Array.isArray(summary.cases) || !isObject(summary.totals)) problems.push('summary.json needs cases[] and totals{}');
  if (!isObject(metrics) || !Array.isArray(metrics.cases)) problems.push('metrics.json needs cases[]');
  if (problems.length > 0) throw new ReviewRefusal('manifest', `invalid report ${paths.root}: ${problems.join('; ')}`);
  return { rootDir: root, paths, manifest, summary, metrics };
}

/** case 目录名：summary.json 的 dir，其次第一个产物路径的首段，最后是 caseHash 本身（和 writeRunManifest 的默认一致） */
export function caseDirName(caseReport, summary) {
  const fromSummary = summary?.cases?.find((c) => c && c.caseHash === caseReport.caseHash)?.dir;
  if (typeof fromSummary === 'string' && isSafeSegment(fromSummary)) return fromSummary;
  const first = Array.isArray(caseReport.artifacts) ? caseReport.artifacts.find((a) => isObject(a) && typeof a.path === 'string') : undefined;
  if (first) {
    const segment = first.path.split('/')[0];
    if (isSafeSegment(segment) && !first.path.startsWith('frames/') && !first.path.startsWith('clips/')) return segment;
  }
  return caseReport.caseHash;
}

function isSafeSegment(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 64 && !/[\\/:*?"<>|\u0000-\u001f]/.test(s) && s !== '.' && s !== '..' && !/[. ]$/.test(s);
}

/** 产物路径必须是 root 内的相对路径：拒绝绝对路径、..、反斜杠、盘符 */
export function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.includes('\\') || rel.includes('\0') || rel.includes(':')) return false;
  if (rel.startsWith('/')) return false;
  return rel.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..' && !/[. ]$/.test(s));
}

/**
 * 核对一个产物：路径合法、在 case 目录之下、文件在、大小和 SHA-256 与 manifest 一致。
 * 读的是 run 级 manifest.json，产物路径形如 <caseDir>/frames/000.png（writeRunManifest 写的）；message 的格式和 manifest.ts 一致，另带路径。
 */
export function inspectArtifact(rootDir, caseDir, caseHash, artifact) {
  const id = String(artifact.id);
  const base = { id, kind: artifact.kind, relPath: artifact.path, ok: false, expectedSha256: artifact.sha256, expectedSize: artifact.sizeBytes, actualSha256: null, actualSize: null };
  if (!isSafeRelativePath(artifact.path)) {
    return { ...base, state: 'unsafe-path', message: `case ${caseHash}: artifact "${id}" path "${artifact.path}" is not a safe relative path` };
  }
  if (!isSafeSegment(caseDir) || artifact.path.split('/')[0] !== caseDir) {
    return { ...base, state: 'unsafe-path', message: `case ${caseHash}: artifact "${id}" path "${artifact.path}" is not under its case directory "${caseDir}"` };
  }
  const root = resolve(rootDir);
  const abs = resolve(root, artifact.path);
  if (abs !== root && !abs.startsWith(root.endsWith(sep) ? root : root + sep)) {
    return { ...base, state: 'unsafe-path', message: `case ${caseHash}: artifact "${id}" path "${artifact.path}" escapes the run directory` };
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return { ...base, state: 'missing', message: `case ${caseHash}: artifact "${id}" file is missing: ${artifact.path}` };
  }
  const size = statSync(abs).size;
  const sha = sha256Hex(readFileSync(abs));
  const result = { ...base, absPath: abs, actualSha256: sha, actualSize: size };
  // 大小和哈希都报：改过的图两个都对不上，只报一个等于把证据藏起来一半
  const diffs = [];
  if (size !== artifact.sizeBytes) diffs.push(`size ${size} != manifest ${artifact.sizeBytes}`);
  if (sha !== artifact.sha256) diffs.push(`sha256 ${sha} != manifest ${artifact.sha256}`);
  if (diffs.length > 0) return { ...result, state: sha !== artifact.sha256 ? 'sha256' : 'size', message: `case ${caseHash}: artifact "${id}" ${diffs.join(', ')} (${artifact.path})` };
  return { ...result, state: 'ok', ok: true, message: '' };
}

export function verifyCaseArtifacts(rootDir, caseDir, caseReport) {
  const problems = [];
  const inspected = [];
  for (const a of caseReport.artifacts) {
    const r = inspectArtifact(rootDir, caseDir, caseReport.caseHash, a);
    inspected.push(r);
    if (!r.ok) problems.push(r.message);
  }
  return { ok: problems.length === 0, problems, inspected };
}

// ---------------------------------------------------------------------------
// 覆盖与倍率规则（和 D12_VisualReviewCheck 同义：这里是为了不依赖 .ts 而复写的一份）
// ---------------------------------------------------------------------------

/** 固定相位 = 全部帧；连续 = state.keyFrames 列出的关键帧 */
export function reviewCoverage(caseReport) {
  const frames = caseReport.frames.map((f) => f.frame);
  const continuous = caseReport.sampleMode === 'continuous' || caseReport.frames.some((f) => f.timing !== undefined);
  const keyFrames = new Set();
  for (const f of caseReport.frames) {
    const listed = f.state?.keyFrames;
    if (Array.isArray(listed)) for (const n of listed) if (Number.isInteger(n)) keyFrames.add(n);
  }
  return { continuous, frames: frames.sort((a, b) => a - b), keyFrames: [...keyFrames].sort((a, b) => a - b) };
}

/** 时间轴声明的录像倍率；没声明 = [1]（协议默认） */
export function requiredSpeeds(caseReport) {
  const speeds = caseReport.caseDef?.timeline?.speeds;
  return Array.isArray(speeds) && speeds.length > 0 ? [...speeds] : [1];
}

function frameListText(frames, limit = 10) {
  const sorted = [...frames].sort((a, b) => a - b);
  return sorted.length > limit ? `${sorted.slice(0, limit).join(', ')}, …` : sorted.join(', ');
}

const frameRange = (frames) => (frames.length === 0 ? 'no frames' : frames.length === 1 ? `frame ${frames[0]}` : `frames ${frames[0]}-${frames[frames.length - 1]}`);

function automaticBlockReason(caseReport) {
  const blocked = caseReport.assertions.find((a) => a.id !== VISUAL_REVIEW_ID && a.verdict === 'BLOCKED');
  return caseReport.blockedReason ?? (blocked ? `${blocked.id}: ${blocked.reason ?? 'BLOCKED'}` : 'no automatic assertion ran');
}

function validateCoverage(caseReport, review) {
  const { continuous, frames, keyFrames } = reviewCoverage(caseReport);
  const problems = [];
  const observed = new Set(review.observedFrames);
  const foreign = [...observed].filter((f) => !frames.includes(f));
  if (foreign.length > 0) {
    problems.push({ code: 'foreign-frames', message: `frame(s) ${frameListText(foreign)} are not frames of case ${caseReport.caseHash}: this case has ${frameRange(frames)}` });
  }
  if (review.verdict !== 'PASS') return problems;
  let required;
  if (continuous) {
    if (keyFrames.length === 0) {
      problems.push({ code: 'coverage', message: `continuous case ${caseReport.caseHash} lists no key frames (state.keyFrames): review coverage cannot be checked` });
      return problems;
    }
    required = keyFrames;
  } else {
    required = frames;
  }
  const missing = required.filter((f) => !observed.has(f));
  if (missing.length > 0) {
    problems.push({
      code: 'coverage',
      message: continuous
        ? `PASS review of continuous case ${caseReport.caseHash} must observe the key frames: ${required.length - missing.length} of ${required.length} observed (missing ${frameListText(missing)})`
        : `PASS review of case ${caseReport.caseHash} must observe every fixed phase: ${required.length - missing.length} of ${required.length} observed (missing ${frameListText(missing)})`,
    });
  }
  return problems;
}

function validateSpeeds(caseReport, review) {
  const problems = [];
  const declared = requiredSpeeds(caseReport);
  const speeds = review.observedSpeeds ?? [];
  for (const s of speeds) {
    if (!declared.includes(s)) problems.push({ code: 'speed', message: `speed ${s}x is not declared by Timeline.speeds [${declared.join(', ')}] of case ${caseReport.caseHash}` });
  }
  const continuous = reviewCoverage(caseReport).continuous;
  if (!continuous) return problems;
  const videos = caseReport.artifacts.filter((a) => a.kind === 'video');
  if (videos.length === 0) {
    problems.push({ code: 'clip', message: `continuous case ${caseReport.caseHash} has no recorded clip: the review cannot be bound to a real recording` });
    return problems;
  }
  if (review.verdict === 'PASS') {
    const notObserved = declared.filter((s) => !speeds.includes(s));
    if (notObserved.length > 0) {
      problems.push({ code: 'speed', message: `continuous case ${caseReport.caseHash}: speed ${notObserved.map((s) => `${s}x`).join(', ')} is declared by the timeline but was not observed (--speeds must list ${declared.join(', ')})` });
    }
  }
  for (const s of speeds) {
    if (!videos.some((a) => a.speed === s)) {
      problems.push({ code: 'clip', message: `continuous case ${caseReport.caseHash}: no recorded clip plays at ${s}x (Timeline.speeds)` });
    }
  }
  return problems;
}

/** 和 case 事实相关的规则（不含审阅者 / 类型 / 结论 / 指纹这些记录自身的字段） */
function validateCaseRules(caseReport, review) {
  const hash = caseReport.caseHash;
  const problems = [];
  if (!caseReport.assertions.some((a) => a.id === VISUAL_REVIEW_ID)) {
    problems.push({ code: 'no-d12', message: `case ${hash} does not include the visual review assertion (${VISUAL_REVIEW_ID}): add it to CaseDef.assertionIds before reviewing` });
  }
  if (review.verdict === 'PASS') {
    if (caseReport.autoVerdict !== 'PASS') {
      const detail = caseReport.autoVerdict === 'FAIL' ? `${caseReport.assertions.find((a) => a.verdict === 'FAIL')?.id ?? 'an assertion'} failed` : automaticBlockReason(caseReport);
      problems.push({ code: 'auto-verdict', message: `case ${hash} cannot be signed PASS: its automatic verdict is ${caseReport.autoVerdict} (${detail})` });
    }
    const frameArtifactIds = new Set(caseReport.artifacts.filter((a) => a.kind === 'frame' || a.kind === 'frame-detail').map((a) => a.id));
    for (const f of caseReport.frames) {
      if (!frameArtifactIds.has(f.artifactId)) {
        problems.push({ code: 'no-image', message: `frame ${f.frame} has no saved image (artifactId "${f.artifactId}" is not a frame artifact of case ${hash})` });
        break;
      }
    }
  }
  const frames = caseReport.frames.map((f) => f.frame);
  if (review.verdict === 'PASS' && review.observedFrames.length === 0 && frames.length > 0) {
    // 连看了哪几帧都没说：没有可核对的覆盖，直接说明，不再列「0 of N observed」
    problems.push({ code: 'frames-required', message: 'a PASS review must state the observed frames (--frames all or a list covering every frame of the case)' });
    return problems;
  }
  problems.push(...validateCoverage(caseReport, review));
  problems.push(...validateSpeeds(caseReport, review));
  const foreignDefects = (review.defectFrames ?? []).filter((f) => !frames.includes(f));
  if (foreignDefects.length > 0) {
    problems.push({ code: 'foreign-frames', message: `defect frame(s) ${frameListText(foreignDefects)} are not frames of case ${hash}: this case has ${frameRange(frames)}` });
  }
  if (review.verdict === 'FAIL' && (review.defectFrames ?? []).length === 0 && !nonEmpty(review.notes)) {
    problems.push({ code: 'defect', message: 'a FAIL review must name the defect frames (--defect-frames) or describe the defect (--notes)' });
  }
  return problems;
}

/**
 * 一条审阅记录对某个 case 是否成立。problems 的每一项 { code, message }；ok 时带 d12（这条记录推出的 D12 结果）。
 * 这里的每一条规则都和 assertions/index.ts 的 D12 同义：命令能签进去的，runner 的第二阶段一定也认。
 */
export function validateReview(caseReport, review, options = {}) {
  const problems = [];
  if (!nonEmpty(review.reviewer)) problems.push({ code: 'reviewer', message: '--reviewer must be a non-empty name' });
  if (!REVIEW_KINDS.includes(review.reviewerKind)) problems.push({ code: 'kind', message: `--kind must be human or vision-agent, got "${String(review.reviewerKind)}"` });
  if (!REVIEW_VERDICTS.includes(review.verdict)) problems.push({ code: 'verdict', message: `--verdict must be PASS, FAIL or BLOCKED, got "${String(review.verdict)}"` });
  if (!Array.isArray(review.observedFrames) || !Array.isArray(review.observedClips)) problems.push({ code: 'malformed', message: 'review record is malformed: observedFrames / observedClips must be arrays' });
  if (problems.length > 0) return { ok: false, problems };
  if (options.inputFingerprint !== undefined && review.inputFingerprint !== options.inputFingerprint) {
    problems.push({ code: 'fingerprint', message: `review is bound to input "${review.inputFingerprint ?? '<none>'}" but this run is "${options.inputFingerprint}"` });
  }
  problems.push(...validateCaseRules(caseReport, review));
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, problems, d12: reviewD12Result(caseReport, review) };
}

/** 由审阅记录推出 D12 的结果（和 assertions/index.ts 的 D12_VisualReviewCheck 同一条规则） */
export function reviewD12Result(caseReport, review) {
  const id = VISUAL_REVIEW_ID;
  const block = (reason, frameIds = []) => ({ id, verdict: 'BLOCKED', frameIds, reason });
  if (!nonEmpty(review.reviewer)) return block('Visual review missing reviewer identity');
  if (!nonEmpty(review.reviewedAt)) return block('Visual review missing reviewedAt');
  if (!REVIEW_KINDS.includes(review.reviewerKind)) return block(`Visual review missing reviewerKind ("human" | "vision-agent"), got ${String(review.reviewerKind)}`);
  if (review.verdict === 'FAIL') return { id, verdict: 'FAIL', frameIds: [...(review.defectFrames ?? [])], reason: review.notes || 'Visual review marked FAIL' };
  if (review.verdict === 'BLOCKED') return block(review.notes || 'Visual review marked BLOCKED', review.defectFrames ?? []);
  if (caseReport.frames.length === 0) return block('No frames were sampled: nothing to review');
  const problems = validateCaseRules(caseReport, review);
  if (problems.length > 0) {
    return block(
      `Visual review incomplete: ${problems.map((p) => p.message).join('; ')}`,
      caseReport.frames.filter((f) => !(review.observedFrames ?? []).includes(f.frame)).map((f) => f.frame),
    );
  }
  return { id, verdict: 'PASS', frameIds: [] };
}

// ---------------------------------------------------------------------------
// 结论（和 core/runner.ts 的 combineVerdicts / 结论规则、manifest.ts 的 classifyCase / computeReviewStatus 同义）
// ---------------------------------------------------------------------------

export function combineVerdicts(results) {
  if (results.length === 0) return 'BLOCKED';
  if (results.some((r) => r.verdict === 'FAIL')) return 'FAIL';
  if (results.some((r) => r.verdict === 'BLOCKED')) return 'BLOCKED';
  if (results.every((r) => r.verdict === 'NA')) return 'NA';
  return 'PASS';
}

export function classifyCase(caseReport) {
  if (caseReport.frames.length === 0) return 'not-run';
  if (caseReport.finalVerdict === 'FAIL') return 'product-fail';
  if (caseReport.finalVerdict === 'NA') return 'na';
  if (caseReport.finalVerdict === 'PASS') return 'pass';
  const automatic = caseReport.assertions.filter((a) => a.id !== VISUAL_REVIEW_ID);
  const visual = caseReport.assertions.find((a) => a.id === VISUAL_REVIEW_ID);
  const autoOk = automatic.length > 0 && automatic.every((a) => a.verdict === 'PASS' || a.verdict === 'NA');
  const onlyVisualPending = !caseReport.review && (visual === undefined || visual.verdict === 'BLOCKED');
  return autoOk && onlyVisualPending ? 'review-pending' : 'tool-blocked';
}

export function computeReviewStatus(cases) {
  if (cases.some((c) => c.finalVerdict === 'FAIL')) return 'failed';
  if (cases.length > 0 && cases.every((c) => c.finalVerdict === 'PASS' && c.review?.verdict === 'PASS')) return 'complete';
  if (cases.some((c) => c.review)) return 'partial';
  return 'reviewPending';
}

/** 把审阅记录套到 case 上（纯函数，返回新对象）：review、D12 条目、finalVerdict / blockedReason 按规则重算；autoVerdict 和其它断言原样 */
export function applyReview(caseReport, review) {
  const d12 = reviewD12Result(caseReport, review);
  const has = caseReport.assertions.some((a) => a.id === VISUAL_REVIEW_ID);
  const assertions = has ? caseReport.assertions.map((a) => (a.id === VISUAL_REVIEW_ID ? d12 : a)) : [...caseReport.assertions, d12];
  const reason0 = typeof caseReport.blockedReason === 'string' && !/^visual review pending/.test(caseReport.blockedReason) ? caseReport.blockedReason : undefined;
  let reason = reason0;
  let finalVerdict;
  if (assertions.some((r) => r.verdict === 'FAIL')) {
    finalVerdict = 'FAIL';
  } else if (d12.verdict !== 'PASS') {
    finalVerdict = 'BLOCKED';
    reason ??= `visual review pending: ${d12.reason ?? d12.verdict}`;
  } else if (caseReport.autoVerdict === 'BLOCKED') {
    finalVerdict = 'BLOCKED';
    reason ??= automaticBlockReason(caseReport);
  } else if (reason) {
    finalVerdict = 'BLOCKED';
  } else {
    finalVerdict = combineVerdicts(assertions);
  }
  const out = { ...caseReport, review, assertions, finalVerdict };
  if (reason) out.blockedReason = reason;
  else delete out.blockedReason;
  return out;
}

// ---------------------------------------------------------------------------
// 签收记录的读写
// ---------------------------------------------------------------------------

function writeJsonAtomic(path, value) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

const canonical = (value) => JSON.stringify(value, (_key, v) => (isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));

export function deepEqual(a, b) {
  return canonical(a) === canonical(b);
}

export function readReviewStore(rootDir) {
  const path = join(resolve(rootDir), REVIEW_STORE_FILE);
  if (!existsSync(path)) return { schemaVersion: REVIEW_STORE_VERSION, runId: null, records: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ReviewRefusal('store', `${REVIEW_STORE_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isObject(parsed) || parsed.schemaVersion !== REVIEW_STORE_VERSION || !isObject(parsed.records)) {
    throw new ReviewRefusal('store', `${REVIEW_STORE_FILE} must have schemaVersion ${REVIEW_STORE_VERSION} and a records object`);
  }
  for (const [hash, rec] of Object.entries(parsed.records)) {
    if (!/^[0-9a-f]{64}$/.test(hash) || !isObject(rec) || !isObject(rec.record) || !isObject(rec.binding) || typeof rec.recordedAt !== 'string' || !Array.isArray(rec.history)) {
      throw new ReviewRefusal('store', `${REVIEW_STORE_FILE}: record for "${hash}" is malformed`);
    }
  }
  return parsed;
}

function bindingOf(manifest) {
  return {
    head: manifest.head ?? null,
    workspaceFingerprint: manifest.workspaceFingerprint ?? null,
    inputFingerprint: manifest.inputFingerprint ?? null,
    protocolVersion: manifest.protocolVersion,
    policyVersion: manifest.policyVersion,
  };
}

/** 由请求和 case 事实组出协议形状的 ReviewRecord：observedClips 是本案在所看倍率上的真实录像（clipId） */
export function buildReviewRecord(caseReport, request, manifest, reviewedAt) {
  const speeds = request.speeds;
  const videos = caseReport.artifacts.filter((a) => a.kind === 'video' && (speeds === undefined || speeds.includes(a.speed)));
  const observedClips = [...new Set(videos.map((a) => a.clipId ?? a.id))];
  const allFrames = caseReport.frames.map((f) => f.frame).sort((a, b) => a - b);
  let frames = request.frames === 'all' ? allFrames : request.frames;
  if (frames === undefined) frames = request.verdict === 'FAIL' ? request.defectFrames : [];
  frames = [...new Set(frames)].sort((a, b) => a - b);
  return {
    reviewer: request.reviewer,
    reviewedAt,
    verdict: request.verdict,
    observedFrames: frames,
    observedClips,
    ...(request.defectFrames.length > 0 ? { defectFrames: [...new Set(request.defectFrames)].sort((a, b) => a - b) } : {}),
    ...(request.notes ? { notes: request.notes } : {}),
    ...(manifest.inputFingerprint !== undefined ? { inputFingerprint: manifest.inputFingerprint } : {}),
    ...(speeds !== undefined ? { observedSpeeds: [...new Set(speeds)] } : {}),
    reviewerKind: request.kind,
  };
}

function syncSummary(summary, manifest) {
  const byVerdict = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
  const byClassification = Object.fromEntries(CLASSIFICATIONS.map((c) => [c, 0]));
  const cases = manifest.cases.map((c) => {
    const classification = classifyCase(c);
    byVerdict[c.finalVerdict] = (byVerdict[c.finalVerdict] ?? 0) + 1;
    byClassification[classification] = (byClassification[classification] ?? 0) + 1;
    const prev = summary.cases.find((s) => s.caseHash === c.caseHash);
    return {
      caseKey: c.caseKey,
      caseHash: c.caseHash,
      dir: prev?.dir ?? caseDirName(c, summary),
      finalVerdict: c.finalVerdict,
      autoVerdict: c.autoVerdict,
      classification,
      frameCount: prev?.frameCount ?? c.frames.length,
    };
  });
  summary.cases = cases;
  summary.totals = summary.totals ?? {};
  if (isObject(summary.totals)) {
    summary.totals.cases = cases.length;
    summary.totals.byVerdict = byVerdict;
    summary.totals.byClassification = byClassification;
  }
  summary.reviewStatus = manifest.reviewStatus;
}

function syncMetrics(metrics, caseReport) {
  const m = metrics.cases.find((x) => x.caseHash === caseReport.caseHash);
  if (!m) return;
  const d12 = caseReport.assertions.find((a) => a.id === VISUAL_REVIEW_ID);
  m.verdicts = { ...m.verdicts, final: caseReport.finalVerdict };
  m.classification = classifyCase(caseReport);
  const idx = m.assertions ? m.assertions.findIndex((a) => a.id === VISUAL_REVIEW_ID) : -1;
  if (!Array.isArray(m.assertions)) m.assertions = [];
  if (d12) {
    const entry = { id: d12.id, verdict: d12.verdict, frameIds: [...d12.frameIds], ...(d12.reason ? { reason: d12.reason } : {}) };
    if (idx >= 0) m.assertions[idx] = entry;
    else m.assertions.push(entry);
  }
  const r = caseReport.review;
  if (r) {
    m.review = { reviewer: r.reviewer, verdict: r.verdict, observedFrames: r.observedFrames.length, observedClips: r.observedClips.length, ...(r.observedSpeeds ? { observedSpeeds: [...r.observedSpeeds] } : {}) };
  } else {
    delete m.review;
  }
}

/**
 * 登记一条签收。拒绝时抛 ReviewRefusal（什么都不写）；成功返回 { status, caseHash, record, finalVerdict, replaced, written }。
 */
export function recordReview(rootDir, request, options = {}) {
  const reviewedAt = typeof options.now === 'function' ? options.now() : (options.now ?? new Date().toISOString());
  const run = loadReviewRun(rootDir);
  const manifest = run.manifest;
  const idx = manifest.cases.findIndex((c) => c.caseHash === request.caseHash);
  if (idx < 0) {
    throw new ReviewRefusal('unknown-case', `unknown case "${request.caseHash}": run ${manifest.runId} has ${manifest.cases.length} case(s) and none has this caseHash`);
  }
  const caseReport = manifest.cases[idx];
  const dir = caseDirName(caseReport, run.summary);
  const evidence = verifyCaseArtifacts(run.rootDir, dir, caseReport);
  if (!evidence.ok) throw new ReviewRefusal('evidence', evidence.problems.join('; '));

  const store = readReviewStore(run.rootDir);
  const existing = store.records[request.caseHash];
  if (existing && request.replace === undefined) {
    throw new ReviewRefusal(
      'already-signed',
      `case ${request.caseHash} is already signed off (${existing.record.verdict} by ${existing.record.reviewer} at ${existing.record.reviewedAt}): pass --replace "<reason>" to record another verdict`,
    );
  }
  if (!existing && request.replace !== undefined) {
    throw new ReviewRefusal('nothing-to-replace', `--replace was given but case ${request.caseHash} has no signed review to replace`);
  }
  if (request.replace !== undefined && request.replace.trim() === '') {
    throw new ReviewRefusal('replace-reason', '--replace needs a reason: --replace "<why the earlier verdict is superseded>"');
  }

  const record = buildReviewRecord(caseReport, request, manifest, reviewedAt);
  const validation = validateReview(caseReport, record, { inputFingerprint: manifest.inputFingerprint });
  if (!validation.ok) throw new ReviewRefusal(validation.problems[0].code, validation.problems.map((p) => p.message).join('; '));

  const applied = applyReview(caseReport, record);
  manifest.cases[idx] = applied;
  manifest.reviewStatus = computeReviewStatus(manifest.cases);
  const written = [run.paths.manifest];
  writeJsonAtomic(run.paths.manifest, manifest);
  if (run.summary) {
    syncSummary(run.summary, manifest);
    written.push(run.paths.summary);
    writeJsonAtomic(run.paths.summary, run.summary);
  }
  if (run.metrics) {
    syncMetrics(run.metrics, applied);
    written.push(run.paths.metrics);
    writeJsonAtomic(run.paths.metrics, run.metrics);
  }
  store.runId = manifest.runId;
  store.records[request.caseHash] = {
    record,
    binding: bindingOf(manifest),
    recordedAt: reviewedAt,
    history: existing
      ? [
          ...existing.history,
          { record: existing.record, binding: existing.binding, recordedAt: existing.recordedAt, replacedReason: request.replace, replacedAt: reviewedAt },
        ]
      : [],
  };
  written.push(run.paths.store);
  writeJsonAtomic(run.paths.store, store);
  return {
    status: manifest.reviewStatus,
    caseHash: request.caseHash,
    record,
    finalVerdict: applied.finalVerdict,
    d12: validation.d12,
    replaced: existing ? { reviewer: existing.record.reviewer, verdict: existing.record.verdict, reviewedAt: existing.record.reviewedAt } : null,
    written,
  };
}

/**
 * 重新核对整趟：全部产物哈希、每条记录的绑定 / 投影 / 推导结论 / 覆盖仍然成立；重算 reviewStatus 写回 summary.json
 * （以及 manifest.reviewStatus）。不改任何测量值。返回 { status, ok, problems, cases, written }。
 */
export function verifyReviews(rootDir) {
  const run = loadReviewRun(rootDir);
  const manifest = run.manifest;
  const store = readReviewStore(run.rootDir);
  const problems = [];
  const inspected = [];
  for (const c of manifest.cases) {
    const dir = caseDirName(c, run.summary);
    const evidence = verifyCaseArtifacts(run.rootDir, dir, c);
    inspected.push(...evidence.inspected);
    for (const p of evidence.problems) problems.push({ caseHash: c.caseHash, code: 'evidence', message: p });
  }
  const seen = new Set();
  const cases = [];
  for (const c of manifest.cases) {
    const rec = store.records[c.caseHash];
    seen.add(c.caseHash);
    if (!rec) {
      if (c.review) {
        problems.push({ caseHash: c.caseHash, code: 'forged-review', message: `case ${c.caseHash}: manifest.json carries a review by "${c.review.reviewer}" that was never signed through visual:review (no record in ${REVIEW_STORE_FILE})` });
      }
    } else {
      for (const key of ['head', 'workspaceFingerprint', 'inputFingerprint', 'protocolVersion', 'policyVersion']) {
        if ((rec.binding[key] ?? null) !== (manifest[key] ?? null)) {
          problems.push({
            caseHash: c.caseHash,
            code: 'stale-binding',
            message: `case ${c.caseHash}: review by "${rec.record.reviewer}" was signed against ${key} "${rec.binding[key] ?? '<none>'}" but this report now has "${manifest[key] ?? '<none>'}"`,
          });
        }
      }
      if (!c.review || !deepEqual(c.review, rec.record)) {
        problems.push({ caseHash: c.caseHash, code: 'projection', message: `case ${c.caseHash}: the review in manifest.json differs from the signed record in ${REVIEW_STORE_FILE}` });
      }
      const applied = applyReview(c, rec.record);
      if (c.finalVerdict !== applied.finalVerdict) {
        problems.push({ caseHash: c.caseHash, code: 'verdict', message: `case ${c.caseHash}: finalVerdict in manifest.json is ${c.finalVerdict} but the signed review derives ${applied.finalVerdict}` });
      }
      const storedD12 = c.assertions.find((a) => a.id === VISUAL_REVIEW_ID);
      const appliedD12 = applied.assertions.find((a) => a.id === VISUAL_REVIEW_ID);
      if (!storedD12 || !deepEqual({ ...storedD12, frameIds: [...storedD12.frameIds] }, appliedD12)) {
        problems.push({ caseHash: c.caseHash, code: 'verdict', message: `case ${c.caseHash}: the ${VISUAL_REVIEW_ID} entry in manifest.json was not derived from the signed review` });
      }
      const validation = validateReview(c, rec.record, { inputFingerprint: manifest.inputFingerprint });
      for (const p of validation.problems) problems.push({ caseHash: c.caseHash, code: p.code, message: `case ${c.caseHash}: ${p.message}` });
    }
    cases.push({
      caseHash: c.caseHash,
      caseId: c.caseDef?.id,
      finalVerdict: c.finalVerdict,
      autoVerdict: c.autoVerdict,
      classification: classifyCase(c),
      signed: rec ? rec.record.verdict : null,
      reviewer: rec ? rec.record.reviewer : null,
      pending: !rec,
      /** 自动结论不是 PASS（或没有帧）的 case 签不了 PASS：列出来，别让人以为审阅能把它救成通过 */
      reviewable: c.autoVerdict === 'PASS' && c.frames.length > 0,
    });
  }
  for (const hash of Object.keys(store.records)) {
    if (!seen.has(hash)) problems.push({ caseHash: hash, code: 'orphan', message: `${REVIEW_STORE_FILE} has a record for case ${hash}, which is not part of this report` });
  }
  const status = computeReviewStatus(manifest.cases);
  const written = [];
  if (manifest.reviewStatus !== status) {
    manifest.reviewStatus = status;
    writeJsonAtomic(run.paths.manifest, manifest);
    written.push(run.paths.manifest);
  }
  if (run.summary) {
    const before = canonical(run.summary);
    syncSummary(run.summary, manifest);
    if (canonical(run.summary) !== before) {
      writeJsonAtomic(run.paths.summary, run.summary);
      written.push(run.paths.summary);
    }
  }
  return {
    status,
    ok: problems.length === 0,
    problems,
    cases,
    inspected,
    written,
    signed: cases.filter((c) => c.signed !== null).length,
    pending: cases.filter((c) => c.pending).length,
    notReviewable: cases.filter((c) => !c.reviewable).length,
  };
}
