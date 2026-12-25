export type BrowserPolicyMode = 'system' | 'bundled';
export type BrowserLaunchMode = 'headless' | 'headed';

export interface BrowserPolicy {
  mode: BrowserPolicyMode;
  channel: 'chrome' | undefined;
  canonicalChannel: 'bundled' | 'chrome';
  requested: string;
  source: 'default' | 'env';
}

export interface BrowserPolicyEnv {
  E2E_CHANNEL?: string;
}

export const BUNDLED_CHANNEL: 'bundled';
export const DEFAULT_CHANNEL: 'chrome';
export const PLAYWRIGHT_PACKAGES: readonly string[];
export const BUNDLED_BINARY_NAMES: readonly string[];
export const BROWSER_IDENTITY_SCHEMA_VERSION: number;

export class BrowserPolicyError extends Error {
  code: string;
}

export function resolveBrowserPolicy(env?: Record<string, string | undefined>): BrowserPolicy;
export function resolveChannel(env?: Record<string, string | undefined>): string | undefined;
export function normalizeLaunchMode(value?: string): BrowserLaunchMode;
export function launchOptionsFor(env?: Record<string, string | undefined>, options?: { headless?: boolean } & Record<string, unknown>): Record<string, unknown>;
export function bundledBinaryName(launchMode?: string): string;
export function binaryKindFor(policy: BrowserPolicy, launchMode?: string): string;

export interface BrowserBinaryMeta {
  name: string;
  revision: string | null;
  browserVersion: string | null;
  title: string | null;
}

export interface PlaywrightLockInfo {
  root: string;
  lockPath: string;
  lockPresent: boolean;
  locked: Record<string, string | null>;
  installed: Record<string, string | null>;
  paths: Record<string, string | null>;
  aligned: boolean;
  matchesLock: boolean;
  browsersPath: string | null;
  browsersPresent: boolean;
  binaries: Record<'chromium' | 'chromium-headless-shell', BrowserBinaryMeta | null>;
  problems: string[];
}

export interface BrowserIdentity {
  schemaVersion: number;
  channel: string;
  mode: string;
  policySource?: string;
  requestedChannel?: string | null;
  launchMode: string;
  kind: string | null;
  expectedKind: string | null;
  present: boolean;
  complete: boolean;
  fullPresent: boolean;
  executable: string | null;
  executableFingerprint?: string | null;
  version: string | null;
  major: string | null;
  expectedVersion: string | null;
  revision: string | null;
  expectedRevision: string | null;
  binaries?: Record<string, unknown> | null;
  policyError?: string;
  problems?: string[];
}

export function readPlaywrightLock(root: string): PlaywrightLockInfo;
export function executableVersion(executable: string | null): string | null;
export function binaryRevisionFromPath(executable: string | null): string | null;
export function defaultExecutableResolver(root: string): (name: string) => { executable: string | null; revision: string | null; browserVersion: string | null } | null;
export function probeBrowserIdentity(root: string, options?: {
  env?: Record<string, string | undefined>;
  launchMode?: string;
  versionReader?: (executable: string | null) => string | null;
  lock?: PlaywrightLockInfo;
  resolveExecutable?: (name: string) => { executable: string | null; revision: string | null; browserVersion: string | null } | null;
}): BrowserIdentity;
export function browserIdentityProblems(identity: BrowserIdentity | null, options?: { requireComplete?: boolean; expectedLaunchMode?: string }): string[];
export function browserIdentityClass(identity: BrowserIdentity | null): unknown[] | null;
export function inspectBrowserPolicy(root: string, options?: { env?: Record<string, string | undefined> }): {
  lock: PlaywrightLockInfo;
  identity: BrowserIdentity;
  problems: string[];
};
