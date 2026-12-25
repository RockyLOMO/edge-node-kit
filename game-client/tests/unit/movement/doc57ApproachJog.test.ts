/**
 * 57 号用户反馈：远距离点物品时主角总是一路走过去，不会自动跑近。
 *
 * 走 ⇄ 跑的规则：点地面超过 220 世界单位自动小跑（49 号的 220 契约，保持不变）；点物品 / 人物接近的那一程不一样，
 * 室内跨区点物品往往更远，阈值是 160——超过 160 先跑近，剩余路径降到 80 以下再切回步行，走到对象跟前才到达。
 * 修复前 walkToPoint 和点地面共用同一个 220 阈值，160–220 之间的物品永远只能走过去。
 *
 * 只用公共移动核心（PlayerWalker + build2DNavGrid + MoveSession）、假时钟和一片空地量真实位移，
 * 只用到任务基线就有的模块；修复与否的差别只在主角真实的走 / 跑上。
 */
import { describe, expect, it } from 'vitest';
import { build2DNavGrid, type NavGrid } from '../../../src/core/home/roomNav';
import { PlayerWalker } from '../../../src/core/scene/movement/actorMovement';
import { MoveSession } from '../../../src/core/scene/movement/movementIntent';
import { JOG_DISTANCE_THRESHOLD } from '../../../src/core/scene/navigation/spatialAnchors';

type Pt = { x: number; y: number };

const FRAME_MS = 10;
/** 点物品接近的自动小跑阈值（世界单位）；点地面的是 JOG_DISTANCE_THRESHOLD = 220 */
const APPROACH_JOG_AT = 160;
/** 走近对象时停在它跟前的站位：离对象中心 24 世界单位（公共接近候选点），所以实际走的路比点到对象的直线短 24 */
const APPROACH_STAND_OFF = 24;
const MAX_FRAMES = 800;

const ground: NavGrid = build2DNavGrid({ originX: 0, originY: 0, cols: 40, rows: 20, cellSize: 20, defaultWalkable: true, blockedRects: [] });

/** 带假时钟的主角：每走一帧时钟先前进 FRAME_MS 毫秒（这一帧里读到的是帧首的时间，和真实场景一样） */
function hero(start: Pt) {
  let now = 1000;
  const session = new MoveSession(() => now);
  const walker = new PlayerWalker(start, { grid: ground, session });
  const tick = (): void => {
    now += FRAME_MS;
    walker.tick(FRAME_MS);
  };
  /** 一直走到停下；返回这一程里有没有跑过、有没有在到达前切回步行 */
  const finish = (): { jogged: boolean; walkedBeforeArrival: boolean } => {
    let jogged = walker.jogging;
    let walkedBeforeArrival = false;
    for (let frames = 0; walker.walking && frames < MAX_FRAMES; frames++) {
      tick();
      if (walker.jogging) jogged = true;
      else if (walker.walking) walkedBeforeArrival = true;
    }
    return { jogged, walkedBeforeArrival };
  };
  return { walker, tick, finish };
}

describe('57 用户反馈：走近对象的自动小跑', () => {
  it('57 用户反馈：远距离点物品自动跑近再走，而地面单击保持 220 契约', () => {
    const start: Pt = { x: 100, y: 200 };
    // 同一个点，离主角 200 世界单位：在 160 和 220 之间——点物品该跑，点地面照常走
    const target: Pt = { x: start.x + 200, y: start.y };
    const distance = target.x - start.x;
    expect(JOG_DISTANCE_THRESHOLD).toBe(220);
    expect(distance - APPROACH_STAND_OFF).toBeGreaterThan(APPROACH_JOG_AT);
    expect(distance).toBeLessThan(JOG_DISTANCE_THRESHOLD);

    // 点物品（walkToPoint）：起步就是小跑
    const approach = hero(start);
    let arrivals = 0;
    expect(approach.walker.walkToPoint(target, target.x, () => void (arrivals += 1))).toBe('walking');
    expect(approach.walker.jogging, `点 ${distance} 单位外的物品：要走的路超过 ${APPROACH_JOG_AT}，就该跑起来`).toBe(true);
    // 跑近之后切回步行，最后一程是走到对象跟前的；到达回调只触发一次
    const approachTrip = approach.finish();
    expect(approach.walker.walking, '走完了这一程').toBe(false);
    expect(approachTrip.walkedBeforeArrival, '剩余路径降到 80 以下以后改走，不是跑到对象跟前急停').toBe(true);
    expect(arrivals, '到达回调只触发一次').toBe(1);
    const standOff = target.x - approach.walker.pos.x;
    expect(standOff, `停在对象跟前（离它不超过 ${APPROACH_STAND_OFF}），没有走过去`).toBeGreaterThanOrEqual(0);
    expect(standOff, `停在对象跟前（离它不超过 ${APPROACH_STAND_OFF}），没有远远停住`).toBeLessThanOrEqual(APPROACH_STAND_OFF + 1);
    expect(approach.walker.pos.y).toBeCloseTo(target.y, 5);

    // 地面单击（moveTo）：同样的 200 单位，全程步行，精确走到点的那一点
    const tap = hero(start);
    expect(tap.walker.moveTo(target)).toBe('walking');
    expect(tap.walker.jogging, `点 ${distance} 单位外的地面：没到 ${JOG_DISTANCE_THRESHOLD}，照常走`).toBe(false);
    const tapTrip = tap.finish();
    expect(tap.walker.walking, '走完了这一程').toBe(false);
    expect(tapTrip.jogged, '地面单击全程不跑').toBe(false);
    expect(tap.walker.pos.x).toBeCloseTo(target.x, 5);
    expect(tap.walker.pos.y).toBeCloseTo(target.y, 5);

    // 220 契约的另一端没有变：地面超过 220 照常自动小跑
    const far = hero(start);
    far.walker.moveTo({ x: start.x + JOG_DISTANCE_THRESHOLD + 20, y: start.y });
    expect(far.walker.jogging, `地面超过 ${JOG_DISTANCE_THRESHOLD}：照常自动小跑`).toBe(true);
  });
});
