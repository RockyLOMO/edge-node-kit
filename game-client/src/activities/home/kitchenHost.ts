import type { KitchenDeliverDest } from '../../../../shared/protocol';
import { planKitchenReturn } from '../../../../shared/kitchen/kitchen';
import { kitchenCategory } from '../../../../shared/kitchen/kitchenRecipes';
import { roomOf } from '../../core/rules';
import type { Game } from '../../game';
import {
  containerAcceptsStack,
  endpointCapacityInfo,
  getEquippedBags,
  physicalOfSave,
  planContainerTransfer,
  sizeUnitsOfItem,
  type KitchenMode,
  type KitchenSession,
  type DishLook,
  type StackLocation,
} from '../../core/inventory/inventory';
import { HOME_DISHES } from '../../core/inventory/shopCatalog';
import { economyGateway, isEconomyOnline } from '../../storage/economyGateway';
import { enterKitchen, hasPendingKitchen, leaveKitchen, retryKitchen, submitKitchen } from '../../storage/kitchenGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h } from '../../ui/dom';
import { openModal, toast, type ModalHandle } from '../../ui/feedback';
import { preloadWorkbenchMotion } from '../../ui/motion/workbenchMotion';
import { SceneScope } from '../../ui/scope';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import { openTransferView } from '../inventory/transferView';
import type { CookStageProgress, CookStageReceipt, CookStageSubmission } from './cookStage';
import type { StoredFridgeFood } from './fridgeStage';

type Entry = 'fridge' | 'stove' | 'dining';
type Destination = 'table' | 'fridge' | 'bag';
type KitchenIntent = Parameters<typeof submitKitchen>[1];

function acceptedStep(result?: { ok: boolean; staged?: boolean }): boolean {
  return Boolean(result?.ok || result?.staged);
}

interface KitchenHostOptions {
  readonly game: Game;
  readonly scope: SceneScope;
  readonly runtime: SceneRuntime;
  readonly dining: () => void;
}

function validProgressLook(look: DishLook): boolean {
  return (look.plate === 0 || look.plate === 1 || look.plate === 2)
    && (look.pieces === 4 || look.pieces === 6)
    && [look.mix, look.browning, look.water].every(n => n === 0 || n === 1)
    && Array.isArray(look.points) && look.points.length <= 6
    && look.points.every(point => point && [point.x, point.y].every(n => Number.isInteger(n) && n >= 0 && n <= 100));
}

export class KitchenHost {
  private readonly progress = new Map<string, string>();
  private readonly game: Game;
  private readonly scene: SceneScope;
  private readonly runtime: SceneRuntime;
  private readonly dining: () => void;
  private modal: ModalHandle | null = null;
  private overlayScope: SceneScope | null = null;
  private host: HTMLElement | null = null;
  private refresh: (() => void) | undefined;
  private status = '';
  private access: Promise<boolean> | null = null;
  private busy = false;
  private entering = false;
  private preloading = false;
  // Lifetime is this character's home visit, independent of their persistent phone pin.
  private readonly prep = { recipeKey: null as string | null, mode: 'guide' as KitchenMode };
  private leftHanded = false;

  constructor(options: KitchenHostOptions) {
    this.game = options.game;
    this.scene = options.scope;
    this.runtime = options.runtime;
    this.dining = options.dining;
    this.scene.own(() => {
      this.close();
      if (this.access) void leaveKitchen(this.game, 'home');
    });
  }

  preload(): void {
    if (this.preloading) return;
    this.preloading = true;
    void import('./fridgeStage').catch(() => undefined);
    void import('./cookStage').then(module => module.preloadCookStageEffects(), () => undefined);
    void preloadWorkbenchMotion();
  }

  private get physical() { return physicalOfSave(this.game.s); }
  private get session() { return this.physical.kitchenV1?.session ?? null; }

  private say(en: string, zh: string): void {
    this.status = `${en} · ${zh}`;
    if (this.host?.querySelector('[data-kitchen-cook-host]')) {
      toast(bilingual(en, zh, this.game.s.settings.languageMode), 'info');
    }
  }

  private report(en: string, zh: string): void {
    toast(bilingual(en, zh, this.game.s.settings.languageMode), 'info');
  }

  private acquire(): Promise<boolean> {
    this.access ??= enterKitchen(this.game, 'home').then(result => {
      if (!result.ok) {
        this.access = null;
        this.say(result.messageEn, result.messageZh);
      }
      return result.ok;
    }, () => {
      this.access = null;
      this.say('Kitchen connection unavailable.', '厨房网络暂时不可用。');
      return false;
    });
    return this.access;
  }

  private close(): void { this.modal?.close(); }

  private setupOverlay(): { host: HTMLElement; overlayScope: SceneScope } {
    this.close();
    const overlayScope = new SceneScope();
    const host = h('div', { class: 'kitchen66-host' });
    this.overlayScope = overlayScope;
    this.host = host;
    const modal = openModal({
      title: 'Kitchen 厨房',
      content: host,
      className: 'kitchen66-shell',
      kind: 'activity',
      closable: false,
      onClose: () => {
        if (this.modal === modal) {
          this.modal = null;
          this.host = null;
          this.overlayScope = null;
          this.refresh = undefined;
        }
        overlayScope.dispose();
      },
    });
    modal.el.classList.add('kitchen66-overlay');
    this.modal = modal;
    overlayScope.listen(modal.el, 'keydown', (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || this.busy) return;
      const back = host.querySelector<HTMLButtonElement>('[data-kitchen-back]');
      if (back) {
        event.preventDefault();
        back.click();
      }
    });
    return { host, overlayScope };
  }

  /** Called once the existing interaction transaction reaches the selected physical facility. */
  async open(entry: Entry): Promise<void> {
    if (!this.scene.active || this.entering || this.busy) return;
    const session = this.session;
    if (entry === 'dining' && !(session?.phase === 'cooked' && session.anchor === 'hands')) {
      this.dining();
      return;
    }
    this.entering = true;
    try {
      if (session?.phase === 'cooked' && session.anchor === 'hands'
        && (entry === 'dining' || entry === 'fridge')) {
        const { host } = this.setupOverlay();
        host.append(h('p', { class: 'kitchen66-wait', role: 'status' },
          bilingual('Setting down the dish…', '正在放下这盘菜…', this.game.s.settings.languageMode)));
        const delivered = await this.deliverHere(entry === 'dining' ? 'table' : 'fridge');
        if (!this.scene.active) return;
        this.close();
        // 上菜后留在小屋看桌上实物。下一次点餐桌再进入用餐，避免遮住刚放下的菜。
        if (delivered || entry === 'dining') {
          if (!delivered) toast(this.status, 'info');
          return;
        }
      }
      if (entry === 'dining') return;
      await this.openPrep(entry === 'stove');
    } finally {
      this.entering = false;
    }
  }

  private async openPrep(atStove: boolean): Promise<void> {
    // Only retire the prompt for this tray. A newer transaction message must remain visible.
    document.querySelector('[data-kitchen-tray-hint]')?.closest('#toast')?.querySelector<HTMLButtonElement>('.toast-dismiss')?.click();
    this.status = '';
    const { host, overlayScope } = this.setupOverlay();
    try {
      const view = await import('./fridgeStage');
      if (!overlayScope.active) return;
      const stage = view.mountFridgeStage({
        game: this.game, scope: overlayScope, parent: host, runtime: this.runtime, atStove,
        intent: this.prep,
        leftHanded: this.leftHanded,
        onHandChange: left => { this.leftHanded = left; },
        busy: () => this.busy,
        pending: () => hasPendingKitchen(this.game),
        message: () => this.status,
        take: (id, mode, key) => this.take(id, mode, key),
        putBack: async ids => { await this.putBack(ids); },
        carry: () => this.carry(),
        setDown: async () => { await this.move('fridge'); },
        cook: key => this.startCooking(key),
        deliver: dest => this.carryDish(dest, atStove ? 'stove' : 'fridge'),
        organize: source => this.organize(source),
        storeCarried: () => this.storeCarried(),
        goToFridge: () => {
          this.close();
          this.report('Tap the fridge to get ingredients.', '点冰箱，走到跟前准备食材。');
        },
        leave: () => this.close(),
        retry: () => this.retry(),
      });
      this.refresh = stage.refresh;
      overlayScope.own(this.game.subscribe(stage.refresh));
      if (isEconomyOnline(this.game)) await this.acquire();
      if (overlayScope.active) stage.refresh();
    } catch {
      this.close();
      if (this.scene.active) this.report('The kitchen could not open. Try again.', '厨房暂时打不开，点一下再试。');
    }
  }

  private async perform(intent: KitchenIntent) {
    if (this.busy || !this.scene.active) return;
    this.busy = true;
    this.status = '';
    const wait = this.overlayScope?.after(300, () => {
      this.status = 'Preparing… · 正在准备…';
      this.refresh?.();
    });
    try {
      if (!isEconomyOnline(this.game)) {
        const play = this.game.play;
        if (!play || hasPendingKitchen(this.game) || intent.kind === 'kitchen_deliver' || !play.queueKitchenStep(intent)) {
          this.say('Connect to finish this step.', '联网后再完成这一步。');
          return;
        }
        // 取料和移动只改变可回放的托盘。完成菜品必须等真实回执，不能播放到账或奖励反馈。
        return { ok: false as const, staged: intent.kind !== 'cook_recipe',
          messageEn: 'Check the result when connected.', messageZh: '联网后即可核对出锅结果。' };
      }
      if (!await this.acquire() || !this.scene.active) return;
      const result = await submitKitchen(this.game, intent);
      if (!this.scene.active) return;
      this.status = '';
      if (!result.ok) {
        if (result.code === 'WRONG_PLACE') this.access = null;
        this.say(result.messageEn, result.messageZh);
      }
      return result;
    } catch {
      this.say('The request did not finish.', '操作尚未完成。');
    } finally {
      wait?.();
      this.busy = false;
      if (this.scene.active) this.refresh?.();
    }
  }

  private async retry(): Promise<void> {
    if (this.busy || !hasPendingKitchen(this.game)) return;
    if (this.game.play?.waitingCook) {
      if (navigator.onLine) await this.game.play.pump.flush(true);
      if (this.game.play?.waitingCook) this.say('Connect to check the result.', '联网后即可核对出锅结果。');
      return;
    }
    this.busy = true;
    try {
      const result = await retryKitchen(this.game);
      if (!result.ok) this.say(result.messageEn, result.messageZh);
      else this.status = 'Confirmed · 已核对';
    } finally {
      this.busy = false;
    }
  }

  private async take(sourceStackId: string, mode: KitchenMode, recipeKey: string | null): Promise<void> {
    const session = this.session;
    const result = await this.perform({
      kind: 'kitchen_take',
      sourceStackId,
      mode,
      recipeKey,
      ...(session ? { sessionId: session.id, rev: session.rev } : {}),
    });
    if (acceptedStep(result)) this.game.audio.pop();
  }

  private async putBack(stackIds: string[]): Promise<boolean> {
    const session = this.session;
    if (!session || session.phase === 'cooked') return false;
    const targets = planKitchenReturn(this.physical, this.game.s.profile.characterId, stackIds);
    if (!targets) {
      this.say('There is no space to put everything back.', '没有位置放回全部食材。');
      return false;
    }
    const changesLocation = stackIds.some((id, index) => {
      const original = session.lines.find(line => line.stackId === id)?.origin;
      return JSON.stringify(original) !== JSON.stringify(targets[index]);
    });
    if (changesLocation && !await this.confirmReturn(targets)) return false;
    const result = await this.perform({ kind: 'kitchen_return', sessionId: session.id, rev: session.rev, stackIds, targets });
    if (acceptedStep(result) && !this.session) {
      this.progress.delete(session.id);
      this.prep.recipeKey = null;
      this.prep.mode = 'guide';
    }
    return acceptedStep(result);
  }

  private confirmReturn(targets: StackLocation[]): Promise<boolean> {
    const lang = this.game.s.settings.languageMode;
    const label = (en: string, zh: string) => bilingual(en, zh, lang);
    const physical = this.physical;
    return new Promise(resolve => {
      let confirmed = false;
      let stop: () => void = () => undefined;
      const dialog = openModal({
        title: 'Put ingredients away 放回食材',
        kind: 'notice',
        content: h('div', null,
          h('p', null, label('Some ingredients cannot go back to their old spot.', '有些食材放不回原来的位置。')),
          h('ol', null, targets.map(target => h('li', null,
            target.kind === 'hand' ? (target.slot === 'left_hand' ? label('Left hand', '左手') : label('Right hand', '右手'))
            : target.kind === 'home_container' ? (target.containerId === 'fridge' ? label('Fridge', '冰箱') : label('Pantry', '食品柜'))
            : target.kind === 'bag' ? physical.bags.find(bag => bag.instanceId === target.bagId)?.location.kind === 'equipped'
              ? label('Worn bag', '随身包') : label('Bag', '包')
            : label('Kitchen storage', '厨房收纳处'),
          )))),
        actions: [
          { label: label('Keep on tray', '留在托盘'), variant: 'cream' },
          { label: label('Put away', '确认放回'), variant: 'mint', onClick: () => { confirmed = true; } },
        ],
        onClose: () => {
          stop();
          resolve(confirmed);
        },
      });
      stop = this.overlayScope?.own(() => dialog.close()) ?? (() => undefined);
    });
  }

  private async move(to: 'hands' | 'fridge' | 'counter', recipeKey?: string) {
    const session = this.session;
    if (!session) return;
    return this.perform({ kind: 'kitchen_move', sessionId: session.id, rev: session.rev, to, ...(recipeKey ? { recipeKey } : {}) });
  }

  private async carry(): Promise<void> {
    const session = this.session;
    if (session?.mode === 'create' && !session.recipeKey && !this.matchingRecipe(session)) {
      this.say('Try another combination.', '换一个食材组合试试。');
      return;
    }
    if (acceptedStep(await this.move('hands'))) {
      this.close();
      const prompt = h('span', { 'data-kitchen-tray-hint': 'true' },
        bilingual('Tap the stove to set the tray down.', '点灶台，走到跟前把托盘放下。', this.game.s.settings.languageMode));
      toast(prompt, 'info');
    }
  }

  private matchingRecipe(session: KitchenSession): string | undefined {
    const quantities = new Map<string, number>();
    const physical = this.physical;
    for (const line of session.lines) {
      const stack = physical.stacks.find(item => item.stackId === line.stackId);
      if (stack) quantities.set(stack.sku, (quantities.get(stack.sku) ?? 0) + stack.quantity);
    }
    const matches = HOME_DISHES.filter(dish => kitchenCategory(dish.id) === 'creation'
      && Object.keys(dish.ingredients).length === quantities.size
      && Object.entries(dish.ingredients).every(([sku, amount]) => quantities.get(sku) === amount));
    return matches.length === 1 ? matches[0]?.key : undefined;
  }

  private async startCooking(recipeKey: string): Promise<void> {
    const source = this.session;
    if (!source || source.anchor === 'fridge' || source.phase === 'cooked') return;
    const activeRecipe = recipeKey || source.recipeKey || this.matchingRecipe(source);
    if (!activeRecipe) {
      this.say('Try another combination.', '换一个食材组合试试。');
      return;
    }
    if (source.phase !== 'prepared' || source.anchor !== 'counter') {
      if (!acceptedStep(await this.move('counter', activeRecipe))) return;
    }
    const session = this.session;
    if (!session || session.phase !== 'prepared' || !session.recipeKey || !this.scene.active || !this.modal) return;
    try {
      const cook = await import('./cookStage');
      if (!this.scene.active || !this.modal) return;
      const physical = this.physical;
      const ingredientIds = session.lines.flatMap(line => physical.stacks.find(stack => stack.stackId === line.stackId)?.sku ?? []);
      const { host, overlayScope } = this.setupOverlay();
      const cookHost = h('div', { 'data-kitchen-cook-host': 'true' });
      host.append(cookHost);
      const handle = cook.mountCookStage({
        game: this.game, parent: cookHost, scope: overlayScope, runtime: this.runtime,
        leftHanded: this.leftHanded,
        onHandChange: (left: boolean) => { this.leftHanded = left; },
        night: roomOf(this.game.s, 'home').ambience.time === 'night',
        session, ingredientIds, progress: this.readProgress(session),
        onProgress: progress => this.saveProgress(session, progress),
        onCook: submission => this.finish(session, submission),
        onExit: async (mode, dest) => {
          if (mode === 'return') {
            if (!(await this.putBack(this.session?.lines.map(line => line.stackId) ?? []))) {
              if (this.status) toast(this.status, 'info');
              return;
            }
          }
          if (mode === 'served') {
            await this.carryDish(dest ?? 'table', 'stove');
            return;
          }
          this.close();
        },
      });
      overlayScope.own(() => handle.dispose());
    } catch {
      this.report('The workbench could not open. Your tray is saved.', '操作台暂时打不开，托盘已留好。');
    }
  }

  private readProgress(session: KitchenSession): CookStageProgress | undefined {
    const raw = this.progress.get(session.id);
    if (!raw || raw.length > 16384) return;
    try {
      const data = JSON.parse(raw) as CookStageProgress & { v: number; stepSchemaVersion: number; rev: number; recipeKey: string; mode: KitchenMode };
      if (!data || data.v !== 1 || data.stepSchemaVersion !== 1 || data.rev !== session.rev || data.recipeKey !== session.recipeKey
        || data.mode !== session.mode || !Array.isArray(data.completedIds) || data.completedIds.length > 96
        || data.completedIds.some(id => typeof id !== 'string' || id.length > 80) || !data.look || !validProgressLook(data.look)) return;
      return { completedIds: data.completedIds, look: data.look };
    } catch {
      return;
    }
  }

  private saveProgress(session: KitchenSession, progress: CookStageProgress): void {
    if (this.session?.phase === 'cooked') return;
    const entry = JSON.stringify({ ...progress, v: 1, stepSchemaVersion: 1, rev: session.rev, recipeKey: session.recipeKey, mode: session.mode });
    if (entry.length <= 16384) this.progress.set(session.id, entry);
  }

  private hasCookedDish(session: KitchenSession): boolean {
    const physical = this.physical;
    const current = physical.kitchenV1?.session;
    const id = this.game.play?.kitchen.resolve(session.id) ?? session.id;
    return current?.id === id && current.phase === 'cooked' && Boolean(current.outputId)
      && physical.stacks.some(stack => stack.stackId === current.outputId && stack.itemKind === 'treat'
        && stack.ownerId === this.game.s.profile.characterId && `home:${stack.sku}` === session.recipeKey
        && stack.quantity === 1 && stack.location.kind === 'kitchen_tray' && stack.location.sessionId === current.id);
  }

  private async finish(session: KitchenSession, submission: CookStageSubmission): Promise<CookStageReceipt> {
    const current = this.session;
    if (this.hasCookedDish(session)) return { ok: true, firstTime: false, replayed: true };
    if (hasPendingKitchen(this.game)) {
      await this.retry();
      return this.hasCookedDish(session)
        ? { ok: true, firstTime: false, replayed: true }
        : { ok: false, messageEn: 'Check the result before continuing.', messageZh: '请先核对结果。', checkResult: hasPendingKitchen(this.game) };
    }
    const dish = HOME_DISHES.find(item => item.key === session.recipeKey);
    const sessionId = this.game.play?.kitchen.resolve(session.id) ?? session.id;
    if (!dish || current?.id !== sessionId || current.rev !== session.rev) return { ok: false, messageEn: 'Open the current tray again.', messageZh: '请重新打开现在的托盘。' };
    if (!this.destinationOf(submission.dest, dish.id)) {
      return { ok: false, messageEn: 'No room for this dish. Choose another place.', messageZh: '这里放不下这份菜，换个地方吧。' };
    }
    const result = await this.perform({
      kind: 'cook_recipe', dishId: dish.id, sessionId, rev: session.rev,
      look: submission.look, completedIds: [...submission.completedIds],
    });
    if (!result?.ok) {
      return { ok: false, messageEn: result?.messageEn ?? 'Please try again.', messageZh: result?.messageZh ?? '请再试一次。', checkResult: hasPendingKitchen(this.game) };
    }
    if (!this.hasCookedDish(session)) {
      return { ok: false, messageEn: 'Check the result before continuing.', messageZh: '请先核对成品。', checkResult: true };
    }
    this.progress.delete(session.id);
    const event = result.detail?.domainEvent as { eventId?: unknown } | undefined;
    return { ok: true, firstTime: result.detail?.firstTime === true, replayed: result.replayed,
      eventId: typeof event?.eventId === 'string' ? event.eventId : result.commandId };
  }

  private destinationOf(where: Destination, sku: string): KitchenDeliverDest | null {
    const physical = this.physical;
    const dests: KitchenDeliverDest[] = where === 'bag'
      ? getEquippedBags(physical).map(bag => ({ kind: 'bag', bagId: bag.instanceId }))
      : [{ kind: 'home_container', containerId: where === 'table' ? 'dining_table' : 'fridge' }];
    return dests.find(dest => containerAcceptsStack(dest, 'treat', sku).ok
      && endpointCapacityInfo(physical, dest).free >= sizeUnitsOfItem('treat', sku)) ?? null;
  }

  private async deliverHere(where: Destination): Promise<boolean> {
    const session = this.session;
    if (!session?.outputId || session.phase !== 'cooked' || session.anchor !== 'hands') return false;
    const stack = this.physical.stacks.find(item => item.stackId === session.outputId);
    const dest = stack ? this.destinationOf(where, stack.sku) : null;
    if (!dest) {
      this.say('This place is full. Keep carrying your dish.', '这里满了，先端着这盘菜。');
      return false;
    }
    const result = await this.perform({ kind: 'kitchen_deliver', sessionId: session.id, rev: session.rev, outputId: session.outputId, dest });
    if (!result?.ok) return false;
    this.prep.recipeKey = null;
    this.prep.mode = 'guide';
    this.game.audio.pop();
    if (where === 'table') this.report('On the table!', '已上桌！');
    else if (where === 'fridge') this.report('In the fridge!', '已冷藏！');
    else this.report('Packed!', '已装进随身包！');
    return true;
  }

  private async carryDish(where: Destination, at: Entry): Promise<void> {
    const session = this.session;
    if (session?.phase !== 'cooked') return;
    if (session.anchor !== 'hands' && !acceptedStep(await this.move('hands'))) return;
    if ((where === 'bag' && at === 'stove') || (where === 'fridge' && at === 'fridge')) {
      if (await this.deliverHere(where)) this.close();
      return;
    }
    this.close();
    if (where === 'table') this.report('Tap the table to serve.', '点高餐桌，走过去把菜端上桌。');
    else if (where === 'fridge') this.report('Tap the fridge to chill the dish.', '点冰箱，走过去把菜冷藏。');
    else this.report('Tap the stove to pack the dish.', '点灶台，走过去把菜装进随身包。');
  }

  private organize(source: 'fridge' | 'pantry_cabinet'): void {
    const handle = openTransferView(this.game, {
      rightEndpoint: { kind: 'home_container', containerId: source },
      rightTitleEn: source === 'fridge' ? 'Fridge' : 'Pantry',
      rightTitleZh: source === 'fridge' ? '冰箱' : '食品柜',
      awaitAuthority: true,
      onChanged: () => this.refresh?.(),
    });
    this.overlayScope?.own(() => handle.close());
  }

  private async storeCarried(): Promise<readonly StoredFridgeFood[]> {
    if (this.busy) return [];
    this.busy = true;
    let moved = 0;
    const received: StoredFridgeFood[] = [];
    try {
      for (const bag of getEquippedBags(this.physical)) {
        if (!this.scene.active) return received;
        const physical = this.physical;
        const selections = physical.stacks.flatMap(stack => stack.itemKind === 'pantry' && stack.ownerId === this.game.s.profile.characterId
          && stack.location.kind === 'bag' && stack.location.bagId === bag.instanceId
          ? [{ stackId: stack.stackId, quantity: stack.quantity }] : []);
        const plan = planContainerTransfer(physical, {
          source: { kind: 'bag', bagId: bag.instanceId }, target: { kind: 'home_container', containerId: 'fridge' },
          mode: 'batch', selections,
        });
        if (plan.items.length === 0) continue;
        const result = await economyGateway.submit(this.game, {
          kind: 'inventory_transfer', source: plan.source, target: plan.target, expectedRevision: plan.expectedRevision,
          items: plan.items.map(item => ({ stackId: item.stackId, quantity: item.quantity })),
        });
        if (!result.ok) {
          this.say(moved ? `Stored ${moved}. ${result.messageEn}` : result.messageEn,
            moved ? `已放进冰箱 ${moved} 份。${result.messageZh}` : result.messageZh);
          return received;
        }
        moved += plan.totalQuantity;
        // The server commits all planned items atomically. Use its count to identify the exact batch for the effect.
        if (!result.replayed && result.detail?.movedCount === plan.totalQuantity) {
          for (const item of plan.items) received.push({ sku: item.sku, stackId: item.stackId, quantity: item.quantity });
        }
      }
      this.say(moved ? `Stored ${moved}` : 'No room in the fridge.', moved ? `已放进冰箱 ${moved} 份` : '冰箱放不下了。');
      if (moved) {
        const confirmation = this.status;
        this.overlayScope?.after(1600, () => {
          if (this.status !== confirmation) return;
          this.status = '';
          this.refresh?.();
        });
      }
    } catch {
      this.say('Could not store the groceries. Check your bags.', '暂未收好食材，请查看随身包。');
    } finally {
      this.busy = false;
      if (moved && this.scene.active) this.game.audio.pop();
    }
    return received;
  }
}
