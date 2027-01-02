/** 背向人物的自由摆臂。装配时只引用原骨骼和服饰，不复制路径、不重排热循环的子树。 */
import type { ArmSolution, HandSide } from '../../../core/scene/movement/upperLimb';
import { svgUid } from '../../../renderers/uid';
import { svgGroup } from '../../dom';

const NS = 'http://www.w3.org/2000/svg';
const bindings = new WeakMap<Element, ReturnType<typeof bindDepth>>();

function source(node: Element) {
  const parent = svgGroup('', { 'data-back-source': '' });
  node.before(parent);
  parent.append(node);
  return parent;
}

function reference(node: Element) {
  if (!node.id) node.id = 'arm-' + svgUid();
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', '#' + node.id);
  return use;
}

/** 单段皮肤继承 .rig-arm 的描边；袖片自身的色宽仍优先。 */
function segment(arm: Element, part: 'upper' | 'fore') {
  const g = svgGroup('');
  for (const attr of ['stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill']) {
    const value = arm.getAttribute(attr);
    if (value !== null) g.setAttribute(attr, value);
  }
  // 分层后 <use> 不继承轮廓原父组的墨色和宽度。前臂从肘心截齐，避免圆头压住上臂。
  const edge = arm.querySelector(`[data-arm-edge="${part}"]`);
  if (edge && edge.parentElement) {
    const ink = reference(edge);
    for (const attr of ['stroke', 'stroke-width']) {
      const value = edge.parentElement.getAttribute(attr);
      if (value) ink.setAttribute(attr, value);
    }
    if (part === 'fore') ink.setAttribute('stroke-linecap', 'butt');
    g.append(ink);
  }
  for (const path of arm.querySelectorAll('[data-seg="' + part + '"]')) g.append(reference(path));
  return g;
}

function depthLayer(defs: SVGDefsElement, side: HandSide, depth: 'far' | 'near') {
  const clip = document.createElementNS(NS, 'clipPath');
  clip.id = 'depth-' + svgUid();
  const rect = document.createElementNS(NS, 'rect');
  rect.setAttribute('width', '320');
  rect.setAttribute('height', '400');
  // 以纸娃娃腰线为轴，沿衣摆两侧向外展开。远近层共用斜率和裁切边，手指先随衣摆隐入背面。
  const slope = side === 'left' ? -.55 : .55;
  rect.setAttribute('transform', 'matrix(1 0 ' + slope + ' 1 ' + (-236 * slope) + ' 0)');
  clip.append(rect);
  defs.append(clip);
  const url = 'url(#' + clip.id + ')';
  const group = svgGroup('', { 'data-back-depth': depth, 'data-hand-side': side, display:'none', 'clip-path':url });
  const coversLeft = (side === 'left') === (depth === 'near');
  let lastEdge = NaN;
  return {
    group, url,
    cut(edge: number) {
      if (edge === lastEdge) return;
      lastEdge = edge;
      rect.setAttribute('x', String(coversLeft ? edge - 320 : edge));
    },
  };
}

/** 短发露出两侧裙缘。只转引用组，三个裁切层绕同一肩点转动，不挪动裁切边界。 */
function bindSkirtClearance(arm: Element, side: HandSide, layers: SVGGElement[]) {
  const [x, y, wx, wy] = arm.getAttribute('data-ends')!.split(',').map(Number);
  // 轴线由肩、腕的真实投影决定。只补足裙缘所需夹角，避免与站姿本身的外展叠加。
  const spread = Math.atan2(Math.abs(wx - x), wy - y) * 180 / Math.PI;
  const correction = (21 - spread) * (side === 'left' ? 1 : -1);
  const groups = layers.map(layer => {
    const group = svgGroup('', { 'data-back-drape': side });
    group.append(...layer.children);
    layer.append(group);
    return group;
  });
  let last = 0;
  return (rest: number) => {
    const angle = Math.round(rest * correction * 100) / 100;
    if (angle === last) return;
    last = angle;
    for (const group of groups) {
      if (angle) group.setAttribute('transform', `rotate(${angle} ${x} ${y})`);
      else group.removeAttribute('transform');
    }
  };
}

function bindArm(arm: Element, palm: Element, side: HandSide, legs: Element, body: Element, defs: SVGDefsElement, clearSkirt: boolean) {
  const armSource = source(arm), palmSource = source(palm);
  const far = depthLayer(defs, side, 'far');
  const near = depthLayer(defs, side, 'near');
  // 近、远层都沿用同一袖口层序，避免过体侧时腕根圆点从袖口前闪过。
  function appendArm(layer: SVGGElement, sleeve: Element) {
    const hand = reference(palm);
    if (arm.hasAttribute('data-covered-wrist')) layer.append(hand, sleeve);
    else layer.append(sleeve, hand);
  }
  // 远臂在裤腿之前绘制，与躯干使用相同的局部变换。近臂的肩窝仍在原衣身下。
  appendArm(far.group, reference(arm));
  legs.before(far.group);
  const upper = segment(arm, 'upper');
  upper.setAttribute('clip-path', near.url);
  upper.setAttribute('display', 'none');
  armSource.before(upper);
  appendArm(near.group, segment(arm, 'fore'));
  body.after(near.group);
  const drape = clearSkirt ? bindSkirtClearance(arm, side, [far.group, near.group, upper]) : undefined;
  let mode = 'rest';
  let lastTransform: string | null = null;
  const sign = side === 'left' ? -1 : 1;
  function followTorso(transform: string | null) {
    if (transform === lastTransform) return;
    lastTransform = transform;
    if (transform) far.group.setAttribute('transform', transform);
    else far.group.removeAttribute('transform');
  }
  function setMode(next: 'rest' | 'far' | 'near' | 'cross') {
    if (next === mode) return;
    mode = next;
    const show = (el: Element, on: boolean) => on ? el.removeAttribute('display') : el.setAttribute('display', 'none');
    show(armSource, next === 'rest');
    show(palmSource, next === 'rest');
    show(far.group, next === 'far' || next === 'cross');
    show(upper, next === 'near' || next === 'cross');
    show(near.group, next === 'near' || next === 'cross');
  }
  function place(t: number, center: number, transform: string | null) {
    const edge = t === sign ? 320 : t === -sign ? 0 : Math.round((center + sign * t * 48) * 10) / 10;
    far.cut(edge);
    near.cut(edge);
    followTorso(transform);
    setMode(t === 1 ? 'far' : t === -1 ? 'near' : 'cross');
  }
  return {
    reset() { drape?.(0); followTorso(null); setMode('rest'); },
    stand() { drape?.(1); place(1, 0, null); },
    apply(pose: ArmSolution, sx: number, transform: string | null, weight: number, blend: number) {
      // 解剖 +Z 朝前，背视时是远端。用前臂中点判断进出躯干；经过体侧时，
      // 两个互补裁切面沿臂宽掠过，重合处始终由衣物或皮肤完全覆盖，不做透明淡入。
      const depth = (pose.elbow.z + pose.wrist.z) / 2;
      // 只在短发裙装时让手落回身前；其他造型保持原垂手和收步策略。
      const idleDepth = clearSkirt ? 1 : -1;
      const swing = Math.min(1, weight * 5);
      const t = idleDepth + (Math.max(-1, Math.min(1, depth / 9)) - idleDepth) * swing;
      // 起停沿用整段混合进度；微调到零摆幅时肩角随同一权重连续回落。
      drape?.(1 - Math.min(blend, swing));
      place(t, sx + (pose.ex + pose.wx) / 3, transform);
    },
  };
}

function bindDepth(torso: Element, legs: Element, body: Element, mirrors: Element | null, clearSkirt: boolean) {
  const defs = document.createElementNS(NS, 'defs');
  torso.before(defs);
  const arms: Partial<Record<HandSide, ReturnType<typeof bindArm>>> = {};
  for (const side of ['left', 'right'] as const) {
    const limb = side === 'left' ? 'a' : 'b';
    const arm = body.querySelector('.rig-arm[data-limb="' + limb + '"][data-action="stand"]');
    const palm = torso.querySelector('.layer-hand[data-hand="' + side + '"][data-grip="relaxed"]');
    if (arm && palm) arms[side] = bindArm(arm, palm, side, legs, body, defs, clearSkirt);
  }
  let active = false;
  function activate() {
    if (!active) mirrors?.setAttribute('display', 'none');
    active = true;
  }
  return {
    clearSkirt,
    stand() {
      activate();
      arms.left?.stand();
      arms.right?.stand();
    },
    apply(side: HandSide, pose: ArmSolution, sx: number, transform: string | null, weight: number, blend: number) {
      activate();
      arms[side]?.apply(pose, sx, transform, weight, blend);
    },
    reset() {
      if (!active) return;
      active = false;
      mirrors?.removeAttribute('display');
      arms.left?.reset();
      arms.right?.reset();
    },
  };
}

/** 在背视自由双臂绑定时装配一次。无原生 SVG 的几何采样仍直接读取原手臂。 */
export function projectedBackArmsOf(view: Element) {
  if (!view.ownerDocument?.createElementNS) return;
  const torso = view.querySelector('.rig-torso'), legs = view.querySelector('.rig-legs');
  const body = torso?.querySelector(':scope > .layer-back-body');
  if (!torso || !legs || !body) return;
  const existing = bindings.get(body);
  if (existing) return existing;
  const mirrors = torso.querySelector(':scope > .layer-back-palms');
  const hair = torso.querySelector(':scope > .layer-back-hair');
  const length = hair?.getAttribute('data-hair-length');
  const clearSkirt = (length === 'buzz' || length === 'short') && !!body.querySelector('.rig-skirt');
  const depth = bindDepth(torso, legs, body, mirrors, clearSkirt);
  bindings.set(body, depth);
  return depth;
}
