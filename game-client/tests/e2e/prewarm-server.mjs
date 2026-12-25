// Playwright globalSetup：外部常驻 server 模式下，在 worker 启动前预建一批「裸测试账号」（不建角色、不调 GM 发币）。
// Cookie 只存在于内存：通过 runner 进程环境变量 XW_PREWARM_ACCOUNTS_JSON 传给随后 fork 出来的 worker（不落盘）。
// 非外部模式（未设 E2E_EXTERNAL_BASE_URL）立即返回，零副作用。

// 与 test-accounts.ts 的 E2E_PASSWORD 保持一致（.mjs 不直接 import .ts，避免 TS/JS 互引问题）
const E2E_PASSWORD = 'e2e correct horse battery';
/** 环境变量 JSON 长度上限（字符数）：远低于 Windows 单条环境变量 32767 字符上限 */
const MAX_ENV_JSON_LENGTH = 24_000;

/** 把响应里的一条 Set-Cookie 解析成 Playwright Cookie（domain 只用主机名、不带端口，否则会话 Cookie 不发送） */
function parseSetCookie(header, hostname) {
  const segments = String(header).split(';');
  const pair = segments.shift() ?? '';
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;
  let httpOnly = false;
  for (const attr of segments) {
    if (attr.trim().toLowerCase() === 'httponly') httpOnly = true;
  }
  return { name, value, domain: hostname, path: '/', expires: -1, httpOnly, secure: false, sameSite: 'Lax' };
}

async function registerOne(baseURL, origin, hostname) {
  const username = `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  try {
    const response = await fetch(`${baseURL}/xiaowang/api/v1/auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dreamtown-request': '1',
        origin,
      },
      body: JSON.stringify({ username, password: E2E_PASSWORD }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      console.error(`[prewarm] 预建测试账号失败（已跳过）：HTTP ${response.status}`);
      return null;
    }
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    const cookies = setCookies.map((line) => parseSetCookie(line, hostname)).filter(Boolean);
    if (!cookies.length) {
      console.error('[prewarm] 预建测试账号失败（已跳过）：服务器没有发会话 Cookie');
      return null;
    }
    return { username, password: E2E_PASSWORD, cookies };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[prewarm] 预建测试账号异常（已跳过）：${message}`);
    return null;
  }
}

export default async function globalSetup() {
  const rawBaseURL = String(process.env.E2E_EXTERNAL_BASE_URL ?? '').trim();
  if (!rawBaseURL) return;

  const baseURL = rawBaseURL.replace(/\/+$/, '');
  const { origin, hostname } = new URL(baseURL);

  // 先清掉旧值再设置，避免 runner 环境里的残留账号串到本轮
  delete process.env.XW_PREWARM_ACCOUNTS_JSON;
  process.env.E2E_PREWARM_BASE_URL = baseURL;

  const rawCount = Number(process.env.E2E_PREWARM_ACCOUNT_COUNT || 16);
  const count = Number.isFinite(rawCount) ? Math.min(64, Math.max(0, Math.trunc(rawCount))) : 16;
  if (count === 0) {
    process.env.XW_PREWARM_ACCOUNTS_JSON = '[]';
    return;
  }

  const settled = await Promise.all(Array.from({ length: count }, () => registerOne(baseURL, origin, hostname)));
  const accounts = settled.filter((account) => account !== null);

  // 控制环境变量体积在安全范围内：超长按整账号从末尾截断，绝不截断半个 JSON
  let json = JSON.stringify(accounts);
  while (accounts.length > 0 && json.length > MAX_ENV_JSON_LENGTH) {
    accounts.pop();
    json = JSON.stringify(accounts);
  }
  if (json.length > MAX_ENV_JSON_LENGTH) json = '[]';

  process.env.XW_PREWARM_ACCOUNTS_JSON = json;
}
