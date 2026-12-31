/**
 * 55 号 T24「146 个新增与受影响基础几何组 768 相位永久门禁 + 1208 颜色 SKU 几何等价证明」：
 *
 * 覆盖 110 款衣装 + 14 款鞋履 + 6 款袜饰 + 16 款头饰 = 146 组（展开 items.json 1208 个 SKU），
 * 每组 2 身形 × 4 朝向 × 3 步态 × 32 相位 = 768 个真实相位状态（合计 112,128 相位检查）与 SKU 几何同构证明。
 * 唯一生成逻辑在 ../../dynamic-visual/plan55GeometryGateReport.ts（纯 Node 可经
 * `node tools/testing/update-baselines.mjs plan55-geometry-gate` 重算，无需本机 vitest）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import type { BodyType, FacingDir, Outfit } from '../../../src/core/types';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { getGarmentSpec } from '../../../src/renderers/actor/clothing';
import { freshSave, loadContent } from '../../helpers';
import { buildPlan55GeometryGateReport, type BaseGeometryGateRecord } from '../../dynamic-visual/plan55GeometryGateReport.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const JSON_REPORT_PATH = join(REPO_ROOT, 'docs/game/reports/assets/plan55-base-geometry-gate.json');
const MD_REPORT_PATH = join(REPO_ROOT, 'docs/game/reports/PLAN-55-BASE-GEOMETRY-GATE.md');
const UPDATE_REPORT = process.env.UPDATE_PLAN55_GEOMETRY_GATE === '1';

const BODY_TYPES: readonly BodyType[] = ['girl', 'boy'];
const FACINGS: readonly FacingDir[] = ['down', 'up', 'left', 'right'];
const content = loadContent();

const globals = globalThis as Record<string, unknown>;
let prevDocument: unknown;
let prevWindow: unknown;

beforeAll(() => {
  prevDocument = globals.document;
  prevWindow = globals.window;
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
});

afterAll(() => {
  if (prevDocument === undefined) delete globals.document;
  else globals.document = prevDocument;
  if (prevWindow === undefined) delete globals.window;
  else globals.window = prevWindow;
});

describe('55 号 T24：146 个新增/受影响基础几何组 768 相位永久门禁与 1208 SKU 等价证明', () => {
  it('全部 146 组 × 768 相位通过真实 rig / 渲染，全部 1208 配色 SKU 几何同构、着色互异且报告一致', async () => {
    const report = await buildPlan55GeometryGateReport(REPO_ROOT);
    expect(report.records).toHaveLength(146);
    expect(report.records.reduce((n, r) => n + r.allSkus.length, 0)).toBe(1208);

    if (UPDATE_REPORT || !existsSync(JSON_REPORT_PATH) || !existsSync(MD_REPORT_PATH)) {
      mkdirSync(dirname(JSON_REPORT_PATH), { recursive: true });
      writeFileSync(JSON_REPORT_PATH, report.jsonText, 'utf8');
      writeFileSync(MD_REPORT_PATH, report.mdText, 'utf8');
    } else {
      const committedJson = JSON.parse(readFileSync(JSON_REPORT_PATH, 'utf8')) as {
        totalGroups: number;
        totalSkus: number;
        phaseStatesTotal: number;
        productionFingerprint: string;
        records: BaseGeometryGateRecord[];
      };
      expect(committedJson.totalGroups).toBe(146);
      expect(committedJson.totalSkus).toBe(1208);
      expect(committedJson.phaseStatesTotal).toBe(146 * 768);
      expect(committedJson.productionFingerprint, '生产服饰/运动代码变动后需运行 node tools/testing/update-baselines.mjs plan55-geometry-gate 更新基线').toBe(report.prodFingerprint);
      expect(committedJson.records).toEqual(report.records);
      expect(readFileSync(MD_REPORT_PATH, 'utf8').replace(/\r\n/g, '\n')).toBe(report.mdText);
    }
  }, 60_000);

  it('叠穿 / 手套 / 塞靴筒与阔腿裤外覆在双身形四向下拓扑正确', () => {
    for (const bodyType of BODY_TYPES) {
      const base = freshSave(content, 'layer').profile;
      const bootIn: Outfit = {
        ...base.outfit,
        dress: EMPTY_SLOT_IDS.dress,
        top: 'top_hoodie_star',
        bottom: 'bottom_jeans_straight',
        outerwear: 'outerwear_denim',
        socks: 'socks_knee_ribbon',
        shoes: 'shoes_rainbow_boot',
        gloves: 'gloves_white',
      };
      const bootOut: Outfit = {
        ...bootIn,
        bottom: 'bottom_wide_leg',
      };
      const bootNoGlove: Outfit = {
        ...bootIn,
        gloves: EMPTY_SLOT_IDS.gloves,
      };
      expect(getGarmentSpec('bottom_jeans_straight')?.tuckInBoot).toBe(true);
      expect(getGarmentSpec('bottom_wide_leg')?.tuckInBoot).toBe(false);
      for (const facing of FACINGS) {
        const svgIn = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: bootIn }, content, { facing, still: true });
        const svgOut = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: bootOut }, content, { facing, still: true });
        const svgNoGlove = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: bootNoGlove }, content, { facing, still: true });
        expect(svgIn).toContain('layer-outerwear');
        expect(svgIn).toContain('layer-hand');
        expect(svgIn).toContain('width="14.8" height="7" rx="3.2"');
        expect(svgIn).not.toBe(svgNoGlove);
        expect(svgIn).toContain('layer-shoe');
        expect(svgIn).not.toBe(svgOut);
      }
    }
  });
});
