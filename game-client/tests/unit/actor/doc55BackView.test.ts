import { describe, expect, it } from 'vitest';
import type { BodyType, Look } from '../../../src/core/types';
import { renderCharacter4DirInner, renderCharacterSVG } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { HUMAN_GAIT3D_SPECS } from '../../../src/core/scene/movement/humanGait3d';
import { parseFakeSvg, type FakeSvgEl } from '../../fakeSvg';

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

function renderCharacter4DirInnerForTest(outfitPatch: Record<string, string>): string {
  return renderCharacter4DirInner({
    appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
    outfit: { ...DEFAULT_OUTFIT, ...outfitPatch },
  }, content, {});
}


describe('75 号 Review P1：背面手掌镜像层路径判定、线宽同源与动态显隐同步', () => {
  it('背视发长由真实款式决定，短辫有镜像、盘发无镜像均不改变分类', () => {
    for (const [hairStyle, length] of [
      ['hair_short_curls', 'short'], ['hair_boy_short', 'short'], ['hair_asym_short', 'short'],
      ['hair_crop', 'buzz'], ['hair_mini_braid', 'short'], ['hair_single_bun', 'medium'],
      ['hair_straight_bangs', 'long'],
    ]) {
      const root = parseFakeSvg(render(look('girl', { hairStyle }), 'stand', 'up'), 'svg');
      expect(root.querySelector('.layer-back-hair')?.getAttribute('data-hair-length'), hairStyle).toBe(length);
    }
  });

  const mirrorSides = (hairStyle: string, bodyType: 'girl' | 'boy' = 'girl') => {
    const svg = renderCharacterSVG(look(bodyType, { hairStyle }), content, { facing: 'up', still: true });
    const root = parseFakeSvg(svg, 'svg');
    const mirrors = root.querySelectorAll('.layer-back-palm');
    const skinWidths = mirrors.map(m => m.querySelector('[data-back-part="skin"]')?.getAttribute('stroke-width') ?? null);
    const armWidths = root.querySelectorAll('.rig-arm')
      .map(a => a.querySelector('path')?.getAttribute('stroke-width') ?? a.getAttribute('stroke-width') ?? null);
    const bodyAt = svg.indexOf('class="layer-back-body');
    const mirrorsAt = svg.indexOf('class="layer-back-palms"');
    const hairAt = svg.indexOf('class="layer-back-hair"');
    return { sides: mirrors.map(m => m.getAttribute('data-back-palm')).sort(), skinWidths, armWidths, bodyAt, mirrorsAt, hairAt };
  };

  it('男女站姿按后发几何选侧，前臂镜像在衣身和后发之间且线宽与主手臂同源', () => {
    for (const bodyType of ['girl', 'boy'] as const) {
      const expected: Record<string, string[]> = {
        hair_short_curls: [],
        hair_long: ['left', 'right'],
        hair_loose_waves: ['left', 'right'],
        hair_mini_braid: ['left'],
        hair_ribbon_braids: ['left', 'right'],
        hair_double_bow_braid: ['left', 'right'],
        hair_high_side_pony: ['right'],
      };
      for (const [hairStyle, sides] of Object.entries(expected)) {
        const r = mirrorSides(hairStyle, bodyType);
        expect(r.sides, `${bodyType} ${hairStyle} 镜像侧别`).toEqual(sides);
        expect(r.bodyAt).toBeGreaterThan(-1);
        expect(r.hairAt).toBeGreaterThan(r.bodyAt);
        if (sides.length) {
          expect(r.mirrorsAt, `${bodyType} ${hairStyle} 镜像在衣身之上`).toBeGreaterThan(r.bodyAt);
          expect(r.mirrorsAt, `${bodyType} ${hairStyle} 后发遮住小臂和肘端`).toBeLessThan(r.hairAt);
        } else {
          expect(r.mirrorsAt).toBe(-1);
        }
        expect(r.skinWidths.length).toBe(sides.length);
        for (const w of r.skinWidths) {
          expect(w, `${bodyType} ${hairStyle} 镜像线宽`).toBeTruthy();
          expect(r.armWidths.length > 0 && r.armWidths.includes(w)).toBe(true);
        }
      }
    }
  });

  it('dragHand 牵手 / 手势期间镜像隐藏，恢复正常后显隐与当前前臂几何同步且无重影手', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g.document, prevWin = g.window;
    g.document = { documentElement: { dataset: { motion: 'on' } } };
    g.window = { matchMedia: () => ({ matches: false }) };
    try {
      const art = renderCharacter4DirInnerForTest({ hairStyle: 'hair_long' });
      const root = parseFakeSvg('<svg viewBox="0 0 320 400"><g class="room-character is-walking" data-facing="up">' + art + '</g></svg>', 'svg').children[0] as unknown as FakeSvgEl;
      const rig = new ActorGaitRig(root as unknown as Element);
      const viewUp = root.querySelectorAll('.dir-view').find(el => (el.getAttribute('class') ?? '').includes('dir-up'))!;
      const mirrors = () => viewUp.querySelectorAll('.layer-back-palm').map(el => ({
        display: el.getAttribute('display'),
        skinD: el.querySelector('[data-back-part="skin"]')?.getAttribute('d') ?? null,
      }));
      const foreDs = () => viewUp.querySelectorAll('.rig-arm').map(g => g.querySelector('path[data-seg="fore"]')?.getAttribute('d'));
      const spec = HUMAN_GAIT3D_SPECS.walk;
      const state = { kind: 'walk' as const, phase: 0.2, blend: 1, spec, elapsedMs: 200 };

      const original = foreDs();
      rig.apply(state, 'up');
      const idle = mirrors();
      expect(idle.length).toBe(2);
      expect(idle.every(m => m.display !== 'none')).toBe(true);
      for (const m of idle) expect(foreDs()).toContain(m.skinD);

      // 牵手拖拽：两侧镜像全部隐藏，不残留重影手掌
      rig.apply({ ...state, phase: 0.25, dragHand: 'left', pull: 1 }, 'up');
      expect(mirrors().every(m => m.display === 'none')).toBe(true);

      // 恢复普通行走：镜像重新显示且皮肤路径已是当前帧前臂路径（非牵手前旧路径）
      rig.apply({ ...state, phase: 0.31, elapsedMs: 260 }, 'up');
      const after = mirrors();
      expect(after.every(m => m.display !== 'none')).toBe(true);
      for (const m of after) expect(foreDs()).toContain(m.skinD);

      // 挥手动态手势（美术带 gesture: 'wave' 时 view.animated=true）：凡显示出来的镜像都必须与当前前臂 d 完全一致，否则隐藏
      const waveArt = renderCharacter4DirInner({
        appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
        outfit: { ...DEFAULT_OUTFIT, hairStyle: 'hair_long' },
      }, content, { gesture: 'wave' });
      const wRoot = parseFakeSvg('<svg viewBox="0 0 320 400"><g class="room-character is-walking" data-facing="up">' + waveArt + '</g></svg>', 'svg').children[0] as unknown as FakeSvgEl;
      const wRig = new ActorGaitRig(wRoot as unknown as Element);
      const wView = wRoot.querySelectorAll('.dir-view').find(el => (el.getAttribute('class') ?? '').includes('dir-up'))!;
      for (const ph of [0.1, 0.25, 0.4]) {
        wRig.apply({ ...state, phase: ph }, 'up');
        const fore = wView.querySelectorAll('.rig-arm').map(g => g.querySelector('path[data-seg="fore"]')?.getAttribute('d'));
        for (const m of wView.querySelectorAll('.layer-back-palm')) {
          if (m.getAttribute('display') === 'none') continue;
          expect(fore).toContain(m.querySelector('[data-back-part="skin"]')?.getAttribute('d'));
        }
      }

      // 同一批节点中途重绑，不能把上一次摆臂当成下一次的静止造型。
      expect(foreDs()).not.toEqual(original);
      rig.bind();
      rig.apply(null, 'up');
      expect(foreDs()).toEqual(original);
      rig.apply(state, 'up');
      // 权重归零回到静止：恢复静止显示
      rig.apply({ ...state, phase: 0.36, blend: 0 }, 'up');
      expect(foreDs()).toEqual(original);
      expect(mirrors().every(m => m.display !== 'none')).toBe(true);
    } finally {
      if (prevDoc === undefined) delete g.document; else g.document = prevDoc;
      if (prevWin === undefined) delete g.window; else g.window = prevWin;
    }
  });
});
