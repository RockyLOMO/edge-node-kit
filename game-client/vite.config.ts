import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const GAME_ROOT = fileURLToPath(new URL('.', import.meta.url));

function readCommitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', cwd: GAME_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function readMotionSourceDigest(): string {
  const hash = createHash('sha256');
  for (const rel of [
    'src/core/scene/movement/actorMotion.ts',
    'src/core/scene/movement/animalSolver.ts',
    'src/core/scene/movement/upperLimb.ts',
    'src/core/scene/movement/biomechanics.ts',
    'src/core/scene/movement/gait.ts',
    'src/renderers/actor/limbs.ts',
    'src/ui/scene/actor/actorGaitRig.ts',
    'src/ui/scene/actor/animalRig.ts',
  ]) {
    try {
      hash.update(rel).update('\n').update(readFileSync(resolve(GAME_ROOT, rel)));
    } catch {
      hash.update(rel).update(':missing\n');
    }
  }
  return hash.digest('hex').slice(0, 16);
}

// CI 共享音频模式（仅 TestHub/CI 显式设 XW_CI_SHARED_AUDIO=1 时启用；本地与生产构建不受影响）：
// 跳过 Vite 把 2 万+ mp3（约 450MB）复制进 dist/assets/audio，改为在 closeBundle 里：
// 1) 复制 public 下除 assets/audio 外的全部静态文件；2) 把 dist/assets/audio 做成指向 public/assets/audio 的目录链接。
// 后续 build-sw.mjs 与静态服务透过链接读取音频字节照常工作，build-cache 的 builtFiles 也会跳过 assets/audio。
function ciSharedAudioPlugin() {
  const publicDir = resolve(GAME_ROOT, 'public');
  const distDir = resolve(GAME_ROOT, 'dist');
  const audioLink = join(distDir, 'assets', 'audio');
  return {
    name: 'xw-ci-shared-audio',
    apply: 'build' as const,
    closeBundle() {
      cpSync(publicDir, distDir, {
        recursive: true,
        filter: (src: string) => {
          const rel = relative(publicDir, src);
          return rel === '' || !(rel === join('assets', 'audio') || rel.startsWith(join('assets', 'audio') + sep));
        },
      });
      mkdirSync(dirname(audioLink), { recursive: true });
      try {
        const st = lstatSync(audioLink);
        if (st.isSymbolicLink()) unlinkSync(audioLink);
      } catch { /* 不存在 */ }
      if (!existsSync(audioLink)) {
        symlinkSync(resolve(publicDir, 'assets', 'audio'), audioLink, process.platform === 'win32' ? 'junction' : 'dir');
      }
    },
  };
}

// 纯静态部署：相对路径 base + Hash 路由，站点根目录与子路径（如 /xiaowang/）均可直接托管 dist。
export default defineConfig({
  base: './',
  plugins: [
    // 开发服与独立构建共用实验室入口，不把实验室加入正式构建的 HTML 输入。
    {
      name: 'xw-dev-lab',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url ?? '/', 'http://localhost');
          if (url.pathname === '/lab') {
            res.writeHead(302, { Location: '/lab/' + url.search }).end();
            return;
          }
          if (url.pathname === '/lab/' || url.pathname === '/lab/entry.ts') {
            req.url = '/tests/e2e' + url.pathname + (url.pathname === '/lab/' ? 'index.html' : '') + url.search;
          }
          next();
        });
      },
    },
    ...(process.env.XW_CI_SHARED_AUDIO === '1' ? [ciSharedAudioPlugin()] : []),
  ],
  define: {
    __MOTION_COMMIT_SHA__: JSON.stringify(readCommitSha()),
    __MOTION_SOURCE_DIGEST__: JSON.stringify(readMotionSourceDigest()),
  },
  server: {
    // 开发时把同源的 /api 转发给账号与存档服务端（npm run dev:server，默认 127.0.0.1:4180）
    proxy: { '/api': { target: process.env.API_PROXY_TARGET || 'http://127.0.0.1:4180', changeOrigin: false } },
  },
  build: {
    outDir: 'dist',
    copyPublicDir: process.env.XW_CI_SHARED_AUDIO !== '1',
    target: 'es2020',
    sourcemap: false,
    // 语音目录（几千条片段的名单）单独打一个分包，和主包并行加载：主包保持在 500 kB 以下。
    // 目录的实现拆在 src/core/voice/ 里（registry、planner、各场景模块），全部并进同一个分包，不会因为拆分多出网络请求
    rolldownOptions: {
      input: { index: resolve(GAME_ROOT, 'index.html'), gm: resolve(GAME_ROOT, 'gm/index.html') },
      output: { codeSplitting: { groups: [{ name: 'voice-catalog', test: /voice-catalog|core\/voice\// }] } },
    },
  },
  test: {
    maxWorkers: 2,
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
  },
});
