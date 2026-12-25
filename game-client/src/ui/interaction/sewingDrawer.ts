import { fashionMaterialPrice, type FashionMaterialId } from '../../../../shared/actor/fashionDesign';
import { type FashionMaterialItemDef } from '../../core/inventory/inventory';
import { SEWING_DRAWER } from '../../core/inventory/shopCatalog';
import { worldClock } from '../../core/scene/clock/worldClock';
import type { Game } from '../../game';
import { renderSkuThumbnailSVG } from '../../renderers/fixtures/marketFixtures';
import { bilingual } from '../education/bilingual';
import { h, mount, svgNode } from '../dom';
import { candyBtn, openModal } from '../feedback';
import { coinIcon } from '../kit';
import './sewingDrawer.css';

/** Shared material drawer. A shop supplies its own real cart, display stock and transfer transaction. */
export function openSewingDrawer(game: Game, options: {
  quantity: (id: FashionMaterialId) => number;
  stock?: (id: FashionMaterialId) => number;
  take: (item: FashionMaterialItemDef) => boolean;
  putBack?: (item: FashionMaterialItemDef) => void;
}) {
  const label = (en:string,zh:string) => bilingual(en,zh,game.s.settings.languageMode);
  const body = h('div', { class:'sewing-drawer', 'data-sewing-drawer':'' });
  function paint() {
    mount(body, ...SEWING_DRAWER.items.map(entry => {
      const price = fashionMaterialPrice(entry.id,worldClock.settings.fashion.materialPrices);
      const item = { ...entry, price };
      const qty = options.quantity(item.id);
      const stock = options.stock?.(item.id);
      const selected = qty > 0;
      const tile = candyBtn([
        svgNode(renderSkuThumbnailSVG(item.id,item.icon,52)), label(item.en,item.zh),
        h('strong',{'aria-label':`${price} 星星币，已选 ${qty}`},coinIcon(14),price,' · × ',qty),
        stock === undefined ? null : h('small',null,label(stock ? 'Left ' + stock : 'Sold out',stock ? '余 '+stock:'售罄')),
      ], selected ? 'mint':'cream', () => {
        game.speakAction(item.en);
        if (options.take(item)) paint();
      }, { [options.stock ? 'data-market-material':'data-boutique-material']:item.id, disabled:stock === 0 });
      return h('div',{class:'sewing-pocket',style:{gridColumn:String(item.drawerCol+1),gridRow:String(item.drawerRow+1)}},
        tile, options.putBack && selected ? candyBtn('−','cream',()=>{options.putBack?.(item);paint();},
          { 'aria-label':'Return one '+item.en+' · 放回一份', 'data-sewing-return':item.id }) : null);
    }));
  }
  paint();
  return openModal({ titleContent:label('Sewing supplies','缝纫抽屉'),kind:'catalog',content:body });
}
