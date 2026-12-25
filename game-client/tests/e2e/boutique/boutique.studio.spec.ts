import type { Locator, Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { DEFAULT_FASHION_DESIGN, FASHION_CUTS, accessoryReference, designOf, isFashionPiece, pieceReference, type FashionDesign } from '../../../../shared/actor/fashionDesign';
import { carriedStacks, type PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { fashionSteps, gridCell, PEDAL, REMNANT_STEPS } from '../../../src/core/interaction/fashionSteps';
import { testWithClock } from '../clock/fixture';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { leaveHome, visitFromTown } from '../domains/portals';
import {
  coinsOf, expect, expectHealthyPage, expectTouchTargets, expectUniqueIds, outfitOf, ownedItemsOf,
  goHomeZone, readSave, saveUntil, swipeTouch, type SaveSnapshot,
} from '../helpers';
import { payFashionBasket, viewFashionArea } from './fixture';

const test=testWithClock('10:07');
const design:FashionDesign={...DEFAULT_FASHION_DESIGN,pattern:9,ornament:1,edge:2};
const screen='.design-studio';
const arrival=scaledTimeout('ACTOR_ARRIVED',50_000);
type Point = {x:number;y:number};

async function studio(page:Page,bringBag=false) {
  await openScene(page);
  if (bringBag) {
    await goHomeZone(page, 'entryway');
    await wearStarterBackpack(page);
  }
  await leaveHome(page);
  await visitFromTown(page,'boutique');
  await viewFashionArea(page,['clothes','gowns','fitting','beauty','studio'],'fabric');
  return openTable(page);
}
async function openTable(page:Page) {
  await page.locator('[data-boutique-station="fabric"]').tap();
  await page.locator('[data-oam-action="fabric-0"]').tap();
  const root=page.locator(screen);
  await expect(root).toBeVisible({timeout:arrival});
  return root;
}
async function select(root:Locator, key:keyof FashionDesign, value:string|number) {
  await root.locator(`[data-design-tab="${key}"]`).tap();
  const button=root.locator(`[data-design-choice="${key}-${value}"]`);
  if (!await button.count()) await root.getByRole('button',{name:/Next page/}).tap();
  await button.tap();
  await expect(button).toHaveAttribute('aria-pressed','true');
}

async function traceWorkshop(page:Page,root:Locator,info:TestInfo,d:FashionDesign,pet=false) {
  const scene=root.locator('.studio-scene');
  const bounds=await scene.boundingBox();
  if (!bounds) throw new Error('Studio has no visible mat');
  const pt=({x,y}:Point)=>({x:bounds.x+x*bounds.width/1180, y:bounds.y+y*bounds.height/820});
  const item=pt({x:749,y:530});
  const snap=async (name:string)=>{await page.screenshot({path:info.outputPath('70-studio-'+(pet?'pet-':'')+name+'.png')});};
  for (const [index,step] of (pet?REMNANT_STEPS:fashionSteps(d)).entries()) {
    await expect(root).toHaveAttribute('data-studio-step',String(index));
    const walk=root.locator('[data-studio-walk]');
    if (await walk.count()) await walk.tap();
    await expect(root.locator('[data-studio-spot]')).toBeVisible({timeout:arrival});
    await expect(root).toHaveAttribute('data-studio-action',step.action);
    const spot=step.path.map(pt);
    if (step.action==='cloth') await expect(scene.locator('[data-studio-paper]')).toHaveAttribute('data-studio-paper',FASHION_CUTS[d.cutId].pieces[0]);
    if (step.action==='cloth' || step.action==='pin') {
      await swipeTouch(page,item,spot[0],8);
    } else if (step.grid) {
      const grid=step.grid;
      const path=Array.from({length:grid.rows},(_,row)=>{
        const first=pt(gridCell(grid,row*grid.cols)),last=pt(gridCell(grid,(row+1)*grid.cols-1));
        return row%2===0?[first,last]:[last,first];
      }).flat();
      if (step.action==='print') {
        await swipeTouch(page,path[0],path[1],8,{cancel:true});
        await expect(root).toHaveAttribute('data-studio-count','0');
      }
      await swipeTouch(page,path[0],path.at(-1)!,6,{via:path.slice(1,-1),beforeRelease:()=>snap(step.action)});
    } else if (step.action==='cut') {
      await swipeTouch(page,spot[0],spot[0],2,{via:spot.slice(1),beforeRelease:async()=>{
        if (!step.index) {
          const gap=await scene.evaluate(svg=>{
            const center=(selector:string)=>{
              const el=svg.querySelector(selector)!.getBoundingClientRect();
              return {x:el.x+el.width/2,y:el.y+el.height/2};
            };
            const grip=center('[data-k67-grip="right"]'),hand=center('[data-k66-contact="right"]');
            return Math.hypot(grip.x-hand.x,grip.y-hand.y);
          });
          expect(gap).toBeLessThanOrEqual(3);
          await snap('cut');
        }
      }});
      await expect(root.locator('[data-finished-panel]')).toHaveCount(step.index+1);
      if (!step.index) await snap('panel');
    } else if (step.action==='sew') {
      await swipeTouch(page,pt(PEDAL),pt(PEDAL),1,{beforeRelease:async()=>{
        await expect(root).toHaveAttribute('data-studio-count','12');
        await expect(root.locator('[data-studio-feed]')).toHaveAttribute('transform',/translate\(0 -/);
        if (!step.index) await snap('needle');
      }});
    } else {
      await swipeTouch(page,spot[0],spot.at(-1)!,3,{via:spot.slice(1,-1)});
    }
    await expect(root).toHaveAttribute('data-studio-step',String(index+1));
  }
  await expect(root).toHaveAttribute('data-studio-screen','review');
  await snap('seams');
}

test('D01 手工制衣 · 真实触控、取消、逐片裁剪与缝合、核价，免费练习不扣料不产出',async ({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',190_000));
  const root = await studio(page);
  const before = (await readSave(page))!;
  await expect(root).toHaveAttribute('data-studio-cut','D01');
  await expectTouchTargets(page,44,'工坊纸样');
  await expectUniqueIds(page);
  await page.screenshot({path:info.outputPath('70-studio-tray.png')});
  await select(root,'pattern',9); await select(root,'ornament',1); await select(root,'edge',2);
  await root.locator('[data-studio-personal]').tap();
  await expect(root.locator('.studio-cost')).toContainText('9');
  await expect(root.locator('[data-studio-add]')).toHaveCount(3);
  await expect(root.locator('[data-studio-confirm]')).toBeDisabled();
  await page.screenshot({path:info.outputPath('70-studio-quote.png')});
  await root.getByRole('button',{name:/^Practice/}).tap();
  await traceWorkshop(page,root,info,design);
  await root.getByRole('button',{name:/^Turn/}).tap();
  await expect(root.locator('[data-studio-wear]')).toHaveCount(0);
  await root.locator('[data-studio-exit]').tap();
  await expect(root).toHaveCount(0);
  const after = (await readSave(page))!;
  expect(ownedItemsOf(after)).toEqual(ownedItemsOf(before));
  expect(outfitOf(after)).toEqual(outfitOf(before));
  expect(coinsOf(after)).toBe(coinsOf(before));
  expect(after.inventory?.fashionPieces ?? []).toEqual(before.inventory?.fashionPieces ?? []);
  await expectHealthyPage(page);
});

const materials = (save:SaveSnapshot) => carriedStacks(save.inventory?.physical as PhysicalInventoryState,'material');
const collection = (save:SaveSnapshot) => {
  const pieces = save.inventory?.fashionPieces;
  return Array.isArray(pieces) ? pieces.filter(p=>isFashionPiece(p, String(save.profile?.characterId))) : [];
};

test('D01 正品 · 玄关背包、买料找零、制作入柜、余料配饰与本人穿戴', async ({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',350_000));
  const root = await studio(page,true);
  const before = (await readSave(page))!;
  await select(root,'pattern',9); await select(root,'ornament',1); await select(root,'edge',2);
  await root.locator('[data-studio-personal]').tap();
  for (const sku of ['fabric_cotton','thread_card','trim_pack']) await root.locator('[data-studio-add="'+sku+'"]').tap();
  await expect(root.locator('[data-studio-add]')).toHaveCount(0);
  await root.locator('[data-studio-exit]').tap();
  await viewFashionArea(page,['accessories','shoes','separates','checkout'],'checkout');
  await page.locator('[data-boutique-station="checkout"]').tap();
  await page.locator('[data-oam-action="checkout-0"]').tap();
  const receipt = page.locator('.modal-box').filter({has:page.locator('[data-boutique-order]')});
  await expect(receipt).toBeVisible({timeout:arrival});
  await expect(receipt.locator('[data-boutique-line]')).toHaveCount(3);
  expect(await payFashionBasket(page,receipt)).toBe(9);
  await page.getByRole('button',{name:/Keep it/}).tap();
  const afterPay = await saveUntil(page,s=>coinsOf(s)===coinsOf(before)-9 && materials(s).length===3);
  expect(Object.fromEntries(materials(afterPay).map(s=>[s.sku,s.quantity]))).toEqual({fabric_cotton:3,thread_card:1,trim_pack:1});
  await viewFashionArea(page,['separates','shoes','accessories','studio'],'fabric');
  await openTable(page);
  await root.locator('[data-studio-personal]').tap();
  await expect(root.locator('.studio-cost')).toContainText('9');
  await expect(root.locator('[data-studio-add]')).toHaveCount(0);
  await root.locator('[data-studio-confirm="start"]').tap();
  await traceWorkshop(page,root,info,design);
  await root.locator('[data-studio-confirm="finish"]').tap();
  await expect(root.locator('[data-studio-piece]')).toHaveCount(1,{timeout:arrival});
  const made = await saveUntil(page,s=>collection(s).length===1 && !s.inventory?.fashionDraft);
  expect(materials(made)).toHaveLength(0);
  expect(coinsOf(made)).toBe(coinsOf(afterPay));
  const piece = collection(made)[0];
  expect(designOf(piece)).toEqual(design);
  expect(piece.remnantStatus).toBe('unused');
  await page.screenshot({path:info.outputPath('70-studio-collection.png')});
  await root.locator('[data-studio-pet]').tap();
  await traceWorkshop(page,root,info,design,true);
  await root.locator('[data-studio-confirm="pet"]').tap();
  await root.getByRole('button',{name:/Dress my pet/}).tap();
  await expect(root.locator('[data-studio-pet]')).toHaveCount(0);
  await saveUntil(page,s=>s.pet?.accessory===accessoryReference(piece.pieceId));
  await root.locator('[data-studio-wear]').tap();
  await expect(root).toHaveCount(0);
  const afterWear=await saveUntil(page,s=>outfitOf(s).dress===pieceReference(piece.pieceId));
  expect(collection(afterWear)).toHaveLength(1);
  expect(collection(afterWear)[0].remnantStatus).toBe('used');
  expect(coinsOf(afterWear)).toBe(coinsOf(afterPay));
  const room = page.locator('.immersive-scene-root[data-map-id="boutique"]');
  await expect(room.locator('[data-entity="pet"] [data-fashion-pet]').first()).toBeAttached();
  await expect(room.locator('[data-entity="player"] [data-fashion-edge="2"]').first()).toBeAttached();
  await page.screenshot({path:info.outputPath('70-studio-worn.png')});
  await expectHealthyPage(page);
});
