import { bilingual } from '../../ui/education/bilingual';

/**
 * 收银台：一道数学题 + 几种等价的输入方式（玩具纸币 / 数字键盘 / 实物教具 / 数图形 / 用直尺量）。
 * 答错只有温柔提示和自动展开的「魔法提示」，没有红叉、不扣分。
 */
import type { Game } from '../../game';
import type { FlowerId, MathHint, MathInput, MathTask, Outcome, SettingsRecord, ShapeKind } from '../../core/types';
import { CURRENCY_DENOMS, isDenom } from '../../core/economy/currency';
import { FLOWERS, flowerOf } from '../../core/home/garden';
import { RULER_MAX, SHAPE_ZH, cashierInstruction } from '../../core/education/mathgen';
import { clockFaceText, teaClockSpeechId } from '../../core/voice/clock.mjs';
import { renderCurrencySVG } from '../../renderers/economy/currency';
import { renderClockFaceSVG } from '../../renderers/clock/clockFace';
import { renderFlowerSVG } from '../../renderers/home/flowers';
import { h, mount, svgNode, type Child } from '../../ui/dom';
import { SceneScope } from '../../ui/scope';

const DENOMS = [...CURRENCY_DENOMS];

/** 拟真纸币/硬币 SVG（复用全镇统一货币渲染器） */
export function renderMoneySVG(val: number): string {
  if (isDenom(val)) return renderCurrencySVG(val, true);
  return renderCurrencySVG(5, true);
}

function starDots(n: number, cls: string): string {
  return Array.from({ length: n }, () => `<span class="dot-star ${cls}">★</span>`).join('');
}

/** 图形题里的四种图形：颜色固定，长方形绿、正方形蓝、三角形粉、圆形黄 */
const SHAPE_COLOR: Record<ShapeKind, [string, string]> = {
  rectangle: ['#6EE7B7', '#059669'],
  square: ['#93C5FD', '#2563EB'],
  triangle: ['#F9A8D4', '#DB2777'],
  circle: ['#FDE047', '#D97706'],
};

/** 一个图形小饼干（size × size） */
function shapeSvg(kind: ShapeKind, size: number): string {
  const [fill, stroke] = SHAPE_COLOR[kind];
  const attrs = `fill="${fill}" stroke="${stroke}" stroke-width="2.4" stroke-linejoin="round"`;
  const shine = (d: string) => `<path d="${d}" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" opacity="0.85"/>`;
  const body =
    kind === 'rectangle'
      ? `<rect x="6" y="14" width="36" height="20" rx="3" ${attrs}/>${shine('M13 21 L27 21')}`
      : kind === 'square'
        ? `<rect x="9" y="9" width="30" height="30" rx="3" ${attrs}/>${shine('M14 20 L20 14')}`
        : kind === 'triangle'
          ? `<path d="M24 6 L43 41 L5 41 Z" ${attrs}/>${shine('M19 22 L23 15')}`
          : `<circle cx="24" cy="24" r="18" ${attrs}/><circle cx="31" cy="17" r="4" fill="#FFFFFF" opacity="0.75"/><circle cx="20" cy="27" r="1.8" fill="#B45309"/><circle cx="27" cy="31" r="1.8" fill="#B45309"/><circle cx="28" cy="22" r="1.6" fill="#B45309"/>`;
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" class="shape-svg">${body}</svg>`;
}

/** 直尺上放大镜（滑块）的一半宽度。刻度和丝带都按这个留白对齐，放大镜的中心正好落在刻度上 */
const RULER_PAD = 14;
const rulerPos = (cm: number): string => `calc(${RULER_PAD}px + (100% - ${RULER_PAD * 2}px) * ${cm / RULER_MAX})`;

/** 可视化提示：凑十法十格阵 / 找零 / 乘法点阵 / 平均分 / 数一数 / 百以内加法 / 图形分类 / 厘米测量。
 *  43 号 H07：每条提示都带英文（bilingual），题面里的数字和数据不变 */
function hintText(hint: MathHint, mode: SettingsRecord['languageMode']): HTMLElement | null {
  const label = (en: string, zh: string) => bilingual(en, zh, mode);
  switch (hint.kind) {
    case 'make10':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label(`✨ Make ${hint.a} into 10 first!`, `✨ 先把 ${hint.a} 凑成 10！`)),
        h(
          'div',
          { class: 'make-ten-visual' },
          h('div', { class: 'ten-frame-box', 'aria-label': `${hint.a} plus ${hint.need} makes 10 / ${hint.a} 颗加 ${hint.need} 颗凑成 10` }, starDots(hint.a, 'dot-a'), starDots(hint.need, 'dot-b-ten'), h('span', { class: 'hint-num' }, '= 10')),
          h('span', { class: 'hint-op' }, '+'),
          h('div', { class: 'ten-frame-box' }, starDots(hint.rem, 'dot-b-rem'), h('span', { class: 'hint-num' }, `(${hint.rem})`)),
        ),
        h('p', { class: 'hint-text' }, label(`Split ${hint.b} into ${hint.need} and ${hint.rem}. First ${hint.a} + ${hint.need} = 10, then 10 + ${hint.rem} = ?`, `把 ${hint.b} 分成 ${hint.need} 和 ${hint.rem}：先算 ${hint.a} + ${hint.need} = 10，再算 10 + ${hint.rem} = ?`)),
      );
    case 'change':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ The Change-Making Secret', '✨ 收银找零小秘诀')),
        h('p', { class: 'hint-text' }, label(`The guest paid ${hint.paid} yuan. The total is ${hint.total} yuan. Count up from ${hint.total} to ${hint.paid}. The amount you counted is the change (${hint.paid} − ${hint.total} = ?).`, `客人付了 ${hint.paid} 元，一共要 ${hint.total} 元。从 ${hint.total} 往上数，数到 ${hint.paid}，数了几元就找几元（${hint.paid} − ${hint.total} = ?）。`)),
        hint.paid === 50 ? h('p', { class: 'hint-text' }, label('You can first use coins to make a round ten, then add the bills: for example, make 20 or 40 first, then add the rest.', '可以先找零钱凑到整十，再给纸币：比如先凑到 20 或 40，再补上剩下的人民币。')) : null,
      );
    case 'mul':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label(`✨ ${hint.qty} groups of ${hint.unit} added up`, `✨ ${hint.qty} 个 ${hint.unit} 相加`)),
        h(
          'div',
          { class: 'dot-array' },
          ...Array.from({ length: hint.qty }, (_, r) => h('div', { class: 'dot-array-row' }, h('span', { class: 'hint-num' }, label(`Group ${r + 1}`, `第${r + 1}份`)), starDots(hint.unit, 'dot-a'))),
        ),
        h('p', { class: 'hint-text' }, label(`Count all the stars: ${Array(hint.qty).fill(hint.unit).join(' + ')}. That is ${hint.qty} × ${hint.unit}.`, `数一数一共有多少颗星：${Array(hint.qty).fill(hint.unit).join(' + ')}，也就是 ${hint.qty} × ${hint.unit}。`)),
      );
    case 'share':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label(`✨ Share them out one by one to ${hint.groups} kittens`, `✨ 一颗一颗轮流分给 ${hint.groups} 只小猫`)),
        h(
          'div',
          { class: 'dot-array' },
          ...Array.from({ length: hint.each }, (_, round) => h('div', { class: 'dot-array-row' }, h('span', { class: 'hint-num' }, label(`Round ${round + 1}`, `第${round + 1}轮`)), starDots(hint.groups, 'dot-a'))),
        ),
        h('p', { class: 'hint-text' }, label('In every round each kitten gets 1 star. After all these rounds, that is how many stars each kitten has.', '每一轮每只小猫分到 1 颗，分了这么多轮，每只就有这么多颗。')),
      );
    case 'count':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Count with the ten frames', '✨ 用十格阵数一数')),
        h('p', { class: 'hint-text' }, label(`There are already ${hint.have} on the plate. Count on from ${hint.have} up to ${hint.need}. How many you counted is how many more you need. You can also tap the frames below to try.`, `盘子里已经有 ${hint.have} 颗。从 ${hint.have} 接着往上数，一直数到 ${hint.need}：数了几颗，就还要再放几颗。也可以在下面的格子里点一点试试。`)),
      );
    case 'add100':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Add the tens first, then the ones', '✨ 先算十位，再算个位')),
        h('p', { class: 'hint-text' }, label(`${Math.floor(hint.a / 10) * 10} + ${Math.floor(hint.b / 10) * 10} = ${Math.floor(hint.a / 10) * 10 + Math.floor(hint.b / 10) * 10}, ${hint.a % 10} + ${hint.b % 10} = ${(hint.a % 10) + (hint.b % 10)}, then put them together.`, `${Math.floor(hint.a / 10) * 10} + ${Math.floor(hint.b / 10) * 10} = ${Math.floor(hint.a / 10) * 10 + Math.floor(hint.b / 10) * 10}，${hint.a % 10} + ${hint.b % 10} = ${(hint.a % 10) + (hint.b % 10)}，再合起来。`)),
      );
    case 'shape': {
      // 把要数的那一种（或两种）图形单独排成一排，编上号：数一数有几个
      const names = hint.ask.map((kind) => SHAPE_ZH[kind]);
      const namesEn = hint.ask.join(' and ');
      const target = hint.shapes.filter((kind) => hint.ask.includes(kind));
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label(`✨ Only look at the ${namesEn} shapes`, `✨ 只看${names.join('和')}`)),
        h('p', { class: 'hint-text' }, label(`First pick out the ${namesEn} shapes and put them together, then point at the shapes below and count them one by one: 1, 2, 3…`, `先把${names.join('、')}挑出来放在一起，再指着下面的图形一个一个数：1、2、3……`)),
        h('div', { class: 'hint-shape-row' }, ...target.map((kind, i) => h('span', { class: 'hint-shape' }, svgNode(shapeSvg(kind, 30), { class: 'shape-svg', 'aria-hidden': 'true' }), h('i', null, String(i + 1))))),
      );
    }
    case 'measure': {
      // 一把小尺子：从起点刻度到终点刻度的格子涂上颜色，一格就是 1 厘米
      const cells = Array.from({ length: RULER_MAX + 1 }, (_, cm) => cm);
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Count the spaces in between', '✨ 数一数中间有几格')),
        h(
          'p',
          { class: 'hint-text' },
          hint.start === 0
            ? label(`One end of the ribbon is at 0 and the other end is at ${hint.end}. Start from 0 and count one space at a time up to ${hint.end}.`, `丝带的一头对着 0 刻度，另一头对着 ${hint.end} 刻度。从 0 开始，一格一格数到 ${hint.end}。`)
            : label(`This ruler starts at ${hint.start}. One end of the ribbon is at ${hint.start} and the other end is at ${hint.end}. Do not just read ${hint.end}: count the spaces in between.`, `这把尺子是从 ${hint.start} 刻度开始的。丝带的一头对着 ${hint.start}，另一头对着 ${hint.end}：不是直接读 ${hint.end}，要数一数中间隔了几格。`),
        ),
        h(
          'div',
          { class: 'measure-cells' },
          ...cells.map((cm) => h('span', { class: `measure-cell${cm >= hint.start && cm <= hint.end ? ' in-range' : ''}${cm === hint.start ? ' is-start' : ''}${cm === hint.end ? ' is-end' : ''}` }, String(cm))),
        ),
        h('p', { class: 'hint-text' }, label(`The colored spaces go from ${hint.start} to ${hint.end}. That is ${hint.length} spaces, and each one is 1 centimeter, so the ribbon is ${hint.length} centimeters long.`, `涂色的格子从 ${hint.start} 到 ${hint.end}，一共 ${hint.length} 格，每格 1 厘米，所以丝带长 ${hint.length} 厘米。`)),
      );
    }
    // 43 号 H21：盘子数学、规律花束、钟面三种教具的提示
    case 'compare':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Line them up and count one by one', '✨ 一格一格对齐着数')),
        h('p', { class: 'hint-text' }, label(`The left plate has ${hint.counts[0]} and the right plate has ${hint.counts[1]}. Line them up and count one by one: the plate with extra treats has more. If they are the same length, they are the same.`, `左边 ${hint.counts[0]} 份，右边 ${hint.counts[1]} 份。一格一格对齐着数：多出来的那一盘就是更多的；一样长就是一样多。`)),
      );
    case 'sub':
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Share from the tray, then count what is left', '✨ 从托盘上分走，再数剩下的')),
        h('p', { class: 'hint-text' }, label(`There are ${hint.counts[0]} treats on the tray, and ${hint.counts[1]} of them are to be shared out. Tap the treats on the tray to share them, then count how many are left.`, `托盘上原来有 ${hint.counts[0]} 份，要分走 ${hint.counts[1]} 份。点一点托盘上的点心把它分出去，再数一数托盘上还剩几份。`)),
      );
    case 'pattern': {
      // 重复的一组是几朵：1、2、3 朵里试着比一遍（题目生成器保证规律由 1–3 种花重复组成）
      const size = [1, 2, 3].find((n) => hint.flowers.every((flower, i) => flower === hint.flowers[i % n])) ?? 1;
      const unit = hint.flowers.slice(0, size).map((id) => flowerOf(id)?.en ?? id).join('、');
      const unitEn = hint.flowers.slice(0, size).map((id) => flowerOf(id)?.en ?? id).join(', ');
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Find the group that repeats', '✨ 找出重复的一组')),
        h('p', { class: 'hint-text' }, label(`The flowers in front repeat in this order: ${unitEn}. Follow the same order and fill in the empty spaces.`, `前面摆好的花是按「${unit}」重复的。照着这个顺序，把后面空着的位置补上。`)),
      );
    }
    case 'time': {
      const minuteText = hint.minute === 0 ? '12（整点）' : hint.minute === 30 ? '6（半点）' : `${hint.minute} 分这一格`;
      const minuteTextEn = hint.minute === 0 ? '12 (on the hour)' : hint.minute === 30 ? '6 (half past)' : `the ${hint.minute}-minute mark`;
      return h(
        'div',
        null,
        h('div', { class: 'hint-title' }, label('✨ Look at the hour hand and the minute hand', '✨ 看时针和分针')),
        h('p', { class: 'hint-text' }, label(`The long hand is the minute hand. It points to ${minuteTextEn}. The short hand is the hour hand. It has just passed ${hint.hour} o'clock. Find the clock where both hands are right.`, `长的是分针，正指着 ${minuteText}；短的是时针，刚过 ${hint.hour} 点。找一找这两根针都对的钟面。`)),
      );
    }
  }
  return null;
}

export interface CashierCallbacks {
  onDone: (outcome: Exclude<Outcome, 'skipped'>, answer: number) => void;
  onSkip?: () => void;
  /** 跳过 / 确认按钮上的文字：可以是字符串，也可以是拼好的双语节点 */
  skipLabel?: Child;
  confirmLabel?: Child;
}

/** Only a matching input reaches onDone. Keep the child's actual entry for
 * venues that recheck the amount against the receipt on the server. */
export function cashierSubmission(task: MathTask, answer: number | null, assisted: boolean) {
  if (answer !== task.answer) return;
  return { answer, outcome: assisted ? 'hinted' : 'independent' } as const;
}

export class Cashier {
  readonly el = h('div', { class: 'cashier' });
  private mode: MathInput;
  private chips: number[] = [];
  private digits = '';
  private added = 0;
  /** 数图形：点过的图形在排列里的序号 */
  private picked = new Set<number>();
  /** 用直尺量：放大镜指着几厘米 */
  private pointer = 0;
  /** 比一比：选的是哪一盘更多（2 左边 / 1 一样 / 0 右边） */
  private plateChoice: number | null = null;
  /** 减一减：已经从托盘分出去几份 */
  private given = 0;
  /** 规律：孩子按顺序补上的花 */
  private blooms: FlowerId[] = [];
  /** 钟面：选中的那张钟面（12 点起过去的分钟数） */
  private clockChoice: number | null = null;
  private wrong = 0;
  private hintOpen = false;
  private usedHint = false;
  private finished = false;
  private readonly scope = new SceneScope();
  private feedback: { kind: 'gentle' | 'success'; node: Child } | null = null;
  private readonly task: MathTask;

  constructor(
    private game: Game,
    task: MathTask,
    private cb: CashierCallbacks,
  ) {
    this.task = task;
    // 43 号 H21：题目必须写明作答方式；万一没写（旧数据）退回数字键盘，不再读不到
    this.mode = task.input.includes('money') ? 'money' : (task.input[0] ?? 'keypad');
    if (this.mode === 'ruler') this.pointer = (task.hint as { start: number }).start;
    // 构造时就渲染好：调用方可以直接把 el 挂到页面上
    this.render();
    // 钟面题按逻辑语音 id 点播（和茶会时间同一句、同一段音频）；其余题干按文本查片段
    if (task.hint.kind === 'time') this.game.speakActionSpeech(teaClockSpeechId('question', task.answer));
    else this.game.speakPrompt(this.instruction());
  }

  /** 销毁收银面板内部的受管定时器，防止 SceneScope 泄漏。 */
  dispose(): void {
    this.scope.dispose();
  }

  /** 43 号 H07：界面上的中英文标签统一走 bilingual（英文主、中文辅），顺序跟着家长的语言设置 */
  private label(en: string, zh: string): HTMLElement {
    return bilingual(en, zh, this.game.s.settings.languageMode);
  }

  private instruction(): string {
    return cashierInstruction(this.task);
  }

  /** 题干的中文对照（四种教具的题干各不相同） */
  private instructionZh(): string {
    const hint = this.task.hint;
    switch (hint.kind) {
      case 'compare': return '哪一盘更多，还是一样多？';
      case 'sub': return `${hint.counts[0]} 减 ${hint.counts[1]} 等于多少？`;
      case 'pattern': return '看看花的规律，接下来应该摆什么？';
      case 'time': return `哪张钟面显示 ${clockFaceText(this.task.answer)}？`;
      default: return '听听收银题。';
    }
  }

  private get unit(): string {
    // 43 号 H21：三种教具的答案单位（比一比 / 钟面没有单位）
    const hint = this.task.hint;
    if (hint.kind === 'compare' || hint.kind === 'time') return '';
    if (hint.kind === 'pattern') return '朵';
    if (hint.kind === 'sub') return '份';
    return this.task.unit ?? (this.task.topic === 'div' || this.task.topic === 'count' ? '颗' : '元');
  }

  /** 答案后面那个单位的英文（和 unit 一一对应；比一比 / 钟面没有单位） */
  private get unitEn(): string {
    const hint = this.task.hint;
    if (hint.kind === 'compare' || hint.kind === 'time') return '';
    if (hint.kind === 'pattern') return 'flowers';
    if (hint.kind === 'sub') return 'servings';
    if (hint.kind === 'shape') return 'shapes';
    if (hint.kind === 'measure') return 'cm';
    if (hint.kind === 'count') return 'berries';
    if (hint.kind === 'share') return 'candies';
    return 'yuan';
  }

  /** 这种输入方式本身已经帮孩子做了一部分（十格阵摆好、点图形自动归类、断尺时自动相减）：算「提示后完成」 */
  private get assisted(): boolean {
    return this.mode === 'objects' || this.mode === 'shapes' || (this.mode === 'ruler' && (this.task.hint as { start: number }).start !== 0);
  }

  private value(): number | null {
    if (this.mode === 'money') return this.chips.length ? this.chips.reduce((a, b) => a + b, 0) : null;
    if (this.mode === 'objects') return this.added || null;
    if (this.mode === 'shapes') return this.picked.size || null;
    if (this.mode === 'ruler') return this.pointer > (this.task.hint as { start: number }).start ? this.pointer - (this.task.hint as { start: number }).start : null;
    // 43 号 H21 的三种教具
    if (this.mode === 'plates') {
      const hint = this.task.hint;
      if (hint.kind === 'compare') return this.plateChoice;
      if (hint.kind === 'sub') return this.given === hint.counts[1] ? hint.counts[0] - this.given : null;
      return null;
    }
    if (this.mode === 'flowers') {
      const hint = this.task.hint;
      if (hint.kind !== 'pattern') return null;
      // 花补满了才算填完；补得对不对由 confirm 再比一遍
      return this.blooms.length === hint.flowers.length - hint.cue ? this.blooms.length : null;
    }
    if (this.mode === 'clocks') return this.clockChoice;
    return this.digits ? Number(this.digits) : null;
  }

  /** 规律题：补上去的花是否和题目里的规律一致 */
  private bloomsMatch(): boolean {
    const hint = this.task.hint;
    if (hint.kind !== 'pattern') return false;
    const expected = hint.flowers.slice(hint.cue);
    return this.blooms.length === expected.length && this.blooms.every((id, i) => id === expected[i]);
  }

  mount(parent: HTMLElement): HTMLElement {
    parent.appendChild(this.el);
    return this.el;
  }

  private clear(): void {
    this.chips = [];
    this.digits = '';
    this.added = 0;
    this.picked.clear();
    this.plateChoice = null;
    this.given = 0;
    this.blooms = [];
    this.clockChoice = null;
  }

  /** 答错了：只温柔提示，自动打开魔法提示，清掉这一次的作答 */
  private miss(val: number): void {
    this.wrong += 1;
    this.usedHint = true;
    this.hintOpen = true;
    this.game.audio.gentle();
    this.game.speakPrompt('Nearly there. Try again.');
    const less = val < this.task.answer;
    const dir = less ? '比正确答案少了一点点' : '比正确答案多了一点点';
    this.feedback = {
      kind: 'gentle',
      node: this.label(
        `💛 So close! (${val} ${this.unitEn} is a little ${less ? 'less' : 'more'} than the answer.) I opened the Magic Hint for you. Try again!`,
        `💛 差一点点就对啦（${val} ${this.unit}${dir}），我帮你打开了魔法提示，再试一次吧～`,
      ),
    };
    this.clear();
    this.render();
  }

  private confirm(): void {
    if (this.finished) return;
    // 规律题补满了但顺序不对：按答错处理（不会因为「补了几朵」碰巧等于答案就算对）
    if (this.mode === 'flowers' && this.blooms.length && !this.bloomsMatch()) {
      this.miss(this.blooms.length);
      return;
    }
    const val = this.value();
    if (val === null) {
      this.game.audio.gentle();
      const prompt: Record<MathInput, [string, string]> = {
        money: ['Tap the bills or coins first, then press Confirm.', '先点一点纸币或硬币，再按确认哦～'],
        objects: ['Tap the strawberries first, then press Confirm.', '先点一点草莓，再按确认哦～'],
        shapes: ['Tap the shapes you want to count first, then press Confirm.', '先把要数的图形点出来，再按确认哦～'],
        ruler: ['Move the little magnifier to the other end of the ribbon first.', '先把直尺上的小放大镜移到丝带的另一头～'],
        keypad: ['Tap some numbers first, then press Confirm.', '先点一点数字，再按确认哦～'],
        plates: ['Tap the treats first, then press Confirm.', '先在点心上点一点，再按确认哦～'],
        flowers: ['Fill in the empty spaces with flowers first.', '先把空着的位置补上花～'],
        clocks: ['Pick a clock face first.', '先选一张钟面～'],
      };
      const [en, zh] = prompt[this.mode];
      this.feedback = { kind: 'gentle', node: this.label(`🌸 ${en}`, `🌸 ${zh}`) };
      this.render();
      return;
    }
    const submission = cashierSubmission(this.task, val, this.wrong > 0 || this.usedHint || this.assisted);
    if (submission) {
      this.finished = true;
      this.game.audio.coin();
      const hint = this.task.hint;
      // 43 号 H21：钟面、盘子、规律答对后念对应的结果句（都是语音目录里已有的：It is 3:05. / That is right! / N left.）
      if (this.mode === 'clocks' && hint.kind === 'time') this.game.speakActionSpeech(teaClockSpeechId('answer', val));
      else if (this.mode === 'plates' && hint.kind === 'sub') this.game.speakAction(`${val} left.`);
      else if (this.mode === 'plates' || this.mode === 'flowers') this.game.speakAction('That is right!');
      else this.game.speakPrompt(`Well done! The answer is ${val}.`);
      this.scope.after(160, () => { if (this.el.isConnected) this.game.audio.fanfare(); });
      this.feedback = {
        kind: 'success',
        node:
          this.mode === 'clocks' ? this.label(`🎉 Correct! It is the ${clockFaceText(val)} clock!`, `🎉 答对啦！就是 ${clockFaceText(val)} 这张钟面！`)
            : this.mode === 'plates' && hint.kind === 'compare' ? this.label('🎉 Correct!', '🎉 答对啦！')
              : this.label(`🎉 Correct! It is exactly ${this.task.answer} ${this.unitEn}!`, `🎉 答对啦！正好是 ${this.task.answer} ${this.unit}！`),
      };
      this.render();
      this.scope.after(1100, () => { if (this.el.isConnected) this.cb.onDone(submission.outcome, submission.answer); });
      return;
    }
    this.miss(val);
  }

  private render(): void {
    const t = this.task;
    const val = this.value();
    const disabled = this.finished;
    const modes = (
      [
        { id: 'money', en: '💴 Bills & Coins', zh: '用纸币硬币' },
        { id: 'objects', en: '🍓 Count with Strawberries', zh: '用草莓数一数' },
        { id: 'shapes', en: '🔷 Tap the Shapes', zh: '点图形数一数' },
        { id: 'ruler', en: '📏 Measure with the Ruler', zh: '用直尺量一量' },
        { id: 'plates', en: '🍽️ Count with the Plates', zh: '用点心盘数一数' },
        { id: 'flowers', en: '🌸 Follow the Pattern', zh: '照着规律补花' },
        { id: 'clocks', en: '🕐 Pick a Clock', zh: '选出钟面' },
        { id: 'keypad', en: '🔢 Use the Keypad', zh: '用数字键盘' },
      ] as Array<{ id: MathInput; en: string; zh: string }>
    ).filter((m) => t.input.includes(m.id));

    const inputArea =
      this.mode === 'money'
        ? h(
            'div',
            { class: 'money-area' },
            h(
              'div',
              { class: 'cash-tray-chips' },
              this.chips.length
                ? this.chips.map((v, i) => h('button', { type: 'button', class: 'cash-chip', disabled, 'aria-label': `Take back ${v} yuan 拿回 ${v} 元`, onclick: () => (this.chips.splice(i, 1), this.render()) }, `¥${v} ✕`))
                : h('span', { class: 'muted small' }, this.label('Tap the bills or coins below to make the amount (tap a chip to take it back).', '点下面的纸币或硬币凑出金额（点已选的可退回）')),
            ),
            h(
              'div',
              { class: 'toy-money-grid' },
              ...DENOMS.map((v) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'money-btn',
                    disabled: disabled || (val ?? 0) + v > 99,
                    'aria-label': `放入 ${v} 元`,
                    onclick: () => (this.chips.push(v), this.game.audio.coin(), this.render()),
                  },
                  svgNode(renderMoneySVG(v)),
                  h('span', { class: 'money-label' }, this.label(`${v} yuan`, `${v} 元`)),
                ),
              ),
            ),
          )
        : this.mode === 'objects'
          ? h(
              'div',
              { class: 'ten-frames' },
              ...Array.from({ length: 2 }, (_, row) =>
                h(
                  'div',
                  { class: 'ten-frame' },
                  ...Array.from({ length: 10 }, (_, col) => {
                    const idx = row * 10 + col;
                    const hint = t.hint as { have: number; need: number };
                    const pre = idx < hint.have;
                    const added = !pre && idx < hint.have + this.added;
                    return h('button', {
                      type: 'button',
                      class: `frame-cell${pre ? ' prefilled' : added ? ' added' : ''}`,
                      disabled: disabled || pre || (!added && this.added >= hint.need - hint.have),
                      'aria-label': pre ? `已经有 ${idx + 1}` : added ? `拿回第 ${idx - hint.have + 1} 颗` : `放上第 ${this.added + 1} 颗草莓`,
                      onclick: () => {
                        if (added) this.added -= 1;
                        else this.added += 1;
                        this.game.audio.pop();
                        this.render();
                      },
                    }, pre || added ? '🍓' : '');
                  }),
                ),
              ),
              h('p', { class: 'muted small center' }, this.label(`You have put ${this.added} on. There are ${hintHave(t) + this.added} on the plate (you need ${(t.hint as { need: number }).need}).`, `已经放了 ${this.added} 颗，盘子里一共 ${hintHave(t) + this.added} 颗（需要 ${(t.hint as { need: number }).need} 颗）`)),
            )
          : this.mode === 'shapes'
            ? (() => {
                const hint = t.hint as Extract<MathHint, { kind: 'shape' }>;
                const names = hint.ask.map((kind) => SHAPE_ZH[kind]).join('和');
                return h(
                  'div',
                  { class: 'shape-tray-wrap' },
                  h(
                    'div',
                    { class: 'shape-tray', 'data-ask': hint.ask.join(',') },
                    // 排列来自题目数据（已经打乱过），每次重绘都一样
                    ...hint.shapes.map((kind, i) =>
                      h(
                        'button',
                        {
                          type: 'button',
                          class: `shape-gem${this.picked.has(i) ? ' picked' : ''}`,
                          'data-shape': kind,
                          'aria-pressed': this.picked.has(i) ? 'true' : 'false',
                          'aria-label': `${SHAPE_ZH[kind]}，第 ${i + 1} 个`,
                          disabled,
                          onclick: () => {
                            if (this.picked.has(i)) this.picked.delete(i);
                            else this.picked.add(i);
                            this.game.audio.pop();
                            this.render();
                          },
                        },
                        svgNode(shapeSvg(kind, 44), { class: 'shape-svg', 'aria-hidden': 'true' }),
                      ),
                    ),
                  ),
                  h('p', { class: 'muted small center' }, this.label(`Tap all the ${hint.ask.join(' and ')} shapes, then press Confirm. You have tapped ${this.picked.size} (tap again to undo).`, `把${names}都点出来，再按确认。已经点了 ${this.picked.size} 个（点错了可以再点一下取消）。`)),
                );
              })()
            : this.mode === 'ruler'
              ? (() => {
                  const hint = t.hint as Extract<MathHint, { kind: 'measure' }>;
                  return h(
                    'div',
                    { class: 'ruler-wrap' },
                    // 丝带：一头对着起点刻度，另一头对着终点刻度
                    h(
                      'div',
                      { class: 'ruler-object', 'aria-hidden': 'true' },
                      h(
                        'span',
                        { class: 'ruler-ribbon', style: { left: rulerPos(hint.start), width: `calc((100% - ${RULER_PAD * 2}px) * ${hint.length / RULER_MAX})` } },
                        h('span', { class: 'ruler-bow' }),
                      ),
                    ),
                    h(
                      'div',
                      { class: 'ruler', 'data-start': hint.start, 'data-end': hint.end },
                      ...Array.from({ length: RULER_MAX * 2 + 1 }, (_, half) =>
                        h('span', { class: `ruler-tick${half % 2 === 0 ? ' ruler-tick-cm' : ''}`, style: { left: rulerPos(half / 2) } }, half % 2 === 0 ? String(half / 2) : ''),
                      ),
                      h('span', { class: 'ruler-pointer-label', style: { left: rulerPos(this.pointer) }, 'aria-hidden': 'true' }, String(this.pointer)),
                      h('input', {
                        type: 'range',
                        class: 'ruler-pointer',
                        min: 0,
                        max: RULER_MAX,
                        step: 1,
                        value: this.pointer,
                        disabled,
                        'aria-label': 'The magnifier on the ruler: which centimeter 直尺上的小放大镜：指着几厘米',
                        'aria-valuetext': `${this.pointer} cm 厘米`,
                        // 拖动放大镜时只改这几个数字，不重绘整块收银台：重绘会换掉正在拖的滑块，也会丢掉键盘焦点
                        oninput: (e: Event) => {
                          this.pointer = Number((e.target as HTMLInputElement).value);
                          const label = this.el.querySelector<HTMLElement>('.ruler-pointer-label');
                          if (label) {
                            label.textContent = String(this.pointer);
                            label.style.left = rulerPos(this.pointer);
                          }
                          (e.target as HTMLInputElement).setAttribute('aria-valuetext', `${this.pointer} cm 厘米`);
                          const shown = this.el.querySelector('.answer-value');
                          if (shown) shown.textContent = String(this.value() ?? '?');
                        },
                      }),
                    ),
                    h('p', { class: 'muted small center' }, this.label('Move the little magnifier along the ruler to the other end of the ribbon, then read how long the ribbon is.', '沿着直尺移动小放大镜，对准丝带的另一头，读出丝带有多长。')),
                  );
                })()
              // 43 号 H21：两盘点心（比一比 / 分走几份）
              : this.mode === 'plates'
                ? (() => {
                    const hint = t.hint as Extract<MathHint, { kind: 'compare' | 'sub' }>;
                    const dot = (give?: () => void, takeBack?: () => void, label = '一份点心') => {
                      const onClick = give ?? takeBack;
                      return h(
                        'button',
                        {
                          type: 'button',
                          class: 'cash-portion',
                          'aria-label': give ? '分走一份 / Give one' : takeBack ? '拿回一份 / Take one back' : label,
                          disabled: disabled || !onClick,
                          onclick: () => {
                            onClick?.();
                            this.game.audio.pop();
                            this.render();
                          },
                        },
                        svgNode('<svg viewBox="0 0 16 16" width="20" height="20" aria-hidden="true"><circle cx="8" cy="9" r="6" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.2"/><circle cx="8" cy="6" r="2" fill="#FB7185"/></svg>'),
                      );
                    };
                    const plate = (count: number, title: string, each: (index: number) => HTMLElement) =>
                      h('section', { class: 'cash-plate', 'data-count': count }, h('strong', null, title), h('div', { class: 'cash-portion-grid' }, ...Array.from({ length: count }, (_, i) => each(i))));
                    if (hint.kind === 'compare') {
                      return h(
                        'div',
                        { class: 'cash-plates' },
                        h('div', { class: 'row wrap cash-plates-row' }, plate(hint.counts[0], '左边 / Left', () => dot()), plate(hint.counts[1], '右边 / Right', () => dot())),
                        h(
                          'div',
                          { class: 'row wrap cash-plates-choices' },
                          h('button', { type: 'button', class: `candy-btn btn-cream${this.plateChoice === 2 ? ' is-picked' : ''}`, disabled, 'aria-pressed': this.plateChoice === 2 ? 'true' : 'false', onclick: () => ((this.plateChoice = 2), this.render()) }, '左边多 / Left'),
                          h('button', { type: 'button', class: `candy-btn btn-cream${this.plateChoice === 1 ? ' is-picked' : ''}`, disabled, 'aria-pressed': this.plateChoice === 1 ? 'true' : 'false', onclick: () => ((this.plateChoice = 1), this.render()) }, '一样多 / Same'),
                          h('button', { type: 'button', class: `candy-btn btn-cream${this.plateChoice === 0 ? ' is-picked' : ''}`, disabled, 'aria-pressed': this.plateChoice === 0 ? 'true' : 'false', onclick: () => ((this.plateChoice = 0), this.render()) }, '右边多 / Right'),
                        ),
                      );
                    }
                    const need = hint.counts[1];
                    const left = hint.counts[0] - this.given;
                    return h(
                      'div',
                      { class: 'cash-plates' },
                      h(
                        'div',
                        { class: 'row wrap cash-plates-row' },
                        plate(left, '托盘上 / On the tray', () => dot(this.given < need ? () => { this.given += 1; } : undefined)),
                        plate(this.given, '分出去的 / Shared', () => dot(undefined, this.given > 0 ? () => { this.given -= 1; } : undefined)),
                      ),
                      h('p', { class: 'muted small center' }, this.given === need
                        ? this.label('That is enough to share! Count how many are left on the tray, then press Confirm.', '分够啦！数一数托盘上还剩几份，再按确认。')
                        : this.label(`Share out ${need} treats: tap the treats on the tray to share them (tap a shared treat to take it back).`, `要分走 ${need} 份：点托盘上的点心分出去（点分出去的可以拿回）。`)),
                    );
                  })()
                // 43 号 H21：照着规律把花补上
                : this.mode === 'flowers'
                  ? (() => {
                      const hint = t.hint as Extract<MathHint, { kind: 'pattern' }>;
                      const missing = hint.flowers.length - hint.cue;
                      const flower = (id: FlowerId) => svgNode(renderFlowerSVG(id, 38));
                      return h(
                        'div',
                        { class: 'cash-flowers' },
                        h(
                          'div',
                          { class: 'cash-flower-row', 'data-missing': missing },
                          ...hint.flowers.map((id, i) =>
                            i < hint.cue
                              ? h('span', { class: 'cash-flower-slot is-cue' }, flower(id))
                              : h('span', { class: 'cash-flower-slot is-empty' }, this.blooms[i - hint.cue] ? flower(this.blooms[i - hint.cue]) : '?'),
                          ),
                        ),
                        h(
                          'div',
                          { class: 'row wrap cash-flower-palette' },
                          ...FLOWERS.map((spec) =>
                            h(
                              'button',
                              {
                                type: 'button',
                                class: 'cash-flower-choice',
                                'aria-label': `${spec.en} / ${spec.zh}`,
                                disabled: disabled || this.blooms.length >= missing,
                                onclick: () => {
                                  this.blooms.push(spec.id);
                                  this.game.audio.pop();
                                  this.render();
                                },
                              },
                              flower(spec.id),
                            ),
                          ),
                          h('button', { type: 'button', class: 'chip-btn', disabled: disabled || this.blooms.length === 0, onclick: () => { this.blooms.pop(); this.render(); } }, ['⌫ ', this.label('Take Back', '拿回')]),
                        ),
                      );
                    })()
                  // 43 号 H21：从几张钟面里选出正确的那一张（钟面位置由题目决定，重试时不变）
                  : this.mode === 'clocks'
                    ? (() => {
                        const target = t.answer;
                        const offsets = [0, 60, t.level === 0 ? 120 : t.level === 1 ? 30 : 15, 120, 30, 180, 15];
                        const options: number[] = [];
                        for (const offset of offsets) {
                          const minutes = (target + offset) % 720;
                          if (!options.includes(minutes) && options.length < 3) options.push(minutes);
                        }
                        const rotate = target % options.length;
                        const ordered = [...options.slice(rotate), ...options.slice(0, rotate)];
                        return h(
                          'div',
                          { class: 'row wrap cash-clock-choices' },
                          ...ordered.map((minutes, i) =>
                            h(
                              'button',
                              {
                                type: 'button',
                                class: 'cash-clock',
                                'data-time': clockFaceText(minutes),
                                'aria-pressed': this.clockChoice === minutes ? 'true' : 'false',
                                'aria-label': `Clock ${i + 1}, ${clockFaceText(minutes)} / 钟面 ${i + 1}`,
                                disabled,
                                onclick: () => {
                                  this.clockChoice = minutes;
                                  this.game.audio.click();
                                  this.render();
                                },
                              },
                              svgNode(renderClockFaceSVG(minutes)),
                            ),
                          ),
                        );
                      })()
                    : h(
              'div',
              { class: 'keypad' },
              ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '清空', '0', '⌫'].map((k) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: `key-btn${/^[0-9]$/.test(k) ? '' : ' key-action'}`,
                    disabled,
                    onclick: () => {
                      if (k === '清空') this.digits = '';
                      else if (k === '⌫') this.digits = this.digits.slice(0, -1);
                      else if (this.digits.length < 2) this.digits = this.digits === '0' ? k : this.digits + k;
                      this.game.audio.click();
                      this.render();
                    },
                  },
                  k === '清空' ? this.label('Clear', '清空') : k,
                ),
              ),
            );

    mount(
      this.el,
      h(
        'div',
        { class: 'math-screen' },
        h(
          'div',
          { class: 'row between' },
          h('span', { class: 'math-topic' }, t.label),
          h(
            'button',
            {
              type: 'button',
              class: 'candy-btn btn-purple btn-sm',
              'aria-expanded': this.hintOpen ? 'true' : 'false',
              onclick: () => {
                this.hintOpen = !this.hintOpen;
                this.usedHint = true;
                this.game.audio.sparkle();
                this.render();
              },
            },
            this.label('✨ Magic Hint', '魔法提示'),
          ),
        ),
        h('p', { class: 'math-eq' }, t.question),
        h('div', { class: 'row wrap' },
          bilingual(this.instruction(), this.instructionZh(), this.game.s.settings.languageMode),
          h('button', { type: 'button', class: 'candy-btn btn-cream btn-sm', onclick: () => this.game.speakEn(this.instruction()) }, bilingual('Listen', '听一听', this.game.s.settings.languageMode))),
        h('div', { class: 'math-answer' }, h('span', null, `${t.answerLabel}：`), h('b', { class: 'answer-value' }, val === null ? '?' : String(val)), h('span', null, this.unit ? this.label(this.unitEn, this.unit) : '')),
      ),
      this.hintOpen ? h('div', { class: 'magic-hint-panel show' }, hintText(t.hint, this.game.s.settings.languageMode)) : null,
      this.feedback ? h('div', { class: `friendly-feedback show ${this.feedback.kind}`, role: 'status' }, this.feedback.node) : null,
      modes.length > 1
        ? h('div', { class: 'input-modes' }, ...modes.map((m) => h('button', { type: 'button', class: `input-mode-btn${this.mode === m.id ? ' active' : ''}`, disabled, onclick: () => ((this.mode = m.id), this.clear(), this.render()) }, this.label(m.en, m.zh))))
        : null,
      h('div', { class: 'cashier-input' }, inputArea),
      h(
        'div',
        { class: 'row cashier-buttons' },
        h('button', { type: 'button', class: 'candy-btn btn-cream', disabled, onclick: () => (this.clear(), this.render()) }, ['🧹 ', this.label('Start Over', '重填')]),
        this.cb.onSkip
          ? h('button', { type: 'button', class: 'candy-btn btn-cream', disabled: this.finished, onclick: () => this.cb.onSkip?.() }, this.cb.skipLabel ?? this.label('Skip This One', '跳过这一题'))
          : null,
        h('button', { type: 'button', class: 'candy-btn btn-mint cashier-confirm', disabled, onclick: () => this.confirm() }, this.cb.confirmLabel ?? ['🛎️ ', this.label('Ding! Confirm the Sale', '叮咚！确认结账')]),
      ),
    );
  }
}

function hintHave(task: MathTask): number {
  return (task.hint as { have?: number }).have ?? 0;
}
