/**
 * 统一对象名词 + 完整英语句组唯一纯数据目录（ESM，供运行时 TS 与 Node 语音生成器共同读取）。
 *
 * 严格遵循 Doc 36 §9、§14、§16.2 与补充建议 #4：
 * - 单一事实来源：64 家具 + 13 固定设施 + 附加热点 + 8 小物品 + 主角/宠物 + 超市设施与 14 SKU；
 * - 每个动作默认 2–3 条自然语法完整句变体（绝不生成 I need pee / tomatos / fishs / milks 等病句）；
 * - 变体 0 标为 tier: 1（首包高频预加载），变体 1/2 与超市新增句标为 tier: 2（按需/后台懒加载）；
 * - SpeechVariantRotator 保证首次短句、后续无连续重复轮换；切页、重绘、取消、重听绝不消耗游标。
 */

/** @typedef {{ id: string; en: string; zh: string }} SpeechVariant */
/** @typedef {{ id: string; speaker: 'player' | 'pet' | 'npc' | 'system'; phase: 'start' | 'result' | 'wish' | 'greet'; variants: readonly SpeechVariant[]; nounTemplate?: boolean }} SpeechGroupDef */

/** §14.5 表 E — 共用完整句变体库（含 {noun} 模板由构建期/运行时统一按合法单复数展开） */
export const ACTION_SPEECH_GROUPS = {
  inspect: {
    id: 'inspect', speaker: 'player', phase: 'start', nounTemplate: true,
    variants: [
      { id: 'look', en: 'Look at the {noun}.', zh: '看一看这个{nounZh}。' },
      { id: 'here', en: 'Here is the {noun}.', zh: '这就是{nounZh}。' },
    ],
  },
  welcome_mat: {
    id: 'welcome_mat', speaker: 'player', phase: 'start',
    variants: [
      { id: 'home', en: 'Welcome home!', zh: '欢迎回家！' },
      { id: 'sweet', en: 'It is nice to be home.', zh: '回家真开心。' },
    ],
  },
  sleep: {
    id: 'sleep', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to go to bed.', zh: '我想上床睡觉了。' },
      { id: 'time', en: "It's time for me to sleep.", zh: '到睡觉时间啦。' },
      { id: 'going', en: "I'm going to sleep now.", zh: '我现在要去睡觉了。' },
    ],
  },
  wake: {
    id: 'wake', speaker: 'player', phase: 'start',
    variants: [
      { id: 'time', en: "It's time to get up.", zh: '该起床啦。' },
      { id: 'awake', en: "I'm awake now.", zh: '我现在醒啦。' },
    ],
  },
  sit: {
    id: 'sit', speaker: 'player', phase: 'start',
    variants: [
      { id: 'like', en: "I'd like to sit down.", zh: '我想坐下来。' },
      { id: 'here', en: 'Let me sit here.', zh: '我坐在这里吧。' },
    ],
  },
  swing: {
    id: 'swing', speaker: 'player', phase: 'start',
    variants: [
      { id: 'sit', en: 'Time to swing!', zh: '来荡秋千吧！' },
      { id: 'higher', en: 'Higher! Whee!', zh: '荡高一点！哇！' },
    ],
  },
  stand: {
    id: 'stand', speaker: 'player', phase: 'start',
    variants: [
      { id: 'going', en: "I'm going to stand up.", zh: '我要站起来啦。' },
      { id: 'ready', en: 'Let me stand up.', zh: '我站起来吧。' },
    ],
  },
  cover: {
    id: 'cover', speaker: 'player', phase: 'start',
    variants: [
      { id: 'pull', en: 'Let me pull up the blanket.', zh: '我把被子拉上来盖好。' },
      { id: 'under', en: 'I want to get under the blanket.', zh: '我想钻进被窝里。' },
    ],
  },
  uncover: {
    id: 'uncover', speaker: 'player', phase: 'start',
    variants: [
      { id: 'back', en: "I'm pulling back the blanket.", zh: '我把被子掀开啦。' },
      { id: 'off', en: 'Let me take the blanket off.', zh: '我把被子拿开透透气。' },
    ],
  },
  pillow: {
    id: 'pillow', speaker: 'player', phase: 'start',
    variants: [
      { id: 'move', en: 'Let me move the pillow.', zh: '我把枕头挪一挪。' },
      { id: 'side', en: "I'll put the pillow on this side.", zh: '我把枕头放到这一边。' },
    ],
  },
  place: {
    id: 'place', speaker: 'player', phase: 'start',
    variants: [
      { id: 'here', en: 'Let me place it here.', zh: '我把它放在这里。' },
      { id: 'put', en: "I'll put it right here.", zh: '我把它摆在这儿。' },
    ],
  },
  pick: {
    id: 'pick', speaker: 'player', phase: 'start',
    variants: [
      { id: 'picking', en: "I'm picking it up.", zh: '我把它拿起来。' },
      { id: 'take', en: 'Let me pick this up.', zh: '我来拿起它。' },
    ],
  },
  open: {
    id: 'open', speaker: 'player', phase: 'start',
    variants: [
      { id: 'open-it', en: "I'm going to open it.", zh: '我要打开它啦。' },
      { id: 'let-me', en: 'Let me open this.', zh: '我来打开看看。' },
    ],
  },
  close: {
    id: 'close', speaker: 'player', phase: 'start',
    variants: [
      { id: 'close-it', en: "I'll close it now.", zh: '我现在把它关上。' },
      { id: 'time', en: "It's time to close this.", zh: '该把它关好啦。' },
    ],
  },
  try_on: {
    id: 'try_on', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to try this on.', zh: '我想试穿这件。' },
      { id: 'put', en: 'Let me put this on.', zh: '我来穿上试试看。' },
      { id: 'wear', en: "I'd like to wear this.", zh: '我想穿这一件。' },
    ],
  },
  remove_wear: {
    id: 'remove_wear', speaker: 'player', phase: 'start',
    variants: [
      { id: 'off', en: "I'll take this off.", zh: '我把这件脱下来。' },
      { id: 'change', en: 'Let me change my clothes.', zh: '我换一身衣服吧。' },
    ],
  },
  more: {
    id: 'more', speaker: 'player', phase: 'start',
    variants: [
      { id: 'see', en: "I'd like to see more.", zh: '我想看看更多功能。' },
      { id: 'other', en: 'Let me see the other options.', zh: '我看看其他选项。' },
    ],
  },
  read_book: {
    id: 'read_book', speaker: 'player', phase: 'start',
    variants: [
      { id: 'book', en: "I'd like to read a book.", zh: '我想读一本书。' },
      { id: 'story', en: "Let's read a story.", zh: '我们一起读故事吧。' },
    ],
  },
  tell_time: {
    id: 'tell_time', speaker: 'player', phase: 'start',
    variants: [
      { id: 'see', en: "Let's see what time it is.", zh: '我们看看现在几点啦。' },
      { id: 'check', en: 'I want to check the time.', zh: '我想看看时间。' },
    ],
  },
  replay: {
    id: 'replay', speaker: 'player', phase: 'start',
    variants: [
      { id: 'again', en: "I'd like to hear that again.", zh: '我想再听一遍。' },
      { id: 'more', en: 'Please say it one more time.', zh: '请再说一遍吧。' },
    ],
  },
  tea_time: {
    id: 'tea_time', speaker: 'player', phase: 'start',
    variants: [
      { id: 'time', en: "It's time for tea.", zh: '到下午茶时间啦。' },
      { id: 'party', en: "Let's have a tea party.", zh: '我们开个茶话会吧。' },
    ],
  },
  mirror: {
    id: 'mirror', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: 'I want to look in the mirror.', zh: '我想照照镜子。' },
      { id: 'reflect', en: 'Let me see my reflection.', zh: '我看看镜子里的自己。' },
    ],
  },
  twirl: {
    id: 'twirl', speaker: 'player', phase: 'start',
    variants: [
      { id: 'turn', en: "I'm going to turn around.", zh: '我转个圈看看！' },
      { id: 'show', en: 'Let me show you my outfit.', zh: '给你看看我的穿搭！' },
    ],
  },
  mirror_pet: {
    id: 'mirror_pet', speaker: 'player', phase: 'start',
    variants: [
      { id: 'reflect', en: "Let's look at your reflection.", zh: '我们看看镜子里的你吧。' },
      { id: 'see', en: 'Can you see yourself in the mirror?', zh: '你在镜子里看到自己了吗？' },
    ],
  },
  take_out: {
    id: 'take_out', speaker: 'player', phase: 'start',
    variants: [
      { id: 'box', en: "I'll take a toy out of the box.", zh: '我从箱子里拿个玩具出来。' },
      { id: 'get', en: 'Let me get something from the box.', zh: '我从箱子里拿出来玩。' },
    ],
  },
  put_in: {
    id: 'put_in', speaker: 'player', phase: 'start',
    variants: [
      { id: 'box', en: "I'll put it in the box.", zh: '我把它放进箱子里。' },
      { id: 'away', en: "Let's put it away.", zh: '我们把它收好吧。' },
    ],
  },
  games: {
    id: 'games', speaker: 'player', phase: 'start',
    variants: [
      { id: 'lets', en: "Let's play a game.", zh: '我们来玩个小游戏吧。' },
      { id: 'like', en: "I'd like to play a game.", zh: '我想玩一个小游戏。' },
    ],
  },
  pet_sleep: {
    id: 'pet_sleep', speaker: 'player', phase: 'start',
    variants: [
      { id: 'nap', en: "It's time for a little nap.", zh: '该睡个小午觉啦。' },
      { id: 'rest', en: "Let's get some rest.", zh: '我们好好休息一下吧。' },
    ],
  },
  pet_wake: {
    id: 'pet_wake', speaker: 'player', phase: 'start',
    variants: [
      { id: 'wake', en: "It's time to wake up.", zh: '该起床醒来啦。' },
      { id: 'morning', en: 'Good morning, sleepyhead!', zh: '早上好呀，小懒虫！' },
    ],
  },
  light_on: {
    id: 'light_on', speaker: 'player', phase: 'start',
    variants: [
      { id: 'switch', en: "I'll switch on the light.", zh: '我把灯打开。' },
      { id: 'turn', en: 'Let me turn on the lamp.', zh: '我来打开台灯。' },
    ],
  },
  light_off: {
    id: 'light_off', speaker: 'player', phase: 'start',
    variants: [
      { id: 'switch', en: 'Let me switch off the light.', zh: '我把灯关掉。' },
      { id: 'turn', en: "I'm going to turn off the lamp.", zh: '我要把台灯关上了。' },
    ],
  },
  tea_set: {
    id: 'tea_set', speaker: 'player', phase: 'start',
    variants: [
      { id: 'set', en: "Let's set out the tea set.", zh: '我们把茶具摆好吧。' },
      { id: 'have', en: "I'd like to have some tea.", zh: '我想喝点下午茶。' },
    ],
  },
  tea_clear: {
    id: 'tea_clear', speaker: 'player', phase: 'start',
    variants: [
      { id: 'away', en: "Let's put the tea set away.", zh: '我们把茶具收起来吧。' },
      { id: 'clear', en: "I'll clear the table.", zh: '我来收拾桌面。' },
    ],
  },
  music_play: {
    id: 'music_play', speaker: 'player', phase: 'start',
    variants: [
      { id: 'play', en: "Let's play some music.", zh: '我们来放一首音乐吧。' },
      { id: 'song', en: "I'd like to hear a song.", zh: '我想听一首歌。' },
    ],
  },
  music_stop: {
    id: 'music_stop', speaker: 'player', phase: 'start',
    variants: [
      { id: 'stop', en: "I'll stop the music.", zh: '我把音乐停下来。' },
      { id: 'off', en: "Let's turn the music off.", zh: '我们把音乐关掉吧。' },
    ],
  },
  cook: {
    id: 'cook', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to cook something.', zh: '我想做点好吃的。' },
      { id: 'make', en: "Let's make something to eat.", zh: '我们一起做美食吧。' },
    ],
  },
  bloom: {
    id: 'bloom', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: 'Look at the flowers blooming!', zh: '快看花儿绽放啦！' },
      { id: 'watch', en: "Let's watch the flowers open.", zh: '我们看花儿慢慢开放吧。' },
    ],
  },
  fold: {
    id: 'fold', speaker: 'player', phase: 'start',
    variants: [
      { id: 'closing', en: 'The flowers are closing now.', zh: '花儿现在合拢啦。' },
      { id: 'close', en: "Let's close the flowers.", zh: '我们把花儿收拢吧。' },
    ],
  },
  pet_bath: {
    id: 'pet_bath', speaker: 'player', phase: 'start',
    variants: [
      { id: 'give', en: "Let's give you a bath.", zh: '我们来给你洗个泡泡澡。' },
      { id: 'wash', en: "It's time to wash you.", zh: '该给你洗香香啦。' },
    ],
  },
  pet_bath_end: {
    id: 'pet_bath_end', speaker: 'player', phase: 'result',
    variants: [
      { id: 'clean', en: "You're all clean now.", zh: '你现在洗得干干净净啦。' },
      { id: 'out', en: "Let's get you out of the bath.", zh: '我们从浴盆出来吧。' },
    ],
  },
  bubbles_on: {
    id: 'bubbles_on', speaker: 'player', phase: 'start',
    variants: [
      { id: 'make', en: "Let's make some bubbles.", zh: '我们来造好多泡泡吧！' },
      { id: 'blow', en: 'I want to blow some bubbles.', zh: '我想吹泡泡！' },
    ],
  },
  bubbles_off: {
    id: 'bubbles_off', speaker: 'player', phase: 'start',
    variants: [
      { id: 'stop', en: "Let's stop the bubbles.", zh: '我们把泡泡停下来吧。' },
      { id: 'away', en: 'The bubbles are going away.', zh: '泡泡慢慢散去啦。' },
    ],
  },
  curtain_open: {
    id: 'curtain_open', speaker: 'player', phase: 'start',
    variants: [
      { id: 'open', en: "I'll open the curtains.", zh: '我来拉开窗帘。' },
      { id: 'light', en: "Let's let the light in.", zh: '让阳光照进来吧！' },
    ],
  },
  curtain_close: {
    id: 'curtain_close', speaker: 'player', phase: 'start',
    variants: [
      { id: 'close', en: 'Let me close the curtains.', zh: '我把窗帘拉上吧。' },
      { id: 'shut', en: "I'll pull the curtains shut.", zh: '我把窗帘拉严实。' },
    ],
  },
  take_food: {
    id: 'take_food', speaker: 'player', phase: 'start',
    variants: [
      { id: 'get', en: 'Let me get something to eat.', zh: '我拿点食材来做饭。' },
      { id: 'fridge', en: "I'll take some food from the fridge.", zh: '我从冰箱里拿些食材。' },
    ],
  },
  view_photo: {
    id: 'view_photo', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: "Let's look at our photos.", zh: '我们一起看看照片吧。' },
      { id: 'see', en: "I'd like to see the pictures.", zh: '我想看看相册里的照片。' },
    ],
  },
  pet_feed: {
    id: 'pet_feed', speaker: 'player', phase: 'start',
    variants: [
      { id: 'time', en: "It's time to feed you.", zh: '到给你喂食的时间啦。' },
      { id: 'here', en: 'Here is your food.', zh: '这是给你的美食哦。' },
      { id: 'give', en: "Let's give you something to eat.", zh: '我们给你吃点好吃的吧。' },
    ],
  },
  pet_drink: {
    id: 'pet_drink', speaker: 'player', phase: 'start',
    variants: [
      { id: 'water', en: 'Here is some water for you.', zh: '给你喝点清水吧。' },
      { id: 'drink', en: "It's time for a drink.", zh: '该喝水啦。' },
    ],
  },
  pet_play: {
    id: 'pet_play', speaker: 'player', phase: 'start',
    variants: [
      { id: 'together', en: "Let's play together.", zh: '我们一起玩吧！' },
      { id: 'want', en: 'I want to play with you.', zh: '我想和你一起玩。' },
    ],
  },
  pet_climb: {
    id: 'pet_climb', speaker: 'player', phase: 'start',
    variants: [
      { id: 'tree', en: "Let's climb up the cat tree.", zh: '我们爬上猫爬架玩吧！' },
      { id: 'can', en: 'Can you climb up here?', zh: '你能爬到这里来吗？' },
    ],
  },
  pet_slide: {
    id: 'pet_slide', speaker: 'player', phase: 'start',
    variants: [
      { id: 'go', en: "Let's go down the slide.", zh: '我们滑滑梯下去吧！' },
      { id: 'can', en: 'Can you slide down?', zh: '你能滑下来吗？' },
    ],
  },
  pet_hide: {
    id: 'pet_hide', speaker: 'player', phase: 'start',
    variants: [
      { id: 'seek', en: "Let's play hide-and-seek.", zh: '我们来玩躲猫猫吧！' },
      { id: 'find', en: 'Can you find me?', zh: '你能找到我吗？' },
    ],
  },
  wash_hands: {
    id: 'wash_hands', speaker: 'player', phase: 'start',
    variants: [
      { id: 'need', en: 'I need to wash my hands.', zh: '我需要洗洗手。' },
      { id: 'let', en: 'Let me wash my hands.', zh: '我来把小手洗干净。' },
      { id: 'going', en: "I'm going to wash my hands.", zh: '我现在去洗手啦。' },
    ],
  },
  wash_face: {
    id: 'wash_face', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to wash my face.', zh: '我想洗洗脸。' },
      { id: 'let', en: 'Let me wash my face.', zh: '我来把脸洗干净。' },
    ],
  },
  pee: {
    id: 'pee', speaker: 'player', phase: 'start',
    variants: [
      { id: 'need', en: 'I need to pee.', zh: '我需要嘘嘘。' },
      { id: 'bath-need', en: 'I need to use the bathroom.', zh: '我需要去卫生间。' },
      { id: 'bath-want', en: 'I want to go to the bathroom.', zh: '我想去卫生间。' },
    ],
  },
  poop: {
    id: 'poop', speaker: 'player', phase: 'start',
    variants: [
      { id: 'need', en: 'I need to poop.', zh: '我需要便便。' },
      { id: 'two', en: 'I need to do a number two.', zh: '我要上大号啦。' },
    ],
  },
  flush: {
    id: 'flush', speaker: 'player', phase: 'start',
    variants: [
      { id: 'will', en: "I'll flush the toilet.", zh: '我来冲马桶。' },
      { id: 'let', en: 'Let me flush the toilet.', zh: '让我把马桶冲干净。' },
    ],
  },
  bath: {
    id: 'bath', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to take a bath.', zh: '我想泡个泡泡澡。' },
      { id: 'time', en: "It's time for a bath.", zh: '到洗澡时间啦。' },
      { id: 'going', en: "I'm going to have a bath.", zh: '我要去洗香香啦。' },
    ],
  },
  // ───────── 50 号：院子 ─────────
  auto_door: {
    id: 'auto_door', speaker: 'player', phase: 'start',
    variants: [
      { id: 'it-opens', en: 'The door opens by itself.', zh: '这扇门会自己打开哦。' },
      { id: 'watch', en: 'Watch, it opens when I come close!', zh: '看，我一走近它就开啦。' },
    ],
  },
  pool: {
    id: 'pool', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to go for a swim.', zh: '我想去泳池游泳。' },
      { id: 'time', en: "It's time for a swim.", zh: '到游泳时间啦。' },
      { id: 'jump', en: "I'm jumping into the pool!", zh: '我要跳进泳池啦。' },
    ],
  },
  splash: {
    id: 'splash', speaker: 'player', phase: 'start',
    variants: [
      { id: 'fun', en: 'Splash! Splash!', zh: '哗啦哗啦泼水花。' },
      { id: 'water', en: 'Here comes the water!', zh: '水花来啦。' },
    ],
  },
  pool_end: {
    id: 'pool_end', speaker: 'player', phase: 'result',
    variants: [
      { id: 'out', en: "I'm getting out of the pool.", zh: '我游完泳上岸啦。' },
      { id: 'dry', en: 'Time to dry off.', zh: '该擦干身子啦。' },
    ],
  },
  pet_house_empty: {
    id: 'pet_house_empty', speaker: 'player', phase: 'result',
    variants: [
      { id: 'nobody', en: 'Nobody is in the pet house.', zh: '宠物小屋里没有小伙伴。' },
      { id: 'all-out', en: 'Everyone is out playing today.', zh: '今天大家都出来玩啦。' },
    ],
  },
  pet_house_in: {
    id: 'pet_house_in', speaker: 'player', phase: 'result',
    variants: [
      { id: 'cozy', en: 'Someone is cozy in the pet house.', zh: '有小伙伴正窝在小屋里呢。' },
      { id: 'peek', en: 'Look who is taking a nap in there!', zh: '看看是谁在里面打盹呀。' },
    ],
  },
  // ───────── 50 号 §8：天气仙女（院子许愿池的面板；说话的是仙女，不是主角）─────────
  wf_greet: {
    id: 'wf_greet', speaker: 'system', phase: 'greet',
    variants: [
      { id: 'what', en: 'I am the Weather Fairy! What weather do you want?', zh: '我是天气仙女！你想要什么天气？' },
      { id: 'tell', en: 'Tell me your weather wish!', zh: '告诉我你的天气心愿吧！' },
    ],
  },
  wf_start: {
    id: 'wf_start', speaker: 'system', phase: 'start',
    variants: [
      { id: 'true', en: 'Your wish came true!', zh: '愿望实现啦！' },
      { id: 'begin', en: 'Let the magic weather begin!', zh: '魔法天气开始啦！' },
    ],
  },
  wf_end: {
    id: 'wf_end', speaker: 'system', phase: 'result',
    variants: [
      { id: 'real', en: 'The magic is over. Back to the real weather!', zh: '魔法结束啦，回到真实的天气！' },
      { id: 'ended', en: 'The magic weather has ended.', zh: '魔法天气结束了。' },
    ],
  },
  wf_same: {
    id: 'wf_same', speaker: 'system', phase: 'result',
    variants: [
      { id: 'no-wish', en: 'It is already this weather! No wish used.', zh: '现在已经是这个天气啦，不消耗次数。' },
      { id: 'safe', en: 'It is this weather already! Your wish is safe.', zh: '已经是这个天气了，次数给你留着。' },
    ],
  },
  wf_limit: {
    id: 'wf_limit', speaker: 'system', phase: 'result',
    variants: [
      { id: 'tomorrow', en: 'No more wishes today. Come back tomorrow!', zh: '今天的祈愿用完啦，明天再来吧！' },
      { id: 'both', en: 'Both wishes are used today. See you tomorrow!', zh: '两次祈愿都用过了，明天见！' },
    ],
  },
  wf_offline: {
    id: 'wf_offline', speaker: 'system', phase: 'result',
    variants: [
      { id: 'sky', en: 'I cannot hear the sky right now. Try again later.', zh: '天气仙女现在听不到天空，等一下再试。' },
      { id: 'quiet', en: 'The sky is quiet right now. Try again soon.', zh: '天空现在没有回应，稍后再来吧。' },
    ],
  },
  bath_end: {
    id: 'bath_end', speaker: 'player', phase: 'result',
    variants: [
      { id: 'out', en: "I'm getting out of the bath.", zh: '我洗完澡出来啦。' },
      { id: 'clean', en: "I'm all clean now.", zh: '我现在浑身香喷喷的啦！' },
    ],
  },
  exit: {
    id: 'exit', speaker: 'player', phase: 'start',
    variants: [
      { id: 'going', en: "I'm going outside.", zh: '我要出门去啦。' },
      { id: 'out', en: "Let's go out.", zh: '我们出门逛逛吧。' },
      { id: 'want', en: 'I want to go outside.', zh: '我想去外面玩。' },
    ],
  },
  weather: {
    id: 'weather', speaker: 'player', phase: 'start',
    variants: [
      { id: 'outside', en: "Let's look outside.", zh: '我们看看窗外吧。' },
      { id: 'like', en: "What's the weather like today?", zh: '今天外面的天气怎么样？' },
    ],
  },
  eat: {
    id: 'eat', speaker: 'player', phase: 'start',
    variants: [
      { id: 'now', en: "I'd like to eat now.", zh: '我现在想吃东西啦。' },
      { id: 'have', en: "Let's have something to eat.", zh: '我们吃点美食吧。' },
    ],
  },
  serve: {
    id: 'serve', speaker: 'player', phase: 'start',
    variants: [
      { id: 'serve', en: "I'll serve the food.", zh: '我来把饭菜端上桌。' },
      { id: 'table', en: "Let's put the food on the table.", zh: '我们把菜摆到餐桌上吧。' },
    ],
  },
  count_money: {
    id: 'count_money', speaker: 'player', phase: 'start',
    variants: [
      { id: 'coins', en: "Let's count my coins.", zh: '我们数数我的硬币吧。' },
      { id: 'have', en: 'How much money do I have?', zh: '我一共有多少钱呀？' },
    ],
  },
  make_change: {
    id: 'make_change', speaker: 'player', phase: 'start',
    variants: [
      { id: 'like', en: "I'd like to make change.", zh: '我想把纸币换成零钱。' },
      { id: 'bill', en: "Let's exchange this bill for coins.", zh: '我们把这张纸币拆成硬币吧。' },
    ],
  },
  merge_money: {
    id: 'merge_money', speaker: 'player', phase: 'start',
    variants: [
      { id: 'together', en: "Let's put these coins together.", zh: '我们把这些硬币合在一起吧。' },
      { id: 'bill', en: "I'll exchange these coins for a bill.", zh: '我把零钱换成大面额纸币。' },
    ],
  },
  tidy_wallet: {
    id: 'tidy_wallet', speaker: 'player', phase: 'start',
    variants: [
      { id: 'tidy', en: "Let's tidy up my wallet.", zh: '我们整理一下钱包吧。' },
      { id: 'sort', en: "I'll sort my money.", zh: '我来把钱整理好。' },
    ],
  },
  phone_call: {
    id: 'phone_call', speaker: 'player', phase: 'start',
    variants: [
      { id: 'call', en: "Let's make a call.", zh: '我们打个电话吧。' },
      { id: 'friend', en: "I'd like to talk to a friend.", zh: '我想和好朋友聊聊天。' },
    ],
  },
  phone_message: {
    id: 'phone_message', speaker: 'player', phase: 'start',
    variants: [
      { id: 'check', en: "Let's check my messages.", zh: '我们看看新消息吧。' },
      { id: 'read', en: 'I want to read my messages.', zh: '我想读读消息。' },
    ],
  },
  pocket_money: {
    id: 'pocket_money', speaker: 'player', phase: 'start',
    variants: [
      { id: 'collect', en: "I'd like to collect my pocket money.", zh: '我想领取今天的零花钱。' },
      { id: 'time', en: "It's time to get my pocket money.", zh: '到领零花钱的时间啦。' },
    ],
  },
  checklist: {
    id: 'checklist', speaker: 'player', phase: 'start',
    variants: [
      { id: 'check', en: "Let's check our list.", zh: '我们看看今天的小清单吧。' },
      { id: 'today', en: 'What should we do today?', zh: '今天要做哪些有趣的事呢？' },
    ],
  },
  album: {
    id: 'album', speaker: 'player', phase: 'start',
    variants: [
      { id: 'open', en: "Let's open the photo album.", zh: '我们打开相册看看吧。' },
      { id: 'see', en: "I'd like to see our photos.", zh: '我想翻看我们的照片。' },
    ],
  },
  hug: {
    id: 'hug', speaker: 'player', phase: 'start',
    variants: [
      { id: 'like', en: "I'd like to hug the teddy bear.", zh: '我想抱抱毛绒熊。' },
      { id: 'give', en: 'Let me give the teddy bear a hug.', zh: '我给毛绒熊一个大大的拥抱。' },
    ],
  },
  throw: {
    id: 'throw', speaker: 'player', phase: 'start',
    variants: [
      { id: 'going', en: "I'm going to throw the ball.", zh: '我要把皮球扔出去啦！' },
      { id: 'toss', en: "Let's toss the ball.", zh: '我们来抛皮球吧！' },
    ],
  },
  fetch: {
    id: 'fetch', speaker: 'player', phase: 'start',
    variants: [
      { id: 'play', en: "Let's play fetch.", zh: '我们来玩接球游戏吧！' },
      { id: 'bring', en: 'Can you bring the ball back?', zh: '你能把球捡回来吗？' },
    ],
  },
  good_catch: {
    id: 'good_catch', speaker: 'player', phase: 'result',
    variants: [
      { id: 'catch', en: 'Good catch!', zh: '接得真棒！' },
      { id: 'nice', en: 'Nice catch, little friend!', zh: '接得好稳呀，小伙伴！' },
    ],
  },
  bounce: {
    id: 'bounce', speaker: 'player', phase: 'start',
    variants: [
      { id: 'let', en: 'Let me bounce the ball.', zh: '我来拍拍皮球。' },
      { id: 'will', en: "I'll bounce the ball.", zh: '我拍一下皮球！' },
    ],
  },
  read: {
    id: 'read', speaker: 'player', phase: 'start',
    variants: [
      { id: 'story', en: 'I want to read this story.', zh: '我想读这个故事。' },
      { id: 'book', en: "Let's read the storybook.", zh: '我们一起读故事书吧。' },
    ],
  },
  next_page: {
    id: 'next_page', speaker: 'player', phase: 'start',
    variants: [
      { id: 'turn', en: "Let's turn the page.", zh: '我们翻到下一页吧。' },
      { id: 'next', en: "I'd like to read the next page.", zh: '我想看下一页。' },
    ],
  },
  prev_page: {
    id: 'prev_page', speaker: 'player', phase: 'start',
    variants: [
      { id: 'back', en: "Let's go back a page.", zh: '我们翻回上一页看看。' },
      { id: 'again', en: 'I want to read that page again.', zh: '我想再读一遍那一页。' },
    ],
  },
  stack: {
    id: 'stack', speaker: 'player', phase: 'start',
    variants: [
      { id: 'blocks', en: "Let's stack the blocks.", zh: '我们一起搭积木吧。' },
      { id: 'top', en: "I'll put one block on top of another.", zh: '我把一块积木叠在另一块上面。' },
    ],
  },
  count_blocks: {
    id: 'count_blocks', speaker: 'player', phase: 'start',
    variants: [
      { id: 'count', en: "Let's count the blocks.", zh: '我们来数一数积木吧。' },
      { id: 'many', en: 'How many blocks are there?', zh: '这里一共有几块积木呢？' },
    ],
  },
  pet_pat: {
    id: 'pet_pat', speaker: 'player', phase: 'start',
    variants: [
      { id: 'pat', en: 'Let me pat you.', zh: '我轻轻摸摸你。' },
      { id: 'stroke', en: "I'd like to stroke your fur.", zh: '我想顺顺你的毛。' },
    ],
  },
  pet_brush: {
    id: 'pet_brush', speaker: 'player', phase: 'start',
    variants: [
      { id: 'fur', en: 'Let me brush your fur.', zh: '我帮你梳梳毛。' },
      { id: 'time', en: "It's time to brush you.", zh: '该给你梳毛啦。' },
    ],
  },
  pet_dress: {
    id: 'pet_dress', speaker: 'player', phase: 'start',
    variants: [
      { id: 'put', en: "Let's put on your accessory.", zh: '我们戴上可爱的小饰品吧。' },
      { id: 'dress', en: "I'd like to dress you up.", zh: '我想把你打扮得美美的。' },
    ],
  },
  pet_undress: {
    id: 'pet_undress', speaker: 'player', phase: 'start',
    variants: [
      { id: 'take', en: 'Let me take your accessory off.', zh: '我帮你把饰品取下来。' },
      { id: 'off', en: "Let's take it off.", zh: '我们把它摘下来吧。' },
    ],
  },
  pet_wish: {
    id: 'pet_wish', speaker: 'player', phase: 'start',
    variants: [
      { id: 'what', en: 'What would you like?', zh: '你想要什么呀？' },
      { id: 'tell', en: 'Tell me what you need.', zh: '告诉我你需要什么吧。' },
    ],
  },
  chase: {
    id: 'chase', speaker: 'player', phase: 'start',
    variants: [
      { id: 'can', en: 'Can you catch the light?', zh: '你能追到小光点吗？' },
      { id: 'lets', en: "Let's chase the light.", zh: '我们来追光点玩吧！' },
    ],
  },
  give: {
    id: 'give', speaker: 'player', phase: 'start',
    variants: [
      { id: 'will', en: "I'll give you the toy.", zh: '我把玩具送给你。' },
      { id: 'here', en: 'Here is your toy.', zh: '这是给你的小玩具。' },
    ],
  },
  call_pet: {
    id: 'call_pet', speaker: 'player', phase: 'start',
    variants: [
      { id: 'come', en: 'Come here, little friend!', zh: '过来呀，小伙伴！' },
      { id: 'over', en: "I'd like you to come over.", zh: '我想请你过来玩。' },
    ],
  },
  sing: {
    id: 'sing', speaker: 'player', phase: 'start',
    variants: [
      { id: 'song', en: "I'd like to sing a song.", zh: '我想唱一首歌。' },
      { id: 'together', en: "Let's sing together.", zh: '我们一起唱歌吧！' },
    ],
  },
  dance: {
    id: 'dance', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to dance.', zh: '我想跳支舞！' },
      { id: 'together', en: "Let's dance together!", zh: '我们一起跳舞吧！' },
    ],
  },
  wave: {
    id: 'wave', speaker: 'player', phase: 'start',
    variants: [
      { id: 'nice', en: "Hello! It's nice to see you.", zh: '你好呀！很高兴见到你。' },
      { id: 'wave', en: 'Let me wave hello.', zh: '我挥挥手打个招呼！' },
    ],
  },
  jump: {
    id: 'jump', speaker: 'player', phase: 'start',
    variants: [
      { id: 'going', en: "I'm going to jump.", zh: '我要跳起来啦！' },
      { id: 'up', en: "Let's jump up and down.", zh: '我们一起蹦蹦跳跳吧！' },
    ],
  },
  sit_floor: {
    id: 'sit_floor', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: 'I want to sit on the floor.', zh: '我想坐在地板上。' },
      { id: 'here', en: 'Let me sit down here.', zh: '我就坐在这儿休息一下。' },
    ],
  },
  lie_floor: {
    id: 'lie_floor', speaker: 'player', phase: 'start',
    variants: [
      { id: 'want', en: "I'd like to lie down.", zh: '我想躺下来放松一下。' },
      { id: 'here', en: 'Let me lie down here.', zh: '我躺在这里歇一会儿。' },
    ],
  },
  give_bow: {
    id: 'give_bow', speaker: 'player', phase: 'start',
    variants: [
      { id: 'here', en: 'Here is your pink bow.', zh: '这是给你的粉色蝴蝶结。' },
      { id: 'will', en: "I'll give you the bow.", zh: '我把蝴蝶结送给你。' },
    ],
  },
  give_flower: {
    id: 'give_flower', speaker: 'player', phase: 'start',
    variants: [
      { id: 'here', en: 'Here is a flower for you.', zh: '送你一朵小花。' },
      { id: 'like', en: "I'd like to give you a flower.", zh: '我想送你一朵花。' },
    ],
  },
  give_bear: {
    id: 'give_bear', speaker: 'player', phase: 'start',
    variants: [
      { id: 'here', en: "Here's your teddy bear.", zh: '这是给你的毛绒熊。' },
      { id: 'will', en: "I'll give you the teddy bear.", zh: '我把毛绒熊递给你。' },
    ],
  },
  select_recipe: {
    id: 'select_recipe', speaker: 'player', phase: 'start',
    variants: [
      { id: 'choose', en: "Let's choose a recipe.", zh: '我们来选一道菜谱吧。' },
      { id: 'shall', en: 'What shall we cook?', zh: '我们今天做什么菜呢？' },
    ],
  },
  stir: {
    id: 'stir', speaker: 'player', phase: 'start',
    variants: [
      { id: 'stir', en: "I'll stir it.", zh: '我来搅拌一下。' },
      { id: 'mix', en: "Let's mix it together.", zh: '我们把它搅拌均匀吧。' },
    ],
  },
  finish_cook: {
    id: 'finish_cook', speaker: 'player', phase: 'result',
    variants: [
      { id: 'ready', en: 'Our food is ready.', zh: '我们的美食做好啦！' },
      { id: 'done', en: "We're finished cooking.", zh: '大餐完成啦！' },
    ],
  },
  pet_eat: {
    id: 'pet_eat', speaker: 'pet', phase: 'result',
    variants: [
      { id: 'like', en: 'I like this food.', zh: '我好喜欢这个美食！' },
      { id: 'thank', en: 'Thank you for the food!', zh: '谢谢你给我吃好吃的！' },
    ],
  },
  unreachable: {
    id: 'unreachable', speaker: 'player', phase: 'result',
    variants: [
      { id: 'cant', en: "I can't reach it.", zh: '我过不去那里哦。' },
      { id: 'get', en: "I can't get to it.", zh: '那边被挡住过不去啦。' },
    ],
  },
  try_another_spot: {
    id: 'try_another_spot', speaker: 'player', phase: 'result',
    variants: [
      { id: 'lets', en: "Let's try another spot.", zh: '我们换个地方试试吧。' },
      { id: 'else', en: "I'll try somewhere else.", zh: '我放到别的地方试试。' },
    ],
  },
  box_full: {
    id: 'box_full', speaker: 'player', phase: 'result',
    variants: [
      { id: 'full', en: 'The box is full.', zh: '箱子已经装满啦。' },
      { id: 'room', en: "There's no room in the box.", zh: '箱子里放不下更多啦。' },
    ],
  },
  empty_fridge: {
    id: 'empty_fridge', speaker: 'player', phase: 'result',
    variants: [
      { id: 'empty', en: 'The fridge is empty.', zh: '冰箱现在空空的哦。' },
      { id: 'shop', en: "Let's buy some food at the supermarket.", zh: '我们去星光超市买点新鲜食材吧！' },
    ],
  },
  empty_table: {
    id: 'empty_table', speaker: 'player', phase: 'result',
    variants: [
      { id: 'empty', en: 'The dining table is empty.', zh: '餐桌上现在还没有菜哦。' },
      { id: 'cook', en: "Let's cook something delicious first.", zh: '我们先去灶台做道美味料理吧！' },
    ],
  },
  // ───────── 星光超市动作句组（§16.2） ─────────
  sm_enter: {
    id: 'sm_enter', speaker: 'player', phase: 'start',
    variants: [
      { id: 'inside', en: "Let's go inside.", zh: '我们进去逛逛吧。' },
      { id: 'shop', en: 'I want to go shopping.', zh: '我想来逛超市买东西。' },
    ],
  },
  sm_take_cart: {
    id: 'sm_take_cart', speaker: 'player', phase: 'start',
    variants: [
      { id: 'get', en: 'Let me get a shopping cart.', zh: '我推一辆购物车吧。' },
      { id: 'need', en: 'I need a cart.', zh: '我需要一辆购物车。' },
      { id: 'take', en: "I'll take a shopping cart.", zh: '我去借一辆购物车。' },
      { id: 'bag-cart', en: "I'll put my bag in the cart and push it.", zh: '我把手提包放进车篮，顺手推车！' },
    ],
  },
  sm_return_cart: {
    id: 'sm_return_cart', speaker: 'player', phase: 'start',
    variants: [
      { id: 'put', en: "I'll put the cart back.", zh: '我把购物车放回原位。' },
      { id: 'return', en: 'Let me return the shopping cart.', zh: '我把购物车归还吧。' },
    ],
  },
  sm_view_cart: {
    id: 'sm_view_cart', speaker: 'player', phase: 'start',
    variants: [
      { id: 'see', en: "Let's see what's in the cart.", zh: '我们看看购物车里有什么。' },
      { id: 'check', en: 'I want to check my cart.', zh: '我想检查一下购物车。' },
    ],
  },
  sm_add_cart: {
    id: 'sm_add_cart', speaker: 'player', phase: 'result',
    variants: [
      { id: 'put', en: "I'll put it in my cart.", zh: '我把它放进购物车啦。' },
      { id: 'add', en: 'Let me add it to my cart.', zh: '我来把它加入购物车。' },
    ],
  },
  sm_return_item: {
    id: 'sm_return_item', speaker: 'player', phase: 'result',
    variants: [
      { id: 'back', en: "I'll put it back.", zh: '我把它放回货架。' },
      { id: 'shelf', en: 'Let me return it to the shelf.', zh: '我把它归还到货架上。' },
    ],
  },
  sm_browse_produce: {
    id: 'sm_browse_produce', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: "Let's look at the fruit and vegetables.", zh: '我们看看新鲜水果和蔬菜吧。' },
      { id: 'buy', en: "I'd like to buy some fruit.", zh: '我想买一些水果。' },
    ],
  },
  sm_browse_meat: {
    id: 'sm_browse_meat', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: 'Let me look at the meat and eggs.', zh: '我看看肉类和鸡蛋吧。' },
      { id: 'fridge', en: "I want to see what's in the fridge.", zh: '我想看看冷柜里有什么。' },
    ],
  },
  sm_browse_seafood: {
    id: 'sm_browse_seafood', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: "Let's look at the seafood.", zh: '我们看看海鲜冰柜吧。' },
      { id: 'fish', en: "I'd like to buy some fish.", zh: '我想买一些鲜鱼。' },
    ],
  },
  sm_browse_dairy: {
    id: 'sm_browse_dairy', speaker: 'player', phase: 'start',
    variants: [
      { id: 'drink', en: "I'd like a drink.", zh: '我想买瓶饮品。' },
      { id: 'dairy', en: 'Let me see the milk and cheese.', zh: '我看看牛奶和奶酪。' },
    ],
  },
  sm_browse_decor: {
    id: 'sm_browse_decor', speaker: 'player', phase: 'start',
    variants: [
      { id: 'decor', en: 'I want to decorate my room.', zh: '我想装饰我的秘密小屋。' },
      { id: 'choose', en: "Let's choose some furniture.", zh: '我们来挑几件家居吧。' },
    ],
  },
  sm_check_price: {
    id: 'sm_check_price', speaker: 'player', phase: 'start',
    variants: [
      { id: 'what', en: "What's the price?", zh: '这个多少钱呀？' },
      { id: 'cost', en: 'I want to know how much it costs.', zh: '我想看看它的价格。' },
    ],
  },
  sm_checkout: {
    id: 'sm_checkout', speaker: 'player', phase: 'start',
    variants: [
      { id: 'pay', en: "I'd like to pay, please.", zh: '你好，我想结账付款。' },
      { id: 'ready', en: "I'm ready to check out.", zh: '我准备好结账啦。' },
    ],
  },
  sm_scan: {
    id: 'sm_scan', speaker: 'player', phase: 'start',
    variants: [
      { id: 'let', en: 'Let me scan this item.', zh: '我来扫一下这件商品。' },
      { id: 'now', en: "I'll scan it now.", zh: '我现在扫码啦。' },
    ],
  },
  sm_total: {
    id: 'sm_total', speaker: 'player', phase: 'start',
    variants: [
      { id: 'add', en: "Let's add up the prices.", zh: '我们来算算总价吧。' },
      { id: 'find', en: 'I want to find the total.', zh: '我想算出一共多少钱。' },
    ],
  },
  sm_pay_money: {
    id: 'sm_pay_money', speaker: 'player', phase: 'start',
    variants: [
      { id: 'here', en: "Here's my money.", zh: '这是我付的钱。' },
      { id: 'now', en: "I'd like to pay now.", zh: '我现在付款啦。' },
    ],
  },
  sm_give_change: {
    id: 'sm_give_change', speaker: 'player', phase: 'result',
    variants: [
      { id: 'here', en: 'Here is your change.', zh: '这是找给您的零钱。' },
      { id: 'let', en: 'Let me give you your change.', zh: '我来把零钱找给您。' },
    ],
  },
  sm_leo_greet: {
    id: 'sm_leo_greet', speaker: 'npc', phase: 'greet',
    variants: [
      { id: 'help', en: 'Hello, how can I help you?', zh: '你好呀，有什么我可以帮你的吗？' },
      { id: 'welcome', en: 'Welcome to Star Supermarket!', zh: '欢迎来到星光超市！', clipId: 'st-sm-welcome' },
    ],
  },
  sm_npc_greet: {
    id: 'sm_npc_greet', speaker: 'npc', phase: 'greet',
    variants: [
      { id: 'good', en: 'Good to see you!', zh: '很高兴在超市遇到你！' },
      { id: 'fresh', en: 'Everything looks so fresh today.', zh: '今天的蔬果看起来好新鲜呀。' },
    ],
  },
  sm_npc_thank: {
    id: 'sm_npc_thank', speaker: 'npc', phase: 'result',
    variants: [
      { id: 'help', en: 'Thank you for your help.', zh: '谢谢你的帮忙！' },
      { id: 'helping', en: 'Thanks for helping me.', zh: '太感谢你帮我挑好啦！' },
    ],
  },
  sm_pick_more: {
    id: 'sm_pick_more', speaker: 'npc', phase: 'result',
    variants: [
      { id: 'missing', en: 'We still need a few more items.', zh: '清单里还有商品没拿齐哦。' },
      { id: 'check', en: "Let's check the shopping list first.", zh: '我们先核对一下购物单吧。' },
    ],
  },
  sm_leave_unpaid: {
    id: 'sm_leave_unpaid', speaker: 'system', phase: 'result',
    variants: [
      { id: 'items', en: 'You still have items in your cart.', zh: '你的购物车里还有未结账的商品哦。' },
      { id: 'pay', en: "Let's check out or put them back first.", zh: '先去收银台结账，或把商品放回货架吧。' },
    ],
  },
  sm_cart_empty: {
    id: 'sm_cart_empty', speaker: 'player', phase: 'result',
    variants: [
      { id: 'empty', en: 'My shopping cart is empty.', zh: '我的购物车还是空的呢。' },
      { id: 'pick', en: "Let's pick some items from the shelves.", zh: '我们先去货架挑点商品吧。' },
    ],
  },
  sm_home_delivery: {
    id: 'sm_home_delivery', speaker: 'npc', phase: 'result',
    variants: [
      { id: 'deliver', en: 'We will deliver this to your home.', zh: '结账后我们会把家居送到你的秘密小屋哦！' },
      { id: 'choice', en: 'That will look lovely in your room.', zh: '这件放在你的小屋里一定很好看！' },
    ],
  },
  sm_work_start: {
    id: 'sm_work_start', speaker: 'npc', phase: 'greet',
    variants: [
      { id: 'help', en: "Let's help our next customer.", zh: '我们一起来接待下一位顾客吧！' },
      { id: 'ready', en: 'Welcome to work at the supermarket!', zh: '欢迎来星光超市当小小理货员！' },
    ],
  },
  sm_work_done: {
    id: 'sm_work_done', speaker: 'npc', phase: 'result',
    variants: [
      { id: 'great', en: 'Great job helping at the supermarket!', zh: '你在超市帮大忙啦，干得真棒！' },
      { id: 'salary', en: 'Here is your helper reward.', zh: '这是给小小理货员的工钱奖励！' },
    ],
  },
  sm_order_ready: {
    id: 'sm_order_ready', speaker: 'player', phase: 'result',
    variants: [
      { id: 'ready', en: 'All items are ready for checkout.', zh: '清单商品都备齐啦，去收银台结账吧！' },
      { id: 'counter', en: "Let's go to the checkout counter now.", zh: '现在去收银台扫码结账吧！' },
    ],
  },
  sm_customer_arrived: {
    id: 'sm_customer_arrived', speaker: 'npc', phase: 'greet',
    variants: [
      { id: 'buy', en: 'Hello! I would like to buy some food.', zh: '你好呀！我想买一些新鲜食材。' },
      { id: 'find', en: 'Can you help me find these items?', zh: '你能帮我找一下这些商品吗？' },
    ],
  },
  sm_put_back_leave: {
    id: 'sm_put_back_leave', speaker: 'player', phase: 'result',
    variants: [
      { id: 'back', en: "I'll put everything back on the shelves.", zh: '我把商品都放回货架啦。' },
      { id: 'next', en: 'See you next time at the supermarket!', zh: '下次再来星光超市逛逛吧！' },
    ],
  },
  // Doc 38 V2–V5：浴缸放水、随身背包与超市单向通道/三工种/餐饮卫生间语音组
  bath_water_on: {
    id: 'bath_water_on', speaker: 'player', phase: 'start',
    variants: [
      { id: 'turn-on', en: "I'll turn on the bath water.", zh: '我来打开浴缸龙头放水。' },
      { id: 'fill', en: "Let's fill the bathtub.", zh: '我们把浴缸放满温水吧。' },
    ],
  },
  bath_water_off: {
    id: 'bath_water_off', speaker: 'player', phase: 'start',
    variants: [
      { id: 'turn-off', en: "I'll turn off the water now.", zh: '我现在把水龙头关掉。' },
      { id: 'full', en: 'The bathtub is full now.', zh: '浴缸放满水啦，自动停水！' },
    ],
  },
  bag_backpack: {
    id: 'bag_backpack', speaker: 'player', phase: 'start',
    variants: [
      { id: 'mine', en: 'This is my backpack.', zh: '这是我的双肩包。' },
      { id: 'put', en: "I'll put this in my bag.", zh: '我把这件放进包里。' },
    ],
  },
  bag_full: {
    id: 'bag_full', speaker: 'player', phase: 'result',
    variants: [
      { id: 'full', en: 'My bag is full.', zh: '我的包装满啦。' },
      { id: 'free-hand', en: 'I need a free hand.', zh: '我需要空出一只手。' },
    ],
  },
  // Doc 40：服饰与实体装备动作句组（双肩包、拎包、玄关挂包、左右手换手、手持物）
  wear_backpack: {
    id: 'wear_backpack', speaker: 'player', phase: 'start',
    variants: [
      { id: 'wearing', en: "I'm wearing my backpack.", zh: '我背上双肩包啦！' },
      { id: 'ready', en: 'My backpack is ready to go!', zh: '双肩包背好啦，出发吧！' },
    ],
  },
  carry_bag: {
    id: 'carry_bag', speaker: 'player', phase: 'start',
    variants: [
      { id: 'have', en: 'I have my bag.', zh: '我拎起包包啦！' },
      { id: 'carry', en: "I'll carry this bag with me.", zh: '我带上这个包包。' },
    ],
  },
  hang_bag: {
    id: 'hang_bag', speaker: 'player', phase: 'start',
    variants: [
      { id: 'hang', en: "I'll hang my bag right here.", zh: '我把包包挂在这里。' },
      { id: 'down', en: 'Let me put this down.', zh: '我先把包放下来。' },
    ],
  },
  swap_hand_left: {
    id: 'swap_hand_left', speaker: 'player', phase: 'start',
    variants: [
      { id: 'left', en: 'Carry in my left hand!', zh: '换到左手拿着！' },
      { id: 'switch-left', en: "I'll hold it in my left hand.", zh: '我用左手拿着吧。' },
    ],
  },
  swap_hand_right: {
    id: 'swap_hand_right', speaker: 'player', phase: 'start',
    variants: [
      { id: 'right', en: 'Carry in my right hand!', zh: '换到右手拿着！' },
      { id: 'switch-right', en: "I'll hold it in my right hand.", zh: '我用右手拿着吧。' },
    ],
  },
  umbrella_take: {
    id: 'umbrella_take', speaker: 'player', phase: 'start',
    variants: [
      { id: 'first', en: "I'll take my umbrella.", zh: '我带上雨伞。' },
      { id: 'second', en: "I've got my umbrella!", zh: '我拿到伞啦！' },
    ],
  },
  umbrella_open: {
    id: 'umbrella_open', speaker: 'player', phase: 'start',
    variants: [
      { id: 'first', en: "I'm opening my umbrella.", zh: '我来撑开伞。' },
      { id: 'second', en: "My umbrella is open!", zh: '伞撑开啦！' },
    ],
  },
  umbrella_close: {
    id: 'umbrella_close', speaker: 'player', phase: 'start',
    variants: [
      { id: 'first', en: "I'll close my umbrella.", zh: '我要收伞了。' },
      { id: 'second', en: "My umbrella is folded up.", zh: '伞收好啦。' },
    ],
  },
  umbrella_return: {
    id: 'umbrella_return', speaker: 'player', phase: 'start',
    variants: [
      { id: 'first', en: "I'll put the umbrella back.", zh: '我把伞放回去。' },
      { id: 'second', en: "Back on the rack it goes!", zh: '放回伞架啦！' },
    ],
  },
  hold_handheld: {
    id: 'hold_handheld', speaker: 'player', phase: 'start',
    variants: [
      { id: 'look', en: 'Look what I have!', zh: '看我拿在手里的是什么！' },
      { id: 'hold', en: "I'll hold this in my hand.", zh: '我把它拿在手里！' },
    ],
  },
  sm_enter_gate: {
    id: 'sm_enter_gate', speaker: 'player', phase: 'start',
    variants: [
      { id: 'enter', en: "Let's go into the shopping area.", zh: '我们过入口闸进购物区吧！' },
      { id: 'no-reverse', en: 'Please go to the checkout to leave.', zh: '请沿着收银通道离开超市哦。' },
    ],
  },
  sm_checkout_empty: {
    id: 'sm_checkout_empty', speaker: 'npc', phase: 'result',
    variants: [
      { id: 'pass', en: 'No unpaid items. You may go through!', zh: '没有未付款商品，可以通行啦！' },
      { id: 'pay-first', en: 'Please pay at the checkout first.', zh: '请先在收银台结账哦。' },
    ],
  },
  sm_hire: {
    id: 'sm_hire', speaker: 'npc', phase: 'greet',
    variants: [
      { id: 'welcome', en: 'Welcome to the team! Here is your uniform.', zh: '欢迎加入团队！这是你的工作制服。' },
      { id: 'quit', en: 'Thank you for your help today!', zh: '谢谢你今天的帮忙，下班快乐！' },
    ],
  },
  sm_restock_job: {
    id: 'sm_restock_job', speaker: 'npc', phase: 'start',
    variants: [
      { id: 'need', en: 'The shelf needs more stock from the storage room.', zh: '货架快空了，去仓库取货补一下吧！' },
      { id: 'place', en: "I'll put these items neatly on the shelf.", zh: '我把商品整齐地补到货架上。' },
    ],
  },
  sm_cashier_job: {
    id: 'sm_cashier_job', speaker: 'player', phase: 'start',
    variants: [
      { id: 'next', en: 'Next customer, please! Let me scan your groceries.', zh: '下一位顾客请来这边，我来帮您扫码！' },
      { id: 'change', en: 'Here is your change. Thank you for shopping with us!', zh: '这是您的找零，欢迎下次光临！' },
    ],
  },
  sm_staff_only: {
    id: 'sm_staff_only', speaker: 'system', phase: 'result',
    variants: [
      { id: 'staff', en: 'This area is for staff only.', zh: '这里是员工仓库，入职后才能进入哦。' },
      { id: 'park', en: "I'll park my cart here for a moment.", zh: '我先把购物车停在停车位一会儿。' },
    ],
  },
  sm_water_restroom: {
    id: 'sm_water_restroom', speaker: 'player', phase: 'start',
    variants: [
      { id: 'water', en: "I'd like a cup of fresh water.", zh: '我来接一杯饮水机的清水。' },
      { id: 'guide', en: "Let's read the town guide.", zh: '我们翻开星语小镇居民手册看看吧！' },
    ],
  },
};

/** 29 种超市商品的自然英语计数单位表（保留原 14 种，新增 14 种按量词/包装单位避免错误 +s，第 29 款面粉按袋计量同 rice） */
const LEGACY_14_SKUS = new Set([
  'apple', 'carrot', 'tomato', 'strawberry', 'banana',
  'egg', 'sausage', 'chicken', 'fish', 'shrimp', 'dried_fish',
  'milk', 'cheese', 'orange_juice',
]);

export const SUPERMARKET_SKU_UNITS = {
  apple: { singular: 'one apple', plural: (n) => `${n} apples`, unitEn: 'apple' },
  carrot: { singular: 'one carrot', plural: (n) => `${n} carrots`, unitEn: 'carrot' },
  tomato: { singular: 'one tomato', plural: (n) => `${n} tomatoes`, unitEn: 'tomato' },
  strawberry: { singular: 'one strawberry', plural: (n) => `${n} strawberries`, unitEn: 'strawberry' },
  banana: { singular: 'one banana', plural: (n) => `${n} bananas`, unitEn: 'banana' },
  egg: { singular: 'one egg', plural: (n) => `${n} eggs`, unitEn: 'egg' },
  sausage: { singular: 'one sausage', plural: (n) => `${n} sausages`, unitEn: 'sausage' },
  chicken: { singular: 'one pack of chicken', plural: (n) => `${n} packs of chicken`, unitEn: 'pack of chicken' },
  fish: { singular: 'one fish', plural: (n) => `${n} fish`, unitEn: 'fish' },
  shrimp: { singular: 'one shrimp', plural: (n) => `${n} shrimp`, unitEn: 'shrimp' },
  dried_fish: { singular: 'one pack of dried fish', plural: (n) => `${n} packs of dried fish`, unitEn: 'pack of dried fish' },
  milk: { singular: 'one carton of milk', plural: (n) => `${n} cartons of milk`, unitEn: 'carton of milk' },
  cheese: { singular: 'one piece of cheese', plural: (n) => `${n} pieces of cheese`, unitEn: 'piece of cheese' },
  orange_juice: { singular: 'one bottle of orange juice', plural: (n) => `${n} bottles of orange juice`, unitEn: 'bottle of orange juice' },
  pear: { singular: 'one pear', plural: (n) => `${n} pears`, unitEn: 'pear' },
  grape: { singular: 'one bunch of grapes', plural: (n) => `${n} bunches of grapes`, unitEn: 'bunch of grapes' },
  cucumber: { singular: 'one cucumber', plural: (n) => `${n} cucumbers`, unitEn: 'cucumber' },
  potato: { singular: 'one potato', plural: (n) => `${n} potatoes`, unitEn: 'potato' },
  broccoli: { singular: 'one head of broccoli', plural: (n) => `${n} heads of broccoli`, unitEn: 'head of broccoli' },
  pork: { singular: 'one pack of pork', plural: (n) => `${n} packs of pork`, unitEn: 'pack of pork' },
  beef: { singular: 'one pack of beef', plural: (n) => `${n} packs of beef`, unitEn: 'pack of beef' },
  salmon: { singular: 'one pack of salmon', plural: (n) => `${n} packs of salmon`, unitEn: 'pack of salmon' },
  crab: { singular: 'one crab', plural: (n) => `${n} crabs`, unitEn: 'crab' },
  yogurt: { singular: 'one cup of yogurt', plural: (n) => `${n} cups of yogurt`, unitEn: 'cup of yogurt' },
  bottled_water: { singular: 'one bottle of water', plural: (n) => `${n} bottles of water`, unitEn: 'bottle of water' },
  bread: { singular: 'one loaf of bread', plural: (n) => `${n} loaves of bread`, unitEn: 'loaf of bread' },
  rice: { singular: 'one bag of rice', plural: (n) => `${n} bags of rice`, unitEn: 'bag of rice' },
  noodles: { singular: 'one pack of noodles', plural: (n) => `${n} packs of noodles`, unitEn: 'pack of noodles' },
  flour: { singular: 'one bag of flour', plural: (n) => `${n} bags of flour`, unitEn: 'bag of flour' },
};

const NUMBER_WORDS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** 返回合法的自然英语数量名词短语，如 two apples / three cartons of milk / two fish */
export function formatSkuQuantityPhrase(skuId, qty) {
  const n = Math.max(1, Math.min(5, Math.round(qty)));
  const spec = SUPERMARKET_SKU_UNITS[skuId];
  if (!spec) return `${NUMBER_WORDS[n] ?? String(n)} ${skuId}`;
  if (n === 1) return spec.singular;
  const word = NUMBER_WORDS[n] ?? String(n);
  return spec.plural(word);
}

/** 生成单品合法英语请求句（1..5 份，2 种语法变体，绝不组合爆炸） */
export function formatSkuRequestVariants(skuId, qty) {
  const phrase = formatSkuQuantityPhrase(skuId, qty);
  return [
    { id: 'like', en: `I'd like ${phrase}.`, zh: `我想要${qty}份。` },
    { id: 'please', en: `Can I have ${phrase}, please?`, zh: `请给我${qty}份好吗？` },
  ];
}

/** 价格完整英语报读（2..9 币，供超市 14 生鲜 SKU 价格签使用） */
export function formatCoinPriceVariants(coins) {
  const word = NUMBER_WORDS[coins] ?? String(coins);
  const unit = coins === 1 ? 'coin' : 'coins';
  return [
    { id: 'costs', en: `It costs ${word} ${unit}.`, zh: `价格是 ${coins} 个星光币。` },
    { id: 'price', en: `The price is ${word} ${unit}.`, zh: `售价 ${coins} 币。` },
  ];
}

/** §14.1 表 A — 全部 64 件家具的目标能力与动作顺序唯一映射 */
export const HOME_FURNITURE_ACTION_MAP = {
  tv_console: { kind: 'decorative', actions: ['inspect'] },
  dog_toy_basket: { kind: 'decorative', actions: ['inspect'] },
  floor_lamp: { kind: 'lamp', actions: ['light_on', 'light_off'] },
  bed: { kind: 'bed', actions: ['sleep', 'wake', 'sit', 'stand', 'cover', 'uncover', 'pillow', 'place'] },
  table: { kind: 'table', actions: ['tea_set', 'tea_clear', 'place', 'pick'] },
  rug: { kind: 'decorative', actions: ['inspect'] },
  lamp: { kind: 'lamp', actions: ['light_on', 'light_off'] },
  wardrobe: { kind: 'wardrobe', actions: ['open', 'close', 'try_on', 'remove_wear', 'more'] },
  sofa: { kind: 'seat', actions: ['sit', 'stand'] },
  bookshelf: { kind: 'bookshelf', actions: ['read_book', 'place', 'pick'] },
  painting: { kind: 'decorative', actions: ['inspect'] },
  clock: { kind: 'clock', actions: ['tell_time', 'replay', 'tea_time'] },
  wallshelf: { kind: 'surface', actions: ['place', 'pick'] },
  teddy: { kind: 'decorative', actions: ['inspect'] },
  plant: { kind: 'decorative', actions: ['inspect'] },
  vanity: { kind: 'vanity', actions: ['mirror', 'try_on', 'open', 'close', 'more'] },
  toybox: { kind: 'toybox', actions: ['open', 'close', 'take_out', 'put_in', 'games', 'more'] },
  petbed: { kind: 'pet_bed', actions: ['pet_sleep', 'pet_wake'] },
  nightlight: { kind: 'lamp', actions: ['light_on', 'light_off'] },
  teaset: { kind: 'teaset', actions: ['tea_set', 'tea_clear'] },
  flower: { kind: 'decorative', actions: ['inspect'] },
  musicbox: { kind: 'musicbox', actions: ['music_play', 'music_stop'] },
  mirror: { kind: 'mirror', actions: ['mirror', 'twirl'] },
  dresser: { kind: 'container', actions: ['open', 'close', 'take_out', 'put_in'] },
  cushion: { kind: 'decorative', actions: ['inspect'] },
  counter: { kind: 'surface', actions: ['place', 'pick'] },
  btable: { kind: 'surface', actions: ['place', 'pick'] },
  sign: { kind: 'decorative', actions: ['inspect'] },
  menu: { kind: 'decorative', actions: ['inspect'] },
  displayshelf: { kind: 'surface', actions: ['place', 'pick'] },
  oven: { kind: 'stove', actions: ['cook', 'more'] },
  flower_stand: { kind: 'flower_stand', actions: ['bloom', 'fold'] },
  star_tent: { kind: 'tent', actions: ['light_on', 'light_off', 'sit', 'stand'] },
  pet_tub: { kind: 'pet_tub', actions: ['pet_bath', 'pet_bath_end', 'bubbles_on', 'bubbles_off'] },
  dessert_case: { kind: 'lamp', actions: ['light_on', 'light_off'] },
  rainbow_desk: { kind: 'surface', actions: ['place', 'pick'] },
  cloud_chair: { kind: 'seat', actions: ['sit', 'stand'] },
  shell_lamp: { kind: 'lamp', actions: ['light_on', 'light_off'] },
  candy_rug: { kind: 'decorative', actions: ['inspect'] },
  bunny_rack: { kind: 'decorative', actions: ['inspect'] },
  star_curtain: { kind: 'curtain', actions: ['curtain_open', 'curtain_close'] },
  vanity_stool: { kind: 'seat', actions: ['sit', 'stand'] },
  pink_fridge: { kind: 'fridge', actions: ['open', 'close', 'take_food', 'more'] },
  toy_phone: { kind: 'decorative', actions: ['inspect'] },
  toy_kitchen: { kind: 'stove', actions: ['cook', 'more'] },
  photo_wall: { kind: 'photo_wall', actions: ['view_photo', 'more'] },
  butterfly_mobile: { kind: 'decorative', actions: ['inspect'] },
  rainbow_window: { kind: 'decorative', actions: ['inspect'] },
  gift_box: { kind: 'container', actions: ['open', 'close'] },
  flower_light: { kind: 'lamp', actions: ['light_on', 'light_off'] },
  moon_sofa: { kind: 'seat', actions: ['sit', 'stand'] },
  paw_bowl: { kind: 'pet_bowl', actions: ['pet_feed'] },
  pet_fountain: { kind: 'pet_fountain', actions: ['pet_drink'] },
  yarn_basket: { kind: 'pet_toy', actions: ['pet_play'] },
  cat_tree: { kind: 'pet_climb', actions: ['pet_climb'] },
  bunny_slide: { kind: 'pet_slide', actions: ['pet_slide'] },
  dog_cushion: { kind: 'pet_bed', actions: ['pet_sleep', 'pet_wake'] },
  duck_nest: { kind: 'pet_bed', actions: ['pet_sleep', 'pet_wake'] },
  pet_mirror: { kind: 'pet_mirror', actions: ['mirror_pet'] },
  toy_tunnel: { kind: 'pet_hide', actions: ['pet_hide'] },
  rainbow_register: { kind: 'container', actions: ['open', 'close'] },
  cup_rack: { kind: 'surface', actions: ['place', 'pick'] },
  cookie_jar: { kind: 'decorative', actions: ['inspect'] },
  menu_board: { kind: 'decorative', actions: ['inspect'] },
  berry_table: { kind: 'table', actions: ['tea_set', 'tea_clear', 'place', 'pick'] },
  dessert_cart: { kind: 'surface', actions: ['place', 'pick'] },
  balloon_stand: { kind: 'decorative', actions: ['inspect'] },
  bouquet_rack: { kind: 'flower_stand', actions: ['bloom', 'fold'] },
};

/** 缺失对象的独立英语名词补充（补齐 Doormat / Curtains / Shopping cart / Produce stand 等） */
export const EXTRA_OBJECT_NOUNS = [
  { key: 'umbrella-rack', en: 'Umbrella Rack', zh: '雨伞架', tier: 1 },
  { key: 'umbrella', en: 'Umbrella', zh: '雨伞', tier: 1 },
  { key: 'shoe-cabinet', en: 'Shoe Cabinet', zh: '鞋柜', tier: 1 },
  { key: 'doormat', en: 'Doormat', zh: '欢迎地垫', tier: 1 },
  { key: 'curtains', en: 'Curtains', zh: '窗帘', tier: 1 },
  { key: 'nightstand', en: 'Nightstand', zh: '床头柜', tier: 1 },
  { key: 'person', en: 'Person', zh: '主角', tier: 1 },
  // 50 号：院子
  { key: 'garden-auto-door', en: 'Automatic Door', zh: '自动门', tier: 1 },
  { key: 'garden-pool', en: 'Swimming Pool', zh: '泳池', tier: 1 },
  { key: 'garden-pet-house', en: 'Pet House', zh: '宠物小屋', tier: 1 },
  { key: 'garden-bench', en: 'Bench', zh: '长椅', tier: 1 },
  { key: 'swing', en: 'Swing', zh: '秋千', tier: 1 },
  { key: 'white-bunny', en: 'White Bunny', zh: '小白兔玩偶', tier: 1 },
  { key: 'garden-wish-fountain', en: 'Wish Fountain', zh: '许愿池', tier: 1 },
  { key: 'garden-shady-tree', en: 'Shady Tree', zh: '大树', tier: 1 },
  { key: 'garden-blossom-tree', en: 'Blossom Tree', zh: '花树', tier: 1 },
  { key: 'garden-pet-mat', en: 'Pet Mat', zh: '宠物垫', tier: 1 },
  { key: 'garden-flower-bed', en: 'Flower Bed', zh: '花坛', tier: 1 },
  { key: 'bag-rack', en: 'Bag Rack', zh: '玄关挂包架', tier: 1 },
  { key: 'handbag', en: 'Handbag', zh: '手提包', tier: 1 },
  { key: 'large-handbag', en: 'Large Handbag', zh: '大手提包', tier: 1 },
  { key: 'canvas-tote', en: 'Canvas Tote', zh: '帆布包', tier: 1 },
  { key: 'shopping-bag', en: 'Shopping Bag', zh: '环保购物袋', tier: 1 },
  { key: 'backpack', en: 'Backpack', zh: '双肩包', tier: 1 },
  { key: 'large-backpack', en: 'Large Backpack', zh: '大双肩包', tier: 1 },
  { key: 'heart-bag', en: 'Heart Bag', zh: '爱心小拎包', tier: 1 },
  { key: 'star-bag', en: 'Star Bag', zh: '星星小包', tier: 1 },
  { key: 'bunny-bag', en: 'Bunny Bag', zh: '小兔手提包', tier: 1 },
  { key: 'ribbon-bag', en: 'Ribbon Bag', zh: '蝴蝶结小包', tier: 1 },
  { key: 'shopping-cart', en: 'Shopping cart', zh: '购物车', tier: 2 },
  { key: 'cart-rack', en: 'Cart rack', zh: '购物车停放位', tier: 2 },
  { key: 'produce-stand', en: 'Produce stand', zh: '蔬果展台', tier: 2 },
  { key: 'meat-fridge', en: 'Meat display fridge', zh: '肉蛋冷柜', tier: 2 },
  { key: 'seafood-freezer', en: 'Seafood freezer', zh: '海鲜冰柜', tier: 2 },
  { key: 'drinks-fridge', en: 'Drinks fridge', zh: '乳品饮料冰箱', tier: 2 },
  { key: 'home-decor-display', en: 'Home decor display', zh: '家居展台', tier: 2 },
  { key: 'price-tag', en: 'Price tag', zh: '价格牌', tier: 2 },
  { key: 'checkout-counter', en: 'Checkout counter', zh: '收银台', tier: 2 },
  { key: 'cash-register', en: 'Cash register', zh: '收银机', tier: 2 },
  { key: 'receipt', en: 'Receipt', zh: '购物小票', tier: 2 },
];

/**
 * 变体轮换器（§9）：
 * - 首次启动该动作组优先播变体 0（最简短直观）；
 * - 后续每次新成功启动走无连续重复轮换（shuffle bag），遍历完所有变体再开启下一轮；
 * - 切页、菜单重绘、重听、取消绝不消耗游标；
 * - 支持低龄模式（firstOnly = true 时始终播变体 0）。
 */
export class SpeechVariantRotator {
  constructor(rng = Math.random) {
    this.rng = rng;
    /** @type {Map<string, { started: boolean; bag: number[]; lastIndex: number }>} */
    this.state = new Map();
    /** @type {{ groupId: string; variant: SpeechVariant } | null} */
    this.lastPlayed = null;
  }

  /** @param {string} groupId @param {{ firstOnly?: boolean }} [opts] */
  next(groupId, opts = {}) {
    return this.nextVariant(groupId, ACTION_SPEECH_GROUPS[groupId]?.variants, opts);
  }

  /** One stable key per semantic set. A dialogue can pair its response to the selected prompt.
   * @param {string} groupId @param {readonly SpeechVariant[] | undefined} variants @param {{ firstOnly?: boolean }} [opts] */
  nextVariant(groupId, variants, opts = {}) {
    if (!variants?.length) return null;
    const count = variants.length;
    if (opts.firstOnly || count === 1) {
      const variant = variants[0];
      this.lastPlayed = { groupId, variant };
      return variant;
    }

    let entry = this.state.get(groupId);
    if (!entry) {
      entry = { started: false, bag: [], lastIndex: -1 };
      this.state.set(groupId, entry);
    }

    let pickIdx = 0;
    if (!entry.started) {
      entry.started = true;
      pickIdx = 0;
      // 其余变体洗入本轮袋子
      const rest = [];
      for (let i = 1; i < count; i++) rest.push(i);
      this.shuffleInPlace(rest);
      entry.bag = rest;
    } else {
      if (entry.bag.length === 0) {
        const fresh = [];
        for (let i = 0; i < count; i++) fresh.push(i);
        this.shuffleInPlace(fresh);
        // 防止跨轮边界连续重复同一条变体
        if (fresh.length > 1 && fresh[0] === entry.lastIndex) {
          const swap = fresh[0];
          fresh[0] = fresh[1];
          fresh[1] = swap;
        }
        entry.bag = fresh;
      }
      pickIdx = entry.bag.shift();
    }

    entry.lastIndex = pickIdx;
    const variant = variants[pickIdx];
    this.lastPlayed = { groupId, variant };
    return variant;
  }

  /** 查看当前默认/上次播出的变体，不推进游标 */
  peekLast() {
    return this.lastPlayed;
  }

  shuffleInPlace(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1)) % (i + 1);
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  }
}

/**
 * 在语音目录中登记全部统一小屋动作句组与对象名词（供 voice/home.mjs 调用）：
 * - 变体 0 与小屋名词登记为 tier: 1；变体 1/2 登记为 tier: 2（分层预加载，不拖慢首屏）；
 * - 不强制覆盖历史物理 clipId，已有完全相同的句型由 registry 自动复用零冲突。
 */
export function registerUnifiedHomeSpeech(r) {
  const scope = r.scope('home', 'actions');
  for (const noun of EXTRA_OBJECT_NOUNS) {
    if (noun.tier === 1) {
      scope.name(`noun-${noun.key}`, noun.en, { category: 'room', tier: 1 });
    }
  }
  for (const [groupId, group] of Object.entries(ACTION_SPEECH_GROUPS)) {
    if (groupId.startsWith('sm_') || group.nounTemplate) continue;
    const safeGroup = groupId.replace(/_/g, '-');
    group.variants.forEach((v, idx) => {
      const tier = idx === 0 ? 1 : 2;
      scope.say(`${safeGroup}-${v.id}`, v.en, { category: 'room', tier });
    });
  }
}

/**
 * 在语音目录中登记星光超市统一动作句组、对象名词、价格句与 14 SKU 1–5 合法数量请求句（供 voice/townShops.mjs 调用）：
 * - 全部登记为 tier: 2（进入超市或后台按需懒加载缓存）。
 */
export function registerUnifiedMarketSpeech(r) {
  const scope = r.scope('shop', 'market-v3');
  for (const noun of EXTRA_OBJECT_NOUNS) {
    if (noun.tier === 2) {
      scope.name(`noun-${noun.key}`, noun.en, { category: 'town-shops', tier: 2 });
    }
  }
  for (const [groupId, group] of Object.entries(ACTION_SPEECH_GROUPS)) {
    if (!groupId.startsWith('sm_')) continue;
    const safeGroup = groupId.replace(/_/g, '-');
    group.variants.forEach((v) => {
      scope.say(`${safeGroup}-${v.id}`, v.en, { category: 'town-shops', tier: 2, ...(v.clipId ? { id: v.clipId } : {}) });
    });
  }
  // 原 14 种食材 × 1..5 数量 × 2 语法变体完整保留；新增 14 种只登记自然单数名与单位短语，避免组合爆炸（§9.2）
  for (const skuId of Object.keys(SUPERMARKET_SKU_UNITS)) {
    const safeSku = skuId.replace(/_/g, '-');
    if (LEGACY_14_SKUS.has(skuId)) {
      for (let qty = 1; qty <= 5; qty++) {
        for (const v of formatSkuRequestVariants(skuId, qty)) {
          scope.say(`req-${safeSku}-${qty}-${v.id}`, v.en, { category: 'town-shops', tier: 2 });
        }
      }
    } else {
      const unitDef = SUPERMARKET_SKU_UNITS[skuId];
      scope.say(`sku-new-${safeSku}`, unitDef.singular, { category: 'town-shops', tier: 2 });
      // 43 号 H24 补缺：打工工单真的会点这些商品（1–3 份），「I'd like two pears.」这类请求句也要读得出来。
      // 原来只登记了单数名词短语，工单里新商品的每一句都退到了设备自带语音。
      for (let qty = 1; qty <= 3; qty++) {
        for (const v of formatSkuRequestVariants(skuId, qty)) {
          scope.say(`req-${safeSku}-${qty}-${v.id}`, v.en, { category: 'town-shops', tier: 2 });
        }
      }
    }
  }
  // 生鲜价格完整句（2..9 币，覆盖 14 SKU 当前全部定价）
  for (let coins = 2; coins <= 9; coins++) {
    for (const v of formatCoinPriceVariants(coins)) {
      scope.say(`price-${coins}-${v.id}`, v.en, { category: 'town-shops', tier: 2 });
    }
  }
}
