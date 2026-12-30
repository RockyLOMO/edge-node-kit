/**
 * 77 号沙盒投影附层。在角色装配时一次性备齐鞋跟、鞋头和底纹。
 * 求解器负责踝关节的位姿，鞋履仅在该关节的局部坐标中改变可见面。
 */
import type { GaitView, LegRigRest } from '../../../core/scene/movement/gait';
import {
  HUMAN_STRIDE_ARM, STRIDE_ANKLE_HEIGHT, STRIDE_HEEL, STRIDE_TOE, type HumanGait3DLegPose,
} from '../../../core/scene/movement/humanGait3d';
import type { PantRuntimeParams } from '../../../renderers/actor/pantArt';

const f = (n: number) => String(Math.round(n * 100) / 100);
const NS = 'http://www.w3.org/2000/svg';
const shoeLayers = new WeakMap<Element, ReturnType<typeof buildShoe>>();

function path(group: Element, d: string, fill: string, stroke: string, width: number) {
  const el = document.createElementNS(NS, 'path');
  el.setAttribute('d', d);
  el.setAttribute('fill', fill);
  el.setAttribute('stroke', stroke);
  el.setAttribute('stroke-width', String(width));
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  return group.appendChild(el);
}

function panel(foot: Element, name: string) {
  const group = document.createElementNS(NS, 'g');
  group.setAttribute('data-shoe-view', name);
  group.setAttribute('display', 'none');
  return foot.appendChild(group);
}

function buildShoe(foot: Element, shoe: Element, direction: string) {
  const tf = shoe.getAttribute('transform') ?? '';
  if (direction.includes('dir-side')) return { shoe, tf };
  const body = shoe.firstElementChild;
  const fill = body?.getAttribute('fill') ?? '#76A5DB';
  const edge = body?.getAttribute('stroke') ?? '#343758';
  const back = direction.includes('dir-up');
  const upper = panel(foot, back ? 'heel' : 'toe');
  if (back) {
    // 背向镜头时只见后帮和提环，鞋面的鞋带藏在另一面。
    path(upper, 'M-9.6 -10Q0 -6 9.6 -10Q12.5 1 10 6Q0 10 -10 6Q-12.5 1 -9.6 -10Z', fill, edge, 1.3);
    path(upper, 'M-10 2Q0 5 10 2L10 6Q0 10 -10 6Z', '#FFF8EE', edge, 1);
    path(upper, 'M0 -9V-1', 'none', edge, 3.2);
    path(upper, 'M0 -8V-4', 'none', '#FFF8EE', 1.4);
  } else {
    // 原鞋面的花色、扣带与鞋舌保留，补上鞋头弧线。
    path(upper, 'M-10 2Q0 -1 10 2Q0 8 -10 2Z', fill, edge, .8);
    path(upper, 'M-4 2Q0 1 4 2', 'none', '#FFFFFF', 1.4);
  }
  const sole = panel(foot, 'sole');
  path(sole, 'M-9 5Q-9 0 0 0Q9 0 9 5L8 12Q12 20 10 26Q8 31 0 31Q-8 31 -10 26Q-12 20 -8 12Z', '#FFF9EA', edge, 1.4);
  path(sole, 'M-6 5H6M-6 9H6M-6.5 17L0 19L6.5 17M-7 22L0 24L7 22M-5 27H5', 'none', '#44435C', 2.4)
    .setAttribute('data-shoe-tread', '');
  return { shoe, tf, upper, sole };
}

/** 只由实验室在挂载、换装时调用；每个方向的鞋归属于它自己的 rig-foot。 */
export function prepareProjectedShoes(root: Element): void {
  for (const foot of root.querySelectorAll('.rig-foot')) {
    const shoe = foot.querySelector('.layer-shoe');
    if (!shoe || shoeLayers.has(foot)) continue;
    const direction = (foot.closest('.dir-view') ?? root).getAttribute('class') ?? '';
    shoeLayers.set(foot, buildShoe(foot, shoe, direction));
  }
}

/** 保存第一次绑定时的静止值；同值不写，方向切换、停步和 A/B 都可无损恢复。 */
function attribute(node: Element, name: string) {
  const rest = node.getAttribute(name);
  let last = rest;
  return (value: string | null = rest) => {
    if (last === value) return;
    last = value;
    if (value === null) node.removeAttribute(name);
    else node.setAttribute(name, value);
  };
}

function bindShoe(layers: ReturnType<typeof buildShoe>, view: GaitView) {
  const { shoe, tf, upper, sole } = layers;
  const shape = attribute(shoe, 'transform');
  if (!upper || !sole) {
    // 侧面角度由 rig-foot 绕踝旋转，鞋型本身的橡胶底下缘在局部 y=3.6。
    return { apply: (_pitch: number, blend: number) => shape(`${tf} translate(0 ${f(-3.6 * blend)})`), reset: () => shape() };
  }
  const visible = attribute(shoe, 'display');
  const face = attribute(upper, 'display'), surface = attribute(sole, 'display');
  const faceTf = attribute(upper, 'transform'), surfaceTf = attribute(sole, 'transform');
  const back = view === 'back';
  // 跑鞋原图的三道斜纹随左右脚镜像，看起来像鞋尖朝内。正面改用对称横带。
  const stripes = !back && shoe.getAttribute('data-style') === 'runner' && shoe.querySelector('path[fill="none"]');
  const laces = stripes ? attribute(stripes, 'd') : undefined;
  return {
    apply(pitch: number, blend: number) {
      // 正、背面相机向下俯视 12°。脚尖或脚跟翻过视线时，底纹投影从薄边连续展开。
      const angle = ((back ? pitch : -pitch) * blend - HUMAN_STRIDE_ARM.cameraDeg) * Math.PI / 180;
      const s = Math.sin(angle), h = STRIDE_ANKLE_HEIGHT * (Math.cos(angle) - 1);
      const depth = h - (back ? STRIDE_HEEL : STRIDE_TOE) * s;
      const bottom = depth + (back ? 4 : 5);
      const top = back ? Math.min(-11, depth - 8) : -11;
      const stretch = Math.max(.62, (bottom - top) / 18);
      const upperTf = `${tf} translate(0 ${f(top)}) scale(1 ${f(stretch)}) translate(0 10)`;
      visible(back ? 'none' : null);
      if (!back) shape(upperTf);
      laces?.('M-4.5 -4H4.5M-5 -1H5');
      face(null);
      faceTf(upperTf);
      surface(s > .012 ? null : 'none');
      if (s > .012) surfaceTf(`${tf} translate(0 ${f(depth)}) scale(1 ${f(s)})`);
      else if (!blend) surfaceTf();
    },
    reset() { shape(); visible(); laces?.(); face(); surface(); faceTf(); surfaceTf(); },
  };
}

function bindCalf(foot: Element, rest: LegRigRest) {
  const shin = foot.parentNode as Element | null;
  const skin = shin?.firstElementChild;
  const rect = skin?.nextElementSibling;
  if (skin?.tagName !== 'path' || rect?.tagName !== 'rect') return;
  const line = attribute(skin, 'd'), show = attribute(rect, 'display');
  // 静态小腿矩形一直画到鞋底。圆头肤色线则正好伸到踝心，始终与鞋帮重叠。
  const d = `M${rest.kneeX} ${rest.kneeY}L${rest.soleX} ${rest.soleY - STRIDE_ANKLE_HEIGHT}`;
  return { apply() { line(d); show('none'); }, reset() { line(); show(); } };
}

/** 侧面站姿的皮肤矩形原绕膝外撇；运动时将它的中心线精确落到大腿骨上。 */
function bindThigh(foot: Element, rest: LegRigRest, length: number) {
  const shin = foot.parentNode as Element | null;
  const skin = shin?.previousElementSibling?.firstElementChild;
  if (skin?.tagName !== 'rect') return;
  const transform = attribute(skin, 'transform');
  const height = attribute(skin, 'height');
  const x = Number(skin.getAttribute('x')) + Number(skin.getAttribute('width')) / 2;
  const y = Number(skin.getAttribute('y'));
  const turn = Math.atan2(rest.hipX - rest.kneeX, rest.kneeY - rest.hipY) * 180 / Math.PI;
  const tf = `translate(${rest.hipX} ${rest.hipY}) rotate(${f(turn)}) translate(${-x} ${-y - 4})`;
  const h = f(length + 11);
  return { apply() { transform(tf); height(h); }, reset() { transform(); height(); } };
}

/** 裤片在小腿节点里。保持髋膝轴不动，只消除小腿缩短投影对裤片横向的缩放、剪切。
 * v 是静止小腿轴，p 是小腿局部坐标里的大腿轴，n 是它的法线。 */
function bindShorts(pants: Element, r: LegRigRest) {
  const tf = attribute(pants, 'transform');
  const dx = r.soleX - r.kneeX, dy = r.soleY - STRIDE_ANKLE_HEIGHT - r.kneeY;
  const length = Math.hypot(dx, dy) || 1;
  const vx = dx / length, vy = dy / length;
  return {
    reset: () => tf(),
    correct(px: number, py: number, scale: number) {
      const nx = -py, ny = px, k = scale * scale - 1;
      const dot = px * vx + py * vy;
      const stretch = Math.sqrt(Math.max(.000001, 1 + k * dot * dot));
      const shear = k * dot * (nx * vx + ny * vy) / (stretch * stretch);
      const ax = (nx - shear * px) * stretch / scale - nx;
      const ay = (ny - shear * py) * stretch / scale - ny;
      const pivot = nx * r.kneeX + ny * r.kneeY;
      const matrix = [1 + ax * nx, ay * nx, ax * ny, 1 + ay * ny, -ax * pivot, -ay * pivot];
      tf(`matrix(${matrix.map(v => v.toFixed(6)).join(' ')})`);
      return stretch;
    },
  };
}

export function bindProjectedLegArt(foot: Element, pants: Element | undefined, view: GaitView, rest: LegRigRest) {
  const layers = shoeLayers.get(foot);
  const shoe = layers && bindShoe(layers, view);
  const calf = shoe && bindCalf(foot, rest);
  const shorts = pants?.getAttribute('data-kind') === 'shorts' ? bindShorts(pants, rest) : null;
  const thigh = Math.hypot(rest.kneeX - rest.hipX, rest.kneeY - rest.hipY);
  const skin = shorts && view === 'side' && bindThigh(foot, rest, thigh);
  let active = false;
  const reset = () => {
    if (!active) return;
    active = false;
    shoe?.reset();
    calf?.reset();
    shorts?.reset();
    if (skin) skin.reset();
  };
  return {
    reset,
    stand() {
      // 站定时骨骼回到静止值，背向镜头的鞋跟沿用零俯仰投影，踝线仍收在鞋帮内。
      if (!shoe || view !== 'back') return reset();
      active = true;
      shorts?.reset();
      calf?.apply();
      shoe.apply(0, 0);
    },
    apply(pose: HumanGait3DLegPose, blend: number) {
      if (!pose.ankle || !blend) return reset();
      active = true;
      calf?.apply();
      if (skin) skin.apply();
      shoe?.apply(pose.footPitchDeg, blend);
    },
    pantParams(params: PantRuntimeParams, hip: { x: number; y: number }, blend: number, scale = 1) {
      if (!active || !shorts) return params;
      // 斜投影改变小腿局部坐标中的大腿长度。扣回 pantGeometry 的圆头半径，
      // 让裤口、翻边和缝线共享同一个相对髋膝位置，不随小腿缩放而滑到膝盖上。
      const dx = rest.kneeX - hip.x, dy = rest.kneeY - hip.y;
      const length = Math.max(1, Math.hypot(dx, dy));
      const stretch = shorts.correct(dx / length, dy / length, scale);
      const radius = params.width / 2;
      const hem = Math.min(.72, Math.max(.5, params.thighCoverT + radius / Math.max(1, thigh)));
      const target = hem - radius / length;
      return {
        ...params, thighCoverT: params.thighCoverT + (target - params.thighCoverT) * blend,
        topExtend: params.topExtend / stretch, cuffHeight: params.cuffHeight / stretch,
      };
    },
  };
}
