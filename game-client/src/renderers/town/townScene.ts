/**
 * 大尺度二维梦幻小镇（2800×1840）绘本风底图与地标建筑立面 SVG 渲染器（Doc 38 M5 §9 & §16.5）。
 *
 * - 建筑外部体量与室内有效面积成比例：
 *   · 星光超市（460×210）为全镇最大商业建筑，拥有全宽玻璃幕墙、购物车雨棚与独立 ENTRANCE / EXIT 双门；
 *   · 星光银行（340×188）为蓝金古典大理石柱地标；
 *   · 我的秘密小屋（240×168）保持温馨住宅体量；
 *   · 全部建筑门高统一匹配约 106 世界单位的人物身高；
 * - 原「魔法贴纸图鉴」空位改建为阳光花圃+长椅+路灯口袋公园。
 */
import { TOWN_BUILDINGS, TOWN_WORLD_H, TOWN_WORLD_W, type TownBuildingDef } from '../../core/scene/town/townSceneDef';
import { buildingThumbSVG } from './buildings';
import { svgUid } from '../uid';

export function renderSupermarketFacadeSVG(width = 460, height = 210): string {
  const uid = svgUid();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 210" width="${width}" height="${height}" class="town-market-facade" data-asset-id="town.facade.supermarket" aria-hidden="true">
    <defs>
      <linearGradient id="smRoof_${uid}" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#10B981"/>
        <stop offset="50%" stop-color="#34D399"/>
        <stop offset="100%" stop-color="#059669"/>
      </linearGradient>
    </defs>
    <ellipse cx="230" cy="202" rx="220" ry="10" fill="rgba(5,150,105,0.16)"/>
    <!-- 宽体现代超市主楼 -->
    <rect x="10" y="54" width="440" height="146" rx="14" fill="#FFFDF7" stroke="#059669" stroke-width="3.5"/>
    <!-- 顶部门头与彩条雨棚 -->
    <rect x="6" y="18" width="448" height="44" rx="12" fill="url(#smRoof_${uid})" stroke="#047857" stroke-width="3"/>
    <rect x="116" y="10" width="228" height="34" rx="10" fill="#FFFFFF" stroke="#10B981" stroke-width="3"/>
    <text x="230" y="33" text-anchor="middle" font-size="16" font-weight="900" fill="#047857" data-artwork-text="true">★ STAR SUPERMARKET</text>
    <!-- 彩条遮阳棚 -->
    ${Array.from({ length: 14 }, (_, i) => `<rect x="${14 + i * 31}" y="60" width="26" height="16" rx="4" fill="${i % 2 === 0 ? '#F472B6' : '#FEF08A'}" stroke="#FFFFFF" stroke-width="1.4"/>`).join('')}
    <!-- 中央大落地透明橱窗（隐约可见果蔬与货架） -->
    <rect x="176" y="88" width="112" height="92" rx="8" fill="#E0F2FE" stroke="#0EA5E9" stroke-width="2.6"/>
    <rect x="184" y="138" width="96" height="34" rx="4" fill="#FEF3C7" stroke="#F59E0B" stroke-width="1.6"/>
    <text x="206" y="160" font-size="16">🍎</text><text x="232" y="160" font-size="16">🥛</text><text x="256" y="160" font-size="16">🍞</text>
    <line x1="190" y1="96" x2="210" y2="148" stroke="#FFFFFF" stroke-width="4" opacity="0.55"/>
    <!-- 左侧独立入口大门（与人物门高统一） -->
    <rect x="74" y="96" width="84" height="102" rx="8" fill="#D1FAE5" stroke="#059669" stroke-width="3"/>
    <line x1="116" y1="96" x2="116" y2="198" stroke="#059669" stroke-width="2.4"/>
    <rect x="82" y="80" width="68" height="16" rx="6" fill="#059669"/>
    <text x="116" y="91.5" text-anchor="middle" font-size="9.5" font-weight="900" fill="#FFFFFF" data-artwork-text="true">ENTRANCE</text>
    <!-- 右侧独立出口大门（结账返回落点） -->
    <rect x="306" y="96" width="84" height="102" rx="8" fill="#FCE7F3" stroke="#DB2777" stroke-width="3"/>
    <line x1="348" y1="96" x2="348" y2="198" stroke="#DB2777" stroke-width="2.4"/>
    <rect x="314" y="80" width="68" height="16" rx="6" fill="#DB2777"/>
    <text x="348" y="91.5" text-anchor="middle" font-size="9.5" font-weight="900" fill="#FFFFFF" data-artwork-text="true">EXIT</text>
    <!-- 入口旁手推车停放雨棚装饰 -->
    <rect x="20" y="136" width="44" height="58" rx="6" fill="#FEF9C3" stroke="#D97706" stroke-width="2"/>
    <text x="42" y="172" text-anchor="middle" font-size="22">🛒</text>
  </svg>`;
}

export function renderBankBuildingFacadeSVG(width = 340, height = 188): string {
  const uid = svgUid();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 188" width="${width}" height="${height}" class="town-bank-facade" data-asset-id="town.facade.bank" aria-hidden="true">
    <defs>
      <linearGradient id="tbRoof_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#3B82F6"/>
        <stop offset="100%" stop-color="#1E3A8A"/>
      </linearGradient>
    </defs>
    <ellipse cx="170" cy="180" rx="156" ry="10" fill="rgba(30,58,138,0.18)"/>
    <rect x="18" y="162" width="304" height="16" rx="6" fill="#E2E8F0" stroke="#64748B" stroke-width="2.4"/>
    <rect x="28" y="64" width="284" height="100" rx="8" fill="#EFF6FF" stroke="#1D4ED8" stroke-width="3"/>
    <polygon points="12,68 170,12 328,68" fill="url(#tbRoof_${uid})" stroke="#FBBF24" stroke-width="3.5" stroke-linejoin="round"/>
    <circle cx="170" cy="44" r="16" fill="#FEF08A" stroke="#D97706" stroke-width="2.4"/>
    <text x="170" y="51" text-anchor="middle" font-size="18" font-weight="900" fill="#92400E">★</text>
    ${[56, 102, 238, 284]
      .map((x) => `<rect x="${x - 8}" y="76" width="16" height="84" rx="5" fill="#FFFFFF" stroke="#93C5FD" stroke-width="2.2"/>`)
      .join('')}
    <!-- 人物同尺度玻璃双门 -->
    <rect x="132" y="88" width="76" height="76" rx="6" fill="#BFDBFE" stroke="#1E3A8A" stroke-width="2.6"/>
    <line x1="170" y1="88" x2="170" y2="164" stroke="#1E3A8A" stroke-width="2.4"/>
    <rect x="92" y="64" width="156" height="22" rx="7" fill="#1E3A8A" stroke="#FBBF24" stroke-width="2"/>
    <text x="170" y="79" text-anchor="middle" font-size="12" font-weight="900" fill="#FEF08A" data-artwork-text="true">STARLIGHT BANK</text>
  </svg>`;
}

export function renderTownBuildingArt(b: TownBuildingDef): string {
  if (b.id === 'supermarket') return renderSupermarketFacadeSVG(b.width, b.height);
  if (b.id === 'bank') return renderBankBuildingFacadeSVG(b.width, b.height);
  return buildingThumbSVG(b.id, Math.round(b.width * 0.94));
}

export function renderTownWorldBackgroundSVG(): string {
  const uid = svgUid();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TOWN_WORLD_W} ${TOWN_WORLD_H}" width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H}" class="town-2d-bg-svg" aria-hidden="true">
    <defs>
      <linearGradient id="twGrass_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#D9F99D"/>
        <stop offset="50%" stop-color="#BBF7D0"/>
        <stop offset="100%" stop-color="#A7F3D0"/>
      </linearGradient>
      <linearGradient id="twPond_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#7DD3FC"/>
        <stop offset="100%" stop-color="#38BDF8"/>
      </linearGradient>
    </defs>

    <!-- 阳光草坪大世界底色 -->
    <rect x="0" y="0" width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H}" fill="url(#twGrass_${uid})"/>

    <!-- 4 个大尺度街区柔彩地坪 -->
    <rect x="70" y="130" width="1240" height="750" rx="44" fill="#FEF9F3" opacity="0.48"/>
    <rect x="1490" y="130" width="1240" height="750" rx="44" fill="#FFF7ED" opacity="0.54"/>
    <rect x="70" y="960" width="1240" height="820" rx="44" fill="#ECFDF5" opacity="0.56"/>
    <rect x="1490" y="960" width="1240" height="820" rx="44" fill="#EFF6FF" opacity="0.6"/>

    <!-- 宽敞暖米色主干道与人行道网（路宽 100~120，匹配 106 身高人物自然通行） -->
    <g fill="#FDE6C4" stroke="#E7C28D" stroke-width="5">
      <!-- 横向大道 1（北区门前 y=416..522） -->
      <rect x="110" y="416" width="2580" height="106" rx="34"/>
      <!-- 横向大道 2（中轴主街 y=776..886） -->
      <rect x="110" y="776" width="2580" height="110" rx="36"/>
      <!-- 横向大道 3（南区银行/花园大道 y=1256..1366） -->
      <rect x="110" y="1256" width="2580" height="110" rx="36"/>
      <!-- 横向大道 4（最南游步道 y=1652..1754） -->
      <rect x="130" y="1652" width="2540" height="102" rx="32"/>
      <!-- 纵向中央广场大道（x=1336..1464） -->
      <rect x="1336" y="240" width="128" height="1510" rx="40"/>
      <!-- 左右侧南北主路 -->
      <rect x="92" y="416" width="96" height="1338" rx="32"/>
      <rect x="2612" y="416" width="96" height="1338" rx="32"/>
      <!-- 中央圆形大喷泉广场 -->
      <circle cx="1400" cy="920" r="196"/>
    </g>

    <!-- 道路中心星光虚线与斑马线 -->
    <g stroke="#FFFDF9" stroke-width="4" stroke-dasharray="18 18" opacity="0.78">
      <line x1="190" y1="469" x2="2610" y2="469"/>
      <line x1="190" y1="831" x2="2610" y2="831"/>
      <line x1="190" y1="1311" x2="2610" y2="1311"/>
      <line x1="1400" y1="280" x2="1400" y2="1710"/>
    </g>

    <!-- 西北原图鉴空位改建：阳光花坛+木长椅+路灯口袋公园（§16.1） -->
    <g>
      <rect x="546" y="610" width="256" height="132" rx="32" fill="#DCFCE7" stroke="#34D399" stroke-width="3"/>
      <ellipse cx="674" cy="656" rx="72" ry="26" fill="#FCE7F3" stroke="#F472B6" stroke-width="2.4"/>
      <circle cx="634" cy="654" r="8" fill="#FB7185"/><circle cx="674" cy="648" r="9" fill="#FDE047"/><circle cx="714" cy="654" r="8" fill="#C084FC"/>
      <rect x="614" y="698" width="120" height="22" rx="7" fill="#D97706" stroke="#92400E" stroke-width="2"/>
    </g>

    <!-- 中央星光喷泉 -->
    <g>
      <ellipse cx="1400" cy="918" rx="80" ry="54" fill="#BAE6FD" stroke="#38BDF8" stroke-width="6"/>
      <ellipse cx="1400" cy="914" rx="56" ry="36" fill="#E0F2FE" stroke="#7DD3FC" stroke-width="2.5"/>
      <circle cx="1400" cy="906" r="19" fill="#FEF08A" stroke="#D97706" stroke-width="2.5"/>
      <text x="1400" y="913" text-anchor="middle" font-size="22" font-weight="900" fill="#B45309">★</text>
    </g>

    <!-- 西南公园荷花池（池塘小鸭栖息） -->
    <g>
      <ellipse cx="1080" cy="1550" rx="116" ry="68" fill="url(#twPond_${uid})" stroke="#0EA5E9" stroke-width="5"/>
      <ellipse cx="1028" cy="1532" rx="24" ry="15" fill="#4ADE80" stroke="#16A34A" stroke-width="2.2"/>
      <ellipse cx="1136" cy="1568" rx="22" ry="14" fill="#4ADE80" stroke="#16A34A" stroke-width="2.2"/>
      <circle cx="1028" cy="1530" r="6" fill="#F472B6"/>
      <circle cx="1136" cy="1566" r="5.5" fill="#FB7185"/>
    </g>

    <!-- 顶部花树林带与路灯 -->
    ${Array.from({ length: 24 }, (_, i) => {
      const tx = 80 + i * 114;
      return `<g>
        <rect x="${tx - 6}" y="58" width="12" height="34" rx="4" fill="#A16207"/>
        <circle cx="${tx}" cy="46" r="32" fill="${i % 2 === 0 ? '#4ADE80' : '#34D399'}" stroke="#15803D" stroke-width="2.4"/>
        <circle cx="${tx - 10}" cy="38" r="9" fill="${i % 3 === 0 ? '#F9A8D4' : '#FDE047'}" opacity="0.84"/>
      </g>`;
    }).join('')}

    <!-- 建筑门前指示地毯（含超市双门入口/出口） -->
    ${TOWN_BUILDINGS.map((b) => {
      const mainMat = `<ellipse cx="${b.doorX}" cy="${b.doorY - 12}" rx="34" ry="12" fill="${b.comingSoon ? '#CBD5E1' : '#F9A8D4'}" opacity="0.72"/>`;
      const exitMat =
        b.exitDoorX && b.exitDoorY
          ? `<ellipse cx="${b.exitDoorX}" cy="${b.exitDoorY - 12}" rx="34" ry="12" fill="#FDA4AF" opacity="0.72"/>`
          : '';
      return `${mainMat}${exitMat}`;
    }).join('')}
  </svg>`;
}
