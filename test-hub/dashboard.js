(() => {
  'use strict';

  const REFRESH_INTERVAL_MS = 5000;
  const FETCH_TIMEOUT_MS = 10000;
  const STATUS_ENDPOINT = './api/status';
  const RUNS_ENDPOINT = './api/runs';
  const BATCHES_ENDPOINT = './api/batches';
  const RUNS_PAGE_SIZE = 30;
  // 管理页写请求唯一收口：仅允许设置弹框内的白名单管理路径，且令牌只在内存中短暂存在
  const SETTINGS_WRITE_PATH_RE = /^\.\/v1\/(?:nodes\/[A-Za-z0-9._:-]{1,128}\/(?:remark|policy|labels)|ga-config|gh-ci\/runs)$/;
  const MAX_BATCH_ITEMS = 150;
  const DEFAULT_UNIT_LIMIT = 200;
  const EXPAND_ALL_CAP = 200;
  const ACTIVE_COLLAPSED_COUNT = 12;
  const FAIL_COLLAPSED_COUNT = 8;
  const GA_COMPLETED_LIMIT = 20;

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
  let lastSidebarSelectedId = null;
  let currentParentId = null;
  let currentWaitingId = null;
  let toastTimer = null;

  const els = {};
  const optionSigMap = new WeakMap();

  // 管理令牌只存内存，绝不写入浏览器存储；保存设置后保留至本次页面关闭或手动修改
  let adminTokenMemory = '';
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

  function fmtSpanMs(ms) {
    if (num(ms) === null || ms < 0) return '—';
    return fmtEtaSeconds(ms / 1000).replace(/^约 /, '');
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

  function gaRunStatusInfo(status) {
    const st = str(status);
    if (st === 'in_progress') return { label: '运行中', cls: 'b-running' };
    if (st === 'queued') return { label: '排队中', cls: 'b-queued' };
    return { label: st || '—', cls: 'b-muted' };
  }

  function gaConclusionInfo(conclusion) {
    if (conclusion === null || conclusion === undefined || conclusion === '') {
      return { label: '-', cls: 'ga-result ga-result-muted' };
    }
    const c = str(conclusion);
    if (c === 'success') return { label: '成功', cls: 'ga-result ga-result-ok' };
    if (c === 'failure') return { label: '失败', cls: 'ga-result ga-result-fail' };
    if (c === 'cancelled') return { label: '已取消', cls: 'ga-result ga-result-muted' };
    if (c === 'skipped') return { label: '跳过', cls: 'ga-result ga-result-muted' };
    return { label: c, cls: 'ga-result ga-result-muted' };
  }

  function gaRunTitleText(run) {
    const rawTitle = str(run && run.title).trim();
    const runNum = run && run.runNumber !== null && run.runNumber !== undefined ? str(run.runNumber) : '';
    if (rawTitle) return runNum ? `${rawTitle} #${runNum}` : rawTitle;
    return runNum ? `Run #${runNum}` : str(run && run.id ? run.id : '—');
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
    const runsBtn = el('button', 'btn btn-xs btn-outline node-act-btn', '测试记录');
    runsBtn.type = 'button';
    runsBtn.title = '在左侧统一批次列表中筛选这台机器执行过的批次';
    runsBtn.addEventListener('click', () => openRunsForMachine(root.dataset.machineId || ''));
    const setBtn = el('button', 'btn btn-xs btn-outline node-act-btn');
    setBtn.type = 'button';
    setBtn.title = '打开设置弹框修改备注、派单策略等参数';
    setBtn.append(iconSvg('settings'), el('span', '', '设置'));
    setBtn.addEventListener('click', () => openNodeSettings(root.dataset.machineId || ''));
    actions.append(filterBtn, runsBtn, setBtn);
    return { actions, filterBtn };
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

  function machineKindOf(node) {
    return node && node.machineKind === 'ga' ? 'ga' : 'physical';
  }

  function activeRunForSlot(activeRuns, slotName) {
    let fallback = null;
    for (const run of activeRuns) {
      if (!run || typeof run !== 'object' || !run.slot) continue;
      if (str(run.slot) !== slotName) continue;
      if (str(run.status) === 'in_progress') return run;
      if (!fallback) fallback = run;
    }
    return fallback;
  }

  function createNodeCard(node, key) {
    const root = el('article', 'node-card');
    const top = el('div', 'node-top');
    const idWrap = el('div', 'node-id-wrap');
    const dot = el('span', 'node-dot dot-off');
    dot.setAttribute('aria-hidden', 'true');
    const name = el('span', 'node-name', key);
    idWrap.append(dot, name);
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
    const sMem = makeStat('内存（可用 / 总量）');
    const sDisk = makeStat('磁盘剩余 / 总量');
    sMem.val.classList.add('ns-val-sm');
    sDisk.val.classList.add('ns-val-sm');
    resources.append(sMem.cell, sDisk.cell);

    const labelsLine = el('div', 'node-labels');
    const foot = el('div', 'node-foot');
    const reason = el('span', 'node-reason');
    const delivery = el('span', 'node-delivery');
    foot.append(reason, delivery);

    const subtype = el('div', 'node-subtype');
    const subtypeHead = el('div', 'node-subtype-head');
    const kindBadge = el('span', 'badge-chip node-kind-badge', '物理机');
    subtypeHead.append(el('span', 'node-subtype-title', '子类型参数'), kindBadge);
    const remarkLine = el('div', 'node-sub-line node-remark', '备注名：未设置');
    const gpu = makeGpuLine();
    const cpuModelLine = el('div', 'node-sub-line node-cpu-model');
    const multiLine = el('div', 'node-sub-line node-multi');
    const slotsLine = el('div', 'node-sub-line node-slots');
    const gaLine = el('div', 'node-sub-line node-ga-info');
    const gaRunLine = el('div', 'node-sub-line node-ga-run');
    const gaRunText = el('span', 'node-ga-run-text');
    const gaRunLink = makeGithubLink('查看');
    gaRunLine.append(gaRunText, gaRunLink);
    const budgetLine = el('div', 'node-sub-line node-budget');
    subtype.append(subtypeHead, remarkLine, cpuModelLine, gpu.line, multiLine, slotsLine, gaLine, gaRunLine, budgetLine);
    const workDirLine = el('div', 'node-sub-line node-work-dir');
    subtype.appendChild(workDirLine);

    const { actions, filterBtn } = buildNodeActions(root);
    root.dataset.machineId = key;
    root.append(top, cpu, stats, resources, foot, labelsLine, subtype, actions);
    return {
      root, dot, name, onlineBadge, policyBadge, cpuVal, meterFill, cpuSub,
      runVal: sRun.val, resVal: sRes.val, freeVal: sFree.val, memVal: sMem.val, diskVal: sDisk.val, diskLab: sDisk.lab,
      labelsLine, reason, delivery, actions, filterBtn,
      subtype, kindBadge, remarkLine, cpuModelLine, gpuLine: gpu.line, gpuText: gpu.text, gpuBadge: gpu.badge, multiLine, slotsLine, budgetLine, workDirLine, gaLine, gaRunLine, gaRunText, gaRunLink,
    };
  }

  function updateNodeCard(item, node, key, ctx) {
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
      setHidden(item.policyBadge, false);
      setText(item.policyBadge, '离线');
      setClass(item.policyBadge, 'status-badge b-muted');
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
    setText(item.diskLab, driveRaw ? `${driveRaw.replace(/[\\/]+$/, '')} 盘（剩余/总量）` : '工作盘（剩余/总量）');
    item.diskVal.title = diskFreeB !== null ? `可用 ${Math.round(diskFreeB / 1048576)} MB` : '';
    item.memVal.title = memFreeMb !== null ? `可用 ${Math.round(memFreeMb)} MB` : '';
    const labelList = Array.isArray(node.labels) ? node.labels.filter((l) => typeof l === 'string' && l) : [];
    setHidden(item.labelsLine, labelList.length === 0 && !node.multiInstance);
    setText(item.labelsLine, labelList.length
      ? `标签：${labelList.join('、')}${node.multiInstance ? '（多实例已启用）' : ''}`
      : '多实例标签未配置（单实例运行）');

    let reasonText = '';
    const reasonRaw = str(node.reason);
    if (!isEnabled) reasonText = draining ? '已停止派单，等待在途单元收尾完成' : '已停用派单，不计入集群容量';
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
    setHidden(item.filterBtn, !currentJob);

    // 子类型参数：备注名纯文本展示，匹配键始终为 machineId（root.dataset.machineId）；GPU 型号由 TestAgent 上报
    const remarkRaw = node.remark === null || node.remark === undefined ? '' : str(node.remark).trim();
    setText(item.remarkLine, `备注名：${remarkRaw || '未设置'}`);
    const cpuModelRaw = node.cpuModel && str(node.cpuModel).trim() ? str(node.cpuModel).trim() : '';
    const cpuModelText = cpuModelRaw ? `CPU：${cpuModelRaw}` : (ctx.kind === 'ga' ? 'CPU：待上报（Job 日志回收后显示）' : 'CPU：待上报（新版 TestAgent 上线后显示）');
    setText(item.cpuModelLine, cpuModelText + (cpuCores !== null ? ` · ${cpuCores} 线程` : ''));
    item.cpuModelLine.title = cpuModelRaw ? `CPU 型号：${cpuModelRaw} · 逻辑线程数：${cpuCores !== null ? cpuCores : '未知'}` : cpuModelText;
    updateGpuLine({ line: item.gpuLine, text: item.gpuText, badge: item.gpuBadge }, node, false);
    const freeText = node.freeSlots === null || node.freeSlots === undefined ? '—' : String(node.freeSlots);
    const targetText = node.targetSlots === null || node.targetSlots === undefined ? '—' : String(node.targetSlots);

    if (ctx.kind === 'ga') {
      setText(item.kindBadge, 'GA（GitHub Actions）');
      setHidden(item.multiLine, true);
      setHidden(item.slotsLine, true);
      setHidden(item.budgetLine, true);
      setHidden(item.workDirLine, true);

      setHidden(item.gaLine, false);
      const taskLimit = node.targetSlots ?? (ctx.github ? ctx.github.runnerConcurrency : undefined) ?? 1;
      setText(item.gaLine, `GA 槽位 ${key} · 任务并发上限 ${taskLimit} · 当前占用 ${runCount + resCount} · 可用 ${freeText}`);

      const run = activeRunForSlot(ctx.activeRuns, key);
      setHidden(item.gaRunLine, !run);
      if (run) {
        setText(item.gaRunText, `当前 GA Run：${str(run.title || (run.runNumber !== null && run.runNumber !== undefined ? `#${run.runNumber}` : run.id) || '—')}`);
        updateGithubLink(item.gaRunLink, run.htmlUrl);
      } else {
        updateGithubLink(item.gaRunLink, '');
      }
    } else {
      setText(item.kindBadge, '物理机');
      setHidden(item.gaLine, true);
      setHidden(item.gaRunLine, true);
      updateGithubLink(item.gaRunLink, '');

      setHidden(item.multiLine, false);
      const hasMultiLabel = labelList.includes('multi-instance');
      const multiAllowed = typeof node.multiInstance === 'boolean'
        ? node.multiInstance
        : (hasMultiLabel && (!ctx.cpuBudget || ctx.cpuBudget.enabled !== false));
      setText(item.multiLine, `多实例：标签 multi-instance ${hasMultiLabel ? '已配置' : '未配置'}（${multiAllowed ? '允许' : '单实例'}）`);

      setHidden(item.slotsLine, false);
      setText(item.slotsLine, `并发槽位：当前占用 ${runCount + resCount} · 可用 ${freeText} · 目标 ${targetText}`);

      const nb = (node.cpuBudget && typeof node.cpuBudget === 'object') ? node.cpuBudget : ctx.cpuBudget;
      const hasBudget = Boolean(nb && typeof nb === 'object');
      setHidden(item.budgetLine, !hasBudget);
      if (hasBudget) {
        setText(item.budgetLine, `本机 CPU 预算${node.cpuBudgetCustom ? '（本机自定义）' : '（默认）'}：目标 ${dashVal(nb.targetPercent)}% · 硬顶 ${dashVal(nb.hardCapPercent)}% · 实例上限 ${dashVal(nb.maxInstances)} · 内存准入 ${dashVal(nb.minFreeMemMbPerInstance)} MB`);
        item.budgetLine.title = `本机 CPU 预算总开关：${nb.enabled === false ? '关闭' : '开启'}（在节点「设置」中按机调整）`;
      } else {
        item.budgetLine.title = '';
      }
      const wd = node.workDir ? str(node.workDir).trim() : '';
      setHidden(item.workDirLine, !wd);
      setText(item.workDirLine, wd ? `跑测试目录：${wd}` : '');
      item.workDirLine.title = wd ? `TestAgent 工作目录：${wd}` : '';
    }
  }

  function renderGaPoolSummary(github, fieldMissing) {
    if (!els.gaPoolSummary) return;
    if (!github || typeof github !== 'object') {
      const text = fieldMissing ? '未配置 GitHub Actions 云端池（旧版 Hub 未提供该数据）' : '未配置 GitHub Actions 云端池';
      if (!selectionTouches(els.gaPoolSummary)) els.gaPoolSummary.replaceChildren(el('div', 'ga-pool-line ga-pool-empty', text));
      return;
    }
    const line1 = el('div', 'ga-pool-line ga-pool-trigger',
      `原生 CI 目标：${str(github.owner) || '—'}/${str(github.repo) || '—'} · workflow ${dashVal(github.workflowId)} · ref ${dashVal(github.ref)} · GitHub Token ${github.hasToken === true ? '已配置' : '未配置'}`);
    const line2 = el('div', 'ga-pool-line ga-pool-concurrency',
      `并发与预算：账号并发 Job 预算 ${dashVal(github.maxConcurrentJobs)} · 官方单 Job 最长 6h（仓库 workflow 硬超时控制）· 并发同时受仓库 workflow max-parallel 约束`);
    const line3 = el('div', 'ga-pool-line ga-pool-slots',
      '原生公开 CI 模式：GA 直接运行公开仓自身代码与 Playwright 测试，不连 TestHub；结果与硬件从公开 Job 日志自动回收入库');
    const ci = state.data && state.data.githubCi && typeof state.data.githubCi === 'object' ? state.data.githubCi : null;
    const hs = ci && ci.hostSummary && typeof ci.hostSummary === 'object' ? ci.hostSummary : null;
    const hostLine = (hs && (hs.cpuModel || (hs.gpu && hs.gpu.model)))
      ? el('div', 'ga-pool-line ga-pool-host', `GA 实测硬件（最新 Job 日志回收）：${ciHostText(hs)}`)
      : el('div', 'ga-pool-line ga-pool-host ga-pool-muted', 'GA 实测硬件：暂无已回收的 runner 硬件记录（触发 GA 任务后自动显示 CPU 型号、线程数与显卡）');
    const actions = el('div', 'ga-pool-actions');
    const setBtn = el('button', 'btn btn-xs btn-outline', '修改 GA CI 设置');
    setBtn.type = 'button';
    setBtn.addEventListener('click', () => openGaPoolSettings());
    actions.appendChild(setBtn);
    if (!selectionTouches(els.gaPoolSummary)) els.gaPoolSummary.replaceChildren(line1, line2, line3, hostLine, actions);
  }

  function renderNodes(data) {
    const rawNodes = Array.isArray(data.nodes) ? data.nodes.filter((n) => n && typeof n === 'object') : [];
    const nodeItems = rawNodes.map((n, i) => ({ node: n, key: str(n.machineId || `node-${i}`) }));
    nodeItems.sort((a, b) => a.key.localeCompare(b.key));

    const github = data.github && typeof data.github === 'object' ? data.github : null;
    const cpuBudget = data.cpuBudget && typeof data.cpuBudget === 'object' ? data.cpuBudget : null;
    const githubRuns = data.githubRuns && typeof data.githubRuns === 'object' ? data.githubRuns : null;
    const activeRuns = githubRuns && Array.isArray(githubRuns.active)
      ? githubRuns.active.filter((r) => r && typeof r === 'object')
      : [];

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

    const ctx = { github, cpuBudget, activeRuns };
    if (physicalNodeViews && els.physicalNodesGrid) {
      physicalNodeViews.render(
        physicalItems,
        (it) => it.key,
        (item, it) => updateNodeCard(item, it.node, it.key, { ...ctx, kind: 'physical' }),
      );
    }
    if (gaNodeViews && els.gaNodesGrid) {
      gaNodeViews.render([], (it) => `${it.rowKind === 'slot' ? 'slot' : 'node'}:${it.key}`, () => {});
    }

    setHidden(els.physicalNodesEmpty, physicalItems.length > 0);
    setHidden(els.gaNodesGrid, true);
    setHidden(els.gaNodesEmpty, true);
    setHidden(els.nodesEmpty, nodeItems.length > 0);
    setText(els.nodesEmpty, '服务端未返回节点信息');
  }

  // ---------- GitHub Actions 运行记录（只读） ----------
  function buildGaRunTitleCell(run) {
    const td = el('td', 'ga-col-run');
    const span = el('span', 'ga-run-title', gaRunTitleText(run));
    span.title = `标题：${str(run.title || '—')} · 分支：${str(run.headBranch || '—')} · SHA：${str(run.headSha || '—')}${run.runAttempt !== null && run.runAttempt !== undefined ? ` · 第 ${run.runAttempt} 次尝试` : ''}`;
    td.appendChild(span);
    if (run.hostLabel) td.appendChild(el('div', 'ga-run-host', run.hostLabel));
    return td;
  }

  function buildGaActionCell(htmlUrl) {
    const td = el('td', 'ga-col-action');
    const href = safeGithubUrl(htmlUrl);
    if (href) {
      const a = makeGithubLink('查看 ↗');
      setAttr(a, 'href', href);
      td.appendChild(a);
    } else {
      setText(td, '-');
    }
    return td;
  }

  function buildGaEmptyRow(text) {
    const tr = el('tr', 'ga-runs-empty-row');
    const td = el('td', null, text);
    setAttr(td, 'colspan', '6');
    tr.appendChild(td);
    return tr;
  }

  function ciHostText(h) {
    if (!h || typeof h !== 'object') return '';
    const parts = [];
    if (h.cpuModel && str(h.cpuModel).trim()) parts.push(`CPU ${str(h.cpuModel).trim()}`);
    if (num(h.cpus) !== null) parts.push(`${num(h.cpus)} 线程`);
    if (num(h.memTotalMb) !== null) parts.push(`内存 ${(num(h.memTotalMb) / 1024).toFixed(1)}G`);
    if (h.gpu && h.gpu.model) parts.push(`GPU ${str(h.gpu.model)}`);
    return parts.join(' · ');
  }

  function ciJobsHostLabel(r) {
    const jobs = r && Array.isArray(r.jobs) ? r.jobs : [];
    const seen = new Set();
    for (const j of jobs) {
      if (j && j.host && (j.host.cpuModel || (j.host.gpu && j.host.gpu.model))) {
        const t = ciHostText(j.host);
        if (t) seen.add(t);
      }
    }
    return seen.size ? [...seen].join(' / ').slice(0, 180) : '';
  }

  function ciRunSuiteLabel(r) {
    const raw = str(r && (r.title || r.displayTitle || r.name)).trim();
    if (!raw) return 'CI';
    const m = /^Tests\s+(.+)$/i.exec(raw);
    return (m ? m[1].trim() : raw).slice(0, 24) || 'CI';
  }

  function renderGaRuns(data) {
    if (!els.gaActiveTbody || !els.gaCompletedTbody) return;
    const github = data.github && typeof data.github === 'object' ? data.github : null;
    let runs = data.githubRuns && typeof data.githubRuns === 'object' ? data.githubRuns : null;
    const ci = data.githubCi && typeof data.githubCi === 'object' ? data.githubCi : null;
    if (ci && typeof ci.configured === 'boolean') {
      const all = (Array.isArray(ci.runs) ? ci.runs : []).filter((r) => r && typeof r === 'object').map((r) => ({
        id: r.id, slot: ciRunSuiteLabel(r), title: r.title, hostLabel: ciJobsHostLabel(r), headBranch: r.headBranch, headSha: r.headSha,
        runAttempt: r.runAttempt, status: r.status, conclusion: r.conclusion,
        createdAt: r.createdAt, updatedAt: r.updatedAt, htmlUrl: r.htmlUrl,
      }));
      runs = {
        configured: ci.configured,
        fetchedAt: ci.fetchedAt,
        stale: ci.stale,
        errorCode: ci.errorCode,
        active: all.filter((r) => r.status !== 'completed'),
        completed: all.filter((r) => r.status === 'completed'),
      };
    }
    const configured = Boolean(github && runs && runs.configured !== false);

    setHidden(els.gaRunsUnconfigured, configured);
    setText(els.gaRunsUnconfigured, '未配置 GitHub token，暂无法查询 GitHub 运行记录');
    setHidden(els.gaRunsSync, !configured);
    setText(els.gaRunsStale, '数据非实时（后台刷新中/缓存）');
    if (!configured) {
      setHidden(els.gaRunsStale, true);
      setHidden(els.gaRunsError, true);
    } else {
      const fetchedMs = num(runs.fetchedAt);
      setText(els.gaRunsSync, `最近同步：${fetchedMs !== null && fetchedMs > 0 ? fmtClock(fetchedMs) : '—'}`);
      setHidden(els.gaRunsStale, runs.stale !== true);
      const hasError = Boolean(runs.errorCode);
      setHidden(els.gaRunsError, !hasError);
      if (hasError) setText(els.gaRunsError, `上游查询异常（${str(runs.errorCode)}），当前展示缓存/最近结果`);
      else setText(els.gaRunsError, '');
    }

    const nowMs = Date.now();
    const active = runs && Array.isArray(runs.active) ? runs.active.filter((r) => r && typeof r === 'object') : [];
    setText(els.gaActiveHeading, `正在运行 / 排队中（${active.length}）`);
    const activeNodes = active.map((run) => {
      const tr = el('tr', 'ga-run-row');
      const tdSlot = el('td', 'ga-col-slot mono', str(run.slot || '未识别'));
      const tdStatus = el('td', 'ga-col-status');
      const st = gaRunStatusInfo(run.status);
      tdStatus.appendChild(el('span', `status-badge ${st.cls}`, st.label));
      const tdCreated = el('td', 'ga-col-time mono', fmtDateTimeLocal(run.createdAt));
      tdCreated.title = fmtFullTime(Date.parse(str(run.createdAt)));
      const tdDur = el('td', 'ga-col-dur mono', fmtDurationCn(nowMs - Date.parse(str(run.createdAt))));
      tr.append(tdSlot, buildGaRunTitleCell(run), tdStatus, tdCreated, tdDur, buildGaActionCell(run.htmlUrl));
      return tr;
    });
    if (!activeNodes.length) activeNodes.push(buildGaEmptyRow('当前没有正在运行或排队的 GA 任务'));
    if (!selectionTouches(els.gaActiveTbody)) els.gaActiveTbody.replaceChildren(...activeNodes);

    const completedAll = runs && Array.isArray(runs.completed) ? runs.completed.filter((r) => r && typeof r === 'object') : [];
    const completedSorted = completedAll.slice().sort((a, b) => {
      const ta = Date.parse(str(a.updatedAt)) || num(a.id) || 0;
      const tb = Date.parse(str(b.updatedAt)) || num(b.id) || 0;
      return tb - ta;
    });
    const completed = completedSorted.slice(0, GA_COMPLETED_LIMIT);
    setText(els.gaCompletedHeading, completedAll.length > completed.length
      ? `已运行（最近 ${completed.length}/${completedAll.length} 条）`
      : `已运行（最近 ${completed.length} 条）`);
    const completedNodes = completed.map((run) => {
      const tr = el('tr', 'ga-run-row');
      const tdSlot = el('td', 'ga-col-slot mono', str(run.slot || '未识别'));
      const tdResult = el('td', 'ga-col-result');
      const res = gaConclusionInfo(run.conclusion);
      tdResult.appendChild(el('span', res.cls, res.label));
      const tdUpdated = el('td', 'ga-col-time mono', fmtDateTimeLocal(run.updatedAt));
      tdUpdated.title = fmtFullTime(Date.parse(str(run.updatedAt)));
      const endMs = Date.parse(str(run.updatedAt));
      const startMs = Date.parse(str(run.createdAt));
      const durMs = Number.isFinite(endMs) && Number.isFinite(startMs) ? endMs - startMs : null;
      const tdDur = el('td', 'ga-col-dur mono', fmtDurationCn(durMs));
      tr.append(tdSlot, buildGaRunTitleCell(run), tdResult, tdUpdated, tdDur, buildGaActionCell(run.htmlUrl));
      return tr;
    });
    if (!completedNodes.length) completedNodes.push(buildGaEmptyRow('暂无已完成的 GA 运行记录'));
    if (!selectionTouches(els.gaCompletedTbody)) els.gaCompletedTbody.replaceChildren(...completedNodes);
  }

  // ---------- 批次列表 ----------
  let batchView = null;
  const batchEmptyNode = el('div', 'batch-empty', '没有符合筛选条件的批次');

  const ubState = { batches: [], loaded: false, loading: false, sig: '', q: '', machineKind: 'all', timer: null };
  const ubDetailState = { batchId: '', items: [], loading: false, loadedAt: 0, error: '' };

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

  function createBatchItem(job, key) {
    const root = el('button', 'batch-item');
    root.type = 'button';
    const top = el('div', 'batch-top');
    const short = el('span', 'batch-short mono');
    const badge = el('span', 'status-badge b-muted');
    top.append(short, badge);

    const mid = el('div', 'batch-mid');
    const branch = el('span', 'batch-branch');
    const sha = el('span', 'batch-sha mono');
    mid.append(branch, sha);

    const bottom = el('div', 'batch-bottom');
    const time = el('span', 'batch-time mono');
    const fracWrap = el('span', null);
    const alertDot = el('span', 'batch-alert-dot');
    alertDot.title = '该批次存在运行告警';
    const frac = el('span', 'batch-frac mono');
    fracWrap.append(alertDot, frac);
    bottom.append(time, fracWrap);

    const miniBar = el('div', 'batch-mini-bar');
    const miniFill = el('div', 'batch-mini-fill seg-running');
    miniBar.appendChild(miniFill);

    root.append(top, mid, bottom, miniBar);
    root.addEventListener('click', () => selectJob(key, false));
    return { root, short, badge, branch, sha, time, frac, alertDot, miniFill };
  }

  function renderBatchList(sortedJobs, selectedId) {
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
        setClass(item.root, `batch-item${j.source === 'ga-ci' ? ' is-ga' : ''}${selectedId && key === selectedId ? ' is-selected' : ''}`);
        setAttr(item.root, 'aria-current', selectedId && key === selectedId ? 'true' : 'false');
        const isGaBatch = j.source === 'ga-ci';
        item.root.title = isGaBatch ? `GA 批次：${str(j.title || key)}\n批号：${key}` : `批号：${key}`;
        setText(item.short, isGaBatch ? (j.runNumber ? `GA #${j.runNumber}` : `GA ·${key.slice(-5)}`) : shortId(key));
        setText(item.badge, meta.label);
        setClass(item.badge, `status-badge ${meta.cls}`);
        setText(item.branch, isGaBatch ? (str(j.title) || first.branch || 'GitHub Actions') : (first.branch || str(j.repo || '—')));
        setText(item.sha, isGaBatch
          ? `${first.branch || ''}${first.sha ? ` @${shortSha(first.sha)}` : ''}`
          : (first.sha ? `@${shortSha(first.sha)}${inputs.length > 1 ? ` +${inputs.length - 1}` : ''}` : (inputs.length > 1 ? `共 ${inputs.length} 个输入` : '')));
        setText(item.time, fmtClock(num(j.submittedAt)));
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

    if (selectedId && selectedId !== lastSidebarSelectedId) {
      lastSidebarSelectedId = selectedId;
      const selectedItem = batchView.get(selectedId);
      if (selectedItem && !state.batchListCollapsed) {
        try { selectedItem.root.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
      }
    } else if (!selectedId) {
      lastSidebarSelectedId = null;
    }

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

  function followLatestNow() {
    state.followLatest = true;
    state.selectedJobId = null;
    renderJobsArea();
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

  function updateKpiSubmittedSub(job) {
    if (!job) return;
    const ts = num(job.submittedAt);
    if (TERMINAL_JOB_STATES.has(str(job.status))) {
      setText(els.kpiSubmittedSub, ts === null ? '提交时间未知' : `${fmtAgo(Math.max(0, Date.now() - ts))}提交`);
    } else {
      setText(els.kpiSubmittedSub, ts === null ? '提交时间未知' : `已历时 ${fmtSpanMs(Date.now() - ts)}`);
    }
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
    appendDetailField(grid, '执行机器与尝试', [`${str(u.machineId || '未分配机器')} · 第 ${attemptStr} 次尝试 · ${u.started ? '进程已确认启动' : '进程未确认启动'}`]);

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
    setHidden(els.unifiedBatchDetail, true);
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
    let chosen = null;
    if (state.followLatest) {
      chosen = sortedJobs.find((j) => j.status === 'running' || j.status === 'queued') || sortedJobs[0] || null;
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
      setHidden(els.unifiedBatchDetail, true);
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

    if (chosen.source === 'ga-ci' || chosen.historyOnly === true) {
      currentJob = null;
      lastDetailJobId = null;
      currentWaitingId = null;
      setHidden(els.jobsEmpty, true);
      setHidden(els.jobContent, true);
      setHidden(els.unifiedBatchDetail, false);
      renderUnifiedBatchDetail(chosen);
      return;
    }

    setHidden(els.jobsEmpty, true);
    setHidden(els.unifiedBatchDetail, true);
    setHidden(els.jobContent, false);
    renderSelectedJob(chosen);
  }

  function ubBatchSig(items) {
    return items.map((b) => {
      const nc = normalizeCounts(b);
      const jobSig = Array.isArray(b.ciJobs) ? b.ciJobs.map((j) => `${j.status}:${j.conclusion || ''}`).join(',') : '';
      return `${b.id}|${b.status}|${b.paused ? 1 : 0}|${nc.done}|${nc.total}|${b.nodes ? b.nodes.length : 0}|${jobSig}`;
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
    if (!id || ubDetailState.loading) return;
    if (!force && ubDetailState.batchId === id && Date.now() - ubDetailState.loadedAt < 5000) return;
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

  function ubNodeCpuText(h) {
    if (!h) return '待上报';
    const cpu = str(h.cpuModel || '').trim() || 'CPU 未知';
    const th = num(h.cpus);
    return th !== null ? `${cpu} · ${th} 线程` : cpu;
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

  function renderUnifiedBatchDetail(job) {
    if (!els.unifiedBatchDetail) return;
    ensureUnifiedBatchRuns(job.id, false);
    const isGa = job.source === 'ga-ci';
    const meta = jobStatusMeta(job.status, job.paused);
    const nc = normalizeCounts(job);
    const first = inputsOf(job)[0] || { branch: '', sha: '' };

    const headLeft = el('div', 'ub-head-left');
    headLeft.append(
      el('span', `status-badge ${meta.cls}`, meta.label),
      el('span', 'badge-chip', isGa ? 'GA 云节点批次' : '物理机历史批次'),
      el('h3', 'ub-title', str(job.title || (isGa ? 'GitHub Actions 批次' : '物理测试批次'))),
    );
    const headActions = el('div', 'ub-head-actions');
    const refreshBtn = el('button', 'btn btn-sm btn-outline', ubDetailState.loading ? '加载明细中…' : '刷新明细');
    refreshBtn.type = 'button';
    refreshBtn.disabled = ubDetailState.loading;
    refreshBtn.addEventListener('click', () => ensureUnifiedBatchRuns(job.id, true));
    headActions.appendChild(refreshBtn);
    const runLink = makeExternalLinkBtn(job.externalUrl, '在 GitHub 查看 Run ↗');
    if (runLink) headActions.appendChild(runLink);

    const head = el('div', 'ub-head', undefined);
    head.append(headLeft, headActions);

    const ciJobs = Array.isArray(job.ciJobs) ? job.ciJobs : [];
    const jDone = ciJobs.filter((j) => j.status === 'completed').length;
    const progressText = isGa
      ? (ciJobs.length ? `Job 完成 ${jDone}/${ciJobs.length}` : 'Job 待同步') + (nc.total > 0 ? ` · 已入库文件通过 ${nc.passed} · 失败 ${nc.failed} · 共 ${nc.total}` : '')
      : `完成 ${nc.done}/${nc.total}（通过 ${nc.passed} · 失败 ${nc.failed} · 取消 ${nc.cancelled}）`;

    const metaGrid = el('div', 'ub-meta-grid');
    metaGrid.append(
      el('div', '', `批次 ID：${job.id}`),
      el('div', '', `分支 / 提交：${first.branch || '—'}${first.sha ? ` @${shortSha(first.sha)}` : ''}`),
      el('div', '', `创建时间：${num(job.submittedAt) ? fmtFullTime(num(job.submittedAt)) : '—'}`),
      el('div', '', `批次进度：${progressText}`),
    );

    const children = [head, metaGrid];

    // 执行机器硬件概览
    const nodesSec = el('section', 'ub-section');
    const nodesHead = el('div', 'ub-section-head');
    nodesHead.appendChild(el('h4', 'ub-section-title', '执行机器（抽象执行节点 · CPU / 内存）'));
    nodesSec.appendChild(nodesHead);
    const nodeWrap = el('div', 'ub-nodes');
    const nodes = Array.isArray(job.nodes) ? job.nodes : [];
    if (nodes.length) {
      for (const n of nodes.slice(0, 12)) {
        const chip = el('div', 'ub-node-chip');
        chip.append(
          el('div', 'ub-node-top', isGa ? str(n.runnerName || n.machineId || 'GitHub Runner') : str(n.machineId)),
          el('div', 'ub-node-sub', `CPU：${ubNodeCpuText(n)}`),
          el('div', 'ub-node-sub', `内存：${ubFmtMem(n.memTotalMb)}${n.gpuModel ? ` · GPU：${n.gpuModel}` : ''}`),
        );
        nodeWrap.appendChild(chip);
      }
    } else {
      nodeWrap.appendChild(el('div', 'ub-node-sub', isGa ? 'Runner 启动并输出环境信息后自动显示 CPU / 内存（也可看下方各 Job 明细）' : '暂无节点硬件信息'));
    }
    nodesSec.appendChild(nodeWrap);
    children.push(nodesSec);

    const batchItems = ubDetailState.batchId === str(job.id) ? ubDetailState.items : [];
    const fileItems = batchItems.filter((it) => !it.isJobEntry);

    // GA 批次：逐 Job 显示执行机器 CPU / 内存与状态
    if (isGa && ciJobs.length) {
      const jobSec = el('section', 'ub-section');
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
          fileText = '无文件级报告（构建/准备等步骤）';
        }
        const t0 = Date.parse(str(j.startedAt || '')) || 0;
        const t1 = Date.parse(str(j.completedAt || '')) || 0;
        const dur = t0 ? fmtDurMs(Math.max(0, (t1 || Date.now()) - t0)) : '—';
        const linkCell = makeExternalLinkBtn(j.htmlUrl || job.externalUrl, 'Job ↗') || el('span', '', '—');
        const h = j.host;
        const subHw = h ? `内存：${ubFmtMem(h.memTotalMb)}${h.gpu && h.gpu.model ? ` · GPU：${h.gpu.model}` : ''}` : (j.runnerName ? `Runner：${j.runnerName}` : '等待 Job 日志环境信息');
        return [
          ubHwCell(str(j.name || `Job ${j.id}`), `Job #${j.id}`),
          statusNode,
          ubHwCell(h ? ubNodeCpuText(h) : '待日志回收 CPU', subHw),
          fileText,
          dur,
          linkCell,
        ];
      });
      jobSec.appendChild(ubRenderTable(['执行任务', '状态', '执行机器（CPU · 内存）', '文件结果', '耗时', '外链'], rows));
      children.push(jobSec);
    }

    // 统一文件/单元执行记录表（与搜索整合：搜索文件或错误关键字命中的批次在这里看到具体命中记录）
    const fileSec = el('section', 'ub-section');
    const fh = el('div', 'ub-section-head');
    fh.append(
      el('h4', 'ub-section-title', `文件 / 单元执行记录（${fileItems.length}${batchItems.length !== fileItems.length ? ` / 共 ${batchItems.length} 行` : ''}）`),
      el('span', 'muted-xs', ubDetailState.loading ? '正在更新…' : (ubDetailState.error ? `刷新异常：${ubDetailState.error}（展示上次结果）` : '保留 30 天，实时在跑单元同步显示')),
    );
    fileSec.appendChild(fh);
    const shown = fileItems.slice(0, 200);
    if (shown.length) {
      const rows = shown.map((it) => {
        const im = jobStatusMeta(str(it.status));
        const parts = splitPath(str(it.file || ''));
        const tc = num(it.totalCount);
        const pc = num(it.passedCount);
        const caseText = tc !== null ? `${pc ?? '—'}/${tc}` : '—';
        const hwSub = [
          it.memTotalMb ? `内存 ${ubFmtMem(it.memTotalMb)}` : '',
          it.gpuModel ? `GPU ${it.gpuModel}` : '',
          str(it.machineId),
        ].filter(Boolean).join(' · ');
        const errNode = it.error ? el('span', 'ub-error', str(it.error).slice(0, 160)) : el('span', '', '—');
        if (it.error) errNode.title = str(it.error);
        return [
          ubHwCell(parts.base || str(it.file), parts.dir),
          el('span', `status-badge ${im.cls}`, im.label),
          caseText,
          ubHwCell(ubNodeCpuText(it.cpuModel ? it : null), hwSub),
          fmtDurMs(num(it.durationMs)),
          errNode,
          makeExternalLinkBtn(it.externalUrl, '日志 ↗') || el('span', '', '—'),
        ];
      });
      fileSec.appendChild(ubRenderTable(['文件 / 单元', '状态', '用例 通过/总', '执行机器（CPU · 内存）', '耗时', '错误摘要', '日志'], rows));
      if (fileItems.length > shown.length) fileSec.appendChild(el('p', 'muted-xs', `仅展示前 ${shown.length} 条（共 ${fileItems.length} 条），可用左侧搜索缩小范围。`));
    } else if (!ubDetailState.loading) {
      fileSec.appendChild(el('div', 'empty-box empty-in-card', isGa ? '该批次暂无已入库的文件级结果（GA Job 完成后由 Hub 回收公开日志自动入库）。' : '该历史批次暂无文件级记录（可能已超 30 天保留期）。'));
    }
    children.push(fileSec);
    els.unifiedBatchDetail.replaceChildren(...children);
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

  function renderAll() {
    if (!state.data) return;
    renderJobsArea();
    renderNodes(state.data);
    renderGaRuns(state.data);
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
        for (const key of ['cpuBudget', 'github', 'githubRuns', 'githubCi', 'deployments', 'hubInfo', 'gameRelease']) {
          const v = payload[key];
          if (v !== undefined && v !== null && (typeof v !== 'object' || Array.isArray(v))) payload[key] = null;
        }

        state.data = payload;
        state.loadedOnce = true;
        state.lastFetchAt = Date.now();
        state.failures = 0;
        state.lastError = '';
        renderAll();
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

  function fillDeployCard(prefix, cardEl, badgeEl, timeEl, agoEl, wfEl, linkEl, dep, item) {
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
    if (item && item.workflowId) {
      const runNo = item.runNumber ? ` #${item.runNumber}` : '';
      setText(wfEl, `${str(item.workflowId)}${runNo}`);
    } else if (wfEl && prefix === 'game') {
      setText(wfEl, 'deploy-game.yml');
    }
    updateGithubLink(linkEl, item && item.htmlUrl);
  }

  function renderDeployments(data) {
    if (!data || !els.deploySyncNote) return;
    const dep = data.deployments && typeof data.deployments === 'object' ? data.deployments : null;
    const items = dep && Array.isArray(dep.items) ? dep.items : [];
    const gameItem = items.find((it) => it && it.key === 'game-server') || null;
    const hubItem = items.find((it) => it && it.key === 'test-hub') || null;

    fillDeployCard('game', els.deployCardGameServer, els.deployGameBadge, els.deployGameTime, els.deployGameAgo, els.deployGameWf, els.deployGameLink, dep, gameItem);
    fillDeployCard('hub', els.deployCardTestHub, els.deployHubBadge, els.deployHubTime, els.deployHubAgo, els.deployHubWf, els.deployHubLink, dep, hubItem);

    let note = '部署记录来自 GitHub Actions（每分钟缓存）';
    if (!dep) note = '旧版 Hub 未提供部署状态数据';
    else if (!dep.configured) note = '未配置 GitHub token，无法查询 GitHub Actions 部署状态';
    else {
      const fms = toTimeMs(dep.fetchedAt);
      note = `GitHub 同步：${fms !== null ? fmtFullTime(fms) : '尚未同步'}${dep.stale ? '（缓存/重试中）' : ''}${dep.errorCode ? ` · ${str(dep.errorCode)}` : ''}`;
    }
    setText(els.deploySyncNote, note);

    // 上半部始终展示最近一次 workflow run 状态；下半部两张卡统一展示「当前运行版本 + 版本时间」
    const gameLive = data.gameRelease && typeof data.gameRelease === 'object' ? data.gameRelease : null;
    const hub = data.hubInfo && typeof data.hubInfo === 'object' ? data.hubInfo : null;

    const gameLastOk = gameItem && gameItem.lastSuccess && typeof gameItem.lastSuccess === 'object' ? gameItem.lastSuccess : null;
    const gameRunningSha = gameLive && gameLive.version ? str(gameLive.version) : (gameLastOk && gameLastOk.headSha ? str(gameLastOk.headSha) : '');
    const gameMatchedTime = gameRunningSha && gameLastOk && gameLastOk.headSha === gameRunningSha
      ? toTimeMs(gameLastOk.updatedAt)
      : (gameItem && gameItem.conclusion === 'success' && gameItem.headSha === gameRunningSha ? toTimeMs(gameItem.updatedAt) : null);
    setText(els.deployGameLiveVersion, gameRunningSha ? gameRunningSha.slice(0, 12) : '—');
    els.deployGameLiveVersion.title = gameRunningSha
      ? `当前实际运行版本：${gameRunningSha}${gameLive && gameLive.appVersion ? `（appVersion ${gameLive.appVersion}）` : ''}`
      : '尚未探测到当前运行版本';
    setText(els.deployGameLiveTime, gameMatchedTime !== null ? fmtFullTime(gameMatchedTime) : '—');
    els.deployGameLiveTime.title = gameMatchedTime !== null ? '该当前版本对应的成功部署完成时间' : '未匹配到该版本对应的部署完成时间';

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
    const token = str(adminTokenMemory).trim();
    if (!token) throw new Error('请先输入 Hub 管理令牌（adminToken）');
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
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) throw new Error('管理令牌无效或权限不足（只读 viewer 凭据不能写）');
        const detail = data && (data.error || data.message) ? String(data.error || data.message) : `HTTP ${resp.status}`;
        throw new Error(`保存失败：${str(detail).slice(0, 200)}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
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

  function openSettingsShell(title, contentNodes, collect) {
    activeModal = { collect, saving: false };
    setText(els.settingsTitle, title);
    showModalError('');
    els.settingsBody.replaceChildren(...contentNodes);
    els.settingsToken.value = adminTokenMemory;
    els.settingsSave.disabled = false;
    setText(els.settingsSave, '保存设置');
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
    if (els.settingsToken) els.settingsToken.value = '';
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
    const token = str(els.settingsToken.value).trim();
    if (!token) {
      showModalError('请先输入 Hub 管理令牌（adminToken）后再保存');
      try { els.settingsToken.focus(); } catch { /* ignore */ }
      return;
    }
    adminTokenMemory = token;
    activeModal.saving = true;
    showModalError('');
    els.settingsSave.disabled = true;
    setText(els.settingsSave, '保存中…');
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
      if (activeModal) activeModal.saving = false;
      els.settingsSave.disabled = false;
      setText(els.settingsSave, '保存设置');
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
    const github = state.data ? state.data.github : null;
    const isGa = node ? machineKindOf(node) === 'ga' : false;

    const origRemark = node && node.remark !== null && node.remark !== undefined ? str(node.remark) : '';
    const remarkInput = makeTextInput(origRemark, { placeholder: '例如：3 号机（书房）/ 办公室独显机', maxLength: 32 });

    const origEnabled = node ? node.enabled !== false : true;
    const enabledSelect = makeSelectInput(String(origEnabled), [['true', '启用派单'], ['false', '停用派单（在途收尾后不再领新任务）']]);

    const origDelivery = node && node.delivery ? str(node.delivery) : 'auto';
    const deliverySelect = makeSelectInput(origDelivery, [['auto', 'auto · 自动投递（推荐）'], ['hub', 'hub · 仅 Hub 拉取'], ['seed', 'seed · 本地种子']]);

    const bodyNodes = [
      el('p', 'modal-section-note', `${isGa ? 'GA 槽位' : '物理机'} ${machineId} · 备注最长 32 字；策略修改立即热生效并落盘 node-policy.json。`),
      makeModalField('备注名（留空清除备注）', remarkInput, '备注只用于看板辨识，调度和鉴权始终以 machineId 为准。'),
      el('div', 'modal-grid-2', undefined),
    ];
    const grid = bodyNodes[2];
    grid.append(makeModalField('派单开关', enabledSelect), makeModalField('投递方式（delivery）', deliverySelect));

    let inheritConc = null;
    let concInput = null;
    const origOverride = node && node.policyRunnerConcurrency !== undefined && node.policyRunnerConcurrency !== null
      ? Number(node.policyRunnerConcurrency) : null;
    if (isGa) {
      concInput = makeTextInput(origOverride !== null ? String(origOverride) : String(node && node.runnerConcurrency ? node.runnerConcurrency : (github && github.runnerConcurrency) || 1), { maxLength: 2, inputMode: 'numeric' });
      const concRow = el('div');
      concRow.appendChild(makeModalField('单槽任务并发覆盖（1..8）', concInput));
      const inhCheck = makeModalCheck('跟随 GA 池默认并发（不单独覆盖此槽位）', origOverride === null);
      inheritConc = inhCheck.checkbox;
      concInput.disabled = origOverride === null;
      inheritConc.addEventListener('change', () => { concInput.disabled = inheritConc.checked; });
      concRow.appendChild(inhCheck.wrap);
      bodyNodes.push(concRow);
    }

    const origLabels = node && Array.isArray(node.labels) ? node.labels.map(String) : [];
    const labelsInput = makeTextInput(origLabels.join(', '), { placeholder: 'multi-instance（英文逗号分隔）', maxLength: 600 });
    bodyNodes.push(makeModalField('标签（新增/删除按差量生效）', labelsInput, '物理机多实例标签为 multi-instance。节点重启上报后标签会自动合并。'));

    let useDefaultBudgetChk = null;
    let budgetInputs = null;
    let initBudgetVals = null;
    let origCustomBudget = null;
    if (!isGa) {
      const multiChk = makeModalCheck('启用物理机多实例并发（multi-instance）', origLabels.includes('multi-instance'), '勾选后自动把 multi-instance 同步进上方标签；实际并发受本机 CPU 预算、实例上限、CPU 目标/硬顶与可用内存准入约束。');
      multiChk.checkbox.addEventListener('change', () => {
        const parts = labelsInput.value.split(/[,，\s]+/).map((s) => s.trim()).filter((s) => s && s !== 'multi-instance');
        if (multiChk.checkbox.checked) parts.push('multi-instance');
        labelsInput.value = parts.join(', ');
      });
      labelsInput.addEventListener('input', () => {
        multiChk.checkbox.checked = labelsInput.value.split(/[,，\s]+/).includes('multi-instance');
      });
      bodyNodes.push(multiChk.wrap);

      const wd = node && node.workDir ? str(node.workDir).trim() : '';
      const workDirInput = makeTextInput(wd || '待 TestAgent 上报（升级 TestAgent 后自动显示）', { maxLength: 300 });
      workDirInput.readOnly = true;
      workDirInput.classList.add('input-readonly');
      bodyNodes.push(makeModalField('跑测试目录（TestAgent 工作目录）', workDirInput, 'TestAgent 实际上报的工作目录（agent.json 的 dir，例如 D:\\.runtime\\testhub\\work）；如需修改请在机器本地改 agent.json 后重启 TestAgent。'));

      const curB = (node && node.cpuBudget && typeof node.cpuBudget === 'object') ? node.cpuBudget : ((state.data && state.data.cpuBudget) || {});
      origCustomBudget = node && node.cpuBudgetCustom && typeof node.cpuBudgetCustom === 'object' ? { ...node.cpuBudgetCustom } : null;
      initBudgetVals = {
        targetPercent: Number(curB.targetPercent ?? 65),
        hardCapPercent: Number(curB.hardCapPercent ?? 70),
        maxInstances: Number(curB.maxInstances ?? 3),
        deadbandPercent: Number(curB.deadbandPercent ?? 10),
        minExpandIntervalMs: Number(curB.minExpandIntervalMs ?? 15000),
        minFreeMemMbPerInstance: Number(curB.minFreeMemMbPerInstance ?? 2048),
      };
      const bTarget = makeTextInput(String(initBudgetVals.targetPercent), { maxLength: 4, inputMode: 'numeric' });
      const bHardCap = makeTextInput(String(initBudgetVals.hardCapPercent), { maxLength: 4, inputMode: 'numeric' });
      const bMaxInst = makeTextInput(String(initBudgetVals.maxInstances), { maxLength: 2, inputMode: 'numeric' });
      const bDeadband = makeTextInput(String(initBudgetVals.deadbandPercent), { maxLength: 4, inputMode: 'numeric' });
      const bExpandMs = makeTextInput(String(initBudgetVals.minExpandIntervalMs), { maxLength: 6, inputMode: 'numeric' });
      const bMemMb = makeTextInput(String(initBudgetVals.minFreeMemMbPerInstance), { maxLength: 6, inputMode: 'numeric' });
      budgetInputs = { bTarget, bHardCap, bMaxInst, bDeadband, bExpandMs, bMemMb };

      const bGrid = el('div', 'modal-grid-2');
      bGrid.append(
        makeModalField('本机目标 CPU 百分比（20..70）', bTarget, '整机 CPU 达到该目标就不再向上加并发路数'),
        makeModalField('本机 CPU 硬顶百分比（20..70）', bHardCap, '达到硬顶完全停领新单；平台 OS 硬顶最高 70%'),
        makeModalField('本机最大实例数（1..8）', bMaxInst, '仅勾选 multi-instance 后生效'),
      );
      const bAdvGrid = el('div', 'modal-grid-2');
      bAdvGrid.append(
        makeModalField('目标死区百分比（0..30）', bDeadband, '低于（目标 - 死区）才平滑补 1 路'),
        makeModalField('最小扩路间隔（毫秒，0..120000）', bExpandMs, '默认 15000（15 秒）'),
        makeModalField('扩路最小可用内存（MB，512..32768）', bMemMb, '可用内存低于该值不向上扩路'),
      );
      const bAdv = el('details', 'modal-adv');
      bAdv.append(el('summary', '', '高级 CPU 预算参数（死区 / 扩路间隔 / 内存准入）'), bAdvGrid);

      const defChk = makeModalCheck('跟随默认 CPU 预算（清除本机自定义覆盖）', origCustomBudget === null, '默认预算取 Hub 全局默认值（看板不单独提供全局修改入口）；取消勾选即可为本台物理机单独设置。');
      useDefaultBudgetChk = defChk.checkbox;
      const syncBudgetDisabled = () => {
        const dis = useDefaultBudgetChk.checked;
        for (const inp of Object.values(budgetInputs)) inp.disabled = dis;
      };
      useDefaultBudgetChk.addEventListener('change', syncBudgetDisabled);
      for (const inp of Object.values(budgetInputs)) {
        inp.addEventListener('input', () => {
          if (!useDefaultBudgetChk.checked) return;
          useDefaultBudgetChk.checked = false;
          syncBudgetDisabled();
        });
      }
      syncBudgetDisabled();
      bodyNodes.push(
        el('div', 'ub-section-title', '本机多实例 CPU 预算（按机器独立设置）'),
        defChk.wrap, bGrid, bAdv,
      );
    }

    openSettingsShell(`节点设置 · ${machineId}`, bodyNodes, () => {
      const requests = [];
      const basePath = `./v1/nodes/${encodeURIComponent(machineId)}`;
      const cleanedRemark = remarkInput.value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32);
      if (cleanedRemark !== origRemark) {
        requests.push({ path: `${basePath}/remark`, body: { remark: cleanedRemark } });
      }

      const policyBody = {};
      const nextEnabled = enabledSelect.value === 'true';
      if (!node || nextEnabled !== origEnabled) policyBody.enabled = nextEnabled;
      const nextDelivery = deliverySelect.value;
      if (!node || nextDelivery !== origDelivery) policyBody.delivery = nextDelivery;
      if (isGa && concInput && inheritConc) {
        if (inheritConc.checked) {
          if (origOverride !== null || !node) policyBody.runnerConcurrency = null;
        } else {
          const raw = str(concInput.value).trim();
          if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 8) throw new Error('单槽任务并发必须是 1..8 的整数');
          const nextC = Number(raw);
          if (origOverride !== nextC || !node) policyBody.runnerConcurrency = nextC;
        }
      }
      if (!isGa && budgetInputs && useDefaultBudgetChk && initBudgetVals) {
        const readInt = (input, min, max, label) => {
          const raw = str(input.value).trim();
          if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${label} 必须是 ${min}..${max} 的整数`);
          return Number(raw);
        };
        if (useDefaultBudgetChk.checked) {
          if (origCustomBudget !== null) policyBody.cpuBudget = null;
        } else {
          const nextB = {
            targetPercent: readInt(budgetInputs.bTarget, 20, 70, '目标 CPU'),
            hardCapPercent: readInt(budgetInputs.bHardCap, 20, 70, 'CPU 硬顶'),
            maxInstances: readInt(budgetInputs.bMaxInst, 1, 8, '单机最大实例数'),
            deadbandPercent: readInt(budgetInputs.bDeadband, 0, 30, '目标死区'),
            minExpandIntervalMs: readInt(budgetInputs.bExpandMs, 0, 120000, '最小扩路间隔'),
            minFreeMemMbPerInstance: readInt(budgetInputs.bMemMb, 512, 32768, '扩路最小可用内存'),
          };
          if (nextB.targetPercent > nextB.hardCapPercent) throw new Error('目标 CPU 百分比不能高于 CPU 硬顶百分比');
          if (nextB.deadbandPercent > nextB.targetPercent - 10) throw new Error(`目标死区不能超过 ${Math.max(0, nextB.targetPercent - 10)}`);
          const cmp = { ...initBudgetVals, ...(origCustomBudget || {}) };
          const changed = Object.keys(nextB).some((k) => Number(nextB[k]) !== Number(cmp[k]));
          if (changed || origCustomBudget === null) {
            if (changed || origCustomBudget !== null || JSON.stringify(nextB) !== JSON.stringify(initBudgetVals)) {
              policyBody.cpuBudget = nextB;
            } else if (origCustomBudget !== null) {
              policyBody.cpuBudget = nextB;
            }
          }
        }
      }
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

  function openGaPoolSettings() {
    const gh = state.data && state.data.github && typeof state.data.github === 'object' ? state.data.github : {};
    const enabledChk = makeModalCheck('启用 GA 原生 CI 联动', gh.enabled !== false, 'B1 模式下 GA 不通过 Socket.IO/WSS 接入 Hub，这里仅保留兼容开关状态；原生 CI 触发与结果回收始终由 Hub 主动走 GitHub API。');

    const runsInput = makeTextInput(gh.maxConcurrentRuns ?? 5, { maxLength: 3, inputMode: 'numeric' });
    const jobsInput = makeTextInput(gh.maxConcurrentJobs ?? 5, { maxLength: 3, inputMode: 'numeric' });
    const windowHours = (Number(gh.windowMinutes ?? 300) / 60);
    const windowInput = makeTextInput(String(Number(windowHours.toFixed(2))), { maxLength: 5, inputMode: 'decimal' });
    const concInput = makeTextInput(gh.runnerConcurrency ?? 1, { maxLength: 2, inputMode: 'numeric' });
    const idleInput = makeTextInput(gh.idleExitSeconds ?? 60, { maxLength: 4, inputMode: 'numeric' });
    const maxMinInput = makeTextInput(gh.maxRunMinutes ?? 360, { maxLength: 4, inputMode: 'numeric' });

    const grid = el('div', 'modal-grid-2');
    grid.append(
      makeModalField('最大并发 runner 数（1..32，默认 5）', runsInput, '并发预算参数（当前 GA 原生 CI 由仓库 workflow max-parallel 控制）'),
      makeModalField('账号级并发 Job 上限（1..256，默认 5）', jobsInput, 'GitHub Free 账号硬上限为 20，按预算先设 5'),
      makeModalField('时长窗口（小时，如 5 或 1，默认 5h）', windowInput, '预算参考窗口（原生 CI 单 Job 以 workflow timeout 为准）'),
      makeModalField('每台 GA 任务并发（1..8）', concInput, 'GA 并发参考参数'),
      makeModalField('空闲退出秒数（10..600，默认 60）', idleInput),
      makeModalField('硬保护时长上限（分钟，5..360，默认 360）', maxMinInput, '官方单 Job 最长 6 小时（360 分钟）'),
    );

    const ownerInput = makeTextInput(gh.owner || 'RockyLOMO', { maxLength: 39 });
    const repoInput = makeTextInput(gh.repo || 'edge-node-kit', { maxLength: 100 });
    const wfInput = makeTextInput(gh.workflowId || 'test.yml', { maxLength: 100 });
    const refInput = makeTextInput(gh.ref || 'main', { maxLength: 200 });
    const advGrid = el('div', 'modal-grid-2');
    advGrid.append(
      makeModalField('GitHub Owner', ownerInput),
      makeModalField('公开测试仓库名', repoInput),
      makeModalField('Workflow 文件', wfInput, '公开仓 .github/workflows/ 下的文件名，默认 test.yml'),
      makeModalField('运行分支 ref', refInput, '默认 main（原生 CI 直接在公开仓 main 运行）'),
    );
    const adv = el('details', 'modal-adv');
    adv.append(el('summary', '', '仓库与工作流（公开原生 CI 目标）'), advGrid);
    adv.open = true;

    openSettingsShell('GA CI 设置', [
      el('p', 'modal-section-note', 'B1 原生 CI 模式：GA 直接在公开仓运行 checkout 的真实测试，不连 TestHub；Hub 只负责单向触发 workflow_dispatch 与回收公开 Job 日志入库。修改后落盘 ga-config.json 立即生效。'),
      enabledChk.wrap,
      grid,
      adv,
    ], () => {
      const readInt = (input, min, max, label) => {
        const raw = str(input.value).trim();
        if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${label} 必须是 ${min}..${max} 的整数`);
        return Number(raw);
      };
      const nextWindowMinutes = Math.round(Number(str(windowInput.value).trim()) * 60);
      if (!Number.isFinite(nextWindowMinutes) || nextWindowMinutes < 15 || nextWindowMinutes > 360) {
        throw new Error('时长窗口请输入 0.25..6 小时（精确到分钟，且不小于 15 分钟）');
      }
      const owner = str(ownerInput.value).trim();
      const repo = str(repoInput.value).trim();
      const workflowId = str(wfInput.value).trim();
      const ref = str(refInput.value).trim();
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error('GitHub Owner 格式非法');
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo.includes('..')) throw new Error('公开测试仓库名格式非法');
      if (!/^(?:[A-Za-z0-9._-]+\.ya?ml|\d+)$/.test(workflowId)) throw new Error('Workflow 文件名格式非法（如 test.yml）');
      if (!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(ref) || ref.includes('..')) throw new Error('运行分支 ref 格式非法');

      const full = {
        enabled: enabledChk.checkbox.checked,
        maxConcurrentRuns: readInt(runsInput, 1, 32, '最大并发 runner 数'),
        maxConcurrentJobs: readInt(jobsInput, 1, 256, '账号并发 Job 上限'),
        windowMinutes: nextWindowMinutes,
        runnerConcurrency: readInt(concInput, 1, 8, '每台 GA 任务并发'),
        idleExitSeconds: readInt(idleInput, 10, 600, '空闲退出秒数'),
        maxRunMinutes: readInt(maxMinInput, 5, 360, '硬保护时长上限'),
        owner, repo, workflowId, ref,
      };
      const current = {
        enabled: gh.enabled === true,
        maxConcurrentRuns: Number(gh.maxConcurrentRuns ?? 5),
        maxConcurrentJobs: Number(gh.maxConcurrentJobs ?? 5),
        windowMinutes: Number(gh.windowMinutes ?? 300),
        runnerConcurrency: Number(gh.runnerConcurrency ?? 1),
        idleExitSeconds: Number(gh.idleExitSeconds ?? 60),
        maxRunMinutes: Number(gh.maxRunMinutes ?? 360),
        owner: str(gh.owner || 'RockyLOMO'),
        repo: str(gh.repo || 'edge-node-kit'),
        workflowId: str(gh.workflowId || 'test.yml'),
        ref: str(gh.ref || 'main'),
      };
      const body = {};
      for (const key of Object.keys(full)) {
        const a = full[key], b = current[key];
        const same = Array.isArray(a) ? JSON.stringify(a) === JSON.stringify(b) : a === b;
        if (!same) body[key] = a;
      }
      return Object.keys(body).length ? [{ path: './v1/ga-config', body }] : [];
    });
  }

  function openGaRunTrigger() {
    const gh = state.data && state.data.github && typeof state.data.github === 'object' ? state.data.github : {};
    const suiteSelect = makeSelectInput('playwright', [
      ['playwright', 'playwright · 浏览器端到端（Playwright 分片）'],
      ['unit', 'unit · 全部单测（自动分片）'],
      ['game-unit', 'game-unit · 游戏前端单测'],
      ['server-unit', 'server-unit · 服务端单测'],
      ['test-hub', 'test-hub · TestHub 工具单测'],
      ['all', 'all · 单测 + Playwright'],
    ]);
    const shardsInput = makeTextInput('4', { maxLength: 2, inputMode: 'numeric' });
    const refInput = makeTextInput(str(gh.ref || 'main') || 'main', { maxLength: 200 });
    const filesInput = makeTextInput('', { placeholder: '可选：空格/逗号分隔，如 game-client/tests/e2e/home/xxx.spec.ts', maxLength: 1800 });
    const shardsGrid = el('div', 'modal-grid-2');
    shardsGrid.append(
      makeModalField('Playwright 并行分片数（1..32）', shardsInput, '同时运行数仍受 max-parallel=5 与账号并发预算限制'),
      makeModalField('运行分支 ref', refInput, '公开仓上已存在的分支名（默认 main）'),
    );

    openSettingsShell('在 GA 运行测试', [
      el('p', 'modal-section-note', '通过 GitHub 官方 workflow_dispatch 触发公开仓原生 CI（GA 不连接 TestHub），Hub 自动从公开 Job 日志回收硬件信息与测试结果进统一搜索。'),
      makeModalField('测试套件（suite）', suiteSelect),
      shardsGrid,
      makeModalField('测试文件过滤（可选，最多 64 个）', filesInput, '填写文件时需带仓库目录前缀（如 game-client/... 或 test-hub/...）；留空则按所选套件整批分片。'),
    ], () => {
      const suite = suiteSelect.value;
      const shardsRaw = str(shardsInput.value).trim();
      if (!/^\d+$/.test(shardsRaw) || Number(shardsRaw) < 1 || Number(shardsRaw) > 32) throw new Error('分片数 shards 必须是 1..32 的整数');
      const ref = str(refInput.value).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(ref) || ref.includes('..')) throw new Error('分支 ref 格式非法（不能包含 ..）');
      const files = str(filesInput.value).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      if (files.length > 64) throw new Error('单次最多指定 64 个测试文件');
      for (const f of files) {
        if (!/^[A-Za-z0-9_./-]+$/.test(f) || f.includes('..')) throw new Error(`测试文件路径非法：${f}`);
      }
      const body = { suite, shards: String(Number(shardsRaw)), ref };
      if (files.length) body.files = files.join(' ');
      return [{ path: './v1/gh-ci/runs', body, successMessage: `已触发 GA「${suite}」测试，排队/运行状态稍后自动刷新` }];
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
    if (els.btnGaRun) els.btnGaRun.addEventListener('click', () => openGaRunTrigger());
    els.settingsClose.addEventListener('click', closeSettingsModal);
    els.settingsCancel.addEventListener('click', closeSettingsModal);
    els.settingsSave.addEventListener('click', () => { void handleSettingsSave(); });
    els.settingsModal.addEventListener('click', (e) => {
      if (e.target === els.settingsModal && (!activeModal || !activeModal.saving)) closeSettingsModal();
    });
    els.settingsToken.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void handleSettingsSave(); }
    });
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
      'conn-pill', 'conn-text', 'data-updated-at', 'data-age', 'fetch-meta',
      'btn-toggle-auto', 'btn-toggle-auto-label', 'btn-refresh', 'refresh-svg',
      'offline-banner', 'offline-title', 'offline-detail', 'stale-banner', 'stale-text',
      'cap-enabled', 'cap-online', 'cap-running', 'cap-reserved', 'cap-free', 'cap-cpu',
      'cap-disabled-chip', 'cap-disabled', 'nodes-grid', 'nodes-empty', 'footer-node-count',
      'physical-group', 'physical-group-title', 'physical-nodes-grid', 'physical-nodes-empty',
      'ga-group', 'ga-group-title', 'ga-pool-summary', 'ga-nodes-grid', 'ga-nodes-empty',
      'ga-runs-section', 'ga-runs-unconfigured', 'ga-runs-sync', 'ga-runs-stale', 'ga-runs-error',
      'ga-active-heading', 'ga-active-tbody', 'ga-completed-heading', 'ga-completed-tbody',
      'batch-panel', 'batch-panel-body', 'btn-toggle-batches', 'job-search', 'job-status-filter', 'job-machine-kind-filter',
      'btn-follow-latest', 'batch-count-label', 'batch-filter-note', 'batch-list', 'batch-list-footer',
      'initial-loading', 'initial-error', 'initial-error-msg', 'jobs-empty', 'jobs-empty-title',
      'jobs-empty-desc', 'btn-clear-job-filter', 'job-content', 'unified-batch-detail', 'job-status-badge', 'job-id',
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
      'deploy-hub-ago', 'deploy-hub-wf', 'deploy-hub-link', 'btn-ga-pool-settings', 'btn-ga-run',
      'deploy-game-live-version', 'deploy-game-live-time', 'deploy-hub-live-version', 'deploy-hub-live-time',
      'runs-search-section', 'runs-total-tag', 'runs-machine-kind', 'runs-machine', 'runs-status', 'runs-kind',
      'runs-query', 'btn-runs-search', 'btn-runs-reset', 'runs-meta', 'runs-auto-refresh', 'runs-error',
      'runs-tbody', 'runs-empty', 'btn-runs-prev', 'btn-runs-next', 'runs-page-label',
      'settings-modal', 'settings-title', 'settings-close', 'settings-body', 'settings-token',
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
