/** A question and the corresponding answer must rotate together, never independently. */
function exchange(id, cue, action, a, b, negative) {
  const asks = cue === 'directions' || cue === 'route';
  const line = (speaker, variant, [en, zh]) => ({ id: `town74-${id}-${speaker}-${variant}`, speaker, en, zh });
  const pair = ([first, reply], index) => {
    const key = index ? 'b' : 'a';
    return {
      first: line(asks ? 'player' : 'npc', key, first),
      reply: line(asks ? 'npc' : 'player', key, reply),
      ...(negative ? { negative: line('npc', `${key}-no`, negative[index]) } : {}),
    };
  };
  return { id, cue, action, variants: [pair(a, 0), pair(b, 1)] };
}

export const STREET_DIALOGUE = {
  morning: exchange('e01', 'morning', 'wave',
    [['Good morning!', '早上好！'], ['Morning!', '早呀！']],
    [['Morning!', '早呀！'], ['Good morning!', '早上好！']]),
  afternoon: exchange('e02', 'afternoon', 'nod',
    [['Hi there!', '嗨，你好！'], ['Hi!', '嗨！']],
    [['Hello!', '你好！'], ['Hello!', '你好！']]),
  pet: exchange('e03', 'pet', 'look',
    [['What a cute pet!', '好可爱的宠物！'], ['Thank you!', '谢谢！']],
    [['Your pet is lovely!', '你的宠物真可爱！'], ['Thanks!', '谢啦！']]),
  bakery: exchange('e04', 'bakery', 'smell',
    [['Fresh bread!', '新鲜面包！'], ['It smells good!', '真香！']],
    [['The bread is ready!', '面包做好了！'], ['It smells lovely!', '闻起来好香！']]),
  flowers: exchange('e05', 'flowers', 'look',
    [['Look at the flowers!', '看这些花！'], ['So pretty!', '真漂亮！']],
    [['The flowers are pretty!', '花真漂亮！'], ['I like them!', '我喜欢这些花！']]),
  duck: exchange('e06', 'duck', 'point',
    [['Look at that duck!', '看那只鸭子！'], ['There it is!', '它在那里！']],
    [['Can you see the duck?', '你看见鸭子了吗？'], ['I see it!', '我看见了！']]),
  rain: exchange('e07', 'rain', 'look',
    [["It's raining!", '下雨了！'], ["Let's stay dry!", '咱们别淋湿啦！']],
    [['Look at the rain!', '看，下雨了！'], ["Let's wait here!", '咱们在这儿等等吧！']]),
  directions: exchange('e08', 'directions', 'point',
    [["Where's the park?", '公园在哪儿？'], ['This way!', '这边走！']],
    [['How do I get to the park?', '去公园怎么走？'], ['Go this way!', '往这边走！']]),
  bus: exchange('e09', 'bus', 'look',
    [['Here comes the bus!', '公交来啦！'], ["Let's get ready!", '准备好吧！']],
    [['The bus is here!', '公交到啦！'], ['I see it!', '我看见了！']]),
  route: exchange('e10', 'route', 'point',
    [['Does this bus go to the park?', '这辆车到公园吗？'], ['Yes, it does!', '是的，到公园！']],
    [['Can I take this bus to the park?', '我能坐这辆车去公园吗？'], ['Yes, you can!', '可以呀！']],
    [["No, it doesn't.", '不到公园。'], ["No, you can't.", '不能坐这辆去。']]),
  evening: exchange('e11', 'evening', 'wave',
    [['Good evening!', '晚上好！'], ['Good evening!', '晚上好！']],
    [['Lovely evening!', '今晚真美！'], ['Hi!', '嗨！']]),
  farewell: exchange('e12', 'farewell', 'wave',
    [['See you later!', '回头见！'], ['See you!', '再见！']],
    [['Bye for now!', '先再见啦！'], ['Bye!', '拜拜！']]),
};

export const STREET_OBJECTS = {
  puddle: [['Splash! I stepped in a puddle.', '哗啦！我踩进水洼了。'], ['Splash! The water went up!', '哗啦！水花溅起来啦！']],
  kite: [['My kite is flying high!', '我的风筝飞得好高！'], ['Look at the long tail!', '看这条长尾巴！']],
  fountain: [['Look at the star!', '看那颗星星！'], ['The water sparkles!', '水在闪闪发亮！']],
  pond: [['Look at the fish!', '快看小鱼！'], ['The fish swam away!', '小鱼游走了！']],
  flowers: [['I can see a butterfly!', '我看见一只蝴蝶！'], ['A butterfly is flying!', '蝴蝶飞起来了！']],
  apple: [['The apple is red.', '苹果是红色的。'], ['Look at the red apple!', '看那颗红苹果！']],
  ribbon: [['I like this bow.', '我喜欢这个蝴蝶结。'], ['Look at this bow!', '快看这个蝴蝶结！']],
  mailbox: [['I can open the mailbox.', '我会打开信箱。'], ["Let's check the mailbox!", '咱们看看信箱吧！']],
};

export function registerStreetDialogue(r) {
  for (const { id, variants } of Object.values(STREET_DIALOGUE)) {
    const scope = r.scope('town74', id);
    for (const pair of variants) for (const { id: lineId, en } of Object.values(pair)) {
      scope.say(lineId.slice(`town74-${id}-`.length), en, { category: 'town', tier: 2 });
    }
  }
  for (const [key, lines] of Object.entries(STREET_OBJECTS)) {
    const scope = r.scope('town74', key);
    lines.forEach(([en], index) => scope.say('player-' + (index ? 'b' : 'a'), en, { category: 'town', tier: 2 }));
  }
  const nouns = r.scope('town74', 'noun');
  for (const [id, en] of Object.entries({ kite: 'Kite', puddle: 'Puddle', ribbon: 'bow', bread: 'bread', window: 'Window', book: 'Book', flower: 'flower' })) {
    nouns.name(id, en, { category: 'town', tier: 2 });
  }
}
