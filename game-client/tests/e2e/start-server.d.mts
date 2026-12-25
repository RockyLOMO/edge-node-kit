import type { ChildProcess } from 'node:child_process';

export const repoRoot: string;
export const defaultDist: string;
/** 60 号 §6：动作实验室测试宿主的构建产物目录（game-client/dist-lab） */
export const defaultLabDist: string;
export const dataDirFor: (port: number) => string;
export function runRoot(): string;
/**
 * 给正式服务端用的静态根：有 game-client/dist-lab 时是 <runRoot>/static/（dist 顶层目录的链接 + 顶层文件的拷贝 + lab → dist-lab 的链接），
 * 否则就是 dist 本身。幂等。
 */
export function staticRootFor(dist?: string, labDist?: string, root?: string): string;
/** 拆掉 static/ 里的链接（只删链接本身）；cleanupRun 在删运行目录之前调用 */
export function removeStaticRootLinks(root?: string): void;
export function startServer(port: number, dist?: string, extraEnv?: Record<string, string>, stdio?: 'inherit' | 'ignore'): ChildProcess;
export function waitForServerPort(child: ChildProcess): Promise<number>;
export function killServer(port: number): Promise<boolean>;
export function prepareDataDir(port: number): string;
export function cleanupRun(): Promise<void>;
export function waitForHealth(port: number, timeoutMs?: number): Promise<void>;
