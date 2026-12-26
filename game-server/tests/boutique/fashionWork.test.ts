/**
 * 70 号 T8 / T9 服务端权威测试：七岗位数据驱动步骤、可解派单、顺序校验、超时、取消、
 * 每日前 10 笔/50 封顶工资、签发工资快照、钱包容量重试与 NPC 穿搭证明。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_FASHION_SETTINGS,
  DEFAULT_FASHION_WAGES,
  DEFAULT_GAME_SETTINGS,
  validateGameSettings,
  type GameSettings,
} from '../../../shared/gm/gameSettings.ts';
import { defaultPhysicalInventory, type PhysicalInventoryState } from '../../../shared/inventory/inventory.ts';
import { FASHION_MATERIAL_PRICES, type FashionMaterialId } from '../../../shared/actor/fashionDesign.ts';
import { FASHION_CUSTOMERS, FASHION_ROLE_IDS, type FashionRoleId } from '../../../shared/service/service-contracts.ts';
import {
  FASHION_BOUTIQUE_CATALOG,
  FASHION_JOB_TTL_MS,
  FASHION_PROOF_TTL_MS,
  FASHION_ROLE_WORK_DEFS,
  FASHION_WEEKLY_THEME_IDS,
  fashionBoutiqueItem,
  fashionDailyQuota,
  fashionPayableWage,
  fashionRoleStepIds,
  fashionStageProgramme,
  fashionStylistOutfitValid,
  fashionTargetSignature,
  fashionWeeklyTheme,
  generateFashionRequirements,
  isFashionCommand,
  isFashionJobRequirements,
  isFashionRequirementSolvable,
  resolveFashionSettings,
  validateFashionAdvance,
  validateFashionCommandShape,
  type FashionCustomerLook,
  type FashionEvidence,
  type FashionJob,
  type FashionJobProgress,
  type FashionJobRequirements,
  type FashionStylistRequirements,
} from '../../../shared/service/fashionWork.ts';
import { AppError } from '../../src/errors.ts';
import {
  FASHION_SCHEMA,
  activeFashionJob,
  executeFashionCommand,
  getFashionNpcProof,
  listFashionNpcProofs,
  readFashionDailyQuota,
  type FashionCommandContext,
} from '../../src/boutique/fashion.ts';

const dbs: DatabaseSync[] = [];
const USER = 'u1';
afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(FASHION_SCHEMA);
  dbs.push(db);
  return db;
}

function settingsWithFashion(overrides: {
  wages?: Partial<Record<FashionRoleId, number>>;
  materialPrices?: Partial<Record<FashionMaterialId, number>>;
  weeklyThemes?: readonly string[];
  weekendShowMinute?: number;
} = {}): GameSettings {
  const fashion = DEFAULT_GAME_SETTINGS.fashion;
  const candidate: unknown = {
    ...DEFAULT_GAME_SETTINGS,
    fashion: {
      ...fashion,
      wages: { ...fashion.wages, ...(overrides.wages ?? {}) },
      materialPrices: { ...fashion.materialPrices, ...(overrides.materialPrices ?? {}) },
      weeklyThemes: overrides.weeklyThemes !== undefined ? [...overrides.weeklyThemes] : [...fashion.weeklyThemes],
      weekendShowMinute: overrides.weekendShowMinute ?? fashion.weekendShowMinute,
    },
  };
  const valid = validateGameSettings(candidate);
  if (!valid) throw new Error('Test settings must be a complete canonical GM settings snapshot');
  return valid;
}

function expectAppError(fn: () => unknown, code: string, status?: number): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe(code);
    if (status !== undefined) expect(appError.status).toBe(status);
    return appError;
  }
  throw new Error('Expected AppError to be thrown');
}

let seq = 0;
function nextId(prefix = 'cmd'): string {
  seq += 1;
  return `${prefix}_${seq.toString(36)}`;
}

const T0 = Date.UTC(2026, 11, 12, 2, 0, 0); // 2026-12-12 10:00 Asia/Shanghai

function findStylistOutfit(req: FashionStylistRequirements): string[] {
  const ids = FASHION_BOUTIQUE_CATALOG.map((item) => item.id);
  const picked: string[] = [];
  const search = (start: number): string[] | null => {
    if (picked.length === req.itemCount) {
      if (!fashionStylistOutfitValid(picked)) return null;
      const matches = req.conditions.every((cond) => picked.some((id) => {
        const item = fashionBoutiqueItem(id);
        return Boolean(item && item.slot === cond.slot && item.tags.includes(cond.color));
      }));
      if (!matches) return null;
      const total = picked.reduce((sum, id) => sum + (fashionBoutiqueItem(id)?.price ?? 0), 0);
      return total <= req.budget ? [...picked] : null;
    }
    for (let i = start; i <= ids.length - (req.itemCount - picked.length); i++) {
      picked.push(ids[i]);
      const found = search(i + 1);
      if (found) return found;
      picked.pop();
    }
    return null;
  };
  const found = search(0);
  if (!found) throw new Error('No solvable stylist outfit found');
  return found;
}

function evidenceForStep(
  requirements: FashionJobRequirements,
  stepId: string,
  stepIndex: number,
): FashionEvidence {
  switch (requirements.kind) {
    case 'guide':
      if (stepId === 'choose_item') {
        const item = FASHION_BOUTIQUE_CATALOG.find((entry) =>
          entry.slot === requirements.condition.slot && entry.tags.includes(requirements.condition.color));
        if (!item) throw new Error('No guide item');
        return [item.id];
      }
      return requirements.roomIndex;
    case 'stylist':
      if (stepId === 'choose_outfit') return findStylistOutfit(requirements);
      if (stepId === 'try_on_customer') return requirements.roomIndex;
      return 0;
    case 'cashier':
      if (stepId === 'scan_items') return requirements.goods.map((g) => g.itemId);
      if (stepId === 'quote_total') return requirements.total;
      if (stepId === 'collect_payment') return requirements.paid;
      return requirements.change;
    case 'stock':
      if (stepId === 'receive_cart') return 0;
      if (stepId === 'hang_hooks') {
        return ([0, 1, 2] as const).map((hook) => requirements.hooks.find((h) => h.hook === hook)!.itemId);
      }
      return 1;
    case 'pack':
      return stepIndex;
    case 'photographer':
      if (stepId === 'choose_background') return requirements.backgroundIndex;
      if (stepId === 'place_prop') return requirements.propIndex;
      if (stepId === 'align_marker') return requirements.markerIndex;
      return 0;
    case 'designer':
      if (stepId === 'make_design') return { ...requirements.design };
      if (stepId === 'fit_customer') return requirements.roomIndex;
      return 0;
    default:
      throw new Error('Unknown fashion requirements kind');
  }
}

function issueJob(
  db: DatabaseSync,
  characterId: string,
  role: FashionRoleId,
  requestId: string,
  nowMs: number,
  settings: GameSettings,
  physical: PhysicalInventoryState,
  credit: (amount: number) => void,
  opts: { level?: 1 | 2 | 3; userId?: string } = {},
): FashionJob {
  const result = executeFashionCommand({
    db,
    userId: opts.userId ?? USER,
    characterId,
    commandId: nextId('issue'),
    command: { kind: 'issue_fashion_work', role, requestId },
    nowMs,
    settings,
    physical,
    credit,
    ...(opts.level !== undefined ? { level: opts.level } : {}),
  });
  return result.job as FashionJob;
}

function advanceAll(
  db: DatabaseSync,
  characterId: string,
  job: FashionJob,
  nowMs: number,
  settings: GameSettings,
  physical: PhysicalInventoryState,
  credit: (amount: number) => void,
  userId: string = USER,
): FashionJob {
  let current = job;
  for (let i = 0; i < job.steps.length; i++) {
    const stepId = job.steps[i];
    const evidence = evidenceForStep(job.requirements, stepId, i);
    const result = executeFashionCommand({
      db,
      userId,
      characterId,
      commandId: nextId('adv'),
      command: {
        kind: 'advance_fashion_work',
        jobId: job.jobId,
        fromStage: current.stage,
        stepId,
        sequence: i + 1,
        evidence,
      },
      nowMs,
      settings,
      physical,
      credit,
    });
    current = result.job as FashionJob;
  }
  return current;
}

function completeJob(
  db: DatabaseSync,
  characterId: string,
  jobId: string,
  nowMs: number,
  settings: GameSettings,
  physical: PhysicalInventoryState,
  credit: (amount: number) => void,
  userId: string = USER,
): Record<string, unknown> {
  return executeFashionCommand({
    db,
    userId,
    characterId,
    commandId: nextId('done'),
    command: { kind: 'complete_fashion_work', jobId },
    nowMs,
    settings,
    physical,
    credit,
  });
}

function runJob(
  db: DatabaseSync,
  characterId: string,
  role: FashionRoleId,
  requestId: string,
  nowMs: number,
  settings: GameSettings,
  physical: PhysicalInventoryState,
  credit: (amount: number) => void,
  userId: string = USER,
): Record<string, unknown> {
  const job = issueJob(db, characterId, role, requestId, nowMs, settings, physical, credit, { userId });
  const ready = advanceAll(db, characterId, job, nowMs, settings, physical, credit, userId);
  expect(ready.stage).toBe('ready');
  return completeJob(db, characterId, job.jobId, nowMs, settings, physical, credit, userId);
}

describe('70 号共享纯规则：七岗位步骤、设置、工资与派单', () => {
  it('七个岗位数据驱动步骤与默认设置解析（含 GM 覆盖与周末演出）', () => {
    expect(FASHION_ROLE_IDS).toHaveLength(7);
    expect(FASHION_CUSTOMERS).toContain('chloe');
    for (const role of FASHION_ROLE_IDS) {
      const def = FASHION_ROLE_WORK_DEFS[role];
      expect(def.role).toBe(role);
      expect(def.steps.length).toBeGreaterThanOrEqual(2);
      expect(new Set(def.steps.map((s) => s.id)).size).toBe(def.steps.length);
      expect(def.defaultWage).toBe(DEFAULT_FASHION_WAGES[role]);
      expect(fashionRoleStepIds(role)).toEqual(def.steps.map((s) => s.id));
    }
    const defaults = resolveFashionSettings(DEFAULT_GAME_SETTINGS);
    expect(defaults.wages).toEqual(DEFAULT_FASHION_WAGES);
    expect(defaults.materialPrices).toEqual(FASHION_MATERIAL_PRICES);
    expect(defaults.weeklyThemes).toEqual([...DEFAULT_FASHION_SETTINGS.weeklyThemes]);
    expect(defaults.weekendShowMinute).toBe(DEFAULT_FASHION_SETTINGS.weekendShowMinute);

    const custom = resolveFashionSettings(settingsWithFashion({
      wages: { boutique_designer: 9, boutique_guide: 6 },
      materialPrices: { fabric_cotton: 4, thread_card: 2 },
      weeklyThemes: ['free', 'ball', 'pajama', 'sport', 'rainbow', 'forest', 'school'],
      weekendShowMinute: 1080,
    }));
    expect(custom.wages.boutique_designer).toBe(9);
    expect(custom.wages.boutique_guide).toBe(6);
    expect(custom.materialPrices.fabric_cotton).toBe(4);
    expect(custom.materialPrices.thread_card).toBe(2);
    expect(custom.materialPrices.fabric_denim).toBe(FASHION_MATERIAL_PRICES.fabric_denim);
    expect(custom.weeklyThemes).toEqual(['free', 'ball', 'pajama', 'sport', 'rainbow', 'forest', 'school']);
    expect(custom.weekendShowMinute).toBe(1080);

    // 缺失字段、非法值或未知岗位/主题必须由 GM 全量快照校验整体拒绝
    const fashion = DEFAULT_FASHION_SETTINGS;
    const invalidSnapshots: unknown[] = [
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, wages: { ...fashion.wages, boutique_guide: 0 } } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, wages: { ...fashion.wages, boutique_stylist: 11 } } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, wages: { ...fashion.wages, boutique_cashier: '4' } } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, wages: { ...fashion.wages, guide: 6 } } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, materialPrices: { ...fashion.materialPrices, fabric_cotton: 99 } } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, materialPrices: { fabric_cotton: 4 } } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, weeklyThemes: ['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball'] } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, weeklyThemes: ['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', 'salon'] } },
      { ...DEFAULT_GAME_SETTINGS, fashion: { ...fashion, weekendShowMinute: 1440 } },
    ];
    for (const snapshot of invalidSnapshots) {
      expect(validateGameSettings(snapshot), JSON.stringify(snapshot)).toBeNull();
    }
    expect(FASHION_WEEKLY_THEME_IDS).toEqual(expect.arrayContaining(['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', 'free']));

    // 2026-12-14 周一 10:00 上海；2026-12-19 周六 18:30 上海
    const monday = Date.UTC(2026, 11, 14, 2, 0, 0);
    expect(fashionWeeklyTheme(monday, settingsWithFashion())).toBe('school');
    const saturdayShow = Date.UTC(2026, 11, 19, 10, 30, 0);
    const programme = fashionStageProgramme(saturdayShow, settingsWithFashion());
    expect(programme.weekend).toBe(true);
    expect(programme.playable).toBe(true);
    expect(programme.performing).toBe(true);
    expect(programme.audience).toBe(true);
    expect(programme.theme).toBe('ball');
    expect(programme.session.endsWith('/1110')).toBe(true);
    const lateShow = fashionStageProgramme(saturdayShow, settingsWithFashion({ weekendShowMinute: 1190 }));
    expect(lateShow.playable).toBe(false);
    expect(lateShow.cancelled).toBe(true);
  });

  it('每日工资纯规则：前 10 笔、50 封顶、47+3 示例与非法输入', () => {
    expect(fashionPayableWage(7, 0, 47)).toBe(3);
    expect(fashionPayableWage(7, 8, 47)).toBe(3);
    expect(fashionPayableWage(7, 10, 30)).toBe(0);
    expect(fashionPayableWage(3, 9, 27)).toBe(3);
    expect(fashionPayableWage(3, 10, 30)).toBe(0);
    expect(fashionPayableWage(7, 0, 50)).toBe(0);
    expect(fashionPayableWage(7, 0, 49)).toBe(1);
    expect(fashionPayableWage(0, 0, 0)).toBe(0);
    expect(fashionPayableWage(Number.NaN, 0, 0)).toBe(0);
    expect(fashionPayableWage(7, -1, -5)).toBe(7);
    expect(fashionDailyQuota(8, 47)).toEqual({ paidCount: 8, paidTotal: 47, remainingPaidJobs: 2, remainingWage: 3 });
    expect(fashionDailyQuota(12, 60)).toEqual({ paidCount: 12, paidTotal: 60, remainingPaidJobs: 0, remainingWage: 0 });
  });

  it('派单生成确定性、可满足、最近两单目标去重与字典序回退', () => {
    for (const role of FASHION_ROLE_IDS) {
      for (const level of [1, 2, 3] as const) {
        for (let seedIndex = 0; seedIndex < 4; seedIndex++) {
          const seed = `seed-${role}-${level}-${seedIndex}`;
          const first = generateFashionRequirements(role, seed, { level });
          expect(first).not.toBeNull();
          expect(isFashionJobRequirements(role, first)).toBe(true);
          expect(isFashionRequirementSolvable(first!)).toBe(true);
          const again = generateFashionRequirements(role, seed, { level });
          expect(fashionTargetSignature(role, again!)).toBe(fashionTargetSignature(role, first!));
          const firstSig = fashionTargetSignature(role, first!);
          const excluded = generateFashionRequirements(role, seed, { level, recentTargets: [firstSig] });
          expect(excluded).not.toBeNull();
          expect(fashionTargetSignature(role, excluded!)).not.toBe(firstSig);
          expect(isFashionRequirementSolvable(excluded!)).toBe(true);
        }
      }
    }
    expect(generateFashionRequirements('boutique_guide', '')).toBeNull();
    expect(generateFashionRequirements('not_a_role' as FashionRoleId, 'seed')).toBeNull();
  });

  it('命令白名单与七岗位步骤证据校验（含错误证据/跳步拒绝）', () => {
    const validCommands: unknown[] = [
      { kind: 'fashion_finish', draftId: 'd1', design: { cutId: 'D01', fabric: 'cotton', colorIndex: 0, pattern: 0, ornament: 0, edge: 0 }, sources: [{ stackId: 's1', quantity: 3 }] },
      { kind: 'fashion_pet', pieceId: 'p_abc', petKind: 'cat' },
      { kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'r1' },
      { kind: 'advance_fashion_work', jobId: 'j1', fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: ['dress_pink'] },
      { kind: 'advance_fashion_work', jobId: 'j1', fromStage: 'active', stepId: 'quote_total', sequence: 2, evidence: 12 },
      { kind: 'advance_fashion_work', jobId: 'j1', fromStage: 'active', stepId: 'make_design', sequence: 1, evidence: { cutId: 'D01', fabric: 'cotton', colorIndex: 0, pattern: 0, ornament: 0, edge: 0 } },
      { kind: 'complete_fashion_work', jobId: 'j1' },
      { kind: 'cancel_fashion_work', jobId: 'j1' },
    ];
    for (const command of validCommands) {
      expect(validateFashionCommandShape(command).ok).toBe(true);
      expect(isFashionCommand(command)).toBe(true);
    }
    const invalidCommands: unknown[] = [
      null,
      {},
      { kind: 'fashion_finish', draftId: 'd1', design: { cutId: 'D01', fabric: 'cotton', colorIndex: 0, pattern: 0, ornament: 0, edge: 0 }, sources: [] },
      { kind: 'fashion_finish', draftId: 'd1', design: { cutId: 'D01', fabric: 'cotton', colorIndex: 0, pattern: 0, ornament: 0, edge: 0 }, sources: [{ stackId: 's1', quantity: 1 }], wrap: 1 },
      { kind: 'fashion_pet', pieceId: 'pet_abc', petKind: 'cat' },
      { kind: 'issue_fashion_work', role: 'guide', requestId: 'r1' },
      { kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'r1', extra: true },
      { kind: 'advance_fashion_work', jobId: 'j1', fromStage: 'issued', stepId: 'choose_item', sequence: 0, evidence: ['dress_pink'] },
      { kind: 'advance_fashion_work', jobId: 'j1', fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: [] },
      { kind: 'advance_fashion_work', jobId: 'j1', fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: -1 },
      { kind: 'complete_fashion_work', jobId: 'j1', extra: 1 },
      { kind: 'cancel_fashion_work', jobId: 'bad job' },
    ];
    for (const command of invalidCommands) {
      expect(validateFashionCommandShape(command).ok).toBe(false);
      expect(isFashionCommand(command)).toBe(false);
    }

    for (const role of FASHION_ROLE_IDS) {
      const requirements = generateFashionRequirements(role, `evidence-${role}`, { level: 2 })!;
      const steps = fashionRoleStepIds(role);
      let progress: FashionJobProgress = { completed: [] };
      const firstStep = steps[0];
      const wrong = validateFashionAdvance({
        role, requirements, stepId: firstStep, sequence: 1, progress, evidence: 999,
      });
      expect(wrong.ok).toBe(false);
      const outOfOrder = validateFashionAdvance({
        role, requirements, stepId: steps[1], sequence: 2, progress, evidence: 999,
      });
      expect(outOfOrder.ok).toBe(false);
      if (!outOfOrder.ok) expect(outOfOrder.code).toBe('OUT_OF_ORDER');
      const wrongStep = validateFashionAdvance({
        role, requirements, stepId: 'not_a_step', sequence: 1, progress, evidence: 999,
      });
      expect(wrongStep.ok).toBe(false);
      if (!wrongStep.ok) expect(wrongStep.code).toBe('WRONG_STEP');

      let finalLook: FashionCustomerLook | undefined;
      for (let i = 0; i < steps.length; i++) {
        const evidence = evidenceForStep(requirements, steps[i], i);
        const result = validateFashionAdvance({
          role, requirements, stepId: steps[i], sequence: i + 1, progress, evidence,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.error);
        progress = result.progress;
        if (result.customerLook) finalLook = result.customerLook;
      }
      expect(progress.completed).toHaveLength(steps.length);
      if (role === 'boutique_stylist' || role === 'boutique_designer') {
        expect(finalLook).toBeDefined();
        expect(progress.customerLook).toEqual(finalLook);
      } else {
        expect(finalLook).toBeUndefined();
      }
    }
  });
});

describe('70 号 T8 / T9 服务端工单权威事务', () => {
  it('七岗位完整生命周期：签发→按序推进→ready→结算一次工资；搭配/设计写 NPC 证明；重放不重复发薪', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    for (const role of FASHION_ROLE_IDS) {
      const characterId = `c_${role}`;
      const physical = defaultPhysicalInventory(characterId);
      const credits: number[] = [];
      const credit = (amount: number) => { credits.push(amount); };
      const job = issueJob(db, characterId, role, `req_${role}`, T0, settings, physical, credit);
      expect(job.role).toBe(role);
      expect(job.stage).toBe('issued');
      expect(job.sequence).toBe(0);
      expect(job.steps).toEqual(fashionRoleStepIds(role));
      expect(job.expiresAtMs).toBe(T0 + FASHION_JOB_TTL_MS);
      expect(job.wage).toBe(DEFAULT_FASHION_WAGES[role]);
      expect(job.customerId).toBe(job.requirements.customerId);
      expect(FASHION_CUSTOMERS).toContain(job.customerId);
      expect(isFashionJobRequirements(role, job.requirements)).toBe(true);
      expect(isFashionRequirementSolvable(job.requirements)).toBe(true);
      expect(activeFashionJob(db, USER, characterId, T0)).toEqual(job);

      const ready = advanceAll(db, characterId, job, T0 + 1000, settings, physical, credit);
      expect(ready.stage).toBe('ready');
      expect(ready.sequence).toBe(job.steps.length);
      expect(credits).toEqual([]);

      const result = completeJob(db, characterId, job.jobId, T0 + 2000, settings, physical, credit);
      expect(result.stage).toBe('settled');
      expect(result.wage).toBe(DEFAULT_FASHION_WAGES[role]);
      expect(result.creditedAmount).toBe(DEFAULT_FASHION_WAGES[role]);
      expect(credits).toEqual([DEFAULT_FASHION_WAGES[role]]);
      const settled = result.job as FashionJob;
      expect(settled.stage).toBe('settled');
      expect(settled.paidWage).toBe(DEFAULT_FASHION_WAGES[role]);
      expect(settled.result?.evidenceKey).toBe(`fashion_work:${job.jobId}`);
      expect(activeFashionJob(db, USER, characterId, T0 + 2000)).toBeNull();

      const proofs = listFashionNpcProofs(db, USER, characterId, T0 + 2000);
      if (role === 'boutique_stylist' || role === 'boutique_designer') {
        expect(proofs).toHaveLength(1);
        expect(proofs[0].npcId).toBe(job.customerId);
        expect(proofs[0].jobId).toBe(job.jobId);
        expect(proofs[0].expiresAtMs).toBe(T0 + 2000 + FASHION_PROOF_TTL_MS);
        expect(result.customerLook).toEqual(proofs[0].look);
        expect(settled.result?.customerLook).toEqual(proofs[0].look);
      } else {
        expect(proofs).toHaveLength(0);
        expect(result.customerLook).toBeNull();
      }

      // 换 commandId 再次完成：读取终态，不再发工资
      const replay = completeJob(db, characterId, job.jobId, T0 + 3000, settings, physical, credit);
      expect(replay.reused).toBe(true);
      expect(replay.stage).toBe('settled');
      expect(replay.creditedAmount).toBe(0);
      expect(credits).toEqual([DEFAULT_FASHION_WAGES[role]]);

      // 已结算不能取消
      const cancelSettled = expectAppError(() => executeFashionCommand({
        db, userId: USER, characterId, commandId: nextId('cancel'),
        command: { kind: 'cancel_fashion_work', jobId: job.jobId },
        nowMs: T0 + 3000, settings, physical, credit,
      }), 'COMMAND_REJECTED', 409);
      expect(cancelSettled.details?.reason).toBe('FASHION_JOB_SETTLED');
    }
  });

  it('步骤顺序/阶段/证据严格校验：跳步、重复步骤、错误证据、未 ready 完成均拒绝且不改状态', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const credit = (amount: number) => { credits.push(amount); };
    const job = issueJob(db, 'c1', 'boutique_guide', 'req_guide_1', T0, settings, physical, credit);
    const base: Omit<FashionCommandContext, 'commandId' | 'command'> = {
      db, userId: USER, characterId: 'c1', nowMs: T0 + 1000, settings, physical, credit,
    };

    const wrongFromStage = expectAppError(() => executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'active', stepId: 'choose_item', sequence: 1, evidence: ['dress_pink'] },
    }), 'COMMAND_REJECTED', 409);
    expect(wrongFromStage.details?.reason).toBe('FASHION_STAGE_MISMATCH');

    const wrongSequence = expectAppError(() => executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 2, evidence: ['dress_pink'] },
    }), 'COMMAND_REJECTED', 409);
    expect(wrongSequence.details?.reason).toBe('FASHION_STEP_OUT_OF_ORDER');

    const wrongStep = expectAppError(() => executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'hang_in_room', sequence: 1, evidence: 0 },
    }), 'COMMAND_REJECTED', 409);
    expect(wrongStep.details?.reason).toBe('FASHION_STEP_OUT_OF_ORDER');

    const req = job.requirements;
    if (req.kind !== 'guide') throw new Error('expected guide requirements');
    // 条件由库存可解性挑选（可能恰好是白色裙子），错误证据必须按实际条件反选，不能写死某件裙子
    const badItem = FASHION_BOUTIQUE_CATALOG.find((entry) =>
      entry.slot !== req.condition.slot || !entry.tags.includes(req.condition.color),
    );
    if (!badItem) throw new Error('expected catalog item outside guide condition');
    const wrongEvidence = expectAppError(() => executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: [badItem.id] },
    }), 'COMMAND_REJECTED', 400);
    expect(wrongEvidence.details?.reason).toBe('FASHION_STEP_REJECTED');
    expect(activeFashionJob(db, USER, 'c1', T0 + 1000)).toMatchObject({ stage: 'issued', sequence: 0 });

    const goodItem = FASHION_BOUTIQUE_CATALOG.find((item) => item.slot === req.condition.slot && item.tags.includes(req.condition.color))!.id;
    const step1 = executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: [goodItem] },
    });
    expect(step1.stage).toBe('active');
    expect(step1.sequence).toBe(1);

    // 重复同一接触事件（新 commandId）：拒绝，不重复推进
    const duplicate = expectAppError(() => executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: [goodItem] },
    }), 'COMMAND_REJECTED', 409);
    expect(duplicate.details?.reason).toBe('FASHION_STAGE_MISMATCH');

    const notReady = expectAppError(() => completeJob(db, 'c1', job.jobId, T0 + 1000, settings, physical, credit), 'COMMAND_REJECTED', 409);
    expect(notReady.details?.reason).toBe('FASHION_JOB_NOT_READY');

    const wrongRoom = expectAppError(() => executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'active', stepId: 'hang_in_room', sequence: 2, evidence: (req.roomIndex + 1) % 3 },
    }), 'COMMAND_REJECTED', 400);
    expect(wrongRoom.details?.reason).toBe('FASHION_STEP_REJECTED');

    const step2 = executeFashionCommand({
      ...base, commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'active', stepId: 'hang_in_room', sequence: 2, evidence: req.roomIndex },
    });
    expect(step2.stage).toBe('ready');
    expect(step2.ready).toBe(true);
    expect(credits).toEqual([]);
  });

  it('唯一未结工单、requestId 幂等、取消终态与取消后重新接单', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const credit = (amount: number) => { credits.push(amount); };
    const job = issueJob(db, 'c1', 'boutique_guide', 'req_same', T0, settings, physical, credit);

    const sameRequest = executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('issue'),
      command: { kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'req_same' },
      nowMs: T0 + 1000, settings, physical, credit,
    });
    expect(sameRequest.reused).toBe(true);
    expect((sameRequest.job as FashionJob).jobId).toBe(job.jobId);

    const otherRoleSameRequest = expectAppError(() => executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('issue'),
      command: { kind: 'issue_fashion_work', role: 'boutique_stylist', requestId: 'req_same' },
      nowMs: T0 + 1000, settings, physical, credit,
    }), 'COMMAND_REJECTED', 409);
    expect(otherRoleSameRequest.details?.reason).toBe('REQUEST_ID_REUSED');

    const activeConflict = expectAppError(() => issueJob(db, 'c1', 'boutique_guide', 'req_other', T0 + 1000, settings, physical, credit), 'COMMAND_REJECTED', 409);
    expect(activeConflict.details?.reason).toBe('FASHION_JOB_ACTIVE');

    const cancelled = executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('cancel'),
      command: { kind: 'cancel_fashion_work', jobId: job.jobId },
      nowMs: T0 + 2000, settings, physical, credit,
    });
    expect(cancelled.stage).toBe('cancelled');
    expect(cancelled.cancelled).toBe(true);
    expect(credits).toEqual([]);

    const cancelAgain = executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('cancel'),
      command: { kind: 'cancel_fashion_work', jobId: job.jobId },
      nowMs: T0 + 3000, settings, physical, credit,
    });
    expect(cancelAgain.reused).toBe(true);
    expect(cancelAgain.stage).toBe('cancelled');

    expectAppError(() => completeJob(db, 'c1', job.jobId, T0 + 3000, settings, physical, credit), 'COMMAND_REJECTED', 409);
    expectAppError(() => executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: ['dress_pink'] },
      nowMs: T0 + 3000, settings, physical, credit,
    }), 'COMMAND_REJECTED', 409);

    const nextJob = issueJob(db, 'c1', 'boutique_guide', 'req_next', T0 + 4000, settings, physical, credit);
    expect(nextJob.jobId).not.toBe(job.jobId);
    expect(nextJob.stage).toBe('issued');
    expect(activeFashionJob(db, USER, 'c1', T0 + 4000)?.jobId).toBe(nextJob.jobId);
  });

  it('30 个服务器真实分钟超时：activeFashionJob 清理过期、推进/结算拒绝、取消返回 expired 终态', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const credit = (amount: number) => { credits.push(amount); };
    const job = issueJob(db, 'c1', 'boutique_guide', 'req_expire', T0, settings, physical, credit);
    expect(activeFashionJob(db, USER, 'c1', T0 + FASHION_JOB_TTL_MS - 1)?.jobId).toBe(job.jobId);
    expect(activeFashionJob(db, USER, 'c1', T0 + FASHION_JOB_TTL_MS)).toBeNull();
    const row = db.prepare('SELECT stage FROM fashion_jobs WHERE job_id = ?').get(job.jobId) as { stage: string };
    expect(row.stage).toBe('expired');

    const expiredAdvance = expectAppError(() => executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: ['dress_pink'] },
      nowMs: T0 + FASHION_JOB_TTL_MS + 1, settings, physical, credit,
    }), 'COMMAND_REJECTED', 409);
    expect(expiredAdvance.details?.reason).toBe('FASHION_JOB_EXPIRED');

    const expiredComplete = expectAppError(() => completeJob(db, 'c1', job.jobId, T0 + FASHION_JOB_TTL_MS + 1, settings, physical, credit), 'COMMAND_REJECTED', 409);
    expect(expiredComplete.details?.reason).toBe('FASHION_JOB_TERMINAL');

    const cancelExpired = executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('cancel'),
      command: { kind: 'cancel_fashion_work', jobId: job.jobId },
      nowMs: T0 + FASHION_JOB_TTL_MS + 1, settings, physical, credit,
    });
    expect(cancelExpired.stage).toBe('expired');
    expect(cancelExpired.expired).toBe(true);
    expect(cancelExpired.reused).toBe(true);

    // 未调用 activeFashionJob 时，取消也会把超时单落为 expired 终态
    const job2 = issueJob(db, 'c1', 'boutique_guide', 'req_expire_2', T0 + FASHION_JOB_TTL_MS + 10, settings, physical, credit);
    const cancelLate = executeFashionCommand({
      db, userId: USER, characterId: 'c1', commandId: nextId('cancel'),
      command: { kind: 'cancel_fashion_work', jobId: job2.jobId },
      nowMs: T0 + FASHION_JOB_TTL_MS + 10 + FASHION_JOB_TTL_MS, settings, physical, credit,
    });
    expect(cancelLate.stage).toBe('expired');
    expect(cancelLate.expired).toBe(true);
    expect(credits).toEqual([]);
  });

  it('每日前 10 笔与 50 封顶：第 11 笔无薪、47+3 示例、跨上海自然日重置', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const credit = (amount: number) => { credits.push(amount); };

    for (let i = 0; i < 11; i++) {
      const result = runJob(db, 'c1', 'boutique_guide', `req_daily_${i}`, T0 + i * 1000, settings, physical, credit);
      if (i < 10) {
        expect(result.wage).toBe(3);
        expect(result.creditedAmount).toBe(3);
      } else {
        expect(result.wage).toBe(0);
        expect(result.creditedAmount).toBe(0);
      }
    }
    expect(credits).toEqual([3, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
    const day1 = db.prepare(
      "SELECT COUNT(*) AS paid_count, COALESCE(SUM(paid_wage), 0) AS paid_total FROM fashion_jobs WHERE user_id = 'u1' AND character_id = 'c1' AND stage = 'settled' AND paid_wage > 0",
    ).get() as { paid_count: number; paid_total: number };
    expect(day1.paid_count).toBe(10);
    expect(day1.paid_total).toBe(30);

    // 次日（上海自然日）重置
    const nextDay = T0 + 24 * 3600_000;
    const day2 = runJob(db, 'c1', 'boutique_guide', 'req_daily_next_day', nextDay, settings, physical, credit);
    expect(day2.wage).toBe(3);
    expect(credits).toHaveLength(11);
    expect(credits[10]).toBe(3);

    // 50 封顶：设计单 7 币 × 7 = 49，第 8 单只发 1，第 9 单 0
    const capCredits: number[] = [];
    const capCredit = (amount: number) => { capCredits.push(amount); };
    const capPhysical = defaultPhysicalInventory('c2');
    for (let i = 0; i < 9; i++) {
      const result = runJob(db, 'c2', 'boutique_designer', `req_cap_${i}`, T0 + i * 1000, settings, capPhysical, capCredit);
      if (i < 7) expect(result.wage).toBe(7);
      else if (i === 7) expect(result.wage).toBe(1);
      else expect(result.wage).toBe(0);
    }
    expect(capCredits).toEqual([7, 7, 7, 7, 7, 7, 7, 1]);
    expect(capCredits.reduce((sum, n) => sum + n, 0)).toBe(50);

    // 47 + 3 示例：5 设计单(35) + 3 摄影单(12) = 47，再设计单只发 3，下一单 0
    const exampleCredits: number[] = [];
    const exampleCredit = (amount: number) => { exampleCredits.push(amount); };
    const examplePhysical = defaultPhysicalInventory('c3');
    for (let i = 0; i < 5; i++) {
      runJob(db, 'c3', 'boutique_designer', `req_ex_d_${i}`, T0 + i * 1000, settings, examplePhysical, exampleCredit);
    }
    for (let i = 0; i < 3; i++) {
      runJob(db, 'c3', 'boutique_photographer', `req_ex_p_${i}`, T0 + (5 + i) * 1000, settings, examplePhysical, exampleCredit);
    }
    const designerAt47 = runJob(db, 'c3', 'boutique_designer', 'req_ex_d_final', T0 + 9000, settings, examplePhysical, exampleCredit);
    expect(designerAt47.wage).toBe(3);
    expect(designerAt47.requestedWage).toBe(7);
    const afterCap = runJob(db, 'c3', 'boutique_designer', 'req_ex_d_after', T0 + 10000, settings, examplePhysical, exampleCredit);
    expect(afterCap.wage).toBe(0);
    expect(exampleCredits.reduce((sum, n) => sum + n, 0)).toBe(50);
  });

  it('已签工单按签发工资快照结算，GM 调价不影响已签工单', () => {
    const db = makeDb();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const credit = (amount: number) => { credits.push(amount); };
    const issuedSettings = settingsWithFashion({ wages: { boutique_designer: 9 } });
    const job = issueJob(db, 'c1', 'boutique_designer', 'req_snapshot', T0, issuedSettings, physical, credit);
    expect(job.wage).toBe(9);
    const changedSettings = settingsWithFashion({ wages: { boutique_designer: 2 } });
    const ready = advanceAll(db, 'c1', job, T0 + 1000, changedSettings, physical, credit);
    const result = completeJob(db, 'c1', job.jobId, T0 + 2000, changedSettings, physical, credit);
    expect(ready.stage).toBe('ready');
    expect(result.wage).toBe(9);
    expect(result.requestedWage).toBe(9);
    expect(credits).toEqual([9]);
  });

  it('钱包容量不足：credit 抛错时工单保持 ready 可重试，不写证明/不计当日工资；重试只发一次', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const job = issueJob(db, 'c1', 'boutique_stylist', 'req_wallet', T0, settings, physical, () => {});
    const ready = advanceAll(db, 'c1', job, T0 + 1000, settings, physical, () => {});
    expect(ready.stage).toBe('ready');

    const fullWallet = () => {
      throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, '随身钱包装满啦');
    };
    expectAppError(() => completeJob(db, 'c1', job.jobId, T0 + 2000, settings, physical, fullWallet), 'WALLET_CAPACITY_EXCEEDED', 400);
    expect(activeFashionJob(db, USER, 'c1', T0 + 2000)).toMatchObject({ jobId: job.jobId, stage: 'ready' });
    expect(listFashionNpcProofs(db, USER, 'c1', T0 + 2000)).toHaveLength(0);
    const row = db.prepare('SELECT stage, paid_wage, settled_command_id FROM fashion_jobs WHERE job_id = ?').get(job.jobId) as {
      stage: string; paid_wage: number; settled_command_id: string | null;
    };
    expect(row).toEqual({ stage: 'ready', paid_wage: 0, settled_command_id: null });

    const credit = (amount: number) => { credits.push(amount); };
    const retried = completeJob(db, 'c1', job.jobId, T0 + 3000, settings, physical, credit);
    expect(retried.stage).toBe('settled');
    expect(retried.wage).toBe(5);
    expect(credits).toEqual([5]);
    expect(listFashionNpcProofs(db, USER, 'c1', T0 + 3000)).toHaveLength(1);
  });

  it('顾客穿搭证明：24 小时有效、每 NPC 最多一套（新单覆盖旧单）、仅本角色可见', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const credits: number[] = [];
    const credit = (amount: number) => { credits.push(amount); };
    const seen = new Map<string, string>();
    let duplicateNpc: string | null = null;
    let duplicateJobId: string | null = null;
    for (let i = 0; i < 20 && !duplicateNpc; i++) {
      const now = T0 + i * 1000;
      const result = runJob(db, 'c1', 'boutique_stylist', `req_proof_${i}`, now, settings, physical, credit);
      const job = result.job as FashionJob;
      if (seen.has(job.customerId)) {
        duplicateNpc = job.customerId;
        duplicateJobId = job.jobId;
      } else {
        seen.set(job.customerId, job.jobId);
      }
    }
    expect(duplicateNpc).not.toBeNull();
    const proofs = listFashionNpcProofs(db, USER, 'c1', T0 + 20_000);
    expect(proofs.length).toBeLessThanOrEqual(FASHION_CUSTOMERS.length);
    expect(new Set(proofs.map((p) => p.npcId)).size).toBe(proofs.length);
    const replaced = proofs.find((p) => p.npcId === duplicateNpc);
    expect(replaced?.jobId).toBe(duplicateJobId);
    expect(listFashionNpcProofs(db, USER, 'c2', T0 + 20_000)).toEqual([]);

    // 单笔证明 24 小时到期
    const singlePhysical = defaultPhysicalInventory('c3');
    const single = runJob(db, 'c3', 'boutique_designer', 'req_proof_expire', T0, settings, singlePhysical, () => {});
    const singleJob = single.job as FashionJob;
    const beforeExpiry = listFashionNpcProofs(db, USER, 'c3', T0 + FASHION_PROOF_TTL_MS - 1);
    expect(beforeExpiry).toHaveLength(1);
    expect(beforeExpiry[0].npcId).toBe(singleJob.customerId);
    expect(beforeExpiry[0].expiresAtMs).toBe(T0 + FASHION_PROOF_TTL_MS);
    expect(listFashionNpcProofs(db, USER, 'c3', T0 + FASHION_PROOF_TTL_MS)).toEqual([]);
  });

  it('同角色编号不同账号工单隔离：同 requestId 各自签发，跨账号推进/完成/取消 404 且过期清理按账号独立', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const creditsU1: number[] = [];
    const creditsU2: number[] = [];
    const creditU1 = (amount: number) => { creditsU1.push(amount); };
    const creditU2 = (amount: number) => { creditsU2.push(amount); };

    const u1Job = issueJob(db, 'c1', 'boutique_guide', 'req_same', T0, settings, physical, creditU1, { userId: 'u1' });
    const u2Job = issueJob(db, 'c1', 'boutique_guide', 'req_same', T0, settings, physical, creditU2, { userId: 'u2' });
    expect(u2Job.jobId).not.toBe(u1Job.jobId);
    expect(activeFashionJob(db, 'u1', 'c1', T0)?.jobId).toBe(u1Job.jobId);
    expect(activeFashionJob(db, 'u2', 'c1', T0)?.jobId).toBe(u2Job.jobId);

    const u1Replay = executeFashionCommand({
      db, userId: 'u1', characterId: 'c1', commandId: nextId('issue'),
      command: { kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'req_same' },
      nowMs: T0 + 100, settings, physical, credit: creditU1,
    });
    expect(u1Replay.reused).toBe(true);
    expect((u1Replay.job as FashionJob).jobId).toBe(u1Job.jobId);
    const u2Replay = executeFashionCommand({
      db, userId: 'u2', characterId: 'c1', commandId: nextId('issue'),
      command: { kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'req_same' },
      nowMs: T0 + 100, settings, physical, credit: creditU2,
    });
    expect(u2Replay.reused).toBe(true);
    expect((u2Replay.job as FashionJob).jobId).toBe(u2Job.jobId);

    // 跨账号按 jobId 推进/完成/取消一律视为不存在，不修改对方工单
    expectAppError(() => executeFashionCommand({
      db, userId: 'u2', characterId: 'c1', commandId: nextId('adv'),
      command: { kind: 'advance_fashion_work', jobId: u1Job.jobId, fromStage: 'issued', stepId: 'choose_item', sequence: 1, evidence: ['dress_pink'] },
      nowMs: T0 + 200, settings, physical, credit: creditU2,
    }), 'NOT_FOUND', 404);
    expectAppError(() => completeJob(db, 'c1', u1Job.jobId, T0 + 200, settings, physical, creditU2, 'u2'), 'NOT_FOUND', 404);
    expectAppError(() => executeFashionCommand({
      db, userId: 'u2', characterId: 'c1', commandId: nextId('cancel'),
      command: { kind: 'cancel_fashion_work', jobId: u1Job.jobId },
      nowMs: T0 + 200, settings, physical, credit: creditU2,
    }), 'NOT_FOUND', 404);
    expect(activeFashionJob(db, 'u1', 'c1', T0 + 200)).toMatchObject({ jobId: u1Job.jobId, stage: 'issued', sequence: 0 });

    // 过期清理只作用于本账号：u2 在超时点查询只过期自己的工单，u1 的仍为 issued 直到 u1 自己查询
    expect(activeFashionJob(db, 'u2', 'c1', T0 + FASHION_JOB_TTL_MS)).toBeNull();
    const stageOf = (userId: string, jobId: string): string =>
      (db.prepare('SELECT stage FROM fashion_jobs WHERE user_id = ? AND job_id = ?').get(userId, jobId) as { stage: string }).stage;
    expect(stageOf('u2', u2Job.jobId)).toBe('expired');
    expect(stageOf('u1', u1Job.jobId)).toBe('issued');
    expect(activeFashionJob(db, 'u1', 'c1', T0 + FASHION_JOB_TTL_MS)).toBeNull();
    expect(stageOf('u1', u1Job.jobId)).toBe('expired');
    expect(creditsU1).toEqual([]);
    expect(creditsU2).toEqual([]);
  });

  it('同角色编号不同账号配额/结算命令/证明隔离：每日工资各算、同结算 commandId 不冲突、同 NPC 证明各存一套', () => {
    const db = makeDb();
    const settings = settingsWithFashion();
    const physical = defaultPhysicalInventory('c1');
    const creditsU1: number[] = [];
    const creditsU2: number[] = [];
    const creditU1 = (amount: number) => { creditsU1.push(amount); };
    const creditU2 = (amount: number) => { creditsU2.push(amount); };

    for (let i = 0; i < 11; i++) {
      const result = runJob(db, 'c1', 'boutique_guide', `req_quota_${i}`, T0 + i * 1000, settings, physical, creditU1, 'u1');
      expect(result.creditedAmount).toBe(i < 10 ? 3 : 0);
    }
    expect(creditsU1).toEqual([3, 3, 3, 3, 3, 3, 3, 3, 3, 3]);

    // u2 用相同 requestId 仍独立派单并获全额工资；u1 已满 10 笔不影响 u2 的每日额度
    const u2First = runJob(db, 'c1', 'boutique_guide', 'req_quota_0', T0 + 20_000, settings, physical, creditU2, 'u2');
    expect(u2First.reused).toBe(false);
    expect(u2First.creditedAmount).toBe(3);
    expect(creditsU2).toEqual([3]);
    const quotaU1 = readFashionDailyQuota(db, 'u1', 'c1', T0 + 20_000);
    const quotaU2 = readFashionDailyQuota(db, 'u2', 'c1', T0 + 20_000);
    expect(quotaU1).toMatchObject({ paidCount: 10, paidTotal: 30, remainingPaidJobs: 0 });
    expect(quotaU2).toMatchObject({ paidCount: 1, paidTotal: 3, remainingPaidJobs: 9, remainingWage: 47 });

    // 相同结算 commandId 在不同账号下各自合法
    const settleWith = (userId: string, requestId: string, commandId: string, credit: (amount: number) => void) => {
      const job = issueJob(db, 'c1', 'boutique_guide', requestId, T0 + 30_000, settings, physical, credit, { userId });
      const ready = advanceAll(db, 'c1', job, T0 + 30_000, settings, physical, credit, userId);
      expect(ready.stage).toBe('ready');
      return executeFashionCommand({
        db, userId, characterId: 'c1', commandId,
        command: { kind: 'complete_fashion_work', jobId: job.jobId },
        nowMs: T0 + 30_000, settings, physical, credit,
      });
    };
    expect(settleWith('u1', 'req_shared_cmd_u1', 'cmd_settle_shared', creditU1).stage).toBe('settled');
    expect(settleWith('u2', 'req_shared_cmd_u2', 'cmd_settle_shared', creditU2).stage).toBe('settled');

    // 搭配证明：u1 完成后，同一 (character_id, npc_id) 可分别归属两个账号且互不覆盖
    const u1Stylist = runJob(db, 'c1', 'boutique_stylist', 'req_proof_u1', T0 + 40_000, settings, physical, () => {}, 'u1');
    const u1StylistJob = u1Stylist.job as FashionJob;
    const proofsU1Before = listFashionNpcProofs(db, 'u1', 'c1', T0 + 40_000);
    expect(proofsU1Before).toHaveLength(1);
    expect(proofsU1Before[0].jobId).toBe(u1StylistJob.jobId);
    const proofRow = db.prepare(
      'SELECT npc_id, role, look_json FROM fashion_npc_proofs WHERE user_id = ? AND character_id = ?',
    ).get('u1', 'c1') as { npc_id: string; role: string; look_json: string };
    db.prepare(
      `INSERT INTO fashion_npc_proofs (user_id, character_id, npc_id, role, job_id, look_json, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('u2', 'c1', proofRow.npc_id, proofRow.role, 'seed_u2_proof', proofRow.look_json, T0 + 40_000, T0 + 40_000 + FASHION_PROOF_TTL_MS);
    expect(listFashionNpcProofs(db, 'u1', 'c1', T0 + 40_000).map((p) => p.jobId)).toEqual([u1StylistJob.jobId]);
    const proofsU2 = listFashionNpcProofs(db, 'u2', 'c1', T0 + 40_000);
    expect(proofsU2).toHaveLength(1);
    expect(proofsU2[0].jobId).toBe('seed_u2_proof');
    expect(proofsU2[0].characterId).toBe('c1');
    expect(getFashionNpcProof(db, 'u2', 'c1', proofRow.npc_id, T0 + 40_000)?.jobId).toBe('seed_u2_proof');
    expect(getFashionNpcProof(db, 'u3', 'c1', proofRow.npc_id, T0 + 40_000)).toBeNull();

    const u2Stylist = runJob(db, 'c1', 'boutique_stylist', 'req_proof_u2', T0 + 50_000, settings, physical, () => {}, 'u2');
    expect((u2Stylist.job as FashionJob).jobId).not.toBe(u1StylistJob.jobId);
    const proofsU1After = listFashionNpcProofs(db, 'u1', 'c1', T0 + 50_000);
    expect(proofsU1After).toHaveLength(1);
    expect(proofsU1After[0].jobId).toBe(u1StylistJob.jobId);
  });

  it('FASHION_SCHEMA 可重复执行且 activeFashionJob 无单返回 null', () => {
    const db = makeDb();
    expect(() => db.exec(FASHION_SCHEMA)).not.toThrow();
    expect(activeFashionJob(db, USER, 'nobody', T0)).toBeNull();
    expect(listFashionNpcProofs(db, USER, 'nobody', T0)).toEqual([]);
  });
});
