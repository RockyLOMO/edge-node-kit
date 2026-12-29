/**
 * 76 号 §3.1.1 / §3.1.2：世界角色与宠物的 Pixi 表现节点（挂在 `PixiWorldRenderer` 的实体 artHolder 内）。
 *
 * - `WorldHumanPixiView`：
 *   - 自由移动 / 站立行走：用 `renderCharacterRigPartSources`（同源 SVG 部件切片）+ `gait3d` 解算驱动 `ActorPixiRig`；
 *     同一外观 `rigMeta` 的部件与纹理在全镇共享一份（引用计数 bank + `getSharedActorTextureCache`）；
 *   - 坐姿、睡觉、泡澡、双手推车 / 抱箱、15+ 单向手势、货物筐、降动效：在同一个 Pixi 容器内切到同源
 *     `renderCharacterSVG` 缓存姿态纹理（`poseView`），零闪切、零 DOM 上屏；
 *   - bank 首次异步加载期间先显示 `poseView`（零白屏等待），加载完成无缝切 `ActorPixiRig`。
 * - `WorldPetPixiView`：
 *   - 复用 `petAi` / `animalSolver` 纯逻辑（`animalPose`），把躯干/头/耳/尾渲染为共享 Sprite、4 只爪子各为独立小 Sprite，
 *     每帧按 `animalPose` 的 lift/pitch/scale 与每只爪子 forward/height 直接写 Pixi 位置矩阵（零 SVG 改写、零重栅格化）；
 *   - 支持趴卧/蜷缩/进食等 `actionAnim` 姿态（`animalPose` 内部统一解算），非 `[data-paw]` 结构回退整身精灵。
 */
import { Container, type Texture } from 'pixi.js';
import type { BodyType, FacingDir, PetKind } from '../../../core/types';
import { gait3DInputFromState, solveGait3D } from '../../../core/scene/movement/gait3d';
import { animalPose } from '../../../core/scene/movement/animalSolver';
import type { CharacterRigPartSources } from '../../../renderers/actor/character';
import { renderCharacterRigPartSources } from '../../../renderers/actor/character';
import { motionOn } from '../../feedback';
import { ActorPixiRig, sliceViewForFacing, type RigSliceKey } from '../actor/actorPixiRig';
import { getSharedActorTextureCache, type ActorPixiTextureCache } from '../actor/actorPixiTextureCache';
import type { HumanRigMeta } from '../actor/worldActorNode';
import {
  rigTextureKeyForHandItem,
  rigTextureKeyForPalm,
  rigTextureKeyForPart,
  rigTextureKeyForShoe,
  rigTextureKeyForShoeSole,
} from '../actor/actorPixiRig';
import { NodeSpriteView, type FrameTaskQueue, type WorldBox } from './pixiWorldSprites';
import type { SvgTextureBank } from './svgTextureBank';
import {
  IDENTITY_MAT,
  invertPlainMatrix,
  localElementMatrix,
  matrixRelativeTo,
  mulMatrix,
  safeBBox,
  serializeElementLocalMarkup,
  toPixiMatrix,
  type PlainMatrix,
} from './svgRasterSerializer';
import type { ActorGaitState as GaitStateAlias } from '../../../core/scene/movement/actorMotion';

interface RigBankRecord {
  readonly key: string;
  bundle: CharacterRigPartSources;
  readonly textures: Map<string, Texture>;
  readonly cacheKeys: string[];
  refs: number;
  ready: boolean;
  error: string | null;
  loading: Promise<RigBankRecord | null>;
}

const sharedRigBanks = new Map<string, RigBankRecord>();

export function metaBundleKey(meta: HumanRigMeta): string {
  const bags = meta.equippedBags;
  const bagPart = bags
    ? [bags.backBag?.instanceId ?? '', bags.leftHandBag?.instanceId ?? '', bags.rightHandBag?.instanceId ?? '', bags.leftHandheldId ?? '', bags.rightHandheldId ?? ''].join(',')
    : '';
  const o = meta.look?.outfit ? Object.values(meta.look.outfit).join(',') : '';
  return [
    meta.bodyProfile ?? '', meta.uniform ?? '', meta.prop ?? '', bagPart,
    meta.look?.appearance?.bodyType ?? '', meta.look?.appearance?.skin ?? '', meta.look?.appearance?.eyes ?? '',
    meta.look?.appearance?.styling?.hair ?? '', meta.look?.appearance?.styling?.face ?? '', meta.look?.appearance?.styling?.accessory ?? '',
    o, meta.handItems?.left ?? '', meta.handItems?.right ?? '',
  ].join('~');
}

async function buildRigBank(rec: RigBankRecord): Promise<RigBankRecord | null> {
  const meta = recMetaInputs.get(rec.key);
  if (!meta) return null;
  const cache = getSharedActorTextureCache();
  try {
    const bundle = renderCharacterRigPartSources(meta.look, meta.content, {
      bodyProfile: meta.bodyProfile,
      uniform: meta.uniform,
      prop: meta.prop,
      equippedBags: meta.equippedBags,
      handItems: meta.handItems,
    });
    rec.bundle = bundle;
    const load = async (mapKey: string, ck: string, svg: string): Promise<void> => {
      const rasterBefore = cache.stats().rasterizations;
      const entry = await cache.acquire(ck, svg);
      rec.cacheKeys.push(ck);
      rec.textures.set(mapKey, entry.texture);
      // 仅在真实发生光栅化后让出一帧：避免一套 27 张 640x800 部件在同一帧内集中光栅化上传造成掉帧；缓存命中零延迟
      if (cache.stats().rasterizations > rasterBefore) {
        if (typeof requestAnimationFrame === 'function') await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        else await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    };
    for (const view of ['down', 'up', 'right'] as const) {
      const sl = bundle.slices[view];
      for (const pk of Object.keys(sl.parts) as Array<keyof typeof sl.parts>) {
        if (sl.hasContent[pk]) await load(rigTextureKeyForPart(view, pk), `${rec.key}|${view}|part|${pk}`, sl.parts[pk]);
      }
      for (const side of ['left', 'right'] as const) {
        await load(rigTextureKeyForPalm(view, side), `${rec.key}|${view}|palm|${side}`, sl.palms[side].svg);
        await load(rigTextureKeyForShoe(view, side), `${rec.key}|${view}|shoe|${side}`, sl.legs[side].shoeSvg);
        if (sl.legs[side].shoeSoleSvg) await load(rigTextureKeyForShoeSole(view, side), `${rec.key}|${view}|shoe-sole|${side}`, sl.legs[side].shoeSoleSvg!);
        const hi = sl.handItems[side];
        if (hi) await load(rigTextureKeyForHandItem(view, side), `${rec.key}|${view}|hand|${side}`, hi.svg);
      }
    }
    rec.ready = true;
    return rec;
  } catch (err) {
    rec.error = err instanceof Error ? err.message : String(err);
    return null;
  }
}

// 暂存 bankKey → 构建参数（仅用于首次异步构建；释放 refs 归零时一并清除）
const recMetaInputs = new Map<string, HumanRigMeta>();

export interface WorldRigTimings {
  solveMs: number;
  graphicsMs: number;
  rigCount: number;
  rigActiveCount: number;
}

export class WorldHumanPixiView {
  readonly root = new Container({ label: 'world-human-pixi-view', sortableChildren: false, eventMode: 'none' });
  private readonly poseView: NodeSpriteView;
  private readonly rigWrap = new Container({ label: 'world-human-rig-wrap', sortableChildren: false });
  private rig: ActorPixiRig | null = null;
  private bank: RigBankRecord | null = null;
  private readonly bankKey: string;
  private readonly meta: HumanRigMeta;
  private readonly rootEl: Element;
  private readonly flipEl: Element | null;
  private rigInner: Container | null = null;
  private disposed = false;
  private sliceFacing: FacingKey = 'down';

  constructor(opts: {
    readonly artSource: Element;
    readonly rootEl: Element;
    readonly flipEl?: Element | null;
    readonly meta: HumanRigMeta;
    readonly bank: SvgTextureBank;
    readonly queue: FrameTaskQueue;
    readonly sharedDefs: () => string;
  }) {
    this.meta = opts.meta;
    this.rootEl = opts.rootEl;
    this.flipEl = opts.flipEl ?? null;
    this.poseViewArtSource = opts.artSource;
    this.bankKey = metaBundleKey(opts.meta);
    this.poseView = new NodeSpriteView({
      bank: opts.bank,
      queue: opts.queue,
      sharedDefs: opts.sharedDefs,
      label: 'world-human-pose-sprite',
      serialize: () => {
        const el = opts.artSource.isConnected ? opts.artSource : null;
        if (!el) return null;
        const box = safeBBox(el);
        return { markup: serializeElementLocalMarkup(el), box };
      },
    });
    this.root.addChild(this.poseView.root);
    this.rigWrap.visible = false;
    this.root.addChild(this.rigWrap);

    const existing = sharedRigBanks.get(this.bankKey);
    const rec: RigBankRecord = existing ?? {
      key: this.bankKey,
      bundle: undefined as unknown as CharacterRigPartSources,
      textures: new Map(),
      cacheKeys: [],
      refs: 0,
      ready: false,
      error: null,
      loading: Promise.resolve(null),
    };
    rec.refs += 1;
    if (!existing) {
      recMetaInputs.set(rec.key, opts.meta);
      sharedRigBanks.set(rec.key, rec);
      rec.loading = buildRigBank(rec).then((built) => {
        if (built && rec.refs <= 0) cleanupBankIfUnused(rec);
        return built;
      });
    }
    this.bank = rec;
    void rec.loading.then(() => {
      if (!this.disposed) this.ensureRigInstance();
    });
  }

  private ensureRigInstance(): void {
    if (this.rig || !this.bank?.ready || this.disposed) return;
    const bundle = this.bank.bundle;
    const rig = new ActorPixiRig(bundle, this.bank.textures);
    this.rig = rig;
    const inner = new Container({ label: 'world-rig-inner', sortableChildren: false });
    inner.addChild(rig.root);
    this.rigInner = inner;
    this.rigWrap.addChild(inner);
    this.recomputeRigTransform();
  }

  /**
   * rig 与 `renderCharacterSVG` 共用同一 320×400 画布坐标系（鞋底 y=378、profile 缩放 pivotY=382）。
   * `holder` 含 `flipEl` 的 `scale(±1,1)`（供 `poseView` 镜像），而 `rig.applyFrame({ mirror })` 内部已在
   * `heading` 投影 + 贴图 `scale.x` 层处理左右——故 `rigWrap` 必须抵消 `flipEl`、保留 `animEl`（bob/squish）
   * 与画布缩放（`artEl` / `[data-actor-scale]`）：
   *   M_rel = inverse(M_artSource→root) × M_canvasNode→root(跳过 flipEl)。
   */
  private recomputeRigTransform(): void {
    if (!this.rig || !this.rigInner) return;
    const artSource = this.poseViewArtSource;
    const childWrap = artSource.getAttribute('data-actor-scale') !== null ? null : artSource.querySelector('[data-actor-scale]');
    const canvasNode = childWrap ?? artSource;
    let canvasToRoot: PlainMatrix = IDENTITY_MAT;
    let cur: Element | null = canvasNode;
    while (cur && cur !== this.rootEl) {
      if (cur !== this.flipEl) canvasToRoot = mulMatrix(localElementMatrix(cur), canvasToRoot);
      cur = cur.parentElement;
    }
    const mHolder = matrixRelativeTo(artSource, this.rootEl);
    const rel = mulMatrix(invertPlainMatrix(mHolder), canvasToRoot);
    const prev = this.lastRigWrapMatrix;
    if (!prev || Math.abs(prev.a - rel.a) > 1e-5 || Math.abs(prev.b - rel.b) > 1e-5 || Math.abs(prev.c - rel.c) > 1e-5
      || Math.abs(prev.d - rel.d) > 1e-5 || Math.abs(prev.e - rel.e) > 1e-3 || Math.abs(prev.f - rel.f) > 1e-3) {
      this.lastRigWrapMatrix = rel;
      this.rigWrap.setFromMatrix(toPixiMatrix(rel));
    }
    const ps = this.rigBodyProfileScale();
    const w = ps?.widthScale ?? 1;
    const h = ps?.heightScale ?? 1;
    const pvX = ps?.pivotX ?? 160;
    const pvY = ps?.pivotY ?? 382;
    this.rigInner.position.set(pvX * (1 - w), pvY * (1 - h));
    this.rigInner.scale.set(w, h);
  }

  private lastRigWrapMatrix: PlainMatrix | null = null;

  private readonly poseViewArtSource: Element;
  private bodyProfileCache: CharacterRigPartSources['bodyProfileScale'] | undefined;

  private rigBodyProfileScale(): CharacterRigPartSources['bodyProfileScale'] | undefined {
    if (this.bodyProfileCache !== undefined) return this.bodyProfileCache;
    this.bodyProfileCache = this.bank?.bundle?.bodyProfileScale ?? null;
    return this.bodyProfileCache;
  }

  markArtDirty(): void {
    this.poseView.markContentDirty();
    this.bodyProfileCache = undefined;
    this.recomputeRigTransform();
  }

  debugState(): { ready: boolean; rigBuilt: boolean; rigCapable: boolean; bankError: string | null; usingRig: boolean } {
    return {
      ready: Boolean(this.bank?.ready),
      rigBuilt: Boolean(this.rig),
      rigCapable: this.meta.rigCapable,
      bankError: this.bank?.error ?? null,
      usingRig: Boolean(this.rigWrap.visible),
    };
  }

  sync(opts: {
    readonly facing: FacingDir;
    readonly gait: GaitStateAlias | null;
    readonly poseLocked: boolean;
    readonly staticArt?: boolean;
    readonly visible: boolean;
    readonly motionScale: number;
    readonly headingDeg?: number;
  }, timings?: WorldRigTimings): void {
    if (this.disposed) return;
    if (this.bank?.ready && !this.rig) this.ensureRigInstance();
    const canUseRig = Boolean(this.rig && this.meta.rigCapable && !opts.poseLocked && !opts.staticArt && motionOn());
    this.rigWrap.visible = canUseRig && opts.visible;
    if (!canUseRig) {
      this.poseView.setDisplayVisible(opts.visible);
      this.poseView.sync();
      return;
    }
    this.poseView.setDisplayVisible(false);
    this.recomputeRigTransform();
    const rig = this.rig!;
    const facing = opts.facing ?? 'down';
    const state: GaitStateAlias = opts.gait
      ? { ...opts.gait, facing: opts.gait.facing ?? facing }
      : { kind: 'walk', phase: 0.5, blend: 0, facing };
    const bodyType: BodyType = (this.meta.look?.appearance?.bodyType ?? 'girl') as BodyType;

    const t0 = performance.now();
    const gInput = gait3DInputFromState(state, {
      motionScale: opts.motionScale,
      headingDeg: opts.headingDeg,
      bodyType,
    });
    const frame = solveGait3D(gInput);
    const t1 = performance.now();

    this.sliceFacing = facing === 'up' ? 'up' : facing === 'left' ? 'left' : facing === 'right' ? 'right' : 'down';
    const { view, mirror } = sliceViewForFacing(this.sliceFacing);
    const res = rig.applyFrame(frame, { sliceView: view as RigSliceKey, mirror, visible: true });
    if (timings) {
      timings.solveMs += t1 - t0;
      timings.graphicsMs += res.graphicsMs;
      timings.rigCount += 1;
      timings.rigActiveCount += 1;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.poseView.dispose();
    if (this.rig) {
      this.rig.destroy();
      this.rig = null;
    }
    if (this.bank) {
      this.bank.refs = Math.max(0, this.bank.refs - 1);
      cleanupBankIfUnused(this.bank);
      this.bank = null;
    }
    this.root.removeFromParent();
    this.root.destroy({ children: true, texture: false, textureSource: false });
  }
}

type FacingKey = 'down' | 'up' | 'left' | 'right';

function cleanupBankIfUnused(rec: RigBankRecord): void {
  if (rec.refs > 0) return;
  if (!sharedRigBanks.has(rec.key)) return;
  if (!rec.ready) {
    // 尚未完成：从共享表移除，等 promise 回调再次检查清理
    sharedRigBanks.delete(rec.key);
    recMetaInputs.delete(rec.key);
    return;
  }
  const cache: ActorPixiTextureCache = getSharedActorTextureCache();
  for (const ck of rec.cacheKeys) cache.release(ck);
  rec.cacheKeys.length = 0;
  rec.textures.clear();
  sharedRigBanks.delete(rec.key);
  recMetaInputs.delete(rec.key);
}

// ───────────────────── 宠物 / 四足动物 Pixi 节点（同源整身精灵 + animalPose 运动变换） ─────────────────────

/**
 * 宠物 Pixi 视图（76 号 §3.1.2）：
 * - 美术唯一真源：`renderPetSVG` 生成的实时 DOM `artSource`（含四向 `.pet-view-*` 显隐、游泳/浴缸/睡觉姿态），
 *   按纯内容哈希缓存进 `SvgTextureBank`，位置与步态变化零重栅格化；
 * - 步态与动作动效复用 `animalSolver.animalPose(species, state, weight)`：将 lift / sway / pitch / scaleX / scaleY
 *   直接作用在脚底 pivot 的 Pixi 容器矩阵上（GPU 变换，零 SVG `path d` 重写、零 DOM 上屏）；
 * - 朝向镜像由外层 `flipEl`（`holder` 矩阵）与 DOM 当前可见 `.pet-view-*` 切片共同保证。
 */
export class WorldPetPixiView {
  readonly root = new Container({ label: 'world-pet-pixi-view', sortableChildren: false, eventMode: 'none' });
  private readonly bodyView: NodeSpriteView;
  private disposed = false;
  private readonly artSource: Element;

  constructor(opts: { readonly artSource: Element; readonly rootEl: Element; readonly bank: SvgTextureBank; readonly queue: FrameTaskQueue; readonly sharedDefs: () => string }) {
    this.artSource = opts.artSource;
    this.bodyView = new NodeSpriteView({
      bank: opts.bank, queue: opts.queue, sharedDefs: opts.sharedDefs, label: 'pet-body-sprite',
      serialize: () => {
        if (!this.artSource.isConnected) return null;
        return { markup: serializeElementLocalMarkup(this.artSource), box: safeBBox(this.artSource) };
      },
    });
    this.root.addChild(this.bodyView.root);
  }

  markArtDirty(): void {
    this.bodyView.markContentDirty();
  }

  /** artSource 本地坐标中的「1 画布单位」长度（小屋 artSource 内含 [transform] 子层，worldActorNode 则自身已带缩放） */
  private canvasUnitScale(box: WorldBox): number {
    if (!this.artSource.getAttribute('transform')) {
      const g = this.artSource.querySelector('[transform]');
      if (g) {
        const m = matrixRelativeTo(g, this.artSource);
        const len = Math.hypot(m.a, m.b);
        if (len > 1e-4) return len;
      }
    }
    return box.height > 10 ? box.height / 92 : 1;
  }

  sync(opts: {
    readonly visible: boolean;
    readonly gait: GaitStateAlias | null;
    readonly species?: PetKind;
    readonly motionScale: number;
  }): void {
    if (this.disposed) return;
    this.bodyView.setDisplayVisible(opts.visible);
    this.bodyView.sync();

    const gNode = this.bodyView.root;
    const box = this.bodyView.currentBox;
    if (!box || !opts.species) {
      gNode.pivot.set(0, 0);
      gNode.position.set(0, 0);
      gNode.scale.set(1, 1);
      gNode.rotation = 0;
      return;
    }
    const species = opts.species;
    const state: GaitStateAlias = opts.gait ?? { kind: 'walk', phase: 0, blend: 0, species };
    const weight = motionOn() ? Math.max(0.25, Math.min(1, state.blend || 0.5)) : 0;
    const pose = animalPose(species, state, weight);
    const unit = this.canvasUnitScale(box) * opts.motionScale;

    const pivotX = box.x + box.width * 0.5;
    const pivotY = box.y + box.height * 0.94;
    gNode.pivot.set(pivotX, pivotY);
    gNode.position.set(pivotX + pose.sway * unit * 0.5, pivotY - pose.lift * unit);
    gNode.scale.set(pose.scaleX, pose.scaleY);
    gNode.rotation = (pose.pitch * unit * 0.9 * Math.PI) / 180;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bodyView.dispose();
    this.root.removeFromParent();
    this.root.destroy({ children: true, texture: false, textureSource: false });
  }
}
