/**
 * 点地反馈（共用）：目的地高亮圈和点击涟漪只在这里画，场景只给渲染器和坐标，地面标记绝不进入人物上方的 fx 层。
 * 49 号 §3：双击把步行升级为跑时补第二道波纹（.room-run-ripple：晚 0.12 秒、更大一圈、金色）。
 */
import type { Vec2 } from '../../../core/home/roomNav';
import type { SceneRenderer } from '../rendering/sceneRenderer';
import { motionOn } from '../../feedback';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 目的地高亮圈（外圈虚线脉动 + 内圈）：挂载在地面层，用 transform 挪到终点，data-dest-ring 供用例查询 */
export function createDestRing(renderer: SceneRenderer): SVGGElement {
  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('class', 'room-dest-ring');
  g.setAttribute('data-dest-ring', '1');
  g.innerHTML = '<ellipse class="room-dest-ring-outer" cx="0" cy="0" rx="16" ry="6.5"/><ellipse class="room-dest-ring-inner" cx="0" cy="0" rx="8" ry="3.2"/>';
  g.setAttribute('pointer-events', 'none');
  renderer.getLayer('ground-fx')?.appendChild(g);
  return g;
}

/**
 * 画一圈点击涟漪；run = 双击升级为跑，紧跟着第二道更大的波纹。
 * after 用场景自己的延时（场景卸载时一起清掉）；系统或家长关了动效就不画。
 */
export function spawnTapRipple(renderer: SceneRenderer, at: Vec2, after: (ms: number, fn: () => void) => void, run = false): void {
  const layer = renderer.getLayer('ground-fx');
  if (!layer || !motionOn()) return;
  const ring = (cls: string, life: number): void => {
    const el = document.createElementNS(SVG_NS, 'ellipse');
    el.setAttribute('class', cls);
    el.setAttribute('pointer-events', 'none');
    el.setAttribute('cx', at.x.toFixed(1));
    el.setAttribute('cy', at.y.toFixed(1));
    el.setAttribute('rx', '12');
    el.setAttribute('ry', '5');
    layer.appendChild(el);
    after(life, () => el.remove());
  };
  ring('room-tap-ripple', 520);
  if (run) ring('room-tap-ripple room-run-ripple', 800);
}
