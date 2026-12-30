/**
 * 实景 Pixi 2.5D 人物行走渲染器（由 SceneRenderer 在开启 Pixi 时经动态 import() 懒加载，不进入主游戏静态首屏包）。
 *
 * 渲染与遮挡模型：
 * - 全局仍只有一个共享 `PIXI.Application` / WebGL 上下文（`getSharedPixiApplication`），关 Pixi ticker；
 * - 所有当前 Pixi 角色在一个离屏网格（每个槽 `256×360`，脚底锚点精确落在槽内 `(CELL_W/2, FOOT_Y)`）里用 `ActorPixiRig` 绘制；
 * - 每帧只 `app.renderer.render(worldRoot)` 一次提交 WebGL，再把各槽子矩形经硬件加速 `ctx2d.drawImage(webglCanvas, …)`
 *   拷进每个角色自己的 2D `<canvas>`；不做 `readPixels` CPU 回读；
 * - 每个角色的 `<canvas>` 放在它自身 `animEl` 下的 `<foreignObject>` 里（纯平移/缩放，不做镜像——`left` 由 Pixi 内部镜像 `right` 切片），
 *   完全继承 SVG 的世界位置变换、相机缩放、房间裁剪与 `y-sorted` DOM 层序，因此与家具的遮挡顺序和原 SVG 一致；
 * - `artEl` 原 SVG 内层在 Pixi 生效期间 `display:none` 隐藏；走路相位或外观未变的角色不重解算、不重绘 2D canvas；
 * - 任何实体离开 Pixi（切坐姿、拿道具/手势、离屏、卸载、Pixi 资源未就绪）都会恢复 `artEl` 可见并移除占位节点。
 */
import { Container, type Application } from 'pixi.js';
import type { ActorGaitState } from '../../../core/scene/movement/actorMotion';
import { REDUCED_MOTION_GAIT_SCALE } from '../../../core/scene/movement/gait';
import {
  applyGait3DWorldLock,
  createGait3DWorldLockState,
  gait3DInputFromState,
  solveGait3D,
  type Gait3DWorldLockState,
} from '../../../core/scene/movement/gait3d';
import type { FacingDir } from '../../../core/types';
import type { Content } from '../../../core/content';
import { renderCharacterRigPartSources } from '../../../renderers/actor/character';
import { motionOn } from '../../feedback';
import { ActorPixiRig, sliceViewForFacing, type RigSliceKey } from './actorPixiRig';
import {
  acquirePixiRigBank,
  getSharedPixiApplication,
  hystereticSliceFacing,
  releasePixiRigBank,
  type PixiRigBank,
} from './actorPixiStage';
import {
  PIXI_WALKER_CELL_H,
  PIXI_WALKER_CELL_W,
  PIXI_WALKER_FOOT_Y,
  buildPixiRigRenderSpec,
  pixiHeadingDegOfFacing,
  type PixiRigRenderSpec,
} from './pixiWalkerPolicy';
import { humanActorArtKey, type HumanActorArt } from './worldActorNode';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_PIXI_SLOTS = 64;
const SPEC_CACHE_MAX = 32;

export interface ScenePixiCandidate {
  readonly id: string;
  readonly artEl: SVGElement;
  readonly animEl: SVGElement;
  readonly gait: ActorGaitState;
  readonly facing: FacingDir;
  readonly art: HumanActorArt;
}

interface DomWalkerRecord {
  readonly id: string;
  readonly artEl: SVGElement;
  readonly slotG: SVGGElement;
  readonly fo: SVGForeignObjectElement;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  lastArtTf: string;
  lastAppearanceKey: string | undefined;
  dirViewOk: boolean;
  lastSliceFacing: FacingDir;
  lockState: Gait3DWorldLockState;
  hadWorldLock: boolean;
  cellIndex: number | null;
  lastDrawKey: string;
  needsCopy: boolean;
  lastContent: Content;
}

interface CellSlot {
  readonly index: number;
  readonly node: Container;
  readonly groundNode: Container;
  readonly profileNode: Container;
  readonly offsetNode: Container;
  rig: ActorPixiRig | null;
  rigBundleKey: string | null;
  ownerId: string | null;
}

export interface ScenePixiWalkerStats {
  readonly ready: boolean;
  readonly activePixiCount: number;
  readonly trackedRecords: number;
  readonly banksHeld: number;
  readonly contextCount: number;
  readonly rendererLogicalWidth: number;
  readonly rendererLogicalHeight: number;
}

function hasUsableWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

export class ScenePixiWalkerRenderer {
  private readonly app: Application;
  private readonly contextCount: number;
  private readonly content: Content;
  private readonly worldRoot = new Container({ label: 'scene-pixi-walkers', sortableChildren: false });
  private readonly records = new Map<string, DomWalkerRecord>();
  private readonly cells: Array<CellSlot | undefined> = [];
  private readonly cellOwners: Array<string | null> = Array(MAX_PIXI_SLOTS).fill(null);
  private readonly specCache = new Map<string, PixiRigRenderSpec>();
  private readonly readyBanks = new Map<string, PixiRigBank>();
  private readonly bankPromises = new Map<string, Promise<void>>();
  private gridCols = 4;
  private disposed = false;
  private onReady: () => void;

  private constructor(app: Application, contextCount: number, content: Content, onReady: () => void) {
    this.app = app;
    this.contextCount = contextCount;
    this.content = content;
    this.onReady = onReady;
  }

  static async create(content: Content, onReady: () => void): Promise<ScenePixiWalkerRenderer | null> {
    if (typeof document === 'undefined' || !hasUsableWebGL()) return null;
    const shared = await getSharedPixiApplication();
    return new ScenePixiWalkerRenderer(shared.app, shared.contextCount, content, onReady);
  }

  get activeCount(): number {
    let n = 0;
    for (const rec of this.records.values()) if (rec.cellIndex !== null) n += 1;
    return n;
  }

  stats(): ScenePixiWalkerStats {
    return {
      ready: !this.disposed,
      activePixiCount: this.activeCount,
      trackedRecords: this.records.size,
      banksHeld: this.readyBanks.size,
      contextCount: this.contextCount,
      rendererLogicalWidth: this.app.renderer.width,
      rendererLogicalHeight: this.app.renderer.height,
    };
  }

  private getSpec(art: HumanActorArt): PixiRigRenderSpec {
    const key = humanActorArtKey(art);
    const hit = this.specCache.get(key);
    if (hit) return hit;
    const spec = buildPixiRigRenderSpec(art, (look, opts) => renderCharacterRigPartSources(look, this.content, opts));
    this.specCache.set(spec.bundleKey, spec);
    if (this.specCache.size > SPEC_CACHE_MAX * 2) {
      for (const k of [...this.specCache.keys()].slice(0, SPEC_CACHE_MAX)) this.specCache.delete(k);
    }
    return spec;
  }

  private ensureBank(spec: PixiRigRenderSpec): void {
    if (this.readyBanks.has(spec.bundleKey) || this.bankPromises.has(spec.bundleKey)) return;
    const p = acquirePixiRigBank(spec.bundleKey, spec.bundle)
      .then((bank) => {
        this.bankPromises.delete(spec.bundleKey);
        if (this.disposed) {
          releasePixiRigBank(bank);
          return;
        }
        this.readyBanks.set(spec.bundleKey, bank);
        this.onReady();
      })
      .catch(() => { this.bankPromises.delete(spec.bundleKey); });
    this.bankPromises.set(spec.bundleKey, p);
  }

  private createRecord(c: ScenePixiCandidate, content: Content): DomWalkerRecord {
    const slotG = document.createElementNS(SVG_NS, 'g');
    slotG.setAttribute('class', 'pixi-walker-slot');
    slotG.style.display = 'none';
    const fo = document.createElementNS(SVG_NS, 'foreignObject');
    const canvas = document.createElement('canvas');
    canvas.width = PIXI_WALKER_CELL_W;
    canvas.height = PIXI_WALKER_CELL_H;
    canvas.style.cssText = `width:${PIXI_WALKER_CELL_W}px;height:${PIXI_WALKER_CELL_H}px;display:block;pointer-events:none;`;
    fo.appendChild(canvas);
    slotG.appendChild(fo);
    c.animEl.appendChild(slotG);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Pixi walker 2D canvas context unavailable');
    const rec: DomWalkerRecord = {
      id: c.id,
      artEl: c.artEl,
      slotG,
      fo,
      canvas,
      ctx,
      lastArtTf: '',
      lastAppearanceKey: undefined,
      dirViewOk: true,
      lastSliceFacing: c.facing,
      lockState: createGait3DWorldLockState(),
      hadWorldLock: false,
      cellIndex: null,
      lastDrawKey: '',
      needsCopy: true,
      lastContent: content,
    };
    this.records.set(c.id, rec);
    return rec;
  }

  private updateSlotGeometry(rec: DomWalkerRecord): void {
    const artTf = rec.artEl.getAttribute('transform') ?? '';
    if (artTf === rec.lastArtTf) return;
    rec.lastArtTf = artTf;
    rec.slotG.setAttribute('transform', artTf);
    // artEl 变换形如 scale(s) translate(-fx -fy)，把艺术坐标 (fx, fy) 映射到脚点 (0,0)。
    // 让 Pixi 槽内脚底像素点 (CELL_W/2, FOOT_Y) 落到艺术坐标 (fx, fy)，即 1:1 对齐原 SVG 脚点。
    let fx = 160;
    let fy = 378;
    const m = /scale\([^)]*\)\s*translate\(\s*([-\d.eE]+)[\s,]+([-\d.eE]+)\s*\)/.exec(artTf);
    if (m) {
      fx = -Number(m[1]);
      fy = -Number(m[2]);
    }
    rec.fo.setAttribute('x', String(fx - PIXI_WALKER_CELL_W / 2));
    rec.fo.setAttribute('y', String(fy - PIXI_WALKER_FOOT_Y));
    rec.fo.setAttribute('width', String(PIXI_WALKER_CELL_W));
    rec.fo.setAttribute('height', String(PIXI_WALKER_CELL_H));
  }

  private releaseCell(cellIndex: number): void {
    if (cellIndex < 0 || cellIndex >= MAX_PIXI_SLOTS) return;
    this.cellOwners[cellIndex] = null;
    const cell = this.cells[cellIndex];
    if (!cell) return;
    if (cell.rig) {
      cell.rig.root.removeFromParent();
      cell.rig.destroy();
      cell.rig = null;
    }
    cell.rigBundleKey = null;
    cell.ownerId = null;
    cell.node.removeFromParent();
  }

  private ensureCell(cellIndex: number, spec: PixiRigRenderSpec, bank: PixiRigBank, ownerId: string): CellSlot {
    let cell = this.cells[cellIndex];
    if (!cell) {
      const node = new Container({ label: `pixi-walker-cell-${cellIndex}`, sortableChildren: false });
      const groundNode = new Container({ label: 'ground' });
      const profileNode = new Container({ label: 'profile' });
      const offsetNode = new Container({ label: 'profile-offset' });
      profileNode.addChild(offsetNode);
      groundNode.addChild(profileNode);
      node.addChild(groundNode);
      cell = { index: cellIndex, node, groundNode, profileNode, offsetNode, rig: null, rigBundleKey: null, ownerId: null };
      this.cells[cellIndex] = cell;
    }
    if (cell.rigBundleKey !== spec.bundleKey || !cell.rig) {
      if (cell.rig) {
        cell.rig.root.removeFromParent();
        cell.rig.destroy();
      }
      cell.rig = new ActorPixiRig(spec.bundle, bank.textures);
      cell.offsetNode.addChild(cell.rig.root);
      cell.rigBundleKey = spec.bundleKey;
    }
    const bp = spec.bundle.bodyProfileScale;
    const w = bp?.widthScale ?? 1;
    const h = bp?.heightScale ?? 1;
    const px = bp?.pivotX ?? 160;
    const py = bp?.pivotY ?? spec.bundle.groundAnchor.y;
    const gx = spec.bundle.groundAnchor.x;
    const gy = spec.bundle.groundAnchor.y;
    cell.profileNode.position.set(px, py);
    cell.profileNode.scale.set(w, h);
    cell.offsetNode.position.set(-px, -py);
    // 体型预设围绕 pivot 缩放后，再把地面锚点平移回槽内脚底原点 (0,0)
    const qgx = px + (gx - px) * w;
    const qgy = py + (gy - py) * h;
    cell.groundNode.position.set(-qgx, -qgy);
    const col = cellIndex % this.gridCols;
    const row = Math.floor(cellIndex / this.gridCols);
    cell.node.position.set(col * PIXI_WALKER_CELL_W + PIXI_WALKER_CELL_W / 2, row * PIXI_WALKER_CELL_H + PIXI_WALKER_FOOT_Y);
    cell.node.visible = true;
    if (cell.node.parent !== this.worldRoot) this.worldRoot.addChild(cell.node);
    cell.ownerId = ownerId;
    return cell;
  }

  private ensureGridSize(maxUsedIndex: number): void {
    const needed = maxUsedIndex + 1;
    let cols = 4;
    let rows = 2;
    if (needed > 32) { cols = 8; rows = 8; }
    else if (needed > 16) { cols = 8; rows = 4; }
    else if (needed > 8) { cols = 4; rows = 4; }
    this.gridCols = cols;
    const w = cols * PIXI_WALKER_CELL_W;
    const h = rows * PIXI_WALKER_CELL_H;
    if (this.app.renderer.width !== w || this.app.renderer.height !== h || this.app.renderer.resolution !== 1) {
      this.app.renderer.resize(w, h, 1);
    }
  }

  /**
   * 同步一帧候选实体，返回「此刻由 Pixi 实际绘制」的实体 id 集合（其余实体由调用方保持/恢复 SVG）。
   */
  update(candidates: readonly ScenePixiCandidate[]): Set<string> {
    const renderedIds = new Set<string>();
    if (this.disposed) return renderedIds;
    const aliveIds = new Set(candidates.map((c) => c.id));
    for (const id of [...this.records.keys()]) {
      if (!aliveIds.has(id)) this.removeEntity(id);
    }

    let maxCellIndex = -1;
    let anyDirtyCell = false;

    for (const c of candidates) {
      const spec = this.getSpec(c.art);
      const rec = this.records.get(c.id) ?? this.createRecord(c, this.content);
      this.updateSlotGeometry(rec);
      const appearanceKey = spec.bundleKey;
      if (rec.lastAppearanceKey !== appearanceKey) {
        rec.lastAppearanceKey = appearanceKey;
        rec.dirViewOk = typeof c.artEl.querySelector !== 'function' || Boolean(c.artEl.querySelector('.dir-view'));
        rec.lastDrawKey = '';
      }
      if (!rec.dirViewOk) {
        this.releaseRecordSlot(rec);
        if (rec.slotG.style.display !== 'none') rec.slotG.style.display = 'none';
        if (rec.artEl.style.display === 'none') rec.artEl.style.display = '';
        continue;
      }

      const bank = this.readyBanks.get(spec.bundleKey);
      if (!bank) {
        this.ensureBank(spec);
        this.releaseRecordSlot(rec);
        if (rec.slotG.style.display !== 'none') rec.slotG.style.display = 'none';
        if (rec.artEl.style.display === 'none') rec.artEl.style.display = '';
        continue;
      }

      if (rec.cellIndex === null) {
        let freeIdx = -1;
        for (let i = 0; i < MAX_PIXI_SLOTS; i += 1) {
          if (this.cellOwners[i] === null || this.cellOwners[i] === rec.id) { freeIdx = i; break; }
        }
        if (freeIdx < 0) {
          // 超过 64 个并发 Pixi 槽位：多余角色本帧继续走 SVG，绝不挤占别人
          if (rec.slotG.style.display !== 'none') rec.slotG.style.display = 'none';
          if (rec.artEl.style.display === 'none') rec.artEl.style.display = '';
          continue;
        }
        this.cellOwners[freeIdx] = rec.id;
        rec.cellIndex = freeIdx;
        rec.lastDrawKey = '';
      }
      maxCellIndex = Math.max(maxCellIndex, rec.cellIndex);
      this.ensureCell(rec.cellIndex, spec, bank, rec.id);

      const motionScale = motionOn() ? 1 : REDUCED_MOTION_GAIT_SCALE;
      const headingDeg = pixiHeadingDegOfFacing(c.facing);
      const sliceFacing = hystereticSliceFacing(headingDeg, rec.lastSliceFacing);
      rec.lastSliceFacing = sliceFacing;
      const drawKey = `${spec.bundleKey}|${c.gait.phase.toFixed(5)}|${c.gait.blend.toFixed(3)}|${c.gait.kind}|${sliceFacing}|${motionScale}`;
      if (rec.lastDrawKey !== drawKey || rec.needsCopy) {
        const gInput = gait3DInputFromState(c.gait, {
          motionScale,
          headingDeg,
          bodyType: spec.bodyType,
          armSwingScale: spec.armSwingScale,
        });
        let f = solveGait3D(gInput);
        const useWorldLock = c.gait.blend > 0.01;
        if (useWorldLock) {
          const out = applyGait3DWorldLock(rec.lockState, f, spec.bodyType);
          rec.lockState = out.state;
          f = out.frame;
        } else if (rec.hadWorldLock) {
          rec.lockState = createGait3DWorldLockState();
        }
        rec.hadWorldLock = useWorldLock;
        const sv = sliceViewForFacing(sliceFacing);
        const cell = this.cells[rec.cellIndex]!;
        cell.rig!.applyFrame(f, { sliceView: sv.view as RigSliceKey, mirror: sv.mirror, visible: true });
        rec.lastDrawKey = drawKey;
        rec.needsCopy = true;
        anyDirtyCell = true;
      }

      if (rec.slotG.style.display !== '') {
        rec.slotG.style.display = '';
        rec.needsCopy = true;
        anyDirtyCell = true;
      }
      if (rec.artEl.style.display !== 'none') rec.artEl.style.display = 'none';
      renderedIds.add(c.id);
    }

    // 清理本帧未分配到角色的格子（ownerId 失配的一律释放）
    for (let i = 0; i < MAX_PIXI_SLOTS; i += 1) {
      const owner = this.cellOwners[i];
      if (owner === null) continue;
      if (this.records.get(owner)?.cellIndex !== i) this.releaseCell(i);
    }

    if (anyDirtyCell || maxCellIndex >= 0) {
      this.ensureGridSize(maxCellIndex);
      // ensureGridSize 可能刚调整列数档位：统一按最终 gridCols 重排所有在用槽位，保证 WebGL 绘制列与 drawImage 拷贝列严格一致
      for (let i = 0; i <= maxCellIndex; i += 1) {
        const c = this.cells[i];
        if (!c || !c.ownerId) continue;
        c.node.position.set((i % this.gridCols) * PIXI_WALKER_CELL_W + PIXI_WALKER_CELL_W / 2, Math.floor(i / this.gridCols) * PIXI_WALKER_CELL_H + PIXI_WALKER_FOOT_Y);
      }
      this.app.renderer.render(this.worldRoot);
      const pxScaleX = this.app.canvas.width / this.app.renderer.width;
      const pxScaleY = this.app.canvas.height / this.app.renderer.height;
      for (const id of renderedIds) {
        const rec = this.records.get(id);
        if (!rec || rec.cellIndex === null || !rec.needsCopy) continue;
        const col = rec.cellIndex % this.gridCols;
        const row = Math.floor(rec.cellIndex / this.gridCols);
        rec.ctx.clearRect(0, 0, PIXI_WALKER_CELL_W, PIXI_WALKER_CELL_H);
        rec.ctx.drawImage(
          this.app.canvas as CanvasImageSource,
          col * PIXI_WALKER_CELL_W * pxScaleX,
          row * PIXI_WALKER_CELL_H * pxScaleY,
          PIXI_WALKER_CELL_W * pxScaleX,
          PIXI_WALKER_CELL_H * pxScaleY,
          0,
          0,
          PIXI_WALKER_CELL_W,
          PIXI_WALKER_CELL_H,
        );
        rec.needsCopy = false;
      }
    }
    return renderedIds;
  }

  private releaseRecordSlot(rec: DomWalkerRecord): void {
    if (rec.cellIndex !== null) {
      if (this.cellOwners[rec.cellIndex] === rec.id) this.releaseCell(rec.cellIndex);
      rec.cellIndex = null;
      rec.lastDrawKey = '';
      rec.needsCopy = true;
    }
  }

  removeEntity(id: string): void {
    const rec = this.records.get(id);
    if (!rec) return;
    this.releaseRecordSlot(rec);
    rec.slotG.remove();
    if (rec.artEl.style.display === 'none') rec.artEl.style.display = '';
    this.records.delete(id);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.records.keys()]) this.removeEntity(id);
    for (let i = 0; i < MAX_PIXI_SLOTS; i += 1) this.releaseCell(i);
    for (const bank of this.readyBanks.values()) releasePixiRigBank(bank);
    this.readyBanks.clear();
    this.worldRoot.removeFromParent();
    this.worldRoot.destroy({ children: true });
  }
}
