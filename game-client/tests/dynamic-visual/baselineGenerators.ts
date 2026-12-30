/**
 * 纯 Node 基线生成入口（由 tools/testing/update-baselines.mjs 用 rolldown 打包后在纯 Node 中调用，不依赖 vitest）：
 * - generateDynamicTraceFixture：重录 fixtures/doc57-trace.json（唯一记录/序列化逻辑在 ./doc57TraceFixture.ts）
 * - generatePetFixture：重录 fixtures/doc57-pets.json（唯一序列化 serializePetFixture 在 ./scenarios/doc57Pets.ts）
 * - generatePlan55GeometryGate：重算 55 号几何门禁 .json 与 .md（唯一逻辑在 ./plan55GeometryGateReport.ts）
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDynamicVisualCase } from './core/runner.js';
import type { CaseDef } from './core/types.js';
import { ALL_ASSERTIONS } from './assertions/index.js';
import { WorldTraceAdapter } from './adapters/worldTrace.js';
import { PetLabAdapter } from './adapters/pet.js';
import { DOC57_TRACES_SCENARIO, WORLD_TRACE_ROUTES } from './scenarios/doc57Traces.js';
import { buildDoc57TraceFixture, RECORDED_SLICES, diffRecorded, serializeFixture } from './doc57TraceFixture.js';
import { PET_FIXTURE_CASES, buildDoc57PetsScenario, serializePetFixture } from './scenarios/doc57Pets.js';
import { buildPlan55GeometryGateReport } from './plan55GeometryGateReport.js';
import { FakeSvgEl } from '../fakeSvg';

type Globals = Record<string, unknown>;

async function withDomStub<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as unknown as Globals;
  const hadDoc = Object.hasOwn(g, 'document'), prevDoc = g.document;
  const hadWin = Object.hasOwn(g, 'window'), prevWin = g.window;
  g.document = { documentElement: { dataset: { motion: 'on' } }, createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag) };
  g.window = { matchMedia: () => ({ matches: false }) };
  try {
    return await fn();
  } finally {
    if (hadDoc) g.document = prevDoc; else delete g.document;
    if (hadWin) g.window = prevWin; else delete g.window;
  }
}

export async function generateDynamicTraceFixture(): Promise<{ content: string; problems: string[] }> {
  return withDomStub(async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'doc57-traces-'));
    try {
      const reports = new Map<string, import('./core/runner.js').RunCaseReport>();
      for (const def of WORLD_TRACE_ROUTES) {
        for (const slice of RECORDED_SLICES) {
          const id = `doc57.trace.${def.route.id}.${slice}ms`;
          const testCase = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === id);
          if (!testCase) throw new Error(`trace fixture case missing in scenario: ${id}`);
          const tc: CaseDef = { ...testCase, parameters: { ...testCase.parameters } };
          const report = await runDynamicVisualCase(tc, new WorldTraceAdapter(), ALL_ASSERTIONS, new AbortController().signal, {
            outDir,
            stepDtMs: tc.parameters.frameSliceMs as number,
          });
          reports.set(id, report);
        }
      }
      const live = buildDoc57TraceFixture(reports);
      const content = serializeFixture(live);
      const parsed = JSON.parse(content);
      const roundTrip: string[] = [];
      diffRecorded(live, parsed, 'fixture', roundTrip);
      if (roundTrip.length) return { content, problems: [`序列化往返不一致：${roundTrip.slice(0, 3).join(' | ')}`] };

      // 与 dynamicVisualTraces.test.ts 落盘自检相同：自动层关键判定全过、合同声明事件齐全
      const problems: string[] = [];
      for (const [id, c] of Object.entries(parsed.cases) as Array<[string, { route: string; verdicts: Record<string, string>; samples: Array<{ e?: string[] }> }]>) {
        const d10 = c.verdicts['D10_SpeedSyncCheck'] ?? (c.route === 'slide' ? 'NA' : 'FAIL');
        if (d10 === 'FAIL') problems.push(`${id} D10 FAIL`);
        if (c.verdicts['D03_TrajectoryCheck'] !== 'PASS' || c.verdicts['D04_CollisionCheck'] !== 'PASS') problems.push(`${id} D03/D04 非 PASS`);
        const def = WORLD_TRACE_ROUTES.find((d) => d.route.id === c.route);
        const events = c.samples.flatMap((s) => s.e ?? []);
        for (const e of def?.events ?? []) if (!events.includes(e)) problems.push(`${id} 缺事件 ${e}`);
      }
      return { content, problems };
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
}

export async function generatePetFixture(): Promise<{ content: string; problems: string[] }> {
  return withDomStub(async () => {
    const scenario = buildDoc57PetsScenario();
    const reports: Array<{ id: string; caseHash: string; frames: Parameters<typeof serializePetFixture>[0][number]['frames'] }> = [];
    for (const id of PET_FIXTURE_CASES) {
      const testCase = scenario.cases.find((c) => c.id === id);
      if (!testCase) throw new Error(`fixture case ${id} is not in the matrix`);
      const r = await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, new AbortController().signal);
      reports.push({ id, caseHash: r.caseHash, frames: r.frames });
    }
    return { content: serializePetFixture(reports), problems: [] };
  });
}

export async function generatePlan55GeometryGate(repoRoot: string): Promise<{ content: string; extraContent: string; problems: string[] }> {
  const r = await buildPlan55GeometryGateReport(repoRoot);
  return { content: r.jsonText, extraContent: r.mdText, problems: [] };
}
