import type { Vec2 } from '../../home/roomNav';
import { BUS_VEHICLE } from './busContracts';

const DIRECTIONS = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'] as const;
export type BusDirection = typeof DIRECTIONS[number];

/** Project a body panel along the road. Vertical edges, lettering and people always stay upright. */
export interface BusPanel {
  readonly origin: Vec2;
  readonly axis: Vec2;
}
export function busPanelPoint({ origin, axis }: BusPanel, u: number, height = 0): Vec2 {
  return { x: origin.x + axis.x * u, y: origin.y + axis.y * u - height };
}

export interface BusViewPose {
  readonly direction: BusDirection;
  readonly degrees: number;
  readonly end: 'front' | 'rear';
  readonly side: 'right' | 'left' | null;
  readonly facing: 'right' | 'left' | 'up' | 'down';
  /** The side starts at the middle of the sill. The end runs from the visible corner to the far one. */
  readonly wall: BusPanel | null;
  readonly cap: BusPanel;
  /** Lower, gently bowed front panel. Both lamps and the plate use this plane. */
  readonly fascia: BusPanel;
  readonly footprint: readonly [Vec2, Vec2, Vec2, Vec2];
  readonly ground: number;
  readonly bounds: { offsetX: number; offsetY: number; width: number; height: number };
  readonly polygon: string;
  readonly door: Vec2 & { readonly width: number; readonly height: number; readonly far: boolean };
  readonly wheels: readonly (Vec2 & { readonly radius: number; readonly width: number })[];
  readonly windows: readonly Vec2[];
  readonly driver: Vec2 | null;
  readonly number: Vec2;
  readonly head: readonly Vec2[];
  readonly tail: readonly Vec2[];
  readonly emblem: Vec2 | null;
}

const { length, width, height, door } = BUS_VEHICLE;
const half = length / 2;
const rearPane = { start: -half + 7, end: door.x - door.width / 2 - 6 };
const rows = BUS_VEHICLE.seats / 2;
const rowPitch = (rearPane.end - rearPane.start - 36) / (rows - 1);
export const BUS_BODY = {
  step: 6,
  tire: 18,
  axles: [-half + 29, half - 25],
  noseReach: 6.5,
  lampRise: 29,
  lamps: [11, width - 11],
  paneTop: height - 29,
  paneBottom: 49,
  rearPane,
  rowCenters: Array.from({ length: rows }, (_, i) => rearPane.start + 18 + i * rowPitch),
  cabPane: { start: door.x + door.width / 2 + 6, end: half - 3 },
} as const;

function makePose(direction: BusDirection, index: number): BusViewPose {
  const end = direction.includes('N') ? 'rear' : 'front';
  const side = direction.includes('E') ? 'right' : direction.includes('W') ? 'left' : null;
  const diagonal = !!side && direction.length === 2;
  const s = side === 'left' ? -1 : 1;
  const f = end === 'front' ? 1 : -1;
  // A slight three-quarter view shows the windscreen even when travelling due east or west.
  // Keep the near sill at its physical curb coordinate so the step meets the actual landing.
  const depth = { x: s * f * width * (diagonal ? .87 : .52), y: -width * .44 };
  const wall: BusPanel | null = side ? {
    origin: { x: diagonal ? -depth.x / 2 : 0, y: diagonal ? width * Math.SQRT1_2 / 2 : width / 2 },
    axis: { x: s * (diagonal ? .8 : 1), y: diagonal ? f * .37 : 0 },
  } : null;
  const cap: BusPanel = wall ? {
    origin: busPanelPoint(wall, f * half),
    axis: { x: depth.x / width, y: depth.y / width },
  } : { origin: { x: -width / 2, y: Math.round(half * .8) }, axis: { x: 1, y: 0 } };
  // The glass recedes with the roof. Below it the front wraps out towards the
  // viewer, so the lamp rail reads almost horizontally even in the side view.
  const bowed = wall && end === 'front';
  const fascia: BusPanel = bowed ? {
    origin: busPanelPoint(cap, 0, 2),
    axis: { x: cap.axis.x + wall.axis.x * BUS_BODY.noseReach / width, y: -.11 },
  } : cap;
  const tip = busPanelPoint(fascia, width);
  const near = wall ? busPanelPoint(wall, -f * half) : cap.origin;
  const corner = wall ? cap.origin : busPanelPoint(cap, width);
  const rise = wall ? depth : { x: 0, y: -length * .44 };
  const far = (p: Vec2) => ({ x: p.x + rise.x, y: p.y + rise.y });
  const footprint = [near, corner, far(corner), far(near)] as const;
  const wheels = (wall ? BUS_BODY.axles.map(x => busPanelPoint(wall, x)) : [9, width - 9].map(x => busPanelPoint(cap, x)))
    .map(a => ({ x: a.x, y: Math.round(a.y) - BUS_BODY.tire, radius: BUS_BODY.tire,
      width: wall ? BUS_BODY.tire * Math.abs(wall.axis.x) : 7 }));
  const ground = Math.max(...wheels.map(w => w.y + w.radius));
  const left = Math.floor(Math.min(tip.x, ...footprint.map(a => a.x)));
  const right = Math.ceil(Math.max(tip.x, ...footprint.map(a => a.x)));
  const top = Math.floor(Math.min(...footprint.map(a => a.y)) - height);
  const outline = wall
    ? [{ x: near.x, y: near.y - 5 }, { x: near.x, y: near.y - height + 5 },
       { x: footprint[3].x, y: footprint[3].y - height }, { x: footprint[2].x, y: footprint[2].y - height },
       ...(bowed ? [{ x: tip.x, y: footprint[2].y - height + 66 }, { x: tip.x, y: tip.y - 7 }]
         : [{ x: footprint[2].x, y: footprint[2].y - 7 }, { x: corner.x, y: ground }]),
       ...[...wheels].sort((a, b) => f * s * (b.x - a.x)).map(a => ({ x: a.x, y: a.y + a.radius }))]
    : [{ x: left, y: ground - 6 }, { x: left, y: top + 6 }, { x: left + 6, y: top },
       { x: right - 6, y: top }, { x: right, y: top + 6 }, { x: right, y: ground - 6 },
       { x: right - 6, y: ground }, { x: left + 6, y: ground }];
  const sill = wall ? busPanelPoint(wall, door.x, BUS_BODY.step) : busPanelPoint(cap, f > 0 ? 0 : width,
    BUS_BODY.step + (half - f * door.x) * .44);
  const threshold = wall && side === 'left' ? far(sill) : sill;
  const { cabPane, paneTop, paneBottom, lamps, lampRise } = BUS_BODY;
  const paneCenter = (paneTop + paneBottom) / 2;
  const windows = wall ? BUS_BODY.rowCenters.map(x => busPanelPoint(wall, x, paneCenter))
    : end === 'rear' ? [width * .3, width * .7].map(x => busPanelPoint(cap, x, paneCenter)) : [];
  const driver = wall ? busPanelPoint(wall, (cabPane.start + cabPane.end) / 2, paneCenter)
    : end === 'front' ? busPanelPoint(cap, width * .56, paneCenter) : null;
  const number = wall ? busPanelPoint(wall, (rearPane.start + rearPane.end) / 2, height - 15)
    : busPanelPoint(cap, width / 2, height - 15);
  const endLights = lamps.map(x => busPanelPoint(fascia, x, lampRise));
  const marker = wall ? [busPanelPoint(wall, -f * (half - 5), 34)] : [];
  return {
    direction, degrees: index * 45, end, side, facing: side ?? (end === 'rear' ? 'up' : 'down'),
    wall, cap, fascia, footprint, ground, wheels, windows, driver, number,
    polygon: outline.map(a => a.x.toFixed(2) + ',' + a.y.toFixed(2)).join(' '),
    bounds: { offsetX: left, offsetY: top, width: right - left, height: ground - top },
    door: { ...threshold, width: door.width * Math.abs(wall?.axis.x ?? 0), height: door.height, far: side !== 'right' },
    head: end === 'front' ? endLights : marker,
    tail: end === 'rear' ? endLights : marker,
    emblem: wall ? busPanelPoint(wall, (rearPane.start + rearPane.end) / 2, 27) : null,
  };
}

export const BUS_VIEW_POSES = DIRECTIONS.map(makePose);

/** Ties go clockwise. At rest keep the last view. Wraparound never changes the tolerance. */
export function resolveBusViewPose(heading: number, previous?: BusViewPose, moving = true): BusViewPose {
  if (previous && !moving) return previous;
  const degrees = ((heading * 180 / Math.PI) % 360 + 360) % 360;
  if (previous && Math.abs(((degrees - previous.degrees + 540) % 360) - 180) <= 26.5) return previous;
  return BUS_VIEW_POSES[Math.floor((degrees + 22.5) / 45) % DIRECTIONS.length];
}
