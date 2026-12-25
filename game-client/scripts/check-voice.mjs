// 核对语音目录、生成账本、磁盘上的音频和素材清单是否一致。
// 用法（在 game-client/ 下）：
//   npm run voice:check                                        人读的报告（全部场景、两批）
//   npm run voice:check -- --voice maisie --strict             只核对 Maisie 的两批音频
//   npm run voice:check -- --scene home --feature wall-clock   只看这一处功能（被几处共用的片段算在每一处里）
//   npm run voice:check -- --scene bakery                      只看这个场景
//   npm run voice:check -- --tier 2                            只查第二批（默认两批都查）
//   npm run voice:check -- --strict                            第二批也必须齐全
//   npm run voice:check -- --speech home-wall-clock-answer-01-10   看一条逻辑语音：英文、要播的物理片段、每套声音里的状态
//   npm run voice:check -- --json                              机器读
// 退出码：0 = 通过；1 = 没通过；2 = 参数不对。
//
// 每一段都按「文件、账本、期望」三者核对（scripts/voice-ledger.mjs），状态有五种：
//   ready       文件、账本、期望一致，可以进清单
//   missing     语音目录里有这一段，磁盘上没有文件
//   unverified  有文件，账本里没有可信的记录（来源不明）
//   corrupt     有文件，但字节数 / SHA-256 和账本对不上
//   stale       文件没坏，但文本或生成参数改过了
// 没通过的情况：主声音在要求齐全的批次里有任何一段不是 ready；任何声音有过期 / 未验证 / 损坏的片段、
// 目录里已经没有的文件（孤儿）、素材清单里和账本对不上的条目、读不出来的账本。
// 这个命令只读：不合成声音，也不改账本和清单。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCatalog } from '../src/core/voice/voice-catalog.mjs';
import { assessVoice, LedgerError, loadLedger, RECORD, STATUS_LABEL } from './voice-ledger.mjs';
import { VOICES } from './voices.mjs';

/** 游戏目录：平时就是本脚本所在的 game-client/；测试里用 DREAMTOWN_VOICE_HOME 指到一个临时副本（见 gen-voice.mjs） */
const HOME = process.env.DREAMTOWN_VOICE_HOME ? resolve(process.env.DREAMTOWN_VOICE_HOME) : fileURLToPath(new URL('../', import.meta.url));
const root = join(HOME, 'public');
const voiceRoot = join(root, 'assets/audio/voice');
const ledgerDir = join(HOME, 'voice-ledger');
const readJson = (relative) => JSON.parse(readFileSync(join(root, relative), 'utf8'));

const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const needValue = (name) => {
  const at = argv.indexOf(name);
  const value = at < 0 ? undefined : argv[at + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} 后面要跟一个值。`);
    process.exit(2);
  }
  return value;
};
const die = (message) => {
  console.error(message);
  process.exit(2);
};

const asJson = has('--json');
const strict = has('--strict');
const voiceId = has('--voice') ? needValue('--voice') : undefined;
const voices = voiceId === undefined ? VOICES : VOICES.filter((voice) => voice.id === voiceId);
if (!voices.length) die(`没有这样的声音：${voiceId}（可选：${VOICES.map((voice) => voice.id).join(' / ')}）。`);
const scene = has('--scene') ? needValue('--scene') : undefined;
const feature = has('--feature') ? needValue('--feature') : undefined;
const speechFilter = has('--speech') ? needValue('--speech') : undefined;
const tiers = has('--tier') ? [Number(needValue('--tier'))] : [1, 2];
if (tiers.some((tier) => tier !== 1 && tier !== 2)) die('--tier 只能是 1 或 2。');
if (feature && !scene) die('按功能筛选时要同时给场景：--scene <场景> --feature <功能>。');
if (speechFilter && (scene || feature || has('--tier'))) die('--speech 单独用：npm run voice:check -- --speech <逻辑语音 id>。');

const raw = {
  items: readJson('content/items.json'), skills: readJson('content/skills.json'), recipes: readJson('content/recipes.json'),
  npcs: readJson('content/npcs.json'), economy: readJson('content/economy.json'), scenes: readJson('content/scenes.json'), quests: readJson('content/quests.json'),
};
let catalog;
try {
  catalog = createCatalog(raw);
} catch (error) {
  die(`语音目录建不起来（两个内容抢同一个片段 id，或者同一段英文有两种写法）：\n${error.message}`);
}
const tierOf = new Map(catalog.entries.map((entry) => [entry.id, entry.tier]));
const inTiers = (clipId) => tiers.includes(tierOf.get(clipId));
let scope;
try {
  scope = catalog.scope(scene || feature ? { scene, feature } : {});
} catch (error) {
  die(error.message);
}
const manifest = readJson('assets/manifest.json');
/** 每个片段被几处功能用到：共用的物理资源只有一份，统计时不算重复 */
const usersOf = new Map();
for (const speech of catalog.speeches) {
  for (const clipId of speech.clips) usersOf.set(clipId, (usersOf.get(clipId) ?? new Set()).add(`${speech.scene}/${speech.feature}`));
}
const sharedCount = (clipIds) => clipIds.filter((clipId) => (usersOf.get(clipId)?.size ?? 0) > 1).length;

/** 读一套声音的账本：读不出来也不中断，记下原因，这套声音按「未验证」算。还一个音频都没有的新声音没有账本是正常现象 */
const ledgerOf = (voice) => {
  const folder = join(voiceRoot, voice.id);
  try {
    return { ledger: loadLedger(join(ledgerDir, `${voice.id}.json`), `生成账本 voice-ledger/${voice.id}.json`), problem: '' };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    const noFiles = !existsSync(folder) || readdirSync(folder).every((name) => !name.endsWith('.mp3'));
    if (error.code === 'missing' && noFiles) return { ledger: { clips: {} }, problem: '' };
    return { ledger: null, problem: error.message };
  }
};

// ── 看一条逻辑语音：它播哪些物理片段，每套声音里这些片段的状态 ──
if (speechFilter) {
  const speech = catalog.speech(speechFilter);
  if (!speech) {
    die(`语音目录里没有这条逻辑语音：${speechFilter}。有哪些场景和功能：${catalog.scenes.map((s) => `${s.scene}（${s.features.join('、')}）`).join('；')}。`);
  }
  console.log(`${speech.speechId}  ${speech.scene}/${speech.feature}  ${JSON.stringify(speech.text)}${speech.aliasOf ? `  （${speech.aliasOf} 的别名）` : ''}`);
  console.log(`  物理片段：${speech.clips.join(' → ')}`);
  let ok = true;
  for (const voice of voices) {
    const { ledger } = ledgerOf(voice);
    const result = assessVoice({ voice, catalog: catalog.entries, ledger, voiceRoot, manifestAssets: manifest.assets ?? [] });
    for (const clipId of speech.clips) {
      const state = result.states.get(clipId);
      const file = result.files.get(clipId);
      const record = ledger?.clips[clipId];
      if (voice.role === 'main' && state !== 'ready') ok = false;
      const detail = record && file ? `  ${record[RECORD.provenance]}，${file.bytes} 字节，${record[RECORD.duration]} 秒` : '';
      console.log(`  ${voice.id.padEnd(12)} ${STATUS_LABEL[state] ?? state}  ${clipId}.mp3${detail}`);
    }
  }
  console.log(ok ? '通过。' : '没有通过：主声音里这条语音的片段没有全部 ready。');
  process.exit(ok ? 0 : 1);
}

// ── 整份报告 ──
const report = [];
let failed = false;
for (const voice of voices) {
  const { ledger, problem } = ledgerOf(voice);
  const { states, files, orphans, renamed, manifestIssues } = assessVoice({ voice, catalog: catalog.entries, ledger, voiceRoot, manifestAssets: manifest.assets ?? [] });
  const ids = scope.clips.filter(inTiers);
  const of = (state) => ids.filter((clipId) => states.get(clipId) === state).sort();
  const ready = of('ready');
  const missing = of('missing');
  const stale = of('stale');
  const corrupt = of('corrupt');
  const unverified = of('unverified');
  // 清单、孤儿、过期的核对不受范围限制：整份都要对得上
  const all = [...states.values()];
  const everywhere = { stale: all.filter((state) => state === 'stale').length, corrupt: all.filter((state) => state === 'corrupt').length, unverified: all.filter((state) => state === 'unverified').length };
  // 默认只要求第一批发行的片段齐全；--strict 才要求第二批也齐全
  const enforcedTiers = strict ? tiers : tiers.filter((tier) => tier === 1);
  const notReadyEnforced = scope.clips.filter((clipId) => enforcedTiers.includes(tierOf.get(clipId)) && states.get(clipId) !== 'ready').length;
  const enforced = voice.role === 'main';
  const problems = [];
  if (enforced && notReadyEnforced) problems.push(`主声音有 ${notReadyEnforced} 段不是 ready`);
  if (everywhere.stale) problems.push(`过期 ${everywhere.stale} 段`);
  if (everywhere.corrupt) problems.push(`损坏 ${everywhere.corrupt} 段`);
  if (everywhere.unverified) problems.push(`未验证 ${everywhere.unverified} 段`);
  if (renamed.length) problems.push(`疑似改名 ${renamed.length} 处`);
  if (orphans.length) problems.push(`孤儿文件 ${orphans.length} 个`);
  if (manifestIssues.length) problems.push(`清单和账本对不上 ${manifestIssues.length} 处`);
  if (problem) problems.push(`账本：${problem}`);
  if (problems.length) failed = true;
  const provenance = { generated: 0, 'legacy-baseline': 0 };
  for (const [clipId, state] of states) {
    if (state === 'ready' && ledger?.clips[clipId]) provenance[ledger.clips[clipId][RECORD.provenance]] += 1;
  }
  // 每一处功能的覆盖：这一处用到的片段（按批次）有多少、ready 多少、其中被共用多少
  const features = [];
  for (const { scene: name, features: list } of catalog.scenes) {
    if (scene && name !== scene) continue;
    for (const name2 of list) {
      if (feature && name2 !== feature) continue;
      const clips = catalog.scope({ scene: name, feature: name2 }).clips.filter(inTiers);
      features.push({ scene: name, feature: name2, clips: clips.length, ready: clips.filter((clipId) => states.get(clipId) === 'ready').length, shared: sharedCount(clips) });
    }
  }
  report.push({
    voice: voice.id,
    role: voice.role,
    tiers: tiers.join('+'),
    enforced,
    expected: ids.length,
    ready: ready.length,
    coverage: ids.length ? Math.round((ready.length / ids.length) * 1000) / 10 : 100,
    missing: missing.length,
    missingEnforced: notReadyEnforced,
    stale: stale.length,
    corrupt: corrupt.length,
    unverified: unverified.length,
    shared: sharedCount(ids),
    unknown: manifestIssues.length,
    diskOnly: orphans.length,
    renamed: renamed.length,
    provenance,
    files: files.size,
    bytes: ready.reduce((sum, clipId) => sum + files.get(clipId).bytes, 0),
    problems,
    missingSample: missing.slice(0, 20),
    staleSample: stale.slice(0, 20),
    corruptSample: corrupt.slice(0, 20),
    unverifiedSample: unverified.slice(0, 20),
    orphans: orphans.slice(0, 50),
    renamedSample: renamed.slice(0, 20),
    manifestIssues: manifestIssues.slice(0, 20),
    features,
  });
}

if (asJson) {
  console.log(JSON.stringify({ scope: { scene: scene ?? null, feature: feature ?? null }, tiers, catalog: { entries: report[0].expected, all: catalog.entries.length }, voices: report, ok: !failed }, null, 1));
} else {
  console.log(`语音目录共 ${catalog.entries.length} 段；本次范围 ${report[0].expected} 段（${scene ?? '全部场景'}${feature ? ` / ${feature}` : ''}，第 ${tiers.join(' + ')} 批）。`);
  for (const row of report) {
    console.log(
      `${row.voice.padEnd(12)} ${row.role.padEnd(8)} 应有 ${String(row.expected).padStart(5)}  已入库 ${String(row.ready).padStart(5)}（${row.coverage}%）  缺失 ${row.missing}  过期 ${row.stale}  损坏 ${row.corrupt}  未验证 ${row.unverified}  孤儿 ${row.diskOnly}  共用片段 ${row.shared}  清单问题 ${row.unknown}  磁盘 ${row.files} 个 / ${(row.bytes / 1048576).toFixed(2)} MiB  来源：生成 ${row.provenance.generated}、基线迁入 ${row.provenance['legacy-baseline']}${row.enforced ? `  ← 主声音，${strict ? '两批' : '第一批'}必须齐全` : ''}`,
    );
    const samples = [
      [row.missing, row.missingSample, '缺失'], [row.stale, row.staleSample, '过期'], [row.corrupt, row.corruptSample, '损坏'],
      [row.unverified, row.unverifiedSample, '未验证'], [row.diskOnly, row.orphans, '孤儿'], [row.renamed, row.renamedSample.map((r) => `${r.from} → ${r.to}`), '疑似改名'],
      [row.unknown, row.manifestIssues.map((issue) => `${issue.clipId}：${issue.problem}`), '清单'],
    ];
    for (const [count, list, label] of samples) {
      if (!count) continue;
      console.log(`    ${label}示例：${list.join('、')}${count > list.length ? ` …共 ${count}` : ''}`);
    }
    if (row.problems.length) console.log(`    ✗ ${row.problems.join('；')}`);
    const behind = row.features.filter((f) => f.ready < f.clips);
    if (behind.length) for (const f of behind) console.log(`    ${f.scene}/${f.feature}：${f.clips} 段，ready ${f.ready}${f.shared ? `（共用 ${f.shared}）` : ''}`);
  }
  console.log(failed ? '没有通过：主声音有片段不是 ready，或有片段、清单、账本对不上。' : '通过。');
}
process.exit(failed ? 1 : 0);
