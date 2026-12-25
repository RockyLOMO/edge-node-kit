/**
 * P1 难度星级与星光英语屋的奖励（docs/old-game/03 第一节、第二节）：
 * - 魔法屋的散客订单有三档星级，星级越高星星币越多、要做的甜品越多、算的题越难；
 * - 美妆间接待客人可以选星级，三星心愿要换 3 件，一次听对另有额外奖励；
 * - 星光英语屋有 14 个主题；一组题全部自己听出来才有星星币，用过提示就没有。
 */
import type { Page } from '@playwright/test';
import { ENGLISH_TOPICS } from '../../src/core/englishTopics';
import {
  answerCashier,
  closeAllDialogs,
  closeCelebrations,
  content,
  cookWholeOrder,
  coinsOf,
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  gotoScene,
  lastClipAfter,
  metricsOf,
  openApp,
  readSave,
  saveUntil,
  skillsOf,
  starsOf,
  test,
  type SaveSnapshot,
} from '../e2e/helpers';

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 当前客人名字旁边的星级徽章 */
const tierBadge = (page: Page) => page.locator('.customer-name-tag .tier-badge');
const inRange = (value: number, lo: number, hi: number, what: string): void => {
  expect(value, `${what}：应在 ${lo}–${hi}`).toBeGreaterThanOrEqual(lo);
  expect(value, `${what}：应在 ${lo}–${hi}`).toBeLessThanOrEqual(hi);
};

test.describe('魔法屋的难度星级（iPad）', () => {

  test('散客订单有三档星级：星星越多星星币越多、要做的甜品越多、算的题越难；做完一单可以接着挑下一单的星级', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'bakery');
    // 一开始来的是一星的散客
    await expect(tierBadge(page)).toHaveClass(/tier-1/);
    await expect(tierBadge(page)).toHaveText('★ 轻松单');
    await expect(page.locator('.tier-reward').first()).toContainText('5–8 币 · 1 颗星');

    // ★ 直接端给客人：5–8 币、1 颗星
    let before = coinsOf((await readSave(page))!);
    let stars = starsOf((await readSave(page))!);
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /直接端给客人/ }).click();
    await expect(page.locator('.order-done')).toContainText('散客留下了星星币');
    let served = (await readSave(page))!;
    inRange(coinsOf(served) - before, 5, 8, '一星订单');
    expect(starsOf(served)).toBe(stars + 1);
    await expect(skillsOf(served)).toEqual({}); // 没有算账，就没有数学练习记录
    await closeAllDialogs(page);
    // 下一位客人可以挑星级（原来的一星按钮还在）
    for (const name of ['招待下一位客人', '双份甜品单', '派对大订单']) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();

    // ★★ 双份甜品单：算一道 20 / 50 元找零、百以内加法或 2–6 的乘法
    before = coinsOf(served);
    stars = starsOf(served);
    await page.getByRole('button', { name: '双份甜品单', exact: true }).click();
    await expect(tierBadge(page)).toHaveClass(/tier-2/);
    await expect(tierBadge(page)).toHaveText('★★ 进阶单');
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /算一算账/ }).click();
    const two = await answerCashier(page);
    await expect(page.locator('.order-done')).toBeVisible();
    expect(two.question, '二星订单的题').toMatch(/客人付了 (20|50) 元|一共需要多少元|每份 [2-6] 元/);
    served = (await readSave(page))!;
    inRange(coinsOf(served) - before, 10, 14, '二星订单');
    expect(starsOf(served)).toBe(stars + 2);
    await expect(page.locator('[data-hud="coins"]')).toHaveText(String(coinsOf(served)));
    await expect(page.locator('.order-done')).toContainText('这是双份甜品单');
    await closeAllDialogs(page);

    // ★★★ 派对大订单：乘法大单（2–9）、平均分、图形分类或厘米测量
    before = coinsOf(served);
    stars = starsOf(served);
    // 做过的数学练习次数（几道题，不区分模板：二星和三星单可能抽到同一种乘法题）
    const mathCount = (save: SaveSnapshot): number =>
      Object.entries(skillsOf(save))
        .filter(([id]) => id.startsWith('math.'))
        .reduce((n, [, stat]) => n + stat.independent + stat.hinted + stat.skipped, 0);
    const mathBefore = mathCount(served);
    await page.getByRole('button', { name: '派对大订单', exact: true }).click();
    await expect(tierBadge(page)).toHaveClass(/tier-3/);
    await expect(tierBadge(page)).toHaveText('★★★ 派对大单');
    await expect(page.locator('.tier-reward').first()).toContainText('16–22 币 · 3 颗星');
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /算一算账/ }).click();
    const three = await answerCashier(page);
    await expect(page.locator('.order-done')).toBeVisible();
    expect(three.question, '三星订单的题').toMatch(/每份 [2-9] 元|平均分给|图形小饼干|直尺/);
    served = (await readSave(page))!;
    inRange(coinsOf(served) - before, 16, 22, '三星订单');
    expect(starsOf(served)).toBe(stars + 3);
    expect(mathCount(served)).toBe(mathBefore + 1);
    await expect(page.locator('.order-done')).toContainText('这是派对大订单');
    await closeAllDialogs(page);
    await expectHealthyPage(page);
  });
});

/** 把这位客人要的东西都换上。按存档里记下的心愿来找：不看提示就是独立完成；withHints 时先看中文提示 */
async function serveWish(page: Page, withHints: boolean): Promise<void> {
  const speech = page.locator('.serve-speech');
  if (withHints) await speech.getByRole('button', { name: '中文提示' }).click();
  const quest = (await readSave(page))!.quests.find((q) => q.kind === 'wish' && q.scene === 'salon')!;
  const targets = Object.entries(quest.params as Record<string, string>).filter(([key]) => key !== 'npc').map(([, id]) => id);
  expect(targets.length, '心愿里要有东西').toBeGreaterThan(0);
  const tabOf: Record<string, RegExp> = {
    dress: /裙子/, shoes: /鞋子/, lips: /美妆/, blush: /美妆/, eyeshadow: /美妆/,
    crown: /配饰/, bag: /配饰/, wings: /配饰/, wand: /配饰/, hairStyle: /发型/, hairColor: /发型/,
  };
  for (const id of targets) {
    const item = content.item(id)!;
    await page.locator('.cat-tab', { hasText: tabOf[item.slot] }).click();
    await page.getByRole('button', { name: new RegExp(`^${escapeRe(item.en)}，${escapeRe(item.zh)}`) }).click();
    await expect
      .poll(async () => ((await readSave(page))!.npcs?.outfits as Record<string, Record<string, string>> | undefined)?.[String(quest.npc)]?.[item.slot] ?? '')
      .toBe(id);
  }
  await expect(page.locator('.serve-speech.done')).toContainText('Thank you! I love it!');
  // 换好最后一件时角色开心地跳一下
  await expect(page.locator('.salon-stage .character-svg.is-celebrate')).toHaveCount(1);
}

/** 看中文提示，把她要的每一件都换上（目标从衣橱里的「是这一件」标记找） */
async function serveByHint(page: Page): Promise<void> {
  await page.locator('.serve-speech').getByRole('button', { name: '中文提示' }).click();
  await expect(page.locator('.zh-hint-box')).toBeVisible();
  const tabs = page.locator('.cat-tab');
  for (let round = 0; round < 8 && !(await page.locator('.serve-speech.done').count()); round++) {
    let clicked = false;
    for (let index = 0; index < await tabs.count() && !clicked; index++) {
      await tabs.nth(index).click();
      const target = page.locator('.items-grid .item-tile.is-target:not(.selected)').first();
      if (await target.count()) {
        await target.click();
        clicked = true;
      }
    }
    expect(clicked, '她要的东西应该都在衣橱里找得到').toBe(true);
    // 清单多打一个勾；只有一件的话直接就是道谢的画面（那时候清单已经不在了）
    await expect
      .poll(async () => ((await page.locator('.serve-speech.done').count()) ? round + 1 : await page.locator('.check-chip.done').count()))
      .toBe(round + 1);
  }
  await expect(page.locator('.serve-speech.done')).toContainText('Thank you! I love it!');
}

/**
 * 从心愿板上接下几个心愿（不在这一批里就「换一批」）。每接下一个，游戏会自动去那个心愿所在的场景。
 * tierText：这些心愿卡片上应有的星级徽章文字（不传就不检查）。
 */
async function acceptWishes(page: Page, titles: string[], tierText?: string): Promise<void> {
  const pending = new Set(titles);
  for (let attempt = 0; attempt < 60 && pending.size; attempt++) {
    await gotoScene(page, 'town');
    await closeCelebrations(page);
    await page.getByRole('button', { name: '心愿板' }).click();
    const board = page.getByRole('dialog', { name: '心愿板' });
    await expect(board).toBeVisible();
    const offers = board.locator('.wish-group', { hasText: '小镇居民的心愿' });
    let picked = false;
    for (const title of [...pending]) {
      const card = offers.locator('.wish-card', { hasText: title }).first();
      if (!(await card.count())) continue;
      if (tierText) await expect(card.locator('.tier-badge')).toHaveText(tierText);
      pending.delete(title);
      picked = true;
      await card.getByRole('button', { name: /接下/ }).click();
      break;
    }
    if (picked) {
      await expect(board).toBeHidden();
      continue;
    }
    await board.getByRole('button', { name: /换一批/ }).click();
    await page.keyboard.press('Escape');
    await expect(board).toBeHidden();
  }
  expect([...pending], '这些心愿一直没出现在心愿板上').toEqual([]);
}

test.describe('两个新的数学模板（iPad）', () => {

  test('用直尺量丝带：放大镜从起点刻度移到终点刻度；图形分类：把要数的图形点出来；魔法提示看得懂', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);

    // 厘米测量：三星心愿「礼物丝带」。接两次：第一次不看提示（独立完成），第二次看魔法提示（提示后完成）
    for (const openHint of [false, true]) {
      await acceptWishes(page, ['的礼物丝带'], '★★★ 派对大单');
      await expect(page.locator('.customer-name-tag .tier-badge')).toHaveText('★★★ 派对大单');
      await cookWholeOrder(page);
      await expect(page.getByRole('button', { name: /直接端给客人/ })).toHaveCount(0);
      await page.getByRole('button', { name: /算一算账/ }).click();
      const cashier = page.locator('.cashier');
      await expect(cashier.locator('.math-eq')).toContainText('丝带长多少厘米');
      await expect(cashier.locator('.math-topic')).toHaveText('厘米测量（用直尺量）');
      const ruler = cashier.locator('.ruler');
      await expect(ruler).toBeVisible();
      const start = Number(await ruler.getAttribute('data-start'));
      const end = Number(await ruler.getAttribute('data-end'));
      expect(end - start).toBeGreaterThanOrEqual(6);
      expect(end - start).toBeLessThanOrEqual(18);
      await expect(ruler.locator('.ruler-tick-cm')).toHaveCount(21);
      // 放大镜一开始对着丝带的起点，还没有读数；丝带画在起点到终点之间
      await expect(cashier.locator('.ruler-pointer')).toHaveValue(String(start));
      await expect(cashier.locator('.answer-value')).toHaveText('?');
      await expect(cashier.locator('.ruler-ribbon')).toBeVisible();
      await expectHealthyPage(page);
      if (openHint) {
        await cashier.getByRole('button', { name: /魔法提示/ }).click();
        await expect(cashier.locator('.magic-hint-panel')).toContainText(`一共 ${end - start} 格`);
        await expect(cashier.locator('.measure-cell.in-range')).toHaveCount(end - start + 1);
        await expectHealthyPage(page);
      }
      const measured = await answerCashier(page, { input: 'ruler' });
      expect(measured.input).toBe('ruler');
      expect(measured.answer).toBe(end - start);
      const measureSave = await saveUntil(page, (save) => {
        const stat = (save.learning?.skills as Record<string, { independent: number; hinted: number }> | undefined)?.['math.measure'];
        return !!stat && (openHint ? stat.hinted >= 1 : stat.independent >= 1);
      });
      // 用直尺量出来：没有看提示算独立完成，看了魔法提示算提示后完成
      const measure = (measureSave.learning?.skills as Record<string, { independent: number; hinted: number; skipped: number }>)['math.measure'];
      if (openHint) expect(measure.hinted).toBe(1);
      else expect(measure).toEqual({ independent: 1, hinted: 0, skipped: 0 });
      await expect(page.getByRole('dialog', { name: /完成：.*的礼物丝带/ })).toBeVisible();
      await closeAllDialogs(page);
    }

    // 图形分类：三星心愿「图形饼干」
    await acceptWishes(page, ['的图形饼干'], '★★★ 派对大单');
    await expect(page.locator('.bakery')).toBeVisible();
    await cookWholeOrder(page);
    await page.getByRole('button', { name: /算一算账/ }).click();
    const cashier = page.locator('.cashier');
    await expect(cashier.locator('.math-topic')).toHaveText('认识图形（分类数一数）');
    const tray = cashier.locator('.shape-tray');
    await expect(tray).toBeVisible();
    const asked = ((await tray.getAttribute('data-ask')) ?? '').split(',');
    expect(asked.length, '新存档是难度 0：只问一种图形').toBe(1);
    const question = (await cashier.locator('.math-eq').innerText()).trim();
    const ZH: Record<string, string> = { rectangle: '长方形', square: '正方形', triangle: '三角形', circle: '圆形' };
    expect(question).toContain(ZH[asked[0]]);
    const total = await tray.locator('.shape-gem').count();
    expect(total).toBeGreaterThanOrEqual(6);
    expect(total).toBeLessThanOrEqual(10);
    expect(await tray.locator(`.shape-gem[data-shape="${asked[0]}"]`).count()).toBeGreaterThanOrEqual(2);    await cashier.getByRole('button', { name: /魔法提示/ }).click();
    await expect(cashier.locator('.hint-shape')).toHaveCount(await tray.locator(`.shape-gem[data-shape="${asked[0]}"]`).count());
    const counted = await answerCashier(page, { input: 'shapes' });
    expect(counted.input).toBe('shapes');
    expect(counted.answer).toBe(await tray.locator(`.shape-gem[data-shape="${asked[0]}"]`).count());
    await saveUntil(page, (save) => (save.learning?.skills as Record<string, { hinted: number }> | undefined)?.['math.shape']?.hinted === 1);
    await expect(page.getByRole('dialog', { name: /完成：.*的图形饼干/ })).toBeVisible();
    await expectHealthyPage(page);
  });
});

test.describe('美妆间的难度星级（平板竖屏）', () => {
  test.use({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('接待客人可以选星级：默认一星；选三星后是换 3 件的全套造型，一次听对有额外奖励；用过的星级和页面布局都正常', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'salon');
    await page.getByRole('tab', { name: /接待客人/ }).click();

    // 默认接一星的心愿
    await expect(page.locator('.serve-speech .tier-badge')).toHaveClass(/tier-1/);
    const picker = page.getByRole('group', { name: '接待客人的难度星级' });
    await expect(picker.getByRole('button')).toHaveCount(3);
    // 客人还在的时候不能换星级（免得做到一半把客人换掉）
    await expect(picker.getByRole('button').nth(2)).toBeDisabled();
    await expectHealthyPage(page);

    const before = (await readSave(page))!;
    await serveWish(page, true);
    await closeCelebrations(page);
    const served = (await readSave(page))!;
    inRange(coinsOf(served) - coinsOf(before), 5, 8, '一星心愿');

    // 选三星：接到「全新造型」，发型、裙子、配饰各一件
    await picker.getByRole('button', { name: /派对大单/ }).click();
    await expect(page.locator('.serve-speech .tier-badge')).toHaveClass(/tier-3/);
    await expect(page.locator('.serve-speech .tier-badge')).toHaveText('★★★ 派对大单');
    await expect(page.locator('.check-chip')).toHaveCount(3);
    await expect(picker.getByRole('button').nth(2)).toHaveAttribute('aria-pressed', 'true');
    const star3 = (await readSave(page))!;
    const fullLook = star3.quests.find((q) => q.kind === 'wish')!;
    expect(fullLook.templateId).toBe('wish_full_look');
    const wanted = Object.entries(fullLook.params as Record<string, string>).filter(([key]) => key !== 'npc').map(([, id]) => id);
    expect(wanted).toHaveLength(3);
    await expectHealthyPage(page);

    // 不看提示、一次听对：心愿奖励 16–22，另有听音辨词的 3–5
    await serveWish(page, false);
    await expect(page.getByRole('dialog', { name: /完成：.*的全新造型/ })).toBeVisible();
    // 道谢时把原句再说一遍，留到孩子自己请下一位为止
    const said = (await page.locator('.serve-speech.done .serve-recap').innerText()).replace(/\s+/g, ' ').trim();
    // 英文把三件都念出来了，顺序和心愿一致（以前句型只有两样，第三件要靠猜）
    const positions = wanted.map((id) => said.indexOf(content.item(id)!.en));
    expect(positions.every((at) => at >= 0), said).toBe(true);
    expect(positions[0], said).toBeLessThan(positions[1]);
    expect(positions[1], said).toBeLessThan(positions[2]);
    expect(said).toMatch(/^(Please give me|For the party I want) /);
    const done = (await readSave(page))!;
    inRange(coinsOf(done) - coinsOf(star3), 19, 27, '三星心愿 + 听音辨词奖励');
    expect(starsOf(done)).toBe(starsOf(star3) + 3);
    for (const [id, stat] of Object.entries(skillsOf(done)).filter(([id]) => id.startsWith('en.word.'))) {
      if (!skillsOf(star3)[id]) expect(stat, id).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    }
    expect(Object.keys(skillsOf(done)).filter((id) => id.startsWith('en.word.')).length).toBeGreaterThan(
      Object.keys(skillsOf(star3)).filter((id) => id.startsWith('en.word.')).length,
    );
    await closeCelebrations(page);
    await expectNoHorizontalScroll(page);
  });

  test('心愿板被别的心愿占满时来的是临时客人，照星级发奖；在心愿板上放弃正在接待的心愿，客人会离开', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    // 三个心愿位都被魔法屋的心愿占着：美妆间没有心愿可接
    await acceptWishes(page, ['想吃一份', '加料的甜品', '点了两种甜品']);
    const full = (await readSave(page))!;
    expect(full.quests.filter((q) => q.kind === 'wish')).toHaveLength(3);
    expect(full.quests.some((q) => q.kind === 'wish' && q.scene === 'salon')).toBe(false);
    await gotoScene(page, 'salon');
    await page.getByRole('button', { name: '心愿板' }).click();
    await expect(page.getByRole('dialog', { name: '心愿板' })).toContainText('心愿板满了');
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: /接待客人/ }).click();
    const picker = page.getByRole('group', { name: '接待客人的难度星级' });

    // 临时客人：一星，只要 1 件；用中文提示完成，5–8 币
    await expect(page.locator('.serve-speech .tier-badge')).toHaveClass(/tier-1/);
    await expect(page.locator('.check-chip')).toHaveCount(1);
    expect((await readSave(page))!.quests.some((q) => q.kind === 'wish' && q.scene === 'salon')).toBe(false);
    const before1 = (await readSave(page))!;
    await serveByHint(page);
    const after1 = await saveUntil(page, (save) => coinsOf(save) > coinsOf(before1));
    inRange(coinsOf(after1) - coinsOf(before1), 5, 8, '一星临时客人');
    expect(starsOf(after1)).toBe(starsOf(before1) + 1);
    expect(metricsOf(after1).customersServed).toBe(1);

    // 三星临时客人：3 件、16–22 币；用中文提示完成，所以没有听音辨词的额外奖励
    await picker.getByRole('button', { name: /派对大单/ }).click();
    await expect(page.locator('.serve-speech .tier-badge')).toHaveClass(/tier-3/);
    await expect(page.locator('.check-chip')).toHaveCount(3);
    const before3 = (await readSave(page))!;
    await serveByHint(page);
    const after3 = await saveUntil(page, (save) => coinsOf(save) > coinsOf(before3));
    inRange(coinsOf(after3) - coinsOf(before3), 16, 22, '三星临时客人（用了提示）');
    expect(starsOf(after3)).toBe(starsOf(before3) + 3);
    expect(metricsOf(after3).customersServed).toBe(2);

    // 腾出一个心愿位，再进「接待客人」：这次接到的是心愿板上的心愿
    await gotoScene(page, 'town');
    await page.getByRole('button', { name: '心愿板' }).click();
    const board = page.getByRole('dialog', { name: '心愿板' });
    await board.getByRole('button', { name: '放弃这个心愿' }).first().click();
    await expect(board).toContainText('进行中的心愿（2/3）');
    await page.keyboard.press('Escape');
    await gotoScene(page, 'salon');
    await page.getByRole('tab', { name: /接待客人/ }).click();
    const withWish = await saveUntil(page, (save) => save.quests.some((q) => q.kind === 'wish' && q.scene === 'salon' && q.status === 'active'));
    expect(withWish.quests.filter((q) => q.kind === 'wish')).toHaveLength(3);

    // 在心愿板上放弃她（进行中的心愿卡片上是心愿的标题）：台上的客人离开，道谢的画面不会出现，也没有奖励
    await page.getByRole('button', { name: '心愿板' }).click();
    const salonTitles = /想要一条新裙子|想化个美美的妆|想要一件配饰/;
    await expect(board.locator('.wish-card').filter({ hasText: salonTitles })).toHaveCount(1);
    await board.locator('.wish-card').filter({ hasText: salonTitles }).getByRole('button', { name: '放弃这个心愿' }).click();
    await expect(board).toContainText('进行中的心愿（2/3）');
    await page.keyboard.press('Escape');
    await expect(page.locator('.serve-speech')).toContainText('暂时没有客人');
    await expect(page.locator('.serve-speech.done')).toHaveCount(0);
    const afterSkip = (await readSave(page))!;
    expect(coinsOf(afterSkip)).toBe(coinsOf(withWish));
    // 换上刚才那件东西也不会有奖励（客人已经不在了，衣橱里不再标出目标）
    await page.locator('.cat-tab', { hasText: /裙子/ }).click();
    await page.locator('.items-grid .item-tile:not(.locked)').nth(1).click();
    await expect(page.locator('.serve-speech')).toContainText('暂时没有客人');
    expect(coinsOf((await readSave(page))!)).toBe(coinsOf(withWish));
    await expectNoHorizontalScroll(page);
  });
});

function englishRewardTests(phone: boolean) {
  if (phone) test.use({ viewport: { width: 390, height: 844 } });

  /** 点「听题目」，从播放的语音片段知道读的是哪个单词（单词的 id 就是片段名；预加载后从缓存播放，没有网络请求） */
  async function listenForWord(page: Page): Promise<string> {
    const board = page.getByRole('region', { name: '英语练习' });
    const assetId = await lastClipAfter(page, () => board.getByRole('button', { name: /听题目/ }).click());
    const key = assetId.split('.').pop()!;
    const word = content.raw.skills.words.find((w) => w.id === key);
    expect(word, `音频 ${key} 应该对应词表里的一个单词`).toBeTruthy();
    return word!.zh;
  }

  /** 做完当前这一组（每组 4 题）。useHint：每题先看中文提示 */
  async function playSet(page: Page, useHint: boolean): Promise<void> {
    const board = page.getByRole('region', { name: '英语练习' });
    for (let i = 0; i < 4; i++) {
      await expect(board.locator('.english-progress')).toHaveText(`${i + 1} / 4`);
      if (useHint) {
        await board.getByRole('button', { name: '中文提示' }).click();
        // 一看提示就马上告诉孩子：这一组没有星星币了
        await expect(board.locator('.english-round')).toContainText('这一组用过了提示，没有星星币；下一组全部自己听出来可以得 6 个');
      }
      const zh = await listenForWord(page);
      await board.getByRole('button', { name: zh, exact: true }).click();
      await expect(board.getByRole('button', { name: i === 3 ? /再练一组/ : /下一题/ })).toBeVisible();
      if (i < 3) await board.getByRole('button', { name: '下一题' }).click();
    }
  }

  test('14 个主题；一组题全部自己听出来才得 6 个星星币，用过提示的这一组没有', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'town');
    await page.getByRole('button', { name: /星光英语屋/ }).click();
    const board = page.getByRole('region', { name: '英语练习' });
    const topics = page.locator('.english-sidebar .english-topics button');
    await expect(topics).toHaveCount(14);
    await expect(topics.locator('[lang="zh-CN"]')).toHaveText(ENGLISH_TOPICS.map((topic) => topic.title));
    await expect(board.locator('.english-round')).toContainText('可以得 6 个星星币');
    await expectNoHorizontalScroll(page);
    await expectHealthyPage(page);

    // 第一组：只听题目，全部自己选对 → 6 币、1 颗星
    const before = (await readSave(page))!;
    await playSet(page, false);
    await expect(board.getByRole('status')).toContainText('这一组全部自己完成啦！奖励 6 个星星币');
    const first = await readSave(page);
    expect(coinsOf(first!) - coinsOf(before)).toBe(6);
    expect(starsOf(first!)).toBe(starsOf(before) + 1);
    const english = Object.entries(skillsOf(first!)).filter(([id]) => id.startsWith('en.word.'));
    expect(english.length).toBe(4);
    for (const [, stat] of english) expect(stat).toEqual({ independent: 1, hinted: 0, skipped: 0 });

    // 第二组：每题都看了中文提示 → 练习记录是「提示后完成」，没有星星币
    await board.getByRole('button', { name: '再练一组' }).click();
    await expect(board.locator('.english-round')).toContainText('可以得 6 个星星币');
    await playSet(page, true);
    await expect(board.getByRole('status')).toContainText('这一组完成啦！下一组全部自己听出来');
    const second = (await readSave(page))!;
    expect(coinsOf(second)).toBe(coinsOf(first!));
    expect(starsOf(second)).toBe(starsOf(first!));
    expect((second.progress?.metrics as Record<string, number>)['en:food']).toBe(1);

    // 新主题：颜色（一团颜料）、衣物、家具、花园里的花
    await topics.nth(3).click();
    await expect(board.locator('.english-progress')).toHaveText('1 / 4');
    await expect(board.locator('.english-option .paint-svg')).toHaveCount(3);
    await topics.nth(6).click();
    await expect(board.locator('.english-option svg')).toHaveCount(3);
    await topics.nth(5).click();
    await expect(board.locator('.english-option svg').first()).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectHealthyPage(page);

    // 再完整做对一组短句（默认是单词模式，切到短句算 10 币）
    await topics.nth(0).click();
    await board.locator('.mini-chip', { hasText: '短句' }).click();
    await expect(board.locator('.english-round')).toContainText('可以得 10 个星星币');
    // 短句模式念的是整句（设备自带的语音，没有音频文件），这里看英文再选：算用了提示
    const food = ENGLISH_TOPICS.find((t) => t.id === 'food')!;
    for (let i = 0; i < 4; i++) {
      const showEnglish = board.getByRole('button', { name: '看英文' });
      if (await showEnglish.count()) await showEnglish.click();
      const shown = (await board.locator('.english-question [lang="en"]').innerText()).trim();
      const card = food.cards.find((c) => c.line === shown);
      expect(card, `短句 ${shown}`).toBeTruthy();
      await board.getByRole('button', { name: content.word(card!.word)!.zh, exact: true }).click();
      if (i < 3) await board.getByRole('button', { name: '下一题' }).click();
    }
    await expect(board.getByRole('status')).toContainText('这一组完成啦！下一组全部自己听出来');
    const third = (await readSave(page))!;
    expect(coinsOf(third)).toBe(coinsOf(second));
  });
}

test.describe('星光英语屋（iPad）', () => englishRewardTests(false));
test.describe('星光英语屋（手机竖屏） @frozen-device', () => englishRewardTests(true));
