import { describe, expect, it } from 'vitest';
import type { BodyType, Look } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';

/**
 * 56 号遗留缺陷（用户 2026-12-14 第 2 张图）：角色坐着时前臂和手掌搭在身前的腿上，从背后看不应看见手掌。
 *
 * 规则：背面视角里，伸到身前的手臂（连着它的前臂和手掌）必须画在身体之下——标记上即排在
 * `.layer-back-body` 之前，由躯干和裙摆把它整个挡住；垂在身侧的手不受影响。正面和侧面的坐姿不变。
 */
const content = loadContent();

const look = (bodyType: BodyType, patch: Partial<Record<string, string>>): Look =>
  ({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: { ...DEFAULT_OUTFIT, ...patch } }) as Look;

/** 旧连衣裙、旧蓝衬衫：都是任务基线里就有的穿搭（手掌那条用例要在基线上记 RED，只用基线有的物品） */
const LEGACY_OUTFITS: readonly (readonly [string, Partial<Record<string, string>>])[] = [
  ['连衣裙', {}],
  ['蓝衬衫', { dress: 'shirt_blue' }],
];

/** 55 号新服饰：连衣裙、上衣 + 下装、再加外套，男孩女孩都穿 */
const MODERN_OUTFITS: readonly (readonly [string, Partial<Record<string, string>>])[] = [
  ['背带裤', { dress: 'dress_overalls_denim', top: 'top_none', bottom: 'bottom_none', outerwear: 'outerwear_none' }],
  ['T 恤 + 牛仔裤', { dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight', outerwear: 'outerwear_none' }],
  ['连帽衫 + 短裤 + 牛仔外套', { dress: 'dress_none', top: 'top_hoodie_star', bottom: 'bottom_sport_shorts', outerwear: 'outerwear_denim' }],
];

const SEATS = ['椅子', '席地'] as const;
const BODIES = ['girl', 'boy'] as const;

const indexes = (svg: string, pattern: RegExp): number[] => [...svg.matchAll(pattern)].map((m) => m.index);

/** 连着肩、肘、腕的整条手臂：13 宽的圆头描边（腿是矩形，脚在 layer-foot 里，都不会被这条规则选中） */
const ARM_STROKE = /<path d="M\d+(?:\.\d+)? \d+(?:\.\d+)?L[^"]*" stroke="[^"]+" stroke-width="13" stroke-linecap="round"[^>]*\/>/g;

const render = (who: Look, pose: 'stand' | 'sit', facing: 'up' | 'down', floorSit = false): string =>
  renderCharacterSVG(who, content, { facing, pose, floorSit, still: true });

/** 背面：手掌和伸到身前的手臂都要排在「身体之后」这一层里（层在身体之前开始，才挡得住） */
function expectHiddenBehindBody(svg: string, label: string): void {
  const body = svg.indexOf('class="layer-back-body');
  const behind = svg.indexOf('class="layer-behind-body"');
  expect(body, `${label}：背面要有身体图层`).toBeGreaterThan(-1);
  expect(behind, `${label}：伸到身前的手要放进身体之后那一层`).toBeGreaterThan(-1);
  expect(behind, `${label}：这一层排在身体之前`).toBeLessThan(body);
  const hands = indexes(svg, /class="layer-hand"/g);
  expect(hands.length, `${label}：两只手都画（画在身体之下，不是不画）`).toBe(2);
  for (const at of hands) {
    expect(at, `${label}：手掌在身体之后那一层里`).toBeGreaterThan(behind);
    expect(at, `${label}：手掌排在身体之前，才会被躯干和裙摆挡住`).toBeLessThan(body);
  }
  const arms = indexes(svg, ARM_STROKE);
  expect(arms.length, `${label}：两条手臂都画`).toBe(2);
  for (const at of arms) {
    expect(at, `${label}：伸到身前的手臂在身体之后那一层里`).toBeGreaterThan(behind);
    expect(at, `${label}：连到手的前臂排在身体之前`).toBeLessThan(body);
  }
}

describe('坐姿背面不露手掌（56 号遗留）', () => {
  it('坐姿背面：搭在身前的手掌画在身体之下', () => {
    for (const bodyType of BODIES) {
      for (const [label, patch] of LEGACY_OUTFITS) {
        for (const seat of SEATS) {
          const svg = render(look(bodyType, patch), 'sit', 'up', seat === '席地');
          const body = svg.indexOf('class="layer-back-body');
          expect(body, `${bodyType} · ${label} · ${seat}：背面要有身体图层`).toBeGreaterThan(-1);
          const hands = indexes(svg, /class="layer-hand"/g);
          expect(hands.length, `${bodyType} · ${label} · ${seat}：两只手都要画（画在身体之下，不是不画）`).toBe(2);
          for (const at of hands) {
            expect(at, `${bodyType} · ${label} · ${seat}：手掌必须排在身体之前，才会被躯干和裙摆挡住`).toBeLessThan(body);
          }
        }
      }
    }
  });

  it('坐姿背面：连到手的前臂同样画在身体之下', () => {
    for (const bodyType of BODIES) {
      for (const [label, patch] of LEGACY_OUTFITS) {
        for (const seat of SEATS) expectHiddenBehindBody(render(look(bodyType, patch), 'sit', 'up', seat === '席地'), `${bodyType} · ${label} · ${seat}`);
      }
    }
  });

  it('55 号新服饰（连衣裙 / 上衣 + 下装 / 加外套）坐姿背面同样不露手', () => {
    for (const bodyType of BODIES) {
      for (const [label, patch] of MODERN_OUTFITS) {
        for (const seat of SEATS) {
          const svg = render(look(bodyType, patch), 'sit', 'up', seat === '席地');
          expect(svg, `${label}：走 55 号新服饰管线`).toContain('layer-modern-clothing');
          expectHiddenBehindBody(svg, `${bodyType} · ${label} · ${seat}`);
        }
      }
    }
  });

  it('坐姿正面：手掌照常画在身上（搭在腿上可见）', () => {
    for (const bodyType of BODIES) {
      const svg = render(look(bodyType, {}), 'sit', 'down');
      const dress = svg.indexOf('class="layer-dress');
      expect(dress).toBeGreaterThan(-1);
      const hands = indexes(svg, /class="layer-hand"/g);
      expect(hands.length).toBe(2);
      for (const at of hands) expect(at, '正面手掌在身体之上').toBeGreaterThan(dress);
    }
  });

  it('站立背面：垂在身侧的手不走遮挡层（不受坐姿规则影响）', () => {
    for (const bodyType of BODIES) {
      for (const [, patch] of LEGACY_OUTFITS) {
        const svg = render(look(bodyType, patch), 'stand', 'up');
        expect(svg, '垂手站立没有伸到身前的手').not.toContain('layer-behind-body');
        expect(indexes(svg, /class="layer-hand"/g).length, '两只手照常画').toBe(2);
      }
    }
  });
});
