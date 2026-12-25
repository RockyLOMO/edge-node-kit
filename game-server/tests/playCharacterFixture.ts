/**
 * 69 号协议下服务端经济 / 厨房测试共用的角色夹具。
 *
 * 与已迁移的 70 号服务端测试（boutique/finishDraft.test.ts、boutique/visit.test.ts）同一路径：
 * 1. 走真实 HTTP 注册、建角（POST /api/v1/characters）与 open（POST /api/v1/characters/:id/open）；
 * 2. open 返回的标签页写入会话对应三个请求头 x-play-session / x-writer-epoch / x-data-epoch，
 *    经济命令与店铺来访都带上它们；
 * 3. 个别用例需要特定的钱包面额或实体库存前置状态时，先经 loadBundle 读取服务端生成的当前角色正文，
 *    修改后过 validateSaveBundle，再由 writeCharacterBundleInTx 写回（版本 +1）；
 *    被测业务本身仍全部走真实 HTTP 命令，不直接改 bus/kitchen/fashion 等权威业务表来伪造成功。
 */
import { cashBagToLegacyWallet, cloneCashBag, sumCash, type CashBag } from '../../shared/economy/economy.ts';
import { createBody } from './characterFixture.ts';
import type {
  CreateCharacterRequest,
  CreateCharacterResult,
  OpenCharacterResult,
} from '../../shared/save/playProtocol.ts';
import { validateSaveBundle } from '../../shared/save/save-schema.ts';
import { openDb, type Db } from '../src/db.ts';
import { loadBundle, readHead, writeCharacterBundleInTx } from '../src/save/domainStore.ts';
import type { PlayBundleRoot } from '../src/save/projection.ts';
import { send, sessionCookieOf, type TestApp } from './helpers.ts';

export const TEST_PASSWORD = 'correct horse battery';

export interface RegisteredAccount {
  readonly cookie: string;
  readonly userId: string;
}

/** 当前标签页的写入会话与请求头（69 号经济 / 来访等业务写接口都必须携带这三个头）。 */
export interface PlaySession {
  readonly cookie: string;
  readonly characterId: string;
  readonly sessionId: string;
  readonly writerEpoch: number;
  readonly dataEpoch: number;
  readonly version: number;
  readonly headers: Record<string, string>;
}

export function playHeadersOf(sessionId: string, writerEpoch: number, dataEpoch: number): Record<string, string> {
  return {
    'x-play-session': sessionId,
    'x-writer-epoch': String(writerEpoch),
    'x-data-epoch': String(dataEpoch),
  };
}

export async function registerAccount(
  app: TestApp['app'],
  username: string,
  password: string = TEST_PASSWORD,
): Promise<RegisteredAccount> {
  const res = await send(app, 'POST', '/api/v1/auth/register', { username, password });
  if (res.statusCode !== 201) throw new Error(`注册 ${username} 失败：${res.statusCode} ${res.body}`);
  const body = res.json<{ session: { user: { id: string } } }>();
  return { cookie: sessionCookieOf(res.headers['set-cookie']), userId: body.session.user.id };
}

export async function createPlayCharacter(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
  body: CreateCharacterRequest = createBody(characterId),
): Promise<CreateCharacterResult> {
  const res = await send(app, 'POST', '/api/v1/characters', body, { cookie });
  if (res.statusCode !== 200) throw new Error(`建角 ${characterId} 失败：${res.statusCode} ${res.body}`);
  return res.json<CreateCharacterResult>();
}

export async function openPlaySession(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
  sessionId: string,
): Promise<PlaySession> {
  const res = await send(app, 'POST', `/api/v1/characters/${characterId}/open`, { sessionId }, { cookie });
  if (res.statusCode !== 200) throw new Error(`打开角色 ${characterId} 失败：${res.statusCode} ${res.body}`);
  const opened = res.json<OpenCharacterResult>();
  return {
    cookie,
    characterId,
    sessionId: opened.sessionId,
    writerEpoch: opened.writerEpoch,
    dataEpoch: opened.dataEpoch,
    version: opened.version,
    headers: playHeadersOf(opened.sessionId, opened.writerEpoch, opened.dataEpoch),
  };
}

/**
 * 预置角色存档前置状态：在读出的服务端当前角色正文上调用 mutate，
 * 完整校验存档白名单后经 domainStore 写回（版本 +1）。source 可以是测试已持有的 Db 或 dbFile 路径。
 * 返回写入后的版本号，便于调用方断言 / 传给后续 open。
 */
export function seedCharacterState(
  source: Db | string,
  userId: string,
  characterId: string,
  mutate: (profileBundle: Record<string, any>) => void,
): number {
  const ownDb = typeof source === 'string';
  const db = ownDb ? openDb(source) : source;
  try {
    const bundle = loadBundle(db, userId, characterId) as unknown as Record<string, any>;
    const profileBundle = bundle.profiles[0] as Record<string, any>;
    mutate(profileBundle);
    const validation = validateSaveBundle(bundle);
    if (!validation.ok) throw new Error(`预置角色 ${characterId} 存档不合法：${validation.errors.join('; ')}`);
    const head = readHead(db, userId, characterId);
    if (!head) throw new Error(`预置角色 ${characterId} 缺少角色头`);
    const version = head.version + 1;
    db.tx(() => {
      writeCharacterBundleInTx(db, userId, characterId, bundle as unknown as PlayBundleRoot, {
        version,
        dataEpoch: head.data_epoch,
      });
    });
    return version;
  } finally {
    if (ownDb) db.close();
  }
}

/** 真实建角 →（可选）预置前置状态 → open 取得写入会话与请求头。 */
export async function createSeededPlaySession(
  app: TestApp['app'],
  source: Db | string,
  account: RegisteredAccount,
  characterId: string,
  opts: {
    sessionId: string;
    mutate?: (profileBundle: Record<string, any>) => void;
    createBody?: CreateCharacterRequest;
  },
): Promise<PlaySession> {
  await createPlayCharacter(app, account.cookie, characterId, opts.createBody);
  if (opts.mutate) seedCharacterState(source, account.userId, characterId, opts.mutate);
  return openPlaySession(app, account.cookie, characterId, opts.sessionId);
}

/** 直接设置当前七面额钱包，按服务端同一规则同步存档中的金额和面额摘要。 */
export function setCashWallet(profile: Record<string, any>, amounts: Partial<CashBag>): void {
  const inv = profile.inventory;
  const cash = cloneCashBag(amounts);
  inv.cashWallet = cash;
  inv.coins = sumCash(cash);
  inv.wallet = cashBagToLegacyWallet(cash);
  inv.walletMigratedV2 = true;
}
