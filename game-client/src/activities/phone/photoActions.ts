import type { AlbumRecord } from '../../core/types';
import type { Game } from '../../game';
import { photoWallFramesOf } from '../../core/home/photoWall';
import { mapIdOfRoomId } from '../../core/interaction/location';
import { TryOnSession } from '../../core/interaction/tryOn';
import { physicalOfSave } from '../../core/inventory/inventory';
import { downloadBlob, h, mount } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn } from '../../ui/feedback';
import { openOutfitPresetsModal } from '../../ui/actor/outfitPresets';
import { photoPng } from '../../ui/scene/save/photoExport';
import { photoPreview } from '../../ui/scene/save/photoPreview';

/** A fixed, in-game postcard is just an album reference for this character's play session.
 * Deliberately never passes through the message / model / upload path. */
const localCards = new WeakMap<NonNullable<Game['play']>, Map<string, string>>();
export function cardFor(game: Game, npcId: string) {
  const play = game.play;
  const photoId = play && localCards.get(play)?.get(npcId);
  return photoId && game.s.album.some(p => p.photoId === photoId && p.characterId === play?.id) ? photoId : undefined;
}

export async function exportPhoto(game: Game, photo: AlbumRecord, url?: string | null): Promise<boolean> {
  const play = game.play;
  if (!play || photo.characterId !== play.id) return false;
  const filename = (photo.subjectName || 'Starry Town') + '.png';
  if (url) {
    const anchor = h('a', { href:url, download:filename, rel:'noopener' });
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    return true;
  }
  const png = photo.png ?? await photoPng(photoPreview(game,photo));
  return !!png && game.play === play && downloadBlob(filename,png);
}

export function photoActions(game: Game, photo: AlbumRecord,
  contacts: readonly { nameEn:string; nameZh:string; npcId:string }[] = []) {
  const play = game.play;
  const label = (en:string,zh:string) => bilingual(en,zh,game.s.settings.languageMode);
  const el = h('div', { class:'sp-detail-actions' });
  const content = h('div', { class:'sp-detail-actions' });
  const live = () => play && play === game.play && photo.characterId === play.id && game.s.album.some(p => p.photoId === photo.photoId);
  const save = () => {
    if (!live()) return;
    const owned = new Set(game.s.inventory.ownedItems);
    const trial = new TryOnSession({ look:photo.look, owned, item:id => game.content.item(id), physical:physicalOfSave(game.s) });
    const outfit = trial.wearOwned(game.s.profile.outfit,owned);
    openOutfitPresetsModal(game, {
      getOutfit:() => outfit,
      applyOutfit:next => live() && game.do({ type:'setOutfit',subject:'self',outfit:next }),
    });
  };
  const wall = () => {
    if (!live()) return;
    const room = game.s.rooms.find(r => mapIdOfRoomId(r.roomId) === 'home');
    const walls = room?.furniture.filter(f => f.furnitureId === 'photo_wall') ?? [];
    if (!room || !walls.length) {
      mount(content,label('Place a photo wall at home first.', '先在家里放一面照片墙。'));
      return;
    }
    mount(content,...walls.map(({ instanceId },i) =>
      h('div', { class:'sp-detail-actions' }, label('Wall ' + (i+1),'照片墙 ' + (i+1)),
        ...photoWallFramesOf(room,instanceId).map((id,frame) => {
          const current = id === photo.photoId;
          const btn = candyBtn(label((current ? 'Remove ' : id ? 'Replace ' : 'Frame ') + (frame+1),
            (current ? '取下' : id ? '替换' : '相框') + (frame+1)),current ? 'pink':'cream',async () => {
              if (!live()) return;
              btn.disabled = true;
              const ok = await game.do({ type:'setPhotoFrame',room:'home',instanceId,frame,photoId:current ? null : photo.photoId });
              if (ok && live()) { game.audio.sparkle(); wall(); }
              else btn.disabled = false;
            }, { 'data-photo-frame':String(frame) });
          return btn;
        }))));
  };
  const cards = () => mount(content, label('In this visit only · No upload', '本次游玩可见，照片不会发送到聊天'),
    ...contacts.map(c => candyBtn(label(c.nameEn,c.nameZh),'cream',() => {
      if (!live() || !play) return;
      const cards = localCards.get(play) ?? new Map<string,string>();
      cards.set(c.npcId,photo.photoId);
      localCards.set(play,cards);
      mount(content,label('A little memory for ' + c.nameEn + ' ♡', '纪念卡已放在' + c.nameZh + '的联系人页面。'));
    }, { 'data-photo-postcard':c.npcId })));
  mount(el, photo.sceneId === 'boutique' ? candyBtn(label('Keep owned pieces','收藏已拥有的搭配'),'cream',save,{ 'data-photo-preset':'' }) : null,
    candyBtn(label('Photo wall','挂到家中相框'),'cream',wall,{ 'data-photo-wall':'' }),
    contacts.length ? candyBtn(label('Postcard','纪念卡'),'cream',cards,{ 'data-photo-card':'' }) : null,
    content);
  return el;
}
