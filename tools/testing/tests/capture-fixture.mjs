import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

const STAGE_NAMES = ['capture', 'geometry', 'pixelLayers', 'visualReview', 'final'];

/** 造一份最小但结构完整的动态视觉采集（manifest/metrics/summary + case 目录和一张真实 PNG 字节的帧） */
export function makeCapture(rootDir, { runId = 'run-fixture', head = 'head-fixture', workspaceFingerprint = 'ws-fixture', inputFingerprint = 'input-fixture', cases = [{ id: 'case-a' }] } = {}) {
  mkdirSync(rootDir, { recursive: true });
  const manifestCases = [];
  const metricsCases = [];
  const summaryCases = [];
  const caseHashes = [];
  for (const spec of cases) {
    const id = String(spec.id);
    const text = spec.text ?? `frame-bytes-${id}`;
    const caseKey = `fixture:${id}:${spec.salt ?? ''}`;
    const caseHash = sha256Hex(caseKey);
    caseHashes.push(caseHash);
    const bytes = Buffer.from(text, 'utf8');
    const caseDir = join(rootDir, caseHash);
    mkdirSync(join(caseDir, 'frames'), { recursive: true });
    writeFileSync(join(caseDir, 'frames', '000.png'), bytes);
    const caseDef = {
      id: `fixture.${id}`,
      subject: { kind: 'character', id: 'hero', geometryKey: 'hero-default' },
      actionId: 'idle',
      view: { id: 'front', zoom: 1 },
      timeline: { kind: 'cycle', minFrames: 1 },
      seed: 1,
      adapterId: 'fixture-adapter',
      dependencies: [],
      assertionIds: ['D01_FixtureCheck', 'D12_VisualReviewCheck'],
      parameters: {},
    };
    const frameArtifactLocal = { id: 'frame-0', kind: 'frame', path: 'frames/000.png', sizeBytes: bytes.length, sha256: sha256Hex(bytes), frame: 0, tMs: 0 };
    const caseReportLocal = {
      caseKey,
      caseHash,
      caseDef,
      adapterId: 'fixture-adapter',
      adapterVersion: '1.0.0',
      frames: [{ frame: 0, tMs: 0, events: [], anchors: [], state: {}, artifactId: 'frame-0' }],
      assertions: [
        { id: 'D01_FixtureCheck', verdict: 'PASS', frameIds: [0] },
        { id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [0], reason: 'Visual review pending: fixture' },
      ],
      artifacts: [frameArtifactLocal],
      autoVerdict: 'PASS',
      finalVerdict: 'BLOCKED',
      blockedReason: 'visual review pending: fixture',
      durationMs: 10,
    };
    const stages = {
      capture: { verdict: 'PASS' },
      geometry: { verdict: 'PASS' },
      pixelLayers: { verdict: 'NA' },
      visualReview: { verdict: 'BLOCKED' },
      final: { verdict: 'BLOCKED' },
    };
    const metricsCase = {
      caseKey, caseHash, caseId: caseDef.id, adapterId: 'fixture-adapter', adapterVersion: '1.0.0',
      subject: caseDef.subject, actionId: caseDef.actionId, view: caseDef.view,
      timeline: { kind: 'cycle', minFrames: 1 },
      frameCount: 1, tMsFirst: 0, tMsLast: 0, durationMs: 10,
      verdicts: { auto: 'PASS', final: 'BLOCKED' }, classification: 'review-pending',
      stages, blockedReason: caseReportLocal.blockedReason,
      assertions: caseReportLocal.assertions, events: [],
      artifactCount: 1, artifactBytes: bytes.length,
    };
    // 子目录里的单案 manifest / metrics（相对 case 目录）；root 级 manifest 的产物路径带 caseHash/ 前缀
    writeFileSync(join(caseDir, 'manifest.json'), JSON.stringify(caseReportLocal, null, 2) + '\n');
    writeFileSync(join(caseDir, 'metrics.json'), JSON.stringify(metricsCase, null, 2) + '\n');
    const rootCaseReport = {
      ...caseReportLocal,
      artifacts: [{ ...frameArtifactLocal, path: `${caseHash}/frames/000.png` }],
    };
    manifestCases.push(rootCaseReport);
    metricsCases.push(metricsCase);
    summaryCases.push({
      caseKey, caseHash, dir: caseHash, finalVerdict: 'BLOCKED', autoVerdict: 'PASS',
      classification: 'review-pending', stages, frameCount: 1,
    });
  }
  const generatedAt = '2026-12-18T00:00:00.000Z';
  const protocolVersion = '60.2.0';
  const policyVersion = '60.2.0';
  const manifest = {
    protocolVersion, policyVersion, runId, head, workspaceFingerprint, inputFingerprint,
    generatedAt, cases: manifestCases, reviewStatus: 'reviewPending',
  };
  const metrics = {
    runId, generatedAt, protocolVersion, policyVersion, cases: metricsCases,
  };
  const byVerdict = { PASS: 0, FAIL: 0, BLOCKED: manifestCases.length, NA: 0 };
  const byClassification = { pass: 0, 'product-fail': 0, 'tool-blocked': 0, 'review-pending': manifestCases.length, na: 0, 'not-run': 0 };
  const byStage = {};
  for (const stage of STAGE_NAMES) {
    const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
    for (const item of summaryCases) counts[item.stages[stage].verdict] += 1;
    byStage[stage] = counts;
  }
  const allCaseDefs = manifestCases.map((c) => c.caseDef);
  const uniq = (values) => [...new Set(values)].sort();
  const summary = {
    runId, protocolVersion, policyVersion, generatedAt, reviewStatus: 'reviewPending',
    totals: {
      cases: manifestCases.length,
      frames: manifestCases.length,
      artifacts: manifestCases.length,
      artifactBytes: manifestCases.length * 16,
      byVerdict, byClassification, byStage,
    },
    coverage: {
      kinds: uniq(allCaseDefs.map((d) => d.subject.kind)),
      subjects: uniq(allCaseDefs.map((d) => d.subject.id)),
      actions: uniq(allCaseDefs.map((d) => d.actionId)),
      facings: uniq(allCaseDefs.map((d) => d.view.facing ?? 'none')),
      adapters: uniq(manifestCases.map((c) => c.adapterId)),
      modes: uniq(manifestCases.map((c) => c.sampleMode ?? 'unspecified')),
    },
    cases: summaryCases,
  };
  writeFileSync(join(rootDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(rootDir, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
  writeFileSync(join(rootDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return { rootDir, caseHashes, manifest, summary, metrics };
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造仅存储（method 0）的 zip，用于 pull 的负例（可定制文件名、外部属性、方法、flags） */
export function makeStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0;
    const crc = entry.crc ?? crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, data);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((entry.externalAttributes ?? (0o100644 << 16)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}
