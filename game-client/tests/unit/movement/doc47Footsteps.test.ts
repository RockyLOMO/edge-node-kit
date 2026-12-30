/**
 * 47 号 M3 — 公共脚印：真实落脚采样（纯逻辑）与效果层的上限 / 淡出 / 回收。
 *
 * 采样器只认「这一帧从哪里走到了哪里」：步距、左右交替、法线偏移、切线朝向、低帧率补点、瞬移重置都在这里核对；
 * 效果层用最小的假 DOM 节点验证草地 3 / 室内 1、96 池上限、换材质立即收敛、单调淡出、清理与视口恢复。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FOOTPRINT_SHAPES,
  FOOTPRINT_SURFACES,
  MAX_FOOTPRINTS_PER_FRAME,
  TELEPORT_DISTANCE,
  advanceFootstepSampler,
  createFootstepSampler,
  humanFootprintKind,
  humanFootprintKindOf,
  resetFootstepSampler,
  type FootprintSurface,
} from '../../../src/core/scene/movement/footsteps';
import { FootprintLayer, FOOTPRINT_POOL_LIMIT } from '../../../src/ui/scene/movement/footprintLayer';
import { HUMAN_GAIT3D_SPECS, reachableHumanStride } from '../../../src/core/scene/movement/humanGait3d';
import { loadContent } from '../../helpers';

/** 效果层用到的最小假节点：只要 setAttribute / dataset / style / innerHTML / appendChild */
class StubNode {
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: StubNode[] = [];
  markup = '';
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | undefined {
    return this.attrs.get(name);
  }
  set innerHTML(value: string) {
    this.markup = value;
  }
  get innerHTML(): string {
    return this.markup;
  }
  appendChild(child: StubNode): StubNode {
    this.children.push(child);
    return child;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('47 M3 — 落脚采样：只来自真实连续位移', () => {
  it('0 位移不产印；第一次调用只建立基线', () => {
    const s = createFootstepSampler();
    expect(advanceFootstepSampler(s, 100, 100, 'human_shoe', 'grass')).toEqual([]);
    expect(advanceFootstepSampler(s, 100, 100, 'human_shoe', 'grass')).toEqual([]);
    expect(s.has).toBe(true);
  });

  it('连续走过一个步距落一枚：位置在走过线段上，左右脚沿法线交替', () => {
    const s = createFootstepSampler();
    const stride = FOOTPRINT_SHAPES.human_shoe.stride;
    advanceFootstepSampler(s, 0, 0, 'human_shoe', 'grass');
    const a = advanceFootstepSampler(s, stride, 0, 'human_shoe', 'grass');
    expect(a).toHaveLength(1);
    // 向 +X 走：脚印朝向 rotate(90)，第一枚落在终点，法线偏移 6（屏幕坐标下 +1 侧是 +Y）
    expect(a[0].x).toBeCloseTo(stride, 5);
    // 朝右走时左手侧是屏幕上方（-Y），先落左脚
    expect(a[0].y).toBeCloseTo(-6, 5);
    expect(a[0].rotDeg).toBeCloseTo(90, 3);
    expect(a[0].side).toBe(-1);
    const b = advanceFootstepSampler(s, stride * 2, 0, 'human_shoe', 'grass');
    expect(b).toHaveLength(1);
    expect(b[0].x).toBeCloseTo(stride * 2, 5);
    expect(b[0].y).toBeCloseTo(6, 5);
    expect(b[0].side).toBe(1);
    expect(b[0].rotDeg).toBeCloseTo(90, 3);
  });

  it('不足一个步距不产印，距离跨帧累计', () => {
    const s = createFootstepSampler();
    advanceFootstepSampler(s, 0, 0, 'human_shoe', 'grass');
    expect(advanceFootstepSampler(s, 10, 0, 'human_shoe', 'grass')).toEqual([]);
    expect(advanceFootstepSampler(s, 20, 0, 'human_shoe', 'grass')).toEqual([]);
    expect(advanceFootstepSampler(s, 30, 0, 'human_shoe', 'grass')).toHaveLength(1);
  });

  it('多段转角：每枚脚印的朝向取自己所在那一段的切线', () => {
    const s = createFootstepSampler();
    resetFootstepSampler(s, 0, 0);
    advanceFootstepSampler(s, 20, 0, 'human_shoe', 'paving');
    const corner = advanceFootstepSampler(s, 40, 0, 'human_shoe', 'paving');
    expect(corner[0].rotDeg).toBeCloseTo(90, 3);
    advanceFootstepSampler(s, 40, 5, 'human_shoe', 'paving');
    const turn = advanceFootstepSampler(s, 40, 34, 'human_shoe', 'paving');
    expect(turn[0].rotDeg).toBeCloseTo(180, 3); // 向 +Y 走：脚印朝下
  });

  it('低帧率：一帧走了很长的路也最多 2 枚，只保留最近的，下一帧不补历史', () => {
    const s = createFootstepSampler();
    resetFootstepSampler(s, 0, 0);
    const long = advanceFootstepSampler(s, 80, 0, 'human_shoe', 'grass');
    expect(long.length).toBeLessThanOrEqual(MAX_FOOTPRINTS_PER_FRAME);
    expect(long).toHaveLength(2);
    // 最近的两枚：离终点 5 与 30（步距 25）
    expect(long[1].x).toBeCloseTo(75, 5);
    expect(long[0].x).toBeCloseTo(50, 5);
    const next = advanceFootstepSampler(s, 82, 0, 'human_shoe', 'grass');
    expect(next).toEqual([]);
  });

  it('瞬移 / 门户 / 读档 / 离线重同步：超过阈值只重置基线，不补历史', () => {
    const s = createFootstepSampler();
    resetFootstepSampler(s, 0, 0);
    advanceFootstepSampler(s, 12, 0, 'human_shoe', 'grass');
    const jumped = 12 + TELEPORT_DISTANCE + 1;
    expect(advanceFootstepSampler(s, jumped, 0, 'human_shoe', 'grass')).toEqual([]);
    // 基线已重置：从新位置重新累计，不把跳跃前的 12 算进来
    expect(advanceFootstepSampler(s, jumped + 24, 0, 'human_shoe', 'grass')).toEqual([]);
    const after = advanceFootstepSampler(s, jumped + 26, 0, 'human_shoe', 'grass');
    expect(after).toHaveLength(1);
    expect(after[0].x).toBeCloseTo(jumped + 25, 5);
  });

  it('水面 / 空中 / 乘车 / 坐卧（none）不产印，并清空累计', () => {
    const s = createFootstepSampler();
    resetFootstepSampler(s, 0, 0);
    advanceFootstepSampler(s, 20, 0, 'human_shoe', 'grass');
    expect(advanceFootstepSampler(s, 50, 0, 'human_shoe', 'none')).toEqual([]);
    expect(s.acc).toBe(0);
    expect(advanceFootstepSampler(s, 70, 0, 'human_shoe', 'grass')).toEqual([]);
  });

  it('物种各自的真实步距：猫 15、狗 18、兔 22、鸭 13；兔子一组并排双足印算 1 枚', () => {
    expect(FOOTPRINT_SHAPES.cat.stride).toBe(15);
    expect(FOOTPRINT_SHAPES.dog.stride).toBe(18);
    expect(FOOTPRINT_SHAPES.rabbit.stride).toBe(22);
    expect(FOOTPRINT_SHAPES.duck.stride).toBe(13);
    expect(FOOTPRINT_SHAPES.rabbit.pair).toBe(true);
    expect(FOOTPRINT_SHAPES.rabbit.lateral).toBe(0);
    for (const kind of ['cat', 'dog', 'rabbit', 'duck'] as const) expect(FOOTPRINT_SHAPES[kind].pair || FOOTPRINT_SHAPES[kind].lateral > 0).toBe(true);
    const s = createFootstepSampler();
    resetFootstepSampler(s, 0, 0);
    const hops = advanceFootstepSampler(s, 66, 0, 'rabbit', 'grass');
    expect(hops).toHaveLength(2); // 一次跳跃的前后足成对落点是一枚
    expect(hops.every((h) => h.kind === 'rabbit' && h.y === 0)).toBe(true);
  });

  it('材质表：木地板 / 瓷砖 / 硬地每实体 1 枚，草地 / 沙地 3 枚，none 为 0；寿命与透明度按方案', () => {
    expect(FOOTPRINT_SURFACES.home_wood).toMatchObject({ maxPerActor: 1, lifetimeMs: 500, opacity: 0.18, color: '#7B6C63' });
    expect(FOOTPRINT_SURFACES.indoor_tile).toMatchObject({ maxPerActor: 1, lifetimeMs: 500, opacity: 0.18 });
    expect(FOOTPRINT_SURFACES.grass).toMatchObject({ maxPerActor: 3, lifetimeMs: 1100, opacity: 0.3, color: '#507C48' });
    expect(FOOTPRINT_SURFACES.paving).toMatchObject({ maxPerActor: 1, lifetimeMs: 550, opacity: 0.15, color: '#6E7069' });
    expect(FOOTPRINT_SURFACES.sand).toMatchObject({ maxPerActor: 3, lifetimeMs: 1200, opacity: 0.3, color: '#A48460' });
    expect(FOOTPRINT_SURFACES.none.maxPerActor).toBe(0);
  });

  it('人物脚印按真实鞋袜状态：鞋底印 / 袜印 / 裸足印', () => {
    const content = loadContent();
    expect(humanFootprintKind(true, true)).toBe('human_shoe');
    expect(humanFootprintKind(false, true)).toBe('human_sock');
    expect(humanFootprintKind(false, false)).toBe('human_bare');
    expect(humanFootprintKindOf({ shoes: 'shoes_pink', socks: 'socks_white' }, content)).toBe('human_shoe');
    expect(humanFootprintKindOf({ shoes: 'shoes_none', socks: 'socks_rainbow' }, content)).toBe('human_sock');
    expect(humanFootprintKindOf({ shoes: 'shoes_none', socks: 'socks_none' }, content)).toBe('human_bare');
    // 旧档没有袜子槽位：按不穿处理
    expect(humanFootprintKindOf({ shoes: 'shoes_pink' }, content)).toBe('human_shoe');
    expect(humanFootprintKindOf(undefined, content)).toBe('human_bare');
  });
});

describe('47 M3 — 效果层：每实体上限、96 池、淡出与回收', () => {
  function makeLayer(): { layer: FootprintLayer; root: StubNode } {
    vi.stubGlobal('document', { createElementNS: () => new StubNode() });
    const root = new StubNode();
    return { layer: new FootprintLayer(root as unknown as Element), root };
  }
  const WALK = { key: 'player', kind: 'human_shoe' as const, moving: true, visible: true };

  it('草地每个实体最多 3 枚并依次淘汰最旧的；木地板 / 瓷砖最多 1 枚', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, x: 0, y: 0, surface: 'grass' }, 0);
    let x = 0;
    for (let i = 1; i <= 4; i++) {
      x += 26;
      layer.track({ ...WALK, x, y: 0, surface: 'grass' }, i * 100);
    }
    expect(layer.activeCount).toBe(3);
    expect(layer.activeCount).toBe(FOOTPRINT_SURFACES.grass.maxPerActor);
    const wood = makeLayer().layer;
    wood.track({ ...WALK, key: 'a', x: 0, y: 0, surface: 'home_wood' }, 0);
    for (let i = 1; i <= 4; i++) wood.track({ ...WALK, key: 'a', x: i * 26, y: 0, surface: 'home_wood' }, i * 100);
    expect(wood.activeCount).toBe(1);
    expect(wood.poolSize).toBeLessThanOrEqual(2); // 旧的回收复用，不无限建节点
  });

  it('每个实体各自计数：两个人的脚印互不挤占', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, key: 'a', x: 0, y: 0, surface: 'grass' }, 0);
    layer.track({ ...WALK, key: 'b', x: 0, y: 500, surface: 'grass' }, 0);
    for (let i = 1; i <= 3; i++) {
      layer.track({ ...WALK, key: 'a', x: i * 26, y: 0, surface: 'grass' }, i * 100);
      layer.track({ ...WALK, key: 'b', x: i * 26, y: 500, surface: 'grass' }, i * 100);
    }
    expect(layer.activeCount).toBe(6);
  });

  it('草地换成室内 / 硬地时立即遵守新上限', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, x: 0, y: 0, surface: 'grass' }, 0);
    for (let i = 1; i <= 3; i++) layer.track({ ...WALK, x: i * 26, y: 0, surface: 'grass' }, i * 100);
    expect(layer.activeCount).toBe(3);
    layer.track({ ...WALK, x: 108, y: 0, surface: 'paving' }, 400);
    expect(layer.activeCount).toBe(1);
  });

  it('淡出按 (1 − age / lifetime)^1.5 单调递减，到期回收，注入单调时钟即可', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, x: 0, y: 0, surface: 'grass' }, 1000);
    layer.track({ ...WALK, x: 26, y: 0, surface: 'grass' }, 1016);
    const node = (layer as unknown as { el: StubNode }).el.children[0]!;
    expect(Number(node.getAttribute('opacity'))).toBeCloseTo(0.3, 5);
    const seen: number[] = [Number(node.getAttribute('opacity'))];
    for (let t = 1100; t <= 2100; t += 100) {
      layer.commit(t);
      const op = Number(node.getAttribute('opacity'));
      expect(op).toBeLessThanOrEqual(seen[seen.length - 1]! + 1e-9);
      if (layer.activeCount > 0) seen.push(op);
    }
    // 寿命 1100ms：最后一枚 1016 落地，2116 之后全部消失
    layer.commit(2200);
    expect(layer.activeCount).toBe(0);
    expect(node.style.display).toBe('none');
  });

  it('停下 1.2 秒后草地上的印全部消失（不再有新印）', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, x: 0, y: 0, surface: 'grass' }, 0);
    for (let i = 1; i <= 3; i++) layer.track({ ...WALK, x: i * 26, y: 0, surface: 'grass' }, i * 16);
    const stoppedAt = 48;
    layer.commit(stoppedAt + 1200);
    expect(layer.activeCount).toBe(0);
  });

  it('全场节点池上限 96：超出淘汰最旧的，已创建节点数不增长', () => {
    const { layer } = makeLayer();
    let t = 0;
    for (let actor = 0; actor < 40; actor++) {
      layer.track({ ...WALK, key: `a${actor}`, x: 0, y: actor * 200, surface: 'grass' }, (t += 1));
      for (let i = 1; i <= 3; i++) layer.track({ ...WALK, key: `a${actor}`, x: i * 26, y: actor * 200, surface: 'grass' }, (t += 1));
    }
    expect(layer.activeCount).toBe(FOOTPRINT_POOL_LIMIT);
    expect(layer.poolSize).toBe(FOOTPRINT_POOL_LIMIT);
  });

  it('屏外不生成、不补；回到可见时重置步距基线；没在移动时不产印', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, x: 0, y: 0, surface: 'grass', visible: false }, 0);
    for (let i = 1; i <= 5; i++) layer.track({ ...WALK, x: i * 26, y: 0, surface: 'grass', visible: false }, i * 16);
    expect(layer.activeCount).toBe(0);
    // 回到可见：第一帧只建基线，不会把屏外走过的路补出来
    layer.track({ ...WALK, x: 200, y: 0, surface: 'grass' }, 200);
    expect(layer.activeCount).toBe(0);
    layer.track({ ...WALK, x: 217, y: 0, surface: 'grass' }, 216);
    expect(layer.activeCount).toBe(1);
    // 原地站着 / 原地转身：不产印
    for (let i = 0; i < 5; i++) layer.track({ ...WALK, x: 217, y: 0, moving: false, surface: 'grass' }, 300 + i * 16);
    layer.commit(2000);
    expect(layer.activeCount).toBe(0);
  });

  it('clear() 立刻清空且节点复用；离场 actor 5 秒后连同脚印一起忘掉', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, key: 'npc:1', x: 0, y: 0, surface: 'paving' }, 0);
    layer.track({ ...WALK, key: 'npc:1', x: 26, y: 0, surface: 'paving' }, 16);
    expect(layer.activeCount).toBe(1);
    const size = layer.poolSize;
    layer.clear();
    expect(layer.activeCount).toBe(0);
    layer.track({ ...WALK, key: 'npc:2', x: 0, y: 0, surface: 'paving' }, 20);
    layer.track({ ...WALK, key: 'npc:2', x: 26, y: 0, surface: 'paving' }, 36);
    expect(layer.poolSize).toBe(size);
    layer.commit(36 + 5000 + 1);
    expect(layer.activeCount).toBe(0);
  });

  it('同一落脚事件可以派生其它视觉（脚步扬尘）：每枚脚印只回调一次', () => {
    const { layer, root } = makeLayer();
    const seen: Array<[number, number]> = [];
    layer.track({ ...WALK, x: 0, y: 0, surface: 'home_wood' }, 0);
    layer.track({ ...WALK, x: 26, y: 0, surface: 'home_wood' }, 220, (x, y) => seen.push([x, y]));
    expect(seen).toHaveLength(1);
    // 以触地脚定位，前伸量由当前有效步距、支撑时长和着地比例共同决定。
    const { stance, brake } = HUMAN_GAIT3D_SPECS.walk;
    const stride = reachableHumanStride('walk', HUMAN_GAIT3D_SPECS.walk, .265);
    expect(seen[0]![0]).toBeCloseTo(stride + 2 * stride * stance * brake, 5);
    expect(root.children[0].children[0].getAttribute('transform')).toContain(`translate(${(stride + 2 * stride * stance * brake).toFixed(1)} `);
  });

  it('同一实体重复上报不重复登记：actor 记录数不随帧数增长', () => {
    const { layer } = makeLayer();
    const stride = reachableHumanStride('walk', HUMAN_GAIT3D_SPECS.walk, .265);
    for (let i = 0; i <= Math.ceil(2 * stride); i++) layer.track({ ...WALK, x: i, y: 0, surface: 'grass' }, i * 16);
    // 每帧 1 世界单位走过两步：两枚印，池里两个节点
    expect(layer.activeCount).toBe(2);
    expect(layer.poolSize).toBe(2);
  });

  it('脚印种类决定美术；不产印的材质不建节点', () => {
    const { layer } = makeLayer();
    layer.track({ ...WALK, key: 'cat', kind: 'cat', x: 0, y: 0, surface: 'grass' }, 0);
    layer.track({ ...WALK, key: 'cat', kind: 'cat', x: 15, y: 0, surface: 'grass' }, 16);
    const first = (layer as unknown as { el: StubNode }).el.children[0]!;
    expect(first.dataset.kind).toBe('cat');
    expect(first.innerHTML).toContain('<circle');
    expect(layer.poolSize).toBe(2); // 猫四拍，半周期有两次接触
    layer.track({ ...WALK, key: 'duck', kind: 'duck', x: 0, y: 300, surface: 'water' as FootprintSurface }, 20);
    expect(layer.poolSize).toBe(2);
  });
});
