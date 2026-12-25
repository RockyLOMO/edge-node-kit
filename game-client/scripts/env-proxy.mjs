/**
 * 本机经代理上网时，Node 的 fetch 默认不走代理。Node 24 起可以打开对代理环境变量的支持（NODE_USE_ENV_PROXY=1），但它只在进程
 * 启动时读：没开的时候，脚本带着它把自己重新运行一次。要联网的脚本（gen-voice.mjs、azure-tts.mjs）在入口调用一次。
 */
import { spawnSync } from 'node:child_process';

const PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

/**
 * argv：传给自己的参数。offline：这次运行不联网（比如 --dry-run），就不必重新运行。
 * retry：环境变量的名字，重新运行的那一次设上它，不再套一层。
 * 返回 false 表示不用重新运行；否则是子进程的退出码，调用方直接拿它退出。
 */
export function rerunWithEnvProxy(argv, { offline = false, retry }) {
  if (offline || process.env.NODE_USE_ENV_PROXY || process.env[retry] || Number(process.versions.node.split('.')[0]) < 24) return false;
  if (!PROXY_VARIABLES.some((name) => process.env[name])) return false;
  const again = spawnSync(process.execPath, [process.argv[1], ...argv], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', [retry]: '1' },
  });
  return again.status ?? 1;
}
