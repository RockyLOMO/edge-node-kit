/**
 * 57 号用户反馈：主角走向餐桌左半侧时穿过餐桌。
 *
 * 五区大宅的粗导航格把整张餐桌记在第 22..24 列（x 880..960），餐桌真实的落地范围却是 x 844..916、y 258..282：
 * 左边那一段在粗格里算「可走」，只看网格的主角会从餐桌左边一直走进桌子，走到桌子里面才算到达。
 * 修复后主角的移动带实体几何碰撞，被挡在桌腿外侧。
 *
 * 用公开行为验证：和房间一样建一个五区大宅的 RoomSimulation，从餐桌下方的空地用 walkPlayerToPoint 走向餐桌左半侧里的一点，
 * 逐帧推进到到达或 6 秒，看主角脚点有没有进过餐桌的落地矩形、到达回调有没有在桌子里面触发。
 * 只用到任务基线就有的模块；修复与否的差别只在主角真实的行走结果上。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import { buildNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { loadContent } from '../../helpers';

/** 餐桌的落地范围（世界坐标，62 号 V3）：72 × 24 的桌腿碰撞体，脚点在 (1024, 282)，矩形在脚点上方 12 */
const TABLE = { minX: 988, maxX: 1060, minY: 258, maxY: 282 } as const;
type Pt = { x: number; y: number };
const insideTable = (pt: Pt): boolean => pt.x >= TABLE.minX && pt.x <= TABLE.maxX && pt.y >= TABLE.minY && pt.y <= TABLE.maxY;
const show = (pt: Pt): string => `(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`;
const RANGE = `x ${TABLE.minX}..${TABLE.maxX}、y ${TABLE.minY}..${TABLE.maxY}`;

const FRAME_MS = 16;
/** 和真实房间一样的帧长；最多推进 6 秒 */
const MAX_FRAMES = 6000 / FRAME_MS;

/**
 * RoomSimulation 只有挂上 SVG 以后才持有画面节点；这里不挂载，它构造和每帧会用到的全局只有两个：
 * window（构造时登记竖屏暂停事件）和 document.documentElement.dataset.motion（动效开关）。给它们最小的替身。
 */
function stubDomGlobals(): void {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
}

describe('57 用户反馈：餐桌碰撞', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('57 用户反馈：主角走向餐桌左半侧时被挡在桌腿外侧，不会穿过餐桌', () => {
    stubDomGlobals();
    const content = loadContent();
    // 餐桌下方的空地 → 餐桌左半侧里面的一点（粗导航格里那一格是通的，所以网格本身拦不住）
    const START: Pt = { x: 996, y: 316 };
    const TARGET: Pt = { x: 996, y: 262 };
    const nav = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    expect(insideTable(START), `起点要在餐桌外面：${show(START)}`).toBe(false);
    expect(insideTable(TARGET), `终点要在餐桌里面：${show(TARGET)}`).toBe(true);
    expect(isPixelWalkable(nav, START.x, START.y), '起点是厨房里的空地').toBe(true);

    const scope = new SceneScope();
    // 小伙伴睡着，不参与这一程；房间不挂 SVG，画面层没有节点时它只推进规则
    const sim = new RoomSimulation(
      scope,
      content.furniture,
      [],
      true,
      { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined },
      true,
      { point: START, petPoint: { x: START.x - 120, y: START.y }, facing: 'up', zoneId: 'kitchen' },
    );
    try {
      const pose = (): Pt => sim.getPlayerPose();
      expect(pose().x, '主角站在起点上').toBeCloseTo(START.x, 6);
      expect(pose().y, '主角站在起点上').toBeCloseTo(START.y, 6);

      // 逐帧推进由 SceneRuntime.onTick 驱动、没有别的公开入口；单测里按同样的帧长直接调用它
      const step = (dtMs: number): void => (sim as unknown as { tick(dtMs: number): void }).tick(dtMs);

      const arrivals: Array<{ frame: number } & Pt> = [];
      let frame = 0;
      expect(sim.walkPlayerToPoint(TARGET, TARGET.x, () => arrivals.push({ frame, ...pose() })), '这一程要真的分派出去').toBe('walking');

      const intrusions: Array<{ frame: number } & Pt> = [];
      for (; frame < MAX_FRAMES; frame++) {
        step(FRAME_MS);
        if (insideTable(pose())) intrusions.push({ frame: frame + 1, ...pose() });
        if (!sim.getPlayerWalkStatus().walking) break;
      }
      const end = pose();
      const moved = Math.hypot(end.x - START.x, end.y - START.y);

      expect(moved, `主角要真的朝餐桌走过去，而不是原地不动：${show(START)} → ${show(end)}`).toBeGreaterThanOrEqual(10);
      expect(
        intrusions,
        `主角的脚点不能落进餐桌的落地范围（${RANGE}）；第一次是第 ${intrusions[0]?.frame} 帧 ${intrusions[0] ? show(intrusions[0]) : ''}`,
      ).toEqual([]);
      expect(arrivals.filter(insideTable).map(show), `到达回调不能在餐桌里面触发（${RANGE}）`).toEqual([]);
      // 停下来时人还在餐桌外面：被挡在桌腿外侧，而不是穿过去站在桌子另一侧
      expect(insideTable(end), `停下时主角在餐桌外面：${show(end)}`).toBe(false);
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });
});
