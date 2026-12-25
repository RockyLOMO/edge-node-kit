/**
 * 57 号 R1 / M1-3.1.7 / M1-3.4.3 / C15：SceneRuntime 持有实体几何生命周期（runtime.geometry）。
 *
 * 全部经真实 SceneRuntime（捕获的 RAF 回调驱动 tick → commit）和真实的注册表装配（银行 bankEntityBuild、
 * 小屋 buildHomeEntityRegistry）核对：帧外登记立即生效、帧内暂存到提交阶段、同一实例一次提交只登记一次、
 * 几何版本只在落地时变化、dispose 后注册表自己的查询（queryMapColliders / queryMapAnchors / listInstances）一个不留。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { getRenderDebugSnapshot } from '../../../src/ui/scene/rendering/renderDiagnostics';
import { actorPoseSnapshot } from '../../../src/ui/scene/actor/npcProjection';
import { SceneGeometry } from '../../../src/core/scene/interaction/entityState';
import type { GeometryInstance } from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { BANK_ANCHORS, BANK_MAP_ID, bankEntityBuild, buildBankNavGrid } from '../../../src/core/scene/bank/bankSceneDef';
import { WORLD_ENTITY_DEFS } from '../../../src/core/scene/worldEntityDefs';
import { buildHomeEntityRegistry, HOME_MAP_ID } from '../../../src/core/scene/home/homeEntities';
import { clampFloorPoint } from '../../../src/core/home/roomNav';
import { buildApproachCandidates, entityStandPoints, planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import type { FurnitureDef, PlacedFurniture } from '../../../src/core/types';

/** 捕获 requestAnimationFrame：每个 frame() 跑一帧 SceneRuntime 的 tick → commit（SceneScope 每帧末尾会再排下一帧） */
function captureRaf(): { frame(dtMs?: number): void; restore(): void } {
  const callbacks: FrameRequestCallback[] = [];
  let nextId = 1;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    callbacks.push(cb);
    return nextId++;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => undefined) as typeof cancelAnimationFrame;
  return {
    frame(dtMs = 16): void {
      const cb = callbacks.shift();
      expect(cb).toBeTypeOf('function');
      cb!(dtMs);
    },
    restore(): void {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    },
  };
}

function makeRuntime(sceneId: string, withHomeFurniture = false): { scope: SceneScope; runtime: SceneRuntime } {
  const scope = new SceneScope();
  const runtime = new SceneRuntime({
    sceneId,
    sessionId: `sess-${sceneId}`,
    scope,
    cameraBounds: { worldMinX: 0, worldMaxX: 2000, defaultViewW: 600, viewH: 360 },
  });
  if (withHomeFurniture) {
    // 小屋：沿用现有 buildHomeEntityRegistry 直接装进运行时的注册表（挂载时的既有路径），再纳入生命周期
    const def: FurnitureDef = {
      id: 'bed',
      name: 'Bed',
      en: 'Bed',
      zh: '床',
      price: 0,
      assetId: 'furn.bed',
      w: 3,
      h: 2,
      artW: 120,
      artH: 80,
      rooms: ['home'],
      words: [],
      interactive: [],
      canHoldPet: false,
    };
    const placed: PlacedFurniture[] = [
      { instanceId: 'bed_1', furnitureId: 'bed', x: 20, y: 2, rotation: 0, z: 0, state: {}, placedAt: 1 },
      { instanceId: 'rug_1', furnitureId: 'bed', x: 30, y: 2, rotation: 2, z: 0, state: {}, placedAt: 1 },
    ];
    const reference = buildHomeEntityRegistry({ defs: new Map([['bed', def]]), placed, extendedHome: true });
    const home = buildHomeEntityRegistry({ defs: new Map([['bed', def]]), placed, extendedHome: true, registry: runtime.geometry.registry });
    expect(home).toBe(runtime.geometry.registry);
    expect(runtime.geometry.adoptMap(HOME_MAP_ID)).toBe(reference.listInstances(HOME_MAP_ID).length);
    expect(runtime.geometry.registry.queryMapColliders(HOME_MAP_ID).length).toBe(reference.queryMapColliders(HOME_MAP_ID).length);
    expect(runtime.geometry.registry.queryMapAnchors(HOME_MAP_ID).length).toBe(reference.queryMapAnchors(HOME_MAP_ID).length);
  }
  return { scope, runtime };
}

/** 经生命周期登记整张银行（定义 + 实例），返回清单 */
function registerBank(runtime: SceneRuntime): ReturnType<typeof bankEntityBuild> {
  const manifest = bankEntityBuild();
  for (const def of manifest.defs) runtime.geometry.registerDefinition(def);
  expect(runtime.geometry.registerEntities(manifest.instances)).toBe(manifest.instances.length);
  return manifest;
}

const collidersOf = (registry: EntityGeometryRegistry, instanceId: string): number =>
  registry.queryMapColliders(BANK_MAP_ID).filter((c) => c.instanceId === instanceId).length;

const transformAt = (x: number, y: number, scaleX = 1): GeometryInstance['transform'] => ({ x, y, rotation: 0, scaleX, scaleY: 1 });

/**
 * 一组等价操作在独立装配的银行注册表上产生的版本增量。一次更新算几笔由注册表自己决定（现在是先移除再登记），
 * 这里核对的是「和一次等价操作一样多」——同一实例在一帧里登记三次、更新一次，也只等于一次登记 / 一次更新。
 */
function referenceDelta(run: (reference: EntityGeometryRegistry) => void, mapId = BANK_MAP_ID): number {
  const reference = registryFromManifest(bankEntityBuild());
  const before = reference.geometryRevision(mapId);
  run(reference);
  return reference.geometryRevision(mapId) - before;
}

describe('57 号 H-08：SceneRuntime 模拟暂停与固定步长单步', () => {
  const rafs: Array<ReturnType<typeof captureRaf>> = [];
  afterEach(() => {
    for (const r of rafs.splice(0)) r.restore();
  });

  it('pauseSimulation 冻结 tick / 相机 / 提交；requestSimulationStep 只放行一帧固定 1/60s（不灌入暂停时长）；resumeSimulation 恢复', () => {
    const raf = captureRaf();
    rafs.push(raf);
    const { scope, runtime } = makeRuntime('bank');
    const ticks: number[] = [];
    const commits: number[] = [];
    runtime.onTick((dt) => ticks.push(dt));
    runtime.onCommit((dt) => commits.push(dt));
    runtime.enter();
    // SceneScope.raf 的第一帧固定 16.67ms（last=0）；第二帧起才是 now - last
    raf.frame(100);
    raf.frame(116);
    expect(ticks[0]).toBe(16.67);
    expect(ticks[1]).toBe(16);
    expect(commits).toEqual(ticks);

    // 暂停模拟：相机设定一个新目标，暂停期间不推进；tick / commit 一帧都不跑
    runtime.focusCameraOn(900, false);
    const camBefore = runtime.camera.x;
    runtime.pauseSimulation();
    expect(runtime.isSimulationPaused()).toBe(true);
    raf.frame(132);
    raf.frame(148);
    expect(ticks).toHaveLength(2);
    expect(commits).toHaveLength(2);
    expect(runtime.camera.x).toBe(camBefore);

    // 单步：只放行一帧，帧长固定为 1000/60（即使真实 RAF 间隔是 352ms）
    runtime.requestSimulationStep();
    raf.frame(500);
    expect(ticks).toHaveLength(3);
    expect(ticks[2]).toBeCloseTo(1000 / 60, 6);
    expect(commits).toHaveLength(3);
    expect(commits[2]).toBeCloseTo(1000 / 60, 6);
    expect(runtime.isSimulationPaused()).toBe(true);
    // 这一帧真的推进了相机一点（不是完全不动），然后又被冻结
    const camAfterStep = runtime.camera.x;
    expect(camAfterStep).toBeGreaterThan(camBefore);
    raf.frame(516);
    expect(ticks).toHaveLength(3);
    expect(runtime.camera.x).toBe(camAfterStep);

    // 恢复：重新按真实帧长推进
    runtime.resumeSimulation();
    expect(runtime.isSimulationPaused()).toBe(false);
    raf.frame(532);
    expect(ticks).toHaveLength(4);
    expect(ticks[3]).toBe(16);

    scope.dispose();
  });
});

describe('57 号 R1：SceneRuntime.geometry 实体几何生命周期', () => {
  const rafs: Array<ReturnType<typeof captureRaf>> = [];
  afterEach(() => {
    for (const r of rafs.splice(0)) r.restore();
  });

  it('帧外（挂载）整批登记立即生效：注册表查询和独立装配的银行注册表逐项一致，没有暂存', () => {
    const { scope, runtime } = makeRuntime('bank');
    const manifest = registerBank(runtime);
    const reference = registryFromManifest(bankEntityBuild());
    const registry = runtime.geometry.registry;
    expect(runtime.geometry.pendingCount).toBe(0);
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID)).toBe(reference.geometryRevision(BANK_MAP_ID));
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID)).toBeGreaterThan(0);
    const key = (c: { id: string; instanceId: string }) => `${c.instanceId}#${c.id}`;
    expect(registry.queryMapColliders(BANK_MAP_ID).map(key).sort()).toEqual(reference.queryMapColliders(BANK_MAP_ID).map(key).sort());
    expect(registry.queryMapAnchors(BANK_MAP_ID).map((a) => `${a.instanceId}#${a.anchor.id}`).sort()).toEqual(
      reference.queryMapAnchors(BANK_MAP_ID).map((a) => `${a.instanceId}#${a.anchor.id}`).sort(),
    );
    expect(runtime.geometry.entitiesOf(BANK_MAP_ID)).toHaveLength(manifest.instances.length);
    expect(registry.listInstances(BANK_MAP_ID).map((i) => i.instanceId).sort()).toEqual(manifest.instances.map((i) => i.instanceId).sort());
    // 别的地图版本仍是 0：版本按地图走
    expect(runtime.geometry.geometryRevision('town')).toBe(0);
    scope.dispose();
  });

  it('帧内：tick 阶段的登记 / 更新 / 反注册在提交前不可见，提交阶段按调用顺序落地，同一实例只登记一次', () => {
    const raf = captureRaf();
    rafs.push(raf);
    const { scope, runtime } = makeRuntime('bank');
    const manifest = registerBank(runtime);
    const registry = runtime.geometry.registry;
    const kiosk = manifest.instances.find((i) => i.instanceId === 'bank:ticket_kiosk')!;
    const rev0 = runtime.geometry.geometryRevision(BANK_MAP_ID);
    const seen: string[] = [];
    const world = (): string =>
      `rev=${runtime.geometry.geometryRevision(BANK_MAP_ID)} kiosk=${collidersOf(registry, 'bank:ticket_kiosk')} bench=${collidersOf(registry, 'bank:bench_1')} temp=${collidersOf(registry, 'bank:temp')}`;
    const tempAt = (x: number): GeometryInstance => ({ instanceId: 'bank:temp', defId: 'bank_ticket_kiosk', mapId: BANK_MAP_ID, transform: transformAt(x, 300) });
    const offTick = runtime.onTick(() => {
      expect(runtime.geometry.registerEntity(tempAt(700))).toBe(true);
      // 同一帧里再登记一次、再按字段更新：一条登记，落的是最后的位置
      expect(runtime.geometry.registerEntity(tempAt(710))).toBe(true);
      expect(runtime.geometry.updateEntity('bank:temp', { transform: { x: 720 } })).toBe(true);
      expect(runtime.geometry.updateEntity('bank:ticket_kiosk', { transform: { x: kiosk.transform.x + 40 } })).toBe(true);
      expect(runtime.geometry.unregisterEntity('bank:bench_1')).toBe(true);
      seen.push(`tick ${world()}`);
      expect(runtime.geometry.pendingCount).toBe(3);
      expect(runtime.geometry.hasEntity('bank:temp')).toBe(true);
    });
    runtime.onCommit(() => {
      seen.push(`commit ${world()}`);
      expect(runtime.geometry.pendingCount).toBe(0);
      expect(runtime.geometry.entityOf('bank:temp')?.transform.x).toBe(720);
      expect(runtime.geometry.entityOf('bank:ticket_kiosk')?.transform.x).toBe(kiosk.transform.x + 40);
      expect(runtime.geometry.hasEntity('bank:bench_1')).toBe(false);
    });
    runtime.onCommit(() => seen.push(`commit2 ${world()}`));
    runtime.enter();
    raf.frame(16);
    // 等价操作在独立注册表上的增量：temp 一次登记（最后的位置）、取号机一次更新、长椅一次反注册
    const delta = referenceDelta((reference) => {
      reference.registerInstance(tempAt(720));
      reference.updateInstance({ ...kiosk, transform: { ...kiosk.transform, x: kiosk.transform.x + 40 } });
      reference.removeInstance('bank:bench_1');
    });
    // tick 里看到的是提交前的世界；两个 commit 回调看到的是同一份提交后的世界
    expect(seen).toEqual([
      `tick rev=${rev0} kiosk=1 bench=1 temp=0`,
      `commit rev=${rev0 + delta} kiosk=1 bench=0 temp=1`,
      `commit2 rev=${rev0 + delta} kiosk=1 bench=0 temp=1`,
    ]);
    const kioskCollider = registry.queryMapColliders(BANK_MAP_ID).find((c) => c.instanceId === 'bank:ticket_kiosk')!;
    expect((kioskCollider.aabb.minX + kioskCollider.aabb.maxX) / 2).toBeCloseTo(kiosk.transform.x + 40, 6);
    // 下一帧的 tick 读到的也是落地后的世界；没有新操作时提交阶段零开销
    offTick();
    runtime.onTick(() => seen.push(`next tick ${world()}`));
    raf.frame(16);
    expect(seen[3]).toBe(`next tick rev=${rev0 + delta} kiosk=1 bench=0 temp=1`);
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID)).toBe(rev0 + delta);
    scope.dispose();
  });

  it('同一帧里登记又撤销 = 没发生；撤销又登记 = 一次更新，没有哪一帧看到碰撞体消失', () => {
    const raf = captureRaf();
    rafs.push(raf);
    const { scope, runtime } = makeRuntime('bank');
    const manifest = registerBank(runtime);
    const registry = runtime.geometry.registry;
    const kiosk = manifest.instances.find((i) => i.instanceId === 'bank:ticket_kiosk')!;
    const rev0 = runtime.geometry.geometryRevision(BANK_MAP_ID);
    const seen: string[] = [];
    runtime.onTick(() => {
      const temp: GeometryInstance = { instanceId: 'bank:temp', defId: 'bank_ticket_kiosk', mapId: BANK_MAP_ID, transform: transformAt(700, 300) };
      expect(runtime.geometry.registerEntity(temp)).toBe(true);
      expect(runtime.geometry.unregisterEntity('bank:temp')).toBe(true);
      expect(runtime.geometry.hasEntity('bank:temp')).toBe(false);
      // 门换成开着的状态：撤销后登记，中间不出现「门没了」的那一帧
      expect(runtime.geometry.unregisterEntity('bank:ticket_kiosk')).toBe(true);
      expect(runtime.geometry.registerEntity({ ...kiosk, state: { open: true } })).toBe(true);
      seen.push(`tick kiosk=${collidersOf(registry, 'bank:ticket_kiosk')} temp=${collidersOf(registry, 'bank:temp')}`);
    });
    runtime.onCommit(() => seen.push(`commit kiosk=${collidersOf(registry, 'bank:ticket_kiosk')} temp=${collidersOf(registry, 'bank:temp')} state=${JSON.stringify(runtime.geometry.entityOf('bank:ticket_kiosk')?.state)}`));
    runtime.enter();
    raf.frame(16);
    expect(seen).toEqual(['tick kiosk=1 temp=0', 'commit kiosk=1 temp=0 state={"open":true}']);
    // 登记又撤销的那一个不留痕迹；撤销又登记的那一个只等于一次更新的版本增量
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID) - rev0).toBe(referenceDelta((reference) => reference.updateInstance({ ...kiosk, state: { open: true } })));
    expect(runtime.geometry.hasEntity('bank:temp')).toBe(false);
    scope.dispose();
  });

  it('updateEntity：transform 按字段合并、state 按键合并；跨地图搬运两张地图各一笔；未知实例返回 false，坏数据在调用处抛错', () => {
    const { scope, runtime } = makeRuntime('bank');
    const manifest = registerBank(runtime);
    const door = manifest.instances.find((i) => i.instanceId === 'bank:entrance_door')!;
    const rev0 = runtime.geometry.geometryRevision(BANK_MAP_ID);
    expect(runtime.geometry.updateEntity(door.instanceId, { state: { open: true } })).toBe(true);
    expect(runtime.geometry.updateEntity(door.instanceId, { state: { locked: false } })).toBe(true);
    expect(runtime.geometry.updateEntity(door.instanceId, { transform: { rotation: 90 } })).toBe(true);
    const next = runtime.geometry.entityOf(door.instanceId)!;
    expect(next.state).toEqual({ open: true, locked: false });
    expect(next.transform).toEqual({ ...door.transform, rotation: 90 });
    expect(next.defId).toBe(door.defId);
    // 三次更新 = 独立注册表上三次等价更新的版本增量
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID) - rev0).toBe(
      referenceDelta((reference) => {
        reference.updateInstance({ ...door, state: { open: true } });
        reference.updateInstance({ ...door, state: { open: true, locked: false } });
        reference.updateInstance({ ...door, state: { open: true, locked: false }, transform: { ...door.transform, rotation: 90 } });
      }),
    );
    expect(runtime.geometry.updateEntity('bank:nope', { transform: { x: 1 } })).toBe(false);
    expect(runtime.geometry.unregisterEntity('bank:nope')).toBe(false);
    const revAfterUpdates = runtime.geometry.geometryRevision(BANK_MAP_ID);
    expect(() => runtime.geometry.registerEntity({ instanceId: 'bad', defId: 'no_such_def', mapId: BANK_MAP_ID, transform: transformAt(1, 1) })).toThrow(/Unknown GeometryDef: no_such_def/);
    expect(() => runtime.geometry.registerEntity({ instanceId: 'bad', defId: door.defId, mapId: BANK_MAP_ID, transform: { x: Number.NaN, y: 1, rotation: 0, scaleX: 1, scaleY: 1 } })).toThrow(/non-finite position/);
    expect(() => runtime.geometry.updateEntity(door.instanceId, { transform: { scaleX: 0 } })).toThrow(/invalid scaleX/);
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID)).toBe(revAfterUpdates);
    expect(runtime.geometry.hasEntity('bad')).toBe(false);
    // 没有物理变化的更新（同值 transform / 同值 state / 原样再登记一次）：接受但不写注册表，版本不动（57 号 §3.4）
    expect(runtime.geometry.updateEntity(door.instanceId, { transform: { rotation: 90 } })).toBe(true);
    expect(runtime.geometry.updateEntity(door.instanceId, { state: { open: true } })).toBe(true);
    expect(runtime.geometry.registerEntity(runtime.geometry.entityOf(door.instanceId)!)).toBe(true);
    expect(runtime.geometry.pendingCount).toBe(0);
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID)).toBe(revAfterUpdates);
    // 跨地图：同一实例从银行搬到另一张地图，两边版本各变一次，旧地图不再有它
    const kiosk = manifest.instances.find((i) => i.instanceId === 'bank:ticket_kiosk')!;
    expect(runtime.geometry.updateEntity(kiosk.instanceId, { mapId: 'test_map' })).toBe(true);
    expect(runtime.geometry.geometryRevision(BANK_MAP_ID) - revAfterUpdates).toBe(referenceDelta((reference) => reference.updateInstance({ ...kiosk, mapId: 'test_map' })));
    expect(runtime.geometry.geometryRevision('test_map')).toBe(referenceDelta((reference) => reference.updateInstance({ ...kiosk, mapId: 'test_map' }), 'test_map'));
    expect(runtime.geometry.geometryRevision('test_map')).toBeGreaterThan(0);
    expect(runtime.geometry.entitiesOf('test_map').map((i) => i.instanceId)).toEqual(['bank:ticket_kiosk']);
    expect(runtime.geometry.entitiesOf(BANK_MAP_ID).some((i) => i.instanceId === 'bank:ticket_kiosk')).toBe(false);
    expect(collidersOf(runtime.geometry.registry, 'bank:ticket_kiosk')).toBe(0);
    expect(runtime.geometry.registry.queryMapColliders('test_map')).toHaveLength(1);
    scope.dispose();
  });

  it('dispose：注册表自己的 queryMapColliders / queryMapAnchors / listInstances 全空（版本只在清空时各动一笔，之后冻结），之后的登记被拒绝，提交回调不再触发，RAF / Scope 回到基线', () => {
    const raf = captureRaf();
    rafs.push(raf);
    const baseline = getRenderDebugSnapshot();
    const { scope, runtime } = makeRuntime('bank', true);
    const manifest = registerBank(runtime);
    const geometry = runtime.geometry;
    const registry = geometry.registry;
    expect(registry.listInstances(HOME_MAP_ID).length).toBeGreaterThan(0);
    expect(registry.listInstances(BANK_MAP_ID)).toHaveLength(manifest.instances.length);
    expect(registry.queryMapColliders(HOME_MAP_ID).length).toBeGreaterThan(0);
    expect(registry.queryMapAnchors(HOME_MAP_ID).length).toBeGreaterThan(0);
    expect(geometry.entityOf('home_dining')?.defId).toBe('dining_table');
    let commits = 0;
    runtime.onCommit(() => {
      commits += 1;
    });
    runtime.enter();
    raf.frame(16);
    expect(commits).toBe(1);
    expect(getRenderDebugSnapshot().activeWorldRafCount).toBe(baseline.activeWorldRafCount + 1);
    const homeRev = geometry.geometryRevision(HOME_MAP_ID);
    const bankRev = geometry.geometryRevision(BANK_MAP_ID);
    scope.dispose();
    expect(runtime.lifecycle).toBe('disposed');
    expect(geometry.isDisposed).toBe(true);
    for (const mapId of [HOME_MAP_ID, BANK_MAP_ID]) {
      expect(registry.queryMapColliders(mapId)).toEqual([]);
      expect(registry.queryMapAnchors(mapId)).toEqual([]);
      expect(registry.listInstances(mapId)).toEqual([]);
      expect(geometry.entitiesOf(mapId)).toEqual([]);
      expect(geometry.geometryRevision(mapId)).toBe(mapId === HOME_MAP_ID ? homeRev + 1 : bankRev + 1);
    }
    expect(geometry.entityOf('home_dining')).toBeUndefined();
    expect(geometry.entityOf('bank:ticket_kiosk')).toBeUndefined();
    expect(geometry.hasEntity('bank:ticket_kiosk')).toBe(false);
    expect(geometry.pendingCount).toBe(0);
    const again: GeometryInstance = { instanceId: 'late', defId: 'bank_ticket_kiosk', mapId: BANK_MAP_ID, transform: transformAt(300, 300) };
    expect(geometry.registerEntity(again)).toBe(false);
    expect(geometry.registerEntities([again])).toBe(0);
    expect(geometry.updateEntity('bank:ticket_kiosk', { transform: { x: 1 } })).toBe(false);
    expect(geometry.unregisterEntity('bank:ticket_kiosk')).toBe(false);
    expect(geometry.clearEntities(BANK_MAP_ID)).toBe(0);
    expect(geometry.adoptMap(BANK_MAP_ID)).toBe(0);
    expect(geometry.commit()).toBe(0);
    expect(geometry.geometryRevision(BANK_MAP_ID)).toBe(bankRev + 1);
    expect(registry.listInstances(BANK_MAP_ID)).toEqual([]);
    runtime.requestFlush();
    expect(registry.listInstances(BANK_MAP_ID)).toEqual([]);
    expect(getRenderDebugSnapshot().activeWorldRafCount).toBe(baseline.activeWorldRafCount);
    expect(getRenderDebugSnapshot().activeScopeCount).toBe(baseline.activeScopeCount);
  });

  it('换装 / 换朝向 / 走动都不碰几何版本（M1-3.4.3 / C15）：角色姿态快照不经过注册表，几帧下来 revision 不变', () => {
    const raf = captureRaf();
    rafs.push(raf);
    const { scope, runtime } = makeRuntime('bank');
    registerBank(runtime);
    const rev0 = runtime.geometry.geometryRevision(BANK_MAP_ID);
    const revisions = new Set<number>();
    runtime.onTick((dtMs) => {
      for (const [i, facing] of (['left', 'right', 'up', 'down'] as const).entries()) {
        const pose = actorPoseSnapshot({
          id: 'player',
          x: 300 + i,
          y: 280,
          facing,
          walking: i % 2 === 0,
          jogging: i === 1,
          skipping: i === 3,
          gait: { kind: 'walk', phase: i / 4, blend: 0 },
          trace: [{ x: 300, y: 280 }],
        });
        expect(pose.scale).toBeCloseTo(0.265, 6);
      }
      revisions.add(runtime.geometry.geometryRevision(BANK_MAP_ID));
      void dtMs;
    });
    runtime.enter();
    raf.frame(16);
    raf.frame(16);
    raf.frame(33);
    expect([...revisions]).toEqual([rev0]);
    scope.dispose();
  });

  it('SceneGeometry（纯逻辑）：帧内只暂存、commit 才落地；帧外 batch 一次落地、批内不可见；batch 中途抛错整批作废', () => {
    const def = WORLD_ENTITY_DEFS.find((d) => d.defId === 'kitchen_chair')!;
    const at = (id: string, x: number): GeometryInstance => ({ instanceId: id, defId: def.defId, mapId: 'm', transform: transformAt(x, 100) });
    let inFrame = true;
    const staged = new SceneGeometry({ inFrame: () => inFrame });
    staged.registerDefinition(def);
    expect(staged.registerEntity(at('a', 0))).toBe(true);
    expect(staged.registerEntity(at('b', 40))).toBe(true);
    // 帧内：注册表里还没有、版本没动、查询看不到，但 hasEntity 知道它在
    expect(staged.pendingCount).toBe(2);
    expect(staged.geometryRevision('m')).toBe(0);
    expect(staged.registry.queryMapColliders('m')).toEqual([]);
    expect(staged.registry.queryMapAnchors('m')).toEqual([]);
    expect(staged.registry.listInstances('m')).toEqual([]);
    expect(staged.entityOf('a')).toBeUndefined();
    expect(staged.hasEntity('a')).toBe(true);
    expect(staged.commit()).toBe(2);
    expect(staged.geometryRevision('m')).toBe(2);
    expect(staged.registry.listInstances('m').map((i) => i.instanceId)).toEqual(['a', 'b']);
    expect(staged.registry.queryMapAnchors('m').map((a) => `${a.instanceId}#${a.anchor.id}`)).toEqual(['a#seat', 'a#approach', 'b#seat', 'b#approach']);
    expect(staged.commit()).toBe(0);
    inFrame = false;
    // 帧外 batch：批内谁也看不到，回调返回时一次落地
    let inside = -1;
    const result = staged.batch(() => {
      staged.registerEntity(at('c', 80));
      inside = staged.registry.listInstances('m').length;
      staged.registerEntity(at('d', 120));
      return 'done';
    });
    expect(result).toBe('done');
    expect(inside).toBe(2);
    expect(staged.registry.listInstances('m')).toHaveLength(4);
    expect(staged.pendingCount).toBe(0);
    expect(() =>
      staged.batch(() => {
        staged.registerEntity(at('e', 160));
        staged.unregisterEntity('a');
        throw new Error('half way');
      }),
    ).toThrow('half way');
    expect(staged.pendingCount).toBe(0);
    expect(staged.registry.listInstances('m').map((i) => i.instanceId)).toEqual(['a', 'b', 'c', 'd']);
    expect(staged.hasEntity('a')).toBe(true);
    // clearEntities + 重新登记放进同一个 batch：一次提交，批外看不到空的那一瞬
    const rev = staged.geometryRevision('m');
    expect(staged.batch(() => [staged.clearEntities('m'), staged.registerEntities([at('a', 0), at('b', 40)])])).toEqual([4, 2]);
    expect(staged.registry.listInstances('m').map((i) => i.instanceId)).toEqual(['a', 'b']);
    expect(staged.geometryRevision('m')).toBeGreaterThan(rev);
    staged.dispose();
    expect(staged.registry.listInstances('m')).toEqual([]);
    expect(staged.registry.queryMapColliders('m')).toEqual([]);
    expect(staged.hasEntity('a')).toBe(false);
  });

  it('注册表锚点 → 接近候选 → planApproachPath（57 号 R3 / R6）：取号机站它的 approach，长椅座位站在椅前，大门站在门前；老签名照常', () => {
    const { scope, runtime } = makeRuntime('bank');
    registerBank(runtime);
    const grid = buildBankNavGrid();
    const registry = runtime.geometry.registry;
    const kioskPts = entityStandPoints(registry, BANK_MAP_ID, { grid, instanceIds: ['bank:ticket_kiosk'] });
    expect(kioskPts.length).toBeGreaterThan(0);
    expect(kioskPts[0]).toMatchObject({
      ...clampFloorPoint({ x: BANK_ANCHORS.ticketKiosk.approachX, y: BANK_ANCHORS.ticketKiosk.approachY }, grid),
      instanceId: 'bank:ticket_kiosk',
      anchorId: 'approach',
      kind: 'approach',
      facing: 'up',
    });
    expect(kioskPts.every((p) => p.anchorId === 'approach')).toBe(true);
    // 座位：候选点 = 同一把椅子的 approach 站位（椅前），标签仍是座位锚点、朝向是座位的
    const seatPts = entityStandPoints(registry, BANK_MAP_ID, { grid, instanceIds: ['bank:bench_1'], kinds: ['seat'] });
    const approachPts = entityStandPoints(registry, BANK_MAP_ID, { grid, instanceIds: ['bank:bench_1'], kinds: ['approach'] });
    expect(seatPts.map((p) => `${p.anchorId}:${p.x},${p.y}:${p.facing}`).sort()).toEqual(
      ['seat_1', 'seat_2'].flatMap((seat) => approachPts.map((p) => `${seat}:${p.x},${p.y}:down`)).sort(),
    );
    expect(seatPts.every((p) => p.kind === 'seat' && p.instanceId === 'bank:bench_1')).toBe(true);
    // 门户：站在门前的 approach 点，目标是 portal 锚点
    const portalPts = entityStandPoints(registry, BANK_MAP_ID, { grid, instanceIds: ['bank:exit_door'], kinds: ['portal'] });
    expect(portalPts.length).toBeGreaterThan(0);
    expect(portalPts[0]).toMatchObject({
      ...clampFloorPoint({ x: BANK_ANCHORS.exitDoor.approachX, y: BANK_ANCHORS.exitDoor.approachY }, grid),
      anchorId: 'portal',
      kind: 'portal',
    });
    // 整张地图不筛：approach / seat / portal 三类都有，sleep / surface / grip 不出现
    const all = entityStandPoints(registry, BANK_MAP_ID, { grid });
    expect(new Set(all.map((p) => p.kind))).toEqual(new Set(['approach', 'seat', 'portal']));
    expect(new Set(all.map((p) => p.instanceId)).size).toBe(9);
    // 直接交给 planApproachPath：从大厅入口走到取号机前，anchorIndex 指回候选数组
    const plan = planApproachPath(grid, { x: 300, y: 300 }, kioskPts);
    expect(plan.status).toBe('path_found');
    if (plan.status === 'path_found') {
      expect(kioskPts[plan.anchorIndex].instanceId).toBe('bank:ticket_kiosk');
      expect(plan.dest).toEqual({ x: kioskPts[plan.anchorIndex].x, y: kioskPts[plan.anchorIndex].y });
      expect(plan.shouldJog).toBe(plan.totalLength > 220);
    }
    // 站在长椅跟前（椅前 approach 的环绕点就在容差内）：要么已经在某个座位站位上，要么有路；anchorIndex 都指回座位候选
    const seatPlan = planApproachPath(grid, { x: 695, y: 320 }, seatPts);
    if (seatPlan.status !== 'already_in_range' && seatPlan.status !== 'path_found') throw new Error(`unexpected ${seatPlan.status}`);
    expect(seatPts[seatPlan.anchorIndex].kind).toBe('seat');
    expect(seatPts[seatPlan.anchorIndex].instanceId).toBe('bank:bench_1');
    // 老签名不变：Vec2 照常；注册表锚点（带 point）也能直接传，结果和传它的 point 一样
    expect(buildApproachCandidates({ x: 478, y: 280 }, grid)[0]).toEqual(clampFloorPoint({ x: 478, y: 280 }, grid));
    const anchor = registry.queryMapAnchors(BANK_MAP_ID).find((a) => a.instanceId === 'bank:ticket_kiosk')!;
    expect(buildApproachCandidates(anchor.anchor, grid)).toEqual(buildApproachCandidates(anchor.anchor.point, grid));
    scope.dispose();
  });
});
