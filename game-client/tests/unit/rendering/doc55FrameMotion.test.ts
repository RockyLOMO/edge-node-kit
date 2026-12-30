import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import {
  GAIT_SPECS,
  armDriveOf,
  armPoseOf,
  armSpecForView,
  gaitViewOf,
  type ArmRigRest,
  type GaitKind,
} from '../../../src/core/scene/movement/gait';
import type { BodyType, FacingDir, Look } from '../../../src/core/types';
import { renderCharacter4DirInner, renderCharacterSVG } from '../../../src/renderers/actor/character';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { ActorGaitRig, armHandMappingForFacing } from '../../../src/ui/scene/actor/actorGaitRig';
import type { ActorGaitState } from '../../../src/ui/scene/movement/footprintLayer';
import { FASHION_SAMPLES, bindFashionSamples } from '../../dynamic-visual/scenarios/fashionSamples';
import { loadContent } from '../../helpers';

const content = loadContent();

// ───────────────────── 轻量 SVG DOM 模拟器（支持 ActorGaitRig 与写入计数） ─────────────────────
// 只支持单段简单选择器（标签 / 类 / 属性），不支持后代组合器；要找下级节点请逐层 querySelector。

interface WriteTracker {
  writes: number;
}

class MiniSvgElement {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  readonly children: MiniSvgElement[] = [];
  parent: MiniSvgElement | null = null;
  private readonly tracker: WriteTracker;

  constructor(tag: string, tracker: WriteTracker) {
    this.tag = tag;
    this.tracker = tracker;
  }

  /** SVG 元素的 tagName 就是标签名本身 */
  get tagName(): string {
    return this.tag;
  }

  get dataset(): Record<string, string | undefined> {
    const self = this;
    return new Proxy(
      {},
      {
        get(_target, prop: string) {
          const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          return self.attrs.get(`data-${kebab}`);
        },
      },
    );
  }

  get classList() {
    const classes = () => (this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean);
    return {
      contains: (cls: string) => classes().includes(cls),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.tracker.writes += 1;
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.tracker.writes += 1;
    this.attrs.delete(name);
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => this.matchesSingle(part));
  }

  private matchesSingle(sel: string): boolean {
    let rest = sel;
    // 解析属性选择器 [attr="val"] 或 [attr]
    const attrMatches: Array<{ name: string; value?: string }> = [];
    rest = rest.replace(/\[([^=\]]+)(?:="([^"]*)")?\]/g, (_m, name: string, value?: string) => {
      attrMatches.push({ name: name.trim(), value });
      return '';
    });
    for (const am of attrMatches) {
      if (!this.attrs.has(am.name)) return false;
      if (am.value !== undefined && this.attrs.get(am.name) !== am.value) return false;
    }
    // 解析类选择器 .foo.bar
    const parts = rest.split('.').filter(Boolean);
    const hasLeadingDot = rest.startsWith('.');
    let tagPart: string | null = null;
    const classParts: string[] = [];
    if (!hasLeadingDot && parts.length > 0) {
      tagPart = parts[0];
      classParts.push(...parts.slice(1));
    } else {
      classParts.push(...parts);
    }
    if (tagPart && this.tag !== tagPart) return false;
    for (const cls of classParts) {
      if (!this.classList.contains(cls)) return false;
    }
    return true;
  }

  closest(selector: string): MiniSvgElement | null {
    let cur: MiniSvgElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniSvgElement[] {
    const out: MiniSvgElement[] = [];
    const walk = (node: MiniSvgElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniSvgElement | null {
    const walk = (node: MiniSvgElement): MiniSvgElement | null => {
      for (const child of node.children) {
        if (child.matches(selector)) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }

  /** 自身和全部下级节点 */
  subtree(): MiniSvgElement[] {
    const out: MiniSvgElement[] = [this];
    for (const child of this.children) out.push(...child.subtree());
    return out;
  }
}

function parseSvgFragment(markup: string): { root: MiniSvgElement; tracker: WriteTracker } {
  const tracker: WriteTracker = { writes: 0 };
  const root = new MiniSvgElement('svg', tracker);
  const stack: MiniSvgElement[] = [root];
  const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:="[^"]*")?)*)\s*(\/?)>/g;
  const attrRe = /([^\s=/>]+)(?:="([^"]*)")?/g;

  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(markup)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const tag = m[2];
    const attrStr = m[3] ?? '';
    const selfClose = m[4] === '/';
    const el = new MiniSvgElement(tag, tracker);
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      el.attrs.set(am[1], am[2] ?? '');
    }
    const parent = stack[stack.length - 1];
    el.parent = parent;
    parent.children.push(el);
    if (!selfClose) stack.push(el);
  }
  return { root, tracker };
}

/**
 * 逐帧检查用的问题收集器：热循环里不逐条建断言（上万次 expect 会让用例超时），
 * 先把问题描述攒起来，最后一次性断言「没有问题」。
 */
interface IssueBag {
  readonly issues: string[];
  add(message: string): void;
}

function issueBag(): IssueBag {
  const issues: string[] = [];
  return {
    issues,
    add(message: string) {
      if (issues.length < 30) issues.push(message);
      else if (issues.length === 30) issues.push('…（其余问题省略）');
    },
  };
}

const DIRTY = /NaN|Infinity|undefined/;
const dirty = (val: string | null | undefined): boolean => typeof val === 'string' && DIRTY.test(val);

interface Pt {
  x: number;
  y: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function parseLineSegment(d: string | null): [Pt, Pt] | null {
  if (!d) return null;
  const nums = d.trim().match(/-?\d+(?:\.\d+)?/g);
  if (!nums || nums.length !== 4) return null;
  const [x1, y1, x2, y2] = nums.map(Number);
  return [
    { x: x1, y: y1 },
    { x: x2, y: y2 },
  ];
}

function parseRect(el: MiniSvgElement | null | undefined): Rect | null {
  if (!el) return null;
  const x = Number(el.getAttribute('x'));
  const y = Number(el.getAttribute('y'));
  const w = Number(el.getAttribute('width'));
  const h = Number(el.getAttribute('height'));
  if (![x, y, w, h].every(Number.isFinite)) return null;
  return { x, y, w, h };
}

/** 按 SVG 语义把一段 transform 列表作用到点上（列表从右往左依次作用） */
function applyTransformList(tf: string | null | undefined, p: Pt): Pt {
  if (!tf) return p;
  const ops: Array<{ kind: string; args: number[] }> = [];
  for (const m of tf.matchAll(/(translate|rotate|scale|matrix)\(([^)]*)\)/g)) {
    ops.push({ kind: m[1], args: m[2].trim().split(/[\s,]+/).filter(Boolean).map(Number) });
  }
  let { x, y } = p;
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const op = ops[i];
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
    } else if (op.kind === 'matrix') {
      const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = op.args;
      const nx = a * x + c * y + e;
      const ny = b * x + d * y + f;
      x = nx;
      y = ny;
    } else {
      x *= op.args[0] ?? 1;
      y *= op.args[1] ?? op.args[0] ?? 1;
    }
  }
  return { x, y };
}

/** 节点上的静止坐标经「自身 + 各级祖先（到视角根为止）」的 transform 之后，在视角画布里的位置 */
function worldPoint(el: MiniSvgElement, viewRoot: MiniSvgElement, p: Pt): Pt {
  let out = p;
  for (let cur: MiniSvgElement | null = el; cur && cur !== viewRoot; cur = cur.parent) out = applyTransformList(cur.getAttribute('transform'), out);
  return out;
}

const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
const lerpPt = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return num / Math.sqrt(dx * dy || 1);
}

/** 单周期均匀采样的基频（k=1）最小二乘拟合：正背面非正弦摆臂里只取主频分量判断左右臂是否反相 */
function fundamentalHarmonic(series: readonly number[]): number[] {
  const n = series.length;
  let mean = 0;
  for (const v of series) mean += v / n;
  let a = 0, b = 0;
  for (let i = 0; i < n; i += 1) {
    const t = (2 * Math.PI * i) / n;
    a += ((series[i]! - mean) * Math.cos(t) * 2) / n;
    b += ((series[i]! - mean) * Math.sin(t) * 2) / n;
  }
  return series.map((_, i) => mean + a * Math.cos((2 * Math.PI * i) / n) + b * Math.sin((2 * Math.PI * i) / n));
}

// ───────────────────── 测试服饰组合与步态矩阵 ─────────────────────

interface OutfitCombo {
  readonly id: string;
  readonly label: string;
  readonly patch: Partial<Look['outfit']>;
  /** 穿了长袖外套：内层上衣的袖片整层不画 */
  readonly hidesInnerSleeves?: boolean;
  /** 裤脚怎么收：full = 一直盖到脚踝；tucked = 塞进靴筒；overBoot = 盖在靴筒外；shorts = 只有短裤 */
  readonly hem: 'full' | 'tucked' | 'overBoot' | 'shorts' | 'skirt';
}

/** 覆盖 12 款先行样板（上衣 / 下装 / 外套 / 连衣裙 / 背带裤 / 鞋 / 袜） */
const OUTFIT_COMBOS: readonly OutfitCombo[] = [
  {
    id: 'tee_shorts',
    label: '短袖+短裤',
    patch: {
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_plain_star',
      bottom: 'bottom_sport_shorts',
      outerwear: EMPTY_SLOT_IDS.outerwear,
    },
    hem: 'shorts',
  },
  {
    id: 'hoodie_jeans',
    label: '长袖卫衣+直筒牛仔裤',
    patch: {
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_hoodie_star',
      bottom: 'bottom_jeans_straight',
      outerwear: EMPTY_SLOT_IDS.outerwear,
    },
    hem: 'full',
  },
  {
    id: 'hoodie_jeans_rainboots',
    label: '长袖卫衣+直筒牛仔裤+雨靴（裤脚塞进靴筒）',
    patch: {
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_hoodie_star',
      bottom: 'bottom_jeans_straight',
      outerwear: EMPTY_SLOT_IDS.outerwear,
      shoes: 'shoes_rainboots',
    },
    hem: 'tucked',
  },
  {
    id: 'denim_hoodie_wide_rainboots',
    label: '牛仔外套+长袖内搭+阔腿裤+雨靴',
    patch: {
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_hoodie_star',
      bottom: 'bottom_wide_leg',
      outerwear: 'outerwear_denim',
      shoes: 'shoes_rainboots',
    },
    hidesInnerSleeves: true,
    hem: 'overBoot',
  },
  {
    id: 'dress_highshoes_kneesocks',
    label: '连衣裙+高帮鞋+及膝袜',
    patch: {
      dress: 'dress_galaxy_ball',
      top: EMPTY_SLOT_IDS.top,
      bottom: EMPTY_SLOT_IDS.bottom,
      outerwear: EMPTY_SLOT_IDS.outerwear,
      shoes: 'shoes_high_canvas',
      socks: 'socks_knee_ribbon',
    },
    hem: 'skirt',
  },
  {
    id: 'overalls',
    label: '背带裤',
    patch: {
      dress: 'dress_overalls_denim',
      top: EMPTY_SLOT_IDS.top,
      bottom: EMPTY_SLOT_IDS.bottom,
      outerwear: EMPTY_SLOT_IDS.outerwear,
    },
    hem: 'full',
  },
  {
    id: 'tee_pleats_tights',
    label: '短袖+百褶裙+连裤袜',
    patch: {
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_plain_star',
      bottom: 'bottom_academy_pleats',
      outerwear: EMPTY_SLOT_IDS.outerwear,
      socks: 'socks_tights_cloud',
    },
    hem: 'skirt',
  },
];

const comboOf = (id: string): OutfitCombo => {
  const combo = OUTFIT_COMBOS.find((c) => c.id === id);
  if (!combo) throw new Error(`unknown combo ${id}`);
  return combo;
};

const BODY_TYPES: readonly BodyType[] = ['girl', 'boy'];
const FACINGS: readonly FacingDir[] = ['right', 'left', 'down', 'up'];
/** 侧走 / 侧跑 / 侧跳，上下走 / 上下跑 / 上下跳 */
const GAIT_KINDS: readonly GaitKind[] = ['walk', 'run', 'skip'];
/** 每个步态周期取 32 个相位逐帧检查（55 号 / 60 号的逐帧验收口径） */
const PHASES = 32;
const LIMBS = ['a', 'b'] as const;
type Limb = (typeof LIMBS)[number];
const VIEW_SELECTOR: Record<FacingDir, string> = { right: '.dir-side', left: '.dir-side-left', down: '.dir-down', up: '.dir-up' };
/**
 * 裤筒中线允许偏离骨骼轴线（髋→膝 / 膝→脚底）的距离。男孩侧面远侧腿的皮肤小腿矩形中线和「膝→脚底」连线
 * 本来就不重合（量到约 1.75），裤筒和皮肤同形，所以按这个余量取；真正的约束是静止时裤筒中线和皮肤中线重合。
 */

/**
 * 某个朝向实际显示的视角层：对称外观只有「朝右」一层，朝左时整体镜像共用（见 renderCharacter4DirInner），
 * 所以朝左在没有独立画面时用的就是朝右那层的节点。
 */
function viewRootOf(root: MiniSvgElement, facing: FacingDir): MiniSvgElement {
  const own = root.querySelector(VIEW_SELECTOR[facing]);
  return own ?? (facing === 'left' ? root.querySelector('.dir-side')! : own!);
}

function buildLook(bodyType: BodyType, patch: Partial<Look['outfit']>): Look {
  return {
    appearance: { skin: 'peach', eyes: 'violet', bodyType },
    outfit: { ...DEFAULT_OUTFIT, ...patch },
  };
}

function makeGaitState(kind: GaitKind, phase: number, blend = 1): ActorGaitState {
  return {
    kind,
    phase,
    blend,
    elapsedMs: Math.round(phase * 1000),
  };
}

interface ArmJoints {
  readonly shoulder: Pt;
  readonly elbow: Pt;
  readonly wrist: Pt;
  readonly upperEl: MiniSvgElement;
  readonly lowerEl: MiniSvgElement;
}

/** 一个视角里某只手臂当前的关节坐标（读这一帧真实写进 DOM 的皮肤路径） */
function armJoints(viewRoot: MiniSvgElement, limb: Limb): ArmJoints | null {
  const group = viewRoot.querySelectorAll('.rig-arm').find((el) => el.getAttribute('data-limb') === limb);
  if (!group) return null;
  const upperEl = group.children.find((c) => c.tag === 'path' && c.getAttribute('data-seg') === 'upper');
  const lowerEl = group.children.find((c) => c.tag === 'path' && c.getAttribute('data-seg') === 'fore') ?? viewRoot.querySelector(`[data-forearm="${limb}"]`);
  const upper = parseLineSegment(upperEl?.getAttribute('d') ?? null);
  const lower = parseLineSegment(lowerEl?.getAttribute('d') ?? null);
  if (!upperEl || !lowerEl || !upper || !lower) return null;
  return { shoulder: upper[0], elbow: upper[1], wrist: lower[1], upperEl, lowerEl };
}

interface LegNodes {
  readonly limb: string;
  readonly thighBone: MiniSvgElement;
  readonly shinBone: MiniSvgElement;
  readonly hip: Pt;
  readonly knee: Pt;
  readonly sole: Pt;
  readonly pantsGroup: MiniSvgElement | null;
  readonly pantsFill: MiniSvgElement | null;
  /** 连续裤筒是否画在 rig-foot 之后（盖住靴筒的阔腿裤） */
  readonly shinTubeOverBoot: boolean;
}

function legsOf(viewRoot: MiniSvgElement): LegNodes[] {
  return viewRoot.querySelectorAll('.rig-shin').flatMap((shinBone) => {
    const limb = shinBone.getAttribute('data-limb') ?? '';
    const thighBone = viewRoot.querySelectorAll('.rig-thigh').find((el) => el.getAttribute('data-limb') === limb);
    if (!thighBone) return [];
    const pt = (name: string, fallback: Pt): Pt => {
      const raw = (shinBone.getAttribute(name) ?? '').split(',').map(Number);
      return raw.length === 2 && raw.every(Number.isFinite) ? { x: raw[0], y: raw[1] } : fallback;
    };
    const pantsGroup = shinBone.querySelector('.rig-pants');
    const pantsFill = pantsGroup?.querySelector('[data-pant-layer="fill"]') ?? null;
    const footIdx = shinBone.children.findIndex((c) => c.getAttribute('class')?.split(/\s+/).includes('rig-foot'));
    const pantsIdx = pantsGroup ? shinBone.children.indexOf(pantsGroup) : -1;
    return [{
      limb,
      thighBone,
      shinBone,
      hip: pt('data-hip', { x: 160, y: 300 }),
      knee: pt('data-knee', { x: 160, y: 339 }),
      sole: pt('data-sole', { x: 160, y: 378 }),
      pantsGroup,
      pantsFill,
      shinTubeOverBoot: pantsIdx >= 0 && footIdx >= 0 && pantsIdx > footIdx,
    }];
  });
}

/** 视角里全部连续裤筒节点：wrapper 的 transform 不随步态改写（运动全在 d 上） */
function tubeNodesOf(viewRoot: MiniSvgElement): MiniSvgElement[] {
  return viewRoot.querySelectorAll('.rig-pants');
}

/** 解析单条折线 d（一个 M 加若干 L）为画布坐标点列 */
function polylinePointsInCanvas(el: MiniSvgElement, viewRoot: MiniSvgElement): Pt[] {
  const d = el.getAttribute('d') ?? '';
  const nums = d.trim().match(/-?\d+(?:\.\d+)?/g);
  if (!nums) return [];
  const out: Pt[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push(worldPoint(el, viewRoot, { x: Number(nums[i]), y: Number(nums[i + 1]) }));
  return out;
}

function checkFrame(viewRoot: MiniSvgElement, bag: IssueBag, tag: string) {
  const check = (el: MiniSvgElement, attr: 'd' | 'transform', what: string): void => {
    if (dirty(el.getAttribute(attr))) bag.add(`${tag} ${what} ${attr}="${el.getAttribute(attr)}"`);
  };
  for (const el of viewRoot.querySelectorAll('.rig-sleeve-stroke,[data-forearm]')) check(el, 'd', 'sleeve/forearm');
  for (const arm of viewRoot.querySelectorAll('.rig-arm')) for (const child of arm.children) check(child, 'd', 'arm');
  for (const el of viewRoot.querySelectorAll('.rig-thigh,.rig-shin,.rig-foot,.rig-torso,.rig-skirt')) check(el, 'transform', 'skeleton');
  for (const el of viewRoot.querySelectorAll('[data-pant-layer]')) check(el, 'd', 'trousers');
}

function checkSleeves(viewRoot: MiniSvgElement, bag: IssueBag, tag: string) {
  let checked = 0;
  for (const limb of LIMBS) {
    const joints = armJoints(viewRoot, limb);
    if (!joints) continue;
    const bone = { upper: [joints.shoulder, joints.elbow], fore: [joints.elbow, joints.wrist] } as const;
    for (const stroke of viewRoot.querySelectorAll(`.rig-sleeve-stroke[data-limb="${limb}"]`)) {
      const seg = stroke.getAttribute('data-seg') === 'fore' ? 'fore' : 'upper';
      const [a, b] = (stroke.getAttribute('data-span') ?? '').split(',').map(Number);
      const d = parseLineSegment(stroke.getAttribute('d'));
      if (!d) {
        bag.add(`${tag} sleeve ${seg} has no line d`);
        continue;
      }
      const [from, to] = bone[seg];
      // 袖片端点 = 同一帧皮肤骨骼线段上的 [a, b] 子段：袖子永远是手臂的一段，不会脱开、不会错位
      const startErr = dist(d[0], lerpPt(from, to, a));
      const endErr = dist(d[1], lerpPt(from, to, b));
      if (startErr > 0.5) bag.add(`${tag} sleeve ${seg} start off by ${startErr.toFixed(2)}`);
      if (endErr > 0.5) bag.add(`${tag} sleeve ${seg} end off by ${endErr.toFixed(2)}`);
      checked += 1;
    }
  }
  return checked;
}

describe('55 号 §10.2 / 60 号：人物服饰逐帧（32 相位）动态贴合与协调性验收', () => {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;

  beforeAll(() => {
    (globalThis as Record<string, unknown>).document = {
      documentElement: { dataset: { motion: 'on' } },
    };
    (globalThis as Record<string, unknown>).window = {
      matchMedia: () => ({ matches: false }),
    };
  });

  afterAll(() => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  });

  it('70 号工坊 12 版型 × 2 身形 × 4 方向 × 3 步态 × 32 相位，真实成衣层和袖片端点误差 ≤ 0.5', () => {
    const samples = loadContent();
    bindFashionSamples(samples);
    const bag = issueBag();
    let frames = 0;
    for (const { cut, ref, patch } of FASHION_SAMPLES) for (const body of BODY_TYPES) {
      const look = buildLook(body, patch);
      const markup = renderCharacter4DirInner(look,samples,{still:true});
      const { root } = parseSvgFragment(markup);
      const rig = new ActorGaitRig(root as unknown as Element);
      expect(rig.riggable, cut.id).toBe(true);
      for (const facing of FACINGS) {
        const view = viewRootOf(root,facing);
        expect(view.querySelector(`[data-garment="${ref}"]`), cut.id+'/'+facing).toBeTruthy();
        if (cut.sleeve !== 'none') for (const limb of LIMBS) {
          const seg = cut.sleeve === 'long' ? 'fore' : 'upper';
          const sleeve = view.querySelectorAll(`.rig-sleeve-stroke[data-garment="${ref}"][data-limb="${limb}"][data-seg="${seg}"]`);
          expect(sleeve.length, cut.id+'/'+limb).toBeGreaterThan(0);
          if (seg === 'fore') expect(sleeve.some(s=>s.getAttribute('data-span')?.endsWith(',1'))).toBe(true);
        }
        for (const gait of GAIT_KINDS) for (let i=0; i<PHASES; i++) {
          rig.apply(makeGaitState(gait,i/PHASES),facing);
          const tag = [cut.id,body,facing,gait,i].join('/');
          checkFrame(view,bag,tag);
          const count = checkSleeves(view,bag,tag);
          if (cut.sleeve !== 'none' && !count) bag.add(tag+' lost sleeve');
          frames++;
        }
      }
    }
    expect(frames).toBe(9_216);
    expect(bag.issues).toEqual([]);
  }, 45_000);

  it('2 身形 × 7 组多层服饰 × 4 方向 × 3 步态（walk/run/skip）× 32 相位：骨骼、袖片、裤筒、裙摆属性零 NaN/Infinity/undefined', () => {
    const bag = issueBag();
    let frames = 0;
    for (const bodyType of BODY_TYPES) {
      for (const combo of OUTFIT_COMBOS) {
        const markup = renderCharacter4DirInner(buildLook(bodyType, combo.patch), content, { still: true });
        const { root } = parseSvgFragment(markup);
        const rig = new ActorGaitRig(root as unknown as Element);
        if (!rig.riggable) bag.add(`${bodyType}:${combo.id} not riggable`);

        for (const kind of GAIT_KINDS) {
          for (const facing of FACINGS) {
            const viewRoot = viewRootOf(root, facing);
            for (let i = 0; i < PHASES; i++) {
              rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
              frames += 1;
              const tag = `${bodyType}:${combo.id}:${kind}:${facing}:${i}`;
              checkFrame(viewRoot, bag, tag);
            }
          }
        }
      }
    }
    // 2 身形 × 7 组 × 3 步态 × 4 方向 × 32 相位
    expect(frames).toBe(BODY_TYPES.length * OUTFIT_COMBOS.length * GAIT_KINDS.length * FACINGS.length * PHASES);
    expect(bag.issues).toEqual([]);
  }, 20_000);

  it('袖片逐帧贴合手臂轨迹：4 方向 × 3 步态 × 32 相位，每段袖片的两个端点都落在这条手臂同一帧的皮肤骨骼线段上（误差 ≤ 0.5）', () => {
    for (const bodyType of BODY_TYPES) {
      for (const combo of OUTFIT_COMBOS) {
        const markup = renderCharacter4DirInner(buildLook(bodyType, combo.patch), content, { still: true });
        const { root } = parseSvgFragment(markup);
        const rig = new ActorGaitRig(root as unknown as Element);
        const bag = issueBag();
        let checked = 0;
        let strokesSeen = 0;

        for (const facing of ['right', 'down', 'up'] as const) {
          const viewRoot = viewRootOf(root, facing);
          for (const stroke of viewRoot.querySelectorAll('.rig-sleeve-stroke')) {
            const tag = `${bodyType}:${combo.id}:${facing}`;
            // 每段袖片必须声明贴在哪一段骨骼上（上臂 / 前臂）、子段范围和所属手臂；线宽比皮肤手臂（13）粗才盖得住
            if (!['upper', 'fore'].includes(stroke.getAttribute('data-seg') ?? '')) bag.add(`${tag} stroke seg`);
            if (!LIMBS.includes(stroke.getAttribute('data-limb') as Limb)) bag.add(`${tag} stroke limb`);
            const [a, b] = (stroke.getAttribute('data-span') ?? '').split(',').map(Number);
            if (!(a >= 0 && b <= 1 && b > a)) bag.add(`${tag} stroke span ${a},${b}`);
            if (!(Number(stroke.getAttribute('stroke-width')) > 13)) bag.add(`${tag} stroke width ${stroke.getAttribute('stroke-width')}`);
            strokesSeen += 1;
          }
        }

        for (const kind of GAIT_KINDS) {
          for (const facing of FACINGS) {
            const viewRoot = viewRootOf(root, facing);
            for (let i = 0; i < PHASES; i++) {
              rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
              const tag = `${bodyType}:${combo.id}:${kind}:${facing}:${i}`;

              checked += checkSleeves(viewRoot, bag, tag);
            }
          }
        }
        expect(strokesSeen, `${bodyType}:${combo.id} has sleeve strokes`).toBeGreaterThan(0);
        // 4 方向 × 3 步态 × 32 相位都要检查到袖片
        expect(checked, `${bodyType}:${combo.id} sleeve frames checked`).toBeGreaterThanOrEqual(PHASES * GAIT_KINDS.length * FACINGS.length);
        expect(bag.issues, `${bodyType}:${combo.id}`).toEqual([]);
      }
    }
  });

  it('长袖袖口逐帧贴着手腕：屈肘（run/skip）时前臂袖片跟着前臂转，袖口末端离腕关节 ≤ 0.5，肘部屈角随步态变化', () => {
    for (const bodyType of BODY_TYPES) {
      for (const comboId of ['hoodie_jeans', 'hoodie_jeans_rainboots', 'denim_hoodie_wide_rainboots']) {
        const combo = comboOf(comboId);
        const look = buildLook(bodyType, combo.patch);
        const garmentId = combo.hidesInnerSleeves ? 'outerwear_denim' : 'top_hoodie_star';
        const markup = renderCharacter4DirInner(look, content, { still: true });
        const { root } = parseSvgFragment(markup);
        const rig = new ActorGaitRig(root as unknown as Element);
        const bag = issueBag();

        for (const facing of ['right', 'down', 'up'] as const) {
          const viewRoot = viewRootOf(root, facing);
          // 每只手臂都有画到手腕（span 终点 = 1）的前臂袖片
          for (const limb of LIMBS) {
            const toWrist = viewRoot
              .querySelectorAll(`.rig-sleeve-stroke[data-garment="${garmentId}"][data-seg="fore"][data-limb="${limb}"]`)
              .filter((el) => (el.getAttribute('data-span') ?? '').endsWith(',1')).length;
            if (toWrist < 1) bag.add(`${bodyType}:${comboId}:${facing} limb ${limb} has no cuff stroke to the wrist`);
          }
        }

        // 各步态在侧视里的近侧手臂肘部屈角均值（上臂 / 前臂夹角）
        const meanFlexion: Partial<Record<GaitKind, number>> = {};
        for (const kind of GAIT_KINDS) {
          for (const facing of FACINGS) {
            const viewRoot = viewRootOf(root, facing);
            const flexion: number[] = [];
            for (let i = 0; i < PHASES; i++) {
              rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
              const tag = `${bodyType}:${comboId}:${kind}:${facing}:${i}`;
              for (const limb of LIMBS) {
                const joints = armJoints(viewRoot, limb);
                if (!joints) continue;
                for (const stroke of viewRoot.querySelectorAll(`.rig-sleeve-stroke[data-garment="${garmentId}"][data-limb="${limb}"][data-seg="fore"]`)) {
                  const span = stroke.getAttribute('data-span') ?? '';
                  const d = parseLineSegment(stroke.getAttribute('d'));
                  if (!d) {
                    bag.add(`${tag} fore sleeve has no line d`);
                    continue;
                  }
                  // 从肘起画的袖片起点在肘上；画到手腕的袖口终点在腕上（屈肘时也贴着）
                  if (span.startsWith('0,') && dist(d[0], joints.elbow) > 0.5) bag.add(`${tag} fore sleeve leaves elbow by ${dist(d[0], joints.elbow).toFixed(2)}`);
                  if (span.endsWith(',1') && dist(d[1], joints.wrist) > 0.5) bag.add(`${tag} cuff leaves wrist by ${dist(d[1], joints.wrist).toFixed(2)}`);
                }
                if (limb === 'a') {
                  const au = { x: joints.elbow.x - joints.shoulder.x, y: joints.elbow.y - joints.shoulder.y };
                  const af = { x: joints.wrist.x - joints.elbow.x, y: joints.wrist.y - joints.elbow.y };
                  const cos = (au.x * af.x + au.y * af.y) / (Math.hypot(au.x, au.y) * Math.hypot(af.x, af.y) || 1);
                  flexion.push((Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI);
                }
              }
            }
            expect(flexion.length, `${bodyType}:${comboId}:${kind}:${facing} flexion samples`).toBe(PHASES);
            if (facing === 'right' || facing === 'left') meanFlexion[kind] = flexion.reduce((s, v) => s + v, 0) / flexion.length;
          }
        }
        expect(bag.issues, `${bodyType}:${comboId}`).toEqual([]);
        // 侧面：走路肘部基本舒展，跑步 / 跳步屈肘明显更大（袖片跟着做出了不同的前臂姿态）
        expect(meanFlexion.walk, `${bodyType}:${comboId} walk elbow flexion`).toBeLessThan(35);
        for (const kind of ['run', 'skip'] as const) {
          expect(meanFlexion[kind]!, `${bodyType}:${comboId} ${kind} elbow flexion > walk`).toBeGreaterThan(meanFlexion.walk! + 15);
        }
      }
    }
  });

  it('肩-肘-腕轨迹与步态解算一致（≤ 1.5 SVG units），4 方向 × 3 步态 × 32 相位', () => {
    for (const bodyType of BODY_TYPES) {
      for (const combo of OUTFIT_COMBOS) {
        const markup = renderCharacter4DirInner(buildLook(bodyType, combo.patch), content, { still: true });
        const { root } = parseSvgFragment(markup);
        const rig = new ActorGaitRig(root as unknown as Element);
        const inspected = new Map<string, { sol: { ex: number; ey: number; wx: number; wy: number }; shoulder: { sx: number; sy: number } }>();
        rig.inspect = (side, sol, shoulder) => { inspected.set(side, { sol, shoulder }); };
        const bag = issueBag();
        let checked = 0;

        for (const kind of GAIT_KINDS) {
          const spec = GAIT_SPECS[kind];
          for (const facing of FACINGS) {
            const viewRoot = viewRootOf(root, facing);
            // 骨骼层按「这一层自己的朝向」解算（镜像共用的朝左层用的就是朝右的几何）
            const viewFacing: FacingDir = facing === 'left' && !root.querySelector('.dir-side-left') ? 'right' : facing;
            const view = gaitViewOf(viewFacing);
            const groups = viewRoot.querySelectorAll('.rig-arm');
            if (groups.length < 1) bag.add(`${bodyType}:${combo.id}:${facing} has no rig arm`);

            for (let i = 0; i < PHASES; i++) {
              const phase = i / PHASES;
              inspected.clear();
              rig.apply(makeGaitState(kind, phase, 1), facing);
              const handOf = armHandMappingForFacing(facing);

              for (const armEl of groups) {
                const limb = armEl.getAttribute('data-limb') === 'b' ? 'b' : 'a';
                const joints = armJoints(viewRoot, limb);
                if (!joints) continue;
                const tag = `${bodyType}:${combo.id}:${kind}:${facing}:${i}`;
                const lower = parseLineSegment(joints.lowerEl.getAttribute('d'))!;
                if (kind !== 'skip') {
                  // Plan 77 走 / 跑由 strideArmPose 驱动，肩点随胸廓扭动前移；用 rig.inspect 取本帧同一肩点与 FK 解（相对肩点），核对 DOM 骨点
                  const hit = inspected.get(handOf[limb]);
                  if (!hit) { bag.add(`${tag} missing inspect for ${limb}`); continue; }
                  const sx = hit.shoulder.sx, sy = hit.shoulder.sy;
                  const elbowAt = { x: sx + hit.sol.ex, y: sy + hit.sol.ey };
                  const wristAt = { x: sx + hit.sol.wx, y: sy + hit.sol.wy };
                  if (!lower) { bag.add(`${tag} malformed forearm`); continue; }
                  if (dist(joints.shoulder, { x: sx, y: sy }) > 0.1) bag.add(`${tag} shoulder off stride FK`);
                  if (dist(joints.elbow, elbowAt) > 0.1) bag.add(`${tag} elbow off stride FK`);
                  if (dist(joints.wrist, wristAt) > 0.1) bag.add(`${tag} wrist off stride FK`);
                  if (dist(lower[0]!, elbowAt) > 0.1) bag.add(`${tag} forearm start off stride FK`);
                  checked += 1;
                  continue;
                }
                const ends = (armEl.getAttribute('data-ends') ?? '').split(',').map(Number);
                const restElbow = (armEl.getAttribute('data-rest-elbow') ?? '').split(',').map(Number);
                const rest: ArmRigRest = {
                  facing: viewFacing,
                  body: bodyType,
                  sx: ends[0],
                  sy: ends[1],
                  ex: restElbow[0],
                  ey: restElbow[1],
                  wx: ends[2],
                  wy: ends[3],
                  inward: limb === 'a' ? 1 : -1,
                };
                const index = limb === 'a' ? 0 : 1;
                // rig 实际使用的有效摆臂规格：侧面投影下跑步按跑步权重收敛（armSpecForView，66 号）；
                // 这里 blend = 1、没有上一步态，所以跑步权重是 1（跑）或 0（走 / 跳步）
                const armSpec = armSpecForView(spec, view, 0);
                const lag = armSpec.lag ?? 0;
                const delay = phase - lag;
                const wristDelay = lag > 0 ? delay - 0.02 : phase;
                const expected = armPoseOf(
                  rest,
                  armSpec,
                  armDriveOf(armSpec, phase, index),
                  view,
                  1,
                  1,
                  1,
                  armDriveOf(armSpec, delay, index),
                  armDriveOf(armSpec, wristDelay, index),
                );

                // 跳步（skip）不走 strideArmPose：肩不动，肘、腕与原有 armPoseOf 解算一致；前臂皮肤线段从肘起
                if (!lower) { bag.add(`${tag} malformed forearm`); continue; }
                if (dist(joints.shoulder, { x: rest.sx, y: rest.sy }) > 1.5) bag.add(`${tag} shoulder moved`);
                if (dist(joints.elbow, { x: expected.ex, y: expected.ey }) > 1.5) bag.add(`${tag} elbow off`);
                if (dist(joints.wrist, { x: expected.wx, y: expected.wy }) > 1.5) bag.add(`${tag} wrist off`);
                if (dist(lower[0], { x: expected.ex, y: expected.ey }) > 1.5) bag.add(`${tag} forearm start off`);
                checked += 1;
              }
            }
          }
        }
        expect(checked, `${bodyType}:${combo.id} arm frames checked`).toBeGreaterThanOrEqual(PHASES * GAIT_KINDS.length * FACINGS.length);
        expect(bag.issues, `${bodyType}:${combo.id}`).toEqual([]);
      }
    }
  });

  it('连续裤筒在腿骨节点里：一条裤线经过髋-膝-踝，静止与逐帧贴合轴线、膝盖无接缝顶点错位、裤脚跟着脚走', () => {
    const pantsCombos = OUTFIT_COMBOS.filter((combo) => combo.hem !== 'skirt');
    for (const bodyType of BODY_TYPES) {
      for (const combo of pantsCombos) {
        const markup = renderCharacter4DirInner(buildLook(bodyType, combo.patch), content, { still: true });
        const { root } = parseSvgFragment(markup);
        const rig = new ActorGaitRig(root as unknown as Element);
        const bag = issueBag();
        const restTransforms = new Map<FacingDir, (string | null)[]>();
        let frames = 0;

        const isShorts = combo.hem === 'shorts';

        // ── 静止结构 ──
        for (const facing of ['right', 'down', 'up'] as const) {
          const viewRoot = viewRootOf(root, facing);
          const tag = `${bodyType}:${combo.id}:${facing}`;
          restTransforms.set(facing, tubeNodesOf(viewRoot).map((el) => el.getAttribute('transform')));
          const legs = legsOf(viewRoot);
          if (legs.length !== 2) bag.add(`${tag} has ${legs.length} rig legs`);
          if (viewRoot.querySelectorAll('.rig-tube').length > 0) bag.add(`${tag} standing rig legs still use split rig-tube rects`);

          for (const leg of legs) {
            const where = `${tag} limb ${leg.limb}`;
            if (!leg.pantsGroup || !leg.pantsFill) {
              bag.add(`${where} has no continuous .rig-pants group / fill path`);
              continue;
            }
            if (leg.pantsGroup.getAttribute('data-kind') !== (isShorts ? 'shorts' : 'pants')) bag.add(`${where} wrong pants kind`);
            const w = Number(leg.pantsFill.getAttribute('stroke-width'));
            const thighSkin = parseRect(leg.thighBone.children.find((c) => c.tag === 'rect'));
            if (thighSkin && w < thighSkin.w + 2) bag.add(`${where} pant stroke width ${w} does not cover thigh skin ${thighSkin.w} by 1px each side`);

            const pts = polylinePointsInCanvas(leg.pantsFill, viewRoot);
            const hip = worldPoint(leg.thighBone, viewRoot, leg.hip);
            const knee = worldPoint(leg.shinBone, viewRoot, leg.knee);
            const sole = worldPoint(leg.shinBone, viewRoot, leg.sole);
            const shinLen = dist(knee, sole) || 1;
            const sDir = { x: (sole.x - knee.x) / shinLen, y: (sole.y - knee.y) / shinLen };
            const alongShin = (p: Pt) => (p.x - knee.x) * sDir.x + (p.y - knee.y) * sDir.y;
            if (isShorts) {
              if (pts.length !== 2) bag.add(`${where} shorts should be a single straight segment`);
              const endAlongThigh = (pts[1]!.x - knee.x) * ((knee.x - hip.x) / (dist(hip, knee) || 1)) + (pts[1]!.y - knee.y) * ((knee.y - hip.y) / (dist(hip, knee) || 1));
              if (endAlongThigh > -4) bag.add(`${where} shorts hem reached knee`);
              continue;
            }
            if (pts.length !== 3) { bag.add(`${where} long pants should be hip->knee->hem (3 points), got ${pts.length}`); continue; }
            if (dist(pts[1]!, knee) > 0.8) bag.add(`${where} rest knee vertex ${dist(pts[1]!, knee).toFixed(2)}px from solved knee`);
            if (leg.shinTubeOverBoot !== (combo.hem === 'overBoot')) bag.add(`${where} over-boot order ${leg.shinTubeOverBoot}, expected ${combo.hem === 'overBoot'}`);
            const outerHemAlong = alongShin(pts[2]!) + w * 0.5;
            const shinSkin = parseRect(leg.shinBone.children.find((c) => c.tag === 'rect'));
            if (shinSkin) {
              const skinBottomWorld = worldPoint(leg.shinBone, viewRoot, { x: shinSkin.x, y: shinSkin.y + shinSkin.h });
              const skinBottomAlong = alongShin(skinBottomWorld);
              if (combo.hem !== 'tucked' && outerHemAlong < skinBottomAlong - 0.5) bag.add(`${where} outer hem ${outerHemAlong.toFixed(1)} above skin bottom ${skinBottomAlong.toFixed(1)}`);
            }
          }
        }

        // ── 逐帧 ──
        for (const kind of GAIT_KINDS) {
          for (const facing of FACINGS) {
            const viewRoot = viewRootOf(root, facing);
            const rest = restTransforms.get(facing === 'left' && !root.querySelector('.dir-side-left') ? 'right' : facing)!;
            for (let i = 0; i < PHASES; i++) {
              rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
              frames += 1;
              const tag = `${bodyType}:${combo.id}:${kind}:${facing}:${i}`;

              // 长裤 wrapper 组自身 transform 不被改写；短裤由 Plan 77 bindShorts 在 wrapper 写 matrix(...) 抵消小腿缩放剪切（readShorts 同口径连读），要求数值有限
              tubeNodesOf(viewRoot).forEach((el, k) => {
                const tf = el.getAttribute('transform');
                if (isShorts) {
                  if (tf !== null && tf.trim() !== '') {
                    const m = /^matrix\(([^)]+)\)$/.exec(tf.trim());
                    const vals = m ? m[1]!.trim().split(/[\s,]+/).map(Number) : [];
                    if (!m || vals.length !== 6 || !vals.every(Number.isFinite)) bag.add(`${tag} shorts wrapper transform unexpected: ${tf}`);
                  }
                } else if (tf !== rest[k]) {
                  bag.add(`${tag} pants wrapper transform was rewritten`);
                }
              });

              for (const leg of legsOf(viewRoot)) {
                if (!leg.pantsFill || !leg.pantsGroup) { bag.add(`${tag} missing continuous pants`); continue; }
                const hip = worldPoint(leg.thighBone, viewRoot, leg.hip);
                const knee = worldPoint(leg.shinBone, viewRoot, leg.knee);
                const sole = worldPoint(leg.shinBone, viewRoot, leg.sole);
                const tLen = dist(hip, knee) || 1;
                const tDir = { x: (knee.x - hip.x) / tLen, y: (knee.y - hip.y) / tLen };
                const sLen = dist(knee, sole) || 1;
                const sDir = { x: (sole.x - knee.x) / sLen, y: (sole.y - knee.y) / sLen };
                const latT = (p: Pt) => Math.abs(tDir.x * (p.y - hip.y) - tDir.y * (p.x - hip.x));
                const latS = (p: Pt) => Math.abs(sDir.x * (p.y - knee.y) - sDir.y * (p.x - knee.x));
                const alongS = (p: Pt) => (p.x - knee.x) * sDir.x + (p.y - knee.y) * sDir.y;

                const w = Number(leg.pantsFill.getAttribute('stroke-width'));
                if (!Number.isFinite(w) || w <= 0) { bag.add(`${tag} invalid stroke-width`); continue; }
                const pts = polylinePointsInCanvas(leg.pantsFill, viewRoot);
                if (pts.length < 2) { bag.add(`${tag} malformed pants d`); continue; }

                if (isShorts) {
                  const end = pts[pts.length - 1]!;
                  const alongThighFromKnee = (p: Pt) => (p.x - knee.x) * tDir.x + (p.y - knee.y) * tDir.y;
                  if (latT(end) > 1.2) bag.add(`${tag} shorts hem off thigh axis ${latT(end).toFixed(2)}`);
                  // 正背面跑步极端透视缩短时大腿投影可短至 ~0.7px（已签收基线）：裤脚阈值按大腿投影长比例收敛，正常帧仍严格 ≤ -6px，且绝不许到达膝盖
                  if (alongThighFromKnee(end) > -Math.min(6, tLen * 0.25)) bag.add(`${tag} shorts hem ${alongThighFromKnee(end).toFixed(1)} dropped to knee`);
                  continue;
                }
                if (pts.length !== 3) { bag.add(`${tag} pants polyline not 3 points`); continue; }
                const [top, mid, hem] = pts as [Pt, Pt, Pt];
                if (latT(top) > 1.2) bag.add(`${tag} pant start off thigh axis ${latT(top).toFixed(2)}`);
                if (Math.hypot(mid.x - knee.x, mid.y - knee.y) > 0.8) bag.add(`${tag} knee vertex detached from solved knee`);
                if (latS(hem) > 1.2) bag.add(`${tag} pant hem off shin axis ${latS(hem).toFixed(2)}`);
                const outerAlong = alongS(hem) + w * 0.5;
                if (outerAlong < sLen * 0.6 || outerAlong > sLen + 16) bag.add(`${tag} hem ${outerAlong.toFixed(1)} outside ankle range`);

                // 侧条 / 缝线为一条连续路径跨过膝盖（从裤腰起点一直连到裤脚，不在膝盖断开成两截）
                for (const layer of ['stripe', 'seam']) {
                  const deco = leg.pantsGroup.querySelector(`[data-pant-layer="${layer}"]`);
                  if (!deco) continue;
                  const d = deco.getAttribute('d') ?? '';
                  if ((d.match(/M/g) ?? []).length !== 1) { bag.add(`${tag} ${layer} broken into multiple subpaths`); continue; }
                  const dPts = polylinePointsInCanvas(deco, viewRoot);
                  if (dPts.length < 2 || dist(dPts[0]!, top) > w + 2 || dist(dPts[dPts.length - 1]!, hem) > w + 2) {
                    bag.add(`${tag} ${layer} does not span continuously from hip to hem across knee`);
                  }
                }
              }
            }
          }
        }
        expect(frames, `${bodyType}:${combo.id} leg frames`).toBe(GAIT_KINDS.length * FACINGS.length * PHASES);
        expect(bag.issues, `${bodyType}:${combo.id}`).toEqual([]);
      }
    }
  });

  it('穿长袖外套（outerwear_denim）时内层卫衣袖片整层不画，外套袖片在 32 相位侧走 / 侧跑里真实随手臂前后摆动', () => {
    const combo = comboOf('denim_hoodie_wide_rainboots');
    for (const bodyType of BODY_TYPES) {
      const markup = renderCharacter4DirInner(buildLook(bodyType, combo.patch), content, { still: true });
      const { root } = parseSvgFragment(markup);
      const rig = new ActorGaitRig(root as unknown as Element);
      const bag = issueBag();

      if (root.querySelectorAll('.rig-sleeve-stroke[data-garment="top_hoodie_star"]').length !== 0) bag.add(`${bodyType} inner hoodie sleeves are still drawn`);
      // 每个视角每只手臂都有外套袖片（上臂 + 前臂）
      for (const facing of ['right', 'down', 'up'] as const) {
        const viewRoot = viewRootOf(root, facing);
        for (const limb of LIMBS) {
          const outer = viewRoot.querySelectorAll(`.rig-sleeve-stroke[data-garment="outerwear_denim"][data-limb="${limb}"]`);
          if (!outer.some((el) => el.getAttribute('data-seg') === 'upper')) bag.add(`${bodyType}:${facing} limb ${limb} has no outer upper sleeve`);
          if (!outer.some((el) => el.getAttribute('data-seg') === 'fore')) bag.add(`${bodyType}:${facing} limb ${limb} has no outer fore sleeve`);
        }
      }

      for (const facing of ['right', 'left'] as const) {
        const viewRoot = viewRootOf(root, facing);
        const pick = (): Pt => {
          const stroke = viewRoot.querySelector('.rig-sleeve-stroke[data-garment="outerwear_denim"][data-limb="a"][data-seg="upper"]');
          return parseLineSegment(stroke?.getAttribute('d') ?? null)![1];
        };
        rig.apply(null, facing);
        const rest = pick();
        for (const kind of ['walk', 'run'] as const) {
          const tips: Pt[] = [];
          for (let i = 0; i < PHASES; i++) {
            rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
            tips.push(pick());
          }
          const tag = `${bodyType}:${facing}:${kind}`;
          // 外套上臂袖片末端相对肘关节静止位置的前后位移：有前摆也有后摆，且和这只手臂的肘完全同步（零滞后）
          const elbows: Pt[] = [];
          for (let i = 0; i < PHASES; i++) {
            rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
            elbows.push(armJoints(viewRoot, 'a')!.elbow);
          }
          expect(Math.max(...tips.map((p) => p.x)) - rest.x, `${tag} outer sleeve forward swing`).toBeGreaterThan(3);
          expect(rest.x - Math.min(...tips.map((p) => p.x)), `${tag} outer sleeve backward swing`).toBeGreaterThan(3);
          for (let i = 0; i < PHASES; i++) {
            if (dist(tips[i], elbows[i]) > 0.5) bag.add(`${tag}:${i} outer sleeve tip left the elbow by ${dist(tips[i], elbows[i]).toFixed(2)}`);
          }
        }
      }
      expect(bag.issues, bodyType).toEqual([]);
    }
  });

  it('整体协调：侧走 / 侧跑摆臂前后对称且跑步摆幅更大、手臂与对侧腿同相（与同侧腿反相）、袖片与自己的手臂同步、上下走 / 上下跑两臂反相且透视幅值均衡', () => {
    for (const bodyType of BODY_TYPES) {
      const markup = renderCharacter4DirInner(buildLook(bodyType, comboOf('hoodie_jeans').patch), content, { still: true });
      const { root } = parseSvgFragment(markup);
      const rig = new ActorGaitRig(root as unknown as Element);

      for (const facing of ['right', 'left'] as const) {
        const viewRoot = viewRootOf(root, facing);
        const spanOf: Record<'walk' | 'run', number> = { walk: 0, run: 0 };
        for (const kind of ['walk', 'run'] as const) {
          const armA: number[] = [];
          const armB: number[] = [];
          const legA: number[] = [];
          const legB: number[] = [];
          const sleeveA: number[] = [];
          for (let i = 0; i < PHASES; i++) {
            rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
            // 肘相对肩的前后位移（视角画布坐标，x 向前为正）
            const a = armJoints(viewRoot, 'a')!;
            const b = armJoints(viewRoot, 'b')!;
            armA.push(a.elbow.x - a.shoulder.x);
            armB.push(b.elbow.x - b.shoulder.x);
            // 上臂袖片末端相对肩的前后位移
            const stroke = viewRoot.querySelector('.rig-sleeve-stroke[data-limb="a"][data-seg="upper"]');
            sleeveA.push(parseLineSegment(stroke?.getAttribute('d') ?? null)![1].x - a.shoulder.x);
            // 脚底相对静止位置的前后位移（经小腿骨 transform 之后）
            for (const [limb, out] of [['a', legA], ['b', legB]] as const) {
              const leg = legsOf(viewRoot).find((l) => l.limb === limb);
              expect(leg, `${bodyType}:${facing}:${kind} leg ${limb}`).toBeDefined();
              out.push(worldPoint(leg!.shinBone, viewRoot, leg!.sole).x - leg!.sole.x);
            }
          }
          const tag = `${bodyType}:${facing}:${kind}`;
          // 前后摆对称：肩 → 肘的水平位移有正有负，比例在 0.5–2 之间
          const fwd = Math.max(...armA);
          const back = Math.min(...armA);
          expect(fwd, `${tag} forward arm swing`).toBeGreaterThan(4);
          expect(back, `${tag} backward arm swing`).toBeLessThan(-4);
          const ratio = Math.abs(fwd) / Math.abs(back);
          expect(ratio, `${tag} front/back swing symmetry`).toBeGreaterThan(0.5);
          expect(ratio, `${tag} front/back swing symmetry`).toBeLessThan(2.0);
          spanOf[kind] = fwd - back;
          // 两只手臂反相
          expect(pearson(armA, armB), `${tag} two arms in counterphase`).toBeLessThan(-0.8);
          // 手臂与同侧腿反相、与对侧腿同相（自然步态的交叉协调）
          expect(pearson(armA, legA), `${tag} arm A vs same-side leg A`).toBeLessThan(-0.5);
          expect(pearson(armA, legB), `${tag} arm A vs opposite leg B`).toBeGreaterThan(0.5);
          // 袖片和自己的手臂同步（袖子不会滞后或超前于手臂）
          expect(pearson(sleeveA, armA), `${tag} sleeve follows its arm`).toBeGreaterThan(0.8);
        }
        expect(spanOf.run, `${bodyType}:${facing} run arm span > walk arm span`).toBeGreaterThan(spanOf.walk);
      }

      // 上下走 / 上下跑：2.5D 透视幅值均衡
      for (const facing of ['down', 'up'] as const) {
        const view = gaitViewOf(facing);
        const stand = resolveLimbPose({ facing, bodyType, pose: 'stand' });
        const rightArm = stand.hands.right.arm;
        const restA: ArmRigRest = {
          body: bodyType,
          facing,
          sx: rightArm.shoulder.x,
          sy: rightArm.shoulder.y,
          ex: rightArm.elbow.x,
          ey: rightArm.elbow.y,
          wx: rightArm.wrist.x,
          wy: rightArm.wrist.y,
          inward: 1,
        };
        for (const kind of ['walk', 'run'] as const) {
          const spec = GAIT_SPECS[kind];
          const ys: number[] = [];
          const xs: number[] = [];
          for (let i = 0; i < PHASES; i++) {
            const p = armPoseOf(restA, spec, armDriveOf(spec, i / PHASES, 0), view, 1);
            ys.push(p.wy);
            xs.push(p.wx);
          }
          expect(Math.max(...ys) - Math.min(...ys), `${bodyType}:${facing}:${kind} vertical 2.5D swing`).toBeGreaterThanOrEqual(7);
          expect(Math.max(...xs) - Math.min(...xs), `${bodyType}:${facing}:${kind} horizontal pendulum`).toBeGreaterThanOrEqual(3);
        }
        // 正 / 背面也用真实 DOM 过一遍：袖口逐帧贴着手腕，两臂上下反相
        const viewRoot = viewRootOf(root, facing);
        for (const kind of ['walk', 'run'] as const) {
          const ysA: number[] = [];
          const ysB: number[] = [];
          const bag = issueBag();
          for (let i = 0; i < PHASES; i++) {
            rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
            for (const [limb, out] of [['a', ysA], ['b', ysB]] as const) {
              const joints = armJoints(viewRoot, limb);
              if (!joints) {
                bag.add(`${bodyType}:${facing}:${kind}:${i} limb ${limb} has no arm`);
                out.push(0);
                continue;
              }
              // 画到手腕的前臂袖片（span 0..1；选择器里不能带逗号，span 在这里比对）
            const stroke = viewRoot
              .querySelectorAll(`.rig-sleeve-stroke[data-limb="${limb}"][data-seg="fore"]`)
              .find((el) => el.getAttribute('data-span') === '0,1');
              const tip = parseLineSegment(stroke?.getAttribute('d') ?? null)?.[1];
              if (!tip) {
                bag.add(`${bodyType}:${facing}:${kind}:${i} limb ${limb} has no fore sleeve`);
                out.push(0);
                continue;
              }
              if (dist(tip, joints.wrist) > 0.5) bag.add(`${bodyType}:${facing}:${kind}:${i} limb ${limb} sleeve tip left the wrist`);
              out.push(tip.y);
            }
          }
          expect(bag.issues, `${bodyType}:${facing}:${kind}`).toEqual([]);
          // 袖口上下摆幅 ≥ 5，两臂反相
          expect(Math.max(...ysA) - Math.min(...ysA), `${bodyType}:${facing}:${kind} sleeve cuff vertical swing`).toBeGreaterThanOrEqual(5);
          // 摆臂波形含约 20% 半周期偶次谐波（签收曲线非纯正弦），基频分量严格反相、波谷错开半周期（PHASES/2 帧 ± 3）
          expect(pearson(fundamentalHarmonic(ysA), fundamentalHarmonic(ysB)), `${bodyType}:${facing}:${kind} fundamental arm swing in counterphase`).toBeLessThan(-0.95);
          const argMin = (arr: readonly number[]) => arr.indexOf(Math.min(...arr));
          const rawOffset = ((argMin(ysB) - argMin(ysA)) % PHASES + PHASES) % PHASES;
          const halfSep = Math.min(rawOffset, PHASES - rawOffset);
          expect(Math.abs(halfSep - PHASES / 2), `${bodyType}:${facing}:${kind} arm valleys half a cycle apart`).toBeLessThanOrEqual(3);
        }
      }

      // 背面视角：手掌在后背身体与背包之前，绝不透出到后背或背包之上；穿新管线服饰时同样成立
      const backBag = {
        instanceId: 'bp_frame_1',
        defId: 'carry.backpack.basic' as const,
        skinId: 'bag_star_pack',
        ownerId: 'p1',
        location: { kind: 'equipped' as const, slot: 'back' as const },
      };
      for (const combo of OUTFIT_COMBOS) {
        const svg = renderCharacterSVG(buildLook(bodyType, combo.patch), content, {
          facing: 'up',
          still: true,
          equippedBags: { backBag },
        });
        const handIdx = svg.indexOf('class="layer-hand"');
        const backBodyIdx = svg.indexOf('class="layer-back-body');
        const packIdx = svg.indexOf('class="layer-equipped-backpack-back"');
        expect(handIdx, `${bodyType}:${combo.id} back hand`).toBeGreaterThan(-1);
        expect(backBodyIdx, `${bodyType}:${combo.id} back body`).toBeGreaterThan(handIdx);
        expect(packIdx, `${bodyType}:${combo.id} backpack over back`).toBeGreaterThan(backBodyIdx);
      }
    }
  });

  it('静止态（idle）恢复静止后重复调用 apply 产生零多余 DOM 写入', () => {
    for (const bodyType of BODY_TYPES) {
      const markup = renderCharacter4DirInner(buildLook(bodyType, comboOf('denim_hoodie_wide_rainboots').patch), content, { still: true });
      const { root, tracker } = parseSvgFragment(markup);
      const rig = new ActorGaitRig(root as unknown as Element);

      // 先驱动几帧行走，再回到静止
      rig.apply(makeGaitState('walk', 0.25, 1), 'right');
      rig.apply(makeGaitState('walk', 0.5, 1), 'right');
      rig.apply(null, 'right');

      // 静止态下连续 32 帧应零 DOM 写入
      const writesAfterIdle = tracker.writes;
      for (let i = 0; i < PHASES; i++) {
        rig.apply(null, 'right');
        rig.apply(makeGaitState('walk', i / PHASES, 0), 'right');
      }
      expect(tracker.writes - writesAfterIdle, `${bodyType} idle zero DOM writes`).toBe(0);
    }
  });

  it('任意步态驱动后恢复静止：袖片路径回到站立渲染的静止值（逐字一致）', () => {
    for (const bodyType of BODY_TYPES) {
      const markup = renderCharacter4DirInner(buildLook(bodyType, comboOf('denim_hoodie_wide_rainboots').patch), content, { still: true });
      const { root } = parseSvgFragment(markup);
      const before = root.querySelectorAll('.rig-sleeve-stroke').map((el) => el.getAttribute('d'));
      expect(before.length).toBeGreaterThan(0);
      const rig = new ActorGaitRig(root as unknown as Element);
      for (const kind of GAIT_KINDS) {
        for (const facing of FACINGS) {
          for (let i = 0; i < PHASES; i++) rig.apply(makeGaitState(kind, i / PHASES, 1), facing);
          rig.apply(null, facing);
          expect(root.querySelectorAll('.rig-sleeve-stroke').map((el) => el.getAttribute('d')), `${bodyType}:${kind}:${facing} sleeve strokes restored`).toEqual(before);
        }
      }
    }
  });
});
