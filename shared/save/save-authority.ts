/**
 * 服务端权威库存字段：普通存档上传（PUT）改不了它们。这个文件不依赖任何模块，
 * 服务端（server/src/economy/economy.ts 的 preserveAuthoritativeFields / server/src/save/saves.ts）
 * 和客户端的静默自动合并（shared/save/save-merge.ts）共用这一份清单。
 *
 * - coins / wallet 无条件取服务端；
 * - 下面这些字段服务端有值就覆盖客户端送来的；
 * - physical 整体是权威的（含 66 号 §6.1 的厨房 kitchenV1、kitchen_tray 托盘栈和带 dishLook 的成品栈），
 *   服务端只允许客户端更新 physical 里的纯本地偏好 selectedRecipeKey / firstUseGuidesDone；
 * - inventory.kitchenWorkPrefs（作品名称 / 隐藏偏好）是 inventory 根上的纯本地偏好，最多 30 条，不保护也不使旧档失效。
 * 美容服务的外观（眼睛、发型、发色、居民的 beautyOverrides）也是权威的，但它们不在 inventory 下，清单写在 save-merge.ts。
 */
export const SERVER_AUTHORITATIVE_INVENTORY_FIELDS = [
  'cashWallet',
  'piggyBank',
  'walletTier',
  'ownedWallets',
  'walletReceipts',
  'piggyReceipts',
  'bankMirror',
  'walletMigratedV2',
  'ownedItems',
  'ownedThemes',
  'furniture',
  'pantry',
  'treats',
  'physical',
] as const;
export type ServerAuthoritativeInventoryField = (typeof SERVER_AUTHORITATIVE_INVENTORY_FIELDS)[number];

/** 66 号 §6.1：physical 内受原子写保护的厨房字段（随 physical 整份取服务端；列在这里便于审计） */
export const SERVER_AUTHORITATIVE_KITCHEN_PHYSICAL_FIELDS = ['kitchenV1'] as const;

/** physical 内允许普通 PUT 更新的纯本地偏好 */
export const SERVER_LOCAL_PHYSICAL_PREF_FIELDS = ['selectedRecipeKey', 'firstUseGuidesDone'] as const;

/** inventory 根上允许普通 PUT / 合并更新的非权威本地偏好（最多 30 条，可选字段不使空档失效） */
export const SERVER_LOCAL_INVENTORY_PREF_FIELDS = ['kitchenWorkPrefs'] as const;

/** 厨房受保护实体栈：带作品外观 dishLook 的成品栈，或位于 kitchen_tray 托盘上的栈 */
export function isProtectedKitchenStack(stack: unknown): boolean {
  if (typeof stack !== 'object' || stack === null || Array.isArray(stack)) return false;
  const rec = stack as Record<string, unknown>;
  if (rec.dishLook !== undefined) return true;
  const loc = rec.location;
  return typeof loc === 'object' && loc !== null && !Array.isArray(loc) && (loc as Record<string, unknown>).kind === 'kitchen_tray';
}

/** 是否是用双手端着厨房托盘（hands.twoHandTool.kind === 'tray'） */
export function isTrayTwoHandTool(tool: unknown): tool is { kind: 'tray'; refId: string; mapId: string } {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    !Array.isArray(tool) &&
    (tool as Record<string, unknown>).kind === 'tray'
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clonePlain = <T>(v: T): T => structuredClone(v);

function profileOfBundle(bundle: unknown): Record<string, unknown> | null {
  if (!isRecord(bundle)) return null;
  const profiles = bundle.profiles;
  if (!Array.isArray(profiles) || !isRecord(profiles[0])) return null;
  return profiles[0];
}

/**
 * 66 号 §6.1 / §6.4：把服务端当前存档里的厨房资产保护到即将写入的存档包上（普通 PUT 与备份恢复共用）。
 *
 * - 以当前服务端存档为准：kitchenV1（会话/计数/作品/来客访问）、kitchen_tray 托盘栈、带 dishLook 的成品栈、
 *   会话 outputId 指向的成品栈，以及 hands.twoHandTool 的厨房托盘；客户端/旧快照不能改写、删除或伪造新增。
 * - 旧快照没有 physical 而服务端已有厨房资产时整份保留服务端 physical，避免旧上传把厨房资产抹掉。
 * - 服务端当前没有 kitchenV1 时，不采纳来包新带入的 kitchenV1 / 托盘栈 / 作品栈（旧档保持可读，拒绝经 PUT 伪造）。
 * - inventory.kitchenWorkPrefs 是非权威偏好：来包带了就用来包的值（允许修改/清空）；只有来包缺这个字段（旧快照）时保留当前值。
 */
export function preserveKitchenAssets(
  currentBundle: unknown,
  incomingBundle: unknown,
  options: { allowIncomingKitchenWhenCurrentEmpty?: boolean } = {},
): unknown {
  const dst = clonePlain(incomingBundle);
  const srcProfile = profileOfBundle(currentBundle);
  const dstProfile = profileOfBundle(dst);
  if (!srcProfile || !dstProfile) return dst;
  const srcInv = isRecord(srcProfile.inventory) ? srcProfile.inventory : null;
  const dstInv = isRecord(dstProfile.inventory) ? dstProfile.inventory : null;
  if (!srcInv || !dstInv) return dst;

  const srcPhys = isRecord(srcInv.physical) ? srcInv.physical : null;
  const srcHands = srcPhys && isRecord(srcPhys.hands) ? srcPhys.hands : null;
  const srcKv = srcPhys && Object.hasOwn(srcPhys, 'kitchenV1') ? srcPhys.kitchenV1 : undefined;
  const srcStacks = srcPhys && Array.isArray(srcPhys.stacks) ? srcPhys.stacks.filter(isRecord) : [];
  const srcOutputId =
    isRecord(srcKv) && isRecord(srcKv.session) && typeof srcKv.session.outputId === 'string'
      ? srcKv.session.outputId
      : null;
  const protectedStacks = srcStacks.filter(
    (stack) => isProtectedKitchenStack(stack) || (srcOutputId !== null && stack.stackId === srcOutputId),
  );
  const protectTool = isTrayTwoHandTool(srcHands?.twoHandTool);
  const hasKitchenAssets = srcKv !== undefined || protectedStacks.length > 0 || protectTool;

  if (!hasKitchenAssets && options.allowIncomingKitchenWhenCurrentEmpty) {
    // 备份恢复：服务端当前本来就没有厨房资产时，允许从服务端校验过的备份里恢复厨房状态
    if (Object.hasOwn(srcInv, 'kitchenWorkPrefs') && !Object.hasOwn(dstInv, 'kitchenWorkPrefs')) {
      dstInv.kitchenWorkPrefs = clonePlain(srcInv.kitchenWorkPrefs);
    }
    return dst;
  }

  if (!isRecord(dstInv.physical)) {
    if (hasKitchenAssets && srcPhys) dstInv.physical = clonePlain(srcPhys);
  } else {
    const dstPhys = dstInv.physical;
    if (srcKv !== undefined) {
      dstPhys.kitchenV1 = clonePlain(srcKv);
      // 旧完成记录与 counts 同属厨房历史：旧快照不能通过普通 PUT 抹掉，也不能伪造新的完成记录
      if (srcPhys && Array.isArray(srcPhys.completedHomeRecipes)) {
        dstPhys.completedHomeRecipes = clonePlain(srcPhys.completedHomeRecipes);
      }
    } else delete dstPhys.kitchenV1;

    const protectedById = new Map<string, Record<string, unknown>>();
    for (const stack of protectedStacks) {
      if (typeof stack.stackId === 'string') protectedById.set(stack.stackId, stack);
    }
    const incomingStacks = Array.isArray(dstPhys.stacks) ? dstPhys.stacks.filter(isRecord) : [];
    const mergedStacks: unknown[] = [];
    const seen = new Set<string>();
    for (const stack of incomingStacks) {
      const id = typeof stack.stackId === 'string' ? stack.stackId : '';
      if (id && protectedById.has(id)) {
        if (!seen.has(id)) {
          mergedStacks.push(clonePlain(protectedById.get(id)));
          seen.add(id);
        }
        continue;
      }
      if (isProtectedKitchenStack(stack)) continue;
      mergedStacks.push(stack);
    }
    for (const stack of protectedStacks) {
      const id = typeof stack.stackId === 'string' ? stack.stackId : '';
      if (!id || seen.has(id)) continue;
      mergedStacks.push(clonePlain(stack));
      seen.add(id);
    }
    dstPhys.stacks = mergedStacks;

    if (isRecord(dstPhys.hands) && (protectTool || isTrayTwoHandTool(dstPhys.hands.twoHandTool))) {
      if (protectTool && srcHands) {
        dstPhys.hands.twoHandTool = clonePlain(srcHands.twoHandTool);
        dstPhys.hands.left_hand = null;
        dstPhys.hands.right_hand = null;
      } else {
        dstPhys.hands.twoHandTool = null;
      }
    }
  }

  if (Object.hasOwn(srcInv, 'kitchenWorkPrefs') && !Object.hasOwn(dstInv, 'kitchenWorkPrefs')) {
    dstInv.kitchenWorkPrefs = clonePlain(srcInv.kitchenWorkPrefs);
  }
  return dst;
}
