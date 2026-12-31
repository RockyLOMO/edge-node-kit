import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GAME_CLIENT_DIR,
  extractModuleSpecifiers,
  listFiles,
  readUtf8,
  toRepoRel,
} from './_scan';

const SRC_DIR = join(GAME_CLIENT_DIR, 'src');

const GSAP_ADAPTER = 'game-client/src/ui/motion/workbenchMotion.ts';
const CONFETTI_ADAPTER = 'game-client/src/ui/motion/celebration.ts';

const FORBIDDEN_IN_SRC_PACKAGES = [
  { name: 'vitest', re: /^vitest(?:\/|$)/ },
  { name: '@playwright/test', re: /^@playwright\/test(?:\/|$)/ },
] as const;

function scanDependencyViolations(relPath: string, source: string): string[] {
  const issues: string[] = [];
  for (const { specifier, line } of extractModuleSpecifiers(source)) {
    if (/^gsap(?:\/|$)/.test(specifier) && relPath !== GSAP_ADAPTER) {
      issues.push(
        `${relPath}:${line} 直接引入 '${specifier}'。` +
          `反馈动效必须经 ${GSAP_ADAPTER} 统一适配器接入，严禁业务/场景直接 import gsap 或用其驱动步态/位移/镜头。`,
      );
    }
    if (/^canvas-confetti(?:\/|$)/.test(specifier) && relPath !== CONFETTI_ADAPTER) {
      issues.push(
        `${relPath}:${line} 直接引入 '${specifier}'。` +
          `撒花庆祝必须经 ${CONFETTI_ADAPTER}（triggerCelebration / createKitchenCelebration）接入，禁止绕过统一适配器。`,
      );
    }
    for (const pkg of FORBIDDEN_IN_SRC_PACKAGES) {
      if (pkg.re.test(specifier)) {
        issues.push(
          `${relPath}:${line} 生产源码引入测试运行器依赖 '${specifier}'（命中 ${pkg.name}）。` +
            `测试代码请放到 tests/ 目录，勿混入生产 src/。`,
        );
      }
    }
  }
  return issues;
}

describe('architecture guard: dependency boundaries', () => {
  it('only unified adapters may import gsap and canvas-confetti, and production src/ bans test-runner packages', () => {
    const violations: string[] = [];
    for (const abs of listFiles(SRC_DIR)) {
      const rel = toRepoRel(abs);
      violations.push(...scanDependencyViolations(rel, readUtf8(abs)));
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('approved third-party graphics/animation libraries are not blanket-banned by static scan (governed by user approval)', () => {
    const allowed = [
      "import { Application } from 'pixi.js';",
      "import * as THREE from 'three';",
    ].join('\n');
    expect(scanDependencyViolations('game-client/src/scenes/demo/demo.ts', allowed)).toEqual([]);
  });

  it('negative proof: scanner catches direct gsap, canvas-confetti, compact syntax, and test imports while ignoring comments', () => {
    const bad = [
      "import gsap from 'gsap';",
      "const c = await import('canvas-confetti');",
      "export const x = 1;",
      "import 'vitest';",
      "import*as T from'vitest';",
      "import{test}from'@playwright/test';",
      "// import gsap from 'gsap'; // comment must be ignored",
      "export const note = \"from 'gsap'\";",
    ].join('\n');
    const hits = scanDependencyViolations('game-client/src/scenes/demo/demo.ts', bad);
    expect(hits).toHaveLength(5);
    expect(hits.some((h) => h.includes('workbenchMotion.ts'))).toBe(true);
    expect(hits.some((h) => h.includes('celebration.ts'))).toBe(true);
    expect(hits.some((h) => h.includes('vitest'))).toBe(true);
    expect(hits.some((h) => h.includes('@playwright/test'))).toBe(true);
  });
});
