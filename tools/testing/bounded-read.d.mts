/** 一次读很多文件时限制同时打开的个数（实现见 bounded-read.mjs）。 */
export const DEFAULT_READ_CONCURRENCY: number;

/** 按顺序读一批文件：返回的内容与 paths 同序，同一时刻最多打开 limit 个；任何一个读失败整体拒绝。 */
export function readFilesBounded(paths: readonly string[], limit?: number, read?: (path: string) => Promise<Buffer>): Promise<Buffer[]>;
