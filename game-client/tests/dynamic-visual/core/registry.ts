import { createHash } from 'node:crypto';
import { ALL_ASSERTIONS, ASSERTION_PROBES } from '../assertions/index.js';
import {
  buildDependencyIndex,
  expandCases as expandCasesFromIndex,
  normalizePath as normalizePathInPlanner,
  resolveAffectedCases as resolveAffectedCasesInIndex,
  validateCoverage as validateCoverageOf,
  type AffectedCasesResult,
  type CaseFilter,
  type ChangeEntry,
  type CoverageResult,
  type DependencyIndex,
} from './planner.js';
import {
  PROTOCOL_VERSION,
  VALID_SPACES,
  VISUAL_REVIEW_ASSERTION_ID,
  type AssertionFn,
  type CaseDef,
  type ScenarioAdapter,
  type Space,
  type Timeline,
} from './types.js';

export type { AffectedCasesResult, CoverageResult, DependencyIndex, CaseFilter, ChangeEntry };

export interface ScenarioDef {
  id: string;
  domain: string;
  dependencies: readonly string[];
  cases: readonly CaseDef[];
}

export interface CaseKeyResult {
  caseKey: string;
  caseHash: string;
}

/** 连续循环的最少完整周期数（60 号 §4） */
export const MIN_CONTINUOUS_CYCLES = 3;
/** 非循环时间轴的最少采样数（60 号 §4） */
export const MIN_NON_CYCLE_FRAMES = 16;

export type SampleMode = 'fixed-phase' | 'continuous';

/**
 * 按 Timeline 的声明和 adapter 的能力决定采样模式。
 * 不传 sampleMode 时：cycle 且有 seek → 固定相位；其余 → 连续（只有 step 的 cycle 不再悄悄退化成定步长循环而丢掉接缝帧）。
 * 登记时和运行时用同一个函数，登记通过的 case 运行时一定采得起来。
 */
export function resolveSampleMode(
  timeline: Timeline,
  adapter: Pick<ScenarioAdapter, 'seek' | 'step'>,
): { mode: SampleMode } | { error: string } {
  const canSeek = typeof adapter.seek === 'function';
  const canStep = typeof adapter.step === 'function';
  let mode: SampleMode;
  if (timeline.sampleMode === 'fixed-phase' || timeline.sampleMode === 'continuous') {
    mode = timeline.sampleMode;
  } else {
    mode = timeline.kind === 'cycle' && canSeek ? 'fixed-phase' : 'continuous';
  }
  if (!canSeek && !canStep) {
    return { error: `Adapter has neither seek() nor step(): nothing can be sampled` };
  }
  if (mode === 'fixed-phase' && !canSeek) {
    return { error: `Adapter has no seek(): fixed-phase sampling is impossible` };
  }
  if (mode === 'continuous' && !canStep) {
    return { error: `Adapter has no step(): continuous sampling is impossible` };
  }
  return { mode };
}

/** 这一条断言需要的探针 id（没登记需求的 = 自定义断言，不设探针要求） */
export function requiredProbes(assertionId: string): readonly string[] {
  return ASSERTION_PROBES.get(assertionId) ?? [];
}

function isValidSpace(space: unknown): space is Space {
  return typeof space === 'string' && (VALID_SPACES as readonly string[]).includes(space);
}

/**
 * Deterministic canonical JSON serialization with sorted object keys.
 * Rejects NaN and Infinity to guarantee stable, collision-free CaseKeys.
 */
export function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid non-finite number in canonical serialization: ${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeValue(v)}`).join(',')}}`;
  }
  throw new Error(`Unsupported value type in canonical serialization: ${typeof value}`);
}

/**
 * CaseKey = 协议版本 + 主体 / 几何 / 配置 + 动作 + 视角 + 时间策略（含采样模式、帧率、慢放倍率）+ seed + 依赖 + 断言 + 参数
 * 的稳定规范化序列化，再取 SHA-256。未声明的字段记 null（不偷偷补默认值：key 编码的是定义，不是推断）。
 */
export function computeCaseKey(testCase: CaseDef): CaseKeyResult {
  if (!Number.isFinite(testCase.seed)) {
    throw new Error(`Case "${testCase.id}" has non-finite seed`);
  }
  if (!Number.isFinite(testCase.view.zoom) || testCase.view.zoom <= 0) {
    throw new Error(`Case "${testCase.id}" has invalid view.zoom`);
  }
  if (testCase.view.crop && !isValidSpace(testCase.view.crop.space)) {
    throw new Error(`Case "${testCase.id}" has invalid crop space "${String(testCase.view.crop.space)}"`);
  }

  const payload = {
    protocolVersion: PROTOCOL_VERSION,
    subject: {
      kind: testCase.subject.kind,
      id: testCase.subject.id,
      profile: testCase.subject.profile ?? null,
      geometryKey: testCase.subject.geometryKey,
      tags: testCase.subject.tags ?? [],
    },
    actionId: testCase.actionId,
    view: {
      id: testCase.view.id,
      facing: testCase.view.facing ?? null,
      rotationDeg: testCase.view.rotationDeg ?? null,
      zoom: testCase.view.zoom,
      sceneId: testCase.view.sceneId ?? null,
      crop: testCase.view.crop ?? null,
      dpr: testCase.view.dpr ?? null,
    },
    timeline: {
      kind: testCase.timeline.kind,
      phases: testCase.timeline.phases ?? null,
      cycles: testCase.timeline.cycles ?? null,
      durationMs: testCase.timeline.durationMs ?? null,
      events: testCase.timeline.events ?? [],
      minFrames: testCase.timeline.minFrames,
      seamCheck: testCase.timeline.seamCheck ?? true,
      sampleMode: testCase.timeline.sampleMode ?? null,
      frameRate: testCase.timeline.frameRate ?? null,
      speeds: testCase.timeline.speeds ?? null,
    },
    seed: testCase.seed,
    adapterId: testCase.adapterId,
    dependencies: [...testCase.dependencies],
    assertionIds: [...testCase.assertionIds],
    parameters: testCase.parameters,
  };

  const caseKey = canonicalizeValue(payload);
  const caseHash = createHash('sha256').update(caseKey).digest('hex');
  return { caseKey, caseHash };
}

/** 一条 case 在登记时要满足的全部规则；返回第一条不满足的理由，null = 合法 */
export function validateCase(c: CaseDef, adapter: ScenarioAdapter, assertionIds: ReadonlySet<string>): string | null {
  if (!c.id) return `Case id is empty`;
  if (!Number.isInteger(c.timeline.minFrames) || c.timeline.minFrames < 1) {
    return `Case "${c.id}" has invalid timeline.minFrames ${String(c.timeline.minFrames)}`;
  }
  if (!adapter.capabilities.supportedKinds.includes(c.subject.kind)) {
    return `Case "${c.id}" uses unsupported subject kind "${c.subject.kind}" for adapter "${adapter.id}"`;
  }
  if (!adapter.capabilities.supportedActions.includes(c.actionId)) {
    return `Case "${c.id}" uses unsupported action "${c.actionId}" for adapter "${adapter.id}"`;
  }
  if (!adapter.capabilities.supportedTimelines.includes(c.timeline.kind)) {
    return `Case "${c.id}" uses unsupported timeline "${c.timeline.kind}" for adapter "${adapter.id}"`;
  }
  if (c.view.facing) {
    const facings = adapter.capabilities.supportedFacings ?? [];
    if (facings.length === 0) {
      return `Case "${c.id}" requires facing "${c.view.facing}" but adapter "${adapter.id}" declares no supportedFacings`;
    }
    if (!facings.includes(c.view.facing)) {
      return `Case "${c.id}" uses unsupported facing "${c.view.facing}" for adapter "${adapter.id}"`;
    }
  }
  // 采样参数先于能力核对：数字本身不合法（帧率、周期数、采样数）是定义错误，和 adapter 能不能采无关
  if (c.timeline.sampleMode === 'continuous' || c.timeline.sampleMode === undefined) {
    if (c.timeline.frameRate !== undefined && c.timeline.frameRate !== 60 && c.timeline.frameRate !== 30) {
      return `Case "${c.id}" has invalid timeline.frameRate ${String(c.timeline.frameRate)} (60 or 30)`;
    }
    if (c.timeline.kind === 'cycle') {
      if (c.timeline.cycles !== undefined && (!Number.isInteger(c.timeline.cycles) || c.timeline.cycles < MIN_CONTINUOUS_CYCLES)) {
        return `Case "${c.id}" asks for ${String(c.timeline.cycles)} cycles; at least ${MIN_CONTINUOUS_CYCLES} complete cycles are required`;
      }
    } else if (c.timeline.minFrames < MIN_NON_CYCLE_FRAMES) {
      return `Case "${c.id}" samples a ${c.timeline.kind} timeline with minFrames ${c.timeline.minFrames}; at least ${MIN_NON_CYCLE_FRAMES} continuous samples are required`;
    }
  } else if (c.timeline.phases !== undefined && (!Number.isInteger(c.timeline.phases) || c.timeline.phases < 1)) {
    return `Case "${c.id}" has invalid timeline.phases ${String(c.timeline.phases)}`;
  }
  const mode = resolveSampleMode(c.timeline, adapter);
  if ('error' in mode) return `Case "${c.id}" cannot be sampled: ${mode.error}`;
  if (mode.mode === 'fixed-phase' && c.timeline.cycles !== undefined) {
    return `Case "${c.id}" sets Timeline.cycles=${String(c.timeline.cycles)} but would be sampled in fixed phase (the adapter seeks); declare sampleMode: 'continuous' to record real cycles`;
  }
  if (c.assertionIds.length === 0) {
    return `Case "${c.id}" declares no assertions`;
  }
  for (const assertionId of c.assertionIds) {
    if (!assertionIds.has(assertionId)) {
      return `Case "${c.id}" references unknown assertion "${assertionId}"`;
    }
    for (const probe of requiredProbes(assertionId)) {
      if (!adapter.capabilities.probes.includes(probe)) {
        return `Case "${c.id}" needs assertion "${assertionId}" but adapter "${adapter.id}" does not declare probe "${probe}"`;
      }
    }
  }
  // 视觉 case（循环或连续采样）必须有 D12：没有它，自动层过了也不可能签收
  if ((c.timeline.kind === 'cycle' || mode.mode === 'continuous') && !c.assertionIds.includes(VISUAL_REVIEW_ASSERTION_ID)) {
    return `Case "${c.id}" is a visual case (${c.timeline.kind}/${mode.mode}) and must require "${VISUAL_REVIEW_ASSERTION_ID}"`;
  }
  return null;
}

export class DynamicVisualRegistry {
  private readonly adapters = new Map<string, ScenarioAdapter>();
  private readonly scenarios = new Map<string, ScenarioDef>();
  private readonly caseIds = new Set<string>();
  private readonly hashToKey = new Map<string, string>();
  private readonly assertionIds: ReadonlySet<string>;
  private indexCache: DependencyIndex | undefined;

  constructor(assertions: ReadonlyMap<string, AssertionFn> | Record<string, AssertionFn> = ALL_ASSERTIONS) {
    this.assertionIds = new Set(
      assertions instanceof Map ? assertions.keys() : Object.keys(assertions as Record<string, AssertionFn>),
    );
  }

  registerAdapter(adapter: ScenarioAdapter): void {
    if (!adapter.id || this.adapters.has(adapter.id)) {
      throw new Error(`Duplicate or empty adapter id: "${adapter.id}"`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  getAdapter(id: string): ScenarioAdapter | undefined {
    return this.adapters.get(id);
  }

  get scenariosRegistered(): readonly ScenarioDef[] {
    return [...this.scenarios.values()];
  }

  /**
   * 登记一个场景：拒绝未知 adapter、不支持的主体 / 动作 / 朝向 / 时间轴 / 采样模式、adapter 探针喂不到的断言、
   * 没有视觉审阅断言的视觉 case、重复 id、NaN / Infinity，以及 SHA-256 碰撞。任何一条不满足整份场景都不进登记表。
   */
  registerScenario(scenario: ScenarioDef): void {
    if (!scenario.id || this.scenarios.has(scenario.id)) {
      throw new Error(`Duplicate or empty scenario id: "${scenario.id}"`);
    }
    const stagedIds: string[] = [];
    const stagedKeys: Array<[string, string]> = [];
    for (const c of scenario.cases) {
      if (!c.id || this.caseIds.has(c.id) || stagedIds.includes(c.id)) {
        throw new Error(`Duplicate or empty case id: "${c.id}"`);
      }
      const adapter = this.adapters.get(c.adapterId);
      if (!adapter) {
        throw new Error(`Case "${c.id}" references unregistered adapter "${c.adapterId}"`);
      }
      const problem = validateCase(c, adapter, this.assertionIds);
      if (problem) throw new Error(problem);
      const { caseKey, caseHash } = computeCaseKey(c);
      const existingKey = this.hashToKey.get(caseHash);
      if (existingKey && existingKey !== caseKey) {
        throw new Error(`CaseKey SHA-256 collision detected for hash "${caseHash}"`);
      }
      stagedIds.push(c.id);
      stagedKeys.push([caseHash, caseKey]);
    }
    for (const id of stagedIds) this.caseIds.add(id);
    for (const [hash, key] of stagedKeys) this.hashToKey.set(hash, key);
    this.scenarios.set(scenario.id, scenario);
    this.indexCache = undefined;
  }

  /** 登记顺序展开的依赖索引（登记后缓存；所有选择都基于它） */
  index(): DependencyIndex {
    this.indexCache ??= buildDependencyIndex(this.scenarios.values());
    return this.indexCache;
  }

  expandCases(filter?: CaseFilter): readonly CaseDef[] {
    return expandCasesFromIndex(this.index(), filter);
  }

  resolveAffectedCases(changedPaths: readonly ChangeEntry[]): AffectedCasesResult {
    return resolveAffectedCasesInIndex(changedPaths, this.index());
  }

  validateCoverage(required: readonly (CaseDef | string)[], selected: readonly (CaseDef | string)[]): CoverageResult {
    return validateCoverageOf(required, selected);
  }
}

export { normalizePathInPlanner as normalizePath };
