import { afterEach, describe, expect, it, vi } from 'vitest';
import { cartCargoOffsets, renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { PARKED_CART_CARGO, renderParkedCartArt } from '../../../src/renderers/fixtures/marketFixtures';
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';
import { MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { createPetActorNode } from '../../../src/ui/scene/actor/worldActorNode';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();
const { appearance, outfit } = freshSave(content).profile;

/** SVG paints later siblings above earlier siblings, including nested parts. */
function paintsAbove(front: FakeSvgEl, back: FakeSvgEl): boolean {
  for (let branch = front; branch.parentNode; branch = branch.parentNode) {
    const siblings = branch.parentNode.children;
    const other = siblings.find(el => el === back || el.querySelectorAll().includes(back));
    if (other && other !== branch) return siblings.indexOf(branch) > siblings.indexOf(other);
  }
  return false;
}

describe('市场角色贴地道具和表情', () => {
  it.each(['girl', 'boy'] as const)('%s 的四向购物篮和停放点使用实际车篮 SVG 锚点，无需浏览器布局', bodyType => {
    const art = parseFakeSvg(renderCharacter4DirInner({ appearance: { ...appearance, bodyType }, outfit }, content, { prop: 'cart' }));
    const frame = HOME_INDOOR_PROFILE.human;
    const offsets = cartCargoOffsets(bodyType, frame);
    const translation = (part: FakeSvgEl) => {
      const [, x, y] = /translate\(([-.\d]+) ([-.\d]+)\)/.exec(part.getAttribute('transform')!)!;
      return { x: Number(x), y: Number(y) };
    };
    for (const facing of ['up', 'down', 'right', 'left'] as const) {
      const view = art.querySelector(facing === 'right' || facing === 'left' ? '.dir-side-right' : `.dir-${facing}`)!;
      const pivot = translation(view.querySelector('[data-shopping-cart]')!.parentNode!);
      const cargo = translation(view.querySelector('[data-cart-cargo-anchor]')!.parentNode!);
      expect(offsets[facing].x).toBeCloseTo((pivot.x + cargo.x - frame.footX) * frame.scale * (facing === 'left' ? -1 : 1));
      expect(offsets[facing].y).toBeCloseTo((pivot.y + cargo.y - frame.footY) * frame.scale);
    }
    const parked = parseFakeSvg(renderParkedCartArt(), 'g');
    const bay = parked.querySelector('[data-shopping-cart]')!.parentNode!;
    const origin = translation(bay);
    const scale = Number(/scale\(([.\d]+)\)/.exec(bay.getAttribute('transform')!)![1]);
    const cargo = translation(parked.querySelector('[data-cart-cargo-anchor]')!.parentNode!);
    const { at } = MARKET_STATION_LAYOUT.cart_parking;
    expect(PARKED_CART_CARGO.x).toBeCloseTo(at.x + origin.x + cargo.x * scale);
    expect(PARKED_CART_CARGO.y).toBeCloseTo(at.y + origin.y + cargo.y * scale);
  });

  it.each(['cart', 'trolley'] as const)('上推 %s 的人物脚在车前，下推时车在脚前', prop => {
    const art = parseFakeSvg(renderCharacter4DirInner({ appearance, outfit }, content, { prop }));
    const wheels = prop === 'cart' ? '[data-shopping-cart]' : '.prop-trolley';
    const up = art.querySelector('.dir-up')!;
    const down = art.querySelector('.dir-down')!;
    const upFeet = up.querySelectorAll('.rig-foot');
    const downFeet = down.querySelectorAll('.rig-foot');
    expect(upFeet).toHaveLength(2);
    expect(downFeet).toHaveLength(2);
    expect(upFeet.every(foot => paintsAbove(foot, up.querySelector(wheels)!))).toBe(true);
    expect(downFeet.every(foot => paintsAbove(down.querySelector(wheels)!, foot))).toBe(true);
  });

  it('下推购物车的着地点位于人物落脚点前方', () => {
    const down = parseFakeSvg(renderCharacter4DirInner({ appearance, outfit }, content, { prop: 'cart' }))
      .querySelector('.dir-down')!;
    const soles = down.querySelectorAll('.rig-shin').map(shin => Number(shin.dataset.sole?.split(',')[1]));
    const cart = down.querySelector('[data-shopping-cart]')!;
    const wheel = cart.querySelector('circle[r="10"]')!;
    expect(Number(wheel.getAttribute('cy')) + 10).toBeGreaterThan(Math.max(...soles));
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(['cat', 'dog', 'duck', 'rabbit'] as const)('宠物 %s 的世界节点默认以自然睁眼待机', kind => {
    class FakeActorEl extends FakeSvgEl {
      append(...nodes: FakeSvgEl[]) {
        for (const node of nodes) this.appendChild(node);
      }
      set innerHTML(markup: string) {
        for (const child of [...parseFakeSvg(markup, 'g').children]) this.appendChild(child);
      }
    }
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeActorEl(tag) });
    const actor = createPetActorNode(content, { kind }, { content, cls: 'room-pet', assetKey: 'market.pet' });
    const front = (actor.artEl as unknown as FakeSvgEl).querySelector('.pet-view-front')!;
    expect(front.querySelectorAll('circle[cy="48"][r="3.1"]')).toHaveLength(2);
  });
});
