/**
 * 43 号 H24 补缺：M0 核对时发现的「旧按文本点播」缺项。
 *
 * 语音目录只保证「登记过的句子」有音频；这几处是界面里真的会读、但一直没登记的英文（设备自带语音兜底）：
 * - 收银台 / 存钱罐 / 超市流程里写死的几句（activities/checkoutCounter.ts、scenes/supermarket.ts 等）；
 * - 向导提示（ui/kit.ts 的 enTip / enFreeTip）和星光手机失败提示以外的「我的衣柜」标题；
 * - 小镇居民手册 8 张卡片的正文（activities/townGuideBook.ts 的「听英文」）；
 * - 陪小伙伴玩里「把玩具递给我」那句（activities/petPlay.ts）；
 * - 超市门禁被拦时的提示（core/scene/mapRegistry.ts 的 messageEn）；
 * - 超市分区的名字（现行四个分区，另留着三个旧分区的片段）、点商品时读的名字（scenes/supermarket.ts 的 onSpeakZone / speakNoun）；
 * - 2026-12-10 跑完整套端到端时抓到的设备语音兜底，以及顺着同样的调用点补查出来的同类：
 *   小屋分区导航读的名字（客厅是 Living Room，不是家具分类里的 Living）和居民手册的书名（activities/roomEditor.ts 的
 *   onSpeakZone / speakNoun）；超市里点一下设施读的设施名（scenes/supermarket.ts 的 speakNoun(st.en)）；
 *   银行里点设施再点「听一听」读的名字（scenes/bank.ts 的 onListenNoun）。
 * 另外 14 种新商品的打工请求句（1–3 份）在 speechGroups.mjs 里按同一批规则补登记。
 *
 * 只追加，不改任何已入库片段的 id 和文本。tests/unit/voiceCatalog.test.ts 会从源码里把这些文本再扫一遍对拍。
 * 只导出 registerLegacyGaps(registry)。
 */
import { PET_TOYS } from './tables.mjs';
import { clipId } from './text.mjs';

/** 收银台、存钱罐：[语义键, 英文] */
const CHECKOUT_LINES = [
  ['chk-here-is-the-money', 'Here is the money.'],
  ['chk-change-thanks-goodbye', 'Here is your change! Thank you! See you next time!'],
  ['chk-thanks-goodbye', 'Thank you! See you next time!'],
  ['chk-great-job-pay', 'Great job! Here is your pay!'],
  ['chk-my-piggy-bank', 'My Piggy Bank'],
  ['chk-my-wardrobe', 'My Wardrobe'],
];
/** 超市流程里写死的几句 */
const MARKET_LINES = [
  ['st-sm-bag-in-cart', 'I put my bag in the cart.'],
  ['st-sm-restock-job', 'Please restock the shelves from the stock room!'],
  ['st-sm-checkout-welcome', 'Welcome to checkout! Ready to scan!'],
  ['st-sm-see-you', 'See you next time!'],
  ['st-sm-yummy-delicious', 'Yummy! That is delicious!'],
  ['st-sm-refreshing-water', 'Refreshing water!'],
  ['st-sm-wash-my-hands', 'Wash my hands!'],
];
/** 向导提示 */
const GUIDE_TIPS = [
  ['guide-new-home', 'Your new home is ready! Where shall we go?'],
  ['guide-visit-shops', "Let's visit the town shops!"],
  ['guide-continue-story', "Let's continue your story!"],
];
/** 小镇居民手册 8 张卡片的正文（activities/townGuideBook.ts 的 speakCard） */
const TOWN_GUIDE_CARDS = [
  'Walk through your front door to explore Starry Town. Visit the Supermarket, Starlight Bank, Bakery, and Magic Garden on foot!',
  'Tap the Bag Rack by the front door to wear your Backpack. A backpack keeps both hands free for pushing a shopping cart!',
  'Open your Star Phone from the top bar to read Messages from Mayor Claire, check your Stickers, Photos, and Recipe Shopping Lists.',
  'Borrow a shopping cart at the entrance before passing the one-way gate. If you carry a handbag, tap Put Bag in Cart and Take Cart!',
  'If you do not buy anything, tap the No-Purchase Exit sign to see Boss Leo. After paying, take your bags out through the exit door!',
  'Talk to Boss Leo to put on a staff uniform and try Shopping Assistant, Stock Clerk, or Cashier jobs to earn Star Coins!',
  'Your pocket wallet holds bills, coins, and receipts for shopping. Keep extra coins and savings receipts safely in your Piggy Bank at home.',
  'Use the Ticket Machine, sit on a bench, and listen for your number. Tellers help you exchange coins and save money for 1% daily interest!',
];
/** 超市门禁被拦时的提示（core/scene/mapRegistry.ts 的 messageEn） */
const GATE_MESSAGES = [
  ['gate-closed', 'This gate is closed right now.'],
  ['gate-pet-waits', 'Your pet will wait right outside the door.'],
  ['gate-one-way', 'One-way gate! Please go to the checkout to leave.'],
  ['gate-need-cart', 'Please take a shopping cart first!'],
  ['gate-use-entrance', 'Please use the main entrance to shop again.'],
  ['gate-empty-cart-pass', 'Ask Leo at the checkout for an empty-cart pass!'],
  ['gate-staff-only', 'This area is for staff only. Talk to Leo to work here!'],
  // 66 号员工禁推车 / 补货车岗位限制 / 男女分卫性别提示（与 marketCartRules.ts、gatePolicy/market.ts 的 messageEn 逐字一致，由 voiceCatalog.test.ts 对拍）
  ['employee-no-cart', "Staff on shift don't push shopping carts! Finish your shift first."],
  ['trolley-stock-clerk-only', 'Only a Stock Clerk uses the restock trolley. Pick Stock Clerk at Leo first!'],
  ['restroom-men-only', "This is the Men's Room. Girls please use the Women's Room on the right!"],
  ['restroom-women-only', "This is the Women's Room. Boys please use the Men's Room on the left!"],
];
/** 超市分区的片段。现行四个分区按 marketCatalog.ts（`Market` 是双排卖场 2026-12-21 改用的名字），旧分区的片段继续保留。 */
const MARKET_ZONES = ['Entrance & Carts', 'Market', 'Produce & Dry', 'Fresh & Cold', 'Stock Room', 'Checkout & Exit', 'Dining & Restroom'];
/** 点商品时读的名字：14 种新商品里还没有语音的 13 个（Pear 已有词表单词） */
const MARKET_GOODS = ['Carrot', 'Fish', 'Grapes', 'Cucumber', 'Potato', 'Broccoli', 'Pork', 'Beef', 'Salmon', 'Crab', 'Bottled Water', 'Rice', 'Noodles'];
/** 小屋里读出来的两个名字：分区导航读客厅（activities/roomEditor.ts 的 homeZoneDefs）、点玄关的居民手册（speakNoun） */
const HOME_NAMES = ['Living Room', 'Town Guide Book'];
/** 银行设施面板的标题：点「听一听」时读（core/scene/bankSceneDef.ts 的 BANK_ANCHORS；出口那句超市里也读） */
const BANK_NAMES = ['Security Guard', 'Waiting Bench', 'Call Screen', 'Counter 1', 'Counter 2', 'Exit to Town'];
/** 超市里点一下就读的设施名里还没有语音的（core/scene/marketCatalog.ts 的 MARKET_STATIONS；其余的能从词表拼出来） */
const MARKET_STATIONS = [
  'Bag Lockers', 'Shopping Carts', 'One-Way Entry', 'Fresh Produce', 'Bakery & Grain', 'Dairy & Drinks', 'No-Purchase Exit',
  'Pickup & Packing', 'Cart Return', 'Stock Room Racks', 'Restock Trolley', 'Water Dispenser', 'Cart Parking',
  'Restroom Toilet', 'Restroom Sink', 'Hand Dryer',
];

export function registerLegacyGaps(r) {
  const checkout = r.scope('shop', 'checkout');
  for (const [key, text] of CHECKOUT_LINES) checkout.say(key, text, { category: 'town-shops' });
  const stores = r.scope('shop', 'living-stores');
  for (const [key, text] of MARKET_LINES) stores.say(key, text, { category: 'town-shops' });

  const ui = r.scope('common', 'ui');
  for (const [key, text] of GUIDE_TIPS) ui.say(key, text, { category: 'ui' });

  const guide = r.scope('town', 'guide');
  // 正文很长，按文本生成的片段 id 会超过 100 个字符（文件名上限），所以显式给短 id
  TOWN_GUIDE_CARDS.forEach((text, index) => guide.say(`card-${index + 1}`, text, { category: 'town', id: `town-guide-card-${index + 1}` }));

  // 「把玩具递给我」：activities/petPlay.ts 的 Pass the {toy}!
  const play = r.scope('home', 'pet-play');
  for (const toy of PET_TOYS) play.say(`pass-${clipId(toy)}`, `Pass the ${toy.toLowerCase()}!`, { category: 'pet-play' });

  const gates = r.scope('shop', 'gates');
  for (const [key, text] of GATE_MESSAGES) gates.say(key, text, { category: 'town-shops' });
  gates.sequence('return-trolley', 'Restock Trolley. Put it away.', ['restock-trolley', 'put-it-away']);

  const zones = r.scope('shop', 'zones');
  for (const text of MARKET_ZONES) zones.say(clipId(text), text, { category: 'town-shops' });
  const goods = r.scope('shop', 'goods');
  for (const text of MARKET_GOODS) goods.say(clipId(text), text, { category: 'town-shops' });

  const homeNames = r.scope('home', 'names');
  for (const text of HOME_NAMES) homeNames.say(clipId(text), text, { category: 'town-shops' });
  const bankNames = r.scope('bank', 'names');
  for (const text of BANK_NAMES) bankNames.say(clipId(text), text, { category: 'bank' });
  const stations = r.scope('shop', 'stations');
  for (const text of MARKET_STATIONS) stations.say(clipId(text), text, { category: 'town-shops' });
}
