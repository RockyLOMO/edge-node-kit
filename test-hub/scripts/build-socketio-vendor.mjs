#!/usr/bin/env node
/**
 * 可复现构建 TestHub Socket.IO 自包含 ESM vendor 包（testhub/vendor/socketio-server.mjs 与 socketio-client.mjs）。
 *
 * 为什么在隔离临时目录安装而不是写根 package.json / package-lock.json：
 * - checkout.mjs 的 linkNodeModules 只在种子仓与目标 SHA 的 package-lock.json 完全一致时复用 node_modules；
 *   若平台分支改了根 lockfile，云 GA runner 或物理机就无法复用种子 node_modules。
 * - 固定版本号安装到临时目录后用 esbuild 打成单文件 ESM 提交进 testhub/vendor/，SSH 部署 tar 零 npm install、
 *   物理机（Windows）与 GA runner（Ubuntu）都是同一份预构建代码，且 lockfile 保持不动。
 *
 * 用法：node testhub/scripts/build-socketio-vendor.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOCKET_IO_VERSION = '4.8.4';
export const SOCKET_IO_CLIENT_VERSION = '4.8.4';
export const ESBUILD_VERSION = '0.25.12';

const here = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.resolve(here, '..', 'vendor');

async function buildInDir(workDir, outDir) {
  const pkg = {
    name: 'testhub-socketio-vendor-build',
    private: true,
    version: '1.0.0',
    dependencies: {
      'socket.io': SOCKET_IO_VERSION,
      'socket.io-client': SOCKET_IO_CLIENT_VERSION,
      esbuild: ESBUILD_VERSION,
    },
  };
  writeFileSync(path.join(workDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: workDir,
    stdio: 'pipe',
    shell: process.platform === 'win32',
    timeout: 180_000,
  });
  const licensePkgs = [
    'socket.io', 'engine.io', 'socket.io-adapter', 'socket.io-parser', 'engine.io-parser',
    'ws', 'debug', 'ms', 'negotiator', 'mime-db', 'mime-types', 'vary',
    'socket.io-client', 'engine.io-client', 'xmlhttprequest-ssl', 'yeast', 'cookie',
  ];
  const licenses = [];
  for (const name of licensePkgs) {
    for (const fname of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
      const lp = path.join(workDir, 'node_modules', name, fname);
      if (existsSync(lp)) {
        licenses.push(`--- ${name} (${fname}) ---\n` + readFileSync(lp, 'utf8'));
        break;
      }
    }
  }
  const licenseBlock = licenses.join('\n\n');

  const footerJs = '\n/*\n' + licenseBlock.replace(/\*\//g, '*\\/') + '\n*/\n';
  const runnerFile = path.join(workDir, 'run-esbuild.mjs');
  writeFileSync(runnerFile, `
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(path.join(workDir, 'package.json'))});
const esbuild = require('esbuild');
const banner = "import { createRequire as __testhubCreateRequire } from 'node:module';\\nconst require = __testhubCreateRequire(import.meta.url);\\n";
const footer = ${JSON.stringify(footerJs)};
const common = {
  bundle: true, platform: 'node', format: 'esm', target: 'node20',
  legalComments: 'eof', minify: true, banner: { js: banner }, footer: { js: footer }, logLevel: 'warning',
};
await esbuild.build({
  ...common,
  stdin: { contents: "export { Server } from 'socket.io';", resolveDir: ${JSON.stringify(workDir)}, loader: 'js' },
  external: ['bufferutil', 'utf-8-validate'],
  outfile: ${JSON.stringify(path.join(outDir, 'socketio-server.mjs'))},
});
await esbuild.build({
  ...common,
  stdin: { contents: "export { io, io as default } from 'socket.io-client';", resolveDir: ${JSON.stringify(workDir)}, loader: 'js' },
  external: ['bufferutil', 'utf-8-validate'],
  outfile: ${JSON.stringify(path.join(outDir, 'socketio-client.mjs'))},
});
console.log('socket.io vendor bundles built to ' + ${JSON.stringify(outDir)});
`, 'utf8');
  execFileSync(process.execPath, [runnerFile], { stdio: 'inherit', timeout: 120_000 });
}

export async function buildSocketIoVendor(outDir = vendorDir) {
  mkdirSync(outDir, { recursive: true });
  const tmp = mkdtempSync(path.join(tmpdir(), 'testhub-sio-vendor-'));
  try {
    await buildInDir(tmp, outDir);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildSocketIoVendor(process.argv[2] ? path.resolve(process.argv[2]) : vendorDir).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
