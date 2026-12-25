// 48 号：一次读很多文件时同时打开的个数有上限（Windows 上一个进程最多同时打开 8192 个文件）。
// 2026-12-11 主声音到 8248 段之后，端到端的声音包用 Promise.all(readFile) 把它们全部同时打开，
// Playwright 的 worker 进程报 EMFILE，整套端到端逐条超时。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_READ_CONCURRENCY, readFilesBounded } from '../bounded-read.mjs';
import { discard } from './support/discard.mjs';

/** 每个用例自己的临时目录（名字取短，用完就删） */
function scratch() {
  const dir = join(tmpdir(), `br${process.pid}${Date.now().toString(36).slice(-5)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('readFilesBounded：内容与路径同序，同一时刻打开的文件不超过 limit', async () => {
  const paths = Array.from({ length: 200 }, (_, i) => `f${i}.bin`);
  let inFlight = 0;
  let peak = 0;
  const bodies = await readFilesBounded(paths, 7, async (path) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight -= 1;
    return Buffer.from(path);
  });
  assert.equal(bodies.length, paths.length);
  for (const [index, path] of paths.entries()) assert.equal(bodies[index].toString(), path);
  assert.ok(peak <= 7, `同时打开了 ${peak} 个`);
  assert.ok(peak > 1, 'limit 大于 1 时应该并行读');
});

test('readFilesBounded：真实文件读回来的内容逐个相同；空列表、limit 大于文件数都成立', async () => {
  const dir = scratch();
  try {
    const paths = Array.from({ length: 300 }, (_, i) => join(dir, `${i}.txt`));
    paths.forEach((path, i) => writeFileSync(path, `clip ${i}`));
    const bodies = await readFilesBounded(paths, 16);
    assert.equal(bodies.length, 300);
    bodies.forEach((body, i) => assert.equal(body.toString(), `clip ${i}`));
    assert.deepEqual(await readFilesBounded([], DEFAULT_READ_CONCURRENCY), []);
    assert.equal((await readFilesBounded(paths.slice(0, 3), 50))[2].toString(), 'clip 2');
  } finally {
    discard(dir);
  }
});

test('readFilesBounded：有一个读失败就整体拒绝，并且不再开始新的读取；limit 不是正整数直接报错', async () => {
  const paths = Array.from({ length: 100 }, (_, i) => `f${i}.bin`);
  let issued = 0;
  await assert.rejects(
    readFilesBounded(paths, 5, async (path) => {
      issued += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (path === 'f0.bin') throw new Error('disk on fire');
      return Buffer.alloc(0);
    }),
    /disk on fire/,
  );
  // 失败之后：已经在读的那几条走完，队列里剩下的不再开始
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(issued < 100, `失败后还读了 ${issued} 个`);
  await assert.rejects(readFilesBounded(paths, 0), RangeError);
  await assert.rejects(readFilesBounded(paths, 2.5), RangeError);
  // 默认读取器就是 readFile：不存在的文件报 ENOENT
  await assert.rejects(readFilesBounded([join(tmpdir(), 'no-such-file-br48.bin')], 2), /ENOENT/);
});
