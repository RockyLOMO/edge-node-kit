/**
 * 甜甜圈魔法屋、小镇精品店、我的秘密小屋。
 * 「做一份甜品 → 当小掌柜算账 → 精品店开门 → 用赚到的星星币买家具 → 回家摆出来 → 拍照」是计划里的第一个完整循环。
 */
import {
  act,
  answerCashier,
  closeAllDialogs,
  closeCelebrations,
  coinsOf,
  cookDish,
  cookWholeOrder,
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  finishDish,
  gotoScene,
  metricsOf,
  openApp,
  ownedFurnitureOf,
  ownedItemsOf,
  placedIn,
  playIntroStory,
  readSave,
  recipeNeeds,
  reloadAndContinue,
  roomOfSave,
  saveUntil,
  skillsOf,
  starsOf,
  stickersOf,
  takePlate,
  test,
  unlocksOf,
  type SaveSnapshot,
  dismissNotice,
} from '../e2e/helpers';

const mathSkills = (save: SaveSnapshot) => Object.entries(skillsOf(save)).filter(([id]) => id.startsWith('math.'));
const flags = (save: SaveSnapshot): Record<string, boolean> => (save.progress?.storyFlags ?? {}) as Record<string, boolean>;

test.describe('魔法屋、精品店与小屋（iPad）', () => {

  test('第一轮完整循环：故事里的第一份甜品 → 算账 → 精品店开门 → 买家具和新裙子 → 回家摆出来 → 拍照，刷新后都还在', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);

    // ── 新手故事讲完之前精品店是锁着的：点地图只有一句提示，不弹付费也不弹题目 ──
    await gotoScene(page, 'town');
    const shopBuilding = page.locator('.town-canvas [data-scene="shop"]');
    await expect(shopBuilding).toHaveAttribute('aria-label', '小镇精品店（未开放）');
    await shopBuilding.click();
    await dismissNotice(page, '完成新手故事后开放');
    await expect(page.locator('.town-canvas')).toBeVisible();
    // 直接输入地址也进不去，会被带回小镇
    await gotoScene(page, 'shop');
    await dismissNotice(page, '完成新手故事后开放');
    await expect(page.locator('.town-canvas')).toBeVisible();
    await expect(page.locator('.shop')).toHaveCount(0);
    // 还没开放的建筑只给预览：不会跳去别的页面，也不会当成可以进入的场景
    for (const [scene, name] of [
      ['petpark', /萌宠乐园/],
      ['party', /派对厅/],
    ] as const) {
      await page.locator(`.town-canvas [data-scene="${scene}"]`).click();
      const soon = page.getByRole('dialog', { name });
      await expect(soon).toContainText('现在先去别的地方玩吧');
      await soon.getByRole('button', { name: '知道啦' }).click();
      await expect(page.locator('.town-canvas')).toBeVisible();
    }
    // 魔法花园（P1）是正式场景：去过美妆间和魔法屋才开放。现在只去过家，点它只提示一句
    const gardenBuilding = page.locator('.town-canvas [data-scene="garden"]');
    await expect(gardenBuilding).toHaveAttribute('aria-label', '魔法花园（未开放）');
    await gardenBuilding.click();
    await dismissNotice(page, '去过美妆间和甜品魔法屋后开放');
    await expect(page.locator('.town-canvas')).toBeVisible();
    await gotoScene(page, 'garden');
    await dismissNotice(page, '去过美妆间和甜品魔法屋后开放');
    await expect(page.locator('.town-canvas')).toBeVisible();
    await expect(page.locator('.garden')).toHaveCount(0);

    // ── 新手故事 → 选「做第一份甜品」 ──
    await page.reload();
    await expect(page.locator('.town-canvas')).toBeVisible({ timeout: 15_000 });
    await page.locator('.town-canvas [data-scene="home"]').click();
    await playIntroStory(page, 'cook');
    await expect(page.locator('.bakery')).toBeVisible();
    await expect(page.locator('.order-text')).toContainText('我想要');
    await expectHealthyPage(page);
    const coinsBeforeOrder = coinsOf((await readSave(page))!);
    expect(coinsBeforeOrder).toBe(32);

    // ── 厨房：食材免费不限量；点错材料只是提示，加进去的可以拿回来；做完还没上菜不给钱 ──
    const recipe = (await recipeNeeds(page)).map((x) => x.zh);
    await takePlate(page);
    const labels = await page.locator('.ingredients-grid .ing-tile').evaluateAll((tiles) => tiles.map((t) => t.getAttribute('aria-label') ?? ''));
    const extra = labels.find((label) => !recipe.some((zh) => label.startsWith(`加入${zh}（`)));
    expect(extra, '总能找到一种配方里不用的材料').toBeTruthy();
    await page.locator(`.ingredients-grid .ing-tile[aria-label="${extra}"]`).click();
    await dismissNotice(page, '这个配方里不用');
    expect((await recipeNeeds(page)).every((x) => x.have === 0)).toBe(true);
    await page.getByRole('button', { name: new RegExp(`^加入${recipe[0]}（`) }).click();
    expect((await recipeNeeds(page))[0].have).toBe(1);
    await page.locator('.added-chip').click();
    expect((await recipeNeeds(page))[0].have).toBe(0);
    await finishDish(page);
    await expect(page.locator('.serve-choice')).toContainText('甜品都做好啦');
    expect(coinsOf((await readSave(page))!)).toBe(coinsBeforeOrder);

    // ── 当一回小掌柜：先答错一次（只有温柔提示和魔法提示），再答对 ──
    await page.getByRole('button', { name: /算一算账/ }).click();
    await answerCashier(page, { wrongFirst: true });
    await expect(page.locator('.order-done')).toContainText('上菜成功');
    const reward = page.getByRole('dialog', { name: /完成：第一份甜品/ });
    await expect(reward).toBeVisible();

    const afterOrder = (await readSave(page))!;
    // 听错、算错都不扣奖励：故事奖励 20 星星币一分不少
    expect(coinsOf(afterOrder)).toBe(coinsBeforeOrder + 20);
    expect(starsOf(afterOrder)).toBe(1);
    expect(unlocksOf(afterOrder)).toEqual(['shop']);
    expect(stickersOf(afterOrder)).toContain('st_first_order');
    expect(metricsOf(afterOrder).cooks).toBe(1);
    expect(mathSkills(afterOrder)).toHaveLength(1);
    expect(mathSkills(afterOrder)[0][1]).toEqual({ independent: 0, hinted: 1, skipped: 0 });
    // 下一段故事「挑一件心爱的小物」自动开始
    expect(afterOrder.quests.map((q) => q.templateId)).toEqual(['story_first_decor']);

    // ── 精品店开门了：先看预览再买 ──
    await reward.getByRole('button', { name: /继续故事：挑一件心爱的小物/ }).click();
    await expect(page.locator('.shop')).toBeVisible();
    await expect(page.locator('.scene-hint')).toContainText('挑一件 20 星星币以内的小家具');

    await page.getByRole('tab', { name: /家具/ }).click();
    await page.getByRole('button', { name: '彩虹挂画，10 星星币' }).click();
    const preview = page.getByRole('dialog', { name: '家具预览' });
    await expect(preview).toContainText('彩虹挂画');
    await expect(preview).toContainText('售价 10 星星币');
    await act(page, () => preview.getByRole('button', { name: '买下（10 星星币）' }).click());
    await expect(page.locator('.toast-pill.show')).toContainText('彩虹挂画是你的啦');
    const bought = (await readSave(page))!;
    expect(coinsOf(bought)).toBe(coinsOf(afterOrder) - 10);
    const paintingInstance = ownedFurnitureOf(bought).find((f) => f.furnitureId === 'painting')!;
    expect(paintingInstance).toBeTruthy();
    // 买到的家具先放在收纳箱里，不会自己出现在房间里；已拥有的不再卖第二次
    expect(roomOfSave(bought, 'home').furniture.some((p) => p.furnitureId === 'painting')).toBe(false);
    await expect(page.getByRole('button', { name: '彩虹挂画，已拥有' })).toBeVisible();

    await page.getByRole('tab', { name: /裙子/ }).click();
    await page.getByRole('button', { name: '紫色薰衣草裙，15 星星币' }).click();
    const tryOn = page.getByRole('dialog', { name: '试穿一下' });
    await expect(tryOn).toContainText('紫色薰衣草裙');
    await act(page, () => tryOn.getByRole('button', { name: '买下（15 星星币）' }).click());
    expect(ownedItemsOf((await readSave(page))!)).toContain('dress_purple');

    // 帮店里算账（百以内加法）：用玩具纸币凑出金额，有一点点零花钱
    const beforeHelp = (await readSave(page))!;
    await page.getByRole('button', { name: /帮小熊收银/ }).click();
    const helped = await answerCashier(page, { input: 'money' });
    expect(helped.question).toContain('一共需要多少元');
    const afterHelp = await saveUntil(page, (save) => coinsOf(save) !== coinsOf(beforeHelp), '帮忙收银后应该拿到零花钱');
    expect(coinsOf(afterHelp) - coinsOf(beforeHelp)).toBeGreaterThanOrEqual(2);
    expect(coinsOf(afterHelp) - coinsOf(beforeHelp)).toBeLessThanOrEqual(4);
    expect(skillsOf(afterHelp)['math.add100']).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);

    // 买不起的：只提示还差多少，存档一个字节都不变
    await page.getByRole('tab', { name: /裙子/ }).click();
    await page.getByRole('button', { name: '星光极光裙，50 星星币' }).click();
    const tooExpensive = page.getByRole('dialog', { name: '试穿一下' });
    const revision = Number((await readSave(page))!.profile?.revision);
    await tooExpensive.getByRole('button', { name: /^还差 \d+ 个星星币$/ }).click();
    await dismissNotice(page, '星星币还不够');
    expect((await readSave(page))!.profile?.revision).toBe(revision);
    expect(coinsOf((await readSave(page))!)).toBe(coinsOf(afterHelp));
    // 买不起时只有「去心愿板」一个去处，没有付款按钮
    await expect(tooExpensive.getByRole('button', { name: /买下/ })).toHaveCount(0);
    await tooExpensive.getByRole('button', { name: '关闭' }).click();
    await expectHealthyPage(page);

    // ── 带着新家具回家摆出来 ──
    await page.getByRole('tab', { name: /家具/ }).click();
    await page.getByRole('button', { name: '彩虹挂画，已拥有' }).click();
    const owned = page.getByRole('dialog', { name: '家具预览' });
    await expect(owned).toContainText('你已经拥有它啦');
    await owned.getByRole('button', { name: /回家摆出来/ }).click();
    await expect(page.locator('.room-editor')).toBeVisible();
    await expect(page.locator('.scene-hint')).toContainText('把新家具摆到喜欢的位置');
    await page.getByRole('tab', { name: /摆家具/ }).click();
    const catalogue = page.getByRole('button', { name: /打开家具目录/ });
    if (await catalogue.isVisible()) await catalogue.click();
    await page.getByRole('button', { name: '拿起彩虹挂画' }).click();
    await expect(page.locator('.room-tray')).toContainText('拿着「彩虹挂画」');
    await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#059669');
    const placed = await act(page, () => page.getByRole('button', { name: /放下$/ }).click());
    const paintingPlaced = placedIn(placed, 'home', paintingInstance.instanceId)!;
    expect(paintingPlaced).toMatchObject({ furnitureId: 'painting' });

    // ── 拍一张照片，这段故事讲完 ──
    await gotoScene(page, 'salon');
    await expect(page.locator('.scene-hint')).toContainText('拍一张照片留念');
    await page.getByRole('tab', { name: /拍照/ }).click();
    const shot = await act(page, () => page.getByRole('button', { name: /咔嚓！保存到相册/ }).click());
    expect(shot.album).toHaveLength(1);
    await expect(page.getByRole('dialog', { name: /完成：挑一件心爱的小物/ })).toBeVisible();
    const finished = (await readSave(page))!;
    expect(coinsOf(finished)).toBe(coinsOf(afterHelp) + 15);
    expect(stickersOf(finished)).toContain('st_first_decor');
    expect((finished.progress?.milestones as string[])).toContain('homeowner');
    expect(flags(finished)['done:story_first_decor']).toBe(true);
    // 下一段故事「兔兔的生日派对」自动开始，在魔法屋等她
    expect(finished.quests.map((q) => q.templateId)).toEqual(['story_bunny_birthday']);
    await expect(page.locator('[data-hud="coins"]')).toHaveText(String(coinsOf(finished)));
    await closeAllDialogs(page);

    // ── 刷新之后：金币、买的东西、摆好的家具都在；精品店以后可以直接进 ──
    await reloadAndContinue(page, '.salon');
    const reloaded = (await readSave(page))!;
    expect(coinsOf(reloaded)).toBe(coinsOf(finished));
    expect(ownedItemsOf(reloaded)).toContain('dress_purple');
    expect(placedIn(reloaded, 'home', paintingInstance.instanceId)).toMatchObject({ x: paintingPlaced.x, y: paintingPlaced.y });
    await expect(page.locator('[data-hud="coins"]')).toHaveText(String(coinsOf(finished)));
    await gotoScene(page, 'shop');
    await expect(page.locator('.shop')).toBeVisible();
    await gotoScene(page, 'home');
    await expect(page.locator('.room-canvas .furn[data-def="painting"]')).toBeVisible();
  });

  test('散客订单：不算账也能上菜拿到同样的奖励；自由厨房随便做，作品能存进食谱册；店铺可以布置', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'bakery');
    await expect(page.locator('.order-text')).toContainText('我想要');
    await expectHealthyPage(page);

    // ── 第一位散客：直接端给客人，不做数学 ──
    const before = (await readSave(page))!;
    await cookWholeOrder(page);
    await expect(page.locator('.serve-choice')).toContainText('不算账也照样有奖励');
    await page.getByRole('button', { name: /直接端给客人/ }).click();
    await expect(page.locator('.order-done')).toContainText('上菜成功');
    await expect(page.locator('.order-done')).toContainText('散客留下了星星币');
    const served = (await readSave(page))!;
    expect(coinsOf(served) - coinsOf(before)).toBeGreaterThanOrEqual(5);
    expect(coinsOf(served) - coinsOf(before)).toBeLessThanOrEqual(8);
    expect(starsOf(served)).toBe(starsOf(before) + 1);
    expect(metricsOf(served).orders).toBe(1);
    expect(mathSkills(served)).toEqual([]);
    expect(served.quests.map((q) => q.templateId)).toEqual(['story_new_home']);
    // 第一次做出甜品会得到贴纸，弹窗挡在按钮前面：先关掉
    await closeAllDialogs(page);
    await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);

    // ── 第二位散客：这次算账，一次答对记为「独立完成」 ──
    await page.getByRole('button', { name: /招待下一位客人/ }).click();
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /算一算账/ }).click();
    await answerCashier(page);
    await expect(page.locator('.order-done')).toBeVisible();
    const second = (await readSave(page))!;
    expect(metricsOf(second).orders).toBe(2);
    expect(mathSkills(second)).toHaveLength(1);
    expect(mathSkills(second)[0][1]).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    await expect(page.locator('[data-hud="coins"]')).toHaveText(String(coinsOf(second)));
    await closeAllDialogs(page);

    // ── 自由厨房：没有订单，做一份还没学会的甜品 ──
    await page.getByRole('tab', { name: /自由厨房/ }).click();
    await page.locator('.recipe-tile', { hasText: '焦糖布丁' }).click();
    await cookDish(page);
    await expect(page.getByText('焦糖布丁做好啦！')).toBeVisible();
    expect(((await readSave(page))!.inventory?.recipes as string[]).includes('pudding')).toBe(true);
    await page.getByRole('button', { name: /存进我的食谱册/ }).click();
    const saved = await saveUntil(page, (save) => Array.isArray(save.inventory?.customRecipes) && save.inventory.customRecipes.length === 1);
    expect((saved.inventory?.customRecipes as Array<{ recipe: string }>)[0].recipe).toBe('pudding');
    // 自由创作不计入练习报告
    expect(mathSkills(saved)).toHaveLength(1);
    await closeAllDialogs(page);

    // ── 店铺布置：和家里是两个房间，互不影响 ──
    await page.getByRole('tab', { name: /店铺布置/ }).click();
    await expect(page.locator('.room-canvas')).toBeVisible();
    await page.getByRole('tab', { name: /房间/ }).click();
    await act(page, () => page.getByRole('button', { name: /变成夜晚/ }).click());
    const bakery = await saveUntil(page, (save) => roomOfSave(save, 'bakery').ambience.time === 'night');
    expect(roomOfSave(bakery, 'home').ambience.time).toBe('day');
    await expect(page.locator('.room-svg')).toHaveClass(/is-night/);
    await expectHealthyPage(page);
  });

  test('我的小屋：家具开关、夜晚下雨、房间方案都会保存；只用键盘也能摆家具和开关灯', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    // 摆弄家具攒够次数会弹出「获得新贴纸」之类的庆祝弹窗：每一步操作之前先把它们关掉
    const settle = async () => {
      await closeCelebrations(page);
      await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);
    };

    // ── 互动：点台灯开关、点小床睡觉，状态写进存档 ──
    const stateOf = async (instanceId: string) => placedIn((await readSave(page))!, 'home', instanceId)?.state;
    const lampNode = page.locator('.room-canvas .furn[data-id="f_lamp"]');
    const bedNode = page.locator('.room-canvas .furn[data-id="f_bed"]');
    expect(await lampNode.getAttribute('aria-label')).toBe('星星台灯：按回车开关灯');
    await lampNode.click();
    await expect(lampNode).toHaveAttribute('aria-pressed', 'true');
    expect(await stateOf('f_lamp')).toMatchObject({ on: true });
    await bedNode.click();
    await expect(bedNode).toHaveAttribute('aria-pressed', 'true');
    expect(await stateOf('f_bed')).toMatchObject({ sleeping: true });

    // ── 夜晚、下雨（盖在家具上的暗色和雨点不能挡住点击）：开关在互动模式的右侧「房间控制」里 ──
    await settle();
    await page.getByRole('tab', { name: /互动/ }).click();
    await act(page, () => page.getByRole('button', { name: /天黑了/ }).click());
    await expect(page.locator('.room-svg')).toHaveClass(/is-night/);
    await settle();
    await act(page, () => page.getByRole('button', { name: /下雨了/ }).click());
    await expect(page.locator('.room-svg')).toHaveClass(/is-rainy/);
    const ambience = await saveUntil(page, (save) => {
      const room = roomOfSave(save, 'home').ambience;
      return room.time === 'night' && room.weather === 'rainy';
    });
    expect(metricsOf(ambience).nightPlayed).toBe(1);
    expect(metricsOf(ambience).rainPlayed).toBe(1);
    // ── 房间：没买的主题只会提示，不会换 ──
    await settle();
    await page.getByRole('tab', { name: /房间/ }).click();
    await page.getByRole('button', { name: /^星空小屋/ }).click();
    await dismissNotice(page, '在精品店有售');
    expect(roomOfSave((await readSave(page))!, 'home').themeId).toBe('strawberry');

    // ── 房间方案：保存一套摆法 → 改动 → 一键恢复 → 删除 ──
    const bedNow = async () => placedIn((await readSave(page))!, 'home', 'f_bed')!;
    const flip = async (rotation: number) => {
      await settle();
      await act(page, () => page.getByRole('button', { name: /翻转/ }).click());
      await expect.poll(async () => (await bedNow()).rotation).toBe(rotation);
    };
    await settle();
    await page.getByRole('tab', { name: /摆家具/ }).click();
    await bedNode.click();
    await flip(2);
    // 翻转是来回切换：再点一次翻回正面
    await flip(0);
    await flip(2);
    await settle();
    await page.getByRole('tab', { name: /房间/ }).click();
    await page.getByRole('button', { name: /保存现在的摆法/ }).click();
    const layoutDialog = page.getByRole('dialog', { name: '保存房间方案' });
    await layoutDialog.getByLabel('方案名称').fill('小床靠边');
    await act(page, () => layoutDialog.getByRole('button', { name: /保存/ }).click());
    await expect(layoutDialog).toBeHidden();
    expect(roomOfSave((await readSave(page))!, 'home').layouts.map((l) => l.name)).toEqual(['小床靠边']);
    await settle();
    await page.getByRole('tab', { name: /摆家具/ }).click();
    await bedNode.click();
    await flip(0);
    await settle();
    await page.getByRole('tab', { name: /房间/ }).click();
    await act(page, () => page.locator('.layout-chip .chip-btn', { hasText: '小床靠边' }).click());
    expect((await bedNow()).rotation).toBe(2);
    await settle();
    await act(page, () => page.getByRole('button', { name: '删除方案小床靠边' }).click());
    expect(roomOfSave((await readSave(page))!, 'home').layouts).toEqual([]);

    // ── 只用键盘：切换页签后焦点留在页签上 ──
    const arrangeTab = page.getByRole('tab', { name: /摆家具/ });
    await settle();
    await arrangeTab.focus();
    await page.keyboard.press('Enter');
    await expect(arrangeTab).toHaveAttribute('aria-selected', 'true');
    expect(await arrangeTab.evaluate((el) => document.activeElement === el), '按回车切换页签后焦点应留在页签上').toBe(true);

    // 小床：回车选中 → 方向键移动 → 回车翻转（再按一次翻回来）→ 退格收纳
    await expect(bedNode).toHaveAttribute('tabindex', '0');
    await bedNode.focus();
    // 每按一个键之前确认焦点在小床上：中途弹出的庆祝弹窗先关掉，关掉后应用会把焦点送回小床
    const focusOnBed = () =>
      expect
        .poll(async () => {
          await closeCelebrations(page);
          return bedNode.evaluate((el) => document.activeElement === el);
        }, '焦点应回到小床上')
        .toBe(true);
    await focusOnBed();
    await page.keyboard.press('Enter');
    await expect(page.locator('.room-tray')).toContainText('选中了「草莓小床」');
    await focusOnBed();
    const start = await bedNow();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await bedNow()).x).toBe(start.x + 1);
    await focusOnBed();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await bedNow()).rotation).toBe(start.rotation === 2 ? 0 : 2);
    await focusOnBed();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await bedNow()).rotation).toBe(start.rotation);
    await focusOnBed();
    await page.keyboard.press('Backspace');
    await expect.poll(async () => placedIn((await readSave(page))!, 'home', 'f_bed')).toBeUndefined();
    // 收纳不等于丢掉：还在背包里
    expect(ownedFurnitureOf((await readSave(page))!).some((f) => f.instanceId === 'f_bed')).toBe(true);

    // 从收纳箱拿回来：回车「拿起」后焦点进入画布，回车放下
    await settle();
    await expect
      .poll(() => page.locator('.room-canvas').evaluate((el) => document.activeElement === el), '收纳之后焦点回到画布上')
      .toBe(true);
    const pick = page.getByRole('button', { name: '拿起草莓小床' });
    const catalogue = page.getByRole('button', { name: /打开家具目录/ });
    if (await catalogue.isVisible()) {
      await catalogue.focus();
      await page.keyboard.press('Enter');
    }
    await expect(pick).toBeVisible();
    await pick.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.room-tray')).toContainText('拿着「草莓小床」');
    await expect
      .poll(async () => {
        await closeCelebrations(page);
        return page.locator('.room-canvas').evaluate((el) => document.activeElement === el);
      }, '拿起后焦点应进入画布')
      .toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(async () => placedIn((await readSave(page))!, 'home', 'f_bed')).toBeTruthy();
    await expect(pick).toHaveCount(0);

    // 互动模式下键盘也能开关台灯
    await settle();
    await page.getByRole('tab', { name: /互动/ }).click();
    await lampNode.focus();
    await expect(lampNode).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press(' ');
    await expect(lampNode).not.toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => stateOf('f_lamp')).toMatchObject({ on: false });

    // ── 刷新后开关状态、夜晚下雨都还在 ──
    await reloadAndContinue(page, '.room-editor');
    const reloaded = (await readSave(page))!;
    expect(placedIn(reloaded, 'home', 'f_lamp')?.state).toMatchObject({ on: false });
    // 小床中途被收进收纳箱又摆了出来：重新摆出来的家具开关是关着的
    expect(placedIn(reloaded, 'home', 'f_bed')?.state).toEqual({});
    expect(roomOfSave(reloaded, 'home').ambience).toMatchObject({ time: 'night', weather: 'rainy' });
    await expect(page.locator('.room-svg')).toHaveClass(/is-night/);
    await expect(page.locator('.room-svg')).toHaveClass(/is-rainy/);
    await expectHealthyPage(page);
  });
});
