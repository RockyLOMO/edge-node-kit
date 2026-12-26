import { describe, expect, it } from 'vitest';
import { BUS_WINDOW_LAYOUT } from '../../../src/core/scene/bus_company/busCabinMap';
import { compileBusNetwork } from '../../../src/core/scene/bus_company/busRoutes';
import { TOWN_BUILDINGS, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import { townProps } from '../../../src/core/scene/town/townProps';
import { windowProjection, type WindowCamera } from '../../../src/core/scene/transit/windowProjection';
import { computeOutdoorVisualState, outdoorStyleVars } from '../../../src/core/scene/weather/outdoorVisual';
import { townWeatherStyleVars } from '../../../src/renderers/town/townGround';
import { townWindowLandmarks } from '../../../src/ui/scene/bus_company/townWindowScene';
import { syncWindowMaterials } from '../../../src/ui/scene/transit/transitWindows';

const routes = compileBusNetwork().routes;
const sources = townWindowLandmarks({ getArtNode: () => null, getSnapshot: () => null }, markup => markup);

function visibleFrom(camera: WindowCamera) {
  const view = windowProjection(camera, BUS_WINDOW_LAYOUT);
  return sources.filter(p => view.project(p.x, p.y, p.halfWidth).visible).map(p => p.id);
}

describe('window view along the compiled passenger routes', () => {
  it('uses the live building bases and prop table, not another list of facades', () => {
    expect(new Set(sources.map(p => p.id)).size).toBe(sources.length);
    for (const b of TOWN_BUILDINGS) {
      expect(sources.find(p => p.id === 'bld_' + b.id)).toMatchObject({ x: b.x + b.width / 2, y: buildingBaseY(b) });
    }
    for (const lamp of townProps().byKind('town.street_lamp')) {
      expect(sources.find(p => p.id === 'prop_' + lamp.id)).toMatchObject({ x: lamp.x, y: lamp.y });
    }
  });

  it('frames different real blocks at Magic Street, the supermarket, the bank and the apartment', () => {
    const frames = new Map<string, string[]>();
    for (const route of Object.values(routes)) {
      for (const stop of route.stops) {
        const visible = visibleFrom(route.loop.pointAt(stop.s));
        if (frames.has(stop.stopId)) expect(visible).toEqual(frames.get(stop.stopId));
        frames.set(stop.stopId, visible);
      }
    }
    expect(frames.size).toBe(8);
    expect(frames.get('bus_magic')).toContain('bld_home');
    expect(frames.get('bus_magic')).not.toContain('bld_supermarket');
    expect(frames.get('bus_market')).toEqual(expect.arrayContaining(['bld_supermarket', 'bld_bakery', 'bld_boutique']));
    expect(frames.get('bus_market')).not.toContain('bld_home');
    expect(frames.get('bus_bank')).toContain('bld_bank');
    expect(frames.get('bus_home_e')).toContain('bld_res_apartment');
  });

  it('keeps a wide storefront visible as it enters at the edge and looks across the correct side on turns', () => {
    const loop = routes.bus_1.loop;
    const market = sources.find(p => p.id === 'bld_supermarket')!;
    const magic = loop.pointAt(0);
    const view = windowProjection(loop.pointAt(450), BUS_WINDOW_LAYOUT);
    expect(view.project(market.x, market.y, 0).visible).toBe(false);
    expect(view.project(market.x, market.y, market.halfWidth).visible).toBe(true);
    const rearWay = visibleFrom({ ...magic, heading: Math.PI });
    expect(rearWay).not.toContain('bld_home');
    expect(rearWay).toContain('bld_english');
    expect(visibleFrom(loop.pointAt(loop.length))).toEqual(visibleFrom(magic));
  });

  it('tracks the outdoor sky, night and road surface even if the vehicle is stationary', () => {
    const pane = new Map<string, string>();
    let writes = 0;
    function sync(styles: Record<string, string>) {
      const names = Object.keys(styles);
      syncWindowMaterials({
        length: names.length, item: i => names[i], getPropertyValue: name => styles[name],
      }, {
        getPropertyValue: name => pane.get(name) ?? '',
        setProperty: (name, value) => { writes++; pane.set(name, value ?? ''); },
      });
    }
    const day = {
      ...outdoorStyleVars(computeOutdoorVisualState(630, { phenomenon: 'clear', intensity: 0 })),
      ...townWeatherStyleVars({ wet: 0, snow: 0, puddle: 0 }),
    };
    const night = {
      ...outdoorStyleVars(computeOutdoorVisualState(1200, { phenomenon: 'rain', intensity: 2 })),
      ...townWeatherStyleVars({ wet: 55, snow: 0, puddle: 40 }),
    };
    sync({ ...day, visibility: 'hidden' });
    expect(pane.has('visibility')).toBe(false);
    expect(pane.get('--ov-sky-top')).toBe(day['--ov-sky-top']);
    const first = writes;
    sync(day);
    expect(writes).toBe(first);
    sync(night);
    expect(pane.get('--ov-sky-top')).not.toBe(day['--ov-sky-top']);
    expect(pane.get('--tw-wet-road')).toBe(night['--tw-wet-road']);
    expect(Number(pane.get('--ov-lamp'))).toBeGreaterThan(0);
    expect(Number(pane.get('--tw-puddle-1'))).toBeGreaterThan(0);
    sync({ ...night, ...townWeatherStyleVars({ wet: 0, snow: 65, puddle: 0 }) });
    expect(Number(pane.get('--tw-snow-roof'))).toBeGreaterThan(0);
    expect(Number(pane.get('--tw-puddle-1'))).toBe(0);
  });
});
