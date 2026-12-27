/**
 * 星光手机相机自拍亭（纯本地合成，绝不上传原始视频流）：
 * - 支持实时摄像头（getUserMedia）、角色头像兜底（无摄像头/拒权时默认可用）、本地照片上传三种模式；
 * - 复用 renderers/backgrounds 的游戏背景与 composePhotoSVG 生成合法轻量 SVG；
 * - 严格遵守服务端 savePhoto 白名单（appearance 仅含 skin/eyes/bodyType，outfit 仅 SAVE_SLOTS，
 *   subjectName ≤ 24 且无控制字符/<>，stickers ≤ 8 且坐标 0..1、size 16..200，png ≤ MAX_PHOTO_BYTES）；
 * - dispose() 强制释放所有 MediaStreamTrack、定时器、rAF、objectURL 与 visibilitychange 监听。
 */
import type { Game } from '../../game';
import { MAX_PHOTO_BYTES, SAVE_SLOTS } from '../../../../shared/save/save-schema';
import { DEFAULT_OUTFIT } from '../../core/save/default';
import type { Outfit, StickerPlacement } from '../../core/types';
import { composePhotoSVG, renderBackgroundSVG } from '../../renderers/backgrounds';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { renderSticker } from '../../renderers/registry';
import { h, mount } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn, toast } from '../../ui/feedback';

export const CAMERA_W = 640;
export const CAMERA_H = 800;
export const CAMERA_MAX_STICKERS = 8;

export type CameraSourceMode = 'camera' | 'avatar' | 'upload';
export type CameraFrameId = 'circle' | 'heart' | 'star' | 'mirror' | 'polaroid';

export interface CameraEmojiStamp {
  readonly id: string;
  readonly emoji: string;
  readonly labelEn: string;
  readonly labelZh: string;
}

export const CAMERA_EMOJI_STAMPS: readonly CameraEmojiStamp[] = [
  { id: 'emoji:star', emoji: '⭐', labelEn: 'Star', labelZh: '星星' },
  { id: 'emoji:heart', emoji: '💖', labelEn: 'Heart', labelZh: '爱心' },
  { id: 'emoji:sparkle', emoji: '✨', labelEn: 'Sparkle', labelZh: '闪闪' },
  { id: 'emoji:rainbow', emoji: '🌈', labelEn: 'Rainbow', labelZh: '彩虹' },
  { id: 'emoji:crown', emoji: '👑', labelEn: 'Crown', labelZh: '皇冠' },
  { id: 'emoji:flower', emoji: '🌸', labelEn: 'Flower', labelZh: '花朵' },
  { id: 'emoji:bunny', emoji: '🐰', labelEn: 'Bunny', labelZh: '小兔' },
  { id: 'emoji:cake', emoji: '🧁', labelEn: 'Cupcake', labelZh: '纸杯蛋糕' },
];

const CAMERA_FRAMES: readonly { id: CameraFrameId; en: string; zh: string }[] = [
  { id: 'circle', en: 'Circle', zh: '圆形' },
  { id: 'heart', en: 'Heart', zh: '爱心' },
  { id: 'star', en: 'Star', zh: '星星' },
  { id: 'mirror', en: 'Mirror', zh: '魔法镜' },
  { id: 'polaroid', en: 'Polaroid', zh: '拍立得' },
];

const EMOJI_MAP = new Map(CAMERA_EMOJI_STAMPS.map((e) => [e.id, e.emoji]));
const CONTROL_OR_TAG_RE = /[\u0000-\u001f\u007f<>]/g;

export function sanitizePhotoCaption(raw: string, fallback = 'Starry Town'): string {
  const cleaned = String(raw ?? '').replace(CONTROL_OR_TAG_RE, '').trim().slice(0, 24);
  if (cleaned.length > 0) return cleaned;
  return String(fallback ?? 'Starry Town').replace(CONTROL_OR_TAG_RE, '').trim().slice(0, 24);
}

export function clampStampPos(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0.08, Math.min(0.92, v));
}

export function clampStampSize(v: number): number {
  if (!Number.isFinite(v)) return 72;
  return Math.max(24, Math.min(160, Math.round(v)));
}

export function clampCameraStickers(raw: readonly StickerPlacement[]): StickerPlacement[] {
  return raw.slice(0, CAMERA_MAX_STICKERS).map((s) => ({
    id: String(s.id ?? 'emoji:star').replace(CONTROL_OR_TAG_RE, '').slice(0, 48) || 'emoji:star',
    x: clampStampPos(s.x),
    y: clampStampPos(s.y),
    size: clampStampSize(s.size),
  }));
}

export interface CameraSavePayload {
  sceneId: 'phone';
  createdAt: number;
  background: string;
  expression: 'smile';
  pose: 'stand';
  look: {
    appearance: { skin: string; eyes: string; bodyType?: 'girl' | 'boy' };
    outfit: Outfit;
  };
  subjectName: string;
  stickers: StickerPlacement[];
  svg: string;
  png?: Blob;
}

/** 严格按服务端 savePhoto 白名单构建 payload（剔除 styling 等多余键、截断超长 ID、禁嵌 dataURL 到 svg） */
export function buildCameraSavePayload(
  game: Game,
  opts: {
    background: string;
    caption: string;
    stickers: readonly StickerPlacement[];
    png?: Blob | null;
    now?: number;
  },
): CameraSavePayload {
  const bgs = game.content.raw.scenes.photoBackgrounds;
  const bg = bgs.some((b) => b.id === opts.background) ? opts.background : (bgs[0]?.id ?? 'castle');

  const rawApp = game.s.profile.appearance;
  const cleanAppearance: { skin: string; eyes: string; bodyType?: 'girl' | 'boy' } = {
    skin: rawApp.skin,
    eyes: rawApp.eyes,
  };
  if (rawApp.bodyType === 'girl' || rawApp.bodyType === 'boy') {
    cleanAppearance.bodyType = rawApp.bodyType;
  }

  const rawOutfit = game.s.profile.outfit as Record<string, string>;
  const cleanOutfit: Record<string, string> = {};
  for (const slot of SAVE_SLOTS) {
    const val = rawOutfit[slot];
    cleanOutfit[slot] = typeof val === 'string' && val.length > 0 && val.length <= 40
      ? val
      : DEFAULT_OUTFIT[slot];
  }

  const subjectName = sanitizePhotoCaption(opts.caption, game.s.profile.nickname);
  const stickers = clampCameraStickers(opts.stickers);

  const svg = composePhotoSVG({
    background: bg,
    look: { appearance: cleanAppearance as Game['s']['profile']['appearance'], outfit: cleanOutfit as Game['s']['profile']['outfit'] },
    expression: 'smile',
    pose: 'stand',
    stickers,
    stickerArt: (id) => {
      const emoji = EMOJI_MAP.get(id);
      if (emoji) {
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><text x="48" y="66" font-size="60" text-anchor="middle">${emoji}</text></svg>`;
      }
      return renderSticker(game.content, id, { size: 96 });
    },
    caption: subjectName,
    content: game.content,
  });

  const payload: CameraSavePayload = {
    sceneId: 'phone',
    createdAt: Math.trunc(opts.now ?? Date.now()),
    background: bg,
    expression: 'smile',
    pose: 'stand',
    look: { appearance: cleanAppearance, outfit: cleanOutfit as Outfit },
    subjectName,
    stickers,
    svg,
  };
  if (opts.png) payload.png = opts.png;
  return payload;
}

function loadSvgImage(svgMarkup: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (typeof Image === 'undefined') { resolve(null); return; }
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  });
}

/** 拍立得内照片区域：横向铺满画布宽（Instax Wide 横构图），底部留白放标题 */
export function polaroidPhotoRect(w: number, h: number): { x: number; y: number; w: number; h: number } {
  const W = Math.max(1, Number(w) || CAMERA_W);
  const H = Math.max(1, Number(h) || CAMERA_H);
  const pad = Math.max(6, Math.round(Math.min(W, H) * 0.045));
  const bandH = Math.max(30, Math.round(H * 0.18));
  return {
    x: pad,
    y: pad,
    w: Math.max(20, W - pad * 2),
    h: Math.max(20, H - pad - bandH),
  };
}

/**
 * 判定摄像头帧是否为「无信号死帧」（YUV 全零转出来的纯绿 rgb≈(0,128~135,0) 或纯黑占位帧）：
 * 只有颜色接近纯色（通道极差很小）且落在纯绿/纯黑特征区间时才判死帧，正常肤色/室内纹理误判不了。
 */
export function isSolidUnusableFrame(mean: readonly [number, number, number], maxChannelSpread: number): boolean {
  const [r, g, b] = mean;
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return true;
  if (maxChannelSpread > 24) return false;
  const solidGreen = g > 80 && r < 45 && b < 45 && g - Math.max(r, b) > 50;
  const solidBlack = r < 10 && g < 10 && b < 10;
  return solidGreen || solidBlack;
}

function traceCutoutPath(ctx: CanvasRenderingContext2D, frame: CameraFrameId, W = CAMERA_W, H = CAMERA_H): void {
  const cx = W / 2;
  const cy = H * 0.47;
  const u = Math.min(W, H);
  ctx.beginPath();
  if (frame === 'circle') {
    ctx.arc(cx, cy, u * 0.41, 0, Math.PI * 2);
  } else if (frame === 'polaroid') {
    const rect = polaroidPhotoRect(W, H);
    ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 14);
  } else if (frame === 'mirror') {
    ctx.ellipse(cx, cy, u * 0.37, H * 0.41, 0, 0, Math.PI * 2);
  } else if (frame === 'heart') {
    ctx.moveTo(cx, cy + 0.31 * u);
    ctx.bezierCurveTo(cx - 0.43 * u, cy + 0.05 * u, cx - 0.39 * u, cy - 0.29 * u, cx, cy - 0.13 * u);
    ctx.bezierCurveTo(cx + 0.39 * u, cy - 0.29 * u, cx + 0.43 * u, cy + 0.05 * u, cx, cy + 0.31 * u);
    ctx.closePath();
  } else {
    const spikes = 5;
    const outer = u * 0.44;
    const inner = u * 0.21;
    let rot = (Math.PI / 2) * 3;
    ctx.moveTo(cx + Math.cos(rot) * outer, cy + Math.sin(rot) * outer);
    for (let i = 0; i < spikes; i++) {
      rot += Math.PI / spikes;
      ctx.lineTo(cx + Math.cos(rot) * inner, cy + Math.sin(rot) * inner);
      rot += Math.PI / spikes;
      ctx.lineTo(cx + Math.cos(rot) * outer, cy + Math.sin(rot) * outer);
    }
    ctx.closePath();
  }
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  mirror: boolean,
): void {
  if (srcW <= 0 || srcH <= 0) return;
  const scale = Math.max(dw / srcW, dh / srcH);
  const sw = dw / scale;
  const sh = dh / scale;
  const sx = (srcW - sw) / 2;
  const sy = (srcH - sh) / 2;
  ctx.save();
  if (mirror) {
    ctx.translate(dx + dw / 2, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(source, sx, sy, sw, sh, -dw / 2, dy, dw, dh);
  } else {
    ctx.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh);
  }
  ctx.restore();
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') { resolve(null); return; }
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

async function encodeBoundedPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  const first = await canvasToPng(canvas);
  if (!first) return null;
  if (first.size <= MAX_PHOTO_BYTES) return first;
  const small = document.createElement('canvas');
  small.width = 480;
  small.height = 600;
  const sctx = small.getContext('2d');
  if (!sctx) return null;
  sctx.drawImage(canvas, 0, 0, 480, 600);
  const second = await canvasToPng(small);
  return second && second.size <= MAX_PHOTO_BYTES ? second : null;
}

export interface CameraBoothHandle {
  readonly el: HTMLElement;
  readonly getMode: () => CameraSourceMode;
  dispose(): void;
}

export function createPhoneCameraBooth(
  game: Game,
  opts: { onSaved: () => void; onOpenAlbum: () => void },
): CameraBoothHandle {
  const lang = () => game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, lang());
  const backgrounds = game.content.raw.scenes.photoBackgrounds;

  let disposed = false;
  let mode: CameraSourceMode = 'avatar';
  let facingMode: 'user' | 'environment' = 'user';
  let bgId = backgrounds[0]?.id ?? 'castle';
  let frameId: CameraFrameId = 'polaroid';
  let caption = sanitizePhotoCaption(game.s.profile.nickname);
  let timerEnabled = false;
  let countdown = 0;
  let captured = false;
  let saving = false;
  let saved = false;
  let cameraStatus = '';
  let toolTab: 'bg' | 'frame' | 'sticker' = 'frame';

  const stamps: StickerPlacement[] = [];
  let selectedStamp = -1;
  let dragIndex = -1;
  let dragPointerId: number | null = null;

  let stream: MediaStream | null = null;
  let uploadUrl: string | null = null;
  let uploadImg: HTMLImageElement | null = null;
  let avatarImg: HTMLImageElement | null = null;
  let frozenSource: HTMLCanvasElement | null = null;
  let countdownTimer: number | null = null;
  let rafId: number | null = null;
  let healthTimer: number | null = null;
  let startSeq = 0;
  let cameraStartedAtMs = 0;
  let firstUnhealthyAtMs: number | null = null;
  let cameraRecoveryAttempts = 0;
  let frameLooksBad = false;
  let watchedTrack: MediaStreamTrack | null = null;
  let resizeObserver: { disconnect(): void; observe(target: Element): void } | null = null;

  const bgCache = new Map<string, HTMLImageElement>();
  const stickerImgCache = new Map<string, HTMLImageElement>();

  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;
  // 视觉上隐藏但必须挂进 DOM（不能游离或 display:none，否则部分硬解浏览器零拷贝上屏失败/不出帧）
  video.className = 'sp-cam-video';
  video.setAttribute('aria-hidden', 'true');

  const canvas = document.createElement('canvas');
  canvas.width = CAMERA_W;
  canvas.height = CAMERA_H;
  canvas.className = 'sp-cam-canvas';
  canvas.setAttribute('aria-label', 'Camera preview 相机预览');

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 32;
  probeCanvas.height = 32;

  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  const stage = h('div', { class: 'sp-cam-stage' }, canvas, video);
  const privacyEl = h(
    'div',
    {
      class: 'sp-cam-privacy',
      title: 'Photos are composed locally on your device. 相机仅在本地合成自拍，不会上传原始视频流。',
    },
    label('Local · 本地拍摄', '本地合成'),
  );
  const statusEl = h('div', { class: 'sp-cam-status', role: 'status', hidden: true });
  const countdownEl = h('div', { class: 'sp-cam-countdown', hidden: true });
  stage.append(privacyEl, statusEl, countdownEl);

  const fileInput = h('input', {
    type: 'file',
    accept: 'image/*',
    hidden: true,
    'data-sp-cam-file': 'true',
  }) as HTMLInputElement;

  const root = h('div', {
    class: 'sp-app-body sp-cam-body',
    'data-sp-screen': 'camera',
    'data-sp-cam-mode': mode,
  });

  const stopHealthMonitor = () => {
    if (healthTimer !== null && typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
      window.clearInterval(healthTimer);
    }
    healthTimer = null;
  };

  const stopStream = () => {
    stopHealthMonitor();
    if (watchedTrack) {
      watchedTrack.removeEventListener('ended', onTrackEnded);
      watchedTrack = null;
    }
    if (stream) {
      const old = stream;
      stream = null;
      for (const track of old.getTracks()) track.stop();
    }
    video.srcObject = null;
  };

  const clearCountdown = () => {
    if (countdownTimer !== null) {
      window.clearInterval(countdownTimer);
      countdownTimer = null;
    }
    countdown = 0;
    countdownEl.hidden = true;
    countdownEl.textContent = '';
  };

  const revokeUpload = () => {
    if (uploadUrl) {
      URL.revokeObjectURL(uploadUrl);
      uploadUrl = null;
    }
    uploadImg = null;
  };

  const ensureBgLoaded = async (id: string) => {
    if (bgCache.has(id)) return bgCache.get(id)!;
    const img = await loadSvgImage(renderBackgroundSVG(id));
    if (img && !disposed) {
      bgCache.set(id, img);
      drawFrame();
    }
    return img;
  };

  const ensureAvatarLoaded = async () => {
    if (avatarImg) return avatarImg;
    const svg = renderCharacterSVG(
      { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit },
      game.content,
      { expression: 'smile', pose: 'wave', still: true, shadow: false },
    );
    const img = await loadSvgImage(svg);
    if (img && !disposed) {
      avatarImg = img;
      drawFrame();
    }
    return img;
  };

  const ensureStickerLoaded = async (id: string) => {
    if (EMOJI_MAP.has(id) || stickerImgCache.has(id)) return;
    const img = await loadSvgImage(renderSticker(game.content, id, { size: 96 }));
    if (img && !disposed) {
      stickerImgCache.set(id, img);
      drawFrame();
    }
  };

  const drawContain = (c: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number) => {
    const iw = img.naturalWidth || img.width || 320;
    const ih = img.naturalHeight || img.height || 400;
    if (iw <= 0 || ih <= 0) return;
    const s = Math.min(w / iw, h / ih);
    const dw = iw * s;
    const dh = ih * s;
    c.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  };

  /** 原始来源层（摄像头/上传图/角色头像），不含背景、相框、贴纸和标题——快门冻结与实时预览共用 */
  const drawRawSource = (c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) => {
    if (captured && frozenSource) {
      c.drawImage(frozenSource, x, y, w, h);
      return;
    }
    if (mode === 'camera' && stream && !frameLooksBad && video.readyState >= 2 && (video.videoWidth || 0) >= 32) {
      drawCover(c, video, video.videoWidth, video.videoHeight, x, y, w, h, facingMode === 'user');
      return;
    }
    if (mode === 'upload' && uploadImg) {
      drawCover(c, uploadImg, uploadImg.naturalWidth, uploadImg.naturalHeight, x, y, w, h, false);
      return;
    }
    if (avatarImg) drawContain(c, avatarImg, x, y, w, h);
  };

  const drawFrame = () => {
    if (!ctx || disposed) return;
    const W = canvas.width || CAMERA_W;
    const H = canvas.height || CAMERA_H;
    const unit = Math.min(W, H);
    ctx.clearRect(0, 0, W, H);

    if (frameId === 'polaroid') {
      // 拍立得横构图：白卡满铺，照片区横向撑满舞台宽，底部留白写标题——拍摄画面是最大主体
      ctx.save();
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();

      const rect = polaroidPhotoRect(W, H);
      ctx.save();
      traceCutoutPath(ctx, frameId, W, H);
      ctx.clip();
      ctx.fillStyle = '#FFF7FB';
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      drawRawSource(ctx, rect.x, rect.y, rect.w, rect.h);
      ctx.restore();

      ctx.save();
      traceCutoutPath(ctx, frameId, W, H);
      ctx.lineWidth = Math.max(3, Math.round(unit * 0.012));
      ctx.strokeStyle = '#F9A8D4';
      ctx.stroke();
      ctx.restore();
    } else {
      // 造型相框：来源画面满幅铺底（角色模式下先铺一层游戏背景插画作衬底），相框环作为取景装饰覆盖在上方
      if (mode !== 'camera') {
        const bgImg = bgCache.get(bgId);
        if (bgImg) ctx.drawImage(bgImg, 0, 0, W, H);
      }
      drawRawSource(ctx, 0, 0, W, H);

      ctx.save();
      traceCutoutPath(ctx, frameId, W, H);
      ctx.lineWidth = Math.max(8, Math.round(unit * 0.045));
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.stroke();
      ctx.lineWidth = Math.max(3, Math.round(unit * 0.016));
      ctx.strokeStyle = '#F472B6';
      ctx.stroke();
      ctx.restore();
    }

    // 造型相框外侧淡淡蒙一层所选主题色，让背景选择仍有柔和呼应（不影响框内人物/镜头）
    if (frameId !== 'polaroid' && mode !== 'camera') {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      traceCutoutPath(ctx, frameId, W, H);
      ctx.clip('evenodd');
      ctx.globalAlpha = 0.35;
      const bgImg = bgCache.get(bgId);
      if (bgImg) ctx.drawImage(bgImg, 0, 0, W, H);
      else {
        ctx.fillStyle = '#FFE4F2';
        ctx.fillRect(0, 0, W, H);
      }
      ctx.restore();
    }

    // Emoji 与已解锁贴纸
    stamps.forEach((st, idx) => {
      const x = st.x * W;
      const y = st.y * H;
      const emoji = EMOJI_MAP.get(st.id);
      ctx.save();
      if (emoji) {
        ctx.font = `${Math.round(st.size * 1.15)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(emoji, x, y);
      } else {
        const sImg = stickerImgCache.get(st.id);
        if (sImg) {
          const drawSize = st.size * 1.3;
          ctx.drawImage(sImg, x - drawSize / 2, y - drawSize / 2, drawSize, drawSize);
        }
      }
      if (!captured && idx === selectedStamp) {
        ctx.strokeStyle = '#EC4899';
        ctx.lineWidth = 3;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.arc(x, y, st.size * 0.72, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    });

    // 底部/拍立得标题缎带
    const safeCaption = sanitizePhotoCaption(caption, '');
    if (safeCaption) {
      ctx.save();
      const fontSize = Math.max(16, Math.round(unit * 0.062));
      ctx.font = `700 ${fontSize}px "Microsoft YaHei","PingFang SC",sans-serif`;
      const pillH = Math.max(32, Math.round(unit * 0.15));
      const tw = Math.min(W - 24, ctx.measureText(safeCaption).width + 44);
      let ry = H - pillH - Math.round(H * 0.05);
      if (frameId === 'polaroid') {
        const rect = polaroidPhotoRect(W, H);
        ry = rect.y + rect.h + Math.max(2, (H - (rect.y + rect.h) - pillH) / 2);
      }
      ctx.fillStyle = frameId === 'polaroid' ? '#FFFFFF' : 'rgba(255,255,255,0.94)';
      ctx.beginPath();
      ctx.roundRect(W / 2 - tw / 2, ry, tw, pillH, pillH / 2);
      ctx.fill();
      if (frameId !== 'polaroid') {
        ctx.strokeStyle = '#F9A8D4';
        ctx.lineWidth = 3;
        ctx.stroke();
      }
      ctx.fillStyle = '#9D174D';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(safeCaption, W / 2, ry + pillH / 2, tw - 20);
      ctx.restore();
    }
  };

  /** 让画布内部分辨率跟随舞台实际宽高比（不清拉伸），保证满幅铺底画面不变形 */
  const syncCanvasSize = () => {
    if (disposed || typeof stage.getBoundingClientRect !== 'function') return;
    const rect = stage.getBoundingClientRect();
    if (!rect || rect.width < 20 || rect.height < 20) return;
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    const targetW = Math.min(960, Math.max(160, Math.round(rect.width * dpr)));
    const targetH = Math.min(1200, Math.max(120, Math.round(targetW * (rect.height / rect.width))));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      drawFrame();
    }
  };

  const stopPreviewLoop = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const tickPreview = () => {
    if (disposed || captured || mode !== 'camera' || !stream) {
      rafId = null;
      return;
    }
    drawFrame();
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tickPreview);
    } else {
      rafId = null;
    }
  };

  const fallbackToAvatar = (message: string) => {
    if (disposed || mode !== 'camera') return;
    mode = 'avatar';
    root.dataset.spCamMode = mode;
    root.dataset.spCamVideoHealth = 'fallback';
    frameLooksBad = false;
    cameraStatus = message;
    stopPreviewLoop();
    stopStream();
    drawFrame();
    render();
  };

  const onTrackEnded = () => {
    if (disposed || mode !== 'camera' || captured) return;
    fallbackToAvatar('Camera disconnected — using Avatar. Tap Camera to retry. / 摄像头连接中断，已切换角色头像，可点击「开启摄像头」重试。');
  };

  /** 采样当前 <video> 帧，识别死轨、2×2 占位帧以及 YUV 全零纯绿 / 纯黑无信号画面 */
  const sampleVideoUnhealthy = (): boolean => {
    const track = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] : null;
    if (!stream || !track || track.readyState !== 'live') return true;
    if (video.readyState < 2 || (video.videoWidth || 0) < 32 || (video.videoHeight || 0) < 32) return true;
    const pctx = typeof probeCanvas.getContext === 'function' ? probeCanvas.getContext('2d') : null;
    if (!pctx || typeof pctx.getImageData !== 'function') return false;
    try {
      pctx.drawImage(video, 0, 0, 32, 32);
      const data = pctx.getImageData(0, 0, 32, 32).data;
      const n = Math.max(1, data.length / 4);
      let r = 0, g = 0, b = 0;
      for (let i = 0; i < data.length; i += 4) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
      }
      const mean: [number, number, number] = [r / n, g / n, b / n];
      let spread = 0;
      for (let i = 0; i < data.length; i += 4) {
        const d = Math.max(
          Math.abs(data[i] - mean[0]),
          Math.abs(data[i + 1] - mean[1]),
          Math.abs(data[i + 2] - mean[2]),
        );
        if (d > spread) spread = d;
      }
      return isSolidUnusableFrame(mean, spread);
    } catch {
      return false;
    }
  };

  const checkCameraHealth = () => {
    if (disposed || mode !== 'camera' || !stream || captured) return;
    const now = Date.now();
    const bad = sampleVideoUnhealthy();
    frameLooksBad = bad;
    root.dataset.spCamVideoHealth = bad ? 'unstable' : 'ok';
    drawFrame();
    if (!bad) {
      firstUnhealthyAtMs = null;
      return;
    }
    // 启动前 1.2s 给摄像头自动曝光/对焦留暖机时间
    if (now - cameraStartedAtMs < 1200) return;
    if (firstUnhealthyAtMs === null) {
      firstUnhealthyAtMs = now;
      return;
    }
    if (now - firstUnhealthyAtMs < 1800) return;
    if (cameraRecoveryAttempts < 1) {
      // 温和自恢复一次：重新挂载流并 play（不循环重新申请 getUserMedia，避免驱动反复重连掉 USB）
      cameraRecoveryAttempts += 1;
      firstUnhealthyAtMs = null;
      try {
        video.srcObject = stream;
        void video.play().catch(() => undefined);
      } catch { /* ignore */ }
      return;
    }
    fallbackToAvatar('Camera preview unavailable (green/no signal) — switched to Avatar. Tap Camera to retry. / 摄像头画面异常（绿屏/无信号），已切换角色头像，可点击「开启摄像头」重试。');
  };

  const startHealthMonitor = () => {
    stopHealthMonitor();
    if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
      healthTimer = window.setInterval(checkCameraHealth, 400);
    }
  };

  const startCamera = async (nextFacing = facingMode) => {
    const seq = ++startSeq;
    facingMode = nextFacing;
    captured = false;
    saved = false;
    frozenSource = null;
    clearCountdown();
    stopPreviewLoop();
    stopStream();
    frameLooksBad = false;
    firstUnhealthyAtMs = null;
    cameraRecoveryAttempts = 0;
    cameraStatus = '';
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      mode = 'avatar';
      cameraStatus = 'Device camera unavailable — using Avatar mode. / 当前设备无摄像头，已切换角色头像模式。';
      root.dataset.spCamMode = mode;
      drawFrame();
      render();
      return;
    }
    try {
      // 不强求方形 640×640（会触发 crop-and-scale 让部分 UVC 驱动崩溃/出绿帧），交由 drawCover 按真实宽高比取景
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: nextFacing } },
        audio: false,
      });
      if (disposed || seq !== startSeq) {
        for (const t of media.getTracks()) t.stop();
        return;
      }
      stream = media;
      video.srcObject = media;
      await video.play().catch(() => undefined);
      if (disposed || seq !== startSeq) {
        if (stream === media) stopStream();
        for (const t of media.getTracks()) t.stop();
        return;
      }
      mode = 'camera';
      cameraStatus = '';
      cameraStartedAtMs = Date.now();
      frameLooksBad = sampleVideoUnhealthy();
      watchedTrack = typeof media.getVideoTracks === 'function' ? (media.getVideoTracks()[0] ?? null) : null;
      watchedTrack?.addEventListener('ended', onTrackEnded);
      root.dataset.spCamMode = mode;
      root.dataset.spCamVideoHealth = 'starting';
      render();
      tickPreview();
      startHealthMonitor();
    } catch {
      if (disposed || seq !== startSeq) return;
      mode = 'avatar';
      frameLooksBad = false;
      cameraStatus = 'Camera permission declined or unavailable — using Avatar mode. / 未开启摄像头权限或设备不可用，已切换角色头像模式。';
      root.dataset.spCamMode = mode;
      drawFrame();
      render();
    }
  };

  const CAMERA_STAMP_SPOTS: readonly { x: number; y: number }[] = [
    { x: 0.78, y: 0.22 },
    { x: 0.22, y: 0.22 },
    { x: 0.78, y: 0.68 },
    { x: 0.22, y: 0.68 },
    { x: 0.5, y: 0.16 },
    { x: 0.82, y: 0.45 },
    { x: 0.18, y: 0.45 },
    { x: 0.5, y: 0.74 },
  ];

  const addStamp = (id: string) => {
    if (stamps.length >= CAMERA_MAX_STICKERS) return;
    const spot = CAMERA_STAMP_SPOTS[stamps.length % CAMERA_STAMP_SPOTS.length];
    stamps.push({ id, x: spot.x, y: spot.y, size: 72 });
    selectedStamp = stamps.length - 1;
    void ensureStickerLoaded(id);
    drawFrame();
    render();
  };

  const canvasCoords = (e: PointerEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    return {
      x: clampStampPos((e.clientX - rect.left) / rect.width),
      y: clampStampPos((e.clientY - rect.top) / rect.height),
    };
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (captured || stamps.length === 0) return;
    const pt = canvasCoords(e);
    let hit = -1;
    let bestDist = Infinity;
    const cw = canvas.width || CAMERA_W;
    const ch = canvas.height || CAMERA_H;
    for (let i = stamps.length - 1; i >= 0; i--) {
      const st = stamps[i];
      const dist = Math.hypot((pt.x - st.x) * cw, (pt.y - st.y) * ch);
      if (dist <= Math.max(48, st.size * 0.85) && dist < bestDist) {
        bestDist = dist;
        hit = i;
      }
    }
    selectedStamp = hit;
    if (hit >= 0) {
      dragIndex = hit;
      dragPointerId = e.pointerId;
      canvas.setPointerCapture?.(e.pointerId);
    }
    drawFrame();
    render();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (dragIndex < 0 || e.pointerId !== dragPointerId) return;
    const pt = canvasCoords(e);
    const st = stamps[dragIndex];
    if (!st) return;
    st.x = pt.x;
    st.y = pt.y;
    drawFrame();
  });

  const endDrag = (e: PointerEvent) => {
    if (e.pointerId === dragPointerId) {
      dragIndex = -1;
      dragPointerId = null;
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    startSeq += 1;
    frozenSource = null;
    frameLooksBad = false;
    stopPreviewLoop();
    stopStream();
    revokeUpload();
    const url = URL.createObjectURL(file);
    uploadUrl = url;
    const img = new Image();
    img.onload = () => {
      if (disposed || uploadUrl !== url) return;
      uploadImg = img;
      mode = 'upload';
      captured = false;
      saved = false;
      cameraStatus = '';
      root.dataset.spCamMode = mode;
      drawFrame();
      render();
    };
    img.onerror = () => {
      if (uploadUrl === url) revokeUpload();
      toast('Could not load that image. / 这张图片打不开哦', 'gentle');
    };
    img.src = url;
    fileInput.value = '';
  });

  const freezeCurrentSource = () => {
    const sc = document.createElement('canvas');
    sc.width = canvas.width || CAMERA_W;
    sc.height = canvas.height || CAMERA_H;
    const sctx = typeof sc.getContext === 'function' ? sc.getContext('2d') : null;
    if (!sctx) { frozenSource = null; return; }
    drawRawSource(sctx, 0, 0, sc.width, sc.height);
    frozenSource = sc;
  };

  const shootNow = () => {
    clearCountdown();
    if (mode === 'camera' && stream && !captured && sampleVideoUnhealthy()) {
      // 快门瞬间若摄像头已经无信号/纯绿帧，绝不把绿块照片存进相册，直接回退头像并说明原因
      fallbackToAvatar('Camera signal lost before capture — switched to Avatar. Tap Camera to retry. / 拍照时摄像头无信号（绿屏），已切换角色头像，请重试。');
      return;
    }
    freezeCurrentSource();
    captured = true;
    saved = false;
    stopPreviewLoop();
    game.audio.camera();
    drawFrame();
    render();
  };

  const triggerShutter = () => {
    if (saving || countdown > 0) return;
    if (!timerEnabled) {
      shootNow();
      return;
    }
    countdown = 3;
    countdownEl.hidden = false;
    countdownEl.textContent = String(countdown);
    countdownTimer = window.setInterval(() => {
      if (disposed) { clearCountdown(); return; }
      countdown -= 1;
      if (countdown <= 0) {
        shootNow();
      } else {
        countdownEl.textContent = String(countdown);
      }
    }, 1000);
  };

  const saveToAlbum = async () => {
    if (!captured || saving || disposed) return;
    saving = true;
    render();
    try {
      drawFrame();
      const png = await encodeBoundedPng(canvas);
      if (disposed) return;
      const payload = buildCameraSavePayload(game, {
        background: bgId,
        caption,
        stickers: stamps,
        png,
      });
      const ok = await game.do({ type: 'savePhoto', photo: payload });
      if (disposed) return;
      if (!ok) {
        toast('Save failed, please try again. / 保存没成功，请再试一次。', 'gentle');
        return;
      }
      saved = true;
      game.audio.sparkle();
      toast('Saved to Album! / 已存入手机相册！', 'success');
      opts.onSaved();
    } finally {
      saving = false;
      if (!disposed) render();
    }
  };

  const onVisibility = () => {
    if (document.hidden && (stream || mode === 'camera')) {
      startSeq += 1;
      stopPreviewLoop();
      stopStream();
      frameLooksBad = false;
      frozenSource = null;
      captured = false;
      saved = false;
      mode = 'avatar';
      root.dataset.spCamMode = mode;
      drawFrame();
      render();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  const TOOL_TABS: readonly { id: 'bg' | 'frame' | 'sticker'; en: string; zh: string }[] = [
    { id: 'bg', en: 'Scene', zh: '背景' },
    { id: 'frame', en: 'Frame', zh: '相框' },
    { id: 'sticker', en: 'Sticker', zh: '贴纸' },
  ];

  const render = () => {
    if (disposed) return;
    root.dataset.spCamMode = mode;
    statusEl.hidden = !cameraStatus;
    statusEl.textContent = cameraStatus;
    const unlockedStickers = game.s.progress.stickers;
    const selStamp = selectedStamp >= 0 ? stamps[selectedStamp] : null;

    const captionInput = h('input', {
      type: 'text',
      class: 'sp-cam-caption',
      maxlength: 24,
      value: caption,
      placeholder: 'Caption / 写一句标题',
      'aria-label': 'Photo caption 照片标题',
      'data-sp-cam-caption': 'true',
      oninput: (e: Event) => {
        caption = (e.target as HTMLInputElement).value.slice(0, 24);
        drawFrame();
      },
    }) as HTMLInputElement;

    const activeStrip = toolTab === 'bg'
      ? h(
          'div',
          { class: 'sp-cam-strip', role: 'group', 'aria-label': 'Background 背景' },
          ...backgrounds.map((bg) =>
            h(
              'button',
              {
                type: 'button',
                class: `sp-cam-chip${bgId === bg.id ? ' is-active' : ''}`,
                'aria-pressed': String(bgId === bg.id),
                'data-sp-cam-bg': bg.id,
                onclick: () => {
                  bgId = bg.id;
                  void ensureBgLoaded(bg.id);
                  drawFrame();
                  render();
                },
              },
              bg.name,
            ),
          ),
        )
      : toolTab === 'frame'
        ? h(
            'div',
            { class: 'sp-cam-strip', role: 'group', 'aria-label': 'Frame 相框' },
            ...CAMERA_FRAMES.map((f) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `sp-cam-chip${frameId === f.id ? ' is-active' : ''}`,
                  'aria-pressed': String(frameId === f.id),
                  'data-sp-cam-frame': f.id,
                  onclick: () => {
                    frameId = f.id;
                    drawFrame();
                    render();
                  },
                },
                label(f.en, f.zh),
              ),
            ),
          )
        : h(
            'div',
            { class: 'sp-cam-strip', role: 'group', 'aria-label': 'Stickers 贴纸' },
            ...CAMERA_EMOJI_STAMPS.map((st) =>
              h(
                'button',
                {
                  type: 'button',
                  class: 'sp-cam-emoji-btn',
                  'data-sp-cam-emoji': st.id,
                  'aria-label': `${st.labelEn} ${st.labelZh}`,
                  disabled: stamps.length >= CAMERA_MAX_STICKERS,
                  onclick: () => addStamp(st.id),
                },
                st.emoji,
              ),
            ),
            ...unlockedStickers.map((sid) => {
              const def = game.content.raw.scenes.stickers.find((s) => s.id === sid);
              return h(
                'button',
                {
                  type: 'button',
                  class: 'sp-cam-chip',
                  'data-sp-cam-sticker': sid,
                  disabled: stamps.length >= CAMERA_MAX_STICKERS,
                  onclick: () => addStamp(sid),
                },
                def?.name ?? sid,
              );
            }),
          );

    mount(
      root,
      fileInput,
      h('div', { class: 'sp-cam-viewport', 'data-sp-cam-viewport': 'true' }, stage),
      // 输入来源切换（紧凑单行，不占主体排版）
      !captured
        ? h(
            'div',
            { class: 'sp-cam-row' },
            candyBtn(label('Camera', '摄像头'), mode === 'camera' ? 'pink' : 'cream', () => void startCamera(facingMode), {
              class: 'btn-sm sp-cam-btn',
              'aria-pressed': String(mode === 'camera'),
              'data-sp-cam-start': 'true',
            }),
            mode === 'camera'
              ? candyBtn(label('Flip', '翻转'), 'cream', () => void startCamera(facingMode === 'user' ? 'environment' : 'user'), {
                  class: 'btn-sm sp-cam-btn',
                  'data-sp-cam-flip': 'true',
                })
              : null,
            candyBtn(label('Avatar', '角色头像'), mode === 'avatar' ? 'pink' : 'cream', () => {
              startSeq += 1;
              stopPreviewLoop();
              stopStream();
              mode = 'avatar';
              frameLooksBad = false;
              frozenSource = null;
              captured = false;
              saved = false;
              cameraStatus = '';
              drawFrame();
              render();
            }, { class: 'btn-sm sp-cam-btn', 'aria-pressed': String(mode === 'avatar'), 'data-sp-cam-avatar': 'true' }),
            candyBtn(label('Upload', '上传照片'), mode === 'upload' ? 'pink' : 'cream', () => fileInput.click(), {
              class: 'btn-sm sp-cam-btn',
              'aria-pressed': String(mode === 'upload'),
              'data-sp-cam-upload': 'true',
            }),
          )
        : null,
      // 拍照 / 重拍 / 存相册
      h(
        'div',
        { class: 'sp-cam-row sp-cam-action-row' },
        !captured
          ? [
              candyBtn(label(timerEnabled ? '3s On' : '3s Off', timerEnabled ? '倒计时开' : '倒计时关'), timerEnabled ? 'gold' : 'cream', () => {
                timerEnabled = !timerEnabled;
                render();
              }, { class: 'btn-sm sp-cam-btn', 'aria-pressed': String(timerEnabled) }),
              candyBtn(label('Take Photo', '拍照'), 'pink', triggerShutter, {
                class: 'btn-sm sp-cam-btn sp-cam-shutter-btn',
                'data-sp-cam-shutter': 'true',
                disabled: countdown > 0,
              }),
            ]
          : [
              candyBtn(label('Retake', '重拍'), 'cream', () => {
                captured = false;
                saved = false;
                frozenSource = null;
                drawFrame();
                if (mode === 'camera' && stream) tickPreview();
                render();
              }, { class: 'btn-sm sp-cam-btn', disabled: saving }),
              saved
                ? candyBtn(label('Open Album', '打开相册'), 'mint', opts.onOpenAlbum, {
                    class: 'btn-sm sp-cam-btn sp-cam-shutter-btn',
                    'data-sp-cam-album': 'true',
                  })
                : candyBtn(label(saving ? 'Saving…' : 'Save to Album', saving ? '保存中…' : '存入相册'), 'pink', () => void saveToAlbum(), {
                    class: 'btn-sm sp-cam-btn sp-cam-shutter-btn',
                    'data-sp-cam-save': 'true',
                    disabled: saving,
                  }),
            ],
      ),
      // 工具标签页 + 当前一组横向滚动条（把原来 3 整排菜单压缩成 2 行）
      h(
        'div',
        { class: 'sp-cam-tabs', role: 'tablist', 'aria-label': 'Camera tools 相机工具' },
        ...TOOL_TABS.map((t) =>
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              class: `sp-cam-tab${toolTab === t.id ? ' is-active' : ''}`,
              'aria-selected': String(toolTab === t.id),
              'data-sp-cam-tab': t.id,
              onclick: () => {
                if (toolTab !== t.id) {
                  toolTab = t.id;
                  render();
                }
              },
            },
            label(t.en, t.zh),
          ),
        ),
      ),
      activeStrip,
      selStamp && !captured
        ? h(
            'div',
            { class: 'sp-cam-row' },
            candyBtn(label('Smaller', '缩小'), 'cream', () => {
              selStamp.size = clampStampSize(selStamp.size - 16);
              drawFrame();
            }, { class: 'btn-sm sp-cam-btn' }),
            candyBtn(label('Larger', '放大'), 'cream', () => {
              selStamp.size = clampStampSize(selStamp.size + 16);
              drawFrame();
            }, { class: 'btn-sm sp-cam-btn' }),
            candyBtn(label('Remove', '删除'), 'cream', () => {
              stamps.splice(selectedStamp, 1);
              selectedStamp = -1;
              drawFrame();
              render();
            }, { class: 'btn-sm sp-cam-btn' }),
          )
        : null,
      captionInput,
    );
    drawFrame();
    syncCanvasSize();
  };

  void ensureBgLoaded(bgId);
  void ensureAvatarLoaded();
  render();
  syncCanvasSize();
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => syncCanvasSize());
    resizeObserver.observe(stage);
  } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', syncCanvasSize);
  }
  // 默认尝试自动开启摄像头，无权限或无设备时无感回退到角色头像模式
  if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    void startCamera('user');
  }

  return {
    el: root,
    getMode: () => mode,
    dispose() {
      if (disposed) return;
      disposed = true;
      startSeq += 1;
      clearCountdown();
      stopPreviewLoop();
      stopStream();
      revokeUpload();
      frozenSource = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', syncCanvasSize);
      }
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
