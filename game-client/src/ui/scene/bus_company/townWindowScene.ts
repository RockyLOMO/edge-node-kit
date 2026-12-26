import { BUS_WINDOW_LAYOUT } from '../../../core/scene/bus_company/busCabinMap';
import { TOWN_BUILDINGS, buildingBaseY } from '../../../core/scene/town/townLayout';
import { townProps } from '../../../core/scene/town/townProps';
import { townPropBounds, townWindowLights } from '../../../renderers/town/townProps';
import { svgGroup } from '../../dom';
import type { SceneRenderer } from '../rendering/sceneRenderer';
import { windowReference, type TransitWindowSource, type WindowLandmark } from '../transit/transitWindows';

/** Live artwork is below the culling wrapper. Referencing that wrapper would lose buildings
 * as soon as the player switches off the exterior follow camera. */
export function townWindowLandmarks(
  renderer: Pick<SceneRenderer, 'getArtNode' | 'getSnapshot'>,
  scopeRefs: (markup: string) => string,
): WindowLandmark[] {
  const lights = townWindowLights();
  const items: WindowLandmark[] = TOWN_BUILDINGS.map(building => {
    const id = 'bld_' + building.id;
    const x = building.x + building.width / 2;
    const y = buildingBaseY(building);
    return {
      id, x, y, halfWidth: building.width / 2 + 14,
      draw: () => {
        const art = renderer.getArtNode(id)!;
        const panes = lights.filter(w => w.x >= building.x && w.x < building.x + building.width &&
          w.y >= building.top && w.y < y);
        return svgGroup(`<use href="${windowReference(art)}" x="${-building.width / 2}" y="${-building.height}"/>` +
          (panes.length ? `<g class="tw-win-lit" data-light="${panes[0].light}" fill="#FFE9A8">
            ${panes.map(w => `<rect x="${w.x - x}" y="${w.y - y}" width="${w.w}" height="${w.h}" rx="3"/>`).join('')}</g>` : ''));
      },
    };
  });
  const props = townProps();
  for (const p of [...props.upright, ...props.shelters]) {
    const id = 'prop_' + p.id;
    const snapshot = renderer.getSnapshot(id);
    const bounds = snapshot?.bounds ?? townPropBounds(p);
    if (!bounds) continue;
    items.push({
      id, x: p.x, y: p.y, priority: snapshot?.depthPriority,
      halfWidth: Math.max(-bounds.offsetX, bounds.offsetX + bounds.width),
      draw: () => {
        const art = renderer.getArtNode(id)!;
        const lamp = p.kind === 'town.street_lamp'
          ? scopeRefs('<use class="tw-lamp-glow" href="#twp_lamp_lit"/>') : '';
        return svgGroup(`<use href="${windowReference(art)}"/>` + lamp);
      },
    });
  }
  return items;
}

/** This adapter supplies the actual town surface, live light variables and single weather pool. */
export function townWindowScene(host: {
  readonly svg: SVGSVGElement;
  readonly weather: SVGSVGElement;
  readonly renderer: SceneRenderer;
  readonly scopeRefs: (markup: string) => string;
}): TransitWindowSource {
  return {
    layout: BUS_WINDOW_LAYOUT, world: host.svg, ground: host.renderer.getLayer('environment')!,
    weather: host.weather, landmarks: townWindowLandmarks(host.renderer, host.scopeRefs),
  };
}
