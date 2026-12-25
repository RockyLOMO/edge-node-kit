// 依据内容配置生成素材清单 public/assets/manifest.json。
// 用法：node scripts/gen-manifest.mjs   （内容或素材变更后重新生成；单测会校验清单与内容一致）
// 这个命令只读音频、不合成声音、不改生成账本；内容没变时清单文件也不会被重写。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTRY_SHOWCASE_ITEMS } from '../src/core/platform/entryShowcase.mjs';
import { catalogEntries } from '../src/core/voice/voice-catalog.mjs';
import { LedgerError, STATUS_LABEL, voiceAssetsFor, writeFileAtomic } from './voice-ledger.mjs';
import { SAMPLE_WORD, VOICES, voiceSignature } from './voices.mjs';

/** 游戏目录：平时就是本脚本所在的 game-client/；测试里用 DREAMTOWN_VOICE_HOME 指到一个临时副本（见 gen-voice.mjs） */
const HOME = process.env.DREAMTOWN_VOICE_HOME ? resolve(process.env.DREAMTOWN_VOICE_HOME) : fileURLToPath(new URL('../', import.meta.url));
const root = join(HOME, 'public');
const read = (name) => JSON.parse(readFileSync(join(root, 'content', `${name}.json`), 'utf8'));
const raw = {
  items: read('items'), skills: read('skills'), recipes: read('recipes'), npcs: read('npcs'),
  economy: read('economy'), scenes: read('scenes'), quests: read('quests'),
};

const inline = (assetId, renderer, key, width, height, anchor) => ({
  assetId,
  type: 'svg-inline',
  path: null,
  renderer,
  key,
  width,
  height,
  anchor,
  license: 'original',
  source: 'project',
  version: '1.0.0',
  status: 'ready',
});

const assets = [];
assets.push(inline('char.base', 'character', 'base', 320, 400, 'feet-center'));
for (const i of raw.items.items) assets.push(inline(i.assetId, 'item', i.id, 60, 60, 'center'));
for (const f of raw.items.furniture) assets.push(inline(f.assetId, 'furniture', f.id, f.artW, f.artH, 'bottom-center'));
for (const t of raw.items.roomThemes) assets.push(inline(t.assetId, 'roomTheme', t.id, 400, 360, 'top-left'));
for (const r of raw.recipes.recipes) assets.push(inline(r.assetId, 'food', r.id, 96, 96, 'bottom-center'));
for (const i of raw.recipes.ingredients) assets.push(inline(`ing.${i.id}`, 'ingredient', i.id, 48, 48, 'center'));
for (const n of raw.npcs.npcs) assets.push(inline(`npc.${n.id}`, 'npc', n.id, 100, 100, 'center'));
for (const p of raw.scenes.pets) assets.push(inline(`pet.${p.id}`, 'pet', p.id, 100, 100, 'bottom-center'));
for (const b of raw.scenes.photoBackgrounds) assets.push(inline(b.assetId, 'background', b.id, 320, 400, 'top-left'));
for (const s of raw.scenes.stickers) assets.push(inline(`sticker.${s.id}`, 'stickerFrame', s.id, 96, 96, 'center'));
// 界面小图标：与 src/renderers/icons.ts 里的 ICON 一一对应（单测会核对两边一致）
for (const icon of ['key', 'photo', 'party', 'star', 'math', 'abc', 'letter', 'coin', 'gem', 'lock', 'heart', 'sparkle', 'house', 'book', 'sound', 'mute']) {
  assets.push(inline(`ui.${icon}`, 'icon', icon, 48, 48, 'center'));
}

// 英语朗读：每套声音、每个「已入库且核对过」的片段一个条目（voiceAssetsFor，scripts/voice-ledger.mjs）。
// 一段能不能进清单由生成账本决定：账本里的记录、磁盘上的文件、语音目录当前的期望三者一致才是 ready。
// 没有文件、来源不明、文件和账本对不上、文本或参数改过了（过期）的片段都不进清单：运行时查不到就退回设备自带的语音，
// check-voice.mjs 负责报告。条目上的字节数、文本哈希和生成参数签名都抄自账本——也就是这段音频实际生成时的事实，
// 不按当前目录现算（以前「文件在就 ready、哈希按当前文本写」，改了文本再单独跑清单会把旧音频标成新版本）。
let catalog;
try {
  catalog = catalogEntries(raw);
} catch (error) {
  // 两个内容抢同一个片段 id、同一段英文有两种写法……清单不往下生成，原来的保持不变
  console.error(`素材清单没有更新（原来的清单保持不变）：语音目录建不起来。\n${error.message}`);
  process.exit(2);
}
let voiceEntries;
let count;
try {
  ({ assets: voiceEntries, count } = voiceAssetsFor({
    catalog,
    voices: VOICES,
    publicDir: root,
    ledgerDir: join(HOME, 'voice-ledger'),
  }));
} catch (error) {
  // 有音频却没有账本（或账本坏了）：不往下生成，原来的清单保持不变
  if (!(error instanceof LedgerError)) throw error;
  console.error(`素材清单没有更新（原来的清单保持不变）：${error.message}`);
  process.exit(1);
}
for (const [voiceId, tally] of Object.entries(count)) {
  const skipped = ['missing', 'stale', 'corrupt', 'unverified'].filter((key) => tally[key]);
  console.log(`${voiceId}：${tally.ready} 段进清单${skipped.length ? `；不进清单：${skipped.map((key) => `${STATUS_LABEL[key]} ${tally[key]}`).join('、')}` : ''}。`);
}
assets.push(...voiceEntries);

// 音效：小伙伴的真实叫声（public/assets/audio/sfx/）。来源和许可的完整说明见 public/assets/CREDITS.md 的「音效」一节；
// 和语音片段一样，没有文件的条目不进清单（运行时查不到就用合成提示音）。
const SFX = [
  { assetId: 'sfx.pet-cat', file: 'pet-cat.mp3', license: 'CC0', source: 'Freesound 479272「New Cat Meow 1」，作者 steffcaffrey' },
  { assetId: 'sfx.pet-dog', file: 'pet-dog.mp3', license: 'CC0', source: 'Freesound 583142「Puppy Bark」，作者 AntumDeluge' },
  { assetId: 'sfx.pet-rabbit', file: 'pet-rabbit.mp3', license: 'CC0', source: 'Wikimedia Commons「Rabbit oinks and squeaks」，作者 kessir' },
  { assetId: 'sfx.pet-duck', file: 'pet-duck.mp3', license: 'CC0', source: 'Freesound 418509「single quack from a duck」，作者 Mikes-MultiMedia' },
];
for (const sfx of SFX) {
  const path = `assets/audio/sfx/${sfx.file}`;
  const file = join(root, path);
  if (!existsSync(file)) continue;
  assets.push({ assetId: sfx.assetId, type: 'audio', path, status: 'ready', fallback: 'synth-tone', license: sfx.license, source: sfx.source, version: '1.0.0', kind: 'sfx', bytes: statSync(file).size });
}

// 51 号入口概念宣传图：从 ENTRY_SHOWCASE_ITEMS 唯一配置生成，以实际文件内容 SHA256 前 12 位作为版本，
// 保证替换同名图后缓存立即失效，且通过 kind: 'entry-showcase' 与游戏必需整包隔离。
for (const entry of ENTRY_SHOWCASE_ITEMS) {
  const file = join(root, entry.path);
  const exists = existsSync(file);
  const buf = exists ? readFileSync(file) : null;
  const version = buf ? createHash('sha256').update(buf).digest('hex').slice(0, 12) : '0';
  assets.push({
    assetId: entry.assetId,
    type: 'image',
    path: entry.path,
    width: 1200,
    height: 750,
    anchor: 'center',
    kind: 'entry-showcase',
    license: 'original',
    source: 'project-entry-showcase',
    version,
    status: exists ? 'ready' : 'pending',
    ...(buf ? { bytes: buf.length } : {}),
  });
}

assets.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));

// 声音清单：家长中心「英语用哪个声音读」里的选项就是它。status 看试听片段在不在
const voices = VOICES.map((voice) => ({
  id: voice.id,
  label: voice.label,
  lang: voice.lang,
  default: !!voice.default,
  sample: SAMPLE_WORD,
  status: voiceEntries.find((a) => a.assetId === `voice.${voice.id}.${SAMPLE_WORD}`)?.status ?? 'pending',
  role: voice.role,
  public: voice.public,
  gen: voiceSignature(voice),
  license: voice.license,
  source: voice.source,
}));

const manifest = {
  version: raw.items.version,
  note: '美术资源 ID（assetId）与游戏内容 ID 分离；替换图片时只改这里的 path，不需要改存档。voices 是英语朗读的声音包；voice.<声音>.<片段> 条目只列生成账本（scripts/voice-ledger.mjs）核对过的音频，带 bytes（字节数）、hash（朗读文本的哈希）、gen（生成参数签名）、category / tier / kind，这三项抄自账本，也就是音频实际生成时的事实；授权和来源见 voices 与 CREDITS.md。catalog 是语音目录的规模。清单条目多，写成不带缩进的紧凑格式。',
  catalog: { entries: catalog.length, tier1: catalog.filter((entry) => entry.tier === 1).length, tier2: catalog.filter((entry) => entry.tier === 2).length },
  voices,
  assets,
};
const changed = writeFileAtomic(join(root, 'assets/manifest.json'), JSON.stringify(manifest) + '\n');
console.log(`${changed ? '已更新' : '没有变化'}：${assets.length} assets（语音片段 ${voiceEntries.length} 段；语音目录共 ${catalog.length} 段）`);
