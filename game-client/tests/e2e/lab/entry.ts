/**
 * 动作实验室测试宿主的入口（60 号 §4 / §6：在真实浏览器里按固定相位采集生产 Motion Lab 的真实渲染）。
 *
 * 做的事和 `game-client/src/main.ts` 里 `?motionLab=1` 那一段完全一样：挂真实的 `mountMotionLab`，内容按同一份
 * `loadContentFromNetwork` 加载——不写游戏存档、不另起动画引擎、不做第二份实验室。区别只有两处：
 * 1. 内容从上一级目录加载：本页面挂在 <游戏根>lab/ 下，content/*.json 和 assets/manifest.json 在游戏 dist 根
 *    （根目录部署是 /lab/ → /，子路径部署是 /xiaowang/lab/ → /xiaowang/），所以 base 取 `../`；
 * 2. 多了一个就绪信号：`<html data-lab="ready">`（采集脚本等它，不靠猜时间）和一条可见的错误行
 *    （内容加载失败时写出来，同时 console.error，端到端的零错误断言会抓到）。
 *
 * 样式：四向（宠物三向）视图靠样式表只露出当前朝向（.dir-view / .pet-view-* 的 display 规则），采集桥读关节前
 * 也按真实计算出的 display 过滤；所以这里必须引入游戏的 base.css 和 scenes.css，否则看到的、读到的都不是游戏里那一份。
 */
import '../../../src/styles/base.css';
import '../../../src/styles/scenes.css';
import { loadContentFromNetwork } from '../../../src/core/content';
import { bindFashionSamples } from '../../dynamic-visual/scenarios/fashionSamples';
import { mountMotionLab } from '../../../src/ui/scene/movement/motionLab';

const app = document.getElementById('app') as HTMLElement;
const status = document.getElementById('lab-status') as HTMLElement;

function fail(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  document.documentElement.dataset.lab = 'error';
  status.textContent = `动作实验室内容加载失败：${message}`;
  console.error(status.textContent);
}

async function boot(): Promise<void> {
  try {
    const base = new URL('../', window.location.href).href;
    const content = await loadContentFromNetwork(base);
    bindFashionSamples(content);
    mountMotionLab(app, content);
    // 线上 GM 专属 /lab/（build:public 公开构建）直接切成 Pixi 2.5D 打开，打开即是新 Pixi 效果。
    // E2E / 本地 game-lab-build 的 dist-lab 不带 VITE_PUBLIC_BUILD=1，仍保持 2D SVG（默认），不影响动态视觉采集。
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    if (env?.VITE_PUBLIC_BUILD === '1') {
      const bridge = (window as unknown as { motionLabPixi?: { setRenderMode: (mode: string) => Promise<unknown> } }).motionLabPixi;
      await bridge?.setRenderMode('Pixi 2.5D');
    }
    document.documentElement.dataset.lab = 'ready';
  } catch (error) {
    fail(error);
  }
}

void boot();
