import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SceneRenderer,
  setAttrIfChanged,
  setViewBoxIfChanged,
} from '../../../src/ui/scene/rendering/sceneRenderer';
import { BoundedSvgCache, buildActorAppearanceKey } from '../../../src/ui/scene/rendering/svgCache';
import {
  SceneRenderStatsCollector,
  getRenderDebugSnapshot,
  setRenderDiagnosticsEnabled,
} from '../../../src/ui/scene/rendering/renderDiagnostics';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { actorPoseSnapshot } from '../../../src/ui/scene/actor/npcProjection';
import { ActorGaitRig } from '../../probes/rigDomGeometryProbe';
import type { ActorGaitState } from '../../../src/core/scene/movement/actorMotion';
import type { GeometryDef, GeometryInstance } from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { DOUBLE_DOOR_THEMES, renderDoubleDoorSVG } from '../../../src/renderers/objects/door';
import { renderMarketDoubleDoorSVG } from '../../../src/renderers/fixtures/marketFixtures';
import { renderBankDoubleDoorSVG } from '../../../src/renderers/fixtures/bankFixtures';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { FakeSvgEl, makeEntityNode, makeWorldSvg, parseFakeSvg } from '../../fakeSvg';

afterEach(() => {
  setRenderDiagnosticsEnabled(false);
});

describe('Doc 39 — SceneRenderer 稳定节点身份、脏位合并、姿态锁、增量 Y-Sort 与迟滞裁剪', () => {
  it('原位登记静物：96/144 迟滞，屏外只留末次外观，房间可见性、父层、变换和焦点身份不被重置', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement });
    const parent = svg.querySelector('[data-layer="y-sorted"]')!;
    const root = parent.appendChild(new FakeSvgEl('g'));
    root.setAttribute('transform', 'translate(400 42) scale(-1 1)');
    root.setAttribute('visibility', 'hidden');
    const art = root.appendChild(new FakeSvgEl('g'));
    const update = vi.fn(() => '<circle/>');
    const stale = vi.fn(() => '<text/>');
    const move = (gap: number) => {
      renderer.setCameraRect({ x: 300 - gap, y: 0, width: 100, height: 120 });
      renderer.flush();
    };
    move(97);
    const adopt = () => renderer.adoptStatic('fixture', root as unknown as SVGGraphicsElement, {
      bounds: { x: 400, y: 20, width: 40, height: 42 }, padding: 0, artEl: art as unknown as SVGElement,
    });
    expect(adopt()).toBe(true);
    expect(adopt()).toBe(true);
    renderer.flush();
    expect(root.getAttribute('data-offscreen')).toBe('true');
    expect(renderer.indexStats.staticCount).toBe(1);
    renderer.updateAppearance('fixture', 'v1', stale);
    renderer.flush();
    renderer.updateAppearance('fixture', 'v2', update);
    renderer.flush();
    expect(update).not.toHaveBeenCalled();
    move(95);
    expect(stale).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
    expect(root.getAttribute('data-offscreen')).toBeNull();
    move(143);
    expect(root.getAttribute('data-offscreen')).toBeNull();
    move(145);
    expect(root.getAttribute('data-offscreen')).toBe('true');
    move(97);
    expect(root.getAttribute('data-offscreen')).toBe('true');
    move(95);
    expect(root.getAttribute('visibility')).toBe('hidden');
    expect(root.getAttribute('transform')).toBe('translate(400 42) scale(-1 1)');
    expect(root.parentNode).toBe(parent);
    expect(update).toHaveBeenCalledOnce();
    renderer.update('fixture', { visible: false });
    renderer.updateAppearance('fixture', 'v3', update);
    renderer.flush();
    expect(root.getAttribute('data-offscreen')).toBe('true');
    expect(update).toHaveBeenCalledOnce();
    renderer.update('fixture', { visible: true });
    renderer.flush();
    expect(root.getAttribute('data-offscreen')).toBeNull();
    expect(update).toHaveBeenCalledTimes(2);
    renderer.attachSvg(makeWorldSvg() as unknown as SVGSVGElement);
    expect(renderer.indexStats.staticCount).toBe(0);
    expect(renderer.getNode('fixture')).toBeNull();
  });

  it('多帧移动与状态变更严格复用原 DOM 节点身份，同值属性跳过写入，脏更新在同一 flush 合并', () => {
    setRenderDiagnosticsEnabled(true);
    const svg = makeWorldSvg();
    const diag = new SceneRenderStatsCollector('home', 'sess-1');
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, diagnostics: diag });

    const sub = makeEntityNode('player');
    let appearanceCalls = 0;
    let stateCalls = 0;

    renderer.add(
      {
        id: 'player',
        assetId: 'actor.player',
        layer: 'y-sorted',
        x: 100,
        y: 200,
        sortY: 200,
        visible: true,
        facing: 'down',
        appearanceKey: 'app-1',
        visualStateKey: 'st-1',
      },
      sub,
      {
        onUpdateAppearance: () => {
          appearanceCalls += 1;
        },
        onUpdateState: () => {
          stateCalls += 1;
        },
      },
    );
    renderer.flush();
    const firstRef = renderer.getNode('player');
    expect(firstRef).toBe(sub.root);
    expect(sub.rawRoot.getAttribute('transform')).toBe('translate(100.0 200.0)');

    // 同一帧连续 3 次位置更新合并为 1 次 DOM 写入
    renderer.update('player', { x: 110, y: 205, sortY: 205 });
    renderer.update('player', { x: 120, y: 210, sortY: 210 });
    renderer.update('player', { x: 130, y: 215, sortY: 215 });
    renderer.flush();

    expect(renderer.getNode('player')).toBe(firstRef);
    expect(sub.rawRoot.getAttribute('transform')).toBe('translate(130.0 215.0)');
    expect(appearanceCalls).toBe(0);
    expect(stateCalls).toBe(0);

    // 同值更新跳过写入（attrSkipCount 增长，attrWriteCount 不变）
    const writesBefore = diag.attrWriteCount;
    const skipsBefore = diag.attrSkipCount;
    expect(setAttrIfChanged(sub.root, 'transform', 'translate(130.0 215.0)', diag)).toBe(false);
    expect(setViewBoxIfChanged(svg as unknown as SVGSVGElement, 0, 0, 600, 360, diag)).toBe(true);
    expect(setViewBoxIfChanged(svg as unknown as SVGSVGElement, 0, 0, 600, 360, diag)).toBe(false);
    expect(diag.attrSkipCount).toBeGreaterThan(skipsBefore);
    expect(diag.attrWriteCount).toBe(writesBefore + 1);

    // 外观与状态键真实变更才触发局部钩子
    renderer.update('player', { appearanceKey: 'app-2', visualStateKey: 'st-2' });
    renderer.flush();
    expect(appearanceCalls).toBe(1);
    expect(stateCalls).toBe(1);
    expect(renderer.getNode('player')).toBe(firstRef);

    renderer.dispose();
  });

  it('poseLocked 期间拦截普通移动/朝向覆盖，仅允许 force 或解锁后修改', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement });
    const sub = makeEntityNode('player');
    renderer.add(
      {
        id: 'player',
        assetId: 'actor.player',
        layer: 'y-sorted',
        x: 220,
        y: 180,
        sortY: 180,
        visible: true,
        facing: 'right',
        poseLocked: true,
      },
      sub,
    );
    renderer.flush();

    // 普通移动更新被 poseLocked 忽略
    renderer.update('player', { x: 400, y: 300, sortY: 300, facing: 'left' });
    renderer.flush();
    expect(sub.rawRoot.getAttribute('transform')).toBe('translate(220.0 180.0)');
    expect(sub.rawRoot.getAttribute('data-facing')).toBe('right');

    // force: true 或 poseLocked: false 可合法更新
    renderer.update('player', { x: 240, y: 190, sortY: 190, facing: 'down', poseLocked: false });
    renderer.flush();
    expect(sub.rawRoot.getAttribute('transform')).toBe('translate(240.0 190.0)');
    expect(sub.rawRoot.getAttribute('data-facing')).toBe('down');

    renderer.dispose();
  });

  it('增量 Y-Sort 使用 (sortY, depthPriority, mountOrder) 确定性排序，有序零移动、乱序仅最小 insertBefore', () => {
    setRenderDiagnosticsEnabled(true);
    const svg = makeWorldSvg();
    const diag = new SceneRenderStatsCollector('town', 'sess-2');
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, diagnostics: diag });
    const yLayer = renderer.getLayer('y-sorted') as unknown as FakeSvgEl;

    // 预挂载静止设施节点，验证排序后保持完全相同节点身份
    const staticShelf = new FakeSvgEl('g');
    staticShelf.setAttribute('data-sort-y', '200');
    yLayer.appendChild(staticShelf);

    const a = makeEntityNode('actor-a');
    const b = makeEntityNode('actor-b');
    renderer.add(
      { id: 'actor-a', assetId: 'npc', layer: 'y-sorted', x: 50, y: 150, sortY: 150, depthPriority: 0, visible: true },
      a,
    );
    renderer.add(
      { id: 'actor-b', assetId: 'npc', layer: 'y-sorted', x: 80, y: 250, sortY: 250, depthPriority: 0, visible: true },
      b,
    );
    renderer.flush();

    expect(yLayer.children).toEqual([a.rawRoot, staticShelf, b.rawRoot]);

    // 未发生次序变化时移动 sortY，应当触发 sortSkipCount（0 DOM move）
    const movesBefore = diag.sortMoveCount;
    const skipsBefore = diag.sortSkipCount;
    renderer.update('actor-a', { y: 160, sortY: 160 });
    renderer.flush();
    expect(diag.sortMoveCount).toBe(movesBefore);
    expect(diag.sortSkipCount).toBeGreaterThan(skipsBefore);

    // 跨越 staticShelf 到 y=260（比 actor-b 靠前），仅移动 actor-a 一次
    renderer.update('actor-a', { y: 260, sortY: 260 });
    renderer.flush();
    expect(yLayer.children).toEqual([staticShelf, b.rawRoot, a.rawRoot]);
    expect(diag.sortMoveCount).toBeGreaterThan(movesBefore);
    expect(yLayer.children[0]).toBe(staticShelf);

    // 同 sortY 时按 depthPriority 稳定排序（不闪烁）
    renderer.update('actor-b', { y: 260, sortY: 260, depthPriority: 2 });
    renderer.flush();
    expect(yLayer.children).toEqual([staticShelf, a.rawRoot, b.rawRoot]);

    renderer.dispose();
  });

  it('首次整理乱序的墙段，两名角色同帧往返跨过墙脚后按真实脚点换序', () => {
    setRenderDiagnosticsEnabled(true);
    const svg = makeWorldSvg();
    const world = svg.querySelector('[data-layer="y-sorted"]')!;
    const diag = new SceneRenderStatsCollector('home', 'depth-spans');
    const rear = new FakeSvgEl('g');
    rear.setAttribute('data-sort-y', '140');
    const near = new FakeSvgEl('g');
    near.setAttribute('data-sort-y', '285');
    const tail = new FakeSvgEl('g');
    tail.setAttribute('data-sort-y', '335');
    for (const node of [tail, near, rear]) world.appendChild(node);
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, diagnostics: diag });
    renderer.flush();
    expect(world.children).toEqual([rear, near, tail]);

    const player = makeEntityNode('player');
    const pet = makeEntityNode('pet');
    renderer.add({ id: 'player', assetId: 'player', x: 120, y: 159, sortY: 160, visible: true }, player);
    renderer.add({ id: 'pet', assetId: 'pet', x: 130, y: 170, sortY: 170, visible: true }, pet);
    renderer.flush();
    expect(world.children).toEqual([rear, player.rawRoot, pet.rawRoot, near, tail]);

    const moves = diag.sortMoveCount;
    renderer.update('player', { y: 299 });
    renderer.update('pet', { y: 310, sortY: 310 });
    renderer.flush();
    expect(world.children).toEqual([rear, near, player.rawRoot, pet.rawRoot, tail]);
    expect(player.rawRoot.getAttribute('data-sort-y')).toBe('300.0');
    expect(diag.sortMoveCount).toBe(moves + 2);
    renderer.update('player', { y: 303 });
    renderer.update('pet', { y: 315 });
    renderer.flush();
    expect(diag.sortMoveCount).toBe(moves + 2);

    renderer.update('pet', { y: 172 });
    renderer.update('player', { y: 161 });
    renderer.flush();
    expect(world.children).toEqual([rear, player.rawRoot, pet.rawRoot, near, tail]);
    expect(diag.sortMoveCount).toBe(moves + 4);

    renderer.update('player', { y: 126 });
    renderer.update('pet', { y: 345 });
    renderer.flush();
    expect(world.children).toEqual([player.rawRoot, rear, near, tail, pet.rawRoot]);
    renderer.update('player', { sortY: 140.01 });
    renderer.flush();
    expect(world.children).toEqual([rear, player.rawRoot, near, tail, pet.rawRoot]);
    renderer.update('player', { sortY: 139.99 });
    renderer.flush();
    expect(world.children).toEqual([player.rawRoot, rear, near, tail, pet.rawRoot]);
    expect(renderer.getNode('player')).toBe(player.root);
    expect(renderer.getNode('pet')).toBe(pet.root);
    renderer.dispose();
  });

  it('相机迟滞可见性裁剪：边缘迟滞区不抖动，出屏隐藏，回屏立即同步并恢复可见', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, cullEnterMargin: 40, cullExitMargin: 100 });
    const npc = makeEntityNode('npc-walk');
    const visEvents: boolean[] = [];

    renderer.setCameraRect({ x: 0, y: 0, width: 400, height: 300 });
    renderer.add(
      {
        id: 'npc-walk',
        assetId: 'npc',
        layer: 'y-sorted',
        x: 200,
        y: 150,
        sortY: 150,
        visible: true,
        bounds: { offsetX: -20, offsetY: -40, width: 40, height: 40 },
      },
      npc,
      { onVisibilityChange: (_s, onScreen) => visEvents.push(onScreen) },
    );
    renderer.flush();
    expect(npc.rawRoot.style.display).toBe('');
    expect(visEvents).toEqual([true]);

    // 移到 x=480（位于 enter=40 与 exit=100 的迟滞带内）：保持可见不抖动
    renderer.update('npc-walk', { x: 480 });
    renderer.flush();
    expect(npc.rawRoot.style.display).toBe('');
    expect(visEvents).toEqual([true]);

    // 移到 x=560（左边缘 540 > 400 + 100）：真正出屏裁剪，标记 data-offscreen="true"
    renderer.update('npc-walk', { x: 560 });
    renderer.flush();
    expect(npc.rawRoot.getAttribute('data-offscreen')).toBe('true');
    expect(visEvents).toEqual([true, false]);

    // 移回 x=420（进入 enterMargin 400+40）：恢复可见并同步最新位置
    renderer.update('npc-walk', { x: 420, y: 170, sortY: 170 });
    renderer.flush();
    expect(npc.rawRoot.getAttribute('data-offscreen')).toBeNull();
    expect(npc.rawRoot.getAttribute('transform')).toBe('translate(420.0 170.0)');
    expect(visEvents).toEqual([true, false, true]);

    renderer.dispose();
  });

  it('同样 40 帧过树：屏内逐帧更新，屏外不写位置、不做深度排序，回屏首帧同步最新外观和遮挡', () => {
    setRenderDiagnosticsEnabled(true);
    const diag = new SceneRenderStatsCollector('town', 'walk-past-tree');
    const svg = makeWorldSvg();
    const layer = svg.querySelector('[data-layer="y-sorted"]')!;
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, diagnostics: diag });
    const tree = makeEntityNode('tree');
    const npc = makeEntityNode('npc');
    const bounds = { offsetX: -10, offsetY: -10, width: 20, height: 20 };
    const camera = { x: 0, y: 0, width: 400, height: 300 };
    renderer.setCameraRect(camera);
    renderer.add({ id: 'tree', assetId: 'tree', layer: 'y-sorted', x: 100, y: 150, sortY: 150, visible: true }, tree);
    renderer.add({ id: 'npc', assetId: 'npc', layer: 'y-sorted', x: 100, y: 100, sortY: 100, visible: true, bounds }, npc);
    renderer.flush();
    const walk = (direction: 1 | -1) => {
      diag.reset();
      for (let i = 1; i <= 40; i++) {
        const y = direction === 1 ? 100 + 2.5 * i : 200 - 2.5 * i;
        renderer.update('npc', { y, sortY: y });
        renderer.flush();
      }
    };
    walk(1);
    expect(diag.dirtyEntityFlushCount).toBe(40);
    expect(diag.attrWriteCount).toBe(80);
    expect(diag.sortMoveCount).toBeGreaterThan(0);
    expect(layer.children).toEqual([tree.rawRoot, npc.rawRoot]);

    renderer.setCameraRect({ ...camera, x: 800 });
    renderer.flush();
    const lastArt = vi.fn(() => '<circle/>');
    renderer.updateAppearance('npc', 'new-coat', lastArt);
    walk(-1);
    expect(renderer.getSnapshot('npc')).toMatchObject({ y: 100, sortY: 100, appearanceKey: 'new-coat' });
    expect(diag.dirtyEntityFlushCount).toBe(0);
    expect(diag.attrWriteCount).toBe(0);
    expect(diag.sortMoveCount + diag.sortSkipCount).toBe(0);
    expect(npc.rawRoot.getAttribute('data-sort-y')).toBe('200.0');
    expect(lastArt).not.toHaveBeenCalled();

    renderer.setCameraRect(camera);
    renderer.flush();
    expect(diag.dirtyEntityFlushCount).toBe(1);
    expect(lastArt).toHaveBeenCalledOnce();
    expect(npc.rawRoot.getAttribute('transform')).toBe('translate(100.0 100.0)');
    expect(npc.rawRoot.getAttribute('data-sort-y')).toBe('100.0');
    expect(layer.children).toEqual([npc.rawRoot, tree.rawRoot]);
    renderer.dispose();
  });

  it('76 单轨步态：站稳零脏提交，新步态快照透传 snapshot.gait 给 Pixi 且绝不回写旧 SVG 关节（不调 ActorGaitRig.apply）', () => {
    setRenderDiagnosticsEnabled(true);
    const diag = new SceneRenderStatsCollector('town', 'idle');
    const renderer = new SceneRenderer({ svg: makeWorldSvg() as unknown as SVGSVGElement, diagnostics: diag });
    const actor = makeEntityNode('actor');
    const art = parseFakeSvg('<g class="rig-thigh" data-limb="a"/><g class="rig-shin" data-limb="a"><g class="rig-foot"/></g>');
    (actor.artEl as unknown as FakeSvgEl).appendChild(art);
    const gait: ActorGaitState = { kind: 'walk', phase: 0, blend: 0 };
    const solve = vi.spyOn(ActorGaitRig.prototype, 'apply');
    vi.stubGlobal('document', { documentElement: { dataset: { motion: 'on' } } });
    vi.stubGlobal('window', {});
    try {
      renderer.add({ id: 'actor', assetId: 'actor', layer: 'y-sorted', x: 120, y: 125, sortY: 125, visible: true, facing: 'down', gait }, actor);
      renderer.flush();
      solve.mockClear();
      diag.reset();
      for (let i = 0; i < 60; i++) renderer.flush();
      expect(diag.dirtyEntityFlushCount).toBe(0);
      expect(diag.attrWriteCount).toBe(0);
      expect(solve).not.toHaveBeenCalled();

      renderer.update('actor', { gait: { ...gait, phase: .25, blend: .5 } });
      renderer.flush();
      expect(renderer.getSnapshot('actor')?.gait?.phase).toBe(.25);
      expect(renderer.getSnapshot('actor')?.gait?.blend).toBe(.5);

      renderer.update('actor', { gait: { ...gait, phase: .25, blend: .5, dragHand: 'left' } });
      renderer.flush();
      expect(renderer.getSnapshot('actor')?.gait?.dragHand).toBe('left');

      renderer.update('actor', { gait: { ...gait, phase: .25, blend: .5, dragHand: 'left', facing: 'right' } });
      renderer.flush();
      expect(renderer.getSnapshot('actor')?.facing).toBe('right');
      expect(actor.rawRoot.getAttribute('data-facing')).toBe('right');
      expect(solve).not.toHaveBeenCalled();
    } finally {
      solve.mockRestore();
      renderer.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('覆盖外景仅合并显示提交，保留最新位置、朝向包围盒与原地节点；恢复首帧补齐，销毁丢弃待提交外观', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, cullEnterMargin: 40, cullExitMargin: 100 });
    const bus = makeEntityNode('bus');
    renderer.setCameraRect({ x: 0, y: 0, width: 400, height: 300 });
    renderer.add({ id: 'bus', assetId: 'bus', layer: 'y-sorted', x: 560, y: 100, sortY: 100, visible: true,
      bounds: { offsetX: -20, offsetY: -20, width: 40, height: 40 } }, bus);
    renderer.flush();
    expect(bus.rawRoot.getAttribute('data-offscreen')).toBe('true');
    renderer.update('bus', { bounds: { offsetX: -130, offsetY: -20, width: 260, height: 40 } });
    renderer.flush();
    expect(bus.rawRoot.getAttribute('data-offscreen')).toBeNull();
    renderer.setPresentationActive(false);
    const stale = vi.fn(() => '<rect/>');
    const current = vi.fn(() => '<path/>');
    renderer.updateAppearance('bus', 'opening', stale);
    for (let i = 1; i <= 40; i++) {
      renderer.update('bus', { x: 560 - 5 * i, y: 100 + i });
      renderer.flush();
    }
    renderer.updateAppearance('bus', 'open', current);
    renderer.flush();
    expect(renderer.getNode('bus')).toBe(bus.root);
    expect(renderer.getSnapshot('bus')).toMatchObject({ x: 360, y: 140, sortY: 140 });
    expect(bus.rawRoot.getAttribute('transform')).toBe('translate(560.0 100.0)');
    expect(current).not.toHaveBeenCalled();
    renderer.setPresentationActive(true);
    renderer.flush();
    expect(current).toHaveBeenCalledOnce();
    expect(stale).not.toHaveBeenCalled();
    expect(bus.rawRoot.getAttribute('transform')).toBe('translate(360.0 140.0)');
    expect(bus.rawRoot.getAttribute('data-sort-y')).toBe('140.0');
    renderer.setPresentationActive(false);
    renderer.updateAppearance('bus', 'closing', stale);
    renderer.dispose();
    renderer.setPresentationActive(true);
    renderer.flush();
    expect(stale).not.toHaveBeenCalled();
    expect(renderer.entityCount).toBe(0);
    expect(renderer.indexStats.indexed).toBe(0);
  });

  it('隐藏的实体重新显示时同步最新快照：加进来时就是隐藏的节点原地显示也有 transform，隐藏期间的位移不丢（48 号）', () => {
    const svg = makeWorldSvg();
    const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement });
    const clerk = makeEntityNode('clerk');
    renderer.setCameraRect({ x: 0, y: 0, width: 400, height: 300 });
    // 先登记、暂不显示（等人走进场景再出现）
    renderer.add({ id: 'clerk', assetId: 'npc', layer: 'y-sorted', x: 120, y: 80, sortY: 80, visible: false }, clerk);
    renderer.flush();
    expect(clerk.rawRoot.style.display).toBe('none');
    expect(clerk.rawRoot.getAttribute('transform')).toBeNull();
    // 隐藏期间挪到 (200, 140)：隐藏的实体不写位置
    renderer.update('clerk', { x: 200, y: 140, sortY: 140 });
    renderer.flush();
    expect(clerk.rawRoot.getAttribute('transform')).toBeNull();
    // 原地显示：位置是隐藏期间的最新值，不是「从来没有过 transform」（那样会画在世界原点）
    renderer.update('clerk', { visible: true });
    renderer.flush();
    expect(clerk.rawRoot.style.display).toBe('');
    expect(clerk.rawRoot.getAttribute('transform')).toBe('translate(200.0 140.0)');
    // 再隐藏、再显示：位置照旧
    renderer.update('clerk', { visible: false });
    renderer.flush();
    expect(clerk.rawRoot.style.display).toBe('none');
    renderer.update('clerk', { visible: true });
    renderer.flush();
    expect(clerk.rawRoot.style.display).toBe('');
    expect(clerk.rawRoot.getAttribute('transform')).toBe('translate(200.0 140.0)');

    renderer.dispose();
  });
});

describe('Doc 39 — BoundedSvgCache、外观键稳定、SceneRuntime 单 RAF 与公共双扇门', () => {
  it('BoundedSvgCache 命中复用、LRU 有界淘汰、版本号失效与多实例 SVG defs ID 隔离', () => {
    const cache = new BoundedSvgCache({ maxEntries: 8, maxBytes: 40_000, version: 'v1' });
    let buildCount = 0;
    const sampleBuilder = () => {
      buildCount += 1;
      return '<defs><linearGradient id="g0"><stop offset="0%" stop-color="#f0a"/></linearGradient></defs><rect fill="url(#g0)" width="20" height="20"/>';
    };

    const first = cache.getOrCreate('hero', sampleBuilder, true);
    const second = cache.getOrCreate('hero', sampleBuilder, true);
    expect(buildCount).toBe(1);
    expect(cache.stats.hits).toBe(1);
    expect(cache.stats.misses).toBe(1);

    // 两次取出的实例 ID 绝不冲突且内部 url(#...) 正确改写
    const id1 = first.match(/id="([^"]+)"/)?.[1];
    const id2 = second.match(/id="([^"]+)"/)?.[1];
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);
    expect(first).toContain(`url(#${id1})`);
    expect(second).toContain(`url(#${id2})`);

    // 超出 maxEntries 触发 LRU 淘汰
    for (let i = 0; i < 12; i++) {
      cache.getOrCreate(`item-${i}`, () => `<rect id="r" width="${i}"/>`, false);
    }
    expect(cache.size).toBeLessThanOrEqual(8);
    expect(cache.stats.evictions).toBeGreaterThan(0);

    // 版本号变更整体失效
    cache.setVersion('v2');
    expect(cache.size).toBe(0);
    expect(cache.estimatedBytes).toBe(0);
    cache.dispose();
  });

  it('buildActorAppearanceKey 不受位置变化影响，但对服饰、朝向、制服与随身包/手持物敏感', () => {
    const kDown = buildActorAppearanceKey({ look: { outfit: DEFAULT_OUTFIT }, facing: 'down' });
    const kDownSame = buildActorAppearanceKey({ look: { outfit: { ...DEFAULT_OUTFIT } }, facing: 'down' });
    expect(kDown).toBe(kDownSame);

    const kLeft = buildActorAppearanceKey({ look: { outfit: DEFAULT_OUTFIT }, facing: 'left' });
    expect(kLeft).not.toBe(kDown);

    const kWithHand = buildActorAppearanceKey({
      look: { outfit: DEFAULT_OUTFIT },
      facing: 'down',
      equippedBags: { leftHandBag: undefined, rightHandBag: undefined, backBag: undefined, leftHandheldId: 'wand_butterfly', rightHandheldId: null },
    });
    expect(kWithHand).not.toBe(kDown);
  });

  it('SceneRuntime 单一世界 RAF 计数正确，两阶段 tick→commit 顺序与 dispose 清零无泄漏', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return nextRafId++;
    });
    globalThis.cancelAnimationFrame = vi.fn();

    try {
      const before = getRenderDebugSnapshot();
      const scope = new SceneScope();
      const runtime = new SceneRuntime({
        sceneId: 'test-map',
        sessionId: 'sess-rt',
        scope,
        cameraBounds: { worldMinX: 0, worldMaxX: 1000, defaultViewW: 600, viewH: 360 },
      });

      const changed = runtime.projectionChanged();
      const otherOverlay = runtime.projectionChanged();
      expect(changed('basket', 1)).toBe(true);
      expect(changed('basket', 1)).toBe(false);
      expect(otherOverlay('basket', 1)).toBe(true);
      expect(changed('basket', 2)).toBe(true);
      runtime.setViewport(1180, 820);
      expect(changed('basket', 2)).toBe(true);
      const cameraBeforeInput = runtime.camera.x;
      const order: string[] = [];
      runtime.onInput(() => {
        order.push('input');
        runtime.panCameraByLogical(-120, 0);
      });
      runtime.onTick(() => order.push('tick'));
      runtime.onCommit(() => order.push('commit'));
      runtime.enter();

      expect(getRenderDebugSnapshot().activeWorldRafCount).toBe(before.activeWorldRafCount + 1);

      // One shared frame drains touch input before simulation and view commit.
      const cb = rafCallbacks.shift();
      expect(cb).toBeTypeOf('function');
      cb!(16.67);
      expect(order).toEqual(['input', 'tick', 'commit']);
      expect(changed('basket', 2)).toBe(true);
      expect(changed('basket', 2)).toBe(false);
      expect((runtime.camera.x - cameraBeforeInput) * runtime.camera.metrics.scale).toBeCloseTo(120);

      // pause 归零，resume 恢复 1
      runtime.pause();
      expect(getRenderDebugSnapshot().activeWorldRafCount).toBe(before.activeWorldRafCount);
      runtime.resume();
      expect(getRenderDebugSnapshot().activeWorldRafCount).toBe(before.activeWorldRafCount + 1);

      // dispose 彻底释放 RAF 与 scope
      scope.dispose();
      expect(getRenderDebugSnapshot().activeWorldRafCount).toBe(before.activeWorldRafCount);
      expect(getRenderDebugSnapshot().activeScopeCount).toBe(before.activeScopeCount);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  it('57 号 R1 / R2：提交阶段先落实体几何再跑 commit 回调和渲染器 flush；站着不动的角色经 updateActor 提交同一份快照不写任何属性', () => {
    setRenderDiagnosticsEnabled(true);
    const rafCallbacks: FrameRequestCallback[] = [];
    let nextRafId = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return nextRafId++;
    });
    globalThis.cancelAnimationFrame = vi.fn();

    try {
      const svg = makeWorldSvg();
      const diag = new SceneRenderStatsCollector('bank', 'sess-57');
      const renderer = new SceneRenderer({ svg: svg as unknown as SVGSVGElement, diagnostics: diag });
      const scope = new SceneScope();
      const runtime = new SceneRuntime({
        sceneId: 'bank',
        sessionId: 'sess-57',
        scope,
        cameraBounds: { worldMinX: 0, worldMaxX: 1000, defaultViewW: 600, viewH: 360 },
      });
      runtime.attachRenderer(renderer);
      const def: GeometryDef = {
        defId: 'doc39_bench',
        assetId: 'bank.fixture.waiting_bench',
        origin: 'ground-anchor',
        colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 80, h: 12 }, group: 'fixture', blocks: ['player'] }],
        placement: [],
        anchors: [{ id: 'approach', kind: 'approach', point: { x: 0, y: 44 }, facing: 'up' }],
        depthOffset: 0,
      };
      runtime.geometry.registerDefinition(def);
      // 挂载（帧外）：立即生效，渲染器第一次 flush 之前注册表已经是完整的
      const bench: GeometryInstance = { instanceId: 'bench_1', defId: def.defId, mapId: 'bank', transform: { x: 300, y: 240, rotation: 0, scaleX: 1, scaleY: 1 } };
      runtime.geometry.registerEntity(bench);
      const rev0 = runtime.geometry.geometryRevision('bank');
      // 一次更新算几笔版本由注册表决定：在独立注册表上做一次等价更新取增量
      const probe = new EntityGeometryRegistry();
      probe.registerDefinition(def);
      probe.registerInstance(bench);
      const probeRev = probe.geometryRevision('bank');
      probe.updateInstance({ ...bench, transform: { ...bench.transform, x: 360 } });
      const updateDelta = probe.geometryRevision('bank') - probeRev;
      const node = makeEntityNode('player');
      renderer.addActor(actorPoseSnapshot({ id: 'player', x: 300, y: 290, facing: 'down', walking: false }), { assetId: 'bank.player', subparts: node, neverCull: true });
      renderer.flush();
      expect(node.rawRoot.getAttribute('transform')).toBe('translate(300.0 290.0)');

      const order: string[] = [];
      runtime.onTick(() => {
        order.push(`tick rev=${runtime.geometry.geometryRevision('bank')}`);
        // 帧内搬长椅：这一帧里 tick 读到的还是提交前的世界
        runtime.geometry.updateEntity('bench_1', { transform: { x: 360 } });
        order.push(`tick-after rev=${runtime.geometry.geometryRevision('bank')} x=${runtime.geometry.registry.getResolved('bench_1')?.origin.x}`);
      });
      runtime.onCommit(() => {
        // commit 回调：几何已经落地（导航缓存在这里按版本失效正好）
        order.push(`commit rev=${runtime.geometry.geometryRevision('bank')} x=${runtime.geometry.registry.getResolved('bench_1')?.origin.x}`);
      });
      runtime.onCommit(() => renderer.updateActor(actorPoseSnapshot({ id: 'player', x: 300, y: 290, facing: 'down', walking: false })));
      runtime.enter();
      rafCallbacks.shift()!(16.67);
      expect(order).toEqual([`tick rev=${rev0}`, `tick-after rev=${rev0} x=300`, `commit rev=${rev0 + updateDelta} x=360`]);
      order.length = 0;
      // 第二帧：同值的更新不再是物理变化，版本不动；同一份快照不产生任何属性写入
      const writes = diag.attrWriteCount;
      rafCallbacks.shift()!(16.67);
      expect(order).toEqual([`tick rev=${rev0 + updateDelta}`, `tick-after rev=${rev0 + updateDelta} x=360`, `commit rev=${rev0 + updateDelta} x=360`]);
      expect(diag.attrWriteCount).toBe(writes);
      // 第三帧：走起来才写
      runtime.onCommit(() => renderer.updateActor(actorPoseSnapshot({ id: 'player', x: 320, y: 290, facing: 'right', walking: true, gait: { kind: 'walk', phase: 0.5, blend: 0 } })));
      rafCallbacks.shift()!(16.67);
      expect(node.rawRoot.getAttribute('transform')).toBe('translate(320.0 290.0)');
      expect(node.rawRoot.getAttribute('data-facing')).toBe('right');
      expect(diag.attrWriteCount).toBeGreaterThan(writes);
      scope.dispose();
      expect(runtime.geometry.registry.listInstances('bank')).toEqual([]);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  it('公共双扇门组件被超市与银行共同复用，支持平滑 openRatio 与安全文本转义', () => {
    const marketOpen = renderMarketDoubleDoorSVG({ labelEn: 'ENTRANCE', open: true });
    const bankClosed = renderBankDoubleDoorSVG({ open: false });
    expect(marketOpen).toContain('data-open="true"');
    expect(marketOpen).toContain('data-open-ratio="1.00"');
    expect(bankClosed).toContain('data-open="false"');
    expect(bankClosed).toContain('data-open-ratio="0.00"');

    const halfOpen = renderDoubleDoorSVG({
      labelEn: 'A & B <Door>',
      openRatio: 0.5,
      theme: DOUBLE_DOOR_THEMES.market(),
    });
    expect(halfOpen).toContain('data-open="true"');
    expect(halfOpen).toContain('data-open-ratio="0.50"');
    expect(halfOpen).toContain('A &amp; B &lt;Door&gt;');
  });
});
