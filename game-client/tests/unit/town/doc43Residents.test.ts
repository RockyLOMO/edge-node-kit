/**
 * 43 号 A4：25 位居民住进各自的住宅（§4.3 / §5.1–§5.6 / §11.3 / §11.4 / §14.2 / §14.4）。
 *
 * 纯规则测试（无 DOM / 浏览器）：住宅来自 townHomes、出门回家落在自家门口、两遍编译排好公寓进屋的队、
 * 运行层的门闸先到先进、敲门冷却、在家 / 外出 / 在路上、只读定位。
 * 全部用注入的时间（UTC 毫秒 → 小镇当地 Asia/Shanghai）；写完代码不等于验证，测试结果以实际运行输出为准。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Game } from '../../../src/game';
import {
  APARTMENT_ENTER_COOLDOWN_SEC,
  APARTMENT_STAGGER_SEC,
  compileResidentTimelines,
  compileSchedule,
  doorWaitAnchorIdOf,
  graphOf,
  homeEntriesOf,
  HOME_FADE_SEC,
  isAtHomeLeg,
  placementAt,
  worldRoutePlanner,
  type ActLeg,
  type NpcTimeline,
} from '../../../src/core/scene/actor/npcRuntime';
import { RESIDENT_SCHEDULES, scheduleOf, stop, type NpcSchedule } from '../../../src/core/scene/actor/npcSchedules';
import { SharedDoorGate } from '../../../src/core/scene/actor/npcActual';
import { HOME_DOORS, HOME_UNITS, homeUnitOf } from '../../../src/core/scene/town/townHomes';
import { TOWN_ACTIVITY_ANCHORS, townAnchors } from '../../../src/core/scene/town/townProps';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { KNOCK_COOLDOWN_MS, KnockCooldown, residentDoorStatus, residentStatus } from '../../../src/ui/scene/actor/residentStatus';
import { locateListenerMapId, onResidentLocate, requestLocateResident } from '../../../src/ui/scene/actor/residentLocate';
import { RESIDENT_IDS, WorldNpcService, worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';

/** 小镇当地 2026-12-09（周三）某一分钟的 UTC 毫秒 */
const at = (minute: number): number => Date.UTC(2026, 11, 9, 0, minute) - 8 * 3600_000;
const APARTMENT = 'res_apartment_door';
/** 整镇两遍编译的结果：下面的用例都读这一份（和 WorldNpcService 单独预热同一位得到的完全相同） */
const timelines: Map<string, NpcTimeline> = compileResidentTimelines(RESIDENT_SCHEDULES);
const place = (npcId: string, tSec: number) => placementAt(timelines.get(npcId)!, tSec);
const graph = graphOf('town')!;
const apartmentIds = RESIDENT_SCHEDULES.filter((s) => s.homeExit === APARTMENT).map((s) => s.npcId);
const ptOf = (anchorId: string) => {
  const p = anchorPoint('town', anchorId);
  if (!p) throw new Error(`unknown anchor town:${anchorId}`);
  return { x: p.x, y: p.y };
};

describe('43 号 A4 §4.3 / §5.1：25 位居民的家来自 townHomes，不再用地图边缘的离场点', () => {
  it('每人的 homeExit = 自己那扇住宅门、homeUnitId = home_<npcId>，公寓十四户共用一扇门并带单元号', () => {
    expect(HOME_UNITS).toHaveLength(25);
    for (const s of RESIDENT_SCHEDULES) {
      const unit = homeUnitOf(s.npcId);
      expect(unit, s.npcId).toBeDefined();
      expect(s.homeExit, `${s.npcId} 的住宅门`).toBe(unit?.doorAnchorId);
      expect(s.homeUnitId, `${s.npcId} 的住宅单元`).toBe(`home_${s.npcId}`);
      expect(s.homeUnitNo, `${s.npcId} 的公寓单元号`).toBe(unit?.unitNo);
      expect(anchorPoint('town', s.homeExit), `${s.npcId} 门前锚点可解析`).not.toBeNull();
    }
    // 公寓十四户齐全、单元号齐全；名册保持原顺序（§5.1「住户关系保持原名录」），这里按单元号排序后核对
    expect(RESIDENT_SCHEDULES.filter((s) => s.homeExit === APARTMENT).map((s) => s.homeUnitNo).sort()).toEqual(['101', '102', '103', '201', '202', '203', '301', '302', '401', '402', '403', '501', '502', '503']);
    expect(HOME_UNITS.filter((u) => u.doorAnchorId === APARTMENT).map((u) => u.unitNo)).toEqual(['101', '102', '103', '201', '202', '203', '301', '302', '401', '402', '403', '501', '502', '503']);
    // §14.2：城外访客入口只剩真正抵边的两个；东 / 南旧离场点已删除，日程里也不再引用
    expect(anchorPoint('town', 't_home_e')).toBeNull();
    expect(anchorPoint('town', 't_home_s')).toBeNull();
    for (const id of ['t_home_n', 't_home_w']) expect(anchorPoint('town', id), id).not.toBeNull();
    for (const s of RESIDENT_SCHEDULES) {
      for (const entry of s.entries) for (const st of entry.stops) expect(['t_home_e', 't_home_s'], `${s.npcId}.${entry.id} 仍引用旧离场点`).not.toContain(st.at);
    }
  });

  it('03:00 全部在家：offstage 段带自己的住宅单元 ID，没有任何人停在旧离场锚点', () => {
    for (const id of RESIDENT_IDS) {
      const p = place(id, 3 * 3600);
      expect(p.kind, `${id} 03:00 不在街上`).toBe('offstage');
      expect(isAtHomeLeg(p.leg), `${id} 03:00 在家`).toBe(true);
      if (isAtHomeLeg(p.leg)) expect(p.leg.unitId, `${id} 在自己家`).toBe(`home_${id}`);
      expect([p.x, p.y], `${id} 在家时的位置是自己家门口`).toEqual([ptOf(homeUnitOf(id)!.doorAnchorId).x, ptOf(homeUnitOf(id)!.doorAnchorId).y]);
    }
  });

  it('每扇住宅门在人行路网上都能走到原有活动点、新区长椅与超市 / 银行门口；路线全程站在可走格', () => {
    const targets = [
      ...TOWN_ACTIVITY_ANCHORS.filter((a) => a.kind !== 'exit').map((a) => a.id),
      'door_supermarket', 'door_supermarket_exit', 'door_bank',
      'res_bench_n_approach', 'res_bench_e_approach', 'res_bench_apt_approach', 'res_bench_s_approach',
    ];
    expect(targets.filter((id) => !graph.isStandable(ptOf(id)))).toEqual([]);
    for (const d of HOME_DOORS) {
      const from = { x: d.x, y: d.y };
      expect(graph.isStandable(from), `${d.id} 门前站位可站`).toBe(true);
      for (const target of targets) {
        const route = worldRoutePlanner.plan('town', from, ptOf(target), 'npc_pedestrian');
        expect(route, `${d.id} → ${target}`).not.toBeNull();
        for (const pt of route!.pts) expect(graph.isStandable(pt), `${d.id} → ${target} 途经 (${Math.round(pt.x)},${Math.round(pt.y)})`).toBe(true);
      }
      // 回家是反着走同一条人行路网（抽样核对三条）
      for (const target of ['t_mayor', 'door_supermarket_exit', 't_duck_view']) {
        expect(worldRoutePlanner.plan('town', ptOf(target), from, 'npc_pedestrian'), `${target} → ${d.id}`).not.toBeNull();
      }
    }
  });

  it('门旁等候位：公寓十四户共用三个真实可站的站位，在自家门外的人行道上，不占住宅门 64 宽的净空通道', () => {
    for (const id of apartmentIds) {
      const s = scheduleOf(id)!;
      const anchorId = doorWaitAnchorIdOf(s);
      expect(anchorId).toMatch(/^res_apartment_door_wait_[123]$/);
      const a = townAnchors().find((it) => it.id === anchorId);
      expect(a, `${id} 的门旁等候位`).toBeDefined();
      const spot = ptOf(anchorId);
      expect(graph.isStandable(spot), `${anchorId} 可站`).toBe(true);
      // 站在门外街道的人行道上（门的南侧），离门不超过 180，且不在门前的直通道里
      const door = ptOf(APARTMENT);
      expect(spot.y).toBeGreaterThan(door.y);
      expect(Math.hypot(spot.x - door.x, spot.y - door.y)).toBeLessThan(180);
      expect(Math.abs(spot.x - door.x), `${anchorId} 不站在门口正中`).toBeGreaterThanOrEqual(32);
      expect(worldRoutePlanner.plan('town', spot, door, 'npc_pedestrian'), `${anchorId} → 门口`).not.toBeNull();
    }
    // 三个等候位互不重叠
    const spots = [...new Set(apartmentIds.map((id) => doorWaitAnchorIdOf(scheduleOf(id)!)))].map(ptOf);
    expect(spots).toHaveLength(3);
    for (let i = 0; i < spots.length; i++) for (let j = i + 1; j < spots.length; j++) expect(Math.hypot(spots[i].x - spots[j].x, spots[i].y - spots[j].y)).toBeGreaterThan(0);
  });
});

describe('43 号 A4 §5 / §11.3：出门回家是真实的，时间线首尾相接', () => {
  it('25 人两遍编译零告警；整天 [00:00,24:00) 首尾相接；单独预热同一位与整镇一起编译是同一份时间线', () => {
    expect(timelines.size).toBe(25);
    expect([...timelines.values()].flatMap((t) => t.warnings)).toEqual([]);
    for (const [npcId, timeline] of timelines) {
      expect(timeline.warnings, `${npcId}: ${timeline.warnings.join(' | ')}`).toEqual([]);
      expect(timeline.legs[0].start, `${npcId} day start`).toBe(0);
      expect(timeline.legs[timeline.legs.length - 1].end, `${npcId} day end`).toBe(86400);
      for (let i = 1; i < timeline.legs.length; i++) {
        expect(timeline.legs[i - 1].end, `${npcId} 第 ${i} 段 ${timeline.legs[i - 1].kind}→${timeline.legs[i].kind} 相接`).toBeCloseTo(timeline.legs[i].start, 6);
      }
    }
    const svc = new WorldNpcService();
    for (const s of RESIDENT_SCHEDULES) {
      expect(svc.ensureResident(s.npcId)!.legs, `${s.npcId} 单独预热`).toEqual(timelines.get(s.npcId)!.legs);
    }
    expect(svc.compileWarnings).toEqual([]);
    // 整镇重新编译一遍：逐段相同（同门进屋排队也是确定函数）
    const again = compileResidentTimelines(RESIDENT_SCHEDULES);
    for (const [npcId, timeline] of again) expect(timeline.legs, `${npcId} 重复编译`).toEqual(timelines.get(npcId)!.legs);
  });

  it('回家：最后一段步行止于自家门口，门口淡出后才是在家；下一段出门从同一扇门淡入', () => {
    let arrivals = 0;
    for (const timeline of timelines.values()) {
      const door = ptOf(timeline.homeExit);
      for (let i = 0; i < timeline.legs.length; i++) {
        const leg = timeline.legs[i];
        if (leg.kind === 'fade' && leg.dir === 'out' && isAtHomeLeg(timeline.legs[i + 1])) {
          arrivals++;
          expect([leg.at.x, leg.at.y], `${timeline.npcId} 在自家门口进屋`).toEqual([door.x, door.y]);
          expect(leg.end - leg.start, `${timeline.npcId} 进屋的淡出`).toBeCloseTo(HOME_FADE_SEC, 6);
          expect(timeline.legs[i + 1].start, `${timeline.npcId} 淡出完才算在家`).toBeCloseTo(leg.end, 6);
          // 进屋之前是真实走到门口的那一段（不是瞬移，也不是在地图边缘消失）
          const before = timeline.legs[i - 1];
          expect(before.kind, `${timeline.npcId} 走到门口`).toBe('walk');
          if (before.kind === 'walk') {
            const last = before.pts[before.pts.length - 1];
            expect(Math.hypot(last.x - door.x, last.y - door.y), `${timeline.npcId} 步行终点是自家门口`).toBeLessThan(1e-6);
            expect(before.mapId).toBe('town');
          }
        }
        // 在家之后（当天还没结束）下一段一定是同一扇门的淡入
        if (isAtHomeLeg(leg) && timeline.legs[i + 1]) {
          const after = timeline.legs[i + 1];
          expect(after.kind, `${timeline.npcId} 出门先在门口淡入`).toBe('fade');
          if (after.kind === 'fade') {
            expect(after.dir).toBe('in');
            expect([after.at.x, after.at.y], `${timeline.npcId} 从自己家门口出来`).toEqual([door.x, door.y]);
          }
        }
      }
    }
    // 25 位居民各回家 1 次 + Lin / Timmy / Nora 的午休或午饭各 1 次
    expect(arrivals).toBe(28);
  });

  it('公寓出门错峰：同一时刻出门的各户按单元号间隔一分钟，第一站到达顺延同样秒数', () => {
    const grace = scheduleOf('grace')!;
    const compiled = (['101', '102', '103', '201', '202', '203', '301', '302', '401', '402', '403', '501', '502', '503'] as const).map((no) => ({ no, timeline: compileSchedule({ ...grace, homeUnitNo: no }) }));
    const first = compiled[1].timeline;
    const firstArrive = first.legs.find((l) => l.kind === 'act')!.start;
    for (const { no, timeline } of compiled) {
      expect(timeline.warnings, no).toEqual([]);
      // 当天 00:00 起在家（§11.3：第 0 段是在家的 offstage），之后才是出门那一段
      expect(timeline.legs[0], `${no} 零点在家`).toMatchObject({ kind: 'offstage', unitId: 'home_grace' });
      const out = timeline.legs[1];
      expect(out.kind, `${no} 出门先在自家门口淡入`).toBe('fade');
      expect(out.start, `${no} 出门时刻`).toBeCloseTo(first.legs[1].start + APARTMENT_STAGGER_SEC[no], 6);
      expect(timeline.legs.find((l) => l.kind === 'act')!.start - firstArrive, `${no} 第一站到达顺延`).toBeCloseTo(APARTMENT_STAGGER_SEC[no], 6);
    }
  });

  it('公寓进屋排队：同门各户进门时刻两两相隔 ≥ 2 秒且确定；轮不到的人先在门旁等候位站一段，再走到门口', () => {
    const events = apartmentIds
      .flatMap((id) => homeEntriesOf(timelines.get(id)!).map((e) => ({ id, ...e })))
      .sort((a, b) => a.enterAt - b.enterAt);
    expect(events.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].enterAt - events[i - 1].enterAt, `${events[i - 1].id} → ${events[i].id} 进门间隔`).toBeGreaterThanOrEqual(APARTMENT_ENTER_COOLDOWN_SEC - 1e-6);
    }
    // 银行三人 19:00 一起下班走同一条路：Owen（92）先到，Grace 与 David 同速同时到门 → David（103）排在最后
    const bank = events.filter((e) => e.entryId === 'close' && ['owen', 'grace', 'david'].includes(e.id)).map((e) => e.id);
    expect(bank[0]).toBe('owen');
    expect(bank[2]).toBe('david');
    const david = timelines.get('david')!;
    const wait = david.legs.find((l): l is ActLeg => l.kind === 'act' && l.activity === 'wait');
    expect(wait, `David 要在门旁等一下，实际进门段 ${JSON.stringify(david.legs.slice(-4).map(l => [l.kind, l.start, l.end]))}`).toBeTruthy();
    if (!wait) throw new Error('David 的时间线里没有门旁等候段');
    expect(wait.at.anchorId).toBe(doorWaitAnchorIdOf(scheduleOf('david')!));
    expect(wait.at.anchorId).toBe('res_apartment_door_wait_3');
    // 等的是真实的 2 秒（减去绕到等候位多走的那一点路），站在可站的站位上
    expect(wait.end - wait.start).toBeGreaterThan(0.5);
    expect(wait.end - wait.start).toBeLessThanOrEqual(APARTMENT_ENTER_COOLDOWN_SEC + 1e-6);
    expect(graph.isStandable({ x: wait.at.x, y: wait.at.y })).toBe(true);
    // 等之前走到等候位，等完走到门口，最后才是门口淡出
    const index = david.legs.indexOf(wait);
    const before = david.legs[index - 1];
    const after = david.legs[index + 1];
    expect(before.kind).toBe('walk');
    if (before.kind === 'walk') {
      const last = before.pts[before.pts.length - 1];
      expect(Math.hypot(last.x - wait.at.x, last.y - wait.at.y)).toBeLessThan(1e-6);
    }
    expect(after.kind).toBe('walk');
    const door = ptOf(APARTMENT);
    if (after.kind === 'walk') {
      const last = after.pts[after.pts.length - 1];
      expect(Math.hypot(last.x - door.x, last.y - door.y)).toBeLessThan(1e-6);
    }
    expect(wait.end).toBeCloseTo(after.start, 6);
    const fade = david.legs[index + 2];
    expect(fade.kind).toBe('fade');
    expect(homeEntriesOf(david)[0].enterAt).toBeCloseTo(after.end, 6);
  });
});

describe('43 号 §14.2：运行层的门闸（被叫住 / 借调后走实际位置的人进屋也先到先进）', () => {
  it('SharedDoorGate：每进一人冷却 2 秒，按到达先后排队，后到的不插队；不是共用门的直接进', () => {
    const gate = new SharedDoorGate([APARTMENT]);
    expect(gate.has('res_claire_door')).toBe(false);
    expect(gate.request('res_claire_door', 'david', 0)).toBe(true);
    expect(gate.request(APARTMENT, 'grace', 1000)).toBe(true);
    expect(gate.request(APARTMENT, 'david', 1500)).toBe(false);
    // Owen 比 David 晚到：排在 David 后面
    expect(gate.request(APARTMENT, 'owen', 1600)).toBe(false);
    expect(gate.queueOf(APARTMENT)).toEqual(['david', 'owen']);
    expect(gate.request(APARTMENT, 'owen', 2999)).toBe(false);
    expect(gate.request(APARTMENT, 'david', 3000)).toBe(true);
    expect(gate.request(APARTMENT, 'owen', 3100)).toBe(false);
    expect(gate.request(APARTMENT, 'owen', 5000)).toBe(true);
    expect(gate.queueOf(APARTMENT)).toEqual([]);
    // 不排了：从队伍里退出，不影响别人
    gate.request(APARTMENT, 'sam', 5000);
    gate.request(APARTMENT, 'mia', 5100);
    gate.forget('sam');
    expect(gate.queueOf(APARTMENT)).toEqual(['mia']);
    gate.reset();
    expect(gate.queueOf(APARTMENT)).toEqual([]);
  });

  it('两个人同时到家：先到门口的先进，后到的停在门口的真实位置等满 2 秒冷却才淡出进屋（不瞬移、不重叠进门）', () => {
    // 两位同住公寓的居民：08:00 起在商业庭院休息，12:00 一起动身回公寓；速度、路线相同 → 同时到门
    const pair: NpcSchedule[] = (['a', 'b'] as const).map((k) => ({
      ...scheduleOf('claire')!,
      npcId: `guest_${k}`,
      homeExit: APARTMENT,
      homeUnitId: `home_guest_${k}`,
      homeUnitNo: k === 'a' ? '201' : '202',
      entries: [
        { id: 'out', start: 8 * 60, from: { mapId: 'town', anchorId: 't_mayor' }, stops: [stop('t_market_rest', 'rest', { facing: 'up' })], noteEn: '', noteZh: '' },
        { id: 'go', start: 12 * 60, departAt: true, stops: [stop(APARTMENT, 'leave')], noteEn: '', noteZh: '' },
      ],
    }));
    const svc = new WorldNpcService(pair);
    svc.prewarm(['guest_a', 'guest_b']);
    expect(svc.compileWarnings).toEqual([]);
    const t0 = at(12 * 60);
    const door = ptOf(APARTMENT);
    // 给两人各留一个实际状态：b 只让 50 毫秒，照时间线走；a 被叫住 2.5 秒，晚到门口
    svc.pause('guest_a', 'yield', t0 + 2500, t0);
    svc.pause('guest_b', 'yield', t0 + 50, t0);
    const hiddenAt: Record<string, number | null> = { guest_a: null, guest_b: null };
    const held: Array<[number, number]> = [];
    const townView = { mapId: 'town', player: { x: -9999, y: -9999 } };
    for (let now = t0 + 50; now <= t0 + 240_000 && (hiddenAt.guest_a === null || hiddenAt.guest_b === null); now += 50) {
      svc.tick(now, 50, townView);
      for (const id of ['guest_a', 'guest_b']) {
        if (hiddenAt[id] === null && svc.placement(id, now)!.kind === 'offstage') hiddenAt[id] = now;
      }
      const a = svc.placement('guest_a', now)!;
      // b 已经进屋、a 还没进：a 停在门口的真实位置等（不是在走，也没有淡出）
      if (hiddenAt.guest_b !== null && hiddenAt.guest_a === null && a.kind === 'act') held.push([a.x, a.y]);
    }
    expect(hiddenAt.guest_a, 'a 最终进屋').not.toBeNull();
    expect(hiddenAt.guest_b, 'b 最终进屋').not.toBeNull();
    // b 先到先进；a 晚到，等门的 2 秒冷却过去才进
    expect(hiddenAt.guest_b!).toBeLessThan(hiddenAt.guest_a!);
    expect(hiddenAt.guest_a! - hiddenAt.guest_b!).toBeGreaterThanOrEqual(1900);
    expect(held.length, 'a 在门口等过').toBeGreaterThan(10);
    for (const [x, y] of held) expect(Math.hypot(x - door.x, y - door.y), '等门的时候停在门口的真实位置').toBeLessThan(1e-6);
    expect(svc.doorQueue(APARTMENT)).toEqual([]);
  });
});

describe('43 号 §11.4 / §14.4：门牌状态与敲门冷却', () => {
  beforeAll(() => {
    worldNpcs.prewarm(RESIDENT_IDS, 60_000);
  });

  /** Leo 在超市在岗的时段里按 LEO_CIRCUIT 每分钟在店内巡一圈，巡圈里走动的那几秒门牌是「在路上」（2026-12-21 超市门和布局调整后 10:30:00 整正好落在走动里）；
   *  从 from 起取他正站在工位上（时间线 placement 是 act）的第一秒，用来断言「外出，在店里」。 */
  const leoAtStationFrom = (from: number): number => {
    for (let s = 0; s < 120; s++) {
      const t = from + s * 1000;
      if (worldNpcs.schedulePlacement('leo', t)?.kind === 'act') return t;
    }
    throw new Error('Leo 在两分钟内没有站上任何工位');
  };

  it('敲门冷却 2.5 秒：按住宅单元记，冷却期内再敲不响；公寓另一户不受影响', () => {
    expect(KNOCK_COOLDOWN_MS).toBe(2500);
    const gate = new KnockCooldown();
    expect(gate.tryKnock('home_owen', 0)).toBe(true);
    expect(gate.tryKnock('home_owen', 2499)).toBe(false);
    expect(gate.tryKnock('home_owen', 2500)).toBe(true);
    expect(gate.tryKnock('home_grace', 2500)).toBe(true);
    expect(gate.remainingMs('home_owen', 3000)).toBe(2000);
    expect(gate.remainingMs('home_grace', 3000)).toBe(2000);
    expect(gate.remainingMs('home_lucas', 3000)).toBe(0);
  });

  it('门牌状态：在家 / 外出（在哪张地图做什么）/ 在路上（正在回家并写预计到门，或正在出门）', () => {
    // 凌晨：全部在家
    for (const id of RESIDENT_IDS) expect(residentDoorStatus(id, at(3 * 60)), id).toMatchObject({ presence: 'home', stateEn: 'At home', stateZh: '在家' });
    // 白天在广场 / 在店里：外出，写明地图与活动
    expect(residentDoorStatus('claire', at(10 * 60 + 30))).toMatchObject({ presence: 'away', stateEn: 'Away', stateZh: '外出' });
    expect(residentDoorStatus('claire', at(10 * 60 + 30))!.detailEn).toMatch(/^Starry Town · /);
    const leoAtStation = leoAtStationFrom(at(10 * 60 + 30));
    expect(residentDoorStatus('leo', leoAtStation)!.detailEn).toMatch(/^Star Supermarket · /);
    expect(residentDoorStatus('leo', leoAtStation)!.detailZh).toMatch(/^星光超市 · /);
    // Timmy 12:00 动身回家吃午饭：在路上，正在回家并给出预计到门时刻
    const going = residentDoorStatus('timmy', at(12 * 60) + 5000)!;
    expect(going.presence).toBe('on_the_way');
    expect(going.detailEn).toMatch(/^Going home · expected \d\d:\d\d$/);
    expect(going.detailZh).toMatch(/^正在回家 · 预计 \d\d:\d\d 到家$/);
    // Claire 07:45 到喷泉边；她住东区北排（§4.3），07:44:12 才在自家门口淡入出门——取时间线上出门那一刻的后一秒：在路上，正在出门
    const outLeg = timelines.get('claire')!.legs.find((l) => l.kind === 'fade' && l.dir === 'in')!;
    const out = residentDoorStatus('claire', at(0) + outLeg.start * 1000 + 1000)!;
    expect(out.presence).toBe('on_the_way');
    expect(out.detailEn).toBe('Going out');
    expect(out.detailZh).toBe('正在出门');
    // 还没出门的这一分钟：仍是在家
    expect(residentDoorStatus('claire', at(7 * 60 + 44))!.presence).toBe('home');
    // 回家路上「预计到达」是进屋时刻（表定时刻是动身），不是动身时刻
    const st = residentStatus('timmy', at(12 * 60) + 5000)!;
    expect(st.state).toBe('on_the_way');
    expect(st.expectedEn).toMatch(/^\d\d:\d\d$/);
    expect(st.nextEn).toMatch(/^15:30 /);
    // 没有这位居民
    expect(residentDoorStatus('nobody', at(10 * 60))).toBeNull();
  });
});

describe('43 号 §14.4：只读定位镜头（requestLocateResident）', () => {
  beforeAll(() => {
    worldNpcs.prewarm(RESIDENT_IDS, 60_000);
  });

  it('居民在当前地图：通知场景把镜头移到他此刻的真实位置；在别的地图 / 在家 / 没准备好：只报告，不移镜头', () => {
    const game = { content: { npcs: new Map(RESIDENT_IDS.map((id) => [id, { en: id }])) } } as unknown as Game;
    const townCalls: Array<[string, number, number]> = [];
    const offTown = onResidentLocate('town', (id, x, y) => townCalls.push([id, x, y]));
    expect(locateListenerMapId()).toBe('town');
    const t = at(10 * 60 + 30);
    // Claire 此刻在小镇广场：镜头移到她的真实位置
    const claire = worldNpcs.placement('claire', t)!;
    expect(claire.mapId).toBe('town');
    expect(requestLocateResident(game, 'claire', t)).toEqual({ ok: true });
    expect(townCalls).toEqual([['claire', claire.x, claire.y]]);
    // Leo 在超市：只报告他在哪，不移镜头
    expect(requestLocateResident(game, 'leo', t)).toEqual({ ok: false, reason: 'elsewhere', whereEn: 'Star Supermarket', whereZh: '星光超市' });
    expect(townCalls).toHaveLength(1);
    // 在家是逻辑位置，没有可看的真实站位：只报告在家
    expect(requestLocateResident(game, 'claire', at(3 * 60))).toEqual({ ok: false, reason: 'elsewhere', whereEn: 'At home', whereZh: '在家' });
    // 旧拟人 ID 仍是同一位居民
    expect(requestLocateResident(game, 'mimi', t)).toEqual({ ok: true });
    expect(townCalls[1][0]).toBe('claire');

    // 换成超市场景在听：Leo 在超市 → 移镜头；Claire 在小镇 → 只报告
    const marketCalls: Array<[string, number, number]> = [];
    const offMarket = onResidentLocate('supermarket', (id, x, y) => marketCalls.push([id, x, y]));
    expect(locateListenerMapId()).toBe('supermarket');
    expect(requestLocateResident(game, 'claire', t)).toMatchObject({ ok: false, reason: 'elsewhere', whereEn: 'Starry Town', whereZh: '星语小镇' });
    expect(requestLocateResident(game, 'leo', t)).toEqual({ ok: true });
    expect(marketCalls).toHaveLength(1);
    expect(marketCalls[0][0]).toBe('leo');
    // 注销：没人接管旧的小镇监听
    offTown();
    expect(locateListenerMapId()).toBe('supermarket');
    offMarket();
    expect(locateListenerMapId()).toBeNull();
    expect(requestLocateResident(game, 'claire', t)).toMatchObject({ ok: false, reason: 'elsewhere' });

    // 不是小镇居民；时间线还没编译好
    expect(requestLocateResident(game, 'nobody', t)).toEqual({ ok: false, reason: 'offline', whereEn: 'Not in town', whereZh: '不是小镇居民' });
    worldNpcs.reset();
    expect(requestLocateResident(game, 'claire', t)).toEqual({ ok: false, reason: 'offline', whereEn: 'Not ready yet', whereZh: '还没有准备好' });
    worldNpcs.prewarm(RESIDENT_IDS, 60_000);
    expect(requestLocateResident(game, 'claire', t)).toMatchObject({ ok: false, reason: 'elsewhere' });
  });
});
