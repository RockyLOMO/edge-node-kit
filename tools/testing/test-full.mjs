import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { npmCommand } from './commands.mjs';
import { validateVerificationOptions } from './verify-options.mjs';

try {
  const { values } = parseArgs({ options: { 'allow-full': { type: 'boolean' } } });
  validateVerificationOptions({ level: 'T4', allowFull: values['allow-full'] });
  for (const script of ['test:server', 'test:game']) {
    const result = spawnSync(process.execPath, npmCommand(['run', script]), { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 2;
      break;
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
