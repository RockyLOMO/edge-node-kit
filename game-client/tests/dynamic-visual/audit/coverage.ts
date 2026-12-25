/**
 * 60 号 §5 的检测器覆盖审计：把「注册了哪些检测器」和「真实场景里到底谁声明了它们」对起来，
 * 分成 已接入 / 未接入 / 显式不适用 三类，并检查每个检测器自己的单测有没有 正常样例 / 故障注入 / BLOCKED 边界。
 *
 * 为什么需要它：2026-12-15 之前 D13 / D14 / D15 在 assertions/index.ts 里注册了、也有单测，却没有任何真实场景
 * 声明它们的参数——等于「有实现、有单测、零生产消费者」。这类缺口靠人记不住，必须由一条测试钉住：
 * 任何一个检测器只要没有真实场景声明，就必须出现在 UNWIRED 清单里并写明原因和负责人，否则本测试红。
 *
 * 纯函数、零 DOM：输入是注册表 id、真实场景（ScenarioDef[]）、检测器单测源码；输出是审计行 + 问题列表。
 */
import type { ScenarioDef } from '../core/registry.js';
import type { CaseDef } from '../core/types.js';

export type CoverageStatus = 'wired' | 'unwired';

export interface DetectorCoverageRow {
  readonly id: string;
  /** 声明了这个检测器的真实 case（caseId@scenarioId） */
  readonly declaredBy: readonly string[];
  /** 显式写了不适用理由的 case（caseId@scenarioId → 理由） */
  readonly notApplicableIn: ReadonlyMap<string, string>;
  /**
   * wired = 至少一个真实 case 声明它（真的会在生产渲染上出结论）；
   * unwired = 没有任何真实 case 声明——必须在 UNWIRED 里写原因，否则审计红。
   */
  readonly status: CoverageStatus;
  /** 检测器单测里是否同时有 正常样例（PASS）/ 故障注入（FAIL）/ 缺输入（BLOCKED） */
  readonly detectorTests: { readonly pass: boolean; readonly fail: boolean; readonly blocked: boolean; readonly source: string | null };
  /** 真实场景上跑过（不是只有合成样本）的检测器：扩展矩阵 / 宠物矩阵 / trace 矩阵的单测里出现它的 id */
  readonly realRunEvidence: readonly string[];
}

export interface CoverageAudit {
  readonly rows: readonly DetectorCoverageRow[];
  readonly problems: readonly string[];
  /** 某 case 没声明、也没写不适用理由的检测器（静默未声明）：caseKey → 检测器 id 列表 */
  readonly silentOmissions: ReadonlyMap<string, readonly string[]>;
}

/** 没接的检测器必须在这里登记：id → { reason, owner }；接上之后删掉这一行，审计就会要求它 wired */
export interface UnwiredEntry {
  readonly reason: string;
  readonly owner: string;
}

const caseKeyOf = (scenarioId: string, caseId: string): string => `${caseId}@${scenarioId}`;

const naOf = (testCase: CaseDef): Record<string, string> => (testCase.parameters.notApplicable ?? {}) as Record<string, string>;

/**
 * 把检测器单测源码按「标题里点名了检测器 id 的 describe / it」切开，返回 id → 这些块的源码。
 * 两种写法都认：老文件按 `it('D01_ConnectionCheck: pass, boundary, fail, missing (BLOCKED)')` 写，
 * 新文件按 `describe('D15_SupportWindowsCheck', ...)` 分块。
 * - describe 块：从这个 describe 到下一个 describe 之前（它里面的 it 全算这个检测器的）；
 * - it 块：从这个 it 到下一个 describe / it 之前。
 */
export function splitDetectorTestBlocks(source: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const re = /(describe|it)\(\s*'([^']*)'/g;
  const heads: Array<{ kind: 'describe' | 'it'; title: string; start: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) heads.push({ kind: m[1] as 'describe' | 'it', title: m[2]!, start: m.index });
  const nextDescribeAfter = (i: number): number => {
    for (let k = i + 1; k < heads.length; k++) if (heads[k]!.kind === 'describe') return heads[k]!.start;
    return source.length;
  };
  const nextHeadAfter = (i: number): number => (i + 1 < heads.length ? heads[i + 1]!.start : source.length);
  for (let i = 0; i < heads.length; i++) {
    const ids = heads[i]!.title.match(/D\d\d_[A-Za-z]+/g);
    if (!ids) continue;
    const end = heads[i]!.kind === 'describe' ? nextDescribeAfter(i) : nextHeadAfter(i);
    for (const id of ids) blocks.set(id, `${blocks.get(id) ?? ''}\n${source.slice(heads[i]!.start, end)}`);
  }
  return blocks;
}

/** 检测器 id 的短号（D15_SupportWindowsCheck → D15）：真实跑的单测里常写短号或只 import ID 常量 */
export const shortDetectorId = (id: string): string => id.slice(0, 3);

export interface CoverageAuditInput {
  /** 注册表里的全部检测器 id（ALL_ASSERTIONS 的键） */
  readonly assertionIds: readonly string[];
  /** 真实场景（不是合成夹具） */
  readonly scenarios: readonly ScenarioDef[];
  /** 检测器单测源码：文件路径 → 内容 */
  readonly detectorTestSources: ReadonlyMap<string, string>;
  /** 在真实场景上跑过并出过结论的单测源码：文件路径 → 内容（用来证明「不是只有合成样本」） */
  readonly realRunSources: ReadonlyMap<string, string>;
  /** 明确登记为「还没接」的检测器 */
  readonly unwired: ReadonlyMap<string, UnwiredEntry>;
  /**
   * 允许「不声明也不写 notApplicable」的组合：scenarioId → 检测器 id → 理由。
   * 写进 case.parameters.notApplicable 会改 caseHash（默认矩阵的 caseHash 被既有证据绑定），所以静默未声明的口径
   * 记在这里：审计要求每一个静默未声明都能在这张表里找到理由，且表里没有已经不需要的条目。
   */
  readonly silentAllowance: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

export function auditDetectorCoverage(input: CoverageAuditInput): CoverageAudit {
  const declaredBy = new Map<string, string[]>(input.assertionIds.map((id) => [id, []]));
  const naIn = new Map<string, Map<string, string>>(input.assertionIds.map((id) => [id, new Map()]));
  const silentOmissions = new Map<string, readonly string[]>();
  const usedAllowance = new Map<string, Set<string>>();
  const problems: string[] = [];

  const blocks = new Map<string, string>();
  for (const [file, text] of input.detectorTestSources) {
    for (const [id, block] of splitDetectorTestBlocks(text)) {
      // 同一个 id 出现在多个文件里：拼起来一起看
      blocks.set(id, `${blocks.get(id) ?? ''}\n// ${file}\n${block}`);
    }
  }

  for (const scenario of input.scenarios) {
    for (const testCase of scenario.cases) {
      const key = caseKeyOf(scenario.id, testCase.id);
      const na = naOf(testCase);
      const missing: string[] = [];
      for (const id of input.assertionIds) {
        if (testCase.assertionIds.includes(id)) {
          declaredBy.get(id)!.push(key);
          continue;
        }
        const reason = na[id];
        if (typeof reason === 'string' && reason.trim().length > 0) {
          naIn.get(id)!.set(key, reason);
        } else if (id !== 'D12_VisualReviewCheck') {
          missing.push(id);
        }
      }
      if (missing.length > 0) {
        silentOmissions.set(key, missing);
        const allowed = input.silentAllowance.get(scenario.id);
        for (const id of missing) {
          const reason = allowed?.get(id);
          if (!reason || !reason.trim()) {
            problems.push(`${key}: ${id} is neither declared nor marked notApplicable, and scenario "${scenario.id}" has no silentAllowance reason for it`);
          } else {
            const set = usedAllowance.get(scenario.id) ?? new Set<string>();
            set.add(id);
            usedAllowance.set(scenario.id, set);
          }
        }
      }
    }
  }

  for (const [scenarioId, allowed] of input.silentAllowance) {
    for (const id of allowed.keys()) {
      if (!usedAllowance.get(scenarioId)?.has(id)) {
        problems.push(`silentAllowance for ${scenarioId} / ${id} is stale: no case of that scenario silently omits it any more — delete the entry`);
      }
    }
  }

  const rows: DetectorCoverageRow[] = input.assertionIds.map((id) => {
    const declared = declaredBy.get(id) ?? [];
    const block = blocks.get(id) ?? null;
    const detectorTests = {
      pass: block !== null && /toBe\('PASS'\)/.test(block),
      fail: block !== null && /toBe\('FAIL'\)/.test(block),
      blocked: block !== null && /toBe\('BLOCKED'\)/.test(block),
      source: block === null ? null : (block.split('\n')[1] ?? '').replace(/^\/\/ /, ''),
    };
    const short = shortDetectorId(id);
    const mentions = (text: string): boolean => text.includes(id) || new RegExp(`\\b${short}\\b`).test(text);
    const realRunEvidence = [...input.realRunSources].filter(([, text]) => mentions(text)).map(([file]) => file);
    return { id, declaredBy: declared, notApplicableIn: naIn.get(id) ?? new Map(), status: declared.length > 0 ? 'wired' : 'unwired', detectorTests, realRunEvidence };
  });

  for (const row of rows) {
    if (row.status === 'unwired') {
      const entry = input.unwired.get(row.id);
      if (!entry) {
        problems.push(`${row.id}: no real scenario case declares it and it is not registered in UNWIRED (declare it in a real scenario, or record why it cannot be)`);
      } else if (!entry.reason.trim() || !entry.owner.trim()) {
        problems.push(`${row.id}: UNWIRED entry needs a non-empty reason and owner`);
      }
    } else if (input.unwired.has(row.id)) {
      problems.push(`${row.id}: declared by ${row.declaredBy.length} real case(s) but still listed in UNWIRED — delete the UNWIRED entry`);
    }
    if (!row.detectorTests.pass) problems.push(`${row.id}: detector tests have no normal (PASS) sample`);
    if (!row.detectorTests.fail) problems.push(`${row.id}: detector tests have no fault-injection (FAIL) sample`);
    if (!row.detectorTests.blocked) problems.push(`${row.id}: detector tests have no missing-input (BLOCKED) boundary`);
    if (row.status === 'wired' && row.realRunEvidence.length === 0) {
      problems.push(`${row.id}: real cases declare it but no real-run test file names it — a wired detector must be seen producing a verdict on production rendering, not only on synthetic samples`);
    }
  }

  return { rows, problems, silentOmissions };
}

/** 审计表（Markdown）：STATUS / EVIDENCE 直接贴 */
export function renderCoverageAudit(audit: CoverageAudit): string {
  const lines: string[] = [];
  lines.push('| 检测器 | 状态 | 真实 case 声明数 | 显式不适用 case 数 | 单测 正常/故障/BLOCKED | 真实渲染上跑过 |');
  lines.push('|---|---|---|---|---|---|');
  for (const r of audit.rows) {
    const tests = `${r.detectorTests.pass ? '✓' : '✗'} / ${r.detectorTests.fail ? '✓' : '✗'} / ${r.detectorTests.blocked ? '✓' : '✗'}`;
    lines.push(`| ${r.id} | ${r.status === 'wired' ? '已接入' : '**未接入**'} | ${r.declaredBy.length} | ${r.notApplicableIn.size} | ${tests} | ${r.realRunEvidence.length ? r.realRunEvidence.join('<br>') : '—'} |`);
  }
  if (audit.silentOmissions.size > 0) {
    lines.push('');
    lines.push(`静默未声明（没声明也没写不适用理由）：${audit.silentOmissions.size} 个 case`);
  }
  return lines.join('\n');
}
