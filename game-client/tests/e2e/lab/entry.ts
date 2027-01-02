/** 独立验收宿主。导航和采集共用真实内容与渲染器，不创建账号或读写游戏存档。
 * base.css / scenes.css 决定四向视图的可见性，也是采集桥过滤关节时的依据。
 */
import '../../../src/styles/base.css';
import '../../../src/styles/scenes.css';
import { loadContentFromNetwork, type Content } from '../../../src/core/content';
import { bindFashionSamples } from '../../dynamic-visual/scenarios/fashionSamples';
import { motionLabViewOf, mountMotionLab } from '../../../src/ui/scene/movement/motionLab';
import { labRoute, mountLabHome, mountLabMenu, motionBoy } from './labHome';
import { motionLooks, seatStudies } from './studyLooks';

const app = document.getElementById('app') as HTMLElement;
const status = document.getElementById('lab-status') as HTMLElement;

async function mountPage(content: Content) {
  const query = new URLSearchParams(window.location.search);
  if (query.get('mode') === 'samples') {
    app.dataset.labPage = 'samples';
    return (await import('../../../src/ui/lab/samples/samplesPage')).mountSamplesPage(app, content, { motionLooks, seatStudies });
  }
  const mode = labRoute(query);
  app.dataset.labPage = mode;
  switch (mode) {
    case 'home':
      return mountLabHome(app, content);
    case 'outfits': case 'faces': case 'shoes': case 'icons': case 'seated':
      return (await import('./studies')).mountStudies(app, content, mode);
    case 'compare':
      return (await import('./comparison')).mountComparison(app, content);
  }

  // 自动化直达 capture 时保持原有 DOM 与截图坐标。人工预设只在明确选择时应用。
  const preset = mode === 'motion' || mode === 'pets';
  const initialView = preset ? 'capture' : motionLabViewOf(window.location.search, 'sandbox');
  mountMotionLab(app, content, { initialView });
  if (preset) {
    const lab = (window as unknown as { motionLab: {
      setWho(id: string): void;
      setOutfit(outfit: typeof motionBoy.outfit): void;
    } }).motionLab;
    lab.setWho(mode === 'pets' ? 'cat' : 'boy');
    if (mode === 'motion') lab.setOutfit(motionBoy.outfit);
  }
  if (mode === 'capture' && query.has('look')) (await import('./comparison')).applyComparisonCapture();
  if (mode !== 'capture' || query.get('menu') === '1') mountLabMenu(app);
}

async function boot(): Promise<void> {
  try {
    // 兼容站点根和 /xiaowang/ 子路径部署，内容始终从实验室上级加载。
    const base = new URL('../', window.location.href).href;
    const content = await loadContentFromNetwork(base);
    bindFashionSamples(content);
    await mountPage(content);
    document.documentElement.dataset.lab = 'ready';
  } catch (error) {
    document.documentElement.dataset.lab = 'error';
    status.textContent = `验收实验室加载失败：${error instanceof Error ? error.message : String(error)}`;
    console.error(status.textContent);
  }
}

void boot();
