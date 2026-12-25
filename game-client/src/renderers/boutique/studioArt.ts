import { FASHION_COLORS, type FashionDesign } from '../../../../shared/actor/fashionDesign';
import type { Content } from '../../core/content';
import type { Look } from '../../core/types';
import { designItem } from '../../core/interaction/fashionPieces';
import { trialLook } from '../../core/interaction/tryOn';
import { gridCell, PEDAL, SEWING_PANELS, type StudioStep } from '../../core/interaction/fashionSteps';
import { polylinePath } from '../../core/scene/navigation/roadGeometry';
import { renderCharacterSVG } from '../actor/character';
import { bowMark, fabricMark, fabricPaint, fashionEdge, fashionOrnament, flowerMark, starMark } from '../actor/clothingArt';
import { svgUid } from '../uid';

const ink = '#8b4e52', honey = '#e8aa51', paper = '#fffae8';
const ns = 'http://www.w3.org/2000/svg';
const line = (d: string, color: string, w: number, extra = '') =>
  `<path d="${d}" stroke="${color}" stroke-width="${w}" fill="none" stroke-linecap="round" stroke-linejoin="round" ${extra}/>`;
const marks = (n: number, draw: (i: number) => string) => Array.from({ length: n }, (_,i)=>draw(i)).join('');
const tag = (x:number,y:number,w:number,h:number,r:number,fill:string,stroke='none',thick=2) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${thick}"/>`;
const at = (x:number,y:number,body:string,angle=0) => `<g transform="translate(${x} ${y}) rotate(${angle})">${body}</g>`;
const spool = (color: string) =>
  tag(-22,-28,44,57,6,'#eeb772',ink,2.6) + tag(-17,-22,34,44,5,color,ink) +
  marks(6,i=>line(`M-14 ${-16+i*6}l28 4`,'#fff',2,'opacity=".45"')) +
  tag(-20,-30,40,7,3,'#fff1bf',ink) + tag(-20,23,40,7,3,'#ffe3a7',ink);
const swatch = (fill:string,w=470,h=322) =>
  tag(-w/2+5,-h/2+8,w,h,12,'#9d665232') + tag(-w/2,-h/2,w,h,12,fill,ink,3) +
  `<rect x="${-w/2+8}" y="${-h/2+8}" width="${w-16}" height="${h-16}" rx="7" fill="none" stroke="#fffdf1" stroke-dasharray="6 5" stroke-width="2"/>`;

export function studioBench(): string {
  const uid = svgUid();
  return `<svg xmlns="${ns}" viewBox="0 0 1180 820" aria-hidden="true" class="studio-scene">
    <defs>
      <linearGradient id="wood${uid}" x2=".18" y2="1"><stop stop-color="#f9d5a1"/><stop offset="1" stop-color="#e3a66e"/></linearGradient>
      <pattern id="mat${uid}" width="32" height="32" patternUnits="userSpaceOnUse">
        ${tag(0,0,32,32,0,'#a1dcca')}${line('M0 32V0H32','#ecfff5',2)}<circle cx="16" cy="16" r="1.4" fill="#d5fff2"/>
      </pattern>
    </defs>
    ${tag(0,0,1180,820,0,`url(#wood${uid})`)}
    ${marks(10,i=>at(0,i*87, line('M0 2H1180','#c58257',2) + line('M0 5H1180','#ffe3b8',4)
      + line(`M0 34Q${165+i*26} 3 579 44T1180 29M0 59Q270 73 590 55T1180 62`,'#ae613a',1.5,'opacity=".2"')))}
    ${tag(268,116,644,569,28,'#8f433c33')}${tag(266,108,644,568,28,'#4e9587','#47756b',3)}
    ${tag(266,102,644,568,28,`url(#mat${uid})`,'#528b77',3)}
    ${tag(280,116,616,540,17,'none','#f5ffe6',3)}
    ${marks(27,i=>line(`M${300+i*22} 119v${i%5===0?17:9}`,'#457f70',2))}
    ${marks(23,i=>line(`M281 ${146+i*22}h${i%5===0?17:9}`,'#457f70',2))}
    ${at(764,133,spool('#ee7798'),72)}${at(817,154,spool('#797ac7'),49)}
    ${line('M799 164C721 137 714 198 750 184Q782 169 732 159C660 128 650 195 590 151','#71649e',2.6)}
    ${at(365,153,tag(-53,-20,102,38,15,'#f28293',ink,2.4)+marks(5,i=>at(-32+i*15,-5,line('M0 0V-26','#777586',2)+`<circle cy="-26" r="5" fill="${['#fff','#ffcc61','#bacdf2','#fff','#f7927e'][i]}" stroke="${ink}"/>`,i*12-20))+flowerMark(24,3,8,paper,honey),-7)}
    <path d="M308 635Q405 596 507 629T720 630Q780 609 859 606" stroke="#965730" opacity=".2" stroke-width="24" fill="none"/>
    ${line('M303 628Q405 589 507 622T720 623Q780 602 859 599','#ffe399',24)}
    ${marks(23,i=>line(`M${312+i*23} ${619-Math.sin(i/3.3)*14}l1 ${i%3===0?14:8}`,'#b8833b',2))}
    <g data-studio-board=""></g><g data-studio-focus=""></g>
  </svg>`;
}

/** A local read-only item lookup lets practice use the full rig without adding any item to inventory. */
export function onDressForm(design: FashionDesign, look: Look, content: Content, back = false): string {
  const item = designItem(design);
  const temporary = Object.create(content) as Content;
  temporary.item = id => id === item.id ? item : content.item(id);
  const wearing = trialLook(look, item);
  if (item.slot !== 'outerwear') wearing.outfit.outerwear = 'outerwear_none';
  const figure = renderCharacterSVG(wearing,temporary,{ facing: back ? 'up' : 'down', pose: 'stand', expression: 'happy' });
  return `<ellipse cx="590" cy="572" rx="160" ry="27" fill="#497966" opacity=".25"/>
    <ellipse cx="590" cy="561" rx="156" ry="27" fill="#fff4dc" stroke="#bf7e63" stroke-width="3"/>
    <svg viewBox="0 0 320 400" x="411" y="143" width="358" height="459">${figure.replace(/^<svg[^>]*>/,'').replace(/<\/svg>\s*$/,'')}</svg>`;
}

/** Completed panels move to the tray in cutting order, using the actual sampled perimeter. */
export function cutTray(steps:readonly StudioStep[], d:FashionDesign) {
  const cards = steps.filter(s=>s.action==='cut');
  const paint = fabricPaint(d,FASHION_COLORS[d.colorIndex],svgUid());
  return `<svg viewBox="0 0 208 94" class="studio-cut-tray" aria-hidden="true"><defs>${paint.defs}</defs>
    ${cards.map((step,i)=>`<g data-finished-panel="${step.panel}" transform="translate(${40+i*43} 44) rotate(${-9+i*6}) scale(.165) translate(-590 -394)">
      <path d="${polylinePath(step.path,true)}" fill="${paint.fill}" stroke="${ink}" stroke-width="10"/>
    </g>`).join('')}</svg>`;
}

function machine() {
  return `<path d="M471 180Q470 159 499 159H749Q801 159 807 203L828 430Q831 462 792 462H688L684 305Q682 279 654 279H618Q587 279 584 306L581 342H477Z" fill="#FFF1DC" stroke="${ink}" stroke-width="5"/>
    ${tag(473,169,320,64,22,'#fba8af')}${line('M493 178H746','#ffe7d9',7)}
    ${at(692,144,spool('#ee778c'),-90)}
    ${line('M659 139L522 178V328','#c94870',3)}
    ${tag(488,246,82,102,13,'#fff7eb',ink,3)}
    ${tag(508,331,34,27,5,'#a0b8bb','#6b6769',3)}
    <g data-studio-needle="">${line('M527 347V382','#535362',4)}${line('M525 348V380','#e1f7fc',1.5)}</g>
    ${line('M552 348V376H502','#645261',11)}${line('M552 348V374H502','#c8dbdf',6)}
    ${at(745,264,`<circle r="35" stroke="${ink}" stroke-width="3" fill="${paper}"/>${marks(10,i=>at(0,0,line('M0-25V-30',ink,2),36*i))}${line('M0 0L8-16',ink,5)}<circle r="6" fill="${honey}"/>`)}
    ${tag(709,330,74,47,12,'#83ceb9',ink,3)}${flowerMark(746,352,15,'#fff',honey)}
    ${line('M820 420C925 527 802 471 785 553','#695567',5)}
    ${at(PEDAL.x,PEDAL.y,tag(-70,-44,140,96,19,'#7c5661',ink,3)+tag(-70,-51,140,91,19,'#feafb8',ink,3)+marks(6,i=>line(`M${i*18-45} -30v46`,'#c06073',6))+starMark(0,-7,15,paper,ink))}`;
}

function clothBoard(step: StudioStep, paint: string, color: string, sequence: readonly StudioStep[]): string {
  if (step.action === 'sew') {
    return tag(319,336,526,208,26,'#82504555') + tag(316,324,526,210,26,paper,ink,4) +
      tag(434,346,204,135,16,'#c3c6ca','#74656a')+ `<g data-studio-feed="">` +
      SEWING_PANELS.map(p=>at(p.x,p.y,swatch(paint,p.width,p.height),p.angle)).join('') +
      line('M527 364V518','#a65b56',2.6,'stroke-dasharray="6 5"') +
      `<path data-studio-trace="" fill="none" stroke="#fff5ca" stroke-width="5.5" stroke-linecap="round" stroke-dasharray="6 6"/></g>` + machine();
  }
  if (step.action === 'cut') {
    const d = polylinePath(step.path,true);
    return at(590,395,swatch(paint,520,395)) + `<g data-studio-panel=""><path d="${d}" fill="#fffde0" fill-opacity=".76" stroke="#fffdf1" stroke-width="8"/>${line(d,ink,3,'stroke-dasharray="9 8"')}</g>`;
  }
  if (step.action === 'cloth') {
    // The paper under the swatch is the first real panel of the selected pattern.
    const first = sequence.find(s=>s.action==='cut')!;
    const outline = polylinePath(first.path,true);
    return at(590,383,swatch('#fffbeb',456,291),-4) + at(590,380,swatch(paper,456,291),1) +
      `<g transform="translate(590 383) scale(.68) translate(-590 -394)">
        <path data-studio-paper="${first.panel}" d="${outline}" fill="${color}" fill-opacity=".33" stroke="${ink}" stroke-width="4" stroke-dasharray="9 9"/>
      </g>` + at(590,383,line('M0-32V60M-9-20L0-32L9-20M-9 48L0 60L9 48','#b86d72',3));
  }
  if (step.action === 'snap') return at(590,380,bowMark(0,0,300,paint,ink,paper));
  if (step.action === 'fold') return at(590,370,swatch(paint,370,183))+line('M590 284V460',paper,5,'stroke-dasharray="9 7"')+
    (step.index ? `<path d="M404 278L590 370 404 462Z" fill="${color}" stroke="${ink}" stroke-width="3"/>` : '');
  if (step.action === 'edge' || step.action === 'pin') return at(590,389,swatch(paint,464,302)) +
    line(polylinePath(step.path),ink,3,'stroke-dasharray="6 7"');
  return at(590,388,swatch(step.action==='print' ? color : paint));
}

export function workSurface(step: StudioStep, d: FashionDesign, sequence: readonly StudioStep[]): string {
  const color = FASHION_COLORS[d.colorIndex];
  const paint = fabricPaint(d,color,svgUid());
  let result = `<defs>${paint.defs}</defs>` + clothBoard(step,paint.fill,color,sequence);
  const grid = step.grid;
  if (grid) result += marks(grid.rows*grid.cols, i => {
    const { x, y } = gridCell(grid,i);
    const w = grid.width/grid.cols, h = grid.height/grid.rows;
    const folded = line(`M${x-w*.36} ${y+h*.24}q${w*.24} -6 ${w*.38} -20t${w*.34} -14`,'#58264f',5,'opacity=".2"') +
      line(`M${x-w*.36} ${y+h*.24+5}q${w*.24} -6 ${w*.38} -20t${w*.34} -14`,'#fff',3,'opacity=".63"');
    return `<g data-studio-cell="${i}" visibility="${step.action==='iron'?'visible':'hidden'}">${step.action==='iron'?folded:tag(x-w/2,y-h/2,w,h,1,paint.fill)}</g>`;
  });
  if (step.action === 'pin') result += at(590,380,`<circle r="31" fill="none" stroke="${ink}" stroke-width="4" stroke-dasharray="6 5"/>`);
  if (step.action === 'edge') {
    result += at(590,380,`<g transform="scale(3)">${fashionOrnament(d)}</g>`);
    result += `<g data-studio-trim="" opacity=".42">${fashionEdge(d.edge,394,477,392,33)}</g>`;
  }
  if (step.action === 'sew') return result;
  if (step.action === 'fold' || step.action === 'flip') result += line(polylinePath(step.path),paper,5,'stroke-dasharray="8 8"');
  return result + `<path data-studio-trace="" fill="none" stroke="#197857" stroke-linecap="round" stroke-linejoin="round" stroke-width="5"/>`;
}

export function guideSpot() {
  return `<g data-studio-spot=""><circle r="23" fill="#ffe089" stroke="#fffdf2" stroke-width="4"/>${starMark(0,0,15,'#c77a31',paper)}</g>`;
}

export function toolArt(step: StudioStep, d: FashionDesign): string {
  const color = FASHION_COLORS[d.colorIndex];
  switch (step.action) {
    case 'cloth': {
      const sample = fabricPaint({...d,pattern:0},color,svgUid());
      return `<defs>${sample.defs}</defs>` + swatch(sample.fill,112,82);
    }
    case 'print': return line('M-61 0H64V29H0V76','#5b606d',7)+tag(-56,-19,112,38,14,'#fff2d6',ink,3)+
      tag(-45,-19,90,38,9,color,ink)+marks(3,i=>at(-23+i*23,0,fabricMark(d.pattern)))+tag(-12,43,24,60,10,'#ee7c8b',ink);
    case 'cut': return `<g data-studio-blades=""><path d="M0 0L48 74L87 111L95 103L59 62Z" fill="#c7dbe3" stroke="#69717b" stroke-width="3"/>
      <path d="M0 0L67 52L103 78L97 90L54 63Z" fill="#e9f6ff" stroke="#69717b" stroke-width="3"/>
      <g stroke="${ink}" stroke-width="20" fill="none"><ellipse cx="106" cy="84" rx="24" ry="17"/><ellipse cx="75" cy="114" rx="18" ry="22"/></g>
      <g stroke="#ff90a2" stroke-width="13" fill="none"><ellipse cx="106" cy="84" rx="24" ry="17"/><ellipse cx="75" cy="114" rx="18" ry="22"/></g>
      <circle cx="58" cy="63" r="9" fill="${honey}" stroke="${ink}" stroke-width="2"/>${line('M55 63H62',ink,2)}</g>`;
    case 'iron': return `<path d="M-83 21Q-37-79 28-61Q64-31 74 30H-84Z" fill="#97b4b7" stroke="#65666c" stroke-width="4"/>
      <path d="M-83 11Q-37-89 28-71Q64-41 74 20H-84Z" fill="#fa98a2" stroke="${ink}" stroke-width="4"/>
      ${line('M-27-42Q-13-98 37-68L48-25',ink,29)}${line('M-27-42Q-13-98 37-68L48-25',paper,21)}
      ${tag(-45,-12,70,17,8,'#fff8ed')}${flowerMark(42,-7,11,paper,honey)}`;
    case 'pin': return `<g transform="scale(3)">${fashionOrnament(d)}</g>`;
    case 'edge': return line('M0 0L50 58','#6c6275',4) + line('M49 52C97 48 83 98 34 97', '#fff', 3) + `<circle cx="51" cy="56" r="5" stroke="#bdbec6" stroke-width="3" fill="none"/>`;
    case 'snap': return `<circle r="20" fill="${honey}" stroke="${ink}" stroke-width="3"/><circle r="13" fill="${paper}"/>${starMark(0,0,10,honey)}`;
    default: return '';
  }
}

