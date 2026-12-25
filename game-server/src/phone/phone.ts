/**
 * 服务端星光手机短信收件箱、克莱尔镇长新手引导与每日零花钱（Doc 37 §13.3 / §13.4 / §14.2）。
 *
 * 严格约束：
 * - 所有系统短信存于独立表 `phone_messages`，绝不塞进存档 JSON 快照；
 * - 全部发件人均为真实人类 NPC（镇长克莱尔 `claire` 等），绝无动物发短信；
 * - 键集分页（keyset cursor 基于 `seq`，默认 20，最大 50），跨设备未读与领取状态完全一致；
 * - 每日零花钱（Asia/Shanghai 自然日，固定面额 10 币纸币 + 5 币硬币 = 15 ★）：
 *   仅当上一封零花钱已读（`read_at IS NOT NULL`）且已全部领完（`claim_remaining = 0`）后，次日才惰性下发新的一封；
 * - 钱包满时按固定面额仅领能放下的部分，未领面额原样保留在 `claim_remaining_json`，绝不丢钱、绝不改面额；
 * - 同一 `commandId` 幂等重放，绝不因历史存档恢复或重试重复发钱。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  cashBagToLegacyWallet,
  claimFixedCashWithCapacity,
  cloneCashBag,
  dailyAllowanceCashBag,
  emptyCashBag,
  sumCash,
  type CashBag,
} from '../../../shared/economy/economy.ts';
import type {
  CashBagDto,
  PhoneClaimResultDto,
  PhoneInboxDto,
  PhoneMessageDto,
  PhoneReadResultDto,
  PhoneSyncResultDto,
  PhoneThreadPageDto,
  PhoneThreadSummaryDto,
} from '../../../shared/protocol.ts';
import type { Auth, Session } from '../auth/auth.ts';
import type { Db } from '../db.ts';
import type { EconomyService } from '../economy/economy.ts';
import { AppError, notFound, validationFailed as badRequest } from '../errors.ts';
import { activeFashionJob } from '../boutique/fashion.ts';
import { DEFAULT_GAME_SETTINGS } from '../../../shared/gm/gameSettings.ts';
import {
  clockAnchorOnRealDay,
  inheritedClock,
  resolveClock,
  type WorldClockSnapshot,
} from '../../../shared/gm/gmClock.ts';
import { fashionStageProgramme } from '../../../shared/service/fashionWork.ts';
import { formatMinuteOfDay, localDateTime } from '../../../shared/clock/worldSchedule.ts';
import {
  loadBundle,
  mirrorExternalBundleWriteInTx,
} from '../save/domainStore.ts';
import type { PlayBundleRoot } from '../save/projection.ts';
import {
  assertBusinessAccountInTx,
  assertBusinessNotCancelled,
  assertBusinessWriterForHead,
  openBusinessWriteInTx,
  parseBusinessHeaders,
  requireBusinessHead,
  type HeaderSource,
} from '../save/businessSession.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
/** 一次收件箱第一页最多返回的时尚馆预约/邀请条数：未结工单 + 今日周末演出 */
const MAX_FASHION_APPOINTMENTS = 2;
const FASHION_SHOW_HOST_NPC_ID = 'iris';

type PhoneClockSnapshot = Pick<
  WorldClockSnapshot,
  'serverTimeMs' | 'worldTimeMs' | 'global' | 'self' | 'settings'
> & { readonly settingsUnavailable?: true };

type PhoneFashionAppointment = NonNullable<PhoneInboxDto['fashionAppointments']>[number];

function defaultPhoneClock(realNowMs: number): PhoneClockSnapshot {
  const global = inheritedClock('global');
  const { worldTimeMs } = resolveClock(realNowMs, global, null);
  return {
    serverTimeMs: realNowMs,
    worldTimeMs,
    global,
    self: null,
    settings: DEFAULT_GAME_SETTINGS,
  };
}

interface PhoneMessageRow {
  id: string;
  seq: number;
  user_id: string;
  character_id: string;
  sender_id: string;
  template_id: string;
  template_version: number;
  kind: 'welcome' | 'guide' | 'allowance' | 'system';
  guide_step_key: string | null;
  day_key: string | null;
  params_json: string;
  en_text: string;
  zh_text: string;
  claim_total_json: string | null;
  claim_remaining_json: string | null;
  created_at: string;
  read_at: string | null;
  claimed_at: string | null;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 计算 Asia/Shanghai（UTC+8）自然日 YYYY-MM-DD */
export function shanghaiDayKey(nowMs: number): string {
  const shifted = new Date(nowMs + 8 * 3600_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseCashOrNull(raw: string | null): CashBagDto | null {
  if (!raw) return null;
  try {
    return cloneCashBag(JSON.parse(raw) as Partial<CashBag>);
  } catch {
    return emptyCashBag();
  }
}

function rowToDto(row: PhoneMessageRow): PhoneMessageDto {
  let params: Record<string, unknown> = {};
  try {
    params = JSON.parse(row.params_json) as Record<string, unknown>;
  } catch {
    params = {};
  }
  return {
    id: row.id,
    seq: row.seq,
    senderId: row.sender_id,
    templateId: row.template_id,
    templateVersion: row.template_version,
    kind: row.kind,
    guideStepKey: row.guide_step_key,
    dayKey: row.day_key,
    params,
    en: row.en_text,
    zh: row.zh_text,
    claimTotal: parseCashOrNull(row.claim_total_json),
    claimRemaining: parseCashOrNull(row.claim_remaining_json),
    createdAt: row.created_at,
    readAt: row.read_at,
    claimedAt: row.claimed_at,
  };
}

export class PhoneService {
  readonly db: Db;
  readonly economy: EconomyService;
  readonly nowMs: () => number;
  private readonly readWorldClock: (userId: string, realNowMs: number) => PhoneClockSnapshot;

  constructor(
    db: Db,
    economy: EconomyService,
    opts?: {
      nowMs?: () => number;
      readWorldClock?: (userId: string, realNowMs: number) => PhoneClockSnapshot;
    },
  ) {
    this.db = db;
    this.economy = economy;
    this.nowMs = opts?.nowMs ?? economy.nowMs;
    this.readWorldClock = opts?.readWorldClock ?? ((_userId, realNowMs) => defaultPhoneClock(realNowMs));
  }

  /** 角色存在且没有被删除；否则抛 400 / 404。旧档没有 head 时显式报错；手机短信、居民聊天共用这一份校验 */
  assertChar(userId: string, characterId: string): void {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    // 唯一存档由 domainStore 读取；旧版只有同名 saves 行时 requireBusinessHead 会显式拒绝。
    requireBusinessHead(this.db, userId, characterId);
    loadBundle(this.db, userId, characterId);
  }

  /**
   * 只读推导第一页时尚馆预约/邀请：
   * - 本账号角色的权威未结工单（activeFashionJob 已按服务端真实时间清理超时，只返回 issued/active/ready）；
   * - 今日仍有效且未结束的周末演出（共享 fashionStageProgramme + 当前 GM 世界时钟与设置）；
   * 只输出路线提示所需的有界字段，不创建工单/消息、不写入领取或奖励。
   */
  private readFashionAppointments(
    userId: string,
    characterId: string,
    nowMs: number,
  ): readonly PhoneFashionAppointment[] {
    const clock = this.readWorldClock(userId, nowMs);
    const appointments: PhoneFashionAppointment[] = [];
    // 工单 issued/expires 存的是服务端真实时刻；按当前 GM 世界钟相对偏移换算为世界时窗口（保持真实时长）
    const offsetMs = clock.worldTimeMs - clock.serverTimeMs;

    const job = activeFashionJob(this.db.raw, userId, characterId, nowMs);
    if (job && job.expiresAtMs > nowMs && Number.isFinite(offsetMs)) {
      const startWorldMs = job.issuedAtMs + offsetMs;
      const endWorldMs = job.expiresAtMs + offsetMs;
      if (Number.isFinite(startWorldMs) && Number.isFinite(endWorldMs)) {
        appointments.push({
          npcId: job.customerId,
          venueId: 'boutique',
          startWorldMs,
          endWorldMs,
          role: job.role,
        });
      }
    }

    if (!clock.settingsUnavailable && Number.isFinite(clock.worldTimeMs)) {
      const programme = fashionStageProgramme(clock.worldTimeMs, clock.settings);
      if (programme.weekend && programme.playable) {
        const { minuteOfDay } = localDateTime(clock.worldTimeMs);
        const startWorldMs = clockAnchorOnRealDay(
          clock.worldTimeMs,
          formatMinuteOfDay(programme.startMinute),
        );
        const endWorldMs = startWorldMs === null
          ? null
          : startWorldMs + (programme.endMinute - programme.startMinute) * 60_000;
        if (
          startWorldMs !== null
          && endWorldMs !== null
          && minuteOfDay < programme.endMinute
          && endWorldMs > clock.worldTimeMs
        ) {
          appointments.push({
            npcId: FASHION_SHOW_HOST_NPC_ID,
            venueId: 'boutique',
            startWorldMs,
            endWorldMs,
          });
        }
      }
    }

    return appointments.slice(0, MAX_FASHION_APPOINTMENTS);
  }

  private nextSeq(userId: string, characterId: string): number {
    const row = this.db.raw
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM phone_messages WHERE user_id = ? AND character_id = ?')
      .get(userId, characterId) as { max_seq: number };
    return (row?.max_seq ?? 0) + 1;
  }

  /** 惰性生成镇长克莱尔新手引导短信与当日零花钱短信（完全幂等，跨设备唯一） */
  syncPhone(auth: Auth, session: Session, characterId: string, rawHeaders: HeaderSource): PhoneSyncResultDto {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    const headers = parseBusinessHeaders(rawHeaders);
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const today = shanghaiDayKey(nowMs);
    const createdMessageIds: string[] = [];
    const userId = session.userId;

    this.db.tx(() => {
      // 写会话 / 数据代次 / 登录身份与现有角色访问权在同一事务内校验，并通过唯一存档读正文。
      const { bundle } = openBusinessWriteInTx(this.db, auth, session, characterId, headers);
      let legacyWelcomed = false;
      let legacyClaimedToday = false;
      let nickname = '小莓';
      try {
        const wrapped = bundle as unknown as {
          profiles?: Array<{
            profile?: { nickname?: string };
            progress?: { storyFlags?: Record<string, boolean> };
          }>;
        };
        const prof = wrapped.profiles?.[0];
        if (prof?.profile?.nickname) nickname = prof.profile.nickname;
        const flags = prof?.progress?.storyFlags ?? {};
        legacyWelcomed = Boolean(flags['star_phone_welcomed']);
        legacyClaimedToday = Boolean(flags[`pocket_money:${today}`]);
      } catch {
        /* ignore malformed */
      }

      // 1) 镇长克莱尔欢迎与新手引导首条短信（取代旧米米兔对话与欢迎来电）
      const hasWelcome = this.db.raw
        .prepare('SELECT id FROM phone_messages WHERE user_id = ? AND character_id = ? AND guide_step_key = ?')
        .get(userId, characterId, 'welcome');
      if (!hasWelcome) {
        const id = `msg_${randomUUID().slice(0, 12)}`;
        const seq = this.nextSeq(userId, characterId);
        this.db.raw
          .prepare(
            `INSERT INTO phone_messages (
               id, seq, user_id, character_id, sender_id, template_id, template_version,
               kind, guide_step_key, day_key, params_json, en_text, zh_text,
               claim_total_json, claim_remaining_json, created_at, read_at, claimed_at
             ) VALUES (?, ?, ?, ?, 'claire', 'claire_welcome_v1', 1, 'welcome', 'welcome', NULL, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
          )
          .run(
            id,
            seq,
            userId,
            characterId,
            JSON.stringify({ nickname }),
            `Hello ${nickname}! I am Mayor Claire. Welcome to Starry Town! Try decorating your house, walking around town, and visiting Starlight Bank.`,
            `你好呀，${nickname}！我是克莱尔镇长，欢迎搬进星语小镇！试试在小屋里自由活动、走出门逛逛二维小镇，再去星光银行看看吧。`,
            nowIso,
            legacyWelcomed ? nowIso : null,
          );
        createdMessageIds.push(id);
      }

      // 2) 镇长克莱尔银行与钱包小贴士（第二条常驻引导短信，幂等）
      const hasBankGuide = this.db.raw
        .prepare('SELECT id FROM phone_messages WHERE user_id = ? AND character_id = ? AND guide_step_key = ?')
        .get(userId, characterId, 'bank_intro');
      if (!hasBankGuide) {
        const id = `msg_${randomUUID().slice(0, 12)}`;
        const seq = this.nextSeq(userId, characterId);
        this.db.raw
          .prepare(
            `INSERT INTO phone_messages (
               id, seq, user_id, character_id, sender_id, template_id, template_version,
               kind, guide_step_key, day_key, params_json, en_text, zh_text,
               claim_total_json, claim_remaining_json, created_at, read_at, claimed_at
             ) VALUES (?, ?, ?, ?, 'claire', 'claire_bank_tip_v1', 1, 'guide', 'bank_intro', NULL, '{}', ?, ?, NULL, NULL, ?, NULL, NULL)`,
          )
          .run(
            id,
            seq,
            userId,
            characterId,
            'Tip: Your Piggy Bank at home keeps extra coins safe. Walk to Starlight Bank in Town to exchange bills or save for 1% daily interest!',
            '小镇贴士：家里的存钱罐可以安全保管多余的钱币和存单；想换零钱、合整钱或存钱生息（每天 1%），走出家门去小镇星光银行哦！',
            nowIso,
          );
        createdMessageIds.push(id);
      }

      // 3) 每日零花钱（Asia/Shanghai 15 币：10 纸 + 5 币）
      // 严守 §13.3 门禁：上一封零花钱必须「已读且全部领完」，次日才下发新的一封！
      if (!legacyClaimedToday) {
        const latestAllowance = this.db.raw
          .prepare(
            `SELECT * FROM phone_messages
             WHERE user_id = ? AND character_id = ? AND kind = 'allowance'
             ORDER BY seq DESC LIMIT 1`,
          )
          .get(userId, characterId) as PhoneMessageRow | undefined;

        let canIssue = false;
        if (!latestAllowance) {
          canIssue = true;
        } else if (latestAllowance.day_key !== today) {
          const prevRem = sumCash(parseCashOrNull(latestAllowance.claim_remaining_json));
          if (latestAllowance.read_at !== null && prevRem === 0) {
            canIssue = true;
          }
        }

        if (canIssue) {
          const bag = dailyAllowanceCashBag();
          const bagJson = JSON.stringify(bag);
          const id = `msg_${randomUUID().slice(0, 12)}`;
          const seq = this.nextSeq(userId, characterId);
          this.db.raw
            .prepare(
              `INSERT OR IGNORE INTO phone_messages (
                 id, seq, user_id, character_id, sender_id, template_id, template_version,
                 kind, guide_step_key, day_key, params_json, en_text, zh_text,
                 claim_total_json, claim_remaining_json, created_at, read_at, claimed_at
               ) VALUES (?, ?, ?, ?, 'claire', 'daily_allowance_v1', 1, 'allowance', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
            )
            .run(
              id,
              seq,
              userId,
              characterId,
              today,
              JSON.stringify({ dayKey: today, amount: 15 }),
              `Good day! Here is your daily pocket money (${today}): one 10-Star Banknote and one 5-Star Coin!`,
              `今天也要开心呀！这是今日零花钱（${today}）：1 张 10 币纸币 + 1 枚 5 币硬币（共 15 星光币），点开领取吧！`,
              bagJson,
              bagJson,
              nowIso,
            );
          createdMessageIds.push(id);
        }
      }
    });

    const stats = this.summaryStats(userId, characterId);
    return {
      serverTimeMs: nowMs,
      latestSeq: stats.latestSeq,
      unreadTotal: stats.unreadTotal,
      unclaimedTotal: stats.unclaimedTotal,
      createdMessageIds,
    };
  }

  private summaryStats(userId: string, characterId: string): { latestSeq: number; unreadTotal: number; unclaimedTotal: number } {
    const rows = this.db.raw
      .prepare('SELECT seq, read_at, claim_remaining_json FROM phone_messages WHERE user_id = ? AND character_id = ?')
      .all(userId, characterId) as Array<{ seq: number; read_at: string | null; claim_remaining_json: string | null }>;
    let latestSeq = 0;
    let unreadTotal = 0;
    let unclaimedTotal = 0;
    for (const r of rows) {
      if (r.seq > latestSeq) latestSeq = r.seq;
      if (r.read_at === null) unreadTotal += 1;
      if (sumCash(parseCashOrNull(r.claim_remaining_json)) > 0) unclaimedTotal += 1;
    }
    return { latestSeq, unreadTotal, unclaimedTotal };
  }

  getInbox(userId: string, characterId: string, cursor?: string, rawLimit = 20): PhoneInboxDto {
    this.assertChar(userId, characterId);
    const nowMs = this.nowMs();
    const limit = Math.max(1, Math.min(50, Math.trunc(rawLimit) || 20));
    const cursorSeq = cursor ? Number(cursor) : null;
    const firstPage = cursorSeq === null || !Number.isFinite(cursorSeq);
    const rows = this.db.raw
      .prepare(
        `SELECT * FROM phone_messages
         WHERE user_id = ? AND character_id = ?
         ORDER BY seq DESC`,
      )
      .all(userId, characterId) as unknown as PhoneMessageRow[];

    const bySender = new Map<string, { unread: number; unclaimed: number; latest: PhoneMessageDto }>();
    let latestSeq = 0;
    let unreadTotal = 0;
    let unclaimedTotal = 0;

    for (const r of rows) {
      if (r.seq > latestSeq) latestSeq = r.seq;
      const isUnread = r.read_at === null;
      const hasRem = sumCash(parseCashOrNull(r.claim_remaining_json)) > 0;
      if (isUnread) unreadTotal += 1;
      if (hasRem) unclaimedTotal += 1;

      const cur = bySender.get(r.sender_id);
      if (!cur) {
        bySender.set(r.sender_id, {
          unread: isUnread ? 1 : 0,
          unclaimed: hasRem ? 1 : 0,
          latest: rowToDto(r),
        });
      } else {
        if (isUnread) cur.unread += 1;
        if (hasRem) cur.unclaimed += 1;
      }
    }

    const allThreads: PhoneThreadSummaryDto[] = [...bySender.entries()]
      .map(([senderId, v]) => ({
        senderId,
        unreadCount: v.unread,
        unclaimedCount: v.unclaimed,
        latestMessage: v.latest,
      }))
      .sort((a, b) => b.latestMessage.seq - a.latestMessage.seq);

    const filtered =
      cursorSeq !== null && Number.isFinite(cursorSeq)
        ? allThreads.filter((t) => t.latestMessage.seq < cursorSeq)
        : allThreads;

    const page = filtered.slice(0, limit);
    const nextCursor = filtered.length > limit ? String(page[page.length - 1].latestMessage.seq) : null;

    return {
      serverTimeMs: nowMs,
      latestSeq,
      unreadTotal,
      unclaimedTotal,
      threads: page,
      nextCursor,
      ...(firstPage ? { fashionAppointments: this.readFashionAppointments(userId, characterId, nowMs) } : {}),
    };
  }

  getThread(
    userId: string,
    characterId: string,
    senderId: string,
    cursor?: string,
    rawLimit = 20,
  ): PhoneThreadPageDto {
    this.assertChar(userId, characterId);
    if (!ID_RE.test(senderId)) throw badRequest('联系人编号不正确');
    const limit = Math.max(1, Math.min(50, Math.trunc(rawLimit) || 20));
    const cursorSeq = cursor ? Number(cursor) : null;

    const rows =
      cursorSeq !== null && Number.isFinite(cursorSeq)
        ? (this.db.raw
            .prepare(
              `SELECT * FROM phone_messages
               WHERE user_id = ? AND character_id = ? AND sender_id = ? AND seq < ?
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(userId, characterId, senderId, cursorSeq, limit + 1) as unknown as PhoneMessageRow[])
        : (this.db.raw
            .prepare(
              `SELECT * FROM phone_messages
               WHERE user_id = ? AND character_id = ? AND sender_id = ?
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(userId, characterId, senderId, limit + 1) as unknown as PhoneMessageRow[]);

    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    const messages = slice.map(rowToDto);
    const nextCursor = hasMore && slice.length > 0 ? String(slice[slice.length - 1].seq) : null;

    return {
      senderId,
      messages,
      nextCursor,
    };
  }

  markRead(
    auth: Auth,
    session: Session,
    characterId: string,
    msgId: string,
    rawHeaders: HeaderSource,
  ): PhoneReadResultDto {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    if (!ID_RE.test(msgId)) throw badRequest('消息编号不正确');
    const headers = parseBusinessHeaders(rawHeaders);
    const userId = session.userId;
    return this.db.tx(() => {
      assertBusinessAccountInTx(auth, session, characterId);
      const head = requireBusinessHead(this.db, userId, characterId);
      assertBusinessWriterForHead(this.db, userId, characterId, head, headers);
      const row = this.db.raw
        .prepare('SELECT * FROM phone_messages WHERE id = ? AND user_id = ? AND character_id = ?')
        .get(msgId, userId, characterId) as PhoneMessageRow | undefined;
      if (!row) throw notFound('找不到这条短信');

      let readAt = row.read_at;
      if (!readAt) {
        readAt = new Date(this.nowMs()).toISOString();
        this.db.raw
          .prepare('UPDATE phone_messages SET read_at = ? WHERE id = ? AND user_id = ? AND character_id = ?')
          .run(readAt, msgId, userId, characterId);
        row.read_at = readAt;
      }

      const dto = rowToDto(row);
      return {
        message: dto,
        ...(row.guide_step_key
          ? {
              guideReceipt: {
                messageId: row.id,
                guideStepKey: row.guide_step_key,
                readAt,
              },
            }
          : {}),
      };
    });
  }

  claimMessage(
    auth: Auth,
    session: Session,
    characterId: string,
    msgId: string,
    commandId: string,
    rawHeaders: HeaderSource,
  ): PhoneClaimResultDto {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    if (!ID_RE.test(msgId)) throw badRequest('消息编号不正确');
    if (!commandId || !ID_RE.test(commandId)) throw badRequest('缺少有效的命令编号');
    const headers = parseBusinessHeaders(rawHeaders);
    const payloadHash = sha256(JSON.stringify({ kind: 'phone_claim', msgId }));

    return this.db.tx(() => {
      assertBusinessAccountInTx(auth, session, characterId);
      const head = requireBusinessHead(this.db, session.userId, characterId);

      // 1) 同 commandId 幂等重放（身份/角色归属通过后先返回已确认结果，不再写回）
      const prevOp = this.db.raw
        .prepare(
          'SELECT payload_hash, result_json FROM economy_operations WHERE user_id = ? AND character_id = ? AND command_id = ?',
        )
        .get(session.userId, characterId, commandId) as { payload_hash: string; result_json: string } | undefined;
      if (prevOp) {
        if (prevOp.payload_hash !== payloadHash) {
          throw new AppError('COMMAND_REJECTED', 409, '同一个命令编号不能提交不同内容');
        }
        const cached = JSON.parse(prevOp.result_json) as PhoneClaimResultDto;
        return { ...cached, replayed: true };
      }

      // 2) 新命令才校验当前 writer / data epoch / 撤销标记
      assertBusinessWriterForHead(this.db, session.userId, characterId, head, headers);
      assertBusinessNotCancelled(this.db, session.userId, characterId, commandId);

      // 3) 读取消息并校验已读 + 有待领金额
      const msgRow = this.db.raw
        .prepare('SELECT * FROM phone_messages WHERE id = ? AND user_id = ? AND character_id = ?')
        .get(msgId, session.userId, characterId) as PhoneMessageRow | undefined;
      if (!msgRow) throw notFound('找不到这条短信');
      if (!msgRow.read_at) {
        throw new AppError('MESSAGE_UNREAD', 400, '请先点开阅读这条短信再领取零花钱哦');
      }
      const remBag = parseCashOrNull(msgRow.claim_remaining_json);
      if (!remBag || sumCash(remBag) <= 0) {
        throw new AppError('ALREADY_CLAIMED', 409, '这封短信里的零花钱已经全部领完啦！');
      }

      // 4) 经唯一存档读取当前角色正文并应用容量受限固定面额领取
      const bundle = loadBundle(this.db, session.userId, characterId) as unknown as {
        profiles: Array<{
          profile: { revision: number; updatedAt: number; nickname?: string; lastScene?: string };
          inventory: {
            coins: number;
            wallet?: Record<string, number>;
            cashWallet?: CashBag;
            piggyBank?: CashBag;
            walletTier?: 'starter' | 'medium' | 'large';
            ownedWallets?: Array<'starter' | 'medium' | 'large'>;
            walletReceipts?: string[];
            piggyReceipts?: string[];
            bankMirror?: { deposits: unknown[]; fractionalInterestCents: number };
            walletMigratedV2?: boolean;
            ownedItems: string[];
            ownedThemes: string[];
            pantry?: Record<string, number>;
            treats?: Record<string, number>;
            furniture: Array<{ instanceId: string; furnitureId: string }>;
            recipes: string[];
            presets: unknown[];
            customRecipes: unknown[];
          };
          progress: { storyFlags?: Record<string, boolean>; [key: string]: unknown };
          [key: string]: unknown;
        }>;
      };
      const profile = bundle.profiles[0];
      if (!profile) throw notFound('角色存档为空');

      const state = this.economy.ensureMigratedInMemory(profile as never);
      const claim = claimFixedCashWithCapacity(
        state.cashWallet,
        remBag,
        state.walletTier,
        state.walletReceipts.length,
      );

      if (claim.creditedAmount === 0) {
        throw new AppError(
          'WALLET_CAPACITY_EXCEEDED',
          400,
          claim.guidance?.guidanceZh ?? '随身钱包装满啦，先整理钱包再来领剩余零花钱吧！',
          { reason: claim.guidance?.reason ?? 'WALLET_FULL', guidanceEn: claim.guidance?.guidanceEn },
        );
      }

      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();

      // 更新随身钱包镜像
      profile.inventory.cashWallet = claim.nextWallet;
      profile.inventory.wallet = cashBagToLegacyWallet(claim.nextWallet) as unknown as Record<string, number>;
      profile.inventory.coins = sumCash(claim.nextWallet);
      if (msgRow.day_key) {
        profile.progress.storyFlags = profile.progress.storyFlags ?? {};
        profile.progress.storyFlags[`pocket_money:${msgRow.day_key}`] = true;
      }

      // 更新消息剩余待领面额（部分领取时保留未领部分，绝不丢钱！）
      const nextRemJson = JSON.stringify(claim.remaining);
      const claimedAt = claim.fullyClaimed ? nowIso : null;
      this.db.raw
        .prepare(
          'UPDATE phone_messages SET claim_remaining_json = ?, claimed_at = ? WHERE id = ? AND user_id = ? AND character_id = ?',
        )
        .run(nextRemJson, claimedAt, msgId, session.userId, characterId);
      msgRow.claim_remaining_json = nextRemJson;
      msgRow.claimed_at = claimedAt;

      // 同步到服务端唯一存档、head 与持久域并推进 server_revision
      const nextRev = head.version + 1;
      profile.profile.updatedAt = nowMs;
      profile.profile.revision = nextRev;
      mirrorExternalBundleWriteInTx(this.db, session.userId, characterId, bundle as unknown as PlayBundleRoot, nextRev, nowIso);

      const projection = this.economy.getProjection(session.userId, characterId);
      const result: PhoneClaimResultDto = {
        message: rowToDto(msgRow),
        credited: claim.credited,
        creditedAmount: claim.creditedAmount,
        remainingAmount: claim.remainingAmount,
        fullyClaimed: claim.fullyClaimed,
        replayed: false,
        projection,
        ...(claim.guidance ? { guidanceEn: claim.guidance.guidanceEn, guidanceZh: claim.guidance.guidanceZh } : {}),
      };

      this.db.raw
        .prepare(
          `INSERT INTO economy_operations (user_id, character_id, command_id, payload_hash, kind, status, result_json, server_revision, created_at)
           VALUES (?, ?, ?, ?, 'phone_claim', 'committed', ?, ?, ?)`,
        )
        .run(
          session.userId,
          characterId,
          commandId,
          payloadHash,
          JSON.stringify(result),
          nextRev,
          nowIso,
        );

      return result;
    });
  }
}

export function phoneRoutes(app: FastifyInstance, auth: Auth, phone: PhoneService): void {
  app.post('/saves/:characterId/phone/sync', async (request) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    return phone.syncPhone(auth, session, characterId, request.headers);
  });

  app.get('/saves/:characterId/phone/inbox', async (request) => {
    const session = auth.require(request);
    auth.assertCurrent(session);
    const { characterId } = request.params as { characterId: string };
    const q = request.query as { cursor?: string; limit?: string };
    return phone.getInbox(session.userId, characterId, q.cursor, q.limit ? Number(q.limit) : 20);
  });

  app.get('/saves/:characterId/phone/threads/:senderId', async (request) => {
    const session = auth.require(request);
    auth.assertCurrent(session);
    const { characterId, senderId } = request.params as { characterId: string; senderId: string };
    const q = request.query as { cursor?: string; limit?: string };
    return phone.getThread(session.userId, characterId, senderId, q.cursor, q.limit ? Number(q.limit) : 20);
  });

  app.post('/saves/:characterId/phone/messages/:msgId/read', async (request) => {
    const session = auth.require(request);
    const { characterId, msgId } = request.params as { characterId: string; msgId: string };
    return phone.markRead(auth, session, characterId, msgId, request.headers);
  });

  app.post('/saves/:characterId/phone/messages/:msgId/claim', async (request) => {
    const session = auth.require(request);
    const { characterId, msgId } = request.params as { characterId: string; msgId: string };
    const body = (request.body ?? {}) as { commandId?: string };
    return phone.claimMessage(auth, session, characterId, msgId, body.commandId ?? '', request.headers);
  });
}
