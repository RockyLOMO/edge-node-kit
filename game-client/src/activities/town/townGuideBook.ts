/**
 * 小屋玄关实体书：小镇居民手册（book.town_guide · Doc 38 M7b §16.3 / T59）。
 *
 * 原则：
 * - 大幅清晰可阅读绘本风图书弹窗（非手机小屏），附翻页音效与英语朗读；
 * - 收纳原魔法贴纸图鉴「居民手册」分栏（里程碑、我的故事、隐藏星星）及小镇生活实用指南（双肩包优先、超市、银行）；
 * - 严禁任何一键传送按钮（绝不调用 game.go / game.goScene）。
 */
import type { Game } from '../../game';
import { resolveResidentProfile } from '../../core/actor/residentProfile';
import { HUMAN_NPC_IDS } from '../../core/actor/humanNpcs';
import { storyDone } from '../../core/education/progress';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount } from '../../ui/dom';
import { candyBtn, openModal, type ModalHandle } from '../../ui/feedback';
import { npcAvatar } from '../../ui/kit';
import { residentStatus, residentStatusLines } from '../../ui/scene/actor/residentStatus';
import { worldNpcs } from '../../ui/scene/actor/worldNpcs';
import { residentStoryPage } from '../../ui/scene/actor/residentStoryPage';

type GuideChapterId = 'guide' | 'residents' | 'shopping' | 'bank' | 'milestones' | 'stories' | 'discoveries';

const CHAPTERS: ReadonlyArray<{ id: GuideChapterId; icon: string; en: string; zh: string }> = [
  { id: 'guide', icon: '🏡', en: 'Town & Home', zh: '小镇与小屋' },
  { id: 'residents', icon: '👥', en: 'Residents', zh: '居民' },
  { id: 'shopping', icon: '🛒', en: 'Supermarket', zh: '超市与打工' },
  { id: 'bank', icon: '🏦', en: 'Starlight Bank', zh: '钱币与银行' },
  { id: 'milestones', icon: '🏅', en: 'Milestones', zh: '小镇里程碑' },
  { id: 'stories', icon: '📖', en: 'My Stories', zh: '我的故事' },
  { id: 'discoveries', icon: '🌟', en: 'Hidden Stars', zh: '隐藏星星' },
];

const STORY_IDS = [
  'story_first_decor',
  'story_bunny_birthday',
  'story_starlight_party',
  'story_p2_picnic',
  'story_p2_bear_shop',
  'story_p2_pet_birthday',
  'story_p2_flower_show',
  'story_p2_open_day',
] as const;

export function guideStoryIds(content: Game['content']): readonly string[] {
  const chains = [...content.questCatalog.byChain.values()].flat().filter((t) => t.kind === 'story');
  return [...new Set([...STORY_IDS, ...chains.map((t) => t.id)])];
}

export function openTownGuideBook(game: Game): ModalHandle {
  const lang = () => game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, lang());
  let chapter: GuideChapterId = 'guide';

  const root = h('div', {
    class: 'town-guide-book',
    'data-town-guide-book': 'true',
    'data-asset-id': 'book.town_guide',
  });

  const sceneLabel = (scene: string): string =>
    scene === 'town' ? '星语小镇' : scene === 'home' ? '我的小屋' : game.content.scene(scene)?.name ?? scene;

  const speakCard = (titleEn: string, titleZh: string, bodyEn: string, bodyZh: string, badge: string): HTMLElement =>
    h(
      'article',
      { class: 'tgb-card' },
      h(
        'div',
        { class: 'tgb-card-head' },
        h('span', { class: 'tgb-card-ico', 'aria-hidden': 'true' }, badge),
        h('h4', null, label(titleEn, titleZh)),
        candyBtn(label('Listen', '听英文'), 'cream', () => {
          game.audio.click();
          game.speakEn(bodyEn);
        }, { class: 'btn-xs', 'data-tgb-listen': 'true' }),
      ),
      h('p', { class: 'tgb-en', lang: 'en' }, bodyEn),
      h('p', { class: 'tgb-zh' }, bodyZh),
    );

  const renderChapter = (): HTMLElement => {
    const s = game.s;
    const c = game.content;

    if (chapter === 'guide') {
      return h(
        'div',
        { class: 'tgb-page', 'data-tgb-chapter': 'guide' },
        speakCard(
          'Welcome to Starry Town!',
          '欢迎来到星语小镇！',
          'Walk through your front door to explore Starry Town. Visit the Supermarket, Starlight Bank, Bakery, and Magic Garden on foot!',
          '从玄关家门走出去就能逛星语小镇啦！可以自己步行去星光超市、星光银行、面包房和魔法花园。',
          '🏡',
        ),
        speakCard(
          'Wear Your Backpack First!',
          '出门先背上双肩包！',
          'Tap the Bag Rack by the front door to wear your Backpack. A backpack keeps both hands free for pushing a shopping cart!',
          '点一点玄关挂包架背上双肩包！双肩包不占双手，去超市推购物车、装零食一路最顺滑。',
          '🎒',
        ),
        speakCard(
          'Check Your Star Phone',
          '随时翻看星光手机',
          'Open your Star Phone from the top bar to read Messages from Mayor Claire, check your Stickers, Photos, and Recipe Shopping Lists.',
          '点顶部栏的星光手机，可以读克莱尔镇长的短信、看贴纸、翻相册，还能用食谱 App 查看做菜还缺哪些食材。',
          '📱',
        ),
      );
    }

    if (chapter === 'residents') {
      // 短预算预热，名单不等待路线编译，余下位置由同一世界服务补齐。
      worldNpcs.prewarm(HUMAN_NPC_IDS);
      // 25 位实名居民：名字、职业、此刻在哪、在做什么、下一时段、营业时间（只读，不能传送）
      return h(
        'div',
        { class: 'tgb-page', 'data-tgb-chapter': 'residents' },
        h(
          'p',
          { class: 'tgb-summary' },
          label('Everyone follows a daily routine. Walk over to say hello!', '每位居民每天都有固定的作息，自己走过去打招呼吧！'),
        ),
        h(
          'ul',
          { class: 'tgb-resident-list' },
          ...HUMAN_NPC_IDS.map((id) => {
            const profile = resolveResidentProfile(c, id);
            if (!profile) return null;
            const def = profile.definition;
            const { line, memories } = residentStoryPage(game, profile);
            const status = residentStatus(id);
            return h(
              'li',
              { class: `tgb-resident is-${status?.state ?? 'pending'}`, 'data-tgb-resident': id },
              npcAvatar(game, id, 46, true),
              h(
                'div',
                { class: 'tgb-resident-copy' },
                h('strong', null, label(def.en, def.name)),
                def.titleEn || def.titleZh ? h('p', { class: 'muted small' }, label(def.titleEn ?? '', def.titleZh ?? '')) : null,
                // 三段故事与主动交谈读取同一人物档案。
                def.preference ? h('p', { class: 'tgb-resident-pref' }, '💛 ', label(def.preference.en, def.preference.zh)) : null,
                h('p', { class: 'tgb-resident-story', 'data-beat-id': line.beatId }, label(line.en, line.zh)),
                memories,
                h('div', { 'data-resident-presence': id }, ...(status ? residentStatusLines(status, lang()) : [])),
              ),
            );
          }),
        ),
      );
    }

    if (chapter === 'shopping') {
      return h(
        'div',
        { class: 'tgb-page', 'data-tgb-chapter': 'shopping' },
        speakCard(
          'One-Way Supermarket Shopping',
          '超市单向购物动线',
          'Borrow a shopping cart at the entrance before passing the one-way gate. If you carry a handbag, tap Put Bag in Cart and Take Cart!',
          '进购物区前先在入口借一辆购物车；如果手里提着包，直接点「放进车篮并推车」就能顺手放包并推车哦！',
          '🛒',
        ),
        speakCard(
          'No-Purchase Exit & Checkout',
          '无购物出口与装包结账',
          'If you do not buy anything, tap the No-Purchase Exit sign to see Boss Leo. After paying, take your bags out through the exit door!',
          '如果什么都不买，点购物区的「无购物出口」路标找阿阳老板放行即可；结账后记得把买好的食物装进包里带回家！',
          '💳',
        ),
        speakCard(
          'Work with Boss Leo',
          '在星光超市打工赚钱',
          'Talk to Boss Leo to put on a staff uniform and try Shopping Assistant, Stock Clerk, or Cashier jobs to earn Star Coins!',
          '找阿阳老板入职并穿上超市制服，可以体验采购帮手、三档难度补货员和收银员工作，赚取星光币工资！',
          '👔',
        ),
      );
    }

    if (chapter === 'bank') {
      return h(
        'div',
        { class: 'tgb-page', 'data-tgb-chapter': 'bank' },
        speakCard(
          'Wallet & Piggy Bank',
          '随身钱包与存钱罐',
          'Your pocket wallet holds bills, coins, and receipts for shopping. Keep extra coins and savings receipts safely in your Piggy Bank at home.',
          '随身钱包放日常花销的纸币、硬币和存单；多余的钱和银行存单可以安全存进家里的存钱罐。',
          '🐷',
        ),
        speakCard(
          'Take a Number at Starlight Bank',
          '在星光银行取号排队',
          'Use the Ticket Machine, sit on a bench, and listen for your number. Tellers help you exchange coins and save money for 1% daily interest!',
          '到星光银行先在取号机取号、坐长椅听叫号，柜员会帮你等额换零钱、存钱生息（每天 1% 单利）和凭存单取款！',
          '🎫',
        ),
      );
    }

    if (chapter === 'milestones') {
      return h(
        'div',
        { class: 'tgb-page', 'data-tgb-chapter': 'milestones' },
        h(
          'ol',
          { class: 'tgb-milestone-list' },
          ...c.raw.scenes.milestones.map((m, i) => {
            const got = s.progress.milestones.includes(m.id);
            const prevGot = i === 0 || s.progress.milestones.includes(c.raw.scenes.milestones[i - 1].id);
            const next = !got && prevGot;
            return h(
              'li',
              { class: `tgb-milestone${got ? ' is-done' : ''}${next ? ' is-next' : ''}` },
              h('span', { class: 'tgb-badge' }, got ? '🏅' : String(i + 1)),
              h(
                'div',
                { class: 'tgb-ms-copy' },
                h('strong', null, m.name),
                h('p', { class: 'muted small' }, m.desc),
                next && m.goals.length
                  ? h('ul', { class: 'tgb-goals' }, ...m.goals.map((g) => h('li', null, `☆ ${g.label}`)))
                  : null,
              ),
            );
          }),
        ),
      );
    }

    if (chapter === 'stories') {
      const stories = guideStoryIds(c);
      const confirmed = game.play?.confirmedProgress;
      const completed = (id: string) => !!confirmed && storyDone(confirmed, id);
      const doneCount = stories.filter(completed).length;
      return h(
        'div',
        { class: 'tgb-page', 'data-tgb-chapter': 'stories' },
        h('p', { class: 'tgb-summary' }, label(`Completed ${doneCount} / ${stories.length} stories`, `已完成 ${doneCount} / ${stories.length} 个小镇故事`)),
        h(
          'ul',
          { class: 'tgb-story-list' },
          ...stories.map((id) => {
            const t = c.templates.get(id);
            const done = completed(id);
            return h(
              'li',
              { class: `tgb-story-row${done ? ' is-done' : ''}` },
              h('span', null, done ? '✅' : '⭕'),
              h(
                'div',
                null,
                h('strong', null, t?.title ?? id),
                t?.summary ? h('div', { class: 'muted small' }, t.summary) : null,
              ),
            );
          }),
        ),
      );
    }

    const all = c.raw.scenes.discoveries;
    return h(
      'div',
      { class: 'tgb-page', 'data-tgb-chapter': 'discoveries' },
      h(
        'p',
        { class: 'tgb-summary' },
        label(
          `Found ${s.progress.discovered.length} / ${all.length} hidden stars`,
          `已找到 ${s.progress.discovered.length} / ${all.length} 颗隐藏星星`,
        ),
      ),
      h(
        'ul',
        { class: 'tgb-star-list' },
        ...all.map((d) => {
          const found = s.progress.discovered.includes(d.id);
          return h(
            'li',
            { class: found ? 'is-found' : '' },
            found ? '🌟 ' : '✧ ',
            found
              ? `在${sceneLabel(d.scene)}的${d.hint}找到了`
              : `还没找到：去${sceneLabel(d.scene)}的${d.hint}附近找找看`,
          );
        }),
      ),
    );
  };

  const render = () => {
    mount(
      root,
      h(
        'aside',
        { class: 'tgb-tabs', role: 'tablist', 'aria-label': 'Town Guide Chapters' },
        ...CHAPTERS.map((ch) =>
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': chapter === ch.id ? 'true' : 'false',
              class: `tgb-tab${chapter === ch.id ? ' active' : ''}`,
              'data-tgb-tab': ch.id,
              onclick: () => {
                if (chapter === ch.id) return;
                chapter = ch.id;
                game.audio.page();
                render();
              },
            },
            h('span', { class: 'tgb-tab-ico', 'aria-hidden': 'true' }, ch.icon),
            h('span', null, label(ch.en, ch.zh)),
          ),
        ),
      ),
      h('section', { class: 'tgb-content' }, renderChapter()),
    );
  };

  render();
  const handle = openModal({
    title: 'Town Guide Book / 小镇居民手册',
    titleContent: label('Town Guide Book', '小镇居民手册'),
    closeContent: label('Close Book', '合上手册'),
    kind: 'activity',
    className: 'modal-wide modal-town-guide',
    content: root,
    actions: [],
    onClose: () => {
      offSub();
      offPresence();
      game.voice.stop();
    },
  });
  const rendered = new WeakMap<HTMLElement, string>();
  const offPresence = worldNpcs.onPresenceUpdate(() => {
    if (chapter !== 'residents' || !root.isConnected) return;
    for (const node of root.querySelectorAll<HTMLElement>('[data-resident-presence]')) {
      const status = residentStatus(node.dataset.residentPresence!);
      if (!status) continue;
      const key = JSON.stringify(status);
      if (key === rendered.get(node)) continue;
      rendered.set(node, key);
      node.replaceChildren(...residentStatusLines(status, lang()));
      const row = node.closest('[data-tgb-resident]');
      if (row) row.className = `tgb-resident is-${status.state}`;
    }
  });
  const offSub = game.subscribe(() => {
    if (document.body.contains(root)) render();
  });
  return handle;
}
