import type { FacingDir } from '../../../core/types';
import type { Vec2 } from '../../../core/home/roomNav';
import { petMotionProfile, type ActorGaitState } from '../../../core/scene/movement/actorMotion';
import { GAIT_SPECS, REDUCED_MOTION_GAIT_SCALE, footCyclePhase, footGrounded, gaitViewOf } from '../../../core/scene/movement/gait';
import { STRIDE_ANKLE_HEIGHT, strideAnkleHeight, strideFootPhase } from '../../../core/scene/movement/humanGait3d';
import { sampleStride } from '../../../core/scene/movement/humanStrideCycle';
import { motionOn } from '../../feedback';

type TfMat = readonly [number, number, number, number, number, number];
function mulTf(a: TfMat, b: TfMat): TfMat {
  return [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}
function tfAttr(text: string | null): TfMat {
  let acc: TfMat = [1, 0, 0, 1, 0, 0];
  for (const m of (text ?? '').matchAll(/(translate|rotate|scale)\(([^)]+)\)/g)) {
    const args = m[2]!.trim().split(/[\s,]+/).map(Number);
    let t: TfMat = [1, 0, 0, 1, 0, 0];
    if (m[1] === 'translate') t = [1, 0, 0, 1, args[0]!, args[1] ?? 0];
    else if (m[1] === 'scale') t = [args[0]!, 0, 0, args[1] ?? args[0]!, 0, 0];
    else {
      const rad = (args[0]! * Math.PI) / 180, c = Math.cos(rad), sn = Math.sin(rad);
      if (args.length >= 3) {
        const cx = args[1]!, cy = args[2]!;
        t = mulTf([1, 0, 0, 1, cx, cy], mulTf([c, sn, -sn, c, 0, 0], [1, 0, 0, 1, -cx, -cy]));
      } else t = [c, sn, -sn, c, 0, 0];
    }
    acc = mulTf(acc, t);
  }
  return acc;
}
/** 节点局部点 (x, y) 在 rig 根坐标系里的位置：纯 transform 属性链，不依赖 getCTM，Node 与浏览器同一结果 */
function inRigRoot(root: SVGGElement, node: Element, x: number, y: number): { x: number; y: number } {
  let m: TfMat = [1, 0, 0, 1, 0, 0];
  for (let el: Element | null = node; el && el !== root; el = el.parentElement ?? ((el as unknown as { parentNode?: Element | null }).parentNode ?? null)) {
    m = mulTf(tfAttr(el.getAttribute('transform')), m);
  }
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}
/** 与 ActorGaitRig.pick 同一规则挑出 rig 内当前朝向实际显示的 .dir-view 容器 */
function activeDirView(root: SVGGElement, facing: FacingDir): Element | null {
  const fOf = (el: Element): FacingDir => {
    const c = el.getAttribute('class') ?? '';
    return c.includes('dir-up') ? 'up' : c.includes('dir-side-left') ? 'left' : c.includes('dir-side') ? 'right' : 'down';
  };
  const views = Array.from(root.querySelectorAll('.dir-view'));
  const target = gaitViewOf(facing);
  return views.find((el) => gaitViewOf(fOf(el)) === target && fOf(el) === facing)
    ?? views.find((el) => gaitViewOf(fOf(el)) === target)
    ?? views[0]
    ?? null;
}

interface Stance extends Vec2 {
  rootX: number;
  rootY: number;
  maxD: number;
}

interface FootProbe extends Vec2 {
  key: string;
  node: Element;
  inStance: boolean;
}

function feetOf(root: SVGGElement, facing: FacingDir, state: ActorGaitState): FootProbe[] {
  const probes: FootProbe[] = [];
  if (state.species) {
    const name = facing === 'down' ? 'front' : facing === 'up' ? 'back' : 'side';
    const view = root.querySelector(`.pet-view-${name}[data-pose="upright"]`);
    const profile = petMotionProfile(state.species, state);
    const groups = Array.from(view?.querySelectorAll('g[data-paw]') ?? []);
    groups.sort((a,b) => Number(a.getAttribute('data-paw')) - Number(b.getAttribute('data-paw')));
    for (const group of groups) {
      const paw = Number(group.getAttribute('data-paw'));
      const index = facing === 'left' || facing === 'up' ? paw ^ 1 : paw;
      const foot = profile.feet.find(f => f.index === index);
      const node = group.querySelector('.pet-paw-wrap');
      if (!foot || !node) continue;
      const [x,y] = (group.getAttribute('data-origin') ?? '0,0').split(',').map(Number);
      probes.push({key:'paw'+paw, node, x, y, inStance:(state.phase - foot.at + 1) % 1 < foot.stance});
    }
  } else {
    const view = activeDirView(root, facing);
    const spec = state.spec ?? GAIT_SPECS[state.kind];
    for (const [index, key] of [[0,'a'], [1,'b']] as const) {
      const node = view?.querySelector(`.rig-shin[data-limb="${key}"]`);
      if (!node) continue;
      const [x,y] = (node.getAttribute('data-sole') ?? '160,378').split(',').map(Number);
      if (state.humanSolver === 'projected-3d' && state.kind !== 'skip') {
        const q = strideFootPhase(spec, state.phase, facing, index);
        const side = gaitViewOf(facing) === 'side';
        const pitch = -sampleStride(state.kind, q, spec.stance).pitch * (motionOn() ? 1 : REDUCED_MOTION_GAIT_SCALE);
        const h = strideAnkleHeight(pitch, side);
        // 脚掌围绕踝关节转动，地面探针跟踪踝的垂直投影。先转回鞋局部，再经过真实 SVG 变换链。
        const foot = node.querySelector('.rig-foot');
        if (!foot) continue;
        const angle = side ? pitch * Math.PI / 180 : 0;
        probes.push({
          key, node: foot, x: x + Math.sin(angle) * h, y: y - STRIDE_ANKLE_HEIGHT + Math.cos(angle) * h,
          inStance: footGrounded(spec, q),
        });
        continue;
      }
      probes.push({ key, node, x, y, inStance:footGrounded(spec, footCyclePhase(spec, state.phase, index)) });
    }
  }
  return probes;
}

interface DirectionStat { maxD: number; slipSum: number; count: number }

/** 60 号定帧和手操沙盒共用。读取变换链后的真实足端，按支撑窗内最大漂移 / 根节点屏幕行程计滑步。 */
export class MotionLabSupport {
  private readonly touchdowns = new Map<string, Stance>();
  private readonly byDir = new Map<FacingDir, DirectionStat>();
  private maxD = 0;
  private maxDx = 0;
  private maxDy = 0;
  private slipSum = 0;
  private count = 0;

  reset(): void {
    this.maxD = this.maxDx = this.maxDy = this.slipSum = this.count = 0;
    this.byDir.clear();
    this.endStances();
  }

  endStances(): void { this.touchdowns.clear(); }
  get slipPct(): number | null { return this.count ? this.slipSum / this.count : null; }

  summary(dirs: readonly FacingDir[]) {
    const supportByDir: Record<string,{driftU:number; slipPct:number|null}> = {};
    for (const dir of dirs) {
      const stat = this.byDir.get(dir);
      supportByDir[dir] = {
        driftU: Number((stat?.maxD ?? 0).toFixed(4)),
        slipPct: stat?.count ? Number((stat.slipSum / stat.count).toFixed(2)) : null,
      };
    }
    return {
      supportFootDriftU: Number(this.maxD.toFixed(4)),
      supportFootDriftXU: Number(this.maxDx.toFixed(4)),
      supportFootDriftYU: Number(this.maxDy.toFixed(4)),
      supportFootSlipPct: Number((this.slipPct ?? 0).toFixed(2)),
      supportByDir,
    };
  }

  /** 返回当帧实际支撑足位置（世界单位）。世界节点已内含比例，定帧根节点必须另传画布比例。 */
  sample(id: number, root: SVGGElement, pos: Vec2, facing: FacingDir, state: ActorGaitState, scale = 1): Vec2[] {
    const points: Vec2[] = [];
    if (state.blend < .999) {
      // 起步渐入时足端尚在回归接地位，不跨渐入区间结算。
      for (const key of this.touchdowns.keys()) if (key.startsWith(id+':')) this.touchdowns.delete(key);
      return points;
    }
    let stat = this.byDir.get(facing);
    if (!stat) this.byDir.set(facing, stat = {maxD:0, slipSum:0, count:0});
    for (const foot of feetOf(root, facing, state)) {
      const key = id + ':' + foot.key;
      const start = this.touchdowns.get(key);
      if (!foot.inStance) {
        if (start) this.finish(start, pos, stat);
        this.touchdowns.delete(key);
        continue;
      }
      const local = inRigRoot(root, foot.node, foot.x, foot.y);
      const x = pos.x + local.x * scale, y = pos.y + local.y * scale;
      points.push({x,y});
      if (start) {
        const dx = Math.abs(x - start.x), dy = Math.abs(y - start.y), d = Math.hypot(dx,dy);
        start.maxD = Math.max(start.maxD, d);
        this.maxD = Math.max(this.maxD,d);
        this.maxDx = Math.max(this.maxDx,dx);
        this.maxDy = Math.max(this.maxDy,dy);
        stat.maxD = Math.max(stat.maxD,d);
      } else this.touchdowns.set(key,{x,y,rootX:pos.x,rootY:pos.y,maxD:0});
    }
    return points;
  }

  private finish(start: Stance, pos: Vec2, stat: DirectionStat): void {
    const travel = Math.hypot(pos.x - start.rootX, pos.y - start.rootY);
    if (travel <= 1e-3) return;
    const slip = 100 * start.maxD / travel;
    this.slipSum += slip;
    this.count++;
    stat.slipSum += slip;
    stat.count++;
  }
}
