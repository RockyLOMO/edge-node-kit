/**
 * 服务端随机入口：统一复用 shared/rng.ts 的 FNV-1a 种子与 mulberry32 实现，
 * 保持活动证据重算、任务参数、花束规律和奖励金额派生的随机序列不变。
 */
export { hashSeed, Rng } from '../../../../shared/rng.ts';
