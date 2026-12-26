import { isDeepStrictEqual } from 'node:util';

type SceneMoveReject = (
  code: 'invalid_action' | 'invalid_state',
  message: string,
) => never;

/**
 * 合并场景中的物品移动：只替换既有物品的 location，不修改任何输入。
 */
export function mergeSceneMoves<
  T extends {
    instanceId: string;
    defId: string;
    location: Record<string, any>;
    state: Record<string, any>;
  },
>(
  existing: T[],
  changed: T[],
  reject: SceneMoveReject,
): T[] {
  if (!Array.isArray(changed) || changed.length === 0) {
    return reject('invalid_action', '移动变更不能为空');
  }

  const existingById = new Map<string, T>();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (existingById.has(item.instanceId)) {
        return reject('invalid_state', `已有物品 instanceId 重复: ${item.instanceId}`);
      }
      existingById.set(item.instanceId, item);
    }
  }

  const changedById = new Map<string, T>();
  for (const move of changed) {
    if (!move || typeof move.instanceId !== 'string') {
      return reject('invalid_action', '移动项缺少有效的 instanceId');
    }
    if (changedById.has(move.instanceId)) {
      return reject('invalid_action', `移动变更包含重复 instanceId: ${move.instanceId}`);
    }
    changedById.set(move.instanceId, move);

    const current = existingById.get(move.instanceId);
    if (!current) {
      return reject('invalid_action', `不能凭空新增物品: ${move.instanceId}`);
    }
    if (current.defId !== move.defId) {
      return reject(
        'invalid_action',
        `物品 defId 不可变更: ${move.instanceId} (${current.defId} -> ${move.defId})`,
      );
    }
    if (!isDeepStrictEqual(move.state ?? {}, current.state ?? {})) {
      return reject(
        'invalid_state',
        `物品 state 不能通过移动变更，请使用独立状态命令: ${move.instanceId}`,
      );
    }
    if (
      move.location === null ||
      typeof move.location !== 'object' ||
      Array.isArray(move.location)
    ) {
      return reject('invalid_action', `物品 location 无效: ${move.instanceId}`);
    }
  }

  const result: T[] = (existing ?? []).map((item) => {
    const move = changedById.get(item.instanceId);
    if (!move) {
      return item;
    }
    return { ...item, location: structuredClone(move.location) };
  });

  const occupied = new Map<string, string>();
  const ownerOf = new Map<string, string>();

  for (const item of result) {
    const loc = item.location;
    if (!loc || typeof loc !== 'object') {
      continue;
    }

    const kind = loc.kind;
    let slotKey: string | undefined;
    // 普通 anchor 是可共享表面（如床头柜 top 可同时放书和音乐盒），不生成 slotKey、不做槽位独占。
    if (kind === 'hand') {
      slotKey = JSON.stringify(['hand', loc.actorId, loc.slot]);
    } else if (kind === 'container') {
      slotKey = JSON.stringify([
        'container',
        loc.owner?.kind,
        loc.owner?.id,
        loc.slotId,
      ]);
    }

    if (slotKey !== undefined) {
      const holder = occupied.get(slotKey);
      if (holder !== undefined && holder !== item.instanceId) {
        return reject(
          'invalid_action',
          `位置冲突: 物品 ${holder} 与 ${item.instanceId} 占据同一位置`,
        );
      }
      occupied.set(slotKey, item.instanceId);
    }

    if (loc.owner && loc.owner.kind === 'item') {
      const ownerId = loc.owner.id;
      if (typeof ownerId !== 'string' || !existingById.has(ownerId)) {
        return reject(
          'invalid_action',
          `物品 ${item.instanceId} 引用的宿主物品不存在: ${String(ownerId)}`,
        );
      }
      ownerOf.set(item.instanceId, ownerId);
    }
  }

  const done = new Set<string>();
  for (const startId of ownerOf.keys()) {
    if (done.has(startId)) {
      continue;
    }
    const path = new Set<string>();
    let cursor: string | undefined = startId;
    while (cursor !== undefined && ownerOf.has(cursor) && !done.has(cursor)) {
      if (path.has(cursor)) {
        return reject('invalid_action', `物品宿主引用存在循环: ${cursor}`);
      }
      path.add(cursor);
      cursor = ownerOf.get(cursor);
    }
    for (const id of path) {
      done.add(id);
    }
  }

  return result;
}
