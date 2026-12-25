// 生成英语朗读音频：public/assets/audio/voice/<声音>/<片段>.mp3。
// 片段名单来自 src/core/voice-catalog.mjs（游戏里会读到的全部英文：单词、物品、句子和拼句用的片段），
// 三套声音的配置在 scripts/voices.mjs；每段音频「实际怎么来的」记在生成账本 voice-ledger/<声音>.json（scripts/voice-ledger.mjs）。
// 做完会接着重建素材清单（scripts/gen-manifest.mjs）：清单只认账本核对过的片段。
//
// 用法和各项规则（安全增量、预演、按场景 / 功能、--force、--prune）见 scripts/voice-run.mjs 开头的说明，或者运行 npm run voice -- --help。
// 这个文件只负责「怎么合成」：把流程交来的片段用微软 Azure 官方语音接口或 Piper 合成出来，整理成游戏里用的格式。
//
// 这个脚本不会删东西，也不会因为「文件在」就认下一段音频（细则见 scripts/voice-run.mjs 和 scripts/voice-store.mjs）：
// - 每段音频只有三种情况要（重新）生成：没有文件、文本或生成参数改过了（过期）、文件和账本对不上（损坏）。
// - 新音频先在临时目录里合成、整理，由流程核对（时长、大小、SHA-256）后原子地替换目标；替换失败时原来的文件不动。
// - 中途断了，下一次运行先核对上次替换到一半的片段，已经做完的不会重做。
// - 目录里已经不在语音目录里的旧文件（孤儿）默认只报告；要删只能单独用 --prune。
//
// 需要：
//   - Node 20 以上；
//   - uv（命令 uvx）：临时运行 Piper，不装进系统、不改 PATH；主声音 maisie 走微软 Azure 官方语音接口，不需要它；
//   - ffmpeg、ffprobe 在 PATH 里；
//   - 能联网：微软的声音每次都要联网；Piper 的声音模型只在第一次运行时下载（约 114 MB，放到 .cache/，之后离线可用）；
//   - 主声音 maisie 要 Azure 语音接口的凭据（密钥、区域）：环境变量 AZURE_SPEECH_KEY / AZURE_SPEECH_REGION，或本机凭据文件
//     （见 scripts/azure-tts.mjs 开头）。没有凭据时直接报错，不改走别的接口：Edge 的免费朗读接口从 2026-12-13 到 16 起
//     不再提供 en-GB-MaisieNeural，请求不报错、静默换成 en-GB-HollieNeural。
//
// 显卡推理（2026-12-21 起）：Piper 本地合成只允许走显卡，禁止直接选 CPU 或自动回落到 CPU。
// 环境变量 PIPER_ONNX_PROVIDER 选后端：
//   auto（默认）  只走显卡：有算力 7.0 及以上的 N 卡先试 CUDA，再试 DirectML；显卡用尽/失败就终止并提示询问，
//                不生成 CPU 分片，绝不自动改用 CPU
//   dml          显卡，DirectML：支持 DirectX 12 的显卡都行（A 卡、N 卡、核显），不需要 CUDA
//   cuda         N 卡，算力 7.0 及以上（Turing / RTX 起）：走 CUDA；算力更低的老 N 卡（Maxwell、Pascal）
//                官方 onnxruntime 没有内核，用 dml。CUDA 和 cuDNN 的运行库随环境一起装在 .cache/ 里，不装进系统、不改 PATH
//   cpu          只有已向用户说明并得到此次明确同意、且同时设置一次性授权标识 PIPER_ONNX_ALLOW_CPU_ONCE=1 时才允许
//                （只对当次调用有效，不能只凭继承 PIPER_ONNX_PROVIDER=cpu；脚本不会替用户设置授权）
// auto 只在显卡后端之间依次尝试（CUDA → DirectML）；显卡后端没加载上、合成中途失败、环境没建好都算失败，用尽 GPU
// 即终止并提示询问用户，不生成 CPU 分片。显式写的 cpu / dml / cuda 不兜底；piper-batch.py 同样校验实际加载的 GPU
// provider，任何情况下都不允许整批静默回落到 CPU。
// Piper 自带依赖的是 CPU 版 onnxruntime，和显卡版不能装在同一个环境里，所以第一次用时会在
// .cache/piper-gpu-env/（dml，约 190 MB）或 .cache/piper-cuda-env/（cuda，约 1.8 GB）里单独建一个小环境
// （Piper + 对应的显卡版 onnxruntime），之后直接复用。合成固定单进程（显卡只有一张；经用户同意用 CPU 时也只开一个进程）。
// 实测（只计合成，不含 ffmpeg 后期）：Radeon RX 580 + Ryzen 7 1700X 上 dml 2.16 段/秒，4 个 CPU 进程 1.02 段/秒；
// Quadro K620 + i7-4790 上 dml 1.35 段/秒，4 个 CPU 进程 1.10 段/秒。CPU 和 DirectML 的输出一致（关掉随机噪声后逐样本比较，
// 最大相差 0.018% / 0.021%，两台机器各自实测）。哪块显卡能用哪个后端、各后端的实测见 docs/game/architecture/VOICE.md。
//
// 每段音频都做同样的处理：去掉开头结尾多余的安静、统一响度、转成 22.05 kHz 单声道 64 kbps 的 MP3（每段 10 KB 左右）。
//
// 测试用的两个环境变量（平时不用）：
//   DREAMTOWN_VOICE_HOME    游戏目录换成别的地方（临时副本）：内容 JSON、声包、账本、.cache 都从那里读写
//   DREAMTOWN_VOICE_ENGINE  换一个合成器模块（导出 makeVoice，约定见 scripts/voice-run.mjs）：不联网、不跑 TTS
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VOICES, ONNXRUNTIME_CUDA_VERSION, ONNXRUNTIME_DML_VERSION, PIPER_MODEL, PIPER_TTS_VERSION } from './voices.mjs';
import { azureCredentials, synthesizeAzure } from './azure-tts.mjs';
import { rerunWithEnvProxy } from './env-proxy.mjs';
import { runVoice } from './voice-run.mjs';

const HOME = process.env.DREAMTOWN_VOICE_HOME ? resolve(process.env.DREAMTOWN_VOICE_HOME) : fileURLToPath(new URL('../', import.meta.url));
/** 项目目录下的相对路径 → 本机路径（game-client/.cache/、game-client/voice-ledger/ 等都在这里） */
const pathOf = (relative) => join(HOME, relative);
const CACHE = pathOf('.cache/');
const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');

// ───────────────────── 工具 ─────────────────────

/** 把工具自己的报错里最关键的几行提炼出来 */
const detailOf = (command, code, stderr) => {
  const lines = (stderr ?? '').trim().split('\n').map((line) => line.replace(/^\[[^\]]*\]\s*/, '').trim()).filter(Boolean);
  const detail = (lines.filter((line) => /error|invalid|no such|not found|failed|用法|usage/i.test(line)).slice(-3).join(' | ')) || lines.slice(-2).join(' | ');
  return `${command} 没有运行成功（退出码 ${code}）${detail ? `：${detail}` : ''}`;
};

/** 异步运行一个命令行工具，收集输出；不成功时抛出带关键报错的 Error */
const runAsync = (command, args, options = {}) =>
  new Promise((resolve_, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => reject(error.code === 'ENOENT' ? new Error(`找不到 ${command}。这个脚本需要 uv（命令 uvx）和 ffmpeg / ffprobe，请先安装并确认它们在 PATH 里。`) : error));
    child.on('close', (code) => (code === 0 ? resolve_({ stdout, stderr }) : reject(new Error(detailOf(command, code, stderr)))));
    child.stdin.end(options.input ?? '');
  });

/** 固定并发地跑一批任务；每项的结果是 { ok, value } 或 { ok: false, error }，不会因为一项失败而中断 */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { ok: true, value: await worker(items[index], index) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

const download = async (url, target, expectedMd5) => {
  if (existsSync(target) && md5(readFileSync(target)) === expectedMd5) return;
  console.log(`  下载 ${url.split('/').pop()} …`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载失败：${url}（HTTP ${response.status}）`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = md5(bytes);
  if (digest !== expectedMd5) throw new Error(`下载的文件校验不对（${url}）：${digest}`);
  writeFileSync(target, bytes);
};

/** Piper 的声音模型：第一次运行时下载到 .cache/piper/，之后直接用 */
const piperModel = async () => {
  mkdirSync(`${CACHE}piper/`, { recursive: true });
  const model = `${CACHE}piper/${PIPER_MODEL.file}`;
  await download(PIPER_MODEL.configUrl, `${model}.json`, PIPER_MODEL.configMd5);
  await download(PIPER_MODEL.url, model, PIPER_MODEL.md5);
  return model;
};

// ───────────────────── 合成与后期 ─────────────────────

/** 用微软 Azure 官方语音接口合成，直接得到 mp3（scripts/azure-tts.mjs，凭据、重试、报错都在那里） */
const synthesizeAzureReliably = (credentials, voice, text, output) =>
  synthesizeAzure({ credentials, voice: voice.voice, rate: voice.rate, text, output });

/** 微软的在线语音连续失败这么多次，就当作接口整体不通，这一轮不再往下发请求 */
const OUTAGE_STREAK = 6;
/** 微软的在线语音每做完这么多段报一次进度 */
const AZURE_BATCH = 100;

/**
 * Piper 的推理后端，由环境变量 PIPER_ONNX_PROVIDER 选：
 *   auto（默认）  只走显卡：有算力 7.0 及以上的 N 卡先试 CUDA，再试 DirectML；用尽 GPU 即终止并提示询问，不回落 CPU
 *   dml / cuda   只用这个显卡后端，失败就整体失败（不悄悄换别的）
 *   cpu          只在已向用户说明并得到此次明确同意、且同时设置一次性授权标识 PIPER_ONNX_ALLOW_CPU_ONCE=1 时才允许
 * 写错了或缺 CPU 授权标识直接报错退出 2，不悄悄用别的后端跑。
 */
export const PIPER_PROVIDERS = ['auto', 'cpu', 'dml', 'cuda'];
/** 显式用 CPU 的额外一次性授权标识：只对当次调用有效，不能只凭继承 PIPER_ONNX_PROVIDER=cpu；脚本不会替用户设置 */
export const CPU_CONSENT_ENV = 'PIPER_ONNX_ALLOW_CPU_ONCE';
export const CPU_CONSENT_VALUE = '1';
/** Piper 合成固定单进程：显卡只有一张；CPU 经用户此次同意后同样单进程 */
export const PIPER_SYNTH_WORKERS = 1;

export const hasCpuConsent = (env = process.env) => (env[CPU_CONSENT_ENV] ?? '').trim() === CPU_CONSENT_VALUE;

/** 读 PIPER_ONNX_PROVIDER 并校验：auto / dml / cuda 走显卡；cpu 还必须带一次性授权标识 */
export function resolvePiperProvider(env = process.env) {
  const raw = env.PIPER_ONNX_PROVIDER;
  const provider = (raw ?? '').trim().toLowerCase() || 'auto';
  if (!PIPER_PROVIDERS.includes(provider)) {
    throw new Error(`PIPER_ONNX_PROVIDER 只能是 ${PIPER_PROVIDERS.join(' / ')}，现在是「${raw}」。`);
  }
  if (provider === 'cpu' && !hasCpuConsent(env)) {
    throw new Error(
      `PIPER_ONNX_PROVIDER=cpu 需要额外的一次性授权标识 ${CPU_CONSENT_ENV}=1（只对本次运行有效）。`
      + '仅当已向用户说明并得到此次明确同意后才能使用 CPU，不能只凭继承 PIPER_ONNX_PROVIDER=cpu 运行；脚本不会替用户设置授权。',
    );
  }
  return provider;
}

/**
 * 显卡后端各自的小环境（都在 .cache/ 下，已加进 .gitignore）：先正常装 Piper，再把 CPU 版 onnxruntime 换成对应的显卡版。
 * env 是项目目录下的相对路径；runtime 是要装的显卡版 onnxruntime；ready 是环境建好之后写的标记，版本变了就整个重建。
 */
const PIPER_GPU_BACKENDS = {
  dml: {
    env: '.cache/piper-gpu-env/',
    title: 'DirectML',
    runtime: `onnxruntime-directml==${ONNXRUNTIME_DML_VERSION}`,
    ready: `${PIPER_TTS_VERSION} / onnxruntime-directml ${ONNXRUNTIME_DML_VERSION}`,
  },
  cuda: {
    env: '.cache/piper-cuda-env/',
    title: 'CUDA',
    runtime: `onnxruntime-gpu[cuda,cudnn]==${ONNXRUNTIME_CUDA_VERSION}`,
    ready: `${PIPER_TTS_VERSION} / onnxruntime-gpu[cuda,cudnn] ${ONNXRUNTIME_CUDA_VERSION}`,
  },
};
const backendTitle = (backend) => PIPER_GPU_BACKENDS[backend]?.title ?? 'CPU';

/**
 * 有没有算力 7.0 及以上的 N 卡——只有这种卡官方 onnxruntime 才带 CUDA 内核（Maxwell、Pascal 的老 N 卡没有）。
 * 查不到（没装 N 卡驱动、驱动太旧不认识这个查询）就当作没有：不为了试 CUDA 先下载 1.8 GB。
 */
const cudaCapableNvidia = () => {
  const probe = spawnSync('nvidia-smi', ['--query-gpu=compute_cap', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  if (probe.status !== 0) return false;
  return probe.stdout.split('\n').map((line) => Number(line.trim())).some((capability) => capability >= 7);
};
/** auto 只列显卡后端（有够格的 N 卡先 CUDA，再 DirectML），永远不含 cpu；显式后端只用自己 */
export function piperBackendsFor(provider, cudaCapable = cudaCapableNvidia) {
  if (provider === 'auto') return [...(cudaCapable() ? ['cuda'] : []), 'dml'];
  return [provider];
}
/** 一次运行的后端计划：先校验配置，再按 auto / 显式得到后端列表（测试可注入算力探测） */
export function piperPlan(env = process.env, cudaCapable = cudaCapableNvidia) {
  const provider = resolvePiperProvider(env);
  return { provider, backends: piperBackendsFor(provider, cudaCapable) };
}
/** 子进程环境：显卡调用会清掉继承来的 CPU 授权标识；只有已验证授权、显式 cpu 时才带给 piper-batch.py */
export function piperInvocation(backend, baseEnv = process.env) {
  const env = { ...baseEnv, PIPER_ONNX_PROVIDER: backend };
  if (backend === 'cpu') {
    if (!hasCpuConsent(baseEnv)) {
      throw new Error(`CPU 推理需要额外的一次性授权标识 ${CPU_CONSENT_ENV}=1（只对本次运行有效）；不能只凭 PIPER_ONNX_PROVIDER=cpu 运行。`);
    }
    env[CPU_CONSENT_ENV] = CPU_CONSENT_VALUE;
  } else {
    delete env[CPU_CONSENT_ENV];
  }
  return env;
}

/**
 * 显卡推理的环境：Piper + 对应的显卡版 onnxruntime。Piper 依赖的是 CPU 版，两者不能装在一起，
 * 所以单独建一个环境：先正常装 Piper，再把 onnxruntime 换成显卡版。第一次用时要联网下载，之后复用；
 * 版本变了或者上次没建完，整个重建。
 */
const piperGpuEnv = async (backend) => {
  const spec = PIPER_GPU_BACKENDS[backend];
  const dir = pathOf(spec.env);
  const readyFile = `${dir}ready`;
  const python = `${dir}${process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'}`;
  if (existsSync(readyFile) && readFileSync(readyFile, 'utf8').trim() === spec.ready) return python;
  const download = backend === 'cuda' ? '，连同 CUDA / cuDNN 运行库，要下载约 1.8 GB' : '';
  console.log(`  第一次用显卡推理：在 ${spec.env} 里建环境（Piper + ${spec.title} 版 onnxruntime${download}）……`);
  rmSync(dir, { recursive: true, force: true });
  await runAsync('uv', ['venv', dir]);
  await runAsync('uv', ['pip', 'install', '--python', python, `piper-tts==${PIPER_TTS_VERSION}`]);
  await runAsync('uv', ['pip', 'uninstall', '--python', python, 'onnxruntime']);
  await runAsync('uv', ['pip', 'install', '--python', python, spec.runtime]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(readyFile, `${spec.ready}\n`, 'utf8');
  return python;
};

/** 用 Piper 在本机合成：一次加载模型，把一批片段写成 wav（scripts/piper-batch.py）。后端由参数指定，并原样告诉子进程 */
const synthesizePiper = async (voice, entries, shard, model, rawDir, workDir, backend, python) => {
  const jobsFile = join(workDir, `${voice.id}-jobs-${backend}-${shard}.json`);
  writeFileSync(jobsFile, JSON.stringify(entries.map((entry) => ({ id: entry.id, text: entry.speak ?? entry.text }))), 'utf8');
  const args = [fileURLToPath(new URL('./piper-batch.py', import.meta.url)), model, String(voice.lengthScale), jobsFile, rawDir];
  const env = piperInvocation(backend, process.env);
  if (backend === 'cpu') return runAsync('uvx', ['--from', `piper-tts==${PIPER_TTS_VERSION}`, 'python', ...args], { env });
  return runAsync(python, args, { env });
};

/**
 * 把合成出来的音频整理成游戏里用的样子：去掉开头结尾多余的安静、（需要时）调高音调、统一响度、转成 22.05 kHz 单声道 MP3。
 * 响度按平均值对齐到 -18 dB，同时保证最响的地方不超过 -1.5 dB，这样三套声音听起来一样大小。
 */
const polish = async (voice, raw, output) => {
  const trimmed = `${output}.trim.wav`;
  const filters = [
    // 各留一点点安静（开头 0.05 秒、结尾 0.15 秒），听起来不突兀
    'silenceremove=start_periods=1:start_duration=0:start_threshold=-45dB:start_silence=0.05',
    'areverse',
    'silenceremove=start_periods=1:start_duration=0:start_threshold=-45dB:start_silence=0.15',
    'areverse',
    ...(voice.pitch && voice.pitch !== 1 ? [`rubberband=pitch=${voice.pitch}:formant=shifted`] : []),
  ];
  const first = await runAsync('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', raw, '-af', `${filters.join(',')},volumedetect`, '-ar', '22050', '-ac', '1', trimmed]);
  const mean = Number(/mean_volume:\s*(-?[\d.]+) dB/.exec(first.stderr)?.[1] ?? -18);
  const max = Number(/max_volume:\s*(-?[\d.]+) dB/.exec(first.stderr)?.[1] ?? 0);
  const gain = Math.min(-18 - mean, -1.5 - max);
  await runAsync('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', trimmed, '-af', `volume=${gain.toFixed(1)}dB`, '-codec:a', 'libmp3lame', '-b:a', '64k', output]);
  rmSync(trimmed, { force: true });
};

const durationOf = async (file) => Number((await runAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])).stdout.trim());

/**
 * 合成出来的 wav 是不是完整的。Python 的 wave 模块先写一个 data 长度为 0 的文件头，关闭文件时才补上真实长度；
 * 进程中途被杀会留下「有文件、但 data 长度还是 0」或者「长度比文件本身长」的半截文件。这种文件不算这个后端做出来的，
 * 留给下一个显卡后端重做（会被整个覆盖），免得后期处理时才报错。
 */
const wavIsComplete = (file) => {
  try {
    const bytes = readFileSync(file);
    if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') return false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const id = bytes.toString('latin1', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      if (id === 'data') return size > 0 && offset + 8 + size <= bytes.length;
      offset += 8 + size + (size % 2);
    }
    return false;
  } catch {
    return false;
  }
};

/** 显卡用尽或显式后端没做全时给用户看的提示：绝不自动改用 CPU，必须先询问并得到此次明确同意 */
const gpuExhaustedError = (provider, remaining, reason) => new Error(
  provider === 'auto'
    ? `GPU 推理已用尽，还有 ${remaining} 段没有生成${reason ? `（${reason}）` : ''}。不会自动改用 CPU，也不生成 CPU 分片；如确需使用 CPU，请先向用户说明并得到此次明确同意，再由用户设置 PIPER_ONNX_PROVIDER=cpu 与 ${CPU_CONSENT_ENV}=1 重新运行。`
    : `${backendTitle(provider)} 没有写出完整的 wav（还有 ${remaining} 段），不会改用其他后端或 CPU。`,
);

/**
 * 按后端列表依次合成：只把「已经写出完整 wav」的片段算作这个后端做出来的，剩下的交给下一个显卡后端重做。
 * 永远不在这里加入 CPU；auto 的 backends 只含 CUDA / DirectML。
 */
export async function synthesizeAcrossBackends({ backends, entries, synthesize, isComplete, titleOf = backendTitle, log = () => {} }) {
  const tally = {};
  let pending = entries;
  let lastError = null;
  for (const [index, backend] of backends.entries()) {
    if (!pending.length) break;
    let error = null;
    try {
      await synthesize(backend, pending);
    } catch (failure) {
      error = failure;
    }
    const done = pending.filter((entry) => isComplete(entry));
    const rest = pending.filter((entry) => !done.includes(entry));
    tally[backend] = done.length;
    if (rest.length) {
      lastError = error;
      const reason = error ? String(error.message ?? error).split('\n')[0].slice(0, 240) : '';
      const next = backends[index + 1];
      log(`  ${titleOf(backend)} 没做出 ${rest.length} 段${reason ? `（${reason}）` : ''}${next ? `，改用 ${titleOf(next)}` : ''}。`);
    }
    pending = rest;
  }
  return { tally, pending, lastError };
}

/**
 * 跑完一次 Piper 合成：auto 只会在显卡后端之间重试，显卡用尽即终止并提示询问（已完成的显卡片段先交付），
 * 绝不生成 CPU 分片；显式后端（dml / cuda / 经授权的 cpu）只用自己，失败就整体失败。
 */
export async function runPiperAttempts({ provider, backends, entries, synthesize, isComplete, onFinished, titleOf = backendTitle, log = () => {} }) {
  const { tally, pending, lastError } = await synthesizeAcrossBackends({ backends, entries, synthesize, isComplete, titleOf, log });
  if (pending.length) {
    if (provider !== 'auto') {
      if (lastError) throw lastError;
      throw gpuExhaustedError(provider, pending.length, '');
    }
    if (onFinished) {
      const finished = entries.filter((entry) => !pending.includes(entry));
      if (finished.length) await onFinished(finished);
    }
    const reason = lastError ? String(lastError.message ?? lastError).split('\n')[0].slice(0, 240) : '';
    throw gpuExhaustedError(provider, pending.length, reason);
  }
  log(`  Piper 推理：${backends.filter((backend) => tally[backend]).map((backend) => `${backendTitle(backend)} ${tally[backend]} 段`).join('，')}`);
  return { tally };
}

// ───────────────────── 合成器：流程（voice-run.mjs）交来一批片段，这里做好后一段一段交回去 ─────────────────────

/** 真正的合成器（约定见 scripts/voice-run.mjs 的文件头） */
async function makeVoice({ voice, entries, workDir, jobs, out, log = console.log }) {
  const rawDir = join(workDir, `${voice.id}-raw`);
  const finalDir = join(workDir, `${voice.id}-final`);
  rmSync(rawDir, { recursive: true, force: true });
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(finalDir, { recursive: true });
  /** 后期处理一段合成好的音频，交给流程去核对、入库。做坏了的文件不留（账本只认核对过的）。返回这段有没有做成 */
  const finish = async (entry, rawFile) => {
    const file = join(finalDir, `${entry.id}.mp3`);
    try {
      await polish(voice, rawFile, file);
      out({ entry, file, duration: Math.round((await durationOf(file)) * 1000) / 1000 });
      return true;
    } catch (error) {
      rmSync(file, { force: true });
      out({ entry, error });
      return false;
    } finally {
      rmSync(rawFile, { force: true });
    }
  };
  if (voice.engine === 'azure') {
    // Azure 官方接口实测并发 3 路连做 54 段没有报错（2026-12-20，eastasia），限流（HTTP 429）时 azure-tts.mjs 会按
    // Retry-After 退避重试。每路合成完一段就接着做后期；没有凭据在这里直接报错，不改走别的接口。单段失败由 azure-tts.mjs
    // 隔一会儿重试，几次都不行只算这一段失败；连续失败说明接口整体不通，停下来报告，其余留给下一次。
    const credentials = azureCredentials();
    const workers = Math.max(1, Math.min(3, jobs));
    let made = 0;
    let streak = 0;
    let outage = '';
    let nextIndex = 0;
    const work = async () => {
      for (;;) {
        if (outage) return;
        const index = nextIndex++;
        if (index >= entries.length) return;
        const entry = entries[index];
        const rawFile = join(rawDir, `${entry.id}.mp3`);
        try {
          await synthesizeAzureReliably(credentials, voice, entry.speak ?? entry.text, rawFile);
        } catch (error) {
          streak += 1;
          if (streak >= OUTAGE_STREAK) outage = String(error.message).split('\n')[0];
          log(`  失败 ${entry.id}（${entry.text}）：${String(error.message).split('\n')[0]}`);
          continue;
        }
        streak = 0;
        // finish 不会抛（做坏了交给流程记为失败）
        if (await finish(entry, rawFile)) made += 1;
        if ((index + 1) % AZURE_BATCH === 0) log(`  ${voice.id}：${index + 1} / ${entries.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(workers, entries.length) }, work));
    if (outage) log(`  合成中断：${outage}。已经做完的保留，其余的下一次运行接着做。`);
    rmSync(rawDir, { recursive: true, force: true });
    return made;
  }
  let model;
  try {
    model = await piperModel();
  } catch (error) {
    // Piper 这一步整体失败（模型没下载好、工具不在 PATH）：交给流程报告，已有的文件不动
    throw new Error(String(error.message).split('\n')[0]);
  }
  const rawFileOf = (entry) => join(rawDir, `${entry.id}.wav`);
  /** 后期处理一批已合成的音频并交回流程；返回做成的段数 */
  const finishEntries = async (list) => {
    const results = await pool(list, jobs, async (entry) => finish(entry, rawFileOf(entry)));
    return results.filter((result) => result.ok && result.value).length;
  };
  /**
   * 把一批片段交给某个后端合成。合成固定单进程（PIPER_SYNTH_WORKERS = 1）：显卡只有一个，多个进程会互相抢；
   * 经用户同意显式用 CPU 时也只开一个进程。后端环境在这里准备（第一次用时建；CPU 用 uvx），失败直接抛错，不换 CPU。
   */
  const synthesizeAll = async (backend, list) => {
    const python = backend === 'cpu' ? null : await piperGpuEnv(backend);
    for (let shard = 0; shard < PIPER_SYNTH_WORKERS; shard++) {
      const size = Math.ceil(list.length / PIPER_SYNTH_WORKERS);
      const part = list.slice(shard * size, (shard + 1) * size);
      if (part.length) await synthesizePiper(voice, part, shard, model, rawDir, workDir, backend, python);
    }
  };
  // auto 只在 CUDA / DirectML 之间重试；用尽 GPU 即终止并提示询问，不生成 CPU 分片。
  // 显式 dml / cuda / 经一次性授权的 cpu 只用自己，失败就整体失败。
  const provider = resolvePiperProvider(process.env);
  const backends = piperBackendsFor(provider);
  await runPiperAttempts({
    provider,
    backends,
    entries,
    synthesize: synthesizeAll,
    isComplete: (entry) => wavIsComplete(rawFileOf(entry)),
    onFinished: async (finished) => { await finishEntries(finished); },
    log,
  });
  const made = await finishEntries(entries);
  rmSync(rawDir, { recursive: true, force: true });
  return made;
}

// ───────────────────── 入口 ─────────────────────

const modulePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
const isMain = invokedPath !== '' && (process.platform === 'win32' ? invokedPath.toLowerCase() === modulePath.toLowerCase() : invokedPath === modulePath);

async function main() {
  // 本机如果是通过代理上网，Node 的 fetch 默认不走代理：带着代理支持把自己重新运行一次（scripts/env-proxy.mjs）。预演不联网，不用
  const rerun = rerunWithEnvProxy(process.argv.slice(2), { offline: process.argv.includes('--dry-run'), retry: 'DREAMTOWN_VOICE_PROXY_RETRY' });
  if (rerun !== false) process.exit(rerun);
  // 配置错误（含无一次性授权标识的显式 CPU）在读写任何文件、联网或合成之前就退出 2
  try {
    resolvePiperProvider(process.env);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const engine = process.env.DREAMTOWN_VOICE_ENGINE
    ? (await import(pathToFileURL(resolve(process.env.DREAMTOWN_VOICE_ENGINE)).href)).makeVoice
    : makeVoice;
  const exitCode = await runVoice({
    argv: process.argv.slice(2),
    paths: {
      cacheDir: CACHE,
      ledgerDir: pathOf('voice-ledger/'),
      voiceRoot: pathOf('public/assets/audio/voice/'),
      contentDir: pathOf('public/content/'),
      gameDir: HOME,
    },
    engine: { makeVoice: engine },
    voices: VOICES,
    /** 素材清单跟着账本走。npm 会把 `npm run voice -- xxx` 的参数接在整条命令的最后，所以清单那一步单独起一个进程 */
    rebuildManifest: () => spawnSync(process.execPath, [fileURLToPath(new URL('./gen-manifest.mjs', import.meta.url))], { stdio: 'inherit', cwd: HOME }).status ?? 1,
  });
  process.exitCode = exitCode;
}

if (isMain) await main();
