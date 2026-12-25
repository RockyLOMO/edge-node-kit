import { describe, expect, it } from 'vitest';
import { applyKitchenCommand } from '../../../../shared/kitchen/kitchen';
import { KitchenPlan } from '../../../src/storage/save/kitchenPlan';
import { PendingActions, encodedBytes } from '../../../src/storage/save/pendingActions';
import { loadContent } from '../../helpers';
import { playFixture } from '../helpers/play';

const content = loadContent();
const take = { kind: 'kitchen_take', mode: 'guide', sourceStackId: 'stock_egg', recipeKey: 'home:tomato_egg' } as const;
function pantry() {
  const fixture = playFixture(content);
  fixture.play.model.inventory.physical!.stacks.push({
    stackId: take.sourceStackId, ownerId: fixture.play.id, quantity: 2, itemKind: 'pantry', sku: 'egg',
    location: { kind: 'home_container', containerId: 'fridge' },
  });
  return fixture;
}

describe('离线备菜与依赖恢复', () => {
  it('预演只改当前读模型，后续步骤等待原材料，失败时不影响设置', async () => {
    const { play, api, opened } = pantry();
    try {
      play.pump.offline();
      expect(play.queueKitchenStep(take)).toBe(true);
      const tray = play.model.inventory.physical!.kitchenV1!.session!;
      expect(tray.id).toMatch(/^preview_/);
      expect(play.queueKitchenStep({ kind: 'kitchen_return', sessionId: tray.id, rev: tray.rev,
        stackIds: tray.lines.map(line => line.stackId), targets: [{ kind: 'home_container', containerId: 'fridge' }] })).toBe(true);
      expect(play.model.inventory.physical!.kitchenV1?.session).toBeFalsy();
      await play.submit({ type: 'setSettings', patch: { sound: false } });
      const [first, second, other] = play.queue.actions;
      expect(second.wire.dependsOn).toEqual([first.wire.opId]);
      expect(other.wire.dependsOn).toEqual([]);
      expect(play.queue.settle([{ opId: first.wire.opId, status: 'rejected' }])).toEqual([first, second]);
      expect(play.queue.actions).toEqual([other]);
      expect(api.postEconomyCommand).not.toHaveBeenCalled();
      expect(opened.view.inventory.physical).not.toBe(play.model.inventory.physical);
    } finally { play.dispose(); }
  });
  it('撤料命令只使用服务端签发的托盘和拆分后的库存编号，确认后释放已满足依赖的字节', () => {
    const { play } = pantry();
    try {
      const kitchen = new KitchenPlan();
      const queue = new PendingActions();
      const first = queue.add('home', kitchen.draft(take))!;
      const state = kitchen.preview(play.model, first.kitchen!, first.wire.opId, Date.now());
      const draft = state.inventory.physical!.kitchenV1!.session!;
      const second = queue.add('home', kitchen.draft({ kind: 'kitchen_return', sessionId: draft.id, rev: draft.rev,
        stackIds: [draft.lines[0].stackId], targets: [{ kind: 'home_container', containerId: 'fridge' }] }))!;
      const auth = applyKitchenCommand(play.model.inventory.physical!, { ...take, accessId: 'approved' },
        { characterId: play.id, commandId: first.wire.opId, now: Date.now(), newId: 'server_stk' });
      if (!auth.ok) throw new Error(auth.code);
      kitchen.settle(first, { ...play.model, inventory: { ...play.model.inventory, physical: auth.state } });
      const sent = kitchen.command(second.kitchen!, 'approved');
      expect(sent).toMatchObject({ kind: 'kitchen_return', accessId: 'approved', sessionId: 'server_stk',
        stackIds: [auth.state.kitchenV1!.session!.lines[0].stackId] });
      expect(JSON.stringify(sent)).not.toContain('preview_');
      queue.settle([{ opId: first.wire.opId, status: 'applied' }]);
      expect(queue.actions[0].wire.dependsOn).toEqual([]);
      expect(queue.byteLength).toBe(encodedBytes(queue.actions[0].wire));
    } finally { play.dispose(); }
  });
});
