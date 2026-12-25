import { retryParts, reusedParts } from './aggregate.mjs';
import { retryMismatch } from './evidence.mjs';
import { findReuseSources, inputDigests, planReuse } from './reuse.mjs';

/** Reuse selected E2E inputs and whole successful non-build phases from an interrupted equivalent plan. */
export function planVerificationReuse({ root, plan, context, directory }) {
  const e2e = plan.viewports?.length ? planReuse({ root, plan, context, directory }) : null;
  const work = e2e?.work ?? plan;
  const phases = work.tests.filter(phase => phase.kind !== 'e2e' && phase.kind !== 'build');
  if (!phases.length) return e2e;
  const reusable = new Set(phases.map(phase => phase.id));
  const entries = [];
  const parts = [];
  const sources = [];
  for (const { report } of findReuseSources(plan, context, directory, { root })) {
    if (!['failed', 'blocked', 'cancelled'].includes(report.status) || !report.finishedAt || retryMismatch(plan, context, report)) continue;
    const selection = retryParts({ ...plan, tests: phases }, report);
    const incomplete = new Set(selection.again.map(phase => phase.id));
    const picked = selection.reused.filter(entry => {
      if (!reusable.has(entry.id) || incomplete.has(entry.id)) return false;
      const phase = report.phases.find(item => item.id === entry.id);
      return phase?.status === 'passed' && !phase.unexpectedSkips;
    }).slice(0, work.tests.length - entries.length - 1);
    if (!picked.length) continue;
    for (const entry of picked) reusable.delete(entry.id);
    entries.push(...picked);
    parts.push(...reusedParts(report, picked));
    sources.push({ runId: report.runId, status: report.status, phases: picked.map(entry => entry.id), files: 0, shards: 0 });
    if (!reusable.size || entries.length === work.tests.length - 1) break;
  }
  if (!entries.length) return e2e;
  const inherited = new Set(entries.map(entry => entry.id));
  return {
    inputs: e2e?.inputs ?? inputDigests(root, plan),
    entries: [...(e2e?.entries ?? []), ...entries],
    parts: [...(e2e?.parts ?? []), ...parts],
    work: { ...work, tests: work.tests.filter(phase => !inherited.has(phase.id)) },
    summary: { files: 0, shards: 0, ...e2e?.summary, phases: entries.map(entry => entry.id), sources: [...(e2e?.summary.sources ?? []), ...sources] },
  };
}
