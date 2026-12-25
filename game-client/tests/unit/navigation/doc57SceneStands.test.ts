/**
 * 57 号 R3 / R4 / H-07：跨场景站位选择与交互生命周期生产接线。
 *
 * 这里钉住：
 * 1. `chooseEntityStands` 把实体注册表的 `entityStandPoints` 按目标锚点分组、按就近排序，
 *    主站位 / 备选都是走位网格上的合法点；accept 可按占座状态过滤座位；
 * 2. 选出的站位 + `bindInteractionVoice` + `InteractionLifecycle` 的预约语义：
 *    激活只读名词、到达前不执行 perform / 不读动作句、同座位第二名角色被拒、到达后才占用、guarded release；
 * 3. 小镇与银行的真实场景源码确实接入了生命周期 / 占座预约 / 语音绑定 / 站位选择。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isPixelPassable } from '../../../src/core/home/roomNav';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { BANK_MAP_ID, bankEntityBuild, buildBankEntityNav } from '../../../src/core/scene/bank/bankSceneDef';
import { TOWN_MAP_ID, townEntityBuild, buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { OccupancyManager, occupancySlotKey } from '../../../src/core/scene/navigation/spatialAnchors';
import type { SceneEntityRef } from '../../../src/core/scene/contracts';
import {
  InteractionLifecycle,
  INTERACTION_BUSY_MESSAGE_EN,
  type InteractionWalkRequest,
} from '../../../src/core/interaction/lifecycle';
import { bindInteractionVoice } from '../../../src/core/interaction/voiceBinding';
import { chooseEntityStands, chooseNearestEntityStand } from '../../../src/core/interaction/sceneStands';
import { SceneVoiceQueue } from '../../../src/ui/scene/voice/voiceQueue';
import { SceneScope } from '../../../src/ui/scope';
import type { Game } from '../../../src/game';

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');

describe('57 号 H-07：entityStandPoints → chooseEntityStands 站位选择', () => {
  it('银行长椅：座位按锚点分组，主站位 / 备选都在导航细格上可走；accept 可筛掉指定座位', () => {
    const registry = registryFromManifest(bankEntityBuild());
    const grid = buildBankEntityNav(registry).inflated;
    const choices = chooseEntityStands(registry, BANK_MAP_ID, {
      from: { x: 695, y: 320 },
      grid,
      instanceIds: ['bank:bench_1'],
      kinds: ['seat'],
    });
    expect(choices.map((c) => c.anchorId).sort()).toEqual(['seat_1', 'seat_2']);
    for (const choice of choices) {
      expect(choice.instanceId).toBe('bank:bench_1');
      expect(choice.kind).toBe('seat');
      expect(isPixelPassable(grid, choice.stand.x, choice.stand.y)).toBe(true);
      expect(choice.facing).toBeDefined();
      for (const alt of choice.alternates) expect(isPixelPassable(grid, alt.x, alt.y)).toBe(true);
    }
    // 同距离时锚点顺序稳定（seat_1 先于 seat_2）
    expect(choices.map((c) => c.anchorId)).toEqual(['seat_1', 'seat_2']);
    // accept 过滤：seat_1 被占 / 不可用时只留 seat_2
    const filtered = chooseNearestEntityStand(registry, BANK_MAP_ID, {
      from: { x: 695, y: 320 },
      grid,
      instanceIds: ['bank:bench_1'],
      kinds: ['seat'],
      accept: (anchorId) => anchorId === 'seat_2',
    });
    expect(filtered?.anchorId).toBe('seat_2');
    expect(filtered?.kind).toBe('seat');
  });

  it('小镇长椅：景区长椅也能从实体注册表得到可走站位，过滤后只选可用座位', () => {
    const registry = registryFromManifest(townEntityBuild());
    const grid = buildTownNavGrid(registry);
    const seatRows = registry
      .queryMapAnchors(TOWN_MAP_ID)
      .filter((row) => row.anchor.kind === 'seat' && row.anchor.id === 'seat_1' && row.instanceId.startsWith('town:prop_'));
    expect(seatRows.length).toBeGreaterThan(0);
    const instanceId = seatRows[0]!.instanceId;
    const choices = chooseEntityStands(registry, TOWN_MAP_ID, {
      from: { x: 0, y: 0 },
      grid,
      instanceIds: [instanceId],
      kinds: ['seat'],
    });
    expect(choices.length).toBeGreaterThanOrEqual(2);
    expect(choices.map((c) => c.anchorId)).toContain('seat_1');
    expect(choices.map((c) => c.anchorId)).toContain('seat_2');
    for (const choice of choices) {
      expect(isPixelPassable(grid, choice.stand.x, choice.stand.y)).toBe(true);
      for (const alt of choice.alternates) expect(isPixelPassable(grid, alt.x, alt.y)).toBe(true);
    }
    const onlySeat2 = chooseNearestEntityStand(registry, TOWN_MAP_ID, {
      from: { x: 0, y: 0 },
      grid,
      instanceIds: [instanceId],
      kinds: ['seat'],
      accept: (anchorId) => anchorId === 'seat_2',
    });
    expect(onlySeat2?.anchorId).toBe('seat_2');
  });
});

describe('57 号 H-07：选出的座位站位接生命周期的预约 / 语音 / 提交语义', () => {
  it('激活只读名词、预约座位、到达才执行并读动作句、同座位他人被拒、起身释放后可用', () => {
    const registry = registryFromManifest(bankEntityBuild());
    const grid = buildBankEntityNav(registry).inflated;
    const choice = chooseNearestEntityStand(registry, BANK_MAP_ID, {
      from: { x: 695, y: 320 },
      grid,
      instanceIds: ['bank:bench_1'],
      kinds: ['seat'],
      accept: (anchorId) => anchorId === 'seat_1',
    })!;
    const owner: SceneEntityRef = { sceneId: 'bank', kind: 'station', id: 'bank:bench_1' };
    const occupancy = new OccupancyManager();
    const actions = new ActionTransactionController('bank', 'sess-bank', occupancy);
    const voiceLog: string[] = [];
    let lastWalk: InteractionWalkRequest | null = null;
    const lifecycle = new InteractionLifecycle({
      actions,
      occupancy,
      walk: (req) => {
        lastWalk = req;
        return 'walking';
      },
      voice: {
        noun: () => voiceLog.push('noun'),
        action: () => voiceLog.push('action'),
      },
    });
    const voice = bindInteractionVoice({
      defId: 'bank_waiting_bench',
      noun: { en: 'Waiting Bench', zh: '等候长椅 1' },
      actionId: 'sit',
      declaredActions: ['sit', 'stand'],
    });
    expect(voice.actionGroupId).toBe('sit');
    expect(voice.noun).toEqual({ en: 'Waiting Bench', zh: '等候长椅 1' });

    let performed = 0;
    const outcome = lifecycle.run({
      actorId: 'player',
      target: owner,
      actionId: 'sit',
      stand: { x: choice.stand.x, y: choice.stand.y },
      faceX: choice.stand.x,
      alternates: choice.alternates,
      reserve: { owner, anchorId: choice.anchorId, priority: 3 },
      voice,
      perform: () => {
        performed += 1;
        return true;
      },
    });
    const slotKey = occupancySlotKey(owner, choice.anchorId);
    expect(outcome.status).toBe('pending');
    expect(performed).toBe(0);
    expect(voiceLog).toEqual(['noun']);
    expect(occupancy.statusOf(slotKey)).toBe('reserved');
    expect(lastWalk).not.toBeNull();
    expect(lastWalk!.stand).toEqual({ x: choice.stand.x, y: choice.stand.y });
    expect(lastWalk!.alternates).toEqual(choice.alternates);

    // 第二名角色在到达前尝试同一座位：拒绝 busy，不走路、不执行、不读动作句
    let secondPerformed = 0;
    const secondOutcome = lifecycle.run({
      actorId: 'npc-waiting',
      target: owner,
      actionId: 'sit',
      stand: { x: choice.stand.x, y: choice.stand.y },
      reserve: { owner, anchorId: choice.anchorId, priority: 2 },
      perform: () => {
        secondPerformed += 1;
        return true;
      },
    });
    expect(secondOutcome.status).toBe('rejected');
    expect(secondOutcome.messageEn).toBe(INTERACTION_BUSY_MESSAGE_EN);
    expect(secondPerformed).toBe(0);
    expect(occupancy.holderOf(slotKey)?.actorId).toBe('player');

    // 到达：提交成功后才占座并读动作句
    lastWalk!.onArrive();
    expect(performed).toBe(1);
    expect(voiceLog).toEqual(['noun', 'action']);
    expect(occupancy.statusOf(slotKey)).toBe('occupied');
    expect(occupancy.holderOf(slotKey)?.token).toBe(outcome.token);

    // 起身释放（与场景 standUp 同一调用）
    occupancy.releaseToken(outcome.token);
    expect(occupancy.statusOf(slotKey)).toBe('free');
    expect(actions.currentOf('npc-waiting')?.stage).toBe('failed');
  });
});

describe('57 号 H-07：SceneVoiceQueue 生命周期语音端口', () => {
  it('名词激活读一次；actionGroupId 到达提交后按轮换组播放；不可达不读动作句', () => {
    const spoken: string[] = [];
    const game = { speakAction: (en: string) => spoken.push(en) } as unknown as Game;
    const scope = new SceneScope();
    const queue = new SceneVoiceQueue(game, scope);
    const port = queue.interactionPort();
    port.noun?.({ noun: { en: 'Bench', zh: '长椅' } });
    expect(spoken).toEqual(['Bench']);
    port.action?.({ actionGroupId: 'sit' });
    expect(spoken).toHaveLength(2);
    expect(spoken[1]).toBe("I'd like to sit down.");
    expect(queue.last?.variantId).toBe('like');
    // 没有绑定 actionGroupId：name 端口空调用不发任何语音
    const before = spoken.length;
    port.action?.({ noun: { en: 'Bench' } });
    expect(spoken).toHaveLength(before);
    scope.dispose();
  });
});

describe('57 号 H-07：小镇 / 银行场景生产接线（源码级钉子）', () => {
  it('两个场景都构造统一生命周期并委托公共 SeatSessionController 完成选座、预约占座、落座与起身释放', () => {
    const helper = source('src/core/interaction/sceneStands.ts');
    expect(helper).toContain('entityStandPoints(');

    // 占座预约 / 站位派生 / token 释放单点沉淀在公共座椅模块里
    const seats = source('src/core/interaction/seats.ts');
    expect(seats).toContain("from './sceneStands'");
    expect(seats).toContain('chooseEntityStands(');
    expect(seats).toContain('bindInteractionVoice(');
    expect(seats).toContain('reserve: { owner: spec.owner, anchorId: choice.anchorId, priority: 3 }');
    expect(seats).toContain('occupancySlotKey(');
    expect(seats).toContain('releaseToken(active.token)');

    for (const file of ['src/scenes/town/town.ts', 'src/scenes/bank/bank.ts']) {
      const scene = source(file);
      expect(scene).toContain("from '../../core/interaction/lifecycle'");
      expect(scene).toContain("from '../../core/interaction/seats'");
      expect(scene).toContain('new InteractionLifecycle({');
      expect(scene).toContain('new SeatSessionController(');
      expect(scene).not.toContain("game.speakAction('Sit down and wait.')");
    }

    const queue = source('src/ui/scene/voice/voiceQueue.ts');
    expect(queue).toContain('interactionPort(');
  });
});
