/**
 * 端到端测试专用的账号池。
 *
 * 以前每条用例都在登录页上注册一个新账号：填两遍密码、等服务器算完密码哈希（scrypt）、再等角色选择页出来，一次 2–3 秒。
 * 现在测试进程直接调正式的注册接口（和页面上点「注册并登录」是同一个接口、同一套规则），按小批预先注册「专用测试账号」，
 * 记在这个 worker 进程的内存里；每条用例从池里领一个没人用过的，把它的会话 Cookie 放进自己全新的浏览器上下文——
 * 页面一打开就是已登录状态，直接到角色选择页。游戏照常向服务器确认会话（auth/session），没有任何伪造的登录状态。
 *
 * 隔离没有变：每条用例仍然是一个全新的上下文、一个没人用过的新账号（名下没有任何角色、没有任何存档），用例之间不共享可变状态；
 * 断言「角色选择页上有几个角色」的用例看到的还是干净的账号。所以每个账号注册时各用自己的请求上下文：几个账号共用一个的话，
 * Cookie 罐里只有最后登录的那一个的会话，先注册的拿到的是别人的会话（或者被清空）——两条用例就会登录成同一个账号。
 *
 * 哪些不用这个池：要从注册或登录开始的用例。30、31、32 号里账号、接管、冲突那几条本来就用原生的 `test` 或自己建上下文；
 * 用 `helpers.ts` 的 `test` 又需要登录页的，在文件里写 `test.use({ testAccount: false })`。整套都关掉：设环境变量 E2E_TEST_ACCOUNT=0。
 *
 * 池子只在内存里、只活一个 worker 进程：测试服务端每一轮都是全新的数据库（start-server.mjs），账号没有跨轮复用的余地；
 * 会话 Cookie 和密码也不落盘、不进报告。一轮里每条用例领一个，一共注册的次数和以前的用例数差不多，只是从界面上的一两秒
 * 变成接口上的几十毫秒，而且只在池子空的时候成批做。限流不用担心：测试服务端启动时已经把注册限流放宽（start-server.mjs），
 * 限流本身的验证在服务端单测里。
 *
 * 池按服务端 baseURL 分桶（规范化去掉末尾 `/`），绝不会把 A 服注册的账号 Cookie 发给 B 服。
 * 外部常驻 server 模式（设置了 E2E_EXTERNAL_BASE_URL）下，才可消费 globalSetup（prewarm-server.mjs）预先在该服务上注册的裸账号：
 * 它们仅经进程环境变量（XW_PREWARM_ACCOUNTS_JSON）传入本 worker 内存，且必须同时满足
 * E2E_EXTERNAL_BASE_URL、E2E_PREWARM_BASE_URL、当前 baseURL 三者规范化后完全一致才消费（任一不满足直接忽略，走本分桶池）。
 */
import { request as playwrightRequest, type APIRequestContext, type BrowserContext, type Cookie } from '@playwright/test';

/** 测试服务器上统一使用的密码：只用于这些一次性的测试账号 */
export const E2E_PASSWORD = 'e2e correct horse battery';
/** 游戏挂在站点下的路径（和 helpers.ts 的 SUB 一致） */
const BASE_PATH = '/xiaowang/';
/** 池子空了一次注册几个：够后面几条用例连着用，又不至于第一条约等太久 */
const BATCH = 8;

export interface TestAccount {
  username: string;
  password: string;
  /** 这个账号的会话 Cookie（服务端注册时发给它的那一个） */
  cookies: Cookie[];
}

const pools = new Map<string, TestAccount[]>();
const fillings = new Map<string, Promise<void>>();
let prewarmLoaded = false;
let prewarmExternalPool: TestAccount[] = [];

const normalizeBaseURL = (baseURL: string): string => baseURL.trim().replace(/\/+$/, '');

/** 懒加载一次 globalSetup 经进程 env 传进来的预建裸账号（只在内存，容错解析失败当空池） */
function loadPrewarmPool(): TestAccount[] {
  if (prewarmLoaded) return prewarmExternalPool;
  prewarmLoaded = true;
  const raw = process.env.XW_PREWARM_ACCOUNTS_JSON;
  const prewarmBase = process.env.E2E_PREWARM_BASE_URL;
  if (!raw || !prewarmBase) return prewarmExternalPool;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return prewarmExternalPool;
    prewarmExternalPool = parsed.filter((item): item is TestAccount => {
      if (!item || typeof item !== 'object') return false;
      const candidate = item as Partial<TestAccount>;
      return typeof candidate.username === 'string' && candidate.username.length > 0
        && typeof candidate.password === 'string'
        && Array.isArray(candidate.cookies) && candidate.cookies.length > 0;
    });
  } catch {
    prewarmExternalPool = [];
  }
  return prewarmExternalPool;
}

/**
 * 注册一个账号，拿到它自己的会话 Cookie。每个账号一个请求上下文（一个 Cookie 罐），注册完就关掉。
 * 这个上下文只用来发请求，不起浏览器。
 */
async function registerOne(api: APIRequestContext, username: string): Promise<TestAccount> {
  const response = await api.post(`${BASE_PATH}api/v1/auth/register`, { data: { username, password: E2E_PASSWORD }, headers: { 'x-dreamtown-request': '1' } });
  if (!response.ok()) throw new Error(`注册专用测试账号失败：HTTP ${response.status()} ${(await response.text()).slice(0, 200)}`);
  const cookies = (await api.storageState()).cookies;
  if (!cookies.length) throw new Error('注册专用测试账号失败：服务器没有发会话 Cookie');
  return { username, password: E2E_PASSWORD, cookies };
}

/** 池子空了就再注册一小批。一批里有一个失败就整批不要，下一条用例再试 */
async function refill(baseURL: string): Promise<void> {
  const usernames = Array.from({ length: BATCH }, () => `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
  const accounts = await Promise.all(usernames.map(async (username) => {
    const api = await playwrightRequest.newContext({ baseURL });
    try {
      return await registerOne(api, username);
    } finally {
      await api.dispose();
    }
  }));
  const key = normalizeBaseURL(baseURL);
  const bucket = pools.get(key) ?? [];
  bucket.push(...accounts);
  pools.set(key, bucket);
}

/** 领一个没人用过的专用测试账号 */
export async function claimTestAccount(baseURL: string): Promise<TestAccount> {
  const key = normalizeBaseURL(baseURL);
  const externalBase = normalizeBaseURL(process.env.E2E_EXTERNAL_BASE_URL ?? '');
  const prewarmBase = normalizeBaseURL(process.env.E2E_PREWARM_BASE_URL ?? '');
  const prewarm = loadPrewarmPool();
  // 三重一致才消费预建池：必须处于外部直连模式（E2E_EXTERNAL_BASE_URL 非空），且预建来源与当前目标 server 完全相同；
  // 本地兜底模式（未设 E2E_EXTERNAL_BASE_URL）或 baseURL 不同（如私有时钟 server）一律忽略预建池，只走本分桶池。
  if (externalBase && externalBase === key && prewarmBase === key && prewarm.length) {
    const prewarmed = prewarm.pop();
    if (prewarmed) return prewarmed;
  }
  let bucket = pools.get(key);
  if (!bucket?.length) {
    // 同一个 baseURL 桶里两条用例同时发现池子空了，也只补一次；不同 baseURL 桶互不串号
    let filling = fillings.get(key);
    if (!filling) {
      filling = refill(baseURL).finally(() => {
        fillings.delete(key);
      });
      fillings.set(key, filling);
    }
    await filling;
    bucket = pools.get(key);
  }
  // 后注册的先领：一批里的顺序是固定的（Promise.all 按发起的顺序给结果），同一个 worker 里领到的账号名可以复现
  const account = bucket?.pop();
  if (!account) throw new Error('专用测试账号池是空的');
  return account;
}

/** 把账号的会话放进一个全新的浏览器上下文：页面一打开就是已登录状态 */
export const signInTestAccount = (context: BrowserContext, account: TestAccount): Promise<void> => context.addCookies(account.cookies);
