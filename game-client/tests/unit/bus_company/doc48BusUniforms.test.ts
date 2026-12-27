/**
 * 48 号 §7 / §11：公交制服、司机与刷卡手势、公交工作岗位状态。
 *
 * - 两套制服（售票员 bus_clerk、司机 bus_driver）在女孩 / 男孩身形、正面 / 背面 / 侧面、站立 / 坐姿 / 盘坐都能画出来，
 *   每个方向都带着 data-uniform 标记；售票员是天蓝衬衣 + 粉色领结 + 深蓝下装 + 小帽，司机是海军蓝上衣 + 金扣 + 大檐帽；
 * - 其它 10 套制服和不穿制服的画面不受影响；制服只是渲染期覆盖，不是玩家拥有的衣服；
 * - 手势 steer：两只手都落在方向盘的握点上（握点来自同一次 resolveLimbPose，方向盘围着两个掌心画）；tap_card：只有右手换成捏卡。
 * - busWork：岗位切换、每班进度、制服派生，以及 C01–C05 应找多少（tender − price，并与目录交叉核对）。
 */
import { describe, expect, it } from 'vitest';
import { BUS_CLERK_TASKS, BUS_CLERK_TASKS_PER_SHIFT, BUS_DRIVER_TASKS } from '../../../../shared/bus_company/bus';
import type { BusClerkOrderDto, BusWorkTaskDto } from '../../../../shared/protocol';
import {
  busDriverSignUpOpen,
  busFleetDisplay,
  busUniformFor,
  busWork,
  clerkChangeOf,
  clerkTaskDefOf,
} from '../../../src/core/scene/bus_company/busWork';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { SLOTS, type NpcUniform } from '../../../src/core/types';
import { renderCharacter4DirInner, renderCharacterSVG, steeringWheelOf } from '../../../src/renderers/actor/character';
import { PALM_OFFSET, resolveLimbPose, type HandAnchor, type LimbPose } from '../../../src/renderers/actor/limbs';
import { humanActorArtKey } from '../../../src/ui/scene/actor/worldActorNode';
import { BUS_CABIN_MAP, BUS_DRIVER_SEAT } from '../../../src/core/scene/bus_company/busCabinMap';
import { BUS_VIEW_POSES, BUS_BODY } from '../../../src/core/scene/bus_company/busViewPose';
import { WORLD_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';
import { humanPresetLook } from '../../../src/core/actor/humanLooks';
import { loadContent } from '../../helpers';

const content = loadContent();
const look = (over: Partial<Record<string, string>> = {}, bodyType: 'girl' | 'boy' = 'girl') => ({
  appearance: { skin: 'peach' as const, eyes: 'violet' as const, bodyType },
  outfit: { ...DEFAULT_OUTFIT, ...over },
});
const FACINGS = ['down', 'up', 'left', 'right'] as const;
const POSES = [
  { pose: 'stand' as const },
  { pose: 'sit' as const },
  { pose: 'sit' as const, floorSit: true },
];
const OTHER_UNIFORMS: readonly NpcUniform[] = [
  'mayor',
  'supermarket',
  'supermarket_staff',
  'food_staff',
  'bakery',
  'hair_salon',
  'boutique',
  'security_guard',
  'bank_teller_f',
  'bank_teller_m',
];

const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

/** 从真正画出来的手反算掌心（与 doc47Limbs.test.ts 同一套读法） */
function drawnPalm(svg: string, side: 'left' | 'right'): { x: number; y: number; grip: string } | null {
  const m = svg.match(
    new RegExp(`class="layer-hand" data-hand="${side}" data-grip="(\\w+)"[^>]*transform="translate\\(([-\\d.]+) ([-\\d.]+)\\) rotate\\(([-\\d.]+)\\) scale\\(([-\\d.]+) ([-\\d.]+)\\)"`),
  );
  if (!m) return null;
  const rad = (Number(m[4]) * Math.PI) / 180;
  return { grip: m[1]!, x: Number(m[2]) - Math.sin(rad) * PALM_OFFSET * Number(m[6]), y: Number(m[3]) + Math.cos(rad) * PALM_OFFSET * Number(m[6]) };
}

const palmOf = (pose: LimbPose, side: 'left' | 'right'): HandAnchor => pose.hands[side];

describe('48 号 §7：公交制服', () => {
  it('两套制服在女孩 / 男孩、正面 / 背面 / 侧面、站立 / 坐姿 / 盘坐都画得出来，并且带着标记', () => {
    for (const uniform of ['bus_clerk', 'bus_driver'] as const) {
      for (const bodyType of ['girl', 'boy'] as const) {
        for (const facing of FACINGS) {
          for (const p of POSES) {
            const svg = renderCharacterSVG(look({}, bodyType), content, { uniform, facing, ...p });
            expect(svg, `${uniform}/${bodyType}/${facing}/${p.pose}/${p.floorSit ? 'floor' : ''}`).toContain(`data-uniform="${uniform}"`);
            expect(svg).toContain(`data-uniform-hat="${uniform}"`);
            expect(svg).toContain('class="layer-hand"');
          }
        }
        // 四向一次画好（世界人物节点用的就是这一份）：三个方向各带标记
        const four = renderCharacter4DirInner(look({}, bodyType), content, { uniform });
        expect(four.match(new RegExp(`data-uniform="${uniform}"`, 'g')), `${uniform}/${bodyType}`).toHaveLength(3);
      }
    }
  });

  it('售票员：天蓝衬衣、粉色领结、深蓝裙 / 裤、小帽、胸牌；司机：海军蓝上衣、金扣、藏青裤、大檐帽、胸牌', () => {
    for (const bodyType of ['girl', 'boy'] as const) {
      const clerk = renderCharacterSVG(look({}, bodyType), content, { uniform: 'bus_clerk' });
      expect(clerk).toContain('fill="#7DD3FC"');
      expect(clerk).toContain('fill="#F472B6"');
      expect(clerk).toContain('fill="#1E3A8A"');
      expect(clerk).toContain('data-uniform-hat="bus_clerk"');
      // 胸牌与领结只在制服覆盖层里出现
      const overlay = clerk.slice(clerk.indexOf('class="layer-uniform"'), clerk.indexOf('class="layer-hand"'));
      expect(overlay).toContain('fill="#FEF08A"');
      expect(overlay).toContain('fill="#F472B6"');
      const driver = renderCharacterSVG(look({}, bodyType), content, { uniform: 'bus_driver' });
      const jacket = driver.slice(driver.indexOf('class="layer-uniform"'), driver.indexOf('class="layer-hand"'));
      expect(jacket).toContain('fill="#1E3A8A"');
      expect(jacket).toContain('fill="#FDE047"');
      expect(jacket).toContain('fill="#0F172A"');
      expect(jacket).toContain('fill="#FEF08A"');
      expect(driver).toContain('data-uniform-hat="bus_driver"');
      // 背面 / 侧面：衣裤都换成制服颜色
      const back = renderCharacterSVG(look({}, bodyType), content, { uniform: 'bus_clerk', facing: 'up' });
      expect(back).toContain('fill="#7DD3FC"');
      expect(back).toContain('fill="#1E3A8A"');
      const side = renderCharacterSVG(look({}, bodyType), content, { uniform: 'bus_driver', facing: 'right' });
      expect(side).toContain('fill="#1E3A8A"');
      expect(side).toContain('fill="#172554"');
    }
    // 女孩穿自己的粉色公主裙时，背面 / 侧面不再露出自己的裙子颜色
    const pink = look({ dress: 'dress_pink' });
    for (const facing of ['up', 'right'] as const) {
      const svg = renderCharacterSVG(pink, content, { uniform: 'bus_clerk', facing });
      const body = svg.slice(svg.indexOf('class="layer-back-body" data-uniform') >= 0 ? svg.indexOf('class="layer-back-body" data-uniform') : svg.indexOf('class="layer-side-body" data-uniform'));
      expect(body.slice(0, 900), facing).not.toContain('url(#dressGrad_');
    }
  });

  it('戴着皇冠的角色穿公交制服：画制服帽、不画皇冠（皇冠压在帽子上面，帽子和皇冠都不像话）；别的工作服和不穿制服时皇冠照画', () => {
    // 默认的公主造型就戴着皇冠；不穿制服时没有制服帽
    const plain = renderCharacterSVG(look(), content, {});
    expect(plain).toContain('layer-crown');
    expect(plain).not.toContain('data-uniform-hat');
    for (const uniform of ['bus_clerk', 'bus_driver'] as const) {
      for (const facing of FACINGS) {
        const svg = renderCharacterSVG(look(), content, { uniform, facing });
        expect(svg, `${uniform}/${facing}`).toContain(`data-uniform-hat="${uniform}"`);
        expect(svg, `${uniform}/${facing}`).not.toContain('layer-crown');
      }
    }
    // 别的工作服（超市，没有帽子）和戴帽子的保安：皇冠的画法和原来一样
    for (const uniform of ['supermarket', 'security_guard', undefined] as const) {
      for (const facing of FACINGS) expect(renderCharacterSVG(look(), content, { uniform, facing }), `${uniform}/${facing}`).toContain('layer-crown');
    }
  });

  it('其它 10 套制服和不穿制服的画面不变：原来的标记还在，公交标记不会出现', () => {
    for (const uniform of [...OTHER_UNIFORMS, undefined]) {
      for (const bodyType of ['girl', 'boy'] as const) {
        for (const facing of FACINGS) {
          const svg = renderCharacterSVG(look({}, bodyType), content, { uniform, facing });
          expect(svg).not.toContain('data-uniform="bus_');
          expect(svg).not.toContain('data-uniform-hat="bus_');
        }
      }
    }
    const front = (uniform: NpcUniform) => renderCharacterSVG(look(), content, { uniform });
    expect(front('supermarket_staff')).toContain('data-uniform="supermarket_staff"');
    expect(front('food_staff')).toContain('data-uniform="food_staff"');
    expect(front('security_guard')).toContain('data-uniform="security_guard"');
    expect(front('bank_teller_m')).toContain('data-uniform="bank_teller_m"');
    expect(front('bank_teller_f')).toContain('data-uniform="bank_teller_f"');
    expect(front('security_guard')).toContain('data-uniform-hat="security_guard"');
    expect(front('bakery')).toContain('fill="#FFFDF5"');
    expect(renderCharacterSVG(look(), content, {})).not.toContain('class="layer-uniform"');
  });

  it('制服不是玩家拥有的衣服：物品目录里没有它，穿着制服不改动存档里的穿搭', () => {
    for (const id of ['bus_clerk', 'bus_driver']) expect(content.item(id), id).toBeUndefined();
    const outfit = { ...DEFAULT_OUTFIT };
    const svg = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit }, content, { uniform: 'bus_clerk' });
    expect(svg).toContain('data-uniform="bus_clerk"');
    expect(outfit).toEqual(DEFAULT_OUTFIT);
    // 人物节点的外观 key 包含制服：穿上 / 脱下各画各的，不共用缓存
    expect(humanActorArtKey({ look: { appearance: outfit && { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit }, uniform: 'bus_clerk' })).not.toBe(
      humanActorArtKey({ look: { appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit } }),
    );
    expect(humanActorArtKey({ look: { appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit }, uniform: 'bus_driver' })).not.toBe(
      humanActorArtKey({ look: { appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit }, uniform: 'bus_clerk' }),
    );
    for (const slot of SLOTS) expect(outfit[slot], slot).toBe(DEFAULT_OUTFIT[slot]);
  });
});

describe('48 号 §11：司机握方向盘与刷卡手势', () => {
  it('车厢向右坐，驾驶员双手在身体前方握住同一只侧立的方向盘', () => {
    const facing = BUS_DRIVER_SEAT.facing;
    const driver = humanPresetLook(content, 'citizen_adult_man_2')!;
    expect(facing).toBe('right');
    const east = BUS_VIEW_POSES[0];
    expect(east.facing).toBe(facing);
    expect(east.driver!.x).toBeGreaterThan(east.door.x + east.door.width / 2);
    expect(east.windows.every(w => w.x < east.door.x - east.door.width / 2)).toBe(true);
    expect(BUS_CABIN_MAP.seats.every(s => s.facing === facing)).toBe(true);
    const opts = { facing, pose: 'sit', bodyProfile: driver.bodyProfile, gesture: 'steer', uniform: 'bus_driver' } as const;
    const pose = resolveLimbPose({ ...opts, bodyType: driver.look.appearance.bodyType ?? 'boy' });
    const wheel = steeringWheelOf(pose)!;
    expect(wheel.cx).toBeGreaterThan(180);
    // At full town scale the driver's palms and wheel still fit inside the cab window.
    for (const hand of [pose.hands.left, pose.hands.right]) {
      expect(east.driver!.x + (hand.palm.x - 160) * WORLD_ACTOR_SCALE).toBeLessThan(BUS_BODY.cabPane.end);
      expect(east.driver!.y + (hand.palm.y - 145) * WORLD_ACTOR_SCALE).toBeLessThan(east.ground - BUS_BODY.paneBottom);
    }
    expect(wheel.ry).toBeGreaterThan(wheel.rx);
    expect(pose.hands.left.palm.x).toBeGreaterThan(pose.hands.left.arm.shoulder.x);
    expect(pose.hands.right.palm.x).toBeGreaterThan(pose.hands.right.arm.shoulder.x);
    const svg = renderCharacterSVG(driver.look, content, opts);
    expect(svg).toContain('is-seated-side');
    expect(svg.match(/data-gesture-prop="steering_wheel"/g)).toHaveLength(1);
    for (const seat of BUS_CABIN_MAP.seats) {
      const rider = renderCharacterSVG(look(), content, { facing: seat.facing, pose: 'sit' });
      expect(rider).toContain('is-seated-side');
      expect(rider).not.toContain('is-seated-front');
    }
  });
  it('steer：两只手都由肩到握点生成，掌心正好落在方向盘的左右握点上；方向盘围着两个掌心画', () => {
    for (const bodyType of ['girl', 'boy'] as const) {
      for (const pose of ['stand', 'sit'] as const) {
        const limb = resolveLimbPose({ facing: 'down', pose, bodyType, gesture: 'steer' });
        expect(limb.gestureArms, `${bodyType}/${pose}`).toEqual({ a: true, b: true });
        const wheel = steeringWheelOf(limb)!;
        // 正面：解剖右手在画布左，解剖左手在画布右
        expect(limb.hands.right.palm.x, `${bodyType}/${pose}`).toBeCloseTo(wheel.cx - wheel.rx, 6);
        expect(limb.hands.left.palm.x, `${bodyType}/${pose}`).toBeCloseTo(wheel.cx + wheel.rx, 6);
        expect(limb.hands.right.palm.y).toBeCloseTo(wheel.cy, 6);
        expect(limb.hands.left.palm.y).toBeCloseTo(wheel.cy, 6);
        expect(wheel.cx).toBeCloseTo(160, 6);
        // 胸前高度：肩在 208–210，握点在 236–238
        expect(wheel.cy).toBeGreaterThan(225);
        expect(wheel.cy).toBeLessThan(245);
        // 腕 = 肩到握点的真实手臂末端，掌心 = 腕 + 手指方向 × 掌长
        for (const side of ['left', 'right'] as const) {
          const h = palmOf(limb, side);
          expect(h.arm.wrist).toEqual(h.wrist);
          expect(Math.hypot(h.arm.dir.x, h.arm.dir.y)).toBeCloseTo(1, 5);
        }
      }
    }
    // 儿童体型：手掌按体型缩放，掌心仍在握点上
    const kid = resolveLimbPose({ facing: 'down', pose: 'sit', bodyType: 'girl', bodyProfile: 'young_girl', gesture: 'steer' });
    const kidWheel = steeringWheelOf(kid)!;
    expect(dist(kid.hands.left.palm, { x: kidWheel.cx + kidWheel.rx, y: kidWheel.cy })).toBeLessThan(0.001);
    expect(dist(kid.hands.right.palm, { x: kidWheel.cx - kidWheel.rx, y: kidWheel.cy })).toBeLessThan(0.001);
    expect(kid.limbScale).toBeLessThan(1);
  });

  it('steer 画出来：两只手都是 steering 握持、手指压在轮圈之上，轮圈穿过两个掌心', () => {
    const svg = renderCharacterSVG(look(), content, { pose: 'sit', gesture: 'steer' });
    expect(svg).toContain('data-gesture="steer"');
    expect(svg).toContain('data-gesture-prop="steering_wheel"');
    const m = /data-gesture-prop="steering_wheel">\s*<ellipse cx="([\d.]+)" cy="([\d.]+)" rx="([\d.]+)" ry="([\d.]+)"/.exec(svg)!;
    const [cx, cy, rx, ry] = m.slice(1).map(Number) as [number, number, number, number];
    for (const side of ['left', 'right'] as const) {
      const palm = drawnPalm(svg, side)!;
      expect(palm.grip, side).toBe('steering');
      // 坐标在标记里只保留一位小数
      expect(((palm.x - cx) / rx) ** 2 + ((palm.y - cy) / ry) ** 2, side).toBeCloseTo(1, 2);
    }
    // 掌心层 → 方向盘 → 手指层
    expect(svg.indexOf('class="layer-hand" data-hand="right" data-grip="steering"')).toBeLessThan(svg.indexOf('data-gesture-prop="steering_wheel"'));
    expect(svg.indexOf('data-gesture-prop="steering_wheel"')).toBeLessThan(svg.indexOf('class="layer-hand-fingers" data-hand="right" data-grip="steering"'));
    // 身体层里不再多画一对手臂
    expect(svg.match(/class="layer-hand" data-hand="/g)).toHaveLength(2);
  });

  it('tap_card：只有解剖右手换成捏卡的姿势，左手保持原样；卡片下沿就在右掌心', () => {
    const plain = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl' });
    const limb = resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl', gesture: 'tap_card' });
    expect(limb.gestureArms).toEqual({ a: true, b: false });
    expect(limb.hands.left).toEqual(plain.hands.left);
    expect(limb.hands.right.palm).not.toEqual(plain.hands.right.palm);
    // 右手举在胸前（比自然下垂高），仍在身体外侧
    expect(limb.hands.right.palm.y).toBeLessThan(plain.hands.right.palm.y);
    expect(limb.hands.right.palm.x).toBeGreaterThan(40);
    expect(limb.hands.right.palm.x).toBeLessThan(160);

    const svg = renderCharacterSVG(look(), content, { gesture: 'tap_card' });
    expect(svg).toContain('data-gesture="tap_card"');
    expect(svg).toContain('data-gesture-prop="bus_card"');
    expect(drawnPalm(svg, 'right')!.grip).toBe('pinch');
    expect(drawnPalm(svg, 'left')!.grip).toBe('relaxed');
    const at = /data-gesture-prop="bus_card" transform="translate\(([\d.]+) ([\d.]+)\)/.exec(svg)!;
    const palm = drawnPalm(svg, 'right')!;
    expect(dist({ x: Number(at[1]), y: Number(at[2]) }, palm)).toBeLessThan(0.2);
    expect(svg.match(/class="layer-hand" data-hand="/g)).toHaveLength(2);
    // 男孩身形同样成立
    const boy = renderCharacterSVG(look({}, 'boy'), content, { gesture: 'tap_card' });
    expect(drawnPalm(boy, 'right')!.grip).toBe('pinch');
    expect(drawnPalm(boy, 'left')!.grip).toBe('relaxed');
  });

  it('无手势两手下垂，抚摸只接管解剖左臂，背侧视图保留驾驶与刷卡手势', () => {
    for(const bodyType of ['girl','boy'] as const) {
      const base={facing:'down',pose:'stand',bodyType} as const;
      const idle=resolveLimbPose(base),pat=resolveLimbPose({...base,gesture:'pat'});
      expect(idle.gestureArms).toEqual({a:false,b:false});
      expect(pat.hands.left.wrist.x).toBeGreaterThan(idle.hands.left.wrist.x);
      expect(pat.hands.right).toEqual(idle.hands.right);
    }
    expect(resolveLimbPose({ facing: 'down', pose: 'stand', bodyType: 'girl', gesture: 'cover_eyes' }).gestureArms).toEqual({ a: true, b: true });
    for (const gesture of ['steer', 'tap_card'] as const) {
      for (const facing of ['up', 'left', 'right'] as const) {
        expect(() => renderCharacterSVG(look(), content, { gesture, facing, pose: 'sit' }), `${gesture}/${facing}`).not.toThrow();
      }
    }
  });

  it('steer 侧视（公交司机朝右/朝左）：双手与轮圈收进同一 data-gesture="steer" 组，全图仍恰好两只 layer-hand', () => {
    for (const facing of ['right', 'left'] as const) {
      const svg = renderCharacterSVG(look(), content, { pose: 'sit', facing, gesture: 'steer', uniform: 'bus_driver' });
      expect(svg.match(/class="layer-hand"/g), facing).toHaveLength(2);
      expect(svg.match(/data-gesture-prop="steering_wheel"/g), facing).toHaveLength(1);
      const start = svg.indexOf('<g class="layer-gesture" data-gesture="steer">');
      expect(start, facing).toBeGreaterThanOrEqual(0);
      const wheelIdx = svg.indexOf('data-gesture-prop="steering_wheel"', start);
      const p1 = svg.indexOf('class="layer-hand"', start);
      const p2 = svg.indexOf('class="layer-hand"', p1 + 1);
      const f1 = svg.indexOf('class="layer-hand-fingers"', wheelIdx);
      const f2 = svg.indexOf('class="layer-hand-fingers"', f1 + 1);
      expect(p1, facing).toBeGreaterThan(start);
      expect(p2, facing).toBeGreaterThan(p1);
      expect(wheelIdx, facing).toBeGreaterThan(p2);
      expect(f1, facing).toBeGreaterThan(wheelIdx);
      expect(f2, facing).toBeGreaterThan(f1);
      expect(svg.slice(p1, svg.indexOf('>', p1))).toContain('data-grip="steering"');
      expect(svg.slice(p2, svg.indexOf('>', p2))).toContain('data-grip="steering"');
    }
  });
});

describe('48 号 §7：公交工作岗位状态（busWork）', () => {
  const clerkTask = (over: Partial<BusWorkTaskDto> = {}): BusWorkTaskDto => ({
    taskId: 'bwt_c1',
    job: 'clerk',
    taskKey: 'C01',
    wage: 2,
    routeId: null,
    busId: null,
    issuedAt: 1,
    expiresAt: 2,
    order: { productId: 'bus_cash_single', tender: 5, price: 3 },
    ...over,
  });
  const driverTask = (over: Partial<BusWorkTaskDto> = {}): BusWorkTaskDto => ({
    taskId: 'bwt_d1',
    job: 'driver',
    taskKey: 'D01',
    wage: 8,
    routeId: 'bus_1',
    busId: null,
    issuedAt: 1,
    expiresAt: 2,
    order: null,
    ...over,
  });

  it('售票员：入职 → 穿制服 → 交回一单进度 +1 → 下一单 → 下班换回穿搭；同班保留进度，换班清零', () => {
    busWork.reset();
    const seen: string[] = [];
    const off = busWork.subscribe(() => seen.push(`${busWork.get().role}/${busWork.get().clerkDone}/${busWork.get().clerkTask?.taskKey ?? '-'}`));
    expect(busWork.get()).toEqual({ role: 'none', clerkTask: null, clerkDone: 0, driverTask: null });
    expect(busUniformFor(busWork.get())).toBeUndefined();

    expect(busWork.startClerk(clerkTask(), '2026-12-11#am')).toBe(true);
    expect(busWork.get().role).toBe('clerk');
    expect(busWork.get().clerkTask).toEqual({ taskId: 'bwt_c1', taskKey: 'C01', order: { productId: 'bus_cash_single', tender: 5, price: 3 } });
    expect(busUniformFor(busWork.get())).toBe('bus_clerk');

    busWork.completeClerkOrder();
    expect(busWork.get()).toMatchObject({ role: 'clerk', clerkTask: null, clerkDone: 1 });
    busWork.startClerk(clerkTask({ taskId: 'bwt_c2', taskKey: 'C02', wage: 3, order: { productId: 'bus_pass_4', tender: 20, price: 10 } }), '2026-12-11#am');
    expect(busWork.get().clerkDone).toBe(1);
    busWork.completeClerkOrder();
    expect(busWork.get().clerkDone).toBe(2);
    busWork.clearClerkTask();
    expect(busWork.get()).toMatchObject({ role: 'clerk', clerkTask: null, clerkDone: 2 });

    busWork.endClerk();
    expect(busWork.get()).toMatchObject({ role: 'none', clerkTask: null, clerkDone: 2 });
    expect(busUniformFor(busWork.get())).toBeUndefined();
    // 同一班再入职接着数；换了班从 0 数
    busWork.startClerk(clerkTask({ taskId: 'bwt_c3' }), '2026-12-11#am');
    expect(busWork.get().clerkDone).toBe(2);
    busWork.startClerk(clerkTask({ taskId: 'bwt_c4' }), '2026-12-11#pm');
    expect(busWork.get().clerkDone).toBe(0);
    expect(seen).toContain('clerk/1/-');
    expect(seen).toContain('none/2/-');
    const before = seen.length;
    busWork.endClerk();
    expect(seen.length).toBe(before + 1);
    // 取消订阅后不再收到通知
    off();
    busWork.startClerk(clerkTask({ taskId: 'bwt_c5' }), '2026-12-11#pm');
    busWork.endClerk();
    expect(seen.length).toBe(before + 1);
    busWork.reset();
    expect(busWork.get()).toEqual({ role: 'none', clerkTask: null, clerkDone: 0, driverTask: null });
  });

  it('司机：接单 → 穿制服 → 绑定车辆 → 跑完换回穿搭；售票员和司机不会同时在岗', () => {
    busWork.reset();
    expect(busWork.startDriver(driverTask())).toBe(true);
    expect(busWork.get()).toEqual({ role: 'driver', clerkTask: null, clerkDone: 0, driverTask: { taskId: 'bwt_d1', routeId: 'bus_1', wage: 8, busId: null } });
    expect(busUniformFor(busWork.get())).toBe('bus_driver');
    busWork.bindDriverBus('bus_101');
    expect(busWork.get().driverTask?.busId).toBe('bus_101');
    busWork.endDriver();
    expect(busWork.get()).toEqual({ role: 'none', clerkTask: null, clerkDone: 0, driverTask: null });

    // 工种不符的任务不接；同一时刻只有一张任务
    expect(busWork.startClerk(driverTask())).toBe(false);
    expect(busWork.startDriver(clerkTask())).toBe(false);
    busWork.startClerk(clerkTask(), '2026-12-11#am');
    busWork.startDriver(driverTask({ taskId: 'bwt_d2', routeId: 'bus_2', taskKey: 'D02', wage: 12 }));
    expect(busWork.get().clerkTask).toBeNull();
    expect(busWork.get().role).toBe('driver');
    busWork.startClerk(clerkTask(), '2026-12-11#am');
    expect(busWork.get().driverTask).toBeNull();
    // 进度封顶：每班最多 3 单
    for (let i = 0; i < 5; i += 1) busWork.completeClerkOrder();
    expect(busWork.get().clerkDone).toBe(BUS_CLERK_TASKS_PER_SHIFT);
    busWork.reset();
  });

  it('C01–C05 应找多少：tender − price，并与目录交叉核对；目录里没有的订单返回 null', () => {
    const expected: Readonly<Record<string, number>> = { C01: 2, C02: 10, C03: 28, C04: 10, C05: 0 };
    expect(BUS_CLERK_TASKS.map((t) => t.id)).toEqual(['C01', 'C02', 'C03', 'C04', 'C05']);
    for (const def of BUS_CLERK_TASKS) {
      expect(def.change, def.id).toBe(def.tender - def.price);
      expect(clerkChangeOf({ productId: def.productId, tender: def.tender, price: def.price }), def.id).toBe(expected[def.id]);
      expect(clerkTaskDefOf(def.id), def.id).toMatchObject({ kind: def.kind, wage: def.wage, productId: def.productId });
    }
    expect(clerkTaskDefOf('C05')?.kind).toBe('top_up');
    expect(clerkTaskDefOf('C99')).toBeNull();
    // 服务端下发给玩家的订单只有「买什么、递来多少、应收多少」，没有 change（找零要玩家自己算）
    const order: BusClerkOrderDto = { productId: 'bus_cash_single', tender: 5, price: 3 };
    expect(Object.keys(order)).toEqual(['productId', 'tender', 'price']);
    expect(clerkChangeOf({ productId: 'bus_pass_4', tender: 20, price: 22 })).toBeNull();
    expect(clerkChangeOf({ productId: null, tender: 5, price: 3 })).toBeNull();
    expect(clerkChangeOf({ productId: 'bus_pass_10', tender: 50, price: 40 })).toBeNull();
  });

  it('司机班次：21:45 之后不再新接；调度板上的 4 辆车按营业表显示在路上 / 在车库', () => {
    expect(BUS_DRIVER_TASKS.map((t) => [t.routeId, t.wage])).toEqual([['bus_1', 8], ['bus_2', 12]]);
    expect(busDriverSignUpOpen(6 * 60 + 59)).toBe(false);
    expect(busDriverSignUpOpen(7 * 60)).toBe(true);
    expect(busDriverSignUpOpen(21 * 60 + 44)).toBe(true);
    expect(busDriverSignUpOpen(21 * 60 + 45)).toBe(false);
    expect(busDriverSignUpOpen(22 * 60)).toBe(false);
    const noon = busFleetDisplay(12 * 60);
    expect(noon.map((b) => [b.busId, b.routeId, b.onRoad])).toEqual([
      ['bus_101', 'bus_1', true],
      ['bus_102', 'bus_1', true],
      ['bus_201', 'bus_2', true],
      ['bus_202', 'bus_2', true],
    ]);
    expect(busFleetDisplay(23 * 60).every((b) => !b.onRoad)).toBe(true);
    expect(busFleetDisplay(6 * 60 + 30).every((b) => !b.onRoad)).toBe(true);
  });
});
