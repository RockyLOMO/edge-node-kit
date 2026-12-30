/** 这是定妆细节，不占衣柜槽位。实际物品、发型和发色仍由原 outfit 管理。 */
export const FACE_DETAILS = ['square', 'half-moon', 'round', 'oval', 'freckles', 'brows', 'temples'] as const;
export const STYLE_DETAILS = [
  'star', 'bow', 'scissors', 'leaf', 'diamond', 'berry', 'petal', 'button', 'visor', 'brim', 'gingham',
  'wheat', 'tie', 'kite', 'scarf', 'cornflower', 'pearl', 'checks',
] as const;
export const HAIR_DETAILS = ['silver', 'snow', 'copper', 'split', 'chestnut'] as const;

export interface ResidentStyle {
  readonly face?: typeof FACE_DETAILS[number];
  readonly accessory?: typeof STYLE_DETAILS[number];
  readonly hair?: typeof HAIR_DETAILS[number];
}

export function validResidentStyle(value: unknown): value is ResidentStyle {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return fields.length > 0 && fields.every(([key, v]) =>
    key === 'face' ? FACE_DETAILS.includes(v) : key === 'accessory' ? STYLE_DETAILS.includes(v)
      : key === 'hair' && HAIR_DETAILS.includes(v));
}
