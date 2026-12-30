/**
 * 我的秘密小屋（home）的语音：小伙伴的照顾和陪玩、房间和家具、墙上的挂钟、整理玩具 / 找物。
 * 只导出 registerHome(registry, raw)。
 */
import { wallClockClipId, wallClockKey, wallClockText } from './clock.mjs';
import { renderPattern } from './format.mjs';
import {
  DIRECTIONS, FURNITURE_GROUPS, PET_ACTION_LINES, PET_BUTTONS, PET_TOYS, PET_WISH_LINES,
  ROOM_CHARACTER_LINES, ROOM_FILTERS, ROOM_TIMES, ROOM_WEATHER, SORT_THINGS,
} from './tables.mjs';
import { arr, keyOf, obj, str } from './util.mjs';
import { clipId } from './text.mjs';
import { registerUnifiedHomeSpeech } from '../scene/voice/speechGroups.mjs';

export function registerHome(r, raw) {
  const source = obj(raw);
  const furniture = arr(obj(source.items).furniture);
  const wordById = new Map(arr(obj(source.skills).words).map((w) => [str(obj(w).id), str(obj(w).en)]));
  const scenes = obj(source.scenes);

  // ── 小伙伴：照顾它的按钮、做了动作之后读的那句、它的心愿 ──
  const pet = r.scope('home', 'pet');
  for (const [key, label] of Object.entries(PET_BUTTONS)) pet.name(`button-${key}`, label, { category: 'pet' });
  for (const [key, line] of Object.entries(PET_ACTION_LINES)) pet.name(`action-${key}`, line, { category: 'pet' });
  for (const [key, line] of Object.entries(PET_WISH_LINES)) pet.name(`wish-${key}`, line, { category: 'pet' });

  // ── 陪小伙伴玩：玩具名、它开口要玩具、走路线时读的方向 ──
  const play = r.scope('home', 'pet-play');
  for (const toy of PET_TOYS) play.name(clipId(toy), toy, { category: 'pet-play' });
  for (const direction of DIRECTIONS) play.name(clipId(direction), direction, { category: 'pet-play' });
  for (const toy of PET_TOYS) play.say(`ask-${clipId(toy)}`, `Can I have the ${toy.toLowerCase()}?`, { category: 'pet-play' });
  // 方位小任务（core/english.ts 的 prepositionLine）：Put the cat on the bed!
  for (const p of arr(scenes.pets)) {
    const petId = str(obj(p).id);
    const petEn = wordById.get(petId) ?? petId;
    for (const f of furniture) {
      const en = str(obj(f).en);
      if (!en || !obj(f).canHoldPet) continue;
      for (const relation of ['on', 'under']) {
        play.say(
          `preposition-${keyOf(petId)}-${keyOf(str(obj(f).id))}-${relation}`,
          renderPattern('Put the {pet} {prep} the {furniture}!', [petEn, en], { prep: relation }),
          { category: 'pet-play' },
        );
      }
    }
  }
  for (const [text, category] of [
    ['Match Pairs', 'ui'], ['Give Toys', 'ui'], ['Follow the Path', 'ui'], ['Turn Back', 'ui'],
    ['Turn over two cards.', 'tutorial'], ['Help your pet reach the toy.', 'tutorial'],
    ['All toys delivered!', 'feedback'], ['Well done!', 'feedback'], ['You got it!', 'feedback'],
  ]) {
    play.line(text, { category });
  }

  // ── 房间：家具互动、摆放、时段天气、房间主题、家具目录 ──
  const room = r.scope('home', 'room');
  room.say('wake-up', 'Wake up!', { category: 'room' });
  room.say('put-it-away', 'Put it away.', { category: 'room' });
  room.say('no-accessory', 'No accessory', { category: 'room' });
  for (const f of furniture) {
    const en = str(obj(f).en);
    if (!en) continue;
    const key = keyOf(str(obj(f).id));
    const interactive = arr(obj(f).interactive)[0];
    if (interactive === 'open') {
      room.say(`open-${key}`, `Open the ${en}`, { category: 'room' });
      room.say(`close-${key}`, `Close the ${en}`, { category: 'room' });
    } else if (interactive === 'sit') {
      room.say(`sit-${key}`, `Sit on the ${en}`, { category: 'room' });
      room.say(`stand-up-${key}`, `Stand up from the ${en}`, { category: 'room' });
    }
    room.say(`move-${key}`, `Move the ${en}`, { category: 'room' });
    room.say(`place-${key}`, `Place the ${en}`, { category: 'room' });
    if (obj(f).canHoldPet) {
      room.say(`on-${key}`, `on the ${en}`, { category: 'room' });
      room.say(`under-${key}`, `under the ${en}`, { category: 'room' });
    }
  }
  for (const [key, line] of Object.entries(ROOM_TIMES)) room.say(`time-${key}`, line, { category: 'room' });
  for (const [key, line] of Object.entries(ROOM_WEATHER)) room.say(`weather-${key}`, line, { category: 'room' });
  for (const [key, line] of Object.entries(ROOM_CHARACTER_LINES)) room.say(`character-${key}`, line, { category: 'room' });
  // 切换房间主题的欢迎语：运行时读的是主题 id（只把第一个下划线换成空格），不是主题的英文名
  for (const t of arr(obj(source.items).roomThemes)) {
    const id = str(obj(t).id);
    if (id) room.say(`welcome-${keyOf(id)}`, `Welcome to ${id.replace('_', ' ')} room!`, { category: 'room' });
  }
  for (const text of FURNITURE_GROUPS) room.line(text, { category: 'ui' });
  for (const text of ROOM_FILTERS) room.line(text, { category: 'ui' });
  for (const [text, category] of [
    ['Activities', 'ui'], ['Wake', 'ui'], ['Sleep', 'ui'], ['Night', 'ui'], ['Day', 'ui'], ['Rain', 'ui'], ['Sunny', 'ui'],
    ['Place', 'ui'], ['Buy', 'ui'], ['Cancel', 'ui'], ['Try', 'ui'], ['Preview', 'ui'], ['Previous', 'ui'],
    ['Placed', 'ui'], ['In another room', 'ui'], ['Ready', 'ui'], ['Done', 'ui'], ["Pet's Wish", 'ui'],
    ['My Little Friend', 'ui'], ['Play with Your Pet', 'ui'], ['Claim Welcome Pack', 'ui'],
    ['Tap furniture to try it.', 'tutorial'], ['Choose All to see more furniture.', 'tutorial'],
    ['Your pet looks happy!', 'feedback'],
  ]) {
    room.line(text, { category });
  }
  const tab = r.scope('home', 'tab');
  for (const text of ['Play', 'Arrange', 'Room', 'Care', 'Accessories', 'Location']) tab.line(text, { category: 'tab' });

  // ── 墙上的挂钟（roomEditor.ts 的 activate()）：逻辑 id 和历史物理 id 不同，但播放不变 ──
  // home-wall-clock-answer-01-10 → wall-clock-1-10。读法、逻辑 id、物理 id 都在 voice/clock.mjs 里，运行时和目录共用。
  const clock = r.scope('home', 'wall-clock');
  for (let hour = 1; hour <= 12; hour++) {
    for (let minute = 0; minute <= 59; minute++) {
      clock.say(wallClockKey(hour, minute), wallClockText(hour, minute), { category: 'clock', id: wallClockClipId(hour, minute) });
    }
  }

  // ── 整理玩具 / 找物 ──
  const sorting = r.scope('home', 'toy-sorting');
  for (const thing of SORT_THINGS) sorting.name(clipId(thing), thing, { category: 'find' });
  for (const thing of SORT_THINGS) {
    const key = clipId(thing);
    const lower = thing.toLowerCase();
    sorting.say(`find-${key}`, `Find the ${lower}.`, { category: 'find' });
    for (const [where, spot] of [['left', 'on the left'], ['middle', 'in the middle'], ['right', 'on the right']]) {
      sorting.say(`find-${key}-${where}`, `Find the ${lower} ${spot}.`, { category: 'find' });
    }
    sorting.say(`found-${key}`, `You found the ${lower}!`, { category: 'feedback' });
    sorting.say(`put-${key}`, `Put the ${lower} here. Well done!`, { category: 'feedback' });
  }
  sorting.say('find-two-plants', 'Find two plants.', { category: 'find' });
  sorting.say('found-two-plants', 'You found two plants!', { category: 'feedback' });
  for (const [text, category] of [
    ['Toy Sorting', 'ui'], ['Find Objects', 'ui'], ['Next Round', 'ui'], ['Put Here', 'ui'],
    ['Toys', 'ui'], ['Reading Corner', 'ui'], ['Plants', 'ui'], ['Tall', 'ui'], ['Short', 'ui'],
    ['Tall Toys', 'ui'], ['Other Tall Objects', 'ui'], ['Short Objects', 'ui'],
    ['Pick a toy, then put it in a box.', 'tutorial'], ['Pick a toy, then tap its box, or drag it.', 'tutorial'],
    ['Listen, then tap the object.', 'tutorial'],
    ['Well Done!', 'feedback'], ['Try Again', 'feedback'], ['You found it!', 'feedback'],
    ['Look again.', 'feedback'], ['One more plant.', 'feedback'],
    ['Try a different place.', 'feedback'], ['All tidy!', 'feedback'],
    ['Some toys need a different place.', 'feedback'], ['Some toys still need a place.', 'feedback'],
  ]) {
    sorting.line(text, { category });
  }

  // ── 卧室 V3 沉浸式交互（床被、场景内衣柜、镜子、玩具箱、积木数数、故事书短页） ──
  const bedroom = r.scope('home', 'bedroom');
  const bedroomLines = [
    ['bd-pull-blanket', 'Pull up the blanket.'],
    ['bd-off-blanket', 'Take off the blanket.'],
    ['bd-open-wardrobe', 'Open the wardrobe.'],
    ['bd-close-wardrobe', 'Close the wardrobe.'],
    ['bd-try-dress', 'Try on a dress!'],
    ['bd-look-lovely', 'You look lovely!'],
    ['bd-open-toybox', 'Open the toy box.'],
    ['bd-close-toybox', 'Close the toy box.'],
    ['bd-put-in-box', 'Put it in the box!'],
    ['bd-soft-teddy', 'A soft teddy bear!'],
    ['bd-hug-teddy', 'Hug the teddy bear!'],
    ['bd-white-bunny', 'White Bunny'],
    ['bd-soft-bunny', 'A soft white bunny!'],
    ['bd-hug-bunny', 'Hug the white bunny!'],
    ['bd-like-hug-bunny', "I'd like to hug the white bunny."],
    ['bd-blue-ball', 'Blue Ball'],
    ['bd-here-blue-ball', 'Here is the blue ball!'],
    ['bd-bounce-ball', 'Bounce the ball!'],
    ['bd-storybook', 'Storybook'],
    ['bd-open-storybook', 'Open the storybook.'],
    ['bd-read-story', 'Read a story!'],
    ['bd-red-block', 'Red Block'],
    ['bd-a-red-block', 'A red block.'],
    ['bd-blue-block', 'Blue Block'],
    ['bd-a-blue-block', 'A blue block.'],
    ['bd-yellow-block', 'Yellow Block'],
    ['bd-a-yellow-block', 'A yellow block.'],
    ['bd-pink-block', 'Pink Block'],
    ['bd-a-pink-block', 'A pink block.'],
    ['bd-stack-blocks', 'Stack the blocks!'],
    ['bd-play-music-box', 'Play the music box.'],
    ['bd-one-block', 'One block!'],
    ['bd-two-blocks', 'Two blocks!'],
    ['bd-three-blocks', 'Three blocks!'],
    ['bd-four-blocks', 'Four blocks!'],
    ['bd-story-p1', 'A little star fell into the bedroom.'],
    ['bd-story-p2', 'The teddy bear found the little star.'],
    ['bd-story-p3', 'They played with four colorful blocks.'],
    ['bd-story-p4', 'Good night, little star!'],
    ['bd-toybox-full', 'The toy box is full!'],
    ['bd-try-another', 'Try another spot!'],
    ['bd-fluff-pillow', 'Fluff the pillow!'],
    ['bd-wish-blocks', 'Put three blocks in the box.'],
    ['bd-wish-teddy', 'Put the teddy bear on the bed.'],
    ['bd-wish-ball', 'Where is the blue ball?'],
  ];
  for (const [id, text] of bedroomLines) {
    bedroom.say(id, text, { category: 'room', id });
  }

  // ── 统一物品交互完整句变体组与附加对象名词（Doc 36 §9 / §14） ──
  registerUnifiedHomeSpeech(r);
}
