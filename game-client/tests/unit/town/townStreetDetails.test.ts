import { describe, expect, it } from 'vitest';
import { BUS_STOP_SEEDS } from '../../../src/core/scene/bus_company/busContracts';
import { TOWN_BUS_STOPS, townBuildingById } from '../../../src/core/scene/town/townLayout';
import { townProps } from '../../../src/core/scene/town/townProps';
import { renderTownFacadeSVG, townClockBadge, townFacadeArt } from '../../../src/renderers/town/townFacades';
import { renderTownPropInner, townPropBounds, townPropSymbols, townWindowLights } from '../../../src/renderers/town/townProps';

describe('74 · 站棚和住宅公共立面', () => {
  it('八站沿用一套支架、积雪、占地和读音中的站名，用不同的檐饰辨认', () => {
    expect(Object.fromEntries(TOWN_BUS_STOPS.map(s => [s.id, s.shelterMotif]))).toEqual({
      bus_magic: 'stars', bus_market: 'fruit', bus_plaza: 'fountain', bus_bank: 'clock',
      bus_park: 'leaves', bus_home_e: 'brick', bus_home_s: 'lattice', bus_company: 'wheel',
    });
    const symbols = townPropSymbols();
    expect(symbols.split('<g id="twp_bus_shelter">')).toHaveLength(2);
    expect(symbols.split('<g id="twp_bus_shelter">')[1].split('</g>')[0]).toContain('class="tw-snow-roof"');
    const pavilions = townProps().byKind('town.bus_shelter');
    expect(pavilions).toHaveLength(8);
    const drawings = new Set<string>();
    for (const stop of TOWN_BUS_STOPS) {
      const p = pavilions.find(p => p.busStopId === stop.id)!;
      const service = BUS_STOP_SEEDS.find(s => s.id === p.busStopId)!;
      const art = renderTownPropInner(p);
      expect(townPropBounds(p)).toEqual({ offsetX: -64, offsetY: -72, width: 128, height: 78 });
      expect(art).toContain('<use href="#twp_bus_shelter"/>');
      expect(art).toContain('>' + service.en + '</text>');
      expect(art).toContain('>' + service.zh + '</text>');
      const symbol = 'twp_shelter_' + stop.shelterMotif;
      expect(art.split('href="#' + symbol + '"')).toHaveLength(3);
      const crest = symbols.split('id="' + symbol + '"')[1].split('</g>')[0];
      expect(crest).toContain('<path');
      drawings.add(crest.replaceAll(/#[\da-f]{6}/gi, ''));
      expect(art).not.toMatch(/<filter|\bonclick=|\btabindex=/);
    }
    expect(drawings.size).toBe(8);
    expect(symbols).toContain(townClockBadge);
  });

  it('14 户的窗饰、阳台、点读窗和分户灯光沿用同一户号与同一窗格', () => {
    const apartment = townBuildingById('res_apartment')!;
    const homes = apartment.homes!;
    expect(Object.fromEntries(homes.map(h => [h.unitNo, h.look.windowMotif]))).toEqual({
      '101': 'clock', '102': 'origami', '103': 'dots', '201': 'crate', '202': 'cup', '203': 'leaf',
      '301': 'swatches', '302': 'patchwork', '401': 'feather', '402': 'ticket', '403': 'plaid',
      '501': 'pennants', '502': 'picnic', '503': 'gear',
    });
    const facade = townFacadeArt(apartment);
    const windows = facade.windows.filter(w => w.group);
    const lights = townWindowLights([apartment]).filter(w => w.group);
    expect(facade.markup).toContain(townClockBadge);
    expect(facade.markup.match(/data-street-art="balcony"/g)).toHaveLength(14);
    expect(facade.markup.match(/data-window-motif=/g)).toHaveLength(14);
    expect(windows).toHaveLength(14);
    expect(lights).toHaveLength(14);
    const panes = new Set<string>();
    for (const h of homes) {
      const group = h.unitId;
      const win = windows.find(w => w.group === group)!;
      expect(win.word).toBe('Window');
      expect(lights.find(l => l.group === group)).toEqual({
        group, light: 'residential', x: win.x + 5, y: win.y + 5, w: win.w - 10, h: win.h - 10,
      });
      const inside = facade.markup.split('data-window-home="' + group + '" data-window-motif="' + h.look.windowMotif + '"')[1];
      expect(inside).toBeDefined();
      const panel = inside.split('data-street-art="balcony"')[0].split('<rect x="-2"')[1];
      expect(panel).toContain('<path');
      panes.add(panel.replaceAll(/#[\da-f]{6}/gi, '').split('<rect x="-4"')[0]);
    }
    expect(panes.size).toBe(14);
  });

  it('交换住户排列后每户带走自己的窗饰和灯光归属，门厅仍保留两扇公共窗', () => {
    const apartment = townBuildingById('res_apartment')!;
    const homes = [...apartment.homes!].reverse();
    const facade = renderTownFacadeSVG({ ...apartment, homes });
    expect(facade.windows.filter(w => !w.group)).toHaveLength(2);
    expect(facade.windows.filter(w => w.group).map(w => w.group)).toEqual(homes.map(h => h.unitId));
    const row = [...facade.markup.matchAll(/data-window-home="([^"]+)" data-window-motif="([^"]+)"/g)];
    expect(row.map(m => m.slice(1))).toEqual(homes.map(h => [h.unitId, h.look.windowMotif]));
  });
});
