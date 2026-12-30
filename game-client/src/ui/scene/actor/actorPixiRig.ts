/**
 * Pixi 2.5D 阶段一：单个角色的绘本纸娃娃绑定（消费 `gait3d` 投影帧，不持有步态控制器、不开帧循环）。
 *
 * 美术契约：
 * - 静态绘本切片（headBase / backHair / frontHairCrown / torsoClothing / skirt / gearBack / gearFront、手掌、鞋、手提包）
 *   100% 使用 `character.ts` `renderCharacterRigPartSources` 产出的 SVG 光栅化纹理，保留原绘本画风，不重画成 3D 风格；
 * - 动态弯曲部位（上臂/前臂皮肤、袖片描边、大腿/小腿皮肤、袜筒、连续裤筒）用 `PIXI.Graphics` 按 `gait3d` 投影关节每帧实时绘制，
 *   裤筒点列直接复用 `pantArt.ts` 的 `pantCanvasGeometry` 纯几何（与 2D SVG 裤筒同一真源，不拼/解析 SVG `d`）；
 * - `left` 复用 `right` 切片纹理并 `scale.x = -1` 水平镜像；斜向由 `gait3d` 连续投影肢体与深度，2D 壳片由调用方按迟滞选最近四向切片。
 */
import { Container, Graphics, Sprite, type LineCap, type LineJoin, type Texture } from 'pixi.js';
import {
  RIG_PART_LOGICAL_H,
  RIG_PART_LOGICAL_W,
  type CharacterRigPartSources,
  type RigLegPartSpec,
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
  readonly graphics: Graphics;
  readonly shoe: Sprite;
  readonly shoeSole: Sprite;
  hasSoleTexture: boolean;
}

interface ArmVisual {
  readonly upperGraphics: Graphics;
  readonly foreGraphics: Graphics;
  readonly palm: Sprite;
  readonly handItem: Sprite;
}

/** 手臂皮肤与袖片外轮廓加宽（px，同源暗一阶色先描边再填内色，避免同色袖子与衣身融成一片） */
const ARM_OUTLINE_EXTRA = 2.4;
/** 分层绘制时较高 z 段在肘端回缩的轮廓比例，保证内侧无黑缝且外缘由低 z 段圆帽补齐 */
const SPLIT_ELBOW_INSET = 0.1;

function makeStrokeOpts(width: number, color: number, cap: LineCap) {
  return { width, color, alpha: 1, cap, join: 'round' as LineJoin };
}

const DEG = Math.PI / 180;
/** 转成全新的扁平 number[]：Pixi v8 `new Polygon(points)` 直接持有数组引用，绝不能复用可变共享缓冲 */
function flatPoints(pts: readonly { x: number; y: number }[]): number[] {
  const out: number[] = new Array(pts.length * 2);
  for (let i = 0; i < pts.length; i += 1) {
    out[i * 2] = pts[i]!.x;
    out[i * 2 + 1] = pts[i]!.y;
  }
  return out;
}
const ALL_STATIC_PARTS: readonly RigStaticPartKey[] = ['gearBack', 'backHair', 'skirt', 'torsoClothing', 'gearFront', 'headBase', 'frontHairCrown'];

export interface RigApplyOptions {
  readonly sliceView: RigSliceKey;
  readonly mirror: boolean;
  readonly visible?: boolean;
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

  private readonly stMain = makeStrokeOpts(13, 0xffffff, 'round');
  private readonly stSleeve = makeStrokeOpts(13, 0xffffff, 'round');
  private readonly stPantCore = makeStrokeOpts(18, 0xffffff, 'butt');
  private readonly stPantEdge = makeStrokeOpts(0.9, 0x000000, 'round');
  private readonly stDecor = makeStrokeOpts(1.2, 0x000000, 'round');
  private readonly fillPoly = { color: 0xffffff, alpha: 1 };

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
      const g = new Graphics({ label: `leg-graphics-${side}` });
      const shoe = new Sprite(undefined);
      shoe.label = `shoe-${side}`;
      const shoeSole = new Sprite(undefined);
      shoeSole.label = `shoe-sole-${side}`;
      shoeSole.visible = false;
      c.addChild(g);
      c.addChild(shoe);
      c.addChild(shoeSole);
      this.root.addChild(c);
      return { container: c, graphics: g, shoe, shoeSole, hasSoleTexture: false };
    };
    const makeArm = (side: 'left' | 'right'): ArmVisual => {
      const upperGraphics = new Graphics({ label: `arm-upper-graphics-${side}` });
      const foreGraphics = new Graphics({ label: `arm-fore-graphics-${side}` });
      const palm = new Sprite(undefined);
      palm.label = `palm-${side}`;
      const handItem = new Sprite(undefined);
      handItem.label = `hand-item-${side}`;
      // 大臂、前臂、掌与手提包直接挂在 root 下各自拥有独立 zIndex，正/背面跨越躯干平面时可真实分段遮挡
      this.root.addChild(upperGraphics);
      this.root.addChild(foreGraphics);
      this.root.addChild(palm);
      this.root.addChild(handItem);
      return { upperGraphics, foreGraphics, palm, handItem };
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
  }

  /** 用一帧 `gait3d` 结果驱动全部 Sprite 与 Graphics 更新；返回 `Graphics` 绘制段耗时（ms） */
  applyFrame(f: Gait3DFrame, opts: RigApplyOptions): { readonly graphicsMs: number } {
    this.root.visible = opts.visible ?? true;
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
      sp.zIndex = z;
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

    // ── Graphics 动态绘制计时段（含裤筒/手臂 Graphics 构建指令，不含 Pixi render 提交） ──
    const t0 = performance.now();

    for (const side of ['left', 'right'] as const) {
      const leg = f.legs[side];
      const legSpec = slice.legs[side];
      const legVis = this.legs[side];
      // 正/背面用 gait3d 已排序的远近腿 f.legOrder[0]（而非相等的 hip.z），保证前后迈步远近层序与阴影真实切换
      const farLegByCam = isSide ? side !== nearArmSide : side === f.legOrder[0];
      this.drawLegGraphics(legVis.graphics, leg.hip, leg.knee, leg.ankle, leg.sole, side, farLegByCam, legSpec);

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
        // 背面（up）：脚尖朝前（背对镜头），俯仰发生在矢状面，屏幕不施加单向顺时针侧翻（消除抬脚内翻）；
        // 支撑脚展示圆润鞋后跟，跑步后踢抬脚（footPitchDeg > 18°）时平滑翻出鞋底朝向镜头。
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
        // 正面（down）：脚尖朝向镜头，矢状面脚背下压表现为轻微纵向舒展、不给单向顺时针滚转（彻底消除抬脚内翻）
        shoeSp.rotation = 0;
        const syShoe = 1 + leg.heelKick * 0.06;
        const sxShoe = 1 - leg.heelKick * 0.04;
        shoeSp.scale.set(sxShoe, syShoe);
        shoeSp.position.set(leg.sole.x, leg.sole.y - leg.heelKick * 1.5);
        shoeSp.alpha = 1;
        soleSp.visible = false;
      }
      legVis.container.zIndex = zTorso + (isSide ? (farLegByCam ? -26 : -24) : farLegByCam ? -20 : -17);
    }

    for (const side of ['left', 'right'] as const) {
      const a = f.arms[side];
      // 以该侧肩关节为深度基准面（消除躯干前倾带来的肩-髋深度偏置），分别判定大臂与前臂在躯干前/后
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
        // 背面按真实前后深度遮挡（撤掉强制盖在衣身上的写死层序）：
        // - 朝前摆在胸前（relZ < 0，离镜头更远）画在 torsoClothing(0) 与 skirt(-12) 之下、legs(-17) 之上，被后背自然遮挡；
        // - 朝后拉到身后（relZ >= 0，靠近镜头）画在 torsoClothing(0)/gearBack(1) 之上、headBase(2)/backHair(10) 之下。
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
        // 正面：前摆段（relZ >= 0）在 torsoClothing(0) 之上、头脸之前后有序；
        // 后摆段（relZ < 0）退到 torsoClothing(0) 之下（深度后摆时同步退至裙摆 -12 之下、腿 -17 之上），消除双手同浮胸前。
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

      armVis.upperGraphics.zIndex = upperZ;
      armVis.foreGraphics.zIndex = foreZ;
      const isFarUpper = isSide ? side !== nearArmSide : elbowRelZ < 0;
      const isFarFore = isSide ? side !== nearArmSide : wristRelZ < 0;
      if (splitDraw) {
        this.drawArmSegmentGraphics(
          armVis.upperGraphics,
          'upper',
          a.shoulder.x,
          a.shoulder.y,
          a.elbow.x,
          a.elbow.y,
          isFarUpper,
          upperAboveFore,
        );
        this.drawArmSegmentGraphics(
          armVis.foreGraphics,
          'fore',
          a.elbow.x,
          a.elbow.y,
          a.wrist.x,
          a.wrist.y,
          isFarFore,
          !upperAboveFore,
        );
      } else {
        this.drawArmGraphics(
          armVis.upperGraphics,
          a.shoulder.x,
          a.shoulder.y,
          a.elbow.x,
          a.elbow.y,
          a.wrist.x,
          a.wrist.y,
          isSide ? side !== nearArmSide : relZ < 0,
        );
        armVis.foreGraphics.clear();
      }

      const palmSp = armVis.palm;
      palmSp.position.set(a.wrist.x, a.wrist.y);
      palmSp.zIndex = palmZ;
      // 掌纹理已在腕点烘焙 rotate(restAngleDeg)；未镜像时局部 +Y 经 R(r) 转到 handAngleDeg 需 r = target - rest，
      // 镜像 scale.x=-1 后烘焙角翻成 -rest，故需 r = target + rest（两者都是屏幕顺时针 rotation）。
      const restAngle = slice.palms[side].restAngleDeg;
      palmSp.rotation = angleDelta(mirror ? -restAngle : restAngle, a.handAngleDeg) * DEG;

      const hiSp = armVis.handItem;
      hiSp.visible = Boolean(slice.handItems[side]) && (opts.visible ?? true);
      if (hiSp.visible) {
        hiSp.position.set(a.palm.x, a.palm.y);
        hiSp.rotation = 0;
        hiSp.zIndex = handItemZ;
      }
    }

    const graphicsMs = performance.now() - t0;
    return { graphicsMs };
  }

  /** 同侧整体绘制大臂+前臂：所有外轮廓描边先画、内部填充后画，肘弯处零接缝 */
  private drawArmGraphics(g: Graphics, sx: number, sy: number, ex: number, ey: number, wx: number, wy: number, isFarArm: boolean): void {
    g.clear();
    const skinColor = isFarArm ? this.armSkinFarNum : this.armSkinNearNum;
    const sw = this.slice.armStrokeWidth;

    this.stMain.width = sw + ARM_OUTLINE_EXTRA;
    this.stMain.color = this.armSkinStrokeNum;
    g.moveTo(sx, sy).lineTo(ex, ey).stroke(this.stMain);
    g.moveTo(ex, ey).lineTo(wx, wy).stroke(this.stMain);

    this.stMain.width = sw;
    this.stMain.color = skinColor;
    g.moveTo(sx, sy).lineTo(ex, ey).stroke(this.stMain);
    g.moveTo(ex, ey).lineTo(wx, wy).stroke(this.stMain);

    for (const layer of this.sleeveLayers) {
      for (const s of layer.upper) {
        this.stSleeve.width = s.width + ARM_OUTLINE_EXTRA;
        this.stSleeve.color = s.outlineColor;
        g.moveTo(sx + (ex - sx) * s.a, sy + (ey - sy) * s.a).lineTo(sx + (ex - sx) * s.b, sy + (ey - sy) * s.b).stroke(this.stSleeve);
      }
      for (const s of layer.fore) {
        this.stSleeve.width = s.width + ARM_OUTLINE_EXTRA;
        this.stSleeve.color = s.outlineColor;
        g.moveTo(ex + (wx - ex) * s.a, ey + (wy - ey) * s.a).lineTo(ex + (wx - ex) * s.b, ey + (wy - ey) * s.b).stroke(this.stSleeve);
      }
      for (const s of layer.upper) {
        this.stSleeve.width = s.width;
        this.stSleeve.color = s.color;
        g.moveTo(sx + (ex - sx) * s.a, sy + (ey - sy) * s.a).lineTo(sx + (ex - sx) * s.b, sy + (ey - sy) * s.b).stroke(this.stSleeve);
      }
      for (const s of layer.fore) {
        this.stSleeve.width = s.width;
        this.stSleeve.color = s.color;
        g.moveTo(ex + (wx - ex) * s.a, ey + (wy - ey) * s.a).lineTo(ex + (wx - ex) * s.b, ey + (wy - ey) * s.b).stroke(this.stSleeve);
      }
    }
  }

  /** 分段独立 zIndex 绘制大臂或前臂（跨越躯干平面时）；高 z 段在肘端微缩轮廓起止点，避免暗边横切肘心 */
  private drawArmSegmentGraphics(
    g: Graphics,
    seg: 'upper' | 'fore',
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    isFarArm: boolean,
    trimElbowOutline: boolean,
  ): void {
    g.clear();
    const skinColor = isFarArm ? this.armSkinFarNum : this.armSkinNearNum;
    const sw = this.slice.armStrokeWidth;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const oa = trimElbowOutline && seg === 'fore' ? SPLIT_ELBOW_INSET : 0;
    const ob = trimElbowOutline && seg === 'upper' ? 1 - SPLIT_ELBOW_INSET : 1;

    this.stMain.width = sw + ARM_OUTLINE_EXTRA;
    this.stMain.color = this.armSkinStrokeNum;
    g.moveTo(x0 + dx * oa, y0 + dy * oa).lineTo(x0 + dx * ob, y0 + dy * ob).stroke(this.stMain);

    this.stMain.width = sw;
    this.stMain.color = skinColor;
    g.moveTo(x0, y0).lineTo(x1, y1).stroke(this.stMain);

    for (const layer of this.sleeveLayers) {
      const strokes = seg === 'upper' ? layer.upper : layer.fore;
      for (const s of strokes) {
        const sa = trimElbowOutline && seg === 'fore' && s.a <= 0.01 ? Math.min(s.b, s.a + SPLIT_ELBOW_INSET) : s.a;
        const sb = trimElbowOutline && seg === 'upper' && s.b >= 0.99 ? Math.max(s.a, s.b - SPLIT_ELBOW_INSET) : s.b;
        if (sb > sa) {
          this.stSleeve.width = s.width + ARM_OUTLINE_EXTRA;
          this.stSleeve.color = s.outlineColor;
          g.moveTo(x0 + dx * sa, y0 + dy * sa).lineTo(x0 + dx * sb, y0 + dy * sb).stroke(this.stSleeve);
        }
      }
      for (const s of strokes) {
        this.stSleeve.width = s.width;
        this.stSleeve.color = s.color;
        g.moveTo(x0 + dx * s.a, y0 + dy * s.a).lineTo(x0 + dx * s.b, y0 + dy * s.b).stroke(this.stSleeve);
      }
    }
  }

  private drawLegGraphics(
    g: Graphics,
    hip: { x: number; y: number },
    knee: { x: number; y: number },
    ankle: { x: number; y: number },
    sole: { x: number; y: number },
    side: 'left' | 'right',
    isFarLeg: boolean,
    legSpec: RigLegPartSpec,
  ): void {
    g.clear();
    const skinColor = isFarLeg ? this.legSkinFarNum : this.legSkinNearNum;
    const lw = legSpec.legWidth;
    this.stMain.color = skinColor;
    this.stMain.width = lw;
    g.moveTo(hip.x, hip.y).lineTo(knee.x, knee.y).stroke(this.stMain);
    this.stMain.width = lw * 0.9;
    // 直接使用 gait3d 3D 投影后的 ankle 坐标（正/背面零横向偏移、左/右严格镜像），不再硬编码 +sin(phi)*4 右偏
    const ankleX = ankle.x;
    const ankleY = ankle.y;
    g.moveTo(knee.x, knee.y).lineTo(ankleX, ankleY).stroke(this.stMain);

    const sockColor = this.legSockNum[side];
    if (sockColor !== null && !legSpec.pant) {
      this.stMain.color = sockColor;
      this.stMain.width = lw + 1.4;
      g.moveTo(knee.x + (ankleX - knee.x) * 0.08, knee.y + (ankleY - knee.y) * 0.08).lineTo(ankleX, ankleY).stroke(this.stMain);
    }

    const pStyle = this.legPantStyle[side];
    const params = this.legPantParams[side];
    if (!params || !pStyle) return;

    const rest = { hipX: hip.x, hipY: hip.y, kneeX: knee.x, kneeY: knee.y, soleX: sole.x, soleY: sole.y };
    const geom = pantCanvasGeometry(hip, rest, params);
    const silFill = isFarLeg && pStyle.farFill !== null ? pStyle.farFill : pStyle.fill;

    this.stPantCore.width = params.width;
    this.stPantCore.color = pStyle.stroke;
    g.poly(flatPoints(geom.spine), false).stroke(this.stPantCore);

    this.stPantCore.color = pStyle.fill;
    g.poly(flatPoints(geom.spine), false).stroke(this.stPantCore);

    this.fillPoly.color = silFill;
    g.poly(flatPoints(geom.silhouette), true).fill(this.fillPoly);

    this.stPantEdge.width = 0.9;
    this.stPantEdge.color = pStyle.edge;
    g.poly(flatPoints(geom.silhouetteEdge), false).stroke(this.stPantEdge);

    if (pStyle.cuffFill !== null && geom.cuff) {
      this.fillPoly.color = isFarLeg && pStyle.cuffFillFar !== null ? pStyle.cuffFillFar : pStyle.cuffFill;
      g.poly(flatPoints(geom.cuff), true).fill(this.fillPoly);
      this.stDecor.width = 0.7;
      this.stDecor.color = pStyle.edge;
      g.poly(flatPoints(geom.cuff), true).stroke(this.stDecor);
    }
    if (pStyle.stripe !== null && geom.stripe) {
      this.stDecor.width = 2.2;
      this.stDecor.color = pStyle.stripe;
      g.poly(flatPoints(geom.stripe), false).stroke(this.stDecor);
    }
    if (pStyle.crease !== null && geom.crease) {
      this.stDecor.width = 1;
      this.stDecor.color = pStyle.crease;
      g.poly(flatPoints(geom.crease), false).stroke(this.stDecor);
    }
  }

  destroy(): void {
    // 不销毁共享纹理（由 TextureBank/TextureCache 引用计数管理）
    this.root.destroy({ children: true, texture: false, textureSource: false });
  }
}
