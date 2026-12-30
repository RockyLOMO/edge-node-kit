import { afterEach, describe, expect, it, vi } from 'vitest';
import { BufferedSvgLayer } from '../../../src/ui/scene/rendering/bufferedSvgLayer';
import { SceneRenderer } from '../../../src/ui/scene/rendering/sceneRenderer';
import { windowReference } from '../../../src/ui/scene/transit/transitWindows';
import { FakeSvgEl, makeWorldSvg } from '../../fakeSvg';

afterEach(() => {
  vi.restoreAllMocks();
});

function mount() {
  const host = new FakeSvgEl('div');
  const root = makeWorldSvg();
  host.appendChild(root);
  const world = root as unknown as SVGSVGElement;
  const order = [...root.children];
  Object.assign(world.style, {
    overflow: 'hidden', clipPath: '', willChange: '', transform: '', width: '100%', height: '100%', '--wet': '0',
  });
  const original = { ...root.style };
  const stage = { stageW: 1160, stageH: 720 };
  const layer = new BufferedSvgLayer(world, () => stage);
  const renderer = new SceneRenderer({ svg: world, bufferedWorld: layer, cullEnterMargin: 16, cullExitMargin: 40 });
  const attrs = vi.spyOn(world, 'setAttribute');
  const writes = (name = 'viewBox') => attrs.mock.calls.filter(([key]) => key === name).length;
  const camera = (x: number, y: number, width = 580, height = 360) => {
    renderer.setCameraRect({ x, y, width, height }, true);
    renderer.flush();
  };
  return { layer, renderer, root, order, original, host, world, writes, stage, camera };
}

/** Check screen projection through the actual viewBox + CSS shift against the logical camera. */
function checkProjection({ world, stage: { stageW, stageH } }: ReturnType<typeof mount>) {
  const box = (name: string) => world.getAttribute(name)!.split(' ').map(Number);
  const [x, y, w, h] = box('data-camera-rect');
  const [bx, by, bw, bh] = box('viewBox');
  expect(world.style.width).toBe('100%');
  expect(world.style.height).toBe('100%');
  expect(world.style.overflow).toBe('visible');
  expect(world.style.clipPath).toBe('inset(-12.5%) border-box');
  const shift = /^translate3d\((.+)px, (.+)px, 0\)$/.exec(world.style.transform);
  const dx = shift ? Number(shift[1]) : 0;
  const dy = shift ? Number(shift[2]) : 0;
  expect(stageW / 8 - Math.abs(dx)).toBeGreaterThanOrEqual(1);
  expect(stageH / 8 - Math.abs(dy)).toBeGreaterThanOrEqual(1);
  const scale = Math.min(stageW / w, stageH / h);
  const actual = Math.min(stageW / bw, stageH / bh);
  for (const [px, py] of [[x, y], [x + w, y + h], [x + 145.2, y + 48.9]]) {
    expect(dx + stageW / 2 + (px - bx - bw / 2) * actual)
      .toBeCloseTo(stageW / 2 + (px - x - w / 2) * scale, 6);
    expect(dy + stageH / 2 + (py - by - bh / 2) * actual)
      .toBeCloseTo(stageH / 2 + (py - y - h / 2) * scale, 6);
  }
}

describe('有界 SVG 世界视口', () => {
  it('连续 60 帧每帧移动真实镜头，只写一次 viewBox，稳定后利用现有提交归零', () => {
    const fixture = mount();
    const { camera, writes, renderer, world } = fixture;
    camera(900, 540);
    for (let frame = 1; frame <= 60; frame++) {
      camera(900 + frame * .9, 540 + frame * .3);
      checkProjection(fixture);
    }
    expect(writes('data-camera-rect')).toBe(61);
    expect(world.getAttribute('data-camera-rect')).toBe('954.0 558.0 580.0 360.0');
    expect(world.getAttribute('viewBox')).toBe('900.0 540.0 580.0 360.0');
    expect(world.style.transform).toBe('translate3d(-108px, -36px, 0)');
    for (let i = 0; i < 3; ++i) camera(954, 558);
    expect(writes()).toBe(1);
    renderer.flush();
    checkProjection(fixture);
    expect(writes()).toBe(2);
    expect(world.getAttribute('viewBox')).toBe(world.getAttribute('data-camera-rect'));
    expect(world.style.transform).toBe('');
    for (let i = 0; i < 60; ++i) camera(954, 558);
    expect(writes('data-camera-rect')).toBe(61);
    expect(writes()).toBe(2);
    renderer.dispose();
  });

  it('大幅拖动与跨余量边界均同帧重设，世界四角都有屏外采样余量', () => {
    const fixture = mount();
    const { camera, writes, world, renderer } = fixture;
    camera(0, 0);
    camera(71.4, 44.4);
    checkProjection(fixture);
    expect(writes()).toBe(1);
    camera(72, 44.4);
    expect(writes()).toBe(2);
    expect(world.style.transform).toBe('');
    for (const [x, y] of [[0, 4640], [6020, 4640], [6020, 0], [0, 0]]) {
      camera(x, y);
      checkProjection(fixture);
    }
    expect(writes()).toBe(6);
    renderer.dispose();
  });

  it('同一视口等比缩放、旋转、宽高比和世界比例变化后仍按主视口原精度投影', () => {
    const fixture = mount();
    const { stage, camera, renderer } = fixture;
    camera(80, 100);
    camera(110, 120);
    stage.stageW /= 2;
    stage.stageH /= 2;
    camera(110, 120);
    checkProjection(fixture);
    for (const [sw, sh, w, h] of [[1180, 820, 518.048, 360], [820, 1180, 518.048, 360],
      [1300, 700, 520.25, 420.35], [1320, 880, 660, 440], [1180, 820, 518.048, 360]]) {
      stage.stageW = sw;
      stage.stageH = sh;
      camera(325.68, 160.44, w, h);
      checkProjection(fixture);
      camera(292.58, 134.26, w, h);
      checkProjection(fixture);
    }
    renderer.dispose();
  });

  it('镜头在缓冲区内移动时，裁剪即时使用新世界位置，并保留图元及其命中节点', () => {
    const fixture = mount();
    const { renderer, world, camera, writes } = fixture;
    const node = new FakeSvgEl('g') as unknown as SVGGElement;
    renderer.getLayer('y-sorted')!.appendChild(node);
    renderer.adoptStatic('tree', node, { bounds: { x: 628, y: 30, width: 20, height: 30 }, padding: 0 });
    camera(0, 0);
    expect(node.getAttribute('data-offscreen')).toBe('true');
    camera(44, 0);
    expect(node.getAttribute('data-offscreen')).toBeNull();
    expect(renderer.getNode('tree')).toBe(node);
    expect(world.style.transform).toBe('translate3d(-88px, 0px, 0)');
    camera(0, 0);
    expect(node.getAttribute('data-offscreen')).toBe('true');
    expect(world.style.transform).toBe('');
    expect(writes()).toBe(1);
    renderer.dispose();
  });

  it('地面与车窗源保持唯一，覆盖期间只记末帧，重入立即对齐，销毁只还原相机样式', () => {
    const fixture = mount();
    const { camera, layer, renderer, world, host, root, original, writes, order } = fixture;
    const source = renderer.getLayer('environment')!;
    const href = windowReference(source);
    camera(80, 90);
    camera(114, 106);
    renderer.setPresentationActive(false);
    camera(182, 460);
    camera(1322, 1518);
    expect(writes()).toBe(1);
    expect(writes('data-camera-rect')).toBe(2);
    root.style['--wet'] = '0.75';
    renderer.setPresentationActive(true);
    expect(writes()).toBe(2);
    expect(world.getAttribute('data-camera-rect')).toBe('1322.0 1518.0 580.0 360.0');
    checkProjection(fixture);
    camera(1342, 1500);
    expect(renderer.getLayer('environment')).toBe(source);
    expect(windowReference(source)).toBe(href);
    expect(root.children).toEqual(order);
    renderer.dispose();
    layer.dispose();
    layer.project('0 0 580 360');
    expect(world.getAttribute('viewBox')).toBe('1342.0 1500.0 580.0 360.0');
    expect(world.hasAttribute('data-camera-rect')).toBe(false);
    expect(root.style).toEqual({ ...original, '--wet': '0.75' });
    expect(host.children).toEqual([root]);
    expect(root.children).toEqual(order);
  });

  it('重新挂载另一张世界图时释放旧镜头，不影响别的场景直接提交视口', () => {
    const { world, root, original, renderer, camera } = mount();
    camera(120, 100);
    camera(130, 120);
    const other = makeWorldSvg();
    renderer.attachSvg(other as unknown as SVGSVGElement);
    camera(223, 252);
    expect(other.getAttribute('viewBox')).toBe('223.0 252.0 580.0 360.0');
    expect(other.hasAttribute('data-camera-rect')).toBe(false);
    expect(world.hasAttribute('data-camera-rect')).toBe(false);
    expect(root.style).toEqual(original);
    renderer.dispose();
  });
});
