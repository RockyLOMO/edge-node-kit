export const LOOPBACK_HOSTS: readonly string[];

/** 就地修改 env（默认是当前进程的环境变量），返回合并后的值 */
export function withLoopbackNoProxy(env?: Record<string, string | undefined>): string;
