/**
 * 70 号 T7 / T8：服务端返回边界上的星光时尚馆只读库存投影。
 *
 * 作品集（fashion_pieces）与顾客穿搭证明（fashion_npc_proofs）只存在权威表里，
 * 不进普通存档包、不接受客户端提交或伪造。所有带 inventory 的可玩投影
 * （open、读当前地图、核心域差量、动作差量、切图结果与切图重放）都在完成鉴权/会话/版本校验后
 * 经这唯一模块补上 inventory.fashionPieces 与 inventory.fashionNpcProofs；
 * 不修改 bundle/域内容，不触碰投影版本或数据代次，证明按服务器时间过滤 24 小时有效期。
 */
import type { Db } from '../db.ts';
import type { FashionPiece } from '../../../shared/actor/fashionDesign.ts';
import type { FashionNpcProof } from '../../../shared/service/fashionWork.ts';
import type { PlayDeltaDto, PlayDomainDeltaDto } from '../../../shared/save/playProtocol.ts';
import { listFashionNpcProofs, listFashionPieces } from './fashion.ts';

export interface FashionInventoryProjection {
  fashionPieces: FashionPiece[];
  fashionNpcProofs: FashionNpcProof[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 读取当前账号角色权威时尚投影；只接受服务端身份与服务端时钟，非法入参返回空投影。 */
export function readFashionInventoryProjection(
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
): FashionInventoryProjection {
  if (
    typeof userId !== 'string' || !userId ||
    typeof characterId !== 'string' || !characterId ||
    !Number.isSafeInteger(nowMs) || nowMs < 0
  ) {
    return { fashionPieces: [], fashionNpcProofs: [] };
  }
  return {
    fashionPieces: listFashionPieces(db.raw, userId, characterId),
    fashionNpcProofs: listFashionNpcProofs(db.raw, userId, characterId, nowMs),
  };
}

function attachFashionInventory<T extends { inventory?: Record<string, unknown> }>(
  view: T,
  projection: FashionInventoryProjection,
): T {
  if (!isPlainRecord(view.inventory)) return view;
  return {
    ...view,
    inventory: {
      ...view.inventory,
      fashionPieces: projection.fashionPieces,
      fashionNpcProofs: projection.fashionNpcProofs,
    },
  } as T;
}

/**
 * 可玩视图/域差量切片的唯一共享补全入口：仅当切片本身带 inventory 时追加两个只读字段。
 * 返回新对象与新 inventory 副本，底层 bundle 与已有视图对象不被就地修改；
 * 已存在的同名键一律以权威表覆盖，避免客户端或旧数据冒充。
 */
export function withFashionInventoryProjection<T extends { inventory?: Record<string, unknown> }>(
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
  view: T,
): T {
  if (!isPlainRecord(view.inventory)) return view;
  return attachFashionInventory(view, readFashionInventoryProjection(db, userId, characterId, nowMs));
}

/** 域差量集合的同一共享补全：只补带 inventory 的核心域切片，其余域原样返回且不查时尚表。 */
export function withFashionDeltaProjection(
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
  delta: PlayDeltaDto,
): PlayDeltaDto {
  let projection: FashionInventoryProjection | undefined;
  const projectionOf = (): FashionInventoryProjection => {
    projection ??= readFashionInventoryProjection(db, userId, characterId, nowMs);
    return projection;
  };
  return {
    ...delta,
    domains: delta.domains.map((part: PlayDomainDeltaDto) => {
      if (!isPlainRecord(part.view?.inventory)) return part;
      return { ...part, view: attachFashionInventory(part.view, projectionOf()) };
    }),
  };
}
