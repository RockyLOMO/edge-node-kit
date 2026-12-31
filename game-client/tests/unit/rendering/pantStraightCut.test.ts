import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { GAIT_SPECS, type GaitKind } from '../../../src/core/scene/movement/gait';
import { LAB_GAIT_SCALE, STRIDE_ANKLE_HEIGHT } from '../../../src/core/scene/movement/humanGait3d';
import type { BodyType, FacingDir } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { GARMENT_DESIGNS } from '../../../src/renderers/actor/clothingArt';
import { pantLayerD } from '../../../src/renderers/actor/pantArt';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { applyMatrix, fakeSvgGeometryReader } from '../../dynamic-visual/probes/anchors.js';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();

const NEW_BOTTOMS = [
  { id: 'bottom_bermuda_straight', zh: '直筒4分裤', legs: 'long_shorts', price: 10 },
  { id: 'bottom_bermuda_cuff', zh: '卷边4分裤', legs: 'long_shorts', price: 10 },
  { id: 'bottom_straight_cargo', zh: '直筒工装裤', legs: 'pants', price: 14 },
  { id: 'bottom_straight_plaid', zh: '直筒格纹裤', legs: 'pants', price: 14 },
] as const;

interface Pt { readonly x: number; readonly y: number }

function ptsOf(d: string): Pt[] {
  const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const out: Pt[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push({ x: nums[i]!, y: nums[i + 1]! });
  return out;
}

function mount(bottom: string, bodyType: BodyType, facing: FacingDir, shoes?: string): { root: FakeSvgEl; view: FakeSvgEl; toCanvas: (el: FakeSvgEl, p: Pt) => Pt } {
  const base = freshSave(content).profile;
  const svgText = renderCharacterSVG({
    appearance: { ...base.appearance, bodyType },
    outfit: { ...base.outfit, ...EMPTY_SLOT_IDS, top: 'top_plain_star', bottom, shoes: shoes ?? base.outfit.shoes, outerwear: EMPTY_SLOT_IDS.outerwear },
  }, content, { facing, still: true });
  const inner = svgText.match(/<svg[^>]*>([\s\S]*)<\/svg>/)![1]!;
  const dirClass = facing === 'down' ? 'dir-down' : facing === 'up' ? 'dir-up' : facing === 'left' ? 'dir-side dir-side-left' : 'dir-side dir-side-right';
  const root = parseFakeSvg(`<svg viewBox="0 0 320 400" width="320" height="400"><g class="dir-view ${dirClass}">${inner}</g></svg>`, 'svg');
  const reader = fakeSvgGeometryReader(root);
  const view = root.querySelector('.dir-view')!;
  const toCanvas = (el: FakeSvgEl, p: Pt): Pt => {
    const ctm = reader.ctm(el);
    if (!ctm) throw new Error('missing ctm');
    return applyMatrix(ctm, p.x, p.y);
  };
  return { root, view, toCanvas };
}

function isSideView(view: FakeSvgEl): boolean {
  return view.classList.contains('dir-side') || view.classList.contains('dir-side-left');
}

const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
const dot = (a: Pt, b: Pt): number => a.x * b.x + a.y * b.y;

/** 校验外轮廓片平口：两只裤脚角点沿裤腿方向投影相等（平口垂直裤轴），中点落在裤轴延长线上 */
function expectFlatHem(pts: readonly Pt[], a: Pt, b: Pt, tol = 0.35): void {
  const len = dist(a, b) || 1;
  const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
  const alongA = dot({ x: pts[0]!.x - a.x, y: pts[0]!.y - a.y }, u);
  const alongB = dot({ x: pts[1]!.x - a.x, y: pts[1]!.y - a.y }, u);
  expect(Math.abs(alongA - alongB)).toBeLessThanOrEqual(tol);
  const mid = { x: (pts[0]!.x + pts[1]!.x) / 2, y: (pts[0]!.y + pts[1]!.y) / 2 };
  const lateral = Math.abs(u.x * (mid.y - a.y) - u.y * (mid.x - a.x));
  expect(lateral).toBeLessThanOrEqual(tol * 2);
}

describe('直筒裤 / 4 分裤裤型与外轮廓片契约', () => {
  beforeAll(() => {
    (globalThis as Record<string, unknown>).document = { documentElement: { dataset: { motion: 'on' } } };
    (globalThis as Record<string, unknown>).window = { matchMedia: () => ({ matches: false }) };
  });
  afterAll(() => {
    delete (globalThis as Record<string, unknown>).document;
    delete (globalThis as Record<string, unknown>).window;
  });

  it('4 款新增下装进入款式表与目录（每款 8 色、中文名与裤长/售价/塞靴规则正确）', () => {
    for (const spec of NEW_BOTTOMS) {
      const d = GARMENT_DESIGNS.find((g) => g.geometryId === spec.id)!;
      expect(d, spec.id).toBeTruthy();
      expect(d.zh).toBe(spec.zh);
      expect(d.legs).toBe(spec.legs);
      const skus = content.raw.items.items.filter((i) => i.geometryId === spec.id);
      expect(skus, spec.id).toHaveLength(8);
      for (const sku of skus) {
        expect(sku.zh).toBe(spec.zh);
        expect(sku.price).toBe(spec.price);
        expect(sku.grantPolicy).toBe('paid');
        if (spec.legs === 'pants') expect(sku.tuckInBoot).toBe(true);
      }
    }
  });

  it('外轮廓平口替代圆头鼓包：outline/fill 平头不外露，silhouette 平口垂直裤轴，silhouette-edge 不描顶端交叉线', () => {
    const bottoms = [...NEW_BOTTOMS.map((s) => s.id), 'bottom_turnup_p17', 'bottom_jeans_straight', 'bottom_denim_shorts', 'bottom_relaxed_chinos'];
    for (const bottom of bottoms) {
      for (const bodyType of ['girl', 'boy'] as const) {
        for (const facing of ['down', 'up', 'right', 'left'] as const) {
          const { view, toCanvas } = mount(bottom, bodyType, facing);
          const groups = view.querySelectorAll('.rig-pants');
          expect(groups, `${bottom}:${bodyType}:${facing}`).toHaveLength(2);
          for (const g of groups) {
            const kind = g.getAttribute('data-kind');
            const fills = g.querySelectorAll('[data-pant-layer="fill"]');
            const outlines = g.querySelectorAll('[data-pant-layer="outline"]');
            const sils = g.querySelectorAll('[data-pant-layer="silhouette"]');
            const edges = g.querySelectorAll('[data-pant-layer="silhouette-edge"]');
            expect(fills).toHaveLength(1);
            expect(sils).toHaveLength(1);
            expect(edges).toHaveLength(1);
            expect(outlines[0]!.getAttribute('stroke-linecap')).toBe('butt');
            expect(fills[0]!.getAttribute('stroke-linecap')).toBe('butt');
            const silD = sils[0]!.getAttribute('d')!;
            const edgeD = edges[0]!.getAttribute('d')!;
            expect(silD.endsWith('Z')).toBe(true);
            expect(edgeD.includes('Z')).toBe(false);
            const silPts = ptsOf(silD);
            const edgePts = ptsOf(edgeD);
            expect(silPts).toHaveLength(kind === 'shorts' ? 4 : 6);
            expect(edgePts).toEqual(silPts);
            // 等宽直筒筒身：顶端宽度等于裤脚宽度（不在大腿根外扩成喇叭裙片）
            const wAttr = Number(g.getAttribute('data-w'));
            expect(Number(g.getAttribute('data-top-w'))).toBeCloseTo(wAttr, 3);
            expect(Math.abs(dist(silPts[0]!, silPts[kind === 'shorts' ? 3 : 5]!) - dist(silPts[kind === 'shorts' ? 1 : 2]!, silPts[kind === 'shorts' ? 2 : 3]!))).toBeLessThanOrEqual(0.25);

            const shin = g.parentNode!;
            const [kx, ky] = shin.getAttribute('data-knee')!.split(',').map(Number) as [number, number];
            const [sx, sy] = shin.getAttribute('data-sole')!.split(',').map(Number) as [number, number];
            const K = toCanvas(shin, { x: kx, y: ky });
            const S = toCanvas(shin, { x: sx, y: sy });
            if (kind === 'pants') {
              const hemPts = [toCanvas(sils[0]!, silPts[2]!), toCanvas(sils[0]!, silPts[3]!)];
              expectFlatHem(hemPts, K, S);
            } else {
              const hemPts = [toCanvas(sils[0]!, silPts[1]!), toCanvas(sils[0]!, silPts[2]!)];
              const H = toCanvas(shin, { x: Number(shin.getAttribute('data-hip')!.split(',')[0]), y: Number(shin.getAttribute('data-hip')!.split(',')[1]) });
              expectFlatHem(hemPts, H, K);
              // 短裤裤脚平口在膝盖上方，不跨膝
              const tLen = dist(H, K) || 1;
              const tU = { x: (K.x - H.x) / tLen, y: (K.y - H.y) / tLen };
              const mid = { x: (hemPts[0]!.x + hemPts[1]!.x) / 2, y: (hemPts[0]!.y + hemPts[1]!.y) / 2 };
              expect(dot({ x: mid.x - K.x, y: mid.y - K.y }, tU)).toBeLessThan(-3);
            }
          }
        }
      }
    }
  });

  it('长裤平口裤脚落在鞋底地面线之上（不再垂到鞋底下面形成小裙摆角）', () => {
    for (const bottom of NEW_BOTTOMS.filter((s) => s.legs === 'pants').map((s) => s.id)) {
      for (const bodyType of ['girl', 'boy'] as const) {
        for (const facing of ['down', 'right', 'left', 'up'] as const) {
          const { view, toCanvas } = mount(bottom, bodyType, facing);
          for (const g of view.querySelectorAll('.rig-pants')) {
            const sil = g.querySelector('[data-pant-layer="silhouette"]')!;
            const pts = ptsOf(sil.getAttribute('d')!);
            const shin = g.parentNode!;
            const sole = toCanvas(shin, { x: Number(shin.getAttribute('data-sole')!.split(',')[0]), y: Number(shin.getAttribute('data-sole')!.split(',')[1]) });
            const hL = toCanvas(sil, pts[2]!), hR = toCanvas(sil, pts[3]!);
            expect(Math.max(hL.y, hR.y), `${bottom}:${bodyType}:${facing} hem above sole`).toBeLessThanOrEqual(sole.y + 0.5);
          }
        }
      }
    }
  });

  it('侧面远侧裤腿压暗区分前后层、腰臀胯片无白描边横裙块；正背面两裤腿同色', () => {
    for (const bottom of ['bottom_turnup_p17', 'bottom_denim_shorts', ...NEW_BOTTOMS.map((s) => s.id)]) {
      for (const facing of ['down', 'up', 'right', 'left'] as const) {
        const { view } = mount(bottom, 'boy', facing);
        const fillsByLimb: Record<string, string> = {};
        for (const g of view.querySelectorAll('.rig-pants')) {
          fillsByLimb[g.getAttribute('data-limb')!] = g.querySelector('[data-pant-layer="silhouette"]')!.getAttribute('fill')!;
        }
        if (facing === 'right' || facing === 'left') {
          expect(isSideView(view)).toBe(true);
          expect(fillsByLimb.a).toBeTruthy();
          expect(fillsByLimb.b).toBeTruthy();
          expect(fillsByLimb.b).not.toBe(fillsByLimb.a);
          const hipG = view.querySelector('.layer-garment-hip')!;
          expect(hipG.getAttribute('class')).toContain('layer-garment-hip');
          expect(view.querySelectorAll('.layer-garment-hip').length).toBe(1);
          // 侧面胯片不画白色外框/白线（白线会在两条裤子交叠处切出白缝）
          expect(hipG.querySelectorAll('path').every((p) => p.getAttribute('stroke') !== '#FFFFFF')).toBe(true);
        } else {
          expect(fillsByLimb.a).toBe(fillsByLimb.b);
        }
      }
    }
  });

  it('塞靴长裤：裤筒画在靴子之前、翻边不外露且外轮廓裤脚收窄进靴筒内', () => {
    for (const bottom of ['bottom_turnup_p17', 'bottom_straight_cargo_p03', 'bottom_straight_plaid_p06']) {
      for (const facing of ['down', 'right', 'left', 'up'] as const) {
        const plain = mount(bottom, 'boy', facing, 'shoes_white');
        const { view, toCanvas } = mount(bottom, 'boy', facing, 'shoes_rainboots');
        const normalHemWidths = view.querySelectorAll('.rig-pants') && plain.view.querySelectorAll('.rig-pants');
        expect(normalHemWidths.length).toBeGreaterThan(0);
        const groups = view.querySelectorAll('.rig-pants');
        groups.forEach((g, gi) => {
          const shin = g.parentNode!;
          expect(g.nextElementSibling?.getAttribute('class')).toContain('rig-foot');
          expect(g.querySelectorAll('[data-pant-layer="cuff"]')).toHaveLength(0);
          const sil = g.querySelector('[data-pant-layer="silhouette"]')!;
          const pts = ptsOf(sil.getAttribute('d')!);
          const hL = toCanvas(sil, pts[2]!), hR = toCanvas(sil, pts[3]!);
          const normalSil = plain.view.querySelectorAll('.rig-pants')[gi]!.querySelector('[data-pant-layer="silhouette"]')!;
          const nPts = ptsOf(normalSil.getAttribute('d')!);
          const plainShin = normalSil.closest('.rig-shin')!;
          const nHL = plain.toCanvas(plainShin, nPts[2]!), nHR = plain.toCanvas(plainShin, nPts[3]!);
          expect(dist(hL, hR), `${bottom}:${facing} narrowed into boot`).toBeLessThan(dist(nHL, nHR) - 1);
          const [kx, ky] = shin.getAttribute('data-knee')!.split(',').map(Number) as [number, number];
          const [sx, sy] = shin.getAttribute('data-sole')!.split(',').map(Number) as [number, number];
          const K = toCanvas(shin, { x: kx, y: ky });
          const S = toCanvas(shin, { x: sx, y: sy });
          const sl = dist(K, S) || 1;
          const su = { x: (S.x - K.x) / sl, y: (S.y - K.y) / sl };
          const hemMid = { x: (hL.x + hR.x) / 2, y: (hL.y + hR.y) / 2 };
          const alongFrac = dot({ x: hemMid.x - K.x, y: hemMid.y - K.y }, su) / sl;
          expect(alongFrac).toBeGreaterThan(0.4);
          expect(alongFrac).toBeLessThan(0.95);
        });
      }
    }
  });

  it('双向急弯时外膝绕膝心画圆，内侧交点越过裤口时折痕收平，宽裤和塞靴共用同一轮廓', () => {
    const rest = { hipX: 0, hipY: -40, kneeX: 0, kneeY: 0, soleX: 0, soleY: 38 };
    for (const hemWidth of [12, 28]) for (const x of [-24, 24]) {
      const hip = { x, y: 32 };
      const params = { kind: 'pants', outer: 1, width: 28, hemWidth, topExtend: 8, hemPathT: .48, thighCoverT: 1, cuffHeight: 0 } as const;
      const outline = pantLayerD('silhouette', hip, rest, params);
      expect(outline).toBe(pantLayerD('silhouette-edge', hip, rest, params) + 'Z');
      expect(outline.match(/C/g)).toHaveLength(2);
      const pts = ptsOf(outline);
      expect(pts).toHaveLength(12);
      const left = pts.slice(0, 6), right = pts.slice(6).reverse();
      const outside = x > 0 ? left : right, inside = x > 0 ? right : left;
      const [, a, b, c, d] = outside;
      const mid = { x: (a!.x + 3 * b!.x + 3 * c!.x + d!.x) / 8, y: (a!.y + 3 * b!.y + 3 * c!.y + d!.y) / 8 };
      const radius = (params.width * .8 + hemWidth * .2) / 2;
      for (const p of [a!, mid, d!]) expect(Math.abs(Math.hypot(p.x, p.y) - radius)).toBeLessThan(.06);
      const first = inside[0]!, last = inside[5]!;
      for (const p of inside) {
        const area = (p.x - first.x) * (last.y - first.y) - (p.y - first.y) * (last.x - first.x);
        expect(Math.abs(area) / dist(first, last)).toBeLessThan(.1);
      }
    }
  });

  it('背跑抬膝越过视线时，长裤侧缝不交叉，裤口仍在小腿轴上', () => {
    for (const bottom of ['bottom_turnup_p14', 'bottom_wide_leg']) {
      const { root, view, toCanvas } = mount(bottom, 'boy', 'up', 'shoes_ankle_boot_p06');
      const rig = new ActorGaitRig(root as unknown as Element);
      for (const phase of [.71875, .75, .92]) {
        rig.apply({ kind: 'run', phase, blend: 1 }, 'up');
        for (const g of view.querySelectorAll('.rig-pants')) {
          const sil = g.querySelector('[data-pant-layer="silhouette"]')!;
          const pts = ptsOf(sil.getAttribute('d')!);
          const shin = g.parentNode!;
          const [x, y] = shin.dataset.knee!.split(',').map(Number);
          const [sx, sy] = shin.dataset.sole!.split(',').map(Number);
          const mid = pts.length / 2;
          for (let i = 0; i < mid; i++) expect(pts[i]!.x).toBeLessThan(pts[pts.length - i - 1]!.x);
          expectFlatHem([toCanvas(sil, pts[mid - 1]!), toCanvas(sil, pts[mid]!)],
            toCanvas(shin, { x: x!, y: y! }), toCanvas(shin, { x: sx!, y: sy! }));
        }
      }
    }
  });

  it('正跑后踢时裤腰不断开，反折裤口接踝，停步恢复原有遮挡', () => {
    for (const [body, bottom, shoes] of [
      ['boy', 'bottom_turnup_p14', 'shoes_ankle_boot_p06'],
      ['girl', 'bottom_turnup_p14', 'shoes_rainbow_boot_p05'],
      ['girl', 'bottom_wide_leg', 'shoes_low_runner_p04'],
    ] as const) {
      const { root, view, toCanvas } = mount(bottom, body, 'down', shoes);
      root.setAttribute('data-actor-scale', String(LAB_GAIT_SCALE));
      const rig = new ActorGaitRig(root as unknown as Element);
      const raised = new Set<string>();
      for (let i = 0; i < 32; i++) {
        rig.apply({ kind: 'run', phase: i / 32, blend: 1 }, 'down');
        for (const g of view.querySelectorAll('.rig-pants')) {
          const shin = g.parentNode!;
          const [sx, sy] = shin.dataset.sole!.split(',').map(Number);
          const [kx, ky] = shin.dataset.knee!.split(',').map(Number);
          const ankle = toCanvas(shin, { x: sx!, y: sy! - STRIDE_ANKLE_HEIGHT });
          const knee = toCanvas(shin, { x: kx!, y: ky! });
          const sil = g.querySelector('[data-pant-layer="silhouette"]')!;
          const pts = ptsOf(sil.getAttribute('d')!);
          const midpoint = (a: Pt, b: Pt) => toCanvas(sil, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
          const hem = midpoint(pts[pts.length / 2 - 1]!, pts[pts.length / 2]!);
          const top = midpoint(pts[0]!, pts[pts.length - 1]!);
          expect(top.y, `${bottom} / ${i}`).toBeLessThan(hem.y);
          expect(hem.y).toBeGreaterThanOrEqual(ankle.y - 4.1);
          if (ankle.y >= knee.y) continue;
          raised.add(g.dataset.limb!);
          expect(dist(ankle, hem)).toBeLessThan(.1);
          expect(g.hasAttribute('clip-path')).toBe(true);
          expect(shin.querySelector('[data-leg-surface="shin-axis"]')!.getAttribute('display')).toBe('none');
        }
      }
      expect([...raised].sort()).toEqual(['a', 'b']);
      rig.apply(null, 'down');
      for (const g of view.querySelectorAll('.rig-pants')) expect(g.hasAttribute('clip-path')).toBe(false);
      for (const el of view.querySelectorAll('.rig-thigh,[data-leg-surface="shin-axis"]')) expect(el.getAttribute('display')).toBeNull();
    }
  });

  it('逐帧走跑 16 相位：silhouette 与 silhouette-edge 同步重写且平口始终贴合裤腿轴线', () => {
    for (const bottom of NEW_BOTTOMS.map((s) => s.id)) {
      const { root, view, toCanvas } = mount(bottom, 'girl', 'right');
      const rig = new ActorGaitRig(root as unknown as Element);
      for (const kind of ['walk', 'run'] as GaitKind[]) {
        let changed = 0;
        const restD = view.querySelectorAll('.rig-pants')[0]!.querySelector('[data-pant-layer="silhouette"]')!.getAttribute('d');
        for (let i = 0; i < 16; i++) {
          rig.apply({ kind, phase: i / 16, blend: 1, elapsedMs: i * 60, spec: GAIT_SPECS[kind] }, 'right');
          for (const g of view.querySelectorAll('.rig-pants')) {
            const sil = g.querySelector('[data-pant-layer="silhouette"]')!;
            const edge = g.querySelector('[data-pant-layer="silhouette-edge"]')!;
            const silD = sil.getAttribute('d')!;
            if (g === view.querySelectorAll('.rig-pants')[0] && silD !== restD) changed += 1;
            expect(silD).not.toContain('NaN');
            expect(silD.endsWith('Z')).toBe(true);
            expect(ptsOf(edge.getAttribute('d')!)).toEqual(ptsOf(silD));
            const shin = g.parentNode!;
            const K = toCanvas(shin, { x: Number(shin.dataset.knee!.split(',')[0]), y: Number(shin.dataset.knee!.split(',')[1]) });
            const S = toCanvas(shin, { x: Number(shin.dataset.sole!.split(',')[0]), y: Number(shin.dataset.sole!.split(',')[1]) });
            const sp = ptsOf(silD);
            if (g.getAttribute('data-kind') === 'pants') {
              // 膝弯时两条侧缝各增加三个贝塞尔坐标，裤口始终是点列正中的两个端点。
              expect(sp).toHaveLength(silD.includes('C') ? 12 : 6);
              const mid = sp.length / 2;
              expectFlatHem([toCanvas(sil, sp[mid - 1]!), toCanvas(sil, sp[mid]!)], K, S, 0.6);
            }
          }
        }
        expect(changed, `${bottom} ${kind} silhouette animates`).toBeGreaterThan(8);
      }
    }
  });
});
