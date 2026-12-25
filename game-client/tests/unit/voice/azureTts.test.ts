/**
 * 主声音 maisie 的合成走微软 Azure 官方语音接口（scripts/azure-tts.mjs）。
 * 2026-12-13 到 16 起，微软 Edge 的免费朗读接口不再提供 en-GB-MaisieNeural：请求不报错，静默换成 en-GB-HollieNeural（成年女声），
 * 「重新合成逐字节一致」这类检查照样通过，12-16 起入库的 1,709 段就这样换成了另一个声音。这里守的是：
 * - 有 Azure 合成模块，默认声音 maisie 用它，不再走 Edge；Edge 时代那一版签名保留给换接口之前入库的片段；
 * - 凭据从环境变量或本机凭据文件读，读不到就明确报错，不悄悄改走别的接口；
 * - 请求的地址、请求头、SSML、写出的文件都对；密钥不对不重试，限流和服务端错误退避重试，报错里不带密钥。
 * 假接口、假凭据都在临时目录里，不联网、不用真实密钥。
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import * as voices from '../../../scripts/voices.mjs';

type Voice = (typeof voices)['VOICES'][number];
// 基线上还没有 voiceGenerations（修复之前 maisie 还在走 Edge）：从命名空间里取，缺了由断言报出来，不让整个文件导入失败
const voiceGenerationsOf = (voice: Voice): string[] => (voices as unknown as { voiceGenerations?: (voice: Voice) => string[] }).voiceGenerations?.(voice) ?? [];

const GAME = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(GAME, 'scripts', 'azure-tts.mjs');
const ENCODER = 'trim-v1/22050-mono/64k/-18dB';
/** Edge 时代那一版生成参数的原文，用 voices.mjs 同样的 FNV-1a 算出签名，核对配置里保留的那一个没有写错 */
const fnv1a = (text: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
};
const EDGE_ERA = fnv1a(['edge', 'edge-tts@7.4.2 en-GB-MaisieNeural@-10%', 'lengthScale=', 'pitch=', ENCODER].join('|'));
/** 假接口返回的一段「音频」：足够长，不会被当成没有返回音频 */
const AUDIO = Buffer.alloc(4096, 7);
const CREDENTIALS = { key: 'secret-key', region: 'eastasia', endpoint: 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1' };
const SSML_HEAD = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='en-GB-MaisieNeural'><prosody pitch='+0Hz' rate='-10%' volume='+0%'>`;

const temp: string[] = [];
afterAll(() => {
  for (const root of temp) rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaowang-azure-'));
  temp.push(root);
  return root;
};

/** 基线上没有这个模块：导入失败返回 null，由用例的断言报出来 */
async function loadAzure(): Promise<any> {
  // @ts-expect-error 脚本没有类型声明
  return import('../../../scripts/azure-tts.mjs').catch(() => null);
}

type Reply = { status: number; body?: string | Buffer; headers?: Record<string, string> };
type Call = { url: string; method?: string; headers?: Record<string, string>; body?: string };
const reply = (status: number, body: string | Buffer = '', headers: Record<string, string> = {}): Reply => ({ status, body, headers });
/** 假接口：按顺序返回给定的响应，都返回完之后一直返回最后一个；记下每次请求 */
function fakeTransport(responses: Array<Reply | Error>) {
  const calls: Call[] = [];
  const transport = async (url: string | URL, init: RequestInit) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers as Record<string, string>, body: String(init.body) });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) throw next;
    const body = typeof next.body === 'string' ? next.body : next.body ? new Uint8Array(next.body) : '';
    return new Response(body, { status: next.status, headers: next.headers });
  };
  return { calls, transport };
}

/** 本机起一个假接口（只听回环地址），把接口地址交给 run；记下收到的每个请求 */
async function withFakeAzure(run: (endpoint: string) => Promise<void>) {
  const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
      response.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      response.end(AUDIO);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/cognitiveservices/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return seen;
}
/** 子进程的环境：本机配了代理时 Node 的 fetch 会按环境变量走代理，回环地址要直连，所以代理相关的变量都去掉；凭据也从头给 */
const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
  Object.fromEntries([...Object.entries(process.env).filter(([name]) => !/^(https?_proxy|all_proxy|no_proxy|node_use_env_proxy|azure_speech_.*)$/i.test(name)), ...Object.entries(extra)]);
const spawnAsync = (args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ status: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, args, { env });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (status) => resolve({ status, output }));
  });

describe('Azure 官方语音接口：配置', () => {
  it('默认声音 maisie 走 Azure 官方接口，不再走 Edge；Edge 时代那一版签名保留给换接口之前入库的片段', async () => {
    const maisie = voices.VOICES.find((voice) => voice.default)!;
    expect(maisie.id).toBe('maisie');
    expect(maisie.engine).toBe('azure');
    expect(voices.voiceParams(maisie)).toEqual({
      engine: 'azure', tool: 'azure-speech-rest/v1', model: null, voice: 'en-GB-MaisieNeural', rate: '-10%',
      format: 'audio-24khz-48kbitrate-mono-mp3', lengthScale: null, pitch: null, encoder: ENCODER,
    });
    // 换接口之前入库的片段（2026-12-12 及以前）带着这一版签名，它们是原来的声音，不能被当成过期
    expect(EDGE_ERA).toBe('32465a49');
    expect(maisie.retainedGenerations).toEqual([EDGE_ERA]);
    expect(voices.voiceSignature(maisie)).not.toBe(EDGE_ERA);
    expect(voiceGenerationsOf(maisie)).toEqual([voices.voiceSignature(maisie), EDGE_ERA]);
    // 以后再改语速、声音或后期处理：把保留的那一版去掉，当前签名跟着变，整套才会重做
    const retuned: Voice = { ...maisie, rate: '-5%', retainedGenerations: undefined };
    expect(voiceGenerationsOf(retuned)).toEqual([voices.voiceSignature(retuned)]);
    expect(voiceGenerationsOf(retuned)).not.toContain(EDGE_ERA);
    const azure = await loadAzure();
    expect(azure, 'scripts/azure-tts.mjs 不存在：maisie 还在走 Edge 的免费朗读接口，会被静默换成 Hollie').not.toBeNull();
    expect(typeof azure.azureCredentials).toBe('function');
    expect(typeof azure.synthesizeAzure).toBe('function');
  });

  it('凭据：环境变量优先，缺的从凭据文件的 azure_speech 里补；都没有就明确报错并说明怎么配', async () => {
    const { azureCredentials } = await loadAzure();
    const missing = join(scratch(), 'no-such-keys.json');
    const file = join(scratch(), 'keys.json');
    writeFileSync(file, JSON.stringify({ other: { apiKey: 'not-this-one' }, azure_speech: { apiKey: 'from-file', region: 'sweden-central', endpoint: 'https://sweden-central.api.cognitive.microsoft.com/' } }));
    // 只有环境变量
    expect(azureCredentials({ env: { AZURE_SPEECH_KEY: 'from-env', AZURE_SPEECH_REGION: 'eastasia' }, file: missing })).toEqual({ key: 'from-env', region: 'eastasia', endpoint: CREDENTIALS.endpoint });
    // 只有凭据文件：接口地址按区域算，不用文件里门户给的那个总地址
    expect(azureCredentials({ env: {}, file })).toEqual({ key: 'from-file', region: 'sweden-central', endpoint: 'https://sweden-central.tts.speech.microsoft.com/cognitiveservices/v1' });
    // 两边都有：显式设了的环境变量优先，缺的从文件里补
    expect(azureCredentials({ env: { AZURE_SPEECH_KEY: 'from-env' }, file })).toEqual({ key: 'from-env', region: 'sweden-central', endpoint: 'https://sweden-central.tts.speech.microsoft.com/cognitiveservices/v1' });
    // 接口地址可以整个换掉
    expect(azureCredentials({ env: { AZURE_SPEECH_KEY: 'from-env', AZURE_SPEECH_REGION: 'eastasia', AZURE_SPEECH_ENDPOINT: 'https://example.test/tts/v1' }, file: missing }).endpoint).toBe('https://example.test/tts/v1');
    // 都没有：报错，说清楚去哪里配；不提别的接口
    const nothing = () => azureCredentials({ env: {}, file: missing });
    expect(nothing).toThrow(/AZURE_SPEECH_KEY/);
    expect(nothing).toThrow(/keys\.json/);
    expect(nothing).not.toThrow(/edge-tts/);
    // 只有密钥、没有区域，或者只有区域：都算没配
    expect(() => azureCredentials({ env: { AZURE_SPEECH_KEY: 'from-env' }, file: missing })).toThrow(/AZURE_SPEECH_REGION/);
    expect(() => azureCredentials({ env: { AZURE_SPEECH_REGION: 'eastasia' }, file: missing })).toThrow(/AZURE_SPEECH_KEY/);
  });
});

describe('Azure 官方语音接口：请求和出错', () => {
  it('POST 到接口地址，带密钥、SSML 类型和输出格式；文本里的特殊字符转义；返回的字节原样写进文件', async () => {
    const { synthesizeAzure } = await loadAzure();
    const output = join(scratch(), 'strawberry.mp3');
    const { calls, transport } = fakeTransport([reply(200, AUDIO)]);
    await synthesizeAzure({ credentials: CREDENTIALS, voice: 'en-GB-MaisieNeural', rate: '-10%', text: `Let's <walk> & "run"!`, output, transport, sleep: async () => {} });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: CREDENTIALS.endpoint, method: 'POST' });
    expect(calls[0].headers).toEqual({
      'Ocp-Apim-Subscription-Key': 'secret-key',
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': 'xiaowang-voice',
    });
    // 和 edge-tts 发给 Edge 的 SSML 是同一个结构：同一个声音、同样的语速
    expect(calls[0].body).toBe(`${SSML_HEAD}Let&apos;s &lt;walk&gt; &amp; &quot;run&quot;!</prosody></voice></speak>`);
    expect(readFileSync(output).equals(AUDIO)).toBe(true);
  });

  it('密钥或区域不对（401 / 403）、请求本身有错（400 / 404）：不重试，报错说原因', async () => {
    const { synthesizeAzure } = await loadAzure();
    for (const status of [401, 403]) {
      const { calls, transport } = fakeTransport([reply(status, 'Access denied due to invalid subscription key.')]);
      const attempt = synthesizeAzure({ credentials: CREDENTIALS, voice: 'en-GB-MaisieNeural', rate: '-10%', text: 'strawberry', output: join(scratch(), 'a.mp3'), transport, sleep: async () => {} });
      await expect(attempt, String(status)).rejects.toThrow(new RegExp(String(status)));
      await expect(attempt, String(status)).rejects.toThrow(/AZURE_SPEECH_KEY/);
      expect(calls, String(status)).toHaveLength(1);
    }
    for (const status of [400, 404]) {
      const { calls, transport } = fakeTransport([reply(status, 'The voice name is invalid.')]);
      const attempt = synthesizeAzure({ credentials: CREDENTIALS, voice: 'en-GB-MaisieNeural', rate: '-10%', text: 'strawberry', output: join(scratch(), 'b.mp3'), transport, sleep: async () => {} });
      await expect(attempt, String(status)).rejects.toThrow(new RegExp(`${status}.*voice name is invalid`));
      expect(calls, String(status)).toHaveLength(1);
    }
  });

  it('限流（429）和服务端错误（5xx）、没有返回音频、网络不通：隔一会儿再试，几次都不行才算失败；429 等得更久，Retry-After 更长就听它的', async () => {
    const { synthesizeAzure } = await loadAzure();
    const run = async (responses: Array<Reply | Error>) => {
      const { calls, transport } = fakeTransport(responses);
      const sleeps: number[] = [];
      const output = join(scratch(), 'c.mp3');
      const attempt = synthesizeAzure({ credentials: CREDENTIALS, voice: 'en-GB-MaisieNeural', rate: '-10%', text: 'strawberry', output, transport, sleep: async (ms: number) => { sleeps.push(ms); } });
      return { calls, sleeps, output, attempt };
    };
    // 限流两次之后成功：请求发 3 次，中间等 5 秒、10 秒
    const limited = await run([reply(429, 'Too many requests'), reply(429, 'Too many requests'), reply(200, AUDIO)]);
    await limited.attempt;
    expect(limited.calls).toHaveLength(3);
    expect(limited.sleeps).toEqual([5000, 10000]);
    expect(readFileSync(limited.output).equals(AUDIO)).toBe(true);
    // Retry-After 要求等 40 秒：比默认的 5 秒长就等 40 秒
    const patient = await run([reply(429, '', { 'Retry-After': '40' }), reply(200, AUDIO)]);
    await patient.attempt;
    expect(patient.sleeps).toEqual([40000]);
    // 服务端错误：一共试 5 次（中间等 1.5 / 3 / 6 / 12 秒）之后放弃
    const broken = await run([reply(503, 'Service unavailable')]);
    await expect(broken.attempt).rejects.toThrow(/503/);
    expect(broken.calls).toHaveLength(5);
    expect(broken.sleeps).toEqual([1500, 3000, 6000, 12000]);
    // 没有返回音频、网络不通：同样重试
    const empty = await run([reply(200, Buffer.alloc(10))]);
    await expect(empty.attempt).rejects.toThrow(/没有返回音频/);
    expect(empty.calls).toHaveLength(5);
    const offline = await run([new Error('connect ETIMEDOUT')]);
    await expect(offline.attempt).rejects.toThrow(/ETIMEDOUT/);
    expect(offline.calls).toHaveLength(5);
    // 报错里不带密钥
    for (const failed of [broken, empty, offline]) await expect(failed.attempt).rejects.not.toThrow(/secret-key/);
  });

  it('命令行真的发一次请求：参数和 edge-tts 一样，假接口收到方法和请求头、SSML 正文，返回的音频写进 --write-media', async () => {
    const root = scratch();
    const output = join(root, 'strawberry.mp3');
    const seen = await withFakeAzure((endpoint) =>
      spawnAsync([SCRIPT, '--voice', 'en-GB-MaisieNeural', '--rate=-10%', '--text', "Let's walk a little.", '--write-media', output, '--no-progress'], cleanEnv({ AZURE_SPEECH_KEY: 'secret-key', AZURE_SPEECH_REGION: 'eastasia', AZURE_SPEECH_ENDPOINT: endpoint })).then((result) => {
        expect(result.status, result.output).toBe(0);
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/cognitiveservices/v1' });
    expect(seen[0].headers).toMatchObject({ 'ocp-apim-subscription-key': 'secret-key', 'content-type': 'application/ssml+xml', 'x-microsoft-outputformat': 'audio-24khz-48kbitrate-mono-mp3' });
    expect(seen[0].body).toBe(`${SSML_HEAD}Let&apos;s walk a little.</prosody></voice></speak>`);
    expect(readFileSync(output).equals(AUDIO)).toBe(true);
  }, 30_000);

  it('命令行：没有凭据、凭据不合法或者少了参数：退出码 2，说明怎么配，不写文件', () => {
    const root = scratch();
    const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: cleanEnv(env) });
    const common = ['--voice', 'en-GB-MaisieNeural', '--rate=-10%', '--text', 'strawberry'];
    const none = run([...common, '--write-media', join(root, 'a.mp3')], { AZURE_SPEECH_KEYS_FILE: join(root, 'no-such-keys.json') });
    expect(none.status).toBe(2);
    expect(`${none.stdout}${none.stderr}`).toContain('AZURE_SPEECH_KEY');
    // 区域里只能有字母、数字和连字符
    const odd = run([...common, '--write-media', join(root, 'b.mp3')], { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'not a region' });
    expect(odd.status).toBe(2);
    const missing = run(common, { AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'eastasia' });
    expect(missing.status).toBe(2);
    expect(`${missing.stdout}${missing.stderr}`).toContain('--write-media');
    expect(readdirSync(root).filter((name) => name.endsWith('.mp3'))).toEqual([]);
  }, 30_000);
});
