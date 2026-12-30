import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GAME_CLIENT_DIR,
  lineNumberAt,
  linePreview,
  listFiles,
  readUtf8,
  stripSource,
  toRepoRel,
} from './_scan';

const E2E_DIR = join(GAME_CLIENT_DIR, 'tests', 'e2e');
const FROZEN_E2E_SPECS = /(?:^|\/)(?:20-pc-stage|22-ui-polish|25-room-clock-controls)\.spec\.ts$/;
const WAIT_FOR_TIMEOUT_RE = /\.\s*waitForTimeout\s*\(/g;

function scanWaitForTimeout(relPath: string, source: string): string[] {
  const clean = stripSource(source, { stripStrings: true });
  const issues: string[] = [];
  for (const m of clean.matchAll(WAIT_FOR_TIMEOUT_RE)) {
    const line = lineNumberAt(source, m.index ?? 0);
    issues.push(
      `${relPath}:${line} 禁止在现行 E2E 中盲睡 waitForTimeout()（${linePreview(source, line)}）。` +
        `请改用 Playwright 原生断言（expect.poll / toBeVisible / toContainText / waitForFunction）、` +
        `waitForSceneCameraSettled，或 helpers.ts 中的 waitAnimationFrames / expectInvariant。`,
    );
  }
  return issues;
}

describe('architecture guard: E2E wait hygiene', () => {
  it('active E2E specs and helpers never call page.waitForTimeout()', () => {
    const violations: string[] = [];
    for (const abs of listFiles(E2E_DIR, ['.ts', '.mts'])) {
      const rel = toRepoRel(abs);
      if (FROZEN_E2E_SPECS.test(rel)) continue;
      violations.push(...scanWaitForTimeout(rel, readUtf8(abs)));
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('negative proof: scanner catches waitForTimeout() calls while ignoring comments and strings', () => {
    const sample = [
      '// 替代固定 page.waitForTimeout(300)',
      'const msg = "do not call page.waitForTimeout(100)";',
      'await page.waitForTimeout(500);',
    ].join('\n');
    const hits = scanWaitForTimeout('game-client/tests/e2e/home/demo.spec.ts', sample);
    expect(hits).toHaveLength(1);
  });
});
