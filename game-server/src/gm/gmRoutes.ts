import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CLOCK_TIME_PATTERN } from '../../../shared/gm/gmClock.ts';
import type { GmClockWrite, GmSettingsWrite } from '../../../shared/gm/adminProtocol.ts';
import { hasKeys, validateGameSettings } from '../../../shared/gm/gameSettings.ts';
import type { Auth } from '../auth/auth.ts';
import { AppError, validationFailed } from '../errors.ts';
import type { GmClock } from './gmClock.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BASE = ['requestId', 'expectedRevision', 'reason', 'confirmation'] as const;

function common(body: Record<string, unknown>): Pick<GmClockWrite, typeof BASE[number]> {
  const { requestId, expectedRevision, reason, confirmation } = body;
  if (typeof requestId !== 'string' || !UUID.test(requestId)
      || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
      || typeof reason !== 'string' || reason.trim().length > 120
      || typeof confirmation !== 'string' || confirmation.length > 24) throw validationFailed();
  return { requestId: requestId.toLowerCase(), expectedRevision, reason: reason.trim(), confirmation };
}

function parseClock(body: unknown): GmClockWrite {
  if (!hasKeys(body, [...BASE, 'scope', 'expectedLocalDate', 'mode', 'time', 'ttlMinutes'])) throw validationFailed();
  const { scope, expectedLocalDate, mode, time, ttlMinutes } = body;
  if ((scope !== 'self' && scope !== 'global') || typeof expectedLocalDate !== 'string' || !DATE.test(expectedLocalDate)) throw validationFailed();
  if (mode === 'inherit') {
    if (time !== null || ttlMinutes !== null) throw validationFailed('解除覆盖时请清空时刻和有效期');
    return { ...common(body), scope, expectedLocalDate, mode, time, ttlMinutes };
  }
  if ((mode !== 'fixed' && mode !== 'run') || typeof time !== 'string' || !CLOCK_TIME_PATTERN.test(time)
      || (ttlMinutes !== 15 && ttlMinutes !== 30 && ttlMinutes !== 60)) throw validationFailed('请输入有效时刻和有效期');
  return { ...common(body), scope, expectedLocalDate, mode, time, ttlMinutes };
}

function parseSettings(body: unknown): GmSettingsWrite {
  if (!hasKeys(body, [...BASE, 'schemaVersion', 'values']) || body.schemaVersion !== 1) throw validationFailed();
  const values = validateGameSettings(body.values);
  if (!values) throw validationFailed('营业时间、司机截止或时尚馆设置无效');
  return { ...common(body), schemaVersion: 1, values };
}

function parseAudit(query: unknown): Parameters<GmClock['audit']>[1] {
  if (!hasKeys(query, [], ['scope', 'actorId', 'kind', 'beforeId'])) throw validationFailed();
  const { scope, actorId, kind, beforeId } = query;
  if ((scope !== undefined && scope !== 'self' && scope !== 'global')
      || (actorId !== undefined && (typeof actorId !== 'string' || !/^[\w-]{1,64}$/.test(actorId)))
      || (kind !== undefined && kind !== 'clock' && kind !== 'settings')) throw validationFailed();
  let cursor: number | undefined;
  if (beforeId !== undefined) {
    if (typeof beforeId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(beforeId)) throw validationFailed();
    cursor = Number(beforeId);
    if (!Number.isSafeInteger(cursor)) throw validationFailed();
  }
  return { scope, actorId, kind, beforeId: cursor };
}

function guardedWrite<T extends { requestId: string }, R>(
  request: FastifyRequest, auth: Auth, parse: (body: unknown) => T, write: (userId: string, input: T) => R,
): R {
  const userId = auth.require(request).userId;
  const input = parse(request.body);
  try {
    return write(userId, input);
  } catch (error) {
    if (error instanceof AppError) request.log.warn({ code: error.code, actorId: userId, requestId: input.requestId }, 'GM write rejected');
    throw error;
  }
}

export function gmRoutes(app: FastifyInstance, auth: Auth, service: GmClock): void {
  app.get('/world-clock', async request => service.playerSnapshot(auth.require(request).userId));
  app.get('/gm/overview', async request => service.overview(auth.require(request).userId));
  app.get('/gm/settings', async request => service.gameSettings(auth.require(request).userId));
  app.get('/gm/audit', async request => service.audit(auth.require(request).userId, parseAudit(request.query)));
  app.put('/gm/clock', async request => guardedWrite(request, auth, parseClock, (id, input) => service.changeClock(id, input)));
  app.put('/gm/settings', async request => guardedWrite(request, auth, parseSettings, (id, input) => service.changeSettings(id, input)));
}

export function parseResetOptions(args: string[], settings: boolean): { reason: string; revision: number } {
  let reason: string | undefined;
  let revision: number | undefined;
  let all = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--all' && !settings && !all) { all = true; continue; }
    const value = args[++i];
    if (key === '--reason' && reason === undefined && value && !value.startsWith('--')) reason = value.trim();
    else if (key === '--expected-revision' && settings && revision === undefined && /^\d+$/.test(value)) revision = Number(value);
    else throw validationFailed('管理重置参数无效');
  }
  if (!reason || reason.length < 4 || reason.length > 120 || (settings ? !Number.isSafeInteger(revision) : !all)) {
    throw validationFailed('管理重置参数不完整');
  }
  return { reason, revision: revision ?? 0 };
}
