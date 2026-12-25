/**
 * 69 号：服务端建角入口（入参白名单 + 存档包封装）。
 *
 * 只负责两件事：
 * 1. 暴露建角入参白名单校验（validationErrorsOfCreate），拒绝未知字段、收费/不可获得穿搭、
 *    非法外观/宠物与客户端伪造的资产字段；
 * 2. 把 starterProfile.ts 依据真实公共内容目录生成的可信单角色正文封进当前线上存档格式壳。
 *
 * 初始资产、宠物、房间、任务与设置全部由服务端生成，客户端不能指定余额、库存或进度。
 */
import type { CreateCharacterRequest } from '../../../shared/save/playProtocol.ts';
import {
  SAVE_FORMAT,
  SAVE_FORMAT_VERSION,
  SAVE_SCHEMA_VERSION,
  validateNewCharacterKitchen,
  validateSaveBundle,
} from '../../../shared/save/save-schema.ts';
import { validationFailed } from '../errors.ts';
import { loadStarterCatalog } from './starter/catalog.ts';
import {
  buildStarterProfile,
  validationErrorsOfCreate as collectCreateErrors,
} from './starterProfile.ts';

/** 建角入参白名单校验：返回全部错误（空数组 = 合法），不抛校验异常。 */
export function validationErrorsOfCreate(input: unknown): string[] {
  return collectCreateErrors(input);
}

/**
 * 服务端建角包：先过入参白名单，再生成单角色可信正文并按当前线上格式封装；
 * 输出仍经过完整存档白名单与空厨房检查，任何字段不符直接报错而不是带病入库。
 */
export function buildNewCharacterBundle(input: CreateCharacterRequest, now: number): Record<string, any> {
  const errors = collectCreateErrors(input);
  if (errors.length) throw validationFailed(errors[0] ?? '建角请求不合法');
  const profile = buildStarterProfile(input, now);
  const catalog = loadStarterCatalog();
  const bundle: Record<string, any> = {
    format: SAVE_FORMAT,
    formatVersion: SAVE_FORMAT_VERSION,
    exportedAt: new Date(now).toISOString(),
    app: { schemaVersion: SAVE_SCHEMA_VERSION, contentVersion: catalog.contentVersion },
    profiles: [profile],
  };
  const kitchenErrors = validateNewCharacterKitchen(profile);
  if (kitchenErrors.length) throw new Error(`starter profile kitchen invalid: ${kitchenErrors[0]}`);
  const validation = validateSaveBundle(bundle);
  if (!validation.ok) throw new Error(`starter bundle failed save schema: ${validation.errors[0] ?? 'unknown error'}`);
  return bundle;
}
