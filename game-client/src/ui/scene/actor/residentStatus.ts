/**
 * 居民实时状态（41 号 §5.5，43 号 A4 补「在家」与门牌）：居民手册、手机联系人和住宅门牌共用同一份运行态投影。
 *
 * - 只读：不传送、不领奖、不改日程；「Now」只标在此刻真的在那儿的时候；
 * - 路途中标 On the way 并写明预计到达时刻（预计，不是当前位置）；
 * - 实名居民不在街上就是在自己家里（43 号 §4.3：时间线上带 homeUnitId 的 offstage 段）——标 At home / 在家；
 *   没有住宅的（匿名来客）offstage 仍是 Resting / 休息中；下一时段和营业时间来自同一份日程与营业表；
 * - 门牌用 residentDoorStatus 看 Home / Away / On the way，敲门冷却用 KnockCooldown（43 号 §14.4）。
 */
import { entryNoteOf, isAtHomeLeg, type NpcTimeline } from '../../../core/scene/actor/npcRuntime';
import type { NpcPlacement } from '../../../core/scene/actor/npcRuntime';
import { TOWN_ZONES } from '../../../core/scene/town/townLayout';
import { zoneForPoint } from '../../interaction/sceneCamera';
import { homeUnitOf } from '../../../core/scene/town/townHomes';
import type { SettingsRecord } from '../../../core/types';
import { formatMinuteOfDay, isHoursOpenAt, isShopId, type ShopId } from '../../../../../shared/clock/worldSchedule';
import { localDaySeconds, worldClock } from '../../../core/scene/clock/worldClock';
import { bilingual } from '../../education/bilingual';
import { h } from '../../dom';
import { ACTIVITY_LABEL } from './npcProjection';
import { worldNpcs } from './worldNpcs';

const MAP_NAME: Readonly<Record<string, { en: string; zh: string }>> = {
  home: { en: 'Your house', zh: '你的小屋' },
  boutique: { en: 'Starry Fashion House', zh: '星光时尚馆' },
  town: { en: 'Starry Town', zh: '星语小镇' },
  supermarket: { en: 'Star Supermarket', zh: '星光超市' },
  bank: { en: 'Starlight Bank', zh: '星光银行' },
  bus_company: { en: 'Starlight Bus Company', zh: '星光公交公司' },
  hair_salon: { en: 'Starlight Beauty Salon', zh: '星光美容院' },
};

/** 在家：位置与活动都不来自地图，是住宅单元这个逻辑位置 */
const AT_HOME = { badgeEn: 'At home', badgeZh: '在家', activityEn: 'At home', activityZh: '在家', noteEn: 'At home', noteZh: '在家' } as const;
/** 没有住宅单元时（异常数据）在家一栏的兜底文字 */
const HOME_PLACE = { en: 'Home', zh: '家' } as const;

export type ResidentState = 'now' | 'on_the_way' | 'resting' | 'at_home';

export interface ResidentStatusView {
  /** now 在别处活动；on_the_way 在路上；at_home 在自己家里；resting 没有住宅的 offstage（匿名来客） */
  readonly state: ResidentState;
  /** 状态徽标：Now / On the way / Resting / At home */
  readonly badgeEn: string;
  readonly badgeZh: string;
  /** 此刻所在地图；在家时是住宅单元（Claire's Home / Unit 101）；休息中为空串 */
  readonly whereEn: string;
  readonly whereZh: string;
  /** 此刻在做什么 */
  readonly activityEn: string;
  readonly activityZh: string;
  /** 这一段的说明（例：在喷泉边问候大家） */
  readonly noteEn: string;
  readonly noteZh: string;
  /** 路途中：预计到达时刻（HH:mm）；其余为空串 */
  readonly expectedEn: string;
  readonly expectedZh: string;
  /** 下一时段：HH:mm + 说明；没有则为空串 */
  readonly nextEn: string;
  readonly nextZh: string;
  /** 营业时间（只有职员有） */
  readonly hoursEn: string;
  readonly hoursZh: string;
}

const BADGE: Readonly<Record<ResidentState, { en: string; zh: string }>> = {
  now: { en: 'Now', zh: '现在' },
  on_the_way: { en: 'On the way', zh: '在路上' },
  resting: { en: 'Resting', zh: '休息中' },
  at_home: { en: AT_HOME.badgeEn, zh: AT_HOME.badgeZh },
};

export function residentLocation(npcId: string, nowMs: number = worldClock.now()): { en: string; zh: string } | null {
  const p = worldNpcs.presence(npcId, nowMs)?.placement;
  if (p?.mapId === 'town') return zoneForPoint(TOWN_ZONES, p) ?? MAP_NAME.town;
  if (p?.mapId) return MAP_NAME[p.mapId] ?? null;
  const st = residentStatus(npcId, nowMs);
  return st ? { en: st.whereEn, zh: st.whereZh } : null;
}

/**
 * Meeting hints use a physical presence for “now” and only the public part of a planned visit
 * for the next opportunity. Staff can arrive before opening and leave after closing.
 */
export function residentMeetingHint(npcId: string, mapId: string, nowMs = worldClock.now()): { en: string; zh: string } | null {
  const timeline = worldNpcs.timelineOf(npcId);
  const presence = worldNpcs.presence(npcId, nowMs);
  if (!timeline || !presence) return null;
  const p = presence.placement;
  const seconds = localDaySeconds(nowMs).seconds;
  const hours = isShopId(mapId) ? worldClock.settings.hours[mapId] : null;
  const open = !hours || isHoursOpenAt(hours, Math.floor(seconds / 60));
  const where = residentLocation(npcId, nowMs);
  if (open && p?.mapId === mapId && p.kind !== 'fade' && !presence.lease && !presence.transit && where) {
    return { en: `Now · ${where.en}`, zh: `现在在${where.zh}` };
  }
  const status = residentStatus(npcId, nowMs);
  const here = presence.lease ? { en: 'Busy', zh: '正在忙' } : presence.transit ? { en: status?.activityEn, zh: status?.activityZh }
    : !open ? { en: 'Closed', zh: '已打烊' } : { en: status?.badgeEn, zh: status?.badgeZh };
  const from = (hours?.openMinute ?? 0) * 60;
  const until = (hours?.closeMinute ?? 1440) * 60;
  let first: number | undefined;
  let upcoming: number | undefined;
  for (const leg of timeline.legs) {
    if (leg.kind !== 'act' || leg.mapId !== mapId || leg.activity === 'leave') continue;
    const start = Math.max(from, leg.start);
    if (Math.min(until, leg.end) <= start) continue;
    first ??= start;
    if (start > seconds) { upcoming = start; break; }
  }
  const next = upcoming ?? first;
  if (next === undefined) return status ? { en: status.badgeEn, zh: status.badgeZh } : null;
  const time = formatMinuteOfDay(Math.ceil(next / 60));
  const tomorrow = upcoming === undefined;
  return {
    en: `${here.en ?? 'Away'} · ${tomorrow ? 'Tomorrow' : 'Next'} ~${time}`,
    zh: `${here.zh ?? '外出'} · ${tomorrow ? '明天' : '预计'} ${time}`,
  };
}

/** 某位实名居民此刻是不是在自己家里（时间线上带住宅单元的 offstage 段；不是匿名来客离场后的 offstage） */
export function isAtHome(placement: NpcPlacement | null | undefined): boolean {
  return isAtHomeLeg(placement?.leg);
}

/**
 * 某位实名居民此刻的状态；没有这位居民的日程、或时间线还没编译好时返回 null。
 * 只读查询：不触发编译（打开手册 / 联系人时由调用方显式 prewarm）。
 */
export function residentStatus(npcId: string, nowMs: number = worldClock.now()): ResidentStatusView | null {
  const timeline = worldNpcs.timelineOf(npcId);
  if (!timeline) return null;
  const presence = worldNpcs.presence(npcId, nowMs);
  const transit = presence?.transit;
  const placement = presence?.placement;
  if (transit) {
    const riding = transit.state === 'riding';
    const route = transit.routeId.split('_').at(-1);
    const area = placement?.mapId === 'town' ? zoneForPoint(TOWN_ZONES, placement) : undefined;
    return {
      state: 'now', badgeEn: BADGE.now.en, badgeZh: BADGE.now.zh,
      whereEn: area?.en ?? `Bus ${route}`, whereZh: area?.zh ?? `${route} 路公交`,
      activityEn: riding ? 'On the bus' : 'Waiting for the bus', activityZh: riding ? '正在坐公交' : '正在等公交',
      noteEn: '', noteZh: '', expectedEn: '', expectedZh: '', nextEn: '', nextZh: '', hoursEn: '', hoursZh: '',
    };
  }
  if (!placement) return null;
  const seconds = localDaySeconds(nowMs).seconds;
  const atHome = isAtHome(placement);
  const state: ResidentState = atHome ? 'at_home' : placement.kind === 'offstage' ? 'resting' : placement.kind === 'act' ? 'now' : 'on_the_way';
  // 在家：位置写住宅单元（公寓写单元号），不写地图
  const unit = atHome ? homeUnitOf(npcId) : undefined;
  const where = atHome
    ? unit?.unitNo
      ? { en: `Unit ${unit.unitNo}`, zh: `${unit.unitNo} 室` }
      : { en: unit?.doorLabelEn ?? HOME_PLACE.en, zh: unit?.doorLabelZh ?? HOME_PLACE.zh }
    : placement.mapId
      ? MAP_NAME[placement.mapId]
      : undefined;
  const activity = atHome
    ? { en: AT_HOME.activityEn, zh: AT_HOME.activityZh }
    : state === 'resting'
      ? ACTIVITY_LABEL.offstage
      : placement.kind === 'act' && placement.activity
        ? ACTIVITY_LABEL[placement.activity]
        : ACTIVITY_LABEL.walk;
  const note = atHome ? { noteEn: AT_HOME.noteEn, noteZh: AT_HOME.noteZh } :
    presence?.lease ? { noteEn: '', noteZh: '' } : entryNoteOf(timeline, seconds);
  // 路途中：这一段的目的地与预计到达时刻（该时段的表定时刻）。回家条目的表定时刻是动身，到达取时间线上的进门时刻
  const current = timeline.schedule.entries.find((e) => e.id === placement.entryId);
  const homeArrival = current?.departAt ? timeline.legs.find((l) => l.entryId === current.id && isAtHomeLeg(l)) : undefined;
  const expected =
    state !== 'on_the_way' || !current
      ? ''
      : current.departAt
        ? homeArrival
          ? formatMinuteOfDay(Math.round(homeArrival.start / 60))
          : ''
        : formatMinuteOfDay(current.start);
  // 下一时段：晚于「此刻 / 当前这段」的第一条
  const after = timeline.schedule.entries.find((e) => e.start * 60 > Math.max(seconds, current ? current.start * 60 : seconds));
  const nextTime = after ? formatMinuteOfDay(after.start) : '';
  const duty = timeline.schedule.duty;
  const hours = duty ? worldClock.settings.hours[duty.mapId as ShopId] : null;
  const hoursText = hours ? `${formatMinuteOfDay(hours.openMinute)} – ${formatMinuteOfDay(hours.closeMinute)}` : '';
  return {
    state,
    badgeEn: BADGE[state].en,
    badgeZh: BADGE[state].zh,
    whereEn: where?.en ?? '',
    whereZh: where?.zh ?? '',
    activityEn: activity.en,
    activityZh: activity.zh,
    noteEn: note.noteEn,
    noteZh: note.noteZh,
    expectedEn: expected,
    expectedZh: expected,
    nextEn: after ? `${nextTime} ${after.noteEn}` : '',
    nextZh: after ? `${nextTime} ${after.noteZh}` : '',
    hoursEn: hoursText,
    hoursZh: hoursText,
  };
}

/**
 * 状态行（居民手册与手机联系人共用）：徽标 + 位置 + 活动 / 预计到达、这一段说明、下一时段、营业时间。
 * 纯展示，没有按钮：不能从这里传送或领奖。
 */
export function residentStatusLines(st: ResidentStatusView, lang: SettingsRecord['languageMode']): HTMLElement[] {
  const out: HTMLElement[] = [
    h(
      'p',
      { class: `rs-now is-${st.state}` },
      h('span', { class: 'rs-badge' }, bilingual(st.badgeEn, st.badgeZh, lang)),
      st.state === 'on_the_way'
        ? h('span', { class: 'rs-where' }, st.expectedEn
          ? bilingual(`${st.whereEn} · expected ${st.expectedEn}`, `${st.whereZh} · 预计 ${st.expectedZh} 到达`, lang)
          : bilingual(st.whereEn, st.whereZh, lang))
        : st.state === 'now'
          ? h('span', { class: 'rs-where' }, bilingual(`${st.whereEn} · ${st.activityEn}`, `${st.whereZh} · ${st.activityZh}`, lang))
          : st.state === 'at_home'
            ? h('span', { class: 'rs-where' }, bilingual(st.whereEn, st.whereZh, lang))
            : null,
    ),
  ];
  if (st.noteEn && st.noteEn !== st.badgeEn) out.push(h('p', { class: 'rs-note' }, bilingual(st.noteEn, st.noteZh, lang)));
  if (st.nextEn) out.push(h('p', { class: 'rs-next' }, bilingual(`Next · ${st.nextEn}`, `下一段 · ${st.nextZh}`, lang)));
  if (st.hoursEn) out.push(h('p', { class: 'rs-hours' }, bilingual(`Working hours ${st.hoursEn}`, `营业时间 ${st.hoursZh}`, lang)));
  return out;
}

// ───────────────────── 门牌：在家 / 外出 / 在路上 与敲门冷却（43 号 §4.3 / §11.4 / §14.4）─────────────────────

/** 住宅门牌上一位住户的真实状态：在家 = 时间线上「在家」那段；外出 = 在别处活动；在路上 = 正在回家或出门 */
export type DoorPresence = 'home' | 'away' | 'on_the_way';

export interface ResidentDoorView {
  readonly npcId: string;
  readonly presence: DoorPresence;
  readonly stateEn: string;
  readonly stateZh: string;
  /** 一句话说明：外出时在哪张地图做什么；路上时是正在回家（预计到门）还是正在出门；在家为空串 */
  readonly detailEn: string;
  readonly detailZh: string;
}

const DOOR_STATE: Readonly<Record<DoorPresence, { en: string; zh: string }>> = {
  home: { en: AT_HOME.badgeEn, zh: AT_HOME.badgeZh },
  away: { en: 'Away', zh: '外出' },
  on_the_way: { en: 'On the way', zh: '在路上' },
};

/** 这一段日程是不是回家（最后一站是自家门口） */
function isHomeEntry(timeline: NpcTimeline, entryId: string): boolean {
  const entry = timeline.schedule.entries.find((e) => e.id === entryId);
  return Boolean(entry && entry.stops[entry.stops.length - 1]?.at === timeline.homeExit);
}

/** 路上这一段的预计到门时刻（HH:mm）：从此刻的段往后找到第一段「在家」；找不到为空串 */
function homeEta(timeline: NpcTimeline, placement: NpcPlacement): string {
  const leg = timeline.legs.slice(placement.legIndex).find(isAtHomeLeg);
  if (!leg || leg.end <= leg.start) return '';
  return formatMinuteOfDay(Math.round(leg.start / 60));
}

/**
 * 门牌上的住户状态（只读，不触发编译）：以 worldNpcs 的实际位置为准——被业务借走的人显示真实的「外出」。
 * 没有这位居民的日程、或时间线还没编译好时返回 null。
 */
export function residentDoorStatus(npcId: string, nowMs: number = worldClock.now()): ResidentDoorView | null {
  const st = residentStatus(npcId, nowMs);
  const timeline = worldNpcs.timelineOf(npcId);
  if (!st || !timeline) return null;
  if (st.state === 'at_home') return { npcId, presence: 'home', stateEn: DOOR_STATE.home.en, stateZh: DOOR_STATE.home.zh, detailEn: '', detailZh: '' };
  if (st.state === 'on_the_way') {
    const placement = worldNpcs.placement(npcId, nowMs);
    const goingHome = Boolean(placement && isHomeEntry(timeline, placement.entryId));
    if (!goingHome) return { npcId, presence: 'on_the_way', stateEn: DOOR_STATE.on_the_way.en, stateZh: DOOR_STATE.on_the_way.zh, detailEn: 'Going out', detailZh: '正在出门' };
    const eta = placement ? homeEta(timeline, placement) : '';
    return {
      npcId, presence: 'on_the_way', stateEn: DOOR_STATE.on_the_way.en, stateZh: DOOR_STATE.on_the_way.zh,
      detailEn: eta ? `Going home · expected ${eta}` : 'Going home',
      detailZh: eta ? `正在回家 · 预计 ${eta} 到家` : '正在回家',
    };
  }
  // 没有住宅的（匿名来客）offstage 不上门牌；到这里的一律是「外出」
  return {
    npcId,
    presence: 'away',
    stateEn: DOOR_STATE.away.en,
    stateZh: DOOR_STATE.away.zh,
    detailEn: st.whereEn && st.activityEn ? `${st.whereEn} · ${st.activityEn}` : '',
    detailZh: st.whereZh && st.activityZh ? `${st.whereZh} · ${st.activityZh}` : '',
  };
}

/** 敲门冷却（43 号 §14.4）：同一户 2.5 秒内再敲不叠加新的回应；独栋按门、公寓按单元分别记（key 用住宅单元 ID） */
export const KNOCK_COOLDOWN_MS = 2500;

export class KnockCooldown {
  private readonly lastAt = new Map<string, number>();

  /** 这一下敲不敲得响：冷却期内返回 false（调用方什么都不做）；能敲就记下时刻并返回 true */
  tryKnock(key: string, nowMs: number): boolean {
    const last = this.lastAt.get(key);
    if (last !== undefined && nowMs - last < KNOCK_COOLDOWN_MS) return false;
    this.lastAt.set(key, nowMs);
    return true;
  }

  /** 离能再敲还有多久（毫秒） */
  remainingMs(key: string, nowMs: number): number {
    const last = this.lastAt.get(key);
    return last === undefined ? 0 : Math.max(0, KNOCK_COOLDOWN_MS - (nowMs - last));
  }
}
