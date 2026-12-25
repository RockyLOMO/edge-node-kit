/**
 * 微软 Azure 官方语音接口的文本合成：把一段英文合成成 mp3。给 gen-voice.mjs（主声音 maisie）和命令行复用。
 *
 * 为什么不走 Edge 的免费朗读接口（edge-tts）：2026-12-13 到 16 起它不再提供 en-GB-MaisieNeural。请求不报错，静默换成
 * en-GB-HollieNeural（成年女声），「重新合成逐字节一致」这类检查照样通过，12-16 起入库的 1,709 段就这样换成了另一个声音。
 * Azure 官方接口给的就是原来的声音（2026-12-20 实测：抽 46 段原声重做，对齐后相关系数 ≥ 0.98，时长差 ≤ 16 ms）。
 * 没有 Azure 的凭据时这里直接报错，不悄悄改走别的接口。
 *
 * 凭据（密钥不进仓库，也不进命令行和报错）：
 *   - 环境变量 AZURE_SPEECH_KEY 和 AZURE_SPEECH_REGION（如 eastasia）；缺的那一项从凭据文件里补。
 *   - 凭据文件里的 azure_speech 一项（apiKey、region）。文件位置由 AZURE_SPEECH_KEYS_FILE 指定，默认是本机密钥目录里的 keys.json
 *     （目录根取环境变量 ~~，没设就是 D:/home；测试机的连接信息也放在这里，见 docs/common/TESTING.md 第 5 节）。
 *   AZURE_SPEECH_ENDPOINT 可以把接口地址整个换掉（默认按区域算）。
 *
 * 用法（在 game-client/ 下，参数和 edge-tts 一样；带负号的参数写成 --rate=-10% 一个整体）：
 *   node scripts/azure-tts.mjs --voice en-GB-MaisieNeural --rate=-10% --text "strawberry" --write-media <输出.mp3> [--no-progress]
 * 退出码：0 成功；2 参数或凭据不对；1 接口没给出音频。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rerunWithEnvProxy } from './env-proxy.mjs';
import { AZURE_TTS_FORMAT } from './voices.mjs';

/** 不到这么多字节算没有返回音频（和以前 Edge 那条路的判断一样） */
const MIN_AUDIO_BYTES = 1000;
/** 一共最多请求几次 */
const ATTEMPTS = 5;

export class AzureTtsError extends Error {
  /**
   * status：接口返回的 HTTP 状态码（没连上是 0）。
   * retryable：隔一会儿再试可能成功（限流、服务端错误、没有返回音频、网络不通）；密钥或区域不对、请求本身有错时不重试。
   */
  constructor(message, { status = 0, retryable = false, retryAfter = 0 } = {}) {
    super(message);
    this.name = 'AzureTtsError';
    this.status = status;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}

const firstLine = (text) => String(text).split('\n')[0];

/** 凭据文件的位置：AZURE_SPEECH_KEYS_FILE 优先，否则是本机密钥目录里的 keys.json */
export const keysFile = (env = process.env) => env.AZURE_SPEECH_KEYS_FILE || join(env['~~'] || 'D:/home', '.envKeys', 'keys.json');

/** 一个区域的语音接口地址 */
export const azureEndpoint = (region) => `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;

/**
 * 读凭据，返回 { key, region, endpoint }。显式设了的环境变量优先于凭据文件；读不到、不合法都抛 AzureTtsError，说明去哪里配。
 */
export function azureCredentials({ env = process.env, file = keysFile(env) } = {}) {
  const how = '凭据放环境变量 AZURE_SPEECH_KEY 和 AZURE_SPEECH_REGION（如 eastasia），或者凭据文件里的 azure_speech 一项（apiKey、region）；文件位置用 AZURE_SPEECH_KEYS_FILE 指定。';
  let stored = null;
  if (existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new AzureTtsError(`凭据文件读不出来（不是合法的 JSON）：${file}。${how}`);
    }
    stored = parsed?.azure_speech ?? null;
  }
  const key = env.AZURE_SPEECH_KEY || (typeof stored?.apiKey === 'string' ? stored.apiKey : '');
  const region = env.AZURE_SPEECH_REGION || (typeof stored?.region === 'string' ? stored.region : '');
  if (!key) throw new AzureTtsError(`没有 Azure 语音接口的密钥。${how}\n现在读的是 ${file}。`);
  if (!region) throw new AzureTtsError(`没有 Azure 语音接口的区域（AZURE_SPEECH_REGION，如 eastasia）。${how}`);
  if (!/^[\x21-\x7e]+$/.test(key)) throw new AzureTtsError('AZURE_SPEECH_KEY 里有空格、引号或换行，不是一串合法的密钥。');
  if (!/^[a-z0-9-]+$/i.test(region)) throw new AzureTtsError(`AZURE_SPEECH_REGION 只能是字母、数字和连字符（如 eastasia），现在是「${region}」。`);
  return { key, region, endpoint: env.AZURE_SPEECH_ENDPOINT || azureEndpoint(region) };
}

const escapeXml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&apos;').replaceAll('"', '&quot;');

/** 发给接口的 SSML。和 edge-tts 发给 Edge 的是同一个结构：同样的发音人、同样的语速，音量和音调不动 */
export const ssmlOf = ({ voice, rate, text }) =>
  `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'><prosody pitch='+0Hz' rate='${rate}' volume='+0%'>${escapeXml(text)}</prosody></voice></speak>`;

const describeStatus = (status, body) => {
  const detail = body ? `：${body}` : '';
  if (status === 401 || status === 403) return `Azure 语音接口拒绝了请求（HTTP ${status}）：密钥或区域不对。检查 AZURE_SPEECH_KEY、AZURE_SPEECH_REGION，或凭据文件里 azure_speech 的 apiKey、region${detail}`;
  if (status === 429) return `Azure 语音接口限流（HTTP 429）：这台机器的配额或并发到顶了，隔一会儿再试${detail}`;
  if (status >= 500) return `Azure 语音接口出了错（HTTP ${status}）${detail}`;
  return `Azure 语音接口没有接受这个请求（HTTP ${status}）${detail}`;
};

/**
 * 发一次请求，返回音频的字节。接口报错、没有返回音频、网络不通都抛 AzureTtsError。
 * transport 默认是 fetch；测试里换成假的。报错里只带状态码和接口返回的说明，不带密钥。
 */
export async function requestAzure({ credentials, voice, rate, text, transport = fetch }) {
  let response;
  try {
    response = await transport(credentials.endpoint, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': credentials.key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': AZURE_TTS_FORMAT,
        'User-Agent': 'xiaowang-voice',
      },
      body: ssmlOf({ voice, rate, text }),
    });
  } catch (error) {
    throw new AzureTtsError(`连不上 Azure 语音接口（区域 ${credentials.region}）：${firstLine(error?.cause?.code ?? error?.message ?? error)}`, { retryable: true });
  }
  if (!response.ok) {
    const body = String(await response.text().catch(() => '')).trim().replace(/\s+/g, ' ').slice(0, 300);
    throw new AzureTtsError(describeStatus(response.status, body), {
      status: response.status,
      retryable: response.status === 429 || response.status === 408 || response.status >= 500,
      retryAfter: Number(response.headers?.get?.('retry-after')) || 0,
    });
  }
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new AzureTtsError(`Azure 语音接口返回的音频没有读完整：${firstLine(error?.message ?? error)}`, { retryable: true });
  }
  if (bytes.length < MIN_AUDIO_BYTES) throw new AzureTtsError(`微软没有返回音频（只有 ${bytes.length} 字节）`, { retryable: true });
  return bytes;
}

/**
 * 这一次失败之后等多久（毫秒）。限流：5 / 10 / 20 / 30 秒，接口用 Retry-After 要求等得更久就听它的（最多 60 秒）；
 * 其余（服务端错误、没有返回音频、网络不通）：1.5 / 3 / 6 / 12 秒。
 */
export const backoffMs = (attempt, error) => {
  if (error.status === 429) {
    const base = Math.min(30_000, 5000 * 2 ** (attempt - 1));
    return error.retryAfter > 0 ? Math.max(base, Math.min(60_000, error.retryAfter * 1000)) : base;
  }
  return Math.min(12_000, 1500 * 2 ** (attempt - 1));
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 把一段英文合成成 mp3，写到 output。可能再试一次就成功的错误隔一会儿再试，一共最多请求 ATTEMPTS 次；
 * 密钥或区域不对、请求本身有错时不重试。只在成功时才写文件。
 */
export async function synthesizeAzure({ credentials, voice, rate, text, output, transport = fetch, attempts = ATTEMPTS, sleep = defaultSleep }) {
  for (let attempt = 1; ; attempt++) {
    try {
      const bytes = await requestAzure({ credentials, voice, rate, text, transport });
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, bytes);
      return;
    } catch (error) {
      if (!(error instanceof AzureTtsError) || !error.retryable || attempt >= attempts) throw error;
      await sleep(backoffMs(attempt, error));
    }
  }
}

const USAGE = '用法（在 game-client/ 下）：\n  node scripts/azure-tts.mjs --voice en-GB-MaisieNeural --rate=-10% --text "<英文>" --write-media <输出.mp3> [--no-progress]\n（带负号的参数写成 --rate=-10% 一个整体）';

const fail = (message) => {
  console.error(`${message}\n${USAGE}`);
  return 2;
};

/** 命令行：参数和 edge-tts 一样。退出码 0 成功；2 参数或凭据不对；1 接口没给出音频 */
async function cli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const equals = arg.indexOf('=');
    if (arg === '--no-progress') continue;
    if (arg.startsWith('--') && equals > 0) options[arg.slice(2, equals)] = arg.slice(equals + 1);
    else if (arg.startsWith('--') && argv[index + 1] !== undefined && !argv[index + 1].startsWith('-')) options[arg.slice(2)] = argv[++index];
    else return fail(`看不懂参数：${arg}`);
  }
  const missing = ['voice', 'text', 'write-media'].filter((name) => !options[name]);
  if (missing.length) return fail(`少了 --${missing.join(' --')}`);
  let credentials;
  try {
    credentials = azureCredentials();
  } catch (error) {
    return fail(error.message);
  }
  try {
    await synthesizeAzure({ credentials, voice: options.voice, rate: options.rate ?? '+0%', text: options.text, output: resolve(options['write-media']) });
    return 0;
  } catch (error) {
    console.error(firstLine(error?.message ?? error));
    // 密钥、区域不对，或请求本身有错：是配置的问题，按「参数不对」报
    return error instanceof AzureTtsError && error.status > 0 && error.status < 500 && error.status !== 429 ? 2 : 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // 本机经代理上网时，带着代理支持把自己重新运行一次（见 scripts/env-proxy.mjs）
  const rerun = rerunWithEnvProxy(process.argv.slice(2), { retry: 'AZURE_TTS_PROXY_RETRY' });
  if (rerun !== false) process.exit(rerun);
  process.exitCode = await cli(process.argv.slice(2));
}
