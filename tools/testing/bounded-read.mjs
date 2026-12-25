// 一次读很多文件时限制「同时打开」的个数（端到端的声音包 fast-voice-pack.ts 在用）。
import { readFile } from 'node:fs/promises';

/** 默认同时打开的文件数：给 trace、日志、数据库连接等留足余量（Windows 上一个进程最多同时打开 8192 个） */
export const DEFAULT_READ_CONCURRENCY = 64;

/**
 * 按顺序读一批文件，返回的内容与 paths 同序；同一时刻最多有 limit 个文件被打开发。
 *
 * 不能写 `Promise.all(paths.map(readFile))`：libuv 的工作队列是先进先出，几千个 open 会先全部执行完，
 * 每个文件都开着在队列里等自己的 read——文件数一多，同时打开的就是全部文件。Windows 上一个进程最多同时打开
 * 8192 个文件：2026-12-11 主声音到 8248 段之后，Playwright 的 worker 进程在这里报 EMFILE，
 * 每个浏览器调用都卡住，整套端到端逐条超时。
 *
 * read 可以注入（自测用），默认 readFile；任何一个读失败整体拒绝，并且不再开始新的读取。
 */
export async function readFilesBounded(paths, limit = DEFAULT_READ_CONCURRENCY, read = readFile) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`limit must be a positive integer: ${limit}`);
  const bodies = new Array(paths.length);
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (!failed && next < paths.length) {
      const index = next;
      next += 1;
      try {
        bodies[index] = await read(paths[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, lane));
  return bodies;
}
