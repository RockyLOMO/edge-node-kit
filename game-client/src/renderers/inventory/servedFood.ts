import type { Content } from '../../core/content';
import { BAKERY_MENU } from '../../core/inventory/shopCatalog';
import { HOME_DISH_MAP, type InventoryStack } from '../../../../shared/inventory/inventory';
import { renderDishSVG, renderKitchenFood } from '../kitchen/foodStages';
import { renderFoodSVG } from '../kitchen/food';

export type ServedFood = Pick<InventoryStack, 'sku' | 'itemKind' | 'quantity' | 'dishLook'>;

/** 实物与用餐面板使用同一个成品，保留本次作品的摆盘、火候与食材状态。 */
export function renderServedFoodSVG(content: Content, stack: ServedFood, size: number, bites = 0): string {
  if (stack.itemKind === 'pantry') return renderKitchenFood(stack.sku, 'whole', size);
  if (HOME_DISH_MAP.has(stack.sku)) {
    return renderDishSVG(stack.sku, stack.dishLook?.look, bites).replace('<svg ', `<svg width="${size}" height="${size}" `);
  }
  const bakery = BAKERY_MENU.find(item => item.id === stack.sku);
  const id = bakery?.serving?.dessertId ?? bakery?.recipeId;
  const recipe = id && content.recipes.get(id);
  return recipe ? renderFoodSVG(recipe, [], size, bakery?.serving) : '';
}
