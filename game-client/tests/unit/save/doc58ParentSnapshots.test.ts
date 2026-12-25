import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLAY_ACTION_FIELDS, PLAY_ACTION_TYPES } from '../../../../shared/save/playProtocol';
import { ACTION_POLICY, draftFor } from '../../../src/storage/save/actionPolicy';
import type { Action, SaveData } from '../../../src/core/types';

const source = (path: string) => readFileSync(new URL('../../../src/' + path, import.meta.url), 'utf8');

describe('角色管理与提交契约', () => {
  it('家长中心保留设备与实名确认删除，不暴露旧覆盖、快照或导入入口', () => {
    const parent = source('scenes/platform/parent.ts');
    expect(parent).toContain('openDeviceListModal');
    expect(parent).toContain('input.value.trim() !== nickname');
    expect(parent).toContain('deleteCharacter(characterId');
    expect(parent).toContain('expectedVersion');
    expect(parent).not.toMatch(/restoreSnapshot|saveHistory|restoreBackup|exportSave|importSave|data-sync-state|data-character-state/);
    expect(source('ui/shell.ts')).not.toMatch(/save-chip|SAVE_CHIP|paintSaveChip|game\.sync/);
  });
  it('业务参数严格覆盖共享白名单，装备独立，拒绝服务器派生的进度或整份资产', () => {
    const allowed = Object.entries(ACTION_POLICY).filter(([, rule]) => rule.mode === 'queue' || rule.mode === 'online');
    expect(allowed.map(([type]) => type).sort()).toEqual([...PLAY_ACTION_TYPES].sort());
    for (const type of PLAY_ACTION_TYPES) {
      const keys = [...ACTION_POLICY[type].fields];
      if (type === 'setSceneItems') keys.push('items');
      expect(keys.sort(), type).toEqual([...PLAY_ACTION_FIELDS[type]].sort());
    }
    expect(Object.values(ACTION_POLICY).filter(rule => rule.mode === 'equipment')).toHaveLength(6);
    const view = {} as SaveData;
    for (const type of ['work', 'cook', 'visit', 'pay', 'buy', 'activity']) {
      expect(() => draftFor({ type: 'event', event: { type } } as Action, view)).toThrow();
    }
    for (const type of ['applyEconomyProjection', 'consumePhysicalItem', 'checkoutPurchase', 'piggyDeposit']) {
      expect(() => draftFor({ type } as Action, view)).toThrow();
    }
  });
});
