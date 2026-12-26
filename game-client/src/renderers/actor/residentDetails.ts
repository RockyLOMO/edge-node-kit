import type { ResidentStyle } from '../../core/actor/residentStyle';
import { bowMark, flowerMark, starMark } from './clothingArt';

const tint = {
  silver: ['#AC9288','#775C59','#E9E0DE'],
  snow: ['#FFF9F3','#ADA6BA','#D8D7E7'],
  copper: ['#C86139','#743C35','#F5AC72'],
  chestnut: ['#853F35','#56243C','#C9684D'],
  split: ['#71BCF4','#705496','#FF97BE'],
} as const;

/** 左右双色发束与挑染使用角色自己的 SVG 作用域。 */
export function residentHair(detail: ResidentStyle['hair'], uid: string) {
  if (!detail || !Object.hasOwn(tint, detail)) return;
  const [primary,shade,accent] = tint[detail];
  const split = detail === 'split';
  const id = 'streak_' + uid;
  return { paint:`url(#${id})`, shade,
    defs:`<linearGradient id="${id}"><stop stop-color="${primary}"/><stop offset="${split ? '.47' : '.52'}" stop-color="${primary}"/><stop offset="${split ? '.53' : '.88'}" stop-color="${accent}"/></linearGradient>` };
}

type Direction = 'front' | 'back' | 'side';

/** 各视向与头、胸共用现有 320 × 400 骨架。侧向输入在角色出口统一镜像。 */
export function residentHead(style: ResidentStyle | undefined, view: Direction, coverHair: boolean): string {
  if (!style) return '';
  const side = view === 'side', back = view === 'back';
  const art:string[] = [];
  const face = style.face;
  if (!back) {
    if (face === 'oval' || face === 'square' || face === 'round' || face === 'half-moon') {
      const frame = face === 'half-moon' ? '#7A4A35' : face === 'oval' ? '#894B82' : '#373659';
      const lens = face === 'square' ? '<rect x="-20" y="-16" width="40" height="33" rx="7"/>'
        : face === 'half-moon' ? '<path d="M-18 3H18Q17 20 0 20Q-16 20-18 3Z"/>'
        : `<ellipse rx="19" ry="${face === 'round' ? 19 : 15}"/>`;
      const pair = (side ? [186] : [134,186]).map(x=>`<g transform="translate(${x} 149)">${lens}<path d="M-12 7l5 4" stroke="#fff" stroke-width="2"/></g>`);
      art.push(`<g fill="#B2E7FA" fill-opacity=".13" stroke="${frame}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="${side ? 'M137 149L167 151' : 'M105 148L115 151M153 151Q160 146 167 151M205 151L215 148'}" fill="none"/>${pair.join('')}</g>`);
    }
    if (face === 'freckles') for (const x of side ? [171] : [122,198]) art.push(`<path d="M${x-5} 164h.1m5-3h.1m5 4h.1" stroke="#AF624F" stroke-width="3.5" stroke-linecap="round"/>`);
    if (face === 'brows' || face === 'temples') art.push(`<path d="${side?'':'M119 133Q132 126 145 132'}M174 132Q187 126 201 134" stroke="${face==='temples'?'#665E6E':'#382537'}" stroke-width="5" stroke-linecap="round" fill="none"/>`);
    if (face === 'temples') art.push(`<path d="${side?'M111 119Q144 114 136 149Q116 140 111 119Z':'M103 115Q121 122 109 149Q99 141 103 115ZM217 115Q199 122 211 149Q221 141 217 115Z'}" fill="#D8D2DA" stroke="#8F8397" stroke-width="1.5"/>`);
  }
  const x = side ? 122 : back ? 200 : 115;
  const y = side ? 105 : 100;
  if (!coverHair) switch (style.accessory) {
    case 'bow':art.push(bowMark(side ? 116 : 160,76,60,'#FE719B','#8D416A','#FFF1A1'));break;
    case 'berry':art.push(bowMark(x,y,40,'#EF4863','#A04152','#FFF1A1'),flowerMark(x+5,y-6,5,'#74CE8B','#FFF6BC'));break;
    case 'petal':art.push(flowerMark(x,y,12,'#FF82AE','#FFD44B'));break;
    case 'cornflower':art.push(flowerMark(x,y,11,'#68C9ED','#FFF9D1'));break;
    case 'star':art.push(starMark(x,y,14,'#FDD05C','#FFF9D1'));break;
    case 'leaf':art.push(`<g transform="translate(${x} ${y})" stroke="#347754" stroke-width="2"><path d="M0 4Q-18 2-17-14Q0-14 0 4Q18 1 17-14Q1-13 0 4Z" fill="#96D979"/><circle r="4" fill="#FCE895"/></g>`);break;
    case 'scissors':art.push(`<g transform="translate(${x} ${y}) rotate(25)" stroke-linecap="round"><path d="M-7 6L10-14M7 6L-10-14" stroke="#F5EDD8" stroke-width="4.2"/><g fill="none" stroke="#FA82AF" stroke-width="4"><circle cx="-8" cy="8" r="5"/><circle cx="8" cy="8" r="5"/></g></g>`);break;
    case 'button':art.push(`<g transform="translate(${x} ${y})"><circle r="13" fill="#FFDA4A" stroke="#FFF7C8" stroke-width="3"/><path d="M-3-3L3 3M3-3L-3 3" stroke="#B0574F" stroke-width="3" stroke-linecap="round"/></g>`);break;
    case 'visor':art.push(`<path d="M100 107Q157 85 216 104L215 117Q158 99 104 118Z" fill="#FF8D37" stroke="#FFEDB6" stroke-width="2"/>${back?'':`<path d="M${side ? 162 : 104} 114Q187 96 216 113Q${side ? 271 : 186} 131 ${side ? 221 : 134} 125Z" fill="#FFB053" stroke="#B85840" stroke-width="2"/>`}`);break;
    case 'brim':art.push('<path d="M109 91Q117 49 155 52Q202 49 210 93Z" fill="#FAD38D" stroke="#9A6843" stroke-width="3"/><path d="M110 81Q159 88 208 80L211 96H106Z" fill="#499B99"/><path d="M85 104Q90 86 158 91Q232 86 236 108Q228 121 197 109Q151 100 114 111Q91 119 85 104" fill="#FFE5A9" stroke="#A16B49" stroke-width="3"/>');break;
    case 'gingham':case 'checks':art.push(`<path d="M105 120C106 60 210 53 214 119" stroke="${style.accessory==='gingham'?'#ED678C':'#9C3939'}" stroke-width="13" fill="none"/><path d="M105 120C106 60 210 53 214 119" stroke="#FFF4C9" stroke-width="7" stroke-dasharray="7 8" fill="none"/>`);break;
  }
  if (style.accessory==='pearl'||style.accessory==='diamond') for (const ear of side ? [134] : [104,216]) {
    art.push(`<g transform="translate(${ear} 163)" stroke="#965749" stroke-width="1.7">${style.accessory==='pearl'?'<circle r="5" fill="#FFFCED"/>':'<path d="M0-5L7 4 0 13-7 4Z" fill="#80E8DA"/>'}</g>`);
  }
  return art.length ? `<g class="resident-head-detail">${art.join('')}</g>` : '';
}

export function residentNeck(style: ResidentStyle | undefined, view: Direction) {
  if (!style) return '';
  const side = view === 'side', back = view === 'back';
  const x = side ? 182 : 160;
  switch (style.accessory) {
    case 'tie': return back ? '' : bowMark(x,208,30,'#63274C','#FFF1B8','#FFC588');
    case 'kite':case 'scarf':case 'wheat': {
      const color = style.accessory==='kite'?'#F26858':style.accessory==='scarf'?'#C44D93':'#ECB05B';
      return `<path d="M138 195Q159 205 182 195L185 205Q159 216 135 205Z" stroke="#FFFCE4" stroke-width="2" fill="${color}"/>${back ? '' : `<path d="M${x} 204l-13 25 10-3 6 7 2-24 9 18 8-8-14-16Z" fill="${color}" stroke="#FFFCE4" stroke-width="2"/>`}`;
    }
    default: return '';
  }
}
