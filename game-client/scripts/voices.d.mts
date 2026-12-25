// scripts/voices.mjs 的类型说明：单元测试会直接读这份配置，和素材清单核对。
// 增减字段时两边一起改。
export interface VoiceConfig {
  /** 声音包 id，也是音频目录名和设置里保存的值 */
  id: string;
  /** 家长中心里显示的名字 */
  label: string;
  lang: string;
  engine: 'azure' | 'piper';
  /** engine = 'azure'：微软的发音人名称和语速 */
  voice?: string;
  rate?: string;
  /**
   * 仍然认可的旧一代生成参数签名。片段带着这里的签名不算过期（只有 --force 才重做）。maisie 2026-12-20 从 Edge 换到 Azure
   * 官方接口：声音没变但不逐字节相同，算新的一代；换接口之前入库的片段是原来的声音，保留它们那一版签名。
   */
  retainedGenerations?: string[];
  /** engine = 'piper'：语速（越大越慢）和音调倍数（1 = 不变） */
  lengthScale?: number;
  pitch?: number;
  /** 新角色的默认声音 */
  default?: boolean;
  /** main 长期主声音 / optional 可选的第二套 / legacy 旧声音（不再补新片段） */
  role: 'main' | 'optional' | 'legacy';
  /** 公开构建是否包含这套声音（false 时 npm run build:public 的产物里没有它） */
  public: boolean;
  /** 正式生成时是否给这套声音补新片段 */
  generate: boolean;
  license: string;
  source: string;
}

export interface PiperModel {
  file: string;
  url: string;
  md5: string;
  configUrl: string;
  configMd5: string;
}

export const SAMPLE_WORD: string;
export const VOICES: readonly VoiceConfig[];
export const PIPER_MODEL: PiperModel;
export const DEFAULT_VOICE: string;
export const PIPER_TTS_VERSION: string;
/** 微软 Azure 官方语音接口（scripts/azure-tts.mjs），记在生成参数里的名字；接口的请求或应答方式变了就改它 */
export const AZURE_TTS_TOOL: string;
/** Azure 返回的音频格式（进生成参数签名） */
export const AZURE_TTS_FORMAT: string;
/** Piper 显卡推理（DirectML / CUDA）用的 onnxruntime 版本，不进生成参数签名 */
export const ONNXRUNTIME_DML_VERSION: string;
export const ONNXRUNTIME_CUDA_VERSION: string;
export const ENCODER_VERSION: string;
export function voiceSignature(voice: VoiceConfig): string;
/** 一套声音认可的生成参数签名：当前的排在第一个，后面是保留的旧一代（retainedGenerations） */
export function voiceGenerations(voice: VoiceConfig): string[];
/** 同一组生成参数的原文（引擎、工具、模型校验值、发音人、语速、音调、后期编码），记在生成账本里 */
export function voiceParams(voice: VoiceConfig): VoiceParams;
export interface VoiceParams {
  engine: 'azure' | 'piper';
  tool: string;
  /** Piper：模型文件和它的 MD5；Azure：null */
  model: string | null;
  /** Azure：发音人；Piper：null */
  voice: string | null;
  rate: string | null;
  /** Azure 返回的音频格式；Piper 没有这一项 */
  format?: string;
  /** Piper 的语速参数；Azure：null */
  lengthScale: number | null;
  /** Piper 的音调倍数；Azure：null */
  pitch: number | null;
  encoder: string;
}
export function voiceAsset(voice: VoiceConfig, clipKey: string): {
  assetId: string;
  type: 'audio';
  path: string;
  status: 'pending';
  fallback: string;
  license: string;
  source: string;
  version: string;
};
