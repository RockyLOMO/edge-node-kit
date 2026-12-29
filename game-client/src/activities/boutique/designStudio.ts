import {
  DEFAULT_FASHION_DESIGN as FIRST_DESIGN, FASHION_CUTS, FASHION_PET_VARIANT_FOR_KIND, FASHION_MATERIAL_NAMES, FASHION_PANEL_NAMES as PAPER_NAMES,
  FASHION_PIECE_PAGE_SIZE, sortedFashionPieces, MAX_FASHION_PIECES, accessoryReference, designOf, fashionMaterialCost, pieceReference,
  type FashionDesign, type FashionPiece,
} from '../../../../shared/actor/fashionDesign';
import { copyFashionDraft, type FashionDraft } from '../../../../shared/save/fashionDraft';
import type { EconomyCommandPayload } from '../../../../shared/protocol';
import type { ItemDef } from '../../core/types';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { worldClock } from '../../core/scene/clock/worldClock';
import { polylinePath } from '../../core/scene/navigation/roadGeometry';
import { designItem, petDesignItem } from '../../core/interaction/fashionPieces';
import { bagFreeUnits, bagLabel, getEquippedBags } from '../../core/inventory/inventory';
import { fabricSupply } from '../../core/interaction/fashionSupply';
import {
  advanceFashionStep, fashionSteps, nextContact, REMNANT_STEPS, sewingFeed, startFashionStep,
  type FashionAction, type FashionStation, type StudioContact,
} from '../../core/interaction/fashionSteps';
import { toolGripPoint } from '../../core/interaction/handGeometry';
import { trialLook } from '../../core/interaction/tryOn';
import type { ContactPoint, WorkbenchInput } from '../../core/interaction/workbenchContact';
import { makeId } from '../../core/rng';
import { cutTray, guideSpot, onDressForm, studioBench, toolArt, workSurface } from '../../renderers/boutique/studioArt';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { renderPetSVG } from '../../renderers/actor/pets';
import { economyGateway, renderEconomyRetryBar, type EconomyGatewayFailure } from '../../storage/economyGateway';
import { h, svgNode, withKeptFocus } from '../../ui/dom';
import { coinIcon } from '../../ui/kit';
import { bilingual } from '../../ui/education/bilingual';
import { sharedScreenFx } from '../../ui/scene/rendering/pixiScreenFx';
import { candyBtn, motionOn, showSuccessToast, toast } from '../../ui/feedback';
import { createFirstPersonHands, type HandContact } from '../../ui/interaction/firstPersonHands';
import { bindWorkbenchPointer } from '../../ui/interaction/workbenchPointer';
import { createKitchenCelebration } from '../../ui/motion/celebration';
import { createWorkbenchMotion } from '../../ui/motion/motionTimeline';
import { operationIdFor } from '../../ui/scene/service/shopOperation';
import { SceneScope } from '../../ui/scope';
import { cutForTag, studioOptions, studioTabs } from './studioControls';
import './studio.css';

export interface DesignOrder {
  readonly design: FashionDesign;
  readonly signal?: AbortSignal;
  complete(design: FashionDesign): void;
  cancel?(): void;
}
type Mode = 'practice' | 'personal' | 'order' | 'pet';
type Intent = { commandId:string; operationId:string|null; command:EconomyCommandPayload };
interface Draft {
  id: string;
  mode: Mode;
  design: FashionDesign;
  step: number;
  wrap: boolean;
  assisted: number[];
  pieceId?: string;
  intent?: Intent;
}
type Screen = 'design' | 'work' | 'review' | 'collection';
// Only uncertain receipts and unfinished pet folds stay in this page's session.
// Personal projects and practice checkpoints go through the normal revisioned action queue.
const inProgress = new WeakMap<object,Draft>();
const stations = {
  fabric: ['Cutting table','裁剪台'], sew:['Sewing machine','缝纫机'], decorate:['Trims','装饰台'], iron:['Iron','熨烫台'],
} as const;
const actions: Record<FashionAction, readonly [string,string]> = {
  cloth:['fabric','把布放到纸样上'], print:['print','来回滚动压花'], cut:['cut','沿虚线剪，回到起点'], sew:['sew','按住踏板，松开暂停'],
  pin:['trim','装饰放到星星上'], edge:['edge','沿下摆从左到右压边'], iron:['iron','把褶皱熨平'],
  flip:['turn','向左滑，看看背面'], fold:['fold','把布折到中间'], snap:['pet','按下中间的搭扣'],
};
const matrixRelForStudio = (el: SVGElement): { x: number; y: number } => {
  const svg = el.ownerSVGElement;
  if (!svg) return { x: 0, y: 0 };
  const m = (el as SVGGElement).getCTM();
  const sm = svg.getScreenCTM();
  if (m && sm) {
    const a = sm.inverse().multiply(m);
    return { x: a.e, y: a.f };
  }
  const ctm = (el as SVGGElement).getCTM();
  return ctm ? { x: ctm.e, y: ctm.f } : { x: 0, y: 0 };
};

const grips: Partial<Record<FashionAction, readonly [HandContact['pose'], number, number]>> = {
  print:['grip',0,72], cut:['grip',89,100], iron:['handle',15,-68], pin:['pinch',0,0], edge:['pinch',48,55],
  snap:['press',0,0], fold:['pinch',0,0], cloth:['pinch',29,22],
};
const modes = { practice:['Practice','免费练习'], personal:['My project','制作正品'], order:['Shop order','店料工单'], pet:['For my pet','余料饰品'] } as const;
const fresh = (design: FashionDesign = FIRST_DESIGN, mode: Mode = 'practice'): Draft =>
  ({ id:makeId('design'), mode, design:designOf(design), step:-1, wrap:false, assisted:[] });
const svgns = 'http://www.w3.org/2000/svg';

export function openDesignStudio(ctx: BoutiqueContext, pattern?: ItemDef, work?: DesignOrder): void {
  const { game } = ctx;
  const owner = game.play;
  const ownerId = game.s.profile.characterId;
  const inventory = () => owner?.model.inventory ?? game.s.inventory;
  const revision = () => inventory().fashionDraftRevision ?? 0;
  let localRevision = revision(), publishing = false;
  const unfinished = owner && inProgress.get(owner);
  const record = inventory().fashionDraft;
  let knownRecord = record;
  const updated = () => {
    if (localRevision !== revision()) return true;
    const next = inventory().fashionDraft;
    if (next === knownRecord) return false;
    const before = knownRecord;
    if (!next || !before || JSON.stringify(copyFashionDraft(next)) !== JSON.stringify(copyFashionDraft(before))) return true;
    knownRecord = next;
    return false;
  };
  const prior:Draft | undefined = unfinished ?? (record ? copyFashionDraft(record) : undefined);
  const tag = pattern && cutForTag(pattern);
  if (pattern && !tag) return;
  const scope = new SceneScope();
  const unlock = ctx.closeup();
  const active = () => scope.active && ctx.active() && game.play === owner;
  const lang = game.s.settings.languageMode;
  const label = (en:string, zh:string) => bilingual(en,zh,lang);
  const button = (en:string, zh:string, click:()=>void, variant:Parameters<typeof candyBtn>[1]='cream', attr = {}) =>
    candyBtn(label(en,zh),variant,click,{ 'aria-label':en+' '+zh,...attr });
  const priorFocus = document.activeElement;
  const taggedDesign = pattern?.fashionDesign ?? { ...FIRST_DESIGN, cutId:tag?.cutId ?? 'D01' };
  let draft:Draft = work ? fresh(work.design,'order') : prior ?? fresh(taggedDesign);
  let otherTag = !!pattern && !!prior && !prior.intent && prior.mode!=='pet' && prior.design.cutId!==tag?.cutId;
  let screen: Screen = draft.step >= 0 || work ? 'work' : 'design';
  const steps = () => draft.mode === 'pet' ? REMNANT_STEPS : fashionSteps(draft.design);
  let sequence = steps();
  let contact: StudioContact = startFashionStep();
  let clock = 0, page = 0, collectionPage = 0, busy = false, orderDone = false, turned = false;
  let category: keyof FashionDesign = 'cutId';
  let error: EconomyGatewayFailure | undefined;
  let selected = draft.pieceId;
  let voice = '';
  const settings = () => worldClock.settings.fashion.materialPrices;
  const supply = () => fabricSupply(draft.design,draft.wrap,ownerId,inventory().physical);
  const pieces = () => sortedFashionPieces(inventory().fashionPieces ?? [],ownerId);
  const root = h('section',{ class:'design-studio', role:'dialog','aria-modal':'true','aria-label':'Design studio 服装工坊' });
  const world = svgNode(studioBench());
  const board = world.querySelector<SVGGElement>('[data-studio-board]')!;
  const focus = world.querySelector<SVGGElement>('[data-studio-focus]')!;
  const hands = createFirstPersonHands(world,ctx.preview(),game.content);
  const tool = document.createElementNS(svgns,'g');
  tool.setAttribute('pointer-events','none');
  world.insertBefore(tool,hands.frontLayer);
  const top = h('header',{class:'studio-header'}), left = h('div',{class:'studio-rail studio-left'}),
    right = h('div',{class:'studio-rail studio-right'}), bottom = h('footer',{class:'studio-footer'}),
    ribbon = h('div',{class:'studio-ribbon',role:'status','aria-live':'polite'});
  const frame = h('div',{class:'studio-frame'},world,top,left,right,bottom,ribbon);
  root.append(frame);
  ctx.stage.append(root);
  const motion = createWorkbenchMotion(root,scope,()=>clock);
  const celebration = createKitchenCelebration(root,scope);
  function checkpoint(value: Draft | null) {
    if (!owner || game.play!==owner || work) return;
    if (value?.mode==='order') return;
    if (value?.mode==='pet' || value?.intent) { inProgress.set(owner,value);return; }
    inProgress.delete(owner);
    if (updated()) { syncDraft(); return; }
    const expectedRevision = localRevision;
    const next: FashionDraft | null = value ? { version:1, id:value.id, mode:value.mode, step:value.step,
      revision:expectedRevision+1, design:designOf(value.design), wrap:value.wrap, assisted:[...value.assisted] } : null;
    // The queue validates and applies its preview synchronously before notifying its subscribers.
    publishing=true;
    const queued = game.do({type:'saveFashionDraft',draft:next,expectedRevision});
    localRevision=revision();
    knownRecord=inventory().fashionDraft;
    publishing=false;
    void queued.then(ok=>{ if (!ok && active()) tell('Keep this page open.','先别关闭页面，稍后再保存。'); });
  }
  function save() { checkpoint(draft); }
  function syncDraft() {
    if (!active() || publishing || busy || work || draft.intent || draft.mode==='pet' || !updated()) return;
    localRevision=revision();
    knownRecord = inventory().fashionDraft;
    pointer.cancel();
    draft=knownRecord ? copyFashionDraft(knownRecord) : fresh();
    sequence=steps(); contact=startFashionStep(); turned=false; error=undefined;
    screen=draft.step<0?'design':draft.step>=sequence.length?'review':'work';
    render(); tell('Project updated.','已接上最新的工序。');
  }
  const close = ctx.scope.own(() => {
    scope.dispose();
    if (work && !orderDone) work.cancel?.();
    hands.dispose();
    root.remove();
    game.voice.stop();
    unlock();
    if (priorFocus instanceof HTMLElement && priorFocus.isConnected) priorFocus.focus({ preventScroll:true });
  });
  if (work?.signal) {
    if (work.signal.aborted) { close(); return; }
    scope.listen(work.signal,'abort',close,{ once:true });
  }
  function tell(en:string, zh:string) {
    toast(label(en,zh));
  }
  function narrate(id:string) {
    if (!active() || voice === id) return;
    voice = id;
    game.speakActionSpeech(id);
  }
  const buttonBack = () => button('Back','返回',close,'cream',{'data-studio-exit':''});
  const heading = (en:string,zh:string) => top.replaceChildren(buttonBack(),h('h2',{},label(en,zh)),h('strong',{},label(modes[draft.mode][0],modes[draft.mode][1])));
  const mark = (node:HTMLElement, selected:boolean) => {
    node.setAttribute('aria-pressed',String(selected));
    return node;
  };

  function optionTray() {
    const d = draft.design;
    const onChange = (design:FashionDesign) => {
      draft = { ...draft, design, step:-1, assisted:[] };
      save(); render();
      motion.turnPage(board);
    };
    heading('Little designer','小小服装设计师');
    left.append(...(Object.keys(studioTabs) as (keyof FashionDesign)[]).map(key =>
      mark(button(studioTabs[key][0],studioTabs[key][1],()=>{ category=key; page=0;render(); },category===key?'pink':'cream',{'data-design-tab':key}), category===key)));
    if (inventory().fashionDraft?.id===draft.id) left.append(button('Discard project','放弃这份设计',discard,'cream',{'data-studio-discard':''}));
    board.innerHTML = onDressForm(d,ctx.preview(),game.content,turned);
    right.append(...studioOptions(d,category,page,lang,onChange,p=>{page=p;render();}));
    const cut = FASHION_CUTS[d.cutId];
    const similar = tag?.cutId === d.cutId && tag.similar;
    ribbon.append(label(cut.en + (similar?' · Similar cut':''),cut.zh + (similar?' · 相近版型':'')));
    bottom.append(button('My pieces','我的作品',()=>openCollection()),
      button('Turn','转身',()=>{ turned=!turned; render(); motion.flip(board); }),
      button('Practice','免费练习',()=>start('practice'),'mint',{'data-studio-practice':''}),
      button('Make it','制作正品',()=>{screen='review'; draft.mode='personal'; save(); render();},'pink',{'data-studio-personal':''}));
    narrate('boutique-actions-fabric-1');
  }

  function start(mode:Mode) {
    if (mode==='practice' && (draft.mode==='personal' || draft.step>=0)) draft=fresh(draft.design);
    draft.mode = mode;
    draft.assisted = [];
    error=undefined;
    draft.step = 0;
    sequence = steps();
    screen = 'work'; turned=false;
    contact=startFashionStep();
    save(); render();
  }
  async function walk(station:FashionStation) {
    if (busy || ctx.station===station) return;
    busy=true;
    root.hidden=true;
    ctx.pose();
    try {
      const arrived = await ctx.walk(station);
      if (!active()) return;
      if (!arrived) tell('The table is busy. Try again.','工位正忙，稍后再试。');
    } finally {
      if (active()) { root.hidden=false; busy=false; syncDraft(); render(); }
    }
  }
  const current = () => screen === 'work' ? sequence[draft.step] : undefined;
  const ready = () => active() && !otherTag && !busy && !!current() && ctx.station===current()!.station && !draft.intent;
  let trace: SVGPathElement | null = null, marker: SVGGElement | null = null, needle: SVGGElement | null = null;
  let cells: SVGGElement[] = [];
  let feed: SVGGElement | null = null;
  const readout = h('b', { class:'studio-count' });
  const nudge = h('div',{ class:'studio-nudge' });
  function showContact(p:ContactPoint) {
    const step = current();
    if (!step) return;
    const { data } = contact;
    const working = contact.active;
    const position = nextContact(step,data);
    marker?.setAttribute('transform',`translate(${position.x} ${position.y})`);
    marker?.setAttribute('visibility',data.done?'hidden':'visible');
    readout.textContent = Math.min(data.count,step.target)+' / '+step.target;
    if (step.grid) cells.forEach((cell,i) => {
      const seen = !!(data.mask & (1<<i));
      cell.setAttribute('visibility',(step.action==='iron' ? !seen : seen) ? 'visible' : 'hidden');
    });
    if (trace && step.path.length && step.action !== 'sew') trace.setAttribute('d',polylinePath(step.path.slice(0,data.count),data.done && step.action==='cut'));
    const cursor = working ? p : { x:749, y:530 };
    tool.setAttribute('transform',`translate(${cursor.x} ${cursor.y})`);
    if (step.action==='sew') {
      needle?.setAttribute('transform',`translate(0 ${working && motionOn() && data.count%2 ? 0 : -8})`);
      const { shift, left, right } = sewingFeed(data.count);
      feed?.setAttribute('transform',`translate(0 ${-shift})`);
      trace?.setAttribute('d',polylinePath(step.path.slice(0,data.count)));
      if (working) hands.pose({...right,pose:'press'},{...left,pose:'support'});
      else hands.release();
    } else if (working) {
      const [pose,dx,dy] = grips[step.action] ?? ['press',0,0];
      hands.pose({ ...toolGripPoint(p,[dx,dy],false,0), pose });
    } else hands.release();
    root.dataset.studioCount = String(data.count);
    root.dataset.studioMisses = String(data.misses);
    root.dataset.studioTarget = position.x+','+position.y;
  }
  function hint() {
    const step = current();
    if (!step) return;
    const p = nextContact(step,contact.data);
    const points = step.grid ? [p,{ x:p.x<590?800:380,y:p.y }] : step.path.slice(Math.max(0,contact.data.count-1));
    focus.querySelector('[data-demo]')?.remove();
    const demo = document.createElementNS(svgns,'g');
    demo.dataset.demo='true';
    const path = document.createElementNS(svgns,'path');
    path.setAttribute('d',polylinePath(points.length>=2 ? points : [{x:p.x-66,y:p.y-34},p]));
    path.setAttribute('stroke','#c34f73'); path.setAttribute('stroke-width','5'); path.setAttribute('stroke-dasharray','6 5');
    path.setAttribute('fill','none');
    const mark = document.createElementNS(svgns,'circle');
    mark.setAttribute('r','12'); mark.setAttribute('fill','#fff9bf'); mark.setAttribute('stroke','#c34f73');
    mark.setAttribute('cx',String(p.x)); mark.setAttribute('cy',String(p.y));
    demo.append(path,mark); focus.append(demo); motion.followGuide(path,mark);
  }
  function offerHelp() {
    nudge.replaceChildren();
    if (contact.data.misses >= 3) nudge.append(button('Help','帮我一下',()=>sample({type:'assist',at:clock}),'gold',{'data-studio-help':''}));
  }
  function sample(input:WorkbenchInput) {
    const step = current();
    if (!step || !ready()) return;
    const prior = contact;
    contact = advanceFashionStep(step,contact,input);
    if (input.type==='hold' && step.action!=='sew') return;
    if (input.type==='down') motion.bindGrip(tool);
    if (input.type==='down' || input.type==='move' || !contact.active || prior.data.count!==contact.data.count)
      showContact(contact.point);
    if (!contact.active && contact.data.done) {
      if (contact.data.assisted) draft.assisted.push(draft.step);
      draft.step++;
      contact=startFashionStep();
      if (draft.step>=sequence.length) screen='review';
      save(); render();
      if (step.action==='cut') motion.cut(right.querySelector('.studio-cut-tray') ?? board);
      else if (step.action==='flip') motion.flip(board);
      else if (step.action==='sew') motion.sew(board);
      else if (step.action==='iron' || step.action==='edge' || step.action==='print') motion.iron(board);
      else motion.transition(board);
      // 76 号：缝 / 剪 / 熨 / 装饰完成步骤接 GPU 轻蒸汽与星点微反馈（屏幕顶层 + 世界池双端柔光，不遮挡操作）
      const br = board.getBoundingClientRect();
      const cx = br.left + br.width / 2, cy = br.top + br.height * 0.42;
      if (step.action === 'iron' || step.action === 'edge' || step.action === 'print') {
        sharedScreenFx.steamAtClient(cx, cy, 4, 0.85);
      } else if (step.action === 'sew' || step.action === 'pin' || step.action === 'snap') {
        sharedScreenFx.burstAtClient(cx, cy, { count: 8, kinds: ['star'] });
      } else if (step.action === 'cut') {
        sharedScreenFx.burstAtClient(cx, cy, { count: 10, kinds: ['star', 'petal'] });
      }
      const pw = ctx.getPixiWorld?.();
      if (pw && (step.action === 'iron' || step.action === 'sew')) {
        const playerNode = ctx.stage.querySelector<SVGGElement>('svg [data-entity="player"]');
        if (playerNode && playerNode.ownerSVGElement) {
          const m = matrixRelForStudio(playerNode);
          if (step.action === 'iron') pw.worldFx.emitSteam(m.x, m.y - 50, { scale: 0.7, alpha: 0.4 });
          else for (let k = 0; k < 3; k++) pw.worldFx.emitSparkle(m.x + (k - 1) * 10, m.y - 55);
        }
      }
    } else if (contact.data.misses!==prior.data.misses) {
      offerHelp();
      if (contact.data.misses===2) hint();
    }
  }
  function workbench() {
    const step = current();
    if (!step) { screen='review'; review(); return; }
    const station = stations[step.station];
    heading(station[0],station[1]);
    const finished = sequence.slice(0,draft.step);
    if (finished.some(s=>s.action==='cut')) right.append(svgNode(cutTray(finished,draft.design)));
    if (ctx.station!==step.station) {
      board.innerHTML=onDressForm(draft.design,ctx.preview(),game.content);
      ribbon.append(label('Next table','下一张工作台'));
      bottom.append(button('Go to '+station[0],'走到'+station[1],()=>void walk(step.station),'pink',{'data-studio-walk':step.station,'data-workbench-activate':''}));
      return;
    }
    ctx.pose(step.action==='sew'?'sit':'stand');
    const [id,zh]=actions[step.action];
    const speechId='boutique-actions-'+id+'-'+(step.index%2+1);
    const english=game.content.speech(speechId)?.text ?? station[0];
    board.innerHTML=step.action==='flip' ? onDressForm(draft.design,ctx.preview(),game.content) : workSurface(step,draft.design,sequence);
    trace=board.querySelector('[data-studio-trace]');
    needle=board.querySelector('[data-studio-needle]');
    feed=board.querySelector('[data-studio-feed]');
    cells=[...board.querySelectorAll<SVGGElement>('[data-studio-cell]')];
    tool.innerHTML=toolArt(step,draft.design);
    focus.innerHTML=guideSpot();
    marker=focus.querySelector('[data-studio-spot]');
    const name = step.panel ? PAPER_NAMES[step.panel] : modes[draft.mode];
    left.append(h('strong',{},label(name[0],name[1])),readout,
      button('Show me','演示',hint),
      button('Previous','上一步',()=>rewind(draft.step-1),'cream',{disabled:draft.step===0}),
      !work && draft.mode!=='pet' ? button('Change design','重选',edit) : '',
      !work ? button('Discard project','放弃这份设计',discard,'cream',{'data-studio-discard':''}) : '');
    right.append(h('strong',{},label('Step '+(draft.step+1)+' / '+sequence.length,'工序')),
      h('div',{class:'studio-thread'},sequence.map((s,i)=>h('span',{class:i<draft.step?'complete':i===draft.step?'now':'',title:s.action}))),
      nudge);
    offerHelp(); showContact(nextContact(step,contact.data));
    bottom.append(button(english,zh,()=>game.speakActionSpeech(speechId,{ replay:true }),'purple',{'data-studio-replay':''}),
      button(step.action==='sew'?'Stitch':'Tap the star',step.action==='sew'?'缝一针':'点星星',()=>sample({type:'tap',at:clock,...nextContact(step,contact.data)}),'mint',{'data-studio-tap':''}));
    narrate(speechId);
  }
  function rewind(i:number) {
    if (busy || draft.intent || i<0 || i>=sequence.length) return;
    draft.step=i; draft.assisted=draft.assisted.filter(n=>n<i);
    screen='work'; contact=startFashionStep(); save(); render();
  }
  function discard() {
    if (!active() || work || busy || draft.intent) return;
    if (draft.mode==='pet') {
      if (owner) inProgress.delete(owner);
    } else if (inventory().fashionDraft?.id===draft.id) checkpoint(null);
    close();
  }
  function edit() {
    if (busy || draft.intent || work) return;
    draft.step=-1; draft.assisted=[]; draft.mode='practice'; draft.wrap=false; error=undefined;
    turned=false; screen='design'; save(); render();
  }
  const basketAdds = new Set<string>();
  function quote() {
    const quote = supply();
    const price = settings();
    const physical = inventory().physical;
    const bags = physical ? getEquippedBags(physical) : [];
    const names = new Map(bags.map(bag=>[bag.instanceId,bagLabel(bag)]));
    left.append(h('strong',{},label('In my bags','随身材料')));
    for (const row of quote.rows) {
      const [en,zh] = FASHION_MATERIAL_NAMES[row.sku];
      const places = row.locations.map(location=>names.get(location)
        ?? (location==='left_hand' ? {en:'Left hand',zh:'左手'} : {en:'Right hand',zh:'右手'}));
      left.append(h('div',{class:'studio-material'+(row.missing?' short':'')},
        h('div',{},label(en+' '+row.have+' / '+row.need,zh+' · '+price[row.sku]+' 币'),
          places.length ? h('small',{},label(places.map(p=>p.en).join(' · '),places.map(p=>p.zh).join('、'))) : ''),
        row.missing && basketAdds.has(row.sku) ? label('In bag','已选') :
        row.missing ? button('Add '+row.missing,'加入购物篮',()=>{
          if (ctx.addMaterial(row.sku,row.missing)) {
            basketAdds.add(row.sku); render(); tell('Pay at checkout.','放进购物篮了，去收银台付款吧。');
          } else tell('The bag is full.','购物篮放不下啦。');
        },'gold',{'data-studio-add':row.sku}) : h('b',{},'✓')));
    }
    right.append(h('strong',{},label('Materials','用料总价')),h('b',{class:'studio-cost'},coinIcon(25),String(fashionMaterialCost(draft.design,draft.wrap,price))),
      mark(button('Gift wrap','花纸包装',()=>{draft.wrap=!draft.wrap;save();render();},draft.wrap?'pink':'cream',{disabled:!!draft.intent}),draft.wrap));
    if (physical) for (const bag of bags) {
      const { en, zh } = bagLabel(bag), free = bagFreeUnits(physical, bag.instanceId);
      right.append(h('small',{ class:'studio-capacity' },label(en+' · '+free+' free',zh+' · 余 '+free+' 格')));
    }
    if (!quote.ready) right.append(label('Pay at checkout','请先到收银台买料'));
    else right.append(label('No extra cost','制作不再扣钱'));
    return quote.ready;
  }
  function review() {
    const completed = draft.step>=sequence.length;
    // A touch release that follows the final cloth gesture may lack its native click.
    const afterGesture = completed ? {'data-workbench-activate':''} : {};
    heading(completed?'Check the seams':'My materials',completed?'成品验货':'核对材料');
    if (draft.mode==='pet') {
      const kind = game.s.pet.kind;
      const def = game.content.petDef(kind);
      if (def) {
        const preview = petDesignItem(designItem(draft.design),FASHION_PET_VARIANT_FOR_KIND[kind]);
        const companion = { ...def, fashionAccessories:new Map([[preview.id,preview]]) };
        board.innerHTML = `<g transform="translate(398 190) scale(3.8)">${renderPetSVG(kind,companion,{
          size:100, color:game.s.pet.color, happy:true, accessory:preview.id, facing:turned?'up':'down',
        })}</g>`;
      }
    } else board.innerHTML=onDressForm(draft.design,ctx.preview(),game.content,completed && !turned);
    if (error) ribbon.append(renderEconomyRetryBar(error,lang,()=>void settle(),busy));
    else if (busy) ribbon.append(label('Saving…','等候确认'));
    else if (completed) ribbon.append(label(modes[draft.mode][0],modes[draft.mode][1]));
    if (draft.mode==='personal' && !busy && !draft.intent) {
      const ready = quote();
      const full = pieces().length>=MAX_FASHION_PIECES;
      if (full) right.append(label('Wardrobe full','作品已满'));
      bottom.append(button('Change design','重选',edit),button('Practice','练习',()=>start('practice'),'cream'),
        button(completed?'Keep it':'Start',completed?'收进衣柜':'开始制作',()=>completed ? void settle() : start('personal'),'pink',
          {...afterGesture,disabled:!ready || full,'data-studio-confirm':completed?'finish':'start'}));
    } else if (draft.mode==='practice') {
      bottom.append(button('Change design','换一款',edit),button('Again','再来一次',()=>start('practice'),'mint'));
    } else if (!busy && !draft.intent && draft.mode==='pet') {
      bottom.append(button('Make accessory','缝好配饰',()=>void settle(),'pink',{...afterGesture,'data-studio-confirm':'pet'}));
    } else if (work && !busy) {
      bottom.append(button('Deliver','交给顾客',()=>{ orderDone=true;close();work.complete(designOf(draft.design)); },'mint',afterGesture));
    }
    if (completed && !busy && !draft.intent) {
      bottom.prepend(button('Previous','上一步',()=>rewind(draft.step-1)));
      bottom.append(button('Turn','翻面',()=>{turned=!turned;render();motion.flip(board);},'cream',afterGesture));
      narrate('boutique-actions-finish-1');
    }
  }
  async function settle() {
    if (!active() || busy || draft.step!==sequence.length || screen!=='review' || work || draft.mode==='practice') return;
    if (!draft.intent) {
      const current = supply();
      if (draft.mode==='personal' && (!current.ready || pieces().length>=MAX_FASHION_PIECES)) { render(); return; }
      const command:EconomyCommandPayload = draft.mode==='pet' ?
        { kind:'fashion_pet', pieceId:draft.pieceId!, petKind:game.s.pet.kind } :
        { kind:'fashion_finish', draftId:draft.id, design:designOf(draft.design), sources:current.sources, wrap:draft.wrap };
      draft.intent = { commandId:makeId('cmd'), operationId:operationIdFor(game,'boutique',command), command };
      save();
    }
    busy=true; error=undefined; render();
    const pending=draft.intent;
    const result=await economyGateway.submit(game,pending.command,{ commandId:pending.commandId,operationId:pending.operationId });
    if (result.ok && owner && game.play===owner) {
      inProgress.delete(owner);
      // fashion_finish clears only the matched draft in the same transaction as material deduction.
      localRevision=revision();
      knownRecord=inventory().fashionDraft;
    }
    if (!active()) return;
    busy=false;
    if (!result.ok) {
      error=result;
      if (!result.retryable) draft.intent=undefined;
      if (draft.intent) save();
      else if (owner) inProgress.delete(owner);
      render(); return;
    }
    const asset = pieces().find(p=>p.pieceId===draft.pieceId || p.pieceId===result.detail?.pieceId || p.operationId===result.commandId);
    draft=fresh();
    openCollection(asset?.pieceId);
    showSuccessToast(label('Made by you!','亲手做好了！'));
    void celebration.show({ eventId:result.commandId, firstTime:!result.replayed && !result.detail?.reused,replayed:result.replayed || !!result.detail?.reused },board);
    motion.serve(board);
    ctx.refresh();
  }
  function openCollection(pieceId?:string) {
    screen='collection'; selected=pieceId; turned=false;
    collectionPage=Math.max(0,Math.floor(pieces().findIndex(p=>p.pieceId===pieceId)/FASHION_PIECE_PAGE_SIZE));
    render();
  }
  function petProject(piece:FashionPiece) {
    draft=fresh(designOf(piece),'pet'); draft.pieceId=piece.pieceId; start('pet');
  }
  function collection() {
    heading('My pieces','我的作品');
    const all=pieces(), onPage=all.slice(collectionPage*FASHION_PIECE_PAGE_SIZE,collectionPage*FASHION_PIECE_PAGE_SIZE+FASHION_PIECE_PAGE_SIZE);
    const garment=onPage.find(p=>p.pieceId===selected) ?? onPage[0];
    left.append(button('New design','新设计',()=>{ draft=fresh();edit(); },'pink'));
    if (!garment) {
      board.innerHTML=onDressForm(draft.design,ctx.preview(),game.content);
      ribbon.append(label('Make your first piece!','来做第一件衣服吧！'));
      return;
    }
    const item=game.content.item(pieceReference(garment.pieceId));
    if (!item) return;
    board.innerHTML=onDressForm(garment,ctx.preview(),game.content,turned);
    const grid=h('div',{class:'studio-options is-pieces'});
    onPage.forEach(p=>{
      const current=game.content.item(pieceReference(p.pieceId))!;
      grid.append(mark(candyBtn(svgNode(renderItemIconSVG(current,56)),'cream',()=>openCollection(p.pieceId),
        {'aria-label':current.en+' '+current.zh,'data-studio-piece':p.pieceId}),p.pieceId===garment.pieceId));
    });
    right.append(grid);
    if (all.length>FASHION_PIECE_PAGE_SIZE) right.append(h('div',{class:'studio-pages'},candyBtn('‹','cream',()=>{collectionPage--; render();},{disabled:collectionPage===0}),
      h('strong',{},String(collectionPage+1)),candyBtn('›','cream',()=>{collectionPage++; render();},{disabled:(collectionPage+1)*FASHION_PIECE_PAGE_SIZE>=all.length})));
    left.append(button('Turn','转身',()=>{ turned=!turned; render(); motion.flip(board); }));
    const pet=game.content.item(accessoryReference(garment.pieceId));
    if (pet?.fashionPet===game.s.pet.kind) left.append(button('Dress my pet','宠物穿戴',()=>void game.do({type:'petAccessory',itemId:pet.id})
      .then(ok=>{ if (active() && ok) { ctx.refresh();tell('Ready!','戴好了！'); } }),'mint'));
    else if (garment.remnantStatus==='unused') left.append(button('Pet bow & more','用余料做配饰',()=>petProject(garment),'gold',{'data-studio-pet':''}));
    ribbon.append(label(item.en,item.zh));
    bottom.append(button('Try on','试穿',()=>{ctx.setPreview(trialLook(ctx.preview(),item));close();},'cream'),
      button('Wear now','现在穿',()=>void game.do({type:'setOutfit',subject:'self',outfit:trialLook(game.s.profile,item).outfit}).then(ok=>{
        if (active() && ok) {ctx.setPreview({appearance:game.s.profile.appearance,outfit:game.s.profile.outfit});ctx.refresh(); close();}
      }),'mint',{'data-studio-wear':''}));
  }
  function render() {
    if (!active()) return;
    withKeptFocus(()=>{
      hands.release(); ctx.pose();
      for (const block of [top,left,right,bottom,ribbon,board,focus,tool]) block.replaceChildren();
      root.dataset.studioScreen=screen;
      root.dataset.studioStep=String(draft.step);
      root.dataset.studioAction=current()?.action ?? '';
      root.dataset.studioMode=draft.mode;
      root.dataset.studioCut=draft.design.cutId;
      if (otherTag) {
        heading('Your project','你还有一件在做的衣服');
        board.innerHTML=onDressForm(draft.design,ctx.preview(),game.content);
        const tagCut=FASHION_CUTS[taggedDesign.cutId];
        bottom.append(button('Continue','接着做',()=>{ otherTag=false;render(); },'mint'),
          button('Start '+tagCut.en,'重新做'+tagCut.zh,()=>{ otherTag=false;draft=fresh(taggedDesign);edit(); },'pink'));
      }
      else if (screen==='design') optionTray();
      else if (screen==='work') workbench();
      else if (screen==='review') review();
      else collection();
    });
  }
  const pointer=bindWorkbenchPointer(world,scope,{
    clock:()=>clock,enabled:ready,resolveSource:(_,p)=>p.x>=260 && p.x<=920 && p.y>=100 && p.y<=676?'board':undefined,
    onSample:s=>sample({type:s.phase,at:s.at,...s.point}),
  });
  scope.own(ctx.runtime.onTick(dt=>{
    if (!active() || document.hidden || root.hidden) return;
    clock+=dt;
    if (pointer.active) pointer.tick();
    motion.seek();
  }));
  scope.listen(root,'keydown',e=>{
    if (e.key==='Escape') { e.preventDefault(); close(); return; }
    if (!['ArrowRight','ArrowLeft','ArrowDown','ArrowUp'].includes(e.key)) return;
    const options=[...root.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const step=e.key==='ArrowRight'||e.key==='ArrowDown'?1:-1;
    options[(options.indexOf(document.activeElement as HTMLButtonElement)+step+options.length)%options.length]?.focus();
    e.preventDefault();
  });
  scope.own(()=>{ if (ctx.scope.active) ctx.pose(); });
  if (owner) scope.own(owner.subscribe(syncDraft));
  if (work) start('order');
  else {
    if (draft.step>=sequence.length) screen='review';
    const confirmed = draft.intent && pieces().find(item=>item.operationId===draft.intent?.commandId ||
      (draft.mode==='pet' && item.pieceId===draft.pieceId && item.remnantStatus==='used'));
    if (confirmed) {
      if (owner) inProgress.delete(owner);
      draft=fresh(); selected=confirmed.pieceId; screen='collection';
    }
    if (draft.intent) error={ok:false,retryable:true,offline:false,code:'PENDING',commandId:draft.intent.commandId,
      messageEn:'Check my receipt.',messageZh:'查回原来的回执。'};
    render();
  }
  top.querySelector('button')?.focus({preventScroll:true});
}

