import { describe, expect, it } from 'vitest';
import { freshSave, loadContent, NOW } from '../../helpers';
import { homeCheckoutPractice, homeGoods } from '../../../src/core/interaction/homeGoods';
import { listeningChoices } from '../../../src/core/education/english';
import { Rng } from '../../../src/core/rng';
import { cashierSubmission } from '../../../src/activities/education/cashier';
import { homeCheckoutPair } from '../../../../shared/service/homeCheckout';
import { applyAction } from '../../../src/core/rules';
import { resolveSupermarketOffer } from '../../../src/core/scene/supermarket/marketCommerce';
import { isPurchasable } from '../../../../shared/actor/clothing';

const content = loadContent();
const stock = homeGoods(content);

describe('70 顾客英语穿搭心愿', () => {
  it('粉裙同名只展示客人指定的那一件，干扰项忽略大小写、多余空白和其他部位', () => {
    const pink = content.item('dress_pink')!;
    const cherry = content.item('dress_cherry_blossom')!;
    const blue = content.item('dress_blue')!;
    const rack = [pink, cherry, blue, { ...pink, id: 'a', en: ' Pink   DRESS ' },
      { ...blue, id: 'b', en: 'BLUE  dress' }, { ...blue, id: 'c', en: ' ' },
      { ...blue, id: 'd', slot: 'shoes' as const, en: 'blue shoes' }];
    for (const target of [cherry, pink]) {
      for (let round = 0; round < 12; round++) {
        const choices = listeningChoices([target], rack, new Rng(round));
        expect(choices).toHaveLength(2);
        expect(choices).toContain(target);
        expect(choices.some(i => i.id === 'b' || i.id === blue.id)).toBe(true);
      }
    }
  });
});

describe('70 家居生活馆与美容院的商品分工', () => {
  it('家具与在售主题和超市共用目录、英文名、真实单价和物品图，不混入服饰', () => {
    expect(stock.furniture.map(g => g.id)).toEqual([...content.furniture.keys()]);
    expect(stock.theme.map(g => g.id)).toEqual([...content.roomThemes.values()].filter(t => t.price > 0).map(t => t.id));
    for (const entry of [...stock.furniture, ...stock.theme]) {
      expect(entry).toMatchObject(resolveSupermarketOffer(entry.kind, entry.id, content)!);
      expect(entry.en).not.toMatch(/^room theme$|^$/i);
      expect(entry.assetId).toBe((entry.kind === 'theme' ? content.roomThemes : content.furniture).get(entry.id)?.assetId);
    }
  });

  it.each([0, 1, 2])('难度 %i 的小店员练习只用两件商品的实际名称和售价', level => {
    const menu = [...stock.furniture, ...stock.theme];
    for (let round = 0; round < 36; round++) {
      const task = homeCheckoutPractice(stock, 'charA', round, level)!;
      const pair = homeCheckoutPair('charA', round, level, menu)!;
      expect(task.hint.kind).toBe('add100');
      if (task.hint.kind !== 'add100') throw new Error('Wrong cashier activity');
      const { a, b } = task.hint;
      expect(task.answer).toBe(a + b);
      expect(task.answer).toBeLessThan(100);
      if (level === 0) expect(a % 10 + b % 10).toBeLessThan(10);
      const lines = pair.map(id => menu.find(g => g.id === id)!);
      expect(lines.map(g => g.unitPrice)).toEqual([a, b]);
      for (const g of lines) expect(task.question).toContain(g.zh + ' ' + g.unitPrice + ' 元');
    }
    expect(homeCheckoutPractice({ furniture: [], theme: [] }, 'charA', 0, level)).toBeUndefined();
  });

  it('同角色同轮重开不换题，错误和空输入不产生提交，提示后仍核对实际数值', () => {
    const task = homeCheckoutPractice(stock, 'charB', 0, 0)!;
    expect(homeCheckoutPractice(stock, 'charB', 0, 0)).toEqual(task);
    const questions = Array.from({ length: 8 }, (_, round) => homeCheckoutPractice(stock, 'charB', round, 0)!.question);
    expect(new Set(questions).size).toBeGreaterThan(1);
    expect(cashierSubmission(task, null, false)).toBeUndefined();
    expect(cashierSubmission(task, task.answer - 1, false)).toBeUndefined();
    expect(cashierSubmission(task, task.answer + 1, true)).toBeUndefined();
    expect(cashierSubmission(task, task.answer, false)).toEqual({ answer: task.answer, outcome: 'independent' });
    expect(cashierSubmission(task, task.answer, true)).toEqual({ answer: task.answer, outcome: 'hinted' });
  });

  it('真实收银规则扣款后只配送一次家具，服饰所有权不变', () => {
    const save = freshSave(content);
    const { coins, ownedItems, furniture } = save.inventory;
    const oldOwned = [...ownedItems];
    const product = stock.furniture.find(g => g.unitPrice > 0 && g.unitPrice <= 20 && !furniture.some(f => f.furnitureId === g.id))!;
    const action = {
      type: 'checkoutPurchase' as const, scene: 'shop', orderId: 'home-goods-test', total: product.unitPrice,
      goods: [{ kind: product.kind, id: product.id, qty: 1 }], paid: {}, paidCash: { bill_20: 1 },
    };
    const ctx = { now: NOW, journal: [] };
    applyAction(save, action, content, ctx);
    expect(() => applyAction(save, action, content, ctx)).toThrow();
    expect(save.inventory.furniture.filter(f => f.furnitureId === product.id)).toHaveLength(1);
    expect(save.inventory.coins).toBe(coins - product.unitPrice);
    expect(save.inventory.ownedItems).toEqual(oldOwned);
  });

  it('发型与发色保留原价，职业款与服务专用款不能当商品', () => {
    const inventory = content.itemsInCategory('hair').filter(item =>
      (item.slot === 'hairStyle' || item.slot === 'hairColor') && isPurchasable(item));
    expect(Object.fromEntries(inventory.map(i => [i.id, i.price]))).toEqual({
      hair_side_pony: 14, hair_braids: 18, hair_half_up: 20, hair_short_curls: 16, hairc_peach: 12, hairc_mint: 12,
    });
  });
});
