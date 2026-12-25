/**
 * 按输入内容复用端到端的通过结果（2026-12-18 快速收口 V3「增量测试 / 证据复用」）：`npm run verify -- --reuse`。
 *
 * 以前只有两种复用：内容和规则一字不变时整轮复用（evidence.mjs 的 readValidEvidence），和 --retry-failed（要求 HEAD 和工作区
 * 指纹都没动）。也就是说改了一个 spec、一处文档或者测试工具，之前通过的几十个端到端文件就得全部重跑，一轮两三个小时。
 *
 * 这里的做法：给每个端到端文件 / 动态视觉分片算一份「输入摘要」（inputDigests）——
 *   - shared：端到端结果依赖的全部输入（SHARED_INPUTS 下的内容，不含各个 spec 自己）的摘要；
 *   - files[spec]：每个端到端 spec 自己的内容 id；
 *   - shards[文件#分片]：这个分片选中的 case、selection key、spec 自己的内容 id、它声明的依赖这一趟的指纹。
 * 之前某一轮里输入摘要相同、环境是同一类、而且确实通过了（用例全部 expected / notApplicable / deferred，没有意外跳过）的文件 / 分片，
 * 这一轮不再跑，结果从那一轮的合成报告里带过来（标着 reused，采集和审阅状态一起带）。别的阶段（单测、构建、工具自检、文档）
 * 每一轮都便宜，照常每轮都跑。
 *
 * 输入摘要策略 e2e-inputs-v2（2026-12-19 收口 T01 / T02）。v1（2026-12-18）有四处错，这里全改了，旧报告的摘要不再直接拿来对：
 *   1. `shared/` 不在输入里（前后端共用的线上类型和纯校验，游戏和服务端都 import 它）；
 *   2. HEAD 里的文件不过滤、工作区里的改动才过滤：单测、服务端测试只要一提交，全部端到端结果就作废；不提交反而没事；
 *   3. 工作区里删掉的文件还按 HEAD 的内容算：删一个游戏源码，摘要不变；
 *   4. 动态视觉分片只比 case 和 selection key：spec 自己改了，它的分片照旧复用；采集也只看报告里的状态，目录没了、清单坏了、
 *      case 缺了都不知道；整份文件的 spec（wholeFile）没有采集也复用。
 * 现在 HEAD 的文件和工作区的改动走同一条过滤规则，新增 / 修改 / 删除 / 改名都算数；动态视觉的采集在复用以前用现有的校验器
 * （evidence.mjs 的 dynamicReviewState）真读一遍目录核对。
 *
 * v1 的报告只有能证明「这一轮跑的就是那个提交」时才迁移：拿报告里记的 HEAD 和快照提交，把 v1 的算法原样重放一遍，结果和报告里
 * 记的摘要一字不差，才按那个提交重算 v2 的摘要（migrateLegacyInputs）；证明不了的不复用，在 summary.unmigratable 里点名。
 *
 * 动态视觉优先复用完整采集。有分片还没跑完时，也可以复用报告登记且已落盘的采集，只要整份采集恰好对应一组通过的分片，
 * 并且用例、输入指纹、产物和签收都能核对。新报告引用原目录，分片还在测试服上的需先拉回。
 *
 * 输入摘要按工作区当前的内容算：HEAD 里的 blob id 加上工作区里的改动（clean 以后的内容），和测试服拿到的快照是同一份内容。
 * 不复用：stale 的那一轮、几台机器环境不是一类的那一轮、诊断运行（--include-quarantined）、采集不是有效证据的分片、没有逐条结果的文件。
 * 摘要写进每一份合成报告（report.inputs），所以这一轮的结果下一轮也能被复用。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ownerStatus } from '../agent/state.mjs';
import { retryWorkPlan, reusedParts } from './aggregate.mjs';
import { dynamicReviewState, environmentClass, environmentDifferences, verifyDynamicCaptureFingerprint } from './evidence.mjs';
import { changesFromZ, git, worktreeChanges } from './git.mjs';
import { sameFile } from './regression-evidence.mjs';
import { expectedPhaseShards, phaseWorkUnits, publicShardDescriptor } from './shards.mjs';
import { specKeyOf } from './units.mjs';

export const INPUTS_POLICY_VERSION = 'e2e-inputs-v2';
/** 上一版输入摘要策略（2026-12-18）：有缺陷，旧报告只有能严格证明输入等价时才迁移（migrateLegacyInputs） */
export const LEGACY_INPUTS_POLICY = 'e2e-inputs-v1';
/** 端到端结果依赖的全部输入（仓库相对路径）：这里面的内容变了，所有端到端文件的通过结果都不能复用 */
export const SHARED_INPUTS = ['game-client', 'game-server', 'shared', 'tools/playwright', 'tools/testing/commands.mjs', 'tools/testing/shards.mjs', 'package.json', 'package-lock.json'];
/** 其中按文件单独算的输入：端到端 spec 自己（改一个 spec 只让它自己的用例失效，别的文件照常复用） */
const OWN_INPUT = /^game-client\/tests\/e2e\/.+\.spec\.ts$/;
/**
 * 在上面的目录里、但和端到端结果无关的：单测、手动测试、归档的旧端到端、服务端的测试。只改它们不让端到端的通过结果失效。
 * HEAD 的文件和工作区里的改动是同一条规则（isInput），提交和不提交结论一样。
 */
const NOT_AN_INPUT = /^(?:game-client\/tests\/(?:unit|manual|e2e-archive)|game-server\/tests)\//;
// v1 的那两份常量（只给 migrateLegacyInputs 重放旧 v1 哈希算法用，别处不要用）；按当前目录布局取 v1 覆盖范围（不含 shared/，且不排服务端测试），才能与报告记录的 v1 摘要核对
const LEGACY_SHARED_INPUTS = ['game-client', 'game-server', 'tools/playwright', 'tools/testing/commands.mjs', 'tools/testing/shards.mjs', 'package.json', 'package-lock.json'];
const LEGACY_NOT_AN_INPUT = /^game-client\/tests\/(?:unit|manual|e2e-archive)\//;
/** 往前找多少份报告、多久以内的（内容相同的通过结果不会因为放久了而失效；这个上限只是为了少读文件） */
export const MAX_SOURCES = 12;
export const MAX_AGE_DAYS = 30;
const SETTLED = new Set(['passed', 'expected', 'notApplicable', 'deferred']);
const BROKEN_CAPTURE = new Set(['failed', 'unreadable']);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
/** 复用时的分片键：阶段::文件#分片号（和 runner 进度行的单元键不是同一个；分片是哪个单元由它的输入摘要决定） */
const shardKey = (phaseId, file, shardIndex) => phaseId + '::' + file + '#' + shardIndex;
const canonical = (value) => JSON.stringify(value, (_key, item) => (item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item));
const under = (path, prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');

const fileOf = (test, files) => files.find((file) => sameFile(test.file ?? String(test.id ?? '').split(' > ')[0], file));
const samePath = (left, right) => {
  const normalize = (value) => resolve(value).replaceAll('\\', '/');
  const a = normalize(left);
  const b = normalize(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
};

/** Only reuse captures in a known report directory, with the spec's actual path. */
export function partialCaptureDir(source, spec) {
  if (!source || !spec?.file || !spec.dir || spec.specKey !== specKeyOf(spec.file)) return false;
  const rel = relative(resolve(source), resolve(spec.dir)).replaceAll('\\', '/');
  const key = spec.specKey;
  const staging = rel.split('/');
  const validStaging = staging[0] === '.visual-pull' && /^[A-Za-z0-9._-]+$/.test(staging[1] ?? '') &&
    (staging.slice(2).join('/') === key || (/^[A-Za-z0-9_-]+$/.test(staging[2] ?? '') && staging.slice(3).join('/') === key));
  const shardIndex = spec.shardIndexes?.length === 1 ? spec.shardIndexes[0] : null;
  const shardDir = Number.isInteger(shardIndex) && shardIndex >= 0 &&
    rel === `shards/game-e2e/${key.replace(/[^A-Za-z0-9._-]+/g, '_')}/s${shardIndex}/dynamic-root/${key}`;
  if (rel !== `dynamic/${key}` && !validStaging && !shardDir) return false;
  try {
    return !lstatSync(source).isSymbolicLink() && samePath(realpathSync(spec.dir), join(realpathSync(source), rel));
  } catch {
    return false;
  }
}

function partialShardCaptures(earlier, file, source, runner, reusable, root, cache) {
  if (!source || !runner?.inputFingerprint) return [];
  const groups = [];
  const used = new Set();
  for (const spec of earlier.dynamicVisual?.specs ?? []) {
    if (spec.file !== file || BROKEN_CAPTURE.has(spec.reviewStatus) || !partialCaptureDir(source, spec)) continue;
    let proof = cache.get(spec.dir);
    if (!proof) cache.set(spec.dir, proof = dynamicReviewState(spec.dir));
    if (!proof.ok || BROKEN_CAPTURE.has(proof.reviewStatus) || !verifyDynamicCaptureFingerprint(root, runner, proof.inputFingerprint).ok) continue;
    const hashes = new Set(proof.caseHashes);
    if (Array.isArray(spec.caseHashes) &&
      (new Set(spec.caseHashes).size !== hashes.size || spec.caseHashes.some((hash) => !hashes.has(hash)))) continue;
    const matching = reusable.filter(({ unit }) => unit.caseHashes.every((hash) => hashes.has(hash)));
    if (!matching.length || matching.some(({ unit }) => used.has(unit.shardIndex))) continue;
    const wanted = new Set(matching.flatMap(({ unit }) => unit.caseHashes));
    if (wanted.size !== hashes.size || proof.caseHashes.length !== hashes.size) continue;
    for (const { unit } of matching) used.add(unit.shardIndex);
    groups.push({
      matching,
      capture: {
        specKey: spec.specKey, file, dir: spec.dir, artifactsRoot: dirname(spec.dir),
        machine: spec.machine, caseHashes: [...hashes], caseCount: hashes.size, reviewStatus: proof.reviewStatus,
        shardIndexes: matching.map(({ unit }) => unit.shardIndex), partialReuse: true,
      },
    });
  }
  return groups;
}

function shardInputDigest(unit, fileId, inputFingerprint) {
  return sha256(JSON.stringify([unit.selectionKey ?? null, unit.caseHashes, fileId ?? null, inputFingerprint ?? null]));
}

/**
 * 之前那一轮里这个 spec 文件的采集是什么状态。directory 是那一轮 report.json 所在的目录。
 *   settled：已经合并进那一轮自己的目录 <runDir>/dynamic/<specKey>（拉回以后、或者本来就只在本机采的才是这个样子）
 *   remote：  还没拉回——带着远端路径，或者拉回以前每台机器各一条，或者还在暂存目录里
 *   broken：  采集失败 / 读不出来
 *   missing： 报告里没有这个文件的采集
 */
export function captureState(earlier, file, directory = null) {
  const specs = (earlier?.dynamicVisual?.specs ?? []).filter((spec) => spec?.file === file);
  if (!specs.length) return 'missing';
  if (specs.some((spec) => spec.remoteDir) || specs.length !== 1) return 'remote';
  const spec = specs[0];
  if (BROKEN_CAPTURE.has(spec.reviewStatus)) return 'broken';
  if (typeof spec.dir !== 'string' || !spec.dir) return 'missing';
  if (directory && typeof spec.specKey === 'string' && !samePath(join(directory, 'dynamic', spec.specKey), spec.dir)) return 'remote';
  return 'settled';
}

/** 那一轮这个文件已经合并好的采集（captureState 是 settled 的那一条）；不是就返回 null */
export function settledCapture(earlier, file, directory = null) {
  if (captureState(earlier, file, directory) !== 'settled') return null;
  return (earlier.dynamicVisual?.specs ?? []).find((spec) => spec?.file === file);
}

/**
 * 那一轮这个动态视觉 spec 的采集现在是不是一份有效证据。报告里的状态只是当时的记录，这里真读目录、用现有的校验器全量核对
 * （evidence.mjs 的 dynamicReviewState：清单结构、每个 case 的 caseHash、产物哈希、签收记录和绑定），再对计划和这一趟的输入：
 *   - 目录不在、清单坏了、产物对不上 → invalid；
 *   - 按 case 选中的：采集的 case 并集要等于计划选中的 case（缺 case / 多 case 都不行），清单里的输入指纹要等于计划里这个 runner 的依赖指纹；
 *   - 整份文件的（wholeFile）：至少有一个 case。
 * 返回 { state: settled | remote | broken | missing | invalid, capture, problems }；同一份目录一轮里只核对一次（cache）。
 */
function captureCheck(earlier, file, plan, directory, cache, root = null) {
  const state = captureState(earlier, file, directory);
  const capture = state === 'settled' ? settledCapture(earlier, file, directory) : null;
  if (!capture) return { state, capture: null, problems: [] };
  const reject = (problem) => ({ state: 'invalid', capture: null, problems: [problem] });
  if (!existsSync(capture.dir)) return reject(`${specKeyOf(file)}: the capture directory ${capture.dir} is missing`);
  let verdict = cache.get(capture.dir);
  if (!verdict) {
    verdict = dynamicReviewState(capture.dir);
    cache.set(capture.dir, verdict);
  }
  if (!verdict.ok) return reject(`${specKeyOf(file)}: the capture is not valid evidence (${verdict.problems[0]})`);
  const runner = (plan?.dynamicVisual?.runners ?? []).find((entry) => entry.kind === 'e2e' && entry.file === file) ?? null;
  const captured = [...verdict.caseHashes].sort();
  if (runner && !runner.wholeFile) {
    const wanted = [...(runner.cases ?? [])].sort();
    if (canonical(captured) !== canonical(wanted)) {
      const missing = wanted.filter((hash) => !captured.includes(hash)).length;
      return reject(`${specKeyOf(file)}: the capture has ${captured.length} case(s), the plan selected ${wanted.length} (${missing} missing)`);
    }
    if (runner.inputFingerprint) {
      const fpCheck = verifyDynamicCaptureFingerprint(root, runner, verdict.inputFingerprint);
      if (!fpCheck.ok) {
        return reject(`${specKeyOf(file)}: ${fpCheck.reason === 'mismatch'
          ? `the capture was bound to input ${verdict.inputFingerprint.slice(0, 12)} but the declared dependencies are now ${runner.inputFingerprint.slice(0, 12)}${fpCheck.specDeclaredFp ? ` (spec-declared ${fpCheck.specDeclaredFp.slice(0, 12)})` : ''}`
          : fpCheck.message}`);
      }
    }
  } else if (!captured.length) return reject(`${specKeyOf(file)}: the capture contains no case`);
  return { state: 'settled', capture, problems: [] };
}

const inClosure = (path) => !NOT_AN_INPUT.test(path) && SHARED_INPUTS.some((prefix) => under(path, prefix));

/** 某个提交里端到端输入的全部文件：路径 → blob id，只留 isInput（inClosure）的。迁移旧报告时按快照提交读，别处按 HEAD 读 */
export function inputEntries(root, revision) {
  const entries = new Map();
  for (const record of git(root, ['ls-tree', '-r', '-z', revision, '--', ...SHARED_INPUTS]).split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const path = record.slice(tab + 1);
    if (inClosure(path)) entries.set(path, record.slice(0, tab).split(' ')[2]);
  }
  return entries;
}

/** 把工作区相对 revision 的改动并进去：和 HEAD 的文件走同一条过滤规则；新增 / 修改 / 删除 / 改名都算 */
function withWorktree(root, revision, entries) {
  for (const change of worktreeChanges(root, revision)) {
    // 改名：旧路径不再有（复制时旧路径还在，不算）
    if (/^R/.test(change.status)) entries.delete(change.oldPath);
    if (change.status === 'D') entries.delete(change.path);
    else if (inClosure(change.path)) entries.set(change.path, git(root, ['hash-object', '--path=' + change.path, '--', change.path]).trim());
  }
  return entries;
}

const dynamicRunner = (plan, file) => (plan?.dynamicVisual?.runners ?? []).find((runner) => runner.kind === 'e2e' && runner.file === file && !runner.wholeFile) ?? null;

/** 一份文件清单（路径 → blob id）的输入摘要；files 是各个端到端 spec 自己的内容 id，分片的摘要里也带上它 */
export function inputDigestsOf(entries, plan) {
  const files = {};
  const shared = [];
  for (const [path, id] of [...entries].sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    if (OWN_INPUT.test(path)) files[path] = id;
    else shared.push(path + '\0' + id);
  }
  const shards = {};
  for (const phase of plan?.tests ?? []) {
    for (const unit of expectedPhaseShards(phase, plan?.dynamicVisual)) {
      // 四样都对上才是同一个分片：选中的 case、selection key、spec 自己的内容、它声明的依赖这一趟的指纹
      shards[shardKey(phase.id, unit.file, unit.shardIndex)] = shardInputDigest(unit, files[unit.file], dynamicRunner(plan, unit.file)?.inputFingerprint);
    }
  }
  return { policyVersion: INPUTS_POLICY_VERSION, shared: sha256(shared.join('\n')), files, shards };
}

/**
 * 工作区当前的输入摘要。HEAD 里输入范围内的每个文件取 blob id（同一条过滤规则），工作区里新增 / 修改的按 clean 以后的内容重算
 * （git hash-object --path：按这个路径的属性做换行转换，和 git add / 快照提交是同一份内容），删除的去掉，改名的换成新路径。
 * revision 给了别的提交、worktree 为 false 时只按那个提交的文件算（迁移旧报告用）。
 */
export function inputDigests(root, plan, { revision = 'HEAD', worktree = true } = {}) {
  const entries = inputEntries(root, revision);
  if (worktree) withWorktree(root, revision, entries);
  return inputDigestsOf(entries, plan);
}

/**
 * 把 v1 的算法原样重放一遍：head 是那一轮报告里的 HEAD，tree 是那一轮各处真正跑的提交（干净时就是 HEAD，否则是快照提交）。
 * 只用来证明「tree 就是那一轮跑的内容」——结果和报告里记的 v1 摘要一字不差才算，不拿它的输出当任何一轮的摘要。
 * renames：工作区里已暂存（或已提交）的改名 v1 会去掉旧路径，没暂存的改名 v1 看不到（新文件是未跟踪的、旧文件按删除算），
 * 两种都试，对上任意一种即可。
 */
export function legacyInputDigests(root, plan, { head, tree, renames = true }) {
  const closure = (path) => !LEGACY_NOT_AN_INPUT.test(path) && LEGACY_SHARED_INPUTS.some((prefix) => under(path, prefix));
  const entries = new Map();
  for (const record of git(root, ['ls-tree', '-r', '-z', head, '--', ...LEGACY_SHARED_INPUTS]).split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    entries.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2]);
  }
  // v1 对工作区文件做 hash-object --path，等于 git add 以后的内容：就是 tree 里这个路径的 blob
  const blobs = new Map();
  for (const record of git(root, ['ls-tree', '-r', '-z', tree]).split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    blobs.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2]);
  }
  const changes = changesFromZ(git(root, ['diff', '--no-ext-diff', ...(renames ? ['--find-renames'] : ['--no-renames']), '--name-status', '-z', head, tree, '--']));
  for (const change of changes) {
    if (change.oldPath && closure(change.oldPath)) entries.delete(change.oldPath);
    // v1 的毛病原样留着：删除的文件还按 HEAD 的内容算
    if (change.status === 'D' || !closure(change.path)) continue;
    entries.set(change.path, blobs.get(change.path));
  }
  const files = {};
  const shared = [];
  for (const [path, id] of [...entries].sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    if (OWN_INPUT.test(path)) files[path] = id;
    else shared.push(path + '\0' + id);
  }
  const shards = {};
  for (const phase of plan?.tests ?? []) {
    for (const unit of expectedPhaseShards(phase, plan?.dynamicVisual)) {
      shards[shardKey(phase.id, unit.file, unit.shardIndex)] = sha256(JSON.stringify([unit.selectionKey ?? null, unit.caseHashes]));
    }
  }
  return { policyVersion: LEGACY_INPUTS_POLICY, shared: sha256(shared.join('\n')), files, shards };
}

const commitExists = (root, sha) => {
  try {
    git(root, ['cat-file', '-e', sha + '^{commit}']);
    return true;
  } catch {
    return false;
  }
};

/**
 * v1 报告的输入摘要能不能迁到 v2。能迁移的条件（缺一不可）：报告记着那一轮各处跑的提交——干净时是 HEAD、否则是快照提交
 * （distributed.remoteHead，它的父提交必须是报告里的 HEAD）；那个提交本机还在；按它重放 v1 的算法，结果和报告里记的摘要一字不差
 * （证明这份提交就是那一轮算摘要的内容）。都成立才按这份提交重算 v2 的摘要；旧报告本身不改。
 * 返回 { inputs, tree } 或 { inputs: null, reason }。
 */
export function migrateLegacyInputs(root, report) {
  const recorded = report?.inputs;
  const plan = report?.plan;
  if (!plan?.headSha || !/^[0-9a-f]{40}$/.test(plan.headSha)) return { inputs: null, reason: '报告里没有记这一轮的 HEAD' };
  const distributed = report.distributed ?? {};
  const snapshot = distributed.snapshot === true;
  const tree = snapshot ? distributed.remoteHead : plan.headSha;
  if (!/^[0-9a-f]{40}$/.test(tree ?? '')) return { inputs: null, reason: '报告里没有记这一轮各处跑的提交' };
  if (!commitExists(root, tree)) return { inputs: null, reason: `这一轮各处跑的提交 ${tree.slice(0, 8)} 本机已经没有了（被 Git 回收），重算不了` };
  if (snapshot) {
    let parent = null;
    try {
      parent = git(root, ['rev-parse', tree + '^']).trim();
    } catch {
      parent = null;
    }
    if (parent !== plan.headSha) return { inputs: null, reason: `快照提交 ${tree.slice(0, 8)} 的父提交不是报告里的 HEAD，对不上这一轮跑的内容` };
  }
  const want = canonical(recorded);
  if (![true, false].some((renames) => canonical(legacyInputDigests(root, plan, { head: plan.headSha, tree, renames })) === want)) {
    return { inputs: null, reason: '按旧算法重放的摘要和报告里记的对不上，证明不了那个提交就是这一轮跑的内容' };
  }
  return { inputs: inputDigestsOf(inputEntries(root, tree), plan), tree };
}

/** 之前的合成报告里能当复用来源的那些（新的在前）：带输入摘要、策略版本相同（v1 的要迁移得动）、不是 stale、不是诊断运行、环境是同一类。
 *  onReject 收到迁移不了的 v1 报告（{ runId, message }）。给了 root 才会去迁移。 */
export function findReuseSources(plan, context, directory, { exclude = null, limit = MAX_SOURCES, maxAgeDays = MAX_AGE_DAYS, now = Date.now(), root = null, onReject = null } = {}) {
  let names = [];
  try {
    names = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== 'evidence' && entry.name !== exclude)
      .map((entry) => ({ name: entry.name, mtimeMs: statSync(join(directory, entry.name)).mtimeMs }))
      .filter((entry) => now - entry.mtimeMs <= maxAgeDays * 86_400_000)
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
  } catch {
    return [];
  }
  const sources = [];
  for (const { name } of names) {
    if (sources.length >= limit) break;
    let report;
    const reportDir = join(directory, name);
    const finalPath = join(reportDir, 'report.json');
    const checkpoint = !existsSync(finalPath);
    const path = checkpoint ? join(reportDir, 'checkpoint.json') : finalPath;
    try {
      report = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      continue;
    }
    if (checkpoint && (report?.checkpoint !== true || report.runId !== name || report.status !== 'blocked' ||
      !report.owner || ownerStatus(report.owner, { fresh: true }) !== 'dead' || existsSync(finalPath))) continue;
    let view = report;
    let migrated = null;
    if (report?.inputs?.policyVersion === LEGACY_INPUTS_POLICY && root) {
      const migration = migrateLegacyInputs(root, report);
      if (!migration.inputs) {
        onReject?.({ runId: report.runId ?? name, message: `那一轮是旧版输入摘要（${LEGACY_INPUTS_POLICY}），迁移不了：${migration.reason}` });
        continue;
      }
      view = { ...report, inputs: migration.inputs };
      migrated = { from: LEGACY_INPUTS_POLICY, tree: migration.tree };
    }
    if (reuseMismatch(plan, context, view)) continue;
    sources.push({ report: view, path, ...(migrated ? { migrated } : {}) });
  }
  return sources;
}

/** 这一轮能不能从 earlier 那一轮复用。能就返回 null；不能返回 { key, message } */
export function reuseMismatch(plan, context, earlier, { diagnostic = false } = {}) {
  const now = environmentClass(context);
  const was = environmentClass(earlier?.context);
  const variables = earlier?.context && context ? environmentDifferences([earlier.context, context]) : [];
  const checks = [
    ['inputs', earlier?.inputs?.policyVersion === INPUTS_POLICY_VERSION, `那一轮的报告没有现行策略（${INPUTS_POLICY_VERSION}）的输入摘要，没法按内容对`],
    ['status', earlier?.status !== 'stale', '那一轮是 stale（运行期间工作区变了，结果已经作废）'],
    ['policyVersion', !!earlier?.plan && earlier.plan.policyVersion === plan.policyVersion, '证据规则的版本不一样'],
    ['environment', !!now && !!was && JSON.stringify(now) === JSON.stringify(was) && !variables.length, '环境不是同一类（浏览器渠道、Playwright、Node 大版本、锁文件或环境变量不一样）'],
    ['environmentMismatches', !earlier?.environmentMismatches?.length, '那一轮几台机器的环境就不是一类，它的结果不能当证据'],
    ['diagnostic', diagnostic === !!earlier?.diagnostic, '诊断运行（--include-quarantined）和正式运行跑的用例范围不同，互相不复用'],
  ];
  const failed = checks.find(([, ok]) => !ok);
  return failed ? { key: failed[0], message: failed[2] } : null;
}

/**
 * 这一轮的计划里，哪些端到端文件 / 分片可以从 earlier 那一轮直接拿来：输入摘要相同，而且那一轮确实通过了。
 * 返回 Map<阶段 id, { files, shards, machines, where, captures, shardCaptures, needsPull, unsettled, invalid }>；没有可复用的阶段不出现。
 * captures：复用的分片 / 整份的动态视觉 spec 所属文件 → 那一轮合并好的采集（现在核对过是有效证据）；
 * needsPull：分片本身能复用、但采集还没拉回的文件；unsettled：整份的动态视觉 spec 普通结果能复用、但那一轮自己的采集没带过来
 * （目录指着更早的一轮，或者还在测试服上）的文件——由 planReuse 去别的来源找一份有效的采集，找不到这一轮照常跑；
 * invalid：采集不再是有效证据的文件（这一轮照常跑，原因在里面）。cache 是这一轮共用的目录核对结果。
 */
export function reusableUnits(plan, earlier, inputs, { directory = null, cache = new Map(), root = null } = {}) {
  const out = new Map();
  if (earlier?.inputs?.policyVersion !== INPUTS_POLICY_VERSION || earlier.inputs.shared !== inputs.shared) return out;
  const dynamicFiles = new Set((plan.dynamicVisual?.runners ?? []).filter((runner) => runner.kind === 'e2e').map((runner) => runner.file));
  for (const phase of plan.tests ?? []) {
    if (phase.kind !== 'e2e' || !Array.isArray(phase.files) || !phase.files.length) continue;
    const before = (earlier.phases ?? []).find((entry) => entry.id === phase.id);
    if (!before) continue;
    const tests = before.tests ?? [];
    const ordinary = phaseWorkUnits(phase, plan.dynamicVisual).ordinaryFiles;
    const results = new Map(ordinary.map((file) => [file, []]));
    for (const test of tests) {
      if (test.shardIndex !== undefined) continue;
      const file = fileOf(test, ordinary);
      if (file) results.get(file).push(test);
    }
    const machines = new Set();
    const where = { files: {}, shards: {} };
    const captures = new Map();
    const invalid = [];
    const check = (file) => captureCheck(earlier, file, plan, directory, cache, root);
    const files = [];
    const unsettled = [];
    for (const file of ordinary) {
      if (earlier.inputs.files?.[file] === undefined || earlier.inputs.files[file] !== inputs.files[file]) continue;
      if (!results.get(file).length || !results.get(file).every((test) => SETTLED.has(test.status))) continue;
      // 整份选中的动态视觉 spec（runner wholeFile，如 home.dynamic-visual-base）走普通文件这条路，它的采集必须是有效证据才复用，
      // 复用时一起带过来（2026-12-19 第 8 轮：base 的 6 个 case 没被带进复用报告）。那一轮自己的采集没带过来的（目录指着更早的一轮、
      // 报告里干脆没有这一条，或者还在测试服上）先算「结果能复用」，由 planReuse 去别的来源找一份核对过的采集——通过的用例结果和
      // 有效的采集都是同一份输入的证据，不必出自同一轮；都没有就照常跑。那一轮自己的采集坏了的不算
      const verdict = dynamicFiles.has(file) ? check(file) : { state: 'settled', capture: null };
      if (verdict.state !== 'settled' && verdict.state !== 'remote' && verdict.state !== 'missing') {
        invalid.push({ file, reason: verdict.problems[0] ?? `采集的状态是 ${verdict.state}` });
        continue;
      }
      files.push(file);
      where.files[file] = results.get(file)[0].machine ?? 'local';
      for (const test of results.get(file)) machines.add(test.machine ?? 'local');
      if (verdict.capture) captures.set(file, verdict.capture);
      if (verdict.state !== 'settled') unsettled.push(file);
    }
    const shards = [];
    const shardCaptures = [];
    const needsPull = [];
    const groups = new Map();
    for (const unit of expectedPhaseShards(phase, plan.dynamicVisual)) {
      if (!groups.has(unit.file)) groups.set(unit.file, []);
      groups.get(unit.file).push(unit);
    }
    for (const [file, units] of groups) {
      const reusable = [];
      for (const unit of units) {
        const key = shardKey(phase.id, unit.file, unit.shardIndex);
        const entries = (before.shards ?? []).filter((entry) => entry.file === unit.file && entry.shardIndex === unit.shardIndex);
        // 恰好一片、通过了、它的用例都有结论且都通过
        const shardTests = tests.filter((test) => test.shardIndex === unit.shardIndex && (test.shardFile === unit.file || fileOf(test, [unit.file]) === unit.file));
        const recorded = earlier.inputs.shards?.[key];
        // 只要自己的 case 与依赖没变，另一个 spec 的选择变化可以通过旧摘要重放验证。
        const selectionMatches = recorded === inputs.shards[key] ||
          (entries[0]?.selectionKey !== unit.selectionKey &&
            canonical(entries[0]?.caseHashes) === canonical(unit.caseHashes) &&
            recorded === shardInputDigest({ ...unit, selectionKey: entries[0]?.selectionKey }, inputs.files[unit.file], dynamicRunner(plan, unit.file)?.inputFingerprint));
        // 摘要里是 spec 自己的内容、选中的 case、selection key 和依赖指纹；spec 自己的内容 id 另外再对一次，两边缺一个都不复用
        if (earlier.inputs.files?.[unit.file] === undefined || earlier.inputs.files[unit.file] !== inputs.files[unit.file]
          || recorded === undefined || !selectionMatches
          || entries.length !== 1 || entries[0].status !== 'passed' || (entries[0].code !== undefined && entries[0].code !== 0)
          || !shardTests.length || !shardTests.every((test) => SETTLED.has(test.status))) {
          continue;
        }
        reusable.push({ unit, entry: entries[0], shardTests });
      }
      if (!reusable.length) continue;
      const verdict = reusable.length === units.length ? check(file) : { state: captureState(earlier, file, directory), capture: null, problems: [] };
      let proven = reusable;
      if (verdict.capture) {
        captures.set(file, verdict.capture);
      } else {
        const runner = plan.dynamicVisual?.runners?.find((entry) => entry.file === file && entry.kind === 'e2e');
        const groups = partialShardCaptures(earlier, file, directory, runner, reusable, root, cache);
        shardCaptures.push(...groups);
        proven = groups.flatMap(({ matching }) => matching);
      }
      if (proven.length < reusable.length) {
        if (verdict.state === 'remote') needsPull.push(file);
        else if (verdict.problems.length || verdict.state !== 'settled') {
          invalid.push({ file, reason: verdict.problems[0] ?? `采集的状态是 ${verdict.state}` });
        }
      }
      for (const { unit, entry, shardTests } of proven) {
        machines.add(entry.machine ?? 'local');
        for (const test of shardTests) machines.add(test.machine ?? 'local');
        shards.push(publicShardDescriptor(unit));
        where.shards[shardKey(phase.id, unit.file, unit.shardIndex)] = entry.machine ?? 'local';
      }
    }
    if (files.length || shards.length || needsPull.length || invalid.length) {
      out.set(phase.id, { files, shards, machines: [...machines], where, captures, shardCaptures, needsPull, unsettled, invalid });
    }
  }
  return out;
}

/**
 * --reuse 的全部决定：算输入摘要、找来源、定下哪些文件 / 分片不跑，给出只含要跑的那部分的工作计划，和复用部分的 parts。
 * 没有任何可复用的返回 null（调用方照常完整跑）。
 */
export function planReuse({ root, plan, context, directory, exclude = null, limit = MAX_SOURCES, now = Date.now() }) {
  const inputs = inputDigests(root, plan);
  const taken = new Set();
  const sources = [];
  const entries = [];
  const parts = [];
  const needsPull = new Map();   // 采集还没拉回的文件 → 它所在的阶段
  const unmigratable = [];       // 旧版摘要、证明不了输入等价的报告：不复用，点名（要补测得另行授权）
  const invalidCaptures = new Map();   // 采集不再是有效证据的文件 → 原因
  const cache = new Map();       // 这一轮里同一份采集目录只核对一次
  // 先把各来源可复用的内容和它们能带过来的采集收齐（新的来源优先）：某个文件从新来源复用了普通结果、
  // 但那一轮的采集还没带过来时，还要能从更早的来源找到它的采集（第 8 轮报告里的整份选中 spec 就是这样）
  const sourcesWithUnits = [];
  const captureByFile = new Map();
  for (const source of findReuseSources(plan, context, directory, { exclude, limit, now, root, onReject: (entry) => unmigratable.push(entry) })) {
    const { report, path, migrated } = source;
    const units = reusableUnits(plan, report, inputs, { directory: dirname(path), cache, root });
    for (const unit of units.values()) {
      for (const [file, capture] of unit.captures) {
        if (capture && !captureByFile.has(file)) captureByFile.set(file, { capture, sourceRunId: report.runId });
      }
      for (const { file, reason } of unit.invalid) if (!invalidCaptures.has(file)) invalidCaptures.set(file, reason);
    }
    sourcesWithUnits.push({ report, units, migrated });
  }
  for (const { report, units, migrated } of sourcesWithUnits) {
    // 一个单元只从一个来源拿；拿到的按「上一轮它在哪台机器上跑的」分好，每一份 part 只含那一台机器自己的结果
    const picked = [];
    const partials = [];
    for (const [id, unit] of units) {
      const bucket = (machine) => {
        let entry = picked.find((candidate) => candidate.machine === machine && candidate.id === id);
        if (!entry) {
          entry = { machine, id, files: [], shards: [] };
          picked.push(entry);
        }
        return entry;
      };
      for (const file of unit.files) {
        if (taken.has('file:' + file)) continue;
        // 整份的动态视觉 spec：那一轮自己的采集没带过来，别的来源也没有一份核对过的 → 不能复用，这一轮照常跑这个 spec
        if (unit.unsettled?.includes(file) && !captureByFile.has(file)) {
          if (!invalidCaptures.has(file)) invalidCaptures.set(file, 'no source has a merged capture that is still valid evidence for it (never captured, still on the test server, or the run holding it is not a source)');
          continue;
        }
        taken.add('file:' + file);
        bucket(unit.where.files[file] ?? unit.machines[0] ?? 'local').files.push(file);
      }
      const partialKeys = new Set();
      for (const { matching, capture } of unit.shardCaptures) {
        const keys = matching.map(({ unit }) => 'shard:' + shardKey(id, unit.file, unit.shardIndex));
        for (const key of keys) partialKeys.add(key);
        if (captureByFile.has(capture.file) || keys.some((key) => taken.has(key))) continue;
        const machine = matching[0].entry.machine ?? 'local';
        partials.push({ machine, capture });
        for (let i = 0; i < matching.length; i++) {
          const { unit, entry } = matching[i];
          taken.add(keys[i]);
          bucket(entry.machine ?? 'local').shards.push(publicShardDescriptor(unit));
        }
      }
      for (const shard of unit.shards) {
        const key = 'shard:' + shardKey(id, shard.file, shard.shardIndex);
        if (taken.has(key) || partialKeys.has(key)) continue;
        taken.add(key);
        bucket(unit.where.shards[shardKey(id, shard.file, shard.shardIndex)] ?? unit.machines[0] ?? 'local').shards.push(shard);
      }
    }
    // 分片能复用、采集还没拉回的文件记下来：到最后都没有别的来源给它的，这一轮照常跑（summary.needsPull 里点名）
    for (const [id, unit] of units) for (const file of unit.needsPull) needsPull.set(file, id);
    if (!picked.length) continue;
    const mineEntries = picked.map(({ machine, id, files, shards }) => ({ id, ...(files.length ? { files } : {}), ...(shards.length ? { shards } : {}), machines: [machine] }));
    const mineParts = reusedParts(report, mineEntries);
    for (const part of mineParts) {
      for (const phase of part.report.phases) {
        if (!phase.shards) continue;
        const planned = picked.find((entry) => entry.id === phase.id && entry.machine === part.machine);
        phase.shards = phase.shards.map((shard) => {
          const descriptor = planned?.shards.find((entry) => entry.file === shard.file && entry.shardIndex === shard.shardIndex);
          return { ...shard, ...descriptor };
        });
      }
    }
    // 复用的文件 / 分片连采集和审阅状态一起带过来：只差视觉签收的那一轮，复用以后这道门禁还在。
    // 合并好的采集是每个文件一份：挂在第一个接了这个文件的机器那一份上，只挂一次（普通文件和分片都一样）
    const partOf = new Map(mineParts.map((part) => [part.machine, part]));
    for (const { machine, capture } of partials) {
      const part = partOf.get(machine);
      if (!part) continue;
      part.report.dynamicVisual ??= {};
      part.report.dynamicVisual.specs ??= [];
      part.report.dynamicVisual.specs.push({ ...capture, merged: true, reused: report.runId });
    }
    const attached = new Set();
    for (const { machine, files, shards } of picked) {
      const part = partOf.get(machine);
      if (!part) continue;
      for (const file of [...files, ...shards.map((shard) => shard.file)]) {
        if (attached.has(file)) continue;
        const entry = captureByFile.get(file);
        if (!entry) continue;
        attached.add(file);
        part.report.dynamicVisual ??= {};
        part.report.dynamicVisual.specs ??= [];
        part.report.dynamicVisual.specs.push({ ...entry.capture, merged: true, reused: entry.sourceRunId });
      }
    }
    parts.push(...mineParts);
    entries.push(...mineEntries);
    sources.push({
      runId: report.runId, status: report.status, finishedAt: report.finishedAt ?? null,
      files: mineEntries.reduce((sum, entry) => sum + (entry.files?.length ?? 0), 0), shards: mineEntries.reduce((sum, entry) => sum + (entry.shards?.length ?? 0), 0),
      // 这一份的输入摘要是从 v1 迁移来的：记着按哪个提交重算的
      ...(migrated ? { inputsMigrated: { from: migrated.from, tree: migrated.tree } } : {}),
    });
  }
  if (!entries.length) {
    if (!unmigratable.length && !invalidCaptures.size) return null;
  }
  // 要跑的 = 计划减去已经有人复用的：普通文件按文件，按分片跑的文件按片（一片没复用这个文件就得出现在清单里）
  const again = [];
  for (const phase of plan.tests) {
    if (!entries.some((entry) => entry.id === phase.id)) { again.push({ id: phase.id, files: phase.files }); continue; }
    const files = [];
    const shards = [];
    for (const file of phase.files) {
      if (taken.has('file:' + file)) continue;
      for (const unit of expectedPhaseShards({ ...phase, files: [file] }, plan.dynamicVisual)) {
        if (!taken.has('shard:' + shardKey(phase.id, unit.file, unit.shardIndex))) shards.push(publicShardDescriptor(unit));
      }
      if (!expectedPhaseShards({ ...phase, files: [file] }, plan.dynamicVisual).length) files.push(file);
    }
    if (!files.length && !shards.length) continue;
    again.push({ id: phase.id, ...(files.length ? { files } : {}), ...(shards.length ? { shards } : {}) });
  }
  // 记下的那些里，最后还是有分片没人给的那几个文件
  const unpulled = [...needsPull].filter(([file, phaseId]) => {
    const phase = plan.tests.find((entry) => entry.id === phaseId);
    return expectedPhaseShards({ ...phase, files: [file] }, plan.dynamicVisual)
      .some((unit) => !taken.has('shard:' + shardKey(phaseId, unit.file, unit.shardIndex)));
  }).map(([file]) => file).sort();
  // 除了整个被复用掉的端到端阶段，别的阶段（含 game-build）都在 again 里，照常每轮都跑；被依赖的阶段由分配器带给跑端到端的那台
  return {
    inputs, entries, parts,
    sources,
    work: retryWorkPlan(plan, { again }, []),
    summary: {
      policy: INPUTS_POLICY_VERSION,
      files: entries.reduce((sum, entry) => sum + (entry.files?.length ?? 0), 0),
      shards: entries.reduce((sum, entry) => sum + (entry.shards?.length ?? 0), 0),
      sources,
      // 分片本身能复用、但来源那一轮的采集还没拉回的文件（这一轮照常跑）
      ...(unpulled.length ? { needsPull: unpulled } : {}),
      // 采集目录没了 / 清单坏了 / case 缺了 / 输入对不上的文件（这一轮照常跑）
      ...(invalidCaptures.size ? { invalidCaptures: [...invalidCaptures].map(([file, reason]) => ({ file, reason })) } : {}),
      // 旧版摘要、证明不了输入等价的报告：没有从它们复用任何东西
      ...(unmigratable.length ? { unmigratable } : {}),
    },
  };
}
