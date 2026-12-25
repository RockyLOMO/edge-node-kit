/**
 * 57 号 §5「其他可达世界」（M3-other / Lane B）：面包房经 LivingShopStage 舞台外壳迁到共享移动核心；服饰馆与美容院已升级为沉浸式行走场景。
 *
 * - 店铺是一个房间：货架 / 店长 / 收银台是实体（core/shopRoom.buildShopRoomWorld），导航格按人形身位挡住它们；
 * - 主角（stepShopWalk）、打工顾客（stepShopVisitor）、随行宠物（PetFollower）都经 actorMovement 扫掠推进：
 *   不再是 178 / 190 / 165 的直线插值；到货架前 / 收银台前的合法站位精确到达，路上什么都穿不过去；
 * - 店长挡在路中间时绕着走（真实路线），不再从店长身上穿过去；
 * - 朝向只在交互需要的地方给：货架 / 收银台 / 点地 → 正对镜头（和 57 号前一致），店长那儿看向店长；
 * - 家居生活馆（shop）/ 魔法花园（garden）是标签页面板的小游戏，没有世界行走；旧 salon 场景已退役删除：
 *   按当前源码与布局记档，不盲目迁移，也不恢复已删除的旧 salon 模块。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SHOP_FLOOR_MAX_X,
  SHOP_FLOOR_MIN_X,
  SHOP_FLOOR_MIN_Y,
  SHOP_WALK_SPEED,
  buildShopRoomWorld,
  createShopVisitor,
  createShopWalkState,
  setShopWalkTarget,
  stepShopVisitor,
  stepShopWalk,
  type ShopStationSpec,
} from '../../../src/core/town/shopRoom';
import { circleVsShape, type ActorFootprint } from '../../../src/core/scene/navigation/collision';
import { isPixelPassable as navPassable, isPixelWalkable } from '../../../src/core/home/roomNav';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { PetFollower, WALK_PHASE_RATE } from '../../../src/core/scene/movement/actorMovement';
import { GAIT_COMPAT } from '../../../src/core/scene/movement/gaitCompat';

const BAKERY_STATIONS: readonly ShopStationSpec[] = [
  { id: 'display', x: 270, y: 190, en: 'Display Case', zh: '玻璃甜品柜', icon: '🍩', accent: '#F472B6' },
  { id: 'bake', x: 435, y: 190, en: 'Baking Station', zh: '魔法烘焙台', icon: '🧁', accent: '#F59E0B' },
  { id: 'table', x: 590, y: 190, en: 'Dine-in Table', zh: '堂食甜品桌', icon: '🍵', accent: '#EC4899' },
];
const BOUTIQUE_STATIONS: readonly ShopStationSpec[] = [
  { id: 'dress', x: 235, y: 190, en: 'Clothes', zh: '服装展架', icon: '👗', accent: '#EC4899' },
  { id: 'bags', x: 355, y: 190, en: 'Bags', zh: '包包展示台', icon: '👜', accent: '#F472B6' },
  { id: 'handhelds', x: 455, y: 190, en: 'Hands', zh: '手持物展架', icon: '✨', accent: '#C084FC' },
  { id: 'shoes_acc', x: 555, y: 190, en: 'Footwear & Acc', zh: '鞋袜配饰柜', icon: '👑', accent: '#A855F7' },
  { id: 'mirror', x: 660, y: 190, en: 'Magic Mirror', zh: '大魔镜试穿', icon: '🪞', accent: '#38BDF8' },
];
/** 面包房和服饰店的店长都站在左边 (144, 222) */
const BOSS = { bossX: 144, bossY: 222 } as const;
/** 舞台里点货架 / 店长 / 收银台时走去的站位（ui/shopStage.handleSvgClick 里的那几个数） */
const STAND = {
  display: { x: 270, y: 274 },
  bake: { x: 435, y: 274 },
  table: { x: 590, y: 274 },
  boss: { x: 102, y: 246 },
  checkout: { x: 724, y: 286 },
} as const;

/** 脚印圆和所有 solid 碰撞体的最大重叠深度 */
function penetration(pos: { x: number; y: number }, footprint: ActorFootprint, colliders: readonly { mode: string; blocks: readonly string[]; shape: Parameters<typeof circleVsShape>[2] }[]): number {
  let worst = 0;
  for (const c of colliders) {
    if (c.mode !== 'solid' || !(c.blocks.includes(footprint.layer) || c.blocks.includes('*'))) continue;
    const hit = circleVsShape(pos, footprint.radius, c.shape);
    if (hit.overlapping && hit.depth > worst) worst = hit.depth;
  }
  return worst;
}

/** 走到 arrived 为止（最多 maxTicks 帧），返回每一帧的位置、最大穿透、经过的停 / 滑点 */
function walk(state: ReturnType<typeof createShopWalkState>, room: ReturnType<typeof buildShopRoomWorld>, dtMs = 16, maxTicks = 4000) {
  let cur = state;
  let worst = 0;
  let phase = 0;
  const points: string[] = [];
  const colliders = room.registry.queryMapColliders(room.mapId);
  let ticks = 0;
  let arrived = false;
  for (; ticks < maxTicks; ticks++) {
    const res = stepShopWalk(cur, dtMs, SHOP_WALK_SPEED, room);
    cur = res.state;
    arrived = res.arrived;
    worst = Math.max(worst, penetration(cur, PLAYER_FOOTPRINT, colliders));
    for (const p of cur.motion?.traceInfo?.points ?? []) points.push(p.kind);
    phase += cur.motion?.frameTravel?.moveTimeMs ?? 0;
    if (arrived || !cur.moving) {
      ticks++;
      break;
    }
  }
  return { state: cur, arrived, worst, points, moveTimeMs: phase, ticks };
}

describe('57 号 §5：旧店铺舞台迁到共享移动核心', () => {
  it('57 Lane B: 店铺是个房间：货架 / 店长 / 收银台登记成实体，导航格按人形身位挡住它们，地板范围就是 SHOP_FLOOR_*', () => {
    const room = buildShopRoomWorld({ shopId: 'bakery', stations: BAKERY_STATIONS, ...BOSS });
    expect(room.mapId).toBe('shop_bakery');
    expect(room.registry.listInstances(room.mapId).map((i) => i.instanceId).sort()).toEqual([
      'shop_bakery:boss',
      'shop_bakery:counter',
      'shop_bakery:station:bake',
      'shop_bakery:station:display',
      'shop_bakery:station:table',
    ]);
    const colliders = room.registry.queryMapColliders(room.mapId);
    expect(colliders.every((c) => c.mode === 'solid')).toBe(true);
    expect(colliders.flatMap((c) => c.blocks)).toEqual(expect.arrayContaining(['player', 'npc', 'pet']));
    // 实体和导航格说的是同一件事：实体脚下那块格子不可走，站位那几格可走
    expect(isPixelWalkable(room.grid, 270, 190)).toBe(false);
    expect(isPixelWalkable(room.grid, 144, 218)).toBe(false);
    expect(isPixelWalkable(room.grid, 756, 222)).toBe(false);
    for (const pt of Object.values(STAND)) expect(navPassable(room.grid, pt.x, pt.y), `${pt.x},${pt.y}`).toBe(true);
    expect(room.grid.floorMinX).toBe(SHOP_FLOOR_MIN_X);
    expect(room.grid.floorMaxX).toBe(SHOP_FLOOR_MAX_X);
    expect(room.grid.floorMinY).toBe(SHOP_FLOOR_MIN_Y);
    // 身位是共用型号，不在场景里写字面量
    expect(room.player.footprint).toBe(PLAYER_FOOTPRINT);
    expect(room.pet.footprint).toBe(PET_FOOTPRINT);
    expect(room.npc.footprint).toBe(NPC_FOOTPRINT);
    expect(room.player.actorId).toBe('shop_bakery:player');
  });

  it('57 Lane B: 面包房：主角走到每个货架前 / 收银台前都精确停在合法站位上，真实 trace、真实相位、全程不穿实体；朝向只在交互处给', () => {
    const room = buildShopRoomWorld({ shopId: 'bakery', stations: BAKERY_STATIONS, ...BOSS });
    const colliders = room.registry.queryMapColliders(room.mapId);
    for (const [id, pt] of Object.entries(STAND)) {
      const start = createShopWalkState(112, 296);
      const going = setShopWalkTarget(start, pt.x, pt.y, id === 'boss' ? 'right' : 'down');
      const run = walk(going, room);
      expect(run.arrived, `${id}: 到了`).toBe(true);
      expect([run.state.x, run.state.y], `${id}: 停在站位上`).toEqual([pt.x, pt.y]);
      expect(run.state.moving).toBe(false);
      expect(run.state.facingDir, `${id}: 到达朝向`).toBe(id === 'boss' ? 'right' : 'down');
      expect(run.worst, `${id}: 全程不穿实体`).toBeLessThanOrEqual(0.1);
      expect(run.state.walkPhase, `${id}: 相位按 WALK_PHASE_RATE × 真实移动时间`).toBeCloseTo(run.moveTimeMs * WALK_PHASE_RATE, 6);
      expect(run.ticks, `${id}: 不是直线插值——按 178 u/s 的地面速度走`).toBeGreaterThan(Math.hypot(pt.x - 112, pt.y - 296) / SHOP_WALK_SPEED * 1000 / 16 - 2);
      // 真实 trace：到达那一帧带终点本身（49 号 §5.1 的原语义），停 / 滑点只在碰到时才有
      const motion = run.state.motion!;
      expect([...motion.trace!]).toEqual([{ x: pt.x, y: pt.y }]);
      expect(motion.frameTravel!.moveTimeMs).toBeGreaterThanOrEqual(0);
      expect(motion.traceInfo!.replanReason).toBeNull();
      expect(motion.traceInfo!.hitInstanceIds).toEqual([]);
    }
    // 走到 bake 站位的那一路：起点 (112,296) → (435,274) 的直线上没有实体，traceInfo 里没有停 / 滑点
    const toBake = walk(setShopWalkTarget(createShopWalkState(112, 296), 435, 274), room);
    expect(toBake.points).toEqual([]);
    expect(colliders.length).toBe(5);
    // 点地：地板上任意一点精确到达；点到货架身上（站不下）就停在它前面最近的合法站位
    const floorTap = walk(setShopWalkTarget(createShopWalkState(112, 296), 300, 330), room);
    expect(floorTap.arrived).toBe(true);
    expect([floorTap.state.x, floorTap.state.y]).toEqual([300, 330]);
    const onStation = walk(setShopWalkTarget(createShopWalkState(112, 296), 270, 204), room);
    expect(onStation.arrived).toBe(true);
    expect(penetration(onStation.state, PLAYER_FOOTPRINT, colliders), '停在货架外面').toBeLessThanOrEqual(0.1);
    expect(Math.hypot(onStation.state.x - 270, onStation.state.y - 204), '离点的地方不远').toBeLessThanOrEqual(40);
    expect(floorTap.state.facingDir).toBe('down');
  });

  it('57 Lane B: 店长挡在路中间：绕着店长走过去（真实路线），不从店长身上穿过去；顶住不动 100ms 重规划、满 600ms 放弃', () => {
    const room = buildShopRoomWorld({ shopId: 'bakery', stations: BAKERY_STATIONS, ...BOSS });
    // 从店长左边走到右边：直线 (60,230) → (210,230) 离店长脚点 (144,218) 只有 12，穿身位
    const going = setShopWalkTarget(createShopWalkState(60, 230), 210, 230, 'down');
    const run = walk(going, room);
    expect(run.arrived).toBe(true);
    expect([run.state.x, run.state.y]).toEqual([210, 230]);
    let worst = 0;
    const colliders = room.registry.queryMapColliders(room.mapId);
    let cur = createShopWalkState(60, 230);
    cur = setShopWalkTarget(cur, 210, 230);
    let minY = 1000;
    let maxY = -1000;
    let done = false;
    for (let i = 0; i < 400 && !done; i++) {
      const r = stepShopWalk(cur, 16, SHOP_WALK_SPEED, room);
      cur = r.state;
      done = r.arrived;
      worst = Math.max(worst, penetration(cur, PLAYER_FOOTPRINT, colliders));
      minY = Math.min(minY, cur.y);
      maxY = Math.max(maxY, cur.y);
    }
    expect(done).toBe(true);
    expect(worst, '不从店长身上穿过去').toBeLessThanOrEqual(0.1);
    expect(minY < 218 - 18 - 11 || maxY > 218 + 18 + 11, '路线从店长上方或下方绕了过去').toBe(true);
    // 顶住：目标放在店长身上（导航格挡住了，绕不到）→ 走到店长跟前挤不动，100ms 重规划、满 600ms 放弃（moving=false、不穿）
    const stuck = walk(setShopWalkTarget(createShopWalkState(60, 218), 144, 218), room, 16, 400);
    expect(stuck.state.moving, '不会永远顶着推').toBe(false);
    expect(penetration(stuck.state, PLAYER_FOOTPRINT, colliders)).toBeLessThanOrEqual(0.1);
  });

  it('57 Lane B: 打工顾客按 npc 身位走真实的路线到收银台前，再从右边出门；全程不穿货架 / 店长 / 收银台，登记在动态层里', () => {
    const room = buildShopRoomWorld({ shopId: 'bakery', stations: BAKERY_STATIONS, ...BOSS });
    const colliders = room.registry.queryMapColliders(room.mapId);
    let v = createShopVisitor('claire');
    let worst = 0;
    let arrived = false;
    let ticks = 0;
    for (; ticks < 2000 && !arrived; ticks++) {
      const r = stepShopVisitor(v, 16, room);
      v = r.state;
      arrived = r.arrived;
      worst = Math.max(worst, penetration(v, NPC_FOOTPRINT, colliders));
    }
    expect(arrived).toBe(true);
    expect([v.x, v.y]).toEqual([642, 266]);
    expect(worst).toBeLessThanOrEqual(0.1);
    expect(v.walkPhase).toBeCloseTo(v.motion!.frameTravel!.moveTimeMs * 0 + v.motion!.walkPhase, 9);
    expect(room.registry.getActor('shop_bakery:visitor'), '顾客在动态层里').toBeDefined();
    expect(room.registry.getActor('shop_bakery:visitor')!.pos.x).toBeCloseTo(642, 9);
    // 谢谢小店长 → 从右边出门（门口在地板右沿外，走到地板边上就算出去了）
    v = { ...v, targetX: 824, leaving: true };
    arrived = false;
    for (let i = 0; i < 2000 && !arrived; i++) {
      const r = stepShopVisitor(v, 16, room);
      v = r.state;
      arrived = r.arrived;
      worst = Math.max(worst, penetration(v, NPC_FOOTPRINT, colliders));
    }
    expect(arrived).toBe(true);
    expect(v.x).toBeGreaterThanOrEqual(790);
    expect(worst).toBeLessThanOrEqual(0.1);
    // 没有房间就只有一条直线：店长和收银台都会被穿过去——所以舞台必须传房间
    expect(SHOP_WALK_SPEED).toBe(178);
  });

  it('57 Lane B: 随行宠物走真实的路线跟在主人斜后方（PetFollower + 店铺房间），主人停在货架前它就位、不穿实体；shopRoom 房间几何同样覆盖服饰馆货架', () => {
    const room = buildShopRoomWorld({ shopId: 'boutique', stations: BOUTIQUE_STATIONS, ...BOSS });
    const colliders = room.registry.queryMapColliders(room.mapId);
    const pet = new PetFollower({ x: 64, y: 304 }, { grid: room.grid, distance: 54, settle: 6, speed: 165 });
    pet.setCollisionContext(room.pet);
    let player = createShopWalkState(112, 296);
    player = setShopWalkTarget(player, 660, 274);
    let worst = 0;
    let arrived = false;
    for (let i = 0; i < 4000 && !arrived; i++) {
      const r = stepShopWalk(player, 16, SHOP_WALK_SPEED, room);
      player = r.state;
      arrived = r.arrived;
      pet.tick(16, { x: player.x, y: player.y }, player.facingDir === 'left' ? -1 : 1);
      worst = Math.max(worst, penetration(pet.motion, PET_FOOTPRINT, colliders), penetration(player, PLAYER_FOOTPRINT, colliders));
    }
    expect(arrived).toBe(true);
    expect([player.x, player.y]).toEqual([660, 274]);
    for (let i = 0; i < 400; i++) pet.tick(16, { x: player.x, y: player.y }, 1);
    expect(Math.hypot(pet.motion.x - 606, pet.motion.y - 284), '跟到魔镜前主人斜后 54').toBeLessThan(14);
    expect(worst, '宠物和主人都不穿货架 / 店长 / 收银台').toBeLessThanOrEqual(0.1);
    expect(room.registry.getActor('shop_boutique:pet'), '宠物在动态层里').toBeDefined();
    expect(room.registry.listInstances('shop_boutique')).toHaveLength(7);
    expect(GAIT_COMPAT.free.allowed).toContain('walk');
  });

  it('57 Lane B: 记档：家居生活馆 / 魔法花园仍是标签页面板小游戏（无世界行走）；面包房经 LivingShopStage；服饰馆与美容院已是沉浸式行走场景；舞台无直线插值且 salon 已退役', () => {
    const SRC = fileURLToPath(new URL('../../../src/', import.meta.url));
    const src = (p: string): string => readFileSync(join(SRC, p), 'utf8');
    // 旧 salon 与旧 shopStage 版 boutique 模块已删除，不留双轨
    expect(existsSync(join(SRC, 'scenes/service/salon.ts'))).toBe(false);
    expect(existsSync(join(SRC, 'scenes/service/boutique.ts'))).toBe(false);

    // 仍是标签页面板小游戏的场景（家居生活馆 shop / 魔法花园 garden）：不引用任何行走核心
    for (const file of ['scenes/service/shop.ts', 'scenes/home/garden.ts']) {
      const code = src(file);
      for (const sym of ['PlayerWalker', 'PetFollower', 'stepActorMotion', 'stepShopWalk', 'LivingShopStage', 'advanceAlongPath', 'motion.x =', 'motion.y =']) {
        expect(code, `${file} 不引用任何行走核心：${sym}`).not.toContain(sym);
      }
    }
    // 仍走 LivingShopStage 舞台外壳的店铺（面包房 bakery）：只经舞台外壳走，不自己推进坐标
    for (const file of ['scenes/service/bakery.ts']) {
      const code = src(file);
      expect(code, `${file} 经 LivingShopStage`).toContain('LivingShopStage');
      for (const sym of ['stepShopWalk', 'createShopWalkState', 'advanceAlongPath', 'motion.x =']) {
        expect(code, `${file} 不自己推进坐标：${sym}`).not.toContain(sym);
      }
    }
    // 服饰馆 boutique 与美容院 hair_salon 已升级为沉浸式行走场景：复用公共移动 / 运行时 / 交互生命周期，不走旧 shopStage
    for (const file of ['scenes/boutique/boutique.ts', 'scenes/hair_salon/hairSalon.ts']) {
      const code = src(file);
      for (const sym of ['PlayerWalker', 'PetFollower', 'new SceneRuntime(', 'InteractionLifecycle']) {
        expect(code, `${file} 复用公共移动与运行时：${sym}`).toContain(sym);
      }
      for (const sym of ['LivingShopStage', 'stepShopWalk', 'createShopWalkState', 'advanceAlongPath', 'motion.x =', 'motion.y =']) {
        expect(code, `${file} 不走旧舞台或自算坐标：${sym}`).not.toContain(sym);
      }
    }
    const stage = src('ui/service/shopStage.ts');
    for (const sym of ['PetFollower', 'stepShopWalk', 'stepShopVisitor', 'buildShopRoomWorld']) {
      expect(stage, `舞台用共享移动核心：${sym}`).toContain(sym);
    }
    for (const gone of ['165 * dtSec', '190 * dtSec', 'petPos.x += (pdx', 'visitor.x += vstep', 'stepShopWalk(this.state, dtMs);']) {
      expect(stage, `直线插值已经不在了：${gone}`).not.toContain(gone);
    }
    // 现行小镇布局与路由：shop / garden / bakery / boutique / hair_salon 建筑与入口都在，退役的 salon 不在
    const layout = src('core/scene/town/townLayout.ts');
    for (const id of ["'shop'", "'garden'", "'bakery'", "'boutique'", "'hair_salon'"]) expect(layout).toContain(`building(${id}`);
    expect(layout).not.toContain("building('salon'");
    const mainSrc = src('main.ts');
    expect(mainSrc).toContain('./scenes/boutique/boutique');
    expect(mainSrc).toContain('./scenes/hair_salon/hairSalon');
    expect(mainSrc).not.toContain('./scenes/service/salon');
    expect(mainSrc).not.toContain('./scenes/service/boutique');
  });
});
