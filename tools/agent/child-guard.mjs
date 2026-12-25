import { spawn } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { updateManagedJob } from './resources.mjs';
import { owner, readJson } from './state.mjs';

const { token, jobId, command, args, cwd, timeoutMs, cancelFile, groupName, unitId, attempt, sampleIntervalMs } = JSON.parse(process.env.XIAOWANG_MANAGED_COMMAND);
const env = { ...process.env };
delete env.XIAOWANG_MANAGED_COMMAND;

function quoteWindowsArg(arg) {
  return '"' + arg.replace(/(\\*)("|$)/g, (_, slashes, quote) =>
    slashes.repeat(2) + (quote ? '\\"' : '')) + '"';
}

async function stopGroup(pid) {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    if (error.code === 'ESRCH') return;
    throw error;
  }
  await wait(200);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

let stopRequested = false;
let stop;
function cancel() {
  if (stopRequested) return;
  stopRequested = true;
  stop?.();
}
process.on('message', message => { if (message === 'cancel') cancel(); });
process.on('disconnect', cancel);

// For lease-free commands, publish the guard identity before the parent permits any spawn.
function waitForStart() {
  return new Promise(resolve => {
    const start = message => {
      if (message !== 'start') return;
      process.off('message', start);
      resolve();
    };
    stop = () => {
      process.off('message', start);
      resolve();
    };
    process.on('message', start);
    if (!process.connected) cancel();
    if (stopRequested) stop();
    else process.send({ guardOwner: owner() }, error => { if (error) cancel(); });
  });
}

let result;
let knownClean = false;
try {
  if (token) await updateManagedJob(token, jobId, { ...owner(), pending: false });
  else {
    await waitForStart();
    if (stopRequested) throw new Error('Guard cancelled before launch');
  }
  const windows = process.platform === 'win32';
  const script = fileURLToPath(new URL('./job-win.ps1', import.meta.url));
  const executable = windows ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : command;
  const commandArgs = windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, '-Mode', 'Child'] : args;
  if (windows) {
    env.XIAOWANG_JOB_COMMAND = [command, ...args].map(quoteWindowsArg).join(' ');
    env.XIAOWANG_JOB_CANCEL = cancelFile;
    // Only pass a verified existing group name. An empty value must not attach to or create any group.
    if (groupName) env.XIAOWANG_CPU_GROUP = String(groupName);
    else delete env.XIAOWANG_CPU_GROUP;
    env.XIAOWANG_JOB_DONE = cancelFile + '.done';
    if (sampleIntervalMs) env.XIAOWANG_JOB_SAMPLE_INTERVAL_MS = String(sampleIntervalMs);
    else delete env.XIAOWANG_JOB_SAMPLE_INTERVAL_MS;
    if (unitId !== undefined && unitId !== null) env.XIAOWANG_UNIT_ID = String(unitId);
    else delete env.XIAOWANG_UNIT_ID;
    if (attempt !== undefined && attempt !== null) env.XIAOWANG_UNIT_ATTEMPT = String(attempt);
    else delete env.XIAOWANG_UNIT_ATTEMPT;
  }
  const child = spawn(executable, commandArgs, {
    cwd, env, detached: !windows, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
  });
  let stopping = Promise.resolve();
  stop = () => {
    if (windows) stopping = writeFile(cancelFile, '').catch(error => { console.error(error.message); });
    else if (child.pid) stopping = stopGroup(child.pid);
  };
  if (stopRequested) stop();
  const timeout = setTimeout(() => {
    console.error('Managed command exceeded its time limit');
    cancel();
  }, timeoutMs ?? 60 * 60_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal ? 130 : 1)));
    });
    if (!windows && child.pid) await stopGroup(child.pid);
    const metrics = windows ? await readJson(cancelFile + '.done') : undefined;
    knownClean = !windows || !!metrics;
    if (!knownClean) throw new Error('Windows Job Object cleanup is unconfirmed');
    result = { code: stopRequested ? 130 : code, metrics };
  } catch (error) {
    knownClean = !child.pid;
    result = { error: error.message };
  } finally {
    clearTimeout(timeout);
    await stopping;
    if (windows) {
      for (const path of [cancelFile, cancelFile + '.done']) {
        await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    }
  }
} catch (error) {
  result = !token && stopRequested ? { code: 130 } : { error: error.message };
}
if (token && knownClean) {
  try {
    await updateManagedJob(token, jobId, null);
  } catch (error) {
    result = { error: error.message };
  }
}
process.off('disconnect', cancel);
if (process.connected) process.send(result, () => {
  if (process.connected) process.disconnect();
});
