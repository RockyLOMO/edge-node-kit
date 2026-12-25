/**
 * 70 号 T8：时尚馆 fashion_jobs 在进店恢复 activeTasks 投影里的权威读取器。
 *
 * 复用 boutique/fashion.ts 的 activeFashionJob：同一 (user_id, character_id) 归属隔离、按服务器真实时钟清理并过滤过期
 * 与终态，只返回 issued / active / ready 的未结工单。这里只把权威工单投影成 59 公共生命周期输入，不写库、
 * 不复制任何状态转换或奖励逻辑；经济入口原样组合进 projectActiveTasksFor。
 */
import type { FashionJob } from '../../../shared/service/fashionWork.ts';
import type { ActiveTaskInput, ActiveTaskSources } from '../service/serviceLifecycle.ts';
import { activeFashionJob } from './fashion.ts';

/** 一条未结时尚馆工单 → 59 公共投影输入：工单号即投影工单号，岗位即业务 ID 与角色。 */
export function fashionJobTaskInput(job: FashionJob): ActiveTaskInput {
  return {
    taskId: job.jobId,
    venueId: 'boutique',
    serviceId: job.role,
    rawStatus: job.stage,
    roleId: job.role,
    customerId: job.customerId,
    issuedAtMs: job.issuedAtMs,
    expiresAtMs: job.expiresAtMs,
  };
}

/** 时尚馆这一张表在 activeTasks 传输里的读取器（economy.ts 把它和其余五张表的读取器一起交给 projectActiveTasksFor） */
export const BOUTIQUE_ACTIVE_TASK_SOURCES: ActiveTaskSources = {
  fashion_jobs: (db, userId, characterId, nowMs) => {
    const job = activeFashionJob(db.raw, userId, characterId, nowMs);
    return job ? [fashionJobTaskInput(job)] : [];
  },
};
