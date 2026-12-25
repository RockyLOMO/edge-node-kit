/**
 * 家长中心：入口门槛（长按 + 验证）、设置、角色管理、休息提醒、服务端设置重开后生效。
 */
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  content,
  createCharacter,
  dismissGuide,
  dismissNotice,
  expect,
  gateQuestion,
  gotoScene,
  lastClipAfter,
  holdParentButton,
  listProfiles,
  openApp,
  openParentCenter,
  parentTab,
  passGate,
  readSave,
  reloadAndContinue,
  saveUntil,
  test,
  typeGateAnswer,
  waitResourcesReady,
} from '../helpers';
import { blueDressHanger } from '../boutique/visit';
import { enterTownBuilding } from '../domains/portals';

const parentGate = (page: Page) => page.getByRole('dialog', { name: '家长验证' });

/** 换声音要先把那一套下载好（完整的两套各有近 6000 个片段）：等到存档里真的换了，最多等 3 分钟 × 倍率 */
const waitVoice = (page: Page, id: string) => expect.poll(async () => (await readSave(page))?.settings?.voiceEn, { timeout: scaledTimeout('RESOURCE_READY', 180_000) }).toBe(id);

test.describe('家长中心（iPad）', () => {

  test('入口：短按、按不到 3 秒都进不去；按满 3 秒还要过一道乘法题，答错可以重来，关掉仍在小屋；键盘也能长按', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    const press = async (ms: number) => {
      const box = (await page.locator('.parent-btn').boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(ms);
      await page.mouse.up();
    };
    // 短按：什么也不发生。按满 3 秒才触发，所以要真的等过 3 秒再看（真实时间语义，不按机器倍率缩放）
    await press(150);
    await page.waitForTimeout(3200);
    await expect(parentGate(page)).toHaveCount(0);
    await expect(page.locator('.room-editor')).toBeVisible();
    // 按住但不到 3 秒就松手（同上：等过 3 秒的长按门槛再看）
    await press(1600);
    await page.waitForTimeout(3200);
    await expect(parentGate(page)).toHaveCount(0);

    // 按满 3 秒：出现验证
    const box = (await page.locator('.parent-btn').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect(parentGate(page)).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    await page.mouse.up();
    // 题目是两位数乘一位数，7 岁孩子一般还不会
    const question = await gateQuestion(page);
    expect(question.product).toBeGreaterThanOrEqual(78);
    // 答错：提示再试一次，不进入
    await typeGateAnswer(page, question.product === 0 ? 1 : question.product + 1);
    await expect(parentGate(page).locator('.gate-display')).toHaveText('再试一次');
    await expect(page.locator('.parent .parent-body .parent-tab')).toHaveCount(0);
    // 关掉验证：仍在小屋，不留在半空的家长页
    await parentGate(page).getByRole('button', { name: '关闭' }).click();
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible();
    await expect(page.locator('.parent')).toHaveCount(0);

    // 键盘：聚焦后按住回车同样有效
    await page.locator('.parent-btn').focus();
    await page.keyboard.down('Enter');
    await expect(parentGate(page)).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    await page.keyboard.up('Enter');
    await passGate(page);
    await expect(page.locator('.parent')).toContainText('家长中心 · 账号');
    await expect(page.locator('.parent')).toContainText('连续 5 关独立且快速过关自动升级');
    await parentTab(page, /练习报告/);
    await expect(page.locator('.parent')).toContainText('报告只描述练习情况，不是能力评价');
    await parentTab(page, /账号/);
    await expect(page.locator('.parent')).toContainText('同一角色只在一个页面记录进度');
    await expect(page.getByRole('button', { name: /导出|导入|恢复/ })).toHaveCount(0);
    // 家长中心里没有任何广告、外链或购买入口
    for (const name of [/角色/, /练习报告/, /设置/, /账号/]) {
      await parentTab(page, name);
      expect(await page.locator('.parent a[href], .parent iframe, .parent [src^="http"]').count(), `${name} 页签`).toBe(0);
    }
  });

  test('设置：课程范围、心愿比例、休息时间、声音动效都会保存；设了 PIN 以后用 PIN 进，输错不进', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await openParentCenter(page);
    await parentTab(page, /设置/);

    await page.getByRole('button', { name: '二年级', exact: true }).click();
    await page.getByRole('button', { name: '偏英语', exact: true }).click();
    await page.getByRole('button', { name: '20 分钟', exact: true }).click();
    const tuned = await saveUntil(page, (save) => save.settings?.curriculum === 'g2' && save.settings?.subjectRatio === 'english' && save.settings?.restMinutes === 20);
    expect(tuned.settings).toMatchObject({ curriculum: 'g2', subjectRatio: 'english', restMinutes: 20 });
    await expect(page.getByRole('button', { name: '二年级', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: '偏英语', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: '20 分钟', exact: true })).toHaveAttribute('aria-pressed', 'true');
    // 关掉动效：页面随之进入「减少动效」状态
    await page.getByLabel(/动画与粒子特效/).uncheck();
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'off');
    await saveUntil(page, save => save.settings?.motion === false);
    await page.getByLabel(/动画与粒子特效/).check();
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'on');

    await saveUntil(page, save => save.settings?.motion === true);

    // ── 设置 PIN：太短不收；设好后离开再进要输入 ──
    await page.getByRole('button', { name: /设置 PIN/ }).click();
    const pinDialog = page.getByRole('dialog', { name: '设置家长 PIN' });
    await pinDialog.getByLabel('新的 PIN').fill('12');
    await pinDialog.getByRole('button', { name: '保存' }).click();
    await dismissNotice(page, 'PIN 至少 4 位数字');
    // 弹窗还开着，可以接着改
    await pinDialog.getByLabel('新的 PIN').fill('2468');
    await pinDialog.getByRole('button', { name: '保存' }).click();
    await expect(pinDialog).toBeHidden();
    await saveUntil(page, save => save.settings?.parentPin === '2468');
    await expect(page.locator('.parent')).toContainText('PIN 随角色保存');

    await page.getByRole('button', { name: '回到小镇地图' }).click();
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible();
    await holdParentButton(page);
    await expect(parentGate(page).locator('.pin-dots')).toBeVisible();
    await expect(parentGate(page).locator('.gate-question')).toHaveCount(0);
    await passGate(page, '0000');
    await expect(parentGate(page).locator('.pin-dots')).toHaveClass(/shake/);
    await expect(parentGate(page).locator('.pin-dot.filled')).toHaveCount(0);
    await expect(page.locator('.parent .parent-body .parent-tab')).toHaveCount(0);
    await passGate(page, '2468');
    await expect(page.locator('.parent .parent-body .parent-tab')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'on');

    // ── 练习报告：没有记录时如实说「还没有」 ──
    await parentTab(page, /练习报告/);
    await expect(page.locator('.report-table')).toContainText('独立完成');
    await expect(page.locator('.parent')).toContainText('还没有练习记录');
  });

  test('英语朗读的声音：三套声音和「设备自带」可以在设置里切换、试听；游戏里读的就是选中的那一套，刷新后还在', async ({ page }) => {
    const voices = content.manifest.voices ?? [];
    expect(voices.length).toBeGreaterThanOrEqual(3);
    const label = (id: string) => voices.find((v) => v.id === id)!.label;
    const chip = (id: string) => page.getByRole('button', { name: label(id), exact: true });
    const preview = () => page.getByRole('button', { name: '试听选中的英语单词声音' }).click();
    /** 游戏播放了哪段语音：预加载之后音频从缓存播放，没有网络请求可看，VoiceEngine 把最后播放的片段记在 <html data-last-clip> 上 */
    const waitClip = async (name: string, trigger: () => Promise<void>) => {
      const [voice, key] = name.split('/');
      expect(await lastClipAfter(page, trigger), `应该播放语音片段 ${name}`).toBe(`voice.${voice}.${key}`);
    };
    const noClip = async (trigger: () => Promise<void>) => {
      expect(await lastClipAfter(page, trigger, 900), '不应播放语音片段').toBe('');
    };

    const checkDress = async (voice?: string) => {
      const {rack, dress} = await blueDressHanger(page);
      if (voice) await waitClip(`${voice}/blue-dress`, () => dress.tap());
      else await noClip(() => dress.tap());
      await expect(dress).toHaveAttribute('aria-pressed', 'true');
      await rack.locator('[data-boutique-close]').tap();
      await expect(rack).toBeHidden();
    };
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    const defaultId = content.defaultVoice();
    const other = voices.find((v) => v.id !== defaultId)!;
    expect(defaultId).not.toBe('system');

    // 新角色用清单里的默认声音：点一件衣服，读的是这套声音里的音频
    expect((await readSave(page))!.settings?.voiceEn).toBe(defaultId);
    await checkDress(defaultId);

    // 家长中心：默认声音是选中的；换另一套并试听，读的是这套的片段；选「设备自带」后试听不再读片段
    await openParentCenter(page);
    await parentTab(page, /设置/);
    await expect(chip(defaultId)).toHaveAttribute('aria-pressed', 'true');
    await chip(other.id).click();
    await waitVoice(page, other.id);
    await expect(chip(other.id)).toHaveAttribute('aria-pressed', 'true');
    await waitClip(`${other.id}/strawberry`, preview);
    await page.getByRole('button', { name: '设备自带', exact: true }).click();
    await expect(page.getByRole('button', { name: '设备自带', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect((await saveUntil(page, (save) => save.settings?.voiceEn === 'system', '选「设备自带」没有保存')).settings?.voiceEn).toBe('system');
    await noClip(preview);

    // 回到游戏：选「设备自带」时点衣服不读语音片段
    await page.getByRole('button', { name: '回到小镇地图' }).click();
    await expect(page.locator('.btq-world')).toBeVisible();
    await checkDress();

    // 再选回另一套声音：读的是这套声音的片段，刷新后设置还在
    await openParentCenter(page);
    await parentTab(page, /设置/);
    await chip(other.id).click();
    await waitVoice(page, other.id);
    await expect(chip(other.id)).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '回到小镇地图' }).click();
    await expect(page.locator('.btq-world')).toBeVisible();
    await reloadAndContinue(page, '.btq-world');
    expect((await readSave(page))!.settings?.voiceEn).toBe(other.id);
    // 重新打开时这一套近 6000 个片段要逐个查缓存，查完之前朗读先走设备语音：等页面自己报「资源就绪」再验证
    await waitResourcesReady(page);
    await checkDress(other.id);
  });

  test('默认声音换过之后：还停在上一任默认声音上的角色，家长中心有「换成新声音」；点了先下载好再切回默认，不打断别的设置', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    const voices = content.manifest.voices ?? [];
    const main = voices.find((v) => v.role === 'main')!;
    // 默认声音换成 maisie 之前，新角色默认用的是 cori-bright
    const previous = voices.find((v) => v.id === 'cori-bright')!;
    expect(main.id).not.toBe(previous.id);
    const chip = (id: string) => page.getByRole('button', { name: voices.find((v) => v.id === id)!.label, exact: true });
    const switchButton = page.getByRole('button', { name: '把朗读声音换成新的默认声音' });

    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await closeAllDialogs(page);

    // 用默认声音的角色没有这个入口；换成上一任默认声音之后出现，并说明现在的默认是哪一套
    //（换过去要先把那一套近 6000 个片段下载好，所以等存档）
    await openParentCenter(page);
    await parentTab(page, /设置/);
    await expect(switchButton).toHaveCount(0);
    await chip(previous.id).click();
    await waitVoice(page, previous.id);
    await expect(page.locator('.parent')).toContainText(`默认的朗读声音现在是「${main.label}」`);
    // 点了之后换回默认声音，入口随之消失
    await switchButton.click();
    await waitVoice(page, main.id);
    await expect(chip(main.id)).toHaveAttribute('aria-pressed', 'true');
    await expect(switchButton).toHaveCount(0);
  });

  test('删除角色要输入昵称确认；昵称不对不删；删掉别的角色不影响正在玩的，删掉正在玩的会回到角色选择', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小草莓' });
    await dismissGuide(page);

    await openParentCenter(page);
    await parentTab(page, /角色/);
    await page.getByRole('button', { name: /新建角色/ }).click();
    await createCharacter(page, { nickname: '小云朵' }, true);
    await dismissGuide(page);
    const me = (await listProfiles(page))[0].characterId;

    // ── 正在玩小云朵，删掉不玩的小草莓 ──
    await openParentCenter(page);
    await parentTab(page, /角色/);
    await page.locator('.profile-row', { hasText: '小草莓' }).getByRole('button', { name: '删除', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '删除角色「小草莓」？' });
    await expect(confirm).toContainText('且无法恢复');
    await confirm.getByLabel('输入昵称以确认删除').fill('小云朵');
    await confirm.getByRole('button', { name: '确认删除' }).click();
    await dismissNotice(page, '昵称不一致，没有删除');
    expect((await listProfiles(page)).map((p) => p.nickname).sort()).toEqual(['小云朵', '小草莓']);
    // 弹窗还开着，改对昵称再删
    await confirm.getByLabel('输入昵称以确认删除').fill('小草莓');
    await confirm.getByRole('button', { name: '确认删除' }).click();
    await expect(confirm).toBeHidden();
    await expect(page.locator('.toast-pill.show')).toContainText('角色已删除');
    expect((await listProfiles(page)).map((p) => p.nickname)).toEqual(['小云朵']);
    expect((await listProfiles(page))[0].characterId).toBe(me);
    // 正在玩的小云朵不受影响，还留在家长中心里
    await expect(page.locator('.profile-row', { hasText: '正在游玩' })).toBeVisible();

    // ── 删掉正在玩的角色：回到角色选择，一个角色都不剩 ──
    await page.locator('.profile-row', { hasText: '小云朵' }).getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('dialog', { name: '删除角色「小云朵」？' }).getByLabel('输入昵称以确认删除').fill('小云朵');
    await page.getByRole('dialog', { name: '删除角色「小云朵」？' }).getByRole('button', { name: '确认删除' }).click();
    await expect(page.locator('.profiles')).toBeVisible();
    await expect(page.locator('.profile-card[data-profile]')).toHaveCount(0);
    expect(await listProfiles(page)).toEqual([]);
  });

  test('玩到家长设定的时间进入「晚安模式」：没有直接继续的出口，家长验证通过才能接着玩，进度都在', async ({ page }) => {
    await page.clock.install();
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'town');
    await openParentCenter(page);
    await parentTab(page, /设置/);
    await page.getByRole('button', { name: '10 分钟', exact: true }).click();
    await saveUntil(page, (save) => save.settings?.restMinutes === 10);
    await page.getByRole('button', { name: '回到小镇地图' }).click();
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    // 41 号重写小镇后，回小屋不再是点地图上的入口：移到小屋街区、点立面、点「走过去进入」（和四域用例共用同一个门户助手）
    await enterTownBuilding(page, 'home');
    await expect(page.locator('.room-editor')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
    // 41 号（Doc 37）起顶栏只放钱包图标、不再写金币数字：「进度都在」改看钱包按钮上的余额在家长验证前后一致
    // （原来的写法是写死 25；现在第一次走到小镇、美妆间等还会发首次到访的奖励，数字不再是固定值）
    const wallet = page.locator('[data-hud="wallet"]');
    const walletBefore = (await wallet.getAttribute('aria-label'))!;
    expect(walletBefore).toMatch(/星光币/);

    // 时间到了
    await page.clock.fastForward('10:05');
    const night = page.getByRole('dialog', { name: '晚安模式' });
    await expect(night).toBeVisible();
    await expect(night).toContainText('进度都保存好了');
    await expect(night).toContainText('家长带我继续');
    // 没有关闭按钮，也没有「再玩一会儿」之类的诱导
    await expect(night.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0);
    await expect(night.getByRole('button')).toHaveCount(2);
    // 时间没到之前不会弹
    await page.clock.resume();

    // 家长验证没通过：仍然留在晚安模式
    await night.getByRole('button', { name: /家长带我继续/ }).click();
    await parentGate(page).getByRole('button', { name: '关闭' }).click();
    await expect(page.getByRole('dialog', { name: '晚安模式' })).toBeVisible();

    // 通过之后回到游戏，重新开始计时
    await page.getByRole('dialog', { name: '晚安模式' }).getByRole('button', { name: /家长带我继续/ }).click();
    await passGate(page);
    await expect(page.getByRole('dialog', { name: '晚安模式' })).toHaveCount(0);
    await expect(page.locator('.room-editor')).toBeVisible();
    await expect(wallet).toHaveAttribute('aria-label', walletBefore);

    // 又到了：这次去休息 → 回到角色选择，下次还能继续
    await page.clock.fastForward('10:05');
    await expect(page.getByRole('dialog', { name: '晚安模式' })).toBeVisible();
    await page.getByRole('dialog', { name: '晚安模式' }).getByRole('button', { name: /我去休息啦/ }).click();
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await expect(page.locator('.profile-card[data-profile]')).toHaveCount(1);
  });

  test('当前角色的声音设置经服务端保存，重新打开后仍然生效', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await closeAllDialogs(page);
    const sound = page.locator('[data-hud="sound"]');
    await expect(sound).toHaveAttribute('aria-label', /声音：开/);
    const receipt = page.waitForResponse(res => res.url().endsWith('/actions') && res.ok()
      && res.request().postDataJSON().actions.some((entry: { action: { type: string } }) => entry.action.type === 'setSettings'));
    await sound.tap();
    await receipt;
    await saveUntil(page, save => save.settings?.sound === false);
    await reloadAndContinue(page, '[data-hud="sound"]');
    await expect(sound).toHaveAttribute('aria-label', /声音：关/);
    await expect(page.locator('[data-cache-warning],[data-save-state]')).toHaveCount(0);
  });
});
