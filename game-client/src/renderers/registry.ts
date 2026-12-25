/**
 * 素材注册表：内容里的每个 assetId 都经由素材清单（manifest）解析到具体的渲染器。
 * 想把某件物品换成手绘图片时，只改清单里的条目，内容和存档都不用动。
 */
import type { Content, ManifestEntry } from '../core/content';
import type { Expression, Look, PetKind, Pose, Species } from '../core/types';
import type { BagDefId } from '../core/inventory/inventory';
import { BAG_DEF_MAP } from '../core/inventory/inventory';
import { renderBagIconSVG } from './inventory/bagArt';
import { renderCharacterSVG } from './actor/character';
import { renderItemIconSVG } from './inventory/items';
import { foodArt } from './kitchen/food';
import { renderFurnitureSVG } from './home/furniture';
import { renderNpcAvatarSVG } from './actor/npcs';
import { renderPetSVG } from './actor/pets';
import { renderBackgroundSVG } from './backgrounds';
import { renderIconSVG, renderStickerSVG } from './icons';
import { DOUBLE_DOOR_THEMES, renderDoubleDoorSVG } from './objects/door';
import { renderSkuThumbnailSVG } from './fixtures/marketFixtures';
import type { RoomTheme, StickerDef } from '../core/types';
import { ROOM_THEME_MOTIFS } from './home/roomScene';

export interface ArtOptions {
  size?: number;
  toppings?: string[];
  accent?: string;
  state?: Record<string, string | boolean>;
  action?: string;
  accessory?: string;
  sleeping?: boolean;
  happy?: boolean;
  look?: Look;
  expression?: Expression;
  pose?: Pose;
  still?: boolean;
  locked?: boolean;
  species?: Species;
  label?: string;
  /** Doc 39 M4 / Doc 40：物理包具皮肤、装满率、门开合比例与世界/缩略图变体 */
  skinId?: string;
  fullRatio?: number;
  open?: boolean;
  openRatio?: number;
  doorTheme?: 'market' | 'bank';
  fallbackEmoji?: string;
}

function missing(assetId: string): string {
  return `<svg width="48" height="48" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" class="art-missing" data-missing="${assetId}"><rect x="4" y="4" width="40" height="40" rx="8" fill="#F1F5F9" stroke="#CBD5E1" stroke-width="2" stroke-dasharray="4 3"/><path d="M16 32 L32 16 M16 16 L32 32" stroke="#94A3B8" stroke-width="2.4" stroke-linecap="round"/></svg>`;
}

function roomThemeSVG(key: string, theme: RoomTheme | undefined): string {
  const motif = theme && ROOM_THEME_MOTIFS[key]?.(theme.wallPattern);
  if (motif) {
    return `<svg width="120" height="108" viewBox="0 0 120 108" xmlns="http://www.w3.org/2000/svg" data-theme="${key}" class="theme-svg"><rect width="120" height="72" fill="${theme.wall}"/><rect y="72" width="120" height="36" fill="${theme.floor}"/><path d="M0 85H120M0 98H120" stroke="${theme.floorLine}"/><g transform="translate(1 2) scale(.82)">${motif}</g><g transform="translate(86 2) scale(.82)">${motif}</g><g transform="translate(1 34) scale(.82)">${motif}</g><g transform="translate(86 34) scale(.82)">${motif}</g><rect x="40" y="16" width="40" height="40" rx="6" fill="#E0F2FE" stroke="#FFF" stroke-width="3"/><path d="M60 17V55M41 36H79" stroke="#FFF" stroke-width="2"/><path d="M40 16H50L45 58H38ZM80 16H70L75 58H82Z" fill="${theme.curtain}"/></svg>`;
  }
  // 房间主题缩略图：墙 + 地板 + 窗，颜色取自内容
  return `<svg width="120" height="108" viewBox="0 0 120 108" xmlns="http://www.w3.org/2000/svg" data-theme="${key}" class="theme-svg"><rect width="120" height="72" fill="currentColor"/><rect y="72" width="120" height="36" fill="#FAD9B8"/><rect x="40" y="16" width="40" height="40" rx="6" fill="#E0F2FE" stroke="#FFFFFF" stroke-width="3"/><path d="M60 16 L60 56 M40 36 L80 36" stroke="#FFFFFF" stroke-width="2"/><rect x="14" y="52" width="24" height="22" rx="4" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="2"/></svg>`;
}

/** 某张贴纸中间的图案 */
export function stickerInnerSvg(content: Content, sticker: StickerDef): string {
  const a = sticker.art;
  switch (a.src) {
    case 'icon':
      return renderIconSVG(a.id ?? 'sparkle', 48);
    case 'food': {
      const def = content.raw.recipes.recipes.find((r) => r.id === a.id);
      return def ? foodArt(content, def.assetId, { size: 52 }) : '';
    }
    case 'item':
      return a.id ? renderItemIconSVG(content.item(a.id)!, 52) : '';
    case 'npc': {
      const npc = content.npcs.get(a.id ?? '');
      return npc ? renderNpcAvatarSVG(npc.species, true, 54, npc.id) : '';
    }
    case 'pet': {
      const kind = (a.kind ?? 'cat') as PetKind;
      const def = content.petDef(kind);
      return def ? renderPetSVG(kind, def, { size: 56, happy: true }) : '';
    }
    case 'furn': {
      const def = content.furniture.get(a.id ?? '');
      return def ? renderFurnitureSVG(def) : '';
    }
  }
}

export function renderSticker(content: Content, stickerId: string, opts: { locked?: boolean; size?: number } = {}): string {
  const sticker = content.stickers.get(stickerId);
  if (!sticker) return missing(`sticker.${stickerId}`);
  return renderStickerSVG(stickerInnerSvg(content, sticker), { ...opts, ring: ['#F9A8D4', '#A78BFA', '#6EE7B7', '#FCD34D', '#93C5FD'][stickerId.length % 5] });
}

/** 把资源 id 渲染成 SVG 字符串（含 manifest 条目与共享世界参数化资产分派） */
export function artSvg(content: Content, assetId: string, opts: ArtOptions = {}): string {
  const entry: ManifestEntry | undefined = content.assets.get(assetId);
  if (!entry) {
    // 扩展公共注册表分派：物理包具、超市 SKU 缩略图与公共参数化双扇门，不创建第二套平行注册表
    if (BAG_DEF_MAP.has(assetId as BagDefId)) {
      return renderBagIconSVG(assetId as BagDefId, opts.skinId, opts.size ?? 44, opts.fullRatio ?? 0);
    }
    if (assetId.startsWith('sku.') || assetId.startsWith('market.sku.')) {
      const skuId = assetId.replace(/^(?:market\.)?sku\./, '');
      return renderSkuThumbnailSVG(skuId, opts.fallbackEmoji ?? '🧺', opts.size ?? 36);
    }
    if (
      assetId === 'shared.object.double_door' ||
      assetId === 'market.fixture.door' ||
      assetId === 'bank.fixture.door'
    ) {
      const isBank = opts.doorTheme === 'bank' || assetId === 'bank.fixture.door';
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-60 -130 120 136" width="${opts.size ?? 96}" height="${opts.size ?? 108}" aria-hidden="true">${renderDoubleDoorSVG({
        assetId,
        labelEn: opts.label ?? (isBank ? 'STARLIGHT BANK' : 'ENTRANCE'),
        open: opts.open,
        openRatio: opts.openRatio,
        theme: isBank ? DOUBLE_DOOR_THEMES.bank() : DOUBLE_DOOR_THEMES.market(opts.accent ?? '#10B981'),
      })}</svg>`;
    }
    return missing(assetId);
  }
  const key = entry.key ?? '';
  if (entry.type !== 'svg-inline') return ''; // 图片素材由 artNode 用 <img> 显示
  switch (entry.renderer) {
    case 'character':
      return opts.look ? renderCharacterSVG(opts.look, content, opts) : '';
    case 'item': {
      const item = content.item(key);
      return item ? renderItemIconSVG(item, opts.size) : missing(assetId);
    }
    case 'furniture': {
      const def = content.furniture.get(key);
      return def ? renderFurnitureSVG(def, { accent: opts.accent, state: opts.state }) : missing(assetId);
    }
    case 'roomTheme':
      return roomThemeSVG(key, content.roomThemes.get(key));
    case 'food':
    case 'ingredient':
      return foodArt(content, assetId, opts) || missing(assetId);
    case 'npc': {
      const npc = content.npcs.get(key);
      return npc ? renderNpcAvatarSVG(npc.species, opts.happy, opts.size, npc.id) : missing(assetId);
    }
    case 'pet': {
      const def = content.petDef(key);
      return def ? renderPetSVG(key as PetKind, def, opts) : missing(assetId);
    }
    case 'background':
      return renderBackgroundSVG(key);
    case 'stickerFrame':
      return renderSticker(content, key, { locked: opts.locked, size: opts.size });
    case 'icon':
      return renderIconSVG(key, opts.size);
  }
  return missing(assetId);
}

/** 图片类素材的地址（清单里 type = image 时使用） */
export function imagePath(entry: ManifestEntry | undefined, base: string): string | null {
  return entry && entry.type === 'image' && entry.path ? `${base}${entry.path}` : null;
}
