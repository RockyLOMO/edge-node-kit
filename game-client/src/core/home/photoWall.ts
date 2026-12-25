/**
 * 照片展示墙的相框引用（43 号 H08）：纯逻辑，小屋渲染和界面共用。
 * - 相框只引用相册里已有的游戏照片（photoId），不另造相册、不生成图片、不请求相机；
 * - 照片被删除或被挤出去时，规则核心把引用清成 null（空相框）。
 */
import type { AlbumRecord, RoomRecord } from '../types';

/** 一面照片展示墙有几个相框 */
export const PHOTO_WALL_FRAMES = 3;
export type PhotoWallFrames = [string | null, string | null, string | null];

/** 把文字放进 SVG 属性里用：转义 & < > " 和换行 */
export function escapeSvgText(text: string): string {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\r\n]+/g, ' ');
}

/** 某一面照片墙三个相框里的照片；这一面墙没挂过照片时返回三个空位 */
export function photoWallFramesOf(room: RoomRecord, instanceId: string): PhotoWallFrames {
  const frames = room.photoWall?.[instanceId];
  return [frames?.[0] ?? null, frames?.[1] ?? null, frames?.[2] ?? null];
}

/**
 * 交给房间渲染的相框内容：实例 id → [{ photo: 快照 SVG（已校验过的存档快照）或 null, label: 无障碍标签 }]。
 * 引用了不在相册里的照片时按空相框画（存档整理时会清掉这种引用，这里只是兜底）。
 */
export function photoFramesForRender(
  room: RoomRecord,
  album: readonly AlbumRecord[],
  preview: (photo: AlbumRecord) => string = photo => photo.svg,
): Record<string, { photo: string | null; label: string }[]> | undefined {
  const byId = new Map(album.map((photo) => [photo.photoId, photo]));
  const out: Record<string, { photo: string | null; label: string }[]> = {};
  for (const placed of room.furniture) {
    const frames = room.photoWall?.[placed.instanceId];
    if (!frames) continue;
    out[placed.instanceId] = frames.map((photoId, index) => {
      const photo = photoId ? byId.get(photoId) : undefined;
      const name = escapeSvgText(photo?.subjectName || '');
      return {
        photo: photo ? preview(photo) : null,
        label: photo ? `Frame ${index + 1}: ${name} / 相框 ${index + 1}：${name}` : `Frame ${index + 1}, empty / 相框 ${index + 1}，空着`,
      };
    });
  }
  return Object.keys(out).length ? out : undefined;
}
