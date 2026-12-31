import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BAG_DEF_MAP } from '../../../src/core/inventory/inventory';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderPetSVG } from '../../../src/renderers/actor/pets';
import { renderBankBackgroundSVG } from '../../../src/renderers/bank/bankScene';
import { renderBusCompanyRoomSVG } from '../../../src/renderers/bus_company/busCompanyScene';
import { renderClockFaceSVG } from '../../../src/renderers/clock/clockFace';
import {
  renderBillSVG,
  renderCoinSVG,
  renderPiggyBankSVG,
  renderWalletIconSVG,
} from '../../../src/renderers/economy/currency';
import { renderBeautySalonBackgroundSvg } from '../../../src/renderers/hair_salon/beautySalonScene';
import { renderFlowerSVG } from '../../../src/renderers/home/flowers';
import { renderIconSVG } from '../../../src/renderers/icons';
import { renderBagIconSVG, renderHandheldIconSVG } from '../../../src/renderers/inventory/bagArt';
import { loadContent } from '../../helpers';
import {
  GAME_CLIENT_DIR,
  findInnerHtmlInHotLoops,
  lineNumberAt,
  linePreview,
  listFiles,
  readUtf8,
  stripSource,
  toRepoRel,
} from './_scan';

const SRC_DIR = join(GAME_CLIENT_DIR, 'src');
const RENDERERS_DIR = join(SRC_DIR, 'renderers');
const HOT_LOOP_DIRS = [
  join(SRC_DIR, 'scenes'),
  join(SRC_DIR, 'activities'),
  join(SRC_DIR, 'ui', 'scene'),
];

const HOT_LOOP_INNERHTML_ALLOWLIST = new Set([
  // DEV-only 调试覆盖层（生产构建 tree-shake 移除）
  'game-client/src/ui/scene/navigation/collisionDebug.ts',
  // 公共渲染引擎仅在 appearance dirty key 变化时按需置换节点内容
  'game-client/src/ui/scene/rendering/sceneRenderer.ts',
]);

const LEGACY_CELEBRATION_RE = /\b(burst|celebrate)\s*\(/g;
const MANUAL_ID_COUNTER_RE = /^let\s+\w*(?:id|uid|counter)\w*\s*=\s*\d+\b/gim;

function extractSvgIds(markup: string): string[] {
  const ids: string[] = [];
  for (const m of markup.matchAll(/(?:^|\s)id=(["'])([^"']+)\1/g)) {
    if (m[2]) ids.push(m[2]);
  }
  return ids;
}

function scanLegacyCelebration(relPath: string, source: string): string[] {
  const clean = stripSource(source, { stripStrings: true });
  const issues: string[] = [];
  for (const m of clean.matchAll(LEGACY_CELEBRATION_RE)) {
    const idx = m.index ?? 0;
    const prev = idx > 0 ? clean[idx - 1] : '';
    if (prev === '.') continue;
    const line = lineNumberAt(source, idx);
    issues.push(
      `${relPath}:${line} 禁止调用旧 DOM emoji 庆祝函数 ${m[1]}()（${linePreview(source, line)}）。` +
        `请统一调用 src/ui/motion/celebration.ts 的 triggerCelebration() 或 createKitchenCelebration()。`,
    );
  }
  return issues;
}

describe('architecture guard: celebration unification, hot-loop innerHTML & SVG ID uniqueness', () => {
  it('src/ contains zero legacy burst()/celebrate() calls', () => {
    const violations: string[] = [];
    for (const abs of listFiles(SRC_DIR)) {
      violations.push(...scanLegacyCelebration(toRepoRel(abs), readUtf8(abs)));
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('onTick / onCommit / raf hot loops in scenes/, activities/, ui/scene/ never assign .innerHTML', () => {
    const violations: string[] = [];
    for (const dir of HOT_LOOP_DIRS) {
      for (const abs of listFiles(dir)) {
        const rel = toRepoRel(abs);
        if (HOT_LOOP_INNERHTML_ALLOWLIST.has(rel)) continue;
        for (const hit of findInnerHtmlInHotLoops(readUtf8(abs))) {
          violations.push(
            `${rel}:${hit.line} 禁止在热循环 ${hit.hook} 回调内写入 .innerHTML（${hit.text}）。` +
              `逐帧循环仅允许修改现有节点 transform/属性/class，结构变更须挂在脏标记或事件阶段。`,
          );
        }
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('no renderer outside renderers/uid.ts declares a hand-rolled module-level SVG id counter', () => {
    const violations: string[] = [];
    for (const abs of listFiles(RENDERERS_DIR)) {
      const rel = toRepoRel(abs);
      if (rel === 'game-client/src/renderers/uid.ts') continue;
      const source = readUtf8(abs);
      const clean = stripSource(source, { stripStrings: true });
      for (const m of clean.matchAll(MANUAL_ID_COUNTER_RE)) {
        const line = lineNumberAt(source, m.index ?? 0);
        violations.push(
          `${rel}:${line} 禁止在渲染器内手写全局 ID 计数器（${linePreview(source, line)}）。请统一复用 src/renderers/uid.ts 的 svgUid() 与 scopeIds()。`,
        );
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('representative SVG renderers produce globally unique id attributes across repeated calls', () => {
    const content = loadContent();
    const firstPetDef = content.petDef('cat')!;
    const firstBagDefId = [...BAG_DEF_MAP.keys()][0]!;
    const cases: Array<{ name: string; render: () => string }> = [
      { name: 'renderCharacterSVG', render: () => renderCharacterSVG({}, content) },
      { name: 'renderPetSVG', render: () => renderPetSVG('cat', firstPetDef) },
      { name: 'renderBankBackgroundSVG', render: () => renderBankBackgroundSVG() },
      { name: 'renderBeautySalonBackgroundSvg', render: () => renderBeautySalonBackgroundSvg() },
      { name: 'renderBusCompanyRoomSVG', render: () => renderBusCompanyRoomSVG() },
      { name: 'renderCoinSVG', render: () => renderCoinSVG(5) },
      { name: 'renderBillSVG', render: () => renderBillSVG(10) },
      { name: 'renderWalletIconSVG', render: () => renderWalletIconSVG() },
      { name: 'renderPiggyBankSVG', render: () => renderPiggyBankSVG() },
      { name: 'renderBagIconSVG', render: () => renderBagIconSVG(firstBagDefId) },
      { name: 'renderHandheldIconSVG', render: () => renderHandheldIconSVG('wand_star') },
      { name: 'renderFlowerSVG', render: () => renderFlowerSVG('rose') },
      { name: 'renderClockFaceSVG', render: () => renderClockFaceSVG(630) },
      { name: 'renderIconSVG', render: () => renderIconSVG('star') },
    ];

    const failures: string[] = [];
    for (const c of cases) {
      const first = extractSvgIds(c.render());
      const second = extractSvgIds(c.render());
      const uniqueFirst = new Set(first);
      if (uniqueFirst.size !== first.length) {
        failures.push(`${c.name}: 单次输出内部存在重复 SVG id（共 ${first.length} 个，去重后 ${uniqueFirst.size} 个）`);
      }
      const overlap = second.filter((id) => uniqueFirst.has(id));
      if (overlap.length > 0) {
        failures.push(
          `${c.name}: 连续两次调用产生冲突 SVG id（${overlap.slice(0, 5).join(', ')}）。请通过 svgUid() + scopeIds() 为每次渲染隔离 defs/clipPath/filter id。`,
        );
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('negative proof: scanners catch legacy burst()/celebrate() and hot-loop .innerHTML assignments', () => {
    expect(scanLegacyCelebration('game-client/src/scenes/demo.ts', 'celebrate(); burst(10, 20);')).toHaveLength(2);
    expect(scanLegacyCelebration('game-client/src/scenes/demo.ts', '// celebrate();\nobj.burst();')).toHaveLength(0);

    const hotBad = [
      'scope.own(runtime.onTick((dt) => {',
      '  badge.innerHTML = `<span>${dt}</span>`;',
      '}));',
      'scope.own(runtime.onCommit(({ dt }) => {',
      '  panel.innerHTML = "";',
      '}));',
      'scope.raf(() => (box.innerHTML = "x"));',
    ].join('\n');
    expect(findInnerHtmlInHotLoops(hotBad)).toHaveLength(3);
  });

  it('limits expression callbacks to their own property or argument, including nested expressions', () => {
    const source = [
      'const stage = {',
      '  onTick: tick => this.runtime?.onTick(tick) ?? (() => undefined),',
      '  onCommit: options.onCommit,',
      '  onClick: () => { box.innerHTML = preview(); },',
      '};',
      'const hooks = { onCommit: ({ dt }) =>',
      '  render([dt, { text: title }], panel.innerHTML += next(dt)) };',
      'runtime.onTick(tick => draw(tick), () => { label.innerHTML = title; });',
      'span.innerHTML = preview();',
    ].join('\n');
    expect(findInnerHtmlInHotLoops(source)).toMatchObject([{ hook: 'onCommit', line: 7 }]);
  });
});
