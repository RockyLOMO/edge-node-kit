import { FASHION_CUSTOMERS } from '../../../../shared/service/service-contracts';
import { heldInHand } from '../../renderers/inventory/bagArt';
import { subjectLook } from '../../core/education/quests';
import { hasBothHandsFree, physicalOfSave } from '../../core/inventory/inventory';
import type { FashionPhotographerRequirements } from '../../../../shared/service/fashionWork';
import { orderPhotoValues, PHOTO_POSITIONS } from '../../core/interaction/fashionOrder';
import { copyLook } from '../../core/interaction/tryOn';
import type { Expression, Pose, StickerPlacement } from '../../core/types';
import { composePhotoSVG } from '../../renderers/backgrounds';
import { portraitMarks, PROPS, propArtwork, type Mark, type PhotoProp, type Portrait } from '../../renderers/boutique/portrait';
import { renderSticker } from '../../renderers/registry';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgGroup, svgNode, type Child } from '../../ui/dom';
import { candyBtn, toast } from '../../ui/feedback';
import { bindWorkbenchPointer, nearestWorkbenchTarget, type WorkbenchPoint } from '../../ui/interaction/workbenchPointer';
import { createWorkbenchMotion } from '../../ui/motion/workbenchMotion';
import { photoPng } from '../../ui/scene/save/photoExport';
import { openStarPhone } from '../phone/starPhone';
import { stageSession } from './stageSession';

const faces: [Expression,string,string][] = [
  ['smile','Smile','微笑'],['happy','Laugh','大笑'],['wink','Wink','眨眼'],['surprised','Surprise','惊喜'],
];
const poses: [Pose,string,string][] = [
  ['stand','Stand','站好'],['wave','Wave','挥手'],['twirl','Twirl','转身'],['jump','Jump','跳跃'],['sit','Sit','坐下'],
];
const markNames: Record<Mark, [string,string]> = { left:['Left','左'], centre:['Centre','中'], right:['Right','右'] };
const markAnchors: Record<Mark,string> = { left:'portraitLeft', centre:'photo', right:'portraitRight' };
const marks = PHOTO_POSITIONS;
const markTargets = marks.map(id => ({ id, x: portraitMarks[id], y:200, width:96, height:400 }));
const propNames: Record<PhotoProp, [string,string]> = {
  chair:['Chair','椅子'], bouquet:['Flowers','鲜花'], balloons:['Balloons','气球'],
};
const propStart = { chair:{ x:160, y:311 }, balloons:{ x:62, y:153 }, bouquet:{ x:240, y:317 } };
type Subject = 'player' | 'guest' | 'pet';

/** The same shutter and set are used by visitors and by the photographer. A work print goes to the guest. */
export async function openPhoto(ctx: BoutiqueContext, order?: {
  request: FashionPhotographerRequirements;
  signal: AbortSignal;
  deliver: (values: readonly number[]) => void;
}): Promise<void> {
  if (!ctx.active()) return;
  const { game } = ctx;
  const { content } = game;
  const ui = stageSession(ctx, 'photo', 'Photo studio', '星光摄影棚');
  const { scope, root, body, active, label, close } = ui;
  if (order) scope.listen(order.signal,'abort',close);
  const backgrounds = content.raw.scenes.photoBackgrounds;
  const request = order?.request;
  const hint = () => {
    if (!request) return;
    const prop = propNames[request.propId as PhotoProp];
    const mark = markNames[marks[request.markerIndex]];
    const bg = backgrounds.find(row=>row.id===request.backgroundId);
    return label([request.backgroundId.replaceAll('_',' '),prop[0],mark[0]].join(' · '),[bg?.name,prop[1],mark[1]].join(' · '));
  };
  const look = copyLook(ctx.preview());
  const { equipment, petAccessory, trial } = ctx.previewGear();
  const plan: Portrait = {
    player:'centre', lights:[50,50], props:{},
    stars:(ctx.stars.has('left') ? 1 : 0) | (ctx.stars.has('right') ? 2 : 0),
    trial, equipment,
  };
  const canHug = hasBothHandsFree(physicalOfSave(game.s))
    && !heldInHand(equipment,'left') && !heldInHand(equipment,'right');
  const stickers: StickerPlacement[] = [];
  let guest = ctx.guestId();
  let invited = false;
  let bg = 0;
  let expression: Expression = 'smile';
  let pose: Pose = 'stand';
  let busy = true;
  let captured = false;
  let sticker = -1;
  let caption = 'OOTD · 今日穿搭';
  const print = () => composePhotoSVG({
    background: backgrounds[bg].id, look, expression, pose, stickers, caption, portrait:plan, content,
    stickerArt: id => renderSticker(content, id, { size:96 }),
  });
  const image = svgNode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 400"></svg>',
    { class:'portrait-print', 'aria-label':'Portrait · 合影', 'data-portrait-preview':'' });
  const panel = h('div', { class: 'portrait-tools' });
  const readout = h('div', { class: 'portrait-status', role: 'status' });
  const shutter = h('div', { class: 'portrait-controls' });
  const controls = h('div', { class: 'portrait-set' }, h('div', { class:'portrait-camera' }, image, readout), panel, shutter);
  const motion = createWorkbenchMotion(root, scope, ui.clock);
  scope.own(ctx.runtime.onCommit(() => motion.seek()));
  scope.own(() => { if (invited) ctx.releaseGuest(); });
  const message = (en:string, zh:string) => mount(readout, label(en, zh));
  const place = (who:Subject):Mark | undefined => who === 'player' ? plan.player : plan[who]?.mark;
  const drawPrint = () => {
    const rendered = svgNode(print());
    image.replaceChildren(...Array.from(rendered.childNodes));
    if (!captured && !busy) {
      const tab = svgNode(`<svg xmlns="http://www.w3.org/2000/svg">
        <g data-photo-drag="backdrop"><rect x="128" y="29" width="64" height="34" rx="14" fill="#fff5da" stroke="#c68b43" stroke-width="2"/>
          <path d="M146 40l14 11 14 -11" fill="none" stroke="#aa6437" stroke-width="5" stroke-linecap="round"/></g>
        ${marks.map(mark => `<ellipse data-mark="${mark}" cx="${portraitMarks[mark]}" cy="362" rx="36" ry="7" stroke="#9d396f"
          stroke-width="2" fill="#fff4be" fill-opacity=".5" stroke-dasharray="4 4" pointer-events="none"/>`).join('')}</svg>`);
      image.append(...Array.from(tab.childNodes));
    }
  };
  const move = async (who: Subject, mark: Mark) => {
    if (busy || !active() || !place(who) || captured || place(who)===mark) return;
    const occupied = (['player','guest','pet'] as const).find(id => id !== who && place(id) === mark && !(id === 'pet' && plan.pet?.held));
    if (occupied) { message('Choose an empty mark.', '选个空位。'); return; }
    busy = true;
    message('Taking places…', '站到标记上…');
    const ok = who === 'pet' || await (who === 'player' ? ctx.walk(markAnchors[mark]) : ctx.guestWalk(markAnchors[mark]));
    if (!active()) return;
    busy = false;
    if (ok) {
      if (who === 'player') plan.player = mark;
      else if (plan[who]) plan[who]!.mark = mark;
      if (plan.pet?.held && plan.pet.mark===mark) {
        // Keep an unoccupied mark available when we put the pet back down.
        plan.pet.mark=marks.find(p=>p!==plan.player && p!==plan.guest?.mark)!;
      }
    }
    draw();
    if (!ok) message('That mark is busy.', '这个站位正忙。');
  };
  const changeScene = () => {
    bg = (bg + 1) % backgrounds.length;
    draw();
    motion.turnPage(image);
  };
  const addSticker = (id:string, p:WorkbenchPoint) => {
    if (stickers.length >= 8 || !game.s.progress.stickers.includes(id)) return;
    sticker = stickers.length;
    stickers.push({ id, x:p.x / 320, y:p.y / 400, size:56 });
  };
  let dragNode: SVGGElement | null = null;
  let fromTray = false;
  const ptr = bindWorkbenchPointer(image, scope, {
    inputRoot:controls, enabled:() => active() && !busy, clock:ui.clock,
    resolveSource:target => {
      const source = target?.closest('[data-photo-drag]')?.getAttribute('data-photo-drag') ?? '';
      return captured === (source.startsWith('sticker-') || source.startsWith('new:')) ? source : undefined;
    },
    onSample:({ phase, point, origin, source }) => {
      const prop = PROPS.find(key => key === source);
      const index = source.startsWith('sticker-') ? Number(source.slice(8)) : -1;
      if (phase === 'down') {
        dragNode = image.querySelector<SVGGElement>(`[data-photo-drag="${source}"]`);
        fromTray = !dragNode;
        if (fromTray && (prop || source.startsWith('new:'))) {
          dragNode = svgGroup(prop ? propArtwork(prop) : renderSticker(content,source.slice(4),{size:56}),
            { 'pointer-events':'none', visibility:'hidden' });
          image.append(dragNode);
        }
        return;
      }
      const inside = point.x >= 0 && point.x <= 320 && point.y >= 0 && point.y <= 400;
      if (phase === 'move' && dragNode) {
        if (fromTray) {
          const offset=prop ? 0 : 28;
          dragNode.setAttribute('visibility',inside ? 'visible' : 'hidden');
          dragNode.setAttribute('transform',`translate(${point.x-offset} ${point.y-offset})`);
        } else if (source === 'backdrop') dragNode.style.transform = `translateY(${Math.max(0,Math.min(90,point.y-origin.y))}px)`;
        else dragNode.style.translate = `${point.x-origin.x}px ${point.y-origin.y}px`;
        return;
      }
      dragNode=null;
      if (phase === 'cancel') { drawPrint(); return; }
      if (phase !== 'up' && phase !== 'tap') return;
      if (source === 'backdrop' && (phase === 'tap' || point.y - origin.y >= 36)) { changeScene(); return; }
      if (prop) {
        if (phase === 'tap' && !plan.props[prop]) plan.props[prop] = { ...propStart[prop] };
        else if (!inside || phase === 'tap') delete plan.props[prop];
        else plan.props[prop] = { x:Math.min(284,Math.max(36,point.x)), y:Math.min(350,Math.max(74,point.y)) };
      } else if (source.startsWith('new:')) {
        if (phase === 'tap' || inside) addSticker(source.slice(4), phase === 'tap' ? { x:56, y:100 } : point);
      } else if (index >= 0) {
        sticker = index;
        if (!inside) { stickers.splice(sticker,1); sticker = -1; }
        else if (phase === 'up') Object.assign(stickers[sticker], { x:point.x/320, y:point.y/400 });
      } else if (source === 'player' || source === 'guest' || source === 'pet') {
        const mark = nearestWorkbenchTarget(point, markTargets) as Mark | undefined;
        if (mark) { void move(source, mark); drawPrint(); return; }
      }
      draw();
    },
  });
  scope.own(ctx.runtime.onTick(ptr.tick));
  const invite = async (id:string) => {
    if (busy || ctx.guestPending() || !active()) return;
    const mark = marks.find(m => m !== plan.player && m !== plan.pet?.mark);
    if (!mark) return;
    busy = true;
    invited = true;
    message('Waiting for a friend…', '等朋友走到摄影棚…');
    const arrived = await ctx.requestGuest(id) && active() && await ctx.guestWalk(markAnchors[mark]);
    if (!active()) return;
    if (arrived && ctx.guestId() === id) {
      guest = id;
      plan.guest = { mark, look:copyLook(subjectLook(game.s,id,content)) };
    } else {
      ctx.releaseGuest();
      invited = false;
    }
    busy = false;
    draw();
    if (!arrived) message('Your friend is busy. Choose another.', '朋友正在忙，换一位吧。');
  };
  const snap = async () => {
    if (busy || captured) return;
    if (plan.guest && guest !== ctx.guestId()) { message('Wait for your friend.', '等朋友到齐。'); return; }
    busy = true;
    drawPrint();
    panel.inert = true;
    shutter.inert = true;
    game.speakActionSpeech('boutique-actions-photo-1');
    for (let count = 3; count >= 1; count--) {
      readout.textContent = String(count);
      if (!await ui.wait(1000)) return;
    }
    panel.inert = false;
    shutter.inert = false;
    busy = false;
    if (plan.guest && guest !== ctx.guestId()) { message('Your friend is outside the frame.', '朋友不在画面里。'); return; }
    game.audio.camera();
    captured = true;
    draw();
    motion.transition(image);
  };
  const save = async () => {
    if (!captured || busy || !active()) return;
    busy = true;
    if (order && guest && plan.guest) {
      const delivery = { background:backgrounds[bg].id, props:Object.keys(plan.props) as PhotoProp[], mark:plan.guest.mark, customerId:guest };
      const values=orderPhotoValues(order.request,delivery);
      if (!values) {
        busy=false;
        game.audio.gentle();
        message('Retake with the requested backdrop, prop and mark.', '请按客人想要的背景、道具和站位重拍。');
        return;
      }
      close();
      order.deliver(values);
      return;
    }
    panel.inert = true;
    shutter.inert = true;
    message('Printing…', '照片冲印中…');
    const svg = print();
    const png = await photoPng(svg);
    if (!active()) return;
    const ok = await game.do({ type:'savePhoto', photo:{
      sceneId:'boutique', createdAt:Date.now(), background:backgrounds[bg].id, expression, pose,
      look, subjectName:caption || game.s.profile.nickname, stickers:stickers.map(s => ({ ...s })), svg, ...(png ? { png } : {}),
    } });
    if (!active()) return;
    if (!ok) {
      panel.inert = false;
      shutter.inert = false;
      busy = false;
      message('Please try saving again.', '照片还在，请重试保存。');
      return;
    }
    if (!png) toast(label('Snapshot saved. Export from Photos.', '搭配快照已保存，可从相册重试导出。'), 'gentle');
    panel.inert = false;
    shutter.inert = false;
    message('In your phone album!', '已存入手机相册！');
    mount(panel, label('A memory to keep.', '留住这一刻。'));
    mount(shutter, candyBtn(label('Open Photos','打开相册'), 'pink', () => { close(); openStarPhone(game,{initialTab:'photos'}); }),
      candyBtn(label('Done','完成'), 'cream', close));
  };
  const row = (...children: Child[]) => h('div', { class:'row wrap' }, ...children);
  const choose = (en:string,zh:string,fn:()=>void,on=false,extra:Record<string,unknown>={}) =>
    candyBtn(label(en,zh),on ? 'pink' : 'cream',() => { if (!busy) { fn(); draw(); } }, { 'aria-pressed':String(on), ...extra });
  const marksFor = (who: Subject, title: Child) => row(h('b',null,title),
    ...marks.map(m => candyBtn(label(...markNames[m]),place(who) === m ? 'pink' : 'cream', () => void move(who,m),
      { 'data-mark-for':who, 'data-position':m, 'aria-pressed':String(place(who) === m) })));
  function draw() {
    if (!active()) return;
    drawPrint();
    mount(readout, hint() || (captured ? label('Decorate your print.', '装饰你的照片。') : label('Pull the backdrop down.', '向下拉动背景布。')));
    if (captured) {
      const selected = stickers[sticker];
      mount(panel, h('strong', null,label('Caption', '双语标题')),
        row(...['OOTD · 今日穿搭','Besties · 好朋友','Smile · 微笑',game.s.profile.nickname,''].map(text =>
          choose(text || 'None', text ? '' : '无标题', () => { caption = text; }, caption === text))),
        order ? null : [h('strong',null,label('Stickers', '贴纸')),
          row(...game.s.progress.stickers.map(id => candyBtn(svgNode(renderSticker(content,id,{size:56})), 'cream',
            () => { addSticker(id,{x:64,y:93}); draw(); }, { 'data-photo-drag':'new:'+id, disabled:stickers.length>=8,
              'aria-label':content.raw.scenes.stickers.find(s => s.id === id)?.name ?? id }))),
          game.s.progress.stickers.length ? null : label('Earn stickers as you play.', '完成心愿，收集贴纸。'),
          selected ? row(choose('Smaller','缩小',()=>{selected.size=Math.max(16,selected.size-12);}),
            choose('Larger','放大',()=>{selected.size=Math.min(200,selected.size+12);}),
            choose('Remove','移除',()=>{stickers.splice(sticker,1);sticker=-1;})) : null]);
      mount(shutter, choose('Retake','重拍',()=>{captured=false;stickers.length=0;sticker=-1;}),
        candyBtn(order ? label('Give photo','递给客人') : label('Save to Photos','存入相册'),'pink', () => void save(), { 'data-photo-save':'' }));
      return;
    }
    const { pet } = game.s;
    const free = marks.find(m => m !== plan.player && m !== plan.guest?.mark);
    mount(panel,
      row(candyBtn(label('Backdrop', backgrounds[bg].name), 'gold', changeScene, { 'data-photo-background':backgrounds[bg].id }),
        ...plan.lights.map((power, i) => choose((i ? 'Right ' : 'Left ') + power + '%', i ? '右补光' : '左补光',
          () => { plan.lights[i] = (power + 50) % 150; }, power === 100))),
      row(...PROPS.map(key => candyBtn([svgNode(`<svg viewBox="-54 -98 108 178" width="43" height="54">${propArtwork(key)}</svg>`),
        label(...propNames[key])], plan.props[key] ? 'pink' : 'cream', () => {
          if (plan.props[key]) delete plan.props[key]; else plan.props[key]={...propStart[key]}; draw();
        }, { 'data-photo-drag':key, 'aria-pressed':String(!!plan.props[key]) }))),
      marksFor('player',label('Me','我')),
      plan.guest ? [marksFor('guest', content.npcs.get(guest!)?.en),
        invited ? choose('Say bye','送朋友离开',()=>{ ctx.releaseGuest(); invited=false; guest=undefined; delete plan.guest; }) : null] :
        !order && !ctx.guestPending() ? row(label('Invite','邀请'), ...FASHION_CUSTOMERS.map(id =>
          candyBtn(content.npcs.get(id)?.en ?? id, 'cream', () => void invite(id), { 'data-photo-invite':id }))) : null,
      !order && !pet.sleeping ? [
        row(choose('My pet',pet.name,()=>{
          if (plan.pet) delete plan.pet;
          else if (free) plan.pet={mark:free, state:{...pet,accessory:petAccessory ?? pet.accessory}, held:false};
          ctx.parkPet(!plan.pet);
        },!!plan.pet),
        plan.pet ? choose(canHug ? 'Hug' : 'Sit together', canHug ? '抱抱' : '并排坐',()=>{
          plan.pet!.held=canHug && !plan.pet!.held;
          pose=canHug ? 'stand':'sit';
        }, plan.pet.held) : null),
        plan.pet && !plan.pet.held ? marksFor('pet', pet.name) : null] : null,
      row(...faces.map(([id,en,zh]) => choose(en,zh,()=>{ expression=id; },expression===id))),
      row(...poses.map(([id,en,zh]) => choose(en,zh,()=>{ pose=id; if (plan.pet) plan.pet.held=false; },pose===id))),
    );
    mount(shutter, candyBtn(label('Shutter · 3s', '快门倒计时'), 'pink', () => void snap(), { 'data-photo-shutter':'' }));
  }
  mount(body, h('div', { class:'runway-book' }, label('Step onto your mark…','走到拍摄标记上…')));
  ctx.parkPet(true);
  if (!await ctx.walk('photo') || !active()) { if (active()) close(); return; }
  ctx.pose('stand');
  if (guest && order) {
    if (!await ctx.guestWalk('portraitRight') || !active() || ctx.guestId() !== guest) { if (active()) close(); return; }
    plan.guest = { mark:'right', look:copyLook(subjectLook(game.s,guest,content)) };
  } else if (order) { close(); return; }
  busy = false;
  mount(body,controls);
  draw();
}
