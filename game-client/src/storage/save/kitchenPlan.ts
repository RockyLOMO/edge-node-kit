import type { EconomyCommandPayload } from '../../../../shared/protocol';
import { applyKitchenCommand } from '../../../../shared/kitchen/kitchen';
import { physicalOfSave } from '../../core/inventory/inventory';
import { RuleError, type SaveData } from '../../core/types';
import type { KitchenSubmitCommand } from '../kitchenGateway';
import type { ActionDraft, PendingAction } from './pendingActions';

type QueuedStep = Extract<KitchenSubmitCommand, { kind: 'kitchen_take' | 'kitchen_move' | 'kitchen_return' | 'cook_recipe' }>;
export interface KitchenMove {
  readonly step: QueuedStep;
  // 由同一个纯 reducer 生成。真实编号只从这一步的服务端回执取得。
  draftSession?: string;
  draftStack?: string;
}

export function kitchenAccessId(detail?: Record<string, unknown>): string | undefined {
  const id = detail?.accessId ?? (detail?.access as { accessId?: unknown } | undefined)?.accessId;
  return typeof id === 'string' && id ? id : undefined;
}

/** 单页的托盘预演。匿名临时编号永不提交，也不接受前端指定的实际产物编号。 */
export class KitchenPlan {
  private readonly ids = new Map<string, string>();
  accessId?: string;

  resolve(id: string): string { return this.ids.get(id) ?? id; }
  clear(): void { this.ids.clear(); this.accessId = undefined; }

  draft(input: KitchenSubmitCommand): ActionDraft {
    if (input.kind !== 'kitchen_take' && input.kind !== 'kitchen_move' &&
        input.kind !== 'kitchen_return' && input.kind !== 'cook_recipe') throw new RuleError('SERVER_ONLY');
    const step = structuredClone(input);
    const keys = ['kitchen:tray', 'hands'];
    if (step.kind === 'kitchen_take') keys.push('stack:' + step.sourceStackId);
    if (step.kind === 'kitchen_return') keys.push(...step.stackIds.map(id => 'stack:' + id));
    return { action: { type: 'kitchen', step }, kitchen: { step }, keys, urgent: true };
  }

  command(move: KitchenMove, accessId: string): EconomyCommandPayload {
    const step = move.step;
    const command = { ...step, accessId };
    if (command.sessionId) command.sessionId = this.resolve(command.sessionId);
    if (command.kind === 'kitchen_return') command.stackIds = command.stackIds.map(id => this.resolve(id));
    if (command.kind === 'kitchen_take') command.sourceStackId = this.resolve(command.sourceStackId);
    return command;
  }

  preview(base: SaveData, move: KitchenMove, opId: string, now: number): SaveData {
    const command = this.command(move, 'preview');
    const result = applyKitchenCommand(physicalOfSave(base), command, {
      characterId: base.profile.characterId, commandId: opId, now, newId: 'preview_' + opId, petSpecies: base.pet.kind,
    });
    if (!result.ok) throw new RuleError(result.code);
    if (command.kind === 'kitchen_take') {
      if (!command.sessionId) move.draftSession = String(result.detail.sessionId);
      if (result.detail.trayStackId !== command.sourceStackId) move.draftStack = String(result.detail.trayStackId);
    }
    // 出锅成功前既不消耗原料、产生可用成品，也不发奖励或庆祝。
    if (command.kind === 'cook_recipe') return base;
    return { ...base, inventory: { ...base.inventory, physical: result.state } };
  }

  settle(entry: PendingAction, model: SaveData): void {
    const move = entry.kitchen;
    if (!move || move.step.kind !== 'kitchen_take') return;
    const session = model.inventory.physical?.kitchenV1?.session;
    if (!session) return;
    if (move.draftSession) this.ids.set(move.draftSession, session.id);
    const stack = session.lines.at(-1);
    if (move.draftStack && stack && stack.originalStackId === move.step.sourceStackId) this.ids.set(move.draftStack, stack.stackId);
  }
}
