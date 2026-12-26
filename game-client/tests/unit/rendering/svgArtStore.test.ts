import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOWN_BUILDINGS } from '../../../src/core/scene/town/townLayout';
import { townProps } from '../../../src/core/scene/town/townProps';
import { townWindowLandmarks } from '../../../src/ui/scene/bus_company/townWindowScene';
import { SceneRenderer } from '../../../src/ui/scene/rendering/sceneRenderer';
import { windowReference } from '../../../src/ui/scene/transit/transitWindows';
import { FakeSvgEl, makeWorldSvg } from '../../fakeSvg';

afterEach(() => {
  vi.unstubAllGlobals();
});

function mount() {
  vi.stubGlobal('document', { createElementNS: (_ns: string, name: string) => new FakeSvgEl(name) });
  const stage = new FakeSvgEl('div');
  const world = stage.appendChild(makeWorldSvg());
  const sorted = world.querySelector('[data-layer="y-sorted"]')!;
  const renderer = new SceneRenderer({ svg: world as unknown as SVGSVGElement });
  function add(id: string, y: number, park = true) {
    const root = new FakeSvgEl('g');
    root.setAttribute('data-id', id);
    const frame = root.appendChild(new FakeSvgEl('g'));
    const art = frame.appendChild(new FakeSvgEl('g'));
    art.setAttribute('data-art', id);
    const leaf = art.appendChild(new FakeSvgEl('use'));
    const hit = frame.appendChild(new FakeSvgEl('rect'));
    hit.setAttribute('fill', 'transparent');
    const artEl = art as unknown as SVGGElement;
    const visibility = vi.fn();
    renderer.add({
      id, assetId: id, x: 1040, y, sortY: y, visible: true,
      bounds: { offsetX: -30, offsetY: -35, width: 60, height: 35 },
    }, { root: root as unknown as SVGGElement, artEl, parkOffscreen: park }, { onVisibilityChange: visibility });
    return { root, frame, art, artEl, leaf, hit, visibility };
  }
  const camera = (x: number) => {
    renderer.setCameraRect({ x, y: 0, width: 480, height: 360 }, true);
    renderer.flush();
  };
  return { stage, world, sorted, renderer, add, camera };
}

describe('静态实体按镜头挂接原生美术节点', () => {
  it('只有登记过的内容移出主图，热区和排序不动，迟滞内稳定，回屏立即恢复同一画稿和实时状态', () => {
    const { world, stage, sorted, add, camera, renderer } = mount();
    const b = add('b', 160);
    const a = add('a', 110);
    const kept = add('kept', 190, false);
    camera(850);
    const order = [...sorted.children];
    expect(order).toEqual([a.root, b.root, kept.root]);
    camera(0);
    expect(world.querySelectorAll('[data-art]')).toEqual([kept.art]);
    expect(stage.querySelectorAll('[data-scene-art-store]')).toHaveLength(1);
    const depot = stage.querySelector('[data-scene-art-store]')!;
    expect(depot.style.display).toBe('none');
    expect(depot.getAttribute('aria-hidden')).toBe('true');
    expect(depot.querySelector('[data-art="a"]')).toBe(a.art);
    expect(a.art.getAttribute('data-art-owner')).toBe('a');
    expect(kept.art.hasAttribute('data-art-owner')).toBe(false);
    expect(a.frame.children).toEqual([a.hit]);
    expect(renderer.getArtNode('a')).toBe(a.artEl);
    expect(sorted.children).toEqual(order);
    a.leaf.setAttribute('class', 'updated');
    const calls = a.visibility.mock.calls.length;
    camera(410); // 120u outside, still beyond the 96u entry margin.
    expect(a.visibility.mock.calls).toHaveLength(calls);
    camera(440);
    expect(a.frame.children).toEqual([a.art, a.hit]);
    expect(a.art.firstElementChild).toBe(a.leaf);
    expect(a.leaf.getAttribute('class')).toBe('updated');
    camera(410); // same 120u gap stays inside the 144u exit margin.
    expect(a.frame.firstElementChild).toBe(a.art);
    expect(sorted.children).toEqual(order);
    renderer.dispose();
    expect(stage.children).toEqual([world]);
  });

  it('立面和景物的车窗引用跨越主镜头边缘仍解析到一个真实节点，不包含透明热区', () => {
    const { add, stage, world, renderer, camera } = mount();
    const building = 'bld_' + TOWN_BUILDINGS[0].id;
    const lamp = 'prop_' + townProps().byKind('town.street_lamp')[0].id;
    const pairs = [[building, add(building, 120)], [lamp, add(lamp, 130)]] as const;
    const landmarks = townWindowLandmarks(renderer, markup => markup);
    for (const x of [0, 840, 0, 900]) {
      camera(x);
      for (const [id, part] of pairs) {
        const href = windowReference(part.artEl);
        const live = landmarks.find(entry => entry.id === id)!.draw();
        expect(live.innerHTML).toContain(`href="${href}"`);
        expect(live.innerHTML).not.toContain('transparent');
        expect(stage.querySelectorAll('[data-art="' + id + '"]')).toEqual([part.art]);
        expect(part.artEl.getAttribute('data-art-owner')).toBe(id);
        expect(world.querySelectorAll('[data-art="' + id + '"]')).toHaveLength(x ? 1 : 0);
        expect(renderer.getArtNode(id)).toBe(part.artEl);
      }
    }
    renderer.dispose();
  });

  it('移除、重挂、销毁都归还原父节点，防止仓中残留旧世界对象', () => {
    const { world, stage, renderer, add, camera } = mount();
    const removed = add('removed', 20), replaced = add('replaced', 110);
    camera(0);
    renderer.remove('removed', true);
    expect(removed.root.parentNode).toBeNull();
    expect(removed.frame.children).toEqual([removed.art, removed.hit]);
    expect(removed.art.hasAttribute('data-art-owner')).toBe(false);
    expect(removed.root.hasAttribute('data-offscreen')).toBe(false);
    expect(renderer.getArtNode('removed')).toBeNull();
    renderer.attachSvg(makeWorldSvg() as unknown as SVGSVGElement);
    expect(replaced.frame.children).toEqual([replaced.art, replaced.hit]);
    expect(replaced.art.hasAttribute('data-art-owner')).toBe(false);
    expect(renderer.getArtNode('replaced')).toBeNull();
    expect(stage.children).toEqual([world]);
    renderer.dispose();

    const second = mount();
    const parked = second.add('other', 80);
    second.camera(0);
    second.renderer.dispose();
    second.renderer.dispose();
    expect(parked.frame.children).toEqual([parked.art, parked.hit]);
    expect(parked.art.hasAttribute('data-art-owner')).toBe(false);
    expect(parked.root.hasAttribute('data-offscreen')).toBe(false);
    expect(second.stage.children).toEqual([second.world]);
  });

  it('拒绝移出交互根，未配置边界的节点不能登记', () => {
    const { renderer } = mount();
    const root = new FakeSvgEl('g') as unknown as SVGGElement;
    const art = new FakeSvgEl('g') as unknown as SVGGElement;
    const entity = { id: 'bad', assetId: 'bad', x: 0, y: 0, sortY: 0, visible: true };
    expect(() => renderer.add(entity, { root, artEl: art, parkOffscreen: true })).toThrow(/bounds/);
    expect(() => renderer.add({ ...entity, bounds: { offsetX: 0, offsetY: 0, width: 1, height: 1 } },
      { root, artEl: root, parkOffscreen: true })).toThrow(/root/);
    expect(renderer.has('bad')).toBe(false);
    renderer.dispose();
  });
});
