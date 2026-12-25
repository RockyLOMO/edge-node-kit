/**
 * 62 号 §5：全室外区域共享的昼夜与天气视觉纯计算模块（零 DOM、零网络、零第二时钟/天气源）。
 *
 * 数据流：worldClock (computeLighting / lightStep) + worldEnvironment (effective weather)
 *        → computeOutdoorVisualState() → outdoorStyleVars() → 院子 / 小镇 / 未来室外区域共用。
 */
import type { WeatherCondition } from '../../../../../shared/weather/weather';
import { computeLighting, lightStep, type LightingPhase } from '../clock/worldClock';

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface OutdoorPalette {
  readonly skyTop: string;
  readonly skyHorizon: string;
  readonly groundTop: string;
  readonly groundBottom: string;
  readonly path: string;
  readonly waterTop: string;
  readonly waterBottom: string;
  readonly shadowAlpha: number;
  readonly overlayColor: string;
  readonly overlayAlpha: number;
}

export interface OutdoorVisualState {
  readonly phase: LightingPhase;
  readonly minuteOfDay: number;
  readonly darkness: number;
  readonly lampFactor: number;
  readonly windowFactor: number;
  readonly weatherKind: WeatherCondition['phenomenon'];
  readonly weatherIntensity: number;
  readonly palette: OutdoorPalette;
  readonly sunOpacity: number;
  readonly moonOpacity: number;
  readonly starOpacity: number;
  readonly showButterflies: boolean;
  readonly visualKey: string;
}

function parseHex(hex: string): RgbColor {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function toHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    '#' +
    ((1 << 24) | (clamp(r) << 16) | (clamp(g) << 8) | clamp(b))
      .toString(16)
      .slice(1)
      .toUpperCase()
  );
}

function lerpHex(a: string, b: string, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const ca = parseHex(a);
  const cb = parseHex(b);
  return toHex(ca.r + (cb.r - ca.r) * k, ca.g + (cb.g - ca.g) * k, ca.b + (cb.b - ca.b) * k);
}

/** 62 号 §5.2 五时段 sRGB 色板种子（凌晨明显比普通夜晚更深更冷，且保留可读性） */
const PHASE_COLORS = {
  dawn: {
    skyTop: '#617DAA',
    skyHorizon: '#FFD6A8',
    groundTop: '#78A99A',
    groundBottom: '#5D8F82',
    path: '#D8C5AB',
    waterTop: '#90BDD7',
    waterBottom: '#4F8EBA',
    shadowAlpha: 0.16,
    overlayColor: '#617DAA',
    overlayAlpha: 0.1,
  },
  day: {
    skyTop: '#AEE3FF',
    skyHorizon: '#EFFBFF',
    groundTop: '#AEEC87',
    groundBottom: '#8FDD70',
    path: '#E8D5B8',
    waterTop: '#8FE0FF',
    waterBottom: '#45BDF5',
    shadowAlpha: 0.18,
    overlayColor: '#000000',
    overlayAlpha: 0,
  },
  dusk: {
    skyTop: '#9A82D2',
    skyHorizon: '#FFB6CE',
    groundTop: '#8CC884',
    groundBottom: '#6CA86F',
    path: '#E2C4B4',
    waterTop: '#9BC8F2',
    waterBottom: '#6498D4',
    shadowAlpha: 0.2,
    overlayColor: '#6C54A8',
    overlayAlpha: 0.08,
  },
  night: {
    skyTop: '#202F56',
    skyHorizon: '#47577E',
    groundTop: '#416B5B',
    groundBottom: '#31544A',
    path: '#6C7180',
    waterTop: '#5683A4',
    waterBottom: '#284E79',
    shadowAlpha: 0.12,
    overlayColor: '#1E2D52',
    overlayAlpha: 0.22,
  },
  late_night: {
    skyTop: '#111D37',
    skyHorizon: '#2D3D61',
    groundTop: '#2C504B',
    groundBottom: '#1F3B3A',
    path: '#4E5969',
    waterTop: '#386481',
    waterBottom: '#1C3959',
    shadowAlpha: 0.08,
    overlayColor: '#0D1730',
    overlayAlpha: 0.34,
  },
} as const satisfies Record<LightingPhase, OutdoorPalette>;

function desaturateToward(hex: string, target: string, amount: number): string {
  return lerpHex(hex, target, amount);
}

/**
 * 计算任意室外区域在给定小镇当地分钟数与有效天气下的统一视觉状态。
 */
export function computeOutdoorVisualState(
  minuteOfDay: number,
  weather: WeatherCondition = { phenomenon: 'clear', intensity: 0 },
): OutdoorVisualState {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  const lighting = computeLighting(m);
  const base = PHASE_COLORS[lighting.phase];

  let palette: OutdoorPalette = base;
  if (lighting.phase === 'dawn') {
    const t = (m - 360) / 60;
    palette = {
      skyTop: lerpHex(PHASE_COLORS.dawn.skyTop, PHASE_COLORS.day.skyTop, t),
      skyHorizon: lerpHex(PHASE_COLORS.dawn.skyHorizon, PHASE_COLORS.day.skyHorizon, t),
      groundTop: lerpHex(PHASE_COLORS.dawn.groundTop, PHASE_COLORS.day.groundTop, t),
      groundBottom: lerpHex(PHASE_COLORS.dawn.groundBottom, PHASE_COLORS.day.groundBottom, t),
      path: lerpHex(PHASE_COLORS.dawn.path, PHASE_COLORS.day.path, t),
      waterTop: lerpHex(PHASE_COLORS.dawn.waterTop, PHASE_COLORS.day.waterTop, t),
      waterBottom: lerpHex(PHASE_COLORS.dawn.waterBottom, PHASE_COLORS.day.waterBottom, t),
      shadowAlpha: PHASE_COLORS.dawn.shadowAlpha + (PHASE_COLORS.day.shadowAlpha - PHASE_COLORS.dawn.shadowAlpha) * t,
      overlayColor: PHASE_COLORS.dawn.overlayColor,
      overlayAlpha: PHASE_COLORS.dawn.overlayAlpha * (1 - t),
    };
  } else if (lighting.phase === 'dusk') {
    const t = (m - 1080) / 60;
    palette = {
      skyTop: lerpHex(PHASE_COLORS.dusk.skyTop, PHASE_COLORS.night.skyTop, t * 0.7),
      skyHorizon: lerpHex(PHASE_COLORS.dusk.skyHorizon, PHASE_COLORS.night.skyHorizon, t * 0.7),
      groundTop: lerpHex(PHASE_COLORS.dusk.groundTop, PHASE_COLORS.night.groundTop, t * 0.65),
      groundBottom: lerpHex(PHASE_COLORS.dusk.groundBottom, PHASE_COLORS.night.groundBottom, t * 0.65),
      path: lerpHex(PHASE_COLORS.dusk.path, PHASE_COLORS.night.path, t * 0.65),
      waterTop: lerpHex(PHASE_COLORS.dusk.waterTop, PHASE_COLORS.night.waterTop, t * 0.65),
      waterBottom: lerpHex(PHASE_COLORS.dusk.waterBottom, PHASE_COLORS.night.waterBottom, t * 0.65),
      shadowAlpha: PHASE_COLORS.dusk.shadowAlpha + (PHASE_COLORS.night.shadowAlpha - PHASE_COLORS.dusk.shadowAlpha) * t,
      overlayColor: lerpHex(PHASE_COLORS.dusk.overlayColor, PHASE_COLORS.night.overlayColor, t),
      overlayAlpha: PHASE_COLORS.dusk.overlayAlpha + (PHASE_COLORS.night.overlayAlpha - PHASE_COLORS.dusk.overlayAlpha) * t,
    };
  }

  const kind = weather.phenomenon;
  const intensity = Math.max(0, Math.min(3, weather.intensity || 0));
  const overcast =
    kind === 'rain' || kind === 'sleet'
      ? 0.34 + intensity * 0.08
      : kind === 'snow'
        ? 0.24 + intensity * 0.05
        : kind === 'cloudy'
          ? 0.28
          : kind === 'fog'
            ? 0.22
            : kind === 'unknown'
              ? 0.16
              : 0;

  if (overcast > 0) {
    const skyGrey = lighting.phase === 'late_night' ? '#243047' : lighting.phase === 'night' ? '#394761' : '#9EB1C2';
    palette = {
      ...palette,
      skyTop: desaturateToward(palette.skyTop, skyGrey, overcast),
      skyHorizon: desaturateToward(palette.skyHorizon, skyGrey, overcast * 0.8),
      shadowAlpha: palette.shadowAlpha * Math.max(0.25, 1 - overcast * 1.4),
    };
  }

  const isClear = kind === 'clear';
  const isNight = lighting.phase === 'night' || lighting.phase === 'late_night';
  const sunOpacity = lighting.phase === 'day' && isClear ? 1 : lighting.phase === 'dawn' && isClear ? 0.55 : lighting.phase === 'dusk' && isClear ? 0.45 : 0;
  const moonOpacity = isNight ? (isClear ? 1 : 0.25) : 0;
  const starOpacity = isNight && isClear ? (lighting.phase === 'late_night' ? 1 : 0.72) : 0;
  const showButterflies = lighting.phase === 'day' && isClear;

  const visualKey = [
    lighting.phase,
    lightStep(lighting.darkness),
    lightStep(lighting.streetLamp),
    lightStep(lighting.homeWindow),
    kind,
    intensity,
  ].join('|');

  return {
    phase: lighting.phase,
    minuteOfDay: m,
    darkness: lighting.darkness,
    lampFactor: lighting.streetLamp,
    windowFactor: lighting.homeWindow,
    weatherKind: kind,
    weatherIntensity: intensity,
    palette,
    sunOpacity,
    moonOpacity,
    starOpacity,
    showButterflies,
    visualKey,
  };
}

/** 转为稳定 CSS 自定义变量，供院子 SVG、小镇 SVG 与未来室外场景同源消费 */
export function outdoorStyleVars(state: OutdoorVisualState): Readonly<Record<string, string>> {
  const { palette } = state;
  return {
    '--ov-sky-top': palette.skyTop,
    '--ov-sky-horizon': palette.skyHorizon,
    '--ov-ground-top': palette.groundTop,
    '--ov-ground-bottom': palette.groundBottom,
    '--ov-path': palette.path,
    '--ov-water-top': palette.waterTop,
    '--ov-water-bottom': palette.waterBottom,
    '--ov-shadow-alpha': palette.shadowAlpha.toFixed(2),
    '--ov-overlay-color': palette.overlayColor,
    '--ov-overlay-alpha': palette.overlayAlpha.toFixed(2),
    '--ov-lamp': state.lampFactor.toFixed(2),
    '--ov-window': state.windowFactor.toFixed(2),
    '--ov-sun-opacity': state.sunOpacity.toFixed(2),
    '--ov-moon-opacity': state.moonOpacity.toFixed(2),
    '--ov-star-opacity': state.starOpacity.toFixed(2),
  };
}
