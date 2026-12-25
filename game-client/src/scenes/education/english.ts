/**
 * 星光英语屋：听一听，选一选，选对后再跟读一句。
 * 题目在 core/englishTopics.ts 里。
 * 奖励（P1）：一组题全部独立完成（没听错、没看英文、没看中文提示）才有星星币——
 * 单词模式 6 币、短句模式 10 币（economy.json 的 englishRound）。用过提示的这一组没有奖励，练习记录照记。
 */
import { activityRng } from '../../core/education/playActivities';
import { makeId } from '../../core/rng';
import type { Game } from '../../game';
import { ENGLISH_TOPICS, cardsOfTopic, type EnglishCard, type EnglishTopic } from '../../core/education/englishTopics';
import { renderPattern } from '../../core/education/english';
import { artNode } from '../../ui/rendering/art';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, flyCoinsToHud } from '../../ui/feedback';
import type { Scene } from '../../ui/shell';
import { renderFlowerSVG, renderPaintSVG } from '../../renderers/home/flowers';
import { renderEnglishCardSVG } from '../../renderers/education/englishCards';
import { bilingual } from '../../ui/education/bilingual';

const TOPIC_EN: Record<string, string> = {
  food: 'Dessert Orders', body: 'Face and Ears', animals: 'Animal Friends', colors: 'Colors', clothes: 'Clothes', furniture: 'Furniture',
  garden: 'Garden Plants', manners: 'Good Manners', fruit: 'Fruit Basket', kitchen: 'Kitchen Tools', petActions: 'Pet Actions',
  position: 'Where Is the Ball?', weather: 'Town Weather', quantity: 'Count the Stars',
};

/** 卡片的画面 */
function cardArt(game: Game, card: EnglishCard): Element {
  if (card.picture) {
    const word = game.content.word(card.word)!;
    return svgNode(renderEnglishCardSVG(card, word.en, word.zh, game.content.petDef('rabbit')), { class: 'english-picture' });
  }
  if (card.asset) {
    const art = artNode(game.content, card.asset, { size: 100 });
    // 家具的图是按房间里的真实大小画的（比如小床 80×118）：包一层限高，选项卡片才一样高
    if (!card.asset.startsWith('furn.')) return art;
    const span = h('span', { class: 'english-art' });
    span.appendChild(art);
    return span;
  }
  if (card.color) return svgNode(renderPaintSVG(card.color, 104), { class: 'english-picture paint-svg' });
  if (card.flower) {
    const span = h('span', { class: 'english-picture english-flower' });
    span.innerHTML = renderFlowerSVG(card.flower, 96);
    return span;
  }
  return h('span', { class: 'english-picture', 'aria-hidden': 'true' }, card.icon ?? '✨');
}

export function englishScene(game: Game): Scene {
  /**
   * 43 号 H21：每一轮的 3–4 个目标和每道题的选项都从「这一轮的实例 id」取随机数：
   * 同一轮里题目固定、重听不变；做完这一轮再换下一轮的实例 id。
   */
  let roundId = makeId('round');
  let root: HTMLElement | null = null;
  let topic: EnglishTopic = ENGLISH_TOPICS[0];
  let deck: EnglishCard[] = [];
  let index = 0;
  let choices: EnglishCard[] = [];
  let inSentences = game.s.settings.curriculum === 'g2';
  let showEnglish = false;
  let showChinese = false;
  let listened = false;
  let playbackId = 0;
  let wrong = new Set<EnglishCard>();
  let done = false;
  let saving = false;
  let feedback: [string, string] = ['', ''];
  /** 这一组里有没有哪一题用过提示（听错、看英文、看中文提示）：用过就没有这一组的奖励 */
  let setHinted = false;

  const word = (card: EnglishCard) => game.content.word(card.word)!;
  const sentence = (card: EnglishCard) => {
    const pattern = card.pattern ? game.content.pattern(card.pattern) : undefined;
    return pattern ? renderPattern(pattern, [word(card).en]).sentence : card.line;
  };
  /** 这一题算不算独立完成：没有点错，也没有看英文、看中文提示 */
  const independent = (): boolean => wrong.size === 0 && !showChinese && !showEnglish;
  /** 这一组的奖励按单词模式还是短句模式算 */
  const roundMode = (): 'word' | 'sentence' => (inSentences || topic.dialogue ? 'sentence' : 'word');
  const roundCoins = (): number => game.content.raw.economy.englishRound[roundMode()].coins[0];

  function playPrompt(prompt: string): void {
    const id = ++playbackId;
    game.speakPrompt(prompt, {
      started: () => {
        if (id !== playbackId || !root) return;
        listened = true;
        for (const option of root.querySelectorAll<HTMLButtonElement>('[data-awaiting-audio]')) {
          option.disabled = false;
          option.removeAttribute('data-awaiting-audio');
        }
      },
      failed: () => {
        if (id !== playbackId || !root || listened) return;
        // 声音放不出来（片段播放失败、设备语音不可用）：改成看文字答题。不算独立听力，也不让孩子卡在这里
        showEnglish = true;
        setHinted = true;
        feedback = ['The sound did not play. Read the words and choose.', '声音没有播放出来，看文字来选吧。'];
        draw();
        root.querySelector<HTMLButtonElement>('.english-option:not(:disabled)')?.focus();
      },
    });
  }

  function startQuestion(): void {
    const card = deck[index];
    // 43 号 H21：这道题的三个选项由「这一轮 + 第几题」决定，固定不变
    const questionRng = activityRng(`${roundId}:${index}`, 0);
    choices = questionRng.shuffle([card, ...questionRng.shuffle(cardsOfTopic(topic).filter((choice) => choice !== card)).slice(0, 2)]);
    showEnglish = showChinese = listened = done = false;
    wrong = new Set();
    feedback = ['Listen and choose a picture.', '听一听，选出对应的图片。'];
    draw();
    const prompt = roundMode() === 'sentence' ? sentence(card) : word(card).en;
    if (game.s.settings.actionVoice && game.voice.canSpeakEnglish(game.content, prompt)) playPrompt(prompt);
  }

  function startTopic(selected: EnglishTopic): void {
    game.voice.stop();
    topic = selected;
    // 43 号 H21：一轮取 3–4 个互不相同的目标（卡片本身互不相同），由这一轮的实例 id 决定
    roundId = makeId('round');
    deck = activityRng(roundId, 0).shuffle(cardsOfTopic(topic)).slice(0, 4);
    index = 0;
    setHinted = false;
    startQuestion();
  }

  async function answer(choice: EnglishCard, canListen: boolean, option: HTMLElement | null): Promise<void> {
    // 金币从这个选项的位置飞出来：先趁它还在页面上记下位置（保存后整块会重画）
    const rect = option?.getBoundingClientRect();
    const origin = rect && rect.width ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
    if (done || saving || wrong.has(choice)) return;
    if (canListen && !listened && !showEnglish && !showChinese) {
      feedback = ['Listen first, or show the English words.', '先听题目，或点「看英文」。'];
      draw();
      root?.querySelector<HTMLButtonElement>('.english-listen')?.focus();
      return;
    }
    if (choice !== deck[index]) {
      wrong.add(choice);
      setHinted = true;
      feedback = ['Try again. You can listen or ask for a hint.', '再试一次吧。可以重听，也可以看提示。'];
      game.audio.gentle();
      draw();
      root?.querySelector<HTMLButtonElement>('.english-option:not(:disabled)')?.focus();
      return;
    }
    if (showChinese || showEnglish) setHinted = true;
    const own = canListen && listened && independent();
    if (!own) setHinted = true;
    const last = index === deck.length - 1;
    saving = true;
    draw();
    const saved = await game.do({
      type: 'learning', skillIds: [`en.word.${choice.word}`, ...(roundMode() === 'sentence' && choice.pattern ? [`en.pattern.${choice.pattern}`] : [])],
      outcome: own ? 'independent' : 'hinted',
      label: `英语屋 · ${topic.title}`,
    });
    // 43 号 H16：每答对一道题记一条结构化证据（题目 = 这一题的目标词；点错或看过提示就不算「第一次就对」）
    if (saved) {
      void game.do({
        type: 'activityEvidence',
        evidence: {
          instanceId: `${roundId}_${index}`,
          activityId: 'english',
          level: 0,
          skillId: `en.word.${choice.word}`,
          questionIds: [choice.word],
          answers: [1],
          misses: wrong.size,
          hints: showChinese || showEnglish ? 1 : 0,
        },
      });
    }
    // 这一组的最后一题：整组都独立完成才发奖励（规则里按「第几组」去重，同一组不会发两次）。
    // 用过提示的组不提交：game.do 只说明「保存成功」，不代表发了奖励，所以要不要发在这里判断
    const rewarded = saved && last && !setHinted ? await game.do({ type: 'englishSet', topic: topic.id, mode: roundMode(), independent: true }) : false;
    saving = false;
    if (!root) return;
    if (saved) {
      done = true;
      if (!last) feedback = ['Well done! Say it with us.', '选对啦！跟着示范读一句。'];
      else {
        feedback = rewarded
          ? [`You did it yourself! You earned ${roundCoins()} star coins.`, `这一组全部自己完成啦！奖励 ${roundCoins()} 个星星币！`]
          : ['Round complete! Listen without hints next time to earn star coins.', '这一组完成啦！下一组全部自己听出来，就能得到星星币哦～'];
        if (rewarded && origin) flyCoinsToHud(origin.x, origin.y, 5);
      }
      game.audio.sparkle();
      game.speakEn(topic.dialogue ? word(choice).en : sentence(choice));
    } else {
      feedback = ['Progress could not be saved. Choose again to retry.', '这次进度没能保存，点选项再试一次。'];
    }
    draw();
    root.querySelector<HTMLButtonElement>(saved ? '.english-next' : '.english-option:not(:disabled)')?.focus();
  }

  function draw(): void {
    if (!root) return;
    const card = deck[index];
    const fullLine = inSentences || topic.dialogue;
    const prompt = fullLine ? sentence(card) : word(card).en;
    const example = topic.dialogue ? word(card).en : sentence(card);
    const settings = game.s.settings;
    const label = (en: string, zh: string) => bilingual(en, zh, settings.languageMode);
    const canListen = game.voice.canSpeakEnglish(game.content, prompt);
    const reveal = showEnglish || !canListen || done;
    const awaitingAudio = !reveal && !showChinese && !listened && !saving;
    mount(root, h('div', { class: 'english-room' },
      h('aside', { class: 'english-sidebar' },
        h('h1', null, label('English Room', '星光英语屋')),
        h('p', null, label('Listen, choose, and say it with us.', '听一听，选一选。选对后再跟读一句。')),
        h('div', { class: 'english-topics', role: 'group', 'aria-label': '英语主题' },
          ENGLISH_TOPICS.map((entry) => h('button', {
            type: 'button', 'aria-pressed': String(topic === entry), disabled: saving || null,
            onclick: () => {
              startTopic(entry);
              root?.querySelector<HTMLButtonElement>('.english-topics [aria-pressed="true"]')?.focus();
            },
          }, entry.icon, label(TOPIC_EN[entry.id], entry.title))),
        ),
      ),
      h('section', { class: 'glass-card english-board', 'aria-label': '英语练习' },
        h('div', { class: 'row wrap english-board-top' },
          h('h2', { class: 'section-title' }, label(TOPIC_EN[topic.id], topic.title)),
          h('span', { class: 'english-progress' }, `${index + 1} / ${deck.length}`),
        ),
        !topic.dialogue && settings.curriculum === 'both' ? h('div', { class: 'row wrap', role: 'group', 'aria-label': '练习难度' },
          [false, true].map((sentences) => h('button', {
            type: 'button', class: `mini-chip${inSentences === sentences ? ' active' : ''}`,
            'aria-pressed': String(inSentences === sentences), disabled: saving || null,
            onclick: () => {
              if (inSentences === sentences) return;
              inSentences = sentences;
              startTopic(topic);
              root?.querySelector<HTMLButtonElement>('.mini-chip.active')?.focus();
            },
            'aria-label': sentences ? '短句' : '单词',
          }, sentences ? label('Phrases', '短句') : label('Words', '单词'))),
        ) : null,
        // 这一组能拿多少星星币、现在还是不是全部自己听出来的
        h('p', { class: 'english-round' }, setHinted
          ? label(`Hints used. Earn ${roundCoins()} coins next round by listening without hints.`, `这一组用过了提示，没有星星币；下一组全部自己听出来可以得 ${roundCoins()} 个。`)
          : label(`Earn ${roundCoins()} star coins by listening without hints.`, `这一组全部自己听出来的话，可以得 ${roundCoins()} 个星星币。`)),
        h('div', { class: 'english-question' },
          reveal ? h('p', { lang: 'en' }, done ? example : prompt) : h('p', null, label('Listen and choose.', '听完再选一选')),
          done ? h('span', null, topic.dialogue ? word(card).zh : card.zh) :
            showChinese ? h('span', null, fullLine ? card.zh : word(card).zh) : null,
        ),
        h('div', { class: 'row wrap english-tools' },
          settings.voice && (canListen || done) ? candyBtn(done ? label('Listen Again', '听示范') : label('Listen', '听题目'), 'purple', () => {
            if (done) game.speakEn(example);
            else playPrompt(prompt);
          }, { class: 'english-listen', disabled: saving || null, 'aria-label': done ? '听示范' : '听题目' }) : null,
          !reveal ? candyBtn(label('Show English', '看英文'), 'cream', () => {
            // 看过英文或中文提示，这一组就不算「全部自己听出来」：马上告诉孩子，免得做完才发现没有奖励
            showEnglish = true;
            setHinted = true;
            draw();
            root?.querySelector<HTMLButtonElement>('.english-option:not(:disabled)')?.focus();
          }, { disabled: saving || null, 'aria-label': '看英文' }) : null,
          !done && !showChinese ? candyBtn(label('Chinese Hint', '中文提示'), 'cream', () => {
            showChinese = true;
            setHinted = true;
            draw();
            root?.querySelector<HTMLButtonElement>('.english-option:not(:disabled)')?.focus();
          }, { disabled: saving || null, 'aria-label': '中文提示' }) : null,
        ),
        h('div', { class: 'english-options' }, choices.map((choice) => h('button', {
          type: 'button', class: `english-option${done && choice === card ? ' correct' : wrong.has(choice) ? ' retry' : ''}`,
          'aria-label': topic.dialogue ? word(choice).en : word(choice).zh,
          disabled: (done || saving || wrong.has(choice) || awaitingAudio) || null,
          'data-awaiting-audio': awaitingAudio && !wrong.has(choice) ? '' : null,
          onclick: (e: MouseEvent) => void answer(choice, canListen, e.currentTarget as HTMLElement),
        }, cardArt(game, choice),
        topic.dialogue ? h('span', { lang: 'en' }, word(choice).en) : null))),
        h('p', { class: 'english-feedback', role: 'status' }, label(...feedback)),
        done ? candyBtn(index === deck.length - 1 ? label('Play Again', '再练一组') : label('Next', '下一题'), 'mint', () => {
          game.voice.stop();
          if (++index === deck.length) startTopic(topic);
          else startQuestion();
          root?.querySelector<HTMLButtonElement>('.english-listen, .english-option')?.focus();
        }, { class: 'english-next', 'aria-label': index === deck.length - 1 ? '再练一组' : '下一题' }) : null,
      ),
    ));
  }

  return {
    mount(view) {
      root = view;
      startTopic(topic);
    },
    unmount() {
      root = null;
      game.voice.stop();
    },
  };
}
