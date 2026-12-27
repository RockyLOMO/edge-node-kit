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

function traceCutoutPath(ctx: CanvasRenderingContext2D, frame: CameraFrameId): void {
  const cx = CAMERA_W / 2;
  const cy = CAMERA_H * 0.44;
  ctx.beginPath();
  if (frame === 'circle') {
    ctx.arc(cx, cy, 200, 0, Math.PI * 2);
  } else if (frame === 'polaroid') {
    const x = cx - 208;
    const y = cy - 208;
    const w = 416;
    const h = 416;
    const r = 18;
    ctx.roundRect(x, y, w, h, r);
  } else if (frame === 'mirror') {
    ctx.ellipse(cx, cy, 178, 226, 0, 0, Math.PI * 2);
  } else if (frame === 'heart') {
    const s = 14.5;
    const topY = cy - 12;
    ctx.moveTo(cx, topY + 13 * s);
    ctx.bezierCurveTo(cx - 19 * s, topY + 2 * s, cx - 18 * s, topY - 14 * s, cx, topY - 5 * s);
    ctx.bezierCurveTo(cx + 18 * s, topY - 14 * s, cx + 19 * s, topY + 2 * s, cx, topY + 13 * s);
    ctx.closePath();
  } else {
    const spikes = 5;
    const outer = 224;
    const inner = 104;
    let rot = (Math.PI / 2) * 3;
    ctx.moveTo(cx, cy - outer);
    for (let i = 0; i < spikes; i++) {
      ctx.lineTo(cx + Math.cos(rot) * outer, cy + Math.sin(rot) * outer);
      rot += Math.PI / spikes;
      ctx.lineTo(cx + Math.cos(rot) * inner, cy + Math.sin(rot) * inner);
      rot += Math.PI / spikes;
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

  const stamps: StickerPlacement[] = [];
  let selectedStamp = -1;
  let dragIndex = -1;
  let dragPointerId: number | null = null;

  let stream: MediaStream | null = null;
  let uploadUrl: string | null = null;
  let uploadImg: HTMLImageElement | null = null;
  let avatarImg: HTMLImageElement | null = null;
  let countdownTimer: number | null = null;
  let rafId: number | null = null;

  const bgCache = new Map<string, HTMLImageElement>();
  const stickerImgCache = new Map<string, HTMLImageElement>();

  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;

  const canvas = document.createElement('canvas');
  canvas.width = CAMERA_W;
  canvas.height = CAMERA_H;
  canvas.className = 'sp-cam-canvas';
  canvas.setAttribute('aria-label', 'Camera preview 相机预览');

  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  const stage = h('div', { class: 'sp-cam-stage' }, canvas);
  const countdownEl = h('div', { class: 'sp-cam-countdown', hidden: true });
  stage.append(countdownEl);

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

  const stopStream = () => {
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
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

  const drawFrame = () => {
    if (!ctx || disposed) return;
    ctx.clearRect(0, 0, CAMERA_W, CAMERA_H);

    // 1. 游戏背景层
    const bgImg = bgCache.get(bgId);
    if (bgImg) {
      ctx.drawImage(bgImg, 0, 0, CAMERA_W, CAMERA_H);
    } else {
      const grad = ctx.createLinearGradient(0, 0, 0, CAMERA_H);
      grad.addColorStop(0, '#FFE4F2');
      grad.addColorStop(1, '#EDE9FE');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, CAMERA_W, CAMERA_H);
    }

    // 2. 拍立得白底相框（在剪裁区后面垫一层）
    if (frameId === 'polaroid') {
      ctx.save();
      ctx.fillStyle = '#FFFFFF';
      ctx.shadowColor = 'rgba(157, 23, 77, 0.22)';
      ctx.shadowBlur = 24;
      ctx.shadowOffsetY = 8;
      ctx.beginPath();
      ctx.roundRect(CAMERA_W / 2 - 234, CAMERA_H * 0.44 - 234, 468, 560, 22);
      ctx.fill();
      ctx.restore();
    }

    // 3. 剪裁区：摄像头 / 角色头像 / 上传照片
    ctx.save();
    traceCutoutPath(ctx, frameId);
    ctx.clip();
    ctx.fillStyle = '#FFF7FB';
    ctx.fillRect(0, 0, CAMERA_W, CAMERA_H);
    const boxX = CAMERA_W / 2 - 230;
    const boxY = CAMERA_H * 0.44 - 230;
    const boxS = 460;
    if (mode === 'camera' && stream && video.readyState >= 2) {
      drawCover(ctx, video, video.videoWidth || 640, video.videoHeight || 640, boxX, boxY, boxS, boxS, facingMode === 'user');
    } else if (mode === 'upload' && uploadImg) {
      drawCover(ctx, uploadImg, uploadImg.naturalWidth, uploadImg.naturalHeight, boxX, boxY, boxS, boxS, false);
    } else if (avatarImg) {
      ctx.drawImage(avatarImg, CAMERA_W / 2 - 200, CAMERA_H * 0.44 - 200, 400, 500);
    }
    ctx.restore();

    // 4. 绘本描边
    ctx.save();
    traceCutoutPath(ctx, frameId);
    ctx.lineWidth = frameId === 'polaroid' ? 6 : 12;
    ctx.strokeStyle = frameId === 'polaroid' ? '#FBCFE8' : '#FFFFFF';
    ctx.stroke();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#F472B6';
    ctx.stroke();
    ctx.restore();

    // 5. Emoji 与已解锁贴纸
    stamps.forEach((st, idx) => {
      const x = st.x * CAMERA_W;
      const y = st.y * CAMERA_H;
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

    // 6. 底部/拍立得标题缎带
    const safeCaption = sanitizePhotoCaption(caption, '');
    if (safeCaption) {
      ctx.save();
      ctx.font = '700 28px "Microsoft YaHei","PingFang SC",sans-serif';
      const tw = Math.min(480, ctx.measureText(safeCaption).width + 52);
      const ry = frameId === 'polaroid' ? CAMERA_H * 0.44 + 244 : CAMERA_H - 96;
      ctx.fillStyle = frameId === 'polaroid' ? 'transparent' : 'rgba(255,255,255,0.92)';
      ctx.beginPath();
      ctx.roundRect(CAMERA_W / 2 - tw / 2, ry, tw, 52, 26);
      ctx.fill();
      if (frameId !== 'polaroid') {
        ctx.strokeStyle = '#F9A8D4';
        ctx.lineWidth = 3;
        ctx.stroke();
      }
      ctx.fillStyle = '#9D174D';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(safeCaption, CAMERA_W / 2, ry + 26, tw - 24);
      ctx.restore();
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
    rafId = requestAnimationFrame(tickPreview);
  };

  const startCamera = async (nextFacing = facingMode) => {
    facingMode = nextFacing;
    stopPreviewLoop();
    stopStream();
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      mode = 'avatar';
      cameraStatus = 'Device camera unavailable — using Avatar mode. / 当前设备无摄像头，已切换角色头像模式。';
      root.dataset.spCamMode = mode;
      render();
      return;
    }
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode, width: { ideal: 640 }, height: { ideal: 640 } },
        audio: false,
      });
      if (disposed) {
        for (const t of media.getTracks()) t.stop();
        return;
      }
      stream = media;
      video.srcObject = media;
      await video.play().catch(() => undefined);
      mode = 'camera';
      cameraStatus = '';
      root.dataset.spCamMode = mode;
      render();
      tickPreview();
    } catch {
      if (disposed) return;
      mode = 'avatar';
      cameraStatus = 'Camera permission declined — using Avatar mode. / 未开启摄像头权限，已切换角色头像模式。';
      root.dataset.spCamMode = mode;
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
    for (let i = stamps.length - 1; i >= 0; i--) {
      const st = stamps[i];
      const dist = Math.hypot((pt.x - st.x) * CAMERA_W, (pt.y - st.y) * CAMERA_H);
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

  const shootNow = () => {
    clearCountdown();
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
    if (document.hidden && stream) {
      stopPreviewLoop();
      stopStream();
      mode = 'avatar';
      root.dataset.spCamMode = mode;
      render();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  const render = () => {
    if (disposed) return;
    root.dataset.spCamMode = mode;
    const unlockedStickers = game.s.progress.stickers;
    const selStamp = selectedStamp >= 0 ? stamps[selectedStamp] : null;

    const captionInput = h('input', {
      type: 'text',
      class: 'sp-cam-caption',
      maxlength: 24,
      value: caption,
      placeholder: 'Caption (max 24 chars) / 写一句标题',
      'aria-label': 'Photo caption 照片标题',
      'data-sp-cam-caption': 'true',
      oninput: (e: Event) => {
        caption = (e.target as HTMLInputElement).value.slice(0, 24);
        drawFrame();
      },
    }) as HTMLInputElement;

    mount(
      root,
      fileInput,
      h('p', { class: 'sp-cam-privacy' }, label('Photos are composed locally on your device.', '相机仅在本地合成自拍，不会上传原始视频流。')),
      cameraStatus ? h('p', { class: 'muted small', style: 'text-align:center;margin:0' }, cameraStatus) : null,
      stage,
      // 输入来源切换
      !captured
        ? h(
            'div',
            { class: 'sp-cam-row' },
            candyBtn(label('Start Camera', '开启摄像头'), mode === 'camera' ? 'pink' : 'cream', () => void startCamera(facingMode), {
              class: 'btn-sm',
              'data-sp-cam-start': 'true',
            }),
            mode === 'camera'
              ? candyBtn(label('Flip', '切换镜头'), 'cream', () => void startCamera(facingMode === 'user' ? 'environment' : 'user'), {
                  class: 'btn-sm',
                  'data-sp-cam-flip': 'true',
                })
              : null,
            candyBtn(label('Avatar', '角色头像'), mode === 'avatar' ? 'pink' : 'cream', () => {
              stopPreviewLoop();
              stopStream();
              mode = 'avatar';
              cameraStatus = '';
              drawFrame();
              render();
            }, { class: 'btn-sm', 'data-sp-cam-avatar': 'true' }),
            candyBtn(label('Upload', '上传照片'), mode === 'upload' ? 'pink' : 'cream', () => fileInput.click(), {
              class: 'btn-sm',
              'data-sp-cam-upload': 'true',
            }),
          )
        : null,
      // 拍照 / 重拍 / 存相册
      h(
        'div',
        { class: 'sp-cam-row' },
        !captured
          ? [
              candyBtn(label(timerEnabled ? '3s Timer: ON' : '3s Timer: OFF', timerEnabled ? '3秒倒计时：开' : '3秒倒计时：关'), timerEnabled ? 'gold' : 'cream', () => {
                timerEnabled = !timerEnabled;
                render();
              }, { class: 'btn-sm', 'aria-pressed': String(timerEnabled) }),
              candyBtn(label('Take Photo', '拍照'), 'pink', triggerShutter, {
                class: 'btn-sm',
                'data-sp-cam-shutter': 'true',
                disabled: countdown > 0,
              }),
            ]
          : [
              candyBtn(label('Retake', '重拍'), 'cream', () => {
                captured = false;
                saved = false;
                drawFrame();
                if (mode === 'camera' && stream) tickPreview();
                render();
              }, { class: 'btn-sm', disabled: saving }),
              saved
                ? candyBtn(label('Open Album', '打开相册'), 'mint', opts.onOpenAlbum, {
                    class: 'btn-sm',
                    'data-sp-cam-album': 'true',
                  })
                : candyBtn(label(saving ? 'Saving…' : 'Save to Album', saving ? '保存中…' : '存入相册'), 'pink', () => void saveToAlbum(), {
                    class: 'btn-sm',
                    'data-sp-cam-save': 'true',
                    disabled: saving,
                  }),
            ],
      ),
      // 游戏背景
      h(
        'div',
        { class: 'sp-cam-strip', role: 'group', 'aria-label': 'Background 背景' },
        ...backgrounds.map((bg) =>
          h(
            'button',
            {
              type: 'button',
              class: `sp-cam-chip${bgId === bg.id ? ' is-active' : ''}`,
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
      ),
      // 创意相框
      h(
        'div',
        { class: 'sp-cam-strip', role: 'group', 'aria-label': 'Frame 相框' },
        ...CAMERA_FRAMES.map((f) =>
          h(
            'button',
            {
              type: 'button',
              class: `sp-cam-chip${frameId === f.id ? ' is-active' : ''}`,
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
      ),
      // Emoji 与解锁贴纸
      h(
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
      ),
      selStamp && !captured
        ? h(
            'div',
            { class: 'sp-cam-row' },
            candyBtn(label('Smaller', '缩小'), 'cream', () => {
              selStamp.size = clampStampSize(selStamp.size - 16);
              drawFrame();
            }, { class: 'btn-sm' }),
            candyBtn(label('Larger', '放大'), 'cream', () => {
              selStamp.size = clampStampSize(selStamp.size + 16);
              drawFrame();
            }, { class: 'btn-sm' }),
            candyBtn(label('Remove', '删除'), 'cream', () => {
              stamps.splice(selectedStamp, 1);
              selectedStamp = -1;
              drawFrame();
              render();
            }, { class: 'btn-sm' }),
          )
        : null,
      captionInput,
    );
    drawFrame();
  };

  void ensureBgLoaded(bgId);
  void ensureAvatarLoaded();
  render();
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
      clearCountdown();
      stopPreviewLoop();
      stopStream();
      revokeUpload();
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
