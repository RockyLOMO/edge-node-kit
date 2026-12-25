import { FASHION_PHOTO_PROPS } from '../../../../shared/service/fashionWork';
import type { PhotoMark } from '../../core/interaction/fashionOrder';
import type { Content } from '../../core/content';
import { MAKEUP_PORTRAIT } from '../../core/interaction/makeup';
import type { Look, PetRecord } from '../../core/types';
import { renderCharacterSVG } from '../actor/character';
import { renderPetSVG } from '../actor/pets';
import type { CharacterEquippedBagsView } from '../inventory/bagArt';
import { makeupDecor } from './makeupArt';

export type PhotoProp = 'chair' | 'bouquet' | 'balloons';
export const PROPS = FASHION_PHOTO_PROPS as readonly PhotoProp[];
export type Mark = PhotoMark;
export interface Portrait {
  lights: [number, number];
  props: Partial<Record<PhotoProp, { x: number; y: number }>>;
  player: Mark;
  equipment?: CharacterEquippedBagsView;
  guest?: { mark: Mark; look: Look };
  pet?: { mark: Mark; state: PetRecord; held: boolean };
  stars: number;
  trial: boolean;
}
export const portraitMarks: Record<Mark, number> = { left: 65, centre: 160, right: 255 };

export function propArtwork(id: PhotoProp) {
  switch (id) {
    case 'chair': return `<g stroke="#90554b" stroke-width="3" stroke-linejoin="round">
      <path fill="#ffda94" d="M-30 -6L-32 50h9l6 -53M30 -6L32 50h-9l-6 -53"/>
      <path fill="#f5a7a5" d="M-34 0v-58C-39 -92 39 -92 34 -58V0Z"/>
      <path d="M-25 -12L22 -62M25 -12L-22 -62" stroke="#eb7888"/>
      <circle cy="-37" r="5" fill="#ffdf8f"/>
      <rect x="-43" y="-8" width="86" height="19" rx="8" fill="#fce6be"/></g>`;
    case 'bouquet': return `<path d="M-26 -14L-5 35H8L29 -14" fill="#fbdcb5" stroke="#bc835a" stroke-width="2"/>
      <path d="M-30 -38L10 8L30 -40L-5 2Z" fill="#6dad73"/>
      ${['#fa8c98','#ffce70','#ef95bd','#ffdfbd','#df5d81'].map((fill,i) =>
        `<g transform="translate(${i*10-20} ${-23 - (i%2)*13})" stroke="#9f5262" stroke-width="1.6">
        <circle r="12" fill="${fill}"/><path d="M-7 -1Q0 -12 6 0Q0 9 -2 2Z" fill="#fff6e1"/></g>`).join('')}
      <path d="M0 8q-28 -18 -19 5Q-16 20 0 8Q28 -10 19 13Q16 20 0 8" fill="#db537c"/>`;
    case 'balloons': return ['#ff92aa','#85cdde','#ffe198'].map((fill,i) =>
      `<path d="M0 70L${i*26-26} ${i===1?-65:-35}" stroke="#986d85" fill="none"/>
      <g transform="translate(${i*26-26} ${i===1?-65:-35})"><ellipse rx="22" ry="29" fill="${fill}" stroke="#955373" stroke-width="2"/>
        <ellipse cx="-9" cy="-12" rx="5" ry="9" fill="#fff" opacity=".68"/><path d="M0 28l-5 7h10Z" fill="${fill}"/></g>`).join('');
  }
}

/** Composite the live portrait and saved print identically. Coordinates are in the 320 × 400 print. */
export function portraitLayers(plan: Portrait, actor: string, content: Content): string {
  const { x, y, cx, cy, scale } = MAKEUP_PORTRAIT;
  const stars = plan.stars ? `<g transform="translate(${cx} ${cy}) scale(${1 / scale}) translate(${-x} ${-y})">${makeupDecor(plan.stars, 0)}</g>` : '';
  const size = plan.guest || plan.player !== 'centre' ? .55 : plan.pet && !plan.pet.held ? .72 : .88;
  const person = (mark: Mark, art: string, id: string) =>
    `<g data-photo-drag="${id}" transform="translate(${portraitMarks[mark]} 365) scale(${size}) translate(-160 -382)">${art}</g>`;
  const guest = plan.guest ? person(plan.guest.mark, renderCharacterSVG(plan.guest.look, content, {
    expression:'happy', pose:'wave', still:true, shadow:true,
  }).replace(/^<svg[^>]*>/,'').replace(/<\/svg>\s*$/,''), 'guest') : '';
  const def = plan.pet && content.petDef(plan.pet.state.kind);
  const pet = plan.pet && !plan.pet.held && def
    ? `<g data-photo-drag="pet" transform="translate(${portraitMarks[plan.pet.mark] - 39} 296)">${renderPetSVG(plan.pet.state.kind, def,
      { accessory:plan.pet.state.accessory, color:plan.pet.state.color, happy:true, size:78 })}</g>` : '';
  const prop = (key: PhotoProp) => {
    const p = plan.props[key];
    return p ? `<g data-photo-drag="${key}" transform="translate(${p.x} ${p.y})">${propArtwork(key)}</g>` : '';
  };
  const lights = plan.lights.map((power,i) => `<path transform="${i ? 'translate(320 0) scale(-1 1)' : 'translate(0 0)'}"
    d="M0 0H68L291 386H0Z" fill="#fff5b5" opacity="${power * .0018}"/>`).join('');
  const ribbon = plan.trial ? `<g transform="translate(100 372)"><rect width="120" height="20" rx="10" fill="#9b3764"/>
    <text x="60" y="14" fill="white" font-size="12" text-anchor="middle">Try-on · 试穿</text></g>` : '';
  return prop('balloons') + prop('chair') + guest + person(plan.player, actor + stars, 'player') + pet
    + prop('bouquet') + `<g pointer-events="none">${lights}${ribbon}
      <rect x="4" y="4" width="312" height="392" rx="12" fill="none" stroke="#fffdf4" stroke-width="7"/>
      <rect x="8" y="8" width="304" height="384" rx="10" fill="none" stroke="#d08b69" stroke-width="1.6"/></g>`;
}
