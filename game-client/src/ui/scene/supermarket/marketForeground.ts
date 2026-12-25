import { marketRoomsAt, type MarketRoom } from '../../../core/scene/supermarket/marketLayout';
import type { Vec2 } from '../../../core/home/roomNav';
import { bindSlidingDoorLeaves } from '../interaction/slidingDoorView';
import type { WorldRenderPort } from '../rendering/sceneRenderer';

/** Room cuts own visibility. The camera owns display, and only their intersection can receive focus. */
export function syncMarketFocus(element: SVGElement): void {
  if (element.getAttribute('role') !== 'button') return;
  const active = element.getAttribute('visibility') !== 'hidden' && !element.hasAttribute('data-offscreen');
  element.setAttribute('tabindex', active ? '0' : '-1');
  element.setAttribute('aria-hidden', String(!active));
}

/** Keep world nodes stable when opening a door or changing the room cutaway. */
export function mountMarketForeground(svg: SVGSVGElement, renderer: Pick<WorldRenderPort, 'update'>) {
  const backdrops = [...svg.querySelectorAll<SVGGElement>('[data-market-room-backdrop]')];
  const publicBackdrop = svg.querySelector('[data-market-public-backdrop]');
  const publicFurniture = [...svg.querySelectorAll<SVGGElement>('[data-market-public-entity]')];
  const concealed = [...svg.querySelectorAll<SVGGElement>('[data-market-enclosed]')];
  const sortLayer = svg.querySelector('[data-layer="y-sorted"]');
  const roomClips = new Map([...svg.querySelectorAll<SVGClipPathElement>('[data-market-room-clip]')]
    .map(clip => [clip.dataset.marketRoomClip, clip.id]));
  const doors = [...svg.querySelectorAll<SVGGElement>('[data-market-door-room]')].map(door => ({
    door,
    publicFace: door.querySelector('[data-market-door-public]'),
    roomReturn: door.querySelector('[data-market-door-return]'),
  }));
  const stalls = [...svg.querySelectorAll<SVGGElement>('[data-market-stall]')].map(door => ({
    door, label: door.getAttribute('aria-label'),
    free: door.querySelector('[data-stall-free]'), locked: door.querySelector('[data-stall-locked]'),
  }));
  const doorNodes = new Map([...svg.querySelectorAll<SVGGElement>('[data-sliding-door]')].map(panel => {
    const gate = panel.closest<SVGGElement>('[data-gate-open]');
    const checkout = panel.closest<SVGGElement>('[data-market-gate-art]');
    return [panel.dataset.slidingDoor, { gate, checkout, update: bindSlidingDoorLeaves(panel) }] as const;
  }));
  let currentRoom: MarketRoom | null | undefined;
  return {
    updateSeat(stationId?: string): void {
      for (const { door, label, free, locked } of stalls) {
        const occupied = door.dataset.marketStall === stationId;
        if (door.dataset.occupied === String(occupied)) continue;
        door.dataset.occupied = String(occupied);
        door.setAttribute('aria-label', occupied ? `${label} · Occupied 使用中` : label!);
        free?.setAttribute('display', occupied ? 'none' : 'inline');
        locked?.setAttribute('display', occupied ? 'inline' : 'none');
      }
    },
    update(point: Vec2): void {
      const room = marketRoomsAt(point);
      if (room === currentRoom) return;
      currentRoom = room;
      const clip = room ? roomClips.get(room) : null;
      if (clip) sortLayer?.setAttribute('clip-path', `url(#${clip})`);
      else sortLayer?.removeAttribute('clip-path');
      publicBackdrop?.setAttribute('visibility', room ? 'hidden' : 'visible');
      for (const backdrop of backdrops) {
        backdrop.setAttribute('visibility', backdrop.dataset.marketRoomBackdrop === room ? 'visible' : 'hidden');
      }
      function show(element: SVGElement, visible: boolean): void {
        element.setAttribute('visibility', visible ? 'visible' : 'hidden');
        const { marketSku, marketStation } = element.dataset;
        if (marketSku) renderer.update(`sku:${marketSku}`, { visible });
        else if (marketStation) renderer.update(`station:${marketStation}`, { visible });
        syncMarketFocus(element);
      }
      for (const item of publicFurniture) show(item, room === null);
      for (const station of concealed) show(station, station.dataset.marketEnclosed === room);
      for (const { door, publicFace, roomReturn } of doors) {
        const isFromRoom = room && door.dataset.marketDoorRoom === room;
        show(door, room === null || Boolean(isFromRoom));
        publicFace?.setAttribute('display', isFromRoom ? 'none' : 'inline');
        roomReturn?.setAttribute('display', isFromRoom ? 'inline' : 'none');
      }
    },
    updateDoor(id: string, openness: number): void {
      const node = doorNodes.get(id);
      if (!node) return;
      node.update(openness);
      const open = Math.round(openness * 100) > 0;
      if (!node.gate || node.gate.dataset.gateOpen === String(open)) return;
      node.gate.dataset.gateOpen = String(open);
      if (node.checkout) node.checkout.dataset.open = String(open);
    },
  };
}
