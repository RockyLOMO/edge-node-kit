/**
 * Pixi 2.5D 阶段一：单个角色的绘本纸娃娃绑定（消费 `gait3d` 投影帧，不持有步态控制器、不开帧循环）。
 *
 * 美术契约：
 * - 静态绘本切片（headBase / backHair / frontHairCrown / torsoClothing / skirt / gearBack / gearFront、手掌、鞋、手提包）
 *   100% 使用 `character.ts` `renderCharacterRigPartSources` 产出的 SVG 光栅化纹理，保留原绘本画风，不重画成 3D 风格；
 * - 动态弯曲部位（上臂/前臂皮肤、袖片、大腿/小腿皮肤、袜筒、连续裤筒）用预分配固定顶点数的 `MeshGeometry` 原位写
 *   `Float32Array`（meshLimbPrimitives），共享 `Texture.WHITE` 由 Pixi MeshPipe 自动合批、`tint` 上色，零 earcut 零逐帧几何分配；
 *   裤筒轮廓点列直接复用 `pantArt.ts` 的 `pantCanvasGeometry` 纯几何（与 2D SVG 裤筒同一真源，不拼/解析 SVG `d`）；
 * - 静止态零重绘：applyFrame 按帧姿态 FNV-1a 哈希做 settled 脏检查，未变帧直接跳过全部顶点与 zIndex 写入。
 * - `left` 复用 `right` 切片纹理并 `scale.x = -1` 水平镜像；斜向由 `gait3d` 连续投影肢体与深度，2D 壳片由调用方按迟滞选最近四向切片。
 */
import { Container, Sprite, type Texture } from 'pixi.js';
import {
  commitSolidMesh,
  collapseQuadSlots,
  createCapsuleMesh,
  createPolygonFillMesh,
  createQuadBandMesh,
  writeCapsule,
  writePolygonFill,
  writeSegmentQuad,
  writePolylineBand,
  type SolidMesh,
} from './meshLimbPrimitives';
import {
  RIG_PART_LOGICAL_H,
  RIG_PART_LOGICAL_W,
  type CharacterRigPartSources,
  type RigPartView,
  type RigSlicePartBundle,
  type RigStaticPartKey,
} from '../../../renderers/actor/character';
import { pantCanvasGeometry, type PantRuntimeParams } from '../../../renderers/actor/pantArt';
import { mixGarmentHex } from '../../../renderers/actor/clothingArt';
import { angleDelta } from '../../../core/scene/movement/gait';
import type { Gait3DFrame } from '../../../core/scene/movement/gait3d';

export type RigSliceKey = 'down' | 'up' | 'right';
export type FacingKey = 'down' | 'up' | 'left' | 'right';

export function rigTextureKeyForPart(view: RigSliceKey, part: RigStaticPartKey): string {
  return `${view}:part:${part}`;
}
export function rigTextureKeyForPalm(view: RigSliceKey, side: 'left' | 'right'): string {
  return `${view}:palm:${side}`;
}
export function rigTextureKeyForShoe(view: RigSliceKey, side: 'left' | 'right'): string {
  return `${view}:shoe:${side}`;
}
export function rigTextureKeyForShoeSole(view: RigSliceKey, side: 'left' | 'right'): string {
  return `${view}:shoe-sole:${side}`;
}
export function rigTextureKeyForHandItem(view: RigSliceKey, side: 'left' | 'right'): string {
  return `${view}:hand:${side}`;
}

export function sliceViewForFacing(facing: FacingKey): { view: RigPartView; mirror: boolean } {
  switch (facing) {
    case 'up':
      return { view: 'up', mirror: false };
    case 'left':
      return { view: 'right', mirror: true };
    case 'right':
      return { view: 'right', mirror: false };
    default:
      return { view: 'down', mirror: false };
  }
}

function hexToNum(c: string | undefined, fallback = 0xffffff): number {
  if (!c) return fallback;
  const s = c.trim();
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3) {
      const r = parseInt(h[0]! + h[0]!, 16);
      const g = parseInt(h[1]! + h[1]!, 16);
      const b = parseInt(h[2]! + h[2]!, 16);
      return (r << 16) | (g << 8) | b;
    }
    if (h.length >= 6) {
      const n = parseInt(h.slice(0, 6), 16);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallback;
}

interface FlatSleeveStroke {
  readonly color: number;
  readonly outlineColor: number;
  readonly width: number;
  readonly a: number;
  readonly b: number;
}

interface FlatSleeveLayer {
  readonly upper: readonly FlatSleeveStroke[];
  readonly fore: readonly FlatSleeveStroke[];
}

interface PantNumericStyle {
  readonly fill: number;
  readonly stroke: number;
  readonly farFill: number | null;
  readonly edge: number;
  readonly cuffFill: number | null;
  readonly cuffFillFar: number | null;
  readonly stripe: number | null;
  readonly crease: number | null;
}

interface LegVisual {
  readonly container: Container;
  readonly skinThigh: SolidMesh;
  readonly skinCalf: SolidMesh;
  readonly sock: SolidMesh;
  readonly pantFill: SolidMesh;
  readonly cuffFill: SolidMesh;
  readonly pantEdge: SolidMesh;
  readonly stripe: SolidMesh;
  readonly crease: SolidMesh;
  readonly shoe: Sprite;
  readonly shoeSole: Sprite;
  hasSoleTexture: boolean;
}

interface ArmBandEntry {
  readonly seg: 'upper' | 'fore';
  readonly isOutline: boolean;
  readonly solid: SolidMesh;
  readonly spec: FlatSleeveStroke;
}

interface ArmVisual {
  readonly upperOut: SolidMesh;
  readonly foreOut: SolidMesh;
  readonly upperSkin: SolidMesh;
  readonly foreSkin: SolidMesh;
  readonly bandOrder: ArmBandEntry[];
  readonly palm: Sprite;
  readonly handItem: Sprite;
}

/** 手臂皮肤与袖片外轮廓加宽（px，同源暗一阶色先描边再填内色，避免同色袖子与衣身融成一片） */
const ARM_OUTLINE_EXTRA = 2.4;
/** 分层绘制时较高 z 段在肘端回缩的轮廓比例，保证内侧无黑缝且外缘由低 z 段圆帽补齐 */
const SPLIT_ELBOW_INSET = 0.1;
const PANT_EDGE_WIDTH = 1.1;
const PANT_EDGE_MAX_SEGS = 10;

const DEG = Math.PI / 180;
const ALL_STATIC_PARTS: readonly RigStaticPartKey[] = ['gearBack', 'backHair', 'skirt', 'torsoClothing', 'gearFront', 'headBase', 'frontHairCrown'];

export interface RigApplyOptions {
  readonly sliceView: RigSliceKey;
  readonly mirror: boolean;
  readonly visible?: boolean;
}

function setZIfChanged(m: SolidMesh, z: number): void {
  if (m.mesh.zIndex !== z) m.mesh.zIndex = z;
}

function writeClosedEdgeSegments(
  out: Float32Array,
  pts: readonly { readonly x: number; readonly y: number }[],
  startSeg: number,
): number {
  const n = Math.min(pts.length, PANT_EDGE_MAX_SEGS - startSeg);
  for (let i = 0; i < n; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    writeSegmentQuad(out, (startSeg + i) * 8, a.x, a.y, b.x, b.y, PANT_EDGE_WIDTH);
  }
  return startSeg + n;
}

function isFarUpperFn(isSide: boolean, side: 'left' | 'right', nearSide: 'left' | 'right', elbowRelZ: number): boolean {
  return isSide ? side !== nearSide : elbowRelZ < 0;
}

function isFarForeFn(isSide: boolean, side: 'left' | 'right', nearSide: 'left' | 'right', wristRelZ: number): boolean {
  return isSide ? side !== nearSide : wristRelZ < 0;
}

export class ActorPixiRig {
  readonly root = new Container({ label: 'actor-pixi-rig', sortableChildren: true });

  private readonly bundle: CharacterRigPartSources;
  private readonly textures: ReadonlyMap<string, Texture>;
  private readonly shellSprites: Record<RigStaticPartKey, Sprite>;
  private readonly legs: Record<'left' | 'right', LegVisual>;
  private readonly arms: Record<'left' | 'right', ArmVisual>;

  private activeSliceView: RigSliceKey | null = null;
  private slice: RigSlicePartBundle;
  private mirror = false;

  private armSkinNearNum = 0xffffff;
  private armSkinFarNum = 0xffffff;
  private armSkinStrokeNum = 0xd9a077;
  private legSkinNearNum = 0xffffff;
  private legSkinFarNum = 0xffffff;
  private sleeveLayers: FlatSleeveLayer[] = [];
  private legPantParams: Record<'left' | 'right', PantRuntimeParams | null> = { left: null, right: null };
  private legPantStyle: Record<'left' | 'right', PantNumericStyle | null> = { left: null, right: null };
  private legSockNum: Record<'left' | 'right', number | null> = { left: null, right: null };

  private lastPoseHash = -1;
  private poseDirty = true;

  constructor(bundle: CharacterRigPartSources, textures: ReadonlyMap<string, Texture>) {
    this.bundle = bundle;
    this.textures = textures;
    this.slice = bundle.slices.down;

    this.shellSprites = {} as Record<RigStaticPartKey, Sprite>;
    for (const key of ALL_STATIC_PARTS) {
      const tex = textures.get(rigTextureKeyForPart('down', key)) ?? null;
      const s = new Sprite(tex ?? undefined);
      s.label = `part:${key}`;
      s.anchor.set(0.5, 0.5);
      this.shellSprites[key] = s;
      this.root.addChild(s);
    }

    const makeLeg = (side: 'left' | 'right'): LegVisual => {
      const c = new Container({ label: `leg-${side}`, sortableChildren: false });
      const skinThigh = createCapsuleMesh(`leg-skin-thigh-${side}`);
      const skinCalf = createCapsuleMesh(`leg-skin-calf-${side}`);
      const sock = createCapsuleMesh(`leg-sock-${side}`);
      const pantFill = createPolygonFillMesh(6, `leg-pant-fill-${side}`);
      const cuffFill = createPolygonFillMesh(4, `leg-cuff-fill-${side}`);
      const pantEdge = createQuadBandMesh(PANT_EDGE_MAX_SEGS, `leg-pant-edge-${side}`);
      const stripe = createQuadBandMesh(4, `leg-pant-stripe-${side}`);
      const crease = createQuadBandMesh(4, `leg-pant-crease-${side}`);
      const meshes = [skinThigh, skinCalf, sock, pantFill, cuffFill, pantEdge, stripe, crease];
      for (const m of meshes) {
        m.mesh.tint = 0xffffff;
        c.addChild(m.mesh);
      }
      const shoe = new Sprite(undefined);
      shoe.label = `shoe-${side}`;
      const shoeSole = new Sprite(undefined);
      shoeSole.label = `shoe-sole-${side}`;
      shoeSole.visible = false;
      c.addChild(shoe);
      c.addChild(shoeSole);
      this.root.addChild(c);
      return { container: c, skinThigh, skinCalf, sock, pantFill, cuffFill, pantEdge, stripe, crease, shoe, shoeSole, hasSoleTexture: false };
    };
    const makeArm = (side: 'left' | 'right'): ArmVisual => {
      const upperOut = createCapsuleMesh(`arm-upper-out-${side}`);
      const foreOut = createCapsuleMesh(`arm-fore-out-${side}`);
      const upperSkin = createCapsuleMesh(`arm-upper-skin-${side}`);
      const foreSkin = createCapsuleMesh(`arm-fore-skin-${side}`);
      // 与旧 drawArmGraphics 完全一致的插入顺序：上臂描边、前臂描边、上臂肤色、前臂肤色、袖片色带
      this.root.addChild(upperOut.mesh, foreOut.mesh, upperSkin.mesh, foreSkin.mesh);
      const palm = new Sprite(undefined);
      palm.label = `palm-${side}`;
      const handItem = new Sprite(undefined);
      handItem.label = `hand-item-${side}`;
      this.root.addChild(palm);
      this.root.addChild(handItem);
      return { upperOut, foreOut, upperSkin, foreSkin, bandOrder: [], palm, handItem };
    };

    this.legs = { right: makeLeg('right'), left: makeLeg('left') };
    this.arms = { right: makeArm('right'), left: makeArm('left') };
    this.setSlice('down', false);
  }

  /** 切换当前切片（down / up / right）与镜像；未变化时零开销返回 */
  setSlice(view: RigSliceKey, mirror = false): void {
    const sliceChanged = this.activeSliceView !== view;
    const mirrorChanged = this.mirror !== mirror;
    if (!sliceChanged && !mirrorChanged) return;
    this.poseDirty = true;
    this.mirror = mirror;
    if (sliceChanged) {
      this.activeSliceView = view;
      this.slice = this.bundle.slices[view];
    }
    const slice = this.slice;

    for (const key of ALL_STATIC_PARTS) {
      const sp = this.shellSprites[key];
      if (sliceChanged) {
        const pv = key === 'skirt' ? slice.pivots.skirt : key === 'headBase' || key === 'backHair' || key === 'frontHairCrown' ? slice.pivots.neck : slice.pivots.pelvis;
        sp.anchor.set(pv.x / RIG_PART_LOGICAL_W, pv.y / RIG_PART_LOGICAL_H);
        const tex = this.textures.get(rigTextureKeyForPart(view, key));
        if (tex) sp.texture = tex;
        sp.visible = slice.hasContent[key] && Boolean(tex);
      }
      sp.scale.x = mirror ? -Math.abs(sp.scale.x || 1) : Math.abs(sp.scale.x || 1);
      sp.scale.y = 1;
    }

    if (sliceChanged || mirrorChanged) {
      for (const side of ['left', 'right'] as const) {
        const palmSpec = slice.palms[side];
        const palmTex = this.textures.get(rigTextureKeyForPalm(view, side));
        const palmSp = this.arms[side].palm;
        if (sliceChanged && palmTex) palmSp.texture = palmTex;
        if (sliceChanged) {
          palmSp.anchor.set(palmSpec.pivot.x / RIG_PART_LOGICAL_W, palmSpec.pivot.y / RIG_PART_LOGICAL_H);
          palmSp.visible = Boolean(palmTex);
        }
        palmSp.scale.set(mirror ? -1 : 1, 1);

        const legSpec = slice.legs[side];
        const shoeTex = this.textures.get(rigTextureKeyForShoe(view, side));
        const shoeSp = this.legs[side].shoe;
        if (sliceChanged && shoeTex) shoeSp.texture = shoeTex;
        if (sliceChanged) {
          shoeSp.anchor.set(legSpec.restSole.x / RIG_PART_LOGICAL_W, legSpec.restSole.y / RIG_PART_LOGICAL_H);
          shoeSp.visible = Boolean(shoeTex);
          shoeSp.alpha = 1;
        }
        shoeSp.scale.set(mirror ? -1 : 1, 1);

        const soleTex = this.textures.get(rigTextureKeyForShoeSole(view, side));
        const soleSp = this.legs[side].shoeSole;
        if (sliceChanged) {
          this.legs[side].hasSoleTexture = Boolean(soleTex);
          if (soleTex) soleSp.texture = soleTex;
          soleSp.anchor.set(legSpec.restSole.x / RIG_PART_LOGICAL_W, legSpec.restSole.y / RIG_PART_LOGICAL_H);
          soleSp.visible = false;
          soleSp.alpha = 0;
        }
        soleSp.scale.set(mirror ? -1 : 1, 1);

        const handItem = slice.handItems[side];
        const hiTex = handItem ? this.textures.get(rigTextureKeyForHandItem(view, side)) : undefined;
        const hiSp = this.arms[side].handItem;
        if (sliceChanged && hiTex) hiSp.texture = hiTex;
        if (sliceChanged) {
          hiSp.visible = Boolean(handItem && hiTex);
          if (handItem && hiTex) hiSp.anchor.set(handItem.pivot.x / RIG_PART_LOGICAL_W, handItem.pivot.y / RIG_PART_LOGICAL_H);
        }
        hiSp.scale.set(mirror ? -1 : 1, 1);
      }
    }

    if (sliceChanged || mirrorChanged) {
      this.armSkinNearNum = hexToNum(slice.armSkinNear);
      this.armSkinFarNum = hexToNum(slice.armSkinFar);
      this.armSkinStrokeNum = hexToNum(slice.armSkinStroke, hexToNum(mixGarmentHex(slice.armSkinNear, '#8A5234', 0.28)));
      this.legSkinNearNum = hexToNum(slice.legSkinNear);
      this.legSkinFarNum = hexToNum(slice.legSkinFar);
      if (sliceChanged) {
        const layers: FlatSleeveLayer[] = [];
        for (const layer of slice.sleeves) {
          const upper: FlatSleeveStroke[] = [];
          const fore: FlatSleeveStroke[] = [];
          const layerOutlineHex = layer.outline;
          for (let i = 0; i < layer.strokes.length; i += 1) {
            const st = layer.strokes[i]!;
            // 跳过 clothing.ts 为 2D SVG 预置的首层白色外垫边（Pixi 改用同源暗一阶外轮廓描边，避免双层杂边）
            if (
              i === 0 &&
              layer.strokes.length > 1 &&
              st.fill.trim().toUpperCase() === '#FFFFFF' &&
              Math.abs(st.width - (layer.strokes[1]!.width + 1.4)) < 0.05
            ) {
              continue;
            }
            const rawOutline = layerOutlineHex ?? mixGarmentHex(st.fill, '#4A2B4F', 0.34);
            const outlineHex =
              st.fill.trim().toUpperCase() === rawOutline.trim().toUpperCase()
                ? mixGarmentHex(st.fill, '#2B1633', 0.24)
                : rawOutline;
            const color = hexToNum(st.fill);
            const outlineColor = hexToNum(outlineHex);
            if (st.upper[1] > st.upper[0]) upper.push({ color, outlineColor, width: st.width, a: st.upper[0], b: st.upper[1] });
            if (st.fore && st.fore[1] > st.fore[0]) fore.push({ color, outlineColor, width: st.width, a: st.fore[0], b: st.fore[1] });
          }
          if (upper.length > 0 || fore.length > 0) layers.push({ upper, fore });
        }
        this.sleeveLayers = layers;
      }
      for (const side of ['left', 'right'] as const) {
        const legSpec = slice.legs[side];
        this.legPantParams[side] = legSpec.pant
          ? mirror
            ? { ...legSpec.pant.params, outer: (legSpec.pant.params.outer === -1 ? 1 : -1) as -1 | 1 }
            : legSpec.pant.params
          : null;
        if (legSpec.pant) {
          const rawCuff = legSpec.pant.style.cuff?.fill;
          const silHex = legSpec.pant.farFill ?? legSpec.pant.style.fill;
          this.legPantStyle[side] = {
            fill: hexToNum(legSpec.pant.style.fill),
            stroke: hexToNum(legSpec.pant.style.stroke),
            farFill: legSpec.pant.farFill ? hexToNum(legSpec.pant.farFill) : null,
            edge: hexToNum(legSpec.pant.style.edge ?? legSpec.pant.style.stroke),
            cuffFill: rawCuff ? hexToNum(rawCuff) : null,
            cuffFillFar: rawCuff ? hexToNum(mixGarmentHex(rawCuff, silHex, 0.35)) : null,
            stripe: legSpec.pant.style.stripe ? hexToNum(legSpec.pant.style.stripe) : null,
            crease: legSpec.pant.style.crease ? hexToNum(legSpec.pant.style.crease) : null,
          };
        } else {
          this.legPantStyle[side] = null;
        }
        this.legSockNum[side] = legSpec.sock ? hexToNum(legSpec.sock.fill) : null;
      }
    }

    if (sliceChanged) this.rebuildSleeveBandMeshes();
  }

  /** 切片切换时按 sleeveLayers 精确重建袖片色带 Mesh（仅换朝向时发生，非每帧） */
  private rebuildSleeveBandMeshes(): void {
    for (const side of ['left', 'right'] as const) {
      const arm = this.arms[side];
      for (const b of arm.bandOrder) b.solid.mesh.destroy({ children: false, texture: false, textureSource: false });
      arm.bandOrder.length = 0;
      const pushBand = (seg: 'upper' | 'fore', spec: FlatSleeveStroke, isOutline: boolean): void => {
        const solid = createQuadBandMesh(1, `sleeve-${side}-${seg}-${isOutline ? 'out' : 'fill'}`);
        solid.mesh.tint = isOutline ? spec.outlineColor : spec.color;
        solid.mesh.visible = false;
        // 插到手掌之前，保持 palm / handItem 永远在手臂之上（palm 有自己的 zIndex，这里只维持 tie-break 顺序）
        this.root.addChildAt(solid.mesh, Math.max(0, this.root.getChildIndex(arm.palm)));
        arm.bandOrder.push({ seg, isOutline, solid, spec });
      };
      for (const layer of this.sleeveLayers) {
        for (const s of layer.upper) pushBand('upper', s, true);
        for (const s of layer.fore) pushBand('fore', s, true);
        for (const s of layer.upper) pushBand('upper', s, false);
        for (const s of layer.fore) pushBand('fore', s, false);
      }
      // palm 与 handItem 在切片的 setSlice 后段重新设置属性；此处确保两者在 root 子序中排在色带之后
      this.root.addChild(arm.palm, arm.handItem);
    }
  }

  /** 外部换装或共享纹理替换后调用，强制下一帧重算（不动 PoseHash 以外的节点） */
  invalidatePose(): void {
    this.poseDirty = true;
  }

  /** 帧姿态 FNV-1a 哈希（量化 1/128 像素精度；零字符串分配，静止角色跨帧哈希稳定） */
  private hashFrame(f: Gait3DFrame, opts: RigApplyOptions): number {
    let h = 2166136261 >>> 0;
    const mix = (v: number): void => {
      h = Math.imul(h ^ (Math.round(v * 128) | 0), 16777619) >>> 0;
    };
    mix(opts.mirror ? 1 : 0);
    mix((opts.visible ?? true) ? 1 : 0);
    for (const ch of opts.sliceView) mix(ch.charCodeAt(0));
    mix(f.pelvis.x); mix(f.pelvis.y); mix(f.torsoRotationRad); mix(f.headRotationRad); mix(f.skirtSwayDeg); mix(f.headingRad);
    mix(f.legOrder[0] === 'left' ? 1 : 2);
    for (const side of ['left', 'right'] as const) {
      const l = f.legs[side];
      mix(l.hip.x); mix(l.hip.y); mix(l.knee.x); mix(l.knee.y); mix(l.ankle.x); mix(l.ankle.y);
      mix(l.sole.x); mix(l.sole.y); mix(l.toe.x); mix(l.toe.y); mix(l.footPitchDeg); mix(l.heelKick);
      const a = f.arms[side];
      mix(a.shoulder.x); mix(a.shoulder.y); mix(a.elbow.x); mix(a.elbow.y); mix(a.wrist.x); mix(a.wrist.y);
      mix(a.palm.x); mix(a.palm.y); mix(a.handAngleDeg); mix(a.shoulder3.w); mix(a.elbow3.w); mix(a.wrist3.w);
    }
    return h >>> 0;
  }

  /** 用一帧 `gait3d` 结果驱动全部 Sprite 与 Mesh 顶点缓冲更新；返回顶点写入段耗时（ms）与是否静止跳过 */
  applyFrame(f: Gait3DFrame, opts: RigApplyOptions): { readonly graphicsMs: number; readonly skipped: boolean } {
    const visible = opts.visible ?? true;
    this.root.visible = visible;
    const hash = this.hashFrame(f, opts);
    if (!this.poseDirty && hash === this.lastPoseHash) {
      return { graphicsMs: 0, skipped: true };
    }
    this.poseDirty = false;
    this.lastPoseHash = hash;

    const mirror = opts.mirror;
    this.setSlice(opts.sliceView, mirror);

    const zTorso = f.pelvis.z;
    const slice = this.slice;
    const bias = slice.depthBias;
    const rT = f.torsoRotationRad;
    const cosR = Math.cos(rT);
    const sinR = Math.sin(rT);

    const setShell = (key: RigStaticPartKey, pvX: number, pvY: number, rot: number, z: number): void => {
      const sp = this.shellSprites[key];
      if (!sp.visible) return;
      const dx = pvX - 160;
      const dy = pvY - 300;
      sp.position.set(f.pelvis.x + dx * cosR - dy * sinR, f.pelvis.y + dx * sinR + dy * cosR);
      sp.rotation = rot;
      if (sp.zIndex !== z) sp.zIndex = z;
    };

    setShell('torsoClothing', slice.pivots.pelvis.x, slice.pivots.pelvis.y, rT, zTorso + bias.torsoClothing);
    setShell('gearBack', slice.pivots.pelvis.x, slice.pivots.pelvis.y, rT, zTorso + bias.gearBack);
    setShell('gearFront', slice.pivots.pelvis.x, slice.pivots.pelvis.y, rT, zTorso + bias.gearFront);
    setShell('skirt', slice.pivots.skirt.x, slice.pivots.skirt.y, rT + f.skirtSwayDeg * DEG, zTorso + bias.skirt);
    const neckX = slice.pivots.neck.x;
    const neckY = slice.pivots.neck.y;
    setShell('headBase', neckX, neckY, f.headRotationRad, zTorso + bias.headBase);
    setShell('backHair', neckX, neckY, f.headRotationRad, zTorso + bias.backHair);
    setShell('frontHairCrown', neckX, neckY, f.headRotationRad, zTorso + bias.frontHairCrown);

    const psi = f.headingRad;
    const sinH = Math.sin(psi);
    const cosH = Math.cos(psi);
    const zCamOf = (p: { u: number; w: number }): number => p.u * sinH + p.w * cosH;
    const isSide = this.slice.view === 'right';
    const isBack = this.slice.view === 'up';
    const nearArmSide: 'left' | 'right' = zCamOf(f.arms.right.shoulder3) >= zCamOf(f.arms.left.shoulder3) ? 'right' : 'left';

    const t0 = performance.now();

    for (const side of ['left', 'right'] as const) {
      const leg = f.legs[side];
      const legSpec = slice.legs[side];
      const legVis = this.legs[side];
      const farLegByCam = isSide ? side !== nearArmSide : side === f.legOrder[0];
      this.drawLegMeshes(legVis, leg.hip, leg.knee, leg.ankle, leg.sole, side, farLegByCam, legSpec.legWidth, Boolean(legSpec.pant));

      const shoeSp = legVis.shoe;
      const soleSp = legVis.shoeSole;
      const pitchRad = leg.footPitchDeg * DEG;
      if (isSide) {
        const dx = leg.toe.x - leg.sole.x;
        const dy = leg.toe.y - leg.sole.y;
        const targetDeg = Math.atan2(dy, dx) / DEG;
        shoeSp.rotation = Math.abs(dx) < 2.5 ? (mirror ? -pitchRad : pitchRad) : angleDelta(mirror ? 180 : 0, targetDeg) * DEG;
        const heelBoost = leg.heelKick * 0.1;
        shoeSp.scale.set(mirror ? -1 : 1, 1 + heelBoost);
        shoeSp.position.set(leg.sole.x, leg.sole.y - leg.heelKick * 1.5);
        shoeSp.alpha = 1;
        soleSp.visible = false;
      } else if (isBack) {
        const soleMix = Math.max(0, Math.min(1, (leg.footPitchDeg - 18) / 26));
        const syShoe = 1 + leg.heelKick * 0.14;
        const sxShoe = 1 + leg.heelKick * 0.04;
        const liftY = leg.heelKick * 2.5;
        shoeSp.rotation = 0;
        shoeSp.scale.set(sxShoe, syShoe);
        shoeSp.position.set(leg.sole.x, leg.sole.y - liftY);
        if (legVis.hasSoleTexture && soleMix > 0.02) {
          shoeSp.alpha = 1 - soleMix;
          soleSp.visible = true;
          soleSp.alpha = soleMix;
          soleSp.rotation = 0;
          soleSp.scale.set(sxShoe, syShoe);
          soleSp.position.set(leg.sole.x, leg.sole.y - liftY);
        } else {
          shoeSp.alpha = 1;
          soleSp.visible = false;
        }
      } else {
        shoeSp.rotation = 0;
        const syShoe = 1 + leg.heelKick * 0.06;
        const sxShoe = 1 - leg.heelKick * 0.04;
        shoeSp.scale.set(sxShoe, syShoe);
        shoeSp.position.set(leg.sole.x, leg.sole.y - leg.heelKick * 1.5);
        shoeSp.alpha = 1;
        soleSp.visible = false;
      }
      const legZ = zTorso + (isSide ? (farLegByCam ? -26 : -24) : farLegByCam ? -20 : -17);
      if (legVis.container.zIndex !== legZ) legVis.container.zIndex = legZ;
    }

    for (const side of ['left', 'right'] as const) {
      const a = f.arms[side];
      const zShoulderCam = zCamOf(a.shoulder3);
      const elbowRelZ = zCamOf(a.elbow3) - zShoulderCam;
      const wristRelZ = zCamOf(a.wrist3) - zShoulderCam;
      const relZ = wristRelZ * 0.5 + elbowRelZ * 0.5;
      const armVis = this.arms[side];

      let upperZ: number;
      let foreZ: number;
      let palmZ: number;
      let handItemZ: number;
      let splitDraw = false;
      let upperAboveFore = false;

      if (isSide) {
        const isNear = side === nearArmSide;
        if (isNear) {
          upperZ = zTorso + 6 + Math.max(-1, Math.min(3, relZ * 0.1));
          foreZ = upperZ + 0.2;
          palmZ = Math.max(upperZ + 1, zTorso + 13);
        } else {
          upperZ = zTorso - 20 + Math.max(-2, Math.min(2, relZ * 0.1));
          foreZ = upperZ + 0.2;
          palmZ = upperZ + 0.5;
        }
        handItemZ = palmZ + 0.25;
      } else if (isBack) {
        const upperFront = elbowRelZ >= 0;
        const foreFront = wristRelZ >= 0;
        upperZ = upperFront
          ? zTorso + 1.25 + Math.min(0.15, elbowRelZ * 0.005)
          : zTorso - 14 + Math.max(-2, elbowRelZ * 0.05);
        foreZ = foreFront
          ? zTorso + 1.45 + Math.min(0.15, wristRelZ * 0.005)
          : zTorso - 13.6 + Math.max(-2, wristRelZ * 0.05);
        palmZ = foreFront ? zTorso + 1.7 : foreZ + 0.3;
        handItemZ = foreFront ? zTorso + 1.9 : palmZ + 0.2;
        splitDraw = upperFront !== foreFront;
        upperAboveFore = upperFront && !foreFront;
      } else {
        const upperFront = elbowRelZ >= 0;
        const foreFront = wristRelZ >= 0;
        const deepBackSwing = !upperFront && wristRelZ < -4;
        upperZ = upperFront
          ? zTorso + 6 + Math.min(6, elbowRelZ * 0.2)
          : deepBackSwing
            ? zTorso - 14 + Math.max(-2, elbowRelZ * 0.05)
            : zTorso - 6 + Math.max(-3, elbowRelZ * 0.1);
        foreZ = foreFront
          ? zTorso + 6.5 + Math.min(6, wristRelZ * 0.2)
          : deepBackSwing
            ? zTorso - 13.6 + Math.max(-2, wristRelZ * 0.05)
            : zTorso - 5.6 + Math.max(-3, wristRelZ * 0.1);
        palmZ = foreZ + 0.6;
        handItemZ = palmZ + 0.25;
        splitDraw = upperFront !== foreFront;
        upperAboveFore = upperFront && !foreFront;
      }

      if (!splitDraw) {
        const isFarArm = isSide ? side !== nearArmSide : relZ < 0;
        this.drawArmSegmentMeshes(armVis, 'upper', a.shoulder.x, a.shoulder.y, a.elbow.x, a.elbow.y, isFarArm, false, upperZ);
        this.drawArmSegmentMeshes(armVis, 'fore', a.elbow.x, a.elbow.y, a.wrist.x, a.wrist.y, isFarArm, false, upperZ);
      } else {
        this.drawArmSegmentMeshes(armVis, 'upper', a.shoulder.x, a.shoulder.y, a.elbow.x, a.elbow.y, isFarUpperFn(isSide, side, nearArmSide, elbowRelZ), upperAboveFore, upperZ);
        this.drawArmSegmentMeshes(armVis, 'fore', a.elbow.x, a.elbow.y, a.wrist.x, a.wrist.y, isFarForeFn(isSide, side, nearArmSide, wristRelZ), !upperAboveFore, foreZ);
      }

      const palmSp = armVis.palm;
      palmSp.position.set(a.wrist.x, a.wrist.y);
      if (palmSp.zIndex !== palmZ) palmSp.zIndex = palmZ;
      const restAngle = slice.palms[side].restAngleDeg;
      palmSp.rotation = angleDelta(mirror ? -restAngle : restAngle, a.handAngleDeg) * DEG;

      const hiSp = armVis.handItem;
      hiSp.visible = Boolean(slice.handItems[side]) && visible;
      if (hiSp.visible) {
        hiSp.position.set(a.palm.x, a.palm.y);
        hiSp.rotation = 0;
        if (hiSp.zIndex !== handItemZ) hiSp.zIndex = handItemZ;
      }
    }

    const graphicsMs = performance.now() - t0;
    return { graphicsMs, skipped: false };
  }

  /** 写单侧手臂的一段（upper 或 fore）全部胶囊与袖片色带 Mesh：同 z 内按创建插入序与旧 drawArmGraphics 严格一致 */
  private drawArmSegmentMeshes(
    arm: ArmVisual,
    seg: 'upper' | 'fore',
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    isFarArm: boolean,
    trimElbowOutline: boolean,
    z: number,
  ): void {
    const skinColor = isFarArm ? this.armSkinFarNum : this.armSkinNearNum;
    const sw = this.slice.armStrokeWidth;
    const outMesh = seg === 'upper' ? arm.upperOut : arm.foreOut;
    const skinMesh = seg === 'upper' ? arm.upperSkin : arm.foreSkin;

    const dx = x1 - x0;
    const dy = y1 - y0;
    const oa = trimElbowOutline && seg === 'fore' ? SPLIT_ELBOW_INSET : 0;
    const ob = trimElbowOutline && seg === 'upper' ? 1 - SPLIT_ELBOW_INSET : 1;

    outMesh.mesh.tint = this.armSkinStrokeNum;
    writeCapsule(outMesh, x0 + dx * oa, y0 + dy * oa, x0 + dx * ob, y0 + dy * ob, sw + ARM_OUTLINE_EXTRA);
    setZIfChanged(outMesh, z);

    skinMesh.mesh.tint = skinColor;
    writeCapsule(skinMesh, x0, y0, x1, y1, sw);
    setZIfChanged(skinMesh, z);

    for (const b of arm.bandOrder) {
      if (b.seg !== seg) continue;
      const s = b.spec;
      const sa = trimElbowOutline && seg === 'fore' && s.a <= 0.01 ? Math.min(s.b, s.a + SPLIT_ELBOW_INSET) : s.a;
      const sb = trimElbowOutline && seg === 'upper' && s.b >= 0.99 ? Math.max(s.a, s.b - SPLIT_ELBOW_INSET) : s.b;
      const m = b.solid.mesh;
      if (sb <= sa) {
        m.visible = false;
        continue;
      }
      m.visible = true;
      const w = b.isOutline ? s.width + ARM_OUTLINE_EXTRA : s.width;
      writeSegmentQuad(b.solid.positions, 0, x0 + dx * sa, y0 + dy * sa, x0 + dx * sb, y0 + dy * sb, w);
      commitSolidMesh(b.solid);
      setZIfChanged(b.solid, z);
    }
  }

  private drawLegMeshes(
    leg: LegVisual,
    hip: { x: number; y: number },
    knee: { x: number; y: number },
    ankle: { x: number; y: number },
    sole: { x: number; y: number },
    side: 'left' | 'right',
    isFarLeg: boolean,
    legWidth: number,
    hasPant: boolean,
  ): void {
    const skinColor = isFarLeg ? this.legSkinFarNum : this.legSkinNearNum;
    leg.skinThigh.mesh.tint = skinColor;
    writeCapsule(leg.skinThigh, hip.x, hip.y, knee.x, knee.y, legWidth);
    leg.skinCalf.mesh.tint = skinColor;
    writeCapsule(leg.skinCalf, knee.x, knee.y, ankle.x, ankle.y, legWidth * 0.9);

    const sockColor = this.legSockNum[side];
    if (sockColor !== null && !hasPant) {
      leg.sock.mesh.visible = true;
      leg.sock.mesh.tint = sockColor;
      writeCapsule(leg.sock, knee.x + (ankle.x - knee.x) * 0.08, knee.y + (ankle.y - knee.y) * 0.08, ankle.x, ankle.y, legWidth + 1.4);
    } else {
      leg.sock.mesh.visible = false;
    }

    const pStyle = this.legPantStyle[side];
    const params = this.legPantParams[side];
    const showPant = Boolean(params && pStyle);
    leg.pantFill.mesh.visible = showPant;
    leg.cuffFill.mesh.visible = false;
    leg.pantEdge.mesh.visible = showPant;
    leg.stripe.mesh.visible = false;
    leg.crease.mesh.visible = false;
    if (!params || !pStyle) return;

    const rest = { hipX: hip.x, hipY: hip.y, kneeX: knee.x, kneeY: knee.y, soleX: sole.x, soleY: sole.y };
    const geom = pantCanvasGeometry(hip, rest, params);
    const silFill = isFarLeg && pStyle.farFill !== null ? pStyle.farFill : pStyle.fill;

    leg.pantFill.mesh.tint = silFill;
    writePolygonFill(leg.pantFill, geom.silhouette, 6);

    let edgeSegs = writeClosedEdgeSegments(leg.pantEdge.positions, geom.silhouette, 0);
    if (pStyle.cuffFill !== null && geom.cuff) {
      leg.cuffFill.mesh.visible = true;
      leg.cuffFill.mesh.tint = isFarLeg && pStyle.cuffFillFar !== null ? pStyle.cuffFillFar : pStyle.cuffFill;
      writePolygonFill(leg.cuffFill, geom.cuff, 4);
      edgeSegs = writeClosedEdgeSegments(leg.pantEdge.positions, geom.cuff, edgeSegs);
    }
    collapseQuadSlots(leg.pantEdge.positions, edgeSegs, PANT_EDGE_MAX_SEGS);
    leg.pantEdge.mesh.tint = pStyle.edge;
    commitSolidMesh(leg.pantEdge);

    if (pStyle.stripe !== null && geom.stripe) {
      leg.stripe.mesh.visible = true;
      leg.stripe.mesh.tint = pStyle.stripe;
      writePolylineBand(leg.stripe, geom.stripe, 2.2, 4);
    }
    if (pStyle.crease !== null && geom.crease) {
      leg.crease.mesh.visible = true;
      leg.crease.mesh.tint = pStyle.crease;
      writePolylineBand(leg.crease, geom.crease, 1, 4);
    }
  }

  destroy(): void {
    // 不销毁共享纹理（由 TextureBank/TextureCache 引用计数管理）
    this.root.destroy({ children: true, texture: false, textureSource: false });
  }
}
