import { describe, expect, it } from 'vitest';
import { addIngredient, evaluate, newSession, stageOf, undoIngredient } from '../../../src/core/kitchen/cooking';
import { FLOWERS, makeBouquetOrder } from '../../../src/core/home/garden';
import { fashionReachable } from '../../../src/core/education/progress';
import { CELL, canPlace, findFreeSpot } from '../../../src/core/home/room';
import { Rng } from '../../../src/core/rng';
import { TOWN_H, TOWN_W } from '../../../src/renderers/town/buildings';
import { dessertBodySVG, renderIngredientSVG } from '../../../src/renderers/kitchen/food';
import { P2_DESSERTS, P2_INGREDIENTS } from '../../../src/renderers/kitchen/foodExpansion';
import { P2_FURNITURE_ART } from '../../../src/renderers/home/furnitureExpansion';
import { renderFurnitureSVG } from '../../../src/renderers/home/furniture';
import { artSvg } from '../../../src/renderers/registry';
import { apply, freshSave, loadContent, reload } from '../../helpers';
import { isPurchasable } from '../../../../shared/actor/clothing';

const content = loadContent();

describe('P2-A 实物目录', () => {
  it('新增货品具备可购买、可渲染和合法摆放条件', () => {
    const { items, furniture, roomThemes } = content.raw.items;
    // 43 号 H12 新增了 2 件真实衣物（shirt_blue、hat_green）：157 → 159；47 号新增 12 件鞋袜手套 + 3 个空状态：159 → 174；
    // 55 号：16 槽的 3 个空状态 + 928 个可配色目录项 + 24 款发型 + 4 个渐变发色 + 8 款手持物（game-client/scripts/gen-clothing-catalog.mjs 生成）：174 → 1142
    // 66 号服饰兼修：4 款宽松外穿裤装 × 8 色 = 32 个可配色目录项（与 doc55CatalogAndCreate 的 1174 / 118 组同源）：1142 → 1174
    // 74 号：24 款日常服饰 × 9 色。
    expect([items.length, furniture.length, roomThemes.length]).toEqual([1390, 68, 15]);
    const save = freshSave(content);
    // 钱包里放够把整本上架目录、后面的家具和房间主题都买一遍的钱（55 号后上架的有 1000 多件）
    save.inventory.coins =
      items.filter((item) => isPurchasable(item)).reduce((sum, item) => sum + item.price, 0) +
      furniture.reduce((sum, def) => sum + def.price, 0) +
      roomThemes.reduce((sum, theme) => sum + theme.price, 0) +
      500;
    // 逐件核对整本目录（47 号把 12 件鞋袜手套 + 3 个空状态插在了鞋子后面，位置区间不再可靠，改为按价格分类全量覆盖）：
    // 上架的都能买进并产出真实 SVG；免费的默认就拥有；空槽和只能由美容院服务解锁的发型不是商品，只核对图标
    const serviceOnly: string[] = [];
    for (const item of items) {
      if (isPurchasable(item)) {
        apply(save, { type: 'buy', kind: 'item', id: item.id }, content);
      } else if (item.price > 0) {
        serviceOnly.push(item.id);
      } else {
        expect(item.price).toBe(0);
      }
      if (!item.none && item.price > 0 && !isPurchasable(item)) expect(save.inventory.ownedItems, item.id).not.toContain(item.id);
      else if (!item.none) expect(save.inventory.ownedItems, item.id).toContain(item.id);
      expect(artSvg(content, item.assetId), item.id).toMatch(/<(path|ellipse|rect|circle|polygon)/);
    }
    // 不是商品又带价格的，只能是 55 号里由美容院服务解锁的发型和渐变发色
    expect(serviceOnly.length).toBeGreaterThan(0);
    for (const id of serviceOnly) expect(content.item(id)?.grantPolicy, id).toBe('service_only');
    const furnitureArt = new Set();
    for (const def of furniture.slice(32)) {
      if (def.wall) {
        expect(def.artW).toBeLessThanOrEqual(def.w * CELL);
        expect(def.artH).toBeLessThanOrEqual(def.h * CELL);
      }
      expect(P2_FURNITURE_ART[def.id]).toBeTypeOf('function');
      const svg = renderFurnitureSVG(def).replace(/aria-label="[^"]*"/, '');
      furnitureArt.add(svg);
      if (!save.inventory.furniture.some((f) => f.furnitureId === def.id)) {
        apply(save, { type: 'buy', kind: 'furniture', id: def.id }, content);
      }
      expect(save.inventory.furniture.some((f) => f.furnitureId === def.id)).toBe(true);
      const spot = findFreeSpot(content.furniture, [], def);
      expect(spot).toBeTruthy();
      expect(canPlace(content.furniture, [], def, spot!.x, spot!.y, 0)).toBe(true);
      expect(canPlace(content.furniture, [], def, spot!.x, def.wall ? 0 : -1, 0)).toBe(false);
    }
    expect(furnitureArt.size).toBe(36);
    for (const theme of roomThemes.slice(5)) {
      apply(save, { type: 'buy', kind: 'theme', id: theme.id }, content);
      apply(save, { type: 'setRoomTheme', room: 'home', themeId: theme.id }, content);
      expect(reload(save, content).rooms[0].themeId).toBe(theme.id);
    }
    for (const theme of content.raw.scenes.fashionThemes) {
      expect(fashionReachable(theme, freshSave(content), content), theme.id).toBe(true);
    }
  });

  it('16 份新食谱实际需要正确份量和工序，顶料与食材都能渲染', () => {
    const { recipes, ingredients, toppings } = content.raw.recipes;
    expect([recipes.length, ingredients.length, toppings.length]).toEqual([28, 29, 20]);
    expect(new Set(Object.values(P2_DESSERTS)).size).toBe(16);
    for (const recipe of recipes.slice(12)) {
      expect(dessertBodySVG(recipe.id)).toBe(P2_DESSERTS[recipe.id]);
      const session = newSession(recipe.id);
      const order = { recipe: recipe.id, toppings: recipe.toppings };
      expect(evaluate(session, recipe, order).ok).toBe(false);
      session.plate = true;
      for (const { id, count } of recipe.ingredients) {
        for (let n = 0; n < count; n++) expect(addIngredient(session, recipe, id)).toBe(true);
        expect(addIngredient(session, recipe, id)).toBe(false);
        expect(undoIngredient(session, id)).toBe(true);
        expect(addIngredient(session, recipe, id)).toBe(true);
      }
      expect(stageOf(session, recipe)).toBe(recipe.process.length ? 'process' : 'decorate');
      for (const step of recipe.process) {
        expect(stageOf(session, recipe)).toBe('process');
        if (step === 'stir') session.stirred = true;
        if (step === 'bake') session.baked = true;
      }
      expect(stageOf(session, recipe)).toBe('decorate');
      expect(evaluate(session, recipe, order).ok).toBe(false);
      session.toppings.push(...order.toppings);
      expect(evaluate(session, recipe, order).ok).toBe(true);
    }
    for (const i of ingredients.slice(16)) {
      expect(P2_INGREDIENTS[i.id]).toBeTruthy();
      expect(renderIngredientSVG(i.id, i.en, i.zh)).toContain(P2_INGREDIENTS[i.id]);
    }
  });

  it('四种新花进入原版单色与双色订单，发现点在可点视区内', () => {
    expect(FLOWERS).toHaveLength(8);
    for (const flower of FLOWERS.slice(4)) {
      expect(content.word(flower.id)?.en).toBe(flower.en);
      expect(content.word(flower.colorEn)).toBeTruthy();
      const order = makeBouquetOrder(new Rng(flower.id), 2, { [flower.id]: 6 });
      expect(order.lines[0].flower.id).toBe(flower.id);
      expect(order.lines[1].flower.id).not.toBe(flower.id);
    }
    const { photoBackgrounds, fashionThemes, discoveries } = content.raw.scenes;
    expect([photoBackgrounds.length, fashionThemes.length, discoveries.length]).toEqual([12, 10, 20]);
    for (const d of discoveries.slice(10)) {
      expect(d.x).toBeGreaterThan(0);
      expect(d.x).toBeLessThan(d.scene === 'town' ? TOWN_W : 400);
      expect(d.y).toBeGreaterThan(0);
      expect(d.y).toBeLessThan(d.scene === 'town' ? TOWN_H : 360);
    }
  });
});
