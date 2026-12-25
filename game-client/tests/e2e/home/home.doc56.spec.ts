import { tapHomeProp, expect, goHomeZone, reloadAndContinue, outfitOf, readSave, saveUntil, test, waitCloudSaved } from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { openScene, whenSettled } from '../domains/fixture';

test('56 玄关脱鞋、赤脚腕踝内芯、云端确认后刷新和复穿 @home', async ({ page }, info) => {
  await openScene(page);
  const before=outfitOf((await readSave(page))!);
  const cabinet=page.locator('[data-home-prop="entryway_shoe_cabinet"]');
  const panel=page.locator('[data-entity-panel="true"][data-target-id="builtin:entryway_shoe_cabinet"]');
  async function change(wear:boolean){
    await goHomeZone(page,'entryway');
    await whenSettled(cabinet);
    await cabinet.tap();
    await expect(panel).toBeVisible({timeout:scaledTimeout('ACTOR_ARRIVED')});
    await panel.locator('[data-bw-item="'+before.shoes+'"]').tap();
    await panel.locator('[data-oam-item-submenu]').getByRole('button',{name:wear?/Wear/:/Take Off/}).tap();
    await saveUntil(page,s=>outfitOf(s).shoes===(wear?before.shoes:'shoes_none'));
    await waitCloudSaved(page);
  }
  await change(false);
  await reloadAndContinue(page, '.room-editor.is-live-home');
  expect(outfitOf((await readSave(page))!)).toMatchObject({shoes:'shoes_none',socks:before.socks});
  const player=page.locator('[data-entity="player"]').first();
  await expect(player.locator('[data-footwear="bare"]:visible').first()).toBeVisible();
  await page.screenshot({path:info.outputPath('bare.png'),scale:'css'});
  // Rasterize the real joint layers in their local frame, independent of hair/clothing occlusion.
  const result=await player.locator('circle[data-joint]').evaluateAll(async nodes=>{
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=64;
    const ctx=canvas.getContext('2d')!;
    let worst=0;
    for(const node of nodes){
      const g=node.parentElement!.cloneNode(true) as Element;
      g.removeAttribute('transform');
      const cy=Number(node.getAttribute('cy'));
      const color=node.getAttribute('fill')!;
      const img=new Image();
      img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="-8 '+(cy-8)+' 16 16">'+g.outerHTML+'</svg>');
      await img.decode();
      ctx.clearRect(0,0,64,64);ctx.drawImage(img,0,0);
      const pixels=ctx.getImageData(28,24,8,16).data;
      for(let i=0;i<pixels.length;i++){
        const j=1+(i%4)*2;
        worst=Math.max(worst,Math.abs(pixels[i]-(i%4===3?255:parseInt(color.slice(j,j+2),16))));
      }
    }
    return {count:nodes.length,worst};
  });
  expect(result.count).toBeGreaterThanOrEqual(12);
  expect(result.worst).toBeLessThan(8);
  await change(true);
  expect(outfitOf((await readSave(page))!)).toMatchObject({shoes:before.shoes,socks:before.socks});
});

test('E56-A01 小屋垂手、跳跃、挥手、坐下起身及牵手释放 @home',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',120000));
  await openScene(page);
  const player=page.locator('[data-entity="player"]');
  const menu=page.locator('[data-target-id="actor:player"]');
  const shot=async(name:string)=>page.screenshot({path:info.outputPath(name+'.png'),scale:'css'});
  const action=async(id:string)=>{
    await player.dispatchEvent('click');
    await expect(menu).toBeVisible();
    const button=menu.locator('[data-oam-action="'+id+'"]');
    for(let i=0;i<3&&!await button.isVisible();i++)await menu.locator('[data-oam-next="true"]').tap();
    await button.tap();
    await expect(menu).toBeHidden();
  };
  await whenSettled(player);
  await shot('rest');
  await expect(player.locator('.layer-hand:visible')).toHaveCount(2);
  for(const id of ['jump','wave','sit_floor','stand_up']){
    await action(id);
    await expect(player).toHaveClass(new RegExp('char-action-'+(id==='stand_up'?'stand':id)));
    if(id==='wave'||id==='jump'){
      const hand=player.locator('.layer-hand[data-hand="left"]:visible');
      const first=await hand.getAttribute('transform');
      await expect.poll(()=>hand.getAttribute('transform')).not.toBe(first);
    }
    await shot(id);
  }
  const point=await player.evaluate(el=>{
    const pt=new DOMPoint(0,-32).matrixTransform((el as SVGGraphicsElement).getScreenCTM()!);
    return {x:pt.x,y:pt.y};
  });
  await page.mouse.move(point.x,point.y);
  await page.mouse.down();
  await page.mouse.move(point.x+120,point.y+24,{steps:12});
  await expect(player).toHaveClass(/is-hand-hold/);
  await expect(player.locator('.layer-hand:visible')).toHaveCount(2);
  await shot('hold');
  await page.mouse.up();
  await expect(player).not.toHaveClass(/is-hand-hold/);
  await expect(player.locator('.layer-hand:visible[transform*="translate"]')).toHaveCount(2);
  await shot('released');
});

test('E56-A01 玄关手提袋左右拿放与衣柜第二只包 @home',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',180000));
  await openScene(page);
  await goHomeZone(page,'entryway');
  const hook=page.locator('[data-rack-hook="1"]');
  const player=page.locator('[data-entity="player"]');
  const arrived=scaledTimeout('ACTOR_ARRIVED',20000);
  await whenSettled(hook);
  const grips=player.locator('.layer-hand[data-grip="handle"]:visible');
  for(const hand of ['left','right']){
    await hook.dispatchEvent('click');
    await page.locator('[data-oam-action="rack_carry_'+hand+'"]').tap({timeout:arrived});
    await expect(grips).toHaveCount(1,{timeout:arrived});
    await expect(grips).toHaveAttribute('data-hand',hand);
    await expect(player.locator('.layer-hand[data-grip="relaxed"]:visible')).toHaveCount(1);
    await page.screenshot({path:info.outputPath('tote-'+hand+'.png'),scale:'css'});
    if(hand==='left'){
      await hook.dispatchEvent('click');
      const hang=page.locator('[data-oam-action^="hang_"]').first();
      await expect.poll(async()=>(await grips.count())===0||(await hang.isVisible()),{timeout:arrived}).toBe(true);
      if(await hang.isVisible())await hang.tap({timeout:arrived});
      await expect(grips).toHaveCount(0,{timeout:arrived});
    }
  }
  await goHomeZone(page,'bedroom');
  await tapHomeProp(page,'wardrobe');
  const panel=page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await expect(panel).toBeVisible({timeout:arrived});
  await panel.locator('[data-oam-tab="bags"]').tap();
  await panel.locator('[data-bw-item="bag_heart"]').first().tap();
  await panel.locator('[data-oam-item-submenu]').getByRole('button',{name:/Carry in Left Hand/i}).tap();
  await expect(grips).toHaveCount(2,{timeout:arrived});
  await expect(player.locator('.layer-hand:visible')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await page.screenshot({path:info.outputPath('both.png'),scale:'css'});
});
test('E56-A01 入浴、出浴、泳衣与双臂恢复 @home',async({page},info)=>{
  await openScene(page);
  await goHomeZone(page,'bathroom');
  const before=outfitOf((await readSave(page))!);
  await tapHomeProp(page,'bath_tub');
  const bath=page.locator('[data-seat-kind="bathtub"]');
  const arrived=scaledTimeout('ACTOR_ARRIVED',20000);
  await page.locator('[data-oam-action="bath"]').tap({timeout:arrived});
  await expect(bath.locator('[data-bath-swimwear="true"]')).toBeVisible({timeout:arrived});
  await expect(bath.locator('.layer-hand')).toHaveCount(2);
  await page.screenshot({path:info.outputPath('bath.png'),scale:'css'});
  await page.locator('[data-home-prop="bath_tub"]').dispatchEvent('click');
  await page.locator('[data-oam-action="bath_end"]').tap({timeout:arrived});
  await expect(bath).toHaveCount(0);
  expect(outfitOf((await readSave(page))!)).toEqual(before);
});
test('E56-A01 宠物抚摸、梳毛和松手 @home',async({page},info)=>{
  await openScene(page);
  const actor=page.locator('[data-entity="player"]');
  const menu=page.locator('[data-target-id="actor:pet"]');
  for(const [id,gesture,grip] of [['pet','pat','open'],['feed','give_toy','support']]){
    await page.locator('[data-entity="pet"]').dispatchEvent('click');
    await expect(menu).toBeVisible();
    await menu.locator('[data-oam-tab="actions"]').tap();
    await menu.locator('[data-oam-action="pet_'+id+'"]').tap();
    const arm=actor.locator('[data-gesture="'+gesture+'"]:visible');
    await expect(arm).toBeVisible({timeout:scaledTimeout('ACTOR_ARRIVED',20000)});
    await expect(arm.locator('.layer-hand[data-hand="left"]')).toHaveAttribute('data-grip',grip);
    await expect(actor.locator('.layer-hand:visible')).toHaveCount(2);
    await page.screenshot({path:info.outputPath(gesture+'.png'),scale:'css'});
    await expect(arm).toHaveCount(0,{timeout:scaledTimeout('UI_READY',5000)});
  }
});
