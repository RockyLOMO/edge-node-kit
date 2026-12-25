import type { ClothingPalette, ClothingPaletteId } from '../src/renderers/actor/clothingPalettes.ts';
import type { GarmentKind, GrantPolicy, ShoeCut, SockHeight } from '../../shared/actor/clothing';
import type { BodyType, ClothingSlot } from '../src/core/types';

export type Plan55Group =
  | 'dressAndSkirt'
  | 'topTee'
  | 'topSweater'
  | 'outerwear'
  | 'shorts'
  | 'pants'
  | 'overalls'
  | 'onepiece'
  | 'sportSet'
  | 'shoes'
  | 'socks'
  | 'crown'
  | 'hair'
  | 'handheld';

/** 146 个基础设计之一：不按配色展开的那一条（发型、手持物 palettes 为空） */
export interface Plan55BaseDesign {
  group: Plan55Group;
  id: string;
  geometryId: string;
  slot: ClothingSlot;
  garmentKind: GarmentKind;
  en: string;
  zh: string;
  /** 默认售价（§5.15）；免费初始款的 P01 目录项价格是 0 */
  price: number;
  palettes: readonly ClothingPaletteId[];
  tuckInBoot?: boolean;
  footwearCut?: ShoeCut;
  sockHeight?: SockHeight;
}

/** items.json 里的一条 55 号目录项 */
export interface Plan55CatalogItem extends Plan55BaseDesign {
  /** 首配色没有后缀，其余是 _p02 … _p12 */
  id: string;
  paletteId: ClothingPaletteId;
  /** 价格 0 且 grantPolicy 是 free_all / starter_choice */
  starterAvailable?: boolean;
  grantPolicy: GrantPolicy;
  paletteEn: string;
  paletteZh: string;
  color: string;
  accent?: string;
  shade?: string;
  trim?: string;
  gradient?: string;
  hairStyle?: string;
  recommendedFor?: readonly BodyType[];
  outfitTags?: readonly string[];
  words: readonly string[];
  tags: readonly string[];
  assetId: string;
}

export interface Plan55CatalogResult {
  baseDesigns: Plan55BaseDesign[];
  /** 928 个可配色目录项：衣装鞋袜 800 + 头饰 128 */
  items: Plan55CatalogItem[];
  hairStyles: Plan55CatalogItem[];
  hairColors: Plan55CatalogItem[];
  handhelds: Plan55CatalogItem[];
  stats: {
    baseDesignCount: number;
    byGroup: Record<Plan55Group, number>;
    expandedClothingItemCount: number;
    hairStyleCount: number;
    hairColorCount: number;
    handheldCount: number;
    totalCatalogEntries: number;
  };
}

export declare const PLAN55_PALETTES: ClothingPalette[];
export declare const BASE_PALETTES: ClothingPalette[];
export declare const GALA_EXTRA_PALETTES: ClothingPalette[];
export declare const PLAN55_STARTER_FREE_IDS: Set<string>;
export declare const GALA_TWELVE_IDS: Set<string>;
export declare function priceOfDesign(design: { geometryId: string; slot: string; garmentKind?: string; family?: string; legs?: string; cut?: string }): number;
export declare function generatePlan55Catalog(): Plan55CatalogResult;
export declare function mergeIntoCatalog(existing: { items: unknown[] } & Record<string, unknown>, catalog: Plan55CatalogResult): { items: unknown[] } & Record<string, unknown>;
export declare function diffAgainstDisk(catalog: Plan55CatalogResult): string[];
