import { verifyManagedLeaseSync } from '../agent/resources.mjs';

// Vitest global setup and Playwright's web server both run before workers do any test work.
// Only a real, verified local heavy lease (owner identity, fresh heartbeat, protected CPU group) passes;
// setting XIAOWANG_HEAVY_LEASE to an arbitrary string is never sufficient.
export default function requireTestQueue() {
  const token = process.env.XIAOWANG_HEAVY_LEASE;
  if (!token) {
    throw new Error('Test CPU queue required. Use npm test or npm run test:e2e from the project package.');
  }
  try {
    verifyManagedLeaseSync(token, { fresh: true });
  } catch (cause) {
    const error = new Error(`Test CPU queue lease invalid (STALE_LEASE): ${cause?.message ?? 'lease verification failed'}`);
    error.code = 'STALE_LEASE';
    error.cause = cause;
    throw error;
  }
}
