/**
 * 28 号方案批次 F：HTTPS 部署形态。
 * 反向代理终止 TLS（自签名证书，测试专用）→ 转发给本机服务端（TRUST_PROXY=loopback）。
 * 验证：会话 Cookie 带 Secure；Service Worker 在 HTTPS 下注册并接管（断网能重新打开）；
 * 照片按哈希单独上传（安全上下文里才有 crypto.subtle）；接口和静态文件在子路径下都正常。
 *
 * 本机没有受信任的证书。Chrome 启动时带上 `--ignore-certificate-errors-spki-list=<证书公钥指纹>`：
 * 浏览器把这一张证书当成有效证书（而不是「忽略证书错误」——那样页面不算安全上下文，SW 和 crypto.subtle 都不可用）。
 * 即便如此这也只验证「HTTPS + 反代」这条链路本身，不能代替真实证书下的验收。
 */
import { expect as rawExpect, test as base, type LaunchOptions, type Page } from '@playwright/test';
import { once } from 'node:events';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { GetCharacterAlbumResult, ListCharactersResult } from '../../../../shared/save/playProtocol';
import { newIpadContext, createCharacter, dismissGuide, passStartGate, registerAccount } from '../helpers';
import { viewFashionStage } from '../boutique/fixture';
import { visitFashionHouse } from '../boutique/visit';
import { ensureCertificate, findOpenSsl, spkiFingerprint, startHttpsProxy } from '../https-proxy.mjs';
import { killServer, runRoot, startServer, waitForServerPort } from '../start-server.mjs';

const tlsDir = () => join(runRoot(), 'tls');

// 证书按需在 worker 内生成，测试发现和 --list 无需启动 OpenSSL 或写临时目录。
function certificateArgs() {
  if (!findOpenSsl()) return [];
  try {
    return [`--ignore-certificate-errors-spki-list=${spkiFingerprint(ensureCertificate(tlsDir()).cert)}`];
  } catch {
    return [];
  }
}
const rawTest = base.extend<object, { launchOptions: LaunchOptions }>({
  launchOptions: [async ({}, use) => use({ args: certificateArgs() }), { scope: 'worker' }],
});

function health(origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpsRequest(`${origin}/healthz`, { rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    // 单次探测也要有上限：代理没起来时连接会一直挂着，没有超时就是无限等
    req.setTimeout(scaledTimeout('PROBE_REQUEST'), () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function waitForHealth(origin: string, timeoutMs = scaledTimeout('SERVICE_READY')): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await health(origin)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('HTTPS 代理没有起来');
}

// Chromium trusts only this test proxy certificate. Read the online character index
// through the same secure context as the real client, including its Secure cookie.
const cloud = (page: Page):Promise<GetCharacterAlbumResult> =>
  page.evaluate(async () => {
    const read=async<T>(path:string):Promise<T>=>{
      const response=await fetch('api/v1/'+path,{credentials:'same-origin',headers:{'x-dreamtown-request':'1'}});
      if (!response.ok) throw new Error(path+' → '+response.status);
      return response.json();
    };
    const list=await read<ListCharactersResult>('characters');
    if (list.characters.length!==1) throw new Error('Expected a single newly created character');
    const id=list.characters[0].characterId;
    const album=await read<GetCharacterAlbumResult>('characters/'+encodeURIComponent(id)+'/album?limit=1');
    if (album.characterId!==id) throw new Error('Unexpected album owner');
    return album;
  });

rawTest('HTTPS + 反向代理：Secure Cookie、Service Worker 离线重开、照片按哈希上传', async ({ browser, launchOptions }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
  rawTest.skip(!launchOptions.args?.length, '本机没有 OpenSSL（或证书生成失败），生成不了测试证书：HTTPS 形态未验证');
  let backend: ReturnType<typeof startServer> | undefined;
  let backendPort: number | undefined;
  let proxy: ReturnType<typeof startHttpsProxy> | null = null;
  // 最后要断网重新打开：声音得真的在浏览器缓存里，所以这里不用快速缓存
  const context = await newIpadContext(browser, { locale: 'zh-CN', timezoneId: 'Asia/Shanghai' }, { fastVoicePack: false });
  try {
    backend = startServer(0, undefined, { TRUST_PROXY: 'loopback', COOKIE_SECURE: 'auto' });
    backendPort = await waitForServerPort(backend);
    proxy = startHttpsProxy(0, backendPort, tlsDir());
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('HTTPS proxy did not open a loopback TCP port');
    const origin = `https://localhost:${address.port}`;
    const baseURL = `${origin}/xiaowang/`;
    await waitForHealth(origin);

    const page = await context.newPage();
    await page.goto(baseURL);
    await registerAccount(page);
    // 浏览器认为这是安全上下文（证书按「有效」处理，不是「忽略错误」）
    rawExpect(await page.evaluate(() => window.isSecureContext)).toBe(true);
    const cookie = (await context.cookies()).find((c) => c.name === 'dt_session')!;
    rawExpect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Lax' });

    await createCharacter(page);
    await dismissGuide(page);
    await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)), { timeout: scaledTimeout('UI_READY', 20_000) }).toBe(true);

    // 拍一张照片：安全上下文里按哈希单独上传
    await visitFashionHouse(page);
    const room=await viewFashionStage(page);
    await room.locator('[data-boutique-station="photo"]').tap();
    await room.locator('[data-photo-shutter]').tap({timeout:scaledTimeout('ACTOR_ARRIVED',75_000)});
    await room.locator('[data-photo-save]').tap();
    await rawExpect(room.getByText('Open Photos',{exact:true})).toBeVisible({timeout:scaledTimeout('SAVE_CLOUD')});
    await rawExpect.poll(async () => (await cloud(page)).items[0]?.pngRef?.bytes, {timeout:scaledTimeout('SAVE_CLOUD')}).toBeGreaterThan(1000);
    await page.goto(baseURL);
    const index=await cloud(page);
    rawExpect(index.items).toHaveLength(1);
    const ref=index.items[0].pngRef!;
    rawExpect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
    rawExpect(index.items[0]).not.toHaveProperty('pngDataUrl');
    rawExpect(index.items[0]).not.toHaveProperty('svg');
    const uploaded=await page.evaluate(async path=>{
      const response=await fetch(path,{credentials:'same-origin',headers:{'x-dreamtown-request':'1'}});
      return {ok:response.ok,type:response.headers.get('content-type'),bytes:(await response.arrayBuffer()).byteLength};
    },'api/v1/characters/'+encodeURIComponent(index.characterId)+'/photos/'+ref.sha256);
    rawExpect(uploaded).toMatchObject({ok:true,type:rawExpect.stringContaining('image/png'),bytes:ref.bytes});

    // 断网重新打开：页面和声音都来自缓存
    await context.setOffline(true);
    try {
      await page.reload();
      await rawExpect(page.locator('.account-bar')).toHaveAttribute('data-account-status', 'offline');
      await page.getByRole('button', { name: /继续/ }).first().click();
      // 资源全部命中缓存、这个标签页刚才已经点过一次：不再要求点击；第一次没过这道门时才显示按钮
      await passStartGate(page);
      // 「继续」回到上次离开的场景（这条用例里是时尚馆），不一定是小屋：等任意场景挂上来
      await page.waitForSelector('#app[data-game-scene]', { timeout: scaledTimeout('NAVIGATION', 30_000) });
    } finally {
      await context.setOffline(false);
    }
  } finally {
    await context.close();
    proxy?.close();
    if (backendPort) await killServer(backendPort);
    else backend?.kill();
  }
});
