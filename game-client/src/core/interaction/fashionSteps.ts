import { FASHION_CUTS, type FashionDesign, type FashionPanelId as Panel } from '../../../../shared/actor/fashionDesign';
import { filletPolyline, polylineLength, resamplePolyline } from '../scene/navigation/roadGeometry';
import { toolGripPoint } from './handGeometry';
import { fashionOperations, isFashionDraft, type FashionDraft } from '../../../../shared/save/fashionDraft';
import {
  advancePath, contactTransition, coveredCells, createContact, sweptMask,
  type ContactPoint, type ContactState, type WorkbenchGrid, type WorkbenchInput,
} from './workbenchContact';

export type FashionCut = FashionDesign['cutId'];
export type FashionAction = 'cloth' | 'print' | 'cut' | 'sew' | 'pin' | 'edge' | 'iron' | 'flip' | 'fold' | 'snap';
export type FashionStation = 'fabric' | 'sew' | 'decorate' | 'iron';
export interface StudioStep {
  readonly action: FashionAction;
  readonly station: FashionStation;
  readonly panel?: Panel;
  readonly index: number;
  readonly path: readonly ContactPoint[];
  readonly grid?: WorkbenchGrid;
  readonly target: number;
  readonly radius: number;
}

/** Full-size pattern outlines are shared by the paper, cut marks and separated pieces. */
function paperOutline(cut: FashionCut, panel: Panel): ContactPoint[] {
  const shape = FASHION_CUTS[cut];
  const noSleeve = shape.sleeve === 'none';
  const hem = shape.slot === 'dress' ? 114 : 155;
  const leg = shape.legCut === 'pants' ? 172 : 82;
  const mirror = panel === 'rightLeg' || panel === 'rightJacket' || panel === 'rightSkirt';
  const outline = (): [number, number][] => {
    switch (panel) {
      case 'back': case 'front': {
        const neck = panel === 'back' ? -110 : shape.skirt==='pleat' ? -51 : -82;
        return [[-55,-132],[-30,neck],[0,neck+8],[30,neck],[55,-132],[126,-105],
          ...(noSleeve ? [[105,-25],[119,12]] : [[195,-32],[154,22],[114,1]]) as [number,number][],
          [124,hem],[0,hem+9],[-124,hem],
          ...(noSleeve ? [[-119,12],[-105,-25]] : [[-114,1],[-154,22],[-195,-32]]) as [number,number][],
          [-126,-105]];
      }
      case 'pouf': return [[-90,-136],[90,-136],[156,-91],[205,4],[210,90],[172,133],[65,155],[-65,155],[-172,133],[-210,90],[-205,4],[-156,-91]];
      case 'leftSkirt': case 'rightSkirt': return [[-80,-168],[44,-158],[153,131],[66,160],[-144,168],[-112,3]];
      case 'pleat': case 'skirtFront': case 'skirtBack': case 'flare': {
        const width = panel === 'flare' ? 205 : 178;
        return [[-115,-130],[0,-120],[115,-130],[width,126],[0,152],[-width,126]];
      }
      case 'sleeve': return [[-117,-89],[-67,-152],[0,-174],[67,-152],[117,-89],[65,169],[-65,169]];
      case 'leftLeg': case 'rightLeg': return [[-96,-149],[78,-167],[100,-42],[136,-7],[79,leg],[-85,leg]];
      case 'band': return [[-210,-59],[210,-59],[210,59],[-210,59]];
      case 'leftJacket': case 'rightJacket': return [[-90,-132],[-10,-164],[98,-85],[114,160],[-116,160],[-98,9],[-55,-40]];
    }
  };
  const points = outline().map(([x, y]) => ({ x: 590 + (mirror ? -x : x), y: 394 + y }));
  return filletPolyline(points, Object.fromEntries(points.map((_, i) => [i, 15])), true);
}

const point = (x: number, y: number): ContactPoint => ({ x, y });
export const FABRIC_DROP = point(590, 384);
export const PEDAL = point(778, 574);
export const PATCH = point(590, 380);
const stitches = Array.from({ length: 12 }, (_, i) => point(527, 372 + i * 12));
/** The machine, cloth and both hands share the same physical feed distance. */
export const SEWING_PANELS = [
  { x:507, y:428, width:310, height:240, angle:-4, contact:[-98,60] },
  { x:607, y:431, width:142, height:232, angle:3, contact:[22,65] },
] as const;
export function sewingFeed(count:number) {
  const index = Math.max(0,Math.min(stitches.length-1,count-1));
  const shift = stitches[index].y-stitches[0].y;
  const guide = (panel: typeof SEWING_PANELS[number]) =>
    toolGripPoint({ x:panel.x, y:panel.y-shift },panel.contact,false,panel.angle);
  return { shift, left:guide(SEWING_PANELS[0]), right:guide(SEWING_PANELS[1]) };
}
const edge = Array.from({ length: 8 }, (_, i) => point(394 + i * 56, 477 + 33 * Math.sin(i * Math.PI / 7)));
const surface = { x: 356, y: 228, width: 468, height: 320, rows: 4 };
const recipe = (action: FashionAction, station: FashionStation, path: readonly ContactPoint[], radius: number,
  target = path.length, index = 0, panel?: Panel, grid?: WorkbenchGrid): StudioStep =>
  ({ action, station, path, radius, target, index, panel, grid });

/** Only the chosen cut is compiled. One physical seam joins each new panel. */
export function fashionSteps(design: FashionDesign): StudioStep[] {
  return fashionOperations(design).map((step): StudioStep => {
    switch (step.action) {
      case 'cloth': return recipe('cloth', 'fabric', [FABRIC_DROP], 128);
      case 'print': return recipe('print', 'fabric', [], 0, 20, 0, undefined, { ...surface, cols: 6 });
      case 'cut': {
        const outline = paperOutline(design.cutId, step.panel);
        const path = resamplePolyline(outline, polylineLength(outline, true) / 32, true).slice(0, 32);
        return recipe('cut', 'fabric', path, 22, 30, step.index, step.panel);
      }
      case 'sew': return recipe('sew', 'sew', stitches, 18, 12, step.index, step.panel);
      case 'pin': return recipe('pin', 'decorate', [PATCH], 24);
      case 'edge': return recipe('edge', 'decorate', edge, 24);
      case 'iron': return recipe('iron', 'iron', [], 0, 18, 0, undefined, { ...surface, cols: 5 });
      case 'flip': return recipe('flip', 'iron', [point(740,395), point(440,395)], 72);
    }
  });
}

export const REMNANT_STEPS: readonly StudioStep[] = [
  recipe('fold', 'decorate', [point(405,370), point(590,370)], 64),
  recipe('fold', 'decorate', [point(775,370), point(590,370)], 64, 2, 1),
  recipe('snap', 'decorate', [PATCH], 48),
];

/** A checkpoint is the next whole operation. Partial gestures never leave the current bench. */
export function validStudioDraft(value: unknown, revision: number): value is FashionDraft {
  return isFashionDraft(value) && value.revision === revision;
}

export function gridCell(grid: WorkbenchGrid, index: number): ContactPoint {
  return point(grid.x + (index % grid.cols + .5) * grid.width / grid.cols,
    grid.y + (Math.floor(index / grid.cols) + .5) * grid.height / grid.rows);
}

interface Progress {
  readonly count: number;
  readonly mask: number;
  readonly milliseconds: number;
  readonly done: boolean;
  readonly assisted: boolean;
  readonly misses: number;
}
export type StudioContact = ContactState<Progress>;
export const startFashionStep = (): StudioContact =>
  createContact({ count: 0, mask: 0, milliseconds: 0, done: false, assisted: false, misses: 0 });

export function nextContact(step: StudioStep, progress: Progress): ContactPoint {
  if (step.grid) {
    const g = step.grid;
    for (let i = 0; i < g.rows * g.cols; i++) {
      const row = Math.floor(i / g.cols);
      const id = row % 2 === 0 ? i : (row + 1) * g.cols - 1 - (i % g.cols);
      if (!(progress.mask & 1 << id)) return gridCell(g, id);
    }
  }
  if (step.action === 'sew') return PEDAL;
  return step.path[progress.count] ?? step.path[0] ?? FABRIC_DROP;
}

/** Ordered path, pedal time and coverage are business rules. Shared contact owns cancellation and capture. */
export function advanceFashionStep(step: StudioStep, before: StudioContact, input: WorkbenchInput): StudioContact {
  if (before.data.done && !before.active) return before;
  const next = contactTransition(before, input, (state, p) => {
    const old = state.data;
    // A real sweep can pass the target before release. Keep painting/flattening all remaining cells.
    if (old.done && !step.grid) return old;
    if (p.type === 'assist') return old.misses < 3 ? old : { ...old, count: step.target, done: true, assisted: true };
    const from = state.active ? state.point : p;
    const released = p.type === 'up' || p.type === 'tap';
    let { count, mask, milliseconds } = old;
    const near = (a: ContactPoint, b: ContactPoint) => Math.hypot(a.x - b.x, a.y - b.y) <= step.radius;
    if (step.grid) {
      mask = sweptMask(mask, from, p, step.grid);
      count = coveredCells(mask);
    } else if (step.action === 'sew') {
      if (p.type === 'tap' && near(p, PEDAL)) {
        // A keyboard or quick pedal tap places one stitch. A held pedal uses visible time only.
        if (!state.checkpoint || state.checkpoint.count === count) count++;
      } else if (state.active && near(from, PEDAL) && near(p, PEDAL)) {
        milliseconds += Math.max(0, p.at - state.at);
        count = Math.min(step.target, count + Math.floor(milliseconds / 100));
        milliseconds %= 100;
      }
      if (released) milliseconds = 0;
    } else if (step.action === 'cloth' || step.action === 'pin' || step.action === 'snap') {
      if (released && near(p, step.path[0])) count = 1;
    } else if (p.type !== 'hold') {
      count = advancePath(count, step.path, from, p, step.radius);
    }
    const done = count >= step.target && (step.action !== 'cut' || near(p, step.path[0]));
    const missed = released && !done && count === (state.checkpoint ?? old).count;
    return { count, mask, milliseconds, done, assisted: false, misses: old.misses + Number(missed) };
  });
  return next;
}
