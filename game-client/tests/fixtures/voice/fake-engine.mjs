/**
 * 假的合成器（测试用）：不联网、不跑 TTS。把一段现成的短 mp3 当「成品」，每次在文件尾加三个字节的计数，
 * 这样每次合成的成品都不一样（能看出文件是不是真的被替换了）。约定见 scripts/voice-run.mjs 的文件头；
 * tests/unit/voiceRun.test.ts 通过环境变量 DREAMTOWN_VOICE_ENGINE 让 gen-voice.mjs 用它。
 *
 * 环境变量：
 *   FAKE_ENGINE_MP3          当成品用的那段 mp3（必填）
 *   FAKE_ENGINE_FAIL         这个片段 id 做失败
 *   FAKE_ENGINE_EXIT_AFTER   交回这么多段之后直接结束进程（模拟中途断掉：文件已经替换、账本还没写盘）
 *   FAKE_ENGINE_SLOW_MS      每段拖这么久（测两个进程抢同一套声音）
 *   FAKE_ENGINE_SHORT        给出的成品太短（大小不到 1500 字节）
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let counter = 0;

export async function makeVoice({ voice, entries, workDir, out }) {
  const finalDir = join(workDir, `${voice.id}-final`);
  mkdirSync(finalDir, { recursive: true });
  const base = readFileSync(process.env.FAKE_ENGINE_MP3);
  const slow = Number(process.env.FAKE_ENGINE_SLOW_MS ?? 0);
  for (const entry of entries) {
    if (process.env.FAKE_ENGINE_FAIL === entry.id) {
      out({ entry, error: new Error('假的合成器做不了这一段') });
      continue;
    }
    if (process.env.FAKE_ENGINE_EXIT_AFTER && counter >= Number(process.env.FAKE_ENGINE_EXIT_AFTER)) process.exit(9);
    const file = join(finalDir, `${entry.id}.mp3`);
    counter += 1;
    const stamp = Buffer.from([counter % 256, process.pid % 256, Date.now() % 256]);
    writeFileSync(file, process.env.FAKE_ENGINE_SHORT ? stamp : Buffer.concat([base, stamp]));
    if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
    out({ entry, file, duration: 0.5 });
  }
  return counter;
}
