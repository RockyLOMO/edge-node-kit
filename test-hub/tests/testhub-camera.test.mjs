import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  classifyCameraDevice,
  isCameraTestFile,
  isCameraUnit,
  normalizeCameraInfo,
  summarizeCameras,
} from '../camera.mjs';
import { detectCameraInfo } from '../testagent/camera-info.mjs';
import { HubEngine, isExclusiveMeasurementUnit } from '../engine.mjs';
import { allocateExecutionTargets, gaSuiteForItem } from '../dispatch-policy.mjs';
import { runAgent } from '../testagent/agent.mjs';

const key = () => randomBytes(32).toString('hex');
const SHA = 'b'.repeat(40);
const CAM_A = 'game-client/tests/e2e/phone/camera-real.spec.ts';
const CAM_B = 'game-client/tests/e2e/home/camera-booth-layout.spec.ts';

function makeScope(t) {
  const dir = mkdtempSync(join(tmpdir(), 'th-cam-'));
  const closers = [];
  t.after(async () => {
    for (const fn of [...closers].reverse()) { try { await fn(); } catch { /* ignore */ } }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return { dir, onClose: (fn) => closers.push(fn) };
}

test('摄像头测试文件识别：只匹配 .spec 摄像头文件，不误伤单测与普通 E2E', () => {
  assert.equal(isCameraTestFile(CAM_A), true);
  assert.equal(isCameraTestFile('game-client\\tests\\e2e\\phone\\phone-camera.spec.ts'), true);
  assert.equal(isCameraTestFile('game-client/tests/e2e/phone/selfie-booth.spec.ts'), true);
  assert.equal(isCameraTestFile('game-client/tests/unit/phone/cameraBooth.test.ts'), false);
  assert.equal(isCameraTestFile('game-client/tests/e2e/home/home.upgrade-visual.spec.ts'), false);
  assert.equal(isCameraUnit({ spec: { kind: 'game-e2e', files: [CAM_A] } }), true);
  assert.equal(isCameraUnit({ branch: 'main', sha: SHA, kind: 'game-e2e', file: CAM_B, files: [CAM_B] }), true);
  assert.equal(isCameraUnit({ spec: { kind: 'game-unit', files: ['game-client/tests/unit/phone/cameraBooth.test.ts'] } }), false);
  assert.equal(isExclusiveMeasurementUnit({ spec: { kind: 'game-e2e', files: [CAM_A] } }), true, '摄像头 E2E 单元独占物理机运行');
});

test('摄像头设备分类：区分物理/虚拟/无，排除 RDP 总线与扫描仪，物理优先于虚拟', () => {
  const chicony = classifyCameraDevice('Integrated Camera', 'Camera');
  const uvc = classifyCameraDevice('USB2.0 HD UVC WebCam', 'Image');
  assert.equal(chicony.kind, 'physical');
  assert.equal(uvc.kind, 'physical');
  assert.equal(classifyCameraDevice('OBS Virtual Camera', 'Camera').kind, 'virtual');
  assert.equal(classifyCameraDevice('ManyCam Virtual Webcam', 'Camera').kind, 'virtual');
  assert.equal(classifyCameraDevice('Remote Desktop Camera Bus', 'System'), null);
  assert.equal(classifyCameraDevice('HP LaserJet Scanner', 'Image'), null);
  assert.equal(classifyCameraDevice('', 'Camera'), null);

  const both = summarizeCameras([
    { model: 'OBS Virtual Camera', kind: 'virtual' },
    { model: 'Integrated Camera', kind: 'physical' },
    { model: 'External USB Camera', kind: 'physical' },
  ], { interactive: false });
  assert.deepEqual(both, { model: 'Integrated Camera', kind: 'physical', count: 2, interactive: false });

  const onlyVirtual = summarizeCameras([{ model: 'OBS Virtual Camera', kind: 'virtual' }]);
  assert.equal(onlyVirtual.kind, 'virtual');
  const none = summarizeCameras([]);
  assert.equal(none.kind, 'none');
  assert.equal(none.count, 0);

  assert.equal(normalizeCameraInfo(null), null);
  assert.deepEqual(
    normalizeCameraInfo({ model: 'USB\nCam', kind: 'unknown', count: 999 }),
    { model: 'USB Cam', kind: 'none', count: 0, interactive: true },
  );
  const unsupported = detectCameraInfo({ platform: 'darwin' });
  assert.equal(unsupported.kind, 'none');
});

test('调度池分配：摄像头 E2E 不进 GA 云池，普通 E2E 仍按权重分配', () => {
  const camItem = { branch: 'main', sha: SHA, kind: 'game-e2e', file: CAM_A, files: [CAM_A] };
  const normalItem = { branch: 'main', sha: SHA, kind: 'game-e2e', file: 'game-client/tests/e2e/home/home.spec.ts', files: ['game-client/tests/e2e/home/home.spec.ts'] };
  assert.equal(gaSuiteForItem(camItem, 'xiaowang'), null);
  assert.equal(gaSuiteForItem(normalItem, 'xiaowang'), 'playwright');

  const alloc = allocateExecutionTargets({ items: [camItem], profile: 'xiaowang', gaWeight: 1000, physicalWeight: 5, gaAvailable: true });
  assert.equal(alloc.ga.length, 0);
  assert.equal(alloc.physical.length, 1);
});

test('HubEngine：health 上报 camera 落快照与 nodes()；优先交互会话摄像头机 > Session0 摄像头机 > 无摄像头机，摄像头机离线仍可兜底', async (t) => {
  const { dir, onClose } = makeScope(t);
  const hub = new HubEngine({ dir: join(dir, 'engine') });
  onClose(() => hub.close());
  const sessions = new Map();
  const health = async (mid, camera) => {
    const sid = randomUUID();
    await hub.handle(mid, 'health', {
      sessionId: sid, cpuPercent: 5, cpus: 16, busy: false,
      gpu: { model: 'Intel UHD', kind: 'integrated' },
      ...(camera ? { camera } : {}),
    });
    sessions.set(mid, sid);
  };

  await health('cam-int', { model: 'Integrated Camera', kind: 'physical', count: 1, interactive: true });
  await health('cam-s0', { model: 'USB Camera', kind: 'physical', count: 1, interactive: false });
  await health('nocam', { model: '未检测到摄像头', kind: 'none', count: 0, interactive: true });
  await health('nocam-legacy', null); // 旧版未上报 camera 的 Agent

  const byId = new Map(hub.nodes().map((n) => [n.machineId, n]));
  assert.equal(byId.get('cam-int').camera.kind, 'physical');
  assert.equal(byId.get('cam-int').camera.interactive, true);
  assert.equal(byId.get('cam-s0').camera.interactive, false);
  assert.equal(byId.get('nocam').camera.kind, 'none');
  assert.equal(byId.get('nocam-legacy').camera, null);

  hub.submit({ id: randomUUID(), repo: 'repo', items: [{ branch: 'main', sha: SHA, file: CAM_A, kind: 'game-e2e', seconds: 30 }] });
  for (const mid of ['nocam', 'nocam-legacy', 'cam-s0']) {
    const r = await hub.handle(mid, 'pull', { sessionId: sessions.get(mid) });
    assert.equal(r.offer, null, `${mid} 不应抢走摄像头机空闲时的摄像头任务`);
  }
  const good = await hub.handle('cam-int', 'pull', { sessionId: sessions.get('cam-int') });
  assert.ok(good.offer, '有交互会话物理摄像头的机器优先领到任务');

  // 摄像头机器全部离线的新引擎里，摄像头任务不会被 unitMachineFilter 永久判 blocked，可由普通物理机兜底
  const hub2 = new HubEngine({ dir: join(dir, 'engine2') });
  onClose(() => hub2.close());
  const sidOnly = randomUUID();
  await hub2.handle('nocam-only', 'health', {
    sessionId: sidOnly, cpuPercent: 5, cpus: 8, busy: false,
    camera: { model: '无', kind: 'none', count: 0 },
  });
  hub2.submit({ id: randomUUID(), repo: 'repo', items: [{ branch: 'main', sha: SHA, file: CAM_B, kind: 'game-e2e', seconds: 30 }] });
  const fallback = await hub2.handle('nocam-only', 'pull', { sessionId: sidOnly });
  assert.ok(fallback.offer, '摄像头机器离线时普通物理机可兜底，不永久卡死/误伤 blocked');
});

test('TestAgent：心跳 health 携带 camera 字段（deps.detectCamera 注入，结果缓存）', async (t) => {
  const { dir } = makeScope(t);
  const healthBodies = [];
  let cameraCalls = 0;
  const rpc = {
    async call(op, body) {
      if (op === 'health') { healthBodies.push(body); return { ok: true }; }
      if (op === 'pull') return { ok: true, offers: [] };
      return { ok: true };
    },
    close() {},
  };
  await runAgent({ url: 'http://127.0.0.1:9876', token: key(), machineId: 'cam-agent-test', dir, repos: {} }, false, {
    rpc,
    scheduleWindowMs: 200,
    detectGpu: () => null,
    detectCamera: () => {
      cameraCalls += 1;
      return { model: 'Integrated Camera', kind: 'physical', count: 1, interactive: true };
    },
  });
  assert.ok(healthBodies.length >= 1, '至少发出一次 health');
  const withCam = healthBodies.find((b) => b.camera);
  assert.ok(withCam, 'health 请求体带上了 camera 快照');
  assert.equal(withCam.camera.kind, 'physical');
  assert.equal(withCam.camera.model, 'Integrated Camera');
  assert.equal(cameraCalls, 1, '窗口内摄像头探测只执行一次（有缓存，不每跳重复探测）');
});
