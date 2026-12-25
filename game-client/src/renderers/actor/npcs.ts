/**
 * 居民头像（100×100）。兔兔、小熊、小猫咪沿用原型造型，补充小公主、小狐狸、小绵羊。
 */
import type { Species } from '../../core/types';

const EYES = (happy: boolean, stroke: string) =>
  happy
    ? `<path d="M33 52 Q38 46 43 52" fill="none" stroke="${stroke}" stroke-width="2.8" stroke-linecap="round"/><path d="M57 52 Q62 46 67 52" fill="none" stroke="${stroke}" stroke-width="2.8" stroke-linecap="round"/>`
    : `<circle cx="38" cy="52" r="4.5" fill="${stroke}"/><circle cx="36.5" cy="50.5" r="1.6" fill="#fff"/><circle cx="62" cy="52" r="4.5" fill="${stroke}"/><circle cx="60.5" cy="50.5" r="1.6" fill="#fff"/>`;

const MOUTH = (happy: boolean) =>
  happy
    ? `<path d="M41 64 Q50 74 59 64 Z" fill="#FB7185" stroke="#BE185D" stroke-width="1.6"/>`
    : `<path d="M44 65 Q50 70 56 65" fill="none" stroke="#BE185D" stroke-width="2.2" stroke-linecap="round"/>`;

export function renderNpcAvatarSVG(species: Species, happy = false, size = 96, npcId?: string): string {
  const open = `<svg width="${size}" height="${size}" viewBox="0 0 100 100" class="npc-svg" role="img" aria-label="小镇居民">`;
  const e = EYES(happy, '#4A1D42');
  const m = MOUTH(happy);
  const blush = `<ellipse cx="30" cy="60" rx="5.5" ry="3.5" fill="#FDA4AF" opacity="0.7"/><ellipse cx="70" cy="60" rx="5.5" ry="3.5" fill="#FDA4AF" opacity="0.7"/>`;
  if (species === 'human' && npcId) {
    if (npcId === 'claire') {
      return `${open}
        <circle cx="50" cy="54" r="38" fill="#FFF1F5"/>
        <path d="M20 76 C22 52, 78 52, 80 76 L80 94 L20 94 Z" fill="#F472B6" stroke="#BE185D" stroke-width="2"/>
        <path d="M40 76 L50 90 L60 76 Z" fill="#FFFFFF"/>
        <path d="M64 82 L66 86 L70 86 L67 89 L68 93 L64 91 L60 93 L61 89 L58 86 L62 86 Z" fill="#FDE047" stroke="#D97706" stroke-width="1"/>
        <path d="M22 56 C18 26, 82 26, 78 56 C78 68, 72 74, 68 74 L32 74 C28 74, 22 68, 22 56 Z" fill="#9A5B3A" stroke="#6B3B22" stroke-width="2"/>
        <circle cx="50" cy="54" r="24" fill="#FFE2CE" stroke="#EAB89B" stroke-width="1.6"/>
        <path d="M24 50 C24 26, 76 26, 76 50 C66 39, 56 37, 48 44 C40 38, 32 40, 24 50 Z" fill="#9A5B3A" stroke="#6B3B22" stroke-width="1.8"/>
        ${e}${blush}${m}
      </svg>`;
    }
    if (npcId === 'leo') {
      return `${open}
        <circle cx="50" cy="54" r="38" fill="#ECFDF5"/>
        <path d="M22 76 C26 62, 74 62, 78 76 L78 94 L22 94 Z" fill="#34D399" stroke="#047857" stroke-width="2"/>
        <rect x="34" y="74" width="32" height="20" rx="5" fill="#10B981" stroke="#FFFFFF" stroke-width="1.6"/>
        <circle cx="50" cy="54" r="24" fill="#F5CFAE" stroke="#D9A077" stroke-width="1.6"/>
        <path d="M24 52 C22 24, 78 24, 76 52 C70 38, 62 42, 54 34 C46 42, 36 36, 24 52 Z" fill="#6D442B" stroke="#452715" stroke-width="1.8"/>
        ${e}<ellipse cx="32" cy="60" rx="4.2" ry="2.4" fill="#FDA4AF" opacity="0.45"/><ellipse cx="68" cy="60" rx="4.2" ry="2.4" fill="#FDA4AF" opacity="0.45"/>${m}
      </svg>`;
    }
    if (npcId === 'ethan') {
      return `${open}
        <circle cx="50" cy="54" r="38" fill="#FFFBEB"/>
        <path d="M22 76 C26 62, 74 62, 78 76 L78 94 L22 94 Z" fill="#FDE68A" stroke="#D97706" stroke-width="2"/>
        <path d="M36 74 L64 74 L66 94 L34 94 Z" fill="#FFFFFF" stroke="#F59E0B" stroke-width="1.5"/>
        <circle cx="50" cy="56" r="24" fill="#FFE2CE" stroke="#EAB89B" stroke-width="1.6"/>
        <path d="M25 52 C22 30, 78 30, 75 52 C68 40, 58 44, 50 38 C42 44, 32 40, 25 52 Z" fill="#3F3F56" stroke="#1E1B2E" stroke-width="1.8"/>
        <path d="M30 34 C24 22, 36 12, 46 16 C50 8, 60 12, 62 18 C72 16, 76 26, 70 34 Z" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2"/>
        <rect x="31" y="30" width="38" height="7" rx="3" fill="#FFFFFF" stroke="#F59E0B" stroke-width="1.4"/>
        ${e}<ellipse cx="32" cy="62" rx="4.2" ry="2.4" fill="#FDA4AF" opacity="0.5"/><ellipse cx="68" cy="62" rx="4.2" ry="2.4" fill="#FDA4AF" opacity="0.5"/>${m}
      </svg>`;
    }
    if (npcId === 'anna') {
      return `${open}
        <circle cx="50" cy="54" r="38" fill="#FDF2F8"/>
        <path d="M22 76 C26 62, 74 62, 78 76 L78 94 L22 94 Z" fill="#C4B5FD" stroke="#7C3AED" stroke-width="2"/>
        <path d="M20 64 C16 26, 84 26, 80 64 C80 78, 70 84, 62 78 L38 78 C30 84, 20 78, 20 64 Z" fill="#F9A8D4" stroke="#DB2777" stroke-width="2"/>
        <circle cx="50" cy="54" r="24" fill="#FFF0E2" stroke="#F3C6AE" stroke-width="1.6"/>
        <path d="M24 52 C24 26, 76 26, 76 52 C66 39, 58 37, 50 45 C42 37, 34 39, 24 52 Z" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.8"/>
        <path d="M50 28 C40 18, 30 22, 35 32 Z M50 28 C60 18, 70 22, 65 32 Z" fill="#EC4899" stroke="#FFFFFF" stroke-width="1.4"/>
        <circle cx="50" cy="28" r="3.6" fill="#FDE047"/>
        ${e}${blush}${m}
      </svg>`;
    }
    if (npcId === 'lily') {
      return `${open}
        <circle cx="50" cy="54" r="38" fill="#F5F3FF"/>
        <path d="M22 76 C26 62, 74 62, 78 76 L78 94 L22 94 Z" fill="#FBCFE8" stroke="#EC4899" stroke-width="2"/>
        <path d="M36 74 Q50 86 64 74" fill="none" stroke="#FDE047" stroke-width="3.2" stroke-dasharray="3 2"/>
        <path d="M68 42 C84 36, 90 54, 82 72 C76 62, 74 52, 68 46 Z" fill="#A78BFA" stroke="#6D28D9" stroke-width="2"/>
        <circle cx="50" cy="54" r="24" fill="#FFE2CE" stroke="#EAB89B" stroke-width="1.6"/>
        <path d="M24 52 C24 26, 76 26, 76 52 C64 40, 56 38, 46 44 C36 40, 30 42, 24 52 Z" fill="#A78BFA" stroke="#6D28D9" stroke-width="1.8"/>
        <ellipse cx="50" cy="27" rx="18" ry="8" transform="rotate(-8 50 27)" fill="#F472B6" stroke="#BE185D" stroke-width="1.6"/>
        ${e}${blush}${m}
      </svg>`;
    }
  }
  switch (species) {
    case 'rabbit':
      return `${open}
        <ellipse cx="34" cy="24" rx="9" ry="22" transform="rotate(-10 34 24)" fill="#FFFFFF" stroke="#F472B6" stroke-width="2.5"/>
        <ellipse cx="34" cy="24" rx="4.5" ry="13" transform="rotate(-10 34 24)" fill="#FFC2DF"/>
        <ellipse cx="66" cy="24" rx="9" ry="22" transform="rotate(10 66 24)" fill="#FFFFFF" stroke="#F472B6" stroke-width="2.5"/>
        <ellipse cx="66" cy="24" rx="4.5" ry="13" transform="rotate(10 66 24)" fill="#FFC2DF"/>
        <circle cx="50" cy="58" r="28" fill="#FFFFFF" stroke="#F472B6" stroke-width="2.5"/>
        ${e}${blush}<circle cx="50" cy="58" r="2.8" fill="#FB7185"/>${m}
      </svg>`;
    case 'bear':
      return `${open}
        <circle cx="26" cy="30" r="12" fill="#D99B66" stroke="#92400E" stroke-width="2.4"/>
        <circle cx="26" cy="30" r="6" fill="#FDE68A"/>
        <circle cx="74" cy="30" r="12" fill="#D99B66" stroke="#92400E" stroke-width="2.4"/>
        <circle cx="74" cy="30" r="6" fill="#FDE68A"/>
        <circle cx="50" cy="56" r="29" fill="#E5AE78" stroke="#92400E" stroke-width="2.4"/>
        <ellipse cx="50" cy="63" rx="13" ry="10" fill="#FFF3D6"/>
        ${e}${blush}<ellipse cx="50" cy="59" rx="4" ry="3" fill="#78350F"/>${m}
      </svg>`;
    case 'kitty':
      return `${open}
        <path d="M22 46 L24 18 L44 32 Z" fill="#FDE68A" stroke="#D97706" stroke-width="2.4" stroke-linejoin="round"/>
        <path d="M78 46 L76 18 L56 32 Z" fill="#FDE68A" stroke="#D97706" stroke-width="2.4" stroke-linejoin="round"/>
        <circle cx="50" cy="56" r="28" fill="#FEF3C7" stroke="#D97706" stroke-width="2.4"/>
        ${e}
        <line x1="16" y1="58" x2="28" y2="59" stroke="#B45309" stroke-width="1.8"/><line x1="17" y1="64" x2="28" y2="63" stroke="#B45309" stroke-width="1.8"/>
        <line x1="84" y1="58" x2="72" y2="59" stroke="#B45309" stroke-width="1.8"/><line x1="83" y1="64" x2="72" y2="63" stroke="#B45309" stroke-width="1.8"/>
        ${blush}<circle cx="50" cy="58" r="2.6" fill="#F43F5E"/>${m}
        <path d="M50 30 L52 35 L57 36 L53 39 L54 44 L50 41.5 L46 44 L47 39 L43 36 L48 35 Z" fill="#F472B6"/>
      </svg>`;
    case 'fox':
      return `${open}
        <path d="M18 50 L10 12 L48 32 Z" fill="#FDBA74" stroke="#C2410C" stroke-width="2.4" stroke-linejoin="round"/>
        <path d="M24 42 L20 22 L40 32 Z" fill="#FFFFFF"/>
        <path d="M82 50 L90 12 L52 32 Z" fill="#FDBA74" stroke="#C2410C" stroke-width="2.4" stroke-linejoin="round"/>
        <path d="M76 42 L80 22 L60 32 Z" fill="#FFFFFF"/>
        <circle cx="50" cy="58" r="28" fill="#FDBA74" stroke="#C2410C" stroke-width="2.4"/>
        <path d="M22 68 C30 82, 70 82, 78 68 C70 74, 60 66, 50 74 C40 66, 30 74, 22 68 Z" fill="#FFFFFF"/>
        ${e}${blush}<ellipse cx="50" cy="60" rx="3.6" ry="2.8" fill="#7C2D12"/>${m}
      </svg>`;
    case 'sheep':
      return `${open}
        <ellipse cx="20" cy="62" rx="8" ry="12" transform="rotate(20 20 62)" fill="#FFF7D6" stroke="#D97706" stroke-width="2.2"/>
        <ellipse cx="80" cy="62" rx="8" ry="12" transform="rotate(-20 80 62)" fill="#FFF7D6" stroke="#D97706" stroke-width="2.2"/>
        ${[
          [24, 34],
          [44, 22],
          [66, 24],
          [82, 40],
          [30, 20],
        ]
          .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="15" fill="#FFFDF5" stroke="#E9D5FF" stroke-width="2"/>`)
          .join('')}
        <circle cx="50" cy="60" r="26" fill="#FFFDF5" stroke="#E9D5FF" stroke-width="2.4"/>
        ${e}${blush}<ellipse cx="50" cy="62" rx="3.4" ry="2.6" fill="#F472B6"/>${m}
      </svg>`;
    default:
      return `${open}
        <circle cx="50" cy="54" r="34" fill="#F9A8D4" opacity="0.35"/>
        <path d="M24 54 C26 30, 74 30, 76 54 C68 42, 58 40, 50 46 C42 40, 32 42, 24 54 Z" fill="#2F2A44"/>
        <circle cx="50" cy="58" r="26" fill="#FFE6D5"/>
        <path d="M24 54 C26 30, 74 30, 76 54 C66 42, 58 40, 50 46 C42 40, 34 42, 24 54 Z" fill="#2F2A44"/>
        <path d="M36 26 L42 12 L50 20 L58 12 L64 26 Z" fill="#FDE047" stroke="#D97706" stroke-width="1.8" stroke-linejoin="round"/>
        ${e}${blush}${m}
      </svg>`;
  }
}
