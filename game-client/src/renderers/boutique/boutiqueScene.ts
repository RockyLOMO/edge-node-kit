import type { Content } from '../../core/content';
import type { ItemDef, Look } from '../../core/types';
import { BOUTIQUE_BOUNDS, BOUTIQUE_FLOOR, type BoutiqueStation } from '../../core/scene/boutique/boutiqueMap';
import { bowMark, flowerMark, heartMark, starMark } from '../actor/clothingArt';
import { renderCharacterSVG, skinPaletteOf } from '../actor/character';
import { renderFootArt, renderHandArt, resolveLimbPose } from '../actor/limbs';
import { renderBagIconSVG } from '../inventory/bagArt';
import { renderItemIconSVG } from '../inventory/items';
import { mirrorGlass } from '../mirrorGlass';
import { renderSlidingDoorLeaves, renderSlidingDoorPanels } from '../objects/door';
import { scopeIds, svgUid } from '../uid';

const repeat = (n:number, build:(i:number)=>string) => Array.from({length:n},(_,i)=>build(i)).join('');
const g = (x:number,y:number,inner:string) => `<g transform="translate(${x} ${y})">${inner}</g>`;
const text = (x:number,y:number,word:string,size=11,fill='#713954') =>
  `<text x="${x}" y="${y}" text-anchor="middle" fill="${fill}" font-weight="850" font-size="${size}">${word.replaceAll('&','&amp;')}</text>`;
const rect = (x:number,y:number,w:number,h:number,r:number,color:string,ink='none',stroke=1.8) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${color}" stroke="${ink}" stroke-width="${stroke}"/>`;
const oval = (x:number,y:number,rx:number,ry:number,fill:string,stroke='none') =>
  `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`;
const shadow = (w:number,h:number) => `<ellipse cx="${w/2+2}" cy="${h-1}" rx="${w*.52}" ry="8" fill="#AF6655" opacity=".23"/>`;
const gold = '#CE9747', rose = '#D86691', ink = '#814967', porcelain = '#FFF9EB';
const candy = ['#F99BB4','#F9D36D','#BFB4F5','#91DDCF','#FFB385'];
const material = `<defs>
  <linearGradient id="vanilla" x2="0" y2="1"><stop stop-color="#FFFFF9"/><stop offset="1" stop-color="#FFE1BB"/></linearGradient>
  <linearGradient id="velvet" x2=".2" y2="1"><stop stop-color="#FFC5D8"/><stop offset=".4" stop-color="#FF97B8"/><stop offset="1" stop-color="#EE749F"/></linearGradient>
  <linearGradient id="enamel" x2=".16" y2="1"><stop stop-color="#D7FFF1"/><stop offset=".6" stop-color="#A7DECF"/><stop offset="1" stop-color="#72C4BA"/></linearGradient>
  <linearGradient id="honey" x2=".14" y2="1"><stop stop-color="#FFF5B5"/><stop offset=".58" stop-color="#E7B35E"/><stop offset="1" stop-color="#D59147"/></linearGradient>
  <linearGradient id="silk" x2="1" y2=".35"><stop stop-color="#F18EAB"/><stop offset=".37" stop-color="#FFE1EA"/><stop offset=".6" stop-color="#FFA3C3"/><stop offset="1" stop-color="#D8588A"/></linearGradient>
  <linearGradient id="glaze" x2=".5" y2="1"><stop stop-color="#D7FFFF"/><stop offset=".55" stop-color="#BBDCF6"/><stop offset="1" stop-color="#EBE2FF"/></linearGradient>
</defs>`;
const frame = (x:number,y:number,w:number,title:string) =>
  g(x-w/2,y-10,rect(0,0,w,19,9,'url(#vanilla)',gold)+rect(4,3,w-8,13,6,'none','#F7C87F',.8)+text(w/2,13,title,10.5));
const stud = (x:number,y:number) => oval(x,y,3.6,3.6,'#FFFBE2','#EFB65B')+oval(x-1,y-1,1.7,1.7,'#fff');

export function boutiqueRoomSvg():string {
  const {worldMaxX:w,worldMaxY:h}=BOUTIQUE_BOUNDS, split=BOUTIQUE_FLOOR.y;
  return scopeIds(`<svg xmlns="http://www.w3.org/2000/svg" class="btq-world" role="group" aria-label="Starry Fashion House 星光时尚馆"
    viewBox="0 0 518 360" preserveAspectRatio="xMidYMid meet">
    <defs><pattern id="boards" width="256" height="56" patternUnits="userSpaceOnUse">
      <rect width="256" height="56" fill="#FBDDB4"/><path d="M0 1H256M0 29H256M54 0V28M194 28V56" stroke="#E7B982" opacity=".54" fill="none"/>
      <path d="M0 2H256M0 30H256M26 7q80 -3 180 0M126 48q-65 -3 -98 1" stroke="#FFF3CD" opacity=".7" fill="none"/>
    </pattern><pattern id="silks" width="52" height="54" patternUnits="userSpaceOnUse">
      <rect width="52" height="54" fill="#FFF6E8"/><rect width="24" height="54" fill="#FFEBD8"/>
      ${heartMark(12,17,4,'#FAD3C9')}${starMark(38,40,4,'#FFE0AE')}</pattern>
    <linearGradient id="floorDay" x2=".2" y2="1"><stop stop-color="#E9A573" stop-opacity=".32"/><stop offset=".5" stop-color="#FFEED5" stop-opacity=".16"/><stop offset="1" stop-color="#FFEFD1" stop-opacity=".55"/></linearGradient></defs>
    <g data-layer="environment" pointer-events="none">
      ${rect(0,0,w,h,0,'url(#boards)')}${rect(0,split,w,h-split,0,'url(#floorDay)')}
      ${rect(0,0,w,split,0,'url(#silks)')}${rect(0,split-17,w,17,0,'#F9C798')}
      ${rect(0,split-19,w,6,2,'#FFF3CE','#EDAD78',1)}
      <path d="M0 116H3000" stroke="#D78D66" stroke-width="3"/>
      ${repeat(12,i=>g(228+i*238,0,`<path d="M0 0v45" stroke="#CC9E62" stroke-width="2"/><path d="M-24 65Q-18 37 0 39Q18 37 24 65Q0 76 -24 65Z" fill="${candy[i%5]}" stroke="#D79583" stroke-width="2"/>${oval(0,65,22,5,'#FFF5C6')}${oval(0,64,6,5,'#FFFDE7')}${starMark(0,51,6,'#FFFDE7')}`))}
      ${oval(129,207,87,38,'#FFEDF0','#E696AE')}${oval(129,207,79,32,'#FFC1CB','#FFF8EC')}${bowMark(129,209,46,'#FFF5D9',rose,'#F7C562')}
      ${repeat(6,i=>g(250+500*i,428,`<ellipse rx="182" ry="35" fill="#F9D2A3" opacity=".35"/>${starMark(-18,1,7,'#FFEACC')}${starMark(9,-6,10,'#FFEED3')}${starMark(25,5,5,'#FFF4D7')}`))}
    </g>
    <g data-layer="ground-fx" pointer-events="none"/><g data-layer="static-objects"/><g data-layer="y-sorted"/>
    <g data-layer="foreground"/><g data-layer="fx" pointer-events="none"/><g data-layer="interaction"/>
  </svg>`,svgUid());
}

function topper(w:number, y:number, title:string):string {
  return g(0,y,`${rect(-2,-8,w+4,20,5,'url(#velvet)',rose)}
    ${repeat(12,i=>g(i*w/12,1,`<path d="M0 0h${w/12}v13q${-w/24} 13 ${-w/12} 0Z" fill="${i%2?'#FFF9EB':'#FFACC7'}" stroke="#EC96AD" stroke-width="1"/>`))}
    ${frame(w/2,6,Math.min(w-12,Math.max(86,title.length*6.8+16)),title)}`);
}
export function fashionWindowPeople(content:Content, looks:readonly Look[]):string {
  return looks.slice(0,3).map((look,i)=>g(50+i*100,84,`
    ${oval(0,0,35,9,'#CB8889')}${oval(0,-4,35,9,'#FFFAE6',gold)}
    <g transform="scale(.295) translate(-160 -366)">${renderCharacterSVG(look,content,{still:true,pose:'stand',expression:'happy'}).replace('<svg ', '<svg width="320" height="400" ')}</g>
    ${starMark(-32,-76,6,'#FFFCE2')}${starMark(32,-50,4,'#FFED96')}`)).join('');
}
function windowScene(p:BoutiqueStation,content:Content,looks:readonly Look[]) {
  const {w,h}=p;
  return `${shadow(w,h)}${rect(1,-46,w-2,150,20,'url(#vanilla)',gold,2.8)}
    ${repeat(3,i=>g(i*100+7,-29,`<path d="M0 118V45a43 43 0 1 1 86 0v73Z" fill="${['#B9ECDF','#F9D6E7','#D9D3FE'][i]}" stroke="#DEAB75" stroke-width="2"/>${repeat(5,j=>stud(9+17*j,27-12*Math.sin(j*.785)))}`))}
    <g data-window-looks="">${fashionWindowPeople(content,looks)}</g>
    ${rect(-4,93,w+8,16,7,'url(#enamel)','#60BAAC')}${rect(3,95,w-6,4,2,'#DAFFF5')}
    ${topper(w,-51,'Starry Fashion House')}${bowMark(34,-42,27,'#FFF6D5',gold,'#FFC044')}${bowMark(w-34,-42,27,'#FFF6D5',gold,'#FFC044')}
    ${frame(150,101,100,'Today’s look')}`;
}

const itemAt = (item:ItemDef|undefined,x:number,y:number,size:number) => item ?
  g(x-size/2,y-size/2,renderItemIconSVG(item,size)) : '';

/** Render one matching shoe or glove at a time using the character's own local joints. */
export function fittingLimbSvg(look:Look,content:Content,item:ItemDef,side:'left'|'right',view:'before'|'after'|'piece'):string {
  const {appearance,outfit}=look;
  const skin=skinPaletteOf(appearance.skin);
  const pose=resolveLimbPose({bodyType:appearance.bodyType??'girl',facing:'down',pose:'stand'});
  const scale=pose.limbScale;
  const piece=view==='piece';
  const art=(x:number,y:number,w:number,h:number,inner:string)=>scopeIds(
    `<svg viewBox="${x} ${y} ${w} ${h}" aria-hidden="true">${inner}</svg>`,svgUid());
  if (item.slot==='shoes') {
    const anchor=pose.feet[side];
    const {x,y}=anchor.sole;
    const sock=piece?undefined:content.item(outfit.socks);
    const socks=sock&&!sock.none;
    const shoe=view==='before'?undefined:item;
    const {under,over}=renderFootArt({anchor,scale,sock,shoe,skin:{fill:skin.leg,stroke:skin.stroke},
      state:shoe?(socks?'sock_shoe':'shoe'):socks?'sock':'bare'});
    const leg=anchor.leg;
    const calf=leg&&!piece?rect(leg.x,leg.y,leg.w,leg.h,5,skin.leg):'';
    const shade=oval(x,y+6,14,4,'#E7B5AF');
    return art(x-17,y-30,34,42,(piece?'':shade)+calf+under+over);
  }
  if (piece && item.slot!=='gloves') return renderItemIconSVG(item,94);
  const anchor=pose.hands[side];
  const glove=item.slot==='gloves'&&view!=='before'
    ? {fill:item.color??porcelain,stroke:item.shade??ink,cuff:item.accent??item.color??porcelain,variant:item.variant}
    : undefined;
  const {back,front}=renderHandArt({anchor,scale,grip:'open',skin:{fill:skin.base,stroke:skin.stroke},glove});
  const {x,y}=anchor.palm;
  const wrist=piece?'':`<path d="M${anchor.wrist.x} ${anchor.wrist.y-22}v23" fill="none" stroke="${skin.base}" stroke-width="13" stroke-linecap="round"/>`;
  return art(x-16,y-17,32,38,wrist+back+front);
}
const hangerHook='<path d="M-4 -1q4 -8 8 0Q4 3 0 6V9L-15 17q-2 4 1 4H14q3 0 1-4L0 9" fill="none" stroke="#98623F" stroke-width="2.2"/>';
export function sampleHangerSvg(item:ItemDef) {
  return scopeIds(`<g transform="scale(.6)">${hangerHook}${itemAt(item,0,29,44)}${heartMark(13,35,5,'#F98CAB')}</g>`,svgUid());
}
/** A display rail only asks for the visible silhouettes, no catalogue-scale markup. */
function rail(p:BoutiqueStation,items:readonly ItemDef[]) {
  const {w,h}=p, count = p.kind==='rack'?8:p.kind==='cart'?2:3;
  const post = (x:number) => g(x,0,`${rect(-4,-5,8,h+2,4,'url(#honey)',gold)}${oval(0,-5,7,6,'#FFEFA5',gold)}
    ${rect(-12,h-8,24,9,4,'#FFD49F',gold)}${oval(-5,h,3.8,3.8,'#875F72')}${oval(5,h,3.8,3.8,'#875F72')}`);
  return `${shadow(w,h)}${post(9)}${post(w-9)}${rect(7,-5,w-14,8,4,'url(#honey)',gold)}
    ${rect(10,2,w-20,2,1,'#A66D55')}${rect(8,h-14,w-16,8,4,'url(#enamel)','#65AD9E')}
    ${repeat(count,i=>g((w-32)/count*(i+.5)+16,0,`
      ${hangerHook}
      <g transform="translate(0 10) scale(.83 1.2)">${itemAt(items[i],0,25,Math.min(54,h*.8))}</g>
      ${items[i]? `<g transform="translate(12 ${Math.min(72,h-18)}) rotate(-16)">${rect(-6,-8,12,15,2,'#FFF6D4','#DF9B65',1)}${heartMark(0,-1,4,rose)}</g>`:''}`))}
    ${frame(w/2,-13,Math.min(w,108),p.en)}`;
}
function cabinet(p:BoutiqueStation,items:readonly ItemDef[]) {
  const {w,h}=p, count=p.kind==='shoes'?5:4;
  return `${shadow(w,h)}${rect(0,-21,w,h+21,9,'url(#enamel)','#66B6AB',2.4)}
    ${rect(9,-8,w-18,h-8,7,'#FFF1D3','#D49869')}
    ${repeat(2,row=>g(0,row*(h-8)/2,`${repeat(count,i=>itemAt(items[row*count+i],(i+.5)*(w-16)/count+8,h*.24-8,Math.min(42,h/2-1)))}
       ${rect(1,h/2-14,w-2,8,3,'url(#vanilla)',gold)}${rect(4,h/2-14,w-8,2,1,'white')}`))}
    ${topper(w,-39,p.en)}
    ${repeat(3,i=>rect(7+i*(w-12)/3,h-12,(w-18)/3,11,4,'#EDFFF9','#68A497',1)+stud((i+.5)*(w-12)/3+7,h-7))}`;
}
function bench(p:BoutiqueStation) {
  const {w,h}=p;
  return `${shadow(w,h)}${rect(4,12,6,h-12,3,'#D59069')}${rect(w-10,12,6,h-12,3,'#D59069')}
    ${rect(1,-9,w-2,h-12,10,'url(#velvet)',rose)}${rect(-2,11,w+4,h-24,9,'#FFC0D2',rose)}
    ${rect(2,13,w-4,5,3,'#FFE4E8')}${bowMark(w/2,2,18,'#FFF7D9',gold,'#FFCF6C')}`;
}
function drapes(id:string,w:number,h:number,open:number) {
  return renderSlidingDoorLeaves({ id,openness:open,travel:{x:w/2-12,y:0},clip:{points:`0,0 ${w},0 ${w},${h} 0,${h}`},
    leaves:side=>g(side==='start'?0:w/2,0,repeat(4,i=>g(i*w/8,0,`<path d="M0 0h${w/8+1}v${h-5}q${-w/16} 9 ${-w/8-1} 0Z" stroke="#DF7292" fill="url(#silk)"/>`))),
  });
}
function room(p:BoutiqueStation, front:boolean) {
  const {w,h}=p;
  // Suspend the curtain from the top trim. Its hem stays on the same threshold while
  // the open rail clears both the person on the mat and their reflection.
  const railY=-22;
  if (front) return g(0,railY,`${drapes(p.id,w,h-railY,1)}
    <g data-fitting-header="">
    ${rect(-3,-3,w+6,8,4,'url(#honey)',gold)}${repeat(10,i=>oval(10+i*(w-20)/9,5,3,4,'none',gold))}
    ${frame(w/2,1,94,p.en)}${stud(w-12,1)}
    <circle data-fitting-light="free" cx="20" cy="0" r="6" fill="#5fc995" stroke="#fff9db" stroke-width="2"/></g>`);
  return `${shadow(w,h)}${rect(0,-38,w,170,6,'url(#vanilla)','#DA996A')}
    ${rect(8,railY,w-16,139,6,'#FFDED9','#EBAE93')}
    ${rect(4,85,w-8,h-84,5,'#FFD9E4',rose)}
    ${oval(w/2,124,65,27,'#FEABC9','#FFFBF0')}
    ${rect(14,-15,52,96,20,'url(#glaze)',gold,3)}${mirrorGlass(40,33,25,46,94,true)}
    <path d="M23 30l22-25m-18 43 28-31" stroke="#FFF" stroke-width="4" opacity=".66"/>
    ${rect(73,1,w-86,7,3,'url(#honey)',gold)}
    ${repeat(6,i=>g(81+i*16,6,`<path d="M0 0v9q0 6 5 2" stroke="${ink}" stroke-width="2" fill="none"/>${oval(5,10,2,2,rose)}`))}
    ${[0,w-8].map(x=>rect(x,-33,8,h+33,4,'url(#vanilla)',gold)).join('')}`;
}
function makeup(p:BoutiqueStation) {
  const {w,h}=p;
  return `${shadow(w,h)}${rect(2,-51,w-4,143,18,'url(#vanilla)',gold,2.5)}
    ${oval(100,5,60,55,'url(#velvet)',rose)}${oval(100,5,51,45,'url(#glaze)',gold)}
    ${mirrorGlass(100,5,50,43,155)}
    ${repeat(12,i=>stud(100+56*Math.cos(Math.PI*i/6),5+50*Math.sin(Math.PI*i/6)))}
    ${rect(0,53,w,h-53,9,'url(#enamel)','#62AFA5')}
    ${rect(-4,48,w+8,12,5,'url(#vanilla)',gold)}
    ${repeat(6,i=>g(i<3?14+i*14:w-14-(i-3)*14,46,`${rect(-5,-21,10,21,4,candy[i%5],ink,1.2)}${rect(-3,-29,6,10,3,'#B97488')}${rect(-4,-20,8,4,2,'#FFEDBC')}`))}
    ${repeat(3,i=>rect(5+i*64,65,60,33,6,'#DEFDF0','#6BB3A9')+stud(35+i*64,72))}
    ${frame(w/2,81,74,'Makeup')}${bowMark(100,-47,33,'#EF7F9C',rose,'#FFEB90')}`;
}
function craft(p:BoutiqueStation) {
  const {w,h}=p;
  const device = p.id === 'fabric'
    ? repeat(5,i=>g(10+i*16,0,`${rect(-6,-13,16,55,6,candy[i],ink,1)}${oval(2,-10,8,6,'#FFF7E5',ink)}${oval(2,-10,4,3,candy[i])}
      <path d="M-2 0v36" stroke="#FFF" stroke-width="2" opacity=".48"/>`))
    : p.id === 'sew' ? `${rect(10,41,80,12,5,'#B7EFE8','#4B978B')}${rect(65,-14,23,62,9,'url(#enamel)','#4B978B')}
      ${rect(13,-12,74,27,9,'url(#enamel)','#4B978B')}${rect(17,-7,13,35,5,'#DEF6EF','#4B978B')}
      ${rect(21,27,3,12,1,'#744C6B')}${rect(16,39,13,2,1,'#744C6B')}${oval(79,7,9,9,'#fff',rose)}${flowerMark(46,1,6,'#FC85A9','#FFF18A')}
      ${rect(57,-27,11,13,2,'#FF91B2',rose)}`
    : p.id==='decorate'? repeat(3,i=>g(i*32+23,8,`${rect(-12,3,24,22,4,candy[i],ink,1)}${rect(-16,-2,32,8,3,porcelain,gold)}
      ${rect(-16,32,32,7,3,porcelain,gold)}${bowMark(0,21,20,'#fff',rose,'#FFCB5E')}`))
    : `<path d="M22 42Q45 8 83 12L97 42Z" fill="#FFA5C7" stroke="${rose}" stroke-width="3"/>
      <path d="M39 17q11-23 40-10l5 13" fill="none" stroke="#D06591" stroke-width="8" stroke-linecap="round"/>
      ${rect(19,39,81,7,3,'#D2E7F9','#9481A5')}${starMark(67,29,7,'#FFF9D6')}`;
  return `${shadow(w,h)}${rect(1,43,w-2,h-43,6,'url(#vanilla)','#D48852')}${rect(1,5,w-2,54,6,'#FED6A3','#CE9557')}
    ${rect(-1,52,w+2,10,4,'#FFF2DB','#EAAC67')}${device}
    ${rect(6,67,w-12,37,4,'#F9C694','#DCA16C')}${frame(w/2,86,w-14,p.en)}`;
}
function checkout(p:BoutiqueStation) {
  const {w,h}=p;
  return `${shadow(w,h)}
    ${rect(3,20,w-6,h-20,12,'url(#velvet)',rose,2.5)}
    ${rect(10,35,w-20,h-47,12,'none','#FFD9B4',2)}
    ${rect(0,0,w,43,10,'#F9BE8F','#D09371')}
    ${rect(-3,-2,w+6,38,10,'url(#vanilla)',gold)}
    ${rect(34,-16,38,30,7,'#9B6080','#6C435F')}${rect(39,-10,28,17,3,'#FF9FB7')}${rect(41,-3,24,2,1,'#FFF')}
    ${g(112,-39,renderBagIconSVG('carry.handbag.small','bag_ribbon',62))}
    ${rect(192,-20,78,40,6,'url(#enamel)','#60AEAA')}${rect(207,-42,53,28,5,'#FFF8EB',gold)}
    ${rect(211,-37,45,17,4,'#694260')}<text x="234" y="-24" data-boutique-total="" font-size="12" font-weight="800" text-anchor="middle" fill="#FEFCBB">0</text>
    ${repeat(8,i=>rect(202+i%4*14,-11+Math.floor(i/4)*13,11,9,2,i===7?rose:porcelain))}
    ${bowMark(49,63,35,porcelain,gold,'#FFC158')}${bowMark(237,63,35,porcelain,gold,'#FFC158')}
    ${frame(143,61,126,'Checkout')}`;
}
function photo(p:BoutiqueStation) {
  const {w,h}=p;
  return `${shadow(w,h)}${rect(16,-40,w-32,h+40,18,'url(#glaze)','#AA8AC2',3)}
    <path d="M22 88Q86 38 156 86Q210 36 309 77V113H22Z" fill="#FFF9F5"/>
    ${repeat(12,i=>starMark(43+(i*67)%238,-18+(i*83)%76,4+i%4,'#FFF9A9'))}
    ${rect(1,-47,w-2,11,5,'url(#honey)',gold)}
    ${[13,w-13].map(x=>rect(x-4,-32,8,145,4,'#F1A4C5',rose)+oval(x,-12,14,14,'#FFFDDB',gold)+oval(x,26,14,14,'#FFFDDB',gold)).join('')}
    ${frame(w/2,-44,99,'Portraits')}${bowMark(65,4,46,'#FBA8C2',rose,'#FFEB82')}`;
}
function runway(p:BoutiqueStation) {
  const {w,h}=p;
  return `${rect(0,0,w,h,29,'#F6C154',gold)}${rect(6,5,w-12,h-10,24,'url(#velvet)','#FFDFBE',3)}
    ${rect(23,15,w-46,h-30,20,'none','#FFE7D9',3)}
    ${repeat(14,i=>stud(13,30+i*37)+stud(w-13,30+i*37))}
    ${[146,296,492].map(y=>oval(138,y,57,28,'#EE77A1','#FFD9C6')+starMark(138,y,23,'#FFF0A9',gold)).join('')}
    ${repeat(6,i=>g(46*i,0,`<path d="M0 0Q23 55 46 0V-19H0Z" fill="url(#silk)" stroke="${rose}" stroke-width="2"/>`))}
    <path d="M13 -19Q52 -8 88 -48M263 -19Q224 -8 188 -48" fill="none" stroke="${gold}" stroke-width="2"/>
    ${[13,263].map(x=>starMark(x,-19,9,'#FFED9D',gold)).join('')}
    ${frame(138,-50,134,'Starry Runway')}
    <g data-boutique-spotlight="" transform="translate(138 146)" opacity="0" pointer-events="none">
      ${oval(0,0,80,42,'#FFF0A9')}${oval(0,0,58,32,'#FFF9D9')}</g>`;
}
function detail(p:BoutiqueStation, items:readonly ItemDef[], content:Content, looks:readonly Look[], front:boolean):string {
  const {w,h}=p;
  if (p.id==='stockHooks') return rect(0,0,w,h,7,'url(#vanilla)',gold)+repeat(3,i=>g(w/2,10+21*i,
    oval(-2,-2,6,5,candy[i],gold)+'<path d="M-2 -3v6q0 8 9 2v-5" fill="none" stroke="#b47847" stroke-width="3" stroke-linecap="round"/>'+oval(7,0,3,3,'#ffeaaa',gold)));
  switch (p.kind) {
    case 'door': return g(56,104,renderSlidingDoorPanels({id:p.id,width:w,height:91,variant:'garden',openness:0,
      surfaceFill:'#D1F7EB',accentInk:'#68B6AC',approach:'south'})+frame(0,-85,85,'Starry Town'));
    case 'window': return windowScene(p,content,looks);
    case 'gown': case 'rack': case 'cart': return rail(p,items);
    case 'shoes': case 'bags': case 'accessories': return cabinet(p,items);
    case 'seat': return bench(p);
    case 'mat': return `${oval(45,34,44,21,'#E77D9F',rose)}${oval(45,26,44,21,'#FFB9CF',rose)}
      ${oval(45,26,36,15,'#F993B5','#FFF3DB')}${heartMark(45,26,11,'#FFE3C8')}`;
    case 'fitting': return room(p,front);
    case 'makeup': return makeup(p);
    case 'studio': return craft(p);
    case 'photo': return photo(p);
    case 'camera': return `${shadow(w,h)}<path d="M4 47L27 6L51 47M27 6v44" stroke="${ink}" stroke-width="4" fill="none"/>
      ${rect(-5,-25,64,43,9,'url(#vanilla)',gold)}${rect(34,-33,16,12,3,'#F4ABC7',rose)}
      ${oval(26,-2,17,17,'#815273','#F694B8')}${oval(26,-2,9,9,'#465679','#FFE7B7')}${oval(23,-6,4,4,'#FFF')}${starMark(48,-13,6,rose)}`;
    case 'runway': return runway(p);
    case 'checkout': return checkout(p);
    case 'bagStand': return `${shadow(w,h)}${rect(2,-10,70,58,8,'url(#enamel)','#60AEAA')}
      ${g(3,-35,renderBagIconSVG('carry.handbag.small','bag_ribbon',68))}${frame(37,40,74,'Bags')}`;
    case 'stock': return `${rect(0,0,w,h,4,'#FFD5B6','#D39367')}
      ${rect(8,8,w-16,h-16,4,'#FFEED6','#E2A878')}
      ${g(w/2,10,renderSlidingDoorPanels({id:p.id,width:88,height:64,variant:'warehouse',openness:0}))}
      ${frame(w/2,-48,112,'Stockroom')}`;
    case 'chest':return `${shadow(w,h)}${rect(3,2,w-6,h-5,6,'url(#honey)','#B98244')}
      ${rect(1,-2,w-2,h/2,5,'#FFE3BE',gold)}${bowMark(w/2,17,33,'#F78BAA',rose,'#FFFCED')}`;
  }
}
export function boutiqueStationSvg(p:BoutiqueStation,items:readonly ItemDef[],content:Content,looks:readonly Look[],front=false) {
  return scopeIds(material + detail(p,items,content,looks,front),svgUid());
}

/** A paid order gets the same ribbon and cut paper tag as the counter. */
export function wrappedGiftSvg():string {
  return scopeIds(`<svg viewBox="0 0 300 200" aria-hidden="true">${material}
    ${oval(140,172,94,12,'#D8A4A5')}
    <g data-wrap-box>
      ${rect(63,72,154,96,11,'url(#velvet)',rose,3)}
      ${repeat(6,i=>starMark(82+(i%3)*57,105+Math.floor(i/3)*33,7,'#FFF6DA'))}
      ${rect(126,82,28,84,2,'url(#honey)',gold)}
      ${rect(55,56,170,34,10,'url(#vanilla)',rose,3)}${rect(126,56,28,34,1,'url(#honey)',gold)}
      ${bowMark(140,53,94,'#FFF1A8',gold,'#EF7099')}${heartMark(140,52,8,'#FFFFCD')}
    </g>
    <g data-wrap-tag>
      <path d="M175 58q20 -25 43 14" stroke="${ink}" fill="none" stroke-width="3"/>
      <g transform="translate(212 68) rotate(-20)">
        <path d="M-16 12 0 0 16 12V47H-16Z" fill="#FFFFEE" stroke="${gold}" stroke-width="2"/>
        ${oval(0,9,3,3,'#FFD58C',gold)}${heartMark(0,29,9,'#E97B94')}
      </g>
    </g>
    <g data-wrap-scissors>
      ${[1,-1].map(n=>`<g data-blade="${n}">
        <path d="M245 39H223L186 39Q196 30 225 32H243Z" fill="#EFF8FF" stroke="#766893" stroke-width="2"/>
        ${oval(254,37,12,8,'#FFB0CB',rose)}${oval(254,37,6,4,porcelain)}
      </g>`).join('')}
      ${oval(226,36,4,4,'#FFEAB5',gold)}
    </g>
  </svg>`,svgUid());
}
