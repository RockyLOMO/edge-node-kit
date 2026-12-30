import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GAME_CLIENT_DIR,
  extractModuleSpecifiers,
  lineNumberAt,
  linePreview,
  listFiles,
  readUtf8,
  stripSource,
  toRepoRel,
} from './_scan';

const CORE_DIR = join(GAME_CLIENT_DIR, 'src', 'core');
const PUBLIC_FOUNDATION_DIRS = [
  join(GAME_CLIENT_DIR, 'src', 'core', 'scene'),
  join(GAME_CLIENT_DIR, 'src', 'core', 'interaction'),
  join(GAME_CLIENT_DIR, 'src', 'ui', 'scene'),
  join(GAME_CLIENT_DIR, 'src', 'ui', 'interaction'),
];

const CORE_FORBIDDEN_LAYERS = ['ui', 'scenes', 'activities', 'renderers', 'storage', 'auth'] as const;
const CORE_FORBIDDEN_GLOBALS_RE =
  /\b(document|localStorage|sessionStorage|indexedDB|requestAnimationFrame|cancelAnimationFrame)\b/g;
const GLOBAL_HOST_PREFIX_RE = /(?:window|globalThis|self)\s*\.\s*$/;
const SCENE_HARDCODE_RE = /\bsceneId\s*[!=]==\s*['"][^'"]+['"]/g;

function resolveRelativeTarget(fromAbs: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  return toRepoRel(resolve(dirname(fromAbs), specifier));
}

function scanCoreIsolation(absPath: string, source: string): string[] {
  const rel = toRepoRel(absPath);
  const issues: string[] = [];

  for (const { specifier, line } of extractModuleSpecifiers(source)) {
    const resolved = resolveRelativeTarget(absPath, specifier);
    if (!resolved) continue;
    for (const layer of CORE_FORBIDDEN_LAYERS) {
      if (resolved.startsWith(`game-client/src/${layer}/`) || resolved === `game-client/src/${layer}`) {
        issues.push(
          `${rel}:${line} 禁止 core 层向上依赖 '${specifier}'（指向 ${layer}/）。` +
            `规则核心 src/core/ 必须保持纯逻辑，视图/渲染细节由上层通过参数、接口或快照注入。`,
        );
      }
    }
  }

  const clean = stripSource(source, { stripStrings: true });
  for (const m of clean.matchAll(CORE_FORBIDDEN_GLOBALS_RE)) {
    const idx = m.index ?? 0;
    const prev = idx > 0 ? clean[idx - 1] : '';
    const next = clean[idx + m[0].length] ?? '';
    const prefix = clean.slice(Math.max(0, idx - 24), idx);
    if ((prev === '.' && !GLOBAL_HOST_PREFIX_RE.test(prefix)) || next === ':') continue;
    const line = lineNumberAt(source, idx);
    issues.push(
      `${rel}:${line} core 层禁止直接访问浏览器全局 '${m[1]}'（${linePreview(source, line)}）。` +
        `请将 DOM/存储/帧循环留在 src/ui/ 或 src/storage/，核心层仅处理纯数据与规则。`,
    );
  }
  return issues;
}

function scanPublicFoundation(absPath: string, source: string): string[] {
  const rel = toRepoRel(absPath);
  const issues: string[] = [];

  for (const { specifier, line } of extractModuleSpecifiers(source)) {
    const resolved = resolveRelativeTarget(absPath, specifier);
    if (!resolved) continue;
    if (resolved.startsWith('game-client/src/scenes/') || resolved.startsWith('game-client/src/activities/')) {
      issues.push(
        `${rel}:${line} 场景公共底层禁止反向导入业务模块 '${specifier}'。` +
          `请将差异抽象为配置项、策略接口或回调，由 scenes/ 或 activities/ 注入公共底层。`,
      );
    }
  }

  const code = stripSource(source, { stripStrings: false });
  for (const m of code.matchAll(SCENE_HARDCODE_RE)) {
    const line = lineNumberAt(source, m.index ?? 0);
    issues.push(
      `${rel}:${line} 场景公共底层禁止硬编码场景特判 '${m[0]}'（${linePreview(source, line)}）。` +
        `请由调用方传入布尔开关、场景能力配置或策略，不要在公共层按场景名分支。`,
    );
  }
  return issues;
}

describe('architecture guard: layer isolation and public foundations', () => {
  it('tsconfig.core.json omits DOM lib and typechecks src/core/ with zero errors', () => {
    const cfgPath = join(GAME_CLIENT_DIR, 'tsconfig.core.json');
    const cfg = JSON.parse(readUtf8(cfgPath)) as { compilerOptions?: { lib?: string[] } };
    const libs = cfg.compilerOptions?.lib ?? [];
    expect(
      libs.some((entry) => /^dom/i.test(entry)),
      'game-client/tsconfig.core.json 禁止包含 DOM lib，否则 core 层 DOM 隔离门禁失效。',
    ).toBe(false);

    const tscBin = join(GAME_CLIENT_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
    const res = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', cfgPath], {
      cwd: GAME_CLIENT_DIR,
      encoding: 'utf8',
    });
    expect(
      res.status,
      `src/core/ 必须在不引入 DOM lib 的前提下通过类型检查：\n${res.stdout ?? ''}${res.stderr ?? ''}`,
    ).toBe(0);
  });

  it('src/core/ never imports ui/, scenes/, activities/, renderers/ or references DOM/storage globals', () => {
    const violations: string[] = [];
    for (const abs of listFiles(CORE_DIR)) {
      violations.push(...scanCoreIsolation(abs, readUtf8(abs)));
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('public scene foundations never import scenes/activities or hardcode sceneId branches', () => {
    const violations: string[] = [];
    for (const dir of PUBLIC_FOUNDATION_DIRS) {
      for (const abs of listFiles(dir)) {
        violations.push(...scanPublicFoundation(abs, readUtf8(abs)));
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('negative proof: scanners catch upward imports, compact imports, globalThis.document, and hardcoded sceneId', () => {
    const coreBad = [
      "import{h}from'../ui/dom';",
      "import { repo } from '../storage/repository';",
      'const el = document.querySelector("#app");',
      'const s = globalThis.localStorage.getItem("k");',
      '// document.body in comment is ignored',
      'const msg = "localStorage in string is ignored";',
    ].join('\n');
    const coreHits = scanCoreIsolation(join(CORE_DIR, 'demo.ts'), coreBad);
    expect(coreHits).toHaveLength(4);

    const pubBad = [
      "import { openBank } from '../../../scenes/bank/bank';",
      "if (sceneId === 'supermarket') return;",
      "// if (sceneId === 'bank') ignored",
    ].join('\n');
    const pubHits = scanPublicFoundation(join(GAME_CLIENT_DIR, 'src', 'ui', 'scene', 'demo.ts'), pubBad);
    expect(pubHits).toHaveLength(2);
  });
});
