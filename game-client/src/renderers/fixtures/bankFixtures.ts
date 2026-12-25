/**
 * 星光银行可复用程序化 SVG 设施资产库（Doc 38 M4 / M7）。
 *
 * 与小屋同世界尺度（ROOM_H = 360 比例）和柔和绘本画风：
 * - 银行大门、智能取号机、上方 LED 叫号屏、柔和多座等候长椅、
 *   透明防弹玻璃+递物槽+印章纸币的银行柜台、星光金库装饰。
 */

import { DOUBLE_DOOR_THEMES, renderDoubleDoorSVG } from '../objects/door';

export function renderBankDoubleDoorSVG(opts: { open?: boolean; openRatio?: number; labelEn?: string } = {}): string {
  return renderDoubleDoorSVG({
    assetId: 'bank.fixture.door',
    labelEn: opts.labelEn ?? 'STARLIGHT BANK',
    width: 92,
    height: 110,
    headerWidth: 100,
    headerHeight: 19,
    headerFontSize: 8.8,
    open: opts.open,
    openRatio: opts.openRatio,
    theme: DOUBLE_DOOR_THEMES.bank(),
  });
}

export function renderTicketKioskSVG(opts: { nextTicket?: string; blinking?: boolean } = {}): string {
  return `<g data-asset-id="bank.fixture.ticket_kiosk">
    <rect x="-24" y="-92" width="48" height="92" rx="10" fill="#EFF6FF" stroke="#2563EB" stroke-width="2.6"/>
    <rect x="-18" y="-82" width="36" height="28" rx="6" fill="#1E3A8A"/>
    <text x="0" y="-69" text-anchor="middle" font-size="8.5" font-weight="900" fill="#93C5FD" data-artwork-text="true">TICKET</text>
    <text x="0" y="-58" text-anchor="middle" font-size="10" font-weight="900" fill="#FDE047">${opts.nextTicket ?? 'A01'}</text>
    <rect x="-14" y="-44" width="28" height="14" rx="6" fill="${opts.blinking ? '#F59E0B' : '#3B82F6'}" stroke="#FFFFFF" stroke-width="1.6"/>
    <rect x="-10" y="-22" width="20" height="6" rx="2" fill="#334155"/>
    <rect x="-6" y="-19" width="12" height="10" rx="1.5" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1.2"/>
  </g>`;
}

export function renderQueueLedDisplaySVG(opts: { currentTicket?: string; counterNum?: number } = {}): string {
  return `<g data-asset-id="bank.fixture.led_display">
    <rect x="-64" y="-36" width="128" height="36" rx="8" fill="#0F172A" stroke="#3B82F6" stroke-width="2.6"/>
    <text x="-30" y="-14" text-anchor="middle" font-size="14" font-weight="900" fill="#FDE047">${opts.currentTicket ?? 'A01'}</text>
    <line x1="2" y1="-30" x2="2" y2="-6" stroke="#334155" stroke-width="1.5"/>
    <text x="33" y="-21" text-anchor="middle" font-size="8" font-weight="800" fill="#93C5FD" data-artwork-text="true">COUNTER</text>
    <text x="33" y="-9" text-anchor="middle" font-size="12" font-weight="900" fill="#34D399">#${opts.counterNum ?? 1}</text>
  </g>`;
}

export function renderWaitingBenchSVG(opts: { seats?: number } = {}): string {
  const seats = Math.max(2, Math.min(4, opts.seats ?? 3));
  const w = seats * 34 + 12;
  const x0 = -w / 2;
  const cushions = Array.from({ length: seats }, (_, i) => {
    const sx = x0 + 8 + i * 34;
    return `<rect x="${sx}" y="-28" width="28" height="16" rx="5" fill="#93C5FD" stroke="#2563EB" stroke-width="1.6"/>`;
  }).join('');
  return `<g data-asset-id="bank.fixture.waiting_bench">
    <rect x="${x0}" y="-38" width="${w}" height="12" rx="5" fill="#DBEAFE" stroke="#2563EB" stroke-width="2"/>
    <rect x="${x0}" y="-14" width="${w}" height="7" rx="3" fill="#64748B"/>
    <rect x="${x0 + 10}" y="-7" width="6" height="9" rx="2" fill="#475569"/>
    <rect x="${x0 + w - 16}" y="-7" width="6" height="9" rx="2" fill="#475569"/>
    ${cushions}
  </g>`;
}

export function renderTellerCounterSVG(opts: {
  counterNum: number;
  open?: boolean;
  active?: boolean;
}): string {
  const badgeColor = opts.active ? '#10B981' : opts.open !== false ? '#2563EB' : '#94A3B8';
  return `<g data-asset-id="bank.fixture.teller_counter" data-counter="${opts.counterNum}">
    <!-- 玻璃隔断上框 -->
    <rect x="-58" y="-102" width="116" height="50" rx="6" fill="rgba(224,242,254,0.34)" stroke="#60A5FA" stroke-width="2"/>
    <line x1="-42" y1="-96" x2="-28" y2="-58" stroke="#FFFFFF" stroke-width="3" opacity="0.55"/>
    <!-- 窗口编号牌 -->
    <rect x="-32" y="-114" width="64" height="16" rx="7" fill="${badgeColor}"/>
    <text x="0" y="-103" text-anchor="middle" font-size="9" font-weight="900" fill="#FFFFFF" data-artwork-text="true">WINDOW ${opts.counterNum}</text>
    <!-- 木质大理石主柜台 -->
    <rect x="-62" y="-52" width="124" height="52" rx="8" fill="#FFFBEB" stroke="#D97706" stroke-width="2.6"/>
    <rect x="-64" y="-56" width="128" height="10" rx="4" fill="#FDE68A" stroke="#B45309" stroke-width="2"/>
    <!-- 递物凹槽与印章小摆件 -->
    <ellipse cx="0" cy="-51" rx="18" ry="4" fill="#94A3B8"/>
    <rect x="28" y="-64" width="14" height="8" rx="3" fill="#EC4899" stroke="#BE185D" stroke-width="1.3"/>
    <rect x="-44" y="-64" width="22" height="10" rx="3" fill="#1E293B"/>
  </g>`;
}

export function renderBankVaultDecorSVG(): string {
  return `<g data-asset-id="bank.fixture.vault_decor">
    <rect x="-38" y="-86" width="76" height="86" rx="10" fill="#CBD5E1" stroke="#475569" stroke-width="3"/>
    <circle cx="0" cy="-43" r="24" fill="#94A3B8" stroke="#334155" stroke-width="2.6"/>
    <circle cx="0" cy="-43" r="10" fill="#FDE047" stroke="#B45309" stroke-width="2"/>
    <path d="M0 -60 V-26 M-17 -43 H17" stroke="#334155" stroke-width="3" stroke-linecap="round"/>
  </g>`;
}
