const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Keep offscreen artwork outside the moving viewport's layout tree. A detached
 * fragment would break document-local <use> references (e.g. a vehicle window).
 * Only the visual part travels. Its interaction root stays in the depth list.
 */
export class SvgArtStore {
  private readonly positions = new Map<SVGElement, { parent: Node; next: Element | null }>();
  private store?: { svg: SVGSVGElement; defs: SVGDefsElement };

  park(world: SVGSVGElement, art: SVGElement): void {
    const parent = art.parentNode;
    if (!parent || !world.parentNode || this.positions.has(art)) return;
    if (!this.store) {
      const store = document.createElementNS(SVG_NS, 'svg');
      store.setAttribute('data-scene-art-store', '');
      store.setAttribute('width', '0');
      store.setAttribute('height', '0');
      store.setAttribute('aria-hidden', 'true');
      store.setAttribute('focusable', 'false');
      store.style.display = 'none';
      store.style.pointerEvents = 'none';
      this.store = { svg: store, defs: store.appendChild(document.createElementNS(SVG_NS, 'defs')) };
      world.parentNode.appendChild(store);
    }
    this.positions.set(art, { parent, next: art.nextElementSibling });
    this.store.defs.appendChild(art);
  }

  restore(art: SVGElement): void {
    const slot = this.positions.get(art);
    if (!slot) return;
    this.positions.delete(art);
    if (art.parentNode !== this.store?.defs) return;
    const { parent, next } = slot;
    parent.insertBefore(art, next?.parentNode === parent ? next : null);
  }

  clear(): void {
    for (const art of this.positions.keys()) this.restore(art);
    this.store?.svg.remove();
    this.store = undefined;
  }
}
