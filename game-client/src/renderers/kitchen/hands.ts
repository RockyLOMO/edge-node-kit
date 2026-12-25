import type { ToolGrip } from './utensils';

export interface FirstPersonPalette {
  readonly skin: string;
  readonly edge: string;
  readonly light: string;
  readonly sleeve?: { readonly fill: string; readonly cuff: string; readonly edge: string; readonly length: 'short' | 'mid' | 'long' };
  readonly glove?: { readonly fill: string; readonly edge: string; readonly cuff: string };
}

export interface HandShape { readonly back: string; readonly front: string; readonly gripDepth: number }

/** Local +Y points towards the fingertips. The grip is between opposing pads
 * or at the end of the extended index finger when operating a control. */
export function renderFirstPersonHand(grip: ToolGrip, side: 'left' | 'right', colors: FirstPersonPalette): HandShape {
  const mitt = grip === 'mitt';
  const fill = mitt ? '#e97669' : colors.glove?.fill ?? colors.skin;
  const edge = mitt ? '#a34939' : colors.glove?.edge ?? colors.edge;
  const mirror = (side === 'left' ? -1 : 1) * (grip === 'open' ? -1 : 1);
  const style = `transform="scale(${mirror} 1)" fill="${fill}" stroke="${edge}" stroke-width=".85" stroke-linecap="round" stroke-linejoin="round"`;
  const open = grip === 'open';
  const loose = grip === 'support' || grip === 'cup';
  const light = colors.glove || mitt ? '#fffaf0' : colors.light;
  const nail = (x: number, y: number, angle = 90, size = 1) => colors.glove || mitt ? '' : `
    <g data-k67-nail="" transform="translate(${x} ${y}) rotate(${angle}) scale(${size})" stroke="none">
      <path d="M-1.75 0Q-1.7-1.6.2-1.55Q1.8-1.5 1.8 0T.2 1.55Q-1.7 1.6-1.75 0Z" fill="#ffb5ab" opacity=".45"/>
      <path d="M-1.5.2Q-1.4-1.1.2-1.1Q1.45-1.1 1.45.2Q1.4 1.55.1 1.5Q-1.5 1.45-1.5.2Z" fill="#fff6ec" opacity=".72"/>
      <path d="M.8-.45Q1.3.1.75.95" stroke="#fffdf4" stroke-width=".38" fill="none"/>
    </g>`;
  const cuff = colors.glove || mitt ? `<path d="M-7.1-4Q0-3 7.1-4L7.6-.2Q0 1-7.6-.2Z" fill="${mitt ? '#fff2cd' : colors.glove!.cuff}"/>` : '';
  // At four screen pixels per local unit these edges meet the 54 px wrist.
  // The overlap hides its closing stroke without drawing a second palm outline.
  const wrist = '<path d="M-6.45-1.4H6.45V3H-6.45Z" stroke="none"/>';
  if (grip === 'pinch' || grip === 'handle') {
    // Wrap the far fingers round the object behind its silhouette. Only the
    // two opposing pads should cover the skin of a small fruit.
    const back = `<g data-kitchen-grasp="${grip}" ${style}>${wrist}
      <path d="M-6.75 0C-7 5-10 8-9 14Q-8 18-5 19Q-1 21 3 19
        C7 18 9 15 9 11Q8 6 6.75 0"/>
      <path d="M-8.4 9.5Q-6.8 11.5-4.7 11M-8.7 13Q-6.8 15-4.6 14M-7.7 16Q-6 18-4 17"
        fill="none" stroke-width=".62"/>
      <path d="M-6 6Q-8 9-7.5 12" fill="none" stroke="${light}" stroke-width="1.2" opacity=".75"/>${cuff}</g>`;
    const front = `<g data-kitchen-pads="${grip}" ${style}>
      <path d="M-7 6C-11 10-11.6 16-7.7 20Q-5.1 22-2 21L.9 19.5
        C3.9 18.1 2.6 14.4-.5 15.1L-4 16.2Q-5.7 16.8-5.8 14.5" />
      <path d="M6 2C9.8 6.4 11.9 11 8.1 15.6Q6.3 17.2 4 15.8L.3 13.3
        C-2.7 10.6-.1 7.1 3 8.6L5.3 9.7Q6.3 10 6 8"/>
      ${grip === 'handle' ? '<path d="M-8 10Q-10 13-6 15L-2 15.4Q1 15 0 12L-4 10.3M-6.8 6Q-9 8-6 10.3L-3 10.8Q.4 10.4-1 7.5L-4.4 6.2"/>' : ''}
      <path d="M-8 11Q-10 17-5.7 19.5M7.3 5.5Q9.3 8.5 8.7 12" stroke="${light}" opacity=".85"
        fill="none" stroke-width="1.05"/>${nail(.05,17.4,-20,.9)}${nail(2.4,11.7,33,1.1)}
    </g>`;
    return { back, front, gripDepth: 13 };
  }
  if (grip === 'press') {
    const back = `<g data-kitchen-press="" ${style}>${wrist}
      <path d="M-6.75 0Q-7 4-8.5 7Q-10 10-7.7 12Q-8.4 14-5.4 15Q-4.6 18-2.1 16.4L-2 22.6
        C-2 26 2.2 26 2.4 22.6L3.2 13L6.1 16C8.7 18.7 11 16.1 9.9 13.3Q7 7 6.75 0"/>
      <path d="M-7.7 12L-6.6 9M-5.4 15L-4.8 10M-2.1 16.4L-1.9 11.6M-1.1 18Q0 18.5 1.3 18" fill="none" stroke-width=".55"/>
      <path d="M-5.8 3L-6.7 6M1 14L.7 17" stroke="${light}" opacity=".8" stroke-width="1.1"/>${nail(.2,22.1,90,.83)}${cuff}</g>`;
    return { back, front: '', gripDepth: 23 };
  }
  if (loose) {
    // Four curled fingers wrap behind the vessel. Their staggered outer
    // knuckles stay visible even when the rim covers the tips and palm.
    const back = `<g data-k67-cup="palm" ${style}>${wrist}
      <path d="M-6.75 0C-7.7 1.3-10.8 1.4-12 4Q-14.6 4.9-14.3 8.2
        Q-16.5 10.6-14.1 13.3C-14.4 15.9-12 17.6-9.5 18.7L-5 20.3
        C-1 21.3 1 19.2 3.7 15.9Q8.3 10 6.75 0"/>
      <path d="M-12 4Q-10.3 6.8-7.2 7.8M-14.3 8.2Q-12.6 10.9-8 12.1M-14.1 13.3Q-12 15.1-7.8 16"
        fill="none" stroke-width=".62"/>
      <path d="M-11.5 4Q-10.3 5.9-8.6 6.5M-13.8 8.2Q-12.3 10.3-9.1 11M-13.7 13.3Q-12 14.6-9.4 15"
        fill="none" stroke="#85452e" stroke-width=".68" opacity=".14"/>
      <path d="M-10.2 3.2l1.5.7M-12.7 6.7q.5 1.1 1.7 1.6M-13.5 11q.7 1.1 2 1.4M-12.2 15.6q1 1.1 2.7 1.5"
        fill="none" stroke="${light}" stroke-width=".96" opacity=".77"/>${cuff}</g>`;
    // The heel cups the outer wall below the grip. Only the opposing thumb
    // rolls over the lip, with the nail on its upper face.
    const front = `<g data-k67-cup="thumb" ${style}>
      <path d="M-5 6Q-2 12 1 10L6 8" stroke="#824528" opacity=".22" stroke-width="6.5" fill="none"/>
      <path d="M-8.8 7.8Q-8.4 3.2-5.8 1.7Q-1.2 2.3-3.1 6.4L-.8 9.4-7.6 11Z" stroke="none"/>
      <path d="M-8.8 7.8C-8.7 11.8-6.3 14.8-2.8 15Q-.5 15.1 2.6 13.2L6.6 10.8
        C10.5 8.2 7.6 3.7 3.5 5.8L-.9 8Q-2.7 8.8-3.1 6.4"/>
      <path d="M-7.8 8Q-7.1 13.2-3.2 13.8M-1.5 13.6l1.9-.8" fill="none" stroke="${light}" stroke-width="1.1" opacity=".76"/>
      <path d="M-.3 8.6Q-3.6 7.1-6 4.1Q-3.9 8.7-1.5 9.5L4.6 6.1Q6.8 5.3 7.7 7.2Q6.8 4.4 3.6 5.8Z" fill="#bc6246" opacity=".16" stroke="none"/>
      <path d="M1.1 11.8q1.5-.6 1.8-2M-5.7 8.9q.7 1.1 1.8 1.3" fill="none" stroke-width=".5" opacity=".9"/>
      ${nail(5,8.7,-30,1.16)}</g>`;
    return { back, front, gripDepth: 11 };
  }
  const palm = open
    ? '<path d="M-6.75 0Q-7 3-10 6Q-14 10-12 12Q-10.6 13.8-7.5 10L-6 19Q-6 23-3 21L-2 15L-2 23Q0 26 1.4 23L2 15L3 21Q5 23 6 20L6 14L7 18Q9 20 10 17L9 9Q8.6 5 6.75 0"/>'
    : '<path d="M-6.75 0C-7.5 4-11 8-8 15Q-6 20 0 19.5Q7 19.5 9 15C11 9 7 4 6.75 0"/>';
  const back = `<g ${style}>${wrist}${palm}
    <path d="M-6 2Q-5 7-6 10" fill="none" stroke="${light}" stroke-width="1.2" opacity=".6"/>
    ${open ? nail(-4.3,19,85,.85) + nail(-.2,21,88,.91) + nail(4.4,19,95,.78) + nail(8,16,100,.7) : ''}
    ${mitt ? '<path d="M-6 3l12 10M-8 8l10 9M5 3L-7 13M8 8l-10 9" fill="none" stroke="#fdafa1" stroke-width=".6"/>' : ''}
    ${cuff}</g>`;
  const front = open ? '' : `<g ${style}>
    ${mitt ? '' : `<path d="M7.7 5.3Q6.1 3.4 4.1 4.9L2.4 6.4C.3 8.6 2.1 10.9 4.5 10L8.1 8.7Q9.8 7.3 7.7 5.3Z"/>
      <path d="M8.7 8Q7.1 6.7 4.6 8L1.6 10.1C-.8 12.4 1.3 14.9 4.2 13.8L8.6 12.2Q10.8 10.7 8.7 8Z"/>
      <path d="M9.4 11.6Q7.9 10.1 4.4 11.9L.4 14.8C-1.9 17.1.5 19.4 3.6 18L8.3 15.7Q11.2 14 9.4 11.6Z"/>
      <path d="M8.8 15.3Q7 13.9 4.2 15.4L-.1 18.2C-2.3 20.4.2 22 3.4 21Q8.2 19.9 8.8 15.3Z"/>
      <path d="M6.5 5.4q1.1.4 1.2 1.4M7 8.4q1 .1 1.6 1.1M7.1 11.9q1.4-.4 1.6.6M5.8 16q.9-.4 1.8-.1"
        fill="none" stroke="${light}" opacity=".85" stroke-width=".88"/>
      ${nail(3.2,11.3,148,.78)}${nail(2.1,15.6,149,.9)}${nail(1.9,18.9,154,.84)}
      <path d="M-6 13Q-3 16 .2 11" fill="none" stroke="#8a4831" stroke-width="6.8" opacity=".18"/>`}
    <path d="M-7.2 2.7C-8.3 6-11.8 12-7.5 15.9Q-5.4 18.1-2.2 16.1L1.7 12.6
      C5.3 9.3 1.4 6.1-1.8 8.5L-4.3 10.3Q-5.6 11.1-5.9 9.4"/>
    <path d="M-7.5 8.6Q-9.2 14.5-5.3 15.5" fill="none" stroke="${light}" opacity=".72" stroke-width="1.1"/>
    <path d="M-5.6 13.9q1.6.6 2.8-.8M-3.4 5.6q-1 1.6-1.8 1.7" fill="none" opacity=".82" stroke-width=".5"/>
    ${nail(.1,10.8,-43,1.1)}</g>`;
  return { back, front, gripDepth: 11 };
}
