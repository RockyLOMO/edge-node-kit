/**
 * TestHub Hub 侧专用种子自动刷新控制器（仅在 Hub server 侧使用；绝不暴露给 TestAgent，满足 D4 分层）。
 *
 * 职责：
 * 1. 持久化设置（enabled/auto/branch/repo）与永久跳过名单（autoExcluded，例如活分支检出）与上次完成时间到 <dir>/seed-sync.json；
 * 2. 维护每台物理机的待下发指令（内存 Map，每台机器至多一条在途指令，新指令覆盖旧未取指令，天然幂等去重）；
 * 3. 维护 (machineId, repo, sha) 粒度的 bundle 下载临时授权（TTL 30 分钟），Hub 的 /v1/bundle/ 凭此放行种子刷新拉包；
 * 4. 消费 TestAgent 在 health 中上报的 seedState 与 seedSyncResult：认领进行中指令、更新冷却、遇永久性拒绝自动加入 autoExcluded；
 * 5. 提供 autoTick（由 Hub 定时器每 60s 调用，targetSha 由 server 侧 resolveBranchHead 解析）实现 main 分支专用种子自动推送刷新。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  SEED_SYNC_REPO_DEFAULT,
  isValidSeedBranch,
  sanitizeSeedState,
  sanitizeSeedSyncResult,
  bundleGrantKey,
} from './seed-sync.mjs';

export const SEED_SYNC_FILE = 'seed-sync.json';
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  auto: true,
  branch: 'main',
  repo: SEED_SYNC_REPO_DEFAULT,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, file);
  } catch (error) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function createSeedSyncController({
  dir,
  now = () => Date.now(),
  resolveBranchHead = null,
  directiveTtlMs = 20 * 60_000,
  bundleGrantTtlMs = 30 * 60_000,
  successCooldownMs = 60_000,
  failureCooldownMs = 15 * 60_000,
} = {}) {
  const file = join(dir, SEED_SYNC_FILE);
  const settings = { ...DEFAULT_SETTINGS };
  let autoExcluded = {};
  const lastAttemptAt = {};
  const pending = new Map();
  const reports = new Map();
  const failedUntil = new Map();
  const grants = new Map();
  let lastTarget = null;

  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (isPlainObject(raw)) {
        if (isPlainObject(raw.settings)) {
          if (typeof raw.settings.enabled === 'boolean') settings.enabled = raw.settings.enabled;
          if (typeof raw.settings.auto === 'boolean') settings.auto = raw.settings.auto;
          if (isValidSeedBranch(raw.settings.branch)) settings.branch = raw.settings.branch;
          if (typeof raw.settings.repo === 'string' && REPO_RE.test(raw.settings.repo)) settings.repo = raw.settings.repo;
        }
        if (isPlainObject(raw.autoExcluded)) {
          for (const [k, v] of Object.entries(raw.autoExcluded)) {
            if (MACHINE_ID_RE.test(k) && typeof v === 'string') autoExcluded[k] = v.slice(0, 300);
          }
        }
        if (isPlainObject(raw.lastAttemptAt)) {
          for (const [k, v] of Object.entries(raw.lastAttemptAt)) {
            if (MACHINE_ID_RE.test(k) && Number.isFinite(v)) lastAttemptAt[k] = v;
          }
        }
      }
    }
  } catch { /* 损坏持久化文件按默认值启动，不阻断 Hub */ }

  function persist() {
    try {
      writeJsonAtomic(file, {
        settings,
        autoExcluded,
        lastAttemptAt,
      });
    } catch { /* 持久化失败不阻断内存控制面；下次再写 */ }
  }

  function pruneGrants() {
    const t = now();
    for (const [k, g] of grants) if (!g || g.expiresAt <= t) grants.delete(k);
  }

  function getSettings() {
    return { ...settings };
  }

  function directiveFor(machineId) {
    if (typeof machineId !== 'string') return null;
    const d = pending.get(machineId);
    if (!d) return null;
    if (now() - d.issuedAt > directiveTtlMs) {
      pending.delete(machineId);
      return null;
    }
    return { ...d };
  }

  function isBundleAuthorized(machineId, repo, sha) {
    if (typeof machineId !== 'string' || typeof repo !== 'string' || typeof sha !== 'string') return false;
    const key = bundleGrantKey(machineId, repo, sha.toLowerCase());
    if (!key) return false;
    pruneGrants();
    return grants.has(key);
  }

  function enqueueRefresh({ sha, branch = null, repo = null, machineIds = [], force = false, npmCi = 'auto' } = {}) {
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error('invalid target sha for seed refresh');
    const b = branch || settings.branch;
    const r = repo || settings.repo;
    if (!isValidSeedBranch(b)) throw new Error('invalid branch for seed refresh');
    if (typeof r !== 'string' || !REPO_RE.test(r)) throw new Error('invalid repo for seed refresh');
    if (!Array.isArray(machineIds) || !machineIds.length || machineIds.length > 32) {
      throw new Error('machineIds must be 1..32 machine ids');
    }
    if (npmCi !== 'auto' && npmCi !== 'always') throw new Error('npmCi must be auto or always');
    const t = now();
    const out = [];
    for (const id of [...new Set(machineIds)]) {
      if (typeof id !== 'string' || !MACHINE_ID_RE.test(id)) throw new Error(`invalid machineId: ${String(id).slice(0, 40)}`);
      const directive = {
        requestId: `ss-${randomBytes(10).toString('hex')}`,
        repo: r,
        branch: b,
        sha,
        npmCi,
        force: Boolean(force),
        issuedAt: t,
      };
      pending.set(id, directive);
      const gk = bundleGrantKey(id, r, sha);
      if (gk) grants.set(gk, { expiresAt: t + bundleGrantTtlMs });
      out.push({ machineId: id, requestId: directive.requestId, sha, branch: b });
    }
    return out;
  }

  function recordAgentReport(machineId, rawSeedState, rawResult) {
    if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) return;
    const cur = reports.get(machineId) || { seedState: null, lastResult: null, lastReportAt: 0 };
    cur.lastReportAt = now();
    const s = sanitizeSeedState(rawSeedState);
    if (s) cur.seedState = s;
    const res = sanitizeSeedSyncResult(rawResult);
    if (res) {
      const isNew = !cur.lastResult
        || cur.lastResult.requestId !== res.requestId
        || cur.lastResult.at !== res.at
        || cur.lastResult.durationMs !== res.durationMs
        || cur.lastResult.ok !== res.ok
        || cur.lastResult.reason !== res.reason;
      if (isNew) {
        cur.lastResult = res;
        lastAttemptAt[machineId] = now();
        if (res.ok) {
          failedUntil.delete(machineId);
          if (Object.hasOwn(autoExcluded, machineId)) {
            delete autoExcluded[machineId];
            persist();
          }
        } else if (res.skipped && res.permanent) {
          if (autoExcluded[machineId] !== (res.reason || 'permanent-skip')) {
            autoExcluded[machineId] = res.reason || 'permanent-skip';
            persist();
          }
        } else if (!res.ok && !res.skipped) {
          failedUntil.set(machineId, now() + failureCooldownMs);
        }
      }
    }
    reports.set(machineId, cur);
    const p = pending.get(machineId);
    if (p) {
      const activeId = cur.seedState ? cur.seedState.activeRequestId : null;
      const doneId = cur.lastResult ? cur.lastResult.requestId : null;
      if (activeId === p.requestId || doneId === p.requestId) pending.delete(machineId);
    }
  }

  /** 默认手动批量目标：在线启用的物理机中，排除已知永久拒绝或非分离 HEAD 上报的节点（如 youfan-pc 活主检出） */
  function defaultTargetMachineIds(machines) {
    if (!Array.isArray(machines)) return [];
    return machines
      .filter((m) => m && m.machineKind !== 'ga' && m.machineId !== 'ga-ci' && m.online === true && m.enabled !== false)
      .filter((m) => !Object.hasOwn(autoExcluded, m.machineId))
      .filter((m) => {
        const st = reports.get(m.machineId)?.seedState || m.seedState || null;
        return !(st && st.detached === false);
      })
      .map((m) => m.machineId);
  }

  /**
   * 自动刷新轮询（纯状态判定，无网络 IO）：只挑「在线启用、空闲、已上报 seedState 且 head 偏离目标」的专用种子机器下发。
   */
  function autoTick({ machines = [], targetSha = null, branch = null, repo = null } = {}) {
    if (!settings.enabled || !settings.auto || !targetSha || !SHA_RE.test(targetSha)) return { enqueued: [] };
    const t = now();
    const enqueued = [];
    for (const m of Array.isArray(machines) ? machines : []) {
      if (!m || m.machineKind === 'ga' || m.machineId === 'ga-ci') continue;
      if (m.online !== true || m.enabled === false) continue;
      if ((Number(m.running) || 0) > 0 || (Number(m.reserved) || 0) > 0) continue;
      if (Object.hasOwn(autoExcluded, m.machineId) || pending.has(m.machineId)) continue;
      if ((failedUntil.get(m.machineId) || 0) > t) continue;
      if (lastAttemptAt[m.machineId] && t - lastAttemptAt[m.machineId] < successCooldownMs) continue;
      const rep = reports.get(m.machineId);
      const st = rep ? rep.seedState : null;
      if (!st || st.detached !== true || st.trackedDirty || st.inFlight || !st.head) continue;
      if (st.head === targetSha) continue;
      const ids = enqueueRefresh({
        sha: targetSha,
        branch: branch || settings.branch,
        repo: repo || settings.repo,
        machineIds: [m.machineId],
        force: false,
        npmCi: 'auto',
      });
      enqueued.push(...ids);
    }
    return { enqueued };
  }

  async function resolveTarget({ branch = null, repo = null } = {}) {
    const b = branch || settings.branch;
    const r = repo || settings.repo;
    if (!isValidSeedBranch(b)) throw new Error(`invalid branch: ${String(b).slice(0, 60)}`);
    if (typeof r !== 'string' || !REPO_RE.test(r)) throw new Error(`invalid repo: ${String(r).slice(0, 40)}`);
    if (typeof resolveBranchHead !== 'function') throw new Error('seedSync resolveBranchHead not configured');
    const sha = String(await resolveBranchHead(r, b)).toLowerCase();
    if (!SHA_RE.test(sha)) throw new Error(`resolved branch did not produce a commit sha: ${b}`);
    lastTarget = { repo: r, branch: b, sha, resolvedAt: new Date(now()).toISOString() };
    return lastTarget;
  }

  function updateSettings(patch) {
    if (!isPlainObject(patch)) throw new Error('seed settings patch must be an object');
    const allowed = new Set(['enabled', 'auto', 'branch', 'repo']);
    for (const k of Object.keys(patch)) if (!allowed.has(k)) throw new Error(`unknown seed settings field: ${k}`);
    const next = { ...settings };
    if ('enabled' in patch) {
      if (typeof patch.enabled !== 'boolean') throw new Error('enabled must be boolean');
      next.enabled = patch.enabled;
    }
    if ('auto' in patch) {
      if (typeof patch.auto !== 'boolean') throw new Error('auto must be boolean');
      next.auto = patch.auto;
    }
    if ('branch' in patch) {
      if (!isValidSeedBranch(patch.branch)) throw new Error('invalid branch');
      next.branch = patch.branch;
    }
    if ('repo' in patch) {
      if (typeof patch.repo !== 'string' || !REPO_RE.test(patch.repo)) throw new Error('invalid repo');
      next.repo = patch.repo;
    }
    Object.assign(settings, next);
    persist();
    return getSettings();
  }

  function view(machines = []) {
    pruneGrants();
    const rows = [];
    const seen = new Set();
    for (const m of Array.isArray(machines) ? machines : []) {
      if (!m || m.machineKind === 'ga' || m.machineId === 'ga-ci' || seen.has(m.machineId)) continue;
      seen.add(m.machineId);
      pushMachineRow(rows, m.machineId, m);
    }
    for (const [id, rep] of reports) {
      if (seen.has(id)) continue;
      seen.add(id);
      pushMachineRow(rows, id, null, rep);
    }
    for (const id of Object.keys(autoExcluded)) {
      if (seen.has(id)) continue;
      seen.add(id);
      pushMachineRow(rows, id, null, null);
    }
    return {
      settings: getSettings(),
      target: lastTarget,
      machines: rows,
    };
  }

  function pushMachineRow(rows, machineId, m, repArg = null) {
    const rep = repArg || reports.get(machineId) || null;
    const st = rep ? rep.seedState : (m?.seedState ?? null);
    const lastResult = rep ? rep.lastResult : (m?.seedSyncResult ?? null);
    const p = pending.get(machineId) || null;
    rows.push({
      machineId,
      online: m ? m.online === true : false,
      enabled: m ? m.enabled !== false : null,
      running: m && Number.isFinite(m.running) ? m.running : null,
      reserved: m && Number.isFinite(m.reserved) ? m.reserved : null,
      autoExcluded: autoExcluded[machineId] || null,
      pending: p ? { requestId: p.requestId, sha: p.sha, branch: p.branch, issuedAt: p.issuedAt } : null,
      failedRetryAfterMs: failedUntil.get(machineId) && failedUntil.get(machineId) > now() ? failedUntil.get(machineId) - now() : 0,
      lastAttemptAt: lastAttemptAt[machineId] || null,
      seedState: st || null,
      lastResult: lastResult || null,
    });
  }

  return {
    getSettings,
    directiveFor,
    isBundleAuthorized,
    enqueueRefresh,
    recordAgentReport,
    autoTick,
    resolveTarget,
    defaultTargetMachineIds,
    updateSettings,
    view,
  };
}
