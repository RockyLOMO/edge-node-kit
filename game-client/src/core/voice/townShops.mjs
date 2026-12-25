/**
 * 小镇生活化重构新增语音（星光手机、窗帘与4区域大宅、统一收银台、四大生活店铺、家庭厨房）。
 * 全部显式指定语义化 id，不与基线 6725 段历史片段碰撞；已在 common/items/recipes 中登记的词条由规划器直接复用。
 */
import { registerUnifiedMarketSpeech } from '../scene/voice/speechGroups.mjs';

export function registerTownShops(r) {
  const phone = r.scope('town', 'star-phone');
  phone.say('sp-title', 'Star Phone', { category: 'town-shops', id: 'sp-title' });
  phone.say('sp-pocket-money', 'Here is your pocket money!', { category: 'town-shops', id: 'sp-pocket-money' });

  const homeExt = r.scope('home', 'extended');
  const homeLines = [
    ['ext-curtain-open', 'Open the curtains.'],
    ['ext-curtain-close', 'Close the curtains.'],
    ['ext-go-outside', "Let's go outside!"],
    ['ext-catch-light', 'Catch the light!'],
    ['ext-peekaboo', 'Peek-a-boo!'],
    ['ext-home-kitchen', 'Home Kitchen'],
    ['ext-tada', 'Ta-da!'],
    ['ext-level-up', 'Level Up!'],
    ['ext-yummy', 'Yummy!'],
    ['ext-thank-you-yummy', 'Thank you! Yummy!'],
    ['ext-zone-entryway', 'Door'],
    ['ext-zone-kitchen', 'Kitchen'],
    ['ext-zone-bathroom', 'Bathroom'],
    ['ext-zone-garden', 'Garden'],
    ['ext-obj-washbasin', 'Washbasin'],
    ['ext-obj-toilet', 'Toilet'],
    ['ext-obj-towel', 'Towel'],
    ['ext-act-wipe-face', 'Wipe my face with a towel!'],
    ['ext-obj-fridge', 'Fridge'],
    ['ext-obj-stove', 'Stove'],
    ['ext-obj-dining-table', 'Dining Table'],
    ['ext-obj-window', 'Window'],
    ['ext-act-wash-hands', 'Wash your hands!'],
    ['ext-act-pee', 'Pee!'],
    ['ext-act-pupu', 'Pupu!'],
    ['ext-act-flush', 'Flush the toilet!'],
    ['ext-act-take-bath', 'Take a bath!'],
    ['ext-act-sit-down', 'Sit down!'],
    ['ext-act-lie-down', 'Lie down!'],
  ];
  for (const [id, text] of homeLines) homeExt.say(id, text, { category: 'town-shops', id });

  const checkout = r.scope('shop', 'checkout');
  const checkoutLines = [
    ['chk-how-much', 'How much is it?'],
    ['chk-change-q', 'How much change should I give?'],
    ['chk-customer-mode', 'Customer mode'],
    ['chk-work-mode', 'Work mode'],
    ['chk-piggy-bank', 'Piggy Bank'],
    ['chk-make-change', 'Make change!'],
  ];
  for (const [id, text] of checkoutLines) checkout.say(id, text, { category: 'town-shops', id });

  const stores = r.scope('shop', 'living-stores');
  const storeLines = [
    ['st-sm-welcome', 'Welcome to Star Supermarket!'],
    ['st-sm-produce', 'Veggies & Fruit'],
    ['st-sm-meat', 'Meat & Eggs'],
    ['st-sm-seafood', 'Seafood'],
    ['st-sm-dairy', 'Drinks & Dairy'],
    ['st-sm-decor', 'Home & Themes'],
    ['st-sm-tomato', 'Tomato'],
    ['st-sm-sausage', 'Sausage'],
    ['st-sm-chicken', 'Chicken'],
    ['st-sm-shrimp', 'Shrimp'],
    ['st-sm-dried-fish', 'Dried Fish'],
    ['st-sm-cheese', 'Cheese'],
    ['st-sm-oj', 'Orange Juice'],
    ['st-sm-pick-first', 'Pick some fresh food first!'],
    ['st-hair-welcome', 'Welcome to Shine Hair Salon!'],
    ['st-hair-wash-zone', 'Wash Zone'],
    ['st-hair-style-zone', 'Styling Zone'],
    ['st-hair-dye-zone', 'Dye & Clips'],
    ['st-hair-bubble', 'Bubble Wash'],
    ['st-hair-mask', 'Starry Hair Mask'],
    ['st-hair-dry', 'Blow Dry & Brush'],
    ['st-hair-braids', 'Braids'],
    ['st-hair-waves', 'Princess Waves'],
    ['st-hair-pink-dye', 'Pink Dye'],
    ['st-hair-rainbow-dye', 'Rainbow Dye'],
    ['st-hair-bow-clip', 'Bow Clip'],
    ['st-hair-star-pin', 'Star Pin'],
    ['st-hair-pick-first', 'Pick a hair service first!'],
    // 历史录音只在素材账本登记，不作为当前店铺、角色或路由的提示。
    ['dress-up-salon', 'Dress-Up Salon'],
    ['fashion-boutique', 'Fashion Boutique'],
    ['town-boutique', 'Town Boutique'],
    ['welcome-to-fashion-boutique-try-any-dress-at-the-magic-mirror', 'Welcome to Fashion Boutique! Try any dress at the Magic Mirror.'],
    ['st-btq-welcome', 'Welcome to Fashion Boutique!'],
    ['st-btq-mirror', 'Magic Mirror'],
    ['st-btq-shoes-bags', 'Shoes & Bags'],
    ['st-btq-pick-first', 'Pick an outfit first!'],
    ['st-bk-pink-donut', 'Pink Donut'],
    ['st-bk-choco-donut', 'Choco Donut'],
    ['st-bk-berry-cupcake', 'Berry Cupcake'],
    ['st-bk-rainbow-cake', 'Rainbow Cake'],
    ['st-bk-berry-smoothie', 'Berry Smoothie'],
    ['st-bk-donut-box', 'Donut Box'],
    ['st-bk-have-seat', 'Have a seat!'],
    ['st-bk-fresh-donuts', 'Fresh donuts!'],
    ['st-bk-pick-first', 'Pick a sweet treat first!'],
    ['st-bk-shop-tab', 'Bakery Shop'],
  ];
  for (const [id, text] of storeLines) stores.say(id, text, { category: 'town-shops', id });

  const kitchen = r.scope('home', 'kitchen-dishes');
  const dishLines = [
    ['kd-tomato-egg', 'Tomato & Egg'],
    ['kd-carrot-soup', 'Carrot Soup'],
    ['kd-pet-fish', 'Pet Fish Treat'],
    ['kd-sausage-pancake', 'Sausage Pancake'],
    ['kd-cheesy-chicken', 'Cheesy Chicken'],
    ['kd-seafood-noodles', 'Seafood Noodles'],
    ['kd-step-cut-tomato', 'Cut the tomato!'],
    ['kd-step-beat-egg', 'Beat the egg!'],
    ['kd-step-cook-up', 'Cook it up!'],
    ['kd-step-wash-fruit', 'Wash the fruit!'],
    ['kd-step-cut-pieces', 'Cut into pieces!'],
    ['kd-step-mix-up', 'Mix it up!'],
  ];
  for (const [id, text] of dishLines) kitchen.say(id, text, { category: 'town-shops', id });

  // ── 星光超市 V3 实景互动、14 SKU 1–5 合法数量请求句与价格句（Doc 36 §16.2） ──
  registerUnifiedMarketSpeech(r);
}
