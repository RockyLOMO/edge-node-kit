/**
 * 触摸屏：用真实的触摸事件（不是鼠标）操作——手指拖动家具、轻点按钮、长按、系统打断拖动、拖到放不下的位置。
 * 目标用户主要在平板和手机上玩，所以单独用触摸事件验证一遍。
 */
import type { Page } from '@playwright/test';
import { createCharacter, dismissGuide, expect, openApp, passStartGate, placedIn, readSave, recipeNeeds, roomOfSave, roomPoints, saveUntil, test, dismissNotice } from '../e2e/helpers';

type Point = { x: number; y: number };

/** 用浏览器的调试协议发真实的触摸事件（等价于手指按在屏幕上）；每个测试用一条会话 */
async function fingers(page: Page) {
  const session = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', point?: Point) =>
    session.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ x: point.x, y: point.y, id: 1 }] : [] });
  return {
    down: (point: Point) => send('touchStart', point),
    move: (point: Point) => send('touchMove', point),
    up: () => send('touchEnd'),
    cancel: () => send('touchCancel'),
    /** 手指从 from 按下、匀速滑到 to */
    async drag(from: Point, to: Point, steps = 10, onStep?: (index: number) => Promise<void>) {
      await send('touchStart', from);
      for (let index = 1; index <= steps; index++) {
        await send('touchMove', { x: from.x + ((to.x - from.x) * index) / steps, y: from.y + ((to.y - from.y) * index) / steps });
        await onStep?.(index);
      }
    },
  };
}

const bed = async (page: Page) => placedIn((await readSave(page))!, 'home', 'f_bed');

function touchTests(phone: boolean) {
  if (phone) test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('手指拖动小床：拖动中只是预览，抬起手指才保存；被打断或放不下都不保存', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await page.getByRole('tab', { name: /摆家具/ }).click();
    const touch = await fingers(page);
    const before = (await bed(page))!;

    // ── 拖到放不下的位置（桌子上）：提示换地方，存档不变 ──
    const [start, ontoTable] = await roomPoints(page, [40, 290], [320, 330]);
    await touch.drag(start, ontoTable, 8);
    await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#BE123C');
    await touch.up();
    await dismissNotice(page, '这里放不下');
    expect(await bed(page)).toMatchObject({ x: before.x, y: before.y });

    // ── 拖到一半被系统打断（来电、系统手势等）：不保存 ──
    const [again, halfway] = await roomPoints(page, [40, 290], [120, 250]);
    await touch.drag(again, halfway, 4);
    await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#059669');
    await touch.cancel();
    await expect(page.locator('.room-overlay')).toHaveCount(0);
    expect(await bed(page)).toMatchObject({ x: before.x, y: before.y });

    // ── 正常拖动：手指没抬起时存档不变，抬起后保存到新位置 ──
    const [from, to] = await roomPoints(page, [40, 290], [160, 250]);
    await touch.drag(from, to, 10, async () => {
      expect(await bed(page), '手指还按着的时候不应保存').toMatchObject({ x: before.x, y: before.y });
    });
    await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#059669');
    await touch.up();
    const moved = await saveUntil(
      page,
      (save) => {
        const placed = placedIn(save, 'home', 'f_bed');
        return !!placed && (placed.x !== before.x || placed.y !== before.y);
      },
      '手指拖动后小床没有保存',
    );
    expect(placedIn(moved, 'home', 'f_bed')).toMatchObject({ x: before.x + 3, y: before.y - 1 });

    // 拖完之后紧接着点一下小床：能选中（手指拖完不会像鼠标那样补一个 click，不能把这次点击当成拖动的尾巴吞掉）
    await expect(page.locator('.room-overlay')).toHaveCount(0);
    const [onBed] = await roomPoints(page, [160, 230]);
    await touch.down(onBed);
    await touch.up();
    await expect(page.locator('.room-tray')).toContainText('选中了「草莓小床」');
  });

  test('快速甩动小床之后马上轻点「互动」页签：这一下点击不会被浏览器吞掉', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await page.getByRole('tab', { name: /摆家具/ }).tap();
    const touch = await fingers(page);
    const before = (await bed(page))!;
    const [from, to] = await roomPoints(page, [40, 290], [160, 250]);
    // 手指很快地一甩：移动事件挤在一两帧里，抬起手指时还在移动
    await touch.drag(from, to, 3);
    await touch.up();
    await expect.poll(async () => (await bed(page))?.x).toBe(before.x + 3);
    await page.waitForTimeout(250);
    await page.getByRole('tab', { name: /互动/ }).tap();
    await expect(page.getByRole('tab', { name: /互动/ })).toHaveAttribute('aria-selected', 'true');
  });

  test('手指点一下：点小床选中、收纳，从收纳箱拿回来后点哪里就放在哪里', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await page.getByRole('tab', { name: /摆家具/ }).click();
    const touch = await fingers(page);

    // 点一下小床 = 选中它
    const [bedPoint] = await roomPoints(page, [40, 290]);
    await touch.down(bedPoint);
    await touch.up();
    await expect(page.locator('.room-tray')).toContainText('选中了「草莓小床」');
    await page.getByRole('button', { name: /收纳起来/ }).tap();
    await expect.poll(async () => placedIn((await readSave(page))!, 'home', 'f_bed')).toBeUndefined();

    // 从收纳箱拿起来，再点房间里的一个空位：手指点下去预览就出现在那里，抬起后放在那里
    await page.getByRole('button', { name: '拿起草莓小床' }).tap();
    await expect(page.locator('.room-tray')).toContainText('拿着「草莓小床」');
    const [spot] = await roomPoints(page, [240, 260]);
    await touch.down(spot);
    await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#059669');
    await touch.up();
    const placed = await saveUntil(page, (save) => !!placedIn(save, 'home', 'f_bed'), '小床没有放回房间');
    expect(placedIn(placed, 'home', 'f_bed')).toMatchObject({ x: 5, y: 2 });
    await expect(page.getByRole('button', { name: '拿起草莓小床' })).toHaveCount(0);
  });

  test('只用手指走完第一轮：建号 → 向导 → 拖床 → 摸宠物 → 做甜品 → 精品店买挂画 → 回家点一下挂到墙上 → 拍照', async ({ page }) => {
    const tap = (name: RegExp | string) => page.getByRole('button', { name }).first().tap();
    await openApp(page);
    await tap(/开始创建我的角色/);
    for (let step = 0; step < 5; step++) await tap('下一步 →');
    await tap(/拿到钥匙/);
    await passStartGate(page);
    await expect(page.locator('.room-editor')).toBeVisible({ timeout: 15_000 });
    const touch = await fingers(page);

    // 向导 → 拖床 → 摸宠物
    const guide = page.getByRole('dialog', { name: '新家的钥匙' });
    await expect(guide).toBeVisible({ timeout: 8000 });
    await guide.getByRole('button', { name: /你好呀/ }).tap();
    await guide.getByRole('button', { name: /去我的秘密小屋/ }).tap();
    await page.getByRole('tab', { name: /摆家具/ }).tap();
    const [from, to] = await roomPoints(page, [40, 290], [160, 250]);
    await touch.drag(from, to);
    await touch.up();
    await expect.poll(async () => placedIn((await readSave(page))!, 'home', 'f_bed')?.x).toBe(3);
    // 放下之后界面会整块重画一次（几十毫秒）；真人的下一下点击不会这么快，这里也等它画完再点
    await page.waitForTimeout(250);
    await expect(page.getByRole('button', { name: /撤销/ })).toBeVisible();
    await page.getByRole('tab', { name: /互动/ }).tap();
    await expect(page.getByRole('tab', { name: /互动/ })).toHaveAttribute('aria-selected', 'true');
    await tap(/^照顾小伙伴/);
    await page.getByRole('dialog', { name: '我的小伙伴' }).getByRole('button', { name: /摸摸/ }).tap();
    await page.getByRole('dialog', { name: /完成：新家的钥匙/ }).getByRole('button', { name: /去做第一份甜品/ }).tap();
    await expect(page.locator('.bakery')).toBeVisible();

    // 厨房：拿盘子 → 加材料 → 搅拌 / 烘烤 → 端出去 → 直接上菜
    const kitchen = page.locator('.kitchen');
    await kitchen.getByRole('button', { name: /拿一个/ }).tap();
    for (let guard = 0; guard < 40; guard++) {
      const need = (await recipeNeeds(page)).find((x) => x.have < x.count);
      if (!need) break;
      await kitchen.getByRole('button', { name: new RegExp(`^加入${need.zh}（`) }).tap();
    }
    if (await kitchen.getByRole('button', { name: /搅拌均匀/ }).count()) {
      await kitchen.getByRole('button', { name: /搅拌均匀/ }).tap();
      await page.waitForTimeout(1500);
    }
    if (await kitchen.getByRole('button', { name: /放进烤箱/ }).count()) {
      await kitchen.getByRole('button', { name: /放进烤箱/ }).tap();
      await page.waitForTimeout(2100);
    }
    await kitchen.getByRole('button', { name: /做好啦，端出去/ }).tap();
    await tap(/直接端给客人/);
    const reward = page.getByRole('dialog', { name: /完成：第一份甜品/ });
    await expect(reward).toBeVisible();
    await reward.getByRole('button', { name: /继续故事/ }).tap();

    // 精品店：买挂画
    await expect(page.locator('.shop')).toBeVisible();
    await page.getByRole('tab', { name: /家具/ }).tap();
    await tap('彩虹挂画，10 星星币');
    await page.getByRole('dialog', { name: '家具预览' }).getByRole('button', { name: /买下/ }).tap();
    await expect(page.locator('.toast-pill.show')).toContainText('彩虹挂画是你的啦');

    // 回家：从收纳箱拿起挂画，点一下墙上左边的空位挂上去
    await tap(/回到小镇地图/);
    await expect(page.locator('.town-canvas')).toBeVisible();
    await page.locator('.town-canvas [data-scene="home"]').tap();
    await expect(page.locator('.room-editor')).toBeVisible();
    await page.getByRole('tab', { name: /摆家具/ }).tap();
    await tap('拿起彩虹挂画');
    await expect(page.locator('.room-tray')).toContainText('拿着「彩虹挂画」');
    const [wall] = await roomPoints(page, [80, 60]);
    await touch.down(wall);
    await expect(page.locator('.room-overlay > rect')).toHaveAttribute('stroke', '#059669');
    await touch.up();
    const hung = await saveUntil(page, (save) => roomOfSave(save, 'home').furniture.some((p) => p.furnitureId === 'painting'), '挂画没有挂到墙上');
    expect(roomOfSave(hung, 'home').furniture.find((p) => p.furnitureId === 'painting')).toMatchObject({ x: 1, y: -2 });

    // 拍照，这段故事讲完
    await tap(/回到小镇地图/);
    await page.locator('.town-canvas [data-scene="salon"]').tap();
    await expect(page.locator('.salon')).toBeVisible();
    await page.getByRole('tab', { name: /拍照/ }).tap();
    await tap(/咔嚓！保存到相册/);
    await expect(page.getByRole('dialog', { name: /完成：挑一件心爱的小物/ })).toBeVisible();
    // 25（建号）+ 5（新手故事）+ 2（第一次摸宠物）+ 20（第一份甜品）+ 15（挑一件心爱的小物）− 10（买挂画）
    await expect(page.locator('[data-hud="coins"]')).toHaveText('57');
    expect((await readSave(page))!.album).toHaveLength(1);
  });

  test('手指轻点和长按：照顾小伙伴、换衣服、长按进入家长中心都能用', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    const touch = await fingers(page);

    // 轻点按钮打开宠物菜单，再轻点「摸摸」：亲密度 +1，第一次互动的 2 个星星币到账
    await page.getByRole('button', { name: /^照顾小伙伴/ }).tap();
    const pet = page.getByRole('dialog', { name: '我的小伙伴' });
    await expect(pet).toBeVisible();
    await pet.getByRole('button', { name: /摸摸/ }).tap();
    await expect(pet).toContainText('看起来很开心');
    await expect(pet).toContainText('亲密度 1');
    await expect(page.locator('[data-hud="coins"]')).toHaveText('27');
    await pet.getByRole('button', { name: /好了/ }).tap();
    await expect(pet).toBeHidden();

    // 轻点换装
    await page.evaluate(() => {
      window.location.hash = '/salon';
    });
    await page.locator('.salon-side .item-tile').nth(1).tap();
    const dressed = await saveUntil(page, (save) => (save.profile?.outfit as Record<string, string>).dress === 'dress_blue');
    expect(dressed.profile?.outfit).toMatchObject({ dress: 'dress_blue' });

    // 手指按住家长按钮 3 秒：出现验证窗口；抬起手指后窗口还在
    // （刚才点衣橱时页面滚下去了，先把顶部栏滚回可见范围）
    await page.locator('.parent-btn').scrollIntoViewIfNeeded();
    const box = (await page.locator('.parent-btn').boundingBox())!;
    await touch.down({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await expect(page.getByRole('dialog', { name: '家长验证' })).toBeVisible({ timeout: 10_000 });
    await touch.up();
    await expect(page.getByRole('dialog', { name: '家长验证' })).toBeVisible();
  });
}

test.describe('触摸屏（iPad 横屏）', () => touchTests(false));
test.describe('触摸屏（手机竖屏） @frozen-device', () => touchTests(true));
