import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync, realpathSync } from 'node:fs';
import { access, copyFile, link, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname, homedir, uptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { TASK_SCHEMA_VERSION, migrateTaskRecord } from './task-policy.mjs';

export function git(cwd, args, { optional = false, env } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: env ? { ...process.env, ...env } : process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (optional) return undefined;
    throw new Error(result.stderr.trim() || `git ${args[0]} exited ${result.status}`);
  }
  return result.stdout;
}

export function canonicalPath(path) {
  const absolute = resolve(path).replaceAll('\\', '/');
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export function machineRuntime() {
  const userState = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return resolve(process.env.XIAOWANG_AGENT_RUNTIME || join(userState, 'xiaowang-agent'));
}

/**
 * 仓库在本机的运行时根目录（tasks.json、jobs/、reports/、regressions/ 等），统一放在 machineRuntime()/repos/<hash> 下：
 * 不写进 .git 目录、不在 .worktrees 内，同一仓库的所有 worktree 共享同一运行时根。hash 键用 realpath 规范化，避免短路径/大小写分叉。
 */
export function repoRuntimeForGitDir(gitCommonDir) {
  let p = resolve(String(gitCommonDir));
  try { p = realpathSync.native ? realpathSync.native(p) : realpathSync(p); } catch { /* 目录不存在时退回 resolve */ }
  const key = process.platform === 'win32' ? p.toLowerCase() : p;
  return join(machineRuntime(), 'repos', createHash('sha256').update(key).digest('hex').slice(0, 16));
}

export function repoContext(cwd = process.cwd()) {
  // 一个进程同时取两个值（输出顺序跟参数顺序一致），少起一次 git
  const [root, common] = git(cwd, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir']).trimEnd().split('\n');
  return { root, gitRoot: common, runtime: repoRuntimeForGitDir(common) };
}

/** 主检出的路径：git worktree list 的第一项，和当前 cwd 在主检出还是某个 linked worktree 里无关 */
export function primaryCheckout(cwd = process.cwd()) {
  const raw = git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  const path = raw.split('\0').find(field => field.startsWith('worktree '));
  if (!path) throw new Error('Git did not report a primary worktree');
  return path.slice('worktree '.length);
}

/**
 * 任务工作区的默认根目录：主检出下的 .worktrees（2026-12-21 用户定），可用 XIAOWANG_WORKTREE_ROOT 覆盖。
 * 任务工作区、候选验证的临时工作区和独立副本都收口在这里，.worktrees/ 在仓库的 .gitignore 里。
 * 按主检出算而不是按当前 cwd 算：在任务工作区里调用时得到的也是同一个根目录。
 */
export function defaultWorktreeRoot(cwd = process.cwd()) {
  if (process.env.XIAOWANG_WORKTREE_ROOT) return resolve(process.env.XIAOWANG_WORKTREE_ROOT);
  return join(primaryCheckout(cwd), '.worktrees');
}

export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function retryWindowsSharing(action) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await wait((attempt + 1) * 20);
    }
  }
}

export async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    await retryWindowsSharing(() => rename(temp, path));
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function owner() {
  return {
    pid: process.pid,
    host: hostname(),
    processStartedAt: Math.round(performance.timeOrigin),
  };
}

/** wmic 这条路在本进程里还能不能用：没装、起不来、超时过一次就不再试（新一些的 Windows 上 wmic 已经被移除） */
let wmicUsable = true;

/**
 * 用 wmic 查一个进程的创建时刻（epoch ms）。查不到这个进程、或者 wmic 自己不可用，返回 undefined。
 *
 * 2026-12-18 起排在 PowerShell 前面。这段查询在调度事务的临界区里、每个 pid 每 5 秒一次，排队的进程都在等它：
 * 同一次查询 wmic 约 0.2–0.4 秒；Windows PowerShell 5.1 在本机 0.3 秒，在测试服1 上要 2.2 秒（pwsh 1.2 秒）。
 * 测试服1 上工具自测 7 个文件并行时，一次调度事务能拖十几秒，排队的进程先撞上等待上限。
 * 三种查法给出的时刻一致（2026-12-18 实测，误差在毫秒的小数位以内）。
 */
function wmicCreationDateMs(pid) {
  if (!wmicUsable) return undefined;
  const wmi = spawnSync('wmic', ['process', 'where', `processid=${pid}`, 'get', 'CreationDate', '/value'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (wmi.error) {
    wmicUsable = false;
    return undefined;
  }
  const raw = String(wmi.stdout ?? '');
  // 没有这个进程时 wmic 也是退出码 0、只写一句 No Instance(s) Available.，不算 wmic 坏了
  if (wmi.status !== 0 && !/No Instance/i.test(raw)) {
    wmicUsable = false;
    return undefined;
  }
  // CreationDate=20261215175257.171342+480（末尾是相对 GMT 的分钟偏移）
  const match = /CreationDate=(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-]\d{3})/.exec(raw);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, micro, offset] = match;
  return Date.UTC(+year, +month - 1, +day, +hour, +minute, +second, Math.floor(+micro / 1000)) - Number(offset) * 60_000;
}

/**
 * 现在占着这个 pid 的进程的真实启动时刻（epoch ms）；查不到返回 undefined。
 * 只用来回答「这个 pid 是不是已经被别的进程复用了」。查不到就一律按「确认不了」处理，绝不据此判死。
 */
function measureProcessStartTimeMs(pid) {
  try {
    if (process.platform === 'win32') {
      // 先走 wmic（快 5–6 倍，见 wmicCreationDateMs）；它给不出结果再用 PowerShell
      const created = wmicCreationDateMs(pid);
      if (created !== undefined) return created;
      // StartTime 对别的用户 / 提权的进程会抛，所以整段包在 try 里，拿不到就当查不到
      const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { try { $p.StartTime.ToUniversalTime().ToString('o') } catch { '' } } else { '' }`;
      for (const shell of ['powershell', 'pwsh']) {
        const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
        const parsed = result.error || result.status !== 0 ? NaN : Date.parse(String(result.stdout).trim());
        if (Number.isFinite(parsed)) return parsed;
      }
      // 两个 shell 都给不出结果：按确认不了处理
      return undefined;
    }
    if (process.platform === 'linux') {
      // comm 里可能有空格和括号：从最后一个 ')' 之后数起，剩下第 20 项（0 起）是 starttime（开机以来的时钟滴答，USER_HZ 固定 100）
      const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
      const ticks = Number(fields[19]);
      if (!Number.isFinite(ticks)) return undefined;
      // 用 /proc/stat 的 btime（开机时刻，绝对时间）而不是 Date.now() - uptime()：后者在持有者启动后系统时钟被调整时
      // 会把同一进程的启动时刻整体平移，可能把活着的锁误判成已退出。btime 在开机时定下，不随校时移动。
      const btime = Number(/^btime\s+(\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
      if (Number.isFinite(btime) && btime > 0) return btime * 1000 + ticks * 10;
      return Date.now() - uptime() * 1000 + (ticks / 100) * 1000;
    }
    if (process.platform === 'darwin') {
      // lstart 是绝对启动时刻（1 秒精度），不随 Date.now() / etimes 受校时影响；解析不了再退回 etimes
      const started = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const parsed = started.error || started.status !== 0 ? NaN : Date.parse(String(started.stdout).trim());
      if (Number.isFinite(parsed)) return parsed;
      const result = spawnSync('ps', ['-o', 'etimes=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const seconds = result.error || result.status !== 0 ? NaN : Number(String(result.stdout).trim());
      return Number.isFinite(seconds) ? Date.now() - seconds * 1000 : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** 成功测得的启动时刻缓存 5 秒；测不到只在 1 秒内记一次失败，不做永久缓存（读取恢复后要能重试）。 */
const PROCESS_START_CACHE_TTL_MS = 5_000;
const PROCESS_START_FAILURE_TTL_MS = 1_000;

/**
 * pid 复用判定。锁 / 租约 / 队列项里记着持有者自己的启动时刻（owner() 的 processStartedAt）。
 * 现在占着这个 pid 的进程如果比记录的晚启动，原来的持有者一定已经退出：pid 被别的进程复用了。
 *
 * 2026-12-15 的现场：scheduler.lock 的持有者（上一轮被结束的 agent 进程）早已退出，pid 被 ApplicationFrameHost.exe 复用，
 * 旧规则只看 `process.kill(pid, 0)` 成不成功，于是这把锁永远判成「还活着」，10 秒后一律报 Transaction lock is blocked，只能人手删。
 *
 * 只在「量到的启动时刻晚于记录的」这一个方向上判死。容忍值只按各平台测量启动时刻的误差取（Windows / Linux 2–2.5 秒、
 * macOS 3 秒：秒级截断与进程初始化延迟），不再假设「60 秒内 pid 不会复用」——快速复用的旧 pid 也能判死、自动收锁；
 * 同时误差范围内的正差（进程创建早于 Node 初始化、时钟读数截断）不会把还活着的持有者误判成已退出。
 * 量不到的启动时刻、记录缺失、或系统校时导致量到的比记录的更早：一律按「还活着或确认不了」处理，活锁永不自动删除。
 * 各平台量到的都是绝对启动时刻（Windows StartTime/CreationDate、Linux btime+ticks、macOS lstart），不依赖 Date.now() 与 uptime 的差。
 */
const reusedPidToleranceMs = process.platform === 'darwin' ? 3_000 : process.platform === 'win32' ? 2_000 : 2_500;

export function createOwnerIdentityProbe({
  measure = measureProcessStartTimeMs,
  monotonicNow = () => performance.now(),
  ttlMs = PROCESS_START_CACHE_TTL_MS,
  failureTtlMs = PROCESS_START_FAILURE_TTL_MS,
} = {}) {
  const cache = new Map();
  /**
   * 同一个 pid 的启动时刻只缓存一个有界时间（原先按 PID 永久缓存：PID 被复用后仍拿旧进程的启动时刻，
   * 锁永远判成还活着；读取失败缓存成 undefined 也永久挡住重试）。
   * - 成功 / 失败分别按 ttlMs / failureTtlMs 过期；读取失败不长期缓存，过期后下一次调用重新测量。
   * - 缓存年龄用单调时钟计时：系统时间前后调不会让缓存永不过期或提前失效；测量值本身是绝对启动时刻，
   *   与持有者记录的 processStartedAt 同口径，时间调早（量到的比记录早）只按确认不了处理，不误杀活锁。
   * - fresh = 锁回收前绕过缓存重新确认现在占着该 pid 的进程身份。
   */
  function processStartTimeMs(pid, { fresh = false } = {}) {
    const now = monotonicNow();
    if (!fresh) {
      const entry = cache.get(pid);
      if (entry) {
        const age = now - entry.measuredAt;
        const ttl = entry.value === undefined ? failureTtlMs : ttlMs;
        if (age >= 0 && age < ttl) return entry.value;
      }
    }
    const measured = measure(pid);
    const value = Number.isFinite(measured) ? measured : undefined;
    cache.set(pid, { value, measuredAt: now });
    return value;
  }

  function holderExitedByPidReuse(record, { fresh = false } = {}) {
    const recorded = record.processStartedAt;
    if (!Number.isFinite(recorded) || recorded <= 0) return false;
    const measured = record.pid === process.pid ? Math.round(performance.timeOrigin) : processStartTimeMs(record.pid, { fresh });
    return measured !== undefined && measured - recorded > reusedPidToleranceMs;
  }

  /**
   * dead = 确认那个持有者已经退出（pid 不在了，或者 pid 还在但已经被别的进程复用）；
   * live-or-reused = 进程还在，并且没有证据说明它不是记录里的那一个；
   * unknown = 确认不了（别的机器的、没有 pid、没权限问）。
   */
  function ownerStatus(record, { fresh = false } = {}) {
    if (record.host !== hostname() || !Number.isInteger(record.pid) || record.pid <= 0) return 'unknown';
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      return error.code === 'ESRCH' ? 'dead' : 'unknown';
    }
    return holderExitedByPidReuse(record, { fresh }) ? 'dead' : 'live-or-reused';
  }

  return { ownerStatus, holderExitedByPidReuse, clearCache: () => cache.clear() };
}

const defaultOwnerIdentity = createOwnerIdentityProbe();

export function ownerStatus(record, options) {
  return defaultOwnerIdentity.ownerStatus(record, options);
}

export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// 事务很短。持有者还活着（或者确认不了）的锁永远不动：等它自己放开，超时就报阻塞，由人处理。
// 持有者已经退出的锁（上一次被结束的进程留下的，2026-12-14 被结束的 job 之后 agent:deps、候选验证、自测一律报
// 「Transaction lock is blocked」）自动收回，不用人手删。
// 「已经退出」包括 pid 被别的进程复用的情况（2026-12-15：scheduler.lock 的持有者早已退出、pid 被 ApplicationFrameHost.exe 复用，
// 旧规则只看 pid 还在不在，于是这把锁永远收不回）：判定见 ownerStatus / holderExitedByPidReuse，只在量到的启动时刻明显晚于记录时才判死。
//
// 收回是串行化的，而且只删、不挪：
// 1. 要收回的客户端先拿一把只给收回用的互斥锁 <lock>.recover（wx 新建，里面写自己的身份，句柄一直握到临界区结束）。
// 2. 拿到它的那个客户端在临界区里：再读一次锁，持有者的进程确认已退出（ownerStatus === 'dead'）而且 token 和刚才读到的一样，
//    再核对互斥锁还在自己手里（句柄的 nlink 还是 1），才 unlink 这一把锁。锁文件还在的时候别人 wx 建不了新锁；
//    别人没有互斥锁也不能删它。所以这个 unlink 删掉的只可能是那个已退出持有者的文件，不会删到别人刚建的新锁。
// 3. 放开互斥锁。没拿到的客户端照旧循环重试（下一轮要么锁已经没了、wx 直接成功，要么再试一次收回）。
// 以前的做法是把锁 rename 挪走再核对、不对再 link 放回去：挪走的可能是别人刚建的新锁，放回去之前锁文件不在，
// 第三个客户端能 wx 新建成功，两个客户端都以为自己在临界区里（登记表可能丢更新）。现在不再 rename 任何可能属于别人的文件，
// 主锁这一条路上已经没有「删到别人的锁」的窗口。
// 还剩的理论窗口只在「清理交接遗留的互斥锁」这一路上：清理者读到一把互斥锁的持有者已经退出，在读和删之间被挂起很久，
// 期间别的清理者删了它、一个新的回收者拿到了新互斥锁并进了临界区，清理者醒来删掉的是新回收者的互斥锁，再来的客户端
// 就能和它同时进临界区。要同时满足「有回收者被结束留下互斥锁」「清理者在读和删之间被挂起几毫秒」「新回收者恰好在这个
// 空隙里做完拿到互斥锁、读主锁、核对 nlink」才成立；回收者在 unlink 主锁前核对 nlink 就是为了让被清掉的那一个放手。
// Windows 10 上握着句柄的文件被 unlink 后名字立刻释放（POSIX delete 语义），所以不能靠句柄挡住重建，这里不依赖它。
// 只动这一个名字的锁（<name>.lock 和它的 .recover），别的锁、别的文件一概不碰。
const describeLockHolder = (holder, probe = defaultOwnerIdentity) => (holder?.pid ? `pid ${holder.pid}${holder.host ? '@' + holder.host : ''}${holder.acquiredAt ? '，' + holder.acquiredAt + ' 起' : ''}（${probe.ownerStatus(holder)}）` : '读不出持有者');
// 回收临界区只有毫秒级；互斥锁留下超过这个时间就按过期处理
const recoverLockMs = 5_000;
const contendedIdentityProbeMs = 1_000;

/**
 * 回收者自己也可能被结束，留下 <lock>.recover。按它自己的身份判：写的持有者已经退出（再读一次 token 没变才动手），
 * 或者文件是读不出来的 / 超过了期限（临界区只有毫秒级，留了 5 秒以上一定是没人要的）。不递归调用收回逻辑本身。
 */
async function clearAbandonedRecoverLock(gate, probe = defaultOwnerIdentity) {
  const first = await readJson(gate).catch(() => null);
  let expired = false;
  if (!first?.token) {
    // 读不出来：刚建还没写完的会是新的；老的（mtime 超过期限）就是建到一半被结束的
    const age = await stat(gate).then((info) => Date.now() - info.mtimeMs, () => -1);
    if (age < recoverLockMs) return;
    expired = true;
  } else {
    const age = Date.now() - Date.parse(first.createdAt ?? '');
    expired = Number.isFinite(age) && age >= recoverLockMs;
    if (!expired && !(Number.isInteger(first.pid) && probe.ownerStatus(first, { fresh: true }) === 'dead')) return;
  }
  const again = await readJson(gate).catch(() => null);
  if ((again?.token ?? null) !== (first?.token ?? null)) return;
  await unlink(gate).catch(() => {});
}

/**
 * 持有者已经退出的事务锁：拿回收互斥锁，在临界区里再核对一次再删，返回它的身份。
 * 持有者还活着、确认不了、或者别的客户端正在回收（或刚回收完），返回 null，调用方只管循环重试。
 * hooks 只给测试用（在步骤之间插停顿，制造确定的交错），生产调用不传。
 */
async function removeStaleLock(lock, { hooks = {}, probe = defaultOwnerIdentity } = {}) {
  const gate = `${lock}.recover`;
  const me = { ...owner(), token: randomUUID(), createdAt: new Date().toISOString() };
  let handle;
  try {
    handle = await open(gate, 'wx');
  } catch (error) {
    // EEXIST：别的回收者在临界区里；EPERM / EACCES / EBUSY：Windows 上它刚被清掉、还处于 delete-pending。都算「有人在回收」
    if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(error.code)) throw error;
    await clearAbandonedRecoverLock(gate, probe);
    return null;
  }
  try {
    await handle.writeFile(JSON.stringify(me));
    await hooks.afterRecover?.();
    // 临界区：再读一次，持有者确认退出、token 没变才删。别人没有互斥锁删不了它，锁文件在别人也建不了新的，所以删的就是这一把
    const holder = await readJson(lock).catch(() => null);
    // 回收前绕过启动时刻缓存重新确认进程身份：缓存最长 5 秒，期间 PID 可能已被复用；量不到或比记录早就不收
    if (!holder?.token || probe.ownerStatus(holder, { fresh: true }) !== 'dead') return null;
    await hooks.afterRecheck?.();
    // 互斥锁还是自己的吗（没被当成交接遗留清掉）：清掉了就放手，让调用方重试，不和别人同时进临界区
    const links = await handle.stat().then((info) => info.nlink, () => 0);
    if (links === 0) return null;
    await hooks.beforeUnlink?.();
    // 只剩的一种交错：互斥锁自己被当成遗留清掉、另一个回收者同时进了临界区并先删了这把锁——
    // 这时 ENOENT 不是错误，只是这一轮什么都没回收，调用方下一轮照常重试
    const removed = await unlink(lock).then(
      () => true,
      (error) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
    return removed ? holder : null;
  } finally {
    await handle.close().catch(() => {});
    await unlink(gate).catch(() => {});
  }
}

export async function transaction(directory, name, action, { signal, timeoutMs = 10_000, onRecovered = (recovered) => console.error(`recovered a stale transaction lock left by a stopped process: ${recovered.lock}（${describeLockHolder(recovered.holder)}）`), hooks, probe = defaultOwnerIdentity } = {}) {
  await mkdir(directory, { recursive: true });
  const lock = join(directory, `${name}.lock`);
  const start = Date.now();
  const identity = { ...owner(), token: randomUUID(), acquiredAt: new Date().toISOString() };
  const pending = `${lock}.${identity.token}.tmp`;
  let contendedToken;
  let nextIdentityProbeAt;
  let checkedContendedOwner = false;
  try {
    signal?.throwIfAborted();
    await writeFile(pending, JSON.stringify(identity), { flag: 'wx' });
    await hooks?.beforePublish?.();
    for (;;) {
      signal?.throwIfAborted();
      try {
        // 原子发布已经写完的持有者记录。link 在已有锁时失败，不覆盖另一个持有者。
        await link(pending, lock);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // 日常竞争用缓存。持续超过一秒的同一把锁也定期复查，避免缓存掩盖刚发生的 PID 复用。
        // 真正删除前仍须在回收临界区内重新确认身份。
        const observed = await readJson(lock).catch(() => null);
        if (observed?.token !== contendedToken) {
          contendedToken = observed?.token;
          nextIdentityProbeAt = Date.now() + contendedIdentityProbeMs;
          checkedContendedOwner = false;
        }
        let stale = null;
        if (contendedToken && (Date.now() >= nextIdentityProbeAt || (!checkedContendedOwner && probe.ownerStatus(observed) === 'dead'))) {
          stale = await removeStaleLock(lock, { hooks, probe });
          checkedContendedOwner = true;
          nextIdentityProbeAt = Date.now() + contendedIdentityProbeMs;
        }
        if (stale) {
          await onRecovered?.({ lock, holder: stale });
          continue;
        }
        if (Date.now() - start >= timeoutMs) {
          const recovering = await readJson(`${lock}.recover`).catch(() => null);
          const by = recovering?.token ? `; a recovery is in progress by ${describeLockHolder(recovering, probe)}` : '';
          throw new Error(`Transaction lock is blocked: ${lock}; its holder is live or unconfirmed: ${describeLockHolder(observed, probe)}${by}. Stop or wait for that process; only if it is gone remove the lock file by hand`);
        }
        await wait(50, undefined, { signal });
      }
    }
  } finally {
    // 清理临时名字失败时，已发布的锁仍然有效，交给事务末尾释放。
    await retryWindowsSharing(() => unlink(pending)).catch(() => {});
  }
  try {
    return await action();
  } finally {
    if ((await readJson(lock))?.token === identity.token) await retryWindowsSharing(() => unlink(lock));
  }
}

// 注册表路径：传 cwd，或者传已经算好的 repoContext()（省掉重复的 git 调用）
const registryFile = target => join((target?.runtime ? target : repoContext(target)).runtime, 'tasks.json');

// v2 的注册表里不应该再有 v1 记录；出现了一条也按一次迁移处理（先留备份再写）
function needsMigration(registry) {
  return (registry.schemaVersion ?? 1) === 1 ||
    (registry.schemaVersion === TASK_SCHEMA_VERSION && (registry.tasks ?? []).some(task => task.schemaVersion !== TASK_SCHEMA_VERSION));
}

async function migrateRegistry(path) {
  const current = await readJson(path);
  if (current === undefined || !needsMigration(current)) return current;
  // 先留原文件的备份（不在 Git 里），再原子写入迁移结果；中断后重跑只会多一份备份
  const backup = path.replace(/\.json$/, `.v1.${new Date().toISOString().replaceAll(':', '-')}.json`);
  await mkdir(dirname(path), { recursive: true });
  await copyFile(path, backup, constants.COPYFILE_EXCL);
  const migrated = { schemaVersion: TASK_SCHEMA_VERSION, tasks: (current.tasks ?? []).map(migrateTaskRecord) };
  await writeJson(path, migrated);
  return migrated;
}

/**
 * 任务注册表（46 号 §4.1）：读的时候按需把 v1 迁移成 v2，幂等；已是 v2 时不写文件。
 * 迁移要写文件，所以和编辑注册表的写入方共用 tasks 事务锁；已经持有这把锁的调用方传 noLock。
 */
export async function migrateRegistryFile(path, { noLock = false } = {}) {
  const current = await readJson(path);
  if (current === undefined) return { schemaVersion: TASK_SCHEMA_VERSION, tasks: [] };
  if (!needsMigration(current)) return current;
  if (noLock) return migrateRegistry(path);
  return transaction(dirname(path), 'tasks', () => migrateRegistry(path));
}

export function readRegistry(cwd = process.cwd(), { noLock = false } = {}) {
  return migrateRegistryFile(registryFile(cwd), { noLock });
}

/** 只写 v2；别的版本一律拒绝，不让旧工具改坏新注册表 */
export async function writeRegistry(cwd, registry) {
  if (registry.schemaVersion !== TASK_SCHEMA_VERSION) {
    throw new Error(`Refusing to write a task registry with schema ${registry.schemaVersion}; this tool writes v${TASK_SCHEMA_VERSION}`);
  }
  await writeJson(registryFile(cwd), registry);
}
