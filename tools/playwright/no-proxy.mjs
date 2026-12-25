/**
 * 本机回环地址的代理绕过（26 号方案 §5.1）。
 * 端到端测试和本机脚本只访问 127.0.0.1 / localhost：开发机若配置了 HTTP(S)_PROXY，本机地址不能经过代理。
 * 把 NO_PROXY 和 no_proxy 合并成同一份（去空格、去重），再确保两个回环地址都在里面，写回两个变量——
 * 不管工具读大写还是小写，看到的都是完整的一份。类型声明见 no-proxy.d.mts。
 */

export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost']);

/** 就地修改 env（默认是当前进程的环境变量），返回合并后的值 */
export function withLoopbackNoProxy(env = process.env) {
  const merged = [];
  for (const key of ['NO_PROXY', 'no_proxy']) {
    for (const item of (env[key] ?? '').split(',')) {
      const host = item.trim();
      if (host && !merged.includes(host)) merged.push(host);
    }
  }
  for (const host of LOOPBACK_HOSTS) if (!merged.includes(host)) merged.push(host);
  const value = merged.join(',');
  env.NO_PROXY = value;
  env.no_proxy = value;
  return value;
}
