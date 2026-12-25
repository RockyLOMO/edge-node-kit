/**
 * P1 新场景「魔法花园」和跨场景故事「魔法花园下午茶」（docs/old-game/03 第四节）：
 * 开放条件、播种 → 浇水 → 晒太阳 → 采摘、花束订单（听英语 + 数数）、自由插花、刷新后都在；
 * 以及从花园出发，经过魔法屋、美妆间，再回来拍照的整段故事。
 */
import type { Page } from '@playwright/test';
import { FLOWERS } from '../../src/core/garden';
import {
  answerCashier,
  closeAllDialogs,
  closeCelebrations,
  cookWholeOrder,
  coinsOf,
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  gotoScene,
  openApp,
  playIntroStory,
  readSave,
  reloadAndContinue,
  saveUntil,
  starsOf,
  stickersOf,
  test,
  unlocksOf,
  type SaveSnapshot,
  dismissNotice,
} from '../e2e/helpers';

interface GardenRow {
  plots: Array<{ id: number; flower: string | null; stage: number }>;
  flowers: Record<string, number>;
  bouquets: number;
}
const gardenOf = (save: SaveSnapshot): GardenRow => save.garden as unknown as GardenRow;
const flags = (save: SaveSnapshot): Record<string, boolean> => (save.progress?.storyFlags ?? {}) as Record<string, boolean>;
const stepOf = (save: SaveSnapshot, templateId: string): number | undefined => {
  const step = save.quests.find((q) => q.templateId === templateId)?.stepIndex;
  return typeof step === 'number' ? step : undefined;
};

/** 在苗圃里把一块空地种到开花，再采下来（4 次点击：播种、浇水、晒太阳、采摘） */
async function growFlower(page: Page, plotIndex: number, zh: string, en: string): Promise<void> {
  await closeCelebrations(page);
  await page.getByRole('button', { name: new RegExp(`^${zh}的种子（${en}）`) }).click();
  const plot = page.locator(`.plot-tile[data-plot="${plotIndex}"]`);
  const name = (state: string): string => `第 ${plotIndex + 1} 块花圃：${state}`;
  await expect(plot).toHaveAccessibleName(name('空地，点我种花'));
  await plot.click();
  await expect(plot).toHaveAccessibleName(name(`${zh}，该浇水了`));
  await expect(plot.locator('svg')).toHaveClass(/plot-stage-1/);
  await plot.click();
  await expect(plot).toHaveAccessibleName(name(`${zh}，该晒太阳了`));
  await expect(plot.locator('svg')).toHaveClass(/plot-stage-2/);
  await plot.click();
  await expect(plot).toHaveAccessibleName(name(`${zh}开花啦，快来采摘`));
  await expect(plot.locator('svg')).toHaveClass(/plot-stage-3/);
  await plot.click();
  await expect(page.locator('.toast-pill.show')).toContainText(`摘到了 2 朵${zh}`);
  await expect(plot).toHaveAccessibleName(name('空地，点我种花'));
  await closeCelebrations(page);
}

/** 花篮里某种花不够「要几朵」时，回苗圃再种几块（每次采 2 朵） */
async function makeSure(page: Page, en: string, zh: string, want: number): Promise<void> {
  for (let guard = 0; guard < 4; guard++) {
    const save = (await readSave(page))!;
    if ((gardenOf(save).flowers[en] ?? 0) >= want) return;
    const free = gardenOf(save).plots.find((p) => p.stage === 0);
    expect(free, '应该还有空着的花圃').toBeTruthy();
    await page.getByRole('tab', { name: /种花苗圃/ }).click();
    await growFlower(page, free!.id, zh, FLOWER[en][1]);
    await page.getByRole('tab', { name: /花束包装台/ }).click();
  }
}

const FLOWER: Record<string, [string, string]> = { rose: ['红玫瑰', 'rose'], tulip: ['粉郁金香', 'tulip'], sunflower: ['黄向日葵', 'sunflower'], lily: ['白百合', 'lily'], daisy: ['白雏菊', 'daisy'], lavender: ['紫薰衣草', 'lavender sprig'], carnation: ['粉康乃馨', 'carnation'], bluebell: ['蓝风铃花', 'bluebell'] };

test.describe('魔法花园（iPad）', () => {

  test('去过美妆间和魔法屋才开放；种花、采摘、花篮、花束订单都存进存档，刷新后还在；包错的花束不扣花也不扣钱', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'town');
    // 只去过家：花园还没开
    await expect(page.locator('.town-canvas [data-scene="garden"]')).toHaveAttribute('aria-label', '魔法花园（未开放）');
    await gotoScene(page, 'salon');
    await expect(page.locator('.salon')).toBeVisible();
    expect(unlocksOf((await readSave(page))!)).not.toContain('garden');
    await gotoScene(page, 'bakery');
    const unlocked = await saveUntil(page, (save) => unlocksOf(save).includes('garden'), '两个店都去过以后花园应该开放');
    await expect(page.locator('.toast-pill.show')).toContainText('魔法花园开张啦');
    expect(gardenOf(unlocked).plots).toEqual([0, 1, 2, 3].map((id) => ({ id, flower: null, stage: 0 })));
    await gotoScene(page, 'town');
    await expect(page.locator('.town-canvas [data-scene="garden"]')).toHaveAttribute('aria-label', '魔法花园');
    await page.locator('.town-canvas [data-scene="garden"]').click();
    await expect(page.locator('.garden')).toBeVisible();
    await expect(page.locator('.plot-tile')).toHaveCount(4);
    await expect(page.locator('.seed-chip')).toHaveCount(8);
    await expectHealthyPage(page);

    // 种一块郁金香、两块玫瑰：花篮里粉郁金香 2 朵、红玫瑰 4 朵
    await growFlower(page, 0, '粉郁金香', 'tulip');
    await growFlower(page, 1, '红玫瑰', 'rose');
    await growFlower(page, 2, '红玫瑰', 'rose');
    const grown = await saveUntil(page, (save) => gardenOf(save).flowers.rose === 4);
    expect(gardenOf(grown).flowers).toEqual({ rose: 4, tulip: 2, sunflower: 0, lily: 0, daisy: 0, lavender: 0, carnation: 0, bluebell: 0 });
    expect(gardenOf(grown).plots.every((p) => p.stage === 0)).toBe(true);
    expect((grown.progress?.metrics as Record<string, number>).harvests).toBe(3);
    // 选中的种子读英文
    await page.getByRole('button', { name: /^白百合的种子/ }).click();
    await expect(page.locator('.seed-chip', { hasText: '白百合' })).toHaveAttribute('aria-pressed', 'true');

    // 花束包装台：一星花束
    await page.getByRole('tab', { name: /花束包装台/ }).click();
    await page.getByRole('button', { name: /接一单轻松花束/ }).click();
    const order = page.locator('.garden-order');
    await expect(order.locator('.tier-badge')).toHaveClass(/tier-1/);
    await expect(order.locator('.serve-en')).toHaveText(/^I want [2-4] (red|pink|yellow|white|purple|blue) (roses|tulips|sunflowers|lilies|daisies|lavender sprigs|carnations|bluebells), please!$/);
    await expect(order.locator('.bouquet-line')).toHaveCount(1);
    const line = order.locator('.bouquet-line').first();
    const want = Number((await line.locator('.bouquet-count').innerText()).match(/要 (\d+)/)![1]);
    const flowerEn = (await line.locator('.bouquet-name small').innerText()).trim();
    const { id: flowerId, zh, colorEn } = FLOWERS.find((f) => f.en === flowerEn)!;
    await makeSure(page, flowerId, zh, want);
    const beforeWrong = (await readSave(page))!;
    // 少放几朵就交：只有温柔提示，花还在花篮里
    await line.getByRole('button', { name: `放进去一朵${zh}` }).click();
    await expect(line.locator('.bouquet-count')).toHaveText(`篮里 1 / 要 ${want}`);
    await order.getByRole('button', { name: /包装送给客人/ }).click();
    await dismissNotice(page, '再数一数');
    expect(gardenOf((await readSave(page))!)).toEqual(gardenOf(beforeWrong));
    expect(coinsOf((await readSave(page))!)).toBe(coinsOf(beforeWrong));
    for (let i = 1; i < want; i++) await line.getByRole('button', { name: `放进去一朵${zh}` }).click();
    await expect(line.locator('.bouquet-count')).toHaveText(`篮里 ${want} / 要 ${want}`);
    // 「−」能拿回来，「+」不会超过花篮里有的数量
    await line.getByRole('button', { name: `拿出一朵${zh}` }).click();
    await expect(line.locator('.bouquet-count')).toHaveText(`篮里 ${want - 1} / 要 ${want}`);
    await line.getByRole('button', { name: `放进去一朵${zh}` }).click();
    const before = (await readSave(page))!;
    await order.getByRole('button', { name: /包装送给客人/ }).click();
    // 包好的一瞬间从按钮飞出 4 枚金币（一星单）；星星币到账后顶部栏的徽章弹一下
    await expect(page.locator('#fx-layer .fx-coin-fly')).toHaveCount(4);
    await expect(page.locator('#fx-layer .fx-coin-fly svg')).toHaveCount(4);
    await expect(page.locator('.hud-coins .stat-badge.is-bump')).toHaveCount(1);
    // 包好以后顶部会提示「+N 星星币」，所以这里直接看存档
    const done = await saveUntil(page, (save) => gardenOf(save)?.bouquets === 1);
    const gained = coinsOf(done) - coinsOf(before);
    expect(gained).toBeGreaterThanOrEqual(6);
    expect(gained).toBeLessThanOrEqual(9);
    expect(starsOf(done)).toBe(starsOf(before) + 1);
    expect(gardenOf(done).flowers[flowerId]).toBe(gardenOf(before).flowers[flowerId] - want);
    // 包错过一次：花名、颜色词和数数都记成「提示后完成」
    const learned = done.learning?.skills as Record<string, { independent: number; hinted: number; skipped: number }>;
    expect(learned[`en.word.${flowerId}`]).toEqual({ independent: 0, hinted: 1, skipped: 0 });
    expect(learned[`en.word.${colorEn}`]).toEqual({ independent: 0, hinted: 1, skipped: 0 });
    expect(learned['math.count']).toEqual({ independent: 0, hinted: 1, skipped: 0 });

    // 二色大花束：2 种花、4–11 朵，12–16 币
    await page.getByRole('button', { name: /接一单双色大花束/ }).click();
    await expect(order.locator('.tier-badge')).toHaveClass(/tier-2/);
    await expect(order.locator('.serve-en')).toHaveText(/^Pick [2-6] (red|pink|yellow|white|purple|blue) (roses|tulips|sunflowers|lilies|daisies|lavender sprigs|carnations|bluebells) and [2-5] (red|pink|yellow|white|purple|blue) (roses|tulips|sunflowers|lilies|daisies|lavender sprigs|carnations|bluebells) for my basket!$/);
    await expect(order.locator('.bouquet-line')).toHaveCount(2);
    const wants: Array<[string, number]> = [];
    for (const l of await order.locator('.bouquet-line').all()) {
      const name = (await l.locator('.bouquet-name small').innerText()).trim();
      const flower = FLOWERS.find((f) => f.en === name)!;
      wants.push([flower.id, Number((await l.locator('.bouquet-count').innerText()).match(/要 (\d+)/)![1])]);
    }
    expect(wants[0][0]).not.toBe(wants[1][0]);
    for (const [en, count] of wants) await makeSure(page, en, FLOWER[en][0], count);
    for (const [index, [en, count]] of wants.entries()) {
      for (let i = 0; i < count; i++) await order.locator('.bouquet-line').nth(index).getByRole('button', { name: `放进去一朵${FLOWER[en][0]}` }).click();
    }
    await expect(order.locator('.chip', { hasText: '包装纸上现在一共' })).toContainText(`包装纸上现在一共 ${wants.reduce((n, w) => n + w[1], 0)} 朵`);
    const before2 = (await readSave(page))!;
    await order.getByRole('button', { name: /包装送给客人/ }).click();
    const done2 = await saveUntil(page, (save) => gardenOf(save)?.bouquets === 2);
    expect(coinsOf(done2) - coinsOf(before2)).toBeGreaterThanOrEqual(12);
    expect(coinsOf(done2) - coinsOf(before2)).toBeLessThanOrEqual(16);
    expect(starsOf(done2)).toBe(starsOf(before2) + 2);
    for (const [en, count] of wants) expect(gardenOf(done2).flowers[en], en).toBe(gardenOf(before2).flowers[en] - count);
    await expectHealthyPage(page);

    // 自由插花：不计分、没有对错，也没有奖励。先去苗圃采两种刚才没用到的花
    await page.getByRole('tab', { name: /种花苗圃/ }).click();
    await growFlower(page, 0, '白百合', 'lily');
    await growFlower(page, 1, '黄向日葵', 'sunflower');
    await page.getByRole('tab', { name: /花束包装台/ }).click();
    await page.getByRole('button', { name: /自由插花/ }).click();
    await page.getByRole('button', { name: /插好啦/ }).click();
    await dismissNotice(page, '先放几朵花');
    await expect(page.locator('.bouquet-svg.is-empty')).toBeVisible();
    const freeBefore = (await readSave(page))!;
    const leftOver = Object.values(gardenOf(freeBefore).flowers).reduce((n, v) => n + v, 0) as number;
    expect(leftOver, '花篮里应该有刚采的百合和向日葵').toBeGreaterThanOrEqual(4);
    for (const [en, [zh]] of Object.entries(FLOWER)) {
      for (let i = 0; i < gardenOf(freeBefore).flowers[en]; i++) await page.locator('.bouquet-line', { hasText: zh }).getByRole('button', { name: `放进去一朵${zh}` }).click();
    }
    // 加号不会超过花篮里有的数量：花篮里每种花都放完了，再点也没用
    await expect(page.locator('.chip', { hasText: '一共' })).toContainText(`一共 ${leftOver} 朵`);
    await expect(page.locator('.bouquet-plus:not(:disabled)')).toHaveCount(0);
    await page.getByRole('button', { name: /插好啦/ }).click();
    await expect(page.locator('.toast-pill.show')).toContainText('好漂亮的一束花');
    expect(coinsOf((await readSave(page))!)).toBe(coinsOf(freeBefore));
    // 自由插花不动花篮里的花
    expect(gardenOf((await readSave(page))!).flowers).toEqual(gardenOf(freeBefore).flowers);
    await expect(page.locator('.bouquet-svg:not(.is-empty)')).toBeVisible();

    // 刷新后：花圃、花篮、包好的花束数都在
    const last = (await readSave(page))!;
    await reloadAndContinue(page, '.garden');
    expect(gardenOf((await readSave(page))!)).toEqual(gardenOf(last));
    await expect(page.locator('.plot-tile')).toHaveCount(4);
  });

  test('跨场景故事「魔法花园下午茶」：和桔桔狐打招呼 → 采玫瑰 → 魔法屋做玫瑰果冻 → 美妆间森林时装秀 → 花园背景拍照', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    // 新家里的向导已经在等了：先做完「第一份甜品」和「挑一件心爱的小物」，后者是花园故事的前置
    await playIntroStory(page, 'cook');
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /算一算账/ }).click();
    await answerCashier(page);
    await page.getByRole('dialog', { name: /完成：第一份甜品/ }).getByRole('button', { name: /继续故事：挑一件心爱的小物/ }).click();
    await expect(page.locator('.shop')).toBeVisible();
    await page.getByRole('tab', { name: /家具/ }).click();
    await page.getByRole('button', { name: '彩虹挂画，10 星星币' }).click();
    await page.getByRole('dialog', { name: '家具预览' }).getByRole('button', { name: /买下（10 星星币）/ }).click();
    await expect(page.locator('.toast-pill.show')).toContainText('彩虹挂画是你的啦');
    await page.getByRole('button', { name: '彩虹挂画，已拥有' }).click();
    await page.getByRole('dialog', { name: '家具预览' }).getByRole('button', { name: /回家摆出来/ }).click();
    await expect(page.locator('.room-editor')).toBeVisible();
    await page.getByRole('tab', { name: /摆家具/ }).click();
    const catalogue = page.getByRole('button', { name: /打开家具目录/ });
    if (await catalogue.isVisible()) await catalogue.click();
    await page.getByRole('button', { name: '拿起彩虹挂画' }).click();
    await page.getByRole('button', { name: /放下$/ }).click();
    await saveUntil(page, (save) => save.rooms.some((room) => (room.furniture as Array<{ furnitureId: string }>).some((p) => p.furnitureId === 'painting')));
    await gotoScene(page, 'salon');
    await page.getByRole('tab', { name: /拍照/ }).click();
    await page.getByRole('button', { name: /咔嚓！保存到相册/ }).click();
    await expect(page.getByRole('dialog', { name: /完成：挑一件心爱的小物/ })).toBeVisible();
    await closeAllDialogs(page);
    await closeCelebrations(page);
    const decorDone = (await readSave(page))!;
    expect(flags(decorDone)['done:story_first_decor']).toBe(true);

    // 花园里桔桔狐在等：故事不会自己开始，孩子答应了才开始
    await gotoScene(page, 'garden');
    const host = page.locator('.garden-host');
    await expect(host).toContainText('桔桔狐有一个新故事');
    await expect(host).toContainText('魔法花园下午茶');
    expect((await readSave(page))!.quests.some((q) => q.templateId === 'story_garden_tea')).toBe(false);
    await host.getByRole('button', { name: /我来帮你/ }).click();
    // 点「我来帮你」：故事开始，同时已经和桔桔狐打过招呼（第一步）
    const greeted = await saveUntil(page, (save) => stepOf(save, 'story_garden_tea') === 1, '点「我来帮你」时应该已经和桔桔狐打过招呼');
    expect((greeted.npcs?.friendship as Record<string, number>).fox).toBe(1);
    await expect(page.locator('.garden-host')).toHaveCount(0);
    await expect(page.locator('.scene-hint')).toContainText('种一朵玫瑰花');
    await expect(page.locator('.seed-chip', { hasText: '红玫瑰' })).toHaveClass(/pulse-guide/);
    await growFlower(page, 0, '红玫瑰', 'rose');
    await expect(page.locator('.toast-pill.show')).toContainText('下一步');
    const picked = await saveUntil(page, (save) => stepOf(save, 'story_garden_tea') === 2);
    expect(gardenOf(picked).flowers.rose).toBe(2);

    // 魔法屋：这份订单就是玫瑰鲜花果冻（兔兔的生日蛋糕也在排队，先做完那一份）
    await gotoScene(page, 'bakery');
    for (let round = 0; round < 3; round++) {
      const chips = await page.locator('.order-chip').allInnerTexts();
      if (chips.some((text) => text.includes('玫瑰鲜花果冻'))) break;
      await cookWholeOrder(page);
      await page.getByRole('button', { name: /直接端给客人/ }).click();
      await closeCelebrations(page);
      await page.getByRole('button', { name: '招待下一位客人', exact: true }).click();
    }
    await expect(page.locator('.order-chip', { hasText: '玫瑰鲜花果冻' })).toBeVisible();
    await expect(page.locator('.order-chip.topping')).toContainText('+玫瑰花瓣');
    await expect(page.locator('.customer-name-tag .tier-badge')).toHaveText('★★★ 派对大单');
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /直接端给客人/ }).click();
    await expect(page.locator('.order-done')).toContainText('心愿奖励');
    const jelly = await saveUntil(page, (save) => stepOf(save, 'story_garden_tea') === 3);
    expect(jelly.inventory?.recipes).toContain('jelly');
    // 这一单是心愿订单：没有散客的星星币，故事走到「森林时装秀」那一步
    expect(coinsOf(jelly)).toBe(coinsOf(picked));

    // 美妆间：森林主题时装秀（初始衣柜里的棕色头发和橘色口红就是森林色）
    await gotoScene(page, 'salon');
    await expect(page.locator('.scene-hint')).toContainText('森林花园造型');
    await page.locator('.cat-tab', { hasText: /发型/ }).click();
    await page.getByRole('button', { name: /^brown hair，棕色头发/ }).click();
    await page.locator('.cat-tab', { hasText: /美妆/ }).click();
    await page.getByRole('button', { name: /^orange lips，蜜桃橘口红/ }).click();
    await page.getByRole('tab', { name: /时装秀/ }).click();
    await page.locator('.theme-tab', { hasText: '森林' }).click();
    await page.getByRole('button', { name: /走秀/ }).click();
    const walked = await saveUntil(page, (save) => stepOf(save, 'story_garden_tea') === 4);
    await closeCelebrations(page);

    // 回美妆间的「拍照」，在秘密花园背景前拍一张：故事讲完，得到贴纸
    await page.getByRole('tab', { name: /拍照/ }).click();
    await page.locator('.mini-chip', { hasText: '秘密花园' }).click();
    await page.getByRole('button', { name: /咔嚓！保存到相册/ }).click();
    await expect(page.getByRole('dialog', { name: /完成：魔法花园下午茶/ })).toBeVisible();
    const finished = (await readSave(page))!;
    expect(flags(finished)['done:story_garden_tea']).toBe(true);
    expect(stickersOf(finished)).toContain('st_garden_tea');
    expect(coinsOf(finished) - coinsOf(walked)).toBe(35);
    expect(starsOf(finished)).toBe(starsOf(walked) + 3);
    // 相册里最新的那张就是这张照片（相册按拍摄时间从早到晚排）
    expect(finished.album.length).toBe(2);
    expect(finished.album[1]?.background).toBe('garden');
    // 「咔嚓！」的弹窗叠在庆祝弹窗上面：从最上面一层开始把弹窗都关掉
    await closeAllDialogs(page);
    await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);
    await gotoScene(page, 'album');
    await expect(page.getByRole('button', { name: '贴纸：魔法花园下午茶' })).toBeVisible();
    // 图鉴里这枚贴纸现在能点开
    await page.getByRole('button', { name: '贴纸：魔法花园下午茶' }).click();
    await expect(page.getByRole('dialog', { name: '贴纸：魔法花园下午茶' })).toBeVisible();
  });
});
