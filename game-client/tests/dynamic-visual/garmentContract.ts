/**
 * 55 号服饰动态测试的**独立预期合同**（60 号 §6「人物 / 服饰」、55 号 §5.16）。
 *
 * 预期不是从渲染出来的 `.rig-sleeve-stroke` / 袖子节点反推的，而是只由两样定义推导：
 * - 穿搭（resolveVisibleOutfit：连衣裙优先、空槽 / 旧款兜底）；
 * - 每件服饰的 GarmentSpec（slot / sleeveLength / design；是否隐藏内层袖片复用 shared/actor/clothing.ts 的 shouldHideInnerSleeves）。
 *
 * 推导出来的必须项：
 * - `layers`：每个应当露出来的袖片层（内层来自连衣裙或上衣，外层来自外套；长袖外套按合同隐藏内层袖片）；
 * - `sleeves`：每条手臂（a / b）上的袖子层，index 按层序；枢轴一律骑 肩→肘，袖口长袖骑 肘→腕、短 / 中袖骑 肩→肘；
 * - 每层必须出现的描边骨段：上臂（upper）必有，长袖还必须有一片前臂（fore）；
 * - `bodyLayers`：应当出现的衣身服饰层（`.layer-garment[data-garment]`），用于发现整层服饰缺失。
 *
 * 渲染出来的数据只作为「被核对的实际值」：Node 假 DOM 与真实浏览器 adapter 都调用本文件的核对函数，
 * 缺整条袖子、缺单侧、缺前臂袖片、缺服饰层、出现本应被隐藏的内层，都必须点名失败，不能静默通过。
 */
import { isEmptySlotId, resolveVisibleOutfit, shouldHideInnerSleeves } from '../../../shared/actor/clothing';
import type { Outfit } from '../../src/core/types';
import { isDesignGarment, type GarmentSpec } from '../../src/renderers/actor/clothing';
import { labGarmentSpec, sampleByRef } from './scenarios/fashionSamples';
import type { Limb, SleeveSegment } from './adapters/garment.js';

export type GarmentSlot = 'dress' | 'top' | 'bottom' | 'outerwear';
export type SleeveLayerName = 'inner' | 'outer';
export type SleeveLength = 'none' | 'short' | 'mid' | 'long';
export type SleeveBoneRole = 'shoulder' | 'elbow' | 'wrist';
export type ExpectedSleeveBone = readonly [SleeveBoneRole, SleeveBoneRole];

/** 每条应出现的袖片层（同一层会在左右两条手臂上各出现一次） */
export interface ExpectedSleeveLayer {
  readonly garmentId: string;
  readonly slot: Exclude<GarmentSlot, 'bottom'>;
  readonly layer: SleeveLayerName;
  readonly sleeveLength: Exclude<SleeveLength, 'none'>;
  readonly segments: readonly SleeveSegment[];
}

export interface ExpectedSleeve extends ExpectedSleeveLayer {
  readonly limb: Limb;
  readonly index: number;
  readonly pivotBone: ExpectedSleeveBone;
  readonly endBone: ExpectedSleeveBone;
}

export interface ExpectedBodyLayer {
  readonly garmentId: string;
  readonly slot: GarmentSlot;
}

export interface GarmentExpectation {
  readonly visible: Readonly<Record<GarmentSlot, string>>;
  readonly hideInnerSleeves: boolean;
  readonly layers: readonly ExpectedSleeveLayer[];
  readonly sleeves: readonly ExpectedSleeve[];
  readonly bodyLayers: readonly ExpectedBodyLayer[];
  readonly longSleeves: number;
  readonly shortSleeves: number;
}

export type GarmentContractIssueKind =
  | 'missing_sleeve'
  | 'missing_side'
  | 'missing_segment'
  | 'missing_layer'
  | 'layer_mismatch'
  | 'index_mismatch'
  | 'unexpected_sleeve';

export interface GarmentContractIssue {
  readonly kind: GarmentContractIssueKind;
  readonly message: string;
  readonly limb?: Limb;
  readonly garmentId?: string;
  readonly layer?: SleeveLayerName;
  readonly segment?: SleeveSegment;
}

export interface ObservedSleeveForContract {
  readonly limb: Limb;
  readonly index: number;
  readonly garmentId: string;
  readonly layer: string;
  readonly segments?: readonly SleeveSegment[];
}

export interface GarmentContractObservation {
  /** 渲染出来的全部 `.rig-sleeve-stroke`（原始 `data-limb` / `data-seg` / `data-garment`） */
  readonly strokes: readonly { readonly limb: Limb; readonly seg: SleeveSegment; readonly garmentId: string }[];
  /** 按合同装配后的袖子（可选；给了就再核对 layer / index） */
  readonly sleeves?: readonly ObservedSleeveForContract[];
  /** 渲染出来的 `.layer-garment[data-garment]` 的 id（可选；给了就核对衣身服饰层没缺） */
  readonly bodyLayers?: readonly string[];
}

const LIMBS: readonly Limb[] = ['a', 'b'];

function segmentsFor(sleeveLength: Exclude<SleeveLength, 'none'>): readonly SleeveSegment[] {
  return sleeveLength === 'long' ? ['upper', 'fore'] : ['upper'];
}

function designSpecOf(slot: GarmentSlot, garmentId: string): GarmentSpec | undefined {
  const sample = sampleByRef.get(garmentId);
  if (isEmptySlotId(garmentId) || (!sample && !isDesignGarment(garmentId))) return undefined;
  const spec = labGarmentSpec(garmentId);
  if (!spec) throw new Error(`garment contract: ${slot} "${garmentId}" is a design garment but has no GarmentSpec`);
  if (!spec.design) throw new Error(`garment contract: ${slot} "${garmentId}" has no design entry in its GarmentSpec`);
  return spec;
}

/**
 * 从穿搭 + GarmentSpec 定义推导这套外观「必须存在」的服饰层、袖子、骨段与衣身层。
 * 不接收任何渲染结果作为输入——渲染结果只在 checkGarmentContract 里作为被核对的实际值。
 */
export function expectedGarmentContract(outfit: Partial<Outfit> | null | undefined): GarmentExpectation {
  const visible = resolveVisibleOutfit(outfit ?? {});
  const hasDress = !isEmptySlotId(visible.dress);
  const innerId = hasDress ? visible.dress : visible.top;
  const innerSlot: 'dress' | 'top' = hasDress ? 'dress' : 'top';
  const innerSpec = designSpecOf(innerSlot, innerId);
  const outerSpec = designSpecOf('outerwear', visible.outerwear);
  const hideInnerSleeves = shouldHideInnerSleeves(outerSpec);

  const layers: ExpectedSleeveLayer[] = [];
  const pushLayer = (spec: GarmentSpec, slot: Exclude<GarmentSlot, 'bottom'>, layer: SleeveLayerName): void => {
    if (spec.sleeveLength === 'none') return;
    layers.push({
      garmentId: spec.id,
      slot,
      layer,
      sleeveLength: spec.sleeveLength,
      segments: segmentsFor(spec.sleeveLength),
    });
  };
  if (!hideInnerSleeves && innerSpec) pushLayer(innerSpec, innerSlot, 'inner');
  if (outerSpec) pushLayer(outerSpec, 'outerwear', 'outer');

  const bodyLayers: ExpectedBodyLayer[] = [];
  if (hasDress) {
    if (designSpecOf('dress', visible.dress)) bodyLayers.push({ garmentId: visible.dress, slot: 'dress' });
  } else {
    if (designSpecOf('top', visible.top)) bodyLayers.push({ garmentId: visible.top, slot: 'top' });
    const bottomSpec = designSpecOf('bottom', visible.bottom);
    // 裤装走腿筒（.layer-garment-hip），只有裙子 / legs=none 才会出 .layer-garment.layer-skirt
    if (bottomSpec?.design && (bottomSpec.design.legs === 'none' || bottomSpec.design.legs === 'skirt')) {
      bodyLayers.push({ garmentId: visible.bottom, slot: 'bottom' });
    }
  }
  if (outerSpec) bodyLayers.push({ garmentId: visible.outerwear, slot: 'outerwear' });

  const sleeves: ExpectedSleeve[] = [];
  for (const limb of LIMBS) {
    layers.forEach((layer, index) => {
      sleeves.push({
        ...layer,
        limb,
        index,
        pivotBone: ['shoulder', 'elbow'],
        endBone: layer.sleeveLength === 'long' ? ['elbow', 'wrist'] : ['shoulder', 'elbow'],
      });
    });
  }
  const longSleeves = sleeves.filter((s) => s.sleeveLength === 'long').length;
  return {
    visible: { dress: visible.dress, top: visible.top, bottom: visible.bottom, outerwear: visible.outerwear },
    hideInnerSleeves,
    layers,
    sleeves,
    bodyLayers,
    longSleeves,
    shortSleeves: sleeves.length - longSleeves,
  };
}

const segmentLabel = (seg: SleeveSegment): string => (seg === 'upper' ? '上臂' : '前臂');
const slotLabel = (slot: GarmentSlot): string => {
  switch (slot) {
    case 'dress':
      return '连衣裙（内层）';
    case 'top':
      return '上衣（内层）';
    case 'outerwear':
      return '外套（外层）';
    case 'bottom':
      return '下装';
  }
};

/** 核对渲染结果与独立预期合同；返回全部问题（空数组 = 通过），不在第一条就停，便于一次点清缺了什么 */
export function checkGarmentContract(expectation: GarmentExpectation, observed: GarmentContractObservation): GarmentContractIssue[] {
  const issues: GarmentContractIssue[] = [];
  interface ObservedGroup {
    limb: Limb;
    garmentId: string;
    segments: Set<SleeveSegment>;
    sleeve?: ObservedSleeveForContract;
  }
  const groups = new Map<string, ObservedGroup>();
  const groupOf = (limb: Limb, garmentId: string): ObservedGroup => {
    const key = `${limb}|${garmentId}`;
    let group = groups.get(key);
    if (!group) {
      group = { limb, garmentId, segments: new Set<SleeveSegment>() };
      groups.set(key, group);
    }
    return group;
  };
  for (const stroke of observed.strokes) groupOf(stroke.limb, stroke.garmentId).segments.add(stroke.seg);
  for (const sleeve of observed.sleeves ?? []) {
    const group = groupOf(sleeve.limb, sleeve.garmentId);
    group.sleeve = sleeve;
    for (const seg of sleeve.segments ?? []) group.segments.add(seg);
  }

  const expectedGarmentIds = new Set(expectation.layers.map((layer) => layer.garmentId));
  for (const layer of expectation.layers) {
    const presentLimbs = LIMBS.filter((limb) => groups.has(`${limb}|${layer.garmentId}`));
    if (presentLimbs.length === 0) {
      issues.push({
        kind: 'missing_sleeve',
        garmentId: layer.garmentId,
        layer: layer.layer,
        message: `服饰层 ${layer.layer}（${slotLabel(layer.slot)} ${layer.garmentId}）整条袖子缺失：手臂 a / b 上都没有 .rig-sleeve-stroke`,
      });
      continue;
    }
    for (const limb of LIMBS) {
      const group = groups.get(`${limb}|${layer.garmentId}`);
      if (!group) {
        issues.push({
          kind: 'missing_side',
          limb,
          garmentId: layer.garmentId,
          layer: layer.layer,
          message: `服饰层 ${layer.layer}（${slotLabel(layer.slot)} ${layer.garmentId}）单侧袖子缺失：手臂 ${limb} 上没有 .rig-sleeve-stroke`,
        });
        continue;
      }
      for (const seg of layer.segments) {
        if (!group.segments.has(seg)) {
          issues.push({
            kind: 'missing_segment',
            limb,
            garmentId: layer.garmentId,
            layer: layer.layer,
            segment: seg,
            message: `服饰层 ${layer.layer}（${layer.garmentId}）手臂 ${limb} 缺少${segmentLabel(seg)}袖片（data-seg="${seg}"）`,
          });
        }
      }
      if (group.sleeve) {
        if (group.sleeve.layer !== layer.layer) {
          issues.push({
            kind: 'layer_mismatch',
            limb,
            garmentId: layer.garmentId,
            layer: layer.layer,
            message: `袖片层归属不符：手臂 ${limb} 的 ${layer.garmentId} 合同要求 layer=${layer.layer}，实际 layer=${group.sleeve.layer}`,
          });
        }
        const expected = expectation.sleeves.find((s) => s.limb === limb && s.garmentId === layer.garmentId);
        if (expected && group.sleeve.index !== expected.index) {
          issues.push({
            kind: 'index_mismatch',
            limb,
            garmentId: layer.garmentId,
            layer: layer.layer,
            message: `袖片层序号不符：手臂 ${limb} 的 ${layer.garmentId}（${layer.layer}）合同要求 index=${expected.index}，实际 index=${group.sleeve.index}`,
          });
        }
      }
    }
  }

  const hiddenInnerId = expectation.hideInnerSleeves
    ? !isEmptySlotId(expectation.visible.dress)
      ? expectation.visible.dress
      : !isEmptySlotId(expectation.visible.top)
        ? expectation.visible.top
        : ''
    : '';
  for (const group of groups.values()) {
    if (expectedGarmentIds.has(group.garmentId)) continue;
    const hiddenBy = hiddenInnerId && group.garmentId === hiddenInnerId ? `（${expectation.visible.outerwear} 按合同隐藏内层袖片）` : '';
    issues.push({
      kind: 'unexpected_sleeve',
      limb: group.limb,
      garmentId: group.garmentId,
      message: `出现预期外的袖片层：手臂 ${group.limb} 的 ${group.garmentId}${hiddenBy}，合同里没有这一层`,
    });
  }

  if (observed.bodyLayers) {
    const bodySet = new Set(observed.bodyLayers);
    for (const body of expectation.bodyLayers) {
      if (!bodySet.has(body.garmentId)) {
        issues.push({
          kind: 'missing_layer',
          garmentId: body.garmentId,
          message: `服饰层缺失：.layer-garment[data-garment="${body.garmentId}"]（${body.slot}）在渲染里不存在`,
        });
      }
    }
  }

  return issues;
}

export function formatGarmentContractIssues(context: string, issues: readonly GarmentContractIssue[]): string {
  return (
    `${context}: 渲染结果不符合服饰独立预期合同（预期由穿搭 + GarmentSpec 推导，不从渲染节点反推）：\n` +
    issues.map((issue) => `  - [${issue.kind}] ${issue.message}`).join('\n')
  );
}

/** 核对失败直接抛错；Node 场景与真实浏览器 adapter 都走这里，错误信息点名缺的层 / 手臂 / 骨段 */
export function assertGarmentContract(expectation: GarmentExpectation, observed: GarmentContractObservation, context: string): void {
  const issues = checkGarmentContract(expectation, observed);
  if (issues.length > 0) throw new Error(formatGarmentContractIssues(context, issues));
}

