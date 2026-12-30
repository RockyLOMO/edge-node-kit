/**
 * 厨房工作站：拿盘子 → 加材料 → 搅拌 / 烘烤 → 装饰 → 端出去。
 * 店铺按配方供应食材，个人面粉由调用方在出品时结算。
 */
import type { Game } from '../../game';
import type { RecipeDef } from '../../core/types';
import { addIngredient, addTopping, isFinished, newSession, progressOf, removeTopping, stageOf, undoIngredient, type CookSession } from '../../core/kitchen/cooking';
import { h, mount } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { toast } from '../../ui/feedback';
import { SceneScope } from '../../ui/scope';
import { renderFoodSVG, renderIngredientSVG } from '../../renderers/kitchen/food';

export interface KitchenOptions {
  recipe: string;
  /** 订单要求的顶料；自由厨房为空数组 */
  requiredToppings: string[];
  onReady: () => void | Promise<boolean>;
  /** 结果未知时，重试之前保持提交中的顶料不变。 */
  checkingResult?: () => boolean;
  /** 仅用于恢复同一笔已提交过的个人甜品预览。 */
  restoreToppings?: readonly string[];
}

const VESSEL_NAME: Record<RecipeDef['vessel'], string> = { plate: '盘子', cup: '杯子', glass: '玻璃杯' };
/** 43 号 H07：提示里的英文统一用单数名词，和朗读的那句「Take a …」一致 */
const VESSEL_EN: Record<RecipeDef['vessel'], string> = { plate: 'plate', cup: 'cup', glass: 'glass' };
const VESSEL_SVG: Record<RecipeDef['vessel'], string> = {
  plate: '<ellipse cx="48" cy="58" rx="44" ry="12" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="2.4"/><ellipse cx="48" cy="55" rx="32" ry="7" fill="none" stroke="#FDE68A" stroke-width="1.6" stroke-dasharray="4 3"/>',
  cup: '<path d="M24 18 L72 18 L64 66 L32 66 Z" fill="#FDE2C8" stroke="#B45309" stroke-width="2.4"/><path d="M22 18 C22 10, 74 10, 74 18 Z" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="2.2"/><line x1="58" y1="4" x2="54" y2="20" stroke="#EC4899" stroke-width="4" stroke-linecap="round"/>',
  glass: '<path d="M26 10 L70 10 L64 68 L32 68 Z" fill="rgba(224,242,254,0.85)" stroke="#38BDF8" stroke-width="2.4"/>',
};
const PILE_SPOTS: Array<[number, number]> = [
  [28, 30],
  [46, 24],
  [62, 32],
  [36, 44],
  [54, 44],
  [45, 34],
  [22, 44],
  [66, 46],
];

export class Kitchen {
  readonly el = h('div', { class: 'kitchen' });
  /** 当前这一份甜品的制作进度（只读） */
  readonly session: CookSession;
  private busy: 'stir' | 'bake' | null = null;
  private readonly scope = new SceneScope();
  private def: RecipeDef;
  private destroyed = false;
  private finishing = false;
  private submitted = false;

  constructor(
    private game: Game,
    private opts: KitchenOptions,
  ) {
    this.def = game.content.recipes.get(opts.recipe) ?? game.content.raw.recipes.recipes[0];
    this.session = newSession(this.def.id);
    if (opts.restoreToppings) {
      this.session.plate = true;
      this.session.added = Object.fromEntries(this.def.ingredients.map(({ id, count }) => [id, count]));
      this.session.stirred = this.def.process.includes('stir');
      this.session.baked = this.def.process.includes('bake');
      this.session.toppings = opts.restoreToppings.filter((id) => game.content.raw.recipes.toppings.includes(id)).slice(0, 8);
    }
    // 构造时就渲染好：调用方可以直接把 el 挂到页面上
    this.render();
  }

  destroy(): void {
    this.destroyed = true;
    this.scope.dispose();
  }

  private async ready(): Promise<void> {
    if (this.finishing || this.submitted) return;
    this.finishing = true;
    this.render();
    try {
      const accepted = await this.opts.onReady();
      if (accepted === false) return;
      this.submitted = true;
      this.game.audio.fanfare();
      this.game.speakAction(this.def.en);
    } finally {
      this.finishing = false;
      if (!this.destroyed) this.render();
    }
  }

  mount(parent: HTMLElement): HTMLElement {
    parent.appendChild(this.el);
    return this.el;
  }

  private later(fn: () => void, ms: number): void {
    this.scope.after(ms, fn);
  }

  private add(id: string): void {
    const label = (en: string, zh: string) => bilingual(en, zh, this.game.s.settings.languageMode);
    if (!this.session.plate) {
      toast(label(`Take a ${VESSEL_EN[this.def.vessel]} first!`, `先拿一个${VESSEL_NAME[this.def.vessel]}吧～`), 'gentle');
      this.game.audio.gentle();
      return;
    }
    if (addIngredient(this.session, this.def, id)) {
      this.game.audio.pop();
      const ingredient = this.game.content.ingredients.get(id);
      if (ingredient) this.game.speakAction(ingredient.en);
    } else {
      // 配方里没有或多加了：温柔提示，不扣任何东西
      this.game.audio.gentle();
      const need = this.def.ingredients.find((i) => i.id === id);
      const ing = this.game.content.ingredients.get(id);
      toast(need
        ? label(`${ing?.en ?? 'It'} is enough already`, `${ing?.zh ?? ''}已经够啦`)
        : label(`This recipe does not use ${ing?.en ?? 'it'}.`, `这个配方里不用${ing?.zh ?? '它'}哦`), 'gentle');
    }
    this.render();
  }

  private process(kind: 'stir' | 'bake'): void {
    if (this.busy) return;
    this.busy = kind;
    this.game.audio.sparkle();
    this.game.speakAction(kind === 'stir' ? 'Stir the mixture.' : 'Put it in the oven.');
    this.render();
    this.later(() => {
      if (kind === 'stir') this.session.stirred = true;
      else this.session.baked = true;
      this.busy = null;
      this.game.audio.fanfare();
      this.render();
    }, kind === 'stir' ? 1100 : 1700);
  }

  private stageArt(): HTMLElement {
    const s = this.session;
    const box = h('div', { class: `kitchen-stage${this.busy ? ` is-busy busy-${this.busy}` : ''}`, 'aria-hidden': 'true' });
    if (!s.plate) {
      box.innerHTML = `<div class="plate-hint"><svg viewBox="0 0 96 72" width="150" height="112"><ellipse cx="48" cy="40" rx="42" ry="24" fill="none" stroke="#F9A8D4" stroke-width="2.5" stroke-dasharray="6 5"/></svg><span>Take a ${VESSEL_EN[this.def.vessel]} first!<br>先拿一个${VESSEL_NAME[this.def.vessel]}吧</span></div>`;
    } else if (isFinished(s, this.def)) {
      box.innerHTML = `<div class="dish">${renderFoodSVG(this.def, s.toppings, 180)}</div>`;
    } else {
      const added = Object.entries(s.added).flatMap(([id, n]) => Array(n).fill(id));
      const c = this.game.content;
      const pile = added
        .slice(0, PILE_SPOTS.length)
        .map((id, i) => {
          const ing = c.ingredients.get(id);
          if (!ing) return '';
          const [dx, dy] = PILE_SPOTS[i];
          return `<span class="pile-item" style="left:${dx}px;top:${dy}px">${renderIngredientSVG(ing.id, ing.en, ing.zh, 34)}</span>`;
        })
        .join('');
      box.innerHTML = `<div class="vessel"><svg viewBox="0 0 96 76" width="190" height="150">${VESSEL_SVG[this.def.vessel]}</svg><div class="pile">${pile}</div></div>`;
    }
    return box;
  }

  private render(): void {
    const c = this.game.content;
    const def = this.def;
    const s = this.session;
    const stage = stageOf(s, def);
    const checkingResult = this.opts.checkingResult?.() ?? false;
    const decorationsLocked = this.finishing || this.submitted || checkingResult;
    const progress = progressOf(s, def);
    const label = (en: string, zh: string) => bilingual(en, zh, this.game.s.settings.languageMode);
    const stepList = [
      { en: 'Plate', zh: `拿${VESSEL_NAME[def.vessel]}` },
      { en: 'Add', zh: '加材料' },
      ...def.process.map((p) => (p === 'stir' ? { en: 'Mix', zh: '搅拌' } : { en: 'Bake', zh: '烘烤' })),
      { en: 'Decorate', zh: '装饰' },
    ];
    const doneProcess = (def.process.includes('stir') && s.stirred ? 1 : 0) + (def.process.includes('bake') && s.baked ? 1 : 0);
    const current = stage === 'plate' ? 0 : stage === 'ingredients' ? 1 : stage === 'process' ? 2 + doneProcess : stepList.length - 1;
    // 进度点 + 英主中辅短标签（外层已经有 ①②③ 的大流程，这里不再重复编号）
    const pills = stepList.map((st, i) => h('span', { class: `step-pill${i < current ? ' done' : i === current ? ' active' : ''}` }, h('span', { class: 'kitchen-step-dot', 'aria-hidden': 'true' }), label(st.en, st.zh)));

    const isRequired = (id: string): boolean => this.opts.requiredToppings.includes(id);
    const placed = h(
      'div',
      { class: 'toppings-placed' },
      ...s.toppings.map((t, i) => {
        const ing = c.ingredients.get(t);
        return ing
          ? h(
              'button',
              {
                type: 'button',
                class: 'topping-chip',
                disabled: decorationsLocked,
                'aria-label': `Take off ${ing.en} 拿走${ing.zh}`,
                onclick: () => {
                  removeTopping(s, i);
                  this.game.audio.click();
                  this.render();
                },
              },
              renderIngredientSvgNode(ing, 28),
              ing.zh,
              ' ✕',
            )
          : null;
      }),
    );

    let actions: HTMLElement;
    if (stage === 'plate') {
      actions = h(
        'div',
        { class: 'kitchen-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'candy-btn btn-gold',
            onclick: () => {
              s.plate = true;
              this.game.audio.pop();
              this.game.speakAction(`Take a ${def.vessel}.`);
              this.render();
            },
          },
          label(`Take a ${def.vessel}`, `拿一个${VESSEL_NAME[def.vessel]}`),
        ),
      );
    } else if (stage === 'ingredients') {
      actions = h(
        'div',
        { class: 'kitchen-actions' },
        h('p', { class: 'muted' }, label('Tap the ingredients into the dish, following the recipe. If you tap a wrong one, just tap it below to take it back.', '按配方把材料点进盘子里。点错了不要紧，点下面的材料可以拿回来。')),
        h(
          'div',
          { class: 'added-list' },
          ...Object.entries(s.added).map(([id, n]) =>
            h(
              'button',
              {
                type: 'button',
                class: 'added-chip',
                'aria-label': `Take back one ${c.ingredients.get(id)?.en ?? ''} 拿回一颗${c.ingredients.get(id)?.zh ?? ''}`,
                onclick: () => {
                  undoIngredient(s, id);
                  this.game.audio.click();
                  this.render();
                },
              },
              `${c.ingredients.get(id)?.zh ?? id} ×${n} ✕`,
            ),
          ),
        ),
      );
    } else if (stage === 'process') {
      actions = h(
        'div',
        { class: 'kitchen-actions' },
        h('p', { class: 'muted' }, label('All the ingredients are in! Next:', '材料齐啦！接下来：')),
        h(
          'div',
          { class: 'row' },
          def.process.includes('stir') && !s.stirred
            ? h('button', { type: 'button', class: 'candy-btn btn-purple', disabled: !!this.busy, onclick: () => this.process('stir') }, label('Stir', '搅拌均匀'))
            : null,
          def.process.includes('bake') && !s.baked
            ? h('button', { type: 'button', class: 'candy-btn btn-gold', disabled: !!this.busy, onclick: () => this.process('bake') }, label('Bake', '放进烤箱烤一烤'))
            : null,
        ),
      );
    } else {
      const missing = this.opts.requiredToppings.filter((t) => !s.toppings.includes(t));
      actions = h(
        'div',
        { class: 'kitchen-actions' },
        missing.length ? h('p', { class: 'order-need' }, label('The guest also wants:', '客人还想要：'), ...missing.map((t) => {
          const ing = c.ingredients.get(t);
          return h('span', { class: 'target-chip' }, ing ? label(ing.en, ing.zh) : t);
        })) : null,
        placed,
        h(
          'div',
          { class: 'toppings-grid' },
          ...c.raw.recipes.toppings.map((t) => {
            const ing = c.ingredients.get(t);
            return ing
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: `ing-tile${isRequired(t) ? ' is-required' : ''}${s.toppings.includes(t) ? ' selected' : ''}`,
                    disabled: decorationsLocked,
                    'aria-label': `加一点${ing.zh}（${ing.en}）${this.opts.requiredToppings.includes(t) ? '（客人想要）' : ''}`,
                    onclick: () => {
                      if (addTopping(s, t)) {
                        this.game.audio.pop();
                        this.game.speakAction(ing.en);
                      } else toast(label('Too many decorations will hide the treat!', '装饰太多会盖不住甜品哦～'), 'gentle');
                      this.render();
                    },
                  },
                  renderIngredientSvgNode(ing, 40),
                  h('span', { class: 'opt-name' }, label(ing.en, ing.zh)),
                  this.opts.requiredToppings.includes(t) ? h('span', { class: 'need-badge' }, label('Guest wants', '客人想要')) : null,
                )
              : null;
          }),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              type: 'button',
              class: 'candy-btn btn-mint',
              disabled: missing.length > 0 || this.finishing || this.submitted,
              title: missing.length ? '先把客人想要的顶料加上吧' : '',
              onclick: () => void this.ready(),
            },
            this.finishing ? label('Saving', '保存中')
              : checkingResult ? label('Check result', '核对结果')
              : missing.length ? label('Add the Decorations', '还差一点装饰…')
              : label('Ready to Serve', '做好啦，端出去！'),
          ),
        ),
      );
    }

    mount(
      this.el,
      h(
        'div',
        { class: 'kitchen-top' },
        this.stageArt(),
        h(
          'div',
          { class: 'recipe-card' },
          h('div', { class: 'recipe-name' }, label(def.en, def.name)),
          h('div', { class: 'recipe-price' }, label(`Price: ${def.price} star coins`, `售价 ${def.price} 星星币`)),
          h(
            'ul',
            { class: 'recipe-ingredients' },
            ...def.ingredients.map((ing) => {
              const d = c.ingredients.get(ing.id);
              const have = s.added[ing.id] ?? 0;
              const remaining = Math.max(0, ing.count - have);
              return h('li', { class: remaining ? '' : 'done' }, d ? renderIngredientSvgNode(d, 28) : null,
                h('span', { class: 'ingredient-name', 'data-zh': d?.zh ?? ing.id }, label(d?.en ?? ing.id, d?.zh ?? ing.id)),
                h('b', null, `${have}/${ing.count}`),
                h('small', { class: 'recipe-count' }, remaining ? label(`Need ${remaining} more`, `还需 ${remaining} 份`) : label('All in', '已配齐')));
            }),
          ),
        ),
      ),
      h('div', { class: 'kitchen-steps' }, ...pills),
      h('div', { class: 'progress-track' }, h('div', { class: 'progress-fill', style: { width: `${Math.round(progress * 100)}%` } })),
      stage === 'ingredients'
        ? h(
            'div',
            { class: 'ingredients-grid' },
            ...[...c.raw.recipes.ingredients].sort((a, b) => Number(def.ingredients.some((item) => item.id === b.id)) - Number(def.ingredients.some((item) => item.id === a.id))).map((ing) =>
              h(
                'button',
                {
                  type: 'button',
                  class: 'ing-tile',
                  'data-kitchen-ingredient': ing.id,
                  disabled: !s.plate,
                  'aria-label': `加入${ing.zh}（${ing.en}）`,
                  onclick: () => this.add(ing.id),
                },
                renderIngredientSvgNode(ing, 44),
                h('span', { class: 'opt-name' }, label(ing.en, ing.zh)),
              ),
            ),
          )
        : null,
      actions,
    );
  }
}

function renderIngredientSvgNode(ing: { id: string; en: string; zh: string }, size: number): HTMLElement {
  const span = h('span', { class: 'ing-art' });
  span.innerHTML = renderIngredientSVG(ing.id, ing.en, ing.zh, size);
  return span;
}
