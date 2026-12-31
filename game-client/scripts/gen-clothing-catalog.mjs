#!/usr/bin/env node
/**
 * 55 号 §5：服饰目录生成器（ESM；纯函数 + 命令行）。
 *
 * 款式、英文名、中文名都在 src/renderers 的款式表里（单一来源），这里不另抄一份，只做三件事：
 *   1. 按配色表把每个基础款展开成目录项：首配色 P01 没有后缀，其余是 _p02 … _p20
 *      （只有 galaxy_ball、bow_gala、crystal_snow、midnight_comet 四款礼裙有 P09–P12）；
 *   2. 给每个目录项配价格、words / tags、grantPolicy、assetId 这些登记字段；
 *   3. 把它们合并进 game-client/public/content/items.json（--write），或核对磁盘上的目录和生成结果一致（--check）。
 *
 * Node 24 能直接 import .ts（类型擦除），所以这里读到的款式表和渲染器用的是同一份文件。
 * 不带参数运行只打印统计。
 *
 *   node scripts/gen-clothing-catalog.mjs            # 统计
 *   node scripts/gen-clothing-catalog.mjs --write    # 写入 public/content/items.json
 *   node scripts/gen-clothing-catalog.mjs --check    # 和磁盘上的 items.json 不一致时退出码 1
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GARMENT_DESIGNS, SHOE_DESIGNS, SOCK_DESIGNS } from '../src/renderers/actor/clothingArt.ts';
import { HAIR_DESIGNS, GRADIENT_HAIR_COLORS } from '../src/renderers/actor/hairArt.ts';
import { HEADWEAR_DESIGNS } from '../src/renderers/actor/headwearArt.ts';
import { HANDHELD_DESIGNS } from '../src/renderers/inventory/handheldDesigns.ts';
import { BASE_PALETTE_IDS, CLASSIC_BLONDE, CLOTHING_PALETTES, GALA_PALETTE_IDS, NEIGHBORHOOD_PALETTE_IDS, paletteSuffix, splitPaletteSuffix } from '../src/renderers/actor/clothingPalettes.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = resolve(HERE, '..', 'public', 'content');
const ITEMS_FILE = resolve(CONTENT_DIR, 'items.json');
const WORDS_FILE = resolve(CONTENT_DIR, 'skills.json');

/** 55 号 §6：只有这些基础款的 P01 是免费的初始可选服饰（其他配色照常售价） */
export const PLAN55_STARTER_FREE_IDS = new Set([
  'top_plain_star',
  'top_rainbow_stripe',
  'top_polo',
  'top_hoodie_star',
  'bottom_denim_shorts',
  'bottom_sport_shorts',
  'bottom_joggers',
  'bottom_academy_pleats',
  'dress_galaxy_ball',
  'dress_rainbow_ribbons',
  'dress_sailor_bow',
  'outerwear_varsity',
  'shoes_low_runner',
  'shoes_high_canvas',
  'socks_ankle_confetti',
  'socks_crew_stripes',
  'socks_knee_ribbon',
  'crown_baseball',
  'crown_headband_star',
]);

/** 四款礼裙才有 P09–P12 进阶配色 */
export const GALA_TWELVE_IDS = new Set(['dress_galaxy_ball', 'dress_bow_gala', 'dress_crystal_snow', 'dress_midnight_comet']);

/** @deprecated 配色表在 src/renderers/clothingPalettes.ts；这里转发给只读配色的调用方 */
export const PLAN55_PALETTES = Object.values(CLOTHING_PALETTES);
export const BASE_PALETTES = BASE_PALETTE_IDS.map((id) => CLOTHING_PALETTES[id]);
export const GALA_EXTRA_PALETTES = GALA_PALETTE_IDS.map((id) => CLOTHING_PALETTES[id]);

/** 目录项分组（§5 的表格） */
function groupOfDesign(design) {
  if (design.slot === 'shoes') return 'shoes';
  if (design.slot === 'socks') return 'socks';
  if (design.slot === 'top') return ['hoodie', 'sweater'].includes(design.family) ? 'topSweater' : 'topTee';
  if (design.slot === 'outerwear') return 'outerwear';
  if (design.slot === 'dress') {
    if (design.garmentKind === 'overalls') return 'overalls';
    if (design.garmentKind === 'onepiece') return 'onepiece';
    if (design.garmentKind === 'sport_set') return 'sportSet';
    return 'dressAndSkirt';
  }
  if (design.family === 'skirt') return 'dressAndSkirt';
  return design.legs === 'shorts' || design.legs === 'long_shorts' ? 'shorts' : 'pants';
}

/** §5.15 的默认价格（金币）：短裙 12、日常裙 18、礼裙 28；上衣 10；卫衣毛衣 14；外套 18；短裤 10；长裤 14；背带裤 18；睡衣特色 20；运动套装 18；鞋 12（高帮 / 靴 16）；袜 4 */
export function priceOfDesign(design) {
  const group = groupOfDesign(design);
  switch (group) {
    case 'dressAndSkirt':
      if (design.slot === 'bottom') return 12;
      return GALA_TWELVE_IDS.has(design.geometryId) ? 28 : 18;
    case 'topTee':
      return 10;
    case 'topSweater':
      return 14;
    case 'outerwear':
      return 18;
    case 'shorts':
      return 10;
    case 'pants':
      return 14;
    case 'overalls':
      return 18;
    case 'onepiece':
      return 20;
    case 'sportSet':
      return 18;
    case 'shoes':
      // 高帮鞋和靴子（含短靴）16，其余 12
      return design.cut === 'high' || design.cut === 'mid' || design.cut === 'boot' ? 16 : 12;
    case 'socks':
      return 4;
    default:
      throw new Error(`No price for ${design.geometryId}`);
  }
}

/**
 * 目录里的英文名和现有条目一样全小写（"pink dress"、"star lantern"）：语音片段 id 直接由 en 生成，只允许小写字母、数字、连字符。
 * 款式表里按方案原样留着 Title Case，这里只负责落盘时转小写。
 */
const catalogEn = (en) => en.toLowerCase();

/** 词汇表（skills.json 的 words[].id）；words 只能从这里取 */
function loadVocabulary() {
  const raw = JSON.parse(readFileSync(WORDS_FILE, 'utf8'));
  const ids = new Set((raw.words ?? []).map((w) => w.id));
  if (ids.size < 100) throw new Error(`skills.json looks wrong: only ${ids.size} words`);
  return ids;
}

const uniq = (values) => [...new Set(values.filter(Boolean))];

/** 从 ID 里认出来的题材单词和主题标签（星星 / 彩虹 / 花 / 夜空 / 冰 / 宠物……） */
const MOTIF_RULES = [
  [/star|constellation|comet|galaxy/, 'star'],
  [/galaxy|constellation|comet|midnight/, 'night'],
  [/rainbow/, 'rainbow'],
  [/flower|rose|daisy|sunflower|petal|garden|tulip|lily/, 'flower'],
  [/crystal|snow|ice/, 'ice'],
  [/tiara|gold/, 'gold'],
  [/candy/, 'candy'],
  [/bear|bunny|dino|cat|dog|duck|pet|teddy/, 'pet'],
  [/bow/, 'bow'],
  [/party/, 'birthday'],
  [/rain|umbrella/, 'rainy'],
];
const motifTagsOf = (id) => MOTIF_RULES.filter(([re]) => re.test(id)).map(([, tag]) => tag);

/** 裤腿长度的单词：长裤 long，短裤 short，没有裤腿（裙子 / 上衣）不写 */
const legsWord = (design) =>
  design.legs === 'pants' ? 'long' : design.legs === 'shorts' || design.legs === 'long_shorts' ? 'short' : '';
/** 裙长的单词：长裙 / 拖地 long，短裙 short，及膝不写 */
const skirtWord = (design) => (design.skirtLen === 'long' || design.skirtLen === 'floor' ? 'long' : design.skirtLen === 'mini' ? 'short' : '');
/** 袖长的单词：长袖 long，短袖 short，无袖不写 */
const sleeveWord = (design) => (design.sleeveLength === 'long' ? 'long' : design.sleeveLength === 'none' ? '' : 'short');

/**
 * 这一件该挂哪些词汇：配色色相 + 衣物名词（长短）+ 题材单词，全部要在词汇表里。
 * 词汇表里没有的外套 / 背带裤 / 套装这类名词不硬凑，只留能如实描述的那几个。
 */
function wordsOf(design, palette, extra = {}) {
  const id = design.geometryId;
  const nouns = [];
  if (design.slot === 'shoes') nouns.push(/sandal/.test(id) ? 'sandals' : 'shoes');
  else if (design.slot === 'socks') nouns.push('socks');
  else if (design.slot === 'crown') nouns.push(/tiara/.test(id) ? 'crown' : /headband/.test(id) ? 'headband' : /clip/.test(id) ? 'hair clip' : /earmuffs/.test(id) ? 'ear' : 'hat');
  else if (design.slot === 'top') nouns.push('shirt', sleeveWord(design));
  else if (design.slot === 'outerwear') nouns.push(sleeveWord(design));
  else if (design.slot === 'bottom') nouns.push(design.legs === 'skirt' ? 'dress' : legsWord(design));
  else if (design.slot === 'dress') nouns.push('dress', legsWord(design) || (design.garmentKind === 'sport_set' ? 'short' : skirtWord(design)));
  else if (design.slot === 'wand') nouns.push(...(extra.nouns ?? []));
  else if (design.slot === 'hairStyle') nouns.push('hair', design.length === 'long' ? 'long' : design.length === 'buzz' || design.length === 'short' ? 'short' : '', /curl/.test(design.bangs) ? 'curly' : '');
  else if (design.slot === 'hairColor') nouns.push('hair');
  const motifs = motifTagsOf(id).filter((tag) => ['star', 'rainbow', 'flower', 'bow'].includes(tag));
  return uniq([palette?.word, ...nouns, ...motifs, ...(extra.words ?? [])]);
}

/** 主题标签：配色色相 + 题材（时装秀主题靠它们匹配） */
const tagsOf = (id, palette, extraTags = []) => uniq([palette?.word, ...motifTagsOf(id), ...extraTags]);

const PINK = '#F472B6';
/** 渐变发色的色相单词 */
const COLOR_WORD_OF_TINT = { sunset: 'orange', ocean: 'blue', berry: 'pink', aurora_hair: 'rainbow' };

/**
 * 生成可配色目录及发型、渐变发色和手持物；每款名字和版型只取自渲染器定义。
 * 不读磁盘（词汇表除外），结果稳定，可以单独 import 给测试和核对脚本用。
 */
export function generatePlan55Catalog() {
  const vocabulary = loadVocabulary();
  const checkWords = (words, id) => {
    for (const word of words) if (!vocabulary.has(word)) throw new Error(`${id}: word "${word}" is not in skills.json`);
    return words;
  };

  const baseDesigns = [];
  const items = [];
  const colorable = [...GARMENT_DESIGNS, ...SHOE_DESIGNS, ...SOCK_DESIGNS].map((design) => ({
    design, slot: design.slot,
    palettes: design.neighborhoodStarter ? NEIGHBORHOOD_PALETTE_IDS : BASE_PALETTE_IDS,
  }));
  for (const design of HEADWEAR_DESIGNS) colorable.push({ design, slot: 'crown', palettes: BASE_PALETTE_IDS });

  for (const { design, slot, palettes } of colorable) {
    const price = slot === 'crown' ? design.price : priceOfDesign(design);
    const free = design.neighborhoodStarter ?? (PLAN55_STARTER_FREE_IDS.has(design.geometryId) ? 'P01' : undefined);
    if (free && !palettes.includes(free)) throw new Error(`Unknown starter palette ${free} for ${design.geometryId}`);
    const group = slot === 'crown' ? 'crown' : groupOfDesign(design);
    baseDesigns.push({
      group,
      id: design.geometryId,
      geometryId: design.geometryId,
      slot,
      garmentKind: design.garmentKind ?? slot,
      en: design.en,
      zh: design.zh,
      price,
      palettes: GALA_TWELVE_IDS.has(design.geometryId) ? [...palettes, ...GALA_PALETTE_IDS] : palettes,
      ...(design.legs === 'pants' ? { tuckInBoot: design.tuckInBoot } : {}),
      ...(design.cut ? { footwearCut: design.cut } : {}),
      ...(design.height ? { sockHeight: design.height } : {}),
    });
    for (const paletteId of baseDesigns.at(-1).palettes) {
      const palette = CLOTHING_PALETTES[paletteId];
      const id = `${design.geometryId}${paletteSuffix(paletteId)}`;
      const paid = paletteId !== free;
      const entry = {
        id,
        slot,
        garmentKind: design.garmentKind ?? slot,
        geometryId: design.geometryId,
        paletteId,
        ...(paid ? {} : { starterAvailable: true }),
        en: catalogEn(design.en),
        zh: design.zh,
        price: paid ? price : 0,
        color: palette.primary,
        accent: palette.accent,
        shade: palette.shade,
        ...(design.garmentKind === 'shoes' ? { footwearCut: design.cut } : {}),
        ...(design.garmentKind === 'socks' ? { sockHeight: design.height } : {}),
        ...(design.legs === 'pants' ? { tuckInBoot: design.tuckInBoot } : {}),
        recommendedFor: [...design.recommendedFor],
        outfitTags: [...design.outfitTags],
        grantPolicy: paid ? 'paid' : 'free_all',
        paletteEn: palette.en,
        paletteZh: palette.zh,
        words: checkWords(wordsOf({ ...design, slot }, palette), id),
        tags: tagsOf(design.geometryId, palette),
        assetId: `item.${id}`,
      };
      items.push(entry);
    }
  }

  const hairStyles = HAIR_DESIGNS.map((design) => {
    const id = design.geometryId;
    return {
      id,
      slot: 'hairStyle',
      garmentKind: 'hair',
      geometryId: id,
      en: catalogEn(design.en),
      zh: design.zh,
      // 创建时的免费发型和原有的免费发型一样是 0 价（自动拥有）；其余只能由美容院服务解锁，
      // 价格字段是服务价（简单剪发 6、编发 8、卷发 / 复杂造型 10），不上商店价签
      price: design.starter ? 0 : design.servicePrice,
      color: CLASSIC_BLONDE.color,
      accent: PINK,
      hairStyle: design.style,
      recommendedFor: [...design.recommendedFor],
      grantPolicy: design.starter ? 'free_all' : 'service_only',
      ...(design.starter ? { starterAvailable: true } : {}),
      words: checkWords(wordsOf({ ...design, slot: 'hairStyle' }), id),
      tags: [],
      assetId: `item.${id}`,
    };
  });

  const hairColors = GRADIENT_HAIR_COLORS.map((tint) => ({
    id: tint.geometryId,
    slot: 'hairColor',
    garmentKind: 'hair',
    geometryId: tint.geometryId,
    en: catalogEn(tint.en),
    zh: tint.zh,
    price: tint.price,
    color: tint.color,
    accent: tint.accent,
    shade: tint.shade,
    gradient: tint.gradient,
    grantPolicy: 'service_only',
    words: checkWords(wordsOf({ slot: 'hairColor', geometryId: tint.gradient }, null, { words: [COLOR_WORD_OF_TINT[tint.gradient]] }), tint.geometryId),
    tags: [COLOR_WORD_OF_TINT[tint.gradient]],
    assetId: `item.${tint.geometryId}`,
  }));

  const handhelds = HANDHELD_DESIGNS.map((design) => {
    const id = design.geometryId;
    return {
      id,
      slot: 'wand',
      garmentKind: 'handheld',
      geometryId: id,
      en: catalogEn(design.en),
      zh: design.zh,
      price: design.price,
      color: design.color,
      accent: design.accent,
      outfitTags: [...design.outfitTags],
      grantPolicy: 'paid',
      words: checkWords(wordsOf({ slot: 'wand', geometryId: id }, null, { nouns: id.includes('wand') ? ['wand'] : [] }), id),
      tags: tagsOf(id, null),
      assetId: `item.${id}`,
    };
  });

  // 发型和手持物不按配色展开
  for (const design of HAIR_DESIGNS) {
    baseDesigns.push({ group: 'hair', id: design.geometryId, geometryId: design.geometryId, slot: 'hairStyle', garmentKind: 'hair', en: design.en, zh: design.zh, price: design.servicePrice, palettes: [] });
  }
  for (const design of HANDHELD_DESIGNS) {
    baseDesigns.push({ group: 'handheld', id: design.geometryId, geometryId: design.geometryId, slot: 'wand', garmentKind: 'handheld', en: design.en, zh: design.zh, price: design.price, palettes: [] });
  }
  const byGroup = {};
  for (const design of baseDesigns) byGroup[design.group] = (byGroup[design.group] ?? 0) + 1;

  const entries = [...items, ...hairStyles, ...hairColors, ...handhelds];
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`Duplicate catalog id ${entry.id}`);
    if (entry.id.length > 40 || !/^[a-z0-9_]+$/i.test(entry.id)) throw new Error(`Bad catalog id ${entry.id}`);
    seen.add(entry.id);
  }

  return {
    baseDesigns,
    items,
    hairStyles,
    hairColors,
    handhelds,
    stats: {
      baseDesignCount: baseDesigns.length,
      byGroup,
      expandedClothingItemCount: items.length,
      hairStyleCount: hairStyles.length,
      hairColorCount: hairColors.length,
      handheldCount: handhelds.length,
      totalCatalogEntries: entries.length,
    },
  };
}

/** 这一条是不是 55 号生成的（基础款 ID 在款式表里） */
function isPlan55Entry(entry, baseIds) {
  return baseIds.has(splitPaletteSuffix(entry.id).baseId);
}

/** 把 55 号的目录并进现有目录：旧条目原样保留（只去掉上一次生成的 55 号条目），55 号的按生成顺序接在后面 */
export function mergeIntoCatalog(existing, catalog) {
  const baseIds = new Set(catalog.baseDesigns.map((d) => d.geometryId));
  for (const id of [...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds].map((e) => e.id)) baseIds.add(id);
  const legacy = existing.items.filter((entry) => !isPlan55Entry(entry, baseIds));
  const legacyIds = new Set(legacy.map((entry) => entry.id));
  const generated = [...catalog.items, ...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds];
  const clash = generated.filter((entry) => legacyIds.has(entry.id)).map((entry) => entry.id);
  if (clash.length) throw new Error(`Catalog ids claimed by Plan 55 already exist as legacy items: ${clash.join(', ')}`);
  return { ...existing, items: [...legacy, ...generated] };
}

function readCatalogFile() {
  if (!existsSync(ITEMS_FILE)) throw new Error(`items.json not found at ${ITEMS_FILE}`);
  return readFileSync(ITEMS_FILE, 'utf8');
}

/** 磁盘上的 items.json 里哪些条目和生成结果对不上（多了、少了、字段不同）；一致时返回空数组 */
export function diffAgainstDisk(catalog) {
  const disk = JSON.parse(readCatalogFile()).items;
  const baseIds = new Set(catalog.baseDesigns.map((d) => d.geometryId));
  for (const id of [...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds].map((e) => e.id)) baseIds.add(id);
  const onDisk = new Map(disk.filter((entry) => isPlan55Entry(entry, baseIds)).map((entry) => [entry.id, entry]));
  const problems = [];
  for (const entry of [...catalog.items, ...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds]) {
    const found = onDisk.get(entry.id);
    if (!found) problems.push(`missing ${entry.id}`);
    else if (JSON.stringify(found) !== JSON.stringify(entry)) problems.push(`stale ${entry.id}`);
  }
  const generatedIds = new Set([...catalog.items, ...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds].map((e) => e.id));
  for (const id of onDisk.keys()) if (!generatedIds.has(id)) problems.push(`orphan ${id}`);
  return problems;
}

function main(argv) {
  const catalog = generatePlan55Catalog();
  const { stats } = catalog;
  if (argv.includes('--write')) {
    const raw = readCatalogFile();
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const next = mergeIntoCatalog(JSON.parse(raw), catalog);
    writeFileSync(ITEMS_FILE, `${JSON.stringify(next, null, 2).replace(/\n/g, eol)}${eol}`);
    console.log(`wrote ${ITEMS_FILE}: ${next.items.length} items (${stats.totalCatalogEntries} from Plan 55)`);
    return 0;
  }
  if (argv.includes('--check')) {
    const problems = diffAgainstDisk(catalog);
    if (problems.length) {
      console.error(`items.json is out of date (${problems.length}):`);
      for (const problem of problems.slice(0, 40)) console.error(`  ${problem}`);
      return 1;
    }
    console.log(`items.json matches the generator (${stats.totalCatalogEntries} Plan 55 entries)`);
    return 0;
  }
  console.log(JSON.stringify(stats, null, 2));
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
