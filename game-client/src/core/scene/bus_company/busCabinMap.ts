import type { TransitCabinMap } from '../transit/transitCabin';
import type { WindowLayout } from '../transit/windowProjection';
import { BUS_VEHICLE, BUS_ROUTE_SEEDS, type BusStopId, type BusVehicleState } from './busContracts';

export const BUS_DRIVER_SEAT = { x: 505, surfaceY: 169, facing: 'right' } as const;

/** Cutaway, looking across the aisle. The driver and the two stairwells stay clear of the seats. */
export const BUS_CABIN_MAP: TransitCabinMap = {
  width: 560, height: 300,
  floor: { x: 16, y: 148, width: 448, height: 128 },
  entry: { x: 392, y: 230 }, companion: { x: 430, y: 223 }, exit: { x: 422, y: 259 },
  seats: Array.from({ length: BUS_VEHICLE.seats }, (_, index) => {
    const front = index >= BUS_VEHICLE.seats / 2;
    return {
      id: (front ? 'B' : 'A') + (index % (BUS_VEHICLE.seats / 2) + 1),
      x: (front ? 76 : 55) + index % (BUS_VEHICLE.seats / 2) * 80,
      surfaceY: front ? 246 : 143,
      facing: 'right',
      approachY: front ? -38 : 45,
    };
  }),
};

/** The far curb and the front doors on an ordinary street fit between the sill and the top rail. */
export const BUS_WINDOW_LAYOUT: WindowLayout = {
  centerX: BUS_CABIN_MAP.width / 2, baseY: 124, scale: .25, depthScale: .12,
  width: BUS_CABIN_MAP.width, near: BUS_VEHICLE.width / 2, far: 700,
};

/** A bus may still display the current stop as nextStop while it is at the platform. */
export function followingStop(v: Pick<BusVehicleState, 'atStop' | 'routeId' | 'nextStop'>): BusStopId | null {
  const order = BUS_ROUTE_SEEDS.find(route => route.id === v.routeId)?.stopOrder;
  if (!v.atStop || !order) return v.nextStop;
  const index = order.indexOf(v.atStop);
  return index < 0 ? null : order[(index + 1) % order.length];
}
