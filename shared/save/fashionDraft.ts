/**
 * 70 号 T7：单份无价值设计草稿的线上类型与纯校验（零 DOM / 存储 / 网络 / Node 依赖）。
 *
 * 草稿只记录纸样参数与已完成的整步进度，不保存原始手势、DOM、图形或金额，也不参与
 * 经济与库存价值。客户端合成草稿、服务端按同一白名单严格校验后存入
 * inventory.fashionDraft，并用 inventory.fashionDraftRevision 做单调 CAS 版本。
 */
import {
  FASHION_COLORS,
  FASHION_CUTS,
  FASHION_EDGES,
  FASHION_ORNAMENTS,
  FASHION_PATTERNS,
  designOf,
  fashionSeamPlan,
  isFashionDesign,
  type FashionDesign,
  type FashionPanelId,
} from '../actor/fashionDesign.ts';

export const FASHION_DRAFT_VERSION = 1 as const;
export const FASHION_DRAFT_MODES = ['practice', 'personal'] as const;
export type FashionDraftMode = (typeof FASHION_DRAFT_MODES)[number];
/** step 的硬上界：-1（尚未开始）… 实际工序数（由 fashionOperations 决定，最多 32） */
export const FASHION_DRAFT_MAX_STEP = 32 as const;
/** 草稿 id 与动作/存档 id 同一受限字符集；客户端 makeId('design') 生成 */
export const FASHION_DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

type FashionOperation =
  | { readonly action: 'cloth' | 'print' | 'pin' | 'edge' | 'iron' | 'flip' }
  | { readonly action: 'cut' | 'sew'; readonly panel: FashionPanelId; readonly index: number };

/**
 * 一份合法设计的完整有序工序，语义与客户端 fashionSteps 严格一致：
 * cloth → 可选 print（pattern 非 0）→ 每片 cut → 每条接缝 sew → 可选 pin（ornament 非 0）→ edge → iron → flip。
 * 服务端据此校验 step 上界与 assisted 序号，避免接受浏览器无法投影的非法进度。
 */
export function fashionOperations(design: FashionDesign): readonly FashionOperation[] {
  const operations: FashionOperation[] = [{ action: 'cloth' }];
  if (design.pattern) operations.push({ action: 'print' });
  const panels = FASHION_CUTS[design.cutId].pieces;
  panels.forEach((panel, index) => operations.push({ action: 'cut', panel, index }));
  for (const { panel, index } of fashionSeamPlan(design.cutId)) {
    operations.push({ action: 'sew', panel, index });
  }
  if (design.ornament) operations.push({ action: 'pin' });
  operations.push({ action: 'edge' }, { action: 'iron' }, { action: 'flip' });
  return operations;
}

/**
 * 一份设计草稿（存于 inventory.fashionDraft，可空）。
 * revision 必须等于保存成功后的 inventory.fashionDraftRevision。
 */
export interface FashionDraft {
  readonly version: 1;
  readonly id: string;
  readonly mode: FashionDraftMode;
  readonly design: FashionDesign;
  readonly step: number;
  readonly wrap: boolean;
  readonly assisted: number[];
  readonly revision: number;
}

const DRAFT_KEYS = [
  'version', 'id', 'mode', 'design', 'step', 'wrap', 'assisted', 'revision',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isSafeIndex(value: unknown, step: number): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && value < step
    && value < FASHION_DRAFT_MAX_STEP;
}

/** 严格草稿白名单：恰好 8 个字段、合法设计、step -1..该设计实际工序数、assisted 为不重复的已完成步序号 */
export function isFashionDraft(value: unknown): value is FashionDraft {
  if (!isPlainRecord(value) || !hasExactKeys(value, DRAFT_KEYS)) return false;
  if (value.version !== FASHION_DRAFT_VERSION) return false;
  if (typeof value.id !== 'string' || !FASHION_DRAFT_ID_RE.test(value.id)) return false;
  if (typeof value.mode !== 'string' || !(FASHION_DRAFT_MODES as readonly string[]).includes(value.mode)) return false;
  const design = value.design;
  if (!isFashionDesign(design)) return false;
  const maxStep = Math.min(FASHION_DRAFT_MAX_STEP, fashionOperations(design).length);
  if (typeof value.step !== 'number' || !Number.isInteger(value.step)
    || value.step < -1 || value.step > maxStep) return false;
  const step = value.step;
  if (typeof value.wrap !== 'boolean') return false;
  if (!Array.isArray(value.assisted) || value.assisted.length > FASHION_DRAFT_MAX_STEP) return false;
  const seen = new Set<number>();
  for (const index of value.assisted) {
    if (!isSafeIndex(index, step) || seen.has(index)) return false;
    seen.add(index);
  }
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) return false;
  return true;
}

/** 生成只含白名单字段的全新草稿副本（剔除原型/多余引用，供服务端落库与客户端恢复） */
export function copyFashionDraft(draft: FashionDraft): FashionDraft {
  return {
    version: FASHION_DRAFT_VERSION,
    id: draft.id,
    mode: draft.mode,
    design: designOf(draft.design),
    step: draft.step,
    wrap: draft.wrap,
    assisted: [...draft.assisted],
    revision: draft.revision,
  };
}

/** 供表单/规则复用：设计枚举数量（避免两处硬编码长度） */
export const FASHION_DRAFT_DESIGN_LIMITS = Object.freeze({
  colorIndexMax: FASHION_COLORS.length - 1,
  patternMax: FASHION_PATTERNS.length - 1,
  ornamentMax: FASHION_ORNAMENTS.length - 1,
  edgeMax: FASHION_EDGES.length - 1,
});
