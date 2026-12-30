import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const GAME_CLIENT_DIR = resolve(HERE, '..', '..', '..');
export const REPO_ROOT = resolve(GAME_CLIENT_DIR, '..');

export function toRepoRel(absPath: string): string {
  return relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-lab', '.git', 'test-results', 'playwright-report']);

export function listFiles(
  rootDir: string,
  exts: readonly string[] = ['.ts', '.mts', '.mjs', '.js'],
  out: string[] = [],
): string[] {
  if (!existsSync(rootDir)) return out;
  for (const name of readdirSync(rootDir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(rootDir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      listFiles(full, exts, out);
    } else if (exts.some((ext) => name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

export function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function linePreview(source: string, lineNumber: number): string {
  const lines = source.split(/\r?\n/);
  return (lines[lineNumber - 1] ?? '').trim();
}

/**
 * 逐字符状态机去除 JS/TS 注释（替换为等长空白并保留换行，索引与行号不变）。
 * stripStrings=true 时同时清空字符串和模板字面量文本内容（保留引号、换行和模板 `${...}` 内部表达式），
 * 避免注释或文案中的标识符触发静态规则误报。
 */
export function stripSource(source: string, opts: { stripStrings?: boolean } = {}): string {
  const stripStrings = opts.stripStrings ?? false;
  let out = '';
  let i = 0;
  const len = source.length;
  let mode: 'code' | 'lineComment' | 'blockComment' | 'single' | 'double' | 'template' | 'regex' = 'code';
  let regexClass = false;
  const templateBraces: number[] = [];
  let lastSignificant = '';

  const regexAllowedAfter = (): boolean => {
    if (!lastSignificant) return true;
    if ('([{:;,=!?&|+-*~^<>%'.includes(lastSignificant)) return true;
    const tail = out.slice(Math.max(0, out.length - 24));
    return /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|yield|await|else|do)\s*$/.test(tail);
  };

  const blankChar = (ch: string): string => (ch === '\n' || ch === '\r' ? ch : ' ');

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : '';

    if (mode === 'lineComment') {
      if (ch === '\n' || ch === '\r') {
        mode = 'code';
        out += ch;
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }

    if (mode === 'blockComment') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i += 2;
        mode = 'code';
      } else {
        out += blankChar(ch);
        i += 1;
      }
      continue;
    }

    if (mode === 'single' || mode === 'double') {
      const quote = mode === 'single' ? "'" : '"';
      if (ch === '\\' && i + 1 < len) {
        out += stripStrings ? blankChar(ch) + blankChar(next) : ch + next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        out += ch;
        i += 1;
        mode = 'code';
        lastSignificant = "'";
        continue;
      }
      out += stripStrings ? blankChar(ch) : ch;
      i += 1;
      continue;
    }

    if (mode === 'regex') {
      if (ch === '\\' && i + 1 < len) {
        out += ch + next;
        i += 2;
        continue;
      }
      out += ch;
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
      if (ch === '\\' && i + 1 < len) {
        out += stripStrings ? blankChar(ch) + blankChar(next) : ch + next;
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += ch;
        i += 1;
        mode = 'code';
        lastSignificant = "'";
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '${';
        templateBraces.push(0);
        mode = 'code';
        lastSignificant = '{';
        i += 2;
        continue;
      }
      out += stripStrings ? blankChar(ch) : ch;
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
      out += ch;
      i += 1;
      mode = 'single';
      continue;
    }
    if (ch === '"') {
      out += ch;
      i += 1;
      mode = 'double';
      continue;
    }
    if (ch === '`') {
      out += ch;
      i += 1;
      mode = 'template';
      continue;
    }
    if (ch === '/' && regexAllowedAfter()) {
      out += ch;
      i += 1;
      mode = 'regex';
      regexClass = false;
      continue;
    }
    if (templateBraces.length > 0) {
      if (ch === '{') {
        templateBraces[templateBraces.length - 1] += 1;
      } else if (ch === '}') {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          out += ch;
          i += 1;
          mode = 'template';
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

export interface ModuleImportHit {
  specifier: string;
  line: number;
}

/**
 * 从已去注释源码中提取所有静态 import/export、副作用 import、动态 import() 与 require() 路径。
 * 对齐 test-hub/tests/testhub-architecture.test.mjs 的 IMPORT_PATTERNS：
 * 拆分 static-import / export-from、禁止跨分号与引号，支持无空格写法（import{h}from'...'、import*as P from'...'）。
 */
export function extractModuleSpecifiers(source: string): ModuleImportHit[] {
  const code = stripSource(source, { stripStrings: false });
  const hits: ModuleImportHit[] = [];
  const seen = new Set<string>();
  const add = (specifier: string, index: number) => {
    const line = lineNumberAt(code, index);
    const key = `${line}:${specifier}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ specifier, line });
  };

  const patterns = [
    /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g,
    /\bimport(?:(?:\s+|(?=[{*]))[^'";()]*?\s*from\s*|\s*)(['"])([^'"\r\n]+)\1/g,
    /\bexport(?:\s+|(?=[{*]))[^'";()]*?\s*from\s*(['"])([^'"\r\n]+)\1/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      if (m[2]) add(m[2], m.index ?? 0);
    }
  }
  return hits;
}

export function readUtf8(absPath: string): string {
  return readFileSync(absPath, 'utf8');
}

/**
 * 扫描热循环回调体（onTick / onCommit / scope.raf）内是否存在 `.innerHTML =` / `.innerHTML +=` 写入。
 * 基于去注释去字符串源码解析回调参数列表（正确跳过解构参数如 `({ dt }) => { ... }`）与函数体。
 */
export function findInnerHtmlInHotLoops(source: string): Array<{ hook: string; line: number; text: string }> {
  const code = stripSource(source, { stripStrings: true });
  const hits: Array<{ hook: string; line: number; text: string }> = [];
  const hookRe = /(?:\.\s*(onTick|onCommit|raf)\s*\(|\b(onTick|onCommit)\s*:)/g;

  const findBalanced = (pos: number, openCh: string, closeCh: string): number => {
    let depth = 0;
    for (let j = pos; j < code.length; j += 1) {
      const ch = code[j]!;
      if (ch === openCh) depth += 1;
      else if (ch === closeCh) {
        depth -= 1;
        if (depth === 0) return j;
      }
    }
    return -1;
  };

  // 调用只取第一个实参，对象只取当前属性。解构、调用、数组与语句块内的分隔符不结束回调。
  const callbackEnd = (start: number): number => {
    let depth = 0;
    for (let j = start; j < code.length; j += 1) {
      const ch = code[j]!;
      if (depth === 0 && ',;)]}'.includes(ch)) return j;
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) depth -= 1;
    }
    return code.length;
  };

  for (const m of code.matchAll(hookRe)) {
    const hook = m[1] ?? m[2] ?? 'hotLoop';
    let i = (m.index ?? 0) + m[0].length;
    const limit = callbackEnd(i);

    // 跳过前导空白与 async/function 关键字
    while (i < limit && /\s/.test(code[i]!)) i += 1;
    if (code.startsWith('async', i) && !/\w/.test(code[i + 5] ?? '')) {
      i += 5;
      while (i < limit && /\s/.test(code[i]!)) i += 1;
    }
    let isFnDecl = false;
    if (code.startsWith('function', i) && !/\w/.test(code[i + 8] ?? '')) {
      isFnDecl = true;
      i += 8;
      while (i < limit && /[\s\w$]/.test(code[i]!)) i += 1;
    }

    // 跳过形参括号（含解构参数 `({ dt })`）或单标识符参数 `dt`
    if (code[i] === '(') {
      const closeParen = findBalanced(i, '(', ')');
      if (closeParen < 0 || closeParen >= limit) continue;
      i = closeParen + 1;
    } else if (!isFnDecl && /[\w$]/.test(code[i] ?? '')) {
      while (i < limit && /[\w$]/.test(code[i]!)) i += 1;
    } else {
      continue;
    }

    // 跳过可选返回类型注解与箭头 `=>`
    while (i < limit && /\s/.test(code[i]!)) i += 1;
    if (!isFnDecl) {
      // 传入已有函数（如 onTick: options.onTick）时，不能借用相邻回调的箭头。
      if (code[i] === ':') {
        while (i < limit && !code.startsWith('=>', i)) i += 1;
      }
      if (i >= limit || !code.startsWith('=>', i)) continue;
      i += 2;
      while (i < limit && /\s/.test(code[i]!)) i += 1;
    } else {
      while (i < limit && code[i] !== '{') i += 1;
    }

    // 函数体：花括号块或单表达式箭头体
    const bodyStart = i;
    let bodyEnd = limit;
    if (code[i] === '{') {
      const closeBrace = findBalanced(i, '{', '}');
      if (closeBrace < 0 || closeBrace >= limit) continue;
      bodyEnd = closeBrace + 1;
    } else if (isFnDecl) {
      continue;
    }

    const body = code.slice(bodyStart, bodyEnd);
    for (const inner of body.matchAll(/\.innerHTML\s*\+?=/g)) {
      const absIndex = bodyStart + (inner.index ?? 0);
      const line = lineNumberAt(source, absIndex);
      hits.push({ hook, line, text: linePreview(source, line) });
    }
  }
  return hits;
}
