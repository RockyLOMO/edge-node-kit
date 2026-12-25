import { describe, expect, it } from 'vitest';
import { TASK_STATUS_TO_STAGE, isOpenTaskStage, type AuthoritativeTaskSource } from '../../../shared/service/service-contracts.ts';
import { openDb, type Db } from '../../src/db.ts';

const schemaSql = (db: Db, type: 'table' | 'index', name: string): string =>
  (db.raw.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) as { sql: string } | undefined)?.sql ?? '';
/** `CHECK (status IN ('a', 'b'))`、`WHERE status IN ('a', 'b')` 或 `WHERE status = 'a'` 里的状态 */
const statusList = (sql: string): string[] => {
  const m = /status (?:IN \(([^)]*)\)|= '(\w+)')/.exec(sql);
  if (!m) return [];
  return (m[1] ?? `'${m[2]}'`).split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
};
const openStatusesOf = (source: AuthoritativeTaskSource): string[] =>
  Object.entries(TASK_STATUS_TO_STAGE[source])
    .filter(([, stage]) => isOpenTaskStage(stage))
    .map(([status]) => status);

describe('59 生命周期：旧表状态 → 公共权威生命周期', () => {
  it('59 生命周期: 状态表与数据库 schema 逐项一致（CHECK 约束与「只允许一张未结」的唯一索引）', () => {
    const db = openDb(':memory:');
    try {
      expect(statusList(schemaSql(db, 'table', 'bus_work_tasks')).sort()).toEqual(Object.keys(TASK_STATUS_TO_STAGE.bus_work_tasks).sort());
      expect(statusList(schemaSql(db, 'table', 'bus_work_tasks')).sort()).toEqual(['completed', 'expired', 'issued']);
      expect(statusList(schemaSql(db, 'table', 'bus_rides')).sort()).toEqual(Object.keys(TASK_STATUS_TO_STAGE.bus_rides).sort());
      expect(statusList(schemaSql(db, 'table', 'bus_rides')).sort()).toEqual(['aboard', 'alighted', 'cancelled', 'paid', 'reserved']);
      // 每张表「未结」的状态集合 = 该表唯一索引认的「进行中」状态集合
      expect(statusList(schemaSql(db, 'index', 'service_work_tasks_one_active')).sort()).toEqual(openStatusesOf('service_work_tasks').sort());
      expect(statusList(schemaSql(db, 'index', 'bus_work_tasks_open')).sort()).toEqual(openStatusesOf('bus_work_tasks').sort());
      expect(statusList(schemaSql(db, 'index', 'bus_rides_active')).sort()).toEqual(openStatusesOf('bus_rides').sort());
      expect(openStatusesOf('service_work_tasks')).toEqual(['issued', 'servicing', 'ready_checkout']);
      expect(openStatusesOf('bus_work_tasks')).toEqual(['issued']);
      expect(openStatusesOf('bus_rides')).toEqual(['reserved', 'paid', 'aboard']);
      expect(openStatusesOf('market_work_tasks')).toEqual(['active']);
      expect(openStatusesOf('shop_operations')).toEqual(['started']);
    } finally {
      db.close();
    }
  });
});
