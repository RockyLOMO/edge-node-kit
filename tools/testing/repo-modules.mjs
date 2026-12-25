/**
 * 按候选工作区根目录解析「选测范围声明」模块（registry.mjs / quarantine.json）与动态视觉契约模块
 * （selection.mjs / review-store.mjs / merge-captures.mjs）。
 *
 * 71 号把「调度运行时」与「受测候选工作树」分开：调度器代码可来自受控运行时目录，但候选仓库的范围映射、
 * 隔离清单与动态视觉清单契约必须由候选工作树自己的文件决定。自测夹具仓库若没有这些文件，回退到本工具链自带版本。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as builtinRegistry from './registry.mjs';

const cache = new Map();

async function importCached(file) {
  const key = resolve(file);
  const mtimeMs = statSync(key).mtimeMs;
  const hit = cache.get(key);
  if (hit && hit.mtimeMs === mtimeMs) return hit.value;
  const value = await import(pathToFileURL(key).href);
  cache.set(key, { mtimeMs, value });
  return value;
}

export async function loadRegistryForRoot(root) {
  const local = root ? join(root, 'tools', 'testing', 'registry.mjs') : null;
  if (local && existsSync(local)) return importCached(local);
  return builtinRegistry;
}

const quarantineCache = new Map();
export function quarantineForRoot(root) {
  const file = root ? join(root, 'tools', 'testing', 'quarantine.json') : null;
  if (!file || !existsSync(file)) return builtinRegistry.quarantine;
  const mtimeMs = statSync(file).mtimeMs;
  const hit = quarantineCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.value;
  const value = JSON.parse(readFileSync(file, 'utf8'));
  quarantineCache.set(file, { mtimeMs, value });
  return value;
}

const moduleUrl = (rel) => new URL(rel, import.meta.url);

export async function dvSelectionForRoot(root) {
  const local = root ? join(root, 'game-client', 'tests', 'dynamic-visual', 'selection.mjs') : null;
  if (local && existsSync(local)) return importCached(local);
  try {
    return await import(moduleUrl('../../game-client/tests/dynamic-visual/selection.mjs').href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  }
}

export async function dvMergeForRoot(root) {
  const local = root ? join(root, 'game-client', 'tests', 'dynamic-visual', 'report', 'merge-captures.mjs') : null;
  if (local && existsSync(local)) return importCached(local);
  try {
    return await import(moduleUrl('../../game-client/tests/dynamic-visual/report/merge-captures.mjs').href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  }
}

export async function dvStoreForRoot(root) {
  const local = root ? join(root, 'game-client', 'tests', 'dynamic-visual', 'report', 'review-store.mjs') : null;
  if (local && existsSync(local)) return importCached(local);
  try {
    return await import(moduleUrl('../../game-client/tests/dynamic-visual/report/review-store.mjs').href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/** createRequire 优先绑定候选工程目录（用于 es-module-lexer 等依赖解析），夹具缺失时回退工具链所在工程。 */
export function createProjectRequire(root, project = '.') {
  const candidates = [
    root ? join(root, project, 'package.json') : null,
    new URL(`../../${project}/package.json`, import.meta.url),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const path = candidate instanceof URL ? candidate : candidate;
      if (path instanceof URL || existsSync(String(path))) return createRequire(path);
    } catch { /* try next */ }
  }
  return createRequire(import.meta.url);
}
