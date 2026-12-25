/**
 * 57 号 R3 / R4：统一交互生命周期与语音绑定。
 *
 * 以前每张图各写一套「走近 → 执行」：小屋的 approachAndPerform 接了事务，家具 / 相框 / 伞架 / 各场景的
 * walkTo 各有各的取消与不可达语义；`count_blocks` 这类动作句在**走近之前**就读了（取消也误报）。
 *
 * 这里钉住统一管线的硬规则：
 * - 走不到 / 途中取消 / 被新意图抢占 / 预约失败 / 离场：一律不执行 perform、一律不读动作语句；
 * - 动作语句只在「到达 + perform 报告成功」之后读一次，名词只在激活时读一次；
 * - 同步不可达 / 被门禁拦下 / 预约失败时事务如实 fail，绝不停在 approaching，也绝不「走不到却把动作执行了」；
 * - 语音绑定：动作语句组必须同时「目录里有」且「definition 声明了这个动作」。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { OccupancyManager, occupancySlotKey } from '../../../src/core/scene/navigation/spatialAnchors';
import type { SceneEntityRef, SceneEvent } from '../../../src/core/scene/contracts';
import {
  InteractionLifecycle,
  INTERACTION_UNREACHABLE_MESSAGE_EN,
  type InteractionOutcome,
  type InteractionRequest,
  type InteractionVoiceRefs,
  type InteractionWalkRequest,
  type InteractionWalkStatus,
} from '../../../src/core/interaction/lifecycle';
import { bindInteractionVoice, declaredActionsOf, hasActionSpeechGroup } from '../../../src/core/interaction/voiceBinding';

const TARGET: SceneEntityRef = { sceneId: 'home', kind: 'furniture', id: 'bed_1' };

interface Harness {
  readonly lifecycle: InteractionLifecycle;
  readonly actions: ActionTransactionController;
  readonly occupancy: OccupancyManager;
  readonly events: SceneEvent[];
  readonly voice: { log: string[]; refs: InteractionVoiceRefs[] };
  readonly walk: { last: InteractionWalkRequest | null; status: InteractionWalkStatus };
}

function makeHarness(opts?: { withWalk?: boolean; occupancy?: OccupancyManager }): Harness {
  const occupancy = opts?.occupancy ?? new OccupancyManager();
  const actions = new ActionTransactionController('home', 'sess', occupancy);
  const events: SceneEvent[] = [];
  actions.onEvent((ev) => events.push(ev));
  const voice = { log: [] as string[], refs: [] as InteractionVoiceRefs[] };
  const walk = { last: null as InteractionWalkRequest | null, status: 'walking' as InteractionWalkStatus };
  const lifecycle = new InteractionLifecycle({
    actions,
    occupancy,
    voice: {
      noun: (refs) => {
        voice.log.push('noun');
        voice.refs.push(refs);
      },
      action: (refs) => {
        voice.log.push('action');
        voice.refs.push(refs);
      },
      unreachable: () => voice.log.push('unreachable'),
      cancelled: () => voice.log.push('cancelled'),
    },
    walk:
      opts?.withWalk === false
        ? null
        : (req) => {
            walk.last = req;
            return walk.status;
          },
  });
  return { lifecycle, actions, occupancy, events, voice, walk };
}

const baseRequest = (over: Partial<InteractionRequest> = {}): InteractionRequest => ({
  actorId: 'player',
  target: TARGET,
  actionId: 'sleep',
  stand: { x: 10, y: 20 },
  faceX: 10,
  perform: () => true,
  ...over,
});

describe('57 号 R3：到达才执行，走不到 / 取消 / 抢占一律不执行', () => {
  it('走得到 + perform 成功：到达后执行一次、动作句只读一次、事务 settle', () => {
    const h = makeHarness();
    const settled: InteractionOutcome[] = [];
    let performed = 0;
    const outcome = h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () => {
          performed += 1;
          return true;
        },
        onSettled: (o) => settled.push(o),
      }),
    );
    expect(outcome.status).toBe('pending');
    expect(performed).toBe(0);
    expect(h.voice.log).toEqual(['noun']); // 激活只读名词，动作句还没到读的时候

    h.walk.last?.onArrive();
    expect(performed).toBe(1);
    expect(h.voice.log).toEqual(['noun', 'action']);
    expect(settled).toEqual([{ status: 'committed', token: outcome.token, actionId: 'sleep', target: TARGET }]);
    expect(h.events.filter((e) => e.type === 'action.completed')).toHaveLength(1);
    expect(h.actions.currentOf('player')?.stage).toBe('settled');
  });

  it('已在范围内（走位层同步到达）：直接执行，不重复结算', () => {
    const h = makeHarness();
    h.walk.status = 'already_in_range';
    let performed = 0;
    const outcome = h.lifecycle.run(
      baseRequest({
        perform: () => {
          performed += 1;
          return true;
        },
      }),
    );
    expect(outcome.status).toBe('committed');
    expect(performed).toBe(1);
  });

  it('同步不可达（走位层只返回状态、不回调）：事务如实 fail，perform 不执行，动作句不读', () => {
    const h = makeHarness();
    h.walk.status = 'unreachable';
    let performed = 0;
    const settled: InteractionOutcome[] = [];
    const outcome = h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () => {
          performed += 1;
          return true;
        },
        onSettled: (o) => settled.push(o),
      }),
    );
    expect(outcome.status).toBe('unreachable');
    expect(outcome.messageEn).toBe(INTERACTION_UNREACHABLE_MESSAGE_EN);
    expect(performed).toBe(0);
    expect(h.voice.log).toEqual(['noun', 'unreachable']);
    expect(h.actions.currentOf('player')?.stage).toBe('failed');
    expect(h.actions.currentOf('player')?.failureReason).toBe('unreachable');
    expect(settled).toHaveLength(1);
  });

  it('途中被取消：perform 不执行、动作句不读、事务 cancelled', () => {
    const h = makeHarness();
    let performed = 0;
    const outcome = h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () => {
          performed += 1;
          return true;
        },
      }),
    );
    h.walk.last?.onCancel?.();
    expect(performed).toBe(0);
    expect(h.voice.log).toEqual(['noun', 'cancelled']);
    expect(h.actions.currentOf('player')?.stage).toBe('cancelled');
    // 取消之后迟到的「到达」回调不能再把动作执行一遍
    h.walk.last?.onArrive();
    expect(performed).toBe(0);
    expect(outcome.status).toBe('pending');
  });

  it('被新意图抢占：旧 token 迟到的到达回调不执行，旧意图按取消结算', () => {
    const h = makeHarness();
    const settledA: InteractionOutcome[] = [];
    let performedA = 0;
    h.lifecycle.run(
      baseRequest({
        perform: () => {
          performedA += 1;
          return true;
        },
        onSettled: (o) => settledA.push(o),
      }),
    );
    const walkA = h.walk.last!;
    let performedB = 0;
    h.lifecycle.run(
      baseRequest({
        actionId: 'sit',
        perform: () => {
          performedB += 1;
          return true;
        },
      }),
    );
    const walkB = h.walk.last!;
    walkA.onArrive();
    expect(performedA).toBe(0);
    expect(settledA.map((o) => o.status)).toEqual(['cancelled']);
    walkB.onArrive();
    expect(performedB).toBe(1);
  });

  it('离场（isCurrent 变 false）：到达也不执行、不读动作句、事务取消', () => {
    const h = makeHarness();
    let alive = true;
    let performed = 0;
    const settled: InteractionOutcome[] = [];
    h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        isCurrent: () => alive,
        perform: () => {
          performed += 1;
          return true;
        },
        onSettled: (o) => settled.push(o),
      }),
    );
    alive = false;
    h.walk.last?.onArrive();
    expect(performed).toBe(0);
    expect(h.voice.log).toEqual(['noun']);
    expect(settled.map((o) => o.status)).toEqual(['cancelled']);
    expect(h.actions.currentOf('player')?.stage).toBe('cancelled');
  });

  it('被门禁拦下（blocked）：事务 fail 为 locked，不执行、不读动作句', () => {
    const h = makeHarness();
    h.walk.status = 'blocked';
    let performed = 0;
    const outcome = h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () => {
          performed += 1;
          return true;
        },
      }),
    );
    expect(outcome.status).toBe('blocked');
    expect(performed).toBe(0);
    expect(h.voice.log).toEqual(['noun']);
    expect(h.actions.currentOf('player')?.failureReason).toBe('locked');
  });

  it('没有走位端口（已经在位）：直接执行', () => {
    const h = makeHarness({ withWalk: false });
    let performed = 0;
    const outcome = h.lifecycle.run(
      baseRequest({
        perform: () => {
          performed += 1;
          return true;
        },
      }),
    );
    expect(outcome.status).toBe('committed');
    expect(performed).toBe(1);
  });
});

describe('57 号 R3：预约、失败与幂等', () => {
  it('预约成功：到达后占用；途中取消立即释放', () => {
    const h = makeHarness();
    const slotKey = occupancySlotKey(TARGET, 'seat_1');
    h.lifecycle.run(baseRequest({ reserve: { owner: TARGET, anchorId: 'seat_1' } }));
    expect(h.occupancy.statusOf(slotKey)).toBe('reserved');
    h.walk.last?.onCancel?.();
    expect(h.occupancy.statusOf(slotKey)).toBe('free');
  });

  it('预约成功并到达：站位进入占用', () => {
    const h = makeHarness();
    const slotKey = occupancySlotKey(TARGET, 'seat_1');
    h.lifecycle.run(baseRequest({ reserve: { owner: TARGET, anchorId: 'seat_1' } }));
    h.walk.last?.onArrive();
    expect(h.occupancy.statusOf(slotKey)).toBe('occupied');
    expect(h.occupancy.holderOf(slotKey)?.actorId).toBe('player');
  });

  it('站位已被别人占用：不走路、不执行、不读动作句，事务 fail 为 busy', () => {
    const h = makeHarness();
    const slotKey = occupancySlotKey(TARGET, 'seat_1');
    h.occupancy.occupy(slotKey, 'npc_1', 999, 3);
    let performed = 0;
    const outcome = h.lifecycle.run(
      baseRequest({
        reserve: { owner: TARGET, anchorId: 'seat_1' },
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () => {
          performed += 1;
          return true;
        },
      }),
    );
    expect(outcome.status).toBe('rejected');
    expect(performed).toBe(0);
    expect(h.walk.last).toBeNull();
    expect(h.voice.log).toEqual(['noun']);
    expect(h.actions.currentOf('player')?.failureReason).toBe('busy');
    expect(h.occupancy.holderOf(slotKey)?.actorId).toBe('npc_1');
  });

  it('perform 报告业务失败（箱子满了）：不读动作句，事务 fail 为 full', () => {
    const h = makeHarness();
    h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Toy Box' }, actionGroupId: 'put_in' },
        perform: () => ({ ok: false as const, reason: 'full' as const, messageEn: 'The box is full.' }),
      }),
    );
    h.walk.last?.onArrive();
    expect(h.voice.log).toEqual(['noun']);
    expect(h.actions.currentOf('player')?.failureReason).toBe('full');
  });

  it('perform 抛错：不读动作句，事务 fail，预约释放', () => {
    const h = makeHarness();
    const slotKey = occupancySlotKey(TARGET, 'seat_1');
    h.lifecycle.run(
      baseRequest({
        reserve: { owner: TARGET, anchorId: 'seat_1' },
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () => {
          throw new Error('boom');
        },
      }),
    );
    h.walk.last?.onArrive();
    expect(h.voice.log).toEqual(['noun']);
    expect(h.actions.currentOf('player')?.stage).toBe('failed');
    expect(h.occupancy.statusOf(slotKey)).toBe('free');
  });

  it('perform 异步成功：动作句在它真的完成之后才读', async () => {
    const h = makeHarness();
    const gate: { release: (() => void) | null } = { release: null };
    h.lifecycle.run(
      baseRequest({
        voice: { noun: { en: 'Bed' }, actionGroupId: 'sleep' },
        perform: () =>
          new Promise<boolean>((resolve) => {
            gate.release = () => resolve(true);
          }),
      }),
    );
    h.walk.last?.onArrive();
    expect(h.voice.log).toEqual(['noun']);
    gate.release?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.voice.log).toEqual(['noun', 'action']);
  });

  it('同一个 token 只结算一次：到达回调重复触发不会执行两遍', () => {
    const h = makeHarness();
    let performed = 0;
    const settled: InteractionOutcome[] = [];
    h.lifecycle.run(
      baseRequest({
        perform: () => {
          performed += 1;
          return true;
        },
        onSettled: (o) => settled.push(o),
      }),
    );
    h.walk.last?.onArrive();
    h.walk.last?.onArrive();
    expect(performed).toBe(1);
    expect(settled).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'action.completed')).toHaveLength(1);
  });
});

describe('57 号 R4：名词 / 动作语句绑定到 definition 或 action 能力', () => {
  it('家具表里声明了、语音目录里也有 → 绑定动作语句组，名词用 definition 的中英文', () => {
    expect(declaredActionsOf('bed')).toContain('sleep');
    expect(hasActionSpeechGroup('sleep')).toBe(true);
    expect(bindInteractionVoice({ defId: 'bed', noun: { en: 'Bed', zh: '床' }, actionId: 'sleep' })).toEqual({
      noun: { en: 'Bed', zh: '床' },
      actionGroupId: 'sleep',
    });
  });

  it('definition 没声明这个动作 → 不绑定动作语句（点一下不会先读动作句）', () => {
    const refs = bindInteractionVoice({ defId: 'bed', noun: { en: 'Bed' }, actionId: 'count_blocks' });
    expect(refs.actionGroupId).toBeUndefined();
    expect(refs.noun).toEqual({ en: 'Bed' });
  });

  it('小物品 / 内置设施不在家具表里：必须由调用方显式声明动作，且语音目录里真的有这个组', () => {
    expect(declaredActionsOf('block_red')).toBeNull();
    expect(bindInteractionVoice({ defId: 'block_red', noun: { en: 'Red Block', zh: '红色积木' }, actionId: 'count_blocks' }).actionGroupId).toBeUndefined();
    expect(
      bindInteractionVoice({
        defId: 'block_red',
        noun: { en: 'Red Block', zh: '红色积木' },
        actionId: 'count_blocks',
        declaredActions: ['count_blocks'],
      }).actionGroupId,
    ).toBe('count_blocks');
    expect(
      bindInteractionVoice({ defId: 'block_red', noun: { en: 'Red Block' }, actionId: 'no_such_group', declaredActions: ['no_such_group'] })
        .actionGroupId,
    ).toBeUndefined();
  });

  it('没有 definition 名词时退到附加热点名词表；音效 id 原样带出', () => {
    const refs = bindInteractionVoice({ defId: 'umbrella-rack', actionId: 'open', soundId: 'pop' });
    expect(refs.noun).toEqual({ en: 'Umbrella Rack', zh: '雨伞架' });
    expect(refs.soundId).toBe('pop');
  });
});

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');
const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

describe('57 号 R3 / R4：生产接线（源码级钉子）', () => {
  const editor = source('src/activities/home/roomEditor.ts');

  it('小屋的接近与执行全部走统一生命周期，家具 / 相框不再各写一套回调', () => {
    expect(editor).toContain("from '../../core/interaction/lifecycle'");
    expect(editor).toContain('new InteractionLifecycle(');
    expect(editor).toContain('private approachFurnitureAndPerform(');
    // walkPlayerToFurniture 只允许在统一生命周期的走位端口里出现一次
    expect(countOf(editor, 'walkPlayerToFurniture(')).toBe(1);
    // 不能再出现手写的「先走近再执行」事务对
    expect(editor).not.toContain("this.runtime?.actions.begin({ actorId: 'player'");
  });

  it('数积木的动作句不再在走近之前读，而是绑定在 definition 上、到达并提交后才读', () => {
    expect(editor).toContain('bindInteractionVoice(');
    expect(editor).toContain("actionId: 'count_blocks'");
    expect(editor).not.toContain("speakActionGroup('count_blocks')");
  });

  it('伞架不再用静默的手工近距判断（离得远先走近，走不到就不提交）', () => {
    expect(editor).toContain('submitUmbrella(');
    expect(editor).not.toMatch(/Math\.hypot\(pos\.x-rack\.standX,pos\.y-rack\.standY\)>36\) return;/);
  });

  it('银行走不到时绝不把动作执行了（不再兜底调 onArrive）', () => {
    const bank = source('src/scenes/bank/bank.ts');
    expect(bank).not.toContain('onArrive?.();');
    expect(bank).toContain("return 'unreachable';");
  });
});
