import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * 60 号 §4 / §6 的动作实验室测试宿主（Motion Lab host）的构建配置。
 *
 * 为什么要单独构建：`game-client/src/main.ts` 只在 `import.meta.env.DEV` 下动态加载 `./ui/scene/motionLab`，
 * 正式构建把它替换成 false，整个模块不会进生产包（60 号 §4：生产构建不暴露调试入口）。
 * 端到端服务只发 `game-client/dist`，所以测试宿主要有自己的一份产物：`game-client/dist-lab/`（已 git-ignore，永远不进 `game-client/dist/`）。
 *
 * - root 指向 `tests/e2e/lab/`：入口就是那里的 index.html，产物落在 `dist-lab/index.html`（而不是 `dist-lab/tests/e2e/lab/index.html`）；
 * - `define` 把 `import.meta.env.DEV` 写成 true：lab 的 entry 直接 import 真实的 `mountMotionLab`，
 *   连同它依赖的渲染器 / rig / 步态模块一起按开发期语义编译进来——不是第二份实验室，就是生产那一份；
 * - base './'：资源用相对路径，站点根目录部署（/lab/）和 /xiaowang/ 子路径部署（/xiaowang/lab/）都能直接打开；
 * - publicDir 关掉：内容 JSON 和素材清单不打进 lab 包，页面运行时从上一级（游戏 dist 根）按 main.ts 的方式加载。
 *
 * 用法：`npm run build:lab`（game-client/ 下）；`npm run build` 的最后一步也会带上它（tools/testing/commands.mjs 的 game-build）。
 */
const gameRoot = fileURLToPath(new URL('.', import.meta.url));
const labRoot = fileURLToPath(new URL('./tests/e2e/lab', import.meta.url));

export default defineConfig({
  root: labRoot,
  base: './',
  publicDir: false,
  define: { 'import.meta.env.DEV': 'true' },
  build: {
    outDir: `${gameRoot}dist-lab`,
    emptyOutDir: true,
    target: 'es2020',
    sourcemap: false,
    rolldownOptions: { input: `${labRoot}/index.html` },
  },
});
