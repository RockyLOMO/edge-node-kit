/** 正式人物位移、步频、支撑足与脚印联动。 */
import { PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { describe, expect, it, vi } from 'vitest';
import { createSceneOpacityPulse, type SceneEffectClock } from '../../../src/ui/motion/workbenchMotion';
import { SceneScope } from '../../../src/ui/scope';
import { createVisibleTimedState } from '../../../src/ui/scene/service/serviceEvents';
import { VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { FakeSvgEl } from '../../fakeSvg';
import { ActorMotionController, human } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { GAIT_SPECS, type GaitSpec } from '../../../src/core/scene/movement/gait';
import { HUMAN_GAIT3D_SPECS, reachableHumanStride, solveHumanGait3D } from '../../../src/core/scene/movement/humanGait3d';
import type { MotionContactEvent } from '../../../src/core/scene/movement/footsteps';
import { WORLD_HUMAN_FRAME } from '../../../src/core/scene/actor/indoorActorProfile';
import { perspectiveGroundDistance, DEFAULT_HUMAN_RUN_SCALE, runScaleOf } from '../../../src/core/scene/movement/biomechanics';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { build2DNavGrid, type Vec2 } from '../../../src/core/home/roomNav';

const worldStep = reachableHumanStride('walk', HUMAN_GAIT3D_SPECS.walk, .265);
const DT_MS = 1000 / 60;
/** 174 帧 = 2.9 s：落脚事件不压在帧末边界上，同时走、跑都落下足够多个完整步态周期 */
const FRAMES = 174;

function unit(dx: number, dy: number): Vec2 {
  const len = Math.hypot(dx, dy);
  return { x: dx / len, y: dy / len };
}

function makeGrid() {
  return build2DNavGrid({
    originX: 0,
    originY: 0,
    cols: 120,
    rows: 120,
    cellSize: 20,
    defaultWalkable: true,
    blockedRects: [],
  });
}

function simulate(gait: 'walk' | 'run', dir: Vec2, frames = FRAMES) {
  const grid = makeGrid();
  const start = { x: 1200, y: 1200 };
  const motion = createActorMotion(start);
  motion.jogging = gait === 'run';
  motion.path = [{ x: start.x + dir.x * 6000, y: start.y + dir.y * 6000 }];
  const controller = new ActorMotionController();
  const lastContact = new Map<string, MotionContactEvent>();
  const observed = new Set<number>();
  let contactCount = 0;
  const base = {
    key: 'player',
    kind: 'human_shoe' as const,
    surface: 'home_wood' as const,
    visible: true,
    perspective25d: false,
    runScale: DEFAULT_HUMAN_RUN_SCALE,
  };
  controller.advance({ ...base, moving: true, gait, x: motion.x, y: motion.y }, 0);
  for (let frame = 1; frame <= frames; frame++) {
    stepActorMotion(motion, DT_MS, {
      grid, perspective25d:false, runScale:DEFAULT_HUMAN_RUN_SCALE,
      groundSpeed: gait === 'walk' ? ACTOR_WALK_SPEED : ACTOR_JOG_SPEED,
    });
    controller.advance({ ...base, moving: true, gait, x: motion.x, y: motion.y }, frame * DT_MS, {
      onContact: (event) => {
        lastContact.set(event.limbId, event);
        contactCount++;
      },
    });
    // 实际移动后的每一帧，用控制器的方向、相位和步距求足底位置，同足上次落印应在行进方向上锁定。
    const { facing, phase, spec, blend } = controller.state;
    const { legs } = solveHumanGait3D({
      kind:gait, facing:facing!, phase, spec, blend, motionScale:1, pxPerUnit:1 / WORLD_HUMAN_FRAME.scale,
    });
    for (const leg of Object.values(legs)) {
      const contact = lastContact.get(leg.side === 'left' ? 'L' : 'R');
      if (!contact || !leg.grounded) continue;
      const along = (contact.x - motion.x) * dir.x + (contact.y - motion.y) * dir.y;
      expect(leg.sole3.w * WORLD_HUMAN_FRAME.scale).toBeCloseTo(along, 6);
      observed.add(contact.seq);
    }
  }
  expect(observed.size).toBe(contactCount);
  return { controller, contactCount, start, end: { x: motion.x, y: motion.y }, frames };
}

describe('66 号：人物方向有效步距与 2.5D 步频', () => {
  it('用真实 actorMovement 对比基线 walk 25 / run 46：同尺寸四向步频相等（消除垂直偏快），脚印与 IK 共用方向有效步距', () => {
    expect(GAIT_SPECS.walk.stride).toBe(25);
    expect(HUMAN_GAIT3D_SPECS.run.stride).toBe(46);

    const dirs: Array<{ dx: number; dy: number; axis?: 'horizontal' | 'vertical' }> = [
      { dx: 1, dy: 0, axis: 'horizontal' },
      { dx: -1, dy: 0, axis: 'horizontal' },
      { dx: 0, dy: 1, axis: 'vertical' },
      { dx: 0, dy: -1, axis: 'vertical' },
      { dx: 3, dy: 4 },
      { dx: -3, dy: 4 },
      { dx: 1, dy: 1 },
    ];
    const measured: Record<string, { rate: number; baseline: number }> = {};

    for (const gait of ['walk', 'run'] as const) {
      const stride = reachableHumanStride(gait, HUMAN_GAIT3D_SPECS[gait], .265);
      for (const d of dirs) {
        const u = unit(d.dx, d.dy);
        const sim = simulate(gait, u);
        const seconds = sim.frames / 60;
        const dx = sim.end.x - sim.start.x;
        const dy = sim.end.y - sim.start.y;
        const screen = Math.hypot(dx, dy);
        const screenSpeed = screen / seconds;

        const factor = gait === 'run' ? runScaleOf(DEFAULT_HUMAN_RUN_SCALE, u.x, u.y) : 1;
        const speed = gait === 'walk' ? ACTOR_WALK_SPEED : ACTOR_JOG_SPEED;
        expect(screenSpeed).toBeCloseTo(speed * factor, 6);
        const ground = screen;
        const effective = stride * factor;
        const { controller, contactCount } = sim;

        expect(controller.state.profile, `${gait} (${d.dx},${d.dy}) 默认人物不装自定义 profile`).toBeUndefined();
        const ikSpec: GaitSpec = controller.state.spec!;
        expect(ikSpec, `${gait} (${d.dx},${d.dy}) state.spec`).toBeDefined();
        expect(ikSpec.stride, `${gait} (${d.dx},${d.dy}) 方向有效步距`).toBeCloseTo(effective, 9);
        expect(ikSpec.stance).toBeCloseTo(HUMAN_GAIT3D_SPECS[gait].stance / factor, 9);

        const phase = controller.state.cumulativePhase!;
        expect(phase, `${gait} (${d.dx},${d.dy}) 累计相位`).toBeCloseTo(ground / (2 * effective), 6);
        const stepsPerSecond = (phase * 2) / seconds;
        expect(stepsPerSecond).toBeCloseTo(ground / effective / seconds, 6);

        expect(contactCount, `${gait} (${d.dx},${d.dy}) 落脚次数`).toBe(
          Math.floor(stepsPerSecond * seconds + 1e-9),
        );

        if (d.axis) {
          const baselinePhase = speed * seconds / (2 * HUMAN_GAIT3D_SPECS[gait].stride);
          measured[`${gait}:${d.axis}`] = { rate: phase / seconds, baseline: baselinePhase / seconds };
        }
      }
    }

    for (const gait of ['walk', 'run'] as const) {
      const stride = reachableHumanStride(gait, HUMAN_GAIT3D_SPECS[gait], .265);
      const base = HUMAN_GAIT3D_SPECS[gait].stride;
      const horizontal = measured[`${gait}:horizontal`]!;
      const vertical = measured[`${gait}:vertical`]!;
      // 小比例人物按可达支撑长度缩短步距，水平跑速增益不改变步频。
      expect(horizontal.rate).toBeGreaterThan(horizontal.baseline);
      expect(horizontal.rate / horizontal.baseline).toBeCloseTo(base / stride, 6);
      expect(vertical.rate).toBeCloseTo(horizontal.rate, 9);
      expect(vertical.rate / vertical.baseline).toBeCloseTo(base / stride, 6);
    }
  });

  it('自定义 profile、宠物与 skip 保持各自原路程与规格，不被方向有效步距覆盖', () => {
    const walkBase = {
      key: 'custom',
      kind: 'human_shoe' as const,
      surface: 'home_wood' as const,
      visible: true,
      moving: true,
      gait: 'walk' as const,
      perspective25d: true,
    };

    // 自定义 profile + 自定义 spec：引用不变，相位按自定义 profile.distance 与 2.5D 地面路程
    const customSpec = { ...GAIT_SPECS.walk, stride: 31 };
    const customProfile = human('walk', customSpec);
    const custom = new ActorMotionController();
    custom.state.spec = customSpec;
    custom.state.profile = customProfile;
    custom.advance({ ...walkBase, x: 0, y: 0 }, 0);
    custom.advance({ ...walkBase, x: 0, y: 30 }, 100);
    expect(custom.state.profile).toBe(customProfile);
    expect(custom.state.spec).toBe(customSpec);
    expect(custom.state.cumulativePhase!).toBeCloseTo(
      perspectiveGroundDistance(0, 30) / customProfile.distance,
      9,
    );

    // 只有自定义 profile（无 spec）：state.spec 仍不装，相位按自定义 profile.distance
    const profileOnly = human('walk', { ...GAIT_SPECS.walk, stride: 29 });
    const only = new ActorMotionController();
    only.state.profile = profileOnly;
    only.advance({ ...walkBase, key: 'profile-only', x: 0, y: 0 }, 0);
    only.advance({ ...walkBase, key: 'profile-only', x: 0, y: 30 }, 100);
    expect(only.state.profile).toBe(profileOnly);
    expect(only.state.spec).toBeUndefined();
    expect(only.state.cumulativePhase!).toBeCloseTo(
      perspectiveGroundDistance(0, 30) / profileOnly.distance,
      9,
    );

    // 自定义 profile + run：人形跑步原本就不加透视，仍是屏幕路程 / profile.distance
    const runProfile = human('run', { ...GAIT_SPECS.run, stride: 50 });
    const customRun = new ActorMotionController();
    customRun.state.profile = runProfile;
    customRun.advance({ ...walkBase, key: 'custom-run', gait: 'run', x: 0, y: 0 }, 0);
    customRun.advance({ ...walkBase, key: 'custom-run', gait: 'run', x: 0, y: 50 }, 100);
    expect(customRun.state.profile).toBe(runProfile);
    expect(customRun.state.spec).toBeUndefined();
    expect(customRun.state.cumulativePhase!).toBeCloseTo(50 / runProfile.distance, 9);

    // 宠物：仍按 PET_FAMILIES_V2_PROFILES 表 + 2.5D 地面路程推进，控制器不写 state.spec
    const pet = new ActorMotionController();
    const catBase = {
      key: 'cat',
      kind: 'cat' as const,
      surface: 'grass' as const,
      visible: true,
      moving: true,
      gait: 'walk' as const,
      perspective25d: true,
    };
    pet.advance({ ...catBase, x: 0, y: 0 }, 0);
    pet.advance({ ...catBase, x: 0, y: 30 }, 100);
    expect(pet.state.spec).toBeUndefined();
    expect(pet.state.cumulativePhase!).toBeCloseTo(
      perspectiveGroundDistance(0, 30) / PET_FAMILIES_V2_PROFILES.cat[0].distance,
      9,
    );

    // 跳跃：基准步距 24 与 2.5D 地面路程，不写方向 spec
    const skip = new ActorMotionController();
    const skipBase = { ...walkBase, key: 'skip', gait: 'skip' as const };
    skip.advance({ ...skipBase, x: 0, y: 0 }, 0);
    skip.advance({ ...skipBase, x: 0, y: 54 }, 100);
    expect(skip.state.spec?.stride ?? HUMAN_GAIT3D_SPECS.skip.stride).toBe(24);
    expect(skip.state.cumulativePhase!).toBeCloseTo(
      perspectiveGroundDistance(0, 54) / (2 * HUMAN_GAIT3D_SPECS.skip.stride),
      9,
    );
  });

  it('直线每帧复用同一份方向 spec/profile，首次与转向后不把已装 spec 当成外部自定义', () => {
    const input = {
      key: 'straight',
      kind: 'human_shoe' as const,
      surface: 'home_wood' as const,
      visible: true,
      moving: true,
      gait: 'walk' as const,
    };

    // 首次起步：state.spec 由控制器装好，而不是被当成外部自定义
    const c = new ActorMotionController();
    c.advance({ ...input, x: 0, y: 0 }, 0);
    expect(c.state.spec?.stride).toBeCloseTo(worldStep, 9);
    const horizontalSpecs: GaitSpec[] = [];
    for (let i = 1; i <= 30; i++) {
      c.advance({ ...input, x: i * 2, y: 0 }, i * 33);
      horizontalSpecs.push(c.state.spec!);
    }
    const firstSpec = horizontalSpecs[0]!;
    expect(firstSpec.stride).toBeCloseTo(worldStep, 9);
    horizontalSpecs.forEach((spec) => expect(spec).toBe(firstSpec)); // 直线每帧同一引用，不重建对象
    expect(c.state.profile).toBeUndefined();
    expect(c.state.epoch).toBe(1);

    // 转向垂直时步行倍率不变，继续复用同一规格。
    const verticalSpecs: GaitSpec[] = [];
    for (let i = 1; i <= 30; i++) {
      c.advance({ ...input, x: 60, y: i * 2 }, 990 + i * 33);
      verticalSpecs.push(c.state.spec!);
    }
    const verticalSpec = verticalSpecs[0]!;
    expect(verticalSpec).toBe(firstSpec);
    expect(verticalSpec.stride).toBeCloseTo(worldStep, 9);
    expect(verticalSpec.stance).toBe(GAIT_SPECS.walk.stance);
    verticalSpecs.forEach((spec) => expect(spec).toBe(verticalSpec));
    expect(c.state.epoch).toBe(1);
    expect(c.state.cumulativePhase!).toBeCloseTo(60 / (2 * worldStep) + 60 / (2 * worldStep), 9);

    // 显式外部 spec：保留原规格按 human(kind, spec) 推进；删除后控制器恢复自己装的方向规格
    const ext = new ActorMotionController();
    const extInput = { ...input, key: 'external' };
    ext.advance({ ...extInput, x: 0, y: 0 }, 0);
    const externalSpec = { ...GAIT_SPECS.walk, stride: 31 };
    ext.state.spec = externalSpec;
    ext.advance({ ...extInput, x: 0, y: 40 }, 100);
    expect(ext.state.spec).toBe(externalSpec);
    expect(ext.state.profile).toBeUndefined();
    expect(ext.state.cumulativePhase!).toBeCloseTo(40 / (2 * 31), 9);
    delete ext.state.spec;
    ext.advance({ ...extInput, x: 0, y: 80 }, 200);
    expect(ext.state.spec).toBeDefined();
    expect(ext.state.spec).not.toBe(externalSpec);
    expect(ext.state.spec!.stride).toBeCloseTo(worldStep, 9);
    expect(ext.state.cumulativePhase!).toBeCloseTo(40 / (2 * 31) + 40 / (2 * worldStep), 9);

    // 运行中设置自定义 profile：控制器摘掉自己装的 spec，不覆盖调用方 profile
    const swap = new ActorMotionController();
    const swapInput = { ...input, key: 'profile-swap' };
    swap.advance({ ...swapInput, x: 0, y: 0 }, 0);
    swap.advance({ ...swapInput, x: 10, y: 0 }, 100);
    expect(swap.state.spec).toBeDefined();
    const customProfile = human('walk', { ...GAIT_SPECS.walk, stride: 30 });
    swap.state.profile = customProfile;
    swap.advance({ ...swapInput, x: 20, y: 0 }, 200);
    expect(swap.state.profile).toBe(customProfile);
    expect(swap.state.spec).toBeUndefined();
    expect(swap.state.cumulativePhase!).toBeCloseTo(10 / (2 * worldStep) + 10 / customProfile.distance, 9);
  });

  it('跨帧转弯与同帧 trace 折线转向都保持相位连续、不重置 epoch', () => {
    for (const gait of ['walk', 'run'] as const) {
      const grid = makeGrid();
      const start = { x: 1200, y: 1200 };
      const motion = createActorMotion(start);
      motion.jogging = gait === 'run';
      const controller = new ActorMotionController();
      const base = {
        key: `turn-${gait}`,
        kind: 'human_shoe' as const,
        surface: 'home_wood' as const,
        visible: true,
        perspective25d: true,
        runScale: DEFAULT_HUMAN_RUN_SCALE,
      };
      controller.advance({ ...base, moving: true, gait, x: motion.x, y: motion.y }, 0);
      const epoch = controller.state.epoch!;
      let prevPhase = controller.state.phase;
      let unwrapped = 0;
      let maxStep = 0;
      let frame = 0;
      const feed = (): void => {
        frame += 1;
        stepActorMotion(motion, DT_MS, {
          grid,
          groundSpeed: gait === 'walk' ? ACTOR_WALK_SPEED : ACTOR_JOG_SPEED,
        });
        controller.advance({ ...base, moving: true, gait, x: motion.x, y: motion.y }, frame * DT_MS);
        const delta = controller.state.phase - prevPhase;
        const step = delta < 0 ? delta + 1 : delta;
        maxStep = Math.max(maxStep, step);
        unwrapped += step;
        prevPhase = controller.state.phase;
      };
      motion.path = [{ x: start.x + 6000, y: start.y }];
      for (let i = 0; i < 60; i++) feed();
      const turn = { x: motion.x, y: motion.y };
      motion.path = [{ x: turn.x, y: turn.y + 6000 }];
      for (let i = 0; i < 60; i++) feed();

      expect(controller.state.epoch).toBe(epoch);
      const east = turn.x - start.x;
      const south = motion.y - turn.y;
      const eastLen = gait === 'walk' ? perspectiveGroundDistance(east, 0) : east;
      const southLen = gait === 'walk' ? perspectiveGroundDistance(0, south) : south;
      const vertical = reachableHumanStride(gait, HUMAN_GAIT3D_SPECS[gait], .265);
      const horizontal = vertical * (gait === 'run' ? DEFAULT_HUMAN_RUN_SCALE.x : 1);
      const total = eastLen / (2 * horizontal) + southLen / (2 * vertical);
      expect(total).toBeGreaterThan(0.5);
      expect(controller.state.cumulativePhase!).toBeCloseTo(total, 6);
      expect(unwrapped).toBeCloseTo(controller.state.cumulativePhase!, 6);
      expect(maxStep).toBeLessThan(gait === 'walk' ? 0.05 : 0.07);
      const expectedPhase = controller.state.cumulativePhase! % 1;
      expect(controller.state.phase).toBeCloseTo(expectedPhase < 1e-12 ? 0 : expectedPhase, 6);
    }

    // 同一帧里经 trace 折线转向：每一段用自己的方向有效步距，相位连续累加
    const c = new ActorMotionController();
    const base = {
      key: 'corner',
      kind: 'human_shoe' as const,
      surface: 'home_wood' as const,
      visible: true,
      moving: true,
      gait: 'walk' as const,
    };
    c.advance({ ...base, x: 0, y: 0 }, 0);
    // 经 (52, 0) 折向 (52, 48)：两段共 100u，按实际可达步距算相位（关闭 2.5D 时两段都是屏幕路程）
    c.advance({ ...base, x: 52, y: 48, trace: [{ x: 52, y: 0 }] }, 100);
    expect(c.state.cumulativePhase!).toBeCloseTo(52 / (2 * worldStep) + 48 / (2 * worldStep), 9);
    expect(c.state.spec!.stride).toBeCloseTo(worldStep, 9);
    expect(c.state.epoch).toBe(1);
  });
});

describe('66 号共享按压亮框', () => {
  it('用可见时钟淡出，可更换同一控件图层，并释放旧标记与作用域', () => {
    const scope = new SceneScope();
    let tick: ((dtMs: number) => void) | undefined;
    let commit: (() => void) | undefined;
    const clock: SceneEffectClock = {
      onTick(listener) { tick = listener; return () => { tick = undefined; }; },
      onCommit(listener) { commit = listener; return () => { commit = undefined; }; },
    };
    const frame = (dtMs: number) => { tick?.(dtMs); commit?.(); };
    const settings: { motion?: string } = {};
    vi.stubGlobal('document', { documentElement: { dataset: settings } });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const marker = 'data-test-pressed';
    const connected = (tag: string) => Object.assign(new FakeSvgEl(tag), { isConnected: true });
    const toSvg = (node: ReturnType<typeof connected>) => node as unknown as SVGElement;

    try {
      const owner = connected('g');
      const replacementOwner = connected('g');
      const face = connected('rect');
      const replacementFace = connected('rect');
      owner.setAttribute(marker, 'idle');
      replacementFace.setAttribute('opacity', '.4');
      const pulse = createSceneOpacityPulse(scope, clock, { durationMs: 140, revealAttribute: marker });

      // A redraw may replace the art alone, or it may remake the whole fixture.
      pulse(toSvg(face), undefined, toSvg(owner));
      expect(owner.getAttribute(marker)).toBe('true');
      frame(70);
      const midOpacity = face.getAttribute('opacity');
      const interimFace = connected('rect');
      pulse.retarget(toSvg(interimFace), toSvg(owner));
      expect(face.hasAttribute('opacity')).toBe(false);
      expect(owner.getAttribute(marker)).toBe('true');
      expect(interimFace.getAttribute('opacity')).toBe(midOpacity);
      pulse.retarget(toSvg(replacementFace), toSvg(replacementOwner));
      expect(owner.getAttribute(marker)).toBe('idle');
      expect(interimFace.hasAttribute('opacity')).toBe(false);
      expect(replacementOwner.getAttribute(marker)).toBe('true');
      expect(replacementFace.getAttribute('opacity')).toBe(midOpacity);

      frame(69);
      expect(replacementOwner.getAttribute(marker)).toBe('true');
      frame(1);
      expect(replacementOwner.hasAttribute(marker)).toBe(false);
      expect(replacementFace.getAttribute('opacity')).toBe('.4');

      pulse(toSvg(face), undefined, toSvg(owner));
      frame(25);
      settings.motion = 'off';
      frame(1);
      expect(face.getAttribute('opacity')).toBe('0.850');
      frame(44);
      expect(owner.getAttribute(marker)).toBe('true');
      pulse.clear();
      expect(owner.getAttribute(marker)).toBe('idle');
      expect(face.hasAttribute('opacity')).toBe(false);

      pulse(toSvg(replacementFace), undefined, toSvg(replacementOwner));
      scope.dispose();
      expect(tick).toBeUndefined();
      expect(commit).toBeUndefined();
      expect(replacementOwner.hasAttribute(marker)).toBe(false);
      expect(replacementFace.getAttribute('opacity')).toBe('.4');
    } finally {
      scope.dispose();
      vi.unstubAllGlobals();
    }
  });
});

describe('同组设备的可见限时状态', () => {
  it('同设备重复触发延续时限，切换卫生间设备使旧 token 失效，隐藏时冻结', () => {
    const scope = new SceneScope();
    const clock = new VisibleScopeClock();
    const restroomCleared = vi.fn();
    const waterCleared = vi.fn();
    const restroom = createVisibleTimedState<'toilet' | 'sink' | 'dryer'>(scope, clock, restroomCleared);
    const water = createVisibleTimedState<true>(scope, clock, waterCleared);
    try {
      const firstPour = water.activate(true, 1400);
      const firstFixture = restroom.activate('toilet', 1400);
      clock.advanceVisible(300);
      const repeatPour = water.activate(true, 1400);
      const sink = restroom.activate('sink', 1500);
      clock.advanceVisible(100);
      const dryer = restroom.activate('dryer', 1200);
      expect(firstPour?.token).not.toBe(repeatPour?.token);
      expect(firstFixture?.cancel()).toBe(false);
      expect(firstPour?.cancel()).toBe(false);
      expect(sink?.cancel()).toBe(false);
      expect(clock.pendingCount()).toBe(2);

      clock.setVisible(false);
      clock.advanceVisible(10_000);
      expect(restroom.value).toBe('dryer');
      expect(water.value).toBe(true);
      expect(restroomCleared).not.toHaveBeenCalled();
      expect(waterCleared).not.toHaveBeenCalled();

      clock.setVisible(true);
      clock.advanceVisible(1199);
      expect(restroom.value).toBe('dryer');
      expect(water.value).toBe(true);
      clock.advanceVisible(1);
      expect(restroom.value).toBeUndefined();
      expect(restroomCleared.mock.calls).toEqual([['dryer']]);
      expect(dryer?.cancel()).toBe(false);
      expect(water.value).toBe(true);
      clock.advanceVisible(100);
      expect(water.value).toBeUndefined();
      expect(waterCleared.mock.calls).toEqual([[true]]);
    } finally {
      scope.dispose();
    }
  });

  it('只清理当前 token，卸载时静默释放状态、计时和过期回调', () => {
    const scope = new SceneScope();
    const clock = new VisibleScopeClock();
    const cleared = vi.fn();
    const state = createVisibleTimedState(scope, clock, cleared);
    const old = state.activate('old', 100);
    const active = state.activate('active', 150);
    expect(old?.cancel()).toBe(false);
    expect(active?.cancel()).toBe(true);
    expect(state.value).toBeUndefined();
    expect(cleared.mock.calls).toEqual([['active']]);

    state.activate('leaving', 200);
    scope.dispose();
    expect(state.value).toBeUndefined();
    expect(clock.pendingCount()).toBe(0);
    expect(state.activate('late', 100)).toBeNull();
    clock.advanceVisible(1000);
    expect(cleared).toHaveBeenCalledTimes(1);
  });
});
