/**
 * 实验室走跑参考谱。百分比相位 0 为解剖右脚落地，左脚错开半周期。
 * 每行依次为相位、踝前送量、离地高、脚尖仰角、上臂前摆角、屈肘角。
 * 首尾只存一次，避免跨周期的速度断点。髋高每半周期重复一次。
 */
import type { HumanStrideArm } from './humanGait3d';

type Key = readonly [number, number, number, number, number, number];
const walk: Key[] = [
  [0,28.4,0,13,-35,9], [5,23.8,0,4,-34,9], [9,18.6,0,0,-31,10],
  [17,9.3,0,0,-21,14], [25,0,0,0,-8,14], [30,-5,0,0,4,19],
  [40,-17,0,-4,18,22], [42,-20,0,-6,21,23], [43,-22,0,-7,22,24],
  [50,-35.1,0,-15,24,27], [55,-39,0,-25,23,25], [59,-41.9,0,-32,20,23],
  [60,-41,0,-35,19,22], [67,-33,6,-48,8,20],
  // 越过支撑腿前延迟一点踝前送，防止 67→75 之间过度收膝（步行膝角下限 118°）。
  [72,-22.3,6,-33,-3,16], [75,-12,6,-23,-10,14],
  [80,3,5,-6,-20,13], [90,24,3,7,-31,9], [92,26,2,10,-32,9], [93,27,1.6,12,-33,9],
];
const run: Key[] = [
  [0,19,0,6,-80,57], [12,-1,0,0,-61,50], [25,-31,0,-13,6,105],
  [32,-35,0,-46,17,100], [42,-55,16,-57,33,110], [50,-48,28,-73,25,112],
  [62,-24,36,-78,-5,103], [75,12,30,-54,-68,51], [82,18,31,-32,-84,61],
  [92,30,36,-11,-94,64],
];
const DEG = Math.PI / 180;

// 周期保形三次插值：相邻斜率变号即在关键姿态收速，平段不超调，接地点不会穿地。
function track(keys: readonly (readonly number[])[], column: number, period = 100) {
  const segments = keys.map((point, i) => {
    const next = keys[(i + 1) % keys.length];
    const width = (next[0] - point[0] + period) % period;
    return { t: point[0], value: point[column], width, rate: (next[column] - point[column]) / width };
  });
  const slopes = segments.map(({ rate }, i) => {
    const prev = segments[(i + segments.length - 1) % segments.length].rate;
    return prev * rate <= 0 ? 0 : 2 * prev * rate / (prev + rate);
  });
  return (q: number) => {
    let i = 0;
    while (i + 1 < segments.length && q >= segments[i + 1].t) i++;
    const { t, value, width, rate } = segments[i], u = (q - t) / width;
    const start = slopes[i], end = slopes[(i + 1) % slopes.length];
    return value + width * u * (start + u * (3 * rate - 2 * start - end + u * (start + end - 2 * rate)));
  };
}

function score(keys: Key[], height: number[][]) {
  return {
    strike: keys[0][1], ankle: track(keys, 1), lift: track(keys, 2), pitch: track(keys, 3),
    upper: track(keys, 4), bend: track(keys, 5), height: track(height, 1, 50),
  };
}
const scores = {
  walk: score(walk, [[0,81.3], [5,81], [9,80.65], [17,82.4], [25,84.65], [30,84.4], [42,82.8], [43,82.55]]),
  run: score(run, [[0,80], [12,74], [25,80], [42,86]]),
};

export function sampleStride(kind: 'walk' | 'run', q: number) {
  const running = kind === 'run';
  const s = scores[kind], t = q * 100;
  const upperDeg = s.upper(t);
  const swing = Math.sin(upperDeg * DEG);
  const heading = Math.cos((q - .01) * 2 * Math.PI);
  // 快跑时拳头内收和肘部外展不同步，穿过身体侧线的过程中必须连续。
  const inward = Math.min(1, Math.max(0, (upperDeg + 61) / 56));
  const arm: HumanStrideArm = {
    upperDeg, forearmDeg: upperDeg + s.bend(t), shoulderW: -heading * (running ? 6 : 3.2),
    elbowU: running ? 25 - 5 * swing : 22 - 2 * swing,
    wristU: running ? 28 + (3 * Math.cos(upperDeg * DEG) - 19) * inward ** 2 * (3 - 2 * inward) : 19 - 5 * swing,
  };
  return {
    height: s.height(t % 50), hipW: heading * 2.6, ankleW: s.ankle(t),
    lift: s.lift(t), pitch: s.pitch(t), strike: s.strike, arm,
  };
}
