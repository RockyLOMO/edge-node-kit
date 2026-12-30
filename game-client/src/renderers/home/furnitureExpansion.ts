import { mirrorGlass } from '../mirrorGlass';
import {
  boxShadow,
  cabinetFeet,
  glassSheen,
  groundShadow,
  heartMotif,
  HOME_STYLE,
  pastelKnob,
  petalBlossom,
  plushCushion,
  recessedCubby,
  sparkle4,
  topDeck,
} from './homeStyle';
/**
 * 原版家具的 P2 插画：
 * - 所有小屋家具（共 29 件）均已升级至 P2_NATIVE_ART_IDS 按原生 artW×artH 与 V3 星露谷式 3/4 糖果绘本风绘制（零拉伸变形）；
 * - 烘焙店专属 7 件（rainbow_register / cup_rack / cookie_jar / menu_board / berry_table / dessert_cart / bouquet_rack）保持原有 80×80 草图坐标不动。
 */
import type { FurnitureArtOptions } from './furniture';

/** 已按原生 artW×artH 坐标重绘的 P2 家具（渲染器跳过非等比 80×80 缩放） */
export const P2_NATIVE_ART_IDS: ReadonlySet<string> = new Set([
  'rainbow_desk',
  'cloud_chair',
  'shell_lamp',
  'candy_rug',
  'bunny_rack',
  'star_curtain',
  'vanity_stool',
  'pink_fridge',
  'toy_phone',
  'toy_kitchen',
  'photo_wall',
  'butterfly_mobile',
  'rainbow_window',
  'gift_box',
  'flower_light',
  'moon_sofa',
  'paw_bowl',
  'pet_fountain',
  'yarn_basket',
  'cat_tree',
  'bunny_slide',
  'tv_console',
  'floor_lamp',
  'dog_toy_basket',
  'duck_nest',
  'dog_cushion',
  'pet_mirror',
  'toy_tunnel',
  'balloon_stand',
]);

// 以下辅助函数仅供未改动的 7 件烘焙店专属 80×80 家具复用
const box = (x: number, y: number, w: number, h: number, fill: string, edge = '#C084FC', r = 4) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${edge}" stroke-width="2"/>`;
const dot = (x: number, y: number, r: number, fill: string) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const line = (d: string, color: string, width = 3) =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const berry = '<path d="M-7 -3Q0 -8 7 -3Q8 4 0 9Q-8 4 -7 -3Z" fill="#FB7185"/><path d="M-5 -4L0 -8L5 -4L0 -2Z" fill="#10B981"/><path d="M-3 1v1m6 -1v1m-3 2v1" stroke="#fff" stroke-linecap="round"/>';
const blossom = (x: number, y: number, fill: string) =>
  [[-5,0],[0,-5],[5,0],[0,5]].map(([dx,dy]) => dot(x+dx,y+dy,4,fill)).join('') + dot(x,y,3,'#FDE047');
const cup = (x: number, y: number, c: string) =>
  `<g transform="translate(${x} ${y})"><path d="M-7 0H5V10Q0 14 -6 10Z" fill="${c}" stroke="#F472B6"/><path d="M5 2Q14 1 6 8" fill="none" stroke="#F472B6" stroke-width="1.5"/></g>`;
const star = (x: number, y: number, c: string) =>
  `<path d="M0 -8L2 -3L8 -3L4 1L5 7L0 4L-5 7L-4 1L-8 -3L-2 -3Z" fill="${c}" transform="translate(${x} ${y})"/>`;
const cookie = (x: number, y: number) =>
  dot(x,y,9,'#FBBF24') + dot(x-3,y-3,1.7,'#92400E') + dot(x+4,y,1.7,'#92400E') + dot(x-1,y+4,1.7,'#92400E');

/** 43 号 H08：原生 80×55 照片展示墙的 3 个圆角相框（含可点热区与真实照片裁切） */
const nativePhotoFrame = (
  x: number,
  y: number,
  fill: string,
  index: number,
  entry: { photo: string | null; label: string } | undefined,
  interactive: boolean,
) => {
  const inner = entry?.photo ? entry.photo.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '') : '';
  const picture = inner
    ? `<svg x="${x + 3}" y="${y + 3}" width="14" height="19" viewBox="0 0 320 400" preserveAspectRatio="xMidYMid slice" pointer-events="none">${inner}</svg>`
    : sparkle4(x + 10, y + 12.5, 4, HOME_STYLE.white);
  const frameArt = `${boxShadow(x + 1, y + 2, 20, 25, 4, HOME_STYLE.shadow)}<rect x="${x}" y="${y}" width="20" height="25" rx="4" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.7"/><rect x="${x + 3}" y="${y + 3}" width="14" height="19" rx="2" fill="${fill}" stroke="${HOME_STYLE.white}" stroke-width="1.3"/>${picture}`;
  if (!interactive) return frameArt;
  return `<g class="photo-frame" data-photo-frame="${index}" tabindex="0" role="button" aria-label="${entry?.label ?? `Frame ${index + 1}`}">${frameArt}</g>`;
};

export const P2_FURNITURE_ART: Record<string, (o: FurnitureArtOptions) => string> = {
  // 原生 80×74：彩虹书桌（3/4 宽奶油桌面 + 台檐落影 + 侧抽屉柜 + 桌顶彩虹笔架）
  rainbow_desk: () => `${boxShadow(5, 65, 70, 8, 4)}
    <rect x="8" y="38" width="10" height="32" rx="4" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.9"/>
    <rect x="46" y="38" width="26" height="32" rx="6" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
    <rect x="50" y="44" width="18" height="9" rx="3.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
    <rect x="50" y="56" width="18" height="9" rx="3.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
    ${pastelKnob(59, 48.5, 1.9)}${pastelKnob(59, 60.5, 1.9)}
    <!-- 桌顶彩虹书挡装饰 -->
    <path d="M18 30 A22 20 0 0 1 62 30" fill="none" stroke="${HOME_STYLE.pink.mid}" stroke-width="4" stroke-linecap="round"/>
    <path d="M22.5 30 A17.5 15.5 0 0 1 57.5 30" fill="none" stroke="${HOME_STYLE.gold.fill}" stroke-width="3.8" stroke-linecap="round"/>
    <path d="M27 30 A13 11 0 0 1 53 30" fill="none" stroke="${HOME_STYLE.mint.mid}" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M31.5 30 A8.5 6.8 0 0 1 48.5 30" fill="none" stroke="${HOME_STYLE.sky.mid}" stroke-width="3.2" stroke-linecap="round"/>
    ${topDeck(3, 27, 74, 13, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 5.5, strokeWidth: 2, bodyInset: 5 })}
    <!-- 桌面小云朵与练习本 -->
    <ellipse cx="18" cy="31" rx="6.5" ry="3.2" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/>
    <ellipse cx="62" cy="31" rx="6.5" ry="3.2" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/>
    <rect x="31" y="30" width="18" height="7" rx="2.5" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/>`,

  // 原生 42×58：云朵靠背软垫椅（柔和蜜木腿 + 3/4 坐垫厚沿）
  cloud_chair: ({ state }) => {
    const sitting = Boolean(state?.sitting);
    const seatFill = sitting ? HOME_STYLE.lavender.fill : HOME_STYLE.sky.fill;
    const seatRim = sitting ? HOME_STYLE.lavender.mid : HOME_STYLE.sky.mid;
    const seatStroke = sitting ? HOME_STYLE.lavender.stroke : HOME_STYLE.sky.stroke;
    return `${groundShadow(21, 55, 16, 3.2, HOME_STYLE.shadowDeep)}
      <path d="M11 40 L9 54 M31 40 L33 54" stroke="${HOME_STYLE.wood.stroke}" stroke-width="5.2" stroke-linecap="round"/>
      <path d="M11 40 L9 54 M31 40 L33 54" stroke="${HOME_STYLE.wood.mid}" stroke-width="2.6" stroke-linecap="round"/>
      <line x1="11" y1="49" x2="31" y2="49" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M7 29 Q2 23 8 17 Q9 8 17 10 Q21 3 27 9 Q35 7 35 16 Q41 22 35 29 Q32 34 21 34 Q10 34 7 29 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2" stroke-linejoin="round"/>
      <circle cx="15" cy="14" r="3" fill="${HOME_STYLE.sky.soft}" opacity="0.9"/>
      <circle cx="24" cy="11" r="2.2" fill="${HOME_STYLE.sky.soft}" opacity="0.8"/>
      <circle cx="16.5" cy="21.5" r="1.4" fill="${HOME_STYLE.ink}"/>
      <circle cx="25.5" cy="21.5" r="1.4" fill="${HOME_STYLE.ink}"/>
      <ellipse cx="13.5" cy="24.2" rx="2.3" ry="1.3" fill="${HOME_STYLE.pink.fill}" opacity="0.85"/>
      <ellipse cx="28.5" cy="24.2" rx="2.3" ry="1.3" fill="${HOME_STYLE.pink.fill}" opacity="0.85"/>
      <path d="M19 24.5 Q21 26.8 23 24.5" fill="none" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3" stroke-linecap="round"/>
      <rect x="5" y="34" width="32" height="10" rx="5" fill="${seatRim}" stroke="${seatStroke}" stroke-width="1.9"/>
      <rect x="5" y="31" width="32" height="9" rx="4.5" fill="${seatFill}" stroke="${seatStroke}" stroke-width="1.9"/>
      <line x1="10" y1="33.5" x2="32" y2="33.5" stroke="${HOME_STYLE.white}" stroke-width="1.6" stroke-linecap="round" opacity="0.75"/>
      ${sparkle4(21, 36.5, 2.6, HOME_STYLE.gold.fill)}`;
  },

  // 原生 42×62：贝壳灯（接地影 + 3/4 底座 + 珍珠贝壳灯罩）
  shell_lamp: ({ state }) => `${state?.on ? '<circle cx="21" cy="24" r="19" fill="rgba(254,243,199,0.62)" pointer-events="none"/>' : ''}
    ${groundShadow(21, 58, 15, 3.6, HOME_STYLE.shadowDeep)}
    ${plushCushion(21, 53.5, 13.5, 4.2, { topFill: HOME_STYLE.lavender.fill, rimFill: HOME_STYLE.lavender.mid, stroke: HOME_STYLE.lavender.stroke, thickness: 2.8, strokeWidth: 1.7 })}
    <rect x="18.5" y="34" width="5" height="20" rx="2.5" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
    <path d="M14 38 C2 28, 7 12, 13 15 Q17 6, 21 12 Q25 6, 29 15 C35 12, 40 28, 28 38 Z" fill="${state?.on ? HOME_STYLE.gold.light : HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" stroke-linejoin="round"/>
    <path d="M13 18 L18 35 M21 14 V36 M29 18 L24 35" stroke="${HOME_STYLE.white}" stroke-width="1.7" stroke-linecap="round" opacity="0.82"/>
    <circle cx="21" cy="34" r="4.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
    <circle cx="19.8" cy="32.8" r="1.2" fill="${HOME_STYLE.white}"/>`,

  // 原生 80×40：糖果地毯（平整圆润，无压扁拉伸）
  candy_rug: () => `<ellipse cx="40" cy="20" rx="37" ry="17" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
    <ellipse cx="40" cy="20" rx="31" ry="13" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-dasharray="5 3.5"/>
    <path d="M29 17 L18 11 V29 L29 23 M51 17 L62 11 V29 L51 23" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
    <ellipse cx="40" cy="20" rx="13" ry="8.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.6"/>
    <path d="M35 14 Q32 20 35 26 M45 14 Q48 20 45 26" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.8" stroke-linecap="round"/>`,

  // 原生 40×104：兔兔衣帽架（圆润不拉瘦，3/4 底座 + 奶油木立柱 + 软萌兔耳挂钩）
  bunny_rack: () => `${groundShadow(20, 100, 16, 3.6, HOME_STYLE.shadowDeep)}
    ${plushCushion(20, 95, 14.5, 4.4, { topFill: HOME_STYLE.wood.fill, rimFill: HOME_STYLE.wood.mid, stroke: HOME_STYLE.wood.stroke, thickness: 3, strokeWidth: 1.8 })}
    <rect x="17" y="29" width="6" height="67" rx="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.7"/>
    <!-- 两侧圆头挂钩 -->
    <path d="M17 48 L7 42 M23 56 L33 50" stroke="${HOME_STYLE.gold.deep}" stroke-width="3.6" stroke-linecap="round"/>
    <circle cx="6.5" cy="41.5" r="3" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
    <circle cx="33.5" cy="49.5" r="3" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3"/>
    <!-- 顶上可爱小兔头 -->
    <ellipse cx="14.5" cy="12" rx="3.8" ry="9.5" transform="rotate(-8 14.5 12)" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7"/>
    <ellipse cx="25.5" cy="12" rx="3.8" ry="9.5" transform="rotate(8 25.5 12)" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7"/>
    <ellipse cx="14.5" cy="12.5" rx="1.6" ry="5.5" transform="rotate(-8 14.5 12.5)" fill="${HOME_STYLE.pink.fill}"/>
    <ellipse cx="25.5" cy="12.5" rx="1.6" ry="5.5" transform="rotate(8 25.5 12.5)" fill="${HOME_STYLE.pink.fill}"/>
    <circle cx="20" cy="24" r="10" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="16.5" cy="23" r="1.4" fill="${HOME_STYLE.ink}"/><circle cx="23.5" cy="23" r="1.4" fill="${HOME_STYLE.ink}"/>
    <ellipse cx="13.5" cy="25.5" rx="2" ry="1.1" fill="${HOME_STYLE.pink.fill}"/>
    <ellipse cx="26.5" cy="25.5" rx="2" ry="1.1" fill="${HOME_STYLE.pink.fill}"/>
    <circle cx="20" cy="25.5" r="1.5" fill="${HOME_STYLE.pink.trim}"/>`,

  // 原生 80×65：星星窗帘（保留 state?.open 拉开/合上状态 + 内凹窗框与帘杆）
  star_curtain: ({ state }) => {
    const open = state?.open === true;
    const win = `<rect x="11" y="10" width="58" height="48" rx="6" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2"/>
      <rect x="12" y="11" width="56" height="5" rx="2" fill="${HOME_STYLE.sky.cast}" pointer-events="none"/>
      <path d="M40 11 V57 M12 34 H68" stroke="${HOME_STYLE.white}" stroke-width="2.4"/>
      <rect x="8" y="55" width="64" height="5.5" rx="2.7" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.5"/>`;
    const panels = open
      ? `<path d="M9 9 H22 Q18 32 16 39 L20 59 Q13 62 9 58 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
         <path d="M71 9 H58 Q62 32 64 39 L60 59 Q67 62 71 58 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
         ${sparkle4(15, 24, 3.4, HOME_STYLE.gold.fill)}${sparkle4(65, 24, 3.4, HOME_STYLE.gold.fill)}
         <line x1="10" y1="39" x2="19" y2="39" stroke="${HOME_STYLE.pink.mid}" stroke-width="3" stroke-linecap="round"/>
         <line x1="61" y1="39" x2="70" y2="39" stroke="${HOME_STYLE.pink.mid}" stroke-width="3" stroke-linecap="round"/>
         <ellipse cx="40" cy="61" rx="26" ry="3.2" fill="${HOME_STYLE.gold.light}" opacity="0.68"/>`
      : `<path d="M9 9 H39 Q37 30 33 38 L38 59 Q22 62 9 58 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
         <path d="M71 9 H41 Q43 30 47 38 L42 59 Q58 62 71 58 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
         ${sparkle4(23, 24, 3.8, HOME_STYLE.gold.fill)}${sparkle4(57, 26, 3.8, HOME_STYLE.gold.fill)}${sparkle4(24, 48, 2.8, HOME_STYLE.white)}
         <line x1="10" y1="38" x2="34" y2="38" stroke="${HOME_STYLE.pink.mid}" stroke-width="3" stroke-linecap="round"/>
         <line x1="46" y1="38" x2="70" y2="38" stroke="${HOME_STYLE.pink.mid}" stroke-width="3" stroke-linecap="round"/>`;
    return `<line x1="4" y1="7" x2="76" y2="7" stroke="${HOME_STYLE.gold.deep}" stroke-width="3.6" stroke-linecap="round"/>
      <circle cx="5" cy="7" r="3.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
      <circle cx="75" cy="7" r="3.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
      ${win}${panels}`;
  },

  // 原生 42×43：化妆小凳（3/4 蓬松圆垫 + 柔蜜木腿 + 接地影）
  vanity_stool: ({ state }) => {
    const cy = state?.sitting ? 17 : 14;
    return `${groundShadow(21, 39.5, 16, 3.2, HOME_STYLE.shadowDeep)}
      <path d="M12 20 L9 38 M30 20 L33 38" stroke="${HOME_STYLE.wood.stroke}" stroke-width="4.8" stroke-linecap="round"/>
      <path d="M12 20 L9 38 M30 20 L33 38" stroke="${HOME_STYLE.wood.mid}" stroke-width="2.2" stroke-linecap="round"/>
      <line x1="11" y1="32" x2="31" y2="32" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.2" stroke-linecap="round"/>
      ${plushCushion(21, cy, 16.5, 8.2, { topFill: HOME_STYLE.pink.fill, rimFill: HOME_STYLE.pink.mid, stroke: HOME_STYLE.pink.stroke, thickness: 4.5, strokeWidth: 2 })}
      <ellipse cx="21" cy="${cy - 0.5}" rx="11" ry="4.5" fill="none" stroke="${HOME_STYLE.pink.soft}" stroke-width="1.5"/>
      ${sparkle4(21, cy, 2.8, HOME_STYLE.white)}`;
  },

  // 原生 44×98：粉色冰箱（3/4 顶盖 + 柔和双门 + 开门内凹冷藏腔 + 接地影）
  pink_fridge: ({ state }) => `${boxShadow(4, 90, 36, 7, 4)}
    ${cabinetFeet(7, 30, 89, 7, 6, HOME_STYLE.lavender.mid, HOME_STYLE.lavender.stroke, 1.5)}
    <rect x="4" y="13" width="36" height="78" rx="9" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.1"/>
    ${topDeck(3, 4, 38, 12, { topFill: HOME_STYLE.pink.soft, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 6, strokeWidth: 2, bodyInset: 3 })}
    ${
      state?.open
        ? `${recessedCubby(8, 19, 28, 66, { fill: HOME_STYLE.cream, stroke: HOME_STYLE.pink.trim, castFill: HOME_STYLE.sky.cast, rx: 5, shadowH: 5 })}
           <line x1="9" y1="42" x2="35" y2="42" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.4"/>
           <line x1="9" y1="64" x2="35" y2="64" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.4"/>
           <rect x="12" y="27" width="8" height="13" rx="2.5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.2"/>
           <circle cx="26" cy="35" r="4.5" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.2"/>
           <rect x="12" y="49" width="12" height="12" rx="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
           <rect x="12" y="70" width="18" height="11" rx="3" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.2"/>
           <path d="M35 19 L43 14 V86 L35 83 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>`
        : `<rect x="8" y="20" width="28" height="27" rx="5.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
           <rect x="8" y="52" width="28" height="34" rx="5.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
           <line x1="5" y1="49.5" x2="39" y2="49.5" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
           <rect x="30" y="27" width="4" height="13" rx="2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
           <rect x="30" y="59" width="4" height="15" rx="2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
           ${heartMotif(17, 34, 3.6, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
           ${sparkle4(17, 67, 4, HOME_STYLE.gold.fill)}`
    }`,

  // 原生 42×38：小屋电话（3/4 圆润糖果座机 + 接地影）
  toy_phone: () => `${boxShadow(5, 32, 32, 5, 3)}
    <rect x="6" y="13" width="30" height="21" rx="7" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
    <rect x="8" y="15" width="26" height="4" rx="2" fill="${HOME_STYLE.lavender.cast}" pointer-events="none"/>
    <path d="M3 16 Q2 5 12 4 Q21 2 30 4 Q40 5 39 16 L31 19 L27 12 H15 L11 19 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9" stroke-linejoin="round"/>
    <path d="M12 7 Q21 5 30 7" fill="none" stroke="${HOME_STYLE.pink.soft}" stroke-width="1.8" stroke-linecap="round" opacity="0.8"/>
    <circle cx="21" cy="24" r="7.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
    ${[0, 1, 2, 3, 4, 5].map((i) => {
      const a = (i * Math.PI) / 3;
      return `<circle cx="${(21 + 4.5 * Math.cos(a)).toFixed(1)}" cy="${(24 + 4.5 * Math.sin(a)).toFixed(1)}" r="1.2" fill="${HOME_STYLE.pink.trim}"/>`;
    }).join('')}
    <circle cx="21" cy="24" r="1.8" fill="${HOME_STYLE.gold.fill}"/>`,

  // 原生 80×80：玩具厨房（3/4 奶油台面 + 台檐落影 + 烤箱门 + 小水槽）
  toy_kitchen: () => `${boxShadow(5, 71, 70, 8, 4.5)}
    ${cabinetFeet(9, 63, 70, 8, 7, HOME_STYLE.mint.mid, HOME_STYLE.mint.stroke, 1.5)}
    <!-- 鹅颈小龙头 -->
    <path d="M61 28 V16 Q61 9 53 12 L51 16" fill="none" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.8" stroke-linecap="round"/>
    <rect x="6" y="34" width="68" height="39" rx="8" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2.2"/>
    ${topDeck(3, 21, 74, 15, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.mint.light, stroke: HOME_STYLE.mint.stroke, castFill: HOME_STYLE.mint.cast, castH: 4.5, rx: 6, strokeWidth: 2, bodyInset: 5 })}
    <!-- 台面双灶与小水槽 -->
    <ellipse cx="19" cy="28" rx="7.5" ry="4" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
    <ellipse cx="37" cy="28" rx="7.5" ry="4" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
    <ellipse cx="59" cy="28.5" rx="10" ry="4.5" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.5"/>
    <!-- 旋钮 -->
    <circle cx="17" cy="42" r="2.6" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.1"/>
    <circle cx="27" cy="42" r="2.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
    <circle cx="37" cy="42" r="2.6" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.1"/>
    <!-- 左侧烤箱门 + 右侧粉彩小柜门 -->
    <rect x="11" y="48" width="30" height="20" rx="5" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.6"/>
    <rect x="15" y="51" width="22" height="3" rx="1.5" fill="${HOME_STYLE.cream}"/>
    <rect x="46" y="42" width="23" height="26" rx="5.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6"/>
    ${pastelKnob(51, 55, 2.2)}${heartMotif(60, 55, 3, HOME_STYLE.white)}`,

  // 原生 80×55：照片展示墙（严格保留 data-photo-frame="0/1/2" 与缩略图裁切）
  photo_wall: ({ photoFrames }) => `${boxShadow(4, 7, 74, 46, 9, HOME_STYLE.shadow)}
    <rect x="2" y="4" width="76" height="47" rx="10" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="2.1"/>
    <rect x="6" y="8" width="68" height="39" rx="7" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.6" stroke-dasharray="4 3"/>
    ${nativePhotoFrame(8, 16, HOME_STYLE.gold.light, 0, photoFrames?.[0], Boolean(photoFrames))}
    ${nativePhotoFrame(30, 12, HOME_STYLE.lavender.fill, 1, photoFrames?.[1], Boolean(photoFrames))}
    ${nativePhotoFrame(52, 16, HOME_STYLE.sky.fill, 2, photoFrames?.[2], Boolean(photoFrames))}`,

  // 原生 40×54：蝴蝶挂饰（柔和悬梁 + 糖果双蝶）
  butterfly_mobile: () => `<line x1="6" y1="8" x2="34" y2="8" stroke="${HOME_STYLE.gold.deep}" stroke-width="3" stroke-linecap="round"/>
    <circle cx="6" cy="8" r="2.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
    <circle cx="34" cy="8" r="2.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
    <line x1="13" y1="9" x2="13" y2="23" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.5"/>
    <line x1="27" y1="9" x2="27" y2="35" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.5"/>
    <!-- 上蝶 -->
    <g transform="translate(13 26)" stroke-linejoin="round">
      <ellipse cx="-6" cy="-2" rx="6.2" ry="4.8" transform="rotate(-22 -6 -2)" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5"/>
      <ellipse cx="6" cy="-2" rx="6.2" ry="4.8" transform="rotate(22 6 -2)" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5"/>
      <ellipse cx="-4.5" cy="4" rx="4.2" ry="3.4" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
      <ellipse cx="4.5" cy="4" rx="4.2" ry="3.4" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
      <ellipse cx="0" cy="1" rx="1.7" ry="5.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
    </g>
    <!-- 下蝶 -->
    <g transform="translate(27 39)" stroke-linejoin="round">
      <ellipse cx="-6" cy="-2" rx="6.2" ry="4.8" transform="rotate(-22 -6 -2)" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
      <ellipse cx="6" cy="-2" rx="6.2" ry="4.8" transform="rotate(22 6 -2)" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
      <ellipse cx="-4.5" cy="4" rx="4.2" ry="3.4" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
      <ellipse cx="4.5" cy="4" rx="4.2" ry="3.4" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
      <ellipse cx="0" cy="1" rx="1.7" ry="5.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
    </g>
    ${sparkle4(20, 17, 2.8, HOME_STYLE.gold.fill)}`,

  // 原生 80×60：彩虹窗画（拱顶圆窗 + 3/4 窗台落影）
  rainbow_window: () => `${boxShadow(5, 53, 70, 5.5, 3, HOME_STYLE.shadow)}
    <rect x="6" y="4" width="68" height="49" rx="14" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.2"/>
    <rect x="8" y="6" width="64" height="5" rx="3" fill="${HOME_STYLE.sky.cast}" pointer-events="none"/>
    <path d="M16 40 A24 21 0 0 1 64 40" fill="none" stroke="${HOME_STYLE.pink.mid}" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M20.5 40 A19.5 16.5 0 0 1 59.5 40" fill="none" stroke="${HOME_STYLE.gold.fill}" stroke-width="3.4" stroke-linecap="round"/>
    <path d="M25 40 A15 12.5 0 0 1 55 40" fill="none" stroke="${HOME_STYLE.mint.mid}" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M29.5 40 A10.5 8.5 0 0 1 50.5 40" fill="none" stroke="${HOME_STYLE.lavender.mid}" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="20" cy="41" rx="9" ry="5" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1.2"/>
    <ellipse cx="60" cy="41" rx="9" ry="5" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1.2"/>
    <line x1="40" y1="5" x2="40" y2="52" stroke="${HOME_STYLE.white}" stroke-width="2.4"/>
    <line x1="7" y1="34" x2="73" y2="34" stroke="${HOME_STYLE.white}" stroke-width="2.4"/>
    <rect x="3" y="49" width="74" height="7" rx="3.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.7"/>`,

  // 原生 42×43：生日礼物盒（3/4 盖沿落影 + 丝带蝴蝶结 + 接地影）
  gift_box: ({ state }) => `${boxShadow(5, 36, 32, 6, 3.5)}
    <rect x="6" y="18" width="30" height="21" rx="5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2"/>
    <rect x="18" y="18" width="6" height="21" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
    ${
      state?.open
        ? `${sparkle4(14, 12, 3.8, HOME_STYLE.pink.mid)}${sparkle4(29, 10, 3.6, HOME_STYLE.gold.fill)}
           <g transform="translate(-1 -6) rotate(-14 21 15)">
             <rect x="4" y="11" width="34" height="9" rx="4" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.9"/>
             <path d="M21 11 C13 3, 10 12, 21 11 C32 12, 29 3, 21 11 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
           </g>`
        : `${topDeck(4, 11, 34, 9.5, { topFill: HOME_STYLE.sky.light, lipFill: HOME_STYLE.sky.fill, stroke: HOME_STYLE.sky.stroke, castFill: HOME_STYLE.sky.cast, castH: 3.5, rx: 4, strokeWidth: 1.9, bodyInset: 3 })}
           <rect x="18" y="11" width="6" height="9.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
           <path d="M21 11 C12 2, 9 12, 21 11 C33 12, 30 2, 21 11 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5"/>`
    }`,

  // 原生 40×50：花朵壁灯（五瓣立体糖果花 + 绿茎叶 + 暖光晕）
  flower_light: ({ state }) => `${state?.on ? '<circle cx="20" cy="20" r="18" fill="rgba(254,243,199,0.65)" pointer-events="none"/>' : ''}
    <path d="M20 26 Q20 43 32 42" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M22 39 Q29 31 35 36 Q33 44 22 39 Z" fill="${HOME_STYLE.leaf.fill}" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.4" stroke-linejoin="round"/>
    <circle cx="33" cy="42" r="4" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
    ${petalBlossom(20, 20, 12.5, state?.on ? HOME_STYLE.gold.light : HOME_STYLE.pink.fill, state?.on ? HOME_STYLE.gold.deep : HOME_STYLE.pink.stroke, state?.on ? HOME_STYLE.gold.fill : HOME_STYLE.cream)}`,

  // 原生 120×66：月亮沙发（与棉花糖沙发同级软萌 3/4 沙发体积，零非等比拉伸）
  moon_sofa: ({ state }) => `${boxShadow(8, 57, 104, 8, 4.5)}
    ${cabinetFeet(16, 95, 55, 9, 8, HOME_STYLE.lavender.mid, HOME_STYLE.lavender.stroke, 1.8)}
    <!-- 弯月形高靠背 -->
    <path d="M12 46 C12 8, 48 4, 62 12 C48 22, 68 32, 92 24 C106 20, 110 34, 108 46 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="M20 24 Q34 11 52 13" fill="none" stroke="${HOME_STYLE.lavender.soft}" stroke-width="2.6" stroke-linecap="round" opacity="0.72"/>
    <!-- 蓬松圆角双座垫 -->
    <rect x="6" y="34" width="108" height="24" rx="11" fill="${state?.sitting ? HOME_STYLE.lavender.mid : HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
    <rect x="14" y="35" width="92" height="4.5" rx="2" fill="${HOME_STYLE.lavender.cast}" pointer-events="none"/>
    <rect x="3" y="27" width="18" height="31" rx="9" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.1"/>
    <rect x="99" y="27" width="18" height="31" rx="9" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.1"/>
    ${sparkle4(32, 23, 5, HOME_STYLE.gold.fill)}
    ${sparkle4(84, 46, 4.2, HOME_STYLE.white)}
    ${heartMotif(52, 46, 3.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}`,

  // 原生 40×29：小爪食盆（柔和蜜木粮粒 + 立体盆壁阴影）
  paw_bowl: () => `${groundShadow(20, 26.5, 16.5, 3, HOME_STYLE.shadowDeep)}
    <path d="M5 10 H35 L32 24 Q20 28 8 24 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9" stroke-linejoin="round"/>
    <path d="M7 14 Q20 18 33 14" fill="none" stroke="${HOME_STYLE.pink.cast}" stroke-width="3" pointer-events="none"/>
    <ellipse cx="20" cy="10" rx="15" ry="5.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
    <ellipse cx="20" cy="10.2" rx="10.5" ry="3.2" fill="${HOME_STYLE.wood.mid}"/>
    <circle cx="15" cy="9.4" r="2.2" fill="${HOME_STYLE.wood.stroke}"/>
    <circle cx="20.5" cy="8.4" r="2.4" fill="${HOME_STYLE.wood.shade}"/>
    <circle cx="25" cy="10.2" r="2.1" fill="${HOME_STYLE.wood.stroke}"/>
    <circle cx="17.2" cy="19.2" r="1.4" fill="${HOME_STYLE.cream}"/>
    <circle cx="20" cy="17.4" r="1.4" fill="${HOME_STYLE.cream}"/>
    <circle cx="22.8" cy="19.2" r="1.4" fill="${HOME_STYLE.cream}"/>
    <ellipse cx="20" cy="21.8" rx="2.7" ry="2" fill="${HOME_STYLE.cream}"/>`,

  // 原生 42×48：宠物饮水台（3/4 蓄水盘厚沿 + 喷水花）
  pet_fountain: () => `${groundShadow(21, 44.5, 17.5, 3.5, HOME_STYLE.shadowDeep)}
    ${plushCushion(21, 37.5, 16.5, 6, { topFill: HOME_STYLE.sky.fill, rimFill: HOME_STYLE.sky.mid, stroke: HOME_STYLE.sky.stroke, thickness: 3, strokeWidth: 1.8 })}
    <ellipse cx="21" cy="36.8" rx="12.5" ry="3.8" fill="${HOME_STYLE.sky.light}"/>
    <path d="M16 36 L18 20 H24 L26 36 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.7" stroke-linejoin="round"/>
    <ellipse cx="21" cy="20" rx="6" ry="2.6" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.4"/>
    <path d="M21 19 Q14 8 10 21 M21 19 Q28 8 32 21" fill="none" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M21 19 V12" fill="none" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.4" stroke-linecap="round"/>
    ${petalBlossom(21, 10, 4.4, HOME_STYLE.white, HOME_STYLE.sky.trim, HOME_STYLE.gold.fill)}
    <circle cx="11.5" cy="27" r="1.6" fill="${HOME_STYLE.sky.mid}"/>
    <circle cx="30.5" cy="29" r="1.6" fill="${HOME_STYLE.sky.mid}"/>`,

  // 原生 40×43：毛线球篮（去深棕碎格，用柔和蜜木篮 + 篮沿落影 + 蓬松毛线球）
  yarn_basket: () => `${groundShadow(20, 40, 16, 3.2, HOME_STYLE.shadowDeep)}
    <circle cx="13" cy="18" r="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7"/>
    <circle cx="27" cy="20" r="7.5" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.7"/>
    <circle cx="20.5" cy="12" r="8.5" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.7"/>
    <path d="M8 17 Q14 14 18 20 M16 10 Q22 8 27 14 M22 18 Q28 16 32 22" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round" opacity="0.82"/>
    <path d="M4 22 H36 L32 39 Q20 42 8 39 Z" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.9" stroke-linejoin="round"/>
    <rect x="6" y="24" width="28" height="3.5" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
    <rect x="3" y="19.5" width="34" height="5.5" rx="2.7" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.7"/>
    ${heartMotif(20, 32, 3.4, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}`,

  // 原生 80×108：猫爬架（3/4 厚平台与落影 + 柔和蜜木麻绳柱）
  cat_tree: () => `${boxShadow(5, 98, 70, 8, 4.5)}
    ${topDeck(5, 92, 70, 11, { topFill: HOME_STYLE.lavender.soft, lipFill: HOME_STYLE.lavender.fill, stroke: HOME_STYLE.lavender.stroke, rx: 5.5, strokeWidth: 2 })}
    <rect x="34" y="34" width="12" height="60" rx="3" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.9"/>
    <path d="M35 45 H45 M35 56 H45 M35 67 H45 M35 78 H45" stroke="${HOME_STYLE.cream}" stroke-width="1.8" stroke-linecap="round"/>
    ${topDeck(10, 64, 29, 10, { topFill: HOME_STYLE.pink.soft, lipFill: HOME_STYLE.pink.fill, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.wood.cast, castH: 4, rx: 5, strokeWidth: 1.8, bodyInset: 10 })}
    ${topDeck(40, 48, 34, 10, { topFill: HOME_STYLE.pink.soft, lipFill: HOME_STYLE.pink.fill, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.wood.cast, castH: 4, rx: 5, strokeWidth: 1.8, bodyInset: 10 })}
    <path d="M18 35 V14 Q18 9 23 11 L30 16 H50 L57 11 Q62 9 62 14 V35 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" stroke-linejoin="round"/>
    <rect x="20" y="28" width="40" height="8" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>
    <circle cx="34.5" cy="22.5" r="1.6" fill="${HOME_STYLE.ink}"/>
    <circle cx="45.5" cy="22.5" r="1.6" fill="${HOME_STYLE.ink}"/>
    ${sparkle4(40, 26, 3.2, HOME_STYLE.gold.fill)}
    <path d="M22 74 V83" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="22" cy="85" r="4.2" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>`,

  // 原生 80×77：兔兔滑梯（柔和蜜木滑道 + 接地影）
  bunny_slide: () => `${groundShadow(40, 72.5, 35, 4.8, HOME_STYLE.shadowDeep)}
    <path d="M12 71 L19 26 H31 L27 71" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="5.6" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M12 71 L19 26 H31 L27 71" fill="none" stroke="${HOME_STYLE.lavender.mid}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M16 40 H29 M15 51 H28 M14 62 H27" stroke="${HOME_STYLE.gold.mid}" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="21" cy="14" rx="4.5" ry="10" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7" transform="rotate(-10 21 14)"/>
    <ellipse cx="32" cy="14" rx="4.5" ry="10" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7" transform="rotate(8 32 14)"/>
    <ellipse cx="21" cy="14" rx="2" ry="6" fill="${HOME_STYLE.pink.mid}" transform="rotate(-10 21 14)"/>
    <ellipse cx="32" cy="14" rx="2" ry="6" fill="${HOME_STYLE.pink.mid}" transform="rotate(8 32 14)"/>
    <path d="M27 25 H38 C43 44 57 54 73 61 Q77 63 75 69 Q73 73 68 71 C49 65 34 52 27 25 Z" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.1" stroke-linejoin="round"/>
    <path d="M31 28 C37 46 51 57 70 64" fill="none" stroke="${HOME_STYLE.cream}" stroke-width="2.4" stroke-linecap="round" opacity="0.78"/>
    ${sparkle4(48, 52, 3.8, HOME_STYLE.gold.fill)}`,

  // 原生 84×58：电视柜（V3 样板纠偏：软萌草莓粉柜 + 真 3/4 宽奶油桌面 + 台檐落影 + 薰衣草圆角电视，保留 data-tv-screen="true"）
  tv_console: () => `${boxShadow(6, 51, 72, 7, 4)}
    ${cabinetFeet(12, 63, 50, 9, 6.5, HOME_STYLE.pink.trim, HOME_STYLE.pink.stroke, 1.7)}
    <rect x="6" y="36" width="72" height="17" rx="7" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.1"/>
    ${topDeck(3, 27, 78, 11, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 5, strokeWidth: 2, bodyInset: 5 })}
    <rect x="11" y="42" width="28" height="8.5" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>
    <rect x="45" y="42" width="28" height="8.5" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>
    ${pastelKnob(25, 46.2, 2.2)}${pastelKnob(59, 46.2, 2.2)}
    <!-- 电视底座落在宽台面上 + 接触影 -->
    <ellipse cx="42" cy="31.5" rx="14" ry="2.8" fill="${HOME_STYLE.pink.cast}" pointer-events="none"/>
    <rect x="35" y="26.5" width="14" height="5.5" rx="2.8" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.7"/>
    <g data-tv-screen="true" aria-label="Television 电视机">
      <rect x="13" y="1" width="58" height="27" rx="9.5" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.1"/>
      <rect x="17" y="2.5" width="50" height="3.2" rx="1.6" fill="${HOME_STYLE.lavender.light}" opacity="0.72"/>
      <rect x="18" y="6" width="48" height="17.5" rx="6" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.5"/>
      <rect x="19.5" y="7" width="45" height="3.2" rx="1.6" fill="${HOME_STYLE.sky.cast}" pointer-events="none"/>
      ${glassSheen(23, 11, 31, 20, 2.4, 0.78)}
      ${sparkle4(56, 13, 3.3, HOME_STYLE.gold.fill)}
      <circle cx="62" cy="25.8" r="1.4" fill="${HOME_STYLE.pink.trim}"/>
    </g>`,

  // 原生 36×86：落地灯（3/4 暖金底座 + 柔光灯罩 + 粉红心形拉绳）
  floor_lamp: ({ state }) => `${state?.on ? '<circle cx="18" cy="23" r="17" fill="rgba(254,240,138,0.48)" pointer-events="none"/><circle cx="18" cy="23" r="12" fill="rgba(254,249,195,0.56)" pointer-events="none"/>' : ''}
    ${groundShadow(18, 82.5, 13, 3.2, HOME_STYLE.shadowDeep)}
    ${plushCushion(18, 78, 11, 3.5, { topFill: HOME_STYLE.gold.fill, rimFill: HOME_STYLE.gold.mid, stroke: HOME_STYLE.gold.deep, thickness: 2.4, strokeWidth: 1.7 })}
    <rect x="15.8" y="34" width="4.4" height="44" rx="2.2" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
    <line x1="23.5" y1="36" x2="23.5" y2="47" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4" stroke-linecap="round"/>
    ${heartMotif(23.5, 49.2, 2.6, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
    <path d="M6.5 36 L11 10 Q18 7.5 25 10 L29.5 36 Q18 39 6.5 36 Z" fill="${state?.on ? HOME_STYLE.gold.light : HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2" stroke-linejoin="round"/>
    <line x1="12.5" y1="13" x2="9.8" y2="32.5" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.65"/>
    ${sparkle4(18, 23, 5.2, HOME_STYLE.pink.trim)}`,

  // 原生 38×32：狗狗玩具篮（柔蜜木边 + 篮沿落影）
  dog_toy_basket: () => `${groundShadow(19, 29.5, 15.5, 2.8, HOME_STYLE.shadowDeep)}
    <circle cx="13" cy="11" r="6.5" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.6"/>
    <path d="M8.5 11 Q13 15 17.5 11" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round"/>
    <g transform="rotate(-24 26 11)">
      <rect x="20" y="9" width="12" height="4" rx="2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
      <circle cx="20" cy="9" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="20" cy="13" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="32" cy="9" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="32" cy="13" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
    </g>
    <path d="M4 15 H34 L31 28 Q19 31 7 28 Z" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
    <rect x="6" y="17.5" width="26" height="3" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
    <rect x="3" y="13.5" width="32" height="4.8" rx="2.4" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
    ${sparkle4(19, 23.5, 2.8, HOME_STYLE.gold.fill)}`,

  // 原生 70×32：鸭鸭草窝（3/4 暖金草窝 + 凹窝阴影）
  duck_nest: () => `${groundShadow(35, 29, 32, 3.6, HOME_STYLE.shadowDeep)}
    ${plushCushion(35, 16, 31, 11.5, { topFill: HOME_STYLE.gold.fill, rimFill: HOME_STYLE.gold.mid, stroke: HOME_STYLE.gold.deep, thickness: 3, strokeWidth: 2 })}
    <ellipse cx="35" cy="14" rx="23" ry="7.8" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.5"/>
    <path d="M15 13 Q35 8 55 13" fill="none" stroke="${HOME_STYLE.gold.cast}" stroke-width="2.5" pointer-events="none"/>
    <path d="M13 13 L18 5 M19 11 L25 4 M52 11 L57 5" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="2" stroke-linecap="round"/>
    ${heartMotif(35, 14.5, 3, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}`,

  // 原生 80×33：狗狗软垫（柔蜜木边 + 3/4 厚边）
  dog_cushion: () => `${groundShadow(40, 29.5, 36, 3.8, HOME_STYLE.shadowDeep)}
    <path d="M10 15 Q4 15 5 22 Q4 30 14 31 H66 Q76 30 75 22 Q76 15 70 15 Q64 8 56 13 H24 Q16 8 10 15 Z" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2" stroke-linejoin="round"/>
    <path d="M11 13 Q6 13 7 19 Q6 26 15 27 H65 Q74 26 73 19 Q74 13 69 13 Q63 7 56 11 H24 Q17 7 11 13 Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
    <ellipse cx="40" cy="19" rx="25" ry="7" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.mid}" stroke-width="1.4"/>
    <circle cx="35.5" cy="17.5" r="1.8" fill="${HOME_STYLE.pink.mid}"/>
    <circle cx="40" cy="15.5" r="1.9" fill="${HOME_STYLE.pink.mid}"/>
    <circle cx="44.5" cy="17.5" r="1.8" fill="${HOME_STYLE.pink.mid}"/>
    <ellipse cx="40" cy="21" rx="3.8" ry="2.6" fill="${HOME_STYLE.pink.mid}"/>`,

  // 原生 44×69：宠物梳妆镜（花朵镜框 + 3/4 底座，零非等比拉伸，保留 mirrorGlass）
  pet_mirror: () => `${groundShadow(22, 65.5, 16, 3.4, HOME_STYLE.shadowDeep)}
    ${plushCushion(22, 61, 14.5, 4.2, { topFill: HOME_STYLE.lavender.fill, rimFill: HOME_STYLE.lavender.mid, stroke: HOME_STYLE.lavender.stroke, thickness: 2.8, strokeWidth: 1.7 })}
    <rect x="19" y="42" width="6" height="20" rx="3" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6"/>
    <!-- 软萌花瓣镜框 -->
    <circle cx="11" cy="17" r="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="33" cy="17" r="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="11" cy="34" r="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="33" cy="34" r="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="22" cy="10" r="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="22" cy="40" r="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <circle cx="22" cy="25" r="15.5" fill="${HOME_STYLE.pink.fill}"/>
    <ellipse cx="22" cy="25" rx="13" ry="15" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.8"/>
    ${mirrorGlass(22, 25, 12, 14, 65)}
    ${glassSheen(15, 22, 22, 15, 2.2, 0.8)}
    ${glassSheen(21, 32, 28, 25, 1.8, 0.68)}`,

  // 原生 80×52：玩具隧道（薄荷圆柱 + 隧道口内凹暗影 + 接地影）
  toy_tunnel: () => `${groundShadow(40, 48.5, 36, 3.8, HOME_STYLE.shadowDeep)}
    <path d="M22 10 H58 C73 10 76 46 66 47 H18 C7 46 8 10 22 10 Z" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2.1" stroke-linejoin="round"/>
    <path d="M37 10 C47 18 47 38 40 47 M51 11 C61 19 61 38 54 47" fill="none" stroke="${HOME_STYLE.gold.fill}" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M26 14 H58" stroke="${HOME_STYLE.mint.soft}" stroke-width="2.4" stroke-linecap="round" opacity="0.72"/>
    <ellipse cx="22" cy="29" rx="13" ry="18" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2"/>
    <ellipse cx="22" cy="29" rx="9" ry="13.5" fill="#5CBAA6" stroke="${HOME_STYLE.mint.soft}" stroke-width="1.5"/>
    ${sparkle4(48, 22, 3.4, HOME_STYLE.white, 0.88)}`,

  // 原生 44×94：派对气球架（圆润不拉瘦的三色糖果气球 + 3/4 底座）
  balloon_stand: () => `${groundShadow(22, 90, 15, 3.5, HOME_STYLE.shadowDeep)}
    ${plushCushion(22, 85, 13, 4.2, { topFill: HOME_STYLE.lavender.fill, rimFill: HOME_STYLE.lavender.mid, stroke: HOME_STYLE.lavender.stroke, thickness: 2.8, strokeWidth: 1.8 })}
    <path d="M22 83 Q16 58 13 38 M22 83 V32 M22 83 Q29 60 32 45" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.7" stroke-linecap="round"/>
    <!-- 左侧粉气球 -->
    <ellipse cx="12" cy="25" rx="9.5" ry="11.5" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <path d="M7.5 19 Q9 16 12 16" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2" stroke-linecap="round" opacity="0.82"/>
    <!-- 右侧暖金气球 -->
    <ellipse cx="32" cy="34" rx="9.2" ry="11" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.8"/>
    <path d="M27.5 28 Q29 25 32 25" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2" stroke-linecap="round" opacity="0.82"/>
    <!-- 顶上晴空气球 -->
    <ellipse cx="22" cy="15" rx="10" ry="12" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.8"/>
    <path d="M17 9 Q19 6 22 6" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.85"/>
    ${sparkle4(22, 16, 3.2, HOME_STYLE.white)}`,

  // ───────── 以下 7 件为烘焙店专属家具，本轮按要求暂不动 ─────────
  rainbow_register: ({state}) => box(14,state?.open?59:55,54,18,'#F9A8D4','#DB2777')+
    '<path d="M17 40L28 21H57L68 48V59H12V48Z" fill="#C4B5FD" stroke="#7C3AED" stroke-width="2"/>'+
    box(29,23,23,13,'#A7F3D0','#10B981',1)+[0,1,2].map(i=>box(25+i*11,44,7,5,['#FB7185','#FBBF24','#34D399'][i],'#FFF',1)).join('')+
    (state?.open?line('M21 64H59','#BE185D',3):''),
  cup_rack: () => box(5,7,70,68,'#FEF3C7','#D97706',6)+line('M6 37H74M6 68H74','#B45309',4)+
    cup(18,23,'#F9A8D4')+cup(39,23,'#C4B5FD')+cup(60,23,'#FDBA74')+cup(27,53,'#86EFAC')+cup(52,53,'#7DD3FC'),
  cookie_jar: () => box(14,18,52,56,'#BAE6FD','#38BDF8',13)+cookie(31,56)+cookie(47,49)+cookie(44,63)+
    box(12,12,56,13,'#F9A8D4','#DB2777')+dot(40,10,6,'#FDE047')+line('M20 33V52','#FFF',3),
  menu_board: () => box(4,9,72,62,'#FDBA74','#B45309',6)+box(10,15,60,50,'#14532D','#1F2937',3)+
    line('M20 30H39M20 41H36M20 52H43','#FFF',2)+star(55,29,'#FDE047')+line('M50 52L62 43','#F9A8D4',3),
  berry_table: ({state}) => box(12,39,9,36,'#FB923C','#C2410C')+box(59,39,9,36,'#FB923C','#C2410C')+
    '<path d="M7 31H73L77 55Q66 62 58 54Q49 62 40 54Q31 62 22 54Q12 62 3 55Z" fill="#FBCFE8" stroke="#DB2777" stroke-width="2"/>'+
    [17,40,63].map(x=>`<g transform="translate(${x} 46) scale(.7)">${berry}</g>`).join('')+(state?.tea?cup(43,15,'#F9A8D4'):''),
  dessert_cart: () => line('M9 33L3 22H13','#D97706',4)+box(9,29,62,34,'#F9A8D4','#DB2777')+
    box(15,37,49,16,'#FFF7ED','#F472B6')+dot(22,69,9,'#A78BFA')+dot(60,69,9,'#A78BFA')+dot(22,69,3,'#FFF')+dot(60,69,3,'#FFF')+
    cookie(26,24)+cup(49,18,'#C4B5FD')+line('M11 31H70','#FDE047',3),
  bouquet_rack: ({state}) => box(8,48,64,25,HOME_STYLE.wood.mid,HOME_STYLE.wood.deep)+line('M14 53H65M14 65H65',HOME_STYLE.cream,2)+
    [19,40,61].map((x,i) => {
      const y= i%2 ? 19 : 29;
      return line(`M${x} 47V${y}`,HOME_STYLE.mint.stroke,4)+(state?.bloom?blossom(x,y,[HOME_STYLE.pink.trim,HOME_STYLE.lavender.trim,HOME_STYLE.sky.trim][i]):dot(x,y,5,HOME_STYLE.pink.mid));
    }).join(''),
};
