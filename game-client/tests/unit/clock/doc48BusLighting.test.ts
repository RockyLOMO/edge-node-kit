/**
 * 48 号 §8 / §11.8：公交车灯与公园景观灯的纯时间规则（无 DOM）。
 * 覆盖方案点名的机位：17:59 / 18:30 / 19:30 / 00:30 / 04:30 / 06:00，
 * 公园灯 0 → 渐亮 → 全亮 → 凌晨 30%–35% → 关，入库车熄火，刹车灯 / 门灯与行车灯互不相干。
 */
import { describe, expect, it } from 'vitest';
import { computeLighting } from '../../../src/core/scene/clock/worldClock';
import type { BusPhase } from '../../../src/core/scene/bus_company/busContracts';
import {
  busArtKey,
  busLightingAt,
  busLightingKey,
  busLightsForPhase,
  parkLampBrightness,
  type BusLightMode,
  type ParkLampKind,
} from '../../../src/core/scene/bus_company/busLighting';

const at = (hh: number, mm = 0): number => hh * 60 + mm;
const ALL_PHASES: readonly BusPhase[] = ['parked', 'ready', 'cruise', 'slow', 'stopped', 'approach', 'boarding', 'depart', 'returning'];

describe('48 号 §8 — 行车灯：18:00 前 off、18–19 dusk、19–06 night、06 关', () => {
  it('方案点名的六个机位', () => {
    expect(busLightingAt(at(17, 59)).lights).toBe('off');
    expect(busLightingAt(at(18, 30)).lights).toBe('dusk');
    expect(busLightingAt(at(19, 30)).lights).toBe('night');
    expect(busLightingAt(at(0, 30)).lights).toBe('night');
    expect(busLightingAt(at(4, 30)).lights).toBe('night');
    expect(busLightingAt(at(6, 0)).lights).toBe('off');
  });

  it('边界：18:00 整开 dusk、19:00 整全亮；23:59 仍全亮、00:00 不灭；05:59 亮、06:00 关；中午与 07:00 首班都不开', () => {
    expect(busLightingAt(at(17, 59) + 0.999).lights).toBe('off');
    expect(busLightingAt(at(18, 0)).lights).toBe('dusk');
    expect(busLightingAt(at(18, 59) + 0.999).lights).toBe('dusk');
    expect(busLightingAt(at(19, 0)).lights).toBe('night');
    expect(busLightingAt(at(23, 59) + 0.999).lights).toBe('night');
    expect(busLightingAt(at(5, 59) + 0.999).lights).toBe('night');
    expect(busLightingAt(at(7, 0)).lights).toBe('off');
    expect(busLightingAt(at(12, 0)).lights).toBe('off');
  });

  it('负数 / 超过一天的分钟数按一天取模', () => {
    expect(busLightingAt(at(19, 30) - 1440).lights).toBe('night');
    expect(busLightingAt(at(19, 30) + 1440 * 3).park).toBe(1);
  });
});

describe('48 号 §8 — 入库的车熄火，只留车库安全灯', () => {
  it('parked / ready 的车任何时刻都是 off，其余阶段跟时间', () => {
    for (const lights of ['off', 'dusk', 'night'] as const satisfies readonly BusLightMode[]) {
      for (const phase of ALL_PHASES) {
        const want: BusLightMode = phase === 'parked' || phase === 'ready' ? 'off' : lights;
        expect(busLightsForPhase(phase, lights), `${phase} @ ${lights}`).toBe(want);
      }
    }
  });

  it('收班后（22:00 之后、次日 07:00 之前）四辆车都停在车位上：夜间按熄火画', () => {
    const lights = busLightingAt(at(23, 0)).lights;
    expect(lights).toBe('night');
    expect(busLightsForPhase('parked', lights)).toBe('off');
    expect(busLightsForPhase('returning', busLightingAt(at(22, 10)).lights)).toBe('night');
  });

  it('路灯（车库安全灯跟随的那条曲线）凌晨不关、06:00 才关：既有 computeLighting 原样不动', () => {
    expect(computeLighting(at(3, 0)).streetLamp).toBe(1);
    expect(computeLighting(at(5, 59)).streetLamp).toBe(1);
    expect(computeLighting(at(6, 0)).streetLamp).toBe(0);
    expect(computeLighting(at(12, 0)).streetLamp).toBe(0);
  });
});

describe('48 号 §8 — 公园景观灯：0 → 渐亮 → 1 → 凌晨 30%–35% → 0', () => {
  const KINDS: readonly ParkLampKind[] = ['mushroom', 'star', 'tree_string', 'fountain', 'lotus'];

  it('白天为 0；18:00→19:00 线性渐亮；19:00–24:00 全亮', () => {
    expect(busLightingAt(at(12, 0)).park).toBe(0);
    expect(busLightingAt(at(17, 59)).park).toBe(0);
    expect(busLightingAt(at(18, 0)).park).toBe(0);
    expect(busLightingAt(at(18, 15)).park).toBeCloseTo(0.25, 5);
    expect(busLightingAt(at(18, 30)).park).toBeCloseTo(0.5, 5);
    expect(busLightingAt(at(18, 45)).park).toBeCloseTo(0.75, 5);
    for (const k of KINDS) expect(parkLampBrightness(busLightingAt(at(18, 30)), k), k).toBeCloseTo(0.5, 5);
    expect(busLightingAt(at(19, 0)).park).toBe(1);
    expect(busLightingAt(at(21, 0)).park).toBe(1);
    expect(busLightingAt(at(23, 59)).park).toBe(1);
    expect(busLightingAt(at(23, 59)).parkLate).toBe(0);
  });

  it('凌晨 00:00–06:00 调暗：蘑菇灯 / 星星灯 / 串灯 35%，喷泉灯 / 荷花灯 30%，落在 0.30–0.35', () => {
    for (const minute of [at(0, 0), at(0, 30), at(4, 30), at(5, 59)]) {
      const state = busLightingAt(minute);
      expect(state.parkLate, `${minute}`).toBe(1);
      expect(state.park, `${minute}`).toBe(1);
      for (const k of KINDS) {
        const brightness = parkLampBrightness(state, k);
        expect(brightness, `${k} @ ${minute}`).toBeGreaterThanOrEqual(0.3);
        expect(brightness, `${k} @ ${minute}`).toBeLessThanOrEqual(0.35);
      }
      expect(parkLampBrightness(state, 'mushroom')).toBeCloseTo(0.35, 5);
      expect(parkLampBrightness(state, 'fountain')).toBeCloseTo(0.3, 5);
    }
  });

  it('06:00 关：parkLate 归零、亮度归零', () => {
    expect(busLightingAt(at(6, 0))).toEqual({ lights: 'off', park: 0, parkLate: 0 });
    expect(busLightingAt(at(9, 0)).park).toBe(0);
  });

  it('渐亮一小时里量化成 20 档（含 0 和 1 共 21 个取值）：黄昏里每 3 分钟才变一次键，不在边界上重复写 DOM', () => {
    // 18:12（t=4/20）与 18:13 落在同一档；18:15（5/20）是下一档
    expect(busLightingKey(at(18, 12))).toBe(busLightingKey(at(18, 13)));
    expect(busLightingKey(at(18, 12))).not.toBe(busLightingKey(at(18, 15)));
    const keys = new Set<string>();
    for (let m = at(18, 0); m < at(19, 0); m += 1) keys.add(busLightingKey(m));
    expect(keys.size).toBe(21);
    // 一整个白天与清晨都是同一个键
    expect(busLightingKey(at(6, 0))).toBe(busLightingKey(at(10, 0)));
    expect(busLightingKey(at(10, 0))).toBe(busLightingKey(at(16, 59)));
    // 夜里全亮与凌晨调暗是两个键
    expect(busLightingKey(at(20, 0))).not.toBe(busLightingKey(at(0, 30)));
  });
});

describe('48 号 §8 — 刹车灯、门灯与行车灯互不相干', () => {
  it('车身美术的三个选项各占缓存键的一位：任何一项变了都要重画，没变就不重画', () => {
    const modes: readonly BusLightMode[] = ['off', 'dusk', 'night'];
    const keys = new Set<string>();
    for (const lights of modes) {
      for (const door of [false, true]) {
        for (const brake of [false, true]) keys.add(busArtKey(door, brake, lights));
      }
    }
    expect(keys.size).toBe(12);
    // 白天踩刹车：键变了（刹车灯白天也亮），但只是刹车那一位
    expect(busArtKey(false, true, 'off')).not.toBe(busArtKey(false, false, 'off'));
    // 夜里开门：键变了（门灯跟着门），与行车灯无关
    expect(busArtKey(true, false, 'night')).not.toBe(busArtKey(false, false, 'night'));
    expect(busArtKey(true, false, 'off')).not.toBe(busArtKey(false, false, 'off'));
    // 入库熄火：夜里从 cruise 变 parked，行车灯那一位变回 off
    expect(busArtKey(false, false, busLightsForPhase('parked', 'night'))).toBe(busArtKey(false, false, 'off'));
  });
});
