/**
 * 50 号 M4（小屋部分）§6.1 / §9 + 49↔50 联动：
 * - 户外天气的画面计划：雨 40 / 80 / 160、雪 30 / 60 / 120、雨夹雪合计 ≤ 160、雾 0.12 / 0.25 / 0.40、晨雾曲线、减少动效减半；
 * - 粒子层：节点只增不减且有上限、镜头平移不重排、同样的输入铺出同样的粒子、计划没变不碰 DOM；
 * - 院子的雪 / 湿 / 积水材质：雪帽沿树冠 / 屋顶 / 长椅 / 灯头的轮廓，雪小只有白斑；
 * - 雪地脚印：S ≥ 15 切浅冷灰蓝，只换颜色，不改 1 / 3 枚上限与淡出；
 * - 家宠的户外策略：适宜时约 35% 的空闲决策去院子；探索窗口里主人不动不召回；雨雪先安全下来再走回屋里，
 *   屋里等 30 秒 + 天气连续适宜 5 分钟才再出门；天黑回屋；屋门走不通临时去宠物小屋；
 * - 场景的天气暴露登记：五张地图都有，超市 / 公交公司是室内，小屋是 mixed，小镇全户外。
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildNavGrid, findPath, isPixelWalkable } from '../../../src/core/home/roomNav';
import { BUILT_IN_HOME_FOOTPRINTS, GARDEN, HOME_MIN_COL, HOME_TOTAL_COLS, isGardenX } from '../../../src/core/home/room';
import { gardenWallCenterX } from '../../../src/core/scene/home/homeLayout';
import { AUTO_DOOR_DEFAULTS, createAutoDoorDef, createAutoDoorState, doorLineX, doorPassable, stepAutoDoor } from '../../../src/core/scene/interaction/autoDoor';
import {
  HOME_DOOR_BACK_WALL_DEF_ID,
  HOME_DOOR_BACK_WALL_ID,
  HOME_MAP_ID,
  buildHomeEntityRegistry,
  homeBuiltInPlacementShapes,
  homeDoorBackWallInstance,
  homeDoorLeafInstance,
  homeOwnerInstanceIds,
} from '../../../src/core/scene/home/homeEntities';
import { buildHomeNavGrid } from '../../../src/core/home/homeStarterLayout';
import { canOccupy, sweepMove } from '../../../src/core/scene/navigation/collision';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces, nearestWalkable } from '../../../src/core/scene/actor/surfaceAttachment';
import { PET_ACTIONS, PET_OUTDOOR_ACTIONS, PET_SPECIES_ACTIONS } from '../../../src/core/scene/actor/petSpecies';
import {
  PET_ACTOR,
  PET_EXPLORE_MS,
  PET_SHELTER_GOOD_WEATHER_MS,
  PET_SHELTER_MIN_MS,
  commandPetFollow,
  createPetAiState,
  petIsRunning,
  stepPetAi,
  type PetAiState,
  type PetEnvironment,
  type PetStepInput,
} from '../../../src/core/actor/petAi';
import { MORNING_FOG, WEATHER_PARTICLE_BUDGET, morningFogAt, weatherFxPlan } from '../../../src/core/scene/weather/weatherFx';
import { WEATHER_RAIN_MAX, WEATHER_SNOW_MAX, WeatherLayer } from '../../../src/ui/scene/weather/weatherLayer';
import { FOOTPRINT_SNOW_COLOR, FOOTPRINT_SNOW_THRESHOLD, FOOTPRINT_SURFACES, footprintFillColor } from '../../../src/core/scene/movement/footsteps';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { renderGardenBackdrop, renderGardenProps } from '../../../src/renderers/home/gardenScene';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { auditWeatherExposure, isOutdoorPoint, mapExposure } from '../../../src/core/scene/mapRegistry';
import { busLightingAt, busLightingKey, busLightsForPhase, weatherNeedsBusLights } from '../../../src/core/scene/bus_company/busLighting';
import { loadContent, freshSave } from '../../helpers';
import { roomOf } from '../../../src/core/rules';
import type { PetKind, PlacedFurniture } from '../../../src/core/types';
import type { WeatherCondition, WeatherIntensity } from '../../../../shared/weather/weather';

const content = loadContent();
const defs = content.furniture;
const SEC = 1000;
const START = 500_000;
const cond = (phenomenon: WeatherCondition['phenomenon'], intensity: WeatherIntensity = 1): WeatherCondition => ({ phenomenon, intensity });
const count = (svg: string, needle: string): number => svg.split(needle).length - 1;

const seq = (...values: number[]): (() => number) => {
  let i = 0;
  return () => {
    const v = values[Math.min(i, values.length - 1)]!;
    i += 1;
    return v;
  };
};
const mid = (): (() => number) => seq(0.5);

/** 整屋（含院子）的导航 + 表面占用簿 + 可拨动的时钟 */
function lab(items: readonly PlacedFurniture[] = []) {
  const nav = buildNavGrid(defs, items, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  const occupancy = new OccupancyManager();
  const surfaces = new SurfaceBoard(occupancy);
  surfaces.rebuild(buildHomeSurfaces({ nav, defs, placed: items }));
  let now = START;
  const input = (over: Partial<PetStepInput> = {}): PetStepInput => ({
    nav,
    defs,
    placed: items,
    playerPos: { x: 200, y: 300 },
    sleeping: false,
    surfaces,
    surfaceCtx: {},
    nowMs: now,
    ...over,
  });
  const run = (
    state: PetAiState,
    ms: number,
    over: Partial<PetStepInput> = {},
    until?: (s: PetAiState) => boolean,
    rand: () => number = mid(),
  ): { state: PetAiState; events: string[]; jumps: number } => {
    let s = state;
    const events: string[] = [];
    let jumps = 0;
    for (let t = 0; t < ms; t += 50) {
      if (until?.(s)) break;
      now += 50;
      const res = stepPetAi(s, input({ nowMs: now, ...over }), 50, rand);
      // 每一帧的位移：在面上跳上跳下那两段是弧线，也算进去；不许瞬移
      jumps = Math.max(jumps, Math.hypot(res.state.x - s.x, res.state.y - s.y));
      s = res.state;
      for (const ev of res.events) events.push(ev.type === 'surface_phase' ? `${ev.type}:${ev.phase}` : ev.type);
    }
    return { state: s, events, jumps };
  };
  return { nav, surfaces, input, run, now: () => now };
}
const pet = (species: PetKind, at: { x: number; y: number }, over: Partial<PetAiState> = {}): PetAiState => ({
  ...createPetAiState(at),
  x: at.x,
  y: at.y,
  species,
  timerMs: 1,
  ...over,
});
const HOME: PetEnvironment['homePoint'] = { x: 1200, y: 200 };
const env = (over: Partial<PetEnvironment> = {}): PetEnvironment => ({
  outdoorOk: true,
  goodForMs: 10 * SEC,
  mustComeIn: false,
  night: false,
  homePoint: HOME,
  outdoors: { minX: GARDEN.minX, maxX: 1680 },
  ...over,
});
/** 决策时不去院子（35% 那一关不中），随后按给定的随机数走 */
const noOuting = (...rest: number[]): (() => number) => seq(0.9, ...rest);

describe('50 号 §9：户外天气的画面计划', () => {
  it('雨 40 / 80 / 160、雪 30 / 60 / 120，线长和速度对得上；晴阴和未知没有粒子', () => {
    const at = (c: WeatherCondition | null) => weatherFxPlan(c, { minuteOfDay: 12 * 60 });
    const LEVELS = [1, 2, 3] as const;
    expect(LEVELS.map((n) => at(cond('rain', n)).rain!.count)).toEqual([40, 80, 160]);
    expect(LEVELS.map((n) => at(cond('rain', n)).rain!.size)).toEqual([9, 13, 18]);
    expect(LEVELS.map((n) => at(cond('rain', n)).rain!.speed)).toEqual([180, 240, 320]);
    expect(LEVELS.map((n) => at(cond('rain', n)).rain!.opacity)).toEqual([0.3, 0.45, 0.6]);
    expect(LEVELS.map((n) => at(cond('snow', n)).snow!.count)).toEqual([30, 60, 120]);
    expect(LEVELS.map((n) => at(cond('snow', n)).snow!.speed)).toEqual([25, 40, 55]);
    for (const c of [null, cond('clear'), cond('cloudy', 0), cond('unknown', 0), { phenomenon: 'rain', intensity: 0 } as WeatherCondition]) {
      expect(at(c)).toMatchObject({ rain: null, snow: null, fog: 0, particles: 0 });
    }
  });

  it('雨夹雪两样各取一部分，合计不超过 160；视口粒子上限就是 160', () => {
    expect(WEATHER_PARTICLE_BUDGET).toBe(160);
    const totals = ([1, 2, 3] as const).map((n) => {
      const p = weatherFxPlan(cond('sleet', n), { minuteOfDay: 12 * 60 });
      expect(p.rain).not.toBeNull();
      expect(p.snow).not.toBeNull();
      return p.particles;
    });
    for (const t of totals) expect(t).toBeLessThanOrEqual(WEATHER_PARTICLE_BUDGET);
    expect(totals).toEqual([39, 78, 156]);
  });

  it('雾是地面渐变雾层 0.12 / 0.25 / 0.40；晨雾 04:00 渐入、05:00–06:30 最浓、07:00 退净，地湿时 0.18', () => {
    expect(([1, 2, 3] as const).map((n) => weatherFxPlan(cond('fog', n), { minuteOfDay: 12 * 60 }).fog)).toEqual([0.12, 0.25, 0.4]);
    expect([MORNING_FOG.startMinute, MORNING_FOG.peakMinute, MORNING_FOG.fadeMinute, MORNING_FOG.endMinute]).toEqual([240, 300, 390, 420]);
    expect(morningFogAt(3 * 60 + 59)).toBe(0);
    expect(morningFogAt(4 * 60)).toBe(0);
    expect(morningFogAt(4 * 60 + 30)).toBeCloseTo(0.06, 5);
    expect(morningFogAt(5 * 60)).toBeCloseTo(0.12, 5);
    expect(morningFogAt(6 * 60 + 30)).toBeCloseTo(0.12, 5);
    expect(morningFogAt(6 * 60 + 45)).toBeCloseTo(0.06, 5);
    expect(morningFogAt(7 * 60)).toBe(0);
    expect(morningFogAt(12 * 60)).toBe(0);
    expect(morningFogAt(5 * 60, 40)).toBeCloseTo(0.18, 5);
    expect(morningFogAt(5 * 60, 39)).toBeCloseTo(0.12, 5);
    // 大雨大雪没有晨雾；小雨小雪减半
    expect(morningFogAt(5 * 60, 0, cond('rain', 2))).toBe(0);
    expect(morningFogAt(5 * 60, 0, cond('snow', 3))).toBe(0);
    expect(morningFogAt(5 * 60, 0, cond('rain', 1))).toBeCloseTo(0.06, 5);
    expect(morningFogAt(5 * 60, 0, cond('clear'))).toBeCloseTo(0.12, 5);
    // 真实气象的雾更强时不再叠晨雾
    expect(weatherFxPlan(cond('fog', 1), { minuteOfDay: 5 * 60 })).toMatchObject({ fog: 0.12, morningFog: 0 });
    expect(weatherFxPlan(cond('clear'), { minuteOfDay: 5 * 60, wet: 50 })).toMatchObject({ fog: 0, morningFog: 0.18 });
  });

  it('减少动效时粒子减半（取整到 4），雾不变；计划没变时变化键相同', () => {
    const calm = weatherFxPlan(cond('rain', 3), { minuteOfDay: 12 * 60 });
    const thin = weatherFxPlan(cond('rain', 3), { minuteOfDay: 12 * 60, reducedMotion: true });
    expect(calm.particles).toBe(160);
    expect(thin.particles).toBe(80);
    expect(thin.rain).toMatchObject({ size: 18, speed: 320, opacity: 0.6 });
    expect(thin.key).not.toBe(calm.key);
    expect(weatherFxPlan(cond('snow', 2), { minuteOfDay: 12 * 60, reducedMotion: true }).particles).toBe(32);
    expect(weatherFxPlan(cond('fog', 3), { minuteOfDay: 12 * 60 }).key).toBe(weatherFxPlan(cond('fog', 3), { minuteOfDay: 12 * 60, reducedMotion: true }).key);
    // 晨雾按分钟渐入：04:30 和 05:00 键不同；正午 13:00 和 14:00 不变
    expect(weatherFxPlan(cond('clear'), { minuteOfDay: 4 * 60 + 30 }).key).not.toBe(weatherFxPlan(cond('clear'), { minuteOfDay: 5 * 60 }).key);
    expect(weatherFxPlan(cond('clear'), { minuteOfDay: 13 * 60 }).key).toBe(weatherFxPlan(cond('clear'), { minuteOfDay: 14 * 60 }).key);
  });
});

/** 粒子层用到的最小假节点（单测没有 DOM） */
class StubNode {
  tag = '';
  attributeWrites = 0;
  cssWrites = 0;
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> & { setProperty(k: string, v: string): void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty: (k: string, v: string): void => {
        this.cssWrites++;
        this.style[k] = String(v);
      },
    },
  );
  readonly classes = new Set<string>();
  readonly children: StubNode[] = [];
  parentNode: StubNode | null = null;
  removed = false;
  setAttribute(name: string, value: string): void {
    this.attributeWrites++;
    this.attrs.set(name, String(value));
    if (name === 'class') {
      this.classes.clear();
      for (const c of String(value).split(/\s+/).filter(Boolean)) this.classes.add(c);
    }
  }
  getAttribute(name: string): string | undefined {
    return this.attrs.get(name);
  }
  removeAttribute(name: string): void {
    this.attributeWrites++;
    this.attrs.delete(name);
  }
  appendChild<T extends StubNode>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: StubNode[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  remove(): void {
    this.removed = true;
  }
}
class StubClassList {
  constructor(private readonly owner: StubNode) {}
  toggle(name: string, force?: boolean): void {
    const on = force === undefined ? !this.owner.classes.has(name) : force;
    if (on) this.owner.classes.add(name);
    else this.owner.classes.delete(name);
  }
}
const all = (node: StubNode): StubNode[] => node.children.flatMap((c) => [c, ...all(c)]);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('50 号 §9：粒子层（DOM 池）', () => {
  const mount = (): { parent: StubNode; layer: WeatherLayer } => {
    vi.stubGlobal('document', {
      createElementNS: (_ns: string, tag: string) => {
        const n = new StubNode();
        Object.assign(n, { tag, classList: new StubClassList(n) });
        return n;
      },
    });
    const parent = new StubNode();
    const layer = new WeatherLayer(parent as unknown as HTMLElement, 7);
    return { parent, layer };
  };

  it('按计划增减显示中的粒子；节点只增不减；雨滴 ≤ 160、雪花 ≤ 120，同一时刻合计 ≤ 160', () => {
    const { parent, layer } = mount();
    expect(parent.children).toHaveLength(1);
    layer.setViewport(0, 0, 580, 360);
    const nodes = (): StubNode[] => all(parent.children[0]!);
    const drops = (): number => nodes().filter((n) => n.tag === 'line').length;
    const flakes = (): number => nodes().filter((n) => n.tag === 'circle').length;
    layer.setPlan(weatherFxPlan(cond('rain', 1), { minuteOfDay: 12 * 60 }));
    expect(layer.particleCount).toBe(40);
    expect(drops()).toBe(40);
    layer.setPlan(weatherFxPlan(cond('rain', 3), { minuteOfDay: 12 * 60 }));
    expect(layer.particleCount).toBe(160);
    layer.setPlan(weatherFxPlan(cond('sleet', 3), { minuteOfDay: 12 * 60 }));
    expect(layer.particleCount).toBe(156);
    expect([drops(), flakes()]).toEqual([160, 60]);
    layer.setPlan(weatherFxPlan(cond('snow', 3), { minuteOfDay: 12 * 60 }));
    expect(layer.particleCount).toBe(120);
    layer.setPlan(weatherFxPlan(cond('clear'), { minuteOfDay: 12 * 60 }));
    expect(layer.particleCount).toBe(0);
    expect([drops(), flakes()]).toEqual([160, 120]);
    expect(drops()).toBeLessThanOrEqual(WEATHER_RAIN_MAX);
    expect(flakes()).toBeLessThanOrEqual(WEATHER_SNOW_MAX);
    // 不显示的粒子只是 display:none，节点还在池里
    expect(nodes().filter((n) => n.tag === 'line' && n.parentNode!.style.display === 'none')).toHaveLength(160);
  });

  it('镜头平移只改一层 translate，粒子一颗都不重排；画面大小变了才按同样的种子重新铺', () => {
    const { parent, layer } = mount();
    layer.setViewport(0, 0, 580, 360);
    layer.setPlan(weatherFxPlan(cond('rain', 3), { minuteOfDay: 12 * 60 }));
    const positions = (): string[] => all(parent.children[0]!).filter((n) => n.classes.has('wl-pos')).map((n) => n.attrs.get('transform') ?? '');
    const before = positions();
    expect(before.length).toBe(160);
    layer.setViewport(120, 0, 580, 360);
    layer.setViewport(300, 0, 580, 360);
    expect(positions()).toEqual(before);
    expect(parent.children[0]!.attrs.get('viewBox')).toBe('300.0 0.0 580.0 360.0');
    expect(all(parent.children[0]!).find((n) => n.classes.has('wl-follow'))!.attrs.get('transform')).toBe('translate(300.0 0.0)');
    layer.setViewport(0, 0, 700, 360);
    expect(positions()).not.toEqual(before);
    // 同样的输入、同样的种子 → 同样的粒子
    vi.stubGlobal('document', {
      createElementNS: (_ns: string, tag: string) => {
        const n = new StubNode();
        Object.assign(n, { tag, classList: new StubClassList(n) });
        return n;
      },
    });
    const again = new WeatherLayer(new StubNode() as unknown as HTMLElement, 7);
    again.setViewport(0, 0, 700, 360);
    again.setPlan(weatherFxPlan(cond('rain', 3), { minuteOfDay: 12 * 60 }));
    expect(all(again.el as unknown as StubNode).filter((n) => n.classes.has('wl-pos')).map((n) => n.attrs.get('transform'))).toEqual(positions());
  });

  it('晴天、大雨、院子固定裁剪各平移 59 帧，每帧只写 viewBox 和一层位移，重复视口零写入', () => {
    const { parent, layer } = mount();
    const root = parent.children[0]!;
    const part = (cls: string) => all(root).find(n => n.classes.has(cls))!;
    const writes = () => [root, ...all(root)].reduce((out, n) => {
      out.attr += n.attributeWrites;
      out.css += n.cssWrites;
      return out;
    }, { attr: 0, css: 0 });
    layer.setViewport(0, 0, 580, 360);
    expect(root.style['--wl-fall-y']).toBe('405.0px');
    expect(root.style['--wl-top']).toBe('15.0px');
    expect(root.style['--wl-sway']).toBe('3.5px');
    expect(part('wl-rain').style['--wl-speed']).toBe('3.375s');
    expect(part('wl-snow').style['--wl-speed']).toBe('20.25s');
    const pan = (clip?: { x: number; y: number; w: number; h: number }) => {
      layer.setViewport(0, 0, 580, 360, clip);
      const before = writes();
      for (let i = 1; i <= 59; i++) {
        layer.setViewport(i, i / 2, 580, 360, clip && { ...clip });
      }
      expect(writes()).toEqual({ attr: before.attr + 2 * 59, css: before.css });
      expect(root.attrs.get('viewBox')).toBe('59.0 29.5 580.0 360.0');
      expect(part(clip ? 'wl-particles' : 'wl-follow').attrs.get('transform')).toBe('translate(59.0 29.5)');
      const last = writes();
      layer.setViewport(59, 29.5, 580, 360, clip);
      expect(writes()).toEqual(last);
    };
    layer.setPlan(weatherFxPlan(cond('clear'), { minuteOfDay: 720 }));
    pan();
    layer.setPlan(weatherFxPlan(cond('rain', 3), { minuteOfDay: 720 }));
    expect(part('wl-rain').style['--wl-speed']).toBe('2.531s');
    expect(layer.particleCount).toBe(160);
    const drop = part('wl-drop');
    pan();
    pan({ x: 800, y: 0, w: 720, h: 360 });
    expect(part('wl-drop')).toBe(drop);
    expect(part('wl-follow').attrs.has('transform')).toBe(false);
  });

  it('计划先到也保留降雪速度，视口缩放、院子范围变更和切回全屏即时对齐裁剪区和两条雾带', () => {
    const { parent, layer } = mount();
    const root = parent.children[0]!;
    const part = (cls: string) => all(root).find(n => n.classes.has(cls))!;
    const box = (rect: StubNode) => ['x', 'y', 'width', 'height'].map(k => rect.attrs.get(k));
    const clip = all(root).find(n => n.tag === 'clipPath')!.children[0]!;
    const fog = part('wl-fog').children[0]!;
    const morning = part('wl-morning').children[0]!;
    layer.setPlan(weatherFxPlan(cond('snow', 1), { minuteOfDay: 300 }));
    const flake = part('wl-flake');
    expect(part('wl-snow').style['--wl-speed']).toBe('32.40s');
    layer.setViewport(120, 50, 580, 360);
    expect(box(clip)).toEqual(['0.0', '0.0', '580.0', '360.0']);
    expect(box(morning)).toEqual(['0.0', '115.2', '580.0', '244.8']);
    const garden = { x: 450, y: 10, w: 720, h: 250 };
    layer.setViewport(120, 50, 580, 360, garden);
    expect(box(clip)).toEqual(['450.0', '10.0', '720.0', '250.0']);
    expect(box(fog)).toEqual(box(clip));
    expect(box(morning)).toEqual(['450.0', '90.0', '720.0', '170.0']);
    garden.x = 470;
    layer.setViewport(120, 50, 580, 360, garden);
    expect([clip, fog, morning].map(n => n.attrs.get('x'))).toEqual(['470.0', '470.0', '470.0']);
    layer.setViewport(150, 90, 700, 450);
    expect(part('wl-particles').attrs.has('transform')).toBe(false);
    expect(part('wl-follow').attrs.get('transform')).toBe('translate(150.0 90.0)');
    expect(box(fog)).toEqual(box(clip));
    expect(box(clip)).toEqual(['0.0', '0.0', '700.0', '450.0']);
    expect(box(morning)).toEqual(['0.0', '144.0', '700.0', '306.0']);
    expect(part('wl-morning').style.opacity).toBe('0.060');
    expect(part('wl-snow').style['--wl-speed']).toBe('39.60s');
    expect(part('wl-flake')).toBe(flake);
    layer.setViewport(120, 50, 580, 360);
    expect(part('wl-snow').style['--wl-speed']).toBe('32.40s');
    expect(box(morning)).toEqual(['0.0', '115.2', '580.0', '244.8']);
    expect(layer.particleCount).toBe(30);
  });

  it('计划没变就不碰 DOM；裁切区跟着给的范围走（小屋只让雨雪落在院子里）；卸载时把自己摘掉', () => {
    const { parent, layer } = mount();
    layer.setViewport(-90, 0, 580, 360, { x: 800, y: 0, w: 720, h: 360 });
    const clip = all(parent.children[0]!).find((n) => n.tag === 'rect')!;
    expect([clip.attrs.get('x'), clip.attrs.get('y'), clip.attrs.get('width'), clip.attrs.get('height')]).toEqual(['800.0', '0.0', '720.0', '360.0']);
    const plan = weatherFxPlan(cond('snow', 1), { minuteOfDay: 5 * 60 });
    layer.setPlan(plan);
    expect(layer.el.dataset).toMatchObject({ weather: 'snow', particles: '30' });
    const fog = all(parent.children[0]!).find((n) => n.classes.has('wl-fog'))!;
    const morning = all(parent.children[0]!).find((n) => n.classes.has('wl-morning'))!;
    expect(fog.style.opacity).toBe('0.000');
    expect(morning.style.opacity).toBe('0.060');
    const rainGroup = all(parent.children[0]!).find((n) => n.classes.has('wl-rain'))!;
    const writes = { ...rainGroup.style };
    layer.setPlan({ ...plan });
    expect({ ...rainGroup.style }).toEqual(writes);
    layer.setPlan(weatherFxPlan(cond('sleet', 2), { minuteOfDay: 5 * 60 }));
    expect(layer.el.dataset).toMatchObject({ weather: 'sleet', particles: '78' });
    layer.dispose();
    expect((layer.el as unknown as StubNode).removed).toBe(true);
    expect(layer.particleCount).toBe(0);
  });
});

describe('50 号 §7.2：院子的雪 / 湿 / 积水材质', () => {
  const none = { snow: 0, wet: 0, puddle: 0 };
  it('没有雪也没有水时和以前一样；雪小只有草地白斑（没有雪帽），雪大了才连成片、树冠 / 屋顶 / 长椅 / 灯头才有雪帽', () => {
    const plain = renderGardenBackdrop('t').markup;
    expect(plain).not.toContain('garden-snow');
    expect(plain).not.toContain('garden-wet');
    expect(plain).not.toContain('garden-puddles');
    expect(count(plain, 'data-snow="0"')).toBe(1);
    const props0 = renderGardenProps('t').map((p) => p.markup).join('');
    expect(count(props0, 'garden-snow-cap')).toBe(0);
    const light = renderGardenBackdrop('t', { ...none, snow: 1 }).markup;
    expect(count(light, '<ellipse cx=')).toBeGreaterThanOrEqual(14);
    expect(light).toContain('data-snow="1"');
    expect(count(light, 'class="garden-snow-beds"')).toBe(0);
    expect(count(renderGardenProps('t', { ...none, snow: 1 }).map((p) => p.markup).join(''), 'garden-snow-cap')).toBe(0);
    const thick = renderGardenBackdrop('t', { ...none, snow: 4 }).markup;
    expect(count(thick, 'class="garden-snow-ground"')).toBe(1);
    expect(count(thick, 'class="garden-snow-beds"')).toBe(1);
    // 步道系数 0.75：0.92 × 0.75 = 0.69
    expect(thick).toContain('stroke="#FFFFFF" stroke-width="46" stroke-linecap="round" stroke-linejoin="round" opacity="0.69"');
    const caps = (snow: number): string => renderGardenProps('t', { ...none, snow }).map((p) => p.markup).join('');
    // 5 棵树 × 3 个树冠圆 + 4 盏灯 + 屋顶 + 长椅 + 秋千顶梁 = 22（雪 ≥ 2 才有）
    expect(count(caps(4), 'class="garden-snow-cap"')).toBe(22);
    expect(count(caps(2), 'class="garden-snow-cap"')).toBe(22);
    expect(caps(4)).toContain('data-snow-cap="roof"');
    expect(caps(4)).toContain('data-snow-cap="bench"');
    expect(caps(3)).toContain('data-snow-cap="roof"');
    // 雪帽的系数：屋顶 / 灯头 1.1（封顶 1）、树冠 0.9；大雪的屋顶更厚
    expect(caps(3)).toContain('stroke-width="9"');
    expect(caps(4)).toContain('stroke-width="13"');
  });

  it('湿润是整片地面压暗（三档），积水是固定几处低洼（一档 3 处、二档 8 处），每次画出来位置一样', () => {
    const wet1 = renderGardenBackdrop('a', { ...none, wet: 1 }).markup;
    expect(wet1).toContain('class="garden-wet" data-wet="1"');
    expect(wet1).toContain('opacity="0.05"');
    const wet3 = renderGardenBackdrop('a', { ...none, wet: 3 }).markup;
    expect(wet3).toContain('opacity="0.17"');
    const p1 = renderGardenBackdrop('a', { ...none, puddle: 1 }).markup;
    const p2 = renderGardenBackdrop('b', { ...none, puddle: 2 }).markup;
    expect(count(p1, 'fill="url(#gardenWater_a)" stroke="#FFFFFF" stroke-width="1.4"')).toBe(3);
    expect(count(p2, 'fill="url(#gardenWater_b)" stroke="#FFFFFF" stroke-width="1.4"')).toBe(8);
    expect(renderGardenBackdrop('b', { ...none, puddle: 2 }).markup).toBe(p2);
    // 积水不落在自动门走廊、泳池入水点和宠物小屋门口
    const spots = [...p2.matchAll(/<ellipse cx="([\d.]+)" cy="([\d.]+)" rx="([\d.]+)" ry="([\d.]+)" fill="url\(#gardenWater_b\)/g)].map((m) => m.slice(1, 5).map(Number));
    expect(spots).toHaveLength(8);
    for (const [x, y, rx] of spots) {
      expect(x - rx > 1040 || y > 250, `puddle at ${x},${y} stays out of the door corridor`).toBe(true);
      expect(isGardenX(x)).toBe(true);
      expect(!(Math.abs(x - GARDEN.poolEntry.outside.x) < 40 && Math.abs(y - GARDEN.poolEntry.outside.y) < 24), `puddle at ${x},${y} not on the pool entry`).toBe(true);
      expect(!(Math.abs(x - GARDEN.petHouse.door.x) < 34 && Math.abs(y - GARDEN.petHouse.door.y) < 30), `puddle at ${x},${y} not on the pet house door`).toBe(true);
    }
  });

  it('整屋渲染把地面的档位透传给院子（窗外的天气另算）', () => {
    const record = roomOf(freshSave(content), 'home');
    const dry = renderRoomSVG(content, record, { liveSim: true });
    expect(dry).not.toContain('garden-snow-ground');
    const snowy = renderRoomSVG(content, record, { liveSim: true, surface: { snow: 3, wet: 2, puddle: 1 } });
    expect(snowy).toContain('data-snow="3" data-wet="2" data-puddle="1"');
    expect(count(snowy, 'garden-snow-cap')).toBe(22);
  });
});

describe('49↔50 联动：雪地脚印', () => {
  it('S ≥ 15 时脚印切为浅冷灰蓝；只换颜色，数量上限与淡出不变', () => {
    expect(FOOTPRINT_SNOW_THRESHOLD).toBe(15);
    expect(FOOTPRINT_SNOW_COLOR).toBe('#93ADC8');
    expect(FOOTPRINT_SURFACES.grass.color).toBe('#507C48');
    expect(FOOTPRINT_SURFACES.home_wood.color).toBe('#7B6C63');
    for (const surface of ['home_wood', 'indoor_tile', 'grass', 'paving', 'sand'] as const) {
      expect(footprintFillColor(surface)).toBe(FOOTPRINT_SURFACES[surface].color);
      expect(footprintFillColor(surface, false)).toBe(FOOTPRINT_SURFACES[surface].color);
      expect(footprintFillColor(surface, true)).toBe(FOOTPRINT_SNOW_COLOR);
    }
    expect(FOOTPRINT_SURFACES.home_wood.maxPerActor).toBe(1);
    expect(FOOTPRINT_SURFACES.grass.maxPerActor).toBe(3);
    expect(FOOTPRINT_SURFACES.grass.lifetimeMs).toBe(1100);
  });

  it('效果层按每一帧的 snow 落不同的颜色：雪地上的印是雪印色，回到屋里的是原来的颜色', () => {
    vi.stubGlobal('document', {
      createElementNS: () => {
        const n = new StubNode();
        Object.assign(n, { style: { setProperty() {} } });
        return n;
      },
    });
    const layer = new FootprintLayer(new StubNode() as unknown as Element);
    const prints = (): Array<{ surface: string; snow: string; fill: string | undefined }> =>
      all(layer.el as unknown as StubNode)
        .filter((n) => n.classes.has('footprint'))
        .map((n) => ({ surface: n.dataset.surface ?? '', snow: n.dataset.snow ?? '', fill: n.attrs.get('fill') }));
    // 草地上走两步
    layer.track({ key: 'p', kind: 'human_shoe', x: 900, y: 330, moving: true, surface: 'grass', visible: true, snow: true }, 0);
    for (let i = 1; i <= 4; i++) layer.track({ key: 'p', kind: 'human_shoe', x: 900 + i * 14, y: 330, moving: true, surface: 'grass', visible: true, snow: true }, i * 300);
    expect(prints().length).toBeGreaterThan(0);
    for (const p of prints()) expect(p).toMatchObject({ surface: 'grass', snow: '1', fill: FOOTPRINT_SNOW_COLOR });
    // 没雪的草地
    for (let i = 5; i <= 8; i++) layer.track({ key: 'p', kind: 'human_shoe', x: 900 + i * 14, y: 330, moving: true, surface: 'grass', visible: true }, i * 300);
    expect(prints().some((p) => p.snow === '0' && p.fill === FOOTPRINT_SURFACES.grass.color)).toBe(true);
    // 上限还是草地 3 枚
    expect(prints().length).toBeLessThanOrEqual(3);
  });
});

describe('50 号 §6.1：院子里的专属目标表', () => {
  it('猫 2、狗 2、鸭 2、兔 3，id 唯一且不在 49 号的 26 项里；目标都是院子里真实登记的户外面', () => {
    const outdoor = Object.values(PET_OUTDOOR_ACTIONS).flat();
    expect(outdoor).toHaveLength(9);
    for (const species of ['cat', 'dog', 'duck', 'rabbit'] as const) {
      expect(PET_OUTDOOR_ACTIONS[species].every((a) => a.species === species), species).toBe(true);
      expect(PET_OUTDOOR_ACTIONS[species].reduce((sum, a) => sum + a.weight, 0), species).toBe(100);
    }
    expect(new Set(outdoor.map((a) => a.id)).size).toBe(9);
    expect(PET_ACTIONS).toHaveLength(26);
    expect(outdoor.some((a) => PET_ACTIONS.some((b) => b.id === a.id))).toBe(false);
    const styles = readFileSync(new URL('../../../src/styles/scenes.css', import.meta.url), 'utf8');
    for (const a of outdoor) {
      expect(styles, a.id).toContain(`[data-anim="${a.anim}"]`);
      expect(a.cooldownMs, a.id).toBeGreaterThanOrEqual(30 * SEC);
      expect(a.hold[1], a.id).toBeLessThanOrEqual(25 * SEC);
      if (a.walkTo) expect(a.walkTo, a.id).toBe('garden');
      expect(a.surface !== undefined || a.walkTo !== undefined, a.id).toBe(true);
    }
  });
});

describe('50 号 §6.1 + 49↔50 联动：家宠的户外策略', () => {
  it('四种伙伴的目标都对着院子里真实登记的户外面', () => {
    const L = lab();
    const outdoorOwners = new Set(L.surfaces.all().filter((d) => d.outdoor).map((d) => d.owner));
    expect(L.surfaces.all().filter((d) => d.outdoor).map((d) => d.kind)).toEqual(expect.arrayContaining(['water', 'rest', 'shelter', 'perch']));
    for (const a of Object.values(PET_OUTDOOR_ACTIONS).flat()) {
      if (!a.owners) continue;
      for (const owner of a.owners) expect(outdoorOwners.has(owner), `${a.id} → ${owner}`).toBe(true);
    }
    // 室内的面没有一个是户外
    for (const d of L.surfaces.all()) expect(Boolean(d.outdoor), d.id).toBe(isGardenX(d.surfaceAnchor.x));
  });

  it.each([
    ['cat', 'cat_garden_perch'],
    ['dog', 'dog_garden_patrol'],
    ['duck', 'duck_garden_pool'],
    ['rabbit', 'rabbit_garden_watch'],
  ] as const)('%s：天气适宜时自己走到院子里做 %s，探索窗口 20–40 秒，不瞬移', (species, actionId) => {
    const L = lab();
    const from = { x: 1140, y: 300 };
    const first = stepPetAi(pet(species, from), L.input({ environment: env() }), 50, seq(0.1, 0.1, 0)).state;
    expect(first.action).toMatchObject({ id: actionId });
    expect(first.lastSeenPlayer).toEqual({ x: 200, y: 300 });
    expect(first.exploreUntilMs! - START).toBeGreaterThanOrEqual(PET_EXPLORE_MS[0]);
    expect(first.exploreUntilMs! - START).toBeLessThanOrEqual(PET_EXPLORE_MS[1]);
    const done = L.run(first, 60 * SEC, { environment: env() }, (s) => s.action?.phase === 'attached' || s.action?.phase === 'free', seq(0.5));
    expect(done.state.x).toBeGreaterThanOrEqual(GARDEN.minX);
    expect(done.jumps, 'no teleport on the way out').toBeLessThan(12);
    expect(done.state.exploreUntilMs).toBe(first.exploreUntilMs);
  });

  it('天气不适宜（下雨 / 太冷 / 不知道天气 / 天黑）时不会自己往院子跑', () => {
    for (const bad of [env({ outdoorOk: false, mustComeIn: true }), env({ outdoorOk: false, goodForMs: 0 }), env({ outdoorOk: false, night: true })]) {
      const L = lab();
      const s = stepPetAi(pet('dog', { x: 860, y: 300 }), L.input({ environment: bad }), 50, seq(0.1, 0.1, 0)).state;
      expect(s.action?.id ?? '').not.toMatch(/garden/);
      expect(s.exploreUntilMs).toBeUndefined();
    }
    const L = lab();
    let s = pet('dog', { x: 860, y: 300 });
    for (let i = 0; i < 400; i++) s = stepPetAi(s, L.input({ environment: env({ outdoorOk: false, night: true, mustComeIn: true }) }), 50, seq(0.1, 0.1, 0)).state;
    expect(s.x).toBeLessThan(GARDEN.minX);
  });

  it('66 号：探索窗口里主人在屋里不动 → 不召唤；窗口过了也不按距离自动跟随或返屋（留在院子里自主）', () => {
    const L = lab();
    const inGarden = { x: 1480, y: 340 };
    const inside = { x: 200, y: 300 };
    // 猫的决策随机数 0.05 → 跟随（权重 15），但屋内 / 院子都不再因主角距离跟随
    const exploring = pet('cat', inGarden, { exploreUntilMs: START + 30 * SEC, lastSeenPlayer: inside });
    let s = stepPetAi(exploring, L.input({ playerPos: inside, environment: env() }), 50, noOuting(0.05, 0.5)).state;
    expect(s.mode).not.toBe('follow_player');
    expect(s.companion).toBeUndefined();
    expect(s.x).toBeGreaterThanOrEqual(GARDEN.minX);
    const stayed = L.run(s, 10 * SEC, { playerPos: inside, environment: env() }, undefined, noOuting(0.05, 0.5));
    expect(stayed.state.mode).not.toBe('follow_player');
    expect(stayed.state.companion).toBeUndefined();
    expect(stayed.state.x).toBeGreaterThanOrEqual(GARDEN.minX);
    // 探索窗口过了（30 秒以后），决策随机命中「跟随」权重：仍不自动跟随、不返屋
    const after = stepPetAi(
      { ...stayed.state, exploreUntilMs: START + 30 * SEC, mode: 'idle', timerMs: 1, path: [] },
      L.input({ playerPos: inside, nowMs: START + 31 * SEC, environment: env() }),
      50,
      noOuting(0.01, 0.5),
    ).state;
    expect(after.mode).not.toBe('follow_player');
    expect(after.companion).toBeUndefined();
    expect(after.x, '决策帧不移动，仍在院子里').toBeGreaterThanOrEqual(GARDEN.minX);
  });

  it('66 号：探索窗口里主人主动走开 → 不自动跟随；Call Pet 显式召唤照常跨区跟随（超时按路长）', () => {
    const L = lab();
    const inside = { x: 200, y: 300 };
    const exploring = pet('dog', { x: 1480, y: 340 }, { exploreUntilMs: START + 30 * SEC, lastSeenPlayer: inside });
    const moved = stepPetAi(exploring, L.input({ playerPos: { x: 420, y: 300 }, environment: env() }), 50, mid()).state;
    expect(moved.mode).not.toBe('follow_player');
    expect(moved.companion).toBeUndefined();
    // 显式召唤（Call Pet / 顶部动作条）保留：立刻跟，跨区路线和按路的长度给的超时不变
    const called = commandPetFollow(exploring, inside, L.nav);
    expect(called.mode).toBe('follow_player');
    expect(called.exploreUntilMs).toBeUndefined();
    expect(called.timerMs).toBeGreaterThan(6000);
    expect(called.timerMs).toBeLessThanOrEqual(16_000);
    expect(called.path.at(-1)!.x).toBeLessThan(GARDEN.minX);
    expect(petIsRunning(called, 1000)).toBe(true);
    // 屋里近处的跟随照旧 6 秒
    const near = commandPetFollow(pet('dog', { x: 300, y: 300 }, { exploreUntilMs: START + 1000 }), { x: 420, y: 300 }, L.nav);
    expect(near.timerMs).toBe(6000);
  });

  it('下雪时鸭子先从泳池里出来（不瞬移），再小跑回屋里歇下，至少 30 秒不再出门', () => {
    const L = lab();
    const good = env();
    let s = pet('duck', { x: 1060, y: 300 }, { actionLastAt: { duck_garden_splash: START } });
    s = stepPetAi(s, L.input({ environment: good }), 50, seq(0.1, 0, 0)).state;
    expect(s.action).toMatchObject({ id: 'duck_garden_pool', phase: 'approach' });
    const up = L.run(s, 30 * SEC, { environment: good }, (x) => x.action?.phase === 'attached' && x.action.timerMs < 9000, seq(0.5));
    expect(up.state.action?.phase).toBe('attached');
    expect(L.surfaces.holder('builtin:garden_pool#water')).toBe(PET_ACTOR);
    const rain = env({ outdoorOk: false, goodForMs: 0, mustComeIn: true });
    const first = stepPetAi(up.state, L.input({ environment: rain }), 50, mid()).state;
    expect(first.action).toMatchObject({ phase: 'dismount' });
    const home = L.run(first, 40 * SEC, { environment: rain }, (x) => x.mode === 'idle' && x.resting === true, mid());
    expect(home.state.x).toBeLessThan(GARDEN.minX);
    expect(home.state).toMatchObject({ mode: 'idle', resting: true, lift: 0, sortY: null, headingInside: false });
    expect(home.state.shelteredUntilMs).toBe(L.now() + PET_SHELTER_MIN_MS);
    expect(home.state.exploreUntilMs).toBeUndefined();
    expect(isPixelWalkable(L.nav, home.state.x, home.state.y)).toBe(true);
    // 先下来、落地，然后才是回屋
    expect(home.events.indexOf('surface_phase:dismount')).toBeLessThan(home.events.indexOf('surface_phase:ground'));
    expect(home.jumps, 'dismount is a short slide to the pool edge, the way home is walked').toBeLessThan(12);
    expect(L.surfaces.holder('builtin:garden_pool#water')).toBeNull();
    // 回屋的路上是小跑
    const walking = L.run(first, 12 * SEC, { environment: rain }, (x) => Boolean(x.headingInside), mid());
    expect(petIsRunning(walking.state, 0)).toBe(true);
  });

  it('躲过雨的小伙伴：屋里待满 30 秒、天气再连续适宜 5 分钟才肯再出门；两样差一样都不出门', () => {
    const L = lab();
    const base = pet('dog', { x: 860, y: 300 }, { shelteredUntilMs: START + PET_SHELTER_MIN_MS });
    // 才过了 10 秒
    const early = stepPetAi(base, L.input({ nowMs: START + 10 * SEC, environment: env() }), 50, seq(0.1, 0.1, 0)).state;
    expect(early.action?.id ?? '').not.toMatch(/garden/);
    // 30 秒到了，但天气才转好 1 分钟
    const drySoon = stepPetAi(base, L.input({ nowMs: START + PET_SHELTER_MIN_MS + SEC, environment: env({ goodForMs: 60 * SEC }) }), 50, seq(0.1, 0.1, 0)).state;
    expect(drySoon.action?.id ?? '').not.toMatch(/garden/);
    expect(drySoon.shelteredUntilMs).toBe(START + PET_SHELTER_MIN_MS);
    // 两样都满足：又肯出门了，并把「在屋里等着」这件事翻篇
    const ready = stepPetAi(base, L.input({ nowMs: START + PET_SHELTER_MIN_MS + SEC, environment: env({ goodForMs: PET_SHELTER_GOOD_WEATHER_MS }) }), 50, seq(0.1, 0.1, 0)).state;
    expect(ready.action).toMatchObject({ id: 'dog_garden_patrol' });
    expect(ready.shelteredUntilMs).toBeUndefined();
    expect(PET_SHELTER_MIN_MS).toBe(30 * SEC);
    expect(PET_SHELTER_GOOD_WEATHER_MS).toBe(5 * 60 * SEC);
  });

  it('下雨时 49 号的室内动作也不会挑院子里的面（猫蜷缩 → 床，不去院子的垫子）；天气好时垫子也是候选', () => {
    const L = lab();
    const only = Object.fromEntries(PET_SPECIES_ACTIONS.cat.filter((a) => a.id !== 'cat_curl').map((a) => [a.id, START]));
    const cat = pet('cat', { x: 860, y: 300 }, { actionLastAt: only });
    const rain = env({ outdoorOk: false, mustComeIn: true });
    const wet = stepPetAi(cat, L.input({ environment: rain }), 50, seq(0.9, 0.7, 0, 0)).state;
    expect(wet.action).toMatchObject({ id: 'cat_curl', surfaceId: 'builtin:bedroom_bed#top' });
    const sunny = stepPetAi(cat, L.input({ environment: env() }), 50, seq(0.9, 0.7, 0, 0)).state;
    expect(sunny.action).toMatchObject({ id: 'cat_curl' });
    expect(sunny.action!.surfaceId).toMatch(/^builtin:garden_mat_[12]#top$/);
  });

  it('天黑了（18 点以后）：手里的事做完就回屋歇着；在外面睡着的走回屋里再睡', () => {
    const L = lab();
    const night = env({ outdoorOk: false, night: true });
    const s = stepPetAi(pet('rabbit', { x: 1300, y: 340 }), L.input({ environment: night }), 50, noOuting(0.5)).state;
    expect(s).toMatchObject({ mode: 'wander', headingInside: true });
    const home = L.run(s, 30 * SEC, { environment: night }, (x) => x.mode === 'idle', mid());
    expect(home.state.x).toBeLessThan(GARDEN.minX);
    expect(home.state.headingInside).toBe(false);
    // 睡着的
    const asleep = pet('cat', { x: 1300, y: 340 }, { mode: 'sleep', timerMs: 0 });
    const walking = stepPetAi(asleep, L.input({ sleeping: true, environment: night }), 50, mid()).state;
    expect(walking).toMatchObject({ mode: 'wander', headingInside: true, sleepAfterShelter: true });
    const slept = L.run(walking, 30 * SEC, { sleeping: true, environment: night }, (x) => x.mode === 'sleep', mid());
    expect(slept.state.mode).toBe('sleep');
    expect(slept.state.x).toBeLessThan(GARDEN.minX);
  });

  it('下起雨时正在往院子里走（还没出门）就地停下，不出门再折返', () => {
    const L = lab();
    const good = env();
    const heading = stepPetAi(pet('cat', { x: 860, y: 300 }, { actionLastAt: { cat_garden_perch: START } }), L.input({ environment: good }), 50, seq(0.1, 0, 0)).state;
    expect(heading.action).toMatchObject({ id: 'cat_garden_sun', phase: 'approach' });
    expect(heading.x).toBeLessThan(GARDEN.minX);
    const rain = env({ outdoorOk: false, goodForMs: 0, mustComeIn: true });
    let s = heading;
    for (let i = 0; i < 20; i++) s = stepPetAi(s, L.input({ environment: rain }), 50, mid()).state;
    expect(s.x, 'never steps out into the rain').toBeLessThan(GARDEN.minX);
    expect(s.mode === 'idle' || (s.mode === 'wander' && s.headingInside)).toBe(true);
    expect(L.surfaces.heldBy(PET_ACTOR)).toEqual([]);
  });

  it('屋门走不通（回屋的落点取不到）：临时躲进院子里的宠物小屋，真走进去、占着那一个面；小屋那一段做完不再每帧重来', () => {
    const L = lab();
    const rain = env({ outdoorOk: false, goodForMs: 0, mustComeIn: true, homePoint: null });
    const first = stepPetAi(pet('dog', { x: 1300, y: 300 }), L.input({ environment: rain }), 50, mid()).state;
    expect(first.action).toMatchObject({ id: 'pet_shelter_house', phase: 'approach' });
    expect(L.surfaces.holder('builtin:garden_pet_house#inside')).toBe(PET_ACTOR);
    const inside = L.run(first, 30 * SEC, { environment: rain }, (x) => x.action?.phase === 'attached' && x.action.timerMs < 9000, mid());
    expect(inside.state.action).toMatchObject({ id: 'pet_shelter_house', phase: 'attached' });
    expect(inside.state.x).toBeGreaterThanOrEqual(GARDEN.minX);
    expect(inside.jumps).toBeLessThan(12);
    const held = stepPetAi(inside.state, L.input({ environment: rain }), 50, mid()).state;
    expect(held.action).toMatchObject({ id: 'pet_shelter_house', phase: 'attached' });
    // 落点又能走了：小屋那一段做完就从门回屋
    const back = L.run(inside.state, 40 * SEC, { environment: { ...rain, homePoint: HOME } }, (x) => x.mode === 'idle' && x.resting === true, mid());
    expect(back.state.x).toBeLessThan(GARDEN.minX);
  });

  it('不给户外环境（没有院子的房间、49 号的用法）时一切照旧', () => {
    const L = lab();
    const s = stepPetAi(pet('cat', { x: 860, y: 300 }), L.input(), 50, seq(0.1, 0.1, 0)).state;
    expect(s.action?.id ?? '').not.toMatch(/garden/);
    expect(s.exploreUntilMs).toBeUndefined();
  });

  it('回屋的落点：屋里离自动门最近的合法地面（默认家具摆放下取得到）', () => {
    const L = lab();
    const midY = (GARDEN.door.y1 + GARDEN.door.y2) / 2;
    expect(midY).toBe(200);
    const home = nearestWalkable({ x: GARDEN.door.x - 44, y: midY }, L.nav);
    expect(home).toEqual(HOME);
    expect(home!.x).toBe(1200);
    expect(isGardenX(home!.x)).toBe(false);
  });
});

describe('66 号：小屋院门下移对正路口（几何 / 后墙碰撞 / 计时）', () => {
  it('门线配置：door (1244,140..260,slant 0.2) 中点 y200，等待点和 path 首点对齐；开门 520 / 关门 590 / 0.6 可过，超市默认不变', () => {
    expect(GARDEN.door).toEqual({
      x: 1244, y1: 140, y2: 260, slant: 0.2,
      openMs: 520, closeMs: 590, passableAt: 0.6,
      indoorWaitX: 1228, outdoorWaitX: 1260,
    });
    expect((GARDEN.door.y1 + GARDEN.door.y2) / 2).toBe(200);
    expect(doorLineX(GARDEN.door, 140)).toBeCloseTo(1232, 6);
    expect(doorLineX(GARDEN.door, 200)).toBeCloseTo(1244, 6);
    expect(doorLineX(GARDEN.door, 260)).toBeCloseTo(1256, 6);
    expect(GARDEN.door.indoorWaitX).toBeCloseTo(doorLineX(GARDEN.door, 200) - 16, 6);
    expect(GARDEN.door.outdoorWaitX).toBeCloseTo(doorLineX(GARDEN.door, 200) + 16, 6);
    expect(GARDEN.path[0]).toEqual({ x: 1244, y: 200 });
    expect(GARDEN.path[0]!.y).toBe((GARDEN.door.y1 + GARDEN.door.y2) / 2);
    expect(GARDEN.path[0]!.x).toBe(doorLineX(GARDEN.door, GARDEN.path[0]!.y));

    // gardenWallCenterX：y ≤ y1 垂直接厨房后墙（xAt(y1)=1232），其余沿 doorLineX 斜门线
    for (const y of [0, 120, 130, 140]) expect(gardenWallCenterX(y)).toBeCloseTo(1232, 6);
    for (const y of [140.001, 200, 240, 260, 360]) expect(gardenWallCenterX(y)).toBeCloseTo(doorLineX(GARDEN.door, y), 6);
    expect(gardenWallCenterX(360)).toBeCloseTo(1276, 6);

    // RoomSimulation 用 createAutoDoorDef({ id, ...GARDEN.door })：开门 520ms 全开、0.6 可过（312ms）、关门 590ms
    const def = createAutoDoorDef({ id: 'garden_auto_door', ...GARDEN.door });
    expect(def).toMatchObject({ openMs: 520, closeMs: 590, passableAt: 0.6, sensor: AUTO_DOOR_DEFAULTS.sensor, holdMs: AUTO_DOOR_DEFAULTS.holdMs });
    const actor = { x: 1244, y: 200, heading: 0 as const, speed: 0 };
    let state = createAutoDoorState();
    expect(doorPassable(state, def)).toBe(false);
    state = stepAutoDoor(state, def, [actor], 312);
    expect(state.openness).toBeCloseTo(0.6, 9);
    expect(doorPassable(state, def)).toBe(true);
    state = stepAutoDoor(state, def, [actor], 520 - 312);
    expect(state).toMatchObject({ phase: 'open', openness: 1 });
    const closing = stepAutoDoor({ phase: 'open', openness: 1, holdLeftMs: 0 }, def, [], 1);
    expect(closing.phase).toBe('closing');
    const almost = stepAutoDoor(closing, def, [], 589);
    expect(almost.phase).toBe('closing');
    expect(almost.openness).toBeCloseTo(1 / 590, 9);
    expect(stepAutoDoor(almost, def, [], 1)).toMatchObject({ phase: 'closed', openness: 0 });

    // 超市自动门仍用 AUTO_DOOR_DEFAULTS（350 / 400 / 0.6），不被院门覆盖
    expect(AUTO_DOOR_DEFAULTS).toMatchObject({ openMs: 350, closeMs: 400, passableAt: 0.6 });
    expect(createAutoDoorDef({ id: 'gate_warehouse', x: 1240, y1: 280, y2: 400 })).toMatchObject({ openMs: 350, closeMs: 400, passableAt: 0.6 });
  });

  it('实体：门洞上方 y120..140 后墙垂直接厨房有实心碰撞，门叶 y140..260，下墙斜线 y260..360 轨线与旧禁摆不变；厨房经门洞到院子可走', () => {
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const back = registry.getResolved(HOME_DOOR_BACK_WALL_ID)!;
    expect(back.defId).toBe(HOME_DOOR_BACK_WALL_DEF_ID);
    expect(back.colliders).toHaveLength(1);
    expect(back.colliders[0]!.aabb).toEqual({ minX: 1227, minY: 120, maxX: 1237, maxY: 140 });
    expect([...back.colliders[0]!.blocks].sort()).toEqual(['npc', 'pet', 'player']);
    expect(homeOwnerInstanceIds(registry, 'builtin:garden_door_back_wall')).toEqual([HOME_DOOR_BACK_WALL_ID]);
    expect(homeDoorBackWallInstance()).toMatchObject({ transform: { x: 1232, y: 130 } });

    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    for (const footprint of [PLAYER_FOOTPRINT, PET_FOOTPRINT]) {
      expect(canOccupy({ x: 1232, y: 130 }, footprint, colliders), '后墙正中挡').toBe(false);
      const cross = sweepMove({ x: 1180, y: 130 }, { x: 120, y: 0 }, footprint, colliders);
      expect(cross.blocked, 'y=130 从厨房横穿到院子被后墙挡住').toBe(true);
      expect(cross.pos.x).toBeLessThan(1227);
    }
    // 门叶关闭时沿斜门线覆盖 y 140..260（上沿 1231..1233，下沿 1255..1257）
    const leaf = registry.updateInstance(homeDoorLeafInstance(false)).colliders;
    expect(leaf.find((c) => c.instanceId === 'home:garden_auto_door')!.aabb).toEqual({ minX: 1231, minY: 140, maxX: 1257, maxY: 260 });
    // 门下隔墙保持同一条斜线 y2..360：AABB x1251..1281、y260..360；旧 40 格禁摆仍保留
    const wall = registry.getResolved('home:garden_door_wall:0')!;
    expect(wall.colliders[0]!.aabb).toEqual({ minX: 1251, minY: 260, maxX: 1281, maxY: 360 });
    expect(BUILT_IN_HOME_FOOTPRINTS.find((fp) => fp.id === 'garden_door_wall')).toMatchObject({ minX: 31, maxX: 32, minY: 3, maxY: 6 });
    const placement = homeBuiltInPlacementShapes().find((p) => p.id === 'garden_door_wall')!;
    const shape = placement.shapes[0]!;
    expect(shape.kind).toBe('polygon');
    if (shape.kind === 'polygon') {
      const xs = shape.points.map((p) => p.x);
      const ys = shape.points.map((p) => p.y);
      expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([1240, 1280, 240, 360]);
    }

    // 导航格：厨房 → 院子有路，穿门线处落在新门洞 y 140..260 里；门洞中央可站（门叶默认登记为开）
    const nav = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const path = findPath(nav, { x: 1200, y: 220 }, { x: 1368, y: 220 });
    expect(path.length).toBeGreaterThan(0);
    let prev = { x: 1200, y: 220 };
    let crossings = 0;
    for (const pt of path) {
      if ((prev.x - GARDEN.door.x) * (pt.x - GARDEN.door.x) < 0) {
        crossings += 1;
        const t = (GARDEN.door.x - prev.x) / (pt.x - prev.x);
        const y = prev.y + (pt.y - prev.y) * t;
        expect(y).toBeGreaterThanOrEqual(GARDEN.door.y1);
        expect(y).toBeLessThanOrEqual(GARDEN.door.y2);
      }
      prev = pt;
    }
    expect(crossings).toBe(1);
    expect(canOccupy({ x: 1244, y: 200 }, PLAYER_FOOTPRINT, colliders), '新门洞中央可站').toBe(true);
  });
});

describe('50 号 §9：每张地图看不看得到天（天气层、动物避雨都读这一份登记）', () => {
  it('五张地图都登记了：小屋 mixed（只有院子 x ≥ 800 在户外）、小镇 outdoor、超市 / 银行 / 公交公司 indoor', () => {
    expect(auditWeatherExposure()).toEqual({ ok: true, errors: [] });
    expect([...['home', 'town', 'supermarket', 'bank', 'bus_company'].map((id) => mapExposure(id))]).toEqual(['mixed', 'outdoor', 'indoor', 'indoor', 'indoor']);
    expect(mapExposure('nowhere')).toBe('indoor');
    for (const x of [-480, 0, 760, 1239]) expect(isOutdoorPoint('home', x, 200)).toBe(false);
    for (const x of [1240, 1540, 1959]) expect(isOutdoorPoint('home', x, 200)).toBe(true);
    expect(isOutdoorPoint('town', 10, 10)).toBe(true);
    expect(isOutdoorPoint('supermarket', 800, 500)).toBe(false);
    expect(isOutdoorPoint('bank', 800, 500)).toBe(false);
    expect(isOutdoorPoint('bus_company', 800, 500)).toBe(false);
    expect(isOutdoorPoint('album', 1, 1)).toBe(false);
  });

  it('公交行车灯：白天雨雪雾强度 ≥ 1 开灯（1 档 dusk、≥ 2 档全亮），入库仍灭；夜里照常，公园灯只看真实天黑', () => {
    const at = (h: number, m = 0): number => h * 60 + m;
    for (const weather of [cond('rain', 1), cond('snow', 1), cond('sleet', 1), cond('fog', 1)]) {
      expect(weatherNeedsBusLights(weather)).toBe('dusk');
      expect(busLightingAt(at(12), weather)).toEqual({ lights: 'dusk', park: 0, parkLate: 0 });
    }
    for (const weather of [cond('rain', 2), cond('rain', 3), cond('snow', 3), cond('sleet', 2), cond('fog', 2)]) {
      expect(weatherNeedsBusLights(weather)).toBe('night');
      expect(busLightingAt(at(9, 30), weather)).toEqual({ lights: 'night', park: 0, parkLate: 0 });
    }
    for (const weather of [null, cond('clear'), cond('cloudy', 0), cond('unknown', 0), cond('rain', 0), cond('fog', 0)]) {
      expect(weatherNeedsBusLights(weather)).toBe('off');
      expect(busLightingAt(at(12), weather).lights).toBe('off');
    }
    expect(busLightsForPhase('parked', busLightingAt(at(12), cond('rain', 3)).lights)).toBe('off');
    expect(busLightsForPhase('ready', busLightingAt(at(23), cond('rain', 3)).lights)).toBe('off');
    for (const phase of ['cruise', 'returning', 'boarding'] as const) expect(busLightsForPhase(phase, busLightingAt(at(12), cond('snow', 2)).lights)).toBe('night');
    // 夜间规则不变；18–19 点中大雨雪雾时直接全亮；公园灯不受天气影响
    expect(busLightingAt(at(22), cond('clear'))).toEqual({ lights: 'night', park: 1, parkLate: 0 });
    expect(busLightingAt(at(18, 30)).lights).toBe('dusk');
    expect(busLightingAt(at(18, 30), cond('rain', 1)).lights).toBe('dusk');
    expect(busLightingAt(at(18, 30), cond('rain', 2)).lights).toBe('night');
    expect(busLightingAt(at(18, 30), cond('rain', 3)).park).toBe(busLightingAt(at(18, 30)).park);
    expect(busLightingAt(at(3), cond('rain', 3))).toEqual({ lights: 'night', park: 1, parkLate: 1 });
    expect(busLightingAt(at(12), cond('clear'))).toBe(busLightingAt(at(12)));
    // 变化键跟着天气走：不然开灯了也不写 DOM
    expect(busLightingKey(at(12))).not.toBe(busLightingKey(at(12), cond('rain', 2)));
    expect(busLightingKey(at(22))).toBe(busLightingKey(at(22), cond('rain', 3)));
    expect(busLightingKey(at(12), cond('clear'))).toBe(busLightingKey(at(12), cond('cloudy', 0)));
  });
});
