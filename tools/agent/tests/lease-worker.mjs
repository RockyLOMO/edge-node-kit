import { appendFile, existsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { runManaged, withHeavyLease } from '../resources.mjs';

const log = promisify(appendFile);
const [name, trace, gate] = process.argv.slice(2);
await withHeavyLease(async ({ env }) => {
  if (name === 'managed') {
    const code = await runManaged(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, timeoutMs: 6000 });
    process.exitCode = code;
    return;
  }
  if (name === 'crash') {
    const source = `
      const cp = require('node:child_process');
      const p = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
      require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.pid, p.pid]));
      setInterval(() => {}, 1000);
    `;
    const code = await runManaged(process.execPath, ['-e', source, trace], { env });
    process.exitCode = code;
    return;
  }
  await log(trace, name + ':start\n');
  if (gate) while (!existsSync(gate)) await wait(20);
  await log(trace, name + ':end\n');
// 排队上限 2026-12-18 从 15 秒放宽到 45 秒：慢机器上一次调度事务要几秒，15 秒会在「排队 → 紧急任务插队 → 放行」走完之前先到点。
// 只在拿不到租约时才起作用，正常情况下这三步一两秒就走完
}, { taskId: name, priority: name === 'urgent' ? 'urgent' : 'normal', waitLimitMs: 45_000, onQueued: () => {
  writeFileSync(trace + '.' + name + '.queued', '');
} });
