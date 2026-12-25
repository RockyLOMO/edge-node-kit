/**
 * 运行时写死、又会被朗读的英文（抄自 src/，单测 tests/unit/voiceCatalog.test.ts 会拿真正的运行时生成器逐条核对，抄漏或抄错会红）。
 * 纯 ESM、零 import。这里只放「表」；登记语音在各场景模块里。
 * 内容 JSON 里的东西（物品、家具、食谱、词表……）不在这里，场景模块直接读 raw。
 */

/** core/playActivities.ts 的 SORT_THINGS：整理玩具 / 找物房间里那 9 件东西的英文名（按原样朗读） */
export const SORT_THINGS = ['Teddy Bear', 'Toy Phone', 'Toy Kitchen', 'Bookshelf', 'Wall Shelf', 'Desk', 'Flower', 'Plant', 'Bouquet Rack'];
/** activities/petPlay.ts 的 TOYS */
export const PET_TOYS = ['Teddy Bear', 'Bow', 'Toy Phone', 'Flower', 'Toy Kitchen', 'Plant'];
/** activities/petPlay.ts 里走路线时读的方向 */
export const DIRECTIONS = ['Up', 'Down', 'Left', 'Right', 'Move'];
/** core/garden.ts 的 FLOWERS（英文名、复数、颜色） */
export const FLOWERS = [
  { id: 'rose', en: 'rose', plural: 'roses', colorEn: 'red' },
  { id: 'tulip', en: 'tulip', plural: 'tulips', colorEn: 'pink' },
  { id: 'sunflower', en: 'sunflower', plural: 'sunflowers', colorEn: 'yellow' },
  { id: 'lily', en: 'lily', plural: 'lilies', colorEn: 'white' },
  { id: 'daisy', en: 'daisy', plural: 'daisies', colorEn: 'white' },
  { id: 'lavender', en: 'lavender sprig', plural: 'lavender sprigs', colorEn: 'purple' },
  { id: 'carnation', en: 'carnation', plural: 'carnations', colorEn: 'pink' },
  { id: 'bluebell', en: 'bluebell', plural: 'bluebells', colorEn: 'blue' },
];
/** core/types.ts 的 SHAPE_KINDS：收银台图形题读的就是这些 id */
export const SHAPES = ['rectangle', 'square', 'triangle', 'circle'];
/** core/types.ts 的容器：厨房第一步读「Take a plate.」 */
export const VESSELS = ['plate', 'cup', 'glass'];
/** activities/roomEditor.ts 的 PET_LABELS：按钮上的英文 + 照顾时读的那句 */
export const PET_BUTTONS = { feed: 'Feed', pet: 'Pat', play: 'Play', brush: 'Brush', wash: 'Bath', sleep: 'Sleep' };
export const PET_ACTION_LINES = {
  feed: 'Feed the pet.', pet: 'Pat the pet.', play: "Let's play ball!", brush: 'Brush its fur.', wash: 'Give it a bath.', sleep: 'Time for bed.',
};
/** activities/roomEditor.ts 里小伙伴的心愿台词 */
export const PET_WISH_LINES = {
  feed: 'Feed me, please!', pet: 'Pat me, please!', play: 'Play ball with me!', brush: 'Brush my fur, please!', wash: 'Give me a bath!', sleep: 'Time for bed.',
};
/** ui/kit.ts openDialogue 的 linesEn；清单里没有的居民走「Hello, I am …」 */
export const NPC_LINES = {
  claire: 'Hello! I am Mayor Claire. Welcome to your new home!',
  leo: 'Welcome to Star Supermarket! Push a cart and pick fresh food.',
  ethan: 'Welcome to Magic Bakery! What sweet treat would you like?',
  anna: 'Welcome to Shine Hair Salon! Ready for bubbles and a new hairstyle?',
  lily: 'Welcome to Starry Fashion House! Try any dress at the Magic Mirror.',
  mimi: 'Hello! I am Mimi, your town guide. Tap me if you need help.',
  princess: 'Hello! I love dresses and crowns. Shall we dress up?',
  bear: 'Hello! I love cake. Let’s bake something together!',
  kitty: 'Hello! I love pink bows. Would you help me choose a hairstyle?',
  fox: 'Hello! I love orange flowers and peach juice.',
  sheep: 'Hello! I love soft things. Let’s turn on a lamp when it rains.',
};
/** scenes/town.ts 的 RESIDENTS（名字 + 台词），以及米米兔拼好图之后的台词 */
export const TOWN_RESIDENTS = [
  ['mimi', 'Mimi', 'My magic picture fell apart. Can you help me put it back together?'],
  ['bear', 'Honey Bear', 'Can you help me make and share treats at the bakery?'],
  ['kitty', 'Kitty', 'My toys are all mixed up. Can you help me tidy up?'],
  ['fox', 'Garden Fox', 'Can you help me make a flower pattern in the garden?'],
  ['sheep', 'Cloud Sheep', 'Your pet wants to play! Can you bring a ball?'],
];
export const TOWN_MIMI_DONE = 'Thank you for fixing my picture! Shall we play again?';
/** ui/shell.ts 的 TITLE_EN：[场景 id, 标题] */
export const SCENE_TITLES = [
  ['town', 'Dream Town'], ['home', 'My Secret House'], ['bakery', 'Magic Bakery'],
  ['garden', 'Magic Garden'], ['shop', 'Home & Living'], ['album', 'My Album'], ['english', 'English Room'],
  ['supermarket', 'Star Supermarket'], ['hair_salon', 'Shine Hair Salon'], ['boutique', 'Starry Fashion House'],
];
/** scenes/english.ts 的 TOPIC_EN：[主题 id, 标题] */
export const TOPIC_TITLES = [
  ['food', 'Dessert Orders'], ['body', 'Face and Ears'], ['animals', 'Animal Friends'], ['colors', 'Colors'], ['clothes', 'Clothes'],
  ['furniture', 'Furniture'], ['garden', 'Garden Plants'], ['manners', 'Good Manners'],
  ['fruit', 'Fruit Basket'], ['kitchen', 'Kitchen Tools'], ['petActions', 'Pet Actions'], ['position', 'Where Is the Ball?'],
  ['weather', 'Town Weather'], ['quantity', 'Count the Stars'],
];
/** ui/bilingual.ts 的 ITEM_CATEGORY_EN */
export const ITEM_CATEGORIES = ['Hair', 'Dresses', 'Shoes', 'Accessories', 'Makeup', 'Pet Accessories'];
/** activities/roomEditor.ts 的家具目录分类和筛选 */
export const FURNITURE_GROUPS = ['All Types', 'Living', 'Bedroom', 'Pets', 'Toys', 'Bakery', 'Decor'];
export const ROOM_FILTERS = ['My Furniture', 'All', 'Shop'];
/**
 * activities/roomEditor.ts 里写死的 TIME_INFO / WEATHER_INFO / CHAR_INFO：切换时段、天气、人物动作时读的那一句。
 * 源码改了文案要同步改这里并补音频（tests/unit/voiceCatalog.test.ts 会读源码逐条核对）。
 */
export const ROOM_TIMES = { morning: 'Good morning! The sun is rising.', day: 'It is daytime! Sunny and bright.', evening: 'Good evening! Sunset time.', night: 'Good night! Time to rest.' };
export const ROOM_WEATHER = { sunny: 'It is sunny today!', rainy: 'It is rainy! Listen to the rain.', snowy: 'It is snowy! Look at the snow.' };
export const ROOM_CHARACTER_LINES = {
  stand: 'I am ready to play!', sleep: 'Time for bed. Good night!', sing: "La la la! Let's sing a song!", dance: "Let's dance together!", wave: 'Hello! Nice to see you!', jump: 'Jump, jump, hooray!',
};
/**
 * core/englishTopics.ts 的全部卡片：[主题, 单词 id, 句型 id（没有就是卡片自带的 line）, line]
 * 短句模式念的是「句型渲染出来的整句」，没有句型的卡片念 line。
 */
export const ENGLISH_CARDS = [
  ['food', 'cake', null, 'Can I have some cake, please?'],
  ['food', 'cookie', null, 'Can I have a cookie, please?'],
  ['food', 'milk', null, 'I would like some milk, please.'],
  ['food', 'juice', null, 'I would like some juice, please.'],
  ['body', 'eye', null, 'Point to one eye.'],
  ['body', 'nose', null, 'Touch your nose.'],
  ['body', 'mouth', null, 'Point to your mouth.'],
  ['body', 'ear', null, 'Touch one ear.'],
  ['body', 'hand', 'room_hand', 'Wave your hand.'],
  ['body', 'foot', 'room_foot', 'Lift one foot.'],
  ['body', 'arm', 'room_arm', 'Bend your arm.'],
  ['body', 'leg', null, 'Stretch one leg.'],
  ['animals', 'cat', null, 'Can you find the cat?'],
  ['animals', 'dog', null, 'Can you find the dog?'],
  ['animals', 'rabbit', null, 'Look at the rabbit!'],
  ['animals', 'fox', 'room_fox', 'A fox is hiding in the garden.'],
  ['animals', 'sheep', 'room_sheep', 'This is a sheep.'],
  ['animals', 'duck', null, 'A duck is swimming.'],
  ['animals', 'owl', null, 'Look up! An owl is in the tree.'],
  ['colors', 'red', null, 'The apple is red.'],
  ['colors', 'blue', null, 'The sky is blue.'],
  ['colors', 'yellow', null, 'The star is yellow.'],
  ['colors', 'pink', null, 'My dress is pink.'],
  ['colors', 'gold', null, 'The crown is gold.'],
  ['colors', 'silver', null, 'The mirror is silver.'],
  ['colors', 'turquoise', null, 'The cup is turquoise.'],
  ['colors', 'gray', null, 'The clouds are gray.'],
  ['clothes', 'dress', null, 'I want a pink dress.'],
  ['clothes', 'shoes', null, 'Put on your shoes.'],
  ['clothes', 'crown', null, 'The crown is gold.'],
  ['clothes', 'bag', null, 'This is my bag.'],
  ['clothes', 'scarf', 'room_scarf', 'Wrap the scarf around your neck.'],
  ['clothes', 'headband', 'room_headband', 'Put on the headband.'],
  ['clothes', 'hair clip', 'room_hair_clip', 'The hair clip holds your hair in place.'],
  ['clothes', 'sandals', null, 'Wear your sandals at the beach.'],
  ['furniture', 'bed', null, 'The cat is on the bed.'],
  ['furniture', 'table', null, 'The cup is on the table.'],
  ['furniture', 'sofa', null, 'Sit on the sofa.'],
  ['furniture', 'lamp', null, 'Turn on the lamp.'],
  ['furniture', 'bookshelf', 'room_bookshelf', 'The books are on the bookshelf.'],
  ['furniture', 'mirror', 'room_mirror', 'Look in the mirror.'],
  ['furniture', 'wardrobe', 'room_wardrobe', 'Put the dress in the wardrobe.'],
  ['furniture', 'chair', null, 'Sit on the chair.'],
  ['garden', 'rose', null, 'The rose is red.'],
  ['garden', 'tulip', null, 'The tulip is pink.'],
  ['garden', 'sunflower', null, 'The sunflower is yellow.'],
  ['garden', 'lily', null, 'The lily is white.'],
  ['garden', 'leaf', 'room_leaf', 'This green part is a leaf.'],
  ['garden', 'stem', 'room_stem', 'The stem holds the flower up.'],
  ['garden', 'soil', null, 'The seed is in the soil.'],
  ['garden', 'petals', null, 'The petals surround the center.'],
  ['manners', 'hello', null, 'Hello, friend!'],
  ['manners', 'thank you', null, 'Here is a gift for you.'],
  ['manners', "you're welcome", null, 'Thank you for the cake!'],
  ['manners', 'goodbye', null, 'See you tomorrow!'],
  ['manners', 'please', null, 'What can you say to ask politely?'],
  ['manners', 'excuse me', null, 'What do you say when you need to get past someone?'],
  ['manners', 'sorry', null, 'You stepped on my foot.'],
  ['manners', 'good night', null, 'Sleep well. See you in the morning.'],
  ['fruit', 'strawberry', null, 'Here is a strawberry.'],
  ['fruit', 'blueberry', null, 'I found some blueberries.'],
  ['fruit', 'peach', null, 'Pick a peach for the picnic.'],
  ['fruit', 'cherry', null, 'Put some cherries on the cake.'],
  ['kitchen', 'bowl', null, 'Mix the eggs in the bowl.'],
  ['kitchen', 'spoon', null, 'Stir with a spoon.'],
  ['kitchen', 'cup', null, 'Pour some milk into the cup.'],
  ['kitchen', 'plate', null, 'Put the cake on a plate.'],
  ['kitchen', 'oven', 'room_oven', 'Bake the cookies in the oven.'],
  ['kitchen', 'whisk', 'room_whisk', 'Beat the eggs with a whisk.'],
  ['kitchen', 'spatula', 'room_spatula', 'Scrape the bowl with a spatula.'],
  ['kitchen', 'tray', null, 'Carry the cups on a tray.'],
  ['petActions', 'eat', null, 'The rabbit is eating.'],
  ['petActions', 'sleep', null, 'The rabbit is sleeping.'],
  ['petActions', 'wash', null, 'Let’s wash the rabbit.'],
  ['petActions', 'play', null, 'The rabbit is playing with a ball.'],
  ['position', 'left', null, 'The ball is to the left of the basket.'],
  ['position', 'right', null, 'The ball is to the right of the basket.'],
  ['position', 'in', null, 'The ball is in the basket.'],
  ['position', 'under', null, 'The ball is under the basket.'],
  ['weather', 'sunny', null, 'It is sunny today.'],
  ['weather', 'cloudy', null, 'It is cloudy this morning.'],
  ['weather', 'rainy', null, 'It is rainy. Take your umbrella.'],
  ['weather', 'snowy', null, 'It is snowy. Look at the snowflakes!'],
  ['quantity', 'one', null, 'I see one star.'],
  ['quantity', 'two', null, 'I see two stars.'],
  ['quantity', 'three', null, 'I see three stars.'],
  ['quantity', 'four', null, 'I see four stars.'],
];
/** 奖励弹窗的标题：「You earned N coins.」拼成的整句由片段拼（planner.mjs） */
export const REWARD_PREFIXES = ['Task complete!', 'New milestone!', 'New sticker!'];

/**
 * 43 号 A3 / A4：小镇上会被「听名字」读出来的英文（scenes/town.ts 的 onSpeakZone、景物面板的 onListenNoun）。
 * 这里只抄文本，不抄坐标；tests/unit/voiceCatalog.test.ts 会拿真正的 TOWN_ZONES / TOWN_BUILDINGS / townProps() / HOME_UNITS 逐条对拍。
 */
/** 四个新分区：[分区 id（去掉 tw-zone- 前缀）, 英文名] */
export const TOWN_ZONES_43 = [
  ['east-home-n', 'North East Homes'],
  ['east-home-mid', 'East Homes'],
  ['south-home', 'South Homes'],
  ['east-future', 'East Reserve'],
];
/** 还没开放的 5 栋楼：[建筑 id, 英文名] */
export const TOWN_LOTS_43 = [
  ['theatre-preview', 'Starry Theatre'],
  ['petpark', 'Pet Park'],
  ['library', 'Library & Post'],
  ['jewel', 'Crown Jewel Shop'],
  ['party', 'Party Hall'],
  ['adventure', 'Fairytale Trail'],
];
/** 10 栋住宅：[建筑 id, 英文名] */
export const TOWN_RESIDENCES_43 = [
  ['res_claire', "Claire's House"],
  ['res_princess', "Princess's House"],
  ['res_duplex_n', 'North Duplex Homes'],
  ['res_leo', "Leo's House"],
  ['res_ethan', "Ethan's House"],
  ['res_lin', "Lin's House"],
  ['res_apartment', 'Starlight Apartments'],
  ['res_lily', "Lily's House"],
  ['res_brown', "Brown's House"],
  ['res_duplex_s', 'South Duplex Homes'],
];
/** 门牌上的称呼：独栋 / 双户每户一块门牌（<住户>’s Home），公寓六户共用一个入口 */
export const HOME_RESIDENTS_43 = ['Anna', 'Brown', 'Chloe', 'Claire', 'Ethan', 'Leo', 'Lily', 'Lin', 'Nora', 'Princess', 'Timmy'];
export const APARTMENT_ENTRANCE = 'Apartment Entrance';
/** 可互动景物的名字（花坛、长椅、花箱、垃圾桶、指示牌、营业牌、喷泉、池塘、信箱、公交站） */
export const TOWN_PROPS_43 = [
  'Flowerbed', 'Bench', 'Flower Box', 'Trash Bin', 'Signpost', 'Opening Hours', 'Star Fountain', 'Lotus Pond', 'Mailbox', 'Mailboxes', 'Bus Stop',
];
/**
 * 43 号 H13 / H22：找物房间里那 9 件东西的 [英文名, 颜色, 是不是玩具]（core/playActivities.ts 的 SORT_THINGS）。
 * 云朵椅和红裙子的名字取自内容（家具 cloud_chair、衣物 dress_red），不在这里。
 */
export const FIND_THINGS = [
  ['Teddy Bear', 'brown', true],
  ['Toy Phone', 'purple', true],
  ['Toy Kitchen', 'turquoise', true],
  ['Bookshelf', 'brown', false],
  ['Wall Shelf', 'brown', false],
  ['Desk', 'pink', false],
  ['Flower', 'pink', false],
  ['Plant', 'green', false],
  ['Bouquet Rack', 'orange', false],
];
/** 找物方位题的 5 种关系：[关系 id, 英文]（core/playActivities.ts 的 FIND_RELATION_EN） */
export const FIND_RELATIONS = [
  ['left', 'to the left of'],
  ['right', 'to the right of'],
  ['next', 'next to'],
  ['behind', 'behind'],
  ['front', 'in front of'],
];
