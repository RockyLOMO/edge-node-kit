/**
 * SQLite（Node 内置 node:sqlite）：打开、设置、WAL、版本迁移和事务。
 * 单进程、短事务；密码哈希和 JSON 编码都不在事务里做。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FASHION_SCHEMA } from './boutique/fashion.ts';

/** 每个迁移只追加不改；版本号写进 PRAGMA user_version */
const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username_normalized TEXT NOT NULL UNIQUE,
  username_display TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  session_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  remember INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE takeovers (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE saves (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  server_revision INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  content_version TEXT NOT NULL,
  save_json TEXT,
  summary_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (user_id, character_id)
);
CREATE TABLE save_backups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  server_revision INTEGER NOT NULL,
  reason TEXT NOT NULL,
  save_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX save_backups_owner ON save_backups(user_id, character_id, created_at);
CREATE TABLE save_requests (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  result_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, request_id)
);
CREATE INDEX save_requests_expiry ON save_requests(expires_at);
CREATE TABLE photos (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, sha256)
);
CREATE TABLE photo_refs (
  user_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  ref_kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, sha256, ref_kind, ref_id)
);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE economy_operations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT NOT NULL,
  server_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, command_id)
);
CREATE INDEX economy_operations_owner ON economy_operations(user_id, character_id, created_at DESC);

CREATE TABLE economy_claimed_events (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, event_id)
);

CREATE TABLE bank_deposits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE,
  principal INTEGER NOT NULL,
  opened_at INTEGER NOT NULL,
  last_accrued_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  redeemed_at INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX bank_deposits_owner ON bank_deposits(user_id, character_id, status, opened_at DESC);

CREATE TABLE bank_interest_ledger (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  fractional_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id)
);

CREATE TABLE phone_messages (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_version INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  guide_step_key TEXT,
  day_key TEXT,
  params_json TEXT NOT NULL,
  en_text TEXT NOT NULL,
  zh_text TEXT NOT NULL,
  claim_total_json TEXT,
  claim_remaining_json TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT,
  claimed_at TEXT
);
CREATE INDEX phone_messages_inbox ON phone_messages(user_id, character_id, seq DESC);
CREATE INDEX phone_messages_thread ON phone_messages(user_id, character_id, sender_id, seq DESC);
CREATE UNIQUE INDEX phone_messages_daily_uniq ON phone_messages(user_id, character_id, day_key) WHERE day_key IS NOT NULL;
CREATE UNIQUE INDEX phone_messages_guide_uniq ON phone_messages(user_id, character_id, guide_step_key) WHERE guide_step_key IS NOT NULL;
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE market_work_tasks (
  task_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  job_kind TEXT NOT NULL,
  difficulty_tier INTEGER NOT NULL,
  targets_json TEXT NOT NULL,
  reward_amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  expires_at TEXT NOT NULL
);
CREATE INDEX market_work_tasks_owner ON market_work_tasks(user_id, character_id, status, created_at DESC);
`,
  },
  {
    version: 4,
    // 41 号：营业时间内进店的来访记录（每角色每店一条）；离店即删。打烊后只放行仍在店里的人
    sql: `
CREATE TABLE shop_visits (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  entered_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, character_id, map_id)
);
`,
  },
  {
    version: 5,
    // 41 号：营业时间内开始过一笔业务的时间（借车 / 取号 / 接工单）。打烊后只有「已开始且未办完」的业务能继续
    sql: `
ALTER TABLE shop_visits ADD COLUMN started_at INTEGER;
`,
  },
  {
    version: 6,
    // 43 号 §3 / §11.5：店铺业务记录。每一笔有服务端确认的开始（借车 / 接工单 / 取号），
    // 办完或取消都记在这里；打烊后只有「进行中、且类型对得上」的业务才能继续办。
    // 只追加：历史迁移不改；shop_visits.started_at 保留但不再作为授权依据。
    sql: `
CREATE TABLE shop_operations (
  operation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  business TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  server_revision INTEGER NOT NULL,
  start_command_id TEXT NOT NULL,
  finish_command_id TEXT
);
CREATE INDEX shop_operations_active ON shop_operations(user_id, character_id, shop_id, status);
CREATE INDEX shop_operations_finished ON shop_operations(status, ended_at);
`,
  },
  {
    version: 7,
    // 短信里和居民聊天的会话映射：一个角色的一位居民对应家庭中枢里的一个 chatId。
    // 只存编号，不存聊天内容（内容在上游）；角色删除时由 chat.ts 清掉并尽力通知上游删除。
    sql: `
CREATE TABLE phone_chats (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  npc_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, npc_id)
);
`,
  },
  {
    version: 8,
    // 48 号：公交次数卡、乘车记录与工作任务（服务端权威；云存档只投影，老存档没有卡 = 没有这一行）。
    // 票卡余额、乘车状态、退款标记和任务都在这里，不放进可被客户端 PUT 覆盖的存档 JSON。
    sql: `
CREATE TABLE bus_cards (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  card_id TEXT NOT NULL UNIQUE,
  rides INTEGER NOT NULL CHECK (rides >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id)
);
CREATE TABLE bus_rides (
  ride_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  bus_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  from_stop TEXT NOT NULL,
  to_stop TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'paid', 'aboard', 'alighted', 'cancelled')),
  payment_mode TEXT CHECK (payment_mode IS NULL OR payment_mode IN ('cash', 'card')),
  paid_amount INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  refunded INTEGER NOT NULL DEFAULT 0 CHECK (refunded IN (0, 1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  paid_at INTEGER,
  aboard_at INTEGER,
  ended_at INTEGER
);
-- 一人同时最多 1 个进行中的乘车；一个角色最多 1 张没交回的工作任务
CREATE UNIQUE INDEX bus_rides_active ON bus_rides(user_id, character_id) WHERE status IN ('reserved', 'paid', 'aboard');
CREATE INDEX bus_rides_owner ON bus_rides(user_id, character_id, created_at DESC);
CREATE TABLE bus_work_tasks (
  task_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  job TEXT NOT NULL CHECK (job IN ('clerk', 'driver')),
  task_key TEXT NOT NULL,
  route_id TEXT,
  bus_id TEXT,
  wage INTEGER NOT NULL CHECK (wage >= 0),
  status TEXT NOT NULL CHECK (status IN ('issued', 'completed', 'expired')),
  shift_key TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  completed_at INTEGER,
  result_json TEXT
);
CREATE UNIQUE INDEX bus_work_tasks_open ON bus_work_tasks(user_id, character_id) WHERE status = 'issued';
CREATE INDEX bus_work_tasks_shift ON bus_work_tasks(user_id, character_id, job, shift_key);
-- 售票任务按 C01→C05 轮流派给每位角色（每班最多 3 单），所以记一个循环序号
CREATE TABLE bus_work_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  clerk_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id)
);
`,
  },
  {
    version: 9,
    // 按角色互踢与多设备登录管理：同一账号允许多个设备会话同时在线，按角色占锁与接管，支持设备列表查看与按设备注销
    sql: `
ALTER TABLE sessions ADD COLUMN device_id TEXT;
UPDATE sessions SET device_id = 'dev_' || substr(token_hash, 1, 16) WHERE device_id IS NULL;
CREATE UNIQUE INDEX sessions_device_id ON sessions(device_id);
ALTER TABLE sessions ADD COLUMN device_label TEXT NOT NULL DEFAULT '';

CREATE TABLE character_sessions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  session_token_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id)
);
CREATE INDEX character_sessions_token ON character_sessions(session_token_hash);

CREATE TABLE character_kicks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  session_token_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  kicked_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, session_token_hash)
);
`,
  },
  {
    version: 10,
    // 50 号 §7–§8：天气仙女的祈愿（权威次数、进行中的那一条、命令回执）和户外环境记录（每角色每城市一行）。
    // 都不在可被客户端 PUT 覆盖的存档 JSON 里；角色删除时由 weatherWorld.forgetCharacter 清掉。
    sql: `
CREATE TABLE weather_wish_days (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (user_id, character_id, day_key)
);
CREATE TABLE weather_wishes (
  wish_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  phenomenon TEXT NOT NULL CHECK (phenomenon IN ('clear', 'cloudy', 'rain', 'snow', 'fog')),
  intensity INTEGER NOT NULL CHECK (intensity BETWEEN 0 AND 3),
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER,
  start_command_id TEXT NOT NULL,
  end_command_id TEXT
);
-- 一个角色同时最多一条没结束的祈愿
CREATE UNIQUE INDEX weather_wishes_open ON weather_wishes(user_id, character_id) WHERE ended_at IS NULL;
CREATE TABLE weather_wish_receipts (
  command_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX weather_wish_receipts_owner ON weather_wish_receipts(user_id, character_id, created_at);
CREATE TABLE weather_environments (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  city_key TEXT NOT NULL,
  snow REAL NOT NULL CHECK (snow BETWEEN 0 AND 100),
  wet REAL NOT NULL CHECK (wet BETWEEN 0 AND 100),
  puddle REAL NOT NULL CHECK (puddle BETWEEN 0 AND 100),
  updated_at INTEGER NOT NULL,
  condition_json TEXT,
  temperature_c REAL,
  PRIMARY KEY (user_id, character_id, city_key)
);
`,
  },
  {
    version: 11,
    sql: `
-- 52 号 §7：公共服务型打工工单（美容院三岗位等，一角色一店同时最多一张活动工单）
CREATE TABLE service_work_tasks (
  task_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  shop TEXT NOT NULL,
  role TEXT NOT NULL,
  npc_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  command_id TEXT
);
CREATE INDEX service_work_tasks_owner ON service_work_tasks(user_id, character_id, shop, status, created_at DESC);
CREATE UNIQUE INDEX service_work_tasks_one_active ON service_work_tasks(user_id, character_id, shop) WHERE status IN ('issued', 'servicing', 'ready_checkout');
`,
  },
  {
    version: 12,
    sql: `
CREATE TABLE gm_clock_state (
  scope_key TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision > 0),
  mode TEXT NOT NULL CHECK (mode IN ('inherit', 'run', 'fixed')),
  anchor_real_ms INTEGER,
  anchor_world_ms INTEGER,
  expires_real_ms INTEGER,
  updated_by TEXT NOT NULL,
  CHECK ((mode = 'inherit' AND anchor_real_ms IS NULL AND anchor_world_ms IS NULL AND expires_real_ms IS NULL) OR
         (mode <> 'inherit' AND anchor_real_ms IS NOT NULL AND anchor_world_ms IS NOT NULL AND expires_real_ms > anchor_real_ms))
);
CREATE TABLE game_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  values_json TEXT NOT NULL,
  venue_revisions_json TEXT NOT NULL,
  driver_revision INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  updated_real_ms INTEGER NOT NULL
);
CREATE TABLE gm_audit (
  id INTEGER PRIMARY KEY,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('clock','settings')),
  scope_key TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  committed_real_ms INTEGER NOT NULL,
  UNIQUE (actor_id, request_id)
);
CREATE INDEX gm_audit_actor ON gm_audit(actor_id, id DESC);
CREATE INDEX gm_audit_scope ON gm_audit(kind, scope_key, id DESC);
ALTER TABLE shop_visits ADD COLUMN clock_scope TEXT;
ALTER TABLE shop_visits ADD COLUMN clock_revision INTEGER;
ALTER TABLE shop_visits ADD COLUMN entered_world_at INTEGER;
ALTER TABLE shop_visits ADD COLUMN hours_revision INTEGER;
CREATE TABLE gm_write_budget (
  actor_id TEXT PRIMARY KEY,
  samples_json TEXT NOT NULL
);
CREATE TABLE gm_driver_shift_closures (
  scope_key TEXT NOT NULL,
  shift_date TEXT NOT NULL,
  PRIMARY KEY (scope_key, shift_date)
);
CREATE TABLE bus_driver_shift_closures (
  user_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  shift_date TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, shift_date)
);
`,
  },
  {
    version: 13,
    // 69 号 §10：服务端唯一存档、按域投影、标签页写入代次、逐项动作回执、切图准备票据与取消标记。
    sql: `
CREATE TABLE character_heads (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  data_epoch INTEGER NOT NULL CHECK (data_epoch >= 1),
  writer_epoch INTEGER NOT NULL DEFAULT 0 CHECK (writer_epoch >= 0),
  writer_session_id TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id)
);
CREATE INDEX character_heads_writer ON character_heads(user_id, character_id, writer_session_id);

CREATE TABLE character_writer_sessions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL CHECK (writer_epoch >= 0),
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  closed_at TEXT,
  PRIMARY KEY (user_id, character_id, session_id)
);

CREATE TABLE character_domains (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  domain_key TEXT NOT NULL,
  map_id TEXT NOT NULL,
  format_version INTEGER NOT NULL,
  domain_version INTEGER NOT NULL DEFAULT 1 CHECK (domain_version >= 0),
  content_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  last_changed_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, domain_key, map_id)
);
CREATE INDEX character_domains_version ON character_domains(user_id, character_id, last_changed_version);

CREATE TABLE action_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  data_epoch INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  map_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied', 'rejected')),
  reason TEXT,
  result_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, data_epoch, op_id)
);
CREATE INDEX action_receipts_created ON action_receipts(created_at);
CREATE INDEX action_receipts_batch ON action_receipts(user_id, character_id, data_epoch, batch_id);

CREATE TABLE action_cancellations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('action', 'transition', 'business')),
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, receipt_id)
);

CREATE TABLE character_transitions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  transition_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied', 'rejected')),
  reason TEXT,
  from_map TEXT NOT NULL,
  to_map TEXT NOT NULL,
  portal_id TEXT NOT NULL,
  result_version INTEGER,
  data_epoch INTEGER,
  result_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, character_id, transition_id)
);
CREATE INDEX character_transitions_created ON character_transitions(created_at);

CREATE TABLE map_prep_tickets (
  ticket_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_transition_id TEXT
);
CREATE INDEX map_prep_tickets_owner ON map_prep_tickets(user_id, character_id, map_id, expires_at);

CREATE TABLE domain_migrations (
  user_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  domain_key TEXT NOT NULL,
  map_id TEXT NOT NULL,
  from_version INTEGER NOT NULL,
  to_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT,
  PRIMARY KEY (user_id, character_id, domain_key, map_id, to_version)
);
`,
  },
  {
    version: 14,
    // 70 号 §6–§7：时尚馆权威作品（fashion_pieces）与工单（fashion_jobs）。
    // 结构只在本域 game-server/src/boutique/fashion.ts 维护一份；普通存档 PUT / 旧快照恢复不写这些表。
    sql: FASHION_SCHEMA,
  },
  {
    version: 15,
    // 角色写入会话记录所属设备信息，结合活跃时间窗区分同设备多标签页、非活跃会话与跨设备实时占用
    sql: `
ALTER TABLE character_writer_sessions ADD COLUMN device_id TEXT;
ALTER TABLE character_writer_sessions ADD COLUMN device_label TEXT;
CREATE INDEX character_writer_sessions_device ON character_writer_sessions(device_id) WHERE active = 1;
`,
  },
];

export const LATEST_DB_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export interface Db {
  readonly raw: DatabaseSync;
  /** 当前迁移版本 */
  readonly version: number;
  /** 事务：最外层 BEGIN IMMEDIATE，嵌套时用 SAVEPOINT；抛错整体回滚 */
  tx<T>(fn: () => T): T;
  close(): void;
}

export function migrate(raw: DatabaseSync): number {
  let current = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    raw.exec('BEGIN');
    try {
      raw.exec(m.sql);
      raw.exec(`PRAGMA user_version = ${m.version}`);
      raw.exec('COMMIT');
    } catch (e) {
      try {
        raw.exec('ROLLBACK');
      } catch {
        /* 事务已经结束 */
      }
      throw e;
    }
    current = m.version;
  }
  return current;
}

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  // WAL：读写互不阻塞；外键约束；拿不到锁时最多等 5 秒
  if (file !== ':memory:') raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA busy_timeout = 5000');
  const version = migrate(raw);
  let depth = 0;
  return {
    raw,
    version,
    tx<T>(fn: () => T): T {
      const savepoint = `sp_${depth}`;
      raw.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
      depth += 1;
      try {
        const result = fn();
        raw.exec(depth === 1 ? 'COMMIT' : `RELEASE ${savepoint}`);
        return result;
      } catch (e) {
        try {
          raw.exec(depth === 1 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}`);
          if (depth > 1) raw.exec(`RELEASE ${savepoint}`);
        } catch {
          /* 事务已经结束 */
        }
        throw e;
      } finally {
        depth -= 1;
      }
    },
    close(): void {
      raw.close();
    },
  };
}
