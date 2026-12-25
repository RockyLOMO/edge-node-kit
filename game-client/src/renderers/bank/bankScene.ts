/**
 * 星光银行（Starlight Bank）绘本风 5 分区长卷 SVG 渲染器（Doc 38 M7 · 1620×360 与小屋同尺度）。
 *
 * 复用 M4 程序化银行设施资产库（bankFixtures.ts）：
 * 1. Entrance (0..310)：双开玻璃自动门 + 银行门头 + 欢迎地垫 + 保安执勤位；
 * 2. Ticket Machine (310..620)：智能触屏取号机 + 利率海报 + 隔离带；
 * 3. Waiting Area (620..980)：悬空 LED 叫号屏（动态更新叫号文字）+ 3 排柔蓝等候长椅；
 * 4. Counters (980..1360)：1 号（兑换/查账）与 2 号（存钱/取款）透明玻璃柜台（独立前景层使柜员自然站在台后）；
 * 5. Exit (1360..1620)：星光金库装饰 + 返回小镇出口双开门 + 绿植。
 */
import { BANK_ANCHORS, BANK_WORLD_H, BANK_WORLD_W } from '../../core/scene/bank/bankSceneDef';
import {
  renderBankDoubleDoorSVG,
  renderBankVaultDecorSVG,
  renderQueueLedDisplaySVG,
  renderTellerCounterSVG,
  renderTicketKioskSVG,
  renderWaitingBenchSVG,
} from '../fixtures/bankFixtures';
import { svgUid } from '../uid';

/**
 * 银行设施美术的脚点相对 BANK_ANCHORS 的偏移：取号机 / 柜台的锚点是设施本体中心（碰撞体的那一点），
 * 美术的脚点在它下方几像素（取号机底座 6、柜台台面下沿 4）。57 号：渲染只读这一张表 + 这两个偏移，不再抄坐标。
 */
export const BANK_ART_FOOT_OFFSET = { ticketKiosk: 6, counter: 4 } as const;

export function renderBankBackgroundSVG(nowServingCode = 'A01', counterNo: 1 | 2 = 1): string {
  const uid = svgUid();
  const A = BANK_ANCHORS;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BANK_WORLD_W} ${BANK_WORLD_H}" width="${BANK_WORLD_W}" height="${BANK_WORLD_H}" class="bank-bg-svg" aria-hidden="true">
    <defs>
      <linearGradient id="bkWall_${uid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#EFF6FF"/>
        <stop offset="68%" stop-color="#FDF8F0"/>
        <stop offset="100%" stop-color="#F5EBD8"/>
      </linearGradient>
      <linearGradient id="bkFloor_${uid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#F8F3E8"/>
        <stop offset="100%" stop-color="#EADBC3"/>
      </linearGradient>
    </defs>

    <!-- 墙面与挑高星光顶梁 -->
    <rect x="0" y="0" width="${BANK_WORLD_W}" height="196" fill="url(#bkWall_${uid})"/>
    <rect x="0" y="0" width="${BANK_WORLD_W}" height="28" fill="#1E3A8A"/>
    <rect x="0" y="26" width="${BANK_WORLD_W}" height="4" fill="#FBBF24"/>
    <!-- 拱形暖光灯带 -->
    ${[155, 465, 800, 1170, 1490]
      .map(
        (cx) => `<g>
          <ellipse cx="${cx}" cy="42" rx="76" ry="10" fill="#FEF3C7" opacity="0.72"/>
          <rect x="${cx - 28}" y="30" width="56" height="6" rx="3" fill="#FDE68A" stroke="#D97706" stroke-width="1"/>
        </g>`,
      )
      .join('')}

    <!-- 奶白大理石地砖（y = 186..360，与小屋 360 高度一致） -->
    <rect x="0" y="186" width="${BANK_WORLD_W}" height="${BANK_WORLD_H - 186}" fill="url(#bkFloor_${uid})"/>
    <line x1="0" y1="186" x2="${BANK_WORLD_W}" y2="186" stroke="#CBD5E1" stroke-width="2.5"/>
    ${Array.from({ length: 17 }, (_, i) => {
      const x = i * 100;
      return `<line x1="${x}" y1="186" x2="${x - 36}" y2="${BANK_WORLD_H}" stroke="#DECBA9" stroke-width="1.2" opacity="0.55"/>`;
    }).join('')}
    ${[228, 274, 322]
      .map((y) => `<line x1="0" y1="${y}" x2="${BANK_WORLD_W}" y2="${y}" stroke="#DECBA9" stroke-width="1.2" opacity="0.55"/>`)
      .join('')}

    <!-- 大理石立柱分割五大区域 -->
    ${[310, 620, 980, 1360]
      .map(
        (px) => `<g>
          <rect x="${px - 10}" y="30" width="20" height="160" rx="4" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1.5"/>
          <rect x="${px - 14}" y="30" width="28" height="11" rx="3" fill="#FDE68A" stroke="#D97706" stroke-width="1.2"/>
          <rect x="${px - 13}" y="180" width="26" height="10" rx="2.5" fill="#E2E8F0" stroke="#94A3B8" stroke-width="1.2"/>
        </g>`,
      )
      .join('')}

    <!-- 1. 入口区 (Entrance 0..310) -->
    <g id="bank-zone-entrance-art">
      <g transform="translate(${A.entranceDoor.x} ${A.entranceDoor.y})">${renderBankDoubleDoorSVG({ labelEn: 'STARLIGHT BANK' })}</g>
      <ellipse cx="${A.entranceDoor.x}" cy="212" rx="48" ry="11" fill="#3B82F6" stroke="#1D4ED8" stroke-width="1.8"/>
      <text x="${A.entranceDoor.x}" y="216" text-anchor="middle" font-size="9" font-weight="900" fill="#FFFFFF" data-artwork-text="true">WELCOME</text>
      <!-- 迎宾绿植 -->
      <ellipse cx="192" cy="186" rx="14" ry="5" fill="rgba(15,23,42,0.14)"/>
      <path d="M182 162 L202 162 L198 186 L186 186 Z" fill="#D97706" stroke="#92400E" stroke-width="1.6"/>
      <circle cx="192" cy="148" r="15" fill="#34D399" stroke="#059669" stroke-width="1.6"/>
      <circle cx="184" cy="140" r="8" fill="#6EE7B7"/>
    </g>

    <!-- 2. 取号区 (Ticket Machine 310..620) -->
    <g id="bank-zone-ticket-art">
      <!-- 利率与换币海报 -->
      <rect x="336" y="64" width="90" height="94" rx="10" fill="#FFFFFF" stroke="#93C5FD" stroke-width="2"/>
      <rect x="342" y="70" width="78" height="22" rx="6" fill="#DBEAFE"/>
      <text x="381" y="84" text-anchor="middle" font-size="9.5" font-weight="900" fill="#1E3A8A" data-artwork-text="true">1% / DAY ★</text>
      <text x="381" y="106" text-anchor="middle" font-size="8.5" font-weight="800" fill="#334155" data-artwork-text="true">Exchange · Save</text>
      <text x="381" y="120" text-anchor="middle" font-size="8" font-weight="700" fill="#64748B">5 Coin ↔ 5 Bill</text>
      <circle cx="381" cy="140" r="11" fill="#FEF08A" stroke="#D97706" stroke-width="1.5"/>
      <text x="381" y="144" text-anchor="middle" font-size="11" font-weight="900" fill="#92400E">★</text>

      <!-- 智能触屏取号机（M4 资产）：脚点 = 锚点（设施中心）下方 6 -->
      <g class="bank-kiosk-art" transform="translate(${A.ticketKiosk.x} ${A.ticketKiosk.y + BANK_ART_FOOT_OFFSET.ticketKiosk})">
        <ellipse cx="0" cy="4" rx="28" ry="8" fill="rgba(30,58,138,0.16)"/>
        ${renderTicketKioskSVG({ nextTicket: nowServingCode || 'A01', blinking: true })}
      </g>

      <!-- 引导隔离带 -->
      <rect x="542" y="168" width="6" height="48" rx="3" fill="#FBBF24" stroke="#B45309" stroke-width="1.2"/>
      <rect x="596" y="168" width="6" height="48" rx="3" fill="#FBBF24" stroke="#B45309" stroke-width="1.2"/>
      <path d="M545 180 Q572 190 599 180" fill="none" stroke="#EC4899" stroke-width="3.6" stroke-linecap="round"/>
    </g>

    <!-- 3. 等候区 (Waiting Area 620..980) -->
    <g id="bank-zone-waiting-art">
      <!-- 悬空 LED 叫号屏 -->
      <line x1="762" y1="30" x2="762" y2="76" stroke="#64748B" stroke-width="2.6"/>
      <line x1="848" y1="30" x2="848" y2="76" stroke="#64748B" stroke-width="2.6"/>
      <g transform="translate(${A.callScreen.x} ${A.callScreen.y})">${renderQueueLedDisplaySVG({ currentTicket: nowServingCode, counterNum: counterNo })}</g>
      <!-- 动态叫号同步文字（供实时更新与单元测试核对） -->
      <rect x="739" y="114" width="132" height="22" rx="6" fill="#0F172A" stroke="#FBBF24" stroke-width="1.4"/>
      <text data-bank-screen-code="true" x="${A.callScreen.x}" y="129" text-anchor="middle" font-size="11.5" font-weight="900" fill="#FDE047" font-family="'Consolas','Courier New',monospace">${nowServingCode} → #${counterNo}</text>

      <!-- 3 排柔蓝等候长椅（M4 资产，无重叠）：脚点就是各自长椅的锚点 -->
      <g transform="translate(${A.bench1.x} ${A.bench1.y})">${renderWaitingBenchSVG({ seats: 2 })}</g>
      <g transform="translate(${A.bench2.x} ${A.bench2.y})">${renderWaitingBenchSVG({ seats: 2 })}</g>
      <g transform="translate(${A.bench3.x} ${A.bench3.y})">${renderWaitingBenchSVG({ seats: 2 })}</g>
    </g>

    <!-- 4. 柜台区背景墙 (Counters 980..1360) -->
    <g id="bank-zone-counters-art">
      <rect x="1002" y="48" width="340" height="128" rx="12" fill="#EFF6FF" stroke="#BFDBFE" stroke-width="2.2"/>
      <text x="1172" y="72" text-anchor="middle" font-size="13" font-weight="900" fill="#1E3A8A" data-artwork-text="true">★ STARLIGHT BANK COUNTERS ★</text>
      <text x="${A.counter1.x}" y="92" text-anchor="middle" font-size="9.5" font-weight="800" fill="#2563EB">COUNTER 1 · Exchange 兑换</text>
      <text x="${A.counter2.x}" y="92" text-anchor="middle" font-size="9.5" font-weight="800" fill="#7C3AED">COUNTER 2 · Savings 储蓄</text>
    </g>

    <!-- 5. 出口区与金库装饰 (Exit 1360..1620) -->
    <g id="bank-zone-exit-art">
      <g transform="translate(1418 184)">${renderBankVaultDecorSVG()}</g>
      <g transform="translate(${A.exitDoor.x} ${A.exitDoor.y})">${renderBankDoubleDoorSVG({ labelEn: 'EXIT → TOWN' })}</g>
      <ellipse cx="${A.exitDoor.x}" cy="212" rx="46" ry="10.5" fill="#10B981" stroke="#047857" stroke-width="1.8"/>
      <text x="${A.exitDoor.x}" y="216" text-anchor="middle" font-size="8.5" font-weight="800" fill="#FFFFFF" data-artwork-text="true">SEE YOU SOON!</text>
    </g>
  </svg>`;
}

/** 银行柜台前景层（覆盖在柜员下半身前方，保留玻璃后柜员清晰可见）：脚点 = 柜台锚点下方 4，和背景里的柜台说明同一张表 */
export function renderBankCountersFrontSVG(activeCounterNo: 1 | 2 | null = null): string {
  const A = BANK_ANCHORS;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BANK_WORLD_W} ${BANK_WORLD_H}" width="${BANK_WORLD_W}" height="${BANK_WORLD_H}" class="bank-counter-front-svg" aria-hidden="true">
    <g transform="translate(${A.counter1.x} ${A.counter1.y + BANK_ART_FOOT_OFFSET.counter})">${renderTellerCounterSVG({ counterNum: 1, open: true, active: activeCounterNo === 1 })}</g>
    <g transform="translate(${A.counter2.x} ${A.counter2.y + BANK_ART_FOOT_OFFSET.counter})">${renderTellerCounterSVG({ counterNum: 2, open: true, active: activeCounterNo === 2 })}</g>
  </svg>`;
}
