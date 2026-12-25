import {
  DEFAULT_FASHION_DESIGN as FIRST_DESIGN, FASHION_COLORS, FASHION_CUT_LIST, FASHION_FABRICS, FASHION_COLOR_SPECS,
  FASHION_PATTERNS, FASHION_ORNAMENTS, FASHION_EDGES, fashionRestrictionOf, matchFashionCutForItem, type FashionDesign,
} from '../../../../shared/actor/fashionDesign';
import { designItem } from '../../core/interaction/fashionPieces';
import { fabricMark, fashionEdge, fashionOrnament, garmentDesignOf } from '../../renderers/actor/clothingArt';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { h, svgNode } from '../../ui/dom';
import type { ItemDef } from '../../core/types';
import { candyBtn, toast } from '../../ui/feedback';
import type { LanguageMode } from '../../ui/scene/interaction/objectActionMenu';
import { bilingual } from '../../ui/education/bilingual';

export const studioTabs = {
  cutId: ['Cut', '版型'], fabric: ['Fabric', '面料'], colorIndex: ['Color', '颜色'],
  pattern: ['Print', '花纹'], ornament: ['Trim', '装饰'], edge: ['Edge', '包边'],
} as const;

/** Reuse the actual geometry table. Unsupported slots never silently turn into dresses. */
export function cutForTag(item: ItemDef) {
  if (item.fashionDesign) return { cutId: item.fashionDesign.cutId, similar: false };
  const original = garmentDesignOf(item.geometryId ?? item.id);
  const match = matchFashionCutForItem({ ...original, slot:item.slot, geometryId:item.geometryId ?? item.id });
  if (match) return { cutId: match.cut.id, similar:match.similar };
}

export function studioOptions(d: FashionDesign, tab: keyof FashionDesign, page:number, lang:LanguageMode,
  select: (d:FashionDesign) => void, turn: (page:number)=>void) {
  const entries = { cutId:FASHION_CUT_LIST, fabric:FASHION_FABRICS, colorIndex:FASHION_COLOR_SPECS, pattern:FASHION_PATTERNS, ornament:FASHION_ORNAMENTS, edge:FASHION_EDGES }[tab];
  const label = (en:string, zh:string) => bilingual(en,zh,lang);
  const count = tab === 'colorIndex' ? 12 : 6;
  const pages = Math.ceil(entries.length / count);
  const grid = h('div', { class:'studio-options is-' + tab });
  entries.slice(page*count, (page+1)*count).forEach((value, i) => {
    const index = i + page*count;
    const next = { ...d, [tab]: tab==='cutId' || tab==='fabric' ? value.id : index };
    const restriction = fashionRestrictionOf(next);
    const active = d[tab] === next[tab];
    const {en,zh}=value;
    const icon = () => {
      if (tab === 'cutId') return svgNode(renderItemIconSVG(designItem({ ...FIRST_DESIGN, cutId:next.cutId }),58));
      if (tab === 'colorIndex' || tab === 'fabric') return h('span', { class:'studio-swatch ' + (tab==='fabric'?next.fabric:''),
        style:{ backgroundColor: FASHION_COLORS[next.colorIndex] } });
      const symbol = tab === 'pattern' ? (index === 15 ? '<path d="M-17-17H17V-4H-17Z" fill="#fffada"/>' : fabricMark(index))
        : tab === 'ornament' ? fashionOrnament(next) : fashionEdge(index,-15,0,30);
      return svgNode(`<svg viewBox="-17 -17 34 34"><rect x="-17" y="-17" width="34" height="34" rx="7" fill="${FASHION_COLORS[d.colorIndex]}"/>${symbol}</svg>`);
    };
    const button = candyBtn([icon(), label(en,zh)], active?'pink':'cream', () => {
      if (!restriction) select(next);
      else toast(label(restriction.reasonEn,restriction.reasonZh));
    }, { class:'studio-choice', 'aria-label':en+' '+zh, 'aria-pressed':String(active),
      'aria-disabled':String(!!restriction), 'data-design-choice':tab+'-'+next[tab] });
    grid.append(button);
  });
  return [grid, ...(pages > 1 ? [h('div',{ class:'studio-pages' },
    candyBtn('‹','cream',()=>turn((page+pages-1)%pages),{ 'aria-label':'Previous page 上一页' }),
    h('strong',{},(page+1)+' / '+pages),
    candyBtn('›','cream',()=>turn((page+1)%pages),{ 'aria-label':'Next page 下一页' }))] : [])];
}

