/** 实验室只提供固定相位，步长、接触周期、关节和衣片都由正式人物管线生成。 */
import type { Content } from '../../../src/core/content';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { human, resolvedHumanSpec, type ActorGaitState } from '../../../src/core/scene/movement/actorMotion';
import { DEFAULT_HUMAN_RUN_SCALE, runScaleOf } from '../../../src/core/scene/movement/biomechanics';
import { gaitViewOf, type GaitKind } from '../../../src/core/scene/movement/gait';
import { HUMAN_GAIT3D_SPECS } from '../../../src/core/scene/movement/humanGait3d';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import type { BodyType, FacingDir, Look } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { paintSvg, saveCanvas } from './studyExport';
import { svgNode } from '../../../src/ui/dom';
import { ActorGaitRig, pxPerUnitOf } from '../../../src/ui/scene/actor/actorGaitRig';
import type { motionLooks } from './studyLooks';

export const directions = [['right', '向右'], ['left', '向左'], ['down', '正面'], ['up', '背面']] as const;
export const bodies = { girl: '女孩', boy: '男孩' } as const;
export const actions = { walk: '走路', run: '跑步', skip: '蹦跳' } as const;
export const phases = 32;
type Costume = (typeof motionLooks)[number];
export interface Selection {
  look: Costume;
  body: BodyType | 'both';
  gait: GaitKind;
}

export function appearanceFor(look: Costume, bodyType: BodyType): Look {
  return {
    appearance: { skin: 'peach', eyes: 'brown', bodyType },
    outfit: { ...DEFAULT_OUTFIT, ...look.outfit, hairStyle: bodyType === 'girl' ? 'hair_low_twin' : 'hair_fluffy' },
  };
}

function actor(content: Content, look: Look, facing: FacingDir, kind: GaitKind) {
  const side = gaitViewOf(facing) === 'side';
  const dirClass = side ? 'dir-side dir-side-' + facing : 'dir-' + facing;
  const svg = svgNode(renderCharacterSVG(look, content, {
    facing, pose: 'stand', still: true, className: 'dir-view ' + dirClass,
    label: bodies[look.appearance.bodyType ?? 'girl'] + ' · ' + directions.find(([id]) => id === facing)![1],
  }), { viewBox: '22 0 276 432' });
  const rig = new ActorGaitRig(svg);
  const run = kind === 'run';
  const factor = run ? runScaleOf(DEFAULT_HUMAN_RUN_SCALE, side ? 1 : 0, side ? 0 : 1) : 1;
  const spec = kind === 'skip' ? HUMAN_GAIT3D_SPECS.skip : resolvedHumanSpec(kind, 1 / pxPerUnitOf(svg), factor);
  const profile = human(kind, spec);
  const state: ActorGaitState = { kind, facing, spec, profile, phase: 0, blend: 1 };
  return {
    svg,
    cycleMs: 1000 * profile.distance / (run ? ACTOR_JOG_SPEED * factor : ACTOR_WALK_SPEED),
    draw(phase: number) {
      state.phase = phase;
      rig.apply(state, facing);
    },
  };
}

export function makeComparison(content: Content, { look, body, gait }: Selection) {
  const rows = (body === 'both' ? ['girl', 'boy'] as const : [body]).map(id => {
    const character = appearanceFor(look, id);
    return { id, actors: directions.map(([facing]) => actor(content, character, facing, gait)) };
  });
  return {
    rows,
    cycleMs: rows[0].actors[0].cycleMs,
    draw(phase: number) {
      for (const row of rows) for (const model of row.actors) model.draw(phase);
    },
  };
}

const width = 640;
const cell = 148;
const height = 202;
const title = 38;

// 每个相位只编码一张四向小图，避免把整组角色 SVG 同时展开到一张超大的矢量图中。
async function paintPhase(ctx: CanvasRenderingContext2D, scene: ReturnType<typeof makeComparison>, n: number) {
  scene.draw(n / phases);
  const h = title + scene.rows.length * height;
  const x = (n % 4) * width;
  const y = Math.floor(n / 4) * h;
  ctx.fillStyle = '#f5e5df';
  ctx.fillRect(x, y, width - 2, title);
  ctx.fillStyle = '#763c51';
  ctx.fillText('φ ' + String(n).padStart(2, '0'), x + 23, y + 25);
  directions.forEach(([, label], i) => ctx.fillText(label, x + 44 + (i + .5) * cell, y + 25));
  const serializer = new XMLSerializer();
  const views = scene.rows.flatMap(({ id, actors }, row) => {
    ctx.fillText(bodies[id], x + 23, y + title + (row + .5) * height);
    return actors.map(({ svg }, i) => {
      svg.setAttribute('x', String(44 + i * cell));
      svg.setAttribute('y', String(row * height));
      svg.setAttribute('width', String(cell));
      svg.setAttribute('height', String(height));
      return serializer.serializeToString(svg);
    });
  });
  const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${h - title}">${views.join('')}</svg>`;
  await paintSvg(ctx, sheet, x, y + title);
}

export async function exportPhases(content: Content, selection: Selection, progress: (done: number) => void) {
  // 另绑同一套外观快照，导出过程中不拖动屏幕上的角色或相位滑杆。
  const scene = makeComparison(content, selection);
  const canvas = document.createElement('canvas');
  canvas.width = 4 * width;
  canvas.height = Math.ceil(phases / 4) * (title + scene.rows.length * height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('画布不可用');
  ctx.fillStyle = '#fffaf3';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = 'bold 16px system-ui';
  ctx.textAlign = 'center';
  for (let n = 0; n < phases; n++) {
    await paintPhase(ctx, scene, n);
    progress(n + 1);
  }
  const filename = [selection.look.id, selection.body, selection.gait, phases].join('-') + '.png';
  await saveCanvas(canvas, filename);
}
