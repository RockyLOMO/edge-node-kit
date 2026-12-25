/**
 * 星光手机的纯美术（程序化 SVG，无外部素材）：
 * - 壁纸：粉色朝霞天空 + 云朵 + 星光 + 小城堡 + 薄荷色小山，铺在所有 App 界面最底层；
 * - 线性小图标：返回 / 桌面 / 提示星光 / 信号 / 电量，不依赖系统 emoji 字体，新旧设备外观一致。
 *
 * 只输出美术字符串：不读写存档、不碰 DOM。defs 里的渐变 id 统一走 scopeIds + svgUid 做实例作用域。
 */
import { scopeIds, svgUid } from '../uid';

const WALLPAPER = `<svg class="sp-wallpaper-svg" viewBox="0 0 400 700" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
  <defs>
    <linearGradient id="sp-wp-sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffdcee"/><stop offset=".42" stop-color="#f1e6ff"/><stop offset="1" stop-color="#d7f0ff"/>
    </linearGradient>
    <linearGradient id="sp-wp-hill-a" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#cdf6e0"/><stop offset="1" stop-color="#a4e6c6"/>
    </linearGradient>
    <linearGradient id="sp-wp-hill-b" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#b9eed4"/><stop offset="1" stop-color="#8fdbb6"/>
    </linearGradient>
    <radialGradient id="sp-wp-glow"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="400" height="700" fill="url(#sp-wp-sky)"/>
  <circle cx="318" cy="112" r="96" fill="url(#sp-wp-glow)"/>
  <circle cx="318" cy="112" r="34" fill="#fff8cf"/>
  <g class="sp-wp-cloud" opacity=".62"><ellipse cx="74" cy="186" rx="50" ry="14" fill="#fff"/><ellipse cx="100" cy="174" rx="26" ry="15" fill="#fff"/><ellipse cx="54" cy="176" rx="19" ry="11" fill="#fff"/></g>
  <g class="sp-wp-cloud sp-wp-cloud-2" opacity=".55"><ellipse cx="316" cy="286" rx="44" ry="12" fill="#fff"/><ellipse cx="336" cy="276" rx="21" ry="12" fill="#fff"/><ellipse cx="298" cy="278" rx="16" ry="10" fill="#fff"/></g>
  <g class="sp-wp-cloud sp-wp-cloud-3" opacity=".6"><ellipse cx="226" cy="430" rx="40" ry="11" fill="#fff"/><ellipse cx="246" cy="421" rx="19" ry="11" fill="#fff"/><ellipse cx="210" cy="424" rx="14" ry="9" fill="#fff"/></g>
  <g class="sp-wp-spark" fill="#fff"><path d="M58 44l3.2 8.2 8.2 3.2-8.2 3.2L58 67l-3.2-8.4-8.2-3.2 8.2-3.2z"/><path d="M352 196l2.6 6.6 6.6 2.6-6.6 2.6-2.6 6.6-2.6-6.6-6.6-2.6 6.6-2.6z" opacity=".85"/><path d="M232 96l2.2 5.6 5.6 2.2-5.6 2.2-2.2 5.6-2.2-5.6-5.6-2.2 5.6-2.2z" opacity=".8"/><path d="M30 318l2.4 6.2 6.2 2.4-6.2 2.4-2.4 6.2-2.4-6.2-6.2-2.4 6.2-2.4z" opacity=".75"/><path d="M366 432l2.6 6.6 6.6 2.6-6.6 2.6-2.6 6.6-2.6-6.6-6.6-2.6 6.6-2.6z" opacity=".9"/></g>
  <path d="M0 520 Q 96 462 200 502 T 400 486 V700 H0 Z" fill="url(#sp-wp-hill-a)"/>
  <g class="sp-wp-castle">
    <rect x="70" y="450" width="52" height="26" rx="4" fill="#fff" opacity=".96"/>
    <rect x="62" y="434" width="16" height="42" rx="5" fill="#fff" opacity=".96"/>
    <rect x="114" y="434" width="16" height="42" rx="5" fill="#fff" opacity=".96"/>
    <path d="M60 434 L70 418 L80 434Z" fill="#f9a8d4"/>
    <path d="M112 434 L122 418 L132 434Z" fill="#f9a8d4"/>
    <rect x="88" y="426" width="16" height="50" rx="5" fill="#fff" opacity=".96"/>
    <path d="M86 426 L96 408 L106 426Z" fill="#f472b6"/>
    <rect x="93" y="458" width="6" height="13" rx="3" fill="#c084fc"/>
    <circle cx="96" cy="442" r="3" fill="#fde047"/>
  </g>
  <path d="M0 566 Q 140 506 260 548 T 400 534 V700 H0 Z" fill="url(#sp-wp-hill-b)"/>
  <path d="M0 520 Q 96 462 200 502 T 400 486" fill="none" stroke="#fff" stroke-width="2" opacity=".6"/>
</svg>`;

/** 每次调用得到一份独立作用域的壁纸（渐变 id 带实例后缀，多个实例同页也不互相引用） */
export function renderPhoneWallpaperSVG(): string {
  return scopeIds(WALLPAPER, svgUid());
}

export type PhoneGlyphName = 'back' | 'home' | 'sparkle' | 'signal' | 'battery' | 'refresh';

const GLYPH: Record<PhoneGlyphName, { box: string; paths: string }> = {
  back: {
    box: '0 0 24 24',
    paths: '<path d="M14.5 5.5 8 12l6.5 6.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  home: {
    box: '0 0 24 24',
    paths:
      '<path d="M4 11.2 12 4.2l8 7" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.5 10.6V19a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-8.4" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 20v-4.6h4V20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>',
  },
  refresh: {
    box: '0 0 24 24',
    paths:
      '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/><path d="M19.9 3.4v4.8h-4.8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  sparkle: {
    box: '0 0 24 24',
    paths:
      '<path d="M11 2.5l2.1 5.6 5.6 2.1-5.6 2.1L11 17.9l-2.1-5.6-5.6-2.1 5.6-2.1z" fill="currentColor"/><path d="M18.6 15.2l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z" fill="currentColor" opacity=".8"/>',
  },
  signal: {
    box: '0 0 20 14',
    paths:
      '<rect x="1" y="9" width="3" height="4" rx="1" fill="currentColor"/><rect x="6" y="6.4" width="3" height="6.6" rx="1" fill="currentColor"/><rect x="11" y="3.6" width="3" height="9.4" rx="1" fill="currentColor"/><rect x="16" y="0.6" width="3" height="12.4" rx="1" fill="currentColor"/>',
  },
  battery: {
    box: '0 0 30 14',
    paths:
      '<rect x="1" y="1.4" width="24" height="11.2" rx="3.6" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="3.3" y="3.7" width="17.2" height="6.6" rx="1.8" fill="currentColor"/><rect x="26.6" y="4.8" width="2.4" height="4.4" rx="1.2" fill="currentColor"/>',
  },
};

/** 手机里的线性小图标；extraClass 用来加状态类（例如信号离线时 `is-offline`） */
export function renderPhoneGlyphSVG(name: PhoneGlyphName, extraClass = ''): string {
  const cls = ['sp-glyph', `sp-glyph-${name}`, extraClass].filter(Boolean).join(' ');
  return `<svg viewBox="${GLYPH[name].box}" class="${cls}" aria-hidden="true" focusable="false">${GLYPH[name].paths}</svg>`;
}

/** 天气 App 的插画种类（由天气文字映射，见 starPhone.ts 的 weatherArtKind） */
export type WeatherArtKind = 'sunny' | 'partly' | 'cloudy' | 'rain' | 'snow' | 'thunder' | 'fog';

const CLOUD = '<path d="M15 34a8.5 8.5 0 0 1 .9-17 10.5 10.5 0 0 1 20.2 3.2A7 7 0 0 1 35 34z" fill="#fff" stroke="#cbd5e1" stroke-width="1.4" stroke-linejoin="round"/>';
const SUN = '<circle cx="24" cy="24" r="9" fill="#fbbf24"/><g stroke="#fbbf24" stroke-width="3" stroke-linecap="round"><path d="M24 6v5M24 37v5M6 24h5M37 24h5M11.3 11.3l3.5 3.5M33.2 33.2l3.5 3.5M11.3 36.7l3.5-3.5M33.2 14.8l3.5-3.5"/></g>';

/** 纯色块插画，不用渐变，所以不需要 defs，也就没有 id 作用域问题 */
const WEATHER_ART: Record<WeatherArtKind, string> = {
  sunny: SUN,
  partly: '<circle cx="17" cy="16" r="7.5" fill="#fbbf24"/><g stroke="#fbbf24" stroke-width="2.6" stroke-linecap="round"><path d="M17 3.5V7M4.5 16H8M8.2 7.2l2.5 2.5M25.8 7.2l-2.5 2.5"/></g><g transform="translate(2 5)">' + CLOUD + '</g>',
  cloudy: '<g transform="translate(7 -6)" opacity=".7">' + CLOUD + '</g>' + CLOUD,
  rain: CLOUD + '<g stroke="#38bdf8" stroke-width="3" stroke-linecap="round"><path d="M17 38l-2 5M25 38l-2 5M33 38l-2 5"/></g>',
  snow: CLOUD + '<g fill="#93c5fd"><circle cx="16" cy="40" r="2.3"/><circle cx="24" cy="43.5" r="2.3"/><circle cx="32" cy="40" r="2.3"/></g>',
  thunder: CLOUD + '<path d="M26 29l-8 11h5.5L20 47l10-13h-5.5l4-5z" fill="#f59e0b"/>',
  fog: '<g stroke="#94a3b8" stroke-width="3.4" stroke-linecap="round"><path d="M8 17h32M13 25.5h28M8 34h32"/></g>',
};

/** 天气插画（纯 SVG，无外部素材）；kind 未知时画多云 */
export function renderWeatherIconSVG(kind: WeatherArtKind, size = 48): string {
  const art = WEATHER_ART[kind] ?? WEATHER_ART.cloudy;
  return `<svg viewBox="0 0 48 48" width="${size}" height="${size}" class="sp-weather-art" aria-hidden="true" focusable="false">${art}</svg>`;
}
