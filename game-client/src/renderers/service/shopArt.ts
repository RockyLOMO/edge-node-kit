/**
 * 生活化店铺（星光超市 / 星光美容院 / 魔法面包房）的绘本风货架与功能台 SVG 渲染器。
 * 纯函数、零 DOM 依赖；所有图元以功能台底边中心 (0, 0) 为原点，宽 ~112、高 ~94。
 */

function labelPill(en: string, zh: string, accent: string): string {
  return `<rect x="-54" y="-22" width="108" height="22" rx="9" fill="#FFFFFF" fill-opacity="0.95" stroke="${accent}" stroke-width="1.8"/>
    <text x="0" y="-12" text-anchor="middle" font-size="9.5" font-weight="900" fill="#334155">${en}</text>
    <text x="0" y="-2.5" text-anchor="middle" font-size="8.2" font-weight="800" fill="${accent}">${zh}</text>`;
}

export function renderShopStationArt(
  shopId: string,
  stationId: string,
  en: string,
  zh: string,
  accent: string,
): string | undefined {
  const key = `${shopId}:${stationId}`;
  switch (key) {
    // ───────── 星光超市 ─────────
    case 'supermarket:produce':
      return `<g>
        <!-- 双层原木蔬果货架 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FEF3C7" stroke="#D97706" stroke-width="2.4"/>
        <rect x="-46" y="-80" width="92" height="24" rx="6" fill="#DCFCE7" stroke="#22C55E" stroke-width="1.4"/>
        <rect x="-46" y="-50" width="92" height="24" rx="6" fill="#FEE2E2" stroke="#FB7185" stroke-width="1.4"/>
        <!-- 上排苹果、香蕉 -->
        <circle cx="-32" cy="-67" r="7" fill="#EF4444"/><path d="M-32 -75 Q-29 -78 -27 -74" fill="none" stroke="#16A34A" stroke-width="2"/>
        <circle cx="-14" cy="-67" r="7" fill="#EF4444"/><path d="M-14 -75 Q-11 -78 -9 -74" fill="none" stroke="#16A34A" stroke-width="2"/>
        <path d="M4 -63 Q14 -76 26 -64 Q16 -60 4 -63 Z" fill="#FACC15" stroke="#CA8A04" stroke-width="1.2"/>
        <path d="M22 -61 Q31 -74 41 -62 Q32 -58 22 -61 Z" fill="#FACC15" stroke="#CA8A04" stroke-width="1.2"/>
        <!-- 下排胡萝卜、番茄、草莓 -->
        <path d="M-36 -33 L-22 -43 L-26 -29 Z" fill="#F97316"/><path d="M-22 -43 L-18 -46" stroke="#16A34A" stroke-width="2"/>
        <circle cx="-6" cy="-37" r="7" fill="#F43F5E"/><path d="M-9 -44 H-3" stroke="#16A34A" stroke-width="2"/>
        <circle cx="14" cy="-37" r="7" fill="#F43F5E"/><path d="M11 -44 H17" stroke="#16A34A" stroke-width="2"/>
        <path d="M28 -42 Q35 -44 38 -36 Q34 -29 29 -32 Q25 -36 28 -42 Z" fill="#FB7185"/>
        <circle cx="32" cy="-37" r="1" fill="#FEF08A"/><circle cx="35" cy="-34" r="1" fill="#FEF08A"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'supermarket:meat':
      return `<g>
        <!-- 冷藏肉蛋陈列柜 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FFF7ED" stroke="#F97316" stroke-width="2.4"/>
        <rect x="-46" y="-80" width="92" height="54" rx="8" fill="#FFFFFF" stroke="#FDBA74" stroke-width="1.6"/>
        <!-- 鸡蛋盒 -->
        <rect x="-40" y="-54" width="34" height="18" rx="5" fill="#FDE68A" stroke="#D97706" stroke-width="1.2"/>
        <ellipse cx="-32" cy="-54" rx="4.5" ry="6" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.2"/>
        <ellipse cx="-23" cy="-54" rx="4.5" ry="6" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.2"/>
        <ellipse cx="-14" cy="-54" rx="4.5" ry="6" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.2"/>
        <!-- 香肠与鸡腿 -->
        <rect x="4" y="-68" width="32" height="10" rx="5" fill="#EA580C" stroke="#9A3412" stroke-width="1.2"/>
        <path d="M6 -44 C10 -54, 28 -52, 30 -42 C30 -35, 16 -34, 12 -39 L4 -36" fill="#D97706" stroke="#92400E" stroke-width="1.4"/>
        <circle cx="3" cy="-36" r="3" fill="#FEF3C7"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'supermarket:seafood':
      return `<g>
        <!-- 碎冰海鲜水产台 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#E0F2FE" stroke="#0EA5E9" stroke-width="2.4"/>
        <path d="M-46 -46 Q-30 -56 -14 -46 Q2 -56 18 -46 Q34 -56 46 -46 V-26 H-46 Z" fill="#BAE6FD" stroke="#38BDF8" stroke-width="1.5"/>
        <!-- 蓝鱼 -->
        <ellipse cx="-18" cy="-58" rx="14" ry="7.5" fill="#38BDF8" stroke="#0284C7" stroke-width="1.4"/>
        <polygon points="-32,-58 -40,-65 -40,-51" fill="#0EA5E9"/>
        <circle cx="-11" cy="-60" r="1.8" fill="#0F172A"/>
        <!-- 橙色大虾 -->
        <path d="M10 -56 Q22 -70 34 -56 Q28 -46 16 -48" fill="none" stroke="#FB923C" stroke-width="7" stroke-linecap="round"/>
        <circle cx="32" cy="-58" r="1.6" fill="#0F172A"/>
        <!-- 小鱼干托盘 -->
        <ellipse cx="14" cy="-36" rx="16" ry="5" fill="#FFFFFF" stroke="#7DD3FC" stroke-width="1.2"/>
        <ellipse cx="14" cy="-36" rx="9" ry="3" fill="#60A5FA"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'supermarket:dairy':
      return `<g>
        <!-- 玻璃乳品饮料冷柜 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#F5F3FF" stroke="#8B5CF6" stroke-width="2.4"/>
        <rect x="-46" y="-80" width="92" height="54" rx="8" fill="#EEF2FF" stroke="#C4B5FD" stroke-width="1.5"/>
        <!-- 牛奶盒 -->
        <rect x="-36" y="-68" width="18" height="28" rx="3" fill="#FFFFFF" stroke="#38BDF8" stroke-width="1.6"/>
        <polygon points="-36,-68 -27,-76 -18,-68" fill="#BAE6FD" stroke="#38BDF8" stroke-width="1.4"/>
        <rect x="-33" y="-58" width="12" height="8" rx="2" fill="#38BDF8"/>
        <!-- 奶酪三角 -->
        <polygon points="-6,-40 16,-40 10,-62" fill="#FBBF24" stroke="#D97706" stroke-width="1.4"/>
        <circle cx="4" cy="-46" r="2.2" fill="#FDE68A"/><circle cx="9" cy="-52" r="1.8" fill="#FDE68A"/>
        <!-- 橙汁瓶 -->
        <rect x="24" y="-66" width="15" height="26" rx="4" fill="#FB923C" stroke="#EA580C" stroke-width="1.4"/>
        <rect x="27" y="-72" width="9" height="6" rx="2" fill="#FFFFFF"/>
        <circle cx="31.5" cy="-53" r="4" fill="#FEF08A"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'supermarket:decor':
      return `<g>
        <!-- 家居墙地主题与家具展示展台 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FFF1F5" stroke="#EC4899" stroke-width="2.4"/>
        <rect x="-46" y="-80" width="92" height="24" rx="6" fill="#FFFFFF" stroke="#FBCFE8" stroke-width="1.4"/>
        <!-- 上排 4 块墙纸主题色卡 -->
        <rect x="-40" y="-76" width="16" height="16" rx="4" fill="#DFFAF3" stroke="#14B8A6" stroke-width="1.3"/>
        <rect x="-40" y="-67" width="16" height="7" rx="2" fill="#99F6E4"/>
        <rect x="-18" y="-76" width="16" height="16" rx="4" fill="#F3E8FF" stroke="#A855F7" stroke-width="1.3"/>
        <rect x="-18" y="-67" width="16" height="7" rx="2" fill="#DDD6FE"/>
        <rect x="4" y="-76" width="16" height="16" rx="4" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.3"/>
        <rect x="4" y="-67" width="16" height="7" rx="2" fill="#FDE68A"/>
        <rect x="26" y="-76" width="16" height="16" rx="4" fill="#FFE4F0" stroke="#EC4899" stroke-width="1.3"/>
        <rect x="26" y="-67" width="16" height="7" rx="2" fill="#F9A8D4"/>
        <!-- 下排迷你沙发、小台灯与花盆 -->
        <rect x="-46" y="-50" width="92" height="24" rx="6" fill="#FDF4FF" stroke="#E9D5FF" stroke-width="1.4"/>
        <rect x="-38" y="-42" width="28" height="12" rx="5" fill="#F472B6" stroke="#BE185D" stroke-width="1.2"/>
        <rect x="-34" y="-47" width="20" height="8" rx="4" fill="#FBCFE8" stroke="#BE185D" stroke-width="1.1"/>
        <polygon points="0,-46 14,-46 10,-38 4,-38" fill="#FDE047" stroke="#D97706" stroke-width="1.2"/>
        <line x1="7" y1="-38" x2="7" y2="-30" stroke="#D97706" stroke-width="2"/>
        <rect x="24" y="-38" width="14" height="9" rx="3" fill="#FB923C" stroke="#C2410C" stroke-width="1.2"/>
        <circle cx="31" cy="-42" r="5" fill="#34D399"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    // ───────── 闪亮理发店 ─────────
    case 'hair_salon:wash':
      return `<g>
        <!-- 泡泡洗头躺椅与莲蓬头 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#F0F9FF" stroke="#38BDF8" stroke-width="2.4"/>
        <path d="M-30 -40 C-30 -24, 24 -24, 24 -40 Z" fill="#FFFFFF" stroke="#0EA5E9" stroke-width="2"/>
        <path d="M18 -40 V-68 Q18 -78 4 -74" fill="none" stroke="#94A3B8" stroke-width="3.5" stroke-linecap="round"/>
        <ellipse cx="0" cy="-73" rx="7" ry="4" fill="#38BDF8" stroke="#0284C7" stroke-width="1.4"/>
        <!-- 漂浮洗头泡泡 -->
        <circle cx="-18" cy="-50" r="7" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.4"/>
        <circle cx="-6" cy="-55" r="9" fill="#FFFFFF" stroke="#7DD3FC" stroke-width="1.4"/>
        <circle cx="8" cy="-49" r="6.5" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.4"/>
        <circle cx="-26" cy="-64" r="4" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="1.2"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'hair_salon:style':
      return `<g>
        <!-- 星光发光造型镜 + 旋转美发椅 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FAF5FF" stroke="#A855F7" stroke-width="2.4"/>
        <rect x="-32" y="-80" width="64" height="42" rx="10" fill="#E0F2FE" stroke="#C084FC" stroke-width="2.4"/>
        <path d="M-20 -70 L-6 -52 M-8 -72 L4 -58" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" opacity="0.8"/>
        <!-- 镜框小灯泡 -->
        <circle cx="-26" cy="-74" r="2.5" fill="#FDE047"/><circle cx="0" cy="-76" r="2.5" fill="#FDE047"/><circle cx="26" cy="-74" r="2.5" fill="#FDE047"/>
        <!-- 旋转座椅 -->
        <rect x="-18" y="-36" width="36" height="12" rx="6" fill="#F472B6" stroke="#BE185D" stroke-width="1.4"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'hair_salon:dye_clip':
      return `<g>
        <!-- 彩染瓶与蝴蝶结发饰展架 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FFF1F5" stroke="#EC4899" stroke-width="2.4"/>
        <line x1="-42" y1="-54" x2="42" y2="-54" stroke="#F9A8D4" stroke-width="2.4" stroke-linecap="round"/>
        <!-- 3 瓶彩染膏 -->
        <rect x="-34" y="-76" width="12" height="20" rx="4" fill="#F472B6" stroke="#BE185D" stroke-width="1.2"/>
        <rect x="-14" y="-76" width="12" height="20" rx="4" fill="#A855F7" stroke="#7E22CE" stroke-width="1.2"/>
        <rect x="6" y="-76" width="12" height="20" rx="4" fill="#38BDF8" stroke="#0284C7" stroke-width="1.2"/>
        <!-- 蝴蝶结与星星发卡 -->
        <path d="M26 -68 C21 -74, 21 -58, 28 -64 C35 -58, 35 -74, 30 -68 Z" fill="#FB7185"/>
        <path d="M-22 -44 L-19 -38 L-13 -37 L-17 -33 L-16 -27 L-22 -30 L-28 -27 L-27 -33 L-31 -37 L-25 -38 Z" fill="#FBBF24"/>
        <path d="M10 -44 C4 -48, 4 -32, 12 -38 C20 -32, 20 -48, 14 -44 Z" fill="#F472B6" stroke="#DB2777" stroke-width="1.2"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    // ───────── 魔法面包房 ─────────
    case 'bakery:display':
      return `<g>
        <!-- 弧形玻璃甜品柜（甜甜圈+纸杯蛋糕） -->
        <rect x="-52" y="-86" width="104" height="68" rx="14" fill="#FFF7ED" stroke="#F472B6" stroke-width="2.4"/>
        <rect x="-46" y="-80" width="92" height="52" rx="10" fill="#FFFFFF" stroke="#FBCFE8" stroke-width="1.6"/>
        <line x1="-44" y1="-54" x2="44" y2="-54" stroke="#FDE68A" stroke-width="2"/>
        <!-- 上层草莓&巧克力甜甜圈 -->
        <circle cx="-24" cy="-67" r="9" fill="#F472B6" stroke="#DB2777" stroke-width="1.4"/><circle cx="-24" cy="-67" r="3.4" fill="#FFFFFF"/>
        <circle cx="0" cy="-67" r="9" fill="#92400E" stroke="#78350F" stroke-width="1.4"/><circle cx="0" cy="-67" r="3.4" fill="#FFFFFF"/>
        <circle cx="24" cy="-67" r="9" fill="#FDE047" stroke="#D97706" stroke-width="1.4"/><circle cx="24" cy="-67" r="3.4" fill="#FFFFFF"/>
        <!-- 下层纸杯蛋糕与彩虹蛋糕 -->
        <rect x="-32" y="-42" width="16" height="10" rx="2" fill="#F9A8D4"/>
        <path d="M-34 -42 Q-24 -53 -14 -42 Z" fill="#A855F7"/>
        <circle cx="-24" cy="-49" r="2.2" fill="#F43F5E"/>
        <rect x="6" y="-47" width="26" height="15" rx="4" fill="#FEF3C7" stroke="#F59E0B" stroke-width="1.4"/>
        <rect x="6" y="-42" width="26" height="4" fill="#F472B6"/>
        <circle cx="19" cy="-49" r="2.6" fill="#EF4444"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'bakery:bake':
      return `<g>
        <!-- 暖烘烘魔法烘焙烤箱 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FFFBEB" stroke="#F59E0B" stroke-width="2.4"/>
        <rect x="-36" y="-76" width="72" height="38" rx="8" fill="#FEF3C7" stroke="#D97706" stroke-width="2"/>
        <!-- 炉内发光烤盘 -->
        <rect x="-26" y="-50" width="52" height="5" rx="2" fill="#92400E"/>
        <circle cx="-12" cy="-56" r="6" fill="#FDBA74" stroke="#D97706" stroke-width="1.2"/>
        <circle cx="12" cy="-56" r="6" fill="#FDBA74" stroke="#D97706" stroke-width="1.2"/>
        <!-- 旋钮 -->
        <circle cx="-24" cy="-32" r="3.2" fill="#F472B6"/><circle cx="0" cy="-32" r="3.2" fill="#34D399"/><circle cx="24" cy="-32" r="3.2" fill="#38BDF8"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    case 'bakery:table':
      return `<g>
        <!-- 堂食圆桌 + 茶杯小蛋糕 -->
        <rect x="-52" y="-86" width="104" height="68" rx="12" fill="#FDF2F8" stroke="#EC4899" stroke-width="2.4"/>
        <rect x="-4" y="-46" width="8" height="22" rx="3" fill="#D97706"/>
        <ellipse cx="0" cy="-48" rx="36" ry="12" fill="#FFFFFF" stroke="#F472B6" stroke-width="2"/>
        <!-- 小蛋糕与奶茶杯 -->
        <polygon points="-18,-50 -4,-50 -10,-62" fill="#FDE68A" stroke="#F59E0B" stroke-width="1.2"/>
        <circle cx="-11" cy="-63" r="2.2" fill="#EF4444"/>
        <rect x="8" y="-64" width="12" height="14" rx="3" fill="#FDBA74" stroke="#D97706" stroke-width="1.2"/>
        <line x1="14" y1="-64" x2="17" y2="-72" stroke="#EC4899" stroke-width="2" stroke-linecap="round"/>
        ${labelPill(en, zh, accent)}
      </g>`;

    default:
      return undefined;
  }
}
