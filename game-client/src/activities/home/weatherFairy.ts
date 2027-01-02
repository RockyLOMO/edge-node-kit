/**
 * 50 号 §8：天气仙女的许愿池面板（院子里的许愿池）。
 *
 * - 上面是此刻的真实天气（城市、按什么定位的、温度），家长可以在这里换成手动选的城市；
 * - 下面是 9 种可以许愿的天气：晴、阴、小 / 中 / 大雨、小 / 中 / 大雪、雾。选一种 → Start Wish；
 *   已经是这个天气的那一项置灰，点它只提示「现在已经是这个天气啦，不消耗次数」；
 * - 魔法天气生效时显示还剩多久和 End Magic；结束前有一次轻确认，结束不退次数；
 *   还在生效时再许愿要明确「替换」（会再用掉今天的 1 次），也有一次确认；
 * - 每天最多 2 次（服务端说了算），每次 30 分钟。连不上服务器时不能许愿，只提示。
 * 面板只管显示和点按；状态来自 worldEnvironment，动作用 host 交给 roomEditor / weatherEnvironment.ts。
 * 仙女说的话是 speechGroups.mjs 里的句组（wf_greet / wf_start / wf_end / wf_same / wf_limit / wf_offline），轮换、重听都走场景的语音队列。
 */
import type { WeatherCondition } from '../../../../shared/weather/weather';
import { WEATHER_WISH_OPTIONS, isSameWeatherWish, weatherWishOption, type WeatherWishOption } from '../../../../shared/weather/weatherWish';
import { FAIRY_WORDS, weatherPhraseFor } from '../../core/scene/weather/weatherWords';
import type { WishOutcome } from '../../weatherEnvironment';
import { h, mount } from '../../ui/dom';
import { candyBtn, openModal, type ModalHandle } from '../../ui/feedback';
import { SceneScope } from '../../ui/scope';

/** 天气仙女的话（speechGroups.mjs 里的句组） */
export type WeatherFairyLine = 'wf_greet' | 'wf_start' | 'wf_end' | 'wf_same' | 'wf_limit' | 'wf_offline';

export interface WeatherFairyView {
  /** 最近一次和服务器对上话了 */
  online: boolean;
  /** 真实天气此刻还算数（60 分钟内拿到过） */
  realKnown: boolean;
  /** 真实天气（可能已经过期；过期了只用来显示，不当实况） */
  real: WeatherCondition | null;
  /** 有效天气（魔法优先） */
  effective: WeatherCondition;
  magic: boolean;
  /** 进行中的祈愿到什么时候 */
  wishExpiresAt: number | null;
  wishCondition: WeatherCondition | null;
  temperatureC: number | null;
  city: string;
  locationMode: 'auto' | 'manual' | 'fallback';
  usedToday: number;
  perDay: number;
  now: number;
}

export interface WeatherFairyHost {
  /** 给面板用的此刻状态（每次重画都重新问） */
  view(): WeatherFairyView;
  /** 可以手动选的城市（和手机天气同一份快捷城市） */
  cities: readonly string[];
  setCity(city: string | null): void;
  wish(option: WeatherWishOption, replace: boolean): Promise<WishOutcome>;
  endWish(): Promise<WishOutcome>;
  /** 天气变了（魔法开始 / 结束）时告诉面板 */
  watch(fn: () => void): () => void;
  /** 天气仙女说一组话（轮换变体），返回实际说的那一句 */
  say(line: WeatherFairyLine): { en: string; zh: string } | null;
  /** 再听一遍仙女刚才那句话 */
  replay(): void;
  /** 读一个词或一句话（选中的天气名、窗外的天气句子） */
  speak(text: string): void;
  label(en: string, zh: string): HTMLElement;
  /** 轻确认：一行说明 +「确定」和「先不要」 */
  confirm(opts: { en: string; zh: string; okEn: string; okZh: string; onOk: () => void }): void;
  /** 面板外的一行提示（许愿池上方的气泡，不朗读） */
  note(en: string, zh: string): void;
}

const wishId = (option: WeatherWishOption): string => `${option.phenomenon}${option.intensity}`;

/** 天气图标：祈愿选项用选项自己的图标；其它（雨夹雪、还不知道）按现象给 */
export function weatherIconOf(condition: WeatherCondition | null | undefined): string {
  if (!condition) return '🌡️';
  const option = weatherWishOption(condition.phenomenon, condition.intensity);
  if (option) return option.icon;
  return weatherPhraseFor(condition).icon;
}

const FAIRY_SVG = `<svg class="wf-fairy" viewBox="0 0 96 96" width="96" height="96" aria-hidden="true" focusable="false">
  <g class="wf-wings">
    <ellipse class="wf-wing wf-wing-l" cx="27" cy="47" rx="17" ry="10" transform="rotate(-28 27 47)" fill="#CFE8FF" fill-opacity="0.85" stroke="#FFFFFF" stroke-width="1.6"/>
    <ellipse class="wf-wing wf-wing-r" cx="69" cy="47" rx="17" ry="10" transform="rotate(28 69 47)" fill="#E9D8FF" fill-opacity="0.85" stroke="#FFFFFF" stroke-width="1.6"/>
  </g>
  <path d="M40 60 L34 88 Q48 93 62 88 L56 60 Z" fill="#C7A4F5" stroke="#9B7BE0" stroke-width="1.6" stroke-linejoin="round"/>
  <path d="M37 71 Q48 76 59 71" stroke="#FFFFFF" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.8"/>
  <circle cx="34" cy="66" r="4" fill="#FFE4D6"/><circle cx="62" cy="66" r="4" fill="#FFE4D6"/>
  <path d="M64 66 L76 30" stroke="#F3C96B" stroke-width="2.6" stroke-linecap="round"/>
  <path class="wf-star" d="M77 17 L80.4 24.6 L88 25.6 L82.2 31 L84 39 L77 34.8 L70 39 L71.8 31 L66 25.6 L73.6 24.6 Z" fill="#FDE047" stroke="#F6C43A" stroke-width="1.4" stroke-linejoin="round"/>
  <circle class="wf-spark" cx="90" cy="48" r="1.8" fill="#FDE047"/><circle class="wf-spark" cx="61" cy="14" r="1.5" fill="#FFF7AE"/>
  <path d="M31 40 Q31 17 48 17 Q65 17 65 40 Q60 31 48 30 Q36 31 31 40 Z" fill="#B28AE8"/>
  <circle cx="48" cy="41" r="15" fill="#FFE4D6"/>
  <path d="M33 37 Q36 25 48 25 Q60 25 63 37 Q56 30 48 32 Q40 30 33 37 Z" fill="#B28AE8"/>
  <path d="M39 44 Q42 41 45 44 M51 44 Q54 41 57 44" stroke="#5B2E48" stroke-width="1.8" fill="none" stroke-linecap="round"/>
  <circle cx="37.5" cy="48" r="2.4" fill="#FBC0C9" opacity="0.8"/><circle cx="58.5" cy="48" r="2.4" fill="#FBC0C9" opacity="0.8"/>
  <path d="M44 50 Q48 54 52 50" stroke="#5B2E48" stroke-width="1.6" fill="none" stroke-linecap="round"/>
  <circle cx="48" cy="18.5" r="2" fill="#FDE047"/>
</svg>`;

const sourceNote = (view: WeatherFairyView): { en: string; zh: string } => {
  if (!view.online && !view.realKnown) return { en: 'Cannot reach the sky right now', zh: '暂时连不上天气' };
  if (view.locationMode === 'auto') return { en: 'by your network (may not be exact)', zh: '按网络定位，可能不准' };
  if (view.locationMode === 'fallback') return { en: 'default city', zh: '默认城市' };
  return { en: 'chosen city', zh: '手动选择' };
};

const formatLeft = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

/** 打开面板；返回弹窗的把手（场景卸载时关掉） */
export function openWeatherFairy(host: WeatherFairyHost): ModalHandle {
  let selected: WeatherWishOption | null = null;
  let busy = false;
  let cityOpen = false;
  /** 仙女刚说的那一句（显示在气泡里，小喇叭重听） */
  let headLine: { en: string; zh: string } | null = host.say('wf_greet');
  const root = h('div', { class: 'weather-fairy', 'data-weather-fairy': 'open' });
  const head = h('div', { class: 'wf-head' });
  const outside = h('section', { class: 'wf-outside', 'aria-label': 'Real Weather 真实天气' });
  const magic = h('section', { class: 'wf-magic', 'aria-label': 'Magic Weather 魔法天气' });
  mount(root, head, outside, magic);

  const renderHead = (): void => {
    mount(
      head,
      h('span', { class: 'wf-art', html: FAIRY_SVG }),
      h(
        'div',
        { class: 'wf-speech' },
        candyBtn('🔊', 'purple', () => host.replay(), { class: 'wf-say', 'aria-label': 'Listen 再听一遍' }),
        h(
          'div',
          { class: 'wf-speech-text' },
          h('div', { class: 'wf-line', lang: 'en', 'data-wf-line': headLine?.en ?? '' }, headLine?.en ?? ''),
          headLine ? h('div', { class: 'wf-line-zh', lang: 'zh-CN' }, headLine.zh) : null,
        ),
      ),
    );
  };

  const renderOutside = (view: WeatherFairyView): void => {
    // 真实天气超过 60 分钟没有更新就当不知道（不拿旧数据冒充实况）
    const shown = view.realKnown ? view.real : null;
    const phrase = weatherPhraseFor(shown);
    const src = sourceNote(view);
    mount(
      outside,
      h('div', { class: 'wf-sec-title' }, host.label(FAIRY_WORDS.real, '真实天气')),
      h(
        'div',
        { class: 'wf-now', 'data-wf-real': shown ? `${shown.phenomenon}${shown.intensity}` : 'unknown' },
        h('span', { class: 'wf-icon', 'aria-hidden': 'true' }, weatherIconOf(shown)),
        h(
          'div',
          { class: 'wf-text' },
          candyBtn('🔊', 'purple', () => host.speak(phrase.en), { class: 'wf-say', 'aria-label': `Listen ${phrase.en}` }),
          h('div', { class: 'wf-phrase' }, h('b', { lang: 'en' }, phrase.en), h('small', { lang: 'zh-CN' }, phrase.zh)),
        ),
        h(
          'span',
          { class: 'wf-temp', 'data-wf-temp': view.temperatureC === null ? 'unknown' : String(view.temperatureC) },
          view.temperatureC === null ? '--°' : `${view.temperatureC > 0 ? '+' : ''}${Math.round(view.temperatureC)}°`,
        ),
      ),
      h(
        'div',
        { class: 'wf-city' },
        h('span', { 'data-wf-city': view.city }, view.city || '—'),
        h('small', null, host.label(src.en, src.zh)),
        candyBtn(host.label('Change', '换城市'), 'cream', () => {
          cityOpen = !cityOpen;
          render();
        }, { class: 'btn-xs wf-city-change', 'aria-expanded': cityOpen ? 'true' : 'false' }),
      ),
      cityOpen
        ? h(
            'div',
            { class: 'wf-city-list', 'data-wf-city-list': 'open' },
            candyBtn(host.label('Auto', '自动定位'), view.locationMode === 'auto' ? 'pink' : 'cream', () => host.setCity(null), {
              class: 'btn-xs wf-city-chip',
              'aria-pressed': view.locationMode === 'auto' ? 'true' : 'false',
            }),
            ...host.cities.map((city) =>
              candyBtn(city, city === view.city ? 'pink' : 'cream', () => host.setCity(city), { class: 'btn-xs wf-city-chip', 'aria-pressed': city === view.city ? 'true' : 'false' }),
            ),
          )
        : null,
    );
  };

  const renderMagic = (view: WeatherFairyView): void => {
    const left = Math.max(0, view.perDay - view.usedToday);
    const pips = Array.from({ length: view.perDay }, (_, i) => h('span', { class: `wf-pip${i < left ? ' is-left' : ''}`, 'aria-hidden': 'true' }, i < left ? '★' : '☆'));
    const title = h(
      'div',
      { class: 'wf-sec-title' },
      host.label(FAIRY_WORDS.magic, '魔法天气'),
      h('span', { class: 'wf-left', 'data-wf-left': String(left), 'aria-label': `${left} of ${view.perDay} wishes left` }, ...pips, h('span', { class: 'wf-left-text' }, `${left}/${view.perDay}`)),
    );
    const limited = left <= 0 && !view.magic;
    const active = view.magic && view.wishCondition && view.wishExpiresAt !== null ? weatherWishOption(view.wishCondition.phenomenon, view.wishCondition.intensity) ?? null : null;

    const activeBlock = active
      ? h(
          'div',
          { class: 'wf-active', 'data-wf-active': wishId(active) },
          h('span', { class: 'wf-icon', 'aria-hidden': 'true' }, active.icon),
          h('div', { class: 'wf-text wf-text-plain' }, h('b', { lang: 'en' }, active.en), h('small', { lang: 'zh-CN' }, active.zh)),
          h('span', { class: 'wf-left-time', 'data-wf-seconds': String(Math.max(0, Math.ceil((view.wishExpiresAt! - view.now) / 1000))) }, formatLeft(view.wishExpiresAt! - view.now)),
          candyBtn(host.label(FAIRY_WORDS.end, '结束魔法'), 'cream', () => {
            host.confirm({
              en: 'End the magic weather now? The wish is not given back.',
              zh: '现在就结束魔法天气吗？用掉的次数不退哦。',
              okEn: FAIRY_WORDS.end,
              okZh: '结束魔法',
              onOk: () => void endMagic(),
            });
          }, { class: 'wf-end' }),
        )
      : null;

    const grid = h(
      'div',
      { class: 'wf-grid', role: 'group', 'aria-label': 'Choose the magic weather 选一种魔法天气' },
      ...WEATHER_WISH_OPTIONS.map((option) => {
        const same = isSameWeatherWish(option, view.effective);
        const pressed = selected !== null && wishId(selected) === wishId(option);
        return candyBtn(
          h(
            'span',
            { class: 'wf-option-inner' },
            h('span', { class: 'wf-option-icon', 'aria-hidden': 'true' }, option.icon),
            h('span', { class: 'wf-option-en', lang: 'en' }, option.en),
            h('span', { class: 'wf-option-zh', lang: 'zh-CN' }, option.zh),
          ),
          pressed ? 'pink' : 'cream',
          () => {
            if (busy) return;
            if (same) {
              host.note('It is already this weather! No wish used.', '现在已经是这个天气啦，不消耗次数');
              headLine = host.say('wf_same');
              render();
              return;
            }
            selected = pressed ? null : option;
            if (selected) host.speak(option.en);
            render();
          },
          {
            class: `wf-option${same ? ' is-same' : ''}`,
            'data-wish': wishId(option),
            'aria-pressed': pressed ? 'true' : 'false',
            'aria-label': `${option.en} ${option.zh}`,
            disabled: busy || limited || !view.online,
            title: same ? '现在已经是这个天气啦，不消耗次数' : undefined,
          },
        );
      }),
    );

    const replacing = view.magic && selected !== null;
    const start = candyBtn(
      host.label(replacing ? 'Replace' : FAIRY_WORDS.start, replacing ? '替换' : '开始祈愿'),
      'pink',
      () => {
        if (!selected || busy) return;
        const option = selected;
        if (replacing) {
          host.confirm({ en: 'A new wish will use one more wish today.', zh: '换一个新的会再用掉今天的 1 次祈愿。', okEn: 'Replace', okZh: '替换', onOk: () => void makeWish(option, true) });
          return;
        }
        void makeWish(option, false);
      },
      { class: 'wf-start', disabled: busy || selected === null || left <= 0 || !view.online },
    );

    mount(
      magic,
      title,
      limited ? h('p', { class: 'wf-note', 'data-wf-note': 'limit' }, host.label('No more wishes today. Come back tomorrow!', '今天的魔法天气都用完啦，明天再来找天气仙女吧～')) : null,
      !limited && !view.online ? h('p', { class: 'wf-note', 'data-wf-note': 'offline' }, host.label('I cannot hear the sky right now. Try again later.', '天气仙女现在听不到天空的声音，等网络好了再来吧～')) : null,
      activeBlock,
      grid,
      h('div', { class: 'wf-foot' }, h('span', { class: 'wf-duration' }, host.label('30 minutes each', '每次 30 分钟')), start),
    );
  };

  const render = (): void => {
    const view = host.view();
    root.dataset.magic = view.magic ? 'true' : 'false';
    renderHead();
    renderOutside(view);
    renderMagic(view);
  };

  const makeWish = async (option: WeatherWishOption, replace: boolean): Promise<void> => {
    busy = true;
    selected = option;
    render();
    const outcome = await host.wish(option, replace);
    busy = false;
    if (outcome.ok) {
      selected = null;
      headLine = host.say('wf_start');
    } else if (outcome.reason === 'limit') {
      selected = null;
      host.note('No more wishes today. Come back tomorrow!', '今天的魔法天气都用完啦，明天再来找天气仙女吧～');
      headLine = host.say('wf_limit');
    } else if (outcome.reason === 'active') {
      // 服务器那边还有一条在生效（另一台设备许的愿）：面板照服务器说的重画
      selected = null;
    } else {
      host.note('I cannot hear the sky right now. Try again later.', '暂时连不上天气仙女，等网络好了再试～');
      headLine = host.say('wf_offline');
    }
    render();
  };
  const endMagic = async (): Promise<void> => {
    busy = true;
    selected = null;
    render();
    const outcome = await host.endWish();
    busy = false;
    headLine = outcome.ok ? host.say('wf_end') : host.say('wf_offline');
    render();
  };

  const scope = new SceneScope();
  render();
  const unwatch = host.watch(() => {
    if (!busy) render();
  });
  scope.every(1000, () => {
    const el = magic.querySelector<HTMLElement>('[data-wf-seconds]');
    if (!el) return;
    const left = Math.max(0, (host.view().wishExpiresAt ?? 0) - host.view().now);
    el.dataset.wfSeconds = String(Math.ceil(left / 1000));
    el.textContent = formatLeft(left);
  });

  return openModal({
    title: 'Weather Fairy 天气仙女',
    titleContent: host.label(FAIRY_WORDS.fairy, '天气仙女'),
    content: root,
    className: 'weather-fairy-modal',
    kind: 'dialogue',
    onClose: () => {
      unwatch();
      scope.dispose();
    },
  });
}
