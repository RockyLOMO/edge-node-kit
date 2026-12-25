/**
 * 生成流程的演练（scripts/voice-run.mjs + scripts/voice-store.mjs + scripts/voice-ledger.mjs）：
 * 在临时目录里放一份只有内容 JSON 的「游戏目录」，用假的合成器（tests/fixtures/voice/fake-engine.mjs）跑真正的 gen-voice.mjs 命令行。
 * 不联网、不跑 TTS，也不碰真实的声包。真实声包和账本、清单的核对在 voiceLedger.test.ts。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createCatalog } from '../../../src/core/voice/voice-catalog.mjs';
// @ts-expect-error 脚本没有类型声明
import * as genVoice from '../../../scripts/gen-voice.mjs';
// @ts-expect-error 脚本没有类型声明
import { parseLedger } from '../../../scripts/voice-ledger.mjs';
// @ts-expect-error 脚本没有类型声明
import { runVoice } from '../../../scripts/voice-run.mjs';
import { VOICES, voiceSignature } from '../../../scripts/voices.mjs';

const MINUTE = 60_000;
/**
 * 这组用例每条都要起好几次 node 进程，跑真正的 gen-voice.mjs 命令行。测试机上（2026-12-09 实测）原来默认的 5 秒上限
 * 20 条里有 8 条超时，单独跑也一样。慢的不是起进程（一次 70 毫秒），而是每次生成之后重建素材清单：清单脚本为目录里
 * 根本没有的两万多段声音各探一次磁盘，在测试机的临时目录下一次要 12 秒（scripts/voice-ledger.mjs 已改成先读目录再查表，
 * 现在这一步不到 0.1 秒，一次生成 0.4–0.6 秒）。即便如此整个文件还是放宽到 1 分钟，原来显式写了 20 / 30 / 60 秒的
 * 按 3 倍放宽，给慢机器留余量（2026-12-09 用户同意）。
 */
vi.setConfig({ testTimeout: MINUTE });

const GAME = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(GAME, 'scripts', 'gen-voice.mjs');
const ENGINE = join(GAME, 'tests', 'fixtures', 'voice', 'fake-engine.mjs');
/** 假合成器拿它当成品（真实声包里一段 5.9 KB 的音频，只读） */
const TEMPLATE = join(GAME, 'public', 'assets', 'audio', 'voice', 'maisie', 'ok.mp3');
const CONTENT = ['items', 'skills', 'recipes', 'npcs', 'economy', 'scenes', 'quests'];
/** 精品店的两句固定文案（Try On / Preview）：范围小，拿来演练各种情况 */
const SHOP_UI = ['--scene', 'shop', '--feature', 'ui'];
const WALL_CLOCK = ['--scene', 'home', '--feature', 'wall-clock'];
type Ledger = { clips: Record<string, (string | number)[]>; generations: Record<string, { engine: string }> };
const temp: string[] = [];

afterAll(() => {
  for (const root of temp) rmSync(root, { recursive: true, force: true });
});

/** 一份干净的「游戏目录」：只有 public/content 里的 7 个 JSON，没有音频、没有账本 */
function home() {
  const root = mkdtempSync(join(tmpdir(), 'dreamtown-voice-'));
  temp.push(root);
  mkdirSync(join(root, 'public', 'content'), { recursive: true });
  for (const name of CONTENT) copyFileSync(join(GAME, 'public', 'content', `${name}.json`), join(root, 'public', 'content', `${name}.json`));
  return root;
}
function env(root: string, extra: Record<string, string> = {}) {
  // DREAMTOWN_VOICE_PROXY_RETRY：本机配了代理时脚本会带着代理支持重新运行一次，这里不需要
  // 清掉从当前环境继承的后端和 CPU 授权标识，每条用例只用自己显式传入的值
  return {
    ...process.env,
    DREAMTOWN_VOICE_HOME: root,
    DREAMTOWN_VOICE_ENGINE: ENGINE,
    FAKE_ENGINE_MP3: TEMPLATE,
    DREAMTOWN_VOICE_PROXY_RETRY: '1',
    PIPER_ONNX_PROVIDER: '',
    PIPER_ONNX_ALLOW_CPU_ONCE: '',
    ...extra,
  };
}
type Output = { status: number | null; stdout: string; stderr: string };
const node = (script: string, root: string, args: string[], extra: Record<string, string> = {}): Output =>
  spawnSync(process.execPath, [join(GAME, 'scripts', script), ...args], { encoding: 'utf8', cwd: GAME, env: env(root, extra) });
const run = (root: string, args: string[], extra: Record<string, string> = {}) => node('gen-voice.mjs', root, args, extra);
const rebuildManifest = (root: string) => node('gen-manifest.mjs', root, []);
const check = (root: string, args: string[] = []) => node('check-voice.mjs', root, args);
const text = (result: Output) => `${result.stdout}\n${result.stderr}`;

const voiceDir = (root: string) => join(root, 'public', 'assets', 'audio', 'voice', 'maisie');
const clips = (root: string, voice = 'maisie'): string[] => {
  const dir = join(root, 'public', 'assets', 'audio', 'voice', voice);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.mp3')).sort() : [];
};
const ledgerFile = (root: string) => join(root, 'voice-ledger', 'maisie.json');
const ledgerOf = (root: string) => parseLedger(readFileSync(ledgerFile(root), 'utf8')) as Ledger;
const writeLedger = (root: string, ledger: unknown) => writeFileSync(ledgerFile(root), JSON.stringify(ledger));
const listed = (root: string) =>
  (JSON.parse(readFileSync(join(root, 'public', 'assets', 'manifest.json'), 'utf8')).assets as { assetId: string }[])
    .map((asset) => asset.assetId).filter((assetId) => assetId.startsWith('voice.')).map((assetId) => assetId.slice('voice.maisie.'.length)).sort();
/** 目录下全部文件和它们的大小、修改时间：核对「没有写任何文件」 */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[path.slice(root.length)] = `${statSync(path).size}:${statSync(path).mtimeMs}`;
    }
  };
  walk(root);
  return out;
}
const readContent = (root: string, name: string) => JSON.parse(readFileSync(join(root, 'public', 'content', `${name}.json`), 'utf8'));
const rawOf = (root: string) => ({ items: readContent(root, 'items'), skills: readContent(root, 'skills'), recipes: readContent(root, 'recipes'), npcs: readContent(root, 'npcs'), economy: readContent(root, 'economy'), scenes: readContent(root, 'scenes'), quests: readContent(root, 'quests') });
const scopeSize = (root: string, filter: { scene: string; feature?: string }) => createCatalog(rawOf(root)).scope(filter).clips.length;

describe('生成流程：参数', () => {
  it('voice:check 只检查指定的 Maisie，严格模式要求第二批齐全，未知声音报错', () => {
    const root = home();
    mkdirSync(join(root, 'public', 'assets'));
    writeFileSync(join(root, 'public', 'assets', 'manifest.json'), '{"assets":[]}');
    const selected = ['--voice', 'maisie'];
    const report = check(root, [...selected, '--tier', '2', '--strict', '--json']);
    expect(report.status).toBe(1);
    expect(JSON.parse(report.stdout).voices).toMatchObject([{ voice: 'maisie', enforced: true }]);
    const speech = check(root, [...selected, '--speech', 'movement-gait-walk-1']);
    expect(speech.stdout).toContain('maisie');
    expect(speech.stdout).not.toContain('cori');
    expect(check(root, ['--voice', 'no-such-voice']).status).toBe(2);
  });

  it('参数用错了就退出码 2，什么都不做；--help 退出码 0', () => {
    const root = home();
    const before = snapshot(root);
    for (const args of [['--force'], ['--feature', 'ui'], ['--scene', 'no-such-scene'], ['--scene', 'home', '--feature', 'no-such-feature'], ['--prune', '--force'], ['--tier', '3'], ['no-such-voice'], ['--limit', '0'], ['--scene'], ['--ids'], ['--ids', join(root, 'no-such-list.txt')]]) {
      const result = run(root, args);
      expect(result.status, args.join(' ')).toBe(2);
    }
    expect(snapshot(root)).toEqual(before);
    expect(run(root, ['--help']).status).toBe(0);
    expect(run(root, ['--help']).stdout).toContain('--ids');
  });

  it('--ids 用错了就退出码 2，什么都不做：清单是空的、只有注释，里面有语音目录里没有的片段，或者和 --scene / --feature / --tier / --prune 一起用', () => {
    const root = home();
    const list = (name: string, text: string) => {
      const file = join(root, name);
      writeFileSync(file, text);
      return file;
    };
    const empty = list('empty.txt', '\n# 只有注释\n\n');
    const unknownList = list('unknown.txt', 'preview\nno-such-clip\n');
    const two = list('two.txt', 'preview\ntry-on\n');
    // 清单本身先写好，之后这些运行不能改写目录里的任何文件
    const before = snapshot(root);
    expect(run(root, ['--ids', empty]).status).toBe(2);
    const unknown = run(root, ['--ids', unknownList, '--dry-run']);
    expect(unknown.status).toBe(2);
    expect(text(unknown)).toContain('no-such-clip');
    for (const extra of [['--scene', 'home'], ['--scene', 'home', '--feature', 'wall-clock'], ['--tier', '1'], ['--prune']]) {
      const result = run(root, ['--ids', two, ...extra]);
      expect(result.status, extra.join(' ')).toBe(2);
      expect(text(result), extra.join(' ')).toContain('--ids 是一份片段清单，不和 --scene / --feature / --tier / --prune 一起用');
    }
    expect(snapshot(root)).toEqual(before);
  });

  it('PIPER_ONNX_PROVIDER 写错了：退出码 2 并说明能填什么，什么都不做；能填的是 auto（默认）/ cpu / dml / cuda，不分大小写（cpu 另需一次性授权标识）', () => {
    const root = home();
    const before = snapshot(root);
    for (const value of ['cudaa', 'gpu', 'directml', 'none']) {
      const result = run(root, [...SHOP_UI], { PIPER_ONNX_PROVIDER: value });
      expect(result.status, value).toBe(2);
      expect(text(result)).toContain('PIPER_ONNX_PROVIDER 只能是 auto / cpu / dml / cuda');
    }
    // 显式 cpu 只凭 PIPER_ONNX_PROVIDER=cpu（哪怕是从上层环境继承的）会被拦截，不写任何文件
    const blockedCpu = run(root, [...SHOP_UI], { PIPER_ONNX_PROVIDER: 'cpu' });
    expect(blockedCpu.status).toBe(2);
    expect(text(blockedCpu)).toContain('PIPER_ONNX_ALLOW_CPU_ONCE=1');
    expect(text(blockedCpu)).toContain('用户');
    expect(snapshot(root)).toEqual(before);
    expect(clips(root)).toEqual([]);
    // 假的合成器不碰显卡环境，这里只看这几个值能通过检查（不设也是 auto）；cpu 另见带一次性授权标识的用例
    for (const value of ['auto', 'dml', 'cuda', ' CUDA ', '']) {
      expect(run(root, [...SHOP_UI], { PIPER_ONNX_PROVIDER: value }).status, value).toBe(0);
    }
  }, 3 * MINUTE);

  it('显式 cpu 必须有额外的一次性授权标识；--dry-run 即使带授权也不合成、不写任何文件', () => {
    const root = home();
    const before = snapshot(root);
    const missingAllowCases: Record<string, string>[] = [
      { PIPER_ONNX_PROVIDER: 'cpu' },
      { PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: '' },
      { PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: '0' },
      { PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: 'true' },
      { PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: 'yes' },
    ];
    for (const extra of missingAllowCases) {
      const result = run(root, SHOP_UI, extra);
      expect(result.status, JSON.stringify(extra)).toBe(2);
      expect(text(result)).toContain('PIPER_ONNX_ALLOW_CPU_ONCE=1');
      expect(snapshot(root)).toEqual(before);
    }
    // 预演不合成：没有授权标识仍然拒绝；带一次性授权标识则只读预演，不生成也不建缓存目录
    const dryRunCases: Record<string, string>[] = [
      { PIPER_ONNX_PROVIDER: 'cpu' },
      { PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: '1' },
    ];
    for (const extra of dryRunCases) {
      const result = run(root, [...SHOP_UI, '--dry-run'], extra);
      if (extra.PIPER_ONNX_ALLOW_CPU_ONCE) {
        expect(result.status, text(result)).toBe(0);
        expect(text(result)).toContain('预演');
      } else {
        expect(result.status).toBe(2);
        expect(text(result)).toContain('PIPER_ONNX_ALLOW_CPU_ONCE=1');
      }
      expect(snapshot(root)).toEqual(before);
      expect(existsSync(join(root, '.cache'))).toBe(false);
    }
    // 得到此次明确同意、带上一次性授权标识后才放行（默认仍为单进程）
    const ok = run(root, SHOP_UI, { PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: '1' });
    expect(ok.status, text(ok)).toBe(0);
    expect(clips(root)).toEqual(['preview.mp3', 'try-on.mp3']);
  }, 2 * MINUTE);

  it('--dry-run 在 auto 和显式显卡后端下同样只读：不建显卡环境、不合成、不写文件', () => {
    const root = home();
    const before = snapshot(root);
    for (const value of ['auto', 'dml', 'cuda']) {
      const result = run(root, [...SHOP_UI, '--dry-run'], { PIPER_ONNX_PROVIDER: value });
      expect(result.status, text(result)).toBe(0);
      expect(text(result)).toContain('没有写任何文件');
      expect(snapshot(root)).toEqual(before);
      expect(existsSync(join(root, '.cache'))).toBe(false);
    }
  });

  it('旧声音可以预演，但不能不加 --force 就生成', () => {
    const root = home();
    expect(run(root, ['cori', '--dry-run']).status).toBe(0);
    expect(run(root, ['cori', ...SHOP_UI]).status).toBe(2);
    expect(run(root, ['cori', ...SHOP_UI, '--force']).status).toBe(0);
    expect(clips(root, 'cori')).toEqual(['preview.mp3', 'try-on.mp3']);
  });

  it('两个内容抢同一个片段 id：生成之前就停下、列出两边，什么都不写（以前会把已有片段改名）', () => {
    const root = home();
    // 把词表里的 strawberry 改成 strawberries：词的片段 id 还是 strawberry（用词的 id），顶料 strawberry 按文本生成的 id 也是它
    const skills = readContent(root, 'skills');
    skills.words.find((word: { id: string }) => word.id === 'strawberry').en = 'strawberries';
    writeFileSync(join(root, 'public', 'content', 'skills.json'), JSON.stringify(skills));
    const before = snapshot(root);
    const result = run(root, ['--dry-run']);
    expect(result.status).toBe(2);
    expect(text(result)).toContain('语音目录建不起来，什么都没有生成');
    expect(text(result)).toContain('两个不同的内容要用同一个片段 id：strawberry');
    expect(text(result)).toContain('"strawberries"（sentence / word；common-word-strawberry）');
    expect(text(result)).toContain('"strawberry"（common/ingredient）');
    expect(snapshot(root)).toEqual(before);
    const manifest = rebuildManifest(root);
    expect(manifest.status).toBe(2);
    expect(text(manifest)).toContain('两个不同的内容要用同一个片段 id');
    expect(snapshot(root)).toEqual(before);
  });
});

describe('Piper 推理后端：只走显卡，CPU 需一次性授权', () => {
  it('auto 默认只列 CUDA / DirectML，不包含 CPU；没有 CUDA 算力时保留 RX 580 的 DirectML 路径', () => {
    expect(genVoice.piperPlan({}, () => true)).toEqual({ provider: 'auto', backends: ['cuda', 'dml'] });
    expect(genVoice.piperPlan({}, () => false)).toEqual({ provider: 'auto', backends: ['dml'] });
    expect(genVoice.piperPlan({ PIPER_ONNX_PROVIDER: 'auto' }, () => false).backends).not.toContain('cpu');
    // 显式 dml / cuda：只用这个后端，不去探测 CUDA 算力
    expect(genVoice.piperPlan({ PIPER_ONNX_PROVIDER: 'dml' }, () => { throw new Error('不应探测 CUDA'); })).toEqual({ provider: 'dml', backends: ['dml'] });
    expect(genVoice.piperPlan({ PIPER_ONNX_PROVIDER: 'cuda' }, () => false)).toEqual({ provider: 'cuda', backends: ['cuda'] });
  });

  it('显式 cpu 必须同时有 PIPER_ONNX_ALLOW_CPU_ONCE=1；授权标识不会把 auto 或显卡改成 CPU', () => {
    expect(() => genVoice.piperPlan({ PIPER_ONNX_PROVIDER: 'cpu' }, () => true)).toThrow(/PIPER_ONNX_ALLOW_CPU_ONCE=1/);
    expect(() => genVoice.piperPlan({ PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: 'yes' }, () => true)).toThrow(/PIPER_ONNX_ALLOW_CPU_ONCE=1/);
    expect(genVoice.resolvePiperProvider({ PIPER_ONNX_PROVIDER: ' CPU ', PIPER_ONNX_ALLOW_CPU_ONCE: '1' })).toBe('cpu');
    expect(genVoice.piperPlan({ PIPER_ONNX_PROVIDER: 'cpu', PIPER_ONNX_ALLOW_CPU_ONCE: '1' }, () => true)).toEqual({ provider: 'cpu', backends: ['cpu'] });
    expect(genVoice.piperPlan({ PIPER_ONNX_ALLOW_CPU_ONCE: '1' }, () => false)).toEqual({ provider: 'auto', backends: ['dml'] });
    expect(genVoice.resolvePiperProvider({ PIPER_ONNX_PROVIDER: 'dml', PIPER_ONNX_ALLOW_CPU_ONCE: '1' })).toBe('dml');
    expect(() => genVoice.resolvePiperProvider({ PIPER_ONNX_PROVIDER: 'gpu' })).toThrow('PIPER_ONNX_PROVIDER 只能是 auto / cpu / dml / cuda');
  });

  it('Piper 合成固定单进程；子进程环境只在获授权的 cpu 调用里带一次性授权标识，显卡调用会清掉它', () => {
    expect(genVoice.PIPER_SYNTH_WORKERS).toBe(1);
    const gpuEnv = genVoice.piperInvocation('dml', { PATH: 'x', PIPER_ONNX_ALLOW_CPU_ONCE: '1' });
    expect(gpuEnv.PIPER_ONNX_PROVIDER).toBe('dml');
    expect(gpuEnv.PIPER_ONNX_ALLOW_CPU_ONCE).toBeUndefined();
    expect(() => genVoice.piperInvocation('cpu', { PATH: 'x' })).toThrow(/PIPER_ONNX_ALLOW_CPU_ONCE=1/);
    const cpuEnv = genVoice.piperInvocation('cpu', { PATH: 'x', PIPER_ONNX_ALLOW_CPU_ONCE: '1' });
    expect(cpuEnv.PIPER_ONNX_PROVIDER).toBe('cpu');
    expect(cpuEnv.PIPER_ONNX_ALLOW_CPU_ONCE).toBe('1');
  });

  it('auto：CUDA 失败后只用 DirectML；GPU 全部用尽就终止并提示询问，绝不调用 CPU，已完成的显卡片段照常交付', async () => {
    const entries = [{ id: 'preview' }, { id: 'try-on' }];
    const calls: [string, string[]][] = [];
    const finished: string[][] = [];
    const logs: string[] = [];
    const done = new Set<string>();
    const failed = genVoice.runPiperAttempts({
      provider: 'auto',
      backends: ['cuda', 'dml'],
      entries,
      synthesize: async (backend: string, list: { id: string }[]) => {
        calls.push([backend, list.map((entry) => entry.id)]);
        if (backend === 'cuda') {
          done.add('preview');
          throw new Error('CUDA 没加载上');
        }
        throw new Error('DirectML 也失败');
      },
      isComplete: (entry: { id: string }) => done.has(entry.id),
      onFinished: async (list: { id: string }[]) => { finished.push(list.map((entry) => entry.id)); },
      log: (line: string) => logs.push(line),
    });
    await expect(failed).rejects.toThrow(/GPU 推理已用尽[\s\S]*不会自动改用 CPU[\s\S]*PIPER_ONNX_ALLOW_CPU_ONCE=1/);
    expect(calls).toEqual([['cuda', ['preview', 'try-on']], ['dml', ['try-on']]]);
    expect(calls.some(([backend]) => backend === 'cpu')).toBe(false);
    expect(finished).toEqual([['preview']]);
    expect(logs.join('\n')).toContain('改用 DirectML');
  });

  it('auto：CUDA 失败后只由 DirectML 做完就成功，推理汇总只列显卡；显式显卡失败不换后端也不走 CPU', async () => {
    const entries = [{ id: 'preview' }, { id: 'try-on' }];
    const calls: string[] = [];
    const logs: string[] = [];
    const done = new Set<string>();
    const result = await genVoice.runPiperAttempts({
      provider: 'auto',
      backends: ['cuda', 'dml'],
      entries,
      synthesize: async (backend: string) => {
        calls.push(backend);
        if (backend === 'cuda') throw new Error('CUDA 不支持这块卡');
        for (const entry of entries) done.add(entry.id);
      },
      isComplete: (entry: { id: string }) => done.has(entry.id),
      log: (line: string) => logs.push(line),
    });
    expect(result.tally).toEqual({ cuda: 0, dml: 2 });
    expect(calls).toEqual(['cuda', 'dml']);
    expect(logs.join('\n')).toContain('Piper 推理：DirectML 2 段');
    expect(logs.join('\n')).not.toContain('CPU');
    expect(result.tally).not.toHaveProperty('cpu');

    const explicitCalls: string[] = [];
    const explicitFinished: string[][] = [];
    await expect(genVoice.runPiperAttempts({
      provider: 'dml',
      backends: ['dml'],
      entries,
      synthesize: async (backend: string) => {
        explicitCalls.push(backend);
        throw new Error('DirectML 没有加载上');
      },
      isComplete: () => false,
      onFinished: async (list: { id: string }[]) => { explicitFinished.push(list.map((entry) => entry.id)); },
      log: () => {},
    })).rejects.toThrow('DirectML 没有加载上');
    expect(explicitCalls).toEqual(['dml']);
    expect(explicitFinished).toEqual([]);
    expect(explicitCalls).not.toContain('cpu');
  });

  it('显式 cpu 带一次性授权时只以单后端 cpu 运行', async () => {
    const entries = [{ id: 'preview' }];
    const calls: string[] = [];
    const logs: string[] = [];
    const result = await genVoice.runPiperAttempts({
      provider: 'cpu',
      backends: ['cpu'],
      entries,
      synthesize: async (backend: string) => { calls.push(backend); },
      isComplete: () => true,
      log: (line: string) => logs.push(line),
    });
    expect(result.tally).toEqual({ cpu: 1 });
    expect(calls).toEqual(['cpu']);
    expect(logs.join('\n')).toContain('Piper 推理：CPU 1 段');
  });

  it('piper-batch.py 直调同样拦截：未设后端不默认 CPU，显式 CPU 需要一次性授权标识，并校验实际 GPU provider', () => {
    const source = readFileSync(join(GAME, 'scripts', 'piper-batch.py'), 'utf8');
    expect(source).toContain('PIPER_ONNX_ALLOW_CPU_ONCE');
    expect(source).not.toContain('or "cpu"');
    expect(source).toContain('get_available_providers');
    expect(source).toContain('get_providers()');
    expect(source).toContain('disable_fallback');
    expect(source).not.toContain('去掉它（用 CPU）');
    // CPUExecutionProvider 只留给 GPU 不支持的图形/形状等 host 算子，主后端必须是显卡
    expect(source).toContain('CPUExecutionProvider');
  });
});

describe('生成流程：预演只读', () => {
  it('--dry-run 列出全部状态，不写任何文件（没有锁、没有日志、没有账本、没有临时目录）', () => {
    const root = home();
    const before = snapshot(root);
    const result = run(root, ['--dry-run']);
    expect(result.status).toBe(0);
    const size = createCatalog(rawOf(root)).scope({}).clips.length;
    expect(size).toBeGreaterThanOrEqual(7677);
    expect(text(result)).toContain(`新增 ${size}`);
    expect(text(result)).toContain(`要生成 ${size} 段`);
    expect(text(result)).toContain('没有写任何文件');
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(root, '.cache'))).toBe(false);
    expect(existsSync(join(root, 'voice-ledger'))).toBe(false);
  });

  it('按场景 + 功能取范围：范围就是这一处功能用到的物理片段（共用的只算一次）', () => {
    const root = home();
    const scoped = run(root, [...WALL_CLOCK, '--dry-run']);
    expect(scoped.status).toBe(0);
    expect(text(scoped)).toContain(`本次范围：${scopeSize(root, { scene: 'home', feature: 'wall-clock' })} 段（home / wall-clock）`);
    const scene = run(root, ['--scene', 'salon', '--dry-run']);
    const salon = createCatalog(rawOf(root)).scope({ scene: 'salon' });
    expect(text(scene)).toContain(`本次范围：${salon.clips.length} 段（salon）`);
    // 同一个片段被几句语音共用时，范围里只算一份
    const everything = createCatalog(rawOf(root)).scope({});
    expect(new Set(everything.clips).size).toBe(everything.clips.length);
    expect(everything.clips.length).toBeLessThan(everything.speechIds.length);
    expect(everything.clips.length).toBeGreaterThanOrEqual(7677);
    expect(everything.speechIds.length).toBeGreaterThan(6800);
  });
});

describe('生成流程：安全增量', () => {
  it('默认命令只补缺的：做完的记进账本、进清单；再做一次是 no-op（文件、账本都不变）', () => {
    const root = home();
    const first = run(root, SHOP_UI);
    expect(first.status, text(first)).toBe(0);
    expect(clips(root)).toEqual(['preview.mp3', 'try-on.mp3']);
    const ledger = ledgerOf(root);
    expect(Object.keys(ledger.clips).sort()).toEqual(['preview', 'try-on']);
    for (const [clipId, record] of Object.entries(ledger.clips)) {
      const file = readFileSync(join(voiceDir(root), `${clipId}.mp3`));
      expect(record.slice(0, 4), clipId).toEqual(['generated', expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/), file.length]);
    }
    expect(Object.values(ledger.generations)[0].engine).toBe('azure');
    expect(listed(root)).toEqual(['preview', 'try-on']);
    const before = snapshot(root);
    const again = run(root, SHOP_UI);
    expect(again.status, text(again)).toBe(0);
    expect(text(again)).toContain('保留 2');
    expect(text(again)).toContain('没有要生成的');
    expect(snapshot(root)).toEqual(before);
    // --only-missing 是兼容旧入口的写法，和默认一样
    expect(run(root, [...SHOP_UI, '--only-missing']).status).toBe(0);
    expect(snapshot(root)).toEqual(before);
  }, MINUTE);

  it('一次要生成的超过 50 段、又没加 --yes：不往下做；--limit 只做前几段；--yes 才做全', () => {
    const root = home();
    const refused = run(root, WALL_CLOCK);
    expect(refused.status).toBe(1);
    expect(text(refused)).toContain('超过 50 段');
    expect(clips(root)).toEqual([]);
    const limited = run(root, [...WALL_CLOCK, '--limit', '3']);
    expect(limited.status, text(limited)).toBe(0);
    expect(clips(root)).toHaveLength(3);
    const full = run(root, [...WALL_CLOCK, '--yes']);
    expect(full.status, text(full)).toBe(0);
    expect(clips(root)).toHaveLength(720);
    expect(Object.keys(ledgerOf(root).clips)).toHaveLength(720);
    expect(listed(root)).toHaveLength(720);
  }, 3 * MINUTE);

  it('--force 只重做指定范围里的片段（范围外的文件不动），重做后字节确实换了', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    expect(run(root, ['--scene', 'album', '--feature', 'ui']).status).toBe(0);
    const albumBefore = readFileSync(join(voiceDir(root), 'collected.mp3'));
    const shopBefore = readFileSync(join(voiceDir(root), 'try-on.mp3'));
    const forced = run(root, [...SHOP_UI, '--force']);
    expect(forced.status, text(forced)).toBe(0);
    expect(text(forced)).toContain('新做 2 段');
    expect(readFileSync(join(voiceDir(root), 'try-on.mp3')).equals(shopBefore)).toBe(false);
    expect(readFileSync(join(voiceDir(root), 'collected.mp3')).equals(albumBefore)).toBe(true);
  }, 2 * MINUTE);

  it('--ids <清单>：范围就是清单里的片段（每行一个 id，空行和 # 注释不算，重复的只算一次）。--force 只重做清单里的，清单外的原样保留', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    expect(run(root, ['--scene', 'album', '--feature', 'ui']).status).toBe(0);
    // 重做之前每一段的内容；清单外的片段要和它们逐字节相同
    const before = new Map(clips(root).map((name) => [name, readFileSync(join(voiceDir(root), name))]));
    expect([...before.keys()]).toContain('collected.mp3');
    expect([...before.keys()]).toContain('preview.mp3');
    const keepRecord = ledgerOf(root).clips['try-on'];
    const list = join(root, 'redo.txt');
    // 2026-12-16 起在 Edge 上做出来的片段其实已经是 Hollie：只把这一批列进清单，按当前这一代（Azure）重做
    writeFileSync(list, '# 这两段要换回原来的声音\r\ncollected\r\n\r\npreview\r\ncollected\r\n');
    const preview = run(root, ['--ids', list, '--force', '--dry-run']);
    expect(preview.status, text(preview)).toBe(0);
    expect(text(preview)).toContain('本次范围：2 段（清单 ');
    expect(text(preview)).toContain('要生成 2 段');
    const forced = run(root, ['--ids', list, '--force']);
    expect(forced.status, text(forced)).toBe(0);
    expect(text(forced)).toContain('新做 2 段');
    // 没有多出也没有少了文件；换了字节的只有清单里的两段
    const after = clips(root);
    expect(after).toEqual([...before.keys()]);
    expect(after.filter((name) => !readFileSync(join(voiceDir(root), name)).equals(before.get(name)!))).toEqual(['collected.mp3', 'preview.mp3']);
    // 重做的两段记的是当前这一代签名；清单外的片段连账本记录都没动
    const ledger = ledgerOf(root);
    const current = voiceSignature(VOICES.find((voice) => voice.id === 'maisie')!);
    for (const clipId of ['collected', 'preview']) {
      expect(ledger.clips[clipId][0], clipId).toBe('generated');
      expect(ledger.clips[clipId][6], clipId).toBe(current);
    }
    expect(ledger.clips['try-on']).toEqual(keepRecord);
    expect(listed(root)).toEqual(after.map((name) => name.slice(0, -4)));
    // 临时目录里只做了这两处功能的片段；按这两处核对文件、账本、清单（不要求整套 10,201 段齐全）
    expect(check(root, ['--voice', 'maisie', '--scene', 'shop', '--feature', 'ui']).status).toBe(0);
    expect(check(root, ['--voice', 'maisie', '--scene', 'album', '--feature', 'ui']).status).toBe(0);
  }, 2 * MINUTE);

  it('--ids 清单里要生成的超过 50 段、又没加 --yes：和别的范围一样不往下做；不带 --force 时只补清单里缺的，已有的不动', () => {
    const root = home();
    const ids = createCatalog(rawOf(root)).scope({ scene: 'home', feature: 'wall-clock' }).clips;
    const list = join(root, 'wall-clock.txt');
    writeFileSync(list, ids.join('\n'));
    const refused = run(root, ['--ids', list]);
    expect(refused.status).toBe(1);
    expect(text(refused)).toContain('超过 50 段');
    expect(clips(root)).toEqual([]);
    writeFileSync(list, ids.slice(0, 3).join('\n'));
    const made = run(root, ['--ids', list]);
    expect(made.status, text(made)).toBe(0);
    expect(text(made)).toContain('新做 3 段');
    expect(clips(root)).toHaveLength(3);
    const again = run(root, ['--ids', list]);
    expect(again.status, text(again)).toBe(0);
    expect(text(again)).toContain('保留 3');
    expect(text(again)).toContain('没有要生成的');
    expect(clips(root)).toHaveLength(3);
  }, 2 * MINUTE);

  it('孤儿文件（目录里有、语音目录里没有）默认只报告、不删；--prune --dry-run 和不带 --yes 的 --prune 也不删', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    const orphan = join(voiceDir(root), 'zz-old-clip.mp3');
    writeFileSync(orphan, readFileSync(TEMPLATE));
    const incremental = run(root, SHOP_UI);
    expect(incremental.status).toBe(0);
    expect(text(incremental)).toContain('孤儿 1');
    expect(existsSync(orphan)).toBe(true);
    const plan = run(root, ['--prune', '--dry-run']);
    expect(plan.status, text(plan)).toBe(0);
    expect(text(plan)).toContain('zz-old-clip.mp3：不在语音目录里，也没有生成记录；没入库的本地文件，不清理');
    expect(text(plan)).toContain('预演，没有删除任何文件');
    const unconfirmed = run(root, ['--prune']);
    expect(text(unconfirmed)).toContain('没有删除任何文件');
    expect(existsSync(orphan)).toBe(true);
    expect(clips(root)).toHaveLength(3);
  });

  it('合成器做不了的那一段算失败（退出码 1），其余照做；那一段原有的音频和账本记录不动', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    // 把 preview 的记录改成「过期」，再让合成器做不了它：旧的 preview.mp3 必须原样保留
    const ledger = ledgerOf(root);
    ledger.clips.preview[1] = '0'.repeat(64);
    writeLedger(root, ledger);
    const previewBefore = readFileSync(join(voiceDir(root), 'preview.mp3'));
    const failed = run(root, [...SHOP_UI, '--force'], { FAKE_ENGINE_FAIL: 'preview' });
    expect(failed.status).toBe(1);
    expect(text(failed)).toContain('失败 preview');
    expect(text(failed)).toContain('新做 1 段');
    expect(readFileSync(join(voiceDir(root), 'preview.mp3')).equals(previewBefore)).toBe(true);
    expect(ledgerOf(root).clips.preview[1]).toBe('0'.repeat(64));
  });

  it('成品太短算做坏了：不替换、不记账', () => {
    const root = home();
    const short = run(root, SHOP_UI, { FAKE_ENGINE_SHORT: '1' });
    expect(short.status).toBe(1);
    expect(text(short)).toContain('太短');
    expect(clips(root)).toEqual([]);
    expect(existsSync(ledgerFile(root))).toBe(false);
  });
});

describe('生成流程：文本、文件、参数变了之后', () => {
  it('改了词表里的英文：那一段过期。单独重建清单不会把旧音频标成新版本；voice:check 报过期；再生成才补上', () => {
    const root = home();
    expect(run(root, ['--scene', 'common', '--feature', 'word', '--yes']).status).toBe(0);
    const original = readFileSync(join(voiceDir(root), 'eye.mp3'));
    expect(listed(root)).toContain('eye');
    // 改内容 JSON 里这个词的英文（片段 id 还是词的 id eye，没变；文本变了）
    const skills = readContent(root, 'skills');
    skills.words.find((word: { id: string }) => word.id === 'eye').en = 'my eye';
    writeFileSync(join(root, 'public', 'content', 'skills.json'), JSON.stringify(skills));
    expect(rebuildManifest(root).status).toBe(0);
    expect(listed(root)).not.toContain('eye');
    expect(readFileSync(join(voiceDir(root), 'eye.mp3')).equals(original)).toBe(true);
    const report = check(root, ['--scene', 'common', '--feature', 'word']);
    expect(report.status).toBe(1);
    expect(text(report)).toContain('过期 1');
    expect(text(report)).toContain('主声音有 1 段不是 ready');
    expect(text(run(root, ['--scene', 'common', '--feature', 'word', '--dry-run']))).toContain('过期 1');
    const fixed = run(root, ['--scene', 'common', '--feature', 'word']);
    expect(fixed.status, text(fixed)).toBe(0);
    expect(text(fixed)).toContain('新做 1 段');
    expect(listed(root)).toContain('eye');
    expect(readFileSync(join(voiceDir(root), 'eye.mp3')).equals(original)).toBe(false);
    expect(check(root, ['--scene', 'common', '--feature', 'word']).status).toBe(0);
  }, 3 * MINUTE);

  it('生成参数变了（账本里的签名对不上）：整套过期；不加 --yes 不会自动重做', () => {
    const root = home();
    expect(run(root, [...WALL_CLOCK, '--yes']).status).toBe(0);
    const ledger = ledgerOf(root);
    for (const record of Object.values(ledger.clips)) record[6] = '00000000';
    writeLedger(root, ledger);
    expect(rebuildManifest(root).status).toBe(0);
    const before = snapshot(root);
    const preview = run(root, [...WALL_CLOCK, '--dry-run']);
    expect(text(preview)).toContain('过期 720');
    expect(text(preview)).toContain('要生成 720 段');
    const refused = run(root, WALL_CLOCK);
    expect(refused.status).toBe(1);
    expect(text(refused)).toContain('超过 50 段');
    expect(snapshot(root)).toEqual(before);
  }, 3 * MINUTE);

  it('文件被改过（和账本的 SHA-256 对不上）：损坏，重做；没有账本记录的文件：未验证，原样保留、不认领', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    appendFileSync(join(voiceDir(root), 'preview.mp3'), Buffer.from([1]));
    const ledger = ledgerOf(root);
    delete ledger.clips['try-on'];
    writeLedger(root, ledger);
    const unverified = readFileSync(join(voiceDir(root), 'try-on.mp3'));
    const report = check(root, SHOP_UI);
    expect(report.status).toBe(1);
    expect(text(report)).toContain('损坏 1');
    expect(text(report)).toContain('未验证 1');
    expect(rebuildManifest(root).status).toBe(0);
    expect(listed(root)).toEqual([]);
    const repaired = run(root, SHOP_UI);
    expect(repaired.status, text(repaired)).toBe(0);
    expect(text(repaired)).toContain('新做 1 段');
    expect(text(repaired)).toContain('未验证 1 段');
    expect(readFileSync(join(voiceDir(root), 'try-on.mp3')).equals(unverified)).toBe(true);
    expect(ledgerOf(root).clips['try-on']).toBeUndefined();
    expect(listed(root)).toEqual(['preview']);
  });
});

describe('生成流程：账本缺失、损坏', () => {
  it('有音频、账本没了：拒绝继续（先恢复账本）；--new-ledger --force 才整套重做', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    rmSync(ledgerFile(root));
    const before = snapshot(root);
    const refused = run(root, SHOP_UI);
    expect(refused.status).toBe(1);
    expect(text(refused)).toContain('生成账本 voice-ledger/maisie.json 不存在。声音 maisie 有 2 个音频文件在账本里没有记录，没法证明它们是怎么来的');
    expect(text(refused)).toContain('没有处理任何声音');
    expect(text(refused)).not.toContain('at ');
    expect(snapshot(root)).toEqual(before);
    const forced = run(root, [...SHOP_UI, '--new-ledger', '--force']);
    expect(forced.status, text(forced)).toBe(0);
    expect(text(forced)).toContain('旧账本作废，2 个已有文件按「未验证」处理');
    expect(Object.values(ledgerOf(root).clips).map((record) => record[0])).toEqual(['generated', 'generated']);
  });

  it('账本坏了：拒绝继续，什么都不改', () => {
    const root = home();
    expect(run(root, SHOP_UI).status).toBe(0);
    writeFileSync(ledgerFile(root), '{ "schemaVersion": 1, "clips": {');
    const before = snapshot(root);
    const refused = run(root, SHOP_UI);
    expect(refused.status).toBe(1);
    expect(text(refused)).toContain('不是合法的 JSON');
    expect(snapshot(root)).toEqual(before);
    expect(text(run(root, [...SHOP_UI, '--dry-run']))).toContain('不是合法的 JSON');
  });
});

describe('生成流程：中断与并行', () => {
  it('替换了文件、还没写账本就断了：下一次先补记账本，做完的不重做（顺带接管上次留下的锁）', () => {
    const root = home();
    const crashed = run(root, SHOP_UI, { FAKE_ENGINE_EXIT_AFTER: '1' });
    expect(crashed.status).toBe(9);
    expect(clips(root)).toEqual(['preview.mp3']);
    expect(existsSync(ledgerFile(root))).toBe(false);
    expect(readdirSync(join(root, '.cache', 'voice-locks'))).toEqual(['maisie.lock']);
    const resumed = run(root, SHOP_UI);
    expect(resumed.status, text(resumed)).toBe(0);
    expect(text(resumed)).toContain('上次中断时有 1 段替换到一半，已核对：补记账本 1 段，保持原样 0 段');
    expect(text(resumed)).toContain('新做 1 段');
    expect(clips(root)).toEqual(['preview.mp3', 'try-on.mp3']);
    expect(Object.keys(ledgerOf(root).clips).sort()).toEqual(['preview', 'try-on']);
    expect(readdirSync(join(root, '.cache', 'voice-locks'))).toEqual([]);
  });

  it('同一套声音同时只能有一个生成进程；持有者已经退出的锁会被接管', async () => {
    const root = home();
    const slow = spawn(process.execPath, [SCRIPT, ...SHOP_UI], { cwd: GAME, env: env(root, { FAKE_ENGINE_SLOW_MS: '700' }) });
    const finished = new Promise<number | null>((resolve) => slow.on('close', resolve));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = run(root, SHOP_UI);
    expect(second.status).toBe(1);
    expect(text(second)).toContain('另一个生成进程正在处理声音 maisie');
    expect(text(second)).toContain('不处理');
    expect(await finished).toBe(0);
    expect(clips(root)).toEqual(['preview.mp3', 'try-on.mp3']);
    // 上次崩溃留下的锁：记着的进程早就不在了
    mkdirSync(join(root, '.cache', 'voice-locks'), { recursive: true });
    writeFileSync(join(root, '.cache', 'voice-locks', 'maisie.lock'), JSON.stringify({ pid: 2147483646, at: '2026-12-06T00:00:00.000Z' }));
    const takeover = run(root, ['--scene', 'album', '--feature', 'ui']);
    expect(takeover.status, text(takeover)).toBe(0);
  }, 2 * MINUTE);
});

/** 进程内跑流程：不经过命令行，直接注入合成器和「git 里有记录」的判定（命令行里它查 git ls-files） */
async function runInline(root: string, argv: string[], tracked: (clipId: string) => boolean) {
  const log: string[] = [];
  const code = await runVoice({
    argv,
    paths: {
      cacheDir: join(root, '.cache'),
      ledgerDir: join(root, 'voice-ledger'),
      voiceRoot: join(root, 'public', 'assets', 'audio', 'voice'),
      contentDir: join(root, 'public', 'content'),
      gameDir: root,
    },
    engine: {
      makeVoice: async ({ entries, out, workDir }: { entries: { id: string }[]; out: (result: unknown) => void; workDir: string }) => {
        mkdirSync(workDir, { recursive: true });
        for (const entry of entries) {
          const file = join(workDir, `${entry.id}.mp3`);
          writeFileSync(file, readFileSync(TEMPLATE));
          out({ entry, file, duration: 0.5 });
        }
        return entries.length;
      },
    },
    voices: VOICES.filter((voice) => voice.id === 'maisie'),
    rebuildManifest: () => 0,
    tracked: (_voiceId: string, clipId: string) => tracked(clipId),
    log: (line: string) => log.push(line),
  });
  return { code, log: log.join('\n') };
}

describe('生成流程：清理（进程内演练真正删除的那一步）', () => {
  it('--prune --yes 只删 git 里有记录的孤儿，连同它的账本记录；没入库的本地文件和正式片段都不动', async () => {
    const root = home();
    expect((await runInline(root, SHOP_UI, () => false)).code).toBe(0);
    const trackedOrphan = join(voiceDir(root), 'zz-tracked.mp3');
    const localOrphan = join(voiceDir(root), 'zz-local.mp3');
    writeFileSync(trackedOrphan, readFileSync(TEMPLATE));
    writeFileSync(localOrphan, readFileSync(TEMPLATE));
    // 这个孤儿以前在语音目录里、有过账本记录（目录后来删掉了这一条）
    const ledger = ledgerOf(root);
    const stray = readFileSync(trackedOrphan);
    ledger.clips['zz-tracked'] = ['generated', '0'.repeat(64), createHash('sha256').update(stray).digest('hex'), stray.length, 0.5, '00000000', '32465a49'];
    writeLedger(root, ledger);
    const isTracked = (clipId: string) => clipId === 'zz-tracked';
    const plan = await runInline(root, ['--prune', '--dry-run'], isTracked);
    expect(plan.code).toBe(0);
    expect(plan.log).toContain('zz-tracked.mp3：语音目录里已经没有这个片段（账本来源 generated）；git 里有记录');
    expect(plan.log).toContain('可删 1 个，没入库的本地文件 1 个不动；预演，没有删除任何文件');
    expect(existsSync(trackedOrphan)).toBe(true);
    const confirmed = await runInline(root, ['--prune', '--yes'], isTracked);
    expect(confirmed.code, confirmed.log).toBe(0);
    expect(confirmed.log).toContain('已删除 1 个');
    expect(existsSync(trackedOrphan)).toBe(false);
    expect(existsSync(localOrphan)).toBe(true);
    expect(ledgerOf(root).clips['zz-tracked']).toBeUndefined();
    expect(Object.keys(ledgerOf(root).clips).sort()).toEqual(['preview', 'try-on']);
    expect(clips(root)).toEqual(['preview.mp3', 'try-on.mp3', 'zz-local.mp3']);
  }, 2 * MINUTE);
});
