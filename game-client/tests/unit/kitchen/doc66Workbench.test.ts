import { describe, expect, it, vi } from 'vitest';
import { svgNode } from '../../../src/ui/dom';
import { FakeSvgEl } from '../../fakeSvg';
import { renderDishSVG, renderKitchenFood } from '../../../src/renderers/kitchen/foodStages';
import { renderFirstPersonHand, type FirstPersonPalette } from '../../../src/renderers/kitchen/hands';
import { kitchenBackground, renderKitchenStation } from '../../../src/renderers/kitchen/stations';
import { kitchenUtensil } from '../../../src/renderers/kitchen/utensils';
import { HOME_DISH_CATALOG, type DishLook } from '../../../../shared/inventory/inventory';
import { KITCHEN_STATIONS, kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';

const look: DishLook = { plate: 2, pieces: 6, mix: 1, browning: 1, water: 1, points: [
  { x: 35, y: 66 }, { x: 50, y: 26 }, { x: 60, y: 45 },
] };
const bare: FirstPersonPalette = { skin: '#b47856', edge: '#674132', light: '#cd9979' };
const covered: FirstPersonPalette = { ...bare, glove: { fill: '#f3bdb5', edge: '#976361', cuff: '#fff1d9' } };

describe('66 号料理台共享 SVG', () => {
  it('所有真实家常菜的成品和取料工位共用目录，不显示未知商品占位', () => {
    expect(HOME_DISH_CATALOG).toHaveLength(21);
    for (const dish of HOME_DISH_CATALOG) {
      expect(kitchenSteps(dish.id)[0]).toBeDefined();
      expect(renderDishSVG(dish.key, look)).not.toMatch(/undefined|NaN|emoji/);
      for (const ingredient of Object.keys(dish.ingredients)) {
        expect(renderKitchenFood(ingredient, 'whole')).toMatch(/<svg/);
      }
    }
  });

  it('作品参数和进食剩余量可见，SVG defs 在同页互不冲突', () => {
    const full = renderDishSVG('tomato_egg', look);
    const partial = renderDishSVG('tomato_egg', look, 1);
    const empty = renderDishSVG('tomato_egg', look, 3);
    const pieces = (svg: string) => (svg.match(/data-k66-plating-piece=/g) ?? []).length;
    expect(pieces(full)).toBe(6);
    expect(pieces(partial)).toBe(4);
    expect(pieces(empty)).toBe(0);
    const ids = [...(full + partial + empty).matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(new Set(ids).size);
    for (const [, id] of full.matchAll(/url\(#([^)]*)\)/g)) expect(full).toContain(`id="${id}"`);
    expect(renderDishSVG('banana_milkshake', look, 3)).not.toContain('fill="url(#dishBody');
  });

  it('成菜在共享盘面上有独立可辨识的主体', () => {
    const subjects = HOME_DISH_CATALOG.map(dish => renderDishSVG(dish.id).match(/data-k66-dish-subject="([^"]+)"/)?.[1]);
    expect(new Set(subjects).size).toBe(21);
    expect(subjects).not.toContain('empty-plate');
    const pancakes = renderDishSVG('sausage_pancake');
    expect(pancakes).toContain('data-k66-pancakes="3"');
    expect(pancakes).toContain('data-k66-plating-piece="sausage"');
    expect(renderDishSVG('tomato_egg')).toContain('data-k66-plating-piece="tomato"');
    expect(renderDishSVG('tomato_egg')).toContain('data-k66-plating-piece="egg"');
    expect(renderDishSVG('steamed_rice')).toContain('data-k66-dish-subject="rice-mound"');
    expect(renderDishSVG('banana_milkshake')).toContain('data-k66-vessel="glass"');
    expect(renderDishSVG('banana_milkshake')).toContain('data-k66-drink-garnish="true"');
  });

  it('改变摆盘位置保留松饼主体和成熟颜色，奶昔装饰也随作品位置变化', () => {
    const left: DishLook = { ...look, points: [{ x: 20, y: 39 }] };
    const right: DishLook = { ...look, points: [{ x: 80, y: 62 }] };
    const leftPlate = renderDishSVG('sausage_pancake', left);
    const rightPlate = renderDishSVG('sausage_pancake', right);
    const transform = (svg: string) => svg.match(/data-k66-plating-piece="sausage" transform="([^"]+)"/)?.[1];
    expect(transform(leftPlate)).toBeTruthy();
    expect(transform(leftPlate)).not.toBe(transform(rightPlate));
    expect(leftPlate).toContain('data-k66-pancakes="3"');
    expect(rightPlate).toContain('data-k66-pancakes="3"');
    expect(leftPlate).toContain('#c58349');
    const cupGarnish = (svg: string) => svg.match(/translate\(([^)]*)\)" data-k66-drink-garnish="true"/)?.[1];
    expect(cupGarnish(renderDishSVG('banana_milkshake', left))).toBeTruthy();
    expect(cupGarnish(renderDishSVG('banana_milkshake', left))).not.toBe(cupGarnish(renderDishSVG('banana_milkshake', right)));
  });

  it('公共 SVG 节点在料理台和野餐的画法中用属性设置数字几何', () => {
    class SvgWithAnimatedLengths extends FakeSvgEl {
      readonly namespaceURI = 'http://www.w3.org/2000/svg';
      get x() { return { baseVal: { value: Number(this.getAttribute('x')) } }; }
      get y() { return { baseVal: { value: Number(this.getAttribute('y')) } }; }
      get width() { return { baseVal: { value: Number(this.getAttribute('width')) } }; }
      get height() { return { baseVal: { value: Number(this.getAttribute('height')) } }; }
    }
    vi.stubGlobal('SVGSVGElement', SvgWithAnimatedLengths);
    vi.stubGlobal('document', {
      createElement: () => {
        const svg = new SvgWithAnimatedLengths('svg');
        svg.setAttribute('class', 'k66-dish-svg');
        return { firstElementChild: svg };
      },
    });
    try {
      for (const geometry of [{ x: 363, y: 210, width: 455, height: 400 }, { x: -18, y: -16, width: 36, height: 32 }]) {
        const svg = svgNode(renderDishSVG('tomato_egg'), { ...geometry, class: 'placed-dish', 'aria-hidden': true });
        expect({
          x: svg.x.baseVal.value, y: svg.y.baseVal.value,
          width: svg.width.baseVal.value, height: svg.height.baseVal.value,
        }).toEqual(geometry);
        expect(svg.getAttribute('class')).toBe('k66-dish-svg placed-dish');
        expect(svg.getAttribute('aria-hidden')).toBe('true');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('左右掌、手套与握位有独立遮挡层', () => {
    for (const side of ['left', 'right'] as const) {
      const open = renderFirstPersonHand('open', side, bare);
      const grip = renderFirstPersonHand('grip', side, covered);
      expect(open.back).toContain(bare.skin);
      expect(open.front).toBe('');
      expect(grip.front).toContain(covered.glove!.fill);
      expect(grip.back).toContain(covered.glove!.cuff);
      expect(grip.gripDepth).toBeGreaterThan(0);
    }
    const knife = kitchenUtensil('knife', 'cut');
    expect(knife.grip).toBe('grip');
    expect(knife.gripOffset[0]).toBeGreaterThan(40);
    expect(kitchenUtensil('hand', 'take').gripOffset).toEqual([0, 0]);
  });

  it('不同工位可独立分层，厨房夜光仍保留台面的焦点', () => {
    const stations = KITCHEN_STATIONS.map(kind => renderKitchenStation(kind));
    expect(stations.every(station => station.back.startsWith('<g'))).toBe(true);
    expect(new Set(stations.map(station => station.back)).size).toBe(stations.length);
    expect(renderKitchenStation('pan', true).back).toContain('data-k66-steam');
    expect(renderKitchenStation('pan', false).back).not.toContain('data-k66-steam');
    expect(kitchenBackground(true)).toContain('#60569b');
    expect(kitchenBackground(false)).toContain('#9edce6');
  });
});

