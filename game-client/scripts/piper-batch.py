"""Piper 批量合成：一次加载模型，把任务清单里的每段英文写成一个 wav。

用法：python scripts/piper-batch.py <model.onnx> <length_scale> <jobs.json> <out_dir>
jobs.json：[{"id": "apple", "text": "apple"}, ...]；输出 <out_dir>/<id>.wav。
由 scripts/gen-voice.mjs 通过 `uvx --from piper-tts==<版本> python` 或显卡环境里的 python 调用。

推理后端由环境变量 PIPER_ONNX_PROVIDER 选：
  auto（默认，未设置也是它）：只走显卡：有算力 7.0 及以上的 CUDA 优先，其次 DirectML；没有可用显卡就报错，不回落 CPU
  dml：只走 DirectML（显卡，不需要 CUDA）
  cuda：只走 N 卡的 CUDA（算力 7.0 及以上）
  cpu：只有同时设置一次性授权标识 PIPER_ONNX_ALLOW_CPU_ONCE=1（已向用户说明并得到此次明确同意，只对本次调用有效）
       才允许；不能只凭 PIPER_ONNX_PROVIDER=cpu 运行
任何后端加载失败、显卡不可用或合成出错都直接失败，禁止自动或静默改用 CPU（onnxruntime 原本会悄悄退回 CPU）。
gen-voice.mjs 每次都会显式传一个后端；直接运行本脚本也走同样的拦截，无参数时只打印用法并返回 2。
后端不影响输出：关掉随机噪声后逐样本比较，CPU 和 DirectML 最大相差 0.018%（2026-12-06 实测，RX 580）、0.021%
（2026-12-07 实测，Quadro K620）。CUDA 还没有在受支持的 N 卡上实测过。
"""
import json
import os
import shutil
import subprocess
import sys
import wave
from pathlib import Path

CPU_CONSENT_ENV = "PIPER_ONNX_ALLOW_CPU_ONCE"
CPU_CONSENT_VALUE = "1"
PIPER_PROVIDERS = ("auto", "cpu", "dml", "cuda")
GPU_PROVIDER_NAMES = {
    "dml": "DmlExecutionProvider",
    "cuda": "CUDAExecutionProvider",
}
CPU_CONSENT_MESSAGE = (
    f"PIPER_ONNX_PROVIDER=cpu 需要额外的一次性授权标识 {CPU_CONSENT_ENV}=1（只对本次运行有效）。"
    "仅当已向用户说明并得到此次明确同意后才能使用 CPU；不能只凭继承 PIPER_ONNX_PROVIDER=cpu 运行，"
    "脚本不会替用户设置授权。"
)
CPU_CONSENT_HINT = (
    "不会自动改用 CPU；如确需使用 CPU，请先向用户说明并得到此次明确同意，"
    f"再一次性设置 PIPER_ONNX_PROVIDER=cpu 与 {CPU_CONSENT_ENV}=1 重新运行。"
)
# CUDA 后端在没有它内核的 N 卡上报的错（算力低于 7.0），翻译成能照着做的说明。2026-12-07 在 Quadro K620 上见到的原话：
# "CUDA error cudaErrorNoKernelImageForDevice:no kernel image is available for execution on the device"
# （原话留在说明里：onnxruntime 自己同时往 stderr 打一行 UTF-16 的日志，gen-voice.mjs 靠 "error" 这个词挑出本行）
NO_KERNEL_IMAGE = (
    "CUDA 后端跑不了这块 N 卡（CUDA error cudaErrorNoKernelImageForDevice: no kernel image is available for execution on the device）："
    "onnxruntime-gpu 只带算力 7.0 及以上的内核（Volta、Turing / RTX 起），Maxwell、Pascal 的老 N 卡没有。"
    "请改用 PIPER_ONNX_PROVIDER=dml（DirectML，N 卡也能用）。"
)


def cpu_consented() -> bool:
    """显式 CPU 额外需要的一次性授权标识；只认当次环境里的 1，脚本不会替用户设置。"""
    return os.environ.get(CPU_CONSENT_ENV, "").strip() == CPU_CONSENT_VALUE


def provider_name() -> str:
    """环境变量 PIPER_ONNX_PROVIDER 的值：未设默认 auto（只走显卡）；cpu 必须带一次性授权标识。写错或没有授权直接报错。"""
    raw = os.environ.get("PIPER_ONNX_PROVIDER", "")
    name = raw.strip().lower() or "auto"
    if name not in PIPER_PROVIDERS:
        raise SystemExit(f"PIPER_ONNX_PROVIDER 只能是 {' / '.join(PIPER_PROVIDERS)}，现在是「{raw}」。")
    if name == "cpu" and not cpu_consented():
        raise SystemExit(CPU_CONSENT_MESSAGE)
    return name


def import_piper():
    try:
        from piper_tts import PiperVoice, SynthesisConfig
        from piper_tts.config import PiperConfig
        from piper_tts.phonemize_espeak import ESPEAK_DATA_DIR
    except ImportError:  # piper 2.0 之前还留着旧名字 piper
        from piper import PiperVoice, SynthesisConfig
        from piper.config import PiperConfig
        from piper.phonemize_espeak import ESPEAK_DATA_DIR
    return PiperVoice, SynthesisConfig, PiperConfig, ESPEAK_DATA_DIR


def cuda_capable_nvidia() -> bool:
    """有没有算力 7.0 及以上的 N 卡（只有这种卡官方 onnxruntime 才带 CUDA 内核）；查不到当作没有。"""
    exe = shutil.which("nvidia-smi")
    if not exe:
        return False
    try:
        probe = subprocess.run(
            [exe, "--query-gpu=compute_cap", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if probe.returncode != 0:
        return False
    for line in probe.stdout.splitlines():
        try:
            if float(line.strip()) >= 7:
                return True
        except ValueError:
            continue
    return False


def choose_gpu_provider(name: str, available):
    """按后端名选实际要用的 GPU provider；auto 只可能选 CUDA / DirectML，永远不选 CPU。"""
    if name == "dml":
        return "dml" if "DmlExecutionProvider" in available else None
    if name == "cuda":
        return "cuda" if "CUDAExecutionProvider" in available else None
    # auto：有算力 7.0 及以上的 N 卡且装了 CUDA 才先试 CUDA，否则用 DirectML；两者都没有就失败
    if "CUDAExecutionProvider" in available and cuda_capable_nvidia():
        return "cuda"
    if "DmlExecutionProvider" in available:
        return "dml"
    return None


def gpu_unavailable_message(name: str, available) -> str:
    actual = "、".join(available) if available else "无"
    if name == "auto":
        return f"没有可用的 Piper 显卡后端（auto 只允许 CUDA / DirectML），当前 onnxruntime 可用后端：{actual}。{CPU_CONSENT_HINT}"
    wanted = GPU_PROVIDER_NAMES.get(name, name)
    return (
        f"PIPER_ONNX_PROVIDER={name} 没有可用的 {wanted}（当前 onnxruntime 可用后端：{actual}）。"
        "不会改用其他后端或 CPU；如确需使用 CPU，请先向用户说明并得到此次明确同意，"
        f"再一次性设置 PIPER_ONNX_PROVIDER=cpu 与 {CPU_CONSENT_ENV}=1 重新运行。"
    )


def load_voice(model: str, name: str):
    """按已校验的后端名加载模型：显卡后端必须真的加载上，并校验实际 provider；绝不能整批静默回落到 CPU。"""
    PiperVoice, _, PiperConfig, ESPEAK_DATA_DIR = import_piper()
    if name == "cpu":
        return PiperVoice.load(model), "cpu"
    import onnxruntime

    available = list(onnxruntime.get_available_providers())
    backend = choose_gpu_provider(name, available)
    if backend is None:
        raise SystemExit(gpu_unavailable_message(name, available))
    wanted = GPU_PROVIDER_NAMES[backend]

    if backend == "cuda" and hasattr(onnxruntime, "preload_dlls"):
        # CUDA 和 cuDNN 的运行库是随环境一起装的 pip 包（nvidia-*），不装进系统、不改 PATH，用之前先显式加载
        onnxruntime.preload_dlls()

    options = onnxruntime.SessionOptions()
    options.log_severity_level = 3  # 只报错误
    # CPUExecutionProvider 只作为 GPU 后端不支持的图形/形状等 host 算子的执行器保留（DirectML / CUDA 处理这些节点时需要它）；
    # 下面校验实际加载的主 provider 必须是显卡，绝不允许整批静默回落到 CPU。
    session = onnxruntime.InferenceSession(
        model,
        sess_options=options,
        providers=[(wanted, {"device_id": 0}), "CPUExecutionProvider"],
    )
    loaded = session.get_providers()
    print(f"providers: {loaded}", flush=True)
    # 显卡后端没加载上时 onnxruntime 不报错，会悄悄改用 CPU 跑（慢很多，还占满 CPU）。这里直接算失败。
    if not loaded or loaded[0] != wanted:
        raise SystemExit(
            f"{wanted} 没有加载上，实际用的是 {loaded}。这块显卡或驱动不支持这个后端，"
            "或者运行库没装全；不会改用 CPU。修好后可用 PIPER_ONNX_PROVIDER=dml 重试；"
            f"如确需 CPU，须先向用户说明并得到此次明确同意，再一次性设置 PIPER_ONNX_PROVIDER=cpu 与 {CPU_CONSENT_ENV}=1。"
        )
    # 禁止运行中显卡节点出错（EPFail）时 onnxruntime 自动把整批重试到 CPU；CPUExecutionProvider 仍留着执行必要的 host 形状节点
    session.disable_fallback()
    with open(f"{model}.json", "r", encoding="utf-8") as config_file:
        config_dict = json.load(config_file)
    voice = PiperVoice(
        config=PiperConfig.from_dict(config_dict),
        session=session,
        espeak_data_dir=Path(ESPEAK_DATA_DIR),
    )
    return voice, backend


def main() -> int:
    if len(sys.argv) != 5:
        print(__doc__, file=sys.stderr)
        return 2
    # 先校验后端和 CPU 一次性授权，再读写任务文件或加载模型；显式 cpu 没有授权标识在这里就被拦下
    name = provider_name()
    model, length_scale, jobs_path, out_dir = sys.argv[1], float(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4])
    out_dir.mkdir(parents=True, exist_ok=True)
    jobs = json.loads(jobs_path.read_text(encoding="utf-8"))
    _, SynthesisConfig, _, _ = import_piper()
    voice, backend = load_voice(model, name)
    config = SynthesisConfig(length_scale=length_scale)
    try:
        for done, job in enumerate(jobs, start=1):
            with wave.open(str(out_dir / f"{job['id']}.wav"), "wb") as wav_file:
                voice.synthesize_wav(job["text"], wav_file, syn_config=config)
            print(f"piper {done}/{len(jobs)}", flush=True)
    except Exception as error:
        # onnxruntime 抛的异常类型不固定，这里按报错内容判断
        if backend == "cuda" and "NoKernelImageForDevice" in str(error):
            raise SystemExit(NO_KERNEL_IMAGE)
        raise
    return 0


if __name__ == "__main__":
    sys.exit(main())
