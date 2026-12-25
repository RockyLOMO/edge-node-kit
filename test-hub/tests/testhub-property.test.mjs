/**
 * TestHub 核心逻辑属性测试（纯内存/临时目录假世界，无真实网络、无真实子进程、无真实 sleep、无第三方依赖）。
 *
 * 复现方式：
 * - 默认使用固定基础种子 DEFAULT_PROP_SEED，各属性组派生独立 groupSeed、每次迭代派生独立 runSeed。
 * - 设置环境变量 XW_PROP_SEED=<32 位整数> 可整体复现四组随机输入。
 * - 失败时打印并抛出 JSON 上下文 { group, seed, groupSeed, runSeed, runsDone, minimizedOrLastInput, cause }；
 *   对操作序列属性，失败时自动二分到最短失败前缀并做有界贪心单步删除收缩反例。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { normalizeCpuBudget, computeMachineSlots } from '../cpu-budget.mjs';
import { balanceShards } from '../shard-balance.mjs';
import { createWarmServerManager } from '../testagent/warm-servers.mjs';
import { HubEngine } from '../engine.mjs';

// ───────────────────────── 确定性种子 PRNG 与属性测试驱动器 ─────────────────────────

function mulberry32(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    randomInt: (min, max) => min + Math.floor(next() * (max - min + 1)), // 闭区间 [min, max]
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    bool: (p = 0.5) => next() < p,
  };
}

const DEFAULT_PROP_SEED = 0x20261271;
const envSeedNum = Number(process.env.XW_PROP_SEED);
const BASE_SEED = process.env.XW_PROP_SEED !== undefined && process.env.XW_PROP_SEED !== '' && Number.isFinite(envSeedNum)
  ? envSeedNum >>> 0
  : DEFAULT_PROP_SEED;

const runSeedOf = (groupSeed, index) => (groupSeed + Math.imul(index, 0x9e3779b1)) >>> 0;

function jsonText(value, space) {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
    if (v === undefined) return '<undefined>';
    return v;
  }, space);
}

/** 单输入属性组驱动器：失败时携带 { group, seed, runSeed, runsDone, minimizedOrLastInput }。 */
async function runScalarProperty({ group, salt, numRuns, body }) {
  const groupSeed = (BASE_SEED ^ salt) >>> 0;
  for (let runIndex = 0; runIndex < numRuns; runIndex += 1) {
    const runSeed = runSeedOf(groupSeed, runIndex);
    try {
      await body(mulberry32(runSeed), runSeed, runIndex);
    } catch (error) {
      const context = {
        group,
        seed: BASE_SEED,
        groupSeed,
        runSeed,
        runsDone: runIndex + 1,
        minimizedOrLastInput: error?.propInput ?? null,
        cause: error?.message ?? String(error),
        reproduce: `XW_PROP_SEED=${BASE_SEED}`,
      };
      console.error(`[${group}] 属性失败:\n${jsonText(context, 2)}`);
      assert.fail(jsonText(context));
    }
  }
}

/** 操作序列属性组驱动器：input = { ...meta, steps }；失败时前缀二分 + 有界贪心删除收缩最小失败序列。 */
async function runSequenceProperty({ group, salt, numRuns, genInput, execInput, stats }) {
  const groupSeed = (BASE_SEED ^ salt) >>> 0;
  for (let runIndex = 0; runIndex < numRuns; runIndex += 1) {
    const runSeed = runSeedOf(groupSeed, runIndex);
    const input = genInput(mulberry32(runSeed), runIndex);
    try {
      await execInput(input, stats);
      continue;
    } catch (firstError) {
      const fails = async (steps) => {
        try { await execInput({ ...input, steps }, null); return false; } catch { return true; }
      };
      let lo = 1;
      let hi = input.steps.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (await fails(input.steps.slice(0, mid))) hi = mid; else lo = mid + 1;
      }
      let minimal = input.steps.slice(0, lo);
      let budget = 40;
      for (let i = 0; i < minimal.length && budget > 0;) {
        budget -= 1;
        const candidate = minimal.filter((_s, idx) => idx !== i);
        if (candidate.length > 0 && (await fails(candidate))) minimal = candidate;
        else i += 1;
      }
      const context = {
        group,
        seed: BASE_SEED,
        groupSeed,
        runSeed,
        runsDone: runIndex + 1,
        minimizedOrLastInput: { ...input, steps: minimal },
        originalStepCount: input.steps.length,
        cause: firstError?.message ?? String(firstError),
        reproduce: `XW_PROP_SEED=${BASE_SEED}`,
      };
      console.error(`[${group}] 属性失败（序列已收缩至 ${minimal.length} 步）:\n${jsonText(context, 2)}`);
      assert.fail(jsonText(context));
    }
  }
}

// ───────────────────────── P1：CPU 预算与多实例槽位（500 次） ─────────────────────────

function randomBudgetRaw(rng) {
  const roll = rng.randomInt(0, 11);
  if (roll === 0) return null;
  if (roll === 1) return undefined;
  if (roll === 2) return [];
  if (roll === 3) return 'not-an-object';
  const pool = [undefined, null, -50, 0, 5, 19.5, 20, 25.4, 45, 55.5, 65, 69.9, 70, 90, 500, NaN, Infinity, -Infinity, '45', 'abc', 7.6];
  const memPool = [undefined, null, 0, 256, 512, 1024.5, 2048, 32768, 65536, NaN, Infinity, '4096'];
  const msPool = [undefined, null, -1, 0, 500, 15000, 120000, 999999, NaN, Infinity];
  const out = {};
  if (rng.bool(0.8)) out.enabled = rng.pick([true, false, undefined, 'true', 1, 0, null]);
  if (rng.bool(0.85)) out.targetPercent = rng.pick(pool);
  if (rng.bool(0.85)) out.hardCapPercent = rng.pick(pool);
  if (rng.bool(0.85)) out.maxInstances = rng.pick(pool);
  if (rng.bool(0.8)) out.deadbandPercent = rng.pick(pool);
  if (rng.bool(0.7)) out.minExpandIntervalMs = rng.pick(msPool);
  if (rng.bool(0.7)) out.minFreeMemMbPerInstance = rng.pick(memPool);
  return out;
}

test('P1 CPU 预算 normalizeCpuBudget 与 computeMachineSlots 不变量（500 runs）', async () => {
  const BUDGET_KEYS = ['deadbandPercent', 'enabled', 'hardCapPercent', 'maxInstances', 'minExpandIntervalMs', 'minFreeMemMbPerInstance', 'targetPercent'];

  await runScalarProperty({
    group: 'P1-cpu-budget',
    salt: 0x50410001,
    numRuns: 500,
    body: async (rng) => {
      const rawBudget = randomBudgetRaw(rng);
      const budget = rng.bool(0.5) ? normalizeCpuBudget(rawBudget) : rawBudget;
      const b = normalizeCpuBudget(budget);
      const labels = rng.pick([['multi-instance'], [], ['linux', 'multi-instance', 'gpu'], ['other'], ['multi-instance', 'multi-instance'], ['gh-runner', 'visual']]);
      const hasLabel = labels.includes('multi-instance');
      const cpuPick = rng.randomInt(0, 9);
      const cpuPercent = cpuPick === 0 ? null
        : cpuPick === 1 ? b.hardCapPercent
          : cpuPick === 2 ? b.hardCapPercent - 0.5
            : cpuPick === 3 ? b.targetPercent
              : cpuPick === 4 ? b.targetPercent + 0.5
                : cpuPick === 5 ? Math.max(0, b.targetPercent - b.deadbandPercent)
                  : rng.randomInt(0, 100);
      const freeMemMb = rng.bool(0.35) ? null : rng.pick([
        0, 100, b.minFreeMemMbPerInstance - 1, b.minFreeMemMbPerInstance, b.minFreeMemMbPerInstance + 1, rng.randomInt(0, 65536),
      ].filter((v) => v >= 0));
      const nowMs = 1_700_000_000_000 + rng.randomInt(0, 10_000_000);
      const input = {
        labels,
        budget,
        cpuPercent,
        freeMemMb,
        activeCount: rng.randomInt(0, 9),
        nowMs,
        lastExpandAtMs: rng.bool(0.75) ? nowMs - rng.randomInt(0, 120_001) : null,
        coolingDown: rng.bool(0.2),
        policyEnabled: rng.bool(0.85),
      };

      try {
        // 1) normalizeCpuBudget 输出契约与范围
        assert.deepEqual(Object.keys(b).sort(), BUDGET_KEYS, 'normalizeCpuBudget 输出键集合固定');
        assert.equal(typeof b.enabled, 'boolean');
        assert.ok(Number.isFinite(b.targetPercent) && b.targetPercent >= 20 && b.targetPercent <= 70, 'targetPercent 范围');
        assert.ok(Number.isFinite(b.hardCapPercent) && b.hardCapPercent >= 20 && b.hardCapPercent <= 70, 'hardCapPercent 范围');
        assert.ok(b.targetPercent <= b.hardCapPercent, 'targetPercent <= hardCapPercent');
        assert.ok(Number.isInteger(b.maxInstances) && b.maxInstances >= 1 && b.maxInstances <= 8, 'maxInstances 为 1..8 整数');
        assert.ok(Number.isFinite(b.deadbandPercent) && b.deadbandPercent >= 0 && b.deadbandPercent <= 30, 'deadbandPercent 范围');
        assert.ok(b.deadbandPercent <= b.targetPercent - 10, 'deadbandPercent 不超过 targetPercent-10');
        assert.ok(Number.isFinite(b.minExpandIntervalMs) && b.minExpandIntervalMs >= 0 && b.minExpandIntervalMs <= 120_000, 'minExpandIntervalMs 范围');
        assert.ok(Number.isFinite(b.minFreeMemMbPerInstance) && b.minFreeMemMbPerInstance >= 512 && b.minFreeMemMbPerInstance <= 32768, 'minFreeMemMbPerInstance 范围');

        // 2) computeMachineSlots 槽位与扩容门禁不变量
        const out = computeMachineSlots(input);
        assert.equal(typeof out.multiInstance, 'boolean');
        assert.equal(out.multiInstance, b.enabled && hasLabel, 'multiInstance = enabled && 含 multi-instance 标签');
        if (!hasLabel) assert.equal(out.multiInstance, false, '无 multi-instance 标签时 multiInstance === false');
        assert.ok(Number.isInteger(out.freeSlots) && out.freeSlots >= 0, 'freeSlots 为非负整数');
        assert.ok(Number.isInteger(out.targetSlots) && out.targetSlots >= 0, 'targetSlots 为非负整数');
        assert.equal(typeof out.shouldRecordExpand, 'boolean');
        assert.equal(typeof out.reason, 'string');

        if (!out.multiInstance) {
          assert.equal(out.maxInstances, 1, '非多实例 maxInstances === 1');
          assert.ok(out.freeSlots === 0 || out.freeSlots === 1, '非多实例 freeSlots 为 0 或 1');
          if (!input.policyEnabled || input.coolingDown) {
            assert.equal(out.freeSlots, 0, '策略禁用或冷却中 freeSlots === 0');
            assert.equal(out.targetSlots, 0, '策略禁用或冷却中 targetSlots === 0');
          } else {
            assert.equal(out.targetSlots, 1, '非多实例启用且未冷却 targetSlots === 1');
            const cpuOk = input.cpuPercent === null || input.cpuPercent < b.targetPercent;
            const expectFree = input.activeCount === 0 && cpuOk ? 1 : 0;
            assert.equal(out.freeSlots, expectFree, '非多实例仅 activeCount===0 且 cpu<target 给 1 槽');
          }
          assert.equal(out.shouldRecordExpand, false, '非多实例不记录扩容时间戳');
        } else {
          assert.equal(out.maxInstances, b.maxInstances);
          if (!input.policyEnabled || input.coolingDown) {
            assert.equal(out.freeSlots, 0, '多实例策略禁用或冷却中不扩槽');
            assert.equal(out.shouldRecordExpand, false);
          }
          // CPU 高于目标：不多领
          if (input.cpuPercent !== null && input.cpuPercent > b.targetPercent) {
            assert.equal(out.freeSlots, 0, 'CPU 超过 targetPercent 不扩槽');
          }
          // 已达最大实例数不扩槽
          if (input.activeCount >= b.maxInstances && input.policyEnabled && !input.coolingDown && input.cpuPercent !== null && input.cpuPercent <= b.targetPercent) {
            assert.equal(out.freeSlots, 0, '达到 maxInstances 不扩槽');
          }
          // 扩容间隔未到时不向上扩路
          if (input.policyEnabled && !input.coolingDown && input.lastExpandAtMs !== null
            && input.nowMs - input.lastExpandAtMs < b.minExpandIntervalMs
            && input.activeCount > 0 && (input.cpuPercent === null || input.cpuPercent < b.targetPercent - b.deadbandPercent)) {
            assert.equal(out.freeSlots, 0, '最小加路间隔内不向上扩路');
          }
          if (out.freeSlots > 0) {
            assert.equal(input.policyEnabled && !input.coolingDown, true, '仅在策略启用且未冷却时可扩槽');
            assert.ok(input.activeCount < b.maxInstances && out.freeSlots === 1, '向上扩路每次至多补 1 路且不超 maxInstances');
            assert.equal(out.targetSlots, input.activeCount + 1);
          }
          if (out.shouldRecordExpand) {
            assert.ok(input.activeCount > 0 && out.freeSlots === 1, 'shouldRecordExpand 仅在实际向上扩路时为真');
          }
        }
        // 硬顶（CPU >= hardCapPercent）：无论标签/冷却/单多实例均完全停领新单
        if (input.cpuPercent !== null && input.cpuPercent >= b.hardCapPercent) {
          assert.equal(out.freeSlots, 0, 'CPU 命中/超过 hardCapPercent 时 freeSlots 必须为 0');
          assert.equal(out.shouldRecordExpand, false, '硬顶命中时 shouldRecordExpand 必须为 false');
          if (out.multiInstance && input.policyEnabled && !input.coolingDown) {
            assert.equal(out.targetSlots, input.activeCount, '多实例硬顶命中时 targetSlots 保持 activeCount');
          }
        }
        // 内存不足不向上扩路（内存准入只作用于 multiInstance 路径；单实例走原有 active===0 && cpu<target 公式）
        if (out.multiInstance && input.freeMemMb !== null && input.freeMemMb < b.minFreeMemMbPerInstance) {
          assert.equal(out.freeSlots, 0, 'freeMemMb 低于 minFreeMemMbPerInstance 时 freeSlots 必须为 0');
          assert.equal(out.shouldRecordExpand, false, '低内存时不记录扩容');
        }
      } catch (error) {
        error.propInput = { normalizeInput: rawBudget, slotsInput: { ...input, budget: input.budget }, normalizedBudget: b, output: (() => { try { return computeMachineSlots(input); } catch { return null; } })() };
        throw error;
      }
    },
  });
});

// ───────────────────────── P2：分片均衡 balanceShards（300 次） ─────────────────────────

test('P2 balanceShards 多重集合守恒、纯函数、确定性与参数校验（300 runs）', async () => {
  await runScalarProperty({
    group: 'P2-shard-balance',
    salt: 0x50420002,
    numRuns: 300,
    body: async (rng) => {
      const n = rng.randomInt(0, 256);
      const uniqueMode = rng.bool(0.4);
      const hashes = Array.from({ length: n }, (_v, i) => (uniqueMode ? `case-${i}-${rng.randomInt(0, 999)}` : rng.pick([`h${rng.randomInt(0, 25)}`, 'a', 'b', 'c', `dup-${rng.randomInt(0, 5)}`])));
      const shardCount = rng.randomInt(1, 32);
      const weightValues = [undefined, 0, -5, NaN, Infinity, -Infinity, 1, 2, 60000, rng.randomInt(1, 60000), 0.5, 123.456];
      const weights = {};
      for (const h of new Set(hashes)) {
        if (rng.bool(0.8)) weights[h] = rng.pick(weightValues);
      }
      if (rng.bool(0.2)) weights['not-in-hashes-key'] = rng.pick(weightValues);

      const hashesBefore = hashes.slice();
      const weightsBefore = { ...weights, ...(Object.prototype.hasOwnProperty.call(weights, '__proto__') ? {} : {}) };
      const weightKeysBefore = Object.keys(weights);

      try {
        const result = balanceShards(hashes, shardCount, weights);
        assert.ok(Array.isArray(result), '返回数组');
        assert.equal(result.length, shardCount, '桶数量 === shardCount');
        for (const bucket of result) assert.ok(Array.isArray(bucket), '每个桶是数组');

        const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
        const flatSorted = result.flat().sort(cmp);
        const expectedSorted = hashesBefore.slice().sort(cmp);
        assert.deepEqual(flatSorted, expectedSorted, '所有桶拼接排序后与原 hashes 多重集合完全一致');

        // 输入未被修改
        assert.deepEqual(hashes, hashesBefore, 'hashes 未被原地修改');
        assert.deepEqual(weights, weightsBefore, 'weights 值未被原地修改');
        assert.deepEqual(Object.keys(weights), weightKeysBefore, 'weights 键未被增删');

        // 确定性
        const again = balanceShards(hashes, shardCount, weights);
        assert.deepEqual(again, result, '相同输入两次调用结果 deepEqual');

        // 空 hashes 全空桶（每次都顺带校验当前 shardCount 下的空输入）
        const empty = balanceShards([], shardCount, weights);
        assert.equal(empty.length, shardCount, '空 hashes 返回 shardCount 个桶');
        assert.ok(empty.every((b) => Array.isArray(b) && b.length === 0), '空 hashes 所有桶为空');

        // 非法 shardCount 抛错
        assert.throws(() => balanceShards(hashes, 0, weights), TypeError, 'shardCount=0 抛 TypeError');
        assert.throws(() => balanceShards(hashes, -1, weights), TypeError, 'shardCount<0 抛 TypeError');
        assert.throws(() => balanceShards(hashes, 1.5, weights), TypeError, '非整数 shardCount 抛 TypeError');
      } catch (error) {
        error.propInput = { hashes, shardCount, weights };
        throw error;
      }
    },
  });
});

// ───────────────────────── P4：常驻服务池不变量（150 组 × 1..20 步） ─────────────────────────

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function genPoolInput(rng) {
  const maxServers = rng.pick([0, 1, 2, 4]);
  const count = rng.randomInt(1, 20);
  const weighted = [
    'ensure', 'ensure', 'ensure', 'ensure', 'ensure', 'ensure', 'ensure', 'ensure',
    'release', 'release', 'release', 'release', 'release',
    'reap', 'reap', 'reap',
    'tick',
    'closeAll',
  ];
  const steps = [];
  for (let i = 0; i < count; i += 1) {
    const type = rng.pick(weighted);
    if (type === 'ensure') {
      steps.push({ type, shaKey: rng.pick(['a', 'b']), clock: rng.pick(['10:30', '10:30', '14:00']) });
    } else if (type === 'release') {
      steps.push({ type, releaseMode: rng.pick(['open', 'open', 'stale']), selector: rng.randomInt(0, 9), times: rng.randomInt(1, 3) });
    } else if (type === 'reap') {
      steps.push({ type, advanceMs: rng.pick([0, 1000, 600_000, 700_000, 2_500_000]) });
    } else if (type === 'tick') {
      steps.push({ type, advanceMs: rng.pick([5000, 60_000, 120_000]) });
    } else {
      steps.push({ type: 'closeAll' });
    }
  }
  return { maxServers, steps };
}

function createPoolFakeWorld(baseDir, maxServers) {
  const world = new Map(); // port -> live server record
  let worldNow = 1_000_000;
  let portSeq = 24_000;
  let pidSeq = 30_000;
  const events = [];

  const stopServerInWorld = (port) => {
    const s = world.get(port);
    if (!s) return;
    s.state = 'stopping';
    world.delete(port);
    events.push({ type: 'stop', port, sha: s.sha, clock: s.clock, dataDir: s.dataDir, dbFile: s.dbFile, slotName: s.slotName });
  };

  const fakeControl = async (port, runId, runOwner, command) => {
    const s = world.get(port);
    if (!s || s.runId !== runId || s.runOwner !== runOwner) return null;
    if (command === 'status') return s.state;
    if (command === 'stop') {
      stopServerInWorld(port);
      return 'stopping';
    }
    return null;
  };

  const fakeFetch = async (url) => {
    const port = Number(new URL(url).port);
    const s = world.get(port);
    return { ok: Boolean(s && s.state === 'ready') };
  };

  const fakeSpawn = (_exe, args, opts) => {
    const child = new EventEmitter();
    child.pid = ++pidSeq;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.exitCode = 0;
      for (const [p, s] of [...world]) if (s.pid === child.pid) stopServerInWorld(p);
    };
    if (args.includes('--owned-process')) {
      const port = Number(opts.env.PORT);
      const dataDir = opts.env.DATA_DIR;
      const sha = basename(opts.env.STATIC_DIR);
      const record = {
        port,
        pid: child.pid,
        runId: opts.env.E2E_RUN_ID,
        runOwner: opts.env.E2E_RUN_OWNER,
        state: 'ready',
        sha,
        clock: opts.env.E2E_CLOCK,
        dataDir,
        dbFile: opts.env.DB_FILE,
        slotName: basename(dirname(dataDir)),
      };
      world.set(port, record);
      events.push({ type: 'start', port, sha, clock: record.clock, dataDir, dbFile: record.dbFile, slotName: record.slotName });
    } else {
      queueMicrotask(() => {
        mkdirSync(join(opts.cwd, 'game-client', 'dist'), { recursive: true });
        mkdirSync(join(opts.cwd, 'game-client', 'dist-lab'), { recursive: true });
        writeFileSync(join(opts.cwd, 'game-client', 'dist', 'index.html'), `<html>${shaOfStaticHint(opts.cwd)}</html>`);
        writeFileSync(join(opts.cwd, 'game-client', 'dist-lab', 'index.html'), '<html>lab</html>');
        child.exitCode = 0;
        child.emit('close', 0);
      });
    }
    return child;
  };

  const deps = {
    spawnImpl: fakeSpawn,
    controlImpl: fakeControl,
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
    nowImpl: () => worldNow,
    findPortImpl: () => ++portSeq,
    killTreeImpl: (child) => {
      if (!child) return;
      child.exitCode = -9;
      for (const [p, s] of [...world]) if (s.pid === child.pid) stopServerInWorld(p);
    },
    env: {}, // 隔离宿主机 XW_TESTHUB_WARM_MAX_SERVERS 环境变量
  };

  const mkMgr = () => createWarmServerManager({
    config: {
      dir: baseDir,
      token: 'prop-secret-token',
      warmServers: { maxServers, reapIntervalMs: 0, idleTtlMs: 600_000, clockTtlMs: 2_400_000 },
    },
    deps,
  });

  const makeCheckout = (sha) => {
    const dir = join(baseDir, 'checkouts', sha);
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), sha);
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, sha }));
    mkdirSync(join(dir, 'game-server'), { recursive: true });
    return dir;
  };

  return {
    world,
    events,
    deps,
    mkMgr,
    checkouts: { [SHA_A]: makeCheckout(SHA_A), [SHA_B]: makeCheckout(SHA_B) },
    fakeFetch,
    advance: (ms) => { worldNow += ms; },
  };
}

function shaOfStaticHint(cwd) {
  return basename(cwd);
}

async function execPoolInput({ maxServers, steps }, rootDir, stats) {
  const baseDir = mkdtempSync(join(rootDir, 'pool-'));
  const fx = createPoolFakeWorld(baseDir, maxServers);
  let mgr = fx.mkMgr();
  let held = [];
  let historicalHandles = [];
  let lastServedShaBySlot = new Map();
  let eventCursor = 0;
  const liveByDataDir = new Map();
  const lastStartByDataDir = new Map();

  const checkInvariants = (stepIndex, step, portsHeldBefore, stopsThisStep) => {
    const tag = JSON.stringify({ stepIndex, step, maxServers });
    // 事件溯源重放：每个 dataDir（即每个 DB 文件）任意时刻最多一个活着的 server，重启前必先停旧服
    for (; eventCursor < fx.events.length; eventCursor += 1) {
      const ev = fx.events[eventCursor];
      if (ev.type === 'start') {
        assert.equal(liveByDataDir.has(ev.dataDir), false, `同一 DB dataDir 未停旧服就启动新服: ${tag}`);
        assert.equal(ev.dbFile, join(ev.dataDir, 'dreamtown.sqlite'), `DB 文件位于槽位 dataDir 内: ${tag}`);
        const prev = lastStartByDataDir.get(ev.dataDir);
        if (prev && prev.sha !== ev.sha && stats) stats.rebindStarts += 1;
        liveByDataDir.set(ev.dataDir, ev);
        lastStartByDataDir.set(ev.dataDir, ev);
      } else if (ev.type === 'stop') {
        const startEv = liveByDataDir.get(ev.dataDir);
        assert.ok(startEv, `stop 对应一个活着的 server（不允许重复/幽灵 stop 停掉新进程）: ${tag}`);
        assert.equal(startEv.port, ev.port, `stop 的端口与当前存活 server 一致: ${tag}`);
        liveByDataDir.delete(ev.dataDir);
      }
    }
    assert.equal(liveByDataDir.size, fx.world.size, `事件重放存活数与假世界一致: ${tag}`);
    for (const ev of liveByDataDir.values()) assert.ok(fx.world.has(ev.port), `重放存活 server 在 world 中: ${tag}`);

    // 1. 活 server 数 <= maxServers；maxServers=0 恒 0
    assert.ok(fx.world.size <= maxServers, `活 server 数 ${fx.world.size} <= maxServers ${maxServers}: ${tag}`);
    assert.ok(mgr._slots.size <= maxServers, `池槽记录数 <= maxServers: ${tag}`);
    if (maxServers === 0) {
      assert.equal(fx.world.size, 0, `maxServers=0 活 server 恒为 0: ${tag}`);
      assert.equal(mgr._slots.size, 0, `maxServers=0 不创建池槽: ${tag}`);
    }

    // 不同 SHA/槽位绝不共用同一时刻活着的 DB（不同槽位进程不共享 dataDir/dbFile）
    const dataDirs = [...fx.world.values()].map((s) => s.dataDir);
    const dbFiles = [...fx.world.values()].map((s) => s.dbFile);
    assert.equal(new Set(dataDirs).size, dataDirs.length, `存活 server 的 dataDir 两两不同: ${tag}`);
    assert.equal(new Set(dbFiles).size, dbFiles.length, `存活 server 的 dbFile 两两不同: ${tag}`);

    // 2. 并发持有未释放 handle 的 baseURL 必须两两不同，且其对应 server 在假世界仍然健康存活、未被换 SHA
    const open = held.filter((h) => !h.released);
    const urls = open.map((h) => h.baseURL);
    assert.equal(new Set(urls).size, urls.length, `同一时刻未释放 handle 的 baseURL 不得重复: ${tag}`);
    for (const h of open) {
      const s = fx.world.get(h.port);
      assert.ok(s, `未释放 handle 对应 server 仍在假世界存活: ${tag} port=${h.port}`);
      assert.equal(s.state, 'ready', `未释放 handle 对应 server 处于 ready: ${tag}`);
      assert.equal(s.sha, h.sha, `未释放 handle 对应 server 未被切换成其他 SHA: ${tag}`);
      assert.equal(s.clock, h.clock, `未释放 handle 对应 server 时钟未被偷换: ${tag}`);
      assert.equal(h.baseURL, `http://127.0.0.1:${h.port}`);
      const slot = mgr._slots.get(h.slotName);
      assert.ok(slot && slot.port === h.port, `handle 槽位记录一致: ${tag}`);
    }

    // activeRefs 精确等于当前未释放 handle 数（含重复 release 幂等校验）
    const countBySlot = new Map();
    for (const h of open) countBySlot.set(h.slotName, (countBySlot.get(h.slotName) ?? 0) + 1);
    for (const slot of mgr._slots.values()) {
      assert.equal(slot.activeRefs, countBySlot.get(slot.name) ?? 0, `slot.activeRefs 与实际未释放句柄数一致（release 幂等）: ${tag} slot=${slot.name}`);
    }

    // 3. 本步内被停掉的端口绝不在步首仍被活跃 handle 持有的端口集合里（closeAll 为显式全停生命周期操作，单独豁免）
    if (step.type !== 'closeAll') {
      for (const p of stopsThisStep) {
        assert.equal(portsHeldBefore.has(p), false, `绝不在 handle 仍 activeRefs>0 时停掉它所在的 server (port=${p}): ${tag}`);
      }
    }
  };

  try {
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const portsHeldBefore = new Set(held.filter((h) => !h.released).map((h) => h.port));
      const stopCountBefore = fx.events.filter((e) => e.type === 'stop').length;

      if (step.type === 'ensure') {
        const sha = step.shaKey === 'a' ? SHA_A : SHA_B;
        const r = await mgr.ensure({ checkoutDir: fx.checkouts[sha], sha, clock: step.clock });
        if (maxServers === 0) {
          assert.equal(r.fallback, true, `maxServers=0 时 ensure 全部 fallback: ${JSON.stringify({ i, step })}`);
          assert.equal(r.reason, 'pool-disabled');
          assert.equal(r.maxServers, 0);
          if (stats) stats.poolDisabled += 1;
        } else if (r.fallback) {
          assert.ok(r.reason === 'pool-disabled' || r.reason === 'pool-full', `fallback reason 合法: ${r.reason}`);
          assert.equal(r.reason, 'pool-full', '池启用时 fallback 仅因 pool-full');
          assert.equal(r.maxServers, maxServers);
          const openCount = held.filter((h) => !h.released).length;
          assert.ok(openCount >= maxServers, `pool-full 时池槽确实全部占满: open=${openCount}, max=${maxServers}`);
          if (stats) stats.poolFull += 1;
        } else {
          assert.equal(r.baseURL, `http://127.0.0.1:${r.port}`, '非 fallback 返回健康 baseURL');
          assert.ok(Number.isInteger(r.port) && r.port >= 1024, '端口合法');
          assert.equal(typeof r.slotName, 'string');
          assert.equal(typeof r.reused, 'boolean');
          assert.equal(typeof r.release, 'function');
          const health = await fx.fakeFetch(`${r.baseURL}/healthz`);
          assert.equal(health.ok, true, '假 httpHealthy 为 true');
          const rec = { handle: r, slotName: r.slotName, port: r.port, baseURL: r.baseURL, sha, clock: step.clock, released: false };
          held.push(rec);
          historicalHandles.push(rec);
          if (lastServedShaBySlot.has(r.slotName) && lastServedShaBySlot.get(r.slotName) !== sha && stats) stats.slotShaSwitches += 1;
          lastServedShaBySlot.set(r.slotName, sha);
          if (stats) {
            stats.ensureOk += 1;
            if (r.reused) stats.reused += 1; else stats.freshStart += 1;
          }
        }
      } else if (step.type === 'release') {
        if (step.releaseMode === 'open') {
          const open = held.filter((h) => !h.released);
          if (open.length > 0) {
            const h = open[step.selector % open.length];
            for (let k = 0; k < step.times; k += 1) h.handle.release();
            h.released = true;
            if (stats && step.times > 1) stats.idempotentReleaseCalls += 1;
          }
        } else if (historicalHandles.length > 0) {
          const h = historicalHandles[step.selector % historicalHandles.length];
          for (let k = 0; k < Math.max(2, step.times); k += 1) h.handle.release();
          h.released = true; // 第一次 release 已生效，后续调用必须幂等不影响槽位上其它句柄
          if (stats) stats.staleReleaseCalls += 1;
        }
      } else if (step.type === 'reap') {
        fx.advance(step.advanceMs);
        await mgr.reapNow();
        if (stats) stats.reapCalls += 1;
      } else if (step.type === 'tick') {
        fx.advance(step.advanceMs);
      } else if (step.type === 'closeAll') {
        await mgr.closeAll();
        assert.equal(fx.world.size, 0, `closeAll 停掉全部 server: step ${i}`);
        held = [];
        historicalHandles = [];
        lastServedShaBySlot = new Map();
        mgr = fx.mkMgr(); // 模拟 TestAgent 重启后继续后续随机步骤
        if (stats) stats.closeAllCalls += 1;
      }

      const stopsThisStep = fx.events.slice().filter((e) => e.type === 'stop').slice(stopCountBefore).map((e) => e.port);
      checkInvariants(i, step, portsHeldBefore, stopsThisStep);
    }
  } finally {
    await mgr.closeAll().catch(() => {});
  }
}

test('P4 常驻服务池并发互斥、池上限、activeRefs 保护、release 幂等与换 SHA 先停后起（150 组）', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'xw-prop-p4-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const stats = {
    ensureOk: 0, reused: 0, freshStart: 0, poolFull: 0, poolDisabled: 0,
    idempotentReleaseCalls: 0, staleReleaseCalls: 0, reapCalls: 0, closeAllCalls: 0,
    slotShaSwitches: 0, rebindStarts: 0,
  };

  await runSequenceProperty({
    group: 'P4-warm-server-pool',
    salt: 0x50440004,
    numRuns: 150,
    genInput: genPoolInput,
    stats,
    execInput: (input, s) => execPoolInput(input, rootDir, s),
  });

  // 非空泛性检查：确认关键分支真实被覆盖到
  assert.ok(stats.ensureOk > 200, `P4 非空泛性 ensureOk=${stats.ensureOk}`);
  assert.ok(stats.poolDisabled > 50, `P4 非空泛性 poolDisabled=${stats.poolDisabled}`);
  assert.ok(stats.poolFull > 5, `P4 非空泛性 poolFull=${stats.poolFull}`);
  assert.ok(stats.reused > 5, `P4 非空泛性 reused=${stats.reused}`);
  assert.ok(stats.idempotentReleaseCalls > 20, `P4 非空泛性 idempotentReleaseCalls=${stats.idempotentReleaseCalls}`);
  assert.ok(stats.slotShaSwitches > 5, `P4 非空泛性 slotShaSwitches=${stats.slotShaSwitches}`);
  console.log(`[P4-warm-server-pool] stats=${JSON.stringify(stats)}`);
});

// ───────────────────────── P3：账本租约不变量（60 组 × 1..25 步） ─────────────────────────

const LEDGER_MACHINES = ['m1', 'm2'];
const LEDGER_SESSIONS = {
  m1: '11111111-1111-4111-8111-111111111111',
  m2: '22222222-2222-4222-8222-222222222222',
};
const NON_UUID_SESSIONS = ['not-a-uuid', 'bad-session-123', '12345678', '00000000-0000-0000-0000-00000000000Z', ''];

function genLedgerInput(rng) {
  const count = rng.randomInt(1, 25);
  const weighted = [
    'health', 'health', 'health', 'health', 'health',
    'pull', 'pull', 'pull', 'pull', 'pull', 'pull', 'pull',
    'accept', 'accept', 'accept', 'accept', 'accept', 'accept', 'accept', 'accept',
    'renew', 'renew', 'renew', 'renew', 'renew', 'renew', 'renew', 'renew', 'renew', 'renew',
    'done', 'done', 'done', 'done', 'done', 'done', 'done',
    'repeatDone', 'repeatDone', 'repeatDone',
    'advance', 'advance',
    'started',
  ];
  const renewModes = ['valid', 'valid', 'bad-token', 'bad-epoch', 'bad-session', 'stale-mix'];
  const doneModes = ['valid', 'valid', 'bad-token', 'bad-epoch', 'bad-session', 'stale-mix'];
  const steps = [];
  for (let i = 0; i < count; i += 1) {
    const type = rng.pick(weighted);
    if (type === 'health') {
      steps.push({ type, machineIndex: rng.bool(0.7) ? 0 : 1, tieFlip: rng.bool(), busy: rng.bool(0.05) });
    } else if (type === 'pull') {
      steps.push({ type, machineIndex: rng.bool(0.7) ? 0 : 1, tieFlip: rng.bool() });
    } else if (type === 'accept') {
      const follow = rng.bool(0.6); // 60% 状态跟随：对当前真实预留立即用同 sessionId 有效 accept
      steps.push({
        type,
        follow,
        targetMode: follow ? 'reserved' : rng.pick(['reserved', 'reserved', 'reserved', 'random']),
        targetSelector: rng.randomInt(0, 31),
        mode: follow ? 'valid' : rng.pick(['valid', 'valid', 'bad-token', 'bad-epoch']),
        badSession: rng.pick(NON_UUID_SESSIONS),
        epochDelta: rng.pick([-1, 1, 2]),
        attemptDelta: rng.pick([-1, 1]),
        credSelector: rng.randomInt(0, 31),
      });
    } else if (type === 'renew' || type === 'done') {
      const follow = rng.bool(0.6); // 60% 状态跟随：对当前真实 running 授权立即有效 renew / done
      steps.push({
        type,
        follow,
        machineIndex: rng.randomInt(0, 1),
        targetMode: follow ? 'running' : rng.pick(['running', 'running', 'random']),
        targetSelector: rng.randomInt(0, 31),
        unitSelector: rng.randomInt(0, 2),
        credSelector: rng.randomInt(0, 31),
        mode: follow ? 'valid' : rng.pick(type === 'renew' ? renewModes : doneModes),
        epochDelta: rng.pick([-1, 1, 2, 50]),
        attemptDelta: rng.pick([-1, 1, 3]),
        badSession: rng.pick(NON_UUID_SESSIONS),
        mixToken: rng.bool(0.5),
        mixEpoch: rng.bool(0.5),
        mixSession: rng.bool(0.5),
      });
    } else if (type === 'advance') {
      steps.push({ type, ms: rng.pick([1000, 2000, 5000, 5000, 5000, 65_000]) });
    } else if (type === 'repeatDone') {
      steps.push({ type });
    } else {
      steps.push({ type: 'started', machineIndex: rng.randomInt(0, 1), credSelector: rng.randomInt(0, 15) });
    }
  }
  return { steps };
}

function applyCredVariant(step, base) {
  const body = { ledgerUnitId: base.ledgerUnitId, epoch: base.epoch, attempt: base.attempt, token: base.token, sessionId: base.sessionId };
  if (step.mode === 'bad-token') body.token = `${body.token}-wrong-${step.credSelector}`;
  else if (step.mode === 'bad-epoch') body.epoch = Number(body.epoch) + step.epochDelta;
  else if (step.mode === 'bad-session') body.sessionId = step.badSession;
  else if (step.mode === 'bad-attempt') body.attempt = Number(body.attempt) + step.attemptDelta;
  else if (step.mode === 'stale-mix') {
    if (step.mixToken) body.token = `${body.token}-mix`;
    if (step.mixEpoch) body.epoch = Number(body.epoch) + step.epochDelta;
    if (step.mixSession) body.sessionId = step.badSession;
  }
  return body;
}

function snapshotUnit(u) {
  if (!u) return null;
  return structuredClone({
    state: u.state, owner: u.owner, epoch: u.epoch, attempt: u.attempt,
    grant: u.grant, result: u.result, lastCompleted: u.lastCompleted,
  });
}

const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

async function execLedgerInput({ steps }, rootDir, stats) {
  const dir = mkdtempSync(join(rootDir, 'hub-'));
  let fakeNow = 1_760_000_000_000;
  const hub = new HubEngine({ dir, now: () => fakeNow });
  const jobId = '00000000-0000-4000-8000-000000000071';
  hub.submit({
    id: jobId,
    repo: 'demo',
    items: [1, 2, 3].map((n) => ({
      kind: 'game-unit',
      file: `game-client/tests/unit/home/x${n}.test.ts`,
      sha: '1'.repeat(40),
      branch: 'main',
      seconds: 10,
    })),
  });
  const unitIds = Object.keys(hub.ledger.state.units).sort();
  const unitIndexOf = (uid) => Math.max(0, unitIds.indexOf(uid));

  const credHistoryByUnit = new Map(unitIds.map((uid) => [uid, []]));
  const offersByMachine = { m1: [], m2: [] };
  const knownGrantsByMachine = { m1: new Map(), m2: new Map() };
  const believed = new Map(unitIds.map((uid) => [uid, new Map()])); // uid -> Map<machineId, { epoch, token, sessionId }>
  const passedFrozen = new Map(); // uid -> JSON string of result
  let lastDoneOk = null; // 最近一次 done 成功时的 { machineId, body }，供 repeatDone 幂等重放

  const noteBelievedFromPull = (machineId, offers) => {
    for (const o of offers) {
      const uid = o.ledgerUnitId;
      const sessionId = LEDGER_SESSIONS[machineId];
      const cred = { ledgerUnitId: uid, token: o.token, epoch: o.epoch, attempt: o.attempt, sessionId, machineId };
      credHistoryByUnit.get(uid).push(cred);
      offersByMachine[machineId].push(cred);
      knownGrantsByMachine[machineId].set(uid, cred); // 记录本机对该单元最新拿到的 offer/grant 凭证（accept 后同 token）
      const b = believed.get(uid);
      for (const [mid, entry] of [...b.entries()]) {
        if (entry.epoch < o.epoch) b.delete(mid); // 更高 epoch 的新预留已取代旧授权
      }
    }
  };

  const checkLedgerInvariants = (stepIndex, step) => {
    const tag = JSON.stringify({ stepIndex, step });
    const m1 = hub.ledger.getMachine('m1');
    const m2 = hub.ledger.getMachine('m2');
    for (const m of [m1, m2].filter(Boolean)) {
      assert.equal(new Set(m.running).size, m.running.length, `running 无重复: ${tag}`);
      assert.equal(new Set(m.reserved).size, m.reserved.length, `reserved 无重复: ${tag}`);
      for (const uid of m.running) {
        assert.equal(m.reserved.includes(uid), false, `同机 running 与 reserved 互斥: ${tag}`);
        const u = hub.ledger.getUnit(uid);
        assert.equal(u?.state, 'running', `running 列表对应账本 running: ${tag}`);
        assert.equal(u?.owner, m.machineId, `running 单元 owner 为本机: ${tag}`);
        assert.ok(u.grant && u.grant.machineId === m.machineId && u.grant.epoch === u.epoch, `grant 归属与 epoch 一致: ${tag}`);
      }
      for (const uid of m.reserved) {
        const u = hub.ledger.getUnit(uid);
        assert.equal(u?.state, 'reserved', `reserved 列表对应账本 reserved: ${tag}`);
        assert.equal(u?.owner, m.machineId, `reserved 单元 owner 为本机: ${tag}`);
      }
    }
    if (m1 && m2) {
      const m1Active = new Set([...m1.running, ...m1.reserved]);
      for (const uid of [...m2.running, ...m2.reserved]) {
        assert.equal(m1Active.has(uid), false, `两机不得同时持有同一单元的运行授权或预留: ${tag} uid=${uid}`);
      }
    }
    for (const u of Object.values(hub.ledger.state.units)) {
      if (u.state === 'running') {
        assert.ok(u.owner === 'm1' || u.owner === 'm2', `running 单元必须有合法 owner: ${tag}`);
        assert.ok(hub.ledger.getMachine(u.owner).running.includes(u.unitId), `running 单元的 owner.running 包含它: ${tag}`);
        assert.ok(u.grant && u.grant.epoch === u.epoch, `running 单元 grant.epoch 匹配: ${tag}`);
      }
      // 3. 已 passed 单元最终 result.code（与完整 result）不被后续操作覆盖
      if (passedFrozen.has(u.unitId)) {
        assert.equal(u.state, 'passed', `已 passed 单元保持终态不被打回: ${tag}`);
        assert.equal(JSON.stringify(u.result), passedFrozen.get(u.unitId), `已 passed 单元 result.code/result 不被后续 done 覆盖: ${tag}`);
      } else if (u.state === 'passed') {
        assert.ok(u.result && Number.isInteger(u.result.code), `passed 单元 result.code 存在: ${tag}`);
        passedFrozen.set(u.unitId, JSON.stringify(u.result));
        if (stats) stats.passedUnitObservations += 1;
      }
      // 1. 追踪的客户端有效授权集合：同一单元最多 1 个机器持有
      const b = believed.get(u.unitId);
      assert.ok(!b || b.size <= 1, `任一时刻每个单元最多只有 1 个机器持有有效 grant: ${tag} holders=${b ? [...b.keys()] : []}`);
    }

    // 公开 summary 只读一致性交叉检查
    const sum = hub.summary(jobId);
    assert.equal(sum.total, 3, `summary.total 恒为 3: ${tag}`);
    assert.equal(sum.units.length, 3, `summary.units 覆盖 3 个单元: ${tag}`);
    assert.equal(new Set(sum.units.map((x) => x.unitId)).size, 3, `summary.units 单元 ID 唯一: ${tag}`);
    for (const su of sum.units) assert.equal(su.state, hub.ledger.getUnit(su.unitId).state, `summary 状态与账本一致: ${tag}`);
  };

  const renewOrDone = async (op, machineId, body, step) => {
    const uBefore = hub.ledger.getUnit(body.ledgerUnitId);
    const snapBefore = snapshotUnit(uBefore);
    const m = hub.ledger.getMachine(machineId);
    const sessionOk = Boolean(m?.ready && m.sessionId === body.sessionId);
    const tokenOk = Boolean(uBefore && typeof body.token === 'string' && sha256Hex(body.token) === uBefore.tokenDigest);
    const epochOk = Boolean(uBefore && uBefore.epoch === body.epoch);
    const attemptOk = Boolean(uBefore && uBefore.attempt === body.attempt);
    const preOk = sessionOk && tokenOk && epochOk && attemptOk;

    let res = null;
    let rejectedByThrow = false;
    try {
      res = await hub.handle(machineId, op, body);
    } catch (error) {
      if (error?.status === 400 || error?.name === 'SchedulerPolicyError') rejectedByThrow = true;
      else throw error;
    }
    const okTrue = Boolean(!rejectedByThrow && res && res.ok === true);
    const uAfter = hub.ledger.getUnit(body.ledgerUnitId);
    const tag = JSON.stringify({ op, machineId, body, preOk: { sessionOk, tokenOk, epochOk, attemptOk } });

    if (!preOk) {
      // 2. 错误 token / 错误 epoch / 旧 attempt / 非 UUID 或错误 sessionId：绝不返回 ok:true，且绝不写账本
      assert.equal(okTrue, false, `${op} 凭证不匹配却返回 ok:true: ${tag}`);
      assert.deepEqual(snapshotUnit(uAfter), snapBefore, `${op} 被拒绝后账本单元状态被修改: ${tag}`);
      if (stats) {
        if (op === 'renew') stats.renewRejected += 1; else stats.doneRejected += 1;
      }
      // 若被拒绝的是本机当前 believed 的具体授权，则从 believed 移除该机的信念
      const b = believed.get(body.ledgerUnitId);
      const entry = b?.get(machineId);
      if (entry && entry.epoch === body.epoch && entry.token === body.token) b.delete(machineId);
      return res;
    }

    if (okTrue) {
      if (op === 'renew') {
        assert.equal(uAfter?.state, 'running', `renew ok:true 后单元为 running: ${tag}`);
        assert.equal(uAfter.owner, machineId, `renew ok:true 后 owner 为调用机: ${tag}`);
        assert.equal(uAfter.grant?.sessionId, body.sessionId, `renew ok:true grant.sessionId 匹配: ${tag}`);
        assert.ok(uAfter.grant.expiresAtMs > fakeNow, `renew ok:true 后租约未过期: ${tag}`);
        const b = believed.get(body.ledgerUnitId);
        for (const [mid, entry] of [...b.entries()]) {
          if (mid !== machineId && entry.epoch <= uAfter.epoch) b.delete(mid);
        }
        b.set(machineId, { epoch: body.epoch, token: body.token, sessionId: body.sessionId });
        knownGrantsByMachine[machineId].set(body.ledgerUnitId, { ledgerUnitId: body.ledgerUnitId, token: body.token, epoch: body.epoch, attempt: body.attempt, sessionId: body.sessionId, machineId });
        if (stats) stats.renewOk += 1;
      } else if (res.duplicate === true) {
        assert.equal(uAfter.lastCompleted?.machineId, machineId, `duplicate done 必须属于同一已完成机器: ${tag}`);
        assert.equal(uAfter.lastCompleted?.epoch, body.epoch, `duplicate done 必须属于同一 epoch: ${tag}`);
        assert.deepEqual(uAfter.result, snapBefore.result, `duplicate done 不改变已结算结果: ${tag}`);
        believed.get(body.ledgerUnitId)?.delete(machineId);
        if (stats) stats.doneDuplicate += 1;
      } else {
        assert.equal(uAfter.grant, null, `非 duplicate done ok:true 后 grant 已结清: ${tag}`);
        assert.ok(['passed', 'failed', 'blocked', 'pending'].includes(uAfter.state), `done ok:true 后状态合法: ${tag} state=${uAfter.state}`);
        assert.equal(uAfter.lastCompleted?.machineId, machineId, `done 结算归属机器正确: ${tag}`);
        assert.equal(uAfter.lastCompleted?.epoch, body.epoch, `done 结算 epoch 正确: ${tag}`);
        believed.delete(body.ledgerUnitId);
        lastDoneOk = { machineId, body: { ...body, result: { ...body.result } } };
        if (stats) stats.doneOk += 1;
      }
    } else {
      // 返回 ok:false（例如授权已过期、非 owner、未 started 的非 infra 完成等）：本机对应旧信念若已失效则移除
      const b = believed.get(body.ledgerUnitId);
      const entry = b?.get(machineId);
      if (entry && entry.epoch === body.epoch && entry.token === body.token && op === 'renew') b.delete(machineId);
    }
    void step;
    return res;
  };

  try {
    for (const m of LEDGER_MACHINES) {
      await hub.handle(m, 'health', { sessionId: LEDGER_SESSIONS[m], cpuPercent: 10, busy: false });
    }
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const machineId = LEDGER_MACHINES[step.machineIndex ?? 0];
      const sessionId = LEDGER_SESSIONS[machineId];

      if (step.type === 'health') {
        const dirCmp = step.tieFlip ? 1 : -1;
        const ordered = [...LEDGER_MACHINES].sort((a, b) => ((hub.ledger.getMachine(a)?.snapshotAt ?? 0) - (hub.ledger.getMachine(b)?.snapshotAt ?? 0)) || ((a < b ? -1 : 1) * dirCmp));
        const targetM = ordered[(step.machineIndex ?? 0) % 2];
        const r = await hub.handle(targetM, 'health', { sessionId: LEDGER_SESSIONS[targetM], cpuPercent: 10, busy: step.busy });
        assert.equal(r.ok, true, `health 合法输入返回 ok:true: step ${i}`);
      } else if (step.type === 'pull') {
        const dirCmp = step.tieFlip ? 1 : -1;
        const ordered = [...LEDGER_MACHINES].sort((a, b) => {
          const ma = hub.ledger.getMachine(a);
          const mb = hub.ledger.getMachine(b);
          const loadA = (ma?.running.length ?? 0) + (ma?.reserved.length ?? 0);
          const loadB = (mb?.running.length ?? 0) + (mb?.reserved.length ?? 0);
          return (loadA - loadB) || ((a < b ? -1 : 1) * dirCmp);
        });
        const targetM = ordered[(step.machineIndex ?? 0) % 2]; // 按 PRNG 索引挑最闲机或另一台
        const targetSid = LEDGER_SESSIONS[targetM];
        // 真实 agent 每拍领活前先上报心跳快照（pull 消费 m.snapshot.freeSlots / snapshotAt 新鲜度）
        const hb = await hub.handle(targetM, 'health', { sessionId: targetSid, cpuPercent: 10, busy: false });
        assert.equal(hb.ok, true, `pull 前心跳返回 ok:true: step ${i}`);
        const r = await hub.handle(targetM, 'pull', { sessionId: targetSid });
        assert.equal(r.ok, true, `pull 返回 ok:true: step ${i}`);
        const offers = Array.isArray(r.offers) ? r.offers : (r.offer ? [r.offer] : []);
        for (const o of offers) {
          assert.equal(typeof o.token, 'string');
          assert.ok(unitIds.includes(o.ledgerUnitId));
          assert.ok(Number.isInteger(o.epoch) && Number.isInteger(o.attempt));
        }
        noteBelievedFromPull(targetM, offers);
        if (stats) {
          stats.offersReceived += offers.length;
          stats.offersByM[targetM] = (stats.offersByM[targetM] || 0) + offers.length;
          stats.pullTotal = (stats.pullTotal || 0) + 1;
        }
      } else if (step.type === 'accept') {
        // 解析目标持有者：reserved 模式下从真实 reserved 单元中选其持有机器；random 模式下随机选机器
        const pairs = [];
        for (const m of LEDGER_MACHINES) for (const uid of (hub.ledger.getMachine(m)?.reserved ?? [])) pairs.push({ m, uid });
        let targetM = LEDGER_MACHINES[step.targetSelector % 2];
        let cred = null;
        if (step.targetMode === 'reserved' && pairs.length > 0) {
          const p = pairs[step.targetSelector % pairs.length];
          targetM = p.m;
          const uNow = hub.ledger.getUnit(p.uid);
          const currentOffers = offersByMachine[targetM].filter((o) => o.ledgerUnitId === p.uid && o.epoch === uNow.epoch);
          if (currentOffers.length > 0) cred = currentOffers[currentOffers.length - 1];
        }
        const list = offersByMachine[targetM];
        if (!cred && list.length > 0) cred = list[step.credSelector % list.length];
        if (!cred) {
          // 目标机尚无历史 offer 时，用全局任意历史 offer 在 targetM 上尝试（覆盖跨机/过期 accept 拒绝）
          const allOffers = [...offersByMachine.m1, ...offersByMachine.m2];
          if (allOffers.length > 0) cred = allOffers[step.credSelector % allOffers.length];
        }
        if (cred) {
          const body = applyCredVariant(step, { ...cred, sessionId: LEDGER_SESSIONS[targetM] });
          let res = null;
          try { res = await hub.handle(targetM, 'accept', body); } catch (error) {
            if (error?.status !== 400 && error?.name !== 'SchedulerPolicyError') throw error;
          }
          if (res?.ok === true) {
            const u = hub.ledger.getUnit(body.ledgerUnitId);
            assert.equal(u.state, 'running', 'accept ok:true 后单元 running');
            assert.equal(u.owner, targetM, 'accept ok:true 后 owner 为接受机器');
            assert.equal(u.epoch, body.epoch, 'accept ok:true epoch 匹配');
            assert.equal(u.tokenDigest, sha256Hex(body.token), 'accept ok:true token 匹配');
            believed.set(body.ledgerUnitId, new Map([[targetM, { epoch: u.epoch, token: body.token, sessionId: LEDGER_SESSIONS[targetM] }]]));
            const rec = { ledgerUnitId: u.unitId, token: body.token, epoch: u.epoch, attempt: u.attempt, sessionId: LEDGER_SESSIONS[targetM], machineId: targetM };
            knownGrantsByMachine[targetM].set(u.unitId, rec);
            credHistoryByUnit.get(u.unitId).push(rec);
            // accept 成功后立即上报 started（与真实 agent 一致，使 done {code:0} 可走通到 passed）
            const sres = await hub.handle(targetM, 'started', { ...body, pid: 4000 + unitIndexOf(u.unitId) });
            assert.equal(sres.ok, true, 'accept 后紧接着 started 成功');
            if (stats) stats.acceptOk += 1;
          } else if (stats) {
            stats.acceptRejected += 1;
          }
        } else if (stats) {
          stats.acceptSkipped += 1;
        }
      } else if (step.type === 'renew' || step.type === 'done') {
        // 状态跟随（follow）锁定真实 running 授权持有者；非 follow 混合随机目标与跨机/非法凭证干扰
        const runningPairs = [];
        for (const m of LEDGER_MACHINES) {
          const ms = hub.ledger.getMachine(m);
          if (!ms) continue;
          for (const uid of ms.running) runningPairs.push({ m, uid });
        }
        const pool = step.targetMode === 'running' ? runningPairs : [];
        let targetM = LEDGER_MACHINES[step.machineIndex];
        let uid;
        if (pool.length > 0) {
          const p = pool[step.targetSelector % pool.length];
          targetM = p.m;
          uid = p.uid;
        } else {
          uid = unitIds[step.unitSelector % unitIds.length];
        }
        const targetSession = LEDGER_SESSIONS[targetM];
        const mine = knownGrantsByMachine[targetM].get(uid) ?? null;
        const history = credHistoryByUnit.get(uid);
        const fallbackCred = history.length > 0
          ? history[step.credSelector % history.length]
          : { ledgerUnitId: uid, token: 'no-prior-token', epoch: 1, attempt: 1 };
        const baseCred = mine ?? fallbackCred;
        const body = applyCredVariant(step, { ...baseCred, ledgerUnitId: uid, sessionId: targetSession });
        if (step.type === 'done') body.result = { code: 0, durationMs: 10 };
        await renewOrDone(step.type, targetM, body, step);
      } else if (step.type === 'repeatDone') {
        if (lastDoneOk) {
          const { machineId: doneM, body: doneBody } = lastDoneOk;
          const uBefore = hub.ledger.getUnit(doneBody.ledgerUnitId);
          const resultBefore = structuredClone(uBefore.result);
          const res = await hub.handle(doneM, 'done', doneBody);
          assert.equal(res?.ok, true, `同一授权重复 done 必须幂等 ok:true: step ${i}`);
          assert.equal(res?.duplicate, true, `同一授权重复 done 必须返回 duplicate:true: step ${i}`);
          assert.equal(uBefore.state, 'passed', `passed 单元重复 done 后保持 passed: step ${i}`);
          assert.deepEqual(uBefore.result, resultBefore, `passed 单元重复 done 不改变 result: step ${i}`);
          if (stats) stats.explicitRepeatDone += 1;
        }
      } else if (step.type === 'started') {
        const mState = hub.ledger.getMachine(machineId);
        const activeUids = mState ? mState.running : [];
        const uid = activeUids.length > 0 && step.credSelector % 4 !== 0
          ? activeUids[step.credSelector % activeUids.length]
          : null;
        const g = uid ? knownGrantsByMachine[machineId].get(uid) : [...knownGrantsByMachine[machineId].values()][step.credSelector % Math.max(1, knownGrantsByMachine[machineId].size)];
        if (g) await hub.handle(machineId, 'started', { ...g, pid: 4000 + unitIndexOf(g.ledgerUnitId) });
      } else if (step.type === 'advance') {
        fakeNow += step.ms;
      }

      checkLedgerInvariants(i, step);
    }
  } finally {
    try { hub.close(); } catch { /* ignore */ }
  }
}

test('P3 账本租约单持有者、错误 token/epoch/sessionId 拒绝与 passed 结果不可覆盖（60 组）', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'xw-prop-p3-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const stats = {
    offersReceived: 0, offersByM: {}, pullTotal: 0, acceptOk: 0, acceptRejected: 0, acceptSkipped: 0, renewOk: 0, renewRejected: 0,
    doneOk: 0, doneRejected: 0, doneDuplicate: 0, explicitRepeatDone: 0, passedUnitObservations: 0,
  };

  await runSequenceProperty({
    group: 'P3-ledger-lease',
    salt: 0x50330003,
    numRuns: 60,
    genInput: genLedgerInput,
    stats,
    execInput: (input, s) => execLedgerInput(input, rootDir, s),
  });

  // 非空泛性检查：确认租约建立、续约、结算、幂等与拒绝路径均真实触发
  console.log(`[P3-ledger-lease] stats=${JSON.stringify(stats)}`);
  assert.ok(stats.offersReceived >= 50, `P3 非空泛性 offersReceived=${stats.offersReceived}`);
  assert.ok(stats.acceptOk >= 30, `P3 非空泛性 acceptOk=${stats.acceptOk}`);
  assert.ok(stats.renewOk >= 15, `P3 非空泛性 renewOk=${stats.renewOk}`);
  assert.ok(stats.doneOk >= 10, `P3 非空泛性 doneOk=${stats.doneOk}`);
  assert.ok(stats.explicitRepeatDone + stats.doneDuplicate >= 4, `P3 非空泛性 repeatDone=${stats.explicitRepeatDone + stats.doneDuplicate}`);
  assert.ok(stats.renewRejected + stats.doneRejected >= 40, `P3 非空泛性 rejected=${stats.renewRejected + stats.doneRejected}`);
});
