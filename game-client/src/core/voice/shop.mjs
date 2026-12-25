/**
 * 小镇精品店（shop）的语音：买下之后读的那句、试穿和预览的按钮、页签。
 * 只导出 registerShop(registry, raw)。
 */
import { arr, keyOf, obj, str } from './util.mjs';

export function registerShop(r, raw) {
  const source = obj(raw);
  const items = arr(obj(source.items).items);
  const furniture = arr(obj(source.items).furniture);
  const buy = r.scope('shop', 'buy');
  for (const it of items) {
    const en = str(obj(it).en);
    if (en && !obj(it).none && Number(obj(it).price) > 0) buy.say(`item-${keyOf(str(obj(it).id))}`, `You bought the ${en}!`, { category: 'shop' });
  }
  for (const f of furniture) {
    const en = str(obj(f).en);
    if (en) buy.say(`furniture-${keyOf(str(obj(f).id))}`, `You bought the ${en}!`, { category: 'shop' });
  }
  buy.say('yours-now', 'It is yours now!', { category: 'shop' });
  const ui = r.scope('shop', 'ui');
  for (const text of ['Try On', 'Preview']) ui.line(text, { category: 'ui' });
  const tab = r.scope('shop', 'tab');
  for (const text of ['Furniture', 'Room Themes']) tab.line(text, { category: 'tab' });
}
