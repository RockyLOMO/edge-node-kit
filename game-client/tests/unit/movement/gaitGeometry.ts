import { vi } from 'vitest';
import type { Vec2 } from '../../../src/core/home/roomNav';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { gaitViewOf, type LegRigRest, type LimbTransforms } from '../../../src/core/scene/movement/gait';
import { LAB_GAIT_SCALE, STRIDE_ANKLE_HEIGHT, type HumanGait3DPoint } from '../../../src/core/scene/movement/humanGait3d';
import type { BodyType, FacingDir } from '../../../src/core/types';
import { renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { prepareProjectedShoes } from '../../../src/ui/scene/actor/projectedLegArt';
import { sandboxCostume } from '../../../src/ui/scene/movement/motionLabSandbox';
import { applyMatrix, parseSvgTransform } from '../../dynamic-visual/probes/anchors';
import { parseFakeSvg, FakeSvgEl } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const content = loadContent();
export const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);
export const length3 = (a: HumanGait3DPoint, b: HumanGait3DPoint) => Math.hypot(a.u - b.u, a.v - b.v, a.w - b.w);
export const range = (values: number[]) => Math.max(...values) - Math.min(...values);

export function restOf(shin: FakeSvgEl): LegRigRest {
  const [hipX, hipY, kneeX, kneeY, soleX, soleY] = ['hip', 'knee', 'sole'].flatMap(key => {
    const pair = shin.getAttribute(`data-${key}`)!.split(',').map(Number);
    if (pair.length !== 2 || !pair.every(Number.isFinite)) throw new Error(`invalid rig-shin ${key}`);
    return pair;
  });
  return { hipX, hipY, kneeX, kneeY, soleX, soleY };
}

export function mount(facing: FacingDir, bodyType: BodyType = 'girl') {
  const markup = renderCharacter4DirInner(bodyType === 'boy' ? sandboxCostume().look : {
    appearance: { skin: 'peach', eyes: 'blue', bodyType },
    outfit: { ...DEFAULT_OUTFIT, dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight' },
  }, content, { pose: 'stand', expression: 'smile' });
  const art = parseFakeSvg(markup);
  art.setAttribute('data-actor-scale', String(LAB_GAIT_SCALE));
  // 沙盒的对称外观左右共用一张侧面 SVG。切换方向时只换解剖槽位和外层镜像。
  const root = art.querySelector(gaitViewOf(facing) === 'side' ? '.dir-side' : `.dir-${facing}`)!;
  const read = (slot: string) => restOf(root.querySelector(`.rig-shin[data-limb="${slot}"]`)!);
  return { art, root, rest: { a: read('a'), b: read('b') } };
}

export function mountRig(facing: FacingDir, bodyType: BodyType = 'boy', scale: number = LAB_GAIT_SCALE) {
  vi.stubGlobal('document', {
    documentElement: { dataset: { motion: 'on' } },
    createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
  });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  const mounted = mount(facing, bodyType);
  mounted.art.setAttribute('data-actor-scale', String(scale));
  const art = mounted.art as unknown as Element;
  prepareProjectedShoes(art);
  return { ...mounted, rig: new ActorGaitRig(art) };
}

// 沿 60 号 SVG 探针的矩阵路径还原画面。裤筒上端在小腿局部空间，必须每帧精确跟住大腿髋点。
export function geometry(r: LegRigRest, tf: LimbTransforms) {
  const thigh = parseSvgTransform(tf.thigh);
  const shin = parseSvgTransform(tf.shin);
  if (!thigh || !shin || !parseSvgTransform(tf.foot)) throw new Error('invalid SVG gait transform');
  const hip = applyMatrix(thigh, r.hipX, r.hipY);
  const knee = applyMatrix(shin, r.kneeX, r.kneeY);
  const sole = applyMatrix(shin, r.soleX, r.soleY);
  const ankle = applyMatrix(shin, r.soleX, r.soleY - STRIDE_ANKLE_HEIGHT);
  const pant = applyMatrix(shin, tf.pantHipX, tf.pantHipY);
  const ratios = [
    distance(hip, knee) / Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY),
    distance(knee, sole) / Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY),
  ];
  return { hip, knee, ankle, sole, ratios, seamError: distance(hip, pant) };
}

export const pathCoords = (el: FakeSvgEl) => el.getAttribute('d')!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);

export function readShorts(root: FakeSvgEl, slot: string, r: LegRigRest) {
  const thigh = root.querySelector(`.rig-thigh[data-limb="${slot}"]`)!;
  const shin = root.querySelector(`.rig-shin[data-limb="${slot}"]`)!;
  const t = parseSvgTransform(shin.getAttribute('transform'))!;
  const hip = applyMatrix(parseSvgTransform(thigh.getAttribute('transform'))!, r.hipX, r.hipY);
  const knee = applyMatrix(t, r.kneeX, r.kneeY);
  // 短裤轮廓四边形第 2、3 个顶点组成裤口。还原到画布后中点应落在大腿轴上。
  const pants = shin.querySelector('.rig-pants[data-kind="shorts"]')!;
  const [, , ax, ay, bx, by] = pathCoords(pants.querySelector('[data-pant-layer="silhouette"]')!);
  const fabric = parseSvgTransform(`${shin.getAttribute('transform')} ${pants.getAttribute('transform')}`)!;
  const hem = applyMatrix(fabric, (ax + bx)/2, (ay + by)/2);
  const width = distance(applyMatrix(fabric, ax, ay), applyMatrix(fabric, bx, by));
  const widthError = Math.abs(width - Number(pants.dataset.hemW));
  const span = distance(hip, knee);
  const hemRatio = ((hem.x - hip.x)*(knee.x - hip.x) + (hem.y - hip.y)*(knee.y - hip.y)) / (span * span);
  const offAxis = Math.abs((hem.x - hip.x)*(knee.y - hip.y) - (hem.y - hip.y)*(knee.x - hip.x))/span;
  const aligned = widthError < .2 && hemRatio > .4 && hemRatio < .85 && offAxis < .1;
  const ankle = applyMatrix(t, r.soleX, r.soleY - STRIDE_ANKLE_HEIGHT);
  return { shin, hip, knee, ankle, aligned, widthError, hemRatio, offAxis };
}

// 77 号 A-03。用户选择保留签收画面。基线 21b08865，短裤男孩真实 SVG，每周期均匀采 64 帧。
// 每行分别是支撑/摆动时大腿、胫骨投影长除以独立原长 39/38px 的 [min,max]，非运动公式。
// .265 和 .33 达到相同的行程上限。仅 .425 的实验室画布另有一组实测值。
export const ACCEPTED_VERTICAL_PROJECTION = {
  world: {
    walk: {
      down: { support: [[.45917,1.33955],[.25603,1.37507]], swing: [[.47385,1.34727],[.18180,1.38125]] },
      up:   { support: [[.43029,1.33953],[.52317,1.25583]], swing: [[.42817,1.35453],[.51466,1.23781]] },
    },
    run: {
      down: { support: [[.57853,1.27419],[.21378,1.32200]], swing: [[.26088,1.24417],[.01011,1.32310]] },
      up:   { support: [[.40322,1.31181],[.63309,1.15380]], swing: [[.01807,1.33303],[.01758,1.21218]] },
    },
  },
  lab: {
    walk: {
      down: { support: [[.49323,1.30477],[.29099,1.33937]], swing: [[.54234,1.31436],[.17202,1.34747]] },
      up:   { support: [[.46508,1.30547],[.55887,1.22274]], swing: [[.46109,1.32866],[.54843,1.18600]] },
    },
    run: {
      down: { support: [[.58179,1.27077],[.21712,1.31849]], swing: [[.26088,1.24122],[.01011,1.32007]] },
      up:   { support: [[.40664,1.30854],[.63660,1.15045]], swing: [[.01807,1.33069],[.01758,1.20920]] },
    },
  },
} as const;

export function projectionLimits(kind: 'walk' | 'run' | 'skip', facing: FacingDir, scale: number, support: boolean, segment: 0 | 1) {
  if (facing === 'left' || facing === 'right') return [.96, 1.04] as const;
  if (kind === 'skip') return [.65, 1.08] as const;
  const view = ACCEPTED_VERTICAL_PROJECTION[scale === .425 ? 'lab' : 'world'][kind][facing];
  const [min, max] = (support ? view.support : view.swing)[segment];
  // 仅给 SVG 数字量化留 0.1 个百分点。
  return [min - .001, max + .001] as const;
}
