import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, dismissNotice, expect, expectHealthyPage, gotoScene, openApp, saveUntil, test, unlocksOf } from './helpers';

/**
 * 22 号 UI 修整方案的视口与滚动条硬检查（方案 §3.2）。
 * 四个桌面视口下逐屏实测：文档级横向溢出 0 px、没有整页滚动、任何可滚动区域都没有横向滚动条、
 * 一屏之内最多一个纵向滚动区域（不出现双滚动条）；陪小伙伴玩弹窗内完全不滚动；家具目录的翻页按钮完整落在弹窗内。
 * 实测数据和截图存到 docs/game/22-ui-polish-playtest/。
 */
const OUT = join('..', 'docs', 'game', '22-ui-polish-playtest');
const VIEWPORTS: Array<[number, number]> = [[1280, 600], [1366, 650], [1366, 768], [1600, 900]];
/** 每个场景挂载完成后的标志元素（按需加载的场景要等代码下载完才会换掉上一屏） */
const ROOT: Record<string, string> = {
  home: '.room-editor', town: '.town-wrap', bakery: '.bakery', salon: '.salon', english: '.english-room',
  shop: '.shop', album: '.album', garden: '.garden',
};

interface Metrics {
  doc: { x: number; y: number };
  stage: { x: number; y: number } | null;
  modal: { x: number; y: number; bodyX: number; bodyY: number } | null;
  scrollers: Array<{ id: string; x: number; y: number }>;
  toast: { top: number; hudBottom: number; bottom?: number; firstRowTop?: number; placement?: string } | null;
}

async function measure(page: Page): Promise<Metrics> {
  return page.evaluate(() => {
    const over = (el: Element | null | undefined) => (el ? { x: el.scrollWidth - el.clientWidth, y: el.scrollHeight - el.clientHeight } : null);
    const box = [...document.querySelectorAll<HTMLElement>('.modal-backdrop.open .modal-box')].filter((el) => el.getBoundingClientRect().width > 0).pop() ?? null;
    const body = box?.querySelector('.modal-body');
    const scrollers: Metrics['scrollers'] = [];
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      if (el === document.body || el === document.documentElement) continue;
      const style = getComputedStyle(el);
      if (!/(auto|scroll)/.test(style.overflowX) && !/(auto|scroll)/.test(style.overflowY)) continue;
      const x = el.scrollWidth - el.clientWidth;
      const y = el.scrollHeight - el.clientHeight;
      if (x <= 1 && y <= 1) continue;
      const r = el.getBoundingClientRect();
      // 只数看得见的：藏在屏幕外、被隐藏的弹窗层不算
      if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      scrollers.push({ id: `${el.tagName.toLowerCase()}.${(el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 3).join('.')}`, x, y });
    }
    const toast = document.querySelector<HTMLElement>('.toast-pill.show');
    const hud = document.querySelector<HTMLElement>('.top-hud');
    return {
      doc: over(document.documentElement)!,
      stage: over(document.querySelector('.game-stage')),
      modal: box ? { ...over(box)!, bodyX: body ? body.scrollWidth - body.clientWidth : 0, bodyY: body ? body.scrollHeight - body.clientHeight : 0 } : null,
      scrollers,
      toast: toast && hud ? { top: toast.getBoundingClientRect().top, hudBottom: hud.getBoundingClientRect().bottom } : null,
    };
  });
}

/** 找物房间：十一件东西（九件玩具家具 + 云朵椅 + 红裙子，43 号 H13）互不压住、都不出房间，热区不小于 48px */
async function expectFindRoomClear(page: Page): Promise<void> {
  const problems = () => page.evaluate(() => {
    const room = document.querySelector<HTMLElement>('.find-room')!;
    const box = room.getBoundingClientRect();
    const props = [...room.querySelectorAll<HTMLElement>('.find-prop')].map((el) => ({ label: el.getAttribute('aria-label'), r: el.getBoundingClientRect() }));
    const issues: string[] = [];
    props.forEach((a, i) => {
      if (a.r.left < box.left || a.r.right > box.right || a.r.top < box.top || a.r.bottom > box.bottom) issues.push(`${a.label} 出界`);
      if (a.r.width < 48 || a.r.height < 48) issues.push(`${a.label} 热区只有 ${Math.round(a.r.width)}×${Math.round(a.r.height)}`);
      for (const b of props.slice(i + 1)) {
        const ix = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
        const iy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        if (ix > 1 && iy > 1) issues.push(`${a.label} 和 ${b.label} 互相压住 ${Math.round(ix)}×${Math.round(iy)}`);
      }
    });
    return issues;
  });
  // 弹窗打开和换星级时都有缩放动画，量到的是动画中途的尺寸：等它稳定下来再判定
  await expect.poll(problems, { message: '找物房间的物品互相压住、出界或热区太小', timeout: scaledTimeout('UI_READY', 5000) }).toEqual([]);
}

for (const [width, height] of VIEWPORTS) {
  const tag = `${width}x${height}`;
  test(`${tag}：桌面视口零整页滚动、零横向滚动条、活动弹窗不出现滚动条 @frozen-device`, async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    mkdirSync(OUT, { recursive: true });
    const results: Array<{ name: string; metrics: Metrics }> = [];
    await page.setViewportSize({ width, height });
    await openApp(page);
    await createCharacter(page);
    await dismissGuide(page);

    /** 关掉刚好飘出来的轻提示（它几秒后自己也会消失），免得截图里盖住内容 */
    const hideToast = () => page.evaluate(() => document.querySelector<HTMLElement>('.toast-pill.show .toast-dismiss')?.click());
    const audit = async (name: string, shot = true) => {
      await hideToast();
      // 轻提示收起有一段淡出动画（真实时间）：截图前等它走完，免得半透明的提示留在截图里
      await page.waitForTimeout(250);
      const m = await measure(page);
      results.push({ name, metrics: m });
      // 界面上不应出现把节点直接拼进字符串留下的 "[object …]"
      expect((await page.locator('#app').innerText()).includes('[object'), `${name}：界面上出现了 [object …]`).toBe(false);
      expect(m.doc.x, `${name}：文档横向溢出`).toBeLessThanOrEqual(0);
      expect(m.doc.y, `${name}：文档纵向溢出（整页滚动条）`).toBeLessThanOrEqual(0);
      if (m.stage) {
        expect(m.stage.x, `${name}：舞台横向溢出`).toBeLessThanOrEqual(0);
        expect(m.stage.y, `${name}：舞台纵向溢出`).toBeLessThanOrEqual(0);
      }
      if (m.modal) expect(m.modal.x, `${name}：弹窗横向滚动条`).toBeLessThanOrEqual(0);
      for (const s of m.scrollers) expect(s.x, `${name}：${s.id} 出现了横向滚动条`).toBeLessThanOrEqual(1);
      const vertical = m.scrollers.filter((s) => s.y > 1);
      expect(vertical.length, `${name}：一屏里出现了多个纵向滚动区域（${vertical.map((s) => `${s.id} +${s.y}`).join('，')}）`).toBeLessThanOrEqual(1);
      if (shot) await page.screenshot({ path: join(OUT, `${name}-${tag}.png`), animations: 'disabled' });
      return m;
    };
    const open = async (scene: string) => {
      await gotoScene(page, scene);
      await expect(page.locator(ROOT[scene]).first(), `${scene} 没有挂载出来`).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 20_000) });
    };
    /** 活动弹窗：弹窗本体和内容区都不允许出现任何滚动条 */
    const auditPlayModal = async (name: string) => {
      const m = await audit(name);
      expect(m.modal, `${name}：应该有一个打开着的弹窗`).not.toBeNull();
      expect(m.modal!.y, `${name}：弹窗纵向滚动条`).toBeLessThanOrEqual(0);
      expect(m.modal!.bodyX, `${name}：弹窗内容区横向滚动条`).toBeLessThanOrEqual(0);
      expect(m.modal!.bodyY, `${name}：弹窗内容区纵向滚动条`).toBeLessThanOrEqual(0);
      // 不叠双层弹窗：同一时刻只有一层弹窗看得见
      await expect(page.locator('.modal-backdrop.open:visible'), `${name}：不应叠两层弹窗`).toHaveCount(1);
    };

    // ── 小屋 ──
    await open('home');
    await audit('home');
    await page.getByRole('button', { name: /^照顾小伙伴/ }).click();
    await audit('pet-menu');
    await page.getByRole('button', { name: /陪小伙伴玩/ }).click();
    await auditPlayModal('pet-play-pairs');
    await page.getByRole('button', { name: /送玩具/ }).click();
    await auditPlayModal('pet-play-give');
    await page.getByRole('button', { name: /走路线/ }).click();
    await auditPlayModal('pet-play-route');
    await closeAllDialogs(page);
    await page.getByRole('button', { name: /整理玩具/ }).click();
    await auditPlayModal('sorting');
    await closeAllDialogs(page);
    await page.getByRole('button', { name: /场景找物/ }).click();
    await auditPlayModal('find');
    await expectFindRoomClear(page);
    await closeAllDialogs(page);

    // ── 家具目录：两页卡片都完整，底部翻页栏落在弹窗里面 ──
    await page.getByRole('tab', { name: /摆家具/ }).click();
    await page.getByRole('button', { name: /打开家具目录/ }).click();
    const catalogue = page.getByRole('dialog', { name: '家具目录' });
    await catalogue.getByRole('button', { name: /全部家具/ }).click();
    const checkPagination = async () => {
      const modalBox = (await catalogue.boundingBox())!;
      for (const name of [/上一页/, /下一页/]) {
        const button = catalogue.getByRole('button', { name });
        await expect(button).toBeVisible();
        const box = (await button.boundingBox())!;
        expect(box.y + box.height, `翻页按钮「${name.source}」被弹窗底边裁掉`).toBeLessThanOrEqual(modalBox.y + modalBox.height);
        expect(box.x, `翻页按钮「${name.source}」超出弹窗左边`).toBeGreaterThanOrEqual(modalBox.x);
        expect(box.x + box.width, `翻页按钮「${name.source}」超出弹窗右边`).toBeLessThanOrEqual(modalBox.x + modalBox.width);
        // 按钮中心看到的就是它自己：没有被别的元素盖住
        expect(await button.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button') === el;
        })).toBe(true);
      }
    };
    await audit('catalogue-all');
    await checkPagination();
    await catalogue.getByRole('button', { name: /下一页/ }).click();
    await expect(catalogue.getByRole('status')).toHaveText('2 / 7');
    await audit('catalogue-all-p2', false);
    await checkPagination();
    await closeAllDialogs(page);
    await page.getByRole('tab', { name: /互动/ }).click();

    // ── 小镇与各个场景 ──
    await open('town');
    await audit('town');
    // 精品店和花园对新角色还没开放：地址会被送回小镇，并弹出「提示」弹窗说明原因
    await gotoScene(page, 'shop');
    await expect(page.locator('.town-wrap'), '精品店还没开放时应回到小镇').toBeVisible({ timeout: scaledTimeout('NAVIGATION', 20_000) });
    await dismissNotice(page, /完成新手故事后开放/);
    await audit('locked-shop', false);
    await gotoScene(page, 'garden');
    await dismissNotice(page, /去过美妆间和甜品魔法屋后开放/);
    await audit('locked-garden', false);

    await open('bakery');
    await audit('bakery-serve');
    await page.getByRole('tab', { name: /自由厨房/ }).click();
    await page.locator('.recipe-tile').first().click();
    await audit('bakery-free', false);
    await page.getByRole('tab', { name: /店铺布置/ }).click();
    await audit('bakery-shop', false);
    await open('salon');
    await audit('salon');
    // 衣橱网格只露出整行：露出来的卡片都完整落在网格里，没有半截卡片
    expect(await page.evaluate(() => {
      const grid = document.querySelector<HTMLElement>('.salon .items-grid')!;
      const box = grid.getBoundingClientRect();
      return [...grid.querySelectorAll<HTMLElement>('.item-tile')].filter((tile) => {
        const r = tile.getBoundingClientRect();
        return r.top < box.bottom - 1 && r.bottom > box.bottom + 1;
      }).length;
    }), '衣橱网格里不应有半截卡片').toBe(0);
    // 轻提示（方案 §1.3）：不压在弹窗正中、价签或配方上，也不压住场景里的页签。用「试衣间」的提示实测它的位置
    await page.getByRole('button', { name: /试衣间/ }).click();
    await expect(page.locator('.toast-pill.show')).toContainText('试衣间');
    const toast = await page.evaluate(() => {
      const pill = document.querySelector<HTMLElement>('.toast-pill.show')!;
      const hud = document.querySelector<HTMLElement>('.top-hud')!;
      const left = hud.querySelector<HTMLElement>('.hud-left')!.getBoundingClientRect();
      const right = hud.querySelector<HTMLElement>('.hud-coins')!.getBoundingClientRect();
      const row = document.querySelector<HTMLElement>('.sub-header-row')!;
      const hudBox = hud.getBoundingClientRect();
      return {
        // 用布局位置（offset*）而不是 getBoundingClientRect：轻提示出现时有几毫秒的滑入动画
        top: pill.offsetTop, bottom: pill.offsetTop + pill.offsetHeight,
        left: pill.offsetLeft - pill.offsetWidth / 2, right: pill.offsetLeft + pill.offsetWidth / 2,
        hudTop: hudBox.top, hudBottom: hudBox.bottom, gapLeft: left.right, gapRight: right.left,
        rowTop: row.getBoundingClientRect().top,
        pointerEvents: getComputedStyle(pill).pointerEvents,
      };
    });
    // 只有两种摆法：整个落在顶部栏左右两组之间的空位里，或者贴在顶部栏正下方
    const inGap = toast.left >= toast.gapLeft && toast.right <= toast.gapRight && toast.top >= toast.hudTop - 1 && toast.bottom <= toast.hudBottom + 1;
    const below = toast.top >= toast.hudBottom && toast.top <= toast.hudBottom + 16;
    expect(inGap || below, `轻提示的位置不对：上下 ${toast.top}–${toast.bottom}，左右 ${toast.left}–${toast.right}，顶部栏 ${toast.hudTop}–${toast.hudBottom}，空位 ${toast.gapLeft}–${toast.gapRight}`).toBe(true);
    expect(toast.bottom, '轻提示不应压到下面的页签').toBeLessThanOrEqual(toast.rowTop);
    expect(toast.pointerEvents, '轻提示本体不拦截点击').toBe('none');
    results.push({ name: 'salon-toast', metrics: { doc: { x: 0, y: 0 }, stage: { x: 0, y: 0 }, modal: null, scrollers: [], toast: { top: toast.top, hudBottom: toast.hudBottom, bottom: toast.bottom, firstRowTop: toast.rowTop, placement: inGap ? 'in-hud' : 'below-hud' } } });
    await page.screenshot({ path: join(OUT, `toast-${tag}.png`), animations: 'disabled' });
    await page.getByRole('button', { name: /离开试衣间/ }).click();

    await open('english');
    await audit('english');
    await open('album');
    await audit('album', false);
    // 美妆间和甜品屋都去过了：花园开放（按需加载的场景）
    await saveUntil(page, (save) => unlocksOf(save).includes('garden'), '两个店都去过以后花园应该开放');
    await open('garden');
    await audit('garden', false);

    await expectHealthyPage(page);
    writeFileSync(join(OUT, `metrics-${tag}.json`), JSON.stringify(results, null, 1));
  });
}

test('390x844：找物房间的十一件东西互不压住、不出界，二星提示说的左右和物品实际位置一致 @frozen-device', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'town');
  await page.locator('[data-npc="kitty"]').click();
  await page.getByRole('button', { name: /场景找物/ }).click();
  const finding = page.getByRole('dialog', { name: /Find Objects/ });
  // 43 号 H13：九件东西之外房间里固定多放一把云朵椅和一条红裙子
  await expect(finding.locator('.find-room .find-prop')).toHaveCount(11);
  await expectFindRoomClear(page);
  // 换星级会重新洗牌、重新落位：每换一次都查一遍
  const levels = [/一星/, /二星/, /三星/];
  for (let round = 0; round < 9; round++) {
    await finding.getByRole('button', { name: levels[round % 3] }).click();
    await expectFindRoomClear(page);
    if (round % 3 !== 1) continue;
    // 二星：提示里说「左边 / 中间 / 右边」，被找的那件必须真的在那一侧
    const words = finding.getByRole('button', { name: /看文字/ });
    if (await words.isVisible()) await words.click();
    const line = (await finding.locator('p', { hasText: /^Find the / }).textContent()) ?? '';
    const match = /^Find the (.+?) (on the left|in the middle|on the right)\./.exec(line);
    expect(match, `二星提示的句式：${line}`).not.toBeNull();
    const [, name, side] = match!;
    const actual = await finding.locator('.find-prop').evaluateAll((nodes, wanted) => {
      const room = document.querySelector<HTMLElement>('.find-room')!.getBoundingClientRect();
      const node = nodes.find((el) => (el.getAttribute('aria-label') ?? '').split(' / ')[0].toLowerCase() === wanted)!;
      const r = node.getBoundingClientRect();
      return { side: Number(node.getAttribute('data-side')), third: (r.left + r.width / 2 - room.left) / room.width };
    }, name.toLowerCase());
    const expected = { 'on the left': [0, 0, 1 / 3], 'in the middle': [1, 1 / 3, 2 / 3], 'on the right': [2, 2 / 3, 1] }[side as 'on the left' | 'in the middle' | 'on the right'];
    expect(actual.side, `${name}：提示说 ${side}，物品却在第 ${actual.side} 侧`).toBe(expected[0]);
    expect(actual.third, `${name}：提示说 ${side}，物品的横向位置却是房间宽度的 ${actual.third.toFixed(3)}`).toBeGreaterThanOrEqual(expected[1]);
    expect(actual.third, `${name}：提示说 ${side}，物品的横向位置却是房间宽度的 ${actual.third.toFixed(3)}`).toBeLessThanOrEqual(expected[2]);
  }
  await page.screenshot({ path: join(OUT, 'find-390x844.png'), animations: 'disabled' });
  await expectHealthyPage(page);
});
