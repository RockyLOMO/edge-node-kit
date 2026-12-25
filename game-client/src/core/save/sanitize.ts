/**
 * SVG 快照的清理。项目自己的渲染器输出是可信的；
 * 任何来自文件、导入数据或网络请求的 SVG，注入页面前都必须先经过这里。
 * 没有脚本、没有外链、没有事件属性，只保留静态图形。
 *
 * 判定规则和服务端共用（shared/save/save-schema.ts 的 isSafeSvg）。
 */
import { isSafeSvg } from '../../../../shared/save/save-schema';

export { isSafeSvg };

const FORBIDDEN_ELEMENTS = /<\s*(script|foreignObject|iframe|object|embed|meta|link|base|audio|video|use|animation)\b/i;
const FORBIDDEN_URL = /(?:javascript|vbscript|data)\s*:/i;
const FORBIDDEN_REF = /\b(?:xlink:)?href\s*=\s*["']\s*(?!#)[^"']*["']/i;
const EVENT_ATTR = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/** 清理后返回；含无法清理的危险内容时抛错 */
export function sanitizeSvg(text: string, maxLength = 600_000): string {
  if (typeof text !== 'string' || !text.length) throw new Error('SVG 为空');
  if (text.length > maxLength) throw new Error('SVG 过大');
  if (FORBIDDEN_ELEMENTS.test(text)) throw new Error('SVG 含不允许的元素');
  const cleaned = text.replace(EVENT_ATTR, '');
  if (FORBIDDEN_URL.test(cleaned)) throw new Error('SVG 含脚本地址');
  if (FORBIDDEN_REF.test(cleaned)) throw new Error('SVG 含外部引用');
  return cleaned;
}
