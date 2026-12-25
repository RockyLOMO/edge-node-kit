/**
 * 旧版浏览器上的「第一轮」冒烟检查。手动运行，不属于 npm test 和端到端测试。
 *
 * 为什么要单独写：端到端测试靠 Playwright 的可见性检查和自动点击，这些依赖浏览器里比较新的接口
 * （例如 Element.checkVisibility，Chromium 105 才有），在旧浏览器上一条用例都跑不起来——是工具跑不动，不是游戏有问题。
 * 所以这里只用最原始的操作：页面内 click()、鼠标按下 / 移动 / 抬起、改地址栏、直接读 IndexedDB。
 *
 * 走的流程和端到端测试里的第一轮相同：
 *   建号 → 向导 → 拖动小床 → 照顾宠物 → 第一份奖励 → 做甜品并上菜 → 精品店买挂画 → 回家挂到墙上 →
 *   保存 / 套用房间方案 → 拍照入册 → 地图预告 → 魔法花园种一朵花（P1） → 刷新后进度都在
 * 每一步都直接读 IndexedDB 核对结果；全程不允许出现脚本错误和失败的请求。
 *
 * 用法（在 game-client/ 下）：
 *   npm run test:old-engine                    先构建，再用本机的 Edge 跑
 *   npm run test:old-engine -- chrome          换一个浏览器做对照（channel 的取值见 Playwright 文档）
 *   node tests/manual/old-engine-first-loop.mjs msedge D:\某个目录    第二个参数指定截图输出目录
 * 截图默认存到系统临时目录下 ai/<日期>/dreamtown-old-engine/<浏览器>/，不放进项目里。
 * 端口默认 4181，被占用时用环境变量 OLD_ENGINE_PORT 换一个。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const GAME = fileURLToPath(new URL('../../', import.meta.url));
const PORT = Number(process.env.OLD_ENGINE_PORT ?? 4181);
const BASE = `http://127.0.0.1:${PORT}/xiaowang/`;
const channel = process.argv[2] ?? 'msedge';
const today = new Date();
const OUT = resolve(process.argv[3] ?? join(tmpdir(), 'ai', `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`, 'dreamtown-old-engine', channel));
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve_) => setTimeout(resolve_, ms));

/** 起端到端测试用的那个静态服务器（子路径部署），等它能响应为止 */
async function startServer() {
  const child = spawn(process.execPath, ['tests/e2e/static-server.mjs', String(PORT), process.argv[4] ?? 'dist'], { cwd: GAME, stdio: 'ignore' });
  const deadline = Date.now() + 15000;
  for (;;) {
    const up = await new Promise((done) => {
      const request = get(`${BASE}index.html`, (response) => {
        response.resume();
        done(response.statusCode === 200);
      });
      request.on('error', () => done(false));
      request.setTimeout(1500, () => {
        request.destroy();
        done(false);
      });
    });
    if (up) return child;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`静态服务器没有在端口 ${PORT} 上启动。端口可能被占用，可以换一个 OLD_ENGINE_PORT。`);
    }
    await sleep(300);
  }
}

const server = await startServer();
const browser = await chromium.launch({ channel, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
const issues = [];
page.on('console', (message) => {
  if (message.type() === 'error') issues.push(`console.error: ${message.text()}`);
});
page.on('pageerror', (error) => issues.push(`pageerror: ${error.message}`));
page.on('requestfailed', (request) => {
  if (request.failure()?.errorText !== 'net::ERR_ABORTED') issues.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`);
});
page.on('response', (response) => {
  if (response.status() >= 400) issues.push(`http ${response.status()}: ${response.url()}`);
});

console.log(`浏览器：${channel}（${browser.version()}）    截图：${OUT}`);

// ───────────────────── 基本操作（都不经过 Playwright 的可见性检查） ─────────────────────

/** 等到页面上出现这个选择器对应的元素为止 */
const waitFor = (selector, ms = 15000) => page.waitForFunction((sel) => !!document.querySelector(sel), selector, { timeout: ms });

const shot = async (name) => {
  await page.screenshot({ path: join(OUT, `${name}.png`) });
};

/** 找到名字里带这段文字的按钮并点它（在页面里直接 click）。exact = true 时要求名字完全相等；scope 限定在某个区域里（取最后一个匹配的区域） */
const click = (text, { exact = false, scope = '' } = {}) =>
  page.evaluate(
    ({ text, exact, scope }) => {
      const norm = (value) => (value ?? '').replace(/\s+/g, ' ').trim();
      const root = scope ? [...document.querySelectorAll(scope)].pop() : document;
      if (!root) return `SCOPE NOT FOUND: ${scope}（要在里面找「${text}」）`;
      const candidates = [...root.querySelectorAll('button, [role="button"], [role="tab"], a, label')].filter((el) => !el.disabled && !el.closest('svg'));
      const el = candidates.find((item) => {
        const name = norm(item.getAttribute('aria-label') || item.textContent);
        return exact ? name === text : name.includes(text) || norm(item.textContent).includes(text);
      });
      if (!el) return `NOT FOUND: ${text}`;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return 'ok';
    },
    { text, exact, scope },
  );

const must = async (label, options) => {
  const result = await click(label, options);
  assert.equal(result, 'ok', `找不到按钮「${label}」`);
};

const text = (selector) => page.evaluate((sel) => (document.querySelector(sel)?.textContent ?? '').replace(/\s+/g, ' ').trim(), selector);

/** 小屋画布上某个逻辑坐标（400×360）在页面上的位置；先把画布滚到屏幕中间 */
const roomPoint = async (x, y) => {
  const box = await page.evaluate(() => {
    const canvas = document.querySelector('.room-canvas');
    canvas.scrollIntoView({ block: 'center', inline: 'center' });
    return canvas.getBoundingClientRect().toJSON();
  });
  const cell = box.width / 400;
  return { x: box.x + cell * x, y: box.y + cell * y };
};

/** 用鼠标从一个逻辑坐标拖到另一个逻辑坐标 */
const dragInRoom = async (fromPoint, toPoint) => {
  const from = await roomPoint(...fromPoint);
  const to = await roomPoint(...toPoint);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 24, from.y, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
};

/** 不经过游戏代码，直接从 IndexedDB 读出这个角色的关键数据 */
const readSave = () =>
  page
    .evaluate(
      () =>
        new Promise((resolve_, reject) => {
          const id = localStorage.getItem('dreamtown.currentProfileId');
          if (!id) {
            resolve_(null);
            return;
          }
          const request = indexedDB.open('dreamtown');
          request.onsuccess = () => {
            const db = request.result;
            const names = ['profiles', 'inventory', 'rooms', 'album', 'progress', 'garden'];
            const transaction = db.transaction(names, 'readonly');
            const rows = {};
            let left = names.length;
            for (const name of names) {
              const reading = transaction.objectStore(name).getAll();
              reading.onsuccess = () => {
                rows[name] = reading.result;
                left -= 1;
                if (left > 0) return;
                db.close();
                const mine = (store) => rows[store].filter((row) => row.characterId === id);
                const home = mine('rooms').find((row) => String(row.roomId).endsWith(':home'));
                resolve_({
                  coins: mine('inventory')[0]?.coins,
                  unlocks: mine('progress')[0]?.unlocks,
                  layouts: home?.layouts.length ?? 0,
                  bed: home?.furniture.find((item) => item.instanceId === 'f_bed'),
                  painting: home?.furniture.find((item) => item.furnitureId === 'painting'),
                  albumCount: mine('album').length,
                  hasPng: mine('album').some((photo) => photo.png instanceof Blob),
                  // 魔法花园（P1）：花圃、花篮
                  garden: mine('garden')[0] ?? null,
                });
              };
              reading.onerror = () => reject(reading.error);
            }
          };
          request.onerror = () => reject(request.error);
        }),
    );

/** 反复读存档，直到条件成立（等游戏把上一步写进去） */
const saveUntil = async (predicate, message) => {
  for (let guard = 0; guard < 40; guard++) {
    const save = await readSave();
    if (save && predicate(save)) return save;
    await sleep(250);
  }
  return assert.fail(message);
};

/** 把打开着的弹窗都关掉（从最上面一层开始，点它最后一个按钮，没有就点关闭） */
const closeDialogs = async () => {
  for (let guard = 0; guard < 8; guard++) {
    const closed = await page.evaluate(() => {
      const top = [...document.querySelectorAll('.modal-backdrop.open')].pop();
      if (!top) return false;
      const buttons = top.querySelectorAll('.modal-actions button');
      // 关闭按钮的无障碍名称现在跟着按钮上的双语文字走（ui/feedback.ts），这里按标题栏里的关闭按钮本身来找
      const button = buttons[buttons.length - 1] ?? top.querySelector('.modal-header .icon-pill-btn');
      if (!button) return false;
      button.click();
      return true;
    });
    if (!closed) return;
    await sleep(250);
  }
};

const goScene = async (scene, selector, name) => {
  await closeDialogs();
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `/${scene}`);
  await waitFor(selector);
  await sleep(700);
  await shot(name);
};

/** 一步操作：通过就打一行 ok，不通过就截图、报错并停下 */
const step = async (name, run) => {
  try {
    await run();
    console.log(`  ok   ${name}`);
  } catch (error) {
    await page.screenshot({ path: join(OUT, `FAIL-${name}.png`) }).catch(() => {});
    console.log(`  FAIL ${name}：${String(error.message).split('\n').slice(0, 4).join(' | ')}`);
    throw error;
  }
};

// ───────────────────── 第一轮 ─────────────────────

let failed = false;
try {
  await step('打开游戏', async () => {
    await page.goto(BASE);
    await waitFor('.profiles', 20000);
    await sleep(500);
    await shot('01-profiles');
  });

  await step('创建角色 6 步', async () => {
    await must('开始创建我的角色');
    await waitFor('.create-layout');
    await sleep(300);
    for (let index = 0; index < 5; index++) {
      await must('下一步 →');
      await sleep(250);
    }
    await must('拿到钥匙');
    // 进入游戏前要先把这套声音下载好，再点一次「开始游戏」（浏览器要求有用户操作才能出声）
    await waitFor('#loading-root:not([hidden]) button', 180000);
    await must('开始游戏');
    await waitFor('.room-editor');
    await waitFor('.modal-guide', 10000);
    await sleep(500);
    assert.ok((await text('.modal-guide')).includes('新家的钥匙'), '向导弹窗的内容不对');
  });

  await step('向导 → 拖动小床', async () => {
    await must('你好呀', { scope: '.modal-box' });
    await page.waitForFunction(() => document.querySelector('.modal-box')?.textContent.includes('去我的秘密小屋'), null, { timeout: 10000 });
    await must('去我的秘密小屋', { scope: '.modal-box' });
    await sleep(400);
    await must('摆家具');
    await sleep(300);
    assert.equal((await readSave()).bed.x, 0, '小床一开始应在左下角');
    await dragInRoom([40, 290], [160, 250]);
    const moved = await saveUntil((save) => save.bed.x === 3, '拖动小床后没有保存');
    assert.deepEqual([moved.bed.x, moved.bed.y], [3, 1], '小床应移动到 (3,1)');
    await shot('03-home-arranged');
  });

  await step('照顾小伙伴 → 第一份奖励', async () => {
    await must('互动');
    await sleep(300);
    await must('照顾小伙伴');
    await waitFor('.modal-pet', 8000);
    await sleep(400);
    await must('摸摸', { scope: '.modal-pet' });
    await sleep(500);
    assert.ok((await text('.modal-pet')).includes('亲密度 1'), '亲密度应为 1');
    await must('好了', { scope: '.modal-pet' });
    await page.waitForFunction(() => [...document.querySelectorAll('.modal-reward')].some((modal) => modal.textContent.includes('新家的钥匙')), null, { timeout: 8000 });
    assert.equal((await readSave()).coins, 32, '领奖后应有 32 星星币');
    await shot('04-first-reward');
    await must('去做第一份甜品', { scope: '.modal-reward' });
    await waitFor('.bakery');
  });

  await step('厨房做甜品并上菜', async () => {
    await must('拿一个', { scope: '.kitchen' });
    await sleep(200);
    // 配方里还差哪种材料（读配方列表里的「已有 / 需要」），就点对应的材料。
    // 材料名只读 .ingredient-name：列表里还有一句「还需 N 份 / 已配齐」，整段读会把名字拼成「面粉 还需 2 份」而找不到按钮
    const needs = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.kitchen .recipe-ingredients li')].map((li) => {
          const counter = li.querySelector('b');
          const [have, count] = (counter?.textContent ?? '0/0').split('/').map(Number);
          const name = li.querySelector('.ingredient-name');
          return { zh: name?.getAttribute('data-zh') ?? (name?.textContent ?? '').trim(), have, count };
        }),
      );
    for (let guard = 0; guard < 60; guard++) {
      const need = (await needs()).find((item) => item.have < item.count);
      if (!need) break;
      const added = await page.evaluate((zh) => {
        const button = [...document.querySelectorAll('.kitchen .ingredients-grid .ing-tile')].find((item) => (item.getAttribute('aria-label') ?? '').startsWith(`加入${zh}（`));
        if (!button) return false;
        button.click();
        return true;
      }, need.zh);
      assert.ok(added, `找不到材料「${need.zh}」的按钮`);
      await sleep(150);
    }
    assert.ok((await needs()).every((item) => item.have === item.count), '配方里的材料都加够了');
    // 搅拌 / 烘烤各有几秒钟的动画：等它开始，再等它结束
    for (const [label, busy] of [['搅拌均匀', '.busy-stir'], ['放进烤箱', '.busy-bake']]) {
      if ((await click(label)) !== 'ok') continue;
      await page.waitForFunction((selector) => !!document.querySelector(selector), busy, { timeout: 1500 }).catch(() => {});
      await page.waitForFunction((selector) => !document.querySelector(selector), busy, { timeout: 10000 });
    }
    // 客人指定的顶料（散客没有要求）
    for (let guard = 0; guard < 12; guard++) {
      const picked = await page.evaluate(() => {
        const tile = document.querySelector('.toppings-grid .ing-tile.is-required:not(.selected)');
        if (!tile) return false;
        tile.click();
        return true;
      });
      if (!picked) break;
      await sleep(150);
    }
    await shot('05-bakery-kitchen');
    await must('做好啦，端出去', { scope: '.kitchen' });
    await sleep(300);
    await must('直接端给客人');
    await page.waitForFunction(() => [...document.querySelectorAll('.modal-reward')].some((modal) => modal.textContent.includes('第一份甜品')), null, { timeout: 8000 });
    const save = await readSave();
    assert.equal(save.coins, 52, '第一份甜品的奖励到账后应有 52 星星币');
    assert.deepEqual(save.unlocks, ['shop'], '精品店应已解锁');
    await must('继续故事', { scope: '.modal-reward' });
    await waitFor('.shop');
    await sleep(600);
    await shot('06-shop');
  });

  await step('精品店买挂画 → 回家挂到墙上', async () => {
    await must('家具');
    await sleep(300);
    await must('彩虹挂画');
    await waitFor('.modal-box', 8000);
    await sleep(300);
    await must('买下');
    await saveUntil((save) => save.coins === 42, '买挂画后应剩 42 星星币');
    await goScene('home', '.room-editor', '07-home');
    await must('摆家具');
    await sleep(300);
    if (await page.locator('.room-tray button', { hasText: '打开家具目录' }).count()) await must('打开家具目录');
    await must('拿起彩虹挂画');
    await page.waitForFunction(() => document.querySelector('.room-tray')?.textContent.includes('拿着「彩虹挂画」'), null, { timeout: 8000 });
    // 拿着家具时点一下墙上左边的空位，就挂在那里
    const wall = await roomPoint(80, 60);
    await page.mouse.click(wall.x, wall.y);
    const hung = await saveUntil((save) => !!save.painting, '挂画没有挂到墙上');
    assert.deepEqual([hung.painting.x, hung.painting.y], [1, -2], '挂画应挂在墙上左边的位置');
    await shot('08-home-painting');
  });

  await step('房间方案：保存 → 挪动小床 → 套用方案恢复', async () => {
    await must('房间', { scope: '.tab-bar' });
    await sleep(300);
    await must('保存现在的摆法');
    await waitFor('.modal-box', 8000);
    await sleep(200);
    await must('保存', { scope: '.modal-actions' });
    await saveUntil((save) => save.layouts === 1, '应保存 1 套房间方案');
    await page.waitForFunction(() => !document.querySelector('.modal-backdrop.open'), null, { timeout: 8000 });
    // 把小床拖回左下角，再套用刚才保存的方案
    await must('摆家具');
    await sleep(300);
    await dragInRoom([160, 250], [40, 290]);
    await saveUntil((save) => save.bed.x === 0, '小床应被拖回左下角');
    await must('房间', { scope: '.tab-bar' });
    await sleep(300);
    await must('▸ ');
    const restored = await saveUntil((save) => save.bed.x === 3, '套用方案后小床没有回到原位');
    assert.deepEqual([restored.bed.x, restored.bed.y], [3, 1], '套用方案后小床应回到 (3,1)');
    await shot('09-layout-restored');
  });

  await step('去美妆间拍照入册', async () => {
    await goScene('salon', '.salon', '10-salon');
    await must('拍照');
    await sleep(400);
    await must('咔嚓！保存到相册');
    await page.waitForFunction(() => [...document.querySelectorAll('.modal-reward')].some((modal) => modal.textContent.includes('挑一件心爱的小物')), null, { timeout: 8000 });
    const save = await readSave();
    assert.equal(save.coins, 57, '拍照奖励到账后应有 57 星星币');
    assert.equal(save.albumCount, 1, '相册里应有 1 张照片');
    assert.equal(save.hasPng, true, '照片应带 PNG 图片');
    await shot('11-photo-reward');
    await goScene('album', '.album', '12-album');
  });

  await step('地图和未开放的建筑', async () => {
    await goScene('town', '.town-canvas', '13-town');
    // 魔法花园（P1）现在是正式场景，去美妆间拍过照、也在魔法屋做过甜品，所以已经开放；这里只看还没开放的两处
    for (const [scene, name] of [['petpark', '萌宠乐园'], ['party', '派对厅']]) {
      await page.evaluate((id) => document.querySelector(`.town-canvas [data-scene="${id}"]`).dispatchEvent(new MouseEvent('click', { bubbles: true })), scene);
      // 弹窗里的话是一个字一个字出来的，等它说完。新手故事做完以后，预告会从「先去别的地方玩」变成「还在装修中」
      await page.waitForFunction((title) => [...document.querySelectorAll('.modal-box')].some((modal) => modal.textContent.includes(title) && /现在先去别的地方玩吧|还在装修中/.test(modal.textContent)), name, { timeout: 10000 });
      await shot(`13-town-${scene}`);
      await must('知道啦', { scope: '.modal-box' });
      await sleep(200);
    }
    await goScene('bakery', '.bakery', '14-bakery');
  });

  await step('魔法花园：种一朵粉郁金香，浇水、晒太阳、采摘', async () => {
    await goScene('garden', '.garden', '15-garden');
    await must('粉郁金香的种子', { scope: '.seed-row' });
    await sleep(200);
    const plot = '.plot-tile[data-plot="0"]';
    const label = () => page.evaluate((selector) => document.querySelector(selector)?.getAttribute('aria-label') ?? '', plot);
    assert.equal(await label(), '第 1 块花圃：空地，点我种花');
    for (const expected of ['粉郁金香，该浇水了', '粉郁金香，该晒太阳了', '粉郁金香开花啦，快来采摘']) {
      await page.evaluate((selector) => document.querySelector(selector).click(), plot);
      await page.waitForFunction(({ selector, part }) => (document.querySelector(selector)?.getAttribute('aria-label') ?? '').includes(part), { selector: plot, part: expected }, { timeout: 10000 });
    }
    await shot('15-garden-bloom');
    await page.evaluate((selector) => document.querySelector(selector).click(), plot);
    const save = await saveUntil((s) => s.garden?.flowers?.tulip === 2, '采下的花没有放进花篮');
    assert.equal(save.garden.plots.length, 4, '应该有 4 块花圃');
    assert.equal(save.garden.plots[0].stage, 0, '采摘后花圃应该回到空地');
    assert.ok(save.unlocks.includes('garden'), '魔法花园应该已经开放');
    await waitFor('.toast-pill.show');
    await shot('15-garden-harvested');
  });

  await step('P2：种白雏菊，四步后存入花篮', async () => {
    await must('白雏菊的种子', { scope: '.seed-row' });
    const plot = '.plot-tile[data-plot="0"]';
    for (const expected of ['白雏菊，该浇水了', '白雏菊，该晒太阳了', '白雏菊开花啦，快来采摘']) {
      await page.evaluate((selector) => document.querySelector(selector).click(), plot);
      await page.waitForFunction(({ selector, part }) => (document.querySelector(selector)?.getAttribute('aria-label') ?? '').includes(part), { selector: plot, part: expected }, { timeout: 10000 });
    }
    await shot('16-p2-daisy');
    await page.evaluate((selector) => document.querySelector(selector).click(), plot);
    await saveUntil((s) => s.garden?.flowers?.daisy === 2, '白雏菊应保存在花篮里');
  });

  await step('刷新后进度都在', async () => {
    await page.reload();
    await waitFor('.app-shell', 20000);
    await sleep(1200);
    const save = await readSave();
    assert.equal(save.coins, 57, '刷新后星星币应还是 57');
    assert.equal(save.albumCount, 1, '刷新后相册应还有 1 张照片');
    assert.deepEqual([save.bed.x, save.bed.y], [3, 1], '刷新后小床位置不变');
    assert.ok(save.painting, '刷新后挂画还在');
    const coinsText = await page.evaluate(() => document.querySelector('[data-hud="coins"]')?.textContent.trim());
    assert.equal(coinsText, '57', '刷新后顶部栏应显示 57');
    await shot('15-after-reload');
  });
} catch {
  failed = true;
} finally {
  console.log('--- 页面错误 / 失败的请求 ---');
  for (const issue of issues) console.log(`     ${issue.slice(0, 300)}`);
  console.log(`共 ${issues.length} 条`);
  if (failed || issues.length) {
    console.log(`RESULT: FAIL（${channel} ${browser.version()}）`);
    process.exitCode = 1;
  } else {
    console.log(`RESULT: PASS（${channel} ${browser.version()}）`);
  }
  await browser.close();
  server.kill();
}
