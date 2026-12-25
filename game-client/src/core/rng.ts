export { hashSeed, Rng } from '../../../shared/rng';

/** 生成运行时用的不重复 id（任务实例、照片等） */
export function makeId(prefix: string, now = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${now.toString(36)}_${rand}`;
}

export function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}
