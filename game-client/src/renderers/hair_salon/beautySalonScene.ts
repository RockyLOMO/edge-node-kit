import { mirrorGlass } from '../mirrorGlass';
/**
 * 52 号 §5：星光美容院（1440×900）程序化绘本风 SVG 室内场景与工具特效渲染器（纯渲染，零存档/网络/定时器）。
 * 所有家具、服务椅、工具、宠物等候垫与门户均直接从 core/scene/beautyMap.ts 单一坐标源绘制。
 */
import type { BeautyActionKind } from '../../../../shared/actor/appearance';
import { BEAUTY_PROPS, BEAUTY_WORLD_H, BEAUTY_WORLD_W, BEAUTY_ZONES, type BeautyPropDef } from '../../core/scene/hair_salon/beautyMap';
import { scopeIds, svgUid } from '../uid';

export interface BeautyWindowWeather {
  readonly skyTop: string;
  readonly skyBottom: string;
  readonly outdoorNote: 'clear' | 'rain' | 'snow' | 'fog';
}

export function renderBeautySalonBackgroundSvg(windowWeather?: BeautyWindowWeather): string {
  const skyTop = windowWeather?.skyTop ?? '#BAE6FD';
  const skyBot = windowWeather?.skyBottom ?? '#FEF9C3';
  const outdoorNote = windowWeather?.outdoorNote ?? 'clear';

  const zoneBg: Record<string, { fill: string; stroke: string }> = {
    reception: { fill: '#F3E8FF', stroke: '#D8B4FE' },
    wash: { fill: '#E0F2FE', stroke: '#7DD3FC' },
    style: { fill: '#FCE7F3', stroke: '#F9A8D4' },
    checkout: { fill: '#FEF3C7', stroke: '#FCD34D' },
    color: { fill: '#EDE9FE', stroke: '#C4B5FD' },
    makeup: { fill: '#FFE4E6', stroke: '#FDA4AF' },
    waiting_exit: { fill: '#DCFCE7', stroke: '#86EFAC' },
  };

  const zonesMarkup = BEAUTY_ZONES.map((z) => {
    const style = zoneBg[z.id] ?? { fill: '#FFF7FB', stroke: '#FBCFE8' };
    const x = z.minX;
    const y = z.minY ?? 40;
    const w = z.maxX - z.minX;
    const h = (z.maxY ?? 340) - y;
    return `
      <g class="beauty-zone-floor" data-beauty-zone="${z.id}">
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="24" fill="${style.fill}" stroke="${style.stroke}" stroke-width="3" opacity="0.92"/>
        <text x="${x + 18}" y="${y + 28}" font-size="14" font-weight="800" fill="#5B466E" opacity="0.82">${z.icon} ${z.en} · ${z.zh}</text>
      </g>`;
  }).join('');

  const windowRainOrSnow =
    outdoorNote === 'rain'
      ? `<g stroke="#60A5FA" stroke-width="1.5" opacity="0.65"><line x1="658" y1="8" x2="652" y2="26"/><line x1="690" y1="6" x2="684" y2="24"/><line x1="726" y1="8" x2="720" y2="26"/><line x1="758" y1="6" x2="752" y2="24"/></g>`
      : outdoorNote === 'snow'
        ? `<g fill="#FFFFFF" opacity="0.9"><circle cx="660" cy="14" r="2.5"/><circle cx="696" cy="22" r="2"/><circle cx="728" cy="12" r="2.5"/><circle cx="764" cy="20" r="2"/></g>`
        : `<circle cx="758" cy="16" r="8" fill="#FEF08A" opacity="0.95"/>`;

  const propsMarkup = BEAUTY_PROPS.map((p) => renderPropSvg(p)).join('');

  return scopeIds(`<svg viewBox="0 0 ${BEAUTY_WORLD_W} ${BEAUTY_WORLD_H}" class="beauty-salon-bg-svg" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="Starlight Beauty Salon 星光美容院">
    <defs>
      <linearGradient id="bs-wall" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FDF2F8"/>
        <stop offset="100%" stop-color="#FFF9FC"/>
      </linearGradient>
      <linearGradient id="bs-win-sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${skyTop}"/>
        <stop offset="100%" stop-color="${skyBot}"/>
      </linearGradient>
      <pattern id="bs-tile" width="40" height="40" patternUnits="userSpaceOnUse">
        <rect width="40" height="40" fill="#FFFDF9"/>
        <path d="M40 0H0V40" fill="none" stroke="#F6E8F2" stroke-width="1"/>
      </pattern>
    </defs>

    <!-- 建筑外墙与奶油地砖 -->
    <rect width="${BEAUTY_WORLD_W}" height="${BEAUTY_WORLD_H}" fill="url(#bs-wall)"/>
    <rect x="40" y="40" width="1360" height="820" rx="28" fill="url(#bs-tile)" stroke="#E9D5FF" stroke-width="5"/>

    <!-- 北墙观景窗（只读室外天气，室内干燥无雨雪） -->
    <g class="beauty-weather-window" data-window-weather="${outdoorNote}">
      <rect x="630" y="4" width="180" height="32" rx="10" fill="url(#bs-win-sky)" stroke="#F9A8D4" stroke-width="3"/>
      ${windowRainOrSnow}
      <line x1="720" y1="4" x2="720" y2="36" stroke="#FFFFFF" stroke-width="2.5" opacity="0.8"/>
    </g>

    <!-- 七大功能分区地毯 -->
    ${zonesMarkup}

    <!-- 中央无障碍公共走廊 (y=360..540) -->
    <g class="beauty-corridor">
      <rect x="52" y="366" width="1336" height="168" rx="22" fill="#FFFBF2" stroke="#F3E2C6" stroke-width="2.5"/>
      <line x1="120" y1="450" x2="1320" y2="450" stroke="#E8CFA8" stroke-width="3" stroke-dasharray="14 10" opacity="0.8"/>
      <text x="108" y="392" font-size="13" font-weight="800" fill="#8C6D46">入口 Entrance →</text>
      <text x="640" y="392" font-size="13" font-weight="800" fill="#8C6D46">公共通行走廊 · Main Walkway</text>
      <text x="1220" y="392" font-size="13" font-weight="800" fill="#8C6D46">→ 出口 Exit</text>
    </g>

    <!-- 家具、座椅、镜子、宠物等候垫与工具 -->
    <g class="beauty-props-layer">${propsMarkup}</g>
  </svg>`, `beauty_${svgUid()}`);
}

function renderPropSvg(p: BeautyPropDef): string {
  const cx = p.x + p.w / 2;
  const cy = p.y + p.h / 2;
  let art = '';

  if (p.kind === 'desk' || p.kind === 'counter') {
    const fill = p.id === 'checkout_counter' ? '#FDE68A' : '#E9D5FF';
    const stroke = p.id === 'checkout_counter' ? '#D97706' : '#9333EA';
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="16" fill="${fill}" stroke="${stroke}" stroke-width="3"/>
      <rect x="${p.x + 10}" y="${p.y + 8}" width="${p.w - 20}" height="18" rx="8" fill="#FFFFFF" opacity="0.72"/>
      <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="14" font-weight="900" fill="#473B55">${p.icon} ${p.zh}</text>`;
  } else if (p.kind === 'seat') {
    const cushion = p.id === 'seat_wash' ? '#BAE6FD' : p.id === 'seat_color' ? '#DDD6FE' : p.id === 'seat_makeup' ? '#FECDD3' : '#FBCFE8';
    const rim = p.id === 'seat_wash' ? '#0284C7' : p.id === 'seat_color' ? '#7C3AED' : p.id === 'seat_makeup' ? '#E11D48' : '#DB2777';
    art = `
      <ellipse cx="${cx}" cy="${p.y + p.h - 8}" rx="${p.w * 0.44}" ry="10" fill="#CBD5E1" opacity="0.65"/>
      <rect x="${p.x + 6}" y="${p.y}" width="${p.w - 12}" height="${p.h - 14}" rx="18" fill="${cushion}" stroke="${rim}" stroke-width="3"/>
      <rect x="${p.x + 12}" y="${p.y + 8}" width="${p.w - 24}" height="16" rx="8" fill="#FFFFFF" opacity="0.55"/>
      <text x="${cx}" y="${p.y + p.h - 20}" text-anchor="middle" font-size="11.5" font-weight="800" fill="#473B55">${p.zh}</text>`;
  } else if (p.kind === 'mirror') {
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="16" fill="#E0F2FE" stroke="#F472B6" stroke-width="4"/>
      <rect x="${p.x + 8}" y="${p.y + 8}" width="${p.w - 16}" height="${p.h - 16}" rx="10" fill="#FFFFFF" opacity="0.75"/>${mirrorGlass(p.x + p.w / 2, p.y + p.h / 2, p.w / 2 - 8, p.h / 2 - 8, p.y + p.h, true)}
      <circle cx="${p.x + 10}" cy="${p.y + 10}" r="4" fill="#FEF08A"/>
      <circle cx="${p.x + p.w - 10}" cy="${p.y + 10}" r="4" fill="#FEF08A"/>
      <text x="${cx}" y="${cy + 5}" text-anchor="middle" font-size="13" font-weight="800" fill="#7E22CE">${p.icon} ${p.zh}</text>`;
  } else if (p.kind === 'pet_mat') {
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="20" fill="#FEF3C7" stroke="#F59E0B" stroke-width="3" stroke-dasharray="6 3"/>
      <ellipse cx="${cx}" cy="${cy - 4}" rx="24" ry="13" fill="#FFFBEB"/>
      <text x="${cx}" y="${cy + 2}" text-anchor="middle" font-size="16">🐾</text>
      <text x="${cx}" y="${p.y + p.h - 6}" text-anchor="middle" font-size="10.5" font-weight="800" fill="#92400E">宠物等候垫</text>`;
  } else if (p.kind === 'bench') {
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="14" fill="#FDE68A" stroke="#CA8A04" stroke-width="2.5"/>
      <rect x="${p.x + 8}" y="${p.y + 6}" width="${p.w - 16}" height="14" rx="6" fill="#FFFBEB" opacity="0.8"/>`;
  } else if (p.kind === 'rack') {
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="14" fill="#F3E8FF" stroke="#A855F7" stroke-width="2.5"/>
      <text x="${cx}" y="${cy + 6}" text-anchor="middle" font-size="22">${p.icon}</text>`;
  } else if (p.kind === 'door') {
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="12" fill="#FFF7ED" stroke="#F472B6" stroke-width="3"/>
      <text x="${cx}" y="${cy + 6}" text-anchor="middle" font-size="22">🚪</text>`;
  } else {
    // 工具图标徽章（触控 ≥ 48×48）
    art = `
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="14" fill="#FFFFFF" stroke="#E9A8D4" stroke-width="2.5"/>
      <text x="${cx}" y="${cy + 6}" text-anchor="middle" font-size="22">${p.icon}</text>`;
  }

  return `<g class="beauty-hotspot beauty-prop-${p.kind}" data-beauty-prop="${p.id}" data-prop-zone="${p.zone}" role="button" tabindex="0" aria-label="${p.en} ${p.zh}">${art}</g>`;
}

/** 服务动作期间在顾客座位上方播放的可视化特效（水泡/风流/剪刀星光/染发光晕/美妆星尘） */
export function renderBeautyEffectSvg(actionKind: BeautyActionKind, x: number, y: number): string {
  if (actionKind === 'wash_bubble' || actionKind === 'wash_mask') {
    return `<g class="beauty-fx-anim" transform="translate(${x},${y - 72})">
      <circle cx="-18" cy="-8" r="10" fill="#BAE6FD" stroke="#38BDF8" stroke-width="2" opacity="0.9"/>
      <circle cx="8" cy="-16" r="13" fill="#E0F2FE" stroke="#0EA5E9" stroke-width="2" opacity="0.92"/>
      <circle cx="22" cy="-2" r="8" fill="#BAE6FD" stroke="#38BDF8" stroke-width="2" opacity="0.88"/>
      <text x="0" y="-26" text-anchor="middle" font-size="18">${actionKind === 'wash_mask' ? '✨' : '💧'}</text>
    </g>`;
  }
  if (actionKind === 'wash_dry') {
    return `<g class="beauty-fx-anim" transform="translate(${x},${y - 68})">
      <path d="M-28 -6 Q-6 -16 18 -6" fill="none" stroke="#38BDF8" stroke-width="3" stroke-linecap="round"/>
      <path d="M-24 6 Q0 -4 24 6" fill="none" stroke="#7DD3FC" stroke-width="2.5" stroke-linecap="round"/>
      <text x="0" y="-20" text-anchor="middle" font-size="18">💨</text>
    </g>`;
  }
  if (actionKind === 'dye') {
    return `<g class="beauty-fx-anim" transform="translate(${x},${y - 72})">
      <circle cx="-14" cy="-6" r="9" fill="#F472B6" opacity="0.65"/>
      <circle cx="14" cy="-10" r="10" fill="#A855F7" opacity="0.65"/>
      <circle cx="0" cy="-20" r="8" fill="#38BDF8" opacity="0.65"/>
      <text x="0" y="-26" text-anchor="middle" font-size="18">🎨</text>
    </g>`;
  }
  const ico =
    actionKind === 'brush'
      ? '💇'
      : actionKind === 'style.cut'
        ? '✂️'
        : actionKind === 'style.curl'
          ? '🌀'
          : actionKind === 'lips'
            ? '💄'
            : actionKind === 'blush'
              ? '🌸'
              : actionKind === 'eyeColor'
                ? '👁️'
                : '✨';
  return `<g class="beauty-fx-anim" transform="translate(${x},${y - 72})">
    <circle cx="-16" cy="-10" r="6" fill="#FDE047" opacity="0.85"/>
    <circle cx="18" cy="-14" r="5" fill="#F9A8D4" opacity="0.85"/>
    <text x="0" y="-20" text-anchor="middle" font-size="22">${ico}</text>
  </g>`;
}
