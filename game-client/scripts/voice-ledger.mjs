/**
 * 生成账本（voice-ledger/<声音>.json）：每套声音里每个 mp3 实际是怎么来的。生成、清单、检查三个脚本共用这一份读写和判定。
 *
 * 素材清单以前只看「文件在不在」：文件在，就把当前目录里的文本哈希和当前的生成参数签名写进清单。这样改了文本或音调参数、
 * 再单独跑一次清单，旧音频就会被标成新版本。账本把「期望」和「事实」分开：
 * - 期望：语音目录里这段英文是什么（src/core/voice-catalog.mjs）、这套声音的参数是什么（scripts/voices.mjs）。
 * - 事实：账本里记着这个文件当初用哪段文本、哪套参数生成，成品多少字节、SHA-256 是多少。
 * 清单只在「事实和期望对得上、文件和账本对得上」时才把一段标成 ready；其余一律不进清单，运行时退回设备语音。
 *
 * 每套声音一个文件，一行一个片段（看 diff 时一眼能看出哪几段变了）：
 *   "片段 id": [来源, 合成文本的 SHA-256, 成品的 SHA-256, 字节数, 时长（秒）, 清单用的文本哈希, 生成参数签名]
 * - 来源 generated：生成脚本合成后当场核对文件写下的；
 * - 来源 legacy-baseline：2026-12-06 从基线迁入的历史音频（当时的清单、目录、文件三者对得上），是「历史声明的迁入」，
 *   不是重新合成的证明。
 * - 合成文本的 SHA-256 保留大小写和标点（实际送去合成的那个字符串）；清单用的文本哈希是以前的 FNV（转小写、统一空白），
 *   设备缓存按它判断片段有没有变，所以保持原样。
 *
 * 片段的状态（statusOf）：
 *   ready       文件、账本、期望三者一致
 *   missing     目录里有这一段，磁盘上没有文件
 *   unverified  有文件，但账本里没有可信的记录（来源不明；不凭文件存在认领）
 *   corrupt     有文件，但字节数 / SHA-256 和账本对不上
 *   stale       文件没坏，但文本或生成参数和期望不一样（要重做）
 * 「期望的生成参数」是一份名单（voices.mjs 的 voiceGenerations）：当前的签名，加上这套声音仍然认可的旧一代。
 * maisie 2026-12-20 从 Edge 换到 Azure 官方接口：声音没变，算新的一代；换接口之前入库的片段带着 Edge 时代那一版签名，照样 ready。
 * 一个片段的签名只要在名单里就不是过期，所以按日期分不出来哪一些是换接口那几天在 Edge 上做坏的，
 * 那一批要用 voice-run.mjs 的 --ids <清单> --force 单独重做。
 *
 * 用法（在 game-client/ 下）：
 *   node scripts/voice-ledger.mjs migrate            看看哪些已入库的音频可以按基线迁入（只读）
 *   node scripts/voice-ledger.mjs migrate --write    写入账本。一套声音只迁一次，已经有账本的不动
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { catalogEntries, textHash } from '../src/core/voice/voice-catalog.mjs';
import { VOICES, voiceAsset, voiceGenerations, voiceParams, voiceSignature } from './voices.mjs';

export const SCHEMA_VERSION = 1;
export const PROVENANCES = ['generated', 'legacy-baseline'];
/** 账本里一条记录的各项下标 */
export const RECORD = { provenance: 0, textSha: 1, audioSha: 2, bytes: 3, duration: 4, textFnv: 5, generation: 6 };
const RECORD_LENGTH = 7;

export class LedgerError extends Error {
  /** code：missing = 账本文件不存在；corrupt = 读不出来或内容残缺 */
  constructor(message, code = 'corrupt') {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const sha256File = (file) => sha256Hex(readFileSync(file));

/** 一个音频文件现在的事实：多少字节、SHA-256；没有文件就是 null */
export function fileState(file) {
  if (!existsSync(file)) return null;
  const bytes = statSync(file).size;
  return { bytes, sha256: sha256File(file) };
}

/** 目录对这一段的期望：实际送去合成的文本（保留大小写、标点）的指纹，以及清单用的文本哈希 */
export function expectedOf(entry) {
  return { textSha: sha256Hex(Buffer.from(entry.speak ?? entry.text, 'utf8')), textFnv: textHash(entry.text) };
}

/** 一条新记录 */
export const recordOf = (provenance, entry, file, duration, generation) =>
  [provenance, expectedOf(entry).textSha, file.sha256, file.bytes, duration, textHash(entry.text), generation];

const validRecord = (record) =>
  Array.isArray(record) && record.length === RECORD_LENGTH && PROVENANCES.includes(record[RECORD.provenance]) &&
  /^[0-9a-f]{64}$/.test(record[RECORD.textSha]) && /^[0-9a-f]{64}$/.test(record[RECORD.audioSha]) &&
  Number.isInteger(record[RECORD.bytes]) && record[RECORD.bytes] > 0 && typeof record[RECORD.generation] === 'string';

/** 一套声音还没有任何记录时的空账本 */
export function emptyLedger(voice) {
  return { schemaVersion: SCHEMA_VERSION, voice: voice.id, generations: {}, clips: {} };
}

/** 解析并校验账本；读不出来、版本不对、记录残缺都抛 LedgerError（这时不能继续：宁可停下来，也不能把来源不明的音频当成新的） */
export function parseLedger(text, label = '账本') {
  let ledger;
  try {
    ledger = JSON.parse(text);
  } catch {
    throw new LedgerError(`${label}不是合法的 JSON。用 git 恢复它；恢复不了，这套声音只能按「未验证」重新生成。`);
  }
  if (!ledger || typeof ledger !== 'object' || ledger.schemaVersion !== SCHEMA_VERSION || !ledger.clips || typeof ledger.clips !== 'object' || Array.isArray(ledger.clips)) {
    throw new LedgerError(`${label}的格式或版本不对（需要 schemaVersion ${SCHEMA_VERSION}）。`);
  }
  for (const [clipId, record] of Object.entries(ledger.clips)) {
    if (!validRecord(record)) throw new LedgerError(`${label}里的记录残缺：${clipId}`);
  }
  return ledger;
}

export function loadLedger(file, label) {
  if (!existsSync(file)) throw new LedgerError(`${label ?? file} 不存在。`, 'missing');
  return parseLedger(readFileSync(file, 'utf8'), label ?? file);
}

/** 序列化：头部正常缩进，片段一行一条、按 id 排序 */
export function serializeLedger(ledger) {
  const { clips, ...head } = ledger;
  const lines = Object.keys(clips).sort().map((id) => `    ${JSON.stringify(id)}: ${JSON.stringify(clips[id])}`);
  const headText = Object.entries(head).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  const body = lines.length ? `  "clips": {\n${lines.join(',\n')}\n  }` : '  "clips": {}';
  return `{\n${[...headText, body].join(',\n')}\n}\n`;
}

/** 写账本文件（原子写，内容没变不写）。写之前先把序列化的结果读一遍：读不回来就不写 */
export function writeLedger(file, ledger, pid = process.pid) {
  const text = serializeLedger(ledger);
  parseLedger(text);
  return writeFileAtomic(file, text, pid);
}

/** 写文本文件：先写同目录下的临时文件，再改名覆盖（改名是原子的，不会留下写了一半的文件）。目录不存在就先建；内容没变就不写 */
export function writeFileAtomic(file, text, pid = process.pid) {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return false;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
  return true;
}

/**
 * 一个片段的状态。record = 账本里的记录（没有就 undefined），file = fileState() 的结果，
 * signature = 这套声音当前认可的生成参数签名（一个，或者 voiceGenerations() 给的名单）。
 */
export function statusOf(record, file, expected, signature) {
  if (!file) return 'missing';
  if (!validRecord(record)) return 'unverified';
  if (file.sha256 !== record[RECORD.audioSha] || file.bytes !== record[RECORD.bytes]) return 'corrupt';
  if (record[RECORD.textSha] !== expected.textSha || record[RECORD.textFnv] !== expected.textFnv || ![signature].flat().includes(record[RECORD.generation])) return 'stale';
  return 'ready';
}

/** 报告里各状态的叫法 */
export const STATUS_LABEL = { ready: '保留', missing: '新增', stale: '过期', corrupt: '损坏', unverified: '未验证' };

/**
 * 素材清单里的语音条目（gen-manifest.mjs 用）：每套声音里「文件、账本、期望三者一致」的片段各一条，
 * 字节数、文本哈希、生成参数签名都抄自账本。其余片段不进清单，运行时查不到就退回设备自带的语音。
 * 返回 { assets, count }，count 是每套声音各状态的段数。某套声音有音频却没有账本（或账本坏了）时抛 LedgerError，清单不往下生成。
 */
export function voiceAssetsFor({ catalog, voices, publicDir, ledgerDir }) {
  const assets = [];
  const count = {};
  for (const voice of voices) {
    const generations = voiceGenerations(voice);
    const label = `生成账本 voice-ledger/${voice.id}.json`;
    const ledgerFile = join(ledgerDir, `${voice.id}.json`);
    const voiceDir = join(publicDir, 'assets/audio/voice', voice.id);
    // 还一个音频都没有的新声音没有账本是正常的；有音频却没有账本就不往下走
    const hasFiles = existsSync(voiceDir) && readdirSync(voiceDir).some((name) => name.endsWith('.mp3'));
    const ledger = hasFiles || existsSync(ledgerFile) ? loadLedger(ledgerFile, label) : { clips: {} };
    const tally = (count[voice.id] = { ready: 0, missing: 0, unverified: 0, corrupt: 0, stale: 0 });
    // 先把目录读一遍，再逐个片段查表：不去为目录里根本没有的那几千段各探一次磁盘（三套声音两万多次）。
    // 2026-12-09 在测试机上实测：临时目录下这样探一遍要 12 秒，先读目录再查表不到 0.1 秒
    const files = new Map();
    if (hasFiles) {
      for (const name of readdirSync(voiceDir)) {
        if (name.endsWith('.mp3')) files.set(name.slice(0, -4), fileState(join(voiceDir, name)));
      }
    }
    for (const entry of catalog) {
      const file = files.get(entry.id) || null;
      if (!file) {
        tally.missing += 1;
        continue;
      }
      const state = statusOf(ledger.clips[entry.id], file, expectedOf(entry), generations);
      tally[state] += 1;
      if (state !== 'ready') continue;
      const record = ledger.clips[entry.id];
      const asset = voiceAsset(voice, entry.id);
      asset.status = 'ready';
      asset.version = '1.0.0';
      // 授权和来源写在清单的 voices 里（完整说明见 public/assets/CREDITS.md），条目里只留引用，免得几千条重复长文本
      asset.license = `voices.${voice.id}`;
      asset.source = 'scripts/gen-voice.mjs';
      asset.voice = voice.id;
      asset.category = entry.category;
      asset.tier = entry.tier;
      asset.kind = entry.kind;
      asset.bytes = record[RECORD.bytes];
      asset.hash = record[RECORD.textFnv];
      asset.gen = record[RECORD.generation];
      assets.push(asset);
    }
  }
  return { assets, count };
}

/**
 * 把一套声音整个核对一遍（生成脚本和检查脚本共用）：
 * - states：语音目录里每个片段的状态；
 * - orphans：磁盘上有、语音目录里已经没有的文件；
 * - renamed：疑似改名——目录里缺一段，磁盘上多出一个孤儿，两边的合成文本相同；
 * - manifestIssues：素材清单和账本对不上的地方（清单里是 ready、实际不是；hash / gen / bytes 和账本不同；账本核对过但清单里没有）。
 * ledger 为 null 表示账本读不出来，这时全部按「未验证」算。
 */
export function assessVoice({ voice, catalog, ledger, voiceRoot, manifestAssets }) {
  // 认可的生成参数签名：当前的加上保留的旧一代（signature 仍是当前这一版）
  const signature = voiceSignature(voice);
  const generations = voiceGenerations(voice);
  const folder = join(voiceRoot, voice.id);
  const files = new Map();
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      if (name.endsWith('.mp3')) files.set(name.slice(0, -4), fileState(join(folder, name)));
    }
  }
  const states = new Map();
  const expected = new Map();
  for (const entry of catalog) {
    expected.set(entry.id, expectedOf(entry));
    states.set(entry.id, statusOf(ledger?.clips[entry.id], files.get(entry.id) || null, expected.get(entry.id), generations));
  }
  const orphans = [...files.keys()].filter((clipId) => !states.has(clipId)).sort();
  const renamed = [];
  if (ledger) {
    const orphanByText = new Map();
    for (const clipId of orphans) {
      const record = ledger.clips[clipId];
      if (record) orphanByText.set(record[RECORD.textSha], clipId);
    }
    for (const [clipId, state] of states) {
      if (state === 'missing' && orphanByText.has(expected.get(clipId).textSha)) renamed.push({ from: orphanByText.get(expected.get(clipId).textSha), to: clipId });
    }
  }
  const manifestIssues = [];
  const listed = new Set();
  for (const asset of manifestAssets) {
    if (asset.type !== 'audio' || asset.voice !== voice.id) continue;
    const clipId = String(asset.assetId).slice(`voice.${voice.id}.`.length);
    listed.add(clipId);
    const record = ledger?.clips[clipId];
    if (!states.has(clipId)) manifestIssues.push({ clipId, problem: '清单里有、语音目录里没有这个片段' });
    else if (states.get(clipId) !== 'ready') manifestIssues.push({ clipId, problem: `清单里是 ready，实际是${STATUS_LABEL[states.get(clipId)]}` });
    else if (asset.hash !== record[RECORD.textFnv] || asset.gen !== record[RECORD.generation] || asset.bytes !== record[RECORD.bytes]) {
      manifestIssues.push({ clipId, problem: '清单里的 hash / gen / bytes 和账本不一致' });
    }
  }
  for (const [clipId, state] of states) {
    if (state === 'ready' && !listed.has(clipId)) manifestIssues.push({ clipId, problem: '账本核对过，但清单里没有（清单过期，重新运行 npm run manifest）' });
  }
  return { signature, states, expected, files, orphans, renamed, manifestIssues };
}

/**
 * 用 ffprobe 读一批文件的时长（秒，保留 3 位小数）。和生成脚本用的是同一个工具、同一个口径（它会扣掉编码器的预置静音），
 * 所以迁入的历史音频和新合成的记录可以互相比较。并行 8 个，一万多段两分钟左右；ffprobe 不在 PATH 里会直接报错。
 */
export async function probeDurations(files, width = 8) {
  const durations = new Array(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, files.length) }, async () => {
    while (next < files.length) {
      const index = next++;
      try {
        const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', files[index]]);
        durations[index] = Math.round(Number(stdout.trim()) * 1000) / 1000;
      } catch (error) {
        throw new Error(error.code === 'ENOENT' ? '找不到 ffprobe。迁入账本要用它读时长，请先安装并确认它在 PATH 里。' : `ffprobe 没有读出 ${files[index]} 的时长：${String(error.message).split('\n')[0]}`);
      }
    }
  }));
  return durations;
}

/**
 * 一次性迁入历史音频（见文件头）。只给「清单、目录、文件三者对得上」的片段建记录；对不上的留在报告里，不认领。
 * 返回每套声音迁入了多少、哪些没认领。
 */
export async function migrateLedgers({ root, write }) {
  const read = (name) => JSON.parse(readFileSync(join(root, 'public/content', `${name}.json`), 'utf8'));
  const raw = {
    items: read('items'), skills: read('skills'), recipes: read('recipes'), npcs: read('npcs'),
    economy: read('economy'), scenes: read('scenes'), quests: read('quests'),
  };
  const catalog = catalogEntries(raw);
  const manifest = JSON.parse(readFileSync(join(root, 'public/assets/manifest.json'), 'utf8'));
  const listed = new Map(manifest.assets.map((asset) => [asset.assetId, asset]));
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const baseline = {
    commit,
    capturedAt: new Date().toISOString().slice(0, 10),
    note: '音频、素材清单和语音目录的内容都来自这个提交；迁入时逐个核对了清单的 hash / gen / bytes 和磁盘上的文件。这是历史声明的迁入，不是重新合成的证明。',
  };
  const ledgerDir = join(root, 'voice-ledger');
  const report = [];
  for (const voice of VOICES) {
    const file = join(ledgerDir, `${voice.id}.json`);
    if (existsSync(file)) {
      report.push({ voice: voice.id, skipped: '已经有账本' });
      continue;
    }
    const signature = voiceSignature(voice);
    const ledger = { schemaVersion: SCHEMA_VERSION, voice: voice.id, baseline, generations: { [signature]: voiceParams(voice) }, clips: {} };
    const unverified = [];
    const adopted = [];
    const clipFile = (entry) => join(root, 'public/assets/audio/voice', voice.id, `${entry.id}.mp3`);
    const facts = new Map();
    for (const entry of catalog) {
      const fact = fileState(clipFile(entry));
      if (!fact) continue;
      facts.set(entry.id, fact);
      const asset = listed.get(`voice.${voice.id}.${entry.id}`);
      if (asset?.status !== 'ready' || asset.hash !== textHash(entry.text) || asset.gen !== signature || asset.bytes !== fact.bytes) unverified.push(entry.id);
      else adopted.push(entry);
    }
    const durations = await probeDurations(adopted.map(clipFile));
    adopted.forEach((entry, index) => {
      const asset = listed.get(`voice.${voice.id}.${entry.id}`);
      const fact = facts.get(entry.id);
      ledger.clips[entry.id] = ['legacy-baseline', expectedOf(entry).textSha, fact.sha256, fact.bytes, durations[index], asset.hash, asset.gen];
    });
    report.push({ voice: voice.id, adopted: adopted.length, unverified });
    if (write) {
      mkdirSync(ledgerDir, { recursive: true });
      writeLedger(file, ledger, 'migrate');
    }
  }
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const write = process.argv.includes('--write');
  if (process.argv[2] !== 'migrate') {
    console.error('用法：node scripts/voice-ledger.mjs migrate [--write]');
    process.exit(2);
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const row of await migrateLedgers({ root, write })) {
    if (row.skipped) console.log(`${row.voice}：${row.skipped}，不动。`);
    else {
      console.log(`${row.voice}：按基线迁入 ${row.adopted} 段${row.unverified.length ? `，${row.unverified.length} 段对不上、不认领：${row.unverified.slice(0, 8).join('、')}${row.unverified.length > 8 ? ' …' : ''}` : ''}。`);
    }
  }
  if (!write) console.log('（只读预演。确认无误后加 --write 写入 voice-ledger/。）');
}
