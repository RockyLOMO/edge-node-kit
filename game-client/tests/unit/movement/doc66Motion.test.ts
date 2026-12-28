/**
 * 66 号：人物方向有效步距（75 号起四向统一走 26/26、跑 48/48）与 2.5D 步频修正。
 *
 * 位移用真实的 actorMovement.stepActorMotion 推进：步行 groundSpeed 逐段乘 perspectiveSpeedScale（含 0.78 透视），
 * 跑步 jogging=true 不走透视；ActorMotionController 只读位置推进相位，不改位移。
 * 基线仍是 GAIT_SPECS 的 walk 25 / run 44（步行按 2.5D 地面路程，跑步按屏幕路程）。
 */
import { describe, expect, it, vi } from 'vitest';
import { createSceneOpacityPulse, type SceneEffectClock } from '../../../src/ui/motion/workbenchMotion';
import { SceneScope } from '../../../src/ui/scope';
import { createVisibleTimedState } from '../../../src/ui/scene/service/serviceEvents';
import { VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { FakeSvgEl } from '../../fakeSvg';
import { ActorMotionController, animals, human } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { GAIT_SPECS, HUMAN_DIRECTIONAL_STRIDE, footOffset, type GaitSpec } from '../../../src/core/scene/movement/gait';
import { perspectiveGroundDistance, perspectiveSpeedScale } from '../../../src/core/scene/movement/biomechanics';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { build2DNavGrid, type Vec2 } from '../../../src/core/home/roomNav';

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

interface Contact {
  x: number;
  y: number;
  side: 1 | -1;
}

/**
 * 相同时间下用 actorMovement 的真实位移驱动步态控制器：
 * 步行：stepActorMotion 的 groundSpeed 逐段乘 perspectiveSpeedScale（垂直屏幕速度 60×0.78）；
 * 跑步：motion.jogging = true，stepActorMotion 直接走 groundSpeed（192 屏幕单位/秒，不透视）。
 */
function simulate(gait: 'walk' | 'run', dir: Vec2, frames = FRAMES) {
  const grid = makeGrid();
  const start = { x: 1200, y: 1200 };
  const motion = createActorMotion(start);
  motion.jogging = gait === 'run';
  motion.path = [{ x: start.x + dir.x * 6000, y: start.y + dir.y * 6000 }];
  const controller = new ActorMotionController();
  const contacts: Contact[] = [];
  const base = {
    key: 'player',
    kind: 'human_shoe' as const,
    surface: 'home_wood' as const,
    visible: true,
    perspective25d: true,
  };
  controller.advance({ ...base, moving: true, gait, x: motion.x, y: motion.y }, 0);
  for (let frame = 1; frame <= frames; frame++) {
    stepActorMotion(motion, DT_MS, {
      grid,
      groundSpeed: gait === 'walk' ? ACTOR_WALK_SPEED : ACTOR_JOG_SPEED,
    });
    controller.advance({ ...base, moving: true, gait, x: motion.x, y: motion.y }, frame * DT_MS, {
      onContact: (event) => contacts.push({ x: event.x, y: event.y, side: event.side }),
    });
  }
  return { controller, contacts, start, end: { x: motion.x, y: motion.y }, frames };
}

describe('66 号：人物方向有效步距与 2.5D 步频', () => {
  it('用真实 actorMovement 位移对比基线 walk 25 / run 44：四向有效步距统一使同地面路程步频相等（消除垂直偏快），脚印与 IK 共用方向有效步距', () => {
    expect(GAIT_SPECS.walk.stride).toBe(25);
    expect(GAIT_SPECS.run.stride).toBe(44);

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
      const range = HUMAN_DIRECTIONAL_STRIDE[gait];
      for (const d of dirs) {
        const u = unit(d.dx, d.dy);
        const sim = simulate(gait, u);
        const seconds = sim.frames / 60;
        const dx = sim.end.x - sim.start.x;
        const dy = sim.end.y - sim.start.y;
        const screen = Math.hypot(dx, dy);
        const screenSpeed = screen / seconds;

        // 位移本身不变：步行按 2.5D 透视折算屏幕速度，跑步不透视（四向都是 192）
        if (gait === 'walk') {
          expect(screenSpeed, `walk (${d.dx},${d.dy}) 屏幕速度`).toBeCloseTo(
            ACTOR_WALK_SPEED * perspectiveSpeedScale(u.x, u.y),
            6,
          );
          expect(perspectiveGroundDistance(dx, dy) / seconds, `walk (${d.dx},${d.dy}) 地面速度`).toBeCloseTo(
            ACTOR_WALK_SPEED,
            6,
          );
        } else {
          expect(screenSpeed, `run (${d.dx},${d.dy}) 屏幕速度`).toBeCloseTo(ACTOR_JOG_SPEED, 6);
        }
        // 相位推进口径与 actorMovement 一致：步行用 2.5D 地面路程，跑步用屏幕路程
        const ground = gait === 'walk' ? perspectiveGroundDistance(dx, dy) : screen;
        const effective = range.vertical + (range.horizontal - range.vertical) * Math.abs(u.x);
        const { controller, contacts } = sim;

        expect(controller.state.profile, `${gait} (${d.dx},${d.dy}) 默认人物不装自定义 profile`).toBeUndefined();
        const ikSpec: GaitSpec = controller.state.spec!;
        expect(ikSpec, `${gait} (${d.dx},${d.dy}) state.spec`).toBeDefined();
        expect(ikSpec.stride, `${gait} (${d.dx},${d.dy}) 方向有效步距`).toBeCloseTo(effective, 9);
        expect(ikSpec.stance).toBe(GAIT_SPECS[gait].stance);

        const phase = controller.state.cumulativePhase!;
        expect(phase, `${gait} (${d.dx},${d.dy}) 累计相位`).toBeCloseTo(ground / (2 * effective), 6);
        const stepsPerSecond = (phase * 2) / seconds;
        expect(stepsPerSecond).toBeCloseTo(ground / effective / seconds, 6);

        // 落脚事件按同一个有效步距与 stance / brake 出发，和 footOffset（IK / 脚掌轨迹）同式。
        // 相位按地面路程推进，落脚点却写在屏幕位移 dx,dy 上（u 以 groundLen 归一），所以沿行向的
        // 世界投影 along = 地面路程进度 × (screen / ground)：步行垂直 0.78、斜向 perspectiveSpeedScale，
        // 水平与跑步为 1；与地面口径的 root + footOffset 比较时乘同一个 screen / ground 比例。
        const screenPerGround = screen / ground;
        expect(contacts.length, `${gait} (${d.dx},${d.dy}) 落脚次数`).toBe(
          Math.floor(stepsPerSecond * seconds + 1e-9),
        );
        contacts.forEach((contact, i) => {
          const touchdown = (i + 1) * ikSpec.stride;
          const along = (contact.x - sim.start.x) * u.x + (contact.y - sim.start.y) * u.y;
          for (const q of [0, ikSpec.stance / 2, ikSpec.stance - 1e-6]) {
            const root = touchdown + 2 * ikSpec.stride * q;
            expect((root + footOffset(ikSpec, q).forward) * screenPerGround).toBeCloseTo(along, 6);
          }
        });

        if (d.axis) {
          const baselinePhase = ground / (2 * GAIT_SPECS[gait].stride);
          measured[`${gait}:${d.axis}`] = { rate: phase / seconds, baseline: baselinePhase / seconds };
        }
      }
    }

    for (const gait of ['walk', 'run'] as const) {
      const range = HUMAN_DIRECTIONAL_STRIDE[gait];
      const base = GAIT_SPECS[gait].stride;
      const horizontal = measured[`${gait}:horizontal`]!;
      const vertical = measured[`${gait}:vertical`]!;
      // 水平略降：相位推进 = 基准步距 / 水平有效步距（walk 25/26、run 44/48）
      expect(horizontal.rate).toBeLessThan(horizontal.baseline);
      expect(horizontal.rate / horizontal.baseline).toBeCloseTo(base / range.horizontal, 6);
      // 75 号 P0-A：垂直与水平有效步距相同，按还原地面路程推进的相位速率在水平与垂直间严格相等（消除旧 walk +8% / run +20% 偏快）
      expect(range.vertical).toBe(range.horizontal);
      expect(vertical.rate).toBeCloseTo(horizontal.rate, 9);
      expect(vertical.rate / vertical.baseline).toBeCloseTo(base / range.vertical, 6);
    }
    const relativeChange = (gait: string, axis: string): number => {
      const m = measured[`${gait}:${axis}`]!;
      return Math.abs(m.rate / m.baseline - 1);
    };
    // 步行调整小（约 4%），跑步调整更大（约 8%–10%）
    expect(relativeChange('walk', 'horizontal')).toBeLessThan(0.05);
    expect(relativeChange('walk', 'vertical')).toBeLessThan(0.05);
    expect(relativeChange('run', 'horizontal')).toBeGreaterThan(0.08);
    expect(relativeChange('run', 'vertical')).toBeGreaterThan(0.08);
    expect(relativeChange('run', 'horizontal')).toBeGreaterThan(relativeChange('walk', 'horizontal') * 1.5);
    expect(relativeChange('run', 'vertical')).toBeGreaterThan(relativeChange('walk', 'vertical') * 1.5);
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

    // 宠物：仍按 animals 表 + 2.5D 地面路程推进，控制器不写 state.spec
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
      perspectiveGroundDistance(0, 30) / animals.cat[0].distance,
      9,
    );

    // 跳跃：基准步距 27 与 2.5D 地面路程，不写方向 spec
    const skip = new ActorMotionController();
    const skipBase = { ...walkBase, key: 'skip', gait: 'skip' as const };
    skip.advance({ ...skipBase, x: 0, y: 0 }, 0);
    skip.advance({ ...skipBase, x: 0, y: 54 }, 100);
    expect(skip.state.spec).toBeUndefined();
    expect(skip.state.cumulativePhase!).toBeCloseTo(
      perspectiveGroundDistance(0, 54) / (2 * GAIT_SPECS.skip.stride),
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
    expect(c.state.spec).toBeUndefined();
    const horizontalSpecs: GaitSpec[] = [];
    for (let i = 1; i <= 30; i++) {
      c.advance({ ...input, x: i * 2, y: 0 }, i * 33);
      horizontalSpecs.push(c.state.spec!);
    }
    const firstSpec = horizontalSpecs[0]!;
    expect(firstSpec.stride).toBeCloseTo(26, 9);
    horizontalSpecs.forEach((spec) => expect(spec).toBe(firstSpec)); // 直线每帧同一引用，不重建对象
    expect(c.state.profile).toBeUndefined();
    expect(c.state.epoch).toBe(1);

    // 转向垂直：有效步距同为 26，但方向缓存键（水平分量占比）不同会生成新 spec 并复用；不会把旧 installedSpec 当成外部自定义
    const verticalSpecs: GaitSpec[] = [];
    for (let i = 1; i <= 30; i++) {
      c.advance({ ...input, x: 60, y: i * 2 }, 990 + i * 33);
      verticalSpecs.push(c.state.spec!);
    }
    const verticalSpec = verticalSpecs[0]!;
    expect(verticalSpec).not.toBe(firstSpec);
    expect(verticalSpec.stride).toBeCloseTo(26, 9);
    expect(verticalSpec.stance).toBe(GAIT_SPECS.walk.stance);
    verticalSpecs.forEach((spec) => expect(spec).toBe(verticalSpec));
    expect(c.state.epoch).toBe(1);
    expect(c.state.cumulativePhase!).toBeCloseTo(60 / (2 * 26) + 60 / (2 * 26), 9);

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
    expect(ext.state.spec!.stride).toBeCloseTo(26, 9);
    expect(ext.state.cumulativePhase!).toBeCloseTo(40 / (2 * 31) + 40 / (2 * 26), 9);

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
    expect(swap.state.cumulativePhase!).toBeCloseTo(10 / (2 * 26) + 10 / customProfile.distance, 9);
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
      const horizontal = gait === 'walk' ? 26 : 48;
      const vertical = gait === 'walk' ? 26 : 48;
      const total = eastLen / (2 * horizontal) + southLen / (2 * vertical);
      expect(total).toBeGreaterThan(0.5);
      expect(controller.state.cumulativePhase!).toBeCloseTo(total, 6);
      expect(unwrapped).toBeCloseTo(controller.state.cumulativePhase!, 6);
      expect(maxStep).toBeLessThan(gait === 'walk' ? 0.05 : 0.07);
      const expectedPhase = (0.5 + controller.state.cumulativePhase!) % 1;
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
    // 经 (52, 0) 折向 (52, 48)：四向同步距 26，水平 52 / (2×26) + 垂直 48 / (2×26)（关闭 2.5D 时两段都是屏幕路程）
    c.advance({ ...base, x: 52, y: 48, trace: [{ x: 52, y: 0 }] }, 100);
    expect(c.state.cumulativePhase!).toBeCloseTo(52 / (2 * 26) + 48 / (2 * 26), 9);
    expect(c.state.spec!.stride).toBeCloseTo(26, 9);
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
