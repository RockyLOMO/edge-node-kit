/**
 * 77 号人物投影附层。在角色装配时一次性备齐鞋跟、鞋头和底纹。
 * 求解器负责踝关节的位姿，鞋履仅在该关节的局部坐标中改变可见面。
 */
import type { GaitView, LegRigRest } from '../../../core/scene/movement/gait';
import {
  HUMAN_STRIDE_ARM, STRIDE_ANKLE_HEIGHT, STRIDE_HEEL, STRIDE_TOE, type HumanGait3DLegPose,
} from '../../../core/scene/movement/humanGait3d';
import { outsoleOf } from '../../../renderers/actor/shoeArt';
import { svgUid } from '../../../renderers/uid';
import type { PantRuntimeParams } from '../../../renderers/actor/pantArt';
import { pantHemBottomPoint } from '../../../renderers/actor/pantArt';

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
  const back = direction.includes('dir-up');
  const edge = shoe.getAttribute('data-edge') ?? '#573948';
  const top = Number(shoe.getAttribute('data-top') ?? -11);
  const outsole = outsoleOf(shoe.getAttribute('data-outsole'));
  const upper = back ? panel(foot, 'heel') : shoe;
  if (back) {
    // 转身时仅切换后跟投影视图。引用同一只鞋的后帮，避免走跑时用通用色块遮掉原款细节。
    const id = `heel_${svgUid()}`;
    shoe.firstElementChild!.setAttribute('id', id);
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', `#${id}`);
    upper.appendChild(use);
  }
  const sole = panel(foot, 'sole');
  path(sole, outsole.contour, outsole.fill, edge, 1.2);
  path(sole, outsole.tread, 'none', edge, outsole.width).setAttribute('data-shoe-tread', '');
  return { shoe, tf, upper, sole, top };
}

/** 由人物骨架在挂载、换装时调用；每个方向的鞋归属于它自己的 rig-foot。 */
export function prepareProjectedShoes(root: Element): void {
  for (const foot of root.querySelectorAll('.rig-foot')) {
    const shoe = foot.querySelector('.layer-shoe');
    if (!shoe || shoeLayers.has(foot)) continue;
    const direction = (foot.closest('.dir-view') ?? root).getAttribute('class') ?? '';
    shoeLayers.set(foot, buildShoe(foot, shoe, direction));
  }
}

/** 保存第一次绑定时的静止值；同值不写，方向切换、停步均可无损恢复。 */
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
  const { shoe, tf, upper, sole, top } = layers;
  if (!upper || !sole || top === undefined) {
    const shape = attribute(shoe, 'transform');
    // 侧面角度由 rig-foot 绕踝旋转，鞋型本身的橡胶底下缘在局部 y=3.6。
    return { apply: (_pitch: number, blend: number) => shape(`${tf} translate(0 ${f(-3.6 * blend)})`), reset: () => shape() };
  }
  const visible = attribute(shoe, 'display');
  const face = attribute(upper, 'display'), surface = attribute(sole, 'display');
  const faceTf = attribute(upper, 'transform'), surfaceTf = attribute(sole, 'transform');
  const back = view === 'back';
  const toe = back ? undefined : attribute(upper, 'data-shoe-view');
  return {
    apply(pitch: number, blend: number) {
      // 相机俯视 12°，鞋口固定在本款鞋帮高度，只有足尖/后跟向镜头翻起后露出底纹。
      const angle = ((back ? pitch : -pitch) * blend - HUMAN_STRIDE_ARM.cameraDeg) * Math.PI / 180;
      const s = Math.sin(angle), h = STRIDE_ANKLE_HEIGHT * (Math.cos(angle) - 1);
      const depth = h - (back ? STRIDE_HEEL : STRIDE_TOE) * s;
      const bottom = depth + (back ? 4 : 5);
      const stretch = Math.min(1.35, Math.max(.48, (bottom - top) / ((back ? 6 : 8) - top)));
      if (back) visible('none');
      toe?.('toe');
      face(null);
      faceTf(`${tf} translate(0 ${top}) scale(1 ${f(stretch)}) translate(0 ${-top})`);
      surface(s > .012 ? null : 'none');
      if (s > .012) surfaceTf(`${tf} translate(0 ${f(depth)}) scale(1 ${f(s)})${back ? '' : ' translate(0 31) scale(1 -1)'}`);
      else if (!blend) surfaceTf();
    },
    reset() { visible(); toe?.(); face(); surface(); faceTf(); surfaceTf(); },
  };
}

function bindCalf(foot: Element, rest: LegRigRest) {
  const shin = foot.parentNode as Element | null;
  const skin = shin?.querySelector('[data-leg-surface="shin-axis"]');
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

/** 正背抬脚时，踝可能在画面中高过膝。把反折到鞋底以下的内芯和腿部遮住，
 * 裤口以踝为界，腰部仍接真实髋点。所有节点只在绑定时查询。 */
function bindLongPants(foot: Element, pants: Element, rest: LegRigRest) {
  const ankle = { x: rest.soleX, y: rest.soleY - STRIDE_ANKLE_HEIGHT };
  const shin = foot.parentNode as Element;
  const thigh = shin.closest('.dir-view')?.querySelector(`.rig-thigh[data-limb="${shin.getAttribute('data-limb')}"]`);
  const calf = shin.querySelector('[data-leg-surface="shin-axis"]');
  const thighDisplay = thigh && attribute(thigh, 'display');
  const calfDisplay = calf && attribute(calf, 'display');
  const cut = attribute(pants, 'clip-path');
  // 反向裤片的局部上界是膝点。在距膝一段小腿长处截去内芯，给裤口墨线留一单位。
  const ankleCut = `inset(${ankle.y - rest.kneeY - 1}px -1px -1px) fill-box`;
  let raised = false;
  function setRaised(value: boolean) {
    if (raised === value) return;
    raised = value;
    if (thighDisplay) thighDisplay(raised ? 'none' : undefined);
    if (calfDisplay) calfDisplay(raised ? 'none' : undefined);
    cut(raised ? ankleCut : undefined);
  }
  return {
    reset: () => setRaised(false),
    isRaised: () => raised,
    apply(delta: number, blend: number) {
      setRaised((ankle.y - rest.kneeY) * (1 - blend) + delta * blend < 0);
    },
    params(params: PantRuntimeParams, scale: number, blend: number) {
      if (raised) return { ...params, raisedAnkle: ankle };
      // 塞靴时小腿投影可能拉长，保证裤脚至少深入鞋帮。
      if ((params.hemWidth ?? params.width) >= params.width) return params;
      return { ...params, minHemY: ankle.y - 4 / Math.max(1, scale), blend };
    },
  };
}

export interface LongPantHemFit {
  /** 期望裤脚平口下方露出的鞋高（u，与站姿裤脚露鞋高度一致，默认 10.5） */
  readonly visibleShoe?: number;
  /** 安全 hemPathT 区间：hem 始终位于膝踝连线中点以下至踝下 10% 之间，绝不接近膝盖折叠区 */
  readonly minT?: number;
  readonly maxT?: number;
  /** 触发修正的露鞋容差（u）：仅当本帧露鞋比 visibleShoe 少超过该值才抬裤脚，正常帧完全不改 */
  readonly tolerance?: number;
}

/** 正式默认长裤防吞鞋安全收口参数（已验收转正；仅吞鞋帧介入，塞靴/抬踝/侧视/短裤不动） */
export const DEFAULT_LONG_PANT_HEM_FIT: Readonly<Required<LongPantHemFit>> = {
  visibleShoe: 10.5,
  minT: 0.5,
  maxT: 1.1,
  tolerance: 1,
};

type Mat2D = { a: number; b: number; c: number; d: number; e: number; f: number };
function toRootMatrix(svg: SVGSVGElement, el: Element): Mat2D | null {
  const g = el as SVGGraphicsElement;
  const mRoot = svg.getScreenCTM();
  const mEl = typeof g.getScreenCTM === 'function' ? g.getScreenCTM() : null;
  if (!mRoot || !mEl) return null;
  const m = mRoot.inverse().multiply(mEl);
  return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
}

export function bindProjectedLegArt(foot: Element, pants: Element | undefined, view: GaitView, rest: LegRigRest, hemFit: LongPantHemFit = DEFAULT_LONG_PANT_HEM_FIT) {
  const layers = shoeLayers.get(foot);
  const shoe = layers && bindShoe(layers, view);
  const calf = shoe && bindCalf(foot, rest);
  const shorts = pants?.getAttribute('data-kind') === 'shorts' ? bindShorts(pants, rest) : null;
  const pantsProjection = pants && !shorts && view !== 'side' ? bindLongPants(foot, pants, rest) : null;
  const thigh = Math.hypot(rest.kneeX - rest.hipX, rest.kneeY - rest.hipY);
  const skin = shorts && view === 'side' && bindThigh(foot, rest, thigh);
  let active = false;
  const reset = () => {
    if (!active) return;
    active = false;
    pantsProjection?.reset();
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
      pantsProjection?.reset();
      shorts?.reset();
      calf?.apply();
      shoe.apply(0, 0);
    },
    apply(pose: HumanGait3DLegPose, blend: number) {
      if (!pose.ankle || !blend) return reset();
      active = true;
      pantsProjection?.apply(pose.ankle.y - pose.knee.y, blend);
      calf?.apply();
      if (skin) skin.apply();
      shoe?.apply(pose.footPitchDeg, blend);
    },
    pantParams(params: PantRuntimeParams, hip: { x: number; y: number }, blend: number, scale = 1) {
      const base = ((p: PantRuntimeParams, h: { x: number; y: number }, b: number, sc: number): PantRuntimeParams => {
        if (pantsProjection && b && active) return pantsProjection.params(p, sc, b);
        if (!active || !shorts) return p;
        // 斜投影改变小腿局部坐标中的大腿长度。扣回 pantGeometry 的圆头半径，
        // 让裤口、翻边和缝线共享同一个相对髋膝位置，不随小腿缩放而滑到膝盖上。
        const dx = rest.kneeX - h.x, dy = rest.kneeY - h.y;
        // 即使髋膝投影不足一单位，横向补偿也必须用单位轴，否则会把裤口连同翻边一起压窄。
        const length = Math.hypot(dx, dy);
        const stretch = length ? shorts.correct(dx / length, dy / length, sc) : shorts.correct(0, 1, sc);
        const radius = p.width / 2;
        const hem = Math.min(.72, Math.max(.5, p.thighCoverT + radius / Math.max(1, thigh)));
        const target = length ? hem - radius / length : 0;
        return {
          ...p, thighCoverT: p.thighCoverT + (target - p.thighCoverT) * b,
          topExtend: p.topExtend / stretch, cuffHeight: p.cuffHeight / stretch,
        };
      })(params, hip, blend, scale);
      // 塞靴与抬脚翻折一律保持原公共几何，不碰。
      const isTucked = base.minHemY !== undefined || (base.hemWidth ?? base.width) < base.width;
      if (!hemFit || view === 'side' || !pantsProjection || !active || !blend || isTucked || pantsProjection.isRaised() || base.raisedAnkle) return base;

      const footSvg = foot as SVGGraphicsElement;
      const svg = footSvg.ownerSVGElement;
      const shinEl = foot.parentNode as Element | null;
      if (!svg || !shinEl || typeof footSvg.getBBox !== 'function') return base;
      const mPant = toRootMatrix(svg, shinEl);
      const mFoot = toRootMatrix(svg, foot);
      if (!mPant || !mFoot) return base;

      // 当前鞋在 root 画布坐标系中的真实包围盒（与视觉渲染位置一致）
      const fb = footSvg.getBBox();
      const corners = [[fb.x, fb.y], [fb.x + fb.width, fb.y], [fb.x, fb.y + fb.height], [fb.x + fb.width, fb.y + fb.height]]
        .map(([x, y]) => ({ x: mFoot.a * x! + mFoot.c * y! + mFoot.e, y: mFoot.b * x! + mFoot.d * y! + mFoot.f }));
      const shoeBottom = Math.max(...corners.map(p => p.y));
      if (!Number.isFinite(shoeBottom) || shoeBottom <= 0) return base;

      // 裤片局部坐标经 mPant 映射到 root 画布；平口中心随 hemPathT 严格线性，闭式精确求解
      const tipCanvasY = (t: number) => {
        const p = pantHemBottomPoint(hip, rest, { ...base, hemPathT: t });
        return mPant.b * p.x + mPant.d * p.y + mPant.f;
      };
      const targetTipY = shoeBottom - (hemFit.visibleShoe ?? 10.5);
      // 最小干预：仅当当前裤脚平口低于目标（吞鞋）才修正；原本正常的帧原样返回 base
      const baseTipY = tipCanvasY(base.hemPathT);
      if (baseTipY <= targetTipY + (hemFit.tolerance ?? 1)) return base;
      const y0 = tipCanvasY(0), y1 = tipCanvasY(1);
      if (Math.abs(y1 - y0) < 1e-3) return base;
      const t = (targetTipY - y0) / (y1 - y0);
      const minT = hemFit.minT ?? 0.5, maxT = hemFit.maxT ?? 1.1;
      if (!Number.isFinite(t) || t < minT || t > maxT) return base;
      return { ...base, hemPathT: t };
    },
  };
}
