/**
 * Hub 侧 TestAgent 自更新发布源（纯逻辑 + 本地只读文件，零外部依赖）：
 * - 读取 CI `package.py` 构建并由 `activate-remote.ps1` 保存在 `<Root>/releases/agent-<version>.tgz` 的原版发布包；
 * - 仅当 Hub 自身版本是 40 位小写 commit SHA 且包文件存在时才提供升级目标（dev/null 版本绝不下发给生产 TestAgent）；
 * - SHA-256 按 (路径, size, mtimeMs) 缓存，文件未变时不重复流式哈希；对外只暴露版本、SHA-256、字节数和只读归档路径。
 */
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';

const VERSION_RE = /^[a-f0-9]{40}$/;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

export function isReleaseVersion(value) {
  return typeof value === 'string' && VERSION_RE.test(value);
}

export function createAgentReleaseStore({ version, archiveFile } = {}) {
  let cached = null;

  async function sha256File(file) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  }

  async function entry() {
    if (!isReleaseVersion(version) || typeof archiveFile !== 'string' || !archiveFile) return null;
    let st;
    try { st = statSync(archiveFile); } catch { return null; }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_ARCHIVE_BYTES) return null;
    if (cached && cached.file === archiveFile && cached.sizeBytes === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached;
    }
    const sha256 = await sha256File(archiveFile);
    const after = statSync(archiveFile);
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) return null; // 读取期间文件变动则丢弃本次
    cached = { version, file: archiveFile, sizeBytes: st.size, mtimeMs: st.mtimeMs, sha256 };
    return cached;
  }

  return {
    async manifest() {
      const e = await entry().catch(() => null);
      return e ? { version: e.version, sha256: e.sha256, sizeBytes: e.sizeBytes } : null;
    },
    async resolveArchive() {
      const e = await entry().catch(() => null);
      return e ? { file: e.file, version: e.version, sha256: e.sha256, sizeBytes: e.sizeBytes } : null;
    },
  };
}
