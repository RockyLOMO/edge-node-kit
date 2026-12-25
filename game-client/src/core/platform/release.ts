/**
 * 发行配置。
 * 公开构建（game-client/ 里执行 `npm run build:public`）不含清单里标了 public: false 的声音包：
 * 清单里 `public: false` 的声音既不出现在菜单里，也不预加载它的音频。
 * 值来自构建时的环境变量 VITE_PUBLIC_BUILD=1（Vite 会把它放进 import.meta.env）。
 * 端到端测试直接加载源码，那里没有 import.meta.env，按「非公开构建」处理。
 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
export const PUBLIC_BUILD: boolean = env?.VITE_PUBLIC_BUILD === '1';
