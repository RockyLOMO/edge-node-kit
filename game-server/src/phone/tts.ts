/**
 * 微软 Edge 在线语音的实时合成（短信里居民 AI 回复的朗读）。
 *
 * 约束和取舍：
 * - 走微软 Edge 朗读服务公开的 WebSocket 接口，不装任何 npm 包：握手、收发帧都在这个文件里；
 * - 鉴权参数 Sec-MS-GEC 是按时间算出来的令牌（v2 格式），算法和 edge-tts 7.4.2 的 `drm.py` 一一对应，
 *   下面的 `secMsGecV2` 有固定输入的对照值测试。它是对方随时可能改的东西：改了这里会连不上，
 *   服务端如实返回 TTS_UNAVAILABLE，客户端退回设备自带语音，不会假装读过；
 * - 音频格式固定 audio-24khz-48kbitrate-mono-mp3，合成完再整段回给客户端（一句一条，句子都不长）；
 * - 不记录、不落盘任何朗读内容；内存缓存只为同一句话重复点播时不再请求上游；
 * - 可选 HTTP 代理（`TTS_PROXY`）：只给这一个模块用，不影响 fetch 访问本机和家庭中枢。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import type { FastifyInstance } from 'fastify';
import type { Auth } from '../auth/auth.ts';
import { AppError, validationFailed } from '../errors.ts';
import { RateLimiter } from '../auth/security.ts';
import { PHONE_PERSONAS } from './phonePersonas.ts';

const EDGE_HOST = 'speech.platform.bing.com';
const EDGE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
/** 和 Sec-MS-GEC-Version 一起提交；对方按这个版本号决定令牌算法 */
const CHROMIUM_VERSION = '143.0.3650.75';
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_VERSION}`;
const CHROMIUM_MAJOR = CHROMIUM_VERSION.split('.')[0];
const WIN_EPOCH_SECONDS = 11_644_473_600;
const AUDIO_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
/** 比这还小的 MP3 一定是没合成完的半成品 */
const MIN_AUDIO_BYTES = 1024;
export const TTS_MAX_CHARS = 600;

// ───────────────────── Sec-MS-GEC v2（对照 edge-tts 7.4.2 `drm.py`） ─────────────────────

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
/** 第 14 轮用的不是标准常量 */
const K14 = 0xc9dc06a7;
const SIGMA0_ADJUSTMENT = 0x059c0b80;
const SIGMA1_ADJUSTMENT = 0x000b92c0;
const SHA256_INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
/** 第一块的前 14 轮已经算完的状态（那 14 个字全是 0） */
const SHA256_PRESTATE = [0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2];
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
];
const CS64_COEFFICIENTS: ReadonlyArray<readonly [number, number]> = [
  [0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038], [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c], [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da], [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;
const rol16 = (x: number): number => ((x << 16) | (x >>> 16)) >>> 0;
const sigma0 = (x: number): number => (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
const sigma1 = (x: number): number => (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0;
/** 32 位无符号乘法 */
const mul = (a: number, b: number): number => Math.imul(a, b) >>> 0;

function expandSchedule(words: number[], from: number): void {
  for (let i = from; i < 64; i++) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0;
  }
}

/** SHA-256 压缩函数：state 原地累加 */
function compress(state: number[], words: number[], from: number): void {
  let [a, b, c, d, e, f, g, h] = state;
  for (let i = from; i < 64; i++) {
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = (h + s1 + ch + (from === 14 && i === 14 ? K14 : K[i]) + words[i]) >>> 0;
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

/** 令牌数据的前 7 个字节决定第一块的状态 */
function firstBlockState(data: Buffer): number[] {
  const words = new Array<number>(64).fill(0);
  words[14] = data.readUIntBE(0, 3);
  words[15] = data.readUIntBE(3, 4);
  for (let i = 16; i < 30; i++) {
    let v: number = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) v = (v + (i === 16 ? (sigma1(words[i - 2]) ^ SIGMA1_ADJUSTMENT) >>> 0 : sigma1(words[i - 2]))) >>> 0;
    if (i - 7 >= 14) v = (v + words[i - 7]) >>> 0;
    if (i - 15 >= 14) v = (v + (i === 29 ? (sigma0(words[i - 15]) ^ SIGMA0_ADJUSTMENT) >>> 0 : sigma0(words[i - 15]))) >>> 0;
    words[i] = v >>> 0;
  }
  words[30] = (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + K14 - K[14]) >>> 0;
  expandSchedule(words, 31);
  // 轮函数从预计算状态接着跑；compress() 会把轮前状态加回去，所以要先减掉它，再加标准初始值
  const state = SHA256_PRESTATE.slice();
  compress(state, words, 14);
  return state.map((x, i) => (x - SHA256_PRESTATE[i] + SHA256_INITIAL[i]) >>> 0);
}

function tokenDigest(data: Buffer): Buffer {
  if (data.length < 7) throw new Error('令牌数据至少要有 7 个字节');
  const length = 57 + data.length;
  const zeros = Buffer.alloc((((55 - length) % 64) + 64) % 64);
  const tail = Buffer.alloc(8);
  tail.writeUInt32BE(Math.floor((length * 8) / 0x1_0000_0000), 0);
  tail.writeUInt32BE((length * 8) >>> 0, 4);
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), zeros, tail]);
  const state = firstBlockState(data);
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array<number>(64);
    for (let i = 0; i < 16; i++) words[i] = padded.readUInt32BE(offset + i * 4);
    expandSchedule(words, 16);
    compress(state, words, 0);
  }
  const out = Buffer.alloc(32);
  state.forEach((x, i) => out.writeUInt32BE(x, i * 4));
  return out;
}

function cs64(data: Buffer, digest: Buffer): [number, number] {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factors = [mul(keyA, CS64_FACTOR), mul(keyB, CS64_FACTOR)];
  const terms: number[] = [];
  const offsets: number[] = [];
  CS64_COEFFICIENTS.forEach(([coefficient, offset], i) => {
    terms.push(mul(coefficient, factors[i % 2]));
    offsets.push(offset);
  });
  const withNull = Buffer.concat([Buffer.from([0]), data]);
  const padded = Buffer.alloc(Math.ceil(withNull.length / 4) * 4);
  withNull.copy(padded);
  const words: number[] = [];
  for (let i = 0; i < padded.length; i += 4) words.push(padded.readUInt32LE(i));
  if (words.length % 2) words.push(0);
  words.forEach((word, i) => {
    const even = i % 2 === 0;
    let term = mul(word, even ? keyA : keyB);
    let offset = mul(rol16(word), even ? 0xef0569fb : 0xc31713db);
    if (i === 0) {
      term = (term + mul(CS64_ADJUSTMENT0, factors[0])) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  });
  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let t = rol16((offsets[i] + x) >>> 0);
    let q = mul(t, 0x76f50f34);
    swapAcc = (swapAcc + ((mul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
    t = rol16((offsets[i + 1] + y) >>> 0);
    q = mul(t, 0x1881ce3c);
    swapLast = (mul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (mul(state, keyA) + x) >>> 0;
    state = mul(rol16(state), 0xcf98b111);
    state = mul(rol16(state), 0x87085b9f);
    state = mul(rol16(state), 0x12ceb96d);
    state = mul(rol16(state), 0x257e1d83);
    acc = (acc + state) >>> 0;
    t = (mul(state, keyB) + y) >>> 0;
    t = mul(rol16(t), 0xa27416f5);
    t = mul(rol16(t), 0xd38396ff);
    state = mul(rol16(mul(rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

/** Sec-MS-GEC v2 令牌：`<CS64 的 16 位十六进制>-<自定义 SHA-256 的 64 位十六进制>`，按 5 分钟取整的时间 */
export function secMsGecV2(unixSeconds: number): string {
  const whole = Math.floor(unixSeconds + WIN_EPOCH_SECONDS);
  const ticks = BigInt(whole - (whole % 300)) * 10_000_000n;
  const data = Buffer.from(`${ticks.toString()}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = tokenDigest(data);
  const [a, b] = cs64(data, digest);
  const packed = Buffer.alloc(8);
  packed.writeUInt32LE(a, 0);
  packed.writeUInt32LE(b, 4);
  return `${packed.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

// ───────────────────── 最小 WebSocket 客户端（要自定义握手头，内置 WebSocket 给不了） ─────────────────────

export class TtsHandshakeError extends Error {
  readonly status: number;
  readonly serverDate: string | null;

  constructor(status: number, serverDate: string | null) {
    super(`微软语音服务拒绝了握手（HTTP ${status}）`);
    this.name = 'TtsHandshakeError';
    this.status = status;
    this.serverDate = serverDate;
  }
}

class MiniWebSocket {
  private buf: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private done = false;
  onText: (text: string) => void = () => {};
  onBinary: (data: Buffer) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};
  onError: (error: Error) => void = () => {};

  private readonly socket: Duplex;

  private constructor(socket: Duplex) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.parse();
    });
    socket.on('error', (error: Error) => this.fail(error));
    socket.on('close', () => {
      if (!this.done) this.finish(1006, '');
    });
  }

  static async connect(url: URL, headers: Record<string, string>, proxy: URL | null, timeoutMs: number): Promise<MiniWebSocket> {
    const socket = await openTransport(url.hostname, Number(url.port || 443), proxy, timeoutMs);
    return await new Promise<MiniWebSocket>((resolve, reject) => {
      const key = randomBytes(16).toString('base64');
      const lines = [
        `GET ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${key}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ];
      let head = Buffer.alloc(0);
      const timer = setTimeout(() => {
        cleanup();
        socket.destroy();
        reject(new Error('微软语音服务握手超时'));
      }, timeoutMs);
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        cleanup();
        const text = head.subarray(0, end).toString('latin1');
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1];
        if (status !== '101') {
          socket.destroy();
          const date = /^date:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? null;
          reject(new TtsHandshakeError(Number(status ?? 0), date));
          return;
        }
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        if (!/^sec-websocket-accept:\s*(.+)$/im.exec(text)?.[1]?.trim().includes(accept)) {
          socket.destroy();
          reject(new Error('微软语音服务的握手校验没通过'));
          return;
        }
        const ws = new MiniWebSocket(socket);
        const rest = head.subarray(end + 4);
        if (rest.length) {
          ws.buf = rest;
          ws.parse();
        }
        resolve(ws);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
      };
      socket.on('data', onData);
      socket.on('error', onError);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
  }

  send(text: string): void {
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close(): void {
    if (this.done) return;
    try {
      this.sendFrame(0x8, Buffer.from([0x03, 0xe8]));
    } catch {
      /* 连接已经断了 */
    }
    this.done = true;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 500).unref();
  }

  private fail(error: Error): void {
    if (this.done) return;
    this.done = true;
    this.onError(error);
  }

  private finish(code: number, reason: string): void {
    if (this.done) return;
    this.done = true;
    this.onClose(code, reason);
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.done || this.socket.destroyed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(Math.floor(len / 0x1_0000_0000), 2);
      header.writeUInt32BE(len >>> 0, 6);
    }
    const mask = randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private parse(): void {
    for (;;) {
      if (this.done) return;
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      let len = b[1] & 0x7f;
      let offset = 2;
      if ((b[0] & 0x70) !== 0) {
        this.fail(new Error('微软语音服务启用了没约定的扩展'));
        return;
      }
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2) !== 0) {
          this.fail(new Error('微软语音服务发来的帧太大了'));
          return;
        }
        len = b.readUInt32BE(6);
        offset = 10;
      }
      let mask: Buffer | null = null;
      if ((b[1] & 0x80) !== 0) {
        if (b.length < offset + 4) return;
        mask = b.subarray(offset, offset + 4);
        offset += 4;
      }
      if (b.length < offset + len) return;
      let payload = b.subarray(offset, offset + len);
      if (mask) {
        const copy = Buffer.from(payload);
        for (let i = 0; i < copy.length; i++) copy[i] ^= mask[i & 3];
        payload = copy;
      }
      this.buf = b.subarray(offset + len);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.finish(code, payload.subarray(2).toString('utf8'));
      this.socket.end();
      return;
    }
    if (opcode === 0x9) {
      this.sendFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) this.dispatch(opcode, payload);
      else {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
      }
      return;
    }
    if (opcode === 0x0 && this.fragments.length) {
      this.fragments.push(payload);
      if (fin) {
        const data = Buffer.concat(this.fragments);
        this.fragments = [];
        this.dispatch(this.fragmentOpcode, data);
      }
      return;
    }
    this.fail(new Error(`微软语音服务发来了不认识的帧（${opcode}）`));
  }

  private dispatch(opcode: number, data: Buffer): void {
    if (opcode === 0x1) this.onText(data.toString('utf8'));
    else this.onBinary(data);
  }
}

/** 直连或经 HTTP CONNECT 代理建立到目标站的 TLS 连接 */
async function openTransport(host: string, port: number, proxy: URL | null, timeoutMs: number): Promise<Duplex> {
  const tcp = await new Promise<Socket>((resolve, reject) => {
    const target = proxy ? { host: proxy.hostname, port: Number(proxy.port || 80) } : { host, port };
    const socket = netConnect(target);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(proxy ? '连接语音代理超时' : '连接微软语音服务超时'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  if (!proxy) return await secure(tcp, host);
  const tunnel = await new Promise<Socket>((resolve, reject) => {
    const auth = proxy.username
      ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n`
      : '';
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => {
      tcp.destroy();
      reject(new Error('语音代理 CONNECT 超时'));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      clearTimeout(timer);
      tcp.off('data', onData);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString('latin1'))?.[1];
      if (status !== '200') {
        tcp.destroy();
        reject(new Error(`语音代理拒绝了 CONNECT（HTTP ${status ?? '?'}）`));
        return;
      }
      const rest = head.subarray(end + 4);
      if (rest.length) tcp.unshift(rest);
      resolve(tcp);
    };
    tcp.on('data', onData);
    tcp.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
  });
  return await secure(tunnel, host);
}

function secure(socket: Socket, servername: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const tls = tlsConnect({ socket, servername });
    tls.once('secureConnect', () => resolve(tls));
    tls.once('error', reject);
  });
}

// ───────────────────── Edge 语音合成 ─────────────────────

export interface TtsSynthesizeRequest {
  text: string;
  voice: string;
  /** SSML 的 rate，如 "-8%" */
  rate?: string;
}

export type TtsSynthesizer = (request: TtsSynthesizeRequest) => Promise<Buffer>;

/** 朗读语速：孩子学英语，慢一点 */
const DEFAULT_RATE = '-8%';
const DATE_FIELDS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function edgeTimestamp(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${DATE_FIELDS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${p(date.getUTCDate())} ${date.getUTCFullYear()} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

/** 服务不支持的控制字符（竖直制表符等）会直接报错，换成空格；再转义成 SSML 文本 */
function toSsmlText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseProxy(raw: string | undefined): URL | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export class EdgeTts {
  private readonly proxy: URL | null;
  private readonly nowMs: () => number;
  private readonly connectTimeoutMs: number;
  private readonly turnTimeoutMs: number;

  constructor(opts: { proxy?: string | null; nowMs?: () => number; connectTimeoutMs?: number; turnTimeoutMs?: number } = {}) {
    this.proxy = opts.proxy === undefined ? parseProxy(process.env.TTS_PROXY) : parseProxy(opts.proxy ?? undefined);
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 8_000;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 20_000;
  }

  /** 合成一段语音，返回 MP3 字节；连不上或对方拒绝时抛错（由上层决定怎么兜底） */
  async synthesize(request: TtsSynthesizeRequest): Promise<Buffer> {
    const text = toSsmlText(request.text.trim());
    if (!text) throw new Error('没有可朗读的内容');
    let skewMs = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.turn(text, request.voice, request.rate ?? DEFAULT_RATE, skewMs);
      } catch (error) {
        // 403 多半是本机时钟和对方对不上：按对方 Date 头校正一次再试
        const serverDate = error instanceof TtsHandshakeError && error.status === 403 ? Date.parse(error.serverDate ?? '') : NaN;
        if (attempt === 0 && Number.isFinite(serverDate)) {
          skewMs = serverDate - this.nowMs();
          continue;
        }
        throw error;
      }
    }
    throw new Error('微软语音服务拒绝了请求');
  }

  private async turn(ssmlText: string, voice: string, rate: string, skewMs: number): Promise<Buffer> {
    const url = new URL(`wss://${EDGE_HOST}${EDGE_PATH}`);
    url.searchParams.set('TrustedClientToken', TRUSTED_CLIENT_TOKEN);
    url.searchParams.set('ConnectionId', randomUUID().replace(/-/g, ''));
    url.searchParams.set('Sec-MS-GEC', secMsGecV2((this.nowMs() + skewMs) / 1000));
    url.searchParams.set('Sec-MS-GEC-Version', SEC_MS_GEC_VERSION);

    let ws: MiniWebSocket;
    try {
      ws = await MiniWebSocket.connect(
        url,
        {
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`,
          'Accept-Encoding': 'gzip, deflate, br, zstd',
          'Accept-Language': 'en-US,en;q=0.9',
          Cookie: `muid=${randomBytes(16).toString('hex').toUpperCase()};`,
        },
        this.proxy,
        this.connectTimeoutMs,
      );
    } catch (error) {
      if (error instanceof TtsHandshakeError) throw error;
      throw new Error(`连不上微软语音服务：${error instanceof Error ? error.message : String(error)}`);
    }

    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let settled = false;
      const settle = (error: Error | null, audio?: Buffer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.close();
        if (error) reject(error);
        else resolve(audio!);
      };
      const timer = setTimeout(() => settle(new Error('微软语音服务响应超时')), this.turnTimeoutMs);
      ws.onText = (text) => {
        if (!text.includes('Path:turn.end')) return;
        const audio = Buffer.concat(chunks);
        if (audio.length < MIN_AUDIO_BYTES) settle(new Error('微软语音服务没有返回完整的音频'));
        else settle(null, audio);
      };
      ws.onBinary = (data) => {
        if (data.length < 2) return;
        const headerLength = data.readUInt16BE(0);
        if (!data.subarray(2, 2 + headerLength).toString('latin1').includes('Path:audio')) return;
        const audio = data.subarray(2 + headerLength);
        if (audio.length) chunks.push(audio);
      };
      ws.onClose = (code) => settle(new Error(`微软语音服务提前断开了（${code}）`));
      ws.onError = (error) => settle(error);

      const now = edgeTimestamp(new Date(this.nowMs() + skewMs));
      ws.send(
        `X-Timestamp:${now}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"true","wordBoundaryEnabled":"false"},"outputFormat":"${AUDIO_FORMAT}"}}}}\r\n`,
      );
      ws.send(
        `X-RequestId:${randomUUID().replace(/-/g, '')}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${now}Z\r\nPath:ssml\r\n\r\n` +
          `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'><prosody pitch='+0Hz' rate='${rate}' volume='+0%'>${ssmlText}</prosody></voice></speak>`,
      );
    });
  }
}

// ───────────────────── 服务与路由 ─────────────────────

export interface TtsServiceOptions {
  nowMs?: () => number;
  /** 注入合成器（测试用）；不传 = 真正连微软 */
  synthesizer?: TtsSynthesizer;
  /** 每个账号每分钟最多合成多少句 */
  maxRequestsPerMinute?: number;
  /** 内存缓存上限（字节） */
  cacheMaxBytes?: number;
}

interface CacheEntry {
  readonly audio: Buffer;
  readonly bytes: number;
}

export class TtsService {
  private readonly synthesizer: TtsSynthesizer;
  private readonly limiter: RateLimiter;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheMaxBytes: number;
  private cacheBytes = 0;
  private readonly nowMs: () => number;

  constructor(opts: TtsServiceOptions = {}) {
    this.nowMs = opts.nowMs ?? (() => Date.now());
    const edge = opts.synthesizer ? null : new EdgeTts({ nowMs: this.nowMs });
    this.synthesizer = opts.synthesizer ?? ((request) => edge!.synthesize(request));
    this.limiter = new RateLimiter(60_000, opts.maxRequestsPerMinute ?? 30);
    this.cacheMaxBytes = opts.cacheMaxBytes ?? 24 * 1024 * 1024;
  }

  /** 给某位居民的一段英文配语音；返回 MP3 和是否命中缓存 */
  async speak(userId: string, npcId: string, rawText: string): Promise<{ audio: Buffer; cached: boolean }> {
    const persona = PHONE_PERSONAS[npcId];
    if (!persona) throw validationFailed('没有这位居民的声音');
    const text = rawText.replace(/\s+/g, ' ').trim();
    if (!text) throw validationFailed('没有可朗读的内容');
    if (text.length > TTS_MAX_CHARS) throw validationFailed('这一段太长了，请分几句读');
    if (!this.limiter.hit(userId, this.nowMs())) {
      throw new AppError('RATE_LIMITED', 429, '读得太快啦，歇一会儿再听吧');
    }
    const key = `${persona.voice}|${DEFAULT_RATE}|${text}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return { audio: hit.audio, cached: true };
    }
    let audio: Buffer;
    try {
      audio = await this.synthesizer({ text, voice: persona.voice, rate: DEFAULT_RATE });
    } catch (error) {
      throw new AppError('TTS_UNAVAILABLE', 503, '在线语音暂时连不上，已改用设备自带语音', {
        reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
      });
    }
    if (!audio || audio.length < MIN_AUDIO_BYTES) {
      throw new AppError('TTS_UNAVAILABLE', 503, '在线语音没有返回完整的音频，已改用设备自带语音');
    }
    this.remember(key, audio);
    return { audio, cached: false };
  }

  private remember(key: string, audio: Buffer): void {
    this.cache.set(key, { audio, bytes: audio.length });
    this.cacheBytes += audio.length;
    while (this.cacheBytes > this.cacheMaxBytes) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cacheBytes -= this.cache.get(oldest)!.bytes;
      this.cache.delete(oldest);
    }
  }
}

export function ttsRoutes(app: FastifyInstance, auth: Auth, tts: TtsService): void {
  app.get('/tts', async (request, reply) => {
    const session = auth.require(request);
    const q = request.query as { npc?: string; text?: string };
    const { audio, cached } = await tts.speak(session.userId, String(q.npc ?? ''), String(q.text ?? ''));
    return reply
      .header('x-tts-engine', 'microsoft-edge')
      .header('x-tts-cached', cached ? '1' : '0')
      .type('audio/mpeg')
      .send(audio);
  });
}
