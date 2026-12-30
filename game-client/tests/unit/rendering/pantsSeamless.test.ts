import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { GAIT_SPECS, type GaitKind } from '../../../src/core/scene/movement/gait';
import type { FacingDir, Look } from '../../../src/core/types';
import { renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { GARMENT_DESIGNS, garmentDesignOf } from '../../../src/renderers/actor/clothingArt';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();

interface Pt { readonly x: number; readonly y: number }

/** 轻量 SVG DOM：支持 ActorGaitRig 需要的 dataset / classList / querySelector(All)（单段简单选择器） */
class SvgNode {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  readonly children: SvgNode[] = [];
  parent: SvgNode | null = null;

  constructor(tag: string) {
    this.tag = tag;
  }

  get tagName(): string { return this.tag; }

  get dataset(): Record<string, string | undefined> {
    return new Proxy({}, {
      get: (_t, prop: string) => this.attrs.get(`data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`),
      has: (_t, prop: string) => this.attrs.has(`data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`),
    }) as Record<string, string | undefined>;
  }

  get classList() {
    return {
      contains: (c: string) => (this.attrs.get('class') ?? '').split(/\s+/).includes(c),
      add: (...cs: string[]) => {
        const set = new Set((this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
        for (const c of cs) set.add(c);
        this.attrs.set('class', [...set].join(' '));
      },
      remove: (...cs: string[]) => {
        const drop = new Set(cs);
        this.attrs.set('class', (this.attrs.get('class') ?? '').split(/\s+/).filter((c) => c && !drop.has(c)).join(' '));
      },
    };
  }

  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)); }
  removeAttribute(name: string): void { this.attrs.delete(name); }

  matches(sel: string): boolean {
    return sel.split(',').some((raw) => {
      const part = raw.trim();
      const m = part.match(/^([a-zA-Z0-9-]*)?(?:\.([a-zA-Z0-9_-]+))?((?:\[[^\]]+\])*)$/);
      if (!m) return false;
      if (m[1] && this.tag !== m[1]) return false;
      if (m[2] && !this.classList.contains(m[2])) return false;
      for (const cond of (m[3] ?? '').match(/\[[^\]]+\]/g) ?? []) {
        const inner = cond.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!this.attrs.has(inner)) return false;
        } else {
          const key = inner.slice(0, eq);
          const val = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
          if (this.attrs.get(key) !== val) return false;
        }
      }
      return true;
    });
  }

  querySelectorAll(sel: string): SvgNode[] {
    const out: SvgNode[] = [];
    const visit = (node: SvgNode) => {
      for (const child of node.children) {
        if (child.matches(sel)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(sel: string): SvgNode | null { return this.querySelectorAll(sel)[0] ?? null; }
}

function parseFragment(markup: string): { root: SvgNode } {
  const root = new SvgNode('#root');
  const stack: SvgNode[] = [root];
  const tokenRe = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[a-zA-Z_:][\w:.-]*(?:="[^"]*"|='[^']*'|=[^\s>]+)?)*)\s*(\/?)>/g;
  const attrRe = /([a-zA-Z_:][\w:.-]*)(?:="([^"]*)"|='([^']*)'|=([^\s>]+))?/g;
  for (const match of markup.matchAll(tokenRe)) {
    const [, closing, tag, attrText, selfClose] = match;
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = new SvgNode(tag!);
    for (const a of attrText.matchAll(attrRe)) {
      node.attrs.set(a[1]!, a[2] ?? a[3] ?? a[4] ?? '');
    }
    const parent = stack[stack.length - 1]!;
    node.parent = parent;
    parent.children.push(node);
    if (!selfClose) stack.push(node);
  }
  return { root };
}

function applyTransformList(tf: string | null, p: Pt): Pt {
  if (!tf) return p;
  const ops: Array<{ kind: string; args: number[] }> = [];
  for (const m of tf.matchAll(/(translate|rotate|scale)\(([^)]*)\)/g)) {
    ops.push({ kind: m[1]!, args: m[2]!.trim().split(/[\s,]+/).filter(Boolean).map(Number) });
  }
  let { x, y } = p;
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const op = ops[i]!;
    if (op.kind === 'translate') {
      x += op.args[0] ?? 0;
      y += op.args[1] ?? 0;
    } else if (op.kind === 'rotate') {
      const r = ((op.args[0] ?? 0) * Math.PI) / 180;
      const cx = op.args[1] ?? 0;
      const cy = op.args[2] ?? 0;
      const c = Math.cos(r);
      const s = Math.sin(r);
      const dx = x - cx;
      const dy = y - cy;
      x = cx + dx * c - dy * s;
      y = cy + dx * s + dy * c;
    } else {
      x *= op.args[0] ?? 1;
      y *= op.args[1] ?? op.args[0] ?? 1;
    }
  }
  return { x, y };
}

function worldPoint(el: SvgNode, viewRoot: SvgNode, p: Pt): Pt {
  let out = p;
  for (let cur: SvgNode | null = el; cur && cur !== viewRoot; cur = cur.parent) {
    out = applyTransformList(cur.getAttribute('transform'), out);
  }
  return out;
}

/** 解析由直线段组成的 d（M x y L x y ...）为画布坐标点列 */
function polylineInCanvas(el: SvgNode, viewRoot: SvgNode): Pt[] {
  const d = el.getAttribute('d') ?? '';
  const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const pts: Pt[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push(worldPoint(el, viewRoot, { x: nums[i]!, y: nums[i + 1]! }));
  return pts;
}

function makeGait(kind: GaitKind, phase: number): Parameters<ActorGaitRig['apply']>[0] {
  return { kind, phase, blend: 1, elapsedMs: phase * 900, spec: GAIT_SPECS[kind] };
}

function viewRootOf(root: SvgNode, facing: FacingDir): SvgNode {
  const dirs = root.querySelectorAll('.dir-view');
  const has = (el: SvgNode, c: string) => (el.getAttribute('class') ?? '').split(/\s+/).includes(c);
  if (facing === 'down') return dirs.find((el) => has(el, 'dir-down')) ?? root;
  if (facing === 'up') return dirs.find((el) => has(el, 'dir-up')) ?? root;
  if (facing === 'left') return dirs.find((el) => has(el, 'dir-side-left')) ?? dirs.find((el) => has(el, 'dir-side')) ?? root;
  return dirs.find((el) => has(el, 'dir-side-right')) ?? dirs.find((el) => has(el, 'dir-side')) ?? root;
}

function buildLook(bodyType: 'girl' | 'boy', id: string): Look {
  const base = freshSave(content).profile;
  const slot = garmentDesignOf(id)?.slot ?? 'bottom';
  const outfit = { ...base.outfit, ...EMPTY_SLOT_IDS, top: 'top_plain_star', bottom: 'bottom_jeans_straight' };
  return {
    appearance: { ...base.appearance, bodyType },
    outfit: {
      ...outfit,
      ...(slot === 'dress' ? { dress: id, top: 'top_none', bottom: EMPTY_SLOT_IDS.bottom } : { [slot]: id }),
    } as Look['outfit'],
  };
}

const LONG_PANTS = GARMENT_DESIGNS.filter((d) => d.legs === 'pants').map((d) => d.geometryId);

const SAMPLE_PANTS = [
  'bottom_jeans_straight',
  'bottom_jeans_cuffed',
  'bottom_joggers',
  'bottom_cargo_pants',
  'bottom_chinos',
  'bottom_wide_leg',
  'bottom_leggings_star',
  'bottom_check_pants',
  'bottom_relaxed_cargo_pants',
  'dress_overalls_train',
  'dress_pajama_moon',
  'dress_track_set',
].filter((id) => Boolean(garmentDesignOf(id)));

const FACINGS: readonly FacingDir[] = ['down', 'up', 'right', 'left'];
const KINDS: readonly GaitKind[] = ['walk', 'run', 'skip'];
const PHASES = 32;

describe('公共底层：所有长裤裤腿是一条连续整体（膝盖无拼接痕）', () => {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;

  beforeAll(() => {
    (globalThis as Record<string, unknown>).document = { documentElement: { dataset: { motion: 'on' } } };
    (globalThis as Record<string, unknown>).window = { matchMedia: () => ({ matches: false }) };
  });

  afterAll(() => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  });

  it('长裤目录覆盖齐全：站立 rig 腿内不再用「大腿矩形 + 小腿矩形」两节拼裤子', () => {
    expect(LONG_PANTS.length).toBeGreaterThanOrEqual(10);
    const issues: string[] = [];
    for (const bottom of LONG_PANTS) {
      for (const bodyType of ['girl', 'boy'] as const) {
        const markup = renderCharacter4DirInner(buildLook(bodyType, bottom), content, { still: true });
        const { root } = parseFragment(markup);
        for (const facing of FACINGS) {
          const view = viewRootOf(root, facing);
          const legsRoot = view.querySelector('.rig-legs');
          if (!legsRoot) { issues.push(`${bottom}:${bodyType}:${facing} missing .rig-legs`); continue; }
          const legacySplitRects = legsRoot.querySelectorAll('.rig-tube').filter((n) => n.tag === 'g' || n.querySelector('rect'));
          if (legacySplitRects.length > 0) issues.push(`${bottom}:${bodyType}:${facing} still draws ${legacySplitRects.length} split rig-tube rects in legs`);
          const pantGroups = legsRoot.querySelectorAll('.rig-pants');
          if (pantGroups.length !== 2) { issues.push(`${bottom}:${bodyType}:${facing} expected 2 .rig-pants groups, got ${pantGroups.length}`); continue; }
          for (const group of pantGroups) {
            const fills = group.querySelectorAll('[data-pant-layer="fill"]');
            if (fills.length !== 1 || fills[0]!.tag !== 'path') issues.push(`${bottom}:${bodyType}:${facing} expected one continuous fill path per leg`);
          }
        }
      }
    }
    expect(issues.slice(0, 12), `共 ${issues.length} 处拼接结构问题`).toEqual([]);
  });

  // 纯同步几何全矩阵（2 身形 × 12 裤装 × 3 步态 × 4 方向 × 32 相位）：CI 双 worker 并行下可超过 Vitest 默认 5000ms，显式超时对齐重型相位门禁，断言与矩阵不变
  it('逐帧 3 步态 × 4 方向 × 32 相位：整条裤线连续经过真实膝点、贴合膝-踝轴线且无断档（短裤不跨膝）', () => {
    const issues: string[] = [];
    for (const bodyType of ['girl', 'boy'] as const) {
      for (const bottom of SAMPLE_PANTS) {
        const markup = renderCharacter4DirInner(buildLook(bodyType, bottom), content, { still: true });
        const { root } = parseFragment(markup);
        const rig = new ActorGaitRig(root as unknown as Element);

        // 静止期检查短裤/长裤结构
        for (const facing of FACINGS) {
          const view = viewRootOf(root, facing);
          for (const shin of view.querySelectorAll('.rig-shin')) {
            const limb = shin.getAttribute('data-limb');
            const group = shin.querySelector(`.rig-pants[data-limb="${limb}"]`) ?? view.querySelector(`.rig-pants[data-limb="${limb}"]`);
            if (!group) { issues.push(`${bottom}:${bodyType}:${facing}:${limb} no .rig-pants bound to leg`); continue; }
            const fills = group.querySelectorAll('[data-pant-layer="fill"]');
            const stripes = group.querySelectorAll('[data-pant-layer="stripe"]');
            if (stripes.length > 1) issues.push(`${bottom}:${bodyType}:${facing}:${limb} side stripe is split into ${stripes.length} pieces`);
            if (group.getAttribute('data-kind') === 'pants' && fills.length === 1) {
              const pts = polylineInCanvas(fills[0]!, view);
              if (pts.length !== 3) issues.push(`${bottom}:${bodyType}:${facing}:${limb} pants polyline should be hip->knee->hem (3 points), got ${pts.length}`);
            }
          }
        }

        for (const kind of KINDS) {
          for (const facing of FACINGS) {
            const view = viewRootOf(root, facing);
            for (let i = 0; i < PHASES; i++) {
              rig.apply(makeGait(kind, i / PHASES), facing);
              const tag = `${bodyType}:${bottom}:${kind}:${facing}:${i}`;
              for (const shin of view.querySelectorAll('.rig-shin')) {
                const limb = shin.getAttribute('data-limb') ?? '';
                const thigh = view.querySelector(`.rig-thigh[data-limb="${limb}"]`);
                if (!thigh) continue;
                const pt = (name: string, fb: Pt): Pt => {
                  const raw = (shin.getAttribute(name) ?? '').split(',').map(Number);
                  return raw.length === 2 && raw.every(Number.isFinite) ? { x: raw[0]!, y: raw[1]! } : fb;
                };
                const hip = worldPoint(thigh, view, pt('data-hip', { x: 160, y: 300 }));
                const knee = worldPoint(shin, view, pt('data-knee', { x: 160, y: 339 }));
                const sole = worldPoint(shin, view, pt('data-sole', { x: 160, y: 378 }));
                const group = shin.querySelector(`.rig-pants[data-limb="${limb}"]`) ?? view.querySelector(`.rig-pants[data-limb="${limb}"]`);
                const fill = group?.querySelector('[data-pant-layer="fill"]') ?? null;
                if (!group || !fill) { issues.push(`${tag} limb ${limb} missing continuous pants fill`); continue; }
                const pts = polylineInCanvas(fill, view);
                if (pts.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y)) || pts.length < 2) {
                  issues.push(`${tag} limb ${limb} invalid pant polyline`);
                  continue;
                }
                const shinLen = Math.hypot(sole.x - knee.x, sole.y - knee.y) || 1;
                const sDir = { x: (sole.x - knee.x) / shinLen, y: (sole.y - knee.y) / shinLen };
                const lateralToShin = (p: Pt) => Math.abs(sDir.x * (p.y - knee.y) - sDir.y * (p.x - knee.x));
                const alongShin = (p: Pt) => (p.x - knee.x) * sDir.x + (p.y - knee.y) * sDir.y;

                if (group.getAttribute('data-kind') === 'shorts') {
                  const end = pts[pts.length - 1]!;
                  // 短裤裤脚在膝盖上方（沿膝→脚方向投影为负），不跨膝
                  if (alongShin(end) > -4) issues.push(`${tag} shorts hem ${alongShin(end).toFixed(1)} reached knee`);
                  continue;
                }

                // 长裤：单条折线 hip→knee→hem，中间顶点必须就是当前帧的真实膝盖位置
                if (pts.length !== 3) { issues.push(`${tag} pants polyline has ${pts.length} points, expected 3`); continue; }
                const [top, mid, hem] = pts as [Pt, Pt, Pt];
                const kneeGap = Math.hypot(mid.x - knee.x, mid.y - knee.y);
                if (kneeGap > 0.8) issues.push(`${tag} pant joint vertex is ${kneeGap.toFixed(2)}px away from solved knee (拼接错位)`);
                if (lateralToShin(top) > 2.5 && Math.hypot(top.x - hip.x, top.y - hip.y) > 2) {
                  // 顶点 0 应贴近髋部（在髋附近、大腿轴线上）
                  const thighLen = Math.hypot(knee.x - hip.x, knee.y - hip.y) || 1;
                  const tDir = { x: (knee.x - hip.x) / thighLen, y: (knee.y - hip.y) / thighLen };
                  const tLat = Math.abs(tDir.x * (top.y - hip.y) - tDir.y * (top.x - hip.x));
                  if (tLat > 1.2) issues.push(`${tag} pant top off hip axis by ${tLat.toFixed(2)}px`);
                }
                if (lateralToShin(hem) > 1.2) issues.push(`${tag} pant hem off shin axis by ${lateralToShin(hem).toFixed(2)}px`);
                const strokeW = Number(fill.getAttribute('stroke-width') ?? 0);
                const hemAlong = alongShin(hem) + strokeW * 0.5;
                if (hemAlong < shinLen * 0.6 || hemAlong > shinLen + 16) issues.push(`${tag} pant outer hem along=${hemAlong.toFixed(1)} outside [${(shinLen * 0.6).toFixed(1)}, ${(shinLen + 16).toFixed(1)}]`);

                // 侧条 / 缝线若存在，也必须是一条连续描边路径并跨过膝盖上下（不在膝盖处断开）
                for (const layer of ['stripe', 'seam']) {
                  const deco = group.querySelector(`[data-pant-layer="${layer}"]`);
                  if (!deco) continue;
                  const dText = deco.getAttribute('d') ?? '';
                  const dPts = polylineInCanvas(deco, view);
                  // 一条跨膝脊柱折线（3 顶点 start/knee/hem、单 M 子路径）；不除以极端透视缩短下接近 0 的 shinLen 投影，改卡两端贴裤腰/裤脚
                  if ((dText.match(/M/g) ?? []).length !== 1 || dPts.length !== 3) { issues.push(`${tag} ${layer} path is not one continuous hip->knee->hem polyline`); continue; }
                  const first = dPts[0]!;
                  const last = dPts[dPts.length - 1]!;
                  const firstRel = (first.x - knee.x) * ((hip.x - knee.x) / (Math.hypot(hip.x - knee.x, hip.y - knee.y) || 1)) + (first.y - knee.y) * ((hip.y - knee.y) / (Math.hypot(hip.x - knee.x, hip.y - knee.y) || 1));
                  const endGap = Math.hypot(last.x - hem.x, last.y - hem.y);
                  if (!(firstRel > 6 && endGap <= strokeW * 0.55)) issues.push(`${tag} ${layer} decoration does not run continuously from hip to hem (endGap=${endGap.toFixed(2)}, w=${strokeW.toFixed(1)})`);
                }
              }
            }
          }
        }
      }
    }
    expect(issues.slice(0, 16), `共 ${issues.length} 处逐帧裤缝问题`).toEqual([]);
  }, 60_000);
});
