import { scopeIds, svgUid } from '../uid';

import type { KitchenStation } from '../../../../shared/kitchen/kitchenRecipes';
export type StationKind = KitchenStation;
export const stationSupport: Record<StationKind, readonly [number, number]> = {
  sink: [-239, -35], board: [-174, -36], bowl: [-183, 50], pan: [-244, 99], pot: [-275, 0],
  riceCooker: [-164, 78], blender: [-54, -163], oven: [-164, 65], plate: [-183, 60],
};
export const kitchenCenter = { x: 590, y: 416 } as const;
export const stoveKnob = { x: kitchenCenter.x, y: 712 } as const;
export const lidGrip = [0, -44] as const;

/** One enamel hob for both cooking vessels. Burner ports and flame roots
 * share the same ellipse. The front panel stays clear of the pot's rim. */
function gasStove(on: boolean) {
  const ports = Array.from({ length: 17 }, (_, i) => {
    const a = (i - 8) * Math.PI / 18;
    return { x: Math.sin(a) * 175, y: Math.cos(a) * 85 + 114 };
  });
  const body = `<g data-kitchen-hob="${on ? 'on' : 'off'}" stroke-linejoin="round" stroke-linecap="round">
    <defs>
      <linearGradient id="enamel" x2=".4" y2="1"><stop stop-color="#ecfff8"/><stop offset=".55" stop-color="#aff0d6"/><stop offset="1" stop-color="#82d7bf"/></linearGradient>
      <linearGradient id="fascia" x2="0" y2="1"><stop stop-color="#a9ebd4"/><stop offset="1" stop-color="#59b9a8"/></linearGradient>
      <linearGradient id="ceramic" x2=".4" y2="1"><stop stop-color="#fffef7"/><stop offset=".58" stop-color="#fff4ce"/><stop offset="1" stop-color="#e8b886"/></linearGradient>
      <linearGradient id="fire" x2="0" y2="1"><stop stop-color="#a1faff"/><stop offset=".54" stop-color="#4bd6ff"/><stop offset="1" stop-color="#2673ea"/></linearGradient>
    </defs>
    <rect x="-309" y="261" width="630" height="107" rx="39" fill="#8e4d35" opacity=".22"/>
    ${[-1,1].map(d => `<rect x="${d*231-33}" y="325" width="66" height="38" rx="12" fill="#4f585b" stroke="#474051" stroke-width="4"/>`).join('')}
    <rect x="-315" y="92" width="630" height="254" rx="42" fill="url(#fascia)" stroke="#467f79" stroke-width="5"/>
    <path d="M-253-107Q-246-136-212-136H212Q246-136 253-107L314 185Q323 239 265 239H-265Q-323 239-314 185Z"
      fill="url(#enamel)" stroke="#487f79" stroke-width="5"/>
    <path d="M-296 151L-239-97Q-233-121-199-121H178M-296 201Q-288 224-268 224H244" fill="none" stroke="#f8fff4" stroke-width="6"/>
    <ellipse cy="93" rx="238" ry="132" fill="#569e93" stroke="#498479" stroke-width="4"/>
    <ellipse cy="90" rx="228" ry="124" fill="#434452" stroke="#efedda" stroke-width="5"/>
    <ellipse cy="98" rx="193" ry="110" fill="#32374d" stroke="#73717a" stroke-width="4"/>
    ${ports.map(({x,y}) => `<ellipse cx="${x}" cy="${y}" rx="9" ry="5" fill="#1b263c" stroke="#797d87" stroke-width="2"/>`).join('')}
    ${on ? `<g data-kitchen-flames="" transform="translate(0 199)">
      <ellipse cy="-33" rx="192" ry="50" opacity=".28" fill="#53c8ff"/>
      ${ports.map(({x,y}, i) => `<g transform="translate(${x} ${y-199}) rotate(${(i-8)*-3})">
        <path d="M-11-5Q-14-16 0${i%2 ? '-43' : '-52'}Q3-33 10-17Q17 2 0 3Q-8 3-11-5" fill="url(#fire)" stroke="#44a7ff" stroke-width="2"/>
        <path d="M-6-4Q-6-12 0-23Q12-4 1-2Q-4 0-6-4" fill="#ddffff"/></g>`).join('')}
    </g>` : ''}
    ${[-1,1].map(d => `<g transform="scale(${d} 1)">
      <path d="M201 63L257 84V107L198 94M112 144L151 191L181 178L139 134" fill="#484853" stroke="#383643" stroke-width="6"/>
      <path d="M212 69L248 82M132 155L154 180" stroke="#8f8890" stroke-width="5"/>
      <path d="M-281 263H-173M-281 316H-173" stroke="#d1fff1" opacity=".67" stroke-width="4"/>
      ${[0,1,2,3,4].map(i => `<rect x="${196+i*16}" y="275" width="8" height="30" rx="4" fill="#438a83"/>`).join('')}
    </g>`).join('')}
    <g data-k67-knob="" transform="translate(0 ${stoveKnob.y-kitchenCenter.y})">
      <ellipse cy="5" rx="52" ry="50" fill="#376761" opacity=".54"/>
      <circle r="50" fill="#446267" stroke="#edfff6" stroke-width="4"/>
      <circle r="40" fill="url(#ceramic)" stroke="#714f43" stroke-width="3"/>
      <path d="M-31-10Q-24-32-3-33" fill="none" stroke="white" stroke-width="5"/>
      <g data-kitchen-dial="" transform="rotate(${on ? 55 : 0})">
        <rect x="-11" y="-33" width="22" height="61" rx="10" fill="#f28b89" stroke="#ae564a" stroke-width="3"/>
        <path d="M0-24V-12" stroke="#fff9dc" stroke-width="6"/>
      </g>
    </g>
  </g>`;
  return scopeIds(body, svgUid());
}

/** Separate layers let the palm approach the glass while the fingers close over the knob. */
export function potLid() {
  const glass = `<g data-k67-lid="" stroke-linecap="round">
    <ellipse cy="8" rx="218" ry="129" fill="#6a5550" opacity=".2"/>
    <ellipse rx="216" ry="131" fill="#e1f7f5" fill-opacity=".42" stroke="#4c7479" stroke-width="9"/>
    <ellipse rx="211" ry="127" fill="none" stroke="#f5fffa" stroke-width="5"/>
    <path d="M-185-33Q-137-124 50-108Q-56-109-112-50Q-137-14-185-33" fill="#fffdf6" opacity=".48"/>
    <path d="M-154-47Q-119-87-62-90M147-52Q171-36 176-18" fill="none" stroke="white" stroke-width="8"/>
    <ellipse cx="126" cy="-65" rx="12" ry="8" fill="#537681" stroke="#edfff8" stroke-width="4"/>
    <ellipse cy="-22" rx="78" ry="20" fill="#965b40" opacity=".22"/>
  </g>`;
  const knob = `<g data-kitchen-lid-grip="" transform="translate(${lidGrip.join(' ')})" stroke="#8e493a" stroke-width="4" stroke-linecap="round">
    ${[-1,1].map(side => `<g transform="scale(${side} 1)"><ellipse cx="54" cy="24" rx="22" ry="10" fill="#ecb681"/>
      <path d="M41 0V22Q53 32 68 22V0" fill="#af5d51"/></g>`).join('')}
    <rect x="-75" y="-16" width="150" height="34" rx="17" fill="#e36d62"/>
    <rect x="-74" y="-20" width="148" height="30" rx="15" fill="#f89177"/>
    <path d="M-64-7Q-63-12-53-12H40M52-12H58" fill="none" stroke="#ffddba" stroke-width="5"/>
    <path d="M-41-17V8M41-17V8" stroke="#c35547" stroke-width="3"/>
  </g>`;
  return { glass, knob };
}

export function kitchenBackground(night: boolean): string {
  return scopeIds(`<g aria-hidden="true">
    <defs>
      <linearGradient id="wall" x2=".2" y2="1"><stop stop-color="#fff1d9"/><stop offset="1" stop-color="#f6cbb6"/></linearGradient>
      <linearGradient id="wood" x2=".25" y2="1"><stop stop-color="#ffdf9f"/><stop offset="1" stop-color="#f3b97a"/></linearGradient>
      <linearGradient id="view" x2=".12" y2="1"><stop stop-color="${night ? '#60569b' : '#9edce6'}"/><stop offset="1" stop-color="${night ? '#ae94c1' : '#e5f4d4'}"/></linearGradient>
      <pattern id="tile" width="68" height="34" patternUnits="userSpaceOnUse"><path d="M0 0H68V34H0Z" fill="none" stroke="#fff" stroke-opacity=".44" stroke-width="2"/></pattern>
      <pattern id="gingham" width="34" height="34" patternUnits="userSpaceOnUse"><rect width="34" height="34" fill="#ffe3dc"/><path d="M0 0H17V34H0ZM0 0H34V17H0Z" fill="#e98d9d" opacity=".38"/></pattern>
    </defs>
    <rect width="1180" height="247" fill="url(#wall)"/>
    <rect width="1180" height="247" fill="url(#tile)"/>
    <rect x="30" y="10" width="366" height="201" rx="22" fill="#bb8266" opacity=".24"/>
    <rect x="23" y="0" width="366" height="201" rx="22" fill="#c99171"/>
    <rect x="31" y="6" width="350" height="187" rx="15" fill="url(#view)" stroke="#fff1d1" stroke-width="7"/>
    <path d="M32 158Q102 111 172 159Q235 101 319 156Q345 127 379 149V193H32Z" fill="${night ? '#727f91' : '#aed49a'}"/>
    <path d="M32 173Q117 143 166 181Q257 147 380 180V193H32Z" fill="${night ? '#77829b' : '#8ac29c'}"/>
    <path d="M205 1V196M28 100H385" fill="none" stroke="#f7daa7" stroke-width="10"/>
    <path d="M18 0H394V36Q376 57 353 40Q332 58 308 40Q286 57 265 40Q242 55 219 39Q198 57 173 40Q149 57 128 40Q107 57 87 40Q63 58 44 40Q26 48 18 37Z" fill="url(#gingham)" stroke="#e08895" stroke-width="2.5"/>
    <path d="M444 70H803" stroke="#d0ab82" stroke-width="8" stroke-linecap="round"/>
    <path d="M472 71v56m52-56v58m51-58v65" stroke="#875e45" stroke-width="5" opacity=".54" stroke-linecap="round"/>
    <path d="M465 125q6-8 14 0v24q-8 15-14 0ZM516 127q9-8 17 0v23q-9 15-17 0ZM568 131q8-8 14 0v18q-7 18-14 0Z" fill="#d8a678"/>
    <path d="M840 133h154v64H840Z" fill="#edc19f" stroke="#cf9c76" stroke-width="3"/>
    <path d="M849 154h136m-136 16h136m-136 16h136" stroke="#fff4df" stroke-width="3" opacity=".54"/>
    <path d="M0 185Q301 170 590 179T1180 185V820H0Z" fill="url(#wood)"/>
    <path d="M0 190Q302 176 590 184T1180 190" fill="none" stroke="#a56948" stroke-opacity=".35" stroke-width="4"/>
    <path d="M0 273Q291 258 590 269T1180 275M0 407Q310 388 590 400T1180 408M0 613Q307 587 590 609T1180 614" fill="none" stroke="#b4784d" stroke-width="3" opacity=".24"/>
    <path d="M0 288C46 298 143 297 200 289M70 554c79 6 129 0 192-5M880 532q132 29 299 9M821 655q128 16 222 2M28 757q81-13 173 4" fill="none" stroke="#e2a46c" stroke-width="2.5" opacity=".62" stroke-linecap="round"/>
    <path d="M44 191H177L416 515L176 511Z" fill="#fffad9" opacity="${night ? .06 : .25}"/>
    <g transform="translate(308 153)">
      <ellipse cy="48" rx="69" ry="12" fill="#8c5025" opacity=".17"/>
      <path d="M-45-4L-36 37Q-35 53 0 52Q33 52 37 37L44-4Z" fill="#fff0c9" stroke="#bc8054" stroke-width="3"/>
      <ellipse rx="46" ry="10" fill="#875c36" stroke="#f4cd85" stroke-width="5"/>
      ${[-62,-35,-8,20,46,69].map((a,i) => `<g transform="rotate(${a})"><path d="M0 1Q-27-22-4-63Q28-50 0 1Z" fill="${i%2 ? '#8eb947' : '#66a544'}" stroke="#53863b" stroke-width="2"/><path d="M0 2Q0-24-5-45" fill="none" stroke="#c7df7c" stroke-width="3"/></g>`).join('')}
      <path d="M-9 23Q-14 9-3 14Q2 5 7 15Q21 15 11 24Q12 37 1 31Q-11 38-9 23Z" fill="#eba46a"/><circle cy="22" r="5" fill="#fff3ae"/>
    </g>
    <g transform="translate(830 135)">
      <path d="M-57-24H184" stroke="#986137" stroke-width="12" stroke-linecap="round"/>
      <path d="M-57-26H184" stroke="#f1bc69" stroke-width="6" stroke-linecap="round"/>
      ${[0,67,119].map(x=>`<path d="M${x}-36q-12-6-12 6v23q0 8 8 8h5" stroke="#784626" stroke-width="5" fill="none"/>`).join('')}
      <path d="M-20 0L8-4L23 36Q34 58 7 66Q-11 68-19 48Q-45 45-42 29Q-40 18-27 27Z" fill="url(#gingham)" stroke="#c35d49" stroke-width="3"/>
      <path d="M65 0V37M119 0V37" stroke="#9a6740" stroke-width="9" stroke-linecap="round"/>
      <path d="M51 30H79V60Q64 67 51 60ZM120 29C96 29 100 68 119 68C137 68 140 29 120 29Z" fill="#e4a461" stroke="#985938" stroke-width="3"/>
      <path d="M60 39V54M70 39V54" stroke="#a46d42" stroke-width="3"/>
    </g>
    <path d="M0 685Q280 659 590 676T1180 685V820H0Z" fill="#dd9050" opacity=".23"/>
    <path d="M0 691Q280 665 590 682T1180 691" fill="none" stroke="#fff0c4" stroke-width="5" opacity=".44"/>
  </g>`, svgUid());
}

export function renderKitchenTray(x: number, y: number, width: number, height: number): string {
  return `<g transform="translate(${x} ${y})">
    <ellipse cx="${width / 2}" cy="${height - 3}" rx="${width / 2 - 3}" ry="14" fill="#894c2d" opacity=".17"/>
    <rect y="6" width="${width}" height="${height}" rx="30" fill="#bb784e"/>
    <rect width="${width}" height="${height}" rx="30" fill="#f8bf43" stroke="#a86731" stroke-width="3"/>
    <rect x="10" y="10" width="${width - 20}" height="${height - 20}" rx="23" fill="#ffe288" stroke="#eaa542" stroke-width="2"/>
    <path d="M14 23Q${width / 2} 12 ${width - 14} 23" fill="none" stroke="#fff3d8" stroke-width="2" opacity=".67"/>
  </g>`;
}

type KitchenStationArt = { back: string; front: string };
export function renderKitchenStation(kind: StationKind, heated = false, zoom = 1, leftHanded = false, lidClosed = false): KitchenStationArt {
  const gloss = svgUid();
  const translate = `transform="translate(${kitchenCenter.x} ${kitchenCenter.y}) scale(${zoom})"`;
  const layers = (back: string, front = '', ground = '') => ({
    back: (ground ? `<g data-k67-ground="" ${translate}>${ground}</g>` : '') + `<g ${translate}>${back}</g>`,
    front: `<g ${translate}>${front}</g>`,
  });
  const paths = (fill: string, edge: string) => `<ellipse rx="218" ry="138" fill="${edge}" stroke="#6f493b" stroke-width="6"/>
    <ellipse cy="-6" rx="207" ry="123" fill="${fill}"/><path d="M-189-39Q-164-116-2-125" fill="none" stroke="#fff" stroke-width="6" opacity=".45" stroke-linecap="round"/>`;
  const bowlFront = (fill: string, edge: string) => `<path d="M-217 4A218 134 0 0 0 217 4Q194 149 41 166H-40Q-189 154-217 4Z" fill="${fill}" stroke="${edge}" stroke-width="4"/>
    <path d="M-213 13A216 132 0 0 0 211 13" fill="none" stroke="#fff9e5" stroke-opacity=".77" stroke-width="5"/>`;
  const steam = heated ? '<g data-k66-steam stroke="#fff4da" stroke-opacity=".9" stroke-linecap="round" stroke-width="8" fill="none"><path d="M-126-28q-22-29 0-46t0-40m52 69q-14-29 0-45t0-38M31-38q22-25 0-47t0-34"/></g>' : '';
  const resting = '<ellipse cx="5" cy="148" rx="191" ry="24" fill="#854827" opacity=".18"/>';
  const lid = lidClosed ? '<g data-k67-lid=""><ellipse rx="208" ry="123" fill="#dff3ec" fill-opacity=".55" stroke="#638688" stroke-width="6"/><ellipse cy="-42" rx="40" ry="19" fill="#af6853" stroke="#744232" stroke-width="4"/><path d="M-167-38Q-140-85-61-96" stroke="white" stroke-width="8" fill="none" opacity=".75"/></g>' : '';
  switch (kind) {
    case 'bowl': {
      const flowers = [-1, 0, 1].map(i => `<g transform="translate(${i * 106} ${i ? 111 : 139}) rotate(${-i * 29})">
        ${[0,72,144,216,288].map(a => `<ellipse cy="-10" rx="6.5" ry="9.2" transform="rotate(${a})" fill="#fff8da"/>`).join('')}
        <circle r="6" fill="#eca128"/><path d="M24 0Q32-13 51-7Q43 6 24 0M-24 0Q-32-13-51-7Q-43 6-24 0" fill="#86ac6c"/></g>`).join('');
      return layers(`<defs>
        <linearGradient id="glaze_${gloss}" x2=".65" y2="1"><stop stop-color="#dea048"/><stop offset=".45" stop-color="#fee09a"/><stop offset="1" stop-color="#ffefc2"/></linearGradient>
        <linearGradient id="shell_${gloss}" x2=".9" y2=".25"><stop stop-color="#ffedab"/><stop offset=".45" stop-color="#ffda73"/><stop offset="1" stop-color="#e59137"/></linearGradient>
        </defs><ellipse cy="145" rx="93" ry="20" fill="#fff0c4" stroke="#be7840" stroke-width="4"/>
        <ellipse cy="-14" rx="215" ry="144" fill="#fff4d9" stroke="#71996b" stroke-width="5"/>
        <ellipse cy="-14" rx="205" ry="136" fill="url(#glaze_${gloss})" stroke="#efbf6d" stroke-width="3"/>
        <path d="M-182-75Q-158-127-59-135M128-113Q158-99 170-83" fill="none" stroke="#fffbe1" stroke-width="6" stroke-linecap="round"/>`,
        `<path d="M-215-14C-207 137 204 140 215-14Q196 146 47 159H-47Q-196 144-215-14Z" fill="url(#shell_${gloss})" stroke="#b87637" stroke-width="3"/>
        <path d="M-215-14C-207 137 204 140 215-14" fill="none" stroke="#739b63" stroke-width="10"/>
        <path d="M-212-19C-205 131 202 133 212-19" fill="none" stroke="#fff7df" stroke-width="6"/>${flowers}`, resting);
    }
    case 'board':
      return layers(`<defs><linearGradient id="board_${gloss}" x2=".24" y2="1"><stop stop-color="#ffd5a1"/><stop offset="1" stop-color="#e8a061"/></linearGradient></defs>
        <path d="M-229-145H229Q256-145 256-116V130Q256 158 225 158H-229Q-256 158-256 130V-116Q-256-145-229-145Z" transform="translate(0 12)" fill="#a66c4a"/>
        <rect x="-256" y="-151" width="512" height="304" rx="38" fill="url(#board_${gloss})" stroke="#a66c4a" stroke-width="5"/>
        <rect x="-236" y="-131" width="472" height="263" rx="27" fill="none" stroke="#ad744b" stroke-width="3" opacity=".47"/>
        <path d="M-153-96q102-9 231 0M-208-66q83 4 153 0m27 153q117 4 183-3" stroke="#fff0c5" opacity=".58" fill="none" stroke-width="4" stroke-linecap="round"/>
        <ellipse cx="-205" cy="-97" rx="14" ry="12" fill="#946445" stroke="#f1c197" stroke-width="4"/>`);
    case 'sink':
      return layers(`<rect x="-256" y="-151" width="512" height="307" rx="41" fill="#cedcdd" stroke="#7c9da2" stroke-width="5"/>
        <rect x="-225" y="-119" width="450" height="246" rx="57" fill="#abcbd0" stroke="#748f96" stroke-width="4"/>
        <path d="M-214 39Q-103 98 0 70T214 30v35q-3 48-83 51h-263q-70 0-82-48Z" fill="#c4dadb" opacity=".81"/>
        <ellipse cy="61" rx="30" ry="12" fill="#8ba7ad"/><path d="M-15 61h30M-13 57h26m-17 9h15" stroke="#59767a" stroke-width="2.5"/>
        <path d="M-27-141v-66q1-29 31-29q31 0 31 33v31" fill="none" stroke="#72949b" stroke-width="25" stroke-linecap="round"/>
        <path d="M-29-142v-66q1-29 32-29q31 0 31 33v31" fill="none" stroke="#e4f2f1" stroke-width="14" stroke-linecap="round"/>
        <rect x="-65" y="-168" width="67" height="23" rx="9" fill="#abc2c8" stroke="#77969c" stroke-width="4"/>
        ${heated ? '<path d="M27-166Q22-100 12-37q14 13 37 2Q37-103 44-166Z" fill="#b2ebfc" opacity=".7"/>' : ''}`);
    case 'pan':
      return layers(`<g transform="scale(${leftHanded ? -1 : 1} 1)"><path d="M-151 41L-276 95Q-297 124-257 133L-116 76Z" fill="#db9363" stroke="#8b5539" stroke-width="5"/><path d="M-191 71L-258 101" fill="none" stroke="#ffcb89" stroke-width="5" stroke-linecap="round"/></g>
        ${paths('#55555e', '#939195')}${steam}`,
        '<path d="M-215 3a217 135 0 0 0 430 0l-6 30A217 137 0 0 1-208 32Z" fill="#50505a" stroke="#373240" stroke-width="4"/>', gasStove(heated));
    case 'pot':
      return layers(`${[-1,1].map(d => `<g transform="scale(${d} 1)" stroke-linecap="round" fill="none">
        <path d="M207-25H250Q298 0 250 25H207" stroke="#8d5046" stroke-width="30"/>
        <path d="M207-25H250Q298 0 250 25H207" stroke="#f38b79" stroke-width="21"/>
        <path d="M224-30H250Q258-28 262-24" stroke="#ffd7b3" stroke-width="5"/></g>`).join('')}
        ${paths('#ffe4b7','#eb8570')}${steam}`,
        bowlFront('#f28677','#a45649') + '<path d="M-155 118Q-136 134-111 141" fill="none" stroke="#ffdebb" stroke-width="8" stroke-linecap="round"/>', gasStove(heated));
    case 'riceCooker':
      return layers(`<rect x="-207" y="-165" width="415" height="340" rx="91" fill="#9bd0bc" stroke="#779e90" stroke-width="5"/>
        ${paths('#584b4f', '#cbddd0')}${steam}`,
        `${lid}${bowlFront('#a5cebc', '#6b9182')}<rect x="-37" y="121" width="74" height="42" rx="13" fill="#f7f0d8" stroke="#739286" stroke-width="3"/><circle r="7" cy="141" fill="${heated ? '#e79370' : '#9cc8ad'}"/>`);
    case 'blender':
      return layers(`<ellipse cy="155" rx="158" ry="34" fill="#b67c5d" opacity=".3"/>
        <path d="M-113 36L-134 135Q-133 163-108 169H110Q145 165 133 130L113 36Z" fill="#edaa96" stroke="#ad7165" stroke-width="5"/>
        <path d="M-104-184H102L75 85Q69 107 48 110H-47Q-70 107-77 86Z" fill="#c8e9de" fill-opacity=".79" stroke="#72a79b" stroke-width="6"/>
        <path d="M102-144h43q37 1 34 38l-9 59q-4 29-72 32" fill="none" stroke="#71a49a" stroke-width="17"/>
        <path transform="translate(0 ${lidClosed ? 0 : -27}) rotate(${lidClosed ? 0 : 7})" d="M-112-163h226v-21q0-13-14-14H-95q-17 0-17 14Z" fill="#75baab" stroke="#538f84" stroke-width="5"/>`,
        '<path d="M-96-154L-76 92q1 16 21 18h106" fill="none" stroke="#effff5" stroke-opacity=".9" stroke-width="7"/><circle cx="0" cy="140" r="17" fill="#fff3cb" stroke="#af7b68" stroke-width="4"/>');
    case 'oven':
      return layers(`<rect x="-241" y="-171" width="481" height="331" rx="39" fill="#599e91" stroke="#3e786d" stroke-width="5"/>
        <rect x="-212" y="-105" width="424" height="218" rx="30" fill="${heated ? '#8b584b' : '#605154'}" stroke="#39685f" stroke-width="6"/>
        <rect x="-185" y="-11" width="370" height="99" rx="31" fill="#79756b" stroke="#332e31" stroke-width="5"/>
        <circle cx="145" cy="-137" r="19" fill="#fff1c7" stroke="#48736a" stroke-width="4"/><circle cx="189" cy="-137" r="19" fill="#fff1c7" stroke="#48736a" stroke-width="4"/>${steam}`,
        lidClosed ? `<rect x="-210" y="-104" width="420" height="216" rx="29" fill="#86c0c9" fill-opacity=".27" stroke="#416f68" stroke-width="6"/>
        <path d="M-156 32L-69-63M-106 32L-18-63" stroke="#fff" opacity=".4" stroke-width="14" stroke-linecap="round"/>
        <path d="M-151-77H151" stroke="#f1cb98" stroke-width="18" stroke-linecap="round"/>`
          : '<path d="M-212 104q209 32 424 0v22q-10 34-58 32h-308q-57-4-58-32Z" fill="#77b7a6" stroke="#4d8c7e" stroke-width="4"/>');
    case 'plate':
      return layers(paths('#fff4cf', '#a8c9a7'));
  }
}

