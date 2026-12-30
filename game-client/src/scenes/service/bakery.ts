import { openSharing } from '../../activities/education/sharing';
import { openCheckoutCounter, type CheckoutItem } from '../../activities/supermarket/checkoutCounter';
import { BAKERY_MENU, type BakeryMenuDef } from '../../core/inventory/shopCatalog';
import { LivingShopStage, type ShopStationSpec } from '../../ui/service/shopStage';
import { SceneScope, type Disposer } from '../../ui/scope';
import { bilingual } from '../../ui/education/bilingual';
/**
 * 甜甜圈魔法屋：营业 / 自由厨房 / 店铺布置。
 * 营业时可以选「直接端给客人」（不算账），也可以进收银台算一算；
 * 营业由店铺备货，自由厨房出品时结算自备的普通面粉。
 * P1：散客订单有三档难度星级（★ 基础散客 / ★★ 双份甜品 / ★★★ 派对大订单），星级决定点几份、算什么题、给多少星星币；
 * 心愿和故事的订单按模板的星级算。
 */
import type { Game } from '../../game';
import type { ActiveOrder, MathTask, MathTemplateId, Outcome, RecipeDef, StepDef, Tier, WalkInOrderItem } from '../../core/types';
import { draftOf, questStepScene } from '../../core/education/quests';
import { generateMathTask } from '../../core/education/mathgen';
import { levelCapFor, levelOf, templatesForCurriculum } from '../../core/education/learning';
import { Rng, hashSeed, makeId } from '../../core/rng';
import { orderSignature, pickFreshOrder } from '../../core/service/walkInOrders';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { rewardText, tierLabel, tierLevel, tierOf, tierPool, tierReward } from '../../core/education/tiers';
import { canJoinResidentPool, resolveHumanNpcId } from '../../core/actor/humanNpcs';
import type { Scene } from '../../ui/shell';
import { h, mount, type Child } from '../../ui/dom';
import { candyBtn, flyCoinsFrom, openModal, toast } from '../../ui/feedback';
import { artNode, svgSpan } from '../../ui/rendering/art';
import { hintBubble, npcAvatar, sceneHint, tabBar } from '../../ui/kit';
import { Kitchen } from '../../activities/kitchen/kitchen';
import { Cashier } from '../../activities/education/cashier';
import { RoomEditor } from '../../activities/home/roomEditor';
import { renderFoodSVG } from '../../renderers/kitchen/food';
import { bakeryFlourSources } from '../../../../shared/kitchen/bakerySources';
import { physicalOfSave } from '../../core/inventory/inventory';
import { enterKitchen, leaveKitchen, pendingKitchenCommand, retryKitchen, submitKitchen } from '../../storage/kitchenGateway';
import type { EconomyGatewayResult } from '../../storage/economyGateway';

type Tab = 'live' | 'serve' | 'free' | 'shop';
type Phase = 'cook' | 'choose' | 'math' | 'done';

interface OrderItem {
  recipe: string;
  toppings: string[];
  qty: number;
}

interface Order {
  id: string;
  source: 'walkin' | 'quest';
  npc: string;
  items: OrderItem[];
  /** 结账要练的数学模板；undefined 表示由系统按家长设置挑选 */
  mathTemplate?: MathTemplateId;
  payOptional: boolean;
  questId?: string;
  line: string;
  /** 难度星级：散客按接单时选的，心愿 / 故事按模板的 */
  tier: Tier;
  /** 43 号 H11：散客订单的结账题目难度档（接单时定下，刷新后仍是同一题） */
  level?: number;
}

const MUL_RANGE: Array<[number, number, number]> = [
  [2, 3, 4],
  [2, 5, 6],
  [2, 9, 9],
];

function pairsOf<T>(list: T[]): Array<[T, T]> {
  const out: Array<[T, T]> = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) out.push([list[i], list[j]]);
  return out;
}

export function bakeryScene(game: Game): Scene {
  const c = () => game.content;
  /** 43 号 H07：界面上的中英文标签统一走 bilingual（英文主、中文辅），顺序跟着家长的语言设置 */
  const label = (en: string, zh: string): HTMLElement => bilingual(en, zh, game.s.settings.languageMode);
  /** 食谱名：内容里有英文名就显示双语 */
  const recipeLabel = (id: string): Child => {
    const def = c().recipes.get(id);
    return def ? label(def.en, def.name) : id;
  };
  let root: HTMLElement | null = null;
  let tab: Tab = 'live';
  let liveStage: LivingShopStage | null = null;
  const pastryTray = new Map<string, { item: BakeryMenuDef; qty: number }>();
  let order: Order | null = null;
  let sceneScope: SceneScope | null = null;
  let cancelGreeting: Disposer | null = null;
  let phase: Phase = 'cook';
  let itemIndex = 0;
  let made: Array<{ recipe: string; toppings: string[] }> = [];
  let kitchen: Kitchen | null = null;
  let cashier: Cashier | null = null;
  let completing = false;
  let freeRecipe: string | null = null;
  let freeKitchen: Kitchen | null = null;
  let freeReady = false;
  let freeToppings: readonly string[] = [];
  let freeSaved = false;
  let freeSaving = false;
  let freeSubmitting = false;
  let freeError: Extract<EconomyGatewayResult, { ok: false }> | null = null;
  let access: Promise<EconomyGatewayResult> | null = null;
  let shop: RoomEditor | null = null;
  /** 接单时已经学会的食谱，用来在完成时告诉玩家「你学会了新甜品」 */
  let wasKnown = new Set<string>();
  const off = game.subscribe(() => draw());

  const known = (): RecipeDef[] => game.s.inventory.recipes.map((id) => c().recipes.get(id)).filter((r): r is RecipeDef => !!r);
  const level = (templateId: MathTemplateId): number => levelOf(game.s.learning, `math.${templateId}`, levelCapFor(game.s.settings.curriculum, templateId));
  /** 孩子当前的难度档，再限制在这一档星级允许的范围里（一星单不超过难度 0，三星单的乘法一律是大单） */
  const levelFor = (tier: Tier, templateId: MathTemplateId): number => tierLevel(tier, templateId, level(templateId));

  const itemLine = (it: OrderItem): string => {
    const def = c().recipes.get(it.recipe);
    const tops = it.toppings.map((t) => c().ingredients.get(t)?.zh ?? '').join('、');
    return `${it.qty > 1 ? `${it.qty} 份` : '一份'}${def?.name ?? it.recipe}${tops ? `（加${tops}）` : ''}`;
  };
  const orderEnglish = (o: Order): string => `Can I have ${o.items.map((item) => {
    const food = c().recipes.get(item.recipe)?.en ?? item.recipe;
    const toppings = item.toppings.map((id) => c().ingredients.get(id)?.en).filter(Boolean).join(' and ');
    return `${item.qty} ${item.qty === 1 ? 'serving' : 'servings'} of ${food}${toppings ? ` with ${toppings}` : ''}`;
  }).join(' and ')}, please?`;

  // ───────────────────── 订单生成 ─────────────────────
  /** 正在进行、当前要在魔法屋里做甜品的心愿或故事（跨场景的故事按当前步骤算） */
  const questOrder = (): Order | null => {
    const s = game.s;
    const q = s.quests.find(
      (x) => x.status === 'active' && questStepScene(x, s, c()) === 'bakery' && draftOf(x, s, c())?.steps.slice(x.stepIndex).some((st) => st.type === 'cook'),
    );
    if (!q) return null;
    const draft = draftOf(q, s, c());
    if (!draft) return null;
    const rest = draft.steps.slice(q.stepIndex);
    let i = rest.findIndex((st) => st.type === 'cook');
    if (i < 0) return null;
    const items: OrderItem[] = [];
    while (i < rest.length && rest[i].type === 'cook') {
      const st = rest[i] as Extract<StepDef, { type: 'cook' }>;
      let recipe = st.recipe;
      if (!recipe) {
        // 「任意甜品」：要求各不相同的时候避开这个任务里已经做过的
        const pool = c().raw.recipes.recipes.filter((r) => !st.distinct || !q.cooked.includes(r.id));
        recipe = pool[Math.floor(Math.random() * pool.length)]?.id ?? 'cake';
      }
      items.push({ recipe, toppings: st.toppings ? [...st.toppings] : [], qty: 1 });
      i++;
    }
    const pay = rest[i];
    // 结账练习从步骤指定的模板里挑：家长选的课程范围允许的优先；同一个订单每次挑到的都一样，重试时题目不变
    const listed = pay?.type === 'pay' ? (pay.templates as MathTemplateId[] | undefined) : undefined;
    let mathTemplate: MathTemplateId | undefined;
    if (listed?.length) {
      const allowed = templatesForCurriculum(s.settings.curriculum);
      const usable = listed.filter((t) => allowed.includes(t));
      const pickFrom = usable.length ? usable : listed;
      mathTemplate = pickFrom[new Rng(q.questId).int(0, pickFrom.length - 1)];
    }
    const payOptional = pay?.type === 'pay' ? !!pay.optional : true;
    const tier = tierOf(c(), q.templateId);
    if (mathTemplate === 'mul') items[0].qty = mulQty(tier);
    return {
      id: q.questId,
      source: 'quest',
      npc: resolveHumanNpcId(q.npc || c().templates.get(q.templateId)?.npc) ?? 'ethan',
      items,
      mathTemplate,
      payOptional,
      questId: q.questId,
      line: `${items.map(itemLine).join('，还有')}，可以帮我做吗？`,
      tier,
    };
  };

  const mulQty = (tier: Tier): number => {
    const [qmin, qmax] = MUL_RANGE[levelFor(tier, 'mul')];
    return qmin + Math.floor(Math.random() * (qmax - qmin + 1));
  };

  /**
   * 散客：按孩子选的难度星级和家长的课程范围挑一种结账练习，再据此决定点什么。
   * ★ 基础散客：数一数、简单凑十加、10 元内找零、盘子比一比 / 减一减；★★ 双份甜品：20 / 50 元找零、百以内加法、表内乘法（2–6）、规律花束、钟面；
   * ★★★ 派对大订单：乘法大单（2–9）、平均分、图形分类、厘米测量、规律花束、几时几分。
   * 43 号 H11：一张单只由种子决定——同一个种子得到同一张单（甜品、份数、题目、顾客都不变）。
   */
  const walkInCandidate = (tier: Tier, seed: number): { items: OrderItem[]; templateId: MathTemplateId; npc: string } => {
    const rng = new Rng(seed);
    const menu = known();
    const pool = tierPool(tier, game.s.settings.curriculum);
    const total = pool.reduce((n, [, weight]) => n + weight, 0);
    let roll = rng.next() * total;
    let templateId: MathTemplateId = pool[0][0];
    for (const [id, weight] of pool) {
      roll -= weight;
      if (roll <= 0) {
        templateId = id;
        break;
      }
    }
    const one = (r: RecipeDef, qty = 1): OrderItem[] => [{ recipe: r.id, toppings: [], qty }];
    const twoDifferent = (): OrderItem[] => {
      if (menu.length < 2) return one(rng.pick(menu));
      const [a, b] = rng.shuffle(menu);
      return [...one(a), ...one(b)];
    };
    let items: OrderItem[];
    switch (templateId) {
      case 'add20': {
        const hi = [15, 18, 20][levelFor(tier, 'add20')];
        const pairs = pairsOf(menu).filter(([a, b]) => a.price + b.price > 10 && a.price + b.price <= hi);
        if (pairs.length) {
          const [a, b] = rng.pick(pairs);
          items = [...one(a), ...one(b)];
          break;
        }
        templateId = 'change';
        items = changeItems(rng, levelFor(tier, 'change'));
        break;
      }
      case 'change':
        items = changeItems(rng, levelFor(tier, 'change'));
        break;
      case 'mul': {
        const [, qmax, umax] = MUL_RANGE[levelFor(tier, 'mul')];
        const list = menu.filter((r) => r.price <= umax);
        items = one(rng.pick(list.length ? list : menu), rng.int(2, qmax));
        break;
      }
      case 'share':
        items = one(c().recipes.get('pudding') ?? menu[0]);
        break;
      case 'count':
        // 数草莓的题配一份蛋糕最合适
        items = one(menu.find((r) => r.id === 'cake') ?? menu[0]);
        break;
      case 'add100':
      case 'shape':
      case 'measure':
        // 大单：两份不一样的甜品
        items = twoDifferent();
        break;
      // 43 号 H21：盘子数学（两盘点心比一比 / 一托盘点心分走几份）、规律花束和钟面配一份现做的甜品
      case 'compare':
        items = twoDifferent();
        break;
      case 'sub':
        items = one(menu.find((r) => r.id === 'cake') ?? menu[0]);
        break;
      case 'pattern':
      case 'time':
        items = one(rng.pick(menu));
        break;
      default:
        items = one(rng.pick(menu));
    }
    const npc = rng.pick([...c().npcs.keys()].filter((id) => id !== c().guide().id && canJoinResidentPool(id)));
    return { items, templateId, npc };
  };

  /** 把落盘的订单快照变回界面用的订单：刷新后还是同一单、同一题、同样的份数 */
  const orderFromSnapshot = (snapshot: ActiveOrder): Order => ({
    id: snapshot.orderId,
    source: 'walkin',
    npc: snapshot.npcId,
    items: snapshot.items.map((it: WalkInOrderItem) => ({ recipe: it.recipe, toppings: [...it.toppings], qty: it.qty })),
    mathTemplate: snapshot.mathTemplate,
    payOptional: true,
    line: `${snapshot.items.map(itemLine).join('，还有')}，谢谢！`,
    tier: snapshot.tier,
    level: snapshot.level,
  });

  /**
   * 43 号 H11：散客订单先生成快照、落盘，再展示。
   * - 已经有一张没做完的散客单（刷新回来）：直接恢复它；
   * - 否则按「做过的散客单数」取种子生成 6 个候选，避开最近 3 张的签名（候选都重复时稳定取第一个），落盘后才交给界面。
   */
  const ensureWalkIn = async (tier: Tier): Promise<Order | null> => {
    const s = game.s;
    const active = s.progress.activeOrder;
    if (active) return orderFromSnapshot(active);
    const base = hashSeed(`${s.profile.characterId}:walkin:${s.progress.metrics.walkinOrders ?? 0}`);
    const candidates = Array.from({ length: 6 }, (_, i) => walkInCandidate(tier, (base + i * 7919) >>> 0));
    const picked = pickFreshOrder(candidates, s.progress.recentOrderSignatures ?? [], (cand) => orderSignature(cand.items, cand.templateId));
    const snapshot: ActiveOrder = {
      orderId: makeId('order'),
      source: 'walkin',
      npcId: picked.npc,
      items: picked.items.map((it) => ({ recipe: it.recipe, qty: it.qty, toppings: [...it.toppings] })),
      mathTemplate: picked.templateId,
      seed: base,
      tier,
      level: levelFor(tier, picked.templateId),
      phase: 'cook',
      completedSteps: 0,
      commandId: '',
      createdAt: Date.now(),
    };
    snapshot.commandId = snapshot.orderId;
    if (!(await game.do({ type: 'startWalkInOrder', order: snapshot }))) return null;
    return orderFromSnapshot(snapshot);
  };

  /** 43 号 H11：散客单每做好一份 / 进入下一步就记进快照，刷新后从这一份接着做 */
  const persistWalkIn = (completedSteps: number, phase?: 'cook' | 'choose' | 'math'): void => {
    if (order?.source !== 'walkin') return;
    void game
      .do({ type: 'advanceWalkInOrder', orderId: order.id, completedSteps, phase: phase ?? (completedSteps < order.items.length ? 'cook' : 'choose') })
      .then(() => undefined);
  };

  function changeItems(rng: Rng, lv: number): OrderItem[] {
    const menu = known();
    const one = (r: RecipeDef, qty = 1): OrderItem[] => [{ recipe: r.id, toppings: [], qty }];
    if (lv === 0) return one(rng.pick(menu.filter((r) => r.price >= 4 && r.price <= 9)) ?? menu[0]);
    if (lv === 1) {
      const pairs = pairsOf(menu).filter(([a, b]) => a.price + b.price >= 11 && a.price + b.price <= 18);
      if (pairs.length) {
        const [a, b] = rng.pick(pairs);
        return [...one(a), ...one(b)];
      }
    }
    const options: Array<[RecipeDef, number]> = [];
    for (const r of menu) for (let q = 2; q <= 6; q++) if (r.price * q >= 21 && r.price * q <= 45) options.push([r, q]);
    if (options.length) {
      const [r, q] = rng.pick(options);
      return one(r, q);
    }
    return one(rng.pick(menu.filter((r) => r.price >= 4 && r.price <= 9)) ?? menu[0]);
  }

  /** 这道结账题和订单严格对应：名字、单价、数量都来自订单。散客单用接单时定下的难度档（刷新后仍是同一题） */
  const mathTask = (o: Order, templateId: MathTemplateId): MathTask => {
    const first = c().recipes.get(o.items[0].recipe) ?? c().raw.recipes.recipes[0];
    const lv = o.level !== undefined ? Math.max(0, Math.min(2, o.level)) : levelFor(o.tier, templateId);
    if (templateId === 'mul') {
      // 难度档的单价上限比这份甜品便宜时，按甜品价格抬到能容纳它的最低一档
      const fit = first.price <= MUL_RANGE[0][2] ? 0 : first.price <= MUL_RANGE[1][2] ? 1 : 2;
      return generateMathTask('mul', new Rng(o.id), Math.max(lv, fit), { names: [first.name], prices: [first.price], qty: o.items[0].qty });
    }
    if (o.items.length === 1 && o.items[0].qty > 1 && templateId === 'change') {
      return generateMathTask('change', new Rng(o.id), Math.max(lv, 2), { names: [`${o.items[0].qty} 份${first.name}`], prices: [first.price * o.items[0].qty] });
    }
    const names = o.items.map((it) => c().recipes.get(it.recipe)?.name ?? it.recipe);
    const prices = o.items.map((it) => c().recipes.get(it.recipe)?.price ?? 0);
    return generateMathTask(templateId, new Rng(o.id), lv, { names, prices });
  };

  // ───────────────────── 营业流程 ─────────────────────
  const startItem = (): void => {
    if (!order) return;
    const it = order.items[itemIndex];
    kitchen?.destroy();
    kitchen = new Kitchen(game, { recipe: it.recipe, requiredToppings: it.toppings, onReady: readyItem });
  };

  const readyItem = (): void => {
    if (!order || !kitchen) return;
    made.push({ recipe: order.items[itemIndex].recipe, toppings: [...kitchen.session.toppings] });
    kitchen.destroy();
    kitchen = null;
    itemIndex += 1;
    if (itemIndex < order.items.length) startItem();
    else phase = 'choose';
    persistWalkIn(itemIndex);
    draw();
  };

  /** origin：孩子点的那个按钮，金币从那里飞向顶部栏 */
  const complete = async (math?: { templateId: MathTemplateId; outcome: Outcome }, origin?: Element | null): Promise<void> => {
    const o = order;
    if (!o || completing) return;
    completing = true;
    if (o.source === 'walkin') flyCoinsFrom(origin ?? null, o.tier * 2);
    if (o.source === 'walkin') {
      // 43 号 H11：一张散客单一次原子提交——规则核心按落盘的快照核对、同一张单只发一次奖励、清掉快照并记下签名
      const ok = await game.do({
        type: 'serveWalkInOrder',
        orderId: o.id,
        items: o.items.map((it, i) => ({ recipe: it.recipe, toppings: made[i]?.toppings ?? [...it.toppings] })),
        math,
      });
      completing = false;
      // 没保存成功（存档出错等）：这一单原样留着，可以再试一次
      if (!ok) return;
    } else {
      for (const [i, it] of o.items.entries()) {
        const last = i === o.items.length - 1;
        await game.do({
          type: 'orderServed',
          orderId: o.id,
          source: o.source,
          recipe: it.recipe,
          toppings: made[i]?.toppings ?? [],
          math: last && math ? math : undefined,
          tier: o.tier,
        });
      }
      completing = false;
    }
    phase = 'done';
    if (o.source === 'walkin') game.speakPrompt('Delicious! Thank you for the treats.');
    draw();
  };

  /** 43 号 H11：这一单不做了——清掉快照并记下签名（下一单尽量避开它），不发奖励 */
  const cancelWalkIn = async (): Promise<void> => {
    const o = order;
    if (!o || o.source !== 'walkin' || completing || phase === 'done') return;
    if (!(await game.do({ type: 'cancelWalkInOrder', orderId: o.id }))) return;
    kitchen?.destroy();
    kitchen = null;
    cashier?.dispose();
    cashier = null;
    await nextOrder(o.tier);
  };

  /** 招呼下一位客人。tier 是散客订单的难度星级（心愿 / 故事的订单不看它） */
  const nextOrder = async (tier: Tier = 1): Promise<void> => {
    const next = questOrder() ?? (await ensureWalkIn(tier));
    if (!next) return;
    order = next;
    cashier?.dispose();
    cashier = null;
    wasKnown = new Set(game.s.inventory.recipes);
    // 恢复没做完的散客单：已经做好的那几份不重做，从下一份接着做
    const doneSteps = next.source === 'walkin' ? Math.min(next.items.length, game.s.progress.activeOrder?.completedSteps ?? 0) : 0;
    made = next.items.slice(0, doneSteps).map((it) => ({ recipe: it.recipe, toppings: [...it.toppings] }));
    itemIndex = doneSteps;
    phase = itemIndex < next.items.length ? 'cook' : 'choose';
    if (phase === 'cook') startItem();
    if (order.source === 'quest') void game.emit({ type: 'talk', npc: order.npc });
    const arrived = order;
    cancelGreeting?.();
    cancelGreeting = sceneScope?.after(350, () => {
      cancelGreeting = null;
      if (root && tab === 'serve' && order === arrived && phase === 'cook') game.speakPrompt(orderEnglish(arrived));
    }) ?? null;
    draw();
  };

  /** 进入收银台：这道题和订单严格对应，同一订单重试时题目不变 */
  const startMath = (): void => {
    if (!order) return;
    const templateId = resolveTemplate(order);
    persistWalkIn(order.items.length, 'math');
    cashier?.dispose();
    cashier = new Cashier(game, mathTask(order, templateId), {
      onDone: (outcome) => void complete({ templateId, outcome }, cashier?.el.querySelector('.cashier-confirm') ?? null),
      onSkip: () => void complete({ templateId, outcome: 'skipped' }, cashier?.el.querySelector('.cashier-confirm') ?? null),
      skipLabel: label('Skip the Math, Just Serve', '跳过算账，直接上菜'),
    });
    phase = 'math';
    draw();
  };

  const resolveTemplate = (o: Order): MathTemplateId => {
    if (o.mathTemplate) return o.mathTemplate;
    const s = game.s;
    const allowed = templatesForCurriculum(s.settings.curriculum);
    const candidates = (o.items.length >= 2 ? ['add20', 'change'] : ['change', 'count', 'share']).filter((t) => allowed.includes(t as MathTemplateId));
    // 同一张订单每次挑到的都一样（按订单号取），重试时题目不变
    return (candidates[new Rng(o.id).int(0, Math.max(0, candidates.length - 1))] as MathTemplateId | undefined) ?? 'change';
  };

  const tray = (): HTMLElement =>
    h(
      'div',
      { class: 'serving-tray' },
      h('div', { class: 'tray-title' }, '✨ ', label('Golden Lace Tray', '金边蕾丝托盘')),
      h(
        'div',
        { class: 'tray-items-row' },
        ...(order
          ? order.items.map((it, i) =>
              i < made.length
                ? h('span', { class: 'tray-item-slot pop' }, svgSpan(renderFoodSVG(c().recipes.get(it.recipe)!, made[i].toppings, 72)))
                : h(
                    'span',
                    { class: `tray-item-slot ${i === itemIndex ? 'current' : 'waiting'}` },
                    svgSpan(renderFoodSVG(c().recipes.get(it.recipe)!, it.toppings, 64)),
                    h('span', { class: 'tray-text' },
                      h('span', { class: 'tray-name' }, recipeLabel(it.recipe), it.qty > 1 ? ` ×${it.qty}` : ''),
                      h('span', { class: 'tray-status' }, i === itemIndex ? label('Making it…', '正在做…') : label('Wait a little', '等一等'))),
                  ),
            )
          : [h('span', { class: 'tray-empty-hint' }, label('No order yet', '暂无订单'))]),
      ),
    );

  const customerCard = (): HTMLElement => {
    const humanId = resolveHumanNpcId(order?.npc) ?? 'ethan';
    const npc = c().npcs.get(humanId);
    const done = phase === 'done';
    const required = order?.items.flatMap((it) => it.toppings) ?? [];
    const o = order;
    return h(
      'section',
      { class: 'glass-card bakery-stage' },
      h(
        'div',
        { class: 'customer-row' },
        h('div', { class: `customer-avatar-wrap${done ? ' customer-bounce' : ''}` }, npcAvatar(game, humanId, 104, done)),
        h(
          'div',
          { class: 'speech-bubble' },
          h(
            'div',
            { class: 'customer-name-tag' },
            npc ? bilingual(npc.en, npc.name, game.s.settings.languageMode) : '',
            // 难度星级：这一单有几星、能拿多少星星币
            o ? h('span', { class: `tier-badge tier-${o.tier}`, 'data-tier': o.tier }, tierLabel(o.tier)) : null,
            o && o.source === 'walkin' ? h('span', { class: 'tier-reward' }, label(`${rewardText(tierReward(c(), o.tier))} · ${o.tier} star${o.tier > 1 ? 's' : ''}`, `${rewardText(tierReward(c(), o.tier))} · ${o.tier} 颗星`)) : null,
          ),
          h('p', { class: 'order-text' }, bilingual(done ? 'Delicious! Thank you!' : o ? orderEnglish(o) : '', done
            ? o?.tier === 3
              ? '太好吃啦！这场派对太棒了，谢谢小掌柜 💖'
              : '太好吃啦！算得又准又快，谢谢小掌柜 💖'
            : `我想要${o?.line ?? ''}`, game.s.settings.languageMode)),
          o
            ? h(
                'div',
                { class: 'order-visual-chips' },
                ...o.items.map((it, i) => h('span', { class: `order-chip${i < made.length ? ' fulfilled' : ''}` }, svgSpan(renderFoodSVG(c().recipes.get(it.recipe)!, it.toppings, 30)), recipeLabel(it.recipe), it.qty > 1 ? ` ×${it.qty}` : '')),
                ...[...new Set(required)].map((t) => {
                  const ing = c().ingredients.get(t);
                  return h('span', { class: 'order-chip topping' }, '+', ing ? label(ing.en, ing.zh) : '');
                }),
              )
            : null,
          h('div', { class: 'row wrap' }, candyBtn(bilingual('Listen', '听客人点单', game.s.settings.languageMode), 'cream', () => order && game.speakEn(orderEnglish(order))),
            // 43 号 H11：散客单可以换人（放弃这一单，不发奖励；下一单会尽量避开刚做过的）
            o && o.source === 'walkin' && !done ? candyBtn(label('Another Guest', '换一位客人'), 'cream', () => void cancelWalkIn()) : null),
        ),
      ),
      tray(),
    );
  };

  const servePanel = (): HTMLElement => {
    const right = h('section', { class: 'glass-card bakery-work' });
    if (!order) {
      right.appendChild(h('p', { class: 'muted' }, label('Getting ready…', '正在准备……')));
      return h('div', { class: 'bakery-layout' }, customerCard(), right);
    }
    const o = order;
    if (phase === 'cook' && kitchen) {
      right.appendChild(
        h('div', { class: 'step-pill-bar' },
          h('span', { class: 'step-pill done' }, label('1 Listen to the order', '① 听客人点单')),
          h('span', { class: 'step-pill active' }, label(`2 Cook (dish ${itemIndex + 1} of ${o.items.length})`, `② 制作（第 ${itemIndex + 1} / ${o.items.length} 份）`)),
          h('span', { class: 'step-pill' }, label('3 Serve / Checkout', '③ 上菜 / 收银')),
        ),
      );
      right.appendChild(kitchen.el);
    } else if (phase === 'choose') {
      const simple = candyBtn(bilingual('Serve', '直接端给客人', game.s.settings.languageMode), 'mint', (e: MouseEvent) => void complete(undefined, e.currentTarget as HTMLElement));
      const mathBtn = candyBtn(bilingual('Checkout', '算一算账', game.s.settings.languageMode), 'gold', () => startMath());
      right.append(
        h('div', { class: 'step-pill-bar' }, h('span', { class: 'step-pill done' }, label('1 Listen to the order', '① 听客人点单')), h('span', { class: 'step-pill done' }, label('2 Cook', '② 制作')), h('span', { class: 'step-pill active' }, label('3 Serve / Checkout', '③ 上菜 / 收银'))),
        h(
          'div',
          { class: 'serve-choice' },
          h('p', null, h('b', null, label('All the treats are ready!', '甜品都做好啦！')), h('br'), label('Serve them to the guest, or be the little shopkeeper and work out the bill?', '想把它们端给客人，还是当一回小掌柜算算账？')),
          h('p', { class: 'muted small' }, o.payOptional
            ? label('Either way is fine. You still get the reward without the math.', '两种都可以，不算账也照样有奖励。')
            : label('This guest would like you to work out the bill. If it is hard, the Magic Hint is in the register, and you can skip it.', '这位客人想请你帮忙算一算。算不出来也没关系，收银台里有魔法提示，还可以跳过。')),
          h('div', { class: 'row wrap' }, o.payOptional ? simple : null, mathBtn),
        ),
      );
    } else if (phase === 'math' && cashier) {
      right.append(h('div', { class: 'step-pill-bar' }, h('span', { class: 'step-pill done' }, label('1 Listen to the order', '① 听客人点单')), h('span', { class: 'step-pill done' }, label('2 Cook', '② 制作')), h('span', { class: 'step-pill active' }, label('3 Little Cashier', '③ 趣味小收银'))), cashier.el);
    } else {
      const walkin = o.source === 'walkin';
      const nextLv = adaptiveLevelOf(game.s.progress.mastery, 'math_checkout');
      right.appendChild(
        h(
          'div',
          { class: 'order-done' },
          h('div', { class: 'order-done-art' }, ...made.map((m) => svgSpan(renderFoodSVG(c().recipes.get(m.recipe)!, m.toppings, 80)))),
          h('p', null, h('b', null, '🎉 ', label('Served!', '上菜成功！')), h('br'), walkin
            ? label(`The guest left ${rewardText(tierReward(c(), o.tier))} star coins.`, `客人留下了 ${rewardText(tierReward(c(), o.tier))}星星币。`)
            : label('The wish reward is already in your pocket!', '客人给的心愿奖励已经在你的口袋里啦。')),
          h('p', { class: 'muted small' }, made.some((m) => !wasKnown.has(m.recipe))
            ? label('You have learned this treat! You can make it in the Free Kitchen now.', '这道甜品你已经学会啦，以后在自由厨房也能做。')
            : label('Every treat you make makes you a better baker.', '每做一次甜品，都会更熟练一点。')),
          h(
            'div',
            { class: 'row wrap order-next' },
            candyBtn(bilingual('Share with Friends', '朋友分餐', game.s.settings.languageMode), 'mint', () => openSharing(game, made[0]?.recipe, made[0]?.toppings)),
            candyBtn(bilingual('Next Customer', '招待下一位客人', game.s.settings.languageMode), 'gold', () => void nextOrder(nextLv)),
            candyBtn(['🛍️ ', label('Visit the Boutique', '去精品店逛逛')], 'pink', () => game.goScene('shop')),
            candyBtn(['🏠 ', label('Go Home', '回家')], 'cream', () => game.goScene('home')),
          ),
        ),
      );
    }
    return h('div', { class: 'bakery-layout' }, customerCard(), right);
  };

  // ───────────────────── 自由厨房 ─────────────────────
  const pendingFreeRecipe = () => {
    const pending = pendingKitchenCommand(game);
    return pending?.kind === 'bakery_personal_finish' ? pending : null;
  };
  const flourOf = (recipeId: string) => bakeryFlourSources(physicalOfSave(game.s), game.s.profile.characterId, recipeId);
  const personalKitchen = (id: string, restoreToppings?: readonly string[]) => new Kitchen(game, {
    recipe: id, requiredToppings: [],
    onReady: finishFreeRecipe,
    checkingResult: () => pendingFreeRecipe() !== null,
    restoreToppings,
  });
  const chooseFreeRecipe = (id: string): void => {
    if (freeSubmitting || freeSaving || pendingFreeRecipe()) return;
    freeRecipe = id;
    freeReady = false;
    freeSaved = false;
    freeError = null;
    freeToppings = [];
    freeKitchen?.destroy();
    freeKitchen = null;
    const flour = flourOf(id);
    if (flour.required >= 0 && flour.carried >= flour.required) freeKitchen = personalKitchen(id);
    draw();
  };

  const finishFreeRecipe = async (): Promise<boolean> => {
    if (freeSubmitting || freeReady) return false;
    const pending = pendingFreeRecipe();
    const id = pending?.recipeId ?? freeRecipe;
    if (!id || (!pending && !freeKitchen)) return false;
    const toppings = [...(pending?.toppings ?? freeKitchen?.session.toppings ?? [])];
    if (pending && !freeKitchen && c().recipes.has(id)) {
      freeRecipe = id;
      freeKitchen = personalKitchen(id, toppings);
    }
    const flour = flourOf(id);
    if (!pending && flour.carried < flour.required) {
      toast(label('Bring the flour with you first.', '先把面粉带在身上吧。'), 'gentle');
      return false;
    }
    const characterId = game.s.profile.characterId;
    freeSubmitting = true;
    freeError = null;
    draw();
    try {
      if (!pending) {
        const entry = await (access ??= enterKitchen(game, 'bakery'));
        if (!root || !game.hasProfile || game.s.profile.characterId !== characterId) return false;
        if (!entry.ok) {
          access = null;
          freeError = entry;
          return false;
        }
      }
      const receipt = pending
        ? await retryKitchen(game)
        : await submitKitchen(game, { kind: 'bakery_personal_finish', recipeId: id, toppings, sourceLines: flour.sourceLines });
      if (!root || !game.hasProfile || game.s.profile.characterId !== characterId) return false;
      if (!receipt.ok) {
        if (receipt.code === 'WRONG_PLACE' || receipt.code === 'AUTH_REQUIRED' || receipt.status === 409) access = null;
        freeError = receipt;
        return false;
      }
      freeRecipe = id;
      freeToppings = toppings;
      freeReady = true;
      return true;
    } finally {
      freeSubmitting = false;
      draw();
    }
  };

  const freePanel = (): HTMLElement => {
    const s = game.s;
    const pending = pendingFreeRecipe();
    const picker = h(
      'div',
      { class: 'recipe-picker' },
      ...c().raw.recipes.recipes.map((r) => {
        const knownRecipe = s.inventory.recipes.includes(r.id);
        const flour = flourOf(r.id);
        return h(
          'button',
          {
            type: 'button',
            class: `recipe-tile${freeRecipe === r.id ? ' selected' : ''}`,
            'data-bakery-personal-recipe': r.id,
            'data-bakery-flour-count': flour.required,
            disabled: freeSubmitting || freeSaving || !!pending,
            'aria-pressed': freeRecipe === r.id ? 'true' : 'false',
            onclick: () => chooseFreeRecipe(r.id),
          },
          h('span', { class: 'furn-tile-art' }, artNode(c(), r.assetId, { size: 60 })),
          h('span', { class: 'opt-name' }, label(r.en, r.name)),
          h('span', { class: 'opt-sub' }, flour.required > 0
            ? label(`Bring flour ×${flour.required}`, `随身面粉 ×${flour.required}`)
            : label('No flour needed', '无需面粉')),
          knownRecipe ? null : h('span', { class: 'opt-sub' }, label('New Recipe', '新食谱')),
        );
      }),
    );
    const right = h('section', { class: 'glass-card bakery-work' });
    if (freeError) {
      right.append(h('p', { class: 'recipe-book-note', role: 'alert', 'data-bakery-finish-error': freeError.code },
        label(freeError.messageEn, freeError.messageZh)));
    }
    if (pending && !freeKitchen) {
      const def = c().recipes.get(pending.recipeId);
      right.append(
        def ? svgSpan(renderFoodSVG(def, pending.toppings, 110)) : h('span'),
        candyBtn(freeSubmitting ? label('Saving', '保存中') : label('Check result', '核对制作结果'), 'pink',
          () => void finishFreeRecipe(), { disabled: freeSubmitting, 'data-bakery-retry': 'true' }),
      );
    } else if (!freeRecipe) {
      right.appendChild(h('p', { class: 'muted' }, label(
        'Choose a dessert. Bring ordinary flour for recipes that use it. The bakery supplies the other ingredients.',
        '选一道甜品。需要普通面粉的配方请随身自备，其余原料由面包房备好。',
      )));
    } else if (freeReady) {
      const toppings = [...freeToppings];
      const def = c().recipes.get(freeRecipe)!;
      right.append(
        h('div', { class: 'order-done', 'data-bakery-personal-complete': def.id }, h('div', { class: 'order-done-art' }, svgSpan(renderFoodSVG(def, toppings, 110))), h('p', null, h('b', null, label(`${def.en} is ready!`, `${def.name}做好啦！`))), h('p', { class: 'muted' }, label('Save it to your recipe book, or make another one with a twist.', '把它存进你的食谱册，或者再做一个不一样的。'))),
        h('div', { class: 'row wrap' },
          candyBtn(freeSaved ? label('Saved', '已收藏') : label('Save to My Recipe Book', '存进我的食谱册'), 'pink', async () => {
            if (freeSaving || freeSaved) return;
            freeSaving = true;
            draw();
            try {
              freeSaved = await game.do({ type: 'saveCustomRecipe', recipe: { name: toppings.length ? `${def.name}·${toppings.map((t) => c().ingredients.get(t)?.zh ?? '').join('')}` : def.name, recipe: def.id, toppings } });
            } finally { freeSaving = false; draw(); }
          }, { disabled: freeSaving || freeSaved, 'data-bakery-save-personal': 'true' }),
          candyBtn(bilingual('Share with Friends', '朋友分餐', game.s.settings.languageMode), 'mint', () => openSharing(game, def.id, toppings)),
          candyBtn(label('Make Another', '再做一个'), 'cream', () => chooseFreeRecipe(def.id), { disabled: freeSaving }),
        ),
      );
    } else if (freeKitchen) {
      right.append(h('p', { class: 'muted small' }, label('Free Kitchen: add any toppings and create your own recipe.', '自由厨房：随意加料，做出属于你自己的配方。')), freeKitchen.el);
    } else {
      const flour = flourOf(freeRecipe);
      const missing = Math.max(0, flour.required - flour.carried);
      right.append(h('p', { class: 'recipe-book-note', 'data-bakery-flour-missing': missing },
        flour.home >= missing && missing > 0
          ? label(`Bring ${missing} flour from home.`, `从家里带来 ${missing} 袋面粉。`)
          : label(`Bring ${missing} flour from the grocery shelf at Star Supermarket.`, `从星光超市常温货架买来 ${missing} 袋面粉。`)));
      if (missing === 0) right.append(candyBtn(label('Start baking', '开始制作'), 'pink', () => chooseFreeRecipe(freeRecipe!)));
    }
    return h('div', { class: 'free-layout' }, h('section', { class: 'glass-card' }, h('h3', { class: 'section-title' }, '📖 ', label('Pick a Recipe', '选一个配方')), picker), right);
  };

  // ───────────────────── 活房间魔法面包房（店长 Ethan · 左进右出 · 堂食/外带 · 打工） ─────────────────────
  const trayTotal = (): number => [...pastryTray.values()].reduce((s, e) => s + e.item.price * e.qty, 0);
  const trayCount = (): number => [...pastryTray.values()].reduce((s, e) => s + e.qty, 0);
  const trayColors = (): string[] => [...pastryTray.values()].map((e) => e.item.color).slice(0, 5);

  const addPastry = (item: BakeryMenuDef) => {
    const cur = pastryTray.get(item.id);
    if (cur) {
      if (cur.qty >= 5) {
        toast(label('The tray already holds 5 of these!', '托盘里这种甜品已经放满 5 份啦！'), 'gentle');
        return;
      }
      cur.qty += 1;
    } else {
      pastryTray.set(item.id, { item, qty: 1 });
    }
    game.audio.pop();
    game.speakAction(item.en);
    liveStage?.setPropItems(trayColors());
    liveStage?.showBubble(280, 146, `${item.en} (${item.price})`, `放上托盘：${item.zh}`, item.icon, 'pastry');
    renderLiveTray();
  };

  const removePastry = (id: string) => {
    const cur = pastryTray.get(id);
    if (!cur) return;
    if (cur.qty > 1) cur.qty -= 1;
    else pastryTray.delete(id);
    game.audio.click();
    liveStage?.setPropItems(trayColors());
    renderLiveTray();
  };

  const openBakeryCustomerCheckout = () => {
    if (!pastryTray.size) {
      toast(label('Pick some treats for your tray first!', '先去玻璃甜品柜挑几样甜点放到托盘上吧！'), 'gentle');
      game.speakAction('Pick a sweet treat first!');
      return;
    }
    const chosen = [...pastryTray.values()];
    const items: CheckoutItem[] = chosen.map((e) => ({
      id: e.item.id,
      en: e.item.en,
      zh: e.item.zh,
      price: e.item.price,
      qty: e.qty,
      kind: 'treat',
      icon: e.item.icon,
    }));
    openCheckoutCounter(game, {
      mode: 'customer',
      shopNameEn: 'Magic Bakery',
      shopNameZh: '魔法面包房',
      bossNameEn: 'Ethan',
      bossNameZh: '小枫哥哥',
      items,
      scene: 'bakery',
      onComplete: () => {
        pastryTray.clear();
        liveStage?.setPropItems([]);
        renderLiveTray();
        openModal({
          title: 'Sweet Treats Ready! 甜品买好啦',
          titleContent: label('Sweet Treats Ready!', '香喷喷的甜点打包好啦！'),
          content: h(
            'p',
            null,
            label(
              'You can enjoy them at the bakery table, share with friends, or take them home to your pet!',
              '甜点已放入外带盒！可以在店里享用、分给小伙伴，或者带回家喂给宠物吃哦～',
            ),
          ),
          actions: [
            {
              label: label('Eat Here!', '在堂食餐桌享用'),
              variant: 'pink',
              onClick: () => {
                liveStage?.interaction.run({
                  actorId: 'player',
                  target: { sceneId: 'bakery', kind: 'station', id: 'bakery:table' },
                  actionId: 'eat_dine_in',
                  stand: { x: 590, y: 274 },
                  faceX: 590,
                  perform: () => {
                    liveStage?.showBubble(590, 146, 'Yummy! So sweet!', '堂食甜点好美味呀～', '🍰', 'eat');
                    game.speakAction('Yummy!');
                    return true;
                  },
                });
              },
            },
            { label: label('Share with Friends', '朋友分餐'), variant: 'mint', onClick: () => openSharing(game, chosen[0].item.recipeId ?? 'donut', []) },
            { label: label('Take Home to Pet →', '带回家给宠物 →'), variant: 'cream', onClick: () => game.goScene('home') },
          ],
        });
      },
    });
  };

  const openBakeryWorkCheckout = () => {
    const lv = adaptiveLevelOf(game.s.progress.mastery, 'math_shop');
    const rng = new Rng(makeId('bk-work'));
    const pool = rng.shuffle([...BAKERY_MENU]);
    const picked = pool.slice(0, lv === 1 ? 2 : 3).map((item, idx) => ({
      id: item.id,
      en: item.en,
      zh: item.zh,
      price: item.price,
      qty: lv >= 3 && idx === 0 ? 2 : 1,
      kind: 'treat' as const,
      icon: item.icon,
    }));
    openCheckoutCounter(game, {
      mode: 'work',
      shop: 'bakery',
      shopNameEn: 'Magic Bakery',
      shopNameZh: '魔法面包房',
      bossNameEn: 'Ethan',
      bossNameZh: '小枫哥哥',
      customerNameEn: 'Mayor Claire',
      customerNameZh: '克莱尔镇长',
      items: picked,
      dimension: 'math_shop',
      onComplete: () => {
        liveStage?.dismissVisitor();
        liveStage?.showBubble(145, 140, 'Great baker!', '太棒啦，小小面包师！工资已经飞进存钱罐啦！', '🌟', 'work');
      },
    });
  };

  const renderLiveTray = () => {
    if (!liveStage) return;
    const isWork = liveStage.mode === 'work';
    const shelf = h(
      'div',
      { class: 'shop-shelf-strip' },
      BAKERY_MENU.map((item) => {
        const qty = pastryTray.get(item.id)?.qty ?? 0;
        return h(
          'button',
          {
            type: 'button',
            class: `shop-item-card${qty > 0 ? ' has-qty' : ''}`,
            'data-bk-item': item.id,
            onclick: () => addPastry(item),
          },
          h('span', { class: 'shop-item-ico' }, item.icon),
          h('span', { class: 'shop-item-name' }, label(item.en, item.zh)),
          h('span', { class: 'shop-item-price' }, label(`${item.price} coins`, `${item.price} 币`)),
          qty > 0 ? h('span', { class: 'shop-item-qty' }, `×${qty}`) : null,
        );
      }),
    );

    const summary = isWork
      ? h(
          'div',
          { class: 'shop-summary-bar is-work' },
          h('span', { class: 'muted' }, label('Work with Ethan: bake orders, run the register, or share treats!', '和小枫哥哥一起营业烘焙、收银找零或做朋友分餐吧！')),
          h(
            'div',
            { class: 'shop-summary-actions' },
            candyBtn(label('Bake Orders', '魔法烘焙接单'), 'pink', () => switchTab('serve')),
            candyBtn(label('Cashier Work', '收银找零打工'), 'mint', () => openBakeryWorkCheckout()),
            candyBtn(label('Share with Friends', '朋友分餐'), 'cream', () => openSharing(game, 'donut', [])),
          ),
        )
      : h(
          'div',
          { class: 'shop-summary-bar' },
          h(
            'div',
            { class: 'shop-cart-chips' },
            pastryTray.size
              ? [...pastryTray.values()].map((e) =>
                  h(
                    'button',
                    { type: 'button', class: 'cart-chip', onclick: () => removePastry(e.item.id) },
                    `${e.item.icon} ${e.item.en} ×${e.qty}`,
                  ),
                )
              : h('span', { class: 'muted' }, label('Pick fresh donuts, cakes or milk tea onto your tray!', '点上方玻璃柜，把喜欢的甜点和饮品放进托盘吧！')),
          ),
          h(
            'div',
            { class: 'shop-summary-actions' },
            h('span', { class: 'shop-total-pill' }, label(`Tray: ${trayCount()} · ${trayTotal()} coins`, `共 ${trayCount()} 份 · ${trayTotal()} 币`)),
            candyBtn(label('Checkout →', '去收银台结账 →'), 'gold', () => openBakeryCustomerCheckout(), {
              disabled: pastryTray.size === 0,
              'data-bk-checkout': 'true',
            }),
          ),
        );

    liveStage.setTray(shelf, summary);
  };

  const dropLiveStage = (): void => {
    liveStage?.unmount();
    liveStage = null;
  };

  const livePanel = (): HTMLElement => {
    const host = h('div', { class: 'scene-living-shop bakery-live-shop' });
    dropLiveStage();
    const stations: ShopStationSpec[] = [
      { id: 'display', x: 270, y: 190, en: 'Display Case', zh: '玻璃甜品柜', icon: '🍩', accent: '#F472B6' },
      { id: 'bake', x: 435, y: 190, en: 'Baking Station', zh: '魔法烘焙台', icon: '🧁', accent: '#F59E0B' },
      { id: 'table', x: 590, y: 190, en: 'Dine-in Table', zh: '堂食甜品桌', icon: '🍵', accent: '#EC4899' },
    ];
    liveStage = new LivingShopStage(game, {
      shopId: 'bakery',
      bossNpcId: 'ethan',
      bossUniform: 'bakery',
      bossX: 144,
      bossY: 222,
      wallColor: '#FFFBEB',
      wallStripe: '#FEF3C7',
      floorColor: '#FFF7ED',
      floorLine: '#FED7AA',
      awningColor: '#F59E0B',
      prop: 'tray',
      stations,
      onStationArrive: (id) => {
        if (id === 'bake') {
          switchTab('free');
        } else if (id === 'table') {
          liveStage?.showBubble(590, 146, 'Have a seat!', '买好甜点就能坐这里品尝哦～', '🍵', 'table');
          game.speakAction('Have a seat!');
        } else {
          liveStage?.showBubble(270, 146, 'Fresh donuts!', '刚出炉的甜甜圈和奶茶，点下方托盘挑选吧！', '🍩', 'display');
          game.speakAction('Fresh donuts!');
        }
      },
      onBossClick: () => {
        const line = 'Welcome to Magic Bakery! What sweet treat would you like?';
        liveStage?.showBubble(144, 134, line, '欢迎来小枫哥哥的魔法面包房！', '👨‍🍳', 'boss');
        game.speakPrompt(line);
      },
      onCheckoutClick: () => {
        if (liveStage?.mode === 'work') openBakeryWorkCheckout();
        else openBakeryCustomerCheckout();
      },
      onModeChange: (mode) => {
        if (mode === 'work') liveStage?.setVisitor('claire');
        renderLiveTray();
      },
    });
    liveStage.mount(host);
    renderLiveTray();
    return host;
  };

  // ───────────────────── 店铺布置 ─────────────────────
  const shopPanel = (): HTMLElement => {
    const host = h('div', { class: 'shop-room' });
    if (!shop) shop = new RoomEditor(game, 'bakery');
    shop.mount(host);
    return host;
  };

  const dropShop = (): void => {
    shop?.unmount();
    shop = null;
  };

  const switchTab = (id: Tab): void => {
    if (id === tab) return;
    cancelGreeting?.();
    cancelGreeting = null;
    game.voice.stop();
    if (tab === 'shop') dropShop();
    if (tab === 'live') dropLiveStage();
    tab = id;
    if (id === 'free' && !pendingFreeRecipe()) access ??= enterKitchen(game, 'bakery');
    if (id === 'serve' && !order) void nextOrder();
    else if (id === 'serve' && order && phase === 'cook') game.speakPrompt(orderEnglish(order));
    draw();
  };

  const draw = (): void => {
    if (!root) return;
    // 这个订单对应的心愿已经不在了（比如在别处完成或被放弃）：不再继续这份订单
    const current = order;
    if (current?.questId && phase !== 'done' && !completing && !game.s.quests.some((q) => q.questId === current.questId)) phase = 'done';
    const hint = sceneHint(game, 'bakery');
    mount(
      root,
      h(
        'div',
        { class: 'bakery' },
        h('div', { class: 'bakery-awning', 'aria-hidden': 'true' }),
        h(
          'div',
          { class: 'sub-header-row' },
          tabBar<Tab>(
            [
              { id: 'live', label: bilingual('Bakery Shop', '面包房逛店', game.s.settings.languageMode) },
              { id: 'serve', label: bilingual('Orders', '营业', game.s.settings.languageMode) },
              { id: 'free', label: bilingual('Free Kitchen', '自由厨房', game.s.settings.languageMode) },
              { id: 'shop', label: bilingual('Decorate the Bakery', '店铺布置', game.s.settings.languageMode) },
            ],
            tab,
            switchTab,
            game,
          ),
          hint && tab === 'serve' ? hintBubble(game, hint) : null,
        ),
        h(
          'div',
          { class: 'bakery-body' },
          tab === 'live' ? livePanel() : tab === 'serve' ? servePanel() : tab === 'free' ? freePanel() : shopPanel(),
        ),
      ),
    );
  };

  return {
    mount(view) {
      sceneScope?.dispose();
      sceneScope = new SceneScope();
      root = view;
      if (questOrder()) {
        tab = 'serve';
        void nextOrder();
      } else {
        tab = 'live';
        draw();
      }
    },
    unmount() {
      if (access) void leaveKitchen(game, 'bakery');
      cancelGreeting?.();
      cancelGreeting = null;
      sceneScope?.dispose();
      sceneScope = null;
      cashier?.dispose();
      cashier = null;
      off();
      kitchen?.destroy();
      freeKitchen?.destroy();
      dropLiveStage();
      dropShop();
      root = null;
    },
  };
}
