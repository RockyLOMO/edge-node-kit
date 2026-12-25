import { SAVE_FORMAT, SAVE_FORMAT_VERSION, SAVE_SCHEMA_VERSION } from '../../../../shared/save/save-schema';
import type { SaveData } from '../../../src/core/types';

/** 仅为服务端字段白名单的负例构造内存输入。客户端没有快照上传或导入入口。 */
export function validationFixture(save: SaveData) {
  return {
    format: SAVE_FORMAT, formatVersion: SAVE_FORMAT_VERSION, exportedAt: new Date(0).toISOString(),
    app: { schemaVersion: SAVE_SCHEMA_VERSION, contentVersion: 'test' },
    profiles: [{ ...save, profile: { ...save.profile, schemaVersion: SAVE_SCHEMA_VERSION } }],
  };
}
