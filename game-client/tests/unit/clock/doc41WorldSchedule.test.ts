/**
 * 41 号 §5 / §10–§12：统一现实时钟、昼夜灯光、营业表与 25 位实名居民的全天日程。
 * 全部用注入的时间（UTC 毫秒 → 小镇当地 Asia/Shanghai），不需要真的等到某个时刻。
 */
import { describe, expect, it, beforeAll, vi } from 'vitest';
import {
  commandShop,
  isShopOpenAt,
  isShopOpenAtInstant,
  localDateTime,
  minutesUntilNextOpen,
  parseMinuteOfDay,
  shopHoursSpan,
  SHOP_HOURS,
  type ShopId,
} from '../../../../shared/clock/worldSchedule';
import { HUMAN_NPC_IDS } from '../../../src/core/actor/humanNpcs';
import { APARTMENT_STAGGER_SEC, compileResidentTimelines, isAtHomeLeg, placementAt, PORTAL_FADE_SEC, type NpcPlacement, type NpcTimeline } from '../../../src/core/scene/actor/npcRuntime';
import { BANK_VISITORS, DUTY_BANK, DUTY_MARKET, RESIDENT_SCHEDULES, type VisitorTemplate } from '../../../src/core/scene/actor/npcSchedules';
import { homeUnitOf } from '../../../src/core/scene/town/townHomes';
import { NPC_PORTALS, anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import {
  computeLighting,
  LATE_NIGHT_DARKNESS,
  lightingKey,
  localDaySeconds,
  NIGHT_DARKNESS,
  parseDevClockParam,
  WorldClockService,
} from '../../../src/core/scene/clock/worldClock';
import { parseVisitorId, RESIDENT_IDS, visitorId, worldNpcs, WorldNpcService, type LeaseRequest } from '../../../src/ui/scene/actor/worldNpcs';
import { YieldGate } from '../../../src/ui/scene/actor/npcProjection';
import { residentStatus } from '../../../src/ui/scene/actor/residentStatus';

/** 小镇当地 2026-12-09（周三）某一分钟的 UTC 毫秒 */
const at = (minute: number, dayOffset = 0): number => Date.UTC(2026, 11, 9 + dayOffset, 0, minute) - 8 * 3600_000;
/** 小镇当地 2026-12-09 当日第 sec 秒的 UTC 毫秒（sec 可超过 86400 表示次日） */
const atSec = (tSec: number): number => Date.UTC(2026, 11, 9, 0, 0, 0, tSec) - 8 * 3600_000;
const hhmm = (tSec: number): string => {
  const s = Math.max(0, Math.floor(tSec));
  return `${String(Math.floor(s / 3600) % 24).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
// 43 号 A4：25 位居民两遍编译（同门进屋排队只取决于同门的日程；整镇一起编与单独预热同一位是同一份时间线）
const timelines: Map<string, NpcTimeline> = compileResidentTimelines(RESIDENT_SCHEDULES);
const place = (npcId: string, tSec: number): NpcPlacement => placementAt(timelines.get(npcId)!, tSec);

describe('41 号：共享营业表（前后端同一份规则）', () => {
  it('超市 08:00–21:00、银行 09:00–19:00，逐分钟穷举 1440 分钟；时间条件统一为 [start,end)', () => {
    for (let minute = 0; minute < 1440; minute++) {
      expect(isShopOpenAt('supermarket', minute)).toBe(minute >= 480 && minute < 1260);
      expect(isShopOpenAt('bank', minute)).toBe(minute >= 540 && minute < 1140);
    }
    expect(minutesUntilNextOpen('supermarket', 21 * 60 + 30)).toBe(630);
    expect(minutesUntilNextOpen('supermarket', 7 * 60)).toBe(60);
    expect(minutesUntilNextOpen('bank', 12 * 60)).toBe(0);
    expect(isShopOpenAtInstant('supermarket', at(7 * 60 + 59))).toBe(false);
    expect(isShopOpenAtInstant('supermarket', at(8 * 60))).toBe(true);
    expect(isShopOpenAtInstant('supermarket', at(21 * 60))).toBe(false);
    expect(shopHoursSpan('supermarket')).toBe(780);
    expect(shopHoursSpan('bank')).toBe(600);
  });

  it('当地日期、星期与分钟数交给 Intl 处理；开发时钟参数只认合法的 HH:mm', () => {
    const local = localDateTime(at(0));
    expect(local.dateKey).toBe('2026-12-09');
    expect(local.weekday).toBe(3);
    expect(local.minuteOfDay).toBe(0);
    // 当地 23:59 是 UTC 15:59；跨午夜换日
    expect(localDateTime(at(23 * 60 + 59)).minuteOfDay).toBe(1439);
    expect(localDateTime(at(0, 1)).dateKey).toBe('2026-12-10');
    expect(parseMinuteOfDay('19:05')).toBe(1145);
    expect(parseMinuteOfDay('24:10')).toBeNull();
    expect(parseMinuteOfDay('7:5')).toBeNull();
  });

  it('打烊后只拦「新业务」：银行四类、超市接单 / 补单 / 买包与超市结账；其它命令不受营业表限制', () => {
    for (const kind of ['bank_exchange', 'bank_deposit', 'bank_withdraw_deposit', 'bank_claim_interest']) {
      expect(commandShop(kind)).toBe('bank');
    }
    for (const kind of ['issue_market_work_task', 'complete_market_work', 'buy_bag']) {
      expect(commandShop(kind)).toBe('supermarket');
    }
    expect(commandShop('checkout_purchase', 'supermarket')).toBe('supermarket');
    expect(commandShop('checkout_purchase', 'bakery')).toBeNull();
    for (const kind of ['equip_bag', 'move_bag', 'inventory_transfer', 'consume_item', 'piggy_deposit', 'equip_wallet']) {
      expect(commandShop(kind)).toBeNull();
    }
  });
});

describe('41 号 §5.2.1：昼夜与路灯按当地分钟计算，午夜不重置路灯', () => {
  it('05:59 深夜灯全亮 → 06:00 关灯 → 07:00 白天', () => {
    expect(computeLighting(5 * 60 + 59).streetLamp).toBe(1);
    expect(computeLighting(6 * 60).phase).toBe('dawn');
    expect(computeLighting(6 * 60).streetLamp).toBe(0);
    expect(computeLighting(7 * 60).phase).toBe('day');
    expect(computeLighting(7 * 60).darkness).toBe(0);
    expect(computeLighting(12 * 60).interior).toBe(0);
  });

  it('17:59 仍是白天 → 18:00 开始点亮并渐强 → 19:00 全亮', () => {
    expect(computeLighting(17 * 60 + 59).streetLamp).toBe(0);
    expect(computeLighting(18 * 60).phase).toBe('dusk');
    expect(computeLighting(18 * 60).streetLamp).toBe(0);
    expect(computeLighting(18 * 60 + 30).streetLamp).toBeCloseTo(0.5, 5);
    expect(computeLighting(19 * 60).phase).toBe('night');
    expect(computeLighting(19 * 60).streetLamp).toBe(1);
    expect(computeLighting(19 * 60).darkness).toBeCloseTo(NIGHT_DARKNESS, 5);
  });

  it('23:59 → 00:00 与 04:30 路灯持续全亮，深夜只是更安静；窗灯 22:00 后部分熄灭', () => {
    expect(computeLighting(23 * 60 + 59).streetLamp).toBe(1);
    const midnight = computeLighting(0);
    expect(midnight.phase).toBe('late_night');
    expect(midnight.streetLamp).toBe(1);
    expect(midnight.darkness).toBeCloseTo(LATE_NIGHT_DARKNESS, 5);
    expect(computeLighting(4 * 60 + 30).streetLamp).toBe(1);
    expect(computeLighting(4 * 60 + 30).homeWindow).toBeCloseTo(0.35, 5);
    expect(computeLighting(20 * 60).homeWindow).toBe(1);
    expect(computeLighting(22 * 60).homeWindow).toBeCloseTo(0.35, 5);
  });

  it('灯光状态只在跨过量化边界时变化：黄昏每 3 分钟才需要写一次 DOM', () => {
    expect(lightingKey(10 * 60)).toBe(lightingKey(10 * 60 + 29));
    expect(lightingKey(5 * 60 + 57)).not.toBe(lightingKey(6 * 60));
    expect(lightingKey(17 * 60 + 57)).not.toBe(lightingKey(18 * 60));
    expect(lightingKey(23 * 60 + 58)).not.toBe(lightingKey(0));
    expect(lightingKey(18 * 60)).not.toBe(lightingKey(18 * 60 + 3));
    // 午夜不是路灯边界：00:00 前后灯都是亮的
    const before = computeLighting(1439);
    const after = computeLighting(0);
    expect(after.streetLamp).toBe(before.streetLamp);
    expect(after.phase).not.toBe(before.phase);
  });

  it('统一现实时钟：服务器时间锚点 + 单调时钟；开发时钟优先且只认合法参数', () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const clock = new WorldClockService();
      expect(clock.source).toBe('device');
      const anchor = at(10 * 60);
      clock.calibrate(anchor);
      expect(clock.source).toBe('server');
      expect(clock.now()).toBe(anchor);
      vi.advanceTimersByTime(1000);
      expect(clock.now()).toBe(anchor + 1000);
      // 本机系统时间被改动不影响估算
      vi.setSystemTime(anchor + 3600_000);
      expect(clock.now()).toBe(anchor + 1000);
      clock.setDevClock(19 * 60 + 5);
      expect(clock.devClockActive).toBe(true);
      expect(localDaySeconds(clock.now()).seconds / 60).toBeGreaterThanOrEqual(19 * 60 + 5);
      expect(localDaySeconds(clock.now()).seconds / 60).toBeLessThan(19 * 60 + 6);
      clock.setDevClock(null);
      expect(clock.devClockActive).toBe(false);
      expect(parseDevClockParam('25:00')).toBeNull();
      expect(parseDevClockParam('08:00')).toBe(480);
    } finally {
      vi.useRealTimers();
    }
  });

  it('时钟不倒退：乱序到达的旧服务器时间不会被采纳（43 号 R09）', () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      const clock = new WorldClockService();
      const anchor = at(10 * 60);
      clock.calibrate(anchor + 5000);
      expect(clock.now()).toBe(anchor + 5000);
      vi.advanceTimersByTime(1000);
      // 迟到的旧响应（服务器时间比已采纳的锚点还早）：不采纳，时间不往回拨
      clock.calibrate(anchor);
      expect(clock.now()).toBe(anchor + 6000);
      expect(clock.lastAnchoredServerMs()).toBe(anchor + 5000);
      // 更新的响应：正常校准
      clock.calibrate(anchor + 60_000);
      expect(clock.now()).toBe(anchor + 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('当地当日秒数是连续的：23:59:59.500 与 00:00.000 分属两天', () => {
    const lateNight = localDaySeconds(at(23 * 60 + 59) + 500);
    expect(lateNight.seconds).toBeCloseTo(23 * 3600 + 59 * 60 + 0.5, 3);
    const midnight = localDaySeconds(at(0, 1));
    expect(midnight.seconds).toBe(0);
    expect(midnight.dayKey).toBe('2026-12-10');
  });
});

/** 公寓各户从家里出门那一段的到站顺延秒数（43 号 §14.2：出门按单元号错峰 +0/3/…/15 秒，第一站到达时刻顺延同样秒数）；其余条目为 0 */
function leaveHomeStagger(schedule: (typeof RESIDENT_SCHEDULES)[number], timeline: NpcTimeline, legs: readonly NpcTimeline['legs'][number][]): number {
  const before = timeline.legs[timeline.legs.indexOf(legs[0]) - 1];
  return isAtHomeLeg(before) ? (APARTMENT_STAGGER_SEC[schedule.homeUnitNo ?? ''] ?? 0) : 0;
}

describe('41 号 §10–§12：25 位实名居民的全天日程', () => {
  it('25 人与人类名录一致；全部能编译出无告警的时间线；整天 [00:00,24:00) 首尾相接没有空档', () => {
    expect(RESIDENT_SCHEDULES).toHaveLength(25);
    expect(new Set(RESIDENT_IDS).size).toBe(25);
    expect([...RESIDENT_IDS].sort()).toEqual([...HUMAN_NPC_IDS].sort());
    for (const [npcId, timeline] of timelines) {
      expect(timeline.warnings, `${npcId}: ${timeline.warnings.join(' | ')}`).toEqual([]);
      expect(timeline.legs[0].start, `${npcId} day start`).toBe(0);
      expect(timeline.legs[timeline.legs.length - 1].end, `${npcId} day end`).toBe(86400);
      for (let i = 1; i < timeline.legs.length; i++) {
        const prev = timeline.legs[i - 1];
        const cur = timeline.legs[i];
        expect(prev.end, `${npcId} 第 ${i} 段 ${prev.kind}→${cur.kind} 相接`).toBeCloseTo(cur.start, 6);
        expect(cur.end, `${npcId} 第 ${i} 段 ${cur.kind} 时长`).toBeGreaterThanOrEqual(cur.start);
      }
    }
    // 43 号 A4：每天出门、回家都走自己那扇住宅门（townHomes），零点人在家里
    for (const s of RESIDENT_SCHEDULES) {
      expect(s.homeExit, `${s.npcId} 的住宅门`).toBe(homeUnitOf(s.npcId)?.doorAnchorId);
      expect(anchorPoint('town', s.homeExit), `${s.npcId} homeExit`).not.toBeNull();
      expect(place(s.npcId, 0).kind, `${s.npcId} 零点在家`).toBe('offstage');
      expect(isAtHomeLeg(place(s.npcId, 0).leg), `${s.npcId} 零点在家`).toBe(true);
    }
  });

  it('每段日程都在表里的时刻到位：按真实路程提前出发，不占用整个小时', () => {
    for (const schedule of RESIDENT_SCHEDULES) {
      const timeline = timelines.get(schedule.npcId)!;
      for (const entry of schedule.entries) {
        const legs = timeline.legs.filter((l) => l.entryId === entry.id);
        expect(legs.length, `${schedule.npcId}.${entry.id} 有行动段`).toBeGreaterThan(0);
        if (entry.departAt) {
          // 43 号 §5.4：回家 / 午休条目的表定时刻是动身时刻，到门时刻 = 动身 + 实际路程（住宅更远，同样不超过 10 分钟）
          const departure = entry.start * 60 + leaveHomeStagger(schedule, timeline, legs);
          expect(legs[0].start, `${schedule.npcId}.${entry.id} 动身时刻`).toBeCloseTo(departure, 1);
          const ride = (legs[legs.length - 1].start - departure) / 60;
          expect(ride, `${schedule.npcId}.${entry.id} 回家路程`).toBeGreaterThanOrEqual(0);
          expect(ride, `${schedule.npcId}.${entry.id} 回家路程`).toBeLessThan(10);
          continue;
        }
        // 43 号 §14.2：公寓各户出门按单元号错峰，第一站到达时刻顺延同样秒数（只有从家里出门的那一段）
        const target = entry.start * 60 + leaveHomeStagger(schedule, timeline, legs);
        const before = legs.filter((l) => l.start < target - 1e-6);
        const lastBefore = before[before.length - 1];
        if (lastBefore) expect(lastBefore.end, `${schedule.npcId}.${entry.id} 路上耗时 ${((target - legs[0].start) / 60).toFixed(1)} 分钟`).toBeCloseTo(target, 1);
        else expect(legs[0].start, `${schedule.npcId}.${entry.id} 原地开始`).toBeCloseTo(target, 1);
        // 路程是几十秒量级：提前出发时间不超过 10 分钟
        expect((target - legs[0].start) / 60, `${schedule.npcId}.${entry.id} 提前出发`).toBeLessThan(10);
      }
    }
  });

  it('74 A10：全部 25 人每个日程边界前后各 1 秒及全天每 5 分钟抽样，外层段互不重叠、腿归属一致且零未登记锚点引用', () => {
    let checkedPoints = 0;
    const sampleAt = (id: string, timeline: NpcTimeline, t: number): number => {
      const p = place(id, t);
      checkedPoints += 1;
      expect(Number.isFinite(p.x) && Number.isFinite(p.y), `${id}@${t} 坐标有限`).toBe(true);
      if (p.kind !== 'offstage') expect(p.mapId, `${id}@${t} 有地图归属`).not.toBeNull();
      // 所属 leg 与 legIndex 指向同一条腿（idleCircuit 抽样时腿与索引来自子回路时间线）
      const ownerLegs = p.circuitKey ? timeline.idleCircuit?.timeline.legs : timeline.legs;
      expect(ownerLegs?.[p.legIndex], `${id}@${t} legIndex 与所属腿一致`).toBe(p.leg);
      if (!p.circuitKey) {
        expect(t, `${id}@${t} 落在所属腿时间范围内`).toBeGreaterThanOrEqual(p.leg.start - 1e-6);
        expect(t, `${id}@${t} 不晚于所属腿结束`).toBeLessThanOrEqual(p.leg.end + 1e-6);
      }
      const anchorId = (p.leg as { at?: { anchorId?: string | null } }).at?.anchorId;
      if (anchorId && p.mapId && p.kind === 'act') {
        expect(anchorPoint(p.mapId, anchorId), `${id}@${t} 活动锚点 ${anchorId} 已登记`).not.toBeNull();
      }
      let outerIdx = 0;
      for (let i = timeline.legs.length - 1; i >= 0; i--) {
        if (timeline.legs[i]!.start <= t + 1e-6) { outerIdx = i; break; }
      }
      return outerIdx;
    };
    for (const id of RESIDENT_IDS) {
      const timeline = timelines.get(id)!;
      // 外层时间线段首尾相接、互不重叠：任一时刻至多处于一段，不存在双位置
      for (let i = 0; i + 1 < timeline.legs.length; i++) {
        expect(timeline.legs[i]!.end, `${id} 第 ${i} 段不与下一段重叠`).toBeLessThanOrEqual(timeline.legs[i + 1]!.start + 1e-6);
      }
      const boundaries = [...new Set(timeline.legs.flatMap((l) => [l.start, l.end]).filter((s) => s > 0 && s < 86400))].sort((a, b) => a - b);
      expect(boundaries.length, `${id} 存在日程边界`).toBeGreaterThan(0);
      for (const b of boundaries) {
        const iMinus = sampleAt(id, timeline, Math.max(0, b - 1));
        const iZero = sampleAt(id, timeline, b);
        const iPlus = sampleAt(id, timeline, Math.min(86400, b + 1));
        expect(iZero, `${id}@${b} 外层段索引单调`).toBeGreaterThanOrEqual(iMinus);
        expect(iPlus, `${id}@${b} 外层段索引单调`).toBeGreaterThanOrEqual(iZero);
      }
      for (let t = 0; t < 86400; t += 300) sampleAt(id, timeline, t);
    }
    expect(checkedPoints).toBeGreaterThan(25 * 288);
  });

  it('实名居民任一时刻只在一张地图的一个位置；凌晨与深夜全部在家（不克隆、不重影）', () => {
    for (let t = 0; t < 86400; t += 20) {
      const occupied = new Map<string, string[]>();
      for (const id of RESIDENT_IDS) {
        const p = place(id, t);
        if (p.kind === 'offstage') {
          expect(p.mapId).toBeNull();
          continue;
        }
        expect(p.mapId).not.toBeNull();
        occupied.set(p.mapId!, [...(occupied.get(p.mapId!) ?? []), id]);
      }
      // 43 号 A4：最晚 21:00 动身回家、路程不超过 10 分钟（上一条用例逐条断言），所以 22:00 起全部在家
      if (t < 7 * 3600 || t >= 22 * 3600) expect(occupied.size, `${hhmm(t)} 应全部在家`).toBe(0);
    }
    for (const id of RESIDENT_IDS) expect(isAtHomeLeg(place(id, 22 * 3600).leg), `${id} 22:00 已到家`).toBe(true);
  });

  it('营业：超市 08:00–21:00、银行 09:00–19:00 职员全程在店；打烊后离店', () => {
    expect(DUTY_MARKET.from).toBe(SHOP_HOURS.supermarket.openMinute);
    expect(DUTY_MARKET.to).toBe(SHOP_HOURS.supermarket.closeMinute);
    expect(DUTY_BANK.from).toBe(SHOP_HOURS.bank.openMinute);
    expect(DUTY_BANK.to).toBe(SHOP_HOURS.bank.closeMinute);
    const staff: Array<[string, string]> = [
      ['leo', 'supermarket'], ['sam', 'supermarket'], ['mia', 'supermarket'],
      ['owen', 'bank'], ['grace', 'bank'], ['david', 'bank'],
    ];
    for (const [id, shop] of staff) {
      const hours = SHOP_HOURS[shop as ShopId];
      const duty = RESIDENT_SCHEDULES.find((s) => s.npcId === id)!.duty!;
      expect(duty.mapId).toBe(shop);
      for (let minute = hours.openMinute; minute < hours.closeMinute; minute++) {
        expect(place(id, minute * 60 + 30).mapId, `${id} ${hhmm(minute * 60)} 应在 ${shop}`).toBe(shop);
      }
      for (let minute = hours.closeMinute + 15; minute < 1440 + hours.openMinute - 20; minute++) {
        expect(place(id, (minute % 1440) * 60 + 30).mapId, `${id} ${hhmm(minute * 60)} 不应在 ${shop}`).not.toBe(shop);
      }
      // 开店前 10 分钟已经在店内准备开门；07:00 前都还没出门
      // （43 号 §14.2：住公寓的职员出门按单元号错峰，到岗时刻顺延同样的几秒）
      const stagger = APARTMENT_STAGGER_SEC[RESIDENT_SCHEDULES.find((s) => s.npcId === id)!.homeUnitNo ?? ''] ?? 0;
      expect(place(id, hours.openMinute * 60 - 600 + stagger).mapId, `${id} 开门前到岗`).toBe(shop);
      expect(place(id, 6 * 3600 + 1800).kind, `${id} 06:30 还没出门`).toBe('offstage');
    }
    // 老板白天始终在店内，不去广场散步
    for (let minute = 8 * 60; minute < 21 * 60; minute++) expect(place('leo', minute * 60).mapId).toBe('supermarket');
  });

  it('柜员轮休错开：营业时间每分钟至少一位在柜台；两段轮休之间至少留 5 分钟', () => {
    const posts: Record<string, string> = { grace: 'b_teller_work_1', david: 'b_teller_work_2' };
    const onPost = (id: string, t: number): boolean => {
      const p = place(id, t);
      return p.kind === 'act' && p.activity === 'work' && p.leg.kind === 'act' && p.leg.at.anchorId === posts[id];
    };
    for (let t = 9 * 3600 + 30; t < 19 * 3600; t += 60) {
      expect(onPost('grace', t) || onPost('david', t), `${hhmm(t)} 至少一位柜员在柜台`).toBe(true);
    }
    const intervals: Array<[number, number, string]> = [];
    for (const id of ['grace', 'david']) {
      let start: number | null = null;
      // 18:59 起两人按班表动身离场（19:00 到出口），不计入轮休
      for (let t = 9 * 3600; t < 18 * 3600 + 59 * 60; t += 1) {
        const on = onPost(id, t);
        if (!on && start === null) start = t;
        if (on && start !== null) {
          intervals.push([start, t, id]);
          start = null;
        }
      }
      if (start !== null) intervals.push([start, 18 * 3600 + 59 * 60, id]);
    }
    // 每人两次轮休（午间、下午），互不重叠
    intervals.sort((a, b) => a[0] - b[0]);
    expect(intervals.map((i) => i[2])).toEqual(['grace', 'david', 'grace', 'david']);
    for (let i = 1; i < intervals.length; i++) {
      expect(intervals[i][0] - intervals[i - 1][1], `${hhmm(intervals[i - 1][1])} → ${hhmm(intervals[i][0])} 轮休缓冲`).toBeGreaterThanOrEqual(300);
    }
    // 轮休在店内进行，不出店门
    expect(place('grace', 12 * 3600 + 600).mapId).toBe('bank');
    expect(place('david', 12 * 3600 + 60 * 40).mapId).toBe('bank');
  });

  it('逐 10 秒审计：没有两位居民或来客同时坐在同一个座位，也没有两位同时站在同一个活动锚点', () => {
    const svc = new WorldNpcService();
    const conflicts = new Map<string, string>();
    for (let t = 0; t < 86400; t += 10) {
      const at = new Map<string, string[]>();
      const note = (id: string, p: NpcPlacement): void => {
        if (p.kind !== 'act') return;
        if (p.leg.kind !== 'act') return;
        const key = `${p.mapId}:${p.leg.at.anchorId}`;
        at.set(key, [...(at.get(key) ?? []), id]);
      };
      for (const id of RESIDENT_IDS) note(id, place(id, t));
      for (const mapId of ['supermarket', 'bank']) {
        for (const vid of svc.visitorsNow(mapId, atSec(t))) note(vid, placementAt(svc.ensureTimeline(vid)!, t));
      }
      for (const [key, ids] of at) {
        if (ids.length > 1 && !conflicts.has(key)) conflicts.set(key, `${hhmm(t)} ${ids.join(' + ')}`);
      }
    }
    expect([...conflicts.entries()].map(([k, v]) => `${k} ← ${v}`)).toEqual([]);
    // 抽样确认审计确实覆盖到了在岗与落座的人
    expect(place('leo', 10 * 3600).kind).toBe('act');
    expect(place('claire', 12 * 3600 + 60).seat).toMatchObject({ benchId: 'plaza_bench_w', seat: 1 });
  });

  it('入座日程都绑定了同图可解析的非排他 fallback；座位被占时退到 fallback 而不是重叠', () => {
    let seated = 0;
    for (const s of [...RESIDENT_SCHEDULES, { npcId: 'visitor', homeExit: '', walkSpeed: 96, entries: [{ id: 'v', start: 0, stops: BANK_VISITORS.stops, noteEn: '', noteZh: '' }] }]) {
      let mapId = 'town';
      for (const entry of s.entries) {
        for (const st of entry.stops) {
          mapId = st.map ?? mapId;
          if (!st.bench) continue;
          seated++;
          expect(st.seat === 1 || st.seat === 2, `${s.npcId}.${entry.id} 座位号`).toBe(true);
          expect(st.fallback, `${s.npcId}.${entry.id} fallback`).toBeTruthy();
          expect(anchorPoint(mapId, st.fallback!), `${s.npcId}.${entry.id} fallback ${st.fallback}`).not.toBeNull();
          expect(anchorPoint(mapId, `${st.bench}_seat_${st.seat}`), `${s.npcId}.${entry.id} 座位`).not.toBeNull();
          expect(anchorPoint(mapId, `${st.bench}_approach`), `${s.npcId}.${entry.id} 接近点`).not.toBeNull();
        }
      }
    }
    expect(seated).toBeGreaterThanOrEqual(20);
  });

  it('匿名来客：只在营业窗口内进店，同屏不超过上限，走完固定路线后离场', () => {
    const svc = new WorldNpcService();
    const expectVisitors = (template: VisitorTemplate, perDay: number): void => {
      const hours = SHOP_HOURS[template.mapId as ShopId];
      const starts: number[] = [];
      for (const [from, to] of template.windows) {
        expect(from).toBeGreaterThanOrEqual(hours.openMinute);
        expect(to).toBeLessThanOrEqual(hours.closeMinute);
        for (let m = from; m < to; m += template.interval) starts.push(m);
      }
      expect(starts).toHaveLength(perDay);
      for (const m of starts) {
        const id = visitorId(template.mapId, '2026-12-09', m);
        const timeline = svc.ensureTimeline(id)!;
        expect(timeline.warnings, id).toEqual([]);
        expect(timeline.legs[0], `${id} 进店`).toMatchObject({ kind: 'fade', dir: 'in', mapId: template.mapId, start: m * 60 - PORTAL_FADE_SEC });
        const out = timeline.legs.find((l) => l.kind === 'fade' && l.dir === 'out');
        expect(out, `${id} 离店`).toBeTruthy();
        // 实际在店时长不能超过模板声明的上限（运行服务只回看这么久的进店记录，超了会在店里凭空消失）
        expect(out!.end - timeline.legs[0].start, `${id} 在店时长`).toBeLessThanOrEqual(template.visitMinutes * 60);
        expect(timeline.legs[timeline.legs.length - 1], `${id} 之后不再出现`).toMatchObject({ kind: 'offstage', end: 86400 });
      }
      for (let minute = 0; minute < 1440; minute++) {
        const present = svc.visitorsNow(template.mapId, at(minute)).filter((id) => placementAt(svc.ensureTimeline(id)!, minute * 60 + 30).kind !== 'offstage');
        expect(present.length, `${template.mapId} ${hhmm(minute * 60)} 同屏来客`).toBeLessThanOrEqual(template.maxConcurrent);
      }
      // 营业窗口之外没有新来客
      for (const [from, to] of template.windows) {
        for (const m of [from - 1, to]) expect(svc.visitorsNow(template.mapId, at(m))).not.toContain(visitorId(template.mapId, '2026-12-09', m));
      }
    };
    expect(svc.visitorTemplateOf('supermarket')).toBeUndefined();
    expectVisitors(BANK_VISITORS, 19);
    expect(svc.visitorsNow('supermarket', at(12 * 60))).toEqual([]);
    expect(svc.visitorsNow('supermarket', at(21 * 60 + 30))).toEqual([]);
    expect(svc.visitorsNow('bank', at(9 * 60 + 4))).toEqual([]);
  });

  it('跨图只经成对门户：先真实走到门口淡出，再在目标地图的到达锚点淡入；全部锚点可解析', () => {
    let crossings = 0;
    let homeArrivals = 0;
    for (const timeline of timelines.values()) {
      for (let i = 0; i < timeline.legs.length; i++) {
        const leg = timeline.legs[i];
        if (leg.kind === 'walk') continue;
        expect(anchorPoint(leg.at.mapId, leg.at.anchorId), `${timeline.npcId} ${leg.at.mapId}:${leg.at.anchorId}`).not.toBeNull();
        if (leg.kind === 'fade' && leg.dir === 'out' && isAtHomeLeg(timeline.legs[i + 1])) {
          // 43 号 A4：回家是在自家门口淡出进屋（不是过门），落点就是自己那扇住宅门
          const door = anchorPoint('town', timeline.homeExit)!;
          expect([leg.at.x, leg.at.y], `${timeline.npcId} 在自家门口进屋`).toEqual([door.x, door.y]);
          homeArrivals++;
          continue;
        }
        if (leg.kind !== 'fade' || leg.dir !== 'out') continue;
        const next = timeline.legs[i + 1];
        expect(next.kind, `${timeline.npcId} 淡出后紧接淡入`).toBe('fade');
        if (next.kind !== 'fade') continue;
        expect(next.dir).toBe('in');
        expect(next.start).toBeCloseTo(leg.end, 6);
        expect(leg.end - leg.start).toBeCloseTo(PORTAL_FADE_SEC, 6);
        expect(next.end - next.start).toBeCloseTo(PORTAL_FADE_SEC, 6);
        expect(
          NPC_PORTALS.some((p) => p.from.mapId === leg.mapId && p.from.anchorId === leg.at.anchorId && p.to.mapId === next.mapId && p.to.anchorId === next.at.anchorId),
          `${timeline.npcId} ${leg.mapId}:${leg.at.anchorId} → ${next.mapId}:${next.at.anchorId} 不是成对门户`,
        ).toBe(true);
        crossings++;
      }
    }
    // 9 位职员进店、出店（超市 3、银行 3、美容院 Anna、时尚馆 Iris / Zoe，每人各 1 次进 + 1 次出）
    // + Brown 进银行 + Lin / Tess 进超市 + Chloe / June / Rue 进时尚馆（各 1 次来回）= 9×2 + 6×2 = 30 次
    expect(crossings).toBe(30);
    // 25 位居民各回家进屋 1 次（含新增的 Iris / Zoe）+ Lin / Timmy / Nora 的午休或午饭各 1 次 = 25 + 3 = 28 次
    expect(homeArrivals).toBe(28);
  });

  it('时间线是时间的确定函数：重复编译、重复查询、隔天同一时刻都得到同一个位置', () => {
    // 整镇重新两遍编译（同门进屋排队每次也必须一样）
    const again = compileResidentTimelines(RESIDENT_SCHEDULES);
    for (const id of ['claire', 'leo', 'grace', 'brown']) {
      expect(again.get(id)!.legs, `${id} 重复编译`).toEqual(timelines.get(id)!.legs);
      for (const t of [0, 8 * 3600 + 7, 12 * 3600 + 30, 23 * 3600 + 59]) {
        const a = placementAt(timelines.get(id)!, t);
        const b = placementAt(again.get(id)!, t);
        const c = placementAt(timelines.get(id)!, t + 86400);
        expect({ ...a, leg: undefined }, `${id} ${hhmm(t)} 重复查询`).toEqual({ ...b, leg: undefined });
        expect({ ...a, leg: undefined }, `${id} ${hhmm(t)} 次日同一时刻`).toEqual({ ...c, leg: undefined });
        expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
      }
    }
    // 路上的人：时刻变化时位置沿路线连续推进（不瞬移）
    const walk = timelines.get('claire')!.legs.find((l) => l.kind === 'walk' && l.pts.length > 1)!;
    const p0 = placementAt(timelines.get('claire')!, walk.start + 1);
    const p1 = placementAt(timelines.get('claire')!, walk.start + 1.5);
    if (walk.kind === 'walk') expect(Math.hypot(p1.x - p0.x, p1.y - p0.y)).toBeLessThanOrEqual(walk.speed * 0.5 + 1e-6);
  });
});

describe('41 号 §5.4（43 号 R02 / R07 / R09 改写）：会话级居民运行服务（暂停 / 招手 / 查询不阻塞）', () => {
  const base = at(10 * 60);
  const townView = { mapId: 'town', player: { x: -9999, y: -9999 } };
  /** 按 50 毫秒一帧推进到 toMs */
  const run = (svc: WorldNpcService, fromMs: number, toMs: number, view = townView): void => {
    for (let t = fromMs + 50; t <= toMs; t += 50) svc.tick(t, 50, view);
    svc.tick(toMs, 0, view);
  };

  it('被叫住只是脚步停下：时间线照真实时间前进，恢复后走向此刻的有效目标（没有个人时间偏移）', () => {
    const svc = new WorldNpcService();
    svc.ensureResident('claire');
    // Claire 11:59:55 动身去午休长椅、12:00 到位；11:59:50 被叫住一分钟
    const pausedAt = at(12 * 60) - 10_000;
    const there = svc.placement('claire', pausedAt)!;
    svc.pause('claire', 'talk', undefined, pausedAt);
    expect(svc.pauseReason('claire')).toBe('talk');
    const later = pausedAt + 60_000;
    // 班表没有停：60 秒后她本该已经坐在长椅上
    const scheduled = svc.schedulePlacement('claire', later)!;
    expect(scheduled.kind).toBe('act');
    expect(scheduled.seat).toMatchObject({ benchId: 'plaza_bench_w', seat: 1 });
    run(svc, pausedAt, later);
    const held = svc.placement('claire', later)!;
    expect(Math.hypot(held.x - there.x, held.y - there.y)).toBeLessThan(1e-9);
    expect(svc.schedulePlacement('claire', later)).toEqual(scheduled);
    // 恢复：从被叫住的位置走到此刻的目标（长椅），不是回到交互前的旧状态
    svc.resume('claire', 'talk');
    expect(svc.pauseReason('claire')).toBeNull();
    let prev = held;
    let maxStep = 0;
    let satDown = false;
    for (let t = later; t <= later + 20_000; t += 50) {
      svc.tick(t + 50, 50);
      const p = svc.placement('claire', t + 50)!;
      if (p.leg.kind === 'sit') satDown = true;
      else if (p.kind !== 'offstage') maxStep = Math.max(maxStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      prev = p;
    }
    // 步速 92：每 50 毫秒最多走 4.6 单位（走路没有瞬移）；落座那一下单独记为 sit 段
    expect(maxStep).toBeLessThanOrEqual(92 * 0.05 + 1e-6);
    expect(satDown).toBe(true);
    const after = svc.placement('claire', later + 20_000)!;
    expect(after.kind).toBe('act');
    expect(after.seat).toMatchObject({ benchId: 'plaza_bench_w', seat: 1 });
    const seat = anchorPoint('town', 'plaza_bench_w_seat_1')!;
    expect(Math.hypot(after.x - seat.x, after.y - seat.y)).toBeLessThan(1e-9);
  });

  it('聊天 > 招手 > 让路：高优先级的暂停不会被低优先级顶掉', () => {
    const svc = new WorldNpcService();
    svc.ensureResident('claire');
    svc.pause('claire', 'talk', undefined, base);
    svc.pause('claire', 'yield', base + 70_000, base);
    svc.pause('claire', 'hail', base + 75_000, base);
    expect(svc.pauseReason('claire')).toBe('talk');
    svc.resume('claire', 'hail');
    expect(svc.pauseReason('claire')).toBe('talk');
    svc.resume('claire', 'talk');
    expect(svc.pauseReason('claire')).toBeNull();
  });

  it('招手有超时：到点自动恢复；重复招手只延长不重置', () => {
    const svc = new WorldNpcService();
    svc.ensureResident('claire');
    const t0 = base + 100_000;
    svc.pause('claire', 'hail', t0 + 8000, t0);
    svc.pause('claire', 'hail', t0 + 9000, t0);
    run(svc, t0, t0 + 8999);
    expect(svc.pauseReason('claire')).toBe('hail');
    svc.tick(t0 + 9000, 1);
    expect(svc.pauseReason('claire')).toBeNull();
  });

  it('世界调时不提前结束聊天，固定世界仍按现实计时结束暂停', () => {
    let real = at(12 * 60) - 10_000;
    const initialWorld = real;
    const svc = new WorldNpcService(undefined, () => real);
    svc.ensureResident('claire');
    svc.pause('claire', 'talk', initialWorld + 6000, initialWorld);
    const before = svc.placement('claire', initialWorld);
    const jumpedWorld = initialWorld + 30 * 60_000;
    svc.retargetClock(jumpedWorld, initialWorld);
    real += 5999;
    svc.tick(jumpedWorld, 50, townView);
    expect(svc.pauseReason('claire')).toBe('talk');
    expect(svc.placement('claire', jumpedWorld)).toMatchObject({ x: before?.x, y: before?.y });
    real += 1;
    svc.tick(jumpedWorld, 1, townView);
    expect(svc.pauseReason('claire')).toBeNull();
  });

  it('查询不触发编译：timelineOf / placement / schedulePlacement 在编译好之前返回 null；显式 ensureResident / prewarm 才编译', () => {
    const svc = new WorldNpcService();
    expect(svc.timelineOf('claire')).toBeNull();
    expect(svc.placement('claire', base)).toBeNull();
    expect(svc.schedulePlacement('claire', base)).toBeNull();
    expect(svc.ensureResident('nobody')).toBeNull();
    expect(svc.timelineOf('sam')).toBeNull();
    expect(svc.stats().compiled).toBe(0);
    expect(svc.prewarm(['claire', 'nobody'])).toBe(1);
    expect(svc.timelineOf('claire')?.npcId).toBe('claire');
    // 预热只编了请求的这一位；其余居民进空闲队列（没有 window 的环境里不会自己跑），此刻都还没有时间线
    expect(svc.stats().compiled).toBe(1);
    expect(svc.timelineOf('sam')).toBeNull();
    expect(svc.compileWarnings).toEqual([]);
    expect(svc.ensureResident('nora')).not.toBeNull();
    expect(svc.ensureTimeline(visitorId('supermarket', '2026-12-09', 600))).toBeNull();
    expect(svc.ensureTimeline(visitorId('bank', '2026-12-09', 615))?.npcId).toBe('visitor:bank:2026-12-09:615');
  });

  it('退出 / 换角色：reset 清掉实际状态、借调与来客缓存；匿名来客按日期编号，隔天不串号', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['leo', 'lin']);
    const t0 = at(11 * 60 + 55);
    const lease: LeaseRequest = { owner: 'supermarket', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_leo_work', activity: 'work', facing: 'down' }] };
    expect(svc.startLease('leo', lease, t0).ok).toBe(true);
    expect(svc.hasLease('leo', t0)).toBe(true);
    const openVisit = (now: number) => {
      const ids = svc.visitorsNow('bank', now);
      for (const id of ids) expect(svc.ensureTimeline(id)?.npcId).toBe(id);
      return ids;
    };
    const today = openVisit(at(9 * 60 + 20));
    expect(today.length).toBeGreaterThan(0);
    expect(parseVisitorId(today[0])).toMatchObject({ mapId: 'bank', dateKey: '2026-12-09' });
    const tomorrow = openVisit(at(9 * 60 + 20, 1));
    expect(tomorrow.length).toBeGreaterThan(0);
    expect(parseVisitorId(tomorrow[0])).toMatchObject({ mapId: 'bank', dateKey: '2026-12-10' });
    expect(today.some((id) => tomorrow.includes(id))).toBe(false);
    expect(svc.stats().visitorsCached).toBe(tomorrow.length);
    svc.reset();
    expect(svc.hasLease('leo', t0)).toBe(false);
    expect(svc.timelineOf('leo')).toBeNull();
    expect(svc.stats()).toMatchObject({ compiled: 0, actuals: 0, leases: 0, visitorsCached: 0 });
  });
});

describe('41 号 §5.5：居民实时状态（居民手册 / 手机联系人共用同一份投影）', () => {
  // 打开手册 / 联系人时由调用方显式预热；查询本身不触发编译
  beforeAll(() => {
    // prewarm 默认只编到 12 毫秒为止，剩下的进空闲队列——Node 里没有 window，空闲队列不会自己跑。机器稍慢或并行时 12 毫秒编不完
    // 所有居民，后面查询拿到 null（2026-12-18 第五轮之后整份单测在时钟拨到 23:30 的一次并发跑里两条「居民实时状态」这样失败过）。
    // 这里给足预算，确定把 RESIDENT_IDS 全部编好；查询和断言不变。
    worldNpcs.prewarm(RESIDENT_IDS, 60_000);
  });

  /** Leo 在超市在岗的时段里按 LEO_CIRCUIT 每分钟在店内巡一圈，巡圈里走动的那几秒时间线上是「在路上」（2026-12-21 超市门和布局调整后 10:30:00 整正好落在走动里）；
   *  从 from 起取他正站在工位上（时间线 placement 是 act）的第一秒，用来断言「在岗」。 */
  const leoAtStationFrom = (from: number): number => {
    for (let s = 0; s < 120; s++) {
      const t = from + s * 1000;
      if (worldNpcs.schedulePlacement('leo', t)?.kind === 'act') return t;
    }
    throw new Error('Leo 在两分钟内没有站上任何工位');
  };

  it('在岗：标 Now + 所在地图 + 营业时间；下一时段来自同一份日程', () => {
    const st = residentStatus('leo', leoAtStationFrom(at(10 * 60 + 30)))!;
    expect(st.state).toBe('now');
    expect(st.badgeEn).toBe('Now');
    expect(st.badgeZh).toBe('现在');
    expect(st.whereEn).toBe('Star Supermarket');
    expect(st.whereZh).toBe('星光超市');
    expect(st.hoursEn).toBe('08:00 – 21:00');
    expect(st.nextEn).toMatch(/^\d\d:\d\d /);
    expect(st.expectedEn).toBe('');
    const grace = residentStatus('grace', at(10 * 60 + 30))!;
    expect(grace.whereEn).toBe('Starlight Bank');
    expect(grace.hoursEn).toBe('09:00 – 19:00');
    const claire = residentStatus('claire', at(10 * 60 + 30))!;
    expect(claire.whereEn).toBe('Starry Town');
    expect(claire.hoursEn).toBe('');
  });

  it('在路上：标 On the way 并写明预计到达时刻，不标 Now', () => {
    // Claire 11:59:55 动身去午休长椅，12:00 到位
    const st = residentStatus('claire', at(12 * 60) - 2000)!;
    expect(st.state).toBe('on_the_way');
    expect(st.badgeEn).toBe('On the way');
    expect(st.expectedEn).toBe('12:00');
    expect(st.whereEn).toBe('Starry Town');
    expect(st.noteEn).toBe('Lunch break on the west bench');
    // 下一时段是午休之后的那一段，不是正在赶的这一段
    expect(st.nextEn).toMatch(/^13:05 /);
  });

  it('在家（43 号 A4）：不在街上就是在自己家里，标 At home 并写住宅单元，不显示地图；凌晨的下一时段是当天第一次出门', () => {
    const st = residentStatus('leo', at(3 * 60))!;
    expect(st.state).toBe('at_home');
    expect(st.badgeEn).toBe('At home');
    expect(st.badgeZh).toBe('在家');
    // Sam 住星光公寓 201（43 号 §4.3：公寓六户是 owen / grace / david / sam / mia / lucas，单元 101–203）
    const sam = residentStatus('sam', at(3 * 60))!;
    expect(sam.whereEn).toBe('Unit 201');
    expect(sam.whereZh).toBe('201 室');
    expect(sam.activityEn).toBe('At home');
    expect(sam.nextEn).toMatch(/^07:45 /);
    expect(sam.nextZh).toMatch(/^07:45 /);
    // 独栋：写「某某的家」（Leo 住自己的 res_leo，不在公寓）
    expect(residentStatus('claire', at(3 * 60))!.whereEn).toBe("Claire's Home");
    expect(residentStatus('leo', at(3 * 60))!.whereEn).toBe("Leo's Home");
    // 下午回家午休的 Lin：在家，下一段是 15:30 出门
    const lin = residentStatus('lin', at(14 * 60))!;
    expect(lin.state).toBe('at_home');
    expect(lin.nextEn).toMatch(/^15:30 /);
    // 25 位居民凌晨 03:00 全部在家
    for (const id of RESIDENT_IDS) expect(residentStatus(id, at(3 * 60))!.state, `${id} 03:00`).toBe('at_home');
  });

  it('未知 ID 返回 null；状态不写任何存档（只读投影：查询前后位置一致，也没有留下实际状态）', () => {
    expect(residentStatus('nobody', at(10 * 60))).toBeNull();
    const before = worldNpcs.placement('claire', at(10 * 60));
    expect(before).not.toBeNull();
    residentStatus('claire', at(10 * 60));
    residentStatus('claire', at(11 * 60));
    expect(worldNpcs.placement('claire', at(10 * 60))).toEqual(before);
    expect(worldNpcs.stats().actuals).toBe(0);
  });
});

describe('41 号 §5.4：迎面停让闸门（同一个人最多让 1.5 秒，让够就错身）', () => {
  it('第一次迎面遇到玩家：让一下；让够 1.5 秒后同一个人不再让，直接错身', () => {
    const gate = new YieldGate();
    expect(gate.shouldYield('claire', 'player', 1000)).toBe(true);
    expect(gate.shouldYield('claire', 'player', 1000 + 1500)).toBe(false);
    expect(gate.shouldYield('claire', 'player', 5000)).toBe(false);
  });

  it('错身之后前面没人了：状态清掉，下次再遇到重新让', () => {
    const gate = new YieldGate();
    expect(gate.shouldYield('claire', 'player', 0)).toBe(true);
    expect(gate.shouldYield('claire', 'player', 1500)).toBe(false);
    expect(gate.shouldYield('claire', null, 2000)).toBe(false);
    expect(gate.shouldYield('claire', 'player', 2500)).toBe(true);
  });

  it('换了挡路的人（另一位居民）：重新计时；两个人各自计时互不影响', () => {
    const gate = new YieldGate();
    expect(gate.shouldYield('lin', 'claire', 0)).toBe(true);
    expect(gate.shouldYield('lin', 'brown', 200)).toBe(true);
    expect(gate.shouldYield('lin', 'brown', 1700)).toBe(false);
    expect(gate.shouldYield('anna', 'claire', 100)).toBe(true);
    expect(gate.shouldYield('anna', 'claire', 1600)).toBe(false);
  });
});
