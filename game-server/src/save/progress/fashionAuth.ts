/**
 * 70 号 T7 / T11：服务端权威时尚作品引用校验与走秀主题匹配（共享纯逻辑，行为注入由调用方提供）。
 *
 * 只通过 shared/actor/fashionDesign.ts 的同一套 ID 解析、归属 / 槽位 / 版本 / 余料规则判断，
 * 不接受客户端自报的作品参数或拥有列表；作品集必须来自本角色权威表（listFashionPieces）。
 */
import {
  FASHION_CUTS,
  FASHION_PET_VARIANT_SPECS,
  fashionTags,
  isFashionPiece,
  isFashionPetKind,
  parseFashionAccessoryReference,
  parseFashionPieceReference,
  petVariantForKind,
  resolveFashionReference,
  type FashionPiece,
} from '../../../../shared/actor/fashionDesign.ts';
import { contentItem, type GameContent } from './content.ts';

export type FashionRefFailureReason = 'invalid_action' | 'not_owned' | 'invalid_state';

export type FashionRefCheck =
  | { ok: true; piece: FashionPiece }
  | { ok: false; reason: FashionRefFailureReason; message: string };

/** 校验服装槽位里的 `fashion_<pieceId>` 引用：必须属于该角色、version 合法且版型槽位一致。 */
export function checkOwnedGarmentReference(
  ref: string,
  slot: string,
  pieces: readonly FashionPiece[] | null,
  ownerId: string,
): FashionRefCheck {
  const pieceId = parseFashionPieceReference(ref);
  if (pieceId === null) {
    return { ok: false, reason: 'invalid_action', message: '不是合法的自制服装引用' };
  }
  if (!pieces) {
    return { ok: false, reason: 'not_owned', message: '暂时无法核对自制作品归属' };
  }
  const piece = pieces.find((entry) => entry && entry.pieceId === pieceId);
  if (!piece || !isFashionPiece(piece, ownerId)) {
    return { ok: false, reason: 'not_owned', message: '这件自制服装不属于当前角色' };
  }
  const cut = FASHION_CUTS[piece.cutId];
  if (!cut || cut.slot !== slot) {
    return { ok: false, reason: 'invalid_action', message: `自制服装不能穿在 ${slot} 槽位` };
  }
  const resolved = resolveFashionReference(ref, pieces, { ownerId, slot });
  if (!resolved || resolved.kind !== 'garment') {
    return { ok: false, reason: 'not_owned', message: '这件自制服装当前不可穿戴' };
  }
  return { ok: true, piece: resolved.piece };
}

/** 校验宠物配饰引用 `fashion_pet_<pieceId>`：必须已用余料生成、归属正确且物种匹配真实宠物。 */
export function checkOwnedPetAccessoryReference(
  ref: string,
  petKind: unknown,
  pieces: readonly FashionPiece[] | null,
  ownerId: string,
): FashionRefCheck {
  const pieceId = parseFashionAccessoryReference(ref);
  if (pieceId === null) {
    return { ok: false, reason: 'invalid_action', message: '不是合法的自制宠物配饰引用' };
  }
  if (!isFashionPetKind(petKind)) {
    return { ok: false, reason: 'invalid_state', message: '宠物种类不合法' };
  }
  if (!pieces) {
    return { ok: false, reason: 'not_owned', message: '暂时无法核对宠物配饰归属' };
  }
  const resolved = resolveFashionReference(ref, pieces, { ownerId, slot: 'petAcc' });
  if (!resolved || resolved.kind !== 'petAccessory') {
    return { ok: false, reason: 'not_owned', message: '这件自制宠物配饰尚未生成或不属于当前角色' };
  }
  const expectedVariant = petVariantForKind(petKind);
  const spec = FASHION_PET_VARIANT_SPECS[resolved.variant];
  if (resolved.variant !== expectedVariant || !spec || spec.petKind !== petKind) {
    return { ok: false, reason: 'invalid_action', message: '自制宠物配饰和当前宠物物种不匹配' };
  }
  return { ok: true, piece: resolved.piece };
}

/**
 * 走秀主题匹配计数：与客户端 fashionMatch 同口径（每个造型槽位最多计 1 件，跳过空槽）。
 * 静态目录取 items.json 标签；`fashion_<pieceId>` 用作品 6 项参数经 fashionTags 推导。
 */
export function fashionThemeMatchCount(
  outfit: Record<string, unknown>,
  themeTags: readonly string[],
  content: GameContent,
  ownerId: string,
  pieces: readonly FashionPiece[] | null,
): number {
  if (!outfit || typeof outfit !== 'object' || !Array.isArray(themeTags) || themeTags.length === 0) return 0;
  let count = 0;
  for (const [slot, raw] of Object.entries(outfit)) {
    if (typeof raw !== 'string' || !raw) continue;
    let tags: string[] = [];
    if (raw.startsWith('fashion_')) {
      const pieceId = parseFashionPieceReference(raw);
      if (pieceId === null || !pieces) continue;
      const piece = pieces.find((entry) => entry && entry.pieceId === pieceId);
      if (!piece || !isFashionPiece(piece, ownerId)) continue;
      if (FASHION_CUTS[piece.cutId]?.slot !== slot) continue;
      tags = fashionTags(piece);
    } else {
      const item = contentItem(content, raw);
      if (!item || item.none) continue;
      if (item.slot !== slot) continue;
      tags = Array.isArray(item.tags) ? item.tags.filter((tag: unknown): tag is string => typeof tag === 'string') : [];
    }
    if (tags.some((tag) => themeTags.includes(tag))) count += 1;
  }
  return count;
}
