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

function bindArm(arm: Element, palm: Element, side: HandSide, legs: Element, body: Element, defs: SVGDefsElement) {
  const armSource = source(arm), palmSource = source(palm);
  const far = depthLayer(defs, side, 'far');
  const near = depthLayer(defs, side, 'near');
  // 远臂在裤腿之前绘制，与躯干使用相同的局部变换。近臂的肩窝仍在原衣身下。
  far.group.append(reference(arm), reference(palm));
  legs.before(far.group);
  const upper = segment(arm, 'upper');
  upper.setAttribute('clip-path', near.url);
  upper.setAttribute('display', 'none');
  armSource.before(upper);
  near.group.append(segment(arm, 'fore'), reference(palm));
  body.after(near.group);
  let mode = 'rest';
  let lastTransform: string | null = null;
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
  return {
    reset() { setMode('rest'); },
    apply(pose: ArmSolution, sx: number, transform: string | null, weight: number) {
      // 解剖 +Z 朝前，背视时是远端。用前臂中点判断进出躯干；经过体侧时，
      // 两个互补裁切面沿臂宽掠过，重合处始终由衣物或皮肤完全覆盖，不做透明淡入。
      const depth = (pose.elbow.z + pose.wrist.z) / 2;
      const sign = side === 'left' ? -1 : 1;
      // 收步、极小摆幅趋于静态的垂手，避免在躯干中线附近反复进出衣摆。
      const t = -1 + (1 + Math.max(-1, Math.min(1, depth / 9))) * Math.min(1, weight * 5);
      const edge = t === sign ? 320 : t === -sign ? 0
        : Math.round((sx + (pose.ex + pose.wx) / 3 + sign * t * 48) * 10) / 10;
      far.cut(edge);
      near.cut(edge);
      if (transform !== lastTransform) {
        lastTransform = transform;
        if (transform) far.group.setAttribute('transform', transform);
        else far.group.removeAttribute('transform');
      }
      setMode(t === 1 ? 'far' : t === -1 ? 'near' : 'cross');
    },
  };
}

function bindDepth(torso: Element, legs: Element, body: Element, mirrors: Element | null) {
  const defs = document.createElementNS(NS, 'defs');
  torso.before(defs);
  const arms: Partial<Record<HandSide, ReturnType<typeof bindArm>>> = {};
  for (const side of ['left', 'right'] as const) {
    const limb = side === 'left' ? 'a' : 'b';
    const arm = body.querySelector('.rig-arm[data-limb="' + limb + '"][data-action="stand"]');
    const palm = torso.querySelector('.layer-hand[data-hand="' + side + '"][data-grip="relaxed"]');
    if (arm && palm) arms[side] = bindArm(arm, palm, side, legs, body, defs);
  }
  let active = false;
  return {
    apply(side: HandSide, pose: ArmSolution, sx: number, transform: string | null, weight: number) {
      if (!active) mirrors?.setAttribute('display', 'none');
      active = true;
      arms[side]?.apply(pose, sx, transform, weight);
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

/** 仅由需要背视深度的调用方在装配、换装时启用。静止仍沿用原节点和遮挡关系。 */
export function prepareProjectedBackArms(root: Element): void {
  const view = root.querySelector('.dir-up');
  if (!view || bindings.has(view)) return;
  const torso = view.querySelector('.rig-torso'), legs = view.querySelector('.rig-legs');
  const body = torso?.querySelector(':scope > .layer-back-body');
  if (!torso || !legs || !body) return;
  const mirrors = torso.querySelector(':scope > .layer-back-palms');
  if (mirrors) torso.querySelector(':scope > .layer-back-hair')?.before(mirrors);
  else body.querySelector('.rig-skirt')?.after(...torso.querySelectorAll(':scope > .layer-hand[data-grip="relaxed"]'));
  bindings.set(view, bindDepth(torso, legs, body, mirrors));
}

export function projectedBackArmsOf(view: Element) { return bindings.get(view); }
