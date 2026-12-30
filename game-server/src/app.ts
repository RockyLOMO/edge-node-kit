/**
 * Fastify 应用：安全头、统一错误、接口（/api/v1 和子路径下的同一份）、健康检查、游戏的静态文件。
 * 同一个 buildApp 既用于正式运行（main.ts），也用于测试（app.inject）。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance, type FastifyPluginAsync, type FastifyReply, type FastifyRequest } from 'fastify';
import type { ServerConfig } from './config.ts';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';
import { createLowFpsRateLimiter, lowFpsRoutes } from './gm/lowFps.ts';
import { createClientErrorLimiter, clientErrorRoutes } from './gm/clientError.ts';
import { GmClock } from './gm/gmClock.ts';
import { gmRoutes } from './gm/gmRoutes.ts';
import { Auth, authRoutes } from './auth/auth.ts';
import { ChatService, chatRoutes, type ChatServiceOptions } from './phone/chat.ts';
import { EconomyService, economyRoutes } from './economy/economy.ts';
import { PhoneService, phoneRoutes } from './phone/phone.ts';
import { PlayService, playRoutes } from './save/playService.ts';
import { checkCsrf, securityHeaders } from './auth/security.ts';
import { currentTraceId, newTraceId, normalizeTraceId, runWithTrace } from './trace-context.ts';
import { TtsService, ttsRoutes, type TtsServiceOptions } from './phone/tts.ts';
import { WeatherService, weatherRoutes, type WeatherServiceOptions } from './weather/weather.ts';
import { WeatherWorldService, weatherWorldRoutes } from './weather/weatherWorld.ts';

export interface AppDeps {
  config: ServerConfig;
  db: Db;
  /** 是否输出请求日志（测试里关掉） */
  logger?: boolean;
  /** logger=true 时的自定义写入流（如按天滚动的 JSONL 文件流；缺省写 stdout） */
  logStream?: NodeJS.WritableStream;
  /** 可选时钟注入（供服务端银行计息与跨日零花钱测试确定性推进时间） */
  nowMs?: () => number;
  /** 可选天气代理依赖注入（供测试模拟定位/上游响应/缓存合并） */
  weatherOptions?: WeatherServiceOptions;
  /** 可选居民聊天依赖注入（供测试模拟家庭中枢） */
  chatOptions?: ChatServiceOptions;
  /** 可选在线语音依赖注入（供测试不连微软） */
  ttsOptions?: TtsServiceOptions;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const AUDIO_FILE = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.mp3$/;
const notFoundText = (reply: FastifyReply): FastifyReply => reply.status(404).type('text/plain; charset=utf-8').send('404 Not Found');

/**
 * 声音片段（主声音包有近 6000 个小文件）是进入游戏前预加载的大头。
 * 实测 @fastify/static 逐个请求的开销是「整文件读进内存再发」的 4 倍多（1000 个文件 2.6 秒对 0.55 秒），
 * 所以给它们一条快车道：只接受 `<声音包>/<文件名>.mp3`（没有 ..，不会穿越目录），支持 Range（音频播放会带）。
 */
async function sendVoiceClip(request: FastifyRequest, reply: FastifyReply, staticDir: string): Promise<FastifyReply> {
  const rel = decodeURIComponent((request.params as { '*': string })['*'] ?? '');
  if (!AUDIO_FILE.test(rel)) return notFoundText(reply);
  let body: Buffer;
  try {
    body = await readFile(join(staticDir, 'assets', 'audio', 'voice', rel));
  } catch {
    return notFoundText(reply);
  }
  const total = body.length;
  reply.header('cache-control', 'no-cache').type('audio/mpeg');
  const range = request.headers.range;
  if (!range) return reply.header('accept-ranges', 'bytes').header('content-length', String(total)).send(body);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  const invalid = (): FastifyReply => reply.status(416).header('content-range', `bytes */${total}`).send();
  if (!match || (match[1] === '' && match[2] === '')) return invalid();
  const suffix = match[1] === '';
  const start = suffix ? Math.max(0, total - Number(match[2])) : Number(match[1]);
  const end = !suffix && match[2] !== '' ? Math.min(Number(match[2]), total - 1) : total - 1;
  if (start > end || start >= total) return invalid();
  const chunk = body.subarray(start, end + 1);
  return reply
    .status(206)
    .header('content-range', `bytes ${start}-${end}/${total}`)
    .header('accept-ranges', 'bytes')
    .header('content-length', String(chunk.length))
    .send(chunk);
}

export async function buildApp({ config, db, logger = false, logStream, nowMs, weatherOptions, chatOptions, ttsOptions }: AppDeps): Promise<FastifyInstance> {
  const loggerOptions = logger
    ? {
        level: config.logLevel,
        redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
        hooks: {
          // 仅在无 traceId 绑定时附加当前 ALS traceId，避免与 request.log 的 requestIdLogLabel 重复键。
          logMethod(this: { bindings?: () => Record<string, unknown> }, inputArgs: unknown[], method: (...args: unknown[]) => unknown) {
            const traceId = currentTraceId();
            const bound = typeof this.bindings === 'function' ? this.bindings() : {};
            if (traceId && !bound.traceId) {
              const first = inputArgs[0];
              if (first && typeof first === 'object' && !(first instanceof Error) && !Array.isArray(first)) {
                inputArgs[0] = { traceId, ...(first as Record<string, unknown>) };
              } else {
                inputArgs.unshift({ traceId });
              }
            }
            return method.apply(this, inputArgs);
          },
        },
        ...(logStream ? { stream: logStream } : {}),
      }
    : false;
  const app = Fastify({
    logger: loggerOptions as never,
    requestIdHeader: false,
    // Fastify 5.12 请求日志由 LogController 管：只屏蔽 /assets/ 下 2 万+ 音频与静态资源请求日志；/api 与 /healthz 等保留 72 号 traceId 请求日志。
    logController: new LogController({
      requestIdLogLabel: 'traceId',
      disableRequestLogging: (req: object) => /(^|\/)assets\//.test(String((req as { url?: string })?.url || '').split('?', 1)[0]),
    }),
    genReqId: (req) => normalizeTraceId(req.headers['x-b3-traceid']) ?? newTraceId(),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    // 多余的字段直接报错，而不是悄悄丢掉（Fastify 默认会删掉）
    ajv: { customOptions: { removeAdditional: false } },
  });
  await app.register(fastifyCookie);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      // 5xx AppError 原先直接回包不落日志，导致用户拿到的 x-b3-traceid 查不到任何服务端记录；这里补记 error（4xx 属预期业务拒绝保持安静）。
      if (error.status >= 500) request.log.error({ err: error, code: error.code, status: error.status }, 'app error');
      return reply.status(error.status).send({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } });
    }
    const fe = error as { validation?: unknown; statusCode?: number; code?: string; message?: string };
    if (fe.validation) return reply.status(400).send({ error: { code: 'VALIDATION_FAILED', message: '提交的内容不正确' } });
    if (fe.statusCode === 413) return reply.status(413).send({ error: { code: 'SAVE_TOO_LARGE', message: '内容太大，超出了服务器允许的大小' } });
    if (fe.statusCode && fe.statusCode < 500) {
      return reply.status(fe.statusCode).send({ error: { code: 'VALIDATION_FAILED', message: fe.message ?? '请求不正确' } });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'TEMPORARY_UNAVAILABLE', message: '服务器暂时出错了，请稍后再试' } });
  });

  // 必须最先注册的 callback 形式 onRequest：同步写响应头，在 runWithTrace 内 done() 让后续 hooks/handler 继承上下文
  app.addHook('onRequest', (request, reply, done) => {
    const traceId = normalizeTraceId(request.id) ?? newTraceId();
    reply.header('x-b3-traceid', traceId);
    runWithTrace(traceId, () => done());
  });

  const headers = securityHeaders();
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-b3-traceid', normalizeTraceId(request.id) ?? currentTraceId() ?? newTraceId());
    for (const [name, value] of Object.entries(headers)) reply.header(name, value);
    // 账号、会话、存档接口的响应永远不缓存
    const path = request.url.split('?', 1)[0];
    if (path.includes('/api/') || /^(?:\/[^/]+)?\/gm(?:\/?|\/index\.html)$/.test(path)) reply.header('cache-control', 'no-store');
  });

  // 不接受压缩的请求体（没有解压，也就没有压缩炸弹）
  app.addHook('onRequest', async (request) => {
    const encoding = request.headers['content-encoding'];
    if (encoding && encoding !== 'identity') throw new AppError('VALIDATION_FAILED', 415, '不支持压缩的请求内容');
  });

  // 照片按原始字节上传
  app.addContentTypeParser('image/png', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  const auth = new Auth(db, config);
  const gm = new GmClock(db, config, nowMs, () => app.log.error('Invalid stored GM settings'));
  const lowFpsLimiter = createLowFpsRateLimiter();
  const clientErrorLimiter = createClientErrorLimiter();
  const economy = new EconomyService(db, { nowMs, readWorldClock: (userId, realNowMs) => gm.read(userId, realNowMs) });
  const phone = new PhoneService(db, economy, {
    nowMs,
    readWorldClock: (userId, realNowMs) => gm.read(userId, realNowMs),
  });
  const weather = new WeatherService({ nowMs, ...weatherOptions });
  const weatherWorld = new WeatherWorldService(db, nowMs);
  const chat = new ChatService(db, phone, { nowMs, ...chatOptions });
  const tts = new TtsService({ nowMs, ...ttsOptions });
  const play = new PlayService(db, config, { nowMs });
  const api: FastifyPluginAsync = async (scope) => {
    scope.addHook('preHandler', async (request) => {
      if (MUTATING.has(request.method)) checkCsrf(request);
    });
    scope.get('/healthz', async () => {
      db.raw.prepare('SELECT 1 AS ok').get();
      return { ok: true };
    });
    authRoutes(scope as FastifyInstance, auth);
    playRoutes(scope as FastifyInstance, auth, play);
    lowFpsRoutes(scope as FastifyInstance, { auth, gm, limiter: lowFpsLimiter, logger: app.log, nowMs });
    clientErrorRoutes(scope as FastifyInstance, { auth, limiter: clientErrorLimiter, logger: app.log, nowMs });
    gmRoutes(scope as FastifyInstance, auth, gm, config.logDir ?? join(config.dataDir, 'logs'));
    economyRoutes(scope as FastifyInstance, auth, economy);
    phoneRoutes(scope as FastifyInstance, auth, phone);
    weatherRoutes(scope as FastifyInstance, auth, weather);
    weatherWorldRoutes(scope as FastifyInstance, auth, weatherWorld, weather);
    chatRoutes(scope as FastifyInstance, auth, chat);
    ttsRoutes(scope as FastifyInstance, auth, tts);
  };
  await app.register(api, { prefix: '/api/v1' });
  if (config.basePath) await app.register(api, { prefix: `${config.basePath}/api/v1` });

  const health = async (): Promise<{ ok: boolean }> => {
    db.raw.prepare('SELECT 1 AS ok').get();
    return { ok: true };
  };
  app.get('/healthz', health);
  if (config.basePath) app.get(`${config.basePath}/healthz`, health);

  // 游戏的静态文件：根路径一份，配置的子路径再一份。找不到文件就是 404，不会拿 HTML 冒充 JS
  if (config.staticDir && existsSync(config.staticDir)) {
    const staticOptions = {
      root: config.staticDir,
      index: ['index.html'],
      decorateReply: false,
      redirect: true,
      setHeaders: (reply: { header: (name: string, value: string) => unknown }, filePath: string) => {
        if (/[\\/](index\.html|sw\.js)$/.test(filePath)) reply.header('cache-control', 'no-cache');
        else if (/[\\/]assets[\\/][^\\/]+\.(js|css)$/.test(filePath)) reply.header('cache-control', 'public, max-age=31536000, immutable');
        else reply.header('cache-control', 'no-cache');
      },
    };
    await app.register(fastifyStatic, { ...staticOptions, prefix: '/' });
    if (config.basePath) await app.register(fastifyStatic, { ...staticOptions, prefix: `${config.basePath}/` });
    const clip = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => sendVoiceClip(request, reply, config.staticDir!);
    app.get('/assets/audio/voice/*', clip);
    if (config.basePath) app.get(`${config.basePath}/assets/audio/voice/*`, clip);

    // GM 专属 Motion Lab（/lab/ 与 <BASE_PATH>/lab/）：产物放在 staticDir 同级的 dist-lab/（发布 tar 含 game-client/dist-lab）。
    // 鉴权复用 68 号 GM 角色名单 config.gmRoles（viewer / operator / admin 任一角色即 GM 账号）+ 当前会话 userId，
    // 不用角色名、家长 PIN、URL 参数或构建参数授权。未登录、会话失效或非 GM 一律回 404（与未开放时完全一致，不暴露入口）。
    // 页面用到的 /content/*.json 与 /assets/manifest.json 仍是游戏原本公开的同源静态内容；Pixi 分包在 /lab/assets/ 下同样受本门禁保护。
    const labStaticDir = resolve(config.staticDir, '..', 'dist-lab');
    if (existsSync(labStaticDir)) {
      const labStatic: FastifyPluginAsync = async (scope) => {
        scope.addHook('preHandler', async (request, reply) => {
          let userId: string | null = null;
          try {
            userId = auth.sessionOf(request)?.userId ?? null;
          } catch {
            userId = null;
          }
          if (!userId || !config.gmRoles.has(userId)) {
            return reply.status(404).type('text/plain; charset=utf-8').send('404 Not Found');
          }
        });
        await scope.register(fastifyStatic, {
          root: labStaticDir,
          index: ['index.html'],
          decorateReply: false,
          redirect: true,
          setHeaders: (reply: { header: (name: string, value: string) => unknown }) => {
            reply.header('cache-control', 'no-store');
          },
        });
      };
      await app.register(labStatic, { prefix: '/lab' });
      if (config.basePath) await app.register(labStatic, { prefix: `${config.basePath}/lab` });
    }
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.includes('/api/')) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
    return reply.status(404).type('text/plain; charset=utf-8').send('404 Not Found');
  });

  app.addHook('onClose', async () => {
    db.close();
  });
  return app;
}
