import type { Content } from '../../core/content';
import type { LoadTask, ResourceLoader } from './preload';

export function clipVersion(entry: { hash?: string; gen?: string; version: string }): string {
  return `${entry.hash ?? ''}${entry.gen ?? ''}${entry.version}`;
}

type Index = {
  files: LoadTask[];
  optional: LoadTask[];
  voices: Map<string, [LoadTask[], LoadTask[]]>;
  packs: Map<string, LoadTask[]>;
};
const manifests = new WeakMap<Content['manifest'], Index>();
const fingerprints = new WeakMap<readonly LoadTask[], string>();

function indexOf(content: Content): Index {
  const cached = manifests.get(content.manifest);
  if (cached) return cached;
  const index: Index = { files: [], optional: [], voices: new Map(), packs: new Map() };
  for (const asset of content.manifest.assets) {
    if (asset.status !== 'ready' || !asset.path) continue;
    if (asset.type === 'audio' && asset.voice) {
      let tiers = index.voices.get(asset.voice);
      if (!tiers) index.voices.set(asset.voice, tiers = [[], []]);
      tiers[asset.tier === 2 ? 1 : 0].push({
        path: asset.path, bytes: asset.bytes ?? 0, version: clipVersion(asset), kind: 'voice',
      });
    } else if (asset.type === 'image') {
      const optional = asset.kind === 'entry-showcase' || asset.assetId.startsWith('entry.showcase.');
      (optional ? index.optional : index.files).push({ path: asset.path, bytes: 0, version: asset.version, kind: 'file' });
    }
  }
  manifests.set(content.manifest, index);
  return index;
}

/** Index the immutable manifest once. Keep file order and tier order identical to the download queue. */
export function packTasks(content: Content, voiceId: string, opts?: { tierOnly?: 1 | 2 }): LoadTask[] {
  const index = indexOf(content);
  const tiers = index.voices.get(voiceId);
  if (!tiers) return index.files;
  const key = voiceId + ':' + (opts?.tierOnly ?? 0);
  const cached = index.packs.get(key);
  if (cached) return cached;
  const tasks = opts?.tierOnly ? index.files.concat(tiers[opts.tierOnly - 1]) : index.files.concat(...tiers);
  Object.freeze(tasks);
  index.packs.set(key, tasks);
  return tasks;
}

/** 清理旧缓存时要保留的键：所有可用声音包的音频、其他必需文件，以及已缓存的合法入口宣传图。只清本游戏缓存里不在这里的键 */
export function keepKeys(content: Content, loader: ResourceLoader): Set<string> {
  const keep = new Set<string>();
  const index = indexOf(content);
  const add = (task: LoadTask) => keep.add(loader.keyOf(task.path, task.version));
  index.files.forEach(add);
  index.optional.forEach(add);
  for (const voice of content.voices()) {
    for (const tier of index.voices.get(voice.id) ?? []) tier.forEach(add);
  }
  return keep;
}

/**
 * 一版清单的指纹（43 号 H03）：全部「路径 + 版本」排序后滚动哈希。清单内容不变指纹就不变，
 * 整包闸门据此判断「这一版上次是不是已经整包装好过」，不需要另外读 versions.json。
 */
export function packFingerprint(tasks: readonly LoadTask[]): string {
  const cached = fingerprints.get(tasks);
  if (cached) return cached;
  const keys = tasks.map((task) => `${task.path}|${task.version}`).sort();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const key of keys) {
    for (let i = 0; i < key.length; i++) {
      const code = key.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = (Math.imul(h2, 31) + code) >>> 0;
    }
  }
  const fingerprint = `${keys.length}:${h1.toString(16)}${h2.toString(16)}`;
  if (Object.isFrozen(tasks)) fingerprints.set(tasks, fingerprint);
  return fingerprint;
}
