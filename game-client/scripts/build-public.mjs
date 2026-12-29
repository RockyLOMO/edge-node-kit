// 公开构建：按 PUBLIC_BUILD=1 构建，再从 dist 里去掉清单里标了 public: false 的声音包（清单条目和音频文件）。
// 用法：npm run build:public
// 运行时（src/core/release.ts）据此不把这些声音列进菜单、不预加载它们的音频；这里保证产物里根本没有它们。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VOICES } from './voices.mjs';

const root = new URL('../', import.meta.url);
const cwd = fileURLToPath(root);
const dist = new URL('dist/', root);
const excluded = VOICES.filter((voice) => !voice.public).map((voice) => voice.id);

function run(command, args, env = {}) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } });
  if (result.status !== 0) {
    console.error(`${command} ${args.join(' ')} 失败（退出码 ${result.status}）`);
    process.exit(result.status ?? 1);
  }
}

if (!excluded.length) {
  console.log('没有需要排除的声音包，直接按普通构建输出。');
}

run('npm', ['run', 'typecheck']);
// VITE_PUBLIC_BUILD=1：运行时（src/core/release.ts）据此不把 public: false 的声音列进菜单、不预加载它们的音频
run('npx', ['vite', 'build'], { VITE_PUBLIC_BUILD: '1' });
// 公开构建额外构建 Motion Lab 宿主到 dist-lab/（与 dist 平级、不进游戏 dist 主包，也不进 sw.js 预缓存）。
// 发布 tar 带上 game-client/dist-lab，由 game-server 在 /lab/ 与 <BASE_PATH>/lab/ 按 GM 角色鉴权后才发文件；
// VITE_PUBLIC_BUILD=1 让 entry.ts 直接切成 Pixi 2.5D 打开。
run('npx', ['vite', 'build', '--config', 'vite.lab.config.ts'], { VITE_PUBLIC_BUILD: '1' });

const manifestFile = new URL('assets/manifest.json', dist);
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const isExcluded = (assetId) => excluded.some((id) => assetId.startsWith(`voice.${id}.`));
const before = manifest.assets.length;
manifest.voices = (manifest.voices ?? []).filter((voice) => !excluded.includes(voice.id));
manifest.assets = manifest.assets.filter((asset) => !isExcluded(asset.assetId));
writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

for (const id of excluded) rmSync(new URL(`assets/audio/voice/${id}/`, dist), { recursive: true, force: true });

// 自检：产物里不能再有这些声音的任何痕迹
const problems = [];
const after = JSON.parse(readFileSync(manifestFile, 'utf8'));
for (const id of excluded) {
  if (after.voices.some((voice) => voice.id === id)) problems.push(`清单 voices 里还有 ${id}`);
  if (after.assets.some((asset) => isExcluded(asset.assetId))) problems.push(`清单 assets 里还有 ${id} 的条目`);
  if (existsSync(new URL(`assets/audio/voice/${id}/`, dist))) problems.push(`dist 里还有 ${id} 的音频目录`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`公开构建完成：去掉 ${before - after.assets.length} 个音频条目和 ${excluded.length} 套声音（${excluded.join('、') || '无'}），剩余 ${after.assets.length} 个素材条目。`);
// 清单改过了：最后再生成离线外壳，让预缓存清单和版本号对上最终的产物
run('node', ['scripts/build-sw.mjs']);
