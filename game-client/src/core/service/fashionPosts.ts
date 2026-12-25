import type { FashionRoleId } from '../../../../shared/service/service-contracts';

import { FASHION_ROLE_WORK_DEFS } from '../../../../shared/service/fashionWork';

function post(role: FashionRoleId, stations: string[]) {
  const { labelEn: en, labelZh: zh } = FASHION_ROLE_WORK_DEFS[role];
  return { en, zh, stations };
}

export const FASHION_POSTS: Readonly<Record<FashionRoleId, { en: string; zh: string; stations: string[] }>> = {
  boutique_guide: post('boutique_guide', ['tops', 'gown1', 'fitting1']),
  boutique_stylist: post('boutique_stylist', ['window', 'tops', 'bottoms', 'gown1', 'shoes', 'bags', 'accessories', 'fitting1', 'runway', 'checkout']),
  boutique_cashier: post('boutique_cashier', ['checkout']),
  boutique_stock: post('boutique_stock', ['stock', 'stockHooks', 'cart', 'chest']),
  boutique_pack: post('boutique_pack', ['checkout']),
  boutique_photographer: post('boutique_photographer', ['photo', 'camera']),
  boutique_designer: post('boutique_designer', ['fabric', 'sew', 'decorate', 'iron', 'fitting1']),
};
