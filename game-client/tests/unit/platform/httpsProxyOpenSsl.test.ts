/**
 * 端到端的 HTTPS 形态（35-https）靠 OpenSSL 现生成测试证书。Windows 上不单独装 OpenSSL 时用的是 Git for Windows
 * 自带的那一份，所以 Git 装在哪个盘、哪个目录都要找得到：2026-12-10 测试服1 的 Git 在 D:\Program Files\Git，
 * 原来只认 C 盘的固定位置，35 号用例在那里只能跳过（整轮按「意外跳过」判失败）。
 */
import { describe, expect, it } from 'vitest';
import { gitOpenSslCandidates } from '../../e2e/https-proxy.mjs';

describe.runIf(process.platform === 'win32')('Git for Windows 自带的 OpenSSL', () => {
  it('按 git --exec-path 的输出找到 <Git>\\usr\\bin 和 <Git>\\ucrt64\\bin 下的 openssl.exe', () => {
    expect(gitOpenSslCandidates('D:/Program Files/Git/ucrt64/libexec/git-core')).toEqual([
      'D:\\Program Files\\Git\\usr\\bin\\openssl.exe',
      'D:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe',
    ]);
    expect(gitOpenSslCandidates('C:/Program Files/Git/mingw64/libexec/git-core')).toEqual([
      'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
      'C:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe',
    ]);
  });

  it('反斜杠和带换行的输出一样处理', () => {
    const withBackslashes = gitOpenSslCandidates('D:\\Program Files\\Git\\ucrt64\\libexec\\git-core');
    expect(withBackslashes).toEqual(gitOpenSslCandidates('D:/Program Files/Git/ucrt64/libexec/git-core\r\n'));
  });

  it('没有输出时不给出候选', () => {
    expect(gitOpenSslCandidates(undefined)).toEqual([]);
    expect(gitOpenSslCandidates('')).toEqual([]);
  });
});
