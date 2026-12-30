/**
 * TestHub 客户端配置一键分发：共享纯规则与 TestAgent 本地 cli.json 写入器（Node ESM，零第三方依赖）。
 *
 * 分层约束：
 * - 本模块同时被 Hub（engine.mjs 清洗上报）与 TestAgent（agent.mjs 执行下发）引用，绝不 import Hub 专属模块（符合 D4 门禁）；
 * - Hub 侧状态控制器在 ./cli-config-hub.mjs，仅由 server.mjs 引用。
 *
 * 安全红线：
 * 1. 只有管理员点击「分发配置」进入 Hub targets 名单的机器，才会在自身 health ACK 收到 cliConfig 指令（含 adminToken）；
 * 2. 目标路径由 TestAgent 本地固定计算为 <homedir>/.testhub/cli.json，指令不接受任何路径字段（杜绝路径穿越/任意文件写入）；
 * 3. cli.json 内容为 { url, adminToken }，其中 url 使用 TestAgent 自身 config.url（规范化后与 cli.mjs loadConfig 一致），编码为无 BOM UTF-8；
 * 4. TestAgent 上报给 Hub 的 cliConfig 状态绝不包含 adminToken 或文件全文，只含 adminToken 的域分隔 SHA-256 指纹与文件哈希；
 * 5. 目标文件位于当前用户私有目录 ~/.testhub/ 下并继承其私有 ACL（默认仅本人 + SYSTEM + Administrators 可读），保留目录继承权限不改写 ACL 继承链；
 * 6. 所有返回状态字段白名单构造、可 JSON 序列化，异常文本不带文件内容或 token。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { dirname, join } from 'node:path';

export const CLI_CONFIG_FILENAME = 'cli.json';
export const CLI_CONFIG_DIR_NAME = '.testhub';
export const CLI_CONFIG_DISPLAY_PATH = '~/.testhub/cli.json';

const ADMIN_TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_ERROR_TEXT = 160;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  if (!ipv4.slice(1).every((part) => Number(part) <= 255)) return false;
  return ipv4[1] === '127';
}

/** 与 cli.mjs loadConfig 完全一致的 url 规范化：origin + 去尾斜杠路径前缀；非法抛 Error */
export function normalizeCliBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048) throw new Error('invalid cli config url');
  const url = new URL(rawUrl);
  if (url.username || url.password) throw new Error('url must not embed credentials');
  if (url.search || url.hash) throw new Error('url must not include query or hash');
  if (url.protocol === 'http:') {
    if (!isLoopbackHostname(url.hostname)) throw new Error('http url must target loopback');
  } else if (url.protocol !== 'https:') {
    throw new Error('url protocol must be http or https');
  }
  const prefix = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${prefix}`;
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** adminToken 的域分隔指纹：上报与展示只用它，绝不回传 token 原文 */
export function tokenFingerprint(adminToken) {
  if (typeof adminToken !== 'string' || !ADMIN_TOKEN_RE.test(adminToken)) return null;
  return sha256Hex(`testhub-cli-admin-token\0${adminToken}`);
}

/** 构造落盘的 cli.json 文本（键序固定 url、adminToken；纯 LF、无 BOM） */
export function buildCliConfigText({ url, adminToken }) {
  const normalizedUrl = normalizeCliBaseUrl(url);
  if (typeof adminToken !== 'string' || !ADMIN_TOKEN_RE.test(adminToken)) throw new Error('invalid adminToken format');
  return JSON.stringify({ url: normalizedUrl, adminToken }, null, 2) + '\n';
}

export function cliConfigTextSha256(text) {
  return sha256Hex(String(text).replace(/\r\n/g, '\n'));
}

export function cliConfigTargetPath(homeDir = osHomedir()) {
  return join(homeDir, CLI_CONFIG_DIR_NAME, CLI_CONFIG_FILENAME);
}

function cleanErrorText(value) {
  if (typeof value !== 'string' || !value) return '';
  return value.split('').filter((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 32 && c !== 127;
  }).join('').replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_TEXT);
}

function cleanIsoOrNull(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 40 ? value : null;
}

function cleanSha256OrNull(value) {
  return typeof value === 'string' && SHA256_RE.test(value) ? value : null;
}

/** Hub 侧对 TestAgent health body 中 cliConfig 上报的白名单清洗（绝不保留 adminToken / content 等敏感字段） */
export function sanitizeCliConfigState(raw) {
  if (!isPlainObject(raw)) return null;
  let url = null;
  if (typeof raw.url === 'string') {
    try { url = normalizeCliBaseUrl(raw.url); } catch { url = null; }
  }
  return {
    ok: raw.ok === true,
    inFlight: raw.inFlight === true,
    adminTokenSha256: cleanSha256OrNull(raw.adminTokenSha256),
    sha256: cleanSha256OrNull(raw.sha256),
    url,
    path: typeof raw.path === 'string' && raw.path.length > 0 && raw.path.length <= 300 ? raw.path : CLI_CONFIG_DISPLAY_PATH,
    appliedEpoch: Number.isInteger(raw.appliedEpoch) && raw.appliedEpoch >= 0 && raw.appliedEpoch <= 1_000_000_000 ? raw.appliedEpoch : null,
    appliedAt: cleanIsoOrNull(raw.appliedAt),
    checkedAt: cleanIsoOrNull(raw.checkedAt),
    error: cleanErrorText(raw.error),
  };
}

/** 校验 Hub 下发的 cliConfig 指令（ACK 字段），非法抛 Error（错误信息不带值） */
export function validateCliConfigDirective(raw) {
  if (!isPlainObject(raw)) throw new Error('cliConfig directive must be an object');
  if (!Number.isInteger(raw.epoch) || raw.epoch < 1 || raw.epoch > 1_000_000_000) throw new Error('invalid cliConfig epoch');
  if (typeof raw.adminToken !== 'string' || !ADMIN_TOKEN_RE.test(raw.adminToken)) throw new Error('invalid cliConfig adminToken');
  return { epoch: raw.epoch, adminToken: raw.adminToken };
}

/**
 * 读取本地 cli.json 的真实状态（只读，不写文件）。
 * 解析失败/缺失时对应哈希与 url 为 null，用于判断「已分发内容是否仍在磁盘上保持一致」。
 */
export function summarizeLocalCliConfigFile({ filePath, readFileImpl = readFileSync } = {}) {
  const checkedAt = new Date().toISOString();
  const base = {
    ok: false, url: null, sha256: null, adminTokenSha256: null,
    path: typeof filePath === 'string' && filePath ? filePath : CLI_CONFIG_DISPLAY_PATH,
    checkedAt, error: '',
  };
  let rawText;
  try {
    rawText = readFileImpl(filePath, 'utf8');
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    return { ...base, error: code === 'ENOENT' ? '' : (code ? `read:${code}` : 'read-failed') };
  }
  try {
    const parsed = JSON.parse(String(rawText));
    if (!isPlainObject(parsed) || typeof parsed.url !== 'string' || typeof parsed.adminToken !== 'string' || !ADMIN_TOKEN_RE.test(parsed.adminToken)) {
      return { ...base, error: 'schema-invalid' };
    }
    const normalizedUrl = normalizeCliBaseUrl(parsed.url);
    const canonicalText = buildCliConfigText({ url: normalizedUrl, adminToken: parsed.adminToken });
    return {
      ...base,
      ok: true,
      url: normalizedUrl,
      sha256: cliConfigTextSha256(canonicalText),
      adminTokenSha256: tokenFingerprint(parsed.adminToken),
      error: '',
    };
  } catch {
    return { ...base, error: 'invalid-json-or-url' };
  }
}

/**
 * TestAgent 本地执行一次 cli.json 分发写入（幂等、原子写、无 BOM UTF-8、best-effort ACL 收紧）。
 * 返回值严格为 sanitizeCliConfigState 兼容的非敏感状态（绝不包含 adminToken）。
 */
export function applyCliConfigDirective({
  directive: rawDirective,
  url: agentUrl,
  homedir: homeDir = osHomedir(),
  deps = {},
} = {}) {
  const writeFs = deps.writeFileSync || writeFileSync;
  const mkdir = deps.mkdirSync || mkdirSync;
  const rename = deps.renameSync || renameSync;
  const unlink = deps.unlinkSync || unlinkSync;
  const exists = deps.existsSync || existsSync;
  const readImpl = deps.readFileImpl || readFileSync;
  const targetPath = cliConfigTargetPath(homeDir);
  const nowIso = () => (typeof deps.nowIso === 'function' ? deps.nowIso() : new Date().toISOString());

  let directive;
  let normalizedUrl;
  try {
    directive = validateCliConfigDirective(rawDirective);
    normalizedUrl = normalizeCliBaseUrl(agentUrl);
  } catch {
    return { ...summarizeLocalCliConfigFile({ filePath: targetPath, readFileImpl: readImpl }), ok: false, inFlight: false, error: 'invalid-directive', checkedAt: nowIso() };
  }

  const desiredText = buildCliConfigText({ url: normalizedUrl, adminToken: directive.adminToken });
  const desiredHash = cliConfigTextSha256(desiredText);
  const desiredTokenFp = tokenFingerprint(directive.adminToken);

  // 幂等快路径：本地文件已是目标内容则不重写（保留原有权限与 mtime）
  const current = summarizeLocalCliConfigFile({ filePath: targetPath, readFileImpl: readImpl });
  if (current.ok && current.sha256 === desiredHash) {
    return {
      ok: true, inFlight: false, url: current.url, path: targetPath, sha256: current.sha256,
      adminTokenSha256: desiredTokenFp, appliedEpoch: directive.epoch, appliedAt: nowIso(), checkedAt: nowIso(), error: '',
    };
  }

  const dir = dirname(targetPath);
  const tmp = join(dir, `.cli.json.${process.pid}.tmp`);
  try {
    mkdir(dir, { recursive: true });
    try { if (exists(tmp)) unlink(tmp); } catch { /* ignore */ }
    writeFs(tmp, desiredText, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    rename(tmp, targetPath);
    const verify = summarizeLocalCliConfigFile({ filePath: targetPath, readFileImpl: readImpl });
    if (!verify.ok || verify.sha256 !== desiredHash) {
      return { ...verify, ok: false, inFlight: false, error: 'verify-after-write-mismatch', appliedEpoch: directive.epoch, checkedAt: nowIso() };
    }
    return {
      ok: true, inFlight: false, url: verify.url, path: targetPath, sha256: verify.sha256,
      adminTokenSha256: verify.adminTokenSha256, appliedEpoch: directive.epoch, appliedAt: nowIso(), checkedAt: nowIso(), error: '',
    };
  } catch (error) {
    try { if (exists(tmp)) unlink(tmp); } catch { /* ignore */ }
    const code = typeof error?.code === 'string' ? error.code : 'write-failed';
    const after = summarizeLocalCliConfigFile({ filePath: targetPath, readFileImpl: readImpl });
    return { ...after, ok: false, inFlight: false, error: `cli-config-write:${code}`.slice(0, MAX_ERROR_TEXT), checkedAt: nowIso() };
  }
}
