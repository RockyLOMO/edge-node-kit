/**
 * TestHub 摄像头测试识别、摄像头设备分类与快照清洗（纯函数，零 IO、零外部依赖）。
 * 供 TestAgent（camera-info.mjs）、Hub（engine.mjs / dispatch-policy.mjs）共用，保持规则单一来源。
 * kind 取值：'physical'（物理摄像头）| 'virtual'（OBS/会议软件等虚拟摄像头）| 'none'（未检测到摄像头）。
 */
export const CAMERA_KINDS = Object.freeze(['physical', 'virtual', 'none']);
const KIND_SET = new Set(CAMERA_KINDS);

const cleanText = (value, max = 160) =>
  String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** 只把浏览器 .spec 且文件名含 camera/selfie 的测试视为摄像头专项测试（摄像头逻辑单测 .test 不占用摄像头机器）。 */
export function isCameraTestFile(file) {
  const p = String(file ?? '').replace(/\\/g, '/').toLowerCase();
  if (!p) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (!/\.spec\.[cm]?[jt]sx?$/.test(base)) return false;
  return base.includes('camera') || base.includes('selfie');
}

/** 判断调度单元是否为摄像头 E2E 测试（兼容 ledger unit.spec 与 submit item 两种形态）。 */
export function isCameraUnit(unit) {
  if (!unit || typeof unit !== 'object') return false;
  const spec = unit.spec && typeof unit.spec === 'object' ? unit.spec : unit;
  const kind = spec.kind ?? unit.kind;
  if (kind && kind !== 'game-e2e') return false;
  const files = Array.isArray(spec.files) && spec.files.length
    ? spec.files
    : Array.isArray(unit.files) && unit.files.length
      ? unit.files
      : [spec.file ?? unit.file];
  return files.some((f) => isCameraTestFile(f));
}

/**
 * 把一条 OS 即插即用设备记录分类为摄像头：非摄像头/扫描仪/RDP 重定向总线返回 null；
 * OBS、ManyCam 等软件虚拟摄像头标记为 'virtual'（不能冒充物理摄像头）。
 */
export function classifyCameraDevice(name, pnpClass = '') {
  const model = cleanText(name, 160);
  const cls = cleanText(pnpClass, 40);
  if (!model) return null;
  if (/remote desktop camera|camera bus|rdp.*camera|termbus/i.test(model)) return null;
  if (/scanner|扫描仪|image capture device.*scan/i.test(model) && !/camera|webcam/i.test(model)) return null;

  const isVirtual = /virtual\s*camera|virtualcam|obs\s*virtual|manycam|snap\s*camera|ndi.*camera|ivcam|droidcam|epoccam|xsplit|youcam\s*virtual|zoom\s*virtual|v4l2loopback|loopback/i.test(model);
  if (isVirtual) return { model, kind: 'virtual' };
  if (/^(Camera|Image)$/i.test(cls) || /camera|webcam/i.test(model)) return { model, kind: 'physical' };
  return null;
}

/** 汇总候选摄像头列表为一个节点级快照（优先物理摄像头 > 虚拟摄像头 > 无）。 */
export function summarizeCameras(devices, extra = {}) {
  const list = (Array.isArray(devices) ? devices : []).filter((d) => d && typeof d.model === 'string' && KIND_SET.has(d.kind));
  const physical = list.filter((d) => d.kind === 'physical');
  const virtual = list.filter((d) => d.kind === 'virtual');
  const base = physical.length
    ? { model: physical[0].model, kind: 'physical', count: physical.length }
    : virtual.length
      ? { model: virtual[0].model, kind: 'virtual', count: virtual.length }
      : { model: '未检测到摄像头', kind: 'none', count: 0 };
  return normalizeCameraInfo({ ...base, ...extra }) ?? { model: base.model, kind: base.kind, count: base.count, interactive: extra.interactive !== false };
}

/** 清洗 Agent 心跳上报的 camera 字段（Hub 与 Agent 共用）；非法对象返回 null。 */
export function normalizeCameraInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = KIND_SET.has(raw.kind) ? raw.kind : 'none';
  const model = cleanText(raw.model, 160) || (kind === 'none' ? '未检测到摄像头' : '');
  if (!model) return null;
  const countRaw = Number(raw.count);
  const count = Number.isInteger(countRaw) && countRaw >= 0 && countRaw <= 64 ? countRaw : (kind === 'none' ? 0 : 1);
  return {
    model,
    kind,
    count: kind === 'none' ? 0 : Math.max(1, count),
    interactive: raw.interactive !== false,
  };
}
