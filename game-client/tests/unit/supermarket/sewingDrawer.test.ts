import { describe, expect, it } from 'vitest';
import { SEWING_DRAWER, SUPERMARKET_ITEMS } from '../../../src/core/inventory/shopCatalog';
import { MARKET_SKU_SLOTS, MARKET_STOCK_IDS } from '../../../src/core/scene/supermarket/marketCatalog';
import { marketRestockPlan, MARKET_SHELF_CAPACITY } from '../../../src/core/scene/supermarket/marketNpcWork';
import { transferShelfToCart } from '../../../src/core/scene/supermarket/marketCartRules';
import { createDisplayStock, stockRevision } from '../../../src/core/interaction/stockTransfer';
import { computeSupermarketQuote } from '../../../src/core/scene/supermarket/marketCommerce';
import { buildCheckoutPackingPlan, physicalOfSave } from '../../../src/core/inventory/inventory';
import { renderSkuProduct } from '../../../src/renderers/fixtures/marketFixtures';
import { apply, freshSave, loadContent } from '../../helpers';

describe('Paid sewing supplies at the grocery shelf', () => {
  it('keeps 6 drawer products out of the baseline shelf art and food catalog', () => {
    expect(MARKET_STOCK_IDS).toHaveLength(MARKET_SKU_SLOTS.length+6);
    const arts = new Set<string>();
    for (const item of SEWING_DRAWER.items) {
      expect(SUPERMARKET_ITEMS.some(food => food.id === item.id)).toBe(false);
      expect(computeSupermarketQuote([{ kind:'pantry',id:item.id,qty:1 }]).ok).toBe(false);
      arts.add(renderSkuProduct(item.id,item.icon));
    }
    expect(arts.size).toBe(6);
  });
  it('checks real shelf availability, protects previous stock revisions and restocks on the same route', () => {
    const item=SEWING_DRAWER.items[0];
    const {shelfStocks,warehouseStocks}=createDisplayStock(MARKET_STOCK_IDS,MARKET_SHELF_CAPACITY,20);
    const request={item,loanId:1,stockVersion:stockRevision(shelfStocks,item.id)};
    const state={role:'customer' as const,loanId:1,parked:false,open:true,busy:false,shelf:shelfStocks,cart:new Map()};
    const result=transferShelfToCart(request,2,state);
    expect(result.ok && result.lines.get('material:'+item.id)?.qty).toBe(2);
    expect(transferShelfToCart(request,2,state)).toMatchObject({ok:false,reason:'changed'});
    expect(marketRestockPlan(SEWING_DRAWER.station,shelfStocks,warehouseStocks)).toContainEqual(expect.objectContaining({sku:item.id,amount:2}));
    expect(computeSupermarketQuote([{kind:'material',id:item.id,qty:2}],{ materialPrices:{[item.id]:7} }).total).toBe(14);
  });
  it('packs through the normal checkout, with duplicate prevention and no food credit', () => {
    const content=loadContent();
    const s=freshSave(content);
    const id='fabric_cotton';
    const physical=physicalOfSave(s);
    const goods=[{kind:'material' as const,id,qty:1}];
    const plan=buildCheckoutPackingPlan(physical,goods,{ mapId:'supermarket', allowNewShoppingBags:0, usePickupCounter:true });
    expect(plan.fits).toBe(true);
    const order={type:'checkoutPurchase' as const, scene:'supermarket',orderId:'drawer_01',total:2,goods,paid:{1:2},
      packing:{buyShoppingBags:0,allocations:[...plan.allocations]}};
    apply(s,order,content);
    const fabric=s.inventory.physical?.stacks.find(v=>v.sku===id);
    expect(fabric).toMatchObject({itemKind:'material',quantity:1});
    expect(fabric?.location.kind).not.toBe('home_container');
    expect(s.inventory.pantry?.[id]).toBeUndefined();
    expect(()=>apply(s,order,content)).toThrow();
  });
});
