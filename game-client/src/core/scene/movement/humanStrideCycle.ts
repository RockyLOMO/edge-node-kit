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
const pushOff: Key = [32,-39,0,-46,17,100];
const rear: Key = [42,-55,16,-57,33,110];
const front: Key = [92,30,36,-11,-94,64];
const run: Key[] = [
  [0,24,0,6,-80,57], [12,-1,0,0,-61,50], [25,-31,0,-13,6,105],
  pushOff, rear, [50,-48,28,-73,25,112],
  [62,-24,36,-78,-5,103], [75,12,30,-54,-68,51], [82,18,31,-32,-84,61],
  front,
];
const DEG = Math.PI / 180;
const WALK_ARM_GAIN = .8;

// 起止切线以整个插值区间为单位。
function hermite(value: number, delta: number, start: number, end: number, u: number) {
  return value + u * (start + u * (3 * delta - 2 * start - end + u * (start + end - 2 * delta)));
}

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
    return hermite(value, width * rate, width * start, width * end, u);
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
  // 长步蹬离时先压髋再上升，给水平推蹬留出骨长余量，避免膝盖在可达圆边缘锁死。
  run: score(run, [[0,80], [12,74], [25,80], [32,81.3], [42,86]]),
};

/** 支撑脚离地时保留锁地速度，至腾空极值再收速到零。落地前按同一条曲线反向接入。
 * 单调三次插值限制接缝速度，避免腿在极值之前先回弹一次。 */
export function runAnkleForward(q: number, stance: number, travel: number, strike: number, free: number) {
  if (q <= stance) return strike - travel * q;
  const leaving = q < rear[0] / 100;
  if (!leaving && q <= front[0] / 100) return free;
  const [at, target] = leaving ? rear : front;
  const width = leaving ? at / 100 - stance : 1 - at / 100;
  const u = (leaving ? q - stance : 1 - q) / width;
  const start = leaving ? strike - travel * stance : strike;
  const delta = target - start;
  const speed = travel * width;
  // 提速后若锁地切线太陡，改用同首速、末速为零的幂曲线。指数为 3 时恰好与三次式相接。
  if (stance < pushOff[0] / 100 && delta && speed > 3 * Math.abs(delta)) {
    return target - delta * (1 - u) ** (speed / Math.abs(delta));
  }
  return hermite(start, delta, Math.sign(delta) * Math.min(speed, 3 * Math.abs(delta)), 0, u);
}

/** 提速只压缩支撑和推蹬，至第一次腾空恢复原谱。手臂、躯干仍看完整周期。 */
function runFootTime(t: number, stance: number) {
  const end = stance * 100;
  if (end >= pushOff[0] || t >= rear[0] || end <= 0) return t;
  const rate = pushOff[0] / end;
  if (t <= end) return t * rate;
  const span = rear[0] - end, delta = rear[0] - pushOff[0];
  return hermite(pushOff[0], delta, Math.min(span * rate, 3 * delta), span, (t - end) / span);
}

export function sampleStride(kind: 'walk' | 'run', q: number, stance = pushOff[0] / 100) {
  const running = kind === 'run';
  const s = scores[kind], t = q * 100;
  const footTime = running ? runFootTime(t, stance) : t;
  // 步行时上臂与肩部一起收小，肘部仍按原谱自然屈伸。
  const gain = running ? 1 : WALK_ARM_GAIN;
  const upperDeg = s.upper(t) * gain;
  const swing = Math.sin(upperDeg * DEG);
  const heading = Math.cos((q - .01) * 2 * Math.PI);
  // 快跑时拳头内收和肘部外展不同步，穿过身体侧线的过程中必须连续。
  const inward = Math.min(1, Math.max(0, (upperDeg + 61) / 56));
  const arm: HumanStrideArm = {
    upperDeg, forearmDeg: upperDeg + s.bend(t), shoulderW: -heading * (running ? 6 : 3.2) * gain,
    elbowU: running ? 25 - 5 * swing : 22 - 2 * swing,
    wristU: running ? 28 + (3 * Math.cos(upperDeg * DEG) - 19) * inward ** 2 * (3 - 2 * inward) : 19 - 5 * swing,
  };
  return {
    height: s.height(t % 50), hipW: heading * 2.6, ankleW: s.ankle(footTime),
    lift: s.lift(footTime), pitch: s.pitch(footTime), strike: s.strike, arm,
  };
}
