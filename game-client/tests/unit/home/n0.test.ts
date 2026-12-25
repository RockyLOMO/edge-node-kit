import { WELCOME_FURNITURE_FLAG, welcomeFurniture } from '../../../src/core/save/default';
import { expect, it } from 'vitest';
import { findFreeSpot } from '../../../src/core/home/room';
import { apply, freshSave, loadContent, reload } from '../../helpers';

const content = loadContent();

it('家具礼包只补缺少的类型，重复领取不改实例、摆放、余额或消费统计', () => {
  const save = freshSave(content);
  const placed = new Set(save.rooms.flatMap(room => room.furniture.map(item => item.instanceId)));
  const missing = welcomeFurniture().find(item => !placed.has(item.instanceId))!;
  expect(missing).toBeDefined();
  save.inventory.furniture = save.inventory.furniture.filter(f => f.furnitureId !== missing.furnitureId);
  const before = structuredClone(save.inventory);
  const rooms = structuredClone(save.rooms);
  const bought = save.progress.metrics.bought;
  save.progress.storyFlags[WELCOME_FURNITURE_FLAG] = false;
  apply(save, { type: 'claimWelcomeFurniture' }, content);
  expect(save.progress.storyFlags[WELCOME_FURNITURE_FLAG]).toBe(true);
  const restored = reload(save, content);
  apply(restored, { type: 'claimWelcomeFurniture' }, content);
  expect(restored.inventory).toEqual({ ...before, furniture: [...before.furniture, missing] });
  expect(restored.rooms).toEqual(rooms);
  expect(restored.progress.metrics.bought).toBe(bought);
});

it('通用家具必须收纳后转移，原房间方案不能复制该实例', () => {
  const save = freshSave(content);
  const def = content.furniture.get('shell_lamp')!;
  apply(save, { type: 'buy', id: def.id, kind: 'furniture' }, content);
  const instanceId = save.inventory.furniture.find((f) => f.furnitureId === def.id)!.instanceId;
  const home = save.rooms[0];
  const spot = findFreeSpot(content.furniture, home.furniture, def)!;
  apply(save, { type: 'place', room: 'home', instanceId, ...spot, rotation: 0, z: 0 }, content);
  apply(save, { type: 'saveLayout', room: 'home', name: '灯' }, content);
  const bakeryPlacement = { type: 'place', room: 'bakery', instanceId, x: 1, y: 0, rotation: 0, z: 0 } as const;
  expect(() => apply(save, bakeryPlacement, content)).toThrow();
  apply(save, { type: 'storeFurniture', room: 'home', instanceId }, content);
  apply(save, bakeryPlacement, content);
  expect(() => apply(save, { type: 'applyLayout', room: 'home', layoutId: home.layouts[0].id }, content)).toThrow();
  expect(save.rooms.filter((r) => r.furniture.some((f) => f.instanceId === instanceId))).toHaveLength(1);
});
