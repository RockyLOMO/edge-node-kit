export interface EntryShowcaseRawItem {
  readonly id: 'home' | 'town' | 'shopping' | 'money' | 'pets' | 'learning';
  readonly assetId: string;
  readonly path: string;
  readonly enTitle: string;
  readonly zhTitle: string;
  readonly enDescription: string;
  readonly zhDescription: string;
  readonly altEn: string;
  readonly altZh: string;
  readonly kind: 'concept';
  readonly sort: number;
}

export declare const ENTRY_SHOWCASE_ITEMS: readonly EntryShowcaseRawItem[];
