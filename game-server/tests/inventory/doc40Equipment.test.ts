import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_BAGS,
  STARTER_TOTE_ID,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import type { EconomyCommandResult, EconomyProjectionDto } from '../../../shared/protocol.ts';
import { expectInventoryProtected } from './guards.ts';
import { registerAccount, createSeededPlaySession, createPlayCharacter, openPlaySession } from '../playCharacterFixture.ts';
import { createTestApp, errorOf, sendWithObservedClock as send, type TestApp } from '../helpers.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
const rid = (): string => `d40_${(++seq).toString(36).padStart(8, '0')}`;

describe('Doc 40 Server — 实体装备权限、2 挂钩玄关架、手持物指令与 MAX_BAGS 前置拒扣', () => {
  it('equip_bag 地点校验、2 挂钩 RACK_FULL、equip_handheld/swap_hand_slot/unequip_handheld、拒旧整档与防篡改', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => Date.UTC(2026, 11, 10, 4, 0) });
    const app = ctx.app;
    const cookie = (await registerAccount(app, 'berry_doc40')).cookie;
    await createPlayCharacter(app, cookie, 'c1');
    const opened = await openPlaySession(app, cookie, 'c1', 'sess_doc40_tab_01');
    const { headers } = opened;
    let rev = opened.version;

    const postCommand = (commandId: string, command: Record<string, unknown>, expectedServerRevision = rev) =>
      send(
        app,
        'POST',
        '/api/v1/saves/c1/economy/commands',
        { commandId, expectedServerRevision, command },
        { cookie, headers },
      );

    // 1) 从衣柜（allowedSourceLocations: ['home_storage']）远程装备玄关挂着的帆布包 → 400 拒绝
    const remoteReject = await postCommand(rid(), {
      kind: 'equip_bag',
      bagId: STARTER_TOTE_ID,
      slot: 'left_hand',
      allowedSourceLocations: ['home_storage'],
    });
    expect(remoteReject.statusCode).toBe(400);

    // 2) 从玄关现场（allowedSourceLocations: ['home_rack']）装备帆布包 → 200 成功
    const rackEquip = await postCommand(rid(), {
      kind: 'equip_bag',
      bagId: STARTER_TOTE_ID,
      slot: 'left_hand',
      allowedSourceLocations: ['home_rack'],
    });
    expect(rackEquip.statusCode).toBe(200);
    rev = rackEquip.json<EconomyCommandResult>().serverRevision;

    // 3) 右手装备手持物 wand_star（建角拥有的免费手持物），并验证相同 commandId 幂等重放
    const wandCmdId = rid();
    const wandEquip = await postCommand(wandCmdId, { kind: 'equip_handheld', itemId: 'wand_star', slot: 'right_hand' });
    expect(wandEquip.statusCode).toBe(200);
    const wandRes = wandEquip.json<EconomyCommandResult>();
    rev = wandRes.serverRevision;
    const physAfterWand = (wandRes.projection as EconomyProjectionDto & { physical?: PhysicalInventoryState }).physical;
    expect(physAfterWand?.hands.right_hand).toEqual({ kind: 'wand', itemId: 'wand_star' });

    // 重放同 commandId 返回相同结果、不重复变更 revision
    const wandReplay = await postCommand(wandCmdId, { kind: 'equip_handheld', itemId: 'wand_star', slot: 'right_hand' }, rev - 1);
    expect(wandReplay.statusCode).toBe(200);
    expect(wandReplay.json<EconomyCommandResult>().serverRevision).toBe(rev);

    // 4) 双手都忙时 swap_hand_slot 拒绝（400）
    const busySwap = await postCommand(rid(), { kind: 'swap_hand_slot', fromSlot: 'left_hand' });
    expect(busySwap.statusCode).toBe(400);

    // 5) 放下右手手持物，再把左手帆布包换到右手
    const wandOff = await postCommand(rid(), { kind: 'unequip_handheld', slot: 'right_hand', itemId: 'wand_star' });
    expect(wandOff.statusCode).toBe(200);
    rev = wandOff.json<EconomyCommandResult>().serverRevision;

    const swapOk = await postCommand(rid(), { kind: 'swap_hand_slot', fromSlot: 'left_hand' });
    expect(swapOk.statusCode).toBe(200);
    const swapRes = swapOk.json<EconomyCommandResult>();
    rev = swapRes.serverRevision;
    const physAfterSwap = (swapRes.projection as EconomyProjectionDto & { physical?: PhysicalInventoryState }).physical;
    expect(physAfterSwap?.hands.right_hand).toEqual({ kind: 'bag', bagId: STARTER_TOTE_ID });
    expect(physAfterSwap?.hands.left_hand).toBeNull();
    const bagsBeforeBuy = (physAfterSwap?.bags ?? []).map((b) => b.instanceId);

    // 6) 购买一个新增手提包（buy_bag，售价 8 币，初始 60 币付 10 找 2），并把帆布包挂回玄关 1 号钩（此时 2 钩已满），再尝试把新包挂到玄关 → 400 RACK_FULL
    const buyBagRes = await postCommand(rid(), {
      kind: 'buy_bag',
      defId: 'carry.handbag.small',
      skinId: 'bag_strawberry',
      paid: { bill_10: 1 },
    });
    expect(buyBagRes.statusCode).toBe(200);
    const buyBagJson = buyBagRes.json<EconomyCommandResult>();
    rev = buyBagJson.serverRevision;
    const physAfterBuy = (buyBagJson.projection as EconomyProjectionDto & { physical?: PhysicalInventoryState }).physical!;
    const newBag = physAfterBuy.bags.find((b) => !bagsBeforeBuy.includes(b.instanceId));
    expect(newBag).toBeDefined();
    expect(physAfterBuy.bags).toHaveLength(bagsBeforeBuy.length + 1);

    const hangBack = await postCommand(rid(), {
      kind: 'move_bag',
      bagId: STARTER_TOTE_ID,
      location: { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack', hookIndex: 1 },
    });
    expect(hangBack.statusCode).toBe(200);
    rev = hangBack.json<EconomyCommandResult>().serverRevision;

    // 尝试将第 3 个包挂上已满 2 钩的玄关架 → 400
    const hangThird = await postCommand(rid(), {
      kind: 'move_bag',
      bagId: newBag!.instanceId,
      location: { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack' },
    });
    expect(hangThird.statusCode).toBe(400);

    await expectInventoryProtected(app, opened, rev, { kind: 'equip_handheld', itemId: 'wand_star', slot: 'right_hand' });
    const econAfterTamper = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<
      EconomyProjectionDto & { physical?: PhysicalInventoryState }
    >();
    expect(econAfterTamper.serverRevision).toBe(rev);
    expect(econAfterTamper.coins).toBe(52); // 初始 60 - 8 (handbag.small)
    expect(econAfterTamper.pantry).toEqual({});
    expect(econAfterTamper.physical?.bags).toHaveLength(bagsBeforeBuy.length + 1);
    expect(econAfterTamper.physical?.hands.right_hand).toBeNull();
    expect(econAfterTamper.physical?.bags.find((b) => b.instanceId === newBag!.instanceId)).toMatchObject({
      defId: 'carry.handbag.small',
      skinId: 'bag_strawberry',
      location: { kind: 'home_storage', containerId: 'wardrobe' },
    });

  });

  it('实体包达到 MAX_BAGS 后买包先拒绝，余额、所有权和实体包逐项不变', async () => {
    expect(MAX_BAGS).toBe(48);
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => Date.UTC(2026, 11, 10, 4) });
    const app = ctx.app;
    const account = await registerAccount(app, 'doc40_full');
    const { cookie, headers, version } = await createSeededPlaySession(app, ctx.config.dbFile, account, 'c1', {
      sessionId: 'sess_doc40_full_01',
      mutate: ({ inventory }) => {
        const bags = inventory.physical.bags;
        for (let i = bags.length; i < MAX_BAGS; i++) {
          bags.push({ ...bags[0], instanceId: 'bag_fill_' + i, location: { kind: 'home_storage', containerId: 'wardrobe' } });
        }
      },
    });
    const read = async () => {
      const result = await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie });
      expect(result.statusCode).toBe(200);
      return result.json<EconomyProjectionDto & { physical: PhysicalInventoryState }>();
    };
    const before = await read();
    expect(before.physical?.bags).toHaveLength(MAX_BAGS);
    const res = await send(app, 'POST', '/api/v1/saves/c1/economy/commands', {
      commandId: rid(), expectedServerRevision: version,
      command: { kind: 'buy_bag', defId: 'carry.handbag.small', skinId: 'bag_strawberry', paid: { bill_10: 1 } },
    }, { cookie, headers });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('BAG_FULL');
    expect(await read()).toEqual(before);
  });
});
