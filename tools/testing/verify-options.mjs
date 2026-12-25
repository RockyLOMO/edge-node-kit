import { parseOnlyDomains } from './registry.mjs';

/** Authorize an explicitly selected repository-wide run before starting any work. */
export function validateVerificationOptions({ level, scopes = [], only = [], coverage, allowFull = false, dryRun = false }) {
  parseOnlyDomains(only);
  if (coverage !== undefined && coverage !== 'focused' && coverage !== 'domain') {
    throw new Error('--coverage must be focused or domain');
  }
  const full = Number(String(level).replace(/^T/i, '')) === 4 || scopes.includes('all');
  if (full && !dryRun && !allowFull) {
    throw new Error('Full verification requires user authorization and --allow-full');
  }
}

export { normalizeVerifyRequest, SCHEDULER_ERRORS, SchedulerPolicyError } from './scheduler-policy.mjs';

/** A Full plan has its own coverage regardless of the normal selection mode. */
export function verificationCoverage(plan) {
  return plan.level === 'T4' ? 'full' : plan.coverage ?? 'focused';
}

export function verificationPlanLabel(plan) {
  // --only 的计划写明只验证了哪几个域：受影响的域可能多得多，不能让人把这份计划读成整份专项
  const scope = plan.only?.length ? ['only ' + plan.only.join(', ')] : plan.domains.length ? plan.domains : plan.tests.map(({ id }) => id);
  return [plan.level, verificationCoverage(plan), scope.join(', ') || 'no changes'].join(' · ');
}
