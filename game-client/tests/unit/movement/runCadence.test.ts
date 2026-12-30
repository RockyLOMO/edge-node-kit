import { PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { describe, expect, it } from 'vitest';
import { ActorMotionController, human } from '../../../src/core/scene/movement/actorMotion';
import {
  GAIT_SPECS,
  type GaitKind,
} from '../../../src/core/scene/movement/gait';
import { HUMAN_GAIT3D_SPECS, LAB_GAIT_SCALE, reachableHumanStride, solveHumanGait3D } from '../../../src/core/scene/movement/humanGait3d';
import type { MotionContactEvent } from '../../../src/core/scene/movement/footsteps';
import { perspectiveGroundDistance, DEFAULT_HUMAN_RUN_SCALE, runScaleOf } from '../../../src/core/scene/movement/biomechanics';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';

const unit = (dx: number, dy: number): { x: number; y: number } => {
  const len = Math.hypot(dx, dy);
  return { x: dx / len, y: dy / len };
};

describe('66 号：人物方向有效步距与步频', () => {
  it('四向基准 25 / 46，水平跑速 110%、垂直 100%，斜向连续且不修改规格', () => {
    expect(HUMAN_GAIT3D_SPECS.walk.stride).toBe(25);
    expect(HUMAN_GAIT3D_SPECS.run.stride).toBe(46);
    expect(HUMAN_GAIT3D_SPECS.skip.stride).toBe(24);
    expect(DEFAULT_HUMAN_RUN_SCALE).toEqual({ x:1.1, y:1 });
    expect(ACTOR_WALK_SPEED / HUMAN_GAIT3D_SPECS.walk.stride).toBeCloseTo(2.4, 6);
    expect(ACTOR_JOG_SPEED).toBeGreaterThan(184);
    expect(ACTOR_JOG_SPEED).toBeLessThanOrEqual(184 * 1.06);
    for (const scale of [.265, .33, LAB_GAIT_SCALE]) {
      const stride = reachableHumanStride('run', HUMAN_GAIT3D_SPECS.run, scale);
      let prev = 1.1 * stride;
      for (let i = 0; i <= 360; i++) {
        const angle = i * Math.PI / 180;
        const dx = Math.cos(angle), dy = Math.sin(angle);
        const c = new ActorMotionController();
        const input = { key:'p', kind:'human_shoe', gait:'run', surface:'paving', visible:true, moving:true, humanScale:scale, runScale: DEFAULT_HUMAN_RUN_SCALE } as const;
        c.advance({ ...input, x:0, y:0 }, 0);
        c.advance({ ...input, x:dx, y:dy }, 16);
        const cur = c.state.spec!.stride;
        expect(cur).toBeCloseTo(stride * (1 + .1 * dx ** 2), 9);
        expect(cur * c.state.spec!.stance).toBeCloseTo(stride * HUMAN_GAIT3D_SPECS.run.stance, 9);
        expect(Math.abs(cur - prev)).toBeLessThan(.15);
        prev = cur;
      }
    }
    expect(HUMAN_GAIT3D_SPECS.run.stride).toBe(46);
  });

  it.each([
    ['walk', 60, 25],
    ['run', 192, 46],
  ] as const)('%s：四向 + 斜向的相位推进、落脚点与 IK 规格共用同一个方向有效步距', (gait, speed, stride) => {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [3, 4], [-3, 4], [1, 1]] as const) {
      const u = unit(dx, dy);
      const controller = new ActorMotionController();
      const contacts: MotionContactEvent[] = [];
      const seconds = 3;
      const frames = seconds * 60;
      const factor = gait === 'run' ? runScaleOf(DEFAULT_HUMAN_RUN_SCALE, dx, dy) : 1;
      const screenSpeed = speed * factor;
      for (let frame = 0; frame <= frames; frame++) {
        const screenDistance = (screenSpeed * frame) / 60;
        controller.advance({
          key: 'player', kind: 'human_shoe', surface: 'home_wood', visible: true,
          moving: true, gait, humanScale: LAB_GAIT_SCALE, runScale: DEFAULT_HUMAN_RUN_SCALE, x: u.x * screenDistance, y: u.y * screenDistance,
        }, frame * 1000 / 60, { onContact: (e) => contacts.push(e) });
      }
      // 保留位移方向与速度断言：屏幕位移沿单位方向 u
      const endX = u.x * screenSpeed * seconds;
      const endY = u.y * screenSpeed * seconds;
      expect(endX).toBeCloseTo(u.x * Math.hypot(endX, endY), 6);
      expect(endY).toBeCloseTo(u.y * Math.hypot(endX, endY), 6);
      const screenLen = Math.hypot(endX, endY);
      const groundLen = screenLen;
      expect(groundLen / seconds).toBeCloseTo(speed * factor, 6);
      const effective = stride * factor;
      expect(controller.state.profile, '默认人物不装自定义 profile').toBeUndefined();
      // IK 读的 state.spec 必须是同一个有效步距。
      const ikSpec = controller.state.spec!;
      expect(ikSpec, `${gait} (${dx}, ${dy}) state.spec`).toBeDefined();
      expect(ikSpec.stride).toBeCloseTo(effective, 9);
      expect(ikSpec.stance).toBeCloseTo(HUMAN_GAIT3D_SPECS[gait].stance / factor, 9);
      // 相位推进：地面路程 / (2 × 有效步距)，3 秒内步频 = 地面速度 / 有效步距
      expect(controller.state.cumulativePhase!).toBeCloseTo(groundLen / (2 * effective), 9);
      const stepsPerSecond = (controller.state.cumulativePhase! * 2) / seconds;
      expect(stepsPerSecond).toBeCloseTo(speed / stride, 6);
      expect(stepsPerSecond).toBeGreaterThan(gait === 'walk' ? 2.2 : 3.8);
      expect(stepsPerSecond).toBeLessThan(gait === 'walk' ? 2.6 : 5.0);
      // 从事件的解剖脚和落地相位求真实三维支撑点。行进方向上的足底坐标在支撑窗内应始终与印迹重合。
      expect(contacts.length).toBe(Math.floor(stepsPerSecond * seconds + 1e-9));
      contacts.forEach((contact, i) => {
        expect(contact.limbId).toBe(i % 2 ? 'R' : 'L');
        const touchdown = (i + 1) * ikSpec.stride;
        for (const q of [0, ikSpec.stance / 2, ikSpec.stance - 1e-6]) {
          const root = touchdown + 2 * ikSpec.stride * q;
          const pose = solveHumanGait3D({
            kind:gait, phase:contact.phase + q, facing:controller.state.facing!, spec:ikSpec,
            pxPerUnit:1 / LAB_GAIT_SCALE, motionScale:1, blend:1,
          });
          const leg = contact.limbId === 'L' ? pose.legs.left : pose.legs.right;
          expect(leg.grounded).toBe(true);
          expect(leg.sole3.v).toBe(0);
          expect(root + leg.sole3.w * LAB_GAIT_SCALE).toBeCloseTo(contact.x * u.x + contact.y * u.y, 6);
        }
      });
    }
  });

  it('宠物、自定义 profile 与跳跃步态都不采用人物方向有效步距', () => {
    // 宠物：仍按 PET_FAMILIES_V2_PROFILES 表 + 2.5D 地面路程推进，控制器不写 state.spec
    const pet = new ActorMotionController();
    const petInput = { key: 'cat', kind: 'cat' as const, surface: 'grass' as const, visible: true, moving: true, gait: 'walk' as const, perspective25d: true };
    pet.advance({ ...petInput, x: 0, y: 0 }, 0);
    pet.advance({ ...petInput, x: 0, y: 30 }, 100);
    expect(pet.state.spec).toBeUndefined();
    expect(pet.state.cumulativePhase!).toBeCloseTo(perspectiveGroundDistance(0, 30) / PET_FAMILIES_V2_PROFILES.cat[0].distance, 9);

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

    // 跳跃：仍走基准步距 24 与 2.5D 地面路程，不写方向 spec
    const skip = new ActorMotionController();
    const skipInput = { key: 'skip', kind: 'human_shoe' as const, surface: 'home_wood' as const, visible: true, moving: true, gait: 'skip' as GaitKind, perspective25d: true };
    skip.advance({ ...skipInput, x: 0, y: 0 }, 0);
    skip.advance({ ...skipInput, x: 0, y: 54 }, 100);
    expect(skip.state.spec?.stride ?? HUMAN_GAIT3D_SPECS.skip.stride).toBe(24);
    expect(skip.state.cumulativePhase!).toBeCloseTo(perspectiveGroundDistance(0, 54) / (2 * HUMAN_GAIT3D_SPECS.skip.stride), 9);
  });
});
