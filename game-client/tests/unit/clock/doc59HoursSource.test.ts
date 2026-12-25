/**
 * 59 号 §5.2（H-SOURCE / F14）：营业时间只有一个来源——shared/clock/worldSchedule.ts 的 VENUE_HOURS 与 BUS_DRIVER_SHIFT_CUTOFF。
 *
 * 本文件钉住两件事：
 * 1. 等值：游戏里每一处营业 / 班次表（公交 BUS_SERVICE、居民日程的在岗窗口 DUTY_*、美容院 Anna 的在岗窗口、
 *    服务层的 venueOperatingHours、公交站面板的收班文案）都与 shared 那张表逐项同值——先证明值相等，再允许旧表改成派生；
 * 2. 来源：直接读源文件扫描，这些声明里不再手抄任何小时算式（n * 60）或 'HH:mm' 字面量，全部写成对 shared 表的引用。
 *    shared/bus_company/bus.ts 的 BUS_LAST_DRIVER_TASK_MINUTE 是有意保留的同值孪生（shared 模块互不 import，
 *    game-server/tests/service/doc59ServiceLifecycle.test.ts 也钉了它），不在这个扫描范围里。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUS_LAST_DRIVER_TASK_MINUTE } from '../../../../shared/bus_company/bus';
import {
  BUS_DRIVER_SHIFT_CUTOFF,
  formatMinuteOfDay,
  isShopOpenAt,
  isShopOpenAtInstant,
  minutesUntilNextOpen,
  SHOP_CLOSE_GRACE_MINUTES,
  VENUE_HOURS,
} from '../../../../shared/clock/worldSchedule';
import { BUS_SERVICE } from '../../../src/core/scene/bus_company/busContracts';
import { DUTY_BANK, DUTY_HAIR_SALON, DUTY_MARKET, RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { venueOperatingHours } from '../../../src/core/service/serviceClocks';
import { busStopPanel, type BusStopPanelFacts } from '../../../src/ui/scene/bus_company/busPanels';
import type { ObjectMenuConfig } from '../../../src/ui/scene/interaction/objectActionMenu';

const srcOf = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

/** 取 `export const <name> = …;` 这一条声明的源码（到第一个分号为止），扫描只针对它，不误伤同文件里的日程数据 */
function declarationOf(src: string, name: string): string {
  const start = src.indexOf(`export const ${name}`);
  expect(start, `${name} 声明应存在`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(';', start);
  expect(end, `${name} 声明应有结尾分号`).toBeGreaterThanOrEqual(0);
  return src.slice(start, end + 1);
}

/** 小时算式（7 * 60、21 * 60 + 45……）与 'HH:mm' 字面量都不允许出现在派生声明里 */
const HOUR_ARITHMETIC = /\d+\s*\*\s*60/;
const HH_MM_LITERAL = /'(?:[01]?\d|2[0-3]):[0-5]\d'/;

describe('59 号 H-SOURCE：每一处营业 / 班次表都与 shared/worldSchedule 同值', () => {
  it('五家营业场所的表：超市 08:00–21:00、银行 09:00–19:00、公交 07:00–22:00、美容院 08:00–21:00、时尚馆 09:00–20:00；司机截止 21:45、宽限 2 分钟', () => {
    expect(VENUE_HOURS).toEqual({
      supermarket: { openMinute: 8 * 60, closeMinute: 21 * 60 },
      bank: { openMinute: 9 * 60, closeMinute: 19 * 60 },
      bus_company: { openMinute: 7 * 60, closeMinute: 22 * 60 },
      hair_salon: { openMinute: 8 * 60, closeMinute: 21 * 60 },
      boutique: { openMinute: 9 * 60, closeMinute: 20 * 60 },
    });
    expect(BUS_DRIVER_SHIFT_CUTOFF).toBe(21 * 60 + 45);
    expect(SHOP_CLOSE_GRACE_MINUTES).toBe(2);
    // shared/bus_company/bus.ts 的同值孪生（shared 模块互不 import；服务端 doc59ServiceLifecycle 也钉这一条）
    expect(BUS_LAST_DRIVER_TASK_MINUTE).toBe(BUS_DRIVER_SHIFT_CUTOFF);
  });

  it('公交 BUS_SERVICE（busContracts.ts）：营业与末班截止 = VENUE_HOURS.bus_company + BUS_DRIVER_SHIFT_CUTOFF', () => {
    expect(BUS_SERVICE.openMinute).toBe(VENUE_HOURS.bus_company.openMinute);
    expect(BUS_SERVICE.closeMinute).toBe(VENUE_HOURS.bus_company.closeMinute);
    expect(BUS_SERVICE.lastDriverTaskMinute).toBe(BUS_DRIVER_SHIFT_CUTOFF);
    // 值也没变（等值重构）：07:00–22:00、21:45
    expect(BUS_SERVICE).toEqual({ openMinute: 420, closeMinute: 1320, lastDriverTaskMinute: 1305 });
  });

  it('居民日程的在岗窗口（npcSchedules.ts）：DUTY_MARKET / DUTY_BANK / DUTY_HAIR_SALON = 对应店的 VENUE_HOURS', () => {
    expect(DUTY_MARKET).toEqual({ mapId: 'supermarket', from: VENUE_HOURS.supermarket.openMinute, to: VENUE_HOURS.supermarket.closeMinute });
    expect(DUTY_BANK).toEqual({ mapId: 'bank', from: VENUE_HOURS.bank.openMinute, to: VENUE_HOURS.bank.closeMinute });
    expect(DUTY_HAIR_SALON).toEqual({ mapId: 'hair_salon', from: VENUE_HOURS.hair_salon.openMinute, to: VENUE_HOURS.hair_salon.closeMinute });
    // Anna 在星光美容院单一真实在岗（52 号 R01）：她的在岗窗口就是美容院营业表，不再是另一份手写数据
    const anna = RESIDENT_SCHEDULES.find((s) => s.npcId === 'anna');
    expect(anna?.duty).toEqual({ mapId: 'hair_salon', from: 8 * 60, to: 21 * 60 });
    expect(anna?.duty?.from).toBe(DUTY_HAIR_SALON.from);
    expect(anna?.duty?.to).toBe(DUTY_HAIR_SALON.to);
  });

  it('服务层 venueOperatingHours（serviceClocks.ts）：五家店逐字段 = VENUE_HOURS，司机截止 = BUS_DRIVER_SHIFT_CUTOFF 且只约束司机', () => {
    expect(venueOperatingHours('supermarket')).toEqual(VENUE_HOURS.supermarket);
    expect(venueOperatingHours('bank')).toEqual(VENUE_HOURS.bank);
    expect(venueOperatingHours('boutique')).toEqual(VENUE_HOURS.boutique);
    expect(venueOperatingHours('hair_salon')).toEqual(VENUE_HOURS.hair_salon);
    expect(venueOperatingHours('bus_company')).toEqual({
      openMinute: VENUE_HOURS.bus_company.openMinute,
      closeMinute: VENUE_HOURS.bus_company.closeMinute,
      shiftCutoffMinute: BUS_DRIVER_SHIFT_CUTOFF,
      shiftCutoffRoleIds: ['driver'],
    });
  });

  it('公交站面板的收班文案由 formatMinuteOfDay 生成，不写死 7:00 / 22:00', () => {
    const facts: BusStopPanelFacts = { offline: false, serviceOpen: false, walletCoins: 0, cardRides: null };
    const panel: ObjectMenuConfig = busStopPanel({
      view: 'lines',
      stopId: 'bus_market',
      routeId: null,
      toStop: null,
      etaMs: null,
      facts,
      languageMode: 'en-zh',
      target: { targetId: 'sign_bus_market', worldX: 0, worldY: 0, worldWidth: 10, worldHeight: 10 },
      onListenNoun: () => undefined,
      onClose: () => undefined,
      handlers: { onChooseLine: () => undefined, onChooseDestination: () => undefined, onStopWaiting: () => undefined, onPay: () => undefined },
    });
    const open = formatMinuteOfDay(VENUE_HOURS.bus_company.openMinute);
    const close = formatMinuteOfDay(VENUE_HOURS.bus_company.closeMinute);
    expect(panel.subtitleEn).toBe(`Service closed · Buses run ${open} – ${close}`);
    expect(panel.subtitleZh).toBe(`已收班 · 公交 ${open} – ${close} 运行`);
    // 现网显示格式（与场景里其它「07:00–22:00」写法一致，补零）
    expect(panel.subtitleEn).toContain('07:00');
    expect(panel.subtitleEn).toContain('22:00');
  });

  it('跨日语义（表驱动，不跨午夜）：23:59 / 00:00 / 开门前 1 分钟都关，开门那一刻开；距下次开门跨夜按整夜算', () => {
    for (const shop of ['supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique'] as const) {
      const h = VENUE_HOURS[shop];
      expect(isShopOpenAt(shop, h.openMinute)).toBe(true);
      expect(isShopOpenAt(shop, h.openMinute - 1)).toBe(false);
      expect(isShopOpenAt(shop, h.closeMinute - 1)).toBe(true);
      expect(isShopOpenAt(shop, h.closeMinute)).toBe(false);
      expect(isShopOpenAt(shop, 0)).toBe(false);
      expect(isShopOpenAt(shop, 1439)).toBe(false);
      // 跨夜：打烊后距下次开门 = 当夜剩余 + 次日到开门（公交 23:00 → 07:00 = 480 分钟）
      expect(minutesUntilNextOpen(shop, 23 * 60)).toBe(1440 - 23 * 60 + h.openMinute);
      expect(minutesUntilNextOpen(shop, h.openMinute)).toBe(0);
    }
    // 真实毫秒投影（Asia/Shanghai）：2026-12-14 23:30 当地 = 15:30 UTC，五家全关；次日 07:00 当地公交开、超市未开
    expect(isShopOpenAtInstant('bus_company', Date.UTC(2026, 11, 14, 15, 30))).toBe(false);
    expect(isShopOpenAtInstant('bus_company', Date.UTC(2026, 11, 13, 23, 0))).toBe(true);
    expect(isShopOpenAtInstant('supermarket', Date.UTC(2026, 11, 13, 23, 0))).toBe(false);
    expect(isShopOpenAtInstant('supermarket', Date.UTC(2026, 11, 14, 0, 0))).toBe(true);
  });
});

describe('59 号 H-SOURCE：源文件扫描——派生声明里不再手抄小时', () => {
  it('busContracts.ts 的 BUS_SERVICE 只引用已发布规则，没有 n*60 算式或 HH:mm 字面量', () => {
    const src = srcOf('../../../src/core/scene/bus_company/busContracts.ts');
    const decl = src.slice(src.indexOf('export const BUS_SERVICE'), src.indexOf('\n};', src.indexOf('export const BUS_SERVICE')));
    expect(decl).toContain('worldClock.settings.hours.bus_company');
    expect(decl).toContain('worldClock.settings.driver.cutoff');
    expect(decl).not.toMatch(HOUR_ARITHMETIC);
    expect(decl).not.toMatch(HH_MM_LITERAL);
  });

  it('npcSchedules.ts 的三个在岗窗口只引用 VENUE_HOURS；Anna 的在岗窗口用 DUTY_HAIR_SALON，不再内联手写', () => {
    const src = srcOf('../../../src/core/scene/actor/npcSchedules.ts');
    for (const [name, venue] of [
      ['DUTY_MARKET', 'supermarket'],
      ['DUTY_BANK', 'bank'],
      ['DUTY_HAIR_SALON', 'hair_salon'],
    ] as const) {
      const decl = declarationOf(src, name);
      expect(decl, name).toContain(`VENUE_HOURS.${venue}`);
      expect(decl, name).not.toMatch(HOUR_ARITHMETIC);
      expect(decl, name).not.toMatch(HH_MM_LITERAL);
      expect(decl, name).not.toContain("t('");
    }
    // Anna 的日程（52 号 R01）：第四个参数是在岗窗口，必须是 DUTY_HAIR_SALON，不再出现内联的 hair_salon 窗口字面量
    expect(src).not.toMatch(/mapId:\s*'hair_salon',\s*from:\s*t\(/);
    const annaAt = src.indexOf("'anna'");
    expect(annaAt).toBeGreaterThanOrEqual(0);
    const annaBlockEnd = src.indexOf('resident(', annaAt + 10);
    expect(annaBlockEnd).toBeGreaterThan(annaAt);
    expect(src.slice(annaAt, annaBlockEnd)).toContain('DUTY_HAIR_SALON');
  });

  it('busPanels.ts 全文不再出现任何 HH:mm 时间字面量，收班文案用 formatMinuteOfDay 拼', () => {
    const src = srcOf('../../../src/ui/scene/bus_company/busPanels.ts');
    expect(src).not.toMatch(/(?:[01]?\d|2[0-3]):[0-5]\d/);
    expect(src).toContain('formatMinuteOfDay');
  });

  it('hairSalon.ts：打烊提示给 minutesUntilNextOpen 传当日分钟、文案从营业表生成；在岗判断不再手写 +8 小时', () => {
    const src = srcOf('../../../src/scenes/hair_salon/hairSalon.ts');
    expect(src).not.toContain("+ 8 * 60");
    expect(src).not.toMatch(/minutesUntilNextOpen\('hair_salon',\s*worldClock\.now\(\)\)/);
    expect(src).toMatch(/minutesUntilNextOpen\('hair_salon',\s*venueMinuteOfDay\(/);
    expect(src).not.toContain('星光美容院营业时间 08:00–21:00');
    expect(src).toMatch(/formatMinuteOfDay\(hours\.openMinute\)/);
  });
});
