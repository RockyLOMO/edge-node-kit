import { describe, expect, it } from 'vitest';
import { ActorMotionController, animals, human } from '../../../src/core/scene/movement/actorMotion';
import {
  GAIT_SPECS,
  HUMAN_DIRECTIONAL_STRIDE,
  directionalHumanStride,
  footOffset,
  gaitSpecForDirection,
  type GaitKind,
} from '../../../src/core/scene/movement/gait';
import { perspectiveGroundDistance, perspectiveSpeedScale } from '../../../src/core/scene/movement/biomechanics';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';

const unit = (dx: number, dy: number): { x: number; y: number } => {
  const len = Math.hypot(dx, dy);
  return { x: dx / len, y: dy / len };
};

describe('66 号：人物方向有效步距与步频', () => {
  it('基准 25 / 44 和位移速度不改；有效步距四向统一 walk 26 / run 48（消除上下步频偏差），斜向插值连续恒定', () => {
    expect(GAIT_SPECS.walk.stride).toBe(25);
    expect(GAIT_SPECS.run.stride).toBe(44);
    expect(GAIT_SPECS.skip.stride).toBe(27);
    expect(ACTOR_WALK_SPEED / GAIT_SPECS.walk.stride).toBeCloseTo(2.4, 6);
    expect(ACTOR_JOG_SPEED).toBeGreaterThan(184);
    expect(ACTOR_JOG_SPEED).toBeLessThanOrEqual(184 * 1.06);

    // 75 号 P0-A：旧垂直 24 / 40 叠加 2.5D 地面路程折算使上下走步频偏快约 8%、上下跑偏快约 20%；改为四向统一 26 / 48
    expect(HUMAN_DIRECTIONAL_STRIDE).toEqual({
      walk: { horizontal: 26, vertical: 26 },
      run: { horizontal: 48, vertical: 48 },
    });
    expect(directionalHumanStride('walk', 1, 0)).toBeCloseTo(26, 9);
    expect(directionalHumanStride('walk', -1, 0)).toBeCloseTo(26, 9);
    expect(directionalHumanStride('walk', 0, 1)).toBeCloseTo(26, 9);
    expect(directionalHumanStride('walk', 0, -1)).toBeCloseTo(26, 9);
    expect(directionalHumanStride('run', 1, 0)).toBeCloseTo(48, 9);
    expect(directionalHumanStride('run', -1, 0)).toBeCloseTo(48, 9);
    expect(directionalHumanStride('run', 0, 1)).toBeCloseTo(48, 9);
    expect(directionalHumanStride('run', 0, -1)).toBeCloseTo(48, 9);
    // 斜向连续插值：两端同为 26 / 48，任意方向插值结果恒定（四向步频严格一致）
    expect(directionalHumanStride('walk', 1, 1)).toBeCloseTo(26, 9);
    expect(directionalHumanStride('run', 1, 1)).toBeCloseTo(48, 9);
    expect(directionalHumanStride('walk', 3, 4)).toBeCloseTo(26, 9);
    expect(directionalHumanStride('run', 3, 4)).toBeCloseTo(48, 9);
    expect(directionalHumanStride('skip', 1, 0)).toBe(27);
    expect(directionalHumanStride('walk', 0, 0)).toBe(25);
    expect(directionalHumanStride('run', 0, 0)).toBe(44);

    // 方向连续转一整圈：相邻角度的有效步距不跳变，且始终落在垂直 / 水平两端之间
    let prev = directionalHumanStride('run', 1, 0);
    for (let i = 1; i <= 360; i++) {
      const angle = (i * Math.PI) / 360;
      const cur = directionalHumanStride('run', Math.cos(angle), Math.sin(angle));
      expect(cur).toBeCloseTo(48, 9);
      expect(directionalHumanStride('walk', Math.cos(angle), Math.sin(angle))).toBeCloseTo(26, 9);
      expect(Math.abs(cur - prev)).toBeLessThan(0.15);
      prev = cur;
    }

    // gaitSpecForDirection 产出供 IK 使用的规格：只改 stride、不改基准表
    const spec = gaitSpecForDirection('walk', 1, 0);
    expect(spec.stride).toBeCloseTo(26, 9);
    expect(spec.stance).toBe(GAIT_SPECS.walk.stance);
    expect(spec.lift).toBe(GAIT_SPECS.walk.lift);
    expect(GAIT_SPECS.walk.stride).toBe(25);
    expect(gaitSpecForDirection('skip', 3, 4)).toBe(GAIT_SPECS.skip);
  });

  it.each([
    ['walk', 60, 26, 26],
    ['run', 192, 48, 48],
  ] as const)('%s：四向 + 斜向的相位推进、落脚点与 IK 规格共用同一个方向有效步距', (gait, speed, horizontal, vertical) => {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [3, 4], [-3, 4], [1, 1]] as const) {
      const u = unit(dx, dy);
      const controller = new ActorMotionController();
      const contacts: { x: number; y: number }[] = [];
      const seconds = 3;
      const frames = seconds * 60;
      // 位移本身不改：步行按真实 perspectiveSpeedScale 缩放屏幕速度（纵向 60×0.78），跑步不透视；
      // 还原后的地面速度仍是 speed（horizontal 60 / run 192）。
      const screenSpeed = gait === 'walk' ? speed * perspectiveSpeedScale(u.x, u.y) : speed;
      if (gait === 'walk' && dx === 0) expect(screenSpeed).toBeCloseTo(speed * 0.78, 9);
      for (let frame = 0; frame <= frames; frame++) {
        const screenDistance = (screenSpeed * frame) / 60;
        controller.advance({
          key: 'player', kind: 'human_shoe', surface: 'home_wood', visible: true,
          moving: true, gait, perspective25d: true, x: u.x * screenDistance, y: u.y * screenDistance,
        }, frame * 1000 / 60, { onContact: (e) => contacts.push({ x: e.x, y: e.y }) });
      }
      // 保留位移方向与速度断言：屏幕位移沿单位方向 u，步行地面路程用真实 perspectiveGroundDistance 还原
      const endX = u.x * screenSpeed * seconds;
      const endY = u.y * screenSpeed * seconds;
      expect(endX).toBeCloseTo(u.x * Math.hypot(endX, endY), 6);
      expect(endY).toBeCloseTo(u.y * Math.hypot(endX, endY), 6);
      const screenLen = Math.hypot(endX, endY);
      const groundLen = gait === 'walk' ? perspectiveGroundDistance(endX, endY) : screenLen;
      expect(groundLen / seconds).toBeCloseTo(speed, 6);
      if (gait === 'run') expect(screenLen / seconds).toBeCloseTo(speed, 6);
      expect(vertical).toBe(horizontal); // 四向同有效步距
      const effective = vertical + (horizontal - vertical) * Math.abs(u.x);
      expect(controller.state.profile, '默认人物不装自定义 profile').toBeUndefined();
      // IK 读的 state.spec 必须是同一个有效步距（前端直接用 gait.spec ?? GAIT_SPECS[kind]）
      const ikSpec = controller.state.spec!;
      expect(ikSpec, `${gait} (${dx}, ${dy}) state.spec`).toBeDefined();
      expect(ikSpec.stride).toBeCloseTo(effective, 9);
      expect(ikSpec.stance).toBe(GAIT_SPECS[gait].stance);
      // 相位推进：地面路程 / (2 × 有效步距)，3 秒内步频 = 地面速度 / 有效步距
      expect(controller.state.cumulativePhase!).toBeCloseTo(groundLen / (2 * effective), 9);
      const stepsPerSecond = (controller.state.cumulativePhase! * 2) / seconds;
      expect(stepsPerSecond).toBeCloseTo(speed / effective, 6);
      expect(stepsPerSecond).toBeGreaterThan(gait === 'walk' ? 2.2 : 3.8);
      expect(stepsPerSecond).toBeLessThan(gait === 'walk' ? 2.6 : 5.0);
      // 落脚事件按同一个有效步距与 stance / brake 出发，且和 footOffset（IK / 脚掌轨迹）同式；
      // 相位按地面路程推进、脚印落在屏幕位移上：沿行向的屏幕投影 = 地面进程 × screen / ground。
      const screenPerGround = screenLen / groundLen;
      expect(contacts.length).toBe(Math.floor(stepsPerSecond * seconds + 1e-9));
      contacts.forEach((contact, i) => {
        const touchdown = (i + 1) * ikSpec.stride;
        for (const q of [0, ikSpec.stance / 2, ikSpec.stance - 1e-6]) {
          const root = touchdown + 2 * ikSpec.stride * q;
          expect((root + footOffset(ikSpec, q).forward) * screenPerGround).toBeCloseTo(
            contact.x * u.x + contact.y * u.y,
            6,
          );
        }
      });
    }
  });

  it('宠物、自定义 profile 与跳跃步态都不采用人物方向有效步距', () => {
    // 宠物：仍按 animals 表 + 2.5D 地面路程推进，控制器不写 state.spec
    const pet = new ActorMotionController();
    const petInput = { key: 'cat', kind: 'cat' as const, surface: 'grass' as const, visible: true, moving: true, gait: 'walk' as const, perspective25d: true };
    pet.advance({ ...petInput, x: 0, y: 0 }, 0);
    pet.advance({ ...petInput, x: 0, y: 30 }, 100);
    expect(pet.state.spec).toBeUndefined();
    expect(pet.state.cumulativePhase!).toBeCloseTo(perspectiveGroundDistance(0, 30) / animals.cat[0].distance, 9);

    // 自定义 profile + 自定义 spec：相位按自定义 profile.distance，spec 原样保留，不被方向步距覆盖
    const customSpec = { ...GAIT_SPECS.walk, stride: 31 };
    const customProfile = human('walk', customSpec);
    const custom = new ActorMotionController();
    custom.state.spec = customSpec;
    custom.state.profile = customProfile;
    const base = { key: 'custom', kind: 'human_shoe' as const, surface: 'home_wood' as const, visible: true, moving: true, gait: 'walk' as const };
    custom.advance({ ...base, x: 0, y: 0 }, 0);
    custom.advance({ ...base, x: 100, y: 0 }, 100);
    expect(custom.state.spec).toBe(customSpec);
    expect(custom.state.profile).toBe(customProfile);
    expect(custom.state.cumulativePhase!).toBeCloseTo(100 / customProfile.distance, 9);

    // 跳跃：仍走基准步距 27 与 2.5D 地面路程，不写方向 spec
    const skip = new ActorMotionController();
    const skipInput = { key: 'skip', kind: 'human_shoe' as const, surface: 'home_wood' as const, visible: true, moving: true, gait: 'skip' as GaitKind, perspective25d: true };
    skip.advance({ ...skipInput, x: 0, y: 0 }, 0);
    skip.advance({ ...skipInput, x: 0, y: 54 }, 100);
    expect(skip.state.spec).toBeUndefined();
    expect(skip.state.cumulativePhase!).toBeCloseTo(perspectiveGroundDistance(0, 54) / (2 * GAIT_SPECS.skip.stride), 9);
  });
});
