import { MirrorLayer } from '../scene/rendering/mirrorLayer';
/**
 * 活房间店铺公共舞台外壳（60fps SVG + 四向角色推车/提篮/托盘 + 左进右出动线 + 人类店长双身份切换）。
 * 被魔法面包房与魔法服饰店复用（星光超市 Phase 5 起迁到 SceneRuntime，闪亮理发店是独立面板）。
 * 57 号 §5：主角 / 随行宠物 / 打工顾客都在这间店的实体几何 + 导航格上经 actorMovement 走路（core/shopRoom.buildShopRoomWorld），
 * 不再有直线插值。
 */
import type { Game } from '../../game';
import type { NpcUniform } from '../../core/types';
import type { FacingDir } from '../../core/types';
import {
  SHOP_H,
  SHOP_W,
  SHOP_WALK_SPEED,
  buildShopRoomWorld,
  createShopVisitor,
  createShopWalkState,
  setShopWalkTarget,
  stepShopVisitor,
  stepShopWalk,
  type ShopRoleMode,
  type ShopRoomWorld,
  type ShopStationSpec,
  type ShopVisitorState,
  type ShopWalkState,
} from '../../core/town/shopRoom';
import { InteractionLifecycle } from '../../core/interaction/lifecycle';
import { makeId } from '../../core/rng';
import { ActionTransactionController } from '../../core/scene/interaction/actionTransaction';
import { OccupancyManager } from '../../core/scene/navigation/spatialAnchors';
import { PetFollower } from '../../core/scene/movement/actorMovement';
import { equippedBagsViewOfSave } from '../../core/inventory/inventory';
import { renderCharacter4DirInner, renderCharacterSVG, type CharacterProp } from '../../renderers/actor/character';
import { renderPetSVG } from '../../renderers/actor/pets';
import { renderShopStationArt } from '../../renderers/service/shopArt';
import { bilingual } from '../education/bilingual';
import { h, mount, on, svgNode, svgPoint, type Child } from '../dom';
import { motionOn } from '../feedback';
import { SceneVoiceQueue } from '../scene/voice/voiceQueue';
import { SceneScope } from '../scope';
import { showWorldBubble } from '../interaction/worldBubble';

/** 货架 / 工位的规格在 core/shopRoom（它的落地占地是房间实体）；这里保留原导出路径，面包房 / 服饰店不用改 */
export type { ShopStationSpec } from '../../core/town/shopRoom';

export interface ShopStageConfig {
  shopId: string;
  bossNpcId: string;
  bossUniform: NpcUniform;
  bossX: number;
  bossY: number;
  wallColor: string;
  wallStripe: string;
  floorColor: string;
  floorLine: string;
  awningColor: string;
  prop: CharacterProp;
  stations: readonly ShopStationSpec[];
  onStationArrive: (stationId: string) => void;
  onBossClick: () => void;
  onCheckoutClick: () => void;
  onModeChange?: (mode: ShopRoleMode) => void;
}

export class LivingShopStage {
  readonly el = h('div', { class: 'living-shop-shell' });
  private readonly scope = new SceneScope();
  private state: ShopWalkState = createShopWalkState(112, 296);
  /** 57 号：这间店的碰撞世界（货架 / 店长 / 收银台是实体，导航格按身位挡住） */
  private readonly room: ShopRoomWorld;
  private svg: SVGSVGElement | null = null;
  private readonly mirrors = new MirrorLayer();
  private playerEl: SVGGElement | null = null;
  private playerFlipEl: SVGGElement | null = null;
  private playerAnimEl: SVGGElement | null = null;
  // 随行宠物状态（跟着主角一起逛店铺！）：位置 / 朝向来自 PetFollower 的真实走路，hop 是它自己的蹦跳相位
  private petPos = { x: 64, y: 304, facing: 1 as 1 | -1, hop: 0, cheerUntil: 0 };
  /** 57 号：随行宠物走真实的路线（绕开货架 / 店长 / 收银台，和各张公共地图同一个跟随器） */
  private readonly follower: PetFollower;
  private petEl: SVGGElement | null = null;
  private petFlipEl: SVGGElement | null = null;
  private petAnimEl: SVGGElement | null = null;
  // 打工模式下进店点单的小镇顾客 NPC
  private visitor: ShopVisitorState | null = null;
  private visitorEl: SVGGElement | null = null;
  private visitorAnimEl: SVGGElement | null = null;
  private canvasWrap = h('div', { class: 'living-shop-canvas-wrap' });
  private bubbleLayer = h('div', { class: 'room-bubble-layer' });
  private trayEl = h('div', { class: 'living-shop-tray' });
  private topBarEl = h('div', { class: 'living-shop-topbar' });
  private propItems: string[] = [];
  private pendingArrive: (() => void) | null = null;
  private pendingCancel: (() => void) | null = null;
  private mounted = false;
  private simPaused = false;
  private steppedFrames = 0;
  readonly occupancy = new OccupancyManager();
  readonly actions: ActionTransactionController;
  readonly voiceQueue: SceneVoiceQueue;
  readonly interaction: InteractionLifecycle;

  constructor(
    private readonly game: Game,
    private readonly cfg: ShopStageConfig,
  ) {
    this.room = buildShopRoomWorld({ shopId: cfg.shopId, stations: cfg.stations, bossX: cfg.bossX, bossY: cfg.bossY });
    // 店里的小伙伴跟在主人斜后 54、离目标 6 以内就位、步速 165（和 57 号之前的跟随节奏一致），走真实的路线
    this.follower = new PetFollower({ x: this.petPos.x, y: this.petPos.y }, { grid: this.room.grid, distance: 54, settle: 6, speed: 165 });
    this.follower.setCollisionContext(this.room.pet);
    this.actions = new ActionTransactionController(cfg.shopId, makeId('shop-stage'), this.occupancy);
    this.voiceQueue = new SceneVoiceQueue(game, this.scope);
    this.interaction = new InteractionLifecycle({
      actions: this.actions,
      occupancy: this.occupancy,
      walk: (req) => {
        if (!req.stand) return 'unreachable';
        this.walkTo(req.stand.x, req.stand.y, req.onArrive, req.stand.x < this.state.x ? 'left' : req.stand.x > this.state.x ? 'right' : 'down', req.onCancel);
        return this.state.moving ? 'walking' : 'already_in_range';
      },
      voice: this.voiceQueue.interactionPort(),
    });
  }

  get mode(): ShopRoleMode {
    return this.state.mode;
  }

  /** 57 号 T29：真实暂停 / 单步（与 SceneRuntime 的调试暂停同语义，暂停期间 rAF 不推进任何步行 / 宠物 / 访客） */
  get simulationPaused(): boolean {
    return this.simPaused;
  }

  get simulationStepCount(): number {
    return this.steppedFrames;
  }

  pauseSimulation(paused = true): void {
    this.simPaused = paused;
  }

  /** 暂停中单步推进固定 1/60s 一帧；未暂停或未挂载时不推进，返回 false */
  stepSimulation(): boolean {
    if (!this.mounted || !this.simPaused) return false;
    this.tick(1000 / 60);
    this.steppedFrames += 1;
    return true;
  }

  setMode(mode: ShopRoleMode): void {
    if (this.state.mode === mode) return;
    this.state = { ...this.state, mode };
    if (mode === 'customer') this.visitor = null;
    this.renderTopBar();
    this.redrawSvg();
    this.cfg.onModeChange?.(mode);
  }

  /** 让宠物在店里开心蹦跶一下（买到它喜欢的零食/甜点或点到宠物时调用） */
  cheerPet(en = 'Yummy!', zh?: string): void {
    const pet = this.game.s.pet;
    this.petPos.cheerUntil = performance.now() + 1800;
    if (!pet.sleeping) this.game.audio.petCall(pet.kind);
    this.showBubble(this.petPos.x, this.petPos.y - 54, en, zh ?? `${pet.name}好开心呀！`, '💖', 'pet');
  }

  /** 打工模式：让某位人类小镇邻居从左侧入口走近收银台点单 */
  setVisitor(npcId: string | null): void {
    if (!npcId) {
      this.visitor = null;
      this.redrawSvg();
      return;
    }
    this.visitor = createShopVisitor(npcId);
    this.redrawSvg();
  }

  /** 打工模式完成收银：顾客开心挥手从右侧出门离开 */
  dismissVisitor(): void {
    if (!this.visitor) return;
    this.visitor.leaving = true;
    this.visitor.targetX = 824;
    this.showBubble(this.visitor.x, this.visitor.y - 88, 'Thank you!', '谢谢小店长，下次再来！', '💖', 'visitor');
  }

  setPropItems(colors: string[]): void {
    this.propItems = colors;
    this.redrawSvg();
  }

  setTray(...children: Child[]): void {
    mount(this.trayEl, ...children);
  }

  showBubble(x: number, y: number, en: string, zh: string, icon?: string, tag?: string): void {
    showWorldBubble(this.bubbleLayer, {
      xPct: Math.max(8, Math.min(92, (x / SHOP_W) * 100)),
      yPct: Math.max(12, Math.min(82, (y / SHOP_H) * 100)),
      en,
      zh,
      icon,
      tag,
      languageMode: this.game.s.settings.languageMode,
      scope: this.scope,
    });
  }

  /** 走到某一点；arrivalFacing 是到了以后交互需要的朝向（默认正对镜头，店长那儿看向店长） */
  walkTo(x: number, y: number, onArrive?: () => void, arrivalFacing: FacingDir = 'down', onCancel?: () => void): void {
    const prevCancel = this.pendingCancel;
    this.pendingArrive = null;
    this.pendingCancel = null;
    if (prevCancel) prevCancel();
    this.pendingArrive = onArrive ?? null;
    this.pendingCancel = onCancel ?? null;
    this.state = setShopWalkTarget(this.state, x, y, arrivalFacing);
    if (!this.state.moving && this.pendingArrive) {
      const fn = this.pendingArrive;
      this.pendingArrive = null;
      this.pendingCancel = null;
      fn();
    }
  }

  mount(parent: HTMLElement): void {
    this.mounted = true;
    this.el.dataset.shopStage = this.cfg.shopId;
    this.canvasWrap.style.background = `linear-gradient(180deg, ${this.cfg.wallColor} 0 54%, ${this.cfg.floorColor} 54% 100%)`;
    this.canvasWrap.append(this.bubbleLayer);
    mount(this.el, this.topBarEl, this.canvasWrap, this.trayEl);
    parent.appendChild(this.el);
    this.renderTopBar();
    this.redrawSvg();
    // 弹窗 / 竖屏遮罩盖着时不推进（43 号 H23）：现实日程与权威事务不在这个循环里，不受影响
    this.scope.raf((dtMs) => {
      if (!this.simPaused) this.tick(dtMs);
    }, { pauseWhenOverlay: true });
  }

  unmount(): void {
    this.mounted = false;
    this.simPaused = false;
    this.actions.cancelActor('player', 'unmount');
    this.pendingArrive = null;
    this.pendingCancel = null;
    this.scope.dispose();
    this.el.remove();
  }

  private label(en: string, zh: string): Child {
    return bilingual(en, zh, this.game.s.settings.languageMode);
  }

  private renderTopBar(): void {
    const boss = this.game.content.npcs.get(this.cfg.bossNpcId);
    const bossEn = boss?.en ?? 'Boss';
    const bossZh = boss?.name ?? '店长';
    mount(
      this.topBarEl,
      h(
        'div',
        { class: 'shop-mode-pills', role: 'group', 'aria-label': '游玩身份切换' },
        h(
          'button',
          {
            type: 'button',
            class: `shop-mode-pill${this.state.mode === 'customer' ? ' is-active' : ''}`,
            'data-shop-mode': 'customer',
            onclick: () => {
              this.game.audio.click();
              this.setMode('customer');
              this.showBubble(this.state.x, this.state.y - 84, 'Let’s shop!', '我是小顾客！', '🛍️', 'mode');
              this.game.speakAction('Customer mode');
            },
          },
          '🛍️ ',
          this.label('Customer', '当顾客'),
        ),
        h(
          'button',
          {
            type: 'button',
            class: `shop-mode-pill${this.state.mode === 'work' ? ' is-active' : ''}`,
            'data-shop-mode': 'work',
            onclick: () => {
              this.game.audio.sparkle();
              this.setMode('work');
              this.showBubble(this.cfg.bossX, this.cfg.bossY - 88, 'Welcome, helper!', `和${bossZh}一起当小店长赚钱吧！`, '💼', 'mode');
              this.game.speakAction('Work mode');
            },
          },
          '💼 ',
          this.label('Work & Earn', '当小店长赚钱'),
        ),
      ),
      h(
        'span',
        { class: 'shop-boss-badge' },
        '✨ ',
        this.label(`Host: ${bossEn}`, `店长：${bossZh}`),
      ),
    );
  }

  redrawSvg(): void {
    if (!this.mounted) return;
    const boss = this.game.content.npcs.get(this.cfg.bossNpcId);
    const strip = (s: string) => s.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
    const bossArt = boss
      ? strip(
          renderCharacterSVG(boss.look, this.game.content, {
            uniform: this.cfg.bossUniform,
            expression: 'happy',
            pose: 'wave',
            shadow: false,
            still: true,
          }),
        )
      : '';
    const playerArt = renderCharacter4DirInner(
      { appearance: this.game.s.profile.appearance, outfit: this.game.s.profile.outfit },
      this.game.content,
      {
        prop: this.state.mode === 'customer' ? this.cfg.prop : 'none',
        propItems: this.propItems,
        equippedBags: equippedBagsViewOfSave(this.game.s),
      },
    );

    const floorY = 186;
    const awning = Array.from({ length: 14 }, (_, i) => {
      const fill = i % 2 === 0 ? this.cfg.awningColor : '#FFFFFF';
      return `<path d="M${i * 62} 0 H${(i + 1) * 62} V34 Q${i * 62 + 31} 48 ${i * 62} 34 Z" fill="${fill}" opacity="0.92"/>`;
    }).join('');

    const stationsMarkup = this.cfg.stations
      .map((st) => {
        const inner =
          st.artSvg ??
          renderShopStationArt(this.cfg.shopId, st.id, st.en, st.zh, st.accent) ??
          `<rect x="-56" y="-82" width="112" height="82" rx="14" fill="#FFFFFF" stroke="${st.accent}" stroke-width="3"/>
           <rect x="-48" y="-72" width="96" height="22" rx="8" fill="${st.accent}" opacity="0.16"/>
           <text x="0" y="-44" text-anchor="middle" font-size="26">${st.icon}</text>
           <text x="0" y="-16" text-anchor="middle" font-size="11" font-weight="900" fill="#334155">${st.en}</text>
           <text x="0" y="-3" text-anchor="middle" font-size="9.5" font-weight="800" fill="${st.accent}">${st.zh}</text>`;
        return `<g class="shop-station" data-station="${st.id}" tabindex="0" role="button" aria-label="${st.en} ${st.zh}" transform="translate(${st.x} ${st.y})">
          <rect x="-60" y="-98" width="120" height="104" fill="transparent"/>
          ${inner}
        </g>`;
      })
      .join('');

    const pet = this.game.s.pet;
    const petDef = this.game.content.petDef(pet.kind);
    const petArt = petDef
      ? strip(
          renderPetSVG(pet.kind, petDef, {
            accessory: pet.accessory,
            color: pet.color,
            happy: true,
            size: 62,
          }),
        )
      : '';

    const visitorNpc = this.visitor ? this.game.content.npcs.get(this.visitor.npcId) : null;
    const visitorMarkup =
      this.visitor && visitorNpc
        ? `<g class="shop-visitor" data-shop-visitor="${visitorNpc.id}" transform="translate(${this.visitor.x.toFixed(1)} ${this.visitor.y.toFixed(1)})">
            <ellipse cx="0" cy="0" rx="24" ry="7" fill="rgba(236,72,153,0.16)"/>
            <g class="visitor-anim">
              <g transform="scale(0.32) translate(-160 -366)">${strip(
                renderCharacterSVG(visitorNpc.look, this.game.content, {
                  expression: 'happy',
                  pose: this.visitor.leaving ? 'wave' : 'stand',
                  shadow: false,
                  still: true,
                }),
              )}</g>
            </g>
            <rect x="-36" y="5" width="72" height="16" rx="8" fill="#FFF7FB" stroke="#F472B6" stroke-width="1.4"/>
            <text x="0" y="16" text-anchor="middle" font-size="8.8" font-weight="900" fill="#BE185D">${visitorNpc.en}</text>
          </g>`
        : '';

    const svgStr = `<svg viewBox="0 0 ${SHOP_W} ${SHOP_H}" class="living-shop-svg" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="店铺活房间">
      <!-- 背景墙与地板 -->
      <rect width="${SHOP_W}" height="${floorY}" fill="${this.cfg.wallColor}"/>
      ${Array.from({ length: 18 }, (_, i) => `<rect x="${i * 48}" y="0" width="24" height="${floorY}" fill="${this.cfg.wallStripe}" opacity="0.28"/>`).join('')}
      <rect y="${floorY}" width="${SHOP_W}" height="${SHOP_H - floorY}" fill="${this.cfg.floorColor}"/>
      ${Array.from({ length: 5 }, (_, i) => `<line x1="0" y1="${floorY + (i + 1) * 38}" x2="${SHOP_W}" y2="${floorY + (i + 1) * 38}" stroke="${this.cfg.floorLine}" stroke-width="2" opacity="0.6"/>`).join('')}
      <rect y="${floorY - 6}" width="${SHOP_W}" height="6" fill="#FFFFFF" opacity="0.88"/>
      <g class="shop-awning">${awning}</g>

      <!-- 左侧入口门（返回小镇） -->
      <g class="shop-door" data-shop-exit="left" tabindex="0" role="button" aria-label="Town Map 返回小镇" transform="translate(52 ${floorY})">
        <path d="M-32 0 V-98 C-32 -120, 32 -120, 32 -98 V0 Z" fill="#FFF7ED" stroke="${this.cfg.awningColor}" stroke-width="3.2"/>
        <rect x="-24" y="-88" width="48" height="44" rx="8" fill="#E0F2FE" stroke="#FFFFFF" stroke-width="2"/>
        <circle cx="18" cy="-34" r="4.5" fill="#FBBF24"/>
        <rect x="-30" y="-114" width="60" height="20" rx="10" fill="${this.cfg.awningColor}"/>
        <text x="0" y="-101" text-anchor="middle" font-size="9.5" font-weight="900" fill="#FFFFFF">← Town</text>
      </g>

      <!-- 中段货架 / 功能区 -->
      ${stationsMarkup}

      <!-- 人类店长 NPC -->
      <g class="shop-boss" data-shop-boss="${this.cfg.bossNpcId}" tabindex="0" role="button" aria-label="${boss?.en ?? 'Boss'} ${boss?.name ?? '店长'}" transform="translate(${this.cfg.bossX} ${this.cfg.bossY})">
        <ellipse cx="0" cy="0" rx="28" ry="8" fill="rgba(168,85,247,0.16)"/>
        <rect x="-30" y="-108" width="60" height="112" fill="transparent"/>
        <g transform="scale(0.32) translate(-160 -366)">${bossArt}</g>
        <rect x="-38" y="6" width="76" height="18" rx="9" fill="#FFFFFF" stroke="${this.cfg.awningColor}" stroke-width="1.6"/>
        <text x="0" y="18.5" text-anchor="middle" font-size="9.5" font-weight="900" fill="#334155">${boss?.en ?? 'Boss'}</text>
      </g>

      <!-- 右侧收银台 -->
      <g class="shop-checkout-prop" data-shop-checkout="true" tabindex="0" role="button" aria-label="Checkout Counter 收银台结账" transform="translate(756 ${floorY + 36})">
        <rect x="-52" y="-76" width="104" height="76" rx="14" fill="#FFFFFF" stroke="#F59E0B" stroke-width="3"/>
        <rect x="-44" y="-66" width="88" height="24" rx="8" fill="#FEF3C7"/>
        <text x="0" y="-49" text-anchor="middle" font-size="13" font-weight="900" fill="#B45309">💳 Checkout</text>
        <text x="0" y="-20" text-anchor="middle" font-size="11" font-weight="900" fill="#D97706">收银台结账</text>
        <circle cx="-26" cy="-84" r="10" fill="#34D399" stroke="#FFFFFF" stroke-width="2"/>
        <rect x="-6" y="-92" width="38" height="20" rx="5" fill="#38BDF8" stroke="#FFFFFF" stroke-width="2"/>
      </g>

      <!-- 右侧出门标志 -->
      <g class="shop-door" data-shop-exit="right" tabindex="0" role="button" aria-label="Exit to Town 出门回小镇" transform="translate(822 ${floorY})">
        <rect x="-24" y="-82" width="48" height="82" rx="10" fill="#ECFDF5" stroke="#10B981" stroke-width="2.6"/>
        <text x="0" y="-42" text-anchor="middle" font-size="10" font-weight="900" fill="#047857">Exit →</text>
        <text x="0" y="-26" text-anchor="middle" font-size="9" font-weight="800" fill="#059669">出门</text>
      </g>

      <!-- 打工模式来访顾客 NPC -->
      ${visitorMarkup}

      <!-- 随行宠物伙伴 -->
      <g class="shop-pet" data-entity="shop-pet" tabindex="0" role="button" aria-label="${pet.name} 随行小伙伴" transform="translate(${this.petPos.x.toFixed(1)} ${this.petPos.y.toFixed(1)})">
        <ellipse cx="0" cy="0" rx="19" ry="5.5" fill="rgba(168,85,247,0.16)"/>
        <rect x="-28" y="-60" width="56" height="64" fill="transparent"/>
        <g class="pet-flip" transform="scale(${this.petPos.facing} 1)">
          <g class="pet-anim">
            <g transform="translate(-31 -58)">${petArt}</g>
          </g>
        </g>
      </g>

      <!-- 60fps 四向主角 + 道具联动 -->
      <g class="shop-player" data-entity="shop-player" data-facing="${this.state.facingDir}" transform="translate(${this.state.x.toFixed(1)} ${this.state.y.toFixed(1)})">
        <g class="char-flip" transform="scale(${this.state.facingDir === 'left' ? -1 : 1} 1)">
          <g class="char-anim">
            <g transform="scale(0.35) translate(-160 -366)">${playerArt}</g>
          </g>
        </g>
      </g>
    </svg>`;

    const node = svgNode(svgStr);
    const old = this.canvasWrap.querySelector(':scope > svg.living-shop-svg');
    if (old) old.replaceWith(node);
    else this.canvasWrap.prepend(node);

    this.svg = node;
    this.mirrors.mount(node);
    this.mirrors.sync(this.game, this.state, null);
    this.playerEl = node.querySelector<SVGGElement>('[data-entity="shop-player"]');
    this.playerFlipEl = this.playerEl?.querySelector<SVGGElement>('.char-flip') ?? null;
    this.playerAnimEl = this.playerEl?.querySelector<SVGGElement>('.char-anim') ?? null;
    this.petEl = node.querySelector<SVGGElement>('[data-entity="shop-pet"]');
    this.petFlipEl = this.petEl?.querySelector<SVGGElement>('.pet-flip') ?? null;
    this.petAnimEl = this.petEl?.querySelector<SVGGElement>('.pet-anim') ?? null;
    this.visitorEl = node.querySelector<SVGGElement>('[data-shop-visitor]');
    this.visitorAnimEl = this.visitorEl?.querySelector<SVGGElement>('.visitor-anim') ?? null;

    on(node, 'click', (ev) => this.handleSvgClick(ev));
  }

  private handleSvgClick(ev: MouseEvent): void {
    const t = ev.target as Element;
    if (t.closest('[data-entity="shop-pet"]')) {
      this.cheerPet('Yummy!', `${this.game.s.pet.name}陪你一起逛街好开心！`);
      this.game.speakAction('Yummy!');
      return;
    }
    if (t.closest('[data-shop-exit]')) {
      this.game.audio.click();
      this.game.speakAction('Goodbye!');
      this.game.goScene('town');
      return;
    }
    if (t.closest('[data-shop-boss]')) {
      this.game.audio.click();
      // 店长站在右边（bossX 144，主角停在它左下 42 / +24）：到了看向店长说话（统一走 InteractionLifecycle）
      this.interaction.run({
        actorId: 'player',
        target: { sceneId: this.cfg.shopId, kind: 'actor', id: `${this.cfg.shopId}:boss` },
        actionId: 'talk_boss',
        stand: { x: this.cfg.bossX - 42, y: Math.max(248, this.cfg.bossY + 24) },
        faceX: this.cfg.bossX,
        isCurrent: () => this.mounted,
        perform: () => {
          this.state = { ...this.state, facingDir: 'right' };
          this.cfg.onBossClick();
          return true;
        },
      });
      return;
    }
    if (t.closest('[data-shop-checkout]')) {
      this.game.audio.coin();
      this.interaction.run({
        actorId: 'player',
        target: { sceneId: this.cfg.shopId, kind: 'station', id: `${this.cfg.shopId}:checkout` },
        actionId: 'checkout',
        stand: { x: 724, y: 286 },
        faceX: 724,
        reserve: { owner: { sceneId: this.cfg.shopId, kind: 'station', id: `${this.cfg.shopId}:checkout` }, anchorId: 'counter', priority: 3 },
        isCurrent: () => this.mounted,
        perform: ({ token }) => {
          this.cfg.onCheckoutClick();
          this.occupancy.releaseToken(token);
          return true;
        },
      });
      return;
    }
    const st = t.closest<SVGGElement>('[data-station]');
    if (st?.dataset.station) {
      const spec = this.cfg.stations.find((s) => s.id === st.dataset.station);
      if (spec) {
        this.game.audio.click();
        this.interaction.run({
          actorId: 'player',
          target: { sceneId: this.cfg.shopId, kind: 'station', id: `${this.cfg.shopId}:${spec.id}` },
          actionId: 'use_station',
          stand: { x: spec.x, y: 274 },
          faceX: spec.x,
          isCurrent: () => this.mounted,
          perform: () => {
            this.cfg.onStationArrive(spec.id);
            return true;
          },
        });
        return;
      }
    }
    if (this.svg) {
      const pt = svgPoint(this.svg, ev.clientX, ev.clientY);
      if (pt.y >= 176) {
        this.actions.cancelActor('player', 'walk_ground');
        this.walkTo(pt.x, pt.y);
      }
    }
  }

  private tick(dtMs: number): void {
    // 57 号：主角、随行宠物、打工顾客都走这间店的实体几何 + 导航格（真实路线、真实 trace、真实到达）
    const res = stepShopWalk(this.state, dtMs, SHOP_WALK_SPEED, this.room);
    this.state = res.state;
    if (this.playerEl) {
      this.mirrors.sync(this.game, this.state, null);
      const bob = motionOn() && this.state.moving ? -Math.abs(Math.sin(this.state.walkPhase)) * 4.5 : 0;
      this.playerEl.setAttribute('transform', `translate(${this.state.x.toFixed(1)} ${this.state.y.toFixed(1)})`);
      this.playerEl.dataset.facing = this.state.facingDir;
      this.playerEl.classList.toggle('is-walking', this.state.moving);
      if (this.playerFlipEl) {
        this.playerFlipEl.setAttribute('transform', `scale(${this.state.facingDir === 'left' ? -1 : 1} 1)`);
      }
      if (this.playerAnimEl) {
        this.playerAnimEl.setAttribute('transform', `translate(0 ${bob.toFixed(1)})`);
      }
    }
    if (res.arrived && this.pendingArrive) {
      const fn = this.pendingArrive;
      this.pendingArrive = null;
      this.pendingCancel = null;
      fn();
    }

    // 随行宠物：和公共地图同一个跟随器（真实寻路、扫掠、窄道让路），跟着主人斜后方小跑
    const dtSec = Math.min(0.05, Math.max(0, dtMs / 1000));
    this.follower.tick(dtMs, { x: this.state.x, y: this.state.y }, this.state.facingDir === 'left' ? -1 : 1);
    const petMotion = this.follower.motion;
    const petMoving = (petMotion.frameTravel?.screen ?? 0) > 0;
    this.petPos.x = petMotion.x;
    this.petPos.y = petMotion.y;
    if (petMotion.facingDir === 'left') this.petPos.facing = -1;
    else if (petMotion.facingDir === 'right') this.petPos.facing = 1;
    if (petMoving) {
      this.petPos.hop = petMotion.walkPhase;
    } else if (performance.now() < this.petPos.cheerUntil) {
      this.petPos.hop += dtSec * 16;
    }
    if (this.petEl) {
      const cheering = performance.now() < this.petPos.cheerUntil;
      const petBob = motionOn() && (petMoving || cheering) ? -Math.abs(Math.sin(this.petPos.hop)) * (cheering ? 9 : 4.5) : 0;
      this.petEl.setAttribute('transform', `translate(${this.petPos.x.toFixed(1)} ${this.petPos.y.toFixed(1)})`);
      if (this.petFlipEl) this.petFlipEl.setAttribute('transform', `scale(${this.petPos.facing} 1)`);
      if (this.petAnimEl) this.petAnimEl.setAttribute('transform', `translate(0 ${petBob.toFixed(1)})`);
    }

    // 打工模式来访顾客步入与离开动画（按 npc 身位走真实的路线）
    if (this.visitor && this.visitorEl) {
      const stepped = stepShopVisitor(this.visitor, dtMs, this.room);
      this.visitor = stepped.state;
      const v = this.visitor;
      if (!stepped.arrived) {
        const vbob = motionOn() ? -Math.abs(Math.sin(v.walkPhase)) * 4 : 0;
        this.visitorEl.setAttribute('transform', `translate(${v.x.toFixed(1)} ${v.y.toFixed(1)})`);
        if (this.visitorAnimEl) this.visitorAnimEl.setAttribute('transform', `translate(0 ${vbob.toFixed(1)})`);
      } else if (this.visitor.leaving) {
        this.visitor = null;
        this.redrawSvg();
      }
    }
  }
}
