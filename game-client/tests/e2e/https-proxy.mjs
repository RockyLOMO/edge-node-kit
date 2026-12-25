// 测试用的 HTTPS 终止代理：模拟「反向代理终止 TLS，再转发给本机的服务端」的生产部署。
//   node tests/e2e/https-proxy.mjs <监听端口> <后端端口> <证书目录>
// 证书用 OpenSSL 现生成一张 localhost 的自签名证书，只在测试里用。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { dirname, join } from 'node:path';

/**
 * Git for Windows 自带一份 openssl.exe。`git --exec-path` 报的是 `<Git>\mingw64\libexec\git-core` 或
 * `<Git>\ucrt64\libexec\git-core`，往上三层就是 Git 的根：Git 装在哪个盘、哪个目录都能找到。
 * 只认 C 盘的固定位置时，Git 装在别处的机器（测试服1 在 D:\Program Files\Git）上 HTTPS 用例只能跳过。
 */
export function gitOpenSslCandidates(execPath) {
  if (process.platform !== 'win32' || !execPath) return [];
  const root = dirname(dirname(dirname(execPath.trim())));
  return [join(root, 'usr', 'bin', 'openssl.exe'), join(root, 'ucrt64', 'bin', 'openssl.exe')];
}

let fromGit;
function openSslFromGit() {
  if (fromGit) return fromGit;
  fromGit = [];
  try {
    fromGit = gitOpenSslCandidates(execFileSync('git', ['--exec-path'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }));
  } catch {
    // PATH 上没有 git：只剩别的候选
  }
  return fromGit;
}

export function findOpenSsl() {
  const candidates = [process.env.OPENSSL_PATH, 'openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', ...openSslFromGit(), '/usr/bin/openssl'];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes('\\') || candidate.includes('/')) {
      if (existsSync(candidate)) return candidate;
    } else if (spawnSync(candidate, ['version'], { stdio: 'ignore' }).status === 0) {
      return candidate;
    }
  }
  return null;
}

export function ensureCertificate(certDir) {
  const key = join(certDir, 'key.pem');
  const cert = join(certDir, 'cert.pem');
  mkdirSync(certDir, { recursive: true });
  if (!existsSync(key) || !existsSync(cert)) {
    const openssl = findOpenSsl();
    if (!openssl) throw new Error('找不到 OpenSSL，无法生成测试证书');
    execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'pipe' });
  }
  return { key, cert };
}

/**
 * 证书公钥的 SPKI 指纹（base64 的 SHA-256）。给 Chrome 的 `--ignore-certificate-errors-spki-list` 用：
 * 浏览器把「公钥在这个名单里」的证书当成有效证书，这样自签名证书下的页面才是一个真正的安全上下文
 * （Service Worker、crypto.subtle 都只在安全上下文里可用）。
 */
export function spkiFingerprint(certPath) {
  const openssl = findOpenSsl();
  if (!openssl) throw new Error('找不到 OpenSSL，无法计算证书指纹');
  const pub = execFileSync(openssl, ['x509', '-in', certPath, '-pubkey', '-noout'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const der = execFileSync(openssl, ['pkey', '-pubin', '-outform', 'der'], { input: pub, stdio: ['pipe', 'pipe', 'ignore'] });
  return createHash('sha256').update(der).digest('base64');
}

export function startHttpsProxy(listenPort, backendPort, certDir) {
  // createServer 的 key/cert 要 PEM 内容，不是路径
  const { key, cert } = ensureCertificate(certDir);
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const headers = { ...req.headers, host: req.headers.host, 'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1' };
    const upstream = httpRequest({ host: '127.0.0.1', port: backendPort, method: req.method, path: req.url, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('backend unreachable');
    });
    req.pipe(upstream);
  });
  server.listen(listenPort, '127.0.0.1');
  return server;
}

if (process.argv[1] && process.argv[1].endsWith('https-proxy.mjs')) {
  const [listenPort, backendPort, certDir] = process.argv.slice(2);
  startHttpsProxy(Number(listenPort), Number(backendPort), certDir);
  console.log(`https proxy on https://localhost:${listenPort}/ -> http://127.0.0.1:${backendPort}/`);
}
