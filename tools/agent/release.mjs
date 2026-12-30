/**
 * 灰度和正式发布（46 号 §6、§17.2、§17.1）。目标分支是固定的远端引用：preview 和 main 都不在本机检出，也不由这里创建。
 * 命名任务在独立候选工作区合并源提交。
 * main 候选跑专项验证并通过回归门禁。两种目标都核对目标提交，以普通快进推送候选。
 */
import { defaultWorktreeRoot, exists, git } from './state.mjs';
import { lifecycleAllows } from './task-policy.mjs';
import { checkedWorktree, listTasks, readTask } from './tasks.mjs';
import {
  assertSourceCommit, blocked, buildCandidate, candidateRef, checkoutState, fetchedRef, fetchOrigin, integratedSha, isAncestor,
  mergeTree, pushFastForward, regressionId, remoteTip, repoOf, requireMainPermission, rev, stale, updateTask, withCandidateWorktree,
} from './integration.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planTestHubReleaseCandidate, verifyCandidateOnTestHub } from './testhub-verify.mjs';

const short = sha => String(sha ?? '').slice(0, 12);
const MAX_MOVES = 3;
const TARGETS = ['preview', 'main'];
const remoteOf = target => `refs/remotes/origin/${target}`;
const PROMOTABLE = ['running', 'verifying', 'blocked', 'conflict', 'failed', 'ready', 'preview-integrated', 'preview-deployed', 'accepted', 'main-integrated'];
const COVERAGE = 'focused';
const ON_TARGET = ['integrated', 'deployed'];
const noPreview = () => blocked('origin/preview does not exist');

/** 保留历史授权已经绑定的源提交。 */
function acceptanceOf(task) {
  if (task.accepted?.sourceSha) return task.accepted;
  const grant = [...(task.events ?? [])].reverse().find(event => event.type === 'grant' && event.permission === 'main' && (event.record?.preview?.mergedSha || (event.skipPreview && event.record?.readyHead)));
  if (!grant) return null;
  if (grant.record?.preview?.mergedSha) return { sourceSha: grant.record.preview.sourceSha, mergedSha: grant.record.preview.mergedSha, at: grant.at };
  return { sourceSha: grant.record.readyHead, mergedSha: null, at: grant.at };
}

/** 这个任务现在在不在 preview 上（进去过，而且还没被撤回） */
const liveOnPreview = (repo, task, tip) => ON_TARGET.includes(task.preview?.status) && !!task.preview.mergedSha && isAncestor(repo, task.preview.mergedSha, tip);

async function integrationInputs(cwd, taskId, target, { push }) {
  const repo = repoOf(cwd);
  const task = await readTask(cwd, taskId, repo);
  if (!TARGETS.includes(target)) throw blocked(`Unknown integration target "${target}": a task goes into preview or is released to main`);
  const isMain = target === 'main';
  if (task.kind !== 'feat' && task.kind !== 'bug') throw blocked(`Legacy task ${taskId} must be registered as a named Feat or Bug before promotion`);
  if (!task.branch) throw blocked(`Task ${taskId} requires a registered named branch before promotion`);
  const acceptance = isMain ? acceptanceOf(task) : null;
  if (isMain && push) requireMainPermission(task, acceptance);
  const present = isMain && await exists(task.worktreePath);
  const branchRef = `refs/heads/${task.branch}^{commit}`;
  const head = isMain
    ? (present ? rev(task.worktreePath, 'HEAD') : task.main?.sourceSha)
    : rev(repo.root, branchRef);
  if (!isMain && !head) throw blocked(`Source branch ${task.branch} does not exist`);
  // 验收之后源提交又有了新提交：旧验收对新提交无效（T42）。先判这一条，报的是过期，旧记录原样留着
  if (acceptance?.sourceSha && head && head !== acceptance.sourceSha) {
    throw stale(`stale acceptance: the user accepted source ${short(acceptance.sourceSha)} of ${taskId} but its current source is ${short(head)}. Have the user grant --main again for the current source`);
  }
  // fetch 后固定本轮候选要合入的目标提交。
  fetchOrigin(repo.root);
  const targetSha = rev(repo.root, remoteOf(target));
  if (!targetSha) throw target === 'preview' ? noPreview() : blocked('origin/main not found after fetching origin');
  // 已推送且源提交未变时返回已有结果。
  const previous = task[target];
  if (ON_TARGET.includes(previous?.status) && previous.mergedSha && previous.sourceSha === head && isAncestor(repo.root, previous.mergedSha, targetSha)) {
    return { taskId, kind: task.kind, target, source: { head }, record: previous, done: true };
  }
  if (!isMain) return { cwd, repo, task, kind: task.kind, target, source: { head, branchRef }, targetSha, dependencies: [], record: previous };
  if (!present) throw blocked(`Restore the registered worktree of ${taskId} before promoting it`);
  if (!PROMOTABLE.includes(task.status)) throw blocked(`Cannot promote a ${task.status} task`);
  const source = assertSourceCommit(cwd, task);
  if (source.head !== head) throw stale(`Task ${taskId} changed while checking its source`);
  // 正式 main 候选统一认 TestHub 结果：源侧只核对干净提交与用户验收绑定，候选侧在 verifyOnCandidate 中跑 TestHub 门禁
  const proof = { plan: null, evidence: null, gate: { ok: true, source: 'testhub', mandatory: [] } };
  const tasks = await listTasks(cwd, repo);
  const dependencies = task.dependsOn.map(id => {
    const merged = integratedSha(tasks.find(entry => entry.taskId === id), target);
    return { taskId: id, mergedSha: merged, satisfied: !!merged && isAncestor(repo.root, merged, targetSha) };
  });
  const missing = dependencies.filter(item => !item.satisfied);
  if (missing.length) {
    throw blocked(`${taskId} cannot enter ${target} before ${missing.map(item => `${item.taskId}`).join(', ')}: integrate them into ${target} first. A dependency must be in the same target`);
  }
  return { cwd, repo, task, kind: task.kind, target, source, targetSha, dependencies, proof, gate: proof.gate, record: previous };
}

const conflictIn = (facts, list) => blocked(
  `Merging the source of ${facts.task.taskId} onto ${facts.target} (${short(facts.targetSha)}) conflicts in ${list.join(', ')}.`,
  { conflicts: list },
);
const nothingToApply = facts => blocked(`Merging source ${short(facts.source.head)} of ${facts.task.taskId} into ${facts.target} changes nothing. To restore a reverted task, continue on a new source commit`);

const mergeInputs = (facts, targetSha) => ({
  ours: targetSha, theirs: facts.source.head, parents: [targetSha, facts.source.head], source: facts.source.head,
});

function buildFor(root, facts, targetSha) {
  const { task, target, source } = facts;
  const paragraphs = [`merge(${target}): ${task.title}`, `Task ${task.taskId} at source ${source.head}`, `XW-Task: ${task.taskId}\nXW-Source: ${source.head}\nXW-Target: ${target}`];
  const built = buildCandidate(root, { ...mergeInputs(facts, targetSha), paragraphs });
  if (built.conflicts) throw conflictIn({ ...facts, targetSha }, built.conflicts);
  if (built.empty) throw nothingToApply({ ...facts, targetSha });
  return built;
}

/** 只读预演：只算出合并后的树，看有没有冲突、是不是空的 */
function previewOf(facts, targetSha) {
  const { repo } = facts;
  const { ours, theirs, base } = mergeInputs(facts, targetSha);
  const { tree, conflicts } = mergeTree(repo.root, base, ours, theirs);
  if (conflicts.length) throw conflictIn({ ...facts, targetSha }, conflicts);
  if (tree === git(repo.root, ['rev-parse', ours + '^{tree}']).trim()) throw nothingToApply({ ...facts, targetSha });
  const paths = git(repo.root, ['diff', '--name-only', '--no-renames', '-z', ours, tree, '--']).split('\0').filter(Boolean);
  return { tree, paths };
}

/** dry-run 的结果：源 / 目标 / 候选的 SHA、影响范围、授权、依赖和验收 */
function planOf(facts, push) {
  const { task, kind, target, source, targetSha, dependencies, gate, record } = facts;
  const { tree, paths } = previewOf(facts, targetSha);
  return {
    taskId: task.taskId, kind, target, dryRun: true, applied: false, push, sourceSha: source.head, targetSha,
    candidate: { sha: null, tree, conflicts: [], empty: false, note: 'the candidate commit is created with --apply' },
    impact: { files: paths.length, paths },
    ...(gate && {
      coverage: COVERAGE, permissions: task.permissions, authorisation: { main: !!task.permissions.main && acceptanceOf(task)?.sourceSha === source.head },
      dependencies, accepted: acceptanceOf(task), mandatory: gate.mandatory,
      prepared: record?.verified && record.coverage === COVERAGE &&
        record.targetSha === targetSha && record.sourceSha === source.head ? record.candidateSha : null,
    }),
    would: [
      `merge --no-ff ${short(source.head)} into a detached candidate of origin/${target} (${short(targetSha)})`,
      ...(gate ? [`verify the candidate against ${short(targetSha)} with ${COVERAGE} coverage and pass the regression gate`] : []),
      push ? 'fast-forward push the candidate to origin/' + target : 'record the candidate locally (--push pushes it)',
    ],
  };
}

/** 正式 main 候选在干净候选工作区核对 TestHub 在精确候选 SHA 上的结果；不认本机 npm run verify 报告库。 */
async function verifyOnCandidate({ repo, task, kind, target, source, testhubBatch, testhubReader, testhubRunner }, { targetSha, candidateSha, prepared, record }, worktreeRoot) {
  if (target !== 'main') throw blocked(`Unsupported verification target for TestHub gate: ${target}`);
  return withCandidateWorktree(repo, candidateSha, worktreeRoot, async (path) => {
    const explicit = Array.isArray(testhubBatch) && testhubBatch.length ? testhubBatch : null;
    const saved = prepared && Array.isArray(record?.main?.testhubBatchIds) ? record.main.testhubBatchIds : null;
    return verifyCandidateOnTestHub(path, {
      taskId: task.taskId, kind, baseSha: targetSha, sourceBaseSha: task.baseSha,
      headSha: candidateSha, sourceSha: source.head, phase: target, coverage: COVERAGE,
      batchIds: explicit ?? saved ?? [], testhubReader, testhubRunner, dependencyRoot: source.path,
    });
  });
}

function assertCurrentSource(task, { repo, source, target, push }) {
  if (target === 'preview') {
    if (rev(repo.root, source.branchRef) !== source.head) throw stale(`Source branch ${task.branch} moved during integration`);
    return;
  }
  const acceptance = acceptanceOf(task);
  if (push) requireMainPermission(task, acceptance);
  if (acceptance?.sourceSha && acceptance.sourceSha !== source.head) throw stale(`Acceptance for ${task.taskId} changed during promotion`);
  if (!PROMOTABLE.includes(task.status)) throw stale(`Task ${task.taskId} became ${task.status} during promotion`);
  const state = checkoutState(checkedWorktree(task));
  if (state.head !== source.head || state.dirty) throw stale(`Task ${task.taskId} changed during integration`);
}

/** 落实集成：建候选、验证、过门禁、记录；要推送就普通快进推送，目标在验证期间动了或推送被抢先就在新的目标提交上重建、重验 */
async function promote(context) {
  const { cwd, repo, task, kind, target, source, push, probe, now, gate, worktreeRoot } = context;
  const taskId = task.taskId;
  const lifecycle = `${target}-integrated`;
  let moves = 0;
  let attempts = context.record?.attempts ?? [];
  let reused = false;
  const moved = () => {
    if (++moves > MAX_MOVES) throw stale(`origin/${target} moved ${moves} times while ${taskId} was being integrated; retry later`);
  };
  let candidateSha;
  let targetSha;
  let evidenceKey;
  let verifiedBatchIds = [];
  let verifiedMandatory = [];
  for (let round = 0; ; round++) {
    if (round > MAX_MOVES * 2) throw stale(`origin/${target} keeps changing while ${taskId} is being integrated; retry later`);
    // 第一轮用刚才核对过的目标提交，不重复 fetch；之后每一轮（目标动过、推送被拒）重新 fetch
    targetSha = round === 0 ? context.targetSha : fetchedRef(repo.root, remoteOf(target));
    if (!targetSha) throw target === 'preview' ? noPreview() : blocked('origin/main not found after fetching origin');
    if (round > 0 && context.dependencies.some(({ mergedSha }) => !isAncestor(repo.root, mergedSha, targetSha))) {
      throw stale(`origin/${target} moved and no longer contains every dependency of ${taskId}; review the updated target before retrying`);
    }
    const record = (await readTask(cwd, taskId, repo))[target];
    // 重试保留同一个候选提交，但重新读取当前证据，不能只信任务记录的 verified 字段。
    reused = false;
    const prepared = gate && record?.verified && record.coverage === COVERAGE &&
        record.sourceSha === source.head && record.targetSha === targetSha && rev(repo.root, candidateRef(taskId, target)) === record.candidateSha &&
        rev(repo.root, record.candidateSha + '^1') === targetSha && rev(repo.root, record.candidateSha + '^2') === source.head;
    if (prepared) {
      ({ candidateSha } = record);
    } else {
      ({ sha: candidateSha } = buildFor(repo.root, context, targetSha));
      git(repo.root, ['update-ref', candidateRef(taskId, target), candidateSha]);
    }
    if (gate) {
      const result = await verifyOnCandidate(context, { targetSha, candidateSha, prepared, record }, worktreeRoot);
      evidenceKey = result.evidence.key;
      verifiedBatchIds = result.batchIds ?? [];
      verifiedMandatory = result.gate?.mandatory ?? [];
      reused = result.reused === true;
    }
    if (remoteTip(repo.root, `refs/heads/${target}`) !== targetSha) {
      moved();
      continue;
    }
    if (gate && !attempts.some(attempt => attempt.candidateSha === candidateSha && attempt.evidenceKey === evidenceKey)) {
      attempts = [...attempts, { targetSha, candidateSha, verified: true, evidenceKey, reused, coverage: COVERAGE, at: now().toISOString() }];
    }
    if (push) {
      assertCurrentSource(await readTask(cwd, taskId, repo), context);
      if (rev(repo.root, candidateRef(taskId, target)) !== candidateSha) throw stale(`Candidate reference for ${taskId} changed before push`);
      if (!pushFastForward(repo.root, candidateSha, `refs/heads/${target}`)) {
        moved();
        continue;
      }
    }
    await updateTask(cwd, taskId, entry => {
      const previous = entry[target];
      const merged = previous.mergedSha;
      // A concurrent push can finish recording before an earlier push or local preparation.
      if (ON_TARGET.includes(previous.status) && merged && (isAncestor(repo.root, candidateSha, merged)
          || (!push && previous.sourceSha === source.head))) return { type: 'already-integrated', target, mergedSha: merged };
      if (!push) assertCurrentSource(entry, context);
      entry[target] = { sourceSha: source.head, candidateSha, mergedSha: push ? candidateSha : null,
        status: !push && target === 'main' ? 'prepared' : 'integrated', targetSha,
        ...(push && { pushedAt: now().toISOString() }),
        ...(gate && { verified: true, evidenceKey, coverage: COVERAGE, attempts, verifiedAt: now().toISOString() }),
        ...(target === 'main' && verifiedBatchIds.length ? { testhubBatchIds: verifiedBatchIds, verificationSource: 'testhub' } : {}) };
      if ((target === 'main' && push && PROMOTABLE.includes(entry.status)) ||
          (target === 'preview' && ['running', 'verifying', 'ready', 'preview-integrated', 'preview-deployed'].includes(entry.status))) {
        entry.status = lifecycle;
      }
      return { type: push ? 'push' : target === 'main' ? 'prepared' : 'promote', target, candidateSha, targetSha,
        ...(push && { mergedSha: candidateSha }), ...(gate && { verified: true, reused, coverage: COVERAGE }) };
    }, { repo });
    break;
  }
  let record = (await readTask(cwd, taskId, repo))[target];
  // 目标更新和部署是两件事（46 号 §6.2）：只有带了部署探针、并且它确认线上版本就是推上去的这个提交，才记 deployed
  if (push && probe) {
    const version = await probe({ target, sha: candidateSha, taskId });
    if ((typeof version === 'string' ? version : version?.version) === candidateSha) {
      record = (await updateTask(cwd, taskId, entry => {
        if (entry[target].mergedSha !== candidateSha || !ON_TARGET.includes(entry[target].status)) {
          return { type: 'deploy-superseded', target, mergedSha: candidateSha };
        }
        entry[target] = { ...entry[target], status: 'deployed', deployedAt: now().toISOString() };
        if (lifecycleAllows(entry.status, `${target}-deployed`)) entry.status = `${target}-deployed`;
        return { type: 'deploy', target, mergedSha: candidateSha };
      }, { repo }))[target];
    }
  }
  // 推上去了，目标分支自己保着这个提交；只在本地准备好的候选继续由候选引用保住
  if (push) git(repo.root, ['update-ref', '-d', candidateRef(taskId, target), candidateSha], { optional: true });
  return {
    taskId, kind, target, sourceSha: source.head, targetSha, candidateSha, mergedSha: push ? candidateSha : record.mergedSha,
    status: record.status, applied: true, pushed: push, ...(gate && { reused, coverage: COVERAGE, attempts, mandatory: verifiedMandatory }),
    ...(target === 'main' && verifiedBatchIds.length ? { testhubBatchIds: verifiedBatchIds, verificationSource: 'testhub' } : {}),
  };
}

/**
 * 把一个任务进灰度（preview）或发布到 main。不带 --apply 只检查；只带 --apply 可准备本地候选。
 * main 走 focused 验证，已绑定具体提交的用户授权仍只对该提交有效。灰度直接处理 Git 合并。
 */
export async function promoteTask(cwd, taskId, target, {
  apply = false, push = false, probe = null, now = () => new Date(), worktreeRoot = defaultWorktreeRoot(),
  testhubBatch = [], testhubPrepare = false, testhubReader = null, testhubRunner = null,
} = {}) {
  const batches = testhubBatch == null ? [] : (Array.isArray(testhubBatch) ? testhubBatch : [testhubBatch]);
  if (target !== 'main' && (testhubPrepare || batches.length)) {
    throw blocked('--testhub-prepare / --testhub-batch 只适用于 --target main 的正式候选 TestHub 验证');
  }
  const facts = await integrationInputs(cwd, taskId, target, { push: apply && push && !testhubPrepare });
  if (facts.done) {
    const { taskId: id, kind, target: to, source, record } = facts;
    return { taskId: id, kind, target: to, sourceSha: source.head, mergedSha: record.mergedSha, status: record.status, applied: false, already: true, dryRun: !apply, would: [] };
  }
  if (testhubPrepare) {
    const { repo } = facts;
    const built = buildFor(repo.root, facts, facts.targetSha);
    const info = await planTestHubReleaseCandidate(repo, built.sha, taskId, facts.targetSha, worktreeRoot, facts.source.path);
    const remoteBranch = `refs/heads/${info.branch}`;
    const existingTip = remoteTip(repo.root, remoteBranch);
    if (existingTip && existingTip !== built.sha) throw stale(`Remote candidate branch ${info.branch} points at ${existingTip}, not candidate ${built.sha}`);
    let pushed = false;
    if (apply && existingTip !== built.sha && !info.blockers.length) {
      pushed = pushFastForward(repo.root, built.sha, remoteBranch);
      if (!pushed) throw stale(`Failed to fast-forward push candidate branch ${info.branch}`);
    }
    if (apply) git(repo.root, ['update-ref', candidateRef(taskId, 'main'), built.sha]);
    const selectorsFile = join(repo.runtime, 'testhub-release', `${built.sha}-selectors.json`);
    mkdirSync(join(repo.runtime, 'testhub-release'), { recursive: true });
    writeFileSync(selectorsFile, JSON.stringify({ candidateSha: built.sha, branch: info.branch, targetSha: facts.targetSha, selectors: info.selectors }, null, 2) + '\n', 'utf8');
    if (apply) {
      await updateTask(cwd, taskId, () => ({ type: 'testhub-candidate-prepared', target: 'main', candidateSha: built.sha, targetSha: facts.targetSha, branch: info.branch }), { repo });
    }
    const runCmd = `node test-hub/cli.mjs run --branch ${info.branch} --tests-file ${selectorsFile}${info.retainVisualEvidence ? ' --retain-visual-evidence' : ''}`;
    return {
      taskId, kind: facts.kind, target: 'main', sourceSha: facts.source.head, targetSha: facts.targetSha,
      candidateSha: built.sha, branch: info.branch, selectorsFile,
      selectors: info.selectors, retainVisualEvidence: info.retainVisualEvidence,
      readyToRun: info.blockers.length === 0, blockers: info.blockers,
      dryRun: !apply, applied: apply, pushed,
      nextSteps: [
        ...(pushed || existingTip === built.sha ? [] : [`推送候选分支：git push origin ${built.sha}:${remoteBranch}（或加 --apply 让 prepare 推送）`]),
        `提交 TestHub 跑候选（预估 >30 分钟须先确认再加 --yes）：${runCmd}`,
        `核验并合入：npm run agent:integrate -- ${taskId} --target main --testhub-batch <批号> --apply（加 --push 快进推送 main）`,
      ],
    };
  }
  return apply ? promote({ ...facts, push, probe, now, worktreeRoot, testhubBatch: batches, testhubReader, testhubRunner }) : planOf(facts, push);
}

/** 用普通 Git 逆向合并撤回灰度提交。 */
export async function removePreviewTask(cwd, taskId, { apply = false, push = false, now = () => new Date() } = {}) {
  const repo = repoOf(cwd);
  const run = async () => {
    const task = await readTask(cwd, taskId, repo);
    const { mergedSha, sourceSha } = task.preview;
    const details = { taskId, kind: task.kind, target: 'preview', sourceSha, mergedSha };
    let tip = fetchedRef(repo.root, remoteOf('preview'));
    if (!tip) throw noPreview();
    if (task.preview.status === 'reverted' && isAncestor(repo.root, task.preview.revertSha, tip)) {
      return { ...details, revertSha: task.preview.revertSha, status: 'reverted', applied: false, already: true, dryRun: !apply, would: [] };
    }
    if (!liveOnPreview(repo.root, task, tip)) throw blocked(`${taskId} is not on preview (${task.preview.status})`);
    const mainline = git(repo.root, ['rev-parse', mergedSha + '^1']).trim();
    const subject = git(repo.root, ['log', '-1', '--format=%s', mergedSha]).trim();
    const paragraphs = [`Revert "${subject}"`, `This reverts commit ${mergedSha}.`, `XW-Task: ${taskId}\nXW-Source: ${sourceSha}\nXW-Reverts: ${mergedSha}`];
    const check = (conflicts, empty) => {
      if (conflicts.length) throw blocked(`Reverting ${short(mergedSha)} on preview (${short(tip)}) conflicts in ${conflicts.join(', ')}`, { conflicts });
      if (empty) throw blocked(`Reverting ${short(mergedSha)} changes nothing on preview (${short(tip)})`);
    };
    if (!apply) {
      const { tree, conflicts } = mergeTree(repo.root, mergedSha, tip, mainline);
      check(conflicts, tree === rev(repo.root, tip + '^{tree}'));
      return {
        ...details, dryRun: true, applied: false, push, targetSha: tip,
        would: [
          `revert ${short(mergedSha)} on origin/preview`,
          push ? 'fast-forward push it to origin/preview' : 'record the candidate locally (--push pushes it)',
        ],
      };
    }
    const ref = candidateRef(taskId, 'revert-preview');
    for (let round = 0; round <= MAX_MOVES; round++) {
      if (round > 0) tip = fetchedRef(repo.root, remoteOf('preview'));
      if (!tip || !isAncestor(repo.root, mergedSha, tip)) throw stale(`The recorded merge for ${taskId} is no longer on origin/preview`);
      const current = (await readTask(cwd, taskId, repo)).preview;
      if (current.status === 'reverted' && isAncestor(repo.root, current.revertSha, tip)) {
        return { ...details, revertSha: current.revertSha, status: 'reverted', applied: false, already: true, would: [] };
      }
      if (current.mergedSha !== mergedSha || !ON_TARGET.includes(current.status)) throw stale(`The recorded merge for ${taskId} changed during withdrawal`);
      const built = buildCandidate(repo.root, { ours: tip, theirs: mainline, base: mergedSha, source: mergedSha, paragraphs });
      check(built.conflicts ?? [], !!built.empty);
      const revertSha = built.sha;
      if (remoteTip(repo.root, 'refs/heads/preview') !== tip) continue;
      git(repo.root, ['update-ref', ref, revertSha]);
      if (push && !pushFastForward(repo.root, revertSha, 'refs/heads/preview')) continue;
      await updateTask(cwd, taskId, entry => {
        if (entry.preview.mergedSha !== mergedSha || !ON_TARGET.includes(entry.preview.status)) return { type: 'revert-superseded', revertSha };
        entry.preview = { ...entry.preview, revertSha, revertTargetSha: tip,
          ...(push && { status: 'reverted', revertedAt: now().toISOString() }) };
        if (push && lifecycleAllows(entry.status, 'running')) entry.status = 'running';
        return { type: push ? 'revert' : 'revert-prepared', target: 'preview', revertSha, targetSha: tip, pushed: push };
      }, { repo });
      if (push) git(repo.root, ['update-ref', '-d', ref, revertSha], { optional: true });
      return { ...details, revertSha, status: push ? 'reverted' : task.preview.status, applied: true, pushed: push };
    }
    throw stale(`origin/preview keeps moving while reverting ${taskId}; retry later`);
  };
  return run();
}
