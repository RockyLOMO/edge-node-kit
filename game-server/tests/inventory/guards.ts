import { expect } from 'vitest';
import type { SubmitActionsResult } from '../../../shared/save/playProtocol.ts';
import { errorOf, sendWithObservedClock as send, type TestApp } from '../helpers.ts';
import { registerAccount, type PlaySession } from '../playCharacterFixture.ts';

/** 按当前角色会话尝试写入权威字段，另用不同账号读写同一角色。调用方再验证各自业务的资产守恒。 */
export async function expectInventoryProtected(
  app: TestApp['app'], writer: PlaySession, version: number, foreignCommand: Record<string, unknown>,
): Promise<void> {
  const { cookie, characterId, headers, sessionId, writerEpoch, dataEpoch } = writer;
  const forged = { coins: 9999, pantry: { beef: 99 }, treats: { tomato_egg: 99 }, physical: {
    revision: 999, bags: [], stacks: [], hands: { left_hand: null, right_hand: null, twoHandTool: null }, backBagId: null,
  } };
  const res = await send(app, 'POST', '/api/v1/characters/' + characterId + '/actions', {
    sessionId, writerEpoch, dataEpoch, version, batchId: 'batch_inventory_guard',
    actions: [
      { opId: 'op_save_all', sequence: 1, mapId: 'home', dependsOn: [],
        action: { type: 'saveAll', bundle: { profiles: [{ inventory: forged }] } } },
      { opId: 'op_place_extra', sequence: 2, mapId: 'home', dependsOn: [],
        action: { type: 'place', room: 'home', instanceId: 'welcome_cloud_chair', x: 6, y: 2, rotation: 0, z: 0, coins: 9999 } },
    ],
  }, { cookie, headers });
  expect(res.statusCode, res.body).toBe(200);
  const response = res.json<SubmitActionsResult>();
  expect(response.version).toBe(version);
  expect(response.results).toEqual([
    { opId: 'op_save_all', status: 'rejected', reason: 'unsupported_action' },
    { opId: 'op_place_extra', status: 'rejected', reason: 'invalid_action' },
  ]);

  const other = await registerAccount(app, 'inventory_other');
  const path = '/api/v1/saves/' + characterId + '/economy';
  const read = await send(app, 'GET', path, undefined, { cookie: other.cookie });
  const write = await send(app, 'POST', path + '/commands', {
    commandId: 'inventory_foreign', expectedServerRevision: version, command: foreignCommand,
  }, { cookie: other.cookie, headers });
  for (const result of [read, write]) {
    expect(result.statusCode).toBe(404);
    expect(errorOf(result.body).code).toBe('NOT_FOUND');
  }
}
