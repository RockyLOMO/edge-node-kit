import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_FILE_ABS = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(TEST_FILE_ABS), '..', '..');
const SELF_REL = toRepoRel(TEST_FILE_ABS);

function toRepoRel(absPath) {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

/**
 * 逐字符状态机去除 JS/TS 注释（块注释与行注释替换为等长空白并保留换行，索引与行号不变），
 * 保留字符串与模板字面量内容；避免把字符串里的 `//` 或正则字符类里的 `/*` 误判为注释。
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let mode = 'code';
  let regexClass = false;
  const templateBraces = [];
  let lastSignificant = '';

  const regexAllowedAfter = () => {
    if (!lastSignificant) return true;
    if ('([{:;,=!?&|+-*~^<>%'.includes(lastSignificant)) return true;
    const tail = out.slice(Math.max(0, out.length - 24));
    return /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|yield|await|else|do)\s*$/.test(tail);
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (mode === 'lineComment') {
      if (ch === '\n' || ch === '\r') {
        mode = 'code';
        out += ch;
        i += 1;
      } else {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (mode === 'blockComment') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i += 2;
        mode = 'code';
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
        i += 1;
      }
      continue;
    }

    if (mode === 'single' || mode === 'double') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      i += 1;
      if (ch === (mode === 'single' ? "'" : '"')) {
        mode = 'code';
        lastSignificant = "'";
      }
      continue;
    }

    if (mode === 'regex') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      i += 1;
      if (ch === '[') regexClass = true;
      else if (ch === ']') regexClass = false;
      else if (ch === '/' && !regexClass) {
        mode = 'code';
        lastSignificant = ')';
      }
      continue;
    }

    if (mode === 'template') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === '`') {
        mode = 'code';
        lastSignificant = "'";
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '{';
        templateBraces.push(0);
        mode = 'code';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // mode === 'code'
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      mode = 'lineComment';
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      mode = 'blockComment';
      continue;
    }
    if (ch === "'") {
      mode = 'single';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      mode = 'double';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      mode = 'template';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && regexAllowedAfter()) {
      mode = 'regex';
      regexClass = false;
      out += ch;
      i += 1;
      continue;
    }
    if (templateBraces.length > 0) {
      if (ch === '{') {
        templateBraces[templateBraces.length - 1] += 1;
      } else if (ch === '}') {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          mode = 'template';
          out += ch;
          i += 1;
          continue;
        }
        templateBraces[templateBraces.length - 1] -= 1;
      }
    }
    out += ch;
    if (!/\s/.test(ch)) lastSignificant = ch;
    i += 1;
  }
  return out;
}

const IMPORT_PATTERNS = [
  { kind: 'dynamic-import', re: /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g },
  { kind: 'require', re: /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g },
  { kind: 'static-import', re: /\bimport(?:(?:\s+|(?=[{*]))[^'";()]*?\s*from\s*|\s+)(['"])([^'"\r\n]+)\1/g },
  { kind: 'export-from', re: /\bexport(?:\s+|(?=[{*]))[^'";()]*?\s*from\s*(['"])([^'"\r\n]+)\1/g },
];

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 提取静态/字面量动态 import、字面量 require 与 export ... from 的模块说明符。 */
function extractImports(source) {
  const code = stripComments(source);
  const found = [];
  const seen = new Set();
  for (const { kind, re } of IMPORT_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code)) !== null) {
      const spec = m[2];
      const key = `${m.index}:${spec}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ spec, kind, line: lineNumberAt(code, m.index) });
      }
    }
  }
  found.sort((a, b) => a.line - b.line || a.spec.localeCompare(b.spec));
  return found;
}

function listFilesRecursive(dirAbs, skipDir) {
  const out = [];
  if (!fs.existsSync(dirAbs)) return out;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (skipDir && skipDir(full)) continue;
      out.push(...listFilesRecursive(full, skipDir));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

/** testhub/ 下所有 .mjs / .js（排除 testhub/vendor 与 node_modules），返回仓库相对 POSIX 路径。 */
function collectTesthubJsFiles() {
  const testhubDir = path.join(REPO_ROOT, 'test-hub');
  const vendorDir = path.join(testhubDir, 'vendor');
  return listFilesRecursive(testhubDir, (dirAbs) => path.resolve(dirAbs) === path.resolve(vendorDir))
    .map(toRepoRel)
    .filter((rel) => rel.endsWith('.mjs') || rel.endsWith('.js'))
    .sort();
}

function readRepoFile(relPosix) {
  return fs.readFileSync(path.join(REPO_ROOT, relPosix), 'utf8');
}

test('WS-1 Socket.IO 唯一入口：仅 socket.mjs 可导入 Socket.IO game-server/client vendor', () => {
  const allowed = new Set([
    'test-hub/socket.mjs',
    'test-hub/scripts/build-socketio-vendor.mjs',
    'test-hub/tests/testhub-socket.test.mjs',
    'test-hub/tests/testhub-trace.test.mjs',
  ]);
  const isForbiddenSpec = (spec, fromRel) => {
    if (spec === 'socket.io' || spec === 'socket.io-client' || spec === 'ws') return true;
    const norm = spec.replace(/\\/g, '/');
    if (/(?:^|\/)vendor\/socketio-[^/]+$/.test(norm) || norm.includes('test-hub/vendor/socketio-')) return true;
    if (norm.startsWith('.')) {
      const targetAbs = path.resolve(REPO_ROOT, path.dirname(fromRel), norm);
      const relTarget = path.relative(REPO_ROOT, targetAbs).replace(/\\/g, '/');
      if (relTarget.startsWith('test-hub/vendor/socketio-')) return true;
    }
    return false;
  };

  const violations = [];
  const files = collectTesthubJsFiles();
  assert.ok(files.length > 0, 'test-hub/ 下应至少收集到一个 .mjs/.js 文件');
  for (const rel of files) {
    if (allowed.has(rel)) continue;
    const source = readRepoFile(rel);
    for (const imp of extractImports(source)) {
      if (isForbiddenSpec(imp.spec, rel)) {
        violations.push(`${rel}:${imp.line} (${imp.kind}) 导入了受限模块 '${imp.spec}'`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `WS-1 违反「WebSocket 一律经 Socket.IO 且统一走 testhub/socket.mjs」约束：\n${violations.join('\n')}`,
  );
});

test('WS-2 禁止手写 WebSocket、私有 ws/utilsBundle 与 /v1/agent/ws 升级路径', () => {
  const excluded = new Set([
    'test-hub/scripts/build-socketio-vendor.mjs',
    SELF_REL,
    'test-hub/tests/testhub-architecture.test.mjs',
  ]);
  const files = collectTesthubJsFiles().filter((rel) => !excluded.has(rel));
  const violations = [];

  const codeRules = [
    { label: '私有 utilsBundle 字符串', test: (code) => code.includes('utilsBundle') },
    { label: 'new WebSocket(', test: (code) => /new\s+WebSocket\s*\(/.test(code) },
    { label: 'new WebSocketServer(', test: (code) => /new\s+WebSocketServer\s*\(/.test(code) },
    { label: 'WebSocketServer', test: (code) => code.includes('WebSocketServer') },
    { label: ".on('upgrade' 升级处理", test: (code) => /\.on\s*\(\s*['"]upgrade['"]/.test(code) },
  ];

  for (const rel of files) {
    const source = readRepoFile(rel);
    const code = stripComments(source);
    for (const rule of codeRules) {
      if (rule.test(code)) violations.push(`${rel} 含有禁止的 ${rule.label}`);
    }
    for (const imp of extractImports(source)) {
      if (imp.spec === 'ws' || imp.spec.startsWith('ws/') || imp.spec.endsWith('/ws')) {
        violations.push(`${rel}:${imp.line} (${imp.kind}) 导入了 ws 包/子路径 '${imp.spec}'`);
      }
    }
    if (source.includes('/v1/agent/ws')) {
      violations.push(`${rel} 仍包含已废弃的手写 WebSocket 路径 '/v1/agent/ws'`);
    }
  }

  const workflowRel = '.github/workflows/testhub-agent.yml';
  const workflowPath = path.join(REPO_ROOT, workflowRel);
  if (fs.existsSync(workflowPath)) {
    const workflowText = fs.readFileSync(workflowPath, 'utf8');
    if (workflowText.includes('/v1/agent/ws')) {
      violations.push(`${workflowRel} 仍包含 '/v1/agent/ws'`);
    }
  }

  assert.deepEqual(violations, [], `WS-2 违反「禁止手写 WebSocket / 私有 ws」约束：\n${violations.join('\n')}`);
});

test('WS-3 package.py 不含 utilsBundle 且部署包包含 Socket.IO 与 vendor 入口', { timeout: 120_000 }, (t) => {
  const pkgPy = readRepoFile('test-hub/package.py');
  assert.ok(!pkgPy.includes('utilsBundle'), 'test-hub/package.py 不得再打包或引用 utilsBundle');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testhub-arch-pkg-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const outTgz = path.join(tmpDir, 'p.tgz');

  const runPython = (args) => {
    const opts = {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    try {
      return execFileSync('python', ['-I', ...args], opts);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return execFileSync('py', ['-3', '-I', ...args], opts);
      }
      throw err;
    }
  };

  runPython(['test-hub/package.py', outTgz]);
  const listScript = 'import json,sys,tarfile\nwith tarfile.open(sys.argv[1], "r:gz") as tf:\n    print(json.dumps(tf.getnames()))';
  const members = JSON.parse(runPython(['-c', listScript, outTgz]).trim());

  for (const required of [
    'test-hub/socket.mjs',
    'test-hub/vendor/socketio-server.mjs',
    'test-hub/vendor/socketio-client.mjs',
  ]) {
    assert.ok(members.includes(required), `部署包缺少必需文件 ${required}；实际成员：\n${members.join('\n')}`);
  }
  const bundledUtils = members.filter((m) => m.includes('utilsBundle'));
  assert.deepEqual(bundledUtils, [], `部署包不得包含 utilsBundle：${bundledUtils.join(', ')}`);
});

test('D2 shared/ 纯净：相对 import 不指向 game-client/、game-server/、testhub/', (t) => {
  const sharedDir = path.join(REPO_ROOT, 'shared');
  if (!fs.existsSync(sharedDir)) {
    t.skip('no shared dir');
    return;
  }
  const files = listFilesRecursive(sharedDir)
    .filter((f) => ['.ts', '.mts', '.mjs', '.js'].includes(path.extname(f)))
    .sort();
  const forbiddenPrefixes = ['game-client/', 'game-server/', 'test-hub/'];
  const violations = [];

  for (const absFile of files) {
    const source = fs.readFileSync(absFile, 'utf8');
    for (const imp of extractImports(source)) {
      if (!imp.spec.startsWith('.')) continue;
      const resolvedAbs = path.resolve(path.dirname(absFile), imp.spec);
      const relToRepo = path.relative(REPO_ROOT, resolvedAbs).replace(/\\/g, '/');
      if (forbiddenPrefixes.some((p) => relToRepo.startsWith(p)) || relToRepo.startsWith('../') || path.isAbsolute(relToRepo)) {
        violations.push(`${toRepoRel(absFile)}:${imp.line} 相对 import '${imp.spec}' 解析为越界路径 '${relToRepo}'`);
      }
    }
  }
  assert.deepEqual(violations, [], `D2 违反 shared/ 纯净约束：\n${violations.join('\n')}`);
});

test('D4 TestAgent 传递依赖不触碰 Hub 专属模块', (t) => {
  const entries = [
    'test-hub/testagent/agent.mjs',
    'test-hub/testagent/warm-servers.mjs',
  ];
  for (const entry of entries) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, entry)), `缺少 TestAgent 入口文件：${entry}`);
  }

  const forbiddenHubModules = [
    'test-hub/server.mjs',
    'test-hub/engine.mjs',
    'test-hub/cpu-budget.mjs',
    'test-hub/node-policy.mjs',
    'test-hub/shard-balance.mjs',
    'test-hub/dispatch-policy.mjs',
  ];

  const resolveRelative = (fromRel, spec) => {
    if (!spec.startsWith('.')) return null;
    const baseAbs = path.resolve(REPO_ROOT, path.dirname(fromRel), spec);
    const candidates = [
      baseAbs,
      `${baseAbs}.mjs`,
      `${baseAbs}.js`,
      `${baseAbs}.json`,
      path.join(baseAbs, 'index.mjs'),
      path.join(baseAbs, 'index.js'),
    ];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      const rel = toRepoRel(candidate);
      if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return null;
      if (rel.split('/').includes('node_modules')) return null;
      return rel;
    }
    return null;
  };

  // BFS 保证首次到达即最短依赖链；prev 记录前驱节点用于回溯 a -> b -> c
  const prev = new Map(entries.map((entry) => [entry, null]));
  const queue = [...entries];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.endsWith('.json')) continue;
    const source = readRepoFile(cur);
    for (const imp of extractImports(source)) {
      const next = resolveRelative(cur, imp.spec);
      if (next && !prev.has(next)) {
        prev.set(next, cur);
        queue.push(next);
      }
    }
  }

  const shortestChain = (target) => {
    const chain = [];
    let cur = target;
    while (cur) {
      chain.unshift(cur);
      cur = prev.get(cur) ?? null;
    }
    return chain.join(' -> ');
  };

  const reachableMjs = [...prev.keys()].filter((rel) => rel.endsWith('.mjs')).sort();
  t.diagnostic(`TestAgent 可达 .mjs 文件数：${reachableMjs.length}（含非 .mjs 共 ${prev.size} 个文件）`);
  t.diagnostic(`可达 .mjs 清单：${reachableMjs.join(', ')}`);

  const violations = [];
  for (const forbidden of forbiddenHubModules) {
    if (prev.has(forbidden)) {
      violations.push(`TestAgent 可达 Hub 专属模块 ${forbidden}，最短依赖链：${shortestChain(forbidden)}`);
    }
  }
  assert.deepEqual(violations, [], `D4 违反 TestAgent 轻量分层约束：\n${violations.join('\n')}`);
});

test('DASH 看板安全守卫：禁表单/WS/SSE/浏览器存储，写请求收口 settingsWrite 白名单与固定错误上报入口', () => {
  const htmlRel = 'test-hub/dashboard.html';
  const jsRel = 'test-hub/dashboard.js';
  const cssRel = 'test-hub/dashboard.css';
  const html = readRepoFile(htmlRel);
  const js = readRepoFile(jsRel);
  const css = readRepoFile(cssRel);
  const jsCode = stripComments(js);

  const violations = [];
  for (const [label, text] of [[htmlRel, html], [jsRel, jsCode], [cssRel, css]]) {
    for (const token of ['<form', 'contenteditable', 'sendBeacon', 'XMLHttpRequest', 'localStorage', 'sessionStorage']) {
      if (text.includes(token)) violations.push(`${label} 含有看板禁止内容 '${token}'`);
    }
    if (text.includes('new WebSocket')) violations.push(`${label} 含有 'new WebSocket'（看板状态走 5s HTTP GET 轮询）`);
    if (text.includes('EventSource')) violations.push(`${label} 含有 'EventSource'`);
  }


  // 管理设置写收口 settingsWrite；页面错误自动上报唯一例外 reportPageError（固定错误遥测端点、不带凭据）。
  const sliceFn = (name) => {
    const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
    const match = re.exec(jsCode);
    const fnStartIdx = match ? match.index : -1;
    if (fnStartIdx < 0) return null;
    const braceStart = jsCode.indexOf('{', fnStartIdx);
    let depth = 0;
    for (let i = braceStart; i < jsCode.length; i += 1) {
      if (jsCode[i] === '{') depth += 1;
      else if (jsCode[i] === '}') {
        depth -= 1;
        if (depth === 0) return { start: fnStartIdx, end: i + 1, body: jsCode.slice(fnStartIdx, i + 1) };
      }
    }
    return null;
  };
  const settingsFn = sliceFn('settingsWrite');
  const reportFn = sliceFn('reportPageError');
  if (!settingsFn) violations.push('缺少统一设置写入口 settingsWrite');
  if (!reportFn) violations.push('缺少页面错误上报入口 reportPageError');
  const postLiterals = jsCode.match(/'POST'|"POST"|`POST`/g) || [];
  const inSettings = settingsFn ? (settingsFn.body.match(/'POST'|"POST"|`POST`/g) || []).length : 0;
  const inReport = reportFn ? (reportFn.body.match(/'POST'|"POST"|`POST`/g) || []).length : 0;
  if (postLiterals.length !== inSettings + inReport || inSettings !== 1 || inReport !== 1) {
    violations.push(`'POST' 只允许各出现 1 次在 settingsWrite 与 reportPageError 内（总 ${postLiterals.length}，设置内 ${inSettings}，上报内 ${inReport}）`);
  }
  if (settingsFn && !settingsFn.body.includes('SETTINGS_WRITE_PATH_RE.test(path)')) {
    violations.push('settingsWrite 必须先用 SETTINGS_WRITE_PATH_RE.test(path) 校验目标路径');
  }
  if (reportFn && (reportFn.body.includes('adminToken') || reportFn.body.includes('SETTINGS_WRITE_PATH_RE') || !reportFn.body.includes('ERROR_REPORT_ENDPOINT'))) {
    violations.push('reportPageError 不得引用管理令牌/设置白名单，且只能使用固定 ERROR_REPORT_ENDPOINT');
  }
  const fetchCallRe = /\bfetch\s*\([^;]*?\)/g;
  let m;
  while ((m = fetchCallRe.exec(jsCode)) !== null) {
    const methodMatch = m[0].match(/\bmethod\s*:\s*(['"`])([^'"`]*)\1/);
    if (methodMatch && methodMatch[2].toUpperCase() !== 'GET') {
      const inSettingsRange = settingsFn && m.index >= settingsFn.start && m.index < settingsFn.end;
      const inReportRange = reportFn && m.index >= reportFn.start && m.index < reportFn.end;
      if (!inSettingsRange && !inReportRange) {
        violations.push(`${jsRel}:${lineNumberAt(jsCode, m.index)} 非收口函数的 fetch() 使用了非 GET 方法`);
      }
    }
  }

  assert.deepEqual(violations, [], `DASH 违反「看板安全与写请求收口」约束：\n${violations.join('\n')}`);
});

test('DASH 看板脚本不引用未声明标识符（TS2304 / TS2552 / TDZ 门禁，防止 ReferenceError 打断轮询渲染）', { timeout: 180_000 }, (t) => {
  const tsc = path.join(REPO_ROOT, 'game-client', 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tsc)) {
    t.skip('game-client/node_modules 未安装 typescript（先 npm ci）');
    return;
  }
  const result = spawnSync(process.execPath, [tsc, '--noEmit', '--allowJs', '--checkJs', '--target', 'es2023', '--module', 'nodenext',
    '--moduleResolution', 'nodenext', '--skipLibCheck', '--lib', 'es2023,dom', path.join(REPO_ROOT, 'test-hub', 'dashboard.js')],
  { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  assert.equal(result.error, undefined, `tsc 启动失败：${result.error?.message}`);
  const out = `${result.stdout || ''}${result.stderr || ''}`;
  const bad = out.split(/\r?\n/).filter((line) => /error TS(2304|2552|2448|2454)\b/.test(line));
  assert.deepEqual(bad, [], `dashboard.js 存在未声明标识符或 TDZ 引用（运行时会抛 ReferenceError）：\n${bad.join('\n')}`);
});

test('Hub 部署交接：stop 信号优雅关闭后真正退出进程，远端激活等待强杀进程回收并清理死锁文件', () => {
  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'test-hub', 'server.mjs'), 'utf8');
  assert.ok(serverSrc.includes('Promise.resolve(close()).catch(() => {}).finally(() => { process.exit(0); });'),
    'SIGINT/SIGTERM 完成 close() 后必须 process.exit(0)，不能被未关闭的后台定时器卡住不退');

  const psPath = path.join(REPO_ROOT, 'deploy', 'test-hub', 'activate-remote.ps1');
  if (!fs.existsSync(psPath)) return; // 公开镜像不含 deploy/ 目录
  const ps = fs.readFileSync(psPath, 'utf8');
  assert.ok(ps.includes('Wait-Process -Id $pidItem -Timeout 10'), '强杀旧 Hub 后必须 Wait-Process 等进程对象回收');
  assert.ok(ps.includes('coordinator.lock'), '激活脚本需清理确认死亡 PID 遗留的 coordinator.lock');
  const killIdx = ps.indexOf('Stop-Process -Id $pidItem -Force');
  const waitIdx = ps.indexOf('Wait-Process -Id $pidItem -Timeout 10');
  assert.ok(killIdx >= 0 && waitIdx > killIdx, '先 Force 停止再 Wait-Process');
});
