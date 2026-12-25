import {
  FASHION_COLORS, FASHION_CUTS, FASHION_PET_VARIANT_SPECS, accessoryReference, designOf, fashionTags, sortedFashionPieces,
  pieceReference, isFashionPiece, MAX_FASHION_PIECES, type FashionDesign, type FashionPiece, type FashionPetVariant,
} from '../../../../shared/actor/fashionDesign';
import type { InventoryRecord, ItemDef, PetKind } from '../types';

/** Refuse malformed or foreign authoritative views. Never truncate a current collection into a partial replacement. */
export function validPieceProjection(value: unknown, ownerId: string): value is FashionPiece[] {
  if (!Array.isArray(value) || value.length > MAX_FASHION_PIECES) return false;
  const seen = new Set<string>();
  for (const piece of value) {
    if (!isFashionPiece(piece, ownerId) || seen.has(piece.pieceId)) return false;
    seen.add(piece.pieceId);
  }
  return true;
}

export function designItem(design: FashionDesign, id = 'fashion_preview'): ItemDef {
  const { cutId, colorIndex } = design;
  const { en, zh, slot } = FASHION_CUTS[cutId];
  return {
    id, geometryId: FASHION_CUTS[cutId].geometryId, en, zh, slot, words: [], tags: fashionTags(design), price: 0,
    grantPolicy: 'starter_choice', color: FASHION_COLORS[colorIndex],
    accent: colorIndex === 18 ? '#f2becd' : '#fff3dc', shade: '#97566b', assetId: 'fashion.' + cutId,
    fashionDesign: designOf(design),
  };
}

export function petDesignItem(item: ItemDef, variant: FashionPetVariant, id = 'fashion_preview_companion'): ItemDef {
  const { petKind, en, zh, assetId } = FASHION_PET_VARIANT_SPECS[variant];
  return { ...item, id, en, zh, geometryId:id, assetId, slot:'petAcc', fashionPet:petKind };
}

type PieceInventory = Pick<InventoryRecord,'characterId' | 'fashionPieces' | 'fashionNpcProofs'>;
export const residentDesignKey = (jobId: string) => 'resident-design:' + jobId;


/** Derive only this actor's bounded materialized catalogue. The static shop catalogue stays untouched. */
export class PieceProjection {
  private inventory?: () => PieceInventory | undefined;
  private cached?: readonly FashionPiece[];
  private owner?: string;
  private items = new Map<string, ItemDef>();
  private pets = new Map<PetKind, Map<string, ItemDef>>();
  bind(source: () => PieceInventory | undefined) {
    this.inventory = source;
    this.cached = undefined;
    this.owner = undefined;
    this.items.clear();
    this.pets.clear();
  }
  private update() {
    const inv = this.inventory?.();
    if (inv?.characterId === this.owner && inv?.fashionPieces === this.cached) return;
    this.cached = inv?.fashionPieces;
    this.owner = inv?.characterId;
    this.items.clear();
    this.pets.clear();
    if (!inv?.fashionPieces?.length) return;
    for (const p of sortedFashionPieces(inv.fashionPieces,inv.characterId)) {
      const item = designItem(p, pieceReference(p.pieceId));
      this.items.set(item.id, item);
      if (!p.petVariant) continue;
      const kind = FASHION_PET_VARIANT_SPECS[p.petVariant].petKind;
      const id = accessoryReference(p.pieceId);
      const matching = petDesignItem(item, p.petVariant, id);
      this.items.set(id, matching);
      if (!this.pets.has(kind)) this.pets.set(kind,new Map());
      this.pets.get(kind)!.set(id, matching);
    }
  }
  // NPC 的演出服从独立回执生成，不能通过 all()、宠物目录或玩家所有权拿到。
  private previews = new WeakMap<object, ItemDef>();
  item(id: string) {
    if (id.startsWith('resident-design:')) {
      const inv = this.inventory?.();
      const proof = inv?.fashionNpcProofs?.find(p => p.characterId === inv.characterId && residentDesignKey(p.jobId) === id);
      if (!proof || proof.look.kind !== 'designer') return undefined;
      let item = this.previews.get(proof);
      if (!item) {
        item = designItem(proof.look.design, id);
        this.previews.set(proof, item);
      }
      return item;
    }
    this.update();
    return this.items.get(id);
  }
  all() { this.update(); return Array.from(this.items.values()); }
  accessories(kind: PetKind) { this.update(); return this.pets.get(kind); }
}

