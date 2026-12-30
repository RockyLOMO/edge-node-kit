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

const MONITORED_DIRS = [
  join(GAME_CLIENT_DIR, 'src', 'scenes'),
  join(GAME_CLIENT_DIR, 'src', 'activities'),
];

const BARE_TIMER_RE = /(?<!\.)\b(?:(?:window|globalThis|self)\s*\.\s*)?(setTimeout|setInterval|requestAnimationFrame)\s*\(/g;

function scanBareTimers(relPath: string, source: string): string[] {
  const clean = stripSource(source, { stripStrings: true });
  const issues: string[] = [];
  for (const m of clean.matchAll(BARE_TIMER_RE)) {
    const line = lineNumberAt(source, m.index ?? 0);
    const fn = m[1];
    issues.push(
      `${relPath}:${line} 禁止在场景/活动中裸用 ${fn}()（${linePreview(source, line)}）。` +
        `请改用 SceneScope.after() / SceneScope.every() / SceneScope.raf()（卸载自动回收），` +
        `世界模拟帧循环请接入 SceneRuntime.onTick()，业务事件请用 serviceEvents.ts。`,
    );
  }
  return issues;
}

describe('architecture guard: runtime loops & timers', () => {
  it('scenes/ and activities/ never call bare setTimeout, setInterval, or requestAnimationFrame', () => {
    const violations: string[] = [];
    for (const dir of MONITORED_DIRS) {
      for (const abs of listFiles(dir)) {
        violations.push(...scanBareTimers(toRepoRel(abs), readUtf8(abs)));
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('negative proof: scanner catches bare timers and ignores comments, strings, and SceneScope methods', () => {
    const sample = [
      'scope.after(300, () => {});',
      'scope.every(1000, () => {});',
      'scope.raf(() => {});',
      '// setTimeout(() => {}, 100);',
      'const label = "requestAnimationFrame(step)";',
      'setTimeout(() => {}, 200);',
      'window.setInterval(() => {}, 500);',
      'requestAnimationFrame(tick);',
    ].join('\n');
    const hits = scanBareTimers('game-client/src/scenes/demo/demo.ts', sample);
    expect(hits).toHaveLength(3);
  });
});
