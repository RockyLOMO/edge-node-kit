/**
 * 48 号：公共交通的固定对白——站名、线路名、上下车、票价、车门、到站提醒、坐过站兜底、跟车视角、
 * 售票 / 司机工作短句和公交公司室内设施名。
 * 公交不接入手机 AI 聊天和在线 TTS（AGENTS §2 第 3 条）：全部走本地语音包；动态的站名和次数用已有片段拼接。
 * 逻辑语音 id 是 town-bus-<key>；中文提示语在 game-client/src/core/scene/bus_company/busSpeech.ts 里和这里的 key 一一对应。
 */
import { numberWord } from './format.mjs';

export function registerBus(r) {
  const bus = r.scope('town', 'bus');
  const CAT = 'town-bus';

  // ── 站名与线路名（内容相同的词条和别处共用同一片段） ──
  const stopNames = [
    ['magic', 'Magic Street'],
    ['market', 'Supermarket'],
    ['plaza', 'Central Plaza'],
    ['bank', 'Bank'],
    ['park', 'Park'],
    ['home-e', 'East Homes'],
    ['home-s', 'South Homes'],
    ['company', 'Bus Company'],
  ];
  const stopClip = new Map(stopNames.map(([key, text]) => [key, bus.name(`stop-${key}`, text, { category: CAT }).clips[0]]));
  const routeNames = [
    ['1', 'Town Loop'],
    ['2', 'Home Loop'],
  ];
  const routeClip = new Map(routeNames.map(([key, text]) => [key, bus.name(`route-${key}`, text, { category: CAT }).clips[0]]));

  // ── 拼句片段（显式 id，不和历史片段撞名） ──
  const FR = (key, id, text) => bus.piece(key, id, text, { category: 'fragment', tier: 2 }).clips[0];
  const nextStop = FR('frame-next-stop', 'fr-bus-next-stop', 'Next stop,');
  const arriving = FR('frame-arriving', 'fr-bus-arriving', 'Now arriving at');
  const thisStop = FR('frame-this-stop', 'fr-bus-this-stop', 'This stop is');
  const the = FR('frame-the', 'fr-bus-the', 'The');
  const stopsHere = FR('frame-stops-here', 'fr-bus-stops-here', 'stops here.');
  const ridesLeft = FR('frame-rides-left', 'fr-bus-rides-left', 'rides left on your card.');
  const rideLeft = FR('frame-ride-left', 'fr-bus-ride-left', 'ride left on your card.');
  const busNum = FR('frame-bus-number', 'fr-bus-bus-number', 'Bus number');

  for (const [key, text] of stopNames) {
    const clip = stopClip.get(key);
    bus.sequence(`next-stop-${key}`, `Next stop, ${text}.`, [nextStop, clip]);
    bus.sequence(`arriving-${key}`, `Now arriving at ${text}.`, [arriving, clip]);
    bus.sequence(`this-stop-${key}`, `This stop is ${text}.`, [thisStop, clip]);
  }
  for (const [key, text] of routeNames) {
    bus.sequence(`line-here-${key}`, `The ${text} stops here.`, [the, routeClip.get(key), stopsHere]);
  }
  // 卡里还剩几次（1–20；更多时用 lots 那一句）。数字片段 num-N 由 common 登记，freeze() 时核对存在
  // 1 次用单数：one ride left（不是 one rides left）
  bus.sequence('rides-left-1', 'You have one ride left on your card.', ['num-1', rideLeft]);
  for (let n = 2; n <= 20; n += 1) {
    bus.sequence(`rides-left-${n}`, `You have ${numberWord(n)} rides left on your card.`, [`num-${n}`, ridesLeft]);
  }
  for (const [key] of routeNames) {
    bus.sequence(`bus-number-${key}`, `Bus number ${key}.`, [busNum, `num-${key}`]);
  }

  // ── 固定句子（按钮、提示、反馈） ──
  const lines = [
    ['where-to', 'Where would you like to go?'],
    ['choose-line', 'Which bus would you like to take?'],
    ['wait-here', 'Please wait here.'],
    ['bus-coming', 'The bus is coming!'],
    ['bus-here', 'The bus is here!'],
    ['doors-open', 'The door is opening.', 'doors-opening'],
    ['doors-close', 'The door is closing. Please stand clear.', 'doors-closing-please-stand-clear'],
    ['get-on', 'Please get on the bus.'],
    ['all-aboard', 'All aboard!'],
    ['pay-cash', 'Pay with cash.'],
    ['pay-card', 'Tap your bus card.'],
    ['fare-cash', 'A single ticket is three coins.'],
    ['card-empty', 'Your bus card has no rides left.'],
    ['card-none', 'You need a bus card. You can buy one at the Bus Company.'],
    ['card-lots', 'You have lots of rides left on your card.'],
    ['paid', 'Thank you! Enjoy your ride!'],
    ['find-a-seat', 'Find a seat and hold on tight!'],
    ['dest-reached', 'This is your stop!'],
    ['get-off', 'Please get off here.'],
    ['missed-auto', 'This is your stop. I will help you get off.'],
    ['stay-on', 'Stay on the bus. You can get off at the next stop.'],
    ['follow-on', 'Follow camera on.'],
    ['follow-off', 'Follow camera off.'],
    ['service-closed', 'The buses have gone home for today. They start again at seven.'],
    ['bus-full', 'This bus is full. Please wait for the next one.'],
    ['no-money', 'You need three coins for the bus.'],
    ['offline', 'The bus needs the internet. Please try again later.'],
    ['last-stop', 'This is the last stop. Everyone off, please!'],
    ['ride-done', 'You have arrived. Have a nice day!'],
    // 司机半自动模式
    ['driver-start', 'Start the bus.'],
    ['driver-stop', 'Stop at the station.'],
    ['driver-open', 'Open the door.', 'open-the-doors'],
    ['driver-close', 'Close the door.', 'close-the-doors'],
    ['driver-go', 'Off we go!'],
    ['driver-late', 'Slowing down for you. I will stop at the station.'],
    ['driver-door-block', 'Close the door first.', 'close-the-doors-first'],
    ['driver-way-blocked', 'Wait for the road to be clear.'],
    ['driver-moving', 'The bus must stop first.'],
    ['driver-yield', 'Waiting for the road to be clear.'],
    ['driver-loop-done', 'One full loop! Great driving!'],
    ['driver-hands-over', 'You are the driver now.'],
    ['driver-back', 'The bus driver takes over. Thank you!'],
    // 售票员
    ['clerk-welcome', 'Welcome to the Starlight Bus Company!'],
    ['clerk-hire', 'You are the ticket clerk now.'],
    ['clerk-quit', 'You are not the ticket clerk anymore.'],
    ['clerk-order', 'A customer is waiting at the counter.'],
    ['clerk-correct', 'That is right! Here is your ticket.'],
    ['clerk-wrong', 'Oops! Please count the coins again.'],
    ['clerk-wage', 'Your pay is ready. Thank you!'],
    ['clerk-shift-done', 'All done for this shift. Great job!'],
  ];
  for (const [key, text, id] of lines) bus.say(key, text, { category: CAT, ...(id ? { id } : {}) });

  // ── 名词：站台的设施和公交公司室内的设施 ──
  const nouns = [
    ['noun-stop', 'Bus Stop'],
    ['noun-route-board', 'Route Board'],
    ['noun-shelter', 'Bus Shelter'],
    ['noun-ticket-counter', 'Ticket Counter'],
    ['noun-card-display', 'Bus Card'],
    ['noun-timetable', 'Timetable'],
    ['noun-dispatch-board', 'Dispatch Board'],
    ['noun-staff-locker', 'Staff Locker'],
    ['noun-waiting-bench', 'Waiting Bench'],
    ['noun-depot', 'Bus Depot'],
    ['noun-ride', 'Bus Ride'],
    ['noun-building', 'Starlight Bus Company'],
  ];
  for (const [key, text] of nouns) bus.name(key, text, { category: CAT });
}
