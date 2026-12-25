/**
 * 卧室 V3 局部窗帘、床头灯与窗户天气交互辅助（M4）：
 * - 窗帘独立按房间保存（zoneStates.bedroom / zoneStates.living），卧室拉帘不影响客厅；
 * - 支持点击开关与横向拖拽调节窗帘开合度；
 * - 床头灯独立开关并伴随局部暖光晕；
 * - 点击窗玻璃朗读当前天气英文。
 */
import type { RoomRecord, RoomWeather } from '../../core/types';
import type { HomeZoneId } from '../../core/home/room';
import type { WeatherCondition } from '../../../../shared/weather/weather';
import { weatherPhraseFor, type WeatherPhrase } from '../../core/scene/weather/weatherWords';

export function isZoneCurtainsOpen(room: RoomRecord, zone: HomeZoneId): boolean {
  const zs = room.zoneStates?.[zone];
  if (zs && typeof zs.curtainsOpen === 'boolean') return zs.curtainsOpen;
  return room.curtainsOpen !== false;
}

export function zoneCurtainRatio(room: RoomRecord, zone: HomeZoneId): number {
  const zs = room.zoneStates?.[zone];
  if (zs && typeof zs.curtainRatio === 'number') return Math.max(0, Math.min(1, zs.curtainRatio));
  return isZoneCurtainsOpen(room, zone) ? 1 : 0;
}

export function isZoneLightOn(room: RoomRecord, zone: HomeZoneId): boolean {
  return Boolean(room.zoneStates?.[zone]?.lightOn);
}

const LEGACY_CONDITION: Record<RoomWeather, WeatherCondition> = {
  sunny: { phenomenon: 'clear', intensity: 0 },
  rainy: { phenomenon: 'rain', intensity: 2 },
  snowy: { phenomenon: 'snow', intensity: 2 },
};

/**
 * 点窗玻璃时读的天气句子。
 * 50 号起小屋窗外是真实（或魔法）天气，用 weatherPhraseForCondition；旧存档里的三种天气（晴 / 雨 / 雪）还认得，按「晴 / 中雨 / 中雪」说。
 */
export function weatherPhraseForCondition(condition: WeatherCondition | null | undefined): WeatherPhrase {
  return weatherPhraseFor(condition);
}

export function weatherPhraseForWindow(weather: RoomWeather): WeatherPhrase {
  return weatherPhraseFor(LEGACY_CONDITION[weather]);
}
