/**
 * 48 号：公交语音的中文提示语与逻辑语音 id 助手（纯数据 / 纯函数）。
 * 英文固定对白登记在 game-client/src/core/voice/bus.mjs（逻辑语音 id = town-bus-<key>），这里只放中文副标题和取 id 的小函数，
 * 让场景、界面和测试用同一个 key 说同一句话。
 */
import type { BusStopId } from './busContracts';

export type BusStopKey = 'magic' | 'market' | 'plaza' | 'bank' | 'park' | 'home-e' | 'home-s' | 'company';

export const BUS_STOP_KEYS: Readonly<Record<BusStopId, BusStopKey>> = {
  bus_magic: 'magic',
  bus_market: 'market',
  bus_plaza: 'plaza',
  bus_bank: 'bank',
  bus_park: 'park',
  bus_home_e: 'home-e',
  bus_home_s: 'home-s',
  bus_company: 'company',
};

export const BUS_STOP_ZH: Readonly<Record<BusStopId, string>> = {
  bus_magic: '魔法街',
  bus_market: '超市',
  bus_plaza: '中央广场',
  bus_bank: '银行',
  bus_park: '公园',
  bus_home_e: '东部住宅',
  bus_home_s: '南部住宅',
  bus_company: '公交公司',
};

const BUS_ROUTE_ZH: Readonly<Record<'1' | '2', string>> = { '1': '生活环线', '2': '居民通勤' };

/** 固定句子的中文（key 与 voice/bus.mjs 里的 key 一一对应） */
const LINE_ZH: Readonly<Record<string, string>> = {
  'where-to': '你想去哪里？',
  'choose-line': '你想坐哪一路车？',
  'wait-here': '请在这里等车。',
  'bus-coming': '车来啦！',
  'bus-here': '车到站啦！',
  'doors-open': '车门打开。',
  'doors-close': '车门关闭，请注意安全。',
  'get-on': '请上车。',
  'all-aboard': '大家都上车啦！',
  'pay-cash': '付现金。',
  'pay-card': '刷公交卡。',
  'fare-cash': '单程票 3 币。',
  'card-empty': '公交卡里没有次数了。',
  'card-none': '你还没有公交卡，可以去公交公司办一张。',
  'card-lots': '公交卡里还有很多次数。',
  paid: '谢谢你！祝你乘车愉快！',
  'find-a-seat': '找个座位坐稳扶好！',
  'dest-reached': '到站啦！',
  'get-off': '请在这里下车。',
  'missed-auto': '到站啦，我来帮你下车。',
  'stay-on': '先别下车，下一站也可以下。',
  'follow-on': '跟车视角已打开。',
  'follow-off': '跟车视角已关闭。',
  'service-closed': '公交车都回家休息啦，早上 7 点再发车。',
  'bus-full': '这辆车坐满了，请等下一班。',
  'no-money': '坐公交车要 3 币哦。',
  offline: '公交卡需要联网，请稍后再试。',
  'last-stop': '终点站到了，请全部下车。',
  'ride-done': '到啦，祝你今天开心！',
  'driver-start': '启动公交车。',
  'driver-stop': '靠站停车。',
  'driver-open': '打开车门。',
  'driver-close': '关闭车门。',
  'driver-go': '出发啦！',
  'driver-late': '我来慢慢减速，在车站停稳。',
  'driver-door-block': '请先关好车门。',
  'driver-way-blocked': '等前面的路空出来再走。',
  'driver-moving': '车停稳了才能操作哦。',
  'driver-yield': '正在等前面的路空出来。',
  'driver-loop-done': '跑完一整圈啦，开得真好！',
  'driver-hands-over': '现在你是司机啦。',
  'driver-back': '司机叔叔来接班啦，谢谢你！',
  'clerk-welcome': '欢迎来到星光公交公司！',
  'clerk-hire': '你现在是售票员啦。',
  'clerk-quit': '你已经不当售票员了。',
  'clerk-order': '有顾客在柜台前等着。',
  'clerk-correct': '答对了！这是你的票。',
  'clerk-wrong': '哎呀，我们再数一遍硬币吧。',
  'clerk-wage': '工资到账啦，谢谢你！',
  'clerk-shift-done': '这一班全部完成啦，干得好！',
  'noun-stop': '公交站',
  'noun-route-board': '线路牌',
  'noun-shelter': '候车亭',
  'noun-ticket-counter': '售票柜台',
  'noun-card-display': '公交卡',
  'noun-timetable': '时刻表',
  'noun-dispatch-board': '调度板',
  'noun-staff-locker': '员工储物柜',
  'noun-waiting-bench': '等候长椅',
  'noun-depot': '公交车库',
  'noun-ride': '乘车',
  'noun-building': '星光公交公司',
};

/** 全部固定对白和名词的 key（和 voice/bus.mjs 一一对应；单测据此逐条核对语音目录） */
export const BUS_LINE_KEYS: readonly string[] = Object.keys(LINE_ZH);

/** 逻辑语音 id：town-bus-<key> */
export function busSpeechId(key: string): string {
  return `town-bus-${key}`;
}

/** 一句固定对白的中文；没登记的 key 返回空串（英文由语音目录给出） */
export function busSpeechZh(key: string): string {
  return LINE_ZH[key] ?? '';
}

/** 站名：魔法街 / 超市 / … */
export function busStopSpeech(stopId: BusStopId): { speechId: string; zh: string } {
  return { speechId: busSpeechId(`stop-${BUS_STOP_KEYS[stopId]}`), zh: BUS_STOP_ZH[stopId] };
}

export function busNextStopSpeech(stopId: BusStopId): { speechId: string; zh: string } {
  return { speechId: busSpeechId(`next-stop-${BUS_STOP_KEYS[stopId]}`), zh: `下一站，${BUS_STOP_ZH[stopId]}。` };
}

export function busArrivingSpeech(stopId: BusStopId): { speechId: string; zh: string } {
  return { speechId: busSpeechId(`arriving-${BUS_STOP_KEYS[stopId]}`), zh: `到站，${BUS_STOP_ZH[stopId]}。` };
}

export function busThisStopSpeech(stopId: BusStopId): { speechId: string; zh: string } {
  return { speechId: busSpeechId(`this-stop-${BUS_STOP_KEYS[stopId]}`), zh: `这一站是${BUS_STOP_ZH[stopId]}。` };
}

export function busLineHereSpeech(route: '1' | '2'): { speechId: string; zh: string } {
  return { speechId: busSpeechId(`line-here-${route}`), zh: `${BUS_ROUTE_ZH[route]}在这里停靠。` };
}

/** 卡里还剩几次：1–20 逐条报数，0 提示去充值，更多只说「很多」 */
export function busRidesLeftSpeech(rides: number): { speechId: string; zh: string } {
  if (rides <= 0) return { speechId: busSpeechId('card-empty'), zh: LINE_ZH['card-empty'] };
  if (rides > 20) return { speechId: busSpeechId('card-lots'), zh: LINE_ZH['card-lots'] };
  return { speechId: busSpeechId(`rides-left-${rides}`), zh: `公交卡里还剩 ${rides} 次。` };
}
