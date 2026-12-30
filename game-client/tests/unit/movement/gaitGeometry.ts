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
