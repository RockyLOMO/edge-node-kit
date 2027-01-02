(() => {
  'use strict';

  const REFRESH_INTERVAL_MS = 5000;
  const FETCH_TIMEOUT_MS = 10000;
  const STATUS_ENDPOINT = './api/status';
  const VIEWER_LATENCY_ENDPOINT = './healthz';
  const VIEWER_LATENCY_SAMPLE_LIMIT = 10;
  const RUNS_ENDPOINT = './api/runs';
  const BATCHES_ENDPOINT = './api/batches';
  const RUNS_PAGE_SIZE = 30;
  // 管理设置写请求收口于 settingsWrite（白名单设置路径）；页面错误自动上报走固定错误遥测端点 reportPageError（不带任何凭据）
  const SETTINGS_WRITE_PATH_RE = /^\.\/v1\/(?:nodes\/[A-Za-z0-9._:-]{1,128}\/(?:remark|policy|labels|cli-config)|ga-config|data-retention)$/;
  const ERROR_REPORT_ENDPOINT = './v1/error-logs';
  const MAX_BATCH_ITEMS = 150;
  const DEFAULT_UNIT_LIMIT = 200;
  const EXPAND_ALL_CAP = 200;
  const ACTIVE_COLLAPSED_COUNT = 12;
  const FAIL_COLLAPSED_COUNT = 8;

  // ---------- 页面错误自动上报（复用 shared/gm/client-error-core.mjs 的帧提取与限流思路；不带凭据、失败静默） ----------
  const ERROR_CORE_MODULE_URL = './client-error-core.mjs';
  const pageErrorState = { corePromise: null, recent: new Map(), countMinute: -1, countInMinute: 0 };

  function pageErrorCore() {
    if (!pageErrorState.corePromise) {
      pageErrorState.corePromise = import(ERROR_CORE_MODULE_URL).catch(() => null);
    }
    return pageErrorState.corePromise;
  }

  function reportPageError(kind, err) {
    try {
      const now = Date.now();
      const minute = Math.floor(now / 60000);
      if (pageErrorState.countMinute !== minute) { pageErrorState.countMinute = minute; pageErrorState.countInMinute = 0; }
      if (pageErrorState.countInMinute >= 10) return;
      const msg = str(err && err.message !== undefined ? err.message : err, 'dashboard error').slice(0, 300) || 'dashboard error';
      const key = `${kind}|${msg}`;
      const prev = pageErrorState.recent.get(key) || 0;
      if (now - prev < 30000) return;
      pageErrorState.recent.set(key, now);
      if (pageErrorState.recent.size > 100) {
        for (const [k, t] of pageErrorState.recent) if (now - t > 60000) pageErrorState.recent.delete(k);
      }
      pageErrorState.countInMinute += 1;
      const traceId = newPageTraceId();
      void pageErrorCore().then((core) => {
        let frames = [];
        try { frames = core ? core.extractStackFrames(err, location.origin) : []; } catch { frames = []; }
        const body = {
          entries: [{
            kind: str(kind, 'error').slice(0, 24) || 'error',
            message: msg,
            traceId,
            ...(frames.length ? { frames } : {}),
          }],
        };
        return fetch(ERROR_REPORT_ENDPOINT, {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', ...(traceId ? { 'x-b3-traceid': traceId } : {}) },
          body: JSON.stringify(body),
        }).catch(() => {});
      }).catch(() => {});
    } catch { /* 错误上报自身绝不抛错 */ }
  }

  function newPageTraceId() {
    try {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    } catch { return ''; }
  }

  function installPageErrorReporting() {
    window.addEventListener('error', (ev) => {
      reportPageError('error', ev.error || ev.message || 'script error');
    });
    window.addEventListener('unhandledrejection', (ev) => {
      reportPageError('unhandledrejection', ev.reason || 'unhandled rejection');
    });
  }

  const TERMINAL_JOB_STATES = new Set(['passed', 'failed', 'blocked', 'cancelled']);
  const TERMINAL_UNIT_STATES = new Set(['passed', 'failed', 'blocked', 'cancelled']);
  const ACTIVE_UNIT_STATES = new Set(['running', 'reserved', 'committing']);

  const JOB_STATUS_META = {
    queued: { label: '排队中', cls: 'b-queued' },
    running: { label: '运行中', cls: 'b-running' },
    passed: { label: '已通过', cls: 'b-passed' },
    failed: { label: '失败', cls: 'b-failed' },
    blocked: { label: '已阻塞', cls: 'b-blocked' },
    cancelled: { label: '已取消', cls: 'b-cancelled' },
  };

  const UNIT_STATE_META = {
    pending: { label: '待派发', cls: 'b-pending', legend: '待派发' },
    reserved: { label: '已预留', cls: 'b-reserved', legend: '已预留' },
    running: { label: '执行中', cls: 'b-running', legend: '执行中' },
    committing: { label: '结算中', cls: 'b-committing', legend: '结算中' },
    passed: { label: '已通过', cls: 'b-passed', legend: '通过' },
    failed: { label: '失败', cls: 'b-failed', legend: '失败' },
    blocked: { label: '阻塞', cls: 'b-blocked', legend: '阻塞' },
    cancelled: { label: '已取消', cls: 'b-cancelled', legend: '已取消' },
  };

  const COUNT_KEYS = ['pending', 'reserved', 'running', 'committing', 'passed', 'failed', 'blocked', 'cancelled'];
  const BAR_ORDER = ['passed', 'failed', 'blocked', 'cancelled', 'running', 'committing', 'reserved', 'pending'];
  const LEGEND_BASE = ['passed', 'failed', 'blocked', 'cancelled', 'running'];

  const KIND_LABELS = {
    tooling: '工具链测试',
    'game-unit': '游戏单测',
    'server-unit': '服务端单测',
    'game-e2e': '端到端测试',
    docs: '文档检查',
    'browser-check': '浏览器自检',
    voice: '语音检查',
    'server-typecheck': '服务端类型检查',
    'game-build': '游戏构建',
    'test-hub': 'TestHub 测试',
  };

  const ALERT_LABELS = {
    OFFLINE: '执行节点离线，任务租约等待释放',
    NO_OUTPUT: '进程连续超过 120 秒无输出',
    START_DELAY: '启动确认超过 30 秒未完成',
    NO_CLIENTS: '无在线可用执行客户端',
    DISPATCH_DELAY: '存在空闲容量但派发延迟超过 60 秒',
  };

  const REASON_LABELS = {
    disabled: '已停用派单',
    'not-ready': '节点未就绪',
    'session-ended': '宿主会话已结束',
    'awaiting-snapshot': '等待首次心跳快照',
    'coordinator-restarted': '协调端重启，待重新同步',
    'snapshot-stale': '心跳快照过期',
    'health probe failed 3 times': '健康检查连续失败',
  };

  const DELIVERY_LABELS = {
    auto: '自动投递',
    hub: 'Hub 拉取',
    seed: '本地种子',
  };

  const GPU_KIND_META = {
    discrete: { label: '独显', cls: 'gpu-kind-discrete' },
    integrated: { label: '集显', cls: 'gpu-kind-integrated' },
    virtual: { label: '虚拟显卡', cls: 'gpu-kind-virtual' },
    unknown: { label: '显卡', cls: 'gpu-kind-unknown' },
  };
  const CAM_KIND_META = {
    physical: { label: '物理摄像头', cls: 'gpu-kind-discrete' },
    virtual: { label: '虚拟摄像头', cls: 'gpu-kind-virtual' },
    none: { label: '无摄像头', cls: 'gpu-kind-unknown' },
  };

  const FAILURE_KIND_LABELS = {
    product: '产品断言失败',
    infra: '基础设施失败',
  };

  const UNIT_STATE_SORT_RANK = {
    failed: 0, blocked: 1, running: 2, committing: 3, reserved: 4, pending: 5, cancelled: 6, passed: 7,
  };

  const state = {
    data: null,
    loadedOnce: false,
    lastFetchAt: 0,
    failures: 0,
    lastError: '',
    inflight: null,
    nextTimer: null,
    nextRunAt: 0,
    userPaused: false,
    followLatest: true,
    selectedJobId: null,
    jobSearch: '',
    jobStatusFilter: 'all',
    batchListCollapsed: false,
    unitMachine: 'all',
    unitStatus: 'all',
    unitKind: 'all',
    unitSort: 'default',
    unitQuery: '',
    unitLimit: DEFAULT_UNIT_LIMIT,
    activeExpandedAll: false,
    failExpandedAll: false,
    expandedUnits: new Set(),
  };

  let currentJob = null;
  let lastDetailJobId = null;
  let lastFilteredUnits = [];
  let currentParentId = null;
  let currentWaitingId = null;
  let toastTimer = null;

  const viewerLatency = { samples: [], inflight: false };

  const els = {};
  const optionSigMap = new WeakMap();

  // 统一管理员登录后沿用同源 Basic 认证，不再单独维护或输入 adminToken
  let activeModal = null;
  let runsMachineSig = '';
  let runsKindSig = '';
  let runsSearchDebounce = null;
  const runsState = {
    machineKind: 'all',
    machine: 'all',
    status: 'all',
    kind: 'all',
    q: '',
    offset: 0,
    total: 0,
    items: [],
    loaded: false,
    loading: false,
    inflight: null,
    rerunAfter: false,
    error: '',
    expanded: new Set(),
  };

  function $(id) { return document.getElementById(id); }

  function num(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function numOr0(value) {
    const n = num(value);
    return n !== null && n > 0 ? n : 0;
  }

  function countOf(value) {
    if (Array.isArray(value)) return value.length;
    return numOr0(value);
  }

  function str(value, fallback = '') {
    return value === null || value === undefined ? fallback : String(value);
  }

  function selectionTouches(node) {
    if (!node || !node.isConnected) return false;
    try {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
      for (let i = 0; i < sel.rangeCount; i += 1) {
        if (sel.getRangeAt(i).intersectsNode(node)) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  function setText(node, value) {
    if (!node) return;
    const next = str(value);
    if (node.textContent !== next && !selectionTouches(node)) node.textContent = next;
  }

  function setHidden(node, hide) {
    if (node && node.hidden !== Boolean(hide)) node.hidden = Boolean(hide);
  }

  function setAttr(node, name, value) {
    if (!node) return;
    const next = str(value);
    if (node.getAttribute(name) !== next) node.setAttribute(name, next);
  }

  function setClass(node, cls) {
    if (node && node.getAttribute('class') !== cls) node.setAttribute('class', cls);
  }

  function toggleClass(node, cls, on) {
    if (!node) return;
    const want = Boolean(on);
    if (node.classList.contains(cls) !== want) node.classList.toggle(cls, want);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = str(text);
    return node;
  }

  function iconSvg(name, className) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', className ? `icon ${className}` : 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  function syncChildren(parent, nodes) {
    const wanted = new Set(nodes);
    for (const child of Array.from(parent.childNodes)) {
      if (!wanted.has(child) && !selectionTouches(child)) parent.removeChild(child);
    }
    let prev = null;
    for (const node of nodes) {
      const expected = prev ? prev.nextSibling : parent.firstChild;
      if (expected !== node && !selectionTouches(node)) {
        parent.insertBefore(node, prev ? prev.nextSibling : parent.firstChild);
      }
      prev = node;
    }
  }

  function createKeyedView(container, createItem) {
    const cache = new Map();
    return {
      render(rows, keyOf, updateItem, extraNodes = []) {
        const keep = new Set();
        const nodes = [];
        for (const row of rows) {
          const key = String(keyOf(row));
          keep.add(key);
          let item = cache.get(key);
          if (!item) {
            item = createItem(row, key);
            item.key = key;
            cache.set(key, item);
          }
          updateItem(item, row, key);
          nodes.push(item.root);
        }
        for (const [key, item] of cache) {
          if (!keep.has(key)) {
            item.root.remove();
            cache.delete(key);
          }
        }
        syncChildren(container, [...nodes, ...extraNodes]);
      },
      get(key) { return cache.get(String(key)); },
      clear() {
        for (const item of cache.values()) item.root.remove();
        cache.clear();
      },
    };
  }

  function syncOptions(select, options, currentValue) {
    const normalized = options.slice();
    if (currentValue && !normalized.some((o) => o.value === currentValue)) {
      normalized.push({ value: currentValue, label: currentValue });
    }
    const sig = normalized.map((o) => `${o.value}\u0000${o.label}`).join('\u0001');
    if (optionSigMap.get(select) !== sig) {
      const frag = document.createDocumentFragment();
      for (const o of normalized) {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label;
        frag.appendChild(opt);
      }
      select.replaceChildren(frag);
      optionSigMap.set(select, sig);
    }
    if (select.value !== currentValue) select.value = currentValue;
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function fmtClock(ms) {
    if (num(ms) === null) return '—';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '—';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function fmtFullTime(ms) {
    if (num(ms) === null) return '—';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtClock(ms)}`;
  }

  function fmtAgo(ms) {
    if (num(ms) === null || ms < 0) return '刚刚';
    const sec = Math.floor(ms / 1000);
    if (sec < 4) return '刚刚';
    if (sec < 60) return `${sec} 秒前`;
    if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
    return `${Math.floor(sec / 86400)} 天前`;
  }

  function fmtDurMs(ms) {
    if (num(ms) === null || ms < 0) return '—';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
    const totalSec = Math.floor(ms / 1000);
    if (totalSec < 3600) return `${Math.floor(totalSec / 60)}m${pad2(totalSec % 60)}s`;
    return `${Math.floor(totalSec / 3600)}h${pad2(Math.floor((totalSec % 3600) / 60))}m`;
  }

  function fmtEtaSeconds(sec) {
    if (num(sec) === null || sec < 0) return '—';
    if (sec <= 0) return '即将完成';
    const s = Math.ceil(sec);
    if (s < 60) return `约 ${s} 秒`;
    if (s < 3600) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return r ? `约 ${m} 分 ${r} 秒` : `约 ${m} 分钟`;
    }
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m ? `约 ${h} 小时 ${m} 分` : `约 ${h} 小时`;
  }

  // 耗时是已发生的跨度（运行中为截至当前的跨度），绝不能复用 ETA 的「即将完成」文案；0ms 显示「0 秒」
  function fmtSpanMs(ms) {
    if (num(ms) === null || ms < 0) return '—';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec} 秒`;
    if (sec < 3600) {
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      return r ? `${m} 分 ${r} 秒` : `${m} 分钟`;
    }
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }

  function dashVal(value) {
    return value === null || value === undefined || value === '' ? '—' : String(value);
  }

  function fmtDurationCn(ms) {
    if (num(ms) === null || ms < 0) return '-';
    const totalSec = Math.floor(ms / 1000);
    if (totalSec < 60) return `${totalSec}秒`;
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    if (min < 60) return `${min}分${sec}秒`;
    const hr = Math.floor(min / 60);
    const restMin = min % 60;
    return restMin ? `${hr}小时${restMin}分` : `${hr}小时`;
  }

  function fmtDateTimeLocal(value) {
    const ms = typeof value === 'number' ? value : Date.parse(str(value));
    if (!Number.isFinite(ms)) return '—';
    const d = new Date(ms);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay ? fmtClock(ms) : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtClock(ms)}`;
  }

  function safeGithubUrl(url) {
    if (typeof url !== 'string') return '';
    const trimmed = url.trim();
    return trimmed.startsWith('https://github.com/') ? trimmed : '';
  }

  function makeGithubLink(text) {
    const a = el('a', 'ga-link', text || '查看 ↗');
    setAttr(a, 'target', '_blank');
    setAttr(a, 'rel', 'noopener noreferrer');
    return a;
  }

  function makeExternalLinkBtn(url, label) {
    const href = safeGithubUrl(url);
    if (!href) return null;
    const a = el('a', 'link-btn', label || '查看 ↗');
    setAttr(a, 'href', href);
    setAttr(a, 'target', '_blank');
    setAttr(a, 'rel', 'noopener noreferrer');
    return a;
  }

  function updateGithubLink(a, url) {
    if (!a) return;
    const href = safeGithubUrl(url);
    if (href) {
      setAttr(a, 'href', href);
      setHidden(a, false);
    } else {
      if (a.hasAttribute('href')) a.removeAttribute('href');
      setHidden(a, true);
    }
  }

  function shortSha(sha) {
    const s = str(sha);
    return s ? s.slice(0, 8) : '—';
  }

  function shortId(id) {
    const s = str(id);
    return s ? s.slice(0, 8) : '—';
  }

  function splitPath(p) {
    const s = str(p);
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    if (idx < 0) return { dir: '', base: s };
    return { dir: s.slice(0, idx + 1), base: s.slice(idx + 1) };
  }

  function kindLabel(kind) {
    const k = str(kind);
    return KIND_LABELS[k] || k || '—';
  }

  function unitFiles(u) {
    if (Array.isArray(u.files) && u.files.length) {
      return u.files.filter((f) => f !== null && f !== undefined && f !== '').map((f) => String(f));
    }
    return u.file !== null && u.file !== undefined && u.file !== '' ? [String(u.file)] : [];
  }

  function primaryFile(u) {
    const files = unitFiles(u);
    if (files.length) return files[0];
    return str(u.file || KIND_LABELS[u.kind] || u.kind || '—');
  }

  function unitKey(u, index) {
    const id = str(u.unitId);
    return id || `idx:${index}`;
  }

  function unitStateInfo(u) {
    const st = str(u.state);
    if (st === 'running' && u.started === false) {
      return { label: '启动中', cls: 'b-running', key: 'running' };
    }
    const meta = UNIT_STATE_META[st];
    return meta
      ? { label: meta.label, cls: meta.cls, key: st }
      : { label: st || '未知', cls: 'b-muted', key: st || 'unknown' };
  }

  function jobStatusMeta(status, paused = false) {
    if (paused && !TERMINAL_JOB_STATES.has(str(status))) return { label: '暂停派发', cls: 'b-muted' };
    const st = str(status);
    return JOB_STATUS_META[st] || { label: st || '未知', cls: 'b-muted' };
  }

  function waitingForOf(job) {
    if (!job || TERMINAL_JOB_STATES.has(str(job.status))) return '';
    const id = typeof job.waitingFor === 'string' ? job.waitingFor.trim() : '';
    return id && id !== str(job.id) ? id : '';
  }

  function visibleAlertsOf(job) {
    const raw = Array.isArray(job && job.alerts) ? job.alerts : [];
    if (!waitingForOf(job)) return raw;
    return raw.filter((a) => str(a && typeof a === 'object' ? a.code : a) !== 'NO_CLIENTS');
  }

  function inputsOf(job) {
    const out = [];
    if (Array.isArray(job.inputs) && job.inputs.length) {
      for (const item of job.inputs) {
        if (!item || typeof item !== 'object') continue;
        const branch = str(item.branch);
        const sha = str(item.sha);
        if (branch || sha) out.push({ branch, sha });
      }
      if (out.length) return out.slice(0, 40);
    }
    const seen = new Set();
    const units = Array.isArray(job.units) ? job.units : [];
    for (const u of units) {
      const branch = str(u.branch);
      const sha = str(u.sha);
      const k = `${branch}\u0000${sha}`;
      if ((branch || sha) && !seen.has(k)) {
        seen.add(k);
        out.push({ branch, sha });
        if (out.length >= 40) break;
      }
    }
    return out;
  }

  function normalizeCounts(job) {
    const units = Array.isArray(job.units) ? job.units : [];
    const c = { pending: 0, reserved: 0, running: 0, committing: 0, passed: 0, failed: 0, blocked: 0, cancelled: 0 };
    let total = num(job.total);
    const hasCounts = job.counts && typeof job.counts === 'object';
    const useUnits = units.length > 0 && (total === null || total === units.length || !hasCounts);
    if (useUnits) {
      for (const u of units) {
        const st = str(u.state);
        if (Object.prototype.hasOwnProperty.call(c, st)) c[st] += 1;
        else c.pending += 1;
      }
      if (total === null) total = units.length;
    } else {
      const src = hasCounts ? job.counts : {};
      for (const k of COUNT_KEYS) c[k] = numOr0(src[k]);
    }
    const done = c.passed + c.failed + c.blocked + c.cancelled;
    const sum = done + c.pending + c.running + c.reserved + c.committing;
    if (total === null || total < sum) total = sum;
    return { ...c, total, done };
  }

  function unitProgressOf(u) {
    const p = u && u.progress;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    const total = num(p.total);
    const passed = num(p.passed);
    const failed = num(p.failed);
    const skipped = num(p.skipped);
    if (total === null || total <= 0 || passed === null || failed === null || skipped === null) return null;
    if (passed < 0 || failed < 0 || skipped < 0 || passed + failed + skipped > total) return null;
    const current = typeof p.current === 'string' ? p.current : '';
    return { total, passed, failed, skipped, done: Math.min(total, passed + failed + skipped), current };
  }

  function aggregateUnitProgress(job) {
    const units = Array.isArray(job && job.units) ? job.units : [];
    let count = 0, total = 0, passed = 0, failed = 0, skipped = 0;
    for (const u of units) {
      const p = unitProgressOf(u);
      if (!p) continue;
      count += 1;
      total += p.total;
      passed += p.passed;
      failed += p.failed;
      skipped += p.skipped;
    }
    if (!count || total <= 0) return null;
    const unitTotal = Math.max(num(job.total) ?? units.length, count);
    return { count, unitTotal, total, passed, failed, skipped, done: Math.min(total, passed + failed + skipped) };
  }

  async function copyText(text, label) {
    const value = str(text);
    if (!value) return;
    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      let ta = null;
      try {
        const sel = window.getSelection();
        const ranges = [];
        if (sel) {
          for (let i = 0; i < sel.rangeCount; i += 1) ranges.push(sel.getRangeAt(i).cloneRange());
        }
        ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
        ta = null;
        if (sel) {
          sel.removeAllRanges();
          for (const r of ranges) sel.addRange(r);
        }
      } catch {
        ok = false;
      } finally {
        if (ta) ta.remove();
      }
    }
    showToast(ok ? `已复制${label ? `（${label}）` : ''}` : '自动复制失败，请手动选中复制');
  }

  function showToast(message) {
    if (!els.toast) return;
    setText(els.toast, message);
    setHidden(els.toast, false);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => setHidden(els.toast, true), 2000);
  }

  function makeCopyIconBtn(getValue, label) {
    const btn = el('button', 'copy-mini');
    btn.type = 'button';
    btn.title = `复制${label}`;
    btn.setAttribute('aria-label', `复制${label}`);
    btn.appendChild(iconSvg('copy'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyText(typeof getValue === 'function' ? getValue() : getValue, label);
    });
    return btn;
  }

  // ---------- 节点渲染（物理机 / GA 统一机器抽象分组） ----------
  let physicalNodeViews = null;
  let gaNodeViews = null;

  function filterUnitsByMachine(machineId) {
    if (!currentJob || !machineId) return;
    state.unitMachine = machineId;
    state.unitLimit = DEFAULT_UNIT_LIMIT;
    renderUnits(currentJob);
    scrollToUnitsCard();
  }

  function makeFilterMachineButton(root) {
    const btn = el('button', 'link-btn', '批次内筛选');
    btn.type = 'button';
    btn.title = '在当前选中批次的单元明细里只看这台机器';
    btn.addEventListener('click', () => filterUnitsByMachine(root.dataset.machineId || ''));
    return btn;
  }

  function buildNodeActions(root) {
    const actions = el('div', 'node-actions');
    const filterBtn = makeFilterMachineButton(root);
    const runsBtn = el('button', 'btn btn-xs btn-outline node-act-btn', '记录');
    runsBtn.type = 'button';
    runsBtn.title = '在左侧批次列表中筛选这台机器执行过的批次';
    runsBtn.addEventListener('click', () => openRunsForMachine(root.dataset.machineId || ''));
    const setBtn = el('button', 'btn btn-xs btn-outline node-act-btn node-set-btn');
    setBtn.type = 'button';
    setBtn.title = '修改备注、派单策略、标签与 CPU 预算';
    setBtn.append(iconSvg('settings'), el('span', '', '设置'));
    setBtn.addEventListener('click', () => openNodeSettings(root.dataset.machineId || ''));
    const cliCfgBtn = el('button', 'btn btn-xs btn-outline node-act-btn node-cli-cfg-btn', '分发配置');
    cliCfgBtn.type = 'button';
    cliCfgBtn.title = '由 Hub 把 cli.json（url + adminToken）安全分发到本机 ~/.testhub/cli.json，分发成功后本机 agent 可直接使用 cli.mjs';
    cliCfgBtn.addEventListener('click', () => distributeCliConfig(root.dataset.machineId || '', cliCfgBtn));
    actions.append(filterBtn, runsBtn, cliCfgBtn, setBtn);
    return { actions, filterBtn, cliCfgBtn };
  }

  function makeGpuLine() {
    const line = el('div', 'node-sub-line node-gpu-line');
    const text = el('span', 'node-gpu-text', '显卡：待上报');
    const badge = el('span', 'gpu-kind-chip gpu-kind-unknown', '显卡');
    line.append(text, badge);
    return { line, text, badge };
  }

  function updateGpuLine(gpuLineObj, node, placeholder) {
    if (!gpuLineObj) return;
    const gpu = node && node.gpu && typeof node.gpu === 'object' ? node.gpu : null;
    const model = gpu ? str(gpu.model).trim() : '';
    if (!model) {
      setText(gpuLineObj.text, placeholder ? '显卡：TestAgent 上线后上报' : '显卡：待上报（新版 TestAgent 上线后显示型号）');
      setHidden(gpuLineObj.badge, true);
      return;
    }
    const kindKey = GPU_KIND_META[gpu.kind] ? gpu.kind : 'unknown';
    const meta = GPU_KIND_META[kindKey];
    setText(gpuLineObj.text, `显卡：${model}`);
    setText(gpuLineObj.badge, meta.label);
    setClass(gpuLineObj.badge, `gpu-kind-chip ${meta.cls}`);
    setHidden(gpuLineObj.badge, false);
    gpuLineObj.line.title = `显卡型号：${model} · 分类：${meta.label}`;
  }

  function makeCameraLine() {
    const line = el('div', 'node-sub-line node-cam-line');
    const text = el('span', 'node-cam-text', '摄像头：待上报');
    const badge = el('span', 'gpu-kind-chip gpu-kind-unknown', '摄像头');
    line.append(text, badge);
    return { line, text, badge };
  }

  function updateCameraLine(camLineObj, node) {
    if (!camLineObj) return;
    const cam = node && node.camera && typeof node.camera === 'object' ? node.camera : null;
    const model = cam ? str(cam.model).trim() : '';
    if (!cam || !model) {
      setText(camLineObj.text, '摄像头：待上报（新版 TestAgent 上线后显示）');
      setHidden(camLineObj.badge, true);
      setHidden(camLineObj.line, false);
      return;
    }
    const meta = CAM_KIND_META[cam.kind] ?? CAM_KIND_META.none;
    const countText = cam.kind === 'none' ? '' : (Number.isInteger(cam.count) && cam.count > 1 ? ` ×${cam.count}` : '');
    const sessionNote = cam.interactive === false ? '（Session 0 非交互会话）' : '';
    setText(camLineObj.text, `摄像头：${cam.kind === 'none' ? '无物理摄像头' : model}${countText}`);
    setText(camLineObj.badge, meta.label);
    setClass(camLineObj.badge, `gpu-kind-chip ${meta.cls}`);
    setHidden(camLineObj.badge, false);
    setHidden(camLineObj.line, false);
    camLineObj.line.title = `摄像头：${model} · ${meta.label}${sessionNote}`;
  }

  function machineKindOf(node) {
    return node && node.machineKind === 'ga' ? 'ga' : 'physical';
  }

  function createNodeCard(node, key) {
    const root = el('article', 'node-card');
    const top = el('div', 'node-top');
    const idWrap = el('div', 'node-id-wrap');
    const dot = el('span', 'node-dot dot-off');
    dot.setAttribute('aria-hidden', 'true');
    const name = el('span', 'node-name', key);
    const remarkTag = el('span', 'node-remark-tag');
    setHidden(remarkTag, true);
    idWrap.append(dot, name, remarkTag);
    const badges = el('div', 'node-badges');
    const onlineBadge = el('span', 'status-badge b-muted');
    const policyBadge = el('span', 'status-badge b-muted');
    badges.append(onlineBadge, policyBadge);
    top.append(idWrap, badges);

    const cpu = el('div', 'node-cpu');
    const cpuHead = el('div', 'node-cpu-head');
    const cpuLabel = el('span', 'node-cpu-label', 'CPU 占用');
    const cpuVal = el('strong', 'node-cpu-val mono');
    cpuHead.append(cpuLabel, cpuVal);
    const meter = el('div', 'cpu-meter');
    meter.title = '竖线参考：75% 目标上限 / 90% 紧急线';
    const meterFill = el('div', 'cpu-meter-fill lv-ok');
    meter.appendChild(meterFill);
    const cpuSub = el('div', 'node-cpu-sub');
    cpu.append(cpuHead, meter, cpuSub);

    const stats = el('div', 'node-stats');
    const makeStat = (label) => {
      const cell = el('div', 'node-stat');
      const val = el('span', 'ns-val');
      const lab = el('span', 'ns-label', label);
      cell.append(val, lab);
      return { cell, val, lab };
    };
    const sRun = makeStat('执行槽');
    const sRes = makeStat('预留槽');
    const sFree = makeStat('空闲槽');
    stats.append(sRun.cell, sRes.cell, sFree.cell);

    const resources = el('div', 'node-stats node-resources');
    const sMem = makeStat('内存 可用/总量');
    const sDisk = makeStat('磁盘 剩余/总量');
    sMem.val.classList.add('ns-val-sm');
    sDisk.val.classList.add('ns-val-sm');
    resources.append(sMem.cell, sDisk.cell);

    const labelsLine = el('div', 'node-labels');
    const foot = el('div', 'node-foot');
    const reason = el('span', 'node-reason');
    const delivery = el('span', 'node-delivery');
    foot.append(reason, delivery);

    const subtype = el('div', 'node-subtype');
    const gpu = makeGpuLine();
    const cam = makeCameraLine();
    const versionLine = el('div', 'node-sub-line node-agent-version');
    const versionText = el('span', 'node-version-text', '版本：待上报');
    const cliCfgLine = el('span', 'node-cli-config-line');
    const cliCfgBadge = el('span', 'status-badge b-muted', '未分发');
    const cliCfgText = el('span', 'node-cli-config-text', 'cli.json');
    cliCfgLine.append(cliCfgBadge, cliCfgText);
    versionLine.append(versionText, cliCfgLine);
    const cleanupLine = el('div', 'node-sub-line node-cleanup-line');
    const cleanupText = el('span', 'node-cleanup-text', '');
    cleanupLine.append(cleanupText);
    const cpuModelLine = el('div', 'node-sub-line node-cpu-model');
    const latencyLine = el('div', 'node-sub-line node-latency-line');
    const latencyText = el('span', 'node-latency-text', '延迟：待统计');
    latencyLine.append(latencyText);
    const gaLine = el('div', 'node-sub-line node-ga-info');
    const gaRunLine = el('div', 'node-sub-line node-ga-run');
    const gaRunText = el('span', 'node-ga-run-text');
    const gaRunLink = makeGithubLink('查看');
    gaRunLine.append(gaRunText, gaRunLink);
    const budgetLine = el('div', 'node-sub-line node-budget');
    const workDirLine = el('div', 'node-sub-line node-work-dir');
    subtype.append(cpuModelLine, latencyLine, gpu.line, cam.line, versionLine, cleanupLine, gaLine, gaRunLine, budgetLine, workDirLine);

    const { actions, filterBtn, cliCfgBtn } = buildNodeActions(root);
    root.dataset.machineId = key;
    root.append(top, cpu, stats, resources, foot, labelsLine, subtype, actions);
    return {
      root, dot, name, remarkTag, onlineBadge, policyBadge, cpuVal, meterFill, cpuSub,
      runVal: sRun.val, resVal: sRes.val, freeVal: sFree.val, memVal: sMem.val, diskVal: sDisk.val, diskLab: sDisk.lab,
      labelsLine, reason, delivery, actions, filterBtn,
      cliCfgBtn, cliCfgLine, cliCfgBadge, cliCfgText,
      subtype, cpuModelLine, latencyLine, latencyText, gpuLine: gpu.line, gpuText: gpu.text, gpuBadge: gpu.badge,
      camLine: cam.line, camText: cam.text, camBadge: cam.badge, versionLine, versionText, cleanupLine, cleanupText, budgetLine, workDirLine, gaLine, gaRunLine, gaRunText, gaRunLink,
    };
  }

  function updateNodeCard(item, node, key, ctx) {
    if (node && node.displayOnly === true) {
      setClass(item.root, 'node-card');
      renderDisplayOnlyNodeCard(item, node);
      return;
    }
    delete item.root.dataset.displayOnly;
    item.root.dataset.machineId = key;
    const isEnabled = node.enabled !== false;
    const online = node.online === true;
    const available = node.available === true;
    const runCount = countOf(node.running);
    const resCount = countOf(node.reserved);
    const freeCount = countOf(node.freeSlots);
    const draining = !isEnabled && (runCount + resCount > 0);
    const cpuVal = num(node.cpuPercent);
    const ageMs = num(node.snapshotAgeMs);

    setClass(item.root, `node-card${!isEnabled ? ' is-disabled' : ''}${isEnabled && !online ? ' is-offline' : ''}`);
    setClass(item.dot, `node-dot ${!isEnabled ? 'dot-disabled' : online ? 'dot-ok' : 'dot-off'}`);
    setText(item.name, key);

    setText(item.onlineBadge, online ? '在线' : '离线');
    setClass(item.onlineBadge, `status-badge ${online ? 'b-passed' : 'b-failed'}`);

    if (!isEnabled) {
      setHidden(item.policyBadge, false);
      setText(item.policyBadge, draining ? '禁用·收尾中' : '已禁用');
      setClass(item.policyBadge, `status-badge ${draining ? 'b-warn' : 'b-muted'}`);
    } else if (!online) {
      setHidden(item.policyBadge, true);
    } else if (runCount + resCount > 0) {
      setHidden(item.policyBadge, false);
      const runningLabel = `执行中 ${runCount + resCount}`;
      const canAddMore = available && freeCount > 0;
      setText(item.policyBadge, canAddMore ? `${runningLabel}·可补` : (available ? runningLabel : '执行中·停派'));
      setClass(item.policyBadge, `status-badge ${canAddMore ? 'b-running' : 'b-warn'}`);
    } else if (available && online) {
      setHidden(item.policyBadge, false);
      setText(item.policyBadge, freeCount > 0 ? '空闲·可派发' : '空闲·预算内保持');
      setClass(item.policyBadge, 'status-badge b-passed');
    } else {
      setHidden(item.policyBadge, false);
      setText(item.policyBadge, '空闲·暂不可派');
      setClass(item.policyBadge, 'status-badge b-muted');
    }

    setText(item.cpuVal, cpuVal === null ? '—' : `${Math.round(cpuVal)}%`);
    setClass(item.cpuVal, `node-cpu-val mono ${!online ? 'cpu-off' : cpuVal === null ? 'cpu-ok' : cpuVal >= 90 ? 'cpu-crit' : cpuVal >= 75 ? 'cpu-warn' : 'cpu-ok'}`);
    const pct = cpuVal === null ? 0 : Math.max(0, Math.min(100, cpuVal));
    const w = `${pct.toFixed(1)}%`;
    if (item.meterFill.style.width !== w) item.meterFill.style.width = w;
    setClass(item.meterFill, `cpu-meter-fill ${!online || cpuVal === null ? 'lv-off' : cpuVal >= 90 ? 'lv-crit' : cpuVal >= 75 ? 'lv-warn' : 'lv-ok'}`);

    const cpuCores = num(node.cpus);
    const coreSuffix = cpuCores !== null ? ` · ${cpuCores} 线程` : '';
    setText(item.cpuSub, (ageMs === null ? '暂无心跳快照' : `心跳 ${fmtDurMs(ageMs)} 前`) + coreSuffix);
    setText(item.runVal, String(runCount));
    setText(item.resVal, String(resCount));
    setText(item.freeVal, node.freeSlots === null || node.freeSlots === undefined ? '—' : String(freeCount));

    // 纯展示：内存、TestAgent 工作目录所在盘剩余空间、标签；不参与任何前端或后端调度逻辑
    const memFreeMb = num(node.freeMemMb), memTotalMb = num(node.totalMemMb);
    setText(item.memVal, memFreeMb === null && memTotalMb === null ? '—'
      : `${memFreeMb === null ? '—' : (memFreeMb / 1024).toFixed(1)}G / ${memTotalMb === null ? '—' : (memTotalMb / 1024).toFixed(1)}G`);
    const diskFreeB = num(node.diskFreeBytes), diskTotalB = num(node.diskTotalBytes);
    const fmtGb = (b) => b === null ? '—' : (b >= 10737418240 ? String(Math.round(b / 1073741824)) : (b / 1073741824).toFixed(1)) + 'G';
    setText(item.diskVal, diskFreeB === null && diskTotalB === null ? '—' : `${fmtGb(diskFreeB)} / ${fmtGb(diskTotalB)}`);
    const driveRaw = str(node.diskDrive).trim();
    setText(item.diskLab, driveRaw ? `${driveRaw.replace(/[\\/]+$/, '')} 盘 剩余/总量` : '工作盘 剩余/总量');
    item.diskVal.title = diskFreeB !== null ? `可用 ${Math.round(diskFreeB / 1048576)} MB` : '';
    item.memVal.title = memFreeMb !== null ? `可用 ${Math.round(memFreeMb)} MB` : '';
    const labelList = Array.isArray(node.labels) ? node.labels.filter((l) => typeof l === 'string' && l) : [];
    const hasMultiLabel = labelList.includes('multi-instance');
    const multiAllowed = typeof node.multiInstance === 'boolean'
      ? node.multiInstance
      : (hasMultiLabel && (!ctx.cpuBudget || ctx.cpuBudget.enabled !== false));
    setHidden(item.labelsLine, labelList.length === 0 && ctx.kind === 'ga');
    setText(item.labelsLine, labelList.length
      ? `标签：${labelList.join('、')}${multiAllowed ? '（多实例）' : ''}`
      : '单实例运行');

    let reasonText = '';
    const reasonRaw = str(node.reason);
    if (!isEnabled) reasonText = draining ? '已停派，等待在途任务收尾' : '已停派，不计入容量';
    else if (!online) reasonText = ageMs === null ? '未收到客户端心跳' : `离线，最后心跳 ${fmtDurMs(ageMs)} 前`;
    else if (reasonRaw) reasonText = REASON_LABELS[reasonRaw] || reasonRaw;
    else reasonText = available ? '可正常接单派发' : '在线但暂不可接单';
    setText(item.reason, reasonText);
    item.reason.title = reasonRaw || reasonText;

    const deliveryRaw = str(node.delivery || 'auto');
    const mode = ({ hub: '服务端分发', auto: '自动', seed: '本机种子' })[deliveryRaw] ?? deliveryRaw;
    const transportLabel = str(node.transport).trim() ? 'Socket.IO' : '';
    setText(item.delivery, [mode, transportLabel, node.online && node.elevated ? '管理员' : ''].filter(Boolean).join(' · '));
    item.delivery.title = `投递方式：${DELIVERY_LABELS[deliveryRaw] || deliveryRaw}`;

    setHidden(item.actions, false);
    setHidden(item.cliCfgBtn, false);
    setHidden(item.filterBtn, !currentJob);

    // 备注直接展示在标题旁；未设置时隐藏不占位
    const remarkRaw = node.remark === null || node.remark === undefined ? '' : str(node.remark).trim();
    setHidden(item.remarkTag, !remarkRaw);
    setText(item.remarkTag, remarkRaw);
    item.remarkTag.title = remarkRaw ? `备注：${remarkRaw}` : '';

    const cpuModelRaw = node.cpuModel && str(node.cpuModel).trim() ? str(node.cpuModel).trim() : '';
    const cpuModelText = cpuModelRaw ? `CPU：${cpuModelRaw}` : (ctx.kind === 'ga' ? 'CPU：待回收' : 'CPU：待上报');
    setText(item.cpuModelLine, cpuModelText + (cpuCores !== null ? ` · ${cpuCores} 线程` : ''));
    item.cpuModelLine.title = cpuModelRaw ? `CPU 型号：${cpuModelRaw} · 逻辑线程数：${cpuCores !== null ? cpuCores : '未知'}` : cpuModelText;
    updateGpuLine({ line: item.gpuLine, text: item.gpuText, badge: item.gpuBadge }, node, false);
    if (ctx.kind === 'ga' || machineKindOf(node) === 'ga') {
      setHidden(item.camLine, true);
      setHidden(item.versionLine, true);
      setHidden(item.cleanupLine, true);
      setHidden(item.cliCfgLine, true);
      setHidden(item.latencyLine, true);
    } else {
      setHidden(item.cliCfgLine, false);
      setHidden(item.latencyLine, false);
      const latencyRaw = num(node.latencyMs);
      if (latencyRaw === null) {
        setText(item.latencyText, '延迟：待统计（心跳上报后显示平均）');
        item.latencyLine.title = '物理机 TestAgent 到 TestHub server 的平均往返延迟：TestAgent 上报心跳后按最近 10 次采样平均';
      } else {
        const latencyAvg = Math.max(0, Math.round(latencyRaw));
        setText(item.latencyText, `延迟：平均 ${latencyAvg} ms（本机→Hub${online ? '' : ' · 离线前'}）`);
        item.latencyLine.title = `物理机 TestAgent 到 TestHub server 的平均往返延迟：最近 10 次心跳采样均值 ${latencyAvg} ms${online ? '' : '（离线前最后一次统计）'}`;
      }
      updateCameraLine({ line: item.camLine, text: item.camText, badge: item.camBadge }, node);
      setHidden(item.versionLine, false);
      setHidden(item.cleanupLine, false);
      const cl = node && node.agentCleanup && typeof node.agentCleanup === 'object' ? node.agentCleanup : null;
      if (cl && typeof cl.at === 'string') {
        const dt = new Date(cl.at);
        const stamp = Number.isFinite(dt.getTime()) ? dt.toLocaleString('zh-CN', { hour12: false }) : cl.at.slice(0, 16);
        setText(item.cleanupText, `清理：${stamp} · 清 ${Number(cl.removedCount) || 0} 项${Number(cl.errors) ? ' · 异常 ' + Number(cl.errors) : ''}`);
        item.cleanupLine.title = `最近一次测试数据保留清理（${stamp}）：清理 ${Number(cl.removedCount) || 0} 个超期目录，异常 ${Number(cl.errors) || 0}；平时每 24 小时（一天）自动清理一次，改设置或手动立即清理会马上执行`;
      } else {
        setText(item.cleanupText, '清理：待 Hub 下发策略后执行');
        item.cleanupLine.title = 'TestAgent 收到 Hub 数据保留策略后执行超期测试数据清理并在此上报结果；平时每 24 小时（一天）自动清理一次';
      }
      const av = node && typeof node.agentVersion === 'string' ? node.agentVersion.trim() : '';
      setText(item.versionText, av ? `版本：${av.slice(0, 12)}` : '版本：待上报（自更新同步中）');
      item.versionLine.title = av ? `TestAgent 版本：${av}` : 'TestAgent 尚未上报版本（自更新同步到 Hub 版本后显示）';
      const cc = node && node.cliConfig && typeof node.cliConfig === 'object' ? node.cliConfig : null;
      const ccState = cc && typeof cc.state === 'string' ? cc.state : 'not-distributed';
      if (cc && cc.synced === true) {
        setText(item.cliCfgBadge, '✓ 已分发');
        setClass(item.cliCfgBadge, 'status-badge b-passed');
        setText(item.cliCfgBtn, '重新分发');
      } else if (ccState === 'dispatching' || ccState === 'pending') {
        setText(item.cliCfgBadge, '分发中…');
        setClass(item.cliCfgBadge, 'status-badge b-running');
        setText(item.cliCfgBtn, '分发配置');
      } else if (ccState === 'error') {
        setText(item.cliCfgBadge, '分发失败');
        setClass(item.cliCfgBadge, 'status-badge b-failed');
        setText(item.cliCfgBtn, '重试分发');
      } else {
        setText(item.cliCfgBadge, '未分发');
        setClass(item.cliCfgBadge, 'status-badge b-muted');
        setText(item.cliCfgBtn, '分发配置');
      }
      const ccTips = [
        cc && cc.synced === true ? 'cli.json 已由 Hub 分发并确认一致（✓ 已分发），本机 agent 可直接运行 cli.mjs' : 'cli.json 尚未完成分发；点击「分发配置」由 Hub 下发到 ~/.testhub/cli.json',
        cc && cc.path ? `路径：${cc.path}` : '',
        cc && cc.url ? `地址：${cc.url}` : '',
        cc && cc.appliedAt ? `最近写入：${cc.appliedAt}` : (cc && cc.lastDispatchedAt ? `最近下发：${cc.lastDispatchedAt}` : ''),
        cc && cc.error ? `错误：${cc.error}` : '',
      ].filter(Boolean).join('\n');
      item.cliCfgLine.title = ccTips;
      item.cliCfgBtn.title = ccTips;
    }
    const freeText = node.freeSlots === null || node.freeSlots === undefined ? '—' : String(node.freeSlots);

    setHidden(item.gaLine, true);
    setHidden(item.gaRunLine, true);
    updateGithubLink(item.gaRunLink, '');

    const nb = (node.cpuBudget && typeof node.cpuBudget === 'object') ? node.cpuBudget : ctx.cpuBudget;
    const hasBudget = Boolean(nb && typeof nb === 'object');
    setHidden(item.budgetLine, !hasBudget);
    if (hasBudget) {
      const weightVal = num(node.weight) !== null ? Number(node.weight) : 5;
      setText(item.budgetLine, `权重 ${weightVal} · 预算：目标 ${dashVal(nb.targetPercent)}% · 硬顶 ${dashVal(nb.hardCapPercent)}% · 上限 ${dashVal(nb.maxInstances)} 路`);
      item.budgetLine.title = `调度权重 ${weightVal}（默认 5，越大越优先） · 死区 ${dashVal(nb.deadbandPercent)}% · 扩路间隔 ${dashVal(nb.minExpandIntervalMs)} ms · 最小可用内存 ${dashVal(nb.minFreeMemMbPerInstance)} MB · 开关：${nb.enabled === false ? '关闭' : '开启'}`;
    } else {
      item.budgetLine.title = '';
    }
    const wd = node.workDir ? str(node.workDir).trim() : '';
    const wdIsCustom = Boolean(node && node.workDirCustom && str(node.workDirCustom).trim());
    setHidden(item.workDirLine, !wd);
    setText(item.workDirLine, wd ? `目录${wdIsCustom ? '（本机）' : ''}：${wd}` : '');
    item.workDirLine.title = wd
      ? (wdIsCustom ? `本机覆盖工作目录：${str(node.workDirCustom)}（TestAgent 实际上报：${wd}）` : `TestAgent 工作目录（全局默认或当前生效）：${wd}`)
      : '';
  }

  function renderDisplayOnlyNodeCard(item, node) {
    setText(item.name, 'AnZhi Server');
    setHidden(item.remarkTag, false);
    setText(item.remarkTag, '宿主机');
    item.remarkTag.title = 'AnZhi 服务器（Hub 所在宿主机）';
    setClass(item.dot, 'node-dot dot-ok');
    setHidden(item.onlineBadge, false);
    setText(item.onlineBadge, '在线');
    setClass(item.onlineBadge, 'status-badge b-passed');
    setHidden(item.policyBadge, false);
    setText(item.policyBadge, '仅展示·不接入');
    setHidden(item.cliCfgLine, true);
    setHidden(item.cliCfgBtn, true);
    setClass(item.policyBadge, 'status-badge b-muted');

    const cpuVal = num(node.cpuPercent);
    setText(item.cpuVal, cpuVal === null ? '—' : `${Math.round(cpuVal)}%`);
    setClass(item.cpuVal, `node-cpu-val mono ${cpuVal === null ? 'cpu-off' : cpuVal >= 90 ? 'cpu-crit' : cpuVal >= 75 ? 'cpu-warn' : 'cpu-ok'}`);
    if (item.meterFill) item.meterFill.style.width = `${cpuVal === null ? 0 : Math.max(0, Math.min(100, cpuVal)).toFixed(1)}%`;
    setClass(item.meterFill, `cpu-meter-fill ${cpuVal === null ? 'lv-off' : cpuVal >= 90 ? 'lv-crit' : cpuVal >= 75 ? 'lv-warn' : 'lv-ok'}`);
    const cpuCores = num(node.cpus);
    setText(item.cpuSub, '宿主机 CPU（Hub 所在机自采样）' + (cpuCores !== null ? ` · ${cpuCores} 线程` : ''));

    setText(item.runVal, '—');
    setText(item.resVal, '—');
    setText(item.freeVal, '—');
    const memFreeMb = num(node.freeMemMb), memTotalMb = num(node.totalMemMb);
    setText(item.memVal, `${memFreeMb === null ? '—' : (memFreeMb / 1024).toFixed(1)}G / ${memTotalMb === null ? '—' : (memTotalMb / 1024).toFixed(1)}G`);
    item.memVal.title = memFreeMb !== null ? `内存可用 ${Math.round(memFreeMb)} MB` : '';
    const diskFreeB = num(node.diskFreeBytes), diskTotalB = num(node.diskTotalBytes);
    const fmtDiskGb = (b) => b === null ? '—' : (b >= 10737418240 ? String(Math.round(b / 1073741824)) : (b / 1073741824).toFixed(1)) + 'G';
    setText(item.diskVal, diskFreeB === null && diskTotalB === null ? '—' : `${fmtDiskGb(diskFreeB)} / ${fmtDiskGb(diskTotalB)}`);
    const diskDriveRaw = str(node.diskDrive).trim() || 'D:';
    setText(item.diskLab, `${diskDriveRaw.replace(/[\\/]+$/, '')} 盘 剩余/总量`);
    const diskUsedPct = diskFreeB !== null && diskTotalB !== null && diskTotalB > 0 ? Math.round((1 - diskFreeB / diskTotalB) * 100) : null;
    item.diskVal.title = diskFreeB !== null ? `${diskDriveRaw} 可用 ${Math.round(diskFreeB / 1048576)} MB${diskUsedPct !== null ? `（已用 ${diskUsedPct}%）` : ''}` : '';

    setText(item.reason, str(node.note, '仅展示运行状况，不接入测试节点'));
    item.reason.title = str(node.note, '');
    setText(item.delivery, num(node.uptimeSeconds) !== null ? `Hub 进程运行 ${fmtSpanMs(num(node.uptimeSeconds) * 1000)}` : '');
    if (item.labelsLine) {
      setHidden(item.labelsLine, false);
      item.labelsLine.replaceChildren(el('span', 'node-sub-line', '仅显示状态 · 非测试节点 · 不接收任务'));
    }
    setHidden(item.actions, true);
    setHidden(item.filterBtn, true);
    setHidden(item.gaLine, true);
    setHidden(item.gaRunLine, true);
    setHidden(item.budgetLine, true);
    setHidden(item.workDirLine, false);
    setText(item.workDirLine, node.hubVersion ? `Hub 版本 ${str(node.hubVersion)}` : 'Hub 宿主机');
    setHidden(item.gpuLine, true);
    setHidden(item.camLine, true);
    setHidden(item.latencyLine, true);
    setHidden(item.versionLine, true);
    setHidden(item.cleanupLine, true);
    const cpuModelRaw = node.cpuModel && str(node.cpuModel).trim() ? str(node.cpuModel).trim() : '';
    setText(item.cpuModelLine, cpuModelRaw ? `CPU：${cpuModelRaw}` : 'CPU：待采样');
    item.cpuModelLine.title = cpuModelRaw;
    updateGpuLine({ line: item.gpuLine, text: item.gpuText, badge: item.gpuBadge }, {}, true);
    item.root.dataset.displayOnly = 'true';
  }

  function renderGaPoolSummary(github, fieldMissing) {
    if (!els.gaPoolSummary) return;
    if (!github || typeof github !== 'object') {
      const text = fieldMissing ? '未配置 GA（GitHub Actions 公开原生 CI）' : '未配置 GA（GitHub Actions 公开原生 CI）';
      if (!selectionTouches(els.gaPoolSummary)) els.gaPoolSummary.replaceChildren(el('div', 'ga-pool-line ga-pool-empty', text));
      return;
    }
    const w = github.weight !== undefined && github.weight !== null ? github.weight : 100;
    const mp = Number.isInteger(github.maxParallel) ? github.maxParallel : 5;
    const chips = el('div', 'ga-pool-chips');
    chips.append(
      el('span', 'ga-pill', `权重 ${w}`),
      el('span', 'ga-pill', `并发 ≤ ${mp}`),
      el('span', 'ga-pill ga-pill-mono', `${str(github.owner) || '—'}/${str(github.repo) || '—'} · ${dashVal(github.workflowId)}`),
      el('span', 'ga-pill ga-pill-mono', `ref ${dashVal(github.ref)}`),
      el('span', `ga-pill ${github.hasToken === true ? 'ga-pill-ok' : 'ga-pill-warn'}`, github.hasToken === true ? 'Token 已配置' : 'Token 未配置'),
    );
    const hwBlock = el('div', 'ga-pool-hw');
    const ci = state.data && state.data.githubCi && typeof state.data.githubCi === 'object' ? state.data.githubCi : null;
    const list = ci && Array.isArray(ci.hostSummaries) && ci.hostSummaries.length
      ? ci.hostSummaries.slice(0, 10)
      : (ci && ci.hostSummary && typeof ci.hostSummary === 'object' ? [ci.hostSummary] : []);
    hwBlock.appendChild(el('div', 'ga-pool-hw-head', list.length
      ? `实测硬件（最近 ${list.length} 组不同配置）`
      : '实测硬件（近 10 组不同配置，分配 GA 任务后自动回收显示）'));
    if (list.length) {
      const grid = el('div', 'ga-pool-hw-grid');
      list.forEach((h, idx) => {
        if (!h || typeof h !== 'object') return;
        const card = el('div', 'ga-pool-hw-item');
        card.title = `${str(h.cpuModel || '')} · ${str(h.gpu && h.gpu.model || '')}${num(h.sampleJobs) ? ` · 样本 Job ${num(h.sampleJobs)}` : ''}（#${idx + 1}）`;
        const subParts = [];
        if (num(h.cpus) !== null) subParts.push(`${num(h.cpus)} 线程`);
        if (num(h.memTotalMb) !== null) subParts.push(`内存 ${(num(h.memTotalMb) / 1024).toFixed(1)}G`);
        card.append(
          el('div', 'ga-pool-hw-cpu', shortCpuModel(h.cpuModel)),
          el('div', 'ga-pool-hw-sub', subParts.join(' · ') || '规格待同步'),
          el('div', 'ga-pool-hw-gpu', shortGpuLabel(h.gpu && h.gpu.model, h.gpu && h.gpu.kind)),
        );
        grid.appendChild(card);
      });
      if (grid.childNodes.length) hwBlock.appendChild(grid);
    }
    if (!selectionTouches(els.gaPoolSummary)) els.gaPoolSummary.replaceChildren(chips, hwBlock);
  }

  function renderNodes(data) {
    const rawNodes = Array.isArray(data.nodes) ? data.nodes.filter((n) => n && typeof n === 'object') : [];
    const nodeItems = rawNodes.map((n, i) => ({ node: n, key: str(n.machineId || `node-${i}`) }));
    nodeItems.sort((a, b) => a.key.localeCompare(b.key));

    const github = data.github && typeof data.github === 'object' ? data.github : null;
    const cpuBudget = data.cpuBudget && typeof data.cpuBudget === 'object' ? data.cpuBudget : null;

    const enabled = rawNodes.filter((n) => n.enabled !== false);
    const disabledCount = rawNodes.length - enabled.length;
    const onlineEnabled = enabled.filter((n) => n.online === true);
    const sumRunning = enabled.reduce((acc, n) => acc + countOf(n.running), 0);
    const sumReserved = enabled.reduce((acc, n) => acc + countOf(n.reserved), 0);
    const sumFree = onlineEnabled.reduce((acc, n) => acc + countOf(n.freeSlots), 0);
    const cpuValues = onlineEnabled.map((n) => num(n.cpuPercent)).filter((v) => v !== null);
    const avgCpu = cpuValues.length ? cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length : null;

    setText(els.capEnabled, `${enabled.length}/${rawNodes.length}`);
    setText(els.capOnline, String(onlineEnabled.length));
    setText(els.capRunning, String(sumRunning));
    setText(els.capReserved, String(sumReserved));
    setText(els.capFree, String(sumFree));
    setText(els.capCpu, avgCpu === null ? '—' : `${Math.round(avgCpu)}%`);
    setHidden(els.capDisabledChip, disabledCount === 0);
    setText(els.capDisabled, String(disabledCount));
    setText(els.footerNodeCount, `节点 ${rawNodes.length} 台（在线 ${onlineEnabled.length}）`);

    const physicalItems = [];
    const gaItems = [];
    for (const it of nodeItems) {
      if (machineKindOf(it.node) === 'ga') gaItems.push(it);
      else physicalItems.push(it);
    }

    const physicalOnline = physicalItems.filter((it) => it.node.online === true).length;
    setText(els.physicalGroupTitle, `物理机（${physicalItems.length} 台 · 在线 ${physicalOnline}）`);
    setText(els.gaGroupTitle, 'GA（GitHub 原生公开 CI）');

    renderGaPoolSummary(github, !Object.prototype.hasOwnProperty.call(data, 'github'));

    // AnZhi Server 展示卡：只排第一展示宿主机状况，不计入节点数/在线容量，不做节点接入与派单
    const displayOnlyItems = [];
    if (data.anzhiServer && typeof data.anzhiServer === 'object') {
      displayOnlyItems.push({ key: '__anzhi_server__', node: { ...data.anzhiServer, displayOnly: true } });
    }
    const gridItems = [...displayOnlyItems, ...physicalItems];

    const ctx = { github, cpuBudget };
    if (physicalNodeViews && els.physicalNodesGrid) {
      physicalNodeViews.render(
        gridItems,
        (it) => it.key,
        (item, it) => updateNodeCard(item, it.node, it.key, { ...ctx, kind: 'physical' }),
      );
    }
    if (gaNodeViews && els.gaNodesGrid) {
      gaNodeViews.render([], (it) => `${it.rowKind === 'slot' ? 'slot' : 'node'}:${it.key}`, () => {});
    }

    setHidden(els.physicalNodesEmpty, gridItems.length > 0);
    setHidden(els.gaNodesGrid, true);
    setHidden(els.gaNodesEmpty, true);
    setHidden(els.nodesEmpty, nodeItems.length > 0 || gridItems.length > 0);
    setText(els.nodesEmpty, '服务端未返回节点信息');
  }

  // CPU 型号短标签（去 (R)/(TM) 与 @ 频率尾缀，完整原文放 title）
  function shortCpuModel(model) {
    const raw = str(model || '').trim();
    if (!raw) return 'CPU 未知';
    return raw.replace(/\(R\)|\(TM\)/g, '').replace(/\s*CPU\s*@\s*[\d.]+\s*GHz/i, '').replace(/\s{2,}/g, ' ').trim() || raw;
  }

  // GPU 短标签（把冗长的「未检测到独立显卡（CPU/虚拟环境）」收敛成简洁标签，完整原文放 title）
  function shortGpuLabel(gpuModel, gpuKind) {
    const model = str(gpuModel || '').trim();
    const kind = str(gpuKind || '');
    if (!model) return 'GPU 待回收';
    if (kind === 'virtual' || /未检测到独立显卡|虚拟|^none$|unknown/i.test(model)) return '无独显（虚拟环境）';
    return `GPU ${shortCpuModel(model)}`;
  }

  function ciHostText(h) {
    if (!h || typeof h !== 'object') return '';
    const parts = [];
    if (h.cpuModel && str(h.cpuModel).trim()) parts.push(shortCpuModel(h.cpuModel));
    if (num(h.cpus) !== null) parts.push(`${num(h.cpus)} 线程`);
    if (num(h.memTotalMb) !== null) parts.push(`${(num(h.memTotalMb) / 1024).toFixed(1)}G 内存`);
    parts.push(shortGpuLabel(h.gpu && h.gpu.model, h.gpu && h.gpu.kind));
    return parts.join(' · ');
  }

  // ---------- 批次列表 ----------
  let batchView = null;
  const batchEmptyNode = el('div', 'batch-empty', '没有符合筛选条件的批次');

  const ubState = { batches: [], loaded: false, loading: false, sig: '', q: '', machineKind: 'all', timer: null };
  const ubDetailState = { batchId: '', items: [], loading: false, loadedAt: 0, error: '', queuedBatchId: '' };

  function getJobsArray() {
    const d = state.data;
    const base = d && d.jobs ? (Array.isArray(d.jobs) ? d.jobs : (typeof d.jobs === 'object' ? Object.values(d.jobs) : [])) : [];
    const cleanBase = base.filter((j) => j && typeof j === 'object' && j.id !== null && j.id !== undefined);
    if (ubState.loaded) {
      if (!str(ubState.q).trim()) {
        const ids = new Set(ubState.batches.map((j) => str(j.id)));
        const extra = cleanBase.filter((j) => !ids.has(str(j.id)));
        if (extra.length) return [...ubState.batches, ...extra];
      }
      return ubState.batches;
    }
    return cleanBase;
  }

  function sortedJobsDesc() {
    return getJobsArray()
      .map((j, i) => ({ j, i, t: num(j.submittedAt) ?? 0 }))
      .sort((a, b) => (b.t - a.t) || (a.i - b.i))
      .map((entry) => entry.j);
  }

  function jobMatchesSearch(job, queryLower) {
    if (!queryLower) return true;
    if (str(job.id).toLowerCase().includes(queryLower)) return true;
    if (str(job.title).toLowerCase().includes(queryLower)) return true;
    if (str(job.repo).toLowerCase().includes(queryLower)) return true;
    if (str(job.parentId).toLowerCase().includes(queryLower)) return true;
    for (const inp of inputsOf(job)) {
      if (inp.branch.toLowerCase().includes(queryLower) || inp.sha.toLowerCase().includes(queryLower)) return true;
    }
    return false;
  }

  function filteredJobsList(sortedJobs) {
    const q = state.jobSearch.trim().toLowerCase().replace(/^#/, '');
    const mk = str(ubState.machineKind || 'all');
    const serverSearchedQ = Boolean(q) && ubState.loaded && str(ubState.q).trim().toLowerCase() === q;
    return sortedJobs.filter((j) => {
      if (state.jobStatusFilter !== 'all' && str(j.status) !== state.jobStatusFilter) return false;
      if (mk === 'physical' && j.source === 'ga-ci') return false;
      if (mk === 'ga' && j.source !== 'ga-ci') return false;
      if (serverSearchedQ) return true;
      return jobMatchesSearch(j, q);
    });
  }

  const batchElapsedRefs = new Map();

  function createBatchItem(job, key) {
    const root = el('button', 'batch-item');
    root.type = 'button';
    const top = el('div', 'batch-top');
    const topLeft = el('span', 'batch-top-left');
    const pool = el('span', 'batch-pool batch-pool-physical', '物理机');
    const short = el('span', 'batch-short mono');
    topLeft.append(pool, short);
    const badge = el('span', 'status-badge b-muted');
    top.append(topLeft, badge);

    const mid = el('div', 'batch-mid');
    const branch = el('span', 'batch-branch');
    const sha = el('span', 'batch-sha mono');
    mid.append(branch, sha);

    const bottom = el('div', 'batch-bottom');
    const metaLeft = el('span', 'batch-meta-left');
    const created = el('span', 'batch-created');
    created.appendChild(document.createTextNode('创建时间 '));
    const time = el('span', 'batch-time mono');
    created.appendChild(time);
    const elapsed = el('span', 'batch-elapsed mono');
    metaLeft.append(created, elapsed);
    elapsed.title = '耗时：终态批次为完成时间 − 提交时间；进行中批次为当前时间 − 提交时间';
    const fracWrap = el('span', null);
    const alertDot = el('span', 'batch-alert-dot');
    alertDot.title = '该批次存在运行告警';
    const frac = el('span', 'batch-frac mono');
    fracWrap.append(alertDot, frac);
    bottom.append(metaLeft, fracWrap);

    const miniBar = el('div', 'batch-mini-bar');
    const miniFill = el('div', 'batch-mini-fill seg-running');
    miniBar.appendChild(miniFill);

    root.append(top, mid, bottom, miniBar);
    root.addEventListener('click', () => selectJob(key, false));
    return { root, pool, short, badge, branch, sha, time, elapsed, frac, alertDot, miniFill };
  }

  function renderBatchList(sortedJobs, selectedId) {
    batchElapsedRefs.clear();
    setText(els.batchCountLabel, String(sortedJobs.length));
    const filtersActive = Boolean(state.jobSearch.trim()) || state.jobStatusFilter !== 'all';
    setText(els.batchFilterNote, filtersActive ? '' : sortedJobs.length > MAX_BATCH_ITEMS ? `显示前 ${MAX_BATCH_ITEMS} 个` : '');

    const filtered = filteredJobsList(sortedJobs);
    const visible = filtered.slice(0, MAX_BATCH_ITEMS);
    batchView.render(
      visible,
      (j) => str(j.id),
      (item, j, key) => {
        const meta = jobStatusMeta(j.status, j.paused);
        const nc = normalizeCounts(j);
        const inputs = inputsOf(j);
        const first = inputs[0] || { branch: '', sha: '' };
        const poolInfo = batchPoolInfo(j);
        setClass(item.root, `batch-item${poolInfo.key === 'ga' ? ' is-ga' : ''}${poolInfo.key === 'mixed' ? ' is-mixed' : ''}${selectedId && key === selectedId ? ' is-selected' : ''}`);
        setAttr(item.root, 'aria-current', selectedId && key === selectedId ? 'true' : 'false');
        setText(item.pool, poolInfo.label);
        setClass(item.pool, `batch-pool batch-pool-${poolInfo.key}`);
        item.pool.title = `执行池：${poolInfo.label}（按本批次实际执行单元归属统计）`;
        const elapsedLabel = batchElapsedText(j);
        setText(item.elapsed, elapsedLabel);
        const baseTitle = `执行池：${poolInfo.label}\n批号：${key}`;
        const createdTitle = num(j.submittedAt) !== null ? `\n创建时间：${fmtFullTime(num(j.submittedAt))}` : '';
        item.root.title = `${baseTitle}${createdTitle}\n${elapsedLabel}`;
        batchElapsedRefs.set(key, { job: j, elapsed: item.elapsed });
        setText(item.short, j.source === 'ga-ci' ? (j.runNumber ? `GA #${j.runNumber}` : `GA ·${key.slice(-5)}`) : shortId(key));
        setText(item.badge, meta.label);
        setClass(item.badge, `status-badge ${meta.cls}`);
        setText(item.branch, j.source === 'ga-ci' ? (str(j.title) || first.branch || 'GitHub Actions') : (first.branch || str(j.repo || '—')));
        setText(item.sha, j.source === 'ga-ci'
          ? `${first.branch || ''}${first.sha ? ` @${shortSha(first.sha)}` : ''}`
          : (first.sha ? `@${shortSha(first.sha)}${inputs.length > 1 ? ` +${inputs.length - 1}` : ''}` : (inputs.length > 1 ? `共 ${inputs.length} 个输入` : '')));
        setText(item.time, fmtFullTime(num(j.submittedAt)));
        setText(item.frac, `${nc.done}/${nc.total}`);
        setHidden(item.alertDot, visibleAlertsOf(j).length === 0);
        const pct = nc.total > 0 ? Math.max(0, Math.min(100, (nc.done * 100) / nc.total)) : 0;
        const w = `${pct.toFixed(2)}%`;
        if (item.miniFill.style.width !== w) item.miniFill.style.width = w;
        const segKey = str(j.status) === 'passed' ? 'seg-passed' : str(j.status) === 'failed' ? 'seg-failed' : str(j.status) === 'blocked' ? 'seg-blocked' : str(j.status) === 'cancelled' ? 'seg-cancelled' : 'seg-running';
        setClass(item.miniFill, `batch-mini-fill ${segKey}`);
      },
      visible.length === 0 ? [batchEmptyNode] : [],
    );

    const footer = els.batchListFooter;
    if (filtered.length > MAX_BATCH_ITEMS) {
      setHidden(footer, false);
      setText(footer, `仅列出前 ${MAX_BATCH_ITEMS} 个（共匹配 ${filtered.length} 个），请用搜索定位历史批号。`);
    } else if (selectedId && filtersActive && !filtered.some((j) => str(j.id) === selectedId)) {
      setHidden(footer, false);
      setText(footer, '当前查看的批次不在筛选结果内，右侧详情保持显示。');
    } else {
      setHidden(footer, true);
    }

    // 自动刷新/后台轮询绝不滚动页面或侧栏列表，避免看其它信息时被拉回批次区。

    setText(els.btnFollowLatest, state.followLatest ? '跟随最新中' : '切回最新批次');
    els.btnFollowLatest.disabled = state.followLatest;
    setAttr(els.btnFollowLatest, 'aria-pressed', state.followLatest ? 'true' : 'false');
  }

  function selectJob(id, notify) {
    state.followLatest = false;
    state.selectedJobId = str(id);
    state.unitLimit = DEFAULT_UNIT_LIMIT;
    renderJobsArea();
    if (state.data) renderNodes(state.data);
    if (notify) showToast('已切换到所选批次');
  }

  function keepSelectedBatchVisibleInList() {
    // 仅在用户主动点击「切回最新批次」时调用：只滚 #batch-list 内部 scrollTop，绝不动 window 滚动位置
    if (!els.batchList || state.batchListCollapsed) return;
    const selectedId = state.selectedJobId ? str(state.selectedJobId) : '';
    const selectedItem = selectedId ? batchView.get(selectedId) : null;
    if (!selectedItem || !selectedItem.root) return;
    const box = els.batchList.getBoundingClientRect();
    const rect = selectedItem.root.getBoundingClientRect();
    if (rect.top < box.top) els.batchList.scrollTop -= (box.top - rect.top);
    else if (rect.bottom > box.bottom) els.batchList.scrollTop += (rect.bottom - box.bottom);
  }

  function followLatestNow() {
    state.followLatest = true;
    state.selectedJobId = null;
    renderJobsArea();
    keepSelectedBatchVisibleInList();
    if (state.data) renderNodes(state.data);
  }

  // ---------- 批次详情 ----------
  let inputsSig = '';
  let alertsSig = '';
  let barSig = '';
  let caseBarSig = '';
  let legendView = null;
  let activeView = null;
  let failView = null;
  let unitView = null;

  function legendItems(nc) {
    const keys = [...LEGEND_BASE];
    if (nc.reserved > 0 || state.unitStatus === 'reserved') keys.push('reserved');
    if (nc.committing > 0 || state.unitStatus === 'committing') keys.push('committing');
    keys.push('pending');
    return keys.map((key) => ({ key, label: UNIT_STATE_META[key].legend, count: nc[key] || 0 }));
  }

  function createLegendChip(item, key) {
    const root = el('button', 'legend-chip');
    root.type = 'button';
    root.title = '点击筛选该状态单元，再次点击取消筛选';
    const dot = el('span', `legend-dot seg-${key}`);
    dot.setAttribute('aria-hidden', 'true');
    const name = el('span', 'legend-name');
    const numEl = el('span', 'legend-num mono');
    root.append(dot, name, numEl);
    root.addEventListener('click', () => {
      state.unitStatus = state.unitStatus === key ? 'all' : key;
      state.unitLimit = DEFAULT_UNIT_LIMIT;
      if (currentJob) {
        renderUnits(currentJob);
        renderLegendOnly(currentJob);
      }
      scrollToUnitsCard();
    });
    return { root, name, numEl };
  }

  function renderLegend(nc) {
    legendView.render(
      legendItems(nc),
      (it) => it.key,
      (item, it, key) => {
        setText(item.name, it.label);
        setText(item.numEl, String(it.count));
        toggleClass(item.root, 'is-active', state.unitStatus === key);
        setAttr(item.root, 'aria-pressed', state.unitStatus === key ? 'true' : 'false');
      },
    );
  }

  function renderLegendOnly(job) {
    renderLegend(normalizeCounts(job));
  }

  function createActiveRow(row, key) {
    const root = el('div', 'active-row');
    const badge = el('span', 'status-badge b-running');
    const main = el('div', 'active-main');
    const kind = el('div', 'active-kind');
    const fileLine = el('div', 'file-line');
    const fileDir = el('span', 'file-dir');
    const fileBase = el('strong', 'file-base');
    fileLine.append(fileDir, fileBase);
    main.append(kind, fileLine);
    const meta = el('div', 'active-meta');
    const machine = el('span', 'active-machine');
    const dur = el('span', 'active-dur');
    meta.append(machine, dur);
    root.style.cursor = 'pointer';
    root.title = '点击在下方明细中展开此单元';
    root.addEventListener('click', () => {
      const k = root.dataset.unitKey || '';
      if (k) revealUnit(k);
    });
    root.append(badge, main, meta);
    return { root, badge, kind, fileLine, fileDir, fileBase, machine, dur };
  }

  function createFailItem(row, key) {
    const root = el('div', 'fail-item');
    const top = el('div', 'fail-top');
    const badges = el('div', 'fail-badges');
    const badge = el('span', 'status-badge b-failed');
    const fk = el('span', 'badge-chip fk-product');
    const machine = el('span', 'fail-machine');
    badges.append(badge, fk, machine);
    const right = el('div', 'fail-meta-right');
    const attempt = el('span');
    const jumpBtn = el('button', 'link-btn', '定位详情');
    jumpBtn.type = 'button';
    jumpBtn.addEventListener('click', () => revealUnit(root.dataset.unitKey || ''));
    right.append(attempt, jumpBtn);
    top.append(badges, right);

    const fileWrap = el('div', 'fail-file');
    const fileLine = el('div', 'file-line');
    const fileDir = el('span', 'file-dir');
    const fileBase = el('strong', 'file-base');
    const more = el('span', 'files-more');
    fileLine.append(fileDir, fileBase, more);
    fileWrap.appendChild(fileLine);

    const errorBox = el('p', 'fail-error');
    root.append(top, fileWrap, errorBox);
    return { root, badge, fk, machine, attempt, fileLine, fileDir, fileBase, more, errorBox };
  }

  function safeWaitInfo(job, alertsCount, waitingId) {
    const status = str(job.status);
    if (TERMINAL_JOB_STATES.has(status)) {
      return { text: '已到达终态', cls: 'safe-badge is-muted', title: `批次已结束（${jobStatusMeta(status).label}）` };
    }
    if (alertsCount > 0) {
      return { text: '存在告警 · 需人工关注', cls: 'safe-badge is-danger', title: `safeToWait=${str(job.safeToWait)}，存在 ${alertsCount} 条告警` };
    }
    if (waitingId) {
      return { text: '可安全等待', cls: 'safe-badge is-ok', title: `等待前序批次 ${waitingId} 完成，前序结束后自动派发，等待期间不计派发超时` };
    }
    if (job.safeToWait === true) {
      return { text: '可安全等待', cls: 'safe-badge is-ok', title: 'safeToWait=true：无告警且测试进程均已启动' };
    }
    return { text: status === 'queued' ? '排队等待派发中' : '启动确认中 · 暂不盲等', cls: 'safe-badge is-warn', title: `safeToWait=${str(job.safeToWait)}：排队或启动确认阶段不满足静默等待条件` };
  }

  function renderSelectedJob(job) {
    const jobIdStr = str(job.id);
    if (lastDetailJobId !== jobIdStr) {
      lastDetailJobId = jobIdStr;
      state.unitLimit = DEFAULT_UNIT_LIMIT;
      inputsSig = '';
      alertsSig = '';
      barSig = '';
      caseBarSig = '';
    }
    currentJob = job;

    const statusMeta = jobStatusMeta(job.status, job.paused);
    setText(els.jobStatusBadge, statusMeta.label);
    setClass(els.jobStatusBadge, `status-badge ${statusMeta.cls}`);
    setText(els.jobId, jobIdStr);
    els.jobId.title = `完整批号：${jobIdStr}`;

    setText(els.followBadge, state.followLatest ? '自动跟随最新' : '手动固定批次');
    setClass(els.followBadge, `soft-tag${state.followLatest ? ' is-accent' : ''}`);

    currentParentId = job.parentId !== null && job.parentId !== undefined && str(job.parentId) !== '' ? str(job.parentId) : null;
    setHidden(els.jobParentWrap, !currentParentId);
    if (currentParentId) {
      setText(els.btnParentJob, shortId(currentParentId));
      const exists = getJobsArray().some((j) => str(j.id) === currentParentId);
      els.btnParentJob.disabled = !exists;
      els.btnParentJob.title = exists ? `查看父批次 ${currentParentId}` : `父批次 ${currentParentId} 不在当前返回列表中`;
    }

    const waitingId = waitingForOf(job);
    currentWaitingId = waitingId || null;
    setHidden(els.jobWaitingWrap, !waitingId);
    if (waitingId) {
      setText(els.btnWaitingJob, waitingId);
      const exists = getJobsArray().some((j) => str(j.id) === waitingId);
      els.btnWaitingJob.disabled = !exists;
      els.btnWaitingJob.title = exists ? `查看前序批次 ${waitingId}（前序完成后本批自动派发）` : `前序批次 ${waitingId} 不在当前返回列表中`;
    }

    const alerts = visibleAlertsOf(job);
    const safeInfo = safeWaitInfo(job, alerts.length, waitingId);
    setText(els.jobSafewait, safeInfo.text);
    setClass(els.jobSafewait, safeInfo.cls);
    els.jobSafewait.title = safeInfo.title;

    setText(els.jobRepo, str(job.repo || '—'));

    const inputs = inputsOf(job);
    const nextInputsSig = inputs.map((i) => `${i.branch}\u0000${i.sha}`).join('\u0001');
    if (nextInputsSig !== inputsSig) {
      inputsSig = nextInputsSig;
      const chips = inputs.map((inp) => {
        const chip = el('span', 'input-chip');
        const branchBtn = el('button', 'input-branch-btn', inp.branch || '(无分支)');
        branchBtn.type = 'button';
        branchBtn.title = inp.branch ? `点击复制分支名：${inp.branch}` : '无分支信息';
        branchBtn.disabled = !inp.branch;
        branchBtn.addEventListener('click', () => copyText(inp.branch, '分支名'));
        const shaBtn = el('button', 'input-sha-btn mono', `@${shortSha(inp.sha)}`);
        shaBtn.type = 'button';
        shaBtn.title = inp.sha ? `点击复制完整提交 SHA：${inp.sha}` : '无提交 SHA';
        shaBtn.disabled = !inp.sha;
        shaBtn.addEventListener('click', () => copyText(inp.sha, '提交 SHA'));
        chip.append(branchBtn, shaBtn);
        return chip;
      });
      if (!chips.length) chips.push(el('span', 'muted-xs', '未提供分支与提交信息'));
      els.jobInputs.replaceChildren(...chips);
    }

    renderJobAlerts(alerts);

    const nc = normalizeCounts(job);
    setText(els.kpiDone, String(nc.done));
    setText(els.kpiTotal, String(nc.total));
    const pct = nc.total > 0 ? Math.round((nc.done * 1000) / nc.total) / 10 : 0;
    setText(els.kpiDoneSub, waitingId ? `通过 ${nc.passed} · 等待前序批次派发` : `通过 ${nc.passed} · 完结占比 ${pct}%`);

    if (TERMINAL_JOB_STATES.has(str(job.status))) {
      setText(els.kpiEta, '已结束');
      setText(els.kpiEtaSub, `最终结论：${statusMeta.label}`);
      els.kpiEtaSub.title = '';
    } else if (waitingId) {
      setText(els.kpiEta, '等待前序');
      setText(els.kpiEtaSub, `前序 ${shortId(waitingId)} 完成后自动派发`);
      els.kpiEtaSub.title = `等待前序批次 ${waitingId} 完成后自动派发`;
    } else if (num(job.etaSeconds) !== null) {
      setText(els.kpiEta, fmtEtaSeconds(job.etaSeconds));
      setText(els.kpiEtaSub, job.etaSeconds > 0 ? '按在线可用节点估算剩余时间' : '剩余工作量接近完成');
      els.kpiEtaSub.title = '';
    } else {
      setText(els.kpiEta, '暂无法估算');
      const hasOnline = (Array.isArray(state.data && state.data.nodes) ? state.data.nodes : []).some((n) => n && n.enabled !== false && n.online === true);
      setText(els.kpiEtaSub, hasOnline ? '等待调度估算数据' : '无在线可用执行节点');
      els.kpiEtaSub.title = '';
    }

    setText(els.kpiActive, String(nc.running));
    const activeParts = [`排队 ${nc.pending}`];
    if (nc.reserved > 0) activeParts.push(`预留 ${nc.reserved}`);
    if (nc.committing > 0) activeParts.push(`结算 ${nc.committing}`);
    setText(els.kpiActiveSub, activeParts.join(' · '));

    setText(els.kpiSubmitted, fmtClock(num(job.submittedAt)));
    els.kpiSubmitted.title = fmtFullTime(num(job.submittedAt));
    updateKpiSubmittedSub(job);

    renderProgressBar(job, nc);
    renderCaseProgress(job);
    renderLegend(nc);
    renderActiveSummary(job, nc);
    renderFailureSummary(job, nc);
    renderUnits(job);
  }

  function renderJobAlerts(alerts) {
    const grouped = new Map();
    for (const a of alerts) {
      const code = a && typeof a === 'object' ? str(a.code || 'UNKNOWN') : str(a || 'UNKNOWN');
      const machineId = a && typeof a === 'object' && a.machineId ? str(a.machineId) : '';
      const key = `${code}\u0000${machineId}`;
      const entry = grouped.get(key) || { code, machineId, count: 0 };
      entry.count += 1;
      grouped.set(key, entry);
    }
    const rows = Array.from(grouped.values());
    const sig = rows.map((r) => `${r.code}\u0000${r.machineId}\u0000${r.count}`).join('\u0001');
    setHidden(els.jobAlerts, rows.length === 0);
    if (!rows.length) {
      if (els.jobAlerts.childNodes.length) els.jobAlerts.replaceChildren();
      alertsSig = '';
      return;
    }
    if (sig === alertsSig) return;
    alertsSig = sig;
    const nodes = rows.map((r) => {
      const row = el('div', 'job-alert-row');
      row.appendChild(iconSvg('alert', 'job-alert-icon'));
      row.appendChild(el('strong', 'job-alert-title', ALERT_LABELS[r.code] || `运行告警：${r.code}`));
      if (r.machineId) row.appendChild(el('code', 'job-alert-machine mono', r.machineId));
      row.appendChild(el('span', 'job-alert-code mono', r.code));
      if (r.count > 1) row.appendChild(el('span', 'job-alert-count mono', `×${r.count}`));
      return row;
    });
    els.jobAlerts.replaceChildren(...nodes);
  }

  function renderProgressBar(job, nc) {
    const sig = COUNT_KEYS.map((k) => nc[k]).join(',') + `|${nc.total}`;
    const progress = els.jobProgress;
    setAttr(progress, 'aria-valuemax', String(nc.total));
    setAttr(progress, 'aria-valuenow', String(nc.done));
    setAttr(progress, 'aria-valuetext', `已完成 ${nc.done} / 总数 ${nc.total}，通过 ${nc.passed}，失败 ${nc.failed}，阻塞 ${nc.blocked}`);
    if (sig === barSig) return;
    barSig = sig;
    const segs = [];
    if (nc.total > 0) {
      for (const key of BAR_ORDER) {
        const count = nc[key] || 0;
        if (count <= 0) continue;
        const seg = el('div', `bar-seg seg-${key}`);
        seg.style.width = `${((count * 100) / nc.total).toFixed(3)}%`;
        seg.title = `${UNIT_STATE_META[key].legend} ${count}（${(Math.round((count * 1000) / nc.total) / 10)}%）`;
        segs.push(seg);
      }
    }
    progress.replaceChildren(...segs);
  }

  function renderCaseProgress(job) {
    const agg = aggregateUnitProgress(job);
    setHidden(els.jobCaseProgress, !agg);
    if (!agg) {
      caseBarSig = '';
      return;
    }
    const pct = Math.round((agg.done * 1000) / agg.total) / 10;
    setText(els.jobCaseScope, `仅汇总已上报进度的 ${agg.count}/${agg.unitTotal} 个单元，非整批最终结果`);
    setText(els.jobCaseDone, String(agg.done));
    setText(els.jobCaseTotal, String(agg.total));
    setText(els.jobCasePct, `${pct}%`);
    setText(els.jobCasePassed, `通过 ${agg.passed}`);
    setText(els.jobCaseFailed, `失败 ${agg.failed}`);
    setText(els.jobCaseSkipped, `跳过 ${agg.skipped}`);

    const bar = els.jobCaseBar;
    setAttr(bar, 'aria-valuemax', String(agg.total));
    setAttr(bar, 'aria-valuenow', String(agg.done));
    setAttr(bar, 'aria-valuetext', `局部数据：已上报 ${agg.count} 个单元，用例完成 ${agg.done}/${agg.total}，通过 ${agg.passed}，失败 ${agg.failed}，跳过 ${agg.skipped}`);
    const sig = `${agg.passed},${agg.failed},${agg.skipped},${agg.total}`;
    if (sig === caseBarSig) return;
    caseBarSig = sig;
    const segs = [];
    for (const [cls, count] of [['seg-passed', agg.passed], ['seg-failed', agg.failed], ['seg-skipped', agg.skipped]]) {
      if (count <= 0) continue;
      const seg = el('div', `case-seg ${cls}`);
      seg.style.width = `${((count * 100) / agg.total).toFixed(3)}%`;
      segs.push(seg);
    }
    bar.replaceChildren(...segs);
  }

  // 批次耗时跨度（物理与 GA 统一口径）：提交时间 → 结束时间（终态取 finishedAt / 单元完成 / GA Job 完成最大值，运行中取当前时间）
  function jobElapsedSpanMs(job, nowMs = Date.now()) {
    const t0 = num(job && job.submittedAt);
    if (t0 === null || t0 <= 0) return null;
    if (!TERMINAL_JOB_STATES.has(str(job && job.status))) return Math.max(0, nowMs - t0);
    const ends = [];
    const pushEnd = (e) => { if (e !== null && e !== undefined && Number.isFinite(e) && e > 0) ends.push(e); };
    pushEnd(num(job && job.finishedAt));
    for (const u of (Array.isArray(job && job.units) ? job.units : [])) {
      const e = num(u && u.finishedAt);
      pushEnd(e);
      if (e === null || e <= 0) {
        const s = num(u && u.startedAt);
        const dur = num(u && (u.durationMs ?? u.executionMs));
        if (s !== null && s > 0 && dur !== null && dur >= 0) pushEnd(s + dur);
      }
    }
    for (const j of (Array.isArray(job && job.ciJobs) ? job.ciJobs : [])) {
      // 先从 GA Job completed_at 取；若 GA 未返回 completed_at，已完成的 Job 退回更新时间字段
      const e = Date.parse(str(j && j.completedAt || ''));
      if (Number.isFinite(e) && e > 0) pushEnd(e);
      else if (str(j && j.status || '') === 'completed') {
        const u2 = Date.parse(str(j && j.updatedAt || ''));
        if (Number.isFinite(u2) && u2 > 0) pushEnd(u2);
      }
    }
    // 终态但所有明细都缺结束时间（例如整批 pending 即被取消）：退回当前时间，绝不显示 0
    const t1 = ends.length ? Math.max(...ends) : nowMs;
    return Math.max(0, t1 - t0);
  }

  // 批次执行池标签（物理机 / GA / 物理机+GA）：按实际归集单元 machineKind / machineId 判定；
  // GA 派发自创建起单元 machineKind 即为 'ga'（未关联 runId 时 machineId 仍为 null），因此排队期也能准确标出 GA。
  function batchPoolInfo(job) {
    const j = job && typeof job === 'object' ? job : {};
    if (str(j.source) === 'ga-ci') return { key: 'ga', label: 'GA' };
    const units = Array.isArray(j.units) ? j.units : [];
    let hasGa = false;
    let hasPhys = false;
    for (const u of units) {
      if (!u || typeof u !== 'object') continue;
      const mid = str(u.machineId);
      if (u.machineKind === 'ga' || mid === 'ga-ci' || mid.startsWith('ga-ci:')) hasGa = true;
      else if (u.machineKind === 'physical' || mid !== '') hasPhys = true;
    }
    const nodes = Array.isArray(j.nodes) ? j.nodes : [];
    if (!hasGa && (nodes.some((n) => n && n.machineKind === 'ga') || (Array.isArray(j.ciJobs) && j.ciJobs.length > 0))) hasGa = true;
    if (!hasPhys && nodes.some((n) => n && n.machineKind === 'physical' && n.machineId !== 'ga-ci' && !str(n.machineId).startsWith('ga-ci:'))) hasPhys = true;
    if (hasGa && hasPhys) return { key: 'mixed', label: '物理机+GA' };
    if (hasGa) return { key: 'ga', label: 'GA' };
    if (hasPhys) return { key: 'physical', label: '物理机' };
    if (j.prefer === 'ga') return { key: 'ga', label: 'GA' };
    return { key: 'physical', label: '物理机' };
  }

  // 统一耗时文案：终态与进行中均称「耗时」（终态 = 完成 − 提交；进行中 = 当前 − 提交，每秒刷新）
  function batchElapsedText(job, nowMs = Date.now()) {
    const span = jobElapsedSpanMs(job, nowMs);
    return span === null ? '耗时：—' : `耗时：${fmtSpanMs(span)}`;
  }

  function updateKpiSubmittedSub(job) {
    if (!job) return;
    const ts = num(job.submittedAt);
    const span = jobElapsedSpanMs(job);
    if (ts === null || span === null) {
      setText(els.kpiSubmittedSub, '提交时间未知');
      els.kpiSubmittedSub.title = '';
      return;
    }
    setText(els.kpiSubmittedSub, batchElapsedText(job));
    els.kpiSubmittedSub.title = TERMINAL_JOB_STATES.has(str(job.status))
      ? `提交时间：${fmtFullTime(ts)} · 完成时间：${fmtFullTime(ts + span)}（耗时 = 完成时间 − 提交时间）`
      : `提交时间：${fmtFullTime(ts)}（进行中耗时 = 当前时间 − 提交时间）`;
  }

  function renderActiveSummary(job, nc) {
    const units = Array.isArray(job.units) ? job.units : [];
    const active = units
      .map((u, i) => ({ u, i }))
      .filter(({ u }) => ACTIVE_UNIT_STATES.has(str(u.state)))
      .sort((a, b) => ((num(b.u.executionMs) ?? 0) - (num(a.u.executionMs) ?? 0)) || (a.i - b.i))
      .map(({ u, i }) => ({ u, key: unitKey(u, i) }));

    setText(els.activeCountTag, String(active.length));
    const shown = state.activeExpandedAll ? active : active.slice(0, ACTIVE_COLLAPSED_COUNT);
    activeView.render(
      shown,
      (r) => r.key,
      (item, { u }, key) => {
        const info = unitStateInfo(u);
        const fileStr = primaryFile(u);
        const { dir, base } = splitPath(fileStr);
        const filesCount = unitFiles(u).length;
        setText(item.badge, info.label);
        setClass(item.badge, `status-badge ${info.cls}`);
        setText(item.kind, `${kindLabel(u.kind)}${filesCount > 1 ? ` · ${filesCount} 个文件` : ''}`);
        setText(item.fileDir, dir);
        setText(item.fileBase, base || fileStr);
        item.fileLine.title = filesCount > 1 ? `${fileStr}（共 ${filesCount} 个文件）` : fileStr;
        setText(item.machine, str(u.machineId || '待分配'));
        setText(item.dur, u.started === false && str(u.state) === 'running' ? '启动中' : fmtDurMs(num(u.executionMs)));
        const titleDur = `准备 ${fmtDurMs(num(u.prepareMs))} · 执行 ${fmtDurMs(num(u.executionMs))}`;
        item.dur.title = titleDur;
        item.root.dataset.unitKey = key;
      },
    );

    setHidden(els.activeEmpty, active.length > 0);
    if (active.length === 0) {
      let emptyMsg = '当前没有正在执行的测试单元';
      if (!Array.isArray(job.units) && nc.total > 0) emptyMsg = '服务端未返回单元明细，无法列出执行中测试';
      else if (waitingForOf(job)) emptyMsg = `正在等待前序批次完成，${nc.pending} 个单元排队中（前序结束后自动派发）`;
      else if (job.paused) emptyMsg = '已暂停派发，保留已完成的结果';
      else if (str(job.status) === 'queued') emptyMsg = `批次排队中，${nc.pending} 个单元等待派发`;
      else if (str(job.status) === 'running' && nc.pending > 0) emptyMsg = `当前无执行中单元，${nc.pending} 个单元待派发`;
      else if (TERMINAL_JOB_STATES.has(str(job.status))) emptyMsg = '批次已结束，无正在执行的单元';
      setText(els.activeEmpty, emptyMsg);
    }

    setHidden(els.activeFoot, active.length <= ACTIVE_COLLAPSED_COUNT);
    setText(els.btnToggleActiveMore, state.activeExpandedAll ? '收起（仅显示前 12 个）' : `展开全部 ${active.length} 个执行中单元`);
  }

  function renderFailureSummary(job, nc) {
    const units = Array.isArray(job.units) ? job.units : [];
    const fails = units
      .map((u, i) => ({ u, i }))
      .filter(({ u }) => u.state === 'failed' || u.state === 'blocked')
      .sort((a, b) => ((a.u.state === 'failed' ? 0 : 1) - (b.u.state === 'failed' ? 0 : 1)) || (a.i - b.i))
      .map(({ u, i }) => ({ u, key: unitKey(u, i) }));

    setText(els.failCountTag, String(fails.length));
    const shown = state.failExpandedAll ? fails : fails.slice(0, FAIL_COLLAPSED_COUNT);
    failView.render(
      shown,
      (r) => r.key,
      (item, { u }, key) => {
        item.root.dataset.unitKey = key;
        const isBlocked = u.state === 'blocked';
        setText(item.badge, isBlocked ? '阻塞' : '失败');
        setClass(item.badge, `status-badge ${isBlocked ? 'b-blocked' : 'b-failed'}`);
        const fk = str(u.failureKind);
        setHidden(item.fk, !fk);
        if (fk) {
          setText(item.fk, FAILURE_KIND_LABELS[fk] || fk);
          setClass(item.fk, `badge-chip ${fk === 'product' ? 'fk-product' : fk === 'infra' ? 'fk-infra' : ''}`);
        }
        setText(item.machine, str(u.machineId || '未分配机器'));
        setText(item.attempt, u.attempt !== null && u.attempt !== undefined ? `第 ${u.attempt} 次` : '');
        const fileStr = primaryFile(u);
        const { dir, base } = splitPath(fileStr);
        const fileCount = unitFiles(u).length;
        setText(item.fileDir, dir);
        setText(item.fileBase, base || fileStr);
        setHidden(item.more, fileCount <= 1);
        setText(item.more, `共 ${fileCount} 个`);
        item.fileLine.title = fileStr;
        const err = str(u.error);
        setHidden(item.errorBox, !err);
        setText(item.errorBox, err ? (err.length > 240 ? `${err.slice(0, 240)}…` : err) : '');
      },
    );

    setHidden(els.failEmpty, fails.length > 0);
    if (fails.length === 0) {
      let msg = '当前没有失败或阻塞的单元';
      if (nc.cancelled > 0) msg = `无失败或阻塞单元（另有 ${nc.cancelled} 个已取消）`;
      else if (str(job.status) === 'passed') msg = '该批次已执行单元全部通过';
      setText(els.failEmpty, msg);
    }

    setHidden(els.failFoot, fails.length <= FAIL_COLLAPSED_COUNT);
    setText(els.btnToggleFailMore, state.failExpandedAll ? '收起摘要' : `展开其余 ${fails.length - FAIL_COLLAPSED_COUNT} 条异常`);
  }

  // ---------- 测试单元明细 ----------
  let unitDomSeq = 0;

  function createUnitItem(row, key) {
    const root = el('div', 'unit-item');
    const line = el('div', 'unit-row');

    const cState = el('div', 'c-state');
    const badge = el('span', 'status-badge b-pending');
    cState.appendChild(badge);

    const cKind = el('div', 'c-kind');
    const kindText = el('span', 'kind-text');
    cKind.appendChild(kindText);

    const cFile = el('div', 'c-file');
    const fileLine = el('div', 'file-line');
    const fileDir = el('span', 'file-dir');
    const fileBase = el('strong', 'file-base');
    const filesMore = el('span', 'files-more');
    fileLine.append(fileDir, fileBase, filesMore);
    const fileSub = el('div', 'file-sub');
    const progBox = el('div', 'unit-prog');
    const progLine = el('div', 'unit-prog-line');
    const progFrac = el('span', 'unit-prog-frac mono');
    const progStats = el('span', 'unit-prog-stats');
    const progPass = el('span', 'up-pass');
    const progFail = el('span', 'up-fail');
    const progSkip = el('span', 'up-skip');
    progStats.append(progPass, progFail, progSkip);
    progLine.append(progFrac, progStats);
    const progCurrent = el('div', 'unit-prog-current mono');
    progBox.append(progLine, progCurrent);
    cFile.append(fileLine, fileSub, progBox);

    const cMachine = el('div', 'c-machine');
    cMachine.appendChild(el('span', 'cell-label', '机器 '));
    const machineVal = el('code', 'machine-val');
    cMachine.appendChild(machineVal);

    const cAttempt = el('div', 'c-attempt');
    cAttempt.appendChild(el('span', 'cell-label', '尝试 '));
    const attemptVal = el('span', 'mono');
    cAttempt.appendChild(attemptVal);

    const cDur = el('div', 'c-dur');
    cDur.appendChild(el('span', 'cell-label', '耗时 '));
    const durVal = el('span', 'mono');
    cDur.appendChild(durVal);

    const cAction = el('div', 'c-action');
    const toggleBtn = el('button', 'btn btn-xs btn-outline unit-toggle');
    toggleBtn.type = 'button';
    const chev = iconSvg('chevron', 'toggle-chevron');
    const toggleLabel = el('span', 'toggle-label', '详情');
    toggleBtn.append(chev, toggleLabel);
    toggleBtn.addEventListener('click', () => {
      if (state.expandedUnits.has(key)) state.expandedUnits.delete(key);
      else state.expandedUnits.add(key);
      if (currentJob) renderUnits(currentJob);
    });
    cAction.appendChild(toggleBtn);

    line.append(cState, cKind, cFile, cMachine, cAttempt, cDur, cAction);
    const detailEl = el('div', 'unit-detail');
    root.append(line, detailEl);

    unitDomSeq += 1;
    const domId = `unit-detail-${unitDomSeq}`;
    detailEl.id = domId;
    toggleBtn.setAttribute('aria-controls', domId);

    return {
      root, badge, kindText, fileLine, fileDir, fileBase, filesMore, fileSub,
      progBox, progFrac, progStats, progPass, progFail, progSkip, progCurrent,
      machineVal, attemptVal, durVal, durTitleEl: durVal, toggleBtn, toggleLabel, chev, detailEl,
      detailSig: null,
    };
  }

  function appendDetailField(grid, label, valueNodes) {
    const field = el('div', 'detail-field');
    field.appendChild(el('span', 'df-label', label));
    const val = el('div', 'df-val');
    for (const n of valueNodes) {
      if (typeof n === 'string') val.appendChild(el('span', null, n));
      else if (n) val.appendChild(n);
    }
    field.appendChild(val);
    grid.appendChild(field);
  }

  function monoCode(text) {
    return el('code', 'mono', text);
  }

  function buildUnitDetailContent(u, files) {
    const nodes = [];
    const grid = el('div', 'detail-meta-grid');

    const uid = str(u.unitId || '—');
    appendDetailField(grid, '单元 ID', [monoCode(uid), makeCopyIconBtn(uid, '单元 ID')]);

    const branch = str(u.branch || '—');
    const branchNodes = [monoCode(branch)];
    if (u.branch) branchNodes.push(makeCopyIconBtn(branch, '分支名'));
    appendDetailField(grid, '分支', branchNodes);

    const sha = str(u.sha || '—');
    const shaNodes = [monoCode(sha)];
    if (u.sha) shaNodes.push(makeCopyIconBtn(sha, '提交 SHA'));
    appendDetailField(grid, '提交 SHA', shaNodes);

    const attemptStr = u.attempt !== null && u.attempt !== undefined ? str(u.attempt) : '—';
    const machineText = u.machineKind === 'ga' || str(u.machineId).startsWith('ga-ci') ? `GA 云节点（${str(u.machineId || 'ga-ci')}）` : str(u.machineId || '未分配机器');
    appendDetailField(grid, '执行机器与尝试', [`${machineText} · 第 ${attemptStr} 次尝试 · ${u.started ? '进程已确认启动' : '进程未确认启动'}`]);
    if (u.cpuModel || u.memTotalMb || u.gpuModel) {
      const cpuText = shortCpuModel(u.cpuModel) + (num(u.cpus) !== null ? ` · ${num(u.cpus)} 线程` : '');
      const memText = u.memTotalMb ? `${ubFmtMem(u.memTotalMb)} 内存` : '';
      const gpuText = u.gpuModel ? shortGpuLabel(u.gpuModel, u.gpuKind) : '';
      appendDetailField(grid, '执行硬件', [[cpuText, memText, gpuText].filter(Boolean).join(' · ')]);
    }

    const durNode = el('span', null, `${fmtDurMs(num(u.prepareMs))} / ${fmtDurMs(num(u.executionMs))} / ${fmtDurMs(num(u.durationMs))}`);
    durNode.title = `准备 ${num(u.prepareMs) ?? '—'} ms · 执行 ${num(u.executionMs) ?? '—'} ms · 总计 ${num(u.durationMs) ?? '—'} ms`;
    appendDetailField(grid, '耗时（准备 / 执行 / 总计）', [durNode]);

    const up = unitProgressOf(u);
    if (up) {
      const pct = Math.round((up.done * 1000) / up.total) / 10;
      appendDetailField(grid, '用例进度（本单元）', [
        `已完成 ${up.done}/${up.total} 用例（${pct}%） · 通过 ${up.passed} · 失败 ${up.failed} · 跳过 ${up.skipped}`,
      ]);
      if (up.current) appendDetailField(grid, '当前用例路径', [monoCode(up.current)]);
    }

    const fk = str(u.failureKind);
    if (fk) appendDetailField(grid, '失败类别', [FAILURE_KIND_LABELS[fk] || fk, monoCode(fk)]);
    nodes.push(grid);

    const filesBlock = el('div', 'detail-block');
    const filesHead = el('div', 'detail-section-head');
    filesHead.appendChild(el('span', 'ds-title', `分组文件清单（${files.length} 个）`));
    if (files.length) {
      const copyFilesBtn = el('button', 'link-btn', '复制全部文件路径');
      copyFilesBtn.type = 'button';
      copyFilesBtn.addEventListener('click', () => copyText(files.join('\n'), `${files.length} 个文件路径`));
      filesHead.appendChild(copyFilesBtn);
    }
    filesBlock.appendChild(filesHead);
    if (files.length) {
      const ul = el('ul', 'detail-file-list');
      for (const f of files) {
        const li = el('li');
        const code = el('code', 'file-copy', f);
        code.title = '点击复制此文件路径';
        code.addEventListener('click', () => copyText(f, '文件路径'));
        li.appendChild(code);
        ul.appendChild(li);
      }
      filesBlock.appendChild(ul);
    } else {
      filesBlock.appendChild(el('div', 'muted-xs', '该单元无文件列表'));
    }
    nodes.push(filesBlock);

    const err = str(u.error);
    if (err) {
      const errBlock = el('div', 'detail-block');
      const errHead = el('div', 'detail-section-head');
      errHead.appendChild(el('span', 'ds-title', '错误与日志信息'));
      const copyErrBtn = el('button', 'link-btn', '复制错误全文');
      copyErrBtn.type = 'button';
      copyErrBtn.addEventListener('click', () => copyText(u.error, '错误信息'));
      errHead.appendChild(copyErrBtn);
      errBlock.appendChild(errHead);
      const pre = el('pre', 'error-pre');
      pre.textContent = err;
      errBlock.appendChild(pre);
      nodes.push(errBlock);
    }
    if (u.externalUrl) {
      const link = makeExternalLinkBtn(u.externalUrl, str(u.machineKind === 'ga' || str(u.machineId).startsWith('ga-ci') ? '在 GitHub 查看该 Job 日志 ↗' : '查看外部执行链接 ↗'));
      if (link) nodes.push(link);
    }
    return nodes;
  }

  function matchesUnitStatus(u, filter) {
    const st = str(u.state);
    if (filter === 'all') return true;
    if (filter === '__active') return ACTIVE_UNIT_STATES.has(st);
    if (filter === '__problem') return st === 'failed' || st === 'blocked';
    if (filter === '__unfinished') return !TERMINAL_UNIT_STATES.has(st);
    return st === filter;
  }

  function unitFiltersActive() {
    return state.unitMachine !== 'all' || state.unitStatus !== 'all' || state.unitKind !== 'all' || Boolean(state.unitQuery.trim());
  }

  function renderUnits(job) {
    if (!job) return;
    const units = Array.isArray(job.units) ? job.units : [];
    const nodes = Array.isArray(state.data && state.data.nodes) ? state.data.nodes : [];
    const nodeById = new Map(nodes.map((n) => [str(n.machineId), n]));

    setHidden(els.unitsMissingNote, Array.isArray(job.units) || num(job.total) === 0);

    const machineIds = new Set();
    let hasUnassigned = false;
    for (const u of units) {
      if (u.machineId) machineIds.add(str(u.machineId));
      else hasUnassigned = true;
    }
    if (state.unitMachine !== 'all' && state.unitMachine !== '__none__') machineIds.add(state.unitMachine);
    const machineOptions = [{ value: 'all', label: '全部机器' }];
    for (const id of Array.from(machineIds).sort()) {
      const n = nodeById.get(id);
      const suffix = n && n.enabled === false ? '（禁用）' : '';
      machineOptions.push({ value: id, label: `${id}${suffix}` });
    }
    if (hasUnassigned || state.unitMachine === '__none__') machineOptions.push({ value: '__none__', label: '未分配机器' });
    syncOptions(els.unitMachineFilter, machineOptions, state.unitMachine);

    const kinds = Array.from(new Set(units.map((u) => str(u.kind)).filter(Boolean)));
    if (state.unitKind !== 'all' && !kinds.includes(state.unitKind)) kinds.push(state.unitKind);
    const kindOptions = [{ value: 'all', label: '全部类型' }];
    for (const k of kinds) kindOptions.push({ value: k, label: KIND_LABELS[k] ? `${KIND_LABELS[k]} (${k})` : k });
    syncOptions(els.unitKindFilter, kindOptions, state.unitKind);

    if (els.unitStatusFilter.value !== state.unitStatus) els.unitStatusFilter.value = state.unitStatus;
    if (els.unitSort.value !== state.unitSort) els.unitSort.value = state.unitSort;
    if (els.unitQuery.value !== state.unitQuery) els.unitQuery.value = state.unitQuery;

    const q = state.unitQuery.trim().toLowerCase();
    const filtered = units
      .map((u, idx) => ({ u, idx, key: unitKey(u, idx) }))
      .filter(({ u }) => {
        if (state.unitMachine === '__none__') { if (u.machineId) return false; }
        else if (state.unitMachine !== 'all' && str(u.machineId) !== state.unitMachine) return false;
        if (!matchesUnitStatus(u, state.unitStatus)) return false;
        if (state.unitKind !== 'all' && str(u.kind) !== state.unitKind) return false;
        if (q) {
          const hay = `${str(u.unitId)} ${str(u.file)} ${unitFiles(u).join(' ')} ${str(u.error)} ${str(u.branch)} ${str(u.sha)}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    if (state.unitSort !== 'default') {
      const timeOf = (u) => num(u.executionMs) ?? num(u.durationMs) ?? -1;
      filtered.sort((a, b) => {
        if (state.unitSort === 'duration') return (timeOf(b.u) - timeOf(a.u)) || (a.idx - b.idx);
        if (state.unitSort === 'file') return primaryFile(a.u).localeCompare(primaryFile(b.u)) || (a.idx - b.idx);
        const ra = UNIT_STATE_SORT_RANK[str(a.u.state)] ?? 9;
        const rb = UNIT_STATE_SORT_RANK[str(b.u.state)] ?? 9;
        return (ra - rb) || (a.idx - b.idx);
      });
    }

    lastFilteredUnits = filtered;
    setText(els.unitsCountLabel, String(filtered.length));
    els.btnResetUnitFilters.disabled = !unitFiltersActive();

    const visible = filtered.slice(0, state.unitLimit);
    unitView.render(
      visible,
      (r) => r.key,
      (item, { u }, key) => {
        const info = unitStateInfo(u);
        const st = str(u.state);
        const files = unitFiles(u);
        const firstFile = primaryFile(u);
        const { dir, base } = splitPath(firstFile);
        const isExpanded = state.expandedUnits.has(key);

        setClass(item.root, [
          'unit-item',
          st === 'failed' ? 'is-problem' : st === 'blocked' ? 'is-blocked' : '',
          isExpanded ? 'is-expanded' : '',
        ].filter(Boolean).join(' '));

        setText(item.badge, info.label);
        setClass(item.badge, `status-badge ${info.cls}`);
        setText(item.kindText, kindLabel(u.kind));
        item.kindText.title = str(u.kind);

        setText(item.fileDir, dir);
        setText(item.fileBase, base || firstFile);
        setHidden(item.filesMore, files.length <= 1);
        setText(item.filesMore, `共 ${files.length} 个`);
        item.fileLine.title = files.length > 1 ? `${firstFile}（共 ${files.length} 个文件，点右侧详情查看全部）` : firstFile;

        setText(item.fileSub, `${str(u.branch || '—')} @${shortSha(u.sha)}${u.error && (st === 'failed' || st === 'blocked') ? ' · 有错误详情' : ''}`);
        item.fileSub.title = `分支 ${str(u.branch)} · 提交 ${str(u.sha)}`;

        const up = unitProgressOf(u);
        setHidden(item.progBox, !up);
        let upSig = '';
        if (up) {
          upSig = [up.total, up.passed, up.failed, up.skipped, up.current].join(',');
          setText(item.progFrac, `已完成 ${up.done}/${up.total}`);
          setText(item.progPass, `通过 ${up.passed}`);
          setText(item.progFail, `失败 ${up.failed}`);
          setText(item.progSkip, `跳过 ${up.skipped}`);
          item.progStats.title = `已完成 ${up.done}/${up.total} 用例`;
          setHidden(item.progCurrent, !up.current);
          setText(item.progCurrent, up.current ? `当前：${up.current}` : '');
          item.progCurrent.title = up.current ? `当前用例：${up.current}` : '';
        }

        setText(item.machineVal, str(u.machineId || '未分配'));
        setText(item.attemptVal, u.attempt !== null && u.attempt !== undefined ? str(u.attempt) : '—');
        item.attemptVal.title = u.attempt !== null && u.attempt !== undefined ? `第 ${u.attempt} 次尝试` : '尝试次数未知';

        const dur = num(u.executionMs) !== null ? num(u.executionMs) : num(u.durationMs);
        setText(item.durVal, dur === null && (st === 'pending' || st === 'reserved') ? '—' : fmtDurMs(dur));
        item.durTitleEl.title = `准备 ${fmtDurMs(num(u.prepareMs))} · 执行 ${fmtDurMs(num(u.executionMs))} · 总计 ${fmtDurMs(num(u.durationMs))}`;

        setAttr(item.toggleBtn, 'aria-expanded', isExpanded ? 'true' : 'false');
        setText(item.toggleLabel, isExpanded ? '收起' : '详情');
        toggleClass(item.chev, 'is-open', isExpanded);

        setHidden(item.detailEl, !isExpanded);
        if (isExpanded) {
          const sig = [
            str(u.unitId), st, str(u.machineId), str(u.attempt), u.started ? 1 : 0,
            str(u.prepareMs), str(u.executionMs), str(u.durationMs), str(u.error), str(u.failureKind),
            str(u.sha), str(u.branch), files.join('|'), upSig,
            str(u.cpuModel), str(u.cpus), str(u.memTotalMb), str(u.gpuModel), str(u.externalUrl),
          ].join('\u0001');
          if (item.detailSig !== sig && !selectionTouches(item.detailEl)) {
            item.detailEl.replaceChildren(...buildUnitDetailContent(u, files));
            item.detailSig = sig;
          }
        }
      },
    );

    const totalUnits = num(job.total) ?? units.length;
    const filterEmptyEl = els.unitsFilteredEmpty;
    if (visible.length === 0) {
      let emptyText = '没有符合当前筛选条件的测试单元';
      if (!Array.isArray(job.units) && totalUnits > 0) emptyText = '服务端未返回该批次的单元明细列表';
      else if (units.length === 0 || totalUnits === 0) emptyText = '该批次没有测试单元';
      setText(filterEmptyEl, emptyText);
      setHidden(filterEmptyEl, false);
    } else {
      setHidden(filterEmptyEl, true);
    }

    const footer = els.unitsFooter;
    if (!footer._built) {
      const note = el('span', 'footer-note');
      const moreBtn = el('button', 'btn btn-xs btn-outline', '加载更多');
      moreBtn.type = 'button';
      moreBtn.addEventListener('click', () => {
        state.unitLimit += DEFAULT_UNIT_LIMIT;
        if (currentJob) renderUnits(currentJob);
      });
      footer.append(note, moreBtn);
      footer._note = note;
      footer._moreBtn = moreBtn;
      footer._built = true;
    }
    setHidden(footer, visible.length === 0 && filtered.length === 0);
    if (visible.length > 0 || filtered.length > 0) {
      setText(footer._note, `显示 ${visible.length} 个 · 筛选匹配 ${filtered.length} 个 · 批次共 ${totalUnits} 个单元`);
      setHidden(footer._moreBtn, visible.length >= filtered.length);
      setText(footer._moreBtn, `加载更多（剩余 ${Math.max(0, filtered.length - visible.length)} 个）`);
    }
  }

  function revealUnit(key) {
    if (!currentJob || !key) return;
    const units = Array.isArray(currentJob.units) ? currentJob.units : [];
    const target = units.find((u, i) => unitKey(u, i) === key);
    if (!target) return;
    state.unitMachine = 'all';
    state.unitStatus = 'all';
    state.unitKind = 'all';
    state.unitQuery = '';
    state.unitSort = 'default';
    state.expandedUnits.add(key);
    renderUnits(currentJob);
    const idx = lastFilteredUnits.findIndex((r) => r.key === key);
    if (idx >= 0 && idx >= state.unitLimit) {
      state.unitLimit = idx + 1;
      renderUnits(currentJob);
    }
    renderLegendOnly(currentJob);
    const item = unitView.get(key);
    if (!item) return;
    try { item.root.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
    toggleClass(item.root, 'is-flash', true);
    if (item.flashTimer) clearTimeout(item.flashTimer);
    item.flashTimer = setTimeout(() => toggleClass(item.root, 'is-flash', false), 1800);
  }

  function scrollToUnitsCard() {
    if (!els.unitsCard || els.unitsCard.hidden) return;
    try { els.unitsCard.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* ignore */ }
  }

  // ---------- 主渲染与连接状态 ----------
  function renderJobsArea() {
    setHidden(els.jobPersonalized, true);
    if (!state.loadedOnce) {
      setHidden(els.initialLoading, state.failures > 0);
      setHidden(els.initialError, state.failures === 0);
      setHidden(els.jobsEmpty, true);
      setHidden(els.jobContent, true);
      if (state.failures > 0) {
        setText(els.initialErrorMsg, `错误原因：${state.lastError || '网络请求失败'}。系统将每 5 秒自动重试，也可点击下方按钮立即重试。`);
      }
      return;
    }

    setHidden(els.initialLoading, true);
    setHidden(els.initialError, true);

    const sortedJobs = sortedJobsDesc();
    const listTop = filteredJobsList(sortedJobs)[0] || null;
    let chosen = null;
    if (state.followLatest) {
      // 跟随最新 = 左侧批次列表当前筛选下可见的第一条（最新一条），不再跳到下方某个 running/queued 批次
      chosen = listTop;
      state.selectedJobId = chosen ? str(chosen.id) : null;
    } else {
      chosen = sortedJobs.find((j) => str(j.id) === str(state.selectedJobId)) || null;
    }
    const selectedId = chosen ? str(chosen.id) : null;
    renderBatchList(sortedJobs, selectedId);

    if (!chosen) {
      currentJob = null;
      lastDetailJobId = null;
      currentWaitingId = null;
      setHidden(els.jobsEmpty, false);
      setHidden(els.jobContent, true);
      setHidden(els.jobPersonalized, true);
      if (sortedJobs.length === 0) {
        setText(els.jobsEmptyTitle, '暂无测试批次');
        setText(els.jobsEmptyDesc, 'TestHub 当前没有匹配的批次（物理机与 GA 统一按批次展示，含单任务批次）。可清空搜索词或切回最新批次。');
        setHidden(els.btnClearJobFilter, sortedJobs.length !== 0 || (!state.jobSearch && ubState.machineKind === 'all'));
      } else {
        setText(els.jobsEmptyTitle, '所选批次不在当前返回列表中');
        setText(els.jobsEmptyDesc, '该批次可能已被当前搜索条件过滤，或暂未返回。可切回最新批次继续查看。');
        setHidden(els.btnClearJobFilter, false);
      }
      setText(els.batchCountLabel, String(sortedJobs.length));
      return;
    }

    // 通用层：物理、GA、历史批次统一走同一套 renderSelectedJob（#jobContent）；
    // 个性化层：通用层下方按批次类型补充 GitHub Jobs 表、实测硬件卡、Run 外链等（#job-personalized）。
    if (!Array.isArray(chosen.units) || chosen.units.length === 0 || (Array.isArray(chosen.ciJobs) && chosen.ciJobs.length > 0)) ensureUnifiedBatchRuns(chosen.id, false);
    const batchItems = ubDetailState.batchId === str(chosen.id) ? ubDetailState.items : [];
    const viewJob = detailJobView(chosen, batchItems);
    setHidden(els.jobsEmpty, true);
    setHidden(els.jobContent, false);
    renderSelectedJob(viewJob);
    renderPersonalizedDetail(chosen);
  }

  function ubBatchSig(items) {
    return items.map((b) => {
      const nc = normalizeCounts(b);
      const jobSig = Array.isArray(b.ciJobs) ? b.ciJobs.map((j) => `${j.status}:${j.conclusion || ''}`).join(',') : '';
      return `${b.id}|${b.status}|${b.paused ? 1 : 0}|${nc.done}|${nc.total}|${b.nodes ? b.nodes.length : 0}|${batchPoolInfo(b).key}|${b.finishedAt || 0}|${jobSig}`;
    }).join('\n');
  }

  async function fetchUnifiedBatches(forceRender = false) {
    if (ubState.loading) {
      if (forceRender) ubState.rerenderAfter = true;
      return;
    }
    ubState.loading = true;
    const params = new URLSearchParams({ limit: '200' });
    if (ubState.machineKind === 'physical' || ubState.machineKind === 'ga') params.set('machineKind', ubState.machineKind);
    if (str(ubState.q).trim()) params.set('q', str(ubState.q).trim());
    try {
      const resp = await fetch(`${BATCHES_ENDPOINT}?${params.toString()}`, {
        method: 'GET', cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const payload = await resp.json();
      if (!payload || !Array.isArray(payload.items)) throw new Error('批次响应格式不正确');
      ubState.batches = payload.items;
      const sig = ubBatchSig(ubState.batches);
      const changed = forceRender || ubState.rerenderAfter || !ubState.loaded || sig !== ubState.sig;
      ubState.rerenderAfter = false;
      ubState.sig = sig;
      ubState.loaded = true;
      if (changed && state.loadedOnce) renderJobsArea();
    } catch {
      ubState.rerenderAfter = false;
      if (!ubState.loaded && state.loadedOnce) renderJobsArea();
    } finally {
      ubState.loading = false;
    }
  }

  function scheduleUnifiedBatchSearch() {
    if (ubState.timer) clearTimeout(ubState.timer);
    ubState.timer = setTimeout(() => {
      ubState.timer = null;
      ubState.q = str(state.jobSearch).trim();
      void fetchUnifiedBatches(true);
    }, 300);
  }

  function ensureUnifiedBatchRuns(batchId, force = false) {
    const id = str(batchId);
    if (!id) return;
    if (ubDetailState.loading) {
      if (ubDetailState.batchId !== id) ubDetailState.queuedBatchId = id;
      return;
    }
    if (!force && ubDetailState.batchId === id && Date.now() - ubDetailState.loadedAt < 8000) return;
    const isSame = ubDetailState.batchId === id;
    ubDetailState.loading = true;
    ubDetailState.error = '';
    if (!isSame) {
      ubDetailState.batchId = id;
      ubDetailState.items = [];
      ubDetailState.loadedAt = 0;
    }
    fetch(`${RUNS_ENDPOINT}?${new URLSearchParams({ batch: id, limit: '500' }).toString()}`, {
      method: 'GET', cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' },
    })
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .then((payload) => {
        ubDetailState.items = payload && Array.isArray(payload.items) ? payload.items : [];
        ubDetailState.loadedAt = Date.now();
      })
      .catch((err) => {
        ubDetailState.error = str(err && err.message, '明细加载失败');
        ubDetailState.loadedAt = Date.now() - 2500;
      })
      .finally(() => {
        ubDetailState.loading = false;
        const queuedId = ubDetailState.queuedBatchId;
        ubDetailState.queuedBatchId = '';
        if (queuedId && queuedId !== id) {
          ensureUnifiedBatchRuns(queuedId, true);
          return;
        }
        if (state.loadedOnce && str(state.selectedJobId || '') === id) renderJobsArea();
      });
  }

  function ubCiJobStatus(j) {
    const st = str(j && j.status);
    if (st !== 'completed') return (st === 'queued' || st === 'requested' || st === 'waiting') ? 'queued' : 'running';
    const c = str(j && j.conclusion);
    if (c === 'success') return 'passed';
    if (c === 'cancelled' || c === 'skipped') return 'cancelled';
    return 'failed';
  }

  function ubFmtMem(mb) {
    const n = num(mb);
    if (n === null || n <= 0) return '—';
    return n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`;
  }

  function ubRenderTable(headers, rows) {
    const wrapEl = el('div', 'ub-table-wrap');
    const table = el('table', 'ub-table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of headers) hr.appendChild(el('th', '', h));
    thead.appendChild(hr);
    const tbody = el('tbody');
    for (const cells of rows) {
      const tr = el('tr');
      for (const c of cells) {
        const td = el('td');
        if (c && typeof c === 'object' && c.nodeType) td.appendChild(c);
        else setText(td, c === null || c === undefined || c === '' ? '—' : String(c));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.append(thead, tbody);
    wrapEl.appendChild(table);
    return wrapEl;
  }

  function ubHwCell(cpuText, subText) {
    const box = el('div');
    box.append(el('div', 'ub-cell-main', cpuText || '—'));
    if (subText) box.append(el('div', 'ub-cell-sub', subText));
    return box;
  }

  function ciJobKind(name, fallback) {
    const n = str(name);
    if (n.startsWith('playwright')) return 'game-e2e';
    if (n.startsWith('server-unit')) return 'server-unit';
    if (n.startsWith('game-unit') || n.startsWith('unit-')) return 'game-unit';
    if (n.startsWith('test-hub')) return 'test-hub';
    return str(fallback || '') || 'tooling';
  }

  // 把 SQLite 文件执行行（/api/runs?batch=... 返回）转成通用详情组件可渲染的单元结构
  function runRowToUnit(it, idx, input, job) {
    const rawState = str(it.state || it.status);
    let state = 'pending';
    if (Object.prototype.hasOwnProperty.call(UNIT_STATE_META, rawState)) state = rawState;
    else if (rawState === 'queued') state = 'pending';
    else if (rawState === 'success') state = 'passed';
    const totalCount = num(it.totalCount);
    let progress;
    if (totalCount !== null && totalCount > 0) {
      const p = Math.max(0, Math.min(totalCount, Number(it.passedCount) || 0));
      const f = Math.max(0, Math.min(totalCount - p, Number(it.failedCount) || 0));
      progress = { total: totalCount, passed: p, failed: f, skipped: 0 };
    }
    const isGaRow = it.machineKind === 'ga' || str(it.machineId).startsWith('ga-ci') || job.source === 'ga-ci';
    const unit = {
      unitId: str(it.runKey || it.unitId || ('run-row-' + idx)),
      kind: str(it.kind || job.sampleKind || 'tooling'),
      file: str(it.file || ''),
      files: Array.isArray(it.files) && it.files.length ? it.files : (it.file ? [it.file] : []),
      branch: str(it.branch || input.branch || job.branch || '') || null,
      sha: str(it.sha || input.sha || job.sha || '') || null,
      state,
      machineId: str(it.machineId || (isGaRow ? 'ga-ci' : '')) || null,
      machineKind: isGaRow ? 'ga' : (str(it.machineKind) || 'physical'),
      cpuModel: it.cpuModel ?? null,
      cpus: num(it.cpus),
      memTotalMb: num(it.memTotalMb),
      gpuModel: it.gpuModel ?? null,
      attempt: num(it.attempt) ?? 1,
      started: state !== 'pending' || Boolean(it.startedAt),
      startedAt: num(it.startedAt),
      finishedAt: num(it.finishedAt),
      durationMs: num(it.durationMs),
      executionMs: num(it.durationMs),
      prepareMs: null,
      error: it.error ?? null,
      externalUrl: it.externalUrl || (isGaRow ? job.externalUrl : null) || null,
    };
    if (progress) unit.progress = progress;
    return unit;
  }

  // 尚未产出文件级结果的 GitHub 执行任务映射为通用单元（让「正在执行的测试」实时显示运行中的 Job）
  function jobUnitFromCiJob(j, input, job) {
    const ciSt = ubCiJobStatus(j);
    const state = ciSt === 'queued' ? 'pending' : ciSt;
    const t0 = Date.parse(str(j && j.startedAt || '')) || null;
    const t1 = Date.parse(str(j && j.completedAt || '')) || null;
    const dur = t0 !== null ? Math.max(0, (t1 || Date.now()) - t0) : null;
    const h = j && j.host && typeof j.host === 'object' ? j.host : null;
    const label = str(j && j.name || '') || `Job ${str(j && j.id || '')}`;
    return {
      unitId: 'ci-job-' + str(j && j.id || label),
      kind: ciJobKind(j && j.name, job.sampleKind),
      file: label,
      files: [],
      branch: input.branch || null,
      sha: input.sha || null,
      state,
      machineId: 'ga-ci',
      machineKind: 'ga',
      cpuModel: h ? h.cpuModel ?? null : null,
      cpus: h ? num(h.cpus) : null,
      memTotalMb: h ? num(h.memTotalMb) : null,
      gpuModel: h && h.gpu ? h.gpu.model ?? null : null,
      attempt: 1,
      started: state !== 'pending' || t0 !== null,
      startedAt: t0,
      finishedAt: t1,
      durationMs: dur,
      executionMs: dur,
      prepareMs: null,
      error: state === 'failed' ? `GitHub Job ${str(j.conclusion || 'failure')}（文件级结果未产出或回收中，详见下方执行任务与 Job 日志）` : null,
      externalUrl: j.htmlUrl || job.externalUrl || null,
    };
  }

  // 通用层视图模型：把 GA（ghci:）、历史归档批次规整为与统一物理批次同构的 job 视图，供 renderSelectedJob 复用
  function detailJobView(job, batchItems = []) {
    const input = inputsOf(job)[0] || { branch: str(job.branch || ''), sha: str(job.sha || '') };
    const view = {
      ...job,
      repo: str(job.repo || '') || (job.source === 'ga-ci' ? 'GitHub Actions' : 'testhub'),
      inputs: inputsOf(job),
    };
    if (Array.isArray(job.units) && job.units.length > 0) return view;

    const rows = Array.isArray(batchItems) ? batchItems : [];
    const fileRows = rows.filter((it) => it && !it.isJobEntry);
    const units = fileRows.map((it, idx) => runRowToUnit(it, idx, input, job));
    const coveredJobs = new Set();
    for (const it of fileRows) {
      const gid = Number(it.githubJobId) || 0;
      if (gid > 0) coveredJobs.add(gid);
    }
    const ciJobs = Array.isArray(job.ciJobs) ? job.ciJobs : [];
    for (const j of ciJobs) {
      const name = str(j && j.name || '');
      if (name === 'prepare' || name === 'game-build') continue;
      if (coveredJobs.has(Number(j.id))) continue;
      if (j && j.status === 'completed' && num(j.importedFiles) !== null && num(j.importedFiles) > 0) continue;
      units.push(jobUnitFromCiJob(j, input, job));
    }

    if (units.length > 0) {
      view.units = units;
      view.total = units.length;
      view.counts = null; // 按 units 重算计数，确保 KPI、进度条、摘要与单元明细完全一致
    } else {
      view.units = undefined; // 无明细时由 renderUnits/normalizeCounts 走 job.counts 汇总降级提示
    }
    return view;
  }

  // 个性化层：放在通用详情下方，仅展示该批次类型特有的信息（GitHub Run/Jobs 与硬件概览）
  function renderPersonalizedDetail(job) {
    if (!els.jobPersonalized) return;
    const isGa = job.source === 'ga-ci';
    const ciJobs = Array.isArray(job.ciJobs) ? job.ciJobs : [];
    const batchItems = ubDetailState.batchId === str(job.id) ? ubDetailState.items : [];
    const fileItems = batchItems.filter((it) => it && !it.isJobEntry);
    const container = el('section', 'card ub-detail job-personalized-card');

    if (isGa) {
      const sec = el('div', 'ub-section');
      const head = el('div', 'ub-section-head');
      head.appendChild(el('h4', 'ub-section-title', 'GitHub Actions 运行'));
      const link = makeExternalLinkBtn(job.externalUrl, '在 GitHub 查看 Run ↗');
      if (link) head.appendChild(link);
      sec.appendChild(head);
      const line = el('div', 'ci-host-line');
      line.appendChild(el('span', '', str(job.title || 'GitHub Actions 批次') + (job.runNumber ? `（Run #${job.runNumber}）` : '')));
      if (ubDetailState.loading) line.appendChild(el('span', 'muted-xs', ' · 正在更新执行明细…'));
      sec.appendChild(line);
      container.appendChild(sec);
    }

    // 硬件概览：GA 与历史归档物理批次显示抽象执行节点硬件卡（活跃统一批次已在各单元与下方节点卡片展示）
    if (isGa || job.historyOnly === true) {
      const sec = el('div', 'ub-section');
      const head = el('div', 'ub-section-head');
      head.appendChild(el('h4', 'ub-section-title', '执行机器（抽象执行节点 · CPU / 内存）'));
      sec.appendChild(head);
      const nodeWrap = el('div', 'ub-nodes');
      const nodes = Array.isArray(job.nodes) ? job.nodes : [];
      if (nodes.length) {
        nodes.slice(0, 12).forEach((n, idx) => {
          const chip = el('div', 'hw-summary-card');
          chip.title = str(n.runnerName || n.machineId || '');
          const cpuLine = shortCpuModel(n.cpuModel) + (num(n.cpus) !== null ? ` · ${num(n.cpus)} 线程` : '');
          const subLine = `${ubFmtMem(n.memTotalMb)} 内存 · ${shortGpuLabel(n.gpuModel, n.gpuKind)}`;
          chip.append(
            el('div', 'ub-node-top', isGa ? `GA 节点 #${idx + 1}` : str(n.machineId)),
            el('div', 'ub-node-sub', cpuLine),
            el('div', 'ub-node-sub', subLine),
          );
          nodeWrap.appendChild(chip);
        });
      } else {
        nodeWrap.appendChild(el('div', 'ub-node-sub', isGa ? 'Runner 启动并输出环境信息后自动显示 CPU / 内存' : '暂无节点硬件信息'));
      }
      sec.appendChild(nodeWrap);
      container.appendChild(sec);
    }

    if (ciJobs.length) {
      const jobSec = el('div', 'ub-section');
      const jh = el('div', 'ub-section-head');
      jh.append(el('h4', 'ub-section-title', `批次内执行任务 · GitHub Jobs（${ciJobs.length}）`));
      jobSec.appendChild(jh);
      const rows = ciJobs.map((j) => {
        const jm = jobStatusMeta(ubCiJobStatus(j));
        const statusNode = el('span', `status-badge ${jm.cls}`, jm.label);
        const jFiles = fileItems.filter((it) => Number(it.githubJobId) === Number(j.id));
        let fileText = '—';
        if (jFiles.length) {
          const p = jFiles.filter((x) => x.status === 'passed').length;
          const f = jFiles.filter((x) => x.status === 'failed' || x.status === 'blocked').length;
          fileText = `通过 ${p} · 失败 ${f}（共 ${jFiles.length}）`;
        } else if (num(j.importedFiles)) {
          fileText = `已回收 ${j.importedFiles} 文件`;
        } else if (j.status === 'completed') {
          fileText = j.name === 'prepare' || j.name === 'game-build' ? '无文件级报告（准备/构建任务）' : '无文件级结果（可能被跳过或无输出）';
        }
        const t0 = Date.parse(str(j.startedAt || '')) || 0;
        const t1 = Date.parse(str(j.completedAt || '')) || 0;
        const dur = t0 ? fmtDurMs(Math.max(0, (t1 || Date.now()) - t0)) : '—';
        const linkCell = makeExternalLinkBtn(j.htmlUrl || job.externalUrl, 'Job ↗') || el('span', '', '—');
        const h = j.host;
        const subHw = h ? `${ubFmtMem(h.memTotalMb)} 内存 · ${shortGpuLabel(h.gpu && h.gpu.model, h.gpu && h.gpu.kind)}` : (j.runnerName ? `Runner：${j.runnerName}` : '等待 Job 日志环境信息');
        const hwMain = h ? `${shortCpuModel(h.cpuModel)}${num(h.cpus) !== null ? ` · ${num(h.cpus)} 线程` : ''}` : '待日志回收 CPU';
        return [
          ubHwCell(str(j.name || `Job ${j.id}`), `Job #${j.id}`),
          statusNode,
          ubHwCell(hwMain, subHw),
          fileText,
          dur,
          linkCell,
        ];
      });
      jobSec.appendChild(ubRenderTable(['执行任务', '状态', '执行机器（CPU · 内存）', '文件结果', '耗时', '外链'], rows));
      container.appendChild(jobSec);
    }

    if (!container.childNodes.length) {
      setHidden(els.jobPersonalized, true);
      return;
    }
    els.jobPersonalized.replaceChildren(container);
    setHidden(els.jobPersonalized, false);
  }

  function renderOfflineAndStaleBanners() {
    const showOffline = state.loadedOnce && state.failures > 0;
    setHidden(els.offlineBanner, !showOffline);
    if (showOffline) {
      setText(els.offlineTitle, '与 TestHub 观察入口连接中断，正在展示最后已知状态');
      setText(
        els.offlineDetail,
        `最近成功获取于 ${state.lastFetchAt ? fmtClock(state.lastFetchAt) : '—'}，已连续失败 ${state.failures} 次（${state.lastError || '网络错误'}）。历史选择、筛选与展开状态已保留，系统每 5 秒自动重试。`,
      );
    }

    let staleMs = 0;
    const updatedMs = state.data ? Date.parse(str(state.data.updatedAt)) : NaN;
    if (Number.isFinite(updatedMs)) staleMs = Math.max(0, Date.now() - updatedMs);
    const showStale = state.loadedOnce && state.failures === 0 && staleMs > 45000;
    setHidden(els.staleBanner, !showStale);
    if (showStale) {
      setText(els.staleText, `服务端快照更新时间为 ${fmtClock(updatedMs)}（约 ${Math.round(staleMs / 1000)} 秒前），快照推进较慢，请留意后续刷新。`);
    }
  }

  function renderViewerLatency() {
    if (!els.viewerLatencyVal) return;
    const samples = viewerLatency.samples;
    if (!samples.length) { setText(els.viewerLatencyVal, '—'); return; }
    const avg = Math.round(samples.reduce((acc, v) => acc + v, 0) / samples.length);
    setText(els.viewerLatencyVal, `${avg} ms`);
    if (els.viewerLatency) els.viewerLatency.title = `浏览者浏览器到 TestHub server 的平均往返延迟：最近 ${samples.length} 次刷新采样平均 ${avg} ms`;
  }

  async function sampleViewerLatency() {
    if (viewerLatency.inflight) return;
    viewerLatency.inflight = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const startedAt = performance.now();
      const resp = await fetch(VIEWER_LATENCY_ENDPOINT, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      await resp.arrayBuffer();
      const rtt = Math.max(0, Math.round(performance.now() - startedAt));
      if (!Number.isFinite(rtt)) return;
      viewerLatency.samples.push(rtt);
      if (viewerLatency.samples.length > VIEWER_LATENCY_SAMPLE_LIMIT) viewerLatency.samples.shift();
      renderViewerLatency();
    } catch { /* 延迟探测失败不影响主状态刷新 */ } finally {
      clearTimeout(timeoutId);
      viewerLatency.inflight = false;
    }
  }

  function renderAll() {
    if (!state.data) return;
    renderJobsArea();
    renderNodes(state.data);
    renderDeployments(state.data);
    renderRunsMachineOptions();
    renderOfflineAndStaleBanners();
    updateClockUI();
  }

  function updateClockUI() {
    const hiddenTab = Boolean(document.hidden);
    const inflight = Boolean(state.inflight);

    const updatedMs = state.data ? Date.parse(str(state.data.updatedAt)) : NaN;
    setText(els.dataUpdatedAt, Number.isFinite(updatedMs) ? fmtClock(updatedMs) : '—');
    els.dataUpdatedAt.title = state.data && state.data.updatedAt ? `服务端快照时间：${str(state.data.updatedAt)}` : '服务端快照时间';
    setText(els.dataAge, state.lastFetchAt ? `${fmtAgo(Math.max(0, Date.now() - state.lastFetchAt))}获取` : '');

    let pillCls = 'conn-pill is-warn';
    let pillText = '正在连接';
    if (state.failures > 0) {
      pillCls = 'conn-pill is-bad';
      pillText = state.loadedOnce ? '连接中断' : '连接失败';
    } else if (hiddenTab) {
      pillCls = 'conn-pill is-muted';
      pillText = '后台暂停';
    } else if (state.userPaused) {
      pillCls = 'conn-pill is-muted';
      pillText = '自动已暂停';
    } else if (state.loadedOnce) {
      pillCls = 'conn-pill is-ok';
      pillText = '实时连接';
    }
    setClass(els.connPill, pillCls);
    setText(els.connText, pillText);
    els.connPill.title = state.failures > 0 ? `连续失败 ${state.failures} 次：${state.lastError}` : pillText;

    const downSec = state.nextRunAt > 0 ? Math.max(0, Math.ceil((state.nextRunAt - Date.now()) / 1000)) : 0;
    let fetchMeta = '每 5 秒自动刷新，页签隐藏时暂停';
    if (hiddenTab) fetchMeta = '页签隐藏中，自动刷新已暂停 · 回到页面立即同步';
    else if (state.userPaused) fetchMeta = `已手动暂停自动刷新 · 最近获取 ${state.lastFetchAt ? fmtClock(state.lastFetchAt) : '—'}`;
    else if (state.failures > 0) fetchMeta = `最近成功获取 ${state.lastFetchAt ? fmtClock(state.lastFetchAt) : '—'} · ${downSec} 秒后重试`;
    else if (inflight) fetchMeta = state.loadedOnce ? '正在同步最新状态…' : '正在请求首次状态数据…';
    else if (state.loadedOnce) fetchMeta = `最近获取 ${fmtClock(state.lastFetchAt)} · ${downSec} 秒后刷新`;
    setText(els.fetchMeta, fetchMeta);

    toggleClass(els.refreshSvg, 'is-spinning', inflight);
    setText(els.btnToggleAutoLabel, state.userPaused ? '恢复自动' : '暂停自动');
    setAttr(els.btnToggleAuto, 'aria-pressed', state.userPaused ? 'true' : 'false');
    const useEl = $('icon-toggle-use');
    if (useEl) setAttr(useEl, 'href', state.userPaused ? '#i-play' : '#i-pause');

    if (currentJob && !els.jobContent.hidden) updateKpiSubmittedSub(currentJob);
    for (const ref of batchElapsedRefs.values()) {
      if (!TERMINAL_JOB_STATES.has(str(ref.job && ref.job.status))) setText(ref.elapsed, batchElapsedText(ref.job));
    }
  }

  function clearNextTimer() {
    if (state.nextTimer) {
      clearTimeout(state.nextTimer);
      state.nextTimer = null;
    }
  }

  function scheduleNext() {
    clearNextTimer();
    if (state.userPaused || document.hidden) {
      state.nextRunAt = 0;
      updateClockUI();
      return;
    }
    state.nextRunAt = Date.now() + REFRESH_INTERVAL_MS;
    state.nextTimer = setTimeout(() => {
      state.nextTimer = null;
      poll();
    }, REFRESH_INTERVAL_MS);
    updateClockUI();
  }

  function poll() {
    if (state.inflight) return state.inflight;
    clearNextTimer();
    state.nextRunAt = 0;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const run = (async () => {
      try {
        const resp = await fetch(STATUS_ENDPOINT, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}`);
        const payload = await resp.json();
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new Error('返回内容不是有效的状态对象');
        }
        if (payload.nodes !== undefined && !Array.isArray(payload.nodes)) {
          throw new Error('返回字段 nodes 格式不正确');
        }
        if (payload.jobs !== undefined && !Array.isArray(payload.jobs)) {
          throw new Error('返回字段 jobs 格式不正确');
        }
        if (!Array.isArray(payload.nodes)) payload.nodes = [];
        if (!Array.isArray(payload.jobs)) payload.jobs = [];
        // 可选字段（旧版 Hub 可能缺失）：缺失或非对象一律安全置为 null，不阻断 machines/jobs 渲染
        for (const key of ['cpuBudget', 'github', 'githubCi', 'deployments', 'hubInfo', 'gameRelease', 'gameDevRelease', 'anzhiServer']) {
          const v = payload[key];
          if (v !== undefined && v !== null && (typeof v !== 'object' || Array.isArray(v))) payload[key] = null;
        }

        state.data = payload;
        state.loadedOnce = true;
        state.lastFetchAt = Date.now();
        state.failures = 0;
        state.lastError = '';
        renderAll();
        void sampleViewerLatency();
        void fetchUnifiedBatches();
        if (runsState.loaded && els.runsAutoRefresh && els.runsAutoRefresh.checked && !document.hidden) {
          void fetchRuns({ silent: true });
        }
      } catch (err) {
        state.failures += 1;
        state.lastError = err && err.name === 'AbortError'
          ? `请求超时（${FETCH_TIMEOUT_MS / 1000} 秒无响应）`
          : str(err && err.message, '网络请求失败');
        if (!state.loadedOnce) renderJobsArea();
        renderOfflineAndStaleBanners();
        reportPageError("fetch", err);
      } finally {
        clearTimeout(timeoutId);
        state.inflight = null;
        scheduleNext();
        updateClockUI();
      }
    })();

    state.inflight = run;
    updateClockUI();
    return run;
  }

  // ---------- 部署状态小板块 ----------
  function toTimeMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
    if (typeof value === 'string' && value.trim()) {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return ms;
    }
    return null;
  }

  function deployStatusMeta(dep, item) {
    if (!dep || !dep.configured) return { label: '未配置 Token', cls: 'b-muted', tone: '' };
    if (!item || !item.status || item.status === 'none') return { label: '尚未运行', cls: 'b-muted', tone: '' };
    if (item.status !== 'completed') {
      const running = item.status === 'in_progress' || item.status === 'queued';
      return { label: running ? '正在部署' : str(item.status), cls: running ? 'b-running' : 'b-queued', tone: 'is-live' };
    }
    const c = str(item.conclusion);
    if (c === 'success') return { label: '部署成功', cls: 'b-passed', tone: 'is-ok' };
    if (c === 'failure') return { label: '部署失败', cls: 'b-failed', tone: 'is-bad' };
    if (c === 'cancelled') return { label: '已取消', cls: 'b-muted', tone: '' };
    return { label: c || '未知结果', cls: 'b-warn', tone: '' };
  }

  function fillDeployCard(prefix, refs, dep, item) {
    const { cardEl, badgeEl, timeEl, agoEl, branchEl, wfEl, linkEl } = refs;
    const meta = deployStatusMeta(dep, item);
    setText(badgeEl, meta.label);
    setClass(badgeEl, `status-badge ${meta.cls}`);
    if (cardEl) setClass(cardEl, `deploy-card${meta.tone ? ` ${meta.tone}` : ''}`);
    const startMs = item ? toTimeMs(item.createdAt) : null;
    const updMs = item ? toTimeMs(item.updatedAt) : null;
    const showMs = item && item.status === 'completed' ? (updMs ?? startMs) : startMs;
    setText(timeEl, showMs !== null ? fmtFullTime(showMs) : '—');
    setText(agoEl, showMs !== null ? `${fmtAgo(Math.max(0, Date.now() - showMs))}` : '');
    if (timeEl) timeEl.title = item ? `触发时间：${startMs !== null ? fmtFullTime(startMs) : '—'} · 更新时间：${updMs !== null ? fmtFullTime(updMs) : '—'}` : '暂无部署运行记录';
    if (branchEl) {
      const br = item && (item.branch || item.headBranch) ? str(item.branch || item.headBranch) : '';
      setText(branchEl, br ? `分支：${br}` : '分支 —');
      branchEl.title = item
        ? `目标部署分支：${br || '—'} · 触发 ref：${item.headBranch ? str(item.headBranch) : '—'} · 触发方式：${item.event ? str(item.event) : '—'}${item.workflowId === 'deploy-game-dev.yml' && br && item.headBranch && br !== item.headBranch ? '（dev 服直接原样部署目标分支，触发 ref 只是读取工作流定义的分支）' : ''}`
        : '暂无部署运行记录';
    }
    if (item && item.workflowId) {
      const runNo = item.runNumber ? ` #${item.runNumber}` : '';
      setText(wfEl, `${str(item.workflowId)}${runNo}`);
    } else if (wfEl && (prefix === 'game' || prefix === 'game-dev')) {
      setText(wfEl, prefix === 'game' ? 'deploy-game.yml' : 'deploy-game-dev.yml');
    }
    updateGithubLink(linkEl, item && item.htmlUrl);
  }

  function fillDeployLiveBar(item, liveRelease, versionEl, timeEl) {
    const lastOk = item && item.lastSuccess && typeof item.lastSuccess === 'object' ? item.lastSuccess : null;
    const runningSha = liveRelease && liveRelease.version ? str(liveRelease.version) : (lastOk && lastOk.headSha ? str(lastOk.headSha) : '');
    const matchedTime = runningSha && lastOk && lastOk.headSha === runningSha
      ? toTimeMs(lastOk.updatedAt)
      : (item && item.conclusion === 'success' && item.headSha === runningSha ? toTimeMs(item.updatedAt) : null);
    const liveBranch = lastOk && lastOk.headSha === runningSha && (lastOk.branch || lastOk.headBranch) ? str(lastOk.branch || lastOk.headBranch) : '';
    setText(versionEl, runningSha ? runningSha.slice(0, 12) : '—');
    if (versionEl) versionEl.title = runningSha
      ? `当前实际运行版本：${runningSha}${liveBranch ? `（分支 ${liveBranch}）` : ''}${liveRelease && liveRelease.appVersion ? `（appVersion ${liveRelease.appVersion}）` : ''}`
      : '尚未探测到当前运行版本';
    setText(timeEl, matchedTime !== null ? fmtFullTime(matchedTime) : '—');
    if (timeEl) timeEl.title = matchedTime !== null
      ? '该当前版本对应的成功部署完成时间'
      : '未匹配到该版本对应的部署完成时间（指定 source_branch 部署时 workflow head_sha 为触发分支 SHA，实际运行版本以上方 release.json 为准）';
  }

  function renderDeployments(data) {
    if (!data || !els.deploySyncNote) return;
    const dep = data.deployments && typeof data.deployments === 'object' ? data.deployments : null;
    const items = dep && Array.isArray(dep.items) ? dep.items : [];
    const gameItem = items.find((it) => it && it.key === 'game-server') || null;
    const gameDevItem = items.find((it) => it && it.key === 'game-server-dev') || null;
    const hubItem = items.find((it) => it && it.key === 'test-hub') || null;

    fillDeployCard('game', {
      cardEl: els.deployCardGameServer, badgeEl: els.deployGameBadge, timeEl: els.deployGameTime,
      agoEl: els.deployGameAgo, branchEl: els.deployGameBranch, wfEl: els.deployGameWf, linkEl: els.deployGameLink,
    }, dep, gameItem);
    fillDeployCard('game-dev', {
      cardEl: els.deployCardGameServerDev, badgeEl: els.deployGameDevBadge, timeEl: els.deployGameDevTime,
      agoEl: els.deployGameDevAgo, branchEl: els.deployGameDevBranch, wfEl: els.deployGameDevWf, linkEl: els.deployGameDevLink,
    }, dep, gameDevItem);
    fillDeployCard('hub', {
      cardEl: els.deployCardTestHub, badgeEl: els.deployHubBadge, timeEl: els.deployHubTime,
      agoEl: els.deployHubAgo, branchEl: els.deployHubBranch, wfEl: els.deployHubWf, linkEl: els.deployHubLink,
    }, dep, hubItem);

    let note = '部署记录来自 GitHub Actions（每分钟缓存）';
    if (!dep) note = '旧版 Hub 未提供部署状态数据';
    else if (!dep.configured) note = '未配置 GitHub token，无法查询 GitHub Actions 部署状态';
    else {
      const fms = toTimeMs(dep.fetchedAt);
      note = `GitHub 同步：${fms !== null ? fmtFullTime(fms) : '尚未同步'}${dep.stale ? '（缓存/重试中）' : ''}${dep.errorCode ? ` · ${str(dep.errorCode)}` : ''}`;
    }
    setText(els.deploySyncNote, note);

    // 上半部始终展示最近一次 workflow run 状态；下半部统一展示「当前运行版本 + 版本时间」
    const gameLive = data.gameRelease && typeof data.gameRelease === 'object' ? data.gameRelease : null;
    const gameDevLive = data.gameDevRelease && typeof data.gameDevRelease === 'object' ? data.gameDevRelease : null;
    const hub = data.hubInfo && typeof data.hubInfo === 'object' ? data.hubInfo : null;

    fillDeployLiveBar(gameItem, gameLive, els.deployGameLiveVersion, els.deployGameLiveTime);
    fillDeployLiveBar(gameDevItem, gameDevLive, els.deployGameDevLiveVersion, els.deployGameDevLiveTime);

    const hubVer = hub && hub.version ? str(hub.version) : (hubItem && hubItem.headSha ? str(hubItem.headSha) : '');
    const hubVerMs = hub ? (toTimeMs(hub.deployedAt) ?? toTimeMs(hub.startedAt)) : null;
    setText(els.deployHubLiveVersion, hubVer ? (hubVer === 'dev/未标记' ? hubVer : hubVer.slice(0, 12)) : '—');
    els.deployHubLiveVersion.title = hubVer ? `当前运行 Hub 版本：${hubVer}` : '尚未探测到当前运行 Hub 版本';
    setText(els.deployHubLiveTime, hubVerMs !== null ? fmtFullTime(hubVerMs) : '—');
    const startedMs = hub ? toTimeMs(hub.startedAt) : null;
    els.deployHubLiveTime.title = startedMs !== null
      ? `包构建时间：${fmtFullTime(toTimeMs(hub.deployedAt))} · 进程启动：${fmtFullTime(startedMs)} · 已运行 ${fmtSpanMs(Math.max(0, Date.now() - startedMs))}`
      : '当前 Hub 版本时间';
  }

  // ---------- 设置弹框（节点 / GA 池共用骨架，单写入口 settingsWrite） ----------
  async function settingsWrite(path, body) {
    if (!SETTINGS_WRITE_PATH_RE.test(path)) throw new Error('该路径不在允许的管理设置范围内');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const resp = await fetch(path, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) throw new Error('登录状态无效，请刷新页面重新登录管理员账号');
        const detail = data && (data.error || data.message) ? String(data.error || data.message) : `HTTP ${resp.status}`;
        throw new Error(`保存失败：${str(detail).slice(0, 200)}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function distributeCliConfig(machineId, buttonEl) {
    const id = str(machineId).trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id) || id.startsWith('__')) { showToast('机器名非法'); return; }
    if (buttonEl) buttonEl.disabled = true;
    try {
      showToast(`正在向 ${id} 下发 cli.json 配置…`);
      await settingsWrite('./v1/nodes/' + id + '/cli-config', {});
      showToast(`已向 ${id} 下发配置，等待 TestAgent 写入确认`);
    } catch (err) {
      showToast(`分发配置失败：${str(err && err.message ? err.message : err).slice(0, 80)}`);
    } finally {
      if (buttonEl) buttonEl.disabled = false;
      if (state.data) poll();
    }
  }

  function showModalError(message) {
    if (!els.settingsError) return;
    setText(els.settingsError, message);
    setHidden(els.settingsError, !message);
  }

  function makeTextInput(value, { placeholder = '', maxLength = 200, inputMode = '' } = {}) {
    const input = el('input', 'text-input');
    input.type = 'text';
    input.value = str(value);
    if (placeholder) input.placeholder = placeholder;
    if (maxLength) input.maxLength = maxLength;
    if (inputMode) input.inputMode = inputMode;
    input.spellcheck = false;
    return input;
  }

  function makeSelectInput(value, options) {
    const select = el('select', 'text-input');
    for (const [v, label] of options) {
      const opt = el('option', '', label);
      opt.value = v;
      select.appendChild(opt);
    }
    select.value = str(value);
    return select;
  }

  function makeModalField(labelText, control, hintText) {
    const wrap = el('label', 'modal-field');
    wrap.append(el('span', 'modal-label', labelText), control);
    if (hintText) wrap.appendChild(el('p', 'modal-hint', hintText));
    return wrap;
  }

  function makeModalCheck(labelText, checked, hintText) {
    const wrap = el('div');
    const lab = el('label', 'modal-check-row');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(checked);
    lab.append(cb, el('span', '', labelText));
    wrap.appendChild(lab);
    if (hintText) wrap.appendChild(el('p', 'modal-hint', hintText));
    return { wrap, checkbox: cb };
  }

  function openSettingsShell(title, contentNodes, collect, { saveLabel = '保存设置' } = {}) {
    activeModal = { collect, saving: false, saveLabel };
    setText(els.settingsTitle, title);
    showModalError('');
    els.settingsBody.replaceChildren(...contentNodes);
    els.settingsSave.disabled = false;
    setText(els.settingsSave, saveLabel);
    setHidden(els.settingsModal, false);
    document.body.style.overflow = 'hidden';
    const firstInput = els.settingsBody.querySelector('input:not([type="checkbox"]), select');
    if (firstInput && typeof firstInput.focus === 'function') {
      setTimeout(() => { try { firstInput.focus(); } catch { /* ignore */ } }, 30);
    }
  }

  function closeSettingsModal() {
    activeModal = null;
    setHidden(els.settingsModal, true);
    if (els.settingsBody) els.settingsBody.replaceChildren();
    document.body.style.overflow = '';
  }

  async function handleSettingsSave() {
    if (!activeModal || activeModal.saving) return;
    let requests;
    try {
      requests = activeModal.collect();
    } catch (err) {
      showModalError(str(err && err.message, '输入校验未通过'));
      return;
    }
    if (!requests.length) {
      closeSettingsModal();
      showToast('设置无变更');
      return;
    }
    activeModal.saving = true;
    showModalError('');
    els.settingsSave.disabled = true;
    setText(els.settingsSave, '提交中…');
    try {
      let toastMessage = '';
      for (const req of requests) {
        await settingsWrite(req.path, req.body);
        if (req && req.successMessage) toastMessage = str(req.successMessage);
      }
      closeSettingsModal();
      showToast(toastMessage || '设置已保存并生效');
      if (state.data) poll();
    } catch (err) {
      showModalError(str(err && err.message, '保存请求失败，请检查网络或令牌'));
      const restoreLabel = activeModal && activeModal.saveLabel ? activeModal.saveLabel : '保存设置';
      if (activeModal) activeModal.saving = false;
      els.settingsSave.disabled = false;
      setText(els.settingsSave, restoreLabel);
    }
  }

  function parseLabelsInput(raw) {
    const list = [...new Set(str(raw).split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean))];
    if (list.length > 32) throw new Error('标签最多 32 个');
    for (const l of list) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/.test(l)) throw new Error(`标签「${l}」格式非法（仅限字母/数字开头，可含 . _ : -）`);
    }
    return list;
  }

  function findNodeById(machineId) {
    const nodes = state.data && Array.isArray(state.data.nodes) ? state.data.nodes : [];
    return nodes.find((n) => n && str(n.machineId) === machineId) || null;
  }

  function openNodeSettings(machineId) {
    if (!machineId) return;
    const node = findNodeById(machineId);
    if (node && node.displayOnly === true) return;

    const origRemark = node && node.remark !== null && node.remark !== undefined ? str(node.remark) : '';
    const remarkInput = makeTextInput(origRemark, { placeholder: '例如：书房独显机', maxLength: 32 });
    const origEnabled = node ? node.enabled !== false : true;
    const enabledSelect = makeSelectInput(String(origEnabled), [['true', '启用派单'], ['false', '停用派单（在途收尾）']]);
    const origDelivery = node && node.delivery ? str(node.delivery) : 'auto';
    const deliverySelect = makeSelectInput(origDelivery, [['auto', 'auto · 自动（推荐）'], ['hub', 'hub · 仅 Hub 拉取'], ['seed', 'seed · 本地种子']]);
    const origWeight = node && num(node.weight) !== null ? Number(node.weight) : 5;
    const weightInput = makeTextInput(String(origWeight), { maxLength: 6, inputMode: 'numeric' });
    const origLabels = node && Array.isArray(node.labels) ? node.labels.map(String) : [];
    const labelsInput = makeTextInput(origLabels.join(', '), { placeholder: 'multi-instance', maxLength: 600 });

    const row1 = el('div', 'modal-grid-3');
    row1.append(makeModalField('备注名（留空清除）', remarkInput), makeModalField('派单开关', enabledSelect), makeModalField('调度权重', weightInput, '默认 5，越大越优先'));
    const row2 = el('div', 'modal-grid-2');
    row2.append(makeModalField('投递方式（delivery）', deliverySelect), makeModalField('标签（逗号分隔）', labelsInput));

    const bodyNodes = [
      el('p', 'modal-section-note', `物理机 ${machineId} · 修改保存后由 Hub 立即生效；权重用于服务端在物理机池与 GA 间分配。`),
      row1,
      row2,
    ];

    const multiChk = makeModalCheck('启用多实例并发（multi-instance）', origLabels.includes('multi-instance'));
    multiChk.checkbox.addEventListener('change', () => {
      const parts = labelsInput.value.split(/[,，\s]+/).map((s) => s.trim()).filter((s) => s && s !== 'multi-instance');
      if (multiChk.checkbox.checked) parts.push('multi-instance');
      labelsInput.value = parts.join(', ');
    });
    labelsInput.addEventListener('input', () => {
      multiChk.checkbox.checked = labelsInput.value.split(/[,，\s]+/).includes('multi-instance');
    });
    bodyNodes.push(multiChk.wrap);

    const wdCurrent = node && node.workDir ? str(node.workDir).trim() : '';
    const wdCustomOrig = node && node.workDirCustom ? str(node.workDirCustom).trim() : '';
    const wdDefault = node && node.workDirDefault ? str(node.workDirDefault).trim() : wdCurrent;
    const nodeWorkDirInput = makeTextInput(wdCustomOrig, { maxLength: 240, placeholder: wdDefault || '跟随全局默认目录' });
    bodyNodes.push(makeModalField('本机跑测试目录（本机覆盖，留空跟随全局默认）', nodeWorkDirInput,
      `仅作用于本机 ${machineId}：填写本机专属目录则覆盖顶部全局默认；留空则跟随全局默认目录（当前全局默认：${wdDefault || '待上报'}）。当前 TestAgent 实际上报目录：${wdCurrent || '待上报'}。保存后下一次心跳切换并写回本机 agent.json，正在跑的任务继续用旧目录跑完。`));

    const curB = (node && node.cpuBudget && typeof node.cpuBudget === 'object') ? node.cpuBudget : ((state.data && state.data.cpuBudget) || {});
    const initBudgetVals = {
      targetPercent: Number(curB.targetPercent ?? 65),
      hardCapPercent: Number(curB.hardCapPercent ?? 70),
      maxInstances: Number(curB.maxInstances ?? 3),
      deadbandPercent: Number(curB.deadbandPercent ?? 10),
      minExpandIntervalMs: Number(curB.minExpandIntervalMs ?? 15000),
      minFreeMemMbPerInstance: Number(curB.minFreeMemMbPerInstance ?? 2048),
    };
    const bTarget = makeTextInput(String(initBudgetVals.targetPercent), { maxLength: 3, inputMode: 'numeric' });
    const bHardCap = makeTextInput(String(initBudgetVals.hardCapPercent), { maxLength: 3, inputMode: 'numeric' });
    const bMaxInst = makeTextInput(String(initBudgetVals.maxInstances), { maxLength: 4, inputMode: 'numeric' });
    const bDeadband = makeTextInput(String(initBudgetVals.deadbandPercent), { maxLength: 3, inputMode: 'numeric' });
    const bExpandMs = makeTextInput(String(initBudgetVals.minExpandIntervalMs), { maxLength: 8, inputMode: 'numeric' });
    const bMemMb = makeTextInput(String(initBudgetVals.minFreeMemMbPerInstance), { maxLength: 8, inputMode: 'numeric' });
    const budgetInputs = { bTarget, bHardCap, bMaxInst, bDeadband, bExpandMs, bMemMb };

    const bGrid = el('div', 'modal-grid-3');
    bGrid.append(
      makeModalField('目标 CPU (%)', bTarget, '默认 65，1..100'),
      makeModalField('CPU 硬顶 (%)', bHardCap, '默认 70，可设 100'),
      makeModalField('最大实例数', bMaxInst, '默认 3，≥ 1'),
    );
    const bAdvGrid = el('div', 'modal-grid-3');
    bAdvGrid.append(
      makeModalField('目标死区 (%)', bDeadband, '默认 10，0..100'),
      makeModalField('扩路间隔 (ms)', bExpandMs, '默认 15000，≥ 0'),
      makeModalField('最小内存 (MB)', bMemMb, '默认 2048，0 不限'),
    );
    const bAdv = el('details', 'modal-adv');
    bAdv.append(el('summary', '', '高级参数（死区 / 扩路间隔 / 最小内存）'), bAdvGrid);
    bodyNodes.push(el('div', 'modal-subhead', 'CPU 预算（默认继承 Hub，修改即生效）'), bGrid, bAdv);

    openSettingsShell(`节点设置 · ${machineId}`, bodyNodes, () => {
      const requests = [];
      const basePath = `./v1/nodes/${encodeURIComponent(machineId)}`;
      const cleanedRemark = remarkInput.value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32);
      if (cleanedRemark !== origRemark) requests.push({ path: `${basePath}/remark`, body: { remark: cleanedRemark } });

      const policyBody = {};
      const nextEnabled = enabledSelect.value === 'true';
      if (!node || nextEnabled !== origEnabled) policyBody.enabled = nextEnabled;
      const nextDelivery = deliverySelect.value;
      if (!node || nextDelivery !== origDelivery) policyBody.delivery = nextDelivery;
      const rawW = str(weightInput.value).trim();
      if (!/^\d+$/.test(rawW) || Number(rawW) < 1) throw new Error('调度权重必须是 >= 1 的整数');
      if (Number(rawW) !== origWeight) policyBody.weight = Number(rawW);

      const readInt = (input, min, max, label) => {
        const raw = str(input.value).trim();
        if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
          throw new Error(max === Infinity ? `${label} 必须是 >= ${min} 的整数` : `${label} 必须是 ${min}..${max} 的整数`);
        }
        return Number(raw);
      };
      const nextB = {
        targetPercent: readInt(budgetInputs.bTarget, 1, 100, '目标 CPU'),
        hardCapPercent: readInt(budgetInputs.bHardCap, 1, 100, 'CPU 硬顶'),
        maxInstances: readInt(budgetInputs.bMaxInst, 1, Infinity, '最大实例数'),
        deadbandPercent: readInt(budgetInputs.bDeadband, 0, 100, '目标死区'),
        minExpandIntervalMs: readInt(budgetInputs.bExpandMs, 0, Infinity, '扩路间隔'),
        minFreeMemMbPerInstance: readInt(budgetInputs.bMemMb, 0, Infinity, '最小内存'),
      };
      if (nextB.targetPercent > nextB.hardCapPercent) throw new Error('目标 CPU 不能高于 CPU 硬顶');
      const patch = {};
      for (const k of Object.keys(nextB)) if (Number(nextB[k]) !== Number(initBudgetVals[k])) patch[k] = nextB[k];
      if (Object.keys(patch).length) policyBody.cpuBudget = patch;
      const nextWdCustom = str(nodeWorkDirInput.value).trim();
      if (/[\x00-\x1f]/.test(nextWdCustom)) throw new Error('本机跑测试目录不能包含控制字符');
      if (nextWdCustom !== wdCustomOrig) policyBody.workDir = nextWdCustom ? nextWdCustom : null;
      if (Object.keys(policyBody).length) requests.push({ path: `${basePath}/policy`, body: policyBody });

      const nextLabels = parseLabelsInput(labelsInput.value);
      const origSet = new Set(origLabels);
      const nextSet = new Set(nextLabels);
      const add = nextLabels.filter((l) => !origSet.has(l));
      const remove = origLabels.filter((l) => !nextSet.has(l));
      if (add.length || remove.length) {
        const labelBody = {};
        if (add.length) labelBody.add = add;
        if (remove.length) labelBody.remove = remove;
        requests.push({ path: `${basePath}/labels`, body: labelBody });
      }
      return requests;
    });
  }

  async function openHubSettings() {
    let current = { retentionDays: 3, workDir: null, defaultWorkDir: 'D:\\.runtime\\testhub\\work', updatedAt: null };
    try {
      const resp = await fetch('./v1/data-retention', { cache: 'no-store', credentials: 'same-origin', redirect: 'manual' });
      if (resp.ok) {
        const data = await resp.json();
        if (data && typeof data === 'object') {
          if (Number.isInteger(data.retentionDays)) current.retentionDays = data.retentionDays;
          if (typeof data.workDir === 'string' && data.workDir) current.workDir = data.workDir;
          if (typeof data.defaultWorkDir === 'string' && data.defaultWorkDir) current.defaultWorkDir = data.defaultWorkDir;
          current.updatedAt = data.updatedAt || null;
        }
      }
    } catch { /* 读取失败仍打开默认 3 天，保存时由服务端校验 */ }
    const defaultWd = current.defaultWorkDir || 'D:\\.runtime\\testhub\\work';
    const initialWd = current.workDir || defaultWd;
    const daysInput = makeTextInput(String(current.retentionDays), { maxLength: 3, inputMode: 'numeric' });
    const workDirInput = makeTextInput(initialWd, { maxLength: 240, placeholder: defaultWd });
    const runNow = makeModalCheck('保存后立即触发一次清理（通知在线 TestAgent 与 Hub 自身马上清扫超期与临时数据）', false,
      '不勾选时也会通过下一次心跳（几秒内）把保留天数与工作目录下发给 TestAgent；平时每 24 小时（一天）按该策略自动滚动清理一次。');
    const updatedText = current.updatedAt ? `当前配置最后更新：${current.updatedAt}` : '当前为默认配置';
    openSettingsShell('TestHub 设置', [
      el('p', 'modal-section-note', '全局默认只作未单独覆盖机器的默认值下发：顶部全局目录是各物理机的默认工作目录（可被单机「设置」里的本机跑测试目录覆盖）；临时文件统一放系统临时目录下的 testhub 子目录（<系统tmp>/testhub），随时可能被清理、丢了不影响。' + updatedText),
      makeModalField('全局默认跑测试目录（默认 D:\\.runtime\\testhub\\work）', workDirInput,
        '只传递默认值给未在本机「设置」中单独覆盖目录的物理机（默认 D:\\.runtime\\testhub\\work）；本机已覆盖的机器继续用本机目录不受影响。留空恢复系统默认目录；正在跑的任务继续用旧目录跑完不串目录。'),
      makeModalField('测试数据保留天数（1..90 天，默认 3 天）', daysInput,
        '工作目录下的测试证据 evidence/ 与过期检出 checkouts/（含 <sha> 与 slot-*）按该天数保留；临时目录（<系统tmp>/testhub 及系统 tmp 下的 dreamtown-e2e-* 孤儿）由 holder 存活与短保护期控制，在每日定时清理或手动立即清理时清扫。在跑任务与热备服务占用的目录绝不清理。'),
      runNow.wrap,
    ], () => {
      const raw = str(daysInput.value).trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 90) throw new Error('保留天数必须是 1..90 的整数');
      const retentionDays = Number(raw);
      const wdRaw = str(workDirInput.value).trim();
      const body = { retentionDays };
      if (!wdRaw) body.workDir = null;
      else if (wdRaw !== initialWd) body.workDir = wdRaw;
      if (runNow.checkbox.checked) body.runNow = true;
      return [{ path: './v1/data-retention', body, successMessage: body.runNow ? '已保存设置并触发立即清理' : 'TestHub 设置已保存并下发' }];
    });
  }

  function openGaPoolSettings() {
    const gh = state.data && state.data.github && typeof state.data.github === 'object' ? state.data.github : {};
    const weightInput = makeTextInput(String(Number.isInteger(gh.weight) ? gh.weight : 100), { maxLength: 6, inputMode: 'numeric' });
    const maxParallelInput = makeTextInput(String(Number.isInteger(gh.maxParallel) ? gh.maxParallel : 5), { maxLength: 2, inputMode: 'numeric' });
    const ownerInput = makeTextInput(gh.owner || 'RockyLOMO', { maxLength: 39 });
    const repoInput = makeTextInput(gh.repo || 'edge-node-kit', { maxLength: 100 });
    const wfInput = makeTextInput(gh.workflowId || 'test.yml', { maxLength: 100 });
    const refInput = makeTextInput(gh.ref || 'main', { maxLength: 200 });

    const grid = el('div', 'modal-grid-2');
    grid.append(
      makeModalField('GA 调度权重 weight（0..100000，默认 100）', weightInput, '物理机权重默认 5、GA 权重默认 100；服务端按权重分配可上 GA 的任务（FPS 固有走物理机，优先非必须）。设为 0 表示权重分配不派 GA。'),
      makeModalField('GA 最大并发 maxParallel（1..20，默认 5）', maxParallelInput, 'GA 全局并发预算上限：单次 GA 运行的 matrix 分片数取 min(maxParallel, 文件数)；公开仓 workflow max-parallel 硬顶 20（GitHub 托管 Linux 并发上限）。所有 Hub 触发的 GA 运行固定在同一 ref 的 concurrency 组串行排队（只保留 1 个 pending，Hub 已串行触发防顶替），不同批次不会无限叠加并发。'),
      makeModalField('运行分支 ref', refInput, '公开仓上运行原生 CI 的分支，默认 main'),
      makeModalField('GitHub Owner', ownerInput),
      makeModalField('公开测试仓库名', repoInput),
      makeModalField('Workflow 文件', wfInput, '公开仓 .github/workflows/ 下的文件名，默认 test.yml'),
    );

    openSettingsShell('GA 设置', [
      el('p', 'modal-section-note', 'GA 与物理机统一由 TestHub server 按权重调度：调用方只提交测试列表和可选 prefer，不能单独指定 GA。Hub 单向调用 GitHub 官方 API 触发公开仓原生 test.yml 并从公开日志回收结果与硬件信息；GA 绝不连接 TestHub。修改落盘 ga-config.json 热生效。'),
      grid,
    ], () => {
      const rawW = str(weightInput.value).trim();
      if (!/^\d+$/.test(rawW) || Number(rawW) > 100000) throw new Error('GA 权重必须是 0..100000 的整数');
      const weight = Number(rawW);
      const rawMp = str(maxParallelInput.value).trim();
      if (!/^(?:[1-9]|1\d|20)$/.test(rawMp)) throw new Error('GA 最大并发 maxParallel 必须是 1..20 的整数');
      const maxParallel = Number(rawMp);
      const owner = str(ownerInput.value).trim();
      const repo = str(repoInput.value).trim();
      const workflowId = str(wfInput.value).trim();
      const ref = str(refInput.value).trim();
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error('GitHub Owner 格式非法');
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo.includes('..')) throw new Error('公开测试仓库名格式非法');
      if (!/^(?:[A-Za-z0-9._-]+\.ya?ml|\d+)$/.test(workflowId)) throw new Error('Workflow 文件名格式非法（如 test.yml）');
      if (!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(ref) || ref.includes('..')) throw new Error('运行分支 ref 格式非法');

      const full = { weight, maxParallel, owner, repo, workflowId, ref };
      const current = {
        weight: Number.isInteger(gh.weight) ? gh.weight : 100,
        maxParallel: Number.isInteger(gh.maxParallel) ? gh.maxParallel : 5,
        owner: str(gh.owner || 'RockyLOMO'),
        repo: str(gh.repo || 'edge-node-kit'),
        workflowId: str(gh.workflowId || 'test.yml'),
        ref: str(gh.ref || 'main'),
      };
      const body = {};
      for (const key of Object.keys(full)) if (full[key] !== current[key]) body[key] = full[key];
      return Object.keys(body).length ? [{ path: './v1/ga-config', body }] : [];
    });
  }

  // ---------- 统一测试执行记录搜索（物理机与 GA 同构） ----------
  function fetchRuns({ resetOffset = false, silent = false } = {}) {
    if (resetOffset) runsState.offset = 0;
    if (runsState.inflight) {
      runsState.rerunAfter = true;
      return runsState.inflight;
    }
    const params = new URLSearchParams();
    if (runsState.machineKind !== 'all') params.set('machineKind', runsState.machineKind);
    if (runsState.machine !== 'all') params.set('machine', runsState.machine);
    if (runsState.status !== 'all') params.set('status', runsState.status);
    if (runsState.kind !== 'all') params.set('kind', runsState.kind);
    if (runsState.q.trim()) params.set('q', runsState.q.trim().slice(0, 200));
    params.set('limit', String(RUNS_PAGE_SIZE));
    params.set('offset', String(runsState.offset));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    runsState.loading = true;
    if (!silent && !runsState.loaded) {
      setText(els.runsMeta, '正在查询测试执行记录…');
    }

    const run = (async () => {
      try {
        const resp = await fetch(`${RUNS_ENDPOINT}?${params.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('返回数据格式不正确');
        runsState.items = data.items;
        runsState.total = num(data.total) !== null ? Number(data.total) : data.items.length;
        runsState.error = '';
        runsState.loaded = true;
      } catch (err) {
        runsState.error = err && err.name === 'AbortError' ? '查询超时（10 秒无响应）' : str(err && err.message, '查询失败');
      } finally {
        clearTimeout(timer);
        runsState.loading = false;
        runsState.inflight = null;
        renderRunsPanel();
        if (runsState.rerunAfter) {
          runsState.rerunAfter = false;
          void fetchRuns({ silent: true });
        }
      }
    })();
    runsState.inflight = run;
    return run;
  }

  function renderRunsMachineOptions() {
    if (!els.runsMachine) return;
    const nodes = state.data && Array.isArray(state.data.nodes) ? state.data.nodes : [];
    const byId = new Map();
    for (const n of nodes) {
      if (!n || !n.machineId) continue;
      const id = str(n.machineId);
      const kind = machineKindOf(n);
      if (runsState.machineKind === 'physical' && kind !== 'physical') continue;
      if (runsState.machineKind === 'ga' && kind !== 'ga') continue;
      byId.set(id, kind);
    }
    if (runsState.machineKind === 'all' || runsState.machineKind === 'ga') byId.set('ga-ci', 'ga');
    const entries = [...byId.entries()].sort((a, b) => {
      if (a[1] !== b[1]) return a[1] === 'physical' ? -1 : 1;
      return a[0].localeCompare(b[0]);
    });
    const sig = JSON.stringify(entries);
    if (sig === runsMachineSig) return;
    runsMachineSig = sig;

    if (runsState.machine !== 'all' && runsState.machine !== 'ga-ci' && !byId.has(runsState.machine)) {
      runsState.machine = 'all';
      els.runsMachine.value = 'all';
    }
    const opts = [el('option', '', runsState.machineKind === 'ga' ? '全部 GA 槽位' : runsState.machineKind === 'physical' ? '全部物理机' : '全部机器')];
    opts[0].value = 'all';
    for (const [id, kind] of entries) {
      const o = el('option', '', id === 'ga-ci' ? 'ga-ci（GitHub 原生 CI）' : `${id}${kind === 'ga' ? '（GA）' : ''}`);
      o.value = id;
      opts.push(o);
    }
    els.runsMachine.replaceChildren(...opts);
    els.runsMachine.value = runsState.machine;
  }

  function renderRunsKindOptions() {
    if (!els.runsKind || runsKindSig) return;
    const entries = Object.entries(KIND_LABELS);
    runsKindSig = 'done';
    const opts = [el('option', '', '全部类型')];
    opts[0].value = 'all';
    for (const [k, label] of entries) {
      const o = el('option', '', label);
      o.value = k;
      opts.push(o);
    }
    els.runsKind.replaceChildren(...opts);
    els.runsKind.value = runsState.kind;
  }

  function runDetailField(label, value, full = false) {
    const wrap = el('div', `run-detail-item${full ? ' full' : ''}`);
    wrap.append(el('span', 'run-detail-k', `${label}：`), document.createTextNode(str(value)));
    return wrap;
  }

  function buildRunDetailRow(it) {
    const tr = el('tr', 'run-detail-row');
    const td = el('td');
    td.colSpan = 8;
    const grid = el('div', 'run-detail-grid');
    const files = Array.isArray(it.files) && it.files.length ? it.files : (it.file ? [it.file] : []);
    grid.append(
      runDetailField('单元 ID', it.unitId || '—'),
      runDetailField('批次 ID', it.jobId || '—'),
      runDetailField('尝试次数', `第 ${it.attempt || 1} 次${it.live ? ' · 实时进行中' : ''}`),
      runDetailField('分支 / SHA', `${it.branch || '—'} / ${it.sha ? str(it.sha).slice(0, 10) : '—'}`),
      runDetailField('机器类别 / GPU', `${it.machineKind === 'ga' ? 'GA' : '物理机'} / ${it.gpuModel || '未上报'}`),
      runDetailField('机器 ID', it.machineId || '—'),
      runDetailField(`文件清单（${files.length} 个）`, files.join('、') || '—', true),
    );
    if (it.error) {
      const errWrap = el('div', 'run-detail-item full');
      errWrap.append(el('div', 'run-detail-k', '错误 / 阻塞摘要'), el('div', 'run-err-box', str(it.error).slice(0, 1800)));
      grid.appendChild(errWrap);
    }
    td.appendChild(grid);
    tr.appendChild(td);
    return tr;
  }

  function runCell(cls, text) {
    const td = el('td', cls);
    if (text !== undefined) setText(td, text);
    return td;
  }

  function renderRunsPanel() {
    if (!els.runsTbody) return;
    setText(els.runsTotalTag, runsState.loaded ? String(runsState.total) : '—');
    const pageNo = Math.floor(runsState.offset / RUNS_PAGE_SIZE) + 1;
    setText(els.runsPageLabel, `第 ${pageNo} 页`);
    setText(els.runsMeta, runsState.loaded
      ? `共匹配 ${runsState.total} 条记录（显示 ${runsState.items.length} 条）${runsState.loading ? ' · 刷新中…' : ''}`
      : (runsState.loading ? '查询中…' : '尚未查询'));

    if (els.btnRunsPrev) els.btnRunsPrev.disabled = runsState.loading || runsState.offset === 0;
    if (els.btnRunsNext) els.btnRunsNext.disabled = runsState.loading || (runsState.offset + runsState.items.length >= runsState.total);

    setHidden(els.runsError, !runsState.error);
    if (runsState.error) setText(els.runsError, `搜索失败：${runsState.error}（可点击「搜索」重试）`);

    setHidden(els.runsEmpty, !(runsState.loaded && runsState.items.length === 0));
    if (els.runsEmpty) setText(els.runsEmpty, runsState.error ? '本次查询失败，可点击「搜索」重试' : '没有符合条件的测试执行记录（物理机与 GA 均已纳入统一检索）');

    if (selectionTouches(els.runsTbody)) return;
    const nodes = [];
    for (const it of runsState.items) {
      if (!it || typeof it !== 'object') continue;
      const tr = el('tr', 'run-row');
      const stMeta = UNIT_STATE_META[it.status] || { label: str(it.status || '未知'), cls: 'b-muted' };
      const statusTd = runCell('rt-state');
      const badgeWrap = el('span', 'status-badge ' + stMeta.cls, stMeta.label);
      statusTd.appendChild(badgeWrap);
      if (it.live) statusTd.appendChild(el('span', 'live-tag', '实时'));

      const machineTd = runCell('rt-machine');
      const mBtn = el('button', 'link-btn rt-machine-btn', str(it.machineId || '—'));
      mBtn.type = 'button';
      mBtn.title = '点击只看这台机器的测试记录';
      mBtn.addEventListener('click', () => openRunsForMachine(str(it.machineId || '')));
      machineTd.append(mBtn, el('span', 'rt-sub', str(it.machineId) === 'ga-ci' ? 'GitHub 原生 CI' : it.machineKind === 'ga' ? 'GA' : '物理机'));

      const kindTd = runCell('rt-kind', KIND_LABELS[it.kind] || str(it.kind || '—'));

      const fileTd = runCell('rt-file');
      const fSpan = el('span', 'rt-file-main', str(it.file || (Array.isArray(it.files) ? it.files[0] : '') || '—'));
      fSpan.title = Array.isArray(it.files) && it.files.length ? it.files.join('\n') : str(it.file);
      fileTd.appendChild(fSpan);
      if (Array.isArray(it.files) && it.files.length > 1) fileTd.appendChild(el('span', 'rt-sub', `共 ${it.files.length} 个文件`));
      else if (it.branch) fileTd.appendChild(el('span', 'rt-sub', `分支 ${str(it.branch)}`));

      const passTd = runCell('rt-pass');
      if (num(it.totalCount) !== null) {
        passTd.appendChild(el('span', 'mono', `${num(it.passedCount) ?? 0}/${it.totalCount}`));
        if (num(it.failedCount) && it.failedCount > 0) passTd.appendChild(el('span', 'rt-sub rt-sub-fail', `失败 ${it.failedCount}`));
      } else {
        passTd.textContent = '—';
      }

      const durTd = runCell('rt-dur mono', it.durationMs !== null && it.durationMs !== undefined ? fmtDurMs(it.durationMs) : '—');

      const timeTd = runCell('rt-time');
      if (it.finishedAt) {
        timeTd.append(el('span', 'mono', fmtFullTime(it.finishedAt)), el('span', 'rt-sub', `${fmtAgo(Math.max(0, Date.now() - it.finishedAt))}前完成`));
      } else if (it.startedAt) {
        timeTd.append(el('span', 'mono', fmtFullTime(it.startedAt)), el('span', 'rt-sub', '已开始'));
      } else {
        timeTd.textContent = '—';
      }

      const actTd = runCell('rt-act');
      const actWrap = el('div', 'rt-actions');
      const key = str(it.runKey || `${it.unitId}:${it.attempt}`);
      const expanded = runsState.expanded.has(key);
      const detailBtn = el('button', 'link-btn', expanded ? '收起' : '详情');
      detailBtn.type = 'button';
      detailBtn.addEventListener('click', () => {
        if (runsState.expanded.has(key)) runsState.expanded.delete(key);
        else runsState.expanded.add(key);
        renderRunsPanel();
      });
      actWrap.appendChild(detailBtn);
      const ghLink = makeExternalLinkBtn(it.externalUrl, 'GitHub ↗');
      if (ghLink) actWrap.appendChild(ghLink);
      if (it.jobId && !str(it.jobId).startsWith('ghci:')) {
        const jobBtn = el('button', 'link-btn', '批次');
        jobBtn.type = 'button';
        jobBtn.title = '跳到该测试所属批次详情';
        jobBtn.addEventListener('click', () => {
          const exists = getJobsArray().some((j) => str(j.id) === str(it.jobId));
          if (!exists) { showToast('该批次已超出当前列表缓存，可通过批号搜索'); return; }
          selectJob(str(it.jobId), true);
          if (els.jobContent && !els.jobContent.hidden) els.jobContent.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        actWrap.appendChild(jobBtn);
      }
      actTd.appendChild(actWrap);

      tr.append(statusTd, machineTd, kindTd, fileTd, passTd, durTd, timeTd, actTd);
      nodes.push(tr);
      if (expanded) nodes.push(buildRunDetailRow(it));
    }
    els.runsTbody.replaceChildren(...nodes);
  }

  function openRunsForMachine(machineId) {
    if (!machineId) return;
    state.jobSearch = machineId;
    if (els.jobSearch) els.jobSearch.value = machineId;
    ubState.q = machineId;
    if (machineId === 'ga-ci') {
      ubState.machineKind = 'ga';
      if (els.jobMachineKindFilter) els.jobMachineKindFilter.value = 'ga';
    }
    void fetchUnifiedBatches();
    renderBatchList(sortedJobsDesc(), str(state.selectedJobId || ''));
    try { els.batchPanel?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* ignore */ }
  }

  // ---------- 交互绑定 ----------
  function setUnitStatusFilter(value, scroll) {
    state.unitStatus = value;
    state.unitLimit = DEFAULT_UNIT_LIMIT;
    if (currentJob) {
      renderUnits(currentJob);
      renderLegendOnly(currentJob);
    }
    if (scroll) scrollToUnitsCard();
  }

  function resetUnitFilters() {
    state.unitMachine = 'all';
    state.unitStatus = 'all';
    state.unitKind = 'all';
    state.unitSort = 'default';
    state.unitQuery = '';
    state.unitLimit = DEFAULT_UNIT_LIMIT;
    if (currentJob) {
      renderUnits(currentJob);
      renderLegendOnly(currentJob);
    }
  }

  function bindEvents() {
    $('btn-refresh').addEventListener('click', () => { poll(); });
    $('btn-retry').addEventListener('click', () => { poll(); });
    $('btn-initial-retry').addEventListener('click', () => { poll(); });

    els.btnToggleAuto.addEventListener('click', () => {
      state.userPaused = !state.userPaused;
      updateClockUI();
      if (!state.userPaused) poll();
      else scheduleNext();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        clearNextTimer();
        state.nextRunAt = 0;
        updateClockUI();
      } else {
        poll();
      }
    });

    window.addEventListener('online', () => {
      if (!document.hidden && !state.userPaused) poll();
    });

    els.btnCopyJob.addEventListener('click', () => {
      if (currentJob) copyText(currentJob.id, '完整批号');
    });

    els.btnParentJob.addEventListener('click', () => {
      if (!currentParentId) return;
      const exists = getJobsArray().some((j) => str(j.id) === currentParentId);
      if (exists) selectJob(currentParentId, false);
    });

    els.btnWaitingJob.addEventListener('click', () => {
      if (!currentWaitingId || els.btnWaitingJob.disabled) return;
      if (getJobsArray().some((j) => str(j.id) === currentWaitingId)) selectJob(currentWaitingId, false);
    });

    els.btnFollowLatest.addEventListener('click', followLatestNow);
    els.btnClearJobFilter.addEventListener('click', () => {
      state.jobSearch = '';
      els.jobSearch.value = '';
      state.jobStatusFilter = 'all';
      els.jobStatusFilter.value = 'all';
      ubState.q = '';
      ubState.machineKind = 'all';
      if (els.jobMachineKindFilter) els.jobMachineKindFilter.value = 'all';
      void fetchUnifiedBatches();
      followLatestNow();
    });

    els.jobSearch.addEventListener('input', () => {
      state.jobSearch = els.jobSearch.value;
      scheduleUnifiedBatchSearch();
    });
    els.jobSearch.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const sorted = sortedJobsDesc();
      const q = state.jobSearch.trim().toLowerCase().replace(/^#/, '');
      const exact = q ? sorted.find((j) => str(j.id).toLowerCase() === q) : null;
      const target = exact || filteredJobsList(sorted)[0] || null;
      if (target) {
        selectJob(target.id, false);
        els.jobSearch.blur();
      } else if (q) {
        showToast('未找到匹配该搜索词的批次');
      }
    });

    els.jobStatusFilter.addEventListener('change', () => {
      state.jobStatusFilter = els.jobStatusFilter.value;
      renderBatchList(sortedJobsDesc(), currentJob ? str(currentJob.id) : str(state.selectedJobId || ''));
    });

    if (els.jobMachineKindFilter) {
      els.jobMachineKindFilter.addEventListener('change', () => {
        ubState.machineKind = str(els.jobMachineKindFilter.value || 'all');
        void fetchUnifiedBatches(true);
      });
    }

    const toggleBatchBody = () => {
      state.batchListCollapsed = !state.batchListCollapsed;
      applyBatchCollapsed();
    };
    els.btnToggleBatches.addEventListener('click', toggleBatchBody);

    els.btnFilterActive.addEventListener('click', () => setUnitStatusFilter('__active', true));
    els.btnFilterFailures.addEventListener('click', () => setUnitStatusFilter('__problem', true));
    els.btnToggleActiveMore.addEventListener('click', () => {
      state.activeExpandedAll = !state.activeExpandedAll;
      if (currentJob) renderActiveSummary(currentJob, normalizeCounts(currentJob));
    });
    els.btnToggleFailMore.addEventListener('click', () => {
      state.failExpandedAll = !state.failExpandedAll;
      if (currentJob) renderFailureSummary(currentJob, normalizeCounts(currentJob));
    });

    els.unitMachineFilter.addEventListener('change', () => {
      state.unitMachine = els.unitMachineFilter.value;
      state.unitLimit = DEFAULT_UNIT_LIMIT;
      if (currentJob) renderUnits(currentJob);
    });
    els.unitStatusFilter.addEventListener('change', () => {
      setUnitStatusFilter(els.unitStatusFilter.value, false);
    });
    els.unitKindFilter.addEventListener('change', () => {
      state.unitKind = els.unitKindFilter.value;
      state.unitLimit = DEFAULT_UNIT_LIMIT;
      if (currentJob) renderUnits(currentJob);
    });
    els.unitSort.addEventListener('change', () => {
      state.unitSort = els.unitSort.value;
      state.unitLimit = DEFAULT_UNIT_LIMIT;
      if (currentJob) renderUnits(currentJob);
    });
    els.unitQuery.addEventListener('input', () => {
      state.unitQuery = els.unitQuery.value;
      state.unitLimit = DEFAULT_UNIT_LIMIT;
      if (currentJob) renderUnits(currentJob);
    });
    els.btnResetUnitFilters.addEventListener('click', resetUnitFilters);

    els.btnExpandUnits.addEventListener('click', () => {
      if (!lastFilteredUnits.length) {
        showToast('当前没有可展开的筛选结果');
        return;
      }
      const slice = lastFilteredUnits.slice(0, EXPAND_ALL_CAP);
      for (const r of slice) state.expandedUnits.add(r.key);
      state.unitLimit = Math.max(state.unitLimit, slice.length);
      if (currentJob) renderUnits(currentJob);
      if (lastFilteredUnits.length > EXPAND_ALL_CAP) {
        showToast(`已展开前 ${EXPAND_ALL_CAP} 个单元（共匹配 ${lastFilteredUnits.length} 个）`);
      }
    });

    els.btnCollapseUnits.addEventListener('click', () => {
      state.expandedUnits.clear();
      if (currentJob) renderUnits(currentJob);
    });

    // 设置弹框与统一搜索事件
    if (els.btnGaPoolSettings) els.btnGaPoolSettings.addEventListener('click', () => openGaPoolSettings());
    if (els.btnHubSettings) els.btnHubSettings.addEventListener('click', () => { void openHubSettings(); });
    els.settingsClose.addEventListener('click', closeSettingsModal);
    els.settingsCancel.addEventListener('click', closeSettingsModal);
    els.settingsSave.addEventListener('click', () => { void handleSettingsSave(); });
    els.settingsModal.addEventListener('click', (e) => {
      if (e.target === els.settingsModal && (!activeModal || !activeModal.saving)) closeSettingsModal();
    });
    if (els.settingsBody) {
      els.settingsBody.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const t = e.target;
        if (!t || !(t instanceof HTMLElement) || t.tagName !== 'INPUT' || (t instanceof HTMLInputElement && t.type === 'checkbox')) return;
        if (t.closest('details')) return;
        e.preventDefault();
        void handleSettingsSave();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.settingsModal.hidden && (!activeModal || !activeModal.saving)) closeSettingsModal();
    });

    renderRunsKindOptions();
    els.btnRunsSearch.addEventListener('click', () => {
      runsState.q = els.runsQuery.value;
      void fetchRuns({ resetOffset: true });
    });
    els.runsQuery.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (runsSearchDebounce) clearTimeout(runsSearchDebounce);
        runsState.q = els.runsQuery.value;
        void fetchRuns({ resetOffset: true });
      }
    });
    els.runsQuery.addEventListener('input', () => {
      runsState.q = els.runsQuery.value;
      if (runsSearchDebounce) clearTimeout(runsSearchDebounce);
      runsSearchDebounce = setTimeout(() => {
        runsSearchDebounce = null;
        void fetchRuns({ resetOffset: true });
      }, 450);
    });
    els.btnRunsReset.addEventListener('click', () => {
      runsState.machineKind = 'all';
      runsState.machine = 'all';
      runsState.status = 'all';
      runsState.kind = 'all';
      runsState.q = '';
      runsState.expanded.clear();
      runsMachineSig = '';
      els.runsMachineKind.value = 'all';
      els.runsStatus.value = 'all';
      els.runsKind.value = 'all';
      els.runsQuery.value = '';
      renderRunsMachineOptions();
      void fetchRuns({ resetOffset: true });
    });
    els.runsMachineKind.addEventListener('change', () => {
      runsState.machineKind = els.runsMachineKind.value;
      runsState.machine = 'all';
      runsMachineSig = '';
      renderRunsMachineOptions();
      void fetchRuns({ resetOffset: true });
    });
    els.runsMachine.addEventListener('change', () => {
      runsState.machine = els.runsMachine.value;
      void fetchRuns({ resetOffset: true });
    });
    els.runsStatus.addEventListener('change', () => {
      runsState.status = els.runsStatus.value;
      void fetchRuns({ resetOffset: true });
    });
    els.runsKind.addEventListener('change', () => {
      runsState.kind = els.runsKind.value;
      void fetchRuns({ resetOffset: true });
    });
    els.btnRunsPrev.addEventListener('click', () => {
      if (runsState.offset <= 0) return;
      runsState.offset = Math.max(0, runsState.offset - RUNS_PAGE_SIZE);
      void fetchRuns();
    });
    els.btnRunsNext.addEventListener('click', () => {
      if (runsState.offset + runsState.items.length >= runsState.total) return;
      runsState.offset += RUNS_PAGE_SIZE;
      void fetchRuns();
    });
  }

  function applyBatchCollapsed() {
    const collapsed = state.batchListCollapsed;
    setHidden(els.batchPanelBody, collapsed);
    setAttr(els.btnToggleBatches, 'aria-expanded', collapsed ? 'false' : 'true');
    setClass($('batch-toggle-icon'), collapsed ? 'icon' : 'icon icon-rot-90');
  }

  function cacheElements() {
    const ids = [
      'conn-pill', 'conn-text', 'viewer-latency', 'viewer-latency-val', 'data-updated-at', 'data-age', 'fetch-meta',
      'btn-toggle-auto', 'btn-toggle-auto-label', 'btn-refresh', 'refresh-svg',
      'offline-banner', 'offline-title', 'offline-detail', 'stale-banner', 'stale-text',
      'cap-enabled', 'cap-online', 'cap-running', 'cap-reserved', 'cap-free', 'cap-cpu',
      'cap-disabled-chip', 'cap-disabled', 'nodes-grid', 'nodes-empty', 'footer-node-count',
      'physical-group', 'physical-group-title', 'physical-nodes-grid', 'physical-nodes-empty',
      'ga-group', 'ga-group-title', 'ga-pool-summary', 'ga-nodes-grid', 'ga-nodes-empty',
      'batch-panel', 'batch-panel-body', 'btn-toggle-batches', 'job-search', 'job-status-filter', 'job-machine-kind-filter',
      'btn-follow-latest', 'batch-count-label', 'batch-filter-note', 'batch-list', 'batch-list-footer',
      'initial-loading', 'initial-error', 'initial-error-msg', 'jobs-empty', 'jobs-empty-title',
      'jobs-empty-desc', 'btn-clear-job-filter', 'job-content', 'job-personalized', 'job-status-badge', 'job-id',
      'btn-copy-job', 'follow-badge', 'job-parent-wrap', 'btn-parent-job', 'job-waiting-wrap', 'btn-waiting-job', 'job-safewait',
      'job-repo', 'job-inputs', 'job-alerts', 'kpi-done', 'kpi-total', 'kpi-done-sub',
      'kpi-eta', 'kpi-eta-sub', 'kpi-active', 'kpi-active-sub', 'kpi-submitted', 'kpi-submitted-sub',
      'job-progress', 'job-legend', 'job-case-progress', 'job-case-scope', 'job-case-done', 'job-case-total',
      'job-case-pct', 'job-case-passed', 'job-case-failed', 'job-case-skipped', 'job-case-bar', 'active-count-tag', 'btn-filter-active', 'active-list',
      'active-empty', 'active-foot', 'btn-toggle-active-more', 'fail-count-tag', 'btn-filter-failures',
      'fail-list', 'fail-empty', 'fail-foot', 'btn-toggle-fail-more', 'units-card', 'units-count-label',
      'btn-expand-units', 'btn-collapse-units', 'unit-machine-filter', 'unit-status-filter',
      'unit-kind-filter', 'unit-sort', 'unit-query', 'btn-reset-unit-filters', 'units-missing-note',
      'units-list', 'units-filtered-empty', 'units-footer', 'toast',
      'deploy-sync-note', 'deploy-card-game-server', 'deploy-game-badge', 'deploy-game-time', 'deploy-game-ago',
      'deploy-game-wf', 'deploy-game-link', 'deploy-card-test-hub', 'deploy-hub-badge', 'deploy-hub-time',
      'deploy-hub-ago', 'deploy-hub-wf', 'deploy-hub-link', 'btn-ga-pool-settings', 'btn-hub-settings',
      'deploy-game-live-version', 'deploy-game-live-time', 'deploy-hub-live-version', 'deploy-hub-live-time',
      'deploy-card-game-server-dev', 'deploy-game-dev-badge', 'deploy-game-dev-time', 'deploy-game-dev-ago',
      'deploy-game-dev-wf', 'deploy-game-dev-link', 'deploy-game-dev-live-version', 'deploy-game-dev-live-time',
      'deploy-game-branch', 'deploy-game-dev-branch', 'deploy-hub-branch',
      'runs-search-section', 'runs-total-tag', 'runs-machine-kind', 'runs-machine', 'runs-status', 'runs-kind',
      'runs-query', 'btn-runs-search', 'btn-runs-reset', 'runs-meta', 'runs-auto-refresh', 'runs-error',
      'runs-tbody', 'runs-empty', 'btn-runs-prev', 'btn-runs-next', 'runs-page-label',
      'settings-modal', 'settings-title', 'settings-close', 'settings-body',
      'settings-error', 'settings-cancel', 'settings-save',
    ];
    for (const id of ids) {
      const key = id.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      els[key] = $(id);
    }
  }

  function init() {
    cacheElements();
    physicalNodeViews = createKeyedView(els.physicalNodesGrid, (it, key) => createNodeCard(it.node, key));
    gaNodeViews = createKeyedView(els.gaNodesGrid, (it, key) => createNodeCard(it.node, key));
    batchView = createKeyedView(els.batchList, createBatchItem);
    legendView = createKeyedView(els.jobLegend, createLegendChip);
    activeView = createKeyedView(els.activeList, createActiveRow);
    failView = createKeyedView(els.failList, createFailItem);
    unitView = createKeyedView(els.unitsList, createUnitItem);

    installPageErrorReporting();
    bindEvents();
    applyBatchCollapsed();
    renderRunsKindOptions();
    updateClockUI();
    setInterval(updateClockUI, 1000);
    void fetchUnifiedBatches();
    poll();
  }

  init();
})();
