/**
 * 57 号 R2 / C15：唯一的角色姿态快照构建（npcProjection.actorPoseSnapshot）与它的两个消费者
 * （SceneRenderer.addActor / updateActor、worldActorNode 的画布 / 比例 / 部件）。
 *
 * - 纯函数规则：真实脚点、sortY、朝向、翻转、姿态锁、画面比例、包围盒、trace 引用不复制；
 * - 和六个场景今天手拼的投影逐项相等（银行主角 / 跟随宠物 / 小镇动物 / 公交职员 / 小屋主角与宠物 / 居民层）——场景换用快照是纯重构；
 * - 渲染器经快照写出的 DOM 和手拼路径完全一样；trace 进记录、scale 不进；包围盒没变不动空间索引；
 * - 居民层（SceneNpcLayer）用上快照，且同一帧运行服务只推进一次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FacingDir } from '../../../src/core/types';
import { SceneNpcLayer, actorPoseSnapshot } from '../../../src/ui/scene/actor/npcProjection';
import { worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { SceneRenderer, type ActorPoseSnapshot } from '../../../src/ui/scene/rendering/sceneRenderer';
import type { ActorGaitState } from '../../../src/ui/scene/movement/footprintLayer';
import {
  HUMAN_ART,
  PET_ACTOR_SCALE,
  PET_ART,
  WORLD_ACTOR_SCALE,
  actorScaleOf,
  actorSubparts,
  actorWorldBounds,
  type ActorArtKind,
} from '../../../src/ui/scene/actor/worldActorNode';
import { makeEntityNode, makeWorldSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const WALK: ActorGaitState = { kind: 'walk', phase: 0.25, blend: 0 };
const RUN: ActorGaitState = { kind: 'run', phase: 0.5, blend: 0 };

const dirOf = (dx: number, dy: number): FacingDir => (Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy < 0 ? 'up' : 'down');

/** 快照里会写进渲染记录的那部分（和场景手拼的 update 字段一一对应；trace / bounds 由快照自己带上） */
function renderFields(pose: ActorPoseSnapshot): Record<string, unknown> {
  return {
    x: pose.x,
    y: pose.y,
    sortY: pose.sortY,
    facing: pose.facing,
    flipX: pose.flipX,
    walking: pose.walking,
    jogging: pose.jogging,
    skipping: pose.skipping,
    poseLocked: pose.poseLocked,
    gait: pose.gait,
  };
}

describe('57 号 R2：actorPoseSnapshot 纯函数规则', () => {
  it('真实脚点就是 x / y，sortY 默认等于脚点；朝左才翻转；trace 默认共用空数组、传了就原样引用', () => {
    const still = actorPoseSnapshot({ id: 'player', x: 100, y: 200, facing: 'right', walking: false });
    expect(still).toMatchObject({ id: 'player', x: 100, y: 200, sortY: 200, facing: 'right', flipX: 1, walking: false, poseLocked: false, gait: null });
    expect(still.trace).toEqual([]);
    expect(still.jogging).toBeUndefined();
    expect(still.skipping).toBeUndefined();
    const again = actorPoseSnapshot({ id: 'player', x: 100, y: 200, facing: 'right', walking: false });
    expect(again.trace).toBe(still.trace);

    const trace = [{ x: 90, y: 200 }, { x: 100, y: 190 }];
    const moving = actorPoseSnapshot({ id: 'player', x: 100, y: 190, facing: 'left', walking: true, jogging: true, skipping: false, gait: RUN, trace });
    expect(moving).toMatchObject({ x: 100, y: 190, sortY: 190, facing: 'left', flipX: -1, walking: true, jogging: true, skipping: false, gait: RUN });
    expect(moving.trace).toBe(trace);
  });

  it('不在走时朝 idleFacing（宠物 / 动物停下回正面），走动时朝 facing；正面时的 downFlip 只在朝下时生效', () => {
    const pet = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 10, y: 20, facing: 'left', idleFacing: 'down', walking: false });
    expect(pet).toMatchObject({ facing: 'down', flipX: 1 });
    const petWalking = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 10, y: 20, facing: 'left', idleFacing: 'down', walking: true });
    expect(petWalking).toMatchObject({ facing: 'left', flipX: -1 });
    const petRight = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 10, y: 20, facing: 'right', idleFacing: 'down', walking: true });
    expect(petRight).toMatchObject({ facing: 'right', flipX: 1 });
    // 小屋：做过「面向小伙伴」手势后正面可以保持镜像，朝其他方向不受影响
    expect(actorPoseSnapshot({ id: 'player', x: 0, y: 0, facing: 'down', walking: false, downFlip: -1 })).toMatchObject({ facing: 'down', flipX: -1 });
    expect(actorPoseSnapshot({ id: 'player', x: 0, y: 0, facing: 'left', walking: false, downFlip: -1 })).toMatchObject({ facing: 'left', flipX: -1 });
    expect(actorPoseSnapshot({ id: 'player', x: 0, y: 0, facing: 'right', walking: true, downFlip: -1 })).toMatchObject({ facing: 'right', flipX: 1 });
  });

  it('姿态锁：保留传入朝向（座位朝向）、步态为 null，位置照传（渲染器按 poseLocked 不覆盖）；sortY / liftY 覆盖只动它们各自那一个', () => {
    const seated = actorPoseSnapshot({ id: 'player', x: 695, y: 292, facing: 'up', walking: true, jogging: true, skipping: true, gait: RUN, poseLocked: true });
    expect(seated).toMatchObject({ x: 695, y: 292, sortY: 292, facing: 'up', flipX: 1, walking: true, jogging: true, skipping: true, poseLocked: true, gait: null });
    expect(actorPoseSnapshot({ id: 'player', x: 695, y: 292, facing: 'left', walking: false, poseLocked: true })).toMatchObject({ facing: 'left', flipX: -1, gait: null });
    const busSeat = actorPoseSnapshot({ id: 'player', x: 300, y: 250, facing: 'down', walking: false, poseLocked: true, sortY: 254 });
    expect(busSeat).toMatchObject({ x: 300, y: 250, sortY: 254 });
    // 小屋宠物趴在床上：画面抬到表面（y 减抬高量），排序仍按脚点
    const lifted = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 500, y: 300, facing: 'left', idleFacing: 'down', walking: false, liftY: 40, sortY: 312 });
    expect(lifted).toMatchObject({ x: 500, y: 260, sortY: 312, facing: 'down', flipX: 1 });
  });

  it('scale / bounds：人物 320×400 画布 × 0.265、宠物 100×100 画布 × 0.54，包围盒相对脚点；可覆盖', () => {
    expect(WORLD_ACTOR_SCALE).toBe(0.265);
    expect(PET_ACTOR_SCALE).toBe(0.54);
    expect(actorScaleOf('human')).toBe(WORLD_ACTOR_SCALE);
    expect(actorScaleOf('pet')).toBe(PET_ACTOR_SCALE);
    expect(actorWorldBounds('human')).toEqual({ offsetX: -HUMAN_ART.footX * 0.265, offsetY: -HUMAN_ART.footY * 0.265, width: 320 * 0.265, height: 400 * 0.265 });
    expect(actorWorldBounds('pet')).toEqual({ offsetX: -PET_ART.footX * 0.54, offsetY: -PET_ART.footY * 0.54, width: 100 * 0.54, height: 100 * 0.54 });
    expect(actorWorldBounds('human').offsetY + actorWorldBounds('human').height).toBeCloseTo(11.66, 2);
    expect(actorScaleOf('pet' as ActorArtKind)).toBe(PET_ACTOR_SCALE);
    const human = actorPoseSnapshot({ id: 'player', x: 0, y: 0, facing: 'down', walking: false });
    expect(human.scale).toBe(WORLD_ACTOR_SCALE);
    expect(human.bounds).toEqual(actorWorldBounds('human'));
    const pet = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 0, y: 0, facing: 'down', walking: false });
    expect(pet.scale).toBe(PET_ACTOR_SCALE);
    expect(pet.bounds).toEqual(actorWorldBounds('pet'));
    const big = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 0, y: 0, facing: 'down', walking: false, scale: 1 });
    expect(big.bounds).toEqual({ offsetX: -50, offsetY: -100, width: 100, height: 100 });
    const custom = { offsetX: -40, offsetY: -120, width: 80, height: 126 };
    expect(actorPoseSnapshot({ id: 'npc', x: 0, y: 0, facing: 'down', walking: false, bounds: custom }).bounds).toBe(custom);
  });
});

describe('57 号 R2：快照和六个场景手拼的投影逐项相等（场景换用快照是纯重构）', () => {
  it('银行 / 小镇 / 超市 / 美容院 / 公交公司的主角：朝向、翻转、走跑蹦、姿态锁、步态', () => {
    const cases: Array<{ dir: FacingDir; walking: boolean; jogging: boolean; skip: boolean; seated: boolean }> = [
      { dir: 'left', walking: true, jogging: false, skip: false, seated: false },
      { dir: 'right', walking: true, jogging: true, skip: false, seated: false },
      { dir: 'up', walking: true, jogging: false, skip: true, seated: false },
      { dir: 'down', walking: false, jogging: false, skip: false, seated: false },
      { dir: 'left', walking: false, jogging: false, skip: false, seated: true },
    ];
    for (const c of cases) {
      const gait = c.seated ? null : WALK;
      // scenes/bank.ts paintPlayer 的字面写法（小镇 / 超市 / 美容院 / 公交公司的主角也是这一套）
      const hand = {
        x: 478,
        y: 280,
        sortY: 280,
        facing: c.seated ? 'down' : c.dir,
        flipX: !c.seated && c.dir === 'left' ? (-1 as const) : (1 as const),
        walking: c.walking,
        jogging: c.jogging,
        skipping: c.walking && c.skip,
        poseLocked: c.seated,
        gait,
      };
      const pose = actorPoseSnapshot({
        id: 'player',
        x: 478,
        y: 280,
        facing: c.seated ? 'down' : c.dir,
        walking: c.walking,
        jogging: c.jogging,
        skipping: c.walking && c.skip,
        poseLocked: c.seated,
        gait,
      });
      expect(renderFields(pose)).toEqual(hand);
    }
    // 公交公司：坐到椅子上时排序脚点 +4
    const busSeated = actorPoseSnapshot({ id: 'player', x: 300, y: 250, facing: 'down', walking: false, poseLocked: true, sortY: 254 });
    expect(busSeated).toMatchObject({ x: 300, y: 250, sortY: 254, facing: 'down', flipX: 1, walking: false, poseLocked: true, gait: null });
    // 公交公司职员（paintActor）：没坐时和主角同一条规则
    const clerk = actorPoseSnapshot({ id: 'npc:clerk', x: 300, y: 250, facing: 'right', walking: true, gait: WALK });
    expect(clerk).toMatchObject({ sortY: 250, facing: 'right', flipX: 1, walking: true, poseLocked: false, gait: WALK });
  });

  it('跟随宠物（五张地图）、小镇公园动物、小屋宠物：停下回正面、朝左才翻转、抬到表面上时画面 y 减抬高量', () => {
    for (const [dx, dy] of [[-5, 0], [5, 0], [0, -5], [0, 5], [-3, -3]] as const) {
      for (const moving of [true, false]) {
        // scenes/town.ts 公园动物的写法
        const animal = {
          x: 700,
          y: 420,
          sortY: 420,
          facing: moving ? dirOf(dx, dy) : 'down',
          flipX: moving && dx < 0 ? (-1 as const) : (1 as const),
          walking: moving,
        };
        const pose = actorPoseSnapshot({ id: 'animal:cat', kind: 'pet', x: 700, y: 420, facing: dirOf(dx, dy), idleFacing: 'down', walking: moving, gait: WALK });
        expect(pose).toMatchObject({ ...animal, gait: WALK });
      }
    }
    for (const facingDir of ['left', 'right', 'up', 'down'] as const) {
      for (const petWalking of [true, false]) {
        // scenes/bank.ts paintPlayer 里宠物的写法
        const pet = {
          x: 444,
          y: 292,
          sortY: 292,
          facing: petWalking ? facingDir : 'down',
          flipX: petWalking && facingDir === 'left' ? (-1 as const) : (1 as const),
          walking: petWalking,
        };
        const pose = actorPoseSnapshot({ id: 'pet', kind: 'pet', x: 444, y: 292, facing: facingDir, idleFacing: 'down', walking: petWalking, gait: WALK });
        expect(pose).toMatchObject({ ...pet, gait: WALK });
      }
    }
    // 小屋宠物：走动 / 喝水时朝 facingDir，其余朝下；lift 抬高画面、sortY 可覆盖
    for (const [isMoving, drinking, facingDir] of [[true, false, 'left'], [false, true, 'left'], [false, false, 'left'], [false, true, 'right']] as const) {
      const home = {
        x: 500,
        y: 300 - 24,
        sortY: 312,
        facing: isMoving || drinking ? facingDir : 'down',
        flipX: isMoving ? (facingDir === 'left' ? (-1 as const) : (1 as const)) : drinking && facingDir === 'left' ? (-1 as const) : (1 as const),
        walking: isMoving,
      };
      const pose = actorPoseSnapshot({
        id: 'pet',
        kind: 'pet',
        x: 500,
        y: 300,
        facing: facingDir,
        walking: isMoving,
        idleFacing: drinking ? undefined : 'down',
        liftY: 24,
        sortY: 312,
        gait: WALK,
      });
      expect(pose).toMatchObject({ ...home, gait: WALK });
    }
  });

  it('小屋主角：正面保持手势后的镜像，其余方向标准翻转；居民层：脚点即排序、poseLocked 恒为 false', () => {
    for (const dir of ['left', 'right', 'up', 'down'] as const) {
      for (const frontFacing of [1, -1] as const) {
        for (const walking of [true, false]) {
          const home = {
            x: 200,
            y: 300,
            sortY: 300,
            facing: dir,
            flipX: dir === 'left' ? (-1 as const) : dir === 'down' ? frontFacing : (1 as const),
            walking,
          };
          const pose = actorPoseSnapshot({ id: 'player', x: 200, y: 300, facing: dir, downFlip: frontFacing, walking, gait: WALK });
          expect(pose).toMatchObject({ ...home, gait: WALK });
        }
      }
    }
    for (const facing of ['left', 'right', 'up', 'down'] as const) {
      for (const walking of [true, false]) {
        const pose = actorPoseSnapshot({ id: 'npc:owen', x: 244, y: 276, facing, walking, gait: walking ? WALK : null, bounds: { offsetX: -40, offsetY: -120, width: 80, height: 126 } });
        // npcProjection.syncOne 原来的 update 字面量
        expect(pose).toMatchObject({ x: 244, y: 276, sortY: 276, facing, walking, poseLocked: false, gait: walking ? WALK : null });
        expect(pose.flipX).toBe(facing === 'left' ? -1 : 1);
      }
    }
  });
});

describe('57 号 R2：SceneRenderer 消费快照（addActor / updateActor）', () => {
  it('经快照写出的 DOM 和手拼 add / update 路径完全一样；trace 原样进记录、scale 不进', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement });
    const trace = [{ x: 80, y: 200 }, { x: 100, y: 200 }];
    const gait: ActorGaitState = { kind: 'walk', phase: 0.25, blend: 0 };
    const pose = actorPoseSnapshot({ id: 'player', x: 100, y: 200, facing: 'left', walking: true, jogging: false, gait, trace });
    const node = makeEntityNode('player');
    renderer.addActor(pose, { assetId: 'bank.player', subparts: actorSubparts(node), neverCull: true });
    renderer.flush();
    const root = node.rawRoot;
    expect(root.getAttribute('transform')).toBe('translate(100.0 200.0)');
    expect(root.getAttribute('data-facing')).toBe('left');
    expect(root.getAttribute('data-sort-y')).toBe('200.0');
    expect(root.classes.has('is-walking')).toBe(true);
    expect(node.flipEl.getAttribute('transform')).toBe('scale(-1 1)');
    expect(renderer.getSnapshot('player')?.trace).toBe(trace);
    expect(renderer.getSnapshot('player')).not.toHaveProperty('scale');
    expect(renderer.getSnapshot('player')?.neverCull).toBe(true);

    // 手拼路径对照：同样的字段走老写法，DOM 一样
    const ref = makeEntityNode('player');
    renderer.add(
      { id: 'ref', assetId: 'bank.player', layer: 'y-sorted', x: 100, y: 200, sortY: 200, visible: true, facing: 'left', flipX: -1, walking: true, jogging: false, gait },
      ref,
    );
    renderer.flush();
    const same = (a: string | null, b: string | null) => expect(a).toBe(b);
    same(root.getAttribute('transform'), ref.rawRoot.getAttribute('transform'));
    same(root.getAttribute('data-facing'), ref.rawRoot.getAttribute('data-facing'));
    same(root.getAttribute('data-sort-y'), ref.rawRoot.getAttribute('data-sort-y'));
    same(node.flipEl.getAttribute('transform'), ref.flipEl.getAttribute('transform'));
    expect(root.classes.has('is-walking')).toBe(ref.rawRoot.classes.has('is-walking'));

    // 第二帧：转身向右走，trace 换了；两边同步
    const trace2 = [{ x: 110, y: 200 }];
    renderer.updateActor(actorPoseSnapshot({ id: 'player', x: 130, y: 200, facing: 'right', walking: true, gait, trace: trace2 }));
    renderer.update('ref', { x: 130, y: 200, sortY: 200, facing: 'right', flipX: 1, walking: true, gait });
    renderer.flush();
    expect(root.getAttribute('transform')).toBe('translate(130.0 200.0)');
    same(root.getAttribute('transform'), ref.rawRoot.getAttribute('transform'));
    same(root.getAttribute('data-facing'), ref.rawRoot.getAttribute('data-facing'));
    same(node.flipEl.getAttribute('transform'), ref.flipEl.getAttribute('transform'));
    expect(node.flipEl.getAttribute('transform')).toBe('scale(1 1)');
    expect(renderer.getSnapshot('player')?.trace).toBe(trace2);
    // 坐下：进入姿态锁的那一帧带着座位位置（和手拼一样），之后锁住期间普通移动不再覆盖位置和朝向
    renderer.updateActor(actorPoseSnapshot({ id: 'player', x: 695, y: 292, facing: 'down', walking: false, poseLocked: true, gait: WALK }));
    renderer.flush();
    expect(root.getAttribute('transform')).toBe('translate(695.0 292.0)');
    expect(root.getAttribute('data-facing')).toBe('down');
    expect(renderer.getSnapshot('player')?.poseLocked).toBe(true);
    expect(renderer.getSnapshot('player')?.gait).toBeNull();
    // 锁住期间：不带 poseLocked 的普通补丁不覆盖位置和朝向
    renderer.update('player', { x: 900, y: 300, facing: 'left' });
    renderer.flush();
    expect(root.getAttribute('transform')).toBe('translate(695.0 292.0)');
    expect(root.getAttribute('data-facing')).toBe('down');
    expect(renderer.getSnapshot('player')?.poseLocked).toBe(true);
    // 起身：快照的 poseLocked: false 解锁并跟上新位置（场景每帧都用 poseLocked 表达坐 / 站）
    renderer.updateActor(actorPoseSnapshot({ id: 'player', x: 800, y: 300, facing: 'left', walking: true, gait: RUN }));
    renderer.flush();
    expect(root.getAttribute('transform')).toBe('translate(800.0 300.0)');
    expect(root.getAttribute('data-facing')).toBe('left');
    expect(renderer.getSnapshot('player')?.poseLocked).toBe(false);
    renderer.dispose();
  });

  it('站着不动的居民：快照每帧带同一个 bounds，不把它从静态索引搬进动态索引；走动了才搬', () => {
    const renderer = new SceneRenderer({ svg: makeWorldSvg() as unknown as SVGSVGElement });
    const node = makeEntityNode('npc:owen');
    const still = actorPoseSnapshot({ id: 'npc:owen', x: 244, y: 276, facing: 'down', walking: false, bounds: { offsetX: -40, offsetY: -120, width: 80, height: 126 } });
    renderer.addActor(still, { assetId: 'npc.owen', subparts: actorSubparts(node) });
    renderer.flush();
    expect(renderer.indexStats).toMatchObject({ staticCount: 1, dynamicCount: 0 });
    renderer.updateActor(still);
    renderer.updateActor(actorPoseSnapshot({ id: 'npc:owen', x: 244, y: 276, facing: 'left', walking: false, bounds: still.bounds }));
    renderer.flush();
    expect(renderer.indexStats).toMatchObject({ staticCount: 1, dynamicCount: 0 });
    renderer.updateActor(actorPoseSnapshot({ id: 'npc:owen', x: 260, y: 276, facing: 'left', walking: true, bounds: still.bounds }));
    renderer.flush();
    expect(renderer.indexStats).toMatchObject({ staticCount: 0, dynamicCount: 1 });
    renderer.dispose();
  });
});

describe('57 号 R2：居民层用快照投影，同一帧运行服务只推进一次', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sync 同一个 nowMs 调两遍只 tick 一次；换了一帧再 tick', () => {
    const tick = vi.spyOn(worldNpcs, 'tick');
    const renderer = { add: vi.fn(), update: vi.fn(), remove: vi.fn() } as unknown as SceneRenderer;
    const layer = new SceneNpcLayer({
      renderer,
      mapId: 'bank',
      content: loadContent(),
      playerPos: () => ({ x: 100, y: 200 }),
      onTap: () => undefined,
    });
    layer.sync(1000, 16);
    layer.sync(1000, 16);
    layer.sync(1000, 33);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenLastCalledWith(1000, 16, { mapId: 'bank', player: { x: 100, y: 200 } });
    layer.sync(1016, 16);
    expect(tick).toHaveBeenCalledTimes(2);
    layer.dispose();
    expect(layer.size).toBe(0);
  });
});
