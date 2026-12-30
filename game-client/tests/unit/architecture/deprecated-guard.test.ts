import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GAME_CLIENT_DIR,
  REPO_ROOT,
  lineNumberAt,
  linePreview,
  listFiles,
  readUtf8,
  stripSource,
  toRepoRel,
} from './_scan';

const SCAN_DIRS = [
  join(GAME_CLIENT_DIR, 'src'),
  join(REPO_ROOT, 'game-server', 'src'),
  join(REPO_ROOT, 'shared'),
];

const RULES = [
  {
    id: 'chineseNarration',
    re: /\bchineseNarration\b/g,
    hint: '已删除的旧字段 chineseNarration 不得重新出现在生产源码中（旧存档与兼容总则：不保留双轨兼容）。',
  },
  {
    id: 'old-brand-zh',
    re: /梦幻小镇/g,
    hint: '品牌统一红线：现行代码与文案必须使用「星语小镇 / Starry Town」，不得使用旧名「梦幻小镇」。',
  },
  {
    id: 'old-brand-en',
    re: /dreamhouse/gi,
    hint: '品牌统一红线：现行代码与配置不得使用旧名 dreamhouse，请统一为星语小镇 / Starry Town。',
  },
  {
    id: 'piper-cpu',
    re: /PIPER_ONNX_PROVIDER\s*=\s*cpu|PIPER_ONNX_ALLOW_CPU_ONCE/g,
    hint: '禁止在源码中硬编码 Piper CPU 模式；语音生成须走 GPU 并遵循 game-asset-pipeline/references/voice-ops.md。',
  },
] as const;

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '));
}

function scanDeprecated(relPath: string, source: string, stripCommentsOnly = false): string[] {
  const target = !stripCommentsOnly
    ? source
    : relPath.endsWith('.css')
      ? stripCssComments(source)
      : stripSource(source, { stripStrings: false });
  const issues: string[] = [];
  for (const rule of RULES) {
    for (const m of target.matchAll(rule.re)) {
      const line = lineNumberAt(source, m.index ?? 0);
      issues.push(`${relPath}:${line} 命中已废弃标记 [${rule.id}]（${linePreview(source, line)}）。${rule.hint}`);
    }
  }
  return issues;
}

describe('architecture guard: deprecated identifiers and brand unity', () => {
  it('active production source and game-client/package.json contain zero deprecated fields or old brand names', () => {
    const violations: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const abs of listFiles(dir, ['.ts', '.mts', '.mjs', '.js', '.css'])) {
        violations.push(...scanDeprecated(toRepoRel(abs), readUtf8(abs), true));
      }
    }
    const pkgPath = join(GAME_CLIENT_DIR, 'package.json');
    violations.push(...scanDeprecated(toRepoRel(pkgPath), readUtf8(pkgPath), false));
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('negative proof: scanner catches chineseNarration, old brand names, and Piper CPU flag', () => {
    const bad = [
      'const cfg = { chineseNarration: true };',
      'const title = "欢迎来到梦幻小镇";',
      'const slug = "starlight-dreamhouse";',
      'const env = "PIPER_ONNX_PROVIDER=cpu";',
      '// 梦幻小镇 in comment is ignored',
    ].join('\n');
    const hits = scanDeprecated('game-client/src/demo.ts', bad, true);
    expect(hits).toHaveLength(4);
  });
});
