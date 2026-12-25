import { expect } from '@playwright/test';
import { capture, signIn, test } from './fixture';

for (const role of ['viewer','admin'] as const) test('时尚馆全服规则预览与权限 · '+role, async ({page,gm},info) => {
  const writes:string[]=[];
  page.on('request',r=>{ if (r.method()==='PUT') writes.push(r.url()); });
  await signIn(page.request,gm,role);
  await page.goto(gm.base+'gm/');
  await expect(page.locator('.venue')).toHaveCount(5);
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await button('游戏设置').tap();
  await button('时尚馆').tap();
  const form = page.locator('.fashion-settings');
  const publish=button('发布全服规则');
  const price=form.getByLabel('棉布片单价');
  await expect(form.locator('input[type=number]')).toHaveCount(13);
  await expect(form.locator('select')).toHaveCount(7);
  await expect(form.getByLabel('周末开演时间',{exact:true})).toHaveValue('18:30');
  await expect(price).toHaveValue('2');
  await expect(publish).toBeDisabled();
  if (role==='viewer') {
    await expect(price).toBeDisabled();
    await expect(form.getByLabel('周一主题')).toBeDisabled();
  } else {
    await price.fill('0');
    await expect(page.locator('.error')).toContainText('材料单价');
    await expect(publish).toBeDisabled();
    await price.fill('5');
    await form.getByLabel('周一主题').selectOption('forest');
    await form.getByLabel('设计工资').fill('8');
    await form.getByLabel('周末开演时间',{exact:true}).fill('19:50');
    await page.getByLabel('变更原因').fill('预览时尚馆营业安排');
    const preview=page.locator('.diff');
    await expect(preview).toContainText('停演');
    await expect(preview).toContainText('棉布片单价 2 → 5 币');
    await expect(preview).toContainText('设计工资 7 → 8 币');
    await expect(preview).toContainText('周一主题 校园时光 → 森林');
    await expect(publish).toBeEnabled();
    await publish.tap();
    const dialog=page.getByRole('dialog');
    await expect(dialog).toContainText('停演');
    await dialog.getByRole('button',{name:'取消'}).tap();
    await expect(dialog).toHaveCount(0);
    await button('店铺营业').tap();
    await expect(page.getByLabel('星光时尚馆关门',{exact:true})).toHaveValue('20:00');
    await button('时尚馆').tap();
    await expect(price).toHaveValue('5');
    await button('恢复默认').tap();
    await expect(price).toHaveValue('2');
    await expect(publish).toBeDisabled();
  }
  await capture(page,info,'gm-fashion-'+role);
  expect(writes).toEqual([]);
});
