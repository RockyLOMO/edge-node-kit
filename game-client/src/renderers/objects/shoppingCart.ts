import type { Vec2 } from '../../core/home/roomNav';
import { scopeIds, svgUid } from '../uid';

/** Trusted product SVG in its original 48-unit SKU artwork coordinates. */
export interface CartProductArt {
  readonly skuId: string;
  readonly artwork: string;
}

export function renderCartProductsSVG(products: readonly CartProductArt[]): string {
  const visible = products.slice(0, 6);
  const firstRow = Math.min(3, Math.ceil(visible.length / 2));
  return visible.map((product, i) => {
    const rear = i < firstRow && visible.length > 3;
    const col = rear ? i : visible.length > 3 ? i - firstRow : i;
    const count = rear ? firstRow : visible.length > 3 ? visible.length - firstRow : visible.length;
    const x = (col - (count - 1) / 2) * 26 + (rear ? 5 : 0);
    const y = rear ? -20 : -5 - (col % 2) * 3;
    const scale = rear ? .78 : .92;
    return `<g data-cart-product="${encodeURIComponent(product.skuId)}" transform="translate(${x} ${y}) scale(${scale})"><g transform="translate(-24 -24)">${scopeIds(product.artwork, svgUid())}</g></g>`;
  }).join('');
}

interface ShoppingCartArtwork {
  readonly view: 'front' | 'back' | 'side';
  readonly groundY: number;
  readonly handle: readonly [Vec2, Vec2];
  readonly products?: readonly CartProductArt[];
  /** 套叠车只露出右侧前轮与篮头；前方推车从左侧取出。 */
  readonly nested?: boolean;
}

/** Local basket geometry, shared by the artwork, item transfers and the recipe tag. */
export function shoppingCartGeometry(view: ShoppingCartArtwork['view'], groundY: number) {
  const side = view === 'side';
  const back = view === 'back';
  const width = side ? 136 : 108;
  const start = side ? 10 : -width / 2;
  const end = start + width;
  const depth = side ? 22 : 17;
  const mouthY = groundY - (back ? 125 : 117);
  const lipY = mouthY + depth;
  const basketY = groundY - 27;
  const center = (start + end) / 2;
  const cargo = { x: center + (side ? 7 : 5), y: lipY + 14 };
  return { side, width, start, end, depth, mouthY, lipY, basketY, center, cargo };
}

export function renderShoppingCartSVG({ view, groundY, handle: [left, right], products = [], nested = false }: ShoppingCartArtwork): string {
  const { side, width, start, end, depth, mouthY, lipY, basketY, center, cargo } = shoppingCartGeometry(view, groundY);
  const wheelA = start + 18;
  const wheelB = end - 21;
  if (nested && side) {
    return `<g data-shopping-cart="" data-cart-nested="true" data-cart-ground-y="${groundY}" stroke-linejoin="round" stroke-linecap="round" pointer-events="none">
      <path d="M${wheelB} ${basketY}v17m0 -4h-44" stroke="#58A997" stroke-width="5"/>
      <circle cx="${wheelB}" cy="${groundY - 10}" r="9" fill="#73698B" stroke="#595577" stroke-width="2"/>
      <circle cx="${wheelB}" cy="${groundY - 10}" r="4" fill="#FFEDCC"/>
      <path d="M${end - 48} ${mouthY}h52l-4 ${depth}l-12 ${basketY - lipY}h-46" fill="#ACE7D3" stroke="#60AB99" stroke-width="4"/>
      <path d="M${end - 47} ${lipY}h45m-21 0l-8 ${basketY - lipY}" fill="none" stroke="#65B4A3" stroke-width="3"/>
      <path d="M${end - 41} ${mouthY + 5}h37" stroke="#F5FFF3" stroke-width="4"/>
    </g>`;
  }
  const frames = [wheelA, wheelB].map(x =>
    `<path d="M${x} ${basketY - 2}v${groundY - basketY - 7}" stroke="#69B1A7" stroke-width="5"/>
     <circle cx="${x}" cy="${groundY - 10}" r="10" fill="#7A7295" stroke="#635979" stroke-width="2"/>
     <circle cx="${x}" cy="${groundY - 10}" r="4.5" fill="#E4EDF8"/>
     <path d="M${x - 5} ${groundY - 14}q2 -3 5 -3" fill="none" stroke="#C1B1D9" stroke-width="1.8"/>`,
  ).join('');
  return `<g data-shopping-cart="" data-cart-ground-y="${groundY}" stroke-linejoin="round" stroke-linecap="round" pointer-events="none">
    <ellipse cx="${center + 9}" cy="${groundY + 4}" rx="${width * .53}" ry="8" fill="#C68376" opacity=".14"/>
    ${frames}
    <path d="M${wheelA} ${groundY - 14}H${wheelB}" stroke="#85C8B9" stroke-width="4"/>
    <path d="M${start} ${lipY}l${depth} ${-depth}H${end + 4}l-4 ${depth}Z" fill="#B9F2DC" stroke="#72B9A9" stroke-width="4"/>
    <path d="M${start + depth} ${mouthY + 3}H${end - 2}" stroke="#F7FFF0" stroke-width="2.6"/>
    <path d="M${start + depth} ${mouthY + 5}l8 ${basketY - mouthY - 5}H${end - 15}l15 ${mouthY - basketY + 5}Z" fill="#AEEBD5"/>
    <g transform="translate(${cargo.x} ${cargo.y})">
      <rect data-cart-cargo-anchor="" width="1" height="1" fill="none"/>
      <g data-cart-cargo="">${renderCartProductsSVG(products)}</g>
    </g>
    <path d="M${start} ${lipY}H${end}l-12 ${basketY - lipY}H${start + 12}Z" fill="#DAFAE6" fill-opacity=".19" stroke="#67BDA5" stroke-width="4"/>
    <path d="M${start + 6} ${(lipY + basketY) / 2}H${end - 6}
      M${start + 26} ${lipY}l5 ${basketY - lipY}m${width / 2 - 31} ${lipY - basketY}v${basketY - lipY}m${width / 2 - 26} ${lipY - basketY}l-4 ${basketY - lipY}"
      fill="none" stroke="#88CDBB" stroke-width="2.2"/>
    <path d="M${start + 5} ${lipY + 2}H${end - 4}" stroke="#DEFAE8" stroke-width="2.4"/>
    <path d="M${start + 10} ${basketY - 2}H${end - 12}" stroke="#559D90" stroke-width="6"/>
    <path d="M${start + 9} ${lipY + 6}l${width * .14} 0 -13 24 -3 -13ZM${start + width * .7} ${lipY + 5}h10l-26 42h-10Z" fill="#FFF" opacity=".39"/>
    <path d="M${start + 2} ${lipY - 6}H${end - 1}" stroke="#58AE98" stroke-width="9"/>
    <path d="M${start + 3} ${lipY - 7}H${end - 3}" stroke="#D2FCE4" stroke-width="4"/>
    ${products.length ? '' : `<g data-cart-badge="" transform="translate(${center} ${(lipY + basketY) / 2})">
      <rect x="-19" y="-14" width="38" height="28" rx="12" fill="#FFF4D1" stroke="#DC9B6C" stroke-width="2.8"/>
      <path d="M0 9C-22 -4 -6 -14 0 -6C6 -14 22 -4 0 9Z" fill="#ED819B"/>
    </g>`}
    <path d="M${left.x} ${left.y}L${start + 3} ${lipY + 4} M${right.x} ${right.y}L${side ? start + depth : end - 3} ${side ? mouthY + 6 : lipY + 4}" fill="none" stroke="#81BCAA" stroke-width="4"/>
    <rect data-item-drop="" x="${start}" y="${mouthY}" width="${width}" height="${basketY - mouthY}" fill="transparent" pointer-events="none" aria-hidden="true"/>
    <g data-cart-handle="">
      <path d="M${left.x} ${left.y}L${right.x} ${right.y}" stroke="#D87B98" stroke-width="10"/>
      <path d="M${left.x} ${left.y - 2}L${right.x} ${right.y - 2}" stroke="#FFCAE0" stroke-width="3.2"/>
    </g>
  </g>`;
}
