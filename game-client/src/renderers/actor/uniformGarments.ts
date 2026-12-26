/**
 * 统一职业制服衣饰定义（渲染期专用，不写入 items.json）。
 *
 * - 所有整套制服（超市店员 / 店长、餐饮店员、保安、银行职员、烘焙师、公交售票员 / 司机）
 *   全部复用 clothing.ts / clothingArt.ts 的同一套 GarmentDesignEntry + GarmentSpec + 骨骼绑定渲染管线：
 *   - 真实的前 / 后 / 左 / 右不透明衣身（杜绝背面透空）；
 *   - 绑定到手臂关节的 .rig-sleeve-stroke 动态袖片（抬手 / 指路 / 挥手 / 扫码 / 擦拭时袖子随手臂自然转动）；
 *   - 绑定到腿部关节的 .rig-tube 裤筒 / .rig-skirt 裙摆；
 *   - 绝不污染角色存档穿搭，也不改 items.json / 语音目录 / 基础几何分组数。
 * - 仅叠穿围裙或软尺的制服（hair_salon / boutique / mayor）保留穿戴者自己的现代衣物，不再退回旧管线。
 */
import type { BodyType, NpcUniform } from '../../core/types';
import { garmentDesignOf, type GarmentDesignEntry, type GarmentView } from './clothingArt';
import type { GarmentSpec } from './clothing';

export interface UniformRenderPlan {
  readonly uniform: NpcUniform;
  /** true = 走完整统一衣饰管线（top + bottom + 可选 outerwear / dress） */
  readonly fullOutfit: boolean;
  /** 仅当 fullOutfit 为 true 时提供的覆盖规格（不改存档） */
  readonly specs?: {
    readonly top?: GarmentSpec | null;
    readonly bottom?: GarmentSpec | null;
    readonly dress?: GarmentSpec | null;
    readonly outerwear?: GarmentSpec | null;
  };
  /** 正 / 背 / 侧面附加的围裙、胸牌、领结、腰带等制服特征（叠在统一衣身之上、手臂与五官之下） */
  readonly overlay?: (view: GarmentView, seated: boolean) => string;
  /** 是否在统一制服包裹层上打 data-uniform 标记（兼容 doc48BusUniforms / doc55NpcLooks） */
  readonly markOnGarment?: boolean;
}

function makeUniformSpec(
  baseId: string,
  id: string,
  colors: { primary: string; accent: string; shade: string; trim: string },
  overrides: Partial<GarmentDesignEntry> = {},
): GarmentSpec {
  const base = garmentDesignOf(baseId);
  if (!base) {
    throw new Error(`uniformGarments: unknown base garment design "${baseId}"`);
  }
  const design: GarmentDesignEntry = {
    ...base,
    geometryId: id,
    ...overrides,
  };
  return {
    id,
    slot: design.slot,
    garmentKind: design.garmentKind,
    geometryId: id,
    primary: colors.primary,
    accent: colors.accent,
    shade: colors.shade,
    trim: colors.trim,
    sleeveLength: design.sleeveLength,
    coverage: {
      torso: design.slot !== 'bottom',
      upperArms: design.sleeveLength !== 'none',
      forearms: design.sleeveLength === 'long',
      hips: true,
      thighs: design.legs !== 'none',
      calves: design.legs === 'pants',
      sleeveLength: design.sleeveLength,
      ...(design.hidesInnerSleeves ? { hidesInnerSleeves: true } : {}),
    },
    tuckInBoot: design.legs === 'pants' ? design.tuckInBoot : undefined,
    design,
  };
}

function marketApronOverlay(
  uniform: 'supermarket' | 'supermarket_staff',
  view: GarmentView,
  seated: boolean,
): string {
  const isBoss = uniform === 'supermarket';
  const main = isBoss ? '#059669' : '#10B981';
  const pocket = isBoss ? '#10B981' : '#34D399';
  const border = '#FFFFFF';
  const badgeBg = '#FEF08A';
  const badgeEdge = '#047857';
  const bottomY = seated ? 296 : 308;

  if (view === 'back') {
    // 清晰的不透明白/浅薄荷衬衫背面之上，只画绿色围裙背带 + 腰带蝴蝶结 + 小金扣
    return `<g class="layer-uniform" data-uniform="${uniform}">
      <path d="M145 199 L142 254 M175 199 L178 254" fill="none" stroke="${main}" stroke-width="5.5" stroke-linecap="round"/>
      <path d="M130 252 Q160 264 190 252 L192 260 Q160 272 128 260 Z" fill="${main}" stroke="${border}" stroke-width="1.6"/>
      <path d="M160 259 L151 273 M160 259 L169 273" fill="none" stroke="${pocket}" stroke-width="3.2" stroke-linecap="round"/>
      <circle cx="160" cy="257" r="3.4" fill="${badgeBg}" stroke="${badgeEdge}" stroke-width="1.1"/>
    </g>`;
  }
  if (view === 'left' || view === 'right') {
    const apronPath = seated ? 'M150 206 L186 206 L192 296 L144 296 Z' : 'M150 206 L186 206 L192 308 L144 308 Z';
    return `<g class="layer-uniform" data-uniform="${uniform}">
      <path d="${apronPath}" fill="${main}" stroke="${border}" stroke-width="2" stroke-linejoin="round"/>
      <path d="M150 206 L144 198" stroke="${main}" stroke-width="4" stroke-linecap="round"/>
      <rect x="160" y="256" width="18" height="16" rx="4" fill="${pocket}" stroke="${border}" stroke-width="1.2"/>
      <rect x="166" y="220" width="13" height="8" rx="2.5" fill="${badgeBg}" stroke="${badgeEdge}" stroke-width="1"/>
      ${isBoss ? `<path d="M154 240 H188" stroke="#A7F3D0" stroke-width="1.6" stroke-linecap="round"/>` : ''}
    </g>`;
  }
  // front
  return `<g class="layer-uniform" data-uniform="${uniform}">
    <path d="M138 206 L182 206 L188 ${bottomY} Q160 ${bottomY + 10} 132 ${bottomY} Z" fill="${main}" stroke="${border}" stroke-width="2" stroke-linejoin="round"/>
    <path d="M144 198 L142 208 M176 198 L178 208" stroke="${main}" stroke-width="4.5" stroke-linecap="round"/>
    <rect x="145" y="258" width="30" height="22" rx="6" fill="${pocket}" stroke="${border}" stroke-width="1.5"/>
    ${isBoss
      ? `<path d="M145 263 H175" stroke="#D1FAE5" stroke-width="1.4" stroke-linecap="round"/>
         <rect x="159" y="218" width="20" height="11" rx="3" fill="${badgeBg}" stroke="${badgeEdge}" stroke-width="1.2"/>
         <circle cx="164.5" cy="223.5" r="2.2" fill="#059669"/>
         <path d="M169 223.5 H176" stroke="${badgeEdge}" stroke-width="1.2" stroke-linecap="round"/>
         <path d="M153 200 L160 208 L167 200" fill="none" stroke="#047857" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`
      : `<rect x="160" y="220" width="18" height="10" rx="3" fill="${badgeBg}" stroke="${badgeEdge}" stroke-width="1.2"/>
         <path d="M164 225 H174" stroke="${badgeEdge}" stroke-width="1.1" stroke-linecap="round"/>`}
  </g>`;
}

function foodStaffApronOverlay(view: GarmentView, seated: boolean): string {
  const bottomY = seated ? 294 : 306;
  if (view === 'back') {
    return `<g class="layer-uniform" data-uniform="food_staff">
      <path d="M146 200 L143 252 M174 200 L177 252" fill="none" stroke="#D97706" stroke-width="4.5" stroke-linecap="round"/>
      <path d="M132 252 Q160 264 188 252 L190 259 Q160 270 130 259 Z" fill="#FEF3C7" stroke="#D97706" stroke-width="1.5"/>
    </g>`;
  }
  if (view === 'left' || view === 'right') {
    return `<g class="layer-uniform" data-uniform="food_staff">
      <path d="M150 208 L186 208 L192 ${bottomY} L144 ${bottomY} Z" fill="#FEF3C7" stroke="#D97706" stroke-width="2" stroke-linejoin="round"/>
      <rect x="160" y="256" width="18" height="16" rx="4" fill="#FDE68A" stroke="#B45309" stroke-width="1.2"/>
    </g>`;
  }
  return `<g class="layer-uniform" data-uniform="food_staff">
    <path d="M138 208 L182 208 L188 ${bottomY} Q160 ${bottomY + 10} 132 ${bottomY} Z" fill="#FEF3C7" stroke="#D97706" stroke-width="2" stroke-linejoin="round"/>
    <rect x="146" y="258" width="28" height="20" rx="6" fill="#FDE68A" stroke="#B45309" stroke-width="1.4"/>
    <rect x="160" y="220" width="18" height="9" rx="3" fill="#FFFFFF" stroke="#D97706" stroke-width="1.2"/>
  </g>`;
}

function securityGuardOverlay(view: GarmentView): string {
  if (view === 'back') {
    return `<g class="layer-uniform" data-uniform="security_guard">
      <rect x="128" y="268" width="64" height="9" rx="3" fill="#0F172A"/>
    </g>`;
  }
  if (view === 'left' || view === 'right') {
    return `<g class="layer-uniform" data-uniform="security_guard">
      <rect x="130" y="268" width="60" height="9" rx="3" fill="#0F172A"/>
      <rect x="176" y="269" width="8" height="7" rx="2" fill="#FBBF24"/>
    </g>`;
  }
  return `<g class="layer-uniform" data-uniform="security_guard">
    <path d="M153 198 L160 222 L167 198 Z" fill="#FFFFFF"/>
    <path d="M157 216 L163 216 L162 254 L160 262 L158 254 Z" fill="#0F172A"/>
    <rect x="128" y="274" width="64" height="10" rx="3" fill="#0F172A"/>
    <rect x="154" y="275" width="12" height="8" rx="2" fill="#FBBF24"/>
    <path d="M174 222 L182 225 L180 235 L174 238 L168 235 L166 225 Z" fill="#FDE047" stroke="#B45309" stroke-width="1.2"/>
  </g>`;
}

function bankTellerOverlay(uniform: 'bank_teller_m' | 'bank_teller_f', view: GarmentView): string {
  if (view === 'back') {
    return `<g class="layer-uniform" data-uniform="${uniform}"><path d="M140 212 H180" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/></g>`;
  }
  if (view === 'left' || view === 'right') {
    return `<g class="layer-uniform" data-uniform="${uniform}"><rect x="166" y="222" width="12" height="8" rx="2" fill="#FEF08A" stroke="#1D4ED8" stroke-width="1"/></g>`;
  }
  if (uniform === 'bank_teller_m') {
    return `<g class="layer-uniform" data-uniform="bank_teller_m">
      <path d="M148 198 L160 232 L172 198 Z" fill="#FFFFFF"/>
      <path d="M157 210 L163 210 L162 250 L160 258 L158 250 Z" fill="#2563EB"/>
      <rect x="168" y="222" width="16" height="9" rx="2.5" fill="#FEF08A" stroke="#1D4ED8" stroke-width="1.2"/>
    </g>`;
  }
  return `<g class="layer-uniform" data-uniform="bank_teller_f">
    <path d="M148 198 L160 228 L172 198 Z" fill="#FFFFFF"/>
    <path d="M150 208 Q160 222 170 208 L165 230 L160 224 L155 230 Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.2"/>
    <rect x="168" y="224" width="16" height="9" rx="2.5" fill="#FEF08A" stroke="#1E3A8A" stroke-width="1.2"/>
  </g>`;
}

function bakeryOverlay(view: GarmentView, seated: boolean): string {
  const bottomY = seated ? 296 : 308;
  if (view === 'back') {
    return `<g class="layer-uniform" data-uniform="bakery">
      <path d="M134 252 Q160 264 186 252" fill="none" stroke="#F59E0B" stroke-width="4" stroke-linecap="round"/>
    </g>`;
  }
  if (view === 'left' || view === 'right') {
    return `<g class="layer-uniform" data-uniform="bakery">
      <path d="M150 206 L186 206 L192 ${bottomY} L144 ${bottomY} Z" fill="#FFFDF5" stroke="#F59E0B" stroke-width="2" stroke-linejoin="round"/>
    </g>`;
  }
  return `<g class="layer-uniform" data-uniform="bakery">
    <path d="M138 208 L182 208 L188 ${bottomY} Q160 ${bottomY + 10} 132 ${bottomY} Z" fill="#FFFDF5" stroke="#F59E0B" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="M144 260 L176 260 L174 282 Q160 288 146 282 Z" fill="#FDE68A" stroke="#D97706" stroke-width="1.4"/>
  </g>`;
}

function busUniformOverlay(uniform: 'bus_clerk' | 'bus_driver', view: GarmentView): string {
  const top = 196;
  if (view === 'back') {
    const yoke = uniform === 'bus_driver' ? '#172554' : '#0284C7';
    // 画真实有面积的背面育克/后领面片：单条零高度水平描边线会让外层 <g data-uniform> 的 bbox 高度为 0。
    return `<g class="layer-uniform" data-uniform="${uniform}">
      <path d="M136 200 L160 208 L184 200 L182 218 Q160 226 138 218 Z" fill="${yoke}" stroke="#93C5FD" stroke-width="1.2" stroke-linejoin="round" opacity=".95"/>
      <path d="M146 204 L160 211 L174 204" fill="none" stroke="#CBD5E1" stroke-width="1.6" stroke-linecap="round"/>
    </g>`;
  }
  if (view === 'left' || view === 'right') {
    return `<g class="layer-uniform" data-uniform="${uniform}">
      <rect x="166" y="223" width="12" height="8" rx="2.5" fill="#FEF08A" stroke="#0284C7" stroke-width="1"/>
      ${uniform === 'bus_driver' ? `<circle cx="176" cy="242" r="2.2" fill="#FDE047" stroke="#B45309" stroke-width="0.9"/>` : ''}
    </g>`;
  }
  const collar = `<path d="M145 ${top + 2} L160 ${top + 15} L175 ${top + 2} L170 ${top} L160 ${top + 7} L150 ${top} Z" fill="#FFFFFF" stroke="#0284C7" stroke-width="1.1"/>`;
  const trim =
    uniform === 'bus_clerk'
      ? `<path d="M160 ${top + 13} L149 ${top + 7} C146 ${top + 11}, 146 ${top + 18}, 149 ${top + 21} Z M160 ${top + 13} L171 ${top + 7} C174 ${top + 11}, 174 ${top + 18}, 171 ${top + 21} Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.3"/><circle cx="160" cy="${top + 13.5}" r="3" fill="#FBCFE8" stroke="#BE185D" stroke-width="1"/>`
      : `<path d="M157 ${top + 9} L163 ${top + 9} L162 ${top + 34} L160 ${top + 40} L158 ${top + 34} Z" fill="#0F172A"/><path d="M146 ${top + 2} L158 ${top + 34} L150 ${top + 36} L139 ${top + 12} Z M174 ${top + 2} L162 ${top + 34} L170 ${top + 36} L181 ${top + 12} Z" fill="#1E3A8A" stroke="#93C5FD" stroke-width="1"/>`;
  const buttons =
    uniform === 'bus_driver'
      ? [42, 54, 66].map((dy) => `<circle cx="160" cy="${top + dy}" r="2.6" fill="#FDE047" stroke="#B45309" stroke-width="1"/>`).join('')
      : [30, 42, 54].map((dy) => `<circle cx="160" cy="${top + dy}" r="1.6" fill="#FFFFFF" stroke="#0284C7" stroke-width="0.8"/>`).join('');
  const badge = `<rect x="170" y="${top + 27}" width="15" height="9" rx="2.5" fill="#FEF08A" stroke="#0284C7" stroke-width="1.2"/><path d="M173.5 ${top + 31.5}h8" stroke="#0284C7" stroke-width="1.2"/>`;
  return `<g class="layer-uniform" data-uniform="${uniform}">${collar}${trim}${buttons}${badge}</g>`;
}

/**
 * 解析某个制服在当前身形下的统一衣饰方案。
 * 整套制服全部由真实 GarmentSpec（top + bottom / skirt）组成，天然继承 4 向不透明衣身与骨骼绑定袖片 / 裤筒。
 */
export function resolveUniformPlan(uniform: NpcUniform | undefined, bodyType: BodyType): UniformRenderPlan | null {
  if (!uniform) return null;
  switch (uniform) {
    case 'supermarket_staff':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_supermarket_staff_top',
            { primary: '#F0FDF4', accent: '#059669', shade: '#10B981', trim: '#A7F3D0' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'polo', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'none', hemY: 274 },
          ),
          bottom: makeUniformSpec(
            'bottom_sport_shorts',
            'uniform_supermarket_staff_bottom',
            { primary: '#047857', accent: '#10B981', shade: '#065F46', trim: '#A7F3D0' },
            { legs: 'long_shorts', legPattern: 'none', hip: 'none' },
          ),
        },
        overlay: (view, seated) => marketApronOverlay('supermarket_staff', view, seated),
      };
    case 'supermarket':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_supermarket_boss_top',
            { primary: '#FFFFFF', accent: '#047857', shade: '#059669', trim: '#D1FAE5' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'none', hemY: 276 },
          ),
          bottom: makeUniformSpec(
            'bottom_joggers',
            'uniform_supermarket_boss_bottom',
            { primary: '#065F46', accent: '#10B981', shade: '#064E3B', trim: '#A7F3D0' },
            { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false },
          ),
        },
        overlay: (view, seated) => marketApronOverlay('supermarket', view, seated),
      };
    case 'food_staff':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_food_staff_top',
            { primary: '#FDE68A', accent: '#D97706', shade: '#B45309', trim: '#F59E0B' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'polo', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'none', hemY: 274 },
          ),
          bottom: makeUniformSpec(
            'bottom_sport_shorts',
            'uniform_food_staff_bottom',
            { primary: '#B45309', accent: '#F59E0B', shade: '#78350F', trim: '#FEF3C7' },
            { legs: 'long_shorts', legPattern: 'none', hip: 'none' },
          ),
        },
        overlay: (view, seated) => foodStaffApronOverlay(view, seated),
      };
    case 'security_guard':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_security_guard_top',
            { primary: '#1E3A8A', accent: '#93C5FD', shade: '#0F172A', trim: '#DBEAFE' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'chest', hemY: 276 },
          ),
          bottom: makeUniformSpec(
            'bottom_joggers',
            'uniform_security_guard_bottom',
            { primary: '#0F172A', accent: '#1E3A8A', shade: '#020617', trim: '#93C5FD' },
            { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false },
          ),
        },
        overlay: (view) => securityGuardOverlay(view),
      };
    case 'bank_teller_m':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_bank_teller_m_top',
            { primary: '#1E293B', accent: '#CBD5E1', shade: '#0F172A', trim: '#F8FAFC' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'none', hemY: 276 },
          ),
          bottom: makeUniformSpec(
            'bottom_joggers',
            'uniform_bank_teller_m_bottom',
            { primary: '#1E293B', accent: '#475569', shade: '#0F172A', trim: '#CBD5E1' },
            { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false },
          ),
        },
        overlay: (view) => bankTellerOverlay('bank_teller_m', view),
      };
    case 'bank_teller_f':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_bank_teller_f_top',
            { primary: '#1D4ED8', accent: '#DBEAFE', shade: '#1E3A8A', trim: '#F8FAFC' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'none', hemY: 274 },
          ),
          bottom: makeUniformSpec(
            bodyType === 'boy' ? 'bottom_joggers' : 'bottom_academy_pleats',
            `uniform_bank_teller_f_bottom_${bodyType}`,
            { primary: '#1E293B', accent: '#93C5FD', shade: '#0F172A', trim: '#DBEAFE' },
            bodyType === 'boy' ? { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false } : {},
          ),
        },
        overlay: (view) => bankTellerOverlay('bank_teller_f', view),
      };
    case 'bakery':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_bakery_top',
            { primary: '#FFFDF5', accent: '#F59E0B', shade: '#D97706', trim: '#FDE68A' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'buttons', pattern: 'none', print: 'none', pocket: 'none', hemY: 276 },
          ),
          bottom: makeUniformSpec(
            'bottom_joggers',
            'uniform_bakery_bottom',
            { primary: '#92400E', accent: '#F59E0B', shade: '#78350F', trim: '#FDE68A' },
            { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false },
          ),
        },
        overlay: (view, seated) => bakeryOverlay(view, seated),
      };
    case 'bus_clerk':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_bus_clerk_top',
            { primary: '#7DD3FC', accent: '#0284C7', shade: '#0369A1', trim: '#FFFFFF' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'none', pattern: 'none', print: 'none', pocket: 'none', hemY: 266 },
          ),
          bottom: makeUniformSpec(
            bodyType === 'boy' ? 'bottom_joggers' : 'bottom_academy_pleats',
            `uniform_bus_clerk_bottom_${bodyType}`,
            { primary: '#1E3A8A', accent: '#7DD3FC', shade: '#172554', trim: '#93C5FD' },
            bodyType === 'boy' ? { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false } : {},
          ),
        },
        overlay: (view) => busUniformOverlay('bus_clerk', view),
      };
    case 'bus_driver':
      return {
        uniform,
        fullOutfit: true,
        specs: {
          dress: null,
          outerwear: null,
          top: makeUniformSpec(
            'top_polo',
            'uniform_bus_driver_top',
            { primary: '#1E3A8A', accent: '#93C5FD', shade: '#172554', trim: '#FDE047' },
            { sleeve: 'short', sleeveLength: 'short', neck: 'collar', closure: 'none', pattern: 'none', print: 'none', pocket: 'none', hemY: 274 },
          ),
          bottom: makeUniformSpec(
            'bottom_joggers',
            'uniform_bus_driver_bottom',
            { primary: '#172554', accent: '#1E3A8A', shade: '#0F172A', trim: '#93C5FD' },
            { legs: 'pants', legPattern: 'none', hip: 'none', tuckInBoot: false },
          ),
        },
        overlay: (view) => busUniformOverlay('bus_driver', view),
      };
    case 'hair_salon':
    case 'boutique':
    case 'mayor':
      // 仅叠加围裙 / 软尺 / 外套：保留穿戴者自己的现代衣物（不再把 dress_none 强制退回旧管线！）
      return {
        uniform,
        fullOutfit: false,
      };
  }
}
