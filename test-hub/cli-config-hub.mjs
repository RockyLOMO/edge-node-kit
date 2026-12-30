/**
 * TestHub Hub 侧「一键分发 cli.json 配置」控制器（仅由 server.mjs 引用，绝不暴露给 TestAgent）。
 *
 * 职责与边界：
 * 1. 持久化「允许下发配置的目标机器名单 targets 与递增 epoch」到 <dir>/cli-config-distribution.json；
 *    该持久化文件绝不包含 adminToken 明文或完整 cli.json 内容；
 * 2. 只有被管理员点击过（enabled !== false）的机器在 directiveFor(machineId) 返回 { epoch, adminToken }；
 *    其它机器的 health ACK 完全不带 cliConfig 字段；
 * 3. adminToken 真值由构造参数传入（Hub 自身 cfg.checkoutConfig.adminToken），仅在内存用于拼 ACK；
 * 4. statusFor(machineId, rawReport) 依据 TestAgent 上报的非敏感状态计算看板展示状态与 ✓ 已分发判定（synced）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { sanitizeCliConfigState, tokenFingerprint } from './cli-config-sync.mjs';

export const CLI_CONFIG_STORE_FILE = 'cli-config-distribution.json';

const MACHINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createCliConfigDistributor({ dir, adminToken, now = () => Date.now() } = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('cliConfig distributor requires dir');
  const currentAdminTokenSha256 = tokenFingerprint(adminToken);
  const file = join(dir, CLI_CONFIG_STORE_FILE);
  let epoch = 0;
  let targets = {};

  function persist() {
    const text = JSON.stringify({ epoch, targets }, null, 2) + '\n';
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.tmp-cli-config-${process.pid}-${randomBytes(6).toString('hex')}.json`);
    try {
      writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } catch (error) {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
      throw error;
    }
  }

  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (isPlainObject(raw)) {
        if (Number.isInteger(raw.epoch) && raw.epoch >= 0 && raw.epoch <= 1_000_000_000) epoch = raw.epoch;
        if (isPlainObject(raw.targets)) {
          for (const [id, v] of Object.entries(raw.targets)) {
            if (MACHINE_ID_RE.test(id) && isPlainObject(v) && typeof v.lastDispatchedAt === 'string') {
              targets[id] = { lastDispatchedAt: v.lastDispatchedAt.slice(0, 40) };
            }
          }
        }
      }
    }
  } catch { /* 损坏持久化文件按空状态启动，不阻断 Hub */ }

  function requestDistribution(machineId) {
    if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) throw new Error('invalid machineId');
    if (!currentAdminTokenSha256 || !adminToken) throw new Error('hub adminToken unavailable');
    epoch = Math.min(1_000_000_000, epoch + 1);
    if (epoch < 1) epoch = 1;
    targets[machineId] = { lastDispatchedAt: new Date(now()).toISOString() };
    persist();
    return { epoch, lastDispatchedAt: targets[machineId].lastDispatchedAt };
  }

  function cancelDistribution(machineId) {
    if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) throw new Error('invalid machineId');
    if (Object.hasOwn(targets, machineId)) {
      delete targets[machineId];
      persist();
    }
    return { cancelled: true };
  }

  /** 仅对 targets 中的机器返回包含 adminToken 的下发指令；其余一律 null */
  function directiveFor(machineId) {
    if (typeof machineId !== 'string' || !Object.hasOwn(targets, machineId)) return null;
    if (!adminToken || epoch < 1) return null;
    return { epoch, adminToken };
  }

  /**
   * 计算某台机器对看板暴露的状态（全部字段非敏感）。
   * synced（看板打 ✓）条件：已上报 ok 且非 inFlight，上报的 adminToken 指纹与当前 Hub adminToken 一致，且文件内容哈希存在。
   */
  function statusFor(machineId, rawReport = null) {
    const st = sanitizeCliConfigState(rawReport);
    const targeted = Object.hasOwn(targets, machineId);
    const synced = Boolean(
      st && st.ok === true && st.inFlight !== true
      && st.adminTokenSha256 && st.adminTokenSha256 === currentAdminTokenSha256
      && st.sha256 && st.url,
    );
    let state = 'not-distributed';
    if (synced) state = 'synced';
    else if (st && st.inFlight) state = 'dispatching';
    else if (targeted) {
      state = st && !st.ok && st.error && st.error !== 'not-yet-distributed' ? 'error' : 'pending';
    }
    return {
      targeted,
      synced,
      state,
      path: st?.path || '~/.testhub/cli.json',
      url: st?.url || null,
      appliedEpoch: st?.appliedEpoch ?? null,
      appliedAt: st?.appliedAt || null,
      checkedAt: st?.checkedAt || null,
      lastDispatchedAt: targeted ? targets[machineId].lastDispatchedAt : null,
      error: st && !synced ? (st.error || null) : null,
    };
  }

  function summary(machines = []) {
    const ids = new Set(Object.keys(targets));
    for (const m of Array.isArray(machines) ? machines : []) {
      if (m && typeof m.machineId === 'string') ids.add(m.machineId);
    }
    return [...ids].sort().map((id) => {
      const m = Array.isArray(machines) ? machines.find((x) => x && x.machineId === id) : null;
      return { machineId: id, online: m ? m.online === true : null, ...statusFor(id, m?.cliConfigState ?? null) };
    });
  }

  return {
    requestDistribution,
    cancelDistribution,
    directiveFor,
    statusFor,
    summary,
    getEpoch: () => epoch,
  };
}
