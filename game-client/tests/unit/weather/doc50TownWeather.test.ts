/**
 * 50 号 M4（小镇部分）§6.2 / §7.2 / §9 + 环境白噪音映射：
 * - 4 处公共动物小屋（144×80、容量 2）经同一 PropAuditor 落位，零 issues，不占车道 / 斑马线 / 站台 / 车库 / 建筑 / 48 灯，
 *   且既有 724 件景物一格不动；
 * - 避雨点派生（4 动物小屋 / 8 候车亭 / 建筑屋檐 / 树下）；
 * - 小镇公园动物避雨策略：小雨稳定种子约 70%、中大雨雪 100%、大雨大雪排除树下、拥挤惩罚 60u / 占用、
 *   小鸭先安全上岸再走去小屋（不瞬移）、30 秒重规划间隔、雨停 5 分钟 + 0..60 秒稳定错峰恢复；
 * - 小镇积雪 / 湿润 / 积水材质覆盖：110 棵树（8 母版）、26 栋建筑、公交车顶与地面层（车道标线在积雪 / 湿润之上）；
 * - 雨雪与晨雾环境音模式映射。
 */
import { describe, expect, it } from 'vitest';
import { TOWN_BUILDINGS, TOWN_BUS_STOPS, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import {
  TOWN_ANIMAL_SHELTER_SEEDS,
  TOWN_PARK_ANIMALS,
  isParkLamp,
  townAnimalShelters,
  townPropNavRect,
  townProps,
} from '../../../src/core/scene/town/townProps';
import { buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import {
  ANIMAL_CROWDING_PENALTY,
  ANIMAL_RECOVERY_STAGGER_MS,
  ANIMAL_SHELTER_GOOD_WEATHER_MS,
  ANIMAL_SHELTER_REPLAN_MS,
  POND_DUCK_EXIT_BANK,
  animalLightRainShelters,
  animalRecoveryDelayMs,
  animalSeeksShelter,
  createTownAnimalState,
  isHeavyShelterWeather,
  pickTownShelter,
  shelterSlotKey,
  stepTownAnimal,
} from '../../../src/core/scene/town/townAnimalShelter';
import { HOME_UNITS } from '../../../src/core/scene/town/townHomes';
import { renderTownPropInner, townPropBounds, townPropSymbols } from '../../../src/renderers/town/townProps';
import { townFacadeArt } from '../../../src/renderers/town/townFacades';
import { townGroundMarkup, townWeatherStyleVars } from '../../../src/renderers/town/townGround';
import { renderBusInner } from '../../../src/renderers/bus_company/busArt';
import { weatherFxPlan } from '../../../src/core/scene/weather/weatherFx';
import { weatherAmbientModeOf } from '../../../src/ui/voice/audio';
import type { WeatherCondition, WeatherIntensity } from '../../../../shared/weather/weather';

const cond = (phenomenon: WeatherCondition['phenomenon'], intensity: WeatherIntensity = 1): WeatherCondition => ({ phenomenon, intensity });
const props = townProps();
const net = buildTownRoadNetwork();

describe('50 号 §6.2：4 处小镇公共动物小屋', () => {
  it('4 处小屋全部经 PropAuditor 合法落位、零 issues、不压车道 / 斑马线 / 站台 / 建筑 / 48 灯，门牌逐户对应，其余景物数量不变', () => {
    expect(TOWN_ANIMAL_SHELTER_SEEDS.map((s) => s.id)).toEqual([
      'shelter_park_01',
      'shelter_park_02',
      'shelter_east_home',
      'shelter_south_home',
    ]);
    expect(props.shelters).toHaveLength(4);
    expect(props.issues).toEqual([]);
    const plates = props.byKind('town.doorplate');
    expect(plates.map(p => p.unitId).sort()).toEqual(HOME_UNITS.map(u => u.unitId).sort());
    expect(props.all.length - plates.length).toBe(707);
    expect(props.byKind('town.animal_shelter')).toHaveLength(4);
    const parkLamps = props.all.filter(isParkLamp);
    for (const s of props.shelters) {
      expect(props.byId(s.id)).toBe(s);
      const r = townPropNavRect(s)!;
      expect(r.w).toBeGreaterThanOrEqual(130);
      expect(net.isOnVehicle(s.x, s.y), `${s.id} 不压车道`).toBe(false);
      expect(net.isOnCrosswalk(s.x, s.y), `${s.id} 不压斑马线`).toBe(false);
      for (const stop of TOWN_BUS_STOPS) {
        const hit = r.x < stop.rect.x + stop.rect.w && r.x + r.w > stop.rect.x && r.y < stop.rect.y + stop.rect.h && r.y + r.h > stop.rect.y;
        expect(hit, `${s.id} 不占公交站 ${stop.id}`).toBe(false);
      }
      for (const l of parkLamps) {
        expect(Math.hypot(s.x - l.x, s.y - l.y), `${s.id} 避开灯 ${l.id}`).toBeGreaterThanOrEqual(42);
      }
      expect(renderTownPropInner(s)).toBe('<use href="#twp_animal_shelter"/>');
      expect(townPropBounds(s)).toEqual({ offsetX: -76, offsetY: -84, width: 152, height: 92 });
    }
    // 导航网格照常建成（包含 4 处小屋的后墙碰撞）
    const nav = buildTownNavGrid();
    expect(nav.cols).toBeGreaterThan(100);
  });

  it('避雨锚点派生：4 处动物小屋（容量 2）+ 8 处候车亭（容量 1）+ 建筑屋檐（不挡主门）+ 树下（无顶棚）', () => {
    const shelters = townAnimalShelters(props);
    const byKind = (kind: string) => shelters.filter((s) => s.kind === kind);
    expect(byKind('animal_shelter')).toHaveLength(4);
    expect(byKind('animal_shelter').every((s) => s.roofed && s.capacity === 2 && s.spots.length === 2)).toBe(true);
    expect(byKind('bus_shelter')).toHaveLength(8);
    expect(byKind('bus_shelter').every((s) => s.roofed && s.capacity === 1)).toBe(true);
    expect(byKind('building_eave').length).toBeGreaterThan(10);
    for (const e of byKind('building_eave')) {
      const b = TOWN_BUILDINGS.find((x) => `eave_bld_${x.id}` === e.id)!;
      expect(Math.abs(e.entry.x - b.door.x), `${e.id} 不挡主门`).toBeGreaterThanOrEqual(56);
      expect(e.entry.y).toBeGreaterThan(buildingBaseY(b));
    }
    expect(byKind('tree').length).toBe(110);
    expect(byKind('tree').every((s) => !s.roofed && s.capacity === 1)).toBe(true);
  });
});

describe('50 号 §6.2：公园动物避雨与错峰恢复', () => {
  it('小雨稳定随机约 70% 避雨；中 / 大雨、雪、雨夹雪、浓雾、极冷 100% 避雨；晴 / 阴 / 未知不避雨', () => {
    let yes = 0;
    for (let i = 0; i < 200; i++) {
      const id = `animal_sample_${i}`;
      const a = animalLightRainShelters(id);
      expect(animalLightRainShelters(id)).toBe(a);
      if (a) yes += 1;
    }
    expect(yes / 200).toBeGreaterThan(0.6);
    expect(yes / 200).toBeLessThan(0.8);

    for (const a of TOWN_PARK_ANIMALS) {
      expect(animalSeeksShelter(a.id, cond('rain', 2), 12)).toBe(true);
      expect(animalSeeksShelter(a.id, cond('rain', 3), 12)).toBe(true);
      expect(animalSeeksShelter(a.id, cond('snow', 1), -2)).toBe(true);
      expect(animalSeeksShelter(a.id, cond('sleet', 1), 0)).toBe(true);
      expect(animalSeeksShelter(a.id, cond('fog', 2), 10)).toBe(true);
      expect(animalSeeksShelter(a.id, cond('clear', 0), -1)).toBe(true);
      expect(animalSeeksShelter(a.id, cond('clear', 0), 15)).toBe(false);
      expect(animalSeeksShelter(a.id, cond('cloudy', 0), 15)).toBe(false);
      expect(animalSeeksShelter(a.id, cond('fog', 1), 15)).toBe(false);
      expect(animalSeeksShelter(a.id, cond('unknown', 0), null)).toBe(false);
    }
    expect(isHeavyShelterWeather(cond('rain', 3))).toBe(true);
    expect(isHeavyShelterWeather(cond('snow', 3))).toBe(true);
    expect(isHeavyShelterWeather(cond('rain', 2))).toBe(false);
  });

  it('候选评分 = 距离 + 拥挤惩罚 60u / 占用；大雨 / 大雪排除无顶棚树下；容量满员切换下一候选', () => {
    expect(ANIMAL_CROWDING_PENALTY).toBe(60);
    const occ = new OccupancyManager();
    const shelters = [
      { id: 'tree_close', kind: 'tree' as const, roofed: false, capacity: 1, entry: { x: 10, y: 0 }, spots: [{ x: 10, y: 0 }] },
      { id: 'shelter_a', kind: 'animal_shelter' as const, roofed: true, capacity: 2, entry: { x: 100, y: 0 }, spots: [{ x: 90, y: 0 }, { x: 110, y: 0 }] },
      { id: 'shelter_b', kind: 'animal_shelter' as const, roofed: true, capacity: 2, entry: { x: 140, y: 0 }, spots: [{ x: 130, y: 0 }, { x: 150, y: 0 }] },
    ];
    // 重雨排除树下
    expect(pickTownShelter('a1', { x: 0, y: 0 }, shelters, occ, true)!.shelter.id).toBe('shelter_a');
    // shelter_a 被占 1 格后：100 + 60 = 160 > 140 → 转选 shelter_b
    occ.reserve(shelterSlotKey('shelter_a', 0), 'animal:other1', 1, 1);
    expect(pickTownShelter('a2', { x: 0, y: 0 }, shelters, occ, true)!.shelter.id).toBe('shelter_b');
    // shelter_b 满员后回选 shelter_a 的第 2 格（slot = 1）
    occ.reserve(shelterSlotKey('shelter_b', 0), 'animal:other2', 2, 1);
    occ.reserve(shelterSlotKey('shelter_b', 1), 'animal:other3', 3, 1);
    const p3 = pickTownShelter('a3', { x: 0, y: 0 }, shelters, occ, true)!;
    expect(p3).toMatchObject({ shelter: { id: 'shelter_a' }, slot: 1 });
  });

  it('池塘小鸭遇大雨先安全上岸再去动物小屋（不瞬移）；雨停 5 分钟后按稳定 0..60 秒延迟错峰恢复', () => {
    const shelters = townAnimalShelters(props);
    const occ = new OccupancyManager();
    const duckDef = TOWN_PARK_ANIMALS.find((a) => a.id === 'park_duck')!;
    const rabbitDef = TOWN_PARK_ANIMALS.find((a) => a.id === 'park_rabbit')!;
    const duck = createTownAnimalState(duckDef);
    const rabbit = createTownAnimalState(rabbitDef);
    let now = 1_000_000;
    const seenDuckPhases: string[] = [];
    let maxStep = 0;

    // 1) 下大雨：小鸭先 exit_water 到池岸，再去避雨小屋 sheltered
    for (let i = 0; i < 600 && (duck.phase !== 'sheltered' || rabbit.phase !== 'sheltered'); i++) {
      now += 100;
      const px = duck.x;
      const py = duck.y;
      stepTownAnimal(duck, 100, shelters, occ, { nowMs: now, condition: cond('rain', 3), temperatureC: 10, goodForMs: 0, allowMotion: true });
      stepTownAnimal(rabbit, 100, shelters, occ, { nowMs: now, condition: cond('rain', 3), temperatureC: 10, goodForMs: 0, allowMotion: true });
      maxStep = Math.max(maxStep, Math.hypot(duck.x - px, duck.y - py));
      if (seenDuckPhases.at(-1) !== duck.phase) seenDuckPhases.push(duck.phase);
    }
    expect(seenDuckPhases).toEqual(['exit_water', 'to_shelter', 'sheltered']);
    expect(duck.shelterId).toBe('shelter_park_02');
    expect(rabbit.shelterId).toBe('shelter_park_01');
    expect(maxStep, 'no teleport while exiting pond or seeking shelter').toBeLessThan(15);
    expect(POND_DUCK_EXIT_BANK.y).toBeGreaterThan(duckDef.y);
    expect(ANIMAL_SHELTER_REPLAN_MS).toBe(30_000);

    // 2) 雨刚停（才适宜 1 分钟）：两只都留在屋里不抖动
    now += 60_000;
    stepTownAnimal(duck, 100, shelters, occ, { nowMs: now, condition: cond('clear', 0), temperatureC: 18, goodForMs: 60_000, allowMotion: true });
    stepTownAnimal(rabbit, 100, shelters, occ, { nowMs: now, condition: cond('clear', 0), temperatureC: 18, goodForMs: 60_000, allowMotion: true });
    expect(duck.phase).toBe('sheltered');
    expect(rabbit.phase).toBe('sheltered');

    // 3) 错峰恢复延迟：各动物稳定落在 0..60 秒且互不相同
    const dDelay = animalRecoveryDelayMs(duckDef.id);
    const rDelay = animalRecoveryDelayMs(rabbitDef.id);
    expect(dDelay).toBeGreaterThanOrEqual(0);
    expect(dDelay).toBeLessThanOrEqual(ANIMAL_RECOVERY_STAGGER_MS);
    expect(rDelay).not.toBe(dDelay);

    // 4) 连续适宜满 5 分钟 + 较早那只的错峰延迟：一只先走、另一只还在屋里，不全部同帧冲出
    const early = Math.min(dDelay, rDelay);
    const late = Math.max(dDelay, rDelay);
    const midWait = ANIMAL_SHELTER_GOOD_WEATHER_MS + Math.floor((early + late) / 2);
    const baseGoodAt = now + ANIMAL_SHELTER_GOOD_WEATHER_MS;
    stepTownAnimal(duck, 100, shelters, occ, { nowMs: baseGoodAt, condition: cond('clear', 0), temperatureC: 18, goodForMs: ANIMAL_SHELTER_GOOD_WEATHER_MS, allowMotion: true });
    stepTownAnimal(rabbit, 100, shelters, occ, { nowMs: baseGoodAt, condition: cond('clear', 0), temperatureC: 18, goodForMs: ANIMAL_SHELTER_GOOD_WEATHER_MS, allowMotion: true });
    const midTime = baseGoodAt + Math.floor((early + late) / 2);
    stepTownAnimal(duck, 100, shelters, occ, { nowMs: midTime, condition: cond('clear', 0), temperatureC: 18, goodForMs: midWait, allowMotion: true });
    stepTownAnimal(rabbit, 100, shelters, occ, { nowMs: midTime, condition: cond('clear', 0), temperatureC: 18, goodForMs: midWait, allowMotion: true });
    expect([duck.phase === 'returning', rabbit.phase === 'returning'].filter(Boolean)).toHaveLength(1);

    // 5) 超过 5 分钟 + 60 秒：全部恢复并释放占用
    const endTime = baseGoodAt + ANIMAL_RECOVERY_STAGGER_MS + 1000;
    stepTownAnimal(duck, 100, shelters, occ, { nowMs: endTime, condition: cond('clear', 0), temperatureC: 18, goodForMs: ANIMAL_SHELTER_GOOD_WEATHER_MS + ANIMAL_RECOVERY_STAGGER_MS + 1000, allowMotion: true });
    stepTownAnimal(rabbit, 100, shelters, occ, { nowMs: endTime, condition: cond('clear', 0), temperatureC: 18, goodForMs: ANIMAL_SHELTER_GOOD_WEATHER_MS + ANIMAL_RECOVERY_STAGGER_MS + 1000, allowMotion: true });
    expect(duck.phase).toBe('returning');
    expect(rabbit.phase).toBe('returning');
    expect(occ.count()).toBe(0);
  });
});

describe('50 号 §7.2 / §9：小镇材质覆盖与环境白噪音模式', () => {
  it('110 棵树（8 母版）、26 栋建筑、公交车顶和地面层都挂好雪 / 湿 / 积水覆盖，且车道标线在积雪 / 湿润之上', () => {
    const syms = townPropSymbols();
    expect(syms.split('class="tw-snow-cap"').length - 1).toBe(8);
    expect(syms).toContain('id="twp_animal_shelter"');
    expect(syms.split('class="tw-snow-roof"').length - 1).toBe(2);
    for (const b of TOWN_BUILDINGS) {
      expect(townFacadeArt(b).markup, `${b.id} 屋顶雪帽`).toContain('class="tw-snow-roof"');
    }
    const bus = renderBusInner({ routeId: 'bus_1', color: '#FDE047', doorOpen: false, braking: false, lights: 'night' });
    expect(bus).toContain('class="bus-weather-snow"');
    expect(bus).toContain('class="bus-weather-wet"');
    expect(bus.indexOf('class="bus-weather-snow"')).toBeLessThan(bus.indexOf('<circle cx="-12" cy="0" r="15"'));
    const ground = townGroundMarkup().markup;
    for (const cls of ['twg-snow-grass', 'twg-snow-paving', 'twg-snow-road', 'twg-wet-road', 'twg-wet-ground', 'twg-puddles', 'tw-pond-ripples']) {
      expect(ground, cls).toContain(cls);
    }
    expect(ground.indexOf('twg-snow-road')).toBeLessThan(ground.indexOf('twg-markings'));
    expect(ground.indexOf('twg-wet-road')).toBeLessThan(ground.indexOf('twg-markings'));
  });

  it('材质透明度映射：干晴全 0；雪深 80 时草地 > 人行石板 > 车行道（1.0 / 0.75 / 0.50），屋顶与树冠在 S ≥ 15 后显现', () => {
    const dry = townWeatherStyleVars({ snow: 0, wet: 0, puddle: 0 });
    expect(Object.values(dry).every((v) => v === '0.00')).toBe(true);
    const light = townWeatherStyleVars({ snow: 10, wet: 10, puddle: 0 });
    expect(Number(light['--tw-snow-grass'])).toBeGreaterThan(0);
    expect(light['--tw-snow-roof']).toBe('0.00');
    expect(light['--tw-snow-tree']).toBe('0.00');
    const thick = townWeatherStyleVars({ snow: 80, wet: 70, puddle: 45 });
    expect(Number(thick['--tw-snow-grass'])).toBeGreaterThan(Number(thick['--tw-snow-paving']));
    expect(Number(thick['--tw-snow-paving'])).toBeGreaterThan(Number(thick['--tw-snow-road']));
    expect(Number(thick['--tw-snow-roof'])).toBeGreaterThan(0.8);
    expect(Number(thick['--tw-snow-tree'])).toBeGreaterThan(0.6);
    expect(Number(thick['--tw-puddle-1'])).toBeGreaterThan(0);
    expect(Number(thick['--tw-puddle-2'])).toBeGreaterThan(0);
  });

  it('环境白噪音模式映射：小中大雨 / 雪 / 雾 / 晨雾 / 晴阴', () => {
    expect(weatherAmbientModeOf(weatherFxPlan(cond('rain', 1), { minuteOfDay: 12 * 60 }))).toBe('rain1');
    expect(weatherAmbientModeOf(weatherFxPlan(cond('rain', 2), { minuteOfDay: 12 * 60 }))).toBe('rain2');
    expect(weatherAmbientModeOf(weatherFxPlan(cond('rain', 3), { minuteOfDay: 12 * 60 }))).toBe('rain3');
    expect(weatherAmbientModeOf(weatherFxPlan(cond('snow', 2), { minuteOfDay: 12 * 60 }))).toBe('snow');
    expect(weatherAmbientModeOf(weatherFxPlan(cond('fog', 1), { minuteOfDay: 12 * 60 }))).toBe('fog');
    expect(weatherAmbientModeOf(weatherFxPlan(cond('clear', 0), { minuteOfDay: 5 * 60 }))).toBe('fog');
    expect(weatherAmbientModeOf(weatherFxPlan(cond('clear', 0), { minuteOfDay: 12 * 60 }))).toBe('off');
  });
});
