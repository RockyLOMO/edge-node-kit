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

const FORBIDDEN_PACKAGES = [
  { name: 'pixi.js', re: /^(?:pixi\.js|@pixi\/)/ },
  { name: 'fast-check', re: /^fast-check(?:\/|$)/ },
  { name: 'three', re: /^three(?:\/|$)/ },
  { name: 'phaser', re: /^phaser(?:\/|$)/ },
  { name: 'spine', re: /^(?:spine|@esotericsoftware\/spine)/ },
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
    for (const pkg of FORBIDDEN_PACKAGES) {
      if (pkg.re.test(specifier)) {
        issues.push(
          `${relPath}:${line} 引入未批准或测试专用依赖 '${specifier}'（命中 ${pkg.name}）。` +
            `主渲染栈为原生 DOM + 内联程序化 SVG + CSS + TypeScript，新类库须先获用户明确审批再安装。`,
        );
      }
    }
  }
  return issues;
}

describe('architecture guard: dependency boundaries', () => {
  it('only unified adapters may import gsap and canvas-confetti, and src/ bans unapproved engines or test packages', () => {
    const violations: string[] = [];
    for (const abs of listFiles(SRC_DIR)) {
      const rel = toRepoRel(abs);
      violations.push(...scanDependencyViolations(rel, readUtf8(abs)));
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('game-client/package.json must not declare removed or unapproved graphics/property-test engines', () => {
    const pkg = JSON.parse(readUtf8(join(GAME_CLIENT_DIR, 'package.json'))) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const bannedInPkg = ['pixi.js', 'fast-check', 'three', 'phaser', 'spine'];
    const found: string[] = [];
    for (const section of ['dependencies', 'devDependencies'] as const) {
      const deps = pkg[section] ?? {};
      for (const name of Object.keys(deps)) {
        if (bannedInPkg.some((b) => name === b || name.startsWith('@pixi/') || name.startsWith('@esotericsoftware/spine'))) {
          found.push(`game-client/package.json ${section}.${name}`);
        }
      }
    }
    expect(
      found,
      `检测到未批准依赖：${found.join(', ')}。回归纯 DOM/SVG 主栈后，新增图形/动画/测试类库须先向用户列明版本与代价并获审批。`,
    ).toEqual([]);
  });

  it('negative proof: scanner catches direct gsap, canvas-confetti, compact syntax, and side-effect imports while ignoring comments', () => {
    const bad = [
      "import gsap from 'gsap';",
      "const c = await import('canvas-confetti');",
      "export const x = 1;",
      "import 'pixi.js';",
      "import*as T from'three';",
      "import{fc}from'fast-check';",
      "// import gsap from 'gsap'; // comment must be ignored",
      "export const note = \"from 'gsap'\";",
    ].join('\n');
    const hits = scanDependencyViolations('game-client/src/scenes/demo/demo.ts', bad);
    expect(hits).toHaveLength(5);
    expect(hits.some((h) => h.includes('workbenchMotion.ts'))).toBe(true);
    expect(hits.some((h) => h.includes('celebration.ts'))).toBe(true);
    expect(hits.some((h) => h.includes('pixi.js'))).toBe(true);
    expect(hits.some((h) => h.includes('three'))).toBe(true);
    expect(hits.some((h) => h.includes('fast-check'))).toBe(true);
  });
});
