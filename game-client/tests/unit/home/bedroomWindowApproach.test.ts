import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BEDROOM_WINDOW,
  BEDROOM_WINDOW_CENTER,
  HOME_MAX_COL,
  HOME_MIN_COL,
  LIVING_WINDOW,
  LIVING_WINDOW_CENTER,
  WINDOW_W,
  WINDOW_X,
  canPlace,
  homeWindowFrame,
  neighborStandAnchors,
  windowApproachAnchors,
  windowBubbleAnchor,
} from '../../../src/core/home/room';
import { resolveHomeApproachStands } from '../../../src/core/home/homeStarterLayout';
import { BUILT_IN_HOME_OBJECT_MAP } from '../../../src/core/home/homeObjects';
import type { Vec2 } from '../../../src/core/home/roomNav';
import { buildApproachCandidates, DEFAULT_APPROACH_TOLERANCE } from '../../../src/core/scene/navigation/spatialAnchors';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { isZoneCurtainsOpen } from '../../../src/activities/bedroom/lighting';
import { roomOf } from '../../../src/core/rules';
import { SceneScope } from '../../../src/ui/scope';
import { validateSaveBundle } from '../../../../shared/save/save-schema';
import { apply, freshSave, loadContent } from '../../helpers';
import { validationFixture } from '../helpers/validation';

const content = loadContent();

describe('卧室窗帘 / 窗户天气 / 气泡锚点与窗框同源', () => {
  it('窗框、气泡锚点与渲染 SVG 共用同一份窗框矩形，客厅窗保持原值', () => {
    expect(homeWindowFrame('bedroom')).toBe(BEDROOM_WINDOW);
    expect(homeWindowFrame('living')).toBe(LIVING_WINDOW);
    expect(BEDROOM_WINDOW).toEqual({ x: -278, y: 26, w: 74, h: 56 });
    expect(BEDROOM_WINDOW_CENTER).toBe(BEDROOM_WINDOW.x + BEDROOM_WINDOW.w / 2);
    expect(LIVING_WINDOW_CENTER).toBe(LIVING_WINDOW.x + LIVING_WINDOW.w / 2);

    const bedBubble = windowBubbleAnchor('bedroom');
    const livingBubble = windowBubbleAnchor('living');
    expect(bedBubble).toEqual({ x: BEDROOM_WINDOW_CENTER, y: BEDROOM_WINDOW.y + BEDROOM_WINDOW.h + 10 });
    expect(livingBubble).toEqual({ x: LIVING_WINDOW_CENTER, y: LIVING_WINDOW.y + LIVING_WINDOW.h + 10 });

    const save = freshSave(content, 'c_win_src');
    const room = roomOf(save, 'home');
    const svg = renderRoomSVG(content, room, { liveSim: true, mode: 'play' });
    expect(svg).toContain(
      `<rect class="room-window-glass" data-window-glass="bedroom" x="${BEDROOM_WINDOW.x}" y="${BEDROOM_WINDOW.y}" width="${BEDROOM_WINDOW.w}" height="${BEDROOM_WINDOW.h}"`,
    );
    expect(svg).toContain(
      `<rect class="room-window-glass" data-window-glass="living" x="${LIVING_WINDOW.x}" y="${LIVING_WINDOW.y}" width="${LIVING_WINDOW.w}" height="${LIVING_WINDOW.h}"`,
    );
    expect(svg).toContain('data-curtains="bedroom" data-open="true"');
    expect(svg).toContain('data-curtains="1" data-open="true"');
  });

  it('挂画禁压卧室窗的格位由 BEDROOM_WINDOW 派生，客厅窗格与既有摆放规则不变', () => {
    const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
    const painting = content.furniture.get('painting')!;
    // 卧室窗 x=-278..-204 → 列 [-7, -5)： painting 宽 2，-8、-7、-6 起摆都会盖住窗，-9 与 -5 起摆不盖窗
    expect(canPlace(content.furniture, [], painting, -8, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], painting, -7, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], painting, -6, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], painting, -9, -2, 0, undefined, bounds)).toBe(true);
    expect(canPlace(content.furniture, [], painting, -5, -2, 0, undefined, bounds)).toBe(true);
    // 客厅窗仍按 WINDOW_X / WINDOW_W（[4, 6)）禁摆，未随 LIVING_WINDOW 边框外扩改动
    expect(WINDOW_X).toBe(4);
    expect(WINDOW_W).toBe(2);
    expect(canPlace(content.furniture, [], painting, WINDOW_X - 1, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], painting, WINDOW_X, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], painting, WINDOW_X + WINDOW_W - 1, -2, 0, undefined, bounds)).toBe(false);
    expect(canPlace(content.furniture, [], painting, WINDOW_X + WINDOW_W, -2, 0, undefined, bounds)).toBe(true);
  });

  it('窗帘与台灯仍按原 zoneStates 字段与 setZoneState 契约独立提交并通过存档校验', () => {
    const save = freshSave(content, 'c_win_save');
    apply(save, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { curtainsOpen: false, curtainRatio: 0 } }, content);
    apply(save, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true } }, content);
    const room = roomOf(save, 'home');
    expect(room.zoneStates?.bedroom).toMatchObject({ curtainsOpen: false, curtainRatio: 0, lightOn: true });
    expect(room.zoneStates?.living?.curtainsOpen).not.toBe(false);
    const svg = renderRoomSVG(content, room, { liveSim: true, mode: 'play' });
    expect(svg).toContain('data-curtains="bedroom" data-open="false"');
    expect(svg).toContain('data-curtains="1" data-open="true"');
    expect(validateSaveBundle(validationFixture(save)).ok).toBe(true);
  });
});

describe('卧室窗帘与台灯在真实实体几何 / 导航细格下走近后提交（非瞬移、不隔床穿模）', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubDom(): void {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
  }

  function makeSim(start: Vec2) {
    const save = freshSave(content, 'c_win_sim');
    const room = roomOf(save, 'home');
    const scope = new SceneScope();
    const unreachable: Vec2[] = [];
    const sim = new RoomSimulation(
      scope,
      content.furniture,
      room.furniture,
      true, // 小伙伴休眠，专测主角对静态家具 / 内建设施的真实接近与碰撞
      {
        onBubble: () => undefined,
        onBubblePop: () => undefined,
        onBallKick: () => undefined,
        onUnreachable: (pt) => unreachable.push({ x: pt.x, y: pt.y }),
      },
      true,
      { point: start, petPoint: { x: 500, y: 340 }, facing: 'up', zoneId: 'bedroom' },
    );
    return { sim, scope, save, unreachable };
  }

  function walkAndTick(sim: RoomSimulation, stand: Vec2, faceX: number, alternates: readonly Vec2[]): { arrived: number; frames: number } {
    let arrived = 0;
    const status = sim.walkPlayerToPoint(stand, faceX, () => { arrived += 1; }, { alternates });
    expect(['walking', 'already_in_range']).toContain(status);
    let frames = 0;
    const step = sim as unknown as { tick(dtMs: number): void };
    for (; frames < 900 && sim.getPlayerWalkStatus().walking; frames++) step.tick(16);
    return { arrived, frames };
  }

  it('满箱拒绝后从玩具箱旁点卧室窗帘：走近窗前合法站位（一级膨胀格可达、不压床和镜子）再开关', () => {
    stubDom();
    // H11 满箱提示关闭后、点击窗帘前的角色脚点（iPad 触控实测）。
    const { sim, scope, save, unreachable } = makeSim({ x: -319.2, y: 341.6 });
    try {
      const resolved = resolveHomeApproachStands(
        sim.entityGeometry,
        sim.entityNavGrid,
        windowApproachAnchors('bedroom'),
        sim.getPlayerPose(),
      );
      expect(sim.entityNavGrid.gridFor(sim.getPlayerPose(), resolved.stand)).toBe(sim.entityNavGrid.inflated);
      expect(Math.abs(resolved.stand.x - BEDROOM_WINDOW_CENTER)).toBeLessThanOrEqual(BEDROOM_WINDOW.w);
      expect(resolved.stand.y).toBeGreaterThan(BEDROOM_WINDOW.y + BEDROOM_WINDOW.h);
      expect(resolved.stand.y).toBeLessThan(208); // 床碰撞体顶边之上，不站进床占地

      const win = homeWindowFrame('bedroom');
      const walk = walkAndTick(sim, resolved.stand, win.x + win.w / 2, resolved.alternates);
      expect(walk.frames).toBeLessThan(900);
      expect(walk.arrived).toBe(1);
      expect(unreachable).toEqual([]);
      const end = sim.getPlayerPose();
      const colliders = sim.entityGeometry.queryMapColliders('home', undefined, { includeDynamicObstacles: false });
      expect(canOccupy(end, PLAYER_FOOTPRINT, colliders)).toBe(true);
      // 接近管线会选择最近可达的候选站位，实际脚点须在其中一个合法站位旁。
      const targets = [resolved.stand, ...resolved.alternates].flatMap(pt =>
        buildApproachCandidates(pt, sim.entityNavGrid.inflated));
      expect(Math.min(...targets.map(pt => Math.hypot(end.x - pt.x, end.y - pt.y))), JSON.stringify(end)).toBeLessThanOrEqual(DEFAULT_APPROACH_TOLERANCE);
      expect(Math.abs(end.x - BEDROOM_WINDOW_CENTER)).toBeLessThanOrEqual(BEDROOM_WINDOW.w);
      expect(end.y).toBeLessThan(208);
      expect(Math.hypot(end.x - (-121), end.y - 172)).toBeGreaterThan(30);

      // 到达后按原 setZoneState 提交：卧室关上、客厅仍开
      apply(save, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { curtainsOpen: false, curtainRatio: 0 } }, content);
      expect(isZoneCurtainsOpen(roomOf(save, 'home'), 'bedroom')).toBe(false);
      expect(isZoneCurtainsOpen(roomOf(save, 'home'), 'living')).toBe(true);

      // 同一管线接窗玻璃天气：从窗前位置换备选站位仍能走近到达（不提交假到达）
      const fromStand = sim.getPlayerPose();
      const weatherStands = resolveHomeApproachStands(
        sim.entityGeometry,
        sim.entityNavGrid,
        windowApproachAnchors('bedroom').slice().reverse(),
        fromStand,
      );
      const weatherWalk = walkAndTick(sim, weatherStands.stand, win.x + win.w / 2, weatherStands.alternates);
      expect(weatherWalk.arrived).toBe(1);
      expect(unreachable).toEqual([]);

      // 台灯：从窗前走到床头柜注册表接近锚点的合法近邻站位再开灯，灯气泡与床头灯同源、状态独立
      const lampObj = BUILT_IN_HOME_OBJECT_MAP.get('bedroom_nightstand')!;
      const lampStands = resolveHomeApproachStands(
        sim.entityGeometry,
        sim.entityNavGrid,
        neighborStandAnchors({ x: lampObj.standX, y: lampObj.standY }),
        sim.getPlayerPose(),
      );
      expect(sim.entityNavGrid.gridFor(sim.getPlayerPose(), lampStands.stand)).toBe(sim.entityNavGrid.inflated);
      expect(Math.hypot(lampStands.stand.x - lampObj.standX, lampStands.stand.y - lampObj.standY)).toBeLessThanOrEqual(40);
      const lampWalk = walkAndTick(sim, lampStands.stand, lampObj.x, lampStands.alternates);
      expect(lampWalk.arrived).toBe(1);
      expect(unreachable).toEqual([]);
      expect(canOccupy(sim.getPlayerPose(), PLAYER_FOOTPRINT, colliders)).toBe(true);
      apply(save, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true } }, content);
      expect(roomOf(save, 'home').zoneStates?.bedroom).toMatchObject({ curtainsOpen: false, lightOn: true });
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });

  it('客厅窗帘从卧室窗前走回客厅窗旁合法站位可达，且只改客厅窗帘', () => {
    stubDom();
    const { sim, scope, save, unreachable } = makeSim({ x: -241, y: 147.2 });
    try {
      const livingWin = homeWindowFrame('living');
      const resolved = resolveHomeApproachStands(
        sim.entityGeometry,
        sim.entityNavGrid,
        windowApproachAnchors('living'),
        sim.getPlayerPose(),
      );
      expect(Math.abs(resolved.stand.x - livingWin.x - livingWin.w / 2)).toBeLessThanOrEqual(livingWin.w);
      const walk = walkAndTick(sim, resolved.stand, livingWin.x + livingWin.w / 2, resolved.alternates);
      expect(walk.frames).toBeLessThan(900);
      expect(walk.arrived).toBe(1);
      expect(unreachable).toEqual([]);
      const colliders = sim.entityGeometry.queryMapColliders('home', undefined, { includeDynamicObstacles: false });
      expect(canOccupy(sim.getPlayerPose(), PLAYER_FOOTPRINT, colliders)).toBe(true);

      apply(save, { type: 'setZoneState', room: 'home', zone: 'living', patch: { curtainsOpen: false, curtainRatio: 0 } }, content);
      expect(isZoneCurtainsOpen(roomOf(save, 'home'), 'living')).toBe(false);
      expect(isZoneCurtainsOpen(roomOf(save, 'home'), 'bedroom')).toBe(true);
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });
});
