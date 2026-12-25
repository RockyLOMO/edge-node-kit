/**
 * 双场景内容与英语/导航/锚点自动化静态审计模块（Doc 36 M10 · T48–T54）。
 *
 * 纯逻辑模块，零 DOM / 存储 / 网络依赖，供 Vitest 与 Node 脚本复用：
 * 1. 小屋 64 件家具映射覆盖率与对应 SPEECH GROUP 完整性；
 * 2. 小屋内置设施与 8 件小物品名词与锚点合法性；
 * 3. 超市 14 SKU、9 展台、所有出生点/排队点/出口在寻路网格上的可达性；
 * 4. 全量英语句子与 14×5 购物请求句法守门（禁止 "I need pee"、"Pupu"、"tomatos"、"fishs"、"milks"、"cheeses"）；
 * 5. 超市家居/主题报价单禁止出现硬编码 "Room Theme" 占位名。
 */
import type { Content } from '../content';
import { BUILT_IN_HOME_OBJECTS, furnitureWordEn } from '../home/homeObjects';
import { SCENE_ITEM_DEFS } from '../interaction/object';
import { SUPERMARKET_ITEMS } from '../inventory/shopCatalog';
import {
  MARKET_ANCHORS,
  MARKET_SKU_SLOTS,
  MARKET_STATIONS,
  buildMarketEntityNav,
  buildMarketEntityRegistry,
} from './supermarket/marketCatalog';
import { MARKET_NPC_STANDS, marketAccessSegments } from './supermarket/marketLayout';
import { resolveSupermarketOffer } from './supermarket/marketCommerce';
import { planApproachPath } from './navigation/spatialAnchors';
import {
  ACTION_SPEECH_GROUPS,
  EXTRA_OBJECT_NOUNS,
  HOME_FURNITURE_ACTION_MAP,
  SUPERMARKET_SKU_UNITS,
  formatCoinPriceVariants,
  formatSkuRequestVariants,
} from './voice/speechGroups.mjs';

export interface ContentAuditReport {
  readonly ok: boolean;
  readonly furnitureCount: number;
  readonly builtInCount: number;
  readonly sceneItemCount: number;
  readonly marketSkuCount: number;
  readonly marketStationCount: number;
  readonly speechGroupCount: number;
  readonly errors: readonly string[];
}

const FORBIDDEN_ENGLISH_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: 'broken-need-pee', re: /\bI need pee\b/i },
  { label: 'broken-pupu', re: /\bpupu\b/i },
  { label: 'broken-tomatos', re: /\btomatos\b/i },
  { label: 'broken-fishs', re: /\bfishs\b/i },
  { label: 'broken-milks', re: /\bmilks\b/i },
  { label: 'broken-cheeses', re: /\bcheeses\b/i },
  { label: 'broken-room-theme-placeholder', re: /^Room Theme$/i },
];

function checkEnglishLine(source: string, en: string, errors: string[]): void {
  const trimmed = en.trim();
  if (!trimmed) {
    errors.push(`[empty-en] ${source}`);
    return;
  }
  for (const rule of FORBIDDEN_ENGLISH_PATTERNS) {
    if (rule.re.test(trimmed)) {
      errors.push(`[${rule.label}] ${source}: "${trimmed}"`);
    }
  }
}

export function runDualSceneContentAudit(content: Content): ContentAuditReport {
  const errors: string[] = [];

  // 1. 小屋全部家具映射与英语名词检查
  for (const def of content.furniture.values()) {
    const entry = HOME_FURNITURE_ACTION_MAP[def.id];
    if (!entry) {
      errors.push(`[furniture-map-missing] ${def.id}`);
    } else if (!entry.actions.length) {
      errors.push(`[furniture-actions-empty] ${def.id}`);
    } else {
      for (const groupId of entry.actions) {
        if (!ACTION_SPEECH_GROUPS[groupId]) {
          errors.push(`[furniture-group-missing] ${def.id} -> ${groupId}`);
        }
      }
    }
    checkEnglishLine(`furniture:${def.id}`, furnitureWordEn(def), errors);
  }

  // 2. 小屋内置设施 + 8 件场景小物品
  for (const obj of BUILT_IN_HOME_OBJECTS) {
    if (!obj.wordZh.trim()) errors.push(`[builtin-empty-zh] ${obj.id}`);
    checkEnglishLine(`builtin:${obj.id}`, obj.wordEn, errors);
  }
  for (const item of SCENE_ITEM_DEFS) {
    if (!item.zh.trim()) errors.push(`[scene-item-empty-zh] ${item.id}`);
    checkEnglishLine(`sceneItem:${item.id}`, item.en, errors);
  }
  for (const noun of EXTRA_OBJECT_NOUNS) {
    if (!noun.zh.trim()) errors.push(`[extra-noun-empty-zh] ${noun.key}`);
    checkEnglishLine(`extraNoun:${noun.key}`, noun.en, errors);
  }

  // 3. 动作语音组全部变体句法检查
  const speechGroups = Object.values(ACTION_SPEECH_GROUPS);
  for (const g of speechGroups) {
    if (!g.variants.length) {
      errors.push(`[speech-group-empty] ${g.id}`);
      continue;
    }
    for (const v of g.variants) {
      checkEnglishLine(`speechGroup:${g.id}:${v.id}`, v.en, errors);
      if (!v.zh.trim()) errors.push(`[speech-group-empty-zh] ${g.id}:${v.id}`);
    }
  }

  // 4. 超市 14 SKU 覆盖、量词、1–5 数量句法及价签句法
  const slotById = new Map(MARKET_SKU_SLOTS.map((s) => [s.item.id, s]));
  for (const item of SUPERMARKET_ITEMS) {
    if (!slotById.has(item.id)) {
      errors.push(`[market-sku-slot-missing] ${item.id}`);
    }
    if (!SUPERMARKET_SKU_UNITS[item.id]) {
      errors.push(`[market-sku-unit-missing] ${item.id}`);
    }
    if (!Number.isInteger(item.price) || item.price <= 0) {
      errors.push(`[market-sku-invalid-price] ${item.id}=${item.price}`);
    }
    checkEnglishLine(`marketSku:${item.id}`, item.en, errors);
    for (let qty = 1; qty <= 5; qty += 1) {
      const variants = formatSkuRequestVariants(item.id, qty);
      if (variants.length < 2) {
        errors.push(`[market-sku-few-variants] ${item.id}x${qty}`);
      }
      for (const v of variants) {
        checkEnglishLine(`marketRequest:${item.id}x${qty}:${v.id}`, v.en, errors);
      }
    }
  }
  for (let coins = 2; coins <= 9; coins += 1) {
    const pv = formatCoinPriceVariants(coins);
    if (pv.length < 2) errors.push(`[market-price-few-variants] ${coins}`);
    for (const v of pv) checkEnglishLine(`marketPrice:${coins}:${v.id}`, v.en, errors);
  }

  // 5. 门洞视为开放时，使用来自实体的细格校验所有设施、SKU 和 NPC 站位。
  const grid = buildMarketEntityNav(buildMarketEntityRegistry()).inflated;
  const origin = MARKET_ANCHORS.playerSpawn;

  const checkReachable = (label: string, target: { readonly x: number; readonly y: number }) => {
    for (const { from, to } of marketAccessSegments(origin, target)) {
      if (planApproachPath(grid, from, [to]).status === 'unreachable') {
        errors.push(`[market-unreachable] ${label} (${from.x}, ${from.y}) → (${to.x}, ${to.y})`);
      }
    }
  };

  for (const key of ['entranceSpawn', 'playerSpawn', 'petSpawn', 'customerQueue', 'exitTarget'] as const) {
    checkReachable(`anchor:${key}`, MARKET_ANCHORS[key]);
  }
  for (const [id, stand] of Object.entries(MARKET_NPC_STANDS)) {
    checkReachable('npc-anchor:' + id, stand);
  }
  for (const st of MARKET_STATIONS) {
    checkReachable(`station:${st.id}`, { x: st.standX, y: st.standY });
  }
  for (const slot of MARKET_SKU_SLOTS) {
    checkReachable(`sku:${slot.item.id}`, { x: slot.standX, y: slot.standY });
  }

  // 6. 超市家居与主题报价禁止 "Room Theme" 占位名
  for (const theme of content.roomThemes.values()) {
    const offer = resolveSupermarketOffer('theme', theme.id, content);
    if (!offer) {
      errors.push(`[theme-offer-missing] ${theme.id}`);
    } else {
      checkEnglishLine(`themeOffer:${theme.id}`, offer.en, errors);
      if (!offer.zh.trim()) errors.push(`[theme-offer-empty-zh] ${theme.id}`);
    }
  }
  for (const f of content.furniture.values()) {
    const offer = resolveSupermarketOffer('furniture', f.id, content);
    if (!offer) {
      errors.push(`[furniture-offer-missing] ${f.id}`);
    } else {
      checkEnglishLine(`furnitureOffer:${f.id}`, offer.en, errors);
    }
  }

  return {
    ok: errors.length === 0,
    furnitureCount: content.furniture.size,
    builtInCount: BUILT_IN_HOME_OBJECTS.length,
    sceneItemCount: SCENE_ITEM_DEFS.length,
    marketSkuCount: SUPERMARKET_ITEMS.length,
    marketStationCount: MARKET_STATIONS.length,
    speechGroupCount: speechGroups.length,
    errors,
  };
}
