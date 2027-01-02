import { PET_FAMILIES_V2_PROFILES } from '../../../src/core/scene/movement/petGaitFamilies';
import { expect, it } from 'vitest';
import { build2DNavGrid } from '../../../src/core/home/roomNav';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { PlayerWalker } from '../../../src/core/scene/movement/actorMovement';
import { animalPose } from '../../../src/core/scene/movement/animalSolver';
import { PET_CANVAS_UNITS_PER_WORLD } from '../../../src/core/scene/actor/petSpecies';
import { GAIT_SPECS, armDriveOf, armPoseOf, type ArmRigRest } from '../../../src/core/scene/movement/gait';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { PERSPECTIVE_Y_SCALE, perspectiveGroundDistance, perspectiveSpeedScale } from '../../../src/core/scene/movement/biomechanics';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderPet4DirInner } from '../../../src/renderers/actor/pets';
import { loadContent } from '../../helpers';

const content = loadContent();

it('正背向站姿的上下臂连续展开，女孩向裙摆两侧舒展，男孩前臂近乎垂直', () => {
  for (const facing of ['down', 'up'] as const) {
    for (const bodyType of ['girl', 'boy'] as const) {
      const pose = resolveLimbPose({ facing, bodyType, pose: 'stand' });
      for (const side of ['left', 'right'] as const) {
        const { shoulder, elbow, wrist } = pose.hands[side].arm;
        const shoulderOut = Math.abs(shoulder.x - 160);
        const elbowOut = Math.abs(elbow.x - 160);
        const wristOut = Math.abs(wrist.x - 160);
        const spread = bodyType === 'girl';
        const label = `${facing}:${bodyType}:${side}`;
        expect(elbowOut - shoulderOut, label).toBeGreaterThan(spread ? 14 : 9);
        expect(elbowOut - shoulderOut, label).toBeLessThan(spread ? 16 : 10);
        expect(wristOut - elbowOut, label).toBeGreaterThan(spread ? 13 : 1.5);
        expect(wristOut - elbowOut, label).toBeLessThan(spread ? 15 : 2.5);
        const overallDeg = (Math.atan2(Math.abs(wrist.x - shoulder.x), wrist.y - shoulder.y) * 180) / Math.PI;
        expect(overallDeg, label).toBeGreaterThan(spread ? 25 : 9);
        expect(overallDeg, label).toBeLessThan(spread ? 27 : 10);
      }
    }
  }
});

it('行走时由大臂带动小臂整体摆动且小臂肘角恒定不独立甩动', () => {
  const stand = resolveLimbPose({ facing: 'right', bodyType: 'girl', pose: 'stand' });
  const arm = stand.hands.right.arm;
  const rest: ArmRigRest = {
    body: 'girl',
    facing: 'right',
    sx: arm.shoulder.x,
    sy: arm.shoulder.y,
    ex: arm.elbow.x,
    ey: arm.elbow.y,
    wx: arm.wrist.x,
    wy: arm.wrist.y,
    inward: 1,
  };
  const spec = GAIT_SPECS.walk;
  const upperDegs: number[] = [];
  const flexDegs: number[] = [];
  const foreDegs: number[] = [];
  const wristDegs: number[] = [];

  for (let i = 0; i < 32; i++) {
    const phase = i / 32;
    const d0 = armDriveOf(spec, phase, 0);
    const d1 = armDriveOf(spec, phase - (spec.lag ?? 0), 0);
    const d2 = armDriveOf(spec, phase - (spec.lag ?? 0) - 0.04, 0);
    const p = armPoseOf(rest, spec, d0, 'side', 1, 1, 1, d1, d2);
    const upper = (Math.atan2(p.ex - rest.sx, p.ey - rest.sy) * 180) / Math.PI;
    const fore = (Math.atan2(p.wx - p.ex, p.wy - p.ey) * 180) / Math.PI;
    upperDegs.push(upper);
    foreDegs.push(fore);
    flexDegs.push(p.solution.angles.flex);
    wristDegs.push(Math.abs(p.solution.angles.wrist));
  }

  const upperSpan = Math.max(...upperDegs) - Math.min(...upperDegs);
  const flexSpan = Math.max(...flexDegs) - Math.min(...flexDegs);
  expect(upperSpan).toBeGreaterThanOrEqual(24);
  expect(upperSpan).toBeLessThanOrEqual(38);
  // 小臂相对大臂保持自然微屈，不在步行中自己大幅屈伸甩动
  expect(flexSpan).toBeLessThanOrEqual(3);
  expect(Math.max(...wristDegs)).toBeLessThanOrEqual(2);
  expect(Math.max(...foreDegs)).toBeLessThanOrEqual(36);

  // 侧视近侧袖口绑定 rig-sleeve，随大臂肩部摆动联动而不死锁盖住大臂
  const sideSvg = renderCharacterSVG({ outfit: DEFAULT_OUTFIT }, content, { facing: 'right' });
  expect(sideSvg).toContain('class="rig-sleeve"');
});

it('步行节奏舒缓自然且上下走与水平走屏幕等速，手臂保持均衡摆幅', () => {
  const stepsPerSec = ACTOR_WALK_SPEED / GAIT_SPECS.walk.stride;
  expect(stepsPerSec).toBeGreaterThanOrEqual(1.8);
  expect(stepsPerSec).toBeLessThanOrEqual(2.5);

  const nav = build2DNavGrid({
    originX: 0,
    originY: 0,
    cols: 30,
    rows: 30,
    cellSize: 20,
    defaultWalkable: true,
    blockedRects: [],
  });
  const horiz = new PlayerWalker({ x: 100, y: 100 }, { grid: nav });
  const vert = new PlayerWalker({ x: 100, y: 100 }, { grid: nav });
  expect(horiz.moveTo({ x: 260, y: 100 })).toBe('walking');
  expect(vert.moveTo({ x: 100, y: 260 })).toBe('walking');
  for (let i = 0; i < 50; i++) {
    horiz.tick(10);
    vert.tick(10);
  }
  const dx = horiz.pos.x - 100;
  const dy = vert.pos.y - 100;
  expect(dy / dx).toBeCloseTo(1, 8);
  expect(dx).toBeCloseTo(ACTOR_WALK_SPEED / 2, 6);

  // 正面与背面行走在 2.5D 俯仰视角下具有清晰可见的整臂摆动投影，而非 ~1px 死垂
  for (const facing of ['down', 'up'] as const) {
    const view = facing === 'down' ? 'front' : 'back';
    const stand = resolveLimbPose({ facing, bodyType: 'girl', pose: 'stand' });
    const a = stand.hands.right.arm;
    const rest: ArmRigRest = {
      body: 'girl',
      facing,
      sx: a.shoulder.x,
      sy: a.shoulder.y,
      ex: a.elbow.x,
      ey: a.elbow.y,
      wx: a.wrist.x,
      wy: a.wrist.y,
      inward: facing === 'down' ? 1 : -1,
    };
    const fwd = armPoseOf(rest, GAIT_SPECS.walk, 1, view, 1);
    const back = armPoseOf(rest, GAIT_SPECS.walk, -1, view, 1);
    expect(Math.abs(fwd.wy - back.wy), `${facing} 2.5D wrist vertical swing`).toBeGreaterThanOrEqual(7);
    expect(Math.abs(fwd.wx - back.wx), `${facing} cross-body pendulum`).toBeGreaterThanOrEqual(3);
  }
});

it('四物种宠物在全相位走跑下腿爪躯干与尾巴零分裂且带完整轮廓描边', () => {
  for (const species of ['cat', 'dog', 'rabbit', 'duck'] as const) {
    const svg = renderPet4DirInner(species, content.petDef(species)!);
    expect(svg, `${species} stroked leg`).toContain('class="pet-leg"');
    expect(svg, `${species} torso socket`).toContain('data-socket=');
    expect(svg, `${species} ankle bridge`).toContain('class="pet-ankle-join"');

    for (const kind of ['walk', 'run'] as const) {
      for (let i = 0; i < 32; i++) {
        const pose = animalPose(species, { kind, phase: i / 32, blend: 1, species, time: i * 0.05 }, 1);
        // 爪的前后摆幅 = 该档 profile 的支撑期地面行程（distance × stance / PET_CANVAS_UNITS_PER_WORLD，57 号 T11：支撑爪不滑步），
        // 以行程中点为对称；没有 profile 时就是 PET_FAMILIES_V2_PROFILES 表的原始行程（够不够得着由 rig 装进 state.profile 的行程和摆幅上限管）。
        // 以前这里是 ≤ 10.5 的定值（旧 solver 的 halfTravel ≤ 9.8）
        const profile = PET_FAMILIES_V2_PROFILES[species][+(kind === 'run')];
        for (const foot of pose.feet) {
          const timing = profile.feet.find(f => f.index === foot.index)!;
          const q = (i / 32 - timing.at + 1) % 1;
          const travel = profile.distance * timing.stance / PET_CANVAS_UNITS_PER_WORLD;
          if (q < timing.stance) {
            expect(foot.forward).toBeCloseTo(travel * (.5 - q / timing.stance), 8);
            expect(foot.height).toBe(0);
          } else {
            const flying = species === 'rabbit' && pose.lift > 0;
            const extension = flying ? (kind === 'run' ? 6.5 : 4.5) : 0;
            expect(Math.abs(foot.forward)).toBeLessThanOrEqual(travel / 2 + extension + 1e-9);
            expect(foot.height).toBeGreaterThanOrEqual(0);
            expect(foot.height).toBeLessThanOrEqual(profile.lift / PET_CANVAS_UNITS_PER_WORLD + (flying ? .7 * pose.lift : 0) + 1e-9);
          }
        }
      }
    }
  }
});

it('背面行走提包或持物时物品与侧手位于裙裤外且被后发自然遮挡', () => {
  const leftHandBag = {
    instanceId: 'bag_1',
    defId: 'carry.handbag.small' as const,
    skinId: 'bag_heart',
    ownerId: 'p1',
    location: { kind: 'equipped' as const, slot: 'left_hand' as const },
  };
  const backBag = {
    instanceId: 'bp_1',
    defId: 'carry.backpack.basic' as const,
    skinId: 'bag_star_pack',
    ownerId: 'p1',
    location: { kind: 'equipped' as const, slot: 'back' as const },
  };
  const svg = renderCharacterSVG(
    { outfit: DEFAULT_OUTFIT },
    content,
    { facing: 'up', equippedBags: { leftHandBag, backBag } },
  );
  const bodyIdx = svg.indexOf('class="layer-back-body');
  const handbagIdx = svg.indexOf('data-bag-id="bag_1"');
  const hairIdx = svg.indexOf('class="layer-back-hair"');
  const packIdx = svg.indexOf('class="layer-equipped-backpack-back"');
  expect(bodyIdx).toBeGreaterThan(0);
  expect(handbagIdx).toBeGreaterThan(bodyIdx);
  expect(hairIdx).toBeGreaterThan(handbagIdx);
  expect(packIdx).toBeGreaterThan(hairIdx);
});

it('57 号 U-2：步行速度正好 60、步长 25 / 44 / 27 和 0.78 的透视配对是定稿值（56 号基线 + 用户反馈「稍快一点」）', () => {
  expect(ACTOR_WALK_SPEED).toBe(60);
  expect(ACTOR_JOG_SPEED).toBe(192);
  expect(GAIT_SPECS.walk.stride).toBe(25);
  expect(GAIT_SPECS.run.stride).toBe(44);
  expect(GAIT_SPECS.skip.stride).toBe(27);
  expect(PERSPECTIVE_Y_SCALE).toBe(0.78);
  // 配对：纯纵向步行的屏幕速度是 60 × 0.78，步频（相位 / 地面路程）横竖一致
  expect(ACTOR_WALK_SPEED * perspectiveSpeedScale(0, 1)).toBeCloseTo(46.8, 9);
  expect(ACTOR_WALK_SPEED * perspectiveSpeedScale(1, 0)).toBeCloseTo(60, 9);
  expect(perspectiveGroundDistance(0, 46.8)).toBeCloseTo(60, 9);
  expect(perspectiveGroundDistance(60, 0)).toBeCloseTo(60, 9);
});
