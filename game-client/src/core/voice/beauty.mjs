/**
 * 52 号 M3 / M4：星光美容院（hair_salon）分区、工具动作、顾客流程与打工对话语音目录。
 */
const BEAUTY_ORDER_PHRASES = [
  // 洗护 & 发饰名词短语（含 phraseForService 冠词形态）
  'a hair wash',
  'a hair mask',
  'a blow-dry',
  'a hair brush',
  'a pink bow',
  'a star hair pin',
  // 瞳色
  'violet eyes',
  'brown eyes',
  'blue eyes',
  'green eyes',
  // 39 款发型 + 含冠词常用短语
  'long hair',
  'twin tails',
  'bob hair',
  'two buns',
  'ponytail',
  'a ponytail',
  'curly hair',
  'princess waves',
  'cat-ear buns',
  'short hair',
  'curly short hair',
  'cap-style short hair',
  'side ponytail',
  'a side ponytail',
  'twin braids',
  'half-up hair',
  'short curls',
  'crew cut',
  'side part',
  'fluffy hair',
  'tight curls',
  'bowl cut',
  'spiky hair',
  'textured fringe',
  'middle part',
  'sport cut',
  'wavy medium hair',
  'mini braid',
  'asymmetric short hair',
  'bangs and long hair',
  'low twin tails',
  'high side ponytail',
  'a high side ponytail',
  'ribbon braids',
  'crown braid',
  'single bun',
  'flower buns',
  'loose waves',
  'bubble ponytail',
  'a bubble ponytail',
  'angled bob',
  'double bow braid',
  'galaxy long hair',
  // 14 款发色
  'yellow hair',
  'pink hair',
  'brown hair',
  'purple hair',
  'blue hair',
  'black hair',
  'silver hair',
  'strawberry red hair',
  'peach orange hair',
  'mint green hair',
  'sunset gradient hair',
  'ocean gradient hair',
  'berry gradient hair',
  'aurora gradient hair',
  // 8 唇色 + 7 腮红 + 8 眼影
  'natural lips',
  'red lips',
  'pink lips',
  'coral lips',
  'purple lips',
  'watermelon lipstick',
  'orange lipstick',
  'berry lipstick',
  'clean cheeks',
  'pink blush',
  'peach blush',
  'lavender blush',
  'coral blush',
  'creamy peach blush',
  'rose blush',
  'clean eyes',
  'blue eyeshadow',
  'purple eyeshadow',
  'pink eyeshadow',
  'green eyeshadow',
  'gold eyeshadow',
  'silver blue eyeshadow',
  'apricot eyeshadow',
];

export function registerBeauty(r, _raw) {
  const zones = r.scope('beauty', 'zones');
  for (const [key, text] of [
    ['salon-name', 'Starlight Beauty Salon'],
    ['reception', 'Reception'],
    ['wash', 'Hair Wash'],
    ['style', 'Styling'],
    ['color', 'Hair Color'],
    ['makeup', 'Makeup'],
    ['waiting', 'Waiting Area'],
    ['pet-mat', 'Pet Waiting Mat'],
  ]) {
    zones.say(key, text, { category: 'scene-title', tier: 1 });
  }

  const dialog = r.scope('beauty', 'dialog');
  for (const [key, text] of [
    ['welcome', 'Welcome to Starlight Beauty Salon!'],
    ['greet-customer', 'Good morning! How can I help you?'],
    ['take-seat', 'Please take a seat!'],
    ['hair-great', 'Your hair looks great!'],
    ['exact-wanted', "That's exactly what I wanted!"],
    ['finish-first', 'Please finish the service first.'],
    ['no-customers', 'No customers right now.'],
    ['listen-again', 'Listen to the request again.'],
    ['how-much', 'How much is it?'],
    ['role-wash', 'Welcome! You are our Hair Assistant!'],
    ['role-style', 'Welcome! You are our Hair Stylist!'],
    ['role-makeup', 'Welcome! You are our Makeup Artist!'],
    ['wash-l1-a', 'Please wash my hair.'],
    ['wash-l1-b', 'Can I have a hair wash, please?'],
    ['wash-mask', 'Please put on a hair mask.'],
    ['wash-dry', 'Please blow-dry my hair.'],
    ['wash-comb', 'Please comb my hair.'],
  ]) {
    dialog.say(key, text, { category: 'npc-line', tier: 1 });
  }

  // 52 号 T12：三岗位 L1/L2/L3 学习提示可复用句框与动词片段（不产生组合爆炸）
  const frag = (key, id, text) => dialog.piece(key, id, text, { category: 'fragment', tier: 2 }).clips[0];
  const verbsMid = new Map([
    ['wash my hair', frag('verb-wash-my-hair', 'fr-beauty-wash-my-hair', 'wash my hair')],
    ['condition it', frag('verb-condition-it', 'fr-beauty-condition-it', 'condition it')],
    ['blow-dry it', frag('verb-blow-dry-it', 'fr-beauty-blow-dry-it', 'blow-dry it')],
    ['comb it', frag('verb-comb-it', 'fr-beauty-comb-it', 'comb it')],
    ['dry it', frag('verb-dry-it', 'fr-beauty-dry-it', 'dry it')],
  ]);
  const verbsEnd = new Map([
    ['wash my hair.', frag('verb-wash-my-hair-dot', 'fr-beauty-wash-my-hair-dot', 'wash my hair.')],
    ['condition it.', frag('verb-condition-it-dot', 'fr-beauty-condition-it-dot', 'condition it.')],
    ['blow-dry it.', frag('verb-blow-dry-it-dot', 'fr-beauty-blow-dry-it-dot', 'blow-dry it.')],
    ['comb it.', frag('verb-comb-it-dot', 'fr-beauty-comb-it-dot', 'comb it.')],
    ['dry it.', frag('verb-dry-it-dot', 'fr-beauty-dry-it-dot', 'dry it.')],
  ]);
  frag('a-hair-wash', 'fr-beauty-a-hair-wash', 'a hair wash');
  frag('a-hair-mask', 'fr-beauty-a-hair-mask', 'a hair mask');
  frag('a-blow-dry', 'fr-beauty-a-blow-dry', 'a blow-dry');
  frag('a-hair-brush', 'fr-beauty-a-hair-brush', 'a hair brush');
  frag('a-star-hair-pin', 'fr-beauty-a-star-hair-pin', 'a star hair pin');

  r.shared.beauty = {
    frames: {
      please: 'please',
      and: 'fr-and',
      iWant: 'fr-wish-i-want',
      idLike: frag('frame-id-like', 'fr-beauty-id-like', "I'd like"),
      commaPlease: frag('frame-comma-please', 'fr-beauty-comma-please', ', please.'),
      firstThen: frag('frame-first-then', 'fr-beauty-first-then', 'first, then'),
      washFirstThenGive: frag('frame-wash-first-then-give', 'fr-beauty-wash-first-then-give', 'Please wash my hair first, then give me'),
      washFirstDotThenGive: frag('frame-wash-first-dot-then-give', 'fr-beauty-wash-first-dot-then-give', 'Please wash my hair first. Then give me'),
    },
    verbsMid,
    verbsEnd,
    phrases: BEAUTY_ORDER_PHRASES,
  };

  const actions = r.scope('beauty', 'actions');
  for (const [key, text] of [
    ['wash-1', 'Wash your hair.'],
    ['wash-2', "Let's wash your hair."],
    ['cond-1', 'Apply conditioner.'],
    ['cond-2', "Let's condition your hair."],
    ['dry-1', 'Blow-dry your hair.'],
    ['dry-2', "Let's dry your hair."],
    ['comb-1', 'Comb your hair.'],
    ['comb-2', "Let's brush your hair."],
    ['cut-1', 'Cut your hair.'],
    ['cut-2', "Let's give you a haircut."],
    ['braid-1', 'Braid your hair.'],
    ['braid-2', "Let's make braids."],
    ['curl-1', 'Curl your hair.'],
    ['curl-2', "Let's make some curls."],
    ['dye-1', 'Color your hair.'],
    ['dye-2', "Let's dye your hair."],
    ['clip-1', 'Put on a hair clip.'],
    ['clip-2', "Let's add a clip."],
    ['lips-1', 'Apply lipstick.'],
    ['lips-2', "Let's add some lip color."],
    ['blush-1', 'Apply blush.'],
    ['blush-2', "Let's add some blush."],
    ['shadow-1', 'Apply eyeshadow.'],
    ['shadow-2', "Let's add some eyeshadow."],
    ['eyes-1', 'Choose an eye color.'],
    ['eyes-2', "Let's try a new eye color."],
    ['remove-1', 'Remove the makeup.'],
    ['remove-2', "Let's clean your face."],
  ]) {
    actions.say(key, text, { category: 'shop', tier: 1 });
  }

  const services = r.scope('beauty', 'services');
  for (const [key, text] of [
    ['hair-mask', 'Hair Mask'],
    ['blow-dry', 'Blow Dry'],
    ['hair-brush', 'Hair Brush'],
    ['pink-bow-clip', 'Pink Bow Clip'],
    ['star-hair-pin', 'Star Hair Pin'],
  ]) {
    services.say(key, text, { category: 'shop', tier: 1 });
  }
  services.say('violet-eyes-name', 'Violet eyes', { category: 'shop', id: 'app-violet-eyes-name', tier: 2 });
  services.say('brown-eyes-name', 'Brown eyes', { category: 'shop', id: 'app-brown-eyes-name', tier: 2 });
}
