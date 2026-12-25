import type { EnglishCard } from '../../core/education/englishTopics';
import type { PetDef } from '../../core/types';
import { renderIngredientSVG } from '../kitchen/food';
import { renderPetSVG } from '../actor/pets';

const KITCHEN: Record<string, string> = {
  bowl: '<path d="M9 25H55Q52 52 32 52T9 25Z" fill="#F9A8D4" stroke="#BE185D"/><ellipse cx="32" cy="25" rx="23" ry="8" fill="#FDF2F8" stroke="#BE185D"/>',
  spoon: '<path d="M28 28V55Q32 61 36 55V28" fill="#FBBF24" stroke="#B45309"/><ellipse cx="32" cy="20" rx="11" ry="14" fill="#FDE68A" stroke="#B45309"/>',
  cup: '<path d="M46 24H52Q63 24 58 36Q55 41 46 41" fill="none" stroke="#9333EA" stroke-width="3"/><path d="M14 17H48V44Q48 51 42 51H22Q14 51 14 44Z" fill="#D8B4FE" stroke="#9333EA"/><ellipse cx="31" cy="17" rx="17" ry="6" fill="#FAF5FF" stroke="#9333EA"/>',
  plate: '<ellipse cx="32" cy="34" rx="27" ry="16" fill="#DBEAFE" stroke="#2563EB"/><ellipse cx="32" cy="34" rx="19" ry="10" fill="#FFF" stroke="#60A5FA"/>',
  whisk: '<path d="M35 38L51 54" stroke="#EC4899" stroke-width="8" stroke-linecap="round"/><path d="M36 39Q4 39 9 13Q34 6 39 34M34 35Q12 37 13 15Q33 13 36 34M34 33Q14 28 16 17Q31 17 34 33" fill="none" stroke="#6366F1" stroke-linejoin="round"/>',
  spatula: '<path d="M24 40V57Q31 62 38 57V40" fill="#FBBF24" stroke="#B45309"/><path d="M19 7H45V28Q45 42 33 42H30Q19 42 19 31Z" fill="#F9A8D4" stroke="#BE185D"/>',
  tray: '<rect x="3" y="27" width="58" height="14" rx="7" fill="#FDE68A" stroke="#B45309"/><rect x="10" y="17" width="44" height="34" rx="7" fill="#FFFBEB" stroke="#D97706"/><rect x="15" y="23" width="34" height="22" rx="4" fill="#FDE68A" stroke="#F59E0B"/>',
};

const PLANT_PART: Record<string, string> = {
  leaf: '<path d="M12 50Q10 12 53 12Q56 54 20 50Z" fill="#86EFAC" stroke="#16A34A"/><path d="M10 54L42 25M27 39L25 24M32 34L46 41" fill="none" stroke="#16A34A"/>',
  stem: '<circle cx="32" cy="11" r="8" fill="#F9A8D4"/><path d="M32 18V57" stroke="#059669" stroke-width="7" stroke-linecap="round"/><path d="M31 35Q16 35 16 25Q29 25 31 35ZM34 45Q49 45 49 33Q38 33 34 45Z" fill="#A7F3D0"/>',
  soil: '<path d="M5 45Q14 29 24 32Q35 17 44 31Q53 32 59 45Q33 54 5 45Z" fill="#D97748" stroke="#92400E"/><path d="M17 43L22 41M29 38L33 36M44 42L48 43" stroke="#FED7AA" stroke-linecap="round"/>',
  petals: '<path d="M10 25Q5 8 20 10Q36 10 31 31Q16 32 10 25ZM34 32Q37 11 51 16Q65 21 52 37Q42 44 34 32ZM20 48Q22 33 34 38Q48 42 39 56Q27 62 20 48Z" fill="#FDA4AF" stroke="#E11D48"/>',
};

const CLOUD = '<path d="M12 36A9 9 0 0 1 21 25A12 12 0 0 1 43 24A10 10 0 0 1 53 36Z" fill="#E0F2FE" stroke="#7DD3FC"/>';
const WEATHER: Record<string, string> = {
  sunny: '<path d="M32 4V13M32 51V60M4 32H13M51 32H60M12 12L18 18M46 46L52 52M12 52L18 46M46 18L52 12" stroke="#F59E0B" stroke-linecap="round"/><circle cx="32" cy="32" r="14" fill="#FDE047" stroke="#F59E0B"/>',
  cloudy: '<path d="M27 27Q25 15 38 15Q44 8 50 15Q60 15 60 27Z" fill="#C4B5FD" stroke="#A78BFA"/>' + CLOUD,
  rainy: CLOUD + '<path d="M21 42L17 52M33 42L29 52M45 42L41 52" stroke="#2563EB" stroke-linecap="round"/>',
  snowy: CLOUD + '<path d="M17 46H25M21 42V50M29 53H37M33 49V57M41 46H49M45 42V50" stroke="#60A5FA" stroke-linecap="round"/>',
};

function position(word: string): string {
  const [x, y] = word === 'left' ? [8, 34] : word === 'right' ? [56, 34] : word === 'in' ? [32, 28] : [32, 52];
  return `<path d="M18 31H46L43 42H21Z" fill="#FDE68A" stroke="#D97706"/><path d="M22 31Q22 14 32 14Q42 14 42 31" fill="none" stroke="#D97706"/><circle cx="${x}" cy="${y}" r="5" fill="#FB7185" stroke="#BE185D"/>`;
}

function quantity(word: string): string {
  const count = ['one', 'two', 'three', 'four'].indexOf(word) + 1;
  const star = '<path d="M0 -9L3 -3L9 -2L5 3L6 9L0 6L-6 9L-5 3L-9 -2L-3 -3Z" fill="#FDE047" stroke="#D97706"/>';
  const centers = count === 1 ? [[32, 32]] : count === 2 ? [[18, 32], [46, 32]] : [[18, 18], [46, 18], [18, 46], [46, 46]];
  return centers.slice(0, count).map(([x, y]) => `<g transform="translate(${x} ${y})">${star}</g>`).join('');
}

export function renderEnglishCardSVG(card: EnglishCard, en: string, zh: string, rabbit?: PetDef): string {
  if (card.picture === 'fruit') return renderIngredientSVG(card.word, en, zh, 66);
  if (card.picture === 'pet' && rabbit) {
    const action = card.word === 'eat' ? 'feed' : card.word === 'wash' ? 'wash' : card.word === 'sleep' ? 'sleep' : 'play';
    return renderPetSVG('rabbit', rabbit, { action, happy: true, size: 76 });
  }
  const body = card.picture === 'kitchen' ? KITCHEN[card.word] : card.picture === 'weather' ? WEATHER[card.word] :
    card.picture === 'position' ? position(card.word) : card.picture === 'plantPart' ? PLANT_PART[card.word] : quantity(card.word);
  return `<svg viewBox="0 0 64 64" width="72" height="72" stroke-width="2" aria-hidden="true">${body}</svg>`;
}
