import { svgUid } from '../uid';
import { HOME_STYLE } from '../home/homeStyle';
/**
 * 公共参数化双扇自动门 / 建筑大门 SVG 组件（Doc 39 §3.4 / M4）。
 *
 * 收口原 `marketFixtures.ts` 与 `bankFixtures.ts` 中重复实现的双扇门绘制：
 * - 统一几何、门框、玻璃门扇、平滑开合比例 `openRatio`（0..1）、门头标牌与安全文本转义；
 * - 超市、银行及后续学校/医院/餐厅仅传主题与语义参数，不再复制门结构。
 */

export interface DoubleDoorTheme {
  readonly frameFill: string;
  readonly frameStroke: string;
  readonly headerFill: string;
  readonly headerTextFill: string;
  readonly glassBackFill: string;
  readonly glassBackOpacity?: number;
  readonly leafFill?: string;
  readonly leafOpacity?: number;
  readonly leafStroke: string;
  readonly handleStyle: 'bar' | 'rect';
  readonly handleColor: string;
  readonly thresholdFill: string;
}

export interface DoubleDoorOptions {
  readonly assetId?: string;
  readonly labelEn: string;
  readonly width?: number;
  readonly height?: number;
  readonly headerWidth?: number;
  readonly headerHeight?: number;
  readonly headerFontSize?: number;
  readonly headerInset?: number;
  readonly open?: boolean;
  readonly openRatio?: number;
  readonly theme: DoubleDoorTheme;
}

function escapeXmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const DOUBLE_DOOR_THEMES = {
  market: (accent = '#10B981'): DoubleDoorTheme => ({
    frameFill: '#F8FAFC',
    frameStroke: accent,
    headerFill: accent,
    headerTextFill: '#FFFFFF',
    glassBackFill: '#E0F2FE',
    glassBackOpacity: 0.65,
    leafFill: '#FFFFFF',
    leafOpacity: 0.72,
    leafStroke: '#64748B',
    handleStyle: 'bar',
    handleColor: accent,
    thresholdFill: '#94A3B8',
  }),
  bank: (): DoubleDoorTheme => ({
    frameFill: '#FEF3C7',
    frameStroke: '#B45309',
    headerFill: '#1D4ED8',
    headerTextFill: '#FEF08A',
    glassBackFill: '#DBEAFE',
    glassBackOpacity: 1,
    leafFill: '#FFFFFF',
    leafOpacity: 0.78,
    leafStroke: '#1E40AF',
    handleStyle: 'rect',
    handleColor: '#F59E0B',
    thresholdFill: '#B45309',
  }),
} as const;

export function renderDoubleDoorSVG(opts: DoubleDoorOptions): string {
  const width = Math.max(60, opts.width ?? 96);
  const height = Math.max(72, opts.height ?? 108);
  const halfW = width / 2;
  const inset = 6;
  const innerW = width - inset * 2;
  const innerH = height - 10;
  const leafW = innerW / 2 - 1;
  const headerW = opts.headerWidth ?? Math.max(width - 8, 88);
  const headerH = opts.headerHeight ?? 18;
  const headerY = opts.headerInset === undefined ? -(height + headerH - 6) : opts.headerInset - height;
  const headerFontSize = opts.headerFontSize ?? 10.5;
  const openRatio = Math.max(0, Math.min(1, opts.openRatio ?? (opts.open ? 1 : 0)));
  const isOpen = openRatio > 0.05;
  const shift = Number((leafW * 0.58 * openRatio).toFixed(1));
  const t = opts.theme;
  const leafFill = t.leafFill ?? '#FFFFFF';
  const leafOpacity = t.leafOpacity ?? 0.75;
  const glassBackOpacityAttr =
    t.glassBackOpacity !== undefined && t.glassBackOpacity < 1 ? ` opacity="${t.glassBackOpacity}"` : '';

  const defaultHandleTop = -Math.round(height * 0.59);
  const handleTop = opts.headerInset === undefined ? defaultHandleTop : Math.max(defaultHandleTop, headerY + headerH + 6);
  const handleBottom = opts.headerInset === undefined ? -Math.round(height * 0.37) : Math.min(-18, handleTop + 18);
  const leftHandle =
    t.handleStyle === 'rect'
      ? `<rect x="-10" y="${-Math.round(height * 0.545)}" width="4" height="22" rx="2" fill="${t.handleColor}"/>`
      : `<line x1="-10" y1="${handleTop}" x2="-10" y2="${handleBottom}" stroke="${t.handleColor}" stroke-width="3" stroke-linecap="round"/>`;
  const rightHandle =
    t.handleStyle === 'rect'
      ? `<rect x="6" y="${-Math.round(height * 0.545)}" width="4" height="22" rx="2" fill="${t.handleColor}"/>`
      : `<line x1="10" y1="${handleTop}" x2="10" y2="${handleBottom}" stroke="${t.handleColor}" stroke-width="3" stroke-linecap="round"/>`;

  return `<g data-asset-id="${escapeXmlText(opts.assetId ?? 'shared.object.double_door')}" data-open="${isOpen ? 'true' : 'false'}" data-open-ratio="${openRatio.toFixed(2)}">
    <rect x="${-halfW}" y="${-height}" width="${width}" height="${height}" rx="10" fill="${t.frameFill}" stroke="${t.frameStroke}" stroke-width="3"/>
    <rect x="${-halfW + inset}" y="${-(height - 6)}" width="${innerW}" height="${innerH}" rx="4" fill="${t.glassBackFill}"${glassBackOpacityAttr}/>
    <g class="door-leaf-left" transform="translate(${-shift} 0)">
      <rect x="${-halfW + inset}" y="${-(height - 6)}" width="${leafW}" height="${innerH}" rx="3" fill="${leafFill}" fill-opacity="${leafOpacity}" stroke="${t.leafStroke}" stroke-width="2"/>
      ${leftHandle}
    </g>
    <g class="door-leaf-right" transform="translate(${shift} 0)">
      <rect x="1" y="${-(height - 6)}" width="${leafW}" height="${innerH}" rx="3" fill="${leafFill}" fill-opacity="${leafOpacity}" stroke="${t.leafStroke}" stroke-width="2"/>
      ${rightHandle}
    </g>
    <rect x="${-headerW / 2}" y="${headerY}" width="${headerW}" height="${headerH}" rx="6" fill="${t.headerFill}"/>
    <text x="0" y="${headerY + headerH - 5}" text-anchor="middle" font-size="${headerFontSize}" font-weight="900" fill="${t.headerTextFill}" data-artwork-text="true">${escapeXmlText(opts.labelEn)}</text>
    <rect x="${-halfW + 2}" y="-4" width="${width - 4}" height="5" rx="2.5" fill="${t.thresholdFill}"/>
  </g>`;
}


type DoorVariant = 'garden' | 'warehouse' | 'restroom' | 'staff';

function renderSlidingDoorLeaf(opts: {
  side: 'left' | 'right' | 'top' | 'bottom';
  x: number; y: number; width: number; height: number; fill: string; stroke: string; glass: boolean;
  grip?: boolean;
}): string {
  const { side, x, y, width, height, glass, fill, stroke } = opts;
  const vertical = side === 'top' || side === 'bottom';
  const accent = glass && vertical && opts.grip
    ? `<path d="M${x + 3} ${y + 16}l${width - 6} -10v5l${6 - width} 10Z" fill="#f4ffff" opacity=".63"/>
      <path d="M${x + 4} ${y + 9}v${height - 19}" fill="none" stroke="#dff9ff" stroke-width="1.2" opacity=".69"/>`
    : glass
    ? `<path d="M${x + 4} ${y + 12}l${Math.max(2, width * 0.45)} ${-height * 0.07}" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" opacity=".75"/>`
    : `<rect x="${x + 4}" y="${y + 5}" width="${width - 8}" height="${height - 11}" rx="2"
        fill="#fff4d4" fill-opacity=".14" stroke="${stroke}" stroke-opacity=".33"/>
      ${opts.grip ? '' : `<path d="M${x + (side === 'left' ? width - 7 : 7)} ${y + height * 0.55}v8"
        stroke="${stroke}" stroke-width="2.8" stroke-linecap="round"/>`}`;
  const handleX = x + (side === 'left' ? width - 9 : 9);
  const handleY = y + height * .5 - 6;
  const grip = vertical && opts.grip
    ? `<path data-door-grip="" d="M${x + 3} ${y + (side === 'top' ? height - 6 : 6)}h${width - 6}" stroke="${stroke}" stroke-width="2.6" stroke-linecap="round"/>`
    : (opts.grip || (glass && !vertical))
    ? `<g data-door-grip="" stroke-linecap="round">
      <path d="M${handleX + .8} ${handleY + .4}v12" stroke="#dd9560" stroke-width="4.5"/>
      <path d="M${handleX} ${handleY}v12" stroke="#ffd58c" stroke-width="3.7"/>
      <path d="M${handleX - .5} ${handleY + 1.3}v8.5" stroke="#fff9e0" stroke-width="1.05" opacity=".8"/>
    </g>` : '';
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="3" fill="${fill}" fill-opacity="${glass ? 0.78 : 1}" stroke="${stroke}" stroke-width="2"/>
    ${accent}${grip}`;
}

type SlidingLeafSide = 'start' | 'end';
type DoorTravel = { readonly x: number; readonly y: number };

const clampOpenness = (value: number): number => Math.min(1, Math.max(0, value));

/** Offsets in SVG space, along the same track that defines the clipped opening. */
function slidingDoorTrackOffset(openness: number, travel: DoorTravel, side: SlidingLeafSide): DoorTravel {
  const ratio = clampOpenness(openness) * (side === 'start' ? -1 : 1);
  return { x: Math.round(travel.x * ratio * 100) / 100 || 0, y: Math.round(travel.y * ratio * 100) / 100 || 0 };
}

export function slidingDoorTrackTransform(openness: number, travel: DoorTravel, side: SlidingLeafSide): string {
  const { x, y } = slidingDoorTrackOffset(openness, travel, side);
  return `translate(${x} ${y})`;
}

/** Shared sliding track for wall openings and low indoor gates. Art travels as-is in world coordinates. */
export function renderSlidingDoorLeaves(opts: {
  id: string;
  openness: number;
  travel: DoorTravel;
  clip: { points: string };
  leaves: (side: SlidingLeafSide) => string;
  leafNames?: readonly [string, string];
  leafClass?: string;
  singleLeaf?: boolean;
  /** A split assembly may mount each leaf at its own world depth. */
  onlySide?: SlidingLeafSide;
  rootAttributes?: string;
  behind?: string;
  inFront?: string;
}): string {
  const { id, travel, leaves, leafNames = ['start', 'end'], leafClass, rootAttributes = '', behind = '', inFront = '' } = opts;
  const openness = clampOpenness(opts.openness);
  const clipId = `sliding-door-${svgUid()}`;
  const sides: readonly SlidingLeafSide[] = opts.onlySide ? [opts.onlySide] : opts.singleLeaf ? ['start'] : ['start', 'end'];
  const leafTags = sides.map(side =>
    `<g${leafClass ? ` class="${leafClass}"` : ''} data-door-leaf="${leafNames[side === 'start' ? 0 : 1]}" data-sliding-leaf="${side}" transform="${slidingDoorTrackTransform(openness, travel, side)}">${leaves(side)}</g>`);
  return `<g data-sliding-door="${id}" data-door-open="${Math.round(openness * 100)}" data-sliding-travel-x="${travel.x}" data-sliding-travel-y="${travel.y}" ${rootAttributes}>
    <defs><clipPath id="${clipId}"><polygon points="${opts.clip.points}"/></clipPath></defs>
    ${behind}
    <g clip-path="url(#${clipId})">${leafTags.join('')}</g>
    ${inFront}
  </g>`;
}

function rectClip(x: number, y: number, w: number, h: number): { points: string } {
  return { points: `${x},${y} ${x + w},${y} ${x + w},${y + h} ${x},${y + h}` };
}


interface SideSlidingDoorOptions {
  id: string;
  span: number;
  thickness: number;
  openness: number;
  variant: 'warehouse' | 'staff';
}

/** The leaf assembly and near jamb can sort at separate floor anchors. */
export function renderSideSlidingDoorParts(opts: SideSlidingDoorOptions): { body: string; frontJamb: string } {
  const { id, span, thickness, openness, variant } = opts;
  const scope = svgUid();
  const glazing = `frosted-door-${scope}`;
  const half = span / 2;
  const wall = thickness / 2;
  const stock = variant === 'warehouse';
  const housing = stock ? 22 : 13;
  const faceWidth = housing + wall;
  const surface = stock ? `url(#${glazing})` : '#ffbbba';
  const edge = stock ? '#459ccc' : '#d97388';
  const leaf = (side: 'top' | 'bottom') => renderSlidingDoorLeaf({
    side, x: 1 - wall, y: side === 'top' ? -half : 0,
    width: faceWidth - 3, height: half, fill: surface, stroke: edge, glass: stock, grip: true,
  });
  const jamb = (y: number, rear: boolean) => `<g data-door-jamb="" transform="translate(0 ${y})">
      <path d="M${-wall} -6H${wall}l${housing - wall} 3v8H${wall}l${-thickness} -3Z" fill="#f7b77c" stroke="#d98e5e" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M${-wall} -6H${wall}l${housing - wall} 3H${wall}L${-wall} -4Z" fill="#fff4da"/>
      <path d="M${-wall + 1} -3H${wall - 1}v6H${-wall + 1}Z" fill="#ffd29c"/>
      ${rear ? `<rect x="${wall + 1}" y="-2.6" width="${housing - wall - 3}" height="5.2" rx="1.9" fill="${edge}"/>
        <circle data-door-sensor="true" data-sliding-door-light="" cx="${housing - 4.7}" cy="0" r="1.35" fill="${openness > 0 ? '#fff0a7' : '#a1dfd8'}"/>` : ''}
    </g>`;
  const body = renderSlidingDoorLeaves({
    id,
    openness,
    travel: { x: 0, y: half },
    clip: rectClip(-wall, -half, faceWidth, span),
    leaves: (side) => leaf(side === 'start' ? 'top' : 'bottom'),
    leafNames: ['top', 'bottom'],
    behind: `<defs>
      ${stock ? `<linearGradient id="${glazing}" x2="1" y2=".26"><stop stop-color="#ecfbff"/>
        <stop offset=".53" stop-color="#a6e8ff"/><stop offset="1" stop-color="#68c5f5"/></linearGradient>` : ''}
    </defs>
    ${stock ? `<path d="M${-wall} ${-half}H${wall}v${span}H${-wall}Z" fill="#ffe2bc"/>
    <path d="M${wall} ${-half}H${housing}v${span}H${wall}Z" fill="#f6bd8e"/>
    <path d="M${housing - 4} ${-half}h4v${span}h-4Z" fill="${edge}" opacity=".52"/>` : ''}
    <path data-door-track="" d="M${2 - wall} ${-half}v${span}m${thickness - 4} 0v${-span}" fill="none" stroke="${stock ? '#d99666' : '#BC9C7D'}" stroke-opacity="${stock ? 1 : .45}" stroke-width="${stock ? 1.1 : .65}"/>
    `,
    inFront: jamb(-half, true),
  });
  return { body, frontJamb: jamb(half, false) };
}

export function renderSideSlidingDoorPanels(opts: SideSlidingDoorOptions): string {
  const { body, frontJamb } = renderSideSlidingDoorParts(opts);
  return `<g>${body}${frontJamb}</g>`;
}

/** A stable portal in its wall's local elevation. */
export function renderSlidingDoorPanels(opts: {
  id: string;
  width: number;
  height: number;
  openness: number;
  variant: DoorVariant;
  travel?: number;
  approach?: 'north' | 'south';
  /** The world continues behind this opening, including actors passing through. */
  throughOpening?: boolean;
  /** 自定义门扇底色 / 描边色（例如女卫生间用蜜桃粉门扇，默认走 variant 主题） */
  surfaceFill?: string;
  accentInk?: string;
  /** 贴在左右门扇本体上的装饰 / 门牌，随门扇一起平移、裁切，绝不漂浮在门洞空中 */
  leafOverlay?: (side: 'left' | 'right') => string;
}): string {
  const { id, width, height, openness, variant, leafOverlay } = opts;
  const half = width / 2;
  const travel = opts.travel ?? half;
  const key = svgUid();
  const recess = `door-recess-${key}`;
  const surface = opts.surfaceFill ?? (variant === 'restroom' ? '#a4edd0' : variant === 'staff' ? '#ffbbba' : variant === 'warehouse' ? HOME_STYLE.wood.fill : HOME_STYLE.sky.fill);
  const ink = opts.accentInk ?? (variant === 'restroom' ? '#53ad96' : variant === 'staff' ? '#d97388' : variant === 'warehouse' ? '#c58a5c' : '#459ccc');
  const glass = variant === 'garden';
  const leaf = (side: 'left' | 'right') =>
    renderSlidingDoorLeaf({
      side,
      x: side === 'left' ? -half : 0, y: -height,
      width: half, height, fill: surface, stroke: ink, glass, grip: true,
    }) + (leafOverlay ? leafOverlay(side) : '');
  const threshold = opts.approach !== undefined
    ? `<path d="M${-half - 4} 2H${half + 4}l-4-7H${-half}Z" fill="#ffe1b7" stroke="#dfa475" stroke-width="1.2"/>
      <path d="M${1 - half} -3H${half - 1}m${2 - width} 3h${width - 2}" stroke="#fff7e7" stroke-width="1"/>`
    : `<path d="M${-half - 4} 0H${half + 4}l-3 5H${-half - 4}Z" fill="#b4ad9b" stroke="#867f71" stroke-width="1.2"/>
      <path d="M${-half + 1} 1.5H${half - 1}m${2 - width} 2h${width - 2}" stroke="#e8e5d6" stroke-width="1"/>`;
  return renderSlidingDoorLeaves({
    id,
    openness,
    travel: { x: travel, y: 0 },
    clip: rectClip(-half, -height, width, height),
    leaves: (side) => leaf(side === 'start' ? 'left' : 'right'),
    leafNames: ['left', 'right'],
    rootAttributes: opts.approach ? `data-door-approach="${opts.approach}"` : '',
    behind: opts.throughOpening ? '' : `    <defs>
      <linearGradient id="${recess}" x2="0" y2="1"><stop stop-color="#63b9ac"/>
        <stop offset=".65" stop-color="#92d4bf"/><stop offset="1" stop-color="#d5edd2"/></linearGradient>
    </defs>
    <path d="M${-half - 7} 0V${-height - 7}H${half + 7}V0" fill="#ffe7c3" stroke="#dfa475" stroke-width="2" stroke-linejoin="round"/>
    <g data-door-recess="" opacity="${1 - openness * .78}">
      <rect x="${-half}" y="${-height}" width="${width}" height="${height}" fill="url(#${recess})"/>
      <path d="M${-half} ${-height}L${11 - half} ${11 - height}V-16L${-half} 0Z" fill="#74c6b4"/>
      <path d="M${half} ${-height}L${half - 11} ${11 - height}V-16L${half} 0Z" fill="#61ae9f"/>
      <path d="M${-half} 0L${11 - half} -16H${half - 11}L${half} 0Z" fill="#d3eac9"/>
      <path d="M${7 - half} -6H${half - 7}M${17 - half} -11H${half - 17}" stroke="#cfcec0" stroke-width="1.2" opacity=".7"/>
    </g>`,
    inFront: `${opts.throughOpening ? `<path d="M${-half - 4} 0V${-height - 4}H${half + 4}V0" fill="none" stroke="#dfa475" stroke-width="7" stroke-linejoin="round"/>` : ''}
    <path d="M${-half - 4} 1V${-height - 4}H${half + 4}V1" fill="none" stroke="#fff5e2" stroke-width="2" stroke-linejoin="round"/>
    <path d="M${-half - 1} 0V${-height - 1}H${half + 1}V0" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/>
    ${opts.approach !== undefined ? `<path d="M${-half - 7} ${2 - height}h4v${height - 4}h-4Zm${width + 10} 0h4v${height - 4}h-4Z" fill="#edba92"/>
      <path d="M${-half - 5} ${6 - height}v${height - 11}m${width + 10} 0v${11 - height}" stroke="#f6efdb" stroke-width="1.2"/>` : ''}
    ${threshold}
    <rect x="-7" y="${-height - 6}" width="14" height="4.5" rx="2.2" fill="#ffe7a8" stroke="${ink}" stroke-width="1.1"/>
    `,
  });
}
