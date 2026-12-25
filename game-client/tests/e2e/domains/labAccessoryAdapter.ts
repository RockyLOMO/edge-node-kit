/**
 * 55 号 H-11 持物与分层遮挡的浏览器 adapter（60 号 §5 D02 / D09 的真实生产消费者）：
 * 在动作实验室测试宿主上经真实采集桥逐帧读「真实渲染出来的」手持物 / 手提包握点和服饰分层证据，
 * 交给同一套 D02 / D09 / D12 断言与同一套证据 / 报告，不另建一套动态测试架构。
 *
 * 它只做三件事：
 * 1. 同一次页面调用里顺带读出手持物 / 手提包节点（`.layer-equipped-handheld[data-hand], .layer-equipped-handbag[data-hand]`）：
 *    data-hand / data-handheld-id / data-bag-id / data-grip 与握点 `data-grip-point`（生产渲染器 bagArt.ts 写出的真实握点）；
 * 2. 核对 case 声明的 expectedItems（哪只手拿什么）与真实渲染逐项一致，多一件 / 少一件 / 错手 / 读不到握点都直接失败；
 * 3. 经采集桥 layerEvidence() 取前层 / 后层的文档序、可见性、有效透明度、画布包围盒与重叠区像素 alpha：
 *    把前后层加成带 zIndex 的锚点，把每对遮挡证据写进 state.occlusion 交给 D09 判——DOM 顺序和像素证据分开给，
 *    像素证据是真实栅格化前层再数 alpha，不是拿「有截图」冒充遮挡通过。
 */
import type { LabLayerEvidence, LabLayerRule, LabPointNode, LabPointQuery } from '../../../src/ui/scene/movement/motionLab';
import type { FrameBody } from '../../dynamic-visual/adapters/contracts.js';
import type { AdapterCapabilities, Anchor, ProbeResult } from '../../dynamic-visual/core/types.js';
import { LabPageAdapter, type LabPageAdapterOptions } from './dynamicVisual.js';

export const LAB_ACCESSORY_ADAPTER_ID = 'lab.accessory';
export const LAB_ACCESSORY_ADAPTER_VERSION = '60.6.0';

/** 采集桥 points() 查询：这一向露出来的全部手持物 / 手提包 / 双肩包层，带属性与真实握点（画布坐标） */
const ITEM_QUERY: LabPointQuery = {
  selector:
    '.layer-equipped-handheld[data-hand], .layer-equipped-handbag[data-hand], ' +
    '.layer-equipped-backpack-behind[data-bag-id], .layer-equipped-backpack-straps[data-bag-id], ' +
    '.layer-equipped-backpack-back[data-bag-id], .layer-equipped-backpack-side[data-bag-id], ' +
    '.layer-equipped-backpack-side-strap[data-bag-id]',
  attrs: ['data-hand', 'data-handheld-id', 'data-bag-id', 'data-grip', 'class'],
  points: { grip: { attr: 'data-grip-point' } },
};

export interface ExpectedEquipmentItem {
  readonly hand: 'left' | 'right';
  readonly kind: 'handheld' | 'handbag';
  readonly itemId?: string;
}

interface RenderedEquipmentItem {
  readonly hand: 'left' | 'right';
  readonly kind: 'handheld' | 'handbag';
  readonly itemId: string;
  readonly gripKind: string;
  readonly grip: { readonly x: number; readonly y: number };
}

/** Lab 持物 adapter 的能力声明：D02 需要 anchors，D09 需要 layers；宿主提供 anchors / pose / state */
export const LAB_ACCESSORY_CAPABILITIES: AdapterCapabilities = Object.freeze<AdapterCapabilities>({
  supportedKinds: ['human'],
  supportedActions: ['walk', 'run', 'skip'],
  supportedFacings: ['down', 'up', 'left', 'right'],
  supportedTimelines: ['cycle'],
  probes: ['anchors', 'pose', 'state', 'layers'],
  modes: ['lab'],
});

interface RenderedBackpackLayer {
  readonly layer: 'behind' | 'straps' | 'back' | 'side' | 'side-strap';
  readonly bagId: string;
}

const BACKPACK_LAYER_CLASS: ReadonlyArray<readonly [RegExp, RenderedBackpackLayer['layer']]> = [
  [/(?:^|\s)layer-equipped-backpack-behind(?:\s|$)/, 'behind'],
  [/(?:^|\s)layer-equipped-backpack-straps(?:\s|$)/, 'straps'],
  [/(?:^|\s)layer-equipped-backpack-side-strap(?:\s|$)/, 'side-strap'],
  [/(?:^|\s)layer-equipped-backpack-back(?:\s|$)/, 'back'],
  [/(?:^|\s)layer-equipped-backpack-side(?:\s|$)/, 'side'],
];

function readEquipment(
  nodes: readonly LabPointNode[],
  adapterId: string,
): { readonly items: RenderedEquipmentItem[]; readonly backpackLayers: RenderedBackpackLayer[] } {
  const items: RenderedEquipmentItem[] = [];
  const backpackLayers: RenderedBackpackLayer[] = [];
  for (const node of nodes) {
    const className = node.attrs['class'] ?? '';
    if (className.includes('layer-equipped-backpack-')) {
      const match = BACKPACK_LAYER_CLASS.find(([pattern]) => pattern.test(className));
      if (!match) throw new Error(`${adapterId}: rendered backpack node has an unknown layer class "${className}"`);
      const bagId = (node.attrs['data-bag-id'] ?? '').trim();
      if (!bagId) throw new Error(`${adapterId}: rendered backpack layer ${match[1]} has no data-bag-id`);
      backpackLayers.push({ layer: match[1], bagId });
      continue;
    }
    const hand: 'left' | 'right' = node.attrs['data-hand'] === 'left' ? 'left' : 'right';
    const bagId = (node.attrs['data-bag-id'] ?? '').trim();
    const handheldId = (node.attrs['data-handheld-id'] ?? '').trim();
    if (bagId && handheldId) {
      throw new Error(`${adapterId}: rendered equipment node carries both data-bag-id "${bagId}" and data-handheld-id "${handheldId}"`);
    }
    if (!bagId && !handheldId) {
      throw new Error(`${adapterId}: rendered equipment node in ${hand} hand has neither data-bag-id nor data-handheld-id`);
    }
    const kind: 'handheld' | 'handbag' = bagId ? 'handbag' : 'handheld';
    const itemId = bagId || handheldId;
    const grip = node.points.grip;
    if (!grip || !grip.visible || !Number.isFinite(grip.x) || !Number.isFinite(grip.y)) {
      throw new Error(
        `${adapterId}: 真实渲染里的手持物 ${kind}(${itemId}) 在 ${hand} 手读不到握点 data-grip-point（visible=${String(grip?.visible)}）`,
      );
    }
    items.push({ hand, kind, itemId, gripKind: node.attrs['data-grip'] ?? '', grip: { x: grip.x, y: grip.y } });
  }
  return { items, backpackLayers };
}

function describeItems(items: readonly RenderedEquipmentItem[]): string {
  return items.length === 0 ? '(none)' : items.map((it) => `${it.hand}:${it.kind}:${it.itemId}`).join(', ');
}

export class LabAccessoryPageAdapter extends LabPageAdapter {
  constructor(opts: Omit<LabPageAdapterOptions, 'id' | 'version'> & { readonly id?: string; readonly version?: string }) {
    super({
      ...opts,
      id: opts.id ?? LAB_ACCESSORY_ADAPTER_ID,
      version: opts.version ?? LAB_ACCESSORY_ADAPTER_VERSION,
      capabilities: opts.capabilities ?? LAB_ACCESSORY_CAPABILITIES,
    });
  }

  protected override pointQuery(): LabPointQuery {
    return ITEM_QUERY;
  }

  protected override async observeFrame(): Promise<FrameBody> {
    const read = this.read;
    if (!read) throw new Error(`${this.id}: observe() before a frame was read`);
    const rules = (this.params.layerSpecs ?? []) as readonly LabLayerRule[];
    if (!Array.isArray(rules)) throw new Error(`${this.id}: parameters.layerSpecs must be an array of layer rules`);
    let layerData: LabLayerEvidence[] | null = null;
    if (rules.length > 0) {
      layerData = await this.bridge.layerEvidence(this.facing, rules);
      const seqAfter = await this.bridge.renderSeq();
      if (seqAfter !== read.renderSeq) {
        throw new Error(
          `frame ${this.nextFrame}: the page re-rendered between the geometry read (renderSeq ${read.renderSeq}) and the layer evidence (renderSeq ${seqAfter}): geometry, picture and occlusion evidence would not be the same render`,
        );
      }
    }
    // 基类在同一次 read 上落截图 / 局部放大并复核 renderSeq；下面的锚点 / 遮挡状态与它同一次渲染提交
    const body = await super.observeFrame();

    // ---- 1. 持物：核对声明（expectedItems）与真实渲染逐项一致，绝不悄悄接受多一件 / 少一件；
    //         双肩包配置 expectedItems 为空 + expectedBackpack=true，核对真实渲染的背包层齐全。
    const expectedRaw = this.params.expectedItems as readonly ExpectedEquipmentItem[] | undefined;
    if (!Array.isArray(expectedRaw)) {
      throw new Error(`${this.id}: case 没有声明 parameters.expectedItems 数组（持物通道必须核对真实渲染出来的东西）`);
    }
    const expectedBackpack = this.params.expectedBackpack === true;
    if (expectedRaw.length === 0 && !expectedBackpack) {
      throw new Error(`${this.id}: case 的 parameters.expectedItems 为空且没有声明 expectedBackpack=true`);
    }
    const { items, backpackLayers } = readEquipment(read.points, this.id);
    if (expectedBackpack) {
      if (items.length > 0) {
        throw new Error(`${this.id}: expectedBackpack case rendered unexpected hand equipment: ${describeItems(items)}`);
      }
      const required: readonly RenderedBackpackLayer['layer'][] =
        this.facing === 'down' ? ['behind', 'straps'] : this.facing === 'up' ? ['back'] : ['side', 'side-strap'];
      for (const layer of required) {
        if (!backpackLayers.some((entry) => entry.layer === layer)) {
          throw new Error(
            `${this.id}: real render for facing "${this.facing}" is missing backpack layer "${layer}" (rendered: ${backpackLayers.map((entry) => entry.layer).join(', ') || 'none'})`,
          );
        }
      }
    } else if (backpackLayers.length > 0) {
      throw new Error(`${this.id}: unexpected rendered backpack layers not declared in case parameters: ${backpackLayers.map((entry) => entry.layer).join(', ')}`);
    }
    const remaining = [...items];
    const matched: RenderedEquipmentItem[] = [];
    for (const expected of expectedRaw) {
      if (expected.hand !== 'left' && expected.hand !== 'right') throw new Error(`${this.id}: expectedItems has invalid hand "${String(expected.hand)}"`);
      if (expected.kind !== 'handheld' && expected.kind !== 'handbag') throw new Error(`${this.id}: expectedItems has invalid kind "${String(expected.kind)}"`);
      const index = remaining.findIndex(
        (it) => it.hand === expected.hand && it.kind === expected.kind && (expected.itemId === undefined || it.itemId === expected.itemId),
      );
      if (index < 0) {
        throw new Error(
          `${this.id}: expected ${expected.kind}${expected.itemId ? ` "${expected.itemId}"` : ''} in ${expected.hand} hand was not rendered (rendered: ${describeItems(items)})`,
        );
      }
      matched.push(remaining.splice(index, 1)[0]!);
    }
    if (remaining.length > 0) {
      throw new Error(`${this.id}: unexpected rendered equipment not declared in parameters.expectedItems: ${describeItems(remaining)} (expected: ${describeItems(matched)})`);
    }
    if (expectedBackpack && matched.length > 0) {
      throw new Error(`${this.id}: expectedBackpack case must not declare hand-held expectedItems (matched: ${describeItems(matched)})`);
    }
    const anchors: Anchor[] = [...body.anchors];
    const handsUsed = new Set<string>();
    for (const item of matched) {
      if (handsUsed.has(item.hand)) throw new Error(`${this.id}: two rendered equipment items share the ${item.hand} hand (${describeItems(matched)})`);
      handsUsed.add(item.hand);
      anchors.push({
        id: `item:${item.hand}`,
        p: { x: item.grip.x, y: item.grip.y, space: 'svg' },
        ownerId: this.who,
        visible: true,
        meta: { hand: item.hand, kind: item.kind, itemId: item.itemId, gripKind: item.gripKind, anchor: 'grip' },
      });
    }

    // ---- 2. 分层遮挡：前 / 后层锚点带文档序 zIndex；遮挡证据（含真实像素 alpha 覆盖率）写进 state.occlusion 交 D09
    const occlusion: Array<Record<string, unknown>> = [];
    const layerInfos: Array<Record<string, unknown>> = [];
    const layerAnchors = new Map<string, Anchor>();
    if (layerData) {
      for (const evidence of layerData) {
        occlusion.push({
          frontId: evidence.frontId,
          backId: evidence.backId,
          frontPaintsAbove: evidence.frontPaintsAbove,
          frontVisible: evidence.frontVisible,
          backVisible: evidence.backVisible,
          frontOpacity: evidence.frontOpacity,
          backOpacity: evidence.backOpacity,
          overlapAlpha: evidence.overlapAlpha,
          ...(evidence.overlap ? { overlap: evidence.overlap } : {}),
        });
        for (const info of [evidence.front, evidence.back]) {
          const anchorId = info.id;
          if (layerAnchors.has(anchorId)) continue;
          const layerAnchor: Anchor = {
            id: anchorId,
            p: { x: Number((info.bbox.x + info.bbox.width / 2).toFixed(4)), y: Number((info.bbox.y + info.bbox.height / 2).toFixed(4)), space: 'svg' },
            ownerId: this.who,
            visible: info.visible,
            zIndex: info.paintIndex,
            meta: {
              layer: true,
              selector: info.selector,
              paintIndex: info.paintIndex,
              opacity: info.opacity,
              bbox: { ...info.bbox },
            },
          };
          layerAnchors.set(anchorId, layerAnchor);
          layerInfos.push({ id: info.id, selector: info.selector, paintIndex: info.paintIndex, visible: info.visible, opacity: info.opacity, bbox: info.bbox });
        }
      }
      for (const anchor of layerAnchors.values()) anchors.push(anchor);
    }

    const baseProbes = Array.isArray(body.state.probes) ? (body.state.probes as ProbeResult[]) : [];
    const probes: ProbeResult[] = [...baseProbes];
    if (layerData) {
      probes.push({
        id: 'layers',
        verdict: 'PASS',
        metric: 'layers_resolved',
        actual: layerData.length * 2,
        limit: layerData.length * 2,
        unit: 'layers',
      });
    }
    return {
      ...body,
      anchors,
      state: {
        ...body.state,
        items: matched.map((it) => ({ hand: it.hand, kind: it.kind, itemId: it.itemId, gripKind: it.gripKind, grip: it.grip })),
        ...(expectedBackpack ? { backpack: { layers: backpackLayers } } : {}),
        ...(layerData ? { layers: layerInfos, occlusion } : {}),
        probes,
      },
    };
  }
}
