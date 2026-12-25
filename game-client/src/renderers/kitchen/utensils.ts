import type { ContactExtent } from '../../core/interaction/handGeometry';

export type ToolGrip = 'open' | 'pinch' | 'grip' | 'cup' | 'press' | 'support' | 'mitt' | 'handle';

export interface KitchenUtensil {
  readonly en: string;
  readonly zh: string;
  readonly grip: ToolGrip;
  // The origin is the working tip. The hand wraps around this point in local coordinates.
  readonly gripOffset: readonly [number, number];
  /** Half-extents of the immersed head, including its rim and offset. */
  readonly head?: ContactExtent;
  readonly svg: string;
  readonly tip: string;
  readonly handle: string;
}

const wood = '#d19559';
const mint = '#78baab';
const metal = '#e1e5e0';
const utensil = (
  en: string, zh: string, grip: ToolGrip, svg: string, gripOffset: readonly [number, number] = [96, 52],
  head?: ContactExtent,
): KitchenUtensil => {
  const [tip, shaft = ''] = svg.split('<!--shaft-->');
  const handle = shaft + `<circle data-k67-handle="" cx="${gripOffset[0]}" cy="${gripOffset[1]}" r="1" fill="transparent"/>`;
  return { en, zh, grip, gripOffset, head, svg: tip + handle, tip, handle };
};
const handle = `<!--shaft--><path d="M63 30L129 65" stroke="#674632" stroke-width="23" stroke-linecap="round"/><path d="M63 29L129 64" stroke="${mint}" stroke-width="18" stroke-linecap="round"/><path d="M70 28l54 29" stroke="#b8e1ca" stroke-width="3.5" opacity=".81" stroke-linecap="round"/>`;
const spoon = utensil('Wooden Spoon', '木勺', 'grip',
  `<ellipse data-kitchen-spoon-head="" cx="6" cy="3" rx="26" ry="16" transform="rotate(26)" fill="${wood}" stroke="#964e31" stroke-width="3"/>
   <ellipse cx="4" cy="1" rx="19" ry="10" transform="rotate(26)" fill="#efbb7e"/>
   <!--shaft--><path d="M25 9L127 67" stroke="#914e34" stroke-width="17" stroke-linecap="round"/><path d="M25 8L127 66" stroke="#e6ad72" stroke-width="12" stroke-linecap="round"/>`, undefined, { rx: 33, ry: 27 });
const knife = utensil('Round Knife', '圆头刀', 'grip',
  `<path d="M-22 2Q-20-25 8-22L74 19L57 47L-13 18Q-24 12-22 2Z" fill="${metal}" stroke="#778584" stroke-width="3"/>
   <path d="M-18 6Q-13 14 57 42" stroke="#fff9ee" stroke-width="3" fill="none"/>${handle}`);
const whisk = utensil('Whisk', '打蛋器', 'grip',
  `<g data-k67-wire="" fill="none" stroke="#736762" stroke-width="5" stroke-linecap="round">
    <path d="M104-47Q4-59-18-6Q-27 38 104-47Z"/><path d="M104-47Q5-38-10-4Q-18 21 104-47Z"/>
    <path d="M104-47L-6 0M104-47Q-6-18-14 3" stroke="#b8afb0" stroke-width="4"/>
    <path d="M104-49Q4-61-18-8M104-49Q5-40-10-6" stroke="#fff6de" stroke-width="2.2"/>
  </g><!--shaft--><g transform="translate(99 -45) rotate(-25)">
    <rect x="-7" y="-12" width="148" height="24" rx="12" fill="#8bd3b7" stroke="#5e4c3c" stroke-width="4"/>
    <path d="M5-7H117" stroke="#e5f9dc" stroke-width="4" stroke-linecap="round"/>
    <rect x="-10" y="-13" width="19" height="26" rx="4" fill="#cdcbc6" stroke="#726555" stroke-width="3"/>
    <circle cx="127" r="5" fill="#557261"/></g>`, [155, -71], { rx: 20, ry: 16 });
const spatula = utensil('Turner', '锅铲', 'grip',
  `<path d="M-24 5L-10-28L41-2Q48 5 48 15L70 27L65 39L43 28L36 37Z" fill="#c18a62" stroke="#805338" stroke-width="3"/>
   <path d="M-9-13l33 16m-36-8 32 17m-37-9 32 17" stroke="#875c4c" stroke-width="4" stroke-linecap="round"/>${handle}`);
const cup = utensil('Measuring Cup', '量杯', 'handle',
  `<!--shaft--><g data-kitchen-jug="" stroke-linejoin="round" stroke-linecap="round">
    <path d="M0 0L27 4Q82-16 142 3L130 131Q79 150 35 132L23 29Z" fill="#e1f9f9" fill-opacity=".84" stroke="#427d87" stroke-width="5"/>
    <path data-kitchen-fill="" fill="#7bd6f3" stroke="#5ab9dc" stroke-width="2.5" opacity=".92"/>
    <path d="M0 0Q53 21 142 3M39 129Q81 144 128 128" fill="none" stroke="#65969c" stroke-width="4"/>
    <path d="M41 24L47 89M47 101L48 109M49 3Q73-4 108 1" fill="none" stroke="white" stroke-width="7" opacity=".88"/>
    <path d="M116 35H85M115 51H98M114 67H85M113 83H98M112 99H85" stroke="#448c9f" stroke-width="4"/>
  </g><g data-kitchen-jug-handle="" stroke-linecap="round" fill="none">
    <path d="M142 23Q196 7 191 49L185 85Q178 110 135 110" stroke="#397278" stroke-width="23"/>
    <path d="M142 23Q196 7 191 49L185 85Q178 110 135 110" stroke="#70cab9" stroke-width="15"/>
    <path d="M144 19Q175 11 185 23M183 82L186 66" stroke="#d6fff1" stroke-width="4"/>
  </g>`, [188, 63]);

/** The liquid plane stays horizontal in the room while the spout pivots.
 * Intersect that plane with the two sloping walls and then the base. */
export function jugLiquid(tilt: number, amount: number) {
  if (amount >= 1) return '';
  const slope = Math.tan(Math.abs(tilt) * Math.PI / 180);
  const level = Math.max(0, 32 - Math.abs(tilt)) + amount * 83;
  const left = (24 + level * .1) / (1 - slope * .1);
  const rightWall = (140 - level * .09) / (1 + slope * .09);
  const right = slope ? Math.min(rightWall, (130 - level) / slope) : rightWall;
  if (right <= left) return '';
  const y = (x: number) => slope * x + level;
  const base = y(right) >= 129 ? '' : 'L128 130';
  const flow = Math.abs(tilt) >= 22 ? `L25 29L1 1L23 12Q35 17 ${Math.min(left + 14, right)} ${y(left)}` : '';
  return `M${left} ${y(left)}L${right} ${y(right)}${base}Q${(right+left)/2} 139 37 130${flow}Z`;
}
const roller = utensil('Rolling Pin', '擀面杖', 'handle',
  '<!--shaft--><path d="M-104 10h208" stroke="#92592f" stroke-width="20" stroke-linecap="round"/><rect x="-55" y="-13" width="110" height="47" rx="20" fill="#e2ae71" stroke="#9d6841" stroke-width="4"/><path d="M-39-2h78" stroke="#f9d2a0" stroke-width="6"/>', [85, 10]);
const peel = utensil('Peeler', '削皮器', 'grip',
  `<path d="M-22-10Q0-27 19-12L63 30L54 43L17 11Q-7 16-21 6Z" fill="${metal}" stroke="#788784" stroke-width="3"/><path d="M-13-7L11-8" stroke="#899896" stroke-width="5"/>${handle}`);
const hands = utensil('Fingers', '用手拿', 'pinch', '', [0, 0]);

const pitcher = utensil('Pour', '倾倒', 'cup', '', [122, -38]);
const button = (en: string, zh: string) => utensil(en, zh, 'press', '', [0, 0]);
const tools: Readonly<Record<string, KitchenUtensil>> = {
  hand: hands, whisk, knife, peeler: peel, spoon, spatula, rollingPin: roller, measuringCup: cup,
  blender: button('Blender', '搅拌机'), oven: button('Oven', '烤箱'), riceCooker: button('Rice cooker', '电饭煲'),
  mitts: utensil('Oven mitts', '隔热手套', 'mitt', '', [0, 0]),
  flourBag: utensil('Flour bag', '面粉袋', 'cup', '', [45, 32]),
  offsetSpatula: utensil('Offset spatula', '抹刀', 'grip', `<path d="M-37-18Q-41-32-21-28L58 10L68 30L56 38L47 24L-29-5Z" fill="${metal}" stroke="#776861" stroke-width="3"/>${handle}`),
  tongs: utensil('Tongs', '夹子', 'grip', `<path d="M-17 8Q-24 20 0 16L128 67L4-17Q-16-26-14-13" fill="none" stroke="#7b756e" stroke-width="8" stroke-linecap="round"/>${handle}`),
  ladle: utensil('Ladle', '汤勺', 'grip', `<path d="M-30-8Q-23 36 15 25L32 9L72 33" fill="#9daab0" stroke="#646363" stroke-width="4"/><ellipse rx="34" ry="15" fill="#d9e1e0" stroke="#798787" stroke-width="4"/>${handle}`, undefined, { rx: 36, ry: 31 }),
  ricePaddle: utensil('Rice paddle', '饭勺', 'grip', `<path d="M60 39Q35 23 12 31C-46 42-48-45 5-34Q35-31 46 9L70 24Z" fill="#ffefd0" stroke="#aa7f5e" stroke-width="4"/><path d="M-15-8h30M-16 1h33M-16 10h30" stroke="#d6a979" stroke-dasharray="3 5" stroke-width="3"/>${handle}`),
  slottedSpoon: utensil('Slotted spoon', '漏勺', 'grip', `<ellipse rx="39" ry="29" fill="#c8d8d6" stroke="#6d8584" stroke-width="4"/><path d="M-27-11H28M-28 0H28M-27 11H28" stroke="#6d8584" stroke-dasharray="5 6" stroke-width="5"/><path d="M30 15L68 34" stroke="#718b8b" stroke-width="9"/>${handle}`, undefined, { rx: 41, ry: 31 }),
};

export function kitchenUtensil(tool: string, action?: string): KitchenUtensil {
  if (tool === 'hand' && action === 'pour') return pitcher;
  if (tool === 'hand' && (action === 'rotate' || action === 'squeeze')) return button('Press', '按压');
  if (!Object.hasOwn(tools, tool)) throw new Error('Unbound kitchen tool: ' + tool);
  return tools[tool];
}
