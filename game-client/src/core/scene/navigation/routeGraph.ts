/**
 * 路线图（RouteGraph）：由任意 NavGrid（可选 actor 策略掩码）派生的加权格点路由图（纯逻辑）。
 *
 * 41 号方案要求 NPC 的跨区路线走「道路拓扑选路 + NavGrid 验证局部段」，且同一条路线在
 * 一天里会被反复规划、还会在刷新 / 切图时确定性重建，所以需要比逐次 A* 快得多的规划入口：
 * - 格点 = 该策略下可站立的网格中心；8 邻接，禁止斜穿角；
 * - 边权按「离铺装边缘的余量」加权：越贴近路缘 / 草坪边越贵，最短路自然走在人行道中部，
 *   普通人类 NPC 因此沿人行道、广场步道、斑马线走，不会贴着车道抄近路；
 * - 得到格点路线后再用同一掩码做视线平滑，输出连续折线。
 * 玩家、宠物、其它物种传入各自的网格与掩码即可复用，不需要第二套寻路。
 */
import { cellToPixel, clampFloorPoint, pixelToCell, type NavGrid, type NavMask, type Vec2 } from '../../home/roomNav';

export interface RouteGraphOptions {
  readonly grid: NavGrid;
  readonly mask?: NavMask;
  /** 贴边加价的力度 0..1（0 = 纯最短路；默认 0.6） */
  readonly centerBias?: number;
  /**
   * 逐段通行判定（有向门禁等）：规划、平滑、吸附、到达都用这一份。
   * 返回 false 表示这一段不能走。省略 = 不做额外判定。
   */
  readonly edgeCheck?: (from: Vec2, to: Vec2) => boolean;
  /**
   * 地标表（ALT 启发式）不在构造时一次建完，之后由调用方用 prepare() 分片建（43 号 §7「冷图 / 地标编译分片」）。
   * 没建完也能规划：只是前几条路线展开的节点多一些。浏览器里默认这样建；单测和脚本里一次建完。
   */
  readonly deferLandmarks?: boolean;
}

export interface PlannedRoute {
  /** 世界坐标折线（含起点，不含传入的终点本身以外的额外点）；smooth 之后只剩拐点 */
  readonly pts: Vec2[];
  readonly length: number;
}

const SQRT2 = Math.SQRT2;
const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const NEIGHBORS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, SQRT2],
  [-1, 1, SQRT2],
  [1, -1, SQRT2],
  [-1, -1, SQRT2],
];
/** 余量达到这么多格之后不再加价 */
const CLEAR_TARGET = 4;
/**
 * 启发式放大系数（加权 A*）：路线图要为 17 位居民一天几百段行程做规划，还要在切图时重建。
 * 有了地标下界之后，1.15 倍已经能把展开的节点压到很少，路线最多比最优长 15%，
 * 且仍然只经过可站格、只沿铺装走。
 */
const HEURISTIC_SCALE = 1.15;
/** 地标（ALT 启发式）数量：人行网络绕路多，光靠直线距离会展开大片节点 */
const LANDMARK_COUNT = 8;

export class RouteGraph {
  readonly grid: NavGrid;
  private readonly mask: NavMask | undefined;
  private readonly edgeCheck: ((from: Vec2, to: Vec2) => boolean) | undefined;
  private readonly cols: number;
  private readonly rows: number;
  private readonly size: number;
  private readonly pass: Uint8Array;
  private readonly weight: Float32Array;
  // 规划用的暂存区：用「代次戳」避免每次清空，连续规划上千条路线也不产生大对象
  private readonly gScore: Float64Array;
  private readonly cameFrom: Int32Array;
  private readonly stamp: Uint32Array;
  private readonly closed: Uint8Array;
  private generation = 0;
  /** 地标到每个格的加权距离（LANDMARK_COUNT × size），非 -1 即可用；只有建完的地标才进启发式 */
  private readonly landmarks: Float32Array;
  /** 已经建完的地标个数：地标按顺序建，建完的一定是前 readyLandmarks 个 */
  private readyLandmarks = 0;
  /** 分片建地标的状态：选好的地标、建到第几个、正在跑的那次搜索的堆 */
  private readonly landmarkBuild: { chosen: number[]; next: number; started: boolean; heapD: number[]; heapI: number[] } = { chosen: [], next: 0, started: false, heapD: [], heapI: [] };
  /** 构造 + 建地标一共花了多少毫秒（诊断用） */
  private buildMs = 0;
  /**
   * 上一次 plan() 的搜索展开（确定最短距离）的格数；起点和终点在同一格、没有搜索时是 0。
   * 只用于诊断和测试：它和机器快慢无关，能看出地标启发式是否真的少展开了节点。
   */
  lastExpanded = 0;

  constructor(opts: RouteGraphOptions) {
    const buildStart = nowMs();
    this.grid = opts.grid;
    this.mask = opts.mask;
    this.edgeCheck = opts.edgeCheck;
    this.cols = opts.grid.cols;
    this.rows = opts.grid.rows;
    this.size = this.cols * this.rows;
    this.pass = new Uint8Array(this.size);
    this.weight = new Float32Array(this.size);
    this.gScore = new Float64Array(this.size);
    this.cameFrom = new Int32Array(this.size);
    this.stamp = new Uint32Array(this.size);
    this.closed = new Uint8Array(this.size);
    const bias = Math.max(0, Math.min(1, opts.centerBias ?? 0.6));
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        if (this.isPassable(c, r)) this.pass[r * this.cols + c] = 1;
      }
    }
    // 余量：从不可站立的格（含界外）向内做多源 BFS
    const clear = new Uint8Array(this.size).fill(255);
    let frontier: number[] = [];
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const i = r * this.cols + c;
        if (!this.pass[i]) {
          clear[i] = 0;
          frontier.push(i);
        }
      }
    }
    // 紧贴世界边界的可站格也算余量小
    for (let r = 0; r < this.rows; r++) {
      for (const c of [0, this.cols - 1]) this.markEdge(c, r, clear, frontier);
    }
    for (let c = 0; c < this.cols; c++) {
      for (const r of [0, this.rows - 1]) this.markEdge(c, r, clear, frontier);
    }
    for (let d = 1; d <= CLEAR_TARGET; d++) {
      const next: number[] = [];
      for (const i of frontier) {
        const c = i % this.cols;
        const r = (i - c) / this.cols;
        for (const [dc, dr] of NEIGHBORS) {
          if (dc !== 0 && dr !== 0) continue;
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= this.cols || nr >= this.rows) continue;
          const ni = nr * this.cols + nc;
          if (this.pass[ni] && clear[ni] === 255) {
            clear[ni] = d;
            next.push(ni);
          }
        }
      }
      frontier = next;
    }
    for (let i = 0; i < this.size; i++) {
      const d = clear[i] === 255 ? CLEAR_TARGET : clear[i];
      this.weight[i] = 1 + bias * (1 - d / CLEAR_TARGET);
    }
    this.landmarks = new Float32Array(LANDMARK_COUNT * this.size);
    this.chooseLandmarks();
    if (!opts.deferLandmarks) this.prepare(Number.POSITIVE_INFINITY);
    else this.buildMs += nowMs() - buildStart;
  }

  /** 地标表是否建完（没建完也能规划，只是展开的节点多一些） */
  get prepared(): boolean {
    return this.landmarkBuild.next >= this.landmarkBuild.chosen.length;
  }

  /** 构造 + 建地标一共花了多少毫秒 */
  get buildTimeMs(): number {
    return this.buildMs;
  }

  /** 常驻的类型化数组一共多少字节：可站标记 1 + 权重 4 + gScore 8 + 来路 4 + 代次 4 + 关闭 1 + 地标 8×4 = 54 字节 / 格 */
  memoryBytes(): number {
    return this.size * (1 + 4 + 8 + 4 + 4 + 1) + LANDMARK_COUNT * this.size * 4;
  }

  /**
   * 继续建地标表，最多用 budgetMs 毫秒；建完返回 true。
   * 一次完整的搜索也能暂停：堆留在 landmarkBuild 里，下一片接着跑，所以每一片都不会超预算太多。
   */
  prepare(budgetMs = Number.POSITIVE_INFINITY): boolean {
    const started = nowMs();
    const deadline = budgetMs === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : started + budgetMs;
    const state = this.landmarkBuild;
    while (state.next < state.chosen.length) {
      if (!state.started) {
        const table = this.landmarks.subarray(state.next * this.size, (state.next + 1) * this.size);
        table.fill(-1);
        const first = state.chosen[state.next];
        table[first] = 0;
        state.heapD.length = 0;
        state.heapI.length = 0;
        this.landmarkPush(0, first);
        state.started = true;
      }
      const done = this.landmarkStep(state.next, deadline);
      if (!done) {
        this.buildMs += nowMs() - started;
        return false;
      }
      this.readyLandmarks = state.next + 1;
      state.started = false;
      state.next += 1;
    }
    this.buildMs += nowMs() - started;
    return true;
  }

  private landmarkPush(distance: number, index: number): void {
    const { heapD, heapI } = this.landmarkBuild;
    let i = heapD.length;
    heapD.push(distance);
    heapI.push(index);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapD[parent] <= distance) break;
      heapD[i] = heapD[parent];
      heapI[i] = heapI[parent];
      i = parent;
    }
    heapD[i] = distance;
    heapI[i] = index;
  }

  /** 把第 k 个地标的加权距离表接着往前建；到截止时刻还没建完就返回 false（状态留着下次接着建） */
  private landmarkStep(k: number, deadline: number): boolean {
    const { cols, weight, pass } = this;
    const { heapD, heapI } = this.landmarkBuild;
    const out = this.landmarks.subarray(k * this.size, (k + 1) * this.size);
    while (heapD.length) {
      if (nowMs() >= deadline) return false;
      // 懒惰删除：距离已不是最新的表项直接跳过
      let i = 0;
      const topD = heapD[0];
      const current = heapI[0];
      const lastD = heapD.pop()!;
      const lastI = heapI.pop()!;
      const n = heapD.length;
      if (n > 0) {
        for (;;) {
          let child = i * 2 + 1;
          if (child >= n) break;
          if (child + 1 < n && heapD[child + 1] < heapD[child]) child += 1;
          if (heapD[child] >= lastD) break;
          heapD[i] = heapD[child];
          heapI[i] = heapI[child];
          i = child;
        }
        heapD[i] = lastD;
        heapI[i] = lastI;
      }
      if (topD > out[current]) continue;
      const cc = current % cols;
      const cr = Math.floor(current / cols);
      const curG = out[current];
      for (const [dc, dr, step] of NEIGHBORS) {
        const nc = cc + dc;
        const nr = cr + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= this.rows) continue;
        const nk = nr * cols + nc;
        if (!pass[nk]) continue;
        if (dc !== 0 && dr !== 0 && (!pass[cr * cols + nc] || !pass[nr * cols + cc])) continue;
        const cost = curG + step * (weight[current] + weight[nk]) * 0.5;
        // 表是 Float32：堆里的键要和写进表里的值完全相等（都取 float32），否则下面「topD > out[current]」
        // 的过期判断会把一半的节点误判成过期，地标表就只填到地标周围几格
        const stored = Math.fround(cost);
        if (out[nk] < 0 || stored < out[nk]) {
          out[nk] = stored;
          this.landmarkPush(stored, nk);
        }
      }
    }
    return true;
  }

  /**
   * 最远点采样挑地标（只数跳数，不带权重）：可站格少时地标也少。
   * 只在最大的连通块里挑：可站格会被景物、围墙切成几块，零散小块里的格子永远到不了已选的地标，
   * 把它们当候选会选出一堆「只有自己那一小块能到」的假地标——地标表几乎全空，启发式等于没有。
   */
  private chooseLandmarks(): void {
    const count = Math.min(LANDMARK_COUNT, this.passableCount);
    if (!count) return;
    // 连通块编号（四向相邻；和搜索一样不允许斜穿角）
    const block = new Int32Array(this.size).fill(-1);
    const blockSizes: number[] = [];
    const queue: number[] = [];
    for (let i = 0; i < this.size; i++) {
      if (!this.pass[i] || block[i] >= 0) continue;
      const id = blockSizes.length;
      block[i] = id;
      queue.length = 0;
      queue.push(i);
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        const c = cur % this.cols;
        const r = (cur - c) / this.cols;
        for (const [dc, dr] of NEIGHBORS) {
          if (dc !== 0 && dr !== 0) continue;
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= this.cols || nr >= this.rows) continue;
          const ni = nr * this.cols + nc;
          if (!this.pass[ni] || block[ni] >= 0) continue;
          block[ni] = id;
          queue.push(ni);
        }
      }
      blockSizes.push(queue.length);
    }
    let main = 0;
    for (let id = 1; id < blockSizes.length; id++) if (blockSizes[id] > blockSizes[main]) main = id;
    const inMain = (i: number): boolean => this.pass[i] === 1 && block[i] === main;
    const chosen: number[] = [];
    let seed = -1;
    for (let i = 0; i < this.size; i++) {
      if (inMain(i)) {
        seed = i;
        break;
      }
    }
    if (seed < 0) return;
    const minHop = new Float64Array(this.size).fill(Infinity);
    let frontier: number[] = [];
    for (let k = 0; k < count; k++) {
      if (k === 0) {
        chosen.push(seed);
        frontier = [seed];
        minHop[seed] = 0;
      } else {
        let best = -1;
        for (let i = 0; i < this.size; i++) {
          if (inMain(i) && (best < 0 || minHop[i] > minHop[best])) best = i;
        }
        if (best < 0) break;
        chosen.push(best);
        frontier = [best];
        minHop[best] = 0;
      }
      // 无权 BFS 更新「到最近地标的跳数」
      let head = 0;
      const seen = new Uint8Array(this.size);
      for (const f of frontier) seen[f] = 1;
      while (head < frontier.length) {
        const cur = frontier[head++];
        const c = cur % this.cols;
        const r = (cur - c) / this.cols;
        for (const [dc, dr] of NEIGHBORS) {
          if (dc !== 0 && dr !== 0) continue;
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= this.cols || nr >= this.rows) continue;
          const ni = nr * this.cols + nc;
          if (!this.pass[ni] || seen[ni]) continue;
          seen[ni] = 1;
          minHop[ni] = Math.min(minHop[ni], minHop[cur] + 1);
          frontier.push(ni);
        }
      }
    }
    this.landmarkBuild.chosen = chosen;
  }

  private markEdge(c: number, r: number, clear: Uint8Array, frontier: number[]): void {
    const i = r * this.cols + c;
    if (this.pass[i] && clear[i] === 255) {
      clear[i] = 1;
      frontier.push(i);
    }
  }

  private isPassable(c: number, r: number): boolean {
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return false;
    if (!this.grid.walkable[r][c]) return false;
    if (!this.mask) return true;
    const row = this.mask[r];
    return !row || row[c] !== false;
  }

  get passableCount(): number {
    let n = 0;
    for (let i = 0; i < this.size; i++) n += this.pass[i];
    return n;
  }

  /** 这一点本身能否站住（网格可走 + 掩码允许） */
  isStandable(pt: Vec2): boolean {
    const { c, r } = pixelToCell(pt.x, pt.y, this.grid);
    return this.isPassable(c, r);
  }

  /**
   * 找离 pt 最近的可站格中心（按环形扩张，最多 maxRing 格），要求从 pt 到它直线畅通。
   * 锚点落在两格之间或铺装边缘时用它吸附到格点上。
   */
  snap(pt: Vec2, maxRing = 4): Vec2 | null {
    const start = pixelToCell(clampFloorPoint(pt, this.grid).x, clampFloorPoint(pt, this.grid).y, this.grid);
    for (let ring = 0; ring <= maxRing; ring++) {
      let best: { c: number; r: number; d: number } | null = null;
      for (let dr = -ring; dr <= ring; dr++) {
        for (let dc = -ring; dc <= ring; dc++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== ring) continue;
          const c = start.c + dc;
          const r = start.r + dr;
          if (!this.isPassable(c, r)) continue;
          const center = cellToPixel(c, r, this.grid);
          if (!this.clear(pt, center)) continue;
          const d = Math.hypot(center.x - pt.x, center.y - pt.y);
          if (!best || d < best.d) best = { c, r, d };
        }
      }
      if (best) return cellToPixel(best.c, best.r, this.grid);
    }
    return null;
  }

  /**
   * 走廊检查：沿线每隔 step 采样，要求采样点及其两侧各 6 单位都在策略可站格里。
   * 与寻路用的四向视线检查等价（连续线段只需要横向两侧的余量），但采样数只有它的三分之一。
   */
  private clear(a: Vec2, b: Vec2): boolean {
    if (this.edgeCheck && !this.edgeCheck(a, b)) return false;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    const steps = Math.max(2, Math.ceil(dist / 6));
    const nx = dist > 0 ? (-dy / dist) * 6 : 0;
    const ny = dist > 0 ? (dx / dist) * 6 : 0;
    const { cols, rows, grid, mask } = this;
    const ok = (x: number, y: number): boolean => {
      if (x < 0 || y < 0) return false;
      const c = Math.floor((x - (grid.originX ?? 0)) / (grid.cellSize ?? 40));
      const r = Math.floor((y - (grid.originY ?? 0)) / (grid.cellSize ?? 40));
      if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
      if (!grid.walkable[r][c]) return false;
      if (!mask) return true;
      const row = mask[r];
      return !row || row[c] !== false;
    };
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = a.x + dx * t;
      const y = a.y + dy * t;
      if (!ok(x, y) || !ok(x + nx, y + ny) || !ok(x - nx, y - ny)) return false;
    }
    return true;
  }

  /**
   * 规划一条路线；任一端吸附不到合法格、两端不连通、或终点不能精确走到时返回 null
   * （绝不退化为直线，也不把「走到最近的格子」当作到达）。
   */
  plan(from: Vec2, to: Vec2, opts: { snapRing?: number } = {}): PlannedRoute | null {
    const ring = opts.snapRing ?? 4;
    this.lastExpanded = 0;
    const start = this.snap(from, ring);
    const goal = this.snap(to, ring);
    if (!start || !goal) return null;
    const raw: Vec2[] = [from];
    const sc = pixelToCell(start.x, start.y, this.grid);
    const gc = pixelToCell(goal.x, goal.y, this.grid);
    if (sc.c !== gc.c || sc.r !== gc.r) {
      const cells = this.search(sc, gc);
      if (!cells) return null;
      for (const cell of cells) raw.push(cellToPixel(cell[0], cell[1], this.grid));
      // 起点不在格点上时，先确认「起点 → 下一格」这段真的走得通；不通就退回起点所在格再走
      if (raw.length > 1 && !this.clear(raw[0], raw[1])) raw.splice(1, 0, start);
    } else if (!this.clear(from, to)) {
      // 吸附到同一格不代表两点之间能直接走：中间隔着障碍 / 门禁时不可达
      return null;
    }
    if (Math.hypot(goal.x - to.x, goal.y - to.y) > 0.5) {
      if (!this.clear(goal, to)) return null;
      raw.push(to);
    }
    const last = raw[raw.length - 1];
    if (Math.hypot(last.x - to.x, last.y - to.y) <= 0.5) raw[raw.length - 1] = { x: to.x, y: to.y };
    const pts = this.smooth(raw);
    let length = 0;
    for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    return { pts, length };
  }

  /** 两点在该策略下是否直线可达（短支路、门前最后几步可以不走格点） */
  direct(from: Vec2, to: Vec2): boolean {
    return this.clear(from, to);
  }

  private search(start: { c: number; r: number }, goal: { c: number; r: number }): Array<[number, number]> | null {
    const gen = ++this.generation;
    if (gen === 0xffffffff) {
      this.stamp.fill(0);
      this.generation = 1;
    }
    const g = this.generation;
    const { cols, weight, pass } = this;
    const startK = start.r * cols + start.c;
    const goalK = goal.r * cols + goal.c;
    const gScore = this.gScore;
    const came = this.cameFrom;
    const stamp = this.stamp;
    const closed = this.closed;
    const edgeCheck = this.edgeCheck;
    const heapIdx: number[] = [];
    const heapF: number[] = [];
    const push = (idx: number, f: number): void => {
      let i = heapIdx.length;
      heapIdx.push(idx);
      heapF.push(f);
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heapF[parent] <= f) break;
        heapIdx[i] = heapIdx[parent];
        heapF[i] = heapF[parent];
        i = parent;
      }
      heapIdx[i] = idx;
      heapF[i] = f;
    };
    const pop = (): number => {
      const top = heapIdx[0];
      const lastIdx = heapIdx.pop()!;
      const lastF = heapF.pop()!;
      const n = heapIdx.length;
      if (n > 0) {
        let i = 0;
        for (;;) {
          let child = i * 2 + 1;
          if (child >= n) break;
          if (child + 1 < n && heapF[child + 1] < heapF[child]) child += 1;
          if (heapF[child] >= lastF) break;
          heapIdx[i] = heapIdx[child];
          heapF[i] = heapF[child];
          i = child;
        }
        heapIdx[i] = lastIdx;
        heapF[i] = lastF;
      }
      return top;
    };
    const scale = HEURISTIC_SCALE;
    const lm = this.landmarks;
    // 只用建完的地标：建了一半的距离表不是下界，拿来当启发式会让路线绕远
    const ready = this.readyLandmarks;
    const lowerBound = (k: number): number => {
      let best = 0;
      for (let l = 0; l < ready; l++) {
        const dg = lm[l * this.size + goalK];
        const dk = lm[l * this.size + k];
        // -1 = 这一格到不了那个地标（不在同一块里）：两端都要有距离才是合法下界
        if (dg < 0 || dk < 0) continue;
        const d = dg - dk;
        if (d > best) best = d;
      }
      return best;
    };
    stamp[startK] = g;
    gScore[startK] = 0;
    closed[startK] = 0;
    came[startK] = -1;
    push(startK, lowerBound(startK) * scale);
    while (heapIdx.length > 0) {
      const current = pop();
      if (stamp[current] !== g || closed[current]) continue;
      if (current === goalK) {
        const cells: Array<[number, number]> = [];
        for (let k = current; k !== -1; k = came[k]) cells.push([k % cols, Math.floor(k / cols)]);
        cells.reverse();
        return cells.slice(1);
      }
      closed[current] = 1;
      this.lastExpanded += 1;
      const cc = current % cols;
      const cr = Math.floor(current / cols);
      const curG = gScore[current];
      for (const [dc, dr, step] of NEIGHBORS) {
        const nc = cc + dc;
        const nr = cr + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= this.rows) continue;
        const nk = nr * cols + nc;
        if (!pass[nk]) continue;
        if (dc !== 0 && dr !== 0 && (!pass[cr * cols + nc] || !pass[nr * cols + cc])) continue;
        if (stamp[nk] === g && closed[nk]) continue;
        if (edgeCheck) {
          // 有向门禁按「这一格 → 下一格」的实际线段判定，方向不对就不展开
          const from = cellToPixel(cc, cr, this.grid);
          const to = cellToPixel(nc, nr, this.grid);
          if (!edgeCheck(from, to)) continue;
        }
        const cost = curG + step * (weight[current] + weight[nk]) * 0.5;
        if (stamp[nk] !== g || cost < gScore[nk]) {
          stamp[nk] = g;
          gScore[nk] = cost;
          came[nk] = current;
          closed[nk] = 0;
          push(nk, cost + lowerBound(nk) * scale);
        }
      }
    }
    return null;
  }

  /**
   * 视线平滑（String-Pulling）：只保留必要的拐点。
   * 用「倍增探测 + 二分」找从锚点能看到的最远点，每段只要对数次数的视线检查，
   * 长路线（几百个格点）也能在毫秒内平滑完。
   */
  private smooth(raw: Vec2[]): Vec2[] {
    if (raw.length <= 2) return raw.map((p) => ({ ...p }));
    const out: Vec2[] = [];
    let anchorIdx = 0;
    while (anchorIdx < raw.length - 1) {
      const anchor = raw[anchorIdx];
      let step = 1;
      let visible = anchorIdx + 1;
      while (anchorIdx + step < raw.length && this.clear(anchor, raw[anchorIdx + step])) {
        visible = anchorIdx + step;
        step *= 2;
      }
      let hi = Math.min(raw.length - 1, anchorIdx + step);
      let lo = visible;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (this.clear(anchor, raw[mid])) lo = mid;
        else hi = mid;
      }
      out.push(raw[lo]);
      anchorIdx = lo;
    }
    return out;
  }
}

/** 路线长度（世界单位） */
export function routeLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return total;
}

/** 折线上离沿线距离 d 处的点（d 超出总长时返回末点）；用于确定性恢复屏外 NPC 的位置 */
export function pointOnRoute(pts: readonly Vec2[], d: number): Vec2 {
  if (!pts.length) return { x: 0, y: 0 };
  let left = Math.max(0, d);
  let prev = pts[0];
  for (let i = 1; i < pts.length; i++) {
    const seg = Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y);
    if (seg >= left && seg > 0) {
      const t = left / seg;
      return { x: prev.x + (pts[i].x - prev.x) * t, y: prev.y + (pts[i].y - prev.y) * t };
    }
    left -= seg;
    prev = pts[i];
  }
  return { x: prev.x, y: prev.y };
}

/**
 * 折线上「已经走到 at（沿线距离 d）」之后剩下的拐点：at 之后的第一个拐点起逐个返回。
 * 被叫住 / 让路的居民恢复时沿原路线继续，不重新规划出一条不同的路。
 */
export function routeRemainder(pts: readonly Vec2[], d: number, at: Vec2): Vec2[] {
  const out: Vec2[] = [];
  let left = Math.max(0, d);
  let prev = pts[0];
  for (let i = 1; i < pts.length; i++) {
    const seg = Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y);
    if (seg >= left) {
      out.push({ x: pts[i].x, y: pts[i].y });
      left = 0;
    } else {
      left -= seg;
    }
    prev = pts[i];
  }
  // 末点与 at 重合时不必再走
  while (out.length && Math.hypot(out[out.length - 1].x - at.x, out[out.length - 1].y - at.y) < 0.5) out.pop();
  return out;
}
