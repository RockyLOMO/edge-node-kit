/**
 * 入库、恢复、加锁（scripts/voice-store.mjs + scripts/voice-ledger.mjs）在临时目录里的演练：
 * 替换失败、替换之后断掉、账本写不进去、两个进程抢同一套声音、账本缺失或损坏。
 * 用假的 pid / isAlive 模拟「上次的进程还在不在」，不真的开进程，也不碰真实的声包。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error 脚本没有类型声明
import { emptyLedger, expectedOf, fileState, LedgerError, loadLedger, RECORD, statusOf, writeFileAtomic } from '../../../scripts/voice-ledger.mjs';
// @ts-expect-error 脚本没有类型声明
import { createVoiceStore } from '../../../scripts/voice-store.mjs';

type World = ReturnType<typeof world>;
type Entry = { id: string; text: string; category: string; tier: number; kind: string };
const temp: string[] = [];
const voice = { id: 'test' };
const GENERATION = 'aaaa1111';
const PARAMS = { engine: 'edge' };
const entry = (id: string, text = `Text ${id}.`): Entry => ({ id, text, category: 'x', tier: 1, kind: 'sentence' });

afterAll(() => {
  for (const root of temp) rmSync(root, { recursive: true, force: true });
});

/** 一个临时世界：.cache、voice-ledger、voice 三个目录；alive 是「还活着」的进程号 */
function world(alive: number[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'dreamtown-store-'));
  temp.push(root);
  const paths = { cacheDir: join(root, '.cache'), ledgerDir: join(root, 'voice-ledger'), voiceRoot: join(root, 'voice') };
  mkdirSync(paths.voiceRoot, { recursive: true });
  const living = new Set(alive);
  const messages: string[] = [];
  const store = (pid: number) => createVoiceStore({ ...paths, pid, isAlive: (id: number) => living.has(id) });
  const open = (pid: number, options: Record<string, unknown> = {}) => store(pid).open('test', voice, { log: (line: string) => messages.push(line), ...options });
  return {
    root, paths, alive: living, messages, open,
    target: (clipId: string) => join(paths.voiceRoot, 'test', `${clipId}.mp3`),
    ledgerFile: join(paths.ledgerDir, 'test.json'),
    journalFile: join(paths.cacheDir, 'voice-journal', 'test.json'),
    locks: () => (existsSync(join(paths.cacheDir, 'voice-locks')) ? readdirSync(join(paths.cacheDir, 'voice-locks')) : []),
  };
}
const exists = (file: string) => existsSync(file);
/** 一段「合成好的成品」：2000 字节，每个字节都是 mark */
const audio = (file: string, mark: number) => {
  writeFileSync(file, Buffer.alloc(2000, mark));
  return file;
};
const recordFor = (e: Entry, file: string) => ['generated', expectedOf(e).textSha, fileState(file).sha256, fileState(file).bytes, 0.5, expectedOf(e).textFnv, GENERATION];
/** 把一段成品入库：内容是 mark，文本是「Text <片段 id>.」 */
const put = (w: World, session: { stage: (input: unknown) => void }, clipId: string, mark: number) => {
  const e = entry(clipId);
  const file = audio(join(w.root, `staged-${clipId}-${mark}.mp3`), mark);
  session.stage({ clipId, staged: file, record: recordFor(e, file), generation: GENERATION, params: PARAMS });
  return e;
};
const journalOf = (w: World) => JSON.parse(readFileSync(w.journalFile, 'utf8'));

describe('生成账本：记录、状态、原子写', () => {
  it('一个片段的五种状态', () => {
    const w = world();
    const e = entry('a');
    const expected = expectedOf(e);
    const file = audio(join(w.root, 'status.mp3'), 7);
    const fact = fileState(file);
    const record = recordFor(e, file);
    const withField = (index: number, value: unknown) => record.map((item, at) => (at === index ? value : item));
    expect(statusOf(undefined, null, expected, GENERATION)).toBe('missing');
    expect(statusOf(undefined, fact, expected, GENERATION)).toBe('unverified');
    expect(statusOf(withField(RECORD.provenance, 'unknown-source'), fact, expected, GENERATION)).toBe('unverified');
    expect(statusOf(withField(RECORD.audioSha, 'f'.repeat(64)), fact, expected, GENERATION)).toBe('corrupt');
    expect(statusOf(withField(RECORD.bytes, 1), fact, expected, GENERATION)).toBe('corrupt');
    expect(statusOf(withField(RECORD.textSha, '0'.repeat(64)), fact, expected, GENERATION)).toBe('stale');
    expect(statusOf(withField(RECORD.generation, 'bbbb2222'), fact, expected, GENERATION)).toBe('stale');
    expect(statusOf(record, fact, expected, GENERATION)).toBe('ready');
    // 认可的签名可以有好几代（maisie 从 Edge 换到 Azure 官方接口之后，保留 Edge 时代那一版给旧片段）：在名单里就不算过期
    const generations = [GENERATION, 'aaaa1111'];
    expect(statusOf(record, fact, expected, generations)).toBe('ready');
    expect(statusOf(withField(RECORD.generation, 'aaaa1111'), fact, expected, generations)).toBe('ready');
    expect(statusOf(withField(RECORD.generation, 'bbbb2222'), fact, expected, generations)).toBe('stale');
  });

  it('期望的指纹保留大小写和标点：It is 1 10. / It is 1:10. / it is 1 10. 是三种不同的合成输入', () => {
    const sha = (text: string) => expectedOf(entry('x', text)).textSha;
    expect(sha('It is 1 10.')).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([sha('It is 1 10.'), sha('It is 1:10.'), sha('it is 1 10.')]).size).toBe(3);
    expect(sha('It is 1 10.')).toBe(sha('It is 1 10.'));
    // speakText 和 text 不同时，指纹按实际送去合成的那个算
    const spoken = expectedOf({ ...entry('y', 'It is 1:10.'), speak: 'It is one ten.' });
    expect(spoken.textSha).toBe(sha('It is one ten.'));
    expect(spoken.textFnv).toMatch(/^[0-9a-f]{8}$/);
  });

  it('原子写：内容没变不写（修改时间不变）；变了就替换；目录不存在就先建；不留临时文件', () => {
    const w = world();
    const file = join(w.root, 'nested', 'a.json');
    expect(writeFileAtomic(file, '{"a":1}')).toBe(true);
    const first = statSync(file).mtimeMs;
    expect(writeFileAtomic(file, '{"a":1}')).toBe(false);
    expect(statSync(file).mtimeMs).toBe(first);
    expect(writeFileAtomic(file, '{"a":2}')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('{"a":2}');
    expect(readdirSync(join(w.root, 'nested'))).toEqual(['a.json']);
  });

  it('序列化一行一条、按 id 排序，能原样读回来；坏掉的账本读不出来', () => {
    const w = world();
    expect(() => loadLedger(w.ledgerFile, '账本')).toThrow(expect.objectContaining({ code: 'missing' }));
    mkdirSync(w.paths.ledgerDir);
    writeFileSync(w.ledgerFile, '{oops');
    expect(() => loadLedger(w.ledgerFile, '账本')).toThrow(/账本不是合法的 JSON/);
    rmSync(w.ledgerFile);
    const session = w.open(1);
    put(w, session, 'b', 2);
    put(w, session, 'a', 1);
    session.close();
    const text = readFileSync(w.ledgerFile, 'utf8');
    expect(text.indexOf('"a":')).toBeLessThan(text.indexOf('"b":'));
    expect(text.split('\n').filter((line) => line.includes('"generated"'))).toHaveLength(2);
    const ledger = loadLedger(w.ledgerFile, '账本');
    expect(Object.keys(ledger.clips)).toEqual(['a', 'b']);
    expect(ledger.generations[GENERATION]).toEqual(PARAMS);
    expect(ledger.clips.a[RECORD.provenance]).toBe('generated');
  });
});

describe('入库：替换、记账', () => {
  it('成品挪到目标位置、记录进账本；写盘之前账本文件不存在，写盘之后重新打开还能读到', () => {
    const w = world();
    const session = w.open(1);
    const e = put(w, session, 'a', 1);
    expect(readFileSync(w.target('a')).equals(Buffer.alloc(2000, 1))).toBe(true);
    expect(session.ledger.clips.a).toEqual(recordFor(e, w.target('a')));
    expect(readdirSync(w.root).filter((name) => name.startsWith('staged-'))).toEqual([]);
    expect(exists(w.ledgerFile)).toBe(false);
    session.close();
    const again = w.open(2);
    expect(statusOf(again.ledger.clips.a, fileState(w.target('a')), expectedOf(e), GENERATION)).toBe('ready');
    again.close();
    expect(w.locks()).toEqual([]);
  });

  it('替换失败：旧文件不动、账本不动、日志里不留这一条', () => {
    const w = world();
    const first = w.open(1);
    put(w, first, 'a', 1);
    first.close();
    const before = fileState(w.target('a'));
    const ledgerBefore = readFileSync(w.ledgerFile, 'utf8');
    const session = w.open(2);
    const record = recordFor(entry('a'), audio(join(w.root, 'never-arrives.mp3'), 9));
    expect(() => session.stage({ clipId: 'a', staged: join(w.root, 'not-there.mp3'), record, generation: GENERATION, params: PARAMS })).toThrow(/替换 test\/a\.mp3 没有成功，原来的文件没有动/);
    expect(fileState(w.target('a'))).toEqual(before);
    expect(session.ledger.clips.a[RECORD.audioSha]).toBe(before.sha256);
    session.close();
    expect(readFileSync(w.ledgerFile, 'utf8')).toBe(ledgerBefore);
    expect(journalOf(w)).toEqual([]);
  });

  it('重做已有的片段时先留备份，账本写盘之后才清掉', () => {
    const w = world();
    const first = w.open(1);
    put(w, first, 'a', 1);
    first.close();
    const session = w.open(2);
    put(w, session, 'a', 2);
    const backup = join(w.paths.cacheDir, 'voice-backup', 'test', 'a.mp3');
    expect(readFileSync(backup).equals(Buffer.alloc(2000, 1))).toBe(true);
    expect(journalOf(w)).toHaveLength(1);
    session.close();
    expect(readFileSync(w.target('a')).equals(Buffer.alloc(2000, 2))).toBe(true);
    expect(journalOf(w)).toEqual([]);
    expect(exists(backup)).toBe(false);
  });

  it('删除片段：文件和账本里的记录一起去掉', () => {
    const w = world();
    const session = w.open(1);
    put(w, session, 'a', 1);
    put(w, session, 'b', 2);
    session.close();
    const second = w.open(2);
    second.remove(['a']);
    second.close();
    expect(exists(w.target('a'))).toBe(false);
    expect(Object.keys(loadLedger(w.ledgerFile, '账本').clips)).toEqual(['b']);
  });
});

describe('中断恢复', () => {
  it('替换成功、账本还没写盘就断了：下一个进程核对目标文件后补记账本（做完的不用重做），并接管死掉的进程留下的锁', () => {
    const w = world();
    const crashed = w.open(1);
    put(w, crashed, 'a', 1);
    put(w, crashed, 'b', 2);
    // 没有 close：锁还在，账本文件还没写
    expect(exists(w.ledgerFile)).toBe(false);
    expect(journalOf(w)).toHaveLength(2);
    expect(w.locks()).toEqual(['test.lock']);
    const next = w.open(2);
    expect(next.recovered).toEqual({ forward: 2, back: 0 });
    expect(w.messages.join('\n')).toContain('上次中断时有 2 段替换到一半，已核对：补记账本 2 段，保持原样 0 段');
    expect(Object.keys(loadLedger(w.ledgerFile, '账本').clips).sort()).toEqual(['a', 'b']);
    expect(readFileSync(w.target('b')).equals(Buffer.alloc(2000, 2))).toBe(true);
    next.close();
    expect(w.locks()).toEqual([]);
  });

  it('日志里有、替换却没发生：旧文件和账本保持原样，没来得及入库的成品清掉', () => {
    const w = world();
    const first = w.open(1);
    const e = put(w, first, 'a', 1);
    first.close();
    const before = fileState(w.target('a'));
    const ledgerBefore = readFileSync(w.ledgerFile, 'utf8');
    const stray = audio(join(w.root, 'stray.mp3'), 9);
    writeFileSync(w.journalFile, JSON.stringify([{ clipId: 'a', target: w.target('a'), staged: stray, backup: null, record: recordFor(e, stray) }]));
    const next = w.open(2);
    expect(next.recovered).toEqual({ forward: 0, back: 1 });
    expect(fileState(w.target('a'))).toEqual(before);
    next.close();
    expect(readFileSync(w.ledgerFile, 'utf8')).toBe(ledgerBefore);
    expect(exists(stray)).toBe(false);
  });

  it('替换没发生、旧文件却不见了：用备份还原', () => {
    const w = world();
    const first = w.open(1);
    const e = put(w, first, 'a', 1);
    first.close();
    const original = readFileSync(w.target('a'));
    const backup = join(w.paths.cacheDir, 'voice-backup', 'test', 'a.mp3');
    mkdirSync(join(w.paths.cacheDir, 'voice-backup', 'test'), { recursive: true });
    copyFileSync(w.target('a'), backup);
    rmSync(w.target('a'));
    const stray = audio(join(w.root, 'stray.mp3'), 9);
    writeFileSync(w.journalFile, JSON.stringify([{ clipId: 'a', target: w.target('a'), staged: stray, backup, record: recordFor(e, stray) }]));
    const next = w.open(2);
    expect(next.recovered.back).toBe(1);
    expect(readFileSync(w.target('a')).equals(original)).toBe(true);
    next.close();
  });

  it('账本写盘失败（磁盘满、目录不对都是这一条路）：报错退出、放开锁；文件和日志都在，下一次补记、不用重做', () => {
    const w = world();
    const session = w.open(1);
    put(w, session, 'a', 2);
    // 让写盘失败：把内存里的账本弄坏（写盘前会先确认它读得回来）
    session.ledger.clips = 'broken';
    expect(() => session.close()).toThrow(/残缺/);
    expect(w.locks()).toEqual([]);
    expect(readFileSync(w.target('a')).equals(Buffer.alloc(2000, 2))).toBe(true);
    expect(journalOf(w)).toHaveLength(1);
    expect(exists(w.ledgerFile)).toBe(false);
    const next = w.open(2);
    expect(next.recovered.forward).toBe(1);
    next.close();
    expect(loadLedger(w.ledgerFile, '账本').clips.a[RECORD.audioSha]).toBe(fileState(w.target('a')).sha256);
  });
});

describe('锁和账本的门槛', () => {
  it('同一套声音同时只能有一个会话；持有者还活着就拒绝，死了就接管', () => {
    const w = world([1]);
    const holder = w.open(1);
    expect(() => w.open(2)).toThrow(/另一个生成进程正在处理声音 test（pid 1/);
    holder.close();
    expect(() => w.open(2)).not.toThrow();
    const stale = world();
    stale.open(7);
    expect(stale.locks()).toEqual(['test.lock']);
    expect(() => stale.open(8)).not.toThrow();
  });

  it('有音频、没有账本：拒绝继续；--new-ledger（freshLedger）放行，并说明已有文件按未验证处理', () => {
    const w = world();
    const session = w.open(1);
    put(w, session, 'a', 1);
    session.close();
    rmSync(w.ledgerFile);
    expect(journalOf(w)).toEqual([]);
    let caught: unknown;
    try {
      w.open(2);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LedgerError);
    expect((caught as LedgerError).code).toBe('missing');
    expect((caught as Error).message).toContain('声音 test 有 1 个音频文件在账本里没有记录');
    expect(exists(w.ledgerFile)).toBe(false);
    const fresh = w.open(2, { freshLedger: true });
    expect(fresh.ledger.clips).toEqual({});
    expect(w.messages.join('\n')).toContain('旧账本作废，1 个已有文件按「未验证」处理');
    fresh.close();
  });

  it('账本坏了：拒绝继续，不动任何文件', () => {
    const w = world();
    const session = w.open(1);
    put(w, session, 'a', 1);
    session.close();
    const before = readFileSync(w.ledgerFile, 'utf8');
    writeFileSync(w.ledgerFile, before.slice(0, 40));
    expect(() => w.open(2)).toThrow(/不是合法的 JSON/);
    expect(readFileSync(w.ledgerFile, 'utf8')).toBe(before.slice(0, 40));
  });

  it('账本的格式版本不对（将来的格式、或者旧版本）：拒绝继续，不按新格式去猜', () => {
    const w = world();
    const session = w.open(1);
    put(w, session, 'a', 1);
    session.close();
    const text = readFileSync(w.ledgerFile, 'utf8');
    writeFileSync(w.ledgerFile, text.replace('"schemaVersion": 1', '"schemaVersion": 2'));
    expect(() => w.open(2)).toThrow(/格式或版本不对（需要 schemaVersion 1）/);
    expect(readFileSync(w.ledgerFile, 'utf8')).not.toBe(text);
    // 记录缺了一项也一样
    writeFileSync(w.ledgerFile, text.replace(/,\d+(\.\d+)?,"[0-9a-f]{8}","[0-9a-f]{8}"\]/, ']'));
    expect(() => w.open(2)).toThrow(/记录残缺：a/);
  });

  it('全新的声音（一个音频都没有）不需要账本', () => {
    const w = world();
    const session = w.open(1);
    expect(session.ledger).toEqual(emptyLedger(voice));
    session.close();
    expect(exists(w.ledgerFile)).toBe(false);
  });
});
