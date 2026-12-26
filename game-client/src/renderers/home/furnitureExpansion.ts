import { mirrorGlass } from '../mirrorGlass';
import { glassSheen, groundShadow, heartMotif, HOME_STYLE, pastelKnob, petalBlossom, sparkle4 } from './homeStyle';
/** 原版家具的 P2 插画：列在 P2_NATIVE_ART_IDS 的家具直接按原生 artW×artH 绘制（零拉伸变形），其余保留 80×80 草图坐标兼容。 */
import type { FurnitureArtOptions } from './furniture';

/** 已按原生 artW×artH 坐标重绘的 P2 家具（渲染器跳过非等比 80×80 缩放） */
export const P2_NATIVE_ART_IDS: ReadonlySet<string> = new Set([
  'tv_console',
  'floor_lamp',
  'cloud_chair',
  'paw_bowl',
  'pet_fountain',
  'dog_toy_basket',
  'duck_nest',
  'dog_cushion',
  'yarn_basket',
  'cat_tree',
  'bunny_slide',
  'toy_tunnel',
]);

const box = (x: number, y: number, w: number, h: number, fill: string, edge = '#C084FC', r = 4) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${edge}" stroke-width="2"/>`;
const dot = (x: number, y: number, r: number, fill: string) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const line = (d: string, color: string, width = 3) =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const cloud = '<path d="M8 49Q0 35 15 31Q15 14 32 17Q42 4 54 19Q72 13 73 32Q85 43 71 49Z" fill="#fff" stroke="#7DD3FC" stroke-width="2"/>';
const rainbow = ['#FB7185','#FBBF24','#34D399','#60A5FA','#A78BFA'].map((c,i) => {
  const r = 23 - i * 4;
  return line(`M${40-r} 40a${r} ${r} 0 0 1 ${r*2} 0`, c, 4);
}).join('');
const berry = '<path d="M-7 -3Q0 -8 7 -3Q8 4 0 9Q-8 4 -7 -3Z" fill="#FB7185"/><path d="M-5 -4L0 -8L5 -4L0 -2Z" fill="#10B981"/><path d="M-3 1v1m6 -1v1m-3 2v1" stroke="#fff" stroke-linecap="round"/>';
const blossom = (x: number, y: number, fill: string) =>
  [[-5,0],[0,-5],[5,0],[0,5]].map(([dx,dy]) => dot(x+dx,y+dy,4,fill)).join('') + dot(x,y,3,'#FDE047');
const cup = (x: number, y: number, c: string) =>
  `<g transform="translate(${x} ${y})"><path d="M-7 0H5V10Q0 14 -6 10Z" fill="${c}" stroke="#F472B6"/><path d="M5 2Q14 1 6 8" fill="none" stroke="#F472B6" stroke-width="1.5"/></g>`;
const star = (x: number, y: number, c: string) =>
  `<path d="M0 -8L2 -3L8 -3L4 1L5 7L0 4L-5 7L-4 1L-8 -3L-2 -3Z" fill="${c}" transform="translate(${x} ${y})"/>`;
const frame = (x: number, y: number, fill: string) =>
  box(x,y,20,24,'#FFF7ED','#F59E0B',2)+box(x+3,y+3,14,18,fill,'#FFF',2)+star(x+10,y+11,'#FFF');
/** 43 号 H08：相框里挂了照片时，把照片快照（320×400）裁进相框里做缩略图；没挂就是原来的星星底图 */
const photoFrame = (x: number, y: number, fill: string, index: number, entry: { photo: string | null; label: string } | undefined) => {
  const inner = entry?.photo ? entry.photo.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '') : '';
  const picture = inner
    ? `<svg x="${x + 3}" y="${y + 3}" width="14" height="18" viewBox="0 0 320 400" preserveAspectRatio="xMidYMid slice" pointer-events="none">${inner}</svg>`
    : star(x+10,y+11,'#FFF');
  // 三个相框各自是一小块可点的格子（热区就是相框本身，互不重叠）
  return `<g class="photo-frame" data-photo-frame="${index}" tabindex="0" role="button" aria-label="${entry?.label ?? `Frame ${index + 1}`}">${box(x,y,20,24,'#FFF7ED','#F59E0B',2)+box(x+3,y+3,14,18,fill,'#FFF',2)}${picture}</g>`;
};
const bow = '<path d="M40 20Q23 18 27 10Q33 4 40 16Q47 4 53 10Q57 18 40 20Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.5"/>';
const cookie = (x: number, y: number) =>
  dot(x,y,9,'#FBBF24') + dot(x-3,y-3,1.7,'#92400E') + dot(x+4,y,1.7,'#92400E') + dot(x-1,y+4,1.7,'#92400E');

export const P2_FURNITURE_ART: Record<string, (o: FurnitureArtOptions) => string> = {
  rainbow_desk: () => box(9,47,8,30,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+box(62,47,8,30,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+rainbow+
    box(4,40,72,10,HOME_STYLE.pink.mid,HOME_STYLE.pink.stroke)+box(46,50,21,14,HOME_STYLE.pink.light,HOME_STYLE.pink.trim)+dot(56,57,2,HOME_STYLE.pink.stroke),
  // 原生 42×58：云朵靠背软垫椅（统一糖果绘本粉/蓝/暖蜜木，无拉伸变形）
  cloud_chair: ({ state }) => {
    const sitting = Boolean(state?.sitting);
    const seatFill = sitting ? HOME_STYLE.lavender.fill : HOME_STYLE.sky.fill;
    const seatStroke = sitting ? HOME_STYLE.lavender.stroke : HOME_STYLE.sky.stroke;
    return `${groundShadow(21, 55, 16, 3)}
      <path d="M11 40 L9 54 M31 40 L33 54" stroke="${HOME_STYLE.wood.deep}" stroke-width="5.2" stroke-linecap="round"/>
      <path d="M11 40 L9 54 M31 40 L33 54" stroke="${HOME_STYLE.wood.mid}" stroke-width="2.6" stroke-linecap="round"/>
      <line x1="11" y1="49" x2="31" y2="49" stroke="${HOME_STYLE.wood.mid}" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M7 29 Q2 23 8 17 Q9 8 17 10 Q21 3 27 9 Q35 7 35 16 Q41 22 35 29 Q32 34 21 34 Q10 34 7 29 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.trim}" stroke-width="2" stroke-linejoin="round"/>
      <circle cx="15" cy="14" r="3" fill="${HOME_STYLE.sky.soft}" opacity="0.9"/>
      <circle cx="24" cy="11" r="2.2" fill="${HOME_STYLE.sky.soft}" opacity="0.8"/>
      <circle cx="16.5" cy="21.5" r="1.4" fill="#6366F1"/>
      <circle cx="25.5" cy="21.5" r="1.4" fill="#6366F1"/>
      <ellipse cx="13.5" cy="24.2" rx="2.3" ry="1.3" fill="${HOME_STYLE.pink.fill}" opacity="0.85"/>
      <ellipse cx="28.5" cy="24.2" rx="2.3" ry="1.3" fill="${HOME_STYLE.pink.fill}" opacity="0.85"/>
      <path d="M19 24.5 Q21 26.8 23 24.5" fill="none" stroke="#6366F1" stroke-width="1.3" stroke-linecap="round"/>
      <rect x="5" y="32" width="32" height="11" rx="5.5" fill="${seatFill}" stroke="${seatStroke}" stroke-width="2"/>
      <line x1="10" y1="35" x2="32" y2="35" stroke="${HOME_STYLE.white}" stroke-width="1.8" stroke-linecap="round" opacity="0.72"/>
      ${sparkle4(21, 38.5, 2.8, HOME_STYLE.gold.fill)}`;
  },
  shell_lamp: ({state}) => (state?.on ? '<ellipse cx="40" cy="33" rx="37" ry="35" fill="#FEF3C7" opacity=".72"/>' : '')+
    box(36,40,8,33,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+`<ellipse cx="40" cy="73" rx="23" ry="5" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>`+
    `<path d="M29 48C-3 30 15 8 24 16Q31 1 40 13Q49 1 56 16C65 8 83 30 51 48Z" fill="${state?.on?HOME_STYLE.gold.light:HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>`+
    line('M23 20L34 44M40 16V45M57 20L46 44','#FFF',2)+dot(40,45,5,'#FFF'),
  candy_rug: () => `<ellipse cx="40" cy="41" rx="38" ry="34" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/><ellipse cx="40" cy="41" rx="33" ry="27" fill="${HOME_STYLE.pink.soft}" stroke="#FFF" stroke-width="3"/><path d="M29 36L15 25V57L30 46M51 36L65 25V57L50 46" fill="${HOME_STYLE.lavender.trim}"/><ellipse cx="40" cy="41" rx="15" ry="13" fill="${HOME_STYLE.gold.mid}"/>`+`<path d="M34 31Q29 41 35 51M46 31Q51 41 45 51" fill="none" stroke="#FFF" stroke-width="2"/>`,
  bunny_rack: () => box(35,20,10,54,HOME_STYLE.gold.mid,HOME_STYLE.gold.deep)+box(12,71,56,7,HOME_STYLE.wood.mid,HOME_STYLE.wood.deep)+
    line('M40 40L13 32M40 47L67 39',HOME_STYLE.gold.deep,6)+`<ellipse cx="32" cy="12" rx="5" ry="11" fill="${HOME_STYLE.pink.mid}"/><ellipse cx="48" cy="12" rx="5" ry="11" fill="${HOME_STYLE.pink.mid}"/>`+
    dot(40,23,13,HOME_STYLE.cream)+dot(35,22,1.6,'#5B2E48')+dot(45,22,1.6,'#5B2E48')+dot(40,26,2,HOME_STYLE.pink.trim),
  star_curtain: ({state}) => {
    // 43 号 H10：每件星星窗帘各自记 open（拉开 / 合上）。合上时两片帘子遮住窗；拉开时收在两侧、露出窗和落在地上的光
    const open = state?.open === true;
    const window = `<rect x="12" y="10" width="56" height="64" rx="6" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.fill}" stroke-width="2"/><path d="M40 10V74M12 42H68" stroke="#FFFFFF" stroke-width="2.5"/>`;
    const panels = open
      ? `<path d="M10 9H22Q19 35 16 44L20 74Q13 79 10 73Z" fill="${HOME_STYLE.lavender.trim}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/><path d="M70 9H58Q61 35 64 44L60 74Q67 79 70 73Z" fill="${HOME_STYLE.lavender.trim}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>`
        + star(16,26,HOME_STYLE.gold.fill)+star(64,31,HOME_STYLE.gold.fill)+line('M11 45H19M61 45H69',HOME_STYLE.pink.mid,4)
        + `<ellipse cx="40" cy="76" rx="30" ry="4" fill="${HOME_STYLE.gold.light}" opacity="0.62"/>`
      : `<path d="M10 9H38Q36 35 29 44L36 74Q19 79 10 73Z M70 9H42Q44 35 51 44L44 74Q61 79 70 73Z" fill="${HOME_STYLE.lavender.trim}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>`
        + star(23,26,HOME_STYLE.gold.fill)+star(57,31,HOME_STYLE.gold.fill)+star(22,60,'#FFF')+line('M11 45H29M51 45H69',HOME_STYLE.pink.mid,4);
    return line('M4 7H76',HOME_STYLE.lavender.mid,5)+dot(5,7,4,HOME_STYLE.gold.fill)+dot(75,7,4,HOME_STYLE.gold.fill)+window+panels;
  },
  vanity_stool: ({state}) => line('M20 37L14 73M60 37L66 73M20 61H60',HOME_STYLE.gold.deep,6)+
    `<ellipse cx="40" cy="${state?.sitting?31:26}" rx="32" ry="17" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="3"/>`+dot(40,25,4,'#FFF'),
  pink_fridge: ({state}) => box(9,4,62,71,HOME_STYLE.pink.mid,HOME_STYLE.pink.stroke,10)+box(15,73,10,5,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+box(55,73,10,5,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+
    (state?.open ? box(17,13,44,53,'#FFF',HOME_STYLE.pink.trim)+line('M18 35H60M18 53H60',HOME_STYLE.sky.fill)+cup(35,19,HOME_STYLE.pink.fill)+`<g transform="translate(45 46)">${berry}</g><path d="M58 14L76 8V70L58 65Z" fill="${HOME_STYLE.pink.trim}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>` :
      line('M10 31H70M52 18H62M52 39H62',HOME_STYLE.pink.stroke)+star(28,43,HOME_STYLE.gold.fill)),
  toy_phone: () => box(11,26,58,48,HOME_STYLE.lavender.mid,HOME_STYLE.lavender.stroke,11)+
    `<path d="M6 29Q4 12 20 10Q40 4 60 10Q76 12 74 29L60 34L53 23H27L20 34Z" fill="${HOME_STYLE.pink.trim}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>`+dot(40,48,14,'#FFF')+
    [0,1,2,3,4,5].map(i=>dot(40+10*Math.cos(i),48+10*Math.sin(i),2,HOME_STYLE.lavender.trim)).join(''),
  toy_kitchen: () => box(6,31,68,45,HOME_STYLE.mint.mid,HOME_STYLE.mint.stroke)+box(10,53,31,18,HOME_STYLE.mint.light,HOME_STYLE.mint.stroke)+box(47,48,22,23,HOME_STYLE.pink.mid,HOME_STYLE.pink.stroke)+
    box(6,23,68,16,HOME_STYLE.cream,HOME_STYLE.pink.mid)+dot(22,31,6,HOME_STYLE.pink.trim)+dot(40,31,6,HOME_STYLE.lavender.trim)+
    line('M62 25V14Q62 7 54 10L51 15',HOME_STYLE.sky.trim,3)+line('M15 47H35M52 54H64','#FFF',2),
  photo_wall: ({photoFrames}) => box(4,9,72,59,HOME_STYLE.pink.light,HOME_STYLE.pink.trim,9)
    +(photoFrames ? photoFrame(9,22,HOME_STYLE.gold.mid,0,photoFrames[0])+photoFrame(30,33,HOME_STYLE.lavender.mid,1,photoFrames[1])+photoFrame(51,16,HOME_STYLE.sky.mid,2,photoFrames[2])
      : frame(9,22,HOME_STYLE.gold.mid)+frame(30,33,HOME_STYLE.lavender.mid)+frame(51,16,HOME_STYLE.sky.mid)),
  butterfly_mobile: () => line('M12 14H68M22 15V35M57 15V48',HOME_STYLE.lavender.trim,3)+
    `<path d="M22 41C-6 19 0 54 17 44C2 60 18 65 22 48C26 65 42 60 27 44C44 54 50 19 22 41Z" fill="${HOME_STYLE.pink.trim}" stroke="${HOME_STYLE.pink.stroke}"/><path d="M57 56C34 35 39 67 52 61Q45 78 57 65Q69 78 62 61C75 67 80 35 57 56Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}"/>`,
  rainbow_window: () => box(5,5,70,66,HOME_STYLE.sky.light,HOME_STYLE.gold.mid,14)+
    `<g transform="translate(0 5)">${rainbow}</g><g transform="translate(9 36) scale(.45)">${cloud}</g><g transform="translate(40 36) scale(.45)">${cloud}</g>`+
    line('M40 6V68M7 51H73','#FFF',2.5),
  gift_box: ({state}) => box(10,32,60,43,HOME_STYLE.sky.mid,HOME_STYLE.sky.stroke,3)+box(34,33,12,41,HOME_STYLE.gold.fill,HOME_STYLE.gold.mid,2)+
    (state?.open?`${star(26,21,HOME_STYLE.pink.trim)}${star(52,16,HOME_STYLE.lavender.trim)}<g transform="translate(0 -12) rotate(-15 40 28)">${box(6,22,68,15,HOME_STYLE.sky.fill,HOME_STYLE.sky.stroke)}${bow}</g>`:box(6,22,68,15,HOME_STYLE.sky.fill,HOME_STYLE.sky.stroke)+bow),
  flower_light: ({state}) => (state?.on?dot(40,36,34,HOME_STYLE.gold.light):'')+line('M40 37Q40 66 60 65',HOME_STYLE.mint.stroke,5)+
    `<path d="M46 60Q60 44 70 54Q67 68 46 60Z" fill="${HOME_STYLE.mint.trim}"/>`+
    [[25,28],[39,18],[54,26],[52,43],[29,45]].map(([x,y])=>dot(x,y,13,state?.on?HOME_STYLE.gold.fill:HOME_STYLE.pink.mid)).join('')+dot(40,33,10,HOME_STYLE.cream),
  moon_sofa: ({state}) => box(11,64,10,13,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+box(59,64,10,13,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+
    `<path d="M7 55Q9 12 35 10Q34 28 57 31Q74 27 75 55Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>`+
    box(3,44,74,25,state?.sitting?HOME_STYLE.lavender.trim:HOME_STYLE.lavender.fill,HOME_STYLE.lavender.stroke,12)+star(24,31,HOME_STYLE.gold.fill)+star(56,52,'#FFF'),
  // 原生 40×29：小爪食盆
  paw_bowl: () => `${groundShadow(20, 26.5, 16, 2.8)}
    <path d="M5 10 H35 L32 24 Q20 28 8 24 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
    <ellipse cx="20" cy="10" rx="15" ry="5.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <ellipse cx="20" cy="10.2" rx="10.5" ry="3.2" fill="${HOME_STYLE.wood.mid}"/>
    <circle cx="15" cy="9.4" r="2.2" fill="${HOME_STYLE.wood.caramel}"/>
    <circle cx="20.5" cy="8.4" r="2.4" fill="${HOME_STYLE.wood.shade}"/>
    <circle cx="25" cy="10.2" r="2.1" fill="${HOME_STYLE.wood.caramel}"/>
    <circle cx="17.2" cy="19.2" r="1.4" fill="${HOME_STYLE.cream}"/>
    <circle cx="20" cy="17.4" r="1.4" fill="${HOME_STYLE.cream}"/>
    <circle cx="22.8" cy="19.2" r="1.4" fill="${HOME_STYLE.cream}"/>
    <ellipse cx="20" cy="21.8" rx="2.7" ry="2" fill="${HOME_STYLE.cream}"/>`,
  // 原生 42×48：宠物饮水台
  pet_fountain: () => `${groundShadow(21, 44.5, 17, 3.2)}
    <ellipse cx="21" cy="39" rx="16.5" ry="6.2" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.8"/>
    <ellipse cx="21" cy="37.6" rx="12.5" ry="3.8" fill="${HOME_STYLE.sky.light}"/>
    <path d="M16 37 L18 20 H24 L26 37 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.6" stroke-linejoin="round"/>
    <ellipse cx="21" cy="20" rx="6" ry="2.6" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.4"/>
    <path d="M21 19 Q14 8 10 21 M21 19 Q28 8 32 21" fill="none" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M21 19 V12" fill="none" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.4" stroke-linecap="round"/>
    ${petalBlossom(21, 10, 4.4, HOME_STYLE.white, HOME_STYLE.sky.trim, HOME_STYLE.gold.fill)}
    <circle cx="11.5" cy="27" r="1.6" fill="${HOME_STYLE.sky.mid}"/>
    <circle cx="30.5" cy="29" r="1.6" fill="${HOME_STYLE.sky.mid}"/>`,
  // 原生 40×43：毛线球篮
  yarn_basket: () => `${groundShadow(20, 40, 15, 3)}
    <circle cx="13" cy="18" r="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6"/>
    <circle cx="27" cy="20" r="7.5" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.6"/>
    <circle cx="20.5" cy="12" r="8.5" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6"/>
    <path d="M8 17 Q14 14 18 20 M16 10 Q22 8 27 14 M22 18 Q28 16 32 22" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.3" stroke-linecap="round" opacity="0.8"/>
    <path d="M4 22 H36 L32 39 Q20 42 8 39 Z" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8" stroke-linejoin="round"/>
    <rect x="3" y="20" width="34" height="5" rx="2.5" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.6"/>
    <path d="M8 30 H32 M10 35 H30 M13 25 L15 39 M20 25 V40 M27 25 L25 39" fill="none" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3" stroke-linecap="round"/>
    ${heartMotif(20, 31.5, 3.2, HOME_STYLE.pink.mid)}`,
  // 原生 80×108：猫爬架
  cat_tree: () => `${groundShadow(40, 103.5, 34, 4.5)}
    <rect x="6" y="94" width="68" height="10" rx="5" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
    <rect x="34" y="34" width="12" height="60" rx="3" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8"/>
    <path d="M35 44 H45 M35 53 H45 M35 62 H45 M35 71 H45 M35 80 H45 M35 88 H45" stroke="${HOME_STYLE.cream}" stroke-width="1.8" stroke-linecap="round"/>
    <rect x="10" y="66" width="28" height="9" rx="4.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <rect x="40" y="50" width="33" height="9" rx="4.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
    <path d="M18 35 V14 Q18 9 23 11 L30 16 H50 L57 11 Q62 9 62 14 V35 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" stroke-linejoin="round"/>
    <rect x="20" y="29" width="40" height="7" rx="3.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
    <circle cx="34.5" cy="23" r="1.6" fill="${HOME_STYLE.lavender.stroke}"/>
    <circle cx="45.5" cy="23" r="1.6" fill="${HOME_STYLE.lavender.stroke}"/>
    ${sparkle4(40, 26, 3.2, HOME_STYLE.gold.fill)}
    <path d="M22 75 V84" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.5" stroke-linecap="round"/>
    <circle cx="22" cy="86" r="4" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.3"/>`,
  // 原生 80×77：兔兔滑梯
  bunny_slide: () => `${groundShadow(40, 72.5, 34, 4.5)}
    <path d="M12 71 L19 26 H31 L27 71" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="5.6" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M12 71 L19 26 H31 L27 71" fill="none" stroke="${HOME_STYLE.lavender.mid}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M16 40 H29 M15 51 H28 M14 62 H27" stroke="${HOME_STYLE.gold.mid}" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="21" cy="14" rx="4.5" ry="10" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7" transform="rotate(-10 21 14)"/>
    <ellipse cx="32" cy="14" rx="4.5" ry="10" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7" transform="rotate(8 32 14)"/>
    <ellipse cx="21" cy="14" rx="2" ry="6" fill="${HOME_STYLE.pink.mid}" transform="rotate(-10 21 14)"/>
    <ellipse cx="32" cy="14" rx="2" ry="6" fill="${HOME_STYLE.pink.mid}" transform="rotate(8 32 14)"/>
    <path d="M27 25 H38 C43 44 57 54 73 61 Q77 63 75 69 Q73 73 68 71 C49 65 34 52 27 25 Z" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2" stroke-linejoin="round"/>
    <path d="M31 28 C37 46 51 57 70 64" fill="none" stroke="${HOME_STYLE.cream}" stroke-width="2.4" stroke-linecap="round" opacity="0.72"/>
    ${sparkle4(48, 52, 3.8, HOME_STYLE.gold.fill)}`,
  // 原生 84×58：电视柜（取消 scale(1 .76) 压缩与暗蓝橙，统一为奶油蜜木柜 + 薰衣草圆角电视）
  tv_console: () => `${groundShadow(42, 55.5, 36, 3.2)}
    <rect x="13" y="51" width="7" height="5.5" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.5"/>
    <rect x="64" y="51" width="7" height="5.5" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.5"/>
    <rect x="6" y="34" width="72" height="19" rx="6" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2"/>
    <rect x="5" y="32.5" width="74" height="4.5" rx="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
    <rect x="11" y="39" width="28" height="10.5" rx="3" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.3"/>
    <rect x="45" y="39" width="28" height="10.5" rx="3" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.3"/>
    ${pastelKnob(25, 44.3, 2.2)}${pastelKnob(59, 44.3, 2.2)}
    <rect x="60" y="30" width="12" height="3.6" rx="1.8" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3"/>
    <circle cx="63.5" cy="31.8" r="0.9" fill="${HOME_STYLE.pink.trim}"/>
    <circle cx="67.5" cy="31.8" r="0.9" fill="${HOME_STYLE.gold.trim}"/>
    <path d="M35 33 L37 28 H47 L49 33 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
    <g data-tv-screen="true" aria-label="Television 电视机">
      <rect x="14" y="2" width="56" height="29" rx="8" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.1"/>
      <rect x="18" y="6" width="48" height="20.5" rx="5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.3"/>
      <path d="M22 22 Q28 16 36 20 Q43 14 54 18 Q59 17 63 22 V25 H22 Z" fill="${HOME_STYLE.sky.light}" opacity="0.72"/>
      ${glassSheen(23, 9, 32, 23, 2.6, 0.72)}
      ${glassSheen(30, 9, 36, 17, 1.8, 0.56)}
      ${sparkle4(55, 13, 3.2, HOME_STYLE.white, 0.9)}
      <circle cx="61" cy="28.6" r="1.4" fill="${HOME_STYLE.pink.trim}"/>
    </g>`,
  // 原生 36×86：落地灯（呼应卧室台灯：暖金灯柱 + 奶油黄梯形灯罩 + 粉红四角星 + 心形拉绳）
  floor_lamp: ({ state }) => `${state?.on ? `<circle cx="18" cy="23" r="17" fill="rgba(254,240,138,0.44)"/><circle cx="18" cy="23" r="12" fill="rgba(254,249,195,0.52)"/>` : ''}
    ${groundShadow(18, 82.5, 12, 3)}
    <ellipse cx="18" cy="80" rx="11" ry="3.8" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.8"/>
    <rect x="15.8" y="34" width="4.4" height="46" rx="2.2" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
    <line x1="23.5" y1="36" x2="23.5" y2="47" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4" stroke-linecap="round"/>
    ${heartMotif(23.5, 49.2, 2.6, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
    <path d="M6.5 36 L11 10 Q18 7.5 25 10 L29.5 36 Q18 39 6.5 36 Z" fill="${state?.on ? HOME_STYLE.gold.light : HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2" stroke-linejoin="round"/>
    <line x1="12.5" y1="13" x2="9.8" y2="32.5" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.62"/>
    ${sparkle4(18, 23, 5.2, HOME_STYLE.pink.trim)}`,
  // 原生 38×32：狗狗玩具篮
  dog_toy_basket: () => `${groundShadow(19, 29.5, 15, 2.5)}
    <circle cx="13" cy="11" r="6.5" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.5"/>
    <path d="M8.5 11 Q13 15 17.5 11" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round"/>
    <g transform="rotate(-24 26 11)">
      <rect x="20" y="9" width="12" height="4" rx="2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
      <circle cx="20" cy="9" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="20" cy="13" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="32" cy="9" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="32" cy="13" r="2.2" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
    </g>
    <path d="M4 15 H34 L31 28 Q19 31 7 28 Z" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.7" stroke-linejoin="round"/>
    <rect x="3" y="13.5" width="32" height="4.5" rx="2.2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.5"/>
    <line x1="7" y1="22.5" x2="31" y2="22.5" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
    ${sparkle4(19, 23, 2.8, HOME_STYLE.gold.fill)}`,
  // 原生 70×32：鸭鸭草窝
  duck_nest: () => `${groundShadow(35, 29, 31, 3.2)}
    <ellipse cx="35" cy="18" rx="31" ry="12" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2"/>
    <ellipse cx="35" cy="14" rx="23" ry="8" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.6"/>
    <path d="M12 20 Q20 26 29 22 M39 24 Q49 26 58 20 M19 15 Q35 20 51 15" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4" stroke-linecap="round" opacity="0.55"/>
    <path d="M13 13 L18 5 M19 11 L25 4 M52 11 L57 5" fill="none" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2" stroke-linecap="round"/>
    ${heartMotif(35, 14.5, 3, HOME_STYLE.pink.mid)}`,
  // 原生 80×33：狗狗软垫
  dog_cushion: () => `${groundShadow(40, 29.5, 35, 3.4)}
    <path d="M10 14 Q4 14 5 21 Q4 29 14 30 H66 Q76 29 75 21 Q76 14 70 14 Q64 7 56 12 H24 Q16 7 10 14 Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2" stroke-linejoin="round"/>
    <ellipse cx="40" cy="20" rx="26" ry="7.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.mid}" stroke-width="1.4"/>
    <circle cx="35.5" cy="18.5" r="1.8" fill="${HOME_STYLE.pink.mid}"/>
    <circle cx="40" cy="16.5" r="1.9" fill="${HOME_STYLE.pink.mid}"/>
    <circle cx="44.5" cy="18.5" r="1.8" fill="${HOME_STYLE.pink.mid}"/>
    <ellipse cx="40" cy="22" rx="3.8" ry="2.6" fill="${HOME_STYLE.pink.mid}"/>`,
  // 80×80 草图坐标：宠物小镜子
  pet_mirror: () => `${box(34,51,12,23,HOME_STYLE.lavender.trim,HOME_STYLE.lavender.stroke)+box(16,70,48,7,HOME_STYLE.lavender.mid,HOME_STYLE.lavender.stroke)+
    `<path d="M13 40Q4 31 14 24Q7 14 19 10Q23 3 34 10Q42 0 50 10Q65 5 67 19Q79 25 68 39Q66 56 40 57Q17 56 13 40Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>`+
    `<ellipse cx="40" cy="34" rx="20" ry="15" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.mid}" stroke-width="2"/>` + mirrorGlass(40, 34, 19, 14, 77) + line('M29 36L39 26M38 40L48 30','#FFF',2)}`,
  // 原生 80×52：玩具隧道
  toy_tunnel: () => `${groundShadow(40, 48.5, 35, 3.5)}
    <path d="M22 10 H58 C73 10 76 46 66 47 H18 C7 46 8 10 22 10 Z" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2.1" stroke-linejoin="round"/>
    <path d="M37 10 C47 18 47 38 40 47 M51 11 C61 19 61 38 54 47" fill="none" stroke="${HOME_STYLE.gold.fill}" stroke-width="3.2" stroke-linecap="round"/>
    <ellipse cx="22" cy="29" rx="13" ry="18" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2"/>
    <ellipse cx="22" cy="29" rx="9" ry="13.5" fill="#7AC5B8" stroke="${HOME_STYLE.mint.soft}" stroke-width="1.4"/>
    ${sparkle4(48, 22, 3.4, HOME_STYLE.white, 0.85)}`,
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
  balloon_stand: () => line('M40 70L22 26M40 70L46 27M40 70L62 41',HOME_STYLE.lavender.trim,2)+
    `<ellipse cx="20" cy="21" rx="15" ry="17" fill="${HOME_STYLE.pink.trim}"/><ellipse cx="44" cy="18" rx="15" ry="16" fill="${HOME_STYLE.sky.trim}"/><ellipse cx="61" cy="36" rx="14" ry="16" fill="${HOME_STYLE.gold.mid}"/>`+
    line('M15 13L12 19M39 10L37 16M56 29L53 34','#FFF',2)+box(25,71,31,6,HOME_STYLE.lavender.mid,HOME_STYLE.lavender.stroke),
  bouquet_rack: ({state}) => box(8,48,64,25,HOME_STYLE.wood.mid,HOME_STYLE.wood.deep)+line('M14 53H65M14 65H65',HOME_STYLE.cream,2)+
    [19,40,61].map((x,i) => {
      const y= i%2 ? 19 : 29;
      return line(`M${x} 47V${y}`,HOME_STYLE.mint.stroke,4)+(state?.bloom?blossom(x,y,[HOME_STYLE.pink.trim,HOME_STYLE.lavender.trim,HOME_STYLE.sky.trim][i]):dot(x,y,5,HOME_STYLE.pink.mid));
    }).join(''),
};
