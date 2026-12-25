// Docker and source archives can build with just game-client/ and its locked dependencies.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const coordinated = new URL('../../tools/testing/command.mjs', import.meta.url);
const cwd = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const commands = existsSync(coordinated) && existsSync(new URL('../../.git', import.meta.url))
  ? [[fileURLToPath(coordinated), 'game-build', ...args]]
  : [
    ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.json'],
    ['node_modules/vite/bin/vite.js', 'build'],
    ['scripts/build-sw.mjs', ...args],
  ];

for (const command of commands) {
  const result = spawnSync(process.execPath, command, { cwd, stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    break;
  }
}
