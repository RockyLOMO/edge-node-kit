import type { AlbumRecord } from '../../../core/types';
import type { Game } from '../../../game';
import { escapeSvgText } from '../../../core/home/photoWall';
import { composePhotoSVG } from '../../../renderers/backgrounds';
import { renderSticker } from '../../../renderers/registry';

/** 首页只有元数据。缩略图及相框按需引用同源 PNG，缺少位图时按已校验的外观重绘。 */
export function photoPreview(game: Game, photo: AlbumRecord): string {
  if (!game.play || photo.characterId !== game.play.id) return '';
  if (photo.svg) return photo.svg;
  if (photo.pngRef) {
    const url = game.account.api.photoUrl(photo.characterId, photo.pngRef.sha256);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 400"><image href="${escapeSvgText(url)}" width="320" height="400"/></svg>`;
  }
  if (!photo.look?.appearance || !photo.look.outfit || !Array.isArray(photo.stickers)) return '';
  return composePhotoSVG({ background: photo.background, look: photo.look, expression: photo.expression, pose: photo.pose,
    stickers: photo.stickers, stickerArt: id => renderSticker(game.content, id, { size: 96 }), content: game.content });
}
