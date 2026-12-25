/**
 * 语音文件的入库、恢复、加锁（scripts/voice-store.mjs）。gen-voice.mjs 把一段音频合成好、核对过之后交到这里入库。
 *
 * 一段音频入库（stage）的顺序，任何一步断掉都不会把旧音频记成新签名、也不会丢掉原来的文件：
 *   1. 目标位置已有文件的话，先拷一份到 .cache/voice-backup/；
 *   2. 把「即将替换哪一段、新文件的 SHA-256、新记录」写进待办日志（.cache/voice-journal/<声音>.json，原子写）；
 *   3. 把合成好的文件从同一块磁盘的临时目录改名到目标位置（改名是原子的；Windows 上替换失败就是失败，原文件不动）；
 *   4. 记录记到内存里的账本，每做完一批再写盘（voice-ledger/<声音>.json，原子写），然后清掉日志和备份。
 * 中途断掉后，下一次运行先核对日志里的每一条（open 时的恢复）：
 *   - 目标文件的 SHA-256 就是新文件的 → 替换已经发生、账本还没记：把记录补进账本；
 *   - 不是 → 替换没有发生：旧文件还在，账本不动；旧文件要是也不见了，用备份还原。
 * 日志只放在 .cache 里（机器重装会丢）。丢了也不会出错：换了却没记账的文件会被判成「损坏」，下一次增量重新生成。
 *
 * 同一套声音同时只允许一个生成进程（.cache/voice-locks/<声音>.lock）。锁的持有者已经退出时（上次中途崩溃）自动接管。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptyLedger, LedgerError, loadLedger, RECORD, sha256File, writeFileAtomic, writeLedger } from './voice-ledger.mjs';

const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * cacheDir：锁、日志、备份都放这里（game-client/.cache/，已加进 .gitignore）；ledgerDir：账本（game-client/voice-ledger/，入库）；
 * voiceRoot：声音包的根目录（game-client/public/assets/audio/voice/）。
 * 测试里换掉这几个目录，再用假的 pid / isAlive 就能在临时目录里演练各种中断。
 */
export function createVoiceStore({ cacheDir, ledgerDir, voiceRoot, pid = process.pid, isAlive = processAlive }) {
  const lockDir = join(cacheDir, 'voice-locks');
  const journalDir = join(cacheDir, 'voice-journal');
  const backupDir = (voiceId) => join(cacheDir, 'voice-backup', voiceId);
  const file = {
    lock: (voiceId) => join(lockDir, `${voiceId}.lock`),
    journal: (voiceId) => join(journalDir, `${voiceId}.json`),
    ledger: (voiceId) => join(ledgerDir, `${voiceId}.json`),
    clip: (voiceId, clipId) => join(voiceRoot, voiceId, `${clipId}.mp3`),
    voice: (voiceId) => join(voiceRoot, voiceId),
  };
  /** 读 JSON；文件不存在或读不出来都是 null（只用来读 .cache 里的临时文件） */
  const readJson = (path) => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return null;
    }
  };
  /** 一套声音目录里的全部片段 id（只要 .mp3），排序 */
  const voiceFiles = (voiceId) => {
    const folder = file.voice(voiceId);
    return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('.mp3')).map((name) => name.slice(0, -4)).sort() : [];
  };

  const lock = (voiceId) => {
    const path = file.lock(voiceId);
    mkdirSync(lockDir, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        writeFileSync(path, JSON.stringify({ pid, at: new Date().toISOString() }), { flag: 'wx' });
        return () => rmSync(path, { force: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const holder = readJson(path);
        if (holder?.pid && holder.pid !== pid && isAlive(holder.pid)) {
          throw new Error(`另一个生成进程正在处理声音 ${voiceId}（pid ${holder.pid}，${holder.at} 开始）。等它做完再来；确认它已经退出的话，删掉 ${path} 就行。`);
        }
        // 持有者已经退出（上次中途断掉留下的锁）：接管
        rmSync(path, { force: true });
      }
    }
    throw new Error(`拿不到声音 ${voiceId} 的锁（${path}）。`);
  };

  /**
   * 打开一套声音：加锁 → 读账本 → 核对上次没做完的替换。返回的会话用完要 close()（会补写账本、释放锁）。
   * voice 目录里有音频、账本却没有（或读不出来）、日志里也找不到它们的记录时拒绝继续：来源查不明的音频不能当成新的。
   * freshLedger：明确放弃旧账本（--new-ledger），已有文件按「未验证」处理。
   */
  const open = (voiceId, voice, { freshLedger = false, log = () => {} } = {}) => {
    const unlock = lock(voiceId);
    try {
      mkdirSync(journalDir, { recursive: true });
      const ledgerFile = file.ledger(voiceId);
      let ledger;
      let missing = false;
      let problem = `生成账本 voice-ledger/${voiceId}.json 不存在。`;
      if (freshLedger) ledger = emptyLedger(voice);
      else {
        try {
          ledger = loadLedger(ledgerFile, `生成账本 voice-ledger/${voiceId}.json`);
        } catch (error) {
          if (error.code !== 'missing') throw error;
          ledger = emptyLedger(voice);
          missing = true;
          problem = error.message;
        }
      }
      if (freshLedger && voiceFiles(voiceId).length) log(`  ${voiceId}：旧账本作废，${voiceFiles(voiceId).length} 个已有文件按「未验证」处理。`);
      // 上次断在「替换」和「记账」之间的片段
      const journalFile = file.journal(voiceId);
      const pending = readJson(journalFile);
      if (pending === null && existsSync(journalFile)) log(`  ${voiceId}：待办日志读不出来（${journalFile}），按没有待办处理。`);
      const recovered = { forward: 0, back: 0 };
      for (const entry of Array.isArray(pending) ? pending : []) {
        if (!entry?.clipId || typeof entry.target !== 'string' || !Array.isArray(entry.record) || entry.record.length !== 7) continue;
        const current = existsSync(entry.target) ? sha256File(entry.target) : null;
        if (current && current === entry.record[RECORD.audioSha]) {
          // 替换已经发生、账本还没记：补记
          ledger.clips[entry.clipId] = entry.record;
          recovered.forward += 1;
        } else {
          // 替换没有发生：旧文件原样。旧文件不见了或和账本对不上，用备份还原
          const expected = ledger.clips[entry.clipId]?.[RECORD.audioSha];
          if (entry.backup && existsSync(entry.backup) && (!current || (expected && current !== expected))) copyFileSync(entry.backup, entry.target);
          recovered.back += 1;
        }
        if (entry.staged) rmSync(entry.staged, { force: true });
      }
      const journal = [];
      let dirty = recovered.forward > 0;
      // 账本不在了（从来没写过，或者丢了）：目录里还有日志里也找不到记录的音频，就不能继续
      if (missing) {
        const unknown = voiceFiles(voiceId).filter((clipId) => !ledger.clips[clipId]);
        if (unknown.length) {
          throw new LedgerError(
            `${problem}声音 ${voiceId} 有 ${unknown.length} 个音频文件在账本里没有记录，没法证明它们是怎么来的。` +
            '先用 git 恢复账本；确实恢复不了、打算整套重新生成的话加 --new-ledger（旧账本作废，已有文件按「未验证」处理，要用 --force 才会重做）。',
            'missing',
          );
        }
      }
      const saveJournal = () => writeFileAtomic(journalFile, JSON.stringify(journal), pid);
      const session = {
        voiceId,
        ledger,
        recovered,
        /** 把合成好、核对过的文件入库（见文件头的四步）。替换失败时旧文件不动、账本不动 */
        stage({ clipId, staged, record, generation, params }) {
          const target = file.clip(voiceId, clipId);
          const entry = { clipId, target, staged, backup: null, record };
          if (existsSync(target)) {
            mkdirSync(backupDir(voiceId), { recursive: true });
            entry.backup = join(backupDir(voiceId), `${clipId}.mp3`);
            copyFileSync(target, entry.backup);
          }
          journal.push(entry);
          saveJournal();
          try {
            mkdirSync(join(target, '..'), { recursive: true });
            renameSync(staged, target);
          } catch (error) {
            journal.pop();
            saveJournal();
            if (entry.backup) rmSync(entry.backup, { force: true });
            throw new Error(`替换 ${voiceId}/${clipId}.mp3 没有成功，原来的文件没有动：${String(error.message).split('\n')[0]}`);
          }
          ledger.clips[clipId] = record;
          if (generation && !ledger.generations[generation]) ledger.generations[generation] = params;
          dirty = true;
        },
        /** 删除片段文件并去掉账本里的记录。调用方负责先确认：这是唯一会删文件的操作 */
        remove(clipIds) {
          for (const clipId of clipIds) {
            rmSync(file.clip(voiceId, clipId), { force: true });
            delete ledger.clips[clipId];
          }
          dirty = true;
        },
        /** 账本写盘 → 清日志 → 删备份。顺序不能反：日志还在，替换过的片段就还能找回记录 */
        flush() {
          if (dirty) {
            mkdirSync(ledgerDir, { recursive: true });
            writeLedger(ledgerFile, ledger, pid);
            dirty = false;
          }
          if (journal.length) {
            writeFileAtomic(journalFile, '[]', pid);
            for (const entry of journal) if (entry.backup) rmSync(entry.backup, { force: true });
            journal.length = 0;
          }
        },
        close() {
          try {
            session.flush();
          } finally {
            unlock();
          }
        },
      };
      if (recovered.forward + recovered.back) {
        session.flush();
        log(`  ${voiceId}：上次中断时有 ${recovered.forward + recovered.back} 段替换到一半，已核对：补记账本 ${recovered.forward} 段，保持原样 ${recovered.back} 段。`);
      } else {
        // 没有待办：日志写成空的（内容一样就不写，一次没有任何变化的运行不会动任何文件）
        writeFileAtomic(journalFile, '[]', pid);
      }
      return session;
    } catch (error) {
      unlock();
      throw error;
    }
  };

  /** 这套声音目录里不在语音目录中的文件（孤儿）。默认只报告，不删 */
  const orphans = (voiceId, catalogIds) => voiceFiles(voiceId).filter((clipId) => !catalogIds.has(clipId));

  return { file, open, orphans, voiceFiles };
}
